// Offline only. Set the new TWO_FACTOR_ENCRYPTION_KEY while JWT_SECRET
// still holds the old signing key. Back up the database and stop writers first.
import { createDecipheriv, scryptSync } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { env } from "../src/config/env";
import { TwoFactorService } from "../src/modules/auth/twoFactor.service";

export function migrateSecret(value: string, oldKey: Buffer, service: TwoFactorService): string {
  if (value.startsWith("v2:")) {
    service.decryptSecret(value);
    return value;
  }
  if (!/^[a-f0-9]{32}:(?:[a-f0-9]{32})+$/.test(value)) throw new Error("Invalid legacy record");
  const [iv, data] = value.split(":");
  const decipher = createDecipheriv("aes-256-cbc", oldKey, Buffer.from(iv, "hex"));
  const secret = decipher.update(data, "hex", "utf8") + decipher.final("utf8");
  if (!/^[A-Z2-7]{16,128}={0,6}$/.test(secret)) throw new Error("Invalid legacy seed");
  const next = service.encryptSecret(secret);
  if (service.decryptSecret(next) !== secret) throw new Error("Migration verification failed");
  return next;
}

async function migrate() {
  if (!process.env.JWT_SECRET || !env.TWO_FACTOR_ENCRYPTION_KEY || env.NODE_ENV === "test") {
    throw new Error("Explicit persistent keys required");
  }
  const db = new PrismaClient();
  const service = new TwoFactorService();
  const oldKey = scryptSync(env.JWT_SECRET, "salt", 32);
  try {
    await db.$transaction(async tx => {
      const admins = await tx.admin.findMany({
        select: { id: true, twoFactorEnabled: true, twoFactorSecret: true },
      });
      let migrated = 0;
      for (const admin of admins) {
        const value = admin.twoFactorSecret;
        if (value === null && !admin.twoFactorEnabled) continue;
        if (!value) throw new Error("Missing seed");
        const next = migrateSecret(value, oldKey, service);
        if (next === value) continue;
        const result = await tx.admin.updateMany({
          where: { id: admin.id, twoFactorSecret: value },
          data: { twoFactorSecret: next },
        });
        if (result.count !== 1) throw new Error("Concurrent update");
        migrated++;
      }
      const revoked = await tx.refreshToken.updateMany({
        where: { isRevoked: false }, data: { isRevoked: true },
      });
      return { migrated, revoked: revoked.count };
    }).then(result => console.log(result));
  } finally {
    oldKey.fill(0);
    await db.$disconnect();
  }
}

if (require.main === module && process.argv[2] === "--apply") {
  migrate().catch(() => {
    console.error("Migration failed. Check database and keys before rotating secrets.");
    process.exitCode = 1;
  });
}
