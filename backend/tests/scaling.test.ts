import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import type { Request, Response } from "express";
import { capacityLimit } from "../src/middlewares/capacity";
import { catalogRead, invalidateCatalog } from "../src/utils/catalog-cache";
import { QuoteRepository } from "../src/modules/quote/repository";
import { deliverNext } from "../src/quote-worker";
import { prisma } from "../src/config/db";

afterAll(async () => { await prisma.$disconnect(); });

const response = () => Object.assign(new EventEmitter(), {
    set: jest.fn().mockReturnThis(), status: jest.fn().mockReturnThis(), json: jest.fn(),
}) as unknown as Response;

test("overload sheds excess work and releases each slot exactly once", () => {
  const gate = capacityLimit(1);
  const next = jest.fn();
  const a = response(), b = response(), c = response();
  gate({} as Request, a, next);
  gate({} as Request, b, next);
  expect(b.status).toHaveBeenCalledWith(503);
  expect(b.set).toHaveBeenCalledWith("Retry-After", "2");
  a.emit("finish");
  a.emit("close");
  gate({} as Request, c, next);
  gate({} as Request, b, next);
  expect(next).toHaveBeenCalledTimes(2);
  c.emit("close");
  gate({} as Request, a, next);
  expect(next).toHaveBeenCalledTimes(3);
});

test("upload queue is bounded, FIFO and removes disconnected waiters", () => {
  const metrics = { queued: 0, expired: 0, rejected: 0 };
  const gate = capacityLimit(2, metrics);
  const calls: number[] = [];
  const clients = Array.from({ length: 6 }, response);
  const submit = (i: number) => gate({} as Request, clients[i], () => calls.push(i));
  [0, 1, 2, 3, 4].forEach(submit);
  expect(clients[4].status).toHaveBeenCalledWith(503);
  expect(calls).toEqual([0, 1]);
  clients[2].emit("close");
  submit(5);
  clients[0].emit("finish");
  clients[0].emit("close");
  expect(calls).toEqual([0, 1, 3]);
  clients[1].emit("close");
  expect(calls).toEqual([0, 1, 3, 5]);
  expect(metrics).toEqual({ queued: 3, expired: 0, rejected: 1 });
});

test("a timed out upload never starts later", () => {
  jest.useFakeTimers();
  try {
    const metrics = { queued: 0, expired: 0, rejected: 0 };
    const gate = capacityLimit(1, metrics);
    const a = response(), b = response(), next = jest.fn();
    gate({} as Request, a, next);
    gate({} as Request, b, next);
    jest.advanceTimersByTime(1001);
    expect(b.status).toHaveBeenCalledWith(503);
    expect(b.set).toHaveBeenCalledWith("Retry-After", "2");
    a.emit("finish");
    expect(next).toHaveBeenCalledTimes(1);
    expect(metrics).toEqual({ queued: 1, expired: 1, rejected: 1 });
  } finally {
    jest.useRealTimers();
  }
});

test("concurrent reads share one loader and a mutation isolates stale in-flight results", async () => {
  const values = new Map<string, string>();
  const store = {
    get: jest.fn(async (k: string) => values.get(k) ?? null),
    set: jest.fn(async (k: string, v: string) => { values.set(k, v); return "OK"; }),
  };
  let resolve!: (value: string) => void;
  const load = jest.fn(() => new Promise<string>(done => { resolve = done; }));
  const requests = Array.from({ length: 20 }, () => catalogRead("list", load, store));
  await new Promise(done => setImmediate(done));
  expect(load).toHaveBeenCalledTimes(1);
  await invalidateCatalog(store);
  const latest = jest.fn(async () => "new");
  expect(await catalogRead("list", latest, store)).toBe("new");
  resolve("old");
  await Promise.all(requests);
  expect(await catalogRead("list", latest, store)).toBe("new");
  expect(latest).toHaveBeenCalledTimes(1);
  store.get.mockRejectedValueOnce(new Error("unavailable"));
  expect(await catalogRead("list", latest, store)).toBe("new");
  expect(latest).toHaveBeenCalledTimes(2);
});

