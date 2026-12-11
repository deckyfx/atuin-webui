import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAppDb } from "../../db/app";
import { dashboardOwner, dashboardSessions } from "../../db/app-schema";
import { OwnerStore } from "../../stores/account-store";
import { Account, LoginThrottle, SIGN_IN_REFUSED } from "../account";
import { SESSION_MAX_AGE_S } from "../auth";
import { checkCredentials, resolveSyncAddress, usernameForSession } from "../sync-server";
import { useAccountFixture, type AccountFixture } from "./account-fixture";

let fx: AccountFixture;

beforeAll(() => {
  fx = useAccountFixture();
});
afterAll(() => fx.restore());

/** Every test starts with no owner, no sessions, a reachable server and client "tok-alice". */
beforeEach(() => {
  getAppDb().delete(dashboardOwner).run();
  getAppDb().delete(dashboardSessions).run();
  Account.forget();
  LoginThrottle.reset();
  Account.failureFloorMs = 0;
  fx.sync.users = { alice: "correct horse" };
  fx.sync.sessions = { "tok-alice": "alice", "tok-bob": "bob" };
  fx.sync.down = false;
  fx.sync.calls = [];
  fx.setClientSession("tok-alice");
});

const req = (headers: Record<string, string> = {}, url = "http://127.0.0.1:3001/api/x") =>
  new Request(url, { headers });

/** The cookie header a browser would send back for a Set-Cookie value. */
const cookieFrom = (setCookie: string) => ({ cookie: setCookie.split(";")[0]! });

describe("sync address", () => {
  let dir: string;
  let saved: string | undefined;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "sync-address-"));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  // Each test starts with no ATUIN_SYNC_ADDRESS, so config.toml decides.
  beforeEach(() => {
    saved = Bun.env.ATUIN_SYNC_ADDRESS;
    delete Bun.env.ATUIN_SYNC_ADDRESS;
  });
  afterEach(() => {
    Bun.env.ATUIN_SYNC_ADDRESS = saved;
  });

  /** Writes a config.toml with this text and returns its path. */
  const config = (name: string, text: string) => {
    const path = join(dir, `${name}.toml`);
    writeFileSync(path, text);
    return path;
  };

  test("ATUIN_SYNC_ADDRESS wins over config.toml", async () => {
    Bun.env.ATUIN_SYNC_ADDRESS = saved;
    expect(await resolveSyncAddress(config("other", 'sync_address = "https://other.example"'))).toBe(
      "http://sync.test"
    );
  });

  test("config.toml's sync_address is used, without its trailing slash", async () => {
    expect(await resolveSyncAddress(config("own", 'sync_address = "https://sync.example/atuin/"'))).toBe(
      "https://sync.example/atuin"
    );
  });

  // None of these falls back to atuin's hosted default, which would receive
  // a self-hosted owner's password or the client's session.
  test("no address when config.toml is absent, invalid, or names none", async () => {
    expect(await resolveSyncAddress(join(dir, "missing.toml"))).toBeNull();
    expect(await resolveSyncAddress(config("empty", ""))).toBeNull();
    expect(await resolveSyncAddress(config("invalid", "not [valid toml"))).toBeNull();
    expect(await resolveSyncAddress(config("unset", 'search_mode = "fuzzy"'))).toBeNull();
    expect(await resolveSyncAddress(config("number", "sync_address = 123"))).toBeNull();
    expect(await resolveSyncAddress(config("blank", 'sync_address = "  "'))).toBeNull();
    expect(await resolveSyncAddress(config("slashes", 'sync_address = "///"'))).toBeNull();
  });

  test("no address unless it is an absolute http(s) URL with a host", async () => {
    // "http://" loses its slashes to become "http:", and "http:/login" is a
    // URL whose host is "login": the password would go there.
    for (const bad of ["http://", "https://", "sync.example", "ftp://sync.example", "file:///etc/x"]) {
      expect(await resolveSyncAddress(config(`bad-${bad.length}-${bad.charCodeAt(0)}`, `sync_address = "${bad}"`))).toBeNull();
    }
  });

  test("no address when config.toml cannot be read", async () => {
    // A directory where the file should be: unreadable for any user.
    const notAFile = join(dir, "dir.toml");
    mkdirSync(notAFile);
    expect(await resolveSyncAddress(notAFile)).toBeNull();

    // A config directory the dashboard may not enter. Root enters anyway,
    // so this half only says something for an ordinary user.
    const locked = join(dir, "locked");
    mkdirSync(locked);
    writeFileSync(join(locked, "config.toml"), 'sync_address = "https://sync.example"');
    chmodSync(locked, 0o000);
    try {
      if (process.getuid?.() !== 0) {
        expect(await resolveSyncAddress(join(locked, "config.toml"))).toBeNull();
      }
    } finally {
      chmodSync(locked, 0o700);
    }
  });

  test("with no address, nothing is sent to any server", async () => {
    // The fixture points ATUIN_CLIENT_CONFIG_DIR at a directory with no
    // config.toml; the fake fetch throws for any other origin.
    expect(await checkCredentials("alice", "correct horse")).toBe("unavailable");
    expect(await usernameForSession("tok-alice")).toBeNull();
    expect(fx.sync.calls).toEqual([]);
  });
});

