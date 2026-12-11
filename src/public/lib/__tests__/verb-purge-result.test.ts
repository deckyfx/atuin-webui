import { describe, expect, test } from "bun:test";
import { describeVerbPurge, isVerbPurgeAnswer } from "../verb-purge-result";

describe("verb purge result", () => {
  test("a refusal says what was removed, why the rest was not, and to preview again", () => {
    const text = describeVerbPurge({
      removed: 1,
      results: [{ verb: "pwd", ok: false, removed: 1, message: "Skipped: 2 entries now, 1 when confirmed." }],
    });
    expect(text).toContain("Purged 1 entries; 1 command(s) refused");
    expect(text).toContain("Preview again");
    expect(text).toContain("pwd: Skipped: 2 entries now, 1 when confirmed.");
  });

  test("the all-refused 500 body is recognised as an answer; other errors are not", () => {
    expect(isVerbPurgeAnswer({ removed: 0, results: [] })).toBe(true);
    expect(isVerbPurgeAnswer({ message: "boom" })).toBe(false);
  });
});
