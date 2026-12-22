/**
 * checkout.ts — Três Trevo Worker
 * Integração completa com Mercado Pago:
 *   POST /api/checkout/preferencia  — cria preferência MP + retorna init_point
 *   POST /api/webhook/pagamento     — recebe notificação MP, processa compra
 *   GET  /api/download              — entrega PDF via token UUID
 *
 * Secrets necessários:
 *   MP_ACCESS_TOKEN       — APP_USR-... do Mercado Pago (produção)
 *   WEBHOOK_HMAC_SECRET   — secret configurado no painel MP → Webhooks
 *   SUPABASE_URL, SUPABASE_SERVICE_KEY, RESEND_API_KEY
 */

import type { Env } from '../types';
import { sb } from '../sb';
import { notify } from '../notify';
import { arquivoForge, resolverUrlExterna } from '../forge-download';
import { verificarToken } from './admin-catalog';
import {
  usuarioDoToken, reservarNema, cancelarReservaNema, confirmarResgateNema,
  creditarCompraNema, estornarCompraNema, reservaDoMetadata, valorNemaReais,
} from './nema';
import { validarDadosNF, payerMP, salvarDadosFiscais } from '../fiscal';
import { emitirCodigoFinintel, SLUG_EBOOK_FININTEL, type CodigoFinintel } from './finintel';

function escapeHtml(s: string): string {
  return s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');
}

const MP_API = 'https://api.mercadopago.com';
const SITE_URL = 'https://3trevo.com.br';
const WORKER_URL = 'https://tres-trevo-api.al-kbhal.workers.dev';

// ─── 1. Criar Preferência MP ─────────────────────────────────────────────────
export async function handleCriarPreferencia(request: Request, env: Env): Promise<Response> {
  if (!env.MP_ACCESS_TOKEN) {
    return Response.json({ ok: false, erro: 'gateway_nao_configurado' }, { status: 503 });
  }

  let body: any;
  try { body = await request.json(); } catch { return new Response('Bad Request', { status: 400 }); }

  const { slug } = body;
  let email: string = body?.email;
  if (!slug || !email) {
    return Response.json({ ok: false, erro: 'slug e email obrigatórios' }, { status: 400 });
  }
  if (typeof slug !== 'string' || !/^[a-z0-9][a-z0-9-]*[a-z0-9]$/.test(slug) || slug.length > 80) {
    return Response.json({ ok: false, erro: 'slug inválido' }, { status: 400 });
  }
  // Nota fiscal: CPF/CNPJ e endereço obrigatórios (validados de novo aqui).
  const nf = validarDadosNF(body?.nf);
  if (!nf) {
    return Response.json({ ok: false, erro: 'dados_fiscais_invalidos' }, { status: 400 });
  }

  // Buscar produto no Supabase (catalogo é a fonte de verdade com 11 slugs)
  const prodResp = await fetch(
    `${env.SUPABASE_URL}/rest/v1/catalogo?slug=eq.${slug}&ativo=eq.true&select=slug,titulo,preco,cotas,autor`,
    { headers: supabaseHeaders(env) }
  );
  const [produto] = (await prodResp.json()) as any[];
  if (!produto) {
    return Response.json({ ok: false, erro: 'produto_nao_encontrado' }, { status: 404 });
  }

  // Instrumentação de funil (Fase 1 recuperação de carrinho): registra o início do checkout
  // sem bloquear nem atrasar o pagamento — mesmo padrão fire-and-forget de leads.ts/track.ts.
  const nome = typeof body?.nome === 'string' ? body.nome.trim().slice(0, 120) : '';
  registrarInicioCheckout(env, email, slug, nome).catch((e) =>
    console.error('[checkout] registrarInicioCheckout falhou:', e)
  );

  // Nema (fase 0): cliente logado pode usar o saldo como desconto. A reserva trava o
  // saldo até o pagamento; se o pagamento não vier, ela expira sozinha.
  const preco = Number(produto.preco);
  let desconto = 0;
  let nemaUsado = 0;
  let reservaRef: string | null = null;
  // Cliente logado: a compra fica na conta dele, independente do e-mail digitado no checkout.
  const logado = await usuarioDoToken(request, env);
  if (body?.usar_nema === true && !logado) {
    return Response.json({ ok: false, erro: 'login_necessario' }, { status: 401 });
  }
  if (logado) email = logado.email;
  if (body?.usar_nema === true && logado) {
    const reserva = await reservarNema(env, logado.id, preco);
    if (reserva && reserva.quantidade > 0 && reserva.reserva_ref) {
      desconto = reserva.desconto;
      nemaUsado = reserva.quantidade;
      reservaRef = reserva.reserva_ref;
    }
  }

  // Conta do comprador nasce já no checkout, sem depender do pagamento. O id segue no metadata da
  // preferência e volta no webhook: quem pagou é identificado por ele, não pelo e-mail devolvido pelo MP.
  const compradorId = logado?.id ?? (await garantirContaComprador(env, String(email).trim().toLowerCase(), nome));

  // Criar preferência no MP
  const prefBody = {
    items: [{
      id: slug,
      title: produto.titulo,
      quantity: 1,
      unit_price: Math.round((preco - desconto) * 100) / 100,
      currency_id: 'BRL',
    }],
    payer: { email, ...payerMP(nf, nome) },
    external_reference: slug,
    // O e-mail do comprador vai no metadata da preferência: o Mercado Pago devolve o pagador
    // mascarado em pagamentos PIX (ex.: "XXXXXXXXXXX"), e sem e-mail válido não há conta nem entrega.
    metadata: {
      nf,
      comprador_email: String(email).trim().toLowerCase(),
      ...(compradorId ? { comprador_user_id: compradorId } : {}),
      ...(reservaRef ? { nema_reserva: reservaRef, nema_quantidade: nemaUsado } : {}),
    },
    notification_url: `${WORKER_URL}/api/webhook/pagamento`,
    back_urls: {
      success: `${SITE_URL}/area-cliente.html?status=success&slug=${slug}`,
      failure: `${SITE_URL}/checkout.html?slug=${slug}&status=failed`,
      pending: `${SITE_URL}/area-cliente.html?status=pending`,
    },
    auto_return: 'approved',
    statement_descriptor: 'EDITORA TRES TREVO',
    payment_methods: {
      excluded_payment_types: [
        { id: 'ticket' },
        { id: 'atm' },
      ],
    },
  };

  const mpResp = await fetch(`${MP_API}/checkout/preferences`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.MP_ACCESS_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(prefBody),
  });

  if (!mpResp.ok) {
    const err = await mpResp.text();
    console.error('[preferencia] erro MP:', err);
    if (reservaRef) await cancelarReservaNema(env, reservaRef);
    return Response.json({ ok: false, erro: 'falha_ao_criar_preferencia' }, { status: 502 });
  }

  const pref = (await mpResp.json()) as any;
  return Response.json({
    ok: true,
    init_point: pref.init_point,       // URL de checkout MP (produção)
    sandbox_init_point: pref.sandbox_init_point,
    preference_id: pref.id,
    nema_usado: nemaUsado,
    desconto,
  });
}

