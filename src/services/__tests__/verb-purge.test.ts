import { afterEach, describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { VerbPurge } from "../verb-purge";
import { historyFixture } from "../../stores/__tests__/history-fixture";
import type { HistoryDb } from "../../stores/history-query";
import { fakeAtuin } from "./fake-atuin";

const T0 = Date.UTC(2026, 0, 1);

let spies: Array<{ mockRestore(): void }> = [];
afterEach(() => {
  for (const s of spies) s.mockRestore();
  spies = [];
});

/** A fixture with these commands, one row each, and the CLI replaced. */
function history(commands: string[]): HistoryDb {
  const db = historyFixture(
    commands.map((command, i) => ({ id: `r${i}`, at: T0 + i, command })),
    true
  );
  spies = fakeAtuin(db);
  return db;
}

/** The live commands, sorted. */
const live = (db: HistoryDb) =>
  db.all<{ command: string }>(sql`select command from history where deleted_at is null order by command`).map((r) => r.command);

describe("a whole-verb purge removes bare invocations too", () => {
  test("bare `pwd` goes by exact match alongside `pwd -P`", async () => {
    const db = history(["pwd", "pwd", "pwd -P", "make"]);
    const preview = await VerbPurge.preview("pwd", db);
    expect(preview).toMatchObject({ verb: "pwd", total: 3, bare: 2, bareKept: 0 });

    const result = await VerbPurge.run("pwd", db);
    expect(result).toEqual({ verb: "pwd", ok: true, removed: 3, bareRemoved: 2, bareKept: 0 });
    expect(live(db)).toEqual(["make"]);
  });

  test("a verb used only bare, which the spaced prefix never reached, now empties", async () => {
    const db = history(["date", "date", "exit"]);
    expect((await VerbPurge.run("date", db)).removed).toBe(2);
    expect((await VerbPurge.run("exit", db)).removed).toBe(1);
    expect(live(db)).toEqual([]);
  });

  test("bare `cd` goes with `cd /tmp` (the cd category)", async () => {
    const db = history(["cd", "cd /tmp", "make"]);
    expect((await VerbPurge.run("cd", db)).removed).toBe(2);
    expect(live(db)).toEqual(["make"]);
  });

  test("a neighbour sharing the opening keeps the bare verb, and is never touched", async () => {
    const db = history(["pwd", "pwd -P", "pwdx 1234"]);
    const preview = await VerbPurge.preview("pwd", db);
    expect(preview).toMatchObject({ total: 1, bare: 0, bareKept: 1 });

    const result = await VerbPurge.run("pwd", db);
    expect(result).toEqual({ verb: "pwd", ok: true, removed: 1, bareRemoved: 0, bareKept: 1 });
    expect(live(db)).toEqual(["pwd", "pwdx 1234"]);
  });

  test("a case variant also keeps the bare verb: atuin's LIKE would take it", async () => {
    const db = history(["ls", "LS"]);
    expect((await VerbPurge.run("ls", db)).bareKept).toBe(1);
    expect(live(db)).toEqual(["LS", "ls"]);
  });
});
