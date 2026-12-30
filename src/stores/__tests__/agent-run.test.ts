import { describe, expect, spyOn, test } from "bun:test";
import { sql } from "drizzle-orm";
import { HistoryStore } from "../history-store";
import { AtuinCli, type SearchRule } from "../../services/atuin-cli";
import { agentPredicate } from "../insights-store";
import { ExactDelete } from "../../services/exact-delete";
import { fakeAtuin } from "../../services/__tests__/fake-atuin";
import { historyFixture, type FixtureRow } from "./history-fixture";
import type { HistoryDb } from "../history-query";

const T0 = Date.UTC(2026, 0, 1);
const HUMAN = 1;
const AGENT = 2;

/**
 * Agent-only, human-only and mixed commands. `cargo build` was run by an
 * agent and typed by the owner too, so deleting it by text would take the
 * owner's copy: it must never be offered.
 */
const ROWS: FixtureRow[] = [
  // Agent-only: every live copy is an agent's.
  { id: "a1", at: T0 + 1, command: "rg -n TODO src", authorKind: AGENT, author: "claude-code" },
  { id: "a2", at: T0 + 2, command: "rg -n TODO src", authorKind: AGENT, author: "claude-code" },
  { id: "a3", at: T0 + 3, command: "bun test --watch", authorKind: AGENT, author: "codex" },
  // No kind (an older client), but a known agent name: an agent's, as Insights decides.
  { id: "a4", at: T0 + 4, command: "git log --oneline -5", authorKind: null, author: "claude-code" },
  // Human-only.
  { id: "h1", at: T0 + 5, command: "vim notes.md", authorKind: HUMAN },
  { id: "h2", at: T0 + 6, command: "htop", authorKind: HUMAN },
  // Mixed: an agent and the owner both ran it.
  { id: "m1", at: T0 + 7, command: "cargo build", authorKind: AGENT, author: "claude-code" },
  { id: "m2", at: T0 + 8, command: "cargo build", authorKind: HUMAN },
  // Mixed only through a deleted copy: a deleted human copy does not count.
  { id: "d1", at: T0 + 9, command: "make lint", authorKind: AGENT, author: "claude-code" },
  { id: "d2", at: T0 + 10, command: "make lint", authorKind: HUMAN, deleted: true },
];

/** The fixture with atuin's command index, as a real history.db has it. */
function history(rows: FixtureRow[] = ROWS): HistoryDb {
  const db = historyFixture(rows, true);
  db.run(sql`create index idx_history_command_timestamp on history(command, timestamp)`);
  return db;
}

const countOf = async (db: HistoryDb, id: string) =>
  (await HistoryStore.categorise(db)).categories.find((c) => c.id === id)?.count;

