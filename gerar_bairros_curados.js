#!/usr/bin/env node
// ---------------------------------------------------------------------------
// gerar_bairros_curados.js — gera/atualiza backend/bairros_curados.js
// a partir dos JSONs da auditoria nacional de bairros.
//
// Uso:
//   node scripts/gerar_bairros_curados.js [arquivo1.json ...]
//
// Sem argumentos, lê os dois arquivos padrão da auditoria de 09/12/2026:
//   /tmp/capitais_bairros.json  (capitais + 3 maiores cidades por estado)
//   /tmp/sp_bairros.json        (cidades do interior de SP)
//
// Para acrescentar novas cidades depois: produza um JSON novo no MESMO
// formato — {"cidades":[{"uf","cidade","fonte","bairros":[...]}],
// "duvidosos":[{"uf","cidade","nome","motivo"}], "fontes_consultadas":[...],
// "cidades_sem_fonte":[...]} — e rode:
//   node scripts/gerar_bairros_curados.js /tmp/novas_cidades.json
// (os arquivos padrão continuam sendo lidos; o novo é somado).
//
// O QUE O SCRIPT FAZ (tudo registrado no relatório):
//   1) Une entradas da mesma cidade vindas de arquivos diferentes
//      (ex.: São Paulo está nos dois JSONs) e deduplica.
//   2) Limpa cada nome: tira espaços extras; remove qualificadores entre
//      parênteses — "(Zona Leste)", "(Ilha de Maré)", "(Parelheiros)" —
//      e registra quantos foram removidos.
//   3) Exclui entradas que não são bairro:
//        - "Área Rural de <cidade>"
//        - "Distrito de <localidade>" (distrito rural do município;
//          "Distrito Industrial" e "Distrito Agroindustrial" SÃO nomes
//          consolidados e entram)
//        - "Gleba <letra>" (ex.: "Gleba A"), "Gleba - ..." e "Glebas ..."
//          (loteamento de terra, não bairro; "Gleba Fazenda Palhano" e
//          "Gleba do Pêssego" são nomes consolidados e entram)
//        - fragmentos que começam com preposição ("da Penha", "do Cabral")
//          — pedaços de nomes que a fonte cortou
//        - nomes com menos de 3 letras, salvo "JK" e "Sé" (nomes reais)
//        - "unnamed"/"sem nome"/"unknown" (mesmo filtro do servidor)
//      "Loteamento ...", "Conjunto ...", "Residencial ...", "Setor ...",
//      "Chácara ...", "Fazenda ..." e "Condomínio ..." entram quando
//      constam na base de CEP: são nomes consolidados de localidades e
//      a deduplicação do servidor resolve o prefixo genérico.
//   4) NUNCA inclui os duvidosos: todo nome listado em "duvidosos" do
//      JSON para aquela cidade é excluído da lista curada (fica só no
//      relatório, para o Victor decidir).
//   5) Aplica a MESMA regra de grafia canônica do servidor (server.js:
//      bairroBaseKey + canonicalBairroName): deduplica por nome-base
//      normalizado (minúsculas, sem acento, sem prefixo genérico
//      Jardim/Vila/Parque/Bairro/Loteamento) e escolhe o nome canônico
//      preferindo a variante com prefixo (Jardim > Vila > Parque >
//      Bairro > Loteamento), depois a mais acentuada e a mais longa.
//   6) Cidades com menos de 3 bairros após a limpeza NÃO ganham lista
//      curada (ficam como estão — a regra do Centro único do servidor
//      já devolve só ["Centro"] para elas).
//   7) As 3 cidades curadas à mão (Pirassununga, Santos, Ribeirão Preto)
//      são FIXAS (PINNED): nunca são reescritas a partir dos JSONs; o
//      script as copia do arquivo atual, byte a byte nos nomes.
//
// Saídas:
//   - backend/bairros_curados.js (regenerado; reexecutável/idempotente
//     para as mesmas entradas)
//   - backend/scripts/relatorio-expansao-bairros.json (contagens por
//     cidade, exclusões por motivo, duvidosos separados, cidades sem
//     lista curada)
//
// O script NÃO toca em server.js, db.js nem em nenhuma regra de voto,
// trava de reporte, token, moderação, push, validade ou Centro único.
// ---------------------------------------------------------------------------

