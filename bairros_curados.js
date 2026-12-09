// ---------------------------------------------------------------------------
// Listas curadas de bairros por cidade (09/12/2026)
// ---------------------------------------------------------------------------
// Por que existe este arquivo: o OpenStreetMap (fonte automática do
// GET /api/bairros) é incompleto em cidades pequenas — em Pirassununga, por
// exemplo, o OSM devolve só 7 bairros, enquanto a base de CEP dos Correios
// lista ~98 e a Prefeitura confirma dezenas deles. A lista curada completa
// o OSM: os nomes daqui são somados aos do OSM (e aos aprovados via
// sugestão) e passam pela mesma deduplicação de sempre.
//
// REGRAS para entrar nesta lista (nunca inventar bairros):
//   - confirmado pela base de CEP dos Correios (via Busca Postal /
//     ceps.io / codigo-postal.org), OU
//   - confirmado por fonte oficial (site da Prefeitura, decreto municipal,
//     cronograma oficial de coleta de lixo), OU
//   - confirmado por pelo menos 2 fontes independentes.
// Nomes que aparecem numa só fonte, grafias variantes e nomes de municípios
// vizinhos vão para a lista de duvidosos no relatório da auditoria, NÃO
// para cá, até o Victor decidir.
//
// COMO ACRESCENTAR UMA CIDADE:
//   1) Acrescente a entrada abaixo (UF -> cidade -> { fonte, bairros }).
//   2) Reinicie o backend: os nomes são inseridos na tabela
//      bairros_aprovados na inicialização (idempotente, sem duplicar).
//   3) Ou use o endpoint POST /api/bairros/curados { uf, cidade, nome }
//      para incluir um bairro avulso sem reiniciar (mesma tabela).
// Para cidades SEM entrada aqui, nada muda: a lista continua vindo só do
// OSM + aprovados via sugestão. Cidades grandes com OSM bom (ex.: São
// Paulo, ~623 bairros no OSM) NÃO precisam de lista curada.
//
// Formato: BAIRROS_CURADOS[UF][cidade] = { fonte, bairros: [...] }
//   - 'fonte': texto curto com as fontes consultadas.
//   - 'bairros': nomes no formato usado no dia a dia ("Vila Esperança",
//     "Jardim América"). A deduplicação do servidor resolve variantes de
//     prefixo (Jardim/Vila/Parque/Bairro/Loteamento).
// ---------------------------------------------------------------------------

