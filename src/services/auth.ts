import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { envConfig } from "../env-config";
import { isPrivateAddress } from "../lib/net";

/**
 * Access token for the dashboard API: the credential for first-run setup,
 * scripts and recovery. Day-to-day, browsers sign in with the owner's atuin
 * account instead (services/account).
 *
 * Loopback is not an authorisation boundary: every local account on the
 * machine can reach 127.0.0.1. Without a credential, any other user — or any
 * process running as them — can read command history containing tokens and
 * delete history across every synced machine.
 *
 * The token lives in a 0600 file, so possession of it is equivalent to being
 * the user who owns the dashboard's config directory. That is the property
 * loopback was incorrectly assumed to provide.
 */
const COOKIE = "atuin_dashboard_session";

let cached: string | null = null;

/** Path of the token file. */
export function tokenPath(): string {
  return join(envConfig.RUNTIME_CONFIG_DIR, "api-token");
}

/** Reads the token, creating one on first run. */
export function apiToken(): string {
  if (cached) return cached;

  const path = tokenPath();
  try {
    const existing = readFileSync(path, "utf8").trim();
    if (existing) {
      cached = existing;
      return cached;
    }
  } catch {
    // Absent: fall through and create one.
  }

  const token = crypto.randomUUID().replace(/-/g, "") + crypto.randomUUID().replace(/-/g, "");
  mkdirSync(envConfig.RUNTIME_CONFIG_DIR, { recursive: true });
  // Written then tightened, and the mode is set explicitly rather than relying
  // on umask, which varies by system.
  writeFileSync(path, `${token}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
  cached = token;
  return token;
}

/** Constant-time comparison, so a wrong token cannot be found byte by byte. */
function matches(candidate: string): boolean {
  const expected = apiToken();
  if (candidate.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < candidate.length; i++) {
    diff |= candidate.charCodeAt(i) ^ expected.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * Whether this request reached us over TLS.
 *
 * Direct TLS shows in the URL; behind a terminating proxy it shows in
 * X-Forwarded-Proto. The header is only trusted off-host, where a proxy is the
 * expected deployment — on loopback nothing is in front to set it.
 */
export function overTls(request: Request): boolean {
  // Direct TLS is self-evident.
  if (new URL(request.url).protocol === "https:") return true;

  // The forwarding header is only evidence when something trusted set it. Any
  // client can send it, so accepting it unconditionally turned the TLS
  // requirement into a formality a direct attacker could satisfy by typing one
  // header — measured against a real public bind before this changed.
  if (!envConfig.TRUST_PROXY_HEADERS) return false;

  const forwarded = request.headers.get("x-forwarded-proto");
  return forwarded?.split(",")[0]?.trim().toLowerCase() === "https";
}

/** Headers a reverse proxy adds. Their presence means the peer is not the client. */
const PROXY_HEADERS = ["x-forwarded-for", "forwarded", "x-real-ip"] as const;

/**
 * The address of the client this request is really from, or null when it
 * cannot be established -- which callers must treat as "not private".
 *
 * Behind a reverse proxy the socket peer is the proxy, which is always on a
 * private network, so judging the peer would admit every client of a proxy
 * that happens to face the internet. With TRUST_PROXY_HEADERS the proxies are
 * declared: each trusted proxy appends the address it saw to X-Forwarded-For,
 * so with TRUST_PROXY_HOPS trusted proxies the client is the entry that many
 * places from the end. Everything before it is the client's own claim.
 *
 * Fails closed in both directions: a declared proxy that sent no (or too
 * short a) header yields null rather than the proxy's address, and an
 * UNdeclared proxy -- forwarding headers present without TRUST_PROXY_HEADERS
 * -- yields null too, because the peer is then known not to be the client.
 */
export function clientAddressOf(request: Request, peer: string | null | undefined): string | null {
  if (envConfig.TRUST_PROXY_HEADERS) {
    const hops = (request.headers.get("x-forwarded-for") ?? "")
      .split(",")
      .map((h) => h.trim())
      .filter(Boolean);
    return hops.at(-envConfig.TRUST_PROXY_HOPS) ?? null;
  }
  if (PROXY_HEADERS.some((h) => request.headers.has(h))) return null;
  return peer ?? null;
}

/**
 * Whether plain HTTP is acceptable for this request.
 *
 * Always on a loopback bind. Off-host only with ALLOW_LOCAL_HTTP *and* a
 * client on loopback or a private network: that is the containerised local
 * deployment, where the request reaches the server from the Docker bridge
 * rather than from loopback, so the bind alone cannot tell local from remote.
 *
 * The address check is defence in depth, not the boundary: a port forwarder
 * that rewrites source addresses (Docker with iptables disabled, some desktop
 * VMs) makes every client look private. The boundary is not publishing the
 * port beyond networks the operator controls.
 */
function plainHttpAllowed(request: Request, peer: string | null | undefined): boolean {
  if (envConfig.IS_LOOPBACK_HOST) return true;
  if (!envConfig.ALLOW_LOCAL_HTTP) return false;
  const client = clientAddressOf(request, peer);
  return client !== null && isPrivateAddress(client);
}

/**
 * Whether a credential may be accepted over this request's transport at all:
 * TLS, a loopback bind, or plain HTTP from a private-network client under
 * ALLOW_LOCAL_HTTP (see {@link plainHttpAllowed}). Applies to the token and
 * to a password alike -- both are as good as the file or account they unlock
 * once a passive observer has them.
 */
export function transportAllowed(request: Request, clientAddress?: string | null): boolean {
  return overTls(request) || plainHttpAllowed(request, clientAddress);
}

/**
 * Whether a request carries the token, in the `X-Dashboard-Token` header or
 * `?token=`. Browser sign-ins are a separate check (services/account): the
 * session cookie carries a random id, never the token.
 *
 * Off-host without TLS, no credential is accepted at all -- unless the
 * operator opted into local plain HTTP and the client is on a private
 * network (see {@link transportAllowed}): the header and `?token=` forms
 * would put the token on the wire for a passive observer.
 *
 * @param clientAddress The socket peer, from `server.requestIP()`. Omitted,
 *   only the loopback-bind and TLS paths can succeed. Behind a declared
 *   proxy the forwarded client address replaces it (see clientAddressOf).
 */
export function isAuthorised(request: Request, clientAddress?: string | null): boolean {
  if (!transportAllowed(request, clientAddress)) return false;

  const header = request.headers.get("x-dashboard-token");
  if (header && matches(header.trim())) return true;

  const query = new URL(request.url).searchParams.get("token");
  return Boolean(query && matches(query.trim()));
}

/**
 * How long a browser stays signed in without being used: 400 days, the
 * longest a browser keeps a cookie (Chrome caps Max-Age there). Use renews it
 * (at most daily, see services/account), so a browser in regular use signs in
 * once.
 */
export const SESSION_MAX_AGE_S = 400 * 86_400;

/** A session id as {@link newSessionId} makes it: 32 bytes, base64url. */
const SESSION_ID = /^[A-Za-z0-9_-]{43}$/;

/** A fresh session id: 32 random bytes, so it cannot be guessed. */
export function newSessionId(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
}

/**
 * What is stored for a session id: HMAC-SHA256 keyed with the API token.
 *
 * A hash, so a copy of the database is not a set of cookies. Keyed with the
 * token, so replacing the token file (and restarting) leaves every stored
 * session unmatchable -- the token stays the switch that signs everyone out.
 */
export function sessionIdHash(id: string): string {
  return new Bun.CryptoHasher("sha256", apiToken()).update(id).digest("hex");
}

/** The session id from the request's cookie, or null when absent or malformed. */
export function readSessionCookie(request: Request): string | null {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name !== COOKIE) continue;
    const value = rest.join("=").trim();
    return SESSION_ID.test(value) ? value : null;
  }
  return null;
}

/** The attributes every form of the cookie shares. */
function cookieAttributes(request: Request): string {
  // HttpOnly so page scripts cannot read it; SameSite=Strict so another site
  // cannot make authenticated requests on the user's behalf. Secure follows
  // how *this* request arrived: over TLS the cookie is pinned to TLS, so a
  // later downgrade to http cannot replay it in the clear. Over plain HTTP --
  // a loopback bind, or the opt-in local mode -- it is omitted, because the
  // browser would otherwise refuse to store it and the sign-in would loop.
  const secure = overTls(request) ? " Secure;" : "";
  return `HttpOnly;${secure} SameSite=Strict; Path=/`;
}

/**
 * The Set-Cookie value that signs this browser in with session `id`.
 *
 * @param request The request being answered; decides `Secure`.
 */
export function sessionCookie(request: Request, id: string): string {
  return `${COOKIE}=${id}; ${cookieAttributes(request)}; Max-Age=${SESSION_MAX_AGE_S}`;
}

/** The Set-Cookie value that removes the session cookie. */
export function clearedSessionCookie(request: Request): string {
  return `${COOKIE}=; ${cookieAttributes(request)}; Max-Age=0`;
}

/** The URL to open, including the token, for printing at startup. */
export function startupUrl(): string {
  if (!envConfig.IS_LOOPBACK_HOST && envConfig.ALLOW_LOCAL_HTTP) {
    // The server cannot know which host port it was published on, so it
    // prints the conventional loopback mapping. The token is in the log
    // here on purpose: this mode is for a machine the operator owns, and
    // reading container logs already takes Docker access.
    return (
      `http://127.0.0.1:${envConfig.PORT}/auth?token=${apiToken()}\n` +
      `  (ALLOW_LOCAL_HTTP: plain HTTP accepted from loopback and private networks only. ` +
      `Adjust the host and port to wherever this container is published.)`
    );
  }
  const host = envConfig.IS_LOOPBACK_HOST ? "127.0.0.1" : envConfig.HOST;
  if (!envConfig.IS_LOOPBACK_HOST) {
    // Off-host, the token in this URL would cross the network in cleartext.
    // The path to a public deployment is a TLS-terminating proxy in front,
    // which is also where authentication for other users would live — so this
    // prints an instruction rather than a link that leaks on first use.
    return (
      `http://${host}:${envConfig.PORT} — token NOT shown for a non-loopback bind.\n` +
      `  Put TLS in front and read the token from ${tokenPath()}, or set ` +
      `ALLOW_LOCAL_HTTP=1 for a local or private-network deployment.`
    );
  }
  // /auth rather than /: the shell route must stay a bare HTML module, and
  // this path exists purely to turn the token into a cookie.
  return `http://${host}:${envConfig.PORT}/auth?token=${apiToken()}`;
}
