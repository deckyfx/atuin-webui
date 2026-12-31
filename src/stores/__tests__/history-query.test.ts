import { describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import {
  describeFilters,
  filterCandidates,
  filterPreview,
  filtersApply,
  filtersNarrow,
  filtersUnappliable,
  historyCapabilities,
  searchHistory,
  sessionContext,
} from "../history-query";
import { historyFixture } from "./history-fixture";
import type { FixtureRow } from "./history-fixture";

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 5, 1, 12); // 2026-06-01 12:00 UTC

const ROWS: FixtureRow[] = [
  { id: "a1", at: T0, command: "git status", session: "s1", cwd: "/home/u/proj", authorKind: 1 },
  { id: "a2", at: T0 + 1000, command: "make build", session: "s1", cwd: "/home/u/proj", duration: 9e9, authorKind: 1 },
  { id: "a3", at: T0 + 2000, command: "my_var=1 ./run.sh", session: "s1", cwd: "/home/u/proj_x", authorKind: 2 },
  { id: "a4", at: T0 + 3000, command: "myXvar --help", session: "s1", cwd: "/home/u/projXy", authorKind: 2 },
  { id: "a5", at: T0 + 4000, command: "GIT push", session: "s1", cwd: "/home/u/proj", authorKind: 1 },
  { id: "b1", at: T0 + DAY, command: "ls", session: "s2", hostname: "other:u", authorKind: 1 },
  { id: "b2", at: T0 + 2 * DAY, command: "git log", session: "s2", hostname: "other:u", authorKind: 2 },
  { id: "x1", at: T0 + 2500, command: "rm secret.txt", session: "s1", deleted: true, authorKind: 1 },
];

/** Both schema generations run the same assertions: the filters must not
 *  depend on columns an older client lacks. */
