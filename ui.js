// 17HatSefer — browser/UI layer.
//
// Everything DOM-, Leaflet-, localStorage- and navigator-bound lives here. The
// headless logic (planning, schedules, guided steps, taxi, i18n) lives in
// ./core.js, which this imports and which never touches the page — so it can be
// pulled straight from GitHub Pages and used without a browser.
//
// Loaded from index.html as <script type="module" src="./ui.js">.


// ── Constants ─────────────────────────────────────────────────────────────────

// Headless logic — usable without the page. See ./core.js.
import {
  GUIDED_ARRIVE_M, GUIDED_BOARDED_M, MAP_BOUNDS, MAX_NEAR_STOPS, MAX_WAIT_MIN, MINS_PER_STOP,
  SETTINGS_DEFAULTS, STR, TAXI_TARIFF, TRANSFER_CROSS_ROAD_M,
  TRANSFER_ETA_TOLERANCE_MIN, TRANSFER_PENALTY_MIN, TRANSFER_WALK_MAX_M, VALHALLA_HOST,
  WALK_DETOUR_FACTOR, WALK_RELAX_MULT, _clockMin, _isLastSefer, REACH_GRACE_MIN, LIVE_REFRESH_MS, LIVE_STALE_MS, LIVE_FRESH_MS, liveAgeSec,
  liveEnabled, fetchLiveLines, liveBusesOnPath, ridePosition, rideBus, liveApproaching, _liveMinsTo, lastBusRunning,
  _nextTimes, _rideMins, _schedFrame, _schedNow, _taxiEstimate, _tmMin, _travelToStopMins, _travelFromTerminal,
  _untilClock, _waitFromTimes, findSchedEntry, guidedStepMet, haversine, movedPast,
  pickSchedDir, routeSliceCoords, schedCodeNorm, schedTripsForPath, schedDepartures, scheduleForDay,
  todayParts, withinM, foldTr as _foldTr, scheduleHealth, lastTripsOnRoad, expressBase,
  VALHALLA_COOLDOWN_MS, VALHALLA_FAIL_THRESHOLD, WALK_ROUTE_TIMEOUT_MS,
  _valhallaPost, _walkDistances, _walkMatrix, buildGuidedSteps, buildTripFromSpec, setSegmentModel,
  getActiveRoutes, getActiveSchedule, planTrips,
  getSchedule, setSchedule, getPathCache, setPathCache,
} from './core.js';

// Inline SVG icon from the sprite in index.html (<symbol id="i-NAME">).
const ic = (name, cls) => '<svg class="ic' + (cls ? ' ' + cls : '') + '" aria-hidden="true"><use href="#i-' + name + '"/></svg>';
const accIc = () => ' <span class="acc-ic" title="' + t('popupAccessible') + '">' + ic('accessible') + '</span>';

const CACHE_KEY = 'canakkale_bus_v7';
const STATUS_CACHE_KEY = 'canakkale_schedule_status_v1';

// Zoom range for the map. Its bounds (MAP_BOUNDS) come from core.js, shared with
// the POI build; the tile pre-cache covers exactly that box at every allowed
// zoom, so panning/zooming inside it works fully offline.
const MAP_MIN_ZOOM = 13;
// Interactive zoom goes to 19 so you can separate two stops that sit almost on
// top of each other. Tiles are only fetched/cached up to MAP_NATIVE_MAX_ZOOM
// (16) — beyond that Leaflet upscales the z16 tile, so offline stays intact and
// the tile cache doesn't balloon.
const MAP_MAX_ZOOM = 19;
const MAP_NATIVE_MAX_ZOOM = 16;


// ── Screen switching ──────────────────────────────────────────────────────────
let plannerReady = false;
// Planner is the default screen — init immediately
window.addEventListener('DOMContentLoaded', () => { applyTheme(SETTINGS.theme || 'dark'); applyStaticI18n(); showOnboarding(); plannerReady = true; initPlanner(); });

matchMedia('(prefers-color-scheme: light)').addEventListener?.('change', () => {
  if ((SETTINGS.theme || 'dark') === 'system') applyTheme('system');
});
function showScreen(name) {
  // Reset stop-detail when leaving the Duraklar tab so re-entry shows the list,
  // and drop the ?stop=… from the URL.
  const wasStops = document.getElementById('scr-stops')?.classList.contains('active');
  if (wasStops && name !== 'stops') {
    stopDetailId = null;
    _setStopDeepLinkInUrl(null);
  }

  document.querySelectorAll('.screen').forEach(s => s.classList.remove('active'));
  document.getElementById('scr-' + name).classList.add('active');
  document.querySelectorAll('.nb').forEach(b => b.classList.toggle('active', b.dataset.s === name));
  if (name !== 'planner') hidePanelHandle();
  if (name === 'planner') {
    if (!plannerReady) { plannerReady = true; initPlanner(); }
    else if (window._map) setTimeout(() => window._map.invalidateSize(), 50);
    renderBookmarksBar();
  }
  if (name === 'settings') initSettingsScreen();
  if (name === 'schedule') highlightNextTimes();
  if (name === 'stops') {
    renderStopsList();
  }
}

// ── Schedule helpers ──────────────────────────────────────────────────────────

// Now in the service-day frame of the departures (after midnight is the
// evening's tail, until 04:00).
const schedNowMins = () => { const n = new Date(); return _schedFrame(n.getHours() * 60 + n.getMinutes()); };

function countUpcoming(times) {
  if (!times?.length) return 0;
  const now = schedNowMins();
  return times.filter(t => _tmMin(t) >= now).length;
}

// ── Schedule tab ──────────────────────────────────────────────────────────────
let schedTodayId = null, schedTodayRoutes = {}; // today's tab — the one whose cards track what's still running
let schedDayYmd = null;       // the service day the tabs were rendered for
let schedPickedTab = null;    // the tab the user opened, null = today's
let schedLoadFailed = false;  // no timetable could be loaded: retried by retryFailedLoads
function switchSchedTab(sid) {
  document.querySelectorAll('.s-tab-btn').forEach(b => {
    b.classList.toggle('active', b.dataset.sid === sid);
  });
  document.querySelectorAll('.sched-content').forEach(el => {
    el.classList.toggle('visible', el.id === 'routes-' + sid);
  });
  highlightNextTimes();
}




// ══════════════════════════════════════════════════════════════
// SCHEDULE DATA
// ══════════════════════════════════════════════════════════════

// ── Cache & load ──────────────────────────────────────────────────────────────
let kentkartRouteMap = null; // displayRouteCode → {name, routeColor}

// Set scheduleData and rebuild the kentkart route-color lookup from a payload.
function applyScheduleData(data) {
  setSchedule(data);
  kentkartRouteMap = null;
  if (data.routes?.length) {
    kentkartRouteMap = new Map();
    for (const route of data.routes) {
      const code = route.displayRouteCode.toUpperCase();
      const stripped = code.replace(/^Ç(?=\d)/, '');
      kentkartRouteMap.set(code, route);
      if (stripped !== code) kentkartRouteMap.set(stripped, route);
    }
  }
}

// Independent of schedule.json: failures must reach users even when the last
// good timetable is deliberately left unchanged. Persist the server timestamp
// so an offline load cannot make old verification look fresh.
let scheduleStatus = null;
let statusLoading = false;
async function loadScheduleStatus() {
  if (statusLoading) return;
  statusLoading = true;
  if (!scheduleStatus) {
    try { scheduleStatus = JSON.parse(localStorage.getItem(STATUS_CACHE_KEY) || 'null'); } catch {}
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const response = await fetch('./data/schedule-status.json?_=' + Date.now(), { cache: 'no-store', signal: ctrl.signal });
    if (!response.ok) throw new Error('Schedule status unavailable');
    const status = await response.json();
    if (status.version !== 1 || !['ok', 'error'].includes(status.state) || !Number.isFinite(status.checkedAt))
      throw new Error('Invalid schedule status');
    scheduleStatus = status;
    try { localStorage.setItem(STATUS_CACHE_KEY, JSON.stringify(status)); } catch {}
  } catch { /* Cached verification retains its original age. */ }
  finally {
    clearTimeout(timer);
    statusLoading = false;
    renderScheduleHealth();
  }
  // Valid services can advance even when another source is failing.
  if (Number.isFinite(scheduleStatus?.dataFetchedAt) && scheduleStatus.dataFetchedAt > (getSchedule()?.fetchedAt || 0))
    await refreshScheduleInBackground(getSchedule()?.fetchedAt);
}

function renderScheduleHealth() {
  const element = document.getElementById('scheduleHealth');
  if (!element) return;
  const health = scheduleHealth(scheduleStatus, getSchedule());
  element.hidden = !health;
  element.replaceChildren();
  if (!health) return;
  const message = document.createElement('div');
  message.textContent = t('schedHealth' + health[0].toUpperCase() + health.slice(1));
  element.appendChild(message);
  // The municipality's lines page, then whichever sources failed their check.
  const sources = [{ label:t('schedCurrentSources'), url:'https://ulasim.canakkale.bel.tr/hatlar' },
    ...(Array.isArray(scheduleStatus?.sources) ? scheduleStatus.sources.filter(s => s.state !== 'ok') : [])];
  for (const source of sources) {
    if (!/^https?:\/\//i.test(source.url || '')) continue;
    const link = document.createElement('a');
    link.href = source.url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = source.label || source.url;
    element.appendChild(link);
  }
}

// Fetch the freshest schedule.json straight from the network. The cache-busting
// query + no-store dodges both the HTTP cache and the service worker's
// stale-while-revalidate (which would otherwise hand back the cached copy).
// Throws on failure so callers can fall back to the cached copy.
async function fetchScheduleFresh() {
  // Hard timeout so a hanging request can never strand the schedule load.
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const r = await fetch('./data/schedule.json?_=' + Date.now(), { cache: 'no-store', signal: ctrl.signal });
    if (!r.ok) throw new Error('schedule.json alınamadı (refresh)');
    const data = await r.json();
    if (!Array.isArray(data.schedules)) throw new Error('schedule.json geçersiz');
    return data;
  } finally {
    clearTimeout(timer);
  }
}

// Read the saved schedule copy from storage (null if none/invalid).
function _savedSchedule() {
  try {
    const c = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null');
    if (c && Array.isArray(c.schedules)) return c;
  } catch {}
  return null;
}

// Schedule loading, dead simple and service-worker-independent:
//   • Returning user (not a manual refresh): show the saved copy from storage
//     instantly, then refresh in the background and re-save if newer.
//   • Otherwise (first visit / private tab / manual refresh): pull schedule.json
//     fresh from the network (cache-busted, bypasses the SW, timed out), save it
//     to storage, and use it. If the network is unreachable, use the saved copy.
async function loadScheduleData(forceRefresh) {
  if (!forceRefresh) {
    const saved = _savedSchedule();
    if (saved) {
      applyScheduleData(saved);
      refreshScheduleInBackground(saved.fetchedAt);
      return;
    }
  }

  setSchedProgress(10, t('schedLoading'));
  let data = null;
  try { data = await fetchScheduleFresh(); }   // network first (cache-busted, bypasses SW, timed out)
  catch { data = _savedSchedule(); }           // offline / unreachable → saved storage copy
  if (!data) throw new Error('schedule.json alınamadı');

  applyScheduleData(data);
  try { localStorage.setItem(CACHE_KEY, JSON.stringify(data)); } catch {}
  setSchedProgress(100, t('schedDone'));
}

// Fire-and-forget: pull the newest schedule.json and, if its build is newer
// than what's shown, swap it in and re-render the Seferler tab (keeping the
// user's open tab). Silent on failure so offline users keep the cached copy.
let _schedBgRefreshing = false;
async function refreshScheduleInBackground(shownFetchedAt) {
  if (_schedBgRefreshing) return;
  _schedBgRefreshing = true;
  let data;
  try { data = await fetchScheduleFresh(); } catch { return; }
  finally { _schedBgRefreshing = false; }
  if (!(data.fetchedAt > (shownFetchedAt || 0))) return; // nothing newer
  applyScheduleData(data);
  try { localStorage.setItem(CACHE_KEY, JSON.stringify(data)); } catch {}
  if (document.getElementById('schedTabs')?.children.length || schedLoadFailed) rerenderSchedule();
  renderScheduleHealth();
  applyDeepLink();
}

function setSchedProgress(pct, msg, isError) {
  document.getElementById('schedProgressBar').style.width = pct + '%';
  document.getElementById('schedProgressBar').style.background = isError ? 'var(--danger)' : '';
  const msgEl = document.getElementById('schedMsg');
  msgEl.textContent = msg;
  msgEl.style.color = isError ? 'var(--danger)' : '';
}

// ── Render schedule ───────────────────────────────────────────────────────────
// Render again, keeping the tab the user opened (today's tab follows the day).
function rerenderSchedule() {
  const keep = schedPickedTab;
  renderSchedule();
  if (keep && document.getElementById('routes-' + keep)) switchSchedTab(keep);
}
function renderSchedule() {
  renderScheduleHealth();
  if (!getSchedule()?.schedules?.length) {
    setSchedProgress(100, t('schedNoData'), true);
    return;
  }

  document.getElementById('schedLoading').style.display = 'none';
  schedLoadFailed = false;

  const today = todayParts();
  const active = scheduleForDay(getSchedule().schedules, today);
  schedDayYmd = today.ymd;
  const activeId = active?.id;
  schedTodayId = activeId; schedTodayRoutes = active?.routes || {};
  const tabRow   = document.getElementById('schedTabs');
  const panels   = document.getElementById('schedPanels');
  tabRow.innerHTML = '';
  panels.innerHTML = '';

  // Day-of-week timetables ("Cuma") only replace their lines on those days,
  // inside the regular tab (scheduleForDay merges them in on the day): they
  // get no tab of their own. Their lines' cards say so instead.
  const overrides = getSchedule().schedules.filter(x => x.kind === 'recurring' && !x.unavailable);
  for (const source of getSchedule().schedules) {
    if (source.kind === 'recurring') continue;
    const isActive = source.id === activeId;
    const s = isActive ? active : source;
    const btn = document.createElement('button');
    btn.className   = 's-tab-btn';
    btn.dataset.sid = s.id;
    btn.textContent = schedDayLabel(s.label) || s.id;
    btn.onclick     = () => { schedPickedTab = s.id === schedTodayId ? null : s.id; switchSchedTab(s.id); };
    tabRow.appendChild(btn);

    const panel = document.createElement('div');
    panel.className = 'sched-content';
    panel.id        = 'routes-' + s.id;
    panels.appendChild(panel);

    // Pass isActive as the "isToday" flag so the next-departure highlight
    // only runs on today's schedule, not on previewed tabs.
    if (s.unavailable) {
      const message = document.createElement('p');
      message.textContent = t('schedUnavailable');
      panel.appendChild(message);
    } else renderRouteCards(s.routes || {}, panel.id, isActive, overrideNotes(s, overrides));
  }
  // Only an upcoming timetable is published for today's week part: say so
  // rather than show another day's timetable as today's.
  if (!active) {
    const panel = document.createElement('div'), message = document.createElement('p');
    panel.className = 'sched-content';
    panel.id = 'routes-none';
    message.textContent = t('schedNoTimetableToday');
    panel.appendChild(message);
    panels.insertBefore(panel, panels.firstChild);
  }

  switchSchedTab(activeId ?? 'none');
  highlightNextTimes();
}

// Lines of a tab that a day-of-week timetable replaces on some of its days:
// code → { label, url, applied } (applied = in force in this tab today).
function overrideNotes(tab, overrides) {
  const days = tab.kind === 'weekday' ? [1, 2, 3, 4, 5] : tab.kind === 'weekend' ? [0, 6] : [];
  const notes = {};
  for (const o of overrides) {
    if (!o.weekdays?.some(d => days.includes(d))) continue;
    const applied = (tab.appliedOverrides || []).some(a => a.id === o.id);
    for (const [code, route] of Object.entries(o.routes || {}))
      notes[code] ||= { label: schedDayLabel(o.label || o.id), url: route.url, applied };
  }
  return notes;
}

// A departure's chips, one per bus that leaves at that time. A trip that starts
// away from the direction's terminal shows where it starts, one that ends
// before most of its direction's trips shows where it ends, and the
// timetable's own note ("kalabaklı") is kept.
const usualEndOf = block => {
  const trips = block?.trips || [], n = new Map();
  // A terminal departure the timetable says nothing more about runs to the end (undefined).
  const ends = [...trips.map(trip => trip.to),
    ...(block?.times || []).filter(time => !trips.some(trip => !trip.from && trip.time === time)).map(() => undefined)];
  for (const to of ends) n.set(to, (n.get(to) || 0) + 1);
  return [...n].sort((a, b) => b[1] - a[1])[0]?.[0];
};
function timeChip(time, block, usualEnd) {
  const trips = (block?.trips || []).filter(trip => trip.time === time);
  const plain = (block?.times || []).includes(time) && !trips.some(trip => !trip.from);
  return [...(plain ? [{}] : []), ...trips].map(trip => {
    const to = trip.to && trip.to !== usualEnd ? trip.to : null;
    const tag = [trip.from, to && '→ ' + to].filter(Boolean).join(' ') || trip.note;
    const title = [trip.from && t('tripFrom', { stop: trip.from }), to && t('tripTo', { stop: to }),
      trip.note && t('tripNote', { note: trip.note })].filter(Boolean).join(' ');
    return '<span class="time-chip" data-time="' + time + '"' + (title ? ' title="' + esc(title) + '"' : '') + '>' + time
      + (tag ? '<small class="chip-tag">' + esc(tag) + '</small>' : '') + '</span>';
  }).join('');
}

