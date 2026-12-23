// Кэширует только оболочку приложения, чтобы иконка на экране «Домой»
// открывалась и без сети. Запросы к YouTube и Google не перехватываются.
const CACHE = 'wavetube-shell-v2';
const SHELL = [
  '/',
  '/styles.css',
  '/manifest.json',
  '/js/app.js',
  '/js/palette.js',
  '/js/storage.js',
  '/js/tracks.js',
  '/js/youtube.js',
  '/icons/icon.svg',
  '/icons/icon-192.png',
  '/icons/apple-touch-icon.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

// Сначала сеть, при её отсутствии — кэш: обновления видны сразу после деплоя.
self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin) return;
  if (request.mode !== 'navigate' && !SHELL.includes(url.pathname)) return;

  const key = request.mode === 'navigate' ? '/' : url.pathname;
  event.respondWith(
    fetch(request)
      .then((response) => {
        const cacheable = response.ok && !response.redirected && (key !== '/' || url.pathname === '/');
        if (cacheable) {
          const copy = response.clone();
          event.waitUntil(caches.open(CACHE).then((cache) => cache.put(key, copy)));
        }
        return response;
      })
      .catch(async () => (await caches.match(key)) || Response.error())
  );
});
