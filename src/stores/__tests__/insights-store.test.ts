import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import * as historySchema from "../../db/history-schema";
import { AuthorSplitUnavailableError, firstShellWord, InsightsStore, type HistoryDb } from "../insights-store";
import { ZoneClock } from "../../lib/zone-clock";

/**
 * In-memory fixtures shaped like atuin's own migrations
 * (crates/atuin-client/migrations): the 2021 base table plus deleted_at, and
 * optionally the 2026 author/intent, shell and author_kind columns. Each
 * schema generation is a real deployment state the dashboard must handle.
 */
type Generation = "legacy" | "author" | "author_kind";

interface Row {
  at: string;
  command?: string;
  exit?: number;
  duration?: number;
  session?: string;
  hostname?: string;
  deleted?: boolean;
  author?: string | null;
  authorKind?: number | null;
}

function fixture(generation: Generation, rows: Row[]): HistoryDb {
  const sqlite = new Database(":memory:");
  sqlite.run(`create table history (
    id text primary key, timestamp integer not null, duration integer not null,
    exit integer not null, command text not null, cwd text not null,
    session text not null, hostname text not null, deleted_at integer
  )`);
  if (generation !== "legacy") {
    sqlite.run("alter table history add column author text");
    sqlite.run("alter table history add column intent text");
    sqlite.run("alter table history add column shell text");
  }
  if (generation === "author_kind") {
    sqlite.run("alter table history add column author_kind integer");
  }

  rows.forEach((r, i) => {
    // BigInt: a nanosecond epoch is past 2^53, and binding it as a double
    // would shift it by up to a few hundred nanoseconds.
    const ns = BigInt(Date.parse(r.at)) * 1_000_000n;
    const base = [
      `id${i}`,
      ns,
      r.duration ?? 1_000_000_000,
      r.exit ?? 0,
      r.command ?? "ls",
      "/tmp",
      r.session ?? "s1",
      r.hostname ?? "box:me",
      r.deleted ? 1 : null,
    ] as const;
    if (generation === "legacy") {
      sqlite.query("insert into history values (?,?,?,?,?,?,?,?,?)").run(...base);
    } else if (generation === "author") {
      sqlite
        .query("insert into history values (?,?,?,?,?,?,?,?,?,?,null,null)")
        .run(...base, r.author ?? null);
    } else {
      sqlite
        .query("insert into history values (?,?,?,?,?,?,?,?,?,?,null,null,?)")
        .run(...base, r.author ?? null, r.authorKind ?? null);
    }
  });
  return drizzle(sqlite, { schema: historySchema });
}

const NOW = Date.parse("2026-07-20T12:00:00Z");

describe("ZoneClock", () => {
  test("follows DST rather than applying one fixed offset", () => {
    const ny = new ZoneClock("America/New_York");
    // 14:30Z in January is EST (-5); 13:30Z in July is EDT (-4). Both are
    // 09:30 on the wall clock — a fixed offset would split them.
    expect(ny.parts(Date.parse("2026-01-15T14:30:00Z"))).toEqual({
      date: "2026-01-15",
      weekday: 4,
      hour: 9,
    });
    expect(ny.parts(Date.parse("2026-07-15T13:30:00Z"))).toEqual({
      date: "2026-07-15",
      weekday: 3,
      hour: 9,
    });
  });

  test("resolves a transition day slot by slot", () => {
    const ny = new ZoneClock("America/New_York");
    // 2026-03-08: clocks jump 02:00 → 03:00 local (07:00Z).
    expect(ny.parts(Date.parse("2026-03-08T06:45:00Z")).hour).toBe(1);
    expect(ny.parts(Date.parse("2026-03-08T07:00:00Z")).hour).toBe(3);
  });

  test("handles a half-hour offset", () => {
    expect(new ZoneClock("Asia/Kolkata").parts(Date.parse("2026-01-15T03:45:00Z")).hour).toBe(9);
  });

  test("recent dates end today in the zone, not in UTC", () => {
    // 12:00Z on the 20th is already the 21st in Kiritimati (+14).
    const dates = new ZoneClock("Pacific/Kiritimati").recentDates(NOW, 3);
    expect(dates).toEqual(["2026-07-19", "2026-07-20", "2026-07-21"]);
  });
});

