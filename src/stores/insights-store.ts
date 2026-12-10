import { join } from "node:path";
import { sql, type SQL } from "drizzle-orm";
import type { BunSQLiteDatabase } from "drizzle-orm/bun-sqlite";
import { getHistoryDb } from "../db/history";
import type * as historySchema from "../db/history-schema";
import { envConfig } from "../env-config";
import {
  computeTopCommands,
  parseStatsSettings,
  type NormalisedCount,
  type StatsSettingsSource,
} from "../lib/stats-normalise";
import { SLOT_MS, SLOT_NS, ZoneClock } from "../lib/zone-clock";

/** The client history database, injectable so tests can hand in a fixture. */
export type HistoryDb = BunSQLiteDatabase<typeof historySchema>;

/** Whose commands a statistic covers. */
export type AuthorFilter = "all" | "human" | "agent";

/**
 * How human and agent commands can be told apart on this database.
 *
 * - `kind`: the `author_kind` column exists (atuin ≥ the 2026-08-18 migration);
 *   a stated kind wins and unstated rows fall back to the author name.
 * - `name`: only `author` exists (the 2026-02-24 migration); classification is
 *   by author name alone, which is exactly what atuin itself does for rows
 *   whose kind is NULL.
 * - `null`: neither column — an older atuin — so there is no split to offer.
 */
export type AgentBasis = "kind" | "name" | null;

/**
 * atuin's `KNOWN_AGENTS` (crates/atuin-client/src/history.rs), used when a row
 * does not state its kind. Copied rather than derived: the dashboard reads the
 * database directly and has no access to the binary's constants. A name added
 * upstream later is classified as human here until this list follows.
 */
const KNOWN_AGENTS = [
  "amp",
  "antigravity",
  "claude-code",
  "codex",
  "copilot",
  "grok",
  "hermes",
  "kiro",
  "omp",
  "opencode",
  "pi",
  "vibe",
] as const;

/** atuin's placeholder user for a legacy colonless hostname (atuin-domain cmd_origin.rs). */
const UNKNOWN_USER = "unknown-user";

/**
 * "Is this row an agent's?" as SQL, mirroring atuin's own `apply_author_filter`
 * (crates/atuin-client/src/database.rs) so the dashboard and
 * `atuin search --author '$all-agent'` agree row for row.
 *
 * A recognised `author_kind` (1 human, 2 agent) decides outright. Otherwise a
 * known agent name means an agent — unless the author is merely what it
 * defaulted to (the username half of `hostname`), since a machine hostnamed
 * `pi` says nothing about who typed the command. Never NULL, so NOT() of it
 * is a safe "human" predicate. History's author filter uses it too, so a row
 * counted as an agent's here is listed as one there.
 */
export function agentPredicate(basis: Exclude<AgentBasis, null>): string {
  const defaulted =
    "CASE WHEN instr(hostname, ':') = 0 THEN hostname " +
    `WHEN substr(hostname, instr(hostname, ':') + 1) = '${UNKNOWN_USER}' ` +
    "THEN substr(hostname, 1, instr(hostname, ':') - 1) " +
    "ELSE substr(hostname, instr(hostname, ':') + 1) END";
  const names = KNOWN_AGENTS.map((n) => `'${n}'`).join(", ");
  const byName =
    "CASE WHEN author IS NULL OR trim(author) = '' THEN 0 " +
    `ELSE author IN (${names}) AND author <> (${defaulted}) END`;
  // A kind outside {1, 2} — written by a newer atuin — falls through to the
  // name heuristic, as upstream's from_repr → None does. So does NULL.
  return basis === "kind"
    ? `(CASE WHEN author_kind IN (1, 2) THEN author_kind = 2 ELSE (${byName}) END)`
    : `(${byName})`;
}

/**
 * The index just past the double-quoted string opening at `i`.
 *
 * A command substitution inside it is skipped whole, so the quotes nested in
 * `"$(printf "My Tools")"` do not close the outer string. Unterminated: the
 * end of `s`.
 */
