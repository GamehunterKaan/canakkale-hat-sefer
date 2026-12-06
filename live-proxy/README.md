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

Run `node test/live-test.mjs` to test it offline.
