// 앱처럼 설치(홈 화면 추가)되도록 하는 최소 서비스 워커. 캐시는 하지 않아서 업데이트는 항상 바로 반영돼요.
self.addEventListener('install', function () { self.skipWaiting(); });
self.addEventListener('activate', function (e) { e.waitUntil(self.clients.claim()); });
self.addEventListener('fetch', function (e) {
  if (e.request.mode === 'navigate') {
    e.respondWith(fetch(e.request).catch(function () { return new Response('인터넷 연결을 확인해 주세요.', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } }); }));
  }
});
