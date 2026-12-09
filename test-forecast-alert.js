#!/usr/bin/env node
// Testes do ALERTA DE TEMPORAL FORTE (09/12) — ClimaBR backend.
//
// Uso: node scripts/test-forecast-alert.js
//   Sobe o backend com um BANCO DE TESTE (nunca o climabr.db real), gera
//   chaves VAPID novas só para o teste, e usa um servidor push FALSO local
//   (http://127.0.0.1) para provar que o web-push foi enviado de verdade
//   (o endpoint falso registra cada POST recebido).
//   A previsão é simulada por FIXTURE (ALLOW_FORECAST_FIXTURE=1) — nenhum
//   valor do Open-Meteo é inventado: a fixture é construída aqui, na hora.
//   No fim, tenta 1 chamada real ao Open-Meteo só para registrar se a cota
//   gratuita respondeu 200 ou 429 (informativo; não falha o teste).
//
// Testes:
//   T1 fixture severa (temporal, código 95, 85%, 12 mm/h) -> dispara 1 push
//   T2 mesma fixture de novo -> duplicata, NÃO dispara de novo
//   T2b mesmo evento com a hora "andada" 1h -> duplicata (±3h), NÃO dispara
//   T3 fixture fraca (chuva leve 61, 30%, 0,5 mm) -> NÃO dispara
//   T3b temporal com chance 40% (< 50%) -> NÃO dispara
//   T3c chuva 12 mm/h com chance 60% (< 70%) -> NÃO dispara
//   T4 vento forte (rajada 80 km/h) -> dispara 1 push (Ventania)
//   T5 regressão: voto 429, trava 409, token Google 401, moderação
//       (5 Fake + 0 Confirmo oculta o reporte) e push de confirmação
//       (3º Confirmo dispara 1 push — refatoração do envio compartilhado)
//   T6 modo agendador (sem uf/cidade, checa cidades inscritas) + granizo (96)
'use strict';

const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const BACKEND_DIR = __dirname + '/..';
const TEST_DB = '/tmp/climabr-test-alert.db';
const PORT = 3457;
const BASE = `http://127.0.0.1:${PORT}`;