const fs = require('fs');
const path = require('path');

const BACKEND_DIR = path.join(__dirname, '..');
const SAIDA_CURADOS = path.join(BACKEND_DIR, 'bairros_curados.js');
const SAIDA_RELATORIO = path.join(__dirname, 'relatorio-expansao-bairros.json');

const ARQUIVOS_PADRAO = [
  '/tmp/capitais_bairros.json',
  '/tmp/sp_bairros.json',
];

// Cidades curadas à mão: nunca reescritas a partir dos JSONs.
const PINNED = new Set(['SP|pirassununga', 'SP|santos', 'SP|ribeirao preto']);

// Notas de curadoria das cidades fixas (preservadas na geração).
const NOTAS_PINNED = {
  'SP|pirassununga':
    'Curadoria manual 09/12/2026 (CEP + Prefeitura). NÃO reescrever via JSON.',
  'SP|santos':
    'O OSM devolvia 58 nomes em 09/12/2026, mas a lista oficial\n(Wikipedia "Lista de bairros de Santos", com base no abairramento\nda Prefeitura: 60 bairros insulares + 15 continentais = 75) tem\nnomes que faltavam no OSM — sobretudo os morros (Morro Embaré,\nMorro Fontana, Morro Jabaquara...) e bairros continentais\n(Barnabé, Cabuçu, Guarapará). Só entram aqui os nomes ausentes\ndo OSM; os demais (Aparecida, Boqueirão, Centro, Vila Belmiro...)\njá vêm do OSM. Excluídos de propósito: "Porto ..." (zonas\nportuárias, não bairros) e "São Manoel" (já coberto por\n"Jardim São Manoel" via deduplicação).',
  'SP|ribeirao preto':
    'O OSM devolvia 128 nomes em 09/12/2026 contra 225\ndo CEP (codigo-postal.org). Só entram aqui os nomes ausentes do\nOSM confirmados por pelo menos 2 fontes (lista de 5G da TIM +\nranking SSP/crimebrasil, ou CEP/codigo-postal.org). Os demais\nnomes do CEP que só aparecem numa fonte ficam na lista de\ndecisão do Victor (ver relatório) — não foram inventados aqui.',
};

// --- Normalização / grafia canônica (espelho de server.js) -----------------
const BAIRRO_PREFIXOS_GENERICOS = ['jardim', 'vila', 'parque', 'bairro', 'loteamento'];
const BAIRRO_PREFIXO_PRIORIDADE = { jardim: 0, vila: 1, parque: 2, bairro: 3, loteamento: 4 };

