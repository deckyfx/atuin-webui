import { describe, expect, spyOn, test } from "bun:test";
import { Elysia } from "elysia";
import { apiPlugin } from "../routeApi";
import { appPlugin } from "../routeApp";
import * as auth from "../../services/auth";
import { ExactDelete, MAX_COMMAND_BATCH, type ExactDeleteResult } from "../../services/exact-delete";
import { AuditStore } from "../../stores/audit-store";
import { HistoryStore } from "../../stores/history-store";
import { VerbPurge } from "../../services/verb-purge";
import * as historyDb from "../../db/history";

/**
 * Composed as server.ts does and driven through `handle`, so no port is bound
 * and no database or atuin binary is touched: the token guard answers first.
 * Bodies are valid, so a 401 cannot be mistaken for a validation 422 that
 * happened to be checked before auth.
 */
const app = new Elysia().use(apiPlugin).use(appPlugin);

const json = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

const ROUTES: Array<[string, RequestInit?]> = [
  ["/api/history?session=s1&cwd=/tmp&from=0&to=1&sort=duration&author=agent"],
  ["/api/history/0190f2a0b1c2d3e4f5a6b7c8d9e0f1a2/context?n=5"],
  ["/api/secrets/scan"],
  ["/api/secrets/preview", json("POST", { ids: ["0190f2a0"] })],
  ["/api/secrets/delete", json("POST", { ids: ["0190f2a0"], expectedTotal: 1, expectedCommands: 1, expectedFingerprint: "f" })],
  ["/api/sync-health?staleDays=30"],
  [
    "/api/users/1",
    json("DELETE", { expectedScope: { sessions: 0, records: 0, legacyHistory: 0 } }),
  ],
];

describe("history & cleanup routes require the token", () => {
  for (const [path, init] of ROUTES) {
    test(`${init?.method ?? "GET"} ${path.split("?")[0]}`, async () => {
      const res = await app.handle(new Request(`http://localhost${path}`, init));
      expect(res.status).toBe(401);
    });
  }
});

describe("batch previews and deletes are bounded", () => {
  // Validation runs before the token guard, so the bound is observable here
  // without one: each command costs a full scan of history (MAX_COMMAND_BATCH).
  const ids = (n: number) => Array.from({ length: n }, (_, i) => `0190f2a0${i}`);

  test.each(["/api/secrets/preview", "/api/secrets/delete"])("%s refuses one id past the limit", async (path) => {
    const body = { expectedTotal: 1, expectedCommands: 1, expectedFingerprint: "f" };
    const at = await app.handle(new Request(`http://localhost${path}`, json("POST", { ...body, ids: ids(MAX_COMMAND_BATCH) })));
    const over = await app.handle(new Request(`http://localhost${path}`, json("POST", { ...body, ids: ids(MAX_COMMAND_BATCH + 1) })));
    expect(at.status).toBe(401);
    expect(over.status).toBe(422);
  });

  test.each(["/api/history/preview-batch", "/api/history/delete-batch"])(
    "%s refuses one command past the limit",
    async (path) => {
      const commands = (n: number) => Array.from({ length: n }, (_, i) => `cmd-${i}`);
      const at = await app.handle(new Request(`http://localhost${path}`, json("POST", { commands: commands(MAX_COMMAND_BATCH) })));
      const over = await app.handle(new Request(`http://localhost${path}`, json("POST", { commands: commands(MAX_COMMAND_BATCH + 1) })));
      expect(at.status).toBe(401);
      expect(over.status).toBe(422);
    }
  );

  test("a purge round cannot ask for more commands than one delete takes", async () => {
    const at = await app.handle(new Request(`http://localhost/api/history/analysis/x/commands?limit=${MAX_COMMAND_BATCH}`));
    const over = await app.handle(new Request(`http://localhost/api/history/analysis/x/commands?limit=${MAX_COMMAND_BATCH + 1}`));
    expect(at.status).toBe(401);
    expect(over.status).toBe(422);
  });
});

