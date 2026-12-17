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
const VERSION = "1.2.0";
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
  "Access-Control-Allow-Headers": "Content-Type, X-API-Key, Range",
  "Access-Control-Max-Age": "86400",
};

app.use("*", async (c, next) => {
  await next();
  for (const [k, v] of Object.entries(CORS_HEADERS)) c.res.headers.set(k, v);
});
app.options("*", (c) => new Response(null, { status: 204, headers: CORS_HEADERS }));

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

// ---- tiny per-IP rate limiter (per-isolate memory; resets on deploy) ----
const hits = new Map<string, { count: number; reset: number }>();
function rateLimit(ip: string, limit = 60, windowSec = 60): boolean {
  const now = Math.floor(Date.now() / 1000);
  const rec = hits.get(ip);
  if (!rec || now > rec.reset) {
    hits.set(ip, { count: 1, reset: now + windowSec });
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
      resolve: "POST /api/v1/resolve {url} — provider-routed metadata: formats picker (+ needsCreate for YouTube)",
      create: "POST /api/v1/create {url, quality} — builds one YouTube rendition (saveapi.org), returns a signed tunnel link",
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
  if (!rateLimit(ip, 120, 60)) return jsonError("Rate limit exceeded (120/min)", 429);
  const target = new URL(c.req.url).searchParams.get("url") || "";
  if (!target) return jsonError("Missing ?url= parameter", 400);
  return proxyFetch(target, c.req.raw);
});

// Proxy: HEAD with ?url= (size probe — forwards a real HEAD so no body is streamed)
app.on("HEAD", "/api/v1/proxy", async (c: any) => {
  if (!authorized(c)) return unauthorized();
  const ip = c.req.header("CF-Connecting-IP") || "0.0.0.0";
  if (!rateLimit(ip, 120, 60)) return jsonError("Rate limit exceeded (120/min)", 429);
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

// ---- in-isolate counters (resets on deploy; D1 persistence is a later release) ----
const stats = {
  resolves: 0, creates: 0, cacheHits: 0, cacheMisses: 0,
  byProvider: {} as Record<string, number>, creditsEstimate: 0,
};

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
  if (!rateLimit(ip, 30, 60)) return jsonError("Rate limit exceeded (30/min)", 429);
  const quota = dailyQuota(ip, 200); // generous for real use, stops runaway spam
  if (!quota.allowed) {
    return jsonError("Daily resolve quota exceeded for this network (200/day). Try again tomorrow.", 429, { quota_left: 0 });
  }

  let url = "";
  if (c.req.method === "POST") {
    let body: any;
    try { body = await c.req.json(); } catch { return jsonError("Send JSON: { url }", 400); }
    url = typeof body?.url === "string" ? body.url.trim() : "";
  } else {
    url = new URL(c.req.url).searchParams.get("url") || "";
  }
  if (!/^https?:\/\//i.test(url)) return jsonError("Missing or invalid `url` (http/https link)", 400);

  // legacy path: self-hosted cobalt-class upstream wins when configured (never cached)
  if ((c.env.UPSTREAM_URL || "").trim()) {
    stats.resolves += 1;
    return resolveCobalt(url, c);
  }

  const platform = detectPlatform(url);
  if (!platform) return jsonError("Unsupported link. Known platforms: YouTube, TikTok, Instagram, Facebook, X, Pinterest, Likee, Snapchat, Threads, VK, OK, RuTube, 9GAG, Reddit, Twitch.", 400);

  // credit saver: a fresh cached answer skips the provider chain entirely
  const key = cacheKeyFor(url);
  try {
    const hit = await caches.default.match(key);
    if (hit) {
      stats.resolves += 1;
      stats.cacheHits += 1;
      const body = await hit.text();
      return new Response(body, {
        status: 200,
        headers: { "Content-Type": "application/json", "X-VL-Cache": "hit", ...CORS_HEADERS },
      });
    }
  } catch { /* cache unavailable — fall through to a live resolve */ }
  stats.cacheMisses += 1;

  const chain: Array<() => Promise<Resolved>> = [
    () => resolveSaveapi(url, platform, c.env),
    () => resolveInterapi(url, platform, c.env),
    () => resolveSaverapi(url, platform, c.env),
  ];

  const attempts: string[] = [];
  for (const step of chain) {
    try {
      const resolved = await step();
      stats.resolves += 1;
      stats.byProvider[resolved.source] = (stats.byProvider[resolved.source] || 0) + 1;
      // youtube picker is free upstream; a direct resolve is the priced call
      if (resolved.source === "saveapi.org") stats.creditsEstimate += platform === "youtube" ? 2 : 1.5;
      else if (resolved.source === "interapi.dev") stats.creditsEstimate += platform === "youtube" ? 15 : 5;
      else stats.creditsEstimate += 2;
      const payload = { ...resolved, cached: false };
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

app.get("/api/v1/stats", (c) =>
  c.json({
    status: "ok",
    version: VERSION,
    uptime_seconds: uptimeSeconds(),
    note: "Counters live in one isolate and reset on deploy; D1 persistence lands in a later release.",
    ...stats,
    cache_ttl_seconds: RESOLVE_CACHE_TTL,
  })
);

app.post("/api/v1/resolve", resolveHandler);
app.get("/api/v1/resolve", resolveHandler);

// Build one YouTube rendition (saveapi.org tunnel link). 10 credits per call upstream.
app.post("/api/v1/create", async (c: any) => {
  if (!authorized(c)) return unauthorized();
  const ip = c.req.header("CF-Connecting-IP") || "0.0.0.0";
  if (!rateLimit(ip, 20, 60)) return jsonError("Rate limit exceeded (20/min)", 429);

  let body: any;
  try { body = await c.req.json(); } catch { return jsonError("Send JSON: { url, quality }", 400); }
  const url = typeof body?.url === "string" ? body.url.trim() : "";
  const quality = typeof body?.quality === "string" ? body.quality.trim() : "720p";
  if (!/^https?:\/\//i.test(url)) return jsonError("Missing or invalid `url`", 400);

  const key = (c.env.SAVEAPI_KEY || "").trim();
  if (!key) return jsonError("SAVEAPI_KEY is not configured on this worker (needed for /create)", 503);
  if (detectPlatform(url) !== "youtube") return jsonError("/create currently builds YouTube renditions only (quality picker from /resolve)", 400);

  const r = await apiGet(
    `https://api.saveapi.org/v1/youtube/create?${new URLSearchParams({ url, quality })}`,
    { Authorization: `Bearer ${key}` }
  );
  stats.creates += 1;
  stats.creditsEstimate += 10; // youtube/create is 10 credits upstream
  if (r.status !== 200 || !r.json?.url) {
    return jsonError(`saveapi youtube/create failed: ${r.text.slice(0, 160)}`, r.status >= 400 && r.status < 600 ? r.status : 502);
  }
  const j = r.json;
  return c.json({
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
  });
});

app.notFound((c) => jsonError(`No route for ${c.req.method} ${new URL(c.req.url).pathname}`, 404));

export default app;