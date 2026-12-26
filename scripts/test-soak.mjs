// Local Docker integration test. Never target an existing deployment.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import bcrypt from "../backend/node_modules/bcryptjs/index.js";
import { run } from "./soak-client.mjs";

const seconds = Number(process.argv[2] ?? 120);
// Keep load-generator headroom below the edge's per-IP test ceiling.
const cap = Number(process.argv[3] ?? 352);
const driver = process.argv[4] ?? "host";
assert(["host", "docker"].includes(driver));
const replicas = Number(process.argv[5] ?? 4);
assert([3, 4, 5, 6].includes(replicas));
assert(
  Number.isInteger(seconds) &&
    seconds >= 30 &&
    seconds <= 600 &&
    seconds % 10 === 0,
);
assert(Number.isInteger(cap) && cap >= 128 && cap <= 352);
const sessions = Number(process.argv[6] ?? 1600);
assert([1600, 2000].includes(sessions));
const cycles = (seconds / 10) * sessions;
const project = "writebench-" + randomBytes(6).toString("hex");
const env = {
  ...process.env,
  COMPOSE_PARALLEL_LIMIT: "1",
  CATALOG_DATABASE_URL: "",
  QUOTE_OUTBOX: "false",
  CATALOG_TTL_SECONDS: "15",
  RESOURCE_PREFIX: project,
  HTTP_BIND: "127.0.0.1:0",
  API_REPLICAS: String(replicas),
  RUN_DB_PUSH_ON_START: "true",
  STORAGE_PROVIDER: "local",
  MALWARE_SCAN_PROVIDER: "none", // Synthetic PDF fixture only. Never contact external services.
  TWO_FACTOR_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
};
for (const key of [
  "JWT_SECRET",
  "JWT_REFRESH_SECRET",
  "COOKIE_SECRET",
  "DB_PASSWORD",
]) {
  env[key] = randomBytes(32).toString("hex");
}
function docker(...args) {
  return execFileSync("docker", args, {
    encoding: "utf8",
    env,
    // Compose's --wait-timeout only covers health checks, not container creation.
    timeout: 300_000,
    maxBuffer: 8e6,
  }).trim();
}
const compose = (...args) =>
  docker(
    "compose",
    "-f",
    "docker-compose.yml",
    "--env-file",
    ".env.docker.example",
    "-p",
    project,
    ...args,
  );

const dir = ".tmp/" + project;
const put = (name, data) => fs.writeFileSync(dir + "/" + name, data);
const mode = (...args) => compose("-f", dir + "/writebench.yml", ...args);
// Use the same HTTP workload via the private test network to isolate host
// port-forwarding overhead. The temporary password travels only over stdin.
async function runInNetwork(password) {
  const image = compose("images", "-q", "backend").split(/\s+/)[0];
  const runner = fileURLToPath(new URL("./soak-client.mjs", import.meta.url));
  const job = promisify(execFile)(
    "docker",
    [
      "run",
      "--rm",
      "-i",
      "--network",
      project + "_network",
      "--read-only",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      "--no-healthcheck",
      "-v",
      runner + ":/soak-client.mjs:ro",
      "--entrypoint",
      "node",
      image,
      "--input-type=module",
      "-e",
      `import {run} from "/soak-client.mjs";
     import {readFileSync} from "node:fs";
     const args=JSON.parse(readFileSync(0,"utf8"));
     const result=await run("http://frontend:8080",args.password,args.seconds,args.cap,args.sessions);
     console.log(JSON.stringify(result));`,
    ],
    { env },
  );
  job.child.stdin.end(JSON.stringify({ password, seconds, cap, sessions }));
  job.child.stdout.pipe(process.stdout, { end: false });
  const { stdout } = await job;
  return JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
}
const root = JSON.parse(compose("config", "--format", "json"));
assert(
  Object.values(root.volumes).every((v) => v.name.startsWith(project + "_")),
);
assert.equal(root.services.frontend.ports[0].host_ip, "127.0.0.1");
for (const name of ["backend", "postgres", "redis"])
  assert(!root.services[name].ports?.length);
