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
 *   POST /api/bairros/sugestao
 *   GET  /api/bairros/sugestoes
 *   POST /api/bairros/sugestoes/:id/aprovar
 *   POST /api/bairros/sugestoes/:id/rejeitar
 *   GET  /api/bairros/limite?uf=XX&cidade=...&bairro=...
 *   GET  /api/push/vapid-public-key
 *   POST /api/push/subscribe
 *
 * Push (dez/2026): quando um reporte cruza o limiar de confirmação
 * (>= 3 votos Confirmo E >= 70% de confirmação), o backend envia uma
 * notificação Web Push para as inscrições da MESMA cidade (mesmo bairro
 * primeiro). O reporte é marcado como notificado (coluna notified) para
 * o envio acontecer uma única vez. Chaves VAPID em variáveis de ambiente
 * (VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY / VAPID_SUBJECT) — sem elas, o
 * envio é ignorado silenciosamente e votos/reportes seguem normais.
 * Validade (09/12): todo reporte vale 6 HORAS a partir da criação
 * (expires_at = created_at + 6h; prazo fixo para todos os tipos). Passado
 * o prazo, GET /api/reports marca o reporte como 'expirado' e ele some
 * da lista pública — o registro continua no banco, nunca é apagado
 * (consulte com ?status=expirado|substituido|todos). Quando um reporte
 * novo é CONFIRMADO (mesmo limiar do push: >= 3 Confirmo e >= 70%), os
 * reportes ativos antigos do MESMO bairro e de tipo DIFERENTE passam a
 * 'substituido' e somem da lista/mapa; mesmo tipo só reforça o existente.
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
const webpush = require('web-push');
const db = require('./db');

const PORT = process.env.PORT || 3000;
const GOOGLE_OAUTH_CLIENT_ID = process.env.GOOGLE_OAUTH_CLIENT_ID || '';
const BAIRROS_CACHE_DIAS = Number(process.env.BAIRROS_CACHE_DIAS || 30);

// ---------------------------------------------------------------------------
// Web Push (VAPID) — chaves SOMENTE por variável de ambiente. A privada
// NUNCA vai para o código, o README, o .env.example ou o GitHub: ela fica
// no arquivo local .vapid-keys.txt (fora do repo) e como variável de
// ambiente no Render (VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY /
// VAPID_SUBJECT). Sem as chaves, o envio de push é ignorado
// silenciosamente (log) e votos/reportes seguem funcionando normalmente.
// ---------------------------------------------------------------------------
const VAPID_PUBLIC_KEY = (process.env.VAPID_PUBLIC_KEY || '').trim();
const VAPID_PRIVATE_KEY = (process.env.VAPID_PRIVATE_KEY || '').trim();
const VAPID_SUBJECT = (process.env.VAPID_SUBJECT || 'mailto:suporte@climabr.app').trim();
const pushConfigured = Boolean(VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY);
if (pushConfigured) {
  webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
} else {
  console.log('Push: VAPID não configurado — notificações push desativadas (votos e reportes seguem normais).');
}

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

// ---------------------------------------------------------------------------
// Validade dos reportes — 6 HORAS (09/12, decisão do Victor; prazo FIXO
// para todos os tipos: um temporal curto e uma seca longa têm a mesma
// validade — prazos por tipo seriam um refinamento futuro).
//   - Todo reporte vale 6h a partir da criação (coluna expires_at =
//     created_at + 6h, preenchida no INSERT). Passado o prazo, ele some
//     da listagem pública e do mapa SOZINHO: GET /api/reports marca os
//     vencidos como status='expirado' antes de listar (marcação preguiçosa
//     — lazy marking) e só devolve os 'ativo'. O registro NUNCA é apagado
//     do banco; dá para consultá-lo com ?status=expirado|substituido|todos.
//   - SUBSTITUIÇÃO: quando um reporte novo é CONFIRMADO — "confirmado"
//     aqui = cruzar o MESMO limiar do push (>= 3 votos Confirmo E >= 70%
//     de confirmação; ver isConfirmedByThreshold) — os reportes ATIVOS
//     mais antigos do MESMO bairro (uf+cidade+bairro) e de tipo DIFERENTE
//     passam a status='substituido' (substituido_por = id do reporte novo)
//     e somem da lista/mapa. Reporte novo do MESMO tipo não substitui:
//     apenas reforça o existente — o marcador do bairro agrega os votos
//     por tipo, então continua um só marcador por bairro.
//   - O PWA aplica o mesmo filtro aos reportes locais (6h a partir do
//     createdAt salvo) e mostra idade + tempo restante no card.
// ---------------------------------------------------------------------------
const REPORT_TTL_HOURS = 6;
const REPORT_TTL_MS = REPORT_TTL_HOURS * 60 * 60 * 1000;

// ---------------------------------------------------------------------------
// Push de confirmação — limiar escolhido: o reporte só vira alerta quando
// é CONFIRMADO PELA MAIORIA com folga:
//   - pelo menos 3 votos Confirmo, E
//   - pelo menos 70% de confirmação (confirmo / total).
// Abaixo disso, nada é enviado. Ao cruzar o limiar pela PRIMEIRA vez, o
// reporte é marcado como notificado (coluna reports.notified) e o push é
// enviado UMA única vez — votos posteriores não reenviam.
// Audiência: inscrições Web Push da MESMA cidade (uf+cidade). O mesmo
// bairro vai primeiro na ordem de envio (mais relevante para quem está
// lá), mas toda a cidade recebe: um evento confirmado num bairro
// interessa à cidade inteira.
// ---------------------------------------------------------------------------
const PUSH_MIN_CONFIRMO = 3;
const PUSH_MIN_PCT = 70;