// ─── 2. Webhook MP ───────────────────────────────────────────────────────────
export async function handleWebhookPagamento(request: Request, env: Env): Promise<Response> {
  // MP envia GET para validação inicial da URL
  if (request.method === 'GET') return new Response('ok', { status: 200 });

  // Verificar assinatura MP (fail-closed: sem secret = 503)
  if (!env.WEBHOOK_HMAC_SECRET) {
    console.error('[webhook] WEBHOOK_HMAC_SECRET ausente — rejeitando');
    return new Response('Service Unavailable', { status: 503 });
  }
  const valido = await verificarAssinaturaMP(request.clone(), env.WEBHOOK_HMAC_SECRET);
  if (!valido) {
    // Antes a rejeição não deixava rastro: um segredo errado fazia o pagamento sumir sem registro.
    console.error('[webhook] assinatura inválida');
    await registrarAuditoria(env, 'webhook_assinatura_invalida', { headers: 'x-signature-presente' });
    return new Response('Unauthorized', { status: 401 });
  }

  let body: any;
  try { body = await request.clone().json(); } catch {
    return new Response('ok', { status: 200 }); // MP não deve retentar se for inválido
  }

  console.log('[webhook] recebido:', JSON.stringify(body));

  // Suporta IPN (?type=payment&id=) e Notifications (body.action + body.data.id)
  const topic = body?.type || body?.topic || body?.action?.split('.')?.[0] || '';
  const mpPaymentId = body?.data?.id || body?.id || null;

  if (!mpPaymentId || !['payment'].includes(topic)) {
    return new Response('ignored', { status: 200 });
  }

  // Buscar pagamento completo na API MP
  const mpPayment = await buscarPagamentoMP(String(mpPaymentId), env.MP_ACCESS_TOKEN ?? '');
  if (!mpPayment) {
    // 5xx de propósito: o MP reenvia a notificação. Com 200 a falha some sem registro.
    console.error('[webhook] falha ao buscar pagamento MP:', mpPaymentId);
    await registrarAuditoria(env, 'webhook_erro', { mpPaymentId, erro: 'mp_fetch_falhou' });
    return new Response('mp_error', { status: 500 });
  }

  // Só processar aprovados
  if (mpPayment.status !== 'approved') {
    console.log('[webhook] status ignorado:', mpPayment.status);
    return new Response('not_approved', { status: 200 });
  }

  return processarPagamentoAprovado(env, mpPayment, String(mpPaymentId));
}

