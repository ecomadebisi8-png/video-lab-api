# VideoLab API 🎬🔧

Free, open-source backend for [VideoLab](https://github.com/ecomadebisi8-png/video-lab) — a Cloudflare Worker that gives the static frontend the two things a browser can't do alone:

1. **CORS proxy** — fetch any video URL server-side and stream it back with `Access-Control-Allow-Origin: *` and full **Range/206 support** (so `<video>` seeking still works)
2. **Resolve endpoint** — a cobalt-class metadata resolver proxy. The API key/JWT lives in a **worker secret**, never in the browser

Built by Temiloluwa. Hono + TypeScript on Cloudflare Workers. Stateless, zero paid dependencies, MIT.

## Live

`https://video-lab-api.ecomadebisi8-94e.workers.dev`

## Endpoints

| Route | Method | Purpose |
|---|---|---|
| `/` | GET | Service info |
| `/api/v1/health` | GET | Health + capabilities (`resolve_upstream`, `auth_required`) |
| `/api/v1/proxy?url=<url>` | GET | CORS-safe streaming proxy (headers + Range forwarded) |
| `/api/v1/resolve` | POST | `{url, videoQuality?, downloadMode?, audioFormat?}` → forwards to the configured upstream, returns its JSON |

## Configuration

| Var | Required | Notes |
|---|---|---|
| `UPSTREAM_URL` | for `/resolve` | Base URL of a cobalt-class API (e.g. your self-hosted cobalt instance) |
| `UPSTREAM_API_KEY` | depends on upstream | Sent as `Authorization: Api-Key <key>`; stays server-side |
| `API_KEYS` | optional | Comma-separated `X-API-Key` list. **Empty = open access** (default) |

Set secrets with:

```bash
npx wrangler secret put UPSTREAM_URL
npx wrangler secret put UPSTREAM_API_KEY
npx wrangler secret put API_KEYS   # optional
```

## Frontend wiring

VideoLab's `js/shared.js` already points here (`DEFAULT_API`). Cross-origin links are automatically rewritten to `/api/v1/proxy?url=...` for fetching, metadata probing and downloads.

## Limits (v1)

- Rate limits are per-isolate in-memory (resets on deploy): **120 req/min for proxy, 30/min for resolve**, per IP
- No persistence — usage logging lands in v2 (planned: optional D1 counters + per-key quotas)

## Local dev

```bash
npm install
npx wrangler dev          # local server on :8787
node tests/test-v1.mjs    # live tests against the deployed worker (13 checks)
```

## Adding features

Route handlers live in `src/index.ts` (core → proxy → resolve → routes sections, in that order). Tests grow in `tests/test-v1.mjs` per the project rule.