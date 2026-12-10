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

## Atualização 09/12 — Alfinete para sugerir bairro, limite do bairro no mapa e Centro único

- **Alfinete para sugerir bairro novo:** no modal "Outro / digitar bairro", além de digitar o nome o usuário pode tocar em **"Escolher no mapa"** e soltar um alfinete no lugar do bairro (toque/clique no mapa; arrastar ajusta). O alfinete é **opcional**: sem ele, a sugestão vai só com o nome (`lat`/`lng` null). O PWA envia `POST /api/bairros/sugestao` com `{ uf, cidade, nome, lat?, lng? }` + identidade (`localId` ou `googleSub` + `idToken`, mesma validação de reportes/votos — Google sem token válido recebe 401). A sugestão nasce **pendente** e **não aparece na lista**. Conferência humana: `GET /api/bairros/sugestoes` (por padrão só pendentes; `?status=aprovado|rejeitado|todas`), `POST /api/bairros/sugestoes/:id/aprovar` (marca aprovado e insere em `bairros_aprovados` — a partir daí o bairro aparece em `GET /api/bairros`; aprovar de novo é idempotente) e `POST /api/bairros/sugestoes/:id/rejeitar`. Sugestão duplicada (mesmo nome pendente na cidade) ou bairro já na lista devolve **409**. **Atenção:** os endpoints de conferência ainda não têm autenticação de administrador — use-os só via curl/painel do curador até existir um login de admin.
- **Limite do bairro no mapa:** ao entrar num bairro, o PWA busca `GET /api/bairros/limite?uf&cidade&bairro` e desenha o contorno (polígono) na cor do evento dominante do bairro (ou verde, sem evento); ao trocar de bairro, o contorno é removido. O backend busca o polígono no OpenStreetMap — primeiro Nominatim (`polygon_geojson=1`), depois Overpass (`place=suburb|neighbourhood|quarter` dentro da área da cidade, `out geom`) — com cache de 30 dias (`bairros_limite_cache`, só guarda limites encontrados). Resposta 200: `{ geojson: { type: 'Polygon' | 'MultiPolygon', coordinates: [[[lng, lat], ...]] } }`. **Nem todo bairro tem limite no OSM:** sem polígono, o endpoint responde **404** `{ code: "limite_nao_encontrado" }` e o PWA desenha um **círculo aproximado de 800 m** em volta do ponto do bairro (aproximado, não oficial — avisado na tela). Falha nas fontes externas responde **502** `{ code: "limite_indisponivel" }`; em qualquer erro o mapa segue sem contorno, sem quebrar a navegação.
- **Centro único para cidades pequenas:** quando a cidade tem **menos de 3 bairros mapeados** — contando a lista do OpenStreetMap **+** os bairros aprovados (inclui a lista curada) — `GET /api/bairros` devolve só `["Centro"]` (a resposta traz `centroUnico: true` e `totalMapeado`). O PWA já tem a opção "Outro" no fim da lista, então o usuário continua podendo digitar/sugerir outro bairro. Ex.: Borá-SP (1 mapeado) e Salmourão-SP (0 mapeados) devolvem só Centro; Pirassununga tem 115 mapeados (contagem em 09/12 — ver "Atualização 09/12 — listas curadas" abaixo) e **não** entra na regra.
- **Regras que NÃO mudaram:** 1 voto a cada 30 min no app todo (429), 1 reporte por bairro até trocar de bairro (409), token Google validado em cada ação, push de confirmação (≥ 3 Confirmo e ≥ 70%).

Quando um reporte é **confirmado pela maioria**, quem tem o app instalado naquela cidade recebe um push alertando o evento.

- **Limiar exato:** pelo menos **3 votos Confirmo E pelo menos 70% de confirmação** (`confirmo / total`). Abaixo disso, nada é enviado. Ao cruzar o limiar pela **primeira vez**, o reporte é marcado como notificado (`reports.notified = 1`) e o push é enviado **uma única vez** — votos posteriores não reenviam. A checagem acontece a cada voto (`POST /api/reports/:id/vote`) e a cada criação de reporte (que tem 0 votos, então nunca cruza sozinha).
- **Quem recebe:** as inscrições Web Push da **mesma cidade** (`uf` + `cidade`). O mesmo bairro vai primeiro na ordem de envio (mais relevante), mas toda a cidade recebe: um evento confirmado num bairro interessa à cidade inteira. O texto do push vai no idioma da inscrição (`lang`: pt/en/es — ex.: "Chuva confirmada em Vila Esperança, Pirassununga — 8 pessoas confirmaram").
- **Inscrição (PWA):** depois do cadastro/login **e** da validação do GPS, o app pede a permissão de notificação e inscreve o push (chave pública buscada em `GET /api/push/vapid-public-key`, inscrição enviada em `POST /api/push/subscribe` com `uf/cidade/bairro/lang`). Se o usuário negar, o app **não pergunta de novo** (a negação fica guardada); só reativa pelo botão "Ativar notificações" em Configurações. Nunca pede a permissão antes do cadastro.
- **Identidade na inscrição:** `POST /api/push/subscribe` usa a **mesma validação de token Google** de reportes/votos (`resolveActor`): usuário Google precisa de `idToken` válido (401 sem ele); usuário local/manual usa `localId`. O `endpoint` é único por navegador/aparelho — inscrever de novo atualiza cidade/bairro/idioma em vez de duplicar (201 na primeira, 200 na atualização).
- **Inscrições expiradas:** se o envio retornar **410 ou 404** (inscrição expirada/removida no navegador), a inscrição é apagada do banco. Outros erros só geram log e mantêm a inscrição.
- **Sem VAPID, sem quebra:** se `VAPID_PUBLIC_KEY`/`VAPID_PRIVATE_KEY` não estiverem configuradas, o envio é **ignorado silenciosamente** (log no servidor) e votos/reportes seguem funcionando normalmente. `GET /api/push/vapid-public-key` responde 503 nesse caso.

