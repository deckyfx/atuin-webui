import { drizzle } from "drizzle-orm/bun-sqlite";
import type { BunSQLiteDatabase } from "drizzle-orm/bun-sqlite";
import { Database } from "bun:sqlite";
import { envConfig } from "../env-config";
import * as historySchema from "./history-schema";

/** Thrown when the atuin client's data is not present on this machine. */
export class HistoryUnavailableError extends Error {
  constructor(readonly path: string, options?: { cause?: unknown }) {
    super(
      `No atuin history database at ${path}. ` +
        `Install atuin and run \`atuin login\`, or set ATUIN_PROFILE/ATUIN_CLIENT_DATA_DIR.`,
      options
    );
    this.name = "HistoryUnavailableError";
  }
}

let cached: BunSQLiteDatabase<typeof historySchema> | null = null;

/**
 * Read-only handle on the atuin client's history database.
 *
 * Opened lazily: a dashboard deployed to a machine where atuin is not yet set
 * up must still boot and render its setup screen, rather than dying at import
 * with SQLITE_CANTOPEN.
 *
 * Readonly on purpose -- the daemon holds this file in WAL mode, and every
 * mutation must go through the binary rather than SQL.
 */
export function getHistoryDb(): BunSQLiteDatabase<typeof historySchema> {
  if (cached) return cached;
  try {
    const sqlite = new Database(envConfig.HISTORY_DB_PATH, { readonly: true });
    // Wait rather than fail if the daemon is mid-write.
    sqlite.run("PRAGMA busy_timeout=5000;");
    cached = drizzle(sqlite, { schema: historySchema });
    return cached;
  } catch (err) {
    // The original error names the actual problem — missing file, bad
    // permissions, corrupt database — which the path alone does not.
    throw new HistoryUnavailableError(envConfig.HISTORY_DB_PATH, { cause: err });
  }
}

/** True when the history database can be opened. Never throws. */
export function historyAvailable(): boolean {
  if (cached) return true;
  // Always re-attempts: atuin may have been set up since the last call, and a
  // cached "no" would keep the dashboard reporting a fixed problem forever.
  try {
    getHistoryDb();
    return true;
  } catch {
    return false;
  }
}

/** Reads the given keys from the client's meta.db; empty when it is absent. */
function readMetaKeys(keys: readonly string[]): Map<string, string> {
  let meta: Database | undefined;
  try {
    meta = new Database(envConfig.META_DB_PATH, { readonly: true });
    const placeholders = keys.map(() => "?").join(",");
    const rows = meta
      .query<{ key: string; value: string }, string[]>(
        `select key, value from meta where key in (${placeholders})`
      )
      .all(...keys);
    return new Map(rows.map((r) => [r.key, r.value]));
  } catch {
    // meta.db absent => atuin is not set up on this machine.
    return new Map();
  } finally {
    // Closed on the failure path too: this runs on every /setup/status poll
    // and every signed-in request, so a leaked handle per call accumulates.
    meta?.close();
  }
}

/** Reads the client's `host_id` and login `session` from meta.db. */
export function readClientMeta(): { hostId?: string; loggedIn: boolean } {
  const map = readMetaKeys(["host_id", "session"]);
  return { hostId: map.get("host_id"), loggedIn: Boolean(map.get("session")) };
}

/**
 * The client's sync-server session token, or null when it is not logged in.
 *
 * A credential for the owner's account: it is used server-side to ask the
 * sync server who the owner is, and must never be logged or sent to a browser.
 */
export function readClientSession(): string | null {
  return readMetaKeys(["session"]).get("session") || null;
}