function semAcento(s) {
  return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

function bairroBaseKey(name) {
  let n = semAcento(name).toLowerCase().trim().replace(/\s+/g, ' ');
  n = n.replace(/^(jardim|vila|parque|bairro|loteamento)\s+/, '');
  return n;
}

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

// --- Limpeza de um nome bruto ------------------------------------------------
// Retorna { nome } (nome limpo) ou { excluir: motivo }.
const NOMES_CURTOS_PERMITIDOS = new Set(['jk', 'se']);
const PREPOSICOES_FRAGMENTO = new Set(['da', 'de', 'do', 'das', 'dos']);

function limparNome(bruto, contadores) {
  let nome = String(bruto || '').trim().replace(/\s+/g, ' ');
  if (!nome) return { excluir: 'vazio' };

  // Qualificadores entre parênteses: "(Zona Leste)", "(Ilha de Maré)",
  // "(Parelheiros)", "(Barreiro)"... — removidos do nome, com registro.
  if (/\([^)]*\)/.test(nome)) {
    const antes = nome;
    nome = nome.replace(/\s*\([^)]*\)/g, '').trim().replace(/\s+/g, ' ');
    contadores.qualificadoresRemovidos += 1;
    if (contadores.exemplosQualificadores.length < 12) {
      contadores.exemplosQualificadores.push(`${antes} -> ${nome || '(vazio)'}`);
    }
    if (!nome) return { excluir: 'so_qualificador' };
  }

  const n = semAcento(nome).toLowerCase();
  if (n === 'unnamed' || n === 'sem nome' || n === 'unknown') {
    return { excluir: 'sem_nome' };
  }
  if (/^area rural de\b/.test(n)) return { excluir: 'area_rural' };
  if (/^distrito de\b/.test(n)) return { excluir: 'distrito_rural' };
  if (/^gleba\s+[a-z]$/.test(n) || /^gleba\s*-/.test(n) || /^glebas\b/.test(n)) {
    return { excluir: 'gleba_nao_bairro' };
  }
  const primeira = n.split(/\s+/)[0];
  if (PREPOSICOES_FRAGMENTO.has(primeira)) return { excluir: 'fragmento_preposicao' };
  if (nome.length < 3 && !NOMES_CURTOS_PERMITIDOS.has(n)) {
    return { excluir: 'curto_demais' };
  }
  return { nome };
}

