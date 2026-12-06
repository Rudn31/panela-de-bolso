'use strict';
/* Servidor do Panela de Bolso: comunidade de receitas + leitura de links.
   Variáveis: DATABASE_URL (Postgres), ANTHROPIC_API_KEY (opcional, melhora a importação). */
const http = require('http'), fs = require('fs'), path = require('path'), dns = require('dns').promises, net = require('net'), crypto = require('crypto');
const PORT = process.env.PORT || 3000;
const KEY = process.env.ANTHROPIC_API_KEY || '';
const MODEL = process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-5';
const UA = 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36';

/* ---------- armazenamento ---------- */
let pool = null, dbReady = !process.env.DATABASE_URL; const mem = [];
async function initDb() {
  if (!process.env.DATABASE_URL) { console.log('Sem DATABASE_URL: guardando na memória (some ao reiniciar).'); return; }
  const { Pool } = require('pg'); const url = process.env.DATABASE_URL;
  const np = new Pool({ connectionString: url, ssl: /\.render\.com/.test(url) ? { rejectUnauthorized: false } : false, max: 4 });
  await np.query('create table if not exists posts(id text primary key, author text not null, recipe jsonb not null, token_hash text not null, created timestamptz not null default now())');
  pool = np;
}
const sha = t => crypto.createHash('sha256').update(String(t)).digest('hex');
async function listPosts() {
  if (!pool) return mem.slice().reverse().slice(0, 200).map(p => ({ id: p.id, author: p.author, recipe: p.recipe, created: p.created }));
  const r = await pool.query('select id,author,recipe,created from posts order by created desc limit 200'); return r.rows;
}
async function addPost(p) { if (!pool) { mem.push(p); return; } await pool.query('insert into posts(id,author,recipe,token_hash) values($1,$2,$3,$4)', [p.id, p.author, p.recipe, p.token_hash]); }
async function getPost(id) { if (!pool) return mem.find(p => p.id === id); const r = await pool.query('select * from posts where id=$1', [id]); return r.rows[0]; }
async function delPost(id) { if (!pool) { const i = mem.findIndex(p => p.id === id); if (i > -1) mem.splice(i, 1); return; } await pool.query('delete from posts where id=$1', [id]); }

