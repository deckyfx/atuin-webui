import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { sql } from "drizzle-orm";
import { AtuinCli, type SearchRule } from "../atuin-cli";
import { atuinInstant, copiesFingerprint, ExactDelete } from "../exact-delete";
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

describe("ExactDelete.run with keepNewest holds the confirmed scope", () => {
  const ns = (ms: number) => BigInt(ms) * 1_000_000n;

  test("a newer copy that arrived since the preview skips the command, untouched", async () => {
    const db = history([
      { id: "a", at: NOON - 60_000, command: "make" },
      { id: "c", at: NOON, command: "make" },
      { id: "n", at: NOON + 60_000, command: "make" },
    ]);
    const { results } = await ExactDelete.run(["make"], {
      db,
      keepNewest: true,
      newest: new Map([["make", ns(NOON)]]),
      expected: new Map([["make", 1]]),
    });
    expect(results[0]).toMatchObject({ ok: false, scopeChanged: true });
    expect(live(db)).toEqual(["a", "c", "n"]);
  });

  test("an older copy that arrived since the preview skips it too", async () => {
    const db = history([
      { id: "a", at: NOON - 60_000, command: "make" },
      { id: "b", at: NOON - 30_000, command: "make" },
      { id: "c", at: NOON, command: "make" },
    ]);
    const { results } = await ExactDelete.run(["make"], {
      db,
      keepNewest: true,
      newest: new Map([["make", ns(NOON)]]),
      expected: new Map([["make", 1]]),
    });
    expect(results[0]).toMatchObject({ ok: false, scopeChanged: true });
    expect(live(db)).toEqual(["a", "b", "c"]);
  });

  test("two copies tied for newest are refused, not reported as already gone", async () => {
    const db = history([
      { id: "a", at: NOON - 60_000, command: "make", cwd: "/one" },
      { id: "b", at: NOON, command: "make", cwd: "/one" },
      { id: "c", at: NOON, command: "make", cwd: "/two" },
    ]);
    const { results } = await ExactDelete.run(["make"], { db, keepNewest: true });
    expect(results[0]?.ok).toBe(false);
    expect(results[0]?.message).toMatch(/share the newest/);
    expect(live(db)).toEqual(["a", "b", "c"]);
  });

  test("a tie with nothing older is refused as well", async () => {
    const db = history([
      { id: "b", at: NOON, command: "make", cwd: "/one" },
      { id: "c", at: NOON, command: "make", cwd: "/two" },
    ]);
    const { results } = await ExactDelete.run(["make"], { db, keepNewest: true });
    expect(results[0]?.ok).toBe(false);
  });
});

