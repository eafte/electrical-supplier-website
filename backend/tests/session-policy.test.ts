import { describe, expect, jest, test } from "@jest/globals";
import jwt from "jsonwebtoken";
import legacyBcrypt from "bcryptjs";
import { env } from "../src/config/env";
import { AuthService } from "../src/modules/auth/service";
import { AuthRepository } from "../src/modules/auth/repository";
import { RefreshTokenRepository } from "../src/modules/auth/refreshToken.repository";

afterEach(() => jest.restoreAllMocks());

describe("Session policy", () => {
  const service = new AuthService();

  test("a prepared access key still rejects other keys and algorithms", async () => {
    const other = jwt.sign({ id: "fixture" }, env.JWT_REFRESH_SECRET, { algorithm: "HS256" });
    const wrongAlgorithm = jwt.sign({ id: "fixture" }, env.JWT_SECRET, { algorithm: "HS384" });
    for (const token of [other, wrongAlgorithm]) {
      await expect(service.verifyToken(token)).rejects.toMatchObject({ statusCode: 401 });
    }
  });

  test("accepts current HS256 access tokens and rejects expired ones", async () => {
    const sign = (expiresIn: number) => jwt.sign({ id: "fixture" }, env.JWT_SECRET, { expiresIn });
    await expect(service.verifyToken(sign(300))).resolves.toMatchObject({ id: "fixture" });
    await expect(service.verifyToken(sign(-60))).rejects.toMatchObject({ statusCode: 401 });
  });

  test.each(["expired", "revoked", "inactive"])("does not renew a session marked %s", async reason => {
    const record = {
      id: "session",
      adminId: "fixture",
      admin: { isActive: reason !== "inactive" },
      expiresAt: new Date(Date.now() + (reason === "expired" ? -60000 : 60000)),
      isRevoked: reason === "revoked",
    };
    type Session = Awaited<ReturnType<RefreshTokenRepository["findByToken"]>>;
    jest.spyOn(RefreshTokenRepository.prototype, "findByToken").mockResolvedValue(record as Session);
    const create = jest.spyOn(RefreshTokenRepository.prototype, "create").mockRejectedValue(new Error("Unexpected write"));
    await expect(service.refreshAccessToken("fixture")).rejects.toMatchObject({ statusCode: 401 });
    expect(create).not.toHaveBeenCalled();
  });

  test("password verification rejects an incorrect password and accepts a matching hash", async () => {
    const repository = new AuthRepository();
    const { hash } = await import("bcryptjs");
    const digest = await hash("fixture-password", 4);
    await expect(repository.verifyPassword("other-password", digest)).resolves.toBe(false);
    await expect(repository.verifyPassword("fixture-password", digest)).resolves.toBe(true);
  });

  test("new hashes preserve the configured cost and work with the previous verifier", async () => {
    const repository = new AuthRepository();
    const password = "fixture-নিরাপদ-123";
    const digest = await repository.hashPassword(password);
    expect(legacyBcrypt.getRounds(digest)).toBe(env.BCRYPT_ROUNDS);
    expect(await legacyBcrypt.compare(password, digest)).toBe(true);
    expect(await repository.verifyPassword(password, digest)).toBe(true);
    expect(await repository.verifyPassword("wrong", digest)).toBe(false);
  });

  test("concurrent comparisons preserve existing bcryptjs credentials and reject mismatches", async () => {
    const repository = new AuthRepository();
    const password = "fixture-নিরাপদ-123";
    const digest = await legacyBcrypt.hash(password, 10);
    const legacy = digest.replace(/^\$2a\$/, "$2y$");
    const results = await Promise.all([
      repository.verifyPassword(password, digest),
      repository.verifyPassword("wrong", digest),
      repository.verifyPassword(password, legacy),
      repository.verifyPassword("wrong", legacy),
    ]);
    expect(results).toEqual([true, false, true, false]);
  });
});
