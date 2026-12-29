// Offline tests for the transit data builder (scripts/lib/ulasim.mjs), the
// hourly refresh (scripts/lib/transit-refresh.mjs) and the app code that reads
// what they publish. Run by `node scripts/fetch-transit.mjs --self-test`.
//
// Fixtures: test/fixtures/ulasim/ holds the municipality site as it was read
// on 2026-12-06 — the network (/api/rota/ag) and every line page (/hatlar/<slug>)
// — and, read on 2026-12-08, the line index (/hatlar, index.html.gz) and the
// pages of the lines it lists beyond the network (extra-<slug>.html.gz: ÇT3
// Ekspres, with a weekday timetable; OGR1 and OGR2, with none yet).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, existsSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import vm from 'node:vm';
import { NETWORK_URL, LINES_PAGE, lineUrl, printUrl, parseLinePage, parseLinesIndex, buildNetwork, misplacedStops, buildSchedules,
  validateSchedules, jsonObjectAt, cleanColumn, tableToBlock } from '../scripts/lib/ulasim.mjs';
import { refreshTransit, sameData, lostDirections, shrunk } from '../scripts/lib/transit-refresh.mjs';
import { scheduleHealth, STR, scheduleForDay, createT, schedDepartures, _schedFrame, _tmMin,
  findSchedEntry, pickSchedDir, schedTimesForPath } from '../core.js';

let passed = 0;
async function test(name, fn) {
  try { await fn(); passed++; }
  catch (e) { e.message = name + ': ' + e.message; throw e; }
}

const FIX = new URL('./fixtures/ulasim/', import.meta.url);
const gz = name => gunzipSync(readFileSync(new URL(name, FIX))).toString('utf8');
const networkText = gz('network.json.gz');
const slugs = readdirSync(FIX).map(f => f.match(/^line-(.+)\.html\.gz$/)?.[1]).filter(Boolean).sort();
const pages = new Map(slugs.map(s => [s, gz(`line-${s}.html.gz`)]));
const indexHtml = gz('index.html.gz');
const extraSlugs = readdirSync(FIX).map(f => f.match(/^extra-(.+)\.html\.gz$/)?.[1]).filter(Boolean).sort();
const extraPages = new Map(extraSlugs.map(s => [s, gz(`extra-${s}.html.gz`)]));
const departures = d => [...new Set([...(d?.times || []), ...(d?.trips || []).filter(t => t.from).map(t => t.time)])];

