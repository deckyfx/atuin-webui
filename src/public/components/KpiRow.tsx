import React from "react";
import type { InsightKpis } from "../lib/insights";
import {
  formatDate,
  formatDuration,
  formatInstant,
  formatPct,
  hourRange,
} from "../lib/insights";

/** The tiles, by what they count: a caller links any of them. */
export type KpiKey = "busiestDay" | "busiestHour" | "unique" | "perSession" | "time" | "firstSeen" | "lastSeen";

interface Props {
  /** null while loading: the tiles keep their size and show a dash. */
  kpis: InsightKpis | null;
  /** Where each tile leads (History filtered to it), when it leads anywhere. */
  links?: Partial<Record<KpiKey, string>>;
}

interface Tile {
  key: KpiKey;
  label: string;
  value: string;
  sub?: string;
}

/**
 * Headline usage figures as compact tiles.
 *
 * Smaller than StatCard on purpose: seven values, several of them dates,
 * do not fit StatCard's 3xl numerals at a quarter width. Auto-fit columns let
 * the row wrap to whatever the page width allows instead of fixing a count.
 */
export function KpiRow({ kpis, links }: Props) {
  const k = kpis;
  const tiles: Tile[] = [
    {
      key: "busiestDay",
      label: "Busiest day",
      value: k?.busiestDay ? formatDate(k.busiestDay.date) : "—",
      sub: k?.busiestDay ? `${k.busiestDay.count.toLocaleString()} commands` : undefined,
    },
    {
      key: "busiestHour",
      label: "Busiest hour",
      value: k?.busiestHour ? hourRange(k.busiestHour.hour) : "—",
      sub: k?.busiestHour
        ? `${formatPct(k.busiestHour.count, k.total)} of all commands`
        : undefined,
    },
    {
      key: "unique",
      label: "Unique commands",
      value: k ? formatPct(k.unique, k.total) : "—",
      sub: k ? `${k.unique.toLocaleString()} distinct` : undefined,
    },
    {
      key: "perSession",
      label: "Per session",
      value:
        k && k.sessions > 0
          ? (k.total / k.sessions).toLocaleString(undefined, { maximumFractionDigits: 1 })
          : "—",
      sub: k ? `avg over ${k.sessions.toLocaleString()} sessions` : undefined,
    },
    {
      key: "time",
      label: "Time in commands",
      value: k ? formatDuration(k.secondsInCommands) : "—",
      // Named, because the figure silently excludes untimed entries
      // (imports, commands still running) and should say how many it covers.
      sub: k ? `${k.timedCommands.toLocaleString()} timed commands` : undefined,
    },
    {
      key: "firstSeen",
      label: "First seen",
      value: k?.firstSeenMs != null ? formatInstant(k.firstSeenMs) : "—",
    },
    {
      key: "lastSeen",
      label: "Last seen",
      value: k?.lastSeenMs != null ? formatInstant(k.lastSeenMs) : "—",
    },
  ];

  return (
    // A list: seven parallel figures read better announced as "list, 7 items"
    // than as a run of unrelated paragraphs.
    <ul className="grid grid-cols-[repeat(auto-fit,minmax(11rem,1fr))] gap-3" aria-label="Usage figures">
      {tiles.map((t) => {
        const href = links?.[t.key];
        const body = (
          <>
            <p className="text-xs font-medium uppercase tracking-wider text-ink-muted">{t.label}</p>
            <p className="mt-1 text-lg font-semibold tabular-nums text-ink">{t.value}</p>
            {t.sub && <p className="text-xs tabular-nums text-ink-subtle">{t.sub}</p>}
          </>
        );
        return (
          <li key={t.key} className="rounded-xl border border-line bg-raised">
            {href ? (
              <a href={href} className="block rounded-xl px-4 py-3 hover:bg-hover">
                {body}
              </a>
            ) : (
              <div className="px-4 py-3">{body}</div>
            )}
          </li>
        );
      })}
    </ul>
  );
}
