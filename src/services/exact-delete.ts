import { and, count, eq, isNull, sql, type SQL } from "drizzle-orm";
import { AtuinCli, type SearchRule } from "./atuin-cli";
import { maskSecrets } from "../lib/secrets";
import { getHistoryDb } from "../db/history";
import { clientHistory } from "../db/history-schema";
import type { HistoryDb } from "../stores/history-query";

/**
 * Text bound for a response or the audit log about `command`, with the
 * command's own text replaced and the rest masked: the command is often the
 * very credential being cleaned up, and atuin's or a library's messages can
 * repeat it.
 */
function safeText(text: string, command: string): string {
  return maskSecrets(command ? text.split(command).join("<command>") : text);
}

/**
 * An error's text, safe as {@link safeText} is. A SQLite error's message
 * includes the statement's bound values, so only its code is kept.
 */
function reasonOf(err: unknown, command: string): string {
  if (err instanceof Error && err.name === "SQLiteError") {
    const code = (err as Error & { code?: unknown }).code;
    return `Database error${typeof code === "string" ? ` ${code}` : ""}.`;
  }
  return safeText(err instanceof Error ? err.message : String(err), command);
}

/**
 * Most commands one preview or delete may name, on the Secrets page and the
 * History page's batch delete alike, and so the most any endpoint hands out
 * for one round of a purge.
 *
 * Each command's scope is a LIKE query no index can serve, so it reads the
 * whole history table, and a confirmed delete repeats that per command at
 * least twice more (the route's re-preview, run()'s final check). Measured at
 * ~6.6ms a command on a 16,700-row history.db and ~47ms on a 200,000-row
 * one: 100 commands keep one preview pass to about 0.7s and 5s, where 500
 * took 3.3s and 24s. A larger cleanup takes several rounds; the pages say so
 * at selection time.
 */
export const MAX_COMMAND_BATCH = 100;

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
/** One of a verb's separator forms (ExactDelete.joinedForms). */
export interface JoinedForm {
  command: string;
  /** Live entries of exactly this command. */
  rows: number;
  /** Which entries (copiesFingerprint): a delete is held to these. */
  copies: string;
  /** Its own delete would reach a command that is not one of the verb's forms: it stays. */
  blocked: boolean;
}

/** What ends a command's first word in a shell, when it follows the word directly. */
const WORD_ENDS = [";", "|", "&", "<", ">", ")", "\n", "\t", "\r"];

/**
 * Commands that are `verb` itself followed straight away by a separator
 * (WORD_ENDS): `verb;`, `verb|x`, `verb>out`. Compared byte for byte, in
 * characters as SQLite counts them (code points).
 */
function joinedTo(verb: string): SQL {
  const length = Array.from(verb).length;
  return sql`(substr(${clientHistory.command}, 1, ${length}) = ${verb} and substr(${clientHistory.command}, ${length + 1}, 1) in (${sql.join(
    WORD_ENDS.map((c) => sql`${c}`),
    sql`, `
  )}))`;
}

/**
 * The longest LIKE pattern SQLite accepts, in bytes (SQLITE_MAX_LIKE_PATTERN_LENGTH,
 * 50,000 by default): beyond it the statement fails with "LIKE or GLOB pattern
 * too complex".
 */
const LIKE_PATTERN_MAX_BYTES = 50_000;
const utf8 = new TextEncoder();

/** Whether `command` plus atuin's trailing `%` fits in one LIKE pattern. */
export function likePatternFits(command: string): boolean {
  return utf8.encode(command).length + 1 <= LIKE_PATTERN_MAX_BYTES;
}

export function atuinPrefixPattern(query: string): string {
  return `${query.replaceAll("*", "%")}%`;
}

/**
 * Which copies a set of history ids is, as one value: SHA-256 over the
 * sorted ids. A count says how many copies; this says which, so a confirmed
 * purge can tell "the copy previewed" from "a copy synced in since".
 */