function renderRouteCards(routeMap, panelId, isToday, notes = {}) {
  const cont = document.getElementById(panelId);
  cont.innerHTML = '';
  const codes = Object.keys(routeMap).sort((a, b) => a.localeCompare(b, 'tr'));
  let shown = 0;

  for (const code of codes) {
    const entry = routeMap[code];
    if (!entry) continue;
    const { name, dir0, dir1 } = entry;

    // Keep the complete timetable available after service ends. Remaining
    // counts and departure highlights indicate what is still running today.
    const d0 = schedDepartures(dir0), d1 = schedDepartures(dir1);
    const end0 = usualEndOf(dir0), end1 = usualEndOf(dir1);

    const remaining = isToday ? (countUpcoming(d0) + countUpcoming(d1)) : (d0.length + d1.length);

    let body = '';
    // Direction 0
    if (d0.length) {
      const lbl = ic('arrow-right', 'sm') + (dir0.label ? esc(dir0.label) : t('dirOut'));
      body += '<div class="dir-section" data-dir="dir0"><div class="dir-lbl">' + lbl + '</div>'
        + '<div class="times-grid">' + d0.map(time => timeChip(time, dir0, end0)).join('') + '</div></div>';
    }
    // Direction 1
    if (d1.length) {
      const lbl = ic('arrow-right', 'sm') + (dir1.label ? esc(dir1.label) : t('dirIn'));
      body += '<div class="dir-section" data-dir="dir1"><div class="dir-lbl">' + lbl + '</div>'
        + '<div class="times-grid">' + d1.map(time => timeChip(time, dir1, end1)).join('') + '</div></div>';
    }
    if (!body) continue;

    const metaText = isToday
      ? (remaining > 0 ? t('schedRemaining',{n:remaining}) : t('schedNoneLeft'))
      : t('schedTotal',{n:(d0.length + d1.length)});

    // The line's color and code. The site's timetables carry the line's own
    // code; older PDF-parsed ones a name that starts with it, where express
    // entries ("… EKSPRES") map only to Kentkart's express variant ("11K-E",
    // "Ç3EKS", "ÇT3E"), never to the regular route.
    const pdfCode    = code.split(/\s+/)[0]; // e.g. "Ç1", "Ç11K", "Ç960"
    const baseCode   = pdfCode.replace(/^Ç(?=\d)/, '').toUpperCase(); // "11K"
    const isExpress  = !entry.code && /EKSPRES/i.test(name);
    const ktRoute    = kentkartRouteMap && (entry.code ? kentkartRouteMap.get(entry.code.toUpperCase()) : isExpress
      ? [...kentkartRouteMap.values()].find(r => expressBase(r.displayRouteCode) === schedCodeNorm(pdfCode))
      : kentkartRouteMap.get(pdfCode.toUpperCase()) || kentkartRouteMap.get(baseCode));
    // Timetable-only lines (not in the route network) carry their own color.
    const hexColor   = (ktRoute?.routeColor || entry.color)?.replace('#','').padStart(6,'0') || '252d40';
    const textColor  = (() => {
      const r=parseInt(hexColor.slice(0,2),16), g=parseInt(hexColor.slice(2,4),16), b=parseInt(hexColor.slice(4,6),16);
      return (r*299+g*587+b*114)/1000 > 145 ? '#000' : '#fff';
    })();
    const displayCode = entry.code || ktRoute?.displayRouteCode || (isExpress ? baseCode + '-E' : pdfCode);
    // The line's name; a PDF-parsed one starts with the route-code token, so
    // strip it to avoid duplication.
    const pdfDest    = entry.code ? name : name.replace(/^[A-ZÇŞĞÜÖİ0-9]+\s*/i, '').trim();
    const displayName = esc(pdfDest || name);
    // Live tracker for the line, when live positions are available.
    // (trackRoute waits for the route data itself, so the button does not
    // depend on the planner having loaded it yet.) Timetable-only lines have
    // no route or live feed.
    const liveBtn = liveEnabled() && !entry.timetableOnly && (entry.slug || getPathCache().some(pe => pe.path.displayRouteCode === displayCode))
      ? '<button class="sched-track-btn" onclick="event.stopPropagation();trackRoute(\'' + esc(displayCode) + '\')">'
        + t('canli') + '</button>' : '';
    // A day-of-week timetable for this line: in force today, or a link to it.
    const note = notes[entry.code || code];
    const noteHtml = !note ? '' : note.applied
      ? '<div class="sched-override-note">' + esc(t('schedOverrideToday', { day: note.label })) + '</div>'
      : '<div class="sched-override-note">' + esc(t('schedOverrideOther', { day: note.label }))
        + (/^https?:\/\//i.test(note.url || '') ? ' <a href="' + esc(note.url) + '" target="_blank" rel="noopener noreferrer">' + esc(t('schedOverrideLink', { day: note.label })) + '</a>' : '') + '</div>';

    const card = document.createElement('div');
    card.className = 'route-card';
    card.dataset.code = code;
    card.innerHTML =
      '<div class="route-card-header" onclick="this.parentElement.classList.toggle(\'open\')">' +
        '<div class="rc-title">' +
          '<span class="sched-badge" style="background:#' + hexColor + ';color:' + textColor + '">' + esc(displayCode) + '</span>' +
          '<span class="rc-name">' + displayName + '</span>' +
        '</div>' +
        '<div class="rc-side">' +
          '<span class="rc-meta">' + metaText + '</span>' +
          liveBtn +
          '<span class="rc-chevron">' + ic('chevron-down') + '</span>' +
        '</div>' +
      '</div>' +
      '<div class="route-card-body">' + noteHtml + body + '</div>';
    cont.appendChild(card);
    shown++;
  }

  if (!shown)
    cont.innerHTML = '<p>' +
      (isToday ? t('schedNoneTodayLong') : t('schedNoneForDay')) + '</p>';
}

function highlightNextTimes() {
  const nowMins = schedNowMins();
  // Only today's tab, while it is open: another day's departures are neither past nor next
  const visible = document.querySelector('.sched-content.visible');
  if (!visible || visible.id !== 'routes-' + schedTodayId) return;
  visible.querySelectorAll('.time-chip').forEach(chip => {
    const [h, m] = chip.dataset.time.split(':').map(Number);
    const mins   = h < 4 ? h * 60 + m + 1440 : h * 60 + m;
    chip.className = 'time-chip' + (mins < nowMins ? ' past' : '');
  });
  // Mark next upcoming chip — prefer today's times (h >= 4) over overnight wrap-around
  visible.querySelectorAll('.dir-section .times-grid').forEach(grid => {
    const upcoming = [...grid.querySelectorAll('.time-chip:not(.past)')];
    const next = upcoming.find(c => parseInt(c.dataset.time) >= 4) || upcoming[0];
    if (next) next.classList.add('next');
  });
  updateTodayCards(visible);
}

// Today's card headers: runs left, or — once every departure has left — whether
// the last bus is still on the road (live when the live feed answers, else by
// the schedule), marking its departure chip. Runs on tab open and every minute
// (highlightNextTimes).
const _lastBusLive = new Map(); // "code|dir" → { at, buses } — one live answer per minute
function _lastBusLiveFor(p) {
  const k = p.displayRouteCode + '|' + p.direction, hit = _lastBusLive.get(k);
  if (hit && Date.now() - hit.at < 55000) return hit.buses;
  const buses = fetchLiveLines([p.slug]).then(m => liveBusesOnPath(p, m.get(p.slug))?.filter(b => b.onRoute) ?? null);
  _lastBusLive.set(k, { at: Date.now(), buses });
  return buses;
}
let _todayCardsGen = 0;
function updateTodayCards(panel) {
  if (!document.getElementById('scr-schedule')?.classList.contains('active')) return;
  const gen = ++_todayCardsGen, now = _schedNow();
  for (const card of panel.querySelectorAll('.route-card')) {
    const entry = schedTodayRoutes[card.dataset.code], meta = card.querySelector('.rc-meta');
    if (!entry || !meta) continue;
    const left = countUpcoming(schedDepartures(entry.dir0)) + countUpcoming(schedDepartures(entry.dir1));
    meta.textContent = left ? t('schedRemaining', { n: left }) : t('schedNoneLeft');
    if (left) continue;
    const paths = getPathCache().map(pe => pe.path)
      .filter(p => findSchedEntry(schedTodayRoutes, p.displayRouteCode) === entry);
    const onRoad = lastTripsOnRoad(entry, paths, now);
    if (!onRoad.length) continue;
    const mark = running => {
      if (!running.length) return;
      meta.textContent = t('schedLastBusOnRoad');
      for (const o of running)
        card.querySelector((o.dir ? '.dir-section[data-dir="' + o.dir + '"] ' : '') + '.time-chip[data-time="' + o.time + '"]')
          ?.classList.add('active-bus');
    };
    if (!liveEnabled()) { mark(onRoad.filter(o => o.onSchedule)); continue; }
    Promise.all(onRoad.map(o => _lastBusLiveFor(o.path))).then(lists => {
      if (gen === _todayCardsGen) mark(onRoad.filter((o, i) => lastBusRunning(o, lists[i])));
    });
  }
}

async function refreshSchedule() {
  loadScheduleStatus();
  document.getElementById('schedLoading').style.display = '';
  document.querySelectorAll('.sched-content').forEach(el => el.classList.remove('visible'));
  try {
    await loadScheduleData(true);
    renderSchedule();
  } catch(e) {
    setSchedProgress(100, t('schedError',{err:e.message}), true);
    schedLoadFailed = true;
    if (getSchedule()) renderSchedule();
  }
}

// Kick off schedule loading on the next tick. This MUST run after the whole
// inline script has executed, because loadScheduleData → setSchedProgress → t()
// reads the STR i18n dictionary, which is a `const` declared further down this
// file. Calling it inline here would hit STR's temporal dead zone and throw
// ("Cannot access 'STR' before initialization"), which silently stranded the
// schedule on a cold load (first visit / private tab / cleared cache).
setTimeout(async () => {
  loadScheduleStatus();
  try {
    await loadScheduleData(false);
    renderSchedule();
    applyDeepLink();
  } catch(e) {
    setSchedProgress(100, t('schedLoadFail',{err:e.message}), true);
    schedLoadFailed = true;
  }
}, 0);

// Every minute and on return to the app: move the past/next marks on, and when
// the service day has changed (at 04:00, todayParts) render the new day.
function scheduleTick() {
  if (schedDayYmd && schedDayYmd !== todayParts().ymd) rerenderSchedule();
  else highlightNextTimes();
}
setInterval(scheduleTick, 60000);

// A first load that failed is tried again when the network or the user is back.
async function retryFailedLoads() {
  if (stopsLoadFailed) loadPlannerStops();
  if (!schedLoadFailed) return;
  schedLoadFailed = false;
  await refreshSchedule();
  if (getSchedule()) applyDeepLink();
}
window.addEventListener('online', retryFailedLoads);
document.addEventListener('visibilitychange', () => { if (!document.hidden) { retryFailedLoads(); scheduleTick(); } });

setInterval(() => { if (!document.hidden) loadScheduleStatus(); }, 5 * 60000);

function esc(s) { return s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;'); }

let SETTINGS = (() => {
  try { return { ...SETTINGS_DEFAULTS, ...JSON.parse(localStorage.getItem('bm_settings_v1') || '{}') }; }
  catch { return { ...SETTINGS_DEFAULTS }; }
})();
function saveSettings() { try { localStorage.setItem('bm_settings_v1', JSON.stringify(SETTINGS)); } catch {} }

// ══════════════════════════════════════════════════════════════
// i18n — Turkish / English. Data-sourced text (municipality day/Bayram labels,
// kentkart stop & route names) stays Turkish; everything user-facing in the UI
// goes through t(). Language is resolved once: saved pref → browser → Turkish.
// ══════════════════════════════════════════════════════════════
if (!SETTINGS.lang) { SETTINGS.lang = /^tr/i.test(navigator.language || '') ? 'tr' : 'en'; saveSettings(); }
// Common municipality day labels → English (data otherwise stays Turkish).
const SCHED_DAY_LABELS_EN = { 'Hafta İçi': 'Weekday', 'Hafta Sonu': 'Weekend', 'Pazartesi': 'Monday', 'Salı': 'Tuesday',
  'Çarşamba': 'Wednesday', 'Perşembe': 'Thursday', 'Cuma': 'Friday', 'Cumartesi': 'Saturday', 'Pazar': 'Sunday' };
function schedDayLabel(label) {
  if (!label) return label;
  // The site spells some day types in capitals ("CUMA"): show "Cuma".
  let l = label.trim();
  if (l === l.toLocaleUpperCase('tr') && /\p{L}/u.test(l))
    l = l.toLocaleLowerCase('tr').replace(/(^|\s)\p{L}/gu, c => c.toLocaleUpperCase('tr'));
  return lang() === 'en' && SCHED_DAY_LABELS_EN[l] ? SCHED_DAY_LABELS_EN[l] : l;
}
// Active UI language. NOT named `L` — that's Leaflet's global.
function lang() { return SETTINGS.lang === 'en' ? 'en' : 'tr'; }
function t(key, vars) {
  const dict = STR[lang()] || STR.tr;
  let s = dict[key]; if (s == null) s = STR.tr[key]; if (s == null) return key;
  if (vars) for (const k in vars) s = s.split('{' + k + '}').join(vars[k]);
  return s;
}
// Translate static markup tagged with data-i18n* attributes.
function applyStaticI18n() {
  document.querySelectorAll('[data-i18n]').forEach(el => { el.textContent = t(el.dataset.i18n); });
  document.querySelectorAll('[data-i18n-html]').forEach(el => { el.innerHTML = t(el.dataset.i18nHtml); });
  document.querySelectorAll('[data-i18n-title]').forEach(el => { el.title = t(el.dataset.i18nTitle); });
  document.querySelectorAll('[data-i18n-ph]').forEach(el => { el.placeholder = t(el.dataset.i18nPh); });
  setClockLabel(_clockText);
  document.documentElement.lang = lang();
  document.querySelectorAll('[data-lang-opt]').forEach(b => b.classList.toggle('active', b.dataset.langOpt === lang()));
}
// Re-render whatever is on screen so a language switch takes effect immediately.
function refreshActiveI18n() {
  try { if (getSchedule()) rerenderSchedule(); } catch {}
  try { if (currentMatches && currentMatches.length) renderPlannerResults(currentMatches); } catch {}
  try { if (tripMatch) showTripDetail(tripMatch, false, true); } catch {}
  // Planner guide (shown before any plan): re-render it for the current pick mode.
  try { if (document.getElementById('planner-guide') && (mode === 'origin' || mode === 'dest')) showPlannerGuide(mode); } catch {}
  try { renderBookmarksBar(); renderRecentDests(); } catch {}
  try { _renderPlaceCard(); } catch {}
  try { if (document.getElementById('scr-stops')?.classList.contains('active')) renderStopsList(); } catch {}
}
function setLang(l) {
  SETTINGS.lang = (l === 'en' ? 'en' : 'tr');
  saveSettings();
  applyStaticI18n();
  refreshActiveI18n();
}

// When the plan departs: a preset is relative ("+30 min", planRel minutes from
// now); a chosen clock time is absolute (planAt, in epoch minutes) and stays put
// while time passes. planOffset() is either one in minutes from now.
let planRel = 0, planAt = null;
const _epochMin = () => Math.floor(Date.now() / 60000);
const planOffset = () => planAt == null ? planRel : Math.max(0, planAt - _epochMin());
// The planned clock minutes, counted from today's midnight (can pass 1440).
const planMins = () => new Date().getHours() * 60 + new Date().getMinutes() + planOffset();
// Plan for the next `mins` o'clock (minutes since midnight): one already past today is tomorrow's.
function setPlanClock(mins) {
  const now = new Date().getHours() * 60 + new Date().getMinutes();
  planAt = _epochMin() + (mins - now + 1440) % 1440;
}

// The planner's time button: what the plan is for ("Now", "+30 min", "Arrive 18:30").
// null = planning for now; kept as state so a language switch can redraw it.
let _clockText = null;
function setClockLabel(text) {
  _clockText = text || null;
  const btn = document.getElementById('btnPlanTime');
  if (btn) btn.innerHTML = ic('clock') + '<span>' + esc(_clockText || t('tNow')) + '</span>' + ic('chevron-down', 'chev');
}

// Arrive-by mode: 'depart' plans forward from a time (planOffset); 'arrive'
// plans backward so the trip lands by a deadline. The deadline lives in
// arriveByMins (service-day frame); until one is typed, 'arrive' behaves like
// depart-now — arriveActive() is the "really planning backward" check.
let planMode = 'depart';
let arriveByMins = null;
const arriveActive = () => planMode === 'arrive' && arriveByMins != null;

// "Planning ahead" = anything other than leaving right now (a departure offset
// OR an arrive-by deadline). Step-by-step mode starts now, so it is off. A trip
// restored from a shared link is still allowed into step-by-step mode because
// following that pinned itinerary is the purpose of the link.
const planningAhead = () => planOffset() > 0 || arriveActive();
const canStartGuidedTrip = m => !!m && (!planningAhead() || m._restoredFromTripLink === true);

// Set while a shared-trip deep link restores origin/dest through applyPoint:
// the pinned trip must render, not the auto re-plan that "both points set"
// normally triggers.
let _suppressAutoPlan = false;

// Service-day minutes → wall-clock "HH:MM" (the +1440 early-morning shift undone).
const _fmtSched = mins => {
  const r = ((Math.round(mins) % 1440) + 1440) % 1440;
  return String(Math.floor(r / 60)).padStart(2, '0') + ':' + String(r % 60).padStart(2, '0');
};

let allStops     = new Map();
let allRoutes    = [];
let stopToRoutes = new Map();
let mode         = 'origin';
let originStop = null, destStop   = null;
let originClick = null, destClick = null;
let originMarker = null, destMarker = null;
let originPin = null, destPin = null;
let drawnLayers     = [];
let networkStopLayer = null;
let refreshTimer = null;
let selectedMatch = null;
let currentMatches = [];
let tripMatch = null;
let currentTaxi = null;   // { km, min, tl } driving estimate for the active O/D, shown at the bottom of results
// Guided "Start Trip" state — self-contained; draws only into its own layer group.
let guided = { active: false, m: null, steps: [], idx: 0, group: null, timer: null, wakeLock: null, userPanned: false };
let _guidedPanHook = false;
// Block origin/dest picking while a guided trip is active. (The End/Back/Next
// buttons stopPropagation so their clicks never reach the map in the first place
// — see guidedRenderBanner; this just stops stray map taps mid-trip.)
function guidedLocksPicks() { return !!(guided && guided.active); }
let stopRefreshTimer = null;
let openStopId   = null;

// ── Bookmarks ─────────────────────────────────────────────────────────────────
let bookmarks = (() => { try { return JSON.parse(localStorage.getItem('bm_locations') || '[]'); } catch { return []; } })();

function saveBookmarks() {
  try { localStorage.setItem('bm_locations', JSON.stringify(bookmarks)); } catch {}
}

// ── Recent destinations ──────────────────────────────────────────────────────
let recentDests = (() => { try { return JSON.parse(localStorage.getItem('bm_recent_dests_v1') || '[]'); } catch { return []; } })();

// ── Deep-link parsing ───────────────────────────────────────────────────────
// Share-friendly URLs like /?stop=12345 open that stop's detail in Duraklar.
let _pendingStopDeepLink = (() => {
  try { return new URLSearchParams(window.location.search).get('stop') || null; }
  catch { return null; }
})();

// Shareable trips: /?trip=1&o=lat,lng&d=lat,lng&m=depart|arrive&t=HH:MM
//                        &l1=code|dir|boardId|alightId[&l2=…]
// The link pins the trip by IDENTITY (exact route+direction+stops per leg) and
// by an ABSOLUTE clock time — never "now" and never a rank in the results list —
// so reopening it reconstructs the same trip with the same schedule clocks.
let _pendingTripDeepLink = (() => {
  try {
    const q = new URLSearchParams(window.location.search);
    if (q.get('trip') !== '1') return null;
    // MacroDroid's Open Website action can encode an already-encoded query
    // value once more. URLSearchParams removes the outer layer, leaving values
    // such as "40.15%2C26.41" and "1%7C0%7C101%7C102". Decode that remaining
    // layer when present while leaving ordinary shared links unchanged.
    const param = key => {
      const value = q.get(key);
      if (value == null) return null;
      try { return decodeURIComponent(value); }
      catch { return value; }
    };
    const pt = s => { const [lat, lng] = (s || '').split(',').map(Number); return isFinite(lat) && isFinite(lng) ? { lat, lng } : null; };
    const leg = s => { const [code, dir, board, alight] = (s || '').split('|'); return code && dir != null && board && alight ? { code, dir, board, alight } : null; };
    const o = pt(param('o')), d = pt(param('d'));
    const m = param('m') === 'arrive' ? 'arrive' : 'depart';
    const rawTime = param('t');
    const tm = /^\d{1,2}:\d{2}$/.test(rawTime || '') ? rawTime : null;
    const legs = [leg(param('l1')), leg(param('l2'))].filter(Boolean);
    if (!o || !d || !tm || !legs.length) return null;
    return { o, d, m, t: tm, legs };
  } catch { return null; }
})();

function applyDeepLink() {
  if (_pendingTripDeepLink) _applyTripDeepLink();
  if (!_pendingStopDeepLink) return;
  if (!allStops || !allStops.size) return; // try again after stops finish loading
  const id = _pendingStopDeepLink;
  _pendingStopDeepLink = null;
  if (!allStops.has(id)) return;            // unknown stop, give up silently
  stopDetailId = id;
  pushRecentStop(id);
  showScreen('stops');
}

// Restore a shared trip: pin the time, place origin/dest (without triggering the
// auto re-plan), rebuild the exact trip headlessly, and open its detail. If the
// trip can't be rebuilt any more (route/stop gone, deadline infeasible), fall
// back to a normal plan for the same inputs so the link still lands somewhere useful.
// Async (walk-distance fetch) and deliberately un-awaited by applyDeepLink.
async function _applyTripDeepLink() {
  // Stops and the timetable load independently. Leave the link pending until
  // both are ready; otherwise an empty dayData makes a valid trip look gone.
  if (!window._map || !allStops.size || !getPathCache().length || !getActiveSchedule()) return;
  const spec = _pendingTripDeepLink;
  _pendingTripDeepLink = null;

  // 1. Pin the time state exactly as the sharer had it (absolute clock time).
  const [h, mn] = spec.t.split(':').map(Number);
  planMode = spec.m;
  if (spec.m === 'arrive') {
    arriveByMins = _schedFrame(h * 60 + mn);
    planRel = 0; planAt = null;
  } else {
    arriveByMins = null;
    setPlanClock(h * 60 + mn);
  }
  const inp = document.getElementById('custom-time-input');
  if (inp) inp.value = spec.t;
  document.querySelectorAll('.plan-time-btn[data-offset]').forEach(b => b.classList.remove('active'));
  document.getElementById('btn-custom-time')?.classList.add('active');
  _syncPlanModeButtons();
  setClockLabel((spec.m === 'arrive' ? t('tArrive') + ' ' : '') + spec.t);

  // 2. Place origin/dest through the normal path (markers, cards, recents) but
  //    keep applyPoint's "both set → findRoutes()" from racing the pinned trip.
  _suppressAutoPlan = true;
  try {
    applyPoint(spec.o.lat, spec.o.lng, 'origin');
    applyPoint(spec.d.lat, spec.d.lng, 'dest');
  } finally { _suppressAutoPlan = false; }
  if (!originClick || !destClick) return; // out-of-bounds coords — applyPoint already hinted

  showScreen('planner');

  // 3. Real walk distances for the two endpoints, through the SAME machinery
  //    the planner uses (persistent cache → Valhalla matrix → haversine
  //    fallback) — so the rebuilt leave/arrive clocks equal the sharer's to
  //    the minute instead of drifting on the walk estimate.
  const first = spec.legs[0], last = spec.legs[spec.legs.length - 1];
  const findStop = (lg, id) => {
    const pe = getPathCache().find(pe => pe.path.displayRouteCode === lg.code
                                      && String(pe.path.direction) === String(lg.dir));
    const s = (pe?.path.busStopList || []).find(s => String(s.stopId) === String(id));
    return s ? { id: s.stopId, lat: +s.lat, lng: +s.lng } : null;
  };
  const bStop = findStop(first, first.board), aStop = findStop(last, last.alight);
  let walkB = null, walkA = null;
  if (bStop && aStop) {
    const wc = { get: _walkDistGet, set: _walkDistSet };
    const [bm, am] = await Promise.all([
      _walkDistances(spec.o, new Map([[bStop.id, bStop]]), false, { cache: wc, matrix: _walkMatrix }),
      _walkDistances(spec.d, new Map([[aStop.id, aStop]]), true,  { cache: wc, matrix: _walkMatrix }),
    ]);
    walkB = bm.get(bStop.id) ?? null; walkA = am.get(aStop.id) ?? null;
  }

  // 4. Rebuild the exact trip; fall back to a fresh plan if it no longer exists.
  // An arrive-by link can be opened after its deadline (for example from phone
  // notification history). In that case the normal current-time floor makes
  // every pinned bus unreachable and rejects an otherwise valid link. Rebuild
  // from the start of the service day so the exact timetable trip can still be
  // shown.
  const restoreNowMins = arriveActive() && arriveByMins <= _schedNow()
    ? _schedFrame(4 * 60)
    : _schedFrame(planMins());
  const m = buildTripFromSpec({ origin: spec.o, dest: spec.d, legs: spec.legs }, {
    pathCache: getPathCache(), dayData: getActiveRoutes(), settings: SETTINGS,
    nowMins: restoreNowMins,
    arriveByMins: arriveActive() ? arriveByMins : null,
    walkB, walkA,
  });
  if (!m) { setHint(t('tripLinkGone'), true); findRoutes(); return; }
  m._restoredFromTripLink = true;
  currentMatches = [m];
  hidePlannerGuide();
  setHint(t('tripLinkRestored'));
  renderPlannerResults(currentMatches);
  showTripDetail(m);
  expandPanel(1);
}

// Build the share URL for a planned trip (the inverse of the parser above).
// The effective planning time is ALWAYS pinned as an absolute HH:MM — sharing a
// "now" plan freezes the current clock, so the link reproduces the same buses
// and hours whenever it is opened (live positions excepted; they're live).
function _tripShareUrl(m) {
  const q = new URLSearchParams();
  q.set('trip', '1');
  const pt = p => p.lat.toFixed(5) + ',' + p.lng.toFixed(5);
  q.set('o', pt(originClick)); q.set('d', pt(destClick));
  const effMins = arriveActive() ? arriveByMins : planMins();
  q.set('m', arriveActive() ? 'arrive' : 'depart');
  q.set('t', _fmtSched(effMins));
  const leg = l => [l.path.displayRouteCode, l.path.direction, l.board.stopId, l.alight.stopId].join('|');
  if (m.isMultiLeg) { q.set('l1', leg(m.leg1)); q.set('l2', leg(m.leg2)); }
  else q.set('l1', leg(m));
  return window.location.origin + window.location.pathname + '?' + q.toString();
}

function shareTrip() {
  const m = tripMatch;
  if (!m || !originClick || !destClick) return;
  const url = _tripShareUrl(m);
  const route = m.isMultiLeg
    ? m.leg1.path.displayRouteCode + '+' + m.leg2.path.displayRouteCode
    : m.path.displayRouteCode;
  const from = m.isMultiLeg ? m.leg1.board.stopName : m.board.stopName;
  const to   = m.isMultiLeg ? m.leg2.alight.stopName : m.alight.stopName;
  const text = t('tripShareText', { route, from, to });
  if (navigator.share) {
    navigator.share({ title: text, text, url }).catch(() => {});
  } else if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(url).then(
      () => setHint(t('linkCopied')),
      () => prompt(t('copyLinkPrompt'), url)
    );
  } else {
    prompt(t('copyLinkPrompt'), url);
  }
}

// ── Duraklar tab state ──────────────────────────────────────────────────────
let favStops    = (() => { try { return JSON.parse(localStorage.getItem('bm_fav_stops_v1')    || '[]'); } catch { return []; } })();
let recentStops = (() => { try { return JSON.parse(localStorage.getItem('bm_recent_stops_v1') || '[]'); } catch { return []; } })();
let lastUserPos  = null;       // {lat, lng} cached for the session
let nearbyDenied = false;      // GPS denied/unavailable — show hint instead
let stopDetailId = null;       // currently drilled-in stop, null = list view

function saveStopFavs()    { try { localStorage.setItem('bm_fav_stops_v1',    JSON.stringify(favStops));    } catch {} }
function saveRecentStops() { try { localStorage.setItem('bm_recent_stops_v1', JSON.stringify(recentStops)); } catch {} }

function toggleFavStop(stopId) {
  if (favStops.includes(stopId)) favStops = favStops.filter(id => id !== stopId);
  else                            favStops = [stopId, ...favStops];
  saveStopFavs();
  renderStopsList();
}

function pushRecentStop(stopId) {
  if (!stopId) return;
  recentStops = [{ stopId, ts: Date.now() }, ...recentStops.filter(r => r.stopId !== stopId)].slice(0, 5);
  saveRecentStops();
}

function saveRecentDests() {
  try { localStorage.setItem('bm_recent_dests_v1', JSON.stringify(recentDests)); } catch {}
}

function pushRecentDest(stop) {
  if (!stop || !stop.stopId) return;
  recentDests = [{ stopId: stop.stopId, stopName: stop.stopName, lat: stop.lat, lng: stop.lng, ts: Date.now() },
                 ...recentDests.filter(r => r.stopId !== stop.stopId)].slice(0, 5);
  saveRecentDests();
}

function removeRecentDest(stopId) {
  recentDests = recentDests.filter(r => r.stopId !== stopId);
  saveRecentDests();
  renderRecentDests();
}

function renderRecentDests() {
  const el = document.getElementById('recent-dests');
  if (!el) return;
  // Only show in 'dest' mode when destination not yet picked, and we have history
  if (mode !== 'dest' || destClick || !recentDests.length) { el.style.display = 'none'; el.innerHTML = ''; return; }
  // Filter out stops that no longer exist (data refreshed)
  const valid = recentDests.filter(r => allStops.has(r.stopId));
  if (valid.length !== recentDests.length) { recentDests = valid; saveRecentDests(); }
  if (!valid.length) { el.style.display = 'none'; el.innerHTML = ''; return; }
  el.style.display = 'flex';
  el.innerHTML = '<span class="chip-label">' + ic('history', 'sm') + '</span>' + valid.map(r =>
    '<span class="chip" onclick="useRecentDest(\'' + r.stopId + '\')">' +
      '<span>' + esc(r.stopName) + '</span>' +
      '<span class="chip-x" onclick="event.stopPropagation();removeRecentDest(\'' + r.stopId + '\')">' + ic('x', 'sm') + '</span>' +
    '</span>'
  ).join('');
}

function useRecentDest(stopId) {
  const r = recentDests.find(x => x.stopId === stopId);
  if (!r) return;
  setMode('dest');
  applyPoint(r.lat, r.lng, 'dest');
}

// ── Settings ─────────────────────────────────────────────────────────────────
function applyTheme(mode) {
  // mode: 'dark' | 'light' | 'system'
  let effective = mode;
  if (mode === 'system') {
    effective = matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  }
  document.documentElement.setAttribute('data-theme', effective);
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', effective === 'light' ? '#ffffff' : '#1a1f26');
  // Update active state on theme buttons
  document.querySelectorAll('.theme-btn').forEach(b => {
    b.classList.toggle('active', b.dataset.themeOpt === mode);
  });
}

function setTheme(mode) {
  SETTINGS.theme = mode;
  saveSettings();
  applyTheme(mode);
}

let _settingsRefreshTimer = null;
function updateSliderFill(slider) {
  const pct = ((slider.value - slider.min) / (slider.max - slider.min)) * 100;
  slider.style.setProperty('--val-pct', pct);
}
function initSettingsScreen() {
  // Sliders
  const rSlider = document.getElementById('walkRadiusSlider');
  const sSlider = document.getElementById('walkSpeedSlider');
  const rVal    = document.getElementById('walkRadiusVal');
  const sVal    = document.getElementById('walkSpeedVal');
  if (!rSlider) return;
  rSlider.value = SETTINGS.walkRadius;
  sSlider.value = SETTINGS.walkSpeedMpm;
  rVal.textContent = SETTINGS.walkRadius + ' m';
  sVal.textContent = SETTINGS.walkSpeedMpm + ' ' + t('unitMpm');
  updateSliderFill(rSlider);
  updateSliderFill(sSlider);

  const onSlide = () => {
    SETTINGS.walkRadius   = parseInt(rSlider.value, 10);
    SETTINGS.walkSpeedMpm = parseInt(sSlider.value, 10);
    rVal.textContent = SETTINGS.walkRadius + ' m';
    sVal.textContent = SETTINGS.walkSpeedMpm + ' ' + t('unitMpm');
    updateSliderFill(rSlider);
    updateSliderFill(sSlider);
    clearTimeout(_settingsRefreshTimer);
    _settingsRefreshTimer = setTimeout(() => {
      saveSettings();
      if (originClick && destClick) findRoutes();
    }, 300);
  };
  rSlider.oninput = onSlide;
  sSlider.oninput = onSlide;

  // Theme active button
  applyTheme(SETTINGS.theme || 'dark');

  // Offline map: show actual tile count and rough size estimate
  const hint = document.getElementById('mapCacheHint');
  if (hint) {
    const count = _tilesForBounds().length;
    const sizeMB = Math.max(1, Math.round(count * 12 / 1024));  // ~12 KB / tile average
    hint.textContent = t('offlineHintSize', { count, size: sizeMB });
  }
}

function resetWalkRadius() {
  SETTINGS.walkRadius = SETTINGS_DEFAULTS.walkRadius;
  saveSettings();
  const s = document.getElementById('walkRadiusSlider');
  if (s) { s.value = SETTINGS.walkRadius; updateSliderFill(s); document.getElementById('walkRadiusVal').textContent = SETTINGS.walkRadius + ' m'; }
  if (originClick && destClick) findRoutes();
}
function resetWalkSpeed() {
  SETTINGS.walkSpeedMpm = SETTINGS_DEFAULTS.walkSpeedMpm;
  saveSettings();
  const s = document.getElementById('walkSpeedSlider');
  if (s) { s.value = SETTINGS.walkSpeedMpm; updateSliderFill(s); document.getElementById('walkSpeedVal').textContent = SETTINGS.walkSpeedMpm + ' ' + t('unitMpm'); }
  if (originClick && destClick) findRoutes();
}

function clearBookmarksData() {
  if (!confirm(t('clearBookmarksConfirm'))) return;
  bookmarks = [];
  saveBookmarks();
  renderBookmarksBar();
  alert(t('cleared'));
}
function clearRecentsData() {
  if (!confirm(t('clearRecentsConfirm'))) return;
  recentDests = [];
  saveRecentDests();
  renderRecentDests();
  // Searched places are recent destinations too — one "clear recents" must
  // not leave the map-search dropdown still listing where you've been.
  recentPlaces = [];
  try { localStorage.removeItem('bm_recent_places_v1'); } catch {}
  alert(t('cleared'));
}
function resetOnboarding() {
  localStorage.removeItem('onboarded_v2');
  alert(t('onboardingReset'));
}

// ── Offline map tile pre-cache ─────────────────────────────────────────────
// Compute all OSM tiles covering MAP_BOUNDS at every allowed zoom, fetch them
// (routed through the SW → cached). Cap concurrency so we don't hammer OSM.
function _lng2tile(lng, z) { return Math.floor((lng + 180) / 360 * Math.pow(2, z)); }
function _lat2tile(lat, z) {
  const r = lat * Math.PI / 180;
  return Math.floor((1 - Math.log(Math.tan(r) + 1/Math.cos(r)) / Math.PI) / 2 * Math.pow(2, z));
}
function _tilesForBounds() {
  // Match Leaflet's _getSubdomain formula: subdomains[abs(x+y) % len]
  // so every URL we pre-cache here is exactly the one Leaflet will request.
  const urls = [];
  const [[sLat, wLng], [nLat, eLng]] = MAP_BOUNDS;
  const subs = ['a','b','c'];
  for (let z = MAP_MIN_ZOOM; z <= MAP_NATIVE_MAX_ZOOM; z++) {
    const x0 = _lng2tile(wLng, z), x1 = _lng2tile(eLng, z);
    const y0 = _lat2tile(nLat, z), y1 = _lat2tile(sLat, z);
    for (let x = Math.min(x0,x1); x <= Math.max(x0,x1); x++) {
      for (let y = Math.min(y0,y1); y <= Math.max(y0,y1); y++) {
        const sub = subs[Math.abs(x + y) % subs.length];
        urls.push(`https://${sub}.tile.openstreetmap.org/${z}/${x}/${y}.png`);
      }
    }
  }
  return urls;
}
let _tileDownloadAbort = null;
async function downloadOfflineMap() {
  const urls = _tilesForBounds();
  const total = urls.length;
  const btn = document.getElementById('mapCacheBtn');
  const status = document.getElementById('mapCacheStatus');
  if (!btn || !status) return;
  if (_tileDownloadAbort) { _tileDownloadAbort.abort(); _tileDownloadAbort = null; btn.textContent = t('setOfflineBtn'); status.textContent = t('cancelled'); return; }
  _tileDownloadAbort = new AbortController();
  const signal = _tileDownloadAbort.signal;
  btn.textContent = t('cancelBtn');
  // Pull the POI index into the SW's data cache while we're here. Someone who
  // primes the map for offline use expects to be able to SEARCH it offline too,
  // and the index is otherwise only fetched on the first search — which they
  // may well make with no network.
  _loadPlaceIndex();
  let done = 0, failed = 0;
  const update = () => { status.textContent = done + ' / ' + total + (failed ? ' (' + failed + ' ' + t('tileErrors') + ')' : ''); };
  update();
  let idx = 0;
  async function worker() {
    while (idx < urls.length && !signal.aborted) {
      const u = urls[idx++];
      try {
        const r = await fetch(u, { signal });
        if (!r.ok) failed++;
      } catch { if (!signal.aborted) failed++; }
      done++;
      update();
    }
  }
  await Promise.all(Array.from({length: 4}, worker));
  _tileDownloadAbort = null;
  btn.textContent = t('setOfflineBtn');
  if (signal.aborted) return;
  status.textContent = t('offlineDone', { ok: (done - failed), total });
  try { localStorage.setItem('bm_map_cached_v1', String(Date.now())); } catch {}
}

function renderBookmarksBar() {
  const list = document.getElementById('bm-list');
  if (!list) return;
  // Update header button label with count
  const lbl = document.getElementById('bm-toggle-label');
  if (lbl) lbl.textContent = bookmarks.length ? t('savedPlacesN',{n:bookmarks.length}) : t('savedPlaces');
  if (!bookmarks.length) {
    list.innerHTML = '<div class="bm-dd-empty">'+t('bmEmpty')+'</div>';
    return;
  }
  list.innerHTML = bookmarks.map((bm, i) =>
    '<div class="bm-card">' +
      '<span class="bm-icon">' + ic('star', 'fill sm') + '</span>' +
      '<span class="bm-name" title="' + esc(bm.name) + '">' + esc(bm.name) + '</span>' +
      '<div class="bm-actions">' +
        '<button class="bm-btn origin" onclick="useBookmark('+i+',\'origin\')" title="'+t('bmStart')+'">' + ic('pin', 'sm') + '</button>' +
        '<button class="bm-btn dest"   onclick="useBookmark('+i+',\'dest\')"   title="'+t('bmDest')+'">' + ic('flag', 'sm') + '</button>' +
        '<button class="bm-btn del"    onclick="deleteBookmark('+i+')"         title="'+t('bmDelete')+'">' + ic('trash', 'sm') + '</button>' +
      '</div>' +
    '</div>'
  ).join('');
}

function toggleBmDropdown() {
  const dd  = document.getElementById('bm-dropdown');
  const btn = document.getElementById('bm-toggle-btn');
  const open = dd.classList.toggle('open');
  btn.classList.toggle('open', open);
  if (open) renderBookmarksBar();
}

// ── Stop search (Duraklar tab) ──────────────────────────────────────────────
// Accent-insensitive folding is _foldTr, imported from core.js so the POI build
// keys its dedupe with exactly the fold the user's query goes through.

// Render one stop list item. `distMeters` optional — when omitted and GPS is
// known, the distance is computed automatically so it shows up in every list.
function _stopItemHtml(stopId, stopName, distMeters) {
  const fav    = favStops.includes(stopId);
  const routes = stopToRoutes.get(stopId) || [];
  // Dedup by routeCode, sort, build small colour chips
  const seenR = new Set(), uniqR = [];
  for (const r of routes) {
    if (seenR.has(r.routeCode)) continue;
    seenR.add(r.routeCode); uniqR.push(r);
  }
  uniqR.sort((a, b) => a.routeCode.localeCompare(b.routeCode, 'tr'));
  const MAX_CHIPS = 6;
  const visible = uniqR.slice(0, MAX_CHIPS);
  const more    = uniqR.length - visible.length;
  const chipsHtml = visible.map(r => {
    const hex = (r.routeColor || '4a7dc0').replace('#','').padStart(6,'0');
    return '<span class="ss-route-chip" style="background:#' + hex + ';color:' + textOnHex(hex) + '">' + esc(r.routeCode) + '</span>';
  }).join('') + (more > 0 ? '<span class="ss-route-chip more">+' + more + '</span>' : '');

  // Auto-fill distance from cached GPS when not explicitly provided.
  if (distMeters == null && lastUserPos) {
    const s = allStops.get(stopId);
    if (s) distMeters = haversine(lastUserPos.lat, lastUserPos.lng, s.lat, s.lng);
  }

  const meta = ['#' + esc(stopId)];
  if (distMeters != null) {
    meta.push(distMeters < 1000 ? Math.round(distMeters) + ' m' : (distMeters/1000).toFixed(1) + ' km');
  }
  return '<div class="ss-item" onclick="openStopDetail(\'' + stopId + '\')">'
       +   '<div class="ss-text">'
       +     '<div class="ss-name">' + esc(stopName) + '</div>'
       +     '<div class="ss-meta">' + meta.join(' · ') + '</div>'
       +     (chipsHtml ? '<div class="ss-chips">' + chipsHtml + '</div>' : '')
       +   '</div>'
       +   '<button class="ss-fav' + (fav ? ' on' : '') + '" '
       +          'onclick="event.stopPropagation();toggleFavStop(\'' + stopId + '\')" '
       +          'title="' + (fav ? t('favRemove') : t('favAdd')) + '">'
       +     ic('star')
       +   '</button>'
       + '</div>';
}

function _renderSection(id, title, html) {
  const el = document.getElementById(id);
  if (!el) return;
  if (!html) { el.style.display = 'none'; el.innerHTML = ''; return; }
  el.style.display = '';
  el.innerHTML = '<div class="stops-section-title">' + title + '</div>' + html;
}

function _searchStops(q, limit) {
  const items = [];
  for (const s of allStops.values()) {
    const n = _foldTr(s.stopName);
    if (!n.includes(q)) continue;
    let rank = 2;
    if (n.startsWith(q)) rank = 0;
    else if (new RegExp('(^|\\s)' + q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).test(n)) rank = 1;
    items.push({ s, rank });
    if (items.length > 200) break;
  }
  items.sort((a, b) => a.rank - b.rank || a.s.stopName.localeCompare(b.s.stopName, 'tr'));
  return items.slice(0, limit).map(x => x.s);
}

function renderStopsList() {
  // Detail-view mode: defer to detail renderer.
  if (stopDetailId) {
    document.getElementById('stops-list-view').style.display = 'none';
    document.getElementById('stops-detail-view').style.display = '';
    renderStopDetail();
    return;
  }
  document.getElementById('stops-list-view').style.display = '';
  document.getElementById('stops-detail-view').style.display = 'none';

  if (!allStops?.size) {
    _renderSection('stops-section-search', '', '<div class="ss-empty">'+t('searchLoading')+'</div>');
    _renderSection('stops-section-favs',   '', '');
    _renderSection('stops-section-recent', '', '');
    _renderSection('stops-section-nearby', '', '');
    return;
  }

  const input = document.getElementById('stop-search-input');
  const q = _foldTr((input?.value || '').trim());

  if (q.length > 0) {
    const results = _searchStops(q, 30);
    const html = results.length
      ? results.map(s => _stopItemHtml(s.stopId, s.stopName)).join('')
      : '<div class="ss-empty">'+t('noMatchStop')+'</div>';
    _renderSection('stops-section-search', t('resultsTitle'), html);
    _renderSection('stops-section-favs',   '', '');
    _renderSection('stops-section-recent', '', '');
    _renderSection('stops-section-nearby', '', '');
    return;
  }

  // Empty query — show favs, recents, nearby.
  _renderSection('stops-section-search', '', '');

  // Favorites — show a discoverability hint when empty so first-time users
  // realise the ★ button does something.
  const favItems = favStops.map(id => allStops.get(id)).filter(Boolean);
  _renderSection('stops-section-favs',
    t('favsTitle'),
    favItems.length
      ? favItems.map(s => _stopItemHtml(s.stopId, s.stopName)).join('')
      : '<div class="ss-empty">'+t('favHint')+'</div>');

  // Recent (drop any stale stopIds)
  const recItems = recentStops.map(r => allStops.get(r.stopId)).filter(Boolean);
  _renderSection('stops-section-recent',
    t('recentOpenedTitle'),
    recItems.length ? recItems.map(s => _stopItemHtml(s.stopId, s.stopName)).join('') : '');

  // Nearby
  if (lastUserPos) {
    const ranked = [...allStops.values()]
      .map(s => ({ s, d: haversine(lastUserPos.lat, lastUserPos.lng, s.lat, s.lng) }))
      .sort((a, b) => a.d - b.d)
      .slice(0, 8);
    _renderSection('stops-section-nearby',
      t('nearbyTitle'),
      ranked.map(({ s, d }) => _stopItemHtml(s.stopId, s.stopName, d)).join(''));
  } else if (nearbyDenied) {
    _renderSection('stops-section-nearby',
      t('nearbyTitle'),
      '<div class="ss-empty">'+t('nearbyDenied')
      + '<br><button class="ss-action" onclick="requestNearbyOnce(true)">'+t('retryBtn')+'</button></div>');
  } else {
    _renderSection('stops-section-nearby',
      t('nearbyTitle'),
      '<div class="ss-empty">'+t('nearbyLoading')+'</div>');
    requestNearbyOnce();
  }
}

function requestNearbyOnce(force) {
  if (!navigator.geolocation) { nearbyDenied = true; renderStopsList(); return; }
  if (lastUserPos && !force) return;
  if (force) nearbyDenied = false;
  navigator.geolocation.getCurrentPosition(
    pos => { lastUserPos = { lat: pos.coords.latitude, lng: pos.coords.longitude }; renderStopsList(); },
    ()  => { nearbyDenied = true; renderStopsList(); },
    { enableHighAccuracy: false, timeout: 10000, maximumAge: 120000 }
  );
}

function openStopDetail(stopId) {
  stopDetailId = stopId;
  pushRecentStop(stopId);
  _setStopDeepLinkInUrl(stopId);
  renderStopsList();
}

function closeStopDetail() {
  stopDetailId = null;
  _setStopDeepLinkInUrl(null);
  renderStopsList();
}

// A restored ?trip=… link stays in the address bar (so it can be re-copied)
// until the user changes the plan — a fresh search or a reset supersedes it.
function _clearTripDeepLinkFromUrl() {
  try {
    const u = new URL(window.location.href);
    if (!u.searchParams.has('trip')) return;
    for (const k of ['trip', 'o', 'd', 'm', 't', 'l1', 'l2']) u.searchParams.delete(k);
    const qs = u.searchParams.toString();
    history.replaceState(null, '', u.pathname + (qs ? '?' + qs : '') + u.hash);
  } catch {}
}

// Keep the URL's ?stop=… in sync with the currently viewed stop so the link
// stays shareable while you're inside a detail view, and clears the moment
// you back out or leave the tab.
function _setStopDeepLinkInUrl(stopId) {
  try {
    const u = new URL(window.location.href);
    if (stopId) u.searchParams.set('stop', stopId);
    else        u.searchParams.delete('stop');
    const qs = u.searchParams.toString();
    history.replaceState(null, '', u.pathname + (qs ? '?' + qs : '') + u.hash);
  } catch {}
}

function shareStop(stopId) {
  const stop = allStops.get(stopId); if (!stop) return;
  const url = window.location.origin + window.location.pathname + '?stop=' + encodeURIComponent(stopId);
  if (navigator.share) {
    navigator.share({ title: stop.stopName, text: t('shareText',{name:stop.stopName}), url }).catch(() => {});
  } else if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(url).then(
      () => setHint(t('linkCopied')),
      () => prompt(t('copyLinkPrompt'), url)
    );
  } else {
    prompt(t('copyLinkPrompt'), url);
  }
}