for (const modern of [true, false]) {
  const label = modern ? "with author_kind" : "without author_kind (older client)";

  describe(`searchHistory ${label}`, () => {
    const db = historyFixture(ROWS, modern);
    const ids = async (q: Parameters<typeof searchHistory>[1]) =>
      (await searchHistory(db, q)).rows.map((r) => r.id);

    test("reports which optional columns exist", () => {
      expect(historyCapabilities(db).authorKind).toBe(modern);
    });

    test("lists live rows newest first and never selects absent columns", async () => {
      const page = await searchHistory(db, {});
      expect(page.total).toBe(7);
      expect(page.rows.map((r) => r.id)).toEqual(["b2", "b1", "a5", "a4", "a3", "a2", "a1"]);
      expect(page.capabilities.authorKind).toBe(modern);
      expect(page.rows[0]?.authorKind).toBe(modern ? 2 : null);
    });

    test("search is a literal, ASCII case-insensitive substring", async () => {
      expect(await ids({ search: "git" })).toEqual(["b2", "a5", "a1"]);
      // `_` is a LIKE wildcard; here it must only match itself.
      expect(await ids({ search: "my_var" })).toEqual(["a3"]);
    });

    test("search matches by prefix, suffix or the exact command", async () => {
      expect(await ids({ search: "GIT", match: "prefix" })).toEqual(["b2", "a5", "a1"]);
      expect(await ids({ search: "log", match: "prefix" })).toEqual([]);
      expect(await ids({ search: "LOG", match: "suffix" })).toEqual(["b2"]);
      expect(await ids({ search: "_var=1 ./run.sh", match: "suffix" })).toEqual(["a3"]);
      // Exact is the whole command as written.
      expect(await ids({ search: "git push", match: "exact" })).toEqual([]);
      expect(await ids({ search: "GIT push", match: "exact" })).toEqual(["a5"]);
      expect(await ids({ search: "git", match: "contains" })).toEqual(["b2", "a5", "a1"]);
    });

    test("a machine name matches every user on it; a full hostname matches exactly", async () => {
      expect(await ids({ hostname: "other" })).toEqual(["b2", "b1"]);
      expect(await ids({ hostname: "other:u" })).toEqual(["b2", "b1"]);
      expect(await ids({ hostname: "other:someone" })).toEqual([]);
    });

    test("a colon-free hostname still matches its own rows, as a session filter sends it", async () => {
      const db2 = historyFixture(
        [
          { id: "m1", at: T0, command: "ls", hostname: "box.local" },
          { id: "m2", at: T0 + 1, command: "ls", hostname: "box:me" },
          { id: "m3", at: T0 + 2, command: "ls", hostname: "elsewhere:me" },
        ],
        modern
      );
      const q = async (hostname: string) => (await searchHistory(db2, { hostname })).rows.map((r) => r.id);
      expect(await q("box.local")).toEqual(["m1"]);
      // The machine name still reaches both: `.local` dropped, user dropped.
      expect(await q("box")).toEqual(["m2", "m1"]);
    });

    test("filters by session", async () => {
      expect(await ids({ session: "s2" })).toEqual(["b2", "b1"]);
    });

    test("cwd prefix is literal, not a LIKE pattern", async () => {
      expect(await ids({ cwdPrefix: "/home/u/proj_" })).toEqual(["a3"]);
      expect(await ids({ cwdPrefix: "/home/u/proj" })).toEqual(["a5", "a4", "a3", "a2", "a1"]);
    });

    test("date range: from inclusive, to exclusive", async () => {
      expect(await ids({ from: T0 + DAY })).toEqual(["b2", "b1"]);
      expect(await ids({ from: T0 + DAY, to: T0 + 2 * DAY })).toEqual(["b1"]);
      expect(await ids({ to: T0 + 1000 })).toEqual(["a1"]);
    });

    test("a bound past SQLite's int64 nanoseconds is not wrapped negative", async () => {
      // Year 2300: in nanoseconds past 2^63, which SQLite received as a
      // negative number, so "from 2300" listed today's history.
      const y2300 = Date.UTC(2300, 0, 1);
      expect(await ids({ from: y2300 })).toEqual([]);
      expect(await ids({ to: y2300 })).toHaveLength(7);
    });

    test("sorts by duration, longest first", async () => {
      expect((await ids({ sort: "duration" }))[0]).toBe("a2");
    });

    test("author filter applies only where the column exists", async () => {
      const agent = await ids({ author: "agent" });
      if (modern) expect(agent).toEqual(["b2", "a4", "a3"]);
      // Ignored, not an error: an old link carrying it must still load.
      else expect(agent).toHaveLength(7);
    });

    if (modern) {
      test("author filter classifies a row without a kind as Insights does", async () => {
        const db2 = historyFixture(
          [
            { id: "k0", at: T0, command: "ls", authorKind: null, author: "codex", hostname: "box:me" },
            { id: "k9", at: T0 + 1, command: "ls", authorKind: 9, author: "jane", hostname: "box:me" },
            { id: "k2", at: T0 + 2, command: "ls", authorKind: 2 },
          ],
          true
        );
        const q = async (author: "agent" | "human") =>
          (await searchHistory(db2, { author })).rows.map((r) => r.id);
        // NULL kind with a known agent name is an agent's; an unknown kind
        // falls back to the name too, and "jane" is human.
        expect(await q("agent")).toEqual(["k2", "k0"]);
        expect(await q("human")).toEqual(["k9"]);
      });
    }

    if (modern) {
      test("author filter uses the name alone where only `author` exists", async () => {
        const db2 = historyFixture(
          [
            { id: "n0", at: T0, command: "ls", author: "codex", hostname: "box:me" },
            { id: "n1", at: T0 + 1, command: "ls", author: "jane", hostname: "box:jane" },
          ],
          true
        );
        // The 2026-02-24 schema: `author` without `author_kind`.
        db2.run(sql`alter table history drop column author_kind`);
        expect(historyCapabilities(db2)).toEqual({ authorKind: false, author: true });
        const q = async (author: "agent" | "human") =>
          (await searchHistory(db2, { author })).rows.map((r) => r.id);
        expect(await q("agent")).toEqual(["n0"]);
        expect(await q("human")).toEqual(["n1"]);
      });
    }

    test("filters combine", async () => {
      expect(await ids({ search: "git", session: "s1", cwdPrefix: "/home/u/proj" })).toEqual([
        "a5",
        "a1",
      ]);
    });

    test("pagination is stable and clamped", async () => {
      const page = await searchHistory(db, { limit: 2, offset: 2 });
      expect(page.rows.map((r) => r.id)).toEqual(["a5", "a4"]);
      expect((await searchHistory(db, { limit: -5, offset: -1 })).limit).toBe(1);
    });
  });

  describe(`sessionContext ${label}`, () => {
    const db = historyFixture(ROWS, modern);

    test("returns neighbours in the same session and host, oldest first", async () => {
      const ctx = await sessionContext(db, "a3", 10);
      expect(ctx?.anchor.id).toBe("a3");
      // The deleted x1 sits between a3 and a4 in time and must not appear.
      expect(ctx?.before.map((r) => r.id)).toEqual(["a1", "a2"]);
      expect(ctx?.after.map((r) => r.id)).toEqual(["a4", "a5"]);
    });

    test("is bounded by n on each side", async () => {
      const ctx = await sessionContext(db, "a3", 1);
      expect(ctx?.before.map((r) => r.id)).toEqual(["a2"]);
      expect(ctx?.after.map((r) => r.id)).toEqual(["a4"]);
    });

    test("never crosses into another session or host", async () => {
      const ctx = await sessionContext(db, "b1", 10);
      expect(ctx?.before).toEqual([]);
      expect(ctx?.after.map((r) => r.id)).toEqual(["b2"]);
    });

    test("null for a missing or deleted entry", async () => {
      expect(await sessionContext(db, "nope", 5)).toBeNull();
      expect(await sessionContext(db, "x1", 5)).toBeNull();
    });
  });
}

