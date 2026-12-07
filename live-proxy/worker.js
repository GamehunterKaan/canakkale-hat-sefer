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
// From Cloudflare the municipality's server either answers in ~1-2 s or not
// at all (a request hangs; a new one then answers). So a request that has
// not answered in UPSTREAM_HEDGE_MS gets company rather than a long wait.
const UPSTREAM_TRIES = 3;                // requests per fetch, at most
const UPSTREAM_HEDGE_MS = 1500;          // start the next one if none has answered by then
const UPSTREAM_DEADLINE_MS = 6000;       // give up altogether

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
//
// A request never waits for the municipality's list: from Cloudflare it can
// take seconds, and the first request of an instance used to time out in
// the app waiting for list + vehicles. With nothing in this instance, the
// list comes from the location's edge cache (another instance read it), or
// the request is let through while the list is read in the background.
async function knownLines(state, now, ctx, deps) {
  const l = state.lines;
  if (l && now < l.until) return l.set;
  // Claim the re-read so concurrent requests don't each start one: until it
  // lands they use the list there is (none at all: let through). A re-read
  // that fails, or whose request is cancelled, is tried again a minute later.
  state.lines = { until: now + LINES_RETRY_MS, set: l?.set ?? null };
  if (!l?.set) {
    const cached = await edgeLinesGet(deps);
    if (cached) return (state.lines = { until: now + LINES_TTL_MS, set: cached }).set;
  }
  const read = readLines(state, now, ctx, deps);
  if (ctx?.waitUntil) ctx.waitUntil(read); else await read;
  return state.lines.set;
}

