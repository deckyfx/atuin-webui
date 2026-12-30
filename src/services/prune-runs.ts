import { AtuinCli, type SearchRule } from "./atuin-cli";
import { VerbPurge, type BareDecision, type JoinedDecision } from "./verb-purge";
import { AuditStore } from "../stores/audit-store";
import { HistoryStore } from "../stores/history-store";
import { getHistoryDb } from "../db/history";
import { envConfig } from "../env-config";

/**
 * The purges that are one atuin call each -- by search rule, by verbs, and
 * dedup -- run the same way whether a route runs them at once or the purge
 * queue runs them in turn (services/purge-jobs): previewed (or checked
 * against the preview the caller confirmed), audited, then deleted.
 *
 * Each answers what its route answers: an HTTP status and a body.
 */
export interface PruneAnswer<Body> {
  status: number;
  body: Body | { message: string; [extra: string]: unknown };
}

/**
 * Asked right before a purge deletes (and between verbs): true once the
 * queue's Stop was pressed, so nothing more is deleted. Routes pass none.
 */
export type ShouldStop = () => boolean;

/** The status of an answer that stopped, as asked, before deleting anything. */
export const STOPPED_BEFORE_DELETE = 499;

const stoppedAnswer = (): PruneAnswer<never> => ({
  status: STOPPED_BEFORE_DELETE,
  body: { message: "Stopped before deleting anything." },
});

/** What a verb purge's caller confirmed for each verb's bare copies (the preview's `perVerb`). */
export interface ExpectedBare {
  verb: string;
  bare: number;
  bareCopies?: string;
  /** The separator forms (`verb;`) the preview listed: only these go, each held to its count and copies. */
  joined?: JoinedDecision[];
}

/** Deletes what `rule` matches, after previewing its scope for the audit log. */
export async function pruneByRule(
  rule: SearchRule,
  actor: string,
  shouldStop?: ShouldStop
): Promise<PruneAnswer<{ success: true; output: string; removed: number }>> {
  if (!rule.query.trim()) {
    // An empty query matches everything; require an explicit rule.
    return { status: 400, body: { message: "Refusing to run a delete with an empty query." } };
  }
  // Capture what is about to go: the deletion propagates to every synced
  // machine and the dashboard cannot undo it.
  let matched: { total: number; unique: number; sample: string[] };
  try {
    matched = await AtuinCli.previewDelete(rule);
  } catch (err) {
    // No preview, no delete: an irreversible deletion of unknown scope is
    // exactly what the preview exists to prevent.
    return {
      status: 503,
      body: {
        message: `Refusing to delete: could not preview the scope first. ${err instanceof Error ? err.message : ""}`.trim(),
      },
    };
  }

  if (shouldStop?.()) return stoppedAnswer();
  const auditId = await AuditStore.begin({
    action: "delete",
    profile: envConfig.PROFILE,
    actor,
    rule,
    matchedCount: matched.total,
    sample: matched.sample,
  });

  const res = await AtuinCli.deleteMatching(rule);
  await AuditStore.complete(auditId, {
    succeeded: res.ok,
    // Zero on failure: the row opened with the previewed count, and a
    // delete that errored removed nothing.
    matchedCount: res.ok && !res.nothingMatched ? matched.total : 0,
    output: (res.stdout || res.stderr).trim(),
  });

  if (!res.ok) return { status: 500, body: { message: res.stderr.trim() || "Delete failed." } };
  // Matched nothing by the time it ran (gone since the preview): none removed.
  return { status: 200, body: { success: true, output: res.stdout.trim(), removed: res.nothingMatched ? 0 : matched.total } };
}

/**
 * Purges whole verbs (VerbPurge). The bare half of each verb is decided
 * before anything is deleted: as the preview the caller confirmed said
 * (`expected`, from Batch Prune), else as it stands now for the whole batch
 * (Analysis). Either way an earlier verb's delete cannot widen a later one;
 * see VerbPurge.plan.
 */
