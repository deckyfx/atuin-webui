import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { binaryVersion, installAtuin, upgradeManagedAtuin } from "../atuin-binary";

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
  test("raises a managed atuin below ATUIN_VERSION to it", async () => {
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

  test("never downgrades: a newer release installed from Doctor survives a restart", async () => {
    fakeManaged("18.27.0");
    const installed: string[] = [];
    expect(await upgradeManagedAtuin(async (v) => void installed.push(v))).toBe("current");
    // Compared numerically, not as text: "18.100.0" sorts before "18.25.1".
    fakeManaged("18.100.0");
    expect(await upgradeManagedAtuin(async (v) => void installed.push(v))).toBe("current");
    expect(installed).toEqual([]);
  });

  test("a prerelease floor is met by that prerelease and by its release", async () => {
    Bun.env.ATUIN_VERSION = "18.25.0-beta.1";
    fakeManaged("18.25.0-beta.1");
    const installed: string[] = [];
    expect(await upgradeManagedAtuin(async (v) => void installed.push(v))).toBe("current");
    fakeManaged("18.25.0");
    expect(await upgradeManagedAtuin(async (v) => void installed.push(v))).toBe("current");
    fakeManaged("18.25.0-alpha.3");
    expect(await upgradeManagedAtuin(async (v) => void installed.push(v))).toBe("upgraded");
    expect(installed).toEqual(["18.25.0-beta.1"]);
  });

  test("a stable floor is not met by its prerelease", async () => {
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

describe("review fixes", () => {
  test("a version probe that never exits gives up instead of hanging Doctor", async () => {
    const dir = join(root, "bin");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "atuin");
    writeFileSync(path, "#!/bin/sh\nexec /bin/sleep 30\n");
    chmodSync(path, 0o755);
    const started = performance.now();
    expect(await binaryVersion(path, 200)).toBeNull();
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  test("a version probe gives up even when a wrapper's child keeps stdout open", async () => {
    const dir = join(root, "bin");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "atuin");
    // No `exec`: killing the shell leaves `sleep` holding stdout open.
    writeFileSync(path, "#!/bin/sh\n/bin/sleep 3\n");
    chmodSync(path, 0o755);
    const started = performance.now();
    expect(await binaryVersion(path, 200)).toBeNull();
    expect(performance.now() - started).toBeLessThan(1_500);
  });

  test("a floor install skipped in the queue is reported as current, not upgraded", async () => {
    fakeManaged("18.23.0");
    expect(await upgradeManagedAtuin(async () => ({ installed: false }))).toBe("current");
  });

  test("a queued floor install does not downgrade a newer binary installed meanwhile", async () => {
    // Doctor installed 18.26.0 while the startup floor (18.25.1) waited in the
    // queue: compared inside the queue, the floor install does nothing.
    fakeManaged("18.26.0");
    const result = await installAtuin("18.25.1", () => {}, { onlyIfOlder: true });
    expect(result).toMatchObject({ version: "18.26.0", installed: false });
    expect(await binaryVersion(join(root, "bin", "atuin"))).toBe("18.26.0");
  });
});