function renderStopDetail() {
  const wrap = document.getElementById('stops-detail-view');
  if (!wrap) return;
  const stop = allStops.get(stopDetailId);
  if (!stop) {
    wrap.innerHTML = '<button class="sd-back" onclick="closeStopDetail()">'+ic('chevron-left')+t('setBack')+'</button>'
                   + '<div class="ss-empty">'+t('stopNotFound')+'</div>';
    return;
  }
  const fav = favStops.includes(stop.stopId);

  // Routes serving this stop — dedup by routeCode + direction, keep route metadata.
  const routes = stopToRoutes.get(stop.stopId) || [];
  const seen = new Set();
  const uniq = [];
  for (const r of routes) {
    const key = r.routeCode + '|' + r.direction;
    if (seen.has(key)) continue;
    seen.add(key);
    uniq.push(r);
  }
  uniq.sort((a, b) => a.routeCode.localeCompare(b.routeCode, 'tr') || (a.direction || '').localeCompare(b.direction || ''));
  const routeCount = new Set(uniq.map(r => r.routeCode)).size;

  const routesHtml = uniq.length
    ? uniq.map((r, i) => {
        const hex = (r.routeColor || '4a7dc0').replace('#', '');
        const fg  = textOnHex(hex);
        const head = r.headSign || r.routeName || '';
        return '<div class="sd-route" id="sd-route-' + i + '" data-code="' + esc(r.routeCode) + '" data-dir="' + esc(r.direction || '') + '">'
             +   '<span class="sd-route-badge" style="background:#' + hex + ';color:' + fg + '">' + esc(r.routeCode) + '</span>'
             +   '<div class="sd-route-info">'
             +     '<div class="sd-route-name">' + esc(head) + '</div>'
             +     '<div class="sd-route-status">'+t('loadingShort')+'</div>'
             +   '</div>'
             +   (liveEnabled() ? '<button class="sd-route-live" onclick="trackRoute(\'' + esc(r.routeCode) + '\',\'' + esc(r.direction || '0') + '\')">' + t('liveBtn') + '</button>' : '')
             + '</div>';
      }).join('')
    : '<div class="ss-empty">'+t('noRoutesThisStop')+'</div>';

  const distHtml = lastUserPos
    ? '<span class="sd-meta-item">' + (() => {
        const d = haversine(lastUserPos.lat, lastUserPos.lng, stop.lat, stop.lng);
        return d < 1000 ? t('distAwayM',{d:Math.round(d)}) : t('distAwayKm',{d:(d/1000).toFixed(1)});
      })() + '</span>'
    : '';

  wrap.innerHTML =
    '<button class="sd-back" onclick="closeStopDetail()">'+ic('chevron-left')+t('setBack')+'</button>'
  + '<div class="sd-title-row">'
  +   '<div class="sd-title-text">'
  +     '<div class="sd-title">' + esc(stop.stopName) + '</div>'
  +     '<div class="sd-meta">'
  +       '<span class="sd-meta-item">#' + esc(stop.stopId) + '</span>'
  +       '<span class="sd-meta-item">' + t('routesCount',{n:routeCount}) + '</span>'
  +       distHtml
  +     '</div>'
  +   '</div>'
  +   '<button class="ss-share" onclick="shareStop(\'' + stop.stopId + '\')" title="'+t('shareStopTitle')+'">'+ic('share')+'</button>'
  +   '<button class="ss-fav' + (fav ? ' on' : '') + '" '
  +          'onclick="toggleFavStop(\'' + stop.stopId + '\')" '
  +          'title="' + (fav ? t('favRemove') : t('favAdd')) + '">'
  +     ic('star')
  +   '</button>'
  + '</div>'
  + '<button class="sd-cta" onclick="showStopOnPlanner(\'' + stop.stopId + '\')">'+ic('map')+t('showOnMapCta')+'</button>'
  + '<div class="sd-routes-title">'+t('routesHere')+'</div>'
  + routesHtml;

  // Each row's next scheduled bus at this stop.
  if (uniq.length) loadStopDetailBuses(stop.stopId, uniq);
}

// The next scheduled bus of one route direction AT a stop: its terminal
// departure plus the time to get there (recorded segment times, else the
// timetable offsets). undefined = no schedule loaded, null = none left today.
function nextBusAtStop(code, dir, stopId) {
  if (!getSchedule()) return undefined;
  const pe = getPathCache().find(pe => pe.path.displayRouteCode === code && String(pe.path.direction) === String(dir));
  const entry = pe && findSchedEntry(getActiveRoutes(), code);
  if (!entry) return null;
  const st = pe.path.busStopList || [], i = st.findIndex(s => s.stopId === stopId);
  if (i < 0) return null;
  const now = _schedNow();
  let best = null;
  for (const trip of schedTripsForPath(entry, pe.path, getPathCache())) {
    if (trip.start > i || trip.end <= i) continue;   // must call here and ride on
    const at = trip.mins + _travelFromTerminal(st[i], trip.mins);
    if (at >= now && (best == null || at < best)) best = at;
  }
  if (best == null) return null;
  const c = Math.round(best) % 1440;
  return { mins: Math.round(best - now), time: String(Math.floor(c / 60)).padStart(2, '0') + ':' + String(c % 60).padStart(2, '0') };
}
const nextBusText = nx => nx === undefined ? t('noActiveBus') : nx === null ? t('noRunsToday')
  : nx.mins <= 0 ? t('busAtStopNow', { time: nx.time }) : t('busAtStopIn', { n: nx.mins, time: nx.time });

// ── Live buses for UI rows ──
const pathOf = (code, dir) => getPathCache().find(pe => pe.path.displayRouteCode === code && String(pe.path.direction) === String(dir))?.path || null;
// Live buses of these paths, aligned with them: [buses[] | null]. null = live
// unknown (off, offline, failed): callers show the timetable.
async function liveFor(paths, opts) {
  if (!liveEnabled() || !paths.length) return paths.map(() => null);
  const lines = await fetchLiveLines(paths.map(p => p?.slug), opts);
  return paths.map(p => p ? liveBusesOnPath(p, lines.get(p.slug) ?? null) : null);
}
// One route direction at a stop: a live bus there or on its way, else the
// next scheduled bus. { text, klass, mins (sort key), plate }.
function stopRowStatus(code, dir, stopId, buses) {
  const p = pathOf(code, dir), st = p?.busStopList || [], i = st.findIndex(s => s.stopId === stopId);
  if (buses && i >= 0) {
    const here = buses.filter(b => b.onRoute && b.stopIdx === i && b.atStop);
    if (here.length) return { text: t('statusArrived', { n: here.length }), klass: 'live-at', mins: 0, plate: here[0].busLabel };
    const a = liveApproaching(st, buses, i)[0];
    if (a) {
      const m = Math.max(1, Math.round(a.minsAway));
      return { text: t('statusApproaching', { n: a.stopsAway, m }), klass: a.stopsAway <= 2 ? 'live-near' : a.stopsAway <= 5 ? 'live-mid' : 'live-far', mins: m, plate: a.busLabel, live: true };
    }
  }
  const nx = nextBusAtStop(code, dir, stopId);
  return { text: nextBusText(nx), klass: nx?.mins <= 5 ? 'live-near' : '', mins: nx ? nx.mins : 99999 };
}

// Stop detail: each route direction's next bus here, soonest first — live
// where a bus is on its way, else the timetable. Refreshes while open.
let _stopDetailTimer = null, _stopDetailGen = 0;
let _stopDetailRefresh = null;
function loadStopDetailBuses(stopId, uniqRoutes) {
  clearTimeout(_stopDetailTimer);
  const gen = ++_stopDetailGen;
  const paint = lists => {
    const meta = [];
    uniqRoutes.forEach((r, i) => {
      const row = document.getElementById('sd-route-' + i);
      const statusEl = row?.querySelector('.sd-route-status');
      if (!statusEl) return;
      const st = stopRowStatus(r.routeCode, r.direction, stopId, lists?.[i]);
      statusEl.textContent = st.text;
      statusEl.className = 'sd-route-status' + (st.klass ? ' ' + st.klass : '');
      meta.push({ row, sortKey: st.mins, originalIndex: i });
    });
    meta.sort((a, b) => a.sortKey - b.sortKey || a.originalIndex - b.originalIndex);
    const parent = meta[0]?.row?.parentNode;
    if (parent) for (const { row } of meta) parent.appendChild(row);
  };
  paint(null);
  if (!liveEnabled()) return;
  liveFor(uniqRoutes.map(r => pathOf(r.routeCode, r.direction))).then(lists => {
    if (gen !== _stopDetailGen || stopDetailId !== stopId) return;
    paint(lists);
    // While the app is in the background the refresh waits (and runs as soon
    // as it is back: see the visibilitychange handler) rather than stopping.
    const tick = () => {
      if (gen !== _stopDetailGen || stopDetailId !== stopId) return;
      if (document.hidden || !document.getElementById('scr-stops')?.classList.contains('active')) _stopDetailTimer = setTimeout(tick, LIVE_REFRESH_MS);
      else loadStopDetailBuses(stopId, uniqRoutes);
    };
    _stopDetailTimer = setTimeout(tick, LIVE_REFRESH_MS);
    _stopDetailRefresh = () => { if (gen === _stopDetailGen) { clearTimeout(_stopDetailTimer); tick(); } };
  });
}

function showStopOnPlanner(stopId) {
  pushRecentStop(stopId);
  showScreen('planner');
  showSingleStopOnMap(stopId);
}

// Close bookmarks dropdown when clicking outside
document.addEventListener('click', e => {
  const dd = document.getElementById('bm-dropdown');
  if (!dd?.classList.contains('open')) return;
  if (!dd.contains(e.target) && !document.getElementById('bm-toggle-btn')?.contains(e.target)) {
    dd.classList.remove('open');
    document.getElementById('bm-toggle-btn')?.classList.remove('open');
  }
});

function saveLocationBookmark(which) {
  // If called from "+ Ekle" (which=null), auto-pick whichever point is set
  if (!which) {
    if (originClick) which = 'origin';
    else if (destClick) which = 'dest';
    else { setHint(t('pickLocFirst')); return; }
  }
  let lat, lng, defaultName;
  if (which === 'origin' && originClick) {
    ({ lat, lng } = originClick);
    defaultName = document.getElementById('originName').textContent || t('locWord');
  } else if (which === 'dest' && destClick) {
    ({ lat, lng } = destClick);
    defaultName = document.getElementById('destName').textContent || t('bmDest');
  } else {
    setHint(t('pickLocFirst'));
    return;
  }
  const name = window.prompt(t('locNamePrompt'), defaultName);
  if (!name) return;
  bookmarks.push({ name: name.trim(), lat, lng });
  saveBookmarks();
  renderBookmarksBar();
  // Flash the save button to confirm
  const btn = document.querySelector('#' + (which === 'origin' ? 'originRow' : 'destRow') + ' .bm-save-btn');
  if (btn) { btn.style.color = 'var(--warn)'; btn.title = t('savedBtn'); setTimeout(() => { btn.style.color = ''; btn.title = t('saveBtnTitle'); }, 1500); }
}

function deleteBookmark(idx) {
  bookmarks.splice(idx, 1);
  saveBookmarks();
  renderBookmarksBar();
}

function useBookmark(idx, which) {
  const bm = bookmarks[idx];
  if (!bm || !allStops.size) return;
  applyPoint(bm.lat, bm.lng, which);
}

const mkStopIcon = (color, size) => L.divIcon({
  className: '', iconSize: [size, size], iconAnchor: [size/2, size/2],
  html: '<div class="stop-mk" style="width:'+size+'px;height:'+size+'px;background:'+color+'"></div>'
});
const mkPinIcon = (color) => L.divIcon({
  className: '', iconSize: [28,38], iconAnchor: [14,38], popupAnchor: [0,-38],
  html: '<svg viewBox="0 0 28 38" width="28" height="38"><path d="M14 0C6.27 0 0 6.27 0 14c0 10.5 14 24 14 24S28 24.5 28 14C28 6.27 21.73 0 14 0z" fill="'+color+'"/><circle cx="14" cy="14" r="6" fill="#fff" opacity=".9"/></svg>'
});
const mkBusIcon = (hex, brg, label) => {
  // 30px bus circle anchored at the bus position; a heading arrow orbits it,
  // and an optional plate/label hangs below (outside the anchor box).
  const arrow = brg == null ? '' :
    '<div class="bus-mk-arrow" style="transform:rotate('+Number(brg).toFixed(0)+'deg)"></div>';
  const lbl = label ? '<div class="bus-mk-label">'+esc(label)+'</div>' : '';
  return L.divIcon({
    className: '',
    iconSize: [30,44], iconAnchor: [15,29], popupAnchor: [0,-30],
    html:
      '<div class="bus-mk" style="--mk:#'+hex+';--mk-fg:'+textOnHex(hex)+'">'+arrow+
        '<div class="bus-mk-body">'+ic('bus')+'</div>'+
        lbl+
      '</div>'
  });
};

// ── Driving route (Valhalla auto) — for the taxi estimate ────────────────────
// Uses the SHORTEST-DISTANCE auto route, not the default time-optimal one. A
// taxi meter bills distance driven, and cabs take the short route — whereas the
// time-optimal route can detour onto a longer ring road/highway (İskele→home was
// 13.4 km time-optimal vs 7.0 km shortest). Shortest matches the real fare.
async function fetchDrivingRoute(a, b) {
  if (!a || !b) return null;
  const d = await _valhallaPost('/route', {
    locations: [{ lat: a.lat, lon: a.lng }, { lat: b.lat, lon: b.lng }],
    costing: 'auto', costing_options: { auto: { shortest: true } }, units: 'kilometers',
  });
  const trip = d && d.trip;
  if (!trip || trip.status !== 0 || !trip.legs?.length) return null;
  let coords = [];
  for (const leg of trip.legs) if (leg.shape) coords = coords.concat(_decodePolyline6(leg.shape));
  return { distance: trip.summary.length * 1000, duration: trip.summary.time, coords };
}

// ── Walking-route directions (Valhalla pedestrian routing) ─────────────────
// Fetches a real PEDESTRIAN walking route from the free FOSSGIS Valhalla
// instance. We deliberately do NOT use the OSRM public demo: its /foot/
// endpoint actually serves the driving profile, so it can't cross roads or use
// footpaths — it inflated short pedestrian moves (a 31 m road crossing, an
// 800 m campus cut-through) into hundreds of meters / kilometers, which wrongly
// dropped reachable stops and viable transfers. Valhalla's pedestrian costing
// gives honest walking distances (crosses roads, uses footpaths). Returns null
// on any failure so callers fall back to a straight line + haversine.
const _walkRouteCache = new Map();



// ── Persistent walk caches (localStorage) ───────────────────────────────────
// Both Valhalla walk results are coordinate-keyed and effectively immutable, so
// we memoise them across reloads — cutting matrix size and request volume (and
// thus rate-limit pressure) for repeat planning. Keys round to 5 decimals (~1 m);
// a stop that moves in updated data just yields a new key, so no stale hazard.
const WALK_CACHE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const WALK_ROUTE_CACHE_MAX = 400;        // max persisted walk-route polylines
const WALK_DIST_CACHE_MAX = 4000;        // max persisted point→stop distances
const _r5 = n => n.toFixed(5);
function _evictOldest(store, max) {       // drop oldest-by-ts keys to stay ≤ max
  const keys = Object.keys(store);
  if (keys.length <= max) return;
  keys.sort((a, b) => (store[a].ts || 0) - (store[b].ts || 0));
  for (let i = 0; i < keys.length - max; i++) delete store[keys[i]];
}

// Walk-route polylines: hydrate _walkRouteCache with resolved values (callers
// await either a Promise or a plain object alike), and write through on success.
function _hydrateWalkRoutes() {
  try {
    const store = JSON.parse(localStorage.getItem('bm_walkroute_v1') || '{}');
    const now = Date.now();
    for (const k in store) {
      const e = store[k];
      if (e && now - e.ts < WALK_CACHE_MAX_AGE_MS)
        _walkRouteCache.set(k, { coords: e.coords, distance: e.distance, duration: e.duration });
    }
  } catch {}
}
function _persistWalkRoute(k, res) {
  try {
    const store = JSON.parse(localStorage.getItem('bm_walkroute_v1') || '{}');
    store[k] = { coords: res.coords, distance: res.distance, duration: res.duration, ts: Date.now() };
    _evictOldest(store, WALK_ROUTE_CACHE_MAX);
    localStorage.setItem('bm_walkroute_v1', JSON.stringify(store));
  } catch {}
}

// Walk-distance pairs: in-memory Map mirrored to localStorage (debounced). The
// key encodes the matrix's source→target orientation, so a hit equals exactly
// what the matrix would have returned.
const _walkDistCache = new Map();        // key → { m, ts }
const _walkDistKey = (a, b) => _r5(a.lat) + ',' + _r5(a.lng) + '>' + _r5(b.lat) + ',' + _r5(b.lng);
let _walkDistDirty = false, _walkDistFlushTimer = null;
function _hydrateWalkDists() {
  try {
    const store = JSON.parse(localStorage.getItem('bm_walkdist_v1') || '{}');
    const now = Date.now();
    for (const k in store) {
      const e = store[k];
      if (e && now - e.ts < WALK_CACHE_MAX_AGE_MS) _walkDistCache.set(k, e);
    }
  } catch {}
}
function _walkDistGet([a, b]) {
  const e = _walkDistCache.get(_walkDistKey(a, b));
  return (e && Date.now() - e.ts < WALK_CACHE_MAX_AGE_MS) ? e.m : null;
}
function _walkDistSet([a, b], m) {
  _walkDistCache.set(_walkDistKey(a, b), { m, ts: Date.now() });
  _walkDistDirty = true;
  if (_walkDistFlushTimer) return;       // coalesce a planner batch into one write
  _walkDistFlushTimer = setTimeout(() => {
    _walkDistFlushTimer = null;
    if (!_walkDistDirty) return;
    _walkDistDirty = false;
    try {
      let entries = [..._walkDistCache.entries()];
      if (entries.length > WALK_DIST_CACHE_MAX) {   // keep newest, drop the rest
        entries.sort((x, y) => y[1].ts - x[1].ts);
        entries = entries.slice(0, WALK_DIST_CACHE_MAX);
        _walkDistCache.clear();
        for (const [k, v] of entries) _walkDistCache.set(k, v);
      }
      const store = {};
      for (const [k, v] of entries) store[k] = v;
      localStorage.setItem('bm_walkdist_v1', JSON.stringify(store));
    } catch {}
  }, 1500);
}
_hydrateWalkRoutes();
_hydrateWalkDists();

// Decode a Valhalla-encoded polyline (Google polyline algorithm, precision 6).
function _decodePolyline6(str) {
  let i = 0, lat = 0, lng = 0; const coords = [];
  while (i < str.length) {
    let result = 0, shift = 0, b;
    do { b = str.charCodeAt(i++) - 63; result |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
    lat += (result & 1) ? ~(result >> 1) : (result >> 1);
    result = 0; shift = 0;
    do { b = str.charCodeAt(i++) - 63; result |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
    lng += (result & 1) ? ~(result >> 1) : (result >> 1);
    coords.push([lat / 1e6, lng / 1e6]);
  }
  return coords;
}
async function fetchWalkingRoute(a, b) {
  if (!a || !b) return null;
  const k = a.lat.toFixed(5)+','+a.lng.toFixed(5)+'>'+b.lat.toFixed(5)+','+b.lng.toFixed(5);
  if (_walkRouteCache.has(k)) return _walkRouteCache.get(k);
  const p = (async () => {
    const d = await _valhallaPost('/route', {
      locations: [{ lat: a.lat, lon: a.lng }, { lat: b.lat, lon: b.lng }],
      costing: 'pedestrian', units: 'kilometers',
    });
    const trip = d && d.trip;
    if (!trip || trip.status !== 0 || !trip.legs?.length) return null;
    let coords = [];
    for (const leg of trip.legs) if (leg.shape) coords = coords.concat(_decodePolyline6(leg.shape));
    const res = {
      coords,
      distance: trip.summary.length * 1000,  // km → meters, real pedestrian distance
      duration: trip.summary.time,            // seconds (realistic walking time)
    };
    _persistWalkRoute(k, res);                // write-through to localStorage
    return res;
  })();
  _walkRouteCache.set(k, p);
  p.catch(() => null).then(res => { if (!res) _walkRouteCache.delete(k); });   // a failure is asked again
  return p;
}

// Midpoint of a polyline path, weighted by segment length so labels sit on
// the middle of the road rather than at the array's median index.
function _polylineMidpoint(coords) {
  if (!coords?.length) return null;
  if (coords.length === 1) return coords[0];
  let total = 0;
  const seg = [];
  for (let i = 1; i < coords.length; i++) {
    const d = haversine(coords[i-1][0], coords[i-1][1], coords[i][0], coords[i][1]);
    seg.push(d); total += d;
  }
  let acc = 0;
  for (let i = 0; i < seg.length; i++) {
    if (acc + seg[i] >= total / 2) {
      const t = seg[i] ? (total/2 - acc) / seg[i] : 0;
      return [
        coords[i][0] + (coords[i+1][0] - coords[i][0]) * t,
        coords[i][1] + (coords[i+1][1] - coords[i][1]) * t,
      ];
    }
    acc += seg[i];
  }
  return coords[coords.length - 1];
}

function _walkLabelMarker(latlng, durationSec, distanceM) {
  const mins = Math.max(1, Math.round(durationSec / 60));
  const text = mins + ' dk · ' + fmtDist(Math.round(distanceM));
  return L.marker(latlng, {
    icon: L.divIcon({
      className: '',
      html: '<span class="walk-label">' + esc(text) + '</span>',
      iconSize: null,
    }),
    interactive: false,
    keyboard: false,
    zIndexOffset: 800,
  });
}


function nearestStop(lat,lng){let b=null,bd=Infinity;for(const s of allStops.values()){const d=haversine(lat,lng,s.lat,s.lng);if(d<bd){bd=d;b=s;}}return{stop:b,meters:Math.round(bd)};}
function fmtDist(m){return m<1000?m+'m':(m/1000).toFixed(1)+'km';}
function textOnHex(h){const r=parseInt(h.slice(0,2),16),g=parseInt(h.slice(2,4),16),b=parseInt(h.slice(4,6),16);return(r*299+g*587+b*114)/1000>145?'#000':'#fff';}
function setHint(msg,warn){const el=document.getElementById('hint');el.textContent=msg;el.className=warn?'warn':'';el.style.display=msg?'':'none';}

function getNextDeparture(code) {
  if (!getSchedule()) return undefined;
  const dayData = getActiveRoutes();
  const entry  = findSchedEntry(dayData, code);
  if (!entry) return null;
  const toM  = t => { const [h, mn] = t.split(':').map(Number); return (h < 4 ? h*60+1440 : h*60) + mn; };
  const all  = [...schedDepartures(entry.dir0), ...schedDepartures(entry.dir1)].sort((a, b) => toM(a) - toM(b));
  if (!all.length) return null;
  const now  = _schedNow();   // service-day frame, matches toM
  const next = all.find(t => toM(t) >= now);
  return next || (all[0] ? all[0] + t('tomorrowParen') : null);
}

async function initPlanner() {
  document.getElementById('loadBar').style.width = '5%';
  const sharedRenderer = L.canvas({ padding: 0.5, tolerance: 10 });
  window._map = L.map('map',{
    zoomControl:true, renderer:sharedRenderer, tap:false,
    maxBounds: L.latLngBounds(MAP_BOUNDS), maxBoundsViscosity: 1.0,
    minZoom: MAP_MIN_ZOOM, maxZoom: MAP_MAX_ZOOM,
  }).setView([40.152,26.41],13);
  // Leaflet only re-measures on window resize; the panel above the map grows and
  // shrinks on its own (focus mode, results), so watch the map box itself.
  if (window.ResizeObserver) new ResizeObserver(() => window._map.invalidateSize()).observe(document.getElementById('map'));
  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png',{
    attribution:'© OpenStreetMap · Yerler: © Overture Maps', minZoom: MAP_MIN_ZOOM,
    maxZoom: MAP_MAX_ZOOM, maxNativeZoom: MAP_NATIVE_MAX_ZOOM,
  }).addTo(window._map);
  window._map.on('click',e=>{
    if(!allStops.size)return;
    if(guidedLocksPicks())return;   // during a guided trip (and just after End) taps must NOT re-pick origin/dest
    if(mode==='stops')showNearbyStops(e.latlng.lat,e.latlng.lng);
    else applyPoint(e.latlng.lat,e.latlng.lng,mode);
  });
  // Stop the GPS FAB's clicks from bubbling to the map container, which would
  // otherwise also trigger the map's click handler and drop a pin under the
  // button when GPS fails (or before GPS resolves).
  {
    const el = document.getElementById('gps-fab');
    if (el) { L.DomEvent.disableClickPropagation(el); L.DomEvent.disableScrollPropagation(el); }
    // The guided banner + recenter FAB live INSIDE #map, so their clicks would
    // otherwise bubble to the map's click handler. Critical for the End button:
    // endGuidedTrip() flips guided.active=false, then the same click would reach
    // the map handler (guard now lifted) and re-pick the destination under the
    // button. Stop propagation so banner/FAB taps never touch the map.
    for (const id of ['guided-banner', 'guided-recenter']) {
      const g = document.getElementById(id);
      if (g) { L.DomEvent.disableClickPropagation(g); L.DomEvent.disableScrollPropagation(g); }
    }
    // Same for the place-search box and its result card: both sit INSIDE the
    // map, so without this every keystroke-click and every button tap would
    // also register as a map click and drop a pin behind them.
    for (const id of ['map-search', 'ms-card']) {
      const g = document.getElementById(id);
      if (g) { L.DomEvent.disableClickPropagation(g); L.DomEvent.disableScrollPropagation(g); }
    }
  }
  // Live "blue dot" is always on — start watching the user's position as soon
  // as the map exists. No toggle; it quietly tracks them as they walk to a stop.
  startLiveLocation();

  await loadPlannerStops();
}