describe("owner resolution", () => {
  test("a recorded owner whose client session still matches is used without asking the server", async () => {
    expect(await Account.owner()).toBe("alice");
    fx.sync.calls = [];
    expect(await Account.owner()).toBe("alice");
    expect(fx.sync.calls).toEqual([]);
  });

  test("an install logged in before owners existed resolves it via /api/v0/me and records it", async () => {
    expect(OwnerStore.get()).toBeUndefined();
    expect(await Account.owner()).toBe("alice");
    expect(fx.sync.calls).toEqual(["/api/v0/me"]);
    expect(OwnerStore.get()?.username).toBe("alice");
  });

  test("an owner the server cannot confirm means setup mode, and the miss is remembered", async () => {
    fx.sync.down = true;
    expect(await Account.owner()).toBeNull();
    expect(await Account.mode()).toBe("setup");
    // A down server is not asked again on every request.
    expect(fx.sync.calls).toEqual(["/api/v0/me"]);
  });

  test("a client that is not logged in has no owner, whatever was recorded", async () => {
    await Account.owner();
    fx.setClientSession(null);
    expect(await Account.owner()).toBeNull();
    expect(await Account.mode()).toBe("setup");
  });

  test("a client logged in again as someone else changes the owner and signs everyone out", async () => {
    const cookie = Account.startSession(req(), await Account.owner());
    expect((await Account.authenticate(req(cookieFrom(cookie)), null)).ok).toBe(true);

    fx.setClientSession("tok-bob");
    expect(await Account.owner()).toBe("bob");
    expect(getAppDb().select().from(dashboardSessions).all()).toEqual([]);
    expect((await Account.authenticate(req(cookieFrom(cookie)), null)).ok).toBe(false);
  });
});

