/* VideoLab API v1.2.0 — Cloudflare Worker (Hono + TypeScript)
   Free CORS proxy + provider-routed video resolver for the VideoLab downloader.
   Stateless, zero paid dependencies. Open-source ready.

   v1.2.0 architecture:
     POST /api/v1/resolve  {url}  -> provider chain picks the platform, normalizes to one JSON shape
       saveapi.org -> InterAPI -> SaverAPI (auto failover); self-hosted cobalt via UPSTREAM_URL wins when set
     POST /api/v1/create   {url, quality} -> builds one YouTube rendition (saveapi tunnel link)
     GET  /api/v1/stats             -> in-isolate counters (resolves, cache hits, credits est.)
   v1.2.0 additions: resolve cache (Cache API, 30 min TTL — same URL costs zero credits),
   private-target guard on the proxy, caller secrets never forwarded, per-IP daily quota. */
import { Hono } from "hono";

const app = new Hono();
const VERSION = "1.4.0";
// Workers freezes the clock during module evaluation (top-level Date.now() == 0),
// so the boot timestamp is captured lazily on the first request instead.
let startedMs = 0;
function uptimeSeconds(): number {
  if (!startedMs) startedMs = Date.now();
  return Math.floor((Date.now() - startedMs) / 1000);
}

// ---- CORS: this API exists to be called from browsers on any origin ----
const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-API-Key, Range, Authorization",
  "Access-Control-Max-Age": "86400",
};

app.use("*", async (c, next) => {
  await next();
  for (const [k, v] of Object.entries(CORS_HEADERS)) c.res.headers.set(k, v);
});
app.options("*", (c) => new Response(null, { status: 204, headers: CORS_HEADERS }));

/* ---- request log: every /api/v1 call lands in D1 (ip, route, engine, provider, timing) ---- */
app.use("/api/v1/*", async (c: any, next: any) => {
  const started = Date.now();
  const route = new URL(c.req.url).pathname;
  await next();
  try {
    logRequest(c, {
      route,
      platform: c.get("vl_platform") || null,
      provider: c.get("vl_provider") || null,
      ok: c.res.status < 400,
      code: c.res.status,
      ms: Date.now() - started,
    });
  } catch { /* never break a response for logging */ }
});

// ---- optional API key gate (open by default until API_KEYS is set) ----
function authorized(c: any): boolean {
  const keys = (c.env.API_KEYS || "").split(",").map((s: string) => s.trim()).filter(Boolean);
  if (keys.length === 0) return true; // free open mode
  return keys.includes(c.req.header("X-API-Key") || "");
}

function unauthorized() {
  return Response.json(
    { error: "unauthorized", message: "X-API-Key required on this instance" },
    { status: 401, headers: CORS_HEADERS }
  );
}

// ---- per-IP rate limiter (per-isolate memory; resets on deploy) ----
// Buckets are per route family: without the scope, the tightest route's limit
// would throttle every other route sharing the same window.
const hits = new Map<string, { count: number; reset: number }>();
function rateLimit(ip: string, limit = 60, windowSec = 60, scope = "global"): boolean {
  const key = ip + ":" + scope;
  const now = Math.floor(Date.now() / 1000);
  const rec = hits.get(key);
  if (!rec || now > rec.reset) {
    hits.set(key, { count: 1, reset: now + windowSec });
    return true;
  }
  rec.count += 1;
  return rec.count <= limit;
}

// ---- CORS proxy: fetch any URL server-side, stream it back with Range support ----
const PROXY_HOP_BY_HOP = new Set([
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "te", "trailer", "transfer-encoding", "upgrade", "host",
]);

// caller secrets + identity headers must NEVER travel to third-party hosts
const PROXY_STRIP_HEADERS = new Set([
  "x-api-key", "authorization", "cookie", "cookie2", "proxy-authorization",
  "cf-connecting-ip", "cf-ray", "cf-ipcountry", "cf-worker",
]);

// private / link-local / loopback targets: the proxy exists for public video hosts only
function isBlockedTarget(url: URL): boolean {
  const h = url.hostname.toLowerCase();
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local")) return true;
  if (h === "0.0.0.0" || h === "::1" || h === "[::1]") return true;
  if (/^169\.254\./.test(h) || /^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true;
  if (/^0\./.test(h) || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(h)) return true; // CGNAT
  if (/^f[cd][0-9a-f]{2}:/i.test(h)) return true; // IPv6 ULA
  return false;
}

async function proxyFetch(target: string, req: Request): Promise<Response> {
  let url: URL;
  try { url = new URL(target); } catch { return jsonError("Invalid URL", 400); }
  if (!/^https?:$/.test(url.protocol)) return jsonError("Only http/https URLs", 400);
  if (isBlockedTarget(url)) return jsonError("Forbidden: the proxy only fetches public hosts (no private, loopback or link-local addresses)", 403);

  const forward = new Request(url.toString(), {
    method: "GET",
    headers: req.headers, // preserves Range for video seeking
  });
  forward.headers.delete("host");
  for (const h of PROXY_HOP_BY_HOP) forward.headers.delete(h);
  for (const h of PROXY_STRIP_HEADERS) forward.headers.delete(h);

  const upstream = await fetch(forward, { redirect: "follow" });
  const headers = new Headers(upstream.headers);
  for (const [k, v] of Object.entries(CORS_HEADERS)) headers.set(k, v);
  headers.delete("content-encoding"); // we re-stream; let fetch handle decompression
  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers,
  });
}

function jsonError(message: string, status = 400, extra: Record<string, unknown> = {}) {
  return Response.json({ error: message, ...extra }, { status, headers: CORS_HEADERS });
}

// =====================================================================
// ---- provider router (v1.1.0) ----------------------------------------
// =====================================================================

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

// hostname (or suffix) -> canonical platform
const HOSTMAP: Record<string, string> = {
  "youtube.com": "youtube", "youtu.be": "youtube", "youtube-nocookie.com": "youtube",
  "tiktok.com": "tiktok", "tiktokcdn.com": "tiktok",
  "instagram.com": "instagram", "cdninstagram.com": "instagram",
  "facebook.com": "facebook", "fb.watch": "facebook", "fb.com": "facebook",
  "twitter.com": "x", "x.com": "x", "t.co": "x",
  "pinterest.com": "pinterest", "pin.it": "pinterest",
  "likee.video": "likee", "likee.com": "likee",
  "snapchat.com": "snapchat", "threads.net": "threads",
  "vk.com": "vk", "ok.ru": "ok", "rutube.ru": "rutube",
  "9gag.com": "9gag", "reddit.com": "reddit", "twitch.tv": "twitch",
};

