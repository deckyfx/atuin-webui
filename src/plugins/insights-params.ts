import { t } from "elysia";
import { AuthorSplitUnavailableError, type AuthorFilter } from "../stores/insights-store";
import { isValidTimeZone } from "../lib/zone-clock";

/**
 * Request schemas and error mapping for the Insights routes in routeApi.ts.
 *
 * In their own module so the route file gains one contiguous block rather
 * than helpers scattered above the plugin definition — schemas are consumed
 * while the route chain is built, so they cannot live below it.
 */

/** human / agent / all; mirrors {@link AuthorFilter}. */
export const authorFilterSchema = t.Union([
  t.Literal("all"),
  t.Literal("human"),
  t.Literal("agent"),
]);

/**
 * Query for the zone-bucketed insight routes.
 *
 * `tz` is an IANA name such as "Europe/Berlin". The pattern admits only the
 * characters those names use; whether the zone exists is checked against Intl
 * in {@link insightsGuard}, since no pattern can know the zone database.
 */
export const insightsQuerySchema = t.Object({
  tz: t.Optional(t.String({ minLength: 1, maxLength: 64, pattern: "^[A-Za-z0-9_+\\-/]+$" })),
  author: t.Optional(authorFilterSchema),
});

/** Query for the normalised most-run list. */
export const topCommandsQuerySchema = t.Object({
  author: t.Optional(authorFilterSchema),
  limit: t.Optional(t.Numeric({ minimum: 1, maximum: 100 })),
});

/**
 * Runs an insight query with request-level failures mapped to 400.
 *
 * Both failures are the caller asking for something this deployment cannot
 * answer — a zone the runtime does not know, or a human/agent filter on a
 * history that predates atuin's author columns — so neither is a 500. Any
 * other error propagates to the plugin's handler (503 for a missing history).
 *
 * @param tz omitted means UTC, which is at least unambiguous.
 */
export async function insightsGuard<T>(
  query: { tz?: string; author?: AuthorFilter },
  set: { status?: number | string },
  run: (tz: string, author: AuthorFilter) => T | Promise<T>
): Promise<T | { message: string }> {
  const tz = query.tz ?? "UTC";
  if (!isValidTimeZone(tz)) {
    set.status = 400;
    return { message: `Unknown time zone: ${tz}` };
  }
  try {
    return await run(tz, query.author ?? "all");
  } catch (err) {
    if (!(err instanceof AuthorSplitUnavailableError)) throw err;
    set.status = 400;
    return { message: err.message };
  }
}
