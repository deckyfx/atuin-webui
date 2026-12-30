import { AtuinCli, atuinChildEnv } from "./atuin-cli";
import { binaryVersion, defaultAtuinVersion, findAtuinBin, managedBinPath, resolveTarget, type BinSource } from "./atuin-binary";
import { latestAtuinRelease, syncServerVersion } from "./atuin-versions";
import { clientKeyId } from "./atuin-key";
import { compareVersions } from "../lib/semver";
import { historyAvailable, readClientMeta } from "../db/history";
import { getServerDb } from "../db";
import { describeLocation } from "../lib/server-db-location";
import { envConfig } from "../env-config";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";

export type CheckStatus = "ok" | "warn" | "fail";

export interface Check {
  id: string;
  label: string;
  status: CheckStatus;
  detail: string;
  /** Present when the dashboard can fix this itself. */
  remedy?: "install-atuin" | "login";
}

/** The atuin versions in play, and the client key's public ID. */
export interface AtuinVersions {
  /** The dashboard's client: what runs, where it came from. */
  client: {
    /** `binaryVersion` of the binary in use; null when absent or unreadable. */
    installed: string | null;
    source: BinSource;
    /** ATUIN_VERSION: the floor a managed client is raised to at startup. */
    floor: string;
    /** Newest release on GitHub; null when unknown. */
    latest: string | null;
    /** The latest release is newer than the installed one. */
    newerAvailable: boolean;
    /** Whether Doctor may offer "Update to {latest}": newer, and the binary is managed. */
    updatable: boolean;
  };
  /** The sync server's version; null when unknown. */
  server: string | null;
  /**
   * The client is older than the server. Informational: records a newer
   * client wrote may be unreadable to this one, which atuin reports as a
   * wrong key.
   */
  clientBehindServer: boolean;
  /** PASERK `k4.lid.…` ID of the client's key; null when there is none. */
  keyId: string | null;
}

export interface DoctorReport {
  /** False when something required is missing; the UI blocks on this. */
  healthy: boolean;
  profile: string;
  checks: Check[];
  atuin: AtuinVersions;
}

/** `a` is strictly older than `b`; false when either is unknown. */
function olderThan(a: string | null, b: string | null): boolean {
  return a !== null && b !== null && compareVersions(a, b) < 0;
}

/**
 * Gathers {@link AtuinVersions}. The two network lookups run in parallel and
 * each settles to null on its own failure, so neither can fail Doctor.
 */
export async function atuinVersions(bin?: Awaited<ReturnType<typeof findAtuinBin>>): Promise<AtuinVersions> {
  const resolved = bin ?? (await findAtuinBin());
  const [installed, latest, server, keyId] = await Promise.all([
    resolved.source === "missing" ? Promise.resolve(null) : binaryVersion(resolved.path),
    latestAtuinRelease(),
    syncServerVersion(),
    clientKeyId(),
  ]);
  const newerAvailable = olderThan(installed, latest);
  return {
    client: {
      installed,
      source: resolved.source,
      floor: defaultAtuinVersion(),
      latest,
      newerAvailable,
      updatable: resolved.source === "managed" && newerAvailable,
    },
    server,
    clientBehindServer: olderThan(installed, server),
    keyId,
  };
}

/**
 * Environment self-check.
 *
 * The dashboard depends on things it does not own -- the atuin binary, the
 * client's databases, a login session -- and each can be absent independently.
 * Reporting them individually turns "it's broken" into a specific next action.
 */
/**
 * `$HOME/.atuin/data` when it is not the configured data folder: atuin
 * prefers that folder whenever it exists, ignoring the one the dashboard
 * points it at (it says "… is ignored, because … exists"). It appears when
 * atuin is run in the dashboard's home without the dashboard's settings.
 */
export function shadowingDataDir(
  home = Bun.env.HOME,
  configured = envConfig.CLIENT_DATA_DIR,
  explicitDataDir = configuredDataDir(),
  configDir = envConfig.CLIENT_CONFIG_DIR,
  // What atuin itself expands config.toml's variables against.
  env: Record<string, string | undefined> = atuinChildEnv({ configuredDb: true })
): DataDirShadow | null {
  // What atuin uses: a `data_dir` set in config.toml first, then the home
  // folder's when it exists, then the one the dashboard points it at.
  let used: DataDirShadow | null = null;
  if (explicitDataDir !== null) {
    // `$VAR` and `${VAR}` expand as atuin expands them (an unset one stays as written), then `~/`.
    const expanded = explicitDataDir.replace(
      /\$\{([A-Za-z_]\w*)\}|\$([A-Za-z_]\w*)/g,
      (written, braced: string | undefined, bare: string | undefined) => env[braced ?? bare ?? ""] ?? written
    );
    const path = home && expanded.startsWith("~/") ? join(home, expanded.slice(2)) : expanded;
    // A relative one is relative to the folder holding config.toml, as atuin reads it.
    used = { path: resolve(configDir, path), source: "config" };
  } else if (home && existsSync(join(home, ".atuin", "data"))) {
    used = { path: join(home, ".atuin", "data"), source: "home" };
  }
  if (!used) return null;
  // The same folder by another path (a symlink to the configured one) is
  // not a second store.
  return canonical(used.path) === canonical(configured) ? null : used;
}

/** The data folder atuin uses instead of the configured one, and why. */
export interface DataDirShadow {
  path: string;
  /** `config`: config.toml's data_dir names it; `home`: $HOME/.atuin/data exists. */
  source: "config" | "home";
}

/**
 * The `data_dir` the client's config.toml sets, or null when it sets none
 * (or there is no readable, valid config.toml).
 */
