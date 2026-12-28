importScripts('/version.js');
const CACHE_NAME = `pid-analyzer-shell-v${APP_VERSION}`;
const APP_SHELL = [
  '/',
  '/index.html',
  '/styles.css',
  '/version.js',
  '/app.js',
  '/frequency.js',
  '/analysis-view.js',
  '/simulator.js',
  '/dynamic.js',
  '/dynamic-view.js',
  `/decoder-worker.js?v=${APP_VERSION}`,
  '/resonances.js',
  '/performance.js',
  '/diagnostics.js',
  '/diagnostics-view.js',
  '/filters.js',
  '/ardupilot.js',
  '/inav.js',
  '/wasm/inav-decoder.js',
  '/wasm/inav-decoder.wasm',
  '/wasm/blackbox-decoder.js',
  '/wasm/blackbox-decoder.wasm',
  '/manifest.webmanifest',
  '/icons/pid-192.png',
  '/icons/pid-512.png'
];

self.addEventListener('install', event => {
  const requests = APP_SHELL.map(path => new Request(path, { cache: 'reload' }));
  event.waitUntil(caches.open(CACHE_NAME).then(cache => cache.addAll(requests)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(key => key.startsWith('pid-analyzer-') && key !== CACHE_NAME).map(key => caches.delete(key)))).then(() => self.clients.claim()));
});

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET' || new URL(request.url).origin !== self.location.origin) return;

  // Serve HTML and scripts from the same installed release.
  const key = request.mode === 'navigate' ? '/index.html' : request;
  event.respondWith(caches.open(CACHE_NAME).then(async cache => {
    const cached = await cache.match(key);
    return cached || fetch(request);
  }));
});
