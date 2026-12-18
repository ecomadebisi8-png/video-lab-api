# VideoLab API 🎬🔧

Free, open-source backend for [VideoLab](https://github.com/ecomadebisi8-png/video-lab) — a Cloudflare Worker that gives the static frontend the two things a browser can't do alone:

1. **CORS proxy** — fetch any video URL server-side and stream it back with `Access-Control-Allow-Origin: *` and full **Range/206 support** (so `<video>` seeking still works)
2. **Resolve endpoint** — a cobalt-class metadata resolver proxy. The API key/JWT lives in a **worker secret**, never in the browser

Built by Temiloluwa. Hono + TypeScript on Cloudflare Workers. Stateless, zero paid dependencies, MIT.

## Live

`https://video-lab-api.ecomadebisi8-94e.workers.dev`

## Endpoints (v1.1.0)

| Route | Method | Purpose |
|---|---|---|
| `/` | GET | Service info |
| `/api/v1/health` | GET | Health + configured providers |
| `/api/v1/proxy?url=<url>` | GET | CORS-safe streaming proxy (headers + Range forwarded) |
| `/api/v1/resolve` | POST or GET | `{url}` → provider router: detects the platform, resolves it, returns one normalized shape (title, thumbnail, duration, `formats` picker, `needsCreate` for YouTube). Cached 30 min: repeats carry `cached: true` and cost zero credits |
| `/api/v1/create` | POST | `{url, quality}` → builds one YouTube rendition (saveapi.org), returns a signed tunnel link + filename |
| `/api/v1/stats` | GET | Live in-isolate counters + 14 days of D1 rollups + the latest credit snapshot |
| `/api/v1/admin/login` | POST | `{token}` — verifies the admin token |
| `/api/v1/admin/summary` | GET | Bearer `ADMIN_TOKEN`. Per-engine usage, per-route counts + avg ms, top IPs, daily credit rollups |
| `/api/v1/admin/logs` | GET | Bearer `ADMIN_TOKEN`. The request log with filters (`route`, `platform`, `ip`, `ok=0`) |

Every `/api/v1/*` request is logged (ip, route, engine, provider, code, ms) with 30-day retention. Read it in the browser at `/video-lab/admin.html`.

`resolve` response shape (normalized, all providers):

```json
{
  "status": "success",
  "source": "saveapi.org",
  "platform": "tiktok",
  "title": "...", "author": "...", "thumbnail": "...", "duration": 18,
  "needsCreate": false,
  "formats": [{ "tag": "No watermark", "note": "4.19 MB", "kind": "video", "url": "https://..." }],
  "url": "https://... (first direct video URL, null when needsCreate)"
}
```

YouTube `resolve` returns a quality picker (`tag`: 144p…1080p, `Audio (mp3)`, with byte sizes) plus `needsCreate: true`; the page then calls `/create` and downloads the signed link through `/proxy`.

## Providers (v1.1.0)

The router tries providers in order and fails over automatically on 401/402/403/429/5xx/network errors. Content errors (private, deleted, unsupported) return immediately without wasting fallback attempts.

| Order | YouTube path | Other platforms path | Key variable |
|---|---|---|---|
| 1 | saveapi.org `/v1/youtube/info` (2 credits) + `/v1/youtube/create` on download (10 credits) | saveapi.org `/v1/download` or `/v1/{platform}` (1.5 credits) | `SAVEAPI_KEY` |
| 2 | InterAPI `/api/v1/youtube` (15 credits) | InterAPI `/api/v1/{platform}` (from 5 credits) | `INTERAPI_KEY` |
| 3 | SaverAPI all-in-one (2 credits) | SaverAPI all-in-one (2 credits) | `SAVERAPI_KEY` |
| legacy | self-hosted cobalt-class upstream wins when configured (self-hosters) | same | `UPSTREAM_URL` + `UPSTREAM_API_KEY` |

## Configuration

| Var | Required | Notes |
|---|---|---|
| `SAVEAPI_KEY` | recommended | saveapi.org bearer key (free 1,000 credits, never expire; 15 platforms) |
| `INTERAPI_KEY` | recommended | InterAPI `X-API-Key` (free 1,000 credits, never expire) |
| `SAVERAPI_KEY` | optional | SaverAPI `x-api-key` (third fallback) |
| `UPSTREAM_URL` | legacy | Base URL of a cobalt-class API; when set it takes over `/resolve` (old v1 behavior) |
| `UPSTREAM_API_KEY` | depends on upstream | Sent as `Authorization: Api-Key <key>`; stays server-side |
| `API_KEYS` | optional | Comma-separated `X-API-Key` list. **Empty = open access** (default) |

All provider keys stay server-side as worker secrets — they are never sent to browsers (that is also what saveapi.org's own docs require).

Set secrets with:

```bash
npx wrangler secret put UPSTREAM_URL
npx wrangler secret put UPSTREAM_API_KEY
npx wrangler secret put API_KEYS   # optional
```

## Frontend wiring

VideoLab's `js/shared.js` already points here (`DEFAULT_API`). `VL.api.resolve(url)` handles the whole picker; `VL.api.create(url, quality)` builds YouTube renditions. Cross-origin links are automatically rewritten to `/api/v1/proxy?url=...` for fetching, metadata probing and downloads.

## Limits (v1.3)

- Rate limits are per-isolate in-memory (resets on deploy), **per route family**: 120/min proxy, 30/min resolve, 20/min create+search+playlist, per IP
- Daily quota: 200 resolves + 200 searches/day per IP (a viral minute cannot drain the key)
- Resolve results cached 30 min (Cache API, per-datacenter) — repeats cost zero credits
- Built renditions cached until their tunnel link expires — one build serves preview + download

## Credit monitor (daily cron)

The worker pings saveapi.org's free `/v1/me` + `/v1/usage` every day at 08:00 UTC, stores a snapshot in D1 (visible in `/api/v1/stats` as `credits`), and POSTs a JSON alert to `ALERT_WEBHOOK_URL` when the balance drops below `ALERT_CREDITS_MIN` (default 100) or a provider probe fails.

```bash
npx wrangler secret put ALERT_WEBHOOK_URL   # any URL that accepts a POST
# payload: { type: "credits_low"|"provider_failing", message, balance, plan, requests_180d, probes, at }
```

Works with a Discord/Slack/Telegram webhook, or your own server's inbox (the Universal API Server webhook inbox works too).
- Upstream plan limits apply per key (e.g. saveapi.org free = 10 req/min; the router fails over to the next provider on 429)
- No persistence — usage logging lands in v2 (planned: optional D1 counters + per-key quotas)

## Local dev

```bash
npm install
npx wrangler dev          # local server on :8787
node tests/test-v1.mjs    # live tests against the deployed worker (13 checks)
```

## Adding features

Route handlers live in `src/index.ts` (core → proxy → resolve → routes sections, in that order). Tests grow in `tests/test-v1.mjs` per the project rule.