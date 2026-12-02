// Offline cache for the app. Bump VERSION whenever you change index.html.
const VERSION = 'expo-lead-v19-3';
const SHELL = ['./', './index.html', './manifest.json', './icon-ee-192.png', './icon-ee-512.png', './logo-full.png', './logo-mark.png', './jsqr.js', './lame.min.js', './d.html', './config.js', './pricedesk.js'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSION).then(c => Promise.all(SHELL.map(u => fetch(u, { cache: 'no-store' }).then(r => c.put(u, r)))))
    .then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== VERSION && k !== 'lh-share').map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method === 'POST' && url.origin === location.origin && url.pathname.endsWith('/share-target')) {   // Android "Share ▸ Lead Hub" (call recordings)
    e.respondWith((async () => {
      try {
        const fd = await e.request.formData(), c = await caches.open('lh-share');
        for (const k of await c.keys()) await c.delete(k);
        const files = [...fd.values()].filter(v => v && typeof v === 'object' && 'size' in v).slice(0, 60);
        if (!files.length && fd.get('text')) files.push(new File([fd.get('text')], 'shared.txt', { type: 'text/plain' }));
        let i = 0;
        for (const f of files) await c.put('./__shared__/' + (i++), new Response(f, { headers: { 'Content-Type': f.type || 'application/octet-stream', 'X-Name': encodeURIComponent(f.name || 'shared'), 'X-Modified': String(f.lastModified || Date.now()) } }));
      } catch (err) {}
      return Response.redirect(new URL('./index.html?share=1', self.registration.scope).href, 303);
    })());
    return;
  }
  if (e.request.method !== 'GET' || url.origin !== location.origin) return; // never touch Google Sheet / AI calls
  e.respondWith(
    fetch(e.request, { cache: 'no-store' }).then(res => {   // always the newest version when online (skips browser cache)
      if (res.ok) { const copy = res.clone(); caches.open(VERSION).then(c => c.put(e.request, copy)); }
      return res;
    }).catch(() => caches.match(e.request, { ignoreSearch: true }).then(r => r || caches.match('./index.html')))
  );
});
