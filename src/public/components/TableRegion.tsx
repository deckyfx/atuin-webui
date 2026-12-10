import React from "react";

interface Props {
  /** Accessible name for the scrollable region — usually the table's label. */
  label: string;
  children: React.ReactNode;
}

/**
 * Scrollable, bordered frame for a data table.
 *
 * Replaces an `overflow-hidden` wrapper that clipped wide tables on narrow
 * screens with no way to reach the cut-off columns. Now the region scrolls
 * (see `.table-region` in styles.css: bounded height, sticky header, and a
 * container so narrow layouts follow the table's own width).
 *
 * It is a named region with tabIndex 0 because a scroll container with no
 * focusable content cannot otherwise be scrolled from the keyboard.
 *
 * Tables opt into the narrow stacked layout with `data-stack` on the <table>
 * and a `data-label` on each cell, which carries the column name once the
 * header row is hidden.
 */
export function TableRegion({ label, children }: Props) {
  return (
    <div
      role="region"
      aria-label={label}
      tabIndex={0}
      className="table-region rounded-xl border border-line"
    >
      {children}
    </div>
  );
}
