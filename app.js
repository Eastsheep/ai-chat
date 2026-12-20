/* AI Chat：多供應商聊天前端（Gemini / OpenRouter / DeepSeek）
 * - 純前端，無建置步驟。key 只存在瀏覽器，或由本機 server.js 代管。
 * - 對話存在瀏覽器 IndexedDB，不會上傳到任何地方（除了你選的模型供應商）。
 */
'use strict';

// ───────────────────────── 基本工具 ─────────────────────────
const $ = (s) => document.querySelector(s);
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
};

// ───────────────────────── 供應商設定 ─────────────────────────
const PROVIDERS = {
  gemini: {
    label: 'Google Gemini',
    direct: 'https://generativelanguage.googleapis.com',
    proxy: '/proxy/gemini',
    auth: (k) => ({ 'x-goog-api-key': k }),
    // 2026-11：2.5 系列只開放給以前用過的帳號，新帳號會回 404；預設改用 3.x
    defaultModel: 'gemini-3.8-flash',
    imageModel: 'gemini-3.1-flash-image',
    // 依序挑第一個 API 清單裡有、且沒被標記不可用的模型當預設
    preferred: [/^gemini-\d+(\.\d+)?-flash$/, /^gemini-flash-latest$/, /^gemini-\d+(\.\d+)?-flash(-preview)?$/, /^gemini-\d+(\.\d+)?-pro(-preview)?$/],
    fallbackModels: ['gemini-3.8-flash', 'gemini-4-argon', 'gemini-3.1-pro-preview', 'gemini-3.5-flash-lite', 'gemini-3.1-flash-image', 'gemini-3-pro-image'],
  },
  openrouter: {
    label: 'OpenRouter',
    direct: 'https://openrouter.ai/api',
    proxy: '/proxy/openrouter',
    auth: (k) => ({ Authorization: 'Bearer ' + k }),
    defaultModel: 'google/gemini-2.5-flash',
    imageModel: 'google/gemini-2.5-flash-image',
    fallbackModels: ['google/gemini-2.5-flash', 'anthropic/claude-sonnet-4.5', 'openai/gpt-5', 'deepseek/deepseek-chat', 'google/gemini-2.5-flash-image'],
  },
  deepseek: {
    label: 'DeepSeek',
    direct: 'https://api.deepseek.com',
    proxy: '/proxy/deepseek',
    auth: (k) => ({ Authorization: 'Bearer ' + k }),
    defaultModel: 'deepseek-chat',
    imageModel: null,
    fallbackModels: ['deepseek-chat', 'deepseek-reasoner'],
  },
};

// 本機 proxy 狀態：server.js 存在時，/proxy/health 會回報哪些 key 已在 .env 設好
let proxyOn = { gemini: false, openrouter: false, deepseek: false };
// Cloudflare 中繼：/health 回報哪些 key 已設成 Worker secret。開著時由 Worker 代呼叫，切到背景也不會中斷
let relayOn = { gemini: false, openrouter: false, deepseek: false };
const relayUrl = () => (store.get('relayUrl', '') || '').replace(/\/+$/, '');
const relayToken = () => Keys.get('relay');
const viaRelay = (p) => !proxyOn[p] && relayOn[p];

// ───────────────────────── key 儲存 ─────────────────────────
const Keys = {
  get(p) {
    try { return sessionStorage.getItem('key_' + p) || localStorage.getItem('key_' + p) || ''; } catch { return ''; }
  },
  setAll(map, remember) {
    for (const [p, v] of Object.entries(map)) {
      try {
        sessionStorage.removeItem('key_' + p); localStorage.removeItem('key_' + p);
        if (v) (remember ? localStorage : sessionStorage).setItem('key_' + p, v);
      } catch {}
    }
    store.set('rememberKeys', !!remember);
  },
  clear() { for (const p of [...Object.keys(PROVIDERS), 'relay']) { try { sessionStorage.removeItem('key_' + p); localStorage.removeItem('key_' + p); } catch {} } },
};
const hasAccess = (p) => proxyOn[p] || relayOn[p] || !!Keys.get(p);
const apiBase = (p) => (proxyOn[p] ? PROVIDERS[p].proxy : viaRelay(p) ? `${relayUrl()}/proxy/${p}` : PROVIDERS[p].direct);
const apiHeaders = (p) => (proxyOn[p] ? {} : viaRelay(p) ? { 'X-Relay-Token': relayToken() } : PROVIDERS[p].auth(Keys.get(p)));

// ───────────────────────── 中繼：背景工作 ─────────────────────────
// 走中繼時，請 Worker 在背景開一個 job 呼叫 AI，前端用長輪詢把內容接回來。
// 回傳一個假的 Response，所以後面解析 SSE 的程式完全不用改。
// relayCtx 由 runAssistant 設定：resume = 要接續的 job id；onJob = job 建立時通知（存起來以便 App 被系統關掉後接續）
let relayCtx = null;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitVisible = () => (document.hidden ? new Promise((r) => { const f = () => { if (!document.hidden) { document.removeEventListener('visibilitychange', f); r(); } }; document.addEventListener('visibilitychange', f); }) : Promise.resolve());

