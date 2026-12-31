import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { parseHash, queryString, toHash, useRouteStore } from "../route-store";

describe("parseHash", () => {
  test("reads a section and its sub-route", () => {
    expect(parseHash("#analysis/thresholds")).toEqual({ section: "analysis", rest: ["thresholds"], query: {} });
    expect(parseHash("#history/list")).toEqual({ section: "history", rest: ["list"], query: {} });
  });

  test("sends the old Batch Prune link to Cleanup's Custom tab", () => {
    expect(parseHash("#prune")).toEqual({ section: "analysis", rest: ["custom"], query: {} });
    expect(parseHash("#/prune")).toEqual({ section: "analysis", rest: ["custom"], query: {} });
  });

  test("sends the old Insights link to the Overview, which holds it now", () => {
    expect(parseHash("#insights")).toEqual({ section: "overview", rest: [], query: {} });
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

describe("replaceQuery", () => {
  const original = (globalThis as { window?: unknown }).window;
  let writes: string[] = [];
  let hash = "";
  let refuse = false;
  beforeEach(() => {
    writes = [];
    refuse = false;
    hash = "#history";
    (globalThis as { window?: unknown }).window = {
      location: {
        get hash() {
          return hash;
        },
      },
      history: {
        replaceState: (_s: unknown, _t: string, url: string) => {
          if (refuse) throw new Error("SecurityError");
          writes.push(url);
          hash = url;
        },
      },
    };
    useRouteStore.setState({ route: { section: "history", rest: [], query: {} } });
  });
  afterEach(() => {
    (globalThis as { window?: unknown }).window = original;
  });

  test("rewrites the URL and the route in place", () => {
    useRouteStore.getState().replaceQuery({ status: "failed" });
    expect(writes).toEqual(["#history?status=failed"]);
    expect(useRouteStore.getState().route.query).toEqual({ status: "failed" });
  });

  test("leaves the URL alone while it already names the next page or filters", () => {
    hash = "#overview";
    useRouteStore.getState().replaceQuery({ status: "failed" });
    hash = "#history?status=unknown";
    useRouteStore.getState().replaceQuery({ status: "failed" });
    expect(writes).toEqual([]);
    expect(useRouteStore.getState().route.query).toEqual({});
  });

  test("carries on when the browser refuses the update", () => {
    refuse = true;
    expect(() => useRouteStore.getState().replaceQuery({ status: "failed" })).not.toThrow();
    expect(useRouteStore.getState().route.query).toEqual({});
  });
});