### Chaves VAPID — onde estão e onde configurar

- **Geradas em:** arquivo local `backend/.vapid-keys.txt` (fora do GitHub — está no `.gitignore`, permissão 600). **A chave privada NUNCA vai para o GitHub, para o código, para o README, para o `.env.example`, para o `render.yaml` nem para nenhum zip.** Só a chave pública pode ser exposta (o PWA a busca no endpoint acima).
- **Localmente:** exporte no shell sem exibir na tela (`set -a; source .vapid-keys.txt; set +a`) ou copie as 3 variáveis para o `.env` (que também está no `.gitignore`).
- **No Render:** no serviço `climabr-backend`, em **Environment**, adicione `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` e `VAPID_SUBJECT` (`mailto:suporte@climabr.app`) e salve (o serviço redeploya sozinho). O `render.yaml` já declara as 3 como `sync: false` — o valor é preenchido só no painel, nunca no arquivo. **Se a privada vazar, gere um novo par e atualize o Render — as inscrições antigas deixam de funcionar e os aparelhos precisam se inscrever de novo.**

### Como testar no celular

1. Publique o PWA (HTTPS) e o backend com as 3 variáveis VAPID no Render.
2. No celular, abra o PWA, faça o cadastro/login e valide o GPS. Quando o navegador pedir, **permita as notificações**. (iPhone: instale o PWA na tela inicial antes — iOS 16.4+; Android: Chrome.)
3. Reporte um evento no seu bairro (ex.: Chuva em Vila Esperança, Pirassununga).
4. Com **3 aparelhos/contas diferentes** (o cooldown é de 1 voto/30 min por usuário), vote **Confirmo** no reporte — no 3º voto Confirmo (100% ≥ 70%), todos os inscritos da cidade recebem o push.
5. Confira: um 4º voto não reenvia (o reporte já está marcado como notificado).

### Limitações honestas do push

- **iPhone:** push só funciona com o PWA **instalado na tela inicial** e **iOS 16.4+**. No Safari sem instalar, não há push.
- **Android:** funciona no Chrome (PWA instalado ou não, desde que a permissão seja concedida).
- **Permissão negada = sem notificação:** se o usuário negar, o app não insiste; só reativa em Configurações (e, se o navegador bloquear, é preciso liberar nas configurações do navegador).
- **Render gratuito dorme:** após inatividade o serviço hiberna; o push pode **atrasar até o serviço acordar** (o voto que cruza o limiar acorda o serviço, mas o envio em si acontece quando ele já estiver no ar).
- **Envio real não testado:** o fluxo foi testado localmente (inscrição, limiar e marcação de notificado), mas o recebimento num celular de verdade ainda não foi verificado.


## Foto no reporte (09/12)

- **Onde a foto fica armazenada:** na coluna `reports.foto` do banco (Postgres no Render ou SQLite local — a mesma tabela nos dois motores, ver `db.js`; bancos antigos ganham a coluna `foto TEXT` na migração de `init()`, com `NULL` nos reportes antigos). A foto é guardada como **data-URL** (`data:image/jpeg|png|webp;base64,...`) enviada no corpo JSON de `POST /api/reports` (campo opcional `foto`) e devolvida em `GET /api/reports` no campo `foto` (`null` quando não há foto). **Não há armazenamento de arquivos nem CDN** — essa é a escolha deliberada de simplicidade: zero infra nova, a foto viaja junto com o reporte e some com ele quando expira (o registro continua no banco como expirado, com a foto).
- **Limites:** tipos aceitos **JPEG, PNG e WebP**; tamanho máximo **2 MB decodificados** (após o base64). O corpo JSON do Express aceita até **5 MB** — 2 MB em base64 viram ~2,7 MB de texto, então 5 MB cobre a foto + o resto do corpo com folga. Foto acima de 2 MB (corpo válido): **413** `{ code: 'photo_too_large' }`; tipo não permitido ou data-URL malformada: **400** `{ code: 'photo_invalid_type' | 'photo_invalid' }`; corpo acima de 5 MB: **413** `{ code: 'payload_too_large' }`. Em todos os casos **o reporte não é criado** (a validação acontece antes de qualquer escrita).
- **No app (PWA):** o modal de reporte tem **"Tirar foto"** (câmera, `capture="environment"`) e **"Galeria"** (`accept="image/*"`). A imagem é **comprimida no aparelho antes de enviar**: largura máxima **1280 px** (mantém a proporção), exportada como **JPEG 0.8** (PNG/WebP viram JPEG). Se mesmo comprimida passar de 2 MB, o app mostra o erro e **não anexa a foto** — o reporte pode ser enviado sem ela. A foto é **opcional**: reportes sem foto funcionam exatamente como antes. No card do reporte a foto aparece como **miniatura clicável** (toque abre em tamanho maior num overlay; toque de novo fecha). Se o servidor recusar a foto, o app avisa e **mantém o modal aberto** (sem salvar localmente, para não burlar a validação) — basta remover a foto e enviar de novo.
- **Impacto no banco:** cada foto com 2 MB custa ~2,7 MB de texto no banco (base64 infla ~33%). No Postgres gratuito do Render (1 GB) isso dá ~370 fotos de tamanho máximo — na prática as fotos comprimidas do app ficam bem abaixo de 2 MB. O `GET /api/reports` devolve a foto inteira em cada reporte (limite de 100 por consulta): prefira filtrar por `uf/cidade/bairro` em vez de listar tudo. Uma evolução futura é servir a foto por endpoint próprio (`GET /api/reports/:id/foto`) ou gerar miniatura separada — hoje a lista traz a foto completa.
- **Reporte local (sem backend):** a foto também vai para o reporte salvo em `localStorage`, mas o limite do `localStorage` é ~5 MB: se estourar, o app salva o reporte **sem a foto** (o reporte não se perde, só a foto neste aparelho). A foto do servidor não é afetada.
- **Regras que NÃO mudaram:** 1 voto a cada 30 min no app todo (429), 1 reporte por bairro até trocar de bairro (409), token Google validado em cada ação (401), moderação (5+ Fake e <30% oculta), validade de 6h com substituição, push de confirmação (≥ 3 Confirmo e ≥ 70%).

