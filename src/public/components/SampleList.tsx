import React, { useState } from "react";

/** Where the open/closed choice is kept, so closing one sample closes them all. */
const STORAGE_KEY = "atuin-dashboard:sample-open";

function initiallyOpen(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY) !== "0";
  } catch {
    return true;
  }
}

/**
 * A purge's sample, which can be closed: a native <details>, open until the
 * user closes one, after which samples stay closed (remembered in this
 * browser) until one is opened again.
 */
export function SampleList({
  label = "Sample",
  more,
  children,
}: {
  label?: string;
  /** How many beyond those listed: "…and 120 more". */
  more?: number;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(initiallyOpen);
  return (
    <details
      open={open}
      onToggle={(e) => {
        const next = e.currentTarget.open;
        setOpen(next);
        try {
          localStorage.setItem(STORAGE_KEY, next ? "1" : "0");
        } catch {
          // Storage refused (private mode): the choice lasts for this view.
        }
      }}
      className="rounded-lg border border-line bg-surface"
    >
      <summary className="cursor-pointer select-none px-3 py-2 text-xs text-ink-subtle hover:text-ink">{label}</summary>
      <div className="max-h-56 overflow-y-auto border-t border-line px-3 py-2">
        {children}
        {more !== undefined && more > 0 && (
          <p className="mt-2 text-xs text-ink-subtle">…and {more.toLocaleString()} more</p>
        )}
      </div>
    </details>
  );
}
