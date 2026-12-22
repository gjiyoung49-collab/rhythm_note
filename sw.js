/* 리듬 노트 V3 Service Worker */
const CACHE_NAME = 'rhythm-note-v3-shell-20261222';
const CORE_ASSETS = [
  './index.html',
  './partner.html',
  './manifest.json',
  './manifest-partner.json',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './icons/apple-touch-icon.png',
  './icons/partner-192.png',
  './icons/partner-512.png',
  './icons/partner-apple-touch-icon.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(CORE_ASSETS))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys
          .filter((k) => k !== CACHE_NAME)
          .map((k) => caches.delete(k))
      ))
      .then(() => self.clients.claim())
  );
});

function isExternalSyncRequest(url) {
  return (
    url.hostname === 'script.google.com' ||
    url.hostname === 'script.googleusercontent.com'
  );
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);

  // Google Apps Script API 호출은 절대 캐시하지 않음 (최신 상태 보장 및 키 비보관)
  if (isExternalSyncRequest(url)) return;

  // 동일 출처 HTML 내비게이션: partner.html과 index.html 절대 혼선 금지
  if (req.mode === 'navigate' && url.origin === self.location.origin) {
    const isPartner = url.pathname.endsWith('/partner.html') || url.pathname === '/partner.html';
    const fallbackPath = isPartner ? './partner.html' : './index.html';

    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res && res.status === 200) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(fallbackPath, copy));
          }
          return res;
        })
        .catch(() => caches.match(fallbackPath))
    );
    return;
  }

  // 정적 자산: Cache-first + 백그라운드 갱신
  if (url.origin === self.location.origin) {
    event.respondWith(
      caches.match(req, { ignoreSearch: true }).then((cached) => {
        const networkFetch = fetch(req)
          .then((res) => {
            if (res && res.status === 200 && res.type === 'basic') {
              const copy = res.clone();
              caches.open(CACHE_NAME).then((cache) => cache.put(req, copy));
            }
            return res;
          })
          .catch(() => cached);
        return cached || networkFetch;
      })
    );
  }
});
