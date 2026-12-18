// Offline tests for live bus positions: the Cloudflare Worker that relays the
// municipality's vehicle API (live-proxy/worker.js) and the app's use of it in
// core.js (fetching, placing buses on a route, and the planner's live pass).
import assert from 'node:assert/strict';
import { handle, safeHandle } from '../live-proxy/worker.js';
import * as core from '../core.js';

let passed = 0;
async function test(name, fn) {
  try { await fn(); passed++; }
  catch (e) { e.message = name + ': ' + e.message; throw e; }
}

// ── Worker ────────────────────────────────────────────────────────────────────
const UP = 'https://ulasim.canakkale.bel.tr/api/hatlar/', AG = 'https://ulasim.canakkale.bel.tr/api/rota/ag';
// A stubbed municipality: `answers` per line (object, HTTP status, or Error;
// an array of those is answered in turn, one per call);
// `lines` = its line list (default: the lines answered), or a status/Error.
function upstream(answers, { lines = Object.keys(answers), edgeCache = true } = {}) {
  const calls = [];
  const fetchImpl = async url => {
    calls.push(url);
    let a = url === AG ? (Array.isArray(lines) ? { hatlar: lines.map(slug => ({ slug })) } : lines) : answers[url.slice(UP.length).split('/')[0]];
    if (Array.isArray(a)) a = a.length > 1 ? a.shift() : a[0];
    if (a === undefined || a instanceof Error) throw a || new Error('no route');
    if (typeof a === 'number') return new Response('err', { status: a });
    return new Response(JSON.stringify(a), { headers: { 'Content-Type': 'application/json' } });
  };
  const store = new Map();
  const cache = edgeCache ? { match: async req => store.get(req.url)?.clone(), put: async (req, res) => { store.set(req.url, res); } } : null;
  const deps = { fetchImpl, cache, state: { memo: new Map(), lines: null, errors: new Map() }, now: 1e9 };
  return { calls, vehicleCalls: () => calls.filter(u => u !== AG).length, deps };
}
const env = { ALLOWED_ORIGINS: 'https://17hatsefer.kaangultekin.net' };
const req = (path, { origin = 'https://17hatsefer.kaangultekin.net', method = 'GET', ip } = {}) =>
  new Request('https://live.example.workers.dev' + path, { method, headers: { ...(origin && { Origin: origin }), ...(ip && { 'CF-Connecting-IP': ip }) } });
const sample = { araclar: [
  { id: 17019, yon: '0', lat: '40.093487', lng: 26.40939, aci: 0, engelli: true, isaretli: false, extra: 'x' },
  { id: '17078', yon: 1, lat: 40.144276, lng: 26.407362, aci: 'a', engelli: false },
  { id: 'bad', yon: '0', lat: null, lng: 26.4 },
], etiket: 'Belediye otobüsü' };

await test('a line\'s vehicles are relayed normalised, with CORS for the app', async () => {
  const u = upstream({ c960: sample });
  const res = await handle(req('/api/hatlar/c960/araclar'), env, {}, u.deps);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), env.ALLOWED_ORIGINS);
  assert.match(res.headers.get('Cache-Control'), /max-age=10/);
  const body = await res.json();
  assert.deepEqual(body.araclar, [
    { id: '17019', yon: '0', lat: 40.093487, lng: 26.40939, aci: 0, engelli: true, isaretli: false },
    { id: '17078', yon: '1', lat: 40.144276, lng: 26.407362, aci: 0, engelli: false, isaretli: false },
  ]);
  assert.ok(Number.isFinite(body.at));
});

await test('only the app\'s pages (and localhost) are answered', async () => {
  const u = upstream({ c1: sample });
  const none = await handle(req('/api/hatlar/c1/araclar', { origin: null }), env, {}, u.deps);
  assert.equal(none.status, 403);
  const other = await handle(req('/api/hatlar/c1/araclar', { origin: 'https://evil.example' }), env, {}, u.deps);
  assert.equal(other.status, 403);
  assert.equal(other.headers.get('Access-Control-Allow-Origin'), null);
  assert.equal((await handle(req('/api/hatlar/c1/araclar', { origin: 'https://evil.example', method: 'OPTIONS' }), env, {}, u.deps)).status, 403);
  assert.equal(u.calls.length, 0, 'refused before asking upstream');
  const dev = await handle(req('/api/hatlar/c1/araclar', { origin: 'http://localhost:8080' }), env, {}, u.deps);
  assert.equal(dev.status, 200);
  assert.equal(dev.headers.get('Access-Control-Allow-Origin'), 'http://localhost:8080');
  const pre = await handle(req('/api/hatlar/c1/araclar', { method: 'OPTIONS' }), env, {}, u.deps);
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get('Access-Control-Allow-Origin'), env.ALLOWED_ORIGINS);
});

