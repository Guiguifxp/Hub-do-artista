/**
 * Bridge HTTP do WhatsApp (Baileys).
 *
 * Por que existe: o Baileys mantém um socket persistente, incompatível com funções
 * serverless da Vercel. Então o socket vive neste processo e o back-end fala com ele
 * por HTTP (`POST /send`), via `notificationService.sendWhatsAppNotification`.
 *
 * Endpoints:
 *   GET  /health  → 200 { status: 'ok', connected, qrPending }        (público)
 *   GET  /qr      → 200 { pending, qr, terminal }                     (Bearer)
 *   POST /send    → 200 { ok: true, to, jid, messageId } | 500        (Bearer)
 *
 * Segurança: todas as rotas sensíveis exigem `Authorization: Bearer <WHATSAPP_BRIDGE_SECRET>`.
 * Sem o segredo definido no env, a bridge recusa os envios (401).
 */
import express from 'express';
import crypto from 'node:crypto';
import qrcode from 'qrcode-terminal';
import {
  iniciarConexao,
  enviarMensagem,
  estaConectado,
  obterQrPendente,
  obterDirAuth,
} from './whatsappBaileys.js';

const PORTA_PADRAO = 3001;

const lerSegredo = () => String(process.env.WHATSAPP_BRIDGE_SECRET || '').trim();

/**
 * Compara o header Authorization com o segredo esperado em tempo constante.
 * @param {import('express').Request} req
 * @returns {boolean}
 */
function autorizado(req) {
  const segredo = lerSegredo();
  if (!segredo) return false;

  const esperado = Buffer.from(`Bearer ${segredo}`);
  const recebido = Buffer.from(String(req.get('authorization') || ''));

  if (esperado.length !== recebido.length) return false;
  return crypto.timingSafeEqual(esperado, recebido);
}

/** Middleware de autenticação por Bearer token. */
function exigirSegredo(req, res, next) {
  if (!autorizado(req)) {
    return res.status(401).json({ ok: false, error: 'Não autorizado' });
  }
  return next();
}

/**
 * Cria a aplicação Express da bridge (sem abrir porta — facilita testes).
 * @returns {import('express').Express}
 */
export function criarAppBridge() {
  const app = express();

  app.disable('x-powered-by');
  app.use(express.json({ limit: '1mb' }));

  // Healthcheck público (útil para monitoramento do host sempre-ligado)
  app.get('/health', (req, res) => {
    res.status(200).json({
      status: 'ok',
      connected: estaConectado(),
      qrPending: Boolean(obterQrPendente()),
    });
  });

  // QR Code pendente em texto (para hosts sem acesso fácil ao terminal)
  app.get('/qr', exigirSegredo, (req, res) => {
    const qr = obterQrPendente();

    if (!qr) {
      return res.status(200).json({
        pending: false,
        connected: estaConectado(),
        qr: null,
        terminal: null,
        hint: estaConectado()
          ? 'Sessão já autenticada — nenhum QR pendente.'
          : 'Nenhum QR pendente agora. Reinicie a bridge e escaneie o QR em até ~20s.',
      });
    }

    let terminal = '';
    qrcode.generate(qr, { small: true }, (saida) => {
      terminal = saida;
    });

    return res.status(200).json({ pending: true, connected: false, qr, terminal });
  });

  // Envio de mensagem (chamado pelo notificationService do back-end)
  app.post('/send', exigirSegredo, async (req, res) => {
    const { to, message } = req.body || {};

    if (!to || !message) {
      return res.status(400).json({ ok: false, error: 'Campos "to" e "message" são obrigatórios' });
    }

    if (!estaConectado()) {
      return res.status(503).json({
        ok: false,
        error: 'WhatsApp não conectado. Escaneie o QR Code no terminal da bridge e tente novamente.',
      });
    }

    try {
      const { jid, id } = await enviarMensagem(to, message);
      return res.status(200).json({ ok: true, to, jid, messageId: id });
    } catch (erro) {
      console.error('[bridge] Erro ao enviar mensagem:', erro?.message || erro);
      return res.status(500).json({ ok: false, error: erro?.message || 'Falha ao enviar a mensagem' });
    }
  });

  // 404 e handler de erro (JSON, igual ao restante do back-end)
  app.use((req, res) => {
    res.status(404).json({ ok: false, error: 'Rota não encontrada na bridge de WhatsApp' });
  });

  // eslint-disable-next-line no-unused-vars
  app.use((erro, req, res, next) => {
    console.error('[bridge] Erro não tratado:', erro?.message || erro);
    res.status(500).json({ ok: false, error: 'Erro interno na bridge de WhatsApp' });
  });

  return app;
}

/**
 * Sobe a bridge e conecta o Baileys (imprime o QR Code no terminal).
 * @param {{ porta?: number }} [opcoes]
 * @returns {{ app: import('express').Express, server: import('node:http').Server }}
 */
export function iniciarBridgeServer({ porta } = {}) {
  const portaFinal = Number(porta ?? process.env.WHATSAPP_BRIDGE_PORT ?? PORTA_PADRAO);
  const app = criarAppBridge();

  if (!lerSegredo()) {
    console.warn(
      '[bridge] ⚠️ WHATSAPP_BRIDGE_SECRET não definido: /send e /qr responderão 401 até configurar.'
    );
  }

  const server = app.listen(portaFinal, () => {
    console.log(`[bridge] WhatsApp bridge ouvindo em http://localhost:${portaFinal}`);
    console.log(`[bridge] Sessão Baileys em: ${obterDirAuth()}`);
    console.log('[bridge] Healthcheck: GET /health | Envio: POST /send');
  });

  iniciarConexao().catch((erro) => {
    console.error('[bridge] Falha ao conectar no WhatsApp:', erro?.message || erro);
  });

  return { app, server };
}

export default { criarAppBridge, iniciarBridgeServer };
