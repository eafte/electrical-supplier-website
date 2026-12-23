import { expect, jest, test } from "@jest/globals";
import { randomBytes } from "node:crypto";

function loadProduction(overrides: Record<string, string>) {
  const secret = () => randomBytes(32).toString("hex");
  const original = process.env;
  try {
    process.env = {
      NODE_ENV: "production",
      DATABASE_URL: "file:./fixture.db",
      JWT_SECRET: secret(),
      JWT_REFRESH_SECRET: secret(),
      COOKIE_SECRET: secret(),
      TWO_FACTOR_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
      CORS_ORIGIN: "https://shop.example",
      ...overrides,
    };
    jest.isolateModules(() => {
      jest.requireActual("../src/config/env");
    });
  } finally {
    process.env = original;
  }
}

test("allows an explicit production origin and separate secrets", () => {
  expect(() => loadProduction({})).not.toThrow();
});
test.each(["JWT_SECRET", "JWT_REFRESH_SECRET", "COOKIE_SECRET"])("rejects short production %s", key => {
  expect(() => loadProduction({ [key]: "short" })).toThrow(key);
});
test("rejects missing or reused 2FA keys", () => {
  const key = randomBytes(32).toString("base64");
  expect(() => loadProduction({ TWO_FACTOR_ENCRYPTION_KEY: "" })).toThrow("TWO_FACTOR_ENCRYPTION_KEY");
  expect(() => loadProduction({ TWO_FACTOR_ENCRYPTION_KEY: key, JWT_SECRET: key })).toThrow("TWO_FACTOR_ENCRYPTION_KEY");
});
test("rejects wildcard CORS in production", () => {
  expect(() => loadProduction({ CORS_ORIGIN: "https://shop.example,*" })).toThrow("CORS_ORIGIN");
});