describe("the Agent-run category", () => {
  test("counts the live rows of agent-only commands", async () => {
    // a1, a2, a3, a4 and d1; not the mixed cargo build, not the humans'.
    expect(await countOf(history(), "agent-run")).toBe(5);
  });

  test("each category counts its own rule's rows, overlaps included and reported", async () => {
    const db = history();
    const result = await HistoryStore.categorise(db);
    expect(result.total).toBe(9);
    // Every count is what its rule matches on its own: what its sample shows
    // and its purge reaches, whatever an earlier category also claims.
    const categories = HistoryStore.categories(db);
    const rows = (where: string) =>
      db.all<{ n: number }>(sql.raw(`select count(*) as n from history where deleted_at is null and ${where}`))[0]?.n ?? 0;
    categories.forEach((c, i) => {
      const counted = result.categories.find((r) => r.id === c.id)!;
      expect(counted.count).toBe(rows(`coalesce((${c.predicate}), 0)`));
      // Overlap: its rows that an earlier category also matches, exactly.
      const earlier = categories.slice(0, i).map((e) => `coalesce((${e.predicate}), 0)`);
      expect([c.id, counted.overlap]).toEqual([
        c.id,
        earlier.length === 0 ? 0 : rows(`coalesce((${c.predicate}), 0) and (${earlier.join(" or ")})`),
      ]);
    });
    // Agent-run's mixed duplicate (make lint, a live agent copy and a deleted
    // human one) is not a duplicate; the bar adds up to the history either way.
    const firstClaims = result.categories.reduce((n, c) => n + c.count - c.overlap, 0);
    expect(firstClaims + result.remaining).toBe(result.total);
  });

  test("remaining is the rows no category matches", async () => {
    const db = history();
    const result = await HistoryStore.categorise(db);
    const matchedAny = HistoryStore.categories(db)
      .map((c) => `(${c.predicate})`)
      .join(" or ");
    const [none] = db.all<{ n: number }>(
      sql.raw(`select count(*) as n from history where deleted_at is null and not coalesce(${matchedAny}, 0)`)
    );
    expect(result.remaining).toBe(none?.n ?? 0);
  });

  test("commandsIn offers agent-only commands and never a mixed one", async () => {
    const { commands, distinct } = await HistoryStore.commandsIn("agent-run", 100, history());
    expect([...commands].sort()).toEqual(["bun test --watch", "git log --oneline -5", "make lint", "rg -n TODO src"]);
    expect(commands).not.toContain("cargo build");
    expect(distinct).toBe(4);
  });

  test("commandsIn leaves out an agent-only command a longer one would be deleted with", async () => {
    const db = history([
      ...ROWS,
      { id: "a5", at: T0 + 11, command: "rg -n TODO src --hidden", authorKind: AGENT, author: "claude-code" },
    ]);
    const { commands } = await HistoryStore.commandsIn("agent-run", 100, db);
    expect(commands).not.toContain("rg -n TODO src");
    expect(commands).toContain("rg -n TODO src --hidden");
  });

  test("works on a history.db with `author` but no `author_kind`, by name", async () => {
    const db = history();
    db.run(sql`alter table history drop column author_kind`);
    // By name alone: the owner's rows have no author, so cargo build still
    // has a human copy and stays out.
    const { commands } = await HistoryStore.commandsIn("agent-run", 100, db);
    expect(commands).toContain("rg -n TODO src");
    expect(commands).not.toContain("cargo build");
    expect(commands).not.toContain("htop");
  });

  test("is hidden when the history.db has neither author column", async () => {
    const db = historyFixture(
      [{ id: "x", at: T0, command: "ls" }],
      false
    );
    expect(HistoryStore.categories(db).map((c) => c.id)).not.toContain("agent-run");
    expect((await HistoryStore.categorise(db)).categories.map((c) => c.id)).not.toContain("agent-run");
    await expect(HistoryStore.commandsIn("agent-run", 10, db)).rejects.toThrow(/Unknown category/);
  });

  test("its predicate runs its subquery once, over the command index", () => {
    const db = history();
    const predicate = HistoryStore.category("agent-run", db).predicate;
    const plan = db
      .all<{ detail: string }>(sql.raw(`explain query plan select count(*) from history where deleted_at is null and ${predicate}`))
      .map((r) => r.detail)
      .join("\n");
    // A LIST subquery is evaluated once per statement; a CORRELATED one
    // would run per row and make the count quadratic.
    expect(plan).toContain("LIST SUBQUERY");
    expect(plan).not.toContain("CORRELATED");
    expect(plan).toContain("idx_history_command_timestamp");
  });
});

describe("deleting Agent-run commands", () => {
  test("a command the owner typed after it was listed is refused at delete time, every copy kept", async () => {
    const db = history();
    const { commands } = await HistoryStore.commandsIn("agent-run", 100, db);
    expect(commands).toContain("rg -n TODO src");
    // Typed by the owner between the listing and the delete.
    db.run(sql`insert into history (id, timestamp, duration, exit, command, cwd, session, hostname, author_kind)
               values ('late', 99, 1, 0, 'rg -n TODO src', '/', 's', 'box:u', 1)`);
    const deleteMatching = spyOn(AtuinCli, "deleteMatching");
    const previewIds = spyOn(AtuinCli, "previewDeleteIds").mockResolvedValue([]);
    try {
      const { results } = await ExactDelete.run(["rg -n TODO src"], {
        db,
        everyCopy: HistoryStore.category("agent-run", db).copyPredicate,
      });
      expect(results[0]).toMatchObject({ ok: false });
      expect(results[0]?.message).toMatch(/not agent-run|typed/i);
      expect(deleteMatching).not.toHaveBeenCalled();
    } finally {
      deleteMatching.mockRestore();
      previewIds.mockRestore();
    }
    const live = db.all<{ n: number }>(sql`select count(*) as n from history where deleted_at is null and command = 'rg -n TODO src'`);
    expect(live[0]?.n).toBe(3);
  });

  test("the category carries the per-copy rule the delete checks", () => {
    expect(HistoryStore.category("agent-run", history()).copyPredicate).toContain("author_kind");
    expect(HistoryStore.category("multiline", history()).copyPredicate).toBeUndefined();
  });
});