async function streamFetch(p, path, body, signal) {
  if (!viaRelay(p)) {
    return fetch(apiBase(p) + path, { method: 'POST', signal, headers: { 'Content-Type': 'application/json', ...apiHeaders(p) }, body });
  }
  const base = relayUrl(), headers = { 'Content-Type': 'application/json', 'X-Relay-Token': relayToken() };
  let id = relayCtx && relayCtx.resume;
  if (!id) {
    const r = await fetch(base + '/jobs', { method: 'POST', signal, headers, body: `{"provider":${JSON.stringify(p)},"path":${JSON.stringify(path)},"body":${body}}` });
    if (!r.ok) return r; // 交給 ensureOk 顯示錯誤
    id = (await r.json()).id;
    relayCtx && relayCtx.onJob && relayCtx.onJob(id);
  }
  const stop = () => { fetch(`${base}/jobs/${id}`, { method: 'DELETE', headers, keepalive: true }).catch(() => {}); };
  signal && signal.addEventListener('abort', stop, { once: true });

  let from = 0;
  const poll = async () => {
    for (let fails = 0; ;) {
      if (signal && signal.aborted) throw new DOMException('Aborted', 'AbortError');
      try {
        const r = await fetch(`${base}/jobs/${id}?from=${from}`, { headers, signal, cache: 'no-store' });
        if (r.status === 404) throw new Error('中繼伺服器上找不到這則回覆（超過 1 小時會自動刪除），請按 ↻ 重新產生。');
        if (r.status >= 500 && ++fails < 6) { await sleep(1000 * fails); continue; }
        if (!r.ok) { await ensureOk(r); }
        const j = await r.json(); from = j.next; return j;
      } catch (e) {
        if (e.name === 'AbortError' || !(e instanceof TypeError)) throw e;
        // 連線被切斷（通常是切到背景）：Worker 那邊還在跑，等回到畫面再接著取
        if (!document.hidden && ++fails >= 6) throw e;
        await waitVisible(); await sleep(Math.min(500 * fails, 3000));
      }
    }
  };

  // 第一次輪詢：上游若直接回錯誤（401、404 模型不存在等），轉成一般的錯誤回應
  const first = await poll();
  if (first.status === 'error' && first.httpStatus && !first.text) {
    return new Response(JSON.stringify({ error: { message: first.error } }), { status: first.httpStatus, headers: { 'Content-Type': 'application/json' } });
  }
  const enc = new TextEncoder();
  let pending = first;
  const stream = new ReadableStream({
    async pull(ctrl) {
      for (;;) {
        const j = pending || await poll(); pending = null;
        if (j.text) ctrl.enqueue(enc.encode(j.text));
        if (j.done) {
          signal && signal.removeEventListener('abort', stop);
          if (j.status === 'error') ctrl.error(new Error(j.httpStatus ? `HTTP ${j.httpStatus}：${j.error}` : `中繼伺服器：${j.error}`));
          else if (j.status === 'aborted') ctrl.error(new DOMException('Aborted', 'AbortError'));
          else ctrl.close();
          return;
        }
        if (j.text) return;
      }
    },
    cancel() { stop(); },
  });
  return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

// ───────────────────────── IndexedDB（對話）─────────────────────────
const DB = (() => {
  let dbp, mem = new Map(), useMem = false;
  function open() {
    return (dbp ||= new Promise((res, rej) => {
      const r = indexedDB.open('ai-chat', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('convs', { keyPath: 'id' });
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    }));
  }
  async function tx(mode, fn) {
    const db = await open();
    return new Promise((res, rej) => {
      const t = db.transaction('convs', mode); const req = fn(t.objectStore('convs'));
      t.oncomplete = () => res(req && req.result); t.onerror = () => rej(t.error);
    });
  }
  async function safe(fnDb, fnMem) {
    if (!useMem) { try { return await fnDb(); } catch (e) { console.warn('IndexedDB 無法使用，改存記憶體', e); useMem = true; } }
    return fnMem();
  }
  return {
    all: () => safe(() => tx('readonly', (s) => s.getAll()), () => [...mem.values()]),
    put: (c) => safe(() => tx('readwrite', (s) => s.put(c)), () => mem.set(c.id, c)),
    del: (id) => safe(() => tx('readwrite', (s) => s.delete(id)), () => mem.delete(id)),
    clear: () => safe(() => tx('readwrite', (s) => s.clear()), () => mem.clear()),
  };
})();

// ───────────────────────── 狀態 ─────────────────────────
const settings = Object.assign({
  provider: 'gemini',
  models: {},
  webSearch: false,
  systemPrompt: '請用繁體中文（台灣用語）回答，技術名詞保留英文。結論先行。',
  temperature: '',
}, store.get('settings', {}));
const saveSettings = () => store.set('settings', settings);

// ───────────────────────── 不可用模型 ─────────────────────────
// 供應商回「這個模型已不開放」時記下來，選單裡標示，預設模型也會避開
const Unavail = {
  all() { return store.get('unavailableModels', {}); },
  has(p, id) { return !!this.all()[p + ':' + id]; },
  add(p, id) { const a = this.all(); a[p + ':' + id] = Date.now(); store.set('unavailableModels', a); },
};
const isLegacy = (p, id) => p === 'gemini' && (/^gemini-(1\.|2\.)/.test(id) || id.startsWith('imagen'));
function versionOf(id) { const m = id.match(/gemini-(\d+(?:\.\d+)?)/); return m ? parseFloat(m[1]) : 0; }
function byVersionDesc(a, b) { return versionOf(b) - versionOf(a) || a.localeCompare(b); }

// 一次性搬移：舊版預設存的是 gemini-2.5-*，新帳號用不了
if ((settings.schema || 1) < 2) {
  for (const k of ['gemini']) if (settings.models[k] && isLegacy(k, settings.models[k])) delete settings.models[k];
  try { if (isLegacy('gemini', store.get('lastChat_gemini', ''))) localStorage.removeItem('lastChat_gemini'); } catch {}
  store.set('recentModels', store.get('recentModels', []).filter((r) => !isLegacy(r.p, r.id)));
  try { localStorage.removeItem('models_gemini'); } catch {}
  settings.schema = 2; store.set('settings', settings);
}
// 一次性搬移：舊的 OpenRouter 模型清單沒有記錄 endpoints，也沒有 12 月以後的新模型（例如 Muse Image 2）
if ((settings.schema || 1) < 3) {
  try { localStorage.removeItem('models_openrouter'); } catch {}
  const u = store.get('unavailableModels', {});
  for (const k of Object.keys(u)) if (k.startsWith('openrouter:')) delete u[k]; // 之前打錯 API 被誤判成停用的
  store.set('unavailableModels', u);
  settings.schema = 3; store.set('settings', settings);
}

// 這家目前該用的預設模型：清單裡第一個符合偏好、且沒被擋的
function bestDefault(p) {
  const P = PROVIDERS[p], ids = store.get('models_' + p, null) || P.fallbackModels;
  const ok = (id) => !Unavail.has(p, id) && !isLegacy(p, id) && !caps(p, id).imageOut;
  if (ids.includes(P.defaultModel) && ok(P.defaultModel)) return P.defaultModel;
  for (const re of P.preferred || []) { const hit = ids.find((id) => re.test(id) && ok(id)); if (hit) return hit; }
  return ids.find(ok) || P.defaultModel;
}

let convs = [];           // 所有對話
let current = null;       // 目前對話
let pending = [];         // 待送出的附件
let controller = null;    // AbortController
let modelMeta = store.get('modelMeta', { gemini: {}, openrouter: {}, deepseek: {} }); // id → caps

// ───────────────────────── 模型能力 ─────────────────────────
function caps(p, m) {
  const id = (m || '').toLowerCase();
  if (p === 'gemini') {
    const imagen = id.startsWith('imagen');
    return { vision: !imagen, pdf: !imagen, search: !imagen, imageOut: imagen || id.includes('image') || id.includes('nano-banana'), imagen };
  }
  if (p === 'deepseek') return { vision: false, pdf: false, search: false, imageOut: false };
  const meta = modelMeta.openrouter[m];
  if (!meta) return { vision: true, pdf: true, search: true, imageOut: id.includes('image') && !id.includes('vision') };
  return { vision: meta.in.includes('image'), pdf: true, search: true, imageOut: meta.out.includes('image') };
}

// ───────────────────────── 模型清單 ─────────────────────────
async function fetchModels(p) {
  if (!hasAccess(p)) return PROVIDERS[p].fallbackModels;
  try {
    let ids = [];
    if (p === 'gemini') {
      const r = await fetch(apiBase(p) + '/v1beta/models?pageSize=1000', { headers: apiHeaders(p) });
      if (!r.ok) throw new Error(r.status);
      const j = await r.json();
      ids = (j.models || [])
        .filter((x) => (x.supportedGenerationMethods || []).some((g) => g === 'generateContent' || g === 'predict'))
        .map((x) => x.name.replace(/^models\//, ''))
        .filter((x) => !/embedding|aqa|tts|native-audio|live|robotics|computer-use|transcribe|translate|lyria|deep-research|antigravity|omni|veo|gemma/.test(x))
        .sort(byVersionDesc);
    } else if (p === 'openrouter') {
      // 預設只回傳「會輸出文字」的模型；Seedream、FLUX、GPT Image 等純生圖模型要加 output_modalities=all 才會出現
      const r = await fetch(apiBase(p) + '/v1/models?output_modalities=all', { headers: apiHeaders(p) });
      if (!r.ok) throw new Error(r.status);
      const j = await r.json();
      const meta = {};
      for (const x of j.data || []) {
        const a = x.architecture || {};
        const outM = a.output_modalities || ['text'];
        if (!outM.includes('text') && !outM.includes('image')) continue; // 影片／語音模型這裡顯示不了
        meta[x.id] = { in: a.input_modalities || ['text'], out: a.output_modalities || ['text'], name: x.name };
        if (Array.isArray(x.endpoints)) meta[x.id].ep = x.endpoints; // 例如 Muse Image 2 只有 /api/v1/images
      }
      modelMeta.openrouter = meta; store.set('modelMeta', modelMeta);
      ids = Object.keys(meta).sort();
    } else {
      const r = await fetch(apiBase(p) + '/models', { headers: apiHeaders(p) });
      if (!r.ok) throw new Error(r.status);
      ids = ((await r.json()).data || []).map((x) => x.id);
    }
    if (ids.length) { store.set('models_' + p, ids); return ids; }
  } catch (e) { console.warn('抓模型清單失敗', p, e); }
  return store.get('models_' + p, PROVIDERS[p].fallbackModels);
}

// ───────────────────────── 附件處理 ─────────────────────────
const TEXT_EXT = /\.(txt|md|markdown|csv|tsv|json|xml|html?|js|mjs|ts|tsx|jsx|py|java|c|h|cpp|hpp|cs|go|rs|rb|php|sh|sql|ya?ml|toml|ini|log|css|scss|tex)$/i;
const MAX_INLINE = 18 * 1024 * 1024;

function loadScript(src) {
  return new Promise((res, rej) => {
    if (document.querySelector(`script[src="${src}"]`)) return res();
    const s = document.createElement('script'); s.src = src; s.onload = res; s.onerror = () => rej(new Error('載入失敗 ' + src));
    document.head.appendChild(s);
  });
}
const readAs = (file, how) => new Promise((res, rej) => {
  const r = new FileReader(); r.onload = () => res(r.result); r.onerror = () => rej(r.error); r[how](file);
});
const b64FromDataURL = (u) => u.slice(u.indexOf(',') + 1);
function b64ToBytes(b64) { const bin = atob(b64); const a = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) a[i] = bin.charCodeAt(i); return a; }

async function pdfToText(b64) {
  await loadScript('vendor/pdf.min.js');
  window.pdfjsLib.GlobalWorkerOptions.workerSrc = 'vendor/pdf.worker.min.js';
  const pdf = await window.pdfjsLib.getDocument({ data: b64ToBytes(b64), isEvalSupported: false }).promise;
  const out = [];
  for (let i = 1; i <= pdf.numPages; i++) {
    const tc = await (await pdf.getPage(i)).getTextContent();
    out.push(`[第 ${i} 頁]\n` + tc.items.map((t) => t.str + (t.hasEOL ? '\n' : '')).join(''));
  }
  return out.join('\n\n');
}

async function fileToPart(file) {
  const name = file.name || 'pasted', type = file.type || '';
  if (file.size > MAX_INLINE) throw new Error(`${name} 超過 18 MB，API 不收這麼大的內嵌檔案`);
  if (type.startsWith('image/')) {
    return { kind: 'image', name, mime: type, data: b64FromDataURL(await readAs(file, 'readAsDataURL')) };
  }
  if (type === 'application/pdf' || /\.pdf$/i.test(name)) {
    return { kind: 'pdf', name, mime: 'application/pdf', data: b64FromDataURL(await readAs(file, 'readAsDataURL')) };
  }
  if (/\.docx$/i.test(name)) {
    await loadScript('vendor/mammoth.browser.min.js');
    const r = await window.mammoth.extractRawText({ arrayBuffer: await readAs(file, 'readAsArrayBuffer') });
    return { kind: 'text', name, text: r.value };
  }
  if (/\.(xlsx|xls)$/i.test(name)) {
    await loadScript('vendor/xlsx.full.min.js');
    const wb = window.XLSX.read(await readAs(file, 'readAsArrayBuffer'), { type: 'array' });
    const text = wb.SheetNames.map((s) => `## 工作表：${s}\n` + window.XLSX.utils.sheet_to_csv(wb.Sheets[s])).join('\n\n');
    return { kind: 'text', name, text };
  }
  if (type.startsWith('text/') || TEXT_EXT.test(name) || type === 'application/json') {
    return { kind: 'text', name, text: await readAs(file, 'readAsText') };
  }
  throw new Error(`${name}：不支援的檔案格式（${type || '未知'}）`);
}

// ───────────────────────── 請求格式轉換 ─────────────────────────
const fileBlock = (name, text) => `\n\n--- 檔案：${name} ---\n${text}\n--- 檔案結束 ---`;

function toGeminiContents(msgs) {
  return msgs.map((m) => {
    if (m.role === 'assistant') {
      if (m.raw && m.raw.provider === 'gemini') return { role: 'model', parts: m.raw.parts };
      const parts = [];
      if (m.text) parts.push({ text: m.text });
      for (const im of m.images || []) parts.push({ inline_data: { mime_type: im.mime, data: im.data } });
      return { role: 'model', parts: parts.length ? parts : [{ text: '(空白)' }] };
    }
    const parts = [];
    for (const a of m.attachments || []) {
      if (a.kind === 'text') parts.push({ text: fileBlock(a.name, a.text) });
      else parts.push({ inline_data: { mime_type: a.mime, data: a.data } });
    }
    parts.push({ text: m.text || '(請看附件)' });
    return { role: 'user', parts };
  });
}

async function toOpenAIMessages(msgs, p, c) {
  const out = [];
  const sys = sysPrompt(c); if (sys) out.push({ role: 'system', content: sys });
  for (const m of msgs) {
    if (m.role === 'assistant') { out.push({ role: 'assistant', content: m.text || '' }); continue; }
    const blocks = []; let extra = '';
    for (const a of m.attachments || []) {
      if (a.kind === 'text') extra += fileBlock(a.name, a.text);
      else if (a.kind === 'image') {
        if (c.vision) blocks.push({ type: 'image_url', image_url: { url: `data:${a.mime};base64,${a.data}` } });
        else extra += `\n\n[附圖 ${a.name} 未送出：此模型不支援圖片]`;
      } else if (a.kind === 'pdf') {
        if (p === 'openrouter') blocks.push({ type: 'file', file: { filename: a.name, file_data: `data:application/pdf;base64,${a.data}` } });
        else { a.text ??= await pdfToText(a.data); extra += fileBlock(a.name, a.text); }
      }
    }
    const text = (m.text || '(請看附件)') + extra;
    if (p === 'deepseek' || !blocks.length) out.push({ role: 'user', content: text });
    else out.push({ role: 'user', content: [{ type: 'text', text }, ...blocks] });
  }
  return out;
}

function sysPrompt(c) {
  const parts = [];
  if (settings.systemPrompt) parts.push(settings.systemPrompt);
  if (settings.autoFiles !== false && !c.imageOut) parts.push(FILES_PROMPT);
  return parts.join('\n\n');
}

// ───────────────────────── 串流解析 ─────────────────────────
async function* sse(resp) {
  const reader = resp.body.getReader(); const dec = new TextDecoder(); let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, ''); buf = buf.slice(i + 1);
      if (!line.startsWith('data:')) continue;
      const d = line.slice(5).trim();
      if (d === '[DONE]') return;
      if (d) { try { yield JSON.parse(d); } catch {} }
    }
  }
}

