import { AtuinCli, type PreviewResult } from "./atuin-cli";
import { ExactDelete, type JoinedForm } from "./exact-delete";
import { getHistoryDb } from "../db/history";
import type { HistoryDb } from "../stores/history-query";

/** What purging one verb would remove. */
export interface VerbPreview extends PreviewResult {
  verb: string;
  /** Bare invocations (`pwd` alone) that go too, by exact match; included in `total`. */
  bare: number;
  /**
   * Bare invocations that stay: removing them by exact match would also
   * take a longer command that merely starts the same way (`pwdx` for
   * `pwd`), which the exact delete refuses. Not in `total`.
   */
  bareKept: number;
  /**
   * Which bare copies go (ExactDelete's copiesFingerprint), when any do; null
   * otherwise. Sent back with the purge so only those copies are deleted.
   */
  bareCopies: string | null;
  /**
   * Entries that are the verb run straight into a separator (`verb;`,
   * `verb|less`) and go too, by exact match, before the bare half. Included
   * in `total`.
   */
  joined: number;
  /** Which forms those are, each held to its count and copies; sent back with the purge. */
  joinedForms: JoinedDecision[];
  /**
   * Entries of separator forms that stay: deleting one would reach another
   * command (`LS|less` for `ls|less`). While any stays, so do the bare copies.
   * Not in `total`.
   */
  joinedKept: number;
}

/** One separator form a purge deletes: exactly `total` entries, the copies `copies` fingerprints. */
export interface JoinedDecision {
  command: string;
  total: number;
  copies: string;
}

/**
 * What a purge does with one verb's bare copies, decided before anything is
 * deleted: `count` copies go (0: they stay), and when any go, `copies`
 * fingerprints which.
 */
export interface BareDecision {
  count: number;
  copies?: string;
  /**
   * The separator forms that go first (as previewed): only these, each held
   * to its count and copies. A form recorded since is not among them, so it
   * stays (and keeps the bare copies with it).
   */
  joined?: JoinedDecision[];
}

/**
 * The bare and separator halves of a verb as they stand: which forms go,
 * which stay, and whether the bare copies can go once those forms are gone.
 */
async function verbScope(name: string, db: HistoryDb, withJoined = true) {
  const bare = await ExactDelete.bareVerbScope(name, db);
  const forms = await ExactDelete.joinedForms(name, db);
  // Without them (a caller that confirmed a scope not listing them), every
  // form stays, and so do the bare copies it starts.
  const going = withJoined ? forms.filter((f) => !f.blocked) : [];
  const staying = withJoined ? forms.filter((f) => f.blocked) : forms;
  // A form that stays is still the start of the bare verb's delete.
  const removable = bare.overmatches === 0 && staying.length === 0 ? bare.matched : 0;
  return {
    bare,
    removable,
    joined: going.map(toDecision),
    joinedRows: going.reduce((n, f) => n + f.rows, 0),
    joinedKept: staying.reduce((n, f) => n + f.rows, 0),
  };
}

const toDecision = (f: JoinedForm): JoinedDecision => ({ command: f.command, total: f.rows, copies: f.copies });

/** What purging one verb did. */
export interface VerbPurgeResult {
  verb: string;
  ok: boolean;
  /** Entries removed, bare invocations included. */
  removed: number;
  /** Of `removed`, the bare invocations. */
  bareRemoved: number;
  /**
   * Bare invocations left because removing them would overmatch (or the
   * preview said they stay). Null when they could not be counted.
   */
  bareKept: number | null;
  message?: string;
  /**
   * atuin failed during the bare delete and may have removed some bare
   * copies; `removed` counts only what is known. Preview before retrying.
   */
  outcomeUnknown?: boolean;
  /**
   * atuin itself failed (could not preview, or its delete errored): trouble,
   * not a refusal of a scope that moved.
   */
  cliFailed?: boolean;
}

/**
 * Whole-verb purges: every `verb …` with arguments, then the bare `verb`.
 *
 * Two deletes because no single atuin query is right. `verb ` (with the
 * space) cannot reach `lsof` from `ls`, but misses a bare `ls`; `ls` alone
 * reaches both. So the arguments go by the spaced prefix (AtuinCli.deleteVerb)
 * and the bare verb by exact match through ExactDelete, which refuses when
 * anything longer is still there -- `pwdx` for `pwd` -- and otherwise checks
 * atuin's own id preview before deleting. Without the second half, a
 * category like "Trivial lookups" never empties: `pwd`, `ls`, `date` and
 * `exit` are mostly typed bare.
 */
