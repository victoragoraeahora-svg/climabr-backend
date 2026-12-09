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
//   votes: 1 voto por usuário por reporte (UNIQUE report_id, user_key).
//   report_flags: denúncias (1 por usuário por reporte).
//   bairros_cache: cache de bairros (30 dias) por uf+cidade.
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
    lat DOUBLE PRECISION,
    lng DOUBLE PRECISION,
    validated INTEGER NOT NULL DEFAULT 0,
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
`;

async function init() {
  await exec(isPostgres ? SCHEMA_POSTGRES : SCHEMA_SQLITE);
  if (!isPostgres) {
    // Bancos SQLite criados por versões antigas do server.js não têm as
    // colunas novas — adiciona sem apagar nada (migração leve, idempotente).
    const cols = sqliteDb.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
    if (!cols.includes('local_key')) {
      sqliteDb.exec('ALTER TABLE users ADD COLUMN local_key TEXT UNIQUE');
    }
    const repCols = sqliteDb.prepare('PRAGMA table_info(reports)').all().map((c) => c.name);
    if (!repCols.includes('bairro_custom')) {
      sqliteDb.exec('ALTER TABLE reports ADD COLUMN bairro_custom INTEGER NOT NULL DEFAULT 0');
    }
  } else {
    // Mesmo para o Postgres: garante as colunas novas se o banco já existia.
    await pgPool.query(
      "ALTER TABLE users ADD COLUMN IF NOT EXISTS local_key TEXT UNIQUE"
    );
    await pgPool.query(
      'ALTER TABLE reports ADD COLUMN IF NOT EXISTS bairro_custom INTEGER NOT NULL DEFAULT 0'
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
  tsMs,
  query,
  get,
  run,
  insert,
  exec,
  init,
  close,
};
