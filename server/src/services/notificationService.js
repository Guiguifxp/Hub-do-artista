import nodemailer from 'nodemailer';
import validator from 'validator';
import { supabase } from '../config/supabase.js';

// Escapa texto fornecido pelo usuário antes de interpolar em HTML (evita XSS no e-mail)
const esc = (value) => validator.escape(String(value ?? ''));

// Explica por que a pessoa recebeu a mensagem. Filtros de spam penalizam e-mails que
// chegam sem contexto de origem (aparência de remessa em massa).
export const RODAPE_ORIGEM =
  'Você recebeu este e-mail porque fez uma solicitação de agendamento no site do Hub do Artista. ' +
  'Se não foi você, ignore esta mensagem.';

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
 * Normaliza um número de telefone para o formato internacional usado no `wa.me` (somente dígitos, com DDI 55).
 * @param {string|number} numero
 * @returns {string|null}
 */
export function normalizarNumeroWhatsApp(numero) {
  const digitos = String(numero || '').replace(/\D/g, '');
  if (digitos.length < 10) {
    return null;
  }
  if (digitos.length === 10 || digitos.length === 11) {
    return `55${digitos}`;
  }
  return digitos;
}

/**
 * Monta o link `wa.me` do administrador com mensagem pré-preenchida para incluir nos e-mails.
 * Usa `ADMIN_WHATSAPP` (ou `ARTIST_WHATSAPP`) das variáveis de ambiente.
 * @param {object} data
 * @returns {string|null}
 */
export function gerarLinkWhatsAppAdmin(data = {}) {
  const numero = normalizarNumeroWhatsApp(
    process.env.ADMIN_WHATSAPP || process.env.ARTIST_WHATSAPP || ''
  );
  if (!numero) {
    return null;
  }

  const datas = formatarDatas(data);
  const local = data.nome_local || 'local a confirmar';
  let texto = 'Olá! Gostaria de falar sobre um agendamento no Hub do Artista.';

  switch (data.tipo) {
    case 'confirmacao_recebimento':
      texto = `Olá! Fiz uma solicitação de agendamento para ${datas} (${local}) e gostaria de acompanhar por aqui.`;
      break;
    case 'confirmacao_agendamento':
      texto = `Olá! Sobre meu agendamento confirmado para ${datas}:`;
      break;
    case 'recusa_agendamento':
      texto = `Olá! Gostaria de verificar outras datas disponíveis para agendamento.`;
      break;
  }

  return `https://wa.me/${numero}?text=${encodeURIComponent(texto)}`;
}

/**
 * Monta o bloco HTML do botão de WhatsApp para os e-mails, quando `ADMIN_WHATSAPP` estiver configurado.
 * @param {object} data
 * @returns {string}
 */
const montarBlocoLinkWhatsAppEmail = (data) => {
  const link = gerarLinkWhatsAppAdmin(data);
  if (!link) return '';
  // Link discreto de propósito: botões coloridos + link para wa.me em remetente novo
  // são um dos padrões que os filtros de spam do Gmail mais penalizam.
  return `
    <p style="margin-top: 20px;">
      Para falar com a gente no WhatsApp, acesse:
      <a href="${esc(link)}" target="_blank" rel="noopener noreferrer">${esc(link)}</a>
    </p>
  `;
};

/**
 * Monta a versão em texto puro do e-mail.
 *
 * E-mails somente-HTML têm nota de spam maior (principalmente quando o remetente é uma
 * conta nova). Enviar as duas versões (multipart/alternative) melhora a entrega.
 *
 * @param {object} data - Dados da notificação
 * @returns {string}
 */
export function montarTextoEmail(data = {}) {
  return `${montarTextoEmailCorpo(data)}\n\n${RODAPE_ORIGEM}`;
}

function montarTextoEmailCorpo(data = {}) {
  const datas = formatarDatas(data);
  const local = data.nome_local || 'Local a confirmar';
  const link = gerarLinkWhatsAppAdmin(data);
  const rodape = link
    ? `\n\nPara falar com a gente pelo WhatsApp: ${link}`
    : '';

  switch (data.tipo) {
    case 'confirmacao_recebimento':
      return (
        `Solicitação recebida com sucesso\n\n` +
        `Olá! Recebemos seu pedido de agendamento.\n` +
        `Local: ${local}\n` +
        `Datas: ${datas}\n\n` +
        `Seu pedido está em análise e avisaremos por e-mail assim que for confirmado.` +
        rodape +
        `\n\nObrigado pelo contato!\nHub do Artista`
      );
    case 'confirmacao_agendamento':
      return (
        `Agendamento confirmado!\n\n` +
        `Seu agendamento está confirmado para: ${datas}\n\n` +
        `Qualquer ajuste, responda este e-mail.` +
        rodape +
        `\n\nNos vemos em breve!\nHub do Artista`
      );
    case 'recusa_agendamento':
      return (
        `Agendamento não confirmado\n\n` +
        `Infelizmente não foi possível confirmar seu agendamento para: ${datas}\n` +
        (data.motivo ? `Motivo: ${data.motivo}\n` : '') +
        `\nEntre em contato conosco para verificar outras datas disponíveis.` +
        rodape +
        `\n\nHub do Artista`
      );
    default:
      return `Você recebeu uma notificação do Hub do Artista.${rodape}`;
  }
}

