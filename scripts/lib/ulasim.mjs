// The municipality's transit site, ulasim.canakkale.bel.tr: where the network
// and every timetable now come from. Imports are side-effect free, so the
// offline tests can drive everything here with saved pages.
//
//   /api/rota/ag            every line, stop and direction (stop order + shape)
//   /hatlar/<slug>          one line's page; its timetable tables are in the
//                           Next.js payload embedded in the HTML
//
// Both are turned into the shapes the app already reads: data/stops.json
// (routes, paths with busStopList/pointList, stops, stopToRoutes) and the
// schedules of data/schedule.json (routes → dir0/dir1 → times + trips).
import { haversine, _stopIndex, _tmMin } from '../../core.js';

export const SITE = 'https://ulasim.canakkale.bel.tr';
export const NETWORK_URL = SITE + '/api/rota/ag';
export const LINES_PAGE = SITE + '/hatlar';
export const lineUrl = slug => `${SITE}/hatlar/${encodeURIComponent(slug)}`;
export const printUrl = (slug, gun) => `${lineUrl(slug)}/cizelge?gun=${encodeURIComponent(gun)}`;

// ── HTTP ────────────────────────────────────────────────────────────────────
// The server drops connections now and then (connection reset): every request
// gets bounded retries with backoff, a timeout and a size cap.
export async function requestText(url, { fetchImpl = fetch, attempts = 3, timeoutMs = 20000,
  retryDelayMs = 2000, maxBytes = 8 * 1024 * 1024, sleep = ms => new Promise(r => setTimeout(r, ms)) } = {}) {
  let last, tried = 0;
  for (let attempt = 0; attempt < attempts; attempt++) {
    const controller = new AbortController();
    let timer;
    tried++;
    try {
      const operation = (async () => {
        const response = await fetchImpl(url, { signal: controller.signal, cache: 'no-store',
          headers: { 'Cache-Control': 'no-cache', 'User-Agent': 'CanakkaleHatSefer/1.0 transit-check' } });
        if (!response.ok) {
          const error = new Error(`HTTP ${response.status} fetching ${url}`);
          error.retryable = response.status === 408 || response.status === 429 || response.status >= 500;
          await response.body?.cancel?.().catch(() => {});
          throw error;
        }
        if (+response.headers?.get?.('content-length') > maxBytes)
          throw Object.assign(new Error(`Response exceeds ${maxBytes} bytes: ${url}`), { retryable: false });
        const text = await response.text();
        if (text.length > maxBytes) throw Object.assign(new Error(`Response exceeds ${maxBytes} bytes: ${url}`), { retryable: false });
        return text;
      })();
      return await Promise.race([operation, new Promise((_, reject) => {
        timer = setTimeout(() => { controller.abort(); reject(new Error(`Timeout fetching ${url}`)); }, timeoutMs);
      })]);
    } catch (error) {
      last = error;
      if (error.retryable === false || attempt === attempts - 1) break;
    } finally { clearTimeout(timer); }
    await sleep(retryDelayMs * 2 ** attempt);
  }
  throw new Error(`Failed to fetch ${url} after ${tried} attempt${tried === 1 ? '' : 's'}: ${errorDetails(last)}`, { cause: last });
}

function errorDetails(error) {
  const details = [], seen = new Set();
  const visit = e => {
    if (!e || seen.has(e)) return;
    seen.add(e);
    if (e.message || e.code) details.push([e.code, e.message].filter(Boolean).join(': '));
    visit(e.cause);
    for (const child of e.errors || []) visit(child);
  };
  visit(error);
  return [...new Set(details)].join('; ') || String(error);
}

// ── Line pages ──────────────────────────────────────────────────────────────
// A Next.js page streams its server components as `self.__next_f.push([1,"…"])`
// string chunks. Concatenated, they hold the props of every component, the
// timetable component's among them: {"tablolar":[…],"tipler":[…],"renk":…}.
export function flightData(html) {
  let out = '';
  for (const m of html.matchAll(/self\.__next_f\.push\(\[1,"((?:[^"\\]|\\.)*)"\]\)/g)) out += JSON.parse('"' + m[1] + '"');
  return out;
}

// The JSON object that starts at `start`, by bracket matching outside strings.
export function jsonObjectAt(text, start) {
  let depth = 0, inString = false, escaped = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return JSON.parse(text.slice(start, i + 1));
  }
  throw new Error('Unterminated JSON object');
}

