import { join } from "node:path";
import { envConfig } from "../env-config";

/**
 * Upper bound on each call to the sync server. These run inside a sign-in
 * request, so an unreachable server must fail the attempt rather than hold
 * the browser's request open until it gives up.
 */
export const SYNC_TIMEOUT_MS = 10_000;

/** Outcome of checking a username and password against the sync server. */
export type CredentialCheck = "accepted" | "rejected" | "unavailable";

/**
 * The `sync_address` named in config.toml text, trimmed; null when the text
 * is not valid TOML or the value is missing, empty or not a string.
 */
function syncAddressFromConfig(text: string): string | null {
  try {
    const value = (Bun.TOML.parse(text) as Record<string, unknown>).sync_address;
    return typeof value === "string" && value.trim() ? value.trim() : null;
  } catch {
    return null;
  }
}

/**
 * The sync server the client talks to: ATUIN_SYNC_ADDRESS (which the
 * dashboard also forwards to every CLI call, see atuinSettingOverrides), else
 * `sync_address` in the client's config.toml. Returned without a trailing
 * slash.
 *
 * Null whenever neither names one: no config.toml, one that cannot be read
 * (including a config directory the dashboard may not enter), invalid TOML,
 * or a `sync_address` that is missing or not a string. There is deliberately
 * no fallback to atuin's hosted default: the address receives the owner's
 * password and the client's session, and password sign-in only works against
 * a self-hosted server anyway. Guessing wrong would send a self-hosted
 * owner's credentials to a third party; with null, nothing is sent and
 * sign-in is "unavailable" (the token still works).
 *
 * @param configPath The config.toml to read; the client's own by default.
 *   Injectable for tests.
 */
export async function resolveSyncAddress(
  configPath: string = join(envConfig.CLIENT_CONFIG_DIR, "config.toml")
): Promise<string | null> {
  let address = envConfig.SYNC_ADDRESS?.trim() || null;
  if (!address) {
    let text: string;
    try {
      // Read directly, with no exists() probe first: Bun reports a file in
      // a directory it may not enter as absent. Absent, unreadable and
      // invalid all end the same way, with no address.
      text = await Bun.file(configPath).text();
    } catch {
      return null;
    }
    address = syncAddressFromConfig(text);
  }
  return validBaseUrl(address);
}

/**
 * `address` without trailing slashes when it is an absolute http(s) URL with
 * a host, else null. Checked before the slashes go: `http://` would become
 * `http:`, and `http:` + `/login` is read as a URL whose host is "login", so
 * the password would go to whatever answers there.
 */
function validBaseUrl(address: string | null | undefined): string | null {
  if (!address) return null;
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return null;
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || !url.hostname) return null;
  return address.replace(/\/+$/, "");
}

/**
 * Asks the sync server whether this username and password are right.
 *
 * `POST /login` answers 200 with the account's existing session token. That
 * token is discarded: the dashboard only needs the yes or no, and holding a
 * second copy of the owner's sync credential would widen what a leak exposes.
 *
 * Only 401 and 404 are a refusal: atuin answers 404 for an unknown user and
 * 401 for a wrong password. Anything else -- another 4xx from a rate limiter
 * or proxy, a 5xx, a timeout, an unreachable host, or a 200 that does not
 * look like atuin -- is "unavailable", so the operator's log does not blame
 * the password for a server problem. Callers refuse the sign-in either way.
 * With no sync address configured (see {@link resolveSyncAddress}) nothing
 * is sent and the answer is "unavailable" too.
 *
 * Note: atuin's hosted service (api.atuin.sh / hub.atuin.sh) now signs in
 * through its Hub protocol; this legacy endpoint is what self-hosted servers
 * answer, which is why there is no hosted default to fall back to.
 */
export async function checkCredentials(username: string, password: string): Promise<CredentialCheck> {
  const address = await resolveSyncAddress();
  if (address === null) return "unavailable";
  let res: Response;
  try {
    res = await fetch(`${address}/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password }),
      signal: AbortSignal.timeout(SYNC_TIMEOUT_MS),
      // Not followed: these two calls carry the password and the client's
      // session, and a redirect (a misconfigured proxy, a moved address)
      // must not be able to send either anywhere else. A 3xx is not ok, so
      // it reads as "unavailable" / no owner.
      redirect: "manual",
    });
  } catch {
    return "unavailable";
  }
  if (res.status === 401 || res.status === 404) {
    await res.body?.cancel();
    return "rejected";
  }
  if (!res.ok) {
    await res.body?.cancel();
    return "unavailable";
  }
  // A 200 alone is not proof: a sync_address that points at some other web
  // server could answer anything with 200. atuin's answer carries a session.
  try {
    const body = (await res.json()) as { session?: unknown };
    return typeof body.session === "string" && body.session ? "accepted" : "unavailable";
  } catch {
    return "unavailable";
  }
}

/**
 * The username a client session token belongs to, via `GET /api/v0/me`, or
 * null when the server cannot say (no sync address configured, unreachable,
 * token refused, odd answer).
 *
 * @param session The client's token from meta.db. Sent only to the client's
 *   own sync server, which issued it.
 */
export async function usernameForSession(session: string): Promise<string | null> {
  const address = await resolveSyncAddress();
  if (address === null) return null;
  try {
    const res = await fetch(`${address}/api/v0/me`, {
      headers: { Authorization: `Token ${session}` },
      signal: AbortSignal.timeout(SYNC_TIMEOUT_MS),
      // Not followed: these two calls carry the password and the client's
      // session, and a redirect (a misconfigured proxy, a moved address)
      // must not be able to send either anywhere else. A 3xx is not ok, so
      // it reads as "unavailable" / no owner.
      redirect: "manual",
    });
    if (!res.ok) {
      await res.body?.cancel();
      return null;
    }
    const body = (await res.json()) as { username?: unknown };
    return typeof body.username === "string" && body.username ? body.username : null;
  } catch {
    return null;
  }
}