function skipDoubleQuoted(s: string, i: number): number {
  let j = i + 1;
  while (j < s.length && s[j] !== '"') {
    if (s[j] === "\\") j += 2;
    else if (s.startsWith("$$", j)) j += 2;
    else if (s.startsWith("$(", j)) j = skipSubstitution(s, j);
    else if (s[j] === "`") j = skipBackticks(s, j);
    else j += 1;
  }
  return Math.min(j + 1, s.length);
}

/**
 * The index just past the backtick substitution opening at `i`; quotes
 * inside it do not end anything outside it. Backticks do not nest unescaped,
 * so the next unescaped backtick closes it. Unterminated: the end of `s`.
 */
function skipBackticks(s: string, i: number): number {
  let j = i + 1;
  while (j < s.length && s[j] !== "`") j += s[j] === "\\" ? 2 : 1;
  return Math.min(j + 1, s.length);
}

/**
 * The index just past the `${ ... }` opening at `i`, nested and quote-aware.
 * Unterminated: the end of `s`.
 */
function skipParameter(s: string, i: number): number {
  // `${...}`: everything inside is the expansion's text, `#` and `)`
  // included (`${unset:- #}`, `${x#prefix}`), up to its own closing brace.
  let depth = 1;
  let j = i + 2;
  while (j < s.length) {
    const c = s[j]!;
    if (c === "\\") j += 2;
    else if (c === "'") {
      const end = s.indexOf("'", j + 1);
      j = end === -1 ? s.length : end + 1;
    } else if (c === '"') j = skipDoubleQuoted(s, j);
    else if (c === "`") j = skipBackticks(s, j);
    else if (s.startsWith("$$", j)) j += 2;
    else if (s.startsWith("$(", j)) j = skipSubstitution(s, j);
    else if (s.startsWith("${", j)) {
      depth += 1;
      j += 2;
    } else {
      if (c === "}" && --depth === 0) return j + 1;
      j += 1;
    }
  }
  return s.length;
}

/**
 * The index just past the `$( ... )` opening at `i`, quote-aware and nested.
 * A comment inside it is skipped to its newline, so the `)` in
 * `$(printf x # )` + newline + `)` closes nothing. Unterminated: the end of `s`.
 */
function skipSubstitution(s: string, i: number): number {
  let depth = 1;
  let j = i + 2;
  // `#` opens a comment only where a word could start: after whitespace or an
  // operator. Within a word (`a#`, `$#`, `a\ #`) and in quotes it is literal.
  let wordStart = true;
  while (j < s.length) {
    const c = s[j]!;
    if (c === "#" && wordStart) {
      const end = s.indexOf("\n", j);
      j = end === -1 ? s.length : end;
      continue;
    }
    wordStart = c === " " || c === "\t" || c === "\r" || c === "\n" || SHELL_OPERATOR.has(c);
    if (c === "\\") j += 2;
    else if (c === "'") {
      const end = s.indexOf("'", j + 1);
      j = end === -1 ? s.length : end + 1;
    } else if (c === '"') j = skipDoubleQuoted(s, j);
    else if (s.startsWith("$$", j)) j += 2;
    else if (s.startsWith("${", j)) j = skipParameter(s, j);
    else if (s.startsWith("$(", j)) j = skipSubstitution(s, j);
    else {
      if (c === "(") depth += 1;
      else if (c === ")" && --depth === 0) return j + 1;
      j += 1;
    }
  }
  return s.length;
}

/** Bash metacharacters besides whitespace: each one ends a word unquoted. */
const SHELL_OPERATOR = new Set([";", "&", "|", "<", ">", "(", ")"]);

/**
 * The first word of a command as the shell splits it.
 *
 * Quotes and backslashes keep whitespace inside the word, so
 * `"/opt/My Tools/check" --quick` is one program, not `"/opt/My`; splitting
 * on the first space merged distinct quoted paths into one failure group.
 * A command substitution, `$( )` or backticks, is part of the word too,
 * quotes inside it included (`"/opt/$(printf "My Tools")/check"`). Tabs and newlines separate words as
 * spaces do, and leading whitespace is skipped (legacy atuin kept it, and
 * " git" is still git). An unquoted control or redirection operator ends the
 * word too, so `false;false` counts as `false`. The word is returned as typed,
 * quotes included. An unterminated quote or substitution runs to the end.
 */