// Processa um pagamento já confirmado como aprovado no MP. Usado pelo webhook e pela conciliação.
// Idempotente: registrarCompraMp só marca 'novo' na primeira gravação, então reprocessar não duplica nada.
export async function processarPagamentoAprovado(env: Env, mpPayment: any, mpPaymentId: string): Promise<Response> {
  const productSlug = mpPayment.external_reference ?? '';
  // Prioridade: e-mail do checkout (metadata, gravado por nós) > e-mail do pagador no MP.
  // O MP pode devolver o e-mail mascarado; só aceitamos um endereço com formato válido.
  const emailPagador = emailValido(mpPayment.metadata?.comprador_email) ?? emailValido(mpPayment.payer?.email) ?? '';
  const nomePagador = mpPayment.payer?.first_name
    ? `${mpPayment.payer.first_name} ${mpPayment.payer.last_name ?? ''}`.trim()
    : emailPagador.split('@')[0];
  const valor = Number(mpPayment.transaction_amount ?? 0);
  const metodo = mpPayment.payment_type_id ?? 'unknown';

  if (await pagamentoJaVinculado(env, mpPaymentId)) {
    return Response.json({ ok: true, ja_processado: true });
  }

  if (!productSlug) {
    console.error('[webhook] dados ausentes:', { mpPaymentId });
    return new Response('dados_ausentes', { status: 200 });
  }
  if (!emailPagador) {
    // Pagamento aprovado sem nenhum e-mail utilizável: 5xx e auditoria, nunca um 200 silencioso.
    console.error('[webhook] e-mail do comprador indisponível:', { mpPaymentId, productSlug });
    await registrarAuditoria(env, 'webhook_usuario_indisponivel', { mpPaymentId, productSlug, motivo: 'sem_email_valido' });
    return new Response('usuario_indisponivel', { status: 500 });
  }

  // Quem pagou: a conta criada no checkout (metadata, id); sem ela, achamos/criamos pelo e-mail.
  const compradorId = uuidValido(mpPayment.metadata?.comprador_user_id);
  const userId = compradorId ?? (await buscarOuCriarUsuario(emailPagador, nomePagador, env));
  if (!userId) {
    // Sem comprador não há compra nem entrega. Não gravamos compra órfã: 5xx faz o MP reenviar
    // e a conciliação horária tenta de novo. A falha fica na auditoria, não some em silêncio.
    console.error('[webhook] usuário não resolvido:', { mpPaymentId, productSlug });
    await registrarAuditoria(env, 'webhook_usuario_indisponivel', { mpPaymentId, productSlug });
    return new Response('usuario_indisponivel', { status: 500 });
  }

  // Registrar compra via RPC
  const rpc = await registrarCompraMp({
    env,
    userId,
    mpPaymentId: mpPaymentId,
    productSlug,
    valor,
    metodo,
    rawMp: mpPayment,
  });

  if (!rpc.ok) {
    console.error('[webhook] rpc falhou:', rpc.erro);
    await registrarAuditoria(env, 'webhook_erro', { mpPaymentId, erro: rpc.erro });
    // 5xx: o MP reenvia; a gravação é idempotente por mp_payment_id, então o reenvio é seguro.
    return new Response('rpc_error', { status: 500 });
  }

  // Compra já registrada sem comprador (falha antiga): vincula agora e segue a entrega normal.
  // Só age se a compra ainda não tem dono, então um reenvio do MP não repete nada.
  const reatribuida = !rpc.novo && rpc.purchase_id
    ? await vincularCompraOrfa(env, { purchaseId: rpc.purchase_id, userId, tipo: rpc.tipo ?? 'ebook' })
    : null;
  const entregar = rpc.novo || reatribuida !== null;

  // Rede de proteção (não bloqueia: o cliente já pagou). Só na 1ª vez que o pagamento é registrado.
  if (rpc.novo) await alertarValorDivergente(env, productSlug, valor, mpPaymentId);

  // Nota fiscal: grava CPF/CNPJ e endereço informados no checkout (idempotente).
  await salvarDadosFiscais(env, {
    mpPaymentId: String(mpPaymentId), purchaseId: rpc.purchase_id ?? null,
    email: emailPagador, nome: nomePagador, valor, metadata: mpPayment.metadata,
  }).catch((e) => console.error('[webhook] salvarDadosFiscais falhou:', e));

  // Nema: confirma o saldo usado nesta compra e credita o Nema que ela gera.
  // As duas funções são idempotentes, então rodam também quando o MP reenvia o aviso.
  // O sorteio está parado até a autorização legal: a compra não distribui números.
  const reservaRef = reservaDoMetadata(mpPayment.metadata);
  if (reservaRef) await confirmarResgateNema(env, reservaRef, mpPaymentId, rpc.purchase_id ?? null);
  let nemaGanho = 0;
  if (rpc.purchase_id) nemaGanho = await creditarCompraNema(env, userId, rpc.purchase_id, valor);

  if (entregar) {
    // Livre das Dívidas: código que libera o Freemium no FinIntel (falha não bloqueia a entrega).
    const finintel = productSlug === SLUG_EBOOK_FININTEL && rpc.purchase_id
      ? await emitirCodigoFinintel(env, String(rpc.purchase_id))
      : null;
    if (env.RESEND_API_KEY) {
      await enviarEmailCompra(env, {
        email: emailPagador,
        nome: nomePagador,
        ebookTitulo: rpc.ebook_titulo ?? productSlug,
        downloadToken: reatribuida?.downloadToken ?? rpc.download_token,
        tipo: rpc.tipo ?? 'ebook',
        productSlug,
        nema: nemaGanho,
        valorNema: nemaGanho > 0 ? await valorNemaReais(env) : 0,
        valor,
        finintel,
      }).catch(err => console.error('[webhook] email falhou:', err));
    }
  }

  await registrarAuditoria(env, 'webhook_pagamento', {
    mp_payment_id: mpPaymentId,
    purchase_id: rpc.purchase_id,
    novo: rpc.novo,
  });

  return Response.json({ ok: true });
}



