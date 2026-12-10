import React, { useCallback, useEffect, useRef, useState } from "react";
import { ShieldAlert, RefreshCw, Trash2, AlertTriangle, X } from "lucide-react";
import { useToastStore } from "../stores/toast-store";
import { getJson, postJson, errorMessage, isArray, hasNumber, HttpError } from "../lib/http";
import { TableRegion } from "../components/TableRegion";
import { StatCard } from "../components/StatCard";

/** One command holding a credential. `masked` is all the browser ever gets. */
interface Finding {
  id: string;
  masked: string;
  occurrences: number;
  hosts: number;
  lastUsed: number;
  patterns: string[];
}

interface Group {
  pattern: string;
  commands: number;
  occurrences: number;
  findings: Finding[];
}

interface Scan {
  scannedCommands: number;
  findingCount: number;
  truncated: boolean;
  groups: Group[];
}

interface Preview {
  total: number;
  deletable: number;
  items: Array<{
    id: string;
    masked: string;
    matched: number;
    overmatches: number;
    /** Why the server could not count this command's scope; refused if set. */
    refusal?: string;
  }>;
  missing: string[];
  /** Sent back with the confirmation; binds it to the scope shown. */
  fingerprint: string;
}

/**
 * Most commands one preview and delete may name: the API's `maxItems` for
 * ids (MAX_COMMAND_BATCH in services/exact-delete.ts, where the cost behind the number
 * is measured). A scan can list up to 2,000, so a group can hold more than
 * one delete takes.
 */
export const MAX_SELECTION = 100;

/**
 * Tells every mounted Secrets page that a delete finished.
 *
 * Module scope, not component state: a delete outlives the page that started
 * it when the user navigates away and back, and the page then on screen may
 * have scanned before the delete finished. Only a signal it listens for can
 * refresh it; the starting instance's own rescan would update a page no
 * longer shown.
 */
const secretsDeleted = new EventTarget();

/** What /api/secrets/delete answers unless every command was refused. */
export interface DeleteResult {
  /** Commands this request deleted. */
  deleted: number;
  /** Commands already absent when their turn came: neither deleted nor refused. */
  alreadyGone: number;
  removedRows: number;
  total: number;
  /** Commands not deleted, masked, each with the server's reason. */
  refused: Array<{ masked: string; message: string }>;
}

/**
 * The selection after a group's checkbox, adding no more than fits in one
 * delete: the group's first findings (the most repeated) up to the limit.
 */
export function selectGroup(
  prev: ReadonlySet<string>,
  ids: readonly string[],
  on: boolean,
  limit: number = MAX_SELECTION
): Set<string> {
  const next = new Set(prev);
  for (const id of ids) {
    if (!on) next.delete(id);
    else if (next.size < limit) next.add(id);
  }
  return next;
}

/**
 * Whether a group's checkbox click adds or removes.
 *
 * Adds while it can still add something: none of the group selected, or part
 * of it with room left under the limit. Otherwise removes the group's
 * selected ids. Driving it from "is every id selected" alone left a group
 * larger than the limit stuck: its first click filled the selection, `all`
 * stayed false, and every later click tried to add again and changed nothing.
 */
export function groupClickAdds(
  selected: ReadonlySet<string>,
  ids: readonly string[],
  limit: number = MAX_SELECTION
): boolean {
  const some = ids.some((id) => selected.has(id));
  const missing = ids.some((id) => !selected.has(id));
  return !some || (missing && selected.size < limit);
}

/**
 * True when a failed delete leaves the confirmation describing a scope that
 * may no longer exist: atuin may have removed entries before failing. The
 * server says so with `outcomeUnknown`; a known failure removed nothing, so
 * the confirmation still holds.
 */
export function dropsConfirmation(err: unknown): boolean {
  if (!(err instanceof HttpError)) return false;
  const body = err.body;
  return typeof body === "object" && body !== null && "outcomeUnknown" in body && body.outcomeUnknown === true;
}

