import { describe, expect, test } from "bun:test";
import { parseDays } from "../SyncHealth";

/**
 * The threshold field keeps a free-text draft and commits only what this
 * accepts, so an emptied or half-typed field is allowed to exist without
 * moving the threshold (or snapping back under the cursor).
 */
describe("parseDays", () => {
  test("accepts whole numbers the server accepts", () => {
    expect(parseDays("1")).toBe(1);
    expect(parseDays("30")).toBe(30);
    expect(parseDays("3650")).toBe(3650);
  });

  test("rejects an empty draft instead of reading it as 0", () => {
    expect(parseDays("")).toBeNull();
    expect(parseDays("  ")).toBeNull();
  });

  test("rejects out-of-range, fractional and non-numeric drafts", () => {
    for (const v of ["0", "3651", "1.5", "-3", "1e2", "abc"]) expect(parseDays(v)).toBeNull();
  });
});