// Rótulo do tipo no idioma da inscrição (o PWA envia `lang` ao inscrever).
const PUSH_TIPO_LABEL = {
  pt: { Sol: 'Sol', Chuva: 'Chuva', Temporal: 'Temporal', Granizo: 'Granizo', Ventania: 'Ventania', Tremor: 'Tremor', Deslizamento: 'Deslizamento', Nublado: 'Nublado', Nevoeiro: 'Nevoeiro', Geada: 'Geada', Neve: 'Neve', 'Calor Extremo': 'Calor Extremo', 'Frio Intenso': 'Frio Intenso', Alagamento: 'Alagamento', Raios: 'Raios', Tornado: 'Tornado', Seca: 'Seca' },
  en: { Sol: 'Sunny', Chuva: 'Rain', Temporal: 'Storm', Granizo: 'Hail', Ventania: 'Wind', Tremor: 'Tremor', Deslizamento: 'Landslide', Nublado: 'Cloudy', Nevoeiro: 'Fog', Geada: 'Frost', Neve: 'Snow', 'Calor Extremo': 'Extreme Heat', 'Frio Intenso': 'Intense Cold', Alagamento: 'Flooding', Raios: 'Lightning', Tornado: 'Tornado', Seca: 'Drought' },
  es: { Sol: 'Sol', Chuva: 'Lluvia', Temporal: 'Tormenta', Granizo: 'Granizo', Ventania: 'Viento', Tremor: 'Temblor', Deslizamento: 'Deslizamiento', Nublado: 'Nublado', Nevoeiro: 'Niebla', Geada: 'Helada', Neve: 'Nieve', 'Calor Extremo': 'Calor Extremo', 'Frio Intenso': 'Frío Intenso', Alagamento: 'Inundación', Raios: 'Rayos', Tornado: 'Tornado', Seca: 'Sequía' },
};
// Gênero do tipo em PT/ES, para concordar "confirmado/confirmada"
// (ex.: "Chuva confirmada", "Temporal confirmado"). EN não tem gênero.
const PUSH_TIPO_GENERO = {
  pt: { Sol: 'm', Chuva: 'f', Temporal: 'm', Granizo: 'm', Ventania: 'f', Tremor: 'm', Deslizamento: 'm', Nublado: 'm', Nevoeiro: 'm', Geada: 'f', Neve: 'f', 'Calor Extremo': 'm', 'Frio Intenso': 'm', Alagamento: 'm', Raios: 'm', Tornado: 'm', Seca: 'f' },
  es: { Sol: 'm', Chuva: 'f', Temporal: 'f', Granizo: 'm', Ventania: 'm', Tremor: 'm', Deslizamento: 'm', Nublado: 'm', Nevoeiro: 'f', Geada: 'f', Neve: 'f', 'Calor Extremo': 'm', 'Frio Intenso': 'm', Alagamento: 'f', Raios: 'm', Tornado: 'm', Seca: 'f' },
};

function buildPushPayload(lang, report, votos) {
  const l = PUSH_TIPO_LABEL[lang] ? lang : 'pt';
  const label = (PUSH_TIPO_LABEL[l][report.tipo] || report.tipo);
  const n = votos.confirmo;
  const people = n === 1
    ? { pt: '1 pessoa confirmou', en: '1 person confirmed', es: '1 persona lo confirmó' }[l]
    : { pt: `${n} pessoas confirmaram`, en: `${n} people confirmed`, es: `${n} personas lo confirmaron` }[l];
  let body;
  if (l === 'en') {
    body = `${label} confirmed in ${report.bairro}, ${report.cidade} — ${people}`;
  } else {
    const fem = (PUSH_TIPO_GENERO[l][report.tipo] || 'm') === 'f';
    const confirmado = l === 'es' ? (fem ? 'confirmada' : 'confirmado') : (fem ? 'confirmada' : 'confirmado');
    const prep = l === 'es' ? 'en' : 'em';
    body = `${label} ${confirmado} ${prep} ${report.bairro}, ${report.cidade} — ${people}`;
  }
  return {
    title: 'ClimaBR',
    body,
    tag: `climabr-report-${report.id}`,
    url: '/',
    data: {
      reportId: report.id,
      tipo: report.tipo,
      bairro: report.bairro,
      cidade: report.cidade,
      uf: report.uf,
      confirmo: votos.confirmo,
      url: '/',
    },
  };
}

/**
 * Verifica se o reporte cruzou o limiar de confirmação e, se sim, envia
 * o push UMA única vez. Retorna { sent, reason, ... }.
 *   - Sem VAPID configurado: ignora silenciosamente (log) — nunca quebra
 *     o voto ou o reporte.
 *   - Já notificado ou abaixo do limiar: não envia.
 *   - Marca notified=1 ANTES de enviar, com UPDATE condicional
 *     (WHERE notified = 0): se dois votos cruzarem o limiar ao mesmo
 *     tempo, só o primeiro envia.
 *   - Inscrições com erro 410/404 (expiradas/removidas no navegador) são
 *     apagadas do banco; outros erros só geram log e mantêm a inscrição.
 */
