import { and, isNull, sql } from "drizzle-orm";
import { AtuinCli } from "./atuin-cli";
import { getHistoryDb } from "../db/history";
import { clientHistory } from "../db/history-schema";
import type { HistoryDb } from "../stores/history-query";

/** What deleting one command through atuin's prefix delete would touch. */
export interface ExactScope {
  /** Live entries whose command is exactly this text (byte for byte). */
  matched: number;
  /**
   * Live entries the CLI's prefix delete would also remove that are *not*
   * exactly this text: longer commands, case variants ("GIT" for "git"), and
   * anything the query's wildcards reach. Any at all and the delete is refused.
   */
  overmatches: number;
}

/** The outcome for one command of a batch. */
export interface ExactDeleteResult {
  command: string;
  ok: boolean;
  /**
   * Entries removed: the scope checked immediately before the delete. 0 unless
   * ok (see `outcomeUnknown` for a failure that may still have removed some),
   * and 0 when atuin found nothing left to delete.
   */
  removed: number;
  message?: string;
  /**
   * Skipped because the scope moved after it was confirmed (only possible
   * with `expected`): a fresh preview, not a retry, is the remedy.
   */
  scopeChanged?: boolean;
  /**
   * The CLI ran, or may have run, and failed: some entries may be gone even
   * though `removed` is 0. `message` gives how many matching entries are
   * present now, when that could be read, beside how many were counted. A fresh preview, not a retry, is the remedy.
   */
  outcomeUnknown?: boolean;
}

/**
 * The LIKE pattern atuin's prefix search builds for `query`.
 *
 * Upstream (atuinsh/atuin@b70da94a, crates/atuin-client/src/database.rs,
 * `search`): `DbSearchMode::Prefix => sql.and_where_like_left("command",
 * query.replace('*', "%"))`, and sql-builder 3.1.1's `and_where_like_left`
 * emits `command LIKE '<mask>%'`, escaping only `'`. So the CLI's prefix
 * delete is a plain SQLite LIKE with no ESCAPE clause, which means:
 * - ASCII case-insensitive: `git` also deletes `GIT` and `Git status`;
 * - `_` matches any one character, `%` any run, and `*` is turned into `%`.
 * The rest of that query, in global filter mode, is `deleted_at is null`.
 */
export function atuinPrefixPattern(query: string): string {
  return `${query.replaceAll("*", "%")}%`;
}

/**
 * Deleting commands by their exact text, through the atuin CLI.
 *
 * One implementation for every caller (History's batch delete, the secret
 * scanner) so the scope a preview reports and the scope a delete checks come
 * from the same function. atuin deletes by query, never by row: each command
 * goes as a global prefix delete, refused whenever that delete would reach
 * anything other than the exact command.
 */
export class ExactDelete {
  /**
   * The scope of deleting `command`, from the database.
   *
   * Runs the CLI's own predicate — the same LIKE pattern, unescaped, against
   * the same history.db — rather than an approximation of it. An earlier
   * guard used `command = ?` plus `LIKE command || '_%'`, which is narrower
   * than the CLI: a same-length case variant (`GIT` for `git`) or a row only
   * the command's own `_`, `%` or `*` reached passed the guard and was then
   * deleted unpreviewed on every synced machine. Exact equality here is
   * SQLite's binary `=`, so a case variant is counted as an overmatch: the
   * check fails closed.
   *
   * SQL rather than a CLI search: for a long multi-line command the CLI form
   * passes the whole text as a prefix query and scans every row, roughly
   * 300ms a time, which made a 5,000-command purge take half an hour.
   */
  static async scope(command: string, db: HistoryDb = getHistoryDb()): Promise<ExactScope> {
    const [row] = await db
      .select({
        matched: sql<number>`coalesce(sum(${clientHistory.command} = ${command}), 0)`,
        overmatches: sql<number>`coalesce(sum(${clientHistory.command} <> ${command}), 0)`,
      })
      .from(clientHistory)
      .where(
        and(
          isNull(clientHistory.deletedAt),
          sql`${clientHistory.command} LIKE ${atuinPrefixPattern(command)}`
        )
      );
    return { matched: row?.matched ?? 0, overmatches: row?.overmatches ?? 0 };
  }