await test('each client IP is rate limited; without a limiter the worker still runs', async () => {
  const u = upstream({ c1: sample });
  const counts = new Map(), keys = [];
  const limiter = { limit: async ({ key }) => { keys.push(key); const n = (counts.get(key) || 0) + 1; counts.set(key, n); return { success: n <= 2 }; } };
  const e = { ...env, RATE_LIMITER: limiter };
  const status = async ip => (await handle(req('/api/hatlar/c1/araclar', { ip }), e, {}, u.deps));
  assert.equal((await status('1.1.1.1')).status, 200);
  assert.equal((await status('1.1.1.1')).status, 200);
  const over = await status('1.1.1.1');
  assert.equal(over.status, 429);
  assert.equal(over.headers.get('Retry-After'), '60');
  assert.equal(over.headers.get('Access-Control-Allow-Origin'), env.ALLOWED_ORIGINS, 'the app can read the refusal');
  assert.equal((await status('2.2.2.2')).status, 200, 'another address has its own count');
  assert.deepEqual([...new Set(keys)], ['1.1.1.1', '2.2.2.2']);
  const broken = { ...env, RATE_LIMITER: { limit: async () => { throw new Error('down'); } } };
  assert.equal((await handle(req('/api/hatlar/c1/araclar'), broken, {}, u.deps)).status, 200, 'a failing limiter lets requests through');
});

await test('only the municipality\'s lines are relayed', async () => {
  const u = upstream({ c1: sample, c960: sample }, { lines: ['c1', 'c960'] });
  assert.equal((await handle(req('/api/hatlar/zz9/araclar'), env, {}, u.deps)).status, 404);
  const { hatlar } = await (await handle(req('/api/araclar?hatlar=c1,zz9,c960'), env, {}, u.deps)).json();
  assert.equal(hatlar.zz9, null, 'an unknown line answers null without failing the batch');
  assert.ok(hatlar.c1 && hatlar.c960);
  assert.equal(u.vehicleCalls(), 2, 'unknown lines never reach upstream');
  assert.equal(u.calls.filter(c => c === AG).length, 1, 'the line list is read once');
  // Re-read hourly; a failed read keeps the last good list and retries a minute later.
  u.deps.now += 3600001;
  await handle(req('/api/hatlar/c1/araclar'), env, {}, u.deps);
  assert.equal(u.calls.filter(c => c === AG).length, 2);
});

await test('without a line list (never read) well-formed names still work', async () => {
  const u = upstream({ c1: sample }, { lines: 503 });
  assert.equal((await handle(req('/api/hatlar/c1/araclar'), env, {}, u.deps)).status, 200);
  const kept = upstream({ c1: sample }, { lines: ['c1'] });
  await handle(req('/api/hatlar/c1/araclar'), env, {}, kept.deps);
  kept.deps.fetchImpl = (f => async url => url === AG ? new Response('x', { status: 500 }) : f(url))(kept.deps.fetchImpl);
  kept.deps.now += 3600001;
  assert.equal((await handle(req('/api/hatlar/zz9/araclar'), env, {}, kept.deps)).status, 404, 'a failed re-read keeps the last list');
});

await test('each instance reuses a line\'s answer for 10 s, even without the edge cache', async () => {
  const u = upstream({ c1: sample, c5: 500 }, { edgeCache: false });
  await handle(req('/api/hatlar/c1/araclar'), env, {}, u.deps);
  await Promise.all([1, 2, 3].map(() => handle(req('/api/hatlar/c1/araclar'), env, {}, u.deps)));
  await handle(req('/api/araclar?hatlar=c1'), env, {}, u.deps);
  assert.equal(u.vehicleCalls(), 1, 'later requests reuse the answer');
  await handle(req('/api/hatlar/c5/araclar'), env, {}, u.deps);
  await handle(req('/api/hatlar/c5/araclar'), env, {}, u.deps);
  assert.equal(u.vehicleCalls(), 4, 'a failure (tried three times) is remembered briefly');
  u.deps.now += 2001;
  await handle(req('/api/hatlar/c5/araclar'), env, {}, u.deps);
  assert.equal(u.vehicleCalls(), 7, '…and asked again after 2 s');
  await handle(req('/api/hatlar/c1/araclar'), env, {}, u.deps);
  assert.equal(u.vehicleCalls(), 7, 'a good answer is still fresh');
  u.deps.now += 8000;
  await handle(req('/api/hatlar/c1/araclar'), env, {}, u.deps);
  assert.equal(u.vehicleCalls(), 8, 'then asked again');
});

