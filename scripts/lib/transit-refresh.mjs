// Hourly refresh of data/stops.json, data/schedule.json and
// data/schedule-status.json from the municipality's transit site.
//
// Each source updates independently. A network that fails to load or validate
// keeps the last verified stops.json (and its timetables are built against
// that). A line page that fails keeps that line's last verified timetables
// while every other line updates. Files are only rewritten when their content
// changes; the status file is also rewritten at least every 12 hours as a
// heartbeat. Writes are atomic.
import { mkdirSync, readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { NETWORK_URL, LINES_PAGE, lineUrl, requestText, buildNetwork, parseLinePage, parseLinesIndex, flightData, buildSchedules,
  validateSchedules } from './ulasim.mjs';

const HEARTBEAT_MS = 12 * 60 * 60 * 1000;
const sha256 = s => createHash('sha256').update(s).digest('hex');
const readJson = (path, warnings) => {
  try { return JSON.parse(readFileSync(path, 'utf8')); }
  catch (e) {
    if (e.code === 'ENOENT') return null;
    if (e instanceof SyntaxError) { warnings.push('Saved JSON is invalid: ' + path); return null; }
    throw e;
  }
};
export const stable = value => JSON.stringify(value, (key, item) =>
  item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.keys(item).sort().map(k => [k, item[k]])) : item);
export function sameData(a, b) {
  const { fetchedAt: _a, ...left } = a || {};
  const { fetchedAt: _b, ...right } = b || {};
  return stable(left) === stable(right);
}

