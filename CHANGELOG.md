# Changelog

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