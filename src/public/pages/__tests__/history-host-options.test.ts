import { describe, expect, test } from "bun:test";
import { hostOptions, MAX_BATCH, pruneRuleSays } from "../HistoryPage";
import { MAX_COMMAND_BATCH } from "../../../services/exact-delete";

/**
 * The host <select> is controlled. "Filter to this session" sets the exact
 * atuin hostname (`box:me`), while /api/history/hosts lists machines (`box`);
 * with no option for the value, the select showed "All hosts" while every
 * request still sent `hostname=box:me`.
 */
describe("host selector options", () => {
  const machines = [
    { hostname: "box", count: 40 },
    { hostname: "laptop", count: 2 },
  ];

  test("a selected host the list lacks gets its own option, first", () => {
    expect(hostOptions(machines, "box:me")).toEqual([
      { value: "box:me", label: "box:me" },
      { value: "box", label: "box (40)" },
      { value: "laptop", label: "laptop (2)" },
    ]);
  });

  test("a listed host, or none, adds nothing", () => {
    expect(hostOptions(machines, "laptop").map((o) => o.value)).toEqual(["box", "laptop"]);
    expect(hostOptions(machines, "").map((o) => o.value)).toEqual(["box", "laptop"]);
  });
});

describe("batch delete limit", () => {
  test("the page's limit is the one the API enforces", () => {
    expect(MAX_BATCH).toBe(MAX_COMMAND_BATCH);
  });
});

describe("pruneRuleSays", () => {
  test("only plain lowercase text without spaces goes to a prune rule", () => {
    expect(pruneRuleSays("git")).toBe(true);
    expect(pruneRuleSays("docker-compose")).toBe(true);
    for (const s of ["", "rm ", "git push", "my_var", "50%", "a*b", "!x", "^x", "x$", "it's", "a|b", "Git"]) {
      expect(pruneRuleSays(s)).toBe(false);
    }
  });
});
