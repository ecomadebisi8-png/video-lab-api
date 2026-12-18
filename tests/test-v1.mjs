/* VideoLab API v1.1.0 — live tests (per project rule: all suites in one file, grows per release)
   Note: the provider-path tests spend real credits upstream (about 14 per full run:
   TikTok resolve 1.5, YouTube info 2, YouTube create 10, plus free checks). */
const BASE = "https://video-lab-api.ecomadebisi8-94e.workers.dev";
let pass = 0, fail = 0;
const ok = (name, cond, detail = "") => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${detail ? " — " + detail : ""}`);
  cond ? pass++ : fail++;
};

// 1. health
{
  const r = await fetch(BASE + "/api/v1/health");
  const j = await r.json();
  ok("health 200 + ok", r.status === 200 && j.status === "ok", `v${j.version}`);
  ok("health CORS header", (r.headers.get("Access-Control-Allow-Origin") || "") === "*");
  ok("health reports the current version", typeof j.version === "string" && j.version.length > 0, j.version);
  ok("health shows all 3 providers configured", j.providers?.saveapi && j.providers?.interapi && j.providers?.saverapi, JSON.stringify(j.providers));
}

// 2. root info
{
  const r = await fetch(BASE + "/");
  const j = await r.json();
  ok("root service info", r.status === 200 && j.service === "VideoLab API" && !!j.endpoints.resolve && !!j.endpoints.create);
}

// 3. proxy a real video (server-side fetch bypasses browser CORS)
{
  const url = encodeURIComponent("https://test-videos.co.uk/vids/bigbuckbunny/mp4/h264/360/Big_Buck_Bunny_360_10s_1MB.mp4");
  const r = await fetch(BASE + "/api/v1/proxy?url=" + url);
  ok("proxy 200 on real video", r.status === 200, `content-type=${r.headers.get("content-type")}`);
  ok("proxy CORS header", (r.headers.get("Access-Control-Allow-Origin") || "") === "*");
  const buf = new Uint8Array(await r.arrayBuffer());
  ok("proxy streams real bytes", buf.length > 100000, `${(buf.length / 1024).toFixed(0)} KB`);
  ok("proxy mp4 magic bytes", buf[4] === 0x66 && buf[5] === 0x74 && buf[6] === 0x79 && buf[7] === 0x70, "ftyp box");
}

// 4. Range request through proxy (video seeking)
{
  const url = encodeURIComponent("https://test-videos.co.uk/vids/bigbuckbunny/mp4/h264/360/Big_Buck_Bunny_360_10s_1MB.mp4");
  const r = await fetch(BASE + "/api/v1/proxy?url=" + url, { headers: { Range: "bytes=0-1023" } });
  ok("proxy Range 206", r.status === 206, `status=${r.status} cr=${r.headers.get("content-range")}`);
}

// 5. provider router: TikTok resolve via saveapi.org (1.5 credits)
{
  const r = await fetch(BASE + "/api/v1/resolve", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url: "https://www.tiktok.com/@zachking/video/6768504823336815877" }),
  });
  const j = await r.json();
  ok("resolve tiktok 200", r.status === 200 && j.status === "success", `source=${j.source}`);
  ok("resolve tiktok source=saveapi.org", j.source === "saveapi.org");
  ok("resolve tiktok has direct formats", Array.isArray(j.formats) && j.formats.length > 0 && !!j.formats[0].url, `${j.formats?.length} formats`);
  ok("resolve tiktok top-level url for download", typeof j.url === "string" && j.url.startsWith("http"));
  ok("resolve tiktok title present", !!j.title);
}

// 6. provider router: YouTube resolve -> quality picker (2 credits)
{
  const r = await fetch(BASE + "/api/v1/resolve", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url: "https://youtu.be/dQw4w9WgXcQ" }),
  });
  const j = await r.json();
  ok("resolve youtube 200", r.status === 200 && j.status === "success", `source=${j.source}`);
  ok("resolve youtube needsCreate (picker flow)", j.needsCreate === true);
  ok("resolve youtube quality picker", (j.formats || []).some((f) => f.tag === "720p" && f.kind === "video"), j.formats?.map((f) => f.tag).join(","));
  ok("resolve youtube audio options", (j.formats || []).some((f) => f.kind === "audio" && /mp3/.test(f.tag)));
  ok("resolve youtube sizes are bytes (not MB-squared)", (j.formats || []).every((f) => f.size == null || (f.size > 1000 && f.size < 2e9)), j.formats?.[0]?.size);
}

// 7. youtube create: build 144p rendition, get signed tunnel link (10 credits)
let tunnel = "";
{
  const r = await fetch(BASE + "/api/v1/create", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url: "https://youtu.be/dQw4w9WgXcQ", quality: "144p" }),
  });
  const j = await r.json();
  tunnel = j.url || "";
  ok("create youtube 144p 200", r.status === 200 && j.status === "success", j.filename || j.error);
  ok("create returns tunnel url", typeof j.url === "string" && j.url.startsWith("http"), j.url?.slice(0, 40));
  ok("create returns filename + size", !!j.filename && (j.file_size ?? 0) > 0, j.file_size_str);
}

// 8. the browser download path: tunnel link streams through the CORS proxy
if (tunnel) {
  const r = await fetch(BASE + "/api/v1/proxy?url=" + encodeURIComponent(tunnel));
  const buf = new Uint8Array(await r.arrayBuffer());
  ok("proxy streams the created rendition", r.status === 200 && buf.length > 100000, `${(buf.length / 1024).toFixed(0)} KB ${r.headers.get("content-type")}`);
  ok("proxy rendition is real mp4 bytes", buf[4] === 0x66 && buf[5] === 0x74 && buf[6] === 0x79 && buf[7] === 0x70, "ftyp box");
}

// 9. router validation paths (no credits spent)
{
  const r = await fetch(BASE + "/api/v1/resolve", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url: "not-a-url" }),
  });
  ok("resolve rejects bad url", r.status === 400);

  const r2 = await fetch(BASE + "/api/v1/resolve", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url: "https://example.com/some/video.mp4" }),
  });
  ok("resolve rejects unsupported platform", r2.status === 400, (await r2.json()).error?.slice(0, 40));

  const r3 = await fetch(BASE + "/api/v1/resolve?url=" + encodeURIComponent("https://example.com/x.mp4"));
  ok("resolve GET alias validates too", r3.status === 400);

  const r4 = await fetch(BASE + "/api/v1/create", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url: "https://www.tiktok.com/@zachking/video/6768504823336815877" }),
  });
  ok("create rejects non-youtube links", r4.status === 400);

  const r5 = await fetch(BASE + "/api/v1/create", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({}),
  });
  ok("create rejects missing url", r5.status === 400);
}

// 10. HEAD probe through the proxy (size check must not stream the body)
{
  const url = encodeURIComponent("https://test-videos.co.uk/vids/bigbuckbunny/mp4/h264/360/Big_Buck_Bunny_360_10s_1MB.mp4");
  const t0 = Date.now();
  const r = await fetch(BASE + "/api/v1/proxy?url=" + url, { method: "HEAD" });
  const dt = Date.now() - t0;
  ok("proxy HEAD 200 + content-length", r.status === 200 && parseInt(r.headers.get("content-length") || "0", 10) > 100000, `${r.headers.get("content-length")} bytes in ${dt}ms`);
  ok("proxy HEAD CORS header", (r.headers.get("Access-Control-Allow-Origin") || "") === "*");
}

// 11. CORS preflight + 404 + missing proxy param
{
  const r = await fetch(BASE + "/api/v1/proxy", { method: "OPTIONS" });
  ok("OPTIONS preflight 204", r.status === 204 && !!r.headers.get("Access-Control-Allow-Headers"));

  const r2 = await fetch(BASE + "/api/v1/nope");
  ok("unknown route 404 json", r2.status === 404);

  const r3 = await fetch(BASE + "/api/v1/proxy");
  ok("proxy missing url → 400", r3.status === 400);
}

// 12. v1.2.0: version + uptime (the old 1970-epoch bug)
{
  const r = await fetch(BASE + "/api/v1/health");
  const j = await r.json();
  ok("health reports a sane version string", /^1\.\d+\.\d+$/.test(j.version || ""), j.version);
  ok("uptime is seconds, not 1970", typeof j.uptime_seconds === "number" && j.uptime_seconds >= 0 && j.uptime_seconds < 86400, `uptime=${j.uptime_seconds}s`);
}

// 13. v1.2.0: credit-saver cache — a repeat resolve inside the TTL costs zero credits
{
  const url = "https://www.tiktok.com/@zachking/video/6768504823336815877";
  const before = await (await fetch(BASE + "/api/v1/stats")).json();
  const first = await fetch(BASE + "/api/v1/resolve", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url }),
  });
  const j1 = await first.json();
  ok("resolve returns a usable answer", first.status === 200 && Array.isArray(j1.formats) && j1.formats.length > 0, `cached=${j1.cached}`);
  const second = await fetch(BASE + "/api/v1/resolve", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url }),
  });
  const j2 = await second.json();
  ok("second resolve is served from cache (zero credits)", second.status === 200 && j2.cached === true && second.headers.get("X-VL-Cache") === "hit", `cached=${j2.cached} hit-header=${second.headers.get("X-VL-Cache")}`);
  ok("cached answer carries the same formats", JSON.stringify(j2.formats) === JSON.stringify(j1.formats));
  const after = await (await fetch(BASE + "/api/v1/stats")).json();
  ok("stats counted at least one cache hit", after.cacheHits >= before.cacheHits + 1, `hits ${before.cacheHits} → ${after.cacheHits}`);
}

// 14. v1.2.0: private/loopback targets are refused by the proxy (SSRF guard)
{
  for (const bad of ["http://127.0.0.1/", "http://localhost:8787/", "http://169.254.169.254/latest/meta-data/", "http://192.168.1.1/"]) {
    const r = await fetch(BASE + "/api/v1/proxy?url=" + encodeURIComponent(bad));
    ok(`proxy refuses ${bad}`, r.status === 403, `got ${r.status}`);
  }
}

// 15. v1.2.0: stats endpoint counts the run
{
  const r = await fetch(BASE + "/api/v1/stats");
  const j = await r.json();
  ok("stats 200 with counters", r.status === 200 && typeof j.resolves === "number" && typeof j.cacheHits === "number", `resolves=${j.resolves} hits=${j.cacheHits} credits≈${j.creditsEstimate}`);
  ok("stats reports the cache ttl", j.cache_ttl_seconds === 1800);
}

// 16. v1.3.0: version
{
  const r = await fetch(BASE + "/api/v1/health");
  const j = await r.json();
  ok("health reports 1.4.0", j.version === "1.4.0", j.version);
}

// 17. v1.3.0: YouTube search (InterAPI) — powers multi-select downloads
{
  const r = await fetch(BASE + "/api/v1/search", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ q: "chelsea fc", filter: "video", limit: 5 }),
  });
  const j = await r.json();
  ok("search 200 with results", r.status === 200 && Array.isArray(j.results) && j.results.length > 0, `count=${j.count}`);
  ok("search results carry titles + ids + thumbnails", j.results.every((x) => x.title && x.id), JSON.stringify(j.results[0] || {}).slice(0, 100));
  const bad = await fetch(BASE + "/api/v1/search", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ q: "" }) });
  ok("search rejects empty query", bad.status === 400);
}

// 18. v1.3.0: playlist links — honest unsupported state with the playlist id
{
  const r = await fetch(BASE + "/api/v1/playlist", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url: "https://www.youtube.com/playlist?list=PLFgquLnL59alCl_2TQvOiD5Vgm1hCaGSI" }),
  });
  const j = await r.json();
  ok("playlist extracts the id", j.playlist === "PLFgquLnL59alCl_2TQvOiD5Vgm1hCaGSI", j.playlist);
  ok("playlist answers honestly (unsupported or items)", j.status === "unsupported" || Array.isArray(j.items), j.status);
  const bad = await fetch(BASE + "/api/v1/playlist", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" }),
  });
  ok("playlist rejects non-playlist links", bad.status === 400);
}

// 19. v1.3.0: build cache — the second create for the same url+quality is free
{
  const body = JSON.stringify({ url: "https://youtu.be/dQw4w9WgXcQ", quality: "144p" });
  const first = await (await fetch(BASE + "/api/v1/create", { method: "POST", headers: { "Content-Type": "application/json" }, body })).json();
  const second = await (await fetch(BASE + "/api/v1/create", { method: "POST", headers: { "Content-Type": "application/json" }, body })).json();
  ok("create still returns a tunnel link", typeof first.url === "string" && first.url.startsWith("http"));
  ok("the repeat create is served from the build cache", second.cached === true, `first=${first.cached} second=${second.cached}`);
  ok("the cached build keeps the same expiry", first.expires === second.expires, `${first.expires} vs ${second.expires}`);
}

// 20. v1.3.0: stats carries the D1 daily rollups
{
  const r = await fetch(BASE + "/api/v1/stats");
  const j = await r.json();
  ok("stats 200 with a daily array", r.status === 200 && Array.isArray(j.daily), `daily=${(j.daily || []).length} rows`);
  ok("today's row records activity", (j.daily || []).some((d) => d.day === new Date().toISOString().slice(0, 10) && d.creates >= 1), JSON.stringify((j.daily || [])[0] || {}));
}

// 21. v1.4.0: request log + admin routes (bearer ADMIN_TOKEN)
{
  const token = process.env.ADMIN_TOKEN || "";
  if (!token) {
    ok("admin suite skipped — ADMIN_TOKEN env not set (set it to test)", true, "no token");
  } else {
    const noAuth = await fetch(BASE + "/api/v1/admin/summary");
    ok("admin rejects requests with no token", noAuth.status === 401, `status ${noAuth.status}`);
    const bad = await fetch(BASE + "/api/v1/admin/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: "definitely-wrong" }) });
    ok("admin login rejects a wrong token", bad.status === 401, `status ${bad.status}`);
    const good = await fetch(BASE + "/api/v1/admin/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token }) });
    ok("admin login accepts the real token", good.status === 200, `status ${good.status}`);
    // make one logged request, then confirm it appears in the log
    await fetch(BASE + "/api/v1/resolve", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ url: "https://youtu.be/dQw4w9WgXcQ" }) });
    await new Promise((r) => setTimeout(r, 2500));
    const sum = await (await fetch(BASE + "/api/v1/admin/summary?days=3", { headers: { Authorization: `Bearer ${token}` } })).json();
    ok("summary totals requests", typeof sum.totals?.requests === "number" && sum.totals.requests > 0, `requests=${sum.totals?.requests} ips=${sum.totals?.unique_ips}`);
    ok("summary counts routes and engines", Array.isArray(sum.by_route) && sum.by_route.some((r) => r.route === "/api/v1/resolve"), JSON.stringify(sum.by_route.map((r) => r.route)));
    ok("summary lists top IPs", Array.isArray(sum.top_ips) && sum.top_ips.length > 0, (sum.top_ips[0] || {}).ip);
    const logs = await (await fetch(BASE + "/api/v1/admin/logs?limit=20", { headers: { Authorization: `Bearer ${token}` } })).json();
    ok("logs list recent rows with ip/route/platform/ms", Array.isArray(logs.logs) && logs.logs.length > 0 && "ip" in logs.logs[0] && "ms" in logs.logs[0], `count=${logs.count}`);
    const onlyYt = await (await fetch(BASE + "/api/v1/admin/logs?platform=youtube&limit=5", { headers: { Authorization: `Bearer ${token}` } })).json();
    ok("log filter by platform works", (onlyYt.logs || []).every((l) => l.platform === "youtube"), `filtered=${onlyYt.logs?.length}`);
  }
}

console.log(`\n${pass}/${pass + fail} tests passed`);
process.exit(fail ? 1 : 0);