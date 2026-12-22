// Leitor interativo do "Livre das Dívidas": leitura + cenas + calculadoras + missões.
// Pontos de leitura (PL) medem o progresso; não são dinheiro, desconto nem Nema.
import { CENAS } from './leitura-cenas.js';
import { FERRAMENTAS, montarFerramenta } from './leitura-ferramentas.js';

const API = 'https://tres-trevo-api.al-kbhal.workers.dev';
const SLUG = 'livre-das-dividas', KEY = 'tt_ldd_v1', NOITE = 'tt_ldd_noite';
const $ = (s) => document.querySelector(s);
const esc = (t) => String(t ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const ler = (k) => { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } };
const gravar = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* modo privado */ } };
const hoje = () => new Date().toISOString().slice(0, 10);

let S = Object.assign({ cap: 'prefacio', pl: 0, lidos: {}, missoes: {}, cenas: {}, ferramentas: {}, dias: [], conquistas: {} }, ler(KEY) || {});
const salvar = () => gravar(KEY, S);
let LIVRO = { indice: [], capitulos: {} }, ACESSO = 'amostra';
const AUDIO_BASE = '/assets/audio/' + SLUG + '/';
let AUDIO = {}; // capítulo → faixa narrada (só os que têm áudio publicado)
let AUDIOBOOK = null; // livro inteiro em M4B, só para quem comprou (link assinado por 1 hora)
// Só link assinado do depósito do Supabase vira botão de download.
const linkDoDeposito = (u) => { try { const p = new URL(u); return p.protocol === 'https:' && p.hostname.endsWith('.supabase.co') && p.pathname.startsWith('/storage/v1/object/sign/media/audiobooks/'); } catch { return false; } };