describe("/history/delete-batch holds the delete to the previewed counts", () => {
  test("the counts the page confirmed reach ExactDelete as expected", async () => {
    const spies = [
      spyOn(auth, "isAuthorised").mockReturnValue(true),
      spyOn(AuditStore, "begin").mockResolvedValue(1),
      spyOn(AuditStore, "complete").mockResolvedValue(undefined),
    ];
    const run = spyOn(ExactDelete, "run").mockResolvedValue({ results: [], removedRows: 0 });
    try {
      await app.handle(
        new Request(
          "http://localhost/api/history/delete-batch",
          json("POST", { commands: ["make"], expected: [{ command: "make", total: 2 }] })
        )
      );
      expect(run.mock.calls[0]?.[1]?.expected).toEqual(new Map([["make", 2]]));
    } finally {
      for (const s of [...spies, run]) s.mockRestore();
    }
  });

  test("a category's per-copy rule reaches ExactDelete as everyCopy", async () => {
    const spies = [
      spyOn(auth, "isAuthorised").mockReturnValue(true),
      spyOn(AuditStore, "begin").mockResolvedValue(1),
      spyOn(AuditStore, "complete").mockResolvedValue(undefined),
      spyOn(HistoryStore, "categories").mockReturnValue([
        { id: "agent-run", label: "", description: "", cost: "", predicate: "1", copyPredicate: "AGENT", purge: { kind: "exact" } },
      ]),
    ];
    const run = spyOn(ExactDelete, "run").mockResolvedValue({ results: [], removedRows: 0 });
    try {
      await app.handle(
        new Request(
          "http://localhost/api/history/delete-batch",
          json("POST", { commands: ["make"], category: "agent-run" })
        )
      );
      expect(run.mock.calls[0]?.[1]?.everyCopy).toBe("AGENT");
      const unknown = await app.handle(
        new Request("http://localhost/api/history/delete-batch", json("POST", { commands: ["make"], category: "nope" }))
      );
      expect(unknown.status).toBe(404);
      expect(run).toHaveBeenCalledTimes(1);
    } finally {
      for (const s of [...spies, run]) s.mockRestore();
    }
  });

  test("counts that leave a command out refuse the whole delete", async () => {
    const spies = [spyOn(auth, "isAuthorised").mockReturnValue(true)];
    const run = spyOn(ExactDelete, "run").mockResolvedValue({ results: [], removedRows: 0 });
    try {
      const res = await app.handle(
        new Request(
          "http://localhost/api/history/delete-batch",
          json("POST", { commands: ["make", "ls"], expected: [{ command: "make", total: 2 }] })
        )
      );
      expect(res.status).toBe(422);
      expect(run).not.toHaveBeenCalled();
    } finally {
      for (const s of [...spies, run]) s.mockRestore();
    }
  });
});

describe("/history/delete-batch reports uncertainty and reasons", () => {
  // Authorised, with the audit log and the deletes replaced: only the
  // handler's own answer is under test.
  const post = (commands: string[]) =>
    app.handle(new Request("http://localhost/api/history/delete-batch", json("POST", { commands })));
  const withRun = async (results: ExactDeleteResult[], commands: string[]) => {
    const spies = [
      spyOn(auth, "isAuthorised").mockReturnValue(true),
      spyOn(AuditStore, "begin").mockResolvedValue(1),
      spyOn(AuditStore, "complete").mockResolvedValue(undefined),
      spyOn(ExactDelete, "run").mockResolvedValue({
        results,
        removedRows: results.reduce((n, r) => n + r.removed, 0),
      }),
    ];
    try {
      const res = await post(commands);
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    } finally {
      for (const s of spies) s.mockRestore();
    }
  };
  const unknown: ExactDeleteResult = {
    command: "b",
    ok: false,
    removed: 0,
    outcomeUnknown: true,
    message: "Outcome unknown: atuin may have deleted some entries.",
  };

  test("a partial batch with an uncertain delete says so, keeping the completed counts", async () => {
    const { status, body } = await withRun([{ command: "a", ok: true, removed: 2 }, unknown], ["a", "b"]);
    expect(status).toBe(200);
    expect(body).toMatchObject({ deleted: 1, removedRows: 2, outcomeUnknown: true });
  });

  test("an ordinary batch is not flagged", async () => {
    const { body } = await withRun([{ command: "a", ok: true, removed: 2 }], ["a"]);
    expect(body.outcomeUnknown).toBe(false);
  });

  test("an all-uncertain batch is flagged and does not claim nothing was deleted", async () => {
    const { status, body } = await withRun([unknown], ["b"]);
    expect(status).toBe(500);
    expect(body.outcomeUnknown).toBe(true);
    expect(body.message).toContain("may have removed some entries");
    expect(body.message).not.toContain("Nothing was deleted");
  });

  test("an all-refused batch carries the command's own reason", async () => {
    const mismatch: ExactDeleteResult = {
      command: "c",
      ok: false,
      removed: 0,
      message: "Refusing: atuin would delete 1 entry for this command, but 2 are in history.db.",
    };
    const { status, body } = await withRun([mismatch], ["c"]);
    expect(status).toBe(500);
    expect(body.message).toBe(`Nothing was deleted. ${mismatch.message}`);
    expect((body.refused as ExactDeleteResult[])[0]?.message).toBe(mismatch.message);
  });
});