await test('a recent answer is served at once while a fresh one is fetched in the background', async () => {
  const u = upstream({ c9: [sample, 502, 502, 502, { araclar: [{ id: 'new', yon: '1', lat: 40.2, lng: 26.5 }] }] }, { edgeCache: false });
  const real = u.deps.fetchImpl;
  let gate = null;                       // while set, upstream waits for it
  u.deps.fetchImpl = async url => { if (gate) await gate.promise; return real(url); };
  const hold = () => { let open; gate = { promise: new Promise(r => { open = r; }), open }; };
  u.deps.state.lines = { until: Infinity, set: new Set(['c9']) };
  const pending = [], ctx = { waitUntil: p => pending.push(p) };
  const ask = async () => (await (await handle(req('/api/araclar?hatlar=c9'), env, ctx, u.deps)).json()).hatlar.c9;
  assert.equal((await ask()).araclar.length, 2, 'cold: waits for upstream');
  u.deps.now += 15000;
  hold();
  assert.equal((await ask()).araclar.length, 2, 'stale: answered straight away…');
  assert.equal(pending.length, 1, '…and refreshed in the background');
  assert.equal((await ask()).araclar.length, 2);
  assert.equal(pending.length, 1, 'one refresh at a time');
  gate.open(); gate = null;
  await Promise.all(pending);
  assert.equal((await ask()).araclar.length, 2, 'a failed refresh keeps the good answer');
  assert.equal(pending.length, 2, 'and the next request tries again');
  await Promise.all(pending);
  assert.equal((await ask())?.araclar[0].id, 'new', 'then the fresh answer is served');
  u.deps.now += 61000;
  u.deps.fetchImpl = async () => { throw new Error('down'); };
  assert.equal(await ask(), null, 'nothing older than a minute is passed off as live');
});

await test('a request never waits for the line list', async () => {
  // Reading the municipality's list can take seconds from Cloudflare; the
  // first request of an instance used to wait for it and then for the
  // vehicles, and time out in the app.
  const u = upstream({ c1: sample });
  const real = u.deps.fetchImpl;
  let release;
  const listGate = new Promise(r => { release = r; });
  u.deps.fetchImpl = async url => { if (url === AG) await listGate; return real(url); };
  const pending = [], ctx = { waitUntil: p => pending.push(p) };
  const res = await handle(req('/api/hatlar/c1/araclar'), env, ctx, u.deps);
  assert.equal(res.status, 200, 'answered while the list is still loading');
  release();
  await Promise.all(pending);
  assert.ok(u.deps.state.lines.set.has('c1'), 'the list arrives in the background');
  // A new instance at the same location takes the list from the edge cache.
  u.deps.state = { memo: new Map(), lines: null };
  u.deps.now += 20000;
  assert.equal((await handle(req('/api/hatlar/zz9/araclar'), env, ctx, u.deps)).status, 404, 'known at once');
  assert.equal(u.calls.filter(c => c === AG).length, 1, 'read from upstream once');
});

await test('a request never waits on another request\'s fetch', async () => {
  // On Workers a cancelled request takes its fetches with it: anything else
  // waiting on them would hang and be killed with a bare 500.
  const u = upstream({ c1: sample }, { edgeCache: false });
  const real = u.deps.fetchImpl;
  let hang = true;
  u.deps.fetchImpl = url => hang ? new Promise(() => {}) : real(url);
  handle(req('/api/araclar?hatlar=c1'), env, {}, u.deps);          // stuck on the line list and the line
  await new Promise(r => setTimeout(r, 0));
  hang = false;
  const res = await handle(req('/api/araclar?hatlar=c1'), env, {}, u.deps);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).hatlar.c1.araclar.length, 2, 'answered from its own fetch');
});

await test('a dropped connection or server error is tried again, up to three times; a 4xx is not', async () => {
  const u = upstream({ c1: [new Error('reset'), sample], c3: [502, 502, sample], c5: [404, sample], c7: [new Error('a'), new Error('b'), new Error('c'), sample] }, { edgeCache: false });
  const { hatlar } = await (await handle(req('/api/araclar?hatlar=c1,c3,c5,c7'), env, {}, u.deps)).json();
  assert.equal(hatlar.c1.araclar.length, 2, 'retried after a dropped connection');
  assert.equal(hatlar.c3.araclar.length, 2, 'retried after a 5xx');
  assert.equal(hatlar.c5, null, 'a 404 is final');
  assert.equal(hatlar.c7, null, 'gives up after three tries');
  assert.equal(u.vehicleCalls(), 9);
});

await test('a request that hangs gets company after 1.5 s; the first answer wins', async () => {
  const u = upstream({ c1: sample }, { edgeCache: false });
  const real = u.deps.fetchImpl;
  let n = 0;
  const aborted = [];
  u.deps.fetchImpl = (url, opts) => url.includes('/hatlar/') && n++ === 0
    ? new Promise((_, reject) => opts.signal.addEventListener('abort', () => { aborted.push(url); reject(new Error('aborted')); }))
    : real(url);
  const t0 = Date.now();
  const res = await handle(req('/api/hatlar/c1/araclar'), env, {}, u.deps);
  assert.equal(res.status, 200);
  assert.ok(Date.now() - t0 < 3000, 'answered by the second request, not after a long timeout');
  assert.equal(aborted.length, 1, 'the hung request is cancelled');
});