/** The toast for a delete the server answered with 2xx. */
export function describeDelete(body: DeleteResult): string {
  return (
    `Deleted ${body.deleted} of ${body.total} command${body.total === 1 ? "" : "s"} ` +
    `(${body.removedRows.toLocaleString()} entries)` +
    (body.alreadyGone > 0 ? `; ${body.alreadyGone} already gone` : "") +
    (body.refused.length > 0 ? `; ${body.refused.length} not deleted:\n${describeRefused(body.refused)}` : ".")
  );
}

/** Most refusals a toast names; the rest are counted. */
const REFUSED_SHOWN = 3;

/**
 * One line per command that was not deleted, so a partial run says which
 * ones and why rather than only how many.
 */
function describeRefused(refused: DeleteResult["refused"]): string {
  // First line of the command, shortened: a toast is no place for a script.
  const short = (masked: string) => {
    const first = masked.split("\n", 1)[0] ?? "";
    return first.length > 60 || first.length < masked.length ? `${first.slice(0, 60)}…` : first;
  };
  const lines = refused.slice(0, REFUSED_SHOWN).map((r) => `${short(r.masked)}: ${r.message}`);
  if (refused.length > REFUSED_SHOWN) lines.push(`and ${refused.length - REFUSED_SHOWN} more.`);
  return lines.join("\n");
}

const isScan = (v: unknown): boolean =>
  hasNumber("scannedCommands", "findingCount")(v) && isArray((v as Scan).groups);
const isPreview = (v: unknown): boolean =>
  hasNumber("total", "deletable")(v) &&
  isArray((v as Preview).items) &&
  typeof (v as Preview).fingerprint === "string";

/**
 * Finds commands in history that hold a credential, and deletes them.
 *
 * Detection uses atuin's own secret patterns (src/lib/secrets.ts), so this
 * lists what a current atuin client would have refused to record. The server
 * never sends the raw command: rows carry masked text and an opaque id, and
 * deletion names rows by id. It runs through the same exact-command delete as
 * History, with the same preview, confirm and audit entry.
 */
