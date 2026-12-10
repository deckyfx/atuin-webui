import { and, count, inArray, isNull, sql } from "drizzle-orm";
import { getHistoryDb } from "../db/history";
import { clientHistory } from "../db/history-schema";
import { findSecrets, SECRET_PATTERNS } from "../lib/secrets";
import { redactCommand } from "./audit-store";
import { ExactDelete, type ExactScope } from "../services/exact-delete";
import type { HistoryDb } from "./history-query";

/**
 * One distinct command that holds a credential.
 *
 * Carries no raw command text. The browser gets the masked form for display
 * and an opaque id to name the command back to the server; the server resolves
 * the id to the text itself. Even a masked-then-unmasked round trip through
 * the client would put the secret on the wire and in the page's memory.
 */
export interface SecretFinding {
  /** The id of one history entry holding this command. */
  id: string;
  /** Command text with every recognised credential replaced. */
  masked: string;
  /** Live history entries with exactly this command. */
  occurrences: number;
  /** Distinct atuin hostnames it was run on. */
  hosts: number;
  /** Most recent run, epoch milliseconds. */
  lastUsed: number;
  /** Every pattern that matched, in upstream order. */
  patterns: string[];
}

/** Findings under the first pattern each matched, so every command is listed once. */
export interface SecretGroup {
  pattern: string;
  /** Distinct commands in this group. */
  commands: number;
  /** History entries those commands account for. */
  occurrences: number;
  findings: SecretFinding[];
}

export interface SecretScan {
  /** Distinct live commands examined. */
  scannedCommands: number;
  /** Distinct commands holding a credential, before any cap. */
  findingCount: number;
  /** True when more findings exist than were returned. */
  truncated: boolean;
  groups: SecretGroup[];
}

/** What deleting a selection of findings would do. */
export interface SecretPreview {
  /** Entries that will be removed: deletable commands only. */
  total: number;
  /** Commands that will be deleted. */
  deletable: number;
  items: Array<{
    id: string;
    masked: string;
    matched: number;
    /** Longer commands sharing the prefix; any and this command is refused. */
    overmatches: number;
    /**
     * Set when the command's scope could not be counted, so it is refused
     * whatever `matched` and `overmatches` say (both 0). A fixed sentence,
     * never the database's error, which carries the command text.
     */
    refusal?: string;
  }>;
  /** Ids that no longer name a live command holding a credential. */
  missing: string[];
  /**
   * Opaque digest of which commands are deletable and at what count, returned
   * with the confirmation so the delete runs only on the scope shown.
   */
  fingerprint: string;
}

/**
 * Digest of a preview's per-command outcome: deletable with its count, or
 * blocked.
 *
 * The totals alone are not enough to bind a confirmation: if A was deletable
 * and B blocked at preview, and sync swaps that before the confirm, both
 * totals still match and B — shown as skipped — would be deleted. Built from
 * ids and counts only, never command text: a hash of a short password is a
 * guessable copy of it.
 */