// --- Carregamento ------------------------------------------------------------
function main() {
  const arquivos = process.argv.slice(2);
  const entradas = arquivos.length ? arquivos : ARQUIVOS_PADRAO;
  for (const arq of entradas) {
    if (!fs.existsSync(arq)) {
      console.error(`ERRO: arquivo de entrada não encontrado: ${arq}`);
      process.exit(1);
    }
  }

  // Lista atual (para preservar as cidades fixas).
  let curadosAtuais = {};
  if (fs.existsSync(SAIDA_CURADOS)) {
    delete require.cache[require.resolve(SAIDA_CURADOS)];
    curadosAtuais = require(SAIDA_CURADOS).BAIRROS_CURADOS || {};
  }

  const cidades = new Map(); // chave "UF|normalizado" -> { uf, cidade, fontes:Set, brutos:[], brutoTotal }
  const duvidososPorCidade = new Map(); // chave -> Map(normalizado -> {nome, motivo})
  const fontesConsultadas = new Set();
  const cidadesSemFonte = [];

  for (const arq of entradas) {
    const dados = JSON.parse(fs.readFileSync(arq, 'utf8'));
    for (const f of dados.fontes_consultadas || []) fontesConsultadas.add(f);
    for (const c of dados.cidades_sem_fonte || []) cidadesSemFonte.push(c);
    for (const d of dados.duvidosos || []) {
      const chave = `${String(d.uf).toUpperCase()}|${semAcento(d.cidade).toLowerCase().trim()}`;
      if (!duvidososPorCidade.has(chave)) duvidososPorCidade.set(chave, new Map());
      duvidososPorCidade.get(chave).set(semAcento(d.nome).toLowerCase().trim(), d.nome);
    }
    for (const c of dados.cidades || []) {
      const uf = String(c.uf).toUpperCase().trim();
      const chave = `${uf}|${semAcento(c.cidade).toLowerCase().trim()}`;
      if (!cidades.has(chave)) {
        cidades.set(chave, {
          uf,
          cidade: String(c.cidade).trim(),
          fontes: new Set(),
          brutos: [],
          brutoTotal: 0,
          entradas: 0,
        });
      }
      const reg = cidades.get(chave);
      reg.entradas += 1;
      reg.brutoTotal += (c.bairros || []).length;
      reg.brutos.push(...(c.bairros || []));
      if (c.fonte) reg.fontes.add(String(c.fonte).trim());
      // Grafia canônica da cidade: prefere a grafia da entrada com a lista maior.
      if ((c.bairros || []).length > (reg.maiorLista || 0)) {
        reg.maiorLista = (c.bairros || []).length;
        reg.cidade = String(c.cidade).trim();
      }
    }
  }

  // --- Processamento por cidade ---------------------------------------------
  const relatorio = {
    geradoEm: new Date().toISOString(),
    arquivosEntrada: entradas,
    fontesConsultadas: [...fontesConsultadas],
    cidadesSemFonte,
    cidades: [],
    cidadesSemListaCurada: [],
    cidadesPinnedPreservadas: [],
    totais: {
      cidadesEntrada: cidades.size,
      cidadesComListaCuradaNova: 0,
      bairrosBrutos: 0,
      bairrosCuradosNovos: 0,
      duvidososTotais: 0,
      duvidososExcluidosPresentesNaLista: 0,
      qualificadoresRemovidos: 0,
    },
  };

  const novas = {}; // uf -> cidade -> { fonte, bairros }

  for (const [chave, reg] of [...cidades.entries()].sort((a, b) =>
    a[1].uf.localeCompare(b[1].uf) || a[1].cidade.localeCompare(b[1].cidade, 'pt-BR'))) {
    if (PINNED.has(chave)) {
      relatorio.cidadesPinnedPreservadas.push(`${reg.uf}/${reg.cidade} (fixa, mantida como está)`);
      continue;
    }
    const contadores = {
      qualificadoresRemovidos: 0,
      exemplosQualificadores: [],
      excluidos: {},
      duvidososExcluidos: 0,
      duvidososExcluidosNomes: new Set(),
    };
    const duvidosos = duvidososPorCidade.get(chave) || new Map();
    const limpos = [];
    for (const bruto of reg.brutos) {
      const res = limparNome(bruto, contadores);
      if (res.excluir) {
        contadores.excluidos[res.excluir] = (contadores.excluidos[res.excluir] || 0) + 1;
        continue;
      }
      // Duvidoso: nunca entra na lista curada.
      const normLimpo = semAcento(res.nome).toLowerCase().trim();
      const normBruto = semAcento(bruto).toLowerCase().trim();
      if (duvidosos.has(normLimpo) || duvidosos.has(normBruto)) {
        contadores.duvidososExcluidos += 1;
        contadores.duvidososExcluidosNomes.add(duvidosos.get(normLimpo) || duvidosos.get(normBruto));
        continue;
      }
      limpos.push(res.nome);
    }
    const curados = dedupeBairros(limpos);
    relatorio.totais.bairrosBrutos += reg.brutoTotal;
    relatorio.totais.qualificadoresRemovidos += contadores.qualificadoresRemovidos;
    relatorio.totais.duvidososExcluidosPresentesNaLista += contadores.duvidososExcluidos;

    const item = {
      uf: reg.uf,
      cidade: reg.cidade,
      fonte: [...reg.fontes].join(' + '),
      bruto: reg.brutoTotal,
      brutoUnicos: new Set(reg.brutos.map((b) => semAcento(b).toLowerCase().trim().replace(/\s+/g, ' '))).size,
      aposLimpeza: curados.length,
      excluidos: contadores.excluidos,
      duvidososExcluidosOcorrencias: contadores.duvidososExcluidos,
      duvidososExcluidosNomes: [...contadores.duvidososExcluidosNomes].sort((a, b) => a.localeCompare(b, 'pt-BR')),
      qualificadoresRemovidos: contadores.qualificadoresRemovidos,
      exemplosQualificadores: contadores.exemplosQualificadores,
    };

    if (curados.length < 3) {
      item.semListaCurada = `menos de 3 bairros após limpeza (${curados.length}) — fica só com Centro único`;
      relatorio.cidadesSemListaCurada.push(`${reg.uf}/${reg.cidade} (${curados.length} após limpeza)`);
      relatorio.cidades.push(item);
      continue;
    }

    if (!novas[reg.uf]) novas[reg.uf] = {};
    novas[reg.uf][reg.cidade] = {
      fonte: `${[...reg.fontes].join(' + ')} (auditoria nacional de bairros, 09/12/2026).`,
      bairros: curados,
    };
    relatorio.totais.cidadesComListaCuradaNova += 1;
    relatorio.totais.bairrosCuradosNovos += curados.length;
    relatorio.cidades.push(item);
  }

  // Duvidosos totais (entradas brutas nos arquivos) e nomes únicos excluídos.
  let totalDuvidososBruto = 0;
  for (const arq of entradas) {
    const dados = JSON.parse(fs.readFileSync(arq, 'utf8'));
    totalDuvidososBruto += (dados.duvidosos || []).length;
  }
  relatorio.totais.duvidososTotais = totalDuvidososBruto;
  relatorio.totais.duvidososExcluidosNomesUnicos = relatorio.cidades.reduce(
    (a, c) => a + (c.duvidososExcluidosNomes || []).length, 0);

  // --- Monta o arquivo final: fixas primeiro, depois as novas ---------------
  const final = {};
  for (const uf of Object.keys(curadosAtuais).sort()) {
    for (const cidade of Object.keys(curadosAtuais[uf]).sort((a, b) => a.localeCompare(b, 'pt-BR'))) {
      const chave = `${uf}|${semAcento(cidade).toLowerCase().trim()}`;
      if (!PINNED.has(chave)) continue; // só as fixas vêm do arquivo atual
      if (!final[uf]) final[uf] = {};
      final[uf][cidade] = curadosAtuais[uf][cidade];
    }
  }
  for (const uf of Object.keys(novas).sort()) {
    if (!final[uf]) final[uf] = {};
    for (const cidade of Object.keys(novas[uf]).sort((a, b) => a.localeCompare(b, 'pt-BR'))) {
      final[uf][cidade] = novas[uf][cidade];
    }
  }

  // Cidades fixas preservadas (não estão nos JSONs — vêm do arquivo atual).
  relatorio.cidadesPinnedPreservadas = [];
  for (const uf of Object.keys(final)) {
    for (const cidade of Object.keys(final[uf])) {
      const chave = `${uf}|${semAcento(cidade).toLowerCase().trim()}`;
      if (PINNED.has(chave)) {
        relatorio.cidadesPinnedPreservadas.push(
          `${uf}/${cidade} (${final[uf][cidade].bairros.length} nomes, mantida como está)`);
      }
    }
  }

  // Verificações: 0 duplicatas normalizadas nas cidades NOVAS (as fixas
  // podem trazer variantes que o servidor deduplica em tempo de execução —
  // ex.: Pirassununga tem "Jardim São Jorge" e "Vila São Jorge"; só avisa).
  for (const uf of Object.keys(novas)) {
    for (const cidade of Object.keys(novas[uf])) {
      const nomes = novas[uf][cidade].bairros;
      const chaves = new Set(nomes.map(bairroBaseKey));
      if (chaves.size !== nomes.length) {
        console.error(`ERRO: duplicatas normalizadas em ${uf}/${cidade}: ${nomes.length} nomes, ${chaves.size} chaves`);
        process.exit(1);
      }
    }
  }
  for (const uf of Object.keys(final)) {
    for (const cidade of Object.keys(final[uf])) {
      const chave = `${uf}|${semAcento(cidade).toLowerCase().trim()}`;
      if (!PINNED.has(chave)) continue;
      const nomes = final[uf][cidade].bairros;
      const chaves = new Set(nomes.map(bairroBaseKey));
      if (chaves.size !== nomes.length) {
        console.warn(`AVISO: cidade fixa ${uf}/${cidade} tem ${nomes.length - chaves.size} variante(s) que o servidor deduplica em tempo de execução (ex.: Jardim/Vila São Jorge).`);
      }
    }
  }
  for (const uf of Object.keys(curadosAtuais)) {
    for (const cidade of Object.keys(curadosAtuais[uf])) {
      const chave = `${uf}|${semAcento(cidade).toLowerCase().trim()}`;
      if (!PINNED.has(chave)) continue;
      const antes = JSON.stringify(curadosAtuais[uf][cidade].bairros);
      const depois = JSON.stringify(final[uf][cidade].bairros);
      if (antes !== depois) {
        console.error(`ERRO: cidade fixa alterada: ${uf}/${cidade}`);
        process.exit(1);
      }
    }
  }

  const dataGeracao = new Date().toISOString().slice(0, 10);
  const linhas = [];
  linhas.push('// ---------------------------------------------------------------------------');
  linhas.push('// Listas curadas de bairros por cidade');
  linhas.push('// ---------------------------------------------------------------------------');
  linhas.push('// GERADO por scripts/gerar_bairros_curados.js em ' + dataGeracao + ' — não');
  linhas.push('// edite este arquivo à mão. Para acrescentar cidades, produza um JSON no');
  linhas.push('// formato da auditoria e rode o script (ver o cabeçalho dele e o README).');
  linhas.push('//');
  linhas.push('// Por que existe este arquivo: o OpenStreetMap (fonte automática do');
  linhas.push('// GET /api/bairros) é incompleto em cidades pequenas — em Pirassununga, por');
  linhas.push('// exemplo, o OSM devolve só 7 bairros, enquanto a base de CEP dos Correios');
  linhas.push('// lista ~98 e a Prefeitura confirma dezenas deles. A lista curada completa');
  linhas.push('// o OSM: os nomes daqui são somados aos do OSM (e aos aprovados via');
  linhas.push('// sugestão) e passam pela mesma deduplicação de sempre.');
  linhas.push('//');
  linhas.push('// REGRAS para entrar nesta lista (nunca inventar bairros):');
  linhas.push('//   - confirmado pela base de CEP dos Correios (via Busca Postal /');
  linhas.push('//     ceps.io / codigo-postal.org / buscaceps.com.br / ruacep.com.br), OU');
  linhas.push('//   - confirmado por fonte oficial (site da Prefeitura, decreto municipal,');
  linhas.push('//     cronograma oficial de coleta de lixo, lista oficial de bairros), OU');
  linhas.push('//   - confirmado por pelo menos 2 fontes independentes.');
  linhas.push('// Nomes que aparecem numa só fonte, grafias variantes e nomes de municípios');
  linhas.push('// vizinhos vão para a lista de duvidosos no relatório da auditoria, NÃO');
  linhas.push('// para cá, até o Victor decidir.');
  linhas.push('//');
  linhas.push('// COMO ACRESCENTAR UMA CIDADE: ver scripts/gerar_bairros_curados.js e');
  linhas.push('// backend/README.md ("Como acrescentar uma cidade"). Resumo: 1) produza o');
  linhas.push('// JSON da cidade no formato da auditoria; 2) rode o script; 3) reinicie o');
  linhas.push('// backend: os nomes são inseridos na tabela bairros_aprovados na');
  linhas.push('// inicialização (idempotente, sem duplicar). Ou use o endpoint');
  linhas.push('// POST /api/bairros/curados { uf, cidade, nome } para incluir um bairro');
  linhas.push('// avulso sem reiniciar (mesma tabela).');
  linhas.push('// Para cidades SEM entrada aqui, nada muda: a lista continua vindo só do');
  linhas.push('// OSM + aprovados via sugestão.');
  linhas.push('//');
  linhas.push('// Formato: BAIRROS_CURADOS[UF][cidade] = { fonte, bairros: [...] }');
  linhas.push('//   - \'fonte\': texto curto com as fontes consultadas.');
  linhas.push('//   - \'bairros\': nomes no formato usado no dia a dia ("Vila Esperança",');
  linhas.push('//     "Jardim América"). A deduplicação do servidor resolve variantes de');
  linhas.push('//     prefixo (Jardim/Vila/Parque/Bairro/Loteamento).');
  linhas.push('// ---------------------------------------------------------------------------');
  linhas.push('');
  linhas.push('const BAIRROS_CURADOS = {');

  const ufs = Object.keys(final).sort();
  ufs.forEach((uf, iUf) => {
    linhas.push(`  ${uf}: {`);
    const cidadesUf = Object.keys(final[uf]).sort((a, b) => a.localeCompare(b, 'pt-BR'));
    cidadesUf.forEach((cidade, iCid) => {
      const chave = `${uf}|${semAcento(cidade).toLowerCase().trim()}`;
      const nota = NOTAS_PINNED[chave];
      if (nota) {
        for (const linhaNota of nota.split('\n')) linhas.push(`    // ${linhaNota}`);
      }
      const entrada = final[uf][cidade];
      const nomeChave = JSON.stringify(cidade);
      linhas.push(`    ${nomeChave}: {`);
      linhas.push(`      fonte:`);
      linhas.push(`        ${JSON.stringify(entrada.fonte)},`);
      linhas.push('      bairros: [');
      for (const b of entrada.bairros) {
        linhas.push(`        ${JSON.stringify(b)},`);
      }
      linhas.push('      ],');
      linhas.push(`    }${iCid < cidadesUf.length - 1 ? ',' : ''}`);
    });
    linhas.push(`  }${iUf < ufs.length - 1 ? ',' : ''}`);
  });
  linhas.push('};');
  linhas.push('');
  linhas.push('function getBairrosCurados(uf, cidade) {');
  linhas.push('  if (!uf || !cidade) return [];');
  linhas.push('  const porUf = BAIRROS_CURADOS[String(uf).toUpperCase()];');
  linhas.push('  if (!porUf) return [];');
  linhas.push('  const chave = Object.keys(porUf).find(');
  linhas.push('    (c) => c.toLowerCase() === String(cidade).trim().toLowerCase()');
  linhas.push('  );');
  linhas.push('  if (!chave) return [];');
  linhas.push('  return porUf[chave].bairros || [];');
  linhas.push('}');
  linhas.push('');
  linhas.push('function contarCidadesCuradas() {');
  linhas.push('  let total = 0;');
  linhas.push('  for (const uf of Object.keys(BAIRROS_CURADOS)) {');
  linhas.push('    total += Object.keys(BAIRROS_CURADOS[uf]).length;');
  linhas.push('  }');
  linhas.push('  return total;');
  linhas.push('}');
  linhas.push('');
  linhas.push('module.exports = { BAIRROS_CURADOS, getBairrosCurados, contarCidadesCuradas };');
  linhas.push('');

  fs.writeFileSync(SAIDA_CURADOS, linhas.join('\n'));
  fs.writeFileSync(SAIDA_RELATORIO, JSON.stringify(relatorio, null, 2) + '\n');

  const totalCidades = Object.values(final).reduce((a, uf) => a + Object.keys(uf).length, 0);
  console.log(`OK: ${SAIDA_CURADOS}`);
  console.log(`  cidades com lista curada: ${totalCidades} (${relatorio.totais.cidadesComListaCuradaNova} novas + ${relatorio.cidadesPinnedPreservadas.length} fixas preservadas)`);
  console.log(`  bairros curados novos: ${relatorio.totais.bairrosCuradosNovos} (brutos nas entradas novas: ${relatorio.totais.bairrosBrutos})`);
  console.log(`  duvidosos: ${relatorio.totais.duvidososTotais} no total; ${relatorio.totais.duvidososExcluidosNomesUnicos} nomes únicos excluídos da lista curada (${relatorio.totais.duvidososExcluidosPresentesNaLista} ocorrências na lista bruta)`);
  console.log(`  qualificadores "(...)" removidos: ${relatorio.totais.qualificadoresRemovidos}`);
  console.log(`  cidades sem lista curada (<3 bairros): ${relatorio.cidadesSemListaCurada.join(', ') || 'nenhuma'}`);
  console.log(`  relatório: ${SAIDA_RELATORIO}`);
}

main();
