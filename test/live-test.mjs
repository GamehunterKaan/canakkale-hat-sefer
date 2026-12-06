// Offline tests for live bus positions: the Cloudflare Worker that relays the
// municipality's vehicle API (live-proxy/worker.js) and the app's use of it in
// core.js (fetching, placing buses on a route, and the planner's live pass).
import assert from 'node:assert/strict';
import { handle } from '../live-proxy/worker.js';
import * as core from '../core.js';

let passed = 0;
async function test(name, fn) {
  try { await fn(); passed++; }
  catch (e) { e.message = name + ': ' + e.message; throw e; }
}

// ── Worker ────────────────────────────────────────────────────────────────────
const UP = 'https://ulasim.canakkale.bel.tr/api/hatlar/';
function upstream(answers) {
  const calls = [];
  const fetchImpl = async url => {
    calls.push(url);
    const slug = url.slice(UP.length).split('/')[0];
    const a = answers[slug];
    if (a === undefined || a instanceof Error) throw a || new Error('no route');
    if (typeof a === 'number') return new Response('err', { status: a });
    return new Response(JSON.stringify(a), { headers: { 'Content-Type': 'application/json' } });
  };
  const store = new Map();
  const cache = { match: async req => store.get(req.url)?.clone(), put: async (req, res) => { store.set(req.url, res); } };
  return { calls, deps: { fetchImpl, cache }, store };
}
const env = { ALLOWED_ORIGINS: 'https://17hatsefer.kaangultekin.net' };
const req = (path, { origin = 'https://17hatsefer.kaangultekin.net', method = 'GET' } = {}) =>
  new Request('https://live.example.workers.dev' + path, { method, headers: origin ? { Origin: origin } : {} });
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

await test('answers are shared through the cache', async () => {
  const u = upstream({ c1: sample });
  await handle(req('/api/hatlar/c1/araclar'), env, {}, u.deps);
  await handle(req('/api/hatlar/c1/araclar'), env, {}, u.deps);
  assert.equal(u.calls.length, 1);
});

await test('other origins get no CORS grant; localhost does', async () => {
  const u = upstream({ c1: sample });
  const other = await handle(req('/api/hatlar/c1/araclar', { origin: 'https://evil.example' }), env, {}, u.deps);
  assert.equal(other.headers.get('Access-Control-Allow-Origin'), null);
  const dev = await handle(req('/api/hatlar/c1/araclar', { origin: 'http://localhost:8080' }), env, {}, u.deps);
  assert.equal(dev.headers.get('Access-Control-Allow-Origin'), 'http://localhost:8080');
  const pre = await handle(req('/api/hatlar/c1/araclar', { method: 'OPTIONS' }), env, {}, u.deps);
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get('Access-Control-Allow-Origin'), env.ALLOWED_ORIGINS);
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
  assert.equal((await handle(req('/api/hatlar/c960/araclar'), env, {}, u.deps)).status, 502);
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
  await core.fetchLiveLines(['l3', 'dead'], { fetchImpl, now: 5000 });
  assert.equal(calls.length, 2, 'recent answers (failures too) are reused');
  await core.fetchLiveLines(['l3'], { fetchImpl, now: 20000 });
  assert.equal(calls.length, 3, 'stale ones are asked again');
  const down = await core.fetchLiveLines(['x'], { fetchImpl: async () => { throw new Error('offline'); }, now: 30000 });
  assert.equal(down.get('x'), null, 'never throws');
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

console.log('Live positions (worker + app): ' + passed + ' checks passed (offline).');
