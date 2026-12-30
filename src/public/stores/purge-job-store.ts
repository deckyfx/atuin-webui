import { create } from "zustand";
import type { PurgeJobState } from "../../services/purge-jobs";
import { getJson } from "../lib/http";

/** How often the running job is re-read while one runs and no page streams it. */
const POLL_MS = 3_000;

interface PurgeJobStore {
  /** The purge job running on the server, as far as this tab knows; null when none. */
  running: PurgeJobState | null;
  /** Records a job's state, from the page streaming it or from {@link refresh}. */
  publish(job: PurgeJobState | null): void;
  /** Reads the current job from the server, and again every few seconds while one runs. */
  refresh(): void;
}

let timer: ReturnType<typeof setTimeout> | null = null;

/**
 * Whether a purge job is running, for every page: the top bar shows it, and
 * the buttons that delete, sync or update atuin are disabled until it ends
 * (the server answers them 409 meanwhile). The Analysis page publishes the
 * live state it streams; elsewhere the store polls while a job runs.
 */
export const usePurgeJobStore = create<PurgeJobStore>((set, get) => ({
  running: null,
  publish(job) {
    set({ running: job?.status === "running" ? job : null });
  },
  refresh() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    getJson<{ job: PurgeJobState | null }>("/api/jobs/current")
      .then((body) => {
        get().publish(body.job);
        if (body.job?.status === "running") timer = setTimeout(() => get().refresh(), POLL_MS);
      })
      .catch(() => {
        // Unknown: leave the last known state; the server still refuses
        // anything that would run alongside a purge.
      });
  },
}));

/** The running purge job, or null. */
export const usePurgeRunning = () => usePurgeJobStore((s) => s.running);

/** The tooltip on a button disabled because a purge is running. */
export const purgeRunningTitle = (job: PurgeJobState | null) =>
  job ? `A purge of ${job.label} is running. This waits until it finishes.` : undefined;