export function firstShellWord(command: string): string {
  const s = command.replace(/^[ \t\r\n]+/, "");
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === " " || c === "\t" || c === "\r" || c === "\n") break;
    // Past the first character, since a leading `(` or `;` would otherwise
    // label the program "".
    if (i > 0 && SHELL_OPERATOR.has(c!)) break;
    if (c === "\\") {
      i += 2;
    } else if (c === "'") {
      // Single quotes have no escapes: the word resumes after the next one.
      const end = s.indexOf("'", i + 1);
      i = end === -1 ? s.length : end + 1;
    } else if (c === '"') {
      i = skipDoubleQuoted(s, i);
    } else if (s.startsWith("$$", i)) {
      // `$$` is one expansion (the shell's pid); its second `$` cannot open
      // `${` or `$(`.
      i += 2;
    } else if (s.startsWith("$(", i)) {
      i = skipSubstitution(s, i);
    } else if (c === "`") {
      i = skipBackticks(s, i);
    } else {
      i += 1;
    }
  }
  return s.slice(0, i);
}

/** Thrown when a filter is requested that this database cannot answer. */
export class AuthorSplitUnavailableError extends Error {
  constructor() {
    super(
      "This history has no author columns (atuin predates them), so it cannot be split by human or agent."
    );
    this.name = "AuthorSplitUnavailableError";
  }
}

/** Per-slot counts, as the bucketing query returns them. */
interface SlotRow {
  slot: number;
  n: number;
  known: number;
  failed: number;
}

/** A calendar date and its command count. */
export interface DayCount {
  date: string;
  count: number;
}

/** Headline figures, all scoped by the author filter. */
export interface InsightKpis {
  total: number;
  /** Distinct command strings. */
  unique: number;
  sessions: number;
  /** Seconds summed over commands whose duration was recorded. */
  secondsInCommands: number;
  /** How many commands had a recorded duration (the rest are -1, unknown). */
  timedCommands: number;
  /** Epoch milliseconds, or null on an empty history. */
  firstSeenMs: number | null;
  lastSeenMs: number | null;
  busiestDay: DayCount | null;
  busiestHour: { hour: number; count: number } | null;
}

/** Time-of-week distributions in the caller's zone. */
export interface TimePatterns {
  timeZone: string;
  author: AuthorFilter;
  kpis: InsightKpis;
  /** 24 entries, index = local hour. */
  hourly: number[];
  /** 7 entries, index = weekday, 0 = Sunday. */
  weekday: number[];
  /** heatmap[weekday][hour], weekday 0 = Sunday. */
  heatmap: number[][];
}

/** Success/failure for one local date. */
export interface FailureDay {
  date: string;
  total: number;
  /** Runs whose exit code was recorded (not -1). */
  known: number;
  failed: number;
}

/** A command (or first word) ranked by failures. */
export interface FailingCommand {
  label: string;
  failed: number;
  /** Runs with a recorded exit, the denominator of the rate. */
  known: number;
}

/** Failure analytics in the caller's zone. */
export interface FailureStats {
  timeZone: string;
  author: AuthorFilter;
  overall: { total: number; known: number; succeeded: number; failed: number; unknown: number };
  /** The trailing 30 local dates, oldest first, zero-filled. */
  daily: FailureDay[];
  byFirstWord: FailingCommand[];
  byCommand: FailingCommand[];
}

/** The human/agent split, or why there is none. */
export interface AuthorSplit {
  basis: AgentBasis;
  total: number;
  agent: number;
  human: number;
}

/** Most-run commands, normalised as `atuin stats` does. */
export interface TopCommandsResult {
  author: AuthorFilter;
  total: number;
  unique: number;
  top: NormalisedCount[];
  settings: { source: StatsSettingsSource; path: string; invalidKeys: string[] };
}

/**
 * Analytics over the atuin client's history. Read-only, like HistoryStore.
 *
 * Kept apart from HistoryStore because everything here is scoped by an
 * author filter and a time zone, neither of which the existing reads take.
 */