let failures = 0;
function check(name, cond, extra) {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra !== undefined ? ` — ${extra}` : ''}`);
  if (!cond) failures++;
}

function b64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function pad(n) { return String(n).padStart(2, '0'); }
// 'YYYY-MM-DDTHH:MM' em hora LOCAL (mesmo formato do Open-Meteo timezone=auto).
function fmtLocal(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
// Fixture Open-Meteo: 24h a partir da hora atual (minuto 00); `severeAt`
// é o offset (em horas) da hora severa; os demais campos são o "tempo
// calmo" das outras horas. current.time = hora atual.
function makeFixture({ code = 0, prob = 0, precip = 0, wind = 10, gust = 20, severeAt = 2 } = {}) {
  const now = new Date();
  now.setMinutes(0, 0, 0);
  const times = [], codes = [], probs = [], precs = [], winds = [], gusts = [];
  for (let i = 0; i < 24; i++) {
    const d = new Date(now.getTime() + i * 3600 * 1000);
    times.push(fmtLocal(d));
    const severe = i === severeAt;
    codes.push(severe ? code : 0);
    probs.push(severe ? prob : 0);
    precs.push(severe ? precip : 0);
    winds.push(severe ? wind : 10);
    gusts.push(severe ? gust : 20);
  }
  return {
    current: { time: fmtLocal(now), temperature_2m: 25 },
    hourly: {
      time: times, weather_code: codes, precipitation: precs,
      precipitation_probability: probs, wind_speed_10m: winds, wind_gusts_10m: gusts,
    },
  };
}

async function jfetch(url, opts = {}) {
  const res = await fetch(url, opts);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (e) { /* corpo não-JSON */ }
  return { status: res.status, json, text };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  // --- limpeza do banco de teste (nunca o real) ---------------------------
  for (const suf of ['', '-wal', '-shm']) {
    try { fs.unlinkSync(TEST_DB + suf); } catch (e) { /* não existia */ }
  }

  // --- servidor push FALSO (HTTPS, cert autoassinado): registra POSTs -----
  // O web-push SEMPRE fala HTTPS com o endpoint (endpoint http falha com
  // erro TLS no envio); o stub usa um certificado autoassinado e o backend
  // de teste roda com NODE_TLS_REJECT_UNAUTHORIZED=0 para aceitá-lo.
  execSync('openssl req -x509 -newkey rsa:2048 -keyout /tmp/climabr-test-alert-key.pem -out /tmp/climabr-test-alert-cert.pem -days 1 -nodes -subj /CN=127.0.0.1 -addext subjectAltName=IP:127.0.0.1', { stdio: 'ignore' });
  const received = [];
  const stub = https.createServer({
    key: fs.readFileSync('/tmp/climabr-test-alert-key.pem'),
    cert: fs.readFileSync('/tmp/climabr-test-alert-cert.pem'),
  }, (req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      received.push({ method: req.method, url: req.url, body: Buffer.concat(chunks) });
      res.writeHead(201, { 'Content-Type': 'text/plain' });
      res.end('ok');
    });
  });
  await new Promise((r) => stub.listen(0, '127.0.0.1', r));
  const stubPort = stub.address().port;
  console.log(`stub push em https://127.0.0.1:${stubPort} (registra POSTs)`);

  // --- chaves VAPID novas, só para este teste -----------------------------
  const webpush = require('web-push');
  const vapid = webpush.generateVAPIDKeys();

  // --- sobe o backend de teste --------------------------------------------
  const env = {
    ...process.env,
    PORT: String(PORT),
    DB_PATH: TEST_DB,
    DATABASE_URL: '',
    GOOGLE_OAUTH_CLIENT_ID: 'teste-client-id.apps.googleusercontent.com',
    NODE_TLS_REJECT_UNAUTHORIZED: '0',
    VAPID_PUBLIC_KEY: vapid.publicKey,
    VAPID_PRIVATE_KEY: vapid.privateKey,
    VAPID_SUBJECT: 'mailto:teste@climabr.local',
    ALLOW_FORECAST_FIXTURE: '1',
    NODE_ENV: 'test',
  };
  const server = spawn('node', ['server.js'], { cwd: BACKEND_DIR, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let serverLog = '';
  server.stdout.on('data', (d) => { serverLog += d; });
  server.stderr.on('data', (d) => { serverLog += d; });

  try {
    // espera o health (até 15 s)
    let up = false;
    for (let i = 0; i < 30; i++) {
      try {
        const r = await jfetch(`${BASE}/api/health`);
        if (r.status === 200) { up = true; break; }
      } catch (e) { /* ainda subindo */ }
      await sleep(500);
    }
    check('backend de teste no ar (health 200)', up);
    if (!up) { console.log(serverLog); process.exitCode = 1; return; }

    // --- inscrição push falsa (endpoint = stub local), inserida direto ---
    // Chaves de inscrição válidas (ECDH P-256 + auth de 16 bytes).
    const ecdh = crypto.createECDH('prime256v1');
    ecdh.generateKeys();
    const p256dh = b64url(ecdh.getPublicKey());
    const auth = b64url(crypto.randomBytes(16));
    const Database = require('better-sqlite3');
    const tdb = new Database(TEST_DB);
    tdb.prepare(
      `INSERT INTO push_subscriptions (endpoint, p256dh, auth, user_key, uf, cidade, bairro, lang)
       VALUES (?, ?, ?, 'local:teste-alert', 'SP', 'Pirassununga', 'Centro', 'pt')`
    ).run(`https://127.0.0.1:${stubPort}/push`, p256dh, auth);
    tdb.close();
    console.log('inscrição de teste inserida (Pirassununga/SP, lang pt)');

    async function forecastCheck(fixture, city = {}) {
      return jfetch(`${BASE}/api/alerts/forecast-check`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ uf: 'SP', cidade: 'Pirassununga', forecast: fixture, ...city }),
      });
    }
    async function alertCount() {
      const r = await jfetch(`${BASE}/api/alerts/forecast?uf=SP&cidade=Pirassununga`);
      return r.json && r.json.alerts ? r.json.alerts.length : -1;
    }

    // --- T1: temporal severo -> dispara ----------------------------------
    let r = await forecastCheck(makeFixture({ code: 95, prob: 85, precip: 12, severeAt: 2 }));
    const t1 = r.json && r.json.checked && r.json.checked[0];
    check('T1 temporal severo dispara (severe=true, duplicate=false, sent=1)',
      t1 && t1.severe === true && t1.duplicate === false && t1.sent === 1 && t1.eventKind === 'Temporal',
      JSON.stringify(t1));
    check('T1 push chegou ao endpoint falso (1 POST)', received.length === 1, `posts=${received.length}`);
    check('T1 POST recebido tem corpo criptografado (payload Web Push, não legível no stub — a entrega é o que se prova aqui)',
      received.length === 1 && received[0].body.length > 0,
      `bytes=${received[0] ? received[0].body.length : 0}`);
    check('T1 alerta registrado (GET /api/alerts/forecast = 1)', (await alertCount()) === 1);

    // --- T2: mesmo evento de novo -> duplicata ----------------------------
    r = await forecastCheck(makeFixture({ code: 95, prob: 85, precip: 12, severeAt: 2 }));
    const t2 = r.json && r.json.checked && r.json.checked[0];
    check('T2 mesmo evento 2ª vez NÃO dispara (duplicate=true, sem sent)',
      t2 && t2.severe === true && t2.duplicate === true && t2.sent === undefined,
      JSON.stringify(t2));
    check('T2 stub continua com 1 POST', received.length === 1, `posts=${received.length}`);
    check('T2 alertas continuam 1', (await alertCount()) === 1);

    // --- T2b: evento "andou" 1h -> duplicata pela guarda de ±3h -----------
    r = await forecastCheck(makeFixture({ code: 95, prob: 85, precip: 12, severeAt: 3 }));
    const t2b = r.json && r.json.checked && r.json.checked[0];
    check('T2b evento deslocado 1h NÃO dispara (duplicate=true, guarda ±3h)',
      t2b && t2b.duplicate === true, JSON.stringify(t2b));
    check('T2b stub continua com 1 POST', received.length === 1, `posts=${received.length}`);

    // --- T3: chuva leve -> NÃO dispara ------------------------------------
    r = await forecastCheck(makeFixture({ code: 61, prob: 30, precip: 0.5, severeAt: 2 }));
    const t3 = r.json && r.json.checked && r.json.checked[0];
    check('T3 chuva leve (61, 30%, 0,5 mm) NÃO dispara (severe=false)',
      t3 && t3.severe === false, JSON.stringify(t3));
    check('T3 stub continua com 1 POST', received.length === 1, `posts=${received.length}`);

    // --- T3b: temporal com chance 40% (< 50%) -> NÃO dispara -------------
    r = await forecastCheck(makeFixture({ code: 95, prob: 40, precip: 12, severeAt: 2 }));
    const t3b = r.json && r.json.checked && r.json.checked[0];
    check('T3b temporal chance 40% (<50%) NÃO dispara', t3b && t3b.severe === false, JSON.stringify(t3b));

    // --- T3c: 12 mm/h com chance 60% (< 70%) -> NÃO dispara --------------
    r = await forecastCheck(makeFixture({ code: 61, prob: 60, precip: 12, severeAt: 2 }));
    const t3c = r.json && r.json.checked && r.json.checked[0];
    check('T3c chuva 12 mm/h chance 60% (<70%) NÃO dispara', t3c && t3c.severe === false, JSON.stringify(t3c));
    check('T3 stub continua com 1 POST após T3b/T3c', received.length === 1, `posts=${received.length}`);

    // --- T4: vento forte (rajada 80) -> dispara Ventania ------------------
    r = await forecastCheck(makeFixture({ code: 0, prob: 0, precip: 0, gust: 80, severeAt: 2 }));
    const t4 = r.json && r.json.checked && r.json.checked[0];
    check('T4 rajada 80 km/h dispara (kind=Ventania, sent=1)',
      t4 && t4.severe === true && t4.duplicate === false && t4.sent === 1 && t4.eventKind === 'Ventania',
      JSON.stringify(t4));
    check('T4 stub agora com 2 POSTs', received.length === 2, `posts=${received.length}`);
    check('T4 alertas = 2', (await alertCount()) === 2);

    // --- T5: regressão -----------------------------------------------------
    // Cria reporte (usuário local u1, Pirassununga/Centro).
    r = await jfetch(`${BASE}/api/reports`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ localId: 'teste-u1', uf: 'SP', cidade: 'Pirassununga', bairro: 'Centro', tipo: 'Chuva', lat: -21.996, lng: -47.425 }),
    });
    const reportId = r.json && r.json.report && r.json.report.id;
    check('T5 reporte criado (201)', r.status === 201 && Number.isInteger(reportId), `status=${r.status} id=${reportId}`);
    const vote = (user, v) => jfetch(`${BASE}/api/reports/${reportId}/vote`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ localId: user, vote: v }),
    });
    r = await vote('teste-u2', 'y');
    check('T5 1º voto Confirmo (200)', r.status === 200, `status=${r.status}`);
    r = await vote('teste-u2', 'y');
    check('T5 2º voto do mesmo usuário em 30 min = 429 vote_cooldown',
      r.status === 429 && r.json && r.json.code === 'vote_cooldown',
      `status=${r.status} code=${r.json && r.json.code}`);
    const postsBeforeConfirm = received.length;
    await vote('teste-u9', 'y');
    r = await vote('teste-u10', 'y'); // 3º Confirmo -> push de confirmação
    await sleep(800); // envio é fire-and-forget após o voto
    check('T5 3º Confirmo dispara push de confirmação (stub +1)',
      received.length === postsBeforeConfirm + 1, `posts=${received.length} (antes=${postsBeforeConfirm})`);
    // Trava 409: mesmo usuário, mesmo bairro.
    r = await jfetch(`${BASE}/api/reports`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ localId: 'teste-u1', uf: 'SP', cidade: 'Pirassununga', bairro: 'Centro', tipo: 'Chuva', lat: -21.996, lng: -47.425 }),
    });
    check('T5 2º reporte no mesmo bairro = 409 report_bairro_locked',
      r.status === 409 && r.json && r.json.code === 'report_bairro_locked',
      `status=${r.status} code=${r.json && r.json.code}`);
    // Token Google 401: googleSub sem idToken.
    r = await jfetch(`${BASE}/api/reports`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ googleSub: '123456789', uf: 'SP', cidade: 'Pirassununga', bairro: 'Centro', tipo: 'Chuva', lat: -21.996, lng: -47.425 }),
    });
    check('T5 usuário Google sem token = 401 (nada gravado)',
      r.status === 401, `status=${r.status}`);
    // Moderação: reporte novo (u3, outro bairro) + 5 Fake de 5 usuários.
    r = await jfetch(`${BASE}/api/reports`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ localId: 'teste-u3', uf: 'SP', cidade: 'Pirassununga', bairro: 'Vila Esperança', tipo: 'Chuva', lat: -21.996, lng: -47.425 }),
    });
    const rep2 = r.json && r.json.report && r.json.report.id;
    check('T5 2º reporte criado para moderação', r.status === 201 && Number.isInteger(rep2), `status=${r.status} id=${rep2}`);
    for (let i = 1; i <= 5; i++) {
      const vr = await jfetch(`${BASE}/api/reports/${rep2}/vote`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ localId: `teste-fake${i}`, vote: 'n' }),
      });
      if (vr.status !== 200) check(`T5 voto Fake ${i} (200)`, false, `status=${vr.status}`);
    }
    const list = await jfetch(`${BASE}/api/reports?uf=SP&cidade=Pirassununga`);
    const ids = (list.json && list.json.reports || []).map((x) => x.id);
    check('T5 reporte com 5 Fake + 0% fica oculto da lista pública',
      !ids.includes(rep2) && ids.includes(reportId), `ids na lista=${JSON.stringify(ids)}`);

    // --- T6: modo agendador (sem uf/cidade) + granizo -----------------------
    // POST sem cidade checa TODAS as cidades com inscritos (Pirassununga).
    // Fixture de granizo (código 96, 80%) — kind novo, deve disparar.
    r = await jfetch(`${BASE}/api/alerts/forecast-check`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ forecast: makeFixture({ code: 96, prob: 80, precip: 5, severeAt: 2 }) }),
    });
    const t6 = r.json && r.json.checked && r.json.checked[0];
    check('T6 modo agendador (sem cidade) checa cidade inscrita e dispara Granizo',
      Array.isArray(r.json && r.json.checked) && r.json.checked.length === 1 &&
      t6 && t6.severe === true && t6.eventKind === 'Granizo' && t6.sent === 1,
      JSON.stringify(t6));
    check('T6 stub agora com 4 POSTs', received.length === 4, `posts=${received.length}`);
    check('T6 alertas = 3', (await alertCount()) === 3);
    // Fixture sem ALLOW: outro servidor não é necessário — a rota com
    // fixture é bloqueada em produção por ALLOW_FORECAST_FIXTURE; aqui o
    // env permite, então este check só documenta o comportamento esperado.

    // --- chamada real ao Open-Meteo (informativo: 200 ou 429) --------------
    try {
      const live = await fetch('https://api.open-meteo.com/v1/forecast?latitude=-21.996&longitude=-47.425&current=temperature_2m', { signal: AbortSignal.timeout(15000) });
      console.log(`INFO  Open-Meteo ao vivo desta VM: HTTP ${live.status} (200 = cota OK; 429 = cota estourada — testes acima usaram fixture, sem inventar valores)`);
    } catch (e) {
      console.log(`INFO  Open-Meteo ao vivo desta VM: erro de rede (${e.message}) — testes acima usaram fixture`);
    }

    if (failures > 0) console.log('\n--- log do servidor de teste (últimas 40 linhas) ---\n' + serverLog.split('\n').slice(-40).join('\n'));
    console.log(`\nResumo: ${failures === 0 ? 'TODOS OS TESTES PASSARAM' : failures + ' FALHA(S)'} | POSTs no stub push: ${received.length} | alertas registrados: ${await alertCount()}`);
  } finally {
    server.kill('SIGTERM');
    stub.close();
  }
  process.exitCode = failures === 0 ? 0 : 1;
}

main().catch((err) => { console.error('ERRO no teste:', err); process.exitCode = 1; });