let stopsLoadFailed = false;   // retried by retryFailedLoads
async function loadPlannerStops() {
  stopsLoadFailed = false;
  // ── Load stops.json (pre-built by GitHub Actions) ────────────────────────────
  try {
    const r = await fetch('./data/stops.json');
    if (!r.ok) throw new Error('stops.json not found');
    const d  = await r.json();
    allRoutes    = d.routes;
    setPathCache(d.paths);
    allStops     = new Map(d.stops);
    stopToRoutes = new Map(d.stopToRoutes);
    // Rebuild kentkartRouteMap from the routes list (for schedule tab colors)
    kentkartRouteMap = new Map();
    for (const route of allRoutes) {
      const code    = route.displayRouteCode.toUpperCase();
      const stripped = code.replace(/^Ç(?=\d)/, '');
      kentkartRouteMap.set(code, route);
      if (stripped !== code) kentkartRouteMap.set(stripped, route);
    }
  } catch (e) {
    setHint(t('stopDataFailed',{err:e.message}), true);
    stopsLoadFailed = true;
    return;
  }
  // Recorded segment times sharpen ETAs on the routes they were validated on.
  // Optional: without them the timetable offsets decide.
  fetch('./data/segment-times.json').then(r => r.ok ? r.json() : null)
    .then(model => { if (model) setSegmentModel(model); }).catch(() => {});

  // ── Add markers and enable UI ────────────────────────────────────────────────
  // Canvas renderer: stops share the map's sharedRenderer so there's only ONE
  // canvas in the overlayPane — otherwise a second canvas (auto-created by the
  // first un-rendered polyline) would stack on top and steal all pointer events.
  networkStopLayer = L.layerGroup();
  const _stopCircles = [];
  const _stopRadius = z => Math.max(5, z - 9); // grows with zoom: z13=5, z14=6, z16=8...
  for(const s of allStops.values()) {
    const c = L.circleMarker([s.lat,s.lng],{radius:_stopRadius(13),color:'#4a7dc0',fillColor:'#4a7dc0',fillOpacity:.8,weight:1,bubblingMouseEvents:false})
      .bindTooltip(esc(s.stopName),{direction:'top',offset:[0,-4]})
      // A stop tap shows that stop (name, approaching buses) in every mode; its
      // panel's "Buraya git" / "Buradan" pick it. Empty-map taps still pick points.
      .on('click', () => {
        if (guided && guided.active) return;   // ignore stop taps during a guided trip
        showSingleStopOnMap(s.stopId);
      });
    c.addTo(networkStopLayer);
    _stopCircles.push(c);
  }
  window._updateStopVis = () => {
    // Never show the whole-network stop layer during a guided trip — its per-step
    // camera zoom would otherwise splatter all ~350 city stops onto the map.
    if (guided && guided.active) { networkStopLayer.remove(); return; }
    if(!networkStopLayer._active) return;
    const z = window._map.getZoom();
    if(z >= 13) {
      networkStopLayer.addTo(window._map);
      const r = _stopRadius(z);
      _stopCircles.forEach(c => c.setRadius(r));
    } else {
      networkStopLayer.remove();
    }
  };
  networkStopLayer._active = true;
  window._map.on('zoomend', window._updateStopVis);
  window._updateStopVis();

  document.getElementById('loadBar').style.width='100%';
  document.getElementById('loadStatus').textContent = t('stopsLoaded',{n:allStops.size});
  ['btnOrigin','btnDest','btnPlanTime'].forEach(id=>document.getElementById(id).disabled=false);
  // The planner can be opened straight into the live tracker or a stop view
  // (timetable / stops tab); this setup finishes after those have drawn, so it
  // must not reset them to the "pick a start point" step.
  if (mode !== 'stops') setMode(mode);
  renderBookmarksBar();
  if (document.getElementById('scr-stops')?.classList.contains('active')) renderStopsList();
  if (navigator.geolocation) {
    navigator.geolocation.getCurrentPosition(pos => {
      // Auto-fill only an EMPTY origin. The callback resolves async, after
      // applyDeepLink below — without this guard it would stomp a restored
      // shared-trip origin and re-plan over the pinned trip. Filling it moves
      // on to the destination step, so not while a tracker or stop view is open.
      if (!originClick && !trackedPaths.length && mode !== 'stops') applyPoint(pos.coords.latitude, pos.coords.longitude, 'origin');
    }, () => {}, { enableHighAccuracy: false, timeout: 10000, maximumAge: 120000 });
  }
  applyDeepLink();
}





function resetPlanner() {
  // Before the stops-mode branch below returns: X means "clear what's on the
  // map", and the purple search pin is on the map in every mode.
  _msReset();
  // If user is in stops-browser mode, X just exits stops without clearing the plan
  if (mode === 'stops') {
    document.getElementById('stopPanel').innerHTML = '';
    setMode(originStop && !destStop ? 'dest' : 'origin');
    return;
  }
  clearSingleStopMarker();
  _clearTripDeepLinkFromUrl();
  // Clear markers
  if (originMarker) { window._map.removeLayer(originMarker); originMarker = null; }
  if (destMarker)   { window._map.removeLayer(destMarker);   destMarker   = null; }
  if (originPin)    { window._map.removeLayer(originPin);    originPin    = null; }
  if (destPin)      { window._map.removeLayer(destPin);      destPin      = null; }
  // Clear state
  originClick = destClick = originStop = destStop = null;
  selectedMatch = null; currentMatches = []; tripMatch = null; currentTaxi = null;
  if (refreshTimer) { clearInterval(refreshTimer); refreshTimer = null; }
  closeTrackPanel(false);
  // Clear map
  clearDrawn(); clearBuses(); showNetworkStops();
  // Reset UI
  document.getElementById('results').innerHTML = '';
  document.getElementById('results').style.display = '';
  document.getElementById('stopPanel').style.display = 'none';
  hidePanelHandle();
  document.getElementById('btnReset').disabled = true;
  document.getElementById('swap-row').style.display = 'none';
  for (const id of ['originName', 'originDist', 'destName', 'destDist']) document.getElementById(id).textContent = '';
  setMode('origin');
  setHint(t('hintClickStart'));
}

function setPlanOffset(mins) {
  planRel = mins; planAt = null;
  planMode = 'depart'; arriveByMins = null; _syncPlanModeButtons(); // presets are departure-only
  // [data-offset] is what MAKES a button a preset — container-based selection
  // would sweep the Kalkış/Varış mode buttons the moment markup gets rearranged.
  document.querySelectorAll('.plan-time-btn[data-offset]').forEach(b =>
    b.classList.toggle('active', parseInt(b.dataset.offset) === mins)
  );
  document.getElementById('btn-custom-time').classList.remove('active');
  // Hide custom time picker when a preset is chosen
  document.getElementById('custom-time-row').style.display = 'none';
  // Update clock button label
  setClockLabel(mins === 30 ? t('tPlus30') : mins === 60 ? t('tPlus1h') : mins > 0 ? '+' + mins + ' ' + t('min') : null);
  const label = mins === 0 ? '' : (mins < 60 ? mins + ' dk sonra' : (mins/60) + ' sa sonra');
  setHint(label ? t('planningFor',{label}) : (originStop && destStop ? t('hintRouteRefresh') : t('hintClickStart')));
  if (originStop && destStop) findRoutes();
}

// ── Panel expand / collapse (mobile) ─────────────────────────────────────────
let panelExpanded = false;

function expandPanel(count) {
  panelExpanded = true;
  document.querySelector('.p-top').classList.add('panel-full');
  document.getElementById('map').classList.add('panel-full');
  const handle = document.getElementById('panel-handle');
  handle.classList.add('visible');
  document.getElementById('ph-label').textContent = count ? t('phCount', { n: count }) : '';
  document.getElementById('ph-btn').textContent = t('phMap');
}

function collapsePanel() {
  panelExpanded = false;
  document.querySelector('.p-top').classList.remove('panel-full');
  document.getElementById('map').classList.remove('panel-full');
  document.getElementById('ph-btn').textContent = t('phLines');
  if (window._map) setTimeout(() => window._map.invalidateSize(), 260);
}

function hidePanelHandle() {
  collapsePanel();
  document.getElementById('panel-handle').classList.remove('visible');
}

function togglePanelExpand() {
  if (panelExpanded) collapsePanel();
  else expandPanel();
}

// ── Onboarding ───────────────────────────────────────────────────────────────
function showOnboarding() {
  if (localStorage.getItem('onboarded_v2')) return;
  document.getElementById('onboarding').style.display = 'flex';
}

function dismissOnboarding(goTo) {
  localStorage.setItem('onboarded_v2', '1');
  document.getElementById('onboarding').style.display = 'none';
  showScreen(goTo);
}

// ── Planner guide card ────────────────────────────────────────────────────────
function showPlannerGuide(step) {
  const results = document.getElementById('results');
  const ripple  = document.getElementById('map-ripple');
  if (!results) return;
  // The live tracker owns the results area until it is closed.
  if (step && results.querySelector('.track-wrap')) return;

  if (step === 'origin') {
    results.innerHTML =
      '<div id="planner-guide">' +
        '<div class="guide-art">'+ic('pin')+'</div>' +
        '<div class="guide-headline">'+t('guideStartHeadline')+'</div>' +
        '<button class="guide-gps" onclick="useGPS()">'+ic('locate')+t('guideGps')+'</button>' +
        '<span class="guide-or">'+t('guideOr')+'</span>' +
      '</div>';
    if (ripple) ripple.classList.add('active');
  } else if (step === 'dest') {
    results.innerHTML =
      '<div id="planner-guide">' +
        '<div class="guide-art dest">'+ic('flag')+'</div>' +
        '<div class="guide-headline">'+t('guideDestHeadline')+'</div>' +
        '<div class="guide-sub">'+t('guideDestSub')+'</div>' +
      '</div>';
    if (ripple) ripple.classList.add('active');
  } else {
    if (ripple) ripple.classList.remove('active');
  }
}

function hidePlannerGuide() {
  showPlannerGuide(null);
}

function togglePlanTime() {
  const row = document.getElementById('plan-time-row');
  const open = row.style.display === 'none';
  row.style.display = open ? '' : 'none';
  if (!open) document.getElementById('custom-time-row').style.display = 'none';
  document.getElementById('btnPlanTime').classList.toggle('active', open);
}

function _syncPlanModeButtons() {
  document.getElementById('btn-mode-depart')?.classList.toggle('active', planMode === 'depart');
  document.getElementById('btn-mode-arrive')?.classList.toggle('active', planMode === 'arrive');
}

// Kalkış/Varış toggle inside the custom-time row: the SAME typed time is read
// as a departure (forward planning) or an arrival deadline (backward planning).
function setPlanMode(m) {
  planMode = m;
  if (m === 'depart') arriveByMins = null;
  _syncPlanModeButtons();
  const val = document.getElementById('custom-time-input').value;
  if (val) applyCustomTime();                 // re-interpret the typed time in the new mode
  else if (m === 'depart' && originStop && destStop) findRoutes();
}

function openCustomTime() {
  const cr = document.getElementById('custom-time-row');
  cr.style.display = '';
  _syncPlanModeButtons();
  const inp = document.getElementById('custom-time-input');
  // Pre-fill with current time
  if (!inp.value) {
    const now = new Date();
    inp.value = now.getHours().toString().padStart(2,'0') + ':' + now.getMinutes().toString().padStart(2,'0');
  }
  inp.focus();
  inp.showPicker?.();
}

function applyCustomTime() {
  const val = document.getElementById('custom-time-input').value;
  if (!val) return;
  const [h, m] = val.split(':').map(Number);
  // Mark Özel button active, deactivate presets
  document.querySelectorAll('.plan-time-btn[data-offset]').forEach(b => b.classList.remove('active'));
  document.getElementById('btn-custom-time').classList.add('active');
  if (planMode === 'arrive') {
    // The typed time is an ARRIVAL deadline within the current service day;
    // planning still starts from "now" (no departure offset).
    arriveByMins = _schedFrame(h * 60 + m);
    planRel = 0; planAt = null;
    setClockLabel(t('tArrive') + ' ' + val);
    const past = arriveByMins <= _schedNow();  // deadline already behind us (same service day)
    setHint(past ? t('arriveTimePast') : t('arriveByLabel', { time: val }), past);
    if (originStop && destStop) findRoutes();
    return;
  }
  arriveByMins = null;
  setPlanClock(h * 60 + m);
  // Update clock button label
  const ahead = planOffset() > 0;
  setClockLabel(ahead ? val : null);
  const hint = ahead ? t('planningFor',{label:val}) : '';
  setHint(hint || (originStop && destStop ? t('hintRouteRefresh') : t('hintClickStart')));
  if (originStop && destStop) findRoutes();
}

// The chosen departure time has come: the plan is for now again.
function expirePlanClock() {
  if (planAt == null || planOffset() > 0) return;
  planRel = 0; planAt = null;
  setClockLabel(null);
  document.querySelectorAll('.plan-time-btn[data-offset]').forEach(b => b.classList.toggle('active', b.dataset.offset === '0'));
  document.getElementById('btn-custom-time').classList.remove('active');
}
setInterval(expirePlanClock, 60000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) expirePlanClock(); });

function setMode(m){
  mode=m;
  ['Origin','Dest'].forEach(n=>document.getElementById('btn'+n).classList.toggle('active',m===n.toLowerCase()));
  const isStop=m==='stops';
  if(!isStop)leaveStopView();
  document.getElementById('results').style.display=isStop?'none':'';
  document.getElementById('stopPanel').style.display=isStop?'':'none';
  // Viewing a stop (like tracking a bus) hides the trip fields and toolbar;
  // the stop panel has its own back button.
  const top = document.querySelector('.p-top');
  if (top && top.classList.contains('focus') !== (isStop || !!document.querySelector('#results .track-wrap'))) {
    top.classList.toggle('focus');
    if (window._map) setTimeout(() => window._map.invalidateSize(), 50);
  }
  // X (reset) enabled whenever there's something to clear or exit: a plan in progress, the stops browser or the live tracker
  const rb = document.getElementById('btnReset');
  const hasPlan = !!(originStop || destStop);
  rb.disabled = !(hasPlan || isStop || !!trackTimer);
  renderRecentDests();
  // GPS FAB: only show when picking origin
  document.getElementById('gps-fab')?.classList.toggle('visible', m==='origin');
  // Phones: the toolbar's location chip, while the start point is still open.
  document.getElementById('btnGpsChip')?.classList.toggle('on', m==='origin' && !originClick);
  if(m==='origin'){
    setHint('');
    if(!currentMatches.length && !tripMatch) showPlannerGuide('origin');
  } else if(m==='dest'){
    setHint('');
    if(!currentMatches.length && !tripMatch) showPlannerGuide('dest');
  } else {
    setHint(t('hintNearbyStops'));
    hidePlannerGuide();
    document.getElementById('stopPanel').innerHTML='';
  }
}

function useGPS(){
  if(!navigator.geolocation){alert(t('geoUnsupported'));return;}
  setHint(t('gettingGPS'));
  const onPos = pos => {
    const{latitude:lat,longitude:lng}=pos.coords;
    window._map.setView([lat,lng],16);
    if(mode==='stops')showNearbyStops(lat,lng);
    else{applyPoint(lat,lng,'origin');setMode('dest');}
  };
  // Accept a recent (≤2 min) cached fix instantly, and use coarse (network)
  // location rather than waiting on a fresh high-accuracy GPS lock — a trip
  // start point only needs to be within a block or two, and forcing a fresh
  // hardware fix is what made this take ~10s on phones.
  navigator.geolocation.getCurrentPosition(
    onPos,
    () => setHint(t('gpsFailed'), true),
    { enableHighAccuracy: false, timeout: 10000, maximumAge: 120000 }
  );
}

// ── Live location ("blue dot") ──────────────────────────────────────────────
// A continuously-updating marker so you can watch yourself walk to a stop. Uses
// watchPosition with high accuracy. When the GPS reports a heading (course over
// ground, available while moving) the marker shows a direction arrow rotated to
// it; standing still, heading is null so it falls back to a plain dot.
let _liveWatchId = null, _liveMarker = null, _liveCircle = null;

function _liveIcon(heading) {
  const hasDir = heading != null && !isNaN(heading);
  const rot = hasDir ? 'transform:rotate(' + heading + 'deg)' : '';
  const beam = hasDir ? '<div class="live-beam"></div>' : '';
  return L.divIcon({ className: '', html: '<div class="live-wrap" style="' + rot + '">' + beam + '<div class="live-dot"></div></div>', iconSize: [22,22], iconAnchor: [11,11] });
}

// Always-on live location. Starts at map init and quietly tracks the user as a
// blue dot (with a heading arrow when moving). It does NOT recenter the map —
// that would hijack the view on every load; the GPS button is for centering.
function startLiveLocation() {
  if (_liveWatchId != null || !navigator.geolocation) return;
  _liveWatchId = navigator.geolocation.watchPosition(
    pos => {
      const { latitude: lat, longitude: lng, accuracy, heading } = pos.coords;
      lastUserPos = { lat, lng };   // keep session position fresh (used by stops + guided nav)
      if (!_liveMarker) {
        _liveMarker = L.marker([lat, lng], { icon: _liveIcon(heading), zIndexOffset: 1600, interactive: false, keyboard: false }).addTo(window._map);
        _liveCircle = L.circle([lat, lng], { radius: accuracy || 30, color: '#4285f4', weight: 1, opacity: .5, fillColor: '#4285f4', fillOpacity: .12, interactive: false }).addTo(window._map);
      } else {
        _liveMarker.setLatLng([lat, lng]).setIcon(_liveIcon(heading));
        _liveCircle.setLatLng([lat, lng]).setRadius(accuracy || 30);
      }
      if (guided.active) onGuidedPosition(lat, lng);
    },
    () => {},  // ignore errors silently; the dot just won't appear
    { enableHighAccuracy: true, maximumAge: 1000, timeout: 15000 }
  );
}

function applyPoint(lat,lng,which){
  // Never re-pick origin/dest while a guided trip is running (or in the brief
  // window right after End) — a stray tap, GPS, bookmark, or the End-button
  // click bubbling to the map would otherwise move the destination.
  // Returns true only when the point was accepted, so callers that tore down
  // their own UI to make room for the pin can put it back when it was refused.
  if (guidedLocksPicks()) return false;
  // Reject points outside the Çanakkale map bounds (typically GPS picks from
  // outside the city, or stale bookmarks). Map clicks are already constrained
  // by maxBounds so they never trigger this.
  const [[sLat, wLng], [nLat, eLng]] = MAP_BOUNDS;
  if (lat < sLat || lat > nLat || lng < wLng || lng > eLng) {
    setHint(t('outOfBounds'), true);
    return false;
  }
  const{stop,meters}=nearestStop(lat,lng);if(!stop)return false;
  if(which==='origin'){
    originClick={lat,lng};originStop={...stop,meters};
    if(originMarker)window._map.removeLayer(originMarker);if(originPin)window._map.removeLayer(originPin);
    originMarker=L.marker([lat,lng],{icon:mkPinIcon('#2563eb'),zIndexOffset:1100}).bindTooltip(t('tipYou')).addTo(window._map);
    document.getElementById('originName').textContent=stop.stopName;
    document.getElementById('originDist').textContent=fmtDist(meters)+' '+t('nearest');
    document.getElementById('btnReset').disabled=false;
    setMode('dest');
  }else{
    destClick={lat,lng};destStop={...stop,meters};
    if(destMarker)window._map.removeLayer(destMarker);if(destPin)window._map.removeLayer(destPin);
    destMarker=L.marker([lat,lng],{icon:mkPinIcon('#16a34a'),zIndexOffset:1100}).bindTooltip(t('tipDest')).addTo(window._map);
    document.getElementById('destName').textContent=stop.stopName;
    document.getElementById('destDist').textContent=fmtDist(meters)+' '+t('nearest');
    pushRecentDest(stop);
  }
  document.getElementById('swap-row').style.display = (originStop && destStop) ? '' : 'none';
  renderRecentDests();
  if(originStop&&destStop&&!_suppressAutoPlan)findRoutes();
  return true;
}

function swapOD() {
  if (!originClick || !destClick) return;
  // Swap state
  [originClick, destClick] = [destClick, originClick];
  [originStop,  destStop]  = [destStop,  originStop];
  // Remove old markers
  if (originMarker) { window._map.removeLayer(originMarker); originMarker = null; }
  if (destMarker)   { window._map.removeLayer(destMarker);   destMarker   = null; }
  // Re-create with swapped roles
  originMarker = L.marker([originClick.lat, originClick.lng], { icon: mkPinIcon('#2563eb'), zIndexOffset: 1100 }).bindTooltip(t('tipYou')).addTo(window._map);
  destMarker   = L.marker([destClick.lat,   destClick.lng],   { icon: mkPinIcon('#16a34a'), zIndexOffset: 1100 }).bindTooltip(t('tipDest')).addTo(window._map);
  // Update card labels
  document.getElementById('originName').textContent = originStop.stopName;
  document.getElementById('originDist').textContent = fmtDist(originStop.meters) + ' ' + t('nearest');
  document.getElementById('destName').textContent   = destStop.stopName;
  document.getElementById('destDist').textContent   = fmtDist(destStop.meters) + ' ' + t('nearest');
  findRoutes();
}

let _findGen = 0;
// Paint a spinner into the results panel, then yield two animation frames so
// the browser actually renders it before we run the synchronous route search.
// Without the yield, the heavy JS would block the paint and the spinner would
// never be seen.
function _showPlannerSpinner(msg) {
  document.getElementById('results').innerHTML =
    '<div class="p-spinner">'
    + '<span class="loading-spin"></span>'
    + esc(msg)
    + '</div>';
}
const _nextPaint = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));

async function findRoutes(){
  const gen = ++_findGen;
  closeTrackPanel(false);
  _clearTripDeepLinkFromUrl(); // a fresh plan supersedes any restored share link
  clearDrawn();showNetworkStops();
  _showPlannerSpinner(t('calcRoutes'));
  setHint(t('calcRoutes'));
  await _nextPaint();
  if (gen !== _findGen) return;

  // Bus trips + a taxi estimate (driving route) in parallel.
  // planTrips is headless now (core.js): "now", the walk cache and cancellation
  // are all passed in, and it no longer paints anything.
  const [trips, drive] = await Promise.all([
    planTrips({ lat: originClick.lat, lng: originClick.lng }, { lat: destClick.lat, lng: destClick.lng }, {
      pathCache: getPathCache(),
      dayData: getActiveRoutes(),
      settings: SETTINGS,
      nowMins: _schedFrame(planMins()),
      arriveByMins: arriveActive() ? arriveByMins : null,
      walkCache: { get: _walkDistGet, set: _walkDistSet },
      isCancelled: () => gen !== _findGen,    // same generation semantics as before
      live: !planningAhead(),                 // live positions only describe "now"
    }).catch(e => { console.error(e); return { list: [], failed: true }; }),
    fetchDrivingRoute({ lat: originClick.lat, lng: originClick.lng }, { lat: destClick.lat, lng: destClick.lng }),
  ]);
  if (gen !== _findGen) return;
  currentTaxi = drive ? { ..._taxiEstimate(drive.distance, drive.duration), coords: drive.coords || [] } : null;

  // `null` = cancelled (nothing to do — a newer plan is already running).
  // `{list: []}` = genuinely no connection → render the empty state planTrips
  // used to paint itself.
  if (!trips) { _appendTaxiCard(); return; }
  if (!trips.list.length) {
    currentMatches = []; tripMatch = null; selectedMatch = null;
    clearDrawn();
    // Arrive-by empty states: a deadline already behind us gets its own message
    // (same-day-only is a design limit, not "no route exists").
    const noTripMsg = trips.failed ? t('planFailed') : !arriveActive() ? null
      : (arriveByMins <= _schedNow() ? t('arriveTimePast') : t('noTripInTime'));
    // One message: the warning line says it; the results area only keeps the taxi card.
    setHint(noTripMsg || t('noConnectionLong'), true);
    document.getElementById('results').innerHTML = '';
    hidePanelHandle();
    _appendTaxiCard(); return;
  }

  currentMatches = trips.list; tripMatch = null;
  hidePlannerGuide();
  const hasMulti = trips.list.some(m => m.isMultiLeg);
  const base = hasMulti ? t('foundNMulti',{n:trips.list.length}) : t('foundN',{n:trips.list.length});
  setHint(trips.relaxed ? base + ' ' + t('walksTooLong') : base, trips.relaxed);
  renderPlannerResults(trips.list); selectPlannerMatch(trips.list[0]);
  expandPanel(trips.list.length);
  _startPlannerTimer();
}













function renderPlannerResults(matches){
  const cont=document.getElementById('results');
  const isMulti = matches.length && matches[0].isMultiLeg;
  cont.innerHTML='<div class="result-header">' + (isMulti ? t('resultsTransfer') : t('resultsDirect')) + '</div>';
  const badge = (hex, code) => '<span class="p-route-badge" style="background:#'+hex+';color:'+textOnHex(hex)+'">'+esc(code)+'</span>';
  const walk = m => '<span class="prc-walk">'+ic('walk')+Math.max(1, Math.round(m / SETTINGS.walkSpeedMpm))+'</span>';
  const sep = '<span class="prc-sep">'+ic('chevron-right')+'</span>';
  const stopRow = (cls, name, right) => '<div class="prc-stop '+cls+'"><span class="prc-dot"></span>'
    + '<span class="prc-stop-name">'+esc(name)+'</span>'+(right ? '<span class="prc-stop-dist">'+right+'</span>' : '')+'</div>';
  for(const m of matches){
    const c=document.createElement('div');c.className='p-route-card';c._match=m;
    // Arrive-by trips carry concrete clock times — surface them on the card.
    const leaveLine = m._leaveAt != null
      ? '<div class="prc-leave">'+ic('clock','sm')+t('leaveAtArriveAt',{leave:_fmtSched(m._leaveAt),arrive:_fmtSched(m._arriveAt)})+'</div>'
      : '';
    const eta = '<div class="prc-eta" title="~'+m._eta+' '+t('min')+'"><span class="prc-eta-num">'+m._eta+'</span><span class="prc-eta-unit">'+t('min')+'</span></div>';
    const tagsFor = (live, longWalk, lastBus, multi) =>
        (multi ? '<span class="p-multileg-badge">'+ic('transfer','sm')+t('oneTransfer')+'</span>' : '')
      + (live ? '<span class="p-live-badge" title="'+t('liveTitle')+'">'+t('live')+'</span>' : '')
      + (longWalk ? '<span class="p-longwalk-badge" title="'+t('longWalkTitle')+'">'+t('longWalk')+'</span>' : '')
      + (lastBus ? '<span class="p-lastbus-badge" title="'+t('lastBusTitle')+'">'+t('lastBus')+'</span>' : '');
    if (m.isMultiLeg) {
      const h1=(m.leg1.route.routeColor||'aaaaaa').replace('#','').padStart(6,'0');
      const h2=(m.leg2.route.routeColor||'aaaaaa').replace('#','').padStart(6,'0');
      const totalRide = m.leg1.ride + m.leg1.wait + m.leg2.ride + m.leg2.wait;
      c.innerHTML =
          '<div class="prc-head"><div class="prc-chain">'
        +   walk(m.leg1.walkB) + sep + badge(h1, m.leg1.path.displayRouteCode) + sep + badge(h2, m.leg2.path.displayRouteCode) + sep + walk(m.leg2.walkA)
        + '</div>' + eta + '</div>'
        + '<div class="prc-tags">'+tagsFor(m.leg1._live, m._longWalk, m._lastBus, true)+'</div>'
        + leaveLine
        + '<div class="prc-stops">'
        +   stopRow('board', m.leg1.board.stopName, fmtDist(m.leg1.walkB))
        +   stopRow('xfer', m.leg1.alight.stopName, m.leg2.transferWalkM > 0 ? t('transferWalkParen',{dist:fmtDist(m.leg2.transferWalkM)}) : t('sameStopParen'))
        +   stopRow('alight', m.leg2.alight.stopName, fmtDist(m.leg2.walkA))
        + '</div>'
        + '<div class="prc-foot"><span class="p-route-meta">'+t('metaMulti',{a:m.leg1.sc,b:m.leg2.sc,ride:totalRide})+'</span></div>';
    } else {
      const hex=(m.route.routeColor||'aaaaaa').replace('#','').padStart(6,'0');
      // Live buses still heading to your board stop, soonest first.
      const st = m.path.busStopList || [], bIdx = st.findIndex(s => s.stopId === m.board.stopId);
      const busChips = (bIdx >= 0 && !planningAhead() ? liveApproaching(st, m.buses || [], bIdx) : []).slice(0,3)
        .map(b=>'<span class="bus-chip">'+ic('bus')+esc(b.busLabel||t('activeShort'))+' · ~'+Math.max(1,Math.round(b.minsAway))+' '+t('min')+'</span>').join('');
      c.innerHTML =
          '<div class="prc-head"><div class="prc-chain">'
        +   walk(m.walkB) + sep + badge(hex, m.path.displayRouteCode) + sep + walk(m.walkA)
        + '</div>' + eta + '</div>'
        + '<div class="prc-name">'+esc(m.route.name||m.path.headSign)+'</div>'
        + '<div class="prc-tags">'+tagsFor(m._live, m._longWalk, m._lastBus, false)+'</div>'
        + leaveLine
        + '<div class="prc-stops">'
        +   stopRow('board', m.board.stopName, fmtDist(m.walkB))
        +   stopRow('alight', m.alight.stopName, fmtDist(m.walkA))
        + '</div>'
        + '<div class="prc-foot"><span class="p-route-meta">'+t('metaDirect',{n:m.sc})+'</span>'
        +   (busChips ? '<span class="p-bus-chips">'+busChips+'</span>' : '') + '</div>';
    }
    c.onclick=()=>showTripDetail(m);cont.appendChild(c);
  }
  _appendTaxiCard();
}

