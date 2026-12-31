import React, { useEffect, useId, useRef, useState } from "react";
import { Eye, EyeOff, KeyRound } from "lucide-react";

/**
 * The atuin password asked for before a sensitive step (showing the atuin
 * key, linking an identity, changing how one signs in), in a modal rather
 * than a form that grows inline under the button that asked.
 *
 * A native modal <dialog> holding a real <form>: the browser makes the page
 * inert, keeps focus inside, closes on Esc and the back gesture, and returns
 * focus to whatever opened it; Enter submits. The password field is focused
 * on open, filled by password managers (`current-password`), and emptied
 * after every attempt and on close: it is never kept.
 */
export function PasswordDialog({
  open,
  title,
  children,
  confirmLabel,
  busyLabel = "Checking…",
  busy = false,
  error,
  confirmIcon,
  hint = "Checked by your sync server, as at sign-in.",
  onSubmit,
  onClose,
}: {
  /** Shown while true; closing (any way) calls onClose, which should make it false. */
  open: boolean;
  title: string;
  /** What the password is for. */
  children: React.ReactNode;
  /** The submit button: "Show key", "Save". */
  confirmLabel: string;
  busyLabel?: string;
  /** The request is out: the form waits for it, and the dialog stays open. */
  busy?: boolean;
  /** Why the last attempt failed, shown under the field. */
  error?: string | null;
  confirmIcon?: React.ReactNode;
  /** Under the field while there is no error. */
  hint?: string;
  /** Called with the password typed; the field is emptied right after. */
  onSubmit: (password: string) => void;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const id = useId();
  const [password, setPassword] = useState("");
  const [shown, setShown] = useState(false);
  /** "Enter your atuin password", before anything is sent. */
  const [missing, setMissing] = useState(false);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      // showModal, never show() or `open`: only the modal form makes the page
      // inert and puts the dialog in the top layer.
      dialog.showModal();
      inputRef.current?.focus();
    } else if (!open && dialog.open) {
      dialog.close();
    }
    if (!open) {
      setPassword("");
      setShown(false);
      setMissing(false);
    }
  }, [open]);

  function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    if (!password) {
      setMissing(true);
      inputRef.current?.focus();
      return;
    }
    setMissing(false);
    onSubmit(password);
    setPassword("");
  }

  const shownError = missing ? "Enter your atuin password." : (error ?? null);

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={`${id}-title`}
      onClose={() => {
        // A close the parent did not ask for while the request is out (a
        // repeated Esc can be uncancelable): reopen, so the outcome and any
        // error still have a place.
        if (open && busy) {
          dialogRef.current?.showModal();
          return;
        }
        onClose();
      }}
      onCancel={(e) => {
        if (busy) e.preventDefault();
      }}
      className="m-auto w-[min(32rem,calc(100vw-2rem))] max-h-[85dvh] overscroll-contain rounded-xl border border-line bg-raised p-0 text-ink backdrop:bg-surface/70 backdrop:overflow-hidden backdrop:overscroll-contain"
    >
      <form onSubmit={submit} noValidate className="flex max-h-[85dvh] flex-col">
        <header className="border-b border-line px-5 py-4">
          <h1 id={`${id}-title`} className="inline-flex items-center gap-2 text-base font-semibold text-ink">
            <KeyRound size={16} className="text-ink-muted" aria-hidden="true" />
            {title}
          </h1>
        </header>
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-5 py-4 text-sm text-ink-muted">
          {children}
          <div>
            <label htmlFor={`${id}-password`} className="block text-xs uppercase tracking-wider text-ink-subtle mb-1.5">
              atuin password
            </label>
            <div className="relative">
              <input
                ref={inputRef}
                id={`${id}-password`}
                name="password"
                type={shown ? "text" : "password"}
                autoComplete="current-password"
                enterKeyHint="done"
                required
                value={password}
                onChange={(e) => {
                  setPassword(e.target.value);
                  if (missing) setMissing(false);
                }}
                aria-invalid={shownError ? true : undefined}
                aria-describedby={shownError ? `${id}-error` : `${id}-hint`}
                className="w-full bg-surface border border-line rounded-lg px-3 py-2 pe-10 text-sm text-ink aria-[invalid=true]:border-danger/60"
              />
              <button
                type="button"
                onClick={() => setShown((v) => !v)}
                aria-pressed={shown}
                className="absolute inset-y-0 end-0 px-3 text-ink-subtle hover:text-ink"
              >
                {shown ? <EyeOff size={15} aria-hidden="true" /> : <Eye size={15} aria-hidden="true" />}
                <span className="sr-only">Show password</span>
              </button>
            </div>
            {shownError ? (
              <p id={`${id}-error`} role="alert" className="text-xs text-danger mt-1">
                {shownError}
              </p>
            ) : (
              <p id={`${id}-hint`} className="text-xs text-ink-subtle mt-1">
                {hint}
              </p>
            )}
          </div>
        </div>
        <footer className="flex justify-end gap-2 border-t border-line px-5 py-3">
          <button
            type="button"
            onClick={() => dialogRef.current?.close()}
            disabled={busy}
            className="rounded-lg px-3 py-2 text-sm text-ink-muted hover:bg-hover hover:text-ink disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={busy}
            className="inline-flex items-center gap-1.5 rounded-lg bg-brand-soft border border-brand/40 px-4 py-2 text-sm font-medium text-brand disabled:opacity-50 hover:brightness-110"
          >
            {confirmIcon}
            {busy ? busyLabel : confirmLabel}
          </button>
        </footer>
      </form>
    </dialog>
  );
}
