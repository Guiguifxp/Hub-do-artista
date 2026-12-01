import nodemailer from 'nodemailer';
import validator from 'validator';
import { supabase } from '../config/supabase.js';

// Escapa texto fornecido pelo usuário antes de interpolar em HTML (evita XSS no e-mail)
const esc = (value) => validator.escape(String(value ?? ''));

/**
 * Configuração do transporte de e-mail
 */
const transporter = nodemailer.createTransport({
  host: process.env.SMTP_HOST,
  port: process.env.SMTP_PORT,
  secure: process.env.SMTP_SECURE === 'true',
  auth: {
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASS,
  },
});

/**
 * Formata as datas de um agendamento para texto legível.
 * Aceita `datas` (array, formato que o controller envia), `datas` escalar ou `data`
 * (formato antigo) — assim a mensagem nunca imprime "undefined".
 * @param {object} data
 * @returns {string}
 */
const formatarDatas = (data = {}) => {
  if (Array.isArray(data.datas)) {
    return data.datas.filter(Boolean).join(', ');
  }
  if (data.datas) {
    return String(data.datas);
  }
  if (data.data) {
    return String(data.data);
  }
  return 'data a confirmar';
};

/**
 * Monta o texto da notificação enviada por WhatsApp.
 * Reutilizada por `sendWhatsAppNotification` e disponível para testes/outros canais.
 * @param {object} data - Dados da notificação ({ tipo, nome_local, datas, motivo })
 * @returns {string} mensagem já formatada para o WhatsApp (*negrito* etc.)
 */
export function montarMensagemWhatsApp(data = {}) {
  switch (data.tipo) {
    case 'confirmacao_recebimento':
      return (
        `✅ *Solicitação Recebida*\n\n` +
        `Olá! Recebemos seu pedido de agendamento:\n` +
        `📍 ${data.nome_local || 'Local a confirmar'}\n` +
        `📅 ${formatarDatas(data)}\n\n` +
        `Seu pedido está em análise e a confirmação chegará por aqui mesmo, neste WhatsApp.\n` +
        `Obrigado pelo contato! 🎶`
      );
    case 'confirmacao_agendamento':
      return (
        `🎉 *Agendamento Confirmado*\n\n` +
        `Seu agendamento está confirmado para:\n` +
        `📅 ${formatarDatas(data)}\n\n` +
        `Qualquer ajuste, é só responder esta conversa.\n` +
        `Nos vemos em breve! 🎶`
      );
    case 'recusa_agendamento': {
      const datas = formatarDatas(data);
      return `❌ *Agendamento Não Confirmado*\n\nInfelizmente não foi possível confirmar seu agendamento para:\n📅 ${datas}\n${
        data.motivo ? `\nMotivo: ${data.motivo}\n` : ''
      }\nEntre em contato para verificar outras datas disponíveis.`;
    }
    default:
      return 'Notificação do Hub do Artista';
  }
}

/**
 * Enviar notificação via WhatsApp — fala com a bridge Baileys por HTTP.
 *
 * A bridge (`node server/src/whatsapp-bridge.js`) mantém o socket do WhatsApp Web
 * ligado; aqui só fazemos `POST <WHATSAPP_BRIDGE_URL>/send`.
 * Sem `WHATSAPP_BRIDGE_URL` configurada, lançamos o erro de configuração para que o
 * controller caia no fallback de e-mail (comportamento anterior mantido).
 *
 * Só retorna `true` quando a bridge confirma a ENTREGA (campo `confirmado: true`, que
 * significa status >= SERVER_ACK no WhatsApp). Um `200` sem confirmação lança erro para o
 * controller cair no fallback de e-mail e para a flag `notificacao_whatsapp_enviada` não
 * ficar `true` sem entrega real.
 *
 * @param {string} whatsapp - Número do WhatsApp
 * @param {object} data - Dados da notificação
 * @returns {Promise<true>}
 */
