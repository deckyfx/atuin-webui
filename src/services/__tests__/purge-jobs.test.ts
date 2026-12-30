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

/** commandsIn handing out `batches` in turn, then nothing. */
function listing(batches: string[][]) {
  let i = 0;
  const spy = spyOn(HistoryStore, "commandsIn").mockImplementation(async () => {
    const commands = batches[i++] ?? [];
    return { commands, distinct: batches.slice(i - 1).flat().length };
  });
  restore.push(spy);
  return spy;
}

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
  test("deletes batch after batch until the category is empty, through the guarded batch path", async () => {
    listing([["a", "b"], ["c"]]);
    const run = deleting();
    const jobs = new PurgeJobs();
    const started = jobs.start({ kind: "category", category: "agent-run" }, "owner");
    expect(started.ok).toBe(true);

    const job = await settled(jobs);
    expect(job).toMatchObject({ status: "done", deleted: 3, removedRows: 6, batches: 2, refused: 0, label: "Agent-run commands" });
    expect(job.message).toContain("Removed 3 commands (6 entries)");
    // The category's per-copy rule and atuin filter go to every batch.
    expect(run.mock.calls[0]![1]).toMatchObject({ everyCopy: "author_kind = 2", atuinAuthor: "$all-agent" });
    // One audit entry per batch, naming the category and the job.
    expect(audits).toHaveLength(2);
    expect(audits[0]!.rule).toMatchObject({ mode: "exact", category: "agent-run", job: job.id });
    expect(audits[0]!.sample).toEqual(["a", "b"]);
  });

  test("runs one at a time", async () => {
    listing([["a"], ["b"]]);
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
    listing([["a", "b", "c", "d"]]);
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
  });

  test("stops, as the page's loop did, when a whole batch is refused", async () => {
    listing([["a", "b"], ["a", "b"]]);
    deleting(() => true);
    const jobs = new PurgeJobs();
    jobs.start({ kind: "category", category: "agent-run" }, "owner");
    const job = await settled(jobs);
    expect(job).toMatchObject({ status: "stopped", stop: "refused", refused: 2, deleted: 0, batches: 1 });
    expect(job.message).toContain("2 commands could not be removed");
  });

  test("stops when the same batch comes back after being deleted", async () => {
    listing([["a"], ["a"], ["a"]]);
    deleting();
    const jobs = new PurgeJobs();
    jobs.start({ kind: "category", category: "agent-run" }, "owner");
    expect(await settled(jobs)).toMatchObject({ status: "stopped", stop: "repeated", batches: 2 });
  });

  test("refuses an unknown category, and one not purged a command at a time", () => {
    const jobs = new PurgeJobs();
    expect(jobs.start({ kind: "category", category: "nope" }, "owner")).toMatchObject({ ok: false, status: 404 });
    expect(jobs.start({ kind: "category", category: "trivial" }, "owner")).toMatchObject({ ok: false, status: 422 });
    expect(jobs.current()).toBeNull();
  });

  test("sends its state to a subscriber as it goes, ending with the outcome", async () => {
    listing([["a", "b", "c"]]);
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
    const lefts = seen.map((st) => st.distinctLeft).filter((n): n is number => n !== null);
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
    const near = spyOn(HistoryStore, "nearDuplicateRemovals")
      .mockResolvedValueOnce(["x", "y"])
      .mockResolvedValueOnce([]);
    restore.push(near);
    deleting();
    const jobs = new PurgeJobs();
    jobs.start({ kind: "near-duplicates", threshold: 0.85 }, "owner");
    const job = await settled(jobs);
    expect(job).toMatchObject({ status: "done", deleted: 2, distinctLeft: null, label: "Near-duplicates" });
    expect(near.mock.calls[0]![0]).toBe(0.85);
    expect(audits[0]!.rule).toMatchObject({ nearDuplicates: 0.85 });
  });
});