describe("cwd prefix outside the Basic Multilingual Plane", () => {
  // "📁" is one character to SQLite's substr() and two UTF-16 units to JS, so
  // a prefix length taken from JS compared one character too many.
  const db = historyFixture(
    [
      { id: "e1", at: T0, command: "ls", cwd: "/home/u/📁docs" },
      { id: "e2", at: T0 + 1, command: "ls", cwd: "/home/u/📁docs/sub" },
      { id: "e3", at: T0 + 2, command: "ls", cwd: "/home/u/docs" },
    ],
    true
  );

  test("matches a prefix ending in an emoji", async () => {
    const ids = (await searchHistory(db, { cwdPrefix: "/home/u/📁" })).rows.map((r) => r.id);
    expect(ids).toEqual(["e2", "e1"]);
  });

  test("matches a prefix with the emoji in the middle", async () => {
    const ids = (await searchHistory(db, { cwdPrefix: "/home/u/📁docs/" })).rows.map((r) => r.id);
    expect(ids).toEqual(["e2"]);
  });
});

describe("sessionContext boundaries, each predicate on its own", () => {
  // Interleaved in time with the anchor's shell. Each outsider differs from
  // it in exactly one of session or host, so dropping either predicate from
  // the query makes one of these tests fail.
  const db = historyFixture(
    [
      { id: "k1", at: T0, command: "one", session: "S", hostname: "H" },
      { id: "sameSessionOtherHost", at: T0 + 1, command: "x", session: "S", hostname: "OTHER" },
      { id: "sameHostOtherSession", at: T0 + 2, command: "y", session: "T", hostname: "H" },
      { id: "k2", at: T0 + 3, command: "two", session: "S", hostname: "H" },
      { id: "sameSessionOtherHost2", at: T0 + 4, command: "x2", session: "S", hostname: "OTHER" },
      { id: "sameHostOtherSession2", at: T0 + 5, command: "y2", session: "T", hostname: "H" },
      { id: "k3", at: T0 + 6, command: "three", session: "S", hostname: "H" },
    ],
    true
  );

  test("excludes the same session on another host", async () => {
    const ctx = await sessionContext(db, "k2", 10);
    const ids = [...(ctx?.before ?? []), ...(ctx?.after ?? [])].map((r) => r.id);
    expect(ids).not.toContain("sameSessionOtherHost");
    expect(ids).not.toContain("sameSessionOtherHost2");
  });

  test("excludes another session on the same host", async () => {
    const ctx = await sessionContext(db, "k2", 10);
    const ids = [...(ctx?.before ?? []), ...(ctx?.after ?? [])].map((r) => r.id);
    expect(ids).not.toContain("sameHostOtherSession");
    expect(ids).not.toContain("sameHostOtherSession2");
  });

  test("keeps exactly the anchor's own shell, in order", async () => {
    const ctx = await sessionContext(db, "k2", 10);
    expect(ctx?.before.map((r) => r.id)).toEqual(["k1"]);
    expect(ctx?.after.map((r) => r.id)).toEqual(["k3"]);
  });
});

