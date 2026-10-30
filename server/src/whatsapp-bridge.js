/**
 * Ponto de entrada da bridge de WhatsApp (Baileys).
 *
 * Uso: `node server/src/whatsapp-bridge.js` (a partir da raiz do repositório)
 *      `npm run whatsapp:bridge` (mesmo comando, atalho no package.json)
 *
 * O que acontece ao subir:
 *   1. Carrega `server/.env` (WHATSAPP_BRIDGE_PORT, WHATSAPP_BRIDGE_SECRET, BAILEYS_AUTH_DIR);
 *   2. Conecta o Baileys e imprime o QR Code no terminal (ler uma única vez);
 *   3. Expõe GET /health, GET /qr e POST /send em http://localhost:<porta>.
 *
 * Este processo NÃO vai para a Vercel: serverless não mantém socket. Em produção,
 * precisa de um host sempre ligado (Railway/Render/VPS/Raspberry Pi).
 */
import dotenv from 'dotenv';
import { fileURLToPath } from 'node:url';

// server/.env primeiro (independente do cwd); depois o .env da raiz, sem sobrescrever
dotenv.config({ path: fileURLToPath(new URL('../.env', import.meta.url)) });
dotenv.config();

const { iniciarBridgeServer } = await import('./services/whatsappBridgeServer.js');
const { desconectar } = await import('./services/whatsappBaileys.js');

iniciarBridgeServer();

// Encerramento limpo do socket Baileys (evita sessão pendurada no celular)
const encerrar = async (sinal) => {
  console.log(`\n[bridge] Recebido ${sinal}. Encerrando a bridge...`);
  try {
    await desconectar();
  } finally {
    process.exit(0);
  }
};

process.on('SIGINT', () => encerrar('SIGINT'));
process.on('SIGTERM', () => encerrar('SIGTERM'));
