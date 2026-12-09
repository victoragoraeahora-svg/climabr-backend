# ClimaBR — Backend

API do app ClimaBR: reportes hiperlocais de clima (sol, chuva, temporal, granizo, ventania, tremor, deslizamento), votação Confirmo/Fake News, login com Google validado no servidor e lista de bairros reais via OpenStreetMap/Overpass (com cache local).

**Stack:** Node.js + Express + PostgreSQL (Render, quando `DATABASE_URL` está configurada) ou SQLite (better-sqlite3, local). As mesmas tabelas nos dois motores — veja `db.js`.

## Atualização 09/12 — PostgreSQL, token em cada ação, GPS no servidor, "Outro" bairro e moderação

- **Banco de verdade:** com `DATABASE_URL` configurada o backend usa PostgreSQL (`pg`); sem ela, continua no SQLite local. Tabelas: `users` (com `local_key` para usuário manual), `reports` (com `bairro_custom`), `votes`, `report_flags` (novo) e `bairros_cache`. O `render.yaml` já cria o Postgres gratuito do Render e injeta `DATABASE_URL` — veja "Banco de dados: PostgreSQL no Render" abaixo.
- **Token validado em cada ação:** `POST /api/reports`, `POST /api/reports/:id/vote` e `POST /api/reports/:id/flag` exigem o ID token do Google válido (header `Authorization: Bearer <idToken>` ou campo `idToken` no corpo) quando o usuário é Google; sem token ou com token inválido/expirado, a resposta é **401** e nada é gravado. Usuários manuais/locais usam `localId` e seguem sem token — essa é a brecha restante (um id local pode ser forjado; só o login Google tem identidade verificada).
- **GPS validado no servidor:** `POST /api/reports` confere lat/lng por reverse geocode (Nominatim, timeout 8 s). Cidade ou UF divergentes recusam o reporte com **422** (`code: "location_mismatch"`). Bairro divergente não recusa (nomes variam entre Google e OSM) — o reporte é aceito com `validated: false`. Se o Nominatim estiver fora, aceita com `validated: false`, como antes.
- **Bairro "Outro":** o PWA tem a opção "Outro / digitar bairro" na lista de bairros; o backend aceita o bairro digitado (`bairroCustom: true`) e o marca como não-verificado (`bairro_custom = 1` no banco, campo `bairroCustom` na resposta) — sem inventar que é oficial.
- **Moderação básica:** `POST /api/reports/:id/flag` registra uma denúncia por usuário (repetir atualiza o motivo). Regra automática: reporte com **5+ votos Fake E menos de 30% de confirmação** fica oculto da listagem pública (`hidden: true`, continua no banco). A listagem `GET /api/reports` já exclui os ocultos.
- **Regras que NÃO mudaram:** 1 voto a cada 30 min no app todo (429 com `retryAfterSeconds`), 1 reporte por bairro até trocar de bairro (409 `report_bairro_locked`), 17 tipos de reporte, bairros via OSM/Overpass com cache de 30 dias, login Google com validação no cadastro.

## Banco de dados: PostgreSQL no Render

No plano gratuito do Render o SQLite é efêmero (perde tudo a cada deploy/restart). O caminho recomendado agora é o **PostgreSQL gratuito do Render**:

1. **Via Blueprint (recomendado):** o `render.yaml` já declara o banco `climabr-db` (plano free, 1 GB) e injeta a URL em `DATABASE_URL` do serviço web. Ao aplicar o Blueprint, o banco é criado sozinho — não é preciso criar nada manualmente. Depois do primeiro deploy com o `server.js` novo, confira o log: deve mostrar `Banco PostgreSQL (DATABASE_URL configurada).`
2. **Manual (serviço já existente):** no painel do Render, **New > PostgreSQL** (plano Free, nome `climabr-db`, banco `climabr`, usuário `climabr`) → copie a **Internal Database URL** → no serviço `climabr-backend`, em **Environment**, adicione `DATABASE_URL` com esse valor → **Save Changes** (o serviço redeploya sozinho). Atenção: use a URL **interna** (`postgres://...@dpg-...`) — a externa só funciona fora do Render.
3. **Migração do SQLite antigo:** os dados do SQLite efêmero **não migram sozinhos** para o Postgres — o Postgres começa vazio (usuários, reportes e votos antigos do Render se perdem no deploy, como já acontecia a cada restart no plano free; o cache de bairros se reconstrói sozinho). Se houver dados locais importantes no `climabr.db`, exporte-os antes (ex.: `sqlite3 climabr.db .dump`) e importe manualmente — não há migração automática.
4. **Limite do plano free:** o Postgres gratuito do Render expira após **90 dias** se não for atualizado para um plano pago (o Render avisa antes por e-mail). Faça backup periódico com `pg_dump` se os dados ficarem importantes.
5. **Localmente:** sem `DATABASE_URL` o servidor usa o SQLite (`DB_PATH`, padrão `./climabr.db`) — nada muda no fluxo local. Para testar o caminho Postgres localmente, suba um Postgres local e configure `DATABASE_URL=postgres://usuario:senha@localhost:5432/climabr` no `.env` (veja `.env.example`).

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
3. O Render lê o `render.yaml` e mostra o serviço `climabr-backend` (Web Service, plano **free**, build `npm install`, start `npm start`, health check `/api/health`) **e o banco `climabr-db` (PostgreSQL, plano free)**. Clique em **Apply**.
4. Na tela de variáveis de ambiente, preencha:
   - `GOOGLE_OAUTH_CLIENT_ID` — o mesmo Client ID do login do PWA (sem ele, `POST /api/auth/google` retorna erro de configuração).
   - `GOOGLE_MAPS_API_KEY` — a chave do Google Maps (o backend não a usa hoje; fica registrada para o deploy).
   - `DATABASE_URL` já vem preenchida pelo Blueprint (ligada ao banco `climabr-db`).
   - `DB_PATH` e `BAIRROS_CACHE_DIAS` já vêm preenchidos pelo `render.yaml`.
   - **Não** crie uma variável `PORT` — o Render define a porta sozinho.
5. Aguarde o primeiro deploy terminar. O log deve mostrar `ClimaBR backend rodando em http://0.0.0.0:<porta>`, `Banco PostgreSQL (DATABASE_URL configurada).` e o health check deve ficar verde.

> Alternativa sem Blueprint: **New > Web Service** > selecione o repositório > Runtime **Node** > Build Command `npm install` > Start Command `npm start` > Health Check Path `/api/health` > configure as mesmas variáveis de ambiente. Nesse caso, crie o banco separadamente (**New > PostgreSQL**, plano Free) e copie a **Internal Database URL** para a variável `DATABASE_URL` do serviço — sem ela, o backend cai no SQLite efêmero e perde os dados a cada deploy.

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
- **O SQLite é efêmero no plano free — por isso o backend agora usa o PostgreSQL gratuito** (veja "Banco de dados: PostgreSQL no Render" acima). Sem `DATABASE_URL`, o `climabr.db` é recriado a cada deploy/restart e **reportes, votos e usuários salvos são perdidos** (o cache de bairros se reconstrói sozinho na próxima consulta). Com o Postgres, os dados sobrevivem — mas o Postgres free expira após 90 dias sem upgrade (o Render avisa antes).
- **750 horas/mês gratuitas** por conta (suficiente para 1 serviço sempre ligado, mas o spin-down continua valendo).
- **Build com `better-sqlite3`:** é um módulo nativo e o `npm install` no Render compila o binário — o primeiro deploy pode levar alguns minutos. Se a compilação falhar, o log do deploy mostra o erro. (O módulo continua instalado mesmo com o Postgres ativo, porque o SQLite ainda é o fallback local.)

## Outras opções de publicação

- **Railway** — `railway init` + `railway up`, configure as mesmas variáveis de ambiente no painel. Adicione um volume para persistir o `climabr.db`.
- **Fly.io** — `fly launch`, `fly secrets set GOOGLE_OAUTH_CLIENT_ID=...`, `fly deploy`. Use um volume (`fly volumes create`) para o banco SQLite.

Em todos os casos, **nunca** suba o arquivo `.env` nem o `.db` — eles estão no `.gitignore`. Configure os segredos apenas nas variáveis de ambiente do provedor.

## Endpoints