async function ensureOk(r) {
  if (r.ok) return r;
  let t = await r.text();
  try { const j = JSON.parse(t); t = (j.error && (j.error.message || JSON.stringify(j.error))) || t; } catch {}
  const hint = r.status === 401 || r.status === 403 ? '（key 錯誤或沒有權限）' : r.status === 429 ? '（額度或速率限制）' : r.status === 402 ? '（餘額不足）' : '';
  throw new Error(`HTTP ${r.status}${hint}：${t}`);
}

// ───────────────────────── 呼叫各家 API ─────────────────────────
async function callGemini(model, msgs, c, out, signal) {
  if (c.imagen) {
    const prompt = [...msgs].reverse().find((m) => m.role === 'user')?.text || '';
    const r = await ensureOk(await streamFetch('gemini', `/v1beta/models/${encodeURIComponent(model)}:predict`,
      JSON.stringify({ instances: [{ prompt }], parameters: { sampleCount: 1 } }), signal));
    const j = await r.json();
    for (const pr of j.predictions || []) if (pr.bytesBase64Encoded) out.images.push({ mime: pr.mimeType || 'image/png', data: pr.bytesBase64Encoded });
    if (!out.images.length) out.text = '沒有產生圖片（可能被安全過濾擋下）。';
    out.update(); return;
  }
  const body = { contents: toGeminiContents(msgs), generationConfig: {} };
  const sys = sysPrompt(c); if (sys) body.systemInstruction = { parts: [{ text: sys }] };
  if (settings.temperature !== '') body.generationConfig.temperature = Number(settings.temperature);
  if (c.imageOut) body.generationConfig.responseModalities = ['TEXT', 'IMAGE'];
  if (settings.webSearch && c.search) body.tools = [{ google_search: {} }];

  const r = await ensureOk(await streamFetch('gemini', `/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`, JSON.stringify(body), signal));
  const rawParts = [];
  for await (const ev of sse(r)) {
    const cand = ev.candidates && ev.candidates[0];
    if (!cand) { if (ev.promptFeedback?.blockReason) out.text += `\n[被擋下：${ev.promptFeedback.blockReason}]`; continue; }
    for (const part of cand.content?.parts || []) {
      rawParts.push(part);
      if (part.thought && part.text) out.reasoning += part.text;
      else if (part.text) out.text += part.text;
      const inl = part.inlineData || part.inline_data;
      if (inl) out.images.push({ mime: inl.mimeType || inl.mime_type, data: inl.data });
    }
    const gm = cand.groundingMetadata;
    if (gm) {
      for (const ch of gm.groundingChunks || []) if (ch.web) out.addSource(ch.web.uri, ch.web.title);
      if (gm.webSearchQueries?.length) out.queries = gm.webSearchQueries;
    }
    if (cand.finishReason && !['STOP', 'MAX_TOKENS'].includes(cand.finishReason)) out.text += `\n\n[結束原因：${cand.finishReason}]`;
    out.update();
  }
  out.raw = { provider: 'gemini', parts: mergeTextParts(rawParts) };
}

// 串流時 Gemini 會把文字拆成很多 part；存歷史前合併相鄰的純文字 part（保留 thoughtSignature）
function mergeTextParts(parts) {
  const res = [];
  for (const p of parts) {
    const last = res[res.length - 1];
    const plain = (x) => x && typeof x.text === 'string' && !x.thought && Object.keys(x).every((k) => k === 'text' || k === 'thoughtSignature');
    if (plain(p) && plain(last) && !last.thoughtSignature) { last.text += p.text; if (p.thoughtSignature) last.thoughtSignature = p.thoughtSignature; }
    else res.push({ ...p });
  }
  return res;
}

// OpenRouter 上只開放 /api/v1/images 的模型（Meta Muse Image 2 等），用 chat/completions 會失敗
function imagesApiOnly(p, model) {
  if (p !== 'openrouter') return false;
  const meta = modelMeta.openrouter[model];
  if (!meta) return /^meta\/muse-image/.test(model); // 清單還沒更新時的保險
  const ep = meta.ep;
  return !!(ep && ep.length && !ep.some((e) => /chat\/completions/.test(e)) && ep.some((e) => /\/images\b/.test(e)));
}

