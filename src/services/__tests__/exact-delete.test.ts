import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { AtuinCli } from "../atuin-cli";
import type { CommandResult } from "../atuin-cli";
import { atuinPrefixPattern, ExactDelete } from "../exact-delete";
import { historyFixture } from "../../stores/__tests__/history-fixture";

const T0 = Date.UTC(2026, 0, 1);
const rows = (commands: string[]) =>
  historyFixture(
    commands.map((command, i) => ({ id: `r${i}`, at: T0 + i, command })),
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
    expect(removedRows).toBe(3);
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
