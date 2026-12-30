import { describe, expect, test } from "bun:test";
import { parseHash, toHash } from "../route-store";

describe("parseHash", () => {
  test("reads a section and its sub-route", () => {
    expect(parseHash("#analysis/thresholds")).toEqual({ section: "analysis", rest: ["thresholds"] });
    expect(parseHash("#history/list")).toEqual({ section: "history", rest: ["list"] });
  });

  test("sends the old Batch Prune link to Cleanup's Custom tab", () => {
    expect(parseHash("#prune")).toEqual({ section: "analysis", rest: ["custom"] });
    expect(parseHash("#/prune")).toEqual({ section: "analysis", rest: ["custom"] });
  });

  test("falls back to the overview for anything unknown", () => {
    expect(parseHash("#nowhere")).toEqual({ section: "overview", rest: [] });
    expect(parseHash("")).toEqual({ section: "overview", rest: [] });
  });

  test("round-trips a tab through toHash", () => {
    expect(parseHash(toHash("analysis", ["custom"]))).toEqual({ section: "analysis", rest: ["custom"] });
  });
});