export function copiesFingerprint(ids: Iterable<string>): string {
  return new Bun.CryptoHasher("sha256").update([...ids].sort().join("\0")).digest("hex");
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
   * 300ms a time, which made a 5,000-command purge take half an hour. {@link run}
   * still asks the CLI once per command it is about to delete, to confirm the
   * CLI would reach the same rows; refusals and already-gone commands are
   * settled here without one.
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
   * The scope of a whole-verb purge's second half: deleting the bare `verb`
   * (no arguments) after `verb ` with arguments is gone.
   *
   * {@link scope} of the verb, except that what `verb ` (the first half,
   * AtuinCli.deleteVerb) removes is not counted as an overmatch: by the time
   * the bare verb's own delete runs those rows are gone, and the delete
   * re-checks with {@link scope} then anyway. What is left -- `pwdx` for
   * `pwd`, `lsof` for `ls`, a case variant -- still blocks it.
   */
  static async bareVerbScope(verb: string, db: HistoryDb = getHistoryDb()): Promise<ExactScope> {
    const [row] = await db
      .select({
        matched: sql<number>`coalesce(sum(${clientHistory.command} = ${verb}), 0)`,
        // Not counted against it: the verb run straight into a separator
        // (`verb;`), which a verb purge deletes before its bare half.
        overmatches: sql<number>`coalesce(sum(${clientHistory.command} <> ${verb} and not ${joinedTo(verb)}), 0)`,
      })
      .from(clientHistory)
      .where(
        and(
          isNull(clientHistory.deletedAt),
          sql`${clientHistory.command} LIKE ${atuinPrefixPattern(verb)}`,
          sql`${clientHistory.command} NOT LIKE ${atuinPrefixPattern(`${verb} `)}`
        )
      );
    return { matched: row?.matched ?? 0, overmatches: row?.overmatches ?? 0 };
  }

  /**
   * The live commands that are `verb` run straight into a shell separator
   * -- `unlock-key;`, `ls|less`, `make>log`, the verb then a newline --
   * each with how many entries it is, which copies (copiesFingerprint), and
   * whether its own delete would reach something else. Invocations of the
   * verb that its spaced prefix (`verb `) misses, and that block its bare
   * delete (atuin's prefix `verb` takes them too) until they are gone. Byte
   * for byte: `LS;` is not `ls`'s.
   *
   * Longest first, the order they are deleted in, so a shorter one is never
   * still the start of a longer: that is why another of the verb's own forms
   * does not count against one. Anything else its prefix reaches (`LS;`
   * for `ls;`) does, and makes it `blocked`.
   */
  static async joinedForms(verb: string, db: HistoryDb = getHistoryDb()): Promise<JoinedForm[]> {
    const found = await db
      .select({ command: clientHistory.command, rows: count() })
      .from(clientHistory)
      .where(and(isNull(clientHistory.deletedAt), joinedTo(verb)))
      .groupBy(clientHistory.command)
      .orderBy(sql`length(${clientHistory.command}) desc`, clientHistory.command);
    const forms: JoinedForm[] = [];
    for (const { command, rows } of found) {
      // Too long to check as a LIKE pattern (SQLite would fail): it stays.
      if (!likePatternFits(command)) {
        forms.push({ command, rows, copies: await this.exactCopies(command, db), blocked: true });
        continue;
      }
      const [reach] = await db
        .select({ others: count() })
        .from(clientHistory)
        .where(
          and(
            isNull(clientHistory.deletedAt),
            sql`${clientHistory.command} LIKE ${atuinPrefixPattern(command)}`,
            sql`${clientHistory.command} <> ${command}`,
            sql`not ${joinedTo(verb)}`
          )
        );
      forms.push({ command, rows, copies: await this.exactCopies(command, db), blocked: (reach?.others ?? 0) > 0 });
    }
    return forms;
  }

  /**
   * {@link copiesFingerprint} of every live exact copy of `command`: what a
   * preview confirms a delete removes (a bare verb's copies).
   */
  static async exactCopies(command: string, db: HistoryDb = getHistoryDb()): Promise<string> {
    return copiesFingerprint(await this.exactIds(command, db));
  }

  /**
   * The ids of the live entries whose command is exactly `command`, byte for
   * byte: the rows {@link scope} counts as `matched`.
   */
  private static async exactIds(command: string, db: HistoryDb = getHistoryDb()): Promise<Set<string>> {
    const found = await db
      .select({ id: clientHistory.id })
      .from(clientHistory)
      .where(and(isNull(clientHistory.deletedAt), eq(clientHistory.command, command)));
    return new Set(found.map((r) => r.id));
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
   * `everyCopy` is a SQL rule over rows (a category's copyPredicate) that
   * every live exact copy must meet; checked before atuin is asked and again
   * just before the delete, so a command that stopped qualifying since it
   * was listed (the owner typed an agent-run command) is refused whole.
   * Those checks and atuin's delete are separate steps, so they narrow the
   * window without closing it; `atuinAuthor` closes it for authorship, by
   * having atuin's preview and delete (every pass of it) match only the
   * copies that rule allows. A copy recorded after the last check is then
   * left alone rather than deleted uncounted.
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
    options: {
      expected?: ReadonlyMap<string, number>;
      db?: HistoryDb;
      /**
       * {@link copiesFingerprint} of the copies each command was confirmed
       * with (a bare verb's, from its preview). Same count can still be other
       * copies (a sync tombstoned one and brought in another), so the copies
       * about to go are compared by identity right before the delete.
       */
      confirmedCopies?: ReadonlyMap<string, string>;
      /**
       * Raw SQL (a category's copyPredicate), a built condition, or one built
       * afresh at each check (History's filters: a local hour reads offsets
       * worked out over the history as it is then).
       */
      everyCopy?: string | SQL | (() => SQL);
      /**
       * What a copy breaking `everyCopy` is, for the refusal: "not
       * agent-run (typed since it was listed)" when unset, the category's.
       */
      everyCopyBroken?: string;
      /**
       * An `--author` filter for atuin's own preview and delete, matching
       * `everyCopy` (Agent-run: `$all-agent`). The dashboard's re-checks of
       * `everyCopy` cannot cover a copy recorded while atuin is deleting --
       * atuin searches again after each pass -- but atuin's filter does: a
       * person's copy typed then is outside what the delete reaches.
       */
      atuinAuthor?: string;
      /** Called with each command's outcome as soon as it is known: live progress. */
      onResult?: (result: ExactDeleteResult) => void;
      /**
       * Checked before each command: true ends the batch there, between two
       * commands, never during a delete. The results then cover only the
       * commands that were processed.
       */
      shouldStop?: () => boolean;
    } = {}
  ): Promise<{ results: ExactDeleteResult[]; removedRows: number }> {
    const results: ExactDeleteResult[] = [];
    let removedRows = 0;
    const record = (result: ExactDeleteResult) => {
      results.push(result);
      // Progress reporting must never turn into a second result for the
      // command, or keep the batch from finishing and being audited.
      try {
        options.onResult?.(result);
      } catch {
        // Ignored: the result is recorded either way.
      }
    };

    for (const command of commands) {
      if (options.shouldStop?.()) break;
      let scope: ExactScope;
      try {
        scope = await this.scope(command, options.db);
      } catch (err) {
        record({
          command,
          ok: false,
          removed: 0,
          message: `Skipped: could not establish scope. ${reasonOf(err, command)}`,
        });
        continue;
      }

      if (scope.overmatches > 0) {
        record({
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
        record({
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
        record({ command, ok: true, removed: 0 });
        continue;
      }

      if (options.everyCopy !== undefined) {
        const refusal = await this.copiesBreaking(command, options.everyCopy, options.db, options.everyCopyBroken);
        if (refusal) {
          record({ command, ok: false, removed: 0, message: refusal });
          continue;
        }
      }

      const rule: SearchRule = {
        query: command,
        searchMode: "prefix",
        filterMode: "global",
        ...(options.atuinAuthor === undefined ? {} : { author: [options.atuinAuthor] }),
      };

      // The SQL scope is only what atuin will delete if atuin searches the way
      // it is asked to, and it may not: a `--filter-mode` that config.toml's
      // `[search] filters` leaves out is dropped for the first mode listed
      // (atuin v18.23.0, crates/atuin-client/src/settings.rs,
      // `default_filter_mode`), so `filters = ["host"]` turns this global
      // delete into a host one, exiting 0. The copies synced in from other
      // machines would stay live while `removed` counted them as gone. That
      // list cannot be forced from here (atuin's environment source has no list
      // separator), so atuin's own count for the same query is compared
      // instead. It catches anything else that narrows or redirects the CLI's
      // search too, such as a different database.
      let cliIds: string[];
      try {
        cliIds = await AtuinCli.previewDeleteIds(rule);
      } catch (err) {
        record({
          command,
          ok: false,
          removed: 0,
          message: `Skipped: could not confirm atuin's scope. ${reasonOf(err, command)}`,
        });
        continue;
      }
      // Which rows, not only how many: between the scope read and that preview
      // a sync can swap a counted row for another the prefix reaches (`cmd`
      // gone, `cmd ` in), leaving the count equal and the target different.
      // Row ids rather than commands, because atuin prints commands trimmed
      // and `cmd ` would come back as `cmd`. Re-read after the preview so the
      // ids are compared against what history.db holds now.
      let exactNow: Set<string>;
      try {
        exactNow = await this.exactIds(command, options.db);
      } catch (err) {
        record({
          command,
          ok: false,
          removed: 0,
          message: `Skipped: could not re-read history.db. ${reasonOf(err, command)}`,
        });
        continue;
      }
      if (cliIds.some((id) => !exactNow.has(id))) {
        record({
          command,
          ok: false,
          removed: 0,
          scopeChanged: true,
          message: "Skipped: atuin's search now matches entries other than this command. Preview again.",
        });
        continue;
      }
      if (options.everyCopy !== undefined) {
        // Again, as close to the delete as it gets: a copy the owner typed
        // while atuin was previewing must still stop it.
        const refusal = await this.copiesBreaking(command, options.everyCopy, options.db, options.everyCopyBroken);
        if (refusal) {
          record({ command, ok: false, removed: 0, message: refusal });
          continue;
        }
      }
      const confirmedCopies = options.confirmedCopies?.get(command);
      if (confirmedCopies !== undefined && copiesFingerprint(exactNow) !== confirmedCopies) {
        record({
          command,
          ok: false,
          removed: 0,
          scopeChanged: true,
          message: "Skipped: the copies it would delete are not the ones previewed. Preview again.",
        });
        continue;
      }
      if (exactNow.size !== scope.matched) {
        // Drift, not configuration: the count check below would otherwise
        // blame config.toml for a copy that arrived (or left) meanwhile.
        record({
          command,
          ok: false,
          removed: 0,
          scopeChanged: true,
          message: `Skipped: ${exactNow.size} entries now, ${scope.matched} moments ago. Preview again.`,
        });
        continue;
      }
      const cliMatched = cliIds.length;
      if (cliMatched !== scope.matched) {
        record({
          command,
          ok: false,
          removed: 0,
          message:
            `Refusing: atuin would delete ${cliMatched} entr${cliMatched === 1 ? "y" : "ies"} ` +
            `for this command, but ${scope.matched} ${scope.matched === 1 ? "is" : "are"} in ` +
            `history.db. Its config.toml may leave "global" out of [search] filters, which ` +
            `makes atuin ignore --filter-mode global, or it may be reading another database.`,
        });
        continue;
      }

      try {
        const res = await AtuinCli.deleteMatching(rule);
        // atuin finding nothing is still `ok` (retrying is safe), but the rows
        // the scope check counted went some other way — deleted on another
        // machine and synced in between. Counting them here would put
        // removals in the audit log and the response that this call never made.
        if (res.ok && res.nothingMatched) {
          // "Already gone" is a claim about history.db, so it is checked
          // there: the rows were counted moments ago, and a delete that
          // matched nothing while they are still live (atuin reading
          // elsewhere, or failing quietly) is a failure, not a success.
          let still: number | null;
          try {
            still = (await this.scope(command, options.db)).matched;
          } catch {
            still = null;
          }
          record(
            still === 0
              ? { command, ok: true, removed: 0, message: "Already gone: atuin found nothing to delete." }
              : {
                  command,
                  ok: false,
                  removed: 0,
                  message:
                    still === null
                      ? "atuin found nothing to delete, and history.db could not be re-read. Preview again."
                      : `atuin found nothing to delete, but ${still} ${still === 1 ? "entry is" : "entries are"} still in history.db. Preview again.`,
                }
          );
        } else if (res.ok) {
          const removed = scope.matched;
          removedRows += removed;
          record({
            command,
            ok: true,
            removed,
          });
        } else {
          // Not "nothing removed": atuin repeats its delete passes until one
          // finds nothing (see above), and a timeout, kill or late non-zero
          // exit can land after a pass has finished, on every synced machine.
          record(
            await this.unknownOutcome(
              command,
              scope.matched,
              safeText((res.stderr || "").trim(), command) || `atuin exited ${res.exitCode}.`,
              options.db
            )
          );
        }
      } catch (err) {
        // deleteMatching is written not to throw; if it ever does, the CLI
        // may or may not have run. Same uncertainty as a failed run, and the
        // batch continues so the deletions already done stay in the results.
        record(
          await this.unknownOutcome(
            command,
            scope.matched,
            `The delete raised ${reasonOf(err, command)}`,
            options.db
          )
        );
      }
    }

    return { results, removedRows };
  }

  /**
   * Why `command` may not be deleted under `everyCopy`, or null when every
   * live copy meets it. A failure to read is a refusal too.
   */
  private static async copiesBreaking(
    command: string,
    everyCopy: string | SQL | (() => SQL),
    db: HistoryDb = getHistoryDb(),
    broken = "not agent-run (typed since it was listed)"
  ): Promise<string | null> {
    try {
      const rule =
        typeof everyCopy === "string" ? sql.raw(everyCopy) : typeof everyCopy === "function" ? everyCopy() : everyCopy;
      const [row] = db.all<{ n: number }>(
        sql`select count(*) as n from history where deleted_at is null
            and command = ${command} and not (${rule})`
      );
      const n = row?.n ?? 0;
      return n === 0
        ? null
        : `Refusing: ${n} live ${n === 1 ? "copy is" : "copies are"} ${broken}, ` +
            `and deleting the command would remove ${n === 1 ? "it" : "them"} too.`;
    } catch (err) {
      return `Skipped: could not check its copies. ${reasonOf(err, command)}`;
    }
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
