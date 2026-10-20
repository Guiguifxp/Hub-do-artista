/**
 * Registra atividade no projeto Supabase para evitar a pausa automática.
 *
 * O agendamento automático é feito pelo Cron do Vercel (vercel.json → crons),
 * que chama a rota GET /api/keep-supabase-awake. Este script permite rodar
 * a mesma coisa na mão (local ou em outro cron do sistema).
 *
 * Como usar:
 *   npm run keep-supabase-awake
 *   node scripts/keep-supabase-awake.mjs
 *
 * Variáveis lidas do ambiente ou do server/.env:
 *   SUPABASE_URL / SUPABASE_KEY (ou SUPABASE_SERVICE_ROLE_KEY)
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { registrarAtividadeSupabase } from '../server/src/services/keepAliveService.js';

const RAIZ = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Completa as variáveis de ambiente a partir do server/.env (quando existirem). */
function carregarEnvDoArquivo() {
  const arquivo = path.join(RAIZ, 'server', '.env');
  if (!fs.existsSync(arquivo)) return;

  for (const linha of fs.readFileSync(arquivo, 'utf8').split('\n')) {
    const trimmed = linha.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const separador = trimmed.indexOf('=');
    if (separador === -1) continue;

    const chave = trimmed.slice(0, separador).trim();
    const valor = trimmed.slice(separador + 1).trim().replace(/^["']|["']$/g, '');

    if (chave && !process.env[chave]) {
      process.env[chave] = valor;
    }
  }
}

carregarEnvDoArquivo();

const resultado = await registrarAtividadeSupabase();

console.log(`▸ Projeto: ${process.env.SUPABASE_URL}`);
console.log(`▸ Momento:  ${new Date().toISOString()}`);
console.log(resultado.ok ? `✔ ${resultado.mensagem}` : `✖ ${resultado.mensagem}`);

if (!resultado.ok) {
  process.exit(1);
}
