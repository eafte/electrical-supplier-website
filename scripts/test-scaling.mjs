// Local Docker integration test. Never target an existing deployment.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

const project = "scalecheck-" + randomBytes(6).toString("hex");
const env = {
  ...process.env, RESOURCE_PREFIX: project, HTTP_BIND: "127.0.0.1:0",
  CATALOG_TTL_SECONDS: "15", CATALOG_DATABASE_URL: "", API_REPLICAS: "3", RUN_DB_PUSH_ON_START: "true", STORAGE_PROVIDER: "local",
  TWO_FACTOR_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
};
for (const key of ["JWT_SECRET", "JWT_REFRESH_SECRET", "COOKIE_SECRET", "DB_PASSWORD"]) {
  env[key] = randomBytes(32).toString("hex");
}
function docker(...args) {
  return execFileSync("docker", args, { encoding: "utf8", env, maxBuffer: 8e6 }).trim();
}
const compose = (...args) => docker("compose", "-f", "docker-compose.yml", "-f", "scripts/scale-fixture.yml",
  "--env-file", ".env.docker.example", "-p", project, ...args);
const config = JSON.parse(compose("config", "--format", "json"));
assert.equal(config.name, project);
assert.equal(config.services.frontend.ports[0].host_ip, "127.0.0.1");
for (const v of Object.values(config.volumes)) assert.ok(v.name.startsWith(project + "_"));
const exec = (service, ...args) => compose("exec", "-T", service, ...args);
const sql = (service, query) => exec(service, "psql", "-U", "electrical", "-d", "electrical_supplier", "-Atc", query);
const redis = (...args) => exec("redis", "redis-cli", ...args);
async function until(check, label) {
  for (let i = 0; i < 30; i++) {
    if (check()) return;
    await sleep(500);
  }
  throw new Error("Timeout: " + label);
}

try {
  compose("up", "--wait", "postgres", "redis", "cache2", "cache3");
  const nodes = ["redis", "cache2", "cache3"].map(name => exec(name, "hostname", "-i").split(" ")[0] + ":6379");
  redis("--cluster", "create", ...nodes, "--cluster-replicas", "0", "--cluster-yes");
  await until(() => redis("cluster", "info").includes("cluster_state:ok"), "Redis Cluster");
  exec("postgres", "sh", "-ec", 'echo "host replication electrical all scram-sha-256" >> "$PGDATA/pg_hba.conf"');
  sql("postgres", "SELECT pg_reload_conf()");
  compose("up", "--wait", "--no-deps", "standby");
  assert.equal(sql("standby", "SELECT pg_is_in_recovery()"), "t");
  compose("up", "--build", "--wait", "--wait-timeout", "120", "frontend");
  const url = "http://" + compose("port", "frontend", "8080");
  assert.ok(url.startsWith("http://127.0.0.1:"));
  const read = async path => {
    const res = await fetch(url + "/api/v1/" + path, { signal: AbortSignal.timeout(8000) });
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.success, true);
    return json.data;
  };
  const api = compose("ps", "-q", "backend").split(/\s+/);
  assert.equal(api.length, 3);
  for (let i = 0; i < 12; i++) await read("products");
  const metrics = api.map(id => docker("exec", id, "node", "-e",
    "fetch('http://127.0.0.1:9090/metrics').then(r=>r.text()).then(t=>console.log(t))"));
  const hits = metrics.reduce((n,m) => n + Number(m.match(/catalog_cache_hits_total (\d+)/)[1]), 0);
  assert.ok(hits >= 10);
  assert.ok(Number(sql("standby", "SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid() AND backend_type='client backend'")) > 0);
  console.log("Shared cache hits", hits, "of 12; verified standby connections");
  compose("stop", "standby");
  await read("products?page=2");
  assert.match(compose("logs", "backend"), /Catalog replica unavailable/);
  await read("products?page=3");
  console.log("Primary fallback passed");
  // Repository and worker run in the built image with a local fake transport.
  const result = exec("backend", "node", "-e", `
    const {prisma}=require('./dist/config/db');
    const {QuoteRepository}=require('./dist/modules/quote/repository');
    const {deliverNext}=require('./dist/quote-worker');
    const assert=require('node:assert/strict');
    (async()=>{
      const q=await new QuoteRepository().create({name:'Fixture',email:'fixture@example.test',phone:'1234567890'});
      const sent=[];
      const mail={sendQuoteNotification:async()=>{sent.push('admin');return true},sendQuoteConfirmation:async()=>{sent.push('customer');return true}};
      for(let i=0;i<2;i++)await Promise.all([1,2,3].map(()=>deliverNext(new Date(Date.now()+5000),mail,q.id)));
      assert.deepEqual(sent.sort(),['admin','customer']);
      assert.equal(await prisma.quoteDelivery.count(),0);
      console.log('Delivered');
    })().catch(()=>{process.exitCode=1}).finally(()=>prisma.$disconnect());
  `);
  assert.match(result, /Delivered/);
  console.log("Concurrent quote delivery passed");
  // Stay below the edge burst limit so this measures the shared application quota.
  for (let i = 14; i < 100; i++) {
    await read("brands");
    await sleep(45);
  }
  const limited = await fetch(url + "/api/v1/brands");
  assert.equal(limited.status, 429);
  assert.equal((await limited.json()).success, false);
  console.log("Cluster rate limit passed");
} finally {
  compose("down", "--volumes", "--rmi", "local", "--timeout", "10");
}
