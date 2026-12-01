import { initAuthCreds, BufferJSON, proto } from '@whiskeysockets/baileys';
import { supabase } from '../config/supabase.js';

const TABELA_SESSAO = 'whatsapp_sessao';

const serializarValor = (valor) => JSON.parse(JSON.stringify(valor, BufferJSON.replacer));

const desserializarValor = (valor) => JSON.parse(JSON.stringify(valor), BufferJSON.reviver);

/**
 * Adaptador de autenticação do Baileys persistido na tabela `whatsapp_sessao` do Supabase.
 * Substitui o `useMultiFileAuthState` em ambientes com disco efêmero (ex.: Render Free),
 * preservando o pareamento entre reinícios do container.
 *
 * @param {object} [supabaseClient] - Cliente Supabase (padrão: instância de serviço)
 * @returns {Promise<{ state: { creds: object, keys: object }, saveCreds: () => Promise<void> }>}
 */
export async function useSupabaseAuthState(supabaseClient = supabase) {
  const lerChave = async (chave) => {
    const { data, error } = await supabaseClient
      .from(TABELA_SESSAO)
      .select('valor')
      .eq('chave', chave)
      .maybeSingle();

    if (error) {
      throw new Error(`Erro ao ler sessão WhatsApp (${chave}): ${error.message}`);
    }
    return data ? desserializarValor(data.valor) : null;
  };

  const gravarChave = async (chave, valor) => {
    const { error } = await supabaseClient.from(TABELA_SESSAO).upsert(
      {
        chave,
        valor: serializarValor(valor),
        atualizado_em: new Date().toISOString(),
      },
      { onConflict: 'chave' }
    );

    if (error) {
      throw new Error(`Erro ao salvar sessão WhatsApp (${chave}): ${error.message}`);
    }
  };

  const creds = (await lerChave('creds')) || initAuthCreds();

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          if (!ids?.length) return {};
          const chaves = ids.map((id) => `${type}-${id}`);
          const { data, error } = await supabaseClient
            .from(TABELA_SESSAO)
            .select('chave, valor')
            .in('chave', chaves);

          if (error) {
            throw new Error(`Erro ao buscar chaves WhatsApp (${type}): ${error.message}`);
          }

          const porChave = new Map((data || []).map((row) => [row.chave, row.valor]));
          const resultado = {};

          for (const id of ids) {
            const bruto = porChave.get(`${type}-${id}`);
            if (bruto === undefined || bruto === null) continue;
            let valor = desserializarValor(bruto);
            if (type === 'app-state-sync-key' && valor) {
              valor = proto.Message.AppStateSyncKeyData.fromObject(valor);
            }
            resultado[id] = valor;
          }

          return resultado;
        },
        set: async (data) => {
          const upserts = [];
          const deletes = [];
          const agora = new Date().toISOString();

          for (const category of Object.keys(data)) {
            for (const id of Object.keys(data[category])) {
              const valor = data[category][id];
              const chave = `${category}-${id}`;
              if (valor) {
                upserts.push({
                  chave,
                  valor: serializarValor(valor),
                  atualizado_em: agora,
                });
              } else {
                deletes.push(chave);
              }
            }
          }

          if (upserts.length > 0) {
            const { error } = await supabaseClient
              .from(TABELA_SESSAO)
              .upsert(upserts, { onConflict: 'chave' });
            if (error) {
              throw new Error(`Erro ao atualizar chaves WhatsApp: ${error.message}`);
            }
          }

          if (deletes.length > 0) {
            const { error } = await supabaseClient
              .from(TABELA_SESSAO)
              .delete()
              .in('chave', deletes);
            if (error) {
              throw new Error(`Erro ao remover chaves WhatsApp: ${error.message}`);
            }
          }
        },
      },
    },
    saveCreds: () => gravarChave('creds', creds),
  };
}