### Limitações honestas da foto

- **Sem CDN e sem miniatura no servidor:** a foto original (comprimida no cliente) é o que é guardado e servido; não há versão menor para a lista — cada card baixa a foto completa.
- **Foto cresce o banco:** ver "Impacto no banco" acima. Não há limpeza automática de fotos de reportes expirados (o registro continua no banco, com a foto).
- **Sem moderação de imagem:** a foto passa só pela validação de tipo/tamanho — não há detecção de conteúdo impróprio; a denúncia (`POST /api/reports/:id/flag`) e a regra de ocultação por votos Fake continuam sendo a moderação disponível.
- **Push real em celular não testado** (como nas versões anteriores).

## Alerta de temporal forte previsto (09/12)

Quando a **previsão** do Open-Meteo indica temporal forte, granizo, chuva forte ou vento forte chegando numa cidade, o backend dispara um push para os inscritos daquela cidade **antes** do evento — sem esperar ninguém reportar. O alerta usa o mesmo push (VAPID) e o mesmo service worker do alerta de confirmação: o PWA não precisou de código novo de push (só o texto de Configurações, que agora menciona o aviso prévio, e o service worker `climabr-v20`).

### Critério exato de severidade

Janela: as **próximas 12 horas** a partir da hora atual da previsão. A primeira hora severa da janela é o "evento" (`event_time`, hora local da cidade). Dispara se **qualquer hora da janela** cumprir **qualquer** regra:

| Regra | Condição (hora) | Nome do alerta |
| ----- | --------------- | -------------- |
| (a) Temporal / granizo | `weather_code` WMO **95** (tempestade), **96** ou **99** (tempestade com granizo) **E** `precipitation_probability` **≥ 50%** (se a probabilidade vier ausente na resposta, o código por si só basta) | `Temporal` (95) / `Granizo` (96/99) |
| (b) Chuva forte | `precipitation` **≥ 10 mm/h** **E** `precipitation_probability` **≥ 70%** | `Chuva` (texto "Chuva forte") |
| (c) Vento forte | `wind_gusts_10m` **≥ 75 km/h** **OU** `wind_speed_10m` **≥ 60 km/h** | `Ventania` |

Prioridade quando a mesma hora cumpre mais de uma regra: **Granizo > Temporal > Chuva forte > Ventania**. **NÃO dispara:** chuva leve/moderada (ex.: 2 mm/h, mesmo com chance alta), chance abaixo do limiar (temporal com 30%, chuva forte com 60%), rajada abaixo de 75 km/h, ou evento fora da janela de 12h (um temporal daqui a 2 dias só dispara quando entrar na janela).

### Deduplicação

Tabela `forecast_alerts` (Postgres e SQLite): `UNIQUE (uf, cidade, event_kind, event_time)` + guarda de **±3h** — se já existe um alerta do mesmo tipo na cidade com hora a até 3h do novo (a previsão "andou" 1h entre checagens), não dispara de novo. A linha é gravada **antes** do envio, então duas checagens simultâneas do mesmo evento também não duplicam. O alerta só é registrado quando o push (VAPID) está configurado e o envio foi tentado; sem VAPID, a checagem responde `severe: true` mas não grava a dedup (para poder disparar depois, quando o push for configurado).

### Como a checagem é acionada (não roda sozinha)

**Nada neste backend agenda a checagem.** Ela é acionada por `POST /api/alerts/forecast-check` — manualmente ou por um agendador externo que chame essa rota a cada **30–60 min**. **Nenhum cron externo foi criado** — sem ninguém chamar a rota, nenhum alerta de previsão é enviado. Opções para agendar (a escolher pelo Victor; nenhuma configurada ainda):

- **Render Cron Job** (mesma conta do backend): `curl -X POST https://climabr-backend.onrender.com/api/alerts/forecast-check -H "X-Climabr-Alert-Secret: <segredo>"` a cada 30 min.
- **UptimeRobot / cron-job.org** (grátis): mesma chamada, a cada 30–60 min.
- **Manual:** `curl -X POST http://localhost:3000/api/alerts/forecast-check` (local) — checa todas as cidades com inscritos; com `{ "uf": "SP", "cidade": "Pirassununga" }` no corpo, checa só essa cidade (com `lat`/`lng`, dispensa o geocode por nome).

