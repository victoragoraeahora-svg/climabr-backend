/**
 * ClimaBR — Camada de banco de dados (db.js)
 *
 * Dois motores, uma interface:
 *   - PostgreSQL (driver `pg`) quando DATABASE_URL está configurada
 *     (Render — banco gerenciado, dados sobrevivem a deploys/restarts).
 *   - SQLite (better-sqlite3) quando não está — uso local, sem setup.
 *
 * Interface (tudo async, para o mesmo código servir nos dois motores):
 *   query(sql, params) -> linhas (SELECT)
 *   get(sql, params)   -> primeira linha ou undefined
 *   run(sql, params)   -> { changes }
 *   insert(sql, params)-> { id } (id da linha inserida)
 *   exec(sql)          -> executa DDL
 *   init()             -> cria as tabelas se não existirem
 *
 * Convenções para o SQL ser portátil entre os dois motores:
 *   - Placeholders sempre `?` — a camada traduz para $1, $2... no Postgres.
 *   - Comparações sem acento de caixa: LOWER(col) = LOWER(?) (nunca
 *     COLLATE NOCASE, que só existe no SQLite).
 *   - Timestamps: o banco preenche created_at/updated_at com o default
 *     (datetime('now') no SQLite, now() no Postgres). No JavaScript,
 *     converta com db.tsMs(valor), que aceita os dois formatos.
 *   - Expressão "agora" para upserts: db.nowExpr
 *     ('datetime(\'now\')' no SQLite, 'now()' no Postgres).
 *   - IDs: AUTOINCREMENT no SQLite, GENERATED ALWAYS AS IDENTITY no Postgres.
 */
const path = require('path');
const fs = require('fs');

const DATABASE_URL = (process.env.DATABASE_URL || '').trim();
const isPostgres = Boolean(DATABASE_URL);

let sqliteDb = null;
let pgPool = null;

if (isPostgres) {
  // O Postgres gerenciado do Render exige SSL; rejectUnauthorized: false é
  // o padrão recomendado pelo Render para conexões com o banco interno.
  const { Pool } = require('pg');
  pgPool = new Pool({
    connectionString: DATABASE_URL,
    ssl: process.env.PGSSL === 'false' ? false : { rejectUnauthorized: false },
  });
  pgPool.on('error', (err) => console.error('[db] erro no pool do Postgres:', err.message));
} else {
  const Database = require('better-sqlite3');
  // DB_PATH pode ser relativo (ex.: ./climabr.db) ou absoluto (ex.:
  // /var/data/climabr.db num disco persistente do Render). Resolve para
  // absoluto a partir da pasta do backend, para o banco não depender do
  // diretório de onde o processo foi iniciado.
  const DB_PATH = path.isAbsolute(process.env.DB_PATH || '')
    ? process.env.DB_PATH
    : path.join(__dirname, process.env.DB_PATH || './climabr.db');
  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  sqliteDb = new Database(DB_PATH);
  sqliteDb.pragma('journal_mode = WAL');
  sqliteDb.pragma('foreign_keys = ON');
}

// Traduz placeholders `?` para $1, $2... (só o Postgres precisa).
// Atenção: nenhum SQL deste projeto usa `?` dentro de literal de string.
function toPgParams(sql) {
  let i = 0;
  return sql.replace(/\?/g, () => `$${++i}`);
}

async function query(sql, params = []) {
  if (isPostgres) {
    const res = await pgPool.query(toPgParams(sql), params);
    return res.rows;
  }
  return sqliteDb.prepare(sql).all(...params);
}

async function get(sql, params = []) {
  const rows = await query(sql, params);
  return rows[0];
}

async function run(sql, params = []) {
  if (isPostgres) {
    const res = await pgPool.query(toPgParams(sql), params);
    return { changes: res.rowCount };
  }
  const info = sqliteDb.prepare(sql).run(...params);
  return { changes: info.changes };
}