// ─── 3. Download (UUID token) ─────────────────────────────────────────────────
export async function handleDownload(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const token = url.searchParams.get('token');

  if (!token || !/^[0-9a-f-]{36}$/i.test(token)) return new Response('Link inválido', { status: 400 });

  // Buscar token na tabela downloads
  const resp = await fetch(
    `${env.SUPABASE_URL}/rest/v1/downloads?token=eq.${token}&select=id,product_id,expira_em,usado_em,download_count`,
    { headers: supabaseHeaders(env) }
  );
  const [dl] = (await resp.json()) as any[];

  if (!dl) return new Response('Link inválido ou expirado', { status: 404 });
  if (new Date(dl.expira_em) < new Date()) {
    return new Response('Link expirado. Contate sac@3trevo.com.br para renovação.', { status: 410 });
  }

  // Atomic check + increment — evita TOCTOU no limite de downloads
  const incrResp = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/increment_download_count`, {
    method: 'POST',
    headers: { ...supabaseHeaders(env), 'Content-Type': 'application/json' },
    body: JSON.stringify({ dl_id: dl.id, dl_ip: request.headers.get('cf-connecting-ip') ?? '' }),
  });
  if (!incrResp.ok || (await incrResp.json()) !== true) {
    return new Response('Limite de downloads atingido. Contate sac@3trevo.com.br.', { status: 403 });
  }

  // Buscar arquivo do produto
  const prodResp = await fetch(
    `${env.SUPABASE_URL}/rest/v1/products?id=eq.${dl.product_id}&select=arquivo_url,epub_url,titulo`,
    { headers: supabaseHeaders(env) }
  );
  const [produto] = (await prodResp.json()) as any[];
  // PDF em arquivo_url, EPUB em epub_url — produto só com EPUB também é entregue.
  const arquivo: string | undefined = produto?.arquivo_url || produto?.epub_url;
  if (!arquivo) {
    return new Response('Arquivo não configurado', { status: 404 });
  }

  // Assina o arquivo no Supabase Storage (bucket "ebooks") -- mesmo mecanismo real que
  // get-download (edge function) já usa pro leitor/biblioteca. Rota antiga apontava pra
  // um bucket R2 que nunca chegou a ser configurado (achado real: TODO download por
  // e-mail quebrava com 500, "r2_not_configured" -- corrigido nesta sessão).
  // URL do forge sai assinada (o forge recusa link sem assinatura).
  if (arquivo.startsWith('http')) {
    const destino = await resolverUrlExterna(arquivo, env);
    if (!destino) return new Response('Download temporariamente indisponível. Contate sac@3trevo.com.br.', { status: 503 });
    return Response.redirect(destino, 302);
  }
  const signResp = await fetch(
    `${env.SUPABASE_URL}/storage/v1/object/sign/ebooks/${encodeURIComponent(arquivo)}`,
    {
      method: 'POST',
      headers: { ...supabaseHeaders(env), 'Content-Type': 'application/json' },
      body: JSON.stringify({ expiresIn: 259200 }), // 72h, mesmo prazo já anunciado no e-mail
    }
  );
  const signed = await signResp.json() as { signedURL?: string; message?: string };
  if (!signed.signedURL) {
    console.error('[download] falha ao assinar arquivo:', arquivo, signed.message);
    return Response.json({ ok: false, erro: 'assinatura_falhou' }, { status: 500 });
  }

  return Response.redirect(`${env.SUPABASE_URL}/storage/v1${signed.signedURL}`, 302);
}

// ─── 4. Reembolso (admin) — CDC art.49, direito de arrependimento ────────────
// POST /api/admin/reembolso  { purchase_id }
// Aciona o reembolso real no MP (dinheiro), depois cancela as cotas do
// participante — nessa ordem, pra nunca cancelar cota sem o dinheiro ter
// voltado de verdade. Idempotente: purchase já 'refunded' retorna 409 sem
// tentar de novo (evita reembolso duplicado na API do MP).
export async function handleReembolso(request: Request, env: Env): Promise<Response> {
  if (!(await verificarToken(request, env))) {
    return Response.json({ ok: false, erro: 'unauthorized' }, { status: 401 });
  }
  if (!env.MP_ACCESS_TOKEN) {
    return Response.json({ ok: false, erro: 'gateway_nao_configurado' }, { status: 503 });
  }

  let body: any;
  try { body = await request.json(); } catch { return Response.json({ ok: false, erro: 'bad_request' }, { status: 400 }); }
  const purchaseId = body?.purchase_id;
  if (typeof purchaseId !== 'string' || !/^[0-9a-f-]{36}$/i.test(purchaseId)) {
    return Response.json({ ok: false, erro: 'purchase_id inválido' }, { status: 400 });
  }

  const purchaseResp = await sb(env, `purchases?id=eq.${purchaseId}&select=id,payment_id,status`);
  const [purchase] = (await purchaseResp.json()) as any[];
  if (!purchase) return Response.json({ ok: false, erro: 'compra_nao_encontrada' }, { status: 404 });
  if (purchase.status === 'refunded') {
    return Response.json({ ok: false, erro: 'ja_reembolsado' }, { status: 409 });
  }

  const paymentResp = await sb(env, `payments?id=eq.${purchase.payment_id}&select=id,mp_payment_id,status`);
  const [payment] = (await paymentResp.json()) as any[];
  if (!payment?.mp_payment_id) {
    return Response.json({ ok: false, erro: 'pagamento_sem_mp_payment_id' }, { status: 400 });
  }

  // Chamar API de reembolso do MP — dinheiro de verdade. PIX volta em
  // minutos/horas; cartão de crédito repassa ao emissor, prazo fora do
  // controle do MP/3Trevo (normalmente 1-2 faturas).
  const mpResp = await fetch(`${MP_API}/v1/payments/${payment.mp_payment_id}/refunds`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.MP_ACCESS_TOKEN}`, 'Content-Type': 'application/json' },
  });
  if (!mpResp.ok) {
    const err = await mpResp.text();
    console.error('[reembolso] erro MP:', err);
    await registrarAuditoria(env, 'reembolso_erro', { purchase_id: purchaseId, mp_payment_id: payment.mp_payment_id, erro: err });
    return Response.json({ ok: false, erro: 'falha_ao_reembolsar' }, { status: 502 });
  }

  // Dinheiro confirmado de volta — agora cancela as cotas: apaga os números
  // sorteáveis da compra e o registro de cotas, marca purchase/payment como
  // reembolsados. Não bloqueia a resposta ao admin em caso de falha parcial
  // aqui (a auditoria registra o estado real pra conferência manual).
  await Promise.all([
    sb(env, `draw_numbers?purchase_id=eq.${purchaseId}`, { method: 'DELETE', headers: { Prefer: 'return=minimal' } }),
    sb(env, `draw_entries?purchase_id=eq.${purchaseId}`, { method: 'DELETE', headers: { Prefer: 'return=minimal' } }),
    sb(env, `purchases?id=eq.${purchaseId}`, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ status: 'refunded' }) }),
    sb(env, `payments?id=eq.${payment.id}`, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ status: 'refunded' }) }),
  ]);

  await estornarCompraNema(env, purchaseId);

  await registrarAuditoria(env, 'reembolso_processado', { purchase_id: purchaseId, payment_id: payment.id, mp_payment_id: payment.mp_payment_id });

  return Response.json({ ok: true });
}