async function maybeSendConfirmationPush(reportId, votosPre) {
  if (!pushConfigured) return { sent: false, reason: 'vapid_not_configured' };
  const report = await db.get('SELECT * FROM reports WHERE id = ?', [reportId]);
  if (!report) return { sent: false, reason: 'report_not_found' };
  if (Number(report.notified) === 1) return { sent: false, reason: 'already_notified' };
  const votos = votosPre || (await voteCounts(reportId));
  const reached =
    votos.confirmo >= PUSH_MIN_CONFIRMO &&
    votos.pctConfirmado !== null &&
    votos.pctConfirmado >= PUSH_MIN_PCT;
  if (!reached) return { sent: false, reason: 'below_threshold', votos };

  const marked = await db.run(
    'UPDATE reports SET notified = 1 WHERE id = ? AND notified = 0',
    [reportId]
  );
  if (!marked.changes) return { sent: false, reason: 'already_notified' };

  const subs = await db.query(
    `SELECT * FROM push_subscriptions
      WHERE LOWER(uf) = LOWER(?) AND LOWER(cidade) = LOWER(?)
      ORDER BY CASE WHEN LOWER(bairro) = LOWER(?) THEN 0 ELSE 1 END, id ASC`,
    [report.uf, report.cidade, report.bairro]
  );
  let sent = 0;
  let removed = 0;
  for (const sub of subs) {
    const payload = JSON.stringify(
      buildPushPayload(sub.lang || 'pt', report, votos)
    );
    try {
      await webpush.sendNotification(
        { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
        payload
      );
      sent++;
    } catch (err) {
      if (err && (err.statusCode === 410 || err.statusCode === 404)) {
        // Inscrição expirada ou removida no navegador: apaga para não
        // tentar de novo a cada alerta.
        await db.run('DELETE FROM push_subscriptions WHERE id = ?', [sub.id]);
        removed++;
      } else {
        console.warn('[push] falha ao enviar para inscrição', sub.id + ':', err && err.message);
      }
    }
  }
  console.log(
    `[push] reporte ${reportId} (${report.tipo} em ${report.bairro}, ${report.cidade} — ${votos.confirmo} confirmo, ${votos.pctConfirmado}%): ${sent} enviado(s), ${removed} inscrição(ões) removida(s), ${subs.length} na cidade.`
  );
  return { sent: true, sentCount: sent, removedCount: removed, total: subs.length, votos };
}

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

// "Confirmado" = cruzou o limiar do push: >= 3 Confirmo E >= 70% de
// confirmação. É o MESMO critério usado para enviar o push e para
// substituir reportes antigos do bairro (ver REPORT_TTL acima). Não basta
// o primeiro voto Confirmo: um voto só não derruba o reporte anterior.
function isConfirmedByThreshold(votos) {
  return (
    votos.confirmo >= PUSH_MIN_CONFIRMO &&
    votos.pctConfirmado !== null &&
    votos.pctConfirmado >= PUSH_MIN_PCT
  );
}

// Marca como 'expirado' todo reporte ativo cujo prazo de 6h já passou.
// Nunca apaga o registro — só muda o status. Chamado no início de
// GET /api/reports (marcação preguiçosa); o SELECT depois só pega 'ativo'.
async function markExpiredReports() {
  const res = await db.run(
    `UPDATE reports SET status = 'expirado' WHERE status = 'ativo' AND expires_at <= ${db.nowExpr}`
  );
  return res.changes || 0;
}

// Substituição (09/12): se o reporte acabou de ser confirmado (limiar do
// push), os reportes ATIVOS mais antigos do MESMO bairro e de tipo
// DIFERENTE passam a 'substituido' e somem da lista/mapa. Mesmo tipo não
// substitui (só reforça). Idempotente: rodar de novo não muda nada, pois
// os já substituídos não estão mais 'ativo'. Retorna quantos substituiu.
async function maybeSubstituteOlderReports(reportId, votos) {
  if (!isConfirmedByThreshold(votos)) return { substituted: 0 };
  const report = await db.get('SELECT * FROM reports WHERE id = ?', [reportId]);
  if (!report || (report.status && report.status !== 'ativo')) return { substituted: 0 };
  const res = await db.run(
    `UPDATE reports SET status = 'substituido', substituido_por = ?
      WHERE status = 'ativo'
        AND id <> ? AND id < ?
        AND LOWER(uf) = LOWER(?) AND LOWER(cidade) = LOWER(?) AND LOWER(bairro) = LOWER(?)
        AND LOWER(tipo) <> LOWER(?)
        AND expires_at > ${db.nowExpr}`,
    [reportId, reportId, reportId, report.uf, report.cidade, report.bairro, report.tipo]
  );
  const substituted = res.changes || 0;
  if (substituted > 0) {
    console.log(
      `[validade] reporte ${reportId} (${report.tipo} em ${report.bairro}, ${report.cidade}) confirmado: ${substituted} reporte(s) antigo(s) de outro tipo substituído(s).`
    );
  }
  return { substituted };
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
  const createdMs = db.tsMs(row.created_at);
  const expiresMs = db.tsMs(row.expires_at);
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
    // createdAt/expiresAt em ISO (UTC) — o PWA calcula idade e tempo
    // restante a partir daqui. status: 'ativo' | 'expirado' | 'substituido'.
    createdAt: createdMs ? new Date(createdMs).toISOString() : row.created_at,
    expiresAt: expiresMs ? new Date(expiresMs).toISOString() : null,
    status: row.status || 'ativo',
    substituidoPor: row.substituido_por || null,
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
// Bairros aprovados + regra do Centro único (09/12)
// ---------------------------------------------------------------------------
// Bairros aprovados na conferência humana (tabela bairros_aprovados):
// entram na lista junto com os do OpenStreetMap.
async function getApprovedBairros(uf, cidade) {
  const rows = await db.query(
    'SELECT nome FROM bairros_aprovados WHERE LOWER(uf) = LOWER(?) AND LOWER(cidade) = LOWER(?) ORDER BY nome',
    [uf, cidade]
  );
  return rows.map((r) => r.nome);
}

// Regra do Centro único (decisão 09/12): quando a cidade tem MENOS DE 3
// bairros mapeados — contando a lista do OpenStreetMap + os bairros
// aprovados — a lista passa a ser só ["Centro"]. Cidades pequenas muitas
// vezes não têm bairros mapeados no OSM (ou têm 1–2); mostrar uma lista
// quase vazia confunde mais do que ajuda, e "Centro" cobre a cidade
// inteira. O PWA já tem a opção "Outro" no fim da lista, então o usuário
// continua podendo digitar/sugerir outro bairro.
// Retorna { bairros, centroUnico, totalMapeado }.
const BAIRROS_MINIMO_PARA_LISTA = 3;
function aplicarRegraCentroUnico(bairros) {
  const totalMapeado = (bairros || []).length;
  if (totalMapeado < BAIRROS_MINIMO_PARA_LISTA) {
    return { bairros: ['Centro'], centroUnico: true, totalMapeado };
  }
  return { bairros, centroUnico: false, totalMapeado };
}

// Junta OSM + aprovados, deduplica e aplica a regra do Centro único.
async function montarListaBairros(uf, cidade, bairrosOsm) {
  const aprovados = await getApprovedBairros(uf, cidade);
  const merged = dedupeBairros([...(bairrosOsm || []), ...aprovados]);
  return aplicarRegraCentroUnico(merged);
}

// ---------------------------------------------------------------------------
// Limite (polígono) de um bairro — OpenStreetMap (09/12)
// ---------------------------------------------------------------------------
// Nem todo bairro tem limite mapeado no OSM: bairros sem relação/way de
// limite (place=suburb/neighbourhood) não devolvem polígono — nesse caso
// o endpoint responde 404 com code 'limite_nao_encontrado' e o PWA
// desenha um círculo APROXIMADO em volta do ponto do bairro (não oficial).
// Estratégia: 1) Nominatim com polygon_geojson=1 (costuma ter o polígono
// de bairros de cidades grandes); 2) Overpass na área da cidade, com
// `out geom`, montando o anel a partir da way ou dos membros 'outer' da
// relação. Só polígonos encontrados entram no cache (30 dias); o 404 não
// é cacheado, porque o OSM pode ganhar o limite depois.
const LIMITE_CACHE_DIAS = BAIRROS_CACHE_DIAS;

async function getCachedLimite(uf, cidade, bairro) {
  const row = await db.get(
    'SELECT * FROM bairros_limite_cache WHERE LOWER(uf) = LOWER(?) AND LOWER(cidade) = LOWER(?) AND LOWER(bairro) = LOWER(?)',
    [uf, cidade, bairro]
  );
  if (!row) return null;
  const ageDays = (Date.now() - db.tsMs(row.updated_at)) / 86400000;
  if (ageDays >= LIMITE_CACHE_DIAS) return null;
  try {
    return { geojson: JSON.parse(row.geojson), fonte: row.fonte, cache: true };
  } catch (e) {
    return null;
  }
}

async function saveCachedLimite(uf, cidade, bairro, geojson, fonte) {
  await db.run(
    `INSERT INTO bairros_limite_cache (uf, cidade, bairro, geojson, fonte, updated_at)
     VALUES (?, ?, ?, ?, ?, ${db.nowExpr})
     ON CONFLICT(uf, cidade, bairro) DO UPDATE SET
       geojson = excluded.geojson, fonte = excluded.fonte, updated_at = ${db.nowExpr}`,
    [uf, cidade, bairro, JSON.stringify(geojson), fonte || 'OpenStreetMap']
  );
}

// GeoJSON válido? Polygon ou MultiPolygon, com pelo menos um anel de 4+
function geojsonValido(gj) {
  if (!gj || (gj.type !== 'Polygon' && gj.type !== 'MultiPolygon')) return false;
  const polys = gj.type === 'Polygon' ? [gj.coordinates] : gj.coordinates;
  if (!Array.isArray(polys) || polys.length === 0) return false;
  return polys.every((poly) =>
    Array.isArray(poly) && poly.length > 0 &&
    poly.every((ring) =>
      Array.isArray(ring) && ring.length >= 4 &&
      ring.every((pt) => Array.isArray(pt) && pt.length >= 2 && Number.isFinite(pt[0]) && Number.isFinite(pt[1]))
    )
  );
}

// 1) Nominatim: busca "<bairro>, <cidade>, <uf>, Brasil" com polígono.
async function fetchLimiteViaNominatim(bairro, cidade, uf) {
  const url = `${NOMINATIM_URL}?${new URLSearchParams({
    format: 'json',
    polygon_geojson: '1',
    addressdetails: '1',
    limit: '5',
    q: `${bairro}, ${cidade}, ${uf}, Brasil`,
  })}`;
  const res = await fetch(url, {
    headers: { 'User-Agent': USER_AGENT },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`Nominatim respondeu HTTP ${res.status}`);
  const results = await res.json();
  if (!Array.isArray(results)) return null;
  for (const r of results) {
    const addr = r.address || {};
    const nomeLocal = addr.suburb || addr.neighbourhood || addr.quarter || addr.city_district || null;
    // Aceita só quando o resultado é de fato este bairro (e não a cidade
    // inteira ou outro bairro homônimo) e traz polígono.
    if (!nomeLocal || !namesMatch(nomeLocal, bairro)) continue;
    if (!geojsonValido(r.geojson)) continue;
    return { geojson: r.geojson, fonte: 'OpenStreetMap/Nominatim' };
  }
  return null;
}

// Junta segmentos de way (listas de [lng, lat]) num anel, ligando ponta
// com ponta (o segmento pode precisar ser invertido). Retorna os anéis
// fechados encontrados; segmentos que não fecham são descartados.
function stitchRings(segments) {
  const key = (pt) => `${pt[0].toFixed(6)},${pt[1].toFixed(6)}`;
  const pool = segments.map((s) => s.slice());
  const rings = [];
  while (pool.length > 0) {
    let ring = pool.shift();
    let grew = true;
    while (grew) {
      grew = false;
      if (key(ring[0]) === key(ring[ring.length - 1]) && ring.length >= 4) break;
      for (let i = 0; i < pool.length; i++) {
        const seg = pool[i];
        if (key(seg[0]) === key(ring[ring.length - 1])) {
          ring = ring.concat(seg.slice(1)); pool.splice(i, 1); grew = true; break;
        }
        if (key(seg[seg.length - 1]) === key(ring[ring.length - 1])) {
          ring = ring.concat(seg.slice(0, -1).reverse()); pool.splice(i, 1); grew = true; break;
        }
        if (key(seg[seg.length - 1]) === key(ring[0])) {
          ring = seg.slice(0, -1).concat(ring); pool.splice(i, 1); grew = true; break;
        }
        if (key(seg[0]) === key(ring[0])) {
          ring = seg.slice(1).reverse().concat(ring); pool.splice(i, 1); grew = true; break;
        }
      }
    }
    if (ring.length >= 4 && key(ring[0]) === key(ring[ring.length - 1])) {
      rings.push(ring);
    }
  }
  return rings;
}

// 2) Overpass: ways/relações place=suburb|neighbourhood|quarter com o nome
// do bairro, dentro da área administrativa da cidade, com `out geom`.
async function fetchLimiteViaOverpass(bairro, cidade, uf) {
  const place = await geocodeCity(cidade, uf);
  if (!place) return null;
  const placeFilter = '"place"~"^(suburb|neighbourhood|quarter)$"';
  let elements = [];
  if (place.osm_type === 'relation') {
    const areaId = 3600000000 + Number(place.osm_id);
    try {
      elements = await overpassQuery(
        `[out:json][timeout:60]; area(${areaId})->.a; ` +
          `(way[${placeFilter}](area.a); relation[${placeFilter}](area.a);); out geom;`
      );
    } catch (err) {
      console.warn('[limite] Overpass por área falhou:', err.message);
      return null;
    }
  } else if (place.boundingbox) {
    const [south, north, west, east] = place.boundingbox.map(Number);
    elements = await overpassQuery(
      `[out:json][timeout:60]; ` +
        `(way[${placeFilter}](${south},${west},${north},${east}); ` +
        `relation[${placeFilter}](${south},${west},${north},${east});); out geom;`
    );
  } else {
    return null;
  }
  const candidatos = (elements || []).filter(
    (el) => el.tags && el.tags.name && namesMatch(el.tags.name, bairro)
  );
  // Prefere o nome exato (normalizado); senão, o primeiro candidato.
  candidatos.sort((a, b) => {
    const aExact = norm(a.tags.name) === norm(bairro) ? 0 : 1;
    const bExact = norm(b.tags.name) === norm(bairro) ? 0 : 1;
    return aExact - bExact;
  });
  for (const el of candidatos) {
    let geojson = null;
    if (el.type === 'way' && Array.isArray(el.geometry) && el.geometry.length >= 4) {
      const ring = el.geometry.map((p) => [p.lon, p.lat]);
      if (ring[0][0] !== ring[ring.length - 1][0] || ring[0][1] !== ring[ring.length - 1][1]) ring.push(ring[0]);
      geojson = { type: 'Polygon', coordinates: [ring] };
    } else if (el.type === 'relation' && Array.isArray(el.members)) {
      const outerSegs = el.members
        .filter((m) => m.role === 'outer' && Array.isArray(m.geometry) && m.geometry.length >= 2)
        .map((m) => m.geometry.map((p) => [p.lon, p.lat]));
      const rings = stitchRings(outerSegs);
      if (rings.length === 1) geojson = { type: 'Polygon', coordinates: [rings[0]] };
      else if (rings.length > 1) geojson = { type: 'MultiPolygon', coordinates: rings.map((r) => [r]) };
    }
    if (geojson && geojsonValido(geojson)) return { geojson, fonte: 'OpenStreetMap/Overpass' };
  }
  return null;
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
    'POST /api/bairros/sugestao',
    'GET /api/bairros/sugestoes',
    'POST /api/bairros/sugestoes/:id/aprovar',
    'GET /api/bairros/limite',
    'GET /api/push/vapid-public-key',
    'POST /api/push/subscribe',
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
  // Validade de 6h (09/12): antes de listar, marca como 'expirado' os
  // reportes ativos cujo prazo passou (o registro continua no banco).
  // Por padrão só devolve os 'ativo'; ?status=expirado|substituido|todos
  // permite consultar os fora da lista pública (ex.: conferência/debug).
  const statusFilter = String(req.query.status || 'ativo').toLowerCase();
  try {
    await markExpiredReports();
  } catch (err) {
    console.warn('[validade] falha ao marcar expirados:', err.message);
  }
  const where = [];
  const params = [];
  if (statusFilter === 'todos') {
    // sem filtro de status
  } else if (['ativo', 'expirado', 'substituido'].includes(statusFilter)) {
    where.push('status = ?');
    params.push(statusFilter);
  } else {
    where.push("status = 'ativo'");
  }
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
    `INSERT INTO reports (user_id, google_sub, uf, cidade, bairro, bairro_custom, tipo, descricao, lat, lng, validated, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${db.expiresExpr})`,
    [
      resolved.userId, resolved.googleSub,
      ufNorm, cidadeNorm, bairroNorm, bairroCustom, tipo,
      descricao || null, latNum, lngNum, check.validated ? 1 : 0,
    ]
  );

  const row = await db.get('SELECT * FROM reports WHERE id = ?', [info.id]);
  // Reporte novo tem 0 votos e nunca cruza o limiar de confirmação, mas a
  // checagem fica aqui também para o fluxo ser único (voto OU criação).
  maybeSendConfirmationPush(info.id).catch((err) =>
    console.warn('[push] erro ao verificar limiar após criar reporte:', err.message)
  );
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
  const report = await db.get('SELECT * FROM reports WHERE id = ?', [reportId]);
  if (!report) return res.status(404).json({ error: 'Reporte não encontrado.' });
  // Validade de 6h (09/12): não dá para votar num reporte que já saiu da
  // lista pública (expirado ou substituído por um novo confirmado).
  if (report.status && report.status !== 'ativo') {
    return res.status(410).json({
      error: report.status === 'expirado'
        ? 'Este reporte expirou (vale 6 horas a partir da criação).'
        : 'Este reporte foi substituído por um reporte novo confirmado no mesmo bairro.',
      code: report.status === 'expirado' ? 'report_expired' : 'report_substituido',
    });
  }
  if (report.expires_at && db.tsMs(report.expires_at) <= Date.now()) {
    await markExpiredReports();
    return res.status(410).json({
      error: 'Este reporte expirou (vale 6 horas a partir da criação).',
      code: 'report_expired',
    });
  }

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

  const votos = await voteCounts(reportId);
  // Limiar de confirmação: se este voto fez o reporte cruzar (>= 3 Confirmo
  // e >= 70%), o push é enviado UMA vez. Fire-and-forget de propósito: o
  // envio nunca atrasa nem quebra a resposta do voto.
  maybeSendConfirmationPush(reportId, votos).catch((err) =>
    console.warn('[push] erro ao verificar limiar após voto:', err.message)
  );
  // Validade/substituição (09/12): se este voto CONFIRMOU o reporte
  // (mesmo limiar do push), os reportes ativos antigos do MESMO bairro e
  // de tipo DIFERENTE são marcados como substituídos e somem da lista.
  // Aguardado (é só um UPDATE local) para a resposta já refletir a lista.
  try {
    await maybeSubstituteOlderReports(reportId, votos);
  } catch (err) {
    console.warn('[validade] erro ao verificar substituição após voto:', err.message);
  }

  res.json({ reportId, votos, nextVoteInSeconds: VOTE_COOLDOWN_SECONDS });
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
    // (ex.: São Paulo com 656 nomes) voltam já sem duplicatas. Soma os
    // bairros aprovados e aplica a regra do Centro único (< 3 -> só Centro).
    const lista = await montarListaBairros(ufNorm, cidadeNorm, dedupeBairros(cached.bairros));
    return res.json({
      cidade: cidadeNorm,
      uf: ufNorm,
      fonte: cached.fonte,
      bairros: lista.bairros,
      centroUnico: lista.centroUnico,
      totalMapeado: lista.totalMapeado,
      cache: true,
      atualizadoEm: cached.updatedAt,
    });
  }

  try {
    const bairros = await fetchBairrosFromOverpass(cidadeNorm, ufNorm);
    await saveCachedBairros(ufNorm, cidadeNorm, bairros);
    const lista = await montarListaBairros(ufNorm, cidadeNorm, bairros);
    return res.json({
      cidade: cidadeNorm,
      uf: ufNorm,
      fonte: 'OpenStreetMap/Overpass',
      bairros: lista.bairros,
      centroUnico: lista.centroUnico,
      totalMapeado: lista.totalMapeado,
      cache: false,
      atualizadoEm: new Date().toISOString(),
    });
  } catch (err) {
    console.warn('[bairros] fonte externa falhou:', err.message);
    if (cached) {
      const lista = await montarListaBairros(ufNorm, cidadeNorm, dedupeBairros(cached.bairros));
      return res.json({
        cidade: cidadeNorm,
        uf: ufNorm,
        fonte: cached.fonte,
        bairros: lista.bairros,
        centroUnico: lista.centroUnico,
        totalMapeado: lista.totalMapeado,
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
// Sugestão de bairro novo — alfinete "Outro" (09/12)
// ---------------------------------------------------------------------------
// O usuário sugere um bairro que não está na lista, digitando o nome e,
// opcionalmente, soltando um alfinete no mapa (lat/lng). Sem alfinete, a
// sugestão vai só com o nome (lat/lng null). A sugestão nasce PENDENTE e
// NÃO aparece na lista de bairros: só depois de conferência humana
// (POST /api/bairros/sugestoes/:id/aprovar) o bairro entra na lista da
// cidade (tabela bairros_aprovados). Identidade: a mesma de reportes e
// votos (resolveActor) — usuário Google precisa de idToken válido (401
// sem ele); usuário local/manual usa localId.
// ATENÇÃO — sem autenticação de administrador ainda: os endpoints de
// conferência (listar pendentes, aprovar, rejeitar) são abertos e devem
// ser usados só pelo Victor/curador (ex.: via curl) até existir um login
// de admin. Não exponha esses endpoints no app público além da sugestão.
function serializeSugestao(row) {
  return {
    id: row.id,
    uf: row.uf,
    cidade: row.cidade,
    nome: row.nome,
    lat: row.lat === null || row.lat === undefined ? null : Number(row.lat),
    lng: row.lng === null || row.lng === undefined ? null : Number(row.lng),
    userKey: row.user_key,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

app.post('/api/bairros/sugestao', async (req, res) => {
  const { uf, cidade, nome, lat, lng } = req.body || {};
  if (!uf || !cidade || !nome) {
    return res.status(400).json({ error: 'uf, cidade e nome são obrigatórios.' });
  }
  const nomeNorm = String(nome).trim();
  if (nomeNorm.length < 2 || nomeNorm.length > 80) {
    return res.status(400).json({ error: 'nome inválido (2 a 80 caracteres).' });
  }
  let latNum = null;
  let lngNum = null;
  if (lat !== undefined && lat !== null && lat !== '' || lng !== undefined && lng !== null && lng !== '') {
    if (lat === undefined || lat === null || lat === '' || lng === undefined || lng === null || lng === '' ||
        Number.isNaN(Number(lat)) || Number.isNaN(Number(lng))) {
      return res.status(400).json({ error: 'lat e lng devem vir juntos e ser números (ou nenhum dos dois).' });
    }
    latNum = Number(lat);
    lngNum = Number(lng);
    if (latNum < -90 || latNum > 90 || lngNum < -180 || lngNum > 180) {
      return res.status(400).json({ error: 'lat/lng fora dos limites geográficos.' });
    }
  }
  const ufNorm = String(uf).toUpperCase().slice(0, 2);
  const cidadeNorm = String(cidade).trim();

  const resolved = await resolveActor(req);
  if (resolved.error) {
    return res.status(resolved.status || 400).json({ error: resolved.error, code: resolved.code || undefined });
  }

  // Duplicata: já existe sugestão pendente com este nome nesta cidade?
  const pendente = await db.get(
    "SELECT id FROM bairro_sugestoes WHERE LOWER(uf) = LOWER(?) AND LOWER(cidade) = LOWER(?) AND LOWER(nome) = LOWER(?) AND status = 'pendente'",
    [ufNorm, cidadeNorm, nomeNorm]
  );
  if (pendente) {
    return res.status(409).json({ error: 'Já existe uma sugestão pendente com este nome nesta cidade.', code: 'sugestao_duplicada', sugestaoId: pendente.id });
  }
  // Já aprovado (já está na lista)?
  const aprovado = await db.get(
    'SELECT id FROM bairros_aprovados WHERE LOWER(uf) = LOWER(?) AND LOWER(cidade) = LOWER(?) AND LOWER(nome) = LOWER(?)',
    [ufNorm, cidadeNorm, nomeNorm]
  );
  if (aprovado) {
    return res.status(409).json({ error: 'Este bairro já está na lista da cidade.', code: 'bairro_ja_existe' });
  }

  const info = await db.insert(
    'INSERT INTO bairro_sugestoes (uf, cidade, nome, lat, lng, user_key) VALUES (?, ?, ?, ?, ?, ?)',
    [ufNorm, cidadeNorm, nomeNorm, latNum, lngNum, resolved.userKey]
  );
  const row = await db.get('SELECT * FROM bairro_sugestoes WHERE id = ?', [info.id]);
  res.status(201).json({ sugestao: serializeSugestao(row) });
});

// Lista sugestões para conferência humana. Por padrão, só as pendentes;
// ?status=aprovado|rejeitado|pendente|todas filtra. Ordenadas da mais
// antiga para a mais recente (fila de revisão).
app.get('/api/bairros/sugestoes', async (req, res) => {
  const status = String(req.query.status || 'pendente').toLowerCase();
  const validos = ['pendente', 'aprovado', 'rejeitado', 'todas'];
  if (!validos.includes(status)) {
    return res.status(400).json({ error: `status inválido. Use: ${validos.join(', ')}.` });
  }
  const rows = status === 'todas'
    ? await db.query('SELECT * FROM bairro_sugestoes ORDER BY created_at ASC, id ASC')
    : await db.query('SELECT * FROM bairro_sugestoes WHERE status = ? ORDER BY created_at ASC, id ASC', [status]);
  res.json({ sugestoes: rows.map(serializeSugestao) });
});

// Aprovar: marca a sugestão como aprovada e insere o bairro em
// bairros_aprovados — a partir daí ele aparece em GET /api/bairros (e
// conta para a regra do Centro único). Idempotente: aprovar de novo uma
// sugestão já aprovada devolve o mesmo resultado sem duplicar.
app.post('/api/bairros/sugestoes/:id/aprovar', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ error: 'id da sugestão inválido.' });
  }
  const sug = await db.get('SELECT * FROM bairro_sugestoes WHERE id = ?', [id]);
  if (!sug) return res.status(404).json({ error: 'Sugestão não encontrada.', code: 'sugestao_nao_encontrada' });
  if (sug.status === 'rejeitado') {
    return res.status(409).json({ error: 'Sugestão rejeitada anteriormente; crie uma nova sugestão se o bairro for válido.', code: 'sugestao_rejeitada' });
  }
  await db.run(
    `UPDATE bairro_sugestoes SET status = 'aprovado', updated_at = ${db.nowExpr} WHERE id = ?`,
    [id]
  );
  await db.run(
    `INSERT INTO bairros_aprovados (uf, cidade, nome, sugestao_id)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(uf, cidade, nome) DO NOTHING`,
    [sug.uf, sug.cidade, sug.nome, sug.id]
  );
  const row = await db.get('SELECT * FROM bairro_sugestoes WHERE id = ?', [id]);
  res.json({ sugestao: serializeSugestao(row), bairroNaLista: true });
});

// Rejeitar: marca a sugestão como rejeitada (não entra na lista). Serve
// para limpar a fila de conferência sem apagar o registro.
app.post('/api/bairros/sugestoes/:id/rejeitar', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ error: 'id da sugestão inválido.' });
  }
  const sug = await db.get('SELECT * FROM bairro_sugestoes WHERE id = ?', [id]);
  if (!sug) return res.status(404).json({ error: 'Sugestão não encontrada.', code: 'sugestao_nao_encontrada' });
  await db.run(
    `UPDATE bairro_sugestoes SET status = 'rejeitado', updated_at = ${db.nowExpr} WHERE id = ?`,
    [id]
  );
  const row = await db.get('SELECT * FROM bairro_sugestoes WHERE id = ?', [id]);
  res.json({ sugestao: serializeSugestao(row), bairroNaLista: false });
});

