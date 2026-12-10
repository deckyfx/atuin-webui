/**
 * Visualization tokens.
 *
 * These resolve through CSS custom properties rather than literal hex, so the
 * charts follow the theme switcher. Both light and dark steps are validated as
 * sets against their own surface -- see styles.css for the measured figures.
 *
 * SVG presentation attributes do not accept var(), so consumers must apply
 * these through `style`, not `fill="..."`.
 */
export const SERIES = [
  "var(--c-series-1)",
  "var(--c-series-2)",
  "var(--c-series-3)",
] as const;

/** Single hue for magnitude-only charts (one series needs no legend). */
export const ACCENT = "var(--c-series-1)";

/** Recessive grid ink. */
export const GRID = "var(--c-grid)";

/** Assigns a stable colour per entity, so filtering never repaints survivors. */
export function seriesColor(index: number): string {
  return SERIES[index % SERIES.length] ?? ACCENT;
}

/** A labelled gridline: its text and its distance from the top of the plot. */
export interface GridTick {
  /** Keyed by position, not value: two ticks can carry the same text. */
  id: "top" | "mid";
  label: string;
  top: number;
}

/**
 * The two labelled gridlines of a column chart, at the full and half height
 * of the plot area (`plot` is that area's share of `height`).
 *
 * The midpoint is labelled with what it sits at, max / 2, not a rounded
 * count: with max = 1 the rounded label read "1" on both lines, and with
 * max = 7 the line at 3.5 read "4". Counts are whole, so the half is at most
 * one decimal place.
 */
export function gridTicks(max: number, height: number, plot: number): GridTick[] {
  return [
    { id: "top", label: max.toLocaleString(), top: (1 - plot) * height },
    {
      id: "mid",
      label: (max / 2).toLocaleString(undefined, { maximumFractionDigits: 1 }),
      top: (1 - plot / 2) * height,
    },
  ];
}

/**
 * The column a chart shows the value of: the hovered one, else the focused
 * one, else none.
 *
 * Kept as two inputs rather than one shared slot: a pointer leaving the plot
 * cleared the slot, which hid the tooltip and highlight for a column that
 * still had keyboard focus.
 */
export function shownColumn(hover: number | null, focus: number | null): number | null {
  return hover ?? focus;
}
