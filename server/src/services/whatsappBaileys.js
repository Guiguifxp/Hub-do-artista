/**
 * Cliente Baileys (WhatsApp Web não-oficial) — mantém o socket vivo e envia mensagens.
 *
 * Por que existe: a API oficial do WhatsApp (Cloud API) exige número empresarial e
 * aprovação da Meta. O Baileys pareia a CONTA PESSOAL do usuário lendo um QR Code
 * (igual ao WhatsApp Web), então precisa de um processo sempre ligado — por isso roda
 * na bridge local (`server/src/whatsapp-bridge.js`) e NUNCA na Vercel (serverless).
 *
 * Sessão: persistida em disco via `useMultiFileAuthState`, então o QR é lido UMA vez.
 * O diretório padrão é `server/.baileys_auth` (resolvido a partir DESTE arquivo, para
 * funcionar igual rodando a partir da raiz ou de dentro de `server/`).
 * Pode ser sobrescrito com a env `BAILEYS_AUTH_DIR`.
 *
 * ⚠️ Baileys usa o protocolo NÃO-OFICIAL do WhatsApp Web: há risco (baixo, mas real)
 * de banimento da conta. Prefira um número secundário para testes.
 */
import {
  makeWASocket,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  DisconnectReason,
  Browsers,
} from '@whiskeysockets/baileys';
import qrcode from 'qrcode-terminal';
import { fileURLToPath } from 'node:url';

/** server/.baileys_auth (independente do cwd) */
const DIR_AUTH_PADRAO = fileURLToPath(new URL('../../.baileys_auth', import.meta.url));

const dirAuth = () => process.env.BAILEYS_AUTH_DIR?.trim() || DIR_AUTH_PADRAO;

let sock = null;
let conectado = false;
let iniciando = null; // Promise da conexão em andamento (evita sockets duplicados)
let ultimoQr = null;
let encerrando = false;
const aguardandoConexao = new Set();

/**
 * Normaliza um número de WhatsApp brasileiro para o formato do jid.
 * - remove tudo que não for dígito;
 * - remove zeros à esquerda;
 * - aceita com ou sem o código do país (55), sem duplicar o prefixo;
 * - número com 10 dígitos (DDD + telefone sem o 9) recebe o 9 após o DDD;
 * - retorna sempre 55 + DDD + 9 dígitos (13 dígitos).
 * @param {string|number} numero
 * @returns {string}
 */
export function normalizarWhatsapp(numero) {
  let digitos = String(numero ?? '').replace(/\D/g, '');
  if (!digitos) {
    throw new Error('Número de WhatsApp inválido (nenhum dígito encontrado)');
  }

  // Zeros à esquerda (ex.: 011999999999) não fazem parte do número
  digitos = digitos.replace(/^0+/, '');

  // Já veio com o código do país? (55 + DDD + número = 12 ou 13 dígitos)
  const temCodigoPais = digitos.startsWith('55') && digitos.length >= 12;
  let nacional = temCodigoPais ? digitos.slice(2) : digitos;

  if (nacional.length === 10) {
    // DDD (2) + 8 dígitos: insere o 9º dígito do celular
    nacional = `${nacional.slice(0, 2)}9${nacional.slice(2)}`;
  }

  if (nacional.length !== 11) {
    throw new Error(
      `Número de WhatsApp inválido: "${numero}". Use DDD + número (ex.: 11999999999) ou 55 + DDD + número (ex.: 5511999999999).`
    );
  }

  return `55${nacional}`;
}

/**
 * Monta o jid do WhatsApp (`<numero>@s.whatsapp.net`).
 * @param {string|number} numero
 * @returns {string}
 */
export function jidDoWhatsapp(numero) {
  return `${normalizarWhatsapp(numero)}@s.whatsapp.net`;
}

/** @returns {boolean} true quando o socket está aberto e autenticado */
export function estaConectado() {
  return conectado && Boolean(sock);
}

/** @returns {string|null} QR Code pendente de leitura (texto bruto do Baileys) */
export function obterQrPendente() {
  return ultimoQr;
}

/** Diretório da sessão em uso (útil para logs/diagnóstico) */
export function obterDirAuth() {
  return dirAuth();
}

function liberarAguardando() {
  for (const resolver of aguardandoConexao) resolver();
  aguardandoConexao.clear();
}

function imprimirQr(qr) {
  ultimoQr = qr;
  console.log('\n📱 Escaneie o QR Code abaixo no celular:');
  console.log('   WhatsApp → Configurações → Aparelhos conectados → Conectar aparelho\n');
  qrcode.generate(qr, { small: true });
  console.log('\n(O QR expira em ~20s. Se expirar, outro será impresso automaticamente.)\n');
}

/**
 * Abre o socket Baileys (ou reaproveita o existente).
 * @param {{ onQr?: (qr: string) => void, onConectado?: (sock: object) => void }} [opcoes]
 * @returns {Promise<object>} socket Baileys
 */