export function atomicWriteJson(path, data) {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${randomUUID()}.tmp`;
  try { writeFileSync(temp, JSON.stringify(data) + '\n', { flag: 'wx' }); renameSync(temp, path); }
  finally { try { unlinkSync(temp); } catch (e) { if (e.code !== 'ENOENT') throw e; } }
}

// A stops.json this refresh wrote (from the site, not the old Kentkart copy).
const fromSite = network => network?.routes?.length && network.routes.every(r => r.slug) ? network : null;

// A line that keeps its page but loses a direction of a day type it had, or
// all of it, is a misread page, not a timetable change. `expected` limits the
// check to the lines this run still looks for (the network's, plus the
// index's extras): one gone from both was removed from the site on purpose.
// A line dropped from a recurring (Friday-only) timetable is that override
// ending when the line still has its regular timetable.
const departures = d => (d?.times?.length || 0) + (d?.trips || []).filter(t => t.from).length;
export function lostDirections(schedules, previous = [], expected = null) {
  const out = [];
  for (const old of previous) {
    const now = schedules.find(s => s.id === old.id)?.routes || {};
    for (const [code, was] of Object.entries(old.routes)) {
      if (expected && !expected.has(was.slug)) continue;
      if (old.kind === 'recurring' && !now[code] && schedules.some(s => s.kind !== 'recurring' && ['dir0', 'dir1'].some(d => departures(s.routes[code]?.[d])))) continue;
      const before = ['dir0', 'dir1'].filter(d => departures(was[d])).length;
      const after = ['dir0', 'dir1'].filter(d => departures(now[code]?.[d])).length;
      if (after < before) out.push({ slug: was.slug, message: `${old.id}/${code}: ${before - after} of ${before} directions lost their departures` });
    }
  }
  return out;
}

// A network answer that keeps under 80% of the lines or of the stops of the
// stops.json this pipeline last wrote is a broken answer, not a network change
// (17 lines, ~350 stops: real changes move a few). Also used by build-places.
export const MIN_KEPT_SHARE = 0.8;
export const shrunk = (now, was) => was > 0 && now < was * MIN_KEPT_SHARE;

export async function refreshTransit({ outputDir = 'data', diagnosticsDir = 'tmp/transit-refresh',
  fetchText = requestText, now = Date.now(), log = console.log } = {}) {
  const schedulePath = join(outputDir, 'schedule.json'), stopsPath = join(outputDir, 'stops.json'),
    statusPath = join(outputDir, 'schedule-status.json');
  const report = { checkedAt: now, sourcePage: LINES_PAGE, sources: [], errors: [], warnings: [], upcoming: [] };
  const previous = readJson(schedulePath, report.warnings), oldStops = readJson(stopsPath, report.warnings),
    oldStatus = readJson(statusPath, report.warnings);
  mkdirSync(diagnosticsDir, { recursive: true });
  let changed = false, stopsChanged = false;

  // ── Network ──
  let network = null;
  const netSource = { id: 'network', label: 'Hat ve durak ağı', url: NETWORK_URL };
  report.sources.push(netSource);
  try {
    const text = await fetchText(NETWORK_URL);
    netSource.fetched = true;
    writeFileSync(join(diagnosticsDir, 'network.json'), text);
    netSource.sha256 = sha256(text);
    network = buildNetwork(JSON.parse(text), report.warnings);
    const last = fromSite(oldStops);
    if (last && (shrunk(network.routes.length, last.routes.length) || shrunk(network.stops.length, last.stops.length)))
      throw new Error(`network shrank to ${network.routes.length} lines and ${network.stops.length} stops, from ${last.routes.length} and ${last.stops.length}`);
    netSource.state = 'ok';
  } catch (e) {
    netSource.state = 'error';
    netSource.error = e.message;
    report.errors.push(`network: ${e.message}`);
    network = fromSite(oldStops) && structuredClone(oldStops);
    if (network) log('Network unavailable: building timetables against the last verified network.');
  }

  if (network) {
    // ── Line index: lines with a page but no place in the network ──
    // (ÇT3 Ekspres; student lines). Their timetables are published on their
    // own; one whose page has no timetable yet is skipped, not an error.
    const known = new Set(network.routes.map(r => r.slug)), knownCodes = new Set(network.routes.map(r => r.displayRouteCode));
    let extra = [];
    const indexSource = { id: 'lines-index', label: 'Hat listesi', url: LINES_PAGE };
    report.sources.push(indexSource);
    try {
      const html = await fetchText(LINES_PAGE);
      indexSource.fetched = true;
      writeFileSync(join(diagnosticsDir, 'lines-index.html'), html);
      extra = parseLinesIndex(html).filter(l => !known.has(l.slug) && !knownCodes.has(l.code));
      indexSource.sha256 = sha256(stable(extra));
      indexSource.state = 'ok';
    } catch (e) {
      indexSource.state = 'error';
      indexSource.error = e.message;
      report.errors.push(`line index: ${e.message}`);
      // Keep publishing the extra lines last seen, from their last timetables.
      const seen = new Map();
      for (const sched of previous?.schedules || []) for (const r of Object.values(sched.routes))
        if (r.timetableOnly && !seen.has(r.slug)) seen.set(r.slug, { slug: r.slug, code: r.code, name: r.name, color: r.color });
      extra = [...seen.values()];
    }

    // ── Line pages ──
    const lines = new Map(), failed = new Set();
    for (const route of [...network.routes, ...extra.map(x => ({ slug: x.slug, displayRouteCode: x.code, extra: true }))]) {
      const url = lineUrl(route.slug), source = { id: route.slug, label: route.displayRouteCode, url };
      report.sources.push(source);
      log(`Checking ${route.displayRouteCode}${route.extra ? ' (not in the network)' : ''}: ${url}`);
      try {
        const html = await fetchText(url);
        source.fetched = true;
        writeFileSync(join(diagnosticsDir, `line-${route.slug}.html`), html);
        if (route.extra && !flightData(html).includes('{"tablolar"')) {
          // "Bu hat için sefer saatleri henüz eklenmedi": nothing to publish.
          source.state = 'ok';
          continue;
        }
        const page = parseLinePage(html, route.slug);
        source.sha256 = sha256(stable(page.tablolar));
        lines.set(route.slug, page);
        source.state = 'ok';
        for (const u of page.upcoming) report.upcoming.push({ line: route.displayRouteCode, ...u });
      } catch (e) {
        source.state = 'error';
        source.error = e.message;
        failed.add(route.slug);
        report.errors.push(`${route.displayRouteCode}: ${e.message}`);
      }
    }
    try {
      let { schedules, warnings } = buildSchedules(network, lines, extra);
      report.warnings.push(...warnings);
      // A misread page fails like an unreadable one (which is reported already).
      const expected = new Set([...network.routes, ...extra].map(r => r.slug).filter(slug => !failed.has(slug)));
      for (const { slug, message } of lostDirections(schedules, previous?.schedules, expected)) {
        const source = report.sources.find(s => s.id === slug);
        if (source) { source.state = 'error'; source.error = [source.error, message].filter(Boolean).join('\n'); }
        failed.add(slug);
        report.errors.push(message);
      }
      // Failed lines keep their last verified timetables, per day type.
      for (const slug of failed) {
        const code = network.routes.find(r => r.slug === slug)?.displayRouteCode ?? extra.find(x => x.slug === slug)?.code;
        for (const schedule of schedules) {
          delete schedule.routes[code];
          const kept = previous?.schedules?.find(p => p.id === schedule.id)?.routes?.[code];
          if (kept?.slug === slug) schedule.routes[code] = kept;
        }
        // …and their stop offsets.
        const oldPaths = fromSite(oldStops)?.paths || [];
        for (const pe of network.paths.filter(p => p.route.slug === slug)) {
          const old = oldPaths.find(p => p.path.path_code === pe.path.path_code)?.path.busStopList;
          if (old?.length === pe.path.busStopList.length && old.every((s, i) => s.stopId === pe.path.busStopList[i].stopId))
            pe.path.busStopList.forEach((s, i) => { s.arrival_offset = old[i].arrival_offset; s.departure_offset = old[i].departure_offset; });
        }
      }
      const errors = validateSchedules(schedules);
      if (errors.length) throw new Error(errors.join('\n'));
      const nextSchedule = { schedules, routes: network.routes, fetchedAt: now };
      if (!previous || !sameData(previous, nextSchedule)) { atomicWriteJson(schedulePath, nextSchedule); changed = true; }
      if (netSource.state === 'ok') {
        const nextStops = { ...network, fetchedAt: now };
        if (!oldStops || !sameData(oldStops, nextStops)) { atomicWriteJson(stopsPath, nextStops); stopsChanged = true; }
      }
    } catch (e) {
      report.errors.push(e.message);
    }
  }

  // When each failing source started failing, so a page that never loads
  // (404) can be told from one that failed once.
  const wasFailing = new Map((oldStatus?.sources || []).filter(s => s.state === 'error').map(s => [s.id, s.failingSince ?? oldStatus.checkedAt]));
  for (const s of report.sources) if (s.state === 'error') s.failingSince = wasFailing.get(s.id) ?? now;

  const ok = !report.errors.length;
  const dataFetchedAt = changed ? now : previous?.fetchedAt || null;
  const status = {
    version: 1, state: ok ? 'ok' : 'error', checkedAt: now,
    lastSuccessAt: ok ? now : oldStatus?.lastSuccessAt || null,
    dataFetchedAt, sourcePage: LINES_PAGE,
    sources: report.sources.map(({ id, label, url, sha256, state, failingSince }) => ({ id, label, url, ...(sha256 && { sha256 }), state: state || 'not-checked', ...(failingSince && { failingSince }) })),
    ...(report.upcoming.length && { upcoming: report.upcoming }),
    errors: report.errors,
  };
  const content = value => { const { checkedAt, lastSuccessAt, ...rest } = value || {}; return stable(rest); };
  const statusChanged = !oldStatus || content(oldStatus) !== content(status) || now - oldStatus.checkedAt >= HEARTBEAT_MS;
  if (statusChanged) atomicWriteJson(statusPath, status);
  atomicWriteJson(join(diagnosticsDir, 'report.json'), report);
  log(ok ? (changed || stopsChanged ? 'Transit data updated.' : 'Transit data unchanged; verification succeeded.')
    : 'Some sources failed verification. They keep their last verified data; the others update independently.');
  return { ok, changed, stopsChanged, statusChanged, report, status: statusChanged ? status : oldStatus };
}