/* ---------- utilidades ---------- */
const hits = new Map();
function limited(key, max, ms) { const now = Date.now(), a = (hits.get(key) || []).filter(t => now - t < ms); if (a.length >= max) { hits.set(key, a); return true; } a.push(now); hits.set(key, a); return false; }
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET,POST,DELETE,OPTIONS', 'access-control-allow-headers': 'content-type,x-token' };
function send(res, code, obj) { res.writeHead(code, { ...CORS, 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(obj)); }
function readBody(req, max = 300000) {
  return new Promise((ok, bad) => { let n = 0; const c = []; req.on('data', d => { n += d.length; if (n > max) { bad(new Error('Conteúdo grande demais')); req.destroy(); } else c.push(d); });
    req.on('end', () => { try { ok(JSON.parse(Buffer.concat(c).toString('utf8') || '{}')); } catch (e) { bad(new Error('JSON inválido')); } }); req.on('error', bad); });
}
const str = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').slice(0, n);
const int0 = v => Math.max(0, Math.min(100000, parseInt(v, 10) || 0));
function cleanRecipe(x) {
  if (!x || typeof x !== 'object' || !str(x.title, 120).trim() || !Array.isArray(x.ingredients) || !Array.isArray(x.steps)) return null;
  const ing = x.ingredients.slice(0, 80).map(i => ({ q: typeof i.q === 'number' && isFinite(i.q) ? i.q : null, u: str(i.u, 30), n: str(i.n, 120).trim() })).filter(i => i.n);
  const st = x.steps.slice(0, 80).map(s => ({ t: str(s.t, 1000).trim(), min: int0(s.min) })).filter(s => s.t);
  if (!ing.length || !st.length) return null;
  const v = str(x.video, 300).trim();
  return { title: str(x.title, 120).trim(), desc: str(x.desc, 600), category: str(x.category, 40), servings: Math.max(1, int0(x.servings) || 1), unit: str(x.unit, 30) || 'porções',
    prepMin: int0(x.prepMin), cookMin: int0(x.cookMin), video: /^https:\/\//i.test(v) ? v : '', ingredients: ing, steps: st };
}

/* ---------- ler receita de texto ---------- */
const FRAC = { '½': .5, '¼': .25, '¾': .75, '⅓': .33, '⅔': .67, '⅛': .125 };
function qty(s) {
  s = String(s).trim().replace(',', '.'); if (!s) return null;
  for (const k in FRAC) if (s.includes(k)) { const w = parseFloat(s.replace(k, '')) || 0; return w + FRAC[k]; }
  let m = s.match(/^(\d+)\s+(\d+)\/(\d+)$/); if (m) return +m[1] + +m[2] / +m[3];
  m = s.match(/^(\d+)\/(\d+)$/); if (m) return +m[1] / +m[2];
  const n = parseFloat(s); return isNaN(n) ? null : n;
}
const UNIT = /^(colher(?:es)?\s+de\s+(?:sopa|chá|cha|café|cafe|sobremesa)|colher(?:es)?\s*\((?:sopa|chá|cha|café)\)|xícaras?|xicaras?|xic\.?|copos?|latas?|caixas?|caixinhas?|pacotes?|sachês?|saches?|dentes?|pitadas?|fatias?|unidades?|un\.?|kg|gramas?|g|mg|ml|litros?|l|fio|ramos?|maços?|punhados?)(?=\s|\.|$)\.?\s*(?:de\s+)?(.*)$/i;
function parseIngredient(line) {
  line = line.replace(/\s+/g, ' ').trim();
  const m = line.match(/^((?:\d+\s+)?\d+\/\d+|\d+(?:[.,]\d+)?\s*[½¼¾⅓⅔⅛]?|[½¼¾⅓⅔⅛])\s*(?:a\s*\d+\s*)?(.*)$/i);
  if (!m) return { q: null, u: '', n: line };
  const q = qty(m[1]); let rest = m[2].trim(), u = '';
  const um = rest.match(UNIT);
  if (um) {
    u = um[1].toLowerCase().replace(/\.$/, '');
    u = u.replace(/^colher(?:es)?\s+de\s+(\S+)/, (_, t) => (q > 1 ? 'colheres' : 'colher') + ' (' + t.replace('cha', 'chá').replace('cafe', 'café') + ')').replace(/^colher(?:es)?\s*\((\S+)\)/, (_, t) => (q > 1 ? 'colheres' : 'colher') + ' (' + t + ')');
    if (/^xic/.test(u)) u = q > 1 ? 'xícaras' : 'xícara'; if (/^gramas?$/.test(u)) u = 'g'; if (/^litros?$/.test(u)) u = 'l'; if (/^un/.test(u)) u = 'unidade';
    rest = um[2].trim();
  } else rest = rest.replace(/^de\s+/i, '');
  return { q, u, n: rest || line };
}
function minutes(text) {
  const m = String(text).match(/(\d+)\s*(?:a\s*\d+\s*)?(horas?|h\b|minutos?|min\b)/i); if (!m) return 0;
  return /^h/i.test(m[2]) ? +m[1] * 60 : +m[1];
}
const isoMin = s => { const m = String(s || '').match(/^P(?:\d+D)?T?(?:(\d+)H)?(?:(\d+)M)?/i); return m ? (+(m[1] || 0)) * 60 + (+(m[2] || 0)) : 0; };
const strip1 = l => l.replace(/^[^\p{L}\p{N}]+/u, '').trim();
function heuristic(text, titleHint) {
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const ING = /^ingredientes?\b/i, PREP = /^(modo de preparo|modo de fazer|preparo|como fazer|instru[cç][õo]es|passo a passo|prepara[cç][ãa]o)\b/i, OTHER = /^(dicas?|observa[cç][õo]es?|obs\b|valor nutricional|curta|siga|inscreva|compartilhe|receitas relacionadas)/i;
  let state = '', ing = [], prep = [], servings = 0;
  for (const raw of lines) {
    const s = strip1(raw);
    const rend = s.match(/^(?:rende|rendimento|serve)[:\s]+(\d+)/i) || s.match(/^(\d+)\s*por[cç][õo]es/i);
    if (rend && s.length < 40) { servings = +rend[1]; continue; }
    if (s.length < 40 && ING.test(s)) { state = 'ing'; continue; }
    if (s.length < 40 && PREP.test(s)) { state = 'prep'; continue; }
    if (s.length < 40 && OTHER.test(s)) { state = 'other'; continue; }
    if (state === 'ing') ing.push(s); else if (state === 'prep') prep.push(s);
  }
  if (!ing.length || !prep.length) return null;
  ing = ing.filter(l => l.length < 140 && !/^(para|massa|recheio|cobertura|calda)\b.*:$/i.test(l)).map(l => parseIngredient(l.replace(/^[-•*·]\s*/, '')));
  prep = prep.map(l => l.replace(/^(\d+[.)\-]|passo\s*\d+[:.\-]?)\s*/i, '').trim()).filter(Boolean);
  if (prep.length === 1 && prep[0].length > 200) prep = prep[0].split(/(?<=[.!?])\s+(?=[A-ZÀ-Ú])/);
  const steps = prep.map(t => ({ t, min: minutes(t) }));
  let title = (titleHint || strip1(lines[0] || 'Receita')).slice(0, 120);
  if (title === title.toUpperCase() && /[A-ZÀ-Ú]/.test(title)) title = title.charAt(0) + title.slice(1).toLowerCase();
  return { title, desc: '', category: '', servings: servings || 4, unit: 'porções', prepMin: 0, cookMin: steps.reduce((a, s) => a + s.min, 0), ingredients: ing, steps };
}
function fromJsonLd(n) {
  const arr = v => (v == null ? [] : Array.isArray(v) ? v : [v]);
  const ing = arr(n.recipeIngredient).map(s => parseIngredient(str(s, 200).replace(/<[^>]+>/g, '')));
  const steps = [];
  (function walk(v) { arr(v).forEach(s => { if (typeof s === 'string') steps.push(s); else if (s && s.itemListElement) walk(s.itemListElement); else if (s && (s.text || s.name)) steps.push(s.text || s.name); }); })(n.recipeInstructions);
  const yieldN = parseInt(arr(n.recipeYield).join(' ').match(/\d+/)) || 4;
  const cleanT = s => str(s, 1000).replace(/<[^>]+>/g, ' ').replace(/&nbsp;|&amp;/g, ' ').replace(/\s+/g, ' ').trim();
  return { title: str(n.name, 120), desc: cleanT(n.description).slice(0, 300), category: str(arr(n.recipeCategory)[0], 40), servings: yieldN, unit: 'porções', prepMin: isoMin(n.prepTime), cookMin: isoMin(n.cookTime) || (isoMin(n.totalTime) - isoMin(n.prepTime) > 0 ? isoMin(n.totalTime) - isoMin(n.prepTime) : 0),
    ingredients: ing, steps: steps.map(t => ({ t: cleanT(t), min: minutes(t) })).filter(s => s.t) };
}

/* ---------- baixar página com segurança ---------- */
function isPrivate(ip) {
  if (net.isIPv6(ip)) { const l = ip.toLowerCase(); if (l === '::1' || l === '::' || l.startsWith('fc') || l.startsWith('fd') || l.startsWith('fe8') || l.startsWith('fe9') || l.startsWith('fea') || l.startsWith('feb')) return true; const m = l.match(/::ffff:(\d+\.\d+\.\d+\.\d+)$/); return m ? isPrivate(m[1]) : false; }
  const p = ip.split('.').map(Number);
  return p[0] === 10 || p[0] === 127 || p[0] === 0 || (p[0] === 169 && p[1] === 254) || (p[0] === 172 && p[1] >= 16 && p[1] <= 31) || (p[0] === 192 && p[1] === 168) || (p[0] === 100 && p[1] >= 64 && p[1] <= 127) || p[0] >= 224;
}
async function assertPublic(host) {
  if (net.isIP(host)) { if (isPrivate(host)) throw new Error('Endereço não permitido'); return; }
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) throw new Error('Endereço não permitido');
  const all = await dns.lookup(host, { all: true }); if (!all.length || all.some(a => isPrivate(a.address))) throw new Error('Endereço não permitido');
}
async function fetchSafe(u, depth = 0) {
  const url = new URL(u); if (!/^https?:$/.test(url.protocol)) throw new Error('Link inválido');
  await assertPublic(url.hostname.replace(/^\[|\]$/g, ''));
  const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 9000);
  try {
    const r = await fetch(url, { redirect: 'manual', signal: ctl.signal, headers: { 'user-agent': UA, 'accept-language': 'pt-BR,pt;q=0.9,en;q=0.5', accept: 'text/html,application/xhtml+xml' } });
    if ([301, 302, 303, 307, 308].includes(r.status)) { if (depth >= 4) throw new Error('Muitos redirecionamentos'); const loc = r.headers.get('location'); if (!loc) throw new Error('Redirecionamento inválido'); return fetchSafe(new URL(loc, url).href, depth + 1); }
    if (!r.ok) throw new Error('O site respondeu com erro ' + r.status);
    const reader = r.body.getReader(); const chunks = []; let n = 0;
    while (true) { const { done, value } = await reader.read(); if (done) break; n += value.length; chunks.push(value); if (n > 2500000) { ctl.abort(); break; } }
    return Buffer.concat(chunks).toString('utf8');
  } finally { clearTimeout(t); }
}
const unent = s => s.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ');
function meta(html, name) { const re = new RegExp('<meta[^>]+(?:property|name)=["\']' + name + '["\'][^>]*content=["\']([^"\']*)["\']', 'i'); const m = html.match(re) || html.match(new RegExp('<meta[^>]+content=["\']([^"\']*)["\'][^>]*(?:property|name)=["\']' + name + '["\']', 'i')); return m ? unent(m[1]) : ''; }
async function readPage(u) {
  const html = await fetchSafe(u);
  let recipe = null;
  for (const m of html.matchAll(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    try { const j = JSON.parse(m[1]); const nodes = [].concat(j, j['@graph'] || []); const n = nodes.find(x => x && [].concat(x['@type'] || []).includes('Recipe')); if (n) { recipe = fromJsonLd(n); break; } } catch (e) { /* ignora */ }
  }
  let title = (meta(html, 'og:title') || (html.match(/<title[^>]*>([^<]*)<\/title>/i) || [])[1] || '').trim().replace(/\s*[-|–]\s*(YouTube|Instagram|TikTok).*$/i, '');
  let desc = meta(html, 'og:description') || meta(html, 'description');
  const yt = html.match(/"shortDescription":"((?:\\.|[^"\\])*)"/); if (yt) { try { desc = JSON.parse('"' + yt[1] + '"'); } catch (e) { /* ignora */ } }
  if (!recipe && !desc) { desc = unent(html.replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, '\n')).replace(/\n\s*\n+/g, '\n').slice(0, 15000); }
  return { recipe, title: unent(title), text: desc };
}

