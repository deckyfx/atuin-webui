import { describe, expect, test } from "bun:test";
import { isValidTimeZone } from "../zone-clock";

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
