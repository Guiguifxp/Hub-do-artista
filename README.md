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

## Container persistente da bridge no Umbrel/Dockge

Os arquivos `Dockerfile.whatsapp` e `compose.whatsapp.yaml` empacotam somente a
bridge. A sessão Baileys fica em um volume Docker nomeado, e o container reinicia
automaticamente. A porta está vinculada por padrão a `127.0.0.1`, não à rede toda.

Crie uma pasta de stack chamada `hub-do-artista-baileys`, coloque nela o clone desta
branch e os arquivos acima, e crie nessa mesma pasta um `.env` local (não versionado):

```dotenv
WHATSAPP_BRIDGE_SECRET=<segredo-aleatorio-longo>
WHATSAPP_BIND_IP=127.0.0.1
```

No Dockge, carregue `compose.whatsapp.yaml` como arquivo Compose da stack, faça build
e inicie. Consulte os logs para o QR na primeira conexão. Não use a mesma sessão
Baileys em dois containers ao mesmo tempo.

**Não configure Vercel nem Cloudflare Tunnel apontando para `/send` ainda.** A bridge
usa um Bearer secret, mas publicar `/send` sem uma camada de acesso apropriada deixa
qualquer pessoa que obtenha o token capaz de enviar mensagens pelo WhatsApp conectado.
Antes da integração remota, precisamos definir a autenticação do endpoint Vercel e
Cloudflare Access/service token (ou mecanismo equivalente), limitar origens e rotas,
e guardar todos os segredos apenas no backend.

## Trocar o número do WhatsApp (entrega para outro cliente)

Na página "Conectar WhatsApp" (a mesma do QR ao vivo), há o botão
**Desvincular WhatsApp**: ele faz logout da sessão atual (o aparelho sai da lista de
"Aparelhos conectados" do número antigo), apaga as credenciais locais e gera um novo
QR em alguns segundos — então basta parear o novo número, pelo QR ou por
`POST /pair` (código numérico).

Alternativa equivalente no celular: WhatsApp → Configurações → Aparelhos conectados →
selecionar a bridge → Desconectar; a bridge gera novo QR sozinha ao perceber o logout.
O mesmo endpoint está disponível por API: `POST /desvincular` com o Bearer secret.
