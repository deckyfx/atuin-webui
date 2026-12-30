import { useCallback, useEffect, useRef, useState } from "react";
import type { PurgeJobSpec, PurgeJobState } from "../../services/purge-jobs";
import { getJson, postJson } from "./http";
import { usePurgeJobStore } from "../stores/purge-job-store";

export type { PurgeJobSpec, PurgeJobState };

/** Whether the page is receiving a job's progress. */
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
  /** False once the page using this has gone: nothing attaches after that. */
  const mounted = useRef(true);
  /** The job the open stream belongs to; null with no stream. */
  const attachedId = useRef<string | null>(null);
  /** Streams that closed for good in a row; reset when one delivers a state. */
  const closedInARow = useRef(0);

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
        closedInARow.current = 0;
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
          finished.current(state);
        }
      });
      events.onerror = () => {
        if (events.readyState === EventSource.CLOSED) {
          // Not retried by the browser: the server answered that this job is
          // gone (it ended before a restart), or failed. Read what is current
          // first, then follow that: another job, the same one again after a
          // pause (a few times at most), or none, which clears the banner.
          if (source.current !== events) return;
          source.current = null;
          attachedId.current = null;
          setConnection("idle");
          const tries = ++closedInARow.current;
          void usePurgeJobStore
            .getState()
            .refresh()
            .then(async () => {
              if (!mounted.current || source.current !== null) return;
              const current = usePurgeJobStore.getState().running;
              if (!current) {
                setJob(null);
                return;
              }
              if (current.id === id) {
                if (tries > 3) {
                  setJob(null);
                  return;
                }
                await new Promise((wait) => setTimeout(wait, 2_000 * tries));
                if (!mounted.current || source.current !== null) return;
              }
              setJob(current);
              attach(current.id);
            });
        } else {
          setConnection("reconnecting");
        }
      };
    },
    []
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
  // has learnt of: follow it here too, banner and Stop included.
  // Replaces a stream that belongs to another job (an older one, still
  // reconnecting); looks again after a stream closes for good.
  const sharedId = usePurgeJobStore((s) => s.running?.id ?? null);
  useEffect(() => {
    if (sharedId === null || attachedId.current === sharedId || !mounted.current) return;
    const shared = usePurgeJobStore.getState().running;
    if (shared) setJob(shared);
    attach(sharedId);
  }, [sharedId, attach]);

  /** Starts a purge and follows it. Rejects with the server's reason, such as another job running. */
  const start = useCallback(
    async (spec: PurgeJobSpec) => {
      const body = await postJson<{ job: PurgeJobState }>("/api/jobs", spec, {
        expect: (v) => typeof (v as { job?: { id?: unknown } })?.job?.id === "string",
      });
      // The page may have gone while the request was out: the job runs on,
      // unwatched by it.
      usePurgeJobStore.getState().publish(body.job);
      if (!mounted.current) {
        // Nobody streams it here: the store polls it to its end instead.
        usePurgeJobStore.getState().refresh();
        return body.job;
      }
      setJob(body.job);
      attach(body.job.id);
      return body.job;
    },
    [attach]
  );

  /** Asks the running job to stop after the command in progress. */
  const cancel = useCallback(async () => {
    if (job?.status !== "running") return;
    await postJson(`/api/jobs/${encodeURIComponent(job.id)}/cancel`);
  }, [job]);

  const running = job?.status === "running" ? job : null;
  return { job, running, connection, start, cancel, detach };
}
