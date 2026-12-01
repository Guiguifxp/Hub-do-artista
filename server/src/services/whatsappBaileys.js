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
import { rm } from 'node:fs/promises';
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

/** Cache número→jid confirmado (o WhatsApp pode usar um jid diferente do construído). */
const cacheJidsConfirmados = new Map();

/**
 * Garante que o jid devolvido pelo `onWhatsApp` tenha domínio.
 * @param {string|undefined|null} jid
 * @returns {string|null}
 */
function normalizarJidRetornado(jid) {
  if (!jid || typeof jid !== 'string') return null;
  return jid.includes('@') ? jid : `${jid}@s.whatsapp.net`;
}

/**
 * Consulta o `onWhatsApp` de forma segura (chamada por REST, só strings) e devolve
 * o primeiro item existente, ou null.
 * @param {string} jid - jid montado localmente
 * @param {number} timeoutMs
 * @returns {Promise<{ jid: string, exists: boolean }|null>}
 */
async function consultarOnWhatsApp(jid, timeoutMs = 120_000) {
  if (!estaConectado()) {
    await aguardarConexao(timeoutMs);
  }

  if (!sock) {
    throw new Error('Socket do WhatsApp não está disponível para consultar o número');
  }

  const resultado = await sock.onWhatsApp(jid);

  // Pode vir array (com/sem itens) ou undefined — normalizamos os dois casos
  const lista = Array.isArray(resultado) ? resultado : [];
  return lista.find((item) => item?.exists !== false && Boolean(item?.jid)) ?? null;
}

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

/**
 * Solicita um código de pareamento (8 dígitos) em vez do QR Code.
 *
 * Por que existe: o QR do Baileys expira em ~20s e é substituído a cada tentativa,
 * o que inviabiliza parear um celular remoto (o código lido no print já está velho).
 * O código de pareamento não expira nesse ritmo e é digitado manualmente no celular.
 *
 * Uso: WhatsApp → Aparelhos conectados → Conectar com número de telefone.
 *
 * @param {string|number} numero - número que fará o pareamento (DDD + número, com ou sem 55)
 * @param {{ timeoutMs?: number }} [opcoes]
 * @returns {Promise<string>} código de 8 caracteres (ex.: "ABCD-EFGH")
 */
export async function solicitarCodigoPareamento(numero, { timeoutMs = 60_000 } = {}) {
  const jid = jidDoWhatsapp(numero);
  const somenteDigitos = jid.split('@')[0];

  if (!sock) {
    iniciarConexao().catch((erro) => {
      console.error('[whatsapp] Falha ao iniciar a conexão:', erro?.message || erro);
    });
  }

  const socket = await aguardarSocketPronto(timeoutMs);

  const codigo = await socket.requestPairingCode(somenteDigitos);
  console.log(`[whatsapp] Código de pareamento para ${somenteDigitos}: ${codigo}`);
  return codigo;
}

/**
 * Espera existir um socket utilizável (criado e ainda não autenticado) para pedir o código.
 * @param {number} timeoutMs
 * @returns {Promise<object>} socket Baileys
 */
