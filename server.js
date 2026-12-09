/**
 * ClimaBR — Backend
 * Node.js + Express + PostgreSQL (Render) ou SQLite (local)
 *
 * Endpoints:
 *   GET  /api/health
 *   POST /api/auth/google
 *   GET  /api/reports?uf=XX&cidade=...&bairro=...
 *   POST /api/reports
 *   POST /api/reports/:id/vote
 *   POST /api/reports/:id/flag
 *   GET  /api/bairros?uf=XX&cidade=...
 *
 * Banco: veja db.js — PostgreSQL quando DATABASE_URL está configurada,
 * SQLite (better-sqlite3) quando não está. As mesmas tabelas nos dois.
 *
 * Segurança (dez/2026):
 *   - O ID token do Google é validado NO SERVIDOR em cada ação de usuário
 *     Google (reporte, voto, denúncia), não só no cadastro: sem token
 *     válido a ação retorna 401 e NADA é gravado.
 *   - Usuários manuais/locais (sem login Google) continuam funcionando com
 *     um id local — ESSA É A BRECHA RESTANTE: um id local pode ser forjado
 *     por qualquer cliente, pois não há segredo para validar. O login Google
 *     é o único caminho com identidade verificada.
 *   - GPS: a coordenada é conferida no servidor por reverse geocode
 *     (Nominatim). Divergência clara de cidade/UF recusa o reporte (422).
 *
 * Configuração via .env (veja .env.example). Nenhum segredo fica no código.
 */

require('dotenv').config();

const express = require('express');
const cors = require('cors');
const { OAuth2Client } = require('google-auth-library');
const db = require('./db');

const PORT = process.env.PORT || 3000;
const GOOGLE_OAUTH_CLIENT_ID = process.env.GOOGLE_OAUTH_CLIENT_ID || '';
const BAIRROS_CACHE_DIAS = Number(process.env.BAIRROS_CACHE_DIAS || 30);

// 'Sol' é o nome que o backend aceita para o tipo que o PWA chama de
// 'Ensolarado' (o PWA converte antes de enviar). Os demais tipos usam o
// mesmo nome no PWA e no backend — sem nova divergência.
const TIPOS_PERMITIDOS = [
  'Sol',
  'Chuva',
  'Temporal',
  'Granizo',
  'Ventania',
  'Tremor',
  'Deslizamento',
  'Nublado',
  'Nevoeiro',
  'Geada',
  'Neve',
  'Calor Extremo',
  'Frio Intenso',
  'Alagamento',
  'Raios',
  'Tornado',
  'Seca',
];

// Regra de votação escolhida pelo Victor: 1 voto a cada 30 minutos no app
// todo — depois de votar em qualquer reporte, o usuário não pode votar em
// nenhum outro reporte por 30 min. Passado o prazo, pode votar de novo (no
// mesmo reporte, o voto anterior é substituído, nunca somado).
const VOTE_COOLDOWN_SECONDS = 30 * 60;

// Moderação: reporte com 5+ votos Fake E menos de 30% de confirmação fica
// oculto da listagem pública (continua no banco; pode ser revisado depois).
const HIDE_FAKE_MIN = 5;
const HIDE_PCT_MAX = 30;

const NOMINATIM_URL = 'https://nominatim.openstreetmap.org/search';
const NOMINATIM_REVERSE_URL = 'https://nominatim.openstreetmap.org/reverse';
const OVERPASS_URL = 'https://overpass-api.de/api/interpreter';
const USER_AGENT = 'ClimaBR/1.0 (contato: suporte@climabr.app)';

// Nome do estado -> UF (para conferir a UF quando o reverse geocode não
// traz o código ISO3166-2-lvl4).
const ESTADO_PARA_UF = {
  acre: 'AC', alagoas: 'AL', amapa: 'AP', amazonas: 'AM', bahia: 'BA',
  ceara: 'CE', 'distrito federal': 'DF', 'espirito santo': 'ES', goias: 'GO',
  maranhao: 'MA', 'mato grosso': 'MT', 'mato grosso do sul': 'MS',
  'minas gerais': 'MG', para: 'PA', paraiba: 'PB', parana: 'PR',
  pernambuco: 'PE', piaui: 'PI', 'rio de janeiro': 'RJ',
  'rio grande do norte': 'RN', 'rio grande do sul': 'RS', rondonia: 'RO',
  roraima: 'RR', 'santa catarina': 'SC', 'sao paulo': 'SP', sergipe: 'SE',
  tocantins: 'TO',
};

