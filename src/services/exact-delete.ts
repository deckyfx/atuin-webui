import { and, eq, isNull, sql, type SQL } from "drizzle-orm";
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
export function atuinPrefixPattern(query: string): string {
  return `${query.replaceAll("*", "%")}%`;
}

/** `timestamp < beforeNs`, or no condition when there is no bound. */
function olderThan(beforeNs: bigint | undefined): SQL | undefined {
  return beforeNs === undefined ? undefined : sql`${clientHistory.timestamp} < ${beforeNs}`;
}

/**
 * The `--before` argument for a bound in atuin's nanoseconds: ISO 8601 with
 * an explicit offset, so the shell's time zone cannot shift it.
 *
 * atuin v18.25.1 accepts at most three fractional digits here (six or nine
 * fail to parse) and then compares whole seconds: `--before 12:00:00.500`
 * excludes a copy at 12:00:00.200. So a bound is never as fine as the
 * nanosecond timestamps it is compared with in SQL, and the caller must
 * compare atuin's own id preview against the SQL set rather than trust
 * either alone (see ExactDelete.run, `keepNewest`). The milliseconds are
 * still written: they cost nothing, and an atuin that honours them narrows
 * the gap instead of widening it.
 */
export function atuinInstant(ns: bigint): string {
  const ms = ns / 1_000_000n - (ns % 1_000_000n < 0n ? 1n : 0n);
  return new Date(Number(ms)).toISOString().replace(/Z$/, "+00:00");
}

