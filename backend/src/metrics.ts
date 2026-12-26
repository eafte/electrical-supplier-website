import { createServer } from "node:http";
import type { RequestHandler } from "express";

let inFlight = 0;
let seconds = 0;
let total = 0;
let rejected = 0;
let failures = 0;
let hits = 0;
let misses = 0;
export const uploadMetrics = { rejected: 0, queued: 0, expired: 0 };
export const passwordQueue = { full: 0, expired: 0, queued: 0 };
export const passwordBacklog = { waiting: 0, cancelled: 0 };
export const passwordWait = { seconds: 0, peakMs: 0, overOneSecond: 0 };
const passwordChecks = { active: 0, peak: 0, total: 0, seconds: 0 };
const verification = { total: 0, seconds: 0 };

export async function timeVerification(compare: () => Promise<boolean>) {
  const start = performance.now();
  try {
    return await compare();
  } finally {
    verification.total++;
    verification.seconds += (performance.now() - start) / 1000;
  }
}

export async function measurePasswordCheck(check: () => Promise<boolean>): Promise<boolean> {
  const start = performance.now();
  passwordChecks.active++;
  passwordChecks.peak = Math.max(passwordChecks.peak, passwordChecks.active);
  try {
    return await check();
  } finally {
    passwordChecks.active--;
    passwordChecks.total++;
    passwordChecks.seconds += (performance.now() - start) / 1000;
  }
}

export function cacheEvent(hit: boolean) {
  if (hit) hits++; else misses++;
}

// Fixed labels only. No URLs, user IDs, cookies or request bodies.
export const trackRequests: RequestHandler = (_req, res, next) => {
  const start = performance.now();
  inFlight++;
  const finish = () => {
    res.off("finish", finish);
    res.off("close", finish);
    inFlight--;
    total++;
    if (res.statusCode === 429 || res.statusCode === 503) rejected++;
    if (res.statusCode >= 500 || !res.writableFinished) failures++;
    seconds += (performance.now() - start) / 1000;
  };
  res.once("finish", finish);
  res.once("close", finish);
  next();
};

export function startMetrics() {
  if (!process.env.METRICS_PORT) return;
  return createServer((req, res) => {
    if (req.method !== "GET" || req.url !== "/metrics") {
      res.writeHead(404).end();
      return;
    }
    res.setHeader("Content-Type", "text/plain; version=0.0.4");
    res.end([
      "api_requests_total " + total, "api_in_flight " + inFlight,
      "api_rejected_total " + rejected, "api_failures_total " + failures,
      "api_duration_seconds_total " + seconds,
      "password_checks_total " + passwordChecks.total,
      "password_verifications_total " + verification.total,
      "password_verification_seconds_total " + verification.seconds,
      "password_check_seconds_total " + passwordChecks.seconds,
      "password_checks_active " + passwordChecks.active,
      "password_checks_peak " + passwordChecks.peak,
      "password_queue_full_total " + passwordQueue.full,
      "password_queue_expired_total " + passwordQueue.expired,
      "password_queued_total " + passwordQueue.queued,
      "password_queue_waiting " + passwordBacklog.waiting,
      "password_queue_cancelled_total " + passwordBacklog.cancelled,
      "password_queue_wait_seconds_total " + passwordWait.seconds,
      "password_queue_wait_ms_peak " + passwordWait.peakMs,
      "password_queue_wait_over_1s_total " + passwordWait.overOneSecond,
      "upload_capacity_rejected_total " + uploadMetrics.rejected,
      "upload_queued_total " + uploadMetrics.queued,
      "upload_queue_expired_total " + uploadMetrics.expired,
      "catalog_cache_hits_total " + hits, "catalog_cache_misses_total " + misses, "",
    ].join("\n"));
  }).listen(Number(process.env.METRICS_PORT));
}