// ---------------------------------------------------------------------------
// Helpers de texto
// ---------------------------------------------------------------------------
function norm(v) {
  return String(v || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().trim().replace(/\s+/g, ' ');
}

// Dois nomes de lugar "batem" quando são iguais após normalização, ou quando
// um contém o outro (tolerância para variações de grafia entre provedores,
// ex.: "São Paulo" x "Sao Paulo", "Mogi das Cruzes" x "Mogi das Cruzes ").
function namesMatch(a, b) {
  const na = norm(a);
  const nb = norm(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  const shorter = na.length <= nb.length ? na : nb;
  const longer = na.length <= nb.length ? nb : na;
  return shorter.length >= 5 && longer.includes(shorter);
}

// ---------------------------------------------------------------------------
// Votos / moderação
// ---------------------------------------------------------------------------
async function voteCounts(reportId) {
  const rows = await db.query(
    'SELECT vote, COUNT(*) AS n FROM votes WHERE report_id = ? GROUP BY vote',
    [reportId]
  );
  const confirmo = Number(rows.find((r) => r.vote === 'y')?.n || 0);
  const fake = Number(rows.find((r) => r.vote === 'n')?.n || 0);
  const total = confirmo + fake;
  return {
    confirmo,
    fake,
    total,
    pctConfirmado: total === 0 ? null : Math.round((confirmo / total) * 100),
  };
}

function isHiddenByVotes(votos) {
  return (
    votos.fake >= HIDE_FAKE_MIN &&
    votos.pctConfirmado !== null &&
    votos.pctConfirmado < HIDE_PCT_MAX
  );
}

async function flagCount(reportId) {
  const row = await db.get(
    'SELECT COUNT(*) AS n FROM report_flags WHERE report_id = ?',
    [reportId]
  );
  return Number(row?.n || 0);
}

async function serializeReport(row) {
  const votos = await voteCounts(row.id);
  return {
    id: row.id,
    userId: row.user_id,
    googleSub: row.google_sub,
    uf: row.uf,
    cidade: row.cidade,
    bairro: row.bairro,
    bairroCustom: Boolean(row.bairro_custom),
    tipo: row.tipo,
    descricao: row.descricao,
    lat: row.lat,
    lng: row.lng,
    validated: Boolean(row.validated),
    createdAt: row.created_at,
    votos,
    denuncias: await flagCount(row.id),
    hidden: isHiddenByVotes(votos),
  };
}

// ---------------------------------------------------------------------------
// Auth Google — validação do ID token no servidor
// ---------------------------------------------------------------------------
async function verifyGoogleIdToken(idToken) {
  if (!idToken || !GOOGLE_OAUTH_CLIENT_ID) return null;
  try {
    // Caminho principal: google-auth-library
    const client = new OAuth2Client(GOOGLE_OAUTH_CLIENT_ID);
    const ticket = await client.verifyIdToken({ idToken, audience: GOOGLE_OAUTH_CLIENT_ID });
    const payload = ticket.getPayload();
    if (payload && payload.sub) return payload;
  } catch (libErr) {
    // Fallback: endpoint tokeninfo do Google, conferindo aud, iss e exp
    try {
      const url = `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`;
      const r = await fetch(url);
      if (!r.ok) throw new Error(`tokeninfo respondeu HTTP ${r.status}`);
      const info = await r.json();
      const issOk = info.iss === 'https://accounts.google.com' || info.iss === 'accounts.google.com';
      const expOk = Number(info.exp) * 1000 > Date.now();
      if (info.aud !== GOOGLE_OAUTH_CLIENT_ID || !issOk || !expOk) {
        throw new Error('Token inválido: aud, iss ou exp não conferem.');
      }
      return { sub: info.sub, name: info.name, email: info.email, picture: info.picture };
    } catch (fallbackErr) {
      console.warn('[auth] token inválido:', fallbackErr.message);
      return null;
    }
  }
  return null;
}

/**
 * Resolve quem está agindo, a partir do corpo da requisição e do header
 * Authorization. Retorna { userKey, userId, googleSub } ou
 * { error, status }.
 *
 *   - Usuário Google (googleSub sem prefixo 'local-'): EXIGE idToken válido
 *     (Authorization: Bearer <idToken> ou campo idToken no corpo). O `sub`
 *     do token precisa ser igual ao googleSub informado. Sem token, com
 *     token inválido/expirado ou com sub divergente -> 401 e nada é gravado.
 *   - Usuário local/manual: { localId } (PWA atual) ou o legado
 *     googleSub começando com 'local-' (PWA antigo). NÃO há token para
 *     validar — qualquer cliente pode forjar um id local (brecha conhecida
 *     e documentada; o login Google é o caminho com identidade verificada).
 *   - { userId } numérico: usuário já existente no banco (uso interno).
 */
async function resolveActor(req) {
  const body = req.body || {};
  const { userId, googleSub, localId } = body;
  const authHeader = String(req.headers.authorization || '');
  const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const idToken = bearer || body.idToken || '';

  // Caminho Google: googleSub "de verdade" (não-local) exige token válido.
  if (googleSub && !String(googleSub).startsWith('local-')) {
    if (!GOOGLE_OAUTH_CLIENT_ID) {
      return { error: 'GOOGLE_OAUTH_CLIENT_ID não configurado no servidor.', status: 500 };
    }
    if (!idToken) {
      return { error: 'Login Google expirado ou ausente: entre novamente com o Google para continuar.', status: 401, code: 'google_token_required' };
    }
    const payload = await verifyGoogleIdToken(idToken);
    if (!payload) {
      return { error: 'Token Google inválido ou expirado. Entre novamente com o Google.', status: 401, code: 'invalid_google_token' };
    }
    if (payload.sub !== googleSub) {
      return { error: 'Token Google não corresponde ao usuário informado.', status: 401, code: 'google_sub_mismatch' };
    }
    const existing = await db.get('SELECT id FROM users WHERE google_sub = ?', [googleSub]);
    if (!existing) {
      await db.run(
        "INSERT INTO users (google_sub, provider) VALUES (?, 'google') ON CONFLICT(google_sub) DO NOTHING",
        [googleSub]
      );
    }
    return { userKey: `google:${googleSub}`, userId: null, googleSub };
  }

  // Caminho local/manual (sem identidade verificável — brecha documentada).
  const localKey = localId || (googleSub && String(googleSub).startsWith('local-') ? googleSub : null);
  if (localKey) {
    const existing = await db.get('SELECT id FROM users WHERE local_key = ?', [localKey]);
    let userRow = existing;
    if (!userRow) {
      await db.run(
        "INSERT INTO users (local_key, provider) VALUES (?, 'local') ON CONFLICT(local_key) DO NOTHING",
        [localKey]
      );
      userRow = await db.get('SELECT id FROM users WHERE local_key = ?', [localKey]);
    }
    return { userKey: `local:${localKey}`, userId: userRow ? Number(userRow.id) : null, googleSub: null };
  }

  if (userId) {
    const user = await db.get('SELECT id FROM users WHERE id = ?', [userId]);
    if (!user) return { error: 'userId não encontrado.', status: 400 };
    return { userKey: `user:${userId}`, userId: Number(userId), googleSub: null };
  }

  return { error: 'Informe userId, localId ou googleSub (com idToken, no caso do Google).', status: 400 };
}

// ---------------------------------------------------------------------------
// Geocodificação (Nominatim / OpenStreetMap) — nunca inventa localização
// ---------------------------------------------------------------------------
async function geocodeCity(cidade, uf) {
  const q = uf ? `${cidade}, ${uf}, Brasil` : `${cidade}, Brasil`;
  const url = `${NOMINATIM_URL}?${new URLSearchParams({
    format: 'json',
    addressdetails: '1',
    limit: '5',
    q,
  })}`;
  const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT } });
  if (!res.ok) throw new Error(`Nominatim respondeu HTTP ${res.status}`);
  const results = await res.json();
  if (!Array.isArray(results) || results.length === 0) return null;
  // Prefere o limite administrativo (relation); senão, o primeiro resultado.
  const best =
    results.find((r) => r.osm_type === 'relation' && r.class === 'boundary') ||
    results.find((r) => r.osm_type === 'relation') ||
    results[0];
  return best;
}