await test('a line whose requests all hang answers null within 6 s', async () => {
  const u = upstream({ c1: sample }, { edgeCache: false });
  u.deps.fetchImpl = (url, opts) => url.includes('/hatlar/') ? new Promise((_, reject) => opts.signal.addEventListener('abort', () => reject(new Error('aborted')))) : null;
  u.deps.state.lines = { until: Infinity, set: new Set(['c1']) };
  const t0 = Date.now();
  const { hatlar } = await (await handle(req('/api/araclar?hatlar=c1'), env, {}, u.deps)).json();
  assert.equal(hatlar.c1, null);
  const took = Date.now() - t0;
  assert.ok(took >= 5900 && took < 6600, took + ' ms');
});

await test('answers are shared through the edge cache across instances', async () => {
  const u = upstream({ c1: sample });
  await handle(req('/api/hatlar/c1/araclar'), env, {}, u.deps);
  u.deps.state = { memo: new Map(), lines: null };   // another instance, same location
  await handle(req('/api/hatlar/c1/araclar'), env, {}, u.deps);
  assert.equal(u.vehicleCalls(), 1);
  // Up to a minute later, another instance answers from it at once and
  // refreshes it in the background.
  u.deps.now += 30000;
  u.deps.state = { memo: new Map(), lines: null };
  const pending = [];
  const body = await (await handle(req('/api/hatlar/c1/araclar'), env, { waitUntil: p => pending.push(p) }, u.deps)).json();
  assert.equal(body.at, 1e9, 'the cached answer, with when it was read');
  assert.ok(pending.length >= 1, 'and a refresh was started');
  await Promise.all(pending);
  assert.equal(u.vehicleCalls(), 2, 'refreshed in the background');
});

await test('only the vehicle endpoint is relayed, for well-formed lines', async () => {
  const u = upstream({});
  assert.equal((await handle(req('/api/hatlar/..%2Fhatlar/araclar'), env, {}, u.deps)).status, 400);
  assert.equal((await handle(req('/api/hatlar/C1/araclar'), env, {}, u.deps)).status, 400);
  assert.equal((await handle(req('/api/rota/ag'), env, {}, u.deps)).status, 404);
  assert.equal((await handle(req('/api/araclar?hatlar='), env, {}, u.deps)).status, 400);
  const many = Array.from({ length: 21 }, (_, i) => 'c' + i).join(',');
  assert.equal((await handle(req('/api/araclar?hatlar=' + many), env, {}, u.deps)).status, 400);
  assert.equal((await handle(req('/api/hatlar/c1/araclar', { method: 'POST' }), env, {}, u.deps)).status, 405);
  assert.equal(u.calls.length, 0, 'nothing reached upstream');
});

await test('a batch answers every line, null for the ones upstream failed', async () => {
  const u = upstream({ c1: sample, c960: 500, ct3: { nope: true }, c5: new Error('timeout') });
  const res = await handle(req('/api/araclar?hatlar=c1,c960,ct3,c5,c1'), env, {}, u.deps);
  assert.equal(res.status, 200);
  const { hatlar } = await res.json();
  assert.deepEqual(Object.keys(hatlar), ['c1', 'c960', 'ct3', 'c5']);
  assert.equal(hatlar.c1.araclar.length, 2);
  assert.equal(hatlar.c960, null);
  assert.equal(hatlar.ct3, null);
  assert.equal(hatlar.c5, null);
  u.deps.now += 10001;
  assert.equal((await handle(req('/api/hatlar/c960/araclar'), env, {}, u.deps)).status, 502);
});

await test('nothing the worker throws escapes without CORS headers', async () => {
  const u = upstream({ c1: sample, c9: sample });
  // A cache that misbehaves is only a miss.
  u.deps.cache = { match: async () => { throw new Error('cache broke'); }, put: async () => { throw new Error('cache broke'); } };
  assert.equal((await safeHandle(req('/api/hatlar/c1/araclar'), env, {}, u.deps)).status, 200);
  // Something unforeseen while reading a line: that line is null, with why.
  const real = u.deps.fetchImpl;
  u.deps.fetchImpl = async url => url.includes('/c9/')
    ? { ok: true, json: async () => ({ araclar: Object.assign([], { filter() { throw new Error('weird data'); } }) }) }
    : real(url);
  const res = await safeHandle(req('/api/araclar?hatlar=c1,c9'), env, {}, u.deps);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.hatlar.c1.araclar.length, 2, 'the other lines still answer');
  assert.equal(body.hatlar.c9, null);
  assert.equal(body.errors.c9, 'weird data', 'the reason is reported');
  u.deps.now += 2001;
  const one = await safeHandle(req('/api/hatlar/c9/araclar'), env, {}, u.deps);
  assert.equal(one.status, 502);
  assert.equal((await one.json()).detail, 'weird data');
  const boom = await safeHandle(req('/api/hatlar/c1/araclar'), env, {}, { ...u.deps, state: null });
  assert.equal(boom.status, 500);
  assert.equal(boom.headers.get('Access-Control-Allow-Origin'), env.ALLOWED_ORIGINS);
  assert.match((await boom.json()).detail, /null/);
});