describe("sessionContext with nanosecond-adjacent timestamps", () => {
  test("neighbours a few ns apart land on the right side", async () => {
    // Beyond 2^53 a double cannot tell these apart; compared in JS the
    // anchor would appear in its own neighbour list.
    const db = historyFixture([], true);
    const base = 1_780_000_000_000_000_123n;
    db.run(
      sql.raw(`insert into history (id, timestamp, duration, exit, command, cwd, session, hostname)
       values ('n1', ${base}, 0, 0, 'one', '/', 's', 'h'),
              ('n2', ${base + 1n}, 0, 0, 'two', '/', 's', 'h'),
              ('n3', ${base + 2n}, 0, 0, 'three', '/', 's', 'h')`)
    );
    const ctx = await sessionContext(db, "n2", 5);
    expect(ctx?.before.map((r) => r.id)).toEqual(["n1"]);
    expect(ctx?.after.map((r) => r.id)).toEqual(["n3"]);
  });
});

describe("status filter, as atuin counts outcomes", () => {
  const db = historyFixture([
    { id: "ok", at: T0, command: "true", exit: 0 },
    { id: "bad", at: T0 + 1, command: "false", exit: 1 },
    { id: "sig", at: T0 + 2, command: "sleep 9", exit: 130 },
    { id: "unk", at: T0 + 3, command: "imported", exit: -1 },
  ], true);
  const ids = async (status: "success" | "failed" | "unknown") =>
    (await searchHistory(db, { status })).rows.map((r) => r.id);

  test("success is exit 0, unknown is -1, failed is any other", async () => {
    expect(await ids("success")).toEqual(["ok"]);
    expect(await ids("unknown")).toEqual(["unk"]);
    expect(await ids("failed")).toEqual(["sig", "bad"]);
  });
});

describe("first words, failed-or-unknown, local hour and weekday", () => {
  const at = (iso: string) => Date.parse(iso);
  const db = historyFixture(
    [
      { id: "w1", at: at("2026-01-15T12:00:00Z"), command: "cd /tmp", exit: 0 },
      { id: "w2", at: at("2026-07-15T12:00:00Z"), command: "ls -la", exit: 1 },
      { id: "w3", at: at("2026-07-15T23:30:00Z"), command: "cdx run", exit: -1 },
      { id: "w4", at: at("2026-07-16T08:00:00Z"), command: "pwd", exit: 0 },
    ],
    true
  );
  const ids = async (q: Parameters<typeof searchHistory>[1]) => (await searchHistory(db, q)).rows.map((r) => r.id);

  test("first words match the whole first word, as the verb counts do", async () => {
    expect(await ids({ words: ["cd", "pwd"] })).toEqual(["w4", "w1"]);
  });

  test("a first word ends at an operator or whitespace, as the failure chart reads it", async () => {
    const words = historyFixture(
      [
        { id: "s1", at: T0, command: "false;false" },
        { id: "s2", at: T0 + 1, command: "ls|grep x" },
        { id: "s3", at: T0 + 2, command: " git status" },
        { id: "s4", at: T0 + 3, command: "lsof -i" },
        { id: "s5", at: T0 + 4, command: "(cd x)" },
      ],
      true
    );
    const w = async (list: string[]) => (await searchHistory(words, { words: list })).rows.map((r) => r.id);
    expect(await w(["false"])).toEqual(["s1"]);
    expect(await w(["ls"])).toEqual(["s2"]);
    expect(await w(["git"])).toEqual(["s3"]);
    expect(await w(["(cd"])).toEqual(["s5"]);
  });

  test("unsuccessful is every run but a success", async () => {
    expect(await ids({ status: "unsuccessful" })).toEqual(["w3", "w2"]);
  });

  test("hour and weekday are read in the zone, through its DST change", async () => {
    // 12:00 UTC is 13:00 in Berlin in January (CET) and 14:00 in July (CEST).
    expect(await ids({ hour: 13, timeZone: "Europe/Berlin" })).toEqual(["w1"]);
    expect(await ids({ hour: 14, timeZone: "Europe/Berlin" })).toEqual(["w2"]);
    // 23:30 UTC on Wednesday 15 July is 01:30 on Thursday in Berlin.
    expect(await ids({ weekday: 4, timeZone: "Europe/Berlin" })).toEqual(["w4", "w3", "w1"]);
    expect(await ids({ weekday: 3, timeZone: "Europe/Berlin" })).toEqual(["w2"]);
    expect(await ids({ hour: 12, weekday: 3 })).toEqual(["w2"]);
  });
});

