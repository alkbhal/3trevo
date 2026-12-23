import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { handleAiStudio } from '../src/routes/admin-ai-studio';

vi.mock('../src/routes/admin-catalog', () => ({ verificarToken: async () => true }));
afterEach(() => vi.unstubAllGlobals());

describe('IA paga do site', () => {
  it('Studio do admin não chama a IA enquanto IA_SITE não for "ligada"', async () => {
    const f = vi.fn();
    vi.stubGlobal('fetch', f);
    const r = await handleAiStudio(
      new Request('https://x/api/admin/ai-studio', { method: 'POST', body: JSON.stringify({ instrucao: 'oi' }) }),
      { ANTHROPIC_KEY: 'k' } as never,
    );
    expect(r.status).toBe(403);
    expect(f).not.toHaveBeenCalled();
  });

  it('fica desligada na configuração publicada', () => {
    expect(readFileSync('wrangler.toml', 'utf8')).toMatch(/^IA_SITE = "desligada"/m);
  });
});
