// Local Docker integration test. Never target an existing deployment.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

const project = "lbtest-" + randomBytes(6).toString("hex");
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
const compose = (...args) => docker("compose", "-f", "docker-compose.yml",
  "--env-file", ".env.docker.example", "-p", project, ...args);
let origin;
async function request(path, expected = 200) {
  const response = await fetch(origin + path, { signal: AbortSignal.timeout(8000) });
  assert.equal(response.status, expected, path + " returned " + response.status);
  if (path.startsWith("/api/")) await response.json();
  else await response.arrayBuffer();
}
async function batch(count) {
  for (let i = 0; i < count; i += 5) {
    await Promise.all(Array.from({ length: Math.min(5, count - i) },
      () => request("/api/v1/categories?page=1&limit=10")));
    await sleep(180);
  }
}
async function checkUploadAuth() {
  const response = await fetch(origin + "/api/v1/upload/single", {
    method: "POST", signal: AbortSignal.timeout(8000),
  });
  assert.equal(response.status, 401, "upload pool must reach authentication before multipart parsing");
  assert.equal((await response.json()).success, false);
}
const upstreams = () => [...compose("logs", "--no-color", "frontend")
  .matchAll(/GET 200 upstream=([^\s]+:5000) time=/g)].map(match => match[1]);
const config = JSON.parse(compose("config", "--format", "json"));
assert.equal(config.name, project);
for (const volume of Object.values(config.volumes)) assert.ok(volume.name.startsWith(project + "_"));
assert.equal(config.services.frontend.ports[0].host_ip, "127.0.0.1");
for (const service of ["backend", "postgres", "redis"]) assert.ok(!config.services[service].ports?.length);
try {
  compose("up", "--build", "--wait", "--wait-timeout", "180");
  origin = "http://" + compose("port", "frontend", "8080");
  assert.ok(origin.startsWith("http://127.0.0.1:"));
  const ids = compose("ps", "-q", "backend").split(/\s+/);
  assert.equal(ids.length, 3);
  await request("/");
  for (let i = 0; i < 50; i++) {
    await Promise.all(Array.from({ length: 20 }, () => request("/")));
  }
  console.log("1000 frontend reads passed at concurrency 20");
  await request("/uploads/missing.png", 404);
  await checkUploadAuth();
  await batch(39);
  const keys = compose("exec", "-T", "redis", "redis-cli", "--scan", "--pattern", "catalog:v1:*");
  assert.equal(keys.split(/\s+/).filter(Boolean).length, 1, "replicas should share one catalog entry");
  const ttl = Number(compose("exec", "-T", "redis", "redis-cli", "ttl", keys));
  assert.ok(ttl > 0 && ttl <= 15);
  const before = upstreams();
  console.log("API reads per upstream", [...new Set(before)].map(ip => before.filter(x => x === ip).length));
  assert.equal(new Set(before).size, 3);
  docker("stop", ids[0]);
  await batch(19);
  await checkUploadAuth();
  const during = upstreams();
  assert.equal(new Set(during.slice(before.length)).size, 2);
  docker("start", ids[0]);
  await sleep(12000);
  await checkUploadAuth();
  await batch(39);
  assert.equal(new Set(upstreams().slice(during.length)).size, 3);
  const redis = compose("ps", "-q", "redis");
  const ready = () => docker("exec", ids[0], "node", "-e",
    "fetch('http://127.0.0.1:5000/ready').then(r => console.log(r.status))");
  docker("stop", redis);
  assert.equal(ready(), "503");
  docker("start", redis);
  for (let i = 0; i < 15 && ready() !== "200"; i++) await sleep(1000);
  assert.equal(ready(), "200");
  await request("/api/v1/categories", 429);
  console.log("97 reads and 3 upload authentication checks across 3 -> 2 -> 3 replicas. Shared limit returned 429 on request 101.");
} catch (error) {
  console.error(compose("logs", "--tail", "25", "frontend"));
  throw error;
} finally {
  compose("down", "--volumes", "--rmi", "local", "--timeout", "10");
}