const CLOCK = /^(?:[01]\d|2[0-4]):[0-5]\d$/;
const DAY_KINDS = new Set(['gidis', 'donus']);

// A line page's timetables: { tablolar, tipler, renk, upcoming }. Throws when
// the page does not carry them in the shape this parser knows, so a redesign
// of the site fails loudly instead of publishing an empty timetable.
export function parseLinePage(html, slug = '') {
  const flight = flightData(html);
  if (!flight) throw new Error('Page carries no Next.js data');
  const at = flight.indexOf('{"tablolar"');
  if (at < 0) throw new Error('Page has no timetable tables');
  const data = jsonObjectAt(flight, at);
  const errors = [];
  if (!Array.isArray(data.tablolar)) errors.push('tablolar is not a list');
  if (!Array.isArray(data.tipler) || !data.tipler.length) errors.push('tipler (day types) missing');
  const kinds = new Set((data.tipler || []).map(t => t?.kod));
  for (const [i, tip] of (data.tipler || []).entries()) {
    if (typeof tip?.kod !== 'string' || !tip.kod) errors.push(`tipler[${i}]: no code`);
    if (!Array.isArray(tip?.gunler) || !tip.gunler.length || tip.gunler.some(d => !Number.isInteger(d) || d < 1 || d > 7))
      errors.push(`tipler[${i}] (${tip?.kod}): days are not ISO weekdays 1-7`);
  }
  for (const [i, table] of (data.tablolar || []).entries()) {
    const where = `tablolar[${i}] (${table?.gun}/${table?.yon})`;
    if (!kinds.has(table?.gun)) errors.push(`${where}: unknown day type`);
    if (!DAY_KINDS.has(table?.yon)) errors.push(`${where}: unknown direction`);
    if (!Array.isArray(table?.duraklar) || !table.duraklar.length || table.duraklar.some(s => typeof s !== 'string' || !s.trim()))
      { errors.push(`${where}: bad stop columns`); continue; }
    if (!Array.isArray(table.seferler)) { errors.push(`${where}: no trips`); continue; }
    for (const [j, trip] of table.seferler.entries()) {
      if (!Array.isArray(trip?.saatler) || trip.saatler.length !== table.duraklar.length)
        errors.push(`${where} trip ${j + 1}: ${trip?.saatler?.length} times for ${table.duraklar.length} columns`);
      else if (trip.saatler.some(t => t != null && t !== '' && !CLOCK.test(t)))
        errors.push(`${where} trip ${j + 1}: invalid clock time ${trip.saatler.find(t => t && !CLOCK.test(t))}`);
    }
  }
  if (errors.length) throw new Error(errors.join('\n'));
  // "Bu hattın cuma sefer saatleri 11.12.2026 itibarıyla değişiyor": the new
  // timetable is published as a PDF only, until the page switches over.
  const upcoming = [];
  for (const m of flight.matchAll(/yeni-cizelge\?gun=([\w-]+)(?:&(?:amp;)?tarih=(\d{4}-\d\d-\d\d))?/g)) {
    const before = flight.slice(Math.max(0, m.index - 1500), m.index);
    const dates = [...before.matchAll(/(\d\d)\.(\d\d)\.(\d{4})/g)];
    const date = m[2] || (dates.length ? `${dates.at(-1)[3]}-${dates.at(-1)[2]}-${dates.at(-1)[1]}` : null);
    if (!upcoming.some(u => u.gun === m[1] && u.from === date))
      upcoming.push({ gun: m[1], from: date, url: `${lineUrl(slug)}/yeni-cizelge?gun=${m[1]}${date ? '&tarih=' + date : ''}` });
  }
  return { tablolar: data.tablolar, tipler: data.tipler, renk: data.renk, upcoming };
}

