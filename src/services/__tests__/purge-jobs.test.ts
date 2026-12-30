import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { PurgeJobs, type PurgeJobState } from "../purge-jobs";
import { ExactDelete, type ExactDeleteResult } from "../exact-delete";
import { AuditStore } from "../../stores/audit-store";
import { HistoryStore } from "../../stores/history-store";
import type { ResolvedCategory } from "../../lib/categories";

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
  ];
});
afterEach(() => {
  for (const r of restore) r.mockRestore();
});

/** commandsIn listing `commands` (of `distinct` in the category), after `delayMs`. */
function listing(commands: string[], distinct = commands.length, delayMs = 0) {
  const spy = spyOn(HistoryStore, "commandsIn").mockImplementation(async () => {
    if (delayMs) await Bun.sleep(delayMs);
    return { commands: [...commands], distinct };
  });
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
    listing(["a", "b", "c"], 5);
    deleting();
    const jobs = new PurgeJobs();
    jobs.start({ kind: "category", category: "agent-run" }, "owner");
    const job = await settled(jobs);
    expect(job).toMatchObject({ status: "done", deleted: 3, blocked: 2 });
    expect(job.message).toContain("2 left");
  });

  test("runs one at a time", async () => {
    listing(["a", "b"]);
    deleting(() => false, 20);
    const jobs = new PurgeJobs();
    expect(jobs.start({ kind: "category", category: "agent-run" }, "owner").ok).toBe(true);
    const second = jobs.start({ kind: "near-duplicates", threshold: 0.9 }, "owner");
    expect(second).toMatchObject({ ok: false, status: 409 });
    expect(jobs.busy).toBe(true);
    await settled(jobs);
    expect(jobs.busy).toBe(false);
  });

  test("stops between commands when asked, keeping what it did", async () => {
    listing(["a", "b", "c", "d"]);
    deleting(() => false, 15);
    const jobs = new PurgeJobs();
    const started = jobs.start({ kind: "category", category: "agent-run" }, "owner");
    if (!started.ok) throw new Error("did not start");
    await Bun.sleep(20);
    expect(jobs.cancel(started.job.id)).toBe(true);
    const job = await settled(jobs);
    expect(job.status).toBe("cancelled");
    expect(job.deleted).toBeGreaterThan(0);
    expect(job.deleted).toBeLessThan(4);
    expect(job.message).toBe(`Stopped after ${job.deleted}.`);
    // What it did not reach is still counted as left.
    expect(job.distinctLeft).toBe(4 - job.deleted);
  });

  test("ends as cancelled when asked while it is still listing", async () => {
    listing([], 0, 30);
    const run = deleting();
    const jobs = new PurgeJobs();
    const started = jobs.start({ kind: "category", category: "agent-run" }, "owner");
    if (!started.ok) throw new Error("did not start");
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
    if (!started.ok) throw new Error("did not start");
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
    if (!started.ok) throw new Error("did not start");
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
    restore.push(spyOn(HistoryStore, "commandsIn").mockRejectedValue(new Error("database is locked")));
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
      spyOn(HistoryStore, "commandsIn").mockImplementation(async (_id, limit) => ({
        commands: all.slice(0, Math.min(limit ?? all.length, all.length)),
        distinct: all.length + 5,
      }))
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
      spyOn(HistoryStore, "commandsIn").mockImplementation(async (_id, limit) => ({
        commands: all.slice(0, Math.min(limit ?? all.length, all.length)),
        distinct: all.length,
      }))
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
