import http from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
function pdf(size) {
  let s = "%PDF-1.4\n",
    offs = [];
  let body = "BT /F1 12 Tf 20 720 Td (Local load test document) Tj ET\n";
  function obj(str) {
    offs.push(s.length);
    s += offs.length + " 0 obj\n" + str + "\nendobj\n";
  }
  obj("<< /Type /Catalog /Pages 2 0 R >>");
  obj("<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
  obj(
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
  );
  obj("<< /Length " + body.length + " >>\nstream\n" + body + "endstream");
  obj("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  let x =
    "xref\n0 6\n0000000000 65535 f \n" +
    offs.map((v) => ("" + v).padStart(10, "0") + " 00000 n \n").join("") +
    "trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n";
  let pos = size - x.length - 7 - String(size).length;
  for (let j = 0; j < 3; j++) pos = size - x.length - 7 - String(pos).length;
  return Buffer.from(s.padEnd(pos, " ") + x + pos + "\n%%EOF\n");
}
const now = () => performance.now();

// Keep the driver's socket queue visible in the result. Never retry a failed write.
export async function run(origin, password, sec, cap, n = 1600) {
  assert(
    /^http:\/\/127\.0\.0\.1:\d+$/.test(origin) ||
      origin === "http://frontend:8080",
  );
  assert([1600, 2000].includes(n));
  const kb = 128,
    free = cap;
  const wait = [],
    wire = [],
    lag = [];
  const agent = new http.Agent({
    keepAlive: true,
    // Retire idle sockets before Nginx's 20 s keepalive deadline. Keep the
    // per-request deadline shorter than this and never replay writes.
    timeout: 15000,
    maxSockets: cap,
    maxFreeSockets: free,
  });

  const boundary = "local" + randomUUID(),
    file = pdf(kb * 1024);
  if (file.length !== kb * 1024) throw Error("size");
  const data = Buffer.concat([
    Buffer.from(
      "--" +
        boundary +
        '\r\nContent-Disposition: form-data; name="file"; filename="catalog.pdf"\r\nContent-Type: application/pdf\r\n\r\n',
    ),
    file,
    Buffer.from("\r\n--" + boundary + "--\r\n"),
  ]);
  let seq = 0,
    created = 0;
  const sockets = new WeakSet();
  const path = {
    login: "auth/login",
    write: "categories",
    upload: "upload/single",
  };
  const tokens = new Map();
  let steady = 0,
    windowStart = 0,
    windowEnd = 0,
    stats,
    active,
    peak,
    errors;
  function one(op, id) {
    const slug = op === "write" ? "bench-" + randomUUID() : undefined;
    const productSlug =
      op === "read" ? "item-" + (1 + (seq++ % 5000)) : undefined;
    const body =
      op === "upload"
        ? data
        : op === "read"
          ? null
          : Buffer.from(
              JSON.stringify(
                op === "login"
                  ? { email: "bench" + id + "@example.test", password }
                  : {
                      name: slug,
                      slug,
                      displayOrder: 1,
                      description: "Test category",
                    },
              ),
            );
    const headers = {};
    if (body) {
      headers["Content-Length"] = body.length;
      headers["Content-Type"] =
        op === "upload"
          ? "multipart/form-data; boundary=" + boundary
          : "application/json";
    }
    if (op === "upload" || op === "write")
      headers.Authorization = "Bearer " + tokens.get(id);
    if (op === "upload") tokens.delete(id);
    const start = now();
    peak = Math.max(peak, ++active);
    return new Promise((resolve) => {
      let ended = false,
        sent = start;
      const finish = (code, val) => {
        if (ended) return;
        ended = true;
        active--;
        if (code === 200 || code === 201) {
          if (
            !val?.success ||
            !val.data ||
            (op === "login" && !val.data.token) ||
            (op === "read" && val.data.slug !== productSlug) ||
            (op === "upload" && val.data.size !== file.length) ||
            (op === "write" && val.data.slug !== slug)
          )
            code = "invalid";
          else if (op === "login") tokens.set(id, val.data.token);
        }
        const good = code === 200 || code === 201;
        const r = (stats[op] ??= { ms: [], codes: new Map() });
        r.codes.set(code, (r.codes.get(code) ?? 0) + 1);
        if (good) {
          const end = now();
          wire.push(end - sent);
          r.ms.push(end - start);
          if (end >= windowStart && end < windowEnd) steady++;
        } else errors++;
        resolve(good);
      };
      const req = http.request(
        origin + "/api/v1/" + (path[op] || "products/" + productSlug),
        {
          agent,
          headers,
          method: body ? "POST" : "GET",
          signal: AbortSignal.timeout(12000),
        },
        (res) => {
          let b = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => (b += chunk));
          res.on("error", () => finish("stream"));
          res.on("end", () => {
            let v;
            try {
              v = JSON.parse(b);
            } catch {}
            finish(res.statusCode, v);
          });
        },
      );
      req.on("socket", (sock) => {
        if (!sockets.has(sock)) {
          sockets.add(sock);
          created++;
        }
        sent = now();
        wait.push(sent - start);
      });
      req.on("error", (e) => finish(e.code || "error"));
      req.end(body);
    });
  }
  let monitor;
  try {
    stats = {};
    errors = 0;
    active = 0;
    peak = 0;
    let late = 0,
      finished = 0,
      started = 0;
    let last = 0,
      lastTime = now(),
      lastSocket = 0,
      lastWire = 0;
    const windows = [];
    monitor = setInterval(() => {
      const count = Object.values(stats).reduce((a, x) => a + x.ms.length, 0);
      const time = now();
      const window = {
        seconds: Math.round((time - begin) / 1000),
        rps: Math.round((1000 * (count - last)) / (time - lastTime)),
        pending: active,
        socketWait95: pct(
          wait.slice(lastSocket).sort((a, b) => a - b),
          95,
        ),
        afterSocket95: pct(
          wire.slice(lastWire).sort((a, b) => a - b),
          95,
        ),
        created,
        finished,
        late,
        errors,
      };
      windows.push(window);
      console.log("window", JSON.stringify(window));
      lastSocket = wait.length;
      lastWire = wire.length;
      lastTime = time;
      last = count;
    }, 30000);
    const begin = now(),
      end = begin + sec * 1000;
    steady = 0;
    windowStart = begin + 10000;
    windowEnd = end;
    await Promise.all(
      Array.from({ length: n }, async (_, idx) => {
        for (let j = 0; j < sec / 10; j++) {
          const start = begin + 10000 * (j + idx / n),
            id = j * n + idx + 1;
          // Preserve fixed deadlines even if earlier operations run late.
          const steps = [
            "login",
            "read",
            "read",
            "write",
            "read",
            "upload",
            "read",
            "read",
            "read",
            "read",
          ];
          let t = 0;
          started++;
          for (const op of steps) {
            const at = start + t++ * 1000;
            if (at > now()) await sleep(at - now());
            lag.push(now() - at);
            if (!(await one(op, id))) break;
            if (t === 10) {
              finished++;
              if (now() - start > 10000) late++;
            }
          }
        }
      }),
    );
    clearInterval(monitor);
    const elapsed = (now() - begin) / 1000;
    let success = 0,
      all = [];
    function pct(arr, p) {
      return Math.round(arr[Math.ceil((arr.length * p) / 100) - 1] || 0);
    }
    for (const op in stats) {
      const x = stats[op],
        ms = x.ms.sort((a, b) => a - b);
      success += ms.length;
      all = all.concat(ms);
      stats[op] = {
        count: ms.length,
        p50: pct(ms, 50),
        p95: pct(ms, 95),
        p99: pct(ms, 99),
        over1s: ms.filter((value) => value > 1000).length,
        codes: Object.fromEntries(x.codes),
      };
    }
    all.sort((a, b) => a - b);
    const p95 = (arr) =>
      pct(
        arr.sort((a, b) => a - b),
        95,
      );
    const r = {
      cap,
      free,
      created,
      wait95: p95(wait),
      wire95: p95(wire),
      lag95: p95(lag),
      n,
      kb,
      sec,
      elapsed: +elapsed.toFixed(2),
      peak,
      windows,
      success,
      errors,
      rps: +(success / elapsed).toFixed(2),
      p95: pct(all, 95),
      stats,
      started,
      finished,
      late,
      steadyRps: +(steady / (sec - 10)).toFixed(2),
    };

    return r;
  } finally {
    clearInterval(monitor);
    agent.destroy();
  }
}
