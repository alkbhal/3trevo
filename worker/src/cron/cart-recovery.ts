/**
 * cart-recovery.ts — Três Trevo Worker
 * Cron horário: diagnostica leads que iniciaram checkout (`lead_events.event_type =
 * 'checkout_start'`, gravado em checkout.ts) e não completaram a compra, e agenda
 * 2 e-mails de recuperação em `email_sequence` (reaproveita o mesmo cron/engine
 * que já processa a nutrição — ver email-engine.ts).
 *
 * Nunca envia direto: só semeia linhas em email_sequence com tag recovery_1/recovery_2.
 * O envio de fato e a checagem final de "já comprou" acontecem em email-engine.ts,
 * na hora do disparo — cobre o caso de a pessoa comprar entre a detecção e o envio.
 */

import type { Env } from '../types';
import { sb } from '../sb';
import { agendarRecovery1, agendarRecovery2 } from './janela-envio';

const JANELA_DETECCAO_HORAS = 1; // horários finais: ver janela-envio.ts
export const TAG_RECOVERY_1 = 'recovery_1';
export const TAG_RECOVERY_2 = 'recovery_2';

export async function handleCartRecovery(env: Env): Promise<void> {
  const limite = new Date(Date.now() - JANELA_DETECCAO_HORAS * 3600000).toISOString();

  const eventosResp = await sb(env,
    `lead_events?event_type=eq.checkout_start&criado_em=lte.${limite}&order=criado_em.desc&limit=200&select=id,lead_id,props,criado_em`
  );
  const eventos = (await eventosResp.json()) as any[];
  if (!Array.isArray(eventos) || eventos.length === 0) return;

  for (const evento of eventos) {
    if (!evento.lead_id || !evento.props?.slug) continue;

    try {
      await processarEvento(env, evento.lead_id, evento.props.slug, Date.parse(evento.criado_em));
    } catch (e) {
      console.error(`[cart-recovery] falha no lead ${evento.lead_id}:`, e);
    }
  }
}

async function processarEvento(env: Env, leadId: string, slug: string, inicioMs: number): Promise<void> {
  // Dedupe: já existe recuperação agendada/enviada pra esse lead (não é por slug —
  // 1 tentativa de recuperação por lead é suficiente, evita spam se ele testar
  // vários checkouts sem comprar nenhum).
  const jaTemResp = await sb(env,
    `email_sequence?lead_id=eq.${leadId}&tag=in.(${TAG_RECOVERY_1},${TAG_RECOVERY_2})&select=id&limit=1`
  );
  const jaTem = (await jaTemResp.json()) as any[];
  if (Array.isArray(jaTem) && jaTem.length > 0) return;

  // Título fora de venda não gera lembrete: o e-mail engine apagaria a linha e este cron
  // a criaria de novo a cada hora. Sem resposta do catálogo, também não agenda.
  const catResp = await sb(env, `catalogo?slug=eq.${encodeURIComponent(slug)}&select=ativo`);
  const [cat] = catResp.ok ? ((await catResp.json()) as any[]) : [];
  if (cat?.ativo !== true) return;

  const leadResp = await sb(env, `leads?id=eq.${leadId}&select=email,status`);
  const [lead] = (await leadResp.json()) as any[];
  if (!lead?.email || lead.status === 'unsub') return;

  if (await leadTemCompraAtiva(env, lead.email)) return;

  const inicio = Number.isFinite(inicioMs) ? inicioMs : Date.now();
  const r1 = agendarRecovery1(inicio, Date.now());
  const r2 = agendarRecovery2(inicio, r1);
  const seedResp = await sb(env, 'email_sequence', {
    method: 'POST',
    headers: { Prefer: 'return=minimal,resolution=ignore-duplicates' } as any,
    body: JSON.stringify([
      { lead_id: leadId, sequence_step: 100, scheduled_at: new Date(r1).toISOString(), tag: TAG_RECOVERY_1 },
      { lead_id: leadId, sequence_step: 101, scheduled_at: new Date(r2).toISOString(), tag: TAG_RECOVERY_2 },
    ]),
  });
  if (!seedResp.ok) {
    console.error(`[cart-recovery] falha ao agendar recuperação pro lead ${leadId}:`, seedResp.status, await seedResp.text());
  }
}

// ─── Diagnóstico de conversão ─────────────────────────────────────────────────
// Checagem genérica (qualquer compra ativa, não só a do slug abandonado) — decisão
// deliberada: nunca mandar recuperação pra quem já converteu em QUALQUER título,
// mesmo que não tenha sido o do carrinho abandonado. Só leitura — nunca cria
// usuário (diferente de buscarOuCriarUsuario em checkout.ts, usado no webhook de
// pagamento aprovado, contexto diferente).
export async function leadTemCompraAtiva(env: Env, email: string): Promise<boolean> {
  const userId = await usuarioPorEmail(env, email);
  if (!userId) return false; // nunca criou conta → nunca chegou a pagar

  const compraResp = await sb(env, `purchases?user_id=eq.${userId}&status=eq.active&select=id&limit=1`);
  const compras = (await compraResp.json()) as any[];
  if (Array.isArray(compras) && compras.length > 0) return true;
  // Segunda fonte: o Mercado Pago. Se o webhook falhou, não há compra nem usuário no banco,
  // mas o pagamento existe. Em dúvida (erro ao consultar), não cobra: trata como pago.
  return pagamentoAprovadoNoMP(env, email);
}

// O leitor já tem este título na biblioteca? Só leitura.
export async function leadTemTitulo(env: Env, email: string, slug: string): Promise<boolean> {
  const userId = await usuarioPorEmail(env, email);
  if (!userId) return false;
  const r = await sb(env, `user_library?user_id=eq.${userId}&select=id,products!inner(slug)&products.slug=eq.${encodeURIComponent(slug)}&limit=1`);
  if (!r.ok) throw new Error(`user_library ${r.status}`);
  return ((await r.json()) as any[]).length > 0;
}

async function usuarioPorEmail(env: Env, email: string): Promise<string | null> {
  const authUrl = `${env.SUPABASE_URL}/auth/v1/admin/users?email=${encodeURIComponent(email)}`;
  const authResp = await fetch(authUrl, {
    headers: {
      apikey: env.SUPABASE_SERVICE_KEY,
      Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`,
    },
  });
  if (!authResp.ok) return null;
  const authData = (await authResp.json()) as any;
  const users: any[] = authData.users ?? (Array.isArray(authData) ? authData : []);
  return users.find((u: any) => u.email === email)?.id ?? null;
}

// Consulta o MP por e-mail do pagador. Erro = true (fail-closed: não cobrar quem pode ter pago).
export async function pagamentoAprovadoNoMP(env: Env, email: string): Promise<boolean> {
  try {
    const resp = await fetch(
      `https://api.mercadopago.com/v1/payments/search?payer.email=${encodeURIComponent(email)}&status=approved&sort=date_created&criteria=desc&limit=5`,
      { headers: { Authorization: `Bearer ${env.MP_ACCESS_TOKEN ?? ''}` } },
    );
    if (!resp.ok) return true;
    const data = (await resp.json()) as any;
    const results: any[] = Array.isArray(data?.results) ? data.results : [];
    return results.some((p) => p?.status === 'approved');
  } catch {
    return true;
  }
}
