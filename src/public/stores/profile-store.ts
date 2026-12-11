import { create } from "zustand";
import { errorMessage, getJson } from "../lib/http";

/** The owner's profile, as GET /api/profile answers. */
export interface OwnerProfile {
  displayName: string;
  email: string;
  /** The owner's atuin username; null in setup mode. */
  username: string | null;
  saved: boolean;
  prefilledFrom: "sync-server" | null;
  updatedAt: number | null;
}

interface ProfileState {
  profile: OwnerProfile | null;
  /** Why the last fetch failed; null while loading or once loaded. */
  error: string | null;
  /** Fetches the profile unless it is loaded, failed, or already being fetched. */
  ensure: () => void;
  /** Fetches again after a failure. */
  retry: () => void;
  /** Replaces the profile after a save, so every badge updates at once. */
  set: (profile: OwnerProfile) => void;
  /** A token for the current session, taken when a save starts. */
  session: () => number;
  /**
   * Applies a save's answer, unless the store was reset (the session ended,
   * someone signed in) since `token` was taken: that answer is the previous
   * session's and must not replace the new owner's profile.
   */
  applySave: (token: number, profile: OwnerProfile) => void;
  /**
   * Forgets the profile: the session it was read under is over. Called by
   * SetupGate when the server confirms there is no session, and after a
   * sign-in -- not on every "session lost" signal, which a failed sign-out
   * request also raises while the session is still live.
   */
  reset: () => void;
}

/**
 * Bumped by every reset. A fetch records the generation it started in and
 * is dropped if it differs on arrival: a response read under the previous
 * session must not refill the cache for the next one.
 */
let generation = 0;
/** Whether a fetch is in flight, so the sidebar and drawer copies share one. */
let fetching = false;

/**
 * The owner's profile, shared by the sidebar, the drawer and the Profile page:
 * one fetch, and a save shows everywhere without a reload.
 */
export const useProfileStore = create<ProfileState>((set, get) => {
  const fetchProfile = () => {
    if (fetching) return;
    fetching = true;
    const mine = generation;
    getJson<OwnerProfile>("/api/profile")
      .then((profile) => {
        // A save that landed meanwhile is newer than this answer.
        if (mine === generation && get().profile === null) set({ profile, error: null });
      })
      .catch((err) => {
        // The badge keeps its quiet fallback; the Profile page shows this
        // with a retry. A lost session is handled by SetupGate, which resets
        // the store once the server confirms it.
        if (mine === generation) set({ error: errorMessage(err, "Could not load the profile.") });
      })
      .finally(() => {
        if (mine === generation) fetching = false;
      });
  };
  return {
    profile: null,
    error: null,
    ensure: () => {
      const { profile, error } = get();
      if (profile === null && error === null) fetchProfile();
    },
    retry: () => {
      set({ error: null });
      fetchProfile();
    },
    set: (profile) => set({ profile, error: null }),
    session: () => generation,
    applySave: (token, profile) => {
      if (token === generation) set({ profile, error: null });
    },
    reset: () => {
      generation += 1;
      fetching = false;
      set({ profile: null, error: null });
    },
  };
});

/** The name to show for the owner: the display name, else the username. */
export function shownName(profile: OwnerProfile | null): string {
  return profile?.displayName.trim() || profile?.username || "Owner";
}
