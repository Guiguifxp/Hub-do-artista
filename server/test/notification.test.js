import { montarMensagemWhatsApp } from '../src/services/notificationService.js';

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
