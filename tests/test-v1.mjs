/* VideoLab API v1.0.0 — live tests (per project rule: all suites in one file, grows per release) */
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
  ok("health 200 + ok", r.status === 200 && j.status === "ok", `v${j.version} upstream=${j.resolve_upstream} auth=${j.auth_required}`);
  ok("health CORS header", (r.headers.get("Access-Control-Allow-Origin") || "") === "*");
}

// 2. root info
{
  const r = await fetch(BASE + "/");
  const j = await r.json();
  ok("root service info", r.status === 200 && j.service === "VideoLab API" && !!j.endpoints.proxy);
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

// 5. resolve without upstream → clean 503 (expected until UPSTREAM_URL is set)
{
  const r = await fetch(BASE + "/api/v1/resolve", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url: "https://www.youtube.com/watch?v=d3AW4fuFVQU" }),
  });
  const j = await r.json();
  ok("resolve clean 503 without upstream", r.status === 503 && /upstream/i.test(j.error || ""), j.error?.slice(0, 50));
}

// 6. resolve input validation
{
  const r = await fetch(BASE + "/api/v1/resolve", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url: "not-a-url" }),
  });
  ok("resolve rejects bad url", r.status === 400);
}

// 7. CORS preflight
{
  const r = await fetch(BASE + "/api/v1/proxy", { method: "OPTIONS" });
  ok("OPTIONS preflight 204", r.status === 204 && !!r.headers.get("Access-Control-Allow-Headers"));
}

// 8. 404 route
{
  const r = await fetch(BASE + "/api/v1/nope");
  ok("unknown route 404 json", r.status === 404);
}

// 9. proxy missing param
{
  const r = await fetch(BASE + "/api/v1/proxy");
  ok("proxy missing url → 400", r.status === 400);
}

console.log(`\n${pass}/${pass + fail} tests passed`);
process.exit(fail ? 1 : 0);