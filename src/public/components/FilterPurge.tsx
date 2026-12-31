import React, { useCallback, useEffect, useRef, useState } from "react";
import { Search, Trash2 } from "lucide-react";
import { errorMessage, hasNumber, postJson } from "../lib/http";
import { dateBounds, filtersNarrow, filtersToBody, type HistoryFilterState } from "../lib/history-filters";
import type { PurgeRequest, StartAnswer } from "../lib/purge-job";
import { usePurgeRunning } from "../stores/purge-job-store";
import { ConfirmDialog } from "./ConfirmDialog";
import { SampleList } from "./SampleList";
import { QueuedScopeNote } from "./QueuePanel";

/** What /api/history/filter-preview answers (history-query's FilterPreview). */
export interface FilterPreviewResult {
  rows: number;
  commands: number;
  removableRows: number;
  removableUnknown: number;
  kept: number;
  keptRows: number;
  sample: Array<{ command: string; copies: number }>;
  keptSample: Array<{ command: string; matched: number; total: number }>;
}

/**
 * A purge of History's filters: preview what it removes and what it keeps,
 * then confirm in a dialog. The filters are read by the server exactly as
 * History's list reads them.
 *
 * atuin deletes a command with every copy, never one run, so only commands
 * whose every live run matches go; one with runs outside the filters is kept
 * whole and counted here, never half-deleted.
 */
