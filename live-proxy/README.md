# Live bus positions proxy

The municipality publishes where every bus is at
`https://ulasim.canakkale.bel.tr/api/hatlar/<line>/araclar`, but without CORS
headers, so the app (on another domain) cannot read it from the browser. This
Cloudflare Worker relays that one endpoint, adds the headers, and caches each
line for 10 seconds so everyone watching a line shares one upstream request.
It relays nothing else.

From Cloudflare the municipality's server either answers in about 1-2 s or
not at all: a request hangs, and a new one then answers. So a request that
has not answered in 1.5 s gets a second one alongside (a third after another
1.5 s); the first answer wins and the worker gives up after 6 s. It also
keeps each line's last answer (in the edge cache for the whole Cloudflare
location, and in each instance's memory) and, while it is under a minute
old, answers with it at once and refreshes it in the background; `at` says when the positions were read and `now` what time the
worker answered, so the app can show their age without trusting the phone's
clock (it fades positions over 40 s old).

| Request | Answer |
| --- | --- |
| `GET /api/hatlar/c960/araclar` | the line's vehicles: `{ araclar: [{ id, yon, lat, lng, aci, engelli, isaretli }], at, now }` |
| `GET /api/araclar?hatlar=c1,c960` | several lines at once (up to 20): `{ hatlar: { c1: {…}, c960: null }, now, errors? }`; `null` = that line's upstream failed (`errors` says why, when something threw) |

## Deploy

Free plan, no card: 100,000 requests a day; past that, requests fail until
00:00 UTC (check Cloudflare's current limits).

```bash
cd live-proxy
npx wrangler login
npx wrangler deploy
```

After that first deploy, changes deploy themselves: the **Deploy Live Proxy**
workflow (`.github/workflows/deploy-worker.yml`) runs the tests, deploys and
checks the live worker whenever `live-proxy/` changes on `main`. It needs the
repository secret `CLOUDFLARE_API_TOKEN` (Cloudflare → My Profile → API
Tokens → the "Edit Cloudflare Workers" template); until it is set the deploy
is skipped. Run it by hand from the Actions tab to redeploy without a change.

The worker answers on `https://17hatsefer-live.kaangultekin.net` (the `routes`
line in `wrangler.toml`; Cloudflare creates its DNS record and certificate on
deploy, so the `kaangultekin.net` zone must be in the same Cloudflare account)
and on its `*.workers.dev` address. `LIVE_API_BASE` at the top of the live
section of `core.js` says which one the app uses (no trailing slash).

- **Allowed origins** — `ALLOWED_ORIGINS` in `wrangler.toml`. Pages on other
  origins can't read the answers (`http://localhost:<port>` is always allowed,
  for development).
- **Own domain** — Cloudflare's edge cache works there, not on
  `*.workers.dev`, so everyone behind one Cloudflare location shares a line's
  answer; and ad blockers that block `*.workers.dev` leave it alone.
- **Smart Placement** (`[placement]`) — Cloudflare may run the worker near the
  municipality's server instead of near each visitor, when it measures that to
  be faster. It needs some traffic before it decides.
- **Logs** (`[observability]`) — errors, requests and timings under Workers &
  Pages → this worker → Logs in the dashboard, or live with
  `npx wrangler tail`.

The app polls once per 15 s per line on screen, and one batched request per
trip plan. If the worker is unreachable, the app falls back to the timetable
estimates.

## Abuse guards

Anyone can call the worker's URL directly, so it defends the municipality's
server (and, partly, your quota):

- **Origin check** — requests whose `Origin` is not in `ALLOWED_ORIGINS` (or
  localhost) get 403. Scripts can fake the header; this turns away casual use.
- **Rate limit** — 120 requests a minute per client IP, per Cloudflare
  location (`[[ratelimits]]` in `wrangler.toml`), answered with 429. A person
  watching a line sends about 4 a minute, so many people can share one address.
  If your plan does not offer rate limiting, delete that block.
- **Known lines only** — the worker reads the line list from the municipality
  once an hour and refuses other names, so a script cannot invent lines to
  get past the caches.
- **Memory cache** — each worker instance reuses a line's answer for 10 s
  (and serves it up to a minute while refreshing). Weaker than the edge cache
  (instances are many and short-lived; the edge cache is shared by the whole
  location), but it works on `*.workers.dev` too. It holds finished answers
  only: a request must never wait on a fetch another request started, or a
  cancelled request would leave the others hung (Cloudflare answers those
  with a bare 500).

What none of this can do: stop someone from using up the free plan's daily
requests, because a refused request is still a request. That only turns live
tracking off until 00:00 UTC; the app falls back to the timetable and there is
no charge on the free plan. A custom domain lets Cloudflare's WAF rate-limit
before the worker runs.

Run `node test/live-test.mjs` to test it offline.
