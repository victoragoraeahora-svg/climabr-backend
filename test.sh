#!/usr/bin/env bash
# Testes do backend ClimaBR com curl.
# Uso: bash scripts/test.sh   (com o servidor rodando em http://localhost:3000)
#
# Identidade nos testes: usuários locais usam {"localId": "..."} (sem
# token). Usuário Google sem idToken válido deve receber 401 — testado no
# passo 8 (o token falso é rejeitado pelo Google/tokeninfo).
set -u
BASE="${API_BASE:-http://localhost:3000}"

echo "== 1. GET /api/health =="
curl -s "$BASE/api/health"; echo

echo "== 2. GET /api/bairros?uf=SP&cidade=Pirassununga =="
curl -s "$BASE/api/bairros?uf=SP&cidade=Pirassununga" | head -c 2000; echo

echo "== 3. GET /api/bairros?uf=SP&cidade=São Paulo =="
curl -s "$BASE/api/bairros?uf=SP&cidade=S%C3%A3o%20Paulo" | head -c 2000; echo

echo "== 4. POST /api/reports (Chuva em Pirassununga, usuario local) =="
REPORT_JSON=$(curl -s -X POST "$BASE/api/reports" -H 'Content-Type: application/json' -d '{
  "localId": "teste-usuario-1", "uf": "SP", "cidade": "Pirassununga",
  "bairro": "Centro", "tipo": "Chuva", "descricao": "Chuva forte no centro.",
  "lat": -21.996, "lng": -47.425
}')
echo "$REPORT_JSON"
REPORT_ID=$(echo "$REPORT_JSON" | python3 -c 'import json,sys; print(json.load(sys.stdin)["report"]["id"])' 2>/dev/null || echo "")
echo "REPORT_ID=$REPORT_ID"

echo "== 5. GET /api/reports?uf=SP&cidade=Pirassununga =="
curl -s "$BASE/api/reports?uf=SP&cidade=Pirassununga" | head -c 2000; echo

echo "== 6. POST /api/reports/$REPORT_ID/vote — 1º voto (Confirmo, outro usuario local) =="
curl -s -X POST "$BASE/api/reports/$REPORT_ID/vote" -H 'Content-Type: application/json' -d '{"localId": "teste-usuario-2", "vote": "y"}'; echo

echo "== 7. POST /api/reports/$REPORT_ID/vote — 2º voto do MESMO usuario em 30 min (deve ser 429 vote_cooldown) =="
curl -s -X POST "$BASE/api/reports/$REPORT_ID/vote" -H 'Content-Type: application/json' -d '{"localId": "teste-usuario-2", "vote": "n"}'; echo
echo "(esperado: HTTP 429 com retryAfterSeconds ~= 1800)"

echo "== 8. POST /api/auth/google com token inválido (deve dar erro e NÃO criar usuário) =="
curl -s -X POST "$BASE/api/auth/google" -H 'Content-Type: application/json' -d '{"idToken": "token-invalido-de-teste"}'; echo

echo "== 9. POST /api/reports com tipo inválido (deve dar erro 400) =="
curl -s -X POST "$BASE/api/reports" -H 'Content-Type: application/json' -d '{
  "localId": "teste-usuario-1", "uf": "SP", "cidade": "Pirassununga",
  "bairro": "Centro", "tipo": "Meteoro", "lat": -21.996, "lng": -47.425
}'; echo

echo "== 10. POST /api/reports com usuario Google SEM token (deve ser 401, nada gravado) =="
curl -s -X POST "$BASE/api/reports" -H 'Content-Type: application/json' -d '{
  "googleSub": "123456789", "uf": "SP", "cidade": "Pirassununga",
  "bairro": "Centro", "tipo": "Chuva", "lat": -21.996, "lng": -47.425
}'; echo

echo "== 11. POST /api/reports com coordenada de outra cidade (deve ser 422 location_mismatch) =="
curl -s -X POST "$BASE/api/reports" -H 'Content-Type: application/json' -d '{
  "localId": "teste-usuario-3", "uf": "SP", "cidade": "Pirassununga",
  "bairro": "Centro", "tipo": "Chuva", "lat": -23.5505, "lng": -46.6333
}'; echo

echo "== 12. POST /api/reports/$REPORT_ID/flag — denuncia (deve ser 200) =="
curl -s -X POST "$BASE/api/reports/$REPORT_ID/flag" -H 'Content-Type: application/json' -d '{"localId": "teste-usuario-2", "motivo": "teste"}'; echo

echo "== 13. POST /api/bairros/sugestao (com alfinete; deve ser 201 pendente) =="
curl -s -X POST "$BASE/api/bairros/sugestao" -H 'Content-Type: application/json' -d '{"localId": "teste-sug-1", "uf": "SP", "cidade": "Pirassununga", "nome": "Bairro Teste", "lat": -21.99, "lng": -47.42}'; echo

echo "== 14. GET /api/bairros/sugestoes (deve listar a pendente) =="
curl -s "$BASE/api/bairros/sugestoes" | head -c 1000; echo

echo "== 15. POST /api/bairros/sugestoes/1/aprovar (deve aprovar; bairro entra na lista) =="
curl -s -X POST "$BASE/api/bairros/sugestoes/1/aprovar"; echo
curl -s "$BASE/api/bairros?uf=SP&cidade=Pirassununga" | head -c 1000; echo

echo "== 16. GET /api/bairros/limite (bairro com poligono no OSM: Moema-SP) =="
curl -s "$BASE/api/bairros/limite?uf=SP&cidade=S%C3%A3o%20Paulo&bairro=Moema" | head -c 500; echo

echo "== 17. GET /api/bairros/limite (bairro sem poligono: Vila Esperança, Pirassununga — deve ser 404 limite_nao_encontrado) =="
curl -s "$BASE/api/bairros/limite?uf=SP&cidade=Pirassununga&bairro=Vila%20Esperan%C3%A7a"; echo

echo "== 18. GET /api/bairros?uf=SP&cidade=Borá (cidade pequena: deve ser só Centro, centroUnico true) =="
curl -s "$BASE/api/bairros?uf=SP&cidade=Bor%C3%A1"; echo

echo "== FIM =="
