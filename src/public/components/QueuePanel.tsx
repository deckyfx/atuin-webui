import React, { useId, useState } from "react";
import { CheckCircle2, CircleSlash, Clock, ListOrdered, Loader2, X, XCircle } from "lucide-react";
import { errorMessage, postJson } from "../lib/http";
import { usePurgeJobStore } from "../stores/purge-job-store";
import { useToastStore } from "../stores/toast-store";
import type { PurgeJobState } from "../../services/purge-jobs";

/** "just now", "4 min ago", "2 h ago": how long since `at`, roughly. */
function since(at: number, now: number): string {
  const minutes = Math.floor((now - at) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  return `${Math.floor(minutes / 60)} h ago`;
}

/** The mark beside a finished purge: how it ended, not only that it did. */
function Outcome({ job }: { job: PurgeJobState }) {
  const common = { size: 14, className: "shrink-0 mt-0.5", "aria-hidden": true } as const;
  if (job.status === "done") return <CheckCircle2 {...common} className={`${common.className} text-brand`} />;
  if (job.status === "cancelled") return <CircleSlash {...common} className={`${common.className} text-ink-subtle`} />;
  return <XCircle {...common} className={`${common.className} text-danger`} />;
}

const STATUS_WORDS: Record<PurgeJobState["status"], string> = {
  running: "running",
  done: "done",
  stopped: "stopped",
  cancelled: "stopped by request",
  failed: "failed",
};

/**
 * The purge queue: the purge running now, those waiting behind it (each can
 * be taken off), and how the latest ones ended. Purges run one at a time on
 * the server; this follows the shared store, so it is current on any page.
 */
/**
 * Said under every confirmation of a purge that may queue: a queued purge
 * lists what it removes when it starts, so a matching command recorded while
 * it waits goes too. Shown whether or not this tab knows of a running purge:
 * another browser may have started one since this tab last looked, and the
 * server queues behind it all the same.
 */
export function QueuedScopeNote({ running, scope }: { running: boolean; scope?: string }) {
  return (
    <p className="text-xs text-danger mt-1.5">
      {running ? "Another purge is running, so this one waits." : "If another purge is running by then, this one waits."}{" "}
      {scope ??
        "A purge that waits applies the rule when it starts, so a matching command recorded meanwhile goes too, and the count can differ."}
    </p>
  );
}

export function QueuePanel() {
  const running = usePurgeJobStore((s) => s.running);
  const queue = usePurgeJobStore((s) => s.queue);
  const recent = usePurgeJobStore((s) => s.recent);
  const push = useToastStore((s) => s.push);
  const [removing, setRemoving] = useState<string | null>(null);
  // Two copies can be on the page (the wide-screen column, the narrow-screen
  // one hidden by CSS): each needs its own heading id.
  const headingId = useId();
  const now = Date.now();

  async function remove(id: string, label: string) {
    setRemoving(id);
    try {
      const answer = await postJson<{ removed?: boolean; cancelling?: boolean }>(
        `/api/jobs/${encodeURIComponent(id)}/cancel`
      );
      // It may have started as the request went out: then it is being
      // stopped, after the command in progress, not taken off.
      if (answer.cancelling) push("info", `${label} had just started: stopping it after the command in progress.`);
      else push("info", `Took ${label} off the queue.`);
    } catch (err) {
      // Most likely it had just started: the banner's Stop is for it now.
      push("error", errorMessage(err, `Could not take ${label} off the queue.`));
    } finally {
      setRemoving(null);
      void usePurgeJobStore.getState().refresh();
    }
  }

  const gone = running ? running.total - running.distinctLeft : 0;
  const percent = running && running.total > 0 ? Math.floor((gone / running.total) * 100) : 0;

  return (
    <aside aria-labelledby={headingId} className="rounded-xl border border-line bg-raised p-4 space-y-4">
      <h2 id={headingId} className="text-sm font-semibold text-ink inline-flex items-center gap-2">
        <ListOrdered size={15} className="text-ink-muted" aria-hidden="true" />
        Purge queue
      </h2>

      <section aria-label="Running">
        <p className="text-[10px] uppercase tracking-wider text-ink-subtle mb-1.5">Running</p>
        {running ? (
          <div className="text-xs">
            <p className="text-ink inline-flex items-start gap-1.5">
              <Loader2 size={13} className="shrink-0 mt-0.5 motion-safe:animate-spin text-ink-muted" aria-hidden="true" />
              <span className="min-w-0 break-words">{running.label}</span>
            </p>
            {running.total > 0 ? (
              <>
                <progress
                  max={running.total}
                  value={gone}
                  aria-label={`${running.label}: ${percent}%`}
                  className={
                    "mt-2 block h-1.5 w-full appearance-none overflow-hidden rounded-full bg-hover " +
                    "[&::-webkit-progress-bar]:bg-hover [&::-webkit-progress-value]:bg-brand " +
                    "[&::-moz-progress-bar]:bg-brand"
                  }
                />
                <p className="mt-1 text-ink-subtle tabular-nums">
                  {percent}% · {gone.toLocaleString()} of {running.total.toLocaleString()}
                </p>
              </>
            ) : (
              <p className="mt-1 text-ink-subtle">Listing the commands…</p>
            )}
          </div>
        ) : (
          <p className="text-xs text-ink-subtle">Nothing is running.</p>
        )}
      </section>

      <section aria-label="Queued">
        <p className="text-[10px] uppercase tracking-wider text-ink-subtle mb-1.5">
          Queued{queue.length > 0 && ` · ${queue.length}`}
        </p>
        {queue.length === 0 ? (
          <p className="text-xs text-ink-subtle">
            {running ? "Purge another group to queue it behind this one." : "Nothing waiting."}
          </p>
        ) : (
          <ol className="space-y-1.5">
            {queue.map((q, i) => (
              <li key={q.id} className="flex items-start gap-2 text-xs">
                <span className="w-4 shrink-0 text-right text-ink-subtle tabular-nums">{i + 1}.</span>
                <span className="min-w-0 flex-1 text-ink break-words">{q.label}</span>
                <button
                  type="button"
                  onClick={() => void remove(q.id, q.label)}
                  disabled={removing === q.id}
                  aria-label={`Take ${q.label} off the queue`}
                  title="Take off the queue"
                  className="shrink-0 rounded p-0.5 text-ink-subtle hover:text-ink hover:bg-hover disabled:opacity-50"
                >
                  <X size={13} aria-hidden="true" />
                </button>
              </li>
            ))}
          </ol>
        )}
      </section>

      {recent.length > 0 && (
        <section aria-label="Recently finished">
          <p className="text-[10px] uppercase tracking-wider text-ink-subtle mb-1.5">Recent</p>
          <ul className="space-y-2">
            {recent.map((job) => (
              <li key={job.id} className="flex items-start gap-1.5 text-xs">
                <Outcome job={job} />
                <div className="min-w-0">
                  <p className="text-ink break-words">
                    {job.label} <span className="sr-only">({STATUS_WORDS[job.status]})</span>
                  </p>
                  {job.message && (
                    <p className="text-ink-subtle line-clamp-2" title={job.message}>
                      {job.message}
                    </p>
                  )}
                  {job.finishedAt && (
                    <p className="text-ink-subtle inline-flex items-center gap-1">
                      <Clock size={11} aria-hidden="true" />
                      {since(job.finishedAt, now)}
                    </p>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}
    </aside>
  );
}
