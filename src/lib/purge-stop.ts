/**
 * When a purge that deletes commands one at a time must stop, and how to say
 * so. Shared by the server-side purge job (services/purge-jobs), which runs
 * the loop, and the pages that report its outcome.
 */

/** What one batch of exact deletes came to (exact-batch's answer). */
export interface BatchSummary {
  deleted?: number;
  alreadyGone?: number;
  outcomeUnknown?: boolean;
  refused?: Array<{ command: string; message?: string; outcomeUnknown?: boolean; scopeChanged?: boolean }>;
}

/** Why a purge loop stopped early; see {@link purgeStop}. */
export type PurgeStop = "refused" | "uncertain" | "changed" | "repeated";

/**
 * Why a purge loop must stop after a round, or null to carry on.
 *
 * - "refused": no progress at all. "Already gone" counts as progress, since
 *   those commands have left history.
 * - "uncertain": atuin failed partway through a delete, so some entries may
 *   be gone and the counts shown when the purge was confirmed no longer
 *   describe what is on disk. The next batch is not submitted unseen.
 * - "changed": a command's scope moved between its checks (a sync landed)
 *   and it was skipped untouched. Nothing failed, but what the purge was
 *   confirmed against has changed, so it stops for a fresh look too.
 * - "repeated": the server handed back the batch it just processed. Not a
 *   refusal: the commands may have been deleted and recorded again since
 *   (the producers read live rows), and such a round's deletions count. It is
 *   the backstop against looping forever on a batch that keeps coming back,
 *   so a purge cannot loop forever on a batch that keeps coming back.
 */
export function purgeStop(
  body: BatchSummary,
  batch: readonly string[],
  previous: readonly string[] | null
): PurgeStop | null {
  // The specific reasons first: a round with no progress can still be one
  // atuin may have half done, and that warning must not be lost.
  const refused = body.refused ?? [];
  if (body.outcomeUnknown === true || refused.some((r) => r.outcomeUnknown === true)) return "uncertain";
  if (refused.some((r) => r.scopeChanged === true)) return "changed";
  if (!body.deleted && !body.alreadyGone) return "refused";
  const repeated =
    previous !== null && previous.length === batch.length && previous.every((c, i) => c === batch[i]);
  return repeated ? "repeated" : null;
}

/**
 * The toast for a purge loop that stopped, given everything it removed
 * (`removed`, including the last round) and the size of the last batch.
 */
export function describePurgeStop(
  stop: PurgeStop,
  removed: number,
  batchSize: number,
  noun: string
): { kind: "error" | "info"; text: string } {
  const after = `Stopped after ${removed.toLocaleString()}`;
  switch (stop) {
    case "refused":
      return { kind: "error", text: `${after}: ${batchSize} ${noun} could not be removed.` };
    case "uncertain":
      return {
        kind: "error",
        text: `${after}: atuin failed partway through a delete and may have removed more. Review the counts before purging again.`,
      };
    case "changed":
      return {
        kind: "info",
        text: `${after}: some ${noun} changed while being checked and were left alone. Review the counts before purging again.`,
      };
    case "repeated":
      return {
        kind: "info",
        text: `${after}: the same ${noun} came back after being deleted, so they are still being recorded.`,
      };
  }
}