// ── Line index (/hatlar) ─────────────────────────────────────────────────────
// Every line the site lists: [{ slug, code, name, color }]. It lists a few the
// network (/api/rota/ag) does not have, such as ÇT3 Ekspres and the student
// lines: those have no stops or route on the map, only a page (some with a
// timetable). Throws when the page no longer looks like a list of lines.
export function parseLinesIndex(html) {
  const text = s => s.replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/&#x27;|&#39;/g, "'").replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ').trim();
  const lines = [];
  for (const m of html.matchAll(/<a\b[^>]*href="\/hatlar\/([a-z0-9-]+)"[^>]*>([\s\S]*?)<\/a>/g)) {
    const [, slug, body] = m;
    if (lines.some(l => l.slug === slug)) continue;
    const badge = /<span[^>]*style="[^"]*background-color:\s*(#[0-9a-f]{6})[^"]*"[^>]*>([\s\S]*?)<\/span>/i.exec(body);
    const name = /<p[^>]*>([\s\S]*?)<\/p>/.exec(body);
    if (!badge || !text(badge[2])) continue;
    lines.push({ slug, code: text(badge[2]), name: name ? text(name[1]) : '', color: badge[1].toLowerCase() });
  }
  if (lines.length < 5) throw new Error(`Line index lists ${lines.length} lines`);
  return lines;
}

// ── Network → stops.json ────────────────────────────────────────────────────
const hex6 = c => /^#?[0-9a-f]{6}$/i.test(c || '') ? c.replace('#', '').toUpperCase() : null;
const textOn = h => { const n = parseInt(h, 16); return ((n >> 16) * 299 + ((n >> 8) & 255) * 587 + (n & 255) * 114) / 1000 > 145 ? '000000' : 'FFFFFF'; };

export function validateNetwork(ag) {
  const errors = [];
  if (!Array.isArray(ag?.hatlar) || !ag.hatlar.length) errors.push('No lines');
  if (!Array.isArray(ag?.duraklar) || !ag.duraklar.length) errors.push('No stops');
  if (!Array.isArray(ag?.yonler) || !ag.yonler.length) errors.push('No directions');
  if (errors.length) return errors;
  const slugs = new Set();
  for (const [i, h] of ag.hatlar.entries()) {
    if (typeof h?.kod !== 'string' || !h.kod.trim()) errors.push(`hatlar[${i}]: no code`);
    if (typeof h?.slug !== 'string' || !/^[a-z0-9-]+$/.test(h.slug)) errors.push(`hatlar[${i}]: bad slug ${h?.slug}`);
    else if (slugs.has(h.slug)) errors.push(`hatlar[${i}]: duplicate slug ${h.slug}`);
    slugs.add(h?.slug);
  }
  const ids = new Set();
  for (const [i, s] of ag.duraklar.entries()) {
    if (typeof s?.id !== 'string' || !s.id) errors.push(`duraklar[${i}]: no id`);
    else if (ids.has(s.id)) errors.push(`duraklar[${i}]: duplicate id ${s.id}`);
    ids.add(s?.id);
    if (!Number.isFinite(s?.lat) || !Number.isFinite(s?.lng) || Math.abs(s.lat - 40.1) > 1 || Math.abs(s.lng - 26.4) > 1)
      errors.push(`duraklar[${i}] (${s?.id}): coordinates outside Çanakkale`);
  }
  const seen = new Set();
  for (const [i, y] of ag.yonler.entries()) {
    const where = `yonler[${i}]`;
    if (!ag.hatlar[y?.hat]) errors.push(`${where}: unknown line ${y?.hat}`);
    if (!['0', '1'].includes(String(y?.yon))) errors.push(`${where}: direction ${y?.yon}`);
    const key = y?.hat + '|' + y?.yon;
    if (seen.has(key)) errors.push(`${where}: duplicate direction ${key}`);
    seen.add(key);
    if (!Array.isArray(y?.duraklar) || y.duraklar.length < 2 || y.duraklar.some(k => !ag.duraklar[k]))
      errors.push(`${where}: bad stop list`);
    if (!Array.isArray(y?.cizgi) || y.cizgi.length < 2 || y.cizgi.some(p => !Array.isArray(p) || !Number.isFinite(p[0]) || !Number.isFinite(p[1])))
      errors.push(`${where}: bad shape`);
  }
  return errors;
}