// ── Core: fetching ───────────────────────────────────────────────────────────
await test('live is off until a proxy is configured, and then batches its requests', async () => {
  let calls = [];
  const fetchImpl = async url => {
    calls.push(url);
    const slugs = new URL(url).searchParams.get('hatlar').split(',');
    return { ok: true, json: async () => ({ hatlar: Object.fromEntries(slugs.map(s => [s, s === 'dead' ? null : { araclar: [{ id: s, yon: '0', lat: 40, lng: 26 }] }])) }) };
  };
  core.setLiveApiBase('');
  assert.equal(core.liveEnabled(), false);
  assert.deepEqual([...(await core.fetchLiveLines(['c1'], { fetchImpl }))], [['c1', null]]);
  assert.equal(calls.length, 0);

  core.setLiveApiBase('https://live.example/');
  assert.equal(core.liveEnabled(), true);
  const slugs = Array.from({ length: 25 }, (_, i) => 'l' + i).concat('dead');
  const got = await core.fetchLiveLines([...slugs, 'l0'], { fetchImpl, now: 1000 });
  assert.equal(calls.length, 2, '20 lines per request');
  assert.ok(calls[0].startsWith('https://live.example/api/araclar?hatlar=l0,l1,'));
  assert.equal(got.get('l3')[0].id, 'l3');
  assert.equal(got.get('dead'), null);
  await core.fetchLiveLines(['l3', 'dead'], { fetchImpl, now: 2500 });
  assert.equal(calls.length, 2, 'recent answers (failures too) are reused');
  await core.fetchLiveLines(['l3', 'dead'], { fetchImpl, now: 5000 });
  assert.equal(calls.length, 3, 'a failure only briefly');
  assert.ok(calls[2].endsWith('hatlar=dead'), 'the good answer is still reused');
  await core.fetchLiveLines(['l3'], { fetchImpl, now: 20000 });
  assert.equal(calls.length, 4, 'stale ones are asked again');
  const down = await core.fetchLiveLines(['x'], { fetchImpl: async () => { throw new Error('offline'); }, now: 30000 });
  assert.equal(down.get('x'), null, 'never throws');
  // A line that answered recently keeps that answer through a failed refresh…
  const flaky = await core.fetchLiveLines(['l3'], { fetchImpl: async () => { throw new Error('reset'); }, now: 40000 });
  assert.equal(flaky.get('l3')?.[0]?.id, 'l3', 'held through one failure');
  // …but not forever.
  const gone = await core.fetchLiveLines(['l3'], { fetchImpl: async () => { throw new Error('reset'); }, now: 80000 });
  assert.equal(gone.get('l3'), null, 'unknown once the held answer is old');
  core.setLiveApiBase('');
});

// ── Core: placing buses on a route ───────────────────────────────────────────
// A straight line north, stops every ~500 m, 2 minutes apart.
const N = 0.0045;   // ≈ 500 m of latitude
const stop = (id, i, lat = 40.1 + i * N) => ({ stopId: id, stopName: 'S' + id, seq: String(i + 1),
  lat: String(lat), lng: '26.4', arrival_offset: String(i * 120), departure_offset: String(i * 120) });
const line = { displayRouteCode: 'T1', slug: 't1', direction: '0', busStopList: ['a', 'b', 'c', 'd', 'e'].map((id, i) => stop(id, i)) };
const v = (id, lat, { yon = '0', lng = 26.4, aci = 0 } = {}) => ({ id, yon, lat, lng, aci, engelli: id === 'acc' });

await test('a bus is placed at the stop it is at or last passed', () => {
  const placed = core.liveBusesOnPath(line, [
    v('atC', 40.1 + 2 * N), v('between', 40.1 + 1.5 * N), v('o', 40.1 + N, { yon: '1' }),
    v('off', 40.1 + N, { lng: 26.42 }), v('term', 40.1 + 0.0002), v('acc', 40.1 + 3.2 * N),
  ]);
  assert.ok(!placed.some(b => b.id === 'o'), 'the other direction\'s bus is not on this one');
  const [atC, between, off, term, acc] = placed;
  assert.deepEqual([atC.stopIdx, atC.stopId, atC.atStop, atC.onRoute], [2, 'c', true, true]);
  assert.equal(between.stopIdx, 1);
  assert.ok(!between.atStop && Math.abs(between.frac - 0.5) < 0.05, String(between.frac));
  assert.deepEqual([off.onRoute, off.stopIdx, off.stopId], [false, -1, null]);
  assert.equal(term.atTerminal, true);
  assert.equal(atC.atTerminal, false);
  assert.equal(acc.accessible, true);
  assert.equal(acc.busLabel, 'acc');
  assert.equal(core.liveBusesOnPath(line, null), null, 'unknown stays unknown');
  assert.deepEqual(core.liveBusesOnPath(line, []), []);
});

