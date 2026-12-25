import { createClient, createCluster } from "redis";
import type { RedisReply, SendCommandClusterFn } from "rate-limit-redis";
import { env } from "./env";
import { logger } from "../utils/logger";

interface RedisConnection {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, options?: { EX: number }): Promise<string | null>;
  ping(): Promise<string>;
  quit(): Promise<unknown>;
  command: SendCommandClusterFn;
}
let redisClient: RedisConnection | null = null;

export const rateLimitCommand: SendCommandClusterFn = async details => {
  if (!redisClient) throw new Error("Rate limit store unavailable");
  return redisClient.command(details);
};

/**
 * Initialize Redis connection if REDIS_URL is configured
 * Falls back to in-memory rate limiting if Redis is not available
 */
export const initRedis = async (): Promise<void> => {
  if (!env.REDIS_URL) {
    logger.info("Redis URL not configured, using in-memory rate limiting");
    return;
  }

  try {
    const options = {
      // Bound memory during an outage rather than queuing traffic until reconnection.
      disableOfflineQueue: true,
      commandsQueueMaxLength: 2048,
      socket: {
        connectTimeout: 5000,
        reconnectStrategy: (retries: number) => {
          if (retries > 10 && env.NODE_ENV !== "production") {
            logger.error("Redis reconnection failed after 10 attempts");
            return new Error("Redis reconnection limit exceeded");
          }
          return Math.min(retries * 100, 3000);
        },
      },
    };
    const onError = (err: Error) => logger.error("Redis client error:", err);
    if (process.env.REDIS_CLUSTER === "true") {
      const cluster = createCluster({ rootNodes: [{ url: env.REDIS_URL }], defaults: options });
      cluster.on("error", onError);
      await cluster.connect();
      redisClient = {
        get: key => cluster.get(key),
        set: (key, value, expiry) => cluster.set(key, value, expiry),
        ping: () => cluster.ping(),
        quit: () => cluster.quit(),
        command: ({ key, isReadOnly, command }) => cluster.sendCommand<RedisReply>(key, isReadOnly, command),
      };
    } else {
      const single = createClient({ ...options, url: env.REDIS_URL });
      single.on("error", onError);
      await single.connect();
      redisClient = {
        get: key => single.get(key),
        set: (key, value, expiry) => single.set(key, value, expiry),
        ping: () => single.ping(),
        quit: () => single.quit(),
        command: ({ command }) => single.sendCommand<RedisReply>(command),
      };
    }
    logger.info("Redis connection established successfully");
  } catch (error) {
    logger.error("Failed to initialize Redis:", error);
    redisClient = null;
    // Configured production replicas must agree on the rate-limit store.
    if (env.NODE_ENV === "production") throw error;
  }
};

/**
 * Get Redis client instance (may be null if not configured or connection failed)
 */
export const getRedisClient = (): RedisConnection | null => {
  return redisClient;
};

/**
 * Close Redis connection gracefully
 */
export const closeRedis = async (): Promise<void> => {
  if (redisClient) {
    try {
      await redisClient.quit();
      logger.info("Redis connection closed");
    } catch (error) {
      logger.error("Error closing Redis connection:", error);
    }
  }
};
