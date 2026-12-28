# Workers temporários — plano de segurança (22/12/2026)

Status: NADA publicado, apagado ou com chave trocada. Aguardando o sim do dono e acesso ao painel Cloudflare (login necessário em 22/12).

Busca nos repositórios alkbhal/3trevo e alkbhal/tr3vo-forge: nenhum dos três nomes aparece no código; só há referência a loja-3trevo.al-kbhal.workers.dev (worker da loja) e a workers.dev em docs. Ou seja, nada em produção nos repos chama temp-test-link, admin-upload-ebook-temp ou ai-proxy pelo nome. Confirmar rotas/variáveis/segredos (nomes) no painel antes de agir.

## temp-test-link
- O que faz: desconhecido sem painel (nome sugere teste de link). Quem usa: ninguém nos repos.
- Proposta: desativar a rota e remover o Worker, após confirmar no painel que não há rota em 3trevo.com.br nem tráfego.
- Precisa do dono: login Cloudflare + sim para apagar.

## admin-upload-ebook-temp
- O que faz: pelo nome, upload administrativo de e-book; risco alto se aceita POST sem login (pode gravar no bucket). Quem usa: ninguém nos repos (entrega atual é pelo workflow entregar-aprovado no tr3vo-forge).
- Proposta: se nada depende, desativar rota/remover. Se ainda for usado, porta de entrada: Cloudflare Access na rota ou token secreto obrigatório no cabeçalho (ex.: X-Admin-Token comparado a segredo), rejeitando sem token.
- Segredos a conferir (nomes): SUPABASE_SERVICE_KEY/SERVICE_ROLE, CLOUDFLARE_API_TOKEN. Se expôs, preparar rotação, sem executar.
- Precisa do dono: login Cloudflare, confirmar uso, sim para remover ou para criar Access/token.

## ai-proxy
- O que faz: pelo nome, proxy para API de IA; risco de abuso/custo se aberto. Quem usa: ninguém nos repos pelo nome (conferir chamadas fetch no site/painel).
- Proposta: token obrigatório no cabeçalho, só origem https://3trevo.com.br (CORS + checagem de Origin/Referer) e limite de pedidos por minuto por IP (rate limiting / Durable Object ou regra WAF).
- Segredos a conferir (nomes): chave da IA (ex.: OPENAI_API_KEY/ANTHROPIC_API_KEY/GEMINI_API_KEY), MERCADO_PAGO_ACCESS_TOKEN, SUPABASE_*. Se expôs, preparar rotação, sem executar.
- Precisa do dono: login Cloudflare, confirmar quem chama, sim para aplicar token/origem/limite e para trocar chaves.

## Detalhe menor — Livre
Rodapé da página do Livre: trocar o número cru do WhatsApp por link com texto “Falar no WhatsApp” (mesmo href wa.me). O número não está em obra/livre-das-dividas.html (rodapé é gerado por script compartilhado); localizar a fonte do rodapé antes de editar, para não afetar outras páginas sem querer.