Com `ALERT_CHECK_SECRET` configurada, a rota exige o header `X-Climabr-Alert-Secret` (ou `secret` no corpo); sem a variável, a rota é aberta — configure o segredo em produção. A rota responde `{ checkedAt, checked: [...] }`, uma entrada por cidade; a falha de uma cidade (ex.: Open-Meteo 429, `code: "forecast_rate_limited"`) não aborta as outras e nenhum alerta é inventado nesse caso. `GET /api/alerts/forecast?uf&cidade` lista os últimos alertas emitidos (até 50).

### Texto do push (PT/EN/ES, no idioma da inscrição)

Ex.: PT — "Temporal previsto em Pirassununga por volta das 15:00 — Tempestade prevista (chance de 85%). Abra o app e reporte quando chegar." EN — "Severe storm expected in Pirassununga around 15:00 — Thunderstorm expected (85% chance). Open the app and report when it arrives." ES — "Tormenta fuerte prevista en Pirassununga alrededor de las 15:00 — Tormenta prevista (85% de probabilidad). Abre la app y repórtalo cuando llegue."

### Limitações honestas do alerta de previsão

- **A previsão é de modelo, não observação:** pode dar falso positivo (alertar e não vir nada) ou não prever um temporal que acontece — o alerta de confirmação (reporte com ≥ 3 Confirmo e ≥ 70%) continua sendo a fonte confiável do que está acontecendo agora.
- **Vale para o centro da cidade, não por bairro:** a cidade é geocodificada por nome (Nominatim) quando `lat`/`lng` não são informados; o push vai para a cidade inteira (mesma audiência do alerta de confirmação).
- **Depende do agendador:** sem ninguém chamar `POST /api/alerts/forecast-check` a cada 30–60 min, o alerta não dispara. No plano gratuito do Render o serviço dorme após inatividade — a primeira chamada depois disso pode demorar 30–60 s até acordar (o alerta sai atrasado, não perdido, se o evento ainda estiver na janela de 12h).
- **Cota do Open-Meteo:** a API gratuita pode responder 429; nesse caso a cidade é registrada com erro e nenhum alerta é enviado (nem inventado).
- **Push real em celular não testado** para este alerta (o envio foi verificado até o endpoint push com um servidor de teste local — ver "Como testar" no `scripts/test-forecast-alert.js`); o recebimento num celular segue a mesma limitação do push de confirmação (iPhone: PWA instalado, iOS 16.4+).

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

## Atualização 09/12 — expansão nacional das listas curadas

As 3 cidades curadas à mão (Pirassununga, Santos, Ribeirão Preto) viraram **139 cidades com lista curada e 18.288 nomes** (`backend/bairros_curados.js`, gerado por `backend/scripts/gerar_bairros_curados.js` — ver abaixo). Entradas: capitais + 3 maiores cidades de cada estado e 47 cidades de SP, da base de CEP (codigo-postal.org, buscaceps.com.br, ruacep.com.br) cruzada com Wikipedia/Prefeituras onde havia. bruta: 23.858 nomes; após limpeza e deduplicação: **18.145 nomes novos** (as 3 fixas mantêm 143). Exemplos de lista curada: São Paulo 1.482, Goiânia 717, Campinas 572, Londrina 477, Belo Horizonte 425, Salvador 198, Rio de Janeiro 152, Porto Alegre 96, Curitiba 75.

- **O que o script faz:** une cidades repetidas nos arquivos (São Paulo, Guarulhos, Campinas e São Bernardo do Campo estavam nos dois JSONs — listas idênticas, unidas sem duplicar); remove qualificadores entre parênteses — "(Zona Leste)", "(Ilha de Maré)", "(Parelheiros)" — 1.108 removidos, com registro; exclui o que não é bairro — "Área Rural de ..." (118), "Distrito de ..." rural (1), "Gleba A/B/..." e "Gleba - ..." (9), fragmentos cortados ("da Penha", "do Cabral", 65) e nomes com menos de 3 letras (1); aplica a mesma grafia canônica do servidor (deduplicação por nome-base, prefere "Jardim X" a "X" solto); e **nunca inclui os duvidosos** — 691 nomes duvidosos no total, 541 nomes únicos excluídos da lista curada (ficam só no relatório, para o Victor decidir). Cidades com menos de 3 bairros após a limpeza (11: Sena Madureira, Tarauacá, Oiapoque, Piripiri, Rorainópolis, Alto Alegre, Caracaraí, Cruzeiro do Sul, Rio Largo, Laranjal do Jari, Lagarto) **não ganham lista curada** — continuam só com `["Centro"]` pela regra do Centro único.
- **Verificação:** 0 duplicatas normalizadas nas 136 cidades novas; as 3 fixas estão intactas (Pirassununga 112, Santos 16, Ribeirão Preto 15); nenhum dos 691 duvidosos aparece no arquivo final; contagens conferidas por um segundo cálculo independente (São Paulo, Campinas, Belo Horizonte, Rio, Curitiba, Salvador, Porto Alegre). Relatório completo por cidade: `backend/scripts/relatorio-expansao-bairros.json`.
- **Limitação honesta:** 139 cidades curadas de 5.570 municípios (~2,5%). O resto do Brasil continua dependendo só do OSM (automático, mas incompleto em cidade pequena e instável em cidade grande). Próximas prioridades: as demais cidades grandes de SP já com CEP levantado (Sorocaba, São José dos Campos, São José do Rio Preto, Bauru, Jundiaí) e as capitais que ainda dependem de uma só fonte de CEP. Nomes com menos de 3 letras ("Sé"-SP, "JK") não aparecem na lista final porque a deduplicação do servidor já os descarta — comportamento pré-existente, não alterado aqui.

