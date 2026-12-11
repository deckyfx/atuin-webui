import { test, expect, describe, beforeAll, beforeEach, afterEach } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// File-wide, not inside the first describe: a run filtered with -t skips
// that describe's hooks, and apiToken() would then read or create the
// developer's real token file.
beforeAll(() => {
  Bun.env.DASHBOARD_CONFIG_DIR = mkdtempSync(join(tmpdir(), "auth-test-"));
});

/** The settings these tests flip. */
const AUTH_ENV = ["HOST", "ALLOW_LOCAL_HTTP", "TRUST_PROXY_HEADERS", "TRUST_PROXY_HOPS"] as const;
let savedEnv: Partial<Record<(typeof AUTH_ENV)[number], string>> = {};

// Every test starts from a loopback bind with each opt-in off, and whatever it
// sets is undone even when an assertion fails, so no test leans on the one
// before it.
beforeEach(() => {
  savedEnv = Object.fromEntries(AUTH_ENV.map((k) => [k, Bun.env[k]]));
  for (const k of AUTH_ENV) delete Bun.env[k];
  Bun.env.HOST = "127.0.0.1";
});

afterEach(() => {
  for (const k of AUTH_ENV) {
    const value = savedEnv[k];
    if (value === undefined) delete Bun.env[k];
    else Bun.env[k] = value;
  }
});

/**
 * Loopback is not an authorisation boundary, so these assertions are the thing
 * standing between another local account and the history-deletion endpoints.
 */
describe("api token", () => {
  let auth: typeof import("../auth");

  beforeAll(async () => {
    auth = await import("../auth");
  });

  const req = (headers: Record<string, string>, url = "http://127.0.0.1:3001/api/x") =>
    new Request(url, { headers });

  test("a request with no credential is rejected", () => {
    expect(auth.isAuthorised(req({}))).toBe(false);
  });

  test("a wrong token is rejected", () => {
    expect(auth.isAuthorised(req({ "x-dashboard-token": "wrong" }))).toBe(false);
  });

  test("a token of the right length but wrong content is rejected", () => {
    // Guards the constant-time comparison: equal lengths must still fail.
    const wrong = "0".repeat(auth.apiToken().length);
    expect(auth.isAuthorised(req({ "x-dashboard-token": wrong }))).toBe(false);
  });

  test("the header and the query work", () => {
    const token = auth.apiToken();
    expect(auth.isAuthorised(req({ "x-dashboard-token": token }))).toBe(true);
    expect(auth.isAuthorised(req({}, `http://127.0.0.1:3001/auth?token=${token}`))).toBe(true);
  });

  test("the token in a cookie is not a credential", () => {
    // The cookie carries a random session id (services/account). A cookie
    // holding the token, as browsers kept before, no longer gets in.
    expect(auth.isAuthorised(req({ cookie: `atuin_dashboard_session=${auth.apiToken()}` }))).toBe(false);
  });

  test("the session cookie is HttpOnly, SameSite=Strict and lasts 400 days", () => {
    const c = auth.sessionCookie(req({}), auth.newSessionId());
    expect(c).toContain("HttpOnly");
    expect(c).toContain("SameSite=Strict");
    expect(c).toContain("Path=/");
    expect(c).toContain(`Max-Age=${400 * 86_400}`);
  });

  test("the cookie is Secure exactly when the visit arrived over TLS", () => {
    // Secure on a plain-HTTP visit would make the browser drop the cookie, and
    // the sign-in would loop; missing on a TLS visit would let a downgrade
    // replay it in the clear.
    const id = auth.newSessionId();
    expect(auth.sessionCookie(req({}, "http://127.0.0.1:3001/auth"), id)).not.toContain("Secure");
    expect(auth.sessionCookie(req({}, "https://dash.example/auth"), id)).toContain("Secure");
    expect(auth.clearedSessionCookie(req({}, "https://dash.example/x"))).toContain("Secure");
    expect(auth.clearedSessionCookie(req({}))).toContain("Max-Age=0");
  });

  test("a session id is 32 random bytes, and only that shape is read back", () => {
    const id = auth.newSessionId();
    expect(Buffer.from(id, "base64url").length).toBe(32);
    expect(auth.newSessionId()).not.toBe(id);
    expect(auth.readSessionCookie(req({ cookie: `a=1; atuin_dashboard_session=${id}` }))).toBe(id);
    expect(auth.readSessionCookie(req({ cookie: `atuin_dashboard_session_x=${id}` }))).toBeNull();
    expect(auth.readSessionCookie(req({ cookie: "atuin_dashboard_session=short" }))).toBeNull();
    expect(auth.readSessionCookie(req({}))).toBeNull();
  });

  test("only a keyed hash of the id is stored, never the id", () => {
    const id = auth.newSessionId();
    const hash = auth.sessionIdHash(id);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toContain(id);
    expect(auth.sessionIdHash(id)).toBe(hash);
  });
});

