import { describePurgeStop, purgeStop, type PurgeStop } from "../lib/purge-stop";
import { HistoryStore, likePatternFits } from "../stores/history-store";
import { runExactBatch, type ExactBatchAnswer } from "./exact-batch";
import type { ExactDeleteResult } from "./exact-delete";
import { describeCutoff, measureOf, refuseCutoff, type MeasureId } from "../lib/measures";
import { pruneByRule, pruneDuplicates, pruneVerbs, STOPPED_BEFORE_DELETE, type ExpectedBare } from "./prune-runs";
import type { SearchRule } from "./atuin-cli";
import { describeVerbPurge } from "../lib/verb-purge-result";
import { describeFilters, type HistoryFilters } from "../stores/history-query";
import type { SQL } from "drizzle-orm";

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
  | { kind: "near-duplicates"; threshold: number }
  /** Every command at or above `min` on a measure (lib/measures): its length, its `&&` count. */
  | { kind: "measure"; measure: MeasureId; min: number }
  /**
   * The one-call purges, queued like the rest (services/prune-runs): what a
   * search rule matches, whole verbs (held to the bare counts the caller
   * confirmed, if given), and dedup (held to the duplicate set it previewed).
   */
  | { kind: "rule"; rule: SearchRule }
  | { kind: "verbs"; verbs: string[]; expected?: ExpectedBare[] }
  | { kind: "dedup"; expectedFingerprint: string }
  /**
   * What History's filters match: the commands whose every live run does,
   * each held to the filters again right before its delete (a run recorded
   * since that falls outside them keeps the command).
   */
  | { kind: "filter"; filters: HistoryFilters };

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
   * Listed commands it left out because they cannot be removed one at a
   * time (a longer command starts the same way, and atuin's delete would
   * take it too). Counted as it goes: each batch is checked right before it
   * is deleted.
   */
  blocked: number;
  /**
   * Listed commands left out because they are too long for the guard to
   * check (a LIKE pattern has a size limit), so whether one could be removed
   * alone is unknown.
   */
  unchecked: number;
  /** More were eligible than one job lists (LISTING_MAX): running it again takes the rest. */
  truncated: boolean;
  /** Why a stopped job stopped. */
  stop: PurgeStop | null;
  /** The outcome in words, once finished. */
  message: string | null;
}

/** A purge waiting for the running one to end. */
export interface QueuedPurge {
  id: string;
  spec: PurgeJobSpec;
  label: string;
  actor: string;
  queuedAt: number;
}

/** What the queue panel shows: the running job (or the last to finish), what waits, what finished lately. */
export interface PurgeJobsOverview {
  job: PurgeJobState | null;
  queue: QueuedPurge[];
  recent: PurgeJobState[];
  /** The server's clock when this was read (ms): finishedAt is on this clock, not the browser's. */
  now: number;
}

/** The most purges that may wait at once. */
export const QUEUE_MAX = 10;

/**
 * Finished jobs kept for the queue panel: the running one and a full queue
 * behind it, so a page that reads only after all of them ended still learns
 * how each one did.
 */
const RECENT_MAX = QUEUE_MAX + 1;

/** A spec's guards and label, worked out when it is started or queued. */
interface Resolved {
  label: string;
  everyCopy?: string | SQL | (() => SQL);
  /** What a copy breaking `everyCopy` is, for the refusal (ExactDelete.run). */
  everyCopyBroken?: string;
  atuinAuthor?: string;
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
  /** Purges started while another ran, in order; each starts as the one before it ends. */
  private queue: Array<QueuedPurge & { resolved: Resolved }> = [];
  /** The latest finished jobs, newest first. */
  private recent: PurgeJobState[] = [];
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

  /** The running job (or the last to finish), the queue and the latest outcomes. */
  overview(): PurgeJobsOverview {
    return {
      job: this.current(),
      queue: this.queue.map(({ resolved: _resolved, ...item }) => ({ ...item })),
      recent: this.recent.map((job) => ({ ...job })),
      now: Date.now(),
    };
  }

