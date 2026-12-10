/**
 * Shared helpers for the Insights page and the Overview KPI row.
 *
 * Response types are imported (type-only, erased at build) from the store
 * that produces them, so the two sides cannot drift the way hand-copied
 * interfaces can.
 */
import type { AuthorFilter } from "../../stores/insights-store";
export type {
  AuthorFilter,
  AuthorSplit,
  FailureStats,
  InsightKpis,
  TimePatterns,
  TopCommandsResult,
} from "../../stores/insights-store";

/**
 * The viewer's IANA zone, sent with every bucketed request.
 *
 * A zone name rather than `getTimezoneOffset()`: the offset is today's, and
 * applying it to last winter's commands puts them an hour off. The server
 * resolves each instant against the zone's own rules.
 */
export function browserTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

/** Query string for the zone-bucketed endpoints. */
export function insightsQuery(author: AuthorFilter): string {
  return new URLSearchParams({ tz: browserTimeZone(), author }).toString();
}

/** Weekday indices (0 = Sunday, as the API sends them) in display order. */
export const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0] as const;

// 2026-01-04 was a Sunday; offsetting from it gives each weekday's name
// without hardcoding English.
const weekdayName = (day: number, style: "short" | "long") =>
  new Date(Date.UTC(2026, 0, 4 + day)).toLocaleDateString(undefined, {
    weekday: style,
    timeZone: "UTC",
  });

/** Localised weekday name for an API weekday index. */
export function weekdayLabel(day: number, style: "short" | "long" = "short"): string {
  return weekdayName(day, style);
}

/** "09:00" — compact, sortable, and unambiguous in every locale. */
export function hourLabel(hour: number): string {
  return `${String(hour).padStart(2, "0")}:00`;
}

/** "09:00–10:00", for accessible names and tooltips. */
export function hourRange(hour: number): string {
  return `${hourLabel(hour)}–${hourLabel((hour + 1) % 24)}`;
}

/**
 * A YYYY-MM-DD local date, rendered without shifting it.
 *
 * The string is already a date in the viewer's zone; parsing it as midnight
 * and formatting in that zone again can roll it back a day, so it is pinned
 * to UTC noon and formatted as UTC.
 */
export function formatDate(date: string): string {
  return new Date(`${date}T12:00:00Z`).toLocaleDateString(undefined, {
    dateStyle: "medium",
    timeZone: "UTC",
  });
}

/** An instant in the viewer's own zone. */
export function formatInstant(epochMs: number): string {
  return new Date(epochMs).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/** A long span of seconds in the unit that keeps it readable. */
export function formatDuration(seconds: number): string {
  const unit = (value: number, u: "minute" | "hour" | "day") =>
    new Intl.NumberFormat(undefined, {
      style: "unit",
      unit: u,
      unitDisplay: "short",
      maximumFractionDigits: value < 10 ? 1 : 0,
    }).format(value);
  if (seconds < 7_200) return unit(seconds / 60, "minute");
  if (seconds < 259_200) return unit(seconds / 3_600, "hour");
  return unit(seconds / 86_400, "day");
}

/** A share as a whole-number percentage; "—" when there is no denominator. */
export function formatPct(part: number, whole: number): string {
  return whole > 0 ? `${Math.round((part / whole) * 100)}%` : "—";
}
