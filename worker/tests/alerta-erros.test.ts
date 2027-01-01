// worker/tests/alerta-erros.test.ts
// Alerta de erro simples (Agenda TT, TT104): respostas 5xx contadas por hora,
// chave de pagamento ausente vira erro, e o mesmo e-mail não se repete em 24 h.

import { describe, it, expect } from 'vitest';
import * as A from '../src/cron/alerta-erros';

function kvFalso(inicial: Record<string, string> = {}) {
  const dados: Record<string, string> = { ...inicial };
  return {
    dados,
    get: async (k: string) => dados[k] ?? null,
    put: async (k: string, v: string) => { dados[k] = v; },
    delete: async (k: string) => { delete dados[k]; },
  } as any;
}
const chaves = { MP_ACCESS_TOKEN: 'x', WEBHOOK_HMAC_SECRET: 'y', RESEND_API_KEY: 'z' };

describe('alerta de erro simples', () => {
  it('reconhece as rotas de venda', () => {
    expect(A.ehRotaDeVenda('/api/checkout/preferencia')).toBe(true);
    expect(A.ehRotaDeVenda('/api/webhook/pagamento')).toBe(true);
    expect(A.ehRotaDeVenda('/api/checkoutx')).toBe(false);
    expect(A.ehRotaDeVenda('/api/track')).toBe(false);
  });

  it('conta só respostas 5xx e separa as de venda', async () => {
    const kv = kvFalso();
    const env = { TT_KV: kv } as any;
    await A.registrarErroRota(env, '/api/checkout/preferencia', 503);
    await A.registrarErroRota(env, '/api/track', 500);
    await A.registrarErroRota(env, '/api/track', 404);
    const c = JSON.parse(kv.dados[A.KV_ERROS_ROTA]);
    expect(c.total).toBe(2);
    expect(c.venda).toBe(1);
  });

  it('registrar nunca lança, mesmo com o KV quebrado', async () => {
    const env = { TT_KV: { get: async () => { throw new Error('kv'); } } } as any;
    await expect(A.registrarErroRota(env, '/x', 500)).resolves.toBeUndefined();
  });

  it('chave de pagamento ausente vira erro; tudo configurado não gera nada', async () => {
    let erros: string[] = [], avisos: string[] = [];
    await A.conferirErrosEChaves({ ...chaves, TT_KV: kvFalso() } as any, erros, avisos);
    expect(erros).toEqual([]);
    expect(avisos).toEqual([]);
    erros = []; avisos = [];
    await A.conferirErrosEChaves({ WEBHOOK_HMAC_SECRET: 'y', RESEND_API_KEY: 'z', TT_KV: kvFalso() } as any, erros, avisos);
    expect(erros[0]).toContain('MP_ACCESS_TOKEN');
  });

  it('um erro em rota de venda é erro; 1 a 4 em outras é aviso; 5 é erro; a contagem zera', async () => {
    const kv = kvFalso({ [A.KV_ERROS_ROTA]: JSON.stringify({ total: 1, venda: 1, rotas: { '/api/checkout/preferencia': 1 } }) });
    let erros: string[] = [], avisos: string[] = [];
    await A.conferirErrosEChaves({ ...chaves, TT_KV: kv } as any, erros, avisos);
    expect(erros[0]).toContain('venda');
    expect(kv.dados[A.KV_ERROS_ROTA]).toBeUndefined();

    erros = []; avisos = [];
    await A.conferirErrosEChaves({ ...chaves, TT_KV: kvFalso({ [A.KV_ERROS_ROTA]: JSON.stringify({ total: 3, venda: 0, rotas: { '/a': 3 } }) }) } as any, erros, avisos);
    expect(erros).toEqual([]);
    expect(avisos.length).toBe(1);

    erros = []; avisos = [];
    await A.conferirErrosEChaves({ ...chaves, TT_KV: kvFalso({ [A.KV_ERROS_ROTA]: JSON.stringify({ total: 5, venda: 0, rotas: { '/a': 5 } }) }) } as any, erros, avisos);
    expect(erros.length).toBe(1);
  });

  it('o mesmo alerta não se repete em 24 h; lista nova ou 24 h passadas avisam de novo', async () => {
    const env = { TT_KV: kvFalso() } as any;
    const t = 1e12;
    expect(await A.alertaNovo(env, ['Rotas de venda responderam erro 2 vez(es)'], t)).toBe(true);
    expect(await A.alertaNovo(env, ['Rotas de venda responderam erro 7 vez(es)'], t + 3600e3)).toBe(false);
    expect(await A.alertaNovo(env, ['Outro erro'], t + 7200e3)).toBe(true);
    expect(await A.alertaNovo(env, ['Outro erro'], t + 7200e3 + A.JANELA_REPETICAO_MS)).toBe(true);
  });

  it('sem KV, avisa sempre', async () => {
    expect(await A.alertaNovo({} as any, ['x'])).toBe(true);
  });
});
