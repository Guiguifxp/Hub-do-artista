import { jest } from '@jest/globals';
import {
  montarMensagemWhatsApp,
  enfileirarNotificacaoWhatsApp,
  normalizarNumeroWhatsApp,
  montarTextoEmail,
  gerarLinkWhatsAppAdmin,
} from '../src/services/notificationService.js';
import { processarItemFila } from '../src/services/whatsappQueueWorker.js';

/**
 * Testes de unidade das mensagens de notificação.
 * Cobrem o bug do "📅 undefined": o controller envia `datas` (array), então as mensagens
 * ativas precisam renderizar as datas — nunca `undefined`.
 */
describe('Mensagens de notificação (WhatsApp)', () => {
  test('confirmacao_agendamento renderiza as datas vindas do controller (array)', () => {
    const mensagem = montarMensagemWhatsApp({
      tipo: 'confirmacao_agendamento',
      nome_cliente: 'João',
      datas: ['2026-11-20', '2026-11-21'],
    });

    expect(mensagem).toContain('2026-11-20, 2026-11-21');
    expect(mensagem).not.toContain('undefined');
    expect(mensagem).toContain('Agendamento Confirmado');
  });

  test('confirmacao_recebimento lista as datas e confirma o recebimento', () => {
    const mensagem = montarMensagemWhatsApp({
      tipo: 'confirmacao_recebimento',
      nome_local: 'Bar do Zé',
      datas: ['2026-12-01'],
    });

    expect(mensagem).toContain('Bar do Zé');
    expect(mensagem).toContain('2026-12-01');
    expect(mensagem).toContain('Recebemos seu pedido');
    expect(mensagem).not.toContain('undefined');
  });

  test('confirmacao_agendamento aceita data única (formato antigo era texto quebrado)', () => {
    const mensagem = montarMensagemWhatsApp({
      tipo: 'confirmacao_agendamento',
      data: '2026-11-20',
    });

    expect(mensagem).toContain('2026-11-20');
    expect(mensagem).not.toContain('undefined');
  });

  test('confirmacao_agendamento sem datas usa fallback legível (nunca undefined)', () => {
    const mensagem = montarMensagemWhatsApp({ tipo: 'confirmacao_agendamento' });

    expect(mensagem).not.toContain('undefined');
    expect(mensagem).toContain('data a confirmar');
  });

  test('tipo desconhecido cai na mensagem padrão', () => {
    expect(montarMensagemWhatsApp({ tipo: 'outro' })).toBe('Notificação do Hub do Artista');
  });
});

describe('Fila de notificações WhatsApp (Supabase + Worker)', () => {
  const criarDbMock = ({ claimRow = { id: 10, solicitacao_id: 42, tipo: 'confirmacao_recebimento', whatsapp: '5511999999999', email: 'cliente@teste.com', payload: { nome_local: 'Bar', datas: ['2026-12-10'] }, tentativas: 0 } } = {}) => {
    const updates = [];
    const from = jest.fn((tabela) => {
      if (tabela === 'fila_notificacoes') {
        return {
          insert: jest.fn(() => ({
            select: jest.fn(() => ({
              single: jest.fn(async () => ({ data: { id: 10 }, error: null })),
            })),
          })),
          update: jest.fn((dados) => {
            updates.push({ tabela, dados });
            return {
              eq: jest.fn(() => ({
                eq: jest.fn(() => ({
                  select: jest.fn(() => ({
                    maybeSingle: jest.fn(async () => ({ data: claimRow, error: null })),
                  })),
                })),
              })),
            };
          }),
        };
      }
      return {
        update: jest.fn((dados) => {
          updates.push({ tabela, dados });
          return { eq: jest.fn(async () => ({ error: null })) };
        }),
      };
    });
    return { db: { from }, updates };
  };

  test('enfileirarNotificacaoWhatsApp insere item PENDENTE e retorna id', async () => {
    const { db } = criarDbMock();
    const res = await enfileirarNotificacaoWhatsApp(
      {
        solicitacaoId: 42,
        tipo: 'confirmacao_recebimento',
        whatsapp: '5511999999999',
        email: 'a@b.com',
        payload: { datas: ['2026-12-10'] },
      },
      db
    );

    expect(res).toEqual({ enfileirado: true, id: 10 });
  });

  test('enfileirarNotificacaoWhatsApp rejeita quando falta whatsapp', async () => {
    const { db } = criarDbMock();
    await expect(
      enfileirarNotificacaoWhatsApp({ tipo: 'confirmacao_recebimento', whatsapp: '' }, db)
    ).rejects.toThrow('WhatsApp');
  });

  test('processarItemFila aguarda quando Baileys ainda não conectou', async () => {
    const { db } = criarDbMock();
    const res = await processarItemFila(
      { id: 10, tentativas: 0 },
      { supabaseClient: db, estaConectado: () => false }
    );
    expect(res).toBe('aguardando_conexao');
  });

  test('processarItemFila ignora item já reservado por outro worker', async () => {
    const { db } = criarDbMock({ claimRow: null });
    const res = await processarItemFila(
      { id: 10, tentativas: 0 },
      { supabaseClient: db, estaConectado: () => true }
    );
    expect(res).toBe('ignorado');
  });

  test('processarItemFila envia, marca ENVIADO e atualiza solicitacoes_agendamento', async () => {
    const { db, updates } = criarDbMock();
    const enviarTexto = jest.fn(async () => ({ confirmado: true, statusNome: 'SERVER_ACK' }));

    const res = await processarItemFila(
      { id: 10, tentativas: 0 },
      { supabaseClient: db, estaConectado: () => true, enviarTexto }
    );

    expect(res).toBe('enviado');
    expect(enviarTexto).toHaveBeenCalledTimes(1);
    expect(updates.some((u) => u.tabela === 'fila_notificacoes' && u.dados.status === 'ENVIADO')).toBe(true);
    expect(
      updates.some((u) => u.tabela === 'solicitacoes_agendamento' && u.dados.notificacao_whatsapp_enviada === true)
    ).toBe(true);
  });

  test('processarItemFila marca FALHA e aciona fallback de e-mail ao esgotar tentativas', async () => {
    const { db, updates } = criarDbMock({
      claimRow: {
        id: 10,
        solicitacao_id: 42,
        tipo: 'confirmacao_agendamento',
        whatsapp: '5511999999999',
        email: 'cliente@teste.com',
        payload: { datas: ['2026-12-10'] },
        tentativas: 2,
      },
    });
    const enviarTexto = jest.fn(async () => {
      throw new Error('Sem conexão');
    });
    const sendEmailFallback = jest.fn(async () => true);

    const res = await processarItemFila(
      { id: 10, tentativas: 2 },
      { supabaseClient: db, estaConectado: () => true, enviarTexto, sendEmailFallback, maxTentativas: 3 }
    );

    expect(res).toBe('falha');
    expect(sendEmailFallback).toHaveBeenCalledTimes(1);
    expect(updates.some((u) => u.tabela === 'fila_notificacoes' && u.dados.status === 'FALHA')).toBe(true);
    expect(
      updates.some((u) => u.tabela === 'solicitacoes_agendamento' && u.dados.notificacao_email_enviada === true)
    ).toBe(true);
  });
});

