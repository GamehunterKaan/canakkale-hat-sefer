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
// Abuse guards. None of them can stop someone from spending the account's
// daily request quota (a refused request is still a request), but they keep
// the worker from multiplying traffic onto the municipality's server:
//   • Origin: only pages on ALLOWED_ORIGINS (and localhost) are answered.
//     Scripts can fake the header; this only turns away casual use.
//   • Rate limit: RATE_LIMIT_PER_MIN requests a minute per client IP, per
//     Cloudflare location, through the RATE_LIMITER binding (skipped if the
//     binding is not configured).
//   • Known lines only: the line list is read from the municipality once an
//     hour; other names are refused without asking upstream.
//   • Memory cache: each worker instance reuses a line's answer (failures
//     too) for CACHE_SECONDS and shares in-flight requests, on top of the
//     edge cache (which only works on a custom domain, not *.workers.dev).
//
// Configuration (wrangler.toml):
//   ALLOWED_ORIGINS  comma-separated origins that may use the worker;
//                    http://localhost:<any port> is always allowed for dev.
//   RATE_LIMITER     rate-limit binding ([[ratelimits]]); optional.

const UPSTREAM = 'https://ulasim.canakkale.bel.tr';
const CACHE_SECONDS = 10;
const MAX_LINES = 20;
const SLUG = /^[a-z0-9-]{1,40}$/;
const LINES_TTL_MS = 60 * 60 * 1000;    // re-read the line list hourly
const LINES_RETRY_MS = 60 * 1000;       // …or a minute after a failed read
const MEMO_MAX = 200;                    // bound on cached lines per instance
const FAIL_MS = 2000;                    // a failed line is asked again this soon
const STALE_MS = 60 * 1000;              // an older answer is served while a fresh one is fetched
const UPSTREAM_TRIES = 2;                // the upstream now and then drops a connection
const UPSTREAM_TIMEOUT_MS = 5000;        // from Cloudflare it answers in ~1-5 s (0.8 s elsewhere)

function allowedOrigin(request, env) {
  const origin = request.headers.get('Origin');
  const allowed = (env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
  return origin && (allowed.includes('*') || allowed.includes(origin) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin))
    ? origin : null;
}
function corsHeaders(origin) {
  return {
    ...(origin && { 'Access-Control-Allow-Origin': origin }),
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

const json = (body, status, headers) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers },
});

const describe = e => String(e?.message || e).slice(0, 200);

// A number from a JSON value; null, '' and other non-numbers are NaN (+null is 0).
const num = x => typeof x === 'number' ? x : typeof x === 'string' && x.trim() ? Number(x) : NaN;
const UA = { Accept: 'application/json', 'User-Agent': 'CanakkaleHatSefer-live/1.0' };

// Per-instance state. Tests pass their own through `deps.state`.
//
// It holds settled values only, never a promise still in flight: on Workers a
// request must not wait on I/O that another request started. If that other
// request is cancelled (the client gave up, the tab closed), its fetch is
// cancelled with it, the shared promise never settles, and every request
// waiting on it is killed as hung — a bare 500, with no CORS headers. Two
// requests for the same line at once may both ask upstream; that is cheap.
const newState = () => ({ memo: new Map(), lines: null, errors: new Map() });
const shared = newState();

// The municipality's line slugs, as a Set; null when never read successfully
// (then any well-formed name is let through, so live keeps working).
async function knownLines(state, now, fetchImpl) {
  const l = state.lines;
  if (l && now < l.until) return l.set;
  // Claim the re-read so concurrent requests don't each start one: until it
  // lands they use the list there is (none at all: let through). A re-read
  // that fails, or whose request is cancelled, is tried again a minute later.
  state.lines = { until: now + LINES_RETRY_MS, set: l?.set ?? null };
  const data = await fetchUpstream(`${UPSTREAM}/api/rota/ag`, fetchImpl);
  const slugs = (Array.isArray(data?.hatlar) ? data.hatlar : []).map(h => h?.slug).filter(s => typeof s === 'string' && SLUG.test(s));
  if (slugs.length) state.lines = { until: now + LINES_TTL_MS, set: new Set(slugs) };
  return state.lines.set;
}

// One line's vehicles: null when the upstream fails or answers something that
// is not its vehicle list. From Cloudflare the municipality's server is slow
// and erratic (1-5 s, sometimes nothing), so the instance keeps each line's
// last answer: under CACHE_SECONDS old it is served as is; under STALE_MS it
// is served at once while a fresh one is fetched in the background
// (ctx.waitUntil, so it finishes even if the client gives up). Only a line
// with nothing recent waits for upstream. A failure is remembered for
// FAIL_MS, and never replaces a good answer.
async function lineVehicles(slug, ctx, deps) {
  const { state = shared, now = Date.now() } = deps;
  state.errors ??= new Map();
  const hit = state.memo.get(slug);
  const age = hit ? now - hit.at : Infinity;
  if (hit?.value && age < CACHE_SECONDS * 1000) return hit.value;
  if (hit?.value && age < STALE_MS && ctx?.waitUntil) {
    if (!(hit.refreshing > now)) {
      hit.refreshing = now + UPSTREAM_TRIES * UPSTREAM_TIMEOUT_MS;   // one refresh at a time
      ctx.waitUntil(freshLine(slug, ctx, deps, state));
    }
    return hit.value;
  }
  if (!hit?.value && age < FAIL_MS) return null;
  return (await freshLine(slug, ctx, deps, state)) ?? (age < STALE_MS ? hit.value : null);
}

