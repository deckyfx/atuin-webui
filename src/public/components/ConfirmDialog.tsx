import React, { useEffect, useId, useRef } from "react";
import { AlertTriangle, Trash2 } from "lucide-react";

/**
 * The confirmation for every cleanup purge: what goes, how much of it, and
 * one button that does it, in a modal rather than inline under the control
 * that asked. Inline confirms grew under cards and lists and were easy to
 * lose track of; a modal holds the decision in one place until it is made.
 *
 * A native modal <dialog>: the browser makes the page inert, keeps focus
 * inside, closes on Esc and the back gesture, and returns focus to whatever
 * opened it. Cancel is focused on open: the safe action, in a destructive
 * confirmation.
 */
export function ConfirmDialog({
  open,
  title,
  children,
  confirmLabel,
  busyLabel = "Starting…",
  busy = false,
  error,
  errorId,
  footnote = "Deletions sync to every machine on this account. There is no undo.",
  confirmIcon = <Trash2 size={14} aria-hidden="true" />,
  onConfirm,
  onClose,
}: {
  /** Shown while true; closing (any way) calls onClose, which should make it false. */
  open: boolean;
  title: string;
  /** The scope: counts, what is kept, a sample (SampleList), queue notes. */
  children: React.ReactNode;
  /** The destructive button: "Purge 1,234 commands", "Queue it". */
  confirmLabel: string;
  busyLabel?: string;
  /** The confirmed request is out: the button waits for it. */
  busy?: boolean;
  /** Why the confirmed request failed, shown in the dialog. */
  error?: string | null;
  /** The error's element id, for a field in the scope to point at (aria-describedby). */
  errorId?: string;
  /** The warning under the scope; a purge's by default, null for none. */
  footnote?: React.ReactNode;
  /** The confirm button's icon; a bin by default. */
  confirmIcon?: React.ReactNode;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      // showModal, never show() or `open`: only the modal form makes the page
      // inert and puts the dialog in the top layer.
      dialog.showModal();
      cancelRef.current?.focus();
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      onClose={() => {
        // A close the parent did not ask for while the request is out (a
        // repeated Esc can be uncancelable, so onCancel cannot always stop
        // it): reopen, so the outcome and any error still have a place.
        if (open && busy) {
          dialogRef.current?.showModal();
          return;
        }
        onClose();
      }}
      // Esc while the confirmed request is out would hide its outcome (and
      // any error) in a closed dialog: it stays open until the request ends.
      onCancel={(e) => {
        if (busy) e.preventDefault();
      }}
      className="m-auto w-[min(40rem,calc(100vw-2rem))] max-h-[85dvh] overscroll-contain rounded-xl border border-line bg-raised p-0 text-ink backdrop:bg-surface/70 backdrop:overflow-hidden backdrop:overscroll-contain"
    >
      <div className="flex max-h-[85dvh] flex-col">
        <header className="border-b border-line px-5 py-4">
          <h1 id={titleId} className="inline-flex items-center gap-2 text-base font-semibold text-danger">
            <AlertTriangle size={16} aria-hidden="true" />
            {title}
          </h1>
        </header>
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-5 py-4 text-sm text-ink-muted">
          {children}
          {footnote && <p className="text-xs text-danger">{footnote}</p>}
          {error && (
            <p id={errorId} role="alert" className="rounded-lg border border-danger/40 bg-danger-soft px-3 py-2 text-xs text-danger">
              {error}
            </p>
          )}
        </div>
        <footer className="flex justify-end gap-2 border-t border-line px-5 py-3">
          <button
            ref={cancelRef}
            type="button"
            onClick={() => dialogRef.current?.close()}
            disabled={busy}
            className="rounded-lg px-3 py-2 text-sm text-ink-muted hover:bg-hover hover:text-ink disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={busy}
            className="inline-flex items-center gap-1.5 rounded-lg bg-danger px-4 py-2 text-sm font-medium text-surface disabled:opacity-50"
          >
            {confirmIcon}
            {busy ? busyLabel : confirmLabel}
          </button>
        </footer>
      </div>
    </dialog>
  );
}