// INSERT que devolve o id da linha criada. No Postgres acrescenta
// RETURNING id; no SQLite usa lastInsertRowid.
async function insert(sql, params = []) {
  if (isPostgres) {
    const res = await pgPool.query(`${toPgParams(sql)} RETURNING id`, params);
    return { id: res.rows[0] && res.rows[0].id };
  }
  const info = sqliteDb.prepare(sql).run(...params);
  return { id: info.lastInsertRowid };
}

async function exec(sql) {
  if (isPostgres) {
    await pgPool.query(sql);
    return;
  }
  sqliteDb.exec(sql);
}

// Expressão SQL para "agora", usada em upserts (updated_at).
const nowExpr = isPostgres ? 'now()' : "datetime('now')";

// Expressão SQL para o vencimento de um reporte: agora + 6 horas
// (validade fixa decidida em 09/12 — ver server.js, REPORT_TTL_HOURS).
const expiresExpr = isPostgres
  ? "now() + interval '6 hours'"
  : "datetime('now', '+6 hours')";

// Converte um timestamp vindo do banco para milissegundos (epoch).
// Aceita Date (pg TIMESTAMPTZ), ISO com 'Z' e o formato texto do SQLite
// ('YYYY-MM-DD HH:MM:SS', sempre UTC por causa de datetime('now')).
function tsMs(value) {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.getTime();
  const s = String(value).trim();
  if (!s) return null;
  if (/[zZ]$/.test(s) || /[+-]\d{2}:?\d{2}$/.test(s)) return Date.parse(s);
  return Date.parse(s.replace(' ', 'T') + 'Z');
}

