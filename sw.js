// Offline cache for the app. Bump VERSION whenever you change index.html.
const VERSION = 'expo-lead-v14-1';
const SHELL = ['./', './index.html', './manifest.json', './icon-ee-192.png', './icon-ee-512.png', './logo-full.png', './logo-mark.png', './jsqr.js', './lame.min.js'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSION).then(c => Promise.all(SHELL.map(u => fetch(u, { cache: 'no-store' }).then(r => c.put(u, r)))))
    .then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== VERSION).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return; // never touch Google Sheet / AI calls
  e.respondWith(
    fetch(e.request, { cache: 'no-store' }).then(res => {   // always the newest version when online (skips browser cache)
      if (res.ok) { const copy = res.clone(); caches.open(VERSION).then(c => c.put(e.request, copy)); }
      return res;
    }).catch(() => caches.match(e.request, { ignoreSearch: true }).then(r => r || caches.match('./index.html')))
  );
});
