/* VideoLab API v1.0.0 — Cloudflare Worker (Hono + TypeScript)
   Free CORS proxy + video resolve endpoint for the VideoLab downloader.
   Stateless, zero paid dependencies. Open-source ready. */
import { Hono } from "hono";

const app = new Hono();
const VERSION = "1.0.0";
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

// ---- Resolve endpoint (cobalt-class upstream, server-side key) ----
async function resolveHandler(c: any) {
  if (!authorized(c)) return unauthorized();
  const ip = c.req.header("CF-Connecting-IP") || "0.0.0.0";
  if (!rateLimit(ip, 30, 60)) return jsonError("Rate limit exceeded (30/min)", 429);

  let body: any;
  try { body = await c.req.json(); } catch { return jsonError("Send JSON: { url, videoQuality?, downloadMode?, audioFormat? }", 400); }
  const url = typeof body?.url === "string" ? body.url.trim() : "";
  if (!/^https?:\/\//i.test(url)) return jsonError("Missing or invalid `url`", 400);

  const upstreamBase = (c.env.UPSTREAM_URL || "").trim();
  const upstreamKey = (c.env.UPSTREAM_API_KEY || "").trim();

  // No upstream configured: clear, actionable error (frontend shows it as-is)
  if (!upstreamBase) {
    return jsonError(
      "No resolve upstream configured on this instance. Deploy with UPSTREAM_URL set (a cobalt-class API), or use the /api/v1/proxy endpoint for direct links.",
      503
    );
  }

  const payload: Record<string, unknown> = {
    url,
    videoQuality: body.videoQuality || "1080",
    downloadMode: body.downloadMode || "auto",
  };
  if (body.audioFormat) payload.audioFormat = body.audioFormat;

  try {
    const resp = await fetch(upstreamBase, {
      method: "POST",
      headers: {
        "Accept": "application/json",
        "Content-Type": "application/json",
        ...(upstreamKey ? { "Authorization": `Api-Key ${upstreamKey}` } : {}),
      },
      body: JSON.stringify(payload),
    });
    const text = await resp.text();
    return new Response(text, {
      status: resp.status,
      headers: { "Content-Type": resp.headers.get("Content-Type") || "application/json", ...CORS_HEADERS },
    });
  } catch (e: any) {
    return jsonError(`Upstream resolve failed: ${e?.message || "unknown"}`, 502);
  }
}

// ---- routes: /, /api/v1/health, /api/v1/proxy, /api/v1/resolve ----
app.get("/", (c) =>
  c.json({
    service: "VideoLab API",
    version: VERSION,
    docs: "https://github.com/ecomadebisi8-png/video-lab-api",
    endpoints: {
      health: "GET /api/v1/health",
      proxy: "GET /api/v1/proxy?url=<http(s) url> — CORS-safe streaming proxy (Range supported)",
      resolve: "POST /api/v1/resolve {url, videoQuality?, downloadMode?, audioFormat?} — cobalt-class metadata resolver",
    },
    note: "Open access unless API_KEYS is configured on the worker.",
  })
);

app.get("/api/v1/health", (c: any) =>
  c.json({
    status: "ok",
    service: "video-lab-api",
    version: VERSION,
    uptime_since: STARTED,
    resolve_upstream: !!(c.env.UPSTREAM_URL && String(c.env.UPSTREAM_URL).trim()),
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

app.post("/api/v1/resolve", resolveHandler);

app.notFound((c) => jsonError(`No route for ${c.req.method} ${new URL(c.req.url).pathname}`, 404));

export default app;