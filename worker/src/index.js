/* AI Chat 中繼伺服器
 *
 * 用途：iPhone 把網頁切到背景時會切斷連線。這個 Worker 代替手機呼叫 AI，
 * 把串流回覆存在 Durable Object 裡；手機回到畫面時用 offset 接續取回，所以不會中斷。
 *
 * 安全：
 * - API key 只存在 Worker secrets（GEMINI_API_KEY / OPENROUTER_API_KEY / DEEPSEEK_API_KEY）
 * - 每個請求都要帶 X-Relay-Token，必須等於 secret ACCESS_TOKEN，否則 401
 * - CORS 只允許 ALLOWED_ORIGINS 列出的網頁來源
 * - 只轉送到三家官方 API 的固定網址，不能被當成任意代理
 *
 * 路由：
 *   GET    /health                    哪些供應商已設定 key
 *   ANY    /proxy/{provider}/{path}   直接轉送（模型清單等短請求）
 *   POST   /jobs                      { provider, path, body } → { id }，在背景開始串流
 *   GET    /jobs/{id}?from=N          取回第 N 個字元之後的新內容（最多等 20 秒，長輪詢）
 *   DELETE /jobs/{id}                 停止
 *
 * 地區：Worker 預設在離使用者最近的 Cloudflare 機房執行。台灣的行動網路常被導到香港機房，
 * Gemini API 不支援香港，會回「User location is not supported for the API use」。
 * 所以所有對上游的呼叫都改由 Durable Object 發出，並用 locationHint 把它放在美國（預設 wnam）。
 * 想換地區可在 wrangler.toml 的 [vars] 設 UPSTREAM_LOCATION（wnam / enam / weur / eeur / apac / oc）。
 */

const UPSTREAM = {
  gemini: { base: 'https://generativelanguage.googleapis.com', key: 'GEMINI_API_KEY', header: (k) => ({ 'x-goog-api-key': k }) },
  openrouter: { base: 'https://openrouter.ai/api', key: 'OPENROUTER_API_KEY', header: (k) => ({ Authorization: 'Bearer ' + k, 'X-Title': 'AI Chat' }) },
  deepseek: { base: 'https://api.deepseek.com', key: 'DEEPSEEK_API_KEY', header: (k) => ({ Authorization: 'Bearer ' + k }) },
};
const PATH_OK = /^\/[\w\-./:]+$/; // 只接受單純的路徑（含 ?alt=sse 由 search 另外處理）
const MAX_BODY = 30 * 1024 * 1024;
const KEEP_RESULT_MS = 60 * 60 * 1000; // 完成後保留 1 小時
const CHUNK = 512 * 1024;
const HINTS = new Set(['wnam', 'enam', 'sam', 'weur', 'eeur', 'apac', 'oc', 'afr', 'me']);
const hint = (env) => (HINTS.has(env.UPSTREAM_LOCATION) ? env.UPSTREAM_LOCATION : 'wnam');

