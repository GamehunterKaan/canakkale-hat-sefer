// Browser checks for ui.js: the page is served from this checkout and driven in
// headless Edge or Chrome over raw CDP (no dependency). Not part of `npm test`,
// because it needs a browser:
//
//   node test/ui-test.mjs            all cases
//   node test/ui-test.mjs clock xss  only these
//
// Set BROWSER_BIN to use another Chromium. Without any browser it prints
// "skipped" and exits 0. The clock is faked and every outside host but the
// Leaflet CDN is blocked, so walks are the straight-line estimates and there are
// no live buses.

import http from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const only = process.argv.slice(2);

const BROWSER = [
  process.env.BROWSER_BIN,
  ...[process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA].filter(Boolean)
    .flatMap(d => [join(d, 'Microsoft/Edge/Application/msedge.exe'), join(d, 'Google/Chrome/Application/chrome.exe')]),
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/microsoft-edge', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
].find(p => p && existsSync(p));
if (!BROWSER) { console.log('ui-test: skipped (no Edge or Chrome found; set BROWSER_BIN)'); process.exit(0); }

let pass = 0, fail = 0;
const ck = (name, cond, info) => {
  if (cond) pass++;
  else { fail++; console.log(`   \x1b[31m✗\x1b[0m ${name}${info !== undefined ? '  → ' + JSON.stringify(info) : ''}`); }
};
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ── Server ──────────────────────────────────────────────────────────────────
// ui.js gets a hook that evaluates in module scope. The timetable is cut down to
// the regular weekday and weekend ones, so the cases do not depend on what the
// municipality published for some day.
const broken = new Set();   // file names answered with 503
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json', '.css': 'text/css',
  '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json' };
