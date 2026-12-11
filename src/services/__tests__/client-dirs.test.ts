import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureClientDirs } from "../atuin-cli";

const VARS = ["ATUIN_CLIENT_DATA_DIR", "ATUIN_CLIENT_CONFIG_DIR"] as const;
const saved = Object.fromEntries(VARS.map((v) => [v, Bun.env[v]]));
let root: string | undefined;

afterEach(() => {
  for (const v of VARS) {
    if (saved[v] === undefined) delete Bun.env[v];
    else Bun.env[v] = saved[v];
  }
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

describe("ensureClientDirs", () => {
  test("creates the client's config and data folders in an empty state directory", async () => {
    // A bind-mounted state directory starts empty: atuin creates its data
    // folder but not the one its config.toml goes in, and login failed.
    root = mkdtempSync(join(tmpdir(), "client-dirs-"));
    const config = join(root, "client", "config", "atuin");
    const data = join(root, "client", "data", "atuin");
    Bun.env.ATUIN_CLIENT_CONFIG_DIR = config;
    Bun.env.ATUIN_CLIENT_DATA_DIR = data;
    await ensureClientDirs();
    expect(existsSync(config)).toBe(true);
    expect(existsSync(data)).toBe(true);
  });
});
