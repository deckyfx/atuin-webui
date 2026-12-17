import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Elysia } from "elysia";
import { apiPlugin } from "../routeApi";
import { appPlugin } from "../routeApp";
import { getAppDb } from "../../db/app";
import { dashboardOwner, dashboardSessions } from "../../db/app-schema";
import { Account, LoginThrottle, SIGN_IN_REFUSED } from "../../services/account";
import { apiToken } from "../../services/auth";
import { useAccountFixture, type AccountFixture } from "../../services/__tests__/account-fixture";

/** Composed as server.ts does, driven through `handle`: no port is bound. */
const app = new Elysia().use(apiPlugin).use(appPlugin);

let fx: AccountFixture;
beforeAll(() => {
  fx = useAccountFixture();
});
afterAll(() => fx.restore());

beforeEach(() => {
  getAppDb().delete(dashboardOwner).run();
  getAppDb().delete(dashboardSessions).run();
  Account.forget();
  LoginThrottle.reset();
  Account.failureFloorMs = 0;
  fx.sync.users = { alice: "correct horse", mallory: "hers" };
  fx.sync.sessions = { "tok-alice": "alice" };
  fx.sync.down = false;
  fx.setClientSession("tok-alice");
});

const BASE = "http://127.0.0.1:3001";

const get = (path: string, headers: Record<string, string> = {}) =>
  app.handle(new Request(`${BASE}${path}`, { headers }));

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  app.handle(
    new Request(`${BASE}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    })
  );

/** The Cookie header a browser would send back after this response. */
function cookieOf(res: Response): Record<string, string> {
  const set = res.headers.get("set-cookie");
  if (!set) throw new Error("no Set-Cookie on the response");
  return { cookie: set.split(";")[0]! };
}

/** A guarded route that needs only the app database. */
const GUARDED = "/api/audit";

describe("GET /api/session", () => {
  test("is reachable unauthenticated and reports which screen to show", async () => {
    const res = await get("/api/session");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ authenticated: false, mode: "login", oidc: null });
  });

  test("is in setup mode while the client is not logged in", async () => {
    fx.setClientSession(null);
    expect(await (await get("/api/session")).json()).toEqual({ authenticated: false, mode: "setup", oidc: null });
  });

  test("names no user", async () => {
    const text = await (await get("/api/session")).text();
    expect(text).not.toContain("alice");
  });

  test("reports a signed-in browser as authenticated", async () => {
    const login = await post("/api/session/login", { username: "alice", password: "correct horse" });
    const res = await get("/api/session", cookieOf(login));
    expect(await res.json()).toEqual({ authenticated: true, mode: "login", oidc: null });
  });
});

describe("POST /api/session/login", () => {
  test("signs the owner in with a cookie the guard accepts", async () => {
    const res = await post("/api/session/login", { username: "alice", password: "correct horse" });
    expect(res.status).toBe(200);
    const setCookie = res.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Strict");
    expect(setCookie).not.toContain(apiToken());
    expect((await get(GUARDED, cookieOf(res))).status).toBe(200);
  });

  test("another account and a wrong password get the same answer", async () => {
    const other = await post("/api/session/login", { username: "mallory", password: "hers" });
    const wrong = await post("/api/session/login", { username: "alice", password: "nope" });
    for (const res of [other, wrong]) {
      expect(res.status).toBe(401);
      expect(res.headers.get("set-cookie")).toBeNull();
      expect(await res.json()).toEqual({ message: SIGN_IN_REFUSED });
    }
  });

  test("is rate limited with Retry-After", async () => {
    for (let i = 0; i < LoginThrottle.MAX_FAILURES; i++) {
      await post("/api/session/login", { username: "alice", password: "nope" });
    }
    const res = await post("/api/session/login", { username: "alice", password: "correct horse" });
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  test("refuses in setup mode, pointing at the token", async () => {
    fx.setClientSession(null);
    const res = await post("/api/session/login", { username: "alice", password: "correct horse" });
    expect(res.status).toBe(409);
  });
});

describe("the guard", () => {
  test("rejects a request with neither cookie nor token", async () => {
    expect((await get(GUARDED)).status).toBe(401);
    expect((await get(GUARDED, { cookie: "atuin_dashboard_session=forged" })).status).toBe(401);
  });

  test("still accepts the header token, without setting a cookie", async () => {
    const res = await get(GUARDED, { "x-dashboard-token": apiToken() });
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  test("does not renew a session used within the day", async () => {
    const login = await post("/api/session/login", { username: "alice", password: "correct horse" });
    expect((await get(GUARDED, cookieOf(login))).headers.get("set-cookie")).toBeNull();
  });

  test("renews a session last used over a day ago", async () => {
    const login = await post("/api/session/login", { username: "alice", password: "correct horse" });
    getAppDb()
      .update(dashboardSessions)
      .set({ lastSeenAt: Date.now() - 2 * 86_400_000 })
      .run();
    const res = await get(GUARDED, cookieOf(login));
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toBe(login.headers.get("set-cookie"));
  });
});

describe("signing out", () => {
  test("deletes the session and clears the cookie", async () => {
    const login = await post("/api/session/login", { username: "alice", password: "correct horse" });
    const res = await post("/api/session/logout", {}, cookieOf(login));
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toContain("Max-Age=0");
    expect((await get(GUARDED, cookieOf(login))).status).toBe(401);
  });

  test("works while the owner cannot be resolved, and the cookie stays dead after", async () => {
    const login = await post("/api/session/login", { username: "alice", password: "correct horse" });
    // The client re-logged in (same account) while the sync server is down:
    // the owner cannot be resolved, so the guard would answer 401.
    fx.sync.sessions["tok-alice-2"] = "alice";
    fx.setClientSession("tok-alice-2");
    fx.sync.down = true;
    expect((await get(GUARDED, cookieOf(login))).status).toBe(401);

    const res = await post("/api/session/logout", {}, cookieOf(login));
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toContain("Max-Age=0");

    // The lookup recovers for the same owner: the old cookie does not.
    fx.sync.down = false;
    Account.forget();
    expect((await get(GUARDED, cookieOf(login))).status).toBe(401);
    expect(getAppDb().select().from(dashboardSessions).all()).toEqual([]);
  });

  test("needs no valid session, and without a cookie changes nothing", async () => {
    const res = await post("/api/session/logout", {});
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toBeNull();
  });
});

describe("GET /auth?token=", () => {
  test("exchanges the token for a session and redirects", async () => {
    const res = await get(`/auth?token=${apiToken()}`);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/");
    expect(res.headers.get("set-cookie")).not.toContain(apiToken());
    expect((await get(GUARDED, cookieOf(res))).status).toBe(200);
  });

  test("works in setup mode, which is how first-run setup is reached", async () => {
    fx.setClientSession(null);
    const res = await get(`/auth?token=${apiToken()}`);
    const session = await get("/api/session", cookieOf(res));
    expect(await session.json()).toEqual({ authenticated: true, mode: "setup", oidc: null });
  });
});

describe("POST /api/setup/login", () => {
  test("a second setup login while one is running is refused", async () => {
    fx.setClientSession(null);
    const { AtuinCli } = await import("../../services/atuin-cli");
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const { spyOn } = await import("bun:test");
    const login = spyOn(AtuinCli, "login").mockImplementation(async () => {
      await gate;
      return { ok: false, stdout: "", stderr: "stopped", exitCode: 1 };
    });
    const post = () =>
      app.handle(
        new Request("http://127.0.0.1:3001/api/setup/login", {
          method: "POST",
          headers: { "content-type": "application/json", "x-dashboard-token": apiToken() },
          body: JSON.stringify({ username: "alice", password: "p", key: "k" }),
        })
      );
    try {
      const first = post();
      // Let the first request reach the login before sending the second.
      await Bun.sleep(20);
      const second = await post();
      expect(second.status).toBe(409);
      release();
      expect((await first).status).toBe(400);
      expect(login).toHaveBeenCalledTimes(1);
    } finally {
      login.mockRestore();
    }
  });
});