export function FilterPurge({
  filters,
  startJob,
  onStarted,
  previewKey = 0,
  title = "Purge these commands?",
}: {
  filters: HistoryFilterState;
  startJob: (spec: PurgeRequest) => Promise<StartAnswer>;
  /** Told what became of a confirmed purge: started, or queued. */
  onStarted: (answer: StartAnswer) => void;
  /** Changing it (above 0) previews at once: filters sent from History. */
  previewKey?: number;
  title?: string;
}) {
  const [preview, setPreview] = useState<FilterPreviewResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  const running = usePurgeRunning() !== null;
  /** Invalidates a preview still out when the filters change. */
  const seq = useRef(0);

  const bounds = dateBounds(filters.fromDate, filters.toDate);
  const narrow = filtersNarrow(filters);
  const body = bounds.ok ? filtersToBody(filters, bounds) : null;
  const key = JSON.stringify(body);

  // Other filters, another scope: the old preview no longer describes them.
  useEffect(() => {
    seq.current += 1;
    setPreview(null);
    setError(null);
    setBusy(false);
  }, [key]);

  const runPreview = useCallback(async () => {
    if (!body || !narrow) return;
    const mine = ++seq.current;
    setBusy(true);
    setError(null);
    try {
      const result = await postJson<FilterPreviewResult>(
        "/api/history/filter-preview",
        { filters: body },
        { expect: hasNumber("rows", "commands", "removableRows", "kept", "keptRows") }
      );
      if (mine === seq.current) setPreview(result);
    } catch (err) {
      if (mine === seq.current) setError(errorMessage(err, "Preview failed."));
    } finally {
      if (mine === seq.current) setBusy(false);
    }
    // `key` stands for `body`; narrow follows from the same filters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, narrow]);

  // Filters sent from History are previewed straight away.
  useEffect(() => {
    if (previewKey > 0) void runPreview();
    // Only when a new set arrives, not on every filter edit.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [previewKey]);

  async function purge() {
    if (!body) return;
    setStarting(true);
    setStartError(null);
    try {
      onStarted(await startJob({ kind: "filter", filters: body }));
      setConfirming(false);
      setPreview(null);
    } catch (err) {
      setStartError(errorMessage(err, "The purge did not start."));
    } finally {
      setStarting(false);
    }
  }

  return (
    <div className="space-y-3">
      <button
        type="button"
        onClick={() => void runPreview()}
        disabled={busy || !narrow || !bounds.ok}
        title={narrow ? undefined : "Set a filter first: with none, a purge would take the whole history."}
        className="inline-flex items-center gap-1.5 rounded-lg bg-hover px-4 py-2 text-sm font-medium text-ink hover:brightness-110 disabled:opacity-40"
      >
        <Search size={14} aria-hidden="true" />
        {busy ? "Counting…" : "Preview purge"}
      </button>
      {error && (
        <p role="alert" className="text-xs text-danger">
          {error}
        </p>
      )}
      {preview && (
        <div className="rounded-lg border border-warn/30 bg-warn-soft p-4 text-sm">
          <p className="text-ink">
            {preview.rows.toLocaleString()} runs match. A purge removes at most{" "}
            <span className="font-semibold">{preview.commands.toLocaleString()}</span> commands (
            {preview.removableRows.toLocaleString()} runs): one that a longer command starts the same way is left, as
            atuin's delete would take both.
          </p>
          {preview.kept > 0 && (
            <p className="mt-1 text-xs text-ink-subtle">
              {preview.kept.toLocaleString()} commands are kept: they also have runs outside these filters, and atuin
              deletes a command with every copy ({preview.keptRows.toLocaleString()} matching runs stay).
            </p>
          )}
          {preview.commands > 0 && (
            <button
              type="button"
              onClick={() => {
                setStartError(null);
                setConfirming(true);
              }}
              className="mt-3 inline-flex items-center gap-1.5 rounded-lg border border-danger/40 bg-danger-soft px-3 py-1.5 text-xs font-medium text-danger hover:brightness-110"
            >
              <Trash2 size={13} aria-hidden="true" />
              Purge {preview.commands.toLocaleString()} commands…
            </button>
          )}
        </div>
      )}
      <ConfirmDialog
        open={confirming && preview !== null}
        title={title}
        confirmLabel={running ? "Queue it" : `Purge ${(preview?.commands ?? 0).toLocaleString()} commands`}
        busy={starting}
        error={startError}
        onConfirm={() => void purge()}
        onClose={() => setConfirming(false)}
      >
        {preview && (
          <>
            <p>
              Removes at most <span className="font-semibold text-ink">{preview.commands.toLocaleString()}</span>{" "}
              commands, {preview.removableRows.toLocaleString()} runs in all. A command that a longer command starts the
              same way is left out (atuin's delete would take both); the outcome says how many.
              {preview.kept > 0 &&
                ` ${preview.kept.toLocaleString()} more match but are kept: they also have runs outside these filters.`}
            </p>
            {preview.removableUnknown > 0 && (
              <p className="rounded-lg border border-danger/40 bg-danger-soft px-3 py-2 text-xs text-danger">
                {preview.removableUnknown.toLocaleString()} of these runs have no recorded exit: history imported from
                a shell's own file, or a command that was still running. Deleting them removes that history too.
              </p>
            )}
            <SampleList more={preview.commands - preview.sample.length}>
              {preview.sample.map((s) => (
                <div key={s.command} className="flex gap-3 text-xs">
                  <code className="flex-1 truncate font-mono text-ink-muted">{s.command.split("\n")[0]}</code>
                  <span className="shrink-0 tabular-nums text-ink-subtle">×{s.copies}</span>
                </div>
              ))}
            </SampleList>
            {preview.keptSample.length > 0 && (
              <SampleList label="Kept: also run outside these filters" more={preview.kept - preview.keptSample.length}>
                {preview.keptSample.map((s) => (
                  <div key={s.command} className="flex gap-3 text-xs">
                    <code className="flex-1 truncate font-mono text-ink-muted">{s.command.split("\n")[0]}</code>
                    <span className="shrink-0 tabular-nums text-ink-subtle">
                      {s.matched} of {s.total} runs match
                    </span>
                  </div>
                ))}
              </SampleList>
            )}
            <QueuedScopeNote
              running={running}
              scope="A purge that waits lists what the filters match when it starts, so the count can differ; each command is checked against them again right before it goes."
            />
          </>
        )}
      </ConfirmDialog>
    </div>
  );
}
