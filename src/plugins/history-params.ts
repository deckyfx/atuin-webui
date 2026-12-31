import { t, type Static } from "elysia";
import type { HistoryFilters } from "../stores/history-query";
import { isValidTimeZone } from "../lib/zone-clock";

/**
 * History's filters as the API takes them: the list's query string, and the
 * body of a filter preview or purge. One schema for all three, so what the
 * list shows and what a purge of it reaches are read the same way.
 */
export const historyFiltersSchema = t.Object({
  // As long as a stored command can be: the Overview links to a command by
  // its exact text.
  search: t.Optional(t.String({ maxLength: 1_000_000 })),
  match: t.Optional(t.Union([t.Literal("prefix"), t.Literal("contains"), t.Literal("suffix"), t.Literal("exact")])),
  hostname: t.Optional(t.String({ maxLength: 512 })),
  // t.Numeric coerces and *validates*: as t.String() these reached
  // Number() unchecked, so "abc" became NaN and silently changed the query.
  exit: t.Optional(t.Numeric()),
  status: t.Optional(
    t.Union([t.Literal("success"), t.Literal("failed"), t.Literal("unknown"), t.Literal("unsuccessful")])
  ),
  session: t.Optional(t.String({ maxLength: 128 })),
  cwd: t.Optional(t.String({ maxLength: 4096 })),
  // Whole epoch milliseconds; `to` is exclusive. Integer, not Numeric: the
  // store converts to nanoseconds by truncating, so `from=1.5` would silently
  // mean 1 and admit a row at 1.2ms. The maximum is the last millisecond an
  // int64 of nanoseconds holds (April 2262); past it there is no timestamp
  // to compare with.
  from: t.Optional(t.Integer({ minimum: 0, maximum: 9_223_372_036_854 })),
  to: t.Optional(t.Integer({ minimum: 0, maximum: 9_223_372_036_854 })),
  author: t.Optional(t.Union([t.Literal("human"), t.Literal("agent")])),
  /** First words, comma-separated: `cd,ls,pwd`. */
  words: t.Optional(t.String({ maxLength: 4096 })),
  hour: t.Optional(t.Integer({ minimum: 0, maximum: 23 })),
  weekday: t.Optional(t.Integer({ minimum: 0, maximum: 6 })),
  /** IANA zone for the hour and weekday; checked against Intl below. */
  tz: t.Optional(t.String({ minLength: 1, maxLength: 64, pattern: "^[A-Za-z0-9_+\\-/]+$" })),
});

export type HistoryFiltersParams = Static<typeof historyFiltersSchema>;

/**
 * The filters of a preview or purge body. Elysia's normalising drops keys a
 * schema does not declare, even from a strict one, so a misspelt filter
 * (`cwdPrefix` for `cwd`) would vanish and the purge reach further than asked.
 * This variant lets unknown keys through for {@link unknownFilterKeys} to refuse.
 */
export const historyFiltersBodySchema = t.Object(historyFiltersSchema.properties, { additionalProperties: true });

/** The keys of a filter body that no filter has, to refuse rather than ignore. */
export function unknownFilterKeys(body: object): string[] {
  return Object.keys(body).filter((key) => !Object.hasOwn(historyFiltersSchema.properties, key));
}

/** The 400 message for a body's unknown filter keys, or null when there are none. */
export function unknownFiltersMessage(body: object): string | null {
  const unknown = unknownFilterKeys(body);
  return unknown.length === 0 ? null : `Unknown filter${unknown.length > 1 ? "s" : ""}: ${unknown.join(", ")}`;
}

/**
 * The store's filters for validated params, or why they cannot be applied:
 * an hour or weekday needs a zone the runtime knows, as Insights' do.
 */
export function toHistoryFilters(
  params: HistoryFiltersParams
): { ok: true; filters: HistoryFilters } | { ok: false; message: string } {
  if (params.tz !== undefined && !isValidTimeZone(params.tz)) {
    return { ok: false, message: `Unknown time zone: ${params.tz}` };
  }
  const words = (params.words ?? "")
    .split(",")
    .map((w) => w.trim())
    .filter(Boolean);
  return {
    ok: true,
    filters: {
      search: params.search,
      match: params.match,
      hostname: params.hostname,
      exit: params.exit,
      status: params.status,
      session: params.session,
      cwdPrefix: params.cwd,
      from: params.from,
      to: params.to,
      author: params.author,
      ...(words.length > 0 ? { words } : {}),
      hour: params.hour,
      weekday: params.weekday,
      timeZone: params.tz,
    },
  };
}
