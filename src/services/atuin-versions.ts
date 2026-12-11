import { isVersion } from "../lib/semver";
import { resolveSyncAddress, SYNC_TIMEOUT_MS } from "./sync-server";

/**
 * Version lookups for Doctor: the newest atuin release and the sync server's
 * version. Both are informational, so every failure is `null` ("unknown"),
 * never an exception: Doctor must keep working offline.
 */

const LATEST_URL = "https://api.github.com/repos/atuinsh/atuin/releases/latest";

/** How long a successful latest-release answer is reused. */
export const LATEST_TTL_MS = 60 * 60_000;
/**
 * How long a failed lookup is remembered. Shorter than a success, but not
 * zero: GitHub allows 60 unauthenticated requests an hour per address, and a
 * Doctor page reloaded while offline should not spend them all.
 */
const LATEST_RETRY_MS = 5 * 60_000;

/** The release named by a GitHub "latest release" answer, or null. */
export function parseLatestRelease(body: unknown): string | null {
  const tag = (body as { tag_name?: unknown } | null)?.tag_name;
  if (typeof tag !== "string") return null;
  const version = tag.replace(/^v/, "");
  return isVersion(version) ? version : null;
}

let latestCache: { version: string | null; until: number } | null = null;
let latestInFlight: Promise<string | null> | null = null;

/**
 * The newest atuin release on GitHub (`18.27.0`), cached in memory for about
 * an hour; null when GitHub cannot be asked or answers oddly.
 *
 * @param fetcher Injectable for tests.
 */
export async function latestAtuinRelease(
  fetcher: typeof fetch = fetch,
  now = Date.now()
): Promise<string | null> {
  if (latestCache && latestCache.until > now) return latestCache.version;
  // Shared by concurrent Doctor loads, so one lookup answers them all.
  latestInFlight ??= (async () => {
    let version: string | null = null;
    try {
      const res = await fetcher(LATEST_URL, {
        headers: { Accept: "application/vnd.github+json", "User-Agent": "atuin-dashboard" },
        signal: AbortSignal.timeout(SYNC_TIMEOUT_MS),
      });
      if (res.ok) version = parseLatestRelease(await res.json());
      else await res.body?.cancel();
    } catch {
      // Offline, timed out, or not JSON: unknown.
    }
    latestCache = { version, until: now + (version ? LATEST_TTL_MS : LATEST_RETRY_MS) };
    return version;
  })().finally(() => {
    latestInFlight = null;
  });
  return latestInFlight;
}

/** Drops the cached latest release. For tests. */
export function forgetLatestRelease(): void {
  latestCache = null;
  latestInFlight = null;
}

/**
 * The atuin sync server's version, from its index (`GET /` answers
 * `{"homage": …, "version": "18.27.0"}`); null when no address is
 * configured (no hosted fallback, see resolveSyncAddress) or it does not
 * answer like atuin within the timeout.
 *
 * @param fetcher Injectable for tests.
 */
export async function syncServerVersion(fetcher: typeof fetch = fetch): Promise<string | null> {
  const address = await resolveSyncAddress();
  if (address === null) return null;
  try {
    const res = await fetcher(`${address}/`, {
      signal: AbortSignal.timeout(SYNC_TIMEOUT_MS),
      // As for sign-in: whatever answers must be the configured server.
      redirect: "manual",
    });
    if (!res.ok) {
      await res.body?.cancel();
      return null;
    }
    const version = ((await res.json()) as { version?: unknown } | null)?.version;
    return isVersion(version) ? version : null;
  } catch {
    return null;
  }
}