export class VerbPurge {
  /** The scope of purging `verb`, both halves. @throws when atuin cannot preview. */
  static async preview(verb: string, db: HistoryDb = getHistoryDb()): Promise<VerbPreview> {
    const withArgs = await AtuinCli.previewVerb(verb);
    const scope = await verbScope(withArgs.verb, db);
    const { bare, removable } = scope;
    return {
      ...withArgs,
      total: withArgs.total + scope.joinedRows + removable,
      unique: withArgs.unique + scope.joined.length + (removable > 0 ? 1 : 0),
      sample: [...(removable > 0 ? [withArgs.verb] : []), ...scope.joined.map((j) => j.command), ...withArgs.sample],
      bare: removable,
      bareKept: bare.matched - removable,
      bareCopies: removable > 0 ? await ExactDelete.exactCopies(withArgs.verb, db) : null,
      joined: scope.joinedRows,
      joinedForms: scope.joined,
      joinedKept: scope.joinedKept,
    };
  }

  /**
   * How many bare copies of each verb a purge of `verbs` deletes: the bare
   * half of {@link preview}, for every verb, read before anything is deleted.
   * 0 means the bare copies stay. Keyed by the trimmed verb.
   *
   * Read up front, for the whole batch, because the batch's own deletes
   * change the answer: purging `lsof` removes what blocked the bare `ls`, and
   * a per-verb decision would then delete a bare `ls` the preview said would
   * stay -- or not, depending only on the order the verbs were picked in.
   *
   * `joined: false` leaves the separator forms (`ls;`) out, for a caller
   * whose confirmed scope never listed them (an Analysis category counts
   * `ls` and `ls …`, not `ls; rm x`): they stay, and keep the bare copies.
   *
   * @throws HistoryUnavailableError when history.db cannot be opened.
   */
  static async plan(
    verbs: readonly string[],
    db: HistoryDb = getHistoryDb(),
    options: { joined?: boolean } = {}
  ): Promise<Map<string, BareDecision>> {
    const plan = new Map<string, BareDecision>();
    for (const verb of verbs) {
      const name = verb.trim();
      const { removable: count, joined } = await verbScope(name, db, options.joined ?? true);
      const forms = joined.length > 0 ? { joined } : {};
      plan.set(name, count > 0 ? { count, copies: await ExactDelete.exactCopies(name, db), ...forms } : { count: 0, ...forms });
    }
    return plan;
  }

  /**
   * Purges each verb in turn, holding every bare half to a decision made
   * before the first delete: `bare` when the caller confirmed one from a
   * preview, else {@link plan}. Never throws; failures are in the results.
   */
  static async runAll(
    verbs: readonly string[],
    options: { db?: HistoryDb; bare?: ReadonlyMap<string, BareDecision>; shouldStop?: () => boolean } = {}
  ): Promise<VerbPurgeResult[]> {
    let plan: ReadonlyMap<string, BareDecision>;
    try {
      plan = options.bare ?? (await this.plan(verbs, options.db ?? getHistoryDb()));
    } catch (err) {
      const message = `Skipped: could not read history.db. ${err instanceof Error ? err.message : ""}`.trim();
      return verbs.map((verb) => ({ verb, ok: false, removed: 0, bareRemoved: 0, bareKept: 0, message }));
    }
    const results: VerbPurgeResult[] = [];
    for (const verb of verbs) {
      // Asked between verbs, never inside one: a verb's halves go together.
      if (options.shouldStop?.()) break;
      const result = await this.run(verb, plan.get(verb.trim()) ?? { count: 0 }, options.db, options.shouldStop);
      if (!result) break;
      results.push(result);
    }
    return results;
  }

