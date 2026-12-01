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
 *   POST /send    → contrato abaixo                                    (Bearer)
 *   POST /desvincular → 200 { ok, logoutRemoto }  desvincula a sessão (Bearer ou token da página)
 *
 * CONTRATO do POST /send (corpo { to, message }):
 *   - 200 `{ ok: true,  confirmado: true,  status, statusNome, to, jid, messageId }`
 *       → mensagem confirmada pelo WhatsApp (status >= SERVER_ACK, normalmente
 *         SERVER_ACK(2) ou DELIVERY_ACK(3)). Só nesse caso o caller deve marcar
 *         `notificacao_whatsapp_enviada = true`.
 *   - 502 `{ ok: false, confirmado: false, status, statusNome, to, jid, messageId, error }`
 *       → a mensagem foi aceita localmente mas NÃO houve confirmação do servidor dentro do
 *         timeout (status PENDING/desconhecido). NÃO é sucesso: o caller deve tratar como
 *         falha e cair no fallback de e-mail.
 *   - 400 campos faltando · 401 segredo ausente/errado · 503 WhatsApp desconectado
 *     · 500 erro inesperado no envio.
 *
 * Segurança: todas as rotas sensíveis exigem `Authorization: Bearer <WHATSAPP_BRIDGE_SECRET>`.
 * Sem o segredo definido no env, a bridge recusa os envios (401).
 */
import express from 'express';
import crypto from 'node:crypto';
import qrcode from 'qrcode-terminal';
import QRCode from 'qrcode';
import {
  iniciarConexao,
  enviarMensagemConfirmada,
  solicitarCodigoPareamento,
  estaConectado,
  obterQrPendente,
  obterDirAuth,
  desvincular,
} from './whatsappBaileys.js';

const PORTA_PADRAO = 3001;

/** Tempo máximo esperando SERVER_ACK/DELIVERY_ACK antes de responder 502. */
const TIMEOUT_CONFIRMACAO_PADRAO_MS = 20_000;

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

/** Token vindo de `?token=` (usado pela página do QR, que não envia headers).
 *  Usa um token só de leitura de QR (`WHATSAPP_QR_PAGE_TOKEN`), separado do segredo
 *  da API, para que o link da página não dê poder de enviar mensagens. */
function tokenNaQueryConfere(req) {
  const esperadoStr = String(process.env.WHATSAPP_QR_PAGE_TOKEN || '').trim();
  if (!esperadoStr) return false;

  const recebido = String(req.query?.token || '');
  const esperado = Buffer.from(esperadoStr);
  const atual = Buffer.from(recebido);

  if (esperado.length !== atual.length) return false;
  return crypto.timingSafeEqual(esperado, atual);
}

