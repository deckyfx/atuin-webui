import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { AtuinCli, atuinPathPins, atuinSettingOverrides } from "../atuin-cli";
import { envConfig } from "../../env-config";

describe("atuinSettingOverrides", () => {
  // Both variables are saved and restored: a set ATUIN_PROFILE leaking out of
  // a failed assertion would reconfigure every later test in the process.
  const original = {
    ATUIN_SYNC_ADDRESS: Bun.env.ATUIN_SYNC_ADDRESS,
    ATUIN_PROFILE: Bun.env.ATUIN_PROFILE,
  };
  beforeEach(() => {
    delete Bun.env.ATUIN_SYNC_ADDRESS;
  });
  afterEach(() => {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete Bun.env[key];
      else Bun.env[key] = value;
    }
  });

  test("forwards the sync address atuin reads as an override", () => {
    Bun.env.ATUIN_SYNC_ADDRESS = "http://atuin:8888";
    expect(atuinSettingOverrides()).toEqual({ ATUIN_SYNC_ADDRESS: "http://atuin:8888" });
  });

  test("forwards nothing when unset, so config.toml governs", () => {
    expect(atuinSettingOverrides()).toEqual({});
  });

  test("never forwards the dashboard's own ATUIN_* configuration", () => {
    Bun.env.ATUIN_SYNC_ADDRESS = "http://atuin:8888";
    Bun.env.ATUIN_PROFILE = "live";
    const keys = Object.keys(atuinSettingOverrides());
    expect(keys).toEqual(["ATUIN_SYNC_ADDRESS"]);
  });
});

describe("atuinPathPins", () => {
  test("hands the CLI the history.db the dashboard previews against", () => {
    // The preview and the guard read HISTORY_DB_PATH; the CLI must search and
    // delete in that same file, whatever config.toml's db_path says.
    expect(atuinPathPins()).toEqual({ ATUIN_DB_PATH: envConfig.HISTORY_DB_PATH });
  });
});

/**
 * Which invocations get the pin. Only the ones whose effect the dashboard
 * checks against its own history.db: the searches behind every guarded delete,
 * the deletes themselves and dedup, whose fingerprint is read from that file.
 * `atuin sync` applies what it downloads to the database the user configured,
 * and redirecting it would report success while that database stayed stale.
 */
describe("the history.db pin reaches guarded deletes only", () => {
  /** Environment of each spawned atuin, keyed by its subcommand. */
  let seen: Map<string, Record<string, string>>;
  let spawn: ReturnType<typeof spyOn<typeof Bun, "spawn">> | undefined;

  beforeEach(() => {
    seen = new Map();
    spawn = spyOn(Bun, "spawn").mockImplementation(((
      cmd: string[],
      opts: { env?: Record<string, string> }
    ) => {
      const sub = cmd.slice(1, 3).join(" ");
      if (opts.env) seen.set(sub, opts.env);
      return {
        stdout: new Response(sub === "uuid" ? "0123abcd" : "").body,
        stderr: new Response("").body,
        exited: Promise.resolve(0),
        kill() {},
      };
    }) as unknown as typeof Bun.spawn);
  });
  afterEach(() => {
    spawn?.mockRestore();
    // The fake uuid above was cached as the session id; later tests in this
    // process run the real binary and should mint their own.
    AtuinCli.forgetInstalled();
  });

  const rule = { query: "make", searchMode: "prefix" as const, filterMode: "global" as const };
  const pinned = { ATUIN_DB_PATH: envConfig.HISTORY_DB_PATH };

  test("previews and deletes search the dashboard's history.db", async () => {
    await AtuinCli.previewDelete(rule);
    expect(seen.get("search --search-mode")).toMatchObject(pinned);
    seen.clear();
    await AtuinCli.deleteMatching(rule);
    expect(seen.get("search --search-mode")).toMatchObject(pinned);
  });

  test("dedup runs against the history.db its fingerprint came from", async () => {
    await AtuinCli.dedup();
    expect(seen.get("history dedup")).toMatchObject(pinned);
  });

  test("sync, status and login use the database config.toml names", async () => {
    await AtuinCli.sync();
    await AtuinCli.status();
    await AtuinCli.login({ username: "u", password: "p", key: "k" });
    for (const sub of ["sync", "status", "login -u"]) {
      expect(seen.get(sub)).toBeDefined();
      expect(seen.get(sub)?.ATUIN_DB_PATH).toBeUndefined();
    }
  });
});