describe("InsightsStore on a legacy history (no author columns)", () => {
  const db = fixture("legacy", [
    { at: "2026-01-15T14:30:00Z", session: "s1", exit: 0, duration: 2_000_000_000, command: "git status" },
    { at: "2026-07-15T13:30:00Z", session: "s1", exit: 1, duration: -1, command: "git push" },
    { at: "2026-07-15T13:40:00Z", session: "s2", exit: -1, duration: 3_000_000_000, command: "make" },
    { at: "2026-07-16T02:00:00Z", session: "s2", exit: 127, command: " gti status" },
    // Deleted rows never count.
    { at: "2026-07-16T03:00:00Z", deleted: true, exit: 1, command: "rm -rf /" },
    // Future-dated (clock skew): counted, but never "last seen".
    { at: "2027-01-01T00:00:00Z", session: "s3", command: "ls" },
  ]);

  test("there is no author split to offer", () => {
    expect(InsightsStore.agentBasis(db)).toBeNull();
    expect(InsightsStore.authorSplit(db)).toEqual({ basis: null, total: 5, agent: 0, human: 5 });
    expect(() => InsightsStore.timePatterns("UTC", "agent", db, NOW)).toThrow(
      AuthorSplitUnavailableError
    );
  });

  test("buckets by the caller's zone, across DST", () => {
    const p = InsightsStore.timePatterns("America/New_York", "all", db, NOW);
    // Both 09:30 local commands (one EST, one EDT) plus the 09:40 one.
    expect(p.hourly[9]).toBe(3);
    // 02:00Z on the 16th is 22:00 on the 15th in New York.
    expect(p.hourly[22]).toBe(1);
    expect(p.weekday[3]).toBe(3); // Wednesday 2026-07-15: 09:30, 09:40, 22:00
    // Thursday: 2026-01-15, plus the future row (2026-12-31 19:00 locally).
    expect(p.weekday[4]).toBe(2);
    expect(p.heatmap[3]![9]).toBe(2);
    expect(p.hourly.reduce((a, b) => a + b, 0)).toBe(5);
  });

  test("KPIs", () => {
    const { kpis } = InsightsStore.timePatterns("America/New_York", "all", db, NOW);
    expect(kpis.total).toBe(5);
    expect(kpis.unique).toBe(5);
    expect(kpis.sessions).toBe(3);
    // Durations of -1 are unknown and left out of the sum (2 + 3 + 1 + 1).
    expect(kpis.secondsInCommands).toBe(7);
    expect(kpis.timedCommands).toBe(4);
    expect(kpis.firstSeenMs).toBe(Date.parse("2026-01-15T14:30:00Z"));
    expect(kpis.lastSeenMs).toBe(Date.parse("2026-07-16T02:00:00Z"));
    expect(kpis.busiestDay).toEqual({ date: "2026-07-15", count: 3 });
    expect(kpis.busiestHour).toEqual({ hour: 9, count: 3 });
  });

  test("failures exclude the -1 sentinel and land on local dates", () => {
    const f = InsightsStore.failures("America/New_York", "all", db, NOW);
    expect(f.overall).toEqual({ total: 5, known: 4, succeeded: 2, failed: 2, unknown: 1 });
    expect(f.daily).toHaveLength(30);
    expect(f.daily.at(-1)?.date).toBe("2026-07-20");
    const d15 = f.daily.find((d) => d.date === "2026-07-15");
    // git push (1), make (-1: unknown), gti (127, which is 22:00 on the 15th locally).
    expect(d15).toEqual({ date: "2026-07-15", total: 3, known: 2, failed: 2 });
    expect(f.daily.find((d) => d.date === "2026-07-16")?.total).toBe(0);
    expect(f.byFirstWord).toEqual([
      { label: "git", failed: 1, known: 2 },
      { label: "gti", failed: 1, known: 1 },
    ]);
    expect(f.byCommand.map((c) => c.label)).toEqual([" gti status", "git push"]);
  });

  test("top commands normalise with the config's [stats]", async () => {
    const r = await InsightsStore.topCommands(
      "all",
      10,
      db,
      '[stats]\nignored_commands = ["make"]\ncommon_subcommands = ["git"]\n'
    );
    expect(r.settings.source).toBe("config");
    expect(r.total).toBe(4);
    expect(r.top).toEqual([
      { command: "git push", count: 1 },
      { command: "git status", count: 1 },
      { command: "gti", count: 1 },
      { command: "ls", count: 1 },
    ]);
  });

  test("an empty history yields zeros, not NaN or a throw", () => {
    const empty = fixture("legacy", []);
    const p = InsightsStore.timePatterns("UTC", "all", empty, NOW);
    expect(p.kpis.total).toBe(0);
    expect(p.kpis.firstSeenMs).toBeNull();
    expect(p.kpis.busiestDay).toBeNull();
    expect(p.kpis.busiestHour).toBeNull();
    expect(InsightsStore.failures("UTC", "all", empty, NOW).overall.known).toBe(0);
  });
});