export async function sendWhatsAppNotification(whatsapp, data) {
  try {
    const bridgeUrl = (process.env.WHATSAPP_BRIDGE_URL || '').trim();
    const bridgeSecret = (process.env.WHATSAPP_BRIDGE_SECRET || '').trim();

    if (!bridgeUrl) {
      throw new Error('Configuração de WhatsApp API não encontrada');
    }

    const mensagem = montarMensagemWhatsApp(data);

    // Fazer requisição para a bridge local do WhatsApp (Baileys)
    const response = await fetch(`${bridgeUrl.replace(/\/+$/, '')}/send`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${bridgeSecret}`,
      },
      body: JSON.stringify({
        to: whatsapp,
        message: mensagem,
      }),
    });

    // O corpo traz o contrato da bridge: { ok, confirmado, status, statusNome, ... }
    let corpo = null;
    try {
      corpo = await response.json();
    } catch {
      corpo = null; // corpo não-JSON: tratado abaixo como não confirmado
    }

    if (!response.ok) {
      const detalhe = corpo?.error ? `: ${corpo.error}` : '';
      throw new Error(`WhatsApp Bridge retornou status ${response.status}${detalhe}`);
    }

    if (corpo?.confirmado !== true) {
      const status = corpo?.statusNome || corpo?.status || 'desconhecido';
      throw new Error(`WhatsApp não confirmou a entrega (status: ${status})`);
    }

    return true;
  } catch (error) {
    console.error('Erro ao enviar notificação via WhatsApp:', error);
    throw error;
  }
}

/**
 * Fallback: Enviar notificação via e-mail
 * @param {string} destinatario - E-mail ou WhatsApp do destinatário
 * @param {object} data - Dados da notificação
 */
export async function sendEmailFallback(destinatario, data) {
  try {
    let assunto = '';
    let corpo = '';

    switch (data.tipo) {
      case 'confirmacao_recebimento':
        assunto = 'Solicitação de Agendamento Recebida';
        corpo = `
          <h2>Solicitação Recebida com Sucesso</h2>
          <p>Olá! Recebemos seu pedido de agendamento.</p>
          <p><strong>Local:</strong> ${esc(data.nome_local || 'Local a confirmar')}</p>
          <p><strong>Datas:</strong> ${esc(formatarDatas(data))}</p>
          <p>Seu pedido está em análise e a confirmação chegará pelo WhatsApp.</p>
          <p>Obrigado pelo contato!</p>
        `;
        break;
      case 'confirmacao_agendamento':
        assunto = 'Agendamento Confirmado';
        corpo = `
          <h2>Agendamento Confirmado!</h2>
          <p>Seu agendamento está confirmado para: <strong>${esc(formatarDatas(data))}</strong></p>
          <p>Qualquer ajuste, é só responder a conversa no WhatsApp.</p>
          <p>Nos vemos em breve!</p>
        `;
        break;
      case 'recusa_agendamento': {
        const datas = Array.isArray(data.datas) ? data.datas.join(', ') : data.data;
        assunto = 'Agendamento Não Confirmado';
        corpo = `
          <h2>Agendamento Não Confirmado</h2>
          <p>Infelizmente não foi possível confirmar seu agendamento para: <strong>${esc(datas)}</strong></p>
          ${data.motivo ? `<p><strong>Motivo:</strong> ${esc(data.motivo)}</p>` : ''}
          <p>Entre em contato conosco para verificar outras datas disponíveis.</p>
        `;
        break;
      }
      default:
        assunto = 'Notificação do Hub do Artista';
        corpo = '<p>Você recebeu uma notificação do Hub do Artista.</p>';
    }

    // Se o destinatário é um número de telefone, precisamos de um e-mail
    // Por enquanto, vamos usar o e-mail configurado como padrão
    const emailDestinatario = destinatario.includes('@') 
      ? destinatario 
      : process.env.DEFAULT_NOTIFICATION_EMAIL;

    if (!emailDestinatario) {
      throw new Error('E-mail de destinatário não disponível');
    }

    await transporter.sendMail({
      from: `"Hub do Artista" <${process.env.SMTP_USER}>`,
      to: emailDestinatario,
      subject: assunto,
      html: corpo,
    });

    return true;
  } catch (error) {
    console.error('Erro ao enviar e-mail:', error);
    throw error;
  }
}

/**
 * Enfileira uma notificação de WhatsApp na tabela `fila_notificacoes` do Supabase
 * para ser entregue pelo worker externo (Baileys).
 *
 * @param {{ solicitacaoId?: number, tipo: string, whatsapp: string, email?: string|null, payload?: object }} item
 * @param {object} [supabaseClient]
 * @returns {Promise<{ enfileirado: true, id: number|undefined }>}
 */
export async function enfileirarNotificacaoWhatsApp(
  { solicitacaoId = null, tipo, whatsapp, email = null, payload = {} },
  supabaseClient = supabase
) {
  if (!whatsapp) {
    throw new Error('Número de WhatsApp não informado para enfileiramento');
  }

  const { data, error } = await supabaseClient
    .from('fila_notificacoes')
    .insert({
      solicitacao_id: solicitacaoId,
      tipo,
      whatsapp,
      email: email || null,
      payload,
      status: 'PENDENTE',
    })
    .select('id')
    .single();

  if (error) {
    throw new Error(`Erro ao enfileirar notificação WhatsApp: ${error.message}`);
  }

  return { enfileirado: true, id: data?.id };
}

/**
 * Orquestra o envio de notificação ao cliente:
 * - Se `WHATSAPP_BRIDGE_URL` estiver configurada, envia direto para a bridge HTTP.
 * - Caso contrário (produção serverless na Vercel), grava na `fila_notificacoes` do Supabase
 *   para o worker externo processar.
 * - Se o envio direto ou o enfileiramento falhar, aciona o fallback por e-mail.
 *
 * @param {{ solicitacaoId?: number, whatsapp: string, email?: string|null, dados: object }} params
 * @returns {Promise<{ whatsappEnviado: boolean, emailEnviado: boolean, enfileirado: boolean }>}
 */
export async function notificarCliente({ solicitacaoId = null, whatsapp, email = null, dados }) {
  const bridgeUrl = (process.env.WHATSAPP_BRIDGE_URL || '').trim();

  if (bridgeUrl) {
    try {
      await sendWhatsAppNotification(whatsapp, dados);
      return { whatsappEnviado: true, emailEnviado: false, enfileirado: false };
    } catch (whatsappError) {
      console.error('Erro ao enviar WhatsApp via bridge, tentando fallback por e-mail:', whatsappError);
    }
  } else {
    try {
      await enfileirarNotificacaoWhatsApp({
        solicitacaoId,
        tipo: dados.tipo,
        whatsapp,
        email,
        payload: dados,
      });
      return { whatsappEnviado: false, emailEnviado: false, enfileirado: true };
    } catch (filaError) {
      console.error('Erro ao enfileirar WhatsApp, tentando fallback por e-mail:', filaError);
    }
  }

  if (email) {
    try {
      await sendEmailFallback(email, dados);
      return { whatsappEnviado: false, emailEnviado: true, enfileirado: false };
    } catch (emailError) {
      console.error('Erro no fallback de e-mail:', emailError);
    }
  }

  return { whatsappEnviado: false, emailEnviado: false, enfileirado: false };
}
