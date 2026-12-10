import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { atuinPathPins, atuinSettingOverrides } from "../atuin-cli";
import { envConfig } from "../../env-config";

describe("atuinSettingOverrides", () => {
  // Both variables are saved and restored: a set ATUIN_PROFILE leaking out of
  // a failed assertion would reconfigure every later test in the process.
  const original = {
    ATUIN_SYNC_ADDRESS: Bun.env.ATUIN_SYNC_ADDRESS,
    ATUIN_PROFILE: Bun.env.ATUIN_PROFILE,
  };
  beforeEach(() => {
    delete Bun.env.ATUIN_SYNC_ADDRESS;
  });
  afterEach(() => {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete Bun.env[key];
      else Bun.env[key] = value;
    }
  });

  test("forwards the sync address atuin reads as an override", () => {
    Bun.env.ATUIN_SYNC_ADDRESS = "http://atuin:8888";
    expect(atuinSettingOverrides()).toEqual({ ATUIN_SYNC_ADDRESS: "http://atuin:8888" });
  });

  test("forwards nothing when unset, so config.toml governs", () => {
    expect(atuinSettingOverrides()).toEqual({});
  });

  test("never forwards the dashboard's own ATUIN_* configuration", () => {
    Bun.env.ATUIN_SYNC_ADDRESS = "http://atuin:8888";
    Bun.env.ATUIN_PROFILE = "live";
    const keys = Object.keys(atuinSettingOverrides());
    expect(keys).toEqual(["ATUIN_SYNC_ADDRESS"]);
  });
});

describe("atuinPathPins", () => {
  test("hands the CLI the history.db the dashboard previews against", () => {
    // The preview and the guard read HISTORY_DB_PATH; the CLI must search and
    // delete in that same file, whatever config.toml's db_path says.
    expect(atuinPathPins()).toEqual({ ATUIN_DB_PATH: envConfig.HISTORY_DB_PATH });
  });
});
