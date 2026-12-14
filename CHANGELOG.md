# Changelog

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