describe("HistoryStore.keepNewestPlan", () => {
  test("plans every repeated command with the newest copy and the count to remove", async () => {
    const db = historyFixture(
      [
        { id: "a", at: NOON - 2_000, command: "make", cwd: "/one" },
        { id: "b", at: NOON - 1_000, command: "make", cwd: "/two" },
        { id: "c", at: NOON, command: "make", cwd: "/three" },
        { id: "d", at: NOON - 5_000, command: "ls", cwd: "/one" },
        { id: "e", at: NOON + 1_000, command: "ls", cwd: "/two" },
        { id: "f", at: NOON, command: "once" },
      ],
      true
    );
    const plan = await HistoryStore.keepNewestPlan(db);
    expect(plan.plan).toEqual([
      { command: "ls", newest: String(BigInt(NOON + 1_000) * 1_000_000n), older: 1, olderCopies: copiesFingerprint(["d"]) },
      { command: "make", newest: String(BigInt(NOON) * 1_000_000n), older: 2, olderCopies: copiesFingerprint(["a", "b"]) },
    ]);
    expect(plan.removable).toBe(3);
    expect(plan.commands).toBe(2);
    expect(plan.excluded).toEqual({ sameSecond: { commands: 0, copies: 0 }, overmatch: { commands: 0, copies: 0 } });
  });

  test("leaves out, and counts, commands whose older copy shares the newest one's second, or ties it", async () => {
    const db = historyFixture(
      [
        { id: "a", at: NOON - 60_000, command: "make" },
        { id: "b", at: NOON + 200, command: "make" },
        { id: "c", at: NOON + 500, command: "make" },
        { id: "d", at: NOON, command: "git status", cwd: "/one" },
        { id: "e", at: NOON, command: "git status", cwd: "/two" },
        { id: "f", at: NOON - 1_000, command: "ls" },
        { id: "g", at: NOON + 500, command: "ls" },
      ],
      true
    );
    const plan = await HistoryStore.keepNewestPlan(db);
    expect(plan.plan.map((p) => p.command)).toEqual(["ls"]);
    expect(plan.removable).toBe(1);
    expect(plan.excluded.sameSecond).toEqual({ commands: 2, copies: 3 });
  });

  test("a longer command older than the newest copy blocks it; one recorded after does not", async () => {
    const db = historyFixture(
      [
        { id: "a", at: NOON - 60_000, command: "make" },
        { id: "b", at: NOON, command: "make" },
        { id: "c", at: NOON + 1_000, command: "make install" },
        { id: "d", at: NOON - 60_000, command: "ls" },
        { id: "e", at: NOON, command: "ls" },
        { id: "f", at: NOON - 30_000, command: "ls -la" },
        { id: "g", at: NOON - 60_000, command: "Cargo" },
        { id: "h", at: NOON, command: "Cargo" },
        { id: "i", at: NOON - 30_000, command: "cargo build" },
      ],
      true
    );
    const plan = await HistoryStore.keepNewestPlan(db);
    expect(plan.plan.map((p) => p.command)).toEqual(["make"]);
    // `ls -la` by the cheap byte-prefix check; `cargo build` only by atuin's
    // case-insensitive LIKE, which the plan checks exactly as the delete will.
    expect(plan.excluded.overmatch).toEqual({ commands: 2, copies: 2 });
  });

  test("what it plans, ExactDelete deletes, keeping each newest copy", async () => {
    const db = history([
      { id: "a", at: NOON - 2_000, command: "make", cwd: "/one" },
      { id: "b", at: NOON - 1_000, command: "make", cwd: "/two", hostname: "other:u" },
      { id: "c", at: NOON, command: "make", cwd: "/three" },
      { id: "d", at: NOON - 5_000, command: "ls" },
      { id: "e", at: NOON + 1_000, command: "ls" },
    ]);
    const { plan } = await HistoryStore.keepNewestPlan(db);
    const { results, removedRows } = await ExactDelete.run(
      plan.map((p) => p.command),
      {
        db,
        keepNewest: true,
        newest: new Map(plan.map((p) => [p.command, BigInt(p.newest)])),
        expected: new Map(plan.map((p) => [p.command, p.older])),
      }
    );
    expect(results.every((r) => r.ok)).toBe(true);
    expect(removedRows).toBe(3);
    expect(live(db)).toEqual(["c", "e"]);
  });
});

describe("review scenarios: keep-newest confirmation", () => {
  /** The run options a page builds from a plan. */
  const confirmed = (plan: Awaited<ReturnType<typeof HistoryStore.keepNewestPlan>>["plan"]) => ({
    keepNewest: true,
    newest: new Map(plan.map((p) => [p.command, BigInt(p.newest)])),
    expected: new Map(plan.map((p) => [p.command, p.older])),
    confirmedCopies: new Map(plan.map((p) => [p.command, p.olderCopies])),
  });

  test("an older copy swapped for another (A/B to B/D, same newest, same count) is not deleted", async () => {
    const db = history([
      { id: "a", at: NOON - 60_000, command: "make" },
      { id: "b", at: NOON - 30_000, command: "make" },
      { id: "n", at: NOON, command: "make" },
    ]);
    const { plan } = await HistoryStore.keepNewestPlan(db);
    // A sync tombstones A and brings in D, also older than the newest.
    db.run(sql`update history set deleted_at = 1 where id = 'a'`);
    db.run(sql`insert into history (id, timestamp, duration, exit, command, cwd, session, hostname, author_kind)
               values ('d', ${BigInt(NOON - 45_000) * 1_000_000n}, 1, 0, 'make', '/d', 's', 'box:u', 1)`);
    const { results } = await ExactDelete.run(["make"], { db, ...confirmed(plan) });
    expect(results[0]).toMatchObject({ ok: false, scopeChanged: true });
    expect(live(db)).toEqual(["b", "d", "n"]);
  });

  test("expected is the older-copy count: two older copies in separate seconds and the newest remove exactly two", async () => {
    const db = history([
      { id: "a", at: NOON - 2_000, command: "make" },
      { id: "b", at: NOON - 1_000, command: "make" },
      { id: "n", at: NOON, command: "make" },
    ]);
    const { plan } = await HistoryStore.keepNewestPlan(db);
    expect(plan[0]?.older).toBe(2);
    const { results, removedRows } = await ExactDelete.run(["make"], { db, ...confirmed(plan) });
    expect(results[0]).toMatchObject({ ok: true, removed: 2 });
    expect(removedRows).toBe(2);
    expect(live(db)).toEqual(["n"]);
  });

  test("the preview's work cap counts scope checks, accepted or not", async () => {
    // Each `cmdN` is blocked only by a case variant `CMDN …`, which the cheap
    // byte-prefix check cannot see: every one needs the full scope check.
    const rows: FixtureRow[] = [];
    for (let i = 0; i < 6; i++) {
      rows.push({ id: `o${i}`, at: NOON - 60_000, command: `cmd${i}` });
      rows.push({ id: `n${i}`, at: NOON, command: `cmd${i}` });
      rows.push({ id: `v${i}`, at: NOON - 30_000, command: `CMD${i} --x` });
    }
    const db = historyFixture(rows, true);
    const scope = spyOn(ExactDelete, "scope");
    try {
      const plan = await HistoryStore.keepNewestPlan(db, { max: 2 });
      expect(scope).toHaveBeenCalledTimes(2);
      expect(plan.plan).toEqual([]);
      expect(plan.excluded.overmatch.commands).toBe(2);
      expect(plan.unchecked).toBe(4);
      expect(plan.next).toBe("cmd1");
    } finally {
      scope.mockRestore();
    }
  });
});

