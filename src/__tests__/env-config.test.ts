import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { envConfig } from "../env-config";

/**
 * TRUST_PROXY_HOPS indexes X-Forwarded-For from the end. A value that is
 * missing, zero, negative or fractional must never reach that indexing,
 * where it would select a client-written entry.
 */
describe("TRUST_PROXY_HOPS", () => {
  // Saved and restored, so a developer's own TRUST_PROXY_HOPS neither breaks
  // the "default" assertion nor is wiped by the test run.
  const original = Bun.env.TRUST_PROXY_HOPS;
  beforeEach(() => {
    delete Bun.env.TRUST_PROXY_HOPS;
  });
  afterEach(() => {
    if (original === undefined) delete Bun.env.TRUST_PROXY_HOPS;
    else Bun.env.TRUST_PROXY_HOPS = original;
  });

  test("defaults to 1", () => {
    expect(envConfig.TRUST_PROXY_HOPS).toBe(1);
    Bun.env.TRUST_PROXY_HOPS = "";
    expect(envConfig.TRUST_PROXY_HOPS).toBe(1);
  });

  test.each(["0", "-1", "1.5", "abc", "17"])("rejects %s", (raw) => {
    Bun.env.TRUST_PROXY_HOPS = raw;
    expect(() => envConfig.TRUST_PROXY_HOPS).toThrow(/TRUST_PROXY_HOPS/);
  });

  test("accepts a real chain length", () => {
    Bun.env.TRUST_PROXY_HOPS = "2";
    expect(envConfig.TRUST_PROXY_HOPS).toBe(2);
  });
});

describe("OIDC", () => {
  const VARS = ["OIDC_ENABLED", "OIDC_ISSUER", "OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET", "OIDC_BUTTON_TEXT", "PUBLIC_URL"];
  const original = Object.fromEntries(VARS.map((v) => [v, Bun.env[v]]));
  beforeEach(() => {
    for (const v of VARS) delete Bun.env[v];
    Bun.env.OIDC_ENABLED = "1";
    Bun.env.OIDC_ISSUER = "https://id.decky.win";
    Bun.env.OIDC_CLIENT_ID = "client";
    Bun.env.PUBLIC_URL = "http://atuin.home.lan/";
  });
  afterEach(() => {
    for (const v of VARS) {
      if (original[v] === undefined) delete Bun.env[v];
      else Bun.env[v] = original[v];
    }
  });

  test("is off unless OIDC_ENABLED is set", () => {
    delete Bun.env.OIDC_ENABLED;
    expect(envConfig.OIDC).toBeNull();
    Bun.env.OIDC_ENABLED = "0";
    expect(envConfig.OIDC).toBeNull();
  });

  test("reads the settings, with the default button text and no trailing slash", () => {
    expect(envConfig.OIDC).toEqual({
      issuer: "https://id.decky.win",
      clientId: "client",
      clientSecret: "",
      buttonText: "Login with OIDC",
      publicUrls: ["http://atuin.home.lan"],
    });
    Bun.env.OIDC_BUTTON_TEXT = "  Sign in with Pocket ID ";
    expect(envConfig.OIDC?.buttonText).toBe("Sign in with Pocket ID");
  });

  test.each(["OIDC_ISSUER", "OIDC_CLIENT_ID"])("requires %s once turned on", (name) => {
    delete Bun.env[name];
    expect(() => envConfig.OIDC).toThrow(name);
  });

  test("takes no PUBLIC_URL as any address, a blank one too", () => {
    delete Bun.env.PUBLIC_URL;
    expect(envConfig.OIDC?.publicUrls).toEqual([]);
    Bun.env.PUBLIC_URL = " , ";
    expect(envConfig.OIDC?.publicUrls).toEqual([]);
  });

  test.each(["/", "///", "http://atuin.home.lan, /"])("refuses PUBLIC_URL %p rather than allow any address", (url) => {
    Bun.env.PUBLIC_URL = url;
    expect(() => envConfig.OIDC).toThrow(/Invalid PUBLIC_URL/);
  });

  test.each(["http://id.decky.win", "https://id.decky.win?x=1", "https://id.decky.win?", "https://id.decky.win#", "not a url"])(
    "refuses the issuer %s",
    (issuer) => {
      Bun.env.OIDC_ISSUER = issuer;
      expect(() => envConfig.OIDC).toThrow(/OIDC_ISSUER/);
    }
  );

  test("never echoes a URL, which may carry a password, in its errors", () => {
    Bun.env.OIDC_ISSUER = "https://user:hunter2@id.decky.win";
    expect(() => envConfig.OIDC).toThrow(/^((?!hunter2).)*$/);
    Bun.env.OIDC_ISSUER = "https://id.decky.win";
    Bun.env.PUBLIC_URL = "http://user:hunter2@atuin.home.lan";
    expect(() => envConfig.OIDC).toThrow(/^((?!hunter2).)*$/);
  });

  test("takes PUBLIC_URL as its origin, a default port or trailing slash included", () => {
    Bun.env.PUBLIC_URL = "https://atuin.example.com:443/";
    expect(envConfig.OIDC?.publicUrls).toEqual(["https://atuin.example.com"]);
  });

  test("takes several origins separated by commas, each checked, repeats once", () => {
    Bun.env.PUBLIC_URL = "http://atuin.home.lan, https://atuin.example.com/ ,http://atuin.home.lan";
    expect(envConfig.OIDC?.publicUrls).toEqual(["http://atuin.home.lan", "https://atuin.example.com"]);
    Bun.env.PUBLIC_URL = "http://atuin.home.lan,https://atuin.example.com/dashboard";
    expect(() => envConfig.OIDC).toThrow(/PUBLIC_URL/);
  });

  test("allows a plain-http issuer on this machine", () => {
    Bun.env.OIDC_ISSUER = "http://127.0.0.1:1411";
    expect(envConfig.OIDC?.issuer).toBe("http://127.0.0.1:1411");
  });

  test.each(["http://atuin.home.lan/dashboard", "ftp://atuin.home.lan", "atuin.home.lan", "http://atuin.home.lan/?x"])(
    "refuses PUBLIC_URL %s",
    (url) => {
      Bun.env.PUBLIC_URL = url;
      expect(() => envConfig.OIDC).toThrow(/PUBLIC_URL/);
    }
  );
});
