import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { sql } from "drizzle-orm";
import { AtuinCli } from "../atuin-cli";
import { VerbPurge, type BareDecision } from "../verb-purge";
import { copiesFingerprint, ExactDelete } from "../exact-delete";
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

describe("the verb run straight into a separator goes with the verb", () => {
  test("`unlock-key;` no longer keeps 58 bare `unlock-key`: both go", async () => {
    const db = history(["unlock-key", "unlock-key", "unlock-key;", "unlock-key status"]);
    const preview = await VerbPurge.preview("unlock-key", db);
    expect(preview).toMatchObject({ total: 4, bare: 2, bareKept: 0, joined: 1 });
    expect(preview.sample).toContain("unlock-key;");

    const result = await one("unlock-key", db);
    expect(result).toEqual({ verb: "unlock-key", ok: true, removed: 4, bareRemoved: 2, bareKept: 0 });
    expect(live(db)).toEqual([]);
  });

  test("pipes, redirects, newlines and tabs count; the shorter of two goes after the longer", async () => {
    const db = history(["git", "git;", "git; ls", "git|less", "git>out", "git\tstatus", "git\nlog"]);
    expect((await VerbPurge.preview("git", db)).joined).toBe(6);
    expect((await one("git", db)).removed).toBe(7);
    expect(live(db)).toEqual([]);
  });

  test("a caller that confirmed only a category (no joined forms) leaves them, and the bare copies they start", async () => {
    // The cd category counts `cd` and `cd /tmp`, never `cd; important`.
    const db = history(["cd", "cd /tmp", "cd; important"]);
    const plan = await VerbPurge.plan(["cd"], db, { joined: false });
    expect(plan.get("cd")).toEqual({ count: 0 });
    const [result] = await VerbPurge.runAll(["cd"], { db, bare: plan });
    expect(result).toMatchObject({ ok: true, removed: 1, bareKept: 1 });
    expect(live(db)).toEqual(["cd", "cd; important"]);
  });

  test("a stop asked between verbs leaves the verbs after it untouched", async () => {
    const db = history(["pwd -P", "whoami -a"]);
    const plan = await VerbPurge.plan(["pwd", "whoami"], db);
    // Stop pressed once `pwd` is gone.
    const shouldStop = () => !live(db).includes("pwd -P");
    const results = await VerbPurge.runAll(["pwd", "whoami"], { db, bare: plan, shouldStop });
    expect(results.map((r) => r.verb)).toEqual(["pwd"]);
    expect(live(db)).toEqual(["whoami -a"]);
  });

  test("a stop asked while a verb previews deletes nothing of it, and leaves it out of the results", async () => {
    const db = history(["pwd -P", "pwd"]);
    const plan = await VerbPurge.plan(["pwd"], db);
    let previewed = false;
    const preview = spyOn(AtuinCli, "previewVerb").mockImplementation(async (verb: string) => {
      previewed = true;
      return { verb, total: 1, unique: 1, sample: ["pwd -P"] };
    });
    spies.push(preview);
    const results = await VerbPurge.runAll(["pwd"], { db, bare: plan, shouldStop: () => previewed });
    expect(results).toEqual([]);
    expect(live(db)).toEqual(["pwd", "pwd -P"]);
  });

  test("atuin failing to delete is flagged as atuin's failure, not a refusal", async () => {
    const db = history(["pwd -P"]);
    spies.push(spyOn(AtuinCli, "deleteVerb").mockResolvedValue({ ok: false, stdout: "", stderr: "boom", exitCode: 1 }));
    expect(await one("pwd", db)).toMatchObject({ ok: false, cliFailed: true, message: "boom" });
  });

  test("a longer word still keeps the bare verb, though the separator forms go", async () => {
    const db = history(["ls", "ls|less", "ls -la", "lsof"]);
    expect(await VerbPurge.preview("ls", db)).toMatchObject({ total: 2, bare: 0, bareKept: 1, joined: 1 });
    expect(await one("ls", db)).toMatchObject({ ok: true, removed: 2, bareKept: 1 });
    expect(live(db)).toEqual(["ls", "lsof"]);
  });

  test("a case variant run into a separator is not the verb's: it stays, and keeps the bare verb", async () => {
    const db = history(["make", "MAKE;"]);
    expect(await VerbPurge.preview("make", db)).toMatchObject({ bare: 0, bareKept: 1, joined: 0 });
    await one("make", db);
    expect(live(db)).toEqual(["MAKE;", "make"]);
  });
});

