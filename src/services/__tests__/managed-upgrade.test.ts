import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { binaryVersion, upgradeManagedAtuin } from "../atuin-binary";

const VARS = ["DASHBOARD_CONFIG_DIR", "ATUIN_BIN", "ATUIN_VERSION", "PATH"] as const;
const saved = Object.fromEntries(VARS.map((v) => [v, Bun.env[v]]));
let root: string;

/** A stand-in atuin that reports `version`, at the managed path. */
function fakeManaged(version: string): void {
  const dir = join(root, "bin");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "atuin");
  writeFileSync(path, `#!/bin/sh\necho "atuin ${version} (abc123)"\n`);
  chmodSync(path, 0o755);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "managed-upgrade-"));
  Bun.env.DASHBOARD_CONFIG_DIR = root;
  delete Bun.env.ATUIN_BIN;
  Bun.env.ATUIN_VERSION = "18.25.1";
  // An empty PATH, so a system atuin is not found (the fake runs by its full path).
  const empty = join(root, "empty-path");
  mkdirSync(empty);
  Bun.env.PATH = empty;
});

afterEach(() => {
  for (const v of VARS) {
    if (saved[v] === undefined) delete Bun.env[v];
    else Bun.env[v] = saved[v];
  }
  rmSync(root, { recursive: true, force: true });
});

describe("upgradeManagedAtuin", () => {
  test("replaces a managed atuin that is not the configured version", async () => {
    fakeManaged("18.23.0");
    const installed: string[] = [];
    expect(await upgradeManagedAtuin(async (v) => void installed.push(v))).toBe("upgraded");
    expect(installed).toEqual(["18.25.1"]);
  });

  test("leaves the configured version alone", async () => {
    fakeManaged("18.25.1");
    const installed: string[] = [];
    expect(await upgradeManagedAtuin(async (v) => void installed.push(v))).toBe("current");
    expect(installed).toEqual([]);
  });

  test("a prerelease pin matches only that prerelease", async () => {
    Bun.env.ATUIN_VERSION = "18.25.0-beta.1";
    fakeManaged("18.25.0-beta.1");
    const installed: string[] = [];
    expect(await upgradeManagedAtuin(async (v) => void installed.push(v))).toBe("current");
    fakeManaged("18.25.0");
    expect(await upgradeManagedAtuin(async (v) => void installed.push(v))).toBe("upgraded");
    expect(installed).toEqual(["18.25.0-beta.1"]);
  });

  test("a stable pin is not satisfied by its prerelease", async () => {
    Bun.env.ATUIN_VERSION = "18.25.0";
    fakeManaged("18.25.0-beta.1");
    const installed: string[] = [];
    expect(await upgradeManagedAtuin(async (v) => void installed.push(v))).toBe("upgraded");
    expect(installed).toEqual(["18.25.0"]);
  });

  test("never touches an operator's atuin, nor installs when none is managed", async () => {
    Bun.env.ATUIN_BIN = "/opt/atuin";
    const installed: string[] = [];
    expect(await upgradeManagedAtuin(async (v) => void installed.push(v))).toBe("skipped");
    delete Bun.env.ATUIN_BIN;
    expect(await upgradeManagedAtuin(async (v) => void installed.push(v))).toBe("skipped");
    expect(installed).toEqual([]);
  });

  test("a failed download keeps the old binary and reports it", async () => {
    fakeManaged("18.23.0");
    expect(
      await upgradeManagedAtuin(async () => {
        throw new Error("offline");
      })
    ).toBe("failed");
    expect(await binaryVersion(join(root, "bin", "atuin"))).toBe("18.23.0");
  });
});