export class InsightsStore {
  /**
   * Which optional columns this history.db has.
   *
   * Asked per request rather than cached: atuin migrates the file in place
   * when the client is upgraded, and a cached answer would hide the split
   * until the dashboard restarted.
   */
  static agentBasis(db: HistoryDb = getHistoryDb()): AgentBasis {
    const cols = new Set(
      db.all<{ name: string }>(sql`select name from pragma_table_info('history')`).map((c) => c.name)
    );
    if (cols.has("author_kind") && cols.has("author")) return "kind";
    if (cols.has("author")) return "name";
    return null;
  }

  /**
   * The WHERE clause shared by every query: live rows, optionally one author.
   *
   * @throws AuthorSplitUnavailableError when a human/agent filter is asked of
   *   a database without author columns. Answering with the unfiltered data
   *   instead would label everything as "human".
   */
  private static scope(db: HistoryDb, author: AuthorFilter): SQL {
    if (author === "all") return sql`deleted_at is null`;
    const basis = this.agentBasis(db);
    if (basis === null) throw new AuthorSplitUnavailableError();
    const agent = agentPredicate(basis);
    return sql`deleted_at is null and ${sql.raw(author === "agent" ? agent : `not ${agent}`)}`;
  }

  /** Counts per 15-minute UTC slot, optionally bounded in time (ns, inclusive). */
  private static slots(db: HistoryDb, where: SQL, range?: { fromNs: number; toNs: number }): SlotRow[] {
    const bounded = range
      ? sql`${where} and timestamp >= ${range.fromNs} and timestamp <= ${range.toNs}`
      : where;
    // Inlined, not bound: a bound JS number may arrive as REAL, and REAL
    // division does not truncate — every row would get its own "slot".
    // Integer division truncates toward zero, which is floor only for
    // timestamps >= 0; an imported pre-1970 row would land in the slot after
    // its own. So a negative remainder takes one off the quotient. Not by
    // shifting the timestamp down first: near the oldest representable
    // nanosecond that subtraction leaves SQLite's integer range, and the slot
    // comes back as a REAL that maps to the wrong day and hour.
    const slotNs = sql.raw(String(SLOT_NS));
    return db.all<SlotRow>(sql`
      select timestamp / ${slotNs} - (timestamp % ${slotNs} < 0) as slot,
             count(*) as n,
             sum(exit <> -1) as known,
             sum(exit not in (0, -1)) as failed
      from history
      where ${bounded}
      group by slot
    `);
  }

  /** The human/agent share of the live history. */
  static authorSplit(db: HistoryDb = getHistoryDb()): AuthorSplit {
    const basis = this.agentBasis(db);
    const [row] = basis
      ? db.all<{ total: number; agent: number }>(
          sql`select count(*) as total, coalesce(sum(${sql.raw(agentPredicate(basis))}), 0) as agent
              from history where deleted_at is null`
        )
      : db.all<{ total: number; agent: number }>(
          sql`select count(*) as total, 0 as agent from history where deleted_at is null`
        );
    const total = row?.total ?? 0;
    const agent = row?.agent ?? 0;
    return { basis, total, agent, human: total - agent };
  }