/**
 * Enviar notificação via e-mail (com link direto para o WhatsApp do administrador, se configurado).
 * @param {string} destinatario - E-mail ou WhatsApp do destinatário
 * @param {object} data - Dados da notificação
 */
export async function sendEmailFallback(destinatario, data) {
  try {
    let assunto = '';
    let corpo = '';
    const blocoWhatsApp = montarBlocoLinkWhatsAppEmail(data);

    switch (data.tipo) {
      case 'confirmacao_recebimento':
        assunto = 'Solicitação de Agendamento Recebida';
        corpo = `
          <h2>Solicitação Recebida com Sucesso</h2>
          <p>Olá! Recebemos seu pedido de agendamento.</p>
          <p><strong>Local:</strong> ${esc(data.nome_local || 'Local a confirmar')}</p>
          <p><strong>Datas:</strong> ${esc(formatarDatas(data))}</p>
          <p>Seu pedido está em análise e avisaremos por e-mail assim que for confirmado.</p>
          ${blocoWhatsApp}
          <p>Obrigado pelo contato!</p>
        `;
        break;
      case 'confirmacao_agendamento':
        assunto = 'Agendamento Confirmado';
        corpo = `
          <h2>Agendamento Confirmado!</h2>
          <p>Seu agendamento está confirmado para: <strong>${esc(formatarDatas(data))}</strong></p>
          <p>Qualquer ajuste, responda este e-mail ou fale diretamente pelo WhatsApp:</p>
          ${blocoWhatsApp}
          <p>Nos vemos em breve!</p>
        `;
        break;
      case 'recusa_agendamento': {
        const datas = formatarDatas(data);
        assunto = 'Agendamento Não Confirmado';
        corpo = `
          <h2>Agendamento Não Confirmado</h2>
          <p>Infelizmente não foi possível confirmar seu agendamento para: <strong>${esc(datas)}</strong></p>
          ${data.motivo ? `<p><strong>Motivo:</strong> ${esc(data.motivo)}</p>` : ''}
          <p>Entre em contato conosco para verificar outras datas disponíveis.</p>
          ${blocoWhatsApp}
        `;
        break;
      }
      default:
        assunto = 'Notificação do Hub do Artista';
        corpo = `<p>Você recebeu uma notificação do Hub do Artista.</p>${blocoWhatsApp}`;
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
      replyTo: `"Hub do Artista" <${process.env.SMTP_USER}>`,
      subject: assunto,
      // Versão texto + HTML (multipart/alternative): remetentes novos têm muito mais
      // chance de cair em Spam quando o e-mail é somente-HTML.
      text: montarTextoEmail(data),
      html: `${corpo}
        <hr style="border:none;border-top:1px solid #e5e5e5;margin:24px 0;" />
        <p style="font-size:12px;color:#666;">${esc(RODAPE_ORIGEM)}</p>`,
      headers: {
        // Identifica a mensagem como transacional (não marketing) para os filtros de spam.
        'Auto-Submitted': 'auto-generated',
        'X-Auto-Response-Suppress': 'All',
      },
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
 * - Se `WHATSAPP_BRIDGE_URL` estiver configurada, tenta enviar via bridge HTTP (com fallback para e-mail).
 * - Caso contrário (produção serverless na Vercel + Supabase, sem worker externo), envia
 *   diretamente por e-mail com o link `wa.me` para falar no WhatsApp com o administrador.
 *
 * @param {{ solicitacaoId?: number, whatsapp: string, email?: string|null, dados: object }} params
 * @returns {Promise<{ whatsappEnviado: boolean, emailEnviado: boolean, enfileirado: boolean }>}
 */
export async function notificarCliente({ whatsapp, email = null, dados }) {
  const bridgeUrl = (process.env.WHATSAPP_BRIDGE_URL || '').trim();

  if (bridgeUrl) {
    try {
      await sendWhatsAppNotification(whatsapp, dados);
      return { whatsappEnviado: true, emailEnviado: false, enfileirado: false };
    } catch (whatsappError) {
      console.error('Erro ao enviar WhatsApp via bridge, tentando fallback por e-mail:', whatsappError);
    }
  }

  if (email) {
    try {
      await sendEmailFallback(email, dados);
      return { whatsappEnviado: false, emailEnviado: true, enfileirado: false };
    } catch (emailError) {
      console.error('Erro ao enviar notificação por e-mail:', emailError);
    }
  }

  return { whatsappEnviado: false, emailEnviado: false, enfileirado: false };
}