/**
 * Validação de GPS no servidor (reverse geocode, Nominatim, timeout 8s).
 * Confere se lat/lng está na UF/cidade/bairro informados:
 *   - UF divergente (quando o reverse traz a UF) -> recusa (422).
 *   - Cidade divergente (quando o reverse traz a cidade) -> recusa (422).
 *   - Bairro divergente: NÃO recusa — nomes de bairro variam muito entre
 *     provedores (Google x OSM) e o reverse muitas vezes nem traz bairro;
 *     o reporte é aceito mas marcado validated:false.
 *   - Sem resposta do Nominatim (fora do ar/timeout) -> aceita marcando
 *     validated:false, como antes.
 * Retorna { ok, validated, encontrado }.
 */
async function checkLocationReverse(lat, lng, uf, cidade, bairro) {
  try {
    const url = `${NOMINATIM_REVERSE_URL}?${new URLSearchParams({
      format: 'json',
      addressdetails: '1',
      zoom: '18',
      lat: String(lat),
      lon: String(lng),
    })}`;
    const res = await fetch(url, {
      headers: { 'User-Agent': USER_AGENT },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`Nominatim reverse respondeu HTTP ${res.status}`);
    const data = await res.json();
    const addr = (data && data.address) || {};
    if (!addr || Object.keys(addr).length === 0) return { ok: true, validated: false };

    const encontrado = {
      uf: null,
      cidade: addr.city || addr.town || addr.municipality || addr.village || addr.county || null,
      bairro: addr.suburb || addr.neighbourhood || addr.quarter || addr.residential || addr.city_district || null,
    };
    if (addr['ISO3166-2-lvl4']) {
      const parts = String(addr['ISO3166-2-lvl4']).split('-');
      if (parts.length === 2) encontrado.uf = parts[1].toUpperCase();
    } else if (addr.state) {
      encontrado.uf = ESTADO_PARA_UF[norm(addr.state)] || null;
    }

    if (encontrado.uf && String(encontrado.uf).toUpperCase() !== String(uf).toUpperCase()) {
      return { ok: false, validated: false, motivo: 'uf', encontrado };
    }
    if (encontrado.cidade && !namesMatch(encontrado.cidade, cidade)) {
      return { ok: false, validated: false, motivo: 'cidade', encontrado };
    }
    // Bairro divergente ou ausente no reverse: aceita, mas não valida.
    const bairroOk = encontrado.bairro ? namesMatch(encontrado.bairro, bairro) : false;
    return { ok: true, validated: bairroOk, encontrado };
  } catch (err) {
    console.warn('[geocode] falha ao validar localização no servidor:', err.message);
    return { ok: true, validated: false };
  }
}

// ---------------------------------------------------------------------------
// Bairros reais via Overpass API (OpenStreetMap)
// ---------------------------------------------------------------------------
// Prefixos genéricos que não distinguem um bairro de outro
// (ex.: "Jardim Jabaquara", "Parque Jabaquara" e "Jabaquara" são o mesmo
// nome-base e aparecem como nós distintos no OpenStreetMap).
const BAIRRO_PREFIXOS_GENERICOS = ['jardim', 'vila', 'parque', 'bairro', 'loteamento'];
// Ordem de preferência do nome canônico quando há variantes com prefixo.
const BAIRRO_PREFIXO_PRIORIDADE = { jardim: 0, vila: 1, parque: 2, bairro: 3, loteamento: 4 };

// Chave de comparação: minúsculas, sem acento, sem prefixo genérico.
function bairroBaseKey(name) {
  let n = String(name || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().trim().replace(/\s+/g, ' ');
  n = n.replace(/^(jardim|vila|parque|bairro|loteamento)\s+/, '');
  return n;
}

// Escolhe o nome canônico de um grupo de variantes do mesmo nome-base:
// prefere a variante com prefixo (ex.: "Jardim Jabaquara" em vez do
// "Jabaquara" solto); entre prefixos, segue BAIRRO_PREFIXO_PRIORIDADE;
// em empate de acento (ex.: "Vila Curuça" x "Vila Curuçá"), prefere a
// variante com mais diacríticos (a grafia acentuada costuma ser a correta).
// Corrige ainda nomes em minúsculas (ex.: "jardim piratininga").
function canonicalBairroName(variants) {
  const scored = variants.map((v) => {
    const first = v.toLowerCase().split(/\s+/)[0];
    const hasPrefix = BAIRRO_PREFIXOS_GENERICOS.includes(first);
    const diacritics = (v.normalize('NFD').match(/[\u0300-\u036f]/g) || []).length;
    return {
      v,
      prefixScore: hasPrefix ? BAIRRO_PREFIXO_PRIORIDADE[first] : 99,
      diacritics,
      len: v.length,
    };
  });
  scored.sort((a, b) =>
    a.prefixScore - b.prefixScore ||
    b.diacritics - a.diacritics ||
    b.len - a.len ||
    a.v.localeCompare(b.v, 'pt-BR'));
  let chosen = scored[0].v;
  if (chosen === chosen.toLowerCase()) {
    chosen = chosen.split(' ').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
  }
  return chosen;
}

// Deduplica uma lista de nomes de bairros pelo nome-base normalizado.
// Usada tanto na lista nova do Overpass quanto na resposta do cache,
// para que um cache antigo (com duplicatas) também seja corrigido sem
// migração de banco.
function dedupeBairros(names) {
  const groups = new Map();
  for (const raw of names || []) {
    const name = String(raw || '').trim();
    if (!name || name.length < 3) continue;
    const lower = name.toLowerCase();
    if (lower === 'unnamed' || lower === 'sem nome' || lower === 'unknown') continue;
    const key = bairroBaseKey(name);
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(name);
  }
  const out = [];
  for (const variants of groups.values()) out.push(canonicalBairroName(variants));
  return out.sort((a, b) => a.localeCompare(b, 'pt-BR'));
}

function cleanBairroNames(elements) {
  const names = [];
  for (const el of elements || []) {
    const name = (el.tags?.name || '').trim();
    if (name) names.push(name);
  }
  return dedupeBairros(names);
}

async function overpassQuery(query) {
  const res = await fetch(OVERPASS_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': USER_AGENT },
    body: new URLSearchParams({ data: query }),
    signal: AbortSignal.timeout(60000),
  });
  if (!res.ok) throw new Error(`Overpass respondeu HTTP ${res.status}`);
  const data = await res.json();
  return data.elements || [];
}

async function fetchBairrosFromOverpass(cidade, uf) {
  const place = await geocodeCity(cidade, uf);
  if (!place) throw new Error('Cidade não encontrada no OpenStreetMap.');
  const placeFilter = '"place"~"^(suburb|neighbourhood|quarter)$"';

  // 1) Tenta pela área do limite administrativo (mais preciso).
  if (place.osm_type === 'relation') {
    const areaId = 3600000000 + Number(place.osm_id);
    try {
      const elements = await overpassQuery(
        `[out:json][timeout:60]; area(${areaId})->.a; ` +
          `(node[${placeFilter}](area.a); way[${placeFilter}](area.a); ` +
          `relation[${placeFilter}](area.a);); out tags;`
      );
      const names = cleanBairroNames(elements);
      if (names.length > 0) return names;
    } catch (err) {
      console.warn('[overpass] consulta por área falhou, tentando bbox:', err.message);
    }
  }

  // 2) Fallback: caixa delimitadora (bounding box) da cidade.
  if (place.boundingbox) {
    const [south, north, west, east] = place.boundingbox.map(Number);
    const elements = await overpassQuery(
      `[out:json][timeout:60]; ` +
        `(node[${placeFilter}](${south},${west},${north},${east}); ` +
        `way[${placeFilter}](${south},${west},${north},${east}); ` +
        `relation[${placeFilter}](${south},${west},${north},${east});); out tags;`
    );
    return cleanBairroNames(elements);
  }
  throw new Error('Não foi possível obter o limite da cidade.');
}

async function getCachedBairros(uf, cidade) {
  const row = await db.get(
    'SELECT * FROM bairros_cache WHERE LOWER(uf) = LOWER(?) AND LOWER(cidade) = LOWER(?)',
    [uf, cidade]
  );
  if (!row) return null;
  return {
    bairros: JSON.parse(row.bairros_json),
    fonte: row.fonte,
    updatedAt: row.updated_at,
    ageDays: (Date.now() - db.tsMs(row.updated_at)) / 86400000,
  };
}

async function saveCachedBairros(uf, cidade, bairros) {
  await db.run(
    `INSERT INTO bairros_cache (uf, cidade, bairros_json, fonte, updated_at)
     VALUES (?, ?, ?, 'OpenStreetMap/Overpass', ${db.nowExpr})
     ON CONFLICT(uf, cidade) DO UPDATE SET
       bairros_json = excluded.bairros_json,
       fonte = excluded.fonte,
       updated_at = ${db.nowExpr}`,
    [uf, cidade, JSON.stringify(bairros)]
  );
}

// ---------------------------------------------------------------------------
// App
// ---------------------------------------------------------------------------
const app = express();
app.use(cors()); // libera o acesso do PWA (qualquer origem)
app.use(express.json());

app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', app: 'climabr-backend', time: new Date().toISOString(), db: db.isPostgres ? 'postgres' : 'sqlite' });
});

