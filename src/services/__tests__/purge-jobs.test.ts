import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { PurgeJobs, QUEUE_MAX, type PurgeJobState } from "../purge-jobs";
import { ExactDelete, type ExactDeleteResult } from "../exact-delete";
import { AuditStore } from "../../stores/audit-store";
import { HistoryStore } from "../../stores/history-store";
import type { ResolvedCategory } from "../../lib/categories";
import * as pruneRuns from "../prune-runs";
import { AtuinCli } from "../atuin-cli";

const AGENT_RUN: ResolvedCategory = {
  id: "agent-run",
  label: "Agent-run commands",
  description: "",
  cost: "",
  predicate: "1",
  copyPredicate: "author_kind = 2",
  atuinAuthor: "$all-agent",
  purge: { kind: "exact" },
};
const TRIVIAL: ResolvedCategory = { ...AGENT_RUN, id: "trivial", label: "Trivial", purge: { kind: "verbs", verbs: ["ls"] } };

type RunOptions = NonNullable<Parameters<typeof ExactDelete.run>[1]>;

/** Waits until job `jobs` is no longer running. */
async function settled(jobs: PurgeJobs): Promise<PurgeJobState> {
  for (let i = 0; i < 200; i++) {
    const job = jobs.current();
    if (job && job.status !== "running") return job;
    await Bun.sleep(5);
  }
  throw new Error("the job did not finish");
}

let restore: Array<{ mockRestore(): void }> = [];
let audits: Array<{ rule: unknown; sample?: string[] }> = [];
beforeEach(() => {
  audits = [];
  restore = [
    spyOn(AuditStore, "begin").mockImplementation(async (intent) => {
      audits.push({ rule: intent.rule, sample: intent.sample });
      return audits.length;
    }),
    spyOn(AuditStore, "complete").mockResolvedValue(undefined),
    spyOn(HistoryStore, "categories").mockReturnValue([AGENT_RUN, TRIVIAL]),
    // Every command deletable unless a test says otherwise (guarding).
    spyOn(HistoryStore, "deletableAmong").mockImplementation(async (commands) => [...commands]),
  ];
});
afterEach(() => {
  for (const r of restore) r.mockRestore();
});

/** candidatesIn listing `commands`, after `delayMs`. */
function listing(commands: string[], delayMs = 0) {
  const spy = spyOn(HistoryStore, "candidatesIn").mockImplementation(async () => {
    if (delayMs) await Bun.sleep(delayMs);
    return [...commands];
  });
  restore.push(spy);
  return spy;
}

/** deletableAmong leaving out `blocked` (a longer command protects them). */
function guarding(blocked: Set<string>) {
  const spy = spyOn(HistoryStore, "deletableAmong").mockImplementation(async (commands) =>
    commands.filter((c) => !blocked.has(c))
  );
  restore.push(spy);
  return spy;
}

const many = (n: number) => Array.from({ length: n }, (_, i) => `cmd ${i}`);

/** ExactDelete.run deleting every command (two entries each) unless `refuse` says not, reporting as it goes. */
function deleting(refuse: (command: string) => boolean = () => false, delayMs = 0) {
  const spy = spyOn(ExactDelete, "run").mockImplementation(async (commands, options?: RunOptions) => {
    const results: ExactDeleteResult[] = [];
    let removedRows = 0;
    for (const command of commands) {
      if (options?.shouldStop?.()) break;
      if (delayMs) await Bun.sleep(delayMs);
      const result: ExactDeleteResult = refuse(command)
        ? { command, ok: false, removed: 0, message: "refused" }
        : { command, ok: true, removed: 2 };
      removedRows += result.removed;
      results.push(result);
      options?.onResult?.(result);
    }
    return { results, removedRows };
  });
  restore.push(spy);
  return spy;
}

