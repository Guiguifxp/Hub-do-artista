/**
 * Mantém o projeto Supabase ativo.
 *
 * Projetos no plano gratuito do Supabase são pausados automaticamente após um
 * período sem atividade. Este script faz uma requisição mínima no projeto
 * (leitura de 1 linha via PostgREST), o que zera o contador de inatividade.
 *
 * Como usar:
 *   - Localmente:  node scripts/keep-supabase-awake.mjs
 *   - No CI:       GitHub Actions (.github/workflows/keep-supabase-awake.yml)
 *
 * Variáveis de ambiente lidas (process.env tem prioridade; senão server/.env):
 *   SUPABASE_URL                     URL do projeto (https://xxxx.supabase.co)
 *   SUPABASE_KEY                     chave anon/publishable ou service role
 *   SUPABASE_SERVICE_ROLE_KEY        alternativa ao SUPABASE_KEY
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const RAIZ = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Lê o server/.env para completar as variáveis que não vierem do ambiente. */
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

const url = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const chave = process.env.SUPABASE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || '';

/** Requisição com timeout, para não travar o CI. */
async function requisitar(urlAlvo, opcoes = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);

  try {
    return await fetch(urlAlvo, { ...opcoes, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/** Leitura mínima: 1 linha de uma tabela, só para gerar atividade no projeto. */
async function pingPostgrest() {
  const resposta = await requisitar(`${url}/rest/v1/usuarios?select=id`, {
    headers: {
      apikey: chave,
      Authorization: `Bearer ${chave}`,
      // Range 0-0 = pede apenas 1 linha; Prefer count=exact = só o contador
      Range: '0-0',
      Prefer: 'count=exact',
    },
  });

  if (!resposta.ok) {
    throw new Error(`PostgREST respondeu ${resposta.status}`);
  }
}

/** Alternativa: health check da API de autenticação. */
async function pingAuth() {
  const resposta = await requisitar(`${url}/auth/v1/health`, {
    headers: { apikey: chave },
  });

  if (!resposta.ok) {
    throw new Error(`Auth health respondeu ${resposta.status}`);
  }
}

async function main() {
  if (!url || !chave) {
    console.error('✖ Configure SUPABASE_URL e SUPABASE_KEY (ou SUPABASE_SERVICE_ROLE_KEY).');
    process.exit(1);
  }

  console.log(`▸ Projeto: ${url}`);
  console.log(`▸ Momento:  ${new Date().toISOString()}`);

  try {
    await pingPostgrest();
    console.log('✔ Atividade registrada no Supabase (PostgREST).');
  } catch (erroPostgrest) {
    console.warn(`⚠ Falhou no PostgREST (${erroPostgrest.message}); tentando Auth health…`);
    try {
      await pingAuth();
      console.log('✔ Atividade registrada no Supabase (Auth health).');
    } catch (erroAuth) {
      console.error(`✖ Não foi possível registrar atividade: ${erroAuth.message}`);
      process.exit(1);
    }
  }

  console.log('✔ Projeto ativo — o contador de inatividade foi reiniciado.');
}

main().catch((erro) => {
  console.error('✖ Falha inesperada:', erro.message);
  process.exit(1);
});