async function readLines(state, now, ctx, deps) {
  const { cache = globalThis.caches?.default, fetchImpl = fetch } = deps;
  const data = await fetchUpstream(`${UPSTREAM}/api/rota/ag`, fetchImpl);
  const slugs = (Array.isArray(data?.hatlar) ? data.hatlar : []).map(h => h?.slug).filter(s => typeof s === 'string' && SLUG.test(s));
  if (!slugs.length) return;
  state.lines = { until: now + LINES_TTL_MS, set: new Set(slugs) };
  if (cache) {
    try {
      await cache.put(LINES_KEY(), new Response(JSON.stringify(slugs), { headers: { 'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${LINES_TTL_MS / 1000}` } }));
    } catch (e) { console.error('edge cache write lines', e); }
  }
}

const LINES_KEY = () => new Request(`${UPSTREAM}/api/rota/ag?slugs`);
async function edgeLinesGet({ cache = globalThis.caches?.default }) {
  if (!cache) return null;
  try {
    const res = await cache.match(LINES_KEY());
    const slugs = res && await res.json();
    return Array.isArray(slugs) && slugs.length ? new Set(slugs.filter(s => typeof s === 'string' && SLUG.test(s))) : null;
  } catch (e) {
    console.error('edge cache read lines', e);
    return null;
  }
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
  let hit = state.memo.get(slug);
  // Not fresh here: another instance at this Cloudflare location may have a
  // newer answer in the edge cache (custom domains only).
  if (!(hit?.value && now - hit.at < CACHE_SECONDS * 1000)) {
    const edge = await edgeGet(slug, deps);
    if (edge && !(hit?.value && hit.at >= edge.at)) state.memo.set(slug, hit = { at: edge.at, value: edge });
  }
  const age = hit ? now - hit.at : Infinity;
  if (hit?.value && age < CACHE_SECONDS * 1000) return hit.value;
  if (hit?.value && age < STALE_MS && ctx?.waitUntil) {
    if (!(hit.refreshing > now)) {
      hit.refreshing = now + UPSTREAM_DEADLINE_MS;                   // one refresh at a time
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
    // Anything thrown on the way is this line's failure, not the request's:
    // logged for `wrangler tail` / Workers Logs, kept for the reply.
    console.error('line', slug, e);
    state.errors.set(slug, describe(e));
    value = null;
  }
  const hit = state.memo.get(slug);
  if (value) {
    state.errors.delete(slug);
    if (state.memo.size >= MEMO_MAX) state.memo.clear();
    state.memo.set(slug, { at: value.at, value });
  } else if (!hit?.value) {
    state.memo.set(slug, { at: deps.now ?? Date.now(), value: null });
  } else {
    hit.refreshing = 0;                  // keep the good answer; try again next time
  }
  return value;
}

// The upstream's JSON, or null. Requests are hedged: one that has not
// answered within UPSTREAM_HEDGE_MS, or that failed (connection error, 5xx,
// unreadable body), gets another one started, up to UPSTREAM_TRIES; the first
// good answer wins and the rest are cancelled. A 4xx is an answer: null.
function fetchUpstream(url, fetchImpl) {
  return new Promise(resolve => {
    const ctrls = [];
    let started = 0, failed = 0, done = false, hedge = null;
    const finish = value => {
      if (done) return;
      done = true;
      clearTimeout(hedge); clearTimeout(deadline);
      for (const c of ctrls) c.abort();
      resolve(value);
    };
    // Why each request that did not win ended, for Workers Logs.
    const t0 = Date.now(), why = [];
    const deadline = setTimeout(() => {
      if (!done) console.warn('upstream gave up', url, `${UPSTREAM_DEADLINE_MS} ms`, why.join('; ') || 'all requests hung');
      finish(null);
    }, UPSTREAM_DEADLINE_MS);
    const launch = () => {
      if (done || started >= UPSTREAM_TRIES) return;
      started++;
      const ctrl = new AbortController();
      ctrls.push(ctrl);
      clearTimeout(hedge);
      hedge = setTimeout(launch, UPSTREAM_HEDGE_MS);
      (async () => {
        try {
          const res = await fetchImpl(url, { headers: UA, signal: ctrl.signal });
          if (res.ok) {
            const body = await res.json();
            if (why.length) console.warn('upstream recovered', url, `${Date.now() - t0} ms`, why.join('; '));
            return finish(body);
          }
          if (res.status < 500) { console.warn('upstream refused', url, `HTTP ${res.status}`); return finish(null); }
          why.push(`HTTP ${res.status} after ${Date.now() - t0} ms`);
        } catch (e) {
          if (done) return;                          // cancelled: another request won
          why.push(`${describe(e)} after ${Date.now() - t0} ms`);
        }
        if (++failed >= UPSTREAM_TRIES) {
          console.warn('upstream failed', url, why.join('; '));
          return finish(null);
        }
        launch();
      })();
    };
    launch();
  });
}

const edgeKey = slug => new Request(`${UPSTREAM}/api/hatlar/${slug}/araclar`);

// The line's answer in this location's edge cache, or null. A cache that
// misbehaves is a miss, never an error.
async function edgeGet(slug, { cache = globalThis.caches?.default }) {
  if (!cache) return null;
  try {
    const res = await cache.match(edgeKey(slug));
    const body = res && await res.json();
    return Array.isArray(body?.araclar) && Number.isFinite(body.at) ? body : null;
  } catch (e) {
    console.error('edge cache read', slug, e);
    return null;
  }
}

async function fetchLine(slug, ctx, deps) {
  const { cache = globalThis.caches?.default, fetchImpl = fetch } = deps;
  const data = await fetchUpstream(`${UPSTREAM}/api/hatlar/${slug}/araclar`, fetchImpl);
  if (!Array.isArray(data?.araclar)) return null;
  // Keep only what the app reads.
  const body = { araclar: data.araclar.filter(a => a && Number.isFinite(num(a.lat)) && Number.isFinite(num(a.lng))).map(a => ({
    id: String(a.id ?? ''), yon: String(a.yon ?? ''), lat: num(a.lat), lng: num(a.lng),
    aci: Number.isFinite(num(a.aci)) ? num(a.aci) : 0, engelli: !!a.engelli, isaretli: !!a.isaretli,
  })), at: deps.now ?? Date.now() };
  if (cache) {
    // Kept for STALE_MS: other instances here serve it (refreshing it once it
    // is CACHE_SECONDS old) instead of starting from nothing.
    const stored = new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${STALE_MS / 1000}` } });
    const put = Promise.resolve().then(() => cache.put(edgeKey(slug), stored)).catch(e => console.error('edge cache write', slug, e));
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
    const known = await knownLines(state, now, ctx, deps);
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
    const known = await knownLines(state, now, ctx, deps);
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