describe("a purge job", () => {
  test("lists once, then deletes batch after batch through the guarded batch path", async () => {
    const list = listing(many(120));
    const run = deleting();
    const jobs = new PurgeJobs();
    const started = jobs.start({ kind: "category", category: "agent-run" }, "owner");
    expect(started.ok).toBe(true);

    const job = await settled(jobs);
    expect(job).toMatchObject({ status: "done", deleted: 120, removedRows: 240, batches: 3, refused: 0, total: 120, distinctLeft: 0 });
    expect(job.message).toContain("Removed 120 commands (240 entries)");
    expect(list).toHaveBeenCalledTimes(1);
    expect(run.mock.calls.map((c) => c[0].length)).toEqual([50, 50, 20]);
    // The category's per-copy rule and atuin filter go to every batch.
    expect(run.mock.calls[0]![1]).toMatchObject({ everyCopy: "author_kind = 2", atuinAuthor: "$all-agent" });
    // One audit entry per batch, naming the category and the job.
    expect(audits).toHaveLength(3);
    expect(audits[0]!.rule).toMatchObject({ mode: "exact", category: "agent-run", job: job.id });
    expect(audits[0]!.sample).toEqual(many(50));
  });

  test("never deletes a command recorded after it started", async () => {
    const commands = ["a", "b"];
    listing(commands);
    const run = deleting(() => false, 5);
    const jobs = new PurgeJobs();
    jobs.start({ kind: "category", category: "agent-run" }, "owner");
    commands.push("recorded later");
    await settled(jobs);
    expect(run.mock.calls.flatMap((c) => [...c[0]])).toEqual(["a", "b"]);
  });

  test("says how many it left because a longer command protects them", async () => {
    listing(["a", "b", "c", "d", "e"]);
    guarding(new Set(["b", "d"]));
    const run = deleting();
    const jobs = new PurgeJobs();
    jobs.start({ kind: "category", category: "agent-run" }, "owner");
    const job = await settled(jobs);
    expect(job).toMatchObject({ status: "done", deleted: 3, blocked: 2, distinctLeft: 0 });
    expect(job.message).toContain("2 left");
    // Left out before the delete, so never refused by it (which would stop the job).
    expect(run.mock.calls.flatMap((c) => [...c[0]])).toEqual(["a", "c", "e"]);
  });

  test("says a command too long to check was left out, not that a longer one protects it", async () => {
    const huge = "x".repeat(50_000);
    listing(["a", huge]);
    // As deletableAmong does: an oversized command cannot be a LIKE pattern.
    guarding(new Set([huge]));
    deleting();
    const jobs = new PurgeJobs();
    jobs.start({ kind: "category", category: "agent-run" }, "owner");
    const job = await settled(jobs);
    expect(job).toMatchObject({ status: "done", deleted: 1, blocked: 0, unchecked: 1 });
    expect(job.message).toContain("too long to check");
    expect(job.message).not.toContain("longer command");
  });

  test("keeps the outcome of the running purge and of every one queued behind it", async () => {
    listing(["a"]);
    restore.push(spyOn(HistoryStore, "measuredCandidates").mockResolvedValue([]));
    deleting(() => false, 20);
    const jobs = new PurgeJobs();
    jobs.start({ kind: "category", category: "agent-run" }, "owner");
    for (let i = 0; i < QUEUE_MAX; i++) jobs.start({ kind: "measure", measure: "length", min: 100 + i }, "owner");
    for (let i = 0; i < 400 && jobs.overview().recent.length < QUEUE_MAX + 1; i++) await Bun.sleep(5);
    const { recent, now } = jobs.overview();
    expect(recent).toHaveLength(QUEUE_MAX + 1);
    expect(recent.at(-1)!.label).toBe("Agent-run commands");
    // On the same clock as finishedAt, for a page to tell what ended before it opened.
    expect(now).toBeGreaterThanOrEqual(recent[0]!.finishedAt!);
  });

  test("checks the guard a batch at a time, right before each batch", async () => {
    listing(many(120));
    const guard = guarding(new Set());
    deleting();
    const jobs = new PurgeJobs();
    jobs.start({ kind: "category", category: "agent-run" }, "owner");
    await settled(jobs);
    expect(guard.mock.calls.map((c) => c[0].length)).toEqual([50, 50, 20]);
  });

  test("goes on past a batch the guard leaves wholly out", async () => {
    const all = many(60);
    listing(all);
    guarding(new Set(all.slice(0, 50)));
    const run = deleting();
    const jobs = new PurgeJobs();
    jobs.start({ kind: "category", category: "agent-run" }, "owner");
    const job = await settled(jobs);
    expect(job).toMatchObject({ status: "done", deleted: 10, blocked: 50, distinctLeft: 0 });
    expect(run).toHaveBeenCalledTimes(1);
  });

  test("queues a purge started while another runs, and starts it when that one ends", async () => {
    listing(["a", "b"]);
    restore.push(spyOn(HistoryStore, "nearDuplicateRemovals").mockResolvedValue(["x", "y"]));
    const run = deleting(() => false, 10);
    const jobs = new PurgeJobs();
    const first = jobs.start({ kind: "category", category: "agent-run" }, "owner");
    expect(first).toMatchObject({ ok: true, job: { status: "running" } });
    const second = jobs.start({ kind: "near-duplicates", threshold: 0.9 }, "owner");
    expect(second).toMatchObject({ ok: true, queued: { label: "Near-duplicates", actor: "owner" }, position: 1 });
    expect(jobs.overview().queue).toHaveLength(1);
    // One at a time still: nothing else writes while either runs.
    expect(jobs.acquireWriter()).toBeNull();

    const last = await settled(jobs);
    expect(last).toMatchObject({ label: "Near-duplicates", status: "done", deleted: 2 });
    // The queued purge keeps the id it was queued under.
    expect(last.id).toBe((second as { queued: { id: string } }).queued.id);
    expect(run.mock.calls.flatMap((c) => [...c[0]])).toEqual(["a", "b", "x", "y"]);
    const { queue, recent } = jobs.overview();
    expect(queue).toEqual([]);
    expect(recent.map((j) => j.label)).toEqual(["Near-duplicates", "Agent-run commands"]);
  });

  test("refuses the same purge twice, and more than the queue holds", async () => {
    listing(["a"]);
    deleting(() => false, 50);
    const jobs = new PurgeJobs();
    jobs.start({ kind: "category", category: "agent-run" }, "owner");
    expect(jobs.start({ kind: "category", category: "agent-run" }, "owner")).toMatchObject({ ok: false, status: 409 });
    for (let i = 0; i < QUEUE_MAX; i++) {
      expect(jobs.start({ kind: "measure", measure: "length", min: 100 + i }, "owner").ok).toBe(true);
    }
    expect(jobs.start({ kind: "measure", measure: "length", min: 100 }, "owner")).toMatchObject({ ok: false, status: 409 });
    expect(jobs.start({ kind: "measure", measure: "chain", min: 2 }, "owner")).toMatchObject({
      ok: false,
      status: 409,
      message: expect.stringContaining("already queued"),
    });
    // Refusals still come before queueing: a bad spec is never queued.
    expect(jobs.start({ kind: "measure", measure: "length", min: 5 }, "owner")).toMatchObject({ ok: false, status: 422 });
    for (const q of jobs.overview().queue) jobs.cancel(q.id);
    await settled(jobs);
  });

  test("takes a queued purge off the queue, which then never runs", async () => {
    listing(["a"]);
    const near = spyOn(HistoryStore, "nearDuplicateRemovals").mockResolvedValue(["x"]);
    restore.push(near);
    deleting(() => false, 20);
    const jobs = new PurgeJobs();
    jobs.start({ kind: "category", category: "agent-run" }, "owner");
    const queued = jobs.start({ kind: "near-duplicates", threshold: 0.9 }, "owner") as { queued: { id: string } };
    expect(jobs.cancel(queued.queued.id)).toBe("removed");
    expect(jobs.cancel(queued.queued.id)).toBeNull();
    const job = await settled(jobs);
    expect(job.label).toBe("Agent-run commands");
    expect(near).not.toHaveBeenCalled();
  });

  test("goes on with the queue after a purge the user stopped", async () => {
    listing(["a", "b", "c"]);
    restore.push(spyOn(HistoryStore, "nearDuplicateRemovals").mockResolvedValue(["x"]));
    deleting(() => false, 15);
    const jobs = new PurgeJobs();
    const first = jobs.start({ kind: "category", category: "agent-run" }, "owner") as { job: { id: string } };
    jobs.start({ kind: "near-duplicates", threshold: 0.9 }, "owner");
    expect(jobs.cancel(first.job.id)).toBe("cancelling");
    const last = await settled(jobs);
    expect(last).toMatchObject({ label: "Near-duplicates", status: "done" });
    expect(jobs.overview().recent[1]!.status).toBe("cancelled");
  });

  test("drops the queue when a purge stops in trouble, and says so", async () => {
    listing(many(3));
    const near = spyOn(HistoryStore, "nearDuplicateRemovals").mockResolvedValue(["x"]);
    restore.push(near);
    deleting(() => true, 5); // every delete refused: the batch stops the job
    const jobs = new PurgeJobs();
    jobs.start({ kind: "category", category: "agent-run" }, "owner");
    jobs.start({ kind: "near-duplicates", threshold: 0.9 }, "owner");
    const job = await settled(jobs);
    expect(job).toMatchObject({ label: "Agent-run commands", status: "stopped" });
    expect(job.message).toContain("The queued purge was not started.");
    expect(jobs.overview().queue).toEqual([]);
    expect(near).not.toHaveBeenCalled();
  });

  test("stops between commands when asked, keeping what it did", async () => {
    listing(["a", "b", "c", "d"]);
    deleting(() => false, 15);
    const jobs = new PurgeJobs();
    const started = jobs.start({ kind: "category", category: "agent-run" }, "owner");
    if (!started.ok || !("job" in started)) throw new Error("did not start");
    await Bun.sleep(20);
    expect(jobs.cancel(started.job.id)).toBe("cancelling");
    const job = await settled(jobs);
    expect(job.status).toBe("cancelled");
    expect(job.deleted).toBeGreaterThan(0);
    expect(job.deleted).toBeLessThan(4);
    expect(job.message).toBe(`Stopped after ${job.deleted}.`);
    // What it did not reach is still counted as left.
    expect(job.distinctLeft).toBe(4 - job.deleted);
  });

  test("ends as cancelled when asked while it is still listing", async () => {
    listing([], 30);
    const run = deleting();
    const jobs = new PurgeJobs();
    const started = jobs.start({ kind: "category", category: "agent-run" }, "owner");
    if (!started.ok || !("job" in started)) throw new Error("did not start");
    jobs.cancel(started.job.id);
    expect((await settled(jobs)).status).toBe("cancelled");
    expect(run).not.toHaveBeenCalled();
  });

  test("stops, as the page's loop did, when a whole batch is refused", async () => {
    listing(many(60));
    deleting(() => true);
    const jobs = new PurgeJobs();
    jobs.start({ kind: "category", category: "agent-run" }, "owner");
    const job = await settled(jobs);
    expect(job).toMatchObject({ status: "stopped", stop: "refused", refused: 50, deleted: 0, batches: 1 });
    expect(job.message).toContain("50 commands could not be removed");
  });

  test("keeps going past a listener that throws, every command reported once", async () => {
    listing(["a", "b", "c"]);
    const run = deleting(() => false, 2);
    const jobs = new PurgeJobs();
    const started = jobs.start({ kind: "category", category: "agent-run" }, "owner");
    if (!started.ok || !("job" in started)) throw new Error("did not start");
    jobs.subscribe(started.job.id, (state) => {
      if (state.deleted > 0) throw new Error("connection gone");
    });
    const job = await settled(jobs);
    expect(job).toMatchObject({ status: "done", deleted: 3 });
    expect(run).toHaveBeenCalledTimes(1);
    expect(audits).toHaveLength(1);
  });

  test("refuses an unknown category, and one not purged a command at a time", () => {
    const jobs = new PurgeJobs();
    expect(jobs.start({ kind: "category", category: "nope" }, "owner")).toMatchObject({ ok: false, status: 404 });
    expect(jobs.start({ kind: "category", category: "trivial" }, "owner")).toMatchObject({ ok: false, status: 422 });
    expect(jobs.current()).toBeNull();
  });

  test("sends its state to a subscriber as it goes, ending with the outcome", async () => {
    listing(["a", "b", "c"]);
    deleting(() => false, 5);
    const jobs = new PurgeJobs();
    const started = jobs.start({ kind: "category", category: "agent-run" }, "owner");
    if (!started.ok || !("job" in started)) throw new Error("did not start");
    const seen: PurgeJobState[] = [];
    const unsubscribe = jobs.subscribe(started.job.id, (s) => seen.push(s));
    expect(unsubscribe).not.toBeNull();
    await settled(jobs);
    expect(seen[0]!.status).toBe("running");
    expect(seen.at(-1)).toMatchObject({ status: "done", deleted: 3 });
    // What is left counts down as commands go, from the listing's count.
    const lefts = seen.map((st) => st.distinctLeft).filter((_, i) => seen[i]!.total > 0);
    expect(lefts[0]).toBe(3);
    expect(lefts.at(-1)).toBe(0);
    expect(lefts.every((n, i) => i === 0 || n <= lefts[i - 1]!)).toBe(true);
    // A late subscriber gets the outcome at once.
    const late: PurgeJobState[] = [];
    jobs.subscribe(started.job.id, (s) => late.push(s));
    expect(late).toHaveLength(1);
    expect(late[0]!.status).toBe("done");
    expect(jobs.subscribe("another-id", () => undefined)).toBeNull();
  });

  test("reports a failure to list commands as a failed job, not a crash", async () => {
    restore.push(spyOn(HistoryStore, "candidatesIn").mockRejectedValue(new Error("database is locked")));
    const jobs = new PurgeJobs();
    jobs.start({ kind: "category", category: "agent-run" }, "owner");
    const job = await settled(jobs);
    expect(job.status).toBe("failed");
    expect(job.message).toContain("database is locked");
  });

  test("purges near-duplicates from their own listing", async () => {
    const near = spyOn(HistoryStore, "nearDuplicateRemovals").mockResolvedValue(["x", "y"]);
    restore.push(near);
    deleting();
    const jobs = new PurgeJobs();
    jobs.start({ kind: "near-duplicates", threshold: 0.85 }, "owner");
    const job = await settled(jobs);
    expect(job).toMatchObject({ status: "done", deleted: 2, blocked: 0, label: "Near-duplicates" });
    expect(near.mock.calls[0]![0]).toBe(0.85);
    expect(audits[0]!.rule).toMatchObject({ nearDuplicates: 0.85 });
  });

  test("purges by a measure from its own listing, at the cut-off given", async () => {
    const measured = spyOn(HistoryStore, "measuredCandidates").mockResolvedValue(["long one", "long two"]);
    restore.push(measured);
    deleting();
    const jobs = new PurgeJobs();
    const started = jobs.start({ kind: "measure", measure: "length", min: 800 }, "owner");
    expect(started).toMatchObject({ ok: true, job: { label: "Long commands (800+ characters)" } });
    const job = await settled(jobs);
    expect(job).toMatchObject({ status: "done", deleted: 2 });
    expect(measured.mock.calls[0]![0].id).toBe("length");
    expect(measured.mock.calls[0]![1]).toBe(800);
    expect(audits[0]!.rule).toMatchObject({ mode: "exact", measure: "length", min: 800 });
  });

  test("refuses a measure cut-off below its floor, and an unknown measure", () => {
    const jobs = new PurgeJobs();
    expect(jobs.start({ kind: "measure", measure: "length", min: 99 }, "owner")).toMatchObject({ ok: false, status: 422 });
    expect(jobs.start({ kind: "measure", measure: "chain", min: 0 }, "owner")).toMatchObject({ ok: false, status: 422 });
    expect(jobs.start({ kind: "measure", measure: "length", min: 150.5 }, "owner")).toMatchObject({ ok: false, status: 422 });
    expect(
      jobs.start({ kind: "measure", measure: "width" as "length", min: 200 }, "owner")
    ).toMatchObject({ ok: false, status: 404 });
    expect(jobs.current()).toBeNull();
  });

  test("keeps the uncertainty warning when a cancel coincides with a delete atuin may have half done", async () => {
    listing(["a", "b"]);
    const jobs = new PurgeJobs();
    restore.push(
      spyOn(ExactDelete, "run").mockImplementation(async (commands, options) => {
        jobs.cancel(jobs.current()!.id);
        const result: ExactDeleteResult = { command: commands[0]!, ok: false, removed: 0, outcomeUnknown: true, message: "?" };
        options?.onResult?.(result);
        return { results: [result], removedRows: 0 };
      })
    );
    jobs.start({ kind: "category", category: "agent-run" }, "owner");
    const job = await settled(jobs);
    expect(job).toMatchObject({ status: "stopped", stop: "uncertain" });
    expect(job.message).toContain("may have removed more");
  });

  test("does not count commands past the listing cap as protected", async () => {
    // Five eligible, a cap of three: the job takes three and says more are left.
    const all = many(5);
    restore.push(
      spyOn(HistoryStore, "candidatesIn").mockImplementation(async (_id, limit) =>
        all.slice(0, Math.min(limit ?? all.length, all.length))
      )
    );
    deleting();
    const jobs = new PurgeJobs();
    (jobs as unknown as { listingMax: number }).listingMax = 3;
    jobs.start({ kind: "category", category: "agent-run" }, "owner");
    const job = await settled(jobs);
    expect(job).toMatchObject({ status: "done", deleted: 3, truncated: true, blocked: 0 });
    expect(job.message).toContain("run it again");
  });

  test("does not claim more are left when the listing is exactly full", async () => {
    const all = many(3);
    restore.push(
      spyOn(HistoryStore, "candidatesIn").mockImplementation(async (_id, limit) =>
        all.slice(0, Math.min(limit ?? all.length, all.length))
      )
    );
    deleting();
    const jobs = new PurgeJobs();
    (jobs as unknown as { listingMax: number }).listingMax = 3;
    jobs.start({ kind: "category", category: "agent-run" }, "owner");
    const job = await settled(jobs);
    expect(job).toMatchObject({ status: "done", deleted: 3, truncated: false });
    expect(job.message).not.toContain("run it again");
  });
});