// saveapi.org per-platform slugs (everything except youtube, which has info/create)
const SAVEAPI_PLATFORMS = new Set([
  "instagram", "tiktok", "facebook", "twitter", "pinterest", "likee",
  "snapchat", "threads", "vk", "ok", "rutube", "9gag", "reddit", "twitch",
]);

// InterAPI endpoint slugs (their x/twitter slug is "x")
const INTERAPI_PLATFORMS: Record<string, string> = {
  youtube: "youtube", tiktok: "tiktok", instagram: "instagram",
  facebook: "facebook", x: "x", pinterest: "pinterest", likee: "likee", rutube: "rutube",
};

function detectPlatform(url: string): string | null {
  try {
    const h = new URL(url).hostname.toLowerCase().replace(/^www\./, "");
    for (const [host, plat] of Object.entries(HOSTMAP)) {
      if (h === host || h.endsWith("." + host)) return plat;
    }
    return null;
  } catch { return null; }
}

type Fmt = {
  tag: string; note: string; kind: "video" | "audio";
  url: string | null; quality?: string; size?: number | null; ext?: string | null;
};

type Resolved = {
  status: "success";
  source: string;
  platform: string;
  title: string | null;
  author: string | null;
  thumbnail: string | null;
  duration: number | null;
  filename: string | null;
  needsCreate: boolean;
  formats: Fmt[];
  url: string | null;
};

class ProviderError extends Error {
  status: number;
  retryable: boolean;
  constructor(status: number, message: string, retryable: boolean) {
    super(message);
    this.status = status;
    this.retryable = retryable;
  }
}

async function apiGet(url: string, headers: Record<string, string>): Promise<{ status: number; json: any; text: string }> {
  const r = await fetch(url, {
    headers: { Accept: "application/json", "User-Agent": UA, ...headers },
  });
  const text = await r.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* non-json body */ }
  return { status: r.status, json, text };
}

function mb(n: unknown): number | null {
  const v = typeof n === "number" ? n : parseFloat(String(n));
  return isFinite(v) && v > 0 ? Math.round(v * 1024 * 1024) : null;
}

// ---------- provider 1: saveapi.org ----------
async function resolveSaveapi(url: string, platform: string, env: any): Promise<Resolved> {
  const key = (env.SAVEAPI_KEY || "").trim();
  if (!key) throw new ProviderError(503, "saveapi.org key not configured", true);
  const auth = { Authorization: `Bearer ${key}` };

  if (platform === "youtube") {
    const r = await apiGet(`https://api.saveapi.org/v1/youtube/info?${new URLSearchParams({ url })}`, auth);
    if (r.status !== 200 || !r.json?.formats) {
      throw new ProviderError(r.status, `saveapi youtube/info: ${r.text.slice(0, 120)}`, r.status >= 500 || r.status === 429 || r.status === 401 || r.status === 402 || r.status === 403);
    }
    const j = r.json;
    // youtube info: file_size is in BYTES (file_size_str is the human label)
    const formats: Fmt[] = (j.formats || []).map((f: any) => ({
      tag: f.quality, note: f.file_size_str || (f.exact ? "" : "approx"), kind: "video",
      url: null, quality: f.quality, size: typeof f.file_size === "number" ? f.file_size : null, ext: "mp4",
    }));
    for (const a of j.audio_formats || []) {
      formats.push({
        tag: `Audio (${a.quality})`, note: a.file_size_str || (a.exact ? "" : "approx"),
        kind: "audio", url: null, quality: a.quality,
        size: typeof a.file_size === "number" ? a.file_size : null,
        ext: a.quality === "mp3" ? "mp3" : "m4a",
      });
    }
    return {
      status: "success", source: "saveapi.org", platform: "youtube",
      title: j.title || null, author: j.author || null, thumbnail: j.thumbnail || null,
      duration: j.duration_seconds ?? null, filename: null, needsCreate: true,
      formats, url: null,
    };
  }

  const path = SAVEAPI_PLATFORMS.has(platform) ? platform : "download";
  const r = await apiGet(`https://api.saveapi.org/v1/${path}?${new URLSearchParams({ url })}`, auth);
  if (r.status !== 200 || !r.json) {
    const retryable = r.status >= 500 || r.status === 429 || r.status === 401 || r.status === 402 || r.status === 403;
    throw new ProviderError(r.status, `saveapi ${path}: ${r.text.slice(0, 120)}`, retryable);
  }
  const j = r.json;
  if (j.success === false) throw new ProviderError(400, j.error || j.message || "saveapi could not resolve this link", false);

  const formats: Fmt[] = [];
  for (const f of j.formats || []) {
    if (!f?.url) continue;
    formats.push({
      tag: f.label || f.format || "Video", note: f.size_mb ? `${f.size_mb} MB` : "",
      kind: f.type === "audio" ? "audio" : "video", url: f.url,
      size: mb(f.size_mb), ext: f.format === "mp3" ? "mp3" : "mp4",
    });
  }
  if (!formats.length) {
    for (const m of j.medias || []) {
      if (!m?.url) continue;
      formats.push({
        tag: m.type === "audio" ? "Audio" : "Video", note: m.size_mb ? `${m.size_mb} MB` : "",
        kind: m.type === "audio" ? "audio" : "video", url: m.url,
        size: mb(m.size_mb), ext: m.ext || "mp4",
      });
    }
  }
  if (j.music?.url && !formats.some((f) => f.kind === "audio")) {
    formats.push({ tag: "Audio", note: "", kind: "audio", url: j.music.url, ext: j.music.ext || "mp3" });
  }
  if (!formats.length) throw new ProviderError(404, "saveapi returned no media for this link", false);

  const meta = j.meta || {};
  const first = formats.find((f) => f.kind === "video") || formats[0];
  return {
    status: "success", source: "saveapi.org", platform: j.platform || platform,
    title: meta.title || meta.text || null, author: meta.author || null,
    thumbnail: meta.thumbnail || null, duration: meta.duration ?? null,
    filename: null, needsCreate: false, formats, url: first.url || null,
  };
}

