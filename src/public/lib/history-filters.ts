import { toHash } from "../stores/route-store";
import { browserTimeZone } from "./insights";

/** How the search matches the command; see history-query.ts on the server. */
export type SearchMatch = "prefix" | "contains" | "suffix" | "exact";
/** A run's outcome, as atuin defines it; "" is any, `unsuccessful` failed or unknown. */
export type StatusKey = "" | "success" | "failed" | "unknown" | "unsuccessful";
export type SortKey = "time" | "duration";
export type AuthorKey = "" | "human" | "agent";

/**
 * Every filter the History page offers, as its controls hold them: dates are
 * the `yyyy-mm-dd` of a date input, and "" means "any".
 *
 * The same shape is the History URL's query (`#history?status=failed`), so a
 * link from another page opens History already filtered, and a filtered
 * History can be reloaded or shared.
 */
export interface HistoryFilterState {
  search: string;
  match: SearchMatch;
  host: string;
  /** An exact atuin session id, set from a row's session context. */
  session: string;
  /** Literal prefix of the working directory. */
  cwd: string;
  fromDate: string;
  toDate: string;
  status: StatusKey;
  author: AuthorKey;
  sort: SortKey;
  /** First words, comma-separated (`cd, ls`): a command starting with any of them. */
  words: string;
  /** Local hour "0"–"23", or "" for any. */
  hour: string;
  /** Local weekday "0" (Sunday) – "6", or "" for any. */
  weekday: string;
}

export const DEFAULT_FILTERS: Readonly<HistoryFilterState> = {
  search: "",
  match: "contains",
  host: "",
  session: "",
  cwd: "",
  fromDate: "",
  toDate: "",
  status: "",
  author: "",
  sort: "time",
  words: "",
  hour: "",
  weekday: "",
};

const MATCHES: readonly SearchMatch[] = ["prefix", "contains", "suffix", "exact"];
const STATUSES: readonly StatusKey[] = ["success", "failed", "unknown", "unsuccessful"];
const HOURS = Array.from({ length: 24 }, (_, h) => String(h));
const WEEKDAYS = ["0", "1", "2", "3", "4", "5", "6"];
const AUTHORS: readonly AuthorKey[] = ["human", "agent"];
const SORTS: readonly SortKey[] = ["time", "duration"];
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * A real `yyyy-mm-dd` day. The pattern alone admits 2026-02-31, which a date
 * input shows as empty while the bound rolls over to 3 March and still filters.
 */
function isCalendarDate(value: string): boolean {
  if (!DATE.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number) as [number, number, number];
  const day = new Date(Date.UTC(2000, 0, 1));
  day.setUTCFullYear(y, m - 1, d);
  return day.getUTCFullYear() === y && day.getUTCMonth() === m - 1 && day.getUTCDate() === d;
}

/** URL query key of each filter. */
const KEYS: Record<keyof HistoryFilterState, string> = {
  search: "search",
  match: "match",
  host: "host",
  session: "session",
  cwd: "cwd",
  fromDate: "from",
  toDate: "to",
  status: "status",
  author: "author",
  sort: "sort",
  words: "words",
  hour: "hour",
  weekday: "weekday",
};

/** The filters as a URL query: only those not at their default, in a fixed order. */
export function filtersToQuery(filters: HistoryFilterState): Record<string, string> {
  const query: Record<string, string> = {};
  for (const field of Object.keys(KEYS) as Array<keyof HistoryFilterState>) {
    // The match mode means nothing without a search, so it is left out then.
    if (field === "match" && !filters.search) continue;
    if (filters[field] !== DEFAULT_FILTERS[field]) query[KEYS[field]] = filters[field];
  }
  return query;
}

/**
 * Filters from a URL query. A value the page cannot show (an unknown mode, a
 * malformed date) falls back to its default rather than reaching the API,
 * which would refuse the whole request.
 */
export function filtersFromQuery(query: Readonly<Record<string, string>>): HistoryFilterState {
  const pick = <T extends string>(value: string | undefined, allowed: readonly T[], fallback: T): T =>
    allowed.find((a) => a === value) ?? fallback;
  const date = (value: string | undefined) => (value && isCalendarDate(value) ? value : "");
  return {
    search: query[KEYS.search] ?? "",
    match: pick(query[KEYS.match], MATCHES, DEFAULT_FILTERS.match),
    host: query[KEYS.host] ?? "",
    session: query[KEYS.session] ?? "",
    cwd: query[KEYS.cwd] ?? "",
    fromDate: date(query[KEYS.fromDate]),
    toDate: date(query[KEYS.toDate]),
    status: pick(query[KEYS.status], STATUSES, DEFAULT_FILTERS.status),
    author: pick(query[KEYS.author], AUTHORS, DEFAULT_FILTERS.author),
    sort: pick(query[KEYS.sort], SORTS, DEFAULT_FILTERS.sort),
    words: query[KEYS.words] ?? "",
    hour: pick(query[KEYS.hour], HOURS, ""),
    weekday: pick(query[KEYS.weekday], WEEKDAYS, ""),
  };
}

