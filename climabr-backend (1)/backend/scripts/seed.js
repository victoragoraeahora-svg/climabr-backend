/**
 * Seed do ClimaBR — popula 1-2 reportes de exemplo via API.
 * Uso: npm run seed   (com o servidor rodando em http://localhost:3000)
 * Coordenadas reais das cidades; a validação de localização do servidor
 * confirma que elas estão dentro da caixa de cada cidade.
 */
const BASE = process.env.API_BASE || 'http://localhost:3000';

const examples = [
  {
    googleSub: 'seed-usuario-1',
    uf: 'SP',
    cidade: 'Pirassununga',
    bairro: 'Centro',
    tipo: 'Chuva',
    descricao: 'Chuva forte no centro, ruas alagando.',
    lat: -21.996,
    lng: -47.425,
  },
  {
    googleSub: 'seed-usuario-2',
    uf: 'SP',
    cidade: 'São Paulo',
    bairro: 'Sé',
    tipo: 'Sol',
    descricao: 'Céu limpo e sol forte no centro.',
    lat: -23.5505,
    lng: -46.6333,
  },
];

async function main() {
  for (const report of examples) {
    const res = await fetch(`${BASE}/api/reports`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(report),
    });
    const data = await res.json();
    if (!res.ok) {
      console.error(`Falha ao criar reporte (${report.cidade}):`, data);
      process.exitCode = 1;
      continue;
    }
    console.log(`Reporte criado #${data.report.id}: ${data.report.tipo} em ${data.report.cidade}/${data.report.uf} (validated=${data.report.validated})`);
  }
}

main().catch((err) => {
  console.error('Seed falhou:', err.message);
  process.exit(1);
});
