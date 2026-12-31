import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Elysia } from "elysia";
import { apiPlugin } from "../routeApi";
import { appPlugin } from "../routeApp";
import { oidcPlugin } from "../routeOidc";
import { getAppDb } from "../../db/app";
import { apiKeys, dashboardOwner, dashboardSessions, oidcLinks, oidcSettings, pruneAudit } from "../../db/app-schema";
import { Account, LoginThrottle } from "../../services/account";
import { apiToken } from "../../services/auth";
import { oidcClient } from "../../services/oidc";
import { oidcFlows } from "../../services/oidc-flows";
import { OidcLinkStore } from "../../stores/oidc-link-store";
import { OidcConfig } from "../../services/oidc-config";
import { envConfig } from "../../env-config";
import { useAccountFixture, type AccountFixture } from "../../services/__tests__/account-fixture";
import { FakeOidcProvider } from "../../services/__tests__/fake-oidc";

/** Composed as server.ts does, driven through `handle`: no port is bound. */
const app = new Elysia().use(apiPlugin).use(oidcPlugin).use(appPlugin);

const BASE = "http://127.0.0.1:3001";
/** PUBLIC_URL in these tests: the origin the pages are served from. */
const PUBLIC = BASE;
const OIDC_VARS = ["OIDC_ENABLED", "OIDC_ISSUER", "OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET", "OIDC_BUTTON_TEXT", "PUBLIC_URL"];

let fx: AccountFixture;
let idp: FakeOidcProvider;
const savedEnv: Record<string, string | undefined> = {};

beforeAll(async () => {
  fx = useAccountFixture();
  idp = await new FakeOidcProvider().start();
  fx.sync.passthrough.add(new URL(idp.issuer).origin);
  for (const v of OIDC_VARS) savedEnv[v] = Bun.env[v];
});
afterAll(() => {
  idp.stop();
  fx.restore();
  for (const v of OIDC_VARS) {
    if (savedEnv[v] === undefined) delete Bun.env[v];
    else Bun.env[v] = savedEnv[v];
  }
});

beforeEach(() => {
  const db = getAppDb();
  for (const table of [dashboardOwner, dashboardSessions, apiKeys, oidcLinks, oidcSettings, pruneAudit]) db.delete(table).run();
  Account.forget();
  LoginThrottle.reset();
  Account.failureFloorMs = 0;
  fx.sync.users = { alice: "correct horse", bob: "his" };
  fx.sync.sessions = { "tok-alice": "alice", "tok-bob": "bob" };
  fx.sync.down = false;
  fx.setClientSession("tok-alice");
  idp.reset();
  oidcFlows.clear();
  oidcClient.forget();
  Bun.env.OIDC_ENABLED = "1";
  Bun.env.OIDC_ISSUER = idp.issuer;
  Bun.env.OIDC_CLIENT_ID = idp.clientId;
  Bun.env.OIDC_CLIENT_SECRET = idp.clientSecret;
  Bun.env.PUBLIC_URL = PUBLIC;
  delete Bun.env.OIDC_BUTTON_TEXT;
});
afterEach(() => fx.sync.onRequest = undefined);

type Headers = Record<string, string>;