describe("one-call purges in the queue", () => {
  const verbResult = (verb: string, ok: boolean, removed: number, extra: Record<string, unknown> = {}) => ({
    verb,
    ok,
    removed,
    bareRemoved: 0,
    bareKept: 0,
    ...extra,
  });

  test("run a search-rule purge as a job, audited by the prune itself", async () => {
    const rule = spyOn(pruneRuns, "pruneByRule").mockResolvedValue({
      status: 200,
      body: { success: true, output: "", removed: 12 },
    });
    restore.push(rule);
    const jobs = new PurgeJobs();
    const started = jobs.start({ kind: "rule", rule: { query: "cd", searchMode: "prefix", filterMode: "global" } }, "owner");
    expect(started).toMatchObject({ ok: true, job: { label: "Commands starting with “cd”" } });
    const job = await settled(jobs);
    expect(job).toMatchObject({ status: "done", deleted: 12, total: 1, distinctLeft: 0 });
    expect(job.message).toBe("Removed 12 entries (Commands starting with “cd”).");
    expect(rule.mock.calls[0]![1]).toBe("owner");
  });

  test("refuse an empty search rule before queueing it", () => {
    const jobs = new PurgeJobs();
    expect(jobs.start({ kind: "rule", rule: { query: "  ", searchMode: "prefix", filterMode: "global" } }, "owner")).toMatchObject({
      ok: false,
      status: 422,
    });
  });

  test("describe a verb purge as Batch Prune does, refusals included", async () => {
    restore.push(
      spyOn(pruneRuns, "pruneVerbs").mockResolvedValue({
        status: 200,
        body: { removed: 40, results: [verbResult("cd", true, 40), verbResult("ls", false, 0, { message: "count moved" })] },
      })
    );
    const jobs = new PurgeJobs();
    jobs.start({ kind: "verbs", verbs: ["cd", "ls"], expected: [{ verb: "cd", bare: 0 }, { verb: "ls", bare: 0 }] }, "owner");
    const job = await settled(jobs);
    expect(job).toMatchObject({ status: "done", deleted: 40, refused: 1, label: "Verbs: cd, ls" });
    expect(job.message).toContain("Purged 40 entries; 1 command(s) refused");
    expect(job.message).toContain("ls: count moved");
  });

  test("treat the same verbs in another order as the same purge", async () => {
    listing(["a"]);
    deleting(() => false, 30);
    const jobs = new PurgeJobs();
    jobs.start({ kind: "category", category: "agent-run" }, "owner");
    expect(jobs.start({ kind: "verbs", verbs: ["cd", "ls"] }, "owner").ok).toBe(true);
    expect(jobs.start({ kind: "verbs", verbs: ["ls", "cd"] }, "owner")).toMatchObject({ ok: false, status: 409 });
    for (const q of jobs.overview().queue) jobs.cancel(q.id);
    // Let the running one end before the spies are restored.
    await settled(jobs);
  });

  test("go on with the queue when a stale preview refuses a dedup, and stop it when atuin fails", async () => {
    restore.push(
      spyOn(pruneRuns, "pruneDuplicates").mockResolvedValue({ status: 409, body: { message: "The duplicate set changed." } })
    );
    const rule = spyOn(pruneRuns, "pruneByRule").mockResolvedValue({ status: 500, body: { message: "atuin crashed" } });
    restore.push(rule);
    const verbs = spyOn(pruneRuns, "pruneVerbs");
    restore.push(verbs);
    listing(["a"]);
    deleting(() => false, 20);
    const jobs = new PurgeJobs();
    jobs.start({ kind: "category", category: "agent-run" }, "owner");
    jobs.start({ kind: "dedup", expectedFingerprint: "f" }, "owner");
    jobs.start({ kind: "rule", rule: { query: "x", searchMode: "prefix", filterMode: "global" } }, "owner");
    jobs.start({ kind: "verbs", verbs: ["cd"] }, "owner");
    const last = await settled(jobs);
    // dedup refused (stale) without deleting: the rule still ran; atuin failed
    // on it, so the verb purge behind it never started.
    expect(last).toMatchObject({ label: "Commands starting with “x”", status: "failed" });
    expect(last.message).toContain("The queued purge was not started.");
    expect(jobs.overview().recent[1]).toMatchObject({ label: "Exact duplicates", status: "stopped", message: "The duplicate set changed." });
    expect(verbs).not.toHaveBeenCalled();
  });

  test("stop a rule purge cancelled while it previews before it deletes, and go on with the queue", async () => {
    restore.push(
      spyOn(AtuinCli, "previewDelete").mockImplementation(async () => {
        await Bun.sleep(30);
        return { total: 5, unique: 1, sample: ["x 1"] };
      })
    );
    const del = spyOn(AtuinCli, "deleteMatching");
    restore.push(del);
    restore.push(
      spyOn(pruneRuns, "pruneDuplicates").mockResolvedValue({ status: 200, body: { success: true, output: "", removed: 2 } })
    );
    const jobs = new PurgeJobs();
    const started = jobs.start({ kind: "rule", rule: { query: "x", searchMode: "prefix", filterMode: "global" } }, "owner") as {
      job: { id: string };
    };
    jobs.start({ kind: "dedup", expectedFingerprint: "f" }, "owner");
    expect(jobs.cancel(started.job.id)).toBe("cancelling");
    const last = await settled(jobs);
    expect(del).not.toHaveBeenCalled();
    expect(audits).toHaveLength(0);
    expect(jobs.overview().recent[1]).toMatchObject({ label: "Commands starting with “x”", status: "cancelled", deleted: 0 });
    expect(last).toMatchObject({ label: "Exact duplicates", status: "done" });
  });

  test("drop the queue when atuin failed on one verb, though another went through", async () => {
    restore.push(
      spyOn(pruneRuns, "pruneVerbs").mockResolvedValue({
        status: 200,
        body: { removed: 4, results: [verbResult("cd", true, 4), verbResult("ls", false, 0, { cliFailed: true, message: "boom" })] },
      })
    );
    const dedup = spyOn(pruneRuns, "pruneDuplicates");
    restore.push(dedup);
    const jobs = new PurgeJobs();
    jobs.start({ kind: "verbs", verbs: ["cd", "ls"] }, "owner");
    jobs.start({ kind: "dedup", expectedFingerprint: "f" }, "owner");
    const job = await settled(jobs);
    expect(job).toMatchObject({ status: "failed" });
    expect(job.message).toContain("The queued purge was not started.");
    expect(dedup).not.toHaveBeenCalled();
  });

  test("go on with the queue when every verb's scope moved and nothing was removed", async () => {
    restore.push(
      spyOn(pruneRuns, "pruneVerbs").mockResolvedValue({
        status: 500,
        body: { removed: 0, results: [verbResult("pwd", false, 0, { message: "count moved" })] },
      })
    );
    restore.push(
      spyOn(pruneRuns, "pruneDuplicates").mockResolvedValue({ status: 200, body: { success: true, output: "", removed: 1 } })
    );
    const jobs = new PurgeJobs();
    jobs.start({ kind: "verbs", verbs: ["pwd"] }, "owner");
    jobs.start({ kind: "dedup", expectedFingerprint: "f" }, "owner");
    const last = await settled(jobs);
    expect(last).toMatchObject({ label: "Exact duplicates", status: "done" });
    expect(jobs.overview().recent[1]).toMatchObject({ label: "Verbs: pwd", status: "stopped" });
  });

  test("label and key a rule as the CLI runs it: full-text by default, every field counted", async () => {
    listing(["a"]);
    deleting(() => false, 30);
    const jobs = new PurgeJobs();
    jobs.start({ kind: "category", category: "agent-run" }, "owner");
    expect(jobs.start({ kind: "rule", rule: { query: "cd" } }, "owner")).toMatchObject({
      ok: true,
      queued: { label: "Commands containing “cd”" },
    });
    // The same rule spelled with its defaults is the same purge...
    expect(jobs.start({ kind: "rule", rule: { query: "cd", searchMode: "full-text", filterMode: "global" } }, "owner")).toMatchObject({
      ok: false,
      status: 409,
    });
    // ...one with another exit code is not.
    expect(jobs.start({ kind: "rule", rule: { query: "cd", exit: 1 } }, "owner").ok).toBe(true);
    for (const q of jobs.overview().queue) jobs.cancel(q.id);
    await settled(jobs);
  });

  test("count a rule atuin could not preview as atuin failing, and drop the queue", async () => {
    restore.push(
      spyOn(pruneRuns, "pruneByRule").mockResolvedValue({
        status: 503,
        body: { message: "Refusing to delete: could not preview the scope first." },
      })
    );
    const dedup = spyOn(pruneRuns, "pruneDuplicates");
    restore.push(dedup);
    const jobs = new PurgeJobs();
    jobs.start({ kind: "rule", rule: { query: "x" } }, "owner");
    jobs.start({ kind: "dedup", expectedFingerprint: "f" }, "owner");
    const job = await settled(jobs);
    expect(job).toMatchObject({ status: "failed" });
    expect(job.message).toContain("The queued purge was not started.");
    expect(dedup).not.toHaveBeenCalled();
  });

  test("count a verb purge atuin may have half done as trouble", async () => {
    restore.push(
      spyOn(pruneRuns, "pruneVerbs").mockResolvedValue({
        status: 200,
        body: { removed: 3, results: [verbResult("cd", false, 3, { outcomeUnknown: true, message: "?" })] },
      })
    );
    const jobs = new PurgeJobs();
    jobs.start({ kind: "verbs", verbs: ["cd"] }, "owner");
    expect((await settled(jobs)).status).toBe("failed");
  });
});

