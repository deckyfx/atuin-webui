import { spyOn } from "bun:test";
import { Database } from "bun:sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeAppDb, getAppDb } from "../../db/app";
import { Account, LoginThrottle } from "../account";

/** Environment the fixture points at scratch state, restored afterwards. */
const VARS = [
  "DASHBOARD_CONFIG_DIR",
  "DASHBOARD_DB_PATH",
  "ATUIN_CLIENT_DATA_DIR",
  "ATUIN_CLIENT_CONFIG_DIR",
  "ATUIN_SYNC_ADDRESS",
  "HOST",
  "ALLOW_LOCAL_HTTP",
  "TRUST_PROXY_HEADERS",
  "ATUIN_SERVER_DB_PATH",
  "ATUIN_DB_PATH",
  "ATUIN_DB_URI",
  "ATUIN_SERVER_CONFIG_DIR",
] as const;

/** The fake sync server's address. */
export const SYNC = "http://sync.test";

/** What the fake sync server knows. */
export interface FakeSync {
  /** username → password. Lookups are exact, as atuin's are. */
  users: Record<string, string>;
  /** client session token → username, for /api/v0/me. */
  sessions: Record<string, string>;
  /** Answer every request with a 503. */
  down: boolean;
  /** Paths requested, in order. */
  calls: string[];
  /** Runs as each request arrives, before it is answered: for races. */
  onRequest?: (path: string) => void;
  /**
   * Origins whose requests go to the real fetch rather than failing: a fake
   * provider a test runs on loopback, such as FakeOidcProvider.
   */
  passthrough: Set<string>;
}

/** Scratch state for one test file: an app database, a client, a sync server. */
export interface AccountFixture {
  sync: FakeSync;
  /** Logs the scratch client in with this sync session token, or out with null. */
  setClientSession(token: string | null): void;
  /** Undoes everything: call from afterAll. */
  restore(): void;
}

/**
 * Points the dashboard at a migrated scratch app database, a scratch client
 * meta.db and a fake sync server (fetch is mocked), on a loopback bind.
 *
 * Call from beforeAll. Module state is shared across test files in one bun
 * process, so the app database handle and the account caches are reset here
 * rather than assumed fresh.
 */
export function useAccountFixture(): AccountFixture {
  const saved = Object.fromEntries(VARS.map((v) => [v, Bun.env[v]]));
  const root = mkdtempSync(join(tmpdir(), "account-test-"));
  const dataDir = join(root, "client", "data", "atuin");
  mkdirSync(dataDir, { recursive: true });

  Bun.env.DASHBOARD_CONFIG_DIR = join(root, "dashboard");
  Bun.env.DASHBOARD_DB_PATH = join(root, "dashboard", "dashboard.db");
  Bun.env.ATUIN_CLIENT_DATA_DIR = dataDir;
  Bun.env.ATUIN_CLIENT_CONFIG_DIR = join(root, "client", "config", "atuin");
  Bun.env.ATUIN_SYNC_ADDRESS = SYNC;
  Bun.env.HOST = "127.0.0.1";
  delete Bun.env.ALLOW_LOCAL_HTTP;
  delete Bun.env.TRUST_PROXY_HEADERS;
  // A sync-server database that does not exist, whatever the machine running
  // the tests has configured: a real one would prefill profiles, and the
  // locator otherwise falls back to the server's config directory.
  Bun.env.ATUIN_SERVER_DB_PATH = join(root, "no-server", "server.db");
  delete Bun.env.ATUIN_DB_PATH;
  delete Bun.env.ATUIN_DB_URI;
  Bun.env.ATUIN_SERVER_CONFIG_DIR = join(root, "no-server");

  closeAppDb();
  migrate(getAppDb(), { migrationsFolder: join(import.meta.dir, "../../../drizzle") });
  Account.forget();
  LoginThrottle.reset();

  const sync: FakeSync = { users: {}, sessions: {}, down: false, calls: [], passthrough: new Set() };
  const realFetch = globalThis.fetch;
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
    input: string | URL | Request,
    init?: RequestInit
  ) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (sync.passthrough.has(url.origin)) return realFetch(input, init);
    // Recorded before the origin check, so a request to any other server
    // (atuin's hosted one included) shows up in `calls` even though it fails.
    sync.calls.push(url.origin === SYNC ? url.pathname : url.href);
    if (url.origin !== SYNC) throw new Error(`unexpected fetch to ${url.origin}`);
    sync.onRequest?.(url.pathname);
    if (sync.down) return new Response("unavailable", { status: 503 });

    if (url.pathname === "/login" && init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as { username: string; password: string };
      const password = sync.users[body.username];
      if (password === undefined) return Response.json({ reason: "user not found" }, { status: 404 });
      if (password !== body.password) {
        return Response.json({ reason: "password is not correct" }, { status: 401 });
      }
      return Response.json({ session: `session-of-${body.username}`, auth: "cli" });
    }
    if (url.pathname === "/api/v0/me") {
      const header = new Headers(init?.headers).get("authorization") ?? "";
      const username = sync.sessions[header.replace(/^Token /, "")];
      return username
        ? Response.json({ username })
        : Response.json({ reason: "invalid session" }, { status: 401 });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch);

  const metaPath = join(dataDir, "meta.db");
  return {
    sync,
    setClientSession(token) {
      const meta = new Database(metaPath, { create: true });
      meta.run("create table if not exists meta (key text primary key, value text not null)");
      meta.run("delete from meta where key = 'session'");
      if (token !== null) meta.run("insert into meta (key, value) values ('session', ?)", [token]);
      meta.close();
    },
    restore() {
      fetchSpy.mockRestore();
      closeAppDb();
      Account.forget();
      LoginThrottle.reset();
      for (const v of VARS) {
        if (saved[v] === undefined) delete Bun.env[v];
        else Bun.env[v] = saved[v];
      }
      rmSync(root, { recursive: true, force: true });
    },
  };
}
