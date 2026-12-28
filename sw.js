/* ClinicOS Service Worker — lightweight app-shell caching (NEVER caches Supabase API or /admin) */
const CACHE_NAME = 'clinicos-shell-v1';
const APP_SHELL = [
  './',
  './app/',
  './owner/',
  './manifest.webmanifest',
  './pwa-install.js',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './icons/apple-touch-icon.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') self.skipWaiting();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  let url;
  try {
    url = new URL(req.url);
  } catch {
    return;
  }

  // Only handle same-origin HTTP(S) requests; NEVER intercept Supabase or CDNs
  if (url.origin !== self.location.origin) return;

  // Never cache Super Admin console or live runtime config
  const p = url.pathname;
  if (p.includes('/admin') || p.endsWith('/admin.html') || p.endsWith('/supabase-config.js')) {
    return;
  }

  // Cache-first for static image icons
  if (p.includes('/icons/')) {
    event.respondWith(
      caches.match(req).then((cached) =>
        cached || fetch(req).then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((c) => c.put(req, copy));
          }
          return res;
        })
      )
    );
    return;
  }

  // Network-first with offline cache fallback for HTML, JS, CSS, manifest
  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.ok && res.type === 'basic') {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((c) => c.put(req, copy));
        }
        return res;
      })
      .catch(async () => {
        const hit = await caches.match(req, { ignoreSearch: true });
        if (hit) return hit;
        if (req.mode === 'navigate') {
          if (p.includes('/owner')) return caches.match('./owner/');
          if (p.includes('/app')) return caches.match('./app/');
          return caches.match('./');
        }
        return new Response('Offline — please reconnect to sync ClinicOS.', {
          status: 503,
          headers: { 'Content-Type': 'text/plain; charset=utf-8' }
        });
      })
  );
});