// ---------- provider 2: InterAPI ----------
async function resolveInterapi(url: string, platform: string, env: any): Promise<Resolved> {
  const key = (env.INTERAPI_KEY || "").trim();
  if (!key) throw new ProviderError(503, "InterAPI key not configured", true);
  const slug = INTERAPI_PLATFORMS[platform];
  if (!slug) throw new ProviderError(400, `InterAPI does not cover ${platform}`, false);

  const r = await apiGet(`https://api.interapi.dev/api/v1/${slug}?${new URLSearchParams({ url })}`, { "X-API-Key": key });
  if (r.status !== 200 || !r.json) {
    const retryable = r.status >= 500 || r.status === 429 || r.status === 401 || r.status === 402 || r.status === 403;
    throw new ProviderError(r.status, `interapi ${slug}: ${r.text.slice(0, 120)}`, retryable);
  }
  const j = r.json;
  if (j.status !== "success") throw new ProviderError(400, j.error || j.detail || "InterAPI could not resolve this link", false);

  const formats: Fmt[] = [];
  for (const m of j.media || []) {
    if (!m?.url) continue;
    formats.push({
      tag: m.quality || (m.type === "audio" ? "Audio" : "Video"),
      note: [m.ext, m.bitrate ? `${Math.round(m.bitrate / 1000)} kbps` : ""].filter(Boolean).join(" · "),
      kind: m.type === "audio" ? "audio" : "video", url: m.url, ext: m.ext || null,
    });
  }
  if (!formats.length && j.video_url) formats.push({ tag: "Video", note: "", kind: "video", url: j.video_url });
  if (j.music_url && !formats.some((f) => f.kind === "audio")) {
    formats.push({ tag: "Audio", note: "", kind: "audio", url: j.music_url });
  }
  if (!formats.length) throw new ProviderError(404, "InterAPI returned no media for this link", false);

  const first = formats.find((f) => f.kind === "video") || formats[0];
  return {
    status: "success", source: "interapi.dev", platform,
    title: j.title || null, author: j.author || null, thumbnail: j.thumbnail || null,
    duration: j.duration_sec ?? null, filename: null, needsCreate: false,
    formats, url: first.url || null,
  };
}

// ---------- provider 3: SaverAPI ----------
async function resolveSaverapi(url: string, platform: string, env: any): Promise<Resolved> {
  const key = (env.SAVERAPI_KEY || "").trim();
  if (!key) throw new ProviderError(503, "SaverAPI key not configured", true);

  const r = await apiGet(`https://saverapi.net/api/all-in-one-downloader-api?${new URLSearchParams({ url })}`, { "x-api-key": key });
  if (r.status !== 200 || !r.json) {
    const retryable = r.status >= 500 || r.status === 429 || r.status === 401 || r.status === 402 || r.status === 403;
    throw new ProviderError(r.status, `saverapi: ${r.text.slice(0, 120)}`, retryable);
  }
  const j = r.json;
  if (j.error || !j.download_url) throw new ProviderError(400, j.message || "SaverAPI could not resolve this link", false);

  const fmt: Fmt = {
    tag: "Original", note: j.hosting || "", kind: j.type === "audio" ? "audio" : "video",
    url: j.download_url, ext: j.type === "audio" ? "mp3" : "mp4",
  };
  return {
    status: "success", source: "saverapi.net", platform: j.hosting || platform,
    title: j.caption || null, author: null, thumbnail: j.thumb || null,
    duration: null, filename: null, needsCreate: false, formats: [fmt], url: j.download_url,
  };
}

// ---------- legacy: cobalt-class upstream (self-hosters) ----------
async function resolveCobalt(url: string, c: any): Promise<Response> {
  const upstreamBase = (c.env.UPSTREAM_URL || "").trim();
  const upstreamKey = (c.env.UPSTREAM_API_KEY || "").trim();
  if (!upstreamBase) throw new ProviderError(503, "No resolve upstream configured on this instance.", true);

  const payload: Record<string, unknown> = { url, videoQuality: "1080", downloadMode: "auto" };
  try {
    const resp = await fetch(upstreamBase, {
      method: "POST",
      headers: {
        Accept: "application/json", "Content-Type": "application/json",
        ...(upstreamKey ? { Authorization: `Api-Key ${upstreamKey}` } : {}),
      },
      body: JSON.stringify(payload),
    });
    const text = await resp.text();
    return new Response(text, {
      status: resp.status,
      headers: { "Content-Type": resp.headers.get("Content-Type") || "application/json", ...CORS_HEADERS },
    });
  } catch (e: any) {
    throw new ProviderError(502, `Upstream resolve failed: ${e?.message || "unknown"}`, true);
  }
}

// =====================================================================
// ---- routes ---------------------------------------------------------
// =====================================================================

app.get("/", (c) =>
  c.json({
    service: "VideoLab API",
    version: VERSION,
    docs: "https://github.com/ecomadebisi8-png/video-lab-api",
    endpoints: {
          health: "GET /api/v1/health — health + configured providers",
          proxy: "GET /api/v1/proxy?url=<http(s) url> — CORS-safe streaming proxy (Range supported)",
          resolve: "POST /api/v1/resolve {url, provider?} — provider-routed metadata: formats picker (+ needsCreate for YouTube). Cached 30 min: repeats carry `cached: true` and cost zero credits",
          create: "POST /api/v1/create {url, quality} — builds one YouTube rendition (saveapi.org), returns a signed tunnel link + filename. Builds are cached until the link expires",
          search: "POST /api/v1/search {q, filter?, limit?} — YouTube search (InterAPI): ids, titles, durations, thumbnails for multi-select downloads",
          playlist: "POST /api/v1/playlist {url} — extracts the playlist id and tries the provider chain",
          stats: "GET /api/v1/stats — in-isolate counters + 14 days of D1 rollups + the latest credit snapshot",
      },
    note: "Open access unless API_KEYS is configured on the worker. Provider keys stay server-side.",
  })
);

app.get("/api/v1/health", (c: any) =>
  c.json({
    status: "ok",
    service: "video-lab-api",
    version: VERSION,
    uptime_seconds: uptimeSeconds(),
    providers: {
      saveapi: !!(c.env.SAVEAPI_KEY && String(c.env.SAVEAPI_KEY).trim()),
      interapi: !!(c.env.INTERAPI_KEY && String(c.env.INTERAPI_KEY).trim()),
      saverapi: !!(c.env.SAVERAPI_KEY && String(c.env.SAVERAPI_KEY).trim()),
      cobalt_upstream: !!(c.env.UPSTREAM_URL && String(c.env.UPSTREAM_URL).trim()),
    },
    auth_required: !!(c.env.API_KEYS && String(c.env.API_KEYS).trim()),
  })
);

