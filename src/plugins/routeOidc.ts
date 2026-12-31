import { Elysia, t } from "elysia";
import { envConfig, type OidcSettings } from "../env-config";
import { OidcConfig } from "../services/oidc-config";
import { Account, LoginThrottle, actorOf, sameAccount, type Authentication } from "../services/account";
import { clientAddressOf, overTls, transportAllowed } from "../services/auth";
import { OidcError, oidcClient, randomToken } from "../services/oidc";
import {
  FLOW_COOKIE_PATH,
  flowCookieName,
  callbackPage,
  hashBinding,
  oidcFlows,
  readFlowCookie,
  type OidcFlow,
  type OidcIntent,
} from "../services/oidc-flows";
import { AuditStore } from "../stores/audit-store";
import { OidcLinkStore } from "../stores/oidc-link-store";
import type { OidcLinkRow } from "../db/app-schema";

/** Where the provider sends the browser back: the origin the sign-in started at plus this. */
export const CALLBACK_PATH = "/auth/oidc/callback";

/**
 * The callback URLs PUBLIC_URL fixes, one per origin. None while OIDC is off,
 * or without PUBLIC_URL, when each address the dashboard is opened at has its
 * own and registering it at the provider is what lets it sign in.
 */
export function callbackUrls(settings: OidcSettings | null = OidcConfig.current()): string[] {
  return settings ? settings.publicUrls.map((origin) => `${origin}${CALLBACK_PATH}`) : [];
}

/**
 * The page's origin, when it is the address the browser asked this server
 * for: an http(s) Origin whose host is the request's Host. Null otherwise.
 *
 * Only a client other than a browser can send a pair that disagrees with the
 * address bar, and the flow it starts is bound by cookie to that client
 * alone; the provider redirects only to callbacks registered there.
 */
function pageOrigin(request: Request, origin: string | null): string | null {
  if (origin === null) return null;
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  const host = request.headers.get("host") ?? new URL(request.url).host;
  return url.host === host.toLowerCase() ? url.origin : null;
}

/** Where each kind of flow goes in the app when it worked, and back to when it did not. */
const DONE: Record<OidcIntent, string> = { login: "/", link: "/#/profile" };
const BACK: Record<OidcIntent, { linkTo: string; linkLabel: string }> = {
  login: { linkTo: "/", linkLabel: "Back to sign in" },
  link: { linkTo: "/#/profile", linkLabel: "Back to Profile" },
};

/**
 * Provider sign-ins whose token exchange is under way, and the most there may
 * be at once: each holds a round trip of up to the client's timeout, and the
 * callback needs no session, so this bounds what anyone can keep open.
 */
const MAX_EXCHANGES = 16;
let exchanges = 0;

/**
 * The link that signs the owner in now, or null: OIDC is on, and the current
 * owner linked an identity at the configured issuer.
 */
export function liveOidcLink(owner: string | null, settings = OidcConfig.current()): OidcLinkRow | null {
  if (!settings || !owner) return null;
  const link = OidcLinkStore.get();
  return link && link.issuer === settings.issuer && sameAccount(link.owner, owner) ? link : null;
}

/**
 * The button the sign-in screen offers, or null: only while OIDC is on and
 * the owner has linked an identity, so there is never a button that can only
 * fail. `only` when the owner turned password sign-in off.
 */
export function oidcSignInOffer(owner: string | null): { buttonText: string; only: boolean } | null {
  const settings = OidcConfig.current();
  const link = liveOidcLink(owner, settings);
  return link && settings ? { buttonText: settings.buttonText, only: link.oidcOnly } : null;
}

/**
 * Whether the atuin password signs in no more: the owner turned it off, and
 * the identity that replaces it still signs in. Turning OIDC off, a change of
 * issuer, or unlinking brings the password back, so the switch never outlives
 * the way in it relies on.
 */
export function passwordSignInOff(owner: string | null): boolean {
  return liveOidcLink(owner)?.oidcOnly === true;
}

