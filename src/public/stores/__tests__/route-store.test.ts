import { describe, expect, test } from "bun:test";
import { parseHash, queryString, toHash } from "../route-store";

describe("parseHash", () => {
  test("reads a section and its sub-route", () => {
    expect(parseHash("#analysis/thresholds")).toEqual({ section: "analysis", rest: ["thresholds"], query: {} });
    expect(parseHash("#history/list")).toEqual({ section: "history", rest: ["list"], query: {} });
  });

  test("sends the old Batch Prune link to Cleanup's Custom tab", () => {
    expect(parseHash("#prune")).toEqual({ section: "analysis", rest: ["custom"], query: {} });
    expect(parseHash("#/prune")).toEqual({ section: "analysis", rest: ["custom"], query: {} });
  });

  test("falls back to the overview for anything unknown", () => {
    expect(parseHash("#nowhere")).toEqual({ section: "overview", rest: [], query: {} });
    expect(parseHash("")).toEqual({ section: "overview", rest: [], query: {} });
  });

  test("round-trips a tab through toHash", () => {
    expect(parseHash(toHash("analysis", ["custom"]))).toEqual({ section: "analysis", rest: ["custom"], query: {} });
  });

  test("reads the query after the path, and round-trips one with reserved characters", () => {
    expect(parseHash("#history?status=failed&search=git")).toEqual({
      section: "history",
      rest: [],
      query: { status: "failed", search: "git" },
    });
    const query = { search: "a&b=c #d?e/f", cwd: "/home/u" };
    expect(parseHash(toHash("history", [], query))).toEqual({ section: "history", rest: [], query });
  });

  test("spells an empty query as no query, and equal queries the same", () => {
    expect(toHash("history", [], {})).toBe("#history");
    expect(queryString({ a: "1", b: "x y" })).toBe(queryString({ a: "1", b: "x y" }));
  });
});