describe("off-host requires TLS", () => {
  test("a public bind rejects a token sent over plain http", async () => {
    Bun.env.HOST = "0.0.0.0";
    const { isAuthorised, apiToken } = await import("../auth");
    const token = apiToken();
    // The credential is correct; the transport is not. Capturing it off a
    // cleartext hop is as good as reading the file.
    expect(
      isAuthorised(new Request("http://example.test/api/x", {
        headers: { "x-dashboard-token": token },
      }))
    ).toBe(false);
  });

  test("the forwarding header alone does not prove TLS", async () => {
    Bun.env.HOST = "0.0.0.0";
    delete Bun.env.TRUST_PROXY_HEADERS;
    const { isAuthorised, apiToken } = await import("../auth");
    // Any client can send this header, so on its own it is a claim, not
    // evidence. Accepting it made the TLS requirement satisfiable by typing
    // one line — confirmed against a real public bind before this changed.
    expect(
      isAuthorised(new Request("http://example.test/api/x", {
        headers: { "x-dashboard-token": apiToken(), "x-forwarded-proto": "https" },
      }))
    ).toBe(false);
  });

  test("a declared proxy makes the header meaningful", async () => {
    Bun.env.HOST = "0.0.0.0";
    Bun.env.TRUST_PROXY_HEADERS = "1";
    const { isAuthorised, apiToken } = await import("../auth");
    expect(
      isAuthorised(new Request("http://example.test/api/x", {
        headers: { "x-dashboard-token": apiToken(), "x-forwarded-proto": "https" },
      }))
    ).toBe(true);
    delete Bun.env.TRUST_PROXY_HEADERS;
  });

  test("loopback still works over plain http", async () => {
    Bun.env.HOST = "127.0.0.1";
    const { isAuthorised, apiToken } = await import("../auth");
    expect(
      isAuthorised(new Request("http://127.0.0.1:3001/api/x", {
        headers: { "x-dashboard-token": apiToken() },
      }))
    ).toBe(true);
  });
});

/**
 * The containerised local deployment: bound to 0.0.0.0, reached over plain
 * HTTP from the host (via the Docker bridge) or the LAN. Opt-in, and gated on
 * the client's address rather than on the bind.
 */
describe("ALLOW_LOCAL_HTTP", () => {
  const plain = (token: string) =>
    new Request("http://192.168.1.10:3001/api/x", { headers: { "x-dashboard-token": token } });

  test("off by default: a private client over plain http is still refused", async () => {
    Bun.env.HOST = "0.0.0.0";
    delete Bun.env.ALLOW_LOCAL_HTTP;
    const { isAuthorised, apiToken } = await import("../auth");
    expect(isAuthorised(plain(apiToken()), "172.17.0.1")).toBe(false);
  });

  test("on: the Docker bridge, LAN and Tailscale clients are accepted", async () => {
    Bun.env.HOST = "0.0.0.0";
    Bun.env.ALLOW_LOCAL_HTTP = "1";
    const { isAuthorised, apiToken } = await import("../auth");
    for (const ip of ["172.17.0.1", "192.168.1.20", "100.100.1.2", "::1"]) {
      expect(isAuthorised(plain(apiToken()), ip)).toBe(true);
    }
    delete Bun.env.ALLOW_LOCAL_HTTP;
  });

  test("on: a public client over plain http is still refused", async () => {
    Bun.env.HOST = "0.0.0.0";
    Bun.env.ALLOW_LOCAL_HTTP = "1";
    const { isAuthorised, apiToken } = await import("../auth");
    expect(isAuthorised(plain(apiToken()), "203.0.113.7")).toBe(false);
    delete Bun.env.ALLOW_LOCAL_HTTP;
  });

  test("on: an unknown client address fails closed", async () => {
    Bun.env.HOST = "0.0.0.0";
    Bun.env.ALLOW_LOCAL_HTTP = "1";
    const { isAuthorised, apiToken } = await import("../auth");
    expect(isAuthorised(plain(apiToken()))).toBe(false);
    expect(isAuthorised(plain(apiToken()), null)).toBe(false);
    delete Bun.env.ALLOW_LOCAL_HTTP;
  });

  test("on: the token itself is still required", async () => {
    Bun.env.HOST = "0.0.0.0";
    Bun.env.ALLOW_LOCAL_HTTP = "1";
    const { isAuthorised } = await import("../auth");
    expect(isAuthorised(plain("wrong"), "192.168.1.20")).toBe(false);
    delete Bun.env.ALLOW_LOCAL_HTTP;
  });

  test("the startup URL carries the token only in this mode", async () => {
    Bun.env.HOST = "0.0.0.0";
    const { startupUrl, apiToken } = await import("../auth");
    delete Bun.env.ALLOW_LOCAL_HTTP;
    expect(startupUrl()).not.toContain(apiToken());
    Bun.env.ALLOW_LOCAL_HTTP = "1";
    expect(startupUrl()).toContain(`/auth?token=${apiToken()}`);
    delete Bun.env.ALLOW_LOCAL_HTTP;
    Bun.env.HOST = "127.0.0.1";
  });
});

