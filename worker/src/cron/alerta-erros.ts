/**
 * alerta-erros.ts — Três Trevo Worker
 * Alerta de erro simples (Agenda TT, etapa TT104).
 *
 * O monitor horário já confere Supabase, KV, catálogo e segurança. Faltava ver
 * o que o cliente vê: rota que responde 5xx (checkout fora do ar, exceção não
 * capturada) e chave de pagamento ausente no servidor. Este módulo:
 * 1. conta as respostas 5xx por hora, separando as rotas de venda;
 * 2. no cron, transforma contagem e chaves ausentes em erros/avisos;
 * 3. evita repetir o mesmo e-mail a cada hora (uma vez por 24 h por assinatura).
 */

import type { Env } from '../types';

export const KV_ERROS_ROTA = 'health:erros-rota';
export const KV_ULTIMO_ALERTA = 'health:ultimo-alerta';
export const JANELA_REPETICAO_MS = 24 * 3600 * 1000;
export const LIMITE_ERROS_GERAL = 5;

/** Rotas em que um 5xx significa venda perdida ou entrega parada. */
const PREFIXOS_VENDA = ['/api/checkout', '/api/webhook'];

export interface ContagemErros { total: number; venda: number; rotas: Record<string, number> }

export function ehRotaDeVenda(path: string): boolean {
  return PREFIXOS_VENDA.some(p => path === p || path.startsWith(p + '/'));
}

/** Soma um erro 5xx na contagem da hora. Nunca lança: o alerta não pode derrubar a resposta. */
export async function registrarErroRota(env: Env, path: string, status: number): Promise<void> {
  if (!env.TT_KV || status < 500) return;
  try {
    const raw = await env.TT_KV.get(KV_ERROS_ROTA);
    const c: ContagemErros = raw ? JSON.parse(raw) : { total: 0, venda: 0, rotas: {} };
    c.total += 1;
    if (ehRotaDeVenda(path)) c.venda += 1;
    c.rotas[path] = (c.rotas[path] || 0) + 1;
    await env.TT_KV.put(KV_ERROS_ROTA, JSON.stringify(c), { expirationTtl: 7200 });
  } catch (e) {
    console.error('[alerta-erros] não registrou o erro da rota:', e);
  }
}

/** Chaves sem as quais o checkout ou a entrega não funcionam. */
export function chavesFaltando(env: Env): string[] {
  const falta: string[] = [];
  if (!env.MP_ACCESS_TOKEN) falta.push('MP_ACCESS_TOKEN');
  if (!env.WEBHOOK_HMAC_SECRET) falta.push('WEBHOOK_HMAC_SECRET');
  if (!env.RESEND_API_KEY) falta.push('RESEND_API_KEY');
  return falta;
}

/** Lê a contagem da última hora, zera e acrescenta erros/avisos. Chaves ausentes viram erro. */
export async function conferirErrosEChaves(env: Env, erros: string[], avisos: string[]): Promise<ContagemErros> {
  const falta = chavesFaltando(env);
  if (falta.length) {
    erros.push(`Checkout e entrega sem chave no servidor: ${falta.join(', ')}. Quem tenta comprar recebe erro.`);
  }
  let c: ContagemErros = { total: 0, venda: 0, rotas: {} };
  if (env.TT_KV) {
    try {
      const raw = await env.TT_KV.get(KV_ERROS_ROTA);
      if (raw) c = JSON.parse(raw);
      await env.TT_KV.delete(KV_ERROS_ROTA);
    } catch (e) {
      avisos.push(`Não deu para ler a contagem de erros das rotas: ${String(e)}`);
    }
  }
  const lista = Object.entries(c.rotas).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([r, n]) => `${r} (${n})`).join(', ');
  if (c.venda > 0) erros.push(`Rotas de venda responderam erro ${c.venda} vez(es) na última hora: ${lista}`);
  else if (c.total >= LIMITE_ERROS_GERAL) erros.push(`O servidor respondeu erro ${c.total} vezes na última hora: ${lista}`);
  else if (c.total > 0) avisos.push(`O servidor respondeu erro ${c.total} vez(es) na última hora: ${lista}`);
  return c;
}

/** A mesma lista de erros, sem os números que mudam de hora em hora. */
export function assinaturaErros(erros: string[]): string {
  return erros.map(e => e.replace(/\d+/g, '#')).sort().join(' | ');
}

/** true se este conjunto de erros ainda não foi avisado nas últimas 24 h; grava o aviso. */
export async function alertaNovo(env: Env, erros: string[], agora = Date.now()): Promise<boolean> {
  if (!env.TT_KV) return true;
  const assinatura = assinaturaErros(erros);
  try {
    const raw = await env.TT_KV.get(KV_ULTIMO_ALERTA);
    const anterior = raw ? JSON.parse(raw) as { assinatura: string; em: number } : null;
    if (anterior && anterior.assinatura === assinatura && agora - anterior.em < JANELA_REPETICAO_MS) return false;
    await env.TT_KV.put(KV_ULTIMO_ALERTA, JSON.stringify({ assinatura, em: agora }), { expirationTtl: 2 * 24 * 3600 });
  } catch (e) {
    console.error('[alerta-erros] não leu o último alerta; envia assim mesmo:', e);
  }
  return true;
}
