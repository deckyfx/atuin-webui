import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Elysia } from "elysia";
import { apiPlugin } from "../routeApi";
import { appPlugin } from "../routeApp";
import { getAppDb } from "../../db/app";
import * as historyDb from "../../db/history";
import { apiKeys, dashboardOwner, dashboardSessions, ownerProfile, pruneAudit } from "../../db/app-schema";
import { Account, LoginThrottle } from "../../services/account";
import { keyHash, LAST_USED_RESOLUTION_MS } from "../../services/api-keys";
import { apiToken } from "../../services/auth";
import { ExactDelete } from "../../services/exact-delete";
import { Profile } from "../../services/profile";
import { OwnerStore } from "../../stores/account-store";
import { AuditStore } from "../../stores/audit-store";
import { serverFixture } from "../../stores/__tests__/server-fixture";
import { useAccountFixture, type AccountFixture } from "../../services/__tests__/account-fixture";

/** Composed as server.ts does, driven through `handle`: no port is bound. */
const app = new Elysia().use(apiPlugin).use(appPlugin);
const BASE = "http://127.0.0.1:3001";

let fx: AccountFixture;
beforeAll(() => {
  fx = useAccountFixture();
});
afterAll(() => fx.restore());

beforeEach(() => {
  const db = getAppDb();
  for (const table of [dashboardOwner, dashboardSessions, ownerProfile, apiKeys, pruneAudit]) db.delete(table).run();
  Account.forget();
  LoginThrottle.reset();
  Account.failureFloorMs = 0;
  fx.sync.users = { alice: "correct horse" };
  fx.sync.sessions = { "tok-alice": "alice" };
  fx.sync.down = false;
  fx.setClientSession("tok-alice");
});

const TOKEN = () => ({ "x-dashboard-token": apiToken() });
const bearer = (key: string) => ({ authorization: `Bearer ${key}` });