/**
 * Why a flow may not start from this request, or null when it may.
 *
 * The callback comes back to the page's Origin, and the browser-binding
 * cookie set now is only sent back to the host it was set on. With PUBLIC_URL
 * the Origin must be one of its origins; without it, the address the browser
 * asked for (see {@link pageOrigin}). Either way it keeps another site from
 * starting a flow in someone's browser.
 */
function startProblem(
  request: Request,
  peer: string | null | undefined,
  settings: OidcSettings
): { ok: false; message: string } | { ok: true; origin: string } {
  if (!transportAllowed(request, peer)) {
    return { ok: false, message: "Signing in needs TLS here. Use https, or set ALLOW_LOCAL_HTTP for a private network." };
  }
  const origin = request.headers.get("origin");
  if (settings.publicUrls.length === 0) {
    const page = pageOrigin(request, origin);
    if (page === null) {
      return {
        ok: false,
        message: "Start the sign-in from the dashboard page. Behind a proxy that changes the Host header, set the allowed addresses on Settings › Authentication.",
      };
    }
    return { ok: true, origin: page };
  }
  if (origin === null || !settings.publicUrls.includes(origin)) {
    const provider = settings.buttonText.replace(/^Login with /i, "");
    return { ok: false, message: `Open the dashboard at ${settings.publicUrls.join(" or ")} to sign in with ${provider}.` };
  }
  return { ok: true, origin };
}

/** The Set-Cookie binding the flow under `state` to this browser, living as long as the flow. */
function flowCookie(request: Request, state: string, value: string): string {
  // Lax, not Strict: it has to come back on the provider's cross-site
  // redirect to the callback. Secure only over TLS, as the session cookie.
  const secure = overTls(request) ? " Secure;" : "";
  const maxAge = Math.ceil(oidcFlows.ttlMs / 1000);
  return `${flowCookieName(state)}=${value}; HttpOnly;${secure} SameSite=Lax; Path=${FLOW_COOKIE_PATH}; Max-Age=${maxAge}`;
}

/**
 * Starts a flow: holds it, binds it to this browser with a cookie, and
 * returns the provider URL for the page to navigate to, or the reason it
 * cannot. Answered rather than redirected so it starts from a POST that
 * carries an Origin (see {@link startProblem}), whose callback it uses.
 */
async function startFlow(
  intent: OidcIntent,
  request: Request,
  settings: OidcSettings,
  origin: string,
  who?: { owner: string; sessionIdHash: string }
): Promise<{ ok: true; url: string; cookie: string } | { ok: false; status: number; message: string }> {
  const redirectUri = `${origin}${CALLBACK_PATH}`;
  const state = randomToken();
  const nonce = randomToken();
  const codeVerifier = randomToken();
  const binding = randomToken();

  let url: string;
  try {
    url = await oidcClient.authorizationUrl(settings, { redirectUri, state, nonce, codeVerifier });
  } catch (err) {
    if (err instanceof OidcError) return { ok: false, status: 502, message: err.message };
    throw err;
  }
  oidcFlows.hold(state, {
    intent,
    redirectUri,
    codeVerifier,
    nonce,
    browserHash: hashBinding(binding),
    owner: who?.owner,
    sessionIdHash: who?.sessionIdHash,
  });
  return { ok: true, url, cookie: flowCookie(request, state, binding) };
}

/** The session a link flow started from, as {@link Account.stillAuthorised} takes it. */
function linkAuth(flow: OidcFlow): Authentication | null {
  return flow.sessionIdHash ? { ok: true, via: "session", renewal: null, idHash: flow.sessionIdHash } : null;
}

/**
 * Sign-in with an OpenID Connect provider such as Pocket ID, on the
 * link-once model: an identity signs in only once the owner, signed in with
 * their atuin password, linked it from the Profile page. No email or username
 * claim is ever matched to the owner.
 *
 * Routes, outside /api because the callback is a browser navigation:
 *   POST /auth/oidc/login     → { url }  public; only while a link exists
 *   POST /auth/oidc/link      → { url }  signed-in browser and the atuin password
 *   GET  /auth/oidc/callback  → where the provider sends the browser back: an HTML page
 *
 * Settings come from the environment (EnvConfig.OIDC). The link's status and
 * unlinking are /api routes (routeApi, using {@link oidcStatus}).
 */