describe("what a purge of the filters removes and keeps", () => {
  const db = historyFixture(
    [
      { id: "m1", at: T0, command: "make test", exit: 2 },
      { id: "m2", at: T0 + 1, command: "make test", exit: 0 },
      { id: "m3", at: T0 + 2, command: "make lint", exit: 1 },
      { id: "m4", at: T0 + 3, command: "make lint", exit: 1 },
      { id: "m5", at: T0 + 4, command: "ls", exit: 1 },
      { id: "m6", at: T0 + 5, command: "make lint", exit: 1, deleted: true },
    ],
    true
  );

  test("removes commands whose every live run matches; keeps the rest whole and says so", () => {
    const filters = { status: "failed" as const, search: "make", match: "prefix" as const };
    expect(filterPreview(db, filters)).toEqual({
      rows: 3,
      commands: 1,
      removableRows: 2,
      removableUnknown: 0,
      kept: 1,
      keptRows: 1,
      sample: [{ command: "make lint", copies: 2 }],
      keptSample: [{ command: "make test", matched: 1, total: 2 }],
    });
    expect(filterCandidates(db, filters, 10)).toEqual(["make lint"]);
  });

  test("a purge counts only the filters this history.db can apply", () => {
    // An older client's history.db has neither author column: History lists
    // it unfiltered by author, so a purge must not count the filter.
    const old = historyFixture([{ id: "o1", at: T0, command: "ls" }], false);
    expect(filtersApply(old, { author: "agent" })).toBe(false);
    expect(filtersApply(db, { author: "agent" })).toBe(true);
    expect(filtersApply(db, { to: 9_223_372_036_854 })).toBe(true);
    expect(filtersApply(db, { to: 9_223_372_036_855 })).toBe(false);
  });

  test("refuses, for a purge, an author filter the history.db cannot apply", () => {
    const old = historyFixture([{ id: "o1", at: T0, command: "ls" }], false);
    expect(filtersUnappliable(old, { author: "human", status: "failed" })).toContain("cannot be purged by author");
    expect(filtersUnappliable(db, { author: "human", status: "failed" })).toBeNull();
  });

  test("names date bounds in the zone they were picked in", () => {
    // Local midnights in Tokyo (UTC+9): 1 December up to (not including) 6 December.
    const from = Date.parse("2026-11-30T15:00:00Z");
    const to = Date.parse("2026-12-05T15:00:00Z");
    expect(describeFilters({ status: "failed", from, to, timeZone: "Asia/Tokyo" })).toBe(
      "failed, from 2026-12-01, through 2026-12-05 (Asia/Tokyo)"
    );
  });

  test("says whether filters narrow anything, and describes them", () => {
    expect(filtersNarrow({})).toBe(false);
    expect(filtersNarrow({ sort: "time" } as never)).toBe(false);
    expect(filtersNarrow({ status: "unknown" })).toBe(true);
    expect(describeFilters({ status: "unsuccessful", words: ["cd", "ls"], hour: 9 })).toBe(
      "failed or exit unknown, first word cd, ls, at 09:00–09:59"
    );
  });
});
