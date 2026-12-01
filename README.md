# Hub do Artista — edição local com WhatsApp Baileys

Esta pasta é a branch `hub-do-artista-baileys-local`, criada a partir do commit
`9b61932` (antes da migração para a fila/worker externo). Ela mantém o backend
Express local e a bridge persistente Baileys. A pasta original e a branch
`test-development` não foram alteradas.

## Requisitos

- Node.js 24 (versão indicada por `.nvmrc`)
- npm
- Acesso ao projeto Supabase e suas chaves, configuradas **somente no servidor**
- Para a sessão WhatsApp, o servidor precisa permanecer ligado

## Preparar o backend e a bridge

Na raiz deste projeto:

```sh
npm install
cp server/.env.example server/.env
```

Edite `server/.env` e configure pelo menos:

```dotenv
PORT=3000
SUPABASE_URL=https://<project-ref>.supabase.co
SUPABASE_SERVICE_ROLE_KEY=<chave-secreta-do-servidor>
CLIENT_URL=http://localhost:5173
WHATSAPP_BRIDGE_PORT=3001
WHATSAPP_BRIDGE_SECRET=<segredo-longo-aleatorio>
WHATSAPP_BRIDGE_URL=http://127.0.0.1:3001
BAILEYS_AUTH_DIR=./server/.baileys_auth
```

Use uma chave Supabase de servidor (`service_role`/`sb_secret_`), nunca a chave
secreta no frontend. O arquivo `.env` não deve ser enviado ao Git.

Terminal 1 — backend local:

```sh
npm --prefix server install
npm --prefix server run dev
```

Terminal 2 — bridge WhatsApp:

```sh
npm run whatsapp:bridge
```

Leia o QR code exibido no terminal pelo WhatsApp do aparelho que ficará conectado.
Na primeira conexão, a sessão é gravada localmente; preserve a pasta de autenticação
Baileys para não precisar parear novamente. Proteja essa pasta como credencial: quem
tiver acesso a ela pode controlar a sessão vinculada.

## Frontend local

```sh
cp client/.env.example client/.env
```

Preencha `VITE_SUPABASE_URL` e `VITE_SUPABASE_ANON_KEY` no `client/.env`. Para uso
local, o Vite encaminha `/api` para `http://localhost:3000`:

```sh
npm --prefix client install
npm --prefix client run dev -- --host 0.0.0.0
```

## Vercel + servidor Umbrel (etapa posterior)

O Vercel não consegue chamar `localhost` do servidor. O backend da Vercel precisará
de um endereço HTTPS alcançável pelo servidor e de `WHATSAPP_BRIDGE_URL` apontando
para a bridge. **Não exponha a porta 3001 diretamente à internet.** Antes de conectar
o Cloudflare Tunnel, revisar autenticação, rotas públicas, CORS e limites de acesso;
o token da bridge deve permanecer apenas no backend, nunca em variável `VITE_*`.

Esta preparação não cria túnel, não abre portas, não configura o Supabase nem inicia
o pareamento do WhatsApp.