// A stop the source lists a second time in one direction, far from both of
// its neighbours while they are close to each other: the bus cannot detour
// there and back. Ç4 Ekspres direction 1 lists Anafartalar Kampüsü again
// between two campus stops 190 m apart, 4.6 km from both. A loop line that
// really calls twice (Ç5's Kerime Sultan Yurt, the ends of Ç5 and Ç10) has a
// near neighbour, so it keeps both calls.
export const MISPLACED_FAR_M = 1000;
const metres = (a, b) => {
  const r = Math.PI / 180, x = Math.sin((b.lat - a.lat) * r / 2) ** 2
    + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin((b.lng - a.lng) * r / 2) ** 2;
  return 2 * 6371e3 * Math.asin(Math.sqrt(x));
};
export function misplacedStops(stops) {
  const out = [];
  stops.forEach((s, i) => {
    const prev = stops[i - 1], next = stops[i + 1];
    if (!prev || !next || !stops.slice(0, i).some(o => o.id === s.id)) return;
    const back = metres(prev, s), on = metres(s, next), skip = metres(prev, next);
    if (back >= MISPLACED_FAR_M && on >= MISPLACED_FAR_M && skip * 3 < Math.min(back, on)) out.push(i);
  });
  return out;
}

// Same shape as the frozen Kentkart copy it replaces, so the app keeps
// reading it unchanged: route codes are the site's ("Ç960", "Ç11K Ekspres"),
// stop ids are shared with Kentkart's. Misplaced stops are dropped, each with
// a line in `warnings`, so a new error in the source is noticed.
export function buildNetwork(ag, warnings = []) {
  const errors = validateNetwork(ag);
  if (errors.length) throw new Error(errors.join('\n'));
  const routes = ag.hatlar.map(h => {
    const color = hex6(h.renk) || '4A7DC0';
    return { routeCode: h.slug, displayRouteCode: h.kod, slug: h.slug, name: h.ad || h.kod,
      routeColor: color, routeTextColor: textOn(color) };
  });
  const stopById = new Map(ag.duraklar.map(s => [s.id, s]));
  const paths = ag.yonler.map(y => {
    const route = routes[y.hat];
    const listed = y.duraklar.map(k => ag.duraklar[k]);
    const drop = new Set(misplacedStops(listed));
    for (const i of drop) warnings.push(`${route.displayRouteCode} direction ${y.yon}: dropped stop ${i + 1}, `
      + `${listed[i].ad} (${listed[i].id}), listed again far off the route between ${listed[i - 1].ad} and ${listed[i + 1].ad}`);
    const busStopList = listed.filter((_, i) => !drop.has(i)).map((s, i) =>
      ({ seq: String(i + 1), stopId: s.id, stopName: s.ad, lat: s.lat, lng: s.lng, arrival_offset: 0, departure_offset: 0 }));
    return {
      route,
      path: { headSign: y.baslik || route.displayRouteCode, displayRouteCode: route.displayRouteCode, slug: route.slug,
        direction: String(y.yon), path_code: route.slug + '-' + y.yon,
        pointList: y.cizgi.map(([lat, lng], i) => ({ seq: String(i + 1), lat, lng })), busStopList },
    };
  });
  const stopToRoutes = new Map();
  for (const { route, path } of paths) for (const [i, s] of path.busStopList.entries()) {
    if (!stopToRoutes.has(s.stopId)) stopToRoutes.set(s.stopId, []);
    stopToRoutes.get(s.stopId).push({ routeCode: route.displayRouteCode, direction: path.direction, seq: i + 1,
      routeColor: route.routeColor, routeName: route.name, headSign: path.headSign });
  }
  // Only stops some direction calls at: the network lists a few retired ones.
  const stops = [...stopToRoutes.keys()].map(id => {
    const s = stopById.get(id);
    return [id, { stopId: id, stopName: s.ad, lat: s.lat, lng: s.lng }];
  });
  return { routes, paths, stops, stopToRoutes: [...stopToRoutes] };
}

// ── Timetables → schedule.json ──────────────────────────────────────────────
// A column heading names a stop, with a suffix for its role in the table.
export const cleanColumn = s => s.replace(/\s+/g, ' ').trim()
  .replace(/\s+(?:kalkış|kalkis|varış|varis|hareket)$/iu, '').trim();
const clock = t => t && CLOCK.test(t) ? t.replace(/^24/, '00') : null;
const clockLoose = t => { const m = /^(\d{1,2})[:.](\d{2})$/.exec(t || ''); return m ? clock(m[1].padStart(2, '0') + ':' + m[2]) : null; };

