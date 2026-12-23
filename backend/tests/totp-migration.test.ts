import { createCipheriv, randomBytes, scryptSync } from "node:crypto";
import speakeasy from "speakeasy";
import { migrateSecret } from "../scripts/migrate-totp";
import { env } from "../src/config/env";
import { TwoFactorService } from "../src/modules/auth/twoFactor.service";

test("legacy enrollments survive migration and subsequent signing key changes", () => {
  const service = new TwoFactorService();
  const secret = service.generateSecret("fixture@example.test").secret;
  const key = scryptSync(env.JWT_SECRET, "salt", 32);
  const iv = randomBytes(16);
  const cipher = createCipheriv("aes-256-cbc", key, iv);
  const legacy = iv.toString("hex") + ":" + cipher.update(secret, "utf8", "hex") + cipher.final("hex");
  const next = migrateSecret(legacy, key, service);
  expect(migrateSecret(next, key, service)).toBe(next);
  expect(() => migrateSecret(legacy, randomBytes(32), service)).toThrow();
  expect(() => service.decryptSecret(legacy)).toThrow();
  const original = env.JWT_SECRET;
  try {
    env.JWT_SECRET = randomBytes(32).toString("hex");
    const token = speakeasy.totp({ secret, encoding: "base32" });
    expect(service.verifyToken(service.decryptSecret(next), token)).toBe(true);
    const changed = next.slice(0, -1) + (next.endsWith("0") ? "1" : "0");
    expect(() => service.decryptSecret(changed)).toThrow();
  } finally {
    env.JWT_SECRET = original;
  }
});
