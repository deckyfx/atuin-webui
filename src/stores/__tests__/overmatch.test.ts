import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The guard in front of every exact-command delete.
 *
 * atuin deletes by prefix query, `command LIKE '<query with * as %>%'`, with
 * no ESCAPE: case-insensitive for ASCII, and `_`, `%`, `*` are wildcards. The
 * guard must count every row that predicate reaches besides the exact
 * command, or a delete removes history nobody previewed -- on every synced
 * machine. These are the rows the previous guard missed.
 */
let HistoryStore: typeof import("../history-store").HistoryStore;
const saved = Bun.env.ATUIN_CLIENT_DATA_DIR;
let scratch = "";

beforeAll(async () => {
  scratch = mkdtempSync(join(tmpdir(), "overmatch-test-"));
  const dataDir = join(scratch, "atuin");
  mkdirSync(dataDir, { recursive: true });
  const db = new Database(join(dataDir, "history.db"));
  db.run(`CREATE TABLE history (
    id TEXT PRIMARY KEY, timestamp INTEGER NOT NULL, duration INTEGER NOT NULL,
    exit INTEGER NOT NULL, command TEXT NOT NULL, cwd TEXT NOT NULL,
    session TEXT NOT NULL, hostname TEXT NOT NULL, deleted_at INTEGER)`);
  const insert = db.prepare(
    "INSERT INTO history VALUES (?, 1, 1, 0, ?, '/', 's', 'h:u', ?)"
  );
  const rows: Array<[string, number | null]> = [
    ["git", null],
    ["GIT", null], // same length, different case
    ["git status", null],
    ["a_b", null],
    ["axb", null], // reached from "a_b" through `_`
    ["ls *.txt", null],
    ["ls foo.txt", null], // reached from "ls *.txt" through `*`
    ["50%", null],
    ["50 percent", null], // reached from "50%" through `%`
    ["unique-command", null],
    ["unique-command-but-deleted", 123], // deleted rows never count
    ["cd /tmp", null],
    ["CD /tmp", null], // blocks "cd /tmp" (and vice versa) under atuin's LIKE
    ["cd /safe", null],
  ];
  rows.forEach(([command, deletedAt], i) => insert.run(String(i), command, deletedAt));
  db.close();

  // Before the import: the history handle is opened lazily from this path.
  Bun.env.ATUIN_CLIENT_DATA_DIR = dataDir;
  ({ HistoryStore } = await import("../history-store"));
});

afterAll(() => {
  if (saved === undefined) delete Bun.env.ATUIN_CLIENT_DATA_DIR;
  else Bun.env.ATUIN_CLIENT_DATA_DIR = saved;
  rmSync(scratch, { recursive: true, force: true });
});

describe("overmatchesFor counts everything atuin's prefix delete would reach", () => {
  test.each([
    ["git", 2], // GIT (case) and git status (prefix)
    ["a_b", 1], // axb, through `_`
    ["ls *.txt", 1], // ls foo.txt, through `*`
    ["50%", 1], // 50 percent, through `%`
  ])("%s overmatches %d other row(s)", async (command, expected) => {
    expect(await HistoryStore.overmatchesFor(command)).toBe(expected);
  });

  test("an exact command with nothing else in reach is safe", async () => {
    // The deleted extension does not count: atuin skips deleted rows too.
    expect(await HistoryStore.overmatchesFor("unique-command")).toBe(0);
  });
});

describe("commandsIn offers only what the guard will let through", () => {
  test("case variants that block each other are left out, the safe command is kept", async () => {
    // With the old, narrower filter both cd /tmp spellings headed the page
    // and were then refused, so a purge stopping on "nothing deleted" never
    // reached cd /safe.
    const { commands } = await HistoryStore.commandsIn("cd");
    expect(commands).toEqual(["cd /safe"]);
  });
});