// Where a table's columns sit on a direction's stops, in order (-1 = none).
export function columnStops(columns, stops) {
  const out = [];
  let from = 0;
  columns.forEach((name, j) => {
    const i = _stopIndex(stops, cleanColumn(name), from, j === columns.length - 1);
    out.push(i);
    if (i >= 0) from = i;
  });
  return out;
}

// How well a table fits a direction: its columns found in order, the first
// (where buses leave) counting double.
function fit(table, stops) {
  const idx = columnStops(table.duraklar, stops);
  return idx.reduce((n, i, j) => n + (i < 0 ? 0 : j === 0 ? 2 : 1), 0) + (idx[0] === 0 ? 1 : 0);
}

// Assign each of a day type's tables (gidis/donus) to one of the line's
// network directions. Two tables take the pairing that fits best overall.
export function alignTables(tables, paths) {
  const byYon = new Map(paths.map(p => [p.direction, p]));
  const yons = [...byYon.keys()].sort();
  const out = new Map();
  if (!tables.length || !yons.length) return out;
  const score = (t, y) => fit(t, byYon.get(y).busStopList);
  if (tables.length === 1) {
    const best = yons.map(y => [y, score(tables[0], y)]).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
    out.set(tables[0], best[0]);
    return out;
  }
  const [a, b] = tables;
  if (yons.length === 1) { out.set(a, yons[0]); return out; }
  const straight = score(a, yons[0]) + score(b, yons[1]), crossed = score(a, yons[1]) + score(b, yons[0]);
  out.set(a, crossed > straight ? yons[1] : yons[0]);
  out.set(b, crossed > straight ? yons[0] : yons[1]);
  return out;
}

