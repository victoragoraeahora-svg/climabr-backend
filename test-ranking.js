/**
 * Teste de ranking + selo "Colaborador Verificado" (09/12).
 *
 * Uso: node scripts/test-ranking.js
 *   (sobe o servidor sozinho na porta 3123, com um banco SQLite de TESTE
 *   em /tmp — NUNCA toca no climabr.db real — e o desliga no fim.)
 *
 * Critério testado ("confirmado" = mesmo limiar do push):
 *   >= 3 votos Confirmo E >= 70% de confirmação.
 * Selo "Colaborador Verificado": >= 5 reportes confirmados.
 *
 * Cenário (Pirassununga/SP, lat -21.996, lng -47.425; São Paulo/SP):
 *   A "Ana Teste"    — 5 reportes confirmados (Alfa, Beta, Gama, Delta, Epsilon)
 *   B "Bruno Teste"  — 4 reportes confirmados (Alfa, Beta, Delta, Epsilon)
 *   C "Caio Teste"   — 5 reportes, NENHUM confirmado (1 Confirmo + 2 Fake cada)
 *   D "Dani Teste"   — 1 reporte confirmado (Alfa)
 *   E "Elisa Teste"  — 1 reporte confirmado em São Paulo (Sé)
 *   F "Fabi Teste"   — 1 reporte com 5 votos Fake (moderação: some da lista)
 * Esperado:
 *   ranking bairros (Pirassununga): Alfa 3, Beta 2, Delta 2, Epsilon 2, Gama 1
 *   ranking colaboradores: Ana 5 (selo), Bruno 4 (sem selo), Dani 1 (sem selo);
 *     Caio NÃO aparece (0 confirmados).
 * Regressão: voto 429, trava de bairro 409, token Google 401, moderação
 * (some da lista mas continua no banco) e validade 6h (expirado some da
 * lista e o voto dá 410 — mas o ranking HISTÓRICO continua contando).
 */
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const PORT = 3123;
const BASE = `http://localhost:${PORT}`;
const DB_PATH = '/tmp/climabr-test-ranking.db';
const PIR = { uf: 'SP', cidade: 'Pirassununga', lat: -21.996, lng: -47.425 };
const SP = { uf: 'SP', cidade: 'São Paulo', lat: -23.5505, lng: -46.6333 };

let failures = 0;
let checks = 0;
function check(name, cond, extra) {
  checks++;
  if (cond) {
    console.log(`  PASS ${name}`);
  } else {
    failures++;
    console.log(`  FAIL ${name}${extra !== undefined ? ' — ' + JSON.stringify(extra) : ''}`);
  }
}

async function api(method, p, body) {
  const res = await fetch(BASE + p, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(25000),
  });
  let data = null;
  try { data = await res.json(); } catch (e) { /* sem corpo JSON */ }
  return { status: res.status, data };
}

