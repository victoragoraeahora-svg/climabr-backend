// Testes da expansão nacional de bairros (09/12/2026).
// Uso: rode o backend com um banco de TESTE e depois:
//   node scripts/test-expansao-bairros.js [baseUrl] [saidaJson]
//   ex.: PORT=3101 DB_PATH=/tmp/climabr-test/test.db node server.js
//        node scripts/test-expansao-bairros.js http://localhost:3101
//
// O que verifica:
//   A) Contagens de GET /api/bairros por cidade (total, curados, fonte,
//      centroUnico) — rode 1x com o bairros_curados.js ANTIGO e 1x com o
//      NOVO, no MESMO banco de teste: o cache OSM é o mesmo nas duas
//      passadas, então a diferença é só a lista curada.
//   B) Regressão das regras que a expansão NÃO pode mudar: reporte 201,
//      2º reporte no mesmo bairro 409, voto 200, 2º voto em 30 min 429,
//      voto em reporte expirado 410, token Google inválido 401,
//      moderação (flag 200) e Centro único (Borá-SP).
// Não usa rede externa além do próprio backend (o Overpass só é chamado
// pelo servidor, na 1ª passada, e fica em cache no banco de teste).
// Não escreve nada fora do banco de teste indicado nem do JSON de saída.

const fs = require('fs');

const BASE = process.argv[2] || 'http://localhost:3101';
const SAIDA = process.argv[3] || '/tmp/climabr-test/resultado-expansao.json';

const CIDADES_CONTAGEM = [
  ['SP', 'Pirassununga'],
  ['SP', 'São Paulo'],
  ['SP', 'Campinas'],
  ['RJ', 'Rio de Janeiro'],
  ['MG', 'Belo Horizonte'],
  ['PR', 'Curitiba'],
  ['BA', 'Salvador'],
  ['RS', 'Porto Alegre'],
  ['SP', 'Borá'], // Centro único
];

async function req(method, path, body) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try { json = await res.json(); } catch { /* corpo vazio */ }
  return { status: res.status, json };
}

