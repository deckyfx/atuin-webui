import { AtuinCli, type PreviewResult } from "./atuin-cli";
import { ExactDelete } from "./exact-delete";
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
}

/** What purging one verb did. */
export interface VerbPurgeResult {
  verb: string;
  ok: boolean;
  /** Entries removed, bare invocations included. */
  removed: number;
  /** Of `removed`, the bare invocations. */
  bareRemoved: number;
  /** Bare invocations left because removing them would overmatch. */
  bareKept: number;
  message?: string;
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
    const bare = await ExactDelete.bareVerbScope(withArgs.verb, db);
    const removable = bare.overmatches === 0 ? bare.matched : 0;
    return {
      ...withArgs,
      total: withArgs.total + removable,
      unique: withArgs.unique + (removable > 0 ? 1 : 0),
      sample: removable > 0 ? [withArgs.verb, ...withArgs.sample] : withArgs.sample,
      bare: removable,
      bareKept: bare.matched - removable,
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
   * @throws HistoryUnavailableError when history.db cannot be opened.
   */
  static async plan(verbs: readonly string[], db: HistoryDb = getHistoryDb()): Promise<Map<string, number>> {
    const plan = new Map<string, number>();
    for (const verb of verbs) {
      const name = verb.trim();
      const bare = await ExactDelete.bareVerbScope(name, db);
      plan.set(name, bare.overmatches === 0 ? bare.matched : 0);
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
    options: { db?: HistoryDb; bare?: ReadonlyMap<string, number> } = {}
  ): Promise<VerbPurgeResult[]> {
    let plan: ReadonlyMap<string, number>;
    try {
      plan = options.bare ?? (await this.plan(verbs, options.db ?? getHistoryDb()));
    } catch (err) {
      const message = `Skipped: could not read history.db. ${err instanceof Error ? err.message : ""}`.trim();
      return verbs.map((verb) => ({ verb, ok: false, removed: 0, bareRemoved: 0, bareKept: 0, message }));
    }
    const results: VerbPurgeResult[] = [];
    for (const verb of verbs) {
      results.push(await this.run(verb, plan.get(verb.trim()) ?? 0, options.db));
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
  static async run(verb: string, bare: number, db?: HistoryDb): Promise<VerbPurgeResult> {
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
      return failed(`Skipped: could not preview scope. ${err instanceof Error ? err.message : ""}`.trim());
    }

    let res: Awaited<ReturnType<typeof AtuinCli.deleteVerb>>;
    try {
      res = await AtuinCli.deleteVerb(name);
    } catch (err) {
      // Not expected (the CLI wrapper reports failures as results), but a
      // rejection here must not take the batch's completed verbs with it:
      // runAll's results are what the audit log records. Whether atuin ran
      // at all is unknown, so the message says so.
      return failed(
        `The delete raised before reporting; atuin may or may not have run. ${err instanceof Error ? err.message : String(err)}`
      );
    }
    if (!res.ok) return failed((res.stderr || "").trim() || `atuin exited ${res.exitCode}.`);
    const removedWithArgs = res.nothingMatched ? 0 : withArgs;

    if (bare === 0) {
      // Confirmed to stay. Counted for the report only; a failure to count
      // is not a failure of the purge.
      let kept = 0;
      try {
        kept = (await ExactDelete.scope(name, history)).matched;
      } catch {
        // Unknown; reported as 0 kept.
      }
      return { verb: name, ok: true, removed: removedWithArgs, bareRemoved: 0, bareKept: kept };
    }

    const { results, removedRows } = await ExactDelete.run([name], {
      db: history,
      expected: new Map([[name, bare]]),
    });
    const outcome = results[0];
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
