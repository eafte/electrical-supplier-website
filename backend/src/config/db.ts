/**
 * Database Configuration
 *
 * Prisma ORM client initialization with singleton pattern.
 *
 * **Singleton Pattern:**
 * Ensures only one Prisma Client instance exists throughout application lifecycle.
 * Critical for:
 * - Connection pooling (Prisma manages internal connection pool)
 * - Memory efficiency (avoids multiple client instances)
 * - Hot reload support in development (prevents connection leaks)
 *
 * **Development Mode:**
 * - Stores client in global scope to survive hot reloads
 * - Next.js/Nodemon can trigger multiple module loads
 * - Global assignment prevents connection pool exhaustion
 *
 * **Production Mode:**
 * - Creates new client instance on each deploy
 * - No global assignment needed (single initialization)
 *
 * **Logging:**
 * - error: Logs query errors
 * - warn: Logs warnings (slow queries, etc.)
 * - info, query: Disabled by default for performance
 *
 * **Connection Management:**
 * - connectDatabase(): Called on server startup
 * - disconnectDatabase(): Called on graceful shutdown (SIGTERM, SIGINT)
 * - $connect() is lazy - first query triggers actual connection
 *
 * @see {@link https://www.prisma.io/docs/guides/performance-and-optimization/connection-management Prisma Connection Management}
 * @module DatabaseConfig
 */

import { PrismaClient } from "@prisma/client";
import { logger } from "../utils/logger";
import { env } from "./env";

/**
 * Prisma Client Singleton Factory
 * Creates Prisma Client instance with logging configuration
 */
const prismaClientSingleton = () => {
  const enablePrismaStdoutLogging = env.NODE_ENV !== "test";

  const client = new PrismaClient({
    // Avoid noisy stdout logging during tests; route logs via Prisma events elsewhere if needed.
    log: enablePrismaStdoutLogging
      ? [
          { emit: "event", level: "error" },
          { emit: "event", level: "warn" },
        ]
      : [],
  });

  if (enablePrismaStdoutLogging) {
    client.$on("warn", (e) => {
      logger.warn("Prisma warning", {
        message: e.message,
        target: (e as any).target,
      });
    });

    client.$on("error", (e) => {
      // This is Prisma-internal logging (query errors, connection issues, etc.)
      // Application errors (e.g., P2002) are handled by the API error middleware.
      logger.error(
        "Prisma error",
        {
          name: "Prisma",
          message: e.message,
        },
        {
          target: (e as any).target,
        },
      );
    });
  }

  return client;
};

declare global {
  var prisma: undefined | ReturnType<typeof prismaClientSingleton>;
}

export const prisma = globalThis.prisma ?? prismaClientSingleton();

if (env.NODE_ENV !== "production") {
  globalThis.prisma = prisma;
}

// An optional read-only PostgreSQL endpoint for public catalog lists only.
const reader = process.env.CATALOG_DATABASE_URL
  ? new PrismaClient({ datasourceUrl: process.env.CATALOG_DATABASE_URL }) : null;
let retryAt = 0;
let probing = false;

export async function catalogQuery<T>(query: (db: PrismaClient) => Promise<T>): Promise<T> {
  if (!reader || Date.now() < retryAt || probing) return query(prisma);
  if (retryAt) probing = true;
  try {
    const value = await query(reader);
    retryAt = 0;
    return value;
  } catch (error) {
    // A disconnected pool may surface an unclassified driver error. Retry this
    // read once on the primary; errors from the primary propagate normally.
    if (error instanceof Error && error.name === "PrismaClientValidationError") throw error;
    retryAt = Date.now() + 15000;
    logger.warn("Catalog replica unavailable, reading from primary");
    return query(prisma);
  } finally {
    probing = false;
  }
}

// Connect to database
export const connectDatabase = async (): Promise<void> => {
  try {
    await prisma.$connect();
    logger.info("Database connected");
  } catch (error) {
    if (error instanceof Error) {
      logger.error("Database connection failed", {
        name: error.name,
        message: error.message,
        stack: error.stack,
      });
    } else {
      logger.error("Database connection failed", error);
    }
    process.exit(1);
  }
};

// Disconnect from database
export const disconnectDatabase = async (): Promise<void> => {
  try {
    await Promise.all([prisma.$disconnect(), reader?.$disconnect()]);
    logger.info("Database disconnected");
  } catch (error) {
    logger.error("Error disconnecting database:", error);
  }
};
