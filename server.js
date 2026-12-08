/**
 * ClimaBR — Backend
 * Node.js + Express + SQLite (better-sqlite3)
 *
 * Endpoints:
 *   GET  /api/health
 *   POST /api/auth/google
 *   GET  /api/reports?uf=XX&cidade=...&bairro=...
 *   POST /api/reports
 *   POST /api/reports/:id/vote
 *   GET  /api/bairros?uf=XX&cidade=...
 *
 * Configuração via .env (veja .env.example). Nenhum segredo fica no código:
 * o Client ID do Google e a chave do Google Maps vêm de variáveis de ambiente.
 */

require('dotenv').config();

const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const { OAuth2Client } = require('google-auth-library');

const PORT = process.env.PORT || 3000;
// DB_PATH pode ser relativo (ex.: ./climabr.db) ou absoluto (ex.: /var/data/climabr.db
// num disco persistente do Render). Resolve para absoluto a partir da pasta do
// backend, para o banco não depender do diretório de onde o processo foi iniciado.
const DB_PATH = path.isAbsolute(process.env.DB_PATH || '')
  ? process.env.DB_PATH
  : path.join(__dirname, process.env.DB_PATH || './climabr.db');
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
const GOOGLE_OAUTH_CLIENT_ID = process.env.GOOGLE_OAUTH_CLIENT_ID || '';
const BAIRROS_CACHE_DIAS = Number(process.env.BAIRROS_CACHE_DIAS || 30);

const TIPOS_PERMITIDOS = [
  'Sol',
  'Chuva',
  'Temporal',
  'Granizo',
  'Ventania',
  'Tremor',
  'Deslizamento',
];

const NOMINATIM_URL = 'https://nominatim.openstreetmap.org/search';
const OVERPASS_URL = 'https://overpass-api.de/api/interpreter';
const USER_AGENT = 'ClimaBR/1.0 (contato: suporte@climabr.app)';

// ---------------------------------------------------------------------------
// Banco de dados
// ---------------------------------------------------------------------------
const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    google_sub TEXT UNIQUE,
    name TEXT,
    email TEXT,
    provider TEXT NOT NULL DEFAULT 'google',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS reports (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER REFERENCES users(id),
    google_sub TEXT,
    uf TEXT NOT NULL,
    cidade TEXT NOT NULL,
    bairro TEXT NOT NULL,
    tipo TEXT NOT NULL,
    descricao TEXT,
    lat REAL,
    lng REAL,
    validated INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS votes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    report_id INTEGER NOT NULL REFERENCES reports(id) ON DELETE CASCADE,
    user_key TEXT NOT NULL,
    vote TEXT NOT NULL CHECK (vote IN ('y', 'n')),
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (report_id, user_key)
  );

  CREATE TABLE IF NOT EXISTS bairros_cache (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    uf TEXT NOT NULL,
    cidade TEXT NOT NULL,
    bairros_json TEXT NOT NULL,
    fonte TEXT NOT NULL DEFAULT 'OpenStreetMap/Overpass',
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (uf, cidade)
  );