// One table → one timetable direction: `times` for trips that leave the
// first column, `trips` for the rest — {time, from, stops} for a trip that
// starts at a later column (or where its note says), {time, to} for one that
// ends early, and the timetable's own note.
export function tableToBlock(table, yon) {
  const cols = table.duraklar.map(cleanColumn), last = cols.length - 1;
  const times = [], trips = [], warnings = [];
  for (const [n, s] of table.seferler.entries()) {
    const at = s.saatler.map(clock), note = (s.not || '').replace(/\s+/g, ' ').trim();
    const idx = at.flatMap((t, j) => t ? [j] : []);
    const noteProp = note ? { note } : {};
    // "SSK'dan hareket: 08:00", "Çınarlı'dan hareket: 07:20 · …": it starts there.
    const starts = /^(.+?)['’]?(?:[dt][ae]n)\s+hareket(?:le)?(?:\s*:\s*(\d{1,2}[:.]\d{2}))?/iu.exec(note);
    const startAt = clockLoose(starts?.[2]);
    if (!idx.length) {
      // Only a note: "07:00 Karacaören Caddesi-Nusrat Yurdu" starts there then.
      const m = /^(\d{1,2}[:.]\d{2})\s*[-–]?\s*([^-–·,]+?)\s*(?:[-–·,]|$)/u.exec(note);
      const time = clockLoose(m?.[1]);
      if (time && m[2].trim()) trips.push({ time, from: m[2].trim(), stops: [], note });
      else warnings.push(`trip ${n + 1} has no times`);
      continue;
    }
    const i0 = idx[0], i1 = idx.at(-1);
    // "SSK'ya kadar gider", "SSK İSTASYONUNA GİDER": it ends there.
    const ends = /^(.+?)['’]?(?:y?[ae]|n[ae])?\s+kadar\s+gider/iu.exec(note) || /^(.+?)\s+\S*(?:[ıiuü]n[ae])\s+gider$/iu.exec(note);
    const to = ends ? ends[1].trim() : i1 > i0 && i1 < last ? cols[i1] : null;
    if (i0 === 0 && !startAt) {
      times.push(at[0]);
      if (to || note) trips.push({ time: at[0], ...(to && { to }), ...noteProp });
      continue;
    }
    const from = starts ? starts[1].trim() : cols[i0];
    const time = startAt || at[i0];
    const stops = idx.filter(j => startAt || j !== i0).map(j => [cols[j], at[j]]);
    trips.push({ time, from, stops, ...(to && { to }), ...(note && note !== from && noteProp) });
  }
  times.sort((a, b) => _tmMin(a) - _tmMin(b));
  return { block: { label: cols[0], yon, times, ...(trips.length && { trips }) }, warnings };
}

// Arrival offsets (seconds from the first stop) for a direction from its
// timetable: the median time to each timed column, and in between by
// distance along the stops. Past the last timed stop, at the speed the
// timetable implies (bounded); with one timed stop, at an urban 18 km/h.
const DEFAULT_KMH = 18;
export function stopOffsets(stops, tables) {
  const d = [0];
  for (let i = 1; i < stops.length; i++) d.push(d[i - 1] + haversine(stops[i - 1].lat, stops[i - 1].lng, stops[i].lat, stops[i].lng));
  const samples = new Map();
  for (const table of tables) {
    const idx = columnStops(table.duraklar, stops);
    if (idx[0] < 0) continue;
    for (const s of table.seferler) {
      const t0 = clock(s.saatler[0]);
      if (!t0) continue;
      idx.forEach((i, j) => {
        const t = clock(s.saatler[j]);
        if (j === 0 || i <= idx[0] || !t) return;
        let mins = _tmMin(t) - _tmMin(t0);
        if (mins < 0) mins += 1440;
        if (mins > 0 && mins < 240) (samples.get(i) || samples.set(i, []).get(i)).push(mins);
      });
      if (!samples.has(idx[0])) samples.set(idx[0], []);
    }
  }
  const median = a => { const s = [...a].sort((x, y) => x - y); return s.length % 2 ? s[s.length >> 1] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2; };
  let anchors = [...samples].sort((a, b) => a[0] - b[0]).map(([i, m]) => [i, m.length ? median(m) : 0]);
  // Keep anchors that move forward in both distance and time.
  anchors = anchors.filter(([i, m], k) => k === 0 || anchors.slice(0, k).every(([pi, pm]) => i > pi && m > pm && d[i] > d[pi]));
  const kmh = anchors.length >= 2
    ? Math.min(35, Math.max(10, (d[anchors.at(-1)[0]] - d[anchors[0][0]]) / 1000 / ((anchors.at(-1)[1] - anchors[0][1]) / 60)))
    : DEFAULT_KMH;
  const minsPerM = 60 / (kmh * 1000);
  if (!anchors.length) anchors = [[0, 0]];
  const [fi, fm] = anchors[0], [li, lm] = anchors.at(-1);
  const at = i => {
    if (i <= fi) return fm - (d[fi] - d[i]) * minsPerM;
    if (i >= li) return lm + (d[i] - d[li]) * minsPerM;
    const k = anchors.findIndex(([ai]) => ai >= i), [bi, bm] = anchors[k], [ai, am] = anchors[k - 1];
    return am + (bm - am) * (d[i] - d[ai]) / (d[bi] - d[ai] || 1);
  };
  const base = at(0);
  return stops.map((_, i) => Math.max(0, Math.round((at(i) - base) * 60)));
}

// ISO weekday (1 Mon … 7 Sun) → JS (0 Sun … 6 Sat).
const jsDay = d => d % 7;

// Every line's page → the schedules: one per day type the site lists
// (Hafta İçi, Hafta Sonu, and route-specific ones such as Cuma that replace
// those lines on their days). Also fills each path's arrival offsets from its
// timetable. `lines`: Map(slug → parsed page). `extra`: lines with a page but
// no place in the network ([{ slug, code, name, color }] from the index):
// their timetables are published as timetable-only entries (`timetableOnly`,
// with their own `color`), which nothing can place on the map.
export function buildSchedules(network, lines, extra = []) {
  const warnings = [];
  const tipler = new Map();
  for (const page of lines.values()) for (const tip of page.tipler) if (!tipler.has(tip.kod)) tipler.set(tip.kod, tip);
  const kindOf = tip => {
    const days = [...new Set(tip.gunler)].sort().join(',');
    return days === '1,2,3,4,5' ? 'weekday' : days === '6,7' ? 'weekend' : 'recurring';
  };
  const schedules = [...tipler.values()].sort((a, b) => (a.sira ?? 0) - (b.sira ?? 0)).map(tip => {
    const kind = kindOf(tip);
    return { id: kind === 'recurring' ? 'recurring-' + tip.kod : kind, label: tip.ad || tip.kod, kind, gun: tip.kod,
      ...(kind === 'recurring' && { weekdays: [...new Set(tip.gunler.map(jsDay))].sort() }),
      dates: [], year: null, effectiveFrom: null, url: LINES_PAGE, routes: {} };
  });
  // Two day types for the same week part would collide on their id.
  const ids = new Set();
  for (const s of schedules) { if (ids.has(s.id)) throw new Error(`Two day types are both ${s.id}`); ids.add(s.id); }

  const known = new Set(network.routes.map(r => r.displayRouteCode));
  const all = [...network.routes, ...extra.filter(x => !known.has(x.code))
    .map(x => ({ displayRouteCode: x.code, slug: x.slug, name: x.name || x.code, color: x.color, timetableOnly: true }))];
  for (const route of all) {
    const page = lines.get(route.slug);
    if (!page) continue;
    const paths = network.paths.filter(p => p.route.slug === route.slug).map(p => p.path);
    for (const schedule of schedules) {
      const tables = page.tablolar.filter(t => t.gun === schedule.gun && t.seferler.length);
      if (!tables.length) continue;
      const entry = { name: route.name, code: route.displayRouteCode, slug: route.slug, url: printUrl(route.slug, schedule.gun),
        ...(route.timetableOnly && { timetableOnly: true, ...(route.color && { color: route.color }) }) };
      // Without network directions to match, the site's own: gidiş, dönüş.
      const dirs = paths.length ? alignTables(tables, paths) : new Map(tables.map(t => [t, t.yon === 'donus' ? '1' : '0']));
      for (const table of tables) {
        const yon = dirs.get(table), key = yon === '1' ? 'dir1' : 'dir0';
        if (entry[key]) { warnings.push(`${route.displayRouteCode} ${schedule.gun}: two tables for direction ${yon}`); continue; }
        const { block, warnings: w } = tableToBlock(table, yon);
        entry[key] = block;
        for (const x of w) warnings.push(`${route.displayRouteCode} ${schedule.gun} ${table.yon}: ${x}`);
      }
      for (const key of ['dir0', 'dir1']) entry[key] ||= { label: '', yon: key === 'dir1' ? '1' : '0', times: [] };
      schedule.routes[route.displayRouteCode] = entry;
    }
    // Offsets from the weekday tables, else whatever the line has.
    for (const path of paths) {
      const usable = gun => page.tablolar.filter(t => t.gun === gun && t.seferler.length);
      const own = gun => { const ts = usable(gun), m = alignTables(ts, paths); return ts.filter(t => m.get(t) === path.direction); };
      const tables = own('hafta_ici').length ? own('hafta_ici') : [...tipler.keys()].map(own).find(t => t.length) || [];
      const offsets = stopOffsets(path.busStopList, tables);
      path.busStopList.forEach((s, i) => { s.arrival_offset = s.departure_offset = offsets[i]; });
    }
  }
  return { schedules, warnings };
}

// The same checks the PDF parser's output had to pass.
export function validateSchedules(schedules) {
  const errors = [];
  if (!schedules.some(s => s.kind === 'weekday')) errors.push('No weekday timetable');
  for (const schedule of schedules) {
    if (schedule.kind === 'recurring' && (!schedule.weekdays?.length || schedule.weekdays.some(d => !Number.isInteger(d) || d < 0 || d > 6)))
      errors.push(`${schedule.id}: missing or invalid service weekdays`);
    if (schedule.kind !== 'recurring' && !Object.keys(schedule.routes).length) errors.push(`${schedule.id}: no routes`);
    for (const [key, route] of Object.entries(schedule.routes)) {
      let count = 0;
      for (const dir of ['dir0', 'dir1']) {
        const block = route[dir];
        if (!Array.isArray(block?.times)) { errors.push(`${schedule.id}/${key}/${dir}: missing times`); continue; }
        const trips = block.trips || [];
        count += block.times.length + trips.filter(t => t.from).length;
        const clocks = [...block.times, ...trips.flatMap(t => [t.time, ...(t.stops || []).map(s => s[1])])];
        if (clocks.some(t => !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(t))) errors.push(`${schedule.id}/${key}/${dir}: invalid clock time`);
        if (trips.some(t => ['from', 'to'].some(k => k in t && !String(t[k]).trim()))) errors.push(`${schedule.id}/${key}/${dir}: trip without a stop name`);
      }
      if (!count) errors.push(`${schedule.id}/${key}: no departures`);
    }
  }
  return errors;
}