### Como acrescentar uma cidade (a partir desta expansão)

1. **Fonte:** levante a lista de bairros da cidade na base de CEP (codigo-postal.org, buscaceps.com.br ou ruacep.com.br) e, quando houver, cruze com fonte oficial (site da Prefeitura, lista oficial de bairros na Wikipedia). Monte um JSON no formato da auditoria:
   ```json
   {"cidades": [{"uf": "SP", "cidade": "Sorocaba", "fonte": "codigo-postal.org", "bairros": ["...", "..."]}],
    "duvidosos": [{"uf": "SP", "cidade": "Sorocaba", "nome": "...", "motivo": "..."}],
    "fontes_consultadas": ["..."], "cidades_sem_fonte": []}
   ```
   Regra de sempre: só entra nome confirmado por CEP/fonte oficial ou por 2 fontes independentes — o resto vai para `duvidosos`, nunca para a lista.
2. **Script:** rode `node scripts/gerar_bairros_curados.js /tmp/novas_cidades.json` (os dois JSONs da auditoria de 09/12 continuam sendo lidos; o novo é somado). O script regenera `bairros_curados.js` e atualiza `scripts/relatorio-expansao-bairros.json`. Ele é reexecutável: rodar de novo com as mesmas entradas gera o mesmo arquivo. As 3 cidades fixas (Pirassununga, Santos, Ribeirão Preto) nunca são reescritas a partir de JSON — para mexer nelas, edite o arquivo gerado e ajuste a lista `PINNED` no script.
3. **Validação:** confira no relatório se a cidade entrou (campo `aposLimpeza`), se os duvidosos ficaram de fora e se não há duplicata normalizada (o script aborta se houver). Depois rode `node --check bairros_curados.js`, suba o backend com um banco de teste e confira `GET /api/bairros?uf=XX&cidade=...` (campo `curados` > 0 e contagem maior que antes).
4. **Publicação:** reinicie o backend (a semeadura em `bairros_aprovados` é automática e idempotente) ou inclua um bairro avulso sem reiniciar com `POST /api/bairros/curados` `{ uf, cidade, nome }` → **201** novo, **200** `{ jaExistia: true }` se já existir (mesma tabela da aprovação de sugestões; sem autenticação de admin ainda — uso do curador, como aprovar/rejeitar).

## Atualização 09/12 — listas curadas de bairros + Overpass melhorado

O OpenStreetMap é incompleto em cidades pequenas (Pirassununga tinha só 7 bairros no OSM) e instável para cidades grandes (Campinas falhou 3 vezes seguidas com HTTP 502 do Overpass). Por isso, além do OSM, o backend agora tem **listas curadas por cidade** (`backend/bairros_curados.js`):

