import { AppError } from "../../middlewares/error.middleware";

// Native bcrypt shares libuv with filesystem work. Limit submissions before
// they enter libuv so a login burst cannot fill its queue ahead of uploads.
export function createPasswordGate(limit: number, maxWaiting: number, waitMs: number) {
  if (![limit, maxWaiting, waitMs].every(n => Number.isSafeInteger(n) && n > 0)) {
    throw new Error("Invalid password work limits");
  }
  let active = 0;
  const waiting = new Set<() => boolean>();
  const release = () => {
    // Transfer this slot directly to the oldest unexpired request.
    for (const admit of waiting) {
      waiting.delete(admit);
      if (admit()) return;
    }
    active--;
  };
  const busy = () => new AppError(503, "Service busy. Please try again.");

  return async function run<T>(work: () => Promise<T>): Promise<T> {
    if (active < limit) {
      active++;
    } else {
      if (waiting.size >= maxWaiting) throw busy();
      await new Promise<void>((resolve, reject) => {
        const deadline = performance.now() + waitMs;
        const admit = () => {
          clearTimeout(timer);
          // Under CPU pressure a completion can run before an overdue timer.
          if (performance.now() >= deadline) {
            reject(busy());
            return false;
          }
          resolve();
          return true;
        };
        const timer = setTimeout(() => {
          if (waiting.delete(admit)) reject(busy());
        }, waitMs);
        waiting.add(admit);
      });
    }
    try {
      return await work();
    } finally {
      release();
    }
  };
}

const poolSize = Number(process.env.UV_THREADPOOL_SIZE || 4);
export const passwordWork = createPasswordGate(Math.max(1, poolSize - 1), 64, 1500);
