// Cloudflare Workers 용 '내 전용 중계' — Smogon 통계 주소만 대신 읽어서 돌려줍니다 (다른 주소는 거부).
// 사용법: README-자동업데이트.md 의 "내 전용 중계 만들기" 참고
const ALLOW = /^https:\/\/www\.smogon\.com\/stats\//;
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, OPTIONS', 'Access-Control-Allow-Headers': '*' };

export default {
  async fetch(request) {
    if (request.method === 'OPTIONS') return new Response(null, { headers: CORS });
    const target = new URL(request.url).searchParams.get('url') || '';
    if (!ALLOW.test(target)) return new Response('허용되지 않은 주소', { status: 403, headers: CORS });
    const r = await fetch(target, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; personal-hobby-proxy)' },
      cf: { cacheTtl: 3600, cacheEverything: true },   // 한 시간은 Cloudflare가 기억해 둠 → Smogon에 부담 적음
    });
    const h = new Headers(r.headers);
    Object.keys(CORS).forEach(k => h.set(k, CORS[k]));
    h.set('Cache-Control', 'public, max-age=3600');
    return new Response(r.body, { status: r.status, headers: h });
  },
};