test.each(["categories", "brands"] as const)("creating a standalone entry only refreshes %s", async directory => {
  const values = new Map<string, string>();
  const store = {
    get: async (key: string) => values.get(key) ?? null,
    set: async (key: string, value: string) => { values.set(key, value); return "OK"; },
  };
  let generation = 1;
  const read = (key: string) => catalogRead(key, async () => generation, store, 15);
  const other = directory === "categories" ? "brands" : "categories";
  const keys = [directory, other, "product:example", '["products",1,12]'];
  expect(await Promise.all(keys.map(read))).toEqual([1, 1, 1, 1]);
  generation++;
  await invalidateCatalog(store, directory);
  expect(await Promise.all(keys.map(read))).toEqual([2, 1, 1, 1]);
  generation++;
  await invalidateCatalog(store);
  expect(await Promise.all(keys.map(read))).toEqual([3, 3, 3, 3]);
});

test("disabled caching and oversized values never write to Redis", async () => {
  const store = {
    get: jest.fn(async () => null),
    set: jest.fn(async () => "OK"),
  };
  const load = jest.fn(async () => "ক".repeat(90000));
  await catalogRead("large", load, store, 0);
  expect(store.get).not.toHaveBeenCalled();
  await catalogRead("large", load, store, 15);
  expect(store.set).not.toHaveBeenCalled();
  expect(load).toHaveBeenCalledTimes(2);
});

test("a failed catalog loader does not block subsequent reads", async () => {
  const store = {
    get: jest.fn(async () => null),
    set: jest.fn(async () => "OK"),
  };
  await expect(catalogRead("retry", async () => { throw new Error("DB unavailable"); }, store, 5))
    .rejects.toThrow("DB unavailable");
  expect(await catalogRead("retry", async () => "fresh", store, 5)).toBe("fresh");
  expect(store.set).toHaveBeenCalledWith(expect.any(String), JSON.stringify("fresh"), { EX: 5 });
});

test("jobs are committed with quotes, exclusively claimed, retried and removed on deletion", async () => {
  const old = process.env.QUOTE_OUTBOX;
  process.env.QUOTE_OUTBOX = "true";
  const repo = new QuoteRepository();
  const email = randomUUID() + "@example.test";
  const mail = {
    sendQuoteNotification: jest.fn().mockResolvedValue(true),
    sendQuoteConfirmation: jest.fn().mockResolvedValue(false),
  };
  try {
    const quote = await repo.create({ name: "Test", email, phone: "1234567890" });
    const where = { quoteId: quote.id };
    expect(await prisma.quoteDelivery.count({ where })).toBe(2);
    const now = new Date(Date.now() + 1000);
    await Promise.all([deliverNext(now, mail, quote.id), deliverNext(now, mail, quote.id)]);
    await deliverNext(now, mail, quote.id);
    expect(mail.sendQuoteNotification).toHaveBeenCalledTimes(1);
    expect(mail.sendQuoteConfirmation).toHaveBeenCalledTimes(1);
    expect(await deliverNext(now, mail, quote.id)).toBe(false);
    for (let i = 1; i <= 5; i++) {
      await deliverNext(new Date(now.getTime() + i * 1000000), mail, quote.id);
    }
    expect(mail.sendQuoteConfirmation).toHaveBeenCalledTimes(6);
    expect(await prisma.quoteDelivery.count({ where: { ...where, failed: true } })).toBe(1);
    await repo.delete(quote.id);
    expect(await prisma.quoteDelivery.count({ where })).toBe(0);
  } finally {
    if (old === undefined) delete process.env.QUOTE_OUTBOX;
    else process.env.QUOTE_OUTBOX = old;
    await prisma.quoteRequest.deleteMany({ where: { email } });
  }
});