describe("password sign-in", () => {
  const signIn = (username: string, password: string, peer = "127.0.0.1") =>
    Account.signIn(req(), peer, { username, password });

  test("the owner with the right password is signed in", async () => {
    const result = await signIn("alice", "correct horse");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.cookie).toContain("HttpOnly");
    expect((await Account.authenticate(req(cookieFrom(result.cookie)), null)).ok).toBe(true);
  });

  test("the owner's name in another case is the same account", async () => {
    // atuin's lookup is exact, so the server decides whether this works;
    // here it knows the name in this case.
    fx.sync.users = { Alice: "correct horse" };
    expect((await signIn("Alice", "correct horse")).ok).toBe(true);
  });

  test("another account, even with its correct password, is refused like a wrong password", async () => {
    fx.sync.users = { alice: "correct horse", mallory: "mallory's own" };
    const other = await signIn("mallory", "mallory's own");
    const wrong = await signIn("alice", "wrong");
    expect(other).toEqual({ ok: false, reason: "refused" });
    expect(wrong).toEqual({ ok: false, reason: "refused" });
    // Not even sent to the server: only the owner's password is ever checked.
    expect(fx.sync.calls.filter((p) => p === "/login")).toHaveLength(1);
  });

  test("a sync server that cannot be reached is a refusal, not a sign-in", async () => {
    await Account.owner();
    fx.sync.down = true;
    expect(await signIn("alice", "correct horse")).toEqual({ ok: false, reason: "refused" });
  });

  test("refusals are held to the same minimum time", async () => {
    Account.failureFloorMs = 60;
    for (const [user, pass] of [["mallory", "x"], ["alice", "wrong"]] as const) {
      const started = performance.now();
      await signIn(user, pass, "10.9.9.9");
      expect(performance.now() - started).toBeGreaterThanOrEqual(55);
    }
  });

  test("five failures lock the address out for fifteen minutes, even with the right password", async () => {
    for (let i = 0; i < LoginThrottle.MAX_FAILURES; i++) {
      expect((await signIn("alice", "wrong", "192.0.2.1")).ok).toBe(false);
    }
    const locked = await signIn("alice", "correct horse", "192.0.2.1");
    expect(locked.ok).toBe(false);
    if (!locked.ok && locked.reason === "throttled") {
      expect(locked.retryAfterS).toBeGreaterThan(14 * 60);
    } else {
      throw new Error(`expected a lockout, got ${JSON.stringify(locked)}`);
    }
    // Another address is unaffected.
    expect((await signIn("alice", "correct horse", "192.0.2.2")).ok).toBe(true);
    // And the lockout ends.
    expect(LoginThrottle.retryAfterS("192.0.2.1", Date.now() + LoginThrottle.LOCKOUT_MS + 1)).toBe(0);
  });

  test("a burst of parallel guesses is held to the same five attempts", async () => {
    // Counted before any await: counted on failure, every request in the
    // burst passed the lockout check before the first one failed.
    const results = await Promise.all(
      Array.from({ length: 10 }, () => signIn("alice", "wrong", "192.0.2.9"))
    );
    const reachedServer = results.filter((r) => !r.ok && r.reason === "refused").length;
    const throttled = results.filter((r) => !r.ok && r.reason === "throttled").length;
    expect(reachedServer).toBeLessThanOrEqual(LoginThrottle.MAX_FAILURES);
    expect(throttled).toBe(10 - reachedServer);
  });

  test("without an owner there is nothing to sign in as", async () => {
    fx.setClientSession(null);
    expect(await signIn("alice", "correct horse")).toEqual({ ok: false, reason: "setup" });
  });

  test("a password is refused over plain HTTP off-host, as the token is", async () => {
    Bun.env.HOST = "0.0.0.0";
    try {
      const result = await Account.signIn(new Request("http://dash.example/api/session/login"), "203.0.113.7", {
        username: "alice",
        password: "correct horse",
      });
      expect(result).toEqual({ ok: false, reason: "transport" });
      expect(fx.sync.calls).not.toContain("/login");
    } finally {
      Bun.env.HOST = "127.0.0.1";
    }
  });

  test("the refusal message never says which half was wrong", () => {
    expect(SIGN_IN_REFUSED.toLowerCase()).toContain("username or password");
  });
});