  /**
   * Purges `verb`: the arguments, then -- only if that succeeded and
   * `bare` is not 0 -- exactly `bare` bare copies. Never throws.
   *
   * `bare` is the decision the purge was confirmed with (see {@link runAll}).
   * The bare delete goes through ExactDelete with it as the expected count,
   * so a bare copy that arrived since, or a neighbour that now blocks it,
   * refuses the bare half instead of widening or quietly shrinking it.
   */
  static async run(
    verb: string,
    bare: BareDecision,
    db?: HistoryDb,
    shouldStop?: () => boolean
  ): Promise<VerbPurgeResult | null> {
    const failed = (message: string, removed = 0): VerbPurgeResult => ({
      verb,
      ok: false,
      removed,
      bareRemoved: 0,
      bareKept: 0,
      message,
    });

    let name: string;
    let withArgs: number;
    let history: HistoryDb;
    try {
      history = db ?? getHistoryDb();
      const preview = await AtuinCli.previewVerb(verb);
      name = preview.verb;
      withArgs = preview.total;
    } catch (err) {
      return { ...failed(`Skipped: could not preview scope. ${err instanceof Error ? err.message : ""}`.trim()), cliFailed: true };
    }
    // Stopped while it previewed: nothing of this verb deleted, and no result.
    if (shouldStop?.()) return null;

    let res: Awaited<ReturnType<typeof AtuinCli.deleteVerb>>;
    try {
      res = await AtuinCli.deleteVerb(name);
    } catch (err) {
      // Not expected (the CLI wrapper reports failures as results), but a
      // rejection here must not take the batch's completed verbs with it:
      // runAll's results are what the audit log records. Whether atuin ran
      // at all is unknown, so the message says so.
      return {
        ...failed(
          `The delete raised before reporting; atuin may or may not have run. ${err instanceof Error ? err.message : String(err)}`
        ),
        cliFailed: true,
      };
    }
    if (!res.ok) return { ...failed((res.stderr || "").trim() || `atuin exited ${res.exitCode}.`), cliFailed: true };
    let removedWithArgs = res.nothingMatched ? 0 : withArgs;

    // The verb run straight into a separator (`verb;`, `verb|less`): an
    // invocation the spaced prefix missed, and one that would block the bare
    // delete below. Only the forms confirmed (previewed, or planned before
    // the batch), each held to its count and copies like the bare half; one
    // recorded since is not among them and stays. Longest first, as planned.
    const joined = bare.joined ?? [];
    if (joined.length > 0) {
      const { results, removedRows } = await ExactDelete.run(
        joined.map((j) => j.command),
        {
          db: history,
          expected: new Map(joined.map((j) => [j.command, j.total])),
          confirmedCopies: new Map(joined.map((j) => [j.command, j.copies])),
        }
      );
      removedWithArgs += removedRows;
      const unknown = results.some((r) => r.outcomeUnknown);
      const refused = results.filter((r) => !r.ok);
      if (unknown || refused.length > 0) {
        // The bare copies wait for the next preview: a form still there would
        // make their delete refuse anyway.
        return {
          ...failed(
            `Removed ${removedWithArgs} with arguments; ` +
              (unknown
                ? `atuin failed while removing \`${name}\` run into a separator and may have removed more. Preview again before retrying.`
                : `${refused.length} form(s) of \`${name}\` run into a separator were not removed, so its bare copies stay: ` +
                  refused.map((r) => `${r.command ?? "?"}: ${r.message ?? "refused"}`).join("; ")),
            removedWithArgs
          ),
          ...(unknown ? { outcomeUnknown: true } : {}),
        };
      }
    }

    if (bare.count === 0) {
      // Confirmed to stay. Counted for the report only: a failure to count
      // is not a failure of the purge, but it is not "none kept" either.
      try {
        const kept = (await ExactDelete.scope(name, history)).matched;
        return { verb: name, ok: true, removed: removedWithArgs, bareRemoved: 0, bareKept: kept };
      } catch (err) {
        return {
          verb: name,
          ok: true,
          removed: removedWithArgs,
          bareRemoved: 0,
          bareKept: null,
          message: `Bare copies kept as confirmed; could not count them. ${err instanceof Error ? err.message : ""}`.trim(),
        };
      }
    }

    // Bare copies only go with the fingerprint of the copies that were
    // confirmed: without it a sync could swap one copy for another at the
    // same count and the swapped-in copy would be deleted unseen.
    if (bare.copies === undefined) {
      return failed(
        `Removed ${removedWithArgs} with arguments; bare copies kept: no confirmed copies to hold the delete to. Preview again.`,
        removedWithArgs
      );
    }
    const { results, removedRows } = await ExactDelete.run([name], {
      db: history,
      expected: new Map([[name, bare.count]]),
      confirmedCopies: new Map([[name, bare.copies]]),
    });
    const outcome = results[0];
    if (outcome?.outcomeUnknown) {
      // atuin may have removed some bare copies before failing: neither
      // "removed" nor "not removed" is known, so the result says so.
      return {
        ...failed(
          `Removed ${removedWithArgs} with arguments; atuin failed during the bare delete and may have ` +
            `removed some bare copies. Preview again before retrying. ${outcome.message ?? ""}`.trim(),
          removedWithArgs
        ),
        outcomeUnknown: true,
      };
    }
    if (!outcome?.ok) {
      return failed(
        `Removed ${removedWithArgs} with arguments; the bare command was not removed. ${outcome?.message ?? ""}`.trim(),
        removedWithArgs
      );
    }
    return {
      verb: name,
      ok: true,
      removed: removedWithArgs + removedRows,
      bareRemoved: removedRows,
      bareKept: 0,
    };
  }
}