export function iniciarConexao({ onQr, onConectado } = {}) {
  if (conectado && sock) return Promise.resolve(sock);
  if (iniciando) return iniciando;

  iniciando = (async () => {
    const { state, saveCreds } = await useMultiFileAuthState(dirAuth());

    // Buscar a versão do WhatsApp Web é opcional: se a rede falhar, o Baileys usa a default
    let version = undefined;
    try {
      ({ version } = await fetchLatestBaileysVersion());
    } catch (erro) {
      console.warn('[whatsapp] Não foi possível obter a versão do WhatsApp Web, usando a padrão:', erro?.message);
    }

    const socket = makeWASocket({
      ...(version ? { version } : {}),
      auth: state,
      browser: Browsers.ubuntu('Chrome'),
      markOnlineOnConnect: false, // não marca o usuário como "online" a cada envio
      syncFullHistory: false,
      connectTimeoutMs: 60_000,
    });

    sock = socket;
    socket.ev.on('creds.update', saveCreds);

    socket.ev.on('connection.update', (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        imprimirQr(qr);
        try {
          onQr?.(qr);
        } catch (erro) {
          console.error('[whatsapp] Erro no callback onQr:', erro);
        }
      }

      if (connection === 'open') {
        conectado = true;
        ultimoQr = null;
        console.log(`[whatsapp] Conectado ao WhatsApp como ${socket.user?.name || socket.user?.id || 'conta pareada'} ✅`);
        try {
          onConectado?.(socket);
        } catch (erro) {
          console.error('[whatsapp] Erro no callback onConectado:', erro);
        }
        liberarAguardando();
      }

      if (connection === 'close') {
        conectado = false;
        sock = null;
        iniciando = null;

        const codigo = lastDisconnect?.error?.output?.statusCode;
        const motivo = lastDisconnect?.error?.message || 'motivo desconhecido';

        if (codigo === DisconnectReason.loggedOut) {
          console.error(
            '[whatsapp] Sessão encerrada (logout no celular). Apague a pasta ' +
              `${dirAuth()} e escaneie o QR Code novamente.`
          );
          return; // não reconecta: exige novo pareamento
        }

        console.warn(`[whatsapp] Conexão fechada (${codigo ?? 'sem código'} - ${motivo}). ` +
          (encerrando ? 'Encerrando.' : 'Reconectando em 3s...'));

        if (!encerrando) {
          setTimeout(() => {
            iniciarConexao({ onQr, onConectado }).catch((erro) => {
              console.error('[whatsapp] Falha ao reconectar:', erro?.message || erro);
            });
          }, 3_000);
        }
      }
    });

    return socket;
  })().catch((erro) => {
    iniciando = null;
    throw erro;
  });

  return iniciando;
}

/**
 * Aguarda a conexão ficar pronta (ex.: depois de escanear o QR).
 * @param {number} [timeoutMs=120000]
 * @returns {Promise<object>} socket conectado
 */
export function aguardarConexao(timeoutMs = 120_000) {
  if (conectado && sock) return Promise.resolve(sock);

  iniciarConexao().catch((erro) => {
    console.error('[whatsapp] Falha ao iniciar a conexão:', erro?.message || erro);
  });

  return new Promise((resolve, reject) => {
    let timer;

    const resolver = () => {
      clearTimeout(timer);
      resolve(sock);
    };

    timer = setTimeout(() => {
      aguardandoConexao.delete(resolver);
      reject(
        new Error(
          'Tempo esgotado aguardando a conexão com o WhatsApp. ' +
            'Escaneie o QR Code exibido no terminal e tente novamente.'
        )
      );
    }, timeoutMs);

    aguardandoConexao.add(resolver);
  });
}

/**
 * Envia uma mensagem de texto pelo WhatsApp.
 * @param {string|number} whatsapp - número do destinatário
 * @param {string} texto - conteúdo da mensagem
 * @param {{ timeoutMs?: number }} [opcoes]
 * @returns {Promise<{ jid: string, id: string|null }>}
 */
export async function enviarMensagem(whatsapp, texto, { timeoutMs = 120_000 } = {}) {
  const jid = jidDoWhatsapp(whatsapp);
  const mensagem = String(texto ?? '');

  if (!mensagem.trim()) {
    throw new Error('Texto da mensagem não pode ser vazio');
  }

  await aguardarConexao(timeoutMs);

  if (!sock) {
    throw new Error('Socket do WhatsApp não está disponível');
  }

  const resultado = await sock.sendMessage(jid, { text: mensagem });

  return { jid, id: resultado?.key?.id ?? null };
}

/** Encerra o socket (usado ao parar a bridge). */
export async function desconectar() {
  encerrando = true;
  conectado = false;

  if (sock) {
    try {
      await sock.end(undefined);
    } catch (erro) {
      console.warn('[whatsapp] Erro ao encerrar o socket:', erro?.message || erro);
    }
  }

  sock = null;
  iniciando = null;
}

export default {
  iniciarConexao,
  aguardarConexao,
  enviarMensagem,
  normalizarWhatsapp,
  jidDoWhatsapp,
  estaConectado,
  obterQrPendente,
  obterDirAuth,
  desconectar,
};