describe("sessions", () => {
  test("only a hash of the id is stored", async () => {
    const cookie = Account.startSession(req(), "alice");
    const id = cookie.split(";")[0]!.split("=")[1]!;
    const rows = getAppDb().select().from(dashboardSessions).all();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.idHash).not.toContain(id);
    expect(rows[0]!.expiresAt - rows[0]!.createdAt).toBe(SESSION_MAX_AGE_S * 1000);
  });

  test("renewed at most once a day, pushing the expiry out by 400 days", async () => {
    await Account.owner();
    const t0 = Date.now();
    const cookie = Account.startSession(req(), "alice", t0);
    const fresh = await Account.authenticate(req(cookieFrom(cookie)), null, t0 + 3_600_000);
    expect(fresh).toMatchObject({ ok: true, via: "session", renewal: null });

    const later = t0 + 2 * 86_400_000;
    const renewed = await Account.authenticate(req(cookieFrom(cookie)), null, later);
    expect(renewed.ok && renewed.via === "session" && renewed.renewal).toContain(`Max-Age=${SESSION_MAX_AGE_S}`);
    const row = getAppDb().select().from(dashboardSessions).get();
    expect(row?.expiresAt).toBe(later + SESSION_MAX_AGE_S * 1000);
  });

  test("an expired session is refused", async () => {
    await Account.owner();
    const t0 = Date.now();
    const cookie = Account.startSession(req(), "alice", t0);
    const after = t0 + SESSION_MAX_AGE_S * 1000 + 1;
    expect((await Account.authenticate(req(cookieFrom(cookie)), null, after)).ok).toBe(false);
  });

  test("signing out deletes the session and clears the cookie", async () => {
    const cookie = Account.startSession(req(), await Account.owner());
    const result = Account.endSession(req(cookieFrom(cookie)), null);
    expect(result.ok && result.cookie).toContain("Max-Age=0");
    expect((await Account.authenticate(req(cookieFrom(cookie)), null)).ok).toBe(false);
  });

  test("signing out without a session cookie changes nothing", () => {
    // Not even a clearing cookie: another site could otherwise sign a
    // browser out by posting here.
    expect(Account.endSession(req(), null)).toEqual({ ok: true, cookie: null });
  });

  test("signing out over plain HTTP off-host is refused, as every credential is", async () => {
    const cookie = Account.startSession(req(), await Account.owner());
    Bun.env.HOST = "0.0.0.0";
    try {
      const offHost = new Request("http://dash.example/api/session/logout", { headers: cookieFrom(cookie) });
      expect(Account.endSession(offHost, "203.0.113.7")).toEqual({ ok: false, reason: "transport" });
    } finally {
      Bun.env.HOST = "127.0.0.1";
    }
    expect(getAppDb().select().from(dashboardSessions).all()).toHaveLength(1);
  });

  test("a setup-mode session lapses once an owner exists", async () => {
    fx.setClientSession(null);
    const cookie = Account.startSession(req(), await Account.owner());
    expect((await Account.authenticate(req(cookieFrom(cookie)), null)).ok).toBe(true);
    fx.setClientSession("tok-alice");
    expect((await Account.authenticate(req(cookieFrom(cookie)), null)).ok).toBe(false);
  });

  test("a sync server outage refuses sessions without deleting them", async () => {
    const cookie = Account.startSession(req(), await Account.owner());
    // The client re-logged in (new token, same account) while the server is down.
    fx.sync.sessions["tok-alice-2"] = "alice";
    fx.setClientSession("tok-alice-2");
    fx.sync.down = true;
    expect((await Account.authenticate(req(cookieFrom(cookie)), null)).ok).toBe(false);
    fx.sync.down = false;
    Account.forget();
    expect((await Account.authenticate(req(cookieFrom(cookie)), null)).ok).toBe(true);
  });

  test("completing setup records the owner and signs every other browser out", async () => {
    const before = Account.startSession(req(), await Account.owner());
    fx.setClientSession("tok-bob");
    const cookie = await Account.completeSetup(req(), "bob");
    expect(OwnerStore.get()?.username).toBe("bob");
    expect((await Account.authenticate(req(cookieFrom(before)), null)).ok).toBe(false);
    expect((await Account.authenticate(req(cookieFrom(cookie!)), null)).ok).toBe(true);
    // Confirmed once during setup, then trusted from the record.
    expect(fx.sync.calls.filter((p) => p === "/api/v0/me")).toHaveLength(2);
  });

  test("completing setup records the account as the server names it", async () => {
    await Account.completeSetup(req(), "ALICE");
    expect(OwnerStore.get()?.username).toBe("alice");
  });

  test("completing setup records nothing when the client holds someone else's session", async () => {
    // An `atuin login` as alice outside the dashboard won the race; the
    // setup form's login for bob then succeeded without changing anything.
    const cookie = await Account.completeSetup(req(), "bob");
    expect(OwnerStore.get()).toBeUndefined();
    // This browser is in setup mode until the owner resolves...
    const row = getAppDb().select().from(dashboardSessions).get();
    expect(row?.owner).toBeNull();
    // ...and then lapses: the owner is alice, from the server, not bob.
    expect(await Account.owner()).toBe("alice");
    expect((await Account.authenticate(req(cookieFrom(cookie!)), null)).ok).toBe(false);
  });

  test("completing setup records nothing when the server cannot confirm the account", async () => {
    fx.sync.down = true;
    await Account.completeSetup(req(), "alice");
    expect(OwnerStore.get()).toBeUndefined();
    expect(getAppDb().select().from(dashboardSessions).get()?.owner).toBeNull();
  });

  test("completing setup records nothing when the client's session changes during the lookup", async () => {
    fx.sync.onRequest = () => fx.setClientSession("tok-bob");
    try {
      await Account.completeSetup(req(), "alice");
    } finally {
      fx.sync.onRequest = undefined;
    }
    expect(OwnerStore.get()).toBeUndefined();
    expect(getAppDb().select().from(dashboardSessions).get()?.owner).toBeNull();
  });

  test("completing setup grants no setup session once an owner was recorded during the lookup", async () => {
    // Another request recorded bob as owner while this lookup waited: a
    // setup-mode session issued now would outlive that hand-over.
    fx.sync.onRequest = () => {
      fx.setClientSession("tok-bob");
      OwnerStore.set("bob", "hash-of-bob-session", Date.now());
    };
    try {
      expect(await Account.completeSetup(req(), "alice")).toBeNull();
    } finally {
      fx.sync.onRequest = undefined;
    }
    expect(getAppDb().select().from(dashboardSessions).get()).toBeUndefined();
  });

  test("completing setup changes nothing once another request recorded the same owner meanwhile", async () => {
    // An /auth?token= visit resolved alice and signed its browser in while
    // this lookup waited: that browser keeps its session, and this setup
    // grants none of its own.
    let other: string | undefined;
    fx.sync.onRequest = () => {
      fx.sync.onRequest = undefined;
      OwnerStore.set("alice", "hash-of-alice-session", Date.now());
      other = Account.startSession(req(), "alice");
    };
    try {
      expect(await Account.completeSetup(req(), "alice")).toBeNull();
    } finally {
      fx.sync.onRequest = undefined;
    }
    expect(other).toBeDefined();
    expect(getAppDb().select().from(dashboardSessions).all()).toHaveLength(1);
  });

  test("recording the first owner revokes the sessions the token issued before it", async () => {
    // Issued in setup mode (no owner yet), as /auth?token= does.
    fx.setClientSession(null);
    const cookie = Account.startSession(req(), await Account.owner());
    fx.setClientSession("tok-alice");
    expect(await Account.owner()).toBe("alice");
    expect(getAppDb().select().from(dashboardSessions).all()).toEqual([]);
    // Gone, not just refused: a meta.db that later reads as absent (setup
    // mode again) does not bring it back.
    fx.setClientSession(null);
    expect((await Account.authenticate(req(cookieFrom(cookie)), null)).ok).toBe(false);
  });

  test("recording the same owner again keeps its sessions", async () => {
    const cookie = Account.startSession(req(), await Account.owner());
    fx.sync.sessions["tok-alice-2"] = "alice";
    fx.setClientSession("tok-alice-2");
    expect(await Account.owner()).toBe("alice");
    expect((await Account.authenticate(req(cookieFrom(cookie)), null)).ok).toBe(true);
  });

  test("the header token still works, and leaves no cookie behind", async () => {
    const { apiToken } = await import("../auth");
    expect(await Account.authenticate(req({ "x-dashboard-token": apiToken() }), null)).toEqual({
      ok: true,
      via: "token",
    });
  });

  test("no cookie and no token is refused", async () => {
    expect((await Account.authenticate(req(), null)).ok).toBe(false);
    expect((await Account.authenticate(req({ cookie: "atuin_dashboard_session=nonsense" }), null)).ok).toBe(false);
  });
});