// Proxy: GET with ?url= (browser-usable directly in <video src> and fetch)
app.get("/api/v1/proxy", async (c) => {
  if (!authorized(c)) return unauthorized();
  const ip = c.req.header("CF-Connecting-IP") || "0.0.0.0";
  if (!rateLimit(ip, 120, 60, "proxy")) return jsonError("Rate limit exceeded (120/min)", 429);
  const target = new URL(c.req.url).searchParams.get("url") || "";
  if (!target) return jsonError("Missing ?url= parameter", 400);
  return proxyFetch(target, c.req.raw);
});

// Proxy: HEAD with ?url= (size probe — forwards a real HEAD so no body is streamed)
app.on("HEAD", "/api/v1/proxy", async (c: any) => {
  if (!authorized(c)) return unauthorized();
  const ip = c.req.header("CF-Connecting-IP") || "0.0.0.0";
  if (!rateLimit(ip, 120, 60, "proxy")) return jsonError("Rate limit exceeded (120/min)", 429);
  const target = new URL(c.req.url).searchParams.get("url") || "";
  if (!target) return jsonError("Missing ?url= parameter", 400);
  let url: URL;
  try { url = new URL(target); } catch { return jsonError("Invalid URL", 400); }
  if (!/^https?:$/.test(url.protocol)) return jsonError("Only http/https URLs", 400);
  if (isBlockedTarget(url)) return jsonError("Forbidden: the proxy only fetches public hosts (no private, loopback or link-local addresses)", 403);
  try {
    const upstream = await fetch(url.toString(), { method: "HEAD", headers: { "User-Agent": UA } });
    const headers = new Headers();
    for (const [k, v] of upstream.headers) headers.set(k, v);
    for (const [k, v] of Object.entries(CORS_HEADERS)) headers.set(k, v);
    headers.delete("content-encoding");
    return new Response(null, { status: upstream.status, headers });
  } catch (e: any) {
    return jsonError(`Upstream HEAD failed: ${e?.message || "unknown"}`, 502);
  }
});

// ---- in-isolate counters (mirrored into D1 daily rollups) ----
const stats = {
  resolves: 0, creates: 0, cacheHits: 0, cacheMisses: 0,
  byProvider: {} as Record<string, number>, creditsEstimate: 0,
};

// ---- durable rollups: one row per day in D1 (created lazily on first write) ----
let statsTablesReady = false;
async function ensureStatsTables(db: any) {
  if (statsTablesReady || !db) return;
  try {
    await db.prepare(`CREATE TABLE IF NOT EXISTS daily_stats (
      day TEXT PRIMARY KEY,
      resolves INTEGER DEFAULT 0,
      creates INTEGER DEFAULT 0,
      cache_hits INTEGER DEFAULT 0,
      credits_est REAL DEFAULT 0,
      by_provider TEXT DEFAULT '{}'
    )`).run();
    await db.prepare(`CREATE TABLE IF NOT EXISTS credit_snapshots (
      day TEXT PRIMARY KEY,
      balance INTEGER,
      plan TEXT,
      requests_180d INTEGER,
      billed INTEGER,
      note TEXT
    )`).run();
    // one row per /api/v1 request: the admin log (30-day retention, cleaned by cron)
    await db.prepare(`CREATE TABLE IF NOT EXISTS request_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL,
      day TEXT NOT NULL,
      ip TEXT,
      route TEXT,
      platform TEXT,
      provider TEXT,
      ok INTEGER DEFAULT 1,
      code INTEGER,
      ms INTEGER
    )`).run();
    await db.prepare(`CREATE INDEX IF NOT EXISTS idx_request_log_day ON request_log(day)`).run();
    await db.prepare(`CREATE INDEX IF NOT EXISTS idx_request_log_route ON request_log(route)`).run();
    await db.prepare(`CREATE INDEX IF NOT EXISTS idx_request_log_ip ON request_log(ip)`).run();
    statsTablesReady = true;
  } catch { /* D1 unavailable — in-memory stats still answer */ }
}

