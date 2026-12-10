import { AtuinCli } from "./atuin-cli";
import { findAtuinBin, managedBinPath, resolveTarget } from "./atuin-binary";
import { historyAvailable, readClientMeta } from "../db/history";
import { getServerDb } from "../db";
import { describeLocation } from "../lib/server-db-location";
import { envConfig } from "../env-config";

export type CheckStatus = "ok" | "warn" | "fail";

export interface Check {
  id: string;
  label: string;
  status: CheckStatus;
  detail: string;
  /** Present when the dashboard can fix this itself. */
  remedy?: "install-atuin" | "login";
}

export interface DoctorReport {
  /** False when something required is missing; the UI blocks on this. */
  healthy: boolean;
  profile: string;
  checks: Check[];
}

/**
 * Environment self-check.
 *
 * The dashboard depends on things it does not own -- the atuin binary, the
 * client's databases, a login session -- and each can be absent independently.
 * Reporting them individually turns "it's broken" into a specific next action.
 */
export class Doctor {
  static async run(): Promise<DoctorReport> {
    const checks: Check[] = [];

    // ── atuin binary ────────────────────────────────────────────────────────
    const bin = await findAtuinBin();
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
    return { healthy, profile: envConfig.PROFILE, checks };
  }
}