/** Whether `filters` narrows anything (the sort only orders): a purge needs it to. */
export function filtersNarrow(filters: HistoryFilterState): boolean {
  return Boolean(
    filters.search ||
      filters.host ||
      filters.session.trim() ||
      filters.cwd ||
      filters.fromDate ||
      filters.toDate ||
      filters.status ||
      filters.author ||
      wordList(filters.words).length ||
      filters.hour ||
      filters.weekday
  );
}

/** The first words of `words`, trimmed, without blanks or repeats. */
export function wordList(words: string): string[] {
  return [...new Set(words.split(",").map((w) => w.trim()).filter(Boolean))];
}

/**
 * The filters as the history API takes them (query string or JSON body), with
 * the date bounds already worked out ({@link dateBounds}): the same for
 * History's list and a purge of it, so the two cannot read a filter apart.
 */
export function filtersToApi(filters: HistoryFilterState, bounds: { from?: number; to?: number }): Record<string, string> {
  const params: Record<string, string> = {};
  if (filters.search) {
    params.search = filters.search;
    if (filters.match !== "contains") params.match = filters.match;
  }
  if (filters.host) params.hostname = filters.host;
  if (filters.status) params.status = filters.status;
  if (filters.session.trim()) params.session = filters.session.trim();
  if (filters.cwd) params.cwd = filters.cwd;
  if (bounds.from !== undefined) params.from = String(bounds.from);
  if (bounds.to !== undefined) params.to = String(bounds.to);
  if (filters.author) params.author = filters.author;
  const words = wordList(filters.words);
  if (words.length > 0) params.words = words.join(",");
  if (filters.hour) params.hour = filters.hour;
  if (filters.weekday) params.weekday = filters.weekday;
  // The zone the hour and weekday are meant in (this browser's, as the
  // Overview's), and that dates are named in where a purge describes them.
  if (filters.hour || filters.weekday || params.from !== undefined || params.to !== undefined) {
    params.tz = browserTimeZone();
  }
  return params;
}

/** {@link filtersToApi} for a JSON body: the numeric fields as numbers. */
export function filtersToBody(filters: HistoryFilterState, bounds: { from?: number; to?: number }): Record<string, string | number> {
  const numeric = new Set(["from", "to", "hour", "weekday"]);
  return Object.fromEntries(
    Object.entries(filtersToApi(filters, bounds)).map(([k, v]) => [k, numeric.has(k) ? Number(v) : v])
  );
}

/** A link to History showing `filters` (the rest at their defaults). */
export function historyHref(filters: Partial<HistoryFilterState>): string {
  return toHash("history", [], filtersToQuery({ ...DEFAULT_FILTERS, ...filters }));
}

/**
 * Local midnight of a `yyyy-mm-dd` date input, plus `days`, as epoch ms.
 *
 * Built from parts rather than `new Date("yyyy-mm-dd")`, which parses as UTC
 * midnight and shifts the range by the user's offset — a "from today" filter
 * west of Greenwich would include yesterday evening.
 */
export function localDayStart(value: string, days = 0): number | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return undefined;
  // setFullYear, not the Date constructor: the constructor reads years 0-99
  // as 1900-1999, so "0099-01-01" became a valid-looking 1999 bound.
  const d = new Date(2000, 0, 1);
  d.setFullYear(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + days);
  return d.getTime();
}

/**
 * Latest epoch millisecond the history API accepts as a bound: the last one an
 * int64 of nanoseconds holds (routeApi.ts, GET /history).
 */
const MAX_BOUND_MS = 9_223_372_036_854;

/**
 * The `from` and `to` query bounds for the From and To date fields, or which
 * field cannot be sent.
 *
 * Checked here because the API refuses a bound outside 0..MAX_BOUND_MS, and a
 * refused load clears the rows and the selection: a From of 1969-12-31 (a
 * negative bound) wiped a selection the user had built across pages. Local
 * midnight east of Greenwich is before the epoch on 1 January 1970 too, so the
 * message names the limit in UTC.
 */
export function dateBounds(
  fromDate: string,
  toDate: string
): { ok: true; from?: number; to?: number } | { ok: false; field: "from" | "to"; message: string } {
  const from = localDayStart(fromDate);
  // Through the end of the chosen day: the server's bound is exclusive.
  const to = localDayStart(toDate, 1);
  const outside = (v: number | undefined) => v !== undefined && (v < 0 || v > MAX_BOUND_MS);
  const limits = "History can be filtered between 1 January 1970 and 11 April 2262 (UTC).";
  if (outside(from)) return { ok: false, field: "from", message: `From is out of range. ${limits}` };
  if (outside(to)) return { ok: false, field: "to", message: `To is out of range. ${limits}` };
  return { ok: true, from, to };
}