// Ask upstream for a line and remember what came back (settled values only).
async function freshLine(slug, ctx, deps, state) {
  let value;
  try {
    value = await fetchLine(slug, ctx, deps);
  } catch (e) {
    // Anything thrown on the way (cache, upstream body…) is this line's
    // failure, not the request's: logged for `wrangler tail`, kept for the reply.
    console.error('line', slug, e);
    state.errors.set(slug, describe(e));
    value = null;
  }
  const at = deps.now ?? Date.now(), hit = state.memo.get(slug);
  if (value) {
    state.errors.delete(slug);
    if (state.memo.size >= MEMO_MAX) state.memo.clear();
    state.memo.set(slug, { at, value });
  } else if (!hit?.value) {
    state.memo.set(slug, { at, value: null });
  } else {
    hit.refreshing = 0;                  // keep the good answer; try again next time
  }
  return value;
}

// The upstream's answer, tried again once when the connection fails, times
// out or the server errors. A 4xx is an answer, not a hiccup: not retried.
async function fetchUpstream(url, fetchImpl) {
  for (let i = 1; ; i++) {
    const ctrl = new AbortController(), timer = setTimeout(() => ctrl.abort(), UPSTREAM_TIMEOUT_MS);
    try {
      const res = await fetchImpl(url, { headers: UA, signal: ctrl.signal });
      if (res.ok) return await res.json();
      if (res.status < 500 || i >= UPSTREAM_TRIES) return null;
    } catch {
      if (i >= UPSTREAM_TRIES) return null;
    } finally { clearTimeout(timer); }
  }
}

async function fetchLine(slug, ctx, { cache = globalThis.caches?.default, fetchImpl = fetch }) {
  const url = `${UPSTREAM}/api/hatlar/${slug}/araclar`;
  const key = new Request(url);
  const hit = cache && await cache.match(key);
  if (hit) return hit.json();
  const data = await fetchUpstream(url, fetchImpl);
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
  const origin = allowedOrigin(request, env), cors = corsHeaders(origin);
  if (!origin) return json({ error: 'origin not allowed' }, 403, cors);
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  if (request.method !== 'GET' && request.method !== 'HEAD') return json({ error: 'method not allowed' }, 405, { ...cors, Allow: 'GET, HEAD, OPTIONS' });

  if (env.RATE_LIMITER) {
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    let ok = true;
    try { ok = (await env.RATE_LIMITER.limit({ key: ip })).success; } catch { /* limiter down: let it through */ }
    if (!ok) return json({ error: 'too many requests' }, 429, { ...cors, 'Retry-After': '60' });
  }

  const url = new URL(request.url);
  const { state = shared, now = Date.now(), fetchImpl = fetch } = deps;
  const cacheControl = { 'Cache-Control': `public, max-age=${CACHE_SECONDS}` };

  const one = /^\/api\/hatlar\/([^/]+)\/araclar\/?$/.exec(url.pathname);
  if (one) {
    if (!SLUG.test(one[1])) return json({ error: 'bad line' }, 400, cors);
    const known = await knownLines(state, now, fetchImpl);
    if (known && !known.has(one[1])) return json({ error: 'unknown line' }, 404, cors);
    const data = await lineVehicles(one[1], ctx, deps);
    // `now` lets the app tell how old `at` is without trusting its own clock.
    return data ? json({ ...data, now: Date.now() }, 200, { ...cors, ...cacheControl })
      : json({ error: 'upstream unavailable', ...(state.errors?.has(one[1]) && { detail: state.errors.get(one[1]) }) }, 502, cors);
  }
  if (url.pathname === '/api/araclar' || url.pathname === '/api/araclar/') {
    const slugs = [...new Set((url.searchParams.get('hatlar') || '').split(',').map(s => s.trim()).filter(Boolean))];
    if (!slugs.length || slugs.length > MAX_LINES || !slugs.every(s => SLUG.test(s)))
      return json({ error: `hatlar: 1-${MAX_LINES} line slugs, comma separated` }, 400, cors);
    // A line the worker does not know yet (the app's data may be newer than
    // its hourly list) answers null rather than failing the whole batch.
    const known = await knownLines(state, now, fetchImpl);
    const lists = await Promise.all(slugs.map(s => !known || known.has(s) ? lineVehicles(s, ctx, deps) : null));
    const errors = Object.fromEntries(slugs.filter((s, i) => lists[i] === null && state.errors?.has(s)).map(s => [s, state.errors.get(s)]));
    return json({ hatlar: Object.fromEntries(slugs.map((s, i) => [s, lists[i]])), now: Date.now(), ...(Object.keys(errors).length && { errors }) }, 200, { ...cors, ...cacheControl });
  }
  return json({ error: 'not found' }, 404, cors);
}

// Never let an exception escape: Cloudflare would answer a bare 500 without
// CORS headers, which the browser reports as a CORS failure and hides the cause.
export async function safeHandle(request, env = {}, ctx = {}, deps = {}) {
  try {
    return await handle(request, env, ctx, deps);
  } catch (e) {
    console.error('request failed', e);
    return json({ error: 'internal', detail: describe(e) }, 500, corsHeaders(allowedOrigin(request, env)));
  }
}

export default { fetch: (request, env, ctx) => safeHandle(request, env, ctx) };
