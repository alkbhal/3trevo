import { describe, it, expect, vi, afterEach } from 'vitest';
import { emitirCodigoFinintel, handleFinintelCodigo, pedidoDaCompra } from '../src/routes/finintel';

const PID = '11111111-2222-3333-4444-555555555555';
const base = { SUPABASE_URL: 'https://sb.test', SUPABASE_SERVICE_KEY: 'svc' } as any;
const comChave = { ...base, FININTEL_LOJA_CHAVE: 'k'.repeat(64) } as any;
const req = (token?: string) =>
  new Request('https://api.test/api/finintel/codigo', { headers: token ? { Authorization: `Bearer ${token}` } : {} });

function mockFetch(o: { compras?: unknown[]; emitir?: number; codigo?: string }) {
  const f = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.includes('/auth/v1/user')) return Response.json({ id: 'u1', email: 'a@b.c' });
    if (url.includes('/rest/v1/purchases')) return Response.json(o.compras ?? []);
    if (url.startsWith('https://finintel.com.br/api/ebook/emitir')) {
      return o.emitir && o.emitir !== 200
        ? new Response('x', { status: o.emitir })
        : Response.json({ codigo: o.codigo ?? 'LDD-ABCD-EFGH', repetido: false });
    }
    return new Response('?', { status: 500 });
  });
  vi.stubGlobal('fetch', f);
  return f;
}

afterEach(() => vi.unstubAllGlobals());

describe('emitirCodigoFinintel', () => {
  it('sem chave: não chama o FinIntel', async () => {
    const f = mockFetch({});
    expect(await emitirCodigoFinintel(base, PID)).toBeNull();
    expect(f).not.toHaveBeenCalled();
  });

  it('envia a chave e o pedido da compra; devolve código e link', async () => {
    const f = mockFetch({});
    const r = await emitirCodigoFinintel(comChave, PID);
    expect(r).toEqual({ codigo: 'LDD-ABCD-EFGH', link: 'https://finintel.com.br/?ebook=LDD-ABCD-EFGH' });
    const [, init] = f.mock.calls[0] as [string, RequestInit];
    expect((init.headers as any)['X-Loja-Chave']).toBe('k'.repeat(64));
    expect(JSON.parse(String(init.body))).toEqual({ pedido: `compra-${PID}` });
  });

  it('FinIntel fora ou resposta estranha: null, sem lançar', async () => {
    mockFetch({ emitir: 503 });
    expect(await emitirCodigoFinintel(comChave, PID)).toBeNull();
    mockFetch({ codigo: '<script>' });
    expect(await emitirCodigoFinintel(comChave, PID)).toBeNull();
  });

  it('pedido só aceita id seguro', () => {
    expect(pedidoDaCompra('a/b')).toBeNull();
    expect(pedidoDaCompra(PID)).toBe(`compra-${PID}`);
  });
});

describe('handleFinintelCodigo', () => {
  it('sem login: 401', async () => {
    mockFetch({});
    expect((await handleFinintelCodigo(req(), comChave)).status).toBe(401);
  });

  it('sem compra do livro: comprou=false', async () => {
    mockFetch({ compras: [] });
    const r = await handleFinintelCodigo(req('t'.repeat(40)), comChave);
    expect(await r.json()).toEqual({ ok: true, comprou: false });
  });

  it('com compra: devolve o código', async () => {
    mockFetch({ compras: [{ id: PID }] });
    const r = await handleFinintelCodigo(req('t'.repeat(40)), comChave);
    expect(await r.json()).toMatchObject({ ok: true, comprou: true, codigo: 'LDD-ABCD-EFGH' });
  });
});