// ---------------------------------------------------------------------------
// Limite (polígono) de um bairro (09/12)
// ---------------------------------------------------------------------------
// GET /api/bairros/limite?uf=SP&cidade=São Paulo&bairro=Moema
// Resposta (200): { uf, cidade, bairro, fonte, cache, geojson }
//   geojson: { type: 'Polygon' | 'MultiPolygon', coordinates: [[[lng, lat], ...]] }
// Sem polígono no OSM: 404 { error, code: 'limite_nao_encontrado' } — o
// PWA desenha então um círculo APROXIMADO em volta do ponto do bairro.
// Falha nas fontes externas (Nominatim/Overpass fora do ar): 502 com
// code 'limite_indisponivel'. O mapa nunca quebra por causa disso: o PWA
// trata 404 e 502 desenhando nada (ou o círculo, no caso do 404).
app.get('/api/bairros/limite', async (req, res) => {
  const { uf, cidade, bairro } = req.query;
  if (!uf || !cidade || !bairro) {
    return res.status(400).json({ error: 'Informe uf, cidade e bairro. Ex.: /api/bairros/limite?uf=SP&cidade=São Paulo&bairro=Moema' });
  }
  const ufNorm = String(uf).toUpperCase().slice(0, 2);
  const cidadeNorm = String(cidade).trim();
  const bairroNorm = String(bairro).trim();

  const cached = await getCachedLimite(ufNorm, cidadeNorm, bairroNorm);
  if (cached) {
    return res.json({
      uf: ufNorm, cidade: cidadeNorm, bairro: bairroNorm,
      fonte: cached.fonte, cache: true, geojson: cached.geojson,
    });
  }

  try {
    let found = null;
    try {
      found = await fetchLimiteViaNominatim(bairroNorm, cidadeNorm, ufNorm);
    } catch (err) {
      console.warn('[limite] Nominatim falhou, tentando Overpass:', err.message);
    }
    if (!found) {
      found = await fetchLimiteViaOverpass(bairroNorm, cidadeNorm, ufNorm);
    }
    if (!found) {
      return res.status(404).json({
        uf: ufNorm, cidade: cidadeNorm, bairro: bairroNorm,
        error: 'Limite do bairro não encontrado no OpenStreetMap.',
        code: 'limite_nao_encontrado',
      });
    }
    await saveCachedLimite(ufNorm, cidadeNorm, bairroNorm, found.geojson, found.fonte);
    return res.json({
      uf: ufNorm, cidade: cidadeNorm, bairro: bairroNorm,
      fonte: found.fonte, cache: false, geojson: found.geojson,
    });
  } catch (err) {
    console.warn('[limite] fontes externas falharam:', err.message);
    return res.status(502).json({
      uf: ufNorm, cidade: cidadeNorm, bairro: bairroNorm,
      error: 'Não foi possível consultar o limite do bairro agora. Tente novamente mais tarde.',
      code: 'limite_indisponivel',
    });
  }
});