`);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function voteCounts(reportId) {
  const rows = db
    .prepare("SELECT vote, COUNT(*) AS n FROM votes WHERE report_id = ? GROUP BY vote")
    .all(reportId);
  const confirmo = rows.find((r) => r.vote === 'y')?.n || 0;
  const fake = rows.find((r) => r.vote === 'n')?.n || 0;
  const total = confirmo + fake;
  return {
    confirmo,
    fake,
    total,
    pctConfirmado: total === 0 ? null : Math.round((confirmo / total) * 100),
  };
}

function serializeReport(row) {
  return {
    id: row.id,
    userId: row.user_id,
    googleSub: row.google_sub,
    uf: row.uf,
    cidade: row.cidade,
    bairro: row.bairro,
    tipo: row.tipo,
    descricao: row.descricao,
    lat: row.lat,
    lng: row.lng,
    validated: Boolean(row.validated),
    createdAt: row.created_at,
    votos: voteCounts(row.id),
  };
}

/** Resolve a chave de usuário a partir de { userId, googleSub }. Cria o usuário
 *  mínimo quando só o googleSub é informado (o cadastro completo vem do login). */
function resolveUserKey({ userId, googleSub }) {
  if (googleSub) {
    const existing = db.prepare('SELECT id FROM users WHERE google_sub = ?').get(googleSub);
    if (!existing) {
      db.prepare(
        'INSERT INTO users (google_sub, provider) VALUES (?, ?)'
      ).run(googleSub, 'google');
    }
    return { userKey: `google:${googleSub}`, userId: null, googleSub };
  }
  if (userId) {
    const user = db.prepare('SELECT id FROM users WHERE id = ?').get(userId);
    if (!user) return { error: 'userId não encontrado.' };
    return { userKey: `user:${userId}`, userId: Number(userId), googleSub: null };
  }
  return { error: 'Informe userId ou googleSub.' };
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

/** Verifica se lat/lng está dentro da caixa da cidade (bbox do Nominatim com
 *  margem de 0,5°). Retorna { ok, validated } — validated=false quando não foi
 *  possível geocodificar (aceita o reporte, mas marca como não-validado). */
async function checkLocationInCity(cidade, uf, lat, lng) {
  try {
    const place = await geocodeCity(cidade, uf);
    if (!place || !place.boundingbox) return { ok: true, validated: false };
    const [south, north, west, east] = place.boundingbox.map(Number);
    const M = 0.5; // margem em graus (~55 km)
    const inside =
      lat >= south - M && lat <= north + M && lng >= west - M && lng <= east + M;
    return { ok: inside, validated: inside };
  } catch (err) {
    console.warn('[geocode] falha ao validar localização:', err.message);
    return { ok: true, validated: false };
  }
}

// ---------------------------------------------------------------------------
// Bairros reais via Overpass API (OpenStreetMap)
// ---------------------------------------------------------------------------
function cleanBairroNames(elements) {
  const seen = new Set();
  const out = [];
  for (const el of elements || []) {
    const name = (el.tags?.name || '').trim();
    if (!name) continue;
    if (name.length < 3) continue;
    const lower = name.toLowerCase();
    if (lower === 'unnamed' || lower === 'sem nome' || lower === 'unknown') continue;
    if (seen.has(lower)) continue; // remove duplicados (ex.: "Centro" repetido)
    seen.add(lower);
    out.push(name);
  }
  return out.sort((a, b) => a.localeCompare(b, 'pt-BR'));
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

function getCachedBairros(uf, cidade) {
  const row = db
    .prepare('SELECT * FROM bairros_cache WHERE uf = ? AND cidade = ? COLLATE NOCASE')
    .get(uf, cidade);
  if (!row) return null;
  return {
    bairros: JSON.parse(row.bairros_json),
    fonte: row.fonte,
    updatedAt: row.updated_at,
    ageDays: (Date.now() - new Date(row.updated_at + 'Z').getTime()) / 86400000,
  };
}

function saveCachedBairros(uf, cidade, bairros) {
  db.prepare(
    `INSERT INTO bairros_cache (uf, cidade, bairros_json, fonte, updated_at)
     VALUES (?, ?, ?, 'OpenStreetMap/Overpass', datetime('now'))
     ON CONFLICT(uf, cidade) DO UPDATE SET
       bairros_json = excluded.bairros_json,
       fonte = excluded.fonte,
       updated_at = datetime('now')`
  ).run(uf, cidade, JSON.stringify(bairros));
}

// ---------------------------------------------------------------------------
// App
// ---------------------------------------------------------------------------
const app = express();
app.use(cors()); // libera o acesso do PWA (qualquer origem)
app.use(express.json());

app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', app: 'climabr-backend', time: new Date().toISOString() });
});

app.get('/', (req, res) => {
  res.json({ app: 'climabr-backend', status: 'ok', endpoints: [
    'GET /api/health',
    'POST /api/auth/google',
    'GET /api/reports',
    'POST /api/reports',
    'POST /api/reports/:id/vote',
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

  let payload;
  try {
    // Caminho principal: google-auth-library
    const client = new OAuth2Client(GOOGLE_OAUTH_CLIENT_ID);
    const ticket = await client.verifyIdToken({ idToken, audience: GOOGLE_OAUTH_CLIENT_ID });
    payload = ticket.getPayload();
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
      payload = { sub: info.sub, name: info.name, email: info.email, picture: info.picture };
    } catch (fallbackErr) {
      console.warn('[auth] token inválido:', fallbackErr.message);
      return res.status(401).json({ error: 'Token Google inválido.' });
    }
  }

  if (!payload || !payload.sub) {
    return res.status(401).json({ error: 'Token Google inválido.' });
  }

  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO users (google_sub, name, email, provider, created_at, updated_at)
     VALUES (?, ?, ?, 'google', ?, ?)
     ON CONFLICT(google_sub) DO UPDATE SET
       name = excluded.name, email = excluded.email, updated_at = excluded.updated_at`
  ).run(payload.sub, payload.name || null, payload.email || null, now, now);

  const user = db.prepare('SELECT id, google_sub, name, email, provider, created_at FROM users WHERE google_sub = ?').get(payload.sub);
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
app.get('/api/reports', (req, res) => {
  const { uf, cidade, bairro } = req.query;
  const where = [];
  const params = [];
  if (uf) { where.push('uf = ? COLLATE NOCASE'); params.push(uf); }
  if (cidade) { where.push('cidade = ? COLLATE NOCASE'); params.push(cidade); }
  if (bairro) { where.push('bairro = ? COLLATE NOCASE'); params.push(bairro); }
  const sql = `SELECT * FROM reports ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY created_at DESC, id DESC LIMIT 100`;
  const rows = db.prepare(sql).all(...params);
  res.json({ reports: rows.map(serializeReport) });
});

