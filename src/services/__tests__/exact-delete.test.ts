import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { sql } from "drizzle-orm";
import { AtuinCli } from "../atuin-cli";
import type { CommandResult, SearchRule } from "../atuin-cli";
import { atuinPrefixPattern, ExactDelete } from "../exact-delete";
import { historyFixture } from "../../stores/__tests__/history-fixture";
import type { HistoryDb } from "../../stores/history-query";

const T0 = Date.UTC(2026, 0, 1);
/** Live rows for `commands`, plus soft-deleted rows for `deleted`. */
const rows = (commands: string[], deleted: string[] = []) =>
  historyFixture(
    [
      ...commands.map((command, i) => ({ id: `r${i}`, at: T0 + i, command })),
      ...deleted.map((command, i) => ({ id: `d${i}`, at: T0 + i, command, deleted: true })),
    ],
    true
  );

describe("atuinPrefixPattern", () => {
  test("mirrors atuin: `*` becomes `%`, a trailing `%` is appended, nothing is escaped", () => {
    expect(atuinPrefixPattern("ls *.txt")).toBe("ls %.txt%");
    expect(atuinPrefixPattern("a_b")).toBe("a_b%");
  });
});

/**
 * ExactDelete.scope must be at least as broad as the CLI's own prefix delete
 * (`command LIKE '<query>%'`, case-insensitive, `_`/`%`/`*` as wildcards).
 * Each case here is a row that delete reaches but the previous guard
 * (`= command` plus `LIKE command || '_%'`) did not count.
 */
describe("ExactDelete.scope fails closed on everything the CLI would also delete", () => {
  test("a same-length case variant", async () => {
    expect(await ExactDelete.scope("git", rows(["git", "GIT"]))).toEqual({
      matched: 1,
      overmatches: 1,
    });
  });

  test("a longer case variant", async () => {
    expect((await ExactDelete.scope("git", rows(["git", "GIT status"]))).overmatches).toBe(1);
  });

  test("`_` in the command matching another character", async () => {
    expect((await ExactDelete.scope("a_b", rows(["a_b", "axb"]))).overmatches).toBe(1);
  });

  test("`*` in the command, which atuin turns into `%`", async () => {
    expect((await ExactDelete.scope("ls *.txt", rows(["ls *.txt", "ls foo.txt"]))).overmatches).toBe(1);
  });

  test("`%` in the command", async () => {
    expect((await ExactDelete.scope("printf %s", rows(["printf %s", "printf hello s"]))).overmatches).toBe(1);
  });

  test("an exact-only command is deletable, every copy counted", async () => {
    expect(await ExactDelete.scope("make", rows(["make", "make", "cmake"]))).toEqual({
      matched: 2,
      overmatches: 0,
    });
  });
});

/**
 * The CLI's delete runs in global filter mode, which adds `deleted_at is
 * null`: a soft-deleted row is out of its reach, so it must count neither as
 * a copy nor as an overmatch.
 */
describe("ExactDelete.scope ignores soft-deleted rows", () => {
  test("deleted copies and deleted longer commands are not counted", async () => {
    expect(await ExactDelete.scope("make", rows(["make", "make"], ["make", "make install"]))).toEqual({
      matched: 2,
      overmatches: 0,
    });
  });

  test("a deleted overmatch alone does not block the delete", async () => {
    expect(await ExactDelete.scope("make", rows(["make"], ["make install"]))).toEqual({
      matched: 1,
      overmatches: 0,
    });
  });
});

const ok: CommandResult = { ok: true, stdout: "", stderr: "", exitCode: 0 };

/**
 * What `atuin search` would match for `rule` in `db`, as atuin decides it.
 *
 * atuin drops a `--filter-mode` that config.toml's `[search] filters` does not
 * list and uses the first listed mode instead (v18.23.0 settings.rs,
 * `default_filter_mode`), so with `filters = ["host"]` a global request only
 * reaches this host's rows. `filters` and `host` model that configuration.
 */
async function atuinMatches(
  db: HistoryDb,
  rule: SearchRule,
  filters: readonly string[],
  host: string
): Promise<string[]> {
  const hostOnly = !filters.includes(rule.filterMode ?? "global");
  const found = await db.all<{ id: string; command: string }>(
    sql`select id, command from history where deleted_at is null
        and command like ${atuinPrefixPattern(rule.query)}
        ${hostOnly ? sql`and hostname = ${host}` : sql``}`
  );
  return found.map((r) => r.id);
}

/** Replaces the CLI preview with {@link atuinMatches} under `filters`. */
function mockAtuinPreview(db: HistoryDb, filters: readonly string[], host = "box:u") {
  return spyOn(AtuinCli, "previewDeleteIds").mockImplementation(async (rule) =>
    atuinMatches(db, rule, filters, host)
  );
}

