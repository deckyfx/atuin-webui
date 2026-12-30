import { describe, expect, test } from "bun:test";
import { HistoryStore, likePatternFits } from "../history-store";
import { historyFixture, type FixtureRow } from "./history-fixture";
import { MEASURES, describeCutoff, measureOf, refuseCutoff } from "../../lib/measures";

/**
 * Analysis's slider purges: commands by length and by `&&` count, and the
 * per-batch guard a purge job runs before each delete.
 */

const long = (n: number, head = "x") => head + "y".repeat(n - head.length);

let id = 0;
const row = (command: string, extra: Partial<FixtureRow> = {}): FixtureRow => ({
  id: String(++id),
  at: 1_700_000_000_000 + id,
  command,
  ...extra,
});

describe("measures", () => {
  const db = historyFixture(
    [
      row(long(99)),
      row(long(100)),
      row(long(100)), // a second copy of the same command
      row(long(250)),
      row(`${long(150, "cat <<EOF")}\nmore\nEOF`), // multi-line, 159 characters
      row(long(400), { deleted: true }), // deleted rows never count
      row("cd a && make"),
      row("cd a && make && make test"),
      row("a && b && c && d"),
      row("echo '&&&'"), // one && (and a stray &)
      row("ls"),
    ],
    false
  );

  test("count entries and distinct commands at or above the cut-off, multi-line ones included", async () => {
    const at100 = await HistoryStore.measured(MEASURES.length, 100, 8, db);
    expect(at100).toMatchObject({ min: 100, count: 4, distinct: 3, multiline: 1 });
    const at200 = await HistoryStore.measured(MEASURES.length, 200, 8, db);
    expect(at200).toMatchObject({ count: 1, distinct: 1, multiline: 0 });
  });

  test("count && occurrences, not ampersands", async () => {
    expect(await HistoryStore.measured(MEASURES.chain, 1, 8, db)).toMatchObject({ count: 4, distinct: 4 });
    expect(await HistoryStore.measured(MEASURES.chain, 2, 8, db)).toMatchObject({ count: 2 });
    expect(await HistoryStore.measured(MEASURES.chain, 3, 8, db)).toMatchObject({ count: 1 });
  });

  test("sample the commands just over the cut-off first", async () => {
    const { sample } = await HistoryStore.measured(MEASURES.length, 100, 2, db);
    expect(sample.map((c) => c.length)).toEqual([100, 159]);
  });

  test("list every candidate for a job, the guard not applied", async () => {
    const listed = await HistoryStore.measuredCandidates(MEASURES.chain, 1, 500, db);
    expect(listed.sort()).toEqual(["a && b && c && d", "cd a && make", "cd a && make && make test", "echo '&&&'"]);
  });

  test("check cut-offs against each measure's floor", () => {
    expect(refuseCutoff(MEASURES.length, 100)).toBeNull();
    expect(refuseCutoff(MEASURES.length, 99)).toContain("at least 100");
    expect(refuseCutoff(MEASURES.chain, 1)).toBeNull();
    expect(refuseCutoff(MEASURES.chain, 0)).not.toBeNull();
    expect(refuseCutoff(MEASURES.chain, 2.5)).toContain("whole number");
    expect(measureOf("length")).toBe(MEASURES.length);
    expect(measureOf("toString")).toBeUndefined();
    expect(describeCutoff(MEASURES.length, 500)).toBe("500+ characters");
    expect(describeCutoff(MEASURES.chain, 3)).toBe("3+ &&");
  });
});

describe("deletableAmong", () => {
  const db = historyFixture(
    [
      row("git diff"),
      row("git diff --stat"), // atuin's prefix delete of "git diff" would take this
      row("cd /tmp"),
      row("CD /tmp"), // and these two reach each other (LIKE ignores ASCII case)
      row("ls *.txt"),
      row("ls foo.txt"), // reached through `*`
      row("make test"),
      row("make build"),
      row("gone", { deleted: true }),
    ],
    false
  );

  test("keeps only commands no other live command is within the delete of, in order", async () => {
    const kept = await HistoryStore.deletableAmong(
      ["make test", "git diff", "git diff --stat", "cd /tmp", "ls *.txt", "make build"],
      db
    );
    expect(kept).toEqual(["make test", "git diff --stat", "make build"]);
  });

  test("lets a command that is gone through, for the delete to report", async () => {
    expect(await HistoryStore.deletableAmong(["gone", "never there"], db)).toEqual(["gone", "never there"]);
  });

  test("answers an empty batch without a query", async () => {
    expect(await HistoryStore.deletableAmong([], db)).toEqual([]);
  });

  test("applies atuin's prefix LIKE across a whole set", async () => {
    // deletableCommand, commandsIn's predicate, applied to a given batch.
    const all = ["git diff", "git diff --stat", "cd /tmp", "CD /tmp", "ls *.txt", "ls foo.txt", "make test", "make build"];
    const kept = await HistoryStore.deletableAmong(all, db);
    expect(kept.sort()).toEqual(["git diff --stat", "ls foo.txt", "make build", "make test"]);
  });
});

describe("a command too long for a LIKE pattern", () => {
  const huge = "x".repeat(50_000); // with atuin's trailing % it is one byte over
  const db = historyFixture([row(huge), row("make test")], false);

  test("is left out of the batch instead of failing it", async () => {
    expect(await HistoryStore.deletableAmong([huge, "make test"], db)).toEqual(["make test"]);
  });

  test("fits at one byte under the limit", () => {
    expect(likePatternFits("x".repeat(49_999))).toBe(true);
    expect(likePatternFits(huge)).toBe(false);
    // Bytes, not characters: three bytes each in UTF-8.
    expect(likePatternFits("€".repeat(16_667))).toBe(false);
  });
});