const ASPECTS = ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3', '21:9', '9:21', '5:4', '4:5'];
async function callOpenRouterImages(model, msgs, c, out, signal) {
  const lastUser = [...msgs].reverse().find((m) => m.role === 'user') || {};
  let prompt = (lastUser.text || '').trim();
  if (!prompt) throw new Error('請輸入想產生的圖片描述');
  // 參考圖：這次附的圖；沒附就拿上一張產生的圖，方便「再改一下」
  let refs = (lastUser.attachments || []).filter((a) => a.kind === 'image').map((a) => `data:${a.mime};base64,${a.data}`);
  if (!refs.length) {
    const prev = [...msgs].reverse().find((m) => m.role === 'assistant' && (m.images || []).length);
    if (prev && msgs.indexOf(prev) < msgs.indexOf(lastUser)) refs = prev.images.slice(-1).map((im) => `data:${im.mime};base64,${im.data}`);
  }
  const body = { model, prompt, n: 1, response_format: 'b64_json' };
  if (refs.length && c.vision) body.input_references = refs.slice(0, 10).map((url) => ({ type: 'image_url', image_url: { url } }));
  const ar = ASPECTS.find((x) => prompt.includes(x)); if (ar) body.aspect_ratio = ar;
  const r = await ensureOk(await streamFetch('openrouter', '/v1/images', JSON.stringify(body), signal));
  const t = await r.text();
  let j; try { j = JSON.parse(t); } catch { throw new Error('生圖回應格式看不懂：' + t.slice(0, 300)); }
  if (j.error) throw new Error(j.error.message || JSON.stringify(j.error));
  for (const d of j.data || []) {
    const mt = d.media_type || 'png';
    if (d.b64_json) out.images.push({ mime: mt.includes('/') ? mt : 'image/' + mt.replace(/^jpg$/, 'jpeg'), data: d.b64_json });
    else if (d.url && /^https:\/\//.test(d.url)) out.text += `\n\n[開啟產生的圖片](${d.url})`;
  }
  if (!out.images.length && !out.text) out.text = '沒有產生圖片（可能被安全過濾擋下）。';
  if (j.usage) out.usage = j.usage;
  out.update();
}

async function callOpenAICompat(p, model, msgs, c, out, signal) {
  if (imagesApiOnly(p, model)) return callOpenRouterImages(model, msgs, c, out, signal);
  const path = p === 'openrouter' ? '/v1/chat/completions' : '/chat/completions';
  const body = { model, messages: await toOpenAIMessages(msgs, p, c), stream: true };
  if (settings.temperature !== '' && model !== 'deepseek-reasoner') body.temperature = Number(settings.temperature);
  if (p === 'openrouter') {
    if (settings.webSearch && c.search) body.plugins = [{ id: 'web' }];
    // 純生圖模型（Seedream、FLUX…）只能要 image，要 text 會被拒絕
    if (c.imageOut) body.modalities = (modelMeta.openrouter[model]?.out || ['image', 'text']).includes('text') ? ['image', 'text'] : ['image'];
    if (msgs.some((m) => (m.attachments || []).some((a) => a.kind === 'pdf'))) {
      body.plugins = [...(body.plugins || []), { id: 'file-parser', pdf: { engine: 'pdf-text' } }];
    }
  }
  const r = await ensureOk(await streamFetch(p, path, JSON.stringify(body), signal));
  for await (const ev of sse(r)) {
    if (ev.error) throw new Error(ev.error.message || JSON.stringify(ev.error));
    const ch = ev.choices && ev.choices[0]; if (!ch) continue;
    const d = ch.delta || ch.message || {};
    if (d.reasoning_content) out.reasoning += d.reasoning_content;
    if (d.reasoning) out.reasoning += d.reasoning;
    if (d.content) out.text += d.content;
    for (const im of d.images || []) {
      const u = im.image_url?.url || im.url;
      if (u && u.startsWith('data:')) out.images.push({ mime: u.slice(5, u.indexOf(';')), data: b64FromDataURL(u) });
      else if (u && /^https:\/\//.test(u)) out.text += `\n\n[開啟產生的圖片](${u})`;
    }
    for (const an of d.annotations || []) if (an.type === 'url_citation') out.addSource(an.url_citation?.url, an.url_citation?.title);
    if (ev.usage) out.usage = ev.usage;
    out.update();
  }
}

// ───────────────────────── 模型選擇 ─────────────────────────
function currentModel() { return settings.models[settings.provider] || bestDefault(settings.provider); }

function prettyName(p, id) {
  if (p === 'openrouter') {
    const n = modelMeta.openrouter[id]?.name;
    if (n) return n.replace(/^[^:]+:\s*/, '');
  }
  const base = id.includes('/') ? id.split('/').pop() : id;
  return base.replace(/[-_]/g, ' ')
    .replace(/\b(gpt|ai|api)\b/gi, (m) => m.toUpperCase())
    .replace(/\bdeepseek\b/gi, 'DeepSeek')
    .replace(/\b([a-z])/g, (m) => m.toUpperCase())
    .replace(/\b(\d+)(b)\b/gi, '$1B');
}

function recentModels() { return store.get('recentModels', []); }
function pushRecent(p, id) {
  const r = recentModels().filter((x) => !(x.p === p && x.id === id));
  r.unshift({ p, id }); store.set('recentModels', r.slice(0, 6));
}

async function getModelIds(p, force) {
  let ids = !force && store.get('models_' + p, null);
  if (!ids) ids = await fetchModels(p);
  return ids;
}

let sheetProvider = 'gemini';
async function openModelSheet() {
  sheetProvider = settings.provider;
  $('#modelSearch').value = '';
  $('#modelSheet').showModal(); noAutoFocus();
  await renderModelList();
  if (matchMedia('(min-width: 821px)').matches) $('#modelSearch').focus();
}

function capIcons(c) {
  return (c.vision ? '<svg><title>可讀圖片</title><use href="#i-eye"/></svg>' : '') +
    (c.search ? '<svg><title>可連網</title><use href="#i-globe"/></svg>' : '') +
    (c.imageOut ? '<svg><title>可生圖</title><use href="#i-image"/></svg>' : '');
}

async function renderModelList(force) {
  const p = sheetProvider;
  document.querySelectorAll('#providerSeg button').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.p === p)));
  const box = $('#modelListBox');
  const pre = hasAccess(p) ? '' : `<div class="ml-empty">還沒有 ${PROVIDERS[p].label} 的 API key，下面是預設清單。<br><button class="text-btn" data-open-settings>到設定填入</button></div>`;
  const ids = await getModelIds(p, force);
  const q = $('#modelSearch').value.trim().toLowerCase();
  const cur = p === settings.provider ? currentModel() : null;
  const match = (id) => !q || id.toLowerCase().includes(q) || prettyName(p, id).toLowerCase().includes(q);
  const item = (id) => `<button class="ml-item" data-id="${esc(id)}"><span class="nm"><span>${esc(prettyName(p, id))}</span><small>${esc(id)}</small></span><span class="cap">${capIcons(caps(p, id))}</span><span class="ck">${id === cur ? '<svg><use href="#i-check"/></svg>' : ''}</span></button>`;

  let h = '';
  const rec = recentModels().filter((r) => r.p === p && match(r.id) && !Unavail.has(p, r.id)).map((r) => r.id);
  if (rec.length && !q) h += `<div class="ml-group">最近使用</div>` + rec.map(item).join('');
  const list = ids.filter(match);
  const old = list.filter((id) => isLegacy(p, id) || Unavail.has(p, id));
  const img = list.filter((id) => caps(p, id).imageOut && !old.includes(id));
  const chat = list.filter((id) => !caps(p, id).imageOut && !old.includes(id));
  if (chat.length) h += `<div class="ml-group">聊天</div>` + chat.map(item).join('');
  if (img.length) h += `<div class="ml-group">生圖</div>` + img.map(item).join('');
  if (old.length) h += `<div class="ml-group">舊版或已停用（新帳號多半無法使用）</div>` + old.map(item).join('');
  if (q && !ids.includes(q)) h += `<button class="ml-item custom" data-id="${esc($('#modelSearch').value.trim())}"><span class="nm"><span>使用「${esc($('#modelSearch').value.trim())}」</span><small>自訂模型 ID</small></span></button>`;
  if (!h) h = '<div class="ml-empty">找不到符合的模型</div>';
  box.innerHTML = pre + h;
}

function chooseModel(p, id) {
  settings.provider = p; settings.models[p] = id; saveSettings(); pushRecent(p, id);
  $('#modelSheet').close(); renderHeader();
}

function renderHeader() {
  const p = settings.provider, m = currentModel(), c = caps(p, m);
  $('#modelName').textContent = prettyName(p, m);
  $('#providerName').textContent = PROVIDERS[p].label;
  const ws = $('#webSearch');
  ws.disabled = !c.search;
  ws.setAttribute('aria-pressed', String(c.search && settings.webSearch));
  ws.title = c.search ? '連網搜尋' : '這個模型不支援連網搜尋';
  const im = $('#imageMode');
  im.disabled = !PROVIDERS[p].imageModel;
  im.setAttribute('aria-pressed', String(c.imageOut));
  im.title = PROVIDERS[p].imageModel ? (c.imageOut ? '切回聊天模型' : '切換到生圖模型') : 'DeepSeek 不支援生圖';
  renderNotice();
}

function renderNotice() {
  const p = settings.provider, c = caps(p, currentModel()), n = $('#notice');
  let msg = '';
  if (!hasAccess(p)) msg = `還沒有 ${PROVIDERS[p].label} 的 API key，請到設定填入。`;
  else if (!c.vision && pending.some((a) => a.kind === 'image')) msg = '這個模型看不到圖片，圖片不會送出。';
  n.textContent = msg; n.hidden = !msg;
}

// ───────────────────────── 附件 UI ─────────────────────────
async function addFiles(files) {
  for (const f of files) {
    try { pending.push(await fileToPart(f)); } catch (e) { toast(e.message); }
  }
  renderPending();
}

const KIND_LABEL = { image: '圖片', pdf: 'PDF', text: '文字' };
function fileHTML(a, i, removable) {
  const ext = (a.name.split('.').pop() || '').toUpperCase();
  const thumb = a.kind === 'image'
    ? `<img class="th" src="data:${a.mime};base64,${a.data}" alt="">`
    : `<span class="fi"><svg><use href="#i-doc"/></svg></span>`;
  return `<span class="file${a.kind === 'image' ? ' img-only' : ''}" title="${esc(a.name)}">${thumb}<span class="fn"><span>${esc(a.name)}</span><small>${a.kind === 'text' ? ext || KIND_LABEL.text : KIND_LABEL[a.kind]}</small></span>${removable ? `<button class="rm" data-rm="${i}" aria-label="移除 ${esc(a.name)}"><svg><use href="#i-x"/></svg></button>` : ''}</span>`;
}
function renderPending() {
  $('#attachments').innerHTML = pending.map((a, i) => fileHTML(a, i, true)).join('');
  updateSendState(); renderNotice();
}
function updateSendState() { $('#send').disabled = !$('#input').value.trim() && !pending.length; }

// ───────────────────────── 送出 ─────────────────────────
async function send() {
  if (controller) return;
  const text = $('#input').value.trim();
  if (!text && !pending.length) return;
  const p = settings.provider, model = currentModel().trim();
  if (!hasAccess(p)) { openSettings(); toast(`請先填入 ${PROVIDERS[p].label} 的 API key`); return; }

  if (!current) newConversation();
  current.messages.push({ id: uid(), role: 'user', text, attachments: pending, ts: Date.now() });
  if (!current.title || current.title === '新對話') current.title = (text || pending[0]?.name || '新對話').slice(0, 40);
  pending = []; renderPending();
  $('#input').value = ''; autoGrow(); updateSendState();
  pushRecent(p, model);
  await runAssistant(p, model);
}

async function regenerate() {
  if (controller || !current) return;
  const last = current.messages[current.messages.length - 1];
  if (last?.role === 'assistant') current.messages.pop();
  if (!current.messages.length) return;
  await runAssistant(settings.provider, currentModel().trim());
}