  /**
   * Hour-of-day, weekday and hour × weekday distributions plus the KPIs, all
   * bucketed in `timeZone`.
   *
   * @param nowMs injectable so tests can pin "now"; it bounds "last seen".
   */
  static timePatterns(
    timeZone: string,
    author: AuthorFilter,
    db: HistoryDb = getHistoryDb(),
    nowMs: number = Date.now()
  ): TimePatterns {
    const where = this.scope(db, author);
    const clock = new ZoneClock(timeZone);

    const hourly = Array<number>(24).fill(0);
    const weekday = Array<number>(7).fill(0);
    const heatmap = Array.from({ length: 7 }, () => Array<number>(24).fill(0));
    const perDate = new Map<string, number>();

    // Both reads in one read transaction, so the charts and the KPI totals
    // count the same rows: atuin can insert between two separate statements.
    // The zone conversion runs after it, so the snapshot is held only for the
    // two queries.
    const { slotRows, agg } = db.transaction(() => {
      const slotRows = this.slots(db, where);
      const [agg] = db.all<{
        total: number;
        uniq: number;
        sessions: number;
        secs: number;
        timed: number;
        firstMs: number | null;
        lastMs: number | null;
      }>(sql`
        select count(*) as total,
               count(distinct command) as uniq,
               count(distinct session) as sessions,
               -- total(), not sum(): it is a float and cannot overflow, where
               -- an integer sum of nanoseconds over years of long-running
               -- commands can exceed SQLite's 64-bit range and abort the query.
               total(case when duration >= 0 then duration end) / 1e9 as secs,
               coalesce(sum(duration >= 0), 0) as timed,
               -- Milliseconds in SQL: a nanosecond epoch exceeds 2^53 and
               -- would lose precision on its way into a JS number.
               min(timestamp) / 1000000 as firstMs,
               -- Bounded by now: a future-dated row (clock skew on another
               -- machine) would otherwise be reported as the latest command.
               max(case when timestamp <= ${nowMs * 1_000_000} then timestamp end) / 1000000 as lastMs
        from history
        where ${where}
      `);
      return { slotRows, agg };
    });

    for (const s of slotRows) {
      const p = clock.parts(s.slot * SLOT_MS);
      hourly[p.hour]! += s.n;
      weekday[p.weekday]! += s.n;
      heatmap[p.weekday]![p.hour]! += s.n;
      perDate.set(p.date, (perDate.get(p.date) ?? 0) + s.n);
    }

    // Ties go to the earliest date / hour, so the answer is stable.
    let busiestDay: DayCount | null = null;
    for (const [date, count] of [...perDate].sort(([a], [b]) => (a < b ? -1 : 1))) {
      if (!busiestDay || count > busiestDay.count) busiestDay = { date, count };
    }
    let busiestHour: { hour: number; count: number } | null = null;
    hourly.forEach((count, hour) => {
      if (count > 0 && (!busiestHour || count > busiestHour.count)) busiestHour = { hour, count };
    });

    return {
      timeZone,
      author,
      kpis: {
        total: agg?.total ?? 0,
        unique: agg?.uniq ?? 0,
        sessions: agg?.sessions ?? 0,
        secondsInCommands: agg?.secs ?? 0,
        timedCommands: agg?.timed ?? 0,
        firstSeenMs: agg?.firstMs ?? null,
        lastSeenMs: agg?.lastMs ?? null,
        busiestDay,
        busiestHour,
      },
      hourly,
      weekday,
      heatmap,
    };
  }