- **Como funciona:** os nomes do arquivo são semeados na tabela `bairros_aprovados` na inicialização do servidor (idempotente, sem duplicar) e somados aos nomes do OSM em `GET /api/bairros`, passando pela mesma deduplicação de sempre. A resposta traz o campo `curados` (quantos nomes da lista final vieram da lista curada; 0 quando a cidade não tem lista curada). Cidades **sem** entrada no arquivo não mudam nada: a lista continua vindo só do OSM + aprovados via sugestão.
- **Cidades com lista curada (09/12/2026):** Pirassununga-SP (112 nomes — de 7 do OSM para **115** na lista final), Santos-SP (16 nomes — de 58 para **73**) e Ribeirão Preto-SP (15 nomes — de 128 para **143**). Fontes: base de CEP dos Correios (Busca Postal / ceps.io / codigo-postal.org), Prefeitura (cronograma oficial de coleta, decreto), Wikipedia (listas oficiais de bairros), lista 5G da TIM e ranking SSP/crimebrasil. Regra: só entra nome confirmado por CEP/fonte oficial ou por pelo menos 2 fontes independentes — o resto fica na lista de duvidosos para o Victor decidir, nunca é inventado.
- **Como acrescentar uma cidade:** a partir desta expansão, NÃO edite `bairros_curados.js` à mão — ele é gerado. Veja a seção "Como acrescentar uma cidade" logo acima (fonte → JSON → script → validação). A exceção são as 3 cidades fixas (Pirassununga, Santos, Ribeirão Preto), curadas à mão e preservadas pelo script. Para um bairro avulso sem reiniciar, use `POST /api/bairros/curados` `{ uf, cidade, nome }` → **201** novo, **200** `{ jaExistia: true }` se já existir (mesma tabela da aprovação de sugestões; sem autenticação de admin ainda — uso do curador, como aprovar/rejeitar).
- **Overpass melhorado (vale para TODAS as cidades):** a consulta agora busca **todos** os `place=suburb|neighbourhood|quarter` dentro do limite administrativo municipal (relação `boundary=administrative`, com busca da relação pelo nome quando o Nominatim devolve só um nó — antes caía direto no fallback de bbox, que misturava bairros de municípios vizinhos). Timeout da consulta subiu de 60 s para **120 s** (cidades grandes estouravam os 60 s). Nomes-lixo do OSM como "Area do Bairro Chico de Paula" são descartados (filtro aplicado também ao cache antigo). **E se o Overpass estiver fora e não houver cache:** o endpoint devolve a lista curada/aprovada da cidade com `fonte: "Lista curada (OpenStreetMap indisponível)"` e um `aviso` — cidades sem lista curada continuam com o erro 502 de antes, e cidades com menos de 3 mapeados continuam devolvendo só `["Centro"]` pela regra do Centro único.
- **Cobertura medida em 09/12/2026 (OSM × CEP/oficial) — ANTES da expansão desta seção (os números abaixo são o ponto de partida; a expansão deu lista curada a São Paulo, Campinas, Sorocaba, Piracicaba e São José dos Campos, entre outras):** São Paulo ~623 (OSM bom, sem curada); Sorocaba 655 e Piracicaba 360 (OSM já mais completo que o CEP, sem curada); Santos 58 OSM × 75 oficiais (curada acrescenta 16); Ribeirão Preto 128 × 225 CEP (curada acrescenta 15; o restante só tem 1 fonte — lista de decisão); São José dos Campos 174 × 335 CEP / ~382 oficiais (curadoria pendente — importar a lista oficial exige transcrição cuidadosa de ~200 nomes, fora do escopo desta entrega); Campinas sem lista (Overpass 502 nas 3 tentativas, sem cache — curadoria pendente). Não dá para curar 5.570 municípios de uma vez: o OSM continua sendo a fonte automática para as demais cidades, e a curadoria avança cidade a cidade, começando pelas que o Victor usa.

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
| GET | `/api/reports?uf=XX&cidade=...&bairro=...` | Lista reportes, mais recentes primeiro, com filtros opcionais. **Não inclui reportes ocultos pela moderação** (5+ Fake e <30% de confirmação) **nem expirados/substituídos** (ver "Validade dos reportes (6h)" abaixo). Cada reporte traz `votos { confirmo, fake, total, pctConfirmado }`, `bairroCustom`, `denuncias`, `hidden`, `status`, `createdAt`, `expiresAt` e `substituidoPor`. `?status=expirado\|substituido\|todos` consulta os fora da lista pública |
| POST | `/api/reports` | Cria um reporte. Body: `{ localId }` (manual) ou `{ googleSub, idToken }` (Google — token validado no servidor, 401 sem ele), `uf, cidade, bairro, tipo, descricao?, lat, lng, bairroCustom?`. Cidade/UF divergentes do GPS → **422** `location_mismatch`; mesmo bairro do último reporte → **409** `report_bairro_locked`. O reporte nasce com `expiresAt = createdAt + 6h` |
| POST | `/api/reports/:id/vote` | Vota Confirmo (`"y"`) ou Fake News (`"n"`). Um voto por usuário por reporte — votar de novo atualiza o voto. **Regra de 30 min:** depois de votar em qualquer reporte, o usuário não pode votar em nenhum outro por 30 minutos; dentro da janela o servidor responde **429** com `{ code: "vote_cooldown", retryAfterSeconds, retryAfterMinutes, nextVoteAt }`. Usuário Google sem token válido → **401**. Votar num reporte expirado ou substituído → **410** (`report_expired` / `report_substituido`). Body: `{ localId }` ou `{ googleSub, idToken }, vote: "y" \| "n" }` |
| POST | `/api/reports/:id/flag` | Denuncia um reporte. Body: `{ localId }` ou `{ googleSub, idToken }, motivo? }`. 1 denúncia por usuário por reporte (repetir atualiza o motivo). Resposta: `{ reportId, flags, votos, hidden }` |
| GET | `/api/rankings/bairros?uf=XX&cidade=...&limit=10` | **Novo (09/12):** bairros com mais reportes **confirmados** (≥ 3 Confirmo e ≥ 70%), do maior para o menor. Resposta: `{ escopo: { uf, cidade }, criterioConfirmado, bairros: [{ posicao, uf, cidade, bairro, confirmados, total }] }`. Sem `uf`/`cidade`, o ranking é geral. `limit` padrão 10, máximo 50 |
| GET | `/api/rankings/colaboradores?uf=XX&cidade=...&limit=10` | **Novo (09/12):** usuários com mais reportes **confirmados**, do maior para o menor, com o selo. Resposta: `{ escopo, criterioConfirmado, seloMinimoConfirmados: 5, colaboradores: [{ posicao, nome, verificado, confirmados, total }] }`. `nome` é só o nome de exibição (nunca e-mail ou id completo) |
| GET | `/api/bairros?uf=XX&cidade=...` | Bairros reais da cidade via OpenStreetMap/Overpass, com cache no banco. Resposta: `{ cidade, uf, fonte, bairros, cache, curados }`. **Novo (09/12):** soma os bairros aprovados (inclui a lista curada de `bairros_curados.js` — campo `curados` diz quantos nomes vieram dela) e, se a cidade tiver **menos de 3 bairros mapeados (OSM + aprovados), devolve só `["Centro"]`** (`centroUnico: true`, `totalMapeado` com a contagem real) |
| POST | `/api/bairros/curados` | **Novo (09/12):** inclui um bairro avulso na lista curada (insere em `bairros_aprovados`). Body: `{ uf, cidade, nome }` → **201** novo, **200** `{ jaExistia: true }` se já existir. Sem autenticação de admin ainda — uso do curador |
| POST | `/api/bairros/sugestao` | Sugere um bairro novo (fluxo "Outro" + alfinete opcional). Body: `{ localId }` ou `{ googleSub, idToken }` (Google sem token válido → **401**), `uf, cidade, nome, lat?, lng?` (lat/lng juntos ou nenhum). Nasce **pendente** (201 `{ sugestao }`); duplicata ou bairro já na lista → **409** |
| GET | `/api/bairros/sugestoes?status=pendente` | Lista sugestões para conferência humana (padrão: só pendentes; `status=aprovado\|rejeitado\|todas`). Sem autenticação de admin ainda — uso do curador |
| POST | `/api/bairros/sugestoes/:id/aprovar` | Aprova a sugestão: marca `aprovado` e insere o bairro em `bairros_aprovados` — ele passa a aparecer em `GET /api/bairros`. Idempotente. Sugestão rejeitada antes → **409** |
| POST | `/api/bairros/sugestoes/:id/rejeitar` | Rejeita a sugestão (não entra na lista; o registro fica para a fila) |
| GET | `/api/bairros/limite?uf=XX&cidade=...&bairro=...` | Polígono do limite do bairro (OpenStreetMap, cache 30 dias). 200 `{ geojson: { type: 'Polygon' \| 'MultiPolygon', coordinates } }`; sem limite no OSM → **404** `{ code: "limite_nao_encontrado" }` (o PWA desenha um círculo aproximado); fontes externas fora → **502** `{ code: "limite_indisponivel" }` |
| GET | `/api/push/vapid-public-key` | Chave **pública** VAPID para o PWA criar a inscrição push. Sem VAPID configurado responde **503** `{ code: "push_not_configured" }` |
| POST | `/api/push/subscribe` | Inscreve o aparelho/navegador para alertas da cidade. Body: `{ subscription: { endpoint, keys: { p256dh, auth } }, uf, cidade, bairro?, lang? }` + identidade (`{ localId }` ou `{ googleSub, idToken }` — Google sem token válido → **401**). 201 na primeira inscrição, 200 ao atualizar. `uf`/`cidade` obrigatórios |
| POST | `/api/alerts/forecast-check` | Checa a previsão do Open-Meteo e dispara o alerta de temporal forte (ver seção acima). Sem corpo, checa todas as cidades com inscritos; com `{ uf, cidade, lat?, lng? }`, só essa cidade. Com `ALERT_CHECK_SECRET`, exige o header `X-Climabr-Alert-Secret`. Fixture `forecast` no corpo só vale com `ALLOW_FORECAST_FIXTURE=1` ou `NODE_ENV=test` (teste local) |
| GET | `/api/alerts/forecast?uf=XX&cidade=...` | Últimos alertas de previsão emitidos (até 50; `?limit=` menor). Leitura pública, só uf/cidade/tipo/hora |

