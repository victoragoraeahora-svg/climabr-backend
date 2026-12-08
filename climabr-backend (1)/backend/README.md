# ClimaBR — Backend

API do app ClimaBR: reportes hiperlocais de clima (sol, chuva, temporal, granizo, ventania, tremor, deslizamento), votação Confirmo/Fake News, login com Google validado no servidor e lista de bairros reais via OpenStreetMap/Overpass (com cache local).

**Stack:** Node.js + Express + SQLite (better-sqlite3) — stack simples, gratuita, sem servidor externo e fácil de rodar localmente ou publicar.

## Como rodar localmente

```bash
cd backend
npm install
cp .env.example .env
# Edite o .env e preencha GOOGLE_OAUTH_CLIENT_ID (o mesmo Client ID do login do PWA)
npm start
# Servidor em http://localhost:3000
```

Para popular 1–2 reportes de exemplo (com o servidor rodando):

```bash
npm run seed
```

Para rodar os testes com curl (com o servidor rodando):

```bash
npm test
```

## Atualização 08/12 — bairros sem duplicatas

O endpoint `GET /api/bairros` deduplica os nomes pelo nome-base normalizado (minúsculas, sem acento, sem prefixo genérico Jardim/Vila/Parque/Bairro/Loteamento) e mantém um nome canônico por grupo, preferindo a variante com prefixo (ex.: "Jardim Jabaquara" em vez de "Jabaquara" solto). A deduplicação é aplicada também ao cache antigo, então o Render corrige a lista sem migração de banco — basta atualizar o repositório e o Render redeployar. São Paulo: 656 → 623 nomes; Pirassununga: 7 nomes (sem duplicatas).

## Publicar no Render (passo a passo)

O backend já está preparado para o Render: o `server.js` escuta em `0.0.0.0` na porta que o Render injeta (`process.env.PORT`), o arquivo `render.yaml` nesta pasta descreve o serviço (Blueprint) e o `/api/health` serve de health check. Nada foi publicado — falta a conta e o repositório do Victor (veja "O que o Victor precisa ter" abaixo).

### O que o Victor precisa ter

1. **Conta no GitHub** (grátis) — para hospedar o código do backend.
2. **Conta no Render** (grátis) — para rodar o serviço.
3. **O Client ID do Google OAuth** — o mesmo já configurado no login do PWA. O segredo do Google **não** é necessário aqui.

### Passo 1 — Subir o backend para o GitHub

```bash
cd backend
git init
git add server.js package.json package-lock.json render.yaml README.md .env.example .gitignore scripts/
git commit -m "ClimaBR backend — pronto para o Render"
# Crie um repositório vazio no GitHub (ex.: climabr-backend) e:
git remote add origin https://github.com/SEU-USUARIO/climabr-backend.git
git branch -M main
git push -u origin main
```

**Importante:** o `render.yaml` precisa ficar na **raiz** do repositório. Se o repositório for o projeto inteiro (pasta `climabr/`), copie o `render.yaml` para a raiz do repositório e adicione `rootDir: backend` no serviço do YAML. Nunca suba o `.env` nem o `climabr.db` — ambos já estão no `.gitignore`.

### Passo 2 — Criar o serviço no Render (via Blueprint)