  /**
   * Deletes each command, sequentially, re-checking its scope immediately
   * before.
   *
   * Sequential rather than parallel: each delete appends to the record store,
   * and concurrent writers would contend on the same sqlite file.
   *
   * `expected` (command → confirmed entry count) refuses a command whose
   * scope moved since the operator confirmed it. Later commands in a batch
   * are checked when their turn comes, not up front, so growth while earlier
   * ones are deleting is caught too.
   *
   * Never throws. A failure on one command is recorded and the batch goes on,
   * so the results always account for every delete that did complete — the
   * caller writes them to the audit log, and losing completed deletions from
   * it would misstate what was removed from every synced machine.
   *
   * Residual race, inherent to deleting through atuin's CLI: the final scope
   * check and the CLI's own LIKE delete are separate statements in separate
   * processes. An entry matching the command that lands in between — typed in
   * a shell on this machine, or written by `atuin sync` or the daemon — is
   * deleted without having been counted. The window is not only the CLI's
   * first query: `atuin search --delete` repeats its search after every
   * deletion pass until one comes back empty (atuin v18.25.1,
   * crates/atuin/src/command/client/search.rs, the `while !entries.is_empty()`
   * loop), so a match arriving while the confirmed rows are being deleted is
   * swept up by the next pass. The window therefore lasts until the CLI exits,
   * typically well under a second, and `removed` reports the rows this check
   * counted, not any picked up that way. atuin offers no delete-by-id or
   * compare-and-delete to close it, so it is narrowed (scope re-read per
   * command, right before its delete), not eliminated.
   */
  static async run(
    commands: readonly string[],
    options: { expected?: ReadonlyMap<string, number>; db?: HistoryDb } = {}
  ): Promise<{ results: ExactDeleteResult[]; removedRows: number }> {
    const results: ExactDeleteResult[] = [];
    let removedRows = 0;

    for (const command of commands) {
      let scope: ExactScope;
      try {
        scope = await this.scope(command, options.db);
      } catch (err) {
        results.push({
          command,
          ok: false,
          removed: 0,
          message: `Skipped: could not establish scope. ${
            err instanceof Error ? err.message : ""
          }`.trim(),
        });
        continue;
      }

      if (scope.overmatches > 0) {
        results.push({
          command,
          ok: false,
          removed: 0,
          // A confirmed command was deletable when confirmed, so an
          // overmatch now is drift since then, not a standing refusal.
          scopeChanged: options.expected?.has(command) || undefined,
          message:
            `Refusing: atuin's prefix delete would also remove ${scope.overmatches} ` +
            `other entr${scope.overmatches === 1 ? "y" : "ies"} (longer commands, case ` +
            `variants or wildcard matches).`,
        });
        continue;
      }

      const confirmed = options.expected?.get(command);
      if (confirmed !== undefined && confirmed !== scope.matched) {
        results.push({
          command,
          ok: false,
          removed: 0,
          scopeChanged: true,
          message: `Skipped: ${scope.matched} entries now, ${confirmed} when confirmed. Preview again.`,
        });
        continue;
      }

      if (scope.matched === 0) {
        // Already gone. Running the CLI would delete nothing that was
        // checked, and possibly something that arrived since.
        results.push({ command, ok: true, removed: 0 });
        continue;
      }

      try {
        const res = await AtuinCli.deleteMatching({
          query: command,
          searchMode: "prefix",
          filterMode: "global",
        });
        // atuin finding nothing is still `ok` (retrying is safe), but the rows
        // the scope check counted went some other way — deleted on another
        // machine and synced in between. Counting them here would put
        // removals in the audit log and the response that this call never made.
        if (res.ok) {
          const removed = res.nothingMatched ? 0 : scope.matched;
          removedRows += removed;
          results.push({
            command,
            ok: true,
            removed,
            message: res.nothingMatched ? "Already gone: atuin found nothing to delete." : undefined,
          });
        } else {
          // Not "nothing removed": atuin repeats its delete passes until one
          // finds nothing (see above), and a timeout, kill or late non-zero
          // exit can land after a pass has finished, on every synced machine.
          results.push(
            await this.unknownOutcome(
              command,
              scope.matched,
              (res.stderr || "").trim() || `atuin exited ${res.exitCode}.`,
              options.db
            )
          );
        }
      } catch (err) {
        // deleteMatching is written not to throw; if it ever does, the CLI
        // may or may not have run. Same uncertainty as a failed run, and the
        // batch continues so the deletions already done stay in the results.
        results.push(
          await this.unknownOutcome(
            command,
            scope.matched,
            `The delete raised ${err instanceof Error ? err.message : String(err)}`,
            options.db
          )
        );
      }
    }

    return { results, removedRows };
  }

  /**
   * The result for a delete whose CLI run failed or may have run.
   *
   * Nothing is counted as removed: a drop in the count since the scope check
   * could as well be a deletion synced in from another machine. The two
   * observations are stated side by side instead, without claiming the
   * entries now present are the ones counted (new matching history may have
   * arrived meanwhile), so the response and the audit log say what is known
   * rather than "nothing was deleted".
   */
  private static async unknownOutcome(
    command: string,
    checked: number,
    reason: string,
    db: HistoryDb | undefined
  ): Promise<ExactDeleteResult> {
    let left: string;
    try {
      const now = await this.scope(command, db);
      left = `${now.matched} matching ${now.matched === 1 ? "entry is" : "entries are"} present now; ${checked} ${checked === 1 ? "was" : "were"} counted before the delete.`;
    } catch {
      left = `Could not re-read how many matching entries are present now; ${checked} ${checked === 1 ? "was" : "were"} counted before the delete.`;
    }
    return {
      command,
      ok: false,
      removed: 0,
      outcomeUnknown: true,
      message: `Outcome unknown: atuin may have deleted some entries before failing; ${left} Preview again before retrying. ${reason}`,
    };
  }
}
