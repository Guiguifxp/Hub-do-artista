import { supabase } from '../config/supabase.js';
import { montarMensagemWhatsApp, sendEmailFallback } from './notificationService.js';
import { enviarMensagemConfirmada, estaConectado } from './whatsappBaileys.js';

const TABELA_FILA = 'fila_notificacoes';
const MAX_TENTATIVAS_PADRAO = 3;
const INTERVALO_POLL_PADRAO_MS = 5_000;
const TIMEOUT_PROCESSANDO_MS = 2 * 60_000;

/**
 * Processa um único item pendente da `fila_notificacoes`.
 * Faz claim atômico (`PENDENTE` -> `PROCESSANDO`) para evitar envio duplicado caso
 * haja mais de uma instância do worker rodando.
 *
 * @param {object} item - Registro da tabela `fila_notificacoes`
 * @param {object} [deps] - Dependências injetáveis (usado nos testes de unidade)
 * @returns {Promise<'enviado'|'reagendado'|'falha'|'ignorado'|'aguardando_conexao'>}
 */
export async function processarItemFila(item, deps = {}) {
  const db = deps.supabaseClient || supabase;
  const conectado = deps.estaConectado || estaConectado;
  const enviar = deps.enviarTexto || enviarMensagemConfirmada;
  const enviarEmail = deps.sendEmailFallback || sendEmailFallback;
  const maxTentativas = deps.maxTentativas ?? MAX_TENTATIVAS_PADRAO;

  if (!conectado()) {
    return 'aguardando_conexao';
  }

  const tentativaAtual = (item.tentativas || 0) + 1;

  // Claim atômico: só assume o item se ele ainda estiver PENDENTE
  const { data: claimed, error: claimError } = await db
    .from(TABELA_FILA)
    .update({ status: 'PROCESSANDO', tentativas: tentativaAtual })
    .eq('id', item.id)
    .eq('status', 'PENDENTE')
    .select()
    .maybeSingle();

  if (claimError) {
    throw new Error(`Erro ao reservar item ${item.id} da fila: ${claimError.message}`);
  }
  if (!claimed) {
    return 'ignorado';
  }

  const dadosMensagem = {
    tipo: claimed.tipo,
    ...(claimed.payload || {}),
  };

  try {
    const texto = montarMensagemWhatsApp(dadosMensagem);
    const resultado = await enviar(claimed.whatsapp, texto);

    if (resultado?.confirmado !== true) {
      const status = resultado?.statusNome || resultado?.status || 'desconhecido';
      throw new Error(`WhatsApp não confirmou a entrega (status: ${status})`);
    }

    await db
      .from(TABELA_FILA)
      .update({
        status: 'ENVIADO',
        ultimo_erro: null,
        processado_em: new Date().toISOString(),
      })
      .eq('id', claimed.id);

    if (claimed.solicitacao_id) {
      await db
        .from('solicitacoes_agendamento')
        .update({ notificacao_whatsapp_enviada: true })
        .eq('id', claimed.solicitacao_id);
    }

    return 'enviado';
  } catch (erro) {
    const mensagemErro = erro?.message || String(erro);
    const esgotou = tentativaAtual >= maxTentativas;

    await db
      .from(TABELA_FILA)
      .update({
        status: esgotou ? 'FALHA' : 'PENDENTE',
        ultimo_erro: mensagemErro,
        ...(esgotou ? { processado_em: new Date().toISOString() } : {}),
      })
      .eq('id', claimed.id);

    if (!esgotou) {
      return 'reagendado';
    }

    if (claimed.email) {
      try {
        await enviarEmail(claimed.email, dadosMensagem);
        if (claimed.solicitacao_id) {
          await db
            .from('solicitacoes_agendamento')
            .update({ notificacao_email_enviada: true })
            .eq('id', claimed.solicitacao_id);
        }
      } catch (emailErro) {
        console.error(`[worker] Falha no fallback de e-mail do item ${claimed.id}:`, emailErro);
      }
    }

    return 'falha';
  }
}

/**
 * Busca e processa os itens `PENDENTE` na ordem de criação.
 * @param {object} [deps]
 */
export async function drenarFilaPendente(deps = {}) {
  const db = deps.supabaseClient || supabase;
  const conectado = deps.estaConectado || estaConectado;

  if (!conectado()) return;

  const { data: itens, error } = await db
    .from(TABELA_FILA)
    .select('*')
    .eq('status', 'PENDENTE')
    .order('criado_em', { ascending: true })
    .limit(10);

  if (error) {
    console.error('[worker] Erro ao consultar fila_notificacoes:', error.message);
    return;
  }

  for (const item of itens || []) {
    try {
      await processarItemFila(item, deps);
    } catch (erro) {
      console.error(`[worker] Erro inesperado ao processar item ${item.id}:`, erro);
    }
  }
}

/**
 * Libera itens que ficaram presos em `PROCESSANDO` caso o worker tenha reiniciado no meio.
 */
async function recuperarItensTravados(db = supabase) {
  const limite = new Date(Date.now() - TIMEOUT_PROCESSANDO_MS).toISOString();
  const { error } = await db
    .from(TABELA_FILA)
    .update({ status: 'PENDENTE', ultimo_erro: 'Worker reiniciou durante o processamento' })
    .eq('status', 'PROCESSANDO')
    .lt('criado_em', limite);

  if (error) {
    console.warn('[worker] Não foi possível verificar itens travados:', error.message);
  }
}

/**
 * Inicia o consumo contínuo da `fila_notificacoes` via Supabase Realtime + polling de reserva.
 * @param {{ pollMs?: number }} [opcoes]
 * @returns {{ parar: () => Promise<void> }}
 */
export function iniciarWorkerFila({ pollMs = INTERVALO_POLL_PADRAO_MS } = {}) {
  let processando = false;

  const executarCiclo = async () => {
    if (processando) return;
    processando = true;
    try {
      await drenarFilaPendente();
    } finally {
      processando = false;
    }
  };

  recuperarItensTravados().then(executarCiclo);

  const canal = supabase
    .channel('fila-notificacoes-worker')
    .on(
      'postgres_changes',
      { event: 'INSERT', schema: 'public', table: TABELA_FILA },
      () => {
        executarCiclo();
      }
    )
    .subscribe((status) => {
      if (status === 'SUBSCRIBED') {
        console.log('[worker] Escutando fila_notificacoes via Supabase Realtime.');
      }
    });

  const timer = setInterval(executarCiclo, pollMs);

  return {
    parar: async () => {
      clearInterval(timer);
      await supabase.removeChannel(canal);
    },
  };
}
