# 17HatSefer

A mobile-first progressive web app for Çanakkale's public bus network — trip planning, schedules, live bus positions and arrival estimates, all in a small static web app (`index.html`, `ui.js`, `core.js`, `sw.js`) with no app store required.

[![17HatSefer tanıtım filmini izle (60 saniye, sesli)](screenshots/film-tr.webp)](https://kaangultekin.net/assets/videos/17hatsefer-film-tr.mp4)

▶ [Tanıtım filmini izle](https://kaangultekin.net/assets/videos/17hatsefer-film-tr.mp4) (60 saniye, sesli)

![Default Tab](screenshots/map.png)

---

## The Problem

Çanakkale's municipal bus system has no official app. Passengers are left with:

- Timetables and a bus map on the municipality website, one line at a time
- No way to plan a trip from your stop to where you are going, or to see which bus gets you there first
- No trip planner — figuring out which bus to take from A to B requires knowing the network by memory

This app solves that.

---

## Features

### 📅 Seferler — Schedule

A dynamic tab row shows every day type the municipality's [line pages](https://ulasim.canakkale.bel.tr/hatlar) list: weekday and weekend timetables, plus line-specific ones such as Friday's, which replace those lines' weekday times on Fridays. The tab that matches today's date is preselected.

Each tab lists all routes with departure times split by direction. On today's tab the next upcoming departure is highlighted in amber and past times are greyed out; other tabs show their times plain so they're usable for previewing future or past days.

Once a route's last departure has left, its card says whether that last bus is still on the road — from its live position when live tracking is on, else by the schedule — and marks its departure.

When live tracking is on, each card has a **Canlı** button that opens the live tracker for the line: its buses on the map with their heading, and a list of where each one is and how many stops it has left. Stop pages have the same button per line.

![Schedule tab showing route cards with departure times](screenshots/seferler.png)

---

### 🗺 Rota — Trip Planner & Map

Tap the map (or use GPS) to set your starting point and destination. The planner finds every direct route **and one-transfer trip** that connects them, sorted by **total ETA** — walking time + wait for the next bus + ride time + walking to destination.

- **One-transfer trips** — when no single bus connects A to B, or a transfer gets you there meaningfully faster, the planner builds a two-leg trip with a walking transfer between lines. Both route badges and the transfer stop are shown, and a transfer only outranks a direct bus when it actually saves time
- **Real walking distances** — every walking segment uses Valhalla pedestrian routing, so which stops count as reachable and how long each walk takes reflect actual on-foot distances that cross roads and follow footpaths. The dashed lines on the map carry a duration + distance label, with a straight-line fallback when offline
- **Taxi alternative** — every result list ends with a 🚕 taxi card showing the driving distance, time, and an approximate fare from the Çanakkale tariff. Tap it to draw the cab's route on the map
- **Plan ahead** — use the time offset buttons (+30 dk, +1 sa, +2 sa) to plan for later
- **Live bus positions** — when planning for now, the planner asks where each candidate line's buses are (one batched request) and lowers a wait when a bus you can still catch is closer than the timetable says. Live only ever lowers a wait, so a missing or slow answer leaves the timetable's result. A last bus running late is offered only if live shows it still coming. Cards with a live wait carry a **Canlı** badge and the buses heading to your stop; the selected trip's buses are drawn on the map and refreshed every 15 s
- **Arrival estimates from recorded travel times** — when a bus reaches your stop and how long the ride takes come from `data/segment-times.json`, a model of stop-to-stop times recorded from real buses, scaled by hour of day and day type, on the route directions where it beat the timetable and whose stops are unchanged; the rest use stop offsets derived from the municipality's timetables
- **Today's timetable** — waits come from today's active timetable. On Bayram, Arefe, or any dated special day, the planner automatically consults the matching schedule instead of the regular weekday one
- **Search for a place** — can't point at your destination because you don't know where it is? Search it by name and hand it to the planner in one tap (see **Yer Ara** below)
- **Tap a stop to pick it** — while picking Nereden or Nereye, tapping any stop circle on the map snaps your pin to that stop exactly
- **Stop browser** — tap any stop on the map to see which routes serve it and when the next bus comes

<p>
  <img src="screenshots/planner.png" width="49%" alt="Trip planner showing route options sorted by ETA">
  <img src="screenshots/one-transfer.png" width="49%" alt="One transfer trip map view">
</p>

---

### 🔎 Yer Ara — Place Search

A search bar sits over the map for the destinations you can't already point at. Type a venue, a shop, a street or a stop — *Container Hall*, *Migros*, *Kordon* — pick a result, and the map flies there and drops a pin. The card that opens names the nearest bus stop with its distance and hands the point straight to the planner as **Buradan başla** or **Buraya git**.

- **Two sources, merged into one list** — saved places, bus stops and 6,800+ local businesses and venues match instantly from a bundled index that needs **no network at all**; an online geocoder adds the streets and addresses a POI extract has no concept of. Results are de-duplicated across the two, Turkish-folded (`kordon` finds *Kordon*), and ranked so a place actually called *Container Hall* beats a long company name that merely contains the word
- **Why bundle an index at all** — OpenStreetMap alone doesn't have most Turkish businesses. *Container Hall Çanakkale* — a real venue 164 m from a stop — has **zero** matches in raw OSM across the entire Çanakkale bbox, while [Overture Maps](https://overturemaps.org/) carries it at 0.99 confidence. So the app ships a monthly Overture extract next to the live geocoder
- **Restricted to the map area** — anything outside the Çanakkale bounding box is unroutable by the planner anyway, so it never appears in the list
- **Remembers** — your last 5 searched places come back when you focus the empty box

<p>
  <img src="screenshots/search.png" width="49%" alt="Search dropdown showing a matching stop above local places from the bundled index">
  <img src="screenshots/search-place.png" width="49%" alt="A searched place pinned on the map with its nearest stop and the two planner actions">
</p>

---

### 🔍 Trip Detail

Tap any route to see a full breakdown:

- Walk to boarding stop
- ⏱ Wait time — a live bus heading to your stop that you can still catch, else the next scheduled departure with its estimated arrival at your stop
- Incoming buses (live) — each one's fleet number, how many stops away and minutes to your stop; and the buses already riding your part of the route
- Ride (number of stops)
- For a transfer trip: the transfer stop, the walk between lines, and the wait for the second bus
- Walk to destination
- Total estimated journey time
- Stop timeline, with 🚌 where a live bus is
- **Yola Çık** — launches guided turn-by-turn navigation for this trip (see below)

![Trip detail showing journey steps](screenshots/trip-detail.png)

---

### 🧭 Start Trip — Guided Navigation

From any trip detail, tap **Yola Çık** to be guided through the journey one step at a time. The map clears to show **only the current segment** — no clutter from the full overview — while a bottom banner tells you what to do right now: walk to your stop → wait for the bus → ride → (transfer →) walk to your destination → arrived. Advance manually, or let GPS auto-advance as you reach each stop.

- **Adaptive ETA on every step** — a running "estimated arrival" that updates with the situation rather than a fixed guess. Walking uses your GPS distance, waiting counts down to the live bus heading to your stop (else the next scheduled one), and riding starts from the recorded travel times and then follows the pace stops are *actually* taking from your GPS (so a slow leg updates the estimate upward).
- **Ride view** — the board → drop-off stop list with your current stop highlighted, and every stop on that leg drawn on the map.
- **Wait view** — the live buses heading to your stop, drawn on the map, and the next scheduled departures. A vibration when your bus reaches the stop.
- **Real walking routes** — guided walk legs follow the same Valhalla road route the planner draws, not a straight line.
- **Stays on track** — screen wake-lock and a vibration nudge so you don't miss your stop; the map follows you as you move, with a recenter button if you pan away.

---

### ⭐ Saved Locations & Quick Re-Pick

Save home, work, or any frequent destination — it appears as a dropdown next to the app title. Tap 📍 or 🏁 to instantly set it as your start or end point without touching the map.

The planner also remembers your **last 5 destinations** as a chip row and offers a swap button to switch origin and destination in place when both are set.

---

### 🚏 Duraklar — Stop Hub

A dedicated bottom-tab for finding and managing stops without using the map.

- **Search** by stop name with Turkish-folded matching (`kepez` finds *Kepez*, `iskele` finds *İskele*).
- **Favoriler** — star any stop with ★ to pin it to the top of the list. Persisted across reloads.
- **Son açılanlar** — the last 5 stops you opened.
- **Yakındaki duraklar** — 8 nearest stops by haversine when GPS is granted, with distance shown on every row. Graceful fallback when location is denied.
- **Route chips** — every stop row shows the colors of the lines that serve it, so you can pick the right stop at a glance.
- **Detail view** — tap a stop to see when each route's next bus reaches that stop, per direction: a live bus on its way (stops away and minutes), else the next scheduled one (minutes and clock time). Sorted by soonest first and refreshed every 15 s while open.
- **Haritada göster** — drops a labelled pin for that exact stop on the planner map.
- **Paylaş** — generates a `?stop=<id>` deep-link via the native share sheet or clipboard so others can open the same stop directly.

![Duraklar tab showing the stop hub with search, favorites, and nearby stops](screenshots/stops.png)

---

### 📡 Offline Mode

After one visit the app works without internet:

- App shell (HTML, JS, icons, Leaflet, which is self-hosted in `vendor/leaflet/`) and `schedule.json` / `stops.json` come from the service worker cache
- Map tiles you have viewed are kept in a capped browsing cache, so places you have already looked at still render offline (tiles you never loaded are not available)
- Trip planning against the cached schedule, stop browsing, and route exploration all work without network


---

### ⚙️ Settings

A gear icon in the header opens a settings screen with:

- **Theme** — dark / light / follow system
- **Walking radius** — how far you're willing to walk to a stop (300–2000 m)
- **Walking speed** — used for ETA math (50–100 m/min)
- **Data management** — clear saved locations, recent destinations, or re-show the onboarding card

---

## Architecture

```
GitHub Actions (hourly cron, write if changed)            (monthly cron)
──────────────────────────────────────────────────────────────────────────
fetch-transit.mjs                                       build-places.mjs
  ↓ ulasim.canakkale.bel.tr                               ↓ Overture bbox extract
  ↓   /api/rota/ag  → lines, stops, shapes                ↓ confidence + dedupe
  ↓   /hatlar/<line> → timetables                         ↓
data/stops.json      data/schedule.json           data/places.json
        │            data/segment-times.json (frozen)  │
        └──────────┬─────────┴─────────────────────────┘
                   ↓
             GitHub Pages ─── index.html + sw.js + manifest
                   │
                   ↓                        live-proxy/ (Cloudflare Worker)
             Service Worker                 /api/hatlar/<line>/araclar
             • Precache app shell              + CORS, 10 s edge cache
             • Stale-while-revalidate JSON         ↑
             • Cache-first OSM tiles               │ every 15 s, lines on screen
             • Network-first HTML           the app (live positions are
                                            never cached)
```

Everything runs in the browser. No backend, no database, no user accounts. An Actions cron reads the municipality's transit site several times a day (it is scheduled hourly, but GitHub runs it every few hours) and rewrites the static data when its content changes. Live bus positions come from the municipality's vehicle API through a small Cloudflare Worker ([`live-proxy/`](live-proxy/README.md)), because that API sends no CORS headers; it relays only that endpoint. `LIVE_API_BASE` in `core.js` points at the deployed worker (an empty string turns live tracking off), and every live feature falls back to the timetable when it is off or unreachable.

### Transit data verification and recovery

`scripts/fetch-transit.mjs` builds everything from [ulasim.canakkale.bel.tr](https://ulasim.canakkale.bel.tr/hatlar):

- **The network** (`/api/rota/ag`) — every line with its colour, both directions' stops in order and their drawn shapes → `data/stops.json`.
- **The timetables** — each line's page (`/hatlar/<line>`) carries its tables per day type and direction, with the stop each column times. Each table is matched to the network direction whose stops its columns follow, so a line's timetable is always the one for the way it runs. Trip notes ("…'dan hareket: 07:20", "… kadar gider") become trips that start or end away from the terminal → `data/schedule.json`. Stop-to-stop offsets for arrival estimates are the median gaps between the timetables' timed stops, spread over the stops in between by distance.
- **Timetable-only lines** — lines the [line list](https://ulasim.canakkale.bel.tr/hatlar) shows but the network does not (ÇT3 Ekspres) have their timetables published on their own, with the list's colour, and no route, planner entry or live tracking. Listed lines whose page has no timetable yet (OGR1, OGR2) are skipped until it does.

Requests bypass caches and have up to three bounded attempts with two- and four-second retry delays, timeouts and size limits. A page that is not in the shape the builder knows (no timetable data, unknown day types or directions, columns and times that do not line up, invalid clock times) fails loudly rather than publishing an empty timetable. There is no force option to bypass validation.

Each source updates independently: a line whose page fails, or that suddenly loses a whole direction, keeps its last verified timetables while every other line updates. If the network fails, the last verified `stops.json` stays and the timetables are still checked against it. Writes use temporary files and atomic replacement, and only happen when the content changes.

`data/schedule-status.json` records each source's URL, hash and outcome, errors, the last verification, the data version, and timetables the site announces ahead of time (a new Friday timetable from a given date, published as a PDF until the page switches over). Its heartbeat updates at least every 12 hours without rewriting unchanged data. The app fetches it independently of the timetables, shows a warning across all tabs after a failed check or 48 hours without verification, and links to the municipality's lines page and any failing line's page. Offline copies retain the original verification timestamp.

The update workflow commits valid data and failure status, saves the pages it read and a detailed report in the **timetable-diagnostics** artifact for seven days, and still finishes with a failed result when any source is unverified. It explicitly requests a Pages rebuild when the deployment is behind: [GitHub token commits alone do not trigger branch-based Pages builds](https://docs.github.com/en/pages/getting-started-with-github-pages/configuring-a-publishing-source-for-your-github-pages-site#troubleshooting-publishing-from-a-branch). When a run fails, the **Timetable Issues** workflow opens a GitHub issue (label `timetable`) per source that was read but could not be verified, once per distinct problem while its issue is open.

Run the builder and live checks entirely offline:

```sh
node scripts/fetch-transit.mjs --self-test
node test/live-test.mjs
```

The self-test builds the network and every timetable from the saved site in `test/fixtures/ulasim/` and exercises the refresh's failure handling. `npm test` also runs the core, handler, shared-trip and planner tests. To investigate a new failure, inspect `report.json` and the saved pages from the CI artifact (locally: `tmp/transit-refresh/`), add the page as a fixture, and extend the builder without bypassing its validation.

---

## Using the logic without the app — `core.js`

The app is split into a headless logic module and a browser layer:

```
index.html   markup + CSS only
ui.js        DOM, Leaflet, localStorage, offline  →  imports core.js
core.js      trip planning, schedules, guided steps, taxi, i18n  →  imports nothing
```

`core.js` touches no DOM, no Leaflet, no `localStorage` and no `navigator`, so you can import it straight from GitHub Pages and use the network's logic with no webpage at all:

```js
import { init, planTrips } from 'https://17hatsefer.kaangultekin.net/core.js';

await init();                       // self-fetches schedule.json + stops.json
const { list } = await planTrips(
  { lat: 40.1553, lng: 26.4211 },   // Otogar
  { lat: 40.1467, lng: 26.4056 },   // Halk Bahçesi
);
list[0];  // → { path, route, board, alight, walkB, walkA, _wait, _eta, … }
```

- `init()` — self-fetches from the deployed site by default. `init({ baseUrl })` points at your own host; `init({ schedule, stops })` injects pre-parsed data and does zero I/O (this is what `ui.js` and the tests use).
- `planTrips(origin, dest, opts)` — returns `{ list, relaxed }`, or `null` if `isCancelled()` tripped. Inject `walkMatrix` / `walkCache` to keep it deterministic offline. `setSegmentModel(json)` attaches `data/segment-times.json` so ETAs use the recorded travel times; without it they use the timetable offsets.
- Live positions: `setLiveApiBase(url)` turns them on (pointing at a deployed `live-proxy/` worker); then `fetchLiveLines(slugs)` returns each line's vehicles and `liveBusesOnPath(path, vehicles)` places them on a direction (stop last passed, `atStop`, `frac` toward the next stop). `planTrips` folds them into the boarding wait unless you pass `live: false`, or inject `fetchLive` to supply your own.
- Also exported: `findSchedEntry` / `pickSchedDir` / `schedTimesForPath` (which timetable block a route direction uses), `buildGuidedSteps` + `guidedStepMet` (turn-by-turn state), `_taxiEstimate`, `haversine`, the service-day time helpers, and the `STR` TR/EN dictionary via `createT`.
- `MAP_BOUNDS` and `foldTr` live here too, because three things have to agree on them: the browser map clamps to the box and rejects picks outside it, `scripts/build-places.mjs` clips its POI extract to it, and the refresh workflow asks the script for it. `foldTr` is shared for the same reason — the POI build folds place names to key its dedupe, and the app folds your query to match them, so two copies drifting apart would silently resurrect duplicate rows.

> **Note:** import from the GitHub Pages URL, not `raw.githubusercontent.com` — raw serves `text/plain`, which browsers reject for ES modules. In Node, vendor the file.

Headlessness isn't a convention here, it's enforced: `test/core-test.mjs` imports `core.js` under bare Node — where `document`/`window`/`localStorage`/`L` genuinely don't exist — and plans a real trip. If a browser dependency creeps in, CI fails.

---

## Tech

- **Schedule, stop & route data** — GitHub Actions reads the municipality's transit site several times a day (its network API and the timetables embedded in each line page) and commits pre-built JSON to the repo. No dependencies: plain Node.js
- **Live bus positions** — the municipality's vehicle API, through a Cloudflare Worker (`live-proxy/`, free plan) that adds CORS and shares one upstream request per line every 10 s. Each bus is placed on its direction's shape (the stop it last passed, how far to the next, using its heading where a road is driven both ways), and its minutes to your stop come from the same travel-time model as the timetable estimates
- **Maps** — [Leaflet](https://leafletjs.com/) with OpenStreetMap tiles, all vector layers sharing one explicit `L.canvas` renderer (avoids the multi-canvas event-stacking pitfall that breaks hit-testing)
- **Offline** — Service worker precaches the app shell + self-hosted Leaflet, stale-while-revalidates the JSON data, and cache-firsts OSM tiles with a FIFO cap (tiles are stored as you browse; OSM's tile policy rules out bulk downloads)
- **Arrival estimates** — `data/segment-times.json` holds stop-to-stop travel times fitted on buses recorded until November 2026, with hour-of-day and day-type factors, validated per route direction against the timetable offsets. It is a frozen copy; a route direction uses it only while its stops are unchanged
- **Place search — two sources, on purpose.** `data/places.json` is a static [Overture Maps](https://overturemaps.org/) POI extract for the Çanakkale bbox (~6,900 places, 151 KB gzipped), rebuilt monthly by Actions and searched locally, so it is instant and works with no network at all. It exists because OpenStreetMap alone does not have most Turkish businesses — *Container Hall Çanakkale*, a real venue 164 m from the Halkbahçesi stop, has **zero** matches in raw OSM across the entire bbox, while Overture carries it at 0.99 confidence (Overture merges Meta, Microsoft, Foursquare and AllThePlaces listings over OSM). On top of that, [Photon](https://photon.komoot.io/) geocodes streets and addresses live, bbox-restricted and biased to the map centre — Photon rather than Nominatim because its usage policy explicitly allows the as-you-type querying a search box does; its answers are cached in localStorage. Google Places is deliberately not used: its terms tie results to a Google basemap, and a static site cannot hide an API key
- **Keeping the POI index honest.** Crowd-sourced business data has two distinct failure modes, and the build handles them separately. *Ghost listings* — shops that closed and were never retired — are dropped by freshness: any row no upstream provider has confirmed in over a year is cut, which is 3% of the extract. The staleness is not evenly spread, which is what makes the rule cheap: Meta and AllThePlaces refresh constantly (median 24-28 days, 0% over a year) while Foursquare (median 484 days, 65% over a year) and Microsoft (926 days, 81%) carry the whole tail. Note that every row also has an *Overture* source stamped with the release date — count that one and everything looks fresh. *Wrong coordinates on current listings* can't be filtered at all: Meta had Container Hall at 0.99 confidence, refreshed three weeks earlier, geocoded onto the wrong street 1.1 km away because "Mehmetçik Blv." fuzzy-matched "Mehmet Kaptan Sokak". Those are corrected by hand in `data/places-overrides.json` (`drop` / `fix` / `add`), which is re-applied on top of every rebuild; a rule that stops matching is reported by the build so it can be retired once upstream catches up. `drop` rules are also shipped to the app as a deny list applied to *live geocoder* results, because deleting a ghost from this index is only half the job — the same closed branch is usually a node in OSM too, where no freshness rule of ours can reach it, and Photon would serve it straight back
- **Walking & driving directions** — [Valhalla](https://valhalla.openstreetmap.org/) pedestrian routing decides which stops are reachable and how long each walk takes, batched through its distance-matrix API so the whole plan needs only a few requests. The taxi estimate uses Valhalla's shortest-path car route, since a meter bills distance driven. Straight-line + walk-speed fallback when the service is unreachable. The public OSRM demo is deliberately avoided — its `/foot/` endpoint actually returns car routing, which inflated short pedestrian moves and hid reachable stops
- **Zero runtime dependencies** — no frameworks, no build step
