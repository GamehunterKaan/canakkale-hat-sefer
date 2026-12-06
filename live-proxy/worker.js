// Live bus positions for the app, from the municipality's API.
//
// ulasim.canakkale.bel.tr/api/hatlar/<line>/araclar answers browsers that open
// it, but sends no CORS headers, so a page on another site cannot read it.
// This Cloudflare Worker relays exactly that endpoint and nothing else, adds
// the CORS headers, and caches each line's answer for CACHE_SECONDS so
// everyone watching a line shares one upstream request.
//
//   GET /api/hatlar/<slug>/araclar        one line, the upstream JSON as is
//   GET /api/araclar?hatlar=c1,c960,…      up to MAX_LINES lines in one request:
//                                          { hatlar: { c1: {…} | null, … } }
//
// Configuration (wrangler.toml [vars]):
//   ALLOWED_ORIGINS  comma-separated origins that may read the answers;
//                    http://localhost:<any port> is always allowed for dev.

const UPSTREAM = 'https://ulasim.canakkale.bel.tr';
const CACHE_SECONDS = 10;
const MAX_LINES = 20;
const SLUG = /^[a-z0-9-]{1,40}$/;

function corsHeaders(request, env) {
  const origin = request.headers.get('Origin');
  const allowed = (env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
  const ok = origin && (allowed.includes('*') || allowed.includes(origin) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin));
  return {
    ...(ok && { 'Access-Control-Allow-Origin': origin }),
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

const json = (body, status, headers) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers },
});

// A number from a JSON value; null, '' and other non-numbers are NaN (+null is 0).
const num = x => typeof x === 'number' ? x : typeof x === 'string' && x.trim() ? Number(x) : NaN;

// One line's vehicles: from the edge cache, else upstream. null when the
// upstream fails or answers something that is not its vehicle list.
async function lineVehicles(slug, ctx, { cache = globalThis.caches?.default, fetchImpl = fetch } = {}) {
  const url = `${UPSTREAM}/api/hatlar/${slug}/araclar`;
  const key = new Request(url);
  const hit = cache && await cache.match(key);
  if (hit) return hit.json();
  let data;
  try {
    const res = await fetchImpl(url, { headers: { Accept: 'application/json', 'User-Agent': 'CanakkaleHatSefer-live/1.0' } });
    if (!res.ok) return null;
    data = await res.json();
  } catch { return null; }
  if (!Array.isArray(data?.araclar)) return null;
  // Keep only what the app reads.
  const body = { araclar: data.araclar.filter(a => a && Number.isFinite(num(a.lat)) && Number.isFinite(num(a.lng))).map(a => ({
    id: String(a.id ?? ''), yon: String(a.yon ?? ''), lat: num(a.lat), lng: num(a.lng),
    aci: Number.isFinite(num(a.aci)) ? num(a.aci) : 0, engelli: !!a.engelli, isaretli: !!a.isaretli,
  })), at: Date.now() };
  if (cache) {
    const stored = new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${CACHE_SECONDS}` } });
    const put = cache.put(key, stored);
    if (ctx?.waitUntil) ctx.waitUntil(put); else await put;
  }
  return body;
}

export async function handle(request, env = {}, ctx = {}, deps = {}) {
  const cors = corsHeaders(request, env);
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  if (request.method !== 'GET' && request.method !== 'HEAD') return json({ error: 'method not allowed' }, 405, { ...cors, Allow: 'GET, HEAD, OPTIONS' });
  const url = new URL(request.url);
  const cacheControl = { 'Cache-Control': `public, max-age=${CACHE_SECONDS}` };

  const one = /^\/api\/hatlar\/([^/]+)\/araclar\/?$/.exec(url.pathname);
  if (one) {
    if (!SLUG.test(one[1])) return json({ error: 'bad line' }, 400, cors);
    const data = await lineVehicles(one[1], ctx, deps);
    return data ? json(data, 200, { ...cors, ...cacheControl }) : json({ error: 'upstream unavailable' }, 502, cors);
  }
  if (url.pathname === '/api/araclar' || url.pathname === '/api/araclar/') {
    const slugs = [...new Set((url.searchParams.get('hatlar') || '').split(',').map(s => s.trim()).filter(Boolean))];
    if (!slugs.length || slugs.length > MAX_LINES || !slugs.every(s => SLUG.test(s)))
      return json({ error: `hatlar: 1-${MAX_LINES} line slugs, comma separated` }, 400, cors);
    const lists = await Promise.all(slugs.map(s => lineVehicles(s, ctx, deps)));
    return json({ hatlar: Object.fromEntries(slugs.map((s, i) => [s, lists[i]])) }, 200, { ...cors, ...cacheControl });
  }
  return json({ error: 'not found' }, 404, cors);
}

export default { fetch: (request, env, ctx) => handle(request, env, ctx) };