// ---------------------------------------------------------------------------
// Notificações push (Web Push / VAPID)
// ---------------------------------------------------------------------------
// Chave pública VAPID — o PWA busca aqui para criar a inscrição push.
// Só a chave PÚBLICA sai do servidor; a privada nunca aparece em resposta.
app.get('/api/push/vapid-public-key', (req, res) => {
  if (!pushConfigured) {
    return res.status(503).json({
      error: 'Push não configurado no servidor (chaves VAPID ausentes).',
      code: 'push_not_configured',
    });
  }
  res.json({ publicKey: VAPID_PUBLIC_KEY });
});

// Inscrever este aparelho/navegador para receber alertas da cidade.
// Corpo: { subscription: { endpoint, keys: { p256dh, auth } },
//          uf, cidade, bairro?, lang?, ...identidade }
// Identidade: a MESMA validação de reportes/votos (resolveActor) — usuário
// Google precisa de idToken válido (401 sem ele); usuário local/manual usa
// localId. O endpoint é único por navegador/aparelho: inscrever de novo
// (mesmo endpoint) atualiza uf/cidade/bairro/lang em vez de duplicar.
// 201 na primeira inscrição, 200 quando atualiza uma inscrição existente.
app.post('/api/push/subscribe', async (req, res) => {
  const { subscription, uf, cidade, bairro, lang } = req.body || {};
  const sub = subscription || {};
  if (!sub.endpoint || typeof sub.endpoint !== 'string' || !sub.keys || !sub.keys.p256dh || !sub.keys.auth) {
    return res.status(400).json({ error: 'subscription inválida: endpoint e keys.p256dh/auth são obrigatórios.' });
  }
  if (!sub.endpoint.startsWith('https://')) {
    return res.status(400).json({ error: 'subscription inválida: o endpoint precisa ser https.' });
  }
  if (!uf || !cidade) {
    return res.status(400).json({ error: 'uf e cidade são obrigatórios (definem quem recebe o alerta).' });
  }
  const langNorm = ['pt', 'en', 'es'].includes(String(lang)) ? String(lang) : 'pt';

  const resolved = await resolveActor(req);
  if (resolved.error) {
    return res.status(resolved.status || 400).json({ error: resolved.error, code: resolved.code || undefined });
  }

  const existing = await db.get('SELECT id FROM push_subscriptions WHERE endpoint = ?', [sub.endpoint]);
  await db.run(
    `INSERT INTO push_subscriptions (endpoint, p256dh, auth, user_key, uf, cidade, bairro, lang, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ${db.nowExpr}, ${db.nowExpr})
     ON CONFLICT(endpoint) DO UPDATE SET
       p256dh = excluded.p256dh,
       auth = excluded.auth,
       user_key = excluded.user_key,
       uf = excluded.uf,
       cidade = excluded.cidade,
       bairro = excluded.bairro,
       lang = excluded.lang,
       updated_at = ${db.nowExpr}`,
    [
      sub.endpoint, sub.keys.p256dh, sub.keys.auth, resolved.userKey,
      String(uf).toUpperCase().slice(0, 2), String(cidade).trim(),
      bairro ? String(bairro).trim() : null, langNorm,
    ]
  );
  res.status(existing ? 200 : 201).json({ ok: true, subscribed: true });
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
    console.log(
      pushConfigured
        ? 'Push: VAPID configurado — notificações de confirmação ativas.'
        : 'Push: VAPID não configurado — notificações push desativadas.'
    );
  });
}).catch((err) => {
  console.error('Falha ao inicializar o banco de dados:', err);
  process.exit(1);
});
