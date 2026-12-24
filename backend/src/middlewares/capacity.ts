import { RequestHandler } from "express";

type QueueCounters = { queued: number; rejected: number; expired: number };

// Only uploads opt into waiting. The outer API gate still sheds excess work immediately.
export function capacityLimit(max: number, queue?: QueueCounters): RequestHandler {
  if (!Number.isSafeInteger(max) || max < 1) throw new Error("Invalid concurrency limit");
  let active = 0;
  const waiting = new Set<() => void>();
  const waitMs = 1000;
  return (_req, res, next) => {
    const reject = () => {
      if (queue) queue.rejected++;
      res.set("Retry-After", "2").set("Cache-Control", "no-store");
      res.status(503).json({ success: false, error: "Service busy. Please try again." });
    };
    const release = () => {
      res.off("finish", release);
      res.off("close", release);
      active--;
      while (active < max && waiting.size) waiting.values().next().value?.();
    };
    const admit = () => {
      active++;
      res.once("finish", release);
      res.once("close", release);
      next();
    };
    if (active < max) return admit();
    if (!queue || waiting.size >= Math.min(max, 16)) return reject();

    // No body listeners while waiting. Keep the request under stream backpressure.
    const deadline = performance.now() + waitMs;
    const cancel = () => {
      clearTimeout(timer);
      res.off("close", cancel);
      waiting.delete(resume);
    };
    const resume = () => {
      cancel();
      if (res.destroyed || res.writableEnded) return;
      if (performance.now() >= deadline) {
        queue.expired++;
        return reject();
      }
      admit();
    };
    const timer = setTimeout(() => {
      cancel();
      if (res.destroyed || res.writableEnded) return;
      queue.expired++;
      reject();
    }, waitMs);
    res.once("close", cancel);
    waiting.add(resume);
    queue.queued++;
  };
}
