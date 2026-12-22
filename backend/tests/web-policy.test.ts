import {
  afterAll,
  beforeAll,
  describe,
  expect,
  jest,
  test,
} from "@jest/globals";
import { once } from "node:events";
import fs from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import pino from "pino";
import { logger } from "../src/utils/logger";
import { createApp } from "../src/app";
import { env } from "../src/config/env";
import { AppError } from "../src/middlewares/error.middleware";
import {
  initializeRateLimiters,
  shutdownRateLimiters,
} from "../src/middlewares/rateLimit.middleware";

jest.mock("../src/config/sentry", () => ({ captureException: jest.fn() }));
jest.mock("../src/modules/auth/service", () => ({
  AuthService: class {
    login() {
      return {
        token: "sample-access",
        refreshToken: "sample-refresh",
        admin: { id: "sample" },
      };
    }
    verify2FA() {
      return this.login();
    }
    refreshAccessToken() {
      return this.login();
    }
    revokeRefreshToken() {
      return Promise.resolve();
    }
  },
}));

const origin = "https://shop.example";
const original = {
  NODE_ENV: env.NODE_ENV,
  CORS_ORIGIN: env.CORS_ORIGIN,
  UPLOAD_DIR: env.UPLOAD_DIR,
};
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "web-policy-"));
const accessLog: string[] = [];
let server: Server;
let base: string;
let auth: string;
beforeAll(async () => {
  fs.mkdirSync(path.join(dir, "images"));
  fs.writeFileSync(path.join(dir, "images", "sample.png"), "fixture");
  initializeRateLimiters();
  Object.assign(env, {
    NODE_ENV: "production",
    CORS_ORIGIN: origin,
    UPLOAD_DIR: dir,
  });
  const sink = pino(
    { level: "info" },
    {
      write(line: string) {
        accessLog.push(line);
      },
    },
  );
  const spy = jest.spyOn(logger, "getPinoLogger").mockReturnValue(sink);
  const app = createApp();
  spy.mockRestore();
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  auth = base + "/api/" + env.API_VERSION + "/auth";
});
afterAll(async () => {
  Object.assign(env, original);
  if (server)
    await new Promise<void>((resolve) => server.close(() => resolve()));
  await shutdownRateLimiters();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("CORS", () => {
  function preflight(value: string) {
    return fetch(auth + "/login", {
      method: "OPTIONS",
      headers: { Origin: value, "Access-Control-Request-Method": "POST" },
    });
  }
  test("allows credentials for the configured origin", async () => {
    const response = await preflight(origin);
    expect(response.status).toBe(204);
    expect(response.headers.get("access-control-allow-origin")).toBe(origin);
    expect(response.headers.get("access-control-allow-credentials")).toBe(
      "true",
    );
    expect(response.headers.get("vary")).toContain("Origin");
  });
  test.each(["https://other.example", "null"])(
    "rejects %s without a server error",
    async (value) => {
      const response = await preflight(value);
      expect(response.headers.has("access-control-allow-origin")).toBe(false);
      expect(response.status).toBe(403);
    },
  );
});

describe("Directory listing", () => {
  test("serves a named fixture but never lists the upload directory", async () => {
    expect(
      await (await fetch(base + "/uploads/images/sample.png")).text(),
    ).toBe("fixture");
    const response = await fetch(base + "/uploads/images/");
    expect(response.status).toBe(404);
    expect(await response.text()).not.toContain("sample.png");
  });
});

describe("Production debug information", () => {
  test.each([
    new Error("private-diagnostic"),
    new AppError(500, "private-diagnostic"),
  ])("uses a generic server error for %p", async (error) => {
    const { errorHandler } =
      await import("../src/middlewares/error.middleware");
    const json = jest.fn();
    const status = jest.fn().mockReturnValue({ json });
    errorHandler(
      error,
      { originalUrl: "/test", method: "GET" } as Parameters<
        typeof errorHandler
      >[1],
      { status } as unknown as Parameters<typeof errorHandler>[2],
      jest.fn(),
    );
    expect(status).toHaveBeenCalledWith(500);
    expect(json).toHaveBeenCalledWith({
      success: false,
      error: "Internal server error",
    });
  });
});

const credentials = { email: "test@example.com", password: "fixture-password" };
function post(
  route: string,
  data: object,
  headers: Record<string, string> = {},
) {
  return fetch(auth + route, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(data),
  });
}
describe("Sensitive information", () => {
  test("does not echo query values in missing route responses", async () => {
    const response = await fetch(auth + "/missing?token=sample-private-value");
    expect(response.status).toBe(404);
    expect(await response.text()).not.toContain("sample-private-value");
  });
  test("omits query values, request headers and response cookies from access logs", async () => {
    accessLog.length = 0;
    const response = await post("/login?ref=sample-query", credentials, {
      Authorization: "Bearer sample-auth",
      Cookie: "session=sample-session",
    });
    expect(response.status).toBe(200);
    const lines = accessLog.join("");
    expect(lines).toContain("/auth/login");
    for (const marker of [
      "sample-query",
      "sample-auth",
      "sample-session",
      "sample-refresh",
      credentials.password,
    ]) {
      expect(lines).not.toContain(marker);
    }
  });
  test("keeps the password and refresh credential out of login JSON", async () => {
    const response = await post("/login", credentials);
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain("sample-access");
    expect(body).not.toContain(credentials.password);
    expect(body).not.toContain("sample-refresh");
  });
});

function expectProtected(response: Response, name: string) {
  const cookie = response.headers
    .getSetCookie()
    .find((line) => line.startsWith(name + "="));
  expect(cookie).toMatch(/; HttpOnly(?:;|$)/i);
  expect(cookie).toMatch(/; Secure(?:;|$)/i);
  expect(cookie).toMatch(/; SameSite=Strict(?:;|$)/i);
}
describe("Production cookie flags", () => {
  test.each(["/login", "/verify-2fa"])(
    "protects both cookies for %s",
    async (route) => {
      const response = await post(
        route,
        route === "/login"
          ? credentials
          : { adminId: "sample", code: "123456" },
      );
      expect(response.status).toBe(200);
      expectProtected(response, "refreshToken");
      expectProtected(response, "csrf-token");
    },
  );
  test.each(["/refresh", "/logout"])(
    "preserves flags for %s",
    async (route) => {
      const csrf = "a".repeat(64);
      const response = await post(
        route,
        {},
        {
          Cookie: "refreshToken=sample-refresh; csrf-token=" + csrf,
          "X-CSRF-Token": csrf,
        },
      );
      expect(response.status).toBe(200);
      expectProtected(response, "refreshToken");
      if (route === "/logout") expectProtected(response, "csrf-token");
    },
  );
});