| Método | Rota | Descrição |
| ------ | ---- | --------- |
| GET | `/api/health` | Saúde do servidor (`{ status: "ok", db: "postgres" \| "sqlite" }`) |
| POST | `/api/auth/google` | Valida o `idToken` do Google **no servidor** (google-auth-library, com fallback para `tokeninfo`) e cria/atualiza o usuário. Body: `{ "idToken": "..." }` |
| GET | `/api/reports?uf=XX&cidade=...&bairro=...` | Lista reportes, mais recentes primeiro, com filtros opcionais. **Não inclui reportes ocultos pela moderação** (5+ Fake e <30% de confirmação). Cada reporte traz `votos { confirmo, fake, total, pctConfirmado }`, `bairroCustom`, `denuncias` e `hidden` |
| POST | `/api/reports` | Cria um reporte. Body: `{ localId }` (manual) ou `{ googleSub, idToken }` (Google — token validado no servidor, 401 sem ele), `uf, cidade, bairro, tipo, descricao?, lat, lng, bairroCustom?`. Cidade/UF divergentes do GPS → **422** `location_mismatch`; mesmo bairro do último reporte → **409** `report_bairro_locked` |
| POST | `/api/reports/:id/vote` | Vota Confirmo (`"y"`) ou Fake News (`"n"`). Um voto por usuário por reporte — votar de novo atualiza o voto. **Regra de 30 min:** depois de votar em qualquer reporte, o usuário não pode votar em nenhum outro por 30 minutos; dentro da janela o servidor responde **429** com `{ code: "vote_cooldown", retryAfterSeconds, retryAfterMinutes, nextVoteAt }`. Usuário Google sem token válido → **401**. Body: `{ localId }` ou `{ googleSub, idToken }, vote: "y" \| "n" }` |
| POST | `/api/reports/:id/flag` | Denuncia um reporte. Body: `{ localId }` ou `{ googleSub, idToken }, motivo? }`. 1 denúncia por usuário por reporte (repetir atualiza o motivo). Resposta: `{ reportId, flags, votos, hidden }` |
| GET | `/api/bairros?uf=XX&cidade=...` | Bairros reais da cidade via OpenStreetMap/Overpass, com cache no banco. Resposta: `{ cidade, uf, fonte, bairros, cache }` |

### Tipos de reporte permitidos

`Sol`, `Chuva`, `Temporal`, `Granizo`, `Ventania`, `Tremor`, `Deslizamento`, `Nublado`, `Nevoeiro`, `Geada`, `Neve`, `Calor Extremo`, `Frio Intenso`, `Alagamento`, `Raios`, `Tornado`, `Seca` (17 tipos; o PWA envia `Ensolarado` como `Sol`).

### Regras de validação

- **Reporte:** tipo precisa estar na lista; `uf`, `cidade` e `bairro` são obrigatórios (bairro: 2 a 80 caracteres); `lat`/`lng` precisam estar dentro da cidade informada (reverse geocode via Nominatim no servidor — cidade/UF divergentes recusam com **422**; bairro divergente ou Nominatim fora do ar aceita com `validated: false`). Se não der para geocodificar, o reporte é aceito mas marcado como `validated: false`. A localização nunca é inventada. Bairro digitado ("Outro") é aceito e marcado `bairroCustom: true`.
- **Voto:** um voto por usuário por reporte; votar novamente atualiza o voto em vez de duplicar. **1 voto a cada 30 minutos no app todo:** o último voto do usuário em qualquer reporte bloqueia um novo voto por 30 min (HTTP 429 com `retryAfterSeconds`, `retryAfterMinutes` e `nextVoteAt`). A resposta de sucesso traz `confirmo`, `fake`, `total` e `pctConfirmado`.
- **Bairros:** vêm da Overpass API (OpenStreetMap), filtrados para dentro do limite administrativo da cidade, sem duplicados e sem nomes genéricos (`Unnamed`, nomes com menos de 3 caracteres). Se a fonte externa falhar, o cache é retornado; sem cache, a resposta é lista vazia com erro claro — bairros nunca são inventados.
- **Auth:** o token do Google é validado no servidor conferindo `aud` (o Client ID do `.env`), `iss` e `exp` — no cadastro **e em cada reporte, voto e denúncia**. Token inválido/ausente para usuário Google retorna 401 e nada é gravado. Usuários manuais/locais (`localId`) não têm token para validar: um id local pode ser forjado por qualquer cliente — brecha conhecida; o login Google é o único caminho com identidade verificada.
- **Moderação:** 1 denúncia por usuário por reporte; reporte com 5+ votos Fake **e** menos de 30% de confirmação fica oculto da listagem pública (`hidden: true`), mas continua no banco.

## Variáveis de ambiente

Veja `.env.example`. Apenas placeholders — nenhum valor real vive neste repositório.

| Variável | Descrição |
| -------- | --------- |
| `PORT` | Porta do servidor (padrão: 3000) |
| `DATABASE_URL` | URL do PostgreSQL. Quando configurada, o backend usa o Postgres e ignora o SQLite. No Render, vem do banco `climabr-db` do Blueprint (não preencha manualmente) |
| `GOOGLE_OAUTH_CLIENT_ID` | Client ID do Google OAuth (mesmo do login do PWA) |
| `GOOGLE_MAPS_API_KEY` | Chave do Google Maps (usada pelo PWA; registrada aqui para o deploy) |
| `DB_PATH` | Caminho do banco SQLite, usado só sem `DATABASE_URL` (padrão: `./climabr.db`) |
| `BAIRROS_CACHE_DIAS` | Validade do cache de bairros em dias (padrão: 30) |
