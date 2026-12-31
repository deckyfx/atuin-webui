import React, { useState } from "react";
import { ACCENT } from "./viz";
import { WEEK_ORDER, hourLabel, hourRange, weekdayLabel } from "../lib/insights";

interface Props {
  /** heatmap[weekday][hour], weekday 0 = Sunday, as the API sends it. */
  data: number[][];
  /** Shown in the accessible summary, so a reader knows whose clock this is. */
  timeZone: string;
  /** Where a cell leads (History filtered to that weekday and hour). */
  hrefFor?: (day: number, hour: number) => string;
}

/**
 * The five shades, faintest first: how much accent, mixed into which token.
 *
 * A single-hue scale built from the existing tokens: mixing in oklch keeps the
 * hue steady while lightness steps, and mixing toward the card surface or
 * toward the ink makes it follow the theme (blue-to-navy on light,
 * blue-to-pale on dark) without a second palette. Five steps rather than a
 * continuous ramp so the legend can show exactly what each shade means.
 *
 * The cells carry no labels, so every shade must stand off the raised card at
 * 3:1 on its own. The ramp used to start at 18% accent into the surface, which
 * measured 1.24:1 (light) and 1.21:1 (dark); a count of 1 was barely visible
 * and hard to tell from the zero tone. It now starts at the accent's 3:1 point
 * and darkens (light) or brightens (dark) toward the ink. Measured on raised,
 * light: 3.11, 4.22, 5.94, 8.41, 11.34; dark: 3.72, 5.15, 6.97, 9.21, 11.65.
 * Adjacent shades differ by at least 0.069 in OKLCH lightness in both themes.
 * Changing a step, the accent or the surfaces means re-measuring these.
 */
const STEPS = [
  { into: "var(--c-raised)", accent: 82 },
  { into: "var(--c-raised)", accent: 100 },
  { into: "var(--c-ink)", accent: 78 },
  { into: "var(--c-ink)", accent: 56 },
  { into: "var(--c-ink)", accent: 36 },
] as const;

function stepColor(step: number): string {
  const s = STEPS[step];
  return s ? `color-mix(in oklch, ${ACCENT} ${s.accent}%, ${s.into})` : "var(--c-hover)";
}

/**
 * Which step a count falls in.
 *
 * Square-root scaled: command counts are heavily skewed (a few working hours
 * dwarf the rest), and a linear scale paints everything but the peak in the
 * palest shade.
 */
export function stepOf(count: number, max: number): number {
  if (count <= 0 || max <= 0) return -1;
  return Math.min(STEPS.length - 1, Math.floor(Math.sqrt(count / max) * STEPS.length));
}

/**
 * The legend: each shade a count can actually be drawn in, with the smallest
 * count that gets it.
 *
 * Derived by asking {@link stepOf} rather than inverting its formula. The
 * closed form `ceil(max * (step / 5) ** 2)` disagreed with it twice over:
 * float error (max 25: 0.2 ** 2 * 25 = 1.0000000000000002, so the legend said
 * the second shade starts at 2 while a count of 1 was drawn in it), and small
 * peaks (max 3: only shades 2 and 4 are reachable, yet five swatches were
 * listed, three of them "1+"). Steps no integer count reaches are omitted.
 *
 * stepOf is non-decreasing in the count, so each boundary is a binary search
 * over 1..max — cheap even for a peak in the millions.
 */
export function legendSteps(max: number): Array<{ step: number; from: number }> {
  const out: Array<{ step: number; from: number }> = [];
  if (max < 1) return out;
  for (let step = 0; step < STEPS.length; step++) {
    // Smallest count whose step is at least `step`.
    let lo = 1;
    let hi = max;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (stepOf(mid, max) >= step) hi = mid;
      else lo = mid + 1;
    }
    // If it overshoots, no count lands on this step exactly.
    if (stepOf(lo, max) === step) out.push({ step, from: lo });
  }
  return out;
}

/**
 * Hour × weekday density.
 *
 * The grid itself is one image with a summary as its accessible name — 168
 * focus stops would be unusable — and the exact figures are one click away in
 * a table view that is the same for everyone, sighted keyboard users included.
 * Zero is drawn in the neutral hover tone, not the palest accent step, so
 * "never" and "rarely" are distinguishable.
 */
