import { describe, expect, test } from "bun:test";
import { Elysia } from "elysia";
import { apiPlugin } from "../routeApi";
import { appPlugin } from "../routeApp";

/**
 * Composed as server.ts does and driven through `handle`, so no port is bound
 * and no database or atuin binary is touched: the token guard answers first.
 * Bodies are valid, so a 401 cannot be mistaken for a validation 422 that
 * happened to be checked before auth.
 */
const app = new Elysia().use(apiPlugin).use(appPlugin);

const json = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

const ROUTES: Array<[string, RequestInit?]> = [
  ["/api/history?session=s1&cwd=/tmp&from=0&to=1&sort=duration&author=agent"],
  ["/api/history/0190f2a0b1c2d3e4f5a6b7c8d9e0f1a2/context?n=5"],
  ["/api/secrets/scan"],
  ["/api/secrets/preview", json("POST", { ids: ["0190f2a0"] })],
  ["/api/secrets/delete", json("POST", { ids: ["0190f2a0"], expectedTotal: 1, expectedCommands: 1, expectedFingerprint: "f" })],
  ["/api/sync-health?staleDays=30"],
  [
    "/api/users/1",
    json("DELETE", { expectedScope: { sessions: 0, records: 0, legacyHistory: 0 } }),
  ],
];

describe("history & cleanup routes require the token", () => {
  for (const [path, init] of ROUTES) {
    test(`${init?.method ?? "GET"} ${path.split("?")[0]}`, async () => {
      const res = await app.handle(new Request(`http://localhost${path}`, init));
      expect(res.status).toBe(401);
    });
  }
});