// ─── Markdown seguro (escapa antes de formatar) ──────────────────────────────
const inline = (t) => esc(t).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
export function md(src) {
  const out = []; const blocos = String(src).split(/\n{2,}/);
  for (const b of blocos) {
    const t = b.trim(); if (!t) continue;
    let m;
    if ((m = t.match(/^(#{3,4}) (.+)$/))) { out.push(`<h${m[1].length - 1} data-sec="${esc(m[2])}">${inline(m[2])}</h${m[1].length - 1}>`); continue; }
    if (t.startsWith('|')) {
      const ls = t.split('\n').filter((l) => !/^\|\s*:?-/.test(l) && !/^\|(\s*\|)+\s*$/.test(l));
      const rows = ls.map((l) => l.replace(/^\||\|$/g, '').split('|').map((c) => c.trim()));
      out.push('<div class="tw"><table>' + rows.map((r, i) => '<tr>' + r.map((c) => (i ? '<td>' : '<th>') + inline(c) + (i ? '</td>' : '</th>')).join('') + '</tr>').join('') + '</table></div>');
      continue;
    }
    if (t.startsWith('>')) { out.push(`<blockquote>${inline(t.replace(/^>\s?/gm, ''))}</blockquote>`); continue; }
    if (/^\s*- /.test(t)) { out.push('<ul>' + t.split('\n').map((l) => `<li>${inline(l.replace(/^\s*- /, ''))}</li>`).join('') + '</ul>'); continue; }
    if (/^\d+\.\s/.test(t)) { out.push('<ol>' + t.split('\n').map((l) => `<li>${inline(l.replace(/^\s*\d+\.\s+/, ''))}</li>`).join('') + '</ol>'); continue; }
    out.push(`<p>${inline(t).replace(/\n/g, '<br>')}</p>`);
  }
  return out.join('');
}

// ─── Gamificação ─────────────────────────────────────────────────────────────
const CONQUISTAS = [
  { id: 'primeiro', nome: 'Primeiro passo', desc: 'Leu o primeiro capítulo.', ok: () => S.lidos.cap1 },
  { id: 'espelho', nome: 'Olhou no espelho', desc: 'Fez o autoteste do capítulo 1.', ok: () => S.ferramentas.autoteste },
  { id: 'cena', nome: 'Decidiu com calma', desc: 'Terminou uma cena interativa.', ok: () => Object.values(S.cenas).some((c) => c.fim) },
  { id: 'monstro', nome: 'Encarou o monstro', desc: 'Montou o mapa das dívidas.', ok: () => S.ferramentas.mapa },
  { id: 'negociador', nome: 'Negociador preparado', desc: 'Calculou a parcela que cabe.', ok: () => S.ferramentas.cabe },
  { id: 'direitos', nome: 'Conhece os seus direitos', desc: 'Leu o capítulo 7.', ok: () => S.lidos.cap7 },
  { id: 'acao', nome: 'Da página para a vida', desc: 'Cumpriu 3 missões "Para fazer agora".', ok: () => Object.values(S.missoes).filter(Boolean).length >= 3 },
  { id: 'constancia', nome: 'Constância', desc: 'Leu em 3 dias seguidos.', ok: () => sequencia() >= 3 },
  { id: 'livre', nome: 'Livre', desc: 'Leu o livro inteiro.', ok: () => ['cap1', 'cap2', 'cap3', 'cap4', 'cap5', 'cap6', 'cap7', 'cap8', 'cap9'].every((c) => S.lidos[c]) },
];
function sequencia() {
  const d = [...new Set(S.dias)].sort().reverse(); let n = 0, ref = new Date(hoje());
  for (const x of d) { if (x === ref.toISOString().slice(0, 10)) { n++; ref.setDate(ref.getDate() - 1); } else break; }
  return n;
}
function ganhar(pl, motivo, ev) {
  S.pl = Math.max(0, S.pl + pl); salvar(); hud(true);
  if (pl && ev) { const f = document.createElement('span'); f.className = 'float ' + (pl > 0 ? 'up' : 'down'); f.textContent = (pl > 0 ? '+' : '−') + Math.abs(pl) + ' PL'; f.style.left = ev.x + 'px'; f.style.top = ev.y + 'px'; document.body.appendChild(f); setTimeout(() => f.remove(), 800); }
  for (const c of CONQUISTAS) if (!S.conquistas[c.id] && c.ok()) { S.conquistas[c.id] = hoje(); salvar(); aviso('Conquista: ' + c.nome); }
  if (motivo) aviso(motivo);
}
function hud(pulso) { const h = $('#hud'); h.textContent = S.pl + ' PL'; if (pulso) { h.classList.remove('pulse'); void h.offsetWidth; h.classList.add('pulse'); } }
function aviso(t) { const el = $('#aviso'); el.textContent = t; el.classList.add('on'); clearTimeout(aviso.t); aviso.t = setTimeout(() => el.classList.remove('on'), 2600); }
function progresso() {
  const caps = LIVRO.indice.filter((i) => /^cap\d/.test(i.id)); const lidos = caps.filter((i) => S.lidos[i.id]).length;
  const p = caps.length ? Math.round((lidos / caps.length) * 100) : 0;
  $('#fill').style.width = p + '%'; $('#pct').textContent = lidos + ' de ' + caps.length + ' capítulos · ' + sequencia() + ' dia(s) seguidos';
}

// ─── Cena interativa ─────────────────────────────────────────────────────────
function cena(capId, alvo) {
  const def = CENAS[capId]; if (!def) return;
  const est = S.cenas[capId] || (S.cenas[capId] = { node: def.inicio, caminho: [], pontos: 0, fim: false });
  const no = def.nodes[est.node] || def.nodes[def.inicio];
  alvo.innerHTML = `<p class="eyebrow">Cena ${String(est.caminho.length + 1).padStart(2, '0')} · ${esc(def.titulo)}</p><h3>${esc(no.title)}</h3>${md(no.content_markdown)}` +
    (no.is_terminal
      ? `<p class="fimcena">Você somou <b>${est.pontos} PL</b> nesta cena.</p><button class="ghost" data-rec>Viver a cena de novo</button>`
      : `<div class="choices">${no.choices.map((c, i) => `<button class="choice" data-i="${i}"><span class="key">${'ABC'[i]}.</span>${esc(c.label)}<span class="meta"><span class="delta ${c.pontos > 0 ? 'up' : c.pontos < 0 ? 'down' : 'flat'}">${c.pontos > 0 ? '+' : c.pontos < 0 ? '−' : ''}${Math.abs(c.pontos)} PL</span>${c.hint ? `<span>${esc(c.hint)}</span>` : ''}</span></button>`).join('')}</div>`);
  alvo.querySelectorAll('.choice').forEach((b) => b.onclick = (e) => {
    alvo.querySelectorAll('.choice').forEach((x) => (x.disabled = true));
    const c = no.choices[+b.dataset.i]; const ja = est.caminho.includes(c.id);
    est.caminho.push(c.id); est.node = c.target_node_id;
    if (!ja && !est.repetida) { est.pontos += c.pontos; ganhar(c.pontos, '', { x: e.clientX || 40, y: e.clientY || 120 }); }
    if (est.node === 'fim' || def.nodes[est.node].is_terminal) { est.fim = true; if (!est.repetida) ganhar(10, 'Cena concluída'); }
    salvar(); setTimeout(() => cena(capId, alvo), 450);
  });
  const rec = alvo.querySelector('[data-rec]');
  if (rec) rec.onclick = () => { S.cenas[capId] = { node: def.inicio, caminho: [], pontos: 0, fim: false, repetida: true }; salvar(); cena(capId, alvo); };
}

// ─── Capítulo ────────────────────────────────────────────────────────────────
function abrir(id, rolar = true) {
  const item = LIVRO.indice.find((i) => i.id === id) || LIVRO.indice[0];
  if (!item) return;
  S.cap = item.id; if (!S.dias.includes(hoje())) S.dias = S.dias.concat(hoje()).slice(-60); salvar();
  $('#titCap').textContent = item.titulo.replace(/ — .*/, '');
  const cap = LIVRO.capitulos[item.id];
  const pos = LIVRO.indice.indexOf(item), ant = LIVRO.indice[pos - 1], prox = LIVRO.indice[pos + 1];
  const nav = `<nav class="capnav">${ant ? `<button class="ghost" data-ir="${ant.id}">← ${esc(ant.titulo.replace(/ — .*/, ''))}</button>` : '<span></span>'}${prox ? `<button class="primary" data-ir="${prox.id}">${esc(prox.titulo.replace(/ — .*/, ''))} →</button>` : ''}</nav>`;
  if (!cap) { $('#app').innerHTML = `<article class="scene"><p class="eyebrow">${esc(item.titulo)}</p>${paywall()}</article>${nav}`; ligarNav(); return; }
  $('#app').innerHTML = `<article class="scene"><p class="eyebrow">${S.lidos[item.id] ? 'Lido ✓' : 'Leitura'}</p><h1>${esc(cap.titulo)}</h1>${cap.subtitulo ? `<p class="sub">${esc(cap.subtitulo)}</p>` : ''}<div class="prose">${md(cap.md)}</div><div id="fimcap"></div></article>${nav}`;
  const prose = $('.prose');
  ouvir(item.id, prose);
  // calculadoras depois das seções indicadas
  FERRAMENTAS.filter((f) => f.cap === item.id).forEach((f) => {
    const h = [...prose.querySelectorAll('[data-sec]')].find((x) => x.dataset.sec === f.depois);
    if (!h) return;
    let fimSec = h.nextElementSibling; while (fimSec && fimSec.nextElementSibling && !/^H[23]$/.test(fimSec.nextElementSibling.tagName)) fimSec = fimSec.nextElementSibling;
    (fimSec || h).after(montarFerramenta(f, (fid) => { if (!S.ferramentas[fid]) { S.ferramentas[fid] = hoje(); ganhar(15, 'Calculadora usada: +15 PL'); } }));
  });
  // cena antes de "Para fazer agora"
  const missaoH = [...prose.querySelectorAll('[data-sec]')].find((x) => x.dataset.sec === 'Para fazer agora');
  if (CENAS[item.id]) {
    const box = document.createElement('section'); box.className = 'cena';
    box.innerHTML = `<p class="ferr-t">Cena interativa · ${esc(CENAS[item.id].titulo)}</p><button class="primary" data-viver>${S.cenas[item.id] ? 'Continuar a cena' : 'Viver a cena'}</button>`;
    (missaoH || prose.lastElementChild).before(box);
    box.querySelector('[data-viver]').onclick = () => cena(item.id, box);
  }
  if (missaoH && missaoH.nextElementSibling) {
    const ok = document.createElement('label'); ok.className = 'missao';
    ok.innerHTML = `<input type="checkbox"${S.missoes[item.id] ? ' checked' : ''}> Fiz esta missão <span class="delta up">+20 PL</span>`;
    missaoH.nextElementSibling.after(ok);
    ok.querySelector('input').onchange = (e) => { S.missoes[item.id] = e.target.checked; ganhar(e.target.checked ? 20 : -20, e.target.checked ? 'Missão cumprida' : ''); };
  }
  // capítulo lido ao chegar ao fim
  new IntersectionObserver((ents, obs) => { if (ents[0].isIntersecting) { obs.disconnect(); if (!S.lidos[item.id]) { S.lidos[item.id] = hoje(); ganhar(10, 'Capítulo lido: +10 PL'); progresso(); } } }).observe($('#fimcap'));
  if (ACESSO === 'amostra' && prox && !LIVRO.capitulos[prox.id]) captura($('#fimcap'));
  ligarNav(); progresso();
  if (rolar) window.scrollTo(0, 0);
}
// ─── Captura do Livre: só no fim do trecho grátis, nunca condiciona a leitura ─
const utm = () => {
  const ler = (u) => { try { return new URL(u).searchParams; } catch { return new URLSearchParams(); } };
  const aqui = ler(location.href);
  const p = aqui.has('utm_source') ? aqui : ler(document.referrer.startsWith(location.origin) ? document.referrer : '');
  return Object.fromEntries(['source', 'medium', 'campaign', 'content', 'term'].filter((k) => p.get('utm_' + k)).map((k) => [k, p.get('utm_' + k)]));
};
async function captura(ancora) {
  const rota = API + '/api/leads/livre';
  if (!(await fetch(rota).then((r) => r.ok).catch(() => false)) || !ancora.isConnected) return; // sem a rota no ar, não promete
  const box = document.createElement('section'); box.className = 'panel captura';
  box.innerHTML = `<h2>Quer continuar daqui?</h2><p>Deixe seu e-mail e a gente guarda o caminho de volta para o começo grátis — e te avisa do próximo passo para sair da dívida na ordem certa. São 4 e-mails em 9 dias, sem spam.</p>
    <form novalidate><label class="tl"><span>Seu e-mail</span><span class="tm"><input type="email" name="email" autocomplete="email" placeholder="seu@email.com" required></span></label>
    <label class="tc"><input type="checkbox" name="ok"> <span>Concordo em receber os e-mails da Editora Três Trevo sobre o <em>Livre das Dívidas</em>. Posso descadastrar a qualquer momento pelo link no rodapé.</span></label>
    <button class="primary" disabled>Quero receber</button> <p class="note" role="alert"></p><p class="note"><a href="/privacidade.html">Como cuidamos dos seus dados</a></p></form>`;
  ancora.after(box);
  const form = box.querySelector('form'), botao = box.querySelector('button'), erro = box.querySelector('[role=alert]');
  form.ok.onchange = () => { botao.disabled = !form.ok.checked; };
  form.onsubmit = async (e) => {
    e.preventDefault(); erro.textContent = '';
    if (!form.ok.checked) return;
    if (!form.email.value.trim() || !form.email.checkValidity()) { erro.textContent = 'Confira o e-mail digitado.'; form.email.focus(); return; }
    botao.disabled = true;
    const r = await fetch(rota, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: form.email.value, consentimento: true, utm: utm() }) }).catch(() => null);
    if (r && r.ok) { box.innerHTML = '<p role="status"><strong>Pronto.</strong> O primeiro e-mail já está a caminho — confira também a caixa de spam na primeira vez.</p>'; return; }
    erro.textContent = r && r.status === 429 ? 'Muitas tentativas. Tente de novo em uma hora.' : 'Não deu certo agora. Tente de novo em instantes.';
    botao.disabled = false;
  };
}
// ─── Áudio do capítulo (narração publicada em /assets/audio) ─────────────────
function ouvir(id, prose) {
  const faixa = AUDIO[id]; if (!faixa) return;
  const box = document.createElement('section'); box.className = 'ouvir';
  box.innerHTML = `<p class="ferr-t">Ouvir este capítulo · ${Math.max(1, Math.round(faixa.segundos / 60))} min</p><audio controls preload="none" src="${esc(faixa.url || AUDIO_BASE + faixa.arquivo)}"></audio><p class="note">Narração por voz sintética.</p>`;
  prose.before(box);
  const a = box.querySelector('audio'); const pos = (S.audio || {})[id] || 0; let ult = 0;
  a.addEventListener('loadedmetadata', () => { if (pos > 5 && pos < a.duration - 5) a.currentTime = pos; });
  a.addEventListener('timeupdate', () => { if (Math.abs(a.currentTime - ult) < 5) return; ult = a.currentTime; S.audio = Object.assign({}, S.audio, { [id]: Math.floor(ult) }); salvar(); });
  a.addEventListener('ended', () => { S.audio = Object.assign({}, S.audio, { [id]: 0 }); salvar(); });
}
function ligarNav() { document.querySelectorAll('[data-ir]').forEach((b) => (b.onclick = () => abrir(b.dataset.ir))); }
function paywall() {
  if (ACESSO === 'sem_compra') return `<div class="panel"><h2>Este capítulo é da edição completa</h2><p>Você já leu a amostra. A edição completa traz os capítulos 3 a 9, as calculadoras, as cenas e o apêndice com todas as contas.</p><p><a class="primary" href="/checkout.html?slug=${SLUG}">Ler a edição completa</a></p></div>`;
  if (ACESSO === 'erro') return `<div class="panel"><h2>Não consegui abrir agora</h2><p>A conexão falhou. Tente de novo em instantes.</p><button class="primary" onclick="location.reload()">Tentar de novo</button></div>`;
  return `<div class="panel"><h2>Continue a leitura</h2><p>Os capítulos 3 a 9 são da edição completa. Já comprou? Entre com o seu e-mail e volte aqui: a leitura continua de onde parou.</p><p style="display:flex;gap:10px;flex-wrap:wrap"><a class="primary" href="/checkout.html?slug=${SLUG}">Ler a edição completa</a><a class="ghost" href="/area-cliente.html?volta=${encodeURIComponent('/leitura/livre-das-dividas.html')}">Já comprei · entrar</a></p></div>`;
}

// ─── Menu: sumário, conquistas, ajustes ──────────────────────────────────────
function menu() {
  $('#sheetBody').innerHTML = `<h2>Sumário</h2><ul class="sum">${LIVRO.indice.map((i) => `<li><button data-ir="${i.id}" class="${i.id === S.cap ? 'atual' : ''}">${S.lidos[i.id] ? '✓ ' : ''}${esc(i.titulo)}${LIVRO.capitulos[i.id] ? '' : ' 🔒'}</button></li>`).join('')}</ul>
    <h2>Conquistas · ${Object.keys(S.conquistas).length} de ${CONQUISTAS.length}</h2><ul class="conq">${CONQUISTAS.map((c) => `<li class="${S.conquistas[c.id] ? 'ok' : ''}"><b>${esc(c.nome)}</b><span>${esc(c.desc)}</span></li>`).join('')}</ul>
    <p class="note">Pontos de leitura (PL) medem o seu progresso neste aparelho. Não são dinheiro, desconto nem Nema.</p>
    ${AUDIOBOOK ? `<h2>Audiobook</h2><p><a class="primary" href="${esc(AUDIOBOOK.url)}" download rel="noopener">Baixar o audiobook (M4B)</a></p>
    <p class="note">Livro inteiro em um arquivo, com capítulos${AUDIOBOOK.minutos ? ` · ${Math.round(AUDIOBOOK.minutos)} min` : ''}${AUDIOBOOK.bytes ? ` · ${Math.round(AUDIOBOOK.bytes / 1048576)} MB` : ''}. Abre em apps de audiobook e no VLC. Narração por voz sintética. O link vale por 1 hora: se expirar, abra este menu de novo.</p>` : ''}
    <p><a class="primary" href="/atico/app.html">Abrir o Ático com os meus números</a></p>
    <button class="ghost" id="zerar">Recomeçar do zero</button>`;
  $('#sheet').hidden = false;
  document.querySelectorAll('#sheetBody [data-ir]').forEach((b) => (b.onclick = () => { $('#sheet').hidden = true; abrir(b.dataset.ir); }));
  $('#zerar').onclick = () => { if (confirm('Apagar pontos, conquistas e respostas deste aparelho?')) { localStorage.removeItem(KEY); location.reload(); } };
}

// ─── Carga: amostra pública + edição completa para quem comprou ──────────────
async function carregar() {
  const a = await fetch('/leitura/livre-das-dividas/amostra.json?v=0').then((r) => r.json());
  LIVRO.indice = a.indice; a.capitulos.forEach((c) => (LIVRO.capitulos[c.id] = c));
  // sem áudio publicado (ou falha de rede), o livro abre igual, só sem o tocador
  const au = await fetch(AUDIO_BASE + 'manifest-audio.json').then((r) => (r.ok ? r.json() : null)).catch(() => null);
  if (au && Array.isArray(au.faixas)) au.faixas.forEach((f) => (AUDIO[f.id] = f));
  abrir(S.cap, false);
  for (let i = 0; i < 20 && !window.sb; i++) await new Promise((r) => setTimeout(r, 150));
  try {
    const { data: { session } } = window.sb ? await window.sb.auth.getSession() : { data: {} };
    if (!session) return;
    const r = await fetch(`${API}/api/leitura/${SLUG}`, { headers: { Authorization: 'Bearer ' + session.access_token } });
    if (r.status === 403) { ACESSO = 'sem_compra'; abrir(S.cap, false); return; }
    const d = await r.json();
    if (!d.ok) { ACESSO = 'erro'; return; }
    d.capitulos.forEach((c) => (LIVRO.capitulos[c.id] = c)); ACESSO = 'completa';
    $('#edicao').textContent = 'Edição completa';
    // Áudio dos capítulos pagos: links assinados por 1 hora, só para quem comprou.
    // Falha aqui não tira o texto: o livro segue sem o tocador desses capítulos.
    try {
      const ra = await fetch(`${API}/api/leitura/${SLUG}/audio`, { headers: { Authorization: 'Bearer ' + session.access_token } });
      const da = ra.ok ? await ra.json() : null;
      if (da && Array.isArray(da.faixas)) da.faixas.forEach((f) => (AUDIO[f.id] = Object.assign({ segundos: f.segundos }, f)));
      if (da && da.audiobook && linkDoDeposito(da.audiobook.url)) AUDIOBOOK = da.audiobook;
    } catch { /* sem áudio agora */ }
    abrir(S.cap, false);
  } catch { ACESSO = 'erro'; }
}

function noite(on) { document.body.classList.toggle('night', !!on); $('#nightBtn').textContent = on ? '☀️' : '🌙'; gravar(NOITE, !!on); }
$('#nightBtn').onclick = () => noite(!document.body.classList.contains('night'));
$('#menuBtn').onclick = menu;
$('#sheet').onclick = (e) => { if (e.target.id === 'sheet' || e.target.dataset.fecha !== undefined) $('#sheet').hidden = true; };
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') $('#sheet').hidden = true; });
noite(ler(NOITE)); hud(false);
carregar().catch(() => { $('#app').innerHTML = '<p>Não consegui abrir o livro agora. Tente de novo em instantes.</p>'; });
