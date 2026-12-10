import { create } from "zustand";
import { getJson } from "../lib/http";

/** The parts of `/api/setup/status` the app chrome displays. */
export interface AppStatus {
  profile: string;
  loggedIn: boolean;
  /** Dashboard release. Optional: a server older than this field omits it. */
  version?: string;
}

interface StatusState {
  status: AppStatus | null;
  /**
   * Failure and "still loading" are both `status === null`, but they are not
   * the same state: one resolves on its own, the other never will.
   */
  failed: boolean;
  /** Fetches once; returns a canceller for the effect that started it. */
  load: () => () => void;
}

/**
 * Shared result of the chrome's one status request.
 *
 * The ribbon (profile badge) and the brand header (version) both show it;
 * a store lets them share a single fetch instead of each issuing their own.
 */
export const useStatusStore = create<StatusState>((set) => ({
  status: null,
  failed: false,

  load: () => {
    // Cancelled on unmount: a response landing afterwards would update state
    // for a component that is gone.
    let live = true;
    getJson<AppStatus>("/api/setup/status")
      .then((status) => {
        if (live) set({ status, failed: false });
      })
      .catch(() => {
        if (live) set({ status: null, failed: true });
      });
    return () => {
      live = false;
    };
  },
}));
