import { describe, expect, test } from "bun:test";
import { Elysia } from "elysia";
import { apiPlugin } from "../routeApi";

/**
 * Query validation runs before the token guard, so a malformed query answers
 * 422 with no token and no database; a well-formed one reaches the guard and
 * answers 401. That difference is what these cases read.
 */
const app = new Elysia().use(apiPlugin);
const status = async (path: string) =>
  (await app.handle(new Request(`http://localhost${path}`))).status;

describe("/api/sync-health staleDays", () => {
  test("whole days pass validation", async () => {
    expect(await status("/api/sync-health?staleDays=1")).toBe(401);
    expect(await status("/api/sync-health?staleDays=3650")).toBe(401);
  });

  test("a fractional day is refused before the store's BigInt cutoff", async () => {
    expect(await status("/api/sync-health?staleDays=1.000000001")).toBe(422);
  });
});

describe("/api/history date bounds", () => {
  test("the last millisecond an int64 of nanoseconds holds passes", async () => {
    expect(await status("/api/history?from=9223372036854&to=9223372036854")).toBe(401);
  });

  test("a bound past it is refused rather than wrapped negative by SQLite", async () => {
    expect(await status("/api/history?from=9223372036855")).toBe(422);
    expect(await status("/api/history?to=10413792000000")).toBe(422);
  });
});