app.get('/', (req, res) => {
  res.json({ app: 'climabr-backend', status: 'ok', db: db.isPostgres ? 'postgres' : 'sqlite', endpoints: [
    'GET /api/health',
    'POST /api/auth/google',
    'GET /api/reports',
    'POST /api/reports',
    'POST /api/reports/:id/vote',
    'POST /api/reports/:id/flag',
    'GET /api/bairros',
  ]});
});

// ---------------------------------------------------------------------------
// Auth Google — o token é validado NO SERVIDOR, nunca confia só no navegador
// ---------------------------------------------------------------------------
app.post('/api/auth/google', async (req, res) => {
  const { idToken } = req.body || {};
  if (!idToken) return res.status(400).json({ error: 'idToken é obrigatório.' });
  if (!GOOGLE_OAUTH_CLIENT_ID) {
    return res.status(500).json({
      error: 'GOOGLE_OAUTH_CLIENT_ID não configurado no servidor. Configure o .env.',
    });
  }

  const payload = await verifyGoogleIdToken(idToken);
  if (!payload || !payload.sub) {
    return res.status(401).json({ error: 'Token Google inválido.' });
  }

  await db.run(
    `INSERT INTO users (google_sub, name, email, provider, created_at, updated_at)
     VALUES (?, ?, ?, 'google', ${db.nowExpr}, ${db.nowExpr})
     ON CONFLICT(google_sub) DO UPDATE SET
       name = excluded.name, email = excluded.email, updated_at = ${db.nowExpr}`,
    [payload.sub, payload.name || null, payload.email || null]
  );

  const user = await db.get('SELECT id, google_sub, name, email, provider, created_at FROM users WHERE google_sub = ?', [payload.sub]);
  res.json({
    user: {
      id: user.id,
      googleSub: user.google_sub,
      name: user.name,
      email: user.email,
      provider: user.provider,
    },
  });
});

