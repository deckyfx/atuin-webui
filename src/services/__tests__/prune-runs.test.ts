import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { pruneByRule } from "../prune-runs";
import { AtuinCli } from "../atuin-cli";
import { AuditStore } from "../../stores/audit-store";

let spies: Array<{ mockRestore(): void }> = [];
afterEach(() => {
  for (const s of spies) s.mockRestore();
  spies = [];
});

describe("pruneByRule", () => {
  test("reports none removed when the delete matched nothing (gone since the preview)", async () => {
    const complete = spyOn(AuditStore, "complete").mockResolvedValue(undefined);
    spies = [
      spyOn(AuditStore, "begin").mockResolvedValue(1),
      complete,
      spyOn(AtuinCli, "previewDelete").mockResolvedValue({ total: 5, unique: 1, sample: ["x"] }),
      spyOn(AtuinCli, "deleteMatching").mockResolvedValue({ ok: true, nothingMatched: true, stdout: "", stderr: "", exitCode: 0 }),
    ];
    const answer = await pruneByRule({ query: "x" }, "owner");
    expect(answer).toMatchObject({ status: 200, body: { removed: 0 } });
    expect(complete.mock.calls[0]?.[1]).toMatchObject({ succeeded: true, matchedCount: 0 });
  });
});
