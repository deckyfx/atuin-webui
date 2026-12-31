import { useCallback, useEffect, useRef, useState } from "react";
import type { PurgeJobSpec, PurgeJobState, QueuedPurge } from "../../services/purge-jobs";
import { getJson, postJson } from "./http";
import { usePurgeJobStore } from "../stores/purge-job-store";

export type { PurgeJobSpec, PurgeJobState };

/**
 * A purge as the page asks for one. History's filters go as History's list
 * sends them (lib/history-filters' filtersToBody), and the server reads them
 * the same way it reads the list's.
 */
export type PurgeRequest =
  | Exclude<PurgeJobSpec, { kind: "filter" }>
  | { kind: "filter"; filters: Record<string, string | number> };

/** Whether the page is receiving a job's progress. */
/** What starting a purge did: started it, or queued it at `position`. */
export type StartAnswer = { job: PurgeJobState } | { queued: QueuedPurge; position: number };

export type JobConnection = "idle" | "live" | "reconnecting";

/**
 * Follows the server-side purge job (services/purge-jobs).
 *
 * The page starts a job and listens to its Server-Sent Events; the purge
 * itself runs on the server, so a dropped connection or a reload only pauses
 * the display. EventSource reconnects by itself, and every connection opens
 * with the job's full state. On mount it attaches to a job already running,
 * so a reloaded page picks up where it was.
 *
 * @param onFinish Called once when a job this page was following finishes.
 */
