#!/usr/bin/env node
/**
 * Teste one-shot do WhatsApp via Baileys (sem precisar subir a bridge).
 *
 * Uso:
 *   node scripts/whatsapp-enviar-teste.mjs 5511999999999
 *   npm run whatsapp:test -- 5511999999999
 *
 * O que faz:
 *   1. Abre o socket Baileys usando a MESMA sessão da bridge (server/.baileys_auth);
 *   2. Imprime o QR Code no terminal (WhatsApp → Aparelhos conectados → Conectar aparelho);
 *   3. Aguarda a autenticação e envia uma mensagem de teste para o número informado.
 *
 * Saída: 0 = mensagem enviada; 1 = falha (número inválido, timeout do QR, erro no envio).
 *
 * ⚠️ Protocolo não-oficial do WhatsApp Web: use um número secundário se puder.
 */
const NUMERO_DE_TESTE_PADRAO = null;
const MENSAGEM_DE_TESTE = '✅ Teste do Hub do Artista: integração de WhatsApp funcionando.';
const TIMEOUT_QR_MS = 180_000; // 3 minutos para escanear o QR

function uso() {
  console.log('Uso: node scripts/whatsapp-enviar-teste.mjs <numero>');
  console.log('Ex.: node scripts/whatsapp-enviar-teste.mjs 5511999999999');
  console.log('     (aceita 11999999999 ou 5511999999999 — o script normaliza)');
}

async function principal() {
  const numero = process.argv[2] || NUMERO_DE_TESTE_PADRAO;

  if (!numero) {
    console.error('❌ Informe o número de destino.\n');
    uso();
    process.exit(1);
  }

  let whatsappBaileys;

  try {
    // Import dinâmico: as dependências são resolvidas a partir de server/ (não da raiz)
    whatsappBaileys = await import('../server/src/services/whatsappBaileys.js');
  } catch (erro) {
    console.error('❌ Não foi possível carregar o cliente Baileys:', erro?.message || erro);
    console.error('   Rode `npm install` dentro de server/ (dependências @whiskeysockets/baileys e qrcode-terminal).');
    process.exit(1);
  }

  const {
    iniciarConexao,
    aguardarConexao,
    enviarMensagem,
    verificarNumeroNoWhatsapp,
    normalizarWhatsapp,
    obterDirAuth,
  } = whatsappBaileys;

  let jid;

  try {
    jid = normalizarWhatsapp(numero);
  } catch (erro) {
    console.error(`❌ ${erro.message}\n`);
    uso();
    process.exit(1);
  }

  console.log('──────────────────────────────────────────────────────────');
  console.log('📤 Teste de envio de WhatsApp — Hub do Artista (Baileys)');
  console.log(`   Destino: ${jid}`);
  console.log(`   Sessão:  ${obterDirAuth()}`);
  console.log('──────────────────────────────────────────────────────────\n');

  try {
    iniciarConexao();
  } catch (erro) {
    console.error('❌ Falha ao iniciar a conexão com o WhatsApp:', erro?.message || erro);
    process.exit(1);
  }

  let timerHeartbeat;

  try {
    console.log('⏳ Aguardando conexão (escaneie o QR Code acima, se aparecer)...\n');

    timerHeartbeat = setInterval(() => {
      console.log('   ... ainda aguardando a leitura do QR Code no celular.');
    }, 30_000);

    await aguardarConexao(TIMEOUT_QR_MS);
    clearInterval(timerHeartbeat);
    timerHeartbeat = null;

    console.log('\n🔎 Verificando se o número existe no WhatsApp...');

    // Sem isso, o Baileys devolve um id de mensagem mesmo para número inexistente
    // (parece enviado, mas nunca chega). O onWhatsApp é a fonte de verdade.
    const { existe } = await verificarNumeroNoWhatsapp(jid);

    if (!existe) {
      console.error(
        `❌ O número ${jid} não está cadastrado no WhatsApp (ou está incorreto). Nada foi enviado.`
      );
      process.exit(1);
    }

    console.log('✅ Número confirmado no WhatsApp. Enviando...');

    const { jid: jidFinal, id } = await enviarMensagem(jid, MENSAGEM_DE_TESTE);

    console.log(`\n✅ Mensagem enviada para ${jidFinal} (id: ${id || 'n/d'}).`);
    console.log('   Confira o WhatsApp do número de destino.\n');

    process.exit(0);
  } catch (erro) {
    if (timerHeartbeat) clearInterval(timerHeartbeat);
    console.error('\n❌ Falha no teste de WhatsApp:', erro?.message || erro);
    process.exit(1);
  }
}

principal().catch((erro) => {
  console.error('❌ Erro inesperado no teste de WhatsApp:', erro?.message || erro);
  process.exit(1);
});
