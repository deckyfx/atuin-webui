import { afterEach, describe, expect, test } from "bun:test";
import { atuinSettingOverrides } from "../atuin-cli";

describe("atuinSettingOverrides", () => {
  afterEach(() => {
    delete Bun.env.ATUIN_SYNC_ADDRESS;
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
    delete Bun.env.ATUIN_PROFILE;
  });
});
