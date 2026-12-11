import { describe, expect, test } from "bun:test";
import { compareVersions, isVersion, versionIn } from "../semver";

describe("compareVersions", () => {
  test("orders by major, minor, then patch, numerically", () => {
    expect(compareVersions("18.25.1", "18.25.1")).toBe(0);
    expect(compareVersions("18.25.1", "18.27.0")).toBeLessThan(0);
    expect(compareVersions("18.27.0", "18.25.1")).toBeGreaterThan(0);
    // Not a string compare: 9 < 10.
    expect(compareVersions("18.9.0", "18.10.0")).toBeLessThan(0);
    expect(compareVersions("19.0.0", "18.99.99")).toBeGreaterThan(0);
  });

  test("a prerelease ranks below its release, and above the release before", () => {
    expect(compareVersions("18.25.0-beta.1", "18.25.0")).toBeLessThan(0);
    expect(compareVersions("18.25.0", "18.25.0-beta.1")).toBeGreaterThan(0);
    expect(compareVersions("18.25.0-beta.1", "18.24.9")).toBeGreaterThan(0);
  });

  test("prerelease identifiers follow SemVer precedence", () => {
    // The SemVer 2.0.0 §11 example chain, each lower than the next.
    const chain = [
      "1.0.0-alpha",
      "1.0.0-alpha.1",
      "1.0.0-alpha.beta",
      "1.0.0-beta",
      "1.0.0-beta.2",
      "1.0.0-beta.11",
      "1.0.0-rc.1",
      "1.0.0",
    ];
    for (let i = 0; i < chain.length - 1; i++) {
      expect(compareVersions(chain[i]!, chain[i + 1]!)).toBeLessThan(0);
      expect(compareVersions(chain[i + 1]!, chain[i]!)).toBeGreaterThan(0);
    }
  });

  test("refuses what is not a version", () => {
    expect(() => compareVersions("latest", "18.25.1")).toThrow();
    expect(() => compareVersions("18.25.1", "v18.25.1")).toThrow();
    expect(isVersion("18.25.1")).toBe(true);
    expect(isVersion("18.25")).toBe(false);
    expect(isVersion(18)).toBe(false);
  });
});

describe("versionIn", () => {
  test("reads the release from an atuin --version line", () => {
    expect(versionIn("atuin 18.25.1")).toBe("18.25.1");
    expect(versionIn("atuin 18.25.0-beta.1 (abc123)\n")).toBe("18.25.0-beta.1");
    expect(versionIn("atuin v18.27.0")).toBe("18.27.0");
  });

  test("is null without a whole release", () => {
    expect(versionIn("atuin")).toBeNull();
    expect(versionIn("atuin 18.25")).toBeNull();
    expect(versionIn("atuin18.25.1")).toBeNull();
    expect(versionIn("")).toBeNull();
  });
});
