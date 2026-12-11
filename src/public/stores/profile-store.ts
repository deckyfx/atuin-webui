import { create } from "zustand";
import { getJson } from "../lib/http";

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
  /** Fetches the profile unless it is loaded or already being fetched. */
  ensure: () => void;
  /** Replaces the profile after a save, so every badge updates at once. */
  set: (profile: OwnerProfile) => void;
}

/** Whether a fetch is in flight, so the sidebar and drawer copies share one. */
let fetching = false;

/**
 * The owner's profile, shared by the sidebar, the drawer and the Profile page:
 * one fetch, and a save shows everywhere without a reload.
 */
export const useProfileStore = create<ProfileState>((set, get) => ({
  profile: null,
  ensure: () => {
    if (fetching || get().profile !== null) return;
    fetching = true;
    getJson<OwnerProfile>("/api/profile")
      .then((profile) => {
        // A save that landed meanwhile is newer than this answer.
        if (get().profile === null) set({ profile });
      })
      .catch(() => {
        // Cosmetic: the badge falls back to a generic label. A lost session
        // is reported by the http helper's own event, not here.
      })
      .finally(() => {
        fetching = false;
      });
  },
  set: (profile) => set({ profile }),
}));

/** The name to show for the owner: the display name, else the username. */
export function shownName(profile: OwnerProfile | null): string {
  return profile?.displayName.trim() || profile?.username || "Owner";
}
