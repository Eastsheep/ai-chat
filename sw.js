/* 離線殼層：只快取這個 app 自己的檔案，絕不快取 API 請求。
 * 策略：network-first，連不上網路時才用快取，所以更新會立即生效。 */
const CACHE = 'ai-chat-v14';
const SHELL = ['./', 'index.html', 'style.css', 'app.js', 'slides.js', 'files.js', 'manifest.webmanifest', 'vendor/marked.min.js', 'vendor/purify.min.js', 'icons/favicon.svg', 'icons/icon-192.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || url.pathname.includes('/proxy/')) return;
  e.respondWith(
    fetch(e.request).then((r) => {
      if (r.ok) { const copy = r.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); }
      return r;
    }).catch(() => caches.match(e.request).then((r) => r || caches.match('index.html')))
  );
});
