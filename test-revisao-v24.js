#!/usr/bin/env node
/**
 * Testes da REVISÃO GERAL v24 do ClimaBR (09/12).
 *
 * Uso:
 *   node scripts/test-revisao-v24.js               (API + PWA, arquivo atual)
 *   node scripts/test-revisao-v24.js --pwa-only    (só o PWA, arquivo atual)
 *   PWA_PATH=../pwa/index.html.bak-v23-revisao node scripts/test-revisao-v24.js --pwa-only
 *       (roda o harness do PWA contra o backup PRÉ-correção: os testes dos
 *       bugs corrigidos devem FALHAR lá e PASSAR no arquivo atual.)
 *
 * API: sobe o backend com BANCO DE TESTE (nunca o climabr.db real).
 * PWA: carrega o script principal do index.html num contexto `vm` com um
 * DOM mínimo falso e testa as funções puras e os fluxos (share, busca,
 * radar do bairro, falha do backend, marcadores, XSS, previsão).
 * Não exibe nem copia nenhuma chave/segredo real.
 */
'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const BACKEND_DIR = __dirname + '/..';
const TEST_DB = '/tmp/climabr-test-revisao-v24.db';
const PORT = 3458;
const BASE = `http://127.0.0.1:${PORT}`;
const PWA_PATH = process.env.PWA_PATH || path.join(__dirname, '..', '..', 'pwa', 'index.html');
const PWA_ONLY = process.argv.includes('--pwa-only');

