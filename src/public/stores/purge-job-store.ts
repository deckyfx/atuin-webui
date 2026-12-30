import { create } from "zustand";
import type { PurgeJobState } from "../../services/purge-jobs";
import { getJson } from "../lib/http";

/** How often the running job is re-read while one runs and no page streams it. */
const POLL_MS = 3_000;

interface PurgeJobStore {
  /** The purge job running on the server, as far as this tab knows; null when none. */
  running: PurgeJobState | null;
  /** The last job seen to finish, with its outcome: what a page following it by polling reports. */
  finished: PurgeJobState | null;
  /** Records a job's state, from the page streaming it or from {@link refresh}. */
  publish(job: PurgeJobState | null): void;
  /**
   * Reads the current job from the server, and again every few seconds while
   * one runs. A failed read is retried a few times. Resolves once this read
   * has been applied or dropped (a newer one took over).
   */
  refresh(retries?: number): Promise<void>;
}

let timer: ReturnType<typeof setTimeout> | null = null;
/**
 * Bumped by every write. A poll records the value it started with and is
 * dropped if it changed meanwhile, so a slow answer (no job, read just before
 * one started) cannot replace the newer state a page published.
 */
let generation = 0;
/**
 * Numbers each refresh. Only the newest one's answer counts: two overlapping
 * refreshes (mount and focus) see the same generation, and an older "no job"
 * answer arriving first must not end the tracking of a job a newer one saw.
 */
let refreshes = 0;

/**
 * Whether a purge job is running, for every page: the top bar shows it, and
 * the buttons that delete, sync or update atuin are disabled until it ends
 * (the server answers them 409 meanwhile). The Analysis page publishes the
 * live state it streams; elsewhere the store polls while a job runs.
 */
export const usePurgeJobStore = create<PurgeJobStore>((set, get) => ({
  running: null,
  finished: null,
  publish(job) {
    generation++;
    if (job && job.status !== "running") set({ running: null, finished: job });
    else set({ running: job });
  },
  refresh(retries = 0) {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    const started = generation;
    const mine = ++refreshes;
    const again = () => {
      timer = setTimeout(() => get().refresh(), POLL_MS);
    };
    return getJson<{ job: PurgeJobState | null }>("/api/jobs/current")
      .then((body) => {
        // A newer refresh is out: its answer decides, and it reschedules.
        if (mine !== refreshes) return;
        // Superseded by a newer state: not applied, but polling goes on
        // while a job runs, in case whoever published stops (the Analysis
        // page is left mid-purge).
        if (generation !== started) {
          if (get().running) again();
          return;
        }
        get().publish(body.job);
        if (body.job?.status === "running") again();
      })
      .catch(() => {
        if (mine !== refreshes) return;
        // Unknown: keep the last known state (the server still refuses
        // anything that would run alongside a purge) and ask again: always
        // while a job is known to run, so the buttons come back once it
        // ends, and a few times otherwise, since this read may have replaced
        // an older one that had seen a job.
        if (get().running) again();
        else if (retries < 3) timer = setTimeout(() => get().refresh(retries + 1), POLL_MS);
      });
  },
}));

/** The running purge job, or null. */
export const usePurgeRunning = () => usePurgeJobStore((s) => s.running);

/** The tooltip on a button disabled because a purge is running. */
export const purgeRunningTitle = (job: PurgeJobState | null) =>
  job ? `A purge of ${job.label} is running. This waits until it finishes.` : undefined;
