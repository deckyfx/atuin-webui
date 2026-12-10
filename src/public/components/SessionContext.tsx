import React, { useEffect, useId, useRef, useState } from "react";
import { X, ListFilter } from "lucide-react";
import { getJson, errorMessage, isArray } from "../lib/http";

/** One entry as the context endpoint returns it. */
export interface ContextRow {
  id: string;
  timestamp: number;
  duration: number;
  exit: number;
  command: string;
  cwd: string;
  session: string;
  hostname: string;
}

interface ContextData {
  anchor: ContextRow;
  before: ContextRow[];
  after: ContextRow[];
}

interface Props {
  /** The entry to centre on; null closes the dialog. */
  entryId: string | null;
  /** Runs once the dialog has closed, by any means (button, Esc, back gesture). */
  onClose: () => void;
  /**
   * Narrows the history list to this session on this host. Both, because the
   * dialog scopes a session to its host (history-query.ts, sessionContext),
   * and a session id synced from two machines would otherwise list both.
   */
  onFilterSession: (session: string, hostname: string) => void;
  /** Commands each side of the entry. */
  span?: number;
}

const isContext = (v: unknown): boolean => {
  const c = v as Partial<ContextData> | null;
  return Boolean(c?.anchor) && isArray(c?.before) && isArray(c?.after);
};

/**
 * The commands run just before and after one history entry, in the same
 * shell session on the same host — what the user was doing when they typed it.
 *
 * A native modal <dialog>: the browser supplies the inert page, focus
 * containment, Esc and back-gesture dismissal, and returns focus to whatever
 * opened it, so none of that is reimplemented here.
 */
export function SessionContext({ entryId, onClose, onFilterSession, span = 10 }: Props) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const anchorRef = useRef<HTMLLIElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const [data, setData] = useState<ContextData | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (entryId === null) {
      if (dialog.open) dialog.close();
      return;
    }

    setData(null);
    setError(null);
    // showModal, never show() or `open`: only the modal form makes the page
    // inert and puts the dialog in the top layer.
    if (!dialog.open) {
      dialog.showModal();
      // The dialog's own initial focus would land on its first button, and
      // on a reopen that is the previous entry's "Filter to this session",
      // still rendered because setData(null) has not committed yet. Its
      // removal then drops focus to <body>. React's autoFocus cannot help: it
      // focuses on mount, when the dialog was still closed. So place it here,
      // on the one button that is always rendered and always safe.
      closeRef.current?.focus();
    }

    // Aborted when the entry changes: a slow response for the previous entry
    // would otherwise replace the context of the one now open.
    const controller = new AbortController();
    getJson<ContextData>(
      `/api/history/${encodeURIComponent(entryId)}/context?n=${span}`,
      { signal: controller.signal, expect: isContext }
    )
      .then(setData)
      .catch((err) => {
        // The signal, not isAbort: an abort during an error body's read
        // arrives as an HttpError, and would show the previous entry's
        // failure beside the context of the one now open.
        if (!controller.signal.aborted) setError(errorMessage(err, "Could not load the session."));
      });
    return () => controller.abort();
  }, [entryId, span]);

  // Centre the entry the dialog was opened for, which may sit below the fold
  // when it has many predecessors.
  useEffect(() => {
    anchorRef.current?.scrollIntoView({ block: "center" });
  }, [data]);

  const rows = data ? [...data.before, data.anchor, ...data.after] : [];

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      onClose={onClose}
      className="m-auto w-[min(56rem,calc(100vw-2rem))] max-h-[85dvh] overscroll-contain rounded-xl border border-line bg-raised p-0 text-ink backdrop:bg-surface/70 backdrop:overflow-hidden backdrop:overscroll-contain"
    >
      <div className="flex max-h-[85dvh] flex-col">
        <header className="flex items-start gap-3 border-b border-line px-5 py-4">
          <div className="min-w-0 flex-1">
            <h1 id={titleId} className="text-base font-semibold text-ink">
              Session context
            </h1>
            {data && (
              <p className="mt-0.5 truncate text-xs text-ink-subtle">
                {data.anchor.hostname} · session{" "}
                <code className="font-mono">{data.anchor.session.slice(0, 12)}</code> ·{" "}
                {data.before.length} before, {data.after.length} after
              </p>
            )}
          </div>
          {data && (
            <button
              type="button"
              onClick={() => {
                onFilterSession(data.anchor.session, data.anchor.hostname);
                dialogRef.current?.close();
              }}
              className="inline-flex items-center gap-1.5 rounded-lg border border-line px-2.5 py-1.5 text-xs text-ink-muted hover:bg-hover hover:text-ink"
            >
              <ListFilter size={13} aria-hidden="true" />
              Filter to this session
            </button>
          )}
          <form method="dialog">
            {/* Focused on open (see the effect): the dialog has no field to
                start in, and its one safe action is closing it. */}
            <button
              ref={closeRef}
              aria-label="Close"
              className="rounded-md p-1.5 text-ink-subtle hover:bg-hover hover:text-ink"
            >
              <X size={16} aria-hidden="true" />
            </button>
          </form>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
          {!data && !error && (
            <p className="px-3 py-6 text-center text-sm text-ink-subtle">Loading…</p>
          )}
          {error && (
            <p role="alert" className="px-3 py-6 text-center text-sm text-danger">
              {error}
            </p>
          )}
          {data && (
            <ol aria-label="Commands in this session, oldest first" className="space-y-0.5">
              {rows.map((row) => {
                const isAnchor = row.id === data.anchor.id;
                return (
                  <li
                    key={row.id}
                    ref={isAnchor ? anchorRef : undefined}
                    // Marked by shape and text as well as colour, so the
                    // selected entry is findable without colour vision.
                    // Hover, not brand-soft, under the row: on dark brand-soft
                    // the subtle ink fell to 3.79:1 and the failure red to
                    // 3.51:1. On hover every ink here clears 4.5:1 in both
                    // themes (worst: subtle, 4.94 light). The brand bar is the
                    // sidebar's current-page mark, and unlike the old
                    // brand/40 ring (1.8:1 on light) it clears 3:1 on its own.
                    aria-current={isAnchor ? "true" : undefined}
                    className={`relative grid grid-cols-[auto_1fr_auto] items-baseline gap-3 rounded-lg px-3 py-1.5 ${
                      isAnchor
                        ? "bg-hover before:absolute before:inset-y-1.5 before:start-0 before:w-0.5 before:rounded-full before:bg-brand"
                        : ""
                    }`}
                  >
                    <time
                      dateTime={new Date(row.timestamp / 1_000_000).toISOString()}
                      className="text-xs tabular-nums text-ink-subtle"
                    >
                      {new Date(row.timestamp / 1_000_000).toLocaleTimeString()}
                    </time>
                    <div className="min-w-0">
                      <code
                        className={`block break-all font-mono text-xs ${
                          isAnchor ? "font-semibold text-brand" : "text-ink"
                        }`}
                      >
                        {isAnchor && <span className="sr-only">Selected: </span>}
                        {row.command}
                      </code>
                      <p className="truncate text-[11px] text-ink-subtle">{row.cwd}</p>
                    </div>
                    <span
                      className={`font-mono text-xs ${row.exit === 0 ? "text-ink-subtle" : "text-danger"}`}
                    >
                      <span className="sr-only">exit </span>
                      {row.exit}
                    </span>
                  </li>
                );
              })}
            </ol>
          )}
        </div>
      </div>
    </dialog>
  );
}