/**
 * Which copies a set of history ids is, as one value: SHA-256 over the
 * sorted ids. A count says how many copies; this says which, so a confirmed
 * purge can tell "the two older copies previewed" from "two older copies".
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
  static async scope(
    command: string,
    db: HistoryDb = getHistoryDb(),
    beforeNs?: bigint
  ): Promise<ExactScope> {
    const [row] = await db
      .select({
        matched: sql<number>`coalesce(sum(${clientHistory.command} = ${command}), 0)`,
        overmatches: sql<number>`coalesce(sum(${clientHistory.command} <> ${command}), 0)`,
      })
      .from(clientHistory)
      .where(
        and(
          isNull(clientHistory.deletedAt),
          sql`${clientHistory.command} LIKE ${atuinPrefixPattern(command)}`,
          olderThan(beforeNs)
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
        overmatches: sql<number>`coalesce(sum(${clientHistory.command} <> ${verb}), 0)`,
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
   * The timestamp (atuin's nanoseconds) of the newest live copy of
   * `command`, or null when none is left. Read as text: nanosecond epochs
   * are past 2^53, and a JS number would round them.
   */
  static async newestCopy(command: string, db: HistoryDb = getHistoryDb()): Promise<bigint | null> {
    const [row] = await db
      .select({ newest: sql<string | null>`cast(max(${clientHistory.timestamp}) as text)` })
      .from(clientHistory)
      .where(and(isNull(clientHistory.deletedAt), eq(clientHistory.command, command)));
    return row?.newest ? BigInt(row.newest) : null;
  }

  /**
   * {@link copiesFingerprint} of the live copies of `command` older than
   * `beforeNs`: what "keep one per command" confirms it will delete.
   */
  static async olderCopies(command: string, beforeNs: bigint, db: HistoryDb = getHistoryDb()): Promise<string> {
    return this.exactCopies(command, db, beforeNs);
  }

  /**
   * {@link copiesFingerprint} of every live exact copy of `command` (older
   * than `beforeNs` when given): what a preview confirms a delete removes.
   */
  static async exactCopies(command: string, db: HistoryDb = getHistoryDb(), beforeNs?: bigint): Promise<string> {
    return copiesFingerprint(await this.exactIds(command, db, beforeNs));
  }

  /** How many live copies of `command` carry exactly timestamp `ns`. */
  private static async copiesAt(command: string, ns: bigint, db: HistoryDb = getHistoryDb()): Promise<number> {
    const [row] = await db
      .select({ n: sql<number>`count(*)` })
      .from(clientHistory)
      .where(and(isNull(clientHistory.deletedAt), eq(clientHistory.command, command), sql`${clientHistory.timestamp} = ${ns}`));
    return row?.n ?? 0;
  }

  /**
   * The ids of the live entries whose command is exactly `command`, byte for
   * byte: the rows {@link scope} counts as `matched`.
   */
  private static async exactIds(
    command: string,
    db: HistoryDb = getHistoryDb(),
    beforeNs?: bigint
  ): Promise<Set<string>> {
    const found = await db
      .select({ id: clientHistory.id })
      .from(clientHistory)
      .where(and(isNull(clientHistory.deletedAt), eq(clientHistory.command, command), olderThan(beforeNs)));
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
   * `keepNewest` deletes only the copies strictly older than each command's
   * newest live copy (the History "keep one per command" purge). The bound
   * goes into every check -- the SQL count and overmatch scope, atuin's id
   * preview, the id re-read -- and into the delete as `--before`, and atuin's
   * ids must be exactly the SQL set. atuin's bound is whole seconds (see
   * {@link atuinInstant}), so older copies in the newest one's second make
   * the sets differ and the command is refused, never deleted down to zero.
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
      keepNewest?: boolean;
      /**
       * With keepNewest: the newest copy's timestamp each command was
       * confirmed with. A command whose newest copy is another now is
       * skipped, so the purge stays the one previewed.
       */
      newest?: ReadonlyMap<string, bigint>;
      /**
       * {@link copiesFingerprint} of the copies each command was confirmed
       * with: the older copies for keepNewest, every copy otherwise (a bare
       * verb). Same count can still be other copies (a sync tombstoned one
       * and brought in another), so the copies about to go are compared by
       * identity right before the delete.
       */
      confirmedCopies?: ReadonlyMap<string, string>;
      everyCopy?: string;
      /**
       * An `--author` filter for atuin's own preview and delete, matching
       * `everyCopy` (Agent-run: `$all-agent`). The dashboard's re-checks of
       * `everyCopy` cannot cover a copy recorded while atuin is deleting --
       * atuin searches again after each pass -- but atuin's filter does: a
       * person's copy typed then is outside what the delete reaches.
       */
      atuinAuthor?: string;
    } = {}
  ): Promise<{ results: ExactDeleteResult[]; removedRows: number }> {
    const results: ExactDeleteResult[] = [];
    let removedRows = 0;

    for (const command of commands) {
      // keepNewest: every check and the delete itself carry the same bound,
      // the newest live copy's timestamp, read now rather than when the
      // command was listed. A bound taken earlier would, once that copy was
      // deleted elsewhere, put every remaining copy "before" it.
      let before: bigint | undefined;
      if (options.keepNewest) {
        let newest: bigint | null;
        try {
          newest = await this.newestCopy(command, options.db);
        } catch (err) {
          results.push({
            command,
            ok: false,
            removed: 0,
            message: `Skipped: could not establish scope. ${reasonOf(err, command)}`,
          });
          continue;
        }
        if (newest === null) {
          results.push({ command, ok: true, removed: 0 });
          continue;
        }
        const confirmedNewest = options.newest?.get(command);
        if (confirmedNewest !== undefined && confirmedNewest !== newest) {
          results.push({
            command,
            ok: false,
            removed: 0,
            scopeChanged: true,
            message: "Skipped: its newest copy is not the one previewed (a copy was added or removed). Preview again.",
          });
          continue;
        }
        let tied: number;
        try {
          tied = await this.copiesAt(command, newest, options.db);
        } catch (err) {
          results.push({ command, ok: false, removed: 0, message: `Skipped: could not establish scope. ${reasonOf(err, command)}` });
          continue;
        }
        if (tied > 1) {
          // `--before` the shared timestamp keeps all of them, so "already
          // gone" would be untrue and nothing past it keeps just one.
          results.push({
            command,
            ok: false,
            removed: 0,
            message: `Refusing: ${tied} copies share the newest timestamp, so none can be kept alone.`,
          });
          continue;
        }
        before = newest;
      }

      let scope: ExactScope;
      try {
        scope = await this.scope(command, options.db, before);
      } catch (err) {
        results.push({
          command,
          ok: false,
          removed: 0,
          message: `Skipped: could not establish scope. ${reasonOf(err, command)}`,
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

      if (options.everyCopy !== undefined) {
        const refusal = await this.copiesBreaking(command, options.everyCopy, options.db);
        if (refusal) {
          results.push({ command, ok: false, removed: 0, message: refusal });
          continue;
        }
      }

      const rule: SearchRule = {
        query: command,
        searchMode: "prefix",
        filterMode: "global",
        ...(before === undefined ? {} : { before: atuinInstant(before) }),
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
        results.push({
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
      let newestNow: bigint | null = null;
      try {
        exactNow = await this.exactIds(command, options.db, before);
        if (before !== undefined) newestNow = await this.newestCopy(command, options.db);
      } catch (err) {
        results.push({
          command,
          ok: false,
          removed: 0,
          message: `Skipped: could not re-read history.db. ${reasonOf(err, command)}`,
        });
        continue;
      }
      if (cliIds.some((id) => !exactNow.has(id))) {
        results.push({
          command,
          ok: false,
          removed: 0,
          scopeChanged: true,
          message: "Skipped: atuin's search now matches entries other than this command. Preview again.",
        });
        continue;
      }
      if (before !== undefined && newestNow !== before) {
        // The copy being kept changed (a newer one arrived, or it was
        // deleted elsewhere): the bound no longer means "all but the newest".
        results.push({
          command,
          ok: false,
          removed: 0,
          scopeChanged: true,
          message: "Skipped: its newest copy changed while being checked. Preview again.",
        });
        continue;
      }
      if (options.everyCopy !== undefined) {
        // Again, as close to the delete as it gets: a copy the owner typed
        // while atuin was previewing must still stop it.
        const refusal = await this.copiesBreaking(command, options.everyCopy, options.db);
        if (refusal) {
          results.push({ command, ok: false, removed: 0, message: refusal });
          continue;
        }
      }
      if (before !== undefined) {
        // The tie check above ran before atuin's preview; a copy synced in at
        // the newest timestamp meanwhile leaves the older set and the bound
        // unchanged, and would leave two "newest" copies after the delete.
        let tiedNow: number;
        try {
          tiedNow = await this.copiesAt(command, before, options.db);
        } catch (err) {
          results.push({ command, ok: false, removed: 0, message: `Skipped: could not re-read history.db. ${reasonOf(err, command)}` });
          continue;
        }
        if (tiedNow !== 1) {
          results.push({
            command,
            ok: false,
            removed: 0,
            scopeChanged: tiedNow === 0 || undefined,
            message:
              tiedNow === 0
                ? "Skipped: its newest copy is gone. Preview again."
                : `Refusing: ${tiedNow} copies share the newest timestamp, so none can be kept alone.`,
          });
          continue;
        }
      }
      const confirmedCopies = options.confirmedCopies?.get(command);
      if (confirmedCopies !== undefined && copiesFingerprint(exactNow) !== confirmedCopies) {
        results.push({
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
        results.push({
          command,
          ok: false,
          removed: 0,
          scopeChanged: true,
          message: `Skipped: ${exactNow.size} entries now, ${scope.matched} moments ago. Preview again.`,
        });
        continue;
      }
      const cliMatched = cliIds.length;
      if (before !== undefined && cliMatched < scope.matched) {
        // Every id atuin returned is an older copy (checked above), but not
        // every older copy: its --before counts whole seconds, so a copy in
        // the same second as the newest is out of its reach. Deleting what it
        // does reach would be safe, but not what was previewed; and asking it
        // for a later second would reach the newest copy itself.
        const missed = scope.matched - cliMatched;
        results.push({
          command,
          ok: false,
          removed: 0,
          message:
            `Refusing: atuin's --before bound reaches ${cliMatched} of the ${scope.matched} older ` +
            `copies. ${missed} ${missed === 1 ? "was" : "were"} recorded in the same second as the ` +
            `newest copy, which atuin cannot separate from it.`,
        });
        continue;
      }
      if (cliMatched !== scope.matched) {
        results.push({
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
            still = (await this.scope(command, options.db, before)).matched;
          } catch {
            still = null;
          }
          results.push(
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
          results.push({
            command,
            ok: true,
            removed,
          });
        } else {
          // Not "nothing removed": atuin repeats its delete passes until one
          // finds nothing (see above), and a timeout, kill or late non-zero
          // exit can land after a pass has finished, on every synced machine.
          results.push(
            await this.unknownOutcome(
              command,
              scope.matched,
              safeText((res.stderr || "").trim(), command) || `atuin exited ${res.exitCode}.`,
              options.db,
              before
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
            `The delete raised ${reasonOf(err, command)}`,
            options.db,
            before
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
    everyCopy: string,
    db: HistoryDb = getHistoryDb()
  ): Promise<string | null> {
    try {
      const [row] = db.all<{ n: number }>(
        sql`select count(*) as n from history where deleted_at is null
            and command = ${command} and not (${sql.raw(everyCopy)})`
      );
      const n = row?.n ?? 0;
      return n === 0
        ? null
        : `Refusing: ${n} live ${n === 1 ? "copy is" : "copies are"} not agent-run (typed since it was listed), ` +
            `and deleting the command would remove ${n === 1 ? "it" : "them"} too.`;
    } catch (err) {
      return `Skipped: could not check who ran it. ${reasonOf(err, command)}`;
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
    db: HistoryDb | undefined,
    before?: bigint
  ): Promise<ExactDeleteResult> {
    let left: string;
    try {
      const now = await this.scope(command, db, before);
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