await test('a rider is placed like a bus, and the bus they are on is found behind them', () => {
  // Riding b → e; GPS just short of d (not yet at it): last passed c, like a bus there.
  const me = core.ridePosition(line, { lat: 40.1 + 2.8 * N, lng: 26.4 }, 1, 4);
  assert.deepEqual([me.idx, me.atStop, me.onRoute], [2, false, true]);
  assert.ok(Math.abs(me.frac - 0.8) < 0.05, String(me.frac));
  const bus = core.liveBusesOnPath(line, [v('x', 40.1 + 2.8 * N)])[0];
  assert.equal(bus.stopIdx, me.idx, 'same position, same stop');
  assert.ok(Math.abs(bus.along - me.along) < 1);
  assert.equal(core.ridePosition(line, { lat: 40.1 + 3 * N, lng: 26.4 }, 1, 4).atStop, true);
  // Poor GPS, off the road: the nearest stop of the ride.
  const off = core.ridePosition(line, { lat: 40.1 + 3.1 * N, lng: 26.43 }, 1, 4);
  assert.deepEqual([off.idx, off.onRoute], [3, false]);
  // The bus you are on reports from up to a stop or so behind you; one ahead
  // of you or two stops back is another bus.
  const buses = core.liveBusesOnPath(line, [v('behind', 40.1 + 1.6 * N), v('ahead', 40.1 + 3.9 * N), v('far', 40.1 + 0.2 * N)]);
  assert.equal(core.rideBus(buses, me.along)?.id, 'behind');
  assert.equal(core.rideBus(buses.filter(b => b.id !== 'behind'), me.along), null);
  // Once picked it is kept, even with another bus closer.
  const two = core.liveBusesOnPath(line, [v('behind', 40.1 + 1.6 * N), v('close', 40.1 + 2.7 * N)]);
  assert.equal(core.rideBus(two, me.along)?.id, 'close');
  assert.equal(core.rideBus(two, me.along, 'behind')?.id, 'behind');
  assert.equal(core.rideBus(buses, me.along, 'far')?.id, 'far', 'kept further back once it is yours');
  assert.equal(core.rideBus(null, me.along), null);
});

await test('a bus the feed still files under its last trip is placed by which way it moves', () => {
  // Out north along one road (direction 0) and back down it (direction 1).
  const out = { ...line, slug: 'rv', direction: '0', pointList: line.busStopList.map(s => ({ lat: s.lat, lng: s.lng })) };
  const back = { ...out, direction: '1', busStopList: [...line.busStopList].reverse(), pointList: [...out.pointList].reverse() };
  core.setPathCache([{ path: out }, { path: back }]);
  core._resetLiveTracks();
  const on = (vs) => ['0', '1'].map(d => core.liveBusesOnPath(d === '0' ? out : back, vs).map(b => b.id).join());
  // First seen: nothing to go by but the feed.
  assert.deepEqual(on([v('x', 40.1 + 3 * N)]), ['x', '']);
  // It moves south (back) while the feed says 0: it is on direction 1, and stays there while still.
  assert.deepEqual(on([v('x', 40.1 + 2.5 * N)]), ['', 'x']);
  assert.deepEqual(on([v('x', 40.1 + 2.5 * N + 0.0001)]), ['', 'x']);
  assert.deepEqual(on([v('x', 40.1 + 2 * N)]), ['', 'x']);
  // The feed catches up, then the bus turns at the end: the feed's word stands again.
  assert.deepEqual(on([v('x', 40.1 + 1.5 * N, { yon: '1' })]), ['', 'x']);
  assert.deepEqual(on([v('x', 40.1 + 0.1 * N, { yon: '0' })]), ['x', '']);
  // A bus moving the way its own direction runs keeps it; a short jitter says nothing.
  assert.deepEqual(on([v('y', 40.1 + 1 * N)]), ['y', '']);
  assert.deepEqual(on([v('y', 40.1 + 1 * N - 0.0003)]), ['y', '']);
  assert.deepEqual(on([v('y', 40.1 + 1.6 * N)]), ['y', '']);
  // Without the other direction (unknown line) the feed decides.
  core.setPathCache([]);
  assert.deepEqual(on([v('z', 40.1 + 3 * N)]), ['z', '']);
  assert.deepEqual(on([v('z', 40.1 + 2 * N)]), ['z', '']);
  core._resetLiveTracks();
});

