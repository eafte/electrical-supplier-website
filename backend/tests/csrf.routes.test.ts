import { afterAll, beforeAll, expect, jest, test } from "@jest/globals";
import type { Request, Response } from "express";
import { createApp } from "../src/app";
import { initializeRateLimiters, shutdownRateLimiters } from "../src/middlewares/rateLimit.middleware";
import { once } from "events";
import { Server } from "http";
import { AddressInfo } from "net";
import { env } from "../src/config/env";

jest.mock("../src/modules/auth/controller", () => ({
  AuthController: class {
    refresh = (_req: Request, res: Response) => res.sendStatus(204);
    logout = this.refresh;
    login = this.refresh;
    verify = this.refresh;
    verify2FA = this.refresh;
  },
}));

let server: Server;
let url: string;
beforeAll(async () => {
  initializeRateLimiters();
  const app = createApp();
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/${env.API_VERSION}/auth`;
});
afterAll(async () => {
  await shutdownRateLimiters();
  if (server) await new Promise<void>(resolve => server.close(() => resolve()));
});

const token = "a".repeat(64);
for (const route of ["refresh", "logout"]) {
  const cases: [string, string, string, unknown, number][] = [
    ["missing cookie", "", token, undefined, 403],
    ["missing token", token, "", undefined, 403],
    ["different token", token, "b".repeat(64), undefined, 403],
    ["short header", token, "abc", undefined, 403],
    ["invalid body type", token, "", {}, 403],
    ["invalid cookie format", "abc", "abc", undefined, 403],
    ["matching header", token, token, undefined, 204],
    ["matching body", token, "", token, 204],
  ];
  test.each(cases)(route + " %s", async (_, cookie, header, body, expected) => {
    const response = await fetch(url + "/" + route, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(cookie && { Cookie: "csrf-token=" + cookie }),
        ...(header && { "X-CSRF-Token": header }),
      },
      body: JSON.stringify({ csrfToken: body }),
    });
    expect(response.status).toBe(expected);
  });
}