// Appends a taxi estimate card to the bottom of the results panel (driving time
// + approximate fare). Skipped if the driving route couldn't be fetched.
function _appendTaxiCard() {
  if (!currentTaxi) return;
  const cont = document.getElementById('results');
  if (!cont || cont.querySelector('.p-taxi-card')) return;
  const tx = currentTaxi;
  const c = document.createElement('div');
  c.className = 'p-taxi-card';
  if (tx.coords && tx.coords.length) c.style.cursor = 'pointer';
  c.innerHTML =
    '<div class="p-taxi-left"><span class="p-taxi-ico">'+ic('car')+'</span><div>'
    + '<div class="p-taxi-title">'+t('taxiTitle')+'</div>'
    + '<div class="p-taxi-sub">'+t('taxiSub',{km:tx.km.toFixed(1),min:tx.min})+'</div>'
    + '</div></div>'
    + '<div class="p-taxi-fare">≈'+tx.tl+' ₺</div>';
  if (tx.coords && tx.coords.length) c.onclick = showTaxiRoute;
  cont.appendChild(c);
}

// Draw the taxi's driving route on the map (origin → dest) and mark the card
// active, mirroring how a bus trip is selected.
function showTaxiRoute() {
  if (!currentTaxi || !currentTaxi.coords?.length) return;
  selectedMatch = null; tripMatch = null;
  document.querySelectorAll('.p-route-card').forEach(c => c.classList.remove('active'));
  document.querySelector('.p-taxi-card')?.classList.add('active');
  clearDrawn(); clearBuses(); hideNetworkStops();
  // origin/dest pins (originMarker/destMarker) persist on the map already.
  const line = L.polyline(currentTaxi.coords, { color: '#eab308', weight: 5, opacity: .9 }).addTo(window._map);
  drawnLayers.push(line);
  const mid = _polylineMidpoint(currentTaxi.coords);
  if (mid) drawnLayers.push(L.marker(mid, { icon: L.divIcon({ className: '', html: '<span class="walk-label">'+ic('car')+currentTaxi.km.toFixed(1)+' km · ~'+currentTaxi.min+' dk · ≈'+currentTaxi.tl+' ₺</span>', iconSize: null }), interactive: false, keyboard: false, zIndexOffset: 900 }).addTo(window._map));
  window._map.fitBounds(line.getBounds(), { padding: [45, 45] });
}

function selectPlannerMatch(m, fitMap = true){
  // Never redraw the planner overview while a guided trip is running — an async
  // findRoutes() continuation (its awaits resolving mid-trip) would otherwise
  // splatter the full route + walks back onto the guided map.
  if (guided && guided.active) return;
  selectedMatch=m;
  document.querySelectorAll('.p-route-card').forEach(c=>c.classList.remove('active'));
  document.querySelector('.p-taxi-card')?.classList.remove('active');
  [...document.getElementById('results').querySelectorAll('.p-route-card')].find(c => c._match === m)?.classList.add('active');
  clearDrawn();clearBuses();hideNetworkStops();

  // Shared walk generation counter — both branches use _drawWalk and need the
  // same race-safety semantics so an in-flight OSRM fetch for a previous trip
  // doesn't overwrite the current trip's lines.
  const _walkGen = (selectPlannerMatch._gen = (selectPlannerMatch._gen || 0) + 1);
  function _drawWalk(a, b, color, slot) {
    if (!a || !b) return;
    const straight = L.polyline(
      [[a.lat, a.lng], [b.lat, b.lng]],
      { color, weight: 4, opacity: .85, dashArray: '6,8' }
    ).addTo(window._map);
    drawnLayers.push(straight);
    // Pre-route placeholder: detour-factor the straight line so the time/dist
    // label isn't an under-estimate (the routed value replaces it once it lands).
    const dStraight = haversine(a.lat, a.lng, b.lat, b.lng) * WALK_DETOUR_FACTOR;
    const tStraight = (dStraight / SETTINGS.walkSpeedMpm) * 60;
    let labelM = _walkLabelMarker([(a.lat+b.lat)/2, (a.lng+b.lng)/2], tStraight, dStraight).addTo(window._map);
    drawnLayers.push(labelM);
    fetchWalkingRoute(a, b).then(route => {
      if (_walkGen !== selectPlannerMatch._gen || (guided && guided.active)) return;
      if (!route) return;
      window._map.removeLayer(straight);
      drawnLayers = drawnLayers.filter(l => l !== straight && l !== labelM);
      window._map.removeLayer(labelM);
      const routed = L.polyline(route.coords, { color, weight: 4, opacity: .9 }).addTo(window._map);
      drawnLayers.push(routed);
      const mid = _polylineMidpoint(route.coords);
      if (mid) {
        // Label time from distance ÷ the user's walkSpeedMpm setting (not the
        // router's own duration) so it honors their configured walking pace.
        const walkSec = (route.distance / SETTINGS.walkSpeedMpm) * 60;
        labelM = _walkLabelMarker(mid, walkSec, route.distance).addTo(window._map);
        drawnLayers.push(labelM);
      }
      if (slot) _updateTripWalk(slot, route.distance);
    });
  }

  if (m.isMultiLeg) { _selectMultiLeg(m, fitMap, _drawWalk); if (liveEnabled() && !planningAhead()) refreshBuses(); return; }

  const ROUTE_COLOR = 'f59e0b'; // always yellow
  const pts=(m.path.pointList||[]).map(p=>[parseFloat(p.lat),parseFloat(p.lng)]);
  if(pts.length){const l=L.polyline(pts,{color:'#'+ROUTE_COLOR,weight:5,opacity:.9}).addTo(window._map);drawnLayers.push(l);if(fitMap)window._map.fitBounds(l.getBounds(),{padding:[40,40]});}

  // Walking lines: origin → boarding stop, alight stop → destination.
  // OSRM-routed via the shared _drawWalk helper defined above. The slot
  // parameter lets _drawWalk patch the trip-detail card with the actual
  // road distance once OSRM resolves (straight-line haversine on first paint).
  if (originClick && m.board) {
    _drawWalk(
      { lat: originClick.lat, lng: originClick.lng },
      { lat: parseFloat(m.board.lat), lng: parseFloat(m.board.lng) },
      '#2563eb',
      'board'
    );
  }
  if (destClick && m.alight) {
    _drawWalk(
      { lat: parseFloat(m.alight.lat), lng: parseFloat(m.alight.lng) },
      { lat: destClick.lat, lng: destClick.lng },
      '#16a34a',
      'alight'
    );
  }

  // Only show stops between board and alight (inclusive); skip the rest
  const allStopsOnRoute = m.path.busStopList || [];
  const boardIdx  = allStopsOnRoute.findIndex(s => s.stopId === m.board.stopId);
  const alightIdx = allStopsOnRoute.findIndex(s => s.stopId === m.alight.stopId);
  const tripStops = (boardIdx >= 0 && alightIdx >= 0)
    ? allStopsOnRoute.slice(boardIdx, alightIdx + 1)
    : allStopsOnRoute;

  for(const s of tripStops){
    const isB=s.stopId===m.board.stopId, isA=s.stopId===m.alight.stopId;
    drawnLayers.push(L.marker([parseFloat(s.lat),parseFloat(s.lng)],{icon:mkStopIcon(isB?'#2563eb':isA?'#16a34a':'#'+ROUTE_COLOR,isB||isA?14:9),zIndexOffset:isB||isA?500:200})
      .bindTooltip((isB?'<span class="tt-board">'+ic('bus')+'</span>':isA?'<span class="tt-alight">'+ic('flag')+'</span>':'')+esc(s.stopName),{permanent:isB||isA,direction:'top',offset:[0,isB||isA?-10:-5]})
      .on('click', () => openStopOnMap(s.stopId))
      .addTo(window._map));
  }
  drawBuses(m.buses || [], ROUTE_COLOR, m.path.displayRouteCode, m.path.busStopList);
  if (liveEnabled() && !planningAhead()) refreshBuses();   // positions from planning time are stale
}

// Render a multi-leg trip on the map: leg-1 polyline, transfer walk, leg-2
// polyline, plus the origin/destination walks. Bus markers for both legs.
function _selectMultiLeg(m, fitMap, drawWalk) {
  const HEX_L1 = 'f59e0b';
  const HEX_L2 = (m.leg2.route.routeColor || '4a7dc0').replace('#','').padStart(6,'0');

  const pts1 = (m.leg1.path.pointList || []).map(p => [parseFloat(p.lat), parseFloat(p.lng)]);
  const pts2 = (m.leg2.path.pointList || []).map(p => [parseFloat(p.lat), parseFloat(p.lng)]);
  if (pts1.length) drawnLayers.push(L.polyline(pts1, { color: '#'+HEX_L1, weight: 5, opacity: .9 }).addTo(window._map));
  if (pts2.length) drawnLayers.push(L.polyline(pts2, { color: '#'+HEX_L2, weight: 5, opacity: .9 }).addTo(window._map));

  // Walking segments: origin → leg1.board, transfer walk (if >0), leg2.alight → dest.
  // Slot tags let _drawWalk patch the open multi-leg trip-detail card with
  // real on-road distance once OSRM resolves.
  if (originClick && m.leg1.board) {
    drawWalk({ lat: originClick.lat, lng: originClick.lng },
             { lat: parseFloat(m.leg1.board.lat), lng: parseFloat(m.leg1.board.lng) },
             '#2563eb', 'leg1-board');
  }
  if (m.leg2.transferWalkM > 0) {
    drawWalk(
      { lat: parseFloat(m.leg1.alight.lat), lng: parseFloat(m.leg1.alight.lng) },
      { lat: parseFloat(m.leg2.board.lat),  lng: parseFloat(m.leg2.board.lng)  },
      '#f59e0b', 'transfer'
    );
  }
  if (destClick && m.leg2.alight) {
    drawWalk({ lat: parseFloat(m.leg2.alight.lat), lng: parseFloat(m.leg2.alight.lng) },
             { lat: destClick.lat, lng: destClick.lng }, '#16a34a', 'leg2-alight');
  }

  // Per-leg stop markers between board and alight (transfer point gets the 🔁)
  function drawLegStops(path, board, alight, legColorHex, boardIsTransfer) {
    const stops = path.busStopList || [];
    const bIdx = stops.findIndex(s => s.stopId === board.stopId);
    const aIdx = stops.findIndex(s => s.stopId === alight.stopId);
    const trip = (bIdx >= 0 && aIdx >= 0) ? stops.slice(bIdx, aIdx + 1) : stops;
    for (const s of trip) {
      const isB = s.stopId === board.stopId, isA = s.stopId === alight.stopId;
      const color  = isB ? (boardIsTransfer ? '#f59e0b' : '#2563eb')
                  : isA ? (alight === m.leg2.alight ? '#16a34a' : '#f59e0b')
                  : '#'+legColorHex;
      const xferTip = '<span class="tt-xfer">' + ic('transfer') + '</span>';
      const prefix = isB ? (boardIsTransfer ? xferTip : '<span class="tt-board">' + ic('bus') + '</span>')
                  : isA ? (alight === m.leg2.alight ? '<span class="tt-alight">' + ic('flag') + '</span>' : xferTip)
                  : '';
      drawnLayers.push(L.marker([parseFloat(s.lat), parseFloat(s.lng)], {
        icon: mkStopIcon(color, isB || isA ? 14 : 9),
        zIndexOffset: isB || isA ? 500 : 200,
      }).bindTooltip(prefix + esc(s.stopName), { permanent: isB || isA, direction: 'top', offset: [0, isB||isA ? -10 : -5] })
        .on('click', () => openStopOnMap(s.stopId))
        .addTo(window._map));
    }
  }
  drawLegStops(m.leg1.path, m.leg1.board, m.leg1.alight, HEX_L1, false);
  drawLegStops(m.leg2.path, m.leg2.board, m.leg2.alight, HEX_L2, m.leg2.transferWalkM === 0);

  // Live buses for both legs (the second call keeps the first's markers).
  drawBuses(m.leg1.buses || [], HEX_L1, m.leg1.path.displayRouteCode, m.leg1.path.busStopList);
  drawBuses(m.leg2.buses || [], HEX_L2, m.leg2.path.displayRouteCode, m.leg2.path.busStopList, true);

  if (fitMap) {
    const bounds = L.latLngBounds([]);
    pts1.forEach(p => bounds.extend(p));
    pts2.forEach(p => bounds.extend(p));
    if (originClick) bounds.extend([originClick.lat, originClick.lng]);
    if (destClick)   bounds.extend([destClick.lat, destClick.lng]);
    if (bounds.isValid()) window._map.fitBounds(bounds, { padding: [40, 40] });
  }
}

// An open trip detail counts its waits down from the clock: redraw it now and
// then (skipMap: the map itself does not change).
function refreshTripDetail(){
  if(tripMatch&&!(guided&&guided.active)&&document.getElementById('scr-planner')?.classList.contains('active'))showTripDetail(tripMatch,false,true);
}

// ── Live bus markers ─────────────────────────────────────────────────────────
let busMarkers = [];
function bearing(lat1, lng1, lat2, lng2) {
  const r = Math.PI / 180;
  const φ1 = lat1 * r, φ2 = lat2 * r, Δλ = (lng2 - lng1) * r;
  const y = Math.sin(Δλ) * Math.cos(φ2);
  const x = Math.cos(φ1) * Math.sin(φ2) - Math.sin(φ1) * Math.cos(φ2) * Math.cos(Δλ);
  return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
}
// Popup HTML for a live bus on a path: line, plate, last/next stop.
function busPopup(b, code, stops) {
  const cur = b.onRoute && b.stopIdx >= 0 ? stops?.[b.stopIdx] : null;
  const next = b.onRoute && b.stopIdx >= 0 ? stops?.[b.stopIdx + 1] : null;
  let html = '<b>'+esc(code||'')+'</b>';
  if (b.busLabel) html += ' · '+esc(b.busLabel);
  if (b.accessible) html += accIc();
  const age = liveAgeSec([b]);
  if (age != null && age * 1000 >= LIVE_STALE_MS) html += '<br><span class="bus-age">'+t('popupAge', { n: age })+'</span>';
  if (cur)  html += '<br><span class="tt-board">'+t('popupNow')+'</span> '+esc(cur.stopName);
  if (next) html += '<br><span class="tt-alight">'+t('popupNext')+'</span> '+esc(next.stopName);
  return html;
}
// Heading for the marker arrow: the vehicle's own, else toward its next stop.
function busHeading(b, stops) {
  if (b.heading != null && isFinite(b.heading)) return b.heading;
  const next = b.stopIdx >= 0 ? stops?.[b.stopIdx + 1] : null;
  if (!next) return null;
  const la = parseFloat(next.lat), lo = parseFloat(next.lng);
  return Math.abs(b.lat - la) > 1e-6 || Math.abs(b.lng - lo) > 1e-6 ? bearing(b.lat, b.lng, la, lo) : null;
}
function drawBuses(buses, hex, code, stops, noClear) {
  if (!noClear) clearBuses();
  if (!window._map) return;
  for (const b of buses || []) {
    if (!b.onRoute || !isFinite(b.lat) || !isFinite(b.lng)) continue;
    // A position kept through an upstream hiccup is drawn faded.
    const stale = (liveAgeSec([b]) ?? 0) * 1000 >= LIVE_STALE_MS;
    busMarkers.push(L.marker([b.lat, b.lng], { icon: mkBusIcon(hex, busHeading(b, stops), b.busLabel || ''), zIndexOffset: 2000, opacity: stale ? 0.45 : 1 })
      .bindPopup(busPopup(b, code, stops)).addTo(window._map));
  }
}
function clearBuses(){ if (window._map) busMarkers.forEach(l => window._map.removeLayer(l)); busMarkers = []; }

// Refetch the selected trip's live buses, redraw them and the open detail.
let _refreshBusesGen = 0;
async function refreshBuses() {
  const m = selectedMatch;
  if (!m || planningAhead() || (guided && guided.active) || document.hidden
      || !document.getElementById('scr-planner')?.classList.contains('active')) return;
  const gen = ++_refreshBusesGen;
  const legs = m.isMultiLeg ? [m.leg1, m.leg2] : [m];
  const lists = await liveFor(legs.map(l => l.path));
  if (gen !== _refreshBusesGen || selectedMatch !== m) return;
  legs.forEach((l, i) => { l.buses = lists[i] || undefined; });
  if (m.isMultiLeg) {
    drawBuses(m.leg1.buses || [], 'f59e0b', m.leg1.path.displayRouteCode, m.leg1.path.busStopList);
    drawBuses(m.leg2.buses || [], (m.leg2.route.routeColor || '4a7dc0').replace('#','').padStart(6,'0'), m.leg2.path.displayRouteCode, m.leg2.path.busStopList, true);
  } else {
    drawBuses(m.buses || [], (m.route.routeColor || '4a7dc0').replace('#','').padStart(6,'0'), m.path.displayRouteCode, m.path.busStopList);
  }
  if (tripMatch === m) refreshTripDetail();
}
// The planner's periodic tick: live positions every LIVE_REFRESH_MS when live
// applies, else just the countdown of an open trip detail.
function _plannerTick() { if (liveEnabled() && !planningAhead()) refreshBuses(); else refreshTripDetail(); }
function _startPlannerTimer() {
  if (refreshTimer) clearInterval(refreshTimer);
  refreshTimer = setInterval(_plannerTick, liveEnabled() && !planningAhead() ? LIVE_REFRESH_MS : 30000);
}

// ── Route tracker (from the timetable tab and stop pages) ────────────────────
let trackedPaths   = [];   // path-cache entries of the tracked line, one per direction
let trackedPathIdx = 0;
let trackTimer     = null;
let _trackGen      = 0;

async function trackRoute(code, dir) {
  showScreen('planner');
  leaveStopView();
  const results = document.getElementById('results');
  if (!getPathCache().length) {
    results.style.display = '';
    document.getElementById('stopPanel').style.display = 'none';
    results.innerHTML = '<div class="p-spinner"><span class="loading-spin"></span>'+t('routeDataLoading')+'</div>';
    const ok = await new Promise(resolve => {
      const deadline = Date.now() + 60000;
      const iv = setInterval(() => {
        if (getPathCache().length) { clearInterval(iv); resolve(true); }
        else if (Date.now() > deadline) { clearInterval(iv); resolve(false); }
      }, 300);
    });
    if (!ok) {
      results.innerHTML = '<div class="p-error">'+t('routeDataFailed')+'</div>';
      return;
    }
  }
  trackedPaths = getPathCache().filter(pe => pe.path.displayRouteCode === code)
    .sort((a, b) => Number(a.path.direction) - Number(b.path.direction));
  if (!trackedPaths.length) {
    results.innerHTML = '<div class="p-error">' + t('routeNotFound',{code:esc(code)}) + '</div>';
    return;
  }
  const tracked = trackedPaths;   // replaced when the tracker closes or opens another line
  const want = dir == null ? -1 : trackedPaths.findIndex(pe => String(pe.path.direction) === String(dir));
  trackedPathIdx = want >= 0 ? want : 0;
  if (trackTimer) clearInterval(trackTimer);
  if (refreshTimer) { clearInterval(refreshTimer); refreshTimer = null; }
  _findGen++;   // a plan still being worked out must not paint over the tracker
  selectedMatch = null; tripMatch = null;

  showTrackPanel();
  const rb = document.getElementById('btnReset');
  rb.disabled = false;
  if (window._map) window._map.invalidateSize();
  await selectTrackPath(trackedPathIdx);
  // Opened without a direction (the timetable's Live button): if this one has
  // no bus on it and another does, show that one. The answer is cached, so
  // this costs no request; a direction the user picked meanwhile wins.
  if (dir == null && trackedPaths.length > 1) {
    const gen = _trackGen;
    const lists = await liveFor(trackedPaths.map(pe => pe.path));
    const busy = l => (l || []).some(b => b.onRoute);
    if (gen === _trackGen && !busy(lists[trackedPathIdx])) {
      const i = lists.findIndex(busy);
      if (i >= 0) await selectTrackPath(i);
    }
  }
  if (trackedPaths !== tracked) return;
  trackTimer = setInterval(() => {
    if (!document.hidden && document.getElementById('scr-planner')?.classList.contains('active')) selectTrackPath(trackedPathIdx, true);
  }, LIVE_REFRESH_MS);
}

function showTrackPanel() {
  const pe   = trackedPaths[0];
  const hex  = (pe.route.routeColor || 'aaaaaa').replace('#', '').padStart(6, '0');
  const cont = document.getElementById('results');
  cont.style.display = '';
  document.getElementById('stopPanel').style.display = 'none';
  // The trip fields and toolbar are not used while tracking: give the map their room.
  document.querySelector('.p-top')?.classList.add('focus');
  let html = '<div class="track-wrap">';
  html += '<button class="track-back" onclick="closeTrackPanel()">'+ic('chevron-left')+t('trackBack')+'</button>';
  html += '<div class="track-title">';
  html += '<span class="p-route-badge" style="background:#'+hex+';color:'+textOnHex(hex)+'">'+esc(pe.path.displayRouteCode)+'</span>';
  html += '<span class="track-title-name">'+esc(pe.route.name||pe.path.headSign)+'</span>';
  html += '<span class="p-live-badge" title="'+t('liveTitle')+'">'+t('live')+'</span>';
  html += '</div>';
  html += '<div class="track-dirs">';
  trackedPaths.forEach((p, i) => {
    html += '<button class="track-dir-btn'+(i===trackedPathIdx?' active':'')+'" onclick="selectTrackPath('+i+')" id="tdb-'+i+'">'
          + esc(p.path.headSign || t('dirN',{n:(i+1)})) + '</button>';
  });
  html += '</div>';
  html += '<div class="track-bus-list" id="track-bus-list"><div class="muted-note">'+t('busesLoading')+'</div></div>';
  html += '<div class="track-refresh" id="track-refresh"></div>';
  html += '</div>';
  cont.innerHTML = html;
}

// Quick retries left before a failed load shows "could not load": the first
// request after a quiet spell can be slow at the proxy, the next is not.
let _trackQuickRetries = 0;
const TRACK_QUICK_RETRY_MS = 3000;
// An old answer (the worker's last, served while it fetches a fresh one) is
// followed up this soon, bypassing this page's own short cache, this many
// times in a row. Opening a line on such an answer with no bus on it shows
// "loading" until the follow-up rather than "no active buses".
let _trackFollowUps = 0;
const TRACK_FOLLOW_UP_MS = 2500;
async function selectTrackPath(idx, refreshOnly = false, fresh = false) {
  if (!trackedPaths[idx]) return;
  if (!refreshOnly) { _trackQuickRetries = 2; _trackFollowUps = 2; }
  trackedPathIdx = idx;
  const gen = ++_trackGen;
  trackedPaths.forEach((_, i) => document.getElementById('tdb-'+i)?.classList.toggle('active', i === idx));
  const pe  = trackedPaths[idx];
  const hex = (pe.route.routeColor || '4a7dc0').replace('#', '').padStart(6, '0');
  if (!refreshOnly) {
    const list = document.getElementById('track-bus-list');
    if (list) list.innerHTML = '<div class="muted-note">' + t('busesLoading') + '</div>';
    clearDrawn(); clearBuses(); hideNetworkStops();
    const pts = (pe.path.pointList || []).map(p => [parseFloat(p.lat), parseFloat(p.lng)]);
    if (pts.length) {
      const l = L.polyline(pts, { color: '#'+hex, weight: 5, opacity: .9 }).addTo(window._map);
      drawnLayers.push(l);
      window._map.fitBounds(l.getBounds(), { padding: [40, 40] });
    }
    for (const s of (pe.path.busStopList || [])) {
      drawnLayers.push(
        L.marker([parseFloat(s.lat), parseFloat(s.lng)], { icon: mkStopIcon('#'+hex, 9), zIndexOffset: 200 })
          .bindTooltip(esc(s.stopName), { direction: 'top', offset: [0, -5] })
          .on('click', () => openStopOnMap(s.stopId))
          .addTo(window._map));
    }
  }
  const [buses] = await liveFor([pe.path], fresh ? { maxAgeMs: 0 } : undefined);
  if (gen !== _trackGen || !trackedPaths.length) return;
  const answerAge = liveAgeSec(buses);
  if (buses && answerAge != null && answerAge * 1000 > LIVE_FRESH_MS && _trackFollowUps > 0) {
    _trackFollowUps--;
    setTimeout(() => { if (gen === _trackGen && trackedPaths.length) selectTrackPath(idx, true, true); }, TRACK_FOLLOW_UP_MS);
    if (!buses.some(b => b.onRoute) && document.querySelector('#track-bus-list .muted-note')?.textContent === t('busesLoading')) return;
  } else if (buses && answerAge != null && answerAge * 1000 <= LIVE_FRESH_MS) _trackFollowUps = 2;
  if (!buses && _trackQuickRetries > 0) {
    // Keep what is on screen ("loading…" or the last buses) and ask again soon.
    _trackQuickRetries--;
    setTimeout(() => { if (gen === _trackGen && trackedPaths.length) selectTrackPath(idx, true); }, TRACK_QUICK_RETRY_MS);
    return;
  }
  if (buses) _trackQuickRetries = 2;
  drawBuses(buses || [], hex, pe.path.displayRouteCode, pe.path.busStopList);
  // The line's answer covers both directions: when this one has no bus, say
  // so if the other does (no request: it is the same, cached answer).
  let other = null;
  if (buses && !buses.some(b => b.onRoute) && trackedPaths.length > 1) {
    const oi = trackedPaths.findIndex((_, i) => i !== idx);
    const [ob] = await liveFor([trackedPaths[oi].path]);
    if (gen !== _trackGen || !trackedPaths.length) return;
    const n = (ob || []).filter(b => b.onRoute).length;
    if (n) other = { idx: oi, n };
  }
  renderTrackBuses(buses, pe, hex, other);
  const el = document.getElementById('track-refresh');
  const age = liveAgeSec(buses);
  if (el) el.textContent = !buses ? ''
    : age != null && age * 1000 >= LIVE_STALE_MS ? t('liveAgeNote', { n: age })
    : t('updatedJustNow', { time: new Date().toLocaleTimeString(lang() === 'en' ? 'en-GB' : 'tr-TR', { hour: '2-digit', minute: '2-digit', second: '2-digit' }) });
}

function renderTrackBuses(buses, pe, hex, other = null) {
  const list = document.getElementById('track-bus-list');
  if (!list) return;
  const msg = txt => '<div class="muted-note">'+txt+'</div>';
  if (!buses) { list.innerHTML = msg(t('liveFailed')); return; }
  const stops = pe.path.busStopList || [];
  const on = buses.filter(b => b.onRoute).sort((a, b) => (b.stopIdx + b.frac) - (a.stopIdx + a.frac));
  if (!on.length) {
    list.innerHTML = msg(t('noActiveBuses') + (other
      ? ' <a href="#" class="track-other-dir" onclick="event.preventDefault();selectTrackPath(' + other.idx + ')">' + esc(t('otherDirBuses', { n: other.n })) + '</a>' : ''));
    return;
  }
  const last = stops.length - 1;
  list.innerHTML = on.map(b => {
    const rem = Math.max(0, last - b.stopIdx);
    const col = rem <= 3 ? 'eta-ride' : rem <= 8 ? 'eta-mid' : 'eta-near';
    const where = stops[b.stopIdx]?.stopName || t('locUnknown');
    return '<div class="track-bus-row" onclick="window._map&&window._map.setView(['+b.lat+','+b.lng+'],16)">'
      + '<div class="bus-dot" style="background:#'+hex+';width:10px;height:10px"></div>'
      + '<div class="live-main"><b>' + esc(b.busLabel || t('busWord')) + '</b>' + (b.accessible ? accIc() : '')
      + '<div class="live-sub">' + (b.atStop ? t('atStopShort') + ' ' : '') + esc(where) + '</div></div>'
      + '<span class="live-eta '+col+'">' + t('stopsLeft',{n:rem}) + '</span>'
      + '</div>';
  }).join('');
}

function closeTrackPanel(restore = true) {
  const was = trackedPaths.length > 0;
  document.querySelector('.p-top')?.classList.remove('focus');
  if (window._map) setTimeout(() => window._map.invalidateSize(), 50);
  if (trackTimer) { clearInterval(trackTimer); trackTimer = null; }
  _trackGen++;
  trackedPaths = [];
  if (!was) return;
  clearDrawn(); clearBuses(); showNetworkStops();
  document.getElementById('results').innerHTML = '';
  if (!restore) return;
  setMode(mode);
  // Back to the plan that was open before tracking, if any.
  if (currentMatches.length && originClick && destClick) {
    renderPlannerResults(currentMatches); selectPlannerMatch(currentMatches[0]); _startPlannerTimer();
  } else setHint(t('hintClickStart'));
}
function clearDrawn(){drawnLayers.forEach(l=>window._map.removeLayer(l));drawnLayers=[];}
function hideNetworkStops(){ if(networkStopLayer){ networkStopLayer._active=false; networkStopLayer.remove(); } }
function showNetworkStops(){ if(guided&&guided.active)return; if(networkStopLayer){ networkStopLayer._active=true; if(window._updateStopVis) window._updateStopVis(); } }