export const oidcPlugin = new Elysia({ prefix: "/auth/oidc" })
  .post("/login", async ({ request, server, set }) => {
    const settings = OidcConfig.current();
    if (!settings) {
      set.status = 404;
      return { message: "Sign-in with OIDC is not turned on." };
    }
    const start = startProblem(request, server?.requestIP(request)?.address, settings);
    if (!start.ok) {
      set.status = 403;
      return { message: start.message };
    }
    if (!oidcSignInOffer(await Account.owner())) {
      set.status = 409;
      return { message: "No identity is linked yet: sign in with your atuin password, then link one on the Profile page." };
    }
    const started = await startFlow("login", request, settings, start.origin);
    if (!started.ok) {
      set.status = started.status;
      return { message: started.message };
    }
    set.headers["set-cookie"] = started.cookie;
    set.headers["cache-control"] = "no-store";
    return { url: started.url };
  })

  .post(
    "/link",
    async ({ request, server, set, body }) => {
      const settings = OidcConfig.current();
      if (!settings) {
        set.status = 404;
        return { message: "Sign-in with OIDC is not turned on: turn it on in Settings › Authentication." };
      }
      const peer = server?.requestIP(request)?.address;
      const start = startProblem(request, peer, settings);
      if (!start.ok) {
        set.status = 403;
        return { message: start.message };
      }
      const auth = await Account.authenticate(request, peer);
      if (!auth.ok) {
        set.status = 401;
        return { message: "Sign in first." };
      }
      // A linked identity is a new way in, like an API key, so it takes
      // proof that the owner is at the keyboard: the browser session and the
      // atuin password, as for showing the key.
      const confirmed = await Account.confirmPassword(request, peer, auth, body.password);
      if (!confirmed.ok) {
        const refusal = {
          "not-browser": [403, "Link an identity from a signed-in browser, not with a token or API key."],
          transport: [403, "Linking needs TLS here."],
          throttled: [429, "Too many wrong passwords. Try again later."],
          setup: [409, "This dashboard is not set up yet."],
          // 403, not 401: the request is signed in, and the UI reads any 401
          // as a lost sign-in.
          refused: [403, "The password is wrong, or the sync server could not check it."],
        } as const;
        const [status, message] = refusal[confirmed.reason];
        set.status = status;
        if (confirmed.reason === "throttled") set.headers["retry-after"] = String(confirmed.retryAfterS);
        return { message };
      }
      const owner = await Account.owner();
      if (!owner || auth.via !== "session") {
        set.status = 409;
        return { message: "The dashboard's owner changed. Sign in again." };
      }
      const started = await startFlow("link", request, settings, start.origin, { owner, sessionIdHash: auth.idHash });
      if (!started.ok) {
        set.status = started.status;
        return { message: started.message };
      }
      set.headers["set-cookie"] = started.cookie;
      set.headers["cache-control"] = "no-store";
      return { url: started.url };
    },
    { body: t.Object({ password: t.String({ minLength: 1, maxLength: 1024 }) }) }
  )

  .get(
    "/callback",
    async ({ query, request, server }) => {
      const peer = server?.requestIP(request)?.address;
      const state = query.state ?? "";
      // Bound to the browser that started it (see services/oidc-flows), and
      // checked before the flow is spent: opened in the wrong browser first,
      // it still finishes in the right one.
      const binding = state ? readFlowCookie(request, state) : null;
      const bindingHash = binding ? hashBinding(binding) : null;
      let wrongBrowser = false;
      const flow = state
        ? oidcFlows.takeIf(state, (f) => {
            wrongBrowser = f.browserHash !== bindingHash;
            return !wrongBrowser;
          })
        : null;
      if (!flow) {
        return wrongBrowser
          ? callbackPage({
              ok: false,
              title: "This sign-in was started elsewhere",
              message:
                "It was started in another browser or at another address, or another one was started since " +
                "in this browser. Start again from the dashboard.",
              ...BACK.login,
            })
          : callbackPage({
              ok: false,
              title: "This sign-in has expired",
              message: "It took too long, or was already finished. Start again from the dashboard.",
              ...BACK.login,
            });
      }
      const back = BACK[flow.intent];
      // The binding cookie is left to expire with the flow: the state it
      // binds is spent and cannot be used again.
      const fail = (title: string, message: string) => callbackPage({ ok: false, title, message, ...back });

      // The same rule every credential is held to: this sets a session cookie.
      if (!transportAllowed(request, peer)) {
        return fail("Signing in needs TLS here", "Use https, or set ALLOW_LOCAL_HTTP for a private network.");
      }
      if (query.error) {
        const said = query.error_description || query.error;
        return fail("The identity provider did not sign you in", `It said: ${said.slice(0, 300)}`);
      }
      const settings = OidcConfig.current();
      const revision = OidcConfig.revision();
      if (!settings) return fail("Sign-in with OIDC is off", "It was turned off while you were signing in.");
      // RFC 9207: a provider that names itself must be the one this flow went to.
      if (query.iss !== undefined && query.iss !== settings.issuer) {
        return fail("Wrong identity provider", "The answer came from a provider other than the one configured.");
      }
      if (!query.code) return fail("No sign-in code", "The identity provider sent the browser back without a code.");

      return flow.intent === "login"
        ? finishLogin(flow, query.code, settings, revision, request, peer)
        : finishLink(flow, query.code, settings, revision);
    },
    {
      query: t.Object(
        {
          state: t.Optional(t.String({ maxLength: 256 })),
          code: t.Optional(t.String({ maxLength: 4096 })),
          iss: t.Optional(t.String({ maxLength: 1024 })),
          error: t.Optional(t.String({ maxLength: 256 })),
          error_description: t.Optional(t.String({ maxLength: 1024 })),
        },
        { additionalProperties: true }
      ),
    }
  );