### Tipos de reporte permitidos

`Sol`, `Chuva`, `Temporal`, `Granizo`, `Ventania`, `Tremor`, `Deslizamento`, `Nublado`, `Nevoeiro`, `Geada`, `Neve`, `Calor Extremo`, `Frio Intenso`, `Alagamento`, `Raios`, `Tornado`, `Seca` (17 tipos; o PWA envia `Ensolarado` como `Sol`).

### Regras de validação

- **Reporte:** tipo precisa estar na lista; `uf`, `cidade` e `bairro` são obrigatórios (bairro: 2 a 80 caracteres); `lat`/`lng` precisam estar dentro da cidade informada (reverse geocode via Nominatim no servidor — cidade/UF divergentes recusam com **422**; bairro divergente ou Nominatim fora do ar aceita com `validated: false`). Se não der para geocodificar, o reporte é aceito mas marcado como `validated: false`. A localização nunca é inventada. Bairro digitado ("Outro") é aceito e marcado `bairroCustom: true`.
- **Voto:** um voto por usuário por reporte; votar novamente atualiza o voto em vez de duplicar. **1 voto a cada 30 minutos no app todo:** o último voto do usuário em qualquer reporte bloqueia um novo voto por 30 min (HTTP 429 com `retryAfterSeconds`, `retryAfterMinutes` e `nextVoteAt`). A resposta de sucesso traz `confirmo`, `fake`, `total` e `pctConfirmado`.
- **Bairros:** vêm da Overpass API (OpenStreetMap), filtrados para dentro do limite administrativo da cidade, sem duplicados e sem nomes genéricos (`Unnamed`, nomes com menos de 3 caracteres). Se a fonte externa falhar, o cache é retornado; sem cache, a resposta é lista vazia com erro claro — bairros nunca são inventados.
- **Auth:** o token do Google é validado no servidor conferindo `aud` (o Client ID do `.env`), `iss` e `exp` — no cadastro **e em cada reporte, voto e denúncia**. Token inválido/ausente para usuário Google retorna 401 e nada é gravado. Usuários manuais/locais (`localId`) não têm token para validar: um id local pode ser forjado por qualquer cliente — brecha conhecida; o login Google é o único caminho com identidade verificada.
- **Moderação:** 1 denúncia por usuário por reporte; reporte com 5+ votos Fake **e** menos de 30% de confirmação fica oculto da listagem pública (`hidden: true`), mas continua no banco.
- **Push:** reporte com **≥ 3 votos Confirmo e ≥ 70% de confirmação** dispara **um único** push para as inscrições da mesma cidade (mesmo bairro primeiro na ordem de envio); o reporte é marcado `notified = 1` para não reenviar. Inscrições com erro 410/404 são apagadas. Sem chaves VAPID, o envio é ignorado e nada quebra.