function cors(req, env) {
  const origin = req.headers.get('Origin') || '';
  const allowed = (env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
  const h = {
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Relay-Token',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
  if (allowed.includes(origin)) h['Access-Control-Allow-Origin'] = origin;
  return h;
}
const json = (obj, status, extra) => new Response(JSON.stringify(obj), { status: status || 200, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...extra } });

// 時間固定的字串比較，避免用回應時間猜 token
function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

function upstreamRequest(env, provider, path, search, method, body) {
  const up = UPSTREAM[provider];
  if (!up) throw new Error('未知的供應商');
  const key = env[up.key];
  if (!key) throw Object.assign(new Error(`Worker 沒有設定 ${up.key}`), { status: 400 });
  if (!PATH_OK.test(path) || path.includes('..')) throw Object.assign(new Error('路徑不合法'), { status: 400 });
  return new Request(up.base + path + (search || ''), {
    method, body, headers: { 'Content-Type': 'application/json', ...up.header(key) },
  });
}

export default {
  async fetch(req, env) {
    const ch = cors(req, env);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: ch });
    if (!env.ACCESS_TOKEN || !safeEqual(req.headers.get('X-Relay-Token') || '', env.ACCESS_TOKEN)) {
      return json({ error: { message: '中繼伺服器的存取 token 不正確' } }, 401, ch);
    }
    const url = new URL(req.url);
    try {
      if (url.pathname === '/health') {
        return json({ app: 'ai-chat-relay', gemini: !!env.GEMINI_API_KEY, openrouter: !!env.OPENROUTER_API_KEY, deepseek: !!env.DEEPSEEK_API_KEY }, 200, ch);
      }

      let m = url.pathname.match(/^\/proxy\/(gemini|openrouter|deepseek)(\/.*)$/);
      if (m) {
        const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : await req.arrayBuffer();
        // 經由固定在 hint 地區的 Durable Object 發出，避免從香港等 Gemini 不支援的地區呼叫
        const egress = env.JOBS.get(env.JOBS.idFromName('egress-' + hint(env)), { locationHint: hint(env) });
        const r = await egress.fetch('https://job/egress', {
          method: body === undefined ? 'GET' : 'POST',
          headers: { 'X-Provider': m[1], 'X-Path': m[2], 'X-Search': url.search, 'X-Method': req.method },
          body,
        });
        return new Response(r.body, { status: r.status, headers: { 'Content-Type': r.headers.get('Content-Type') || 'application/json', 'Cache-Control': 'no-store', ...ch } });
      }

      if (url.pathname === '/jobs' && req.method === 'POST') {
        const len = Number(req.headers.get('Content-Length') || 0);
        if (len > MAX_BODY) return json({ error: { message: '請求太大' } }, 413, ch);
        const job = await req.json();
        if (!UPSTREAM[job.provider] || typeof job.path !== 'string') return json({ error: { message: '缺少 provider 或 path' } }, 400, ch);
        const id = env.JOBS.newUniqueId();
        const r = await env.JOBS.get(id, { locationHint: hint(env) }).fetch('https://job/start', { method: 'POST', body: JSON.stringify(job) });
        if (!r.ok) return new Response(r.body, { status: r.status, headers: { 'Content-Type': 'application/json', ...ch } });
        return json({ id: id.toString() }, 200, ch);
      }

      m = url.pathname.match(/^\/jobs\/([0-9a-f]{64})$/);
      if (m) {
        const stub = env.JOBS.get(env.JOBS.idFromString(m[1]));
        if (req.method === 'GET') {
          const r = await stub.fetch(`https://job/poll?from=${Number(url.searchParams.get('from') || 0)}`);
          return new Response(r.body, { status: r.status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...ch } });
        }
        if (req.method === 'DELETE') { await stub.fetch('https://job/abort', { method: 'POST' }); return json({ ok: true }, 200, ch); }
      }
      return json({ error: { message: 'Not found' } }, 404, ch);
    } catch (e) {
      return json({ error: { message: e.message || String(e) } }, e.status || 500, ch);
    }
  },
};

// ───────────── 每個回覆一個 Durable Object ─────────────
export class Job {
  constructor(ctx, env) {
    this.ctx = ctx; this.env = env;
    this.text = null;      // 已收到的內容（記憶體）
    this.meta = null;      // { status, httpStatus, error, chunks }
    this.waiters = new Set();
    this.abort = null;
    this.running = false;  // 這個實例是否正在跑上游串流
  }

  async load() {
    if (this.meta) return;
    this.meta = (await this.ctx.storage.get('meta')) || null;
    if (this.meta) {
      const parts = await this.ctx.storage.get(Array.from({ length: this.meta.chunks }, (_, i) => 'c' + i));
      this.text = Array.from({ length: this.meta.chunks }, (_, i) => parts.get('c' + i) || '').join('');
    }
  }