// ---------------------------------------------------------------------------
// Esquema — as MESMAS tabelas nos dois motores.
//   users: google_sub (login Google), local_key (usuário manual/local),
//     provider ('google' | 'local').
//   reports: bairro_custom = 1 quando o bairro foi digitado ("Outro") ou
//     não está na lista oficial do OpenStreetMap — não-verificado, sem
//     inventar que é oficial.
//   reports.foto (09/12): foto OPCIONAL do reporte, guardada como data-URL
//     (data:image/jpeg|png|webp;base64,...) — ver server.js
//     (PHOTO_MAX_BYTES). Sem foto o valor é NULL; reportes antigos sem a
//     coluna ganham a coluna NULL na migração de init().
//   reports.notified = 1 quando o push de confirmação daquele reporte já
//     foi enviado (limiar atingido) — evita reenvio a cada voto novo.
//   reports.status ('ativo' | 'expirado' | 'substituido') + expires_at +
//     substituido_por — validade de 6h (09/12): passado o prazo o reporte
//     some da listagem pública mas NUNCA é apagado; 'substituido' é quando
//     um reporte novo confirmado do mesmo bairro e de outro tipo o
//     substitui (substituido_por = id do reporte novo).
//   votes: 1 voto por usuário por reporte (UNIQUE report_id, user_key).
//   report_flags: denúncias (1 por usuário por reporte).
//   bairros_cache: cache de bairros (30 dias) por uf+cidade.
//   push_subscriptions: inscrições Web Push (1 por endpoint — o endpoint
//     é único por navegador/aparelho). uf/cidade/bairro definem quem recebe
//     o alerta; lang (pt/en/es) localiza o texto do push. user_key liga a
//     inscrição a quem se inscreveu (google:<sub> ou local:<id>).
//   bairro_sugestoes: sugestões de bairro novo via "Outro" + alfinete
//     (status pendente/aprovado/rejeitado; lat/lng null quando o usuário
//     não colocou o alfinete). Só a sugestão APROVADA vira bairro oficial.
//   bairros_aprovados: bairros aprovados na conferência humana; entram na
//     lista de GET /api/bairros junto com os do OpenStreetMap e contam
//     para a regra do Centro único (menos de 3 bairros mapeados -> só
//     "Centro").
//   bairros_limite_cache: polígono (GeoJSON) do limite de um bairro, com
//     cache de 30 dias; só guarda limites encontrados (404 não é cacheado).
//   forecast_alerts: alertas de temporal forte previstos (09/12) — uma
//     linha por uf+cidade+event_kind+event_time (UNIQUE): é a
//     deduplicação do alerta — o mesmo evento/cidade não dispara duas
//     vezes. event_time é a primeira hora severa da previsão (hora local
//     da cidade, formato ISO 'YYYY-MM-DDTHH:MM'). details guarda o JSON
//     com o motivo (código WMO, precipitação, chance, vento, rajada).
//     sent_count = inscrições que receberam o push (0 quando não havia
//     inscrito na cidade).
// ---------------------------------------------------------------------------
const SCHEMA_SQLITE = `
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    google_sub TEXT UNIQUE,
    local_key TEXT UNIQUE,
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
    bairro_custom INTEGER NOT NULL DEFAULT 0,
    tipo TEXT NOT NULL,
    descricao TEXT,
    foto TEXT,
    lat REAL,
    lng REAL,
    validated INTEGER NOT NULL DEFAULT 0,
    notified INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'ativo' CHECK (status IN ('ativo', 'expirado', 'substituido')),
    expires_at TEXT NOT NULL DEFAULT (datetime('now', '+6 hours')),
    substituido_por INTEGER,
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

  CREATE TABLE IF NOT EXISTS report_flags (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    report_id INTEGER NOT NULL REFERENCES reports(id) ON DELETE CASCADE,
    user_key TEXT NOT NULL,
    motivo TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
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

  CREATE TABLE IF NOT EXISTS push_subscriptions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    endpoint TEXT NOT NULL UNIQUE,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    user_key TEXT,
    uf TEXT,
    cidade TEXT,
    bairro TEXT,
    lang TEXT NOT NULL DEFAULT 'pt',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- Sugestões de bairro novo (09/12, alfinete "Outro"): o usuário sugere
  -- um bairro que não está na lista, com alfinete opcional (lat/lng).
  -- status: 'pendente' (aguarda conferência humana), 'aprovado' ou
  -- 'rejeitado'. Só o bairro APROVADO entra na lista da cidade (tabela
  -- bairros_aprovados); a sugestão pendente NUNCA aparece na lista.
  CREATE TABLE IF NOT EXISTS bairro_sugestoes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    uf TEXT NOT NULL,
    cidade TEXT NOT NULL,
    nome TEXT NOT NULL,
    lat REAL,
    lng REAL,
    user_key TEXT,
    status TEXT NOT NULL DEFAULT 'pendente' CHECK (status IN ('pendente', 'aprovado', 'rejeitado')),
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- Bairros aprovados por conferência humana: consultados junto com a
  -- lista do OpenStreetMap em GET /api/bairros. UNIQUE por uf+cidade+nome
  -- (a comparação sem acento de caixa é feita no código, antes de inserir).
  CREATE TABLE IF NOT EXISTS bairros_aprovados (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    uf TEXT NOT NULL,
    cidade TEXT NOT NULL,
    nome TEXT NOT NULL,
    sugestao_id INTEGER REFERENCES bairro_sugestoes(id),
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (uf, cidade, nome)
  );

  -- Cache do limite (polígono) de um bairro, buscado no OpenStreetMap
  -- (Nominatim e/ou Overpass) por GET /api/bairros/limite. Só guarda
  -- polígonos ENCONTRADOS (GeoJSON); a ausência de limite (404) não é
  -- cacheada, porque o OSM pode ganhar o limite depois.
  CREATE TABLE IF NOT EXISTS bairros_limite_cache (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    uf TEXT NOT NULL,
    cidade TEXT NOT NULL,
    bairro TEXT NOT NULL,
    geojson TEXT NOT NULL,
    fonte TEXT NOT NULL DEFAULT 'OpenStreetMap',
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (uf, cidade, bairro)
  );

  -- Alerta de temporal forte previsto (09/12): deduplicação por
  -- uf+cidade+event_kind+event_time — o mesmo evento/cidade só dispara
  -- uma vez. Ver server.js (FORECAST_ALERT_*).
  CREATE TABLE IF NOT EXISTS forecast_alerts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    uf TEXT NOT NULL,
    cidade TEXT NOT NULL,
    event_kind TEXT NOT NULL,
    event_time TEXT NOT NULL,
    details TEXT,
    sent_count INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (uf, cidade, event_kind, event_time)
  );
`;

