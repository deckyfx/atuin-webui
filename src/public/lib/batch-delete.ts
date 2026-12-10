/**
 * What the batch deletes (/api/history/delete-batch, /api/secrets/delete)
 * answer, and how the pages that call them report it.
 *
 * Both run the same exact-command delete on the server, so they refuse for
 * the same reasons and with the same messages; the wording of a partial run
 * lives here once rather than drifting between History and Secrets.
 */
import { HttpError } from "./http";

/** A command the server did not delete, as a page names it, and why. */
export interface RefusedLine {
  /** The command as shown to the user: plain on History, masked on Secrets. */
  text: string;
  message: string;
}

/** The counts of a batch delete the server answered with 2xx. */
export interface BatchDeleteSummary {
  /** Commands this request deleted. */
  deleted: number;
  /** Commands already absent when their turn came: neither deleted nor refused. */
  alreadyGone: number;
  removedRows: number;
  total: number;
  refused: RefusedLine[];
}

/** Most refusals a toast names; the rest are counted. */
const REFUSED_SHOWN = 3;

/**
 * One line per command that was not deleted, so a partial run says which
 * ones and why rather than only how many.
 */
export function describeRefused(refused: readonly RefusedLine[]): string {
  // First line of the command, shortened: a toast is no place for a script.
  const short = (text: string) => {
    const first = text.split("\n", 1)[0] ?? "";
    return first.length > 60 || first.length < text.length ? `${first.slice(0, 60)}…` : first;
  };
  const lines = refused.slice(0, REFUSED_SHOWN).map((r) => `${short(r.text)}: ${r.message}`);
  if (refused.length > REFUSED_SHOWN) lines.push(`and ${refused.length - REFUSED_SHOWN} more.`);
  return lines.join("\n");
}

/** The toast for a batch delete the server answered with 2xx. */
export function describeBatchDelete(body: BatchDeleteSummary): string {
  return (
    `Deleted ${body.deleted} of ${body.total} command${body.total === 1 ? "" : "s"} ` +
    `(${body.removedRows.toLocaleString()} entries)` +
    (body.alreadyGone > 0 ? `; ${body.alreadyGone} already gone` : "") +
    (body.refused.length > 0 ? `; ${body.refused.length} not deleted:\n${describeRefused(body.refused)}` : ".")
  );
}

/** A refused item as either endpoint may send it; every field optional. */
interface RefusedFlags {
  outcomeUnknown?: unknown;
  scopeChanged?: unknown;
}

/**
 * True when a batch-delete answer says the scope the user confirmed may no
 * longer be the one on disk, so the next step must be a fresh preview rather
 * than another submission of the same commands.
 *
 * That is atuin failing partway (`outcomeUnknown`, which some entries may
 * have survived and some not) or a command whose scope moved before its turn
 * (`scopeChanged`). Read from the batch-level flag and from each refused
 * item, so it holds whichever of the two a response carries.
 */
export function scopeStale(body: unknown): boolean {
  if (typeof body !== "object" || body === null) return false;
  if ("outcomeUnknown" in body && body.outcomeUnknown === true) return true;
  const refused = "refused" in body ? body.refused : undefined;
  if (!Array.isArray(refused)) return false;
  return refused.some((r: RefusedFlags | null) => r?.outcomeUnknown === true || r?.scopeChanged === true);
}

/**
 * True when a failed delete leaves the confirmation describing a scope that
 * may no longer exist (see scopeStale). A known failure removed nothing and
 * left the scope as previewed, so its confirmation still holds; so does one
 * the request never reached the server for.
 */
export function dropsConfirmation(err: unknown): boolean {
  return err instanceof HttpError && scopeStale(err.body);
}