const call = (method: string, path: string, headers: Headers = {}, body?: unknown) =>
  app.handle(
    new Request(`${BASE}${path}`, {
      method,
      headers: { ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  );

/** Every Set-Cookie on a response, as name → value. */
function cookies(res: Response): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of res.headers.getSetCookie()) {
    const [pair] = line.split(";");
    const [name, ...rest] = pair!.split("=");
    out[name!.trim()] = rest.join("=");
  }
  return out;
}

const cookieHeader = (jar: Record<string, string>) =>
  Object.entries(jar)
    .filter(([, v]) => v !== "")
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");

/** A browser signed in with alice's atuin password: its cookie jar. */
async function signedIn(): Promise<Record<string, string>> {
  const res = await call("POST", "/api/session/login", {}, { username: "alice", password: "correct horse" });
  expect(res.status).toBe(200);
  return cookies(res);
}

/**
 * Goes to the provider URL a start route answered, which signs in at once
 * and redirects back: the callback path and query the browser would open.
 */
async function atProvider(url: string): Promise<string> {
  const res = await fetch(url, { redirect: "manual" });
  const location = res.headers.get("location");
  if (!location) throw new Error(`the provider did not redirect (${res.status})`);
  const back = new URL(location);
  expect(back.origin).toBe(PUBLIC);
  return `${back.pathname}${back.search}`;
}

/** Starts a link from a signed-in browser and runs it to the callback's answer. */
async function link(jar: Record<string, string>): Promise<Response> {
  const start = await call("POST", "/auth/oidc/link", { origin: PUBLIC, cookie: cookieHeader(jar) }, {
    password: "correct horse",
  });
  expect(start.status).toBe(200);
  const { url } = (await start.json()) as { url: string };
  const flowJar = { ...jar, ...cookies(start) };
  return call("GET", await atProvider(url), { cookie: cookieHeader(flowJar) });
}

/** Starts an OIDC sign-in from a fresh browser and runs it to the callback's answer. */
async function oidcSignIn(): Promise<Response> {
  const start = await call("POST", "/auth/oidc/login", { origin: PUBLIC }, {});
  expect(start.status).toBe(200);
  // Lax, or the browser would not send it on the provider's cross-site redirect back.
  expect(start.headers.getSetCookie()).toEqual([expect.stringContaining("SameSite=Lax")]);
  const { url } = (await start.json()) as { url: string };
  return call("GET", await atProvider(url), { cookie: cookieHeader(cookies(start)) });
}

describe("linking", () => {
  test("links the identity for the signed-in owner, then offers the button", async () => {
    const jar = await signedIn();
    expect(((await (await call("GET", "/api/session")).json()) as { oidc: unknown }).oidc).toBeNull();

    const res = await link(jar);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("can now sign you in");
    expect(OidcLinkStore.get()).toMatchObject({ owner: "alice", issuer: idp.issuer, subject: "pocket-user-1" });

    const session = (await (await call("GET", "/api/session")).json()) as { oidc: unknown };
    expect(session.oidc).toEqual({ buttonText: "Login with OIDC", only: false });
    const audit = getAppDb().select().from(pruneAudit).all();
    expect(audit).toMatchObject([{ action: "oidc-link", actor: "owner", status: "succeeded" }]);
  });

  test("needs the atuin password", async () => {
    const jar = await signedIn();
    const res = await call("POST", "/auth/oidc/link", { origin: PUBLIC, cookie: cookieHeader(jar) }, {
      password: "wrong",
    });
    expect(res.status).toBe(403);
    expect(oidcFlows.size).toBe(0);
  });

  test("is refused to the setup token and to a signed-out browser", async () => {
    const token = await call("POST", "/auth/oidc/link", { origin: PUBLIC, "x-dashboard-token": apiToken() }, {
      password: "correct horse",
    });
    expect(token.status).toBe(403);
    const anonymous = await call("POST", "/auth/oidc/link", { origin: PUBLIC }, { password: "correct horse" });
    expect(anonymous.status).toBe(401);
    expect(oidcFlows.size).toBe(0);
  });

  test("links nothing when the browser signed out during the sign-in at the provider", async () => {
    const jar = await signedIn();
    const start = await call("POST", "/auth/oidc/link", { origin: PUBLIC, cookie: cookieHeader(jar) }, {
      password: "correct horse",
    });
    const { url } = (await start.json()) as { url: string };
    const flowJar = { ...jar, ...cookies(start) };
    const callback = await atProvider(url);
    await call("POST", "/api/session/logout", { cookie: cookieHeader(jar) });

    const res = await call("GET", callback, { cookie: cookieHeader(flowJar) });
    expect(res.status).toBe(400);
    expect(OidcLinkStore.get()).toBeUndefined();
  });

  test("is deleted when the dashboard changes hands", async () => {
    await link(await signedIn());
    fx.setClientSession("tok-bob");
    Account.forget();
    expect(await Account.owner()).toBe("bob");
    expect(OidcLinkStore.get()).toBeUndefined();
  });
});

describe("signing in", () => {
  test("signs the owner in with the linked identity, the session working on the next load", async () => {
    await link(await signedIn());
    const res = await oidcSignIn();
    expect(res.status).toBe(200);
    const html = await res.text();
    // A page that moves on by itself, not a redirect: see services/oidc-flows.
    expect(html).toContain('http-equiv="refresh"');
    const jar = cookies(res);
    expect(jar.atuin_dashboard_session).toBeString();
    const session = await call("GET", "/api/session", { cookie: cookieHeader(jar) });
    expect(await session.json()).toMatchObject({ authenticated: true, mode: "login" });
    expect(OidcLinkStore.get()?.lastUsedAt).toBeNumber();
  });

  test("is not offered, and refused, before anything is linked", async () => {
    const res = await call("POST", "/auth/oidc/login", { origin: PUBLIC }, {});
    expect(res.status).toBe(409);
  });

  test("refuses an identity other than the linked one, as a failed sign-in", async () => {
    await link(await signedIn());
    // The same email and username: only the subject differs, and it decides.
    idp.user = { ...idp.user, sub: "someone-else" };
    const res = await oidcSignIn();
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("not linked");
    expect(cookies(res).atuin_dashboard_session).toBeUndefined();
  });

  test("refuses a callback in a browser other than the one that started it", async () => {
    await link(await signedIn());
    const start = await call("POST", "/auth/oidc/login", { origin: PUBLIC }, {});
    const { url } = (await start.json()) as { url: string };
    const res = await call("GET", await atProvider(url));
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("started elsewhere");
  });

  test("still finishes in the right browser after the callback was opened in another one", async () => {
    await link(await signedIn());
    const start = await call("POST", "/auth/oidc/login", { origin: PUBLIC }, {});
    const { url } = (await start.json()) as { url: string };
    const callback = await atProvider(url);
    expect((await call("GET", callback)).status).toBe(400);
    const res = await call("GET", callback, { cookie: cookieHeader(cookies(start)) });
    expect(res.status).toBe(200);
    expect(cookies(res).atuin_dashboard_session).toBeString();
  });

  test("finishes a first sign-in after a second one was started in the same browser", async () => {
    await link(await signedIn());
    const first = await call("POST", "/auth/oidc/login", { origin: PUBLIC }, {});
    const second = await call("POST", "/auth/oidc/login", { origin: PUBLIC }, {});
    const jar = cookieHeader({ ...cookies(first), ...cookies(second) });
    const firstUrl = ((await first.json()) as { url: string }).url;
    const res = await call("GET", await atProvider(firstUrl), { cookie: jar });
    expect(res.status).toBe(200);
    const secondUrl = ((await second.json()) as { url: string }).url;
    expect((await call("GET", await atProvider(secondUrl), { cookie: jar })).status).toBe(200);
  });

  test("starts at any PUBLIC_URL origin, with that origin's callback", async () => {
    await link(await signedIn());
    const other = "https://atuin.example.com";
    Bun.env.PUBLIC_URL = `${PUBLIC},${other}`;
    const start = await call("POST", "/auth/oidc/login", { origin: other }, {});
    expect(start.status).toBe(200);
    const { url } = (await start.json()) as { url: string };
    expect(new URL(url).searchParams.get("redirect_uri")).toBe(`${other}/auth/oidc/callback`);
    const status = await call("GET", "/api/oidc", { cookie: cookieHeader(await signedIn()) });
    expect(((await status.json()) as { callbackUrls: string[] }).callbackUrls).toEqual([
      `${PUBLIC}/auth/oidc/callback`,
      `${other}/auth/oidc/callback`,
    ]);
    const refused = await call("POST", "/auth/oidc/login", { origin: "http://evil.test" }, {});
    expect(((await refused.json()) as { message: string }).message).toContain(`${PUBLIC} or ${other}`);
  });

  test("without PUBLIC_URL, starts at the address the browser asked for, with its callback", async () => {
    delete Bun.env.PUBLIC_URL;
    // The full flow at the page's own address, the request's Host.
    const jar = await signedIn();
    expect((await link(jar)).status).toBe(200);
    expect((await oidcSignIn()).status).toBe(200);

    const other = "https://atuin.example.com";
    const start = await call("POST", "/auth/oidc/login", { origin: other, host: "atuin.example.com" }, {});
    expect(start.status).toBe(200);
    const { url } = (await start.json()) as { url: string };
    expect(new URL(url).searchParams.get("redirect_uri")).toBe(`${other}/auth/oidc/callback`);

    const status = await call("GET", "/api/oidc", { cookie: cookieHeader(jar) });
    expect(await status.json()).toMatchObject({ callbackUrls: [], anyAddress: true });
  });

  test("without PUBLIC_URL, refuses an Origin that is not the requested host", async () => {
    delete Bun.env.PUBLIC_URL;
    await link(await signedIn());
    for (const headers of <Headers[]>[
      { origin: "http://evil.test" },
      {},
      { origin: "null" },
      { origin: "ftp://127.0.0.1:3001" },
      { origin: "https://atuin.example.com", host: "atuin.home.lan" },
    ]) {
      const res = await call("POST", "/auth/oidc/login", headers, {});
      expect(res.status).toBe(403);
      expect(((await res.json()) as { message: string }).message).toContain("allowed addresses");
    }
  });

  test("refuses a start from another origin than PUBLIC_URL", async () => {
    await link(await signedIn());
    const res = await call("POST", "/auth/oidc/login", { origin: "http://evil.test" }, {});
    expect(res.status).toBe(403);
    const missing = await call("POST", "/auth/oidc/login", {}, {});
    expect(missing.status).toBe(403);
  });

  test("refuses an ID token the provider did not sign", async () => {
    await link(await signedIn());
    idp.tamper = { foreignKey: true };
    const res = await oidcSignIn();
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("did not verify");
  });

  test("refuses an ID token for another sign-in", async () => {
    await link(await signedIn());
    idp.tamper = { nonce: "not-this-one" };
    const res = await oidcSignIn();
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("nonce");
  });

  test("uses a state only once", async () => {
    await link(await signedIn());
    const start = await call("POST", "/auth/oidc/login", { origin: PUBLIC }, {});
    const { url } = (await start.json()) as { url: string };
    const callback = await atProvider(url);
    const jar = cookieHeader(cookies(start));
    expect((await call("GET", callback, { cookie: jar })).status).toBe(200);
    const again = await call("GET", callback, { cookie: jar });
    expect(again.status).toBe(400);
    expect(await again.text()).toContain("expired");
  });

  test("stops working once unlinked", async () => {
    const jar = await signedIn();
    await link(jar);
    const res = await call("DELETE", "/api/oidc/link", { cookie: cookieHeader(jar) });
    expect(res.status).toBe(200);
    expect((await call("POST", "/auth/oidc/login", { origin: PUBLIC }, {})).status).toBe(409);
  });

  test("is not there at all while OIDC is off", async () => {
    delete Bun.env.OIDC_ENABLED;
    expect((await call("POST", "/auth/oidc/login", { origin: PUBLIC }, {})).status).toBe(404);
  });
});

describe("GET /api/oidc", () => {
  test("reports the callback URL to register and the link, but not to an API key", async () => {
    const jar = await signedIn();
    await link(jar);
    const res = await call("GET", "/api/oidc", { cookie: cookieHeader(jar) });
    expect(await res.json()).toMatchObject({
      enabled: true,
      buttonText: "Login with OIDC",
      callbackUrls: [`${PUBLIC}/auth/oidc/callback`],
      anyAddress: false,
      link: { label: "ana@example.com", issuer: idp.issuer, current: true },
    });

    const key = await call("POST", "/api/keys", { cookie: cookieHeader(jar) }, { name: "agent" });
    const { key: secret } = (await key.json()) as { key: string };
    const withKey = await call("GET", "/api/oidc", { authorization: `Bearer ${secret}` });
    expect(withKey.status).toBe(403);
    expect((await call("DELETE", "/api/oidc/link", { authorization: `Bearer ${secret}` })).status).toBe(403);
    expect(OidcLinkStore.get()).toBeDefined();
  });

  test("uses the configured button text", async () => {
    Bun.env.OIDC_BUTTON_TEXT = "Sign in with Pocket ID";
    await link(await signedIn());
    expect(await (await call("GET", "/api/session")).json()).toMatchObject({
      oidc: { buttonText: "Sign in with Pocket ID" },
    });
  });
});

describe("Sign in only with OIDC", () => {
  const passwordLogin = () =>
    call("POST", "/api/session/login", {}, { username: "alice", password: "correct horse" });
  const setOnly = (jar: Record<string, string>, body: { on: boolean; password?: string }) =>
    call("PUT", "/api/oidc/only", { cookie: cookieHeader(jar) }, body);

  /** Signed in, linked, and signed in once with the identity: ready to turn it on. */
  async function ready(): Promise<Record<string, string>> {
    const jar = await signedIn();
    await link(jar);
    expect((await oidcSignIn()).status).toBe(200);
    return jar;
  }

  test("turns on once an identity is linked, with the atuin password", async () => {
    const jar = await signedIn();
    expect((await setOnly(jar, { on: true, password: "correct horse" })).status).toBe(409);
    await link(jar);
    expect((await setOnly(jar, { on: true })).status).toBe(403);
    expect((await setOnly(jar, { on: true, password: "wrong" })).status).toBe(403);
    expect(OidcLinkStore.get()?.oidcOnly).toBe(false);
    expect((await setOnly(jar, { on: true, password: "correct horse" })).status).toBe(200);
    expect(OidcLinkStore.get()?.oidcOnly).toBe(true);
  });

  test("refuses the password sign-in, keeps OIDC, and says so on the sign-in screen", async () => {
    const jar = await ready();
    await setOnly(jar, { on: true, password: "correct horse" });
    const refused = await passwordLogin();
    expect(refused.status).toBe(403);
    expect(cookies(refused).atuin_dashboard_session).toBeUndefined();
    expect(await (await call("GET", "/api/session")).json()).toMatchObject({ oidc: { only: true } });
    expect((await oidcSignIn()).status).toBe(200);
    // The session already signed in keeps working.
    expect((await call("GET", "/api/oidc", { cookie: cookieHeader(jar) })).status).toBe(200);
  });

  test("turns off without a password, with the setup token too", async () => {
    const jar = await ready();
    await setOnly(jar, { on: true, password: "correct horse" });
    const off = await call("PUT", "/api/oidc/only", { "x-dashboard-token": apiToken() }, { on: false });
    expect(off.status).toBe(200);
    expect((await passwordLogin()).status).toBe(200);
    // Turning it on is for a browser with the password, not the token.
    const on = await call("PUT", "/api/oidc/only", { "x-dashboard-token": apiToken() }, { on: true, password: "correct horse" });
    expect(on.status).toBe(403);
  });

  test("lets the password back in once unlinked, or once OIDC is off", async () => {
    const jar = await ready();
    await setOnly(jar, { on: true, password: "correct horse" });
    delete Bun.env.OIDC_ENABLED;
    expect((await passwordLogin()).status).toBe(200);
    Bun.env.OIDC_ENABLED = "1";
    // Another provider configured: the link signs nobody in, so neither does its switch.
    Bun.env.OIDC_ISSUER = "https://id.other.example";
    expect((await passwordLogin()).status).toBe(200);
    Bun.env.OIDC_ISSUER = idp.issuer;
    expect((await passwordLogin()).status).toBe(403);
    expect((await call("DELETE", "/api/oidc/link", { cookie: cookieHeader(jar) })).status).toBe(200);
    expect((await passwordLogin()).status).toBe(200);
  });

  test("is not for an API key, and reports the switch in the status", async () => {
    const jar = await ready();
    const key = await call("POST", "/api/keys", { cookie: cookieHeader(jar) }, { name: "agent" });
    const { key: secret } = (await key.json()) as { key: string };
    const withKey = await call("PUT", "/api/oidc/only", { authorization: `Bearer ${secret}` }, { on: false });
    expect(withKey.status).toBe(403);
    await setOnly(jar, { on: true, password: "correct horse" });
    expect(await (await call("GET", "/api/oidc", { cookie: cookieHeader(jar) })).json()).toMatchObject({
      link: { oidcOnly: true },
    });
  });
});

describe("PUT /api/oidc/settings", () => {
  const form = {
    enabled: true,
    issuer: "",
    clientId: "",
    buttonText: "Login with Pocket ID",
    publicUrl: "",
  };
  const save = (headers: Headers, body: Record<string, unknown>) => call("PUT", "/api/oidc/settings", headers, body);
  const statusOf = async (jar: Record<string, string>) =>
    (await (await call("GET", "/api/oidc", { cookie: cookieHeader(jar) })).json()) as {
      enabled: boolean;
      buttonText: string | null;
      settings: Record<string, unknown>;
    };

  test("shows the environment's settings until saved, never the secret", async () => {
    const jar = await signedIn();
    const status = await statusOf(jar);
    expect(status.settings).toEqual({
      enabled: true,
      issuer: idp.issuer,
      clientId: idp.clientId,
      hasClientSecret: true,
      buttonText: "",
      publicUrl: PUBLIC,
      source: "env",
      forcedOff: false,
    });
    expect(JSON.stringify(status)).not.toContain(idp.clientSecret);
  });

  test("saves with the atuin password, and the saved settings win over the environment", async () => {
    const jar = await signedIn();
    const body = { ...form, issuer: idp.issuer, clientId: idp.clientId };
    expect((await save({ cookie: cookieHeader(jar) }, body)).status).toBe(403);
    expect((await save({ cookie: cookieHeader(jar) }, { ...body, password: "wrong" })).status).toBe(403);
    const saved = await save({ cookie: cookieHeader(jar) }, { ...body, password: "correct horse" });
    expect(saved.status).toBe(200);
    // Saved blank: any address, and the secret kept from the environment.
    expect(await saved.json()).toMatchObject({
      enabled: true,
      buttonText: "Login with Pocket ID",
      anyAddress: true,
      settings: { source: "saved", hasClientSecret: true, publicUrl: "" },
    });
    // The environment no longer applies.
    delete Bun.env.OIDC_ENABLED;
    expect((await statusOf(jar)).enabled).toBe(true);
    // And the saved provider signs in, its secret kept.
    await link(jar);
    expect((await oidcSignIn()).status).toBe(200);
  });

  test("saved settings apply even when the environment's are malformed", async () => {
    const jar = await signedIn();
    await save({ cookie: cookieHeader(jar) }, { ...form, issuer: idp.issuer, clientId: idp.clientId, password: "correct horse" });
    Bun.env.OIDC_ISSUER = "not a url";
    expect(() => envConfig.OIDC).toThrow(/OIDC_ISSUER/);
    expect(OidcConfig.current()?.issuer).toBe(idp.issuer);
    expect((await statusOf(jar)).enabled).toBe(true);
  });

  test("refuses bad settings before asking for the password, naming the field", async () => {
    const jar = await signedIn();
    const res = await save({ cookie: cookieHeader(jar) }, { ...form, issuer: "http://id.example.com", clientId: "x" });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { message: string }).message).toContain("Invalid Issuer");
    const missing = await save({ cookie: cookieHeader(jar) }, { ...form, password: "correct horse" });
    expect(((await missing.json()) as { message: string }).message).toContain("Issuer, Client ID is not");
  });

  test("turns off without a password, with the setup token too; OIDC_ENABLED=0 overrides a save", async () => {
    const jar = await signedIn();
    await link(jar);
    const off = await save({ "x-dashboard-token": apiToken() }, { ...form, enabled: false });
    expect(off.status).toBe(200);
    expect((await call("POST", "/auth/oidc/login", { origin: PUBLIC }, {})).status).toBe(404);
    // Turning it back on is for a browser with the password, not the token.
    const on = await save(
      { "x-dashboard-token": apiToken() },
      { ...form, issuer: idp.issuer, clientId: idp.clientId, password: "correct horse" }
    );
    expect(on.status).toBe(403);
    await save({ cookie: cookieHeader(jar) }, { ...form, issuer: idp.issuer, clientId: idp.clientId, password: "correct horse" });
    expect((await statusOf(jar)).enabled).toBe(true);
    Bun.env.OIDC_ENABLED = "0";
    const forced = await statusOf(jar);
    expect(forced.enabled).toBe(false);
    expect(forced.settings).toMatchObject({ forcedOff: true });
  });

  test("replaces the secret only when one is typed, and is not for an API key", async () => {
    const jar = await signedIn();
    const body = { ...form, issuer: idp.issuer, clientId: idp.clientId, password: "correct horse" };
    await save({ cookie: cookieHeader(jar) }, { ...body, clientSecret: "not-the-secret" });
    await link(jar).catch(() => undefined);
    // A wrong secret: the token exchange fails, so nothing got linked.
    expect(OidcLinkStore.get()).toBeUndefined();
    await save({ cookie: cookieHeader(jar) }, { ...body, clientSecret: idp.clientSecret });
    await save({ cookie: cookieHeader(jar) }, body);
    expect((await link(jar)).status).toBe(200);

    const key = await call("POST", "/api/keys", { cookie: cookieHeader(jar) }, { name: "agent" });
    const { key: secret } = (await key.json()) as { key: string };
    expect((await save({ authorization: `Bearer ${secret}` }, { ...form, enabled: false })).status).toBe(403);
  });
});