function previewFingerprint(items: SecretPreview["items"]): string {
  const outcome = items
    .map((i) => [i.id, i.overmatches === 0 && i.refusal === undefined ? i.matched : -1] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return new Bun.CryptoHasher("sha256").update(JSON.stringify(outcome)).digest("hex");
}


/** Upper bound on findings returned by a scan; the UI lists them all. */
const MAX_FINDINGS = 2000;

/** Pattern order, for grouping findings in the order upstream declares them. */
const PATTERN_ORDER = new Map(SECRET_PATTERNS.map((p, i) => [p.name, i]));

/**
 * Finds credentials in the client's history and deletes the commands that
 * hold them.
 *
 * Read-only against history.db, like every other store: deletion goes through
 * {@link ExactDelete}, the same path History's batch delete uses.
 */
export class SecretStore {
  /**
   * Scans every distinct live command.
   *
   * Grouped in SQL first: a history is mostly repeats, and testing each
   * distinct command once is several times less regex work than testing every
   * row. Each pattern's literal prefilter then rejects most commands without
   * running its regex at all.
   */
  static async scan(db: HistoryDb = getHistoryDb(), limit = MAX_FINDINGS): Promise<SecretScan> {
    const rows = await db
      .select({
        id: sql<string>`min(${clientHistory.id})`,
        command: clientHistory.command,
        occurrences: count(),
        hosts: sql<number>`count(distinct ${clientHistory.hostname})`,
        // Integer division in SQL: the nanosecond value is past 2^53 and would
        // arrive in JS already rounded.
        lastUsed: sql<number>`max(${clientHistory.timestamp}) / 1000000`,
      })
      .from(clientHistory)
      .where(isNull(clientHistory.deletedAt))
      .groupBy(clientHistory.command);

    const findings: SecretFinding[] = [];
    for (const row of rows) {
      const matches = findSecrets(row.command);
      if (matches.length === 0) continue;
      findings.push({
        id: row.id,
        masked: redactCommand(row.command),
        occurrences: row.occurrences,
        hosts: row.hosts,
        lastUsed: row.lastUsed,
        patterns: [...new Set(matches.map((m) => m.pattern))].sort(
          (a, b) => (PATTERN_ORDER.get(a) ?? 0) - (PATTERN_ORDER.get(b) ?? 0)
        ),
      });
    }

    // Most-repeated first: those are where a leaked credential is most
    // widely copied, and the cap should cut the long tail rather than them.
    findings.sort((a, b) => b.occurrences - a.occurrences || b.lastUsed - a.lastUsed);
    const kept = findings.slice(0, limit);

    const groups = new Map<string, SecretGroup>();
    for (const f of kept) {
      const pattern = f.patterns[0] ?? "Unknown";
      const group = groups.get(pattern) ?? { pattern, commands: 0, occurrences: 0, findings: [] };
      group.commands += 1;
      group.occurrences += f.occurrences;
      group.findings.push(f);
      groups.set(pattern, group);
    }

    return {
      scannedCommands: rows.length,
      findingCount: findings.length,
      truncated: findings.length > kept.length,
      groups: [...groups.values()].sort((a, b) => b.occurrences - a.occurrences),
    };
  }

  /**
   * Resolves opaque ids to the commands they name.
   *
   * An id resolves only if its entry is live *and* its command still holds a
   * credential. These ids exist to delete secrets; accepting any id would make
   * this a general delete-by-id path that skipped the scanner's own scope.
   * Duplicate commands collapse to one, so the same text is never deleted or
   * counted twice.
   */
  static async resolve(
    ids: readonly string[],
    db: HistoryDb = getHistoryDb()
  ): Promise<{ found: Array<{ id: string; command: string }>; missing: string[] }> {
    const unique = [...new Set(ids)];
    const rows = await db
      .select({ id: clientHistory.id, command: clientHistory.command })
      .from(clientHistory)
      .where(and(isNull(clientHistory.deletedAt), inArray(clientHistory.id, unique)));
    const byId = new Map(rows.map((r) => [r.id, r.command]));

    const found: Array<{ id: string; command: string }> = [];
    const missing: string[] = [];
    const seen = new Set<string>();
    for (const id of unique) {
      const command = byId.get(id);
      if (command === undefined || findSecrets(command).length === 0) {
        missing.push(id);
        continue;
      }
      if (seen.has(command)) continue;
      seen.add(command);
      found.push({ id, command });
    }
    return { found, missing };
  }

  /**
   * The scope of deleting the commands behind `ids`.
   *
   * Uses {@link ExactDelete.scope}, the check {@link ExactDelete.run} repeats
   * per command at delete time, so the preview and the delete agree on what
   * each command covers. `deletable` carries the raw commands, with their
   * counts and masked forms, for the delete route only; it is never sent to
   * the browser.
   *
   * A copy written after this preview is caught: the delete route recomputes
   * the preview against the confirmed fingerprint, and run() re-reads each
   * command's count right before its own CLI call, skipping any that grew.
   * One written after that last read and before atuin exits is deleted
   * uncounted; atuin deletes by query, not by row, so that window can only be
   * narrowed. See the residual race on {@link ExactDelete.run}.
   */
  static async preview(
    ids: readonly string[],
    db: HistoryDb = getHistoryDb()
  ): Promise<{
    preview: SecretPreview;
    deletable: Array<{ command: string; masked: string; matched: number }>;
  }> {
    const { found, missing } = await this.resolve(ids, db);
    const items: SecretPreview["items"] = [];
    const deletable: Array<{ command: string; masked: string; matched: number }> = [];
    let total = 0;

    // Sequential, matching the delete: each count is a full table scan (see
    // MAX_COMMAND_BATCH), and parallel reads of one sqlite file gain nothing.
    for (const { id, command } of found) {
      // redactCommand cuts at or before the first span findSecrets reports
      // for this same text and keeps nothing after it, so nothing resolve()
      // matched on can survive into the masked form.
      const masked = redactCommand(command);
      let scope: ExactScope;
      try {
        scope = await ExactDelete.scope(command, db);
      } catch {
        // One command whose reach cannot be counted (past SQLite's LIKE
        // pattern limit, say) is refused on its own rather than failing the
        // whole preview: it never reaches `deletable`, so nothing unscoped is
        // deleted. The error is dropped, not passed on: its message carries
        // the bound parameters, the raw command among them.
        items.push({
          id,
          masked,
          matched: 0,
          overmatches: 0,
          refusal:
            "Could not count what atuin's prefix delete would remove for this command " +
            "(it may be too long for SQLite to match), so it cannot be deleted here.",
        });
        continue;
      }
      if (scope.matched === 0 && scope.overmatches === 0) {
        // Live when resolved, gone by the count (a sync removed the last
        // copy in between): reported like any other vanished id, so the page
        // does not offer to confirm a delete of zero entries.
        missing.push(id);
        continue;
      }
      items.push({ id, masked, matched: scope.matched, overmatches: scope.overmatches });
      if (scope.overmatches === 0) {
        total += scope.matched;
        deletable.push({ command, masked, matched: scope.matched });
      }
    }

    return {
      preview: {
        total,
        deletable: deletable.length,
        items,
        missing,
        fingerprint: previewFingerprint(items),
      },
      deletable,
    };
  }
}
