/**
 * leads-livre.ts — POST /api/leads/livre
 * Captura no fim do trecho grátis do "Livre das Dívidas". Separada de leads.ts: aqui nunca
 * sai amostra nem sequência da 3ª Guerra. São só 4 e-mails (dias 0, 2, 5 e 9), com
 * consentimento obrigatório; descadastro ou compra do livro encerram (email-engine.ts).
 */

import type { Env } from '../types';
import { sb } from '../sb';
import { SLUG_LIVRE, TAGS_LIVRE, handleEmailEngine } from '../cron/email-engine';
import { leadTemTitulo } from '../cron/cart-recovery';

export const ORIGEM_LIVRE = 'livre-trecho-gratis';
const PRIMEIRO_PASSO = 200; // 0–4 = 3ª Guerra, 100–101 = carrinho
const DIAS = [0, 2, 5, 9];
const DIA_MS = 86400000;

const texto = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
const falha = (erro: string, status: number) => Response.json({ ok: false, erro }, { status });

export async function handleLeadLivre(request: Request, env: Env): Promise<Response> {
  let body: any;
  try { body = await request.json(); } catch { return falha('json_invalido', 400); }
  if (body?.consentimento !== true) return falha('consentimento_obrigatorio', 400);

  const email = (texto(body.email, 254) ?? '').toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return falha('email_invalido', 400);

  if (env.TT_KV) {
    const k = `rl:lead:${request.headers.get('CF-Connecting-IP') ?? 'unknown'}`;
    const n = parseInt((await env.TT_KV.get(k)) ?? '0', 10);
    if (n >= 10) return falha('muitas_tentativas', 429);
    await env.TT_KV.put(k, String(n + 1), { expirationTtl: 3600 });
  }

  const u = body.utm && typeof body.utm === 'object' ? body.utm : {};
  const utm = {
    utm_source: texto(u.source, 100),
    utm_medium: texto(u.medium, 100),
    utm_campaign: texto(u.campaign, 100),
  };

  // Quem já é lead mantém nome, origem e pontuação.
  const novo = await sb(env, 'leads?on_conflict=email', {
    method: 'POST',
    headers: { Prefer: 'return=minimal,resolution=ignore-duplicates' },
    body: JSON.stringify({ email, ...utm, status: 'novo', score: 10 }),
  });
  if (!novo.ok) {
    console.error('[leads-livre] cadastro falhou:', novo.status, await novo.text());
    return falha('falha_cadastro', 502);
  }
  const r = await sb(env, `leads?email=eq.${encodeURIComponent(email)}&select=id,status`);
  const [lead] = r.ok ? ((await r.json()) as any[]) : [];
  if (!lead) return falha('falha_cadastro', 502);

  // Registro do consentimento (data e hora em criado_em). Sem ele, nenhum e-mail sai.
  const registro = await sb(env, 'lead_events', {
    method: 'POST',
    headers: { Prefer: 'return=minimal' },
    body: JSON.stringify({
      lead_id: lead.id, event_type: 'consentimento_email', page: '/leitura/livre-das-dividas.html', ...utm,
      props: { origem: ORIGEM_LIVRE, lista: SLUG_LIVRE, utm_content: texto(u.content, 100), utm_term: texto(u.term, 100) },
    }),
  });
  if (!registro.ok) {
    console.error('[leads-livre] consentimento não registrado:', registro.status, await registro.text());
    return falha('falha_cadastro', 502);
  }

  // Quem já tem o livro não recebe convite para comprá-lo. A resposta é a mesma, para a
  // página não revelar quem é cliente. Em dúvida, agenda: o envio confere de novo.
  if (await leadTemTitulo(env, email, SLUG_LIVRE).catch(() => false)) return Response.json({ ok: true });

  if (lead.status === 'unsub') {
    // Voltou por vontade própria, com novo consentimento.
    await sb(env, `leads?id=eq.${lead.id}`, { method: 'PATCH', body: JSON.stringify({ status: 'novo' }) });
  }

  const agora = Date.now();
  const seq = await sb(env, 'email_sequence?on_conflict=lead_id,sequence_step', {
    method: 'POST',
    headers: { Prefer: 'return=minimal,resolution=ignore-duplicates' }, // cadastro repetido não repete e-mail
    body: JSON.stringify(TAGS_LIVRE.map((tag, i) => ({
      lead_id: lead.id, sequence_step: PRIMEIRO_PASSO + i, tag, scheduled_at: new Date(agora + DIAS[i] * DIA_MS).toISOString(),
    }))),
  });
  if (!seq.ok) {
    console.error('[leads-livre] sequência não agendada:', seq.status, await seq.text());
    return falha('falha_cadastro', 502);
  }

  // O primeiro sai agora; se falhar, o cron de hora em hora tenta de novo.
  await handleEmailEngine(env, lead.id).catch((e) => console.error('[leads-livre] primeiro e-mail:', e));
  return Response.json({ ok: true });
}