/**
 * Signs the owner in, if the identity is the one they linked.
 *
 * Under the password sign-in's lockout: an identity that is not linked
 * counts as a failed sign-in from the address. The exchange itself holds no
 * slot there (see {@link MAX_EXCHANGES}): the code is the provider's and the
 * state single-use and bound to this browser, so a failure there is not a
 * guess at a secret.
 */
/**
 * Whether the settings a callback read before its exchange are still the
 * ones in force: not turned off, and neither saved again on the Settings page
 * (any field, the client ID included) nor pointed at another issuer.
 */
function stillConfigured(settings: OidcSettings, revision: number): boolean {
  const now = OidcConfig.current();
  return now !== null && now.issuer === settings.issuer && OidcConfig.revision() === revision;
}

async function finishLogin(
  flow: OidcFlow,
  code: string,
  settings: OidcSettings,
  revision: number,
  request: Request,
  peer: string | null | undefined
): Promise<Response> {
  const fail = (title: string, message: string) => callbackPage({ ok: false, title, message, ...BACK.login });

  const throttleKey = clientAddressOf(request, peer) ?? "unknown";
  const retryAfterS = LoginThrottle.retryAfterS(throttleKey);
  if (retryAfterS > 0) {
    return fail("Too many failed sign-ins", `Try again in ${Math.ceil(retryAfterS / 60)} minute(s).`);
  }
  if (exchanges >= MAX_EXCHANGES) return fail("Too many sign-ins at once", "Wait a moment, then start again.");

  let identity;
  exchanges++;
  try {
    identity = await oidcClient.finish(settings, {
      code,
      redirectUri: flow.redirectUri,
      codeVerifier: flow.codeVerifier,
      nonce: flow.nonce,
    });
  } catch (err) {
    if (err instanceof OidcError) return fail("Sign-in failed", err.message);
    throw err;
  } finally {
    exchanges--;
  }

  // Resolved after the exchange, which can take a while: the owner then is
  // the one the session is granted to, and the settings then are the ones
  // that count. Turned off or pointed at another provider meanwhile (the
  // Settings page), the link no longer signs in.
  const owner = await Account.owner();
  const live = liveOidcLink(owner);
  const link = live && live.issuer === identity.issuer && live.subject === identity.subject ? live : null;
  if (!stillConfigured(settings, revision)) {
    return fail("The OIDC settings changed", "They were changed while you were signing in. Start again.");
  }
  if (!owner || !link) {
    LoginThrottle.fail(throttleKey);
    console.warn(`OIDC sign-in refused: an identity at ${identity.issuer} that is not linked to the owner.`);
    return fail(
      "This identity is not linked",
      `${identity.label ?? "This identity"} is not linked to this dashboard. Sign in with your atuin ` +
        "password, then link it on the Profile page."
    );
  }
  LoginThrottle.succeed(throttleKey);
  OidcLinkStore.touch(link.id, Date.now());
  return callbackPage({
    ok: true,
    title: "Signed in",
    message: "Taking you to the dashboard…",
    continueTo: DONE.login,
    setCookies: [Account.startSession(request, owner)],
  });
}

