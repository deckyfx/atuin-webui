import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Elysia } from "elysia";
import { apiPlugin } from "../routeApi";
import * as auth from "../../services/auth";
import { ExactDelete, type ExactDeleteResult } from "../../services/exact-delete";
import { purgeJobs } from "../../services/purge-jobs";
import { AuditStore } from "../../stores/audit-store";
import { AtuinCli } from "../../services/atuin-cli";
import * as atuinBinary from "../../services/atuin-binary";
import { HistoryStore } from "../../stores/history-store";
import type { ResolvedCategory } from "../../lib/categories";

const app = new Elysia().use(apiPlugin);
const json = (method: string, body?: unknown): RequestInit => ({
  method,
  headers: { "content-type": "application/json" },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
const call = (path: string, init?: RequestInit) => app.handle(new Request(`http://localhost${path}`, init));

const MULTILINE: ResolvedCategory = {
  id: "multiline",
  label: "Multi-line scripts",
  description: "",
  cost: "",
  predicate: "1",
  purge: { kind: "exact" },
};

let restore: Array<{ mockRestore(): void }> = [];
beforeEach(() => {
  restore = [
    spyOn(auth, "isAuthorised").mockReturnValue(true),
    spyOn(AuditStore, "begin").mockResolvedValue(1),
    spyOn(AuditStore, "complete").mockResolvedValue(undefined),
    spyOn(HistoryStore, "categories").mockReturnValue([MULTILINE]),
    // Listed once per job.
    spyOn(HistoryStore, "candidatesIn").mockResolvedValue(["one", "two", "three"]),
    spyOn(HistoryStore, "deletableAmong").mockImplementation(async (commands) => [...commands]),
    // A slow delete, so a test can act while the job is running.
    spyOn(ExactDelete, "run").mockImplementation(async (commands, options) => {
      const results: ExactDeleteResult[] = [];
      for (const command of commands) {
        if (options?.shouldStop?.()) break;
        await Bun.sleep(15);
        const result = { command, ok: true, removed: 1 };
        results.push(result);
        options?.onResult?.(result);
      }
      return { results, removedRows: results.length };
    }),
  ];
});
afterEach(async () => {
  // The runner is a singleton: never leave a job running into the next test.
  for (let i = 0; i < 200 && purgeJobs.busy; i++) await Bun.sleep(5);
  for (const r of restore) r.mockRestore();
});

async function start(): Promise<string> {
  const res = await call("/api/jobs", json("POST", { kind: "category", category: "multiline" }));
  expect(res.status).toBe(202);
  return ((await res.json()) as { job: { id: string } }).job.id;
}

describe("purge job routes", () => {
  test("refuse a filter purge with a filter it does not know, starting nothing", async () => {
    const started = spyOn(purgeJobs, "start");
    restore.push(started);
    const res = await call(
      "/api/jobs",
      json("POST", { kind: "filter", filters: { status: "failed", cwdPrefix: "/x", hosts: "a" } })
    );
    expect(res.status).toBe(400);
    expect(((await res.json()) as { message: string }).message).toBe("Unknown filters: cwdPrefix, hosts");
    expect(started).not.toHaveBeenCalled();
  });

  test("start a purge by measure, and refuse a cut-off below its floor", async () => {
    restore.push(spyOn(HistoryStore, "measuredCandidates").mockResolvedValue(["a long one"]));
    const low = await call("/api/jobs", json("POST", { kind: "measure", measure: "length", min: 50 }));
    expect(low.status).toBe(422);
    const unknown = await call("/api/jobs", json("POST", { kind: "measure", measure: "width", min: 500 }));
    expect(unknown.status).toBe(422); // not in the schema's union
    const res = await call("/api/jobs", json("POST", { kind: "measure", measure: "chain", min: 2 }));
    expect(res.status).toBe(202);
    expect(((await res.json()) as { job: { label: string } }).job.label).toBe("Chained commands (2+ &&)");
  });

  test("count what a measure's cut-off takes, defaulting to its starting cut-off", async () => {
    const measured = spyOn(HistoryStore, "measured").mockImplementation(async (_m, min) => ({
      min,
      count: 4,
      distinct: 3,
      multiline: 1,
      sample: ["x"],
    }));
    restore.push(measured);
    const res = await call("/api/history/measure/length?min=800");
    expect(await res.json()).toMatchObject({ min: 800, count: 4, distinct: 3 });
    await call("/api/history/measure/chain");
    expect(measured.mock.calls[1]![1]).toBe(3);
    expect((await call("/api/history/measure/length?min=10")).status).toBe(422);
    expect((await call("/api/history/measure/width?min=500")).status).toBe(404);
  });

  test("start a job, then report it as current until it is done", async () => {
    const id = await start();
    const current = (await (await call("/api/jobs/current")).json()) as { job: { id: string; status: string } };
    expect(current.job).toMatchObject({ id, status: "running" });
    for (let i = 0; i < 200 && purgeJobs.busy; i++) await Bun.sleep(5);
    const after = (await (await call("/api/jobs/current")).json()) as { job: { status: string; deleted: number } };
    expect(after.job).toMatchObject({ status: "done", deleted: 3 });
  });

  test("stream the job's progress as server-sent events, unbuffered, ending with the outcome", async () => {
    const id = await start();
    const res = await call(`/api/jobs/${id}/events`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(res.headers.get("x-accel-buffering")).toBe("no");
    // The stream closes itself once the job is over.
    const text = await res.text();
    expect(text.startsWith("retry: 2000")).toBe(true);
    const states = text
      .split("\n\n")
      .filter((e) => e.startsWith("event: state"))
      .map((e) => JSON.parse(e.split("\ndata: ")[1]!) as { status: string; deleted: number });
    expect(states[0]!.status).toBe("running");
    expect(states.at(-1)).toMatchObject({ status: "done", deleted: 3 });
  });

  test("hold other deletes while one runs, and queue a second job behind it", async () => {
    restore.push(spyOn(HistoryStore, "nearDuplicateRemovals").mockResolvedValue([]));
    await start();
    const del = await call("/api/history/delete-batch", json("POST", { commands: ["x"] }));
    expect(del.status).toBe(409);
    const second = await call("/api/jobs", json("POST", { kind: "near-duplicates", threshold: 0.9 }));
    expect(second.status).toBe(202);
    const body = (await second.json()) as { queued: { id: string; label: string }; position: number };
    expect(body).toMatchObject({ queued: { label: "Near-duplicates" }, position: 1 });
    const overview = (await (await call("/api/jobs/current")).json()) as { queue: Array<{ id: string }> };
    expect(overview.queue.map((q) => q.id)).toEqual([body.queued.id]);
    // A queued purge is taken off with the same cancel.
    expect(await (await call(`/api/jobs/${body.queued.id}/cancel`, json("POST"))).json()).toEqual({ removed: true });
  });

  test("stop a running job on request, and refuse to stop one that is not running", async () => {
    const id = await start();
    const stop = await call(`/api/jobs/${id}/cancel`, json("POST"));
    expect(await stop.json()).toEqual({ cancelling: true });
    for (let i = 0; i < 200 && purgeJobs.busy; i++) await Bun.sleep(5);
    expect(purgeJobs.current()?.status).toBe("cancelled");
    expect((await call(`/api/jobs/${id}/cancel`, json("POST"))).status).toBe(409);
    expect((await call("/api/jobs/not-a-job/events")).status).toBe(404);
  });

  test("validate what a job is asked to purge", async () => {
    expect((await call("/api/jobs", json("POST", { kind: "near-duplicates", threshold: 0.2 }))).status).toBe(422);
    expect((await call("/api/jobs", json("POST", { kind: "everything" }))).status).toBe(422);
    expect((await call("/api/jobs", json("POST", { kind: "category", category: "nope" }))).status).toBe(404);
  });

  test("hold everything else that writes to atuin while a job runs", async () => {
    // Inert whatever happens: no atuin process is started and nothing is
    // downloaded, even if a route were to slip past its check.
    const inert = [
      spyOn(AtuinCli as unknown as { run: () => Promise<unknown> }, "run").mockResolvedValue({
        ok: false,
        stdout: "",
        stderr: "stubbed",
        exitCode: 1,
      }),
      spyOn(atuinBinary, "installAtuin").mockRejectedValue(new Error("stubbed")),
      // A job "running", without one racing the requests.
      spyOn(purgeJobs, "busy", "get").mockReturnValue(true),
    ];
    try {
      const routes: Array<[string, unknown]> = [
        ["/api/history/delete-exact", { command: "x" }],
        ["/api/prune/execute", { query: "x", searchMode: "full-text", filterMode: "global" }],
        ["/api/prune/execute-verbs", { verbs: ["ls"] }],
        ["/api/dedup", { expectedFingerprint: "f" }],
        ["/api/sync", undefined],
        // The router takes the trailing-slash form for the same route.
        ["/api/sync/", undefined],
        ["/api/doctor/update-atuin", { version: "18.29.0" }],
        ["/api/doctor/install-atuin", {}],
        ["/api/history/delete-batch", { commands: ["x"] }],
      ];
      for (const [path, body] of routes) {
        const res = await call(path, json("POST", body));
        expect([path, res.status]).toEqual([path, 409]);
      }
    } finally {
      for (const r of inert) r.mockRestore();
    }
  });

  test("do not start a job while another writer is still running, and free it when that writer ends, even by failing", async () => {
    let finishSync!: () => void;
    const inert: Array<{ mockRestore(): void }> = [
      spyOn(AtuinCli, "sync").mockImplementation(
        () => new Promise((done) => (finishSync = () => done({ ok: true, stdout: "", stderr: "", exitCode: 0 })))
      ),
    ];
    try {
      const sync = call("/api/sync", json("POST"));
      await Bun.sleep(10);
      const blocked = await call("/api/jobs", json("POST", { kind: "category", category: "multiline" }));
      expect(blocked.status).toBe(409);
      expect(((await blocked.json()) as { message: string }).message).toContain("writing to atuin");
      finishSync();
      await sync;
      // A writer whose handler fails gives its slot back as well.
      inert.push(spyOn(ExactDelete, "run").mockRejectedValue(new Error("boom")));
      const failed = await call("/api/history/delete-batch", json("POST", { commands: ["x"] }));
      expect(failed.status).toBeGreaterThanOrEqual(500);
      await Bun.sleep(10);
      // Proven by a job being admitted: a leaked slot would answer 409.
      const admitted = await call("/api/jobs", json("POST", { kind: "category", category: "multiline" }));
      expect(admitted.status).toBe(202);
      for (let i = 0; i < 200 && purgeJobs.busy; i++) await Bun.sleep(5);
    } finally {
      for (const r of inert) r.mockRestore();
    }
  });
});
