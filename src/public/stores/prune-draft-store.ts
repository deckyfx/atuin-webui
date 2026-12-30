import { create } from "zustand";

/** How a prune rule matches, as Cleanup's Custom tab offers it. */
export type PruneSearchMode = "prefix" | "full-text" | "fuzzy";

/** A search handed to Cleanup's Custom tab to preview as a prune rule. */
export interface PruneDraft {
  query: string;
  searchMode: PruneSearchMode;
}

interface PruneDraftStore {
  draft: PruneDraft | null;
  /** Hands `draft` over; the Custom tab takes it when it shows. */
  send(draft: PruneDraft): void;
  /** The draft waiting, if any, now no longer waiting. */
  take(): PruneDraft | null;
}

/**
 * History's "Prune this search": the search goes here, the page moves to
 * Cleanup's Custom tab, and the tab fills its rule with it and previews it.
 * Held in memory, not the URL: a reload simply starts with an empty rule.
 */
export const usePruneDraft = create<PruneDraftStore>((set, get) => ({
  draft: null,
  send(draft) {
    set({ draft });
  },
  take() {
    const draft = get().draft;
    if (draft) set({ draft: null });
    return draft;
  },
}));
