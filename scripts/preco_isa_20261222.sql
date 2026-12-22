-- Isa, Isma e Tintim: preco confirmado pelo dono em 22/12/2026 = R$ 19,90.
-- Valor anterior exibido: R$ 9,90 (registro do valor anterior neste comentario).
-- Idempotente: so corrige se ainda estiver 9.90. Conferido ao vivo em 22/12/2026:
-- pagina da obra, catalogo e checkout ja exibem R$ 19,90.
update catalogo set preco = 19.90 where slug = 'isa-isma-tintim' and preco = 9.90;
select slug, preco from catalogo where slug = 'isa-isma-tintim';
