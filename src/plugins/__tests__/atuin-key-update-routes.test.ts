import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Elysia } from "elysia";
import { apiPlugin } from "../routeApi";
import { appPlugin } from "../routeApp";
import { getAppDb } from "../../db/app";
import { apiKeys, dashboardOwner, dashboardSessions, pruneAudit } from "../../db/app-schema";
import { Account, LoginThrottle } from "../../services/account";
import { AtuinCli } from "../../services/atuin-cli";
import { apiToken } from "../../services/auth";
import { useAccountFixture, type AccountFixture } from "../../services/__tests__/account-fixture";

/** Composed as server.ts does, driven through `handle`: no port is bound. */
const app = new Elysia().use(apiPlugin).use(appPlugin);
const BASE = "http://127.0.0.1:3001";

/** Stands in for `atuin key`: not a real key, and never derived from one. */
const FAKE_WORDS = Array.from({ length: 24 }, (_, i) => `word${"abcdefghijklmnopqrstuvwx"[i]}`).join(" ");

let fx: AccountFixture;
beforeAll(() => {
  fx = useAccountFixture();
});
afterAll(() => fx.restore());

let keyWords: ReturnType<typeof spyOn<typeof AtuinCli, "keyWords">>;
beforeEach(() => {
  const db = getAppDb();
  for (const table of [dashboardOwner, dashboardSessions, apiKeys, pruneAudit]) db.delete(table).run();
  Account.forget();
  LoginThrottle.reset();
  Account.failureFloorMs = 0;
  fx.sync.users = { alice: "correct horse" };
  fx.sync.sessions = { "tok-alice": "alice" };
  fx.sync.down = false;
  fx.setClientSession("tok-alice");
  keyWords = spyOn(AtuinCli, "keyWords").mockImplementation(async () => FAKE_WORDS);
});
afterEach(() => keyWords.mockRestore());

const TOKEN = () => ({ "x-dashboard-token": apiToken() });

function call(method: string, path: string, headers: Record<string, string> = {}, body?: unknown) {
  return app.handle(
    new Request(`${BASE}${path}`, {
      method,
      headers: body === undefined ? headers : { "content-type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  );
}

/** The Cookie header of a browser signed in as the owner. */
async function signedIn(): Promise<Record<string, string>> {
  const res = await call("POST", "/api/session/login", {}, { username: "alice", password: "correct horse" });
  return { cookie: res.headers.get("set-cookie")!.split(";")[0]! };
}

const reveal = (headers: Record<string, string>, password = "correct horse") =>
  call("POST", "/api/atuin-key/reveal", headers, { password });

/** Every audit row, as stored. */
const auditRows = () => getAppDb().select().from(pruneAudit).all();

describe("POST /api/atuin-key/reveal", () => {
  test("is refused for the setup token, even with the right password, and audited", async () => {
    const res = await reveal(TOKEN());
    expect(res.status).toBe(403);
    expect(keyWords).not.toHaveBeenCalled();
    expect(auditRows()).toMatchObject([{ action: "atuin-key-reveal", actor: "token", status: "failed" }]);
  });

  test("is refused for an API key", async () => {
    const created = await call("POST", "/api/keys", TOKEN(), { name: "agent" });
    const { key, id } = (await created.json()) as { key: string; id: number };
    const res = await reveal({ authorization: `Bearer ${key}` });
    expect(res.status).toBe(403);
    expect(keyWords).not.toHaveBeenCalled();
    expect(auditRows().find((r) => r.action === "atuin-key-reveal")).toMatchObject({
      actor: `key:${id}:agent`,
      status: "failed",
    });
  });

  test("is refused for the wrong password, which counts toward the sign-in lockout", async () => {
    const cookie = await signedIn();
    for (let i = 0; i < LoginThrottle.MAX_FAILURES; i++) {
      const res = await reveal(cookie, "wrong");
      expect(res.status).toBe(403);
    }
    expect(keyWords).not.toHaveBeenCalled();
    // Locked out now: even the right password waits, and so does the sign-in form.
    const locked = await reveal(cookie);
    expect(locked.status).toBe(429);
    expect(locked.headers.get("retry-after")).toBeTruthy();
    const signIn = await call("POST", "/api/session/login", {}, { username: "alice", password: "correct horse" });
    expect(signIn.status).toBe(429);
    expect(auditRows().every((r) => r.actor === "owner" && r.status === "failed")).toBe(true);
  });

  test("shows the words to a signed-in browser with the right password, uncached and unlogged", async () => {
    const cookie = await signedIn();
    const res = await reveal(cookie);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ words: FAKE_WORDS });
    expect(keyWords).toHaveBeenCalledTimes(1);

    const rows = auditRows();
    expect(rows).toMatchObject([{ action: "atuin-key-reveal", actor: "owner", status: "succeeded" }]);
    // Neither the key nor the password reaches the audit log.
    const stored = JSON.stringify(rows);
    for (const word of FAKE_WORDS.split(" ")) expect(stored).not.toContain(word);
    expect(stored).not.toContain("correct horse");
  });
});

describe("POST /api/atuin-key/reveal, client login changes", () => {
  test("withholds the words when the client logs in as someone else during the check", async () => {
    const cookie = await signedIn();
    // `atuin login` as another account lands while the key is being read.
    keyWords.mockImplementation(async () => {
      fx.setClientSession("tok-bob");
      return FAKE_WORDS;
    });
    const res = await reveal(cookie);
    expect(res.status).toBe(409);
    const text = await res.text();
    expect(text).not.toContain(FAKE_WORDS);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });
});

describe("GET /api/atuin-key", () => {
  test("is null when the client has no key, never the key itself", async () => {
    // atuin fails `atuin key` when there is no key file to load.
    const keyBase64 = spyOn(AtuinCli, "keyBase64").mockImplementation(async () => null);
    const version = spyOn(AtuinCli, "version").mockImplementation(async () => "atuin 18.27.0");
    try {
      const res = await call("GET", "/api/atuin-key", TOKEN());
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ id: null });
    } finally {
      keyBase64.mockRestore();
      version.mockRestore();
    }
  });
});

describe("POST /api/doctor/update-atuin", () => {
  const saved = Bun.env.ATUIN_BIN;
  afterEach(() => {
    if (saved === undefined) delete Bun.env.ATUIN_BIN;
    else Bun.env.ATUIN_BIN = saved;
  });

  test("is refused for an atuin managed outside the dashboard, and audited", async () => {
    Bun.env.ATUIN_BIN = "/opt/atuin/bin/atuin";
    const res = await call("POST", "/api/doctor/update-atuin", TOKEN(), { version: "18.27.0" });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { message: string }).message).toContain("managed outside the dashboard");
    // Refused before anything was looked up or downloaded.
    expect(fx.sync.calls.filter((c) => c.includes("github"))).toEqual([]);
    expect(auditRows()).toMatchObject([
      { action: "atuin-update", actor: "token", status: "failed", rule: JSON.stringify({ version: "18.27.0" }) },
    ]);
  });
});