await test('on a road driven both ways, the heading tells which pass the bus is on', () => {
  // Out north to the far end and back down the same road.
  const loop = { displayRouteCode: 'L', slug: 'l', direction: '0',
    pointList: [{ lat: 40.1, lng: 26.4 }, { lat: 40.1 + 4 * N, lng: 26.4 }, { lat: 40.1, lng: 26.4 }],
    busStopList: [stop('s0', 0, 40.1), stop('up', 1, 40.1 + 2 * N), stop('top', 2, 40.1 + 4 * N), stop('down', 3, 40.1 + 2 * N), stop('s4', 4, 40.1)] };
  const [up, down, unknown] = core.liveBusesOnPath(loop, [v('u', 40.1 + 2.5 * N, { aci: 2 }), v('d', 40.1 + 1.5 * N, { aci: 181 }), v('x', 40.1 + 2.5 * N)]);
  assert.equal(up.stopIdx, 1);
  assert.equal(down.stopIdx, 3);
  assert.equal(unknown.stopIdx, 1, 'no heading: the earlier pass');
  assert.equal(up.heading, 2);
  assert.equal(unknown.heading, null);
});

await test('approaching buses, nearest first, with stops and minutes to go', () => {
  const buses = core.liveBusesOnPath(line, [v('far', 40.1 + 0.5 * N), v('near', 40.1 + 2 * N), v('term', 40.1), v('past', 40.1 + 4 * N)]);
  const appr = core.liveApproaching(line.busStopList, buses, 3, 600);
  assert.deepEqual(appr.map(b => [b.id, b.stopsAway, Math.round(b.minsAway * 10) / 10]), [['near', 1, 2], ['far', 3, 5]]);
  assert.equal(core.liveApproaching(line.busStopList, buses, 1, 600).some(b => b.id === 'term'), false,
    'a bus waiting at the terminal leaves when the timetable says');
  assert.equal(core._liveMinsTo(line.busStopList, buses.find(b => b.id === 'near'), 2, 600), 0, 'at the stop');
  assert.equal(core._liveMinsTo(line.busStopList, buses.find(b => b.id === 'past'), 2, 600), null, 'already past');
});

await test('the live wait counts only a bus you can still catch', () => {
  const buses = core.liveBusesOnPath(line, [v('b1', 40.1 + N)]);   // at b, 4 min from d
  const wait = arrive => core._liveBoardWaitMins(line.busStopList, 3, buses, 600, 600 + arrive);
  assert.equal(wait(1), 3);
  assert.equal(wait(6), 0, 'a bus up to the grace minutes early still counts');
  assert.equal(wait(10), Infinity, 'gone before you get there');
  assert.equal(core._liveBoardWaitMins(line.busStopList, 3, null, 600, 601), Infinity);
});

// ── Core: the planner's live pass ────────────────────────────────────────────
await test('live lowers a planned wait, never raises it, and only when planning for now', async () => {
  const T = { ...line, busStopList: line.busStopList.map(s => ({ ...s })) };
  const entry = { name: 'T1', code: 'T1', dir0: { label: '', yon: '0', times: ['09:00', '09:30'] }, dir1: { label: '', yon: '1', times: [] } };
  const at = s => ({ lat: +s.lat, lng: +s.lng });
  const O = at(T.busStopList[2]), D = at(T.busStopList[4]);
  let vehicles = [], asked = 0;
  const fetchLive = async paths => { asked++; return paths.map(p => core.liveBusesOnPath(p, vehicles)); };
  const plan = (nowMins, extra = {}) => core.planTrips(O, D, { pathCache: [{ path: T, route: {} }], dayData: { T1: entry },
    nowMins, settings: { walkRadius: 800, walkSpeedMpm: 75 }, walkMatrix: async () => null, fetchLive, ...extra });
  core.setLiveApiBase('https://live.example');
  // 09:10: the next timetabled bus reaches c at 09:34; a live one is a stop away.
  vehicles = [v('17019', 40.1 + N)];
  const live = (await plan(9 * 60 + 10)).list[0];
  assert.equal(live._live, true);
  assert.equal(live._wait, 2, String(live._wait));
  assert.equal(live.buses[0].busLabel, '17019');
  const sched = (await plan(9 * 60 + 10, { live: false })).list[0];
  assert.equal(sched._wait, 24);
  assert.ok(!sched._live);
  assert.equal(live._eta, sched._eta - 22);
  // A live bus later than the timetable's leaves the timetable's wait.
  vehicles = [v('17019', 40.1 + 0.05 * N, { aci: 0 }), v('x', 40.1 + 3 * N)];
  const later = (await plan(9 * 60 + 32)).list[0];
  assert.equal(later._wait, 2);
  assert.ok(!later._live);
  // Arrive-by plans for a future moment: live is not asked.
  asked = 0;
  await plan(9 * 60, { arriveByMins: 10 * 60 + 10 });
  assert.equal(asked, 0);
  core.setLiveApiBase('');
});