describe('Link WhatsApp (wa.me) nos e-mails', () => {
  const adminOriginal = process.env.ADMIN_WHATSAPP;

  afterEach(() => {
    if (adminOriginal === undefined) {
      delete process.env.ADMIN_WHATSAPP;
    } else {
      process.env.ADMIN_WHATSAPP = adminOriginal;
    }
  });

  test('normalizarNumeroWhatsApp adiciona DDI 55 para números brasileiros e rejeita inválidos', () => {
    expect(normalizarNumeroWhatsApp('(11) 99999-8888')).toBe('5511999998888');
    expect(normalizarNumeroWhatsApp('5511999998888')).toBe('5511999998888');
    expect(normalizarNumeroWhatsApp('12345')).toBeNull();
  });

  test('gerarLinkWhatsAppAdmin retorna null sem ADMIN_WHATSAPP e monta URL wa.me quando configurado', () => {
    delete process.env.ADMIN_WHATSAPP;
    expect(gerarLinkWhatsAppAdmin({ tipo: 'confirmacao_recebimento', datas: ['2026-12-10'] })).toBeNull();

    process.env.ADMIN_WHATSAPP = '(11) 99999-8888';
    const link = gerarLinkWhatsAppAdmin({
      tipo: 'confirmacao_agendamento',
      datas: ['2026-12-10'],
    });
    expect(link).toContain('https://wa.me/5511999998888?text=');
    expect(decodeURIComponent(link)).toContain('2026-12-10');
  });
});

describe('Texto puro do e-mail (melhora entrega)', () => {
  const adminOriginal = process.env.ADMIN_WHATSAPP;

  afterEach(() => {
    if (adminOriginal === undefined) {
      delete process.env.ADMIN_WHATSAPP;
    } else {
      process.env.ADMIN_WHATSAPP = adminOriginal;
    }
  });

  test('confirmacao_recebimento gera texto com datas e sem HTML', () => {
    const texto = montarTextoEmail({
      tipo: 'confirmacao_recebimento',
      nome_local: 'Bar do Zé',
      datas: ['2026-12-10'],
    });

    expect(texto).toContain('Bar do Zé');
    expect(texto).toContain('2026-12-10');
    expect(texto).not.toContain('<');
    expect(texto).not.toContain('undefined');
  });

  test('inclui o link do WhatsApp no texto quando ADMIN_WHATSAPP existe', () => {
    process.env.ADMIN_WHATSAPP = '5561999999999';
    const texto = montarTextoEmail({ tipo: 'confirmacao_agendamento', datas: ['2026-12-10'] });

    expect(texto).toContain('https://wa.me/5561999999999');
  });

  test('recusa_agendamento inclui motivo quando informado', () => {
    const texto = montarTextoEmail({
      tipo: 'recusa_agendamento',
      datas: ['2026-12-10'],
      motivo: 'Data já ocupada',
    });

    expect(texto).toContain('Data já ocupada');
  });
});

describe('Rodapé de origem do e-mail (anti-spam)', () => {
  test('todo e-mail inclui a explicação de por que foi recebido', () => {
    for (const tipo of ['confirmacao_recebimento', 'confirmacao_agendamento', 'recusa_agendamento']) {
      expect(montarTextoEmail({ tipo, datas: ['2026-12-05'] })).toContain(
        'porque fez uma solicitação de agendamento'
      );
    }
  });
});
