/**
 * types.ts — Três Trevo Worker
 * Tipos globais do ambiente Cloudflare Workers
 *
 * Deploy: copiar para worker/src/types.ts
 */

export interface Env {
  // Supabase
  SUPABASE_URL: string;
  SUPABASE_SERVICE_KEY: string;

  // Email
  RESEND_API_KEY: string;

  // Segurança
  WEBHOOK_HMAC_SECRET: string;
  FORGE_WEBHOOK_SECRET?: string;
  FORGE_PUBLIC_URL?: string;
  FININTEL_LOJA_CHAVE?: string; // mesmo valor de EBOOK_LOJA_CHAVE no worker sfdtt (FinIntel)
  FORGE_DOWNLOAD_SECRET?: string; // mesmo valor do tr3vo-forge — assina links de epub/pdf/html
  FORGE_ADMIN_SECRET?: string; // credencial do admin no worker intake do tr3vo-forge (ponte do admin)
  FORGE_URL?: string;
  FORGE?: Fetcher; // service binding para o worker tr3vo-forge (ver wrangler.toml)

  // Esteira de produção (scripts Python no GitHub Actions do tr3vo-forge)
  GH_PRODUCAO_TOKEN?: string; // token fine-grained só do tr3vo-forge: Actions read/write + Contents read
  GH_PRODUCAO_REPO?: string;  // padrão: alkbhal/tr3vo-forge

  // IA
  ANTHROPIC_KEY: string;
  // Chamadas pagas de IA no site: só saem com "ligada" (ordem do dono, 23/12/2026). Padrão: desligadas.
  IA_SITE?: string;

  // Pagamentos — Mercado Pago
  MP_ACCESS_TOKEN?: string;  // APP_USR-... (wrangler secret put MP_ACCESS_TOKEN)

  // R2 (downloads de PDFs)
  R2_PUBLIC_BUCKET_ID?: string;

  // R2 privado — EPUBs da Biblioteca TT
  BIBLIOTECA_R2?: R2Bucket;

  // KV (rate limiting, cache)
  TT_KV?: KVNamespace;

  // Admin (gerado via wrangler secret)
  ADMIN_SECRET?: string;

  // WhatsApp Cloud API
  WHATSAPP_TOKEN?: string;
  WHATSAPP_PHONE_ID?: string;
  WHATSAPP_TO?: string;
}
