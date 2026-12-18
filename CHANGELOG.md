# Changelog

## [1.4.0] — 2026-12-18

- **Request log**: every `/api/v1/*` call writes a D1 row (`request_log`: ts, day, ip, route, platform/engine, provider, ok, HTTP code, ms). Fire-and-forget via `waitUntil`, so it never slows a response. 30-day retention, cleaned by the daily cron
- **Admin routes** (bearer token from `wrangler secret put ADMIN_TOKEN`):
  - `POST /api/v1/admin/login {token}` — verifies a token
  - `GET /api/v1/admin/summary?days=7` — totals (requests, unique IPs, ok/failures), **which engine people use** (per-platform), **every route hit on the worker** (count, ok, avg ms), top IPs, and the daily credit rollups
  - `GET /api/v1/admin/logs?limit=&route=&platform=&ip=&ok=0` — the raw rows with filters (failures only included)
- **Admin page** on the frontend (`/video-lab/admin.html`): token gate (sessionStorage only), stat cards, engine/route/IP tables, and the filterable log. Linked in the nav on every page
- CORS: `Authorization` added to `Access-Control-Allow-Headers` (the admin page sends a bearer token, which triggers a preflight the old list blocked)
- Fixed: `admin.js` referenced the closure-private `API_ORIGIN` (ReferenceError on unlock); `VL.api.origin()` is now public
- `tests/test-v1.mjs` — 67 live checks (all new admin/log tests run when `ADMIN_TOKEN` is exported; skipped cleanly otherwise)

## [1.3.0] — 2026-12-18

- **`POST /api/v1/search {q, filter?, limit?}`** — YouTube search via InterAPI (video/music/playlist/channel/live/shorts filters, 1-99 results, 6 credits per call). Powers multi-select downloads from the picker UI
- **`POST /api/v1/playlist {url}`** — extracts the `list=` id and tries the provider chain. Honest current state: no provider lists playlist items from a URL (saveapi rejects with INVALID_URL, YouTube consent-walls datacenter IPs), so it returns `unsupported` with a clear hint; a provider adding support lights this up for free. Real playlist downloads: self-host yt-dlp and set `UPSTREAM_PLAYLIST_URL` (planned)
- **Build cache**: a created YouTube rendition is cached until its tunnel link expires, so preview + download and quick retries cost ONE build, not one per click (second call returns `cached: true`)
- **Durable stats**: `GET /api/v1/stats` now includes 14 days of D1 rollups (`daily[]`: resolves, creates, cache hits, credits estimate, per-provider map) on top of the live counters
- **Credit monitor**: daily cron (08:00 UTC) reads saveapi's free `/v1/me` + `/v1/usage`, stores a snapshot in D1 (`credit_snapshots`), and POSTs `ALERT_WEBHOOK_URL` when the balance drops below `ALERT_CREDITS_MIN` (default 100) or a provider probe fails. Set the webhook with `wrangler secret put ALERT_WEBHOOK_URL`
- **Provider choice**: `resolve`/`create` accept `provider: "saveapi" | "interapi" | "saverapi"` to force a provider (failover still applies after it)
- **Retry with backoff**: transient 429/5xx from a provider retries (1.2s, 2.4s) before failing over, so a rate-limit blip no longer surfaces as an error
- Fixed: the rate limiter used one shared per-IP counter for every route, so after 20 requests in a minute ALL routes (even the 30/min resolve) 429'd. Buckets are now per route family
- Fixed: search validated the query after consuming the daily quota; validation errors no longer count against it
- `tests/test-v1.mjs` — 59 live checks: search results/guards, playlist id extraction + honest state, build-cache reuse and expiry identity, D1 daily rollups, version

## [1.2.0] — 2026-12-16

- **Credit-saver cache**: resolve results are cached in the Workers Cache API for 30 minutes. The same URL twice in half an hour costs ZERO provider credits (second answer carries `cached: true` + an `X-VL-Cache: hit` header). Direct links expire upstream, so media bytes are never cached, only metadata
- `GET /api/v1/stats` — resolve/create counts, cache hits/misses, per-provider usage and an estimated credit spend since the last deploy (in-isolate; D1 persistence is a later release)
- **Per-IP daily quota** on resolve (200/day): a viral minute cannot drain the key overnight
- **Proxy hardening**: private, loopback, link-local and CGNAT targets are refused (403), and caller secrets (`X-API-Key`, `Authorization`, `Cookie`, CF identity headers) are stripped before any request leaves the worker
- Fixed: `uptime_since` reported the Unix epoch (Workers freezes the clock during module evaluation) — now a real `uptime_seconds`
- Fixed: release drift (live reported 1.1.0 under the v1.1.1 tag) — version is now bumped with every release
- Removed dead code (`sanitizeFilename`), flattened the provider chain (identical branches)
- `tests/test-v1.mjs` — 47 live checks: cache hit/miss semantics, private-target refusals, stats counters, version and uptime

## [1.1.1] — 2026-12-16

- `HEAD /api/v1/proxy?url=` — real HEAD passthrough, so the frontend's size probe reads content-length without the worker downloading the whole file (the GET route was silently serving HEADs with a full body: a 1GB probe cost 1GB of egress)
- `tests/test-v1.mjs` — 35 live checks (added proxy HEAD contract tests)

## [1.1.0] — 2026-12-15

Provider router: every engine now resolves through keyed providers instead of dead public APIs.

- `POST|GET /api/v1/resolve {url}` — platform detection + provider chain, ONE normalized response shape (title, author, thumbnail, duration, `formats` picker, `needsCreate` for YouTube)
- `POST /api/v1/create {url, quality}` — builds a YouTube rendition via saveapi.org and returns a signed tunnel link + filename (the old Invidious route is removed, it was 403ing everywhere)
- Provider chain with automatic failover (401/402/403/429/5xx/network → next provider; content errors return immediately): saveapi.org → InterAPI → SaverAPI; self-hosted cobalt-class upstream keeps priority via `UPSTREAM_URL` (legacy v1 behavior)
- Provider keys are worker secrets only (`SAVEAPI_KEY`, `INTERAPI_KEY`, `SAVERAPI_KEY`) — never sent to browsers
- `/api/v1/health` reports which providers are configured
- Rate limits: 120/min proxy, 30/min resolve, 20/min create (per-IP, in-memory)
- `tests/test-v1.mjs` — 33 live checks: existing proxy/CORS/404 suite + real TikTok resolve, YouTube picker + create, proxied rendition bytes, router validation paths
- Frontend (video-lab repo): all engines call the worker (no browser-side public API calls), YouTube quality picker with server-side builds, Meta engine real formats

## [1.0.0] — 2026-12-14

First release. Own worker (`video-lab-api`), separate from the Universal API Server stack.

- `GET /` — service info
- `GET /api/v1/health` — health + capabilities
- `GET /api/v1/proxy?url=` — CORS-safe streaming proxy (Range/206 forwarded, hop-by-hop headers stripped)
- `POST /api/v1/resolve` — cobalt-class resolver proxy (upstream + key configured via worker secrets)
- Open CORS on every response; OPTIONS preflight
- Optional X-API-Key gate (`API_KEYS`, empty = open)
- Per-IP in-memory rate limits: 120/min proxy, 30/min resolve
- `tests/test-v1.mjs` — 13 live checks, all passing against the deployed worker (health, info, proxy real video bytes + ftyp magic, Range 206, CORS headers, preflight, resolve 503/400 paths, 404s)