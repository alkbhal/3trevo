// Ligação loja → FinIntel (Ático). Quem compra o e-book "Livre das Dívidas" recebe um código
// LDD-XXXX-XXXX que libera o plano Freemium no FinIntel, sem prazo.
//
// O FinIntel emite o código em POST https://finintel.com.br/api/ebook/emitir, com a chave
// compartilhada no cabeçalho X-Loja-Chave (aqui FININTEL_LOJA_CHAVE; lá EBOOK_LOJA_CHAVE).
// O mesmo pedido devolve sempre o mesmo código, então reenvios do MP e consultas repetidas da
// área do cliente não geram códigos novos. Pedido = "compra-<purchase_id>".
//
// Falha aqui nunca bloqueia a venda: sem chave ou com o FinIntel fora, o e-mail sai sem o
// bloco do código e a área do cliente tenta de novo quando a pessoa abrir.
import type { Env } from '../types';
import { usuarioDoToken } from './nema';
import { sb } from '../sb';

export const SLUG_EBOOK_FININTEL = 'livre-das-dividas';
const URL_EMITIR = 'https://finintel.com.br/api/ebook/emitir';

export interface CodigoFinintel { codigo: string; link: string }

export function pedidoDaCompra(purchaseId: string): string | null {
  return /^[A-Za-z0-9-]{1,72}$/.test(purchaseId) ? `compra-${purchaseId}` : null;
}

export async function emitirCodigoFinintel(env: Env, purchaseId: string): Promise<CodigoFinintel | null> {
  const chave = env.FININTEL_LOJA_CHAVE?.trim();
  const pedido = pedidoDaCompra(purchaseId);
  if (!chave || !pedido) return null;
  try {
    const resp = await fetch(URL_EMITIR, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Loja-Chave': chave },
      body: JSON.stringify({ pedido }),
      signal: AbortSignal.timeout(8000),
    });
    if (!resp.ok) {
      console.error('[finintel] emitir falhou:', resp.status);
      return null;
    }
    const r = (await resp.json()) as any;
    if (typeof r?.codigo !== 'string' || !/^LDD-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(r.codigo)) return null;
    return { codigo: r.codigo, link: `https://finintel.com.br/?ebook=${encodeURIComponent(r.codigo)}` };
  } catch (err) {
    console.error('[finintel] erro ao emitir:', err);
    return null;
  }
}

// GET /api/finintel/codigo (logado) → { ok, comprou, codigo?, link? }
export async function handleFinintelCodigo(request: Request, env: Env): Promise<Response> {
  const user = await usuarioDoToken(request, env);
  if (!user) return Response.json({ ok: false, erro: 'login_necessario' }, { status: 401 });

  const resp = await sb(
    env,
    `purchases?user_id=eq.${encodeURIComponent(user.id)}&status=eq.active` +
      `&select=id,products!inner(slug)&products.slug=eq.${SLUG_EBOOK_FININTEL}&limit=1`
  );
  if (!resp.ok) {
    console.error('[finintel] consulta de compra falhou:', resp.status);
    return Response.json({ ok: false, erro: 'indisponivel' }, { status: 503 });
  }
  const [compra] = (await resp.json()) as any[];
  if (!compra?.id) return Response.json({ ok: true, comprou: false });

  const c = await emitirCodigoFinintel(env, String(compra.id));
  if (!c) return Response.json({ ok: false, comprou: true, erro: 'codigo_indisponivel' }, { status: 503 });
  return Response.json({ ok: true, comprou: true, ...c });
}