describe("InsightsStore human/agent split", () => {
  const rows: Row[] = [
    // Stated agent.
    { at: "2026-07-15T10:00:00Z", authorKind: 2, author: "claude-code", exit: 1 },
    // Stated human wins over an agent-looking name.
    { at: "2026-07-15T10:05:00Z", authorKind: 1, author: "claude-code" },
    // No kind: a known agent name decides.
    { at: "2026-07-15T10:10:00Z", authorKind: null, author: "codex", hostname: "box:me" },
    // No author at all: human.
    { at: "2026-07-15T10:15:00Z", authorKind: null, author: null },
    // Colonless hostname that is itself an agent name: the author only
    // defaulted to it, so human (upstream's colonless_agent_hostname test).
    { at: "2026-07-15T10:20:00Z", authorKind: null, author: "pi", hostname: "pi" },
    // A kind from a newer atuin falls through to the name.
    { at: "2026-07-15T10:25:00Z", authorKind: 7, author: "claude-code", hostname: "box:me" },
  ];

  test("with author_kind, mirrors atuin's is_agent", () => {
    const db = fixture("author_kind", rows);
    expect(InsightsStore.agentBasis(db)).toBe("kind");
    expect(InsightsStore.authorSplit(db)).toEqual({ basis: "kind", total: 6, agent: 3, human: 3 });

    const agent = InsightsStore.timePatterns("UTC", "agent", db, NOW);
    const human = InsightsStore.timePatterns("UTC", "human", db, NOW);
    expect(agent.kpis.total).toBe(3);
    expect(human.kpis.total).toBe(3);
    expect(InsightsStore.failures("UTC", "agent", db, NOW).overall.failed).toBe(1);
    expect(InsightsStore.failures("UTC", "human", db, NOW).overall.failed).toBe(0);
  });

  test("with author but no author_kind, classifies by name", () => {
    const db = fixture("author", rows);
    expect(InsightsStore.agentBasis(db)).toBe("name");
    // Without the kind column, row 2 (claude-code) counts as an agent too.
    expect(InsightsStore.authorSplit(db)).toEqual({ basis: "name", total: 6, agent: 4, human: 2 });
  });
});

