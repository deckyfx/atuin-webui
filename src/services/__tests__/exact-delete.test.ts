import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { sql } from "drizzle-orm";
import { AtuinCli } from "../atuin-cli";
import type { CommandResult } from "../atuin-cli";
import { atuinPrefixPattern, ExactDelete } from "../exact-delete";
import { historyFixture } from "../../stores/__tests__/history-fixture";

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

describe("ExactDelete.run", () => {
  // Never the real binary: every test replaces deleteMatching.
  let spy: ReturnType<typeof spyOn<typeof AtuinCli, "deleteMatching">> | undefined;
  afterEach(() => spy?.mockRestore());

  test("a delete that throws mid-batch keeps the completed ones in the results", async () => {
    const db = rows(["one", "one", "two", "three"]);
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
    // The row was there at the scope check and gone by the CLI's own search.
    spy = spyOn(AtuinCli, "deleteMatching").mockImplementation(async () => ({
      ok: true,
      stdout: "",
      stderr: "",
      exitCode: 1,
      nothingMatched: true,
    }));
    const { results, removedRows } = await ExactDelete.run(["vanished"], {
      db: rows(["vanished"]),
    });
    expect(results[0]).toMatchObject({ command: "vanished", ok: true, removed: 0 });
    expect(removedRows).toBe(0);
  });

  test("a command already gone is not handed to the CLI", async () => {
    spy = spyOn(AtuinCli, "deleteMatching").mockImplementation(async () => ok);
    const { results } = await ExactDelete.run(["gone"], { db: rows(["other"]) });
    expect(results[0]).toEqual({ command: "gone", ok: true, removed: 0 });
    expect(spy).not.toHaveBeenCalled();
  });
});
