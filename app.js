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
    defaultModel: 'gemini-2.5-flash',
    imageModel: 'gemini-2.5-flash-image',
    fallbackModels: ['gemini-2.5-flash', 'gemini-2.5-pro', 'gemini-2.5-flash-lite', 'gemini-2.5-flash-image', 'imagen-4.0-generate-001'],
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
  clear() { for (const p of Object.keys(PROVIDERS)) { try { sessionStorage.removeItem('key_' + p); localStorage.removeItem('key_' + p); } catch {} } },
};
const hasAccess = (p) => proxyOn[p] || !!Keys.get(p);
const apiBase = (p) => (proxyOn[p] ? PROVIDERS[p].proxy : PROVIDERS[p].direct);
const apiHeaders = (p) => (proxyOn[p] ? {} : PROVIDERS[p].auth(Keys.get(p)));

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
    return { vision: !imagen, pdf: !imagen, search: !imagen, imageOut: imagen || id.includes('image'), imagen };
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
        .filter((x) => !/embedding|aqa|tts|native-audio|live|robotics|computer-use/.test(x));
    } else if (p === 'openrouter') {
      const r = await fetch(apiBase(p) + '/v1/models', { headers: apiHeaders(p) });
      if (!r.ok) throw new Error(r.status);
      const j = await r.json();
      const meta = {};
      for (const x of j.data || []) {
        const a = x.architecture || {};
        meta[x.id] = { in: a.input_modalities || ['text'], out: a.output_modalities || ['text'], name: x.name };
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

async function loadModelList(force) {
  const p = settings.provider;
  let ids = !force && store.get('models_' + p, null);
  if (!ids) ids = await fetchModels(p);
  const dl = $('#modelList'); dl.innerHTML = '';
  for (const id of ids) {
    const o = document.createElement('option'); o.value = id;
    const meta = p === 'openrouter' && modelMeta.openrouter[id];
    if (meta && meta.name) o.label = meta.name;
    dl.appendChild(o);
  }
  return ids;
}

function currentModel() { return settings.models[settings.provider] || PROVIDERS[settings.provider].defaultModel; }

function renderCaps() {
  const p = settings.provider, m = currentModel(), c = caps(p, m);
  const ws = $('#webSearch');
  ws.disabled = !c.search; ws.checked = c.search && settings.webSearch;
  $('#imageMode').disabled = !PROVIDERS[p].imageModel;
  $('#imageMode').classList.toggle('on', c.imageOut);
  const parts = [];
  if (!hasAccess(p)) parts.push(`<span class="warn">尚未設定 ${PROVIDERS[p].label} 的 API key，請到「設定」填入，或用本機模式。</span>`);
  parts.push(c.vision ? '可讀圖片' : '<span class="warn">不支援圖片</span>');
  parts.push(c.pdf ? '可讀 PDF' : 'PDF 會先在瀏覽器轉成文字');
  parts.push(c.search ? '可連網' : '<span class="warn">不支援連網</span>');
  if (c.imageOut) parts.push('🎨 生圖模型');
  $('#capsBar').innerHTML = parts.join(' · ');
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

async function addFiles(files) {
  for (const f of files) {
    try { pending.push(await fileToPart(f)); } catch (e) { toast(e.message); }
  }
  renderPending();
}

function chipHTML(a, i, removable) {
  const icon = a.kind === 'image' ? `<img src="data:${a.mime};base64,${a.data}" alt="">` : a.kind === 'pdf' ? '📄' : '📝';
  return `<span class="chip">${icon}<span class="n" title="${esc(a.name)}">${esc(a.name)}</span>${removable ? `<button data-rm="${i}" title="移除">✕</button>` : ''}</span>`;
}
function renderPending() { $('#attachments').innerHTML = pending.map((a, i) => chipHTML(a, i, true)).join(''); }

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
  if (settings.systemPrompt) out.push({ role: 'system', content: settings.systemPrompt });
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
  const base = apiBase('gemini'), headers = { 'Content-Type': 'application/json', ...apiHeaders('gemini') };
  if (c.imagen) {
    const prompt = [...msgs].reverse().find((m) => m.role === 'user')?.text || '';
    const r = await ensureOk(await fetch(`${base}/v1beta/models/${encodeURIComponent(model)}:predict`, {
      method: 'POST', headers, signal, body: JSON.stringify({ instances: [{ prompt }], parameters: { sampleCount: 1 } }),
    }));
    const j = await r.json();
    for (const pr of j.predictions || []) if (pr.bytesBase64Encoded) out.images.push({ mime: pr.mimeType || 'image/png', data: pr.bytesBase64Encoded });
    if (!out.images.length) out.text = '沒有產生圖片（可能被安全過濾擋下）。';
    out.update(); return;
  }
  const body = { contents: toGeminiContents(msgs), generationConfig: {} };
  if (settings.systemPrompt) body.systemInstruction = { parts: [{ text: settings.systemPrompt }] };
  if (settings.temperature !== '') body.generationConfig.temperature = Number(settings.temperature);
  if (c.imageOut) body.generationConfig.responseModalities = ['TEXT', 'IMAGE'];
  if (settings.webSearch && c.search) body.tools = [{ google_search: {} }];

  const r = await ensureOk(await fetch(`${base}/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`, {
    method: 'POST', headers, signal, body: JSON.stringify(body),
  }));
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

async function callOpenAICompat(p, model, msgs, c, out, signal) {
  const url = apiBase(p) + (p === 'openrouter' ? '/v1/chat/completions' : '/chat/completions');
  const body = { model, messages: await toOpenAIMessages(msgs, p, c), stream: true };
  if (settings.temperature !== '' && model !== 'deepseek-reasoner') body.temperature = Number(settings.temperature);
  if (p === 'openrouter') {
    if (settings.webSearch && c.search) body.plugins = [{ id: 'web' }];
    if (c.imageOut) body.modalities = ['image', 'text'];
    if (msgs.some((m) => (m.attachments || []).some((a) => a.kind === 'pdf'))) {
      body.plugins = [...(body.plugins || []), { id: 'file-parser', pdf: { engine: 'pdf-text' } }];
    }
  }
  const r = await ensureOk(await fetch(url, {
    method: 'POST', signal, headers: { 'Content-Type': 'application/json', ...apiHeaders(p) }, body: JSON.stringify(body),
  }));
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
    }
    for (const an of d.annotations || []) if (an.type === 'url_citation') out.addSource(an.url_citation?.url, an.url_citation?.title);
    if (ev.usage) out.usage = ev.usage;
    out.update();
  }
}

// ───────────────────────── 送出 ─────────────────────────
async function send() {
  if (controller) return;
  const text = $('#input').value.trim();
  if (!text && !pending.length) return;
  const p = settings.provider, model = currentModel().trim(), c = caps(p, model);
  if (!hasAccess(p)) { openSettings(); toast(`請先設定 ${PROVIDERS[p].label} 的 API key`); return; }
  if (!model) { toast('請先選擇模型'); return; }

  if (!current) newConversation();
  current.messages.push({ id: uid(), role: 'user', text, attachments: pending, ts: Date.now() });
  if (!current.title || current.title === '新對話') current.title = (text || pending[0]?.name || '新對話').slice(0, 40);
  pending = []; renderPending();
  $('#input').value = ''; autoGrow();

  const msg = { id: uid(), role: 'assistant', provider: p, model, text: '', reasoning: '', images: [], sources: [], ts: Date.now() };
  current.messages.push(msg);
  renderMessages();
  const el = document.querySelector(`[data-id="${msg.id}"]`);

  let raf = 0;
  const out = Object.assign(msg, {
    addSource(url, title) { if (url && !msg.sources.some((s) => s.url === url)) msg.sources.push({ url, title: title || url }); },
    update() { if (!raf) raf = requestAnimationFrame(() => { raf = 0; paintAssistant(el, msg, true); scrollDown(); }); },
  });

  controller = new AbortController(); setBusy(true);
  const history = current.messages.slice(0, -1);
  try {
    if (p === 'gemini') await callGemini(model, history, c, out, controller.signal);
    else await callOpenAICompat(p, model, history, c, out, controller.signal);
    if (!msg.text && !msg.images.length && !msg.reasoning) msg.text = '（模型沒有回傳內容）';
  } catch (e) {
    if (e.name === 'AbortError') msg.text += '\n\n_（已停止）_';
    else msg.error = friendlyError(e, p);
  } finally {
    delete msg.addSource; delete msg.update;
    controller = null; setBusy(false);
    cancelAnimationFrame(raf); paintAssistant(el, msg, false); scrollDown();
    current.updated = Date.now();
    await persist(current); renderConvList();
  }
}

function friendlyError(e, p) {
  const m = String(e.message || e);
  if (e instanceof TypeError && /fetch|network|Load failed/i.test(m)) {
    return `連線失敗：${m}\n可能是瀏覽器的 CORS 限制（${PROVIDERS[p].label} 不允許網頁直接呼叫）或網路問題。請改用本機模式：在專案資料夾執行 node server.js，再開 http://localhost:8787。`;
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
  return html;
}

function paintAssistant(el, m, streaming) {
  if (!el) return;
  const b = el.querySelector('.bubble');
  let h = '';
  if (m.reasoning) h += `<details class="reason"${streaming && !m.text ? ' open' : ''}><summary>思考過程</summary><div>${esc(m.reasoning)}</div></details>`;
  h += `<div class="mdbody${streaming ? ' cursor' : ''}">${md(m.text)}</div>`;
  m.images.forEach((im, i) => {
    const src = `data:${im.mime};base64,${im.data}`;
    h += `<img class="gen" src="${src}" alt="生成圖片 ${i + 1}"><a class="dl" href="${src}" download="image-${m.id}-${i + 1}.${(im.mime.split('/')[1] || 'png').replace('jpeg', 'jpg')}">下載圖片</a>`;
  });
  if (m.sources?.length) {
    h += `<div class="sources">🔎 參考來源${m.queries ? `（搜尋：${esc(m.queries.join('、'))}）` : ''}<ol>` +
      m.sources.map((s) => `<li><a href="${esc(s.url)}" target="_blank" rel="noopener noreferrer">${esc(s.title)}</a></li>`).join('') + '</ol></div>';
  }
  if (m.error) h += `<div class="err">⚠️ ${esc(m.error)}</div>`;
  b.innerHTML = h;
  if (!streaming) addCopyButtons(b);
}

function addCopyButtons(root) {
  root.querySelectorAll('pre').forEach((pre) => {
    const btn = document.createElement('button'); btn.className = 'copy'; btn.textContent = '複製';
    btn.onclick = () => { navigator.clipboard.writeText(pre.innerText.replace(/複製$/, '')).then(() => { btn.textContent = '已複製'; setTimeout(() => (btn.textContent = '複製'), 1200); }); };
    pre.appendChild(btn);
  });
  root.querySelectorAll('a[href]').forEach((a) => { a.target = '_blank'; a.rel = 'noopener noreferrer'; });
}

function renderMessages() {
  const box = $('#messages');
  if (!current || !current.messages.length) {
    box.innerHTML = `<div class="empty"><h1>有什麼想問的？</h1><p>上方選供應商與模型；📎 可上傳文字、圖片、PDF、Word、Excel；🌐 開連網搜尋；🎨 切到生圖模型。</p></div>`;
    return;
  }
  box.innerHTML = current.messages.map((m) => {
    if (m.role === 'user') {
      return `<div class="msg user" data-id="${m.id}"><div class="bubble">${esc(m.text)}${m.attachments?.length ? `<div class="chips">${m.attachments.map((a) => chipHTML(a)).join('')}</div>` : ''}</div></div>`;
    }
    return `<div class="msg assistant" data-id="${m.id}"><div class="meta">${esc(PROVIDERS[m.provider]?.label || m.provider)} · ${esc(m.model)}</div><div class="bubble"></div></div>`;
  }).join('');
  for (const m of current.messages) if (m.role === 'assistant') paintAssistant(box.querySelector(`[data-id="${m.id}"]`), m, false);
  scrollDown();
}

function renderConvList() {
  const ul = $('#convList');
  const list = [...convs].sort((a, b) => (b.updated || 0) - (a.updated || 0));
  ul.innerHTML = list.map((c) => `<li data-id="${c.id}" class="${current && c.id === current.id ? 'active' : ''}"><span class="t">${esc(c.title || '新對話')}</span><button class="del" data-del="${c.id}" title="刪除">🗑</button></li>`).join('');
}

function scrollDown() { const b = $('#messages'); b.scrollTop = b.scrollHeight; }
function setBusy(on) { $('#send').hidden = on; $('#stop').hidden = !on; }
function autoGrow() { const t = $('#input'); t.style.height = 'auto'; t.style.height = Math.min(t.scrollHeight, window.innerHeight * 0.4) + 'px'; }
let toastTimer;
function toast(msg) {
  let t = $('#toast');
  if (!t) { t = document.createElement('div'); t.id = 'toast'; document.body.appendChild(t);
    Object.assign(t.style, { position: 'fixed', bottom: '90px', left: '50%', transform: 'translateX(-50%)', background: 'var(--text)', color: 'var(--bg)', padding: '8px 14px', borderRadius: '8px', fontSize: '14px', zIndex: 99, maxWidth: '90vw' }); }
  t.textContent = msg; t.hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => (t.hidden = true), 4000);
}

// ───────────────────────── 對話管理 ─────────────────────────
function newConversation() {
  current = { id: uid(), title: '新對話', messages: [], created: Date.now(), updated: Date.now() };
  convs.push(current); renderConvList(); renderMessages();
}
function selectConversation(id) {
  current = convs.find((c) => c.id === id) || null; renderConvList(); renderMessages();
  $('#sidebar').classList.remove('open');
}
async function deleteConversation(id) {
  convs = convs.filter((c) => c.id !== id); await DB.del(id);
  if (current && current.id === id) current = null;
  renderConvList(); renderMessages();
}

// ───────────────────────── 設定 ─────────────────────────
function openSettings() {
  for (const p of Object.keys(PROVIDERS)) {
    const inp = $('#key_' + p); inp.value = Keys.get(p);
    inp.disabled = proxyOn[p]; inp.placeholder = proxyOn[p] ? '已由本機 .env 提供' : inp.placeholder;
  }
  $('#rememberKeys').checked = store.get('rememberKeys', false);
  $('#systemPrompt').value = settings.systemPrompt;
  $('#temperature').value = settings.temperature;
  $('#settings').showModal();
}

async function detectProxy() {
  try {
    const r = await fetch('/proxy/health', { cache: 'no-store' });
    if (r.ok) { const j = await r.json(); if (j && j.app === 'ai-chat') proxyOn = { gemini: !!j.gemini, openrouter: !!j.openrouter, deepseek: !!j.deepseek }; }
  } catch {}
  const any = Object.values(proxyOn).some(Boolean);
  const b = $('#modeBadge');
  b.textContent = any ? `本機模式：${Object.keys(proxyOn).filter((k) => proxyOn[k]).map((k) => PROVIDERS[k].label).join('、')} 由 .env 提供` : '瀏覽器模式：key 存在此瀏覽器';
  b.classList.toggle('ok', any);
  $('#proxyInfo').textContent = any
    ? '已偵測到本機 server.js。.env 有設定的供應商不需要在這裡填 key，key 不會進到瀏覽器。'
    : '目前是瀏覽器模式。若想讓 key 完全不進瀏覽器，請在專案資料夾執行 node server.js 並開 http://localhost:8787。';
}

// ───────────────────────── 事件 ─────────────────────────
function bind() {
  $('#provider').value = settings.provider;
  $('#model').value = currentModel();
  $('#provider').onchange = async () => {
    settings.provider = $('#provider').value; saveSettings();
    $('#model').value = currentModel(); renderCaps(); await loadModelList(); renderCaps();
  };
  $('#model').onchange = $('#model').oninput = () => { settings.models[settings.provider] = $('#model').value.trim(); saveSettings(); renderCaps(); };
  $('#refreshModels').onclick = async () => { await loadModelList(true); renderCaps(); toast('模型清單已更新'); };
  $('#webSearch').onchange = () => { settings.webSearch = $('#webSearch').checked; saveSettings(); };
  $('#imageMode').onclick = async () => {
    const p = settings.provider;
    if (caps(p, currentModel()).imageOut) { // 已在生圖模型 → 切回預設聊天模型
      settings.models[p] = store.get('lastChat_' + p, PROVIDERS[p].defaultModel);
    } else {
      store.set('lastChat_' + p, currentModel());
      const ids = store.get('models_' + p, []);
      const cands = ids.filter((id) => caps(p, id).imageOut && !caps(p, id).imagen);
      settings.models[p] = cands.find((id) => id === PROVIDERS[p].imageModel) || cands.find((id) => /flash/.test(id)) || cands[0] || PROVIDERS[p].imageModel;
    }
    saveSettings(); $('#model').value = currentModel(); renderCaps();
  };

  $('#send').onclick = send;
  $('#stop').onclick = () => controller && controller.abort();
  const input = $('#input');
  input.addEventListener('input', autoGrow);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); send(); }
  });
  input.addEventListener('paste', (e) => {
    const files = [...(e.clipboardData?.files || [])];
    if (files.length) { e.preventDefault(); addFiles(files); }
  });
  $('#fileInput').onchange = (e) => { addFiles([...e.target.files]); e.target.value = ''; };
  $('#attachments').onclick = (e) => { const i = e.target.dataset.rm; if (i != null) { pending.splice(+i, 1); renderPending(); } };

  let dragDepth = 0;
  addEventListener('dragenter', (e) => { if (e.dataTransfer?.types.includes('Files')) { dragDepth++; document.body.classList.add('dragging'); } });
  addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; document.body.classList.remove('dragging'); } });
  addEventListener('dragover', (e) => e.preventDefault());
  addEventListener('drop', (e) => { e.preventDefault(); dragDepth = 0; document.body.classList.remove('dragging'); if (e.dataTransfer?.files.length) addFiles([...e.dataTransfer.files]); });

  $('#newChat').onclick = () => { newConversation(); $('#sidebar').classList.remove('open'); input.focus(); };
  $('#convList').onclick = (e) => {
    const del = e.target.dataset.del;
    if (del) { if (confirm('刪除這個對話？')) deleteConversation(del); return; }
    const li = e.target.closest('li'); if (li) selectConversation(li.dataset.id);
  };
  $('#toggleSidebar').onclick = () => $('#sidebar').classList.toggle('open');

  $('#openSettings').onclick = openSettings;
  $('#saveSettings').onclick = async () => {
    const map = {};
    for (const p of Object.keys(PROVIDERS)) if (!proxyOn[p]) map[p] = $('#key_' + p).value.trim();
    Keys.setAll(map, $('#rememberKeys').checked);
    settings.systemPrompt = $('#systemPrompt').value; settings.temperature = $('#temperature').value; saveSettings();
    $('#settings').close(); renderCaps(); await loadModelList(true); renderCaps(); toast('已儲存');
  };
  $('#clearAll').onclick = async () => {
    if (!confirm('確定清除所有對話、設定與 API key？此動作無法復原。')) return;
    Keys.clear(); await DB.clear(); try { localStorage.clear(); } catch {}
    location.reload();
  };
}

// ───────────────────────── 啟動 ─────────────────────────
(async function init() {
  bind();
  await detectProxy();
  try { convs = (await DB.all()) || []; } catch { convs = []; }
  renderConvList(); renderMessages(); renderCaps();
  await loadModelList(); renderCaps();
  if (!Object.keys(PROVIDERS).some(hasAccess)) openSettings();
})();
