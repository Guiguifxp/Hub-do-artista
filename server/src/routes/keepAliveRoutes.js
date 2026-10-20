import express from 'express';
import { registrarAtividadeSupabase } from '../services/keepAliveService.js';

const router = express.Router();

/**
 * Mantém o projeto Supabase ativo (rota usada pelo Cron do Vercel).
 * GET /api/keep-supabase-awake
 *
 * Se CRON_SECRET estiver definido no projeto, o Vercel envia o header
 * Authorization: Bearer <CRON_SECRET> — nesse caso exigimos o mesmo valor.
 */
router.get('/keep-supabase-awake', async (req, res) => {
  const secret = process.env.CRON_SECRET;

  if (secret) {
    const enviado = req.headers.authorization || '';
    if (enviado !== `Bearer ${secret}`) {
      return res.status(401).json({ error: 'Não autorizado' });
    }
  }

  const resultado = await registrarAtividadeSupabase();

  console.log(`[keep-supabase-awake] ${resultado.mensagem}`);

  if (!resultado.ok) {
    return res.status(500).json({ error: resultado.mensagem });
  }

  return res.status(200).json({
    status: 'ok',
    via: resultado.via,
    mensagem: resultado.mensagem,
    momento: new Date().toISOString(),
  });
});

export default router;
