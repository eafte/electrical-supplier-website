import { AppError } from "../../middlewares/error.middleware";
import { passwordBacklog, passwordQueue, passwordWait } from "../../metrics";

// Native bcrypt shares libuv with filesystem work. Limit submissions before
// they enter libuv so a login burst cannot fill its queue ahead of uploads.
export function createPasswordGate(limit: number, maxWaiting: number, waitMs: number) {
  if (![limit, maxWaiting, waitMs].every(n => Number.isSafeInteger(n) && n > 0)) {
    throw new Error("Invalid password work limits");
  }
  let active = 0;
  const waiting = new Map<() => boolean, { deadline: number; expire: () => void }>();
  const release = () => {
    // Transfer this slot directly to the oldest unexpired request.
    for (const admit of waiting.keys()) {
      waiting.delete(admit);
      if (admit()) return;
    }
    active--;
  };
  const busy = () => new AppError(503, "Service busy. Please try again.");

  return async function run<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    if (active < limit) {
      active++;
    } else {
      const start = performance.now();
      // If the event loop is behind, expired timers can still occupy capacity.
      // Equal wait budgets put deadlines in FIFO order. Never evict a live waiter.
      if (waiting.size >= maxWaiting) {
        for (const [admit, { deadline, expire }] of waiting) {
          if (deadline > start) break;
          waiting.delete(admit);
          expire();
        }
      }
      if (waiting.size >= maxWaiting) {
        passwordQueue.full++;
        throw busy();
      }
      passwordQueue.queued++;
      passwordBacklog.waiting++;
      await new Promise<void>((resolve, reject) => {
        const finishWaiting = (elapsed: number) => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", cancel);
          passwordBacklog.waiting--;
          passwordWait.seconds += elapsed / 1000;
          passwordWait.peakMs = Math.max(passwordWait.peakMs, elapsed);
          if (elapsed >= 1000) passwordWait.overOneSecond++;
        };
        const expire = () => {
          finishWaiting(performance.now() - start);
          passwordQueue.expired++;
          reject(busy());
        };
        const deadline = start + waitMs;
        const admit = () => {
          // Under CPU pressure a completion can run before an overdue timer.
          const now = performance.now();
          if (now >= deadline) {
            expire();
            return false;
          }
          finishWaiting(now - start);
          resolve();
          return true;
        };
        const cancel = () => {
          if (!waiting.delete(admit)) return;
          finishWaiting(performance.now() - start);
          passwordBacklog.cancelled++;
          reject(signal?.reason);
        };
        const timer = setTimeout(() => {
          if (waiting.delete(admit)) expire();
        }, waitMs);
        waiting.set(admit, { deadline, expire });
        signal?.addEventListener("abort", cancel, { once: true });
      });
    }
    try {
      // A disconnect can race the handoff. Once bcrypt starts, keep its
      // slot until it really finishes, even if the client has gone away.
      signal?.throwIfAborted();
      return await work();
    } finally {
      release();
    }
  };
}

const poolSize = Number(process.env.UV_THREADPOOL_SIZE || 4);
export const passwordWork = createPasswordGate(Math.max(1, poolSize - 1), 64, 1500);