1. Em [dashboard.render.com](https://dashboard.render.com), clique em **New > Blueprint**.
2. Conecte sua conta do GitHub e selecione o repositório `climabr-backend`.
3. O Render lê o `render.yaml` e mostra o serviço `climabr-backend` (Web Service, plano **free**, build `npm install`, start `npm start`, health check `/api/health`). Clique em **Apply**.
4. Na tela de variáveis de ambiente, preencha:
   - `GOOGLE_OAUTH_CLIENT_ID` — o mesmo Client ID do login do PWA (sem ele, `POST /api/auth/google` retorna erro de configuração).
   - `GOOGLE_MAPS_API_KEY` — a chave do Google Maps (o backend não a usa hoje; fica registrada para o deploy).
   - `DB_PATH` e `BAIRROS_CACHE_DIAS` já vêm preenchidos pelo `render.yaml`.
   - **Não** crie uma variável `PORT` — o Render define a porta sozinho.
5. Aguarde o primeiro deploy terminar. O log deve mostrar `ClimaBR backend rodando em http://0.0.0.0:<porta>` e o health check deve ficar verde.

> Alternativa sem Blueprint: **New > Web Service** > selecione o repositório > Runtime **Node** > Build Command `npm install` > Start Command `npm start` > Health Check Path `/api/health` > configure as mesmas variáveis de ambiente.

### Passo 3 — Copiar a URL pública e ligar o PWA

1. No painel do serviço no Render, copie a URL pública — algo como `https://climabr-backend.onrender.com`.
2. Teste no navegador ou com curl: `https://climabr-backend.onrender.com/api/health` deve responder `{"status":"ok", ...}`.
3. No arquivo `~/workspace/climabr/pwa/index.html`, preencha:
   ```js
   API_BASE_URL: 'https://climabr-backend.onrender.com'
   ```
   **Sem barra no final.** Com `API_BASE_URL` vazio, o app continua 100% local (localStorage) como antes.
4. **Service worker:** o cache já está em `climabr-v4` e ignora `/api/` (não cacheia respostas da API), então não é preciso mudar nada — basta recarregar o PWA instalado para ele buscar a nova versão. Se o PWA instalado não atualizar, remova-o da tela inicial e instale de novo.
5. Teste no app: navegue Brasil → SP → Pirassununga e confira se a lista de bairros vem do backend (7 bairros reais do OSM); crie um reporte e vote nele — agora ele fica salvo no servidor e aparece para outros usuários.

### Passo 4 — Liberar o login do Google para a nova origem

O login do Google só funciona a partir de origens cadastradas no Google Cloud Console. Depois de publicar, adicione a origem do **PWA** (não a do backend) em APIs e serviços → Credenciais → seu Client ID → Origens JavaScript autorizadas. Para testar localmente, `http://localhost:8901` já basta; para o app publicado, cadastre o domínio/URL onde o PWA está hospedado.

### Limitações honestas do plano gratuito do Render

- **O serviço "dorme" após ~15 minutos sem tráfego** (spin-down). A primeira requisição depois disso pode demorar 30–60 segundos até o serviço acordar. O PWA tem timeout de 60 s na consulta de bairros e fallback local, então o app não quebra — só demora na primeira carga. Para não dormir, é preciso um plano pago.
- **O SQLite é efêmero no plano free.** Não há disco persistente gratuito: a cada deploy, restart ou migração do serviço, o `climabr.db` é recriado e **reportes, votos e usuários salvos são perdidos** (o cache de bairros se reconstrói sozinho na próxima consulta). Para persistência de verdade, migre para um plano pago com disco (veja o bloco `disk:` comentado no `render.yaml`) ou para um banco gerenciado (ex.: PostgreSQL gratuito do próprio Render, com adaptação do código).
- **750 horas/mês gratuitas** por conta (suficiente para 1 serviço sempre ligado, mas o spin-down continua valendo).
- **Build com `better-sqlite3`:** é um módulo nativo e o `npm install` no Render compila o binário — o primeiro deploy pode levar alguns minutos. Se a compilação falhar, o log do deploy mostra o erro.

## Outras opções de publicação

- **Railway** — `railway init` + `railway up`, configure as mesmas variáveis de ambiente no painel. Adicione um volume para persistir o `climabr.db`.
- **Fly.io** — `fly launch`, `fly secrets set GOOGLE_OAUTH_CLIENT_ID=...`, `fly deploy`. Use um volume (`fly volumes create`) para o banco SQLite.

Em todos os casos, **nunca** suba o arquivo `.env` nem o `.db` — eles estão no `.gitignore`. Configure os segredos apenas nas variáveis de ambiente do provedor.

## Endpoints

| Método | Rota | Descrição |
| ------ | ---- | --------- |
| GET | `/api/health` | Saúde do servidor (`{ status: "ok" }`) |
| POST | `/api/auth/google` | Valida o `idToken` do Google **no servidor** (google-auth-library, com fallback para `tokeninfo`) e cria/atualiza o usuário. Body: `{ "idToken": "..." }` |
| GET | `/api/reports?uf=XX&cidade=...&bairro=...` | Lista reportes, mais recentes primeiro, com filtros opcionais |
| POST | `/api/reports` | Cria um reporte. Body: `{ userId ou googleSub, uf, cidade, bairro, tipo, descricao?, lat, lng }` |
| POST | `/api/reports/:id/vote` | Vota Confirmo (`"y"`) ou Fake News (`"n"`). Um voto por usuário por reporte — votar de novo atualiza o voto. **Regra de 30 min:** depois de votar em qualquer reporte, o usuário não pode votar em nenhum outro por 30 minutos; dentro da janela o servidor responde **429** com `{ code: "vote_cooldown", retryAfterSeconds, retryAfterMinutes, nextVoteAt }`. Body: `{ userId ou googleSub, vote: "y" \| "n" }` |
| GET | `/api/bairros?uf=XX&cidade=...` | Bairros reais da cidade via OpenStreetMap/Overpass, com cache no SQLite. Resposta: `{ cidade, uf, fonte, bairros, cache }` |

### Tipos de reporte permitidos

`Sol`, `Chuva`, `Temporal`, `Granizo`, `Ventania`, `Tremor`, `Deslizamento`

### Regras de validação

- **Reporte:** tipo precisa estar na lista; `uf`, `cidade` e `bairro` são obrigatórios; `lat`/`lng` precisam estar dentro de uma caixa razoável ao redor da cidade (geocodificação via Nominatim). Se não der para geocodificar, o reporte é aceito mas marcado como `validated: false`. A localização nunca é inventada.
- **Voto:** um voto por usuário por reporte; votar novamente atualiza o voto em vez de duplicar. **1 voto a cada 30 minutos no app todo:** o último voto do usuário em qualquer reporte bloqueia um novo voto por 30 min (HTTP 429 com `retryAfterSeconds`, `retryAfterMinutes` e `nextVoteAt`). A resposta de sucesso traz `confirmo`, `fake`, `total` e `pctConfirmado`.
- **Bairros:** vêm da Overpass API (OpenStreetMap), filtrados para dentro do limite administrativo da cidade, sem duplicados e sem nomes genéricos (`Unnamed`, nomes com menos de 3 caracteres). Se a fonte externa falhar, o cache é retornado; sem cache, a resposta é lista vazia com erro claro — bairros nunca são inventados.
- **Auth:** o token do Google é validado no servidor conferindo `aud` (o Client ID do `.env`), `iss` e `exp`. Token inválido retorna 401 e nenhum usuário é criado.

## Variáveis de ambiente

Veja `.env.example`. Apenas placeholders — nenhum valor real vive neste repositório.

| Variável | Descrição |
| -------- | --------- |
| `PORT` | Porta do servidor (padrão: 3000) |
| `GOOGLE_OAUTH_CLIENT_ID` | Client ID do Google OAuth (mesmo do login do PWA) |
| `GOOGLE_MAPS_API_KEY` | Chave do Google Maps (usada pelo PWA; registrada aqui para o deploy) |
| `DB_PATH` | Caminho do banco SQLite (padrão: `./climabr.db`) |
| `BAIRROS_CACHE_DIAS` | Validade do cache de bairros em dias (padrão: 30) |
