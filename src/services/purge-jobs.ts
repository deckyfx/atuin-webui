import { describePurgeStop, purgeStop, type PurgeStop } from "../lib/purge-stop";
import { HistoryStore } from "../stores/history-store";
import { runExactBatch, type ExactBatchAnswer } from "./exact-batch";
import type { ExactDeleteResult } from "./exact-delete";

/**
 * Purges that delete commands one at a time, run on the server.
 *
 * Analysis's exact-delete categories (Agent-run, Multi-line) and its
 * near-duplicate cleanup used to be driven by the page: list 50 commands,
 * post them back to /history/delete-batch, repeat. Every round crossed the
 * network twice, and a dropped connection (a flaky Wi-Fi link, a closed tab)
 * stopped the purge halfway with the page unaware. Here the loop runs where
 * the data is; the page starts a job and follows its progress, and can
 * attach again after a refresh.
 *
 * Nothing about what may be deleted changes. A job lists what it will purge
 * once, when it starts: the commands the confirmation described, and never
 * one recorded later. It then works through that list in batches, each
 * through runExactBatch, the same guarded and audited path
 * /history/delete-batch uses (with the category's per-copy rule and atuin
 * author filter, every command re-checked right before its delete), and
 * stops for the same reasons the page's loop did (purgeStop).
 *
 * One job at a time: every delete appends to atuin's record store, and
 * concurrent writers would contend on the same sqlite file. Jobs live in
 * memory, so a restart ends one; what it finished is in the audit log, and
 * starting again carries on from what is left.
 */

/** What a job purges. */
export type PurgeJobSpec =
  | { kind: "category"; category: string }
  | { kind: "near-duplicates"; threshold: number };

export type PurgeJobStatus = "running" | "done" | "stopped" | "cancelled" | "failed";

/** A job as the page sees it. */
export interface PurgeJobState {
  id: string;
  spec: PurgeJobSpec;
  /** What is being purged, in the page's words. */
  label: string;
  /** Who started it, as the audit log names them. */
  actor: string;
  status: PurgeJobStatus;
  startedAt: number;
  finishedAt: number | null;
  /** Commands deleted (every copy of each), and the entries that came to. */
  deleted: number;
  removedRows: number;
  /** Commands that were gone by the time their turn came. */
  alreadyGone: number;
  /** Commands the guards refused; see the audit log for each reason. */
  refused: number;
  batches: number;
  /** Commands the job listed when it started: all it will go through. */
  total: number;
  /** Of those, how many it has not reached yet. */
  distinctLeft: number;
  /**
   * Commands in the category it left out from the start because they cannot
   * be removed one at a time (a longer command starts the same way, and
   * atuin's delete would take it too). 0 for near-duplicates.
   */
  blocked: number;
  /** More were eligible than one job lists (LISTING_MAX): running it again takes the rest. */
  truncated: boolean;
  /** Why a stopped job stopped. */
  stop: PurgeStop | null;
  /** The outcome in words, once finished. */
  message: string | null;
}

/** Commands per batch: the page's own size, and one audit entry each. */
export const PURGE_BATCH = 50;

/** The most commands one job lists; far beyond any real category. */
const LISTING_MAX = 100_000;

/** Live updates go out at most this often; status changes always do. */
const EMIT_EVERY_MS = 200;

type Listener = (state: PurgeJobState) => void;

/** Why a job cannot start. */
export type StartRefusal = { ok: false; status: 404 | 409 | 422; message: string; current?: PurgeJobState };

export class PurgeJobs {
  private job: PurgeJobState | null = null;
  private cancelled = false;
  /** Other actions writing to atuin right now (a sync, a delete); see {@link acquireWriter}. */
  private writers = 0;
  /** The most commands one job lists; a field so a test can make it small. */
  private listingMax = LISTING_MAX;
  private readonly listeners = new Set<Listener>();
  private lastEmit = 0;
  private pending: ReturnType<typeof setTimeout> | null = null;

  /** Whether a job is deleting right now. Other deletes wait for it. */
  get busy(): boolean {
    return this.job?.status === "running";
  }