/** Autoriza /qr.png por header Bearer (API) ou pelo token da página. */
function autorizadoQr(req) {
  return autorizado(req) || tokenNaQueryConfere(req);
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

  // QR atual como PNG (sem cache): a página abaixo recarrega esta imagem a cada 3s
  app.get('/qr.png', async (req, res) => {
    if (!autorizadoQr(req)) {
      return res.status(401).json({ ok: false, error: 'Não autorizado' });
    }

    if (estaConectado()) {
      return res.status(409).json({ ok: false, error: 'WhatsApp já conectado' });
    }

    const qr = obterQrPendente();
    if (!qr) {
      return res.status(404).json({ ok: false, error: 'Nenhum QR pendente' });
    }

    try {
      const png = await QRCode.toBuffer(qr, { type: 'png', width: 420, margin: 2 });
      res.set('Cache-Control', 'no-store, max-age=0');
      res.type('png').send(png);
    } catch (erro) {
      console.error('[bridge] Falha ao renderizar o QR:', erro?.message || erro);
      res.status(500).json({ ok: false, error: 'Falha ao renderizar o QR' });
    }
  });

  // Página que mostra o QR sempre atualizado (o QR do Baileys muda sozinho)
  app.get('/qr-page', (req, res) => {
    if (!tokenNaQueryConfere(req)) {
      return res.status(401).send('Não autorizado');
    }

    const token = encodeURIComponent(String(req.query.token));
    res.set('Cache-Control', 'no-store, max-age=0').type('html').send(`<!doctype html>
<html lang="pt-BR"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Conectar WhatsApp</title>
<style>
 body{font-family:system-ui,sans-serif;background:#0b141a;color:#e9edef;margin:0;display:grid;place-items:center;min-height:100vh}
 main{text-align:center;padding:24px;max-width:520px}
 img{width:360px;max-width:90vw;background:#fff;padding:12px;border-radius:12px}
 p{color:#8696a0;line-height:1.45;font-size:15px}
 .ok{color:#25d366;font-weight:600}
 button{margin-top:18px;background:#1f2c33;color:#e9edef;border:1px solid #2a3942;border-radius:8px;padding:8px 14px;font-size:14px;cursor:pointer}
 button:disabled{opacity:.5;cursor:wait}
</style></head><body><main>
<h1>Conectar WhatsApp</h1>
<p>WhatsApp → Configurações → Aparelhos conectados → Conectar um aparelho</p>
<img id="qr" alt="QR do WhatsApp">
<p id="status">Carregando QR…</p>
<p>Esta imagem se atualiza sozinha. Se aparecer “Couldn’t link device”, volte a esta página e escaneie o QR atual.</p>
<button id="desvincular" type="button">Desvincular WhatsApp</button>
<p>Use ao trocar de número: remove a sessão atual e gera um novo QR.</p>
<script>
 const img = document.getElementById('qr');
 const status = document.getElementById('status');
 const botao = document.getElementById('desvincular');
 const token = ${JSON.stringify(token)};
 botao.addEventListener('click', async () => {
   if (!confirm('Desvincular o WhatsApp atual? A sessão deste número será removida e um novo QR será gerado para o próximo número.')) return;
   botao.disabled = true;
   status.textContent = 'Desvinculando…'; status.className = '';
   try {
     const r = await fetch('desvincular?token=' + token, { method: 'POST', cache: 'no-store' });
     const j = await r.json();
     if (!r.ok || !j.ok) throw new Error(j.error || ('HTTP ' + r.status));
     status.textContent = 'Sessão desvinculada. Gerando novo QR…';
   } catch (e) {
     status.textContent = 'Falha ao desvincular: ' + e.message;
   } finally {
     botao.disabled = false;
   }
 });
 async function atualizar(){
   try{
     const r = await fetch('qr-page-check?token=' + token, {cache:'no-store'});
     const j = await r.json();
     if (j.connected){ status.textContent = 'WhatsApp conectado ✓'; status.className='ok'; return; }
   }catch(e){}
   img.src = 'qr.png?token=' + token + '&t=' + Date.now();
   status.textContent = 'QR atualizado às ' + new Date().toLocaleTimeString();
 }
 atualizar(); setInterval(atualizar, 3000);
</script>
</main></body></html>`);
  });

  // Estado usado pela página (conectado ou não)
  app.get('/qr-page-check', (req, res) => {
    if (!tokenNaQueryConfere(req)) {
      return res.status(401).json({ ok: false, error: 'Não autorizado' });
    }
    res.set('Cache-Control', 'no-store, max-age=0');
    res.json({ ok: true, connected: estaConectado(), qrPending: Boolean(obterQrPendente()) });
  });

  // Pareamento por código (alternativa ao QR, que expira em ~20s)
  // POST /pair { phone } → { ok, code, hint }  (Bearer)
  app.post('/pair', exigirSegredo, async (req, res) => {
    const { phone } = req.body || {};

    if (!phone) {
      return res.status(400).json({ ok: false, error: 'Campo "phone" é obrigatório (DDD + número)' });
    }

    if (estaConectado()) {
      return res.status(409).json({ ok: false, error: 'WhatsApp já está conectado — não é necessário parear' });
    }

    try {
      const code = await solicitarCodigoPareamento(phone);

      return res.status(200).json({
        ok: true,
        code,
        hint:
          'No celular: WhatsApp → Configurações → Aparelhos conectados → ' +
          'Conectar um aparelho → Conectar com número de telefone. Digite o código exibido.',
      });
    } catch (erro) {
      console.error('[bridge] Erro ao gerar código de pareamento:', erro?.message || erro);
      return res.status(500).json({ ok: false, error: erro?.message || 'Falha ao gerar o código' });
    }
  });

  // Desvincular a sessão atual (troca de número): logout remoto + limpeza + novo QR.
  // Aceita Bearer (API) ou o token da página do QR (mesmo nível da página que o usa).
  app.post('/desvincular', async (req, res) => {
    if (!autorizadoQr(req)) {
      return res.status(401).json({ ok: false, error: 'Não autorizado' });
    }

    try {
      const resultado = await desvincular();
      return res.status(200).json({
        ok: true,
        ...resultado,
        hint: 'Sessão desvinculada. Um novo QR será gerado em alguns segundos; a página atualiza sozinha.',
      });
    } catch (erro) {
      console.error('[bridge] Erro ao desvincular a sessão:', erro?.message || erro);
      return res.status(500).json({ ok: false, error: erro?.message || 'Falha ao desvincular' });
    }
  });

  // Envio de mensagem (chamado pelo notificationService do back-end)
  // Contrato documentado no topo do arquivo: 200 só com `confirmado: true`.
  app.post('/send', exigirSegredo, async (req, res) => {
    const { to, message } = req.body || {};

    if (!to || !message) {
      return res.status(400).json({ ok: false, confirmado: false, error: 'Campos "to" e "message" são obrigatórios' });
    }

    if (!estaConectado()) {
      return res.status(503).json({
        ok: false,
        confirmado: false,
        error: 'WhatsApp não conectado. Escaneie o QR Code no terminal da bridge e tente novamente.',
      });
    }

    const timeoutMs = Number(process.env.WHATSAPP_CONFIRMACAO_TIMEOUT_MS) || TIMEOUT_CONFIRMACAO_PADRAO_MS;

    try {
      // enviarMensagemConfirmada resolve o jid real (onWhatsApp) e espera SERVER_ACK/DELIVERY_ACK
      const resultado = await enviarMensagemConfirmada(to, message, { timeoutMs });

      const base = {
        to,
        jid: resultado.jid,
        messageId: resultado.id,
        status: resultado.status,
        statusNome: resultado.statusNome,
        eventos: resultado.eventos,
      };

      if (!resultado.confirmado) {
        console.warn(
          `[bridge] Mensagem para ${resultado.jid} NÃO confirmada em ${timeoutMs}ms ` +
            `(status: ${resultado.statusNome ?? 'nenhum'})`
        );
        return res.status(502).json({
          ...base,
          ok: false,
          confirmado: false,
          error: 'Mensagem não confirmada pelo servidor do WhatsApp (sem SERVER_ACK/DELIVERY_ACK no prazo)',
        });
      }

      return res.status(200).json({ ...base, ok: true, confirmado: true });
    } catch (erro) {
      console.error('[bridge] Erro ao enviar mensagem:', erro?.message || erro);
      return res.status(500).json({
        ok: false,
        confirmado: false,
        error: erro?.message || 'Falha ao enviar a mensagem',
      });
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