describe("InsightsStore edge rows", () => {
  test("a pre-1970 row lands in its own hour, not the next slot", () => {
    const db = fixture("legacy", [{ at: "1969-12-31T23:59:59.999Z" }]);
    const p = InsightsStore.timePatterns("UTC", "all", db, NOW);
    expect(p.hourly[23]).toBe(1);
    expect(p.hourly[0]).toBe(0);
    expect(p.kpis.busiestDay?.date).toBe("1969-12-31");
  });

  test("a row near the oldest nanosecond timestamp keeps an integer slot", () => {
    // -9,223,372,036,854,000,000 ns: shifting it down before dividing would
    // pass SQLite's integer range and turn the slot into a REAL.
    const db = fixture("legacy", [{ at: new Date(-9_223_372_036_854).toISOString() }]);
    const p = InsightsStore.timePatterns("UTC", "all", db, NOW);
    expect(p.hourly[0]).toBe(1);
    expect(p.hourly[23]).toBe(0);
    expect(p.kpis.busiestDay?.date).toBe("1677-09-21");
  });

  test("a pre-1970 row exactly on a slot boundary stays in that slot", () => {
    // An hour boundary too, so a slot one too low would show as hour 22.
    const db = fixture("legacy", [{ at: "1969-12-31T23:00:00.000Z" }]);
    const p = InsightsStore.timePatterns("UTC", "all", db, NOW);
    expect(p.hourly[23]).toBe(1);
    expect(p.hourly[22]).toBe(0);
    expect(p.kpis.busiestDay?.date).toBe("1969-12-31");
  });

  test("failing programs split on tabs and newlines as well as spaces", () => {
    const db = fixture("legacy", [
      { at: "2026-07-19T10:00:00Z", exit: 1, command: "git status" },
      { at: "2026-07-19T10:01:00Z", exit: 1, command: "git\tpush" },
      { at: "2026-07-19T10:02:00Z", exit: 2, command: "make\nmake install" },
    ]);
    const f = InsightsStore.failures("UTC", "all", db, NOW);
    expect(f.byFirstWord).toEqual([
      { label: "git", failed: 2, known: 2 },
      { label: "make", failed: 1, known: 1 },
    ]);
    // The full text is kept per command.
    expect(f.byCommand.map((c) => c.label)).toContain("git\tpush");
  });

  test("failing programs end at an unquoted control operator", () => {
    const db = fixture("legacy", [
      { at: "2026-07-19T10:00:00Z", exit: 1, command: "false;false" },
      { at: "2026-07-19T10:01:00Z", exit: 1, command: "false; false" },
      { at: "2026-07-19T10:02:00Z", exit: 1, command: "false&&true" },
      { at: "2026-07-19T10:03:00Z", exit: 1, command: "false|cat" },
      { at: "2026-07-19T10:04:00Z", exit: 1, command: "false>out" },
      // Quoted, escaped or substituted, an operator is part of the word.
      { at: "2026-07-19T10:05:00Z", exit: 1, command: "'a;b' x" },
      { at: "2026-07-19T10:06:00Z", exit: 1, command: "a\\;b x" },
      { at: "2026-07-19T10:07:00Z", exit: 1, command: "$(a;b)c x" },
      // A leading operator is kept, so no program is labelled "".
      { at: "2026-07-19T10:08:00Z", exit: 1, command: "(cd src; make)" },
    ]);
    const f = InsightsStore.failures("UTC", "all", db, NOW);
    expect(f.byFirstWord).toEqual([
      { label: "false", failed: 5, known: 5 },
      { label: "$(a;b)c", failed: 1, known: 1 },
      { label: "'a;b'", failed: 1, known: 1 },
      { label: "(cd", failed: 1, known: 1 },
      { label: "a\\;b", failed: 1, known: 1 },
    ]);
  });

  test("a `#` inside a parameter expansion is text, not a comment", () => {
    expect(firstShellWord("$(printf '%s' ${unset:- #}) arg")).toBe("$(printf '%s' ${unset:- #})");
    expect(firstShellWord("$(echo ${x#prefix}) arg")).toBe("$(echo ${x#prefix})");
    // `$$` is one expansion; its second `$` does not open `${`.
    expect(firstShellWord("$(echo $${name) arg")).toBe("$(echo $${name)");
    // A backtick substitution inside the expansion hides its own braces.
    expect(firstShellWord("$(echo ${x:-(`printf }`)}) tail")).toBe("$(echo ${x:-(`printf }`)})");
  });

  test("a `)` in a comment inside a substitution does not close it", () => {
    const db = fixture("legacy", [
      // bash reads both as one substitution ending at the second `)`.
      { at: "2026-07-19T10:00:00Z", exit: 1, command: "$(printf x # )\n) arg" },
      { at: "2026-07-19T10:01:00Z", exit: 1, command: "$(printf y # )\n) arg" },
      // Inside a word, after `$` or quoted, `#` is literal and starts nothing.
      { at: "2026-07-19T10:02:00Z", exit: 1, command: "$(echo a#)b x" },
      { at: "2026-07-19T10:03:00Z", exit: 1, command: "$(echo $#)c x" },
      { at: "2026-07-19T10:04:00Z", exit: 1, command: "$(echo '#')d x" },
      { at: "2026-07-19T10:05:00Z", exit: 1, command: "$(echo a\\ #)e x" },
    ]);
    const f = InsightsStore.failures("UTC", "all", db, NOW);
    expect(f.byFirstWord.map((w) => w.label).sort()).toEqual(
      [
        "$(printf x # )\n)",
        "$(printf y # )\n)",
        "$(echo a#)b",
        "$(echo $#)c",
        "$(echo '#')d",
        "$(echo a\\ #)e",
      ].sort()
    );
  });

  test("failing programs keep a quoted or escaped first word whole", () => {
    const db = fixture("legacy", [
      { at: "2026-07-19T10:00:00Z", exit: 1, command: '"/opt/My Tools/check" --quick' },
      { at: "2026-07-19T10:01:00Z", exit: 1, command: '"/opt/My Scripts/check" --quick' },
      { at: "2026-07-19T10:02:00Z", exit: 0, command: '"/opt/My Scripts/check" --full' },
      { at: "2026-07-19T10:03:00Z", exit: 1, command: "'/opt/My Tools/run' -v" },
      { at: "2026-07-19T10:04:00Z", exit: 1, command: "/opt/My\\ Tools/run -v" },
      // Unterminated: the word runs to the end, as the shell would read it.
      { at: "2026-07-19T10:05:00Z", exit: 1, command: '"/opt/half' },
      // Quotes inside a command substitution do not close the outer string.
      { at: "2026-07-19T10:06:00Z", exit: 1, command: '"/opt/$(printf "My Tools")/check" --quick' },
      { at: "2026-07-19T10:07:00Z", exit: 1, command: '"/opt/$(printf "My Scripts")/check" --quick' },
      { at: "2026-07-19T10:08:00Z", exit: 1, command: '"/opt/`printf "My Tools"`/check" --quick' },
      { at: "2026-07-19T10:09:00Z", exit: 1, command: '"/opt/`printf "My Scripts"`/check" --quick' },
    ]);
    const f = InsightsStore.failures("UTC", "all", db, NOW);
    expect(f.byFirstWord).toEqual([
      { label: '"/opt/$(printf "My Scripts")/check"', failed: 1, known: 1 },
      { label: '"/opt/$(printf "My Tools")/check"', failed: 1, known: 1 },
      { label: '"/opt/My Scripts/check"', failed: 1, known: 2 },
      { label: '"/opt/My Tools/check"', failed: 1, known: 1 },
      { label: '"/opt/`printf "My Scripts"`/check"', failed: 1, known: 1 },
      { label: '"/opt/`printf "My Tools"`/check"', failed: 1, known: 1 },
      { label: '"/opt/half', failed: 1, known: 1 },
      { label: "'/opt/My Tools/run'", failed: 1, known: 1 },
      { label: "/opt/My\\ Tools/run", failed: 1, known: 1 },
    ]);
  });
});