async function waitHealth(proc, tries = 40) {
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(BASE + '/api/health', { signal: AbortSignal.timeout(2000) });
      if (res.ok) return true;
    } catch (e) { /* ainda subindo */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

async function main() {
  // Banco de teste sempre do zero (o arquivo real nunca é tocado).
  for (const suffix of ['', '-wal', '-shm']) {
    try { fs.unlinkSync(DB_PATH + suffix); } catch (e) { /* não existia */ }
  }
  const env = { ...process.env };
  delete env.DATABASE_URL; // garante SQLite local no teste
  env.DB_PATH = DB_PATH;
  env.PORT = String(PORT);
  // Client ID falso, só para o teste do 401 (sem token -> 401, não 500).
  env.GOOGLE_OAUTH_CLIENT_ID = '123456-test.apps.googleusercontent.com';

  const proc = spawn('node', ['server.js'], { cwd: __dirname + '/..', env, stdio: ['ignore', 'pipe', 'pipe'] });
  let serverLog = '';
  proc.stdout.on('data', (d) => { serverLog += d; });
  proc.stderr.on('data', (d) => { serverLog += d; });
  const stop = () => { try { proc.kill('SIGTERM'); } catch (e) { /* já parou */ } };
  process.on('exit', stop);

  try {
    console.log('== servidor de teste ==');
    check('servidor sobe e /api/health responde', await waitHealth(proc));
    if (!proc || proc.exitCode !== null) {
      console.log(serverLog);
      throw new Error('servidor não subiu');
    }

    // --- cria os reportes (cada autor em bairros distintos em sequência,
    // por causa da trava de 1 reporte por bairro) ---
    console.log('== criando reportes ==');
    const authors = {
      A: { localId: 'local-rank-a', name: 'Ana Teste' },
      B: { localId: 'local-rank-b', name: 'Bruno Teste' },
      C: { localId: 'local-rank-c', name: 'Caio Teste' },
      D: { localId: 'local-rank-d', name: 'Dani Teste' },
      E: { localId: 'local-rank-e', name: 'Elisa Teste' },
      F: { localId: 'local-rank-f', name: 'Fabi Teste' },
    };
    const plan = [
      ['A', 'Alfa', 'Chuva', PIR], ['A', 'Beta', 'Temporal', PIR],
      ['A', 'Gama', 'Sol', PIR], ['A', 'Delta', 'Ventania', PIR],
      ['A', 'Epsilon', 'Granizo', PIR],
      ['B', 'Alfa', 'Temporal', PIR], ['B', 'Beta', 'Chuva', PIR],
      ['B', 'Delta', 'Sol', PIR], ['B', 'Epsilon', 'Ventania', PIR],
      ['D', 'Alfa', 'Granizo', PIR],
      ['C', 'Zeta', 'Chuva', PIR], ['C', 'Eta', 'Temporal', PIR],
      ['C', 'Teta', 'Sol', PIR], ['C', 'Iota', 'Ventania', PIR],
      ['C', 'Kapa', 'Granizo', PIR],
      ['E', 'Sé', 'Chuva', SP],
      ['F', 'Moderacao', 'Chuva', PIR],
    ];
    const ids = {}; // "A:Alfa" -> reportId
    for (const [who, bairro, tipo, place] of plan) {
      const a = authors[who];
      const r = await api('POST', '/api/reports', {
        localId: a.localId, name: a.name,
        uf: place.uf, cidade: place.cidade, bairro, tipo,
        descricao: `Teste ranking ${who}/${bairro}`,
        lat: place.lat, lng: place.lng,
      });
      check(`cria reporte ${who}/${bairro} (${tipo})`, r.status === 201, r);
      if (r.status === 201) ids[`${who}:${bairro}`] = r.data.report.id;
    }

    // --- votos: 3 Confirmo em cada reporte que deve ser confirmado ---
    console.log('== votando (confirmar A/B/D/E) ==');
    let voterN = 0;
    const voter = () => `local-rank-v${String(++voterN).padStart(2, '0')}`;
    const confirmedKeys = [
      'A:Alfa', 'A:Beta', 'A:Gama', 'A:Delta', 'A:Epsilon',
      'B:Alfa', 'B:Beta', 'B:Delta', 'B:Epsilon',
      'D:Alfa', 'E:Sé',
    ];
    for (const key of confirmedKeys) {
      for (let i = 0; i < 3; i++) {
        const r = await api('POST', `/api/reports/${ids[key]}/vote`, { localId: voter(), vote: 'y' });
        check(`voto Confirmo ${key} #${i + 1}`, r.status === 200, r);
      }
    }
    // C: 1 Confirmo + 2 Fake em cada reporte -> 33%, NÃO confirmado.
    console.log('== votando (C: pouco confirmado) ==');
    for (const b of ['Zeta', 'Eta', 'Teta', 'Iota', 'Kapa']) {
      const key = `C:${b}`;
      const y = await api('POST', `/api/reports/${ids[key]}/vote`, { localId: voter(), vote: 'y' });
      check(`voto Confirmo ${key}`, y.status === 200, y);
      for (let i = 0; i < 2; i++) {
        const n = await api('POST', `/api/reports/${ids[key]}/vote`, { localId: voter(), vote: 'n' });
        check(`voto Fake ${key} #${i + 1}`, n.status === 200, n);
      }
    }
    // F: 5 Fake -> moderação oculta o reporte.
    console.log('== votando (F: moderação) ==');
    for (let i = 0; i < 5; i++) {
      const r = await api('POST', `/api/reports/${ids['F:Moderacao']}/vote`, { localId: voter(), vote: 'n' });
      check(`voto Fake F:Moderacao #${i + 1}`, r.status === 200, r);
    }

    // --- ranking de bairros ---
    console.log('== ranking de bairros ==');
    const rb = await api('GET', '/api/rankings/bairros?uf=SP&cidade=Pirassununga');
    check('GET /api/rankings/bairros 200', rb.status === 200, rb);
    const ordemBairros = (rb.data.bairros || []).map((b) => `${b.bairro}:${b.confirmados}`);
    check(
      'ordem Pirassununga = Alfa:3, Beta:2, Delta:2, Epsilon:2, Gama:1',
      JSON.stringify(ordemBairros) === JSON.stringify(['Alfa:3', 'Beta:2', 'Delta:2', 'Epsilon:2', 'Gama:1']),
      ordemBairros
    );
    check('Alfa tem total 3', (rb.data.bairros || [])[0] && rb.data.bairros[0].total === 3, rb.data.bairros);
    const rbLimit = await api('GET', '/api/rankings/bairros?uf=SP&cidade=Pirassununga&limit=2');
    check('limit=2 devolve 2 bairros', rbLimit.status === 200 && rbLimit.data.bairros.length === 2, rbLimit.data);
    const rbGlobal = await api('GET', '/api/rankings/bairros');
    const nomesGlobal = (rbGlobal.data.bairros || []).map((b) => b.bairro);
    check('ranking geral inclui Sé (São Paulo)', nomesGlobal.includes('Sé'), nomesGlobal);
    check('filtro cidade exclui Sé de Pirassununga', !ordemBairros.some((s) => s.startsWith('Sé:')), ordemBairros);
    check('filtro cidade exclui bairros de C (0 confirmados)', !ordemBairros.some((s) => s.startsWith('Zeta:')), ordemBairros);

    // --- ranking de colaboradores + selo ---
    console.log('== ranking de colaboradores ==');
    const rc = await api('GET', '/api/rankings/colaboradores?uf=SP&cidade=Pirassununga');
    check('GET /api/rankings/colaboradores 200', rc.status === 200, rc);
    const ordemColab = (rc.data.colaboradores || []).map((c) => `${c.nome}:${c.confirmados}:${c.verificado}`);
    check(
      'ordem = Ana Teste:5:true, Bruno Teste:4:false, Dani Teste:1:false',
      JSON.stringify(ordemColab) === JSON.stringify(['Ana Teste:5:true', 'Bruno Teste:4:false', 'Dani Teste:1:false']),
      ordemColab
    );
    check('Caio (5 reportes, 0 confirmados) NÃO aparece', !ordemColab.some((s) => s.startsWith('Caio')), ordemColab);
    check('seloMinimoConfirmados = 5', rc.data.seloMinimoConfirmados === 5, rc.data);
    const rcGlobal = await api('GET', '/api/rankings/colaboradores');
    check(
      'ranking geral inclui Elisa Teste (São Paulo)',
      (rcGlobal.data.colaboradores || []).some((c) => c.nome === 'Elisa Teste' && c.confirmados === 1 && c.verificado === false),
      rcGlobal.data.colaboradores
    );
    // Privacidade: nenhum identificador interno vaza no ranking.
    const blobColab = JSON.stringify(rcGlobal.data);
    check('ranking não expõe localId completo', !blobColab.includes('local-rank-'), blobColab.slice(0, 300));
    check('ranking não expõe e-mail', !/email/i.test(blobColab), blobColab.slice(0, 300));

    // --- selo no card do reporte (GET /api/reports) ---
    console.log('== selo no card (GET /api/reports) ==');
    const list = await api('GET', '/api/reports?uf=SP&cidade=Pirassununga');
    check('GET /api/reports 200', list.status === 200, list);
    const byId = new Map((list.data.reports || []).map((r) => [r.id, r]));
    // Ana: o único reporte dela ainda 'ativo' é o de Gama — os outros
    // foram substituídos por reportes confirmados mais novos de outro
    // tipo no mesmo bairro (regra de 6h/substituição). Por isso o card
    // verificado é conferido em A:Gama (antes do passo de expiração).
    const repA = byId.get(ids['A:Gama']);
    check('card de Ana: autor.nome = Ana Teste', repA && repA.autor && repA.autor.nome === 'Ana Teste', repA && repA.autor);
    check('card de Ana: autor.verificado = true', repA && repA.autor && repA.autor.verificado === true, repA && repA.autor);
    check('card de Ana: autor.confirmados = 5', repA && repA.autor && repA.autor.confirmados === 5, repA && repA.autor);
    const repB = byId.get(ids['B:Epsilon']);
    check('card de Bruno: verificado = false, confirmados = 4', repB && repB.autor && repB.autor.verificado === false && repB.autor.confirmados === 4, repB && repB.autor);
    const repC = byId.get(ids['C:Kapa']);
    check('card de Caio: verificado = false, confirmados = 0', repC && repC.autor && repC.autor.verificado === false && repC.autor.confirmados === 0, repC && repC.autor);
    check('reporte moderado (F) NÃO aparece na lista pública', !byId.has(ids['F:Moderacao']), [...byId.keys()]);

    // --- regressão: 429, 409, 401 ---
    console.log('== regressão 429 / 409 / 401 ==');
    // 429: v01 já votou (foi o 1º eleitor de A:Alfa); votar de novo em 30 min -> 429.
    // Alvo: C:Kapa, que está 'ativo' (A:Beta foi substituído e daria 410 antes do cooldown).
    const r429 = await api('POST', `/api/reports/${ids['C:Kapa']}/vote`, { localId: 'local-rank-v01', vote: 'y' });
    check('2º voto em 30 min -> 429 vote_cooldown', r429.status === 429 && r429.data.code === 'vote_cooldown', r429);
    // 409: Ana já reportou por último em Epsilon; reportar de novo lá -> 409.
    const r409 = await api('POST', '/api/reports', {
      localId: 'local-rank-a', name: 'Ana Teste',
      uf: 'SP', cidade: 'Pirassununga', bairro: 'Epsilon', tipo: 'Chuva',
      lat: PIR.lat, lng: PIR.lng,
    });
    check('2º reporte no mesmo bairro -> 409 report_bairro_locked', r409.status === 409 && r409.data.code === 'report_bairro_locked', r409);
    // 401: usuário Google sem token -> 401, nada gravado.
    const r401 = await api('POST', '/api/reports', {
      googleSub: '123456789', uf: 'SP', cidade: 'Pirassununga', bairro: 'Centro', tipo: 'Chuva',
      lat: PIR.lat, lng: PIR.lng,
    });
    check('Google sem token -> 401', r401.status === 401, r401);

    // --- regressão: validade 6h ---
    console.log('== regressão validade 6h ==');
    // Expira o reporte confirmado de Ana em Gama direto no banco de TESTE.
    const Database = require('better-sqlite3');
    const testDb = new Database(DB_PATH);
    testDb.prepare("UPDATE reports SET expires_at = datetime('now', '-1 hour') WHERE id = ?").run(ids['A:Gama']);
    testDb.close();
    const list2 = await api('GET', '/api/reports?uf=SP&cidade=Pirassununga');
    const byId2 = new Map((list2.data.reports || []).map((r) => [r.id, r]));
    check('reporte expirado some da lista pública', !byId2.has(ids['A:Gama']), [...byId2.keys()]);
    const expired = await api('GET', '/api/reports?uf=SP&cidade=Pirassununga&status=expirado');
    const expRow = (expired.data.reports || []).find((r) => r.id === ids['A:Gama']);
    check('reporte expirado aparece com ?status=expirado', Boolean(expRow && expRow.status === 'expirado'), expired.data);
    const voteExpired = await api('POST', `/api/reports/${ids['A:Gama']}/vote`, { localId: 'local-rank-v99', vote: 'y' });
    check('votar em expirado -> 410 report_expired', voteExpired.status === 410 && voteExpired.data.code === 'report_expired', voteExpired);
    // O ranking é HISTÓRICO: o reporte expirado continua contando.
    const rb2 = await api('GET', '/api/rankings/bairros?uf=SP&cidade=Pirassununga');
    const gama = (rb2.data.bairros || []).find((b) => b.bairro === 'Gama');
    check('ranking histórico: Gama continua com 1 confirmado após expirar', Boolean(gama && gama.confirmados === 1), rb2.data.bairros);
    const rc2 = await api('GET', '/api/rankings/colaboradores?uf=SP&cidade=Pirassununga');
    const ana = (rc2.data.colaboradores || []).find((c) => c.nome === 'Ana Teste');
    check('ranking histórico: Ana continua com 5 e com o selo após expirar', Boolean(ana && ana.confirmados === 5 && ana.verificado === true), rc2.data.colaboradores);

    // Moderação: o reporte de F continua no banco (só oculto da lista).
    const testDb2 = new Database(DB_PATH);
    const fRow = testDb2.prepare('SELECT status FROM reports WHERE id = ?').get(ids['F:Moderacao']);
    testDb2.close();
    check('reporte moderado continua no banco (status ativo)', Boolean(fRow && fRow.status === 'ativo'), fRow);
  } catch (err) {
    failures++;
    console.log('ERRO no teste:', err.message);
    console.log(serverLog.slice(-3000));
  } finally {
    stop();
  }

  console.log(`\n== resultado: ${checks - failures}/${checks} checks passaram ==`);
  if (failures > 0) {
    console.log('FALHOU — veja os FAIL acima.');
    process.exitCode = 1;
  } else {
    console.log('TUDO PASSOU.');
  }
}

main();