describe("review scenarios: everyCopy against the real delete", () => {
  test("a human copy of B added while A is being deleted: A goes, B is refused and every copy stays", async () => {
    const db = history([
      { id: "a1", at: T0 + 1, command: "cmd-a", authorKind: AGENT, author: "claude-code" },
      { id: "b1", at: T0 + 2, command: "cmd-b", authorKind: AGENT, author: "claude-code" },
    ]);
    const spies = fakeAtuin(db);
    // atuin's prefix delete, and deleting A is when the owner types B.
    const during = spyOn(AtuinCli, "deleteMatching").mockImplementation(async (rule) => {
      db.run(sql`update history set deleted_at = 1 where deleted_at is null and command like ${`${rule.query}%`}`);
      const res = { ok: true, stdout: "", stderr: "", exitCode: 0 };
      if (rule.query === "cmd-a") {
        db.run(sql`insert into history (id, timestamp, duration, exit, command, cwd, session, hostname, author_kind)
                   values ('b-human', 99, 1, 0, 'cmd-b', '/', 's', 'box:u', 1)`);
      }
      return res;
    });
    try {
      const { results } = await ExactDelete.run(["cmd-a", "cmd-b"], {
        db,
        everyCopy: HistoryStore.category("agent-run", db).copyPredicate,
      });
      expect(results[0]).toMatchObject({ command: "cmd-a", ok: true, removed: 1 });
      expect(results[1]).toMatchObject({ command: "cmd-b", ok: false, removed: 0 });
    } finally {
      during.mockRestore();
      for (const s of spies) s.mockRestore();
    }
    const left = db.all<{ id: string }>(sql`select id from history where deleted_at is null order by id`).map((r) => r.id);
    expect(left).toEqual(["b-human", "b1"]);
  });

  test("a copy with NULL author_kind and no author counts as human, never NULL", async () => {
    const db = history([
      { id: "a1", at: T0 + 1, command: "cmd-a", authorKind: AGENT, author: "claude-code" },
      { id: "a2", at: T0 + 2, command: "cmd-a", authorKind: null },
    ]);
    const rule = HistoryStore.category("agent-run", db).copyPredicate!;
    const [row] = db.all<{ v: number | null }>(sql.raw(`select ${rule} as v from history where id = 'a2'`));
    expect(row?.v).toBe(0);
    expect((await HistoryStore.commandsIn("agent-run", 10, db)).commands).not.toContain("cmd-a");
    const spies = fakeAtuin(db);
    try {
      const { results } = await ExactDelete.run(["cmd-a"], { db, everyCopy: rule });
      expect(results[0]?.ok).toBe(false);
    } finally {
      for (const s of spies) s.mockRestore();
    }
  });
});

describe("review round 2: atuin's own author filter", () => {
  test("the delete asks atuin for agent copies only, so a human copy typed during it survives", async () => {
    const db = history([{ id: "a1", at: T0 + 1, command: "cmd-a", authorKind: AGENT, author: "claude-code" }]);
    const spies = fakeAtuin(db);
    const rules: Array<string[] | undefined> = [];
    // atuin repeats its search while deleting; the owner types cmd-a then.
    const during = spyOn(AtuinCli, "deleteMatching").mockImplementation(async (rule) => {
      rules.push(rule.author);
      db.run(sql`insert into history (id, timestamp, duration, exit, command, cwd, session, hostname, author_kind)
                 values ('h', 99, 1, 0, 'cmd-a', '/', 's', 'box:u', 1)`);
      const agent = rule.author?.includes("$all-agent") ? sql`and ${sql.raw(agentPredicate("kind"))}` : sql``;
      db.run(sql`update history set deleted_at = 1 where deleted_at is null and command like ${`${rule.query}%`} ${agent}`);
      return { ok: true, stdout: "", stderr: "", exitCode: 0 };
    });
    try {
      const category = HistoryStore.category("agent-run", db);
      const { results } = await ExactDelete.run(["cmd-a"], {
        db,
        everyCopy: category.copyPredicate,
        atuinAuthor: category.atuinAuthor,
      });
      expect(results[0]).toMatchObject({ ok: true, removed: 1 });
    } finally {
      during.mockRestore();
      for (const s of spies) s.mockRestore();
    }
    expect(rules).toEqual([["$all-agent"]]);
    const left = db.all<{ id: string }>(sql`select id from history where deleted_at is null`).map((r) => r.id);
    expect(left).toEqual(["h"]);
  });

  test("atuin's id preview carries the same author filter", async () => {
    const db = history([{ id: "a1", at: T0 + 1, command: "cmd-a", authorKind: AGENT, author: "claude-code" }]);
    const spies = fakeAtuin(db);
    try {
      await ExactDelete.run(["cmd-a"], { db, everyCopy: "1", atuinAuthor: "$all-agent" });
      const previewIds = spies[0] as unknown as { mock: { calls: Array<[SearchRule]> } };
      expect(previewIds.mock.calls[0]?.[0].author).toEqual(["$all-agent"]);
    } finally {
      for (const s of spies) s.mockRestore();
    }
  });
});