export function Heatmap({ data, timeZone, hrefFor }: Props) {
  const [hover, setHover] = useState<{ day: number; hour: number } | null>(null);
  const max = Math.max(0, ...data.flat());

  if (max === 0) {
    return <p className="py-10 text-center text-sm text-ink-subtle">Nothing recorded.</p>;
  }

  // The summary names the peak and the quietest weekday: the two things a
  // glance at the grid tells a sighted reader first.
  let peak = { day: 0, hour: 0, count: -1 };
  data.forEach((row, day) =>
    row.forEach((count, hour) => {
      if (count > peak.count) peak = { day, hour, count };
    })
  );
  const totals = WEEK_ORDER.map((d) => ({ d, n: (data[d] ?? []).reduce((a, b) => a + b, 0) }));
  const quietest = totals.reduce((a, b) => (b.n < a.n ? b : a));
  const summary =
    `Commands by weekday and hour, in ${timeZone}. ` +
    `Busiest: ${weekdayLabel(peak.day, "long")} ${hourRange(peak.hour)}, ` +
    `${peak.count.toLocaleString()} commands. ` +
    `Quietest day: ${weekdayLabel(quietest.d, "long")}. Open the table view for every value.`;

  const active = hover ? { ...hover, count: data[hover.day]?.[hover.hour] ?? 0 } : null;

  return (
    <div className="space-y-3">
      <div className="relative">
        <div
          role="img"
          aria-label={summary}
          className="grid gap-[2px] grid-cols-[2.5rem_repeat(24,minmax(0,1fr))]"
          onMouseLeave={() => setHover(null)}
        >
          {WEEK_ORDER.map((day) => (
            <React.Fragment key={day}>
              <span className="pr-2 text-right text-[11px] leading-5 text-ink-subtle" aria-hidden="true">
                {weekdayLabel(day)}
              </span>
              {(data[day] ?? []).map((count, hour) => {
                const step = stepOf(count, max);
                const cell = {
                  className: `h-5 rounded-[3px]${hrefFor ? " hover:outline hover:outline-2 hover:outline-ink" : ""}`,
                  style: { background: step < 0 ? "var(--c-hover)" : stepColor(step) },
                  onMouseEnter: () => setHover({ day, hour }),
                  "aria-hidden": true as const,
                };
                // A pointer shortcut only: the grid is one image to assistive
                // tech, and the table view below carries the same links.
                return hrefFor ? (
                  <a key={hour} href={hrefFor(day, hour)} tabIndex={-1} {...cell} />
                ) : (
                  <span key={hour} {...cell} />
                );
              })}
            </React.Fragment>
          ))}
          <span aria-hidden="true" />
          {Array.from({ length: 24 }, (_, hour) => (
            <span key={hour} className="text-[10px] tabular-nums text-ink-subtle" aria-hidden="true">
              {hour % 3 === 0 ? hourLabel(hour).slice(0, 2) : ""}
            </span>
          ))}
        </div>

        {active && (
          <div className="absolute -top-8 left-0 right-0 flex justify-center pointer-events-none">
            <div className="rounded-md bg-hover border border-line-strong px-2.5 py-1 text-xs tabular-nums shadow-lg">
              <span className="text-ink font-semibold">{active.count.toLocaleString()}</span>
              <span className="text-ink-muted ml-1.5">
                {weekdayLabel(active.day, "long")} {hourRange(active.hour)}
              </span>
            </div>
          </div>
        )}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3">
        {/* Legend: each swatch carries its lower bound in text, so the scale
            is readable without judging shades against each other. */}
        <ul className="flex items-center gap-2 text-[11px] tabular-nums text-ink-subtle" aria-label="Colour scale">
          <li className="flex items-center gap-1">
            <span className="inline-block h-3 w-3 rounded-[3px]" style={{ background: "var(--c-hover)" }} aria-hidden="true" />
            0
          </li>
          {legendSteps(max).map(({ step, from }) => (
            <li key={step} className="flex items-center gap-1">
              <span className="inline-block h-3 w-3 rounded-[3px]" style={{ background: stepColor(step) }} aria-hidden="true" />
              {from.toLocaleString()}+
            </li>
          ))}
        </ul>

        {/* min-w-0: as a flex item its minimum width was the table's, so
            opening it widened the page instead of scrolling the region. */}
        <details className="text-xs min-w-0">
          <summary className="text-ink-muted hover:text-ink">Table view</summary>
          <div className="mt-2 max-w-full overflow-x-auto" tabIndex={0} role="region" aria-label="Commands by weekday and hour, table">
            <table className="text-[11px] tabular-nums">
              <caption className="sr-only">Commands by weekday (rows) and hour (columns), {timeZone}</caption>
              <thead>
                <tr>
                  <td />
                  {Array.from({ length: 24 }, (_, h) => (
                    <th key={h} scope="col" className="px-1 font-medium text-ink-muted">
                      {hourLabel(h).slice(0, 2)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {WEEK_ORDER.map((day) => (
                  <tr key={day}>
                    <th scope="row" className="pr-2 text-left font-medium text-ink-muted">
                      {weekdayLabel(day)}
                    </th>
                    {(data[day] ?? []).map((count, h) => (
                      <td key={h} className="px-1 text-right text-ink">
                        {hrefFor ? (
                          <a
                            href={hrefFor(day, h)}
                            aria-label={`${weekdayLabel(day, "long")} ${hourRange(h)}: ${count.toLocaleString()} commands, show in History`}
                            className="underline-offset-2 hover:underline"
                          >
                            {count.toLocaleString()}
                          </a>
                        ) : (
                          count.toLocaleString()
                        )}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      </div>
    </div>
  );
}