describe("/prune/execute-verbs holds each verb to the previewed bare count", () => {
  test("the confirmed counts, zeros included, reach VerbPurge unchanged and nothing is re-planned", async () => {
    const spies = [
      spyOn(auth, "isAuthorised").mockReturnValue(true),
      spyOn(AuditStore, "begin").mockResolvedValue(1),
      spyOn(AuditStore, "complete").mockResolvedValue(undefined),
      spyOn(historyDb, "getHistoryDb").mockReturnValue({} as ReturnType<typeof historyDb.getHistoryDb>),
    ];
    const plan = spyOn(VerbPurge, "plan");
    const runAll = spyOn(VerbPurge, "runAll").mockResolvedValue([]);
    try {
      await app.handle(
        new Request(
          "http://localhost/api/prune/execute-verbs",
          json("POST", {
            verbs: ["lsof", "ls"],
            expected: [{ verb: "lsof", bare: 1, bareCopies: "a".repeat(64) }, { verb: "ls", bare: 0 }],
          })
        )
      );
      expect(runAll.mock.calls[0]?.[1]?.bare).toEqual(
        new Map([
          ["lsof", { count: 1, copies: "a".repeat(64) }],
          ["ls", { count: 0 }],
        ])
      );
      expect(plan).not.toHaveBeenCalled();
    } finally {
      for (const s of [...spies, plan, runAll]) s.mockRestore();
    }
  });
});

describe("/prune/execute-verbs without a preview (Analysis) stays in the category's scope", () => {
  test("plans without the separator forms the category never counted", async () => {
    const spies = [
      spyOn(auth, "isAuthorised").mockReturnValue(true),
      spyOn(AuditStore, "begin").mockResolvedValue(1),
      spyOn(AuditStore, "complete").mockResolvedValue(undefined),
      spyOn(historyDb, "getHistoryDb").mockReturnValue({} as ReturnType<typeof historyDb.getHistoryDb>),
    ];
    const plan = spyOn(VerbPurge, "plan").mockResolvedValue(new Map([["cd", { count: 0 }]]));
    const runAll = spyOn(VerbPurge, "runAll").mockResolvedValue([]);
    try {
      await app.handle(new Request("http://localhost/api/prune/execute-verbs", json("POST", { verbs: ["cd"] })));
      expect(plan.mock.calls[0]?.[2]).toEqual({ joined: false });
    } finally {
      for (const s of [...spies, plan, runAll]) s.mockRestore();
    }
  });
});

describe("/prune/execute-verbs needs the previewed copies, not only their count", () => {
  test("a confirmed bare count above 0 without its fingerprint is refused", async () => {
    const spies = [spyOn(auth, "isAuthorised").mockReturnValue(true)];
    const runAll = spyOn(VerbPurge, "runAll").mockResolvedValue([]);
    try {
      const res = await app.handle(
        new Request("http://localhost/api/prune/execute-verbs", json("POST", { verbs: ["pwd"], expected: [{ verb: "pwd", bare: 1 }] }))
      );
      expect(res.status).toBe(422);
      expect(runAll).not.toHaveBeenCalled();
    } finally {
      for (const s of [...spies, runAll]) s.mockRestore();
    }
  });
});

describe("/history/filter-preview reads the filters the page sends", () => {
  test("the wrapped filters reach the preview, numbers and word lists included", async () => {
    // filtersUnappliable reads history.db's columns: stubbed, so the test
    // needs no history.db (CI has none unless an earlier test made one).
    const spies = [
      spyOn(auth, "isAuthorised").mockReturnValue(true),
      spyOn(HistoryStore, "filtersUnappliable").mockReturnValue(null),
    ];
    const preview = spyOn(HistoryStore, "filterPreview").mockReturnValue({
      rows: 0,
      commands: 0,
      removableRows: 0,
      removableUnknown: 0,
      kept: 0,
      keptRows: 0,
      sample: [],
      keptSample: [],
    });
    try {
      const res = await app.handle(
        new Request(
          "http://localhost/api/history/filter-preview",
          json("POST", { filters: { status: "failed", words: "cd,ls", hour: 0, weekday: 0, tz: "Europe/Berlin" } })
        )
      );
      expect(res.status).toBe(200);
      expect(preview.mock.calls[0]?.[0]).toMatchObject({
        status: "failed",
        words: ["cd", "ls"],
        hour: 0,
        weekday: 0,
        timeZone: "Europe/Berlin",
      });
      const badZone = await app.handle(
        new Request("http://localhost/api/history/filter-preview", json("POST", { filters: { hour: 1, tz: "Mars/Base" } }))
      );
      expect(badZone.status).toBe(400);
    } finally {
      for (const s of [...spies, preview]) s.mockRestore();
    }
  });

  test("refuses a filter it does not know rather than previewing without it", async () => {
    const spies = [spyOn(auth, "isAuthorised").mockReturnValue(true)];
    const preview = spyOn(HistoryStore, "filterPreview");
    try {
      const res = await app.handle(
        new Request(
          "http://localhost/api/history/filter-preview",
          json("POST", { filters: { status: "failed", cwdPrefix: "/home/u/proj" } })
        )
      );
      expect(res.status).toBe(400);
      expect(((await res.json()) as { message: string }).message).toBe("Unknown filter: cwdPrefix");
      expect(preview).not.toHaveBeenCalled();
    } finally {
      for (const s of [...spies, preview]) s.mockRestore();
    }
  });
});