/* ---------- importar ---------- */
async function askClaude(text, titleHint) {
  const prompt = 'Você converte conteúdo de vídeos de culinária em uma receita estruturada, em português do Brasil.\n' + (titleHint ? 'Título provável: ' + titleHint + '\n' : '') +
    'Texto (legenda, descrição ou transcrição):\n"""\n' + text.slice(0, 12000) + '\n"""\n\nRegras: use só o que o texto diz. Se faltar quantidade ou tempo, estime de forma razoável e diga isso no campo "aviso". Cada passo tem uma ação clara e "min" com os minutos de espera ou cozimento (0 se não houver). "q" numérico (null se a gosto). Se não for uma receita, devolva {"erro":"motivo"}.\n' +
    'Responda SOMENTE com JSON: {"title":"","desc":"uma frase","category":"","servings":4,"unit":"porções","prepMin":0,"cookMin":0,"ingredients":[{"q":1,"u":"xícara","n":"farinha de trigo"}],"steps":[{"t":"","min":0}],"aviso":""}';
  const r = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': KEY, 'anthropic-version': '2023-06-01' }, body: JSON.stringify({ model: MODEL, max_tokens: 2500, messages: [{ role: 'user', content: prompt }] }), signal: AbortSignal.timeout(40000) });
  if (!r.ok) throw new Error('IA ' + r.status);
  const j = await r.json(); const t = (j.content && j.content[0] && j.content[0].text) || ''; const a = t.indexOf('{'), b = t.lastIndexOf('}'); const o = JSON.parse(t.slice(a, b + 1));
  if (o.erro) { const e = new Error(o.erro); e.notRecipe = true; throw e; } return o;
}
async function doImport(body) {
  const url = str(body.url, 500).trim(), text = str(body.text, 20000);
  let page = null, pageErr = '';
  if (url) { try { page = await readPage(url); } catch (e) { pageErr = e.message; } }
  let r = null, aviso = '';
  if (page && page.recipe && page.recipe.ingredients.length && page.recipe.steps.length) r = page.recipe;
  else {
    const combined = [text, page && page.text].filter(Boolean).join('\n\n').trim();
    if (!combined) throw Object.assign(new Error(url ? 'Não consegui ler esse link' + (pageErr ? ' (' + pageErr + ')' : '') + '. Cole aqui a descrição ou legenda do vídeo.' : 'Cole o texto da receita ou um link.'), { code: 422 });
    const hint = (page && page.title) || '';
    if (KEY) { try { r = await askClaude(combined, hint); aviso = str(r.aviso, 300); } catch (e) { if (e.notRecipe) throw Object.assign(new Error('O conteúdo não parece uma receita: ' + e.message), { code: 422 }); r = null; } }
    if (!r) { r = heuristic(combined, hint); if (r) aviso = 'Montada automaticamente a partir do texto. Confira quantidades e tempos.'; }
    if (!r) throw Object.assign(new Error('Não encontrei "Ingredientes" e "Modo de preparo" no texto. Cole a descrição completa da receita, com esses títulos.'), { code: 422 });
  }
  if (!r.title && page) r.title = page.title;
  if (!r.title) r.title = 'Receita importada';
  if (!aviso && page && page.recipe) aviso = 'Importada do site. Confira antes de salvar.';
  const out = cleanRecipe({ ...r, video: url });
  if (!out) throw Object.assign(new Error('A receita ficou incompleta. Cole o texto completo.'), { code: 422 });
  return { recipe: out, aviso };
}