describe("ExactDelete.run", () => {
  // Never the real binary: every test replaces deleteMatching, and the CLI
  // preview defaults to atuin's stock config, where global is allowed.
  let spy: ReturnType<typeof spyOn<typeof AtuinCli, "deleteMatching">> | undefined;
  let preview: ReturnType<typeof spyOn<typeof AtuinCli, "previewDeleteIds">> | undefined;
  beforeEach(() => {
    preview = spyOn(AtuinCli, "previewDeleteIds").mockImplementation(async () => {
      throw new Error("test did not set up the CLI preview");
    });
  });
  afterEach(() => {
    spy?.mockRestore();
    preview?.mockRestore();
  });
  /** Sets the CLI preview to atuin's default config over `db`. */
  const globalAtuin = (db: HistoryDb) => {
    preview?.mockRestore();
    preview = mockAtuinPreview(db, ["global", "host", "session", "directory"]);
  };

  test("a delete that throws mid-batch keeps the completed ones in the results", async () => {
    const db = rows(["one", "one", "two", "three"]);
    globalAtuin(db);
    let call = 0;
    spy = spyOn(AtuinCli, "deleteMatching").mockImplementation(async () => {
      call += 1;
      if (call === 2) throw new Error("spawn failed");
      return ok;
    });

    const { results, removedRows } = await ExactDelete.run(["one", "two", "three"], { db });
    expect(results.map((r) => [r.command, r.ok, r.removed])).toEqual([
      ["one", true, 2],
      ["two", false, 0],
      ["three", true, 1],
    ]);
    expect(results[1]?.message).toContain("Outcome unknown");
    expect(results[1]?.outcomeUnknown).toBe(true);
    expect(removedRows).toBe(3);
  });

  test("a failed CLI run is an unknown outcome, not a clean zero", async () => {
    // A timeout or kill can land after a deletion pass has finished.
    const db = rows(["one", "one"]);
    globalAtuin(db);
    spy = spyOn(AtuinCli, "deleteMatching").mockImplementation(async () => {
      await db.run(sql`update history set deleted_at = 1 where id = 'r0'`);
      return { ok: false, stdout: "", stderr: "atuin did not finish within 120s", exitCode: -1 };
    });

    const { results, removedRows } = await ExactDelete.run(["one"], { db });
    expect(results[0]).toMatchObject({ command: "one", ok: false, removed: 0, outcomeUnknown: true });
    expect(results[0]?.message).toContain("Outcome unknown");
    // What is known afterwards is reported, alongside atuin's own error.
    expect(results[0]?.message).toContain("1 matching entry is present now; 2 were counted before the delete");
    expect(results[0]?.message).toContain("did not finish within 120s");
    expect(removedRows).toBe(0);
  });

  test("refuses an overmatching command without calling the CLI", async () => {
    spy = spyOn(AtuinCli, "deleteMatching").mockImplementation(async () => ok);
    const { results } = await ExactDelete.run(["git"], { db: rows(["git", "GIT"]) });
    expect(results[0]?.ok).toBe(false);
    // Unconfirmed: a standing refusal, not drift.
    expect(results[0]?.scopeChanged).toBeUndefined();
    expect(spy).not.toHaveBeenCalled();
  });

  test("an overmatch on a confirmed command is reported as drift", async () => {
    spy = spyOn(AtuinCli, "deleteMatching").mockImplementation(async () => ok);
    const { results } = await ExactDelete.run(["git"], {
      db: rows(["git", "GIT"]),
      expected: new Map([["git", 1]]),
    });
    expect(results[0]).toMatchObject({ ok: false, scopeChanged: true });
    expect(spy).not.toHaveBeenCalled();
  });

  test("skips a command whose scope moved since it was confirmed", async () => {
    spy = spyOn(AtuinCli, "deleteMatching").mockImplementation(async () => ok);
    const db = rows(["token-cmd", "token-cmd", "other"]);
    globalAtuin(db);
    const { results } = await ExactDelete.run(["token-cmd", "other"], {
      db,
      // Confirmed when there was one copy; another has arrived since.
      expected: new Map([
        ["token-cmd", 1],
        ["other", 1],
      ]),
    });
    expect(results.map((r) => [r.command, r.ok])).toEqual([
      ["token-cmd", false],
      ["other", true],
    ]);
    expect(results[0]?.message).toContain("2 entries now, 1 when confirmed");
    // Flagged, so the secrets route can answer with a fresh preview (409).
    expect(results[0]?.scopeChanged).toBe(true);
    expect(results[1]?.scopeChanged).toBeUndefined();
    expect(spy).toHaveBeenCalledTimes(1);
  });

  test("atuin finding nothing counts as zero removed, not the earlier scope", async () => {
    // The row was there at the scope check and gone by the CLI's own search:
    // a sync deleted it in between.
    const db = rows(["vanished"]);
    globalAtuin(db);
    spy = spyOn(AtuinCli, "deleteMatching").mockImplementation(async () => {
      await db.run(sql`update history set deleted_at = 1 where command = 'vanished'`);
      return { ok: true, stdout: "", stderr: "", exitCode: 1, nothingMatched: true };
    });
    const { results, removedRows } = await ExactDelete.run(["vanished"], { db });
    expect(results[0]).toMatchObject({ command: "vanished", ok: true, removed: 0 });
    expect(removedRows).toBe(0);
  });

  test("atuin finding nothing while the rows are still live is a failure, not already gone", async () => {
    const db = rows(["stubborn"]);
    globalAtuin(db);
    spy = spyOn(AtuinCli, "deleteMatching").mockImplementation(async () => ({
      ok: true,
      stdout: "",
      stderr: "",
      exitCode: 1,
      nothingMatched: true,
    }));
    const { results, removedRows } = await ExactDelete.run(["stubborn"], { db });
    expect(results[0]).toMatchObject({ command: "stubborn", ok: false, removed: 0 });
    expect(results[0]?.message).toContain("1 entry is still in history.db");
    expect(removedRows).toBe(0);
  });

  test("a command already gone is not handed to the CLI", async () => {
    spy = spyOn(AtuinCli, "deleteMatching").mockImplementation(async () => ok);
    const { results } = await ExactDelete.run(["gone"], { db: rows(["other"]) });
    expect(results[0]).toEqual({ command: "gone", ok: true, removed: 0 });
    expect(spy).not.toHaveBeenCalled();
  });

  /**
   * atuin's `[search] filters` can leave out `global`, and atuin then quietly
   * searches and deletes with the first listed mode instead. The SQL scope
   * counts every host's copies regardless, so without a check against the CLI
   * the delete would leave another machine's copies live and report them gone.
   */
  describe("refuses when atuin would not delete what history.db counted", () => {
    /** One copy typed here, one synced in from another machine. */
    const twoHosts = () =>
      historyFixture(
        [
          { id: "here", at: T0, command: "secret-cmd", hostname: "box:u" },
          { id: "there", at: T0 + 1, command: "secret-cmd", hostname: "laptop:u" },
        ],
        true
      );

    /** deleteMatching as atuin runs it: soft-deletes what its search reaches. */
    const atuinDelete = (db: HistoryDb, filters: readonly string[]) =>
      spyOn(AtuinCli, "deleteMatching").mockImplementation(async (rule) => {
        for (const id of await atuinMatches(db, rule, filters, "box:u")) {
          await db.run(sql`update history set deleted_at = 1 where id = ${id}`);
        }
        return ok;
      });

    const live = async (db: HistoryDb) =>
      (await db.all<{ id: string }>(sql`select id from history where deleted_at is null order by id`)).map(
        (r) => r.id
      );

    test("a host-only filter config: refused, nothing deleted, nothing reported removed", async () => {
      const db = twoHosts();
      preview?.mockRestore();
      preview = mockAtuinPreview(db, ["host", "session", "directory"]);
      spy = atuinDelete(db, ["host", "session", "directory"]);

      const { results, removedRows } = await ExactDelete.run(["secret-cmd"], {
        db,
        expected: new Map([["secret-cmd", 2]]),
      });
      expect(results[0]).toMatchObject({ command: "secret-cmd", ok: false, removed: 0 });
      // A standing configuration problem, not drift: a fresh preview would
      // show the same two entries and be refused the same way.
      expect(results[0]?.scopeChanged).toBeUndefined();
      expect(results[0]?.message).toContain("atuin would delete 1 entry");
      expect(removedRows).toBe(0);
      expect(spy).not.toHaveBeenCalled();
      expect(await live(db)).toEqual(["here", "there"]);
    });

    test("control: with global allowed, both hosts' copies go and both are counted", async () => {
      const db = twoHosts();
      preview?.mockRestore();
      preview = mockAtuinPreview(db, ["global", "host"]);
      spy = atuinDelete(db, ["global", "host"]);

      const { results, removedRows } = await ExactDelete.run(["secret-cmd"], {
        db,
        expected: new Map([["secret-cmd", 2]]),
      });
      expect(results[0]).toMatchObject({ command: "secret-cmd", ok: true, removed: 2 });
      expect(removedRows).toBe(2);
      expect(await live(db)).toEqual([]);
    });

    test("the CLI preview runs the delete's own query", async () => {
      const db = twoHosts();
      preview?.mockRestore();
      preview = mockAtuinPreview(db, ["global"]);
      spy = atuinDelete(db, ["global"]);
      await ExactDelete.run(["secret-cmd"], { db });
      expect(preview.mock.calls[0]?.[0]).toEqual(spy.mock.calls[0]?.[0]);
    });

    test("an equal count of a different command is refused, not deleted", async () => {
      const db = twoHosts();
      preview?.mockRestore();
      // Between the scope read and atuin's preview a sync replaces one counted
      // row with `secret-cmd ` (trailing space). atuin's prefix search reaches
      // it, the count is still 2, and atuin prints both commands trimmed, so
      // only the row ids tell them apart.
      preview = spyOn(AtuinCli, "previewDeleteIds").mockImplementation(async (rule) => {
        await db.run(sql`update history set deleted_at = 1 where id = 'here'`);
        await db.run(
          sql`insert into history (id, timestamp, duration, exit, command, cwd, session, hostname)
              values ('swap', 1, 1, 0, 'secret-cmd ', '/', 's1', 'box:u')`
        );
        return atuinMatches(db, rule, ["global"], "box:u");
      });
      spy = atuinDelete(db, ["global"]);
      const { results } = await ExactDelete.run(["secret-cmd"], {
        db,
        expected: new Map([["secret-cmd", 2]]),
      });
      expect(results[0]).toMatchObject({ ok: false, removed: 0, scopeChanged: true });
      expect(spy).not.toHaveBeenCalled();
    });

    test("a copy arriving between the scope read and atuin's preview is drift, not a config refusal", async () => {
      const db = twoHosts();
      preview?.mockRestore();
      preview = spyOn(AtuinCli, "previewDeleteIds").mockImplementation(async (rule) => {
        await db.run(
          sql`insert into history (id, timestamp, duration, exit, command, cwd, session, hostname)
              values ('late', 1, 1, 0, 'secret-cmd', '/', 's1', 'box:u')`
        );
        return atuinMatches(db, rule, ["global"], "box:u");
      });
      spy = atuinDelete(db, ["global"]);
      const { results } = await ExactDelete.run(["secret-cmd"], { db });
      expect(results[0]).toMatchObject({ ok: false, removed: 0, scopeChanged: true });
      expect(results[0]?.message).not.toContain("config.toml");
      expect(spy).not.toHaveBeenCalled();
    });

    test("a command atuin prints trimmed is still recognised as the target", async () => {
      // atuin prints commands trimmed; history keeps the escaped trailing
      // space. The preview is matched by row id, which trimming cannot touch.
      const command = "printf foo\\ ";
      const db = rows([command]);
      globalAtuin(db);
      spy = spyOn(AtuinCli, "deleteMatching").mockImplementation(async () => ok);
      const { results } = await ExactDelete.run([command], { db });
      expect(results[0]).toMatchObject({ ok: true, removed: 1 });
      expect(spy).toHaveBeenCalledTimes(1);
    });

    test("an error's text never carries the command back out", async () => {
      // The command is the credential being cleaned up; errors can repeat it.
      const command = "export AWS_SESSION_TOKEN=abcdef123456";
      const db = rows([command]);
      const sqlite = Object.assign(new Error(`constraint failed: '${command}'`), {
        name: "SQLiteError",
        code: "SQLITE_ERROR",
      });
      const scope = spyOn(ExactDelete, "scope").mockRejectedValueOnce(sqlite);
      preview?.mockRestore();
      preview = spyOn(AtuinCli, "previewDeleteIds").mockRejectedValue(new Error(`no match for ${command}`));
      try {
        const first = (await ExactDelete.run([command], { db })).results[0];
        expect(first?.message).toBe("Skipped: could not establish scope. Database error SQLITE_ERROR.");
        const second = (await ExactDelete.run([command], { db })).results[0];
        expect(second?.message).toContain("<command>");
        expect(second?.message).not.toContain("abcdef123456");
      } finally {
        scope.mockRestore();
      }
    });

    test("a CLI preview that fails skips the command without deleting", async () => {
      const db = twoHosts();
      preview?.mockRestore();
      preview = spyOn(AtuinCli, "previewDeleteIds").mockImplementation(async () => {
        throw new Error("database is locked");
      });
      spy = atuinDelete(db, ["global"]);
      const { results } = await ExactDelete.run(["secret-cmd"], { db });
      expect(results[0]).toMatchObject({ ok: false, removed: 0 });
      expect(results[0]?.outcomeUnknown).toBeUndefined();
      expect(results[0]?.message).toContain("database is locked");
      expect(spy).not.toHaveBeenCalled();
    });
  });
});