/** A request to the composed app. */
function call(method: string, path: string, headers: Record<string, string> = {}, body?: unknown) {
  return app.handle(
    new Request(`${BASE}${path}`, {
      method,
      headers: body === undefined ? headers : { "content-type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  );
}

/** Creates a key with the setup token and returns the create response's body. */
async function createKey(name = "claude-code") {
  const res = await call("POST", "/api/keys", TOKEN(), { name });
  expect(res.status).toBe(201);
  return (await res.json()) as { id: number; key: string; prefix: string; name: string };
}

/** The Cookie header of a browser signed in as the owner. */
async function signedIn(): Promise<Record<string, string>> {
  const res = await call("POST", "/api/session/login", {}, { username: "alice", password: "correct horse" });
  return { cookie: res.headers.get("set-cookie")!.split(";")[0]! };
}

describe("profile", () => {
  test("before a save, with no sync-server database, it is empty and says so", async () => {
    const res = await call("GET", "/api/profile", TOKEN());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      displayName: "",
      email: "",
      username: "alice",
      saved: false,
      prefilledFrom: null,
      updatedAt: null,
    });
  });

  test("before a save, it is prefilled from the owner's sync-server account, matched without case", async () => {
    const { db, sqlite } = serverFixture();
    sqlite.run("insert into users (username, email, password) values ('Alice', 'alice@example.com', 'x')");
    sqlite.run("insert into users (username, email, password) values ('bob', 'bob@example.com', 'x')");
    const profile = await Profile.get(() => db);
    expect(profile).toMatchObject({ displayName: "Alice", email: "alice@example.com", prefilledFrom: "sync-server", saved: false });
    // Offered, not stored.
    expect(getAppDb().select().from(ownerProfile).all()).toEqual([]);
  });

  test("a sync-server database that fails to read is no prefill, not an error", async () => {
    const profile = await Profile.get(() => {
      throw new Error("unreadable");
    });
    expect(profile).toMatchObject({ displayName: "", email: "", prefilledFrom: null });
  });

  test("PUT saves trimmed values and GET returns them", async () => {
    const put = await call("PUT", "/api/profile", TOKEN(), { displayName: "  Alice A.  ", email: " A@Example.com " });
    expect(put.status).toBe(200);
    expect(await put.json()).toMatchObject({ displayName: "Alice A.", email: "A@Example.com", saved: true });
    const got = (await (await call("GET", "/api/profile", TOKEN())).json()) as { displayName: string; saved: boolean };
    expect(got).toMatchObject({ displayName: "Alice A.", saved: true });
  });

  test("a profile saved by one owner is not shown to the next", async () => {
    await call("PUT", "/api/profile", TOKEN(), { displayName: "Alice A.", email: "alice@example.com" });
    fx.sync.sessions["tok-bob"] = "bob";
    fx.setClientSession("tok-bob");
    const res = await call("GET", "/api/profile", TOKEN());
    expect(await res.json()).toMatchObject({ displayName: "", email: "", username: "bob", saved: false });
    // Cleared at the hand-over, not merely hidden.
    expect(getAppDb().select().from(ownerProfile).all()).toEqual([]);
  });

  test("a refresh for the same owner keeps the saved profile", async () => {
    await call("PUT", "/api/profile", TOKEN(), { displayName: "Alice A.", email: "" });
    OwnerStore.set("alice", "a-new-client-session");
    expect(await (await call("GET", "/api/profile", TOKEN())).json()).toMatchObject({ displayName: "Alice A.", saved: true });
  });

  test("a save is not written for the next owner on a sign-in the owner changed under", async () => {
    const cookie = await signedIn();
    const real = Account.owner.bind(Account);
    let calls = 0;
    const owner = spyOn(Account, "owner").mockImplementation(async (now?: number) => {
      calls += 1;
      if (calls === 2) {
        OwnerStore.set("bob", "bob-session-hash");
        return "bob";
      }
      return real(now);
    });
    try {
      const res = await call("PUT", "/api/profile", cookie, { displayName: "Alice A.", email: "" });
      expect(res.status).toBe(401);
    } finally {
      owner.mockRestore();
    }
    expect(getAppDb().select().from(ownerProfile).all()).toEqual([]);
  });

  test("a save during setup or an owner-lookup outage is refused", async () => {
    fx.sync.down = true;
    Account.forget();
    fx.setClientSession("tok-unknown");
    expect((await call("PUT", "/api/profile", TOKEN(), { displayName: "x", email: "" })).status).toBe(503);
    fx.setClientSession(null);
    expect((await call("PUT", "/api/profile", TOKEN(), { displayName: "x", email: "" })).status).toBe(409);
    expect(getAppDb().select().from(ownerProfile).all()).toEqual([]);
  });

  test("an empty email is allowed", async () => {
    expect((await call("PUT", "/api/profile", TOKEN(), { displayName: "", email: "" })).status).toBe(200);
  });

  test("a name over 80 characters and an implausible email are refused per field", async () => {
    const res = await call("PUT", "/api/profile", TOKEN(), { displayName: "x".repeat(81), email: "not an email" });
    expect(res.status).toBe(422);
    const body = (await res.json()) as { errors: Record<string, string> };
    expect(Object.keys(body.errors).sort()).toEqual(["displayName", "email"]);
    expect(getAppDb().select().from(ownerProfile).all()).toEqual([]);
  });

  test("80 characters counted as characters: 80 emoji pass", async () => {
    expect(Profile.check({ displayName: "🙂".repeat(80), email: "" }).ok).toBe(true);
    expect(Profile.check({ displayName: "a\nb", email: "" }).ok).toBe(false);
    expect(Profile.check({ displayName: "", email: "a@b" }).ok).toBe(false);
    expect(Profile.check({ displayName: "", email: "a@b.co" }).ok).toBe(true);
  });
});

describe("API keys", () => {
  test("the key is shown once, at creation, and only its hash is stored", async () => {
    const created = await createKey();
    expect(created.key).toMatch(/^adk_[A-Za-z0-9_-]{43}$/);
    expect(created.prefix).toBe(created.key.slice(4, 12));

    const list = await (await call("GET", "/api/keys", TOKEN())).text();
    expect(list).not.toContain(created.key);
    expect(list).toContain(created.prefix);
    expect(JSON.parse(list)[0]).toEqual({
      id: created.id,
      name: "claude-code",
      prefix: created.prefix,
      createdAt: expect.any(Number),
      lastUsedAt: null,
      revoked: false,
      revokedAt: null,
    });

    const [row] = getAppDb().select().from(apiKeys).all();
    expect(row?.keyHash).toBe(keyHash(created.key));
    expect(row?.keyHash).toMatch(/^[0-9a-f]{64}$/);
    expect(Object.values(row ?? {}).some((v) => v === created.key)).toBe(false);
  });

  test("the create response is not cacheable", async () => {
    const res = await call("POST", "/api/keys", TOKEN(), { name: "x" });
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  test("a key name is required and at most 80 characters", async () => {
    expect((await call("POST", "/api/keys", TOKEN(), { name: "  " })).status).toBe(422);
    expect((await call("POST", "/api/keys", TOKEN(), { name: "k".repeat(81) })).status).toBe(422);
  });

  test("a key authenticates like a signed-in browser", async () => {
    const { key } = await createKey();
    expect((await call("GET", "/api/audit", bearer(key))).status).toBe(200);
    expect((await call("GET", "/api/profile", bearer(key))).status).toBe(200);
  });

  test("an unknown, malformed or revoked key is 401", async () => {
    const { id, key } = await createKey();
    expect((await call("GET", "/api/audit", bearer(`adk_${"A".repeat(43)}`))).status).toBe(401);
    expect((await call("GET", "/api/audit", bearer("not-a-key"))).status).toBe(401);
    expect((await call("DELETE", `/api/keys/${id}`, TOKEN())).status).toBe(200);
    expect((await call("GET", "/api/audit", bearer(key))).status).toBe(401);
    const [listed] = (await (await call("GET", "/api/keys", TOKEN())).json()) as Array<{ revoked: boolean }>;
    expect(listed?.revoked).toBe(true);
  });

  test("a wrong key is refused even beside a valid session cookie", async () => {
    const cookie = await signedIn();
    expect((await call("GET", "/api/audit", { ...cookie, ...bearer(`adk_${"B".repeat(43)}`) })).status).toBe(401);
  });

  test("a malformed Bearer header is refused even beside a valid session cookie", async () => {
    const cookie = await signedIn();
    const { key } = await createKey();
    expect((await call("GET", "/api/audit", { ...cookie, authorization: `Bearer ${key} extra` })).status).toBe(401);
    expect((await call("GET", "/api/audit", { ...cookie, authorization: "Bearer" })).status).toBe(401);
    expect((await call("GET", "/api/audit", { ...cookie, authorization: "bearer   " })).status).toBe(401);
  });

  test("another Authorization scheme (a basic-auth proxy in front) leaves the cookie in charge", async () => {
    const cookie = await signedIn();
    expect((await call("GET", "/api/audit", { ...cookie, authorization: "Basic dXNlcjpwYXNz" })).status).toBe(200);
    expect((await call("GET", "/api/audit", { authorization: "Basic dXNlcjpwYXNz" })).status).toBe(401);
  });

  test("no key is issued in setup mode", async () => {
    fx.setClientSession(null);
    const res = await call("POST", "/api/keys", TOKEN(), { name: "early" });
    expect(res.status).toBe(409);
    expect(getAppDb().select().from(apiKeys).all()).toEqual([]);
  });

  test("no ownerless key is issued when the owner cannot be resolved", async () => {
    fx.sync.down = true;
    const res = await call("POST", "/api/keys", TOKEN(), { name: "during-outage" });
    expect(res.status).toBe(503);
    expect(getAppDb().select().from(apiKeys).all()).toEqual([]);
    expect((await AuditStore.recent(1))[0]?.status).toBe("failed");
  });

  test("a key is not issued on a sign-in the owner changed under", async () => {
    const cookie = await signedIn();
    // The guard admits Alice's cookie; then, before the key is written, the
    // client is handed to Bob (which signs Alice out and revokes her keys).
    const real = Account.owner.bind(Account);
    let calls = 0;
    const owner = spyOn(Account, "owner").mockImplementation(async (now?: number) => {
      calls += 1;
      if (calls === 2) {
        OwnerStore.set("bob", "bob-session-hash");
        return "bob";
      }
      return real(now);
    });
    try {
      const res = await call("POST", "/api/keys", cookie, { name: "raced" });
      expect(res.status).toBe(401);
    } finally {
      owner.mockRestore();
    }
    expect(getAppDb().select().from(apiKeys).all()).toEqual([]);
    expect((await AuditStore.recent(1))[0]?.status).toBe("failed");
  });

  test("listing and revoking need no resolved owner: a leaked key can be revoked during an outage", async () => {
    const { id } = await createKey();
    fx.sync.down = true;
    fx.setClientSession("tok-unknown");
    Account.forget();
    expect((await call("GET", "/api/keys", TOKEN())).status).toBe(200);
    expect((await call("DELETE", `/api/keys/${id}`, TOKEN())).status).toBe(200);
    fx.setClientSession(null);
    expect((await call("GET", "/api/keys", TOKEN())).status).toBe(200);
  });

  test("revoking an unknown id is 404", async () => {
    expect((await call("DELETE", "/api/keys/999", TOKEN())).status).toBe(404);
  });

  test("last_used_at is written at most once a minute", async () => {
    const { id, key } = await createKey();
    const req = () => new Request(`${BASE}/api/audit`, { headers: bearer(key) });
    const lastUsed = () => getAppDb().select().from(apiKeys).all().find((r) => r.id === id)?.lastUsedAt;
    const t0 = 1_800_000_000_000;

    expect((await Account.authenticate(req(), "127.0.0.1", t0)).ok).toBe(true);
    expect(lastUsed()).toBe(t0);
    await Account.authenticate(req(), "127.0.0.1", t0 + 30_000);
    expect(lastUsed()).toBe(t0);
    await Account.authenticate(req(), "127.0.0.1", t0 + LAST_USED_RESOLUTION_MS);
    expect(lastUsed()).toBe(t0 + LAST_USED_RESOLUTION_MS);
  });

  test("a key cannot list, create or revoke keys", async () => {
    const { id, key } = await createKey();
    expect((await call("GET", "/api/keys", bearer(key))).status).toBe(403);
    expect((await call("POST", "/api/keys", bearer(key), { name: "more" })).status).toBe(403);
    expect((await call("DELETE", `/api/keys/${id}`, bearer(key))).status).toBe(403);
    expect(getAppDb().select().from(apiKeys).all()).toHaveLength(1);
    expect((await call("GET", "/api/audit", bearer(key))).status).toBe(200);
  });

  test("a signed-in browser manages keys", async () => {
    const cookie = await signedIn();
    const res = await call("POST", "/api/keys", cookie, { name: "from-browser" });
    expect(res.status).toBe(201);
    expect((await call("GET", "/api/keys", cookie)).status).toBe(200);
  });

  test("a change of owner revokes every key", async () => {
    const { key } = await createKey();
    expect((await call("GET", "/api/audit", bearer(key))).status).toBe(200);
    OwnerStore.set("bob", "another-session-hash");
    expect(getAppDb().select().from(apiKeys).all()[0]?.revokedAt).not.toBeNull();
    expect((await call("GET", "/api/audit", bearer(key))).status).toBe(401);
  });
});

describe("the audit log records who acted", () => {
  /** Runs an audited delete-batch with the deletes replaced, as `headers`. */
  async function audited(headers: Record<string, string>): Promise<string | null | undefined> {
    const run = spyOn(ExactDelete, "run").mockResolvedValue({
      results: [{ command: "make", ok: true, removed: 1 }],
      removedRows: 1,
    });
    try {
      const res = await call("POST", "/api/history/delete-batch", headers, { commands: ["make"] });
      expect(res.status).toBe(200);
    } finally {
      run.mockRestore();
    }
    return (await AuditStore.recent(1))[0]?.actor;
  }

  test("a browser session is the owner", async () => {
    expect(await audited(await signedIn())).toBe("owner");
  });

  test("the setup token is the token", async () => {
    expect(await audited(TOKEN())).toBe("token");
  });

  test("an API key is named", async () => {
    const { key } = await createKey("ci-bot");
    const { id: other } = await createKey("ci-bot");
    // Two keys can share a name; the id tells them apart.
    expect(await audited(bearer(key))).toMatch(/^key:\d+:ci-bot$/);
    expect(await audited(bearer(key))).not.toBe(`key:${other}:ci-bot`);
  });

  test("key management is audited with its actor", async () => {
    const { id } = await createKey("bot");
    await call("DELETE", `/api/keys/${id}`, TOKEN());
    const rows = await AuditStore.recent(2);
    expect(rows.map((r) => [r.action, r.actor])).toEqual([
      ["api-key-revoke", "token"],
      ["api-key-create", "token"],
    ]);
  });
});

describe("a verb purge on a machine without history.db", () => {
  test("answers 503 and leaves no pending audit entry", async () => {
    // Replaced rather than relied on: the handle is cached per process, and
    // another test file may already have opened one.
    const missing = spyOn(historyDb, "getHistoryDb").mockImplementation(() => {
      throw new historyDb.HistoryUnavailableError("/nowhere/history.db");
    });
    try {
      for (const body of [{ verbs: ["pwd"] }, { verbs: ["pwd"], expected: [{ verb: "pwd", bare: 1, bareCopies: "a".repeat(64) }] }]) {
        const res = await call("POST", "/api/prune/execute-verbs", TOKEN(), body);
        expect(res.status).toBe(503);
      }
    } finally {
      missing.mockRestore();
    }
    expect(await AuditStore.recent(10)).toEqual([]);
  });
});
