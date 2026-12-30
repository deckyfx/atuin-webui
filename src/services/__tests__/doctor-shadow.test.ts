import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configuredDataDir, shadowingDataDir } from "../doctor";
import { atuinChildEnv } from "../atuin-cli";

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
    expect(shadowingDataDir(home, configured, null)).toBeNull();
    mkdirSync(join(home, ".atuin", "bin"), { recursive: true }); // an installer's bin folder alone is fine
    expect(shadowingDataDir(home, configured, null)).toBeNull();
  });

  test("names $HOME/.atuin/data once it exists beside another configured folder", () => {
    mkdirSync(join(home, ".atuin", "data"), { recursive: true });
    expect(shadowingDataDir(home, configured, null)).toEqual({ path: join(home, ".atuin", "data"), source: "home" });
  });

  test("follows config.toml's data_dir over the home folder: fine when it is the configured one, named when not", () => {
    expect(shadowingDataDir(home, configured, configured)).toBeNull();
    expect(shadowingDataDir(home, configured, join(home, ".atuin", "data"))).toEqual({
      path: join(home, ".atuin", "data"),
      source: "config",
    });
    expect(shadowingDataDir(home, configured, "~/elsewhere")).toEqual({ path: join(home, "elsewhere"), source: "config" });
    // $VAR and ${VAR} expand; an unset one stays as written, as atuin leaves it.
    const env = { HOME: home };
    expect(shadowingDataDir(home, configured, "$HOME/client/data/atuin", home, env)).toBeNull();
    expect(shadowingDataDir(home, configured, "${HOME}/client/data/atuin", home, env)).toBeNull();
    expect(shadowingDataDir(home, configured, "/x/$UNSET_DIR/atuin", home, env)).toEqual({ path: "/x/$UNSET_DIR/atuin", source: "config" });
    // By default against the environment atuin runs with, not the dashboard's:
    // XDG_DATA_HOME is set for atuin even when the dashboard's has none.
    const xdg = Bun.env.XDG_DATA_HOME;
    delete Bun.env.XDG_DATA_HOME;
    try {
      const xdgDir = atuinChildEnv().XDG_DATA_HOME ?? "";
      expect(shadowingDataDir(home, join(xdgDir, "atuin"), "$XDG_DATA_HOME/atuin", home)).toBeNull();
    } finally {
      if (xdg !== undefined) Bun.env.XDG_DATA_HOME = xdg;
    }
    // Relative to the folder holding config.toml, as atuin reads it: the same store.
    expect(shadowingDataDir(home, configured, "../../data/atuin", join(home, "client", "config", "atuin"))).toBeNull();
    expect(shadowingDataDir(home, configured, "data", join(home, "client", "config", "atuin"))).toEqual({
      path: join(home, "client", "config", "atuin", "data"),
      source: "config",
    });
    const configDir = mkdtempSync(join(tmpdir(), "doctor-shadow-config-"));
    try {
      expect(configuredDataDir(configDir)).toBeNull();
      writeFileSync(join(configDir, "config.toml"), `data_dir = "${configured}"\n`);
      expect(configuredDataDir(configDir)).toBe(configured);
    } finally {
      rmSync(configDir, { recursive: true, force: true });
    }
  });

  test("is null when it is a symlink to the configured folder", () => {
    const linked = mkdtempSync(join(tmpdir(), "doctor-shadow-link-"));
    try {
      const real = join(linked, "client", "data", "atuin");
      mkdirSync(real, { recursive: true });
      mkdirSync(join(linked, ".atuin"), { recursive: true });
      symlinkSync(real, join(linked, ".atuin", "data"));
      expect(shadowingDataDir(linked, real, null)).toBeNull();
    } finally {
      rmSync(linked, { recursive: true, force: true });
    }
  });

  test("is null when that folder is the configured one, or there is no home", () => {
    expect(shadowingDataDir(home, join(home, ".atuin", "data"), null)).toBeNull();
    expect(shadowingDataDir("", configured, null)).toBeNull();
  });
});