const SCHEMA_POSTGRES = `
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    google_sub TEXT UNIQUE,
    local_key TEXT UNIQUE,
    name TEXT,
    email TEXT,
    provider TEXT NOT NULL DEFAULT 'google',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );

  CREATE TABLE IF NOT EXISTS reports (
    id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    user_id INTEGER REFERENCES users(id),
    google_sub TEXT,
    uf TEXT NOT NULL,
    cidade TEXT NOT NULL,
    bairro TEXT NOT NULL,
    bairro_custom INTEGER NOT NULL DEFAULT 0,
    tipo TEXT NOT NULL,
    descricao TEXT,
    foto TEXT,
    lat DOUBLE PRECISION,
    lng DOUBLE PRECISION,
    validated INTEGER NOT NULL DEFAULT 0,
    notified INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'ativo' CHECK (status IN ('ativo', 'expirado', 'substituido')),
    expires_at TIMESTAMPTZ NOT NULL DEFAULT now() + interval '6 hours',
    substituido_por INTEGER,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );

  CREATE TABLE IF NOT EXISTS votes (
    id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    report_id INTEGER NOT NULL REFERENCES reports(id) ON DELETE CASCADE,
    user_key TEXT NOT NULL,
    vote TEXT NOT NULL CHECK (vote IN ('y', 'n')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (report_id, user_key)
  );

  CREATE TABLE IF NOT EXISTS report_flags (
    id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    report_id INTEGER NOT NULL REFERENCES reports(id) ON DELETE CASCADE,
    user_key TEXT NOT NULL,
    motivo TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (report_id, user_key)
  );

  CREATE TABLE IF NOT EXISTS bairros_cache (
    id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    uf TEXT NOT NULL,
    cidade TEXT NOT NULL,
    bairros_json TEXT NOT NULL,
    fonte TEXT NOT NULL DEFAULT 'OpenStreetMap/Overpass',
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (uf, cidade)
  );

  CREATE TABLE IF NOT EXISTS push_subscriptions (
    id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    endpoint TEXT NOT NULL UNIQUE,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    user_key TEXT,
    uf TEXT,
    cidade TEXT,
    bairro TEXT,
    lang TEXT NOT NULL DEFAULT 'pt',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );

  CREATE TABLE IF NOT EXISTS bairro_sugestoes (
    id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    uf TEXT NOT NULL,
    cidade TEXT NOT NULL,
    nome TEXT NOT NULL,
    lat DOUBLE PRECISION,
    lng DOUBLE PRECISION,
    user_key TEXT,
    status TEXT NOT NULL DEFAULT 'pendente' CHECK (status IN ('pendente', 'aprovado', 'rejeitado')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );

  CREATE TABLE IF NOT EXISTS bairros_aprovados (
    id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    uf TEXT NOT NULL,
    cidade TEXT NOT NULL,
    nome TEXT NOT NULL,
    sugestao_id INTEGER REFERENCES bairro_sugestoes(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (uf, cidade, nome)
  );

  CREATE TABLE IF NOT EXISTS bairros_limite_cache (
    id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    uf TEXT NOT NULL,
    cidade TEXT NOT NULL,
    bairro TEXT NOT NULL,
    geojson TEXT NOT NULL,
    fonte TEXT NOT NULL DEFAULT 'OpenStreetMap',
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (uf, cidade, bairro)
  );

  CREATE TABLE IF NOT EXISTS forecast_alerts (
    id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    uf TEXT NOT NULL,
    cidade TEXT NOT NULL,
    event_kind TEXT NOT NULL,
    event_time TEXT NOT NULL,  -- hora local da cidade, 'YYYY-MM-DDTHH:MM' (sem offset; ver comentário acima)
    details TEXT,
    sent_count INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (uf, cidade, event_kind, event_time)
  );
`;