let _pendingWorker = null;
function applyAppUpdate() {
  if (_pendingWorker) _pendingWorker.postMessage({ type: 'SKIP_WAITING' });
  setTimeout(() => location.reload(), 200);
}
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').then(reg => {
    const promote = () => { _pendingWorker = reg.waiting; document.getElementById('updateToast')?.classList.add('visible'); };
    if (reg.waiting && navigator.serviceWorker.controller) promote();
    reg.addEventListener('updatefound', () => {
      const nw = reg.installing; if (!nw) return;
      nw.addEventListener('statechange', () => { if (nw.state === 'installed' && navigator.serviceWorker.controller) promote(); });
    });
  }).catch(() => {});
  // The first worker taking control of a fresh page is no update: no reload.
  let _controlled = !!navigator.serviceWorker.controller, _reloaded = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!_controlled) { _controlled = true; return; }
    if (_reloaded) return; _reloaded = true; location.reload();
  });
}

// ── Trip detail ───────────────────────────────────────────────────────────────
// (MINS_PER_STOP, MAX_WAIT_MIN, TRANSFER_PENALTY_MIN are declared with the planner above.)

// Patches walk distance/time on an open trip-detail card once OSRM resolves
// with the real on-road distance for either the board or alight leg. The
// initial render uses straight-line haversine because findRoutes is sync;
// this corrects it asynchronously, and rolls the new value into the total.
function _updateTripWalk(slot, meters) {
  const w = window._tripWalks;
  if (!w) return;
  const mins = Math.max(1, Math.round(meters / SETTINGS.walkSpeedMpm));
  if (slot === 'board') {
    w.walkBMins = mins;
    const el = document.getElementById('trip-walk-board-time');
    if (el) el.textContent = '~' + mins + ' ' + t('min');
    const d = document.getElementById('trip-walk-board-detail');
    if (d) d.textContent = t('walkBoardDetail',{dist:fmtDist(meters),mins});
  } else if (slot === 'alight') {
    w.walkAMins = mins;
    const el = document.getElementById('trip-walk-alight-time');
    if (el) el.textContent = '~' + mins + ' ' + t('min');
    const d = document.getElementById('trip-walk-alight-detail');
    if (d) d.textContent = t('walkAlightDetail',{dist:fmtDist(meters),mins});
  } else return;
  const total = w.walkBMins + w.waitMins + w.rideMins + w.walkAMins;
  const tot = document.getElementById('trip-total-value');
  if (tot) tot.textContent = '~' + total + ' ' + t('min');
}

function showTripDetail(m, fitMap = true, skipMap = false) {
  tripMatch = m;
  if (!skipMap) selectPlannerMatch(m, fitMap); // draw route on map
  if (m.isMultiLeg) { _showMultiLegTripDetail(m); return; }

  const stops   = m.path.busStopList || [];
  const boardIdx  = stops.findIndex(s => s.stopId === m.board.stopId);
  const alightIdx = stops.findIndex(s => s.stopId === m.alight.stopId);
  const tripStops = (boardIdx >= 0 && alightIdx >= 0) ? stops.slice(boardIdx, alightIdx + 1) : [];

  // Time estimates
  const walkToMins   = Math.max(1, Math.round(m.walkB / SETTINGS.walkSpeedMpm));
  const walkFromMins = Math.max(1, Math.round(m.walkA / SETTINGS.walkSpeedMpm));

  // ── Schedule lookup ──────────────────────────────────────────────────────────
  const nowMins    = _schedFrame(planMins());   // service-day frame, matches the trips' minutes
  // Trips that call at the board stop and stay on to the alight stop, in the
  // order they pass it (a trip starting down the line counts from there).
  const trips = _tripsAt(m.path, m.board.stopId, m.alight.stopId);

  // For each trip, calculate when the bus reaches the boarding stop (recorded
  // segment times, else GTFS offsets, else flat per stop: _travelToStopMins).
  const travelToBoard = _travelToStopMins(boardIdx >= 0 ? stops[boardIdx] : m.board, m._boardAt ?? nowMins + walkToMins);

  // The first bus you can catch: one that reaches the stop after you do, as
  // the planner counts it. The wait runs from your arrival, not from now.
  const atStopMins = nowMins + walkToMins;
  let nextDep = null; // { time: "HH:MM", boardMins: number, trip, tomorrow?: true }
  for (const trip of trips) {
    const boardMins = trip.mins + travelToBoard;
    if (boardMins >= atStopMins) { nextDep = { time: trip.time, boardMins, trip }; break; }
  }
  // All of today's buses already departed — wrap to first bus tomorrow
  if (!nextDep && trips.length) {
    const trip = trips[0];
    nextDep = { time: trip.time, boardMins: trip.mins + travelToBoard + 1440, trip, tomorrow: true };
  }

  const rideAt   = m._boardAt ?? nextDep?.boardMins ?? nowMins + walkToMins;
  const rideMins = (boardIdx >= 0 && alightIdx >= 0)
    ? Math.round(_rideMins(stops, boardIdx, alightIdx, rideAt))
    : Math.round(m.sc * MINS_PER_STOP);

  // ── Live buses (only when planning for now) ──────────────────────────────────
  // A bus already at the board stop, ones on their way (soonest first) and ones
  // riding between board and alight. Only a bus you can plausibly reach counts
  // for the wait: one arriving up to REACH_GRACE_MIN before you still does.
  const liveNow   = !planningAhead() && Array.isArray(m.buses);
  const liveBuses = liveNow ? m.buses.filter(b => b.onRoute) : [];
  const atStop    = boardIdx >= 0 ? liveBuses.filter(b => b.stopIdx === boardIdx && b.atStop) : [];
  const approaching = boardIdx >= 0 ? liveApproaching(stops, liveBuses, boardIdx, nowMins) : [];
  const onBoard   = (boardIdx >= 0 && alightIdx >= 0)
    ? liveBuses.filter(b => b.stopIdx >= boardIdx && b.stopIdx < alightIdx && !(b.stopIdx === boardIdx && b.atStop))
    : [];
  const reachable = approaching.filter(b => b.minsAway >= walkToMins - REACH_GRACE_MIN);
  const atStopReachable = atStop.length > 0 && walkToMins <= REACH_GRACE_MIN;
  const liveWait  = atStopReachable ? 0 : reachable.length ? Math.max(0, Math.round(reachable[0].minsAway - walkToMins)) : Infinity;

  // ── Wait time ────────────────────────────────────────────────────────────────
  // Arrive-by trips already picked their bus backward from the deadline — show
  // its concrete leave/board/arrive clocks instead of a (meaningless) wait.
  // Keyed on the match itself (_leaveAt only exists on arrive-planned trips),
  // the same predicate the result cards use — never on transient global mode.
  const arriveMode = m._leaveAt != null;
  let waitMins = 0, waitLabel = '', waitDetail = '', waitIsLive = false;
  let chipsFrom = planMins() % 1440;   // the departure chips start at the planned time
  if (arriveMode) {
    waitMins   = 0;
    // Label with the caught trip's printed departure (what the schedule chips
    // below show); _boardAt is the bus's arrival at YOUR stop, trip.mins +
    // travelToBoard, and trip.mins is a path-origin minute for a trip that
    // starts down the line.
    const caught = trips.find(trip => Math.abs(trip.mins + travelToBoard - m._boardAt) < 1e-6);
    const caughtTime = caught ? caught.time : _fmtSched(m._boardAt - travelToBoard);
    chipsFrom  = _clockMin(caughtTime);
    waitLabel  = t('waitDepart', { time: caughtTime });
    waitDetail = t('leaveAtArriveAt', { leave: _fmtSched(m._leaveAt), arrive: _fmtSched(m._arriveAt) });
  } else if (atStopReachable) {
    waitMins   = 0;
    waitLabel  = t('waitBusArrived');
    waitDetail = atStop[0].busLabel || '';
    waitIsLive = true;
  } else if (liveWait < Infinity && (!nextDep || liveWait <= Math.round(nextDep.boardMins - atStopMins))) {
    // Live only ever lowers the wait: a later live bus defers to the timetable.
    waitMins   = liveWait;
    waitLabel  = t('waitLive');
    waitDetail = t('busAwayDetail', { plate: reachable[0].busLabel || t('activeShort'), n: reachable[0].stopsAway });
    waitIsLive = true;
  } else if (nextDep) {
    waitMins   = Math.max(0, Math.round(nextDep.boardMins - atStopMins));
    waitLabel  = nextDep.tomorrow ? t('waitDepartTomorrow',{time:nextDep.time}) : t('waitDepart',{time:nextDep.time});
    const arrClock = _fmtSched(nextDep.boardMins);
    waitDetail = nextDep.tomorrow ? t('arrivesAtTomorrow',{time:arrClock}) : t('arrivesAt',{time:arrClock});
  } else {
    waitMins   = 999;
    waitLabel  = t('schedUnknown');
  }
  // Last-bus notice: when the caught departure is the day's final one. In
  // arrive-by mode the planner already knows (its bus ≠ the next one from now).
  const isLastSeferDetail = arriveMode ? !!m._lastBus
    : !waitIsLive && !!(nextDep && !nextDep.tomorrow && nextDep.trip === trips[trips.length - 1]);

  const totalMins = walkToMins + waitMins + rideMins + walkFromMins;
  // Snapshot for async OSRM correction — _updateTripWalk patches this card
  // once real road distance arrives.
  window._tripWalks = { walkBMins: walkToMins, walkAMins: walkFromMins, waitMins, rideMins };

  // ── Scheduled departure chips (next 5 departures that call here, wrap-aware) ──
  const nextTimes = _nextTimes(trips.map(trip => trip.time), 5, chipsFrom);

  // Badge
  const hex = (m.route.routeColor || 'aaaaaa').replace('#','').padStart(6,'0');
  const txt = textOnHex(hex);

  // ── Render ────────────────────────────────────────────────────────────────
  let html = '';

  // Back button + route header
  html += '<div class="trip-head">'
        +   '<button class="trip-back" onclick="closeTripDetail()">'+ic('chevron-left')+t('backToLines')+'</button>'
        +   '<span class="spacer"></span>'
        +   '<button class="trip-back share" title="'+t('shareTripTitle')+'" onclick="shareTrip()">'+ic('share','sm')+t('shareTripBtn')+'</button>'
        + '</div>'
        + '<div class="trip-head" style="border:0;padding:0;margin-bottom:16px">'
        +   '<span class="p-route-badge" style="background:#'+hex+';color:'+txt+'">'+esc(m.path.displayRouteCode)+'</span>'
        +   '<span class="trip-head-name">'+esc(m.path.headSign)+'</span>'
        + '</div>';

  // ── Start guided trip ─────────────────────────────────────────────────────
  html += !canStartGuidedTrip(m)
    ? '<p class="guided-start-hint">'+t('startTripPlanAhead')+'</p>'
    : '<button class="guided-start-btn" onclick="startGuidedTrip()">'+ic('navigation')+t('startTrip')+'</button>';

  // ── Journey summary ──────────────────────────────────────────────────────
  html += '<div class="trip-section">';
  html += '<div class="trip-section-title">'+t('journeySummary')+'</div>';

  // Walk to board
  html += '<div class="journey-step">'
        +   '<span class="journey-icon">'+ic('walk')+'</span>'
        +   '<span class="journey-time" id="trip-walk-board-time">~'+walkToMins+' '+t('min')+'</span>'
        +   '<div><span class="journey-stop-name">'+esc(m.board.stopName)+'</span> <span class="journey-stop-id">#'+m.board.stopId+'</span>'
        +   '<div class="journey-detail" id="trip-walk-board-detail">'+t('walkBoardDetail',{dist:fmtDist(m.walkB),mins:walkToMins})+'</div>'
        +   '</div>'
        + '</div>';

  // Wait
  const waitCol = atStopReachable ? 'wait-at' : waitIsLive ? 'wait-live' : 'wait-sched';
  html += '<div class="journey-step">'
        +   '<span class="journey-icon">'+ic('hourglass')+'</span>'
        +   '<span class="journey-time '+waitCol+'">'+(waitMins === 0 ? t('nowWord') : '~'+waitMins+' '+t('min'))+'</span>'
        +   '<div><span class="journey-main">'+esc(waitLabel)+'</span>'
        +   '<div class="journey-detail">'+esc(waitDetail)+'</div>'
        +   (isLastSeferDetail ? '<div class="journey-detail warn">'+ic('alert')+t('lastSeferNote')+'</div>' : '')
        +   '</div>'
        + '</div>';

  // Ride
  html += '<div class="journey-step">'
        +   '<span class="journey-icon ride">'+ic('bus')+'</span>'
        +   '<span class="journey-time">~'+rideMins+' '+t('min')+'</span>'
        +   '<div><span class="journey-main">'+t('metaDirect',{n:m.sc})+'</span>'
        +   '<div class="journey-detail">'+esc(m.path.headSign)+'</div>'
        +   '</div>'
        + '</div>';

  // Alight + walk to dest
  html += '<div class="journey-step">'
        +   '<span class="journey-icon end">'+ic('flag')+'</span>'
        +   '<span class="journey-time" id="trip-walk-alight-time">~'+walkFromMins+' '+t('min')+'</span>'
        +   '<div><span class="journey-stop-name">'+esc(m.alight.stopName)+'</span> <span class="journey-stop-id">#'+m.alight.stopId+'</span>'
        +   '<div class="journey-detail" id="trip-walk-alight-detail">'+t('walkAlightDetail',{dist:fmtDist(m.walkA),mins:walkFromMins})+'</div>'
        +   '</div>'
        + '</div>';

  html += '<div class="total-box">'
        +   '<span class="total-box-label">'+t('totalEst')+'</span>'
        +   '<span class="total-box-value" id="trip-total-value">~'+totalMins+' '+t('min')+'</span>'
        + '</div>';
  html += '</div>';

  // ── Incoming buses (live) ────────────────────────────────────────────────
  if (atStop.length || approaching.length) {
    html += '<div class="trip-section">';
    html += '<div class="trip-section-title">'+t('incomingBuses')+' <span class="p-live-badge">'+t('live')+'</span></div>';
    atStop.forEach(b => {
      html += '<div class="live-row"><div class="bus-dot dot-blue"></div>'
            + '<div class="live-main"><b>'+esc(b.busLabel||t('activeShort'))+'</b>'+(b.accessible ? accIc() : '')+'</div>'
            + '<span class="live-eta eta-at">'+t('busArrivedExcl')+'</span></div>';
    });
    approaching.slice(0, 4).forEach(b => {
      const dot = b.stopsAway <= 2 ? 'dot-blue' : b.stopsAway <= 5 ? 'dot-green' : 'dot-yellow';
      const col = b.stopsAway <= 2 ? 'eta-near' : b.stopsAway <= 5 ? 'eta-mid' : 'eta-far';
      const late = b.minsAway < walkToMins - REACH_GRACE_MIN;
      html += '<div class="live-row'+(late ? ' muted' : '')+'"><div class="bus-dot '+dot+'"></div>'
            + '<div class="live-main"><b>'+esc(b.busLabel||t('activeShort'))+'</b>'+(b.accessible ? accIc() : '')
            + '<div class="live-sub">'+t('stopsAwayText',{n:b.stopsAway})+'</div></div>'
            + '<span class="live-eta '+col+'">~'+Math.max(1, Math.round(b.minsAway))+' '+t('min')+'</span></div>';
    });
    html += '</div>';
  }

  // ── Scheduled times ──────────────────────────────────────────────────────
  if (nextTimes.length) {
    html += '<div class="trip-section">';
    html += '<div class="trip-section-title">'+t('schedTimes')+' <span class="sub">'+t('schedApprox')+'</span></div>';
    html += '<div class="dep-chips">';
    nextTimes.forEach((tm, i) => { html += '<span class="dep-chip'+(i===0?' next':'')+'">'+tm+'</span>'; });
    html += '</div></div>';
  }

  // ── Buses riding the route (between board and alight) ────────────────────
  if (onBoard.length) {
    html += '<div class="trip-section">';
    html += '<div class="trip-section-title">'+t('activeOnRoute')+'</div>';
    onBoard.forEach(b => {
      const rem = alightIdx - b.stopIdx;
      html += '<div class="live-row"><div class="bus-dot dot-orange"></div>'
            + '<div class="live-main"><b>'+esc(b.busLabel||t('activeShort'))+'</b>'
            + '<div class="live-sub">'+t('stopsLeft',{n:rem})+'</div></div>'
            + '<span class="live-eta eta-ride">~'+Math.max(1, Math.round(_liveMinsTo(stops, b, alightIdx, nowMins)))+' '+t('min')+'</span></div>';
    });
    html += '</div>';
  }

  // ── Stop timeline ────────────────────────────────────────────────────────────
  if (tripStops.length > 1) {
    // Live buses by the stop they last passed (timeline 🚌 markers).
    const busAtIdx = new Set(liveBuses.map(b => b.stopIdx));
    html += '<div class="trip-section">';
    html += '<div class="trip-section-title">'+t('routeStops')+'</div>';
    html += '<div class="tl"><div class="tl-line"></div>';
    tripStops.forEach((s, k) => {
      const isBoard  = s.stopId === m.board.stopId;
      const isAlight = s.stopId === m.alight.stopId;
      const hasBus   = busAtIdx.has(boardIdx + k);
      const dotCls   = isBoard ? 'board' : isAlight ? 'alight' : hasBus ? 'bus' : '';
      html += '<div class="tl-item">'
            +   '<div class="tl-dot '+dotCls+'"></div>'
            +   '<span class="tl-name">'+esc(s.stopName)+'</span>'
            +   '<span class="tl-id">#'+s.stopId+'</span>';
      if (isBoard)  html += ' <span class="tl-badge board">'+t('tlBoard')+'</span>';
      if (isAlight) html += ' <span class="tl-badge alight">'+t('tlAlight')+'</span>';
      if (hasBus) html += ' <span class="tl-badge bus">'+ic('bus')+'</span>';
      html += '</div>';
    });
    html += '</div></div>';
  }

  // ── Show in results panel ────────────────────────────────────────────────────
  const cont = document.getElementById('results');
  // Keep the reader's place across the live refresh re-render.
  const prevScroll = cont.firstElementChild?.scrollTop || 0;
  cont.innerHTML = '<div class="trip-detail">' + html + '</div>';
  if (skipMap && prevScroll) cont.firstElementChild.scrollTop = prevScroll;
  document.getElementById('stopPanel').style.display = 'none';
  cont.style.display = '';
}

// One line naming the nearest live bus heading to a leg's board stop.
function _legLiveLine(leg) {
  if (planningAhead() || !Array.isArray(leg.buses)) return '';
  const st = leg.path.busStopList || [], i = st.findIndex(s => s.stopId === leg.board.stopId);
  if (i < 0) return '';
  const here = leg.buses.find(b => b.onRoute && b.stopIdx === i && b.atStop);
  if (here) return '<div class="journey-detail live-near">'+ic('bus')+' '+esc(here.busLabel||t('activeShort'))+' · '+t('busArrivedExcl')+'</div>';
  const a = liveApproaching(st, leg.buses, i)[0];
  return a ? '<div class="journey-detail live-ok">'+ic('bus')+' '+t('busAwayDetail',{plate:esc(a.busLabel||t('activeShort')),n:a.stopsAway})+' · ~'+Math.max(1,Math.round(a.minsAway))+' '+t('min')+'</div>' : '';
}

function _showMultiLegTripDetail(m) {
  const h1 = (m.leg1.route.routeColor || 'aaaaaa').replace('#','').padStart(6,'0');
  const h2 = (m.leg2.route.routeColor || 'aaaaaa').replace('#','').padStart(6,'0');
  const walkBMins  = Math.max(1, Math.round(m.leg1.walkB / SETTINGS.walkSpeedMpm));
  const walkAMins  = Math.max(1, Math.round(m.leg2.walkA / SETTINGS.walkSpeedMpm));
  const xferMins   = m.leg2.transferWalkMins;
  // Snapshot for async OSRM correction — _updateTripWalk patches this card
  // once real road distances arrive for the three walking segments.
  window._tripWalks = {
    multi: true, ref: m,
    walkBMins, walkAMins, xferMins,
    leg1Wait: m.leg1.wait, leg2Wait: m.leg2.wait,
    leg1Ride: m.leg1.ride, leg2Ride: m.leg2.ride,
  };

  let html = '';
  // Header
  html += '<div class="trip-head">'
        +   '<button class="trip-back" onclick="closeTripDetail()">'+ic('chevron-left')+t('backToLines')+'</button>'
        +   '<span class="spacer"></span>'
        +   '<button class="trip-back share" title="'+t('shareTripTitle')+'" onclick="shareTrip()">'+ic('share','sm')+t('shareTripBtn')+'</button>'
        + '</div>'
        + '<div class="trip-head" style="border:0;padding:0;margin-bottom:16px">'
        +   '<span class="p-route-badge" style="background:#'+h1+';color:'+textOnHex(h1)+'">'+esc(m.leg1.path.displayRouteCode)+'</span>'
        +   '<span class="p-leg-arrow">'+ic('chevron-right')+'</span>'
        +   '<span class="p-route-badge" style="background:#'+h2+';color:'+textOnHex(h2)+'">'+esc(m.leg2.path.displayRouteCode)+'</span>'
        +   '<span class="p-multileg-badge">'+ic('transfer','sm')+t('oneTransfer')+'</span>'
        +   '<span class="spacer"></span>'
        +   '<span class="p-route-eta">~'+m._eta+' '+t('min')+'</span>'
        + '</div>';

  // Arrive-by: concrete clock times instead of the "from now" wait framing.
  if (m._leaveAt != null) {
    html += '<div class="trip-leave">'+ic('clock','sm')
          + t('leaveAtArriveAt',{leave:_fmtSched(m._leaveAt),arrive:_fmtSched(m._arriveAt)}) + '</div>';
  }

  // Start guided trip
  html += !canStartGuidedTrip(m)
    ? '<p class="guided-start-hint">'+t('startTripPlanAhead')+'</p>'
    : '<button class="guided-start-btn" onclick="startGuidedTrip()">'+ic('navigation')+t('startTrip')+'</button>';

  // Journey summary
  html += '<div class="trip-section">';
  html += '<div class="trip-section-title">'+t('journeySummary')+'</div>';

  // 1. Walk to board
  html += '<div class="journey-step">'
        +   '<span class="journey-icon">'+ic('walk')+'</span>'
        +   '<div>'
        +     '<div class="journey-main" id="ml-leg1-board-main">'+t('mlWalk',{mins:walkBMins,dist:fmtDist(m.leg1.walkB)})+'</div>'
        +     '<div class="journey-detail">'+t('mlBoard',{stop:esc(m.leg1.board.stopName)})+'</div>'
        +   '</div>'
        + '</div>';

  // 2. Leg 1 ride
  html += '<div class="journey-step">'
        +   '<span class="journey-icon badge"><span class="p-route-badge" style="background:#'+h1+';color:'+textOnHex(h1)+'">'+esc(m.leg1.path.displayRouteCode)+'</span></span>'
        +   '<div>'
        +     '<div class="journey-main">'+t('mlLeg1Main',{wait:m.leg1.wait,ride:m.leg1.ride})
        +       (m.leg1._live ? ' <span class="p-live-badge" title="'+t('liveTitle')+'">'+t('live')+'</span>' : '')+'</div>'
        +     '<div class="journey-detail">'+t('mlLegDetail',{sc:m.leg1.sc,from:esc(m.leg1.board.stopName),to:esc(m.leg1.alight.stopName)})+'</div>'
        +     _legLiveLine(m.leg1)
        +   '</div>'
        + '</div>';

  // 3. Aktarma
  html += '<div class="journey-step">'
        +   '<span class="journey-icon xfer">'+ic('transfer')+'</span>'
        +   '<div>'
        +     '<div class="journey-main">'+t('xferTitle',{stop:esc(m.leg1.alight.stopName)})
        +       (m.leg2.transferWalkM > 0 ? '' : t('sameStopShort'))+'</div>'
        +     '<div class="journey-detail" id="ml-transfer-detail">'
        +       (m.leg2.transferWalkM > 0
                  ? t('mlXferWalk',{mins:xferMins,dist:fmtDist(m.leg2.transferWalkM)})
                  : '')
        +       t('mlWaitMin',{wait:m.leg2.wait})
        +     '</div>'
        +   '</div>'
        + '</div>';

  // 4. Leg 2 ride
  html += '<div class="journey-step">'
        +   '<span class="journey-icon badge"><span class="p-route-badge" style="background:#'+h2+';color:'+textOnHex(h2)+'">'+esc(m.leg2.path.displayRouteCode)+'</span></span>'
        +   '<div>'
        +     '<div class="journey-main">'+t('mlRideOnly',{ride:m.leg2.ride})+'</div>'
        +     '<div class="journey-detail">'+t('mlLegDetail',{sc:m.leg2.sc,from:esc(m.leg2.board.stopName),to:esc(m.leg2.alight.stopName)})+'</div>'
        +   '</div>'
        + '</div>';

  // 5. Walk to dest
  html += '<div class="journey-step">'
        +   '<span class="journey-icon">'+ic('walk')+'</span>'
        +   '<div>'
        +     '<div class="journey-main" id="ml-leg2-alight-main">'+t('mlWalk',{mins:walkAMins,dist:fmtDist(m.leg2.walkA)})+'</div>'
        +     '<div class="journey-detail">'+t('mlAlight',{stop:esc(m.leg2.alight.stopName)})+'</div>'
        +   '</div>'
        + '</div>';

  html += '</div>';

  const cont = document.getElementById('results');
  cont.innerHTML = '<div class="trip-detail">' + html + '</div>';
  document.getElementById('stopPanel').style.display = 'none';
  cont.style.display = '';
}

function closeTripDetail() {
  tripMatch = null;
  renderPlannerResults(currentMatches);
  if (selectedMatch) {
    // Re-highlight active card — match by code(s) depending on direct vs multi-leg.
    [...document.getElementById('results').querySelectorAll('.p-route-card')].find(c => {
      const badges = c.querySelectorAll('.p-route-badge');
      if (selectedMatch.isMultiLeg) {
        return badges.length === 2
            && badges[0].textContent === selectedMatch.leg1.path.displayRouteCode
            && badges[1].textContent === selectedMatch.leg2.path.displayRouteCode;
      }
      return badges[0]?.textContent === selectedMatch.path.displayRouteCode;
    })?.classList.add('active');
  }
}

// ════════════════════════════════════════════════════════════════════════════
//  GUIDED "START TRIP" — step through the trip ONE segment at a time.
//  On start it wipes the planner overview and draws into its OWN layer group.
//  Each step clears that group and draws ONLY the current segment: the walk you
//  are on, OR the board→alight portion of the bus ride — never the whole route
//  or the other walks. So during a walk step there is NO bus line, and during a
//  ride step there are NO walk lines. Nothing else is ever on the map.
// ════════════════════════════════════════════════════════════════════════════



// ── Start / stop ──
function startGuidedTrip(m) {
  m = m || tripMatch;
  if (!m || !originClick || !destClick || !window._map) return;
  if (!canStartGuidedTrip(m)) { setHint(t('startTripPlanAhead'), true); return; }
  guided = { active: true, m, steps: buildGuidedSteps(m, { lat: originClick.lat, lng: originClick.lng }, { lat: destClick.lat, lng: destClick.lng }, { walkSpeedMpm: SETTINGS.walkSpeedMpm }), idx: 0, group: L.layerGroup().addTo(window._map), timer: null, wakeLock: null, userPanned: false };

  // CLEAN SLATE: wipe the planner overview (full route line + every walk) so the
  // map shows ONLY base tiles + the live dot + our group. Bump the planner's gen
  // so any in-flight overview walk fetch aborts instead of re-adding a line, and
  // stop the trip-detail refresh timer. From here, guided draws only the current segment.
  if (refreshTimer) { clearInterval(refreshTimer); refreshTimer = null; }
  _msReset();
  guidedWipeMap();

  document.body.classList.add('guided-active');
  window._map.invalidateSize();
  if (!_guidedPanHook) {
    _guidedPanHook = true;
    window._map.on('dragstart', () => { if (guided.active) { guided.userPanned = true; document.getElementById('guided-recenter')?.classList.add('show'); } });
  }
  startLiveLocation();
  guidedWakeLock();
  guided.timer = setInterval(guidedTick, LIVE_REFRESH_MS);
  guidedEnterStep();
}

function endGuidedTrip(returnToDetail = true) {
  const m = guided.m;
  if (guided.timer) clearInterval(guided.timer);
  try { guided.wakeLock?.release(); } catch {}
  try { guided.group && window._map.removeLayer(guided.group); } catch {}
  guided.active = false; guided.timer = null; guided.wakeLock = null; guided.group = null;
  document.body.classList.remove('guided-active');
  document.getElementById('guided-recenter')?.classList.remove('show');
  const b = document.getElementById('guided-banner'); if (b) b.innerHTML = '';
  if (window._map) {
    window._map.invalidateSize();
    try { originMarker && originMarker.addTo(window._map); } catch {}
    try { destMarker && destMarker.addTo(window._map); } catch {}
  }
  if (returnToDetail && m) {
    // Exit to the trip LIST with a CLEAN map. Do NOT auto-redraw the full trip
    // overview — for a transfer it draws both entire bus lines + three walks,
    // which looked like a mess on End. The user can re-tap a card to see it.
    clearDrawn(); clearBuses(); hideNetworkStops();
    tripMatch = null; selectedMatch = null;
    if (typeof renderPlannerResults === 'function' && currentMatches && currentMatches.length) {
      renderPlannerResults(currentMatches);
      _startPlannerTimer();
    }
  }
}