await test('a late last bus is offered only when live shows it still coming', async () => {
  const T = { ...line, busStopList: line.busStopList.map(s => ({ ...s })) };
  const entry = { name: 'T1', code: 'T1', dir0: { label: '', yon: '0', times: ['21:00'] }, dir1: { label: '', yon: '1', times: [] } };
  const at = s => ({ lat: +s.lat, lng: +s.lng });
  let vehicles = [];
  const plan = nowMins => core.planTrips(at(T.busStopList[2]), at(T.busStopList[4]), { pathCache: [{ path: T, route: {} }],
    dayData: { T1: entry }, nowMins, settings: { walkRadius: 800, walkSpeedMpm: 75 }, walkMatrix: async () => null,
    fetchLive: async paths => paths.map(p => core.liveBusesOnPath(p, vehicles)) });
  core.setLiveApiBase('https://live.example');
  // 21:10: the 21:00 should have reached c at 21:04.
  assert.equal((await plan(21 * 60 + 10)).list.length, 0, 'no live bus: gone');
  vehicles = [v('late', 40.1 + N)];
  const late = (await plan(21 * 60 + 10)).list[0];
  assert.ok(late && late._live && late._lastBus, JSON.stringify(late && { live: late._live, last: late._lastBus }));
  core.setLiveApiBase('');
  assert.equal((await plan(21 * 60 + 10)).list.length, 0, 'live off: the timetable decides');
});

await test('each position knows how old it is, by the worker\'s clock', async () => {
  core.setLiveApiBase('https://live.example');
  // The worker read c9 30 s before it answered; this device's clock is an hour off.
  const fetchImpl = async () => ({ ok: true, json: async () => ({ now: 5_000_000, hatlar: { c9: { at: 4_970_000, araclar: [{ id: 'a', yon: '0', lat: 40, lng: 26 }] } } }) });
  const device = 1_000_000_000;
  const list = (await core.fetchLiveLines(['c9'], { fetchImpl, now: device })).get('c9');
  assert.equal(list[0].seenAt, device - 30000);
  assert.equal(core.liveAgeSec(list, device + 15000), 45);
  assert.equal(core.liveAgeSec([], device), null, 'no buses: no age');
  const path = { slug: 'c9', direction: '0', busStopList: [{ stopId: 1, lat: 40, lng: 26 }, { stopId: 2, lat: 40.01, lng: 26 }], pointList: [{ lat: 40, lng: 26 }, { lat: 40.01, lng: 26 }] };
  assert.equal(core.liveBusesOnPath(path, list)[0].seenAt, device - 30000, 'carried onto the bus');
  // An empty answer has an age too: an old one ("no buses" a minute ago) is
  // worth asking again, and the tracker does (LIVE_FRESH_MS).
  const empty = async () => ({ ok: true, json: async () => ({ now: 5_000_000, hatlar: { c3: { at: 4_950_000, araclar: [] } } }) });
  const none = (await core.fetchLiveLines(['c3'], { fetchImpl: empty, now: device })).get('c3');
  assert.equal(core.liveAgeSec(none, device), 50);
  assert.equal(core.liveAgeSec(core.liveBusesOnPath({ ...path, slug: 'c3' }, none), device), 50, 'kept on the direction\'s list');
  assert.ok(50000 > core.LIVE_FRESH_MS);
  // Asking with maxAgeMs 0 skips this page's own cache.
  const fresh = async () => ({ ok: true, json: async () => ({ now: 5_000_000, hatlar: { c3: { at: 5_000_000, araclar: [{ id: 'c', yon: '0', lat: 40, lng: 26 }] } } }) });
  assert.equal((await core.fetchLiveLines(['c3'], { fetchImpl: fresh, now: device + 2500 })).get('c3').length, 0, 'cached');
  assert.equal((await core.fetchLiveLines(['c3'], { fetchImpl: fresh, now: device + 2500, maxAgeMs: 0 })).get('c3').length, 1);
  // An older worker without `now`: taken as just read.
  const old = async () => ({ ok: true, json: async () => ({ hatlar: { c1: { at: 1, araclar: [{ id: 'b', yon: '0', lat: 40, lng: 26 }] } } }) });
  assert.equal((await core.fetchLiveLines(['c1'], { fetchImpl: old, now: device })).get('c1')[0].seenAt, device);
  core.setLiveApiBase('');
});

await test('the worker says what time it is, so the app can age its answers', async () => {
  const u = upstream({ c1: sample });
  const batch = await (await handle(req('/api/araclar?hatlar=c1'), env, {}, u.deps)).json();
  assert.ok(Number.isFinite(batch.now) && Number.isFinite(batch.hatlar.c1.at));
  const one = await (await handle(req('/api/hatlar/c1/araclar'), env, {}, u.deps)).json();
  assert.ok(Number.isFinite(one.now));
});

console.log('Live positions (worker + app): ' + passed + ' checks passed (offline).');