async function runAssistant(p, model, resumeJob) {
  const c = caps(p, model);
  const msg = { id: uid(), role: 'assistant', provider: p, model, text: '', reasoning: '', images: [], sources: [], ts: Date.now() };
  current.messages.push(msg);
  controller = new AbortController(); setBusy(true);
  renderMessages();
  const el = document.querySelector(`[data-id="${msg.id}"]`);

  let raf = 0;
  const out = Object.assign(msg, {
    addSource(url, title) { if (url && !msg.sources.some((s) => s.url === url)) msg.sources.push({ url, title: title || url }); },
    update() { if (!raf) raf = requestAnimationFrame(() => { raf = 0; paintAssistant(el, msg, true); stickToBottom(); }); },
  });

  const history = current.messages.slice(0, -1);
  const conv = current;
  relayCtx = {
    resume: resumeJob,
    onJob: (job) => { store.set('relayPending', { conv: conv.id, msg: msg.id, job, p, model }); conv.updated = Date.now(); persist(conv); },
  };
  if (resumeJob) store.set('relayPending', { conv: conv.id, msg: msg.id, job: resumeJob, p, model });
  let wentHidden = document.hidden;
  const onVis = () => { if (document.hidden) wentHidden = true; };
  document.addEventListener('visibilitychange', onVis);
  try {
    if (p === 'gemini') await callGemini(model, history, c, out, controller.signal);
    else await callOpenAICompat(p, model, history, c, out, controller.signal);
    if (!msg.text && !msg.images.length && !msg.reasoning) msg.text = '（模型沒有回傳內容）';
  } catch (e) {
    if (e.name === 'AbortError') msg.stopped = true;
    else if (e instanceof TypeError && wentHidden) {
      // iPhone 切到背景會切斷連線：記下來，回到畫面時自動重新產生
      msg.error = '切到其他 App 時連線被系統中斷，回到這個畫面會自動重新產生。';
      msg.interrupted = true;
    } else {
      msg.error = friendlyError(e, p);
      const gone = detectUnavailable(String(e.message || ''));
      if (gone) {
        Unavail.add(p, model);
        msg.error = `${prettyName(p, model)} 已不開放給你的帳號使用（通常是新帳號不能用舊版模型）。\n\n原始訊息：${e.message}`;
        const sug = gone.suggest && !Unavail.has(p, gone.suggest) ? gone.suggest : bestDefault(p);
        if (sug && sug !== model) msg.suggest = sug;
        if (settings.models[p] === model) { delete settings.models[p]; saveSettings(); }
        renderHeader();
      }
    }
  } finally {
    document.removeEventListener('visibilitychange', onVis);
    relayCtx = null; store.set('relayPending', null);
    delete msg.addSource; delete msg.update;
    controller = null; setBusy(false);
    cancelAnimationFrame(raf); renderMessages(true);
    current.updated = Date.now();
    await persist(current); renderConvList();
  }
}

// 「模型不再提供」類型的錯誤，順便抓出供應商建議的替代模型
function detectUnavailable(m) {
  if (!/no longer available|not found for API version|is not supported for generateContent|has been (deprecated|shut ?down|discontinued)|is not a valid model|model.*does not exist|HTTP 404/i.test(m)) return null;
  if (/HTTP 404/.test(m) && !/model/i.test(m)) return null;
  const s = m.match(/use (?:models\/)?([a-z0-9][\w.\-\/]*[a-z0-9])/i);
  return { suggest: s ? s[1] : null };
}

function friendlyError(e, p) {
  const m = String(e.message || e);
  if (e instanceof TypeError && /fetch|network|Load failed/i.test(m)) {
    const lines = [`連線中斷，沒有收到 ${PROVIDERS[p].label} 的完整回覆（${m}）。`];
    if (isIOS()) lines.push('iPhone 上最常見的原因是回覆完成前切到其他 App 或鎖定螢幕，系統會切斷連線。請停留在這個畫面，再按下方的 ↻ 重新產生。');
    lines.push('其他可能：網路瞬斷、VPN 或廣告阻擋擋到了 API 網址。');
    if (p === 'deepseek') lines.push('如果 DeepSeek 每次都失敗，可能是它不允許網頁直接呼叫，請在電腦上用本機模式（node server.js）。');
    return lines.join('\n');
  }
  return m;
}

async function persist(conv) {
  try { await DB.put(JSON.parse(JSON.stringify(conv))); } catch (e) { toast('對話儲存失敗：' + e.message); }
}

// ───────────────────────── 繪製 ─────────────────────────
marked.setOptions({ gfm: true, breaks: true });
function md(s) {
  const html = DOMPurify.sanitize(marked.parse(s || ''), { FORBID_TAGS: ['style', 'form', 'input'], FORBID_ATTR: ['style'] });
  return html.replace(/<table>/g, '<div class="tbl"><table>').replace(/<\/table>/g, '</table></div>');
}

function paintAssistant(el, m, streaming) {
  if (!el) return;
  el.classList.toggle('streaming', streaming && !!m.text);
  const b = el.querySelector('.a-body');
  let h = `<div class="a-meta">${esc(prettyName(m.provider, m.model))}</div>`;
  if (m.reasoning) h += `<details class="reason"${streaming && !m.text ? ' open' : ''}><summary><svg><use href="#i-brain"/></svg>${streaming && !m.text ? '思考中…' : '思考過程'}</summary><div>${esc(m.reasoning)}</div></details>`;
  if (streaming && !m.text && !m.reasoning && !m.images.length) h += '<div class="typing" aria-label="回覆中"><i></i><i></i><i></i></div>';
  if (m.text) {
    let fi = 0;
    for (const sg of parseFiles(m.text, streaming)) {
      if (sg.type === 'md') h += `<div class="md">${md(sg.text)}</div>`;
      else if (sg.type === 'pending') {
        const k = FILE_KINDS[sg.kind], unit = sg.kind === 'slides' ? '頁' : sg.kind === 'docx' ? '節' : '個工作表';
        h += `<div class="deck deck-loading"><svg><use href="#${k.icon}"/></svg><span>正在撰寫${k.label}${sg.count ? `，已完成 ${sg.count} ${unit}` : ''}…</span></div>`;
      } else h += fileCard(m, sg, fi++);
    }
  }
  m.images.forEach((im, i) => {
    const src = `data:${im.mime};base64,${im.data}`;
    const ext = (im.mime.split('/')[1] || 'png').replace('jpeg', 'jpg');
    h += `<div class="gen-img"><img src="${src}" alt="生成的圖片 ${i + 1}"><button class="gen-save" data-act="save" data-i="${i}">${canShareFiles() ? '儲存／分享' : '下載'}</button></div>`;
    if (i === m.images.length - 1 && isIOS()) h += '<p class="gen-hint">也可以長按圖片，選「加入照片」。</p>';
  });
  // 參考來源預設折疊，點開才顯示（開關狀態記在訊息上，重新繪製時保留）
  if (m.queries?.length || m.sources?.length) {
    const n = m.sources?.length || 0;
    h += `<details class="reason refs"${m.refsOpen ? ' open' : ''}><summary><svg><use href="#i-globe"/></svg>${n ? `參考來源 ${n} 則` : '搜尋內容'}</summary>`;
    if (m.queries?.length) h += `<div class="queries"><svg><use href="#i-search"/></svg>搜尋了「${esc(m.queries.join('」「'))}」</div>`;
    if (n) {
      h += '<div class="sources">' + m.sources.map((s, i) => {
        let host = s.title; try { host = s.title && s.title !== s.url ? s.title : new URL(s.url).hostname.replace(/^www\./, ''); } catch {}
        return `<a class="src" href="${esc(s.url)}" target="_blank" rel="noopener noreferrer" title="${esc(s.url)}"><b>${i + 1}</b><span>${esc(host)}</span></a>`;
      }).join('') + '</div>';
    }
    h += '</details>';
  }
  if (m.stopped) h += '<div class="queries">已停止產生</div>';
  if (m.error) h += `<div class="err">${esc(m.error)}${m.suggest && !streaming ? `<div class="err-act"><button class="primary-btn sm" data-act="switch" data-model="${esc(m.suggest)}">改用 ${esc(prettyName(m.provider, m.suggest))} 再試一次</button></div>` : ''}</div>`;
  if (!streaming) {
    const isLast = current && current.messages[current.messages.length - 1] === m;
    h += `<div class="actions">${m.text ? '<button data-act="copy" title="複製" aria-label="複製"><svg><use href="#i-copy"/></svg></button>' : ''}${isLast ? '<button data-act="retry" title="重新產生" aria-label="重新產生"><svg><use href="#i-retry"/></svg></button>' : ''}</div>`;
  }
  b.innerHTML = h;
  if (!streaming) addCopyButtons(b);
}