// ── Step transitions ──
function guidedEnterStep() {
  if (!guided.active) return;
  const step = guided.steps[guided.idx];
  guided.userPanned = false;
  guided._track = null;      // reset adaptive per-stop pace for the new step
  document.getElementById('guided-recenter')?.classList.remove('show');
  drawGuidedStep(step);      // clears the group, draws ONLY this segment
  step._alerted = false;     // before the banner: it may already sound the alert
  guidedRenderBanner();
  if (step.type === 'ARRIVED') { guidedAlert(); return; }
  if (step.type === 'WAIT' || step.type === 'RIDE') guidedTick();
  // Arm auto-advance only if we're NOT already inside this step's arrival zone,
  // so a Back (or Next) into a step we're physically at/past waits for a fresh
  // crossing instead of instantly re-advancing.
  guided._armed = lastUserPos ? !guidedStepMet(step, lastUserPos) : true;
  if (lastUserPos) onGuidedPosition(lastUserPos.lat, lastUserPos.lng);
}
function guidedAdvance() {
  if (!guided.active || guided.idx >= guided.steps.length - 1) return;
  guided.idx++; guidedEnterStep();
}
function guidedBack() {
  if (!guided.active || guided.idx <= 0) return;
  guided.idx--; guidedEnterStep();
}
function onGuidedPosition(lat, lng) {
  if (!guided.active) return;
  const pos = { lat, lng }, step = guided.steps[guided.idx];
  if (!guided.userPanned && window._map) window._map.panTo([lat, lng], { animate: true, duration: 0.6 });
  if (step.type === 'ARRIVED') return;
  // Edge-triggered auto-advance: fire only when the arrival condition NEWLY
  // becomes true after being false during this step (guided._armed). Standing
  // inside the zone on entry — e.g. after pressing Back into a step you're
  // already at/past — must not bounce you straight forward again.
  const met = guidedStepMet(step, pos);
  if (!met) guided._armed = true;
  else if (guided._armed) { guidedAdvance(); return; }
  guidedRenderBanner();   // refresh live ETA as they move
}
// Every LIVE_REFRESH_MS: refresh the banner's countdown and ETA, and on a
// wait or ride step the live buses of that line (drawn on the map; a bus
// reaching your stop sounds the alert once).
async function guidedTick() {
  if (!guided.active) return;
  const step = guided.steps[guided.idx];
  if (step.type === 'ARRIVED') return;
  if ((step.type === 'WAIT' || step.type === 'RIDE') && liveEnabled() && !guided.fetching) {
    guided.fetching = true;
    try {
      const [buses] = await liveFor([step.path]);
      if (!guided.active || step !== guided.steps[guided.idx]) return;
      step.buses = buses || undefined;
      guidedDrawBuses(step);
      const bi = step.stops.findIndex(s => s.stopId === step.boardId);
      if (step.type === 'WAIT' && buses && bi >= 0 && !step._busAlerted
          && buses.some(b => b.onRoute && b.stopIdx === bi && b.atStop)) { step._busAlerted = true; guidedAlert(); }
    } catch {} finally { guided.fetching = false; }
  }
  if (guided.active && step === guided.steps[guided.idx]) guidedRenderBanner();
}
// The current segment's live buses, in guided.group (replaced every tick).
function guidedDrawBuses(step) {
  if (!guided.group) return;
  const old = [];
  guided.group.eachLayer(l => { if (l.options && l.options._gbus) old.push(l); });
  old.forEach(l => guided.group.removeLayer(l));
  const hex = (step.route && step.route.routeColor || 'f59e0b').replace('#', '').padStart(6, '0');
  // Riding: the bus you are on is where your GPS dot is; its live position
  // lags behind (it is seconds old), so it is not drawn.
  const mine = step.type === 'RIDE' ? _gRideIdx(step).mine : null;
  for (const b of (step.buses || [])) {
    if (!b.onRoute || !isFinite(b.lat) || !isFinite(b.lng) || b === mine) continue;
    guided.group.addLayer(L.marker([b.lat, b.lng], { icon: mkBusIcon(hex, busHeading(b, step.stops), b.busLabel || ''), zIndexOffset: 2000, _gbus: true })
      .bindPopup(busPopup(b, step.path.displayRouteCode, step.stops)));
  }
}
// The soonest live bus you can catch at a wait step's board stop:
// { mins, bus, here } or null (live off/unknown, or none catchable).
function _gLiveWait(step) {
  if (!Array.isArray(step.buses)) return null;
  const bi = step.stops.findIndex(s => s.stopId === step.boardId);
  if (bi < 0) return null;
  const here = step.buses.find(b => b.onRoute && b.stopIdx === bi && b.atStop);
  if (here) return { mins: 0, bus: here, here: true };
  const a = liveApproaching(step.stops, step.buses, bi)[0];
  return a ? { mins: Math.max(0, a.minsAway), bus: a, here: false } : null;
}

// Strip the map down to base tiles + live dot + our (empty) group. Bumps the
// planner's draw-gen so any in-flight overview walk fetch aborts. Run at start
// AND before every step, because the planner overview keeps creeping back onto
// the map (async walk routes, etc.) — re-wiping each step keeps guided clean.
function guidedWipeMap() {
  if (!window._map) return;
  selectPlannerMatch._gen = (selectPlannerMatch._gen || 0) + 1;
  // Collect first, THEN remove — removing during eachLayer skips entries.
  const toWipe = [];
  window._map.eachLayer(l => {
    if (l instanceof L.TileLayer || l === _liveMarker || l === _liveCircle || l === guided.group) return;
    if (guided.group && guided.group.hasLayer && guided.group.hasLayer(l)) return;
    toWipe.push(l);
  });
  toWipe.forEach(l => { try { window._map.removeLayer(l); } catch {} });
  // This wipe removes the search pin along with everything else, so it owns
  // forgetting it too — otherwise _msMarker keeps pointing at a layer that is no
  // longer on the map, and the card stays open offering to route to it. Every
  // future map-clearing path gets this for free instead of having to remember.
  closeSearchPlace();
  drawnLayers.length = 0; busMarkers.length = 0; hideNetworkStops();
}
function drawGuidedStep(step) {
  if (!guided.group) return;
  guided.group.clearLayers();
  guidedWipeMap();   // remove any overview that crept back since the last step
  const add = l => { guided.group.addLayer(l); return l; };
  const C = s => s ? [parseFloat(s.lat), parseFloat(s.lng)] : null;
  const fit = pts => {
    const valid = pts.filter(Boolean);
    if (!valid.length) return;
    const b = L.latLngBounds(valid);
    if (lastUserPos) b.extend([lastUserPos.lat, lastUserPos.lng]);
    if (b.isValid()) window._map.fitBounds(b, { padding: [55, 55], maxZoom: 16 });
  };
  if (step.type === 'WALK' || step.type === 'TRANSFER') {
    const a = step.from, b = step.to;
    const col = step.type === 'TRANSFER' ? '#f59e0b' : '#2563eb';
    // Straight dashed line first (instant), then swap in the real Valhalla
    // walking route — same road-following geometry the normal trip view uses.
    const line = add(L.polyline([[a.lat, a.lng], [b.lat, b.lng]], { color: col, weight: 5, opacity: .9, dashArray: '8,8' }));
    if (step.toStop) add(L.marker([b.lat, b.lng], { icon: mkStopIcon(col, 14) }).bindTooltip(ic('stop') + esc(step.toStop.stopName), { permanent: true, direction: 'top', offset: [0, -10] }));
    else add(L.marker([b.lat, b.lng], { icon: mkPinIcon('#16a34a') }));
    const applyRoute = coords => {
      if (!coords || coords.length < 2) return;
      if (guided.active && guided.steps[guided.idx] === step && guided.group && guided.group.hasLayer(line)) {
        line.setLatLngs(coords); line.setStyle({ dashArray: null });
        fit(coords);
      }
    };
    if (step.coords) { applyRoute(step.coords); fit([[a.lat, a.lng], [b.lat, b.lng]]); }
    else {
      fit([[a.lat, a.lng], [b.lat, b.lng]]);
      fetchWalkingRoute(a, b).then(rt => { if (rt && rt.coords) { step.coords = rt.coords; applyRoute(rt.coords); } }).catch(() => {});
    }
  } else if (step.type === 'WAIT') {
    const p = C(step.boardStop);
    add(L.marker(p, { icon: mkStopIcon('#2563eb', 15) }).bindTooltip(ic('stop') + esc(step.boardStop.stopName), { permanent: true, direction: 'top', offset: [0, -10] }));
    fit([p]);
  } else if (step.type === 'RIDE') {
    const slice = routeSliceCoords(step.path.pointList || [], step.boardStop, step.alightStop);
    if (slice.length > 1) add(L.polyline(slice, { color: '#f59e0b', weight: 6, opacity: .95 }));
    const bp = C(step.boardStop), ap = C(step.alightStop);
    // Intermediate stops along the ride (board → alight), like the planner shows.
    const bi = step.stops.findIndex(s => s.stopId === step.boardId);
    const ai = step.stops.findIndex(s => s.stopId === step.alightId);
    if (bi >= 0 && ai > bi) {
      for (let i = bi + 1; i < ai; i++) {
        const s = step.stops[i];
        add(L.circleMarker([parseFloat(s.lat), parseFloat(s.lng)], { radius: 4, color: '#f59e0b', weight: 2, fillColor: '#ffffff', fillOpacity: 1 })
          .bindTooltip(esc(s.stopName), { direction: 'top' }));
      }
    }
    add(L.marker(bp, { icon: mkStopIcon('#2563eb', 13) }).bindTooltip(ic('bus') + esc(step.boardStop.stopName), { direction: 'top' }));
    add(L.marker(ap, { icon: mkStopIcon('#16a34a', 15) }).bindTooltip(ic('flag') + esc(step.alightStop.stopName), { permanent: true, direction: 'top', offset: [0, -10] }));
    fit(slice.length ? slice : [bp, ap]);
  } else if (step.type === 'ARRIVED') {
    if (destClick) { add(L.marker([destClick.lat, destClick.lng], { icon: mkPinIcon('#16a34a') })); window._map.setView([destClick.lat, destClick.lng], 16); }
  }
}

// The trips of a path's timetable that call at the board stop and stay on to
// the alight stop, by path-origin minute (core schedTripsForPath).
function _tripsAt(path, boardId, alightId) {
  const stops = path.busStopList || [];
  const bi = stops.findIndex(s => s.stopId === boardId), ai = stops.findIndex(s => s.stopId === alightId);
  const trips = schedTripsForPath(findSchedEntry(getActiveRoutes(), path.displayRouteCode), path);
  return bi < 0 ? trips : trips.filter(trip => trip.start <= bi && Math.max(bi, ai) <= trip.end);
}

// ── Live, adaptive ETA ──────────────────────────────────────────────────────
// Scheduled trips for a leg: those that call at its board stop and stay on to
// its alight stop, by path-origin minute. A trip's `mins` plus the travel time
// to the board stop is when it calls there; `time` is its printed departure.
function _gSchedTimes(step) {
  return _tripsAt(step.path, step.boardId, step.alightId);
}
// Minutes to wait for the next scheduled bus at the board stop, given you're
// there at fromMin (clock minutes). Wraps to tomorrow if all buses have gone.
function _gSchedWait(step, fromMin) {
  const trips = _gSchedTimes(step);
  if (!trips.length) return { mins: 20, time: null };
  const travel = _travelToStopMins(step.stops.find(s => s.stopId === step.boardId) || step.boardStop, fromMin);
  for (const trip of trips) { const bm = trip.mins + travel; if (bm >= fromMin) return { mins: bm - fromMin, time: trip.time }; }
  return { mins: trips[0].mins + travel + 1440 - fromMin, time: trips[0].time };
}
// Adaptive pace: observed minutes-per-stop (EWMA) plus any "overage" if we've
// been stuck on the current stop longer than expected (bus late / slow leg).
// Seeded with the leg's expected pace. Tracking is per-step (reset in
// guidedEnterStep); curIdx is a route index.
function _gPace(curIdx, base = MINS_PER_STOP) {
  const now = Date.now();
  let tr = guided._track;
  if (!tr) { tr = guided._track = { idx: curIdx, t: now, perStop: base }; }
  if (curIdx > tr.idx) {
    const dt = (now - tr.t) / 60000, adv = curIdx - tr.idx;
    const obs = Math.max(base * 0.4, Math.min(base * 4, dt / adv));
    tr.perStop = tr.perStop * 0.5 + obs * 0.5; tr.idx = curIdx; tr.t = now;
  } else if (curIdx < tr.idx) { tr.idx = curIdx; tr.t = now; }   // resync on GPS jitter
  const overage = Math.max(0, (now - tr.t) / 60000 - tr.perStop);
  return { perStop: tr.perStop, overage };
}
// Where the rider is on the ride, measured like a live bus: the stop they
// are at or last passed (`cur`), how far on to the next (`frac`), and the
// live bus they are on (`mine`, null = not known).
function _gRideIdx(step) {
  const bi = step.stops.findIndex(s => s.stopId === step.boardId);
  const ai = step.stops.findIndex(s => s.stopId === step.alightId);
  const pos = lastUserPos && bi >= 0 && ai >= bi ? ridePosition(step.path, lastUserPos, bi, ai) : null;
  const mine = pos?.onRoute ? rideBus(step.buses, pos.along, step._myBusId) : null;
  if (mine) step._myBusId = mine.id;
  return { bi, ai, cur: pos ? pos.idx : bi, frac: pos ? pos.frac : 0, atStop: !!pos?.atStop, mine };
}
// Total remaining minutes to the destination from the CURRENT step onward.
// The current ride uses GPS pace (grows when a leg drags); waits come from the
// schedule; downstream steps use stored estimates. Recomputed every render/tick.
function guidedETA() {
  if (!guided.active) return null;
  const nowMin = _schedNow();   // service-day frame; arrival clock below folds back via %1440
  let total = 0;
  for (let j = guided.idx; j < guided.steps.length; j++) {
    const s = guided.steps[j], cur = j === guided.idx;
    if (s.type === 'WALK' || s.type === 'TRANSFER') {
      if (cur && lastUserPos && s.to) total += haversine(lastUserPos.lat, lastUserPos.lng, s.to.lat, s.to.lng) / SETTINGS.walkSpeedMpm;
      else total += s.walkMins || 0;
    } else if (s.type === 'WAIT') {
      // Live only lowers the wait (never past the timetable's next bus).
      const sched = Math.max(0, _gSchedWait(s, nowMin + total).mins), lv = cur ? _gLiveWait(s) : null;
      total += lv && lv.mins < sched ? lv.mins : sched;
    } else if (s.type === 'RIDE') {
      if (cur) {
        const r = _gRideIdx(s), pace = _gPace(r.cur, (s.rideMins || 0) / Math.max(1, r.ai - r.bi) || MINS_PER_STOP);
        total += Math.max(0, r.ai - r.cur - r.frac) * pace.perStop + pace.overage;
      }
      else total += s.rideMins || 0;
    }
  }
  total = Math.max(0, Math.round(total));
  return { mins: total, time: _fmtSched(nowMin + total) };
}
// HTML for the always-on ETA line in the banner.
function guidedEtaHtml() {
  const e = guidedETA();
  if (!e) return '';
  if (e.mins <= 1) return '<div class="g-eta due"><span class="lbl">' + t('navEtaTitle') + '</span><span class="val">' + t('navEtaNow') + '</span></div>';
  return '<div class="g-eta"><span class="lbl">' + t('navEtaTitle') + '</span><span class="val">' + t('navEtaArrive', { time: e.time, mins: e.mins }) + '</span></div>';
}
// WAIT detail: live buses heading here, then the scheduled departures.
function guidedWaitDetail(step) {
  let html = '';
  const bi = step.stops.findIndex(s => s.stopId === step.boardId);
  if (Array.isArray(step.buses) && bi >= 0) {
    const here = step.buses.filter(b => b.onRoute && b.stopIdx === bi && b.atStop);
    const appr = liveApproaching(step.stops, step.buses, bi).slice(0, 4);
    if (here.length || appr.length) {
      html += '<div class="trip-section"><div class="trip-section-title">' + t('incomingBuses') + ' <span class="p-live-badge">' + t('live') + '</span></div>';
      here.forEach(b => {
        html += '<div class="live-row"><div class="bus-dot dot-blue"></div>'
          + '<div class="live-main"><b>' + esc(b.busLabel || t('activeShort')) + '</b></div>'
          + '<span class="live-eta eta-at">' + t('busArrivedExcl') + '</span></div>';
      });
      appr.forEach(b => {
        html += '<div class="live-row"><div class="bus-dot ' + (b.stopsAway <= 2 ? 'dot-blue' : b.stopsAway <= 5 ? 'dot-green' : 'dot-yellow') + '"></div>'
          + '<div class="live-main"><b>' + esc(b.busLabel || t('activeShort')) + '</b>'
          + '<div class="live-sub">' + t('stopsAwayText', { n: b.stopsAway }) + '</div></div>'
          + '<span class="live-eta eta-mid">~' + Math.max(1, Math.round(b.minsAway)) + ' ' + t('min') + '</span></div>';
      });
      html += '</div>';
    }
  }
  const chips = _nextTimes(_gSchedTimes(step).map(trip => trip.time), 6);   // soonest 6 departures, wrap-aware
  if (chips.length) {
    html += '<div class="trip-section"><div class="trip-section-title">' + t('schedTimes') + ' <span class="sub">' + t('schedApprox') + '</span></div><div class="dep-chips">';
    chips.forEach((tm, i) => { html += '<span class="dep-chip' + (i === 0 ? ' next' : '') + '">' + tm + '</span>'; });
    html += '</div></div>';
  }
  return html;
}
// RIDE detail: the board→alight stop list, current stop highlighted.
function guidedRideDetail(step) {
  const { bi, ai, cur, mine } = _gRideIdx(step);
  if (bi < 0 || ai <= bi) return '';
  // Your own bus is marked where you are; the others where live puts them.
  const busAt = new Set((step.buses || []).filter(b => b.onRoute && b !== mine).map(b => b.stopIdx));
  if (mine) busAt.add(cur);
  let html = '<div class="trip-section"><div class="trip-section-title">' + t('routeStops') + '</div><div class="tl"><div class="tl-line"></div>';
  for (let i = bi; i <= ai; i++) {
    const s = step.stops[i];
    const isBoard = i === bi, isAlight = i === ai, isCur = i === cur, hasBus = busAt.has(i);
    const dotCls = isBoard ? 'board' : isAlight ? 'alight' : isCur ? 'cur' : hasBus ? 'bus' : '';
    html += '<div class="tl-item' + (isCur ? ' cur' : '') + '"><div class="tl-dot ' + dotCls + '"></div>'
      + '<span class="tl-name">' + esc(s.stopName) + '</span><span class="tl-id">#' + s.stopId + '</span>';
    if (isBoard) html += ' <span class="tl-badge board">' + t('tlBoard') + '</span>';
    if (isAlight) html += ' <span class="tl-badge alight">' + t('tlAlight') + '</span>';
    if (hasBus && !isBoard && !isAlight) html += ' <span class="tl-badge bus">' + ic('bus') + '</span>';
    html += '</div>';
  }
  return html + '</div></div>';
}

// ── Banner ──
function guidedWaitText(step) {
  const lv = _gLiveWait(step);
  if (lv && lv.here) return t('navBusHere');
  if (lv) return t('navBusApproaching', { n: lv.bus.stopsAway }) + ' · ~' + Math.max(1, Math.round(lv.mins)) + ' ' + t('min');
  const now = _schedNow();   // service-day frame, matches the trips' minutes
  const travel = _travelToStopMins(step.stops.find(s => s.stopId === step.boardId) || step.boardStop, now);
  for (const trip of _gSchedTimes(step)) {
    const bm = trip.mins + travel;
    if (bm >= now) return t('navNextDep', { time: trip.time, mins: Math.max(0, Math.round(bm - now)) });
  }
  return t('navNoSchedule');
}
function guidedRideText(step) {
  if (!lastUserPos) return t('navOnBus');
  const { bi, ai, cur } = _gRideIdx(step);
  if (bi < 0 || ai < 0 || ai <= bi) return t('navOnBus');
  const left = Math.max(0, ai - cur);
  if (left <= 1 && !step._alerted) { step._alerted = true; guidedAlert(); }
  return left <= 1 ? t('navGetOffNow') : t('navStopsLeft', { n: left });
}
function guidedRenderBanner() {
  const el = document.getElementById('guided-banner');
  if (!el || !guided.active) return;
  const step = guided.steps[guided.idx];
  let icon = 'navigation', primary = '', secondary = '', actionLabel = t('navNext');
  if (step.type === 'WALK') {
    icon = 'walk'; primary = step.toStop ? t('navWalkTo', { stop: esc(step.toStop.stopName) }) : t('navWalkToDest');
    secondary = t('navWalkSecondary', { mins: step.walkMins }); actionLabel = t('navImHere');
  } else if (step.type === 'TRANSFER') {
    icon = 'transfer'; primary = step.sameStop ? t('navTransferSame', { stop: esc(step.toStop.stopName) }) : t('navTransferWalk', { stop: esc(step.toStop.stopName) });
    secondary = step.sameStop ? t('navTransferSameSub') : t('navWalkSecondary', { mins: step.walkMins }); actionLabel = t('navImHere');
  } else if (step.type === 'WAIT') {
    icon = 'hourglass'; primary = t('navWaitAt', { stop: esc(step.boardStop.stopName) }); secondary = guidedWaitText(step); actionLabel = t('navIBoarded');
  } else if (step.type === 'RIDE') {
    icon = 'bus'; primary = t('navRideTo', { stop: esc(step.alightStop.stopName) }); secondary = guidedRideText(step); actionLabel = t('navIGotOff');
  } else if (step.type === 'ARRIVED') {
    icon = 'check-circle'; primary = t('navArrivedTitle'); secondary = t('navArrivedSub');
  }
  const n = guided.steps.length;
  let dots = '';
  for (let i = 0; i < n; i++) dots += '<span class="g-pdot ' + (i < guided.idx ? 'done' : i === guided.idx ? 'cur' : '') + '"></span>';
  const arrived = step.type === 'ARRIVED';
  const etaLine = arrived ? '' : guidedEtaHtml();
  const detail = step.type === 'WAIT' ? guidedWaitDetail(step) : step.type === 'RIDE' ? guidedRideDetail(step) : '';
  const detailHtml = detail ? '<div class="g-detail">' + detail + '</div>' : '';
  // stopPropagation FIRST so the click can't reach the map even if the handler
  // detaches this button from the DOM (endGuidedTrip clears the banner) — see the
  // map click handler / endGuidedTrip for why Leaflet's flag-walk misses it.
  const backBtn = guided.idx > 0 ? '<button class="g-btn back" onclick="event.stopPropagation();guidedBack()">'+t('navBack')+'</button>' : '';
  const nextBtn = arrived ? '' : '<button class="g-btn primary" onclick="event.stopPropagation();guidedAdvance()">' + actionLabel + '</button>';
  const prevScroll = el.querySelector('.g-detail')?.scrollTop || 0;   // keep list position across live re-renders
  el.innerHTML =
    '<div class="g-top"><span class="g-icon' + (step.type === 'ARRIVED' ? ' done' : '') + '">' + ic(icon) + '</span>'
    + '<div class="g-instr"><div class="g-primary">' + primary + '</div><div class="g-secondary">' + secondary + '</div></div></div>'
    + etaLine
    + detailHtml
    + '<div class="g-progress">' + dots + '</div>'
    + '<div class="g-actions">' + backBtn + nextBtn + '<button class="g-btn end" onclick="event.stopPropagation();endGuidedTrip()">' + t('navEnd') + '</button></div>';
  if (prevScroll) { const d = el.querySelector('.g-detail'); if (d) d.scrollTop = prevScroll; }
}

// ── Alerts / wake lock / recenter ──
function guidedAlert() {
  try { if (navigator.vibrate) navigator.vibrate([130, 70, 130]); } catch {}
  const b = document.getElementById('guided-banner');
  if (b) { b.classList.remove('flash'); void b.offsetWidth; b.classList.add('flash'); }
}
async function guidedWakeLock() {
  try { if (navigator.wakeLock) guided.wakeLock = await navigator.wakeLock.request('screen'); } catch {}
}
document.addEventListener('visibilitychange', () => {
  if (guided.active && document.visibilityState === 'visible' && (!guided.wakeLock || guided.wakeLock.released)) guidedWakeLock();
});
// Back in the app: live positions refresh now, not at the next 15 s tick.
document.addEventListener('visibilitychange', () => {
  if (document.hidden || !liveEnabled()) return;
  if (trackedPaths.length && document.getElementById('scr-planner')?.classList.contains('active')) selectTrackPath(trackedPathIdx, true);
  else if (selectedMatch && !planningAhead()) refreshBuses();
  if (stopDetailId && document.getElementById('scr-stops')?.classList.contains('active')) _stopDetailRefresh?.();
});
function guidedRecenter() {
  guided.userPanned = false;
  document.getElementById('guided-recenter')?.classList.remove('show');
  if (lastUserPos && window._map) window._map.setView([lastUserPos.lat, lastUserPos.lng], Math.max(window._map.getZoom(), 16));
}

// ── Stops feature ─────────────────────────────────────────────────────────────
function openStopOnMap(stopId){const s=allStops.get(stopId);if(!s)return;clearSingleStopMarker();setMode('stops');window._map.setView([s.lat,s.lng],Math.max(window._map.getZoom(),16));showNearbyStops(s.lat,s.lng);}

// Show ONLY the picked stop on the map with a labelled marker — used by the
// Duraklar tab's "Haritada göster" so the user sees just their target stop
// instead of the 5-nearest cluster.
let _singleStopMarker = null;
function clearSingleStopMarker() {
  if (_singleStopMarker && window._map) { window._map.removeLayer(_singleStopMarker); _singleStopMarker = null; }
}
// The open stop is refreshed only while it is on screen.
function startStopRefresh() {
  stopRefreshTimer = setInterval(() => {
    if (openStopId && !document.hidden && document.getElementById('scr-planner')?.classList.contains('active')) openStop(openStopId, true);
  }, 15000);
}
function leaveStopView() {
  if (stopRefreshTimer) { clearInterval(stopRefreshTimer); stopRefreshTimer = null; }
  openStopId = null;
  clearSingleStopMarker();
}
function showSingleStopOnMap(stopId) {
  const s = allStops.get(stopId); if (!s) return;
  leaveStopView();
  setMode('stops');
  window._map.setView([s.lat, s.lng], Math.max(window._map.getZoom(), 17));
  renderNearbyList([{ ...s, meters: 0 }]);
  openStop(stopId);   // places the labelled marker
  startStopRefresh();
}
function showNearbyStops(lat,lng){
  leaveStopView();
  const nearby=[...allStops.values()].map(s=>({...s,meters:Math.round(haversine(lat,lng,s.lat,s.lng))})).sort((a,b)=>a.meters-b.meters).slice(0,5);
  setHint(t('nearbyCount',{name:(nearby[0]?.stopName||'?'),n:nearby.length}));
  renderNearbyList(nearby);if(nearby[0])openStop(nearby[0].stopId);
  startStopRefresh();
}
function renderNearbyList(stops){
  const panel=document.getElementById('stopPanel');
  panel.innerHTML='<button class="track-back" onclick="resetPlanner()">'+ic('chevron-left')+t('trackBack')+'</button>'
    +'<div class="result-header">'+t('nearbyStopsTitle')+'</div>';
  for(const s of stops){
    const routes=stopToRoutes.get(s.stopId)||[];
    const rn=[...new Set(routes.map(r=>r.routeCode))].join(', ')||'—';
    const div=document.createElement('div');div.className='nearby-stop';div.dataset.stopId=s.stopId;
    div.innerHTML='<div class="ns-header"><span class="ns-dist">'+s.meters+'m</span><div><div class="ns-name">'+esc(s.stopName)+' <span class="ns-id">#'+s.stopId+'</span></div><div class="ns-tags">'+esc(rn)+'</div></div></div>'
      +'<div class="ns-body" id="sb-'+s.stopId+'">'
      +  '<div class="ns-actions">'
      +    '<button class="ns-view-btn ns-go-btn" onclick="event.stopPropagation();useStopAs(\''+s.stopId+'\',\'dest\')">'+ic('flag','sm')+t('goToStop')+'</button>'
      +    '<button class="ns-view-btn" onclick="event.stopPropagation();useStopAs(\''+s.stopId+'\',\'origin\')">'+ic('pin','sm')+t('fromStop')+'</button>'
      +    '<button class="ns-view-btn" onclick="event.stopPropagation();viewStopInDuraklar(\''+s.stopId+'\')">'+ic('stop','sm')+t('openInDuraklar')+'</button>'
      +  '</div>'
      +  '<div class="ns-buses"><span class="loading-spin"></span>'+t('loadingShort')+'</div>'
      +'</div>';
    div.onclick=()=>openStop(s.stopId);panel.appendChild(div);
  }
}
function openStop(stopId,silent){
  document.querySelectorAll('.nearby-stop').forEach(el=>el.classList.toggle('open',el.dataset.stopId===stopId));
  openStopId=stopId;
  // Move/refresh the labelled marker so the active stop is always visually
  // distinguished on the map. Same behaviour whether arriving from a map
  // click (showNearbyStops) or a click in the nearby list.
  const s=allStops.get(stopId);
  if(s){
    clearSingleStopMarker();
    _singleStopMarker=L.marker([s.lat,s.lng],{icon:mkStopIcon('#f59e0b',14),zIndexOffset:1500})
      .bindTooltip(esc(s.stopName),{permanent:true,direction:'top',offset:[0,-10]})
      .addTo(window._map);
  }
  if(!silent){const b=document.querySelector('#sb-'+stopId+' .ns-buses');if(b)b.innerHTML='<span class="loading-spin"></span>'+t('loadingShort');}
  fetchStopBuses(stopId);
}
// "Buraya git" / "Buradan": leave the stop view (keeping any plan) and pick the
// stop as To / From; applyPoint plans as soon as both ends are set. Picking To
// with no From leaves the planner asking for From.
function useStopAs(stopId,which){
  const s=allStops.get(stopId);if(!s)return;
  if(mode==='stops')resetPlanner();
  applyPoint(s.lat,s.lng,which);
}
function viewStopInDuraklar(stopId){
  stopDetailId=stopId;
  pushRecentStop(stopId);
  showScreen('stops');
}
// Nearby stop card: each route direction's next bus here — live where a bus
// is on its way, else the timetable — soonest first.
function fetchStopBuses(stopId){
  const entries=stopToRoutes.get(stopId)||[];const seen=new Set();
  const uniq=entries.filter(e=>{const k=e.routeCode+':'+e.direction;if(seen.has(k))return false;seen.add(k);return true;});
  const rowsFor=lists=>uniq.map((e,i)=>({entry:e,st:stopRowStatus(e.routeCode,e.direction,stopId,lists?.[i])}))
    .sort((a,b)=>a.st.mins-b.st.mins);
  renderStopBuses(stopId,rowsFor(null));
  if(liveEnabled())liveFor(uniq.map(e=>pathOf(e.routeCode,e.direction))).then(lists=>renderStopBuses(stopId,rowsFor(lists)));
}
function renderStopBuses(stopId,rows){
  const body=document.querySelector('#sb-'+stopId+' .ns-buses');if(!body)return;
  if(!rows.length){body.innerHTML='<div class="no-bus">'+t('noLinesFound')+'</div>';return;}
  body.innerHTML=rows.map(({entry:e,st})=>{
    const hex=e.routeColor.replace('#','').padStart(6,'0');
    const badge='<span class="bus-badge" style="background:#'+hex+';color:'+textOnHex(hex)+'">'+esc(e.routeCode)+'</span>';
    const n=st.mins,dot=n>=99999?'dot-grey':n<=5?'dot-blue':n<=15?'dot-green':n<=30?'dot-yellow':'dot-orange';
    return '<div class="bus-row">'+badge+'<div class="bus-info"><div>'+esc(e.headSign)+'</div>'+(st.plate?'<div class="bus-dir">'+ic('bus','sm')+esc(st.plate)+'</div>':'')+'</div><div class="bus-dot '+dot+'"></div><span class="bus-away">'+esc(st.text)+'</span></div>';
  }).join('');
}

