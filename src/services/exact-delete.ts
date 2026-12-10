import { AtuinCli } from "./atuin-cli";
import { HistoryStore } from "../stores/history-store";

/** What deleting one command exactly would touch. */
export interface ExactScope {
  /** Live entries whose command is exactly this text. */
  matched: number;
  /** Live entries a prefix delete would also take: longer commands that start
   *  with this text. Any at all and the delete is refused. */
  overmatches: number;
}

/** The outcome for one command of a batch. */
export interface ExactDeleteResult {
  command: string;
  ok: boolean;
  message?: string;
}

/**
 * Deleting commands by their exact text, through the atuin CLI.
 *
 * One implementation for every caller (History's batch delete, the secret
 * scanner) so the scope a preview reports and the scope a delete checks come
 * from the same function. atuin deletes by query, never by row: each command
 * goes as a global prefix delete, refused whenever a longer command shares the
 * prefix, because that delete would remove commands nobody previewed.
 */
export class ExactDelete {
  /**
   * The scope of deleting `command`, from the database.
   *
   * SQLite rather than two CLI searches: for a long multi-line command the
   * CLI form passes the whole text as a prefix query and scans every row —
   * roughly 300ms each, twice — which is what made a 5,000-command purge take
   * half an hour. The database answers the same questions against the same
   * rows.
   */
  static async scope(command: string): Promise<ExactScope> {
    const [matched, overmatches] = await Promise.all([
      HistoryStore.occurrencesOf(command),
      HistoryStore.overmatchesFor(command),
    ]);
    return { matched, overmatches };
  }

  /**
   * Deletes each command, sequentially, re-checking its scope immediately
   * before.
   *
   * Sequential rather than parallel: each delete appends to the record store,
   * and concurrent writers would contend on the same sqlite file.
   *
   * `removedRows` counts entries, not commands accepted: one command can match
   * many entries, and counting successful requests understated the damage.
   */
  static async run(
    commands: readonly string[]
  ): Promise<{ results: ExactDeleteResult[]; removedRows: number }> {
    const results: ExactDeleteResult[] = [];
    let removedRows = 0;

    for (const command of commands) {
      let scope: ExactScope;
      try {
        scope = await this.scope(command);
      } catch (err) {
        results.push({
          command,
          ok: false,
          message: `Skipped: could not establish scope. ${
            err instanceof Error ? err.message : ""
          }`.trim(),
        });
        continue;
      }

      if (scope.overmatches > 0) {
        // Same refusal as the single-delete path: a prefix delete would take
        // longer commands that were never previewed.
        results.push({
          command,
          ok: false,
          message: `Refusing: ${scope.overmatches} longer command(s) share this prefix.`,
        });
        continue;
      }

      const res = await AtuinCli.deleteMatching({
        query: command,
        searchMode: "prefix",
        filterMode: "global",
      });
      if (res.ok) removedRows += scope.matched;
      results.push({
        command,
        ok: res.ok,
        message: res.ok ? undefined : (res.stderr || "").trim(),
      });
    }

    return { results, removedRows };
  }
}