export function usePurgeJob(onFinish: (job: PurgeJobState) => void) {
  const [job, setJob] = useState<PurgeJobState | null>(null);
  const [connection, setConnection] = useState<JobConnection>("idle");
  const source = useRef<EventSource | null>(null);
  const finished = useRef(onFinish);
  finished.current = onFinish;
  /** Jobs already reported: a job's end comes by its stream or by polling, and is reported once. */
  const reported = useRef(new Set<string>());
  const report = useCallback((state: PurgeJobState) => {
    if (reported.current.has(state.id)) return;
    reported.current.add(state.id);
    finished.current(state);
  }, []);
  /** False once the page using this has gone: nothing attaches after that. */
  const mounted = useRef(true);
  /** The job the open stream belongs to; null with no stream. */
  const attachedId = useRef<string | null>(null);

  const detach = useCallback(() => {
    source.current?.close();
    source.current = null;
    setConnection("idle");
  }, []);

  const attach = useCallback(
    (id: string) => {
      source.current?.close();
      const events = new EventSource(`/api/jobs/${encodeURIComponent(id)}/events`);
      source.current = events;
      attachedId.current = id;
      setConnection("live");
      events.addEventListener("state", (e) => {
        const state = JSON.parse((e as MessageEvent<string>).data) as PurgeJobState;
        setJob(state);
        // Every page's buttons follow it too.
        usePurgeJobStore.getState().publish(state);
        setConnection("live");
        if (state.status !== "running") {
          events.close();
          if (source.current === events) {
            source.current = null;
            attachedId.current = null;
          }
          setConnection("idle");
          report(state);
        }
      });
      events.onerror = () => {
        if (events.readyState === EventSource.CLOSED) {
          // Not reopened: the server answered that the stream is gone (the
          // job ended before a restart) or failing. From here the shared
          // store's polling follows the job, banner and Stop included (see
          // `running` below), until it ends; a new job gets a stream again.
          if (source.current !== events) return;
          source.current = null;
          attachedId.current = null;
          setConnection("idle");
          void usePurgeJobStore.getState().refresh();
        } else {
          setConnection("reconnecting");
        }
      };
    },
    [report]
  );

  // A reloaded page attaches to the job still running, if there is one.
  useEffect(() => {
    mounted.current = true;
    let live = true;
    getJson<{ job: PurgeJobState | null }>("/api/jobs/current")
      .then((body) => {
        // Not if this page attached to a job of its own meanwhile (start()):
        // the older answer would replace it.
        if (!live || source.current !== null || body.job?.status !== "running") return;
        setJob(body.job);
        attach(body.job.id);
      })
      .catch(() => {
        // No job information: the page works as without one.
      });
    return () => {
      live = false;
      mounted.current = false;
      const streaming = source.current !== null;
      source.current?.close();
      source.current = null;
      attachedId.current = null;
      // Leaving mid-purge: the store goes back to polling, so the top bar and
      // the other pages' buttons follow the job to its end.
      if (streaming) usePurgeJobStore.getState().refresh();
    };
  }, [attach]);

  // A purge started elsewhere (another tab, an API key) that the shared store
  // has learnt of: follow it here too, banner and Stop included. Replaces a
  // stream that belongs to another job (an older one, still reconnecting).
  // Runs when the job changes, so a job whose stream closed for good is left
  // to polling rather than reopened.
  const shared = usePurgeJobStore((s) => s.running);
  const sharedId = shared?.id ?? null;
  useEffect(() => {
    if (sharedId === null || attachedId.current === sharedId || !mounted.current) return;
    const shared = usePurgeJobStore.getState().running;
    if (shared) setJob(shared);
    attach(sharedId);
  }, [sharedId, attach]);

  /**
   * Starts a purge and follows it, or queues it behind the running one (it
   * starts when that one ends, and is followed then). Rejects with the
   * server's reason, such as the same purge already queued.
   */
  const start = useCallback(
    async (spec: PurgeRequest): Promise<StartAnswer> => {
      const answer = await postJson<{ job: PurgeJobState } | { queued: QueuedPurge; position: number }>("/api/jobs", spec, {
        expect: (v) => {
          const b = v as { job?: { id?: unknown }; queued?: { id?: unknown } };
          return typeof b?.job?.id === "string" || typeof b?.queued?.id === "string";
        },
      });
      if ("queued" in answer) {
        // The queue panel and top bar show it from the store's next read.
        void usePurgeJobStore.getState().refresh();
        return answer;
      }
      const body = answer;
      // The page may have gone while the request was out: the job runs on,
      // unwatched by it.
      usePurgeJobStore.getState().publish(body.job);
      if (!mounted.current) {
        // Nobody streams it here: the store polls it to its end instead.
        usePurgeJobStore.getState().refresh();
        return body;
      }
      setJob(body.job);
      attach(body.job.id);
      return body;
    },
    [attach]
  );

  // A job followed by polling (its stream closed for good) that ends: the
  // store kept its outcome, reported as for a streamed one.
  const polledId = useRef<string | null>(null);
  const finishedJob = usePurgeJobStore((st) => st.finished);
  useEffect(() => {
    const was = polledId.current;
    polledId.current = connection === "idle" ? sharedId : null;
    if (was === null || sharedId === was || connection !== "idle") return;
    if (finishedJob?.id === was) {
      setJob(finishedJob);
      report(finishedJob);
    }
  }, [sharedId, connection, finishedJob, report]);

  // A job that ended between two of the store's reads, never seen running
  // here (a short one queued behind another): reported from the outcomes
  // the store keeps. Those that ended before this page opened are not
  // replayed: told apart by when they ended, on the server's clock, not by
  // which read first listed them (the store may hold an old read from
  // another page, and the first read here may already list one that ended
  // after the page opened).
  const recent = usePurgeJobStore((st) => st.recent);
  const loaded = usePurgeJobStore((st) => st.loaded);
  const clockOffset = usePurgeJobStore((st) => st.clockOffset);
  const [openedAt] = useState(() => Date.now());
  const seenEnded = useRef(new Set<string>());
  useEffect(() => {
    if (!loaded) return;
    const opened = openedAt + clockOffset;
    // Oldest first, as they ended.
    for (const ended of [...recent].reverse()) {
      if (seenEnded.current.has(ended.id)) continue;
      seenEnded.current.add(ended.id);
      if (ended.finishedAt !== null && ended.finishedAt < opened) continue;
      report(ended);
    }
  }, [recent, loaded, clockOffset, openedAt, report]);

  // Streamed state while a stream is open; the store's polled state otherwise.
  const running = connection === "idle" ? shared : job?.status === "running" ? job : shared;

  /** Asks the running job to stop after the command in progress. */
  const cancel = useCallback(async () => {
    if (!running) return;
    await postJson(`/api/jobs/${encodeURIComponent(running.id)}/cancel`);
  }, [running]);

  return { job, running, connection, start, cancel, detach };
}
