import React, { useState } from "react";
import { ACCENT, GRID, gridTicks, shownColumn } from "./viz";

/** One column. */
export interface Column {
  /** Stable React key. */
  key: string;
  value: number;
  /** Axis text; omit to leave the slot unlabelled. */
  tick?: string;
  /** Full accessible name, e.g. "09:00–10:00: 1,204 commands". */
  description: string;
  /** Where the column leads (History filtered to its bucket). */
  href?: string;
}

interface Props {
  columns: Column[];
  /** Accessible name for the whole chart. */
  label: string;
  height?: number;
  /** Shown instead of the plot when every value is zero. */
  emptyText?: string;
}

/**
 * Magnitude over ordered buckets (hours of the day, recent dates).
 *
 * One series in the accent hue, no legend, two labelled gridlines, focusable
 * columns with an exact value on hover or focus, with caller-supplied ticks
 * and accessible names, since the buckets are not always days.
 */
export function ColumnChart({ columns, label, height = 160, emptyText = "Nothing recorded." }: Props) {
  // Tracked apart so the pointer leaving the plot falls back to the column
  // that still has keyboard focus; see shownColumn.
  const [hover, setHover] = useState<number | null>(null);
  const [focus, setFocus] = useState<number | null>(null);

  if (columns.every((c) => c.value === 0)) {
    return (
      <div style={{ height }} className="flex items-center justify-center text-ink-subtle text-sm">
        {emptyText}
      </div>
    );
  }

  const max = Math.max(...columns.map((c) => c.value), 1);
  const GAP = 0.5;
  const slot = 100 / columns.length;
  const barW = Math.max(slot - GAP, 0.5);
  const PLOT = 0.86;
  const ticks = gridTicks(max, height, PLOT);
  const shown = shownColumn(hover, focus);
  const active = shown === null ? null : columns[shown];

  return (
    <div className="relative pl-10">
      {ticks.map((t) => (
        <span
          key={t.id}
          className="absolute left-0 -translate-y-1/2 text-[10px] tabular-nums text-ink-subtle"
          style={{ top: t.top }}
        >
          {t.label}
        </span>
      ))}
      <svg
        width="100%"
        height={height}
        viewBox={`0 0 100 ${height}`}
        preserveAspectRatio="none"
        className="block overflow-visible"
        role="group"
        aria-label={label}
      >
        {[0.5, 1].map((f) => (
          <line
            key={f}
            x1={0}
            x2={100}
            y1={height - f * height * PLOT}
            y2={height - f * height * PLOT}
            style={{ stroke: GRID }}
            strokeWidth={1}
            vectorEffect="non-scaling-stroke"
          />
        ))}
        {columns.map((c, i) => {
          const h = Math.max((c.value / max) * height * PLOT, c.value > 0 ? 2 : 0);
          const x = i * slot;
          return (
            <g key={c.key}>
              {/* Hit target spans the full slot, larger than the mark, and is
                  the focus stop that carries the exact value: a link when the
                  column leads somewhere, an image otherwise. */}
              {c.href ? (
                <a
                  href={c.href}
                  aria-label={`${c.description}, show in History`}
                  onMouseEnter={() => setHover(i)}
                  onMouseLeave={() => setHover(null)}
                  onFocus={() => setFocus(i)}
                  onBlur={() => setFocus(null)}
                >
                  <rect x={x} y={0} width={slot} height={height} fill="transparent" className="cursor-pointer" />
                </a>
              ) : (
                <rect
                  x={x}
                  y={0}
                  width={slot}
                  height={height}
                  fill="transparent"
                  tabIndex={0}
                  role="img"
                  aria-label={c.description}
                  onMouseEnter={() => setHover(i)}
                  onMouseLeave={() => setHover(null)}
                  onFocus={() => setFocus(i)}
                  onBlur={() => setFocus(null)}
                />
              )}
              <rect
                x={x}
                y={height - h}
                width={barW}
                height={h}
                rx={1.5}
                style={{ fill: ACCENT }}
                opacity={shown === null || shown === i ? 1 : 0.45}
                pointerEvents="none"
              />
            </g>
          );
        })}
      </svg>

      {/* Ticks sit in equal-width cells aligned with the slots above, so a
          label is always under its own column whatever the width. The last
          cell's label is end-aligned: a cell is narrower than a date, and a
          start-aligned one ran past the chart's right edge on narrow screens.
          (justify-end, not text-right: an overflowing line ignores
          text-align and still spills toward the end.) */}
      <div className="flex mt-2 text-[11px] tabular-nums text-ink-subtle" aria-hidden="true">
        {columns.map((c, i) => (
          <span
            key={c.key}
            className={`flex-1 min-w-0 overflow-visible whitespace-nowrap${
              i === columns.length - 1 ? " flex justify-end" : ""
            }`}
          >
            {c.tick ?? ""}
          </span>
        ))}
      </div>

      {active && (
        <div className="absolute -top-1 left-0 right-0 flex justify-center pointer-events-none">
          <div className="rounded-md bg-hover border border-line-strong px-2.5 py-1 text-xs tabular-nums text-ink shadow-lg">
            {active.description}
          </div>
        </div>
      )}
    </div>
  );
}