export function SecretsPage() {
  const [scan, setScan] = useState<Scan | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [preview, setPreview] = useState<Preview | null>(null);
  /** The ids the preview covered; the delete sends these, not `selected`. */
  const [previewedIds, setPreviewedIds] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  /** Invalidates an in-flight preview when the selection changes. */
  const previewSeq = useRef(0);
  /** True while a delete is in flight; see changeSelection. */
  const deletingRef = useRef(false);
  /** Invalidates an in-flight scan when a newer one starts. */
  const scanSeq = useRef(0);
  const push = useToastStore((s) => s.push);

  /**
   * Every selection change goes through here, so a preview for an older
   * selection can never arm the confirm. Same contract as HistoryPage.
   */
  const changeSelection = useCallback((update: (prev: Set<string>) => Set<string>) => {
    previewSeq.current += 1;
    setSelected(update);
    setPreview(null);
    setPreviewedIds([]);
    if (!deletingRef.current) setBusy(false);
  }, []);

  const runScan = useCallback(async () => {
    const seq = ++scanSeq.current;
    setLoading(true);
    try {
      const result = await getJson<Scan>("/api/secrets/scan", { expect: isScan });
      if (seq !== scanSeq.current) return;
      setScan(result);
      setLoadError(null);
    } catch (err) {
      if (seq !== scanSeq.current) return;
      setScan(null);
      setLoadError(errorMessage(err, "Scan failed."));
    } finally {
      if (seq === scanSeq.current) setLoading(false);
    }
    // A rescan can drop findings that were selected; ids are only meaningful
    // against the scan that produced them.
    changeSelection(() => new Set());
  }, [changeSelection]);

  useEffect(() => {
    void runScan();
  }, [runScan]);

  // A delete started by an earlier instance of this page (see
  // secretsDeleted) or by this one: rescan either way.
  useEffect(() => {
    const onDeleted = () => void runScan();
    secretsDeleted.addEventListener("deleted", onDeleted);
    return () => secretsDeleted.removeEventListener("deleted", onDeleted);
  }, [runScan]);

  function toggle(id: string) {
    changeSelection((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function toggleGroup(group: Group, on: boolean) {
    changeSelection((prev) =>
      selectGroup(
        prev,
        group.findings.map((f) => f.id),
        on
      )
    );
  }

  async function requestPreview() {
    setBusy(true);
    const seq = ++previewSeq.current;
    const ids = [...selected];
    try {
      const body = await postJson<Preview>("/api/secrets/preview", { ids }, { expect: isPreview });
      if (seq !== previewSeq.current) return;
      setPreviewedIds(ids);
      setPreview(body);
    } catch (err) {
      if (seq !== previewSeq.current) return;
      push("error", errorMessage(err, "Preview failed."));
    } finally {
      if (seq === previewSeq.current) setBusy(false);
    }
  }

  async function confirmDelete() {
    if (!preview) return;
    deletingRef.current = true;
    setBusy(true);
    const seq = previewSeq.current;
    try {
      const body = await postJson<DeleteResult>(
        "/api/secrets/delete",
        {
          ids: previewedIds,
          expectedTotal: preview.total,
          expectedCommands: preview.deletable,
          expectedFingerprint: preview.fingerprint,
        },
        { expect: hasNumber("deleted", "alreadyGone", "removedRows", "total") }
      );
      push(body.refused.length > 0 ? "error" : "success", describeDelete(body));
      // The ids just deleted name nothing now; the confirmation must not stay
      // armed while the rescan runs.
      changeSelection(() => new Set());
      // The rescan is what makes a partial run retryable: whatever was not
      // deleted is listed again under a live id, to select and preview afresh.
      // Signalled rather than called, so it reaches the page on screen even
      // if that is not this instance.
      secretsDeleted.dispatchEvent(new Event("deleted"));
    } catch (err) {
      if (err instanceof HttpError && err.status === 409) {
        // Not a failure: the scope moved. Show the new numbers and ask again,
        // unless the selection has changed meanwhile.
        const fresh = (err.body as { preview?: unknown })?.preview;
        if (seq === previewSeq.current && isPreview(fresh)) {
          setPreview(fresh as Preview);
        }
        push("error", errorMessage(err, "The selection changed since it was previewed."));
        return;
      }
      // A deletion that did not happen must never clear the selection as
      // though it had. One that may have half happened drops the
      // confirmation, though: its counts may be stale, and the next click
      // must fetch a fresh preview rather than resubmit them.
      if (dropsConfirmation(err)) changeSelection((prev) => prev);
      push("error", errorMessage(err, "Delete failed."));
    } finally {
      deletingRef.current = false;
      setBusy(false);
    }
  }

  const blocked = preview?.items.filter((i) => i.overmatches > 0 || i.refusal !== undefined) ?? [];
  // Stated and enforced here rather than trimmed silently: a delete that
  // quietly covered only part of the selection would read as all of it.
  const overLimit = selected.size - MAX_SELECTION;

  return (
    <div className="p-4 sm:p-8 space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-ink mb-1 flex items-center gap-2">
          <ShieldAlert size={22} className="text-ink-muted" aria-hidden="true" />
          Secrets
        </h1>
        <p className="text-ink-subtle text-sm max-w-3xl">
          Commands in history that contain a credential, found with atuin's own secret patterns —
          what a current atuin client would have refused to record. Values are masked here and
          never sent to the browser. Deleting removes every occurrence of a command, on every synced
          machine. One delete takes up to {MAX_SELECTION} commands, since each is checked against the
          whole history; a group's checkbox selects its most repeated ones first.
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <button
          onClick={() => void runScan()}
          disabled={loading || busy}
          className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-raised px-3 py-1.5 text-sm text-ink-muted hover:bg-hover hover:text-ink disabled:opacity-50"
        >
          <RefreshCw size={14} aria-hidden="true" className={loading ? "motion-safe:animate-spin" : ""} />
          {loading ? "Scanning…" : "Rescan"}
        </button>
        {loadError && (
          <p role="alert" className="text-sm text-danger">
            {loadError}
          </p>
        )}
      </div>

      {scan && (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
          <StatCard label="Commands scanned" value={scan.scannedCommands.toLocaleString()} sub="distinct, live" />
          <StatCard
            label="Holding a secret"
            value={scan.findingCount.toLocaleString()}
            tone={scan.findingCount > 0 ? "danger" : "default"}
            sub={scan.truncated ? "most repeated shown" : undefined}
          />
          <StatCard label="Kinds of secret" value={scan.groups.length} />
        </div>
      )}

      {/* Selection toolbar, sticky like History's so the action stays in
          reach while scrolling a long list. */}
      {selected.size > 0 && (
        <div className="sticky top-12 z-20 rounded-lg border border-warn/30 bg-warn-soft px-4 py-2.5">
          <div className="flex flex-wrap items-center gap-3">
            <span className="text-sm font-medium text-warn">
              {selected.size} command{selected.size === 1 ? "" : "s"} selected
            </span>
            <span className="flex-1" />
            {overLimit > 0 ? (
              <span className="text-xs text-danger" role="status">
                One delete takes at most {MAX_SELECTION} commands; deselect {overLimit}.
              </span>
            ) : (
              selected.size === MAX_SELECTION && (
                <span className="text-xs text-ink-muted" role="status">
                  One delete takes at most {MAX_SELECTION} commands; delete these, then select more.
                </span>
              )
            )}
            {!preview ? (
              <button
                onClick={() => void requestPreview()}
                disabled={busy || overLimit > 0}
                className="inline-flex items-center gap-1.5 rounded-lg border border-danger/40 bg-danger-soft px-3 py-1.5 text-xs font-medium text-danger hover:brightness-110 disabled:opacity-50"
              >
                <Trash2 size={13} aria-hidden="true" />
                {busy ? "Checking…" : "Delete…"}
              </button>
            ) : (
              <>
                <span className="inline-flex items-center gap-1.5 text-xs text-danger" role="status">
                  <AlertTriangle size={13} aria-hidden="true" />
                  {preview.deletable === 0
                    ? "Nothing here can be deleted; see below."
                    : `${preview.total.toLocaleString()} ${preview.total === 1 ? "entry" : "entries"} across ${
                        preview.deletable
                      } command${preview.deletable === 1 ? "" : "s"}. Propagates to every machine. Sure?`}
                </span>
                <button
                  onClick={() => void confirmDelete()}
                  disabled={busy || preview.deletable === 0}
                  className="rounded-lg bg-danger px-3 py-1.5 text-xs font-medium text-surface disabled:opacity-50"
                >
                  {busy ? "Deleting…" : "Yes, delete"}
                </button>
                <button
                  onClick={() => changeSelection((prev) => new Set(prev))}
                  className="rounded-lg px-2 py-1.5 text-xs text-ink-muted hover:text-ink"
                >
                  Cancel
                </button>
              </>
            )}
            <button
              onClick={() => changeSelection(() => new Set())}
              aria-label="Clear selection"
              className="rounded-md p-1 text-ink-subtle hover:text-ink"
            >
              <X size={14} aria-hidden="true" />
            </button>
          </div>
          {preview && (blocked.length > 0 || preview.missing.length > 0) && (
            <ul className="mt-2 space-y-1 text-xs text-ink-muted">
              {preview.missing.length > 0 && (
                <li>
                  {preview.missing.length} selected command
                  {preview.missing.length === 1 ? " is" : "s are"} gone or no longer hold a secret; skipped.
                </li>
              )}
              {blocked.map((b) => (
                <li key={b.id}>
                  Skipped <code className="font-mono break-all">{b.masked}</code>:{" "}
                  {b.refusal ?? (
                    <>
                      atuin can only delete by prefix, and that would also remove {b.overmatches} other
                      entr{b.overmatches === 1 ? "y" : "ies"} (longer commands, case variants or wildcard
                      matches).
                    </>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {scan && scan.groups.length === 0 && !loading && (
        <p className="text-sm text-ink-subtle">No commands in history match atuin's secret patterns.</p>
      )}

      {scan?.groups.map((group) => {
        const ids = group.findings.map((f) => f.id);
        const all = ids.every((id) => selected.has(id));
        const some = ids.some((id) => selected.has(id));
        const headingId = `secret-group-${group.pattern.replace(/\W+/g, "-").toLowerCase()}`;
        return (
          <section key={group.pattern} aria-labelledby={headingId} className="space-y-2">
            <div className="flex items-center gap-3">
              <input
                type="checkbox"
                checked={all}
                ref={(el) => {
                  // Partial selections would read as "none" without this.
                  if (el) el.indeterminate = some && !all;
                }}
                onChange={() => toggleGroup(group, groupClickAdds(selected, ids))}
                aria-label={`Select every ${group.pattern} command`}
                className="cursor-pointer"
              />
              <h2 id={headingId} className="text-sm font-semibold text-ink">
                {group.pattern}
              </h2>
              <span className="text-xs text-ink-subtle">
                {group.commands} command{group.commands === 1 ? "" : "s"} ·{" "}
                {group.occurrences.toLocaleString()} entr{group.occurrences === 1 ? "y" : "ies"}
              </span>
            </div>
            <TableRegion label={`${group.pattern} findings`}>
              <table data-stack aria-label={`${group.pattern} findings`} className="w-full text-sm">
                <thead className="bg-raised text-ink-subtle text-xs uppercase tracking-wider">
                  <tr>
                    <th className="w-10 px-3 py-2"><span className="sr-only">Select</span></th>
                    <th className="text-left px-4 py-2 font-medium">Command (masked)</th>
                    <th className="text-right px-4 py-2 font-medium w-24">Entries</th>
                    <th className="text-right px-4 py-2 font-medium w-20">Hosts</th>
                    <th className="text-left px-4 py-2 font-medium w-44">Last used</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {group.findings.map((f) => {
                    const isSelected = selected.has(f.id);
                    return (
                      <tr key={f.id} className={isSelected ? "bg-warn-soft/40" : "hover:bg-hover"}>
                        <td className="px-3 py-2 align-top">
                          <input
                            type="checkbox"
                            checked={isSelected}
                            onChange={() => toggle(f.id)}
                            aria-label={`Select ${f.masked.slice(0, 60)}`}
                            className="cursor-pointer"
                          />
                        </td>
                        <td data-label="Command" className="px-4 py-2">
                          <code className="block font-mono text-xs text-ink break-all line-clamp-3">
                            {f.masked}
                          </code>
                          {f.patterns.length > 1 && (
                            <p className="mt-0.5 text-[11px] text-ink-subtle">
                              Also: {f.patterns.slice(1).join(", ")}
                            </p>
                          )}
                        </td>
                        <td data-label="Entries" className="px-4 py-2 text-right text-xs tabular-nums text-ink-muted">
                          {f.occurrences.toLocaleString()}
                        </td>
                        <td data-label="Hosts" className="px-4 py-2 text-right text-xs tabular-nums text-ink-muted">
                          {f.hosts}
                        </td>
                        <td data-label="Last used" className="px-4 py-2 text-xs text-ink-subtle">
                          {new Date(f.lastUsed).toLocaleString()}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </TableRegion>
          </section>
        );
      })}
    </div>
  );
}
