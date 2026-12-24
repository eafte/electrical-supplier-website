import { randomUUID, createHash } from "node:crypto";
import { cacheEvent } from "../metrics";
import { getRedisClient } from "../config/redis";

type Store = Pick<NonNullable<ReturnType<typeof getRedisClient>>, "get" | "set">;
type Directory = "categories" | "brands";
const revisions = {
  products: "catalog:v1:revision",
  categories: "catalog:v1:categories:revision",
  brands: "catalog:v1:brands:revision",
};
const pending = new Map<string, Promise<unknown>>();
const maxBytes = 256 * 1024;

export async function invalidateCatalog(store: Store | null = getRedisClient(), only?: Directory) {
  // A loader already in flight can only repopulate the old generation.
  if (!store) return;
  const keys = only ? [revisions[only]] : Object.values(revisions);
  await Promise.all(keys.map(key => store.set(key, randomUUID()).catch(() => undefined)));
}

export async function catalogRead<T>(key: string, load: () => Promise<T>,
  store: Store | null = getRedisClient(), ttl = Number(process.env.CATALOG_TTL_SECONDS ?? 15)): Promise<T> {
  if (!store || !Number.isInteger(ttl) || ttl < 1 || ttl > 60) return load();
  const versionKey = key === "categories" || key === "brands" ? revisions[key] : revisions.products;
  const revision = await store.get(versionKey).catch(() => undefined);
  if (revision === undefined) return load();
  const cacheKey = "catalog:v1:" + (revision ?? "initial") + ":" + createHash("sha256").update(key).digest("hex");
  const shared = pending.get(cacheKey);
  if (shared) return shared as Promise<T>;
  if (pending.size >= 128) return load();
  const fetchValue = async () => {
    const entry = await store.get(cacheKey).catch(() => null);
    if (entry) {
      try { const value = JSON.parse(entry) as T; cacheEvent(true); return value; } catch { /* Replace unreadable entries. */ }
    }
    cacheEvent(false);
    const result = await load();
    const body = JSON.stringify(result);
    if (body && Buffer.byteLength(body) <= maxBytes) {
      await store.set(cacheKey, body, { EX: ttl }).catch(() => undefined);
    }
    return result;
  };
  const task = fetchValue();
  pending.set(cacheKey, task);
  try { return await task; } finally { pending.delete(cacheKey); }
}
