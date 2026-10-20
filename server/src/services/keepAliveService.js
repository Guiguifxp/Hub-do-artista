/**
 * Mantém o projeto Supabase ativo.
 *
 * Projetos no plano gratuito do Supabase são pausados automaticamente após um
 * período sem atividade. Uma requisição mínima no projeto (leitura de 1 linha)
 * zera esse contador.
 *
 * Usado por dois chamadores:
 *  - rota HTTP /api/keep-supabase-awake (executada pelo Cron do Vercel);
 *  - script local scripts/keep-supabase-awake.mjs (rodar na mão, se quiser).
 */

/** Requisição com timeout, para não travar a função do Vercel. */
async function requisitar(urlAlvo, opcoes = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);

  try {
    return await fetch(urlAlvo, { ...opcoes, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Registra atividade no projeto Supabase.
 * Tenta o PostgREST (1 linha) e, se falhar, o health check da API de Auth.
 * @returns {Promise<{ ok: boolean, via: string, mensagem: string }>}
 */
export async function registrarAtividadeSupabase({ url, chave } = {}) {
  const projectUrl = (url || process.env.SUPABASE_URL || '').replace(/\/+$/, '');
  const apiKey = chave || process.env.SUPABASE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || '';

  if (!projectUrl || !apiKey) {
    return {
      ok: false,
      via: 'nenhuma',
      mensagem: 'Configure SUPABASE_URL e SUPABASE_KEY (ou SUPABASE_SERVICE_ROLE_KEY).',
    };
  }

  try {
    // Leitura mínima: 1 linha de uma tabela, só para gerar atividade no projeto.
    const resposta = await requisitar(`${projectUrl}/rest/v1/usuarios?select=id`, {
      headers: {
        apikey: apiKey,
        Authorization: `Bearer ${apiKey}`,
        Range: '0-0',
        Prefer: 'count=exact',
      },
    });

    if (resposta.ok) {
      return { ok: true, via: 'PostgREST', mensagem: 'Atividade registrada no Supabase (PostgREST).' };
    }
  } catch (erro) {
    // Cai no fallback abaixo
    var erroPostgrest = erro;
  }

  try {
    const resposta = await requisitar(`${projectUrl}/auth/v1/health`, {
      headers: { apikey: apiKey },
    });

    if (resposta.ok) {
      return { ok: true, via: 'Auth', mensagem: 'Atividade registrada no Supabase (Auth health).' };
    }
  } catch (erro) {
    return {
      ok: false,
      via: 'nenhuma',
      mensagem: `Não foi possível registrar atividade: ${erro.message}`,
    };
  }

  return {
    ok: false,
    via: 'nenhuma',
    mensagem: 'Não foi possível registrar atividade no Supabase.',
  };
}