const server = http.createServer((q, r) => {
  let p = decodeURIComponent(q.url.split('?')[0]);
  if (p === '/') p = '/index.html';
  const f = join(ROOT, p);
  if (broken.has(p.split('/').pop())) { r.writeHead(503); return r.end(); }
  if (p.includes('..') || !existsSync(f) || !extname(f)) { r.writeHead(404); return r.end(); }
  let body = readFileSync(f);
  if (p === '/ui.js') body += '\n;window.E = s => eval(s);';
  if (p === '/data/schedule.json') {
    const d = JSON.parse(body);
    d.schedules = d.schedules.filter(s => s.kind === 'weekday' || s.kind === 'weekend');
    body = JSON.stringify(d);
  }
  r.writeHead(200, { 'content-type': TYPES[extname(f)] || 'application/octet-stream', 'cache-control': 'no-store' });
  r.end(body);
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const BASE = `http://localhost:${server.address().port}/`;

// ── Browser ─────────────────────────────────────────────────────────────────
// One profile, reused by every run; each case starts with empty site data.
const profile = join(tmpdir(), '17hatsefer-ui-test');
const browser = spawn(BROWSER, ['--headless=new', '--remote-debugging-port=0', '--user-data-dir=' + profile, '--no-first-run',
  '--no-default-browser-check', '--disable-gpu', '--window-size=420,850', '--lang=en', 'about:blank'], { stdio: 'ignore' });
const exited = new Promise(r => browser.once('exit', r));
// The browser picks a free port and writes it to its profile.
const api = (path, opts) => fetch(`http://127.0.0.1:${readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0]}/json/${path}`, opts);
let version = null;
for (let i = 0; i < 480 && !version; i++) {
  try { version = await (await api('version')).json(); } catch { await sleep(250); }
}
if (!version) { console.log('ui-test: the browser did not start'); browser.kill(); process.exit(1); }

async function socket(url) {
  const ws = new WebSocket(url), waiting = new Map(), on = {};
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  ws.onmessage = m => {
    const d = JSON.parse(m.data);
    if (d.id) { waiting.get(d.id)?.(d); waiting.delete(d.id); } else on[d.method]?.(d.params);
  };
  let id = 0;
  const cmd = (method, params = {}) => new Promise((r, j) => {
    waiting.set(++id, r); ws.send(JSON.stringify({ id, method, params }));
    setTimeout(() => j(new Error('timeout: ' + method)), 120000).unref();
  });
  return { ws, cmd, on };
}

// Runs in every page before its own scripts: helpers for the cases (window.H)
// and the fake clock (H.pass(minutes) moves it on).
function setup(date, sw) {
  const R = Date;
  let off = date ? new R(date).getTime() - R.now() : 0;
  if (date) window.Date = class extends R {
    constructor(...a) { if (a.length) super(...a); else super(R.now() + off); }
    static now() { return R.now() + off; }
  };
  if (!sw && window.ServiceWorkerContainer) ServiceWorkerContainer.prototype.register = () => new Promise(() => {});
  const H = window.H = {
    vibrations: 0,
    pass: min => { off += min * 60000; },
    wait: ms => new Promise(r => setTimeout(r, ms)),
    until: async (f, ms = 30000) => { for (const end = R.now() + ms; R.now() < end; await H.wait(50)) { const v = await f(); if (v) return v; } return null; },
    resume: () => document.dispatchEvent(new Event('visibilitychange')),
    $: s => document.querySelector(s), $$: s => [...document.querySelectorAll(s)],
    path: (code, dir = '0') => E('getPathCache()').find(p => p.path.displayRouteCode === code && String(p.path.direction) === dir).path,
    planned: () => H.until(() => !H.$('#results .p-spinner')),
    plan: async (a, b) => { E('applyPoint')(+a.lat, +a.lng, 'origin'); E('applyPoint')(+b.lat, +b.lng, 'dest'); await H.planned(); },
    customTime: async v => { document.getElementById('custom-time-input').value = v; E('applyCustomTime')(); await H.planned(); },
    clock: () => H.$('#btnPlanTime').innerText.trim(),
  };
  navigator.vibrate = () => { H.vibrations++; return true; };
}

async function open({ date = null, tz = 'Europe/Istanbul', sw = false, lang = 'en', ready = true, url = '', onboarded = true } = {}) {
  const t = await (await api('new?about:blank', { method: 'PUT' })).json();
  const { ws, cmd, on } = await socket(t.webSocketDebuggerUrl);
  const page = { loads: 0, errors: [], cmd };
  on['Page.frameNavigated'] = p => { if (!p.frame.parentId && p.frame.url.startsWith('http')) page.loads++; };
  on['Runtime.exceptionThrown'] = p => page.errors.push((p.exceptionDetails.exception?.description || p.exceptionDetails.text).slice(0, 200));
  await cmd('Page.enable'); await cmd('Runtime.enable'); await cmd('Network.enable');
  await cmd('Emulation.setTimezoneOverride', { timezoneId: tz });
  await cmd('Network.setBlockedURLs', { urls: ['*valhalla*', '*photon*', '*17hatsefer-live*', '*openstreetmap.org*', '*googletagmanager*', '*cloudflareinsights*'] });
  await cmd('Storage.clearDataForOrigin', { origin: BASE.slice(0, -1), storageTypes: 'all' });   // tabs share the profile
  await cmd('Page.addScriptToEvaluateOnNewDocument', { source: `(${setup})(${JSON.stringify(date)}, ${sw});`
    + (onboarded ? `localStorage.setItem('onboarded_v2','1');` : '')
    + `if(!localStorage.getItem('bm_settings_v1'))localStorage.setItem('bm_settings_v1','{"lang":"${lang}"}');` });
  // Runs fn in the page; its return value comes back as JSON.
  page.run = async (fn, ...args) => {
    const r = await cmd('Runtime.evaluate', { expression: `(${fn})(...${JSON.stringify(args)})`, awaitPromise: true, returnByValue: true });
    if (r.result.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description || r.result.exceptionDetails.text);
    return r.result.result.value;
  };
  page.close = async () => { ws.close(); await api('close/' + t.id); };
  await cmd('Page.navigate', { url: BASE + url });
  if (ready && !await page.run(async () => {
    for (let i = 0; i < 1200; i++) {
      if (window.E && E('allStops.size') && E('!!getSchedule()') && document.getElementById('schedTabs').children.length) return true;
      await new Promise(r => setTimeout(r, 50));
    }
  })) throw new Error('the page did not become ready: ' + page.errors.join(' | '));
  return page;
}

const cases = [];
const test = (id, name, opts, fn) => cases.push({ id, name, opts, fn });

// ── Timetable tab ───────────────────────────────────────────────────────────
test('day', 'the timetable follows the service day', { date: '2026-12-18T23:50:00+03:00' }, async p => {
  const r = await p.run(() => {
    const shown = () => H.$('.sched-content.visible')?.id, o = {};
    E('showScreen')('schedule');
    o.friday = shown();
    H.pass(11); E('scheduleTick')(); o.sat0001 = shown();
    H.pass(8 * 60); H.resume(); o.sat0801 = shown();
    H.$('.s-tab-btn[data-sid="weekday"]').click();
    H.pass(24 * 60); E('scheduleTick')(); o.sundayPicked = shown();
    H.$('.s-tab-btn[data-sid="weekend"]').click();
    H.pass(24 * 60); E('scheduleTick')(); o.mondayToday = shown();
    return o;
  });
  ck('Friday evening shows weekday', r.friday === 'routes-weekday', r);
  ck('after midnight it is still Friday’s service day', r.sat0001 === 'routes-weekday', r);
  ck('Saturday morning shows weekend on return to the app', r.sat0801 === 'routes-weekend', r);
  ck('a tab the user opened stays open over the day change', r.sundayPicked === 'routes-weekday', r);
  ck('going back to today’s tab follows the day again', r.mondayToday === 'routes-weekday', r);
});

test('chips', 'only today’s tab has past / next marks', { date: '2026-12-22T15:00:00+03:00' }, async p => {
  const r = await p.run(() => {
    const marks = id => H.$$('#routes-' + id + ' .time-chip.past, #routes-' + id + ' .time-chip.next').length;
    const tab = id => H.$('.s-tab-btn[data-sid="' + id + '"]').click();
    E('showScreen')('schedule');
    const o = { today: marks('weekday') };
    tab('weekend'); E('highlightNextTimes')(); o.other = marks('weekend');
    tab('weekday'); o.back = marks('weekday');
    return o;
  });
  ck('today’s tab is marked', r.today > 0 && r.back === r.today, r);
  ck('another day’s tab is not', r.other === 0, r);
});

test('retry', 'failed first loads are retried', { ready: false, before: () => { broken.add('schedule.json'); broken.add('stops.json'); } }, async p => {
  const failed = await p.run(() => H.until(() => window.E && /Could not load/.test(H.$('#schedMsg').textContent) && /Could not load/.test(H.$('#hint').textContent)));
  ck('both failures are shown', failed, failed);
  const said = await p.run(() => H.$('#schedMsg').textContent + ' ' + H.$('#hint').textContent);
  ck('in English', !/[çğışöü]/i.test(said), said);
  broken.clear();
  const r = await p.run(async () => {
    window.dispatchEvent(new Event('online'));
    await H.until(() => H.$('#schedTabs').children.length && E('allStops.size'), 15000);
    return { tabs: H.$('#schedTabs').children.length, stops: E('allStops.size'), loading: H.$('#schedLoading').style.display, hint: H.$('#hint').textContent };
  });
  ck('the timetable appears once the network is back', r.tabs === 2 && r.loading === 'none', r);
  ck('the stops load too', r.stops > 0 && !/Could not/.test(r.hint), r);
});

// ── Planned time ────────────────────────────────────────────────────────────
test('clock', 'a chosen time stays put', { date: '2026-12-22T15:00:00+03:00' }, async p => {
  const r = await p.run(async () => {
    const st = H.path('Ç3').busStopList, o = {};
    await H.plan(st[2], st[14]);
    await H.customTime('18:30');
    const m = E('currentMatches').find(m => !m.isMultiLeg);
    const shared = () => new URLSearchParams(E('_tripShareUrl')(m).split('?')[1]).get('t');
    E('showTripDetail')(m);
    o.chips = H.$$('.dep-chip').map(c => c.textContent);
    o.at1500 = [H.clock(), shared()];
    H.pass(10); o.at1510 = [H.clock(), shared()];
    H.pass(210); E('planClockTick')(); o.at1840 = [H.clock(), shared(), E('planningAhead()')];
    E('setPlanOffset')(30); o.preset = shared();
    return o;
  });
  ck('the button and the link say 18:30', r.at1500.join() === '18:30,18:30', r);
  ck('ten minutes later they still do', r.at1510.join() === '18:30,18:30', r);
  ck('once it has passed the plan is for now', r.at1840.join() === 'Now,18:40,false', r);
  ck('a preset stays relative', r.preset === '19:10', r);
  ck('departure chips start at the chosen time', r.chips.length === 5 && r.chips[0] >= '18:30' && r.chips[0] < '20:30', r.chips);
});

test('tomorrow', 'a time past today is planned on tomorrow’s timetable', { date: '2026-12-18T20:00:00+03:00' }, async p => {
  const r = await p.run(async () => {
    const st = H.path('Ç10').busStopList, o = {};
    const codes = () => E('currentMatches').flatMap(m => m.isMultiLeg ? [m.leg1, m.leg2] : [m]).map(l => l.path.displayRouteCode);
    const weekend = E('getSchedule()').schedules.find(s => s.kind === 'weekend').routes;
    await H.plan(st[2], st[14]); o.friday = codes();
    await H.customTime('09:00');
    o.saturday = codes(); o.notRunning = o.saturday.filter(c => !weekend[c]);
    o.clock = H.clock(); o.hint = H.$('#hint').textContent;
    const m = E('currentMatches').find(m => !m.isMultiLeg);
    if (m) {
      E('showTripDetail')(m);
      o.wait = H.$('.wait-sched').parentElement.innerText;
      o.chips = H.$$('.dep-chip').map(c => c.textContent);
      o.times = E('schedTripsForPath')(weekend[m.path.displayRouteCode], m.path).map(x => x.time);
      o.totals = [H.$('#trip-total-value').textContent, m._eta];
    }
    H.pass(4 * 60 + 5); E('planClockTick')(); o.afterMidnight = H.clock();
    await H.customTime('01:00'); o.tonight = [H.clock(), E('planDay()')];
    return o;
  });
  ck('only lines that run on Saturday are offered', r.saturday.length > 0 && !r.notRunning.length, r);
  ck('the button and the hint say tomorrow', r.clock === '09:00 (tomorrow)' && r.hint.includes('09:00 (tomorrow)'), r);
  ck('the trip detail shows Saturday’s departures', r.wait && /Tomorrow/.test(r.wait) && r.chips.every(c => r.times.includes(c)), r);
  ck('and adds up to the planner’s estimate', r.totals && Math.abs(parseInt(r.totals[0].slice(1)) - r.totals[1]) <= 2, r.totals);
  ck('after midnight it is today', r.afterMidnight === '09:00', r);
  ck('01:00 is still tonight’s service', r.tonight.join() === '01:00,0', r);
});

test('link', 'a shared trip for a passed time is tomorrow’s', { date: '2026-12-18T20:00:00+03:00' }, async p => {
  const url = await p.run(async () => {
    const st = H.path('Ç3').busStopList;
    await H.plan(st[2], st[14]); await H.customTime('09:00');
    return E('_tripShareUrl')(E('currentMatches').find(m => !m.isMultiLeg)).split('?')[1];
  });
  const q = await open({ date: '2026-12-18T20:00:00+03:00', url: '?' + url });
  const r = await q.run(async () => {
    await H.until(() => E('tripMatch'), 15000);
    return { restored: !!E('tripMatch')?._restoredFromTripLink, clock: H.clock(), hint: H.$('#hint').textContent, day: E('planDay()') };
  }).finally(() => q.close());
  ck('restored on the next service day', r.restored && r.day === 1 && r.clock === '09:00 (tomorrow)' && /tomorrow/.test(r.hint), r);
});

test('timezone', 'the clock is Çanakkale’s, not the device’s', { date: '2026-12-22T15:00:00+03:00', tz: 'America/New_York' }, async p => {
  const r = await p.run(async () => {
    const st = H.path('Ç3').busStopList, o = {};
    await H.plan(st[2], st[14]);
    const m = E('currentMatches').find(m => !m.isMultiLeg);
    o.shared = new URLSearchParams(E('_tripShareUrl')(m).split('?')[1]).get('t');
    HTMLInputElement.prototype.showPicker = undefined;   // needs a real tap
    E('openCustomTime')(); o.prefill = H.$('#custom-time-input').value;
    await H.customTime('18:30'); o.offset = E('planOffset()');
    E('showScreen')('schedule');
    o.early = H.$$('#routes-weekday .time-chip.next').map(c => c.dataset.time).filter(t => t < '15:00' && t >= '04:00');
    return o;
  });
  ck('sharing, prefill and offset use 15:00', r.shared === '15:00' && r.prefill === '15:00' && r.offset === 210, r);
  ck('the timetable marks count from 15:00', !r.early.length, r);
});

test('loop', 'a line that calls at a stop twice', { date: '2026-12-22T12:00:00+03:00' }, async p => {
  const r = await p.run(async () => {
    const o = {};
    // Any loop will do: ride from mid-route to the second call at the repeated stop.
    for (const pe of E('getPathCache()')) {
      const st = pe.path.busStopList, first = st.findIndex((s, i) => st.some((x, j) => j > i && x.stopId === s.stopId));
      if (first < 0) continue;
      const last = st.findLastIndex(s => s.stopId === st[first].stopId), from = first + 5;
      if (last - from < 5) continue;
      await H.plan(st[from], st[last]);
      const m = E('currentMatches').find(m => !m.isMultiLeg && m.path === pe.path && m.alight.stopId === st[last].stopId);
      if (!m) continue;
      o.line = pe.path.displayRouteCode; o.idx = [m.boardIdx, m.alightIdx, last];
      E('showTripDetail')(m);
      o.detail = H.$('#results').innerText; o.stops = H.$$('.tl-item').length;
      o.marks = [H.$$('.tl-badge.board').length, H.$$('.tl-badge.alight').length];
      E('startGuidedTrip')(m);
      const g = E('guided'); g.idx = g.steps.findIndex(s => s.type === 'RIDE'); E('guidedEnterStep')();
      const { bi, ai } = E('_gRideIdx')(g.steps[g.idx]);
      o.ride = [bi, ai]; o.guidedStops = H.$$('#guided-banner .tl-item').length;
      // Every hop of every line, drawn as a ride: none may take in another pass of the road.
      const L = window.L, len = pts => pts.reduce((d, x, i) => i ? d + L.latLng(pts[i - 1]).distanceTo(x) : 0, 0);
      o.hops = 0; o.tours = [];
      for (const { path } of E('getPathCache()')) path.busStopList.forEach((b, i, stops) => {
        const a = stops[i + 1];
        if (!a) return;
        E('drawGuidedStep')({ type: 'RIDE', path, stops, boardId: b.stopId, alightId: a.stopId, boardIdx: i, alightIdx: i + 1, boardStop: b, alightStop: a });
        const lines = []; window._map.eachLayer(l => { if (l.options?.color === '#f59e0b' && l.getLatLngs) lines.push(l.getLatLngs()); });
        const line = Math.round(lines.reduce((d, l) => d + len(l), 0)), crow = Math.round(len([[+b.lat, +b.lng], [+a.lat, +a.lng]]));
        o.hops++;
        if (line > 4 * crow + 500) o.tours.push(path.displayRouteCode + ' ' + b.stopName + ' ' + crow + ' → ' + line);
      });
      break;
    }
    return o;
  });
  ck('a loop trip is offered', !!r.line, r);
  ck('the detail knows its departure', r.line && !/999|unknown/.test(r.detail), r);
  ck('it lists the stops from board to alight', r.stops === r.idx?.[1] - r.idx?.[0] + 1 && r.marks.join() === '1,1', r);
  ck('no ride line takes in another pass of the road', r.hops > 500 && !r.tours.length, { hops: r.hops, tours: r.tours });
  ck('the guided ride runs forward', r.ride?.[1] > r.ride?.[0] && r.guidedStops === r.stops, r);
});

test('reject', 'a planner error does not leave the spinner on', { date: '2026-12-22T15:00:00+03:00' }, async p => {
  const r = await p.run(async () => {
    const st = H.path('Ç3').busStopList;
    E('getPathCache()').push({ get path() { throw new Error('test: broken path'); } });
    E('applyPoint')(+st[2].lat, +st[2].lng, 'origin'); E('applyPoint')(+st[14].lat, +st[14].lng, 'dest');
    await H.until(() => !H.$('#results .p-spinner'), 8000);
    return { spinner: !!H.$('#results .p-spinner'), hint: H.$('#hint').textContent, warn: H.$('#hint').className };
  });
  ck('the spinner is gone and the hint reports it', !r.spinner && r.warn === 'warn' && /Could not/.test(r.hint), r);
});

// ── Guided trip, stop view, tracker ─────────────────────────────────────────
test('guided', 'wake lock and get-off alert', { date: '2026-12-22T15:00:00+03:00' }, async p => {
  const r = await p.run(async () => {
    const locks = [], o = {};
    Object.defineProperty(navigator, 'wakeLock', { value: { request: async () => { const l = { released: false, release() { this.released = true; } }; locks.push(l); return l; } } });
    const st = H.path('Ç3').busStopList;
    await H.plan(st[2], st[14]);
    E('startGuidedTrip')(E('currentMatches').find(m => !m.isMultiLeg));
    await H.wait(50);
    H.resume(); await H.wait(50); o.held = locks.length;
    locks[0].released = true;
    H.resume(); await H.wait(50); o.again = locks.length;
    const g = E('guided'), i = g.steps.findIndex(s => s.type === 'RIDE'), ride = g.steps[i];
    const near = ride.stops[ride.stops.findIndex(s => s.stopId === ride.alightId) - 1];
    E('lastUserPos = { lat: ' + near.lat + ', lng: ' + near.lng + ' }');
    H.vibrations = 0; g.idx = i; E('guidedEnterStep')(); await H.wait(300); E('guidedRenderBanner')();
    o.alerts = H.vibrations;
    return o;
  });
  ck('a held wake lock is kept, a released one requested again', r.held === 1 && r.again === 2, r);
  ck('the get-off alert sounds once', r.alerts === 1, r);
});

test('transfer', 'a change at one stop is a guided step that moves on', { date: '2026-12-22T12:00:00+03:00' }, async p => {
  const r = await p.run(async () => {
    const S = [...E('allStops').values()], o = {};
    let hit = null;
    for (let i = 0; i < S.length && !hit; i += 9) for (let j = 4; j < S.length && !hit; j += 37) {
      const x = await E('planTrips')(S[i], S[j], { nowMins: 720, live: false, walkMatrix: async () => null });
      const m = x?.list.find(m => m.isMultiLeg && m.leg1.alight.stopId === m.leg2.board.stopId);
      if (m) hit = { m, a: S[i], b: S[j] };
    }
    if (!hit) return null;
    await H.plan(hit.a, hit.b);
    E('startGuidedTrip')(hit.m);
    const g = E('guided'), { leg1, leg2 } = hit.m, banner = () => H.$('#guided-banner .g-primary').textContent;
    const go = s => { E('lastUserPos = { lat: ' + s.lat + ', lng: ' + s.lng + ' }'); E('onGuidedPosition')(+s.lat, +s.lng); };
    g.idx = g.steps.findIndex(s => s.type === 'RIDE'); E('guidedEnterStep')();
    go(leg1.path.busStopList[leg1.alightIdx - 1]); go(leg1.alight);
    o.changing = [g.steps[g.idx].type, banner()];
    for (let k = leg2.boardIdx; k <= leg2.boardIdx + 3; k++) go(leg2.path.busStopList[k]);
    o.riding = [g.steps[g.idx].type, g.steps[g.idx].path === leg2.path, banner()];
    return o;
  });
  ck('a same-stop transfer exists in the data', !!r);
  ck('arriving at the stop shows the change', r?.changing[0] === 'WAIT' && /^Transfer: wait at the same stop/.test(r.changing[1]), r);
  ck('riding on moves to the second bus', r?.riding[0] === 'RIDE' && r.riding[1], r);
});

test('timers', 'stop refresh and tracker timers end with their view', { date: '2026-12-22T15:00:00+03:00' }, async p => {
  const r = await p.run(async () => {
    const o = {}, st = H.path('Ç3').busStopList, on = () => !!E('stopRefreshTimer') || !!E('openStopId') || !!E('_singleStopMarker');
    E('openStopOnMap')(st[5].stopId); o.open = on();
    E('setMode')('origin'); o.left = on();
    E('showSingleStopOnMap')(st[5].stopId);
    const first = E('trackRoute')('Ç3'); o.tracking = on();
    E('closeTrackPanel')(); await first;   // closed before its first answer
    o.closed = !!E('trackTimer');
    await E('trackRoute')('Ç3'); o.kept = !!E('trackTimer'); E('closeTrackPanel')();
    return o;
  });
  ck('the stop view refreshes while open', r.open, r);
  ck('it stops when the mode changes', !r.left, r);
  ck('it stops when the tracker opens', !r.tracking, r);
  ck('a tracker closed while loading leaves no timer', !r.closed, r);
  ck('an open tracker has its timer', r.kept, r);
});

test('walk', 'a failed walking route is asked again', {}, async p => {
  const r = await p.run(async () => {
    let calls = 0, down = true;
    const F = window.fetch, a = { lat: 40.15, lng: 26.41 }, b = { lat: 40.152, lng: 26.412 };
    window.fetch = (u, x) => !/valhalla/.test(u) ? F(u, x) : (calls++, down ? Promise.reject(new Error('down'))
      : Promise.resolve(new Response(JSON.stringify({ trip: { status: 0, summary: { length: .4, time: 300 }, legs: [{ shape: '' }] } }))));
    const o = { first: await E('fetchWalkingRoute')(a, b) };
    down = false;
    o.second = (await E('fetchWalkingRoute')(a, b))?.distance;
    await E('fetchWalkingRoute')(a, b); o.calls = calls;
    return o;
  });
  ck('retried after a failure, cached after a success', r.first === null && r.second === 400 && r.calls === 2, r);
});

// ── Page ────────────────────────────────────────────────────────────────────
test('sw', 'a first visit loads once', { sw: true, ready: false }, async p => {
  const controlled = await p.run(() => H.until(() => navigator.serviceWorker.controller, 60000).then(Boolean)).catch(() => true);
  await sleep(1500);
  ck('the service worker took control', controlled);
  ck('without reloading the page', p.loads === 1, p.loads);
});

test('xss', 'stop names are text', { date: '2026-12-22T15:00:00+03:00' }, async p => {
  const r = await p.run(async () => {
    const st = H.path('Ç3').busStopList;
    for (const s of [...st, ...E('allStops').values()]) s.stopName = '<img src=x onerror="window.pwned=1">';
    for (const rs of E('stopToRoutes').values()) rs.forEach(x => { x.routeCode = '<img src=x onerror="window.pwned=1">'; });
    await H.plan(st[2], st[14]);
    for (const m of E('currentMatches').slice(0, 3)) E('showTripDetail')(m);
    window._map.eachLayer(l => l.getTooltip?.() && l.openTooltip());
    E('openStopOnMap')(st[5].stopId);
    await E('trackRoute')('Ç3');
    window._map.eachLayer(l => l.getTooltip?.() && l.openTooltip());
    await H.wait(500);
    return { ran: !!window.pwned, img: document.querySelectorAll('img[src="x"]').length };
  });
  ck('no markup from the data runs', !r.ran && r.img === 0, r);
});

test('i18n', 'the English UI has no Turkish left', { date: '2026-12-22T15:00:00+03:00' }, async p => {
  const r = await p.run(async () => {
    const st = H.path('Ç3').busStopList, o = {};
    E('setPlanOffset')(30); o.half = H.$('#hint').textContent;
    E('setPlanOffset')(60); o.hour = H.$('#hint').textContent;
    E('setPlanOffset')(0);
    o.walk = E('_walkLabelMarker')([40.15, 26.4], 300, 400).options.icon.options.html;
    await H.plan(st[2], st[14]);
    E('currentTaxi = { km: 5, min: 9, tl: 350, coords: [[40.15, 26.4], [40.16, 26.41]] }');
    E('showTaxiRoute')();
    o.taxi = H.$$('.walk-label').map(e => e.textContent).join();
    o.toast = H.$('#updateToast').textContent.replace(/\s+/g, ' ').trim();
    const { STR } = await import('./core.js');
    o.missing = [Object.keys(STR.tr).filter(k => !(k in STR.en)), Object.keys(STR.en).filter(k => !(k in STR.tr))].flat();
    return o;
  });
  ck('preset hints', !/ dk| sa /.test(r.half + r.hour) && /30/.test(r.half), r);
  ck('walk and taxi labels', !/ dk/.test(r.walk + r.taxi) && /min/.test(r.walk) && /min/.test(r.taxi), r);
  ck('update toast', !/Yenile|Yeni/.test(r.toast) && r.toast.length > 0, r.toast);
  ck('both languages have the same keys', !r.missing.length, r.missing);
});

test('tiles', 'map tiles and credits', {}, async p => {
  const r = await p.run(() => {
    let tiles = null; window._map.eachLayer(l => { if (l instanceof L.TileLayer) tiles = l; });
    return { url: tiles._url, cors: tiles.options.crossOrigin, credit: H.$('.leaflet-control-attribution').innerHTML, download: !!H.$('#mapCacheBtn') };
  });
  ck('one tile host, with CORS', r.url === 'https://tile.openstreetmap.org/{z}/{x}/{y}.png' && r.cors === '', r);
  ck('credits', r.credit.includes('https://www.openstreetmap.org/copyright') && /OpenStreetMap contributors/.test(r.credit) && /Overture/.test(r.credit), r.credit);
  ck('no bulk download', !r.download, r);
});

// ── Run ─────────────────────────────────────────────────────────────────────
for (const c of cases) {
  if (only.length && !only.includes(c.id)) continue;
  console.log(`── ${c.id}: ${c.name}`);
  let page;
  try {
    c.opts.before?.();
    page = await open(c.opts);
    await c.fn(page);
    ck('no uncaught errors', !page.errors.length, page.errors);
  } catch (e) { ck('ran', false, e.message); }
  broken.clear();
  await page?.close().catch(() => {});
}

// Ask the browser to close (killing it can leave its processes behind), and wait:
// the next run cannot start while this one still holds the profile.
await (await socket(version.webSocketDebuggerUrl)).cmd('Browser.close').catch(() => {});
await Promise.race([exited, sleep(15000)]);
console.log(`\n${fail ? '\x1b[31m' + fail + ' failed\x1b[0m, ' : ''}\x1b[32m${pass} passed\x1b[0m`);
process.exit(fail ? 1 : 0);