function ok(cond, label, detalhe) {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${detalhe !== undefined ? ` — ${detalhe}` : ''}`);
  return cond;
}

async function main() {
  const resultado = { base: BASE, quando: new Date().toISOString(), contagens: {}, regressao: {} };
  let falhas = 0;
  const soContagens = process.env.MODO === 'contagens';

  console.log(`== A) Contagens GET /api/bairros (base ${BASE}) ==`);
  for (const [uf, cidade] of CIDADES_CONTAGEM) {
    const { status, json } = await req('GET', `/api/bairros?uf=${uf}&cidade=${encodeURIComponent(cidade)}`);
    const total = Array.isArray(json && json.bairros) ? json.bairros.length : null;
    const linha = { status, total, curados: json && json.curados, fonte: json && json.fonte, centroUnico: json && json.centroUnico, totalMapeado: json && json.totalMapeado, erro: json && json.error };
    resultado.contagens[`${uf}/${cidade}`] = linha;
    console.log(`  ${uf}/${cidade}: HTTP ${status} total=${total} curados=${linha.curados} centroUnico=${linha.centroUnico} fonte=${linha.fonte || linha.erro}`);
    // 0 duplicatas normalizadas na resposta
    if (Array.isArray(json && json.bairros)) {
      const norm = (n) => n.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim().replace(/\s+/g, ' ').replace(/^(jardim|vila|parque|bairro|loteamento)\s+/, '');
      const chaves = new Set(json.bairros.map(norm));
      if (!ok(chaves.size === json.bairros.length, `sem duplicatas normalizadas em ${cidade}`, `${json.bairros.length} nomes, ${chaves.size} chaves`)) falhas += 1;
    }
  }

  console.log('== B) Regressão ==');
  if (soContagens) {
    console.log('(pulado: MODO=contagens)');
    fs.writeFileSync(SAIDA, JSON.stringify(resultado, null, 2) + '\n');
    console.log(`\nResultado em ${SAIDA} — ${falhas === 0 ? 'CONTAGENS OK' : falhas + ' FALHA(S)'}`);
    process.exit(falhas === 0 ? 0 : 1);
  }
  const r = resultado.regressao;

  // 1) reporte 201
  const rep = await req('POST', '/api/reports', {
    localId: 'teste-expansao-1', uf: 'SP', cidade: 'Pirassununga',
    bairro: 'Centro', tipo: 'Chuva', descricao: 'Chuva forte no centro (teste expansão).',
    lat: -21.996, lng: -47.425,
  });
  r.reporte1 = rep.status;
  if (!ok(rep.status === 201, 'reporte 1º (Centro, Pirassununga) = 201', `HTTP ${rep.status}`)) falhas += 1;
  const id1 = rep.json && rep.json.report && rep.json.report.id;

  // 2) 2º reporte mesmo bairro, mesmo usuário -> 409
  const rep2 = await req('POST', '/api/reports', {
    localId: 'teste-expansao-1', uf: 'SP', cidade: 'Pirassununga',
    bairro: 'Centro', tipo: 'Chuva', descricao: 'Outro reporte no mesmo bairro.',
    lat: -21.996, lng: -47.425,
  });
  r.reporte2MesmoBairro = rep2.status;
  if (!ok(rep2.status === 409, '2º reporte mesmo bairro = 409', `HTTP ${rep2.status}`)) falhas += 1;

  // 3) voto 200 (outro usuário)
  const v1 = await req('POST', `/api/reports/${id1}/vote`, { localId: 'teste-expansao-2', vote: 'y' });
  r.voto1 = v1.status;
  if (!ok(v1.status === 200, '1º voto = 200', `HTTP ${v1.status}`)) falhas += 1;

  // 4) 2º voto do mesmo usuário em 30 min -> 429
  const v2 = await req('POST', `/api/reports/${id1}/vote`, { localId: 'teste-expansao-2', vote: 'n' });
  r.voto2 = v2.status;
  if (!ok(v2.status === 429, '2º voto em 30 min = 429', `HTTP ${v2.status}`)) falhas += 1;

  // 5) voto em reporte expirado -> 410. Cria um 2º reporte (outro usuário,
  //    outro bairro), expira-o direto no banco de TESTE (DB_PATH) e vota.
  //    Sem DB_PATH, o passo é pulado com aviso (não falha o resto).
  const repExp = await req('POST', '/api/reports', {
    localId: 'teste-expansao-3', uf: 'SP', cidade: 'Pirassununga',
    bairro: 'Vila Esperança', tipo: 'Chuva', descricao: 'Reporte para expirar (teste expansão).',
    lat: -21.996, lng: -47.425,
  });
  const idExp = repExp.json && repExp.json.report && repExp.json.report.id;
  if (repExp.status === 201 && idExp && process.env.DB_PATH) {
    const Database = require('better-sqlite3');
    const testDb = new Database(process.env.DB_PATH);
    testDb.prepare("UPDATE reports SET expires_at = datetime('now', '-1 hour') WHERE id = ?").run(idExp);
    testDb.close();
    const vExp = await req('POST', `/api/reports/${idExp}/vote`, { localId: 'teste-expansao-4', vote: 'y' });
    r.votoExpirado = vExp.status;
    if (!ok(vExp.status === 410, 'voto em reporte expirado = 410', `HTTP ${vExp.status}`)) falhas += 1;
  } else {
    r.votoExpirado = 'pulado (sem DB_PATH ou reporte não criado)';
    console.log('SKIP  voto em reporte expirado = 410 — rode com DB_PATH=/tmp/.../test.db');
  }

  // 6) token Google inválido -> 401 (nada gravado). Sem GOOGLE_OAUTH_CLIENT_ID
  //    configurado o servidor responde 500 "não configurado" por código
  //    (server.js, resolveActor) — comportamento pré-existente do ambiente,
  //    não da expansão: nesse caso o passo é SKIP, não falha.
  const tok = await req('POST', '/api/reports', {
    googleSub: '123456789', uf: 'SP', cidade: 'Pirassununga',
    bairro: 'Centro', tipo: 'Chuva', lat: -21.996, lng: -47.425,
  });
  r.tokenInvalido = tok.status;
  if (tok.status === 401) {
    if (!ok(true, 'reporte com googleSub sem token válido = 401', `HTTP 401 (${tok.json && tok.json.code})`)) falhas += 1;
  } else if (tok.status === 500 && /GOOGLE_OAUTH_CLIENT_ID/.test((tok.json && tok.json.error) || '')) {
    r.tokenInvalido = 'SKIP (sem GOOGLE_OAUTH_CLIENT_ID no ambiente)';
    console.log('SKIP  reporte com googleSub sem token válido = 401 — ambiente sem GOOGLE_OAUTH_CLIENT_ID (rode com um client ID configurado para validar o 401)');
  } else if (!ok(false, 'reporte com googleSub sem token válido = 401', `HTTP ${tok.status}`)) {
    falhas += 1;
  }

  // 7) moderação: flag 200
  const flag = await req('POST', `/api/reports/${id1}/flag`, { localId: 'teste-expansao-2', motivo: 'teste expansão' });
  r.flag = flag.status;
  if (!ok(flag.status === 200, 'flag (moderação) = 200', `HTTP ${flag.status}`)) falhas += 1;

  // 8) Centro único: Borá-SP já medido na parte A
  const bora = resultado.contagens['SP/Borá'];
  r.centroUnico = bora && bora.centroUnico === true && bora.total === 1;
  if (!ok(r.centroUnico, 'Centro único em Borá-SP', `centroUnico=${bora && bora.centroUnico} total=${bora && bora.total}`)) falhas += 1;

  fs.writeFileSync(SAIDA, JSON.stringify(resultado, null, 2) + '\n');
  console.log(`\nResultado em ${SAIDA} — ${falhas === 0 ? 'TODOS OS TESTES PASSARAM' : falhas + ' FALHA(S)'}`);
  process.exit(falhas === 0 ? 0 : 1);
}

main().catch((e) => { console.error('ERRO:', e); process.exit(2); });
