import { describe, expect, test } from "bun:test";
import { isValidTimeZone, ZoneClock } from "../zone-clock";

describe("isValidTimeZone", () => {
  test.each(["UTC", "Asia/Kolkata", "Asia/Kathmandu", "Etc/GMT+5", "Europe/Berlin"])(
    "accepts the named zone %p",
    (tz) => {
      expect(isValidTimeZone(tz)).toBe(true);
    }
  );

  // Intl accepts these, but `+00:01` puts a minute boundary inside a
  // 15-minute slot, and the query contract asks for a zone name anyway.
  test.each(["+00:01", "+0001", "-05", "+05:30", "+00"])("rejects the offset %p", (tz) => {
    expect(isValidTimeZone(tz)).toBe(false);
  });

  test("rejects an unknown name", () => {
    expect(isValidTimeZone("Mars/Olympus_Mons")).toBe(false);
  });
});

describe("offsetRuns", () => {
  test("one run per offset, starting at each transition", () => {
    const runs = new ZoneClock("Europe/Berlin").offsetRuns(Date.parse("2026-01-01T00:00:00Z"), Date.parse("2026-12-31T00:00:00Z"));
    expect(runs).toEqual([
      { fromMs: Date.parse("2026-01-01T00:00:00Z"), offsetMs: 3_600_000 },
      { fromMs: Date.parse("2026-03-29T01:00:00Z"), offsetMs: 7_200_000 },
      { fromMs: Date.parse("2026-10-25T01:00:00Z"), offsetMs: 3_600_000 },
    ]);
    expect(new ZoneClock("Asia/Jakarta").offsetRuns(0, Date.parse("2026-12-31T00:00:00Z"))).toHaveLength(1);
  });
});
