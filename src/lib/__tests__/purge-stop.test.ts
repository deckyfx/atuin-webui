import { describe, expect, test } from "bun:test";
import { describePurgeStop, purgeStop } from "../purge-stop";

describe("purge loop progress", () => {
  test("a round where every command was refused stops as refused", () => {
    expect(purgeStop({ deleted: 0, alreadyGone: 0 }, ["a"], null)).toBe("refused");
  });

  test("a round with no progress keeps its specific reason: atuin may have half done it, or scopes moved", () => {
    expect(purgeStop({ deleted: 0, outcomeUnknown: true }, ["a"], null)).toBe("uncertain");
    expect(purgeStop({ deleted: 0, refused: [{ command: "a", scopeChanged: true }] }, ["a"], null)).toBe("changed");
  });

  test("already-gone commands count as progress", () => {
    expect(purgeStop({ deleted: 0, alreadyGone: 1 }, ["a"], null)).toBeNull();
  });

  test("the same batch handed back twice stops, whatever the counts say, as a repeat", () => {
    expect(purgeStop({ deleted: 0, alreadyGone: 1 }, ["a", "b"], ["a", "b"])).toBe("repeated");
    // Deleted again after being recorded again: a repeat, not a refusal.
    expect(purgeStop({ deleted: 2 }, ["a", "b"], ["a", "b"])).toBe("repeated");
    expect(purgeStop({ deleted: 2 }, ["a", "c"], ["a", "b"])).toBeNull();
  });

  test("a batch atuin may have half done stops before the next submission", () => {
    expect(purgeStop({ deleted: 3, outcomeUnknown: true }, ["a"], null)).toBe("uncertain");
    expect(
      purgeStop({ deleted: 3, refused: [{ command: "b", message: "m", outcomeUnknown: true }] }, ["a", "b"], null)
    ).toBe("uncertain");
  });

  test("a command whose scope moved stops the purge without claiming a failure", () => {
    const body = { deleted: 1, refused: [{ command: "b", message: "Skipped", scopeChanged: true }] };
    expect(purgeStop(body, ["a", "b"], null)).toBe("changed");
    const toast = describePurgeStop("changed", 4, 2, "commands");
    expect(toast.kind).toBe("info");
    expect(toast.text).not.toContain("failed");
  });

  test("an ordinary partial batch proceeds", () => {
    expect(purgeStop({ deleted: 1, refused: [{ command: "b", message: "m" }] }, ["a", "b"], null)).toBeNull();
  });
});

describe("purge stop toast", () => {
  test("a repeat reports what was deleted and is not called a failure", () => {
    const toast = describePurgeStop("repeated", 52, 2, "commands");
    expect(toast.kind).toBe("info");
    expect(toast.text).toContain("52");
    expect(toast.text).not.toContain("could not be removed");
  });

  test("a refusal names how many could not be removed", () => {
    expect(describePurgeStop("refused", 0, 3, "near-duplicates")).toEqual({
      kind: "error",
      text: "Stopped after 0: 3 near-duplicates could not be removed.",
    });
  });

  test("an uncertain batch asks for a fresh look rather than a retry", () => {
    const toast = describePurgeStop("uncertain", 10, 50, "commands");
    expect(toast.kind).toBe("error");
    expect(toast.text).toContain("may have");
  });
});