describe("separator forms are held to what was previewed", () => {
  /** The purge as Batch Prune sends it: held to `preview`'s decisions. */
  const confirmed = async (verb: string, db: HistoryDb) => {
    const p = await VerbPurge.preview(verb, db);
    return new Map<string, BareDecision>([
      [p.verb, { count: p.bare, ...(p.bareCopies ? { copies: p.bareCopies } : {}), joined: p.joinedForms }],
    ]);
  };

  test("a form recorded after the preview is not deleted, and keeps the bare copies", async () => {
    const db = history(["ls", "ls;", "ls -la"]);
    const plan = await confirmed("ls", db);
    db.run(sql`insert into history (id, timestamp, duration, exit, command, cwd, session, hostname) values ('late', 1, 1, 0, 'ls|new', '/', 's', 'h')`);
    const [result] = await VerbPurge.runAll(["ls"], { db, bare: plan });
    expect(result).toMatchObject({ ok: false });
    expect(result!.message).toContain("bare command was not removed");
    expect(live(db)).toEqual(["ls", "ls|new"]);
  });

  test("a form whose copies changed since the preview is refused, and says so", async () => {
    const db = history(["ls;", "ls;"]);
    const plan = await confirmed("ls", db);
    db.run(sql`update history set id = 'swapped' where id = 'r0'`);
    const [result] = await VerbPurge.runAll(["ls"], { db, bare: plan });
    expect(result).toMatchObject({ ok: false });
    expect(result!.message).toContain("were not removed, so its bare copies stay");
    expect(live(db)).toEqual(["ls;", "ls;"]);
  });

  test("a form another command blocks is reported as kept, not counted, and keeps the bare copies", async () => {
    const db = history(["git", "git|less", "GIT|LESS -R", "git status"]);
    const preview = await VerbPurge.preview("git", db);
    expect(preview).toMatchObject({ joined: 0, joinedKept: 1, bare: 0, total: 1 });
    expect(preview.joinedForms).toEqual([]);
    expect(preview.sample).not.toContain("git|less");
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
      expect(plan.get("ls")).toEqual({ count: 0 });
      const results = await VerbPurge.runAll(verbs, { db });
      expect(results.reduce((n, r) => n + r.removed, 0)).toBe(2);
      expect(live(db)).toEqual(["ls"]);
    });
  }

  test("the bare counts a preview confirmed are held to: a bare copy that arrived since is refused", async () => {
    const db = history(["pwd", "pwd -P"]);
    const confirmed = new Map([["pwd", { count: 1, copies: copiesFingerprint(["r0"]) }]]);
    db.run(sql`insert into history (id, timestamp, duration, exit, command, cwd, session, hostname, author_kind) values ('late', 1, 1, 0, 'pwd', '/', 's', 'box:u', 1)`);
    const [result] = await VerbPurge.runAll(["pwd"], { db, bare: confirmed });
    expect(result).toMatchObject({ ok: false, removed: 1, bareRemoved: 0 });
    expect(result?.message).toMatch(/2 entries now, 1 when confirmed/);
    expect(live(db)).toEqual(["pwd", "pwd"]);
  });

  test("a bare count confirmed as 0 stays, even once it would be deletable", async () => {
    const db = history(["pwd", "pwd -P"]);
    const [result] = await VerbPurge.runAll(["pwd"], { db, bare: new Map([["pwd", { count: 0 }]]) });
    expect(result).toMatchObject({ ok: true, removed: 1, bareRemoved: 0, bareKept: 1 });
    expect(live(db)).toEqual(["pwd"]);
  });
});

describe("review scenarios", () => {
  test("a confirmed 0 for bare `ls` holds after `lsof` is purged first in the same batch", async () => {
    const db = history(["ls", "ls -l", "lsof"]);
    // As Batch Prune sends it: the preview's own per-verb bare counts.
    const preview = new Map<string, BareDecision>();
    for (const verb of ["lsof", "ls"]) {
      const p = await VerbPurge.preview(verb, db);
      preview.set(verb, { count: p.bare, ...(p.bareCopies ? { copies: p.bareCopies } : {}) });
    }
    expect(preview.get("ls")?.count).toBe(0);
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

describe("review round 2: the bare half", () => {
  test("a bare copy swapped for another since the preview (same count) is not deleted", async () => {
    const db = history(["pwd", "pwd -P"]);
    const p = await VerbPurge.preview("pwd", db);
    expect(p.bare).toBe(1);
    // A sync tombstones the previewed copy and brings in another bare pwd.
    db.run(sql`update history set deleted_at = 1 where id = 'r0'`);
    db.run(sql`insert into history (id, timestamp, duration, exit, command, cwd, session, hostname, author_kind)
               values ('r9', 9, 1, 0, 'pwd', '/', 's', 'box:u', 1)`);
    const [result] = await VerbPurge.runAll(["pwd"], { db, bare: new Map([["pwd", { count: p.bare, copies: p.bareCopies! }]]) });
    expect(result).toMatchObject({ ok: false, removed: 1, bareRemoved: 0 });
    expect(live(db)).toEqual(["pwd"]);
  });

  test("bare copies confirmed without their fingerprint are kept, never deleted on the count alone", async () => {
    const db = history(["pwd", "pwd -P"]);
    const [result] = await VerbPurge.runAll(["pwd"], { db, bare: new Map([["pwd", { count: 1 }]]) });
    expect(result).toMatchObject({ ok: false, removed: 1, bareRemoved: 0 });
    expect(live(db)).toEqual(["pwd"]);
  });

  test("an unknown bare outcome is reported as unknown, never as 'not removed'", async () => {
    const db = history(["pwd", "pwd -P"]);
    const run = spyOn(ExactDelete, "run").mockResolvedValue({
      results: [{ command: "pwd", ok: false, removed: 0, outcomeUnknown: true, message: "Outcome unknown: atuin exited 1." }],
      removedRows: 0,
    });
    spies.push(run);
    const [result] = await VerbPurge.runAll(["pwd"], { db });
    expect(result).toMatchObject({ ok: false, removed: 1, outcomeUnknown: true });
    expect(result?.message).toMatch(/may have removed/);
    expect(result?.message).not.toMatch(/was not removed/);
  });

  test("a kept bare count that cannot be read is unknown (null), and the purge still succeeds", async () => {
    const db = history(["pwd", "pwd -P"]);
    const scope = spyOn(ExactDelete, "scope").mockRejectedValue(new Error("busy"));
    spies.push(scope);
    const [result] = await VerbPurge.runAll(["pwd"], { db, bare: new Map([["pwd", { count: 0 }]]) });
    expect(result).toMatchObject({ ok: true, removed: 1, bareKept: null });
    expect(result?.message).toMatch(/could not count/i);
  });
});