// ───────────────────────── 檔案卡片 ─────────────────────────
function fileCard(m, f, i) {
  const k = FILE_KINDS[f.type];
  let sub = '', preview = '', extra = '';
  if (f.type === 'slides') {
    sub = `共 ${f.data.slides.length + 1} 頁（含封面），可在 PowerPoint 或 Keynote 編輯`;
    if (m.cover) preview += `<img class="deck-cover" src="data:${m.cover.mime};base64,${m.cover.data}" alt="封面圖">`;
    preview += `<ol class="deck-list"><li>封面</li>${f.data.slides.map((s) => `<li>${esc(s.title || '')}</li>`).join('')}</ol>`;
    extra = `<button class="text-btn" data-act="cover" data-f="${i}" ${m.coverBusy ? 'disabled' : ''}>${m.coverBusy ? '封面圖產生中…' : m.cover ? '重新產生封面圖' : '加上 AI 封面圖'}</button>`;
  } else if (f.type === 'docx') {
    const hs = (f.data.match(/^#{2,3} .+/gm) || []).map((x) => x.replace(/^#+\s*/, ''));
    sub = `Word 文件 · 約 ${[...f.data.replace(/[#*|`>\-\s]/g, '')].length.toLocaleString()} 字，可在 Word 或 Pages 編輯`;
    if (hs.length) preview = `<ol class="deck-list">${hs.slice(0, 30).map((x) => `<li>${esc(x)}</li>`).join('')}</ol>`;
  } else {
    const sheets = f.data.sheets || [], s0 = sheets[0] || {};
    sub = `Excel 試算表 · ${sheets.length} 個工作表、${sheets.reduce((a, s) => a + (s.rows || []).length, 0)} 列資料`;
    const cols = (s0.columns || []).slice(0, 6), rows = (s0.rows || []).slice(0, 5);
    if (cols.length) preview = `<div class="file-prev"><table><tr>${cols.map((c) => `<th>${esc(c)}</th>`).join('')}</tr>${rows.map((r) => `<tr>${cols.map((_, ci) => `<td>${esc(typeof r[ci] === 'number' ? r[ci].toLocaleString() : r[ci] ?? '')}</td>`).join('')}</tr>`).join('')}</table></div>`;
    if (sheets.length > 1) preview += `<p class="file-more">另有：${sheets.slice(1).map((s) => esc(s.name || '')).join('、')}</p>`;
  }
  return `<div class="deck">
    <div class="deck-head"><span class="deck-ic ${f.type}"><svg><use href="#${k.icon}"/></svg></span><div><b>${esc(f.title)}</b><small>${sub}</small></div></div>
    ${preview}
    <div class="deck-actions"><button class="primary-btn sm" data-act="file" data-f="${i}">${k.btn}</button>${extra}</div>
  </div>`;
}
const filesOf = (m) => parseFiles(m.text, false).filter((s) => FILE_KINDS[s.type]);

function pickImageModel(p) {
  const ids = store.get('models_' + p, []);
  const cands = ids.filter((id) => caps(p, id).imageOut && !caps(p, id).imagen && !isLegacy(p, id) && !Unavail.has(p, id));
  return cands.find((id) => id === PROVIDERS[p].imageModel) || cands.find((id) => /flash/.test(id)) || cands[0] || PROVIDERS[p].imageModel;
}

async function makeCover(m) {
  const deck = filesOf(m).find((f) => f.type === 'slides')?.data; if (!deck) return;
  const p = [settings.provider, 'gemini', 'openrouter'].find((x) => PROVIDERS[x].imageModel && hasAccess(x));
  if (!p) { toast('需要 Gemini 或 OpenRouter 的 key 才能產生封面圖'); return; }
  const model = pickImageModel(p), c = caps(p, model);
  const prompt = `${deck.coverPrompt || `Abstract, premium presentation cover visual about "${deck.title}"`}. Wide 16:9 composition, clean, high quality, soft lighting, absolutely no text, letters or logos.`;
  const out = { text: '', reasoning: '', images: [], sources: [], addSource() {}, update() {} };
  m.coverBusy = true; renderMessages(true);
  try {
    const msgs = [{ role: 'user', text: prompt, attachments: [] }];
    if (p === 'gemini') await callGemini(model, msgs, c, out, undefined);
    else await callOpenAICompat(p, model, msgs, c, out, undefined);
    if (out.images[0]) { m.cover = out.images[0]; toast('封面圖完成，下載的 PPTX 會包含它'); }
    else toast('模型沒有回傳圖片，請再試一次');
  } catch (e) { toast('封面圖失敗：' + (e.message || e).toString().slice(0, 120)); }
  finally { delete m.coverBusy; renderMessages(true); await persist(current); }
}

async function downloadFile(m, i) {
  const f = filesOf(m)[i]; if (!f) return;
  try {
    toast('正在產生檔案…');
    const blob = await fileToBlob(f, m.cover);
    await saveBlob(blob, `${safeName(f.title, FILE_KINDS[f.type].label)}.${FILE_KINDS[f.type].ext}`);
  } catch (e) { toast(`產生 ${FILE_KINDS[f.type].ext.toUpperCase()} 失敗：` + (e.message || e)); }
}

// ───────────────────────── 儲存圖片 ─────────────────────────
// iOS 主畫面模式不支援 <a download>，改用系統分享面板（可選「儲存影像」）；其他平台用 blob 下載
const isIOS = () => /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
function canShareFiles() {
  try { return !!navigator.canShare && navigator.canShare({ files: [new File([new Uint8Array(1)], 'x.png', { type: 'image/png' })] }); } catch { return false; }
}
async function saveImage(im, base) {
  const ext = (im.mime.split('/')[1] || 'png').replace('jpeg', 'jpg');
  await saveBlob(new Blob([b64ToBytes(im.data)], { type: im.mime }), `${base}.${ext}`);
}
async function saveBlob(blob, filename) {
  const file = new File([blob], filename, { type: blob.type || 'application/octet-stream' });
  if (canShareFiles() && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file] }); return; }
    catch (e) { if (e.name === 'AbortError') return; }
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a'); a.href = url; a.download = file.name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  if (isIOS() && blob.type.startsWith('image/')) toast('如果沒有開始下載，請長按圖片選「加入照片」');
}

function addCopyButtons(root) {
  root.querySelectorAll('pre').forEach((pre) => {
    const btn = document.createElement('button'); btn.className = 'code-copy'; btn.textContent = '複製';
    btn.onclick = () => {
      const code = pre.querySelector('code')?.innerText ?? pre.innerText;
      navigator.clipboard.writeText(code).then(() => { btn.textContent = '已複製'; setTimeout(() => (btn.textContent = '複製'), 1200); });
    };
    pre.appendChild(btn);
  });
  root.querySelectorAll('.md a[href]').forEach((a) => { a.target = '_blank'; a.rel = 'noopener noreferrer'; });
}

function greeting() {
  const h = new Date().getHours();
  return h < 5 ? '夜深了，想聊什麼？' : h < 11 ? '早安，今天想做什麼？' : h < 14 ? '午安，有什麼要處理的？' : h < 18 ? '下午好，想問什麼？' : '晚安，想聊什麼？';
}

const STARTERS = [
  { icon: 'i-globe', title: '查最新的 AI 伺服器 CCL 市場動態', sub: '開啟連網搜尋，附上來源', text: '整理最近一個月 AI 伺服器用 CCL（高速高頻材料）的市場動態，包含主要廠商、價格趨勢與產能消息，附上來源。', web: true },
  { icon: 'i-doc', title: '幫我讀一份 PDF 並整理重點', sub: '先按 ＋ 上傳檔案', text: '請幫我整理這份文件的重點，結論先行，最後列出需要決策的事項。', file: true },
  { icon: 'i-slides', title: '做一份可編輯的簡報', sub: 'AI 自動產出可下載的 PPTX', text: '做一份給董事長的簡報：AI 伺服器帶動高速 CCL 材料需求，對我們樹脂產品的商業機會與風險，約 8 頁，最後列出需要他決策的事項。' },
  { icon: 'i-spark', title: '把重點改寫成給技術長的英文 email', sub: '高層溝通、結論先行', text: '請把以下重點改寫成給技術長的英文 email，high level、結論先行、不超過 150 字：\n\n' },
];

function renderWelcome() {
  const p = settings.provider;
  return `<div class="welcome">
    <img class="mark" src="icons/favicon.svg" alt="">
    <h1>${greeting()}</h1>
    <p>正在使用 ${esc(prettyName(p, currentModel()))}，可以點上方切換模型。</p>
    <div class="starters">${STARTERS.map((s, i) => `<button class="starter" data-starter="${i}"><svg><use href="#${s.icon}"/></svg><span>${esc(s.title)}<br><small>${esc(s.sub)}</small></span></button>`).join('')}</div>
    ${Object.keys(PROVIDERS).some(hasAccess) ? '' : '<div class="setup-card"><span>先填入至少一家的 API key 才能開始。</span><button class="primary-btn sm" data-open-settings>前往設定</button></div>'}
  </div>`;
}

function renderMessages(keepScroll) {
  const box = $('#messages');
  if (!current || !current.messages.length) { box.innerHTML = renderWelcome(); return; }
  const prev = box.scrollTop, nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
  box.innerHTML = '<div class="thread">' + current.messages.map((m) => {
    if (m.role === 'user') {
      const files = m.attachments?.length ? `<div class="files">${m.attachments.map((a) => fileHTML(a)).join('')}</div>` : '';
      return `<div class="msg user" data-id="${m.id}">${files}${m.text ? `<div class="bubble">${esc(m.text)}</div>` : ''}</div>`;
    }
    return `<div class="msg assistant" data-id="${m.id}"><div class="avatar"><svg><use href="#i-spark"/></svg></div><div class="a-body"></div></div>`;
  }).join('') + '</div>';
  for (const m of current.messages) if (m.role === 'assistant') paintAssistant(box.querySelector(`[data-id="${m.id}"]`), m, !!(controller && m === current.messages[current.messages.length - 1]));
  if (keepScroll && !nearBottom) box.scrollTop = prev; else box.scrollTop = box.scrollHeight;
}
function stickToBottom() { const b = $('#messages'); if (b.scrollHeight - b.scrollTop - b.clientHeight < 160) b.scrollTop = b.scrollHeight; }

// 對話改名：把標題換成輸入框，Enter 或點別處儲存，Esc 取消
function startRename(id) {
  const c = convs.find((x) => x.id === id) || (current && current.id === id ? current : null); if (!c) return;
  const row = document.querySelector(`.conv[data-id="${CSS.escape(id)}"]`); if (!row) return;
  const t = row.querySelector('.t');
  const inp = document.createElement('input');
  inp.className = 'ren-input'; inp.value = c.title || ''; inp.maxLength = 80; inp.setAttribute('aria-label', '對話名稱'); inp.enterKeyHint = 'done';
  t.replaceWith(inp); row.classList.add('renaming');
  inp.focus(); inp.select();
  let done = false;
  const finish = async (save) => {
    if (done) return; done = true;
    const v = inp.value.trim();
    if (save && v && v !== c.title) { c.title = v; await persist(c); toast('已重新命名'); }
    renderConvList();
  };
  inp.addEventListener('keydown', (e) => { if (e.isComposing || e.keyCode === 229) return; if (e.key === 'Enter') { e.preventDefault(); finish(true); } else if (e.key === 'Escape') finish(false); });
  inp.addEventListener('blur', () => finish(true));
}

function renderConvList() {
  const nav = $('#convList');
  const list = [...convs].filter((c) => c.messages?.length).sort((a, b) => (b.updated || 0) - (a.updated || 0));
  if (!list.length) { nav.innerHTML = '<div class="side-empty">還沒有對話</div>'; return; }
  const day = 864e5, today = new Date().setHours(0, 0, 0, 0);
  const bucket = (t) => (t >= today ? '今天' : t >= today - day ? '昨天' : t >= today - 7 * day ? '過去 7 天' : t >= today - 30 * day ? '過去 30 天' : '更早');
  let h = '', last = '';
  for (const c of list) {
    const g = bucket(c.updated || c.created || 0);
    if (g !== last) { h += `<div class="conv-group">${g}</div>`; last = g; }
    h += `<div class="swipe"><div class="acts"><button class="act-ren" data-ren="${c.id}" tabindex="-1"><svg><use href="#i-compose"/></svg>改名</button><button class="act-del" data-del="${c.id}" tabindex="-1"><svg><use href="#i-trash"/></svg>刪除</button></div><div role="button" tabindex="0" class="conv${current && c.id === current.id ? ' active' : ''}" data-id="${c.id}"><span class="t">${esc(c.title || '新對話')}</span><span class="ren" role="button" tabindex="0" data-ren="${c.id}" aria-label="重新命名"><svg><use href="#i-compose"/></svg></span><span class="del" role="button" tabindex="0" data-del="${c.id}" aria-label="刪除對話"><svg><use href="#i-trash"/></svg></span></div></div>`;
  }
  nav.innerHTML = h;
}

function setBusy(on) { $('#send').hidden = on; $('#stop').hidden = !on; }
function autoGrow() { const t = $('#input'); t.style.height = 'auto'; t.style.height = Math.min(t.scrollHeight, window.innerHeight * 0.38) + 'px'; }
let toastTimer;
function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => (t.hidden = true), 3200);
}

// ───────────────────────── 對話管理 ─────────────────────────
function newConversation() {
  current = { id: uid(), title: '新對話', messages: [], created: Date.now(), updated: Date.now() };
  convs.push(current); renderConvList(); renderMessages();
}
function selectConversation(id) {
  current = convs.find((c) => c.id === id) || null; renderConvList(); renderMessages();
  closeSidebar();
}
async function deleteConversation(id) {
  convs = convs.filter((c) => c.id !== id); await DB.del(id);
  if (current && current.id === id) current = null;
  renderConvList(); renderMessages();
}
function openSidebar() { $('#sidebar').classList.add('open'); $('#scrim').hidden = false; }
function closeSidebar() { $('#sidebar').classList.remove('open'); $('#scrim').hidden = true; }

// ───────────────────────── 設定 ─────────────────────────
// 對話框打開時瀏覽器會自動聚焦第一個按鈕，手機上會出現一圈紫框；觸控裝置改成不聚焦
function noAutoFocus() { if (matchMedia('(pointer: coarse)').matches) document.activeElement?.blur?.(); }

function openSettings() {
  for (const p of Object.keys(PROVIDERS)) {
    const inp = $('#key_' + p); inp.value = Keys.get(p);
    inp.disabled = proxyOn[p];
    if (proxyOn[p]) inp.placeholder = '已由電腦上的 .env 提供';
  }
  for (const p of Object.keys(PROVIDERS)) if (!proxyOn[p] && relayOn[p]) $('#key_' + p).placeholder = '已由中繼伺服器提供（可留空）';
  $('#relayUrl').value = store.get('relayUrl', '');
  $('#relayToken').value = relayToken();
  $('#rememberKeys').checked = store.get('rememberKeys', false);
  $('#autoFiles').checked = settings.autoFiles !== false;
  $('#systemPrompt').value = settings.systemPrompt;
  $('#temperature').value = settings.temperature;
  $('#settings').showModal(); noAutoFocus();
}

async function detectProxy() {
  try {
    const r = await fetch('/proxy/health', { cache: 'no-store' });
    if (r.ok) { const j = await r.json(); if (j && j.app === 'ai-chat') proxyOn = { gemini: !!j.gemini, openrouter: !!j.openrouter, deepseek: !!j.deepseek }; }
  } catch {}
  const any = Object.values(proxyOn).some(Boolean);
  const b = $('#modeBadge');
  b.textContent = any ? '本機模式' : Object.values(relayOn).some(Boolean) ? '中繼模式' : '';
  b.classList.toggle('ok', !!b.textContent);
  $('#proxyInfo').textContent = any
    ? `已連上電腦上的 server.js。${Object.keys(proxyOn).filter((k) => proxyOn[k]).map((k) => PROVIDERS[k].label).join('、')} 的 key 由 .env 提供，不會進到瀏覽器。`
    : '';
  $('#proxyInfo').hidden = !any;
}

async function detectRelay() {
  relayOn = { gemini: false, openrouter: false, deepseek: false };
  const url = relayUrl(), token = relayToken(), info = $('#relayInfo');
  let msg = '';
  if (url && token) {
    try {
      const r = await fetch(url + '/health', { headers: { 'X-Relay-Token': token }, cache: 'no-store' });
      const j = await r.json().catch(() => null);
      if (r.status === 401) msg = '⚠️ 存取 token 不正確（要和 Worker 的 ACCESS_TOKEN 一樣）。';
      else if (j && j.app === 'ai-chat-relay') {
        relayOn = { gemini: !!j.gemini, openrouter: !!j.openrouter, deepseek: !!j.deepseek };
        const on = Object.keys(relayOn).filter((k) => relayOn[k]).map((k) => PROVIDERS[k].label);
        msg = on.length ? `✅ 已連上中繼伺服器：${on.join('、')} 由 Cloudflare 代呼叫，切到其他 App 也會繼續產生。` : '⚠️ 已連上，但 Worker 還沒有設定任何 API key。';
      } else msg = '⚠️ 這個網址不是 AI Chat 中繼伺服器。';
    } catch (e) { msg = '⚠️ 連不到中繼伺服器，暫時改用直接連線。請確認網址正確。'; }
  } else if (url || token) msg = '請同時填入中繼網址和存取 token。';
  info.textContent = msg; info.hidden = !msg;
  detectProxyBadge();
}
function detectProxyBadge() {
  const b = $('#modeBadge');
  b.textContent = Object.values(proxyOn).some(Boolean) ? '本機模式' : Object.values(relayOn).some(Boolean) ? '中繼模式' : '';
  b.classList.toggle('ok', !!b.textContent);
}

// App 在背景被系統關掉、重開後：接續中繼上還在跑（或已完成）的回覆
async function resumeRelay() {
  const pj = store.get('relayPending', null);
  if (!pj || !viaRelay(pj.p)) return;
  const conv = convs.find((c) => c.id === pj.conv);
  const last = conv && conv.messages[conv.messages.length - 1];
  if (!last || last.id !== pj.msg || last.role !== 'assistant') { store.set('relayPending', null); return; }
  current = conv; renderConvList();
  conv.messages.pop();
  toast('接續剛才的回覆');
  await runAssistant(pj.p, pj.model, pj.job);
}

// ───────────────────────── 事件 ─────────────────────────
function bind() {
  $('#modelBtn').onclick = openModelSheet;
  $('#providerSeg').onclick = (e) => { const b = e.target.closest('button[data-p]'); if (b) { sheetProvider = b.dataset.p; $('#modelSearch').value = ''; renderModelList(); } };
  $('#modelSearch').oninput = () => renderModelList();
  $('#modelSearch').onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); $('#modelListBox .ml-item')?.click(); } };
  $('#refreshModels').onclick = async () => { await renderModelList(true); toast('模型清單已更新'); };
  $('#modelListBox').onclick = (e) => {
    if (e.target.closest('[data-open-settings]')) { $('#modelSheet').close(); openSettings(); return; }
    const it = e.target.closest('.ml-item'); if (it) chooseModel(sheetProvider, it.dataset.id);
  };

  $('#webSearch').onclick = () => { settings.webSearch = $('#webSearch').getAttribute('aria-pressed') !== 'true'; saveSettings(); renderHeader(); };
  $('#imageMode').onclick = async () => {
    const p = settings.provider;
    if (caps(p, currentModel()).imageOut) {
      const back = store.get('lastChat_' + p, null);
      settings.models[p] = back && !Unavail.has(p, back) ? back : bestDefault(p);
    } else {
      store.set('lastChat_' + p, currentModel());
      const ids = await getModelIds(p);
      const cands = ids.filter((id) => caps(p, id).imageOut && !caps(p, id).imagen && !isLegacy(p, id) && !Unavail.has(p, id));
      settings.models[p] = cands.find((id) => id === PROVIDERS[p].imageModel) || cands.find((id) => /flash/.test(id)) || cands[0] || PROVIDERS[p].imageModel;
    }
    saveSettings(); renderHeader();
    toast(caps(p, currentModel()).imageOut ? `已切換到 ${prettyName(p, currentModel())}，描述你想要的畫面` : `已切回 ${prettyName(p, currentModel())}`);
  };

  $('#messages').addEventListener('toggle', (e) => {
    const d = e.target; if (!d.classList || !d.classList.contains('refs') || !current) return;
    const m = current.messages.find((x) => x.id === d.closest('.msg')?.dataset.id); if (m) m.refsOpen = d.open;
  }, true);
  $('#messages').addEventListener('scroll', () => $('#topbar').classList.toggle('scrolled', $('#messages').scrollTop > 4), { passive: true });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden || controller || !current) return;
    const last = current.messages[current.messages.length - 1];
    if (last?.role === 'assistant' && last.interrupted) { toast('連線剛才被中斷，正在重新產生'); regenerate(); }
  });
  $('#send').onclick = send;
  $('#stop').onclick = () => controller && controller.abort();
  const input = $('#input');
  input.addEventListener('input', () => { autoGrow(); updateSendState(); });
  input.addEventListener('keydown', (e) => {
    // 手機上 Enter 換行、用送出鈕送；桌機 Enter 送出。中文輸入法組字中不送出。
    const touch = matchMedia('(pointer: coarse)').matches;
    if (e.key === 'Enter' && !e.shiftKey && !touch && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); send(); }
  });
  input.addEventListener('paste', (e) => {
    const files = [...(e.clipboardData?.files || [])];
    if (files.length) { e.preventDefault(); addFiles(files); }
  });
  $('#fileInput').onchange = (e) => { addFiles([...e.target.files]); e.target.value = ''; };
  $('#attachments').onclick = (e) => { const b = e.target.closest('[data-rm]'); if (b) { pending.splice(+b.dataset.rm, 1); renderPending(); } };

  let dragDepth = 0;
  addEventListener('dragenter', (e) => { if (e.dataTransfer?.types.includes('Files')) { dragDepth++; document.body.classList.add('dragging'); } });
  addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; document.body.classList.remove('dragging'); } });
  addEventListener('dragover', (e) => e.preventDefault());
  addEventListener('drop', (e) => { e.preventDefault(); dragDepth = 0; document.body.classList.remove('dragging'); if (e.dataTransfer?.files.length) addFiles([...e.dataTransfer.files]); });

  $('#messages').onclick = async (e) => {
    if (e.target.closest('[data-open-settings]')) return openSettings();
    const st = e.target.closest('[data-starter]');
    if (st) {
      const s = STARTERS[+st.dataset.starter];
      if (s.web) { settings.webSearch = true; saveSettings(); }
      if (s.image && !caps(settings.provider, currentModel()).imageOut && PROVIDERS[settings.provider].imageModel) await $('#imageMode').onclick();
      renderHeader();
      input.value = s.text; autoGrow(); updateSendState(); input.focus();
      if (s.file) $('#fileInput').click();
      return;
    }
    const act = e.target.closest('[data-act]');
    if (act) {
      const id = act.closest('.msg').dataset.id, m = current.messages.find((x) => x.id === id);
      if (act.dataset.act === 'file') { await downloadFile(m, +act.dataset.f); return; }
      if (act.dataset.act === 'cover') { await makeCover(m); return; }
      if (act.dataset.act === 'save') { await saveImage(m.images[+act.dataset.i], `ai-chat-${m.id}-${+act.dataset.i + 1}`); return; }
      if (act.dataset.act === 'copy') { await navigator.clipboard.writeText(m.text); toast('已複製'); }
      if (act.dataset.act === 'retry') regenerate();
      if (act.dataset.act === 'switch') { settings.provider = m.provider; settings.models[m.provider] = act.dataset.model; saveSettings(); pushRecent(m.provider, act.dataset.model); renderHeader(); regenerate(); }
    }
  };

  const fresh = () => { newConversation(); closeSidebar(); input.focus(); };
  $('#newChat').onclick = fresh; $('#newChatTop').onclick = fresh;
  const convAct = (e) => {
    if (e.target.closest('.ren-input')) return;
    const ren = e.target.closest('[data-ren]');
    if (ren) { startRename(ren.dataset.ren); return; }
    const del = e.target.closest('[data-del]');
    if (del) { if (confirm('刪除這個對話？')) deleteConversation(del.dataset.del); return; }
    const c = e.target.closest('.conv'); if (c) selectConversation(c.dataset.id);
  };
  $('#convList').onclick = (e) => {
    if (longPressed) { longPressed = false; return; }
    if (swiped) { swiped = false; return; }
    // 已左滑打開的列：點動作鈕就執行，點其他地方先收回
    const open = $('#convList .swipe.open');
    if (open && !e.target.closest('.acts')) { closeSwipe(); return; }
    closeSwipe(); convAct(e);
  };
  // 手機：對話列左滑露出「改名／刪除」
  const ACT_W = 152;
  let sw = null, swiped = false;
  const closeSwipe = () => { for (const r of document.querySelectorAll('#convList .swipe.open')) { r.classList.remove('open'); r.querySelector('.conv').style.transform = ''; r.classList.add('swiping'); setTimeout(() => r.classList.remove('swiping'), 260); } };
  $('#convList').addEventListener('touchstart', (e) => {
    const row = e.target.closest('.swipe'); if (!row || e.target.closest('.ren-input,.acts')) { sw = null; return; }
    const t = e.touches[0];
    sw = { row, conv: row.querySelector('.conv'), x: t.clientX, y: t.clientY, base: row.classList.contains('open') ? -ACT_W : 0, dir: 0, dx: 0 };
  }, { passive: true });
  $('#convList').addEventListener('touchmove', (e) => {
    if (!sw) return;
    const t = e.touches[0], dx = t.clientX - sw.x, dy = t.clientY - sw.y;
    if (!sw.dir) { if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return; sw.dir = Math.abs(dx) > Math.abs(dy) ? 'h' : 'v'; if (sw.dir === 'h') { clearTimeout(lpTimer); if (!sw.row.classList.contains('open')) closeSwipe(); sw.conv.style.transition = 'none'; sw.row.classList.add('swiping'); } }
    if (sw.dir !== 'h') return;
    e.preventDefault();
    sw.dx = dx;
    let x = sw.base + dx; if (x > 0) x = 0; if (x < -ACT_W) x = -ACT_W - (-ACT_W - x) / 4;
    sw.conv.style.transform = `translateX(${x}px)`;
  }, { passive: false });
  const endSwipe = () => {
    if (!sw) return; const s0 = sw; sw = null;
    if (s0.dir !== 'h') return;
    swiped = true; setTimeout(() => { swiped = false; }, 350);
    s0.conv.style.transition = '';
    const open = s0.base + s0.dx < -ACT_W / 2;
    s0.row.classList.toggle('open', open);
    s0.conv.style.transform = open ? `translateX(${-ACT_W}px)` : '';
    if (open) navigator.vibrate?.(8);
    setTimeout(() => s0.row.classList.remove('swiping'), 260);
  };
  $('#convList').addEventListener('touchend', endSwipe, { passive: true });
  $('#convList').addEventListener('touchcancel', endSwipe, { passive: true });
  // 手機：長按對話也能改名
  let lpTimer = 0, longPressed = false;
  $('#convList').addEventListener('touchstart', (e) => {
    const c = e.target.closest('.conv'); if (!c || e.target.closest('.ren-input,[data-del],[data-ren],.acts')) return;
    lpTimer = setTimeout(() => { longPressed = true; navigator.vibrate?.(10); startRename(c.dataset.id); }, 500);
  }, { passive: true });
  for (const ev of ['touchend', 'touchmove', 'touchcancel']) $('#convList').addEventListener(ev, () => clearTimeout(lpTimer), { passive: true });
  $('#convList').addEventListener('contextmenu', (e) => { if (e.target.closest('.conv') && !e.target.closest('.ren-input')) e.preventDefault(); });
  $('#convList').onkeydown = (e) => { if (e.target.closest('.ren-input')) return; if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); convAct(e); } };
  $('#toggleSidebar').onclick = openSidebar;
  $('#scrim').onclick = closeSidebar;

  // 對話框：點背景或關閉鈕關閉
  for (const d of document.querySelectorAll('dialog.sheet')) {
    d.addEventListener('click', (e) => { if (e.target === d || e.target.closest('[data-close]')) d.close(); });
  }

  $('#openSettings').onclick = () => { closeSidebar(); openSettings(); };
  $('#saveSettings').onclick = async () => {
    const map = {};
    for (const p of Object.keys(PROVIDERS)) if (!proxyOn[p]) map[p] = $('#key_' + p).value.trim();
    map.relay = $('#relayToken').value.trim();
    Keys.setAll(map, $('#rememberKeys').checked);
    store.set('relayUrl', $('#relayUrl').value.trim().replace(/\/+$/, ''));
    await detectRelay();
    settings.autoFiles = $('#autoFiles').checked; settings.systemPrompt = $('#systemPrompt').value; settings.temperature = $('#temperature').value; saveSettings();
    $('#settings').close();
    for (const p of Object.keys(PROVIDERS)) if (hasAccess(p)) await fetchModels(p);
    renderHeader(); if (!current?.messages.length) renderMessages();
    toast('已儲存');
  };
  $('#clearAll').onclick = async () => {
    if (!confirm('確定清除所有對話、設定與 API key？此動作無法復原。')) return;
    Keys.clear(); await DB.clear(); try { localStorage.clear(); } catch {}
    location.reload();
  };
}

// ───────────────────────── 啟動 ─────────────────────────
// iOS：鍵盤開關或回彈時頁面會被整個往上推，導致頂部被狀態列蓋住。
// 用 visualViewport 的實際高度撐滿畫面，並把被推走的捲動位置拉回 0。
function fitViewport() {
  const vv = window.visualViewport;
  const fix = () => {
    document.documentElement.style.setProperty('--app-h', `${Math.round(vv ? vv.height : innerHeight)}px`);
    if (scrollY || document.documentElement.scrollTop) scrollTo(0, 0);
  };
  fix();
  (vv || window).addEventListener('resize', fix);
  if (vv) vv.addEventListener('scroll', fix);
  addEventListener('focusout', () => setTimeout(fix, 50));
  addEventListener('pageshow', fix);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) setTimeout(fix, 50); });
}

(async function init() {
  fitViewport();
  bind();
  await Promise.all([detectProxy(), detectRelay()]);
  try { convs = (await DB.all()) || []; } catch { convs = []; }
  renderConvList(); renderHeader(); renderMessages(); updateSendState();
  getModelIds(settings.provider).then(renderHeader);
  resumeRelay();
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
})();
