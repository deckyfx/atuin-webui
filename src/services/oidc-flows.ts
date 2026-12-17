/**
 * Sign-ins with the OpenID Connect provider that have left for it and not
 * yet come back.
 *
 * Everything a callback needs is held here, server-side, under the flow's
 * random `state`: what it is for, the PKCE verifier and nonce, the exact
 * redirect URI and, for a link, the session that started it. The callback
 * cannot rely on the session cookie for any of that: it arrives as a
 * cross-site navigation from the provider, and a SameSite=Strict cookie is
 * not sent on one.
 *
 * Each flow is also bound to the browser that started it, by a random value
 * in a short-lived SameSite=Lax cookie of its own (which a top-level navigation does
 * carry). Without it, someone could start a sign-in, stop at the provider's
 * redirect, and hand the link to another person, whose browser would then
 * finish the sign-in as the first one.
 *
 * In memory: a restart drops the flows under way, which costs a sign-in in
 * progress a second attempt. The provider settings come from the
 * environment, so a flow can never outlive the settings it started with.
 */

/** What a flow is for. */
export type OidcIntent = "login" | "link";

export interface OidcFlow {
  intent: OidcIntent;
  redirectUri: string;
  codeVerifier: string;
  nonce: string;
  /** SHA-256 of the browser-binding cookie's value. */
  browserHash: string;
  /** For a link: the owner and the session (its stored id hash) that started it. */
  owner?: string;
  sessionIdHash?: string;
  expiresAt: number;
}

/** The browser-binding cookies' path, which keeps them off every other request. */
export const FLOW_COOKIE_PATH = "/auth/oidc";

/**
 * The browser-binding cookie's name for the flow under `state`: one cookie
 * per flow, so starting a second sign-in in the same browser does not
 * overwrite the binding a first one, still at the provider, needs. Named by
 * a hash of the state, which never puts the state itself in a cookie.
 */
export function flowCookieName(state: string): string {
  return `atuin_dashboard_oidc_${hashBinding(state).slice(0, 16)}`;
}

/** SHA-256, hex: what is kept of the browser-binding value. */
export function hashBinding(value: string): string {
  return new Bun.CryptoHasher("sha256").update(value).digest("hex");
}

/** The browser-binding cookie's value for the flow under `state`, or null. */
export function readFlowCookie(request: Request, state: string): string | null {
  const wanted = flowCookieName(state);
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name !== wanted) continue;
    const value = rest.join("=").trim();
    return /^[A-Za-z0-9_-]{43}$/.test(value) ? value : null;
  }
  return null;
}

export class OidcFlows {
  private readonly flows = new Map<string, OidcFlow>();

  constructor(
    private readonly now: () => number = Date.now,
    /** Ten minutes: long enough to sign in at the provider, passkey prompt and all. */
    readonly ttlMs = 10 * 60_000,
    /**
     * A bound for each of the two kinds -- sign-ins anyone may start, and the
     * owner's links -- so a flood of starts cannot grow the map without end.
     */
    private readonly max = 200
  ) {}

  /**
   * Holds a flow under `state` until its callback, or until it expires.
   *
   * When its kind is full, the oldest of that kind goes. Sign-in starts need
   * no session, so anyone can make many; counted apart, they never push out
   * the owner's link. The oldest go rather than the new one being refused:
   * refused, a burst of starts would shut everyone out for the flows' whole
   * lifetime; evicting, only for as long as it keeps up.
   */
  hold(state: string, flow: Omit<OidcFlow, "expiresAt">): void {
    this.prune();
    const ofKind = [...this.flows].filter(([, f]) => f.intent === flow.intent);
    // Maps iterate in insertion order: the first of the kind is its oldest.
    for (let i = 0; i <= ofKind.length - this.max; i++) this.flows.delete(ofKind[i]![0]);
    this.flows.set(state, { ...flow, expiresAt: this.now() + this.ttlMs });
  }

  /**
   * The flow for `state` if `accept` agrees, then removed: each is finished
   * once. Checked before removal, so a callback opened in the wrong browser
   * does not spend the flow the right one still needs. Null when unknown,
   * expired, or not accepted.
   */
  takeIf(state: string, accept: (flow: OidcFlow) => boolean): OidcFlow | null {
    const flow = this.flows.get(state);
    if (!flow || flow.expiresAt < this.now() || !accept(flow)) return null;
    this.flows.delete(state);
    return flow;
  }

  get size(): number {
    return this.flows.size;
  }

  /** Forgets every flow. For tests. */
  clear(): void {
    this.flows.clear();
  }

  private prune(): void {
    const now = this.now();
    for (const [state, flow] of this.flows) if (flow.expiresAt < now) this.flows.delete(state);
  }
}

export const oidcFlows = new OidcFlows();

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/**
 * The page a callback answers with.
 *
 * With `continueTo`, it moves on there by itself. That step is why this is a
 * page and not a redirect: the callback is a cross-site navigation, and a
 * redirect from it stays cross-site, so a SameSite=Strict session cookie just
 * set would not be sent with the app's first load -- it would come up signed
 * out. A navigation this same-origin page starts is same-site, and carries
 * the cookie. Meta refresh and a script both do it; the link is for when
 * neither runs.
 *
 * @param setCookies Set-Cookie values to send with it.
 */
export function callbackPage(opts: {
  ok: boolean;
  title: string;
  message: string;
  continueTo?: string;
  linkTo?: string;
  linkLabel?: string;
  setCookies?: string[];
}): Response {
  const nonce = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64");
  const target = opts.continueTo ?? opts.linkTo ?? "/";
  const label = opts.linkLabel ?? (opts.continueTo ? "Continue" : "Back to the dashboard");
  const auto = opts.continueTo
    ? `<meta http-equiv="refresh" content="0;url=${escapeHtml(opts.continueTo)}">` +
      `<script nonce="${nonce}">location.replace(${JSON.stringify(opts.continueTo).replace(/</g, "\\u003c")})</script>`
    : "";
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta name="color-scheme" content="light dark">
<title>${escapeHtml(opts.title)} · Atuin Dashboard</title>
${auto}
<style>
  body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;font:14px/1.5 system-ui,sans-serif;padding:1rem;box-sizing:border-box}
  main{max-width:28rem;width:100%;border:1px solid color-mix(in srgb,currentColor 20%,transparent);border-radius:.75rem;padding:1.5rem}
  h1{font-size:1.05rem;margin:0 0 .5rem;color:${opts.ok ? "#16a34a" : "#dc2626"}}
  p{margin:0 0 1rem;opacity:.8;overflow-wrap:anywhere}
  a{display:inline-block;color:#fff;background:#2563eb;padding:.5rem .9rem;border-radius:.5rem;text-decoration:none}
</style>
</head>
<body>
<main>
<h1>${escapeHtml(opts.title)}</h1>
<p>${escapeHtml(opts.message)}</p>
<a href="${escapeHtml(target)}">${escapeHtml(label)}</a>
</main>
</body>
</html>`;
  const headers = new Headers({
    "content-type": "text/html; charset=utf-8",
    // The URL holds the one-time code: keep it out of caches and of any Referer.
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
    "x-content-type-options": "nosniff",
  });
  for (const cookie of opts.setCookies ?? []) headers.append("set-cookie", cookie);
  return new Response(html, { status: opts.ok ? 200 : 400, headers });
}