  /**
   * Success and failure, overall and for the trailing 30 local dates.
   *
   * "Failed" is atuin's own definition — `exit != 0 AND exit != -1`
   * (database.rs, the `failures` column) — because -1 is the sentinel for an
   * exit that was never recorded: an imported entry, or a command still
   * running. Those are reported as unknown rather than counted either way,
   * and the rates use only runs whose exit is known.
   */
  static failures(
    timeZone: string,
    author: AuthorFilter,
    db: HistoryDb = getHistoryDb(),
    nowMs: number = Date.now(),
    days = 30,
    limit = 10
  ): FailureStats {
    const where = this.scope(db, author);
    const clock = new ZoneClock(timeZone);

    // One extra day of margin on the SQL side: the window is defined in local
    // dates, and a zone ahead of UTC starts "30 days ago" before the UTC
    // cutoff would. Rows outside the dates are discarded below.
    const dates = clock.recentDates(nowMs, days);
    const byDate = new Map<string, FailureDay>(
      dates.map((date) => [date, { date, total: 0, known: 0, failed: 0 }])
    );
    const range = {
      fromNs: (nowMs - (days + 1) * 86_400_000) * 1_000_000,
      toNs: nowMs * 1_000_000,
    };

    const ranked = (label: SQL) =>
      db.all<FailingCommand>(sql`
        select ${label} as label,
               sum(exit not in (0, -1)) as failed,
               sum(exit <> -1) as known
        from history
        where ${where}
        group by 1
        having failed > 0
        order by failed desc, label
        limit ${limit}
      `);

    // Every read in one read transaction, so the overall counts, the daily
    // chart and the rankings describe the same rows: a failure synced in
    // between separate statements could appear in the chart and the list
    // beside an overall count that missed it.
    const { o, slotRows, perCommand, byCommand } = db.transaction(() => {
      const [o] = db.all<{ total: number; succeeded: number; failed: number; unknown: number }>(sql`
        select count(*) as total,
               coalesce(sum(exit = 0), 0) as succeeded,
               coalesce(sum(exit not in (0, -1)), 0) as failed,
               coalesce(sum(exit = -1), 0) as unknown
        from history where ${where}
      `);
      return {
        o,
        slotRows: this.slots(db, where, range),
        // Every distinct command, not only failing ones: a program's known
        // runs include its commands that never failed.
        perCommand: db.all<{ command: string; failed: number; known: number }>(sql`
          select command, sum(exit not in (0, -1)) as failed, sum(exit <> -1) as known
          from history where ${where}
          group by command
        `),
        byCommand: ranked(sql.raw("command")),
      };
    });

    // First words in JS, like topCommands' normalising: quoting cannot be
    // followed in SQL, and grouping by command first means each distinct
    // command is tokenised once rather than once per run.
    const byWord = new Map<string, FailingCommand>();
    for (const r of perCommand) {
      const label = firstShellWord(r.command);
      const acc = byWord.get(label) ?? { label, failed: 0, known: 0 };
      acc.failed += r.failed;
      acc.known += r.known;
      byWord.set(label, acc);
    }
    // Same order as the SQL ranking: failures, then label by code unit.
    const byFirstWord = [...byWord.values()]
      .filter((c) => c.failed > 0)
      .sort((a, b) => b.failed - a.failed || (a.label < b.label ? -1 : a.label > b.label ? 1 : 0))
      .slice(0, limit);
    const total = o?.total ?? 0;
    const unknown = o?.unknown ?? 0;

    for (const s of slotRows) {
      const day = byDate.get(clock.parts(s.slot * SLOT_MS).date);
      if (!day) continue;
      day.total += s.n;
      day.known += s.known;
      day.failed += s.failed;
    }

    return {
      timeZone,
      author,
      overall: {
        total,
        known: total - unknown,
        succeeded: o?.succeeded ?? 0,
        failed: o?.failed ?? 0,
        unknown,
      },
      daily: dates.map((d) => byDate.get(d)!),
      byFirstWord,
      byCommand,
    };
  }

  /**
   * Most-run commands, normalised by the client's `[stats]` settings exactly
   * as `atuin stats` would: `sudo git commit` → `git commit`, ignored
   * commands dropped.
   *
   * Grouped in SQL first, so JS normalises each distinct command once rather
   * than once per run.
   *
   * @param configText injectable for tests; by default the client's
   *   config.toml is read, and a missing file means atuin's defaults.
   */
  static async topCommands(
    author: AuthorFilter,
    limit = 20,
    db: HistoryDb = getHistoryDb(),
    configText?: string | null
  ): Promise<TopCommandsResult> {
    const path = join(envConfig.CLIENT_CONFIG_DIR, "config.toml");
    let text: string | null;
    if (configText !== undefined) {
      text = configText;
    } else {
      // Read, then classify a failure, rather than exists() then read: the
      // file can go between the two (an editor's atomic save, a config
      // reset), and that ENOENT escaped as a 500. Missing means atuin's
      // defaults; any other I/O error is still an error.
      try {
        text = await Bun.file(path).text();
      } catch (err) {
        if ((err as NodeJS.ErrnoException | null)?.code !== "ENOENT") throw err;
        text = null;
      }
    }
    const resolved = parseStatsSettings(text);

    const rows = db.all<{ command: string; count: number }>(sql`
      select command, count(*) as count from history
      where ${this.scope(db, author)}
      group by command
    `);
    const result = computeTopCommands(resolved.settings, rows, limit);

    return {
      author,
      ...result,
      settings: { source: resolved.source, path, invalidKeys: resolved.invalidKeys },
    };
  }
}
