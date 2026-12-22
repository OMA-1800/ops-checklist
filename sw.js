// Network-first so the app is always up to date. No signal, or a signal too slow to answer in 2 seconds: the saved copy opens.
const CACHE = 'ops-checklist-v75'; // the app reads this number to know a new version is out
const SLOW = 2000;
const ASSETS = ['./', './index.html', './app.html', './sync.js?v=' + CACHE.split('-v')[1], './manifest.webmanifest', './manifest-join.webmanifest', './icons/icon-180.png', './icons/icon-192.png', './icons/icon-512.png'];
// The Firebase code for sync (versioned URLs, so they never change): cache-first.
const FIREBASE = 'https://www.gstatic.com/firebasejs/';

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(ASSETS.map(u => new Request(u, { cache: 'reload' }))))); // reload: never a 10-minute-old copy
  self.skipWaiting();
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k.startsWith('ops-checklist-') && k !== CACHE).map(k => caches.delete(k)))));
  self.clients.claim();
});

// Push notifications (new mission, morning reminder), sent by the team's Cloudflare Worker.
self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (x) { d = { body: e.data ? e.data.text() : '' }; }
  e.waitUntil(self.registration.showNotification(d.title || 'Ops Checklist', {
    body: d.body || '', tag: d.tag || undefined, icon: './icons/icon-192.png', badge: './icons/icon-192.png', data: { url: d.url || './app.html' },
  }));
});
// Tapping one opens the app (or brings it to the front).
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = new URL(e.notification.data?.url || './app.html', self.registration.scope).href;
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(ws => {
    const w = ws.find(c => c.url.startsWith(self.registration.scope));
    if (!w) return self.clients.openWindow(url);
    w.postMessage({ open: url }); // the open app switches to the notification's team
    return w.focus();
  }));
});

self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET') return;
  if (e.request.url.startsWith(FIREBASE)) {
    e.respondWith(caches.match(e.request).then(r => r || fetch(e.request).then(res => {
      const copy = res.clone();
      caches.open(CACHE).then(c => c.put(e.request, copy));
      return res;
    })));
    return;
  }
  if (new URL(e.request.url).origin !== location.origin) return;
  // no-cache: ask the server if the file changed (GitHub Pages would otherwise serve a 10-minute-old copy)
  const url = new URL(e.request.url), net = fetch(e.request.url, { cache: 'no-cache', credentials: 'same-origin' }).then(res => {
    // one saved copy per file: addresses with extra text (app.html?team=...) are not saved again
    if (res.ok && (!url.search || url.searchParams.has('v'))) { const copy = res.clone(); e.waitUntil(caches.open(CACHE).then(c => c.put(e.request, copy))); }
    return res;
  });
  e.waitUntil(net.catch(() => {}));
  const page = e.request.mode === 'navigate';
  const saved = () => caches.match(e.request, { ignoreSearch: page }); // a page opens whatever follows the "?"; sync.js must be the exact version
  e.respondWith(new Promise((done, fail) => {
    const late = setTimeout(() => saved().then(r => r && done(r)), SLOW);
    net.then(done, () => saved().then(r => r || caches.match(e.request, { ignoreSearch: true })).then(r => r || (page ? caches.match('./app.html') : null)).then(r => r ? done(r) : fail(new TypeError('offline'))))
      .finally(() => clearTimeout(late));
  }));
});
