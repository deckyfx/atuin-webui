import React, { useState } from "react";
import { AlertTriangle, ExternalLink } from "lucide-react";
import { DEFAULT_FILTERS, historyHref, type StatusKey } from "../lib/history-filters";
import type { PurgeRequest, StartAnswer } from "../lib/purge-job";
import { FilterPurge } from "./FilterPurge";

/**
 * Cleanup by outcome: commands that failed, or whose exit was never recorded,
 * or both. Never those that succeeded. A purge of History's Outcome filter,
 * so it removes only commands whose every run has the chosen outcome; one
 * that also succeeded somewhere is kept whole (FilterPurge says how many).
 */
export function OutcomeCleanup({
  startJob,
  onStarted,
}: {
  startJob: (spec: PurgeRequest) => Promise<StartAnswer>;
  onStarted: (answer: StartAnswer) => void;
}) {
  const [failed, setFailed] = useState(true);
  const [unknown, setUnknown] = useState(false);
  const status: StatusKey = failed && unknown ? "unsuccessful" : failed ? "failed" : unknown ? "unknown" : "";
  const filters = { ...DEFAULT_FILTERS, status };

  return (
    <section aria-labelledby="outcome-cleanup-title" className="rounded-xl border border-line bg-raised p-5">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <h2 id="outcome-cleanup-title" className="text-sm font-semibold text-ink">
            By outcome
          </h2>
          <p className="mt-1 text-xs text-ink-muted">
            Commands that failed, or whose exit was never recorded. Commands that succeeded are never offered here.
          </p>
        </div>
        {status && (
          <a
            href={historyHref({ status })}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-line px-2.5 py-1.5 text-xs text-ink-muted hover:bg-hover hover:text-ink"
          >
            <ExternalLink size={13} aria-hidden="true" />
            See them in History
          </a>
        )}
      </div>
      <fieldset className="mt-3 flex flex-wrap gap-4 text-sm text-ink">
        <legend className="sr-only">Which outcomes</legend>
        <label className="inline-flex items-center gap-2">
          <input type="checkbox" checked={failed} onChange={(e) => setFailed(e.target.checked)} />
          Failed
        </label>
        <label className="inline-flex items-center gap-2">
          <input type="checkbox" checked={unknown} onChange={(e) => setUnknown(e.target.checked)} />
          Exit unknown
        </label>
      </fieldset>
      {unknown && (
        <p className="mt-2 inline-flex items-start gap-1.5 text-xs text-warn">
          <AlertTriangle size={13} className="mt-0.5 shrink-0" aria-hidden="true" />
          An unknown exit is history imported from a shell's own file, or a command that was still running. Often most
          of a history; the preview and the confirmation say how many runs.
        </p>
      )}
      <div className="mt-4">
        {status ? (
          <FilterPurge
            filters={filters}
            startJob={startJob}
            onStarted={onStarted}
            title={`Purge ${status === "unsuccessful" ? "failed and unknown-exit" : status === "failed" ? "failed" : "unknown-exit"} commands?`}
          />
        ) : (
          <p className="text-xs text-ink-subtle">Choose at least one outcome.</p>
        )}
      </div>
    </section>
  );
}
