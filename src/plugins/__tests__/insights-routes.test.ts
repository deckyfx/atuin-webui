import { describe, expect, test } from "bun:test";
import { Elysia } from "elysia";
import { apiPlugin } from "../routeApi";
import { appPlugin } from "../routeApp";
import { insightsGuard } from "../insights-params";
import { AuthorSplitUnavailableError } from "../../stores/insights-store";

/**
 * Composed as server.ts does and driven through `handle`, so no port is bound.
 * These routes return command text and usage patterns, so each one must sit
 * behind the same token guard as the rest of the API.
 */
const app = new Elysia().use(apiPlugin).use(appPlugin);

const ROUTES = [
  "/api/insights/authors",
  "/api/insights/patterns?tz=Europe/Berlin",
  "/api/insights/failures?tz=Europe/Berlin&author=agent",
  "/api/insights/top-commands",
];

describe("insights routes", () => {
  test.each(ROUTES)("%s is refused without a token", async (path) => {
    const res = await app.handle(new Request(`http://localhost${path}`));
    expect(res.status).toBe(401);
  });
});

describe("insightsGuard", () => {
  test("an unknown zone is a 400, not a 500", async () => {
    const set: { status?: number | string } = {};
    const out = await insightsGuard({ tz: "Mars/Olympus_Mons" }, set, () => "ran");
    expect(set.status).toBe(400);
    expect(out).toEqual({ message: "Unknown time zone: Mars/Olympus_Mons" });
  });

  test("a missing author split is a 400", async () => {
    const set: { status?: number | string } = {};
    await insightsGuard({ tz: "UTC", author: "agent" }, set, () => {
      throw new AuthorSplitUnavailableError();
    });
    expect(set.status).toBe(400);
  });

  test("defaults: UTC and all authors", async () => {
    const set: { status?: number | string } = {};
    const out = await insightsGuard({}, set, (tz, author) => `${tz}:${author}`);
    expect(out).toBe("UTC:all");
    expect(set.status).toBeUndefined();
  });

  test("other errors propagate to the plugin's handler", async () => {
    const set: { status?: number | string } = {};
    await expect(
      insightsGuard({}, set, () => {
        throw new Error("boom");
      })
    ).rejects.toThrow("boom");
  });
});