  /**
   * Starts a job, queues it behind the running one, or says why not: the
   * category is unknown (404) or is not purged one command at a time (422),
   * the same purge already waits or runs, the queue is full, or something
   * else is writing to atuin (409).
   */
  start(
    spec: PurgeJobSpec,
    actor: string
  ): { ok: true; job: PurgeJobState } | { ok: true; queued: QueuedPurge; position: number } | StartRefusal {
    const resolved = resolve(spec);
    if (!resolved.ok) return resolved;
    if (this.busy) {
      const key = specKey(spec);
      if (specKey(this.job!.spec) === key || this.queue.some((q) => specKey(q.spec) === key)) {
        return { ok: false, status: 409, message: `${resolved.label} is already running or queued.`, current: this.current()! };
      }
      if (this.queue.length >= QUEUE_MAX) {
        return {
          ok: false,
          status: 409,
          message: `${QUEUE_MAX} purges are already queued. Wait for some to finish.`,
          current: this.current()!,
        };
      }
      const item = { id: crypto.randomUUID(), spec, label: resolved.label, actor, queuedAt: Date.now(), resolved };
      this.queue.push(item);
      const { resolved: _resolved, ...queued } = item;
      return { ok: true, queued: { ...queued }, position: this.queue.length };
    }
    if (this.writers > 0) {
      return {
        ok: false,
        status: 409,
        message: "Something else is writing to atuin right now (a sync or a delete). Try again in a moment.",
      };
    }
    return { ok: true, job: this.launch(spec, actor, resolved) };
  }

  /** Makes `spec` the running job and starts it. */
  private launch(spec: PurgeJobSpec, actor: string, resolved: Resolved, id: string = crypto.randomUUID()): PurgeJobState {
    this.cancelled = false;
    this.job = {
      id,
      spec,
      label: resolved.label,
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
      unchecked: 0,
      truncated: false,
      stop: null,
      message: null,
    };
    const job = this.job;
    void this.run(job, {
      everyCopy: resolved.everyCopy,
      everyCopyBroken: resolved.everyCopyBroken,
      atuinAuthor: resolved.atuinAuthor,
    });
    return { ...job };
  }