/**
 * A plain-HTTP reverse proxy in front (e.g. an http://atuin.home.lan alias).
 * The socket peer is then the proxy -- always private -- so the real client
 * must come from the proxy's own X-Forwarded-For entry.
 */
describe("ALLOW_LOCAL_HTTP behind a plain-HTTP proxy", () => {
  const viaProxy = (token: string, xff: string) =>
    new Request("http://atuin.home.lan/api/x", {
      headers: { "x-dashboard-token": token, "x-forwarded-for": xff },
    });
  const PROXY = "172.18.0.5";

  beforeEach(() => {
    Bun.env.HOST = "0.0.0.0";
    Bun.env.ALLOW_LOCAL_HTTP = "1";
    Bun.env.TRUST_PROXY_HEADERS = "1";
  });

  test("a LAN browser through a trusted proxy is accepted", async () => {
    const { isAuthorised, apiToken } = await import("../auth");
    expect(isAuthorised(viaProxy(apiToken(), "192.168.1.20"), PROXY)).toBe(true);
  });

  test("a public browser through the same proxy is refused", async () => {
    // The hole this closes: judging the peer would have admitted it, because
    // the peer is the proxy and the proxy is private.
    const { isAuthorised, apiToken } = await import("../auth");
    expect(isAuthorised(viaProxy(apiToken(), "203.0.113.7"), PROXY)).toBe(false);
  });

  test("a spoofed leading entry does not help: only the proxy's own entry counts", async () => {
    const { isAuthorised, apiToken } = await import("../auth");
    expect(isAuthorised(viaProxy(apiToken(), "192.168.1.20, 203.0.113.7"), PROXY)).toBe(false);
  });

  test("without TRUST_PROXY_HEADERS the header is ignored", async () => {
    delete Bun.env.TRUST_PROXY_HEADERS;
    const { isAuthorised, apiToken } = await import("../auth");
    // Judged by the public peer, so a forged private XFF cannot get it in.
    expect(isAuthorised(viaProxy(apiToken(), "192.168.1.20"), "203.0.113.7")).toBe(false);
  });
});

/** The fail-closed edges of client-address resolution. */
describe("proxy edge cases", () => {
  const plain = (token: string, headers: Record<string, string> = {}) =>
    new Request("http://atuin.home.lan/api/x", { headers: { "x-dashboard-token": token, ...headers } });

  beforeEach(() => {
    Bun.env.HOST = "0.0.0.0";
    Bun.env.ALLOW_LOCAL_HTTP = "1";
    Bun.env.TRUST_PROXY_HEADERS = "1";
  });

  test("a declared proxy that sends no X-Forwarded-For is not judged by its own address", async () => {
    const { isAuthorised, apiToken } = await import("../auth");
    expect(isAuthorised(plain(apiToken()), "172.18.0.5")).toBe(false);
  });

  test("TRUST_PROXY_HOPS=2 skips the inner proxy's private entry", async () => {
    const { isAuthorised, apiToken } = await import("../auth");
    const chain = { "x-forwarded-for": "198.51.100.10, 10.0.0.5" };
    // One hop would judge 10.0.0.5 (the inner proxy) and wrongly admit.
    Bun.env.TRUST_PROXY_HOPS = "2";
    expect(isAuthorised(plain(apiToken(), chain), "172.18.0.5")).toBe(false);
    expect(
      isAuthorised(plain(apiToken(), { "x-forwarded-for": "192.168.1.20, 10.0.0.5" }), "172.18.0.5")
    ).toBe(true);
    // A header shorter than the declared chain trusts nothing.
    expect(isAuthorised(plain(apiToken(), { "x-forwarded-for": "10.0.0.5" }), "172.18.0.5")).toBe(false);
  });

  test("an undeclared proxy is refused plain HTTP, whatever it forwards", async () => {
    // Forwarding headers without TRUST_PROXY_HEADERS mean the private peer is
    // a proxy, not the browser, so the peer proves nothing.
    delete Bun.env.TRUST_PROXY_HEADERS;
    const { isAuthorised, apiToken } = await import("../auth");
    const headerSets: Record<string, string>[] = [
      { "x-forwarded-for": "192.168.1.20" },
      { forwarded: "for=192.168.1.20" },
      { "x-real-ip": "192.168.1.20" },
    ];
    for (const h of headerSets) {
      expect(isAuthorised(plain(apiToken(), h), "172.18.0.5")).toBe(false);
    }
    // The same peer with no proxy headers is a direct local client.
    expect(isAuthorised(plain(apiToken()), "172.18.0.5")).toBe(true);
  });
});