### Validade dos reportes (6h) — 09/12

- **Prazo fixo: 6 horas a partir da criação, igual para todos os tipos** (um temporal curto e uma seca longa têm a mesma validade; prazos por tipo seriam um refinamento futuro). Todo reporte nasce com `expiresAt = createdAt + 6h` (colunas `reports.status`, `expires_at`, `substituido_por`; migração automática no `init()` preenche `expires_at = created_at + 6h` em bancos antigos).
- **Expiração:** passado o prazo, o reporte some da listagem pública (`GET /api/reports`) e do mapa sozinho — o backend marca os vencidos como `status = 'expirado'` antes de listar (marcação preguiçosa) e só devolve os `'ativo'`. **O registro nunca é apagado do banco**; consulte com `?status=expirado|substituido|todos`. Votar num reporte expirado responde **410** `report_expired`. O PWA aplica o mesmo filtro de 6h aos reportes locais (localStorage) e mostra no card a idade e o tempo restante ("há 2 h • expira em 4 h", em PT/EN/ES).
- **Substituição:** quando um reporte novo é **confirmado** — "confirmado" = cruzar o **mesmo limiar do push (≥ 3 Confirmo E ≥ 70% de confirmação)**; o primeiro voto Confirmo sozinho NÃO substitui — os reportes ativos mais antigos do **mesmo bairro** (uf+cidade+bairro) e de **tipo diferente** passam a `status = 'substituido'` (`substituido_por` = id do reporte novo) e somem da lista/mapa. Reporte novo do **mesmo tipo** não substitui: apenas reforça o existente — o marcador do bairro agrega os votos por tipo, então continua um só marcador por bairro. Votar num reporte substituído responde **410** `report_substituido`.
- **Reporte-semente:** o exemplo local do PWA (Temporal, São Paulo/Centro, 12/1) **não foi apagado do código** — ganhou `createdAt` na primeira abertura do app e vale 6h a partir daí; seeds antigos já salvos sem `createdAt` são tratados como expirados (não dá para saber a idade) e somem da lista/mapa. O seed nunca vai para o backend.

### Ranking e selo "Colaborador Verificado" — 09/12

- **"Confirmado" = o mesmo limiar do push e da substituição: ≥ 3 votos Confirmo E ≥ 70% de confirmação.** 1 Confirmo e 0 Fake (100%) NÃO basta — faltam os 3 Confirmo. 3 Confirmo e 2 Fake (60%) também NÃO é.
- **Selo "Colaborador Verificado": ≥ 5 reportes confirmados** (no app todo, não só numa cidade). O cálculo é feito **no servidor** (nunca confia no cliente) e sai junto com os reportes (`GET /api/reports` → `autor: { nome, confirmados, verificado }`) e com o ranking de colaboradores (`verificado`). O PWA mostra o selo junto ao nome do autor no card do reporte e no ranking.
- **O ranking é histórico:** conta reportes confirmados de **todos os status** (`ativo`, `expirado`, `substituido`) — a confirmação é um fato histórico; senão o ranking esvaziaria a cada 6h (validade) e a cada substituição. Reportes ocultos pela moderação nunca são confirmados (o limiar exige ≥ 70%, a ocultação exige < 30%), então não entram.
- **Privacidade — só o nome de exibição:** o ranking e o card mostram o nome do perfil Google (guardado em `users.name` no login) ou o nome do cadastro manual (guardado em `users.name` quando o app o envia junto com o `localId`). Sem nome guardado, mostra um identificador parcial (`Usuário ••••abcd`, últimos 4 caracteres da chave local, ou `Usuário Google ••••abcd`). **Nunca** saem e-mail, `google_sub` completo, `localId` completo ou telefone. Teste: `node scripts/test-ranking.js` (banco de teste em `/tmp`, 101 checks).
- **PWA:** seção "Ranking" na sidebar, com abas Bairros / Colaboradores e filtro por cidade atual (ou estado) / Geral; textos em PT/EN/ES. Sem backend configurado, a seção não aparece.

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
| `VAPID_PUBLIC_KEY` | Chave pública VAPID (Web Push). Sem ela (ou sem a privada), o push fica desativado e `GET /api/push/vapid-public-key` responde 503 |
| `VAPID_PRIVATE_KEY` | Chave privada VAPID — **segredo**: só em variável de ambiente (Render) ou no arquivo local `.vapid-keys.txt`. Nunca no GitHub, no código ou neste README |
| `VAPID_SUBJECT` | Contato do remetente do push (padrão: `mailto:suporte@climabr.app`) |
| `ALERT_CHECK_SECRET` | Segredo opcional de `POST /api/alerts/forecast-check` (header `X-Climabr-Alert-Secret`). Sem ele, a rota é aberta — configure em produção quando houver agendador |
| `ALLOW_FORECAST_FIXTURE` | `1` só para teste local: aceita uma previsão de mentira (`forecast`) no corpo da checagem. Nunca em produção |