// fire-and-forget row into the request log (never slows the response)
function logRequest(c: any, info: { route: string; platform?: string | null; provider?: string | null; ok: boolean; code: number; ms: number }) {
  const db = c?.env?.video_lab_stats;
  if (!db) return;
  const ip = c.req.header("CF-Connecting-IP") || c.req.header("X-Forwarded-For") || "unknown";
  const run = (async () => {
    try {
      await ensureStatsTables(db);
      await db.prepare(
        `INSERT INTO request_log (ts, day, ip, route, platform, provider, ok, code, ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        Math.floor(Date.now() / 1000), todayKey(), ip, info.route,
        info.platform || null, info.provider || null, info.ok ? 1 : 0, info.code, info.ms
      ).run();
    } catch { /* logging is best-effort */ }
  })();
  try { c.executionCtx?.waitUntil?.(run); } catch { /* ctx-less calls just skip D1 */ }
}

// admin auth: bearer token set on the worker (wrangler secret put ADMIN_TOKEN)
function isAdmin(c: any): boolean {
  const h = c.req.header("Authorization") || "";
  const expected = (c.env?.ADMIN_TOKEN || "").trim();
  if (!expected || !h.startsWith("Bearer ")) return false;
  const got = h.slice(7).trim();
  if (got.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= got.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

function todayKey(): string {
  return new Date().toISOString().slice(0, 10);
}

// bump a day's rollup in D1 (fire-and-forget via waitUntil)
function recordStat(c: any, field: "resolves" | "creates" | "cache_hits", provider?: string, credits = 0) {
  const db = c?.env?.video_lab_stats;
  if (!db) return;
  const col = field === "resolves" ? "resolves" : field === "creates" ? "creates" : "cache_hits";
  const run = (async () => {
    try {
      await ensureStatsTables(db);
      await db.prepare(
        `INSERT INTO daily_stats (day, ${col}, credits_est, by_provider) VALUES (?, 1, ?, ?)
         ON CONFLICT(day) DO UPDATE SET ${col} = ${col} + 1, credits_est = credits_est + ?`
      ).bind(todayKey(), credits, provider ? JSON.stringify({ [provider]: 1 }) : "{}", credits).run();
      if (provider) {
        const row: any = await db.prepare("SELECT by_provider FROM daily_stats WHERE day = ?").bind(todayKey()).first();
        const map = row?.by_provider ? JSON.parse(row.by_provider) : {};
        map[provider] = (map[provider] || 0) + 1;
        await db.prepare("UPDATE daily_stats SET by_provider = ? WHERE day = ?").bind(JSON.stringify(map), todayKey()).run();
      }
    } catch { /* counters are best-effort */ }
  })();
  try { c.executionCtx?.waitUntil?.(run); } catch { /* ctx-less calls (curl tests) just skip D1 */ }
}

// ---- build cache: a created tunnel link is reused until it expires ----
async function buildCacheKey(url: string, quality: string): Promise<Request> {
  return new Request("https://cache.videolab/build/" + encodeURIComponent(url) + "/" + encodeURIComponent(quality), { method: "GET" });
}

// ---- provider retry: transient 429/5xx gets a second and third chance ----
async function withRetry<T>(fn: () => Promise<T>, attempts = 3): Promise<T> {
  let lastErr: any;
  for (let i = 0; i < attempts; i++) {
    try { return await fn(); }
    catch (e: any) {
      lastErr = e;
      const retryable = e instanceof ProviderError && e.retryable;
      if (!retryable || i === attempts - 1) throw e;
      await new Promise((r) => setTimeout(r, 1200 * (i + 1)));
    }
  }
  throw lastErr;
}

// ---- per-IP daily quota: a viral minute must not drain the provider key overnight ----
const daily = new Map<string, { count: number; day: string }>();
function dailyQuota(ip: string, cap: number): { allowed: boolean; left: number } {
  const day = new Date().toISOString().slice(0, 10);
  const rec = daily.get(ip);
  if (!rec || rec.day !== day) {
    daily.set(ip, { count: 1, day });
    return { allowed: true, left: cap - 1 };
  }
  rec.count += 1;
  return { allowed: rec.count <= cap, left: Math.max(0, cap - rec.count) };
}

// ---- resolve cache: same URL inside the TTL costs ZERO provider credits ----
const RESOLVE_CACHE_TTL = 1800; // 30 minutes
function cacheKeyFor(url: string): Request {
  return new Request("https://cache.videolab/resolve/" + encodeURIComponent(url), { method: "GET" });
}

// Unified resolve: accepts POST {url} (frontend) or GET ?url= (curl/testing)
async function resolveHandler(c: any) {
  if (!authorized(c)) return unauthorized();
  const ip = c.req.header("CF-Connecting-IP") || "0.0.0.0";
  if (!rateLimit(ip, 30, 60, "resolve")) return jsonError("Rate limit exceeded (30/min)", 429);
  const quota = dailyQuota(ip, 200); // generous for real use, stops runaway spam
  if (!quota.allowed) {
      return jsonError("Daily resolve quota exceeded for this network (200/day). Try again tomorrow.", 429, { quota_left: 0 });
  }

  let url = "";
  let provider = "auto";
  if (c.req.method === "POST") {
      let body: any;
      try { body = await c.req.json(); } catch { return jsonError("Send JSON: { url }", 400); }
      url = typeof body?.url === "string" ? body.url.trim() : "";
      if (typeof body?.provider === "string" && ["saveapi", "interapi", "saverapi"].includes(body.provider)) provider = body.provider;
  } else {
      url = new URL(c.req.url).searchParams.get("url") || "";
      const p = new URL(c.req.url).searchParams.get("provider") || "auto";
      if (["saveapi", "interapi", "saverapi"].includes(p)) provider = p;
  }
  if (!/^https?:\/\//i.test(url)) return jsonError("Missing or invalid `url` (http/https link)", 400);

  // legacy path: self-hosted cobalt-class upstream wins when configured (never cached)
  if ((c.env.UPSTREAM_URL || "").trim()) {
  stats.resolves += 1;
  return resolveCobalt(url, c);
  }

  const platform = detectPlatform(url);
  try { if (platform) c.set("vl_platform", platform); } catch { /* ctx-less test calls */ }
  if (!platform) return jsonError("Unsupported link. Known platforms: YouTube, TikTok, Instagram, Facebook, X, Pinterest, Likee, Snapchat, Threads, VK, OK, RuTube, 9GAG, Reddit, Twitch.", 400);

  // credit saver: a fresh cached answer skips the provider chain entirely
  const key = cacheKeyFor(url);
  try {
    const hit = await caches.default.match(key);
    if (hit) {
          stats.resolves += 1;
          stats.cacheHits += 1;
          recordStat(c, "cache_hits");
          const body = await hit.text();
      return new Response(body, {
      status: 200,
      headers: { "Content-Type": "application/json", "X-VL-Cache": "hit", ...CORS_HEADERS },
      });
    }
  } catch { /* cache unavailable — fall through to a live resolve */ }
  stats.cacheMisses += 1;

  const all: Record<string, () => Promise<Resolved>> = {
      saveapi: () => resolveSaveapi(url, platform, c.env),
      interapi: () => resolveInterapi(url, platform, c.env),
      saverapi: () => resolveSaverapi(url, platform, c.env),
  };
  const chain: Array<() => Promise<Resolved>> = provider !== "auto"
      ? [all[provider], ...Object.keys(all).filter((k) => k !== provider).map((k) => all[k])]
      : [all.saveapi, all.interapi, all.saverapi];

  const attempts: string[] = [];
  for (const step of chain) {
      try {
        const resolved = await withRetry(step); // transient 429/5xx gets retried before failover
        stats.resolves += 1;
        stats.byProvider[resolved.source] = (stats.byProvider[resolved.source] || 0) + 1;
        const creditCost = resolved.source === "saveapi.org" ? (platform === "youtube" ? 2 : 1.5)
          : resolved.source === "interapi.dev" ? (platform === "youtube" ? 15 : 5) : 2;
        stats.creditsEstimate += creditCost;
        recordStat(c, "resolves", resolved.source, creditCost);
        const payload = { ...resolved, cached: false };
      try { c.set("vl_provider", resolved.source); } catch { /* ctx-less test calls */ }
      const response = c.json(payload);
      // store it for the next caller (never cache failures or incomplete answers)
      try {
        const toCache = new Response(JSON.stringify({ ...resolved, cached: true }), {
          status: 200,
          headers: { "Content-Type": "application/json", "Cache-Control": `public, max-age=${RESOLVE_CACHE_TTL}` },
        });
        await caches.default.put(key, toCache);
      } catch { /* cache full/disabled — fine, it is an optimization */ }
      return response;
  } catch (e: any) {
      if (e instanceof ProviderError) {
        attempts.push(`${e.message}${e.retryable ? "" : " [not retried]"}`);
        if (!e.retryable) {
          return jsonError(e.message, e.status >= 400 && e.status < 600 ? e.status : 502);
        }
      } else {
        attempts.push(`router: ${e?.message || "unknown"}`);
      }
  }
  }
  return jsonError(`All providers failed for this link. ${attempts.join(" | ")}`, 502);
}

app.get("/api/v1/stats", async (c: any) => {
  let history: any[] = [];
  let credits: any = null;
  const db = c.env?.video_lab_stats;
  if (db) {
    try {
      await ensureStatsTables(db);
      const days: any = await db.prepare(
        "SELECT day, resolves, creates, cache_hits, credits_est, by_provider FROM daily_stats ORDER BY day DESC LIMIT 14"
      ).all();
      history = (days?.results ?? []).map((r: any) => ({ ...r, by_provider: r.by_provider ? JSON.parse(r.by_provider) : {} }));
      const snap: any = await db.prepare(
        "SELECT day, balance, plan, requests_180d, billed, note FROM credit_snapshots ORDER BY day DESC LIMIT 1"
      ).first();
      if (snap) credits = { ...snap, probes: snap.note ? JSON.parse(snap.note) : null, note: undefined };
    } catch { /* D1 empty or cold — in-memory counters still answer */ }
  }
  return c.json({
    status: "ok",
    version: VERSION,
    uptime_seconds: uptimeSeconds(),
    ...stats,
    cache_ttl_seconds: RESOLVE_CACHE_TTL,
    daily: history,
    credits,
  })
});

app.post("/api/v1/resolve", resolveHandler);
app.get("/api/v1/resolve", resolveHandler);

// Build one YouTube rendition (saveapi.org tunnel link). 10 credits per call upstream.
// A build is reused from cache until the tunnel link expires, so preview + download
// and quick retries cost one build, not one per click.
app.post("/api/v1/create", async (c: any) => {
  if (!authorized(c)) return unauthorized();
  const ip = c.req.header("CF-Connecting-IP") || "0.0.0.0";
  if (!rateLimit(ip, 20, 60, "write")) return jsonError("Rate limit exceeded (20/min)", 429);

  let body: any;
  try { body = await c.req.json(); } catch { return jsonError("Send JSON: { url, quality }", 400); }
  const url = typeof body?.url === "string" ? body.url.trim() : "";
  const quality = typeof body?.quality === "string" ? body.quality.trim() : "720p";
  if (!/^https?:\/\//i.test(url)) return jsonError("Missing or invalid `url`", 400);

  const key = (c.env.SAVEAPI_KEY || "").trim();
  if (!key) return jsonError("SAVEAPI_KEY is not configured on this worker (needed for /create)", 503);
  if (detectPlatform(url) !== "youtube") return jsonError("/create currently builds YouTube renditions only (quality picker from /resolve)", 400);
  try { c.set("vl_platform", "youtube"); c.set("vl_provider", "saveapi.org"); } catch { /* ctx-less test calls */ }

  // build cache: reuse an unexpired tunnel link instead of re-buying the video
  const bkey = await buildCacheKey(url, quality);
  try {
    const hit = await caches.default.match(bkey);
    if (hit) {
      const j: any = await hit.json();
      if (j?.expires && j.expires > Math.floor(Date.now() / 1000)) {
        return c.json({ ...j, cached: true });
      }
    }
  } catch { /* cache miss — build it */ }

  const r = await withRetry(() => apiGet(
    `https://api.saveapi.org/v1/youtube/create?${new URLSearchParams({ url, quality })}`,
    { Authorization: `Bearer ${key}` }
  )).catch((e: any) => ({ status: e?.status ?? 502, json: null, text: String(e?.message ?? "upstream failed") }) as any);
  stats.creates += 1;
  stats.creditsEstimate += 10; // youtube/create is 10 credits upstream
  recordStat(c, "creates", "saveapi.org", 10);
  if (r.status !== 200 || !r.json?.url) {
    return jsonError(`saveapi youtube/create failed: ${String(r.text).slice(0, 160)}`, r.status >= 400 && r.status < 600 ? r.status : 502);
  }
  const j = r.json;
  const payload = {
    status: "success",
    source: "saveapi.org",
    platform: "youtube",
    url: j.url,               // signed tunnel link, expires at j.expires
    filename: j.filename || null,
    quality: j.quality || quality,
    ext: j.ext || "mp4",
    file_size: j.file_size ?? null,
    file_size_str: j.file_size_str || null,
    expires: j.expires ?? null,
    title: j.title || null,
    cached: false,
  };
  // cache the build until the tunnel link itself expires (min 60s)
  if (j.expires) {
    const ttl = Math.max(60, Math.min(3600, j.expires - Math.floor(Date.now() / 1000)));
    try {
      await caches.default.put(bkey, new Response(JSON.stringify({ ...payload, cached: true }), {
        status: 200,
        headers: { "Content-Type": "application/json", "Cache-Control": `public, max-age=${ttl}` },
      }));
    } catch { /* cache full — fine */ }
  }
  return c.json(payload);
});

// ---- YouTube search (InterAPI): powers multi-select downloads ----
app.all("/api/v1/search", async (c: any) => {
  if (!authorized(c)) return unauthorized();
  const ip = c.req.header("CF-Connecting-IP") || "0.0.0.0";
  if (!rateLimit(ip, 20, 60, "write")) return jsonError("Rate limit exceeded (20/min)", 429);

  let q = "", filter = "video", limit = 25;
  if (c.req.method === "POST") {
    let body: any;
    try { body = await c.req.json(); } catch { return jsonError("Send JSON: { q, filter?, limit? }", 400); }
    q = typeof body?.q === "string" ? body.q.trim() : "";
    if (typeof body?.filter === "string") filter = body.filter.trim();
    if (typeof body?.limit === "number") limit = Math.max(1, Math.min(99, Math.floor(body.limit)));
  } else {
    const u = new URL(c.req.url);
    q = u.searchParams.get("q") || "";
    filter = u.searchParams.get("filter") || "video";
    limit = Math.max(1, Math.min(99, parseInt(u.searchParams.get("limit") || "25", 10) || 25));
  }
  if (!q) return jsonError("Missing `q` (search term)", 400); // validation never consumes quota
  const quota = dailyQuota(ip, 200);
  if (!quota.allowed) return jsonError("Daily search quota exceeded for this network (200/day).", 429);

  const key = (c.env.INTERAPI_KEY || "").trim();
  if (!key) return jsonError("INTERAPI_KEY is not configured on this worker (needed for /search)", 503);

  const r = await withRetry(() => apiGet(
    `https://api.interapi.dev/api/v1/youtube/search?${new URLSearchParams({ q, filter, limit: String(limit) })}`,
    { "X-API-Key": key }
  )).catch((e: any) => ({ status: e?.status ?? 502, json: null, text: String(e?.message ?? "search failed") }) as any);
  if (r.status !== 200 || !r.json?.results) {
    return jsonError(`search failed: ${String(r.text).slice(0, 160)}`, r.status >= 400 && r.status < 600 ? r.status : 502);
  }
  stats.resolves += 1;
  stats.creditsEstimate += 6; // interapi search is 6 credits per successful response
  recordStat(c, "resolves", "interapi.dev", 6);
  try { c.set("vl_platform", "youtube"); c.set("vl_provider", "interapi.dev"); } catch { /* ctx-less test calls */ }
  const results = (r.json.results || []).map((x: any) => ({
    id: x.id || null,
    title: x.title || null,
    url: x.url || null,
    author: x.author || null,
    duration: x.duration_sec ?? null,
    thumbnail: x.thumbnail || null,
    kind: x.kind || null,
  }));
  return c.json({ status: "success", source: "interapi.dev", query: q, filter, count: results.length, results });
});

// ---- Playlist links: extract the id and try the provider chain ----
// No provider lists playlist items from a URL today (verified Dec 2026: saveapi
// rejects playlist URLs with INVALID_URL, YouTube itself consent-walls datacenter
// IPs). The route still tries, so a provider adding support lights up for free,
// and it returns the playlist id + a clear hint so the UI can offer search instead.
app.all("/api/v1/playlist", async (c: any) => {
  if (!authorized(c)) return unauthorized();
  const ip = c.req.header("CF-Connecting-IP") || "0.0.0.0";
  if (!rateLimit(ip, 20, 60, "write")) return jsonError("Rate limit exceeded (20/min)", 429);

  let url = "";
  if (c.req.method === "POST") {
    let body: any;
    try { body = await c.req.json(); } catch { return jsonError("Send JSON: { url }", 400); }
    url = typeof body?.url === "string" ? body.url.trim() : "";
  } else {
    url = new URL(c.req.url).searchParams.get("url") || "";
  }
  const listMatch = url.match(/[?&]list=([A-Za-z0-9_-]+)/);
  if (!listMatch) return jsonError("Not a playlist link (no list= id found)", 400);
  const playlistId = listMatch[1];

  // provider attempt: a refusal costs ~0.1 credits, success would return items
  const saveapiKey = (c.env.SAVEAPI_KEY || "").trim();
  if (saveapiKey) {
    const r = await apiGet(`https://api.saveapi.org/v1/download?${new URLSearchParams({ url })}`, { Authorization: `Bearer ${saveapiKey}` });
    const j: any = r.json;
    if (r.status === 200 && j?.success !== false && Array.isArray(j?.medias) && j.medias.length > 1) {
      stats.resolves += 1;
      stats.creditsEstimate += 1.5;
      recordStat(c, "resolves", "saveapi.org", 1.5);
      const items = j.medias.filter((m: any) => m?.url).map((m: any) => ({
        title: m.title || j.meta?.title || null, url: m.url, duration: j.meta?.duration ?? null,
        thumbnail: j.meta?.thumbnail || null,
      }));
      return c.json({ status: "success", source: "saveapi.org", playlist: playlistId, count: items.length, items });
    }
  }
  return c.json({
    status: "unsupported",
    playlist: playlistId,
    message: "No provider lists playlist items from a link yet. Use search instead, or self-host yt-dlp and set UPSTREAM_PLAYLIST_URL.",
    items: [],
  }, 200);
});

/* ---- admin: read the request log (bearer token from `wrangler secret put ADMIN_TOKEN`) ---- */
app.get("/api/v1/admin/summary", async (c: any) => {
  if (!isAdmin(c)) return unauthorized();
  const days = Math.max(1, Math.min(90, parseInt(new URL(c.req.url).searchParams.get("days") || "7", 10) || 7));
  const db = c.env.video_lab_stats;
  if (!db) return jsonError("D1 not configured on this worker", 503);
  await ensureStatsTables(db);
  const since = new Date(Date.now() - days * 86400_000).toISOString().slice(0, 10);
  const [byRoute, byPlatform, byDay, topIps, totalsRow] = await Promise.all([
    db.prepare(`SELECT route, COUNT(*) n, SUM(ok) ok_n, ROUND(AVG(ms)) avg_ms FROM request_log WHERE day >= ? GROUP BY route ORDER BY n DESC`).bind(since).all(),
    db.prepare(`SELECT platform, COUNT(*) n FROM request_log WHERE day >= ? AND platform IS NOT NULL GROUP BY platform ORDER BY n DESC`).bind(since).all(),
    db.prepare(`SELECT day, COUNT(*) n, SUM(ok) ok_n FROM request_log WHERE day >= ? GROUP BY day ORDER BY day DESC`).bind(since).all(),
    db.prepare(`SELECT ip, COUNT(*) n, SUM(ok) ok_n FROM request_log WHERE day >= ? GROUP BY ip ORDER BY n DESC LIMIT 25`).bind(since).all(),
    db.prepare(`SELECT COUNT(*) n, COUNT(DISTINCT ip) ips, SUM(ok) ok_n, SUM(code >= 400) err_n FROM request_log WHERE day >= ?`).bind(since).first(),
  ]);
  const daily: any = await db.prepare(`SELECT day, resolves, creates, cache_hits, credits_est, by_provider FROM daily_stats WHERE day >= ? ORDER BY day DESC`).bind(since).all();
  return c.json({
    status: "ok",
    window_days: days,
    totals: {
      requests: totalsRow?.n ?? 0,
      unique_ips: totalsRow?.ips ?? 0,
      ok: totalsRow?.ok_n ?? 0,
      errors: totalsRow?.err_n ?? 0,
    },
    by_route: (byRoute.results || []).map((r: any) => ({ route: r.route, requests: r.n, ok: r.ok_n, avg_ms: r.avg_ms })),
    by_platform: (byPlatform.results || []).map((r: any) => ({ platform: r.platform, requests: r.n })),
    by_day: (byDay.results || []).map((r: any) => ({ day: r.day, requests: r.n, ok: r.ok_n })),
    top_ips: (topIps.results || []).map((r: any) => ({ ip: r.ip, requests: r.n, ok: r.ok_n })),
    daily_rollups: (daily.results || []).map((r: any) => ({ ...r, by_provider: r.by_provider ? JSON.parse(r.by_provider) : {} })),
  });
});

app.get("/api/v1/admin/logs", async (c: any) => {
  if (!isAdmin(c)) return unauthorized();
  const db = c.env.video_lab_stats;
  if (!db) return jsonError("D1 not configured on this worker", 503);
  await ensureStatsTables(db);
  const q = new URL(c.req.url).searchParams;
  const limit = Math.max(1, Math.min(500, parseInt(q.get("limit") || "100", 10) || 100));
  const route = q.get("route") || "";
  const platform = q.get("platform") || "";
  const ip = q.get("ip") || "";
  const onlyErrors = q.get("ok") === "0";
  const conds: string[] = [];
  const binds: any[] = [];
  if (route) { conds.push("route = ?"); binds.push(route); }
  if (platform) { conds.push("platform = ?"); binds.push(platform); }
  if (ip) { conds.push("ip = ?"); binds.push(ip); }
  if (onlyErrors) conds.push("ok = 0");
  const where = conds.length ? "WHERE " + conds.join(" AND ") : "";
  const rows: any = await db.prepare(
    `SELECT id, ts, day, ip, route, platform, provider, ok, code, ms FROM request_log ${where} ORDER BY id DESC LIMIT ?`
  ).bind(...binds, limit).all();
  return c.json({
    status: "ok",
    count: (rows.results || []).length,
    logs: (rows.results || []).map((r: any) => ({
      id: r.id, at: new Date(r.ts * 1000).toISOString(), day: r.day,
      ip: r.ip, route: r.route, platform: r.platform, provider: r.provider,
      ok: !!r.ok, code: r.code, ms: r.ms,
    })),
  });
});

// verify a token without pulling the whole log (the admin page calls this first)
app.post("/api/v1/admin/login", async (c: any) => {
  let body: any = {};
  try { body = await c.req.json(); } catch { /* empty body — fall back to the header */ }
  const fromHeader = (c.req.header("Authorization") || "").replace(/^Bearer\s+/i, "").trim();
  const token = (typeof body?.token === "string" ? body.token : "") || fromHeader;
  const expected = (c.env.ADMIN_TOKEN || "").trim();
  if (!expected) return jsonError("ADMIN_TOKEN is not configured on this worker", 503);
  if (token !== expected) return jsonError("Invalid admin token", 401);
  return c.json({ status: "ok", admin: true });
});

app.notFound((c) => jsonError(`No route for ${c.req.method} ${new URL(c.req.url).pathname}`, 404));

export default app;

/* ---- daily credit + failover monitor (cron: 08:00 UTC) ----
   Reads saveapi's free /v1/me (balance) + /v1/usage (180d history), stores a
   snapshot in D1, and pings ALERT_WEBHOOK_URL when credits run low or a
   provider looks broken. Set the webhook with:
     npx wrangler secret put ALERT_WEBHOOK_URL                              */
export const scheduled = async (_event: ScheduledEvent, env: any, ctx: ExecutionContext) => {
    ctx.waitUntil((async () => {
      const key = (env.SAVEAPI_KEY || "").trim();
      const min = parseInt(env.ALERT_CREDITS_MIN || "100", 10) || 0;
      if (!key || !env.video_lab_stats) return;

      const probes: Array<{ ok: boolean; detail: string }> = [];
      let balance: number | null = null, plan: string | null = null;
      try {
        const me = await apiGet("https://api.saveapi.org/v1/me", { Authorization: `Bearer ${key}` });
        if (me.status === 200 && me.json) {
          // shape: { key, plan, credits: { balance, ... } } (docs: same numbers as the dashboard)
          balance = me.json.credits?.balance ?? me.json.credits_remaining ?? me.json.balance ?? null;
          plan = me.json.plan ?? null;
          probes.push({ ok: true, detail: `saveapi /v1/me ok (balance=${balance ?? "?"})` });
        } else {
          probes.push({ ok: false, detail: `saveapi /v1/me -> HTTP ${me.status}` });
        }
      } catch (e: any) {
        probes.push({ ok: false, detail: `saveapi /v1/me unreachable: ${e?.message ?? "unknown"}` });
      }
      let requests180d: number | null = null, billed: number | null = null;
      try {
        const usage = await apiGet("https://api.saveapi.org/v1/usage", { Authorization: `Bearer ${key}` });
        if (usage.status === 200 && usage.json) {
          const days = Array.isArray(usage.json.days) ? usage.json.days : [];
          requests180d = days.reduce((a: number, d: any) => a + (d?.requests ?? 0), 0);
          billed = days.reduce((a: number, d: any) => a + (d?.billed ?? 0), 0);
          probes.push({ ok: true, detail: `saveapi /v1/usage ok (${requests180d} requests / 180d)` });
        } else {
          probes.push({ ok: false, detail: `saveapi /v1/usage -> HTTP ${usage.status}` });
        }
      } catch (e: any) {
        probes.push({ ok: false, detail: `saveapi /v1/usage unreachable: ${e?.message ?? "unknown"}` });
      }

      try {
        await ensureStatsTables(env.video_lab_stats);
        await env.video_lab_stats.prepare(
          `INSERT INTO credit_snapshots (day, balance, plan, requests_180d, billed, note)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(day) DO UPDATE SET balance = excluded.balance, plan = excluded.plan,
             requests_180d = excluded.requests_180d, billed = excluded.billed, note = excluded.note`
        ).bind(todayKey(), balance, plan, requests180d, billed, JSON.stringify(probes)).run();
        // request-log retention: keep 30 days (the admin history page reads this)
        const cutoff = new Date(Date.now() - 30 * 86400_000).toISOString().slice(0, 10);
        await env.video_lab_stats.prepare("DELETE FROM request_log WHERE day < ?").bind(cutoff).run();
      } catch { /* snapshot is best-effort */ }

      const low = min > 0 && balance !== null && balance < min;
      const broken = probes.some((p) => !p.ok);
      if ((low || broken) && env.ALERT_WEBHOOK_URL) {
        const message = low
          ? `saveapi.org credits low: ${balance} left (threshold ${min})`
          : `saveapi.org probe failing: ${probes.filter((p) => !p.ok).map((p) => p.detail).join("; ")}`;
        try {
          await fetch(env.ALERT_WEBHOOK_URL, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              type: low ? "credits_low" : "provider_failing",
                            message, balance, plan, requests180d, probes, at: new Date().toISOString(),
            }),
          });
        } catch { /* alert delivery is best-effort */ }
      }
    })());
    };