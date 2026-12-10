import { describe, expect, test } from "bun:test";
import { purgeStalled } from "../AnalysisPage";

describe("purge loop progress", () => {
  test("a round where every command was refused stalls", () => {
    expect(purgeStalled({ deleted: 0, alreadyGone: 0 }, ["a"], null)).toBe(true);
  });

  test("already-gone commands count as progress", () => {
    expect(purgeStalled({ deleted: 0, alreadyGone: 1 }, ["a"], null)).toBe(false);
  });

  test("the same batch handed back twice stalls, whatever the counts say", () => {
    expect(purgeStalled({ deleted: 0, alreadyGone: 1 }, ["a", "b"], ["a", "b"])).toBe(true);
    expect(purgeStalled({ deleted: 2 }, ["a", "c"], ["a", "b"])).toBe(false);
  });
});