fs.mkdirSync(".tmp", { recursive: true });
fs.mkdirSync(dir);
try {
  put(
    "writebench.yml",
    `services:
  backend:
    environment:
      RATE_LIMIT_MAX_REQUESTS: '1500000'
      METRICS_PORT: '9090'
      AUTH_RATE_LIMIT_MAX_REQUESTS: '1500000'
  frontend:
    volumes:
      - ./${dir}/writebench-nginx.conf:/etc/nginx/conf.d/default.conf:ro
`,
  );
  put(
    "writebench-nginx.conf",
    fs
      .readFileSync("frontend/nginx.conf", "utf8")
      .replaceAll("limit_conn per_client 32;", "limit_conn per_client 512;")
      .replaceAll(
        "limit_req zone=burst_control burst=60 nodelay;",
        "limit_req zone=burst_control burst=1500000 nodelay;",
      ),
  );
  function port() {
    return "http://" + compose("port", "frontend", "8080");
  }
  console.log(project);
  // Start once with the isolated benchmark overrides to avoid recreating replicas.
  mode("up", "--build", "--wait", "--wait-timeout", "150");
  const password = randomBytes(24).toString("hex");
  const hash = bcrypt.hashSync(password, 10);
  const sql = `
 INSERT INTO admins(id,email,password,name,role,"updatedAt") SELECT 'a'||n, 'bench'||n||'@example.test','${hash}','Test Admin '||n,'superadmin',now() FROM generate_series(1,${cycles}) n;
 INSERT INTO categories(id,name,slug,"updatedAt") SELECT 'c'||n,'Category '||n,'cat-'||n,now() FROM generate_series(1,40) n;
 INSERT INTO brands(id,name,slug,"updatedAt") SELECT 'b'||n,'Brand '||n,'brand-'||n,now() FROM generate_series(1,25) n;
 INSERT INTO products(id,name,slug,"brandId","categoryId",description,"updatedAt") SELECT 'p'||n,'Product '||n,'item-'||n,'b'||(1+n%25),'c'||(1+n%40),repeat('Synthetic product description ',12),now() FROM generate_series(1,5000) n;
 ANALYZE;`;
  console.log(
    compose(
      "exec",
      "-T",
      "postgres",
      "psql",
      "-v",
      "ON_ERROR_STOP=1",
      "-U",
      "electrical",
      "-d",
      "electrical_supplier",
      "-c",
      sql,
    ),
  );

  const initial = port();
  assert(/^http:\/\/127\.0\.0\.1:\d+$/.test(initial));
  const verify = () => {
    const sql =
      "SELECT (SELECT count(*) FROM refresh_tokens),(SELECT count(*) FROM categories WHERE slug LIKE 'bench-%'), (SELECT count(*) FROM admins)";
    const db = compose(
      "exec",
      "-T",
      "postgres",
      "psql",
      "-U",
      "electrical",
      "-d",
      "electrical_supplier",
      "-Atc",
      sql,
    );
    const count = compose(
      "exec",
      "-T",
      "--index",
      "1",
      "backend",
      "sh",
      "-c",
      "find /app/uploads/documents -type f | wc -l",
    );
    return [db, count];
  };
  const baseline = await fetch(initial + "/api/v1/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: "bench1@example.test", password }),
  });
  assert((await baseline.json()).data?.token);
  console.log("Fixture login passed");
  const backends = compose("ps", "-q", "backend").split(/\s+/);
  assert.equal(backends.length, replicas);
  console.log("driver", driver, "replicas", replicas);
  const origin = port();
  assert(/^http:\/\/127\.0\.0\.1:\d+$/.test(origin));
  console.log("ready", origin);

  const result =
    driver === "docker"
      ? await runInNetwork(password)
      : await run(origin, password, seconds, cap, sessions);
  assert.equal(result.n, sessions);
  if (driver === "host") console.log(JSON.stringify(result));
  // Snapshot only aggregate counters from the isolated stack, before teardown.
  const totals = new Map();
  for (const id of backends) {
    const metrics = docker("exec", id, "node", "-e",
      "fetch('http://127.0.0.1:9090/metrics').then(r=>r.text()).then(t=>console.log(t))");
    for (const line of metrics.split(/\r?\n/)) {
      const [name, raw] = line.split(" ");
      if (!/^(api_|password_|upload_|catalog_)/.test(name)) continue;
      const value = Number(raw);
      const current = totals.get(name) ?? 0;
      totals.set(name, name.endsWith("_peak") ? Math.max(current, value) : current + value);
    }
  }
  console.log("metrics", JSON.stringify(Object.fromEntries(totals)));
  const [counts, files] = verify();
  console.log("counts", counts, files);
  const { stats } = result;
  assert.equal(
    counts,
    [stats.login.count + 1, stats.write?.count || 0, cycles].join("|"),
  );
  assert.equal(Number(files), stats.upload?.count || 0);
  console.log("Verified login sessions, category rows and files");
  assert.equal(result.errors, 0);
  assert.equal(result.success, cycles * 10);
  assert.equal(result.finished, cycles);
  assert.equal(result.late, 0);
} finally {
  compose("down", "--volumes", "--rmi", "local", "--timeout", "10");
  for (const name of ["writebench.yml", "writebench-nginx.conf"])
    fs.rmSync(dir + "/" + name, { force: true });
  fs.rmdirSync(dir);
  console.log("cleaned");
}
