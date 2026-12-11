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
   * Purges `verb`: the arguments first, then -- only if that succeeded -- the
   * bare verb. Never throws; a failure is in the result.
   *
   * The bare half is checked after the first delete, against history as it
   * then is: before it, every `verb …` row would count as an overmatch.
   */
  static async run(verb: string, db: HistoryDb = getHistoryDb()): Promise<VerbPurgeResult> {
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
    try {
      const preview = await AtuinCli.previewVerb(verb);
      name = preview.verb;
      withArgs = preview.total;
    } catch (err) {
      return failed(`Skipped: could not preview scope. ${err instanceof Error ? err.message : ""}`.trim());
    }

    const res = await AtuinCli.deleteVerb(name);
    if (!res.ok) return failed((res.stderr || "").trim() || `atuin exited ${res.exitCode}.`);
    const removedWithArgs = res.nothingMatched ? 0 : withArgs;

    let bare: { matched: number; overmatches: number };
    try {
      bare = await ExactDelete.scope(name, db);
    } catch (err) {
      return failed(
        `Removed ${removedWithArgs} with arguments; could not check the bare command. ${
          err instanceof Error ? err.message : ""
        }`.trim(),
        removedWithArgs
      );
    }
    if (bare.matched === 0 || bare.overmatches > 0) {
      // Nothing bare, or a neighbour that an exact delete would take too:
      // the bare copies stay, which is the purge's stated scope, not a failure.
      return { verb: name, ok: true, removed: removedWithArgs, bareRemoved: 0, bareKept: bare.matched };
    }

    const { results, removedRows } = await ExactDelete.run([name], { db });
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