function aguardarSocketPronto(timeoutMs) {
  const inicio = Date.now();

  return new Promise((resolve, reject) => {
    const tentar = () => {
      if (sock) return resolve(sock);

      if (Date.now() - inicio > timeoutMs) {
        return reject(new Error('Tempo esgotado aguardando o socket do WhatsApp para gerar o código'));
      }

      setTimeout(tentar, 250);
    };

    tentar();
  });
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
      // Sem isso o Baileys encerra a conexão após 3 QR (~60s) e invalida o código
      // de pareamento no meio da digitação.
      qrTimeout: 180_000,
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
        ultimoQr = null; // QR do socket que morreu não vale mais

        const codigo = lastDisconnect?.error?.output?.statusCode;
        const motivo = lastDisconnect?.error?.message || 'motivo desconhecido';

        if (codigo === DisconnectReason.loggedOut) {
          console.error(
            '[whatsapp] Sessão encerrada (logout ou credenciais inválidas). ' +
              `Apagando ${dirAuth()} e gerando novo QR Code...`
          );

          // Credenciais parciais (pareamento interrompido) deixam o socket em loop de
          // "Connection Failure" e escondem o QR. Limpar é o único caminho de volta.
          rm(dirAuth(), { recursive: true, force: true })
            .catch((erro) => console.error('[whatsapp] Falha ao limpar a sessão:', erro?.message || erro))
            .finally(() => {
              if (encerrando) return;
              setTimeout(() => {
                iniciarConexao({ onQr, onConectado }).catch((erro) => {
                  console.error('[whatsapp] Falha ao reconectar:', erro?.message || erro);
                });
              }, 3_000);
            });

          return; // não reconecta com as mesmas credenciais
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
 *
 * Resolve o jid REAL do número via `onWhatsApp` antes de enviar (cacheado): enviar para o
 * jid construído localmente pode deixar a mensagem travada em PENDING (ver
 * `resolverJidConfirmado`).
 *
 * @param {string|number} whatsapp - número do destinatário
 * @param {string} texto - conteúdo da mensagem
 * @param {{ timeoutMs?: number, resolverJid?: boolean }} [opcoes]
 *   resolverJid: true (default) confirma o jid antes; false usa o jid construído.
 * @returns {Promise<{ jid: string, id: string|null }>}
 */
export async function enviarMensagem(whatsapp, texto, { timeoutMs = 120_000, resolverJid = true } = {}) {
  const mensagem = String(texto ?? '');

  if (!mensagem.trim()) {
    throw new Error('Texto da mensagem não pode ser vazio');
  }

  await aguardarConexao(timeoutMs);

  if (!sock) {
    throw new Error('Socket do WhatsApp não está disponível');
  }

  const jid = resolverJid
    ? await resolverJidConfirmado(whatsapp, { timeoutMs })
    : jidDoWhatsapp(whatsapp);

  const resultado = await sock.sendMessage(jid, { text: mensagem });

  return { jid, id: resultado?.key?.id ?? null };
}

/**
 * Verifica se um número está cadastrado no WhatsApp (antes de enviar).
 *
 * Por que existe: `sendMessage` devolve um id mesmo para números inexistentes, mas a
 * mensagem nunca é entregue. O `onWhatsApp` (USync) é a fonte de verdade.
 *
 * Assinatura REAL conferida na versão instalada (`@whiskeysockets/baileys` 7.0.0-rc14):
 *   - `lib/Socket/socket.d.ts:52` → `onWhatsApp: (...phoneNumber: string[]) => Promise<{ jid: string, exists: boolean }[] | undefined>`
 *   - `lib/Socket/socket.js:222-246` → recebe os números por REST (`...phoneNumber`), e cada
 *     item precisa ser string (usa `jid.replace(...)`). Portanto chamamos `onWhatsApp(jid)`
 *     e NÃO `onWhatsApp([jid])` (array quebraria com TypeError).
 *   - O filtro `filter(a => !!a.contact)` remove os que não existem: número inexistente
 *     retorna `[]` (ou `undefined` se o servidor não devolver resultado).
 *
 * @param {string|number} numero - telefone do destinatário (DDD + número, com ou sem 55)
 * @param {{ timeoutMs?: number }} [opcoes]
 * @returns {Promise<{ existe: boolean, jid: string, jidConfirmado: string|null }>}
 *   `existe: false` NÃO lança exceção (é uma resposta válida); só erros reais de
 *   rede/API são propagados.
 */
export async function verificarNumeroNoWhatsapp(numero, { timeoutMs = 120_000 } = {}) {
  const jid = jidDoWhatsapp(numero);
  const encontrado = await consultarOnWhatsApp(jid, timeoutMs);

  return {
    existe: Boolean(encontrado?.exists),
    jid,
    jidConfirmado: normalizarJidRetornado(encontrado?.jid),
  };
}

/**
 * Resolve o jid REAL do WhatsApp para um número e o envia para lá.
 *
 * Por que é necessário: o jid montado localmente (`<numero>@s.whatsapp.net`) pode não ser o
 * jid que o WhatsApp usa. Caso real medido neste projeto: informamos `5561998564519`, mas o
 * `onWhatsApp` respondeu `556198564519@s.whatsapp.net` — enviar para o jid construído deixava
 * a mensagem travada em PENDING para sempre (nunca SERVER_ACK/DELIVERY_ACK). O jid devolvido
 * pelo `onWhatsApp` é a autoridade.
 *
 * Resultado é cacheado em memória por número (evita um USync por envio).
 *
 * @param {string|number} numero
 * @param {{ timeoutMs?: number, usarCache?: boolean }} [opcoes]
 * @returns {Promise<string>} jid confirmado (ou o jid construído, se o número não aparecer)
 */
export async function resolverJidConfirmado(numero, { timeoutMs = 120_000, usarCache = true } = {}) {
  const jidConstruido = jidDoWhatsapp(numero);

  if (usarCache && cacheJidsConfirmados.has(jidConstruido)) {
    return cacheJidsConfirmados.get(jidConstruido);
  }

  let jidFinal = jidConstruido;

  try {
    const encontrado = await consultarOnWhatsApp(jidConstruido, timeoutMs);
    const confirmado = normalizarJidRetornado(encontrado?.jid);
    if (encontrado?.exists && confirmado) {
      jidFinal = confirmado;
    }
  } catch (erro) {
    console.warn(
      `[whatsapp] Não foi possível confirmar o jid de ${jidConstruido}, usando o construído:`,
      erro?.message || erro
    );
    return jidConstruido; // não cacheia falha de rede
  }

  cacheJidsConfirmados.set(jidConstruido, jidFinal);

  if (jidFinal !== jidConstruido) {
    console.log(`[whatsapp] Jid real de ${jidConstruido} é ${jidFinal} (enviando para o confirmado)`);
  }

  return jidFinal;
}

/** Códigos de status de mensagem do WhatsApp (`proto.WebMessageInfo.Status`). */
export const STATUS_MENSAGEM = Object.freeze({
  ERROR: 0,
  PENDING: 1,
  SERVER_ACK: 2,
  DELIVERY_ACK: 3,
  READ: 4,
  PLAYED: 5,
});

/**
 * Nome legível de um status numérico do WhatsApp.
 * @param {number} status
 * @returns {string}
 */
export function nomeStatusMensagem(status) {
  const entrada = Object.entries(STATUS_MENSAGEM).find(([, valor]) => valor === status);
  return entrada ? entrada[0] : `status_${status}`;
}

/**
 * Envia uma mensagem e ESPERA a confirmação real do servidor do WhatsApp.
 *
 * Por que existe: `sendMessage` só devolve um id — que é gerado mesmo quando a mensagem
 * nunca chega. O status real vem DEPOIS, por eventos:
 *   - `messages.update` → `{ key, update: { status } }` — caminho dos recibos 1:1
 *     (confirmado em `lib/Socket/messages-recv.js:1181-1202`, que emite `messages.update`
 *     com `update.status` derivado de `getStatusFromReceiptType`);
 *   - `messages.upsert` → eco da própria mensagem enviada (normalmente já PENDING) —
 *     NÃO é onde os recibos aparecem.
 * Escutar só `messages.upsert` faz uma mensagem entregue parecer travada em PENDING.
 *
 * @param {string|number} whatsapp
 * @param {string} texto
 * @param {{ timeoutMs?: number, statusMinimo?: number, timeoutConexaoMs?: number, resolverJid?: boolean }} [opcoes]
 *   timeoutMs: espera máxima pelo status (default 20s);
 *   statusMinimo: status considerado confirmado (default 2 = SERVER_ACK; 3 = DELIVERY_ACK);
 *   resolverJid: true (default) envia para o jid confirmado pelo `onWhatsApp`.
 * @returns {Promise<{ confirmado: boolean, status: number|null, statusNome: string|null,
 *   jid: string, id: string|null, eventos: Array<{status: number, statusNome: string, origem: string}> }>}
 *   Não lança exceção por falta de confirmação (é um resultado válido); só erros reais de
 *   envio/rede são propagados.
 */
export async function enviarMensagemConfirmada(
  whatsapp,
  texto,
  {
    timeoutMs = 20_000,
    statusMinimo = STATUS_MENSAGEM.SERVER_ACK,
    timeoutConexaoMs = 120_000,
    resolverJid = true,
  } = {}
) {
  const mensagem = String(texto ?? '');

  if (!mensagem.trim()) {
    throw new Error('Texto da mensagem não pode ser vazio');
  }

  if (
    !Number.isInteger(statusMinimo) ||
    statusMinimo < STATUS_MENSAGEM.PENDING ||
    statusMinimo > STATUS_MENSAGEM.PLAYED
  ) {
    throw new Error(`statusMinimo inválido: ${statusMinimo} (use 1 a 5)`);
  }

  await aguardarConexao(timeoutConexaoMs);

  const socket = sock;
  if (!socket) {
    throw new Error('Socket do WhatsApp não está disponível');
  }

  // Jid REAL confirmado pelo WhatsApp (o construído localmente pode nunca entregar)
  const jid = resolverJid
    ? await resolverJidConfirmado(whatsapp, { timeoutMs: timeoutConexaoMs })
    : jidDoWhatsapp(whatsapp);

  const eventos = [];
  const jaRegistrados = new Set();
  const recebidosAntesDoId = []; // eventos que chegam antes de sabermos o id enviado
  const alvo = { id: null };
  let finalizar;
  const confirmacao = new Promise((resolve) => {
    finalizar = resolve;
  });

  const registrar = (status, origem) => {
    if (typeof status !== 'number') return;

    const chave = `${origem}:${status}`;
    if (jaRegistrados.has(chave)) return;
    jaRegistrados.add(chave);

    eventos.push({ status, statusNome: nomeStatusMensagem(status), origem });

    if (status >= statusMinimo) {
      finalizar({ confirmado: true, status });
    }
  };

  const anotar = (id, status, origem) => {
    if (!id) return;

    if (!alvo.id) {
      recebidosAntesDoId.push({ id, status, origem });
      return;
    }

    if (id === alvo.id) registrar(status, origem);
  };

  const onMessagesUpdate = (atualizacoes) => {
    for (const item of atualizacoes || []) {
      anotar(item?.key?.id, item?.update?.status, 'messages.update');
    }
  };

  const onMessagesUpsert = (pacote) => {
    for (const msg of pacote?.messages || []) {
      anotar(msg?.key?.id, msg?.status, 'messages.upsert');
    }
  };

  socket.ev.on('messages.update', onMessagesUpdate);
  socket.ev.on('messages.upsert', onMessagesUpsert);

  const removerListeners = () => {
    try {
      socket.ev.off('messages.update', onMessagesUpdate);
      socket.ev.off('messages.upsert', onMessagesUpsert);
    } catch {
      // EventEmitter sem .off: os listeners morrem junto com o socket
    }
  };

  let enviada;

  try {
    enviada = await socket.sendMessage(jid, { text: mensagem });
    alvo.id = enviada?.key?.id ?? null;

    // Aplica eventos que chegaram antes de conhecermos o id (caso raro, mas possível)
    for (const recebido of recebidosAntesDoId) {
      if (recebido.id === alvo.id) registrar(recebido.status, recebido.origem);
    }
  } catch (erro) {
    removerListeners();
    throw erro;
  }

  const expiracao = new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ confirmado: false, status: null }), timeoutMs);
    if (typeof timer?.unref === 'function') timer.unref();
  });

  const resultado = await Promise.race([confirmacao, expiracao]);
  removerListeners();

  return {
    confirmado: resultado.confirmado,
    status: resultado.status,
    statusNome: typeof resultado.status === 'number' ? nomeStatusMensagem(resultado.status) : null,
    jid,
    id: alvo.id,
    eventos,
  };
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