describe("review round 2: keep-newest", () => {
  test("a copy tied with the newest that arrives during atuin's preview refuses the command", async () => {
    const db = history([
      { id: "a", at: NOON - 60_000, command: "make" },
      { id: "n", at: NOON, command: "make", cwd: "/one" },
    ]);
    const tie = spyOn(AtuinCli, "previewDeleteIds").mockImplementation(async (rule) => {
      db.run(sql`insert into history (id, timestamp, duration, exit, command, cwd, session, hostname, author_kind)
                 values ('t', ${BigInt(NOON) * 1_000_000n}, 1, 0, 'make', '/two', 's', 'box:u', 1)`);
      return db
        .all<{ id: string }>(sql`select id from history where deleted_at is null and command = 'make' and timestamp < ${atuinBeforeNs(rule.before!)}`)
        .map((r) => r.id);
    });
    spies.push(tie);
    const { results } = await ExactDelete.run(["make"], { db, keepNewest: true });
    expect(results[0]?.ok).toBe(false);
    expect(results[0]?.message).toMatch(/share the newest/);
    expect(live(db)).toEqual(["a", "n", "t"]);
  });
});

describe("review round 2: keep-newest previews advance", () => {
  /** Repeated commands `cmd0..` each blocked by a case variant, then a deletable `z`. */
  function blockedThenZ(blocked: number): HistoryDb {
    const rows: FixtureRow[] = [];
    for (let i = 0; i < blocked; i++) {
      rows.push({ id: `o${i}`, at: NOON - 60_000, command: `cmd${i}` });
      rows.push({ id: `n${i}`, at: NOON, command: `cmd${i}` });
      rows.push({ id: `v${i}`, at: NOON - 30_000, command: `CMD${i} --x` });
    }
    rows.push({ id: "zo", at: NOON - 60_000, command: "z" }, { id: "zn", at: NOON, command: "z" });
    return historyFixture(rows, true);
  }

  test("a preview stopped by the cap continues after the last command it checked", async () => {
    const db = blockedThenZ(3);
    const first = await HistoryStore.keepNewestPlan(db, { max: 2 });
    expect(first.plan).toEqual([]);
    expect(first.next).toBe("cmd1");
    expect(first.unchecked).toBe(2);
    const second = await HistoryStore.keepNewestPlan(db, { max: 2, after: first.next! });
    expect(second.plan.map((p) => p.command)).toEqual(["z"]);
    expect(second.next).toBeNull();
    expect(second.unchecked).toBe(0);
  });

  test("the cheap checks are bounded too: a preview examines at most `examine` repeated commands", async () => {
    const rows: FixtureRow[] = [];
    for (let i = 0; i < 5; i++) {
      // Each tied with its own newest: excluded by the cheap check alone.
      rows.push({ id: `a${i}`, at: NOON, command: `c${i}`, cwd: "/one" });
      rows.push({ id: `b${i}`, at: NOON, command: `c${i}`, cwd: "/two" });
    }
    const db = historyFixture(rows, true);
    const plan = await HistoryStore.keepNewestPlan(db, { examine: 3 });
    expect(plan.excluded.sameSecond.commands).toBe(3);
    expect(plan.next).toBe("c2");
    expect(plan.unchecked).toBe(2);
  });
});
