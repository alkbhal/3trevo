import { describe, it, expect, vi, afterEach } from 'vitest';
import { handleLeadLivre } from '../src/routes/leads-livre';
import { handleEmailEngine } from '../src/cron/email-engine';
import { handleCartRecovery } from '../src/cron/cart-recovery';

const env = { SUPABASE_URL: 'https://sb.test', SUPABASE_SERVICE_KEY: 'svc', RESEND_API_KEY: 'r', MP_ACCESS_TOKEN: 'm' } as any;
const post = (b: unknown) => new Request('https://api.test/api/leads/livre', { method: 'POST', body: JSON.stringify(b) });
type Chamada = { url: string; metodo: string; corpo: any };

function mock(o: { status?: string; temLivro?: boolean; ativo?: boolean; eventoFalha?: boolean; due?: unknown[]; eventos?: unknown[] } = {}) {
  const c: Chamada[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: any = {}) => {
    const metodo = init.method ?? 'GET';
    c.push({ url, metodo, corpo: init.body ? JSON.parse(init.body) : null });
    if (metodo === 'POST' && url.includes('/lead_events') && o.eventoFalha) return new Response('x', { status: 500 });
    if (url.includes('api.resend.com')) return Response.json({ id: 'e' });
    if (metodo !== 'GET') return new Response(null, { status: 204 });
    if (url.includes('/admin/users')) return Response.json({ users: o.temLivro ? [{ id: 'u1', email: 'a@b.c' }] : [] });
    if (url.includes('/user_library')) return Response.json(o.temLivro ? [{ id: 'l' }] : []);
    if (url.includes('/leads?')) return Response.json([{ id: 'L1', email: 'a@b.c', nome: null, status: o.status ?? 'novo', unsub_token: 'tok' }]);
    if (url.includes('/catalogo?')) return Response.json([{ titulo: 'T', ativo: o.ativo ?? true }]);
    if (url.includes('/email_templates')) return Response.json([{ subject: 'Dívida', html: '<p>próximo</p><a href="{{unsubscribe_link}}">sair</a>' }]);
    if (url.includes('/email_sequence?sent_at')) return Response.json(o.due ?? []);
    if (url.includes('/email_sequence')) return Response.json([]);
    if (url.includes('/lead_events')) return Response.json(o.eventos ?? []);
    if (url.includes('mercadopago')) return Response.json({ results: [] });
    return new Response('?', { status: 500 });
  }));
  return c;
}
const agenda = (c: Chamada[]) => c.find((x) => x.metodo === 'POST' && x.url.includes('/email_sequence'));
const envios = (c: Chamada[]) => c.filter((x) => x.url.includes('api.resend.com'));
afterEach(() => vi.unstubAllGlobals());

describe('POST /api/leads/livre', () => {
  it('sem consentimento: 400 e nada é gravado', async () => {
    const c = mock();
    expect((await handleLeadLivre(post({ email: 'a@b.c' }), env)).status).toBe(400);
    expect((await handleLeadLivre(post({ email: 'a@b.c', consentimento: 'sim' }), env)).status).toBe(400);
    expect((await handleLeadLivre(post({ email: 'x', consentimento: true }), env)).status).toBe(400);
    expect(c).toHaveLength(0);
  });
  it('registra o consentimento e agenda só os 4 e-mails do Livre, nos dias 0, 2, 5 e 9', async () => {
    const c = mock();
    const r = await handleLeadLivre(post({ email: ' A@B.c ', consentimento: true, utm: { source: 'instagram' } }), env);
    expect(await r.json()).toEqual({ ok: true });
    const ev = c.find((x) => x.metodo === 'POST' && x.url.includes('/lead_events'))!;
    expect(ev.corpo).toMatchObject({ lead_id: 'L1', event_type: 'consentimento_email', utm_source: 'instagram', props: { origem: 'livre-trecho-gratis' } });
    const linhas = agenda(c)!.corpo as any[];
    expect(linhas.map((l) => l.tag)).toEqual(['livre_1', 'livre_2', 'livre_3', 'livre_4']);
    const t0 = Date.parse(linhas[0].scheduled_at);
    expect(linhas.map((l) => (Date.parse(l.scheduled_at) - t0) / 86400000)).toEqual([0, 2, 5, 9]);
  });
  it('sem o registro do consentimento, nada é agendado', async () => {
    const c = mock({ eventoFalha: true });
    expect((await handleLeadLivre(post({ email: 'a@b.c', consentimento: true }), env)).status).toBe(502);
    expect(agenda(c)).toBeUndefined();
  });
  it('quem já tem o livro não entra na sequência', async () => {
    const c = mock({ temLivro: true });
    expect((await handleLeadLivre(post({ email: 'a@b.c', consentimento: true }), env)).status).toBe(200);
    expect(agenda(c)).toBeUndefined();
  });
});

describe('envio da sequência do Livre', () => {
  const due = [{ id: 'S1', lead_id: 'L1', sequence_step: 201, tag: 'livre_2' }];
  it('envia com link de descadastro', async () => {
    const c = mock({ due });
    await handleEmailEngine(env);
    expect(envios(c)[0].corpo).toMatchObject({ to: 'a@b.c', subject: 'Dívida' });
    expect(envios(c)[0].corpo.html).toContain('/api/leads/unsub?token=tok');
  });
  it.each([{ temLivro: true }, { status: 'unsub' }])('comprou ou se descadastrou: apaga e não envia (%o)', async (o) => {
    const c = mock({ due, ...o });
    await handleEmailEngine(env);
    expect(envios(c)).toHaveLength(0);
    expect(c.some((x) => x.metodo === 'DELETE' && x.url.includes('id=eq.S1'))).toBe(true);
  });
});

describe('carrinho abandonado', () => {
  const eventos = [{ id: 'e', lead_id: 'L1', props: { slug: 'justicamento' }, criado_em: new Date(Date.now() - 7200000).toISOString() }];
  it('título fora de venda não agenda lembrete', async () => {
    const c = mock({ eventos, ativo: false });
    await handleCartRecovery(env);
    expect(agenda(c)).toBeUndefined();
  });
  it('título à venda agenda os 2 lembretes', async () => {
    const c = mock({ eventos });
    await handleCartRecovery(env);
    expect(agenda(c)!.corpo).toHaveLength(2);
  });
});
