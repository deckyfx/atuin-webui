import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { shadowingDataDir } from "../doctor";

/**
 * atuin uses `$HOME/.atuin/data` whenever it exists, ignoring the data
 * folder the dashboard configures; on 2026-12-30 one appeared in the
 * container's home and every sync said "Not logged in" while Doctor said
 * "Logged in". Doctor now names it.
 */
const home = mkdtempSync(join(tmpdir(), "doctor-shadow-"));
afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("shadowingDataDir", () => {
  const configured = join(home, "client", "data", "atuin");

  test("is null while there is no $HOME/.atuin/data", () => {
    expect(shadowingDataDir(home, configured)).toBeNull();
    mkdirSync(join(home, ".atuin", "bin"), { recursive: true }); // an installer's bin folder alone is fine
    expect(shadowingDataDir(home, configured)).toBeNull();
  });

  test("names $HOME/.atuin/data once it exists beside another configured folder", () => {
    mkdirSync(join(home, ".atuin", "data"), { recursive: true });
    expect(shadowingDataDir(home, configured)).toBe(join(home, ".atuin", "data"));
  });

  test("is null when it is a symlink to the configured folder", () => {
    const linked = mkdtempSync(join(tmpdir(), "doctor-shadow-link-"));
    try {
      const real = join(linked, "client", "data", "atuin");
      mkdirSync(real, { recursive: true });
      mkdirSync(join(linked, ".atuin"), { recursive: true });
      symlinkSync(real, join(linked, ".atuin", "data"));
      expect(shadowingDataDir(linked, real)).toBeNull();
    } finally {
      rmSync(linked, { recursive: true, force: true });
    }
  });

  test("is null when that folder is the configured one, or there is no home", () => {
    expect(shadowingDataDir(home, join(home, ".atuin", "data"))).toBeNull();
    expect(shadowingDataDir("", configured)).toBeNull();
  });
});
