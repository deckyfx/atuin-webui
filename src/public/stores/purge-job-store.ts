import { create } from "zustand";
import type { PurgeJobsOverview, PurgeJobState, QueuedPurge } from "../../services/purge-jobs";
import { getJson } from "../lib/http";

/** How often the running job is re-read while one runs and no page streams it. */
const POLL_MS = 3_000;

/** How soon after a job ends the store looks again: the next queued one starts at once. */
const NEXT_MS = 300;

interface PurgeJobStore {
  /** The purge job running on the server, as far as this tab knows; null when none. */
  running: PurgeJobState | null;
  /** The last job seen to finish, with its outcome: what a page following it by polling reports. */
  finished: PurgeJobState | null;
  /** Purges waiting for the running one, in order, as of the last read. */
  queue: QueuedPurge[];
  /** The latest finished purges, newest first, as of the last read. */
  recent: PurgeJobState[];
  /** Whether a read has answered yet: until then `queue` and `recent` are only empty, not known to be. */
  loaded: boolean;
  /**
   * The server's clock minus this browser's (ms), as of the last read: what
   * turns a browser time into the server's, which `finishedAt` is on. Taken
   * against when the read was sent, so the time the answer took to arrive
   * can only move a converted time later, never earlier: a page never takes
   * a job that ended before it opened for one that ended after.
   */
  clockOffset: number;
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
  queue: [],
  recent: [],
  loaded: false,
  clockOffset: 0,
  publish(job) {
    generation++;
    if (job && job.status !== "running") {
      set({ running: null, finished: job });
      // What was queued behind it has started: read it, rather than wait
      // for whoever streams the next job to say so.
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => get().refresh(), NEXT_MS);
    } else set({ running: job });
  },
  refresh(retries = 0) {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    const started = generation;
    const mine = ++refreshes;
    const sentAt = Date.now();
    const again = () => {
      timer = setTimeout(() => get().refresh(), POLL_MS);
    };
    return getJson<PurgeJobsOverview>("/api/jobs/current")
      .then((body) => {
        // A newer refresh is out: its answer decides, and it reschedules.
        if (mine !== refreshes) return;
        // The queue and outcomes come only from here (a stream carries the
        // running job alone), so a streamed state arriving meanwhile does not
        // make them stale.
        set({
          queue: body.queue ?? [],
          recent: body.recent ?? [],
          loaded: true,
          ...(typeof body.now === "number" ? { clockOffset: body.now - sentAt } : {}),
        });
        // Superseded by a newer state: the running job is not applied, but
        // polling goes on while a job runs, in case whoever published stops
        // (the Analysis page is left mid-purge).
        if (generation !== started) {
          if (get().running) again();
          return;
        }
        // The job this tab followed ended and the next queued one took its
        // place between two reads: record how it ended (the page reports it)
        // before the next one replaces it.
        const was = get().running;
        const ended = was && body.job?.id !== was.id ? (body.recent ?? []).find((j) => j.id === was.id) : undefined;
        if (ended) set({ finished: ended });
        // Set here, not through publish(): a read that finds no job running
        // must not schedule another read (publish looks again after a job
        // ends, for the next queued one).
        generation++;
        if (body.job?.status === "running") {
          set({ running: body.job });
          again();
        } else if (body.job) {
          // The job this tab followed, not the one queued behind it that
          // also ended since: the page is waiting to report that one.
          set({ running: null, finished: ended ?? body.job });
        } else set({ running: null });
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