// ── Map place search ────────────────────────────────────────────────────────
// A search box over the map for places that are NOT bus stops: type "Troya
// Müzesi", "Migros", a street name — anything you'd search in Google Maps —
// jump the map there, then hand the point to the planner as origin/destination.
// Without this, reaching somewhere you can't already point at on the map was
// impossible: every pick came from a map tap.
//
// Sources, cheapest first: saved places (⭐ Yerlerim) and bus stops resolve
// locally (instant, works offline), then Photon — an OSM geocoder whose usage
// policy explicitly allows as-you-type querying. Nominatim is deliberately NOT
// used: its policy forbids autocomplete, which is exactly this UI.
//
// Every geocoder result is bbox-restricted to MAP_BOUNDS. Anything outside is
// unroutable anyway (applyPoint rejects it), so offering it would be a dead end.
const GEOCODE_URL              = 'https://photon.komoot.io/api/';
const GEOCODE_TIMEOUT_MS       = 7000;
const GEOCODE_LIMIT            = 8;
const GEOCODE_CACHE_MAX        = 60;
const GEOCODE_CACHE_MAX_AGE_MS = 30 * 24 * 3600 * 1000;   // POIs move rarely; a month is plenty
const MS_DEBOUNCE_MS           = 320;                     // one request per pause, not per keystroke
const RECENT_PLACES_MAX        = 5;

// Shape-checked, not just parse-checked: storage can hold anything (a stale key
// from another build, a half-written value). An object here would make
// `.length` undefined and `.filter` throw out of pickMapSearchRow, so selecting
// any result would leave no pin and no card.
let recentPlaces = (() => {
  try {
    const raw = JSON.parse(localStorage.getItem('bm_recent_places_v1') || '[]');
    if (!Array.isArray(raw)) return [];
    return raw.filter(r => r && typeof r.name === 'string' && isFinite(r.lat) && isFinite(r.lng))
              .slice(0, RECENT_PLACES_MAX);
  } catch { return []; }
})();
let _msRows   = [];      // flat, index-addressable list backing the dropdown (keyboard nav + onclick)
let _msSel    = -1;      // highlighted row, -1 = none
let _msTimer  = null;    // debounce handle
let _msGen    = 0;       // generation guard: a stale geocode answer must not paint over a newer query
let _msPlace  = null;    // the located place (card + marker), or null
let _msMarker = null;

// Emoji by OSM tag, so a result is recognisable before you read it. Null
// prototype on purpose: these keys come straight from the geocoder, and a
// feature tagged `constructor` or `toString` would otherwise resolve up the
// prototype chain to a function — truthy, so it becomes the icon, then reaches
// esc() and throws, blanking the entire dropdown.
const MS_EMOJI = Object.assign(Object.create(null), {
  supermarket:'🛒', convenience:'🛒', mall:'🛍', marketplace:'🛍', bakery:'🥖', butcher:'🥩',
  restaurant:'🍽', fast_food:'🍔', cafe:'☕', bar:'🍺', pub:'🍺', ice_cream:'🍦',
  hospital:'🏥', clinic:'🏥', doctors:'🏥', dentist:'🦷', pharmacy:'💊', veterinary:'🐾',
  school:'🏫', kindergarten:'🧸', college:'🎓', university:'🎓', library:'📚',
  bank:'🏦', atm:'🏧', post_office:'📮', police:'👮', fire_station:'🚒', townhall:'🏛',
  hotel:'🏨', hostel:'🛏', guest_house:'🛏', museum:'🏛', attraction:'📸', viewpoint:'🔭',
  park:'🌳', garden:'🌳', playground:'🛝', pitch:'⚽', stadium:'🏟', sports_hall:'🏀',
  sports_centre:'🏋', fitness_centre:'🏋', swimming_pool:'🏊', beach:'🏖', marina:'⛵',
  fuel:'⛽', parking:'🅿️', car_repair:'🔧', bus_station:'🚌', ferry_terminal:'⛴',
  aerodrome:'✈️', place_of_worship:'🕌', mosque:'🕌', theatre:'🎭', cinema:'🎬',
  hairdresser:'💈', laundry:'🧺', toilets:'🚻', drinking_water:'🚰',
  amenity:'📍', shop:'🛍', tourism:'📸', leisure:'🌳', highway:'🛣', building:'🏢', place:'📍',
});

function _msEl(id) { return document.getElementById(id); }
function _msBusy(on) { _msEl('map-search')?.classList.toggle('busy', !!on); }
function _msClose() {
  _msEl('ms-results')?.classList.remove('open');
  const input = _msEl('map-search-input');
  input?.setAttribute('aria-expanded', 'false');
  input?.removeAttribute('aria-activedescendant');
  _msSel = -1;
}

// Geocode answers are cached in localStorage, keyed by the exact query: a
// repeated search costs nothing and still resolves when the network is gone.
function _msCacheGet(q) {
  try {
    const e = JSON.parse(localStorage.getItem('bm_geocache_v1') || '{}')[q];
    if (e && Date.now() - e.ts < GEOCODE_CACHE_MAX_AGE_MS) return e.r;
  } catch {}
  return null;
}
function _msCachePut(q, r) {
  try {
    const store = JSON.parse(localStorage.getItem('bm_geocache_v1') || '{}');
    store[q] = { r, ts: Date.now() };
    _evictOldest(store, GEOCODE_CACHE_MAX);
    localStorage.setItem('bm_geocache_v1', JSON.stringify(store));
  } catch {}
}

// One Photon feature → the flat shape the dropdown, card and marker all use.
function _msPlaceFrom(f) {
  const p = f?.properties || {}, c = f?.geometry?.coordinates;
  if (!c || c.length < 2) return null;
  const lng = +c[0], lat = +c[1];
  if (!isFinite(lat) || !isFinite(lng)) return null;
  const street = [p.street, p.housenumber].filter(Boolean).join(' ');
  const name = p.name || street || p.district || p.city || p.county;
  if (!name) return null;
  // Context line: the street (only when the name isn't already the street), then
  // neighbourhood/town — enough to tell two same-named shops apart.
  const detail = [...new Set([p.name ? street : '', p.district, p.city].filter(v => v && v !== name))].slice(0, 2).join(' · ');
  return { kind: 'place', name, detail, lat, lng, icon: MS_EMOJI[p.osm_value] || MS_EMOJI[p.osm_key] || '📍' };
}

// Applied on the way OUT, never before caching: the cache holds what the
// geocoder said, and a rule shipped next month must take effect on answers
// cached this month — otherwise the ghost keeps appearing for exactly the people
// who already searched for it.
function _denyFilter(rows) {
  return placeDeny.length ? rows.filter(r => !_placeDenied(r.name, r.lat, r.lng)) : rows;
}

async function _geocodePlaces(q) {
  const cached = _msCacheGet(q);
  if (cached) return _denyFilter(cached);
  const [[sLat, wLng], [nLat, eLng]] = MAP_BOUNDS;
  const c = window._map ? window._map.getCenter() : { lat: (sLat + nLat) / 2, lng: (wLng + eLng) / 2 };
  const url = GEOCODE_URL + '?q=' + encodeURIComponent(q)
            + '&limit=' + GEOCODE_LIMIT
            + '&lat=' + c.lat.toFixed(4) + '&lon=' + c.lng.toFixed(4)   // bias: nearest matches first
            + '&bbox=' + [wLng, sLat, eLng, nLat].join(',');            // hard filter: Çanakkale only
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), GEOCODE_TIMEOUT_MS);
  let d;
  try {
    const r = await fetch(url, { signal: ctrl.signal });
    if (!r.ok) throw new Error('geocoder http ' + r.status);
    d = await r.json();
  } finally { clearTimeout(timer); }
  const seen = new Set(), out = [];
  for (const f of (d?.features || [])) {
    const pl = _msPlaceFrom(f);
    if (!pl) continue;
    // Re-check the box ourselves: bbox is the geocoder's promise, not ours.
    if (pl.lat < sLat || pl.lat > nLat || pl.lng < wLng || pl.lng > eLng) continue;
    const k = pl.name + '|' + pl.lat.toFixed(4) + ',' + pl.lng.toFixed(4);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(pl);
  }
  _msCachePut(q, out);
  return _denyFilter(out);
}

// ── Local place index (Overture Maps) ───────────────────────────────────────
// data/places.json is a static POI extract for the Çanakkale bbox, rebuilt
// monthly by GitHub Actions (scripts/build-places.mjs). It exists because the
// geocoder indexes OpenStreetMap, and OSM does not have most Turkish
// businesses: "Container Hall Çanakkale" — a real venue 129 m from ŞEHİTLER
// CAMİ — has ZERO matches in raw OSM across the whole bbox, while Overture
// carries it at 0.99 confidence (Overture merges Meta, Microsoft, Foursquare
// and AllThePlaces listings on top of OSM). Being static, it also makes POI
// search work offline, which no live geocoder can.
//
// Loaded lazily on the first search interaction, so it costs the map nothing at
// startup, and cached by the service worker like the other data files.
const MS_PLACE_LOCAL = 6;    // local rows before the geocoder's are appended
const MS_PLACE_MAX   = 8;    // merged cap, so the dropdown stays scannable
let placeIndex = null;
let _placeIndexLoad = null;
// Corrections that must also apply to LIVE geocoder rows. Deleting a closed
// business from our index is only half the job: the same ghost is usually in
// OpenStreetMap too, and Photon would serve it right back. Shipped in
// places.json, sourced from the drop rules in data/places-overrides.json.
let placeDeny = [];
// Only for deny rules written before the build began emitting a resolved
// radius; current places.json files always carry their own nearM.
const DENY_RADIUS_FALLBACK_M = 400;

function _loadPlaceIndex() {
  if (placeIndex) return Promise.resolve(placeIndex);
  if (_placeIndexLoad) return _placeIndexLoad;
  _placeIndexLoad = fetch('./data/places.json')
    .then(r => { if (!r.ok) throw new Error('places http ' + r.status); return r.json(); })
    .then(d => {
      placeDeny = Array.isArray(d.deny) ? d.deny : [];
      return (placeIndex = (d.places || []).map(([name, cat, lat, lng, area]) => ({
        name, cat, lat, lng, area, fold: _foldTr(name),
      })));
    })
    .catch(() => {
      // Leave placeIndex null and drop the in-flight promise so the NEXT search
      // retries. Latching [] here would be permanent — [] is truthy, so every
      // later call short-circuits and all 6,400 POIs plus every deny rule stay
      // unavailable for the rest of the session, including after the network
      // returns, and including when downloadOfflineMap() warms the index over a
      // flaky connection before the user has searched even once.
      _placeIndexLoad = null;
      return [];
    });
  return _placeIndexLoad;
}

// Overture has ~2000 leaf categories, so match on substrings: that covers the
// long tail ("fast_food_restaurant", "seafood_restaurant" → 🍽) without a lookup
// table that would need revisiting every release. Order matters — the first
// pattern to match wins.
const PLACE_CAT_EMOJI = [
  [/pharmac|drugstore/,                                   '💊'],
  [/hospital|health|medical|dentist|clinic|doctor/,       '🏥'],
  [/school|education|university|college|kindergarten/,    '🎓'],
  [/librar/,                                              '📚'],
  [/bank|atm|financial|insurance/,                        '🏦'],
  [/hotel|hostel|motel|lodging|accommodation/,            '🏨'],
  [/museum|landmark|historical|monument|memorial/,        '🏛'],
  [/park$|park_|garden|forest|nature/,                    '🌳'],
  [/beach|marina|harbor|harbour/,                         '🏖'],
  [/gym|fitness|sport|stadium|athletic/,                  '🏋'],
  [/mosque|church|religio|worship|cemetery/,              '🕌'],
  [/gas_station|fuel|petrol|charging/,                    '⛽'],
  [/parking/,                                             '🅿️'],
  [/bus|transit|transport|taxi|airport|ferry|terminal/,   '🚌'],
  [/bakery|patisserie|dessert|ice_cream|pastry/,          '🥐'],
  [/cafe|coffee|tea_/,                                    '☕'],
  [/bar$|bar_|pub|nightlife|night_club|brewery|wine/,     '🍺'],
  [/restaurant|food|dining|kebab|pizzeria|steak/,         '🍽'],
  [/grocery|supermarket|market|deli|butcher|greengrocer/, '🛒'],
  [/hair|barber|beauty|spa|nail/,                         '💈'],
  [/shipping|cargo|courier|freight|logistics/,            '📦'],
  [/post_office|postal/,                                  '📮'],
  [/police|fire_station|government|municipal|court|post/,  '🏛'],
  [/car_|automotive|vehicle|tire|mechanic|repair/,        '🔧'],
  [/theatre|theater|cinema|entertainment|art/,            '🎭'],
  [/office|service|agency|contractor|consult|corporate/,  '🏢'],
  [/store|shop|retail|boutique|sales/,                    '🛍'],
];
function _placeEmoji(cat) {
  const c = (cat || '').toLowerCase();
  for (const [re, emoji] of PLACE_CAT_EMOJI) if (re.test(c)) return emoji;
  return '📍';
}
// Categories are ASCII English slugs, so plain-case the first letter — the
// Turkish locale would turn "ice_cream" into "İce cream".
function _placeCatLabel(cat) {
  if (!cat) return '';
  const s = cat.replace(/_/g, ' ');
  return s.charAt(0).toUpperCase() + s.slice(1);
}

// A deny rule kills a row by name, optionally scoped to one spot so a rule
// about a closed branch can't erase a live branch of the same chain.
function _placeDenied(name, lat, lng) {
  if (!placeDeny.length) return false;
  const f = _foldTr(name);
  for (const d of placeDeny) {
    if (_foldTr(d.name) !== f) continue;
    if (!Array.isArray(d.near)) return true;
    // `??`, not `||`: the build ships the resolved radius, and nearM 0 means
    // "this exact pin only" — `||` would silently widen that to 400 m and take
    // out a live branch of the same chain down the street.
    if (haversine(d.near[0], d.near[1], lat, lng) <= (d.nearM ?? DENY_RADIUS_FALLBACK_M)) return true;
  }
  return false;
}

function _searchPlaceIndex(foldedQ, limit) {
  if (!placeIndex?.length || !foldedQ) return [];
  // No early cut-off. The index is name-sorted, so capping the scan keeps the
  // first N matches ALPHABETICALLY and discards the ones that rank best: for
  // "market", every "Akçay Marketi" ahead of a shop actually called "Market
  // Yeri" would crowd it out before ranking ever ran. 6,400 substring scans are
  // sub-millisecond, so correctness is free here.
  const items = [];
  for (const p of placeIndex) {
    const i = p.fold.indexOf(foldedQ);
    if (i < 0) continue;
    // Name starts with the query > a word inside it does > matches anywhere.
    items.push({ p, rank: i === 0 ? 0 : p.fold[i - 1] === ' ' ? 1 : 2 });
  }
  // Shorter names win inside a rank: for "container", "Container Hall Çanakkale"
  // should beat "Kale Eko Yaşam Konteyner … San Tic Ltd Şti".
  items.sort((a, b) => a.rank - b.rank || a.p.name.length - b.p.name.length
                    || a.p.name.localeCompare(b.p.name, 'tr'));
  return items.slice(0, limit).map(({ p }) => ({
    kind: 'place', name: p.name, lat: p.lat, lng: p.lng, icon: _placeEmoji(p.cat),
    detail: [_placeCatLabel(p.cat), p.area].filter(Boolean).join(' · '),
  }));
}

// Local index first (instant, offline, POI-dense), geocoder after it (streets
// and addresses the POI extract has no concept of). A geocoder row naming the
// same place as a local one is dropped rather than shown twice.
function _mergePlaceResults(local, geocoded) {
  const out = local.slice();
  for (const g of geocoded) {
    const gf = _foldTr(g.name);
    if (out.some(l => _foldTr(l.name) === gf && haversine(l.lat, l.lng, g.lat, g.lng) < 200)) continue;
    out.push(g);
  }
  return out.slice(0, MS_PLACE_MAX);
}

function _msLocalMatches(q) {
  const f = _foldTr(q);
  // Saved places live in localStorage and owe nothing to stops.json, so they
  // must resolve before it loads — and when it fails outright, which is exactly
  // the offline case this feature advertises.
  const saved = bookmarks
    .filter(b => _foldTr(b.name).includes(f))
    .slice(0, 3)
    .map(b => ({ kind: 'saved', name: b.name, detail: '', lat: b.lat, lng: b.lng, icon: '⭐' }));
  const stops = (allStops?.size ? _searchStops(f, 5) : []).map(s => ({
    kind: 'stop', name: s.stopName, detail: '#' + s.stopId, lat: s.lat, lng: s.lng, stopId: s.stopId, icon: '🚏',
  }));
  return { saved, stops };
}

// role=option + a stable id per row: the input keeps focus (combobox pattern)
// and points at the highlighted row through aria-activedescendant, which is what
// makes the arrow keys audible to a screen reader instead of just moving a
// colour class nobody is told about.
function _msRowHtml(row, i) {
  return '<div class="ms-row" role="option" id="ms-opt-' + i + '" aria-selected="false"'
       +      ' onclick="event.stopPropagation();pickMapSearchRow(' + i + ')">'
       +   '<div class="ms-ico">' + (row.kind === 'stop' ? ic('stop') : row.kind === 'saved' ? ic('star') : esc(String(row.icon || '📍'))) + '</div>'
       +   '<div class="ms-txt">'
       +     '<div class="ms-name">' + esc(row.name) + '</div>'
       +     (row.detail ? '<div class="ms-sub">' + esc(row.detail) + '</div>' : '')
       +   '</div>'
       + '</div>';
}

// Paint the dropdown from a model of already-resolved sections. _msRows is
// rebuilt in render order, so a row index means the same thing to the onclick
// handler and to the arrow keys.
function _msRender(model) {
  const box = _msEl('ms-results');
  if (!box) return;
  _msRows = [];
  const parts = [];
  const push = (title, rows) => {
    if (!rows || !rows.length) return;
    parts.push('<div class="ms-sec">' + esc(title) + '</div>');
    for (const r of rows) { _msRows.push(r); parts.push(_msRowHtml(r, _msRows.length - 1)); }
  };
  push(t('msRecent'), model.recent);
  push(t('msSaved'),  model.saved);
  push(t('msStops'),  model.stops);
  push(t('msPlaces'), model.places);
  if (model.note) parts.push('<div class="ms-note">' + esc(model.note) + '</div>');
  if (!parts.length) { _msClose(); return; }
  box.innerHTML = parts.join('');
  box.classList.add('open');
  _msEl('map-search-input')?.setAttribute('aria-expanded', 'true');
  if (_msSel >= _msRows.length) _msSel = -1;
  _msPaintSel();
}

function _msPaintSel() {
  const rows = _msEl('ms-results')?.querySelectorAll('.ms-row') || [];
  rows.forEach((el, i) => {
    const on = i === _msSel;
    el.classList.toggle('sel', on);
    el.setAttribute('aria-selected', on ? 'true' : 'false');
  });
  const input = _msEl('map-search-input');
  if (_msSel >= 0) {
    rows[_msSel]?.scrollIntoView({ block: 'nearest' });
    input?.setAttribute('aria-activedescendant', 'ms-opt-' + _msSel);
  } else {
    input?.removeAttribute('aria-activedescendant');
  }
}

function _msShowRecent() {
  if (!recentPlaces.length) { _msClose(); return; }
  _msRender({ recent: recentPlaces });
}

function onMapSearchInput() {
  const q = (_msEl('map-search-input')?.value || '').trim();
  _msEl('map-search')?.classList.toggle('filled', !!q);
  _msSel = -1;
  clearTimeout(_msTimer);
  const gen = ++_msGen;   // invalidates any geocode still in flight
  if (!q) { _msBusy(false); _msShowRecent(); return; }

  // Everything local paints immediately — saved places, stops, and (once the
  // index has loaded) the Overture POIs. The geocoder only ever adds to them.
  const f = _foldTr(q);
  const { saved, stops } = _msLocalMatches(q);
  const indexAtPaint = placeIndex;
  const localAtPaint = _searchPlaceIndex(f, MS_PLACE_LOCAL);
  if (q.length < 2) { _msBusy(false); _msRender({ saved, stops, places: localAtPaint }); return; }
  _msRender({ saved, stops, places: localAtPaint, note: t('msSearching') });
  _msBusy(true);

  _msTimer = setTimeout(async () => {
    if (gen !== _msGen) return;
    await _loadPlaceIndex();      // first search only; instant every time after
    if (gen !== _msGen) return;
    // Re-scan only if the index actually arrived during the await; otherwise the
    // paint above already produced this exact array.
    const local = placeIndex === indexAtPaint ? localAtPaint : _searchPlaceIndex(f, MS_PLACE_LOCAL);
    let geocoded = null, failed = false;
    try { geocoded = await _geocodePlaces(q); } catch { failed = true; }
    if (gen !== _msGen) return;   // the user kept typing; that render owns the box now
    _msBusy(false);
    const places = _mergePlaceResults(local, geocoded || []);
    // A dead geocoder is only worth reporting when it left us with nothing —
    // with local hits on screen, a banner would just be noise.
    const note = (saved.length + stops.length + places.length) ? null
      : failed ? (navigator.onLine === false ? t('msOffline') : t('msFailed'))
      : t('msNoResult');
    _msRender({ saved, stops, places, note });
  }, MS_DEBOUNCE_MS);
}

function onMapSearchFocus() {
  _loadPlaceIndex();   // warm the index while they type the first letter
  const q = (_msEl('map-search-input')?.value || '').trim();
  if (q) onMapSearchInput();
  else _msShowRecent();
}

function onMapSearchKey(e) {
  const open = _msEl('ms-results')?.classList.contains('open');
  if (e.key === 'Escape') { _msClose(); _msEl('map-search-input')?.blur(); return; }
  if (e.key === 'Enter') {
    e.preventDefault();
    if (open && _msRows.length) pickMapSearchRow(_msSel >= 0 ? _msSel : 0);
    return;
  }
  if (!open || !_msRows.length) return;
  if (e.key === 'ArrowDown')    { e.preventDefault(); _msSel = (_msSel + 1) % _msRows.length; _msPaintSel(); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); _msSel = (_msSel <= 0 ? _msRows.length : _msSel) - 1; _msPaintSel(); }
}

function pickMapSearchRow(i) {
  const row = _msRows[i];
  if (!row) return;
  // Cancel the pending debounce AND bump the generation. Without this, the
  // geocode armed by the last keystroke lands about half a second after the
  // click and re-opens the dropdown over the result card, hiding its buttons.
  clearTimeout(_msTimer);
  _msTimer = null;
  _msGen++;
  _msBusy(false);
  const input = _msEl('map-search-input');
  if (input) { input.value = row.name; input.blur(); }
  _msEl('map-search')?.classList.add('filled');
  _msClose();
  _msRememberPlace(row);
  showSearchPlace(row);
}

function _msRememberPlace(row) {
  const e = { kind: row.kind, name: row.name, detail: row.detail, lat: row.lat, lng: row.lng, icon: row.icon };
  if (row.stopId) e.stopId = row.stopId;
  recentPlaces = [e, ...recentPlaces.filter(r => Math.abs(r.lat - e.lat) > 1e-6 || Math.abs(r.lng - e.lng) > 1e-6)]
                   .slice(0, RECENT_PLACES_MAX);
  try { localStorage.setItem('bm_recent_places_v1', JSON.stringify(recentPlaces)); } catch {}
}

// Fly to a located place: a purple pin (distinct from the blue origin / green
// destination pins) plus a card offering the two things you can do with it.
function showSearchPlace(place) {
  if (!window._map || !place) return;
  _msPlace = place;
  clearSearchMarker();
  _msMarker = L.marker([place.lat, place.lng], { icon: mkPinIcon('#a855f7'), zIndexOffset: 1400 })
    .bindTooltip(esc(place.name), { permanent: true, direction: 'top', offset: [0, -38] })
    .addTo(window._map);
  // On mobile the results panel can be covering the map — drop back to the map
  // so the place we just flew to is actually visible.
  if (_msEl('map')?.classList.contains('panel-full')) collapsePanel();
  window._map.setView([place.lat, place.lng], Math.max(window._map.getZoom(), 17));
  _renderPlaceCard();
}

// Every control in here stops propagation explicitly. Leaflet's
// disableClickPropagation is not enough: these handlers rewrite the card's
// innerHTML, which detaches the clicked button BEFORE the event finishes
// bubbling — so Leaflet's `_isClickDisabled` walk up from e.target no longer
// reaches #ms-card's guard flag, the map handles the click as its own, and the
// pin lands under the button instead of on the searched place.
function _renderPlaceCard() {
  const card = _msEl('ms-card');
  if (!card) return;
  const p = _msPlace;
  if (!p) { card.classList.remove('open'); card.innerHTML = ''; return; }
  const near = allStops.size ? nearestStop(p.lat, p.lng) : null;
  const sub = [
    p.detail ? esc(p.detail) : '',
    near?.stop ? esc(t('msNearest', { name: near.stop.stopName, dist: fmtDist(near.meters) })) : esc(t('msNoStopNear')),
  ].filter(Boolean).join('<br>');
  card.innerHTML =
      '<div class="msc-head">'
    +   '<div class="msc-name">' + esc(p.name) + '</div>'
    +   '<button class="msc-close" onclick="event.stopPropagation();closeSearchPlace()" title="' + esc(t('msClose')) + '">' + ic('x') + '</button>'
    + '</div>'
    + '<div class="msc-sub">' + sub + '</div>'
    + '<div class="msc-actions">'
    +   '<button class="msc-btn origin" onclick="event.stopPropagation();useSearchPlace(\'origin\')">' + ic('pin','sm') + t('msSetOrigin') + '</button>'
    +   '<button class="msc-btn dest" onclick="event.stopPropagation();useSearchPlace(\'dest\')">' + ic('flag','sm') + t('msSetDest') + '</button>'
    +   (p.stopId ? '<button class="msc-btn" onclick="event.stopPropagation();viewStopInDuraklar(\'' + p.stopId + '\')">' + ic('stop','sm') + t('msOpenStop') + '</button>' : '')
    + '</div>';
  card.classList.add('open');
}

// Hand the located place to the planner. The search pin goes away first so it
// doesn't sit on top of the origin/destination pin applyPoint is about to drop.
function useSearchPlace(which) {
  const p = _msPlace;
  if (!p) return;
  // In the stops browser the results panel is hidden, so a plan made from here
  // would render into a panel nobody can see. Leave that mode first.
  if (mode === 'stops') setMode(which);
  // Hand the point over BEFORE dismissing the card. applyPoint can refuse — a
  // guided trip locks picks, and a saved place just outside MAP_BOUNDS is
  // rejected — and tearing the card down first would leave the user with no pin,
  // no card and nothing selected, with no way to retry but to search again.
  if (applyPoint(p.lat, p.lng, which)) closeSearchPlace();
}

function clearSearchMarker() {
  if (_msMarker && window._map) { try { window._map.removeLayer(_msMarker); } catch {} }
  _msMarker = null;
}
function closeSearchPlace() { _msPlace = null; clearSearchMarker(); _renderPlaceCard(); }

// Wipe the query + located place without touching focus — used by ✕ (reset)
// and by Start Trip, where a stray search pin would otherwise survive the map
// wipe with no card left to dismiss it.
function _msReset() {
  const input = _msEl('map-search-input');
  if (input) input.value = '';
  _msEl('map-search')?.classList.remove('filled');
  clearTimeout(_msTimer); _msGen++; _msSel = -1;
  _msBusy(false); _msClose();
  closeSearchPlace();
}
function clearMapSearch() {
  _msReset();
  _msEl('map-search-input')?.focus();
  _msShowRecent();
}

// Any tap outside the search box closes the dropdown (map taps included — the
// map's own click handler runs too, which is what you want: pick a point).
document.addEventListener('click', e => {
  if (!_msEl('ms-results')?.classList.contains('open')) return;
  if (!_msEl('map-search')?.contains(e.target)) _msClose();
});

// ── Inline handler bridge ───────────────────────────────────────────────────
// index.html's inline on*= handlers (onclick="setMode('origin')") resolve their
// identifiers against the GLOBAL scope. In a classic <script> every top-level
// declaration was global, so this was free. Module top-level bindings are NOT
// global, so each handler target must be bridged explicitly — a missing name is
// a silent no-op on click, not an error.
//
// Shorthand syntax means a typo here is a load-time ReferenceError, so this block
// cannot half-work. Omissions are caught by test/handlers-test.mjs (CI-enforced),
// which also forbids passing a bare identifier as a handler argument.
Object.assign(window, {
applyAppUpdate, applyCustomTime, clearBookmarksData, clearRecentsData, closeStopDetail,
  closeTrackPanel, closeTripDetail, deleteBookmark, dismissOnboarding, downloadOfflineMap,
  endGuidedTrip, guidedAdvance, guidedBack, guidedRecenter, openCustomTime, openStopDetail,
  removeRecentDest, renderStopsList, requestNearbyOnce, resetOnboarding, resetPlanner,
  resetWalkRadius, resetWalkSpeed, saveLocationBookmark, selectTrackPath, setLang, setMode, setPlanMode, setPlanOffset,
  setTheme, shareStop, shareTrip, showScreen, showStopOnPlanner, startGuidedTrip, swapOD,
  toggleBmDropdown, toggleFavStop, togglePanelExpand, togglePlanTime, trackRoute, useBookmark, useGPS,
  useRecentDest, useStopAs, viewStopInDuraklar,
  // map place search
  clearMapSearch, closeSearchPlace, onMapSearchFocus, onMapSearchInput, onMapSearchKey,
  pickMapSearchRow, useSearchPlace,
});