  /**
   * Admits another action that writes to atuin (a sync, a delete, an atuin
   * update): a release function to call when it is done, or null while a job
   * runs. Taken before the action starts and checked by {@link start}, so a
   * job and the other writers exclude each other whichever comes first.
   */
  acquireWriter(): (() => void) | null {
    if (this.busy) return null;
    this.writers += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.writers -= 1;
    };
  }

  /** The running job, or else the last one to finish; null before any. */
  current(): PurgeJobState | null {
    return this.job ? { ...this.job } : null;
  }

  /**
   * Starts a job, or says why not: another is running (409), the category
   * is unknown (404) or is not purged one command at a time (422).
   */
  start(spec: PurgeJobSpec, actor: string): { ok: true; job: PurgeJobState } | StartRefusal {
    if (this.busy) {
      return { ok: false, status: 409, message: "Another purge is running. Wait for it, or stop it.", current: this.current()! };
    }
    if (this.writers > 0) {
      return {
        ok: false,
        status: 409,
        message: "Something else is writing to atuin right now (a sync or a delete). Try again in a moment.",
      };
    }
    let label: string;
    let everyCopy: string | undefined;
    let atuinAuthor: string | undefined;
    if (spec.kind === "category") {
      const category = HistoryStore.categories().find((c) => c.id === spec.category);
      if (!category) return { ok: false, status: 404, message: `Unknown category: ${spec.category}` };
      if (category.purge.kind !== "exact") {
        return { ok: false, status: 422, message: `${category.label} is not purged one command at a time.` };
      }
      label = category.label;
      // The category's per-copy rule (Agent-run: every copy an agent's),
      // re-checked right before each delete, as for a page's batch.
      everyCopy = category.copyPredicate;
      atuinAuthor = category.atuinAuthor;
    } else {
      label = "Near-duplicates";
    }

    this.cancelled = false;
    this.job = {
      id: crypto.randomUUID(),
      spec,
      label,
      actor,
      status: "running",
      startedAt: Date.now(),
      finishedAt: null,
      deleted: 0,
      removedRows: 0,
      alreadyGone: 0,
      refused: 0,
      batches: 0,
      total: 0,
      distinctLeft: 0,
      blocked: 0,
      truncated: false,
      stop: null,
      message: null,
    };
    const job = this.job;
    void this.run(job, { everyCopy, atuinAuthor });
    return { ok: true, job: { ...job } };
  }

  /**
   * Asks the running job `id` to stop after the command in progress. False
   * when it is not the running job.
   */
  cancel(id: string): boolean {
    if (!this.busy || this.job?.id !== id) return false;
    this.cancelled = true;
    return true;
  }

  /**
   * Calls `listener` with job `id`'s state now and on every change until the
   * job finishes or the returned function is called. Null when `id` is not
   * the current job.
   */
  subscribe(id: string, listener: Listener): (() => void) | null {
    if (this.job?.id !== id) return null;
    listener({ ...this.job });
    if (this.job.status !== "running") return () => undefined;
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private async run(job: PurgeJobState, guard: { everyCopy?: string; atuinAuthor?: string }): Promise<void> {
    try {
      // Listed once: the job goes through what was there when it started,
      // so a command recorded meanwhile is never deleted unseen.
      // One more than the cap, to tell a listing that is exactly full from
      // one that left some out.
      const asked = this.listingMax + 1;
      const listed =
        job.spec.kind === "category"
          ? await HistoryStore.commandsIn(job.spec.category, asked)
          : { commands: await HistoryStore.nearDuplicateRemovals(job.spec.threshold, asked), distinct: null };
      if (this.cancelled) return this.finish(job, "cancelled");
      const pending = listed.commands.slice(0, this.listingMax);
      job.total = pending.length;
      job.distinctLeft = pending.length;
      // A full listing may have stopped at the cap: what it left out is not
      // known to be protected, only not listed.
      job.truncated = listed.commands.length > this.listingMax;
      job.blocked =
        listed.distinct === null || job.truncated ? 0 : Math.max(listed.distinct - pending.length, 0);
      this.emit(job, true);

      for (let at = 0; at < pending.length; at += PURGE_BATCH) {
        if (this.cancelled) return this.finish(job, "cancelled");
        const commands = pending.slice(at, at + PURGE_BATCH);

        // Counted live as each command finishes, then replaced by the
        // batch's own tally, which is what the audit log records.
        const before = { deleted: job.deleted, removedRows: job.removedRows, alreadyGone: job.alreadyGone, refused: job.refused };
        const { body } = await runExactBatch({
          actor: job.actor,
          action: "delete-batch",
          rule: {
            mode: "exact",
            requested: commands.length,
            ...(job.spec.kind === "category" ? { category: job.spec.category } : { nearDuplicates: job.spec.threshold }),
            job: job.id,
          },
          commands,
          run: {
            ...(guard.everyCopy !== undefined ? { everyCopy: guard.everyCopy } : {}),
            ...(guard.atuinAuthor !== undefined ? { atuinAuthor: guard.atuinAuthor } : {}),
            onResult: (result) => {
              tally(job, result);
              this.emit(job);
            },
            shouldStop: () => this.cancelled,
          },
        });
        settle(job, before, body);
        // The commands this batch reached, whatever came of them: all of it,
        // or fewer when a cancel stopped it partway.
        const reached = body.deleted + body.alreadyGone + body.refused.length;
        job.distinctLeft = Math.max(pending.length - at - reached, 0);
        job.batches += 1;
        this.emit(job, true);

        // No "repeated": each batch is a new slice of the listing.
        const stop = purgeStop(body, commands, null);
        // A cancel mid-batch is reported as one, unless atuin failed partway
        // through a delete meanwhile: that warning must not be lost.
        if (this.cancelled && stop !== "uncertain") return this.finish(job, "cancelled");
        if (stop) {
          job.stop = stop;
          return this.finish(job, "stopped", commands.length);
        }
      }
      return this.finish(job, "done");
    } catch (err) {
      job.message = `The purge failed: ${err instanceof Error ? err.message : String(err)}`;
      this.finish(job, "failed");
    }
  }

  private finish(job: PurgeJobState, status: Exclude<PurgeJobStatus, "running">, lastBatch = PURGE_BATCH): void {
    job.status = status;
    job.finishedAt = Date.now();
    const removed = job.deleted.toLocaleString();
    if (status === "done") {
      job.message =
        `Removed ${removed} commands (${job.removedRows.toLocaleString()} entries) from ${job.label}.` +
        (job.refused > 0 ? ` ${job.refused.toLocaleString()} refused; the audit log says why.` : "") +
        (job.blocked > 0
          ? ` ${job.blocked.toLocaleString()} left: a longer command starts the same way, so deleting one would take the other too.`
          : "") +
        (job.truncated ? " More were eligible than one purge lists: run it again for the rest." : "");
    } else if (status === "cancelled") {
      job.message = `Stopped after ${removed}.`;
    } else if (status === "stopped" && job.stop) {
      const noun = job.spec.kind === "category" ? "commands" : "near-duplicates";
      job.message = describePurgeStop(job.stop, job.deleted, lastBatch, noun).text;
    }
    this.emit(job, true);
    this.listeners.clear();
  }

  /** Sends `job` to the listeners: now when `force`, else at most every EMIT_EVERY_MS. */
  private emit(job: PurgeJobState, force = false): void {
    const send = () => {
      this.pending = null;
      this.lastEmit = Date.now();
      const state = { ...job };
      for (const listener of this.listeners) {
        // A listener is a connection that can fail at any moment; that must
        // never reach the delete reporting progress (onResult).
        try {
          listener(state);
        } catch {
          this.listeners.delete(listener);
        }
      }
    };
    if (force) {
      if (this.pending) clearTimeout(this.pending);
      send();
      return;
    }
    if (this.pending) return;
    const wait = EMIT_EVERY_MS - (Date.now() - this.lastEmit);
    if (wait <= 0) send();
    else this.pending = setTimeout(send, wait);
  }
}

/** Counts one command's outcome as it happens. */
function tally(job: PurgeJobState, result: ExactDeleteResult): void {
  if (!result.ok) job.refused += 1;
  else if (result.removed > 0) {
    job.deleted += 1;
    job.removedRows += result.removed;
  } else job.alreadyGone += 1;
  // Reached, whatever the outcome: one fewer to go through.
  job.distinctLeft = Math.max(job.distinctLeft - 1, 0);
}

/** Replaces a batch's live counts with its own tally. */
function settle(
  job: PurgeJobState,
  before: Pick<PurgeJobState, "deleted" | "removedRows" | "alreadyGone" | "refused">,
  body: ExactBatchAnswer
): void {
  job.deleted = before.deleted + body.deleted;
  job.removedRows = before.removedRows + body.removedRows;
  job.alreadyGone = before.alreadyGone + body.alreadyGone;
  job.refused = before.refused + body.refused.length;
}

/** The one job runner the routes use. */
export const purgeJobs = new PurgeJobs();