const root = mkdtempSync(join(tmpdir(), 'transit-test-'));
try {
  // ── Builder ───────────────────────────────────────────────────────────────
  const networkWarnings = [];
  const network = buildNetwork(JSON.parse(networkText), networkWarnings);
  const lines = new Map(slugs.map(s => [s, parseLinePage(pages.get(s), s)]));
  const { schedules, warnings } = buildSchedules(network, lines);
  const weekday = schedules.find(s => s.kind === 'weekday'), weekend = schedules.find(s => s.kind === 'weekend');
  const friday = schedules.find(s => s.id === 'recurring-cuma');

  await test('the network has every line, each with its two directions on a drawn shape', () => {
    assert.equal(network.routes.length, 17);
    assert.deepEqual(network.routes.map(r => r.slug).sort(), slugs);
    // stops and stopToRoutes are Map entries ([id, value] pairs), as the app loads them.
    const stopIds = new Set(network.stops.map(([id]) => id));
    for (const r of network.routes) {
      assert.match(r.routeColor, /^[0-9A-F]{6}$/, r.slug);
      assert.match(r.displayRouteCode, /^Ç/, r.slug);
      const paths = network.paths.filter(p => p.route.slug === r.slug);
      assert.deepEqual(paths.map(p => p.path.direction).sort(), ['0', '1'], r.slug);
      for (const { path } of paths) {
        assert.ok(path.pointList.length > 10 && path.busStopList.length > 2, path.path_code);
        assert.equal(path.displayRouteCode, r.displayRouteCode);
        assert.equal(path.slug, r.slug);
        assert.ok(path.busStopList.every(s => stopIds.has(s.stopId)), path.path_code + ' stops are listed');
      }
    }
    // stopToRoutes: each stop lists the route directions that call there.
    const [stopId, entries] = network.stopToRoutes[0];
    assert.ok(entries.length > 0);
    assert.ok(entries.every(e => network.paths.some(p => p.path.displayRouteCode === e.routeCode
      && p.path.direction === String(e.direction) && p.path.busStopList.some(s => s.stopId === stopId))));
  });

  await test('a stop listed again far off its route is dropped; a loop that really calls twice keeps both calls', () => {
    const raw = JSON.parse(networkText);
    const listed = (slug, yon) => raw.yonler.find(y => raw.hatlar[y.hat].slug === slug && String(y.yon) === yon).duraklar.map(k => raw.duraklar[k].id);
    const stops = (slug, yon) => network.paths.find(p => p.path.slug === slug && p.path.direction === yon).path.busStopList;
    // Ç4 Ekspres direction 1: Anafartalar Kampüsü (84) again between two campus stops.
    const c4 = stops('c4-ekspres', '1');
    assert.equal(listed('c4-ekspres', '1').length, 27);
    assert.equal(c4.length, 26);
    assert.deepEqual(c4.filter(s => s.stopId === '84').map(s => s.seq), ['4']);
    assert.deepEqual(c4.map(s => s.seq), c4.map((_, i) => String(i + 1)));
    assert.deepEqual(networkWarnings, ['Ç4 Ekspres direction 1: dropped stop 25, Anafartalar Kampüsü (84), '
      + 'listed again far off the route between Mühendislik Fakültesi and Ardes Yurt']);
    // Ç5 direction 1 calls at Kerime Sultan Yurt (434) twice on its loop; Ç5 and Ç10 end where they began.
    assert.equal(stops('c5', '1').filter(s => s.stopId === '434').length, 2);
    // No other direction loses or reorders a stop.
    for (const { path } of network.paths) if (path.path_code !== 'c4-ekspres-1')
      assert.deepEqual(path.busStopList.map(s => s.stopId), listed(path.slug, path.direction), path.path_code);
    // The rule itself: a far repeat between close neighbours goes; a near or first one stays.
    const at = (id, lat, lng) => ({ id, lat, lng });
    const line = [at('a', 40.10, 26.40), at('b', 40.11, 26.40), at('c', 40.12, 26.40), at('d', 40.121, 26.40)];
    assert.deepEqual(misplacedStops([...line.slice(0, 3), at('a', 40.10, 26.40), at('g', 40.09, 26.40)]), []); // its neighbours are far apart too
    assert.deepEqual(misplacedStops([line[0], line[1], line[2], at('a', 40.10, 26.40), at('e', 40.1205, 26.40), line[3]]), [3]);
    assert.deepEqual(misplacedStops([line[0], line[1], at('x', 40.15, 26.40), line[2], line[3]]), []); // not listed before
    assert.deepEqual(misplacedStops([line[0], line[1], line[2], line[3], at('c', 40.1201, 26.40), at('f', 40.1203, 26.40)]), []); // calls again nearby
  });

  await test('every line page yields timetables that validate', () => {
    assert.deepEqual(validateSchedules(schedules), []);
    assert.equal(Object.keys(weekday.routes).length, 17);
    assert.ok(Object.keys(weekend.routes).length >= 10);
    assert.deepEqual(friday.weekdays, [5]);
    assert.ok(Object.keys(friday.routes).length >= 1);
    assert.ok(warnings.every(w => typeof w === 'string'));
    for (const schedule of schedules) for (const [code, route] of Object.entries(schedule.routes)) {
      assert.equal(route.code, code);
      assert.equal(route.url, printUrl(route.slug, schedule.gun));
      assert.deepEqual([route.dir0.yon, route.dir1.yon], ['0', '1'], `${schedule.id}/${code}`);
      assert.ok(departures(route.dir0).length + departures(route.dir1).length > 0, `${schedule.id}/${code}`);
    }
  });

  await test('each timetable is matched to the direction it runs', () => {
    // The table's first column is the stop the bus leaves from; it is the
    // first or an early stop of the path given the same yon.
    for (const route of network.routes) {
      const entry = weekday.routes[route.displayRouteCode];
      let served = 0;
      for (const { path } of network.paths.filter(p => p.route.slug === route.slug)) {
        // A direction with no table of its own (Ç5 runs one way on weekdays)
        // gets no timetable rather than the other direction's.
        const dir = pickSchedDir(entry, path), block = entry[`dir${path.direction}`];
        if (!departures(block).length) { assert.equal(dir, null, path.path_code); continue; }
        assert.equal(entry[dir].yon, path.direction, path.path_code);
        assert.ok(schedTimesForPath(entry, path).length > 0, path.path_code + ' has departures');
        served++;
      }
      assert.ok(served > 0, route.slug);
    }
  });

  await test('stop offsets come from the timetables: zero at the start, never decreasing', () => {
    for (const { path } of network.paths) {
      const offs = path.busStopList.map(s => Number(s.arrival_offset));
      assert.equal(offs[0], 0, path.path_code);
      assert.ok(offs.every((o, i) => Number.isFinite(o) && (i === 0 || o >= offs[i - 1])), path.path_code);
      const mins = offs.at(-1) / 60;
      assert.ok(mins > 5 && mins < 150, `${path.path_code}: ${mins} min end to end`);
    }
  });

  await test('upcoming timetables published as PDFs are reported', () => {
    const up = [...lines].flatMap(([slug, p]) => p.upcoming.map(u => ({ slug, ...u })));
    assert.ok(up.some(u => u.slug === 'c11k' && u.gun === 'cuma' && u.from === '2026-12-11'), JSON.stringify(up));
    assert.ok(up.every(u => u.url.startsWith(lineUrl(u.slug) + '/yeni-cizelge?gun=')));
  });

  await test('a page in an unknown shape fails loudly', () => {
    assert.throws(() => parseLinePage('<html><body>Bakım çalışması</body></html>', 'c1'), /no Next\.js data/);
    const page = pages.get('c1');
    assert.throws(() => parseLinePage(page.replaceAll('tablolar', 'tables'), 'c1'), /no timetable tables/);
    assert.throws(() => parseLinePage(page.replace(/(\\"saatler\\":\[\\")\d\d:\d\d/, '$17:5x'), 'c1'), /invalid clock time/);
  });

  await test('timetable helpers: balanced JSON, column names, trip notes', () => {
    assert.deepEqual(jsonObjectAt('x {"a":"}{","b":[{}]} y', 2), { a: '}{', b: [{}] });
    assert.equal(cleanColumn(' Otogar  Kalkış '), 'Otogar');
    const { block } = tableToBlock({ gun: 'hafta_ici', yon: 'gidis', duraklar: ['Merkez', 'Kampüs'], seferler: [
      { saatler: ['07:00', '07:20'] },
      { saatler: [null, '08:20'], not: '' },
      { saatler: ['09:00', null], not: 'Kepez\'e kadar gider' },
    ] }, '0');
    assert.equal(block.label, 'Merkez');
    assert.ok(block.times.includes('07:00') && block.times.includes('09:00'));
  });

  await test('lostDirections catches a page that dropped a direction', () => {
    const before = [{ id: 'weekday', routes: { 'Ç1': { slug: 'c1', dir0: { times: ['08:00'] }, dir1: { times: ['09:00'] } } } }];
    const after = [{ id: 'weekday', routes: { 'Ç1': { slug: 'c1', dir0: { times: ['08:00'] }, dir1: { times: [] } } } }];
    assert.equal(lostDirections(after, before).length, 1);
    assert.equal(lostDirections(before, before).length, 0);
    // A whole line gone from the new timetables counts as every direction lost…
    assert.deepEqual(lostDirections([{ id: 'weekday', routes: {} }], before).map(l => l.message), ['weekday/Ç1: 2 of 2 directions lost their departures']);
    assert.equal(lostDirections([], before).length, 1, 'even a missing day type');
    // …unless the line is no longer one the run looks for.
    assert.equal(lostDirections([{ id: 'weekday', routes: {} }], before, new Set(['c2'])).length, 0);
    assert.equal(lostDirections([{ id: 'weekday', routes: {} }], before, new Set(['c1'])).length, 1);
    // A Friday-only override ending is not a lost line while its regular timetable stays…
    const line = (slug, ...times) => ({ slug, dir0: { times: [times[0]] }, dir1: { times: [times[1]] } });
    const friday = { id: 'recurring-cuma', kind: 'recurring', routes: { 'Ç1': line('c1', '08:15', '09:15'), 'Ç2': line('c2', '08:30', '09:30') } };
    const weekdays = { id: 'weekday', kind: 'weekday', routes: { 'Ç1': line('c1', '08:00', '09:00'), 'Ç2': line('c2', '08:30', '09:30') } };
    assert.equal(lostDirections([weekdays, { ...friday, routes: { 'Ç2': friday.routes['Ç2'] } }], [weekdays, friday]).length, 0);
    // …but one direction of a Friday entry that stays is still a loss,
    const oneWay = { ...friday.routes['Ç1'], dir1: { times: [] } };
    assert.equal(lostDirections([weekdays, { ...friday, routes: { ...friday.routes, 'Ç1': oneWay } }], [weekdays, friday]).length, 1);
    // and so is a line leaving a weekday timetable, or every timetable at once.
    assert.equal(lostDirections([{ ...weekdays, routes: { 'Ç2': weekdays.routes['Ç2'] } }, friday], [weekdays, friday]).length, 1);
    assert.deepEqual(lostDirections([{ ...weekdays, routes: { 'Ç2': weekdays.routes['Ç2'] } }, { ...friday, routes: { 'Ç2': friday.routes['Ç2'] } }], [weekdays, friday]).map(l => l.message),
      ['weekday/Ç1: 2 of 2 directions lost their departures', 'recurring-cuma/Ç1: 2 of 2 directions lost their departures']);
    assert.ok(sameData({ fetchedAt: 1, a: { x: 1, y: 2 } }, { a: { y: 2, x: 1 }, fetchedAt: 2 }));
  });

  // ── Refresh orchestration ────────────────────────────────────────────────
  let caseIndex = 0;
  const now = Date.UTC(2026, 11, 6, 12);
  function harness() {
    const dir = join(root, String(caseIndex++));
    const state = { fail: new Set(), override: new Map() };
    const options = { outputDir: join(dir, 'data'), diagnosticsDir: join(dir, 'diag'), now, log() {},
      fetchText: async url => {
        if (state.fail.has(url)) throw new Error('Injected fetch failure');
        if (state.override.has(url)) return state.override.get(url);
        if (url === NETWORK_URL) return networkText;
        if (url === LINES_PAGE) return indexHtml;
        const slug = slugs.find(s => lineUrl(s) === url);
        if (slug) return pages.get(slug);
        const extra = extraSlugs.find(s => lineUrl(s) === url);
        if (!extra) throw new Error('Unexpected URL ' + url);
        return extraPages.get(extra);
      } };
    const run = extra => refreshTransit({ ...options, ...extra });
    const read = name => JSON.parse(readFileSync(join(options.outputDir, name), 'utf8'));
    const raw = name => readFileSync(join(options.outputDir, name), 'utf8');
    return { state, options, run, read, raw };
  }

  await test('a first run publishes stops, timetables and a passing status', async () => {
    const h = harness();
    const r = await h.run();
    assert.equal(r.ok, true, r.report.errors.join('\n'));
    assert.ok(r.changed && r.stopsChanged && r.statusChanged);
    const status = h.read('schedule-status.json');
    assert.equal(status.state, 'ok');
    assert.equal(status.sourcePage, LINES_PAGE);
    // network + line index + 17 network lines + ÇT3 Ekspres, OGR1, OGR2
    assert.equal(status.sources.length, 22);
    // OGR1 and OGR2 have no timetable yet: checked, nothing to fingerprint.
    assert.ok(status.sources.every(s => s.state === 'ok' && (/^ogr/.test(s.id) || /^[0-9a-f]{64}$/.test(s.sha256))));
    assert.ok(status.upcoming?.length);
    assert.equal(h.read('schedule.json').schedules.length, schedules.length);
    assert.equal(h.read('stops.json').routes.length, 17);
    assert.ok(existsSync(join(h.options.diagnosticsDir, 'report.json')));
  });

  await test('the line index lists every line, with its code, name and color', () => {
    const index = parseLinesIndex(indexHtml);
    assert.equal(index.length, 20);
    assert.deepEqual(index.filter(l => !slugs.includes(l.slug)).map(l => l.slug).sort(), extraSlugs);
    assert.deepEqual(index.find(l => l.slug === 'ct3-ekspres'),
      { slug: 'ct3-ekspres', code: 'ÇT3 Ekspres', name: 'Eski Hastane– M.A.E. Devlet Hastanesi', color: '#acaaaa' });
    assert.ok(index.every(l => l.code && l.name && /^#[0-9a-f]{6}$/i.test(l.color)), 'every line is complete');
    assert.throws(() => parseLinesIndex('<html>maintenance</html>'));
  });

  await test('lines outside the network are published as timetable-only', async () => {
    const h = harness();
    const r = await h.run();
    assert.equal(r.ok, true, r.report.errors.join('\n'));
    const published = h.read('schedule.json').schedules;
    const day = published.find(s => s.id === 'weekday');
    const e = day.routes['ÇT3 Ekspres'];
    assert.equal(e.timetableOnly, true);
    assert.equal(e.slug, 'ct3-ekspres');
    assert.equal(e.color, '#acaaaa');
    assert.equal(e.url, printUrl('ct3-ekspres', 'hafta_ici'));
    assert.deepEqual([e.dir0.label, e.dir1.label], ['Eski Hastane', 'M.A.E. Devlet Hastanesi']);
    assert.deepEqual([departures(e.dir0).length, departures(e.dir1).length], [29, 29]);
    assert.equal(departures(e.dir0)[0], '07:20');
    // Weekdays only; no OGR timetable; network lines are not marked.
    assert.ok(published.filter(s => s.id !== 'weekday').every(s => !s.routes['ÇT3 Ekspres']));
    assert.ok(published.every(s => Object.values(s.routes).every(x => !/^OGR/i.test(x.code))));
    assert.ok(Object.values(day.routes).filter(x => x !== e).every(x => !x.timetableOnly && !x.color));
    // It is no network route: the regular ÇT3 still finds its own timetable.
    assert.equal(h.read('stops.json').routes.length, 17);
    assert.equal(findSchedEntry(day.routes, 'ÇT3').slug, 'ct3');
    assert.ok(r.report.upcoming.some(u => u.line === 'ÇT3 Ekspres' && u.from === '2026-12-14'));
  });

  await test('an unreadable line index keeps the timetable-only lines last published', async () => {
    const h = harness();
    await h.run();
    const kept = h.read('schedule.json').schedules.find(s => s.id === 'weekday').routes['ÇT3 Ekspres'];
    h.state.fail.add(LINES_PAGE);
    const r = await h.run({ now: now + 3600000 });
    assert.equal(r.ok, false);
    assert.ok(r.report.errors.some(e => /^line index:/.test(e)));
    assert.equal(r.report.sources.find(s => s.id === 'lines-index').state, 'error');
    assert.equal(r.report.sources.find(s => s.id === 'ct3-ekspres').state, 'ok', 'its page is still checked');
    assert.deepEqual(h.read('schedule.json').schedules.find(s => s.id === 'weekday').routes['ÇT3 Ekspres'], kept);
    // …and so does an unreadable page of its own.
    h.state.fail.clear();
    h.state.fail.add(lineUrl('ct3-ekspres'));
    const r2 = await h.run({ now: now + 7200000 });
    assert.equal(r2.ok, false);
    assert.deepEqual(h.read('schedule.json').schedules.find(s => s.id === 'weekday').routes['ÇT3 Ekspres'], kept);
  });

  await test('an unchanged site rewrites nothing until the 12-hour heartbeat', async () => {
    const h = harness();
    await h.run();
    const before = ['schedule.json', 'stops.json', 'schedule-status.json'].map(h.raw);
    const r = await h.run({ now: now + 3600000 });
    assert.equal(r.ok, true);
    assert.ok(!r.changed && !r.stopsChanged && !r.statusChanged);
    assert.deepEqual(['schedule.json', 'stops.json', 'schedule-status.json'].map(h.raw), before);
    const beat = await h.run({ now: now + 13 * 3600000 });
    assert.ok(beat.statusChanged && !beat.changed);
    assert.equal(h.read('schedule-status.json').dataFetchedAt, now, 'the data age is the last change, not the check');
  });

  await test('a line that fails keeps its last verified timetable; the others update', async () => {
    const h = harness();
    await h.run();
    const kept = h.read('schedule.json').schedules.find(s => s.id === 'weekday').routes['Ç960'];
    h.state.fail.add(lineUrl('c960'));
    const r = await h.run({ now: now + 3600000 });
    assert.equal(r.ok, false);
    const status = h.read('schedule-status.json');
    assert.equal(status.state, 'error');
    assert.equal(status.sources.find(s => s.id === 'c960').state, 'error');
    assert.equal(status.sources.filter(s => s.state === 'ok').length, 21);
    assert.deepEqual(h.read('schedule.json').schedules.find(s => s.id === 'weekday').routes['Ç960'], kept);
    // Recovery clears the error even though the timetable did not change.
    h.state.fail.clear();
    const back = await h.run({ now: now + 7200000 });
    assert.equal(back.ok, true);
    assert.equal(h.read('schedule-status.json').state, 'ok');
  });

  await test('a line that loses a whole direction is treated as misread', async () => {
    const h = harness();
    await h.run();
    const before = h.read('schedule.json');
    // Empty every trip list of the return direction.
    const page = pages.get('c7').replace(/(\\"yon\\":\\"donus\\"[^]*?\\"seferler\\":)\[[^\]]*?(?:\[[^\]]*\][^\]]*?)*\]/g, '$1[]');
    assert.notEqual(page, pages.get('c7'), 'fixture edit applied');
    h.state.override.set(lineUrl('c7'), page);
    const r = await h.run({ now: now + 3600000 });
    assert.equal(r.ok, false);
    assert.ok(r.report.errors.some(e => /Ç7: \d of 2 directions lost/.test(e)), r.report.errors.join('\n'));
    assert.deepEqual(h.read('schedule.json').schedules.find(s => s.id === 'weekday').routes['Ç7'],
      before.schedules.find(s => s.id === 'weekday').routes['Ç7']);
  });

  await test('a line whose page lost every timetable is treated as misread', async () => {
    const h = harness();
    await h.run();
    const before = h.read('schedule.json');
    // The page still parses, with "tablolar":[] — what a misread page looks like.
    const page = pages.get('c9'), at = page.indexOf('\\"tablolar\\":[') + '\\"tablolar\\":'.length;
    let depth = 0, end = at;
    do { depth += page[end] === '[' ? 1 : page[end] === ']' ? -1 : 0; end++; } while (depth);
    const empty = page.slice(0, at) + '[]' + page.slice(end);
    assert.deepEqual(parseLinePage(empty, 'c9').tablolar, [], 'fixture edit applied');
    h.state.override.set(lineUrl('c9'), empty);
    const r = await h.run({ now: now + 3600000 });
    assert.equal(r.ok, false);
    assert.ok(r.report.errors.some(e => /Ç9: 2 of 2 directions lost/.test(e)), r.report.errors.join('\n'));
    assert.equal(r.report.sources.find(s => s.id === 'c9').state, 'error');
    for (const id of ['weekday', 'weekend']) assert.deepEqual(h.read('schedule.json').schedules.find(s => s.id === id).routes['Ç9'],
      before.schedules.find(s => s.id === id).routes['Ç9'], id);
  });

  await test('a line removed from the site is removed from the timetables', async () => {
    const h = harness();
    await h.run();
    // ÇT3 Ekspres has no place in the network: dropped from the line index, it is gone.
    h.state.override.set(LINES_PAGE, indexHtml.replaceAll('href="/hatlar/ct3-ekspres"', 'href="/hatlar-eski"'));
    const r = await h.run({ now: now + 3600000 });
    assert.equal(r.ok, true, r.report.errors.join('\n'));
    assert.ok(h.read('schedule.json').schedules.every(s => !s.routes['ÇT3 Ekspres']));
    assert.ok(!r.report.sources.some(s => s.id === 'ct3-ekspres'));
  });

  // The network without some lines, or with each direction's stops cut short.
  const reducedNetwork = ({ keep = () => true, stops = 1 } = {}) => {
    const ag = JSON.parse(networkText), kept = ag.hatlar.map(keep), newIndex = ag.hatlar.map((_, i) => kept.slice(0, i).filter(Boolean).length);
    ag.hatlar = ag.hatlar.filter((_, i) => kept[i]);
    ag.yonler = ag.yonler.filter(y => kept[y.hat]).map(y => ({ ...y, hat: newIndex[y.hat], duraklar: y.duraklar.slice(0, Math.ceil(y.duraklar.length * stops)) }));
    return JSON.stringify(ag);
  };

  await test('a network answer that lost most of its lines or stops is refused', async () => {
    assert.ok(shrunk(13, 17) && !shrunk(14, 17) && !shrunk(5, 0));
    for (const [name, text] of [['lines', reducedNetwork({ keep: h => ['c1', 'c3', 'c5'].includes(h.slug) })], ['stops', reducedNetwork({ stops: 0.5 })]]) {
      const h = harness();
      await h.run();
      const stops = h.raw('stops.json');
      h.state.override.set(NETWORK_URL, text);
      const r = await h.run({ now: now + 3600000 });
      assert.equal(r.ok, false, name);
      assert.ok(r.report.errors.some(e => /^network: network shrank/.test(e)), r.report.errors.join('\n'));
      assert.equal(r.report.sources.find(s => s.id === 'network').state, 'error');
      assert.equal(h.raw('stops.json'), stops, name + ': the last stops.json stays');
      assert.equal(h.read('stops.json').routes.length, 17);
    }
  });

  await test('a network that lost a line still publishes', async () => {
    const h = harness();
    await h.run();
    h.state.override.set(NETWORK_URL, reducedNetwork({ keep: x => x.slug !== 'c10' }));
    const r = await h.run({ now: now + 3600000 });
    assert.equal(r.ok, true, r.report.errors.join('\n'));
    assert.ok(r.stopsChanged);
    assert.equal(h.read('stops.json').routes.length, 16);
    // …and the first run (no stops.json yet) takes whatever the site says.
    const fresh = harness();
    fresh.state.override.set(NETWORK_URL, reducedNetwork({ keep: x => ['c1', 'c3', 'c5', 'c7', 'c8'].includes(x.slug) }));
    assert.equal((await fresh.run()).ok, true);
  });

  await test('build-places refuses an extract that lost most of the places', () => {
    const dir = join(root, 'places');
    mkdirSync(dir);
    const feature = i => ({ geometry: { type: 'Point', coordinates: [26.40 + i * 0.001, 40.15] },
      properties: { names: { primary: 'Place ' + i }, confidence: 0.9, categories: { primary: 'bar' } } });
    const write = (name, count) => { writeFileSync(join(dir, name), JSON.stringify({ features: Array.from({ length: count }, (_, i) => feature(i)) })); return join(dir, name); };
    const build = (input, out) => spawnSync(process.execPath, [new URL('../scripts/build-places.mjs', import.meta.url).pathname.replace(/^\/(\w:)/, '$1'), input, out, join(dir, 'none.json')], { encoding: 'utf8' });
    const out = join(dir, 'places.json');
    assert.equal(build(write('ten.json', 10), out).status, 0, 'first build, nothing to compare with');
    const before = readFileSync(out, 'utf8');
    assert.equal(JSON.parse(before).places.length, 10);
    const refused = build(write('two.json', 2), out);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /Refusing to overwrite/);
    assert.equal(readFileSync(out, 'utf8'), before, 'the old index stays');
    assert.equal(build(write('nine.json', 9), out).status, 0, 'a small change still publishes');
    assert.equal(JSON.parse(readFileSync(out, 'utf8')).places.length, 9);
  });

  await test('a source that never loads is reported from the first hour it fails, and the streak survives reruns', async () => {
    const h = harness();
    await h.run();
    h.state.fail.add(lineUrl('c960'));
    const first = await h.run({ now: now + 3600000 });
    const src = id => first.report.sources.find(s => s.id === id);
    // Not fetched at all: the issue workflow only reports these once they have failed for a day.
    assert.ok(!src('c960').fetched && src('c960').state === 'error' && src('c960').failingSince === now + 3600000);
    assert.ok(first.report.sources.filter(s => s.id !== 'c960').every(s => !s.failingSince));
    const later = await h.run({ now: now + 30 * 3600000 });
    assert.equal(later.report.sources.find(s => s.id === 'c960').failingSince, now + 3600000);
    assert.equal(h.read('schedule-status.json').sources.find(s => s.id === 'c960').failingSince, now + 3600000);
    h.state.fail.clear();
    await h.run({ now: now + 31 * 3600000 });
    assert.ok(h.read('schedule-status.json').sources.every(s => !s.failingSince), 'recovery clears it');
  });

  await test('a network failure keeps stops.json and still verifies the timetables', async () => {
    const h = harness();
    await h.run();
    const stops = h.raw('stops.json');
    h.state.fail.add(NETWORK_URL);
    const r = await h.run({ now: now + 3600000 });
    assert.equal(r.ok, false);
    assert.equal(h.raw('stops.json'), stops);
    assert.equal(r.report.sources.filter(s => s.state === 'ok').length, 21, 'every line still checked');
    assert.equal(h.read('schedule-status.json').sources.find(s => s.id === 'network').state, 'error');
  });

  await test('with no verified network at all nothing is published but the failure', async () => {
    const h = harness();
    h.state.fail.add(NETWORK_URL);
    const r = await h.run();
    assert.equal(r.ok, false);
    assert.ok(!existsSync(join(h.options.outputDir, 'schedule.json')));
    assert.ok(!existsSync(join(h.options.outputDir, 'stops.json')));
    assert.equal(h.read('schedule-status.json').state, 'error');
  });

  // ── App: what it does with the published data ────────────────────────────
  await test('departure chips show each bus, where it starts and ends, and escape timetable text', () => {
    const ui = readFileSync(new URL('../ui.js', import.meta.url), 'utf8');
    const context = vm.createContext({ t: createT(() => 'en') });
    vm.runInContext(ui.match(/^function esc\(s\) \{.*\}$/m)[0], context);
    const start = ui.indexOf('const usualEndOf'), end = ui.indexOf('function renderRouteCards', start);
    assert.ok(start >= 0 && end > start);
    vm.runInContext(ui.slice(start, end), context);
    context.block = { label: 'GAZİ OKULU', times: ['08:05', '09:00', '09:30'], trips: [
      { time: '07:20', from: 'ÇINARLI', to: 'KEPEZ MEYDAN' },
      { time: '08:05', to: '144 TOKİ KEPEZ', note: 'iskele' }, { time: '08:05', to: 'DARDANOS' },
      { time: '09:00', to: 'DARDANOS' }, { time: '10:00', from: 'x" onmouseover="alert(1)' }] };
    const chips = time => vm.runInContext(`timeChip(${JSON.stringify(time)}, block, usualEndOf(block))`, context);
    assert.equal(chips('07:20'), '<span class="time-chip" data-time="07:20" title="This trip starts at ÇINARLI. This trip ends at KEPEZ MEYDAN.">'
      + '07:20<small class="chip-tag">ÇINARLI → KEPEZ MEYDAN</small></span>');
    assert.equal(chips('08:05'), '<span class="time-chip" data-time="08:05" title="This trip ends at 144 TOKİ KEPEZ. Timetable note: iskele">'
      + '08:05<small class="chip-tag">→ 144 TOKİ KEPEZ</small></span><span class="time-chip" data-time="08:05">08:05</span>');
    assert.equal(chips('09:30'), '<span class="time-chip" data-time="09:30">09:30</span>');
    assert.ok(!/onmouseover="/.test(chips('10:00')), chips('10:00'));
  });

  await test('a Friday timetable replaces only its own lines, by code', () => {
    const route = (code, time) => ({ name: 'X', code, dir0: { label: 'MERKEZ', yon: '0', times: [time] }, dir1: { label: 'KAMPÜS', yon: '1', times: [] } });
    const base = { id: 'weekday', kind: 'weekday', routes: { 'Ç4 Ekspres': route('Ç4 Ekspres', '08:00'),
      'Ç11K': route('Ç11K', '09:00'), 'Ç11K Ekspres': route('Ç11K Ekspres', '10:00') } };
    const weekly = { id: 'recurring-cuma', kind: 'recurring', weekdays: [5], dates: [], year: null,
      routes: { 'Ç11K Ekspres': route('Ç11K Ekspres', '10:15') } };
    const fri = scheduleForDay([base, weekly], { year: 2026, mmdd: '12-04', isWeekend: false });
    assert.equal(fri.routes['Ç11K Ekspres'].dir0.times[0], '10:15');
    assert.equal(fri.routes['Ç11K'].dir0.times[0], '09:00', 'the regular line is not the express');
    assert.equal(fri.routes['Ç4 Ekspres'].dir0.times[0], '08:00');
    assert.equal(scheduleForDay([base, weekly], { year: 2026, mmdd: '12-03', isWeekend: false }), base);
    // On the shipped data: a Friday uses the cuma tables for the lines that have them.
    const real = scheduleForDay(schedules, { year: 2026, mmdd: '12-04', isWeekend: false });
    for (const [code, r] of Object.entries(friday.routes)) assert.equal(real.routes[code], r, code);
    assert.equal(Object.keys(real.routes).length, Object.keys(weekday.routes).length);
    assert.equal(findSchedEntry(real.routes, 'Ç11K Ekspres')?.code, 'Ç11K Ekspres');
  });

  await test('the timetable tab shows every line with its own colour, code and printable timetable', () => {
    const data = { schedules, routes: network.routes, fetchedAt: now };
    const elements = new Map();
    class Element {
      children = []; dataset = {}; style = {};
      set innerHTML(value) { this.html = value; this.children = []; }
      get innerHTML() { return this.html || ''; }
      get firstChild() { return this.children[0] || null; }
      appendChild(child) { this.children.push(child); if (child.id) elements.set(child.id, child); }
      insertBefore(child, before) {
        const index = this.children.indexOf(before);
        this.children.splice(index < 0 ? this.children.length : index, 0, child);
      }
    }
    for (const id of ['schedLoading', 'schedTabs', 'schedPanels']) elements.set(id, new Element());
    let day = { year: 2026, mmdd: '12-04', isWeekend: false }, activeTab;
    const ui = readFileSync(new URL('../ui.js', import.meta.url), 'utf8');
    const context = vm.createContext({
      document: { getElementById: id => elements.get(id), createElement: () => new Element() },
      getSchedule: () => data, scheduleForDay, schedDepartures, todayParts: () => day, _schedNow: () => _schedFrame(12 * 60), _tmMin,
      renderScheduleHealth() {}, highlightNextTimes() {}, SCHED_DAY_LABELS_EN: {},
      switchSchedTab: id => { activeTab = id; }, t: createT(() => 'tr'),
      esc: value => String(value), liveEnabled: () => true, lang: () => 'tr',
      getPathCache: () => network.paths, expressBase: () => null, schedCodeNorm: s => s, ic: () => '',
    });
    vm.runInContext(ui.slice(ui.indexOf('const schedNowMins'), ui.indexOf('// ── Schedule tab')), context);
    vm.runInContext(ui.slice(ui.indexOf('function renderSchedule()'), ui.indexOf('function highlightNextTimes()')), context);
    // The colour lookup the app builds from schedule.json's routes.
    vm.runInContext(ui.slice(ui.indexOf('function schedDayLabel('), ui.indexOf('// Active UI language.')), context);
    vm.runInContext(ui.slice(ui.indexOf('let kentkartRouteMap = null;'), ui.indexOf('// Independent of schedule.json')), context);
    context.setSchedule = () => {};
    vm.runInContext('applyScheduleData(getSchedule())', context);
    vm.runInContext('renderSchedule()', context);
    assert.equal(activeTab, 'weekday');
    const cards = () => elements.get('routes-' + activeTab).children.filter(c => c.className === 'route-card');
    assert.deepEqual(cards().map(c => c.dataset.code).sort(), Object.keys(weekday.routes).sort());
    const c960 = cards().find(c => c.dataset.code === 'Ç960').innerHTML;
    const color = network.routes.find(r => r.slug === 'c960').routeColor;
    assert.ok(c960.includes('background:#' + color), 'line colour');
    assert.ok(c960.includes('>Ç960</span>'), 'line code');
    assert.ok(c960.includes(`trackRoute('Ç960')`), 'live tracker button');
    assert.ok(!c960.includes('cizelge'), 'no link to the printable timetable');
    // Day-of-week timetables are not tabs: on Friday they are merged into the
    // weekday tab, where their lines say so.
    const tabs = () => elements.get('schedTabs').children.map(b => b.dataset.sid);
    assert.deepEqual(tabs(), ['weekday', 'weekend']);
    const fridayCode = Object.keys(friday.routes)[0];
    const fridayCard = cards().find(c => c.dataset.code === fridayCode).innerHTML;
    assert.ok(fridayCard.includes('Bugün Cuma sefer saatleri geçerli.'), fridayCard);
    assert.ok(!c960.includes('sched-override-note'), 'lines without a Friday timetable have no note');
    // Thursday: the weekday times, and a link to the Friday ones.
    day = { year: 2026, mmdd: '12-03', isWeekend: false };
    vm.runInContext('renderSchedule()', context);
    assert.deepEqual(tabs(), ['weekday', 'weekend']);
    const thursdayCard = cards().find(c => c.dataset.code === fridayCode).innerHTML;
    assert.ok(thursdayCard.includes('Cuma günleri farklı saatlerle çalışır.'), thursdayCard);
    assert.ok(thursdayCard.includes('href="' + printUrl(friday.routes[fridayCode].slug, 'cuma') + '"'));
    // Every line gets its tracker button, even before the route data has loaded.
    context.getPathCache = () => [];
    vm.runInContext('renderSchedule()', context);
    assert.ok(cards().every(c => c.innerHTML.includes('trackRoute(')));
    // Without live tracking there is no tracker button.
    context.liveEnabled = () => false;
    day = { year: 2026, mmdd: '12-06', isWeekend: true };
    vm.runInContext('renderSchedule()', context);
    assert.equal(activeTab, 'weekend');
    assert.ok(cards().every(c => !c.innerHTML.includes('trackRoute(')));
  });

  await test('freshness tracks verification, stops warning on success, and detects stale clients', () => {
    const good = { version: 1, state: 'ok', checkedAt: now, dataFetchedAt: now - 100000000 };
    assert.equal(scheduleHealth(good, { fetchedAt: good.dataFetchedAt }, now), null);
    assert.equal(scheduleHealth(good, { fetchedAt: good.dataFetchedAt }, now + 49 * 3600000), 'overdue');
    assert.equal(scheduleHealth(good, { fetchedAt: 1 }, now), 'outdated');
    assert.equal(scheduleHealth(null, {}, now), 'unknown');
    assert.equal(scheduleHealth({ ...good, checkedAt: now + 3600000 }, {}, now), 'unknown');
  });

  // The browser's status functions against a tiny DOM, with network and
  // storage controlled.
  class Element {
    children = []; hidden = false;
    replaceChildren() { this.children = []; }
    appendChild(child) { this.children.push(child); }
  }
  const banner = new Element(), storage = new Map();
  let data = { fetchedAt: now }, responseStatus, networkError = false, refreshCalls = 0;
  const context = vm.createContext({
    document: { getElementById: () => banner, createElement: () => new Element() },
    localStorage: { getItem: k => storage.get(k), setItem: (k, v) => storage.set(k, v) },
    getSchedule: () => data, scheduleHealth: (s, d) => scheduleHealth(s, d, now),
    STATUS_CACHE_KEY: 'status', AbortController, setTimeout, clearTimeout, Date,
    t: key => STR.tr[key],
    fetch: async (_url, options) => {
      assert.equal(options.cache, 'no-store');
      if (networkError) throw new Error('offline');
      return { ok: true, json: async () => responseStatus };
    },
    refreshScheduleInBackground: async () => { refreshCalls++; },
  });
  const source = readFileSync(new URL('../ui.js', import.meta.url), 'utf8');
  const start = source.indexOf('let scheduleStatus = null;');
  const end = source.indexOf('// Fetch the freshest schedule.json', start);
  assert.ok(start >= 0 && end > start);
  vm.runInContext(source.slice(start, end), context);
  await test('a failed check links the lines page and the failing sources only', async () => {
    responseStatus = { version: 1, state: 'error', checkedAt: now, dataFetchedAt: now,
      sources: [{ label: 'Ç960', url: lineUrl('c960'), state: 'error' }, { label: 'Ç1', url: lineUrl('c1'), state: 'ok' },
        { label: 'unsafe', url: 'javascript:alert(1)', state: 'error' }] };
    await vm.runInContext('loadScheduleStatus()', context);
    assert.equal(banner.hidden, false);
    assert.equal(banner.children[0].textContent, STR.tr.schedHealthFailed);
    assert.deepEqual(banner.children.slice(1).map(c => c.href), [LINES_PAGE, lineUrl('c960')]);
    assert.equal(data.fetchedAt, now);
  });
  await test('the warning goes after recovery and an aged status stays offline', async () => {
    responseStatus = { version: 1, state: 'ok', checkedAt: now, dataFetchedAt: now, sources: [] };
    await vm.runInContext('loadScheduleStatus()', context);
    assert.equal(banner.hidden, true);
    responseStatus = { ...responseStatus, checkedAt: now - 49 * 3600000 };
    await vm.runInContext('loadScheduleStatus()', context);
    networkError = true;
    await vm.runInContext('loadScheduleStatus()', context);
    assert.equal(banner.hidden, false);
    assert.equal(banner.children[0].textContent, STR.tr.schedHealthOverdue);
  });
  await test('a fresher server timetable triggers a retry', async () => {
    networkError = false;
    responseStatus = { version: 1, state: 'ok', checkedAt: now, dataFetchedAt: now, sources: [] };
    data = { fetchedAt: now - 1 };
    await vm.runInContext('loadScheduleStatus()', context);
    assert.equal(refreshCalls, 1);
    assert.equal(banner.children[0].textContent, STR.tr.schedHealthOutdated);
  });
} finally {
  // mkdtemp owns this exact directory; never remove a computed repo path.
  rmSync(root, { recursive: true, force: true });
}
console.log('Transit data builder/refresh: ' + passed + ' checks passed (offline).');
