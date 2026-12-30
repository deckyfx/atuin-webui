/** One verb's outcome, as /api/prune/execute-verbs answers it. */
export interface VerbPurgeOutcome {
  verb: string;
  ok: boolean;
  removed: number;
  message?: string;
  outcomeUnknown?: boolean;
}

/** The answer of /api/prune/execute-verbs, on a 2xx and on its all-refused 500 alike. */
export interface VerbPurgeAnswer {
  removed: number;
  results: VerbPurgeOutcome[];
}

/** Whether a failed request's body is a purge answer, not some other error. */
export function isVerbPurgeAnswer(body: unknown): body is VerbPurgeAnswer {
  const b = body as Partial<VerbPurgeAnswer> | null | undefined;
  return typeof b?.removed === "number" && Array.isArray(b.results);
}

/**
 * What a verb purge did, for the page: the entries removed, then each verb
 * that was refused with its reason, so a refusal (a count that moved since
 * the preview, say) reads as what happened and the next step is a fresh
 * preview, not a resubmission of the stale one.
 */
export function describeVerbPurge(answer: VerbPurgeAnswer): string {
  const refused = answer.results.filter((r) => !r.ok);
  const lead = `Purged ${answer.removed.toLocaleString()} entries`;
  if (refused.length === 0) return `${lead}.`;
  const unknown = refused.some((r) => r.outcomeUnknown);
  return [
    `${lead}; ${refused.length} command(s) refused${unknown ? ", and atuin may have removed more" : ""}. Preview again before retrying.`,
    ...refused.map((r) => `${r.verb}: ${r.message ?? "refused"}`),
  ].join("\n");
}
