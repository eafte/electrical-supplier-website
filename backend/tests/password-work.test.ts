import { createPasswordGate } from "../src/modules/auth/password-work";

function blocker() {
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  return { pending, release };
}

test("password work respects the worker budget and serves queued requests in order", async () => {
  const run = createPasswordGate(2, 2, 1000);
  const a = blocker(), b = blocker();
  const first = run(() => a.pending);
  const second = run(() => b.pending);
  const started: number[] = [];
  const third = run(async () => started.push(3));
  const fourth = run(async () => started.push(4));
  const excess = jest.fn(async () => true);
  await expect(run(excess)).rejects.toMatchObject({ statusCode: 503 });
  expect(excess).not.toHaveBeenCalled();
  expect(started).toEqual([]);
  b.release();
  await Promise.all([second, third, fourth]);
  expect(started).toEqual([3, 4]);
  a.release();
  await first;
});

test("a rejected verifier releases its slot without changing the next result", async () => {
  const run = createPasswordGate(1, 2, 1000);
  const failed = run(async () => { throw new Error("verification failed"); });
  const next = run(async () => false);
  await expect(failed).rejects.toThrow("verification failed");
  await expect(next).resolves.toBe(false);
});

test("expired password work cannot run after the active request finishes", async () => {
  jest.useFakeTimers();
  try {
    const run = createPasswordGate(1, 1, 100);
    const active = blocker();
    const first = run(() => active.pending);
    const expired = jest.fn(async () => true);
    const rejected = expect(run(expired)).rejects.toMatchObject({ statusCode: 503 });
    jest.advanceTimersByTime(101);
    await rejected;
    const next = run(async () => false);
    active.release();
    await first;
    await expect(next).resolves.toBe(false);
    expect(expired).not.toHaveBeenCalled();
  } finally {
    jest.useRealTimers();
  }
});

test("a late timer cannot admit expired work or strand a fresh waiter", async () => {
  const now = jest.spyOn(performance, "now").mockReturnValue(0);
  try {
    const run = createPasswordGate(1, 2, 1000);
    const active = blocker();
    const first = run(() => active.pending);
    const expired = jest.fn(async () => true);
    const rejected = expect(run(expired)).rejects.toMatchObject({ statusCode: 503 });
    now.mockReturnValue(900);
    const fresh = run(async () => false);
    now.mockReturnValue(1100);
    active.release();
    await Promise.all([first, rejected]);
    await expect(fresh).resolves.toBe(false);
    expect(expired).not.toHaveBeenCalled();
  } finally {
    now.mockRestore();
  }
});
