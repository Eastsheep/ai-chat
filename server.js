#!/usr/bin/env node
/* 本機模式：node server.js
 * - 提供網頁（http://localhost:8787）
 * - 代轉 API 請求，key 從 .env 讀取，瀏覽器完全拿不到 key
 * - 只聽 127.0.0.1，並檢查 Host / Origin，避免其他網站透過你的瀏覽器偷用這個 proxy
 * 需求：Node.js 18 以上，不需要 npm install。
 */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');

const ROOT = __dirname;

// 讀 .env（簡易版，不需要 dotenv）
function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (!m || line.trim().startsWith('#')) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (!(m[1] in process.env)) process.env[m[1]] = v;
  }
}
loadEnv(path.join(ROOT, '.env'));

const PORT = Number(process.env.PORT) || 8787;
const HOST = '127.0.0.1';
const ALLOWED_HOSTS = new Set([`localhost:${PORT}`, `127.0.0.1:${PORT}`]);

const UPSTREAM = {
  gemini: { base: 'https://generativelanguage.googleapis.com', key: process.env.GEMINI_API_KEY, header: (k) => ({ 'x-goog-api-key': k }) },
  openrouter: { base: 'https://openrouter.ai/api', key: process.env.OPENROUTER_API_KEY, header: (k) => ({ Authorization: 'Bearer ' + k, 'HTTP-Referer': 'http://localhost', 'X-Title': 'AI Chat (local)' }) },
  deepseek: { base: 'https://api.deepseek.com', key: process.env.DEEPSEEK_API_KEY, header: (k) => ({ Authorization: 'Bearer ' + k }) },
};

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json', '.txt': 'text/plain; charset=utf-8' };
const STATIC_OK = /^\/(index\.html|app\.js|style\.css|slides\.js|files\.js|sw\.js|manifest\.webmanifest|vendor\/[\w.-]+\.js|icons\/[\w.-]+\.(png|svg))$/;

function send(res, code, body, type = 'text/plain; charset=utf-8') {
  res.writeHead(code, { 'Content-Type': type, 'X-Content-Type-Options': 'nosniff' });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  // 防 DNS rebinding：Host 必須是 localhost
  if (!ALLOWED_HOSTS.has(req.headers.host)) return send(res, 403, 'Forbidden host');
  const url = new URL(req.url, `http://${req.headers.host}`);

  if (url.pathname.startsWith('/proxy/')) {
    // 防跨站：有 Origin 時必須是本機頁面
    const origin = req.headers.origin;
    if (origin && !ALLOWED_HOSTS.has(origin.replace(/^https?:\/\//, ''))) return send(res, 403, 'Forbidden origin');
    const sfs = req.headers['sec-fetch-site'];
    if (sfs && sfs !== 'same-origin' && sfs !== 'none') return send(res, 403, 'Cross-site request blocked');
    // CSRF 防護：跨站的 simple request 只能用 text/plain 之類的 content-type，要求 JSON 就擋掉
    if (req.method === 'POST' && !(req.headers['content-type'] || '').includes('application/json')) return send(res, 415, 'JSON only');

    if (url.pathname === '/proxy/health') {
      return send(res, 200, JSON.stringify({ app: 'ai-chat', gemini: !!UPSTREAM.gemini.key, openrouter: !!UPSTREAM.openrouter.key, deepseek: !!UPSTREAM.deepseek.key }), 'application/json');
    }
    const m = url.pathname.match(/^\/proxy\/(gemini|openrouter|deepseek)(\/.*)$/);
    if (!m) return send(res, 404, 'Not found');
    const up = UPSTREAM[m[1]];
    if (!up.key) return send(res, 400, JSON.stringify({ error: { message: `.env 沒有設定 ${m[1]} 的 API key` } }), 'application/json');

    const target = up.base + m[2] + url.search;
    try {
      const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : req;
      const r = await fetch(target, {
        method: req.method,
        headers: { 'Content-Type': req.headers['content-type'] || 'application/json', ...up.header(up.key) },
        body, duplex: 'half',
      });
      const headers = { 'Content-Type': r.headers.get('content-type') || 'application/octet-stream', 'Cache-Control': 'no-store' };
      res.writeHead(r.status, headers);
      if (r.body) {
        const s = Readable.fromWeb(r.body);
        req.on('close', () => s.destroy());
        s.on('error', () => res.end());
        s.pipe(res);
      } else res.end();
    } catch (e) {
      send(res, 502, JSON.stringify({ error: { message: '本機 proxy 連不到上游：' + e.message } }), 'application/json');
    }
    return;
  }

  // 靜態檔案（白名單，不會把 .env 之類的檔案送出去）
  const p = url.pathname === '/' ? '/index.html' : url.pathname;
  if (!STATIC_OK.test(p)) return send(res, 404, 'Not found');
  fs.readFile(path.join(ROOT, p), (err, data) => {
    if (err) return send(res, 404, 'Not found');
    send(res, 200, data, MIME[path.extname(p)] || 'application/octet-stream');
  });
});

server.listen(PORT, HOST, () => {
  const on = Object.entries(UPSTREAM).filter(([, v]) => v.key).map(([k]) => k);
  console.log(`AI Chat 本機模式：http://localhost:${PORT}`);
  console.log(on.length ? `已從 .env 載入：${on.join(', ')}` : '注意：.env 沒有任何 key，網頁會改用瀏覽器模式（在設定裡填 key）');
});