async function init() {
  await exec(isPostgres ? SCHEMA_POSTGRES : SCHEMA_SQLITE);
  if (!isPostgres) {
    // Bancos SQLite criados por versões antigas do server.js não têm as
    // colunas novas — adiciona sem apagar nada (migração leve, idempotente).
    const cols = sqliteDb.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
    if (!cols.includes('local_key')) {
      // SQLite não permite UNIQUE no ADD COLUMN (erro "Cannot add a UNIQUE
      // column" e o servidor nem subia com bancos antigos): adiciona a
      // coluna sem a restrição e cria o índice único separado (v29).
      sqliteDb.exec('ALTER TABLE users ADD COLUMN local_key TEXT');
      sqliteDb.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_local_key ON users(local_key)');
    }
    const repCols = sqliteDb.prepare('PRAGMA table_info(reports)').all().map((c) => c.name);
    if (!repCols.includes('bairro_custom')) {
      sqliteDb.exec('ALTER TABLE reports ADD COLUMN bairro_custom INTEGER NOT NULL DEFAULT 0');
    }
    if (!repCols.includes('notified')) {
      sqliteDb.exec('ALTER TABLE reports ADD COLUMN notified INTEGER NOT NULL DEFAULT 0');
    }
    // Validade de 6h (09/12): status/expiração/substituição. Bancos antigos
    // não têm as colunas — adiciona com default simples e preenche o
    // vencimento a partir da CRIAÇÃO do reporte (created_at + 6h), para
    // reportes antigos expirarem pela idade real, não pela data da migração.
    if (!repCols.includes('status')) {
      sqliteDb.exec("ALTER TABLE reports ADD COLUMN status TEXT NOT NULL DEFAULT 'ativo'");
    }
    if (!repCols.includes('expires_at')) {
      sqliteDb.exec('ALTER TABLE reports ADD COLUMN expires_at TEXT');
    }
    if (!repCols.includes('substituido_por')) {
      sqliteDb.exec('ALTER TABLE reports ADD COLUMN substituido_por INTEGER');
    }
    // Foto no reporte (09/12): coluna nova, NULL = reporte sem foto.
    if (!repCols.includes('foto')) {
      sqliteDb.exec('ALTER TABLE reports ADD COLUMN foto TEXT');
    }
    sqliteDb.exec(
      "UPDATE reports SET expires_at = datetime(created_at, '+6 hours') WHERE expires_at IS NULL"
    );
  } else {
    // Mesmo para o Postgres: garante as colunas novas se o banco já existia.
    await pgPool.query(
      "ALTER TABLE users ADD COLUMN IF NOT EXISTS local_key TEXT UNIQUE"
    );
    await pgPool.query(
      'ALTER TABLE reports ADD COLUMN IF NOT EXISTS bairro_custom INTEGER NOT NULL DEFAULT 0'
    );
    await pgPool.query(
      'ALTER TABLE reports ADD COLUMN IF NOT EXISTS notified INTEGER NOT NULL DEFAULT 0'
    );
    await pgPool.query(
      "ALTER TABLE reports ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'ativo'"
    );
    await pgPool.query(
      'ALTER TABLE reports ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ'
    );
    await pgPool.query(
      'ALTER TABLE reports ADD COLUMN IF NOT EXISTS substituido_por INTEGER'
    );
    // Foto no reporte (09/12): coluna nova, NULL = reporte sem foto.
    await pgPool.query(
      'ALTER TABLE reports ADD COLUMN IF NOT EXISTS foto TEXT'
    );
    await pgPool.query(
      "UPDATE reports SET expires_at = created_at + interval '6 hours' WHERE expires_at IS NULL"
    );
  }
}

async function close() {
  if (pgPool) await pgPool.end();
  if (sqliteDb) sqliteDb.close();
}

module.exports = {
  isPostgres,
  dbPath: isPostgres ? null : process.env.DB_PATH || './climabr.db',
  nowExpr,
  expiresExpr,
  tsMs,
  query,
  get,
  run,
  insert,
  exec,
  init,
  close,
};
