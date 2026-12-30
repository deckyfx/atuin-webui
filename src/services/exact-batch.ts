import { envConfig } from "../env-config";
import { AuditStore } from "../stores/audit-store";
import { ExactDelete, type ExactDeleteResult } from "./exact-delete";

/** One audited batch of exact deletes. */
export interface ExactBatchRequest {
  actor: string;
  action: string;
  rule: Record<string, unknown>;
  commands: string[];
  run: Parameters<typeof ExactDelete.run>[1];
}

/** What a batch came to; /history/delete-batch answers with it. */
export interface ExactBatchAnswer {
  deleted: number;
  alreadyGone: number;
  removedRows: number;
  refused: ExactDeleteResult[];
  outcomeUnknown: boolean;
  total: number;
  /** Why nothing was deleted, when every command was refused. */
  message?: string;
}

/**
 * Deletes a batch of commands by exact match through ExactDelete, audited,
 * and answers with what was deleted, already gone and refused, and the HTTP
 * status that answer warrants. Shared by /history/delete-batch and the
 * server-side purge job, so both bracket the audit and judge the outcome
 * the same way.
 */
export async function runExactBatch(batch: ExactBatchRequest): Promise<{ status: number; body: ExactBatchAnswer }> {
  // Sequential rather than parallel: each delete appends to the record
  // store, and concurrent writers would contend on the same sqlite file.
  const auditId = await AuditStore.begin({
    action: batch.action,
    profile: envConfig.PROFILE,
    actor: batch.actor,
    rule: batch.rule,
    sample: batch.commands,
  });

  // Scope check, overmatch refusal and the CLI delete live in ExactDelete,
  // shared with the secret scanner so both run the same guard.
  const { results, removedRows } = await ExactDelete.run(batch.commands, batch.run);

  // `ok` with nothing removed is a command that was already gone: not a
  // refusal (deleting it again is a no-op), and not a deletion this
  // request made either, so it is counted apart from both.
  const refused = results.filter((r) => !r.ok);
  const alreadyGone = results.filter((r) => r.ok && r.removed === 0).length;
  const deleted = results.length - refused.length - alreadyGone;
  // A partial batch is "failed" on the status line, so the first line
  // says what did go: the deletions that completed before a failure are
  // in matchedCount, and the sample alone lists every command requested.
  await AuditStore.complete(auditId, {
    succeeded: refused.length === 0,
    matchedCount: removedRows,
    output: [
      `Deleted ${deleted} of ${batch.commands.length} commands (${removedRows} entries)` +
        (alreadyGone > 0 ? `; ${alreadyGone} already gone.` : "."),
      ...refused.map((r) => `${r.command}: ${r.message}`),
    ].join("\n"),
  });

  // As /secrets/delete: atuin failed partway through at least one delete,
  // so some entries may be gone and the counts the caller confirmed no
  // longer describe history.db. Set on every answer, partial or not, so a
  // caller drops its confirmation and previews again rather than
  // resubmitting. The counts of what did complete are kept beside it.
  const uncertain = refused.some((r) => r.outcomeUnknown === true);
  const payload = {
    deleted,
    alreadyGone,
    removedRows,
    // Each with ExactDelete's own reason: an overmatch, a count atuin and
    // history.db disagree on, a scope that moved, or a failed CLI run.
    refused,
    outcomeUnknown: uncertain,
    total: batch.commands.length,
  };
  // `results` always has an entry here: the body requires at least one
  // command, so the length test only obscured the real condition.
  if (refused.length === results.length) {
    // Every command was refused: a 2xx here reads as "done" to anything
    // checking the status line, which is how /dedup already behaves. A
    // batch that was all already gone is not that: there is nothing left
    // to do, so it answers 2xx with `deleted` 0. Not "nothing was
    // deleted" when atuin failed mid-run: that may be untrue.
    const lead = uncertain
      ? "No delete completed, but atuin may have removed some entries."
      : "Nothing was deleted.";
    // One reason when one stands out; the per-command reasons are in
    // `refused` either way.
    const detail =
      refused.find((r) => r.outcomeUnknown)?.message ??
      (refused.length === 1
        ? (refused[0]?.message ?? "")
        : `None of the ${refused.length} commands could be deleted.`);
    return { status: 500, body: { ...payload, message: `${lead} ${detail}`.trim() } };
  }
  return { status: 200, body: payload };
}
