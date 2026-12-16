/* VideoLab API v1.1.0 — Cloudflare Worker (Hono + TypeScript)
   Free CORS proxy + provider-routed video resolver for the VideoLab downloader.
   Stateless, zero paid dependencies. Open-source ready.

   v1.1.0 architecture:
     POST /api/v1/resolve  {url}  -> provider chain picks the platform, normalizes to one JSON shape
       YouTube:  saveapi.org /v1/youtube/info (picker, needsCreate) -> InterAPI -> SaverAPI
       Other:    saveapi.org /v1/download (direct urls) -> InterAPI -> SaverAPI
       Legacy:   UPSTREAM_URL cobalt-class upstream still wins when configured (self-hosters)
     POST /api/v1/create   {url, quality} -> builds one YouTube rendition (saveapi tunnel link)
   Providers fall back automatically on 401/402/403/429/5xx/network failures. */
import { Hono } from "hono";

const app = new Hono();
const VERSION = "1.1.0";
const STARTED = new Date().toISOString();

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

async function proxyFetch(target: string, req: Request): Promise<Response> {
  let url: URL;
  try { url = new URL(target); } catch { return jsonError("Invalid URL", 400); }
  if (!/^https?:$/.test(url.protocol)) return jsonError("Only http/https URLs", 400);

  const forward = new Request(url.toString(), {
    method: "GET",
    headers: req.headers, // preserves Range for video seeking
  });
  forward.headers.delete("host");
  for (const h of PROXY_HOP_BY_HOP) forward.headers.delete(h);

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

function sanitizeFilename(name: string, ext: string): string {
  const base = (name || "video").replace(/[\\/:*?"<>|]+/g, "_").slice(0, 80);
  return /\.\w{2,5}$/.test(base) ? base : base + ext;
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
    uptime_since: STARTED,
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

// Unified resolve: accepts POST {url} (frontend) or GET ?url= (curl/testing)
async function resolveHandler(c: any) {
  if (!authorized(c)) return unauthorized();
  const ip = c.req.header("CF-Connecting-IP") || "0.0.0.0";
  if (!rateLimit(ip, 30, 60)) return jsonError("Rate limit exceeded (30/min)", 429);

  let url = "";
  if (c.req.method === "POST") {
    let body: any;
    try { body = await c.req.json(); } catch { return jsonError("Send JSON: { url }", 400); }
    url = typeof body?.url === "string" ? body.url.trim() : "";
  } else {
    url = new URL(c.req.url).searchParams.get("url") || "";
  }
  if (!/^https?:\/\//i.test(url)) return jsonError("Missing or invalid `url` (http/https link)", 400);

  // legacy path: self-hosted cobalt-class upstream wins when configured
  if ((c.env.UPSTREAM_URL || "").trim()) {
    return resolveCobalt(url, c);
  }

  const platform = detectPlatform(url);
  if (!platform) return jsonError("Unsupported link. Known platforms: YouTube, TikTok, Instagram, Facebook, X, Pinterest, Likee, Snapchat, Threads, VK, OK, RuTube, 9GAG, Reddit, Twitch.", 400);

  const chain: Array<() => Promise<Resolved>> =
    platform === "youtube"
      ? [() => resolveSaveapi(url, platform, c.env), () => resolveInterapi(url, platform, c.env), () => resolveSaverapi(url, platform, c.env)]
      : [() => resolveSaveapi(url, platform, c.env), () => resolveInterapi(url, platform, c.env), () => resolveSaverapi(url, platform, c.env)];

  const attempts: string[] = [];
  for (const step of chain) {
    try {
      return c.json(await step());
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