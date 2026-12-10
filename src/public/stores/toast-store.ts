import { create } from "zustand";

export type ToastKind = "info" | "success" | "error";

export interface Toast {
  id: number;
  kind: ToastKind;
  message: string;
  /**
   * Bumped whenever this message is pushed again. A repeat reuses the entry
   * (see push), so the id alone cannot tell the announcer that a retried
   * action has failed a second time.
   */
  stamp: number;
}

interface ToastState {
  toasts: Toast[];
  push: (kind: ToastKind, message: string) => void;
  dismiss: (id: number) => void;
  /** Holds a toast's auto-dismissal while the user is reading or in it. */
  pause: (id: number) => void;
  /** Releases a pause, granting at least {@link MIN_RESUME_MS} more. */
  resume: (id: number) => void;
}

let nextId = 1;
let nextStamp = 1;

/** How long a non-error toast stays up. */
const DURATION_MS = 4000;

/** Floor after a pause, so moving the pointer away does not dismiss at once. */
const MIN_RESUME_MS = 1500;

/** When each pending timer fires, so a pause can keep the remaining time. */
const deadlines = new Map<number, number>();

/** Remaining time of paused toasts. A paused toast has no pending timer. */
const paused = new Map<number, number>();

/** Pending dismissal timers, so a refreshed toast can cancel its predecessor. */
const timers = new Map<number, ReturnType<typeof setTimeout>>();

/** Beyond this the stack covers content it is meant to annotate. */
const MAX_TOASTS = 4;

/** Forgets every timer-related record for an id that has left the screen. */
function forget(id: number): void {
  const pending = timers.get(id);
  if (pending !== undefined) clearTimeout(pending);
  timers.delete(id);
  deadlines.delete(id);
  paused.delete(id);
}

export const useToastStore = create<ToastState>((set) => {
  /** Arms (or re-arms) the auto-dismiss timer for one id. */
  function schedule(id: number, ms: number): void {
    const handle = setTimeout(() => {
      timers.delete(id);
      deadlines.delete(id);
      set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
    }, ms);
    timers.set(id, handle);
    deadlines.set(id, Date.now() + ms);
  }

  return {
    toasts: [],

    push: (kind, message) => {
      const id = nextId++;
      const stamp = nextStamp++;
      // The id whose timer should fire. A repeat keeps the existing entry, so
      // scheduling against the new id would dismiss nothing and the surviving
      // toast would stay on screen forever.
      let timerId = id;
      set((s) => {
        // A failing action retried in a loop would otherwise stack one toast per
        // attempt until they covered the screen. Repeats of the same message
        // refresh the existing entry, and the list is capped.
        // A repeat moves the existing entry to the end rather than adding
        // another, so the newest occurrence is the one in view.
        const existing = s.toasts.find((t) => t.kind === kind && t.message === message);
        if (existing) {
          timerId = existing.id;
          // The earlier timer is still pending and would dismiss the refreshed
          // toast on the original schedule, cutting its visible life short.
          const pending = timers.get(existing.id);
          if (pending !== undefined) clearTimeout(pending);
          return {
            toasts: [...s.toasts.filter((t) => t.id !== existing.id), { ...existing, stamp }],
          };
        }
        const next = [...s.toasts, { id, kind, message, stamp }];
        // Anything pushed out by the cap keeps a pending timer that would later
        // fire against an id no longer on screen — and ids are reused by the
        // refresh path above, so a stale timer can dismiss a live toast.
        for (const dropped of next.slice(0, Math.max(0, next.length - MAX_TOASTS))) {
          forget(dropped.id);
        }
        return { toasts: next.slice(-MAX_TOASTS) };
      });
      // Errors stay until dismissed; transient results clear themselves.
      if (kind !== "error") {
        // A refreshed toast the user is hovering or focused in stays paused:
        // arming a timer here would dismiss it out from under them.
        if (paused.has(timerId)) paused.set(timerId, DURATION_MS);
        else schedule(timerId, DURATION_MS);
      }
    },

    dismiss: (id) => {
      // Cancel the pending timer too: dismissing by hand otherwise leaves it to
      // fire later against an id that may have been reused by a refreshed toast.
      forget(id);
      set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
    },

    pause: (id) => {
      const pending = timers.get(id);
      // Errors have no timer and nothing to pause.
      if (pending === undefined) return;
      clearTimeout(pending);
      timers.delete(id);
      paused.set(id, Math.max(0, (deadlines.get(id) ?? Date.now()) - Date.now()));
      deadlines.delete(id);
    },

    resume: (id) => {
      const remaining = paused.get(id);
      if (remaining === undefined) return;
      paused.delete(id);
      schedule(id, Math.max(remaining, MIN_RESUME_MS));
    },
  };
});