let checks = 0;
let failures = 0;
function check(name, cond, extra) {
  checks++;
  if (cond) console.log(`  PASS ${name}`);
  else { failures++; console.log(`  FAIL ${name}${extra !== undefined ? ' — ' + JSON.stringify(extra) : ''}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function jfetch(p, opts = {}) {
  const res = await fetch(BASE + p, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    signal: AbortSignal.timeout(30000),
  });
  let data = null;
  try { data = await res.json(); } catch (e) { /* sem corpo JSON */ }
  return { status: res.status, data };
}

// ---------------------------------------------------------------------------
// Parte 1 — API (backend com banco de teste)
// ---------------------------------------------------------------------------
async function runApiTests() {
  console.log('== API (backend de teste, porta ' + PORT + ') ==');
  for (const suf of ['', '-wal', '-shm']) {
    try { fs.unlinkSync(TEST_DB + suf); } catch (e) { /* não existia */ }
  }
  const env = {
    ...process.env,
    PORT: String(PORT),
    DB_PATH: TEST_DB,
    DATABASE_URL: '',
    GOOGLE_OAUTH_CLIENT_ID: 'teste-client-id.apps.googleusercontent.com',
    ALLOW_FORECAST_FIXTURE: '1',
    NODE_ENV: 'test',
  };
  delete env.VAPID_PUBLIC_KEY; delete env.VAPID_PRIVATE_KEY; delete env.VAPID_SUBJECT;
  const server = spawn('node', ['server.js'], { cwd: BACKEND_DIR, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let serverLog = '';
  server.stdout.on('data', (d) => { serverLog += d; });
  server.stderr.on('data', (d) => { serverLog += d; });
  const stop = () => { try { server.kill('SIGTERM'); } catch (e) { /* já parou */ } };

  try {
    let up = false;
    for (let i = 0; i < 30; i++) {
      try { const r = await jfetch('/api/health'); if (r.status === 200) { up = true; break; } } catch (e) { /* subindo */ }
      await sleep(500);
    }
    check('A1 backend de teste no ar (health 200)', up);
    if (!up) { console.log(serverLog); return false; }

    const PIR = { uf: 'SP', cidade: 'Pirassununga', lat: -21.996, lng: -47.425 };
    const mkReport = (localId, bairro, extra = {}) =>
      jfetch('/api/reports', { method: 'POST', body: JSON.stringify({ localId, ...PIR, bairro, tipo: 'Chuva', lat: PIR.lat, lng: PIR.lng, ...extra }) });
    const vote = (reportId, user, v) =>
      jfetch(`/api/reports/${reportId}/vote`, { method: 'POST', body: JSON.stringify({ localId: user, vote: v }) });

    // A2 — privacidade: GET /api/reports NÃO vaza googleSub/userId.
    let r = await mkReport('u-priv', 'Centro');
    check('A2 reporte criado (201)', r.status === 201 && Number.isInteger(r.data?.report?.id), `status=${r.status}`);
    const list0 = await jfetch('/api/reports?uf=SP&cidade=Pirassununga');
    const rep0 = (list0.data?.reports || [])[0] || {};
    check('A2 GET /api/reports não vaza googleSub nem userId', !('googleSub' in rep0) && !('userId' in rep0) && !('google_sub' in rep0), `chaves=${Object.keys(rep0).join(',')}`);
    check('A2 autor vem com nome parcial + selo (sem dado pessoal)', rep0.autor && typeof rep0.autor.nome === 'string' && typeof rep0.autor.verificado === 'boolean', JSON.stringify(rep0.autor));

    // A3 — foto: válida ok; grande demais 413 sem criar; tipo inválido 400.
    const smallFoto = 'data:image/jpeg;base64,' + Buffer.from('foto-teste-climabr').toString('base64');
    const before = (await jfetch('/api/reports?uf=SP&cidade=Pirassununga&status=todos')).data?.reports?.length || 0;
    r = await mkReport('u-foto-ok', 'Vila Foto', { foto: smallFoto });
    check('A3 reporte com foto válida (201) e foto devolvida', r.status === 201 && r.data?.report?.foto === smallFoto, `status=${r.status}`);
    const bigFoto = 'data:image/jpeg;base64,' + Buffer.alloc(2 * 1024 * 1024 + 1, 65).toString('base64');
    r = await mkReport('u-foto-grande', 'Vila Foto Grande', { foto: bigFoto });
    check('A3 foto acima de 2 MB = 413 photo_too_large', r.status === 413 && r.data?.code === 'photo_too_large', `status=${r.status} code=${r.data?.code}`);
    r = await mkReport('u-foto-gif', 'Vila Foto Gif', { foto: 'data:image/gif;base64,R0lGODdhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==' });
    check('A3 foto GIF = 400 photo_invalid_type', r.status === 400 && r.data?.code === 'photo_invalid_type', `status=${r.status} code=${r.data?.code}`);
    r = await mkReport('u-foto-num', 'Vila Foto Num', { foto: 12345 });
    check('A3 foto não-string = 400 photo_invalid', r.status === 400 && r.data?.code === 'photo_invalid', `status=${r.status} code=${r.data?.code}`);
    const after = (await jfetch('/api/reports?uf=SP&cidade=Pirassununga&status=todos')).data?.reports?.length || 0;
    check('A3 rejeições de foto não criaram reporte (contagem +1 só)', after === before + 1, `antes=${before} depois=${after}`);

    // A4 — foto some da listagem grande (>20), volta no filtro por bairro.
    for (let i = 1; i <= 21; i++) {
      const rr = await mkReport(`u-foto-${String(i).padStart(2, '0')}`, `BairroFoto${String(i).padStart(2, '0')}`, { foto: smallFoto });
      if (rr.status !== 201) { check(`A4 cria reporte com foto ${i} (201)`, false, `status=${rr.status} ${JSON.stringify(rr.data)}`); }
    }
    const big = await jfetch('/api/reports?uf=SP&cidade=Pirassununga');
    const bigRows = big.data?.reports || [];
    check('A4 listagem grande tem >20 linhas', bigRows.length > 20, `linhas=${bigRows.length}`);
    check('A4 listagem grande NÃO inclui foto em nenhuma linha', bigRows.every((x) => x.foto === null || x.foto === undefined), `com foto=${bigRows.filter((x) => x.foto).length}`);
    const one = await jfetch('/api/reports?uf=SP&cidade=Pirassununga&bairro=BairroFoto01');
    check('A4 filtro por bairro (1 linha) inclui a foto', (one.data?.reports || []).length === 1 && one.data.reports[0].foto === smallFoto, `linhas=${(one.data?.reports || []).length}`);

    // A5 — voto 429 (1 voto / 30 min).
    r = await mkReport('u-vote-owner', 'VilaVote');
    const repVote = r.data?.report?.id;
    check('A5 reporte para voto criado', r.status === 201 && Number.isInteger(repVote), `status=${r.status}`);
    r = await vote(repVote, 'u-v1', 'y');
    check('A5 1º voto (200)', r.status === 200, `status=${r.status}`);
    r = await vote(repVote, 'u-v1', 'n');
    check('A5 2º voto do mesmo usuário = 429 vote_cooldown', r.status === 429 && r.data?.code === 'vote_cooldown' && Number.isFinite(r.data?.retryAfterSeconds) && r.data.retryAfterSeconds > 0, `status=${r.status} code=${r.data?.code} retry=${r.data?.retryAfterSeconds}`);

    // A6 — trava 409 (1 reporte por bairro até trocar de bairro).
    r = await mkReport('u-vote-owner', 'VilaVote', { tipo: 'Temporal' });
    check('A6 2º reporte no mesmo bairro = 409 report_bairro_locked', r.status === 409 && r.data?.code === 'report_bairro_locked', `status=${r.status} code=${r.data?.code}`);
    r = await mkReport('u-vote-owner', 'VilaVote2', { tipo: 'Temporal' });
    check('A6 reporte em outro bairro libera (201)', r.status === 201, `status=${r.status}`);

    // A7 — token Google 401 (nada gravado).
    r = await jfetch('/api/reports', { method: 'POST', body: JSON.stringify({ googleSub: '123456789', ...PIR, bairro: 'Centro', tipo: 'Chuva', lat: PIR.lat, lng: PIR.lng }) });
    check('A7 usuário Google sem token = 401 google_token_required', r.status === 401 && r.data?.code === 'google_token_required', `status=${r.status} code=${r.data?.code}`);
    r = await jfetch('/api/auth/google', { method: 'POST', body: JSON.stringify({ idToken: 'token-invalido-de-teste' }) });
    check('A7 /api/auth/google com token inválido = 401', r.status === 401, `status=${r.status}`);

    // A8 — moderação: 5 Fake + 0% some da lista, continua no banco.
    r = await mkReport('u-mod-owner', 'VilaMod');
    const repMod = r.data?.report?.id;
    for (let i = 1; i <= 5; i++) { const vr = await vote(repMod, `u-fake${i}`, 'n'); if (vr.status !== 200) check(`A8 voto Fake ${i} (200)`, false, `status=${vr.status}`); }
    const listMod = await jfetch('/api/reports?uf=SP&cidade=Pirassununga');
    check('A8 reporte com 5 Fake + 0% oculto da lista pública', !(listMod.data?.reports || []).some((x) => x.id === repMod));
    {
      const Database = require('better-sqlite3');
      const tdb = new Database(TEST_DB, { readonly: true });
      const row = tdb.prepare('SELECT COUNT(*) AS n FROM reports WHERE id = ?').get(repMod);
      tdb.close();
      check('A8 reporte oculto continua no banco (não apagado)', row.n === 1, `n=${row.n}`);
    }

    // A9 — validade 6h: expirado some da lista e o voto dá 410.
    r = await mkReport('u-exp-owner', 'VilaExp');
    const repExp = r.data?.report?.id;
    {
      const Database = require('better-sqlite3');
      const tdb = new Database(TEST_DB);
      tdb.prepare("UPDATE reports SET expires_at = datetime('now', '-1 hour') WHERE id = ?").run(repExp);
      tdb.close();
    }
    r = await vote(repExp, 'u-exp-v1', 'y');
    check('A9 voto em reporte expirado = 410 report_expired', r.status === 410 && r.data?.code === 'report_expired', `status=${r.status} code=${r.data?.code}`);
    const listExp = await jfetch('/api/reports?uf=SP&cidade=Pirassununga');
    check('A9 reporte expirado fora da lista pública', !(listExp.data?.reports || []).some((x) => x.id === repExp));

    // A10 — substituição: reporte novo confirmado substitui o antigo de outro tipo.
    r = await mkReport('u-sub-old', 'VilaSub', { tipo: 'Chuva' });
    const repOld = r.data?.report?.id;
    r = await mkReport('u-sub-new', 'VilaSub', { tipo: 'Temporal', name: 'Ana Teste' });
    const repNew = r.data?.report?.id;
    check('A10 reportes antigo/novo criados', r.status === 201 && Number.isInteger(repOld) && Number.isInteger(repNew), `old=${repOld} new=${repNew}`);
    for (const u of ['u-s1', 'u-s2', 'u-s3']) { const vr = await vote(repNew, u, 'y'); if (vr.status !== 200) check(`A10 voto Confirmo ${u} (200)`, false, `status=${vr.status}`); }
    const listSub = await jfetch('/api/reports?uf=SP&cidade=Pirassununga&status=substituido');
    check('A10 reporte antigo de outro tipo virou substituido', (listSub.data?.reports || []).some((x) => x.id === repOld && x.status === 'substituido'), `substituidos=${(listSub.data?.reports || []).map((x) => x.id)}`);
    const listAtivos = await jfetch('/api/reports?uf=SP&cidade=Pirassununga');
    check('A10 lista pública tem o novo confirmado e não o antigo', (listAtivos.data?.reports || []).some((x) => x.id === repNew) && !(listAtivos.data?.reports || []).some((x) => x.id === repOld));

    // A11 — ranking + selo (confirmado = >=3 Confirmo e >=70%).
    const rkB = await jfetch('/api/rankings/bairros?uf=SP&cidade=Pirassununga');
    const vilaSub = (rkB.data?.bairros || []).find((b) => b.bairro === 'VilaSub');
    check('A11 ranking de bairros: VilaSub com 1 confirmado', !!vilaSub && vilaSub.confirmados === 1, JSON.stringify(vilaSub));
    const rkC = await jfetch('/api/rankings/colaboradores?uf=SP&cidade=Pirassununga');
    const ana = (rkC.data?.colaboradores || []).find((c) => c.nome === 'Ana Teste');
    check('A11 ranking de colaboradores: Ana Teste com 1 confirmado, sem selo', !!ana && ana.confirmados === 1 && ana.verificado === false, JSON.stringify(ana));
    const repNewRow = (await jfetch('/api/reports?uf=SP&cidade=Pirassununga&bairro=VilaSub')).data?.reports?.[0];
    check('A11 card do reporte traz autor + selo (verificado=false)', repNewRow?.autor?.nome === 'Ana Teste' && repNewRow?.autor?.confirmados === 1 && repNewRow?.autor?.verificado === false, JSON.stringify(repNewRow?.autor));

    // A12 — descrição cortada em 500 caracteres no servidor.
    r = await mkReport('u-desc', 'VilaDesc', { descricao: 'x'.repeat(600) });
    check('A12 descrição de 600 chars gravada com 500', r.status === 201 && r.data?.report?.descricao?.length === 500, `len=${r.data?.report?.descricao?.length}`);

    // A13 — forecast-check: lat/lng juntos; sem VAPID, não inventa alerta.
    r = await jfetch('/api/alerts/forecast-check', { method: 'POST', body: JSON.stringify({ uf: 'SP', cidade: 'Pirassununga', lat: -21.996 }) });
    check('A13 forecast-check só com lat = 400 lat_lng_incompletos', r.status === 400 && r.data?.code === 'lat_lng_incompletos', `status=${r.status} code=${r.data?.code}`);
    r = await jfetch('/api/alerts/forecast-check', { method: 'POST', body: JSON.stringify({ uf: 'SP', cidade: 'Pirassununga', lat: 'abc', lng: -47.425 }) });
    check('A13 forecast-check lat não-numérico = 400 lat_lng_invalidos', r.status === 400 && r.data?.code === 'lat_lng_invalidos', `status=${r.status} code=${r.data?.code}`);
    r = await jfetch('/api/alerts/forecast-check', { method: 'POST', body: JSON.stringify({ uf: 'SP', cidade: 'Pirassununga' }) });
    check('A13 forecast-check sem VAPID responde vapid_not_configured (sem alerta inventado)', r.status === 200 && r.data?.checked?.[0]?.reason === 'vapid_not_configured', JSON.stringify(r.data?.checked?.[0]));
    r = await jfetch('/api/alerts/forecast');
    check('A13 GET /api/alerts/forecast (200, lista)', r.status === 200 && Array.isArray(r.data?.alerts), `status=${r.status}`);

    // A14 — bairros ao vivo (informativo: depende de Overpass/Nominatim).
    try {
      const rb = await jfetch('/api/bairros?uf=SP&cidade=Bor%C3%A1');
      if (rb.status === 200 && Array.isArray(rb.data?.bairros)) {
        check('A14 GET /api/bairros (Borá, ao vivo) responde lista', true, `bairros=${JSON.stringify(rb.data.bairros)} centroUnico=${rb.data?.centroUnico}`);
      } else {
        console.log(`  INFO A14 bairros ao vivo indisponível (HTTP ${rb.status}) — fonte externa fora do ar, não é falha do backend`);
      }
    } catch (e) {
      console.log(`  INFO A14 bairros ao vivo: erro de rede (${e.message}) — fonte externa fora do ar`);
    }
  } finally {
    stop();
  }
  return true;
}

// ---------------------------------------------------------------------------
// Parte 2 — PWA (harness vm com DOM falso)
// ---------------------------------------------------------------------------
function makeDom() {
  const registry = {};
  class El {
    constructor(tag) {
      this.tagName = (tag || 'div').toUpperCase();
      this.children = [];
      this._html = '';
      this._id = '';
      this.className = '';
      this.style = {};
      this.dataset = {};
      this._parent = null;
      this.classList = { add: () => {}, remove: () => {}, toggle: () => {}, contains: () => false };
    }
    get id() { return this._id; }
    set id(v) { this._id = v; if (v) registry[v] = this; }
    get innerHTML() { return this._html; }
    set innerHTML(v) {
      this._html = String(v);
      for (const c of this.children) { if (c._id && registry[c._id] === c) delete registry[c._id]; }
      this.children = [];
    }
    get innerText() { return this._text || ''; }
    set innerText(v) { this._text = String(v); }
    get textContent() { return this._text || ''; }
    set textContent(v) { this._text = String(v); }
    setAttribute(k, v) { this[k] = v; }
    getAttribute(k) { return this[k] === undefined ? null : this[k]; }
    removeAttribute() {}
    appendChild(c) { c._parent = this; this.children.push(c); if (c._id) registry[c._id] = c; return c; }
    remove() {
      if (this._parent) { const i = this._parent.children.indexOf(this); if (i >= 0) this._parent.children.splice(i, 1); this._parent = null; }
      if (this._id && registry[this._id] === this) delete registry[this._id];
    }
    addEventListener() {}
    insertAdjacentHTML() {}
    click() {}
    focus() {}
    select() {}
    querySelector() { return null; }
  }
  const documentStub = {
    _registry: registry,
    getElementById(id) {
      if (!registry[id]) { const el = new El('div'); el.id = id; }
      return registry[id];
    },
    querySelectorAll() { return []; },
    querySelector() { return null; },
    createElement(tag) { return new El(tag); },
    documentElement: { classList: { contains: () => true, add: () => {}, remove: () => {}, toggle: () => {} }, lang: 'pt-BR' },
    head: { appendChild() {} },
    body: new El('body'),
    addEventListener() {},
  };
  return { documentStub, registry, El };
}

async function runPwaTests() {
  console.log(`== PWA (${PWA_PATH}) ==`);
  const html = fs.readFileSync(PWA_PATH, 'utf8');
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  const main = scripts.find((s) => s.includes('let uiLoaded'));
  check('P0 script principal do PWA encontrado', typeof main === 'string' && main.length > 1000);

  const { documentStub, registry } = makeDom();
  const store = {};
  const localStorageStub = {
    getItem: (k) => (k in store ? store[k] : null),
    setItem: (k, v) => { store[k] = String(v); },
    removeItem: (k) => { delete store[k]; },
  };
  const createdMarkers = [];
  const googleStub = {
    maps: {
      Map: class { constructor() {} setCenter() {} setZoom() {} panTo() {} setOptions() {} getCenter() { return { lat: () => -14.235, lng: () => -51.925 }; } addListener() { return {}; } },
      Marker: class { constructor(opts) { this.opts = opts; this.mapCalls = []; createdMarkers.push(this); } setMap(m) { this.mapCalls.push(m); } addListener() { return {}; } getPosition() { return { lat: () => this.opts.position.lat, lng: () => this.opts.position.lng }; } },
      InfoWindow: class { constructor() {} open() {} },
      Circle: class { constructor(o) { this.opts = o; this.mapCalls = []; } setMap(m) { this.mapCalls.push(m); } },
      Polygon: class { constructor(o) { this.opts = o; this.mapCalls = []; } setMap(m) { this.mapCalls.push(m); } },
      Geocoder: class { geocode(req, cb) { cb([{ geometry: { location: { lat: () => -21.996, lng: () => -47.425 } }, address_components: [] }], 'OK'); } },
      LatLng: class { constructor(lat, lng) { this._lat = lat; this._lng = lng; } lat() { return this._lat; } lng() { return this._lng; } },
      Size: class { constructor() {} },
      Point: class { constructor() {} },
      SymbolPath: { CIRCLE: 'circle' },
      ControlPosition: { LEFT_TOP: 1 },
    },
  };

  // Controle do fetch falso (os testes mudam o comportamento por etapa).
  const stub = {
    citiesSP: [{ nome: 'Pirassununga' }, { nome: 'São Paulo' }],
    citiesRJ: [{ nome: 'Rio de Janeiro' }],
    reportsThrow: false,
    geoDelayMs: 0,
    geoLat: -21.996,
    geoLng: -47.425,
    tempByLat: (lat) => (Math.abs(lat - (-23.55)) < 0.5 ? 30 : 25),
  };
  const nowISO = () => new Date().toISOString();
  const plus6h = () => new Date(Date.now() + 6 * 3600 * 1000).toISOString();
  const rep = (o) => ({ id: 1, uf: 'SP', cidade: 'Pirassununga', bairro: 'Centro', tipo: 'Chuva', descricao: '', lat: -21.996, lng: -47.425, votos: { confirmo: 1, fake: 0 }, createdAt: nowISO(), expiresAt: plus6h(), status: 'ativo', autor: null, foto: null, ...o });
  const forecastFixture = {
    current: { time: new Date().toISOString().slice(0, 16), temperature_2m: 25 },
    hourly: { time: [nowISO().slice(0, 16)], temperature_2m: [25], precipitation_probability: [10], weather_code: [0] },
    daily: { time: [nowISO().slice(0, 10)], weather_code: [0], temperature_2m_max: [30], temperature_2m_min: [20], precipitation_probability_max: [10] },
  };
  async function fetchStub(url, opts) {
    const u = String(url);
    if (u.includes('/api/reports')) {
      if (stub.reportsThrow) throw new Error('stub offline');
      const q = new URL(u, 'http://x');
      const bairro = q.searchParams.get('bairro');
      const cidade = q.searchParams.get('cidade');
      if (bairro === 'Centro' && cidade === 'Rio de Janeiro') {
        return { ok: true, status: 200, json: async () => ({ reports: [rep({ id: 9100, uf: 'RJ', cidade: 'Rio de Janeiro', bairro: 'Centro', descricao: '<script>alert(1)</script>' })] }) };
      }
      if (bairro === 'Centro') return { ok: true, status: 200, json: async () => ({ reports: [rep({ id: 9002, bairro: 'Centro', tipo: 'Temporal' })] }) };
      if (cidade) return { ok: true, status: 200, json: async () => ({ reports: [rep({ id: 9001, bairro: 'Vila X', tipo: 'Chuva' })] }) };
      return { ok: true, status: 200, json: async () => ({ reports: [] }) };
    }
    if (u.includes('/api/rankings/')) return { ok: true, status: 200, json: async () => ({ bairros: [], colaboradores: [] }) };
    if (u.includes('/api/bairros')) return { ok: true, status: 200, json: async () => ({ bairros: ['Centro', 'Vila X'] }) };
    if (u.includes('servicodados.ibge.gov.br')) {
      if (u.includes('/municipios')) {
        const uf = u.includes('/estados/RJ/') ? 'RJ' : 'SP';
        return { ok: true, status: 200, json: async () => (uf === 'RJ' ? stub.citiesRJ : stub.citiesSP) };
      }
      return { ok: true, status: 200, json: async () => [{ sigla: 'SP', nome: 'São Paulo' }, { sigla: 'RJ', nome: 'Rio de Janeiro' }] };
    }
    if (u.includes('geocoding-api.open-meteo.com')) {
      // Captura lat/lng NA HORA DA CHAMADA: o json() é lido depois e o
      // teste P9 muda stub.geoLat entre as chamadas (é a corrida testada).
      const lat = stub.geoLat, lng = stub.geoLng;
      if (stub.geoDelayMs > 0) await sleep(stub.geoDelayMs);
      return { ok: true, status: 200, json: async () => ({ results: [{ latitude: lat, longitude: lng }] }) };
    }
    if (u.includes('api.open-meteo.com/v1/forecast')) {
      if (u.includes('hourly=')) return { ok: true, status: 200, json: async () => forecastFixture };
      const m = u.match(/latitude=(-?[\d.]+)/);
      const temp = stub.tempByLat(m ? Number(m[1]) : 0);
      return { ok: true, status: 200, json: async () => ({ current: { temperature_2m: temp } }) };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  }

  const sandbox = {
    console, setTimeout, clearTimeout,
    addEventListener: () => {},
    fetch: fetchStub,
    document: documentStub,
    localStorage: localStorageStub,
    navigator: {},
    location: { hostname: 'localhost', protocol: 'http:', origin: 'http://localhost:8901', pathname: '/index.html', href: 'http://localhost:8901/index.html' },
    google: undefined,
    AbortController,
    URL, URLSearchParams, Intl, JSON, Math, Date,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(main, sandbox, { filename: 'pwa-index.html' });
  await sleep(300); // deixa applyLanguage/render inicial assentarem

  // P1 — share do reporte traz o nº real de confirmações.
  {
    const txt = sandbox.buildShareText({ type: 'Temporal', bairro: 'Centro', city: 'Pirassununga', uf: 'SP', votes: { y: 12, n: 1 } });
    check('P1 share do reporte (votes.y=12) diz "12 pessoas confirmaram"', txt.includes('12 pessoas confirmaram'), txt);
    check('P1 share NÃO diz "nenhuma confirmação" com 12 Confirmo', !txt.includes('nenhuma confirmação'), txt);
    const txt2 = sandbox.buildShareText({ type: 'Chuva', bairro: 'Centro', city: 'Pirassununga', uf: 'SP', y: 3 });
    check('P1 share com y direto (3) continua funcionando', txt2.includes('3 pessoas confirmaram'), txt2);
  }

  // P10 — previsão desatualizada não vira "próximas horas".
  {
    const stale = {
      current: { time: '2026-12-09T15:00', temperature_2m: 25 },
      hourly: { time: ['2026-12-09T10:00', '2026-12-09T11:00'], temperature_2m: [25, 26], precipitation_probability: [10, 20], weather_code: [0, 1] },
      daily: { time: ['2026-12-09'], weather_code: [0], temperature_2m_max: [30], temperature_2m_min: [20], precipitation_probability_max: [10] },
    };
    check('P10 forecastFirstHourIndex com dados desatualizados = -1', sandbox.forecastFirstHourIndex(stale) === -1, `idx=${sandbox.forecastFirstHourIndex(stale)}`);
    const htmlOut = sandbox.renderForecastHTML(stale);
    check('P10 render da previsão desatualizada mostra o aviso (sem horas antigas)', htmlOut.includes('Previsão indisponível') && !htmlOut.includes('10:00'), htmlOut.slice(0, 200));
  }

  // P7 — banner do bairro traduzido (helper usado no navTo e no applyLanguage).
  // No código pré-correção o helper nem existe: conta como falha e segue.
  if (typeof sandbox.bairroAccessBannerHTML !== 'function') {
    check('P7 helper bairroAccessBannerHTML existe', false, 'função ausente no arquivo');
  } else {
    sandbox.setLanguage('en');
    const en = sandbox.bairroAccessBannerHTML();
    check('P7 banner do bairro em EN', en.includes('Reporting restricted to'), en);
    sandbox.setLanguage('pt');
    const pt = sandbox.bairroAccessBannerHTML();
    check('P7 banner do bairro em PT', pt.includes('Reporte exclusivo para'), pt);
  }

  // P2 — entrar no bairro atualiza o Radar de Eventos.
  const reportsList = () => documentStub.getElementById('reportsList');
  const listContainer = () => documentStub.getElementById('listContainer');
  {
    await sandbox.navTo('city', 'SP', 'São Paulo', 'Pirassununga');
    await sleep(300);
    check('P2 (setup) Radar na cidade mostra o reporte da cidade (Vila X)', reportsList().innerHTML.includes('Vila X'), reportsList().innerHTML.slice(0, 200));
    await sandbox.navTo('bairro', 'SP', 'São Paulo', 'Pirassununga', 'Centro');
    await sleep(300);
    check('P2 entrar no bairro atualiza o Radar (mostra Temporal/Pirassununga)', reportsList().innerHTML.includes('Temporal') && reportsList().innerHTML.includes('Pirassununga'), reportsList().innerHTML.slice(0, 300));
    check('P2 Radar do bairro NÃO mostra mais o reporte da cidade (Vila X)', !reportsList().innerHTML.includes('Vila X'), reportsList().innerHTML.slice(0, 300));
  }

  // P3 — busca NÃO apaga Previsão/Ranking.
  {
    await sandbox.navTo('state', 'SP', 'São Paulo');
    await sleep(300);
    const hasRankingBefore = listContainer().children.some((c) => c.id === 'rankingSection');
    check('P3 (setup) seção de Ranking existe após navTo state', hasRankingBefore, `filhos=${listContainer().children.map((c) => c.id || c.tagName)}`);
    sandbox.filterList('pira');
    await sleep(100);
    check('P3 após a busca, a seção de Ranking continua na tela', listContainer().children.some((c) => c.id === 'rankingSection'), `filhos=${listContainer().children.map((c) => c.id || c.tagName)}`);
  }

  // P4 — backend fora do ar mantém os reportes remotos na lista.
  {
    await sandbox.navTo('city', 'SP', 'São Paulo', 'Pirassununga');
    await sleep(300);
    check('P4 (setup) Radar mostra Vila X antes da falha', reportsList().innerHTML.includes('Vila X'));
    stub.reportsThrow = true;
    await sandbox.renderReportsList();
    await sleep(100);
    check('P4 com o backend fora, o Radar mantém os últimos reportes (Vila X)', reportsList().innerHTML.includes('Vila X'), reportsList().innerHTML.slice(0, 200));
    stub.reportsThrow = false;
  }

  // P6 — XSS: descrição e nome de cidade com HTML são escapados.
  {
    await sandbox.navTo('bairro', 'RJ', 'Rio de Janeiro', 'Rio de Janeiro', 'Centro');
    await sleep(300);
    const htmlList = reportsList().innerHTML;
    check('P6 descrição com <script> é escapada no card', htmlList.includes('&lt;script&gt;') && !htmlList.includes('<script>alert(1)'), htmlList.slice(0, 400));
    stub.citiesRJ = [{ nome: 'Cidade <b>Teste</b>' }];
    await sandbox.navTo('state', 'RJ', 'Rio de Janeiro');
    await sleep(300);
    const gridHtml = listContainer().innerHTML;
    check('P6 nome de cidade com HTML é escapado na grade', gridHtml.includes('&lt;b&gt;Teste&lt;/b&gt;') && !gridHtml.includes('<b>Teste</b>'), gridHtml.slice(0, 300));
  }

  // P9 — corrida na temperatura: a navegação mais recente vence.
  {
    stub.geoDelayMs = 60; stub.geoLat = -23.55; stub.geoLng = -46.63; // 1ª chamada: lenta, SP (30°C)
    const p1 = sandbox.fetchTemperatureForPlace('São Paulo, SP, Brasil');
    stub.geoDelayMs = 0; stub.geoLat = -21.996; stub.geoLng = -47.425; // 2ª chamada: rápida, Pirassununga (25°C)
    const p2 = sandbox.fetchTemperatureForPlace('Pirassununga, SP, Brasil');
    await Promise.all([p1, p2]);
    await sleep(150);
    const tempEl = documentStub.getElementById('contextTemp');
    check('P9 temperatura final é a do lugar mais recente (25°C), não a da chamada lenta (30°C)', tempEl.innerText === '25°C', `temp=${tempEl.innerText}`);
    stub.geoDelayMs = 0;
  }

  // P5 — marcador de reporte expirado sai do mapa (com google falso).
  {
    sandbox.google = googleStub;
    const hasPrune = typeof sandbox.pruneReportMarkers === 'function';
    check('P5 pruneReportMarkers existe', hasPrune);
    if (!hasPrune) { console.log('  INFO P5 demais asserts pulados (função ausente no arquivo)'); }
    else {
      sandbox.initMap();
      await sleep(300);
      sandbox.addMarkerToMap({ id: 777, remote: true, type: 'Chuva', lat: -21.9, lng: -47.4, bairro: 'Centro' });
      const m777 = createdMarkers.find((m) => m.opts && m.opts.position && m.opts.position.lat === -21.9);
      check('P5 (setup) marcador do reporte 777 criado', !!m777);
      const seedMarker = createdMarkers.find((m) => m.opts && m.opts.position && m.opts.position.lat === -23.55);
      sandbox.pruneReportMarkers(new Set(['local:1']));
      check('P5 marcador fora da lista visível é removido do mapa (setMap(null))', !!m777 && m777.mapCalls.includes(null), `calls=${JSON.stringify(m777 && m777.mapCalls)}`);
      check('P5 marcador visível (seed) NÃO é removido', !!seedMarker && !seedMarker.mapCalls.includes(null), `calls=${JSON.stringify(seedMarker && seedMarker.mapCalls)}`);
    }
  }

  // P8 — i18n: nenhuma chave usada sem definição (as 3 línguas iguais).
  {
    const idx = html.indexOf('const I18N = {');
    let depth = 0; const start = html.indexOf('{', idx); let end = -1;
    for (let i = start; i < html.length; i++) { if (html[i] === '{') depth++; else if (html[i] === '}') { depth--; if (depth === 0) { end = i; break; } } }
    const I18N = vm.runInContext('(' + html.slice(start, end + 1) + ')', vm.createContext({}));
    const keys = Object.keys(I18N.pt);
    check('P8 i18n: pt/en/es têm as mesmas chaves', Object.keys(I18N.en).length === keys.length && Object.keys(I18N.es).length === keys.length, `pt=${keys.length} en=${Object.keys(I18N.en).length} es=${Object.keys(I18N.es).length}`);
    const used = new Set([...html.matchAll(/data-i18n="([^"]+)"/g)].map((m) => m[1]));
    for (const m of html.matchAll(/t\('([^']+)'\)/g)) used.add(m[1]);
    // Falsos positivos do regex: createElement('div'|'script'|...),
    // getContext('2d') etc. terminam em t('...') sem ser chamada a t().
    const notTCalls = new Set(['div', 'script', 'textarea', '.', 'canvas', '2d', 'p']);
    const missing = [...used].filter((k) => !keys.includes(k) && !notTCalls.has(k));
    check('P8 i18n: nenhuma chave usada sem definição', missing.length === 0, JSON.stringify(missing));
  }
  return true;
}

(async () => {
  if (!PWA_ONLY) await runApiTests();
  await runPwaTests();
  console.log(`\n== RESULTADO: ${checks - failures}/${checks} checks passaram, ${failures} falha(s) ==`);
  process.exitCode = failures > 0 ? 1 : 0;
})().catch((e) => { console.error('ERRO no harness:', e); process.exitCode = 1; });