// ─── Helpers: MP API ─────────────────────────────────────────────────────────
async function buscarPagamentoMP(paymentId: string, accessToken: string): Promise<any | null> {
  try {
    const resp = await fetch(`${MP_API}/v1/payments/${paymentId}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!resp.ok) return null;
    return await resp.json();
  } catch {
    return null;
  }
}

// Verifica assinatura MP x-signature: ts=...,v1=...
export async function verificarAssinaturaMP(request: Request, secret: string): Promise<boolean> {
  const xSig = request.headers.get('x-signature') ?? '';
  const xReqId = request.headers.get('x-request-id') ?? '';
  const body = await request.clone().json() as any;
  const mpId = body?.data?.id ?? body?.id ?? '';

  // Extrair ts e v1 do header
  const ts = xSig.match(/ts=([^,]+)/)?.[1] ?? '';
  const v1 = xSig.match(/v1=([^,]+)/)?.[1] ?? '';

  // Sem janela de tempo: o MP reenvia a notificação depois, com a assinatura original, e uma
  // janela de 5 minutos derrubava todo reenvio com 401. A assinatura cobre o ts; a segurança
  // contra aviso falso vem de buscar o pagamento na API do MP antes de gravar qualquer coisa.
  if (!ts) return false;

  if (!ts || !v1 || !mpId) {
    // Fallback: aceitar se secret não está configurado (dev)
    return !secret;
  }

  const message = `id:${mpId};request-id:${xReqId};ts:${ts}`;
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  );
  const sigBuf = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message));
  const expected = Array.from(new Uint8Array(sigBuf))
    .map(b => b.toString(16).padStart(2, '0')).join('');

  return timingSafeEqualHex(v1, expected);
}

// ponytail: mesmo helper em forge-webhook.ts — duplicado pra evitar novo
// arquivo compartilhado só por 2 call sites (CLAUDE.md: "prefer editing existing files")
function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// Aceita só e-mail com formato básico válido (rejeita valores mascarados como "XXXXXXXXXXX").
function emailValido(valor: unknown): string | null {
  if (typeof valor !== 'string') return null;
  const e = valor.trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) ? e : null;
}

function uuidValido(valor: unknown): string | null {
  return typeof valor === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(valor) ? valor : null;
}

// Conta do comprador criada no checkout. Falha aqui não bloqueia o pagamento: o webhook tenta de novo pelo e-mail.
async function garantirContaComprador(env: Env, email: string, nome: string): Promise<string | null> {
  try {
    return await buscarOuCriarUsuario(email, nome, env);
  } catch (e) {
    console.error('[checkout] conta do comprador não criada:', e);
    return null;
  }
}

// Pagamento que já tem comprador gravado (reprocessamento da conciliação): não há o que refazer.
async function pagamentoJaVinculado(env: Env, mpPaymentId: string): Promise<boolean> {
  try {
    const r = await fetch(
      `${env.SUPABASE_URL}/rest/v1/payments?id_externo=eq.${encodeURIComponent(mpPaymentId)}&user_id=not.is.null&select=id&limit=1`,
      { headers: supabaseHeaders(env) }
    );
    if (!r.ok) return false;
    const rows = (await r.json()) as any[];
    return rows.length > 0;
  } catch {
    return false;
  }
}

// ─── Helpers: Supabase Auth ───────────────────────────────────────────────────
async function buscarOuCriarUsuario(email: string, nome: string, env: Env): Promise<string | null> {
  const authUrl = `${env.SUPABASE_URL}/auth/v1/admin/users`;
  const headers = {
    apikey: env.SUPABASE_SERVICE_KEY,
    Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`,
    'Content-Type': 'application/json',
  };

  // Tentar criar (idempotente — retorna 422 se já existe)
  const createResp = await fetch(authUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      email,
      email_confirm: true,
      user_metadata: { nome },
    }),
  });

  if (!createResp.ok && createResp.status !== 422) {
    // Causa registrada: a falha de criação chegava só como "null" e sumia no fluxo.
    console.error('[auth] criar usuário falhou:', createResp.status, (await createResp.text()).slice(0, 300));
  }

  if (createResp.ok) {
    const user = (await createResp.json()) as any;
    return user.id;
  }

  // Usuário já existe — buscar pelo email
  const listResp = await fetch(`${authUrl}?email=${encodeURIComponent(email)}`, { headers });
  if (!listResp.ok) {
    console.error('[auth] falha ao buscar usuário:', await listResp.text());
    return null;
  }
  const data = (await listResp.json()) as any;
  const users: any[] = data.users ?? (Array.isArray(data) ? data : []);
  const found = users.find((u: any) => u.email === email);
  return found?.id ?? null;
}

// ─── Conferência do valor pago ───────────────────────────────────────────────
// O servidor cria a cobrança com o preço do catálogo menos o desconto do Nema (no máximo metade do
// preço). Logo o valor aprovado no MP deve ficar entre 50% do preço e o preço cheio. Fora disso é
// anômalo: só avisamos, pois recusar um pagamento já aprovado deixaria o cliente sem o ebook.
export function valorDivergente(valor: number, preco: number): boolean {
  if (!Number.isFinite(valor) || !Number.isFinite(preco) || preco <= 0) return false; // sem referência: não opina
  return valor < preco * 0.5 - 0.01 || valor > preco + 0.01;
}

async function alertarValorDivergente(env: Env, slug: string, valor: number, mpPaymentId: string): Promise<void> {
  try {
    const r = await fetch(
      `${env.SUPABASE_URL}/rest/v1/catalogo?slug=eq.${encodeURIComponent(slug)}&select=preco`,
      { headers: supabaseHeaders(env) }
    );
    const [row] = (await r.json()) as Array<{ preco: number | string }>;
    const preco = Number(row?.preco);
    if (!valorDivergente(valor, preco)) return;
    await registrarAuditoria(env, 'webhook_valor_divergente', { mpPaymentId, slug, valor, preco });
    await notify(
      env,
      `⚠️ Pagamento ${mpPaymentId} (${slug}): valor R$ ${valor.toFixed(2)} fora da faixa do catálogo (R$ ${preco.toFixed(2)}). Conferir no Mercado Pago.`
    );
  } catch (e) {
    console.error('[webhook] conferência de valor falhou:', e);
  }
}

