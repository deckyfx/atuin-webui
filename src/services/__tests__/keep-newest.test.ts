import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { sql } from "drizzle-orm";
import { AtuinCli } from "../atuin-cli";
import { atuinInstant, ExactDelete } from "../exact-delete";
import { historyFixture, type FixtureRow } from "../../stores/__tests__/history-fixture";
import { HistoryStore } from "../../stores/history-store";
import type { HistoryDb } from "../../stores/history-query";
import { atuinBeforeNs, fakeAtuin } from "./fake-atuin";

/** Noon UTC on a fixed day, so seconds and their fractions are easy to read. */
const NOON = Date.UTC(2026, 11, 1, 12, 0, 0);

let spies: Array<{ mockRestore(): void }> = [];
afterEach(() => {
  for (const s of spies) s.mockRestore();
  spies = [];
});

/** A fixture history.db with the atuin CLI replaced by a model of it. */
function history(rows: FixtureRow[]): HistoryDb {
  const db = historyFixture(rows, true);
  spies = fakeAtuin(db);
  return db;
}

/** The ids still live, sorted. */
const live = (db: HistoryDb) =>
  db.all<{ id: string }>(sql`select id from history where deleted_at is null order by id`).map((r) => r.id);

describe("atuinInstant", () => {
  test("ISO 8601 with an explicit offset and milliseconds", () => {
    expect(atuinInstant(BigInt(NOON + 500) * 1_000_000n + 123n)).toBe("2026-12-01T12:00:00.500+00:00");
  });

  test("the fake atuin reads it to the second, as atuin 18.25.1 does", () => {
    expect(atuinBeforeNs(atuinInstant(BigInt(NOON + 500) * 1_000_000n))).toBe(BigInt(NOON) * 1_000_000n);
  });
});

describe("ExactDelete.run with keepNewest", () => {
  test("a command with three copies in different directories keeps exactly the newest", async () => {
    const db = history([
      { id: "a", at: NOON - 60_000, command: "make", cwd: "/one" },
      { id: "b", at: NOON - 30_000, command: "make", cwd: "/two", hostname: "other:u" },
      { id: "c", at: NOON, command: "make", cwd: "/three" },
    ]);
    const { results, removedRows } = await ExactDelete.run(["make"], { db, keepNewest: true });
    expect(results).toEqual([{ command: "make", ok: true, removed: 2 }]);
    expect(removedRows).toBe(2);
    expect(live(db)).toEqual(["c"]);
  });

  test("a single-copy command is left untouched, without running atuin", async () => {
    const db = history([{ id: "a", at: NOON, command: "make" }]);
    const { results } = await ExactDelete.run(["make"], { db, keepNewest: true });
    expect(results).toEqual([{ command: "make", ok: true, removed: 0 }]);
    expect(live(db)).toEqual(["a"]);
    const [previewIds, deleteMatching] = spies;
    expect(previewIds).not.toHaveBeenCalled();
    expect(deleteMatching).not.toHaveBeenCalled();
  });

  test("an older longer command with the same prefix still refuses", async () => {
    const db = history([
      { id: "a", at: NOON - 60_000, command: "make" },
      { id: "b", at: NOON - 50_000, command: "make install" },
      { id: "c", at: NOON, command: "make" },
    ]);
    const { results } = await ExactDelete.run(["make"], { db, keepNewest: true });
    expect(results[0]?.ok).toBe(false);
    expect(results[0]?.message).toMatch(/would also remove 1 other entry/);
    expect(live(db)).toEqual(["a", "b", "c"]);
  });

  test("an older copy in the newest copy's second refuses the command, keeping every copy", async () => {
    // atuin's --before counts whole seconds: asked for "before 12:00:00.500"
    // it reaches only `a`, not `b` at 12:00:00.200. Deleting would not be
    // what was previewed; asking for a later second would take `c` itself.
    const db = history([
      { id: "a", at: NOON - 60_000, command: "make" },
      { id: "b", at: NOON + 200, command: "make" },
      { id: "c", at: NOON + 500, command: "make" },
    ]);
    const { results, removedRows } = await ExactDelete.run(["make"], { db, keepNewest: true });
    expect(results[0]?.ok).toBe(false);
    expect(results[0]?.message).toMatch(/reaches 1 of the 2 older copies/);
    expect(removedRows).toBe(0);
    expect(live(db)).toEqual(["a", "b", "c"]);
    expect(spies[1]).not.toHaveBeenCalled();
  });

  test("a bound atuin would read as later than the newest copy is refused too", async () => {
    // As if an atuin rounded --before up: its ids would include the newest
    // copy, which the SQL set (strictly older) does not, and nothing goes.
    const db = history([
      { id: "a", at: NOON - 60_000, command: "make" },
      { id: "c", at: NOON + 500, command: "make" },
    ]);
    spies[0]!.mockRestore();
    spies[0] = spyOn(AtuinCli, "previewDeleteIds").mockResolvedValue(["a", "c"]);
    const { results } = await ExactDelete.run(["make"], { db, keepNewest: true });
    expect(results[0]?.ok).toBe(false);
    expect(results[0]?.scopeChanged).toBe(true);
    expect(live(db)).toEqual(["a", "c"]);
  });
});

describe("HistoryStore keep-newest reads", () => {
  test("the preview counts every copy but the newest, across directories", async () => {
    const db = historyFixture(
      [
        { id: "a", at: NOON - 2, command: "make", cwd: "/one" },
        { id: "b", at: NOON - 1, command: "make", cwd: "/two" },
        { id: "c", at: NOON, command: "make", cwd: "/three" },
        { id: "d", at: NOON, command: "ls", cwd: "/one" },
        { id: "e", at: NOON + 1, command: "ls", cwd: "/two" },
        { id: "f", at: NOON, command: "once" },
      ],
      true
    );
    const preview = await HistoryStore.keepNewestPreview(10, db);
    expect(preview.removable).toBe(3);
    expect(preview.commands).toBe(2);
    expect(preview.sample[0]).toEqual({ command: "make", copies: 3 });
  });

  test("the command list leaves out single copies and commands that would overmatch", async () => {
    const db = historyFixture(
      [
        { id: "a", at: NOON - 1, command: "make" },
        { id: "b", at: NOON, command: "make" },
        { id: "c", at: NOON - 1, command: "ls" },
        { id: "d", at: NOON, command: "ls" },
        { id: "e", at: NOON, command: "lsof" },
        { id: "f", at: NOON, command: "once" },
      ],
      true
    );
    expect((await HistoryStore.keepNewestCommands(100, db)).commands).toEqual(["make"]);
  });

  test("the command list leaves out a command whose older copy shares the newest one's second", async () => {
    const db = historyFixture(
      [
        { id: "a", at: NOON - 60_000, command: "make" },
        { id: "b", at: NOON + 200, command: "make" },
        { id: "c", at: NOON + 500, command: "make" },
        { id: "d", at: NOON - 1_000, command: "ls" },
        { id: "e", at: NOON + 500, command: "ls" },
      ],
      true
    );
    expect((await HistoryStore.keepNewestCommands(100, db)).commands).toEqual(["ls"]);
  });
});
