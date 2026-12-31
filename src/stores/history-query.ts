import { and, asc, count, desc, eq, isNull, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import type { BunSQLiteDatabase } from "drizzle-orm/bun-sqlite";
import { clientHistory } from "../db/history-schema";
import type * as historySchema from "../db/history-schema";
import { agentPredicate } from "./insights-store";
import { ZoneClock } from "../lib/zone-clock";

/** A handle on a client history.db; the live one, or a fixture in tests. */
export type HistoryDb = BunSQLiteDatabase<typeof historySchema>;

/** Orderings offered by the history list. Both are newest/longest first. */
export type HistorySort = "time" | "duration";

/** atuin's `author_kind`: 1 is a human at a shell, 2 an agent's tool call. */
export type AuthorFilter = "human" | "agent";

const AUTHOR_KIND: Record<AuthorFilter, number> = { human: 1, agent: 2 };

/**
 * How `search` matches the command. Prefix, contains and suffix compare
 * ASCII case-insensitively, as atuin's own prefix and full-text searches do;
 * exact is the whole command as written.
 */
export type SearchMatch = "prefix" | "contains" | "suffix" | "exact";

/**
 * A run's outcome, as atuin defines it: exit 0 succeeded, -1 was never
 * recorded (an imported entry, or a command still running), anything else
 * failed. `unsuccessful` is failed or unknown: every run but a success.
 */
export type ExitStatus = "success" | "failed" | "unknown" | "unsuccessful";

/** The command with leading whitespace dropped (legacy atuin kept it: " git" is git). */
const TRIMMED = sql`ltrim(${clientHistory.command}, ' ' || char(9) || char(10) || char(13))`;

/** Where the first word ends: the first whitespace, or a control or redirection operator past the first character. */
const WORD_END = sql`min(${sql.join(
  [" ", "\t", "\n", "\r", ";", "&", "|", "<", ">", "(", ")"].map(
    (c) => sql`coalesce(nullif(instr(substr(${TRIMMED}, 2), ${c}), 0) + 1, 1000000000)`
  ),
  sql`, `
)})`;

/**
 * A command's first word, as the failure chart reads it (insights-store's
 * firstShellWord): leading whitespace skipped, ended by whitespace or an
 * unquoted operator, so `false;false` and `ls|grep x` count as `false` and
 * `ls`. For a command without operators it is the noise tile's word (up to
 * the first space), so a link from either lists at least what it counted.
 * Not fully supported: a quoted or escaped program path holding a space or
 * an operator (`"/opt/My Tools/x"`, `"/tmp/a|b"`) ends there, where the chart
 * keeps it whole.
 */
export const FIRST_WORD = sql`substr(${TRIMMED}, 1, ${WORD_END} - 1)`;

/**
 * The machine a row ran on, as the Overview counts machines: the hostname up
 * to `:` (atuin writes host:user), without a trailing `.local` (macOS names
 * the same box both ways).
 */
export const MACHINE = sql<string>`(
  with h(name) as (
    select case when instr(${clientHistory.hostname}, ':') > 0
                then substr(${clientHistory.hostname}, 1, instr(${clientHistory.hostname}, ':') - 1)
                else ${clientHistory.hostname} end
  )
  -- Only a *terminal* .local: replace() would also strip it from the middle
  -- of a name like "my.local.box", merging two genuinely distinct machines.
  select case when name like '%.local' then substr(name, 1, length(name) - 6)
              else name end
  from h
)`;

/** Every filter the history list accepts. All optional; all ANDed. */
export interface HistoryFilters {
  /** Literal text matched against the command, as `match` says. */
  search?: string;
  /** How `search` matches; contains when unset. */
  match?: SearchMatch;
  hostname?: string;
  exit?: number;
  /** The run's outcome; any when unset. */
  status?: ExitStatus;
  /** First words (FIRST_WORD) to keep: a command starting with any of them. */
  words?: string[];
  /** Local hour, 0-23, in `timeZone`. */
  hour?: number;
  /** Local weekday, 0 = Sunday … 6, in `timeZone`. */
  weekday?: number;
  /** IANA zone the hour and weekday are read in; UTC when unset. */
  timeZone?: string;
  /** Exact atuin session id. */
  session?: string;
  /** Literal prefix of the working directory. */
  cwdPrefix?: string;
  /** Inclusive lower bound, epoch milliseconds. */
  from?: number;
  /** Exclusive upper bound, epoch milliseconds. */
  to?: number;
  /** Ignored when the database has neither `author_kind` nor `author`. */
  author?: AuthorFilter;
}

export interface HistoryQuery extends HistoryFilters {
  sort?: HistorySort;
  limit?: number;
  offset?: number;
}

/** A history row as the list and context views show it. */
export interface HistoryListRow {
  id: string;
  timestamp: number;
  duration: number;
  exit: number;
  command: string;
  cwd: string;
  session: string;
  hostname: string;
  /** 1 human, 2 agent; null where the column is absent or unset. */
  authorKind: number | null;
}

export interface HistoryListPage {
  rows: HistoryListRow[];
  total: number;
  limit: number;
  offset: number;
  /** What this history.db can be filtered by. The UI hides what it lacks. */
  capabilities: HistoryCapabilities;
}

export interface HistoryCapabilities {
  authorKind: boolean;
  /** The `author` name column, which the human/agent fallback reads. */
  author: boolean;
}

/** The commands around one entry, in the same shell session on the same host. */
export interface SessionContext {
  anchor: HistoryListRow;
  /** Oldest first, ending just before the anchor. */
  before: HistoryListRow[];
  /** Oldest first, starting just after the anchor. */
  after: HistoryListRow[];
}

/**
 * Which optional columns this history.db has.
 *
 * atuin added `author_kind` in a client release that not every synced machine
 * runs, and the schema is atuin's, not ours. Read per call rather than cached:
 * atuin migrates the file in place when the client is upgraded, and a cached
 * "absent" would hide the filter until the dashboard restarts. The PRAGMA
 * reads the schema page only.
 */
export function historyCapabilities(db: HistoryDb): HistoryCapabilities {
  const columns = db
    .all<{ name: string }>(sql`PRAGMA table_info(history)`)
    .map((c) => c.name);
  return { authorKind: columns.includes("author_kind"), author: columns.includes("author") };
}

/** The largest value SQLite's INTEGER holds. */
const INT64_MAX = 2n ** 63n - 1n;

/**
 * Milliseconds to atuin's nanoseconds, as an exact integer, or null past
 * SQLite's int64. A double loses precision past 2^53, and 1.7e18 is well
 * beyond it.
 *
 * Null rather than clamped: SQLite wraps a larger bound to a negative number,
 * so a lower bound in 2300 matched today's history, and clamping instead
 * makes a row stamped exactly int64-max match a bound beyond it. The caller
 * knows which way the comparison goes, so it decides.
 */
function msToNs(ms: number): bigint | null {
  const ns = BigInt(Math.trunc(ms)) * 1_000_000n;
  return ns > INT64_MAX ? null : ns;
}

/**
 * The WHERE clause for a set of filters, live rows only.
 *
 * `search` and `cwdPrefix` are literal. LIKE treats `_` and `%` as wildcards,
 * which made a search for `my_var` also match `myXvar` while the UI
 * highlighted neither, and a path prefix is full of underscores. `instr` and
 * `substr` compare the text as written.
 */
export function historyWhere(
  filters: HistoryFilters,
  caps: HistoryCapabilities,
  /** Each row's local time in epoch ms (localTime), for the hour and weekday filters. */
  local?: SQL
): SQL | undefined {
  const conds: SQL[] = [isNull(clientHistory.deletedAt)];
  if (filters.search) conds.push(searchCondition(filters.search, filters.match ?? "contains"));
  // A machine as the Overview and the host list name it (`laptop`), or one
  // exact atuin hostname (`laptop:alice` or `box.local`, from a row's session).
  if (filters.hostname) {
    conds.push(
      filters.hostname.includes(":")
        ? eq(clientHistory.hostname, filters.hostname)
        : // The raw value too: a colon-free stored hostname (`box.local`) is
          // its own session's hostname, and MACHINE strips its `.local`.
          sql`(${clientHistory.hostname} = ${filters.hostname} or ${MACHINE} = ${filters.hostname})`
    );
  }
  if (filters.exit !== undefined) conds.push(eq(clientHistory.exit, filters.exit));
  if (filters.status === "success") conds.push(eq(clientHistory.exit, 0));
  else if (filters.status === "unknown") conds.push(eq(clientHistory.exit, -1));
  else if (filters.status === "failed") conds.push(sql`${clientHistory.exit} not in (0, -1)`);
  else if (filters.status === "unsuccessful") conds.push(sql`${clientHistory.exit} <> 0`);
  if (filters.words?.length) {
    conds.push(sql`${FIRST_WORD} in (${sql.join(filters.words.map((w) => sql`${w}`), sql`, `)})`);
  }
  // Without the local time they would be read in no zone at all: left out,
  // as a filter this history.db cannot apply is (author, below).
  if (local && filters.hour !== undefined) conds.push(sql`(${local} / 3600000) % 24 = ${sql.raw(String(Math.trunc(filters.hour)))}`);
  // 1 January 1970 was a Thursday (4).
  if (local && filters.weekday !== undefined) {
    conds.push(sql`(${local} / 86400000 + 4) % 7 = ${sql.raw(String(Math.trunc(filters.weekday)))}`);
  }
  if (filters.session) conds.push(eq(clientHistory.session, filters.session));
  if (filters.cwdPrefix) {
    // length() in SQL, not `.length` in JS: substr counts characters, JS
    // counts UTF-16 units, and the two disagree on anything outside the BMP —
    // an emoji in a path would compare the prefix with one character too many.
    conds.push(
      sql`substr(${clientHistory.cwd}, 1, length(${filters.cwdPrefix})) = ${filters.cwdPrefix}`
    );
  }
  if (filters.from !== undefined) {
    // Past every storable timestamp: nothing can be at or after it.
    const from = msToNs(filters.from);
    conds.push(from === null ? sql`0` : sql`${clientHistory.timestamp} >= ${from}`);
  }
  if (filters.to !== undefined) {
    // Past every storable timestamp: every row is before it, so no bound.
    const to = msToNs(filters.to);
    if (to !== null) conds.push(sql`${clientHistory.timestamp} < ${to}`);
  }
  // Dropped rather than failing when neither column exists: the UI does not
  // offer the filter then, and an old link carrying it should still load.
  if (filters.author && caps.author) {
    // Insights' classification, not `author_kind = n`: rows with no kind
    // (older clients) or a kind newer than this code fall back to the author
    // name there, and an equality test here dropped them from both filters
    // while Insights counted them. With `author` alone, as the 2026-02-24
    // schema has, the name is all there is to go on, as in Insights.
    const agent = agentPredicate(caps.authorKind ? "kind" : "name");
    conds.push(sql.raw(filters.author === "agent" ? agent : `not ${agent}`));
  } else if (filters.author && caps.authorKind) {
    conds.push(sql`author_kind = ${AUTHOR_KIND[filters.author]}`);
  }
  return and(...conds);
}

/** The last offset runs worked out, reused while the zone and span stay the same. */
let lastRuns: { key: string; runs: Array<{ fromMs: number; offsetMs: number }> } | null = null;

/**
 * ZoneClock's offset runs over a span, remembered for the next call with the
 * same zone and span: a purge by local hour rebuilds its condition before
 * every command it deletes, and the span rarely moves between them.
 */
function offsetRunsFor(timeZone: string, lo: number, hi: number): Array<{ fromMs: number; offsetMs: number }> {
  const key = `${timeZone}|${lo}|${hi}`;
  if (lastRuns?.key !== key) lastRuns = { key, runs: new ZoneClock(timeZone).offsetRuns(lo, hi) };
  return lastRuns.runs;
}

/**
 * Each row's wall-clock time in `timeZone`, as epoch milliseconds: the UTC
 * timestamp plus the zone's offset at that moment.
 *
 * SQLite has no zone database, so the offsets come from ZoneClock as runs
 * over the history's own span (about two a year with DST) and are applied
 * with a CASE. Numbers are inlined, not bound: a bound JS number may reach
 * SQLite as REAL, and REAL division does not truncate.
 */
export function localTime(db: HistoryDb, timeZone: string): SQL {
  const [span] = db.all<{ lo: number | null; hi: number | null }>(
    // Two scalar subqueries, not one min/max select: SQLite answers each
    // from the timestamp index, where both in one select scan the table, and
    // a purge by local hour builds this before every command it deletes.
    sql`select (select min(timestamp) from history) / 1000000 as lo, (select max(timestamp) from history) / 1000000 as hi`
  );
  const ms = sql`(${clientHistory.timestamp} / 1000000)`;
  if (span?.lo == null || span.hi == null) return ms;
  const runs = offsetRunsFor(timeZone, span.lo, span.hi);
  if (runs.length <= 1) return sql`(${ms} + ${sql.raw(String(runs[0]?.offsetMs ?? 0))})`;
  const cases = runs
    .slice(1)
    .map((run, i) => `when timestamp / 1000000 < ${run.fromMs} then ${runs[i]!.offsetMs}`)
    .join(" ");
  return sql`(${ms} + case ${sql.raw(cases)} else ${sql.raw(String(runs.at(-1)!.offsetMs))} end)`;
}

/**
 * The command matching `search` as `match` says.
 *
 * lower() is ASCII-only in SQLite, which is what the UI's highlighter assumes
 * too, so the two agree on what a match is. Lengths are taken in SQL: substr
 * counts characters, and JS's `.length` counts UTF-16 units.
 */
function searchCondition(search: string, match: SearchMatch): SQL {
  const command = sql`lower(${clientHistory.command})`;
  const needle = sql`lower(${search})`;
  switch (match) {
    case "prefix":
      return sql`substr(${command}, 1, length(${needle})) = ${needle}`;
    case "suffix":
      // A negative start counts from the end: the last length(needle) characters.
      return sql`substr(${command}, -length(${needle})) = ${needle}`;
    case "exact":
      return eq(clientHistory.command, search);
    case "contains":
      return sql`instr(${command}, ${needle}) > 0`;
  }
}

/**
 * Explicit columns, never `select()`.
 *
 * The drizzle schema lists `author`, `intent` and `shell`, which an older
 * history.db does not have; selecting every schema column fails there with
 * "no such column". `author_kind` is read only when present.
 */
function listColumns(caps: HistoryCapabilities) {
  return {
    id: clientHistory.id,
    timestamp: clientHistory.timestamp,
    duration: clientHistory.duration,
    exit: clientHistory.exit,
    command: clientHistory.command,
    cwd: clientHistory.cwd,
    session: clientHistory.session,
    hostname: clientHistory.hostname,
    authorKind: caps.authorKind
      ? sql<number | null>`author_kind`
      : sql<number | null>`null`,
  };
}

/** Paginated, filtered history listing. */
export async function searchHistory(db: HistoryDb, query: HistoryQuery): Promise<HistoryListPage> {
  // Clamped at both ends: a negative limit or offset reaches SQLite as a
  // negative LIMIT/OFFSET, which silently changes the query's meaning.
  const limit = Math.min(Math.max(Math.trunc(query.limit ?? 50), 1), 500);
  const offset = Math.max(Math.trunc(query.offset ?? 0), 0);
  const capabilities = historyCapabilities(db);
  const local =
    query.hour !== undefined || query.weekday !== undefined ? localTime(db, query.timeZone ?? "UTC") : undefined;
  const where = historyWhere(query, capabilities, local);

  // The id tiebreak keeps pages stable: rows sharing a timestamp (or a
  // duration of 0) otherwise come back in arbitrary order, and paging can
  // repeat one row and skip another.
  const order =
    query.sort === "duration"
      ? [desc(clientHistory.duration), desc(clientHistory.timestamp), desc(clientHistory.id)]
      : [desc(clientHistory.timestamp), desc(clientHistory.id)];

  const [rows, totalRes] = await Promise.all([
    db
      .select(listColumns(capabilities))
      .from(clientHistory)
      .where(where)
      .orderBy(...order)
      .limit(limit)
      .offset(offset),
    db.select({ count: count() }).from(clientHistory).where(where),
  ]);

  return { rows, total: totalRes[0]?.count ?? 0, limit, offset, capabilities };
}

/**
 * `n` commands either side of entry `id` in its own shell session.
 *
 * Host as well as session: a session id is a per-shell UUID and should be
 * unique, but history synced from a machine with a broken clock or a reused
 * id would otherwise interleave two terminals into one "session". Null when
 * the entry does not exist or has been deleted.
 */
export async function sessionContext(
  db: HistoryDb,
  id: string,
  n: number
): Promise<SessionContext | null> {
  const caps = historyCapabilities(db);
  const columns = listColumns(caps);
  const live = isNull(clientHistory.deletedAt);

  const [anchor] = await db
    .select(columns)
    .from(clientHistory)
    .where(and(live, eq(clientHistory.id, id)))
    .limit(1);
  if (!anchor) return null;

  const sameShell = and(
    live,
    eq(clientHistory.session, anchor.session),
    eq(clientHistory.hostname, anchor.hostname)
  );
  // Compared in SQL against the stored row, not against `anchor.timestamp`:
  // that came back as a JS double, and a nanosecond epoch is past 2^53, so
  // neighbours within a few hundred ns compared wrongly and the anchor could
  // appear on its own side list. (timestamp, id) row values also give two
  // commands in the same nanosecond a definite side.
  const anchorKey = sql`(select a.timestamp, a.id from history a where a.id = ${id})`;
  const earlier = sql`(${clientHistory.timestamp}, ${clientHistory.id}) < ${anchorKey}`;
  const later = sql`(${clientHistory.timestamp}, ${clientHistory.id}) > ${anchorKey}`;

  const [before, after] = await Promise.all([
    db
      .select(columns)
      .from(clientHistory)
      .where(and(sameShell, earlier))
      .orderBy(desc(clientHistory.timestamp), desc(clientHistory.id))
      .limit(n),
    db
      .select(columns)
      .from(clientHistory)
      .where(and(sameShell, later))
      .orderBy(asc(clientHistory.timestamp), asc(clientHistory.id))
      .limit(n),
  ]);

  return { anchor, before: before.reverse(), after };
}

/** Whether `filters` reads the local time (an hour or a weekday). */
function readsLocalTime(filters: HistoryFilters): boolean {
  return filters.hour !== undefined || filters.weekday !== undefined;
}

/**
 * The condition for `filters` with all it needs worked out (the local time,
 * for an hour or weekday): what History lists, and what a purge of it holds
 * every copy to.
 */
export function filterCondition(db: HistoryDb, filters: HistoryFilters): SQL {
  const local = readsLocalTime(filters) ? localTime(db, filters.timeZone ?? "UTC") : undefined;
  return historyWhere(filters, historyCapabilities(db), local) ?? sql`1`;
}

/** Whether `filters` narrows anything: with none, a purge would take the whole history. */
export function filtersNarrow(filters: HistoryFilters): boolean {
  return Boolean(
    filters.search ||
      filters.hostname ||
      filters.exit !== undefined ||
      filters.status ||
      filters.session ||
      filters.cwdPrefix ||
      filters.from !== undefined ||
      filters.to !== undefined ||
      filters.author ||
      filters.words?.length ||
      readsLocalTime(filters)
  );
}

/**
 * Why `filters` cannot be applied as asked to this history.db, or null. An
 * author filter on a database with neither author column is dropped from
 * History's list (old links still load), but a purge must not run without
 * it: it would delete runs the filter was meant to leave out.
 */
export function filtersUnappliable(db: HistoryDb, filters: HistoryFilters): string | null {
  const caps = historyCapabilities(db);
  if (filters.author && !caps.author && !caps.authorKind) {
    return "This history.db does not record who ran a command, so it cannot be purged by author. Remove the author filter.";
  }
  return null;
}

/**
 * Whether `filters` narrows anything this history.db can apply: the test a
 * purge must pass. An author filter where neither author column exists, and
 * an upper bound past every storable timestamp, are dropped by historyWhere
 * (History still lists, unfiltered by them), so they do not count here.
 */
export function filtersApply(db: HistoryDb, filters: HistoryFilters): boolean {
  const caps = historyCapabilities(db);
  return filtersNarrow({
    ...filters,
    author: caps.author || caps.authorKind ? filters.author : undefined,
    to: filters.to !== undefined && msToNs(filters.to) !== null ? filters.to : undefined,
    search: filters.search || undefined,
  });
}

/**
 * What a purge of History's filters would do.
 *
 * atuin deletes a command with every copy of it, never one run alone, so a
 * purge takes only the commands whose every live run matches. One with runs
 * outside the filters (`make` failed once and succeeded ten times) is kept
 * whole, and said to be.
 */
export interface FilterPreview {
  /** Live runs the filters match: what History lists. */
  rows: number;
  /** Distinct commands whose every live run matches: what a purge removes. */
  commands: number;
  /** Their runs. */
  removableRows: number;
  /** Of those runs, the ones with no recorded exit (-1): imported history, or a command still running. */
  removableUnknown: number;
  /** Distinct commands with runs outside the filters too: kept. */
  kept: number;
  /** Of the matching runs, those of kept commands: they stay. */
  keptRows: number;
  /** Removable commands, most runs first. */
  sample: Array<{ command: string; copies: number }>;
  /** Kept commands, most matching runs first. */
  keptSample: Array<{ command: string; matched: number; total: number }>;
}

/** Every live run of each command the filters match, and how many of them match. */
function perCommand(where: SQL): SQL {
  return sql`select command, count(*) as total, sum(case when ${where} then 1 else 0 end) as matched,
      sum(exit = -1) as unknown
    from history
    where deleted_at is null and command in (select command from history where ${where})
    group by command`;
}

/** {@link FilterPreview} for `filters`, in one read transaction so the counts agree. */
export function filterPreview(db: HistoryDb, filters: HistoryFilters, sampleSize = 20): FilterPreview {
  const by = perCommand(filterCondition(db, filters));
  return db.transaction(() => {
    const [t] = db.all<{
      rows: number;
      commands: number;
      removableRows: number;
      removableUnknown: number;
      kept: number;
      keptRows: number;
    }>(sql`
      select coalesce(sum(matched), 0) as rows,
             coalesce(sum(matched = total), 0) as commands,
             coalesce(sum(case when matched = total then total else 0 end), 0) as removableRows,
             coalesce(sum(case when matched = total then unknown else 0 end), 0) as removableUnknown,
             coalesce(sum(matched < total), 0) as kept,
             coalesce(sum(case when matched < total then matched else 0 end), 0) as keptRows
      from (${by})`);
    const sample = db.all<{ command: string; copies: number }>(sql`
      select command, total as copies from (${by}) where matched = total
      order by total desc, command limit ${sampleSize}`);
    const keptSample = db.all<{ command: string; matched: number; total: number }>(sql`
      select command, matched, total from (${by}) where matched < total
      order by matched desc, command limit ${sampleSize}`);
    return {
      rows: t?.rows ?? 0,
      commands: t?.commands ?? 0,
      removableRows: t?.removableRows ?? 0,
      removableUnknown: t?.removableUnknown ?? 0,
      kept: t?.kept ?? 0,
      keptRows: t?.keptRows ?? 0,
      sample,
      keptSample,
    };
  });
}

/** The commands a purge of `filters` removes (every live run matching), for a purge job. */
export function filterCandidates(db: HistoryDb, filters: HistoryFilters, limit: number): string[] {
  const by = perCommand(filterCondition(db, filters));
  return db
    .all<{ command: string }>(sql`select command from (${by}) where matched = total order by command limit ${limit}`)
    .map((r) => r.command);
}

/** `filters` in words, for the queue and the audit log: "failed, containing “git”". */
export function describeFilters(filters: HistoryFilters): string {
  const parts: string[] = [];
  const status = { success: "succeeded", failed: "failed", unknown: "exit unknown", unsuccessful: "failed or exit unknown" };
  if (filters.status) parts.push(status[filters.status]);
  if (filters.search) {
    const how = { prefix: "starting with", contains: "containing", suffix: "ending with", exact: "exactly" };
    parts.push(`${how[filters.match ?? "contains"]} “${filters.search}”`);
  }
  if (filters.words?.length) parts.push(`first word ${filters.words.join(", ")}`);
  if (filters.exit !== undefined) parts.push(`exit ${filters.exit}`);
  if (filters.hostname) parts.push(`on ${filters.hostname}`);
  if (filters.cwdPrefix) parts.push(`in ${filters.cwdPrefix}`);
  if (filters.session) parts.push(`in session ${filters.session.slice(0, 8)}…`);
  if (filters.author) parts.push(filters.author === "agent" ? "by agents" : "by people");
  // In the zone the page sent: the bounds are its local midnights, and a
  // UTC date would name the day before east of Greenwich. Without one, the
  // instant itself.
  const clock = filters.timeZone ? new ZoneClock(filters.timeZone) : null;
  const day = (ms: number) => (clock ? clock.parts(ms).date : new Date(ms).toISOString());
  if (filters.from !== undefined) parts.push(`from ${day(filters.from)}`);
  // `to` is exclusive: the last day included is the one before it.
  if (filters.to !== undefined) parts.push(clock ? `through ${day(filters.to - 1)}` : `before ${day(filters.to)}`);
  // The zone once, on the last date named.
  if (clock && (filters.from !== undefined || filters.to !== undefined)) parts[parts.length - 1] += ` (${filters.timeZone})`;
  if (filters.weekday !== undefined) parts.push(`on ${["Sundays", "Mondays", "Tuesdays", "Wednesdays", "Thursdays", "Fridays", "Saturdays"][filters.weekday]}`);
  if (filters.hour !== undefined) parts.push(`at ${String(filters.hour).padStart(2, "0")}:00–${String(filters.hour).padStart(2, "0")}:59`);
  return parts.join(", ");
}