  /**
   * Asks the running job `id` to stop after the command in progress
   * ("cancelling"; what is queued behind it still runs), or takes queued
   * purge `id` off the queue ("removed"). Null when `id` is neither.
   */
  cancel(id: string): "cancelling" | "removed" | null {
    if (this.busy && this.job?.id === id) {
      this.cancelled = true;
      return "cancelling";
    }
    const at = this.queue.findIndex((q) => q.id === id);
    if (at === -1) return null;
    this.queue.splice(at, 1);
    return "removed";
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

  private async run(
    job: PurgeJobState,
    guard: { everyCopy?: string | SQL | (() => SQL); everyCopyBroken?: string; atuinAuthor?: string }
  ): Promise<void> {
    const spec = job.spec;
    if (spec.kind === "rule" || spec.kind === "verbs" || spec.kind === "dedup") return this.runPrune(job, spec);
    try {
      // Listed once: the job goes through what was there when it started,
      // so a command recorded meanwhile is never deleted unseen.
      // One more than the cap, to tell a listing that is exactly full from
      // one that left some out.
      const asked = this.listingMax + 1;
      // Every candidate, quickly: the guard against a longer command that
      // starts the same way is applied a batch at a time below, so the job
      // shows progress from the start instead of after one long query.
      const listed =
        spec.kind === "category"
          ? await HistoryStore.candidatesIn(spec.category, asked)
          : spec.kind === "measure"
            ? // Checked by start(): a job only exists for a known measure.
              await HistoryStore.measuredCandidates(measureOf(spec.measure)!, spec.min, asked)
            : spec.kind === "filter"
              ? HistoryStore.filterCandidates(spec.filters, asked)
              : await HistoryStore.nearDuplicateRemovals(spec.threshold, asked);
      if (this.cancelled) return this.finish(job, "cancelled");
      const pending = listed.slice(0, this.listingMax);
      job.total = pending.length;
      job.distinctLeft = pending.length;
      job.truncated = listed.length > this.listingMax;
      this.emit(job, true);

      for (let at = 0; at < pending.length; at += PURGE_BATCH) {
        if (this.cancelled) return this.finish(job, "cancelled");
        const slice = pending.slice(at, at + PURGE_BATCH);
        // Checked now, against the history as it is now: left out rather
        // than refused by the delete, which would stop the job.
        const commands = await HistoryStore.deletableAmong(slice);
        const unchecked = slice.filter((c) => !likePatternFits(c)).length;
        job.unchecked += unchecked;
        job.blocked += slice.length - commands.length - unchecked;
        if (commands.length === 0) {
          job.distinctLeft = Math.max(pending.length - at - slice.length, 0);
          this.emit(job);
          continue;
        }

        // Counted live as each command finishes, then replaced by the
        // batch's own tally, which is what the audit log records.
        const before = { deleted: job.deleted, removedRows: job.removedRows, alreadyGone: job.alreadyGone, refused: job.refused };
        const { body } = await runExactBatch({
          actor: job.actor,
          action: "delete-batch",
          rule: {
            mode: "exact",
            requested: commands.length,
            ...auditScope(job.spec),
            job: job.id,
          },
          commands,
          run: {
            ...(guard.everyCopy !== undefined ? { everyCopy: guard.everyCopy } : {}),
            ...(guard.everyCopyBroken !== undefined ? { everyCopyBroken: guard.everyCopyBroken } : {}),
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
        const reached = slice.length - commands.length + body.deleted + body.alreadyGone + body.refused.length;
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

  /**
   * A one-call purge: a single step, then its outcome. A refusal that
   * deleted nothing (a preview gone stale while it waited, an empty query)
   * stops it without dropping the queue; atuin failing does.
   */
  private async runPrune(
    job: PurgeJobState,
    spec: Extract<PurgeJobSpec, { kind: "rule" | "verbs" | "dedup" }>
  ): Promise<void> {
    job.total = 1;
    job.distinctLeft = 1;
    this.emit(job, true);
    // Stop is honoured before the delete starts and between verbs; an atuin
    // call already running is let finish.
    const shouldStop = () => this.cancelled;
    try {
      const answer =
        spec.kind === "rule"
          ? await pruneByRule(spec.rule, job.actor, shouldStop)
          : spec.kind === "verbs"
            ? await pruneVerbs(spec.verbs, spec.expected, job.actor, shouldStop)
            : await pruneDuplicates(spec.expectedFingerprint, job.actor, shouldStop);
      if (answer.status === STOPPED_BEFORE_DELETE) return this.finish(job, "cancelled");
      job.batches = 1;
      job.distinctLeft = 0;
      const body = answer.body as {
        removed?: unknown;
        message?: unknown;
        results?: Array<{ ok: boolean; outcomeUnknown?: boolean; cliFailed?: boolean; verb: string; removed: number; message?: string }>;
      };
      const removed = typeof body.removed === "number" ? body.removed : 0;
      job.deleted = removed;
      job.removedRows = removed;
      if (spec.kind === "verbs" && Array.isArray(body.results)) {
        job.refused = body.results.filter((r) => !r.ok).length;
        job.message = describeVerbPurge({ removed, results: body.results });
        // atuin may have removed more than it reported: trouble, not a refusal.
        // atuin failing (or maybe having removed more than it reported) is
        // trouble, and drops the queue, even beside verbs that went through.
        if (body.results.some((r) => r.outcomeUnknown || r.cliFailed)) return this.finish(job, "failed");
        if (this.cancelled && body.results.length < spec.verbs.length) return this.finish(job, "cancelled");
        // Every verb refused because its scope moved since the preview, and
        // nothing removed: a stale preview, so the queue goes on.
        if (answer.status >= 300 && removed === 0) return this.finish(job, "stopped");
        return this.finish(job, answer.status < 300 ? "done" : "failed");
      }
      if (answer.status < 300) {
        job.message = `Removed ${removed.toLocaleString()} entries (${job.label}).`;
        return this.finish(job, "done");
      }
      job.message = typeof body.message === "string" ? body.message : `${job.label}: refused.`;
      // atuin failing (a rule it could not preview is a 503) is trouble; a
      // stale preview refused (409, 422) is not.
      return this.finish(job, answer.status >= 500 ? "failed" : "stopped");
    } catch (err) {
      job.message = `The purge failed: ${err instanceof Error ? err.message : String(err)}`;
      this.finish(job, "failed");
    }
  }

  private finish(job: PurgeJobState, status: Exclude<PurgeJobStatus, "running">, lastBatch = PURGE_BATCH): void {
    job.status = status;
    job.finishedAt = Date.now();
    const removed = job.deleted.toLocaleString();
    if (status === "done" && job.message === null) {
      job.message =
        `Removed ${removed} commands (${job.removedRows.toLocaleString()} entries) from ${job.label}.` +
        (job.refused > 0 ? ` ${job.refused.toLocaleString()} refused; the audit log says why.` : "") +
        (job.blocked > 0
          ? ` ${job.blocked.toLocaleString()} left: a longer command starts the same way, so deleting one would take the other too.`
          : "") +
        (job.unchecked > 0
          ? ` ${job.unchecked.toLocaleString()} left: too long to check whether deleting one would take another command too.`
          : "") +
        (job.truncated ? " More were eligible than one purge lists: run it again for the rest." : "");
    } else if (status === "cancelled") {
      job.message = `Stopped after ${removed}.`;
    } else if (status === "stopped" && job.stop) {
      const noun = job.spec.kind === "near-duplicates" ? "near-duplicates" : "commands";
      job.message = describePurgeStop(job.stop, job.deleted, lastBatch, noun).text;
    }
    // What is queued runs next, unless this one ended in trouble (atuin
    // failing, refusing, or recording what it deleted): the next would most
    // likely meet the same, so the queue is dropped and says so.
    // A one-call purge refused before deleting anything (stopped, with no
    // stop reason) is no sign of trouble for the next.
    const fine = status === "done" || status === "cancelled" || (status === "stopped" && job.stop === null);
    const next = fine ? this.queue.shift() : undefined;
    if (!next && this.queue.length > 0) {
      const n = this.queue.length;
      job.message = `${job.message ?? `${job.label}: ${status}.`} ${n === 1 ? "The queued purge was" : `The ${n} queued purges were`} not started.`;
      this.queue = [];
    }
    this.emit(job, true);
    this.listeners.clear();
    this.recent = [{ ...job }, ...this.recent].slice(0, RECENT_MAX);
    // Started straight away, so no other writer slips in between.
    if (next) this.launch(next.spec, next.actor, next.resolved, next.id);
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

/** A spec's label and guards, or why it cannot run. */
function resolve(spec: PurgeJobSpec): ({ ok: true } & Resolved) | StartRefusal {
  if (spec.kind === "category") {
    const category = HistoryStore.categories().find((c) => c.id === spec.category);
    if (!category) return { ok: false, status: 404, message: `Unknown category: ${spec.category}` };
    if (category.purge.kind !== "exact") {
      return { ok: false, status: 422, message: `${category.label} is not purged one command at a time.` };
    }
    // The category's per-copy rule (Agent-run: every copy an agent's),
    // re-checked right before each delete, as for a page's batch.
    return { ok: true, label: category.label, everyCopy: category.copyPredicate, atuinAuthor: category.atuinAuthor };
  }
  if (spec.kind === "measure") {
    const measure = measureOf(spec.measure);
    if (!measure) return { ok: false, status: 404, message: `Unknown measure: ${spec.measure}` };
    const refused = refuseCutoff(measure, spec.min);
    if (refused) return { ok: false, status: 422, message: refused };
    return { ok: true, label: `${measure.label} (${describeCutoff(measure, spec.min)})` };
  }
  if (spec.kind === "rule") {
    if (!spec.rule.query.trim()) return { ok: false, status: 422, message: "Refusing to run a delete with an empty query." };
    // As the CLI runs it: full-text when no mode is given (AtuinCli.searchArgs).
    const mode = spec.rule.searchMode ?? "full-text";
    const how = mode === "full-text" ? "containing" : mode === "prefix" ? "starting with" : "fuzzily matching";
    const before = spec.rule.before ? `, older than ${spec.rule.before}` : "";
    return { ok: true, label: `Commands ${how} “${spec.rule.query}”${before}` };
  }
  if (spec.kind === "verbs") {
    const shown = spec.verbs.slice(0, 4).join(", ");
    const more = spec.verbs.length > 4 ? ` +${spec.verbs.length - 4} more` : "";
    return { ok: true, label: `Verbs: ${shown}${more}` };
  }
  if (spec.kind === "dedup") return { ok: true, label: "Exact duplicates" };
  if (spec.kind === "filter") {
    // Only what this history.db can apply counts: an author filter on a
    // database without the column, or a bound past every timestamp, would
    // leave the purge unfiltered.
    const unappliable = HistoryStore.filtersUnappliable(spec.filters);
    if (unappliable) return { ok: false, status: 422, message: unappliable };
    if (!HistoryStore.filtersApply(spec.filters)) {
      return { ok: false, status: 422, message: "Refusing a purge with no filter: it would take the whole history." };
    }
    const filters = spec.filters;
    return {
      ok: true,
      label: `History: ${describeFilters(filters)}`,
      // History's filters, held right before each delete to every live copy,
      // and built afresh each time (a local hour's offsets follow the history).
      everyCopy: () => HistoryStore.filterCondition(filters),
      everyCopyBroken: "outside these filters (recorded since the purge listed it)",
      // As the Agent-run category: atuin's own delete is held to agent copies
      // too, so one a person types while it runs is never taken with them.
      ...(filters.author === "agent" ? { atuinAuthor: "$all-agent" } : {}),
    };
  }
  return { ok: true, label: "Near-duplicates" };
}

/** Two specs that purge the same thing have the same key. */
function specKey(spec: PurgeJobSpec): string {
  switch (spec.kind) {
    case "category":
      return `category:${spec.category}`;
    case "measure":
      return `measure:${spec.measure}:${spec.min}`;
    case "near-duplicates":
      return `near-duplicates:${spec.threshold}`;
    case "rule":
      // Every field that changes what the rule reaches, defaults as the CLI
      // applies them, so the same purge spelled two ways is one purge.
      return `rule:${JSON.stringify([
        spec.rule.query,
        spec.rule.searchMode ?? "full-text",
        spec.rule.filterMode ?? "global",
        spec.rule.cwd ?? "",
        spec.rule.exit ?? null,
        [...(spec.rule.author ?? [])].sort(),
        spec.rule.before ?? "",
        spec.rule.after ?? "",
        spec.rule.limit ?? null,
      ])}`;
    case "verbs":
      return `verbs:${JSON.stringify([...spec.verbs].map((v) => v.trim()).sort())}`;
    case "dedup":
      return "dedup";
    case "filter":
      // Keys sorted, words in order of no importance: the same filters spelled
      // two ways are one purge.
      return `filter:${JSON.stringify(canonicalFilters(spec.filters))}`;
  }
}

/**
 * `filters` with what does not change the query left out, so the same purge
 * spelled two ways has one key: defaults (contains, UTC), a match mode with
 * no search, a zone with no hour or weekday, and the order of words.
 */
function canonicalFilters(filters: HistoryFilters): Array<[string, unknown]> {
  const local = filters.hour !== undefined || filters.weekday !== undefined;
  const canonical: Record<string, unknown> = {
    ...filters,
    match: filters.search && filters.match && filters.match !== "contains" ? filters.match : undefined,
    words: filters.words?.length ? [...new Set(filters.words)].sort() : undefined,
    timeZone: local ? (filters.timeZone ?? "UTC") : undefined,
  };
  return Object.entries(canonical)
    .filter(([, v]) => v !== undefined && v !== "")
    .sort(([a], [b]) => a.localeCompare(b));
}

/** What a job's audit entries name as the scope of each batch. */
function auditScope(spec: PurgeJobSpec): Record<string, string | number> {
  switch (spec.kind) {
    case "category":
      return { category: spec.category };
    case "measure":
      return { measure: spec.measure, min: spec.min };
    case "near-duplicates":
      return { nearDuplicates: spec.threshold };
    case "filter":
      return { filters: describeFilters(spec.filters) };
    // Not batched: each audits itself (services/prune-runs).
    case "rule":
    case "verbs":
    case "dedup":
      return {};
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
