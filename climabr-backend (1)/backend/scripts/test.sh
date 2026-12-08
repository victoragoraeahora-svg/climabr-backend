#!/usr/bin/env bash
# Testes do backend ClimaBR com curl.
# Uso: bash scripts/test.sh   (com o servidor rodando em http://localhost:3000)
set -u
BASE="${API_BASE:-http://localhost:3000}"

echo "== 1. GET /api/health =="
curl -s "$BASE/api/health"; echo

echo "== 2. GET /api/bairros?uf=SP&cidade=Pirassununga =="
curl -s "$BASE/api/bairros?uf=SP&cidade=Pirassununga" | head -c 2000; echo

echo "== 3. GET /api/bairros?uf=SP&cidade=São Paulo =="
curl -s "$BASE/api/bairros?uf=SP&cidade=S%C3%A3o%20Paulo" | head -c 2000; echo

echo "== 4. POST /api/reports (Chuva em Pirassununga) =="
REPORT_ID=$(curl -s -X POST "$BASE/api/reports" -H 'Content-Type: application/json' -d '{
  "googleSub": "teste-usuario-1", "uf": "SP", "cidade": "Pirassununga",
  "bairro": "Centro", "tipo": "Chuva", "descricao": "Chuva forte no centro.",
  "lat": -21.996, "lng": -47.425
}' | tee /tmp/climabr_report.json | python3 -c 'import json,sys; print(json.load(sys.stdin)["report"]["id"])' 2>/dev/null || echo "")
cat /tmp/climabr_report.json; echo
echo "REPORT_ID=$REPORT_ID"

echo "== 5. GET /api/reports?uf=SP&cidade=Pirassununga =="
curl -s "$BASE/api/reports?uf=SP&cidade=Pirassununga" | head -c 2000; echo

echo "== 6. POST /api/reports/$REPORT_ID/vote — 1º voto (Confirmo) =="
curl -s -X POST "$BASE/api/reports/$REPORT_ID/vote" -H 'Content-Type: application/json' -d '{"googleSub": "teste-usuario-1", "vote": "y"}'; echo

echo "== 7. POST /api/reports/$REPORT_ID/vote — 2º voto do MESMO usuário (Fake News; deve ATUALIZAR, não duplicar) =="
curl -s -X POST "$BASE/api/reports/$REPORT_ID/vote" -H 'Content-Type: application/json' -d '{"googleSub": "teste-usuario-1", "vote": "n"}'; echo
echo "(esperado: total=1, confirmo=0, fake=1 — prova de que não duplicou)"

echo "== 8. POST /api/auth/google com token inválido (deve dar erro e NÃO criar usuário) =="
curl -s -X POST "$BASE/api/auth/google" -H 'Content-Type: application/json' -d '{"idToken": "token-invalido-de-teste"}'; echo

echo "== 9. POST /api/reports com tipo inválido (deve dar erro 400) =="
curl -s -X POST "$BASE/api/reports" -H 'Content-Type: application/json' -d '{
  "googleSub": "teste-usuario-1", "uf": "SP", "cidade": "Pirassununga",
  "bairro": "Centro", "tipo": "Neve", "lat": -21.996, "lng": -47.425
}'; echo

echo "== FIM =="
