import { describe, expect, test } from "bun:test";
import { highlightSegments } from "../highlight";

describe("highlightSegments", () => {
  test("an empty query marks nothing", () => {
    expect(highlightSegments("git status", "")).toEqual([{ text: "git status", match: false }]);
  });

  test("marks every occurrence, case-insensitively, preserving original case", () => {
    expect(highlightSegments("Git log; git push", "git")).toEqual([
      { text: "Git", match: true },
      { text: " log; ", match: false },
      { text: "git", match: true },
      { text: " push", match: false },
    ]);
  });

  test("treats markup and regex metacharacters as literal text", () => {
    const cmd = 'echo "<b>a.*b</b>" | grep a.*b';
    const segs = highlightSegments(cmd, "a.*b");
    expect(segs.filter((s) => s.match).map((s) => s.text)).toEqual(["a.*b", "a.*b"]);
    expect(segs.map((s) => s.text).join("")).toBe(cmd);
  });

  test("folds ASCII only, as SQLite's lower() does, so indices never shift", () => {
    // "İ" lowercases to two code units under toLowerCase(); an index-based
    // splitter built on that would mark the wrong characters after it.
    const cmd = "echo İstanbul && cd TMP";
    const segs = highlightSegments(cmd, "tmp");
    expect(segs.map((s) => s.text).join("")).toBe(cmd);
    expect(segs.find((s) => s.match)?.text).toBe("TMP");
  });

  test("no match returns the text whole", () => {
    expect(highlightSegments("ls", "zz")).toEqual([{ text: "ls", match: false }]);
  });

  test("marks only the start for prefix, the end for suffix, the whole for exact", () => {
    expect(highlightSegments("git log git", "GIT", "prefix")).toEqual([
      { text: "git", match: true },
      { text: " log git", match: false },
    ]);
    expect(highlightSegments("git log git", "git", "suffix")).toEqual([
      { text: "git log ", match: false },
      { text: "git", match: true },
    ]);
    expect(highlightSegments("log git", "git", "prefix")).toEqual([{ text: "log git", match: false }]);
    expect(highlightSegments("ls", "ls", "exact")).toEqual([{ text: "ls", match: true }]);
    expect(highlightSegments("LS", "ls", "exact")).toEqual([{ text: "LS", match: false }]);
  });
});