app.post('/api/reports', async (req, res) => {
  const { userId, googleSub, uf, cidade, bairro, tipo, descricao, lat, lng } = req.body || {};

  if (!tipo || !TIPOS_PERMITIDOS.includes(tipo)) {
    return res.status(400).json({
      error: `tipo inválido. Valores permitidos: ${TIPOS_PERMITIDOS.join(', ')}.`,
    });
  }
  if (!uf || !cidade || !bairro) {
    return res.status(400).json({ error: 'uf, cidade e bairro são obrigatórios.' });
  }
  if (lat === undefined || lng === undefined || Number.isNaN(Number(lat)) || Number.isNaN(Number(lng))) {
    return res.status(400).json({ error: 'lat e lng são obrigatórios e devem ser números.' });
  }
  const latNum = Number(lat);
  const lngNum = Number(lng);
  if (latNum < -90 || latNum > 90 || lngNum < -180 || lngNum > 180) {
    return res.status(400).json({ error: 'lat/lng fora dos limites geográficos.' });
  }

  const resolved = resolveUserKey({ userId, googleSub });
  if (resolved.error) return res.status(400).json({ error: resolved.error });

  // Valida a localização contra a caixa da cidade quando der para geocodificar.
  const check = await checkLocationInCity(cidade, uf, latNum, lngNum);
  if (!check.ok) {
    return res.status(400).json({
      error: 'lat/lng fora da região da cidade informada.',
      validated: false,
    });
  }

  const info = db.prepare(
    `INSERT INTO reports (user_id, google_sub, uf, cidade, bairro, tipo, descricao, lat, lng, validated)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    resolved.userId, resolved.googleSub,
    String(uf).toUpperCase().slice(0, 2), cidade, bairro, tipo,
    descricao || null, latNum, lngNum, check.validated ? 1 : 0
  );

  const row = db.prepare('SELECT * FROM reports WHERE id = ?').get(info.lastInsertRowid);
  res.status(201).json({ report: serializeReport(row) });
});

// ---------------------------------------------------------------------------
// Votação — um voto por usuário por reporte (votar de novo atualiza o voto)
// ---------------------------------------------------------------------------
app.post('/api/reports/:id/vote', (req, res) => {
  const reportId = Number(req.params.id);
  const { userId, googleSub, vote } = req.body || {};

  if (!Number.isInteger(reportId) || reportId <= 0) {
    return res.status(400).json({ error: 'id do reporte inválido.' });
  }
  if (vote !== 'y' && vote !== 'n') {
    return res.status(400).json({ error: "vote deve ser 'y' (Confirmo) ou 'n' (Fake News)." });
  }
  const report = db.prepare('SELECT id FROM reports WHERE id = ?').get(reportId);
  if (!report) return res.status(404).json({ error: 'Reporte não encontrado.' });

  const resolved = resolveUserKey({ userId, googleSub });
  if (resolved.error) return res.status(400).json({ error: resolved.error });

  db.prepare(
    `INSERT INTO votes (report_id, user_key, vote)
     VALUES (?, ?, ?)
     ON CONFLICT(report_id, user_key) DO UPDATE SET
       vote = excluded.vote, updated_at = datetime('now')`
  ).run(reportId, resolved.userKey, vote);

  res.json({ reportId, votos: voteCounts(reportId) });
});

// ---------------------------------------------------------------------------
// Bairros reais (OpenStreetMap/Overpass), com cache no SQLite
// ---------------------------------------------------------------------------
app.get('/api/bairros', async (req, res) => {
  const { uf, cidade } = req.query;
  if (!uf || !cidade) {
    return res.status(400).json({ error: 'Informe uf e cidade. Ex.: /api/bairros?uf=SP&cidade=Pirassununga' });
  }
  const ufNorm = String(uf).toUpperCase().slice(0, 2);
  const cidadeNorm = String(cidade).trim();

  const cached = getCachedBairros(ufNorm, cidadeNorm);
  if (cached && cached.ageDays < BAIRROS_CACHE_DIAS) {
    return res.json({
      cidade: cidadeNorm,
      uf: ufNorm,
      fonte: cached.fonte,
      bairros: cached.bairros,
      cache: true,
      atualizadoEm: cached.updatedAt,
    });
  }

  try {
    const bairros = await fetchBairrosFromOverpass(cidadeNorm, ufNorm);
    saveCachedBairros(ufNorm, cidadeNorm, bairros);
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
        bairros: cached.bairros,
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

// O Render injeta a porta em process.env.PORT e exige escuta em 0.0.0.0
// (não só localhost) para o health check e o tráfego externo alcançarem o app.
app.listen(PORT, '0.0.0.0', () => {
  console.log(`ClimaBR backend rodando em http://0.0.0.0:${PORT}`);
  console.log(`Banco SQLite: ${DB_PATH}`);
  console.log(
    GOOGLE_OAUTH_CLIENT_ID
      ? 'Login Google: GOOGLE_OAUTH_CLIENT_ID configurado.'
      : 'AVISO: GOOGLE_OAUTH_CLIENT_ID não configurado — /api/auth/google retornará erro até configurar o .env.'
  );
});