const BAIRROS_CURADOS = {
  SP: {
    Pirassununga: {
      fonte:
        'Correios (Busca Postal, 98 áreas; ceps.io; codigo-postal.org) + Prefeitura de Pirassununga (cronograma oficial de coleta de lixo e Decreto 8.430/2023). Auditado em 09/12/2026.',
      bairros: [
        'Bairro da Cantareira',
        'Bairro da Raia',
        'Bairro do Rosário',
        'Cachoeira de Emas',
        'Centro',
        'Cidade Jardim',
        'Condomínio Quinta das Flores',
        'Condomínio Ursa Maior',
        'Distrito Industrial',
        'Jardim Aeroporto',
        'Jardim Ament',
        'Jardim América',
        'Jardim Anversa',
        'Jardim Bandeirantes',
        'Jardim Bela Vista',
        'Jardim Brasília',
        'Jardim Cachoeira',
        'Jardim Carlos Gomes',
        'Jardim Cidade Nova',
        'Jardim das Laranjeiras',
        'Jardim do Lago',
        'Jardim dos Ipês',
        'Jardim Eldorado',
        'Jardim Elite',
        'Jardim Europa',
        'Jardim Ferrarezzi',
        'Jardim Ferrari II',
        'Jardim Florença',
        'Jardim Godoy',
        'Jardim Itália',
        'Jardim Kamel',
        'Jardim Kanebo',
        'Jardim Lauro Pozzi',
        'Jardim Leonor Cristina',
        'Jardim Limoeiro',
        'Jardim Luiz de Castro Santos',
        'Jardim Maitê',
        'Jardim Margarida',
        'Jardim Marília',
        'Jardim Milenium',
        'Jardim Millenium 1',
        'Jardim Millenium 2',
        'Jardim Morumbi',
        'Jardim Nossa Senhora Aparecida',
        'Jardim Olímpio Felício',
        'Jardim Pavesi',
        'Jardim Petrópolis',
        'Jardim Planalto',
        'Jardim Primavera',
        'Jardim Redentor',
        'Jardim Residence Rio Verde',
        'Jardim Residencial Ferrari',
        'Jardim Residencial San Martinho',
        'Jardim Roma',
        'Jardim Rosim',
        'Jardim Saidel',
        'Jardim Santa Clara',
        'Jardim Santa Rita',
        'Jardim Santos Dumont',
        'Jardim São Fernando',
        'Jardim São João',
        'Jardim São Jorge',
        'Jardim São Lucas',
        'Jardim São Valentim',
        'Jardim Terras de San José',
        'Jardim Treviso',
        'Jardim Velloso',
        'Jardim Veneza',
        'Jardim Veneza II',
        'Jardim Verona',
        'Jardim Verona II',
        'Parque Clayton Malaman',
        'Parque dos Eucaliptos',
        'Parque Terras de Santa Maria',
        'Portal de São José',
        'Residencial do Bosque',
        'Residencial do Lago',
        'Residencial Flamboyant',
        'Residencial Ilha do Sol',
        'Residencial Suzana',
        'Residencial Vila Romana',
        'Residencial Vila Suíça',
        'Santa Cruzinha',
        'Vertentes do Mamonal',
        'Vila Becker',
        'Vila Belmiro',
        'Vila Brasil',
        'Vila Braz',
        'Vila Constituição',
        'Vila dos Cabos e Taifeiros',
        'Vila dos Oficiais',
        'Vila dos Sargentos e Sub Oficiais',
        'Vila Esperança',
        'Vila Guilhermina',
        'Vila Guimarães',
        'Vila Industrial',
        'Vila Malaquias',
        'Vila Maria',
        'Vila Militar',
        'Vila Nova',
        'Vila Paulista',
        'Vila Pinheiro',
        'Vila Real',
        'Vila Redenção',
        'Vila Santa Fé',
        'Vila Santa Terezinha',
        'Vila São Guido',
        'Vila São Jorge',
        'Vila São Judas Tadeu',
        'Vila São Pedro',
        'Vila Steola',
        'Vila Urupês',
      ],
    },
    // Santos: o OSM devolvia 58 nomes em 09/12/2026, mas a lista oficial
    // (Wikipedia "Lista de bairros de Santos", com base no abairramento
    // da Prefeitura: 60 bairros insulares + 15 continentais = 75) tem
    // nomes que faltavam no OSM — sobretudo os morros (Morro Embaré,
    // Morro Fontana, Morro Jabaquara...) e bairros continentais
    // (Barnabé, Cabuçu, Guarapará). Só entram aqui os nomes ausentes
    // do OSM; os demais (Aparecida, Boqueirão, Centro, Vila Belmiro...)
    // já vêm do OSM. Excluídos de propósito: "Porto ..." (zonas
    // portuárias, não bairros) e "São Manoel" (já coberto por
    // "Jardim São Manoel" via deduplicação).
    Santos: {
      fonte:
        'Wikipedia "Lista de bairros de Santos" — abairramento oficial da Prefeitura (09/12/2026).',
      bairros: [
        'Barnabé',
        'Cabuçu',
        'Guarapará',
        'Monte Serrat',
        'Morro Caneleira',
        'Morro Chico de Paula',
        'Morro Embaré',
        'Morro Fontana',
        'Morro Jabaquara',
        'Morro Marapé',
        'Morro Pacheco',
        'Morro Saboó',
        'Morro Santa Maria',
        'Outeirinho',
        'Vila Haddad',
        'Vila Rica',
      ],
    },
    // Ribeirão Preto: o OSM devolvia 128 nomes em 09/12/2026 contra 225
    // do CEP (codigo-postal.org). Só entram aqui os nomes ausentes do
    // OSM confirmados por pelo menos 2 fontes (lista de 5G da TIM +
    // ranking SSP/crimebrasil, ou CEP/codigo-postal.org). Os demais
    // nomes do CEP que só aparecem numa fonte ficam na lista de
    // decisão do Victor (ver relatório) — não foram inventados aqui.
    'Ribeirão Preto': {
      fonte:
        'codigo-postal.org (CEP, 225 bairros) + lista 5G TIM + ranking SSP/crimebrasil (09/12/2026).',
      bairros: [
        'Alto do Ipiranga',
        'Campos Elíseos',
        'Iguatemi',
        'Jardim Anhanguera',
        'Jardim Castelo Branco',
        'Jardim Jandaia',
        'Jardim José Sampaio Júnior',
        'Jardim Macedo',
        'Jardim Palma Travassos',
        'Jardim Paulistano',
        'Jardim Piratininga',
        'Jardim São Luiz',
        'Nova Ribeirânia',
        'Parque Industrial Avelino Alves Palma',
        'Vila Albertina',
      ],
    },
  },
};

function getBairrosCurados(uf, cidade) {
  if (!uf || !cidade) return [];
  const porUf = BAIRROS_CURADOS[String(uf).toUpperCase()];
  if (!porUf) return [];
  const chave = Object.keys(porUf).find(
    (c) => c.toLowerCase() === String(cidade).trim().toLowerCase()
  );
  if (!chave) return [];
  return porUf[chave].bairros || [];
}

function contarCidadesCuradas() {
  let total = 0;
  for (const uf of Object.keys(BAIRROS_CURADOS)) {
    total += Object.keys(BAIRROS_CURADOS[uf]).length;
  }
  return total;
}

module.exports = { BAIRROS_CURADOS, getBairrosCurados, contarCidadesCuradas };
