import { join } from "node:path";
import { envConfig } from "../env-config";

/** atuin's own default (settings.rs: DEFAULT_SYNC_URL). */
export const DEFAULT_SYNC_ADDRESS = "https://api.atuin.sh";

/**
 * Upper bound on each call to the sync server. These run inside a sign-in
 * request, so an unreachable server must fail the attempt rather than hold
 * the browser's request open until it gives up.
 */
export const SYNC_TIMEOUT_MS = 10_000;

/** Outcome of checking a username and password against the sync server. */
export type CredentialCheck = "accepted" | "rejected" | "unavailable";

/**
 * The `sync_address` string from config.toml text: undefined when it names
 * none, null when the text is not valid TOML.
 */
function syncAddressFromConfig(text: string | null): string | undefined | null {
  if (!text) return undefined;
  try {
    const value = (Bun.TOML.parse(text) as Record<string, unknown>).sync_address;
    return typeof value === "string" && value.trim() ? value.trim() : undefined;
  } catch {
    return null;
  }
}

/**
 * The sync server the client talks to, resolved as the CLI resolves it:
 * ATUIN_SYNC_ADDRESS (which the dashboard also forwards to every CLI call,
 * see atuinSettingOverrides), then `sync_address` in config.toml, then
 * atuin's default. Returned without a trailing slash.
 *
 * Null when a config.toml exists but cannot be read or parsed. Falling back
 * to atuin's default there would send a self-hosted owner's password, or the
 * client's session, to atuin's hosted service; nothing is sent instead.
 * Only a config.toml that is absent means atuin's defaults.
 *
 * @param configText injectable for tests; by default the client's config.toml
 *   is read.
 */
export async function resolveSyncAddress(configText?: string | null): Promise<string | null> {
  const fromEnv = envConfig.SYNC_ADDRESS?.trim();
  let address: string | undefined | null = fromEnv || undefined;
  if (!address) {
    let text = configText;
    if (text === undefined) {
      const file = Bun.file(join(envConfig.CLIENT_CONFIG_DIR, "config.toml"));
      if (!(await file.exists())) text = null;
      else {
        try {
          text = await file.text();
        } catch {
          return null;
        }
      }
    }
    address = syncAddressFromConfig(text);
    if (address === null) return null;
  }
  return (address ?? DEFAULT_SYNC_ADDRESS).replace(/\/+$/, "");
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
 *
 * Note: atuin's hosted service (api.atuin.sh / hub.atuin.sh) now signs in
 * through its Hub protocol; this legacy endpoint is what self-hosted servers
 * answer.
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
 * null when the server cannot say (unreachable, token refused, odd answer).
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
