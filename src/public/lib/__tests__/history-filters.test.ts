import { describe, expect, test } from "bun:test";
import { DEFAULT_FILTERS, filtersFromQuery, filtersToQuery, historyHref } from "../history-filters";

describe("History filters in the URL", () => {
  test("leave defaults out, and read back what they wrote", () => {
    expect(filtersToQuery(DEFAULT_FILTERS)).toEqual({});
    const filters = {
      ...DEFAULT_FILTERS,
      search: "git",
      match: "prefix" as const,
      status: "failed" as const,
      fromDate: "2026-12-01",
      session: "0199abcd",
    };
    expect(filtersFromQuery(filtersToQuery(filters))).toEqual(filters);
  });

  test("leave the match mode out while there is no search", () => {
    expect(filtersToQuery({ ...DEFAULT_FILTERS, match: "suffix" })).toEqual({});
  });

  test("fall back to defaults for values the page cannot show", () => {
    expect(filtersFromQuery({ match: "regex", status: "maybe", from: "yesterday", sort: "name" })).toEqual(DEFAULT_FILTERS);
  });

  test("take only real calendar days, leap days included", () => {
    expect(filtersFromQuery({ from: "2026-02-31" }).fromDate).toBe("");
    expect(filtersFromQuery({ to: "2026-13-01" }).toDate).toBe("");
    expect(filtersFromQuery({ from: "2028-02-29" }).fromDate).toBe("2028-02-29");
    expect(filtersFromQuery({ from: "2026-02-29" }).fromDate).toBe("");
  });

  test("link to History with the given filters", () => {
    expect(historyHref({ status: "failed" })).toBe("#history?status=failed");
    expect(historyHref({})).toBe("#history");
  });
});
