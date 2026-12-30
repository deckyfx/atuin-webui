import { toHash } from "../stores/route-store";

/** How the search matches the command; see history-query.ts on the server. */
export type SearchMatch = "prefix" | "contains" | "suffix" | "exact";
/** A run's outcome, as atuin defines it; "" is any. */
export type StatusKey = "" | "success" | "failed" | "unknown";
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
};

const MATCHES: readonly SearchMatch[] = ["prefix", "contains", "suffix", "exact"];
const STATUSES: readonly StatusKey[] = ["success", "failed", "unknown"];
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
  };
}

/** A link to History showing `filters` (the rest at their defaults). */
export function historyHref(filters: Partial<HistoryFilterState>): string {
  return toHash("history", [], filtersToQuery({ ...DEFAULT_FILTERS, ...filters }));
}