/** Links the identity for the owner and session that started the flow. */
async function finishLink(
  flow: OidcFlow,
  code: string,
  settings: OidcSettings,
  revision: number
): Promise<Response> {
  const fail = (title: string, message: string) => callbackPage({ ok: false, title, message, ...BACK.link });
  const auth = linkAuth(flow);
  const owner = flow.owner;
  // The session that started it must still be live and the owner's: signed
  // out, or the owner changed meanwhile, nothing is linked.
  // The provider too must still be the one the flow went to: the Settings
  // page may have turned OIDC off or changed it during the exchange.
  const stillAllowed = () =>
    auth !== null &&
    owner !== undefined &&
    Account.stillAuthorised(auth, owner) &&
    stillConfigured(settings, revision);
  if (!stillAllowed()) return fail("You were signed out meanwhile", "Sign in again and start over.");

  let identity;
  try {
    identity = await oidcClient.finish(settings, {
      code,
      redirectUri: flow.redirectUri,
      codeVerifier: flow.codeVerifier,
      nonce: flow.nonce,
    });
  } catch (err) {
    if (err instanceof OidcError) return fail("Linking failed", err.message);
    throw err;
  }

  const auditId = await AuditStore.begin({
    action: "oidc-link",
    profile: envConfig.PROFILE,
    actor: auth ? actorOf(auth) : "owner",
    rule: { issuer: identity.issuer },
  });
  // Checked again inside the write: the exchange can take a while.
  const linked = OidcLinkStore.link(owner!, identity, Date.now(), stillAllowed);
  await AuditStore.complete(auditId, {
    succeeded: linked,
    output: linked
      ? `Linked ${identity.label ?? "an identity"} at ${identity.issuer}.`
      : "Not linked: the session ended, the owner changed or the provider settings changed during the sign-in.",
  });
  if (!linked) return fail("Not linked", "You were signed out, or the OIDC settings changed meanwhile. Start over.");
  return callbackPage({
    ok: true,
    title: "Linked",
    message: `${identity.label ?? "Your identity"} can now sign you in. Taking you back…`,
    continueTo: DONE.link,
  });
}

/** The OIDC settings and the owner's link, for Settings › Authentication and the Profile page. */
export async function oidcStatus() {
  const settings = OidcConfig.current();
  const owner = await Account.owner();
  const link = OidcLinkStore.get();
  const current = link && owner && sameAccount(link.owner, owner) ? link : null;
  return {
    enabled: settings !== null,
    buttonText: settings?.buttonText ?? null,
    issuer: settings?.issuer ?? null,
    callbackUrls: callbackUrls(settings),
    // No PUBLIC_URL: every address the dashboard is opened at has its own callback.
    anyAddress: settings !== null && settings.publicUrls.length === 0,
    // What the Settings page edits; never the client secret.
    settings: OidcConfig.form(),
    link: current
      ? {
          label: current.label,
          issuer: current.issuer,
          // A link at another issuer than the configured one signs nobody in.
          current: current.issuer === settings?.issuer,
          createdAt: current.createdAt,
          lastUsedAt: current.lastUsedAt,
          oidcOnly: current.oidcOnly,
        }
      : null,
  };
}
