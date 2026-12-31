import { describe, expect, test } from "bun:test";
import { topCommandsSub } from "../DashboardPage";

/**
 * The card names where its [stats] settings came from, which only the
 * response knows. Before it arrives, and if it never does, the subtitle must
 * not claim either source.
 */
describe("most-run commands subtitle", () => {
  test("neutral while loading or after a failed request", () => {
    expect(topCommandsSub(null)).toBe("All time, normalised like `atuin stats`");
  });

  test("names the source once the response says it", () => {
    expect(topCommandsSub({ source: "config", invalidKeys: [] })).toBe(
      "All time, normalised like `atuin stats`, using your [stats] config"
    );
    expect(topCommandsSub({ source: "defaults", invalidKeys: [] })).toBe(
      "All time, normalised like `atuin stats`, with its default [stats] settings"
    );
  });

  test("lists ignored keys", () => {
    expect(topCommandsSub({ source: "config", invalidKeys: ["foo", "bar"] })).toBe(
      "All time, normalised like `atuin stats`, using your [stats] config (ignored: foo, bar)"
    );
  });
});
