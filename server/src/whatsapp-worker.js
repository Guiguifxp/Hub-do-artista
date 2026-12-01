/**
 * Worker externo de WhatsApp (Baileys + Fila no Supabase).
 *
 * Uso: `node server/src/whatsapp-worker.js` (a partir da raiz do repositório)
 *      `npm run whatsapp:worker`
 *
 * O que faz:
 *   1. Expõe GET /health (e GET /) para health-check e keep-alive (ex.: Render Free);
 *   2. Conecta o Baileys salvando a sessão na tabela `whatsapp_sessao` do Supabase;
 *   3. Escuta a tabela `fila_notificacoes` (Realtime + polling) e envia mensagens
 *      confirmando ACK real e atualizando `solicitacoes_agendamento`.
 */
import http from 'node:http';
import dotenv from 'dotenv';
import { fileURLToPath } from 'node:url';

dotenv.config({ path: fileURLToPath(new URL('../.env', import.meta.url)) });
dotenv.config();

const { iniciarConexao, desconectar, estaConectado } = await import('./services/whatsappBaileys.js');
const { iniciarWorkerFila } = await import('./services/whatsappQueueWorker.js');

const porta = Number(process.env.PORT || process.env.WHATSAPP_WORKER_PORT || 10000);

const servidorHealth = http.createServer((req, res) => {
  if (req.method === 'GET' && (req.url === '/' || req.url === '/health')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        ok: true,
        servico: 'hub-do-artista-whatsapp-worker',
        whatsappConectado: estaConectado(),
      })
    );
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Não encontrado' }));
});

servidorHealth.listen(porta, () => {
  console.log(`[worker] Health-check ativo em http://0.0.0.0:${porta}/health`);
});

iniciarConexao().catch((erro) => {
  console.error('[worker] Erro ao iniciar conexão Baileys:', erro?.message || erro);
});

const workerFila = iniciarWorkerFila();

const encerrar = async (sinal) => {
  console.log(`\n[worker] Recebido ${sinal}. Encerrando...`);
  try {
    await workerFila.parar();
    await desconectar();
    servidorHealth.close();
  } finally {
    process.exit(0);
  }
};

process.on('SIGINT', () => encerrar('SIGINT'));
process.on('SIGTERM', () => encerrar('SIGTERM'));
