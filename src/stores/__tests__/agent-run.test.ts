import { describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { HistoryStore } from "../history-store";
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

  test("the counts still add up to the history", async () => {
    const result = await HistoryStore.categorise(history());
    const sum = result.categories.reduce((n, c) => n + c.count, 0) + result.remaining;
    expect(sum).toBe(result.total);
    expect(result.total).toBe(9);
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