describe("a purge of History's filters", () => {
  test("lists what the filters remove, and holds every copy to them before each delete", async () => {
    const filters = { status: "failed" as const, search: "make", match: "prefix" as const };
    restore.push(spyOn(HistoryStore, "filterCandidates").mockReturnValue(["make test", "make lint"]));
    const guardRule = sql`exit not in (0, -1)`;
    const condition = spyOn(HistoryStore, "filterCondition").mockReturnValue(guardRule);
    restore.push(
      condition,
      spyOn(HistoryStore, "filtersApply").mockReturnValue(true),
      spyOn(HistoryStore, "filtersUnappliable").mockReturnValue(null)
    );
    const run = deleting();
    const jobs = new PurgeJobs();
    const started = jobs.start({ kind: "filter", filters }, "owner");
    expect(started).toMatchObject({ ok: true, job: { label: "History: failed, starting with “make”" } });
    const job = await settled(jobs);
    expect(job).toMatchObject({ status: "done", deleted: 2 });
    const options = run.mock.calls[0]?.[1];
    // Built afresh at each check, from these filters.
    expect(typeof options?.everyCopy).toBe("function");
    expect((options?.everyCopy as () => unknown)()).toBe(guardRule);
    expect(condition).toHaveBeenCalledWith(filters);
    expect(options?.everyCopyBroken).toContain("outside these filters");
    // No author filter: atuin's delete is not narrowed by author.
    expect(options?.atuinAuthor).toBeUndefined();
  });

  test("holds atuin's own delete to agent copies when the filters ask for an agent's", async () => {
    restore.push(
      spyOn(HistoryStore, "filterCandidates").mockReturnValue(["npm test"]),
      spyOn(HistoryStore, "filterCondition").mockReturnValue(sql`1`),
      spyOn(HistoryStore, "filtersApply").mockReturnValue(true),
      spyOn(HistoryStore, "filtersUnappliable").mockReturnValue(null)
    );
    const run = deleting();
    const jobs = new PurgeJobs();
    jobs.start({ kind: "filter", filters: { author: "agent", status: "failed" } }, "owner");
    await settled(jobs);
    expect(run.mock.calls[0]?.[1]?.atuinAuthor).toBe("$all-agent");
  });

  test("refuses filters that narrow nothing, and treats the same filters as one purge", async () => {
    restore.push(spyOn(HistoryStore, "filterCondition").mockReturnValue(sql`1`));
    restore.push(spyOn(HistoryStore, "filterCandidates").mockReturnValue([]));
    const applies = spyOn(HistoryStore, "filtersApply").mockImplementation((f) => Boolean(f.words?.length || f.search));
    restore.push(applies);
    const unappliable = spyOn(HistoryStore, "filtersUnappliable").mockImplementation((f) => (f.author ? "no author column" : null));
    restore.push(unappliable);
    const jobs = new PurgeJobs();
    expect(jobs.start({ kind: "filter", filters: {} }, "owner")).toMatchObject({ ok: false, status: 422 });
    expect(jobs.start({ kind: "filter", filters: { status: "failed", author: "human" } }, "owner")).toMatchObject({
      ok: false,
      status: 422,
      message: "no author column",
    });
    listing(["a"]);
    deleting(() => false, 30);
    jobs.start({ kind: "category", category: "agent-run" }, "owner");
    expect(jobs.start({ kind: "filter", filters: { words: ["cd", "ls"] } }, "owner").ok).toBe(true);
    expect(jobs.start({ kind: "filter", filters: { words: ["ls", "cd"] } }, "owner")).toMatchObject({ ok: false, status: 409 });
    // Defaults spelled out are the same purge.
    expect(jobs.start({ kind: "filter", filters: { search: "make" } }, "owner").ok).toBe(true);
    expect(jobs.start({ kind: "filter", filters: { search: "make", match: "contains" } }, "owner")).toMatchObject({
      ok: false,
      status: 409,
    });
    for (const q of jobs.overview().queue) jobs.cancel(q.id);
    await settled(jobs);
  });
});
