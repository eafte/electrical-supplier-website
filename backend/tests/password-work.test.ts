import { createPasswordGate } from "../src/modules/auth/password-work";
import { passwordBacklog, passwordQueue, passwordWait } from "../src/metrics";

beforeEach(() => {
  expect(passwordBacklog.waiting).toBe(0);
  passwordBacklog.cancelled = 0;
  Object.assign(passwordQueue, { full: 0, expired: 0, queued: 0 });
  Object.assign(passwordWait, { seconds: 0, peakMs: 0, overOneSecond: 0 });
});

test("disconnect frees a queued place immediately without running the comparison", async () => {
  const run = createPasswordGate(1, 1, 1500);
  const active = blocker();
  const first = run(() => active.pending);
  const client = new AbortController();
  const compare = jest.fn(async () => true);
  const pending = run(compare, client.signal);
  expect(passwordBacklog.waiting).toBe(1);
  client.abort();
  const next = run(async () => false);
  await expect(pending).rejects.toBe(client.signal.reason);
  active.release();
  await first;
  await expect(next).resolves.toBe(false);
  expect(compare).not.toHaveBeenCalled();
  expect(passwordBacklog).toEqual({ waiting: 0, cancelled: 1 });
  expect(passwordQueue.full).toBe(0);
});

test("disconnect cannot release a running comparison early or start cancelled work", async () => {
  const run = createPasswordGate(1, 1, 1500);
  const active = blocker();
  const client = new AbortController();
  const first = run(() => active.pending, client.signal);
  client.abort();
  const compare = jest.fn(async () => true);
  await expect(run(compare, client.signal)).rejects.toBe(client.signal.reason);
  const next = run(compare);
  expect(compare).not.toHaveBeenCalled();
  active.release();
  await first;
  await expect(next).resolves.toBe(true);
  expect(compare).toHaveBeenCalledTimes(1);
});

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
  expect(passwordQueue).toEqual({ full: 1, expired: 0, queued: 2 });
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
    expect(passwordQueue).toEqual({ full: 0, expired: 1, queued: 1 });
    const next = run(async () => false);
    active.release();
    await first;
    await expect(next).resolves.toBe(false);
    expect(expired).not.toHaveBeenCalled();
  } finally {
    jest.useRealTimers();
  }
});

test("a delayed timer cannot make an expired waiter block a fresh request", async () => {
  const now = jest.spyOn(performance, "now").mockReturnValue(0);
  try {
    const run = createPasswordGate(1, 1, 1500);
    const active = blocker();
    const first = run(() => active.pending);
    const expired = jest.fn(async () => true);
    const rejected = expect(run(expired)).rejects.toMatchObject({ statusCode: 503 });
    now.mockReturnValue(1500);
    const fresh = run(async () => false);
    await rejected;
    expect(expired).not.toHaveBeenCalled();
    expect(passwordQueue).toEqual({ full: 0, expired: 1, queued: 2 });
    expect(passwordWait).toEqual({ seconds: 1.5, peakMs: 1500, overOneSecond: 1 });
    active.release();
    await first;
    await expect(fresh).resolves.toBe(false);
  } finally {
    now.mockRestore();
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
    expect(passwordQueue).toEqual({ full: 0, expired: 1, queued: 2 });
    await expect(fresh).resolves.toBe(false);
    expect(expired).not.toHaveBeenCalled();
  } finally {
    now.mockRestore();
  }
});