// ─── Helpers: RPC registrar_compra_mp ────────────────────────────────────────
async function registrarCompraMp(opts: {
  env: Env;
  userId: string | null;
  mpPaymentId: string;
  productSlug: string;
  valor: number;
  metodo: string;
  rawMp: object;
}): Promise<any> {
  const { env, userId, mpPaymentId, productSlug, valor, metodo, rawMp } = opts;
  const resp = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/registrar_compra_mp`, {
    method: 'POST',
    headers: { ...supabaseHeaders(env), 'Content-Type': 'application/json' },
    body: JSON.stringify({
      p_user_id: userId,
      p_mp_payment_id: mpPaymentId,
      p_product_slug: productSlug,
      p_valor: valor,
      p_metodo: metodo,
      p_raw_mp: rawMp,
    }),
  });
  return (await resp.json()) as any;
}

// Vincula ao comprador uma compra registrada sem dono (falha antiga). Só age se a compra ainda
// não tem user_id, então reenvios não repetem nada. Ordem: acesso e token primeiro, vínculo da
// compra por último; se algo falhar no meio, o vínculo não existe e a próxima tentativa refaz
// a entrega. Devolve o token de download, ou null se a compra já tinha dono.
async function vincularCompraOrfa(
  env: Env,
  opts: { purchaseId: string; userId: string; tipo: string }
): Promise<{ downloadToken: string | null } | null> {
  const base = env.SUPABASE_URL;
  const jsonHeaders = { ...supabaseHeaders(env), 'Content-Type': 'application/json' };

  const cResp = await fetch(`${base}/rest/v1/purchases?id=eq.${opts.purchaseId}&select=id,user_id,payment_id,product_id`, {
    headers: supabaseHeaders(env),
  });
  if (!cResp.ok) throw new Error(`vincular: leitura da compra falhou (${cResp.status})`);
  const [compra] = (await cResp.json()) as any[];
  if (!compra || compra.user_id) return null;

  const falha = async (resp: Response, passo: string) => {
    if (!resp.ok) throw new Error(`vincular: ${passo} falhou (${resp.status}): ${(await resp.text()).slice(0, 200)}`);
  };

  const lib = await fetch(`${base}/rest/v1/user_library?on_conflict=user_id,product_id`, {
    method: 'POST',
    headers: { ...jsonHeaders, Prefer: 'resolution=ignore-duplicates' },
    body: JSON.stringify({ user_id: opts.userId, product_id: compra.product_id, origem: 'purchase', origem_id: compra.id }),
  });
  await falha(lib, 'biblioteca');

  let downloadToken: string | null = null;
  if (opts.tipo !== 'acesso_app') {
    const dl = await fetch(`${base}/rest/v1/downloads`, {
      method: 'POST',
      headers: { ...jsonHeaders, Prefer: 'return=representation' },
      body: JSON.stringify({
        user_id: opts.userId,
        product_id: compra.product_id,
        expira_em: new Date(Date.now() + 72 * 60 * 60 * 1000).toISOString(),
      }),
    });
    await falha(dl, 'download');
    const [linha] = (await dl.json()) as any[];
    downloadToken = linha?.token ?? null;
  }

  if (compra.payment_id) {
    const pay = await fetch(`${base}/rest/v1/payments?id=eq.${compra.payment_id}&user_id=is.null`, {
      method: 'PATCH',
      headers: jsonHeaders,
      body: JSON.stringify({ user_id: opts.userId }),
    });
    await falha(pay, 'pagamento');
  }

  // Gate: só grava o vínculo se ainda não houver dono. Se outro processo venceu, nada muda.
  const gate = await fetch(`${base}/rest/v1/purchases?id=eq.${compra.id}&user_id=is.null&select=id`, {
    method: 'PATCH',
    headers: { ...jsonHeaders, Prefer: 'return=representation' },
    body: JSON.stringify({ user_id: opts.userId }),
  });
  await falha(gate, 'vínculo da compra');
  const vinculadas = (await gate.json()) as any[];
  if (!Array.isArray(vinculadas) || vinculadas.length === 0) return null;

  return { downloadToken };
}

// ─── Helpers: Draw numbers ────────────────────────────────────────────────────
// Parado desde 10/10/2026 (Programa Cultural em habilitação legal). Mantido para
// quando houver autorização: o Nema será a moeda de entrada, sem refazer este código.
export async function distribuirNumeros(
  env: Env,
  opts: { userId: string; purchaseId: string; quantidade: number }
): Promise<void> {
  if (opts.quantidade <= 0) return;

  // Buscar draw ativo
  const drawResp = await fetch(
    `${env.SUPABASE_URL}/rest/v1/draws?status=eq.open&order=criado_em.desc&limit=1`,
    { headers: supabaseHeaders(env) }
  );
  const [draw] = (await drawResp.json()) as any[];
  if (!draw) return;

  // Criar draw_entry
  await fetch(`${env.SUPABASE_URL}/rest/v1/draw_entries`, {
    method: 'POST',
    headers: { ...supabaseHeaders(env), 'Content-Type': 'application/json', Prefer: 'resolution=ignore-duplicates' },
    body: JSON.stringify({
      draw_id: draw.id,
      user_id: opts.userId,
      purchase_id: opts.purchaseId,
      cotas_base: opts.quantidade,
      cotas_bonus: 0,
      qualificado: false,
    }),
  });

  // Buscar números já atribuídos
  const existResp = await fetch(
    `${env.SUPABASE_URL}/rest/v1/draw_numbers?draw_id=eq.${draw.id}&select=numero`,
    { headers: supabaseHeaders(env) }
  );
  const existentes = (await existResp.json()) as any[];
  const ocupados = new Set(existentes.map((n: any) => n.numero));

  const max = draw.max_numeros ?? 100000;
  if (ocupados.size >= max) {
    console.error(`[draw] All ${max} numbers allocated for draw ${draw.id}`);
    return;
  }
  const novos: number[] = [];
  let tentativas = 0;
  while (novos.length < opts.quantidade && tentativas < opts.quantidade * 100) {
    tentativas++;
    const buf = new Uint32Array(1);
    crypto.getRandomValues(buf);
    const n = (buf[0] % max) + 1;
    if (!ocupados.has(n)) {
      novos.push(n);
      ocupados.add(n);
    }
  }

  if (novos.length > 0) {
    const rows = novos.map(n => ({
      draw_id: draw.id,
      numero: n,
      user_id: opts.userId,
      origem: 'purchase',
      purchase_id: opts.purchaseId,
    }));
    await fetch(`${env.SUPABASE_URL}/rest/v1/draw_numbers`, {
      method: 'POST',
      headers: { ...supabaseHeaders(env), 'Content-Type': 'application/json', Prefer: 'return=minimal' },
      body: JSON.stringify(rows),
    });
  }
}

// ─── Email de compra ───────────────────────────────────────────────────────────
async function enviarEmailCompra(
  env: Env,
  opts: {
    email: string;
    nome: string;
    ebookTitulo: string;
    downloadToken: string;
    tipo?: string;
    productSlug: string;
    nema: number;
    valorNema: number;
    valor: number;
    finintel?: CodigoFinintel | null;
  }
): Promise<void> {
  // acesso_app (plano do Ático): não há arquivo; o botão leva à área do cliente.
  const acessoApp = opts.tipo === 'acesso_app';
  const downloadUrl = acessoApp ? `${SITE_URL}/area-cliente.html` : `${WORKER_URL}/api/download?token=${opts.downloadToken}`;
  const areaClienteUrl = `${SITE_URL}/area-cliente.html`;
  // Anexa o arquivo (normalmente PDF) direto no e-mail, além do link de 72h -- pedido
  // explícito do usuário. Se qualquer coisa falhar, o e-mail ainda sai sem anexo -- o
  // link de download continua sendo o caminho garantido, nunca bloqueia a entrega.
  let attachment: { filename: string; content: string } | null = null;
  if (!acessoApp) try {
    const prodResp = await fetch(`${env.SUPABASE_URL}/rest/v1/products?slug=eq.${opts.productSlug}&select=arquivo_url,epub_url`, { headers: supabaseHeaders(env) });
    const [produto] = (await prodResp.json()) as any[];
    const arquivo: string | undefined = produto?.arquivo_url || produto?.epub_url;
    if (arquivo) {
      const fileResp = await fetch(downloadUrl, { redirect: 'follow' });
      if (fileResp.ok) {
        const bytes = new Uint8Array(await fileResp.arrayBuffer());
        if (bytes.byteLength > 0 && bytes.byteLength < 15 * 1024 * 1024) {
          let binary = '';
          for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
          // URL do forge não serve de nome de arquivo: slug + formato.
          const forge = arquivoForge(arquivo, env);
          const filename = forge ? `${opts.productSlug}.${forge.formato}` : arquivo.split('/').pop() || arquivo;
          attachment = { filename, content: btoa(binary) };
        }
      }
    }
  } catch (err) {
    console.error('[email] falha ao preparar anexo, enviando só com o link:', err);
  }
  const valorFmt = 'R$ ' + opts.valor.toFixed(2).replace('.', ',');

  const html = `<!DOCTYPE html>
<html lang="pt-BR">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"></head>
<body style="margin:0;padding:0;background:#f0ebe0;font-family:'Helvetica Neue',Helvetica,Arial,sans-serif;color:#1a1a1a">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#f0ebe0;padding:40px 0">
<tr><td align="center">
<table width="600" cellpadding="0" cellspacing="0" style="max-width:600px;background:#fdfbf7;border:1px solid rgba(26,74,46,.12)">
  <tr><td style="height:4px;background:linear-gradient(90deg,#1a4a2e,#c8a84b)"></td></tr>
  <tr><td style="padding:32px 48px 24px;border-bottom:1px solid rgba(26,74,46,.08)">
    <p style="margin:0;font-size:11px;letter-spacing:4px;text-transform:uppercase;color:#1a4a2e">✦ Editora Três Trevo</p>
  </td></tr>
  <tr><td style="padding:36px 48px 0">
    <h1 style="margin:0 0 12px;font-size:28px;font-weight:300;color:#0f2d1a">
      Olá, <em style="font-style:italic;color:#1a4a2e">${escapeHtml(opts.nome.split(' ')[0])}</em> —
    </h1>
    <p style="margin:0 0 24px;font-size:15px;color:#555;line-height:1.7">
      Seu pagamento foi aprovado. <strong>${escapeHtml(opts.ebookTitulo)}</strong> ${acessoApp ? 'está liberado.' : 'está pronto para leitura.'}
    </p>
    <p style="margin:0 0 8px;font-size:13px;color:#888">
      Valor pago: <strong style="color:#1a4a2e">${valorFmt}</strong>
    </p>
  </td></tr>

  <!-- Download CTA -->
  <tr><td style="padding:28px 48px">
    <p style="margin:0 0 12px;font-size:12px;color:#888">${acessoApp ? 'Acesso permanente, sem prazo:' : 'Link válido por 72 horas:'}</p>
    <a href="${downloadUrl}"
       style="display:block;padding:18px;background:#1a4a2e;color:#f0ebe0;text-decoration:none;
              text-align:center;font-size:15px;font-weight:500">
      ${acessoApp ? `Abrir ${escapeHtml(opts.ebookTitulo)} →` : `Baixar ${escapeHtml(opts.ebookTitulo)} →`}
    </a>
    <p style="margin:12px 0 0;font-size:12px;color:#888;text-align:center">
      Prefere ler o EPUB no leitor do site?
      <a href="${areaClienteUrl}" style="color:#1a4a2e;font-weight:600;text-decoration:none">Acesse sua área do cliente →</a>
    </p>
  </td></tr>

  ${acessoApp ? '' : `<!-- Biblioteca TT -->
  <tr><td style="padding:0 48px 24px">
    <table width="100%" cellpadding="0" cellspacing="0"
           style="background:#f5f0e8;border:1px solid rgba(26,74,46,.1);border-left:3px solid #c8a84b">
    <tr><td style="padding:16px 20px">
      <p style="margin:0 0 4px;font-size:11px;letter-spacing:3px;text-transform:uppercase;color:#8a6f28">📚 Biblioteca Clássica TT</p>
      <p style="margin:0 0 10px;font-size:13px;color:#444;line-height:1.6">
        Sua compra inclui acesso ao acervo de clássicos — Dom Casmurro, Memórias Póstumas e mais,
        com leitor integrado e até 3 leituras simultâneas.
      </p>
      <a href="${SITE_URL}/minha-biblioteca.html"
         style="font-size:13px;color:#1a4a2e;font-weight:600;text-decoration:none">
        Acessar biblioteca → (use este e-mail para entrar)
      </a>
    </td></tr>
    </table>
  </td></tr>`}

  ${opts.finintel ? `<!-- FinIntel -->
  <tr><td style="padding:0 48px 28px">
    <table width="100%" cellpadding="0" cellspacing="0"
           style="background:#f0f7f2;border:1px solid rgba(26,74,46,.15);border-left:3px solid #1e5c3a">
    <tr><td style="padding:18px 20px">
      <p style="margin:0 0 8px;font-size:11px;letter-spacing:3px;text-transform:uppercase;color:#1a4a2e">✦ Seu acesso ao FinIntel</p>
      <p style="margin:0 0 12px;font-size:15px;color:#333;line-height:1.7">
        O livro vem com o FinIntel, o app que aplica o método nas suas contas. Uso sem prazo.
      </p>
      <p style="margin:0 0 14px;font-size:20px;font-family:Menlo,Consolas,monospace;color:#0f2d1a;letter-spacing:2px">
        ${escapeHtml(opts.finintel.codigo)}
      </p>
      <a href="${opts.finintel.link}"
         style="display:inline-block;padding:12px 18px;background:#1e5c3a;color:#f0ebe0;text-decoration:none;font-size:14px;font-weight:500">
        Ativar no FinIntel →
      </a>
      <p style="margin:12px 0 0;font-size:13px;color:#666;line-height:1.6">
        Já tem conta? Abra o app e digite o código em Conta → Código do e-book. O código vale uma vez.
      </p>
    </td></tr>
    </table>
  </td></tr>` : ''}

  <!-- Nema -->
  ${opts.nema > 0 ? `<tr><td style="padding:0 48px 28px">
    <table width="100%" cellpadding="0" cellspacing="0"
           style="background:#f0f7f2;border:1px solid rgba(26,74,46,.15)">
    <tr><td style="padding:16px 20px">
      <p style="margin:0 0 8px;font-size:11px;letter-spacing:3px;text-transform:uppercase;color:#1a4a2e">✦ Nema</p>
      <p style="margin:0;font-size:14px;color:#444;line-height:1.6">
        Esta compra rendeu <strong>N$ ${opts.nema.toFixed(2).replace('.', ',')}</strong>
        (R$ ${(opts.nema * opts.valorNema).toFixed(2).replace('.', ',')} para pagar parte de um próximo livro).
        O saldo fica disponível em 7 dias, na sua
        <a href="${areaClienteUrl}" style="color:#1a4a2e;font-weight:600;text-decoration:none">área do cliente</a>.
      </p>
    </td></tr>
    </table>
  </td></tr>` : ''}

  <!-- Rodapé -->
  <tr><td style="padding:20px 48px;border-top:1px solid rgba(26,74,46,.08)">
    <p style="margin:0;font-size:11px;color:#999;line-height:1.6">
      <a href="${SITE_URL}" style="color:#1a4a2e;text-decoration:none">3trevo.com.br</a> ·
      <a href="mailto:sac@3trevo.com.br" style="color:#1a4a2e;text-decoration:none">sac@3trevo.com.br</a> ·
      WhatsApp: <a href="https://wa.me/5554999467085" style="color:#1a4a2e;text-decoration:none">(54) 99946-7085</a><br>
      CNPJ 18.928.966/0001-59 · Montauri/RS · © ${new Date().getFullYear()} Editora Três Trevo
    </p>
  </td></tr>
</table>
</td></tr>
</table>
</body></html>`;

  await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: 'Editora Três Trevo <sac@3trevo.com.br>',
      to: opts.email,
      subject: `✦ Seu ebook "${opts.ebookTitulo}" chegou — Editora Três Trevo`,
      html,
      ...(attachment ? { attachments: [attachment] } : {}),
    }),
  });
}

// ─── Instrumentação de funil (recuperação de carrinho) ───────────────────────
// Upsert em `leads` (sem sobrescrever status/score de um lead já existente — só
// a coluna `email` vai no payload, igual ao padrão de leads.ts) + evento
// `checkout_start` em `lead_events`, consumido pelo cron de recuperação
// (worker/src/cron/cart-recovery.ts).
async function registrarInicioCheckout(env: Env, email: string, slug: string, nome = ''): Promise<void> {
  const normalizedEmail = email.trim().toLowerCase();
  const upsertResp = await sb(env, 'leads?on_conflict=email', {
    method: 'POST',
    headers: { Prefer: 'return=representation,resolution=merge-duplicates' } as any,
    body: JSON.stringify({ email: normalizedEmail }),
  });
  if (!upsertResp.ok) {
    console.error('[checkout] upsert de lead falhou:', upsertResp.status, await upsertResp.text());
    return;
  }
  const [lead] = (await upsertResp.json()) as any[];
  if (!lead) return;
  if (nome.length >= 2 && !lead.nome) {
    // Nome só preenche lead sem nome — nunca sobrescreve o que já existe.
    await sb(env, `leads?id=eq.${lead.id}&nome=is.null`, {
      method: 'PATCH',
      headers: { Prefer: 'return=minimal' } as any,
      body: JSON.stringify({ nome }),
    }).catch(() => {});
  }

  const eventResp = await sb(env, 'lead_events', {
    method: 'POST',
    headers: { Prefer: 'return=minimal' } as any,
    body: JSON.stringify({ lead_id: lead.id, event_type: 'checkout_start', props: { slug } }),
  });
  if (!eventResp.ok) {
    console.error('[checkout] insert de checkout_start falhou:', eventResp.status, await eventResp.text());
  }
}

// ─── Utilitários ─────────────────────────────────────────────────────────────
function supabaseHeaders(env: Env): Record<string, string> {
  return {
    apikey: env.SUPABASE_SERVICE_KEY,
    Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`,
  };
}

async function registrarAuditoria(env: Env, action: string, details: object): Promise<void> {
  await fetch(`${env.SUPABASE_URL}/rest/v1/audit_log`, {
    method: 'POST',
    headers: {
      ...supabaseHeaders(env),
      'Content-Type': 'application/json',
      Prefer: 'return=minimal',
    },
    body: JSON.stringify({ action_type: action, actor: 'worker', status: 'ok', details }),
  }).catch(() => {});
}