export function configuredDataDir(configDir = envConfig.CLIENT_CONFIG_DIR): string | null {
  try {
    const value = (Bun.TOML.parse(readFileSync(join(configDir, "config.toml"), "utf8")) as Record<string, unknown>).data_dir;
    return typeof value === "string" && value.trim() ? value.trim() : null;
  } catch {
    return null;
  }
}

/** `path` with symlinks resolved, or only normalised when it cannot be (missing). */
function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

export class Doctor {
  static async run(): Promise<DoctorReport> {
    const checks: Check[] = [];

    // ── atuin binary ────────────────────────────────────────────────────────
    const bin = await findAtuinBin();
    // Started now, awaited last: two of these are network calls.
    const versions = atuinVersions(bin);
    const version = await AtuinCli.version();
    if (version) {
      checks.push({
        id: "atuin-binary",
        label: "atuin binary",
        status: "ok",
        detail:
          bin.source === "managed"
            ? `${version} — downloaded by the dashboard: ${bin.path}`
            : bin.source === "env"
              ? `${version} — from ATUIN_BIN: ${bin.path}`
              : `${version} — system install: ${bin.path}`,
      });
    } else {
      const target = resolveTarget();
      checks.push({
        id: "atuin-binary",
        label: "atuin binary",
        status: "fail",
        detail: target
          ? `Not found. The dashboard shells out to it for every mutation. It can be downloaded to ${managedBinPath()}.`
          : `Not found, and no release exists for ${process.platform}/${process.arch}. Install it and set ATUIN_BIN.`,
        remedy: target ? "install-atuin" : undefined,
      });
    }

    // ── client history database ─────────────────────────────────────────────
    const hasHistory = historyAvailable();
    checks.push({
      id: "history-db",
      label: "Client history database",
      status: hasHistory ? "ok" : "fail",
      detail: hasHistory
        ? envConfig.HISTORY_DB_PATH
        : `Not readable at ${envConfig.HISTORY_DB_PATH}. It appears after the client logs in and syncs.`,
    });

    // ── login session ───────────────────────────────────────────────────────
    const meta = readClientMeta();
    checks.push({
      id: "session",
      label: "Sync login",
      status: meta.loggedIn ? "ok" : "fail",
      detail: meta.loggedIn
        ? `Logged in — host_id ${meta.hostId ?? "unknown"}`
        : "No session token in meta.db. Log in to pull history from the sync server.",
      remedy: meta.loggedIn ? undefined : "login",
    });

    // ── a newer atuin layout hiding the configured data ─────────────────────
    const shadow = shadowingDataDir();
    if (shadow) {
      checks.push({
        id: "data-dir-shadow",
        label: "atuin data folder",
        status: "fail",
        detail:
          shadow.source === "home"
            ? `${shadow.path} exists, and atuin uses it instead of ${envConfig.CLIENT_DATA_DIR}: sync, the key, and the ` +
              "records deletes write for your other machines live there, while the dashboard reads and deletes from " +
              "the configured history. Something ran atuin here without the " +
              "dashboard's settings. Move that folder aside (it is usually empty) and restart the dashboard."
            : `config.toml sets data_dir to ${shadow.path}, so atuin uses it instead of ${envConfig.CLIENT_DATA_DIR}: ` +
              "sync, the key, and the records deletes write for your other machines live there, while the dashboard " +
              "reads and deletes from the configured history. Remove data_dir " +
              "from config.toml, or point the dashboard's data folder at it.",
      });
    }

    // ── dashboard's own database ────────────────────────────────────────────
    let appDbOk = true;
    let appDbDetail = envConfig.APP_DB_PATH;
    try {
      const { AuditStore } = await import("../stores/audit-store");
      // Probes the table the app actually needs: an openable file whose
      // migrations never ran is not a working database.
      await AuditStore.recent(1);
    } catch (err) {
      appDbOk = false;
      const { Migrator } = await import("../db/migrator");
      // The migration error, when there is one: it names the cause, where the
      // table probe only reports the symptom ("no such table").
      const cause = Migrator.lastError ?? (err instanceof Error ? err.message : String(err));
      appDbDetail = `${envConfig.APP_DB_PATH} — ${cause}`;
    }
    checks.push({
      id: "app-db",
      label: "Dashboard database",
      status: appDbOk ? "ok" : "fail",
      detail: appDbDetail,
    });

    // ── sync-server database (optional) ─────────────────────────────────────
    // Three distinct states. "Located but cannot be opened" used to read as
    // "not configured", which sent the operator looking for a missing setting
    // when the actual fault was a path or a permission.
    const location = envConfig.SERVER_DB_LOCATION;
    let serverDbDetail = describeLocation(location);
    // "unreadable" is a fault in something the operator set up, so it fails;
    // "none" and "unsupported" are informational.
    let serverDbStatus: CheckStatus = location.kind === "unreadable" ? "fail" : "warn";
    if (location.kind === "sqlite") {
      try {
        getServerDb();
        serverDbStatus = "ok";
      } catch (err) {
        serverDbStatus = "fail";
        serverDbDetail = err instanceof Error ? err.message : String(err);
      }
    }
    checks.push({
      id: "server-db",
      label: "Sync-server database",
      // A located database that will not open is a fault, not an absence:
      // the operator asked for the admin pages and is not getting them.
      // It still does not block the client-side pages (see `healthy` below).
      status: serverDbStatus,
      detail: serverDbDetail,
    });

    // A warn is informational; only a fail blocks. The server database is
    // optional, so its failure is reported but never locks the operator out
    // of the client-side pages, which do not depend on it.
    const healthy = !checks.some((c) => c.status === "fail" && c.id !== "server-db");
    return { healthy, profile: envConfig.PROFILE, checks, atuin: await versions };
  }
}