/* ---------- rotas ---------- */
const WEB = path.join(__dirname, 'web', 'index.html');
const server = http.createServer(async (req, res) => {
  const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '?';
  const u = new URL(req.url, 'http://x');
  try {
    if (req.method === 'OPTIONS') { res.writeHead(204, CORS); return res.end(); }
    if (u.pathname === '/api/health') return send(res, 200, { ok: true, db: !!pool, ia: !!KEY });
    if (!dbReady && u.pathname.startsWith('/api/posts')) return send(res, 503, { error: 'O banco de dados está iniciando. Tente de novo em alguns segundos.' });
    if (u.pathname === '/api/posts' && req.method === 'GET') { const rows = await listPosts(); return send(res, 200, { posts: rows.map(p => ({ id: p.id, author: p.author, created: p.created, recipe: p.recipe })) }); }
    if (u.pathname === '/api/posts' && req.method === 'POST') {
      if (limited('post:' + ip, 10, 3600000)) return send(res, 429, { error: 'Muitas publicações seguidas. Tente de novo mais tarde.' });
      const b = await readBody(req); const author = str(b.author, 40).trim(), token = str(b.token, 80), recipe = cleanRecipe(b.recipe);
      if (!author) return send(res, 400, { error: 'Informe seu nome.' }); if (token.length < 16) return send(res, 400, { error: 'Token inválido.' }); if (!recipe) return send(res, 400, { error: 'Receita incompleta.' });
      const id = crypto.randomBytes(8).toString('hex'); await addPost({ id, author, recipe, token_hash: sha(token), created: new Date().toISOString() });
      return send(res, 201, { id });
    }
    const del = u.pathname.match(/^\/api\/posts\/([a-f0-9]{16})$/);
    if (del && req.method === 'DELETE') {
      const p = await getPost(del[1]); if (!p) return send(res, 404, { error: 'Não encontrada.' });
      if (sha(req.headers['x-token'] || '') !== p.token_hash) return send(res, 403, { error: 'Só quem publicou pode remover.' });
      await delPost(del[1]); return send(res, 200, { ok: true });
    }
    if (u.pathname === '/api/import' && req.method === 'POST') {
      if (limited('imp:' + ip, 30, 3600000)) return send(res, 429, { error: 'Muitas importações seguidas. Tente de novo mais tarde.' });
      const b = await readBody(req); try { return send(res, 200, await doImport(b)); } catch (e) { return send(res, e.code === 422 ? 422 : 500, { error: e.message }); }
    }
    if (req.method === 'GET' && (u.pathname === '/' || u.pathname === '/index.html')) { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' }); return res.end(fs.readFileSync(WEB)); }
    send(res, 404, { error: 'Não encontrado.' });
  } catch (e) { console.error(e); send(res, 500, { error: e.message || 'Erro interno' }); }
});
server.listen(PORT, () => console.log('Servidor na porta ' + PORT));
(async function conectar(n) {
  try { await initDb(); dbReady = true; console.log('Banco pronto.'); }
  catch (e) { console.error('Banco indisponível (' + e.message + '), tentando de novo...'); pool = null; if (n < 60) setTimeout(() => conectar(n + 1), 5000); }
})(0);
module.exports = { heuristic, parseIngredient, fromJsonLd, cleanRecipe };