  notify() { for (const w of this.waiters) w(); this.waiters.clear(); }

  async persist(final) {
    // 只寫入新的或最後一塊，避免單一值超過大小上限
    const chunks = Math.max(1, Math.ceil(this.text.length / CHUNK));
    const start = Math.max(0, (this.meta.chunks || 1) - 1);
    const puts = {};
    for (let i = start; i < chunks; i++) puts['c' + i] = this.text.slice(i * CHUNK, (i + 1) * CHUNK);
    this.meta.chunks = chunks;
    puts.meta = this.meta;
    await this.ctx.storage.put(puts);
    if (final) await this.ctx.storage.setAlarm(Date.now() + KEEP_RESULT_MS);
  }

  async run(job) {
    this.running = true;
    let lastSave = Date.now();
    try {
      const u = new URL('https://x' + job.path);
      const req = upstreamRequest(this.env, job.provider, u.pathname, u.search, 'POST', JSON.stringify(job.body));
      this.abort = new AbortController();
      const r = await fetch(req, { signal: this.abort.signal });
      if (!r.ok) {
        let msg = await r.text();
        try { const j = JSON.parse(msg); msg = (j.error && (j.error.message || JSON.stringify(j.error))) || msg; } catch {}
        Object.assign(this.meta, { status: 'error', httpStatus: r.status, error: msg });
        return;
      }
      const reader = r.body.getReader(); const dec = new TextDecoder();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        this.text += dec.decode(value, { stream: true });
        this.notify();
        if (Date.now() - lastSave > 2000) { lastSave = Date.now(); await this.persist(false); }
      }
      this.text += dec.decode();
      this.meta.status = 'done';
    } catch (e) {
      Object.assign(this.meta, { status: e.name === 'AbortError' ? 'aborted' : 'error', error: e.message || String(e) });
    } finally {
      this.running = false;
      await this.persist(true);
      this.notify();
    }
  }

  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === '/egress') {
      // 短請求的轉送：在這個 Durable Object 所在地區呼叫上游，回應直接串回去
      const h = req.headers;
      const method = h.get('X-Method') || 'GET';
      const body = method === 'GET' || method === 'HEAD' ? undefined : await req.arrayBuffer();
      return fetch(upstreamRequest(this.env, h.get('X-Provider'), h.get('X-Path'), h.get('X-Search') || '', method, body));
    }
    if (url.pathname === '/start') {
      const job = await req.json();
      this.text = ''; this.meta = { status: 'running', chunks: 1, started: Date.now() };
      await this.persist(false);
      this.ctx.waitUntil(this.run(job)); // 回應後仍持續執行，直到上游串流結束
      return json({ ok: true });
    }
    await this.load();
    if (!this.meta) return json({ error: { message: '找不到這個回覆（可能已過期）' } }, 404);

    if (url.pathname === '/abort') { this.abort && this.abort.abort(); return json({ ok: true }); }

    if (url.pathname === '/poll') {
      // 執行中卻沒有實例在跑（Durable Object 被重啟）：標成中斷，避免前端一直等
      if (this.meta.status === 'running' && !this.running) {
        Object.assign(this.meta, { status: 'error', error: '中繼伺服器在產生途中重新啟動，請重新產生。' });
        await this.persist(true);
      }
      const from = Math.max(0, Number(url.searchParams.get('from') || 0));
      if (this.text.length <= from && this.meta.status === 'running') {
        // 長輪詢：等新內容或 20 秒
        await new Promise((res) => { const t = setTimeout(res, 20000); this.waiters.add(() => { clearTimeout(t); res(); }); });
      }
      const { status, httpStatus, error } = this.meta;
      return json({ text: this.text.slice(from), next: this.text.length, status, httpStatus, error, done: status !== 'running' });
    }
    return json({ error: { message: 'Not found' } }, 404);
  }

  async alarm() { await this.ctx.storage.deleteAll(); }
}