describe("OIDC settings changed during a sign-in", () => {
  const off = { enabled: false, issuer: "", clientId: "", buttonText: "", publicUrl: "" };

  test("a sign-in under way when OIDC is turned off issues no session", async () => {
    await link(await signedIn());
    const start = await call("POST", "/auth/oidc/login", { origin: PUBLIC }, {});
    const { url } = (await start.json()) as { url: string };
    const callback = await atProvider(url);
    idp.tamper.duringToken = async () => {
      await call("PUT", "/api/oidc/settings", { "x-dashboard-token": apiToken() }, off);
    };
    // The flow is held until the callback takes it; the save meanwhile clears
    // flows still waiting, so take it first: the save lands mid-exchange.
    const res = await call("GET", callback, { cookie: cookieHeader(cookies(start)) });
    expect(cookies(res).atuin_dashboard_session).toBeUndefined();
    expect(await res.text()).toContain("changed");
  });

  test("a sign-in under way when only the client ID is saved anew issues no session", async () => {
    const jar = await signedIn();
    const body = { enabled: true, issuer: idp.issuer, clientId: idp.clientId, buttonText: "", publicUrl: "" };
    await call("PUT", "/api/oidc/settings", { cookie: cookieHeader(jar) }, { ...body, password: "correct horse" });
    await link(jar);
    const start = await call("POST", "/auth/oidc/login", { origin: PUBLIC }, {});
    const { url } = (await start.json()) as { url: string };
    const callback = await atProvider(url);
    idp.tamper.duringToken = async () => {
      await call("PUT", "/api/oidc/settings", { cookie: cookieHeader(jar) }, { ...body, clientId: "another-client", password: "correct horse" });
    };
    const res = await call("GET", callback, { cookie: cookieHeader(cookies(start)) });
    expect(cookies(res).atuin_dashboard_session).toBeUndefined();
  });

  test("a link under way when the provider changes links nothing", async () => {
    const jar = await signedIn();
    const start = await call("POST", "/auth/oidc/link", { origin: PUBLIC, cookie: cookieHeader(jar) }, {
      password: "correct horse",
    });
    const { url } = (await start.json()) as { url: string };
    const callback = await atProvider(url);
    idp.tamper.duringToken = async () => {
      Bun.env.OIDC_ISSUER = "https://id.other.example";
    };
    const res = await call("GET", callback, { cookie: cookieHeader({ ...jar, ...cookies(start) }) });
    expect(res.status).not.toBe(200);
    expect(OidcLinkStore.get()).toBeUndefined();
  });
});
