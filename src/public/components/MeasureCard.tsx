import React, { useEffect, useId, useState } from "react";
import { AlertTriangle, Eye, Info, Trash2, X } from "lucide-react";
import { Card } from "./Card";
import { QueuedScopeNote } from "./QueuePanel";
import { errorMessage, getJson, hasNumber, isAbort } from "../lib/http";
import { estimateDuration } from "../lib/estimate-duration";
import { describeCutoff, refuseCutoff, type Measure } from "../../lib/measures";

/** What the server counts at one cut-off (GET /api/history/measure/:id). */
interface Measured {
  min: number;
  count: number;
  distinct: number;
  multiline: number;
  sample: string[];
}

/** How long the cut-off rests before it is counted: a drag sends one request, not dozens. */
const SETTLE_MS = 250;

/**
 * A purge by how much of something a command holds (lib/measures): a slider
 * and a number box set the cut-off, the card counts what it takes, and
 * Purge starts a job for exactly the cut-off counted.
 */
export function MeasureCard({
  measure,
  jobRunning,
  refreshKey,
  onPurge,
}: {
  measure: Measure;
  /** A purge job runs: Purge queues this one behind it. */
  jobRunning: boolean;
  /** Changes when the history did (a purge finished): count again. */
  refreshKey: number;
  /** Starts the purge job; rejects with the server's reason. */
  onPurge: (min: number) => Promise<void>;
}) {
  const ids = useId();
  const [min, setMin] = useState(measure.initial);
  /** The number box's text, which may be mid-edit and not yet a valid cut-off. */
  const [draft, setDraft] = useState(String(measure.initial));
  const [measured, setMeasured] = useState<Measured | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [showSample, setShowSample] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);

  useEffect(() => {
    const abort = new AbortController();
    const timer = setTimeout(() => {
      getJson<Measured>(`/api/history/measure/${measure.id}?min=${min}`, {
        signal: abort.signal,
        expect: hasNumber("count", "distinct"),
      })
        .then((body) => {
          setMeasured(body);
          setLoadError(null);
        })
        .catch((err: unknown) => {
          if (isAbort(err)) return;
          setLoadError(errorMessage(err, `Could not count ${measure.label.toLowerCase()}.`));
        });
    }, SETTLE_MS);
    return () => {
      clearTimeout(timer);
      abort.abort();
    };
  }, [measure, min, refreshKey]);

  /** Sets the cut-off from either control; what was counted for the old one no longer applies. */
  function choose(next: number) {
    setMin(next);
    setDraft(String(next));
    setConfirming(false);
    setStartError(null);
  }

  const draftValue = Number(draft);
  const draftProblem = draft.trim() === "" ? "Enter a number." : refuseCutoff(measure, draftValue);
  // The count on screen is for this cut-off, not one still being counted.
  const current = measured !== null && measured.min === min ? measured : null;
  const cutoff = describeCutoff(measure, min);

  async function purge() {
    setStarting(true);
    setStartError(null);
    try {
      await onPurge(min);
      setConfirming(false);
    } catch (err) {
      setStartError(errorMessage(err, "Could not start the purge."));
    } finally {
      setStarting(false);
    }
  }

  return (
    <Card title={measure.label} sub={measure.description}>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <label htmlFor={`${ids}-range`} className="text-xs text-ink-muted shrink-0">
          At least
        </label>
        <input
          id={`${ids}-range`}
          type="range"
          min={measure.floor}
          max={measure.slider.max}
          step={measure.slider.step}
          // A cut-off typed past the slider's end pins it there.
          value={Math.min(min, measure.slider.max)}
          aria-valuetext={cutoff}
          onChange={(e) => choose(Number(e.target.value))}
          className="flex-1 min-w-40 accent-current"
        />
        <span className="inline-flex items-center gap-1.5">
          <label htmlFor={`${ids}-number`} className="sr-only">
            {measure.label}: at least how many {measure.unit.many}
          </label>
          <input
            id={`${ids}-number`}
            type="number"
            inputMode="numeric"
            min={measure.floor}
            max={measure.ceiling}
            step={1}
            value={draft}
            aria-invalid={draftProblem !== null}
            aria-describedby={draftProblem ? `${ids}-problem` : undefined}
            onChange={(e) => {
              setDraft(e.target.value);
              const next = Number(e.target.value);
              if (e.target.value.trim() !== "" && refuseCutoff(measure, next) === null) choose(next);
            }}
            // Leaving the box with a value it cannot take puts back the one in use.
            onBlur={() => setDraft(String(min))}
            className="w-24 rounded-lg border border-line bg-surface px-2 py-1 text-sm text-ink tabular-nums text-right aria-[invalid=true]:border-danger"
          />
          <span className="text-xs text-ink-muted">{measure.unit.many}</span>
        </span>
      </div>
      {draftProblem && draft !== String(min) && (
        <p id={`${ids}-problem`} className="text-xs text-danger mt-1.5">
          {draftProblem}
        </p>
      )}

      {loadError && (
        <p role="alert" className="text-xs text-danger mt-3">
          {loadError}
        </p>
      )}

      <div className="mt-4" aria-live="polite" aria-busy={current === null}>
        {current ? (
          <p className="text-sm text-ink">
            <span className="font-semibold">{current.count.toLocaleString()}</span> entries,{" "}
            {current.distinct.toLocaleString()} distinct commands, at {cutoff}
            {current.multiline > 0 && (
              <span className="text-ink-subtle">
                {" "}
                — {current.multiline.toLocaleString()} of them multi-line scripts, which Multi-line scripts also
                covers
              </span>
            )}
            .
          </p>
        ) : (
          !loadError && <p className="text-sm text-ink-subtle">Counting…</p>
        )}
      </div>

      <p className="text-xs text-ink-subtle mt-1.5">
        <span className="font-medium">What you lose:</span> {measure.cost}
      </p>
      {current && current.distinct > 0 && (
        <p className="text-xs text-warn mt-1.5 inline-flex items-start gap-1.5">
          <Info size={13} className="shrink-0 mt-0.5" />
          Removed one command at a time — atuin cannot match this as a search. It runs on the server,{" "}
          {estimateDuration(current.distinct)}.
        </p>
      )}

      <div className="flex gap-2 mt-3">
        <button
          type="button"
          onClick={() => setShowSample((v) => !v)}
          aria-expanded={showSample}
          aria-controls={`${ids}-sample`}
          disabled={!current}
          className="inline-flex items-center gap-1.5 rounded-lg border border-line px-2.5 py-1.5 text-xs text-ink-muted hover:text-ink hover:bg-hover disabled:opacity-50"
        >
          <Eye size={13} />
          {showSample ? "Hide sample" : "Sample"}
        </button>
        {current && current.distinct > 0 && !confirming && (
          <button
            type="button"
            onClick={() => setConfirming(true)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-danger/40 bg-danger-soft px-2.5 py-1.5 text-xs font-medium text-danger disabled:opacity-50 hover:brightness-110"
          >
            <Trash2 size={13} />
            Purge {current.distinct.toLocaleString()}…
          </button>
        )}
      </div>

      {showSample && current && (
        <div
          id={`${ids}-sample`}
          className="mt-3 max-h-48 overflow-y-auto rounded-lg bg-surface border border-line p-2.5"
        >
          <p className="text-[10px] uppercase tracking-wider text-ink-subtle mb-1">
            Just over the cut-off — the ones it only just takes
          </p>
          {current.sample.length === 0 && <p className="text-xs text-ink-subtle">Nothing at this cut-off.</p>}
          {current.sample.map((line, i) => (
            <code key={i} className="block text-xs font-mono text-ink-muted truncate">
              {line.split("\n")[0]}
              {line.includes("\n") && " …"}
            </code>
          ))}
        </div>
      )}

      {confirming && current && (
        <div className="mt-3 rounded-lg border border-danger/40 bg-danger-soft p-3">
          <p className="text-xs text-danger inline-flex items-center gap-1.5">
            <AlertTriangle size={13} />
            Removes about {current.distinct.toLocaleString()} commands ({cutoff}) on every synced machine. There
            is no undo.
          </p>
          <QueuedScopeNote running={jobRunning} />
          {startError && (
            <p role="alert" className="text-xs text-danger mt-2">
              {startError}
            </p>
          )}
          <div className="flex items-center gap-2 mt-3">
            <button
              type="button"
              onClick={() => void purge()}
              disabled={starting}
              className="rounded-lg bg-danger px-3 py-1.5 text-xs font-medium text-surface disabled:opacity-50"
            >
              {starting ? "Starting…" : jobRunning ? "Yes, queue it" : "Yes, purge"}
            </button>
            <button
              type="button"
              onClick={() => setConfirming(false)}
              disabled={starting}
              className="inline-flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs text-ink-muted hover:text-ink disabled:opacity-50"
            >
              <X size={13} />
              Cancel
            </button>
          </div>
        </div>
      )}
    </Card>
  );
}
