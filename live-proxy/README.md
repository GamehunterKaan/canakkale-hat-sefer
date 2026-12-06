# Live bus positions proxy

The municipality publishes where every bus is at
`https://ulasim.canakkale.bel.tr/api/hatlar/<line>/araclar`, but without CORS
headers, so the app (on another domain) cannot read it from the browser. This
Cloudflare Worker relays that one endpoint, adds the headers, and caches each
line for 10 seconds so everyone watching a line shares one upstream request.
It relays nothing else.

| Request | Answer |
| --- | --- |
| `GET /api/hatlar/c960/araclar` | the line's vehicles: `{ araclar: [{ id, yon, lat, lng, aci, engelli, isaretli }], at }` |
| `GET /api/araclar?hatlar=c1,c960` | several lines at once (up to 20): `{ hatlar: { c1: {…}, c960: null } }`; `null` = that line's upstream failed |

## Deploy

Free plan, no card: 100,000 requests a day; past that, requests fail until
00:00 UTC (check Cloudflare's current limits).

```bash
cd live-proxy
npx wrangler login
npx wrangler deploy
```

`wrangler deploy` prints the worker's URL. Put it in `LIVE_API_BASE` at the top
of the live section of `core.js` (no trailing slash) and publish the site.

- **Allowed origins** — `ALLOWED_ORIGINS` in `wrangler.toml`. Pages on other
  origins can't read the answers (`http://localhost:<port>` is always allowed,
  for development).
- **Edge cache** — Cloudflare's cache only works on a domain in your account,
  not on `*.workers.dev`. To share upstream requests between viewers, add the
  `routes` line in `wrangler.toml` with a subdomain of a zone you have on
  Cloudflare, and use that URL in the app.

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
- **Memory cache** — each worker instance reuses a line's answer for 10 s and
  shares requests in flight. Weaker than the edge cache (instances are many
  and short-lived; the edge cache is shared by the whole location), but it
  works on `*.workers.dev` too.

What none of this can do: stop someone from using up the free plan's daily
requests, because a refused request is still a request. That only turns live
tracking off until 00:00 UTC; the app falls back to the timetable and there is
no charge on the free plan. A custom domain lets Cloudflare's WAF rate-limit
before the worker runs.

Run `node test/live-test.mjs` to test it offline.