export async function pruneVerbs(
  verbs: string[],
  expected: ExpectedBare[] | undefined,
  actor: string,
  shouldStop?: ShouldStop
): Promise<PruneAnswer<{ removed: number; results: Awaited<ReturnType<typeof VerbPurge.runAll>> }>> {
  let bare: Map<string, BareDecision>;
  if (expected) {
    bare = new Map(
      expected.map((e) => [
        e.verb.trim(),
        { count: e.bare, ...(e.bareCopies ? { copies: e.bareCopies } : {}), ...(e.joined?.length ? { joined: e.joined } : {}) },
      ])
    );
    const uncounted = verbs.filter((v) => !bare.has(v.trim())).length;
    // Which bare copies, not only how many: without the fingerprint a
    // copy synced in for a previewed one would pass the count check.
    const unbound = [...bare.values()].filter((d) => d.count > 0 && d.copies === undefined).length;
    if (uncounted > 0 || unbound > 0) {
      return {
        status: 422,
        body: { message: `${uncounted + unbound} of the verbs have no previewed scope. Preview again before purging.` },
      };
    }
    // Opened before the audit row, so a missing history.db is a 503
    // with nothing left pending in the log.
    getHistoryDb();
  } else {
    // Analysis confirmed a category, whose count and sample never list the
    // separator forms (`cd; rm x`): those stay out of this purge.
    bare = await VerbPurge.plan(verbs, getHistoryDb(), { joined: false });
  }

  if (shouldStop?.()) return stoppedAnswer();
  // Sequential: each delete appends to the record store, and concurrent
  // writers would contend on the same sqlite file.
  const auditId = await AuditStore.begin({
    action: "purge-verbs",
    profile: envConfig.PROFILE,
    actor,
    rule: { verbs, mode: "verb-prefix+bare", bare: Object.fromEntries(bare) },
  });

  // Stopped between verbs, the results cover those done; the log says so.
  const results = await VerbPurge.runAll(verbs, { bare, ...(shouldStop ? { shouldStop } : {}) });

  const removed = results.reduce((n, r) => n + r.removed, 0);
  const kept = results.filter((r) => r.bareKept !== null && r.bareKept > 0);
  // Kept on purpose but not countable: said, rather than left out.
  const uncounted = results.filter((r) => r.ok && r.bareKept === null);
  await AuditStore.complete(auditId, {
    succeeded: results.every((r) => r.ok),
    matchedCount: removed,
    output: [
      ...results.filter((r) => !r.ok).map((r) => `${r.verb}: ${r.message}`),
      ...kept.map((r) => `${r.verb}: ${r.bareKept} bare kept (a longer command starts the same way).`),
      ...uncounted.map((r) => `${r.verb}: ${r.message ?? "bare copies kept; count unknown."}`),
    ].join("\n"),
  });

  // Consistent with dedup and /history/delete-batch: nothing was removed
  // and every verb was refused, so the status line says so.
  const status = results.length > 0 && results.every((r) => !r.ok) ? 500 : 200;
  return { status, body: { removed, results } };
}

/**
 * Runs `atuin history dedup`, revalidated against what the caller saw:
 * history keeps arriving, and dedup run against a newer database would
 * delete entries that were never previewed.
 */
export async function pruneDuplicates(
  expectedFingerprint: string,
  actor: string,
  shouldStop?: ShouldStop
): Promise<PruneAnswer<{ success: true; output: string; removed: number }>> {
  const current = await HistoryStore.duplicatePreview(0);
  // Compared by fingerprint, not by count: a different duplicate set can
  // have the same removable total, and the count alone would wave through
  // a deletion of entries the user never previewed.
  if (expectedFingerprint !== current.fingerprint) {
    return {
      status: 409,
      body: {
        message: "The duplicate set changed since it was previewed. Review the new scope and confirm again.",
        preview: current,
      },
    };
  }

  // The flag probe can be an atuin call of its own: made before the last
  // Stop check, so a Stop pressed during it still deletes nothing.
  await AtuinCli.prepareDedup();
  if (shouldStop?.()) return stoppedAnswer();
  const auditId = await AuditStore.begin({
    action: "dedup",
    profile: envConfig.PROFILE,
    actor,
    matchedCount: current.removable,
  });
  const res = await AtuinCli.dedup();
  await AuditStore.complete(auditId, {
    succeeded: res.ok,
    output: (res.stdout || res.stderr).trim(),
  });
  if (!res.ok) {
    // A 2xx with success:false reads as "done" to anything that checks the
    // status line, including the browser helper.
    return { status: 500, body: { message: (res.stderr || res.stdout).trim() || "Dedup failed." } };
  }
  return { status: 200, body: { success: true, output: res.stdout.trim(), removed: current.removable } };
}