/**
 * Desvincula a sessão do WhatsApp (logout de verdade) para trocar de número.
 *
 * Diferença para `desconectar()` (parar o processo): aqui o aparelho é REMOVIDO da
 * lista de "Aparelhos conectados" do WhatsApp (logout remoto) e as credenciais locais
 * são apagadas, para que um NOVO QR seja gerado para o próximo número.
 *
 * Fluxo com socket ativo: `sock.logout()` revoga a sessão; o handler de
 * `connection.update` recebe `loggedOut`, limpa o diretório de auth e reconecta
 * (novo QR). Sem socket ativo (desconectado ou QR pendente), limpamos as credenciais
 * e iniciamos uma nova conexão aqui mesmo. A bridge continua rodando em ambos os casos.
 *
 * @returns {Promise<{ logoutRemoto: boolean }>}
 */
export async function desvincular() {
  encerrando = false; // a bridge continua de pé para gerar o novo QR
  conectado = false;
  ultimoQr = null;

  if (sock) {
    const socketAtual = sock;
    sock = null;
    iniciando = null;

    try {
      await socketAtual.logout();
      console.log('[whatsapp] Sessão desvinculada no WhatsApp; novo QR será gerado.');
      return { logoutRemoto: true };
    } catch (erro) {
      console.warn('[whatsapp] Logout remoto falhou, limpando sessão local:', erro?.message || erro);
      try {
        socketAtual.end(undefined);
      } catch {}
    }
  }

  // Sem socket ativo (ou logout remoto falhou): garante que nenhuma credencial antiga
  // sobe um "login" fantasma e recomeça do zero.
  await rm(dirAuth(), { recursive: true, force: true });
  iniciarConexao().catch((erro) => {
    console.error('[whatsapp] Falha ao iniciar nova conexão após desvincular:', erro?.message || erro);
  });

  return { logoutRemoto: false };
}

export default {
  iniciarConexao,
  aguardarConexao,
  enviarMensagem,
  enviarMensagemConfirmada,
  solicitarCodigoPareamento,
  verificarNumeroNoWhatsapp,
  resolverJidConfirmado,
  normalizarWhatsapp,
  jidDoWhatsapp,
  estaConectado,
  obterQrPendente,
  obterDirAuth,
  desconectar,
  desvincular,
  STATUS_MENSAGEM,
  nomeStatusMensagem,
};
