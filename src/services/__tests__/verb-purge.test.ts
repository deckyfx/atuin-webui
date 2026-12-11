import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { sql } from "drizzle-orm";
import { AtuinCli } from "../atuin-cli";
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

/** Purges one verb as a batch of one, deciding its bare half up front. */
const one = async (verb: string, db: HistoryDb) => (await VerbPurge.runAll([verb], { db }))[0]!;

/** The live commands, sorted. */
const live = (db: HistoryDb) =>
  db.all<{ command: string }>(sql`select command from history where deleted_at is null order by command`).map((r) => r.command);

describe("a whole-verb purge removes bare invocations too", () => {
  test("bare `pwd` goes by exact match alongside `pwd -P`", async () => {
    const db = history(["pwd", "pwd", "pwd -P", "make"]);
    const preview = await VerbPurge.preview("pwd", db);
    expect(preview).toMatchObject({ verb: "pwd", total: 3, bare: 2, bareKept: 0 });

    const result = await one("pwd", db);
    expect(result).toEqual({ verb: "pwd", ok: true, removed: 3, bareRemoved: 2, bareKept: 0 });
    expect(live(db)).toEqual(["make"]);
  });

  test("a verb used only bare, which the spaced prefix never reached, now empties", async () => {
    const db = history(["date", "date", "exit"]);
    expect((await one("date", db)).removed).toBe(2);
    expect((await one("exit", db)).removed).toBe(1);
    expect(live(db)).toEqual([]);
  });

  test("bare `cd` goes with `cd /tmp` (the cd category)", async () => {
    const db = history(["cd", "cd /tmp", "make"]);
    expect((await one("cd", db)).removed).toBe(2);
    expect(live(db)).toEqual(["make"]);
  });

  test("a neighbour sharing the opening keeps the bare verb, and is never touched", async () => {
    const db = history(["pwd", "pwd -P", "pwdx 1234"]);
    const preview = await VerbPurge.preview("pwd", db);
    expect(preview).toMatchObject({ total: 1, bare: 0, bareKept: 1 });

    const result = await one("pwd", db);
    expect(result).toEqual({ verb: "pwd", ok: true, removed: 1, bareRemoved: 0, bareKept: 1 });
    expect(live(db)).toEqual(["pwd", "pwdx 1234"]);
  });

  test("a case variant also keeps the bare verb: atuin's LIKE would take it", async () => {
    const db = history(["ls", "LS"]);
    expect((await one("ls", db)).bareKept).toBe(1);
    expect(live(db)).toEqual(["LS", "ls"]);
  });
});

describe("a batch purges what was previewed, whatever order it runs in", () => {
  // `lsof` blocks the bare `ls` (atuin's `ls` prefix would take it). The
  // preview, taken before anything is deleted, says the bare `ls` stays;
  // purging `lsof` first must not then make it eligible behind the user's back.
  for (const verbs of [["lsof", "ls"], ["ls", "lsof"]]) {
    test(`["ls", "ls -l", "lsof"] with verbs ${JSON.stringify(verbs)} keeps the bare ls`, async () => {
      const db = history(["ls", "ls -l", "lsof"]);
      const plan = await VerbPurge.plan(verbs, db);
      expect(plan.get("ls")).toBe(0);
      const results = await VerbPurge.runAll(verbs, { db });
      expect(results.reduce((n, r) => n + r.removed, 0)).toBe(2);
      expect(live(db)).toEqual(["ls"]);
    });
  }

  test("the bare counts a preview confirmed are held to: a bare copy that arrived since is refused", async () => {
    const db = history(["pwd", "pwd -P"]);
    const confirmed = new Map([["pwd", 1]]);
    db.run(sql`insert into history (id, timestamp, duration, exit, command, cwd, session, hostname, author_kind) values ('late', 1, 1, 0, 'pwd', '/', 's', 'box:u', 1)`);
    const [result] = await VerbPurge.runAll(["pwd"], { db, bare: confirmed });
    expect(result).toMatchObject({ ok: false, removed: 1, bareRemoved: 0 });
    expect(result?.message).toMatch(/2 entries now, 1 when confirmed/);
    expect(live(db)).toEqual(["pwd", "pwd"]);
  });

  test("a bare count confirmed as 0 stays, even once it would be deletable", async () => {
    const db = history(["pwd", "pwd -P"]);
    const [result] = await VerbPurge.runAll(["pwd"], { db, bare: new Map([["pwd", 0]]) });
    expect(result).toMatchObject({ ok: true, removed: 1, bareRemoved: 0, bareKept: 1 });
    expect(live(db)).toEqual(["pwd"]);
  });
});

describe("review scenarios", () => {
  test("a confirmed 0 for bare `ls` holds after `lsof` is purged first in the same batch", async () => {
    const db = history(["ls", "ls -l", "lsof"]);
    // As Batch Prune sends it: the preview's own per-verb bare counts.
    const preview = new Map<string, number>();
    for (const verb of ["lsof", "ls"]) preview.set(verb, (await VerbPurge.preview(verb, db)).bare);
    expect(preview.get("ls")).toBe(0);
    const results = await VerbPurge.runAll(["lsof", "ls"], { db, bare: preview });
    expect(results.map((r) => r.ok)).toEqual([true, true]);
    expect(live(db)).toEqual(["ls"]);
  });

  test("a delete that rejects is a failed result, and the verbs before it still report what they removed", async () => {
    const db = history(["pwd", "pwd -P", "date -u"]);
    let calls = 0;
    const reject = spyOn(AtuinCli, "deleteVerb").mockImplementation(async (verb: string) => {
      calls += 1;
      if (calls === 2) throw new Error("spawn failed");
      db.run(sql`update history set deleted_at = 1 where command like ${`${verb} %`}`);
      return { ok: true, stdout: "", stderr: "", exitCode: 0 };
    });
    spies.push(reject);
    const results = await VerbPurge.runAll(["pwd", "date"], { db });
    expect(results[0]).toMatchObject({ verb: "pwd", ok: true, removed: 2 });
    expect(results[1]).toMatchObject({ verb: "date", ok: false, removed: 0 });
    expect(results[1]?.message).toMatch(/spawn failed/);
  });
});