// ---------------------------------------------------------------------------
// Reportes
// ---------------------------------------------------------------------------
app.get('/api/reports', async (req, res) => {
  const { uf, cidade, bairro } = req.query;
  const where = [];
  const params = [];
  if (uf) { where.push('LOWER(uf) = LOWER(?)'); params.push(uf); }
  if (cidade) { where.push('LOWER(cidade) = LOWER(?)'); params.push(cidade); }
  if (bairro) { where.push('LOWER(bairro) = LOWER(?)'); params.push(bairro); }
  const sql = `SELECT * FROM reports ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY created_at DESC, id DESC LIMIT 100`;
  const rows = await db.query(sql, params);
  const serialized = [];
  for (const row of rows) serialized.push(await serializeReport(row));
  // Moderação automática: reportes ocultos (5+ Fake e <30% de confirmação)
  // não aparecem na listagem pública (continuam no banco).
  res.json({ reports: serialized.filter((r) => !r.hidden) });
});

app.post('/api/reports', async (req, res) => {
  const { uf, cidade, bairro, tipo, descricao, lat, lng } = req.body || {};
  const bairroCustom = req.body && req.body.bairroCustom ? 1 : 0;

  if (!tipo || !TIPOS_PERMITIDOS.includes(tipo)) {
    return res.status(400).json({
      error: `tipo inválido. Valores permitidos: ${TIPOS_PERMITIDOS.join(', ')}.`,
    });
  }
  if (!uf || !cidade || !bairro) {
    return res.status(400).json({ error: 'uf, cidade e bairro são obrigatórios.' });
  }
  if (typeof bairro !== 'string' || bairro.trim().length < 2 || bairro.trim().length > 80) {
    return res.status(400).json({ error: 'bairro inválido (2 a 80 caracteres).' });
  }
  if (lat === undefined || lng === undefined || Number.isNaN(Number(lat)) || Number.isNaN(Number(lng))) {
    return res.status(400).json({ error: 'lat e lng são obrigatórios e devem ser números.' });
  }
  const latNum = Number(lat);
  const lngNum = Number(lng);
  if (latNum < -90 || latNum > 90 || lngNum < -180 || lngNum > 180) {
    return res.status(400).json({ error: 'lat/lng fora dos limites geográficos.' });
  }

  // Identidade: usuário Google precisa de idToken válido (401 sem ele);
  // usuário local/manual segue com o id local (brecha documentada).
  const resolved = await resolveActor(req);
  if (resolved.error) {
    return res.status(resolved.status || 400).json({ error: resolved.error, code: resolved.code || undefined });
  }

  // Trava de reporte por bairro: o usuário só pode reportar de novo depois
  // de ir para OUTRO bairro. Se o último reporte dele foi neste mesmo bairro
  // (uf+cidade+bairro), o novo reporte é recusado; ao reportar em outro
  // bairro, a trava daquele bairro é liberada (nova visita = nova liberação).
  // Comparação sem acento de caixa/espaço, para 'São Paulo' e 'são paulo'
  // serem o mesmo lugar. Vale por chave de usuário (googleSub/userId).
  const ufNorm = String(uf).toUpperCase().slice(0, 2);
  const cidadeNorm = String(cidade).trim();
  const bairroNorm = String(bairro).trim();
  const lastReport = await db.get(
    `SELECT uf, cidade, bairro FROM reports
      WHERE (google_sub IS NOT NULL AND google_sub = ?)
         OR (user_id IS NOT NULL AND user_id = ?)
      ORDER BY created_at DESC, id DESC LIMIT 1`,
    [resolved.googleSub, resolved.userId]
  );
  const samePlace = (a, b) =>
    String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
  if (
    lastReport &&
    String(lastReport.uf).toUpperCase() === ufNorm &&
    samePlace(lastReport.cidade, cidadeNorm) &&
    samePlace(lastReport.bairro, bairroNorm)
  ) {
    return res.status(409).json({
      error: 'Você já reportou neste bairro. Vá para outro bairro para fazer um novo reporte.',
      code: 'report_bairro_locked',
      uf: ufNorm,
      cidade: cidadeNorm,
      bairro: bairroNorm,
    });
  }

  // Validação de GPS no servidor (reverse geocode): cidade/UF divergentes
  // recusam o reporte (422); se não der para conferir, aceita marcando
  // validated:false. Bairro divergente aceita sem validar (ver função).
  const check = await checkLocationReverse(latNum, lngNum, ufNorm, cidadeNorm, bairroNorm);
  if (!check.ok) {
    return res.status(422).json({
      error: check.motivo === 'uf'
        ? 'A coordenada enviada não está no estado (UF) informado.'
        : 'A coordenada enviada não está na cidade informada.',
      code: 'location_mismatch',
      validated: false,
      informado: { uf: ufNorm, cidade: cidadeNorm, bairro: bairroNorm },
      encontrado: check.encontrado || null,
    });
  }

  const info = await db.insert(
    `INSERT INTO reports (user_id, google_sub, uf, cidade, bairro, bairro_custom, tipo, descricao, lat, lng, validated)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      resolved.userId, resolved.googleSub,
      ufNorm, cidadeNorm, bairroNorm, bairroCustom, tipo,
      descricao || null, latNum, lngNum, check.validated ? 1 : 0,
    ]
  );

  const row = await db.get('SELECT * FROM reports WHERE id = ?', [info.id]);
  res.status(201).json({ report: await serializeReport(row) });
});

// ---------------------------------------------------------------------------
// Votação — um voto por usuário por reporte (votar de novo atualiza o voto)
// e 1 voto a cada 30 minutos no app todo: o último voto do usuário (em
// QUALQUER reporte) bloqueia um novo voto por 30 min (HTTP 429 com o tempo
// restante). O bloqueio vale por chave de usuário (googleSub/userId/local).
// Usuário Google precisa de idToken válido (401 sem ele); nada é gravado
// com token inválido.
// ---------------------------------------------------------------------------
app.post('/api/reports/:id/vote', async (req, res) => {
  const reportId = Number(req.params.id);
  const { vote } = req.body || {};

  if (!Number.isInteger(reportId) || reportId <= 0) {
    return res.status(400).json({ error: 'id do reporte inválido.' });
  }
  if (vote !== 'y' && vote !== 'n') {
    return res.status(400).json({ error: "vote deve ser 'y' (Confirmo) ou 'n' (Fake News)." });
  }
  const report = await db.get('SELECT id FROM reports WHERE id = ?', [reportId]);
  if (!report) return res.status(404).json({ error: 'Reporte não encontrado.' });

  const resolved = await resolveActor(req);
  if (resolved.error) {
    return res.status(resolved.status || 400).json({ error: resolved.error, code: resolved.code || undefined });
  }

  // Último voto deste usuário em qualquer reporte.
  const last = await db.get(
    'SELECT MAX(updated_at) AS last_vote_at FROM votes WHERE user_key = ?',
    [resolved.userKey]
  );
  const lastMs = last && last.last_vote_at ? db.tsMs(last.last_vote_at) : null;
  const secondsSince = lastMs === null ? null : (Date.now() - lastMs) / 1000;
  if (secondsSince !== null && secondsSince < VOTE_COOLDOWN_SECONDS) {
    const retryAfterSeconds = Math.ceil(VOTE_COOLDOWN_SECONDS - secondsSince);
    return res.status(429).json({
      error: 'Você já votou. Pode votar novamente em ' + Math.ceil(retryAfterSeconds / 60) + ' min.',
      code: 'vote_cooldown',
      retryAfterSeconds,
      retryAfterMinutes: Math.ceil(retryAfterSeconds / 60),
      nextVoteAt: new Date(Date.now() + retryAfterSeconds * 1000).toISOString(),
    });
  }

  await db.run(
    `INSERT INTO votes (report_id, user_key, vote)
     VALUES (?, ?, ?)
     ON CONFLICT(report_id, user_key) DO UPDATE SET
       vote = excluded.vote, updated_at = ${db.nowExpr}`,
    [reportId, resolved.userKey, vote]
  );

  res.json({ reportId, votos: await voteCounts(reportId), nextVoteInSeconds: VOTE_COOLDOWN_SECONDS });
});

// ---------------------------------------------------------------------------
// Moderação — denunciar um reporte.
// POST /api/reports/:id/flag { motivo? } — 1 denúncia por usuário por
// reporte (denunciar de novo atualiza o motivo). A denúncia não remove o
// reporte sozinha: a ocultação automática acontece quando o reporte tem
// 5+ votos Fake E menos de 30% de confirmação (ver isHiddenByVotes);
// reportes ocultos somem da listagem pública mas continuam no banco.
// ---------------------------------------------------------------------------
app.post('/api/reports/:id/flag', async (req, res) => {
  const reportId = Number(req.params.id);
  const motivo = typeof (req.body && req.body.motivo) === 'string'
    ? req.body.motivo.trim().slice(0, 200)
    : null;

  if (!Number.isInteger(reportId) || reportId <= 0) {
    return res.status(400).json({ error: 'id do reporte inválido.' });
  }
  const report = await db.get('SELECT id FROM reports WHERE id = ?', [reportId]);
  if (!report) return res.status(404).json({ error: 'Reporte não encontrado.' });

  const resolved = await resolveActor(req);
  if (resolved.error) {
    return res.status(resolved.status || 400).json({ error: resolved.error, code: resolved.code || undefined });
  }

  await db.run(
    `INSERT INTO report_flags (report_id, user_key, motivo)
     VALUES (?, ?, ?)
     ON CONFLICT(report_id, user_key) DO UPDATE SET motivo = excluded.motivo`,
    [reportId, resolved.userKey, motivo]
  );

  const votos = await voteCounts(reportId);
  res.json({
    reportId,
    flags: await flagCount(reportId),
    votos,
    hidden: isHiddenByVotes(votos),
  });
});

// ---------------------------------------------------------------------------
// Bairros reais (OpenStreetMap/Overpass), com cache no banco
// ---------------------------------------------------------------------------
app.get('/api/bairros', async (req, res) => {
  const { uf, cidade } = req.query;
  if (!uf || !cidade) {
    return res.status(400).json({ error: 'Informe uf e cidade. Ex.: /api/bairros?uf=SP&cidade=Pirassununga' });
  }
  const ufNorm = String(uf).toUpperCase().slice(0, 2);
  const cidadeNorm = String(cidade).trim();

  const cached = await getCachedBairros(ufNorm, cidadeNorm);
  if (cached && cached.ageDays < BAIRROS_CACHE_DIAS) {
    // Deduplica também o cache antigo: listas salvas antes desta correção
    // (ex.: São Paulo com 656 nomes) voltam já sem duplicatas.
    return res.json({
      cidade: cidadeNorm,
      uf: ufNorm,
      fonte: cached.fonte,
      bairros: dedupeBairros(cached.bairros),
      cache: true,
      atualizadoEm: cached.updatedAt,
    });
  }

  try {
    const bairros = await fetchBairrosFromOverpass(cidadeNorm, ufNorm);
    await saveCachedBairros(ufNorm, cidadeNorm, bairros);
    return res.json({
      cidade: cidadeNorm,
      uf: ufNorm,
      fonte: 'OpenStreetMap/Overpass',
      bairros,
      cache: false,
      atualizadoEm: new Date().toISOString(),
    });
  } catch (err) {
    console.warn('[bairros] fonte externa falhou:', err.message);
    if (cached) {
      return res.json({
        cidade: cidadeNorm,
        uf: ufNorm,
        fonte: cached.fonte,
        bairros: dedupeBairros(cached.bairros),
        cache: true,
        atualizadoEm: cached.updatedAt,
        aviso: 'Fonte externa indisponível; retornando cache.',
      });
    }
    return res.status(502).json({
      cidade: cidadeNorm,
      uf: ufNorm,
      fonte: 'OpenStreetMap/Overpass',
      bairros: [],
      cache: false,
      error: 'Não foi possível consultar os bairros agora e não há cache. Tente novamente mais tarde.',
    });
  }
});

// ---------------------------------------------------------------------------
app.use((req, res) => res.status(404).json({ error: 'Rota não encontrada.' }));
app.use((err, req, res, _next) => {
  console.error(err);
  res.status(500).json({ error: 'Erro interno do servidor.' });
});

// Inicializa o banco (cria tabelas / migra colunas novas) antes de escutar.
db.init().then(() => {
  // O Render injeta a porta em process.env.PORT e exige escuta em 0.0.0.0
  // (não só localhost) para o health check e o tráfego externo alcançarem o app.
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`ClimaBR backend rodando em http://0.0.0.0:${PORT}`);
    console.log(
      db.isPostgres
        ? 'Banco PostgreSQL (DATABASE_URL configurada).'
        : `Banco SQLite: ${db.dbPath}`
    );
    console.log(
      GOOGLE_OAUTH_CLIENT_ID
        ? 'Login Google: GOOGLE_OAUTH_CLIENT_ID configurado.'
        : 'AVISO: GOOGLE_OAUTH_CLIENT_ID não configurado — /api/auth/google e ações de usuário Google retornarão erro até configurar o .env.'
    );
  });
}).catch((err) => {
  console.error('Falha ao inicializar o banco de dados:', err);
  process.exit(1);
});
