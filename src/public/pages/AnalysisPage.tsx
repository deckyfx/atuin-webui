import React, { useCallback, useEffect, useRef, useState } from "react";
import { ChartPie, Trash2, Eye, AlertTriangle, X, Info } from "lucide-react";
import { Card, Skeleton } from "../components/Card";
import { getJson, postJson, errorMessage, hasNumber, HttpError } from "../lib/http";
import { useToastStore, type ToastKind } from "../stores/toast-store";

interface Category {
  id: string;
  label: string;
  description: string;
  cost: string;
  count: number;
  purgeable: boolean;
  why?: string;
  mechanism: "rule" | "verbs" | "dedup" | "exact" | "none";
  /** A broader second purge offered on the same card (duplicates: keep one per command). */
  alternative?: { kind: "keep-newest"; label: string; cost: string };
}

/** One planned command of "keep one per command": its newest copy and how many older ones go. */
interface KeepNewestEntry {
  command: string;
  /** atuin's nanosecond timestamp, as text. */
  newest: string;
  older: number;
  /** Which older copies go, fingerprinted; sent back so only those do. */
  olderCopies: string;
}

/** The plan GET /api/history/keep-newest/preview answers, which the purge is held to. */
interface KeepNewestPreview {
  plan: KeepNewestEntry[];
  removable: number;
  commands: number;
  excluded: Record<"sameSecond" | "overmatch", { commands: number; copies: number }>;
  /** Where the next preview continues; null when this one reached the end. */
  next: string | null;
  /** Repeated commands past `next`, not yet checked. */
  unchecked: number;
}

/** Commands per keep-newest request: progress shows between requests. */
const KEEP_NEWEST_BATCH = 50;

interface FuzzyResult {
  threshold: number;
  clusters: number;
  removable: number;
  sample: Array<{ keep: string; remove: string[]; worst: number }>;
}

interface Analysis {
  total: number;
  remaining: number;
  categories: Category[];
}

/** What /api/history/delete-batch answers when not every command was refused. */
/** Why a purge loop stopped early; see {@link purgeStop}. */
type PurgeStop = "refused" | "uncertain" | "changed" | "repeated";

interface BatchBody {
  deleted?: number;
  alreadyGone?: number;
  outcomeUnknown?: boolean;
  refused?: Array<{ command: string; message?: string; outcomeUnknown?: boolean; scopeChanged?: boolean }>;
}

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
 *   since the near-duplicate purge has no Stop button.
 */
export function purgeStop(
  body: BatchBody,
  batch: readonly string[],
  previous: readonly string[] | null
): PurgeStop | null {
  if (!body.deleted && !body.alreadyGone) return "refused";
  const refused = body.refused ?? [];
  if (body.outcomeUnknown === true || refused.some((r) => r.outcomeUnknown === true)) return "uncertain";
  if (refused.some((r) => r.scopeChanged === true)) return "changed";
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
): { kind: ToastKind; text: string } {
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

/** How long an exact-delete category takes, roughly, at ~2 CLI calls each. */
function estimateMinutes(distinct: number): number {
  return Math.max(1, Math.round((distinct * 2 * 0.35) / 60));
}

/**
 * What the history is made of, and what can be removed.
 *
 * Counts come from SQL because they must be exact and instant. What a purge
 * actually removes is whatever the atuin CLI matches at confirm time, and that
 * number — not the one on the card — is what the confirmation shows. The two
 * can differ: SQL sees the database, atuin applies its own matching.
 */
export function AnalysisPage() {
  const [analysis, setAnalysis] = useState<Analysis | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [sample, setSample] = useState<{ id: string; lines: string[] } | null>(null);
  const [confirming, setConfirming] = useState<{ id: string; count: number } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [progress, setProgress] = useState<string | null>(null);
  /** The armed preview, and the `after` it was taken from (to step back to). */
  const [keepNewest, setKeepNewest] = useState<(KeepNewestPreview & { from: string | null }) | null>(null);
  /** Where "keep one per command" continues: the last preview's `next`. */
  const [keepNewestNext, setKeepNewestNext] = useState<string | null>(null);
  /** A keep-newest preview is in flight: one at a time, see previewKeepNewest. */
  const [keepNewestPreviewing, setKeepNewestPreviewing] = useState(false);
  /** Only the newest preview request may arm the plan or move the cursor. */
  const keepNewestSeq = useRef(0);
  const push = useToastStore((s) => s.push);
  const seq = useRef(0);
  const cancelRef = useRef(false);

  // Near-duplicates are computed on demand: the pass is ~1.5s over the whole
  // history, which is fine for a button and wrong for a page load.
  const [threshold, setThreshold] = useState(0.9);
  const [fuzzy, setFuzzy] = useState<FuzzyResult | null>(null);
  const [fuzzyBusy, setFuzzyBusy] = useState(false);
  const [fuzzyConfirm, setFuzzyConfirm] = useState(false);
  const fuzzySeq = useRef(0);

  const load = useCallback(() => {
    const mine = ++seq.current;
    getJson<Analysis>("/api/history/analysis", { expect: hasNumber("total", "remaining") })
      .then((a) => {
        if (mine !== seq.current) return;
        setAnalysis(a);
        setLoadError(null);
      })
      .catch((err) => {
        if (mine !== seq.current) return;
        setLoadError(errorMessage(err, "Could not analyse the history"));
      });
  }, []);

  useEffect(load, [load]);

  async function showSample(id: string) {
    setSample(null);
    try {
      const body = await getJson<{ sample: string[] }>(`/api/history/analysis/${id}/sample`);
      setSample({ id, lines: body.sample });
    } catch (err) {
      push("error", errorMessage(err, "Could not read a sample."));
    }
  }

  /** Runs the purge the server said this category supports. */
  async function purge(c: Category) {
    setBusy(c.id);
    setProgress(null);
    try {
      let removed = 0;
      // Set when the loop ends early; the toast there says how, so no success follows.
      let halted = false;

      if (c.mechanism === "dedup") {
        const pre = await getJson<{ removable: number; fingerprint: string }>(
          "/api/dedup/preview",
          { expect: hasNumber("removable") }
        );
        await postJson("/api/dedup", { expectedFingerprint: pre.fingerprint });
        removed = pre.removable;
      } else if (c.mechanism === "verbs") {
        const plan = await getJson<{ purge: { verbs: string[] } }>(
          `/api/history/analysis/${c.id}/plan`
        );
        const body = await postJson<{ removed: number }>("/api/prune/execute-verbs", {
          verbs: plan.purge.verbs,
        });
        removed = body.removed ?? 0;
      } else if (c.mechanism === "rule") {
        const plan = await getJson<{ purge: { rule: unknown } }>(
          `/api/history/analysis/${c.id}/plan`
        );
        await postJson("/api/prune/execute", plan.purge.rule);
        removed = c.count;
      } else if (c.mechanism === "exact") {
        // Deleted in batches of distinct commands: atuin cannot match "is
        // multi-line", so each command goes individually.
        // The category goes along, so the server re-checks its per-copy rule
        // (Agent-run: no copy a person typed) right before each delete.
        ({ removed, halted } = await exactLoop(
          `/api/history/analysis/${c.id}/commands?limit=50`,
          "/api/history/delete-batch",
          c.id
        ));
      }

      if (!halted) push("success", `Removed ${removed.toLocaleString()} from ${c.label}.`);
      setConfirming(null);
      load();
    } catch (err) {
      push("error", errorMessage(err, "Purge failed."));
    } finally {
      setBusy(null);
      setProgress(null);
    }
  }

  /**
   * Fetches a batch of commands from `listUrl` and posts it to `deleteUrl`
   * until none are left, Stop is pressed, or purgeStop says to stop.
   * Smaller batches than the cap: progress is only visible between requests,
   * and a 200-command batch left the UI silent for minutes.
   */
  async function exactLoop(
    listUrl: string,
    deleteUrl: string,
    category: string
  ): Promise<{ removed: number; halted: boolean }> {
    cancelRef.current = false;
    let removed = 0;
    let previous: string[] | null = null;
    for (;;) {
      if (cancelRef.current) {
        push("info", `Stopped after ${removed.toLocaleString()}.`);
        return { removed, halted: true };
      }
      const batch = await getJson<{ commands: string[]; distinct: number }>(listUrl);
      if (batch.commands.length === 0) return { removed, halted: false };
      setProgress(`${removed.toLocaleString()} removed · ${batch.distinct.toLocaleString()} distinct left`);
      const body = await postJson<BatchBody>(deleteUrl, { commands: batch.commands, category });
      removed += body.deleted ?? 0;
      // Every command in the batch refused means the remainder cannot be
      // removed either — stop rather than re-fetch the same head forever.
      const stop = purgeStop(body, batch.commands, previous);
      if (stop) {
        const toast = describePurgeStop(stop, removed, batch.commands.length, "commands");
        push(toast.kind, toast.text);
        return { removed, halted: true };
      }
      previous = batch.commands;
    }
  }

  /**
   * Previews "keep one per command", which arms its confirmation. With
   * `after` (a previous preview's `next`) it continues past the commands
   * already checked, so a stretch of refused ones is never checked twice.
   */
  async function previewKeepNewest(after: string | null = keepNewestNext) {
    // One preview at a time, and a superseded one never lands: a second
    // answer read after a purge had begun would replace the cursor with one
    // past commands that purge never processed, and the next preview would
    // skip them.
    if (keepNewestPreviewing) return;
    const mine = ++keepNewestSeq.current;
    setKeepNewestPreviewing(true);
    setKeepNewest(null);
    try {
      const expect = (v: unknown) =>
        hasNumber("removable", "commands", "unchecked")(v) && Array.isArray((v as KeepNewestPreview).plan);
      const preview =
        after === null
          ? await getJson<KeepNewestPreview>("/api/history/keep-newest/preview", { expect })
          : await postJson<KeepNewestPreview>("/api/history/keep-newest/preview", { after }, { expect });
      if (mine !== keepNewestSeq.current) return;
      setKeepNewest({ ...preview, from: after });
      setKeepNewestNext(preview.next);
    } catch (err) {
      if (mine === keepNewestSeq.current) push("error", errorMessage(err, "Could not preview."));
    } finally {
      if (mine === keepNewestSeq.current) setKeepNewestPreviewing(false);
    }
  }

  /**
   * Runs "keep one per command" over the previewed plan, and only it: each
   * batch carries its entries' newest copy and older count, and the server
   * skips any that moved. Refusals and skips are counted, not fatal: the
   * plan is finite, so there is no batch to loop on.
   */
  async function purgeKeepNewest(preview: KeepNewestPreview & { from: string | null }) {
    setBusy("keep-newest");
    setProgress(null);
    cancelRef.current = false;
    let thinned = 0;
    let gone = 0;
    let refused = 0;
    let changed = 0;
    let stopped: string | null = null;
    try {
      for (let i = 0; i < preview.plan.length; i += KEEP_NEWEST_BATCH) {
        if (cancelRef.current) {
          stopped = "Stopped";
          break;
        }
        setProgress(`${i.toLocaleString()} of ${preview.plan.length.toLocaleString()} commands done`);
        const batch = preview.plan.slice(i, i + KEEP_NEWEST_BATCH);
        let body: BatchBody;
        try {
          body = await postJson<BatchBody>("/api/history/keep-newest", { commands: batch });
        } catch (err) {
          // Every command in the batch refused is a 500 carrying the same
          // per-command answers: counted like any other batch.
          if (err instanceof HttpError && err.status === 500 && Array.isArray((err.body as BatchBody | undefined)?.refused)) {
            body = err.body as BatchBody;
          } else {
            throw err;
          }
        }
        thinned += body.deleted ?? 0;
        gone += body.alreadyGone ?? 0;
        changed += (body.refused ?? []).filter((r) => r.scopeChanged).length;
        refused += (body.refused ?? []).filter((r) => !r.scopeChanged).length;
        if (body.outcomeUnknown || (body.refused ?? []).some((r) => r.outcomeUnknown)) {
          stopped = "Stopped: atuin failed partway through a delete and may have removed more";
          break;
        }
      }
      const parts = [`kept the newest copy of ${thinned.toLocaleString()} commands`];
      if (gone > 0) parts.push(`${gone.toLocaleString()} already down to one`);
      if (changed > 0) parts.push(`${changed.toLocaleString()} changed since the preview and were left alone`);
      if (refused > 0) parts.push(`${refused.toLocaleString()} refused (see the Audit Log)`);
      const text = `${stopped ? `${stopped}: ` : ""}${parts.join("; ")}.`;
      push(stopped || refused > 0 ? "error" : changed > 0 ? "info" : "success", text.charAt(0).toUpperCase() + text.slice(1));
      // A run that did not get through its plan, or left commands that
      // changed under it, is previewed again from where it started, so
      // nothing it planned is skipped by the continuation.
      if (stopped || changed > 0) setKeepNewestNext(preview.from);
      setKeepNewest(null);
      load();
    } catch (err) {
      push("error", errorMessage(err, "Purge failed."));
    } finally {
      setBusy(null);
      setProgress(null);
    }
  }

  async function scanFuzzy(t: number) {
    const mine = ++fuzzySeq.current;
    setFuzzyBusy(true);
    setFuzzyConfirm(false);
    try {
      const body = await getJson<FuzzyResult>(
        `/api/history/near-duplicates?threshold=${t}`,
        { expect: hasNumber("removable", "clusters") }
      );
      if (mine !== fuzzySeq.current) return;
      setFuzzy(body);
    } catch (err) {
      if (mine !== fuzzySeq.current) return;
      push("error", errorMessage(err, "Could not scan for near-duplicates."));
    } finally {
      if (mine === fuzzySeq.current) setFuzzyBusy(false);
    }
  }

  async function purgeFuzzy() {
    setFuzzyBusy(true);
    try {
      let removed = 0;
      let stopped: { kind: ToastKind; text: string } | null = null;
      let previous: string[] | null = null;
      for (;;) {
        const batch = await getJson<{ commands: string[] }>(
          `/api/history/near-duplicates/commands?threshold=${threshold}`
        );
        if (batch.commands.length === 0) break;
        const body = await postJson<BatchBody>("/api/history/delete-batch", {
          commands: batch.commands,
        });
        removed += body.deleted ?? 0;
        const stop = purgeStop(body, batch.commands, previous);
        if (stop) {
          stopped = describePurgeStop(stop, removed, batch.commands.length, "near-duplicates");
          break;
        }
        previous = batch.commands;
      }
      // A stalled purge is reported as one, as the category purge does:
      // "Removed 0 near-duplicates." read as a success.
      if (stopped) {
        push(stopped.kind, stopped.text);
      } else {
        push("success", `Removed ${removed.toLocaleString()} near-duplicates.`);
      }
      setFuzzy(null);
      setFuzzyConfirm(false);
      load();
    } catch (err) {
      push("error", errorMessage(err, "Purge failed."));
    } finally {
      setFuzzyBusy(false);
    }
  }

  const pct = (n: number) => (analysis?.total ? (n / analysis.total) * 100 : 0);

  return (
    <div className="p-8 max-w-4xl space-y-6">
      <header>
        <h1 className="text-2xl font-bold text-ink flex items-center gap-2">
          <ChartPie size={22} className="text-ink-muted" />
          What the history is made of
        </h1>
        <p className="text-ink-muted text-sm mt-1">
          {analysis
            ? `${analysis.total.toLocaleString()} commands — ${analysis.remaining.toLocaleString()} of them real work.`
            : "Analysing…"}
        </p>
      </header>

      {loadError && (
        <p role="alert" className="text-danger text-sm bg-danger-soft border border-danger/30 rounded-lg px-4 py-3">
          {loadError}
        </p>
      )}

      {!analysis && !loadError && <Skeleton height={320} />}

      {analysis && (
        <>
          <Card title="Composition" sub="Each command is counted once, in the order below">
            <div className="flex h-3 rounded-full overflow-hidden bg-hover mb-4">
              {analysis.categories.map((c, i) => (
                <span
                  key={c.id}
                  title={`${c.label}: ${c.count.toLocaleString()}`}
                  style={{ width: `${pct(c.count)}%`, backgroundColor: `var(--c-series-${(i % 3) + 1})` }}
                />
              ))}
              <span style={{ width: `${pct(analysis.remaining)}%` }} className="bg-brand/40" />
            </div>
            <div className="flex flex-wrap gap-x-5 gap-y-1 text-xs text-ink-muted">
              {analysis.categories.map((c, i) => (
                <span key={c.id} className="inline-flex items-center gap-1.5">
                  <span
                    className="h-2 w-2 rounded-sm"
                    style={{ backgroundColor: `var(--c-series-${(i % 3) + 1})` }}
                  />
                  {c.label} {pct(c.count).toFixed(1)}%
                </span>
              ))}
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2 w-2 rounded-sm bg-brand/40" />
                Real work {pct(analysis.remaining).toFixed(1)}%
              </span>
            </div>
          </Card>

          <Card
            title="Near-duplicates"
            sub="Commands that differ only slightly — a changed flag, a renamed argument"
          >
            <div className="flex items-center gap-4">
              <label htmlFor="fuzzy-threshold" className="text-xs text-ink-muted shrink-0">
                Similarity
              </label>
              <input
                id="fuzzy-threshold"
                type="range"
                min={0.5}
                max={1}
                step={0.05}
                value={threshold}
                onChange={(e) => {
                  setThreshold(Number(e.target.value));
                  // The old result describes a different threshold; showing it
                  // beside the new number would misstate what a purge removes.
                  setFuzzy(null);
                  setFuzzyConfirm(false);
                }}
                className="flex-1 accent-current"
              />
              <span className="w-12 text-right text-sm font-medium text-ink tabular-nums">
                {Math.round(threshold * 100)}%
              </span>
              <button
                onClick={() => void scanFuzzy(threshold)}
                disabled={fuzzyBusy}
                className="inline-flex items-center gap-1.5 rounded-lg border border-line px-3 py-1.5 text-xs text-ink-muted hover:text-ink hover:bg-hover disabled:opacity-50"
              >
                <Eye size={13} />
                {fuzzyBusy ? "Scanning…" : "Scan"}
              </button>
            </div>

            <p className="text-xs text-ink-subtle mt-2">
              100% is an exact match. Lower admits looser pairs — at 70% a changed
              hostname or flag still counts as the same command.
            </p>

            {fuzzy && (
              <div className="mt-4">
                <p className="text-sm text-ink">
                  <span className="font-semibold">{fuzzy.removable.toLocaleString()}</span>{" "}
                  removable across {fuzzy.clusters.toLocaleString()} clusters, keeping one
                  of each.
                </p>

                {fuzzy.sample.length > 0 && (
                  <div className="mt-3 max-h-56 overflow-y-auto rounded-lg bg-surface border border-line p-2.5 space-y-2">
                    <p className="text-[10px] uppercase tracking-wider text-ink-subtle">
                      Loosest matches at this threshold — the ones to check
                    </p>
                    {fuzzy.sample.map((cl, i) => (
                      <div key={i} className="text-xs">
                        <code className="block font-mono text-ink-muted truncate">
                          keep: {cl.keep.split("\n")[0]}
                        </code>
                        {cl.remove.map((r, j) => (
                          <code key={j} className="block font-mono text-ink-subtle truncate pl-4">
                            drop: {r.split("\n")[0]}{" "}
                            <span className="opacity-60">({Math.round(cl.worst * 100)}%)</span>
                          </code>
                        ))}
                      </div>
                    ))}
                  </div>
                )}

                {fuzzy.removable > 0 &&
                  (fuzzyConfirm ? (
                    <div className="mt-3 rounded-lg border border-danger/40 bg-danger-soft p-3">
                      <p className="text-xs text-danger inline-flex items-center gap-1.5">
                        <AlertTriangle size={13} />
                        Removes {fuzzy.removable.toLocaleString()} commands on every synced
                        machine. There is no undo.
                      </p>
                      <div className="flex items-center gap-2 mt-3">
                        <button
                          onClick={() => void purgeFuzzy()}
                          disabled={fuzzyBusy}
                          className="rounded-lg bg-danger px-3 py-1.5 text-xs font-medium text-surface disabled:opacity-50"
                        >
                          {fuzzyBusy ? "Removing…" : "Yes, purge"}
                        </button>
                        <button
                          onClick={() => setFuzzyConfirm(false)}
                          disabled={fuzzyBusy}
                          className="inline-flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs text-ink-muted hover:text-ink"
                        >
                          <X size={13} />
                          Cancel
                        </button>
                      </div>
                    </div>
                  ) : (
                    <button
                      onClick={() => setFuzzyConfirm(true)}
                      disabled={fuzzyBusy}
                      className="mt-3 inline-flex items-center gap-1.5 rounded-lg border border-danger/40 bg-danger-soft px-3 py-1.5 text-xs font-medium text-danger disabled:opacity-50 hover:brightness-110"
                    >
                      <Trash2 size={13} />
                      Purge {fuzzy.removable.toLocaleString()}…
                    </button>
                  ))}
              </div>
            )}
          </Card>

          {analysis.categories.map((c) => (
            <div key={c.id} className="rounded-xl border border-line bg-raised p-5">
              <div className="flex items-start justify-between gap-4">
                <div className="min-w-0">
                  <h2 className="text-sm font-semibold text-ink">
                    {c.label}{" "}
                    <span className="text-ink-subtle font-normal">
                      — {c.count.toLocaleString()} ({pct(c.count).toFixed(1)}%)
                    </span>
                  </h2>
                  <p className="text-xs text-ink-muted mt-1">{c.description}</p>
                  <p className="text-xs text-ink-subtle mt-1.5">
                    <span className="font-medium">What you lose:</span> {c.cost}
                  </p>
                  {c.mechanism === "exact" && (
                    <p className="text-xs text-warn mt-1.5 inline-flex items-start gap-1.5">
                      <Info size={13} className="shrink-0 mt-0.5" />
                      Removed one command at a time — atuin cannot match this as a
                      search. Roughly {estimateMinutes(c.count)} min.
                    </p>
                  )}
                  {!c.purgeable && c.why && (
                    <p className="text-xs text-ink-subtle mt-1.5 inline-flex items-start gap-1.5">
                      <Info size={13} className="shrink-0 mt-0.5" />
                      {c.why}
                    </p>
                  )}
                </div>

                <div className="flex shrink-0 gap-2">
                  <button
                    onClick={() => void showSample(c.id)}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-line px-2.5 py-1.5 text-xs text-ink-muted hover:text-ink hover:bg-hover"
                  >
                    <Eye size={13} />
                    Sample
                  </button>
                  {c.purgeable && c.count > 0 && (
                    <button
                      onClick={() => setConfirming({ id: c.id, count: c.count })}
                      disabled={busy !== null}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-danger/40 bg-danger-soft px-2.5 py-1.5 text-xs font-medium text-danger disabled:opacity-50 hover:brightness-110"
                    >
                      <Trash2 size={13} />
                      Purge
                    </button>
                  )}
                </div>
              </div>

              {c.alternative?.kind === "keep-newest" && (
                <div className="mt-4 pt-3 border-t border-line">
                  <div className="flex items-start justify-between gap-4">
                    <div className="min-w-0">
                      <h3 className="text-xs font-semibold text-ink">{c.alternative.label}</h3>
                      <p className="text-xs text-ink-muted mt-1">
                        The dedup above only merges copies run in the same directory on the same
                        machine. This keeps just the newest copy of each command, wherever it ran.
                      </p>
                      <p className="text-xs text-ink-subtle mt-1.5">
                        <span className="font-medium">What you lose:</span> {c.alternative.cost}
                      </p>
                    </div>
                    {!keepNewest && (
                      <button
                        onClick={() => void previewKeepNewest()}
                        title={keepNewestNext ? "Continues after the commands already checked" : undefined}
                        disabled={busy !== null || keepNewestPreviewing}
                        className="shrink-0 inline-flex items-center gap-1.5 rounded-lg border border-line px-2.5 py-1.5 text-xs text-ink-muted hover:text-ink hover:bg-hover disabled:opacity-50"
                      >
                        <Eye size={13} />
                        Preview
                      </button>
                    )}
                  </div>
                  {keepNewest && (
                    <div className="mt-3 rounded-lg border border-danger/40 bg-danger-soft p-3">
                      <p className="text-xs text-danger inline-flex items-center gap-1.5">
                        <AlertTriangle size={13} />
                        {keepNewest.removable > 0
                          ? `Removes ${keepNewest.removable.toLocaleString()} older copies of ${keepNewest.commands.toLocaleString()} commands on every synced machine. There is no undo.`
                          : "Nothing to remove here."}
                      </p>
                      {(keepNewest.excluded.sameSecond.commands > 0 || keepNewest.excluded.overmatch.commands > 0) && (
                        <p className="text-xs text-ink-muted mt-1.5">
                          Left out, because atuin cannot delete them without taking more:{" "}
                          {[
                            keepNewest.excluded.sameSecond.commands > 0 &&
                              `${keepNewest.excluded.sameSecond.commands.toLocaleString()} commands (${keepNewest.excluded.sameSecond.copies.toLocaleString()} copies) with an older copy in the same second as the newest`,
                            keepNewest.excluded.overmatch.commands > 0 &&
                              `${keepNewest.excluded.overmatch.commands.toLocaleString()} commands (${keepNewest.excluded.overmatch.copies.toLocaleString()} copies) that a longer command starts with`,
                          ]
                            .filter(Boolean)
                            .join("; ")}
                          .
                        </p>
                      )}
                      {keepNewest.next !== null && (
                        <p className="text-xs text-ink-muted mt-1.5">
                          {keepNewest.unchecked.toLocaleString()} more repeated commands not checked yet.{" "}
                          {keepNewest.removable > 0
                            ? "Preview again after this run to continue with them."
                            : null}
                          {keepNewest.removable === 0 && busy === null && (
                            <button
                              type="button"
                              onClick={() => void previewKeepNewest(keepNewest.next)}
                              className="underline hover:text-ink"
                            >
                              Check the next ones
                            </button>
                          )}
                        </p>
                      )}
                      {keepNewest.removable > 0 && (
                        <p className="text-xs text-warn mt-1.5 inline-flex items-start gap-1.5">
                          <Info size={13} className="shrink-0 mt-0.5" />
                          Removed one command at a time. Roughly {estimateMinutes(keepNewest.commands)} min.
                        </p>
                      )}
                      {busy === "keep-newest" && progress && (
                        <p className="text-xs text-ink-muted mt-2">{progress}</p>
                      )}
                      <div className="flex items-center gap-2 mt-3">
                        {keepNewest.removable > 0 && (
                          <button
                            onClick={() => void purgeKeepNewest(keepNewest)}
                            disabled={busy !== null}
                            className="rounded-lg bg-danger px-3 py-1.5 text-xs font-medium text-surface disabled:opacity-50"
                          >
                            {busy === "keep-newest" ? "Removing…" : "Yes, keep only the newest"}
                          </button>
                        )}
                        <button
                          onClick={() => {
                            if (busy === "keep-newest") cancelRef.current = true;
                            else {
                              // Not run: the next preview starts where this one did.
                              setKeepNewestNext(keepNewest.from);
                              setKeepNewest(null);
                            }
                          }}
                          className="inline-flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs text-ink-muted hover:text-ink"
                        >
                          <X size={13} />
                          {busy === "keep-newest" ? "Stop" : "Cancel"}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {sample?.id === c.id && (
                <div className="mt-3 max-h-48 overflow-y-auto rounded-lg bg-surface border border-line p-2.5">
                  {sample.lines.length === 0 && (
                    <p className="text-xs text-ink-subtle">Nothing in this category.</p>
                  )}
                  {sample.lines.map((line, i) => (
                    <code key={i} className="block text-xs font-mono text-ink-muted truncate">
                      {line.split("\n")[0]}
                      {line.includes("\n") && " …"}
                    </code>
                  ))}
                </div>
              )}

              {confirming?.id === c.id && (
                <div className="mt-3 rounded-lg border border-danger/40 bg-danger-soft p-3">
                  <p className="text-xs text-danger inline-flex items-center gap-1.5">
                    <AlertTriangle size={13} />
                    Removes about {confirming.count.toLocaleString()} commands on every
                    synced machine. There is no undo.
                  </p>
                  {progress && <p className="text-xs text-ink-muted mt-2">{progress}</p>}
                  <div className="flex items-center gap-2 mt-3">
                    <button
                      onClick={() => void purge(c)}
                      disabled={busy !== null}
                      className="rounded-lg bg-danger px-3 py-1.5 text-xs font-medium text-surface disabled:opacity-50"
                    >
                      {busy === c.id ? "Removing…" : "Yes, purge"}
                    </button>
                    <button
                      onClick={() => {
                        // Mid-run this stops the loop after the current batch;
                        // before it starts it just closes the confirmation.
                        if (busy === c.id) cancelRef.current = true;
                        else setConfirming(null);
                      }}
                      className="inline-flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs text-ink-muted hover:text-ink"
                    >
                      <X size={13} />
                      {busy === c.id ? "Stop" : "Cancel"}
                    </button>
                  </div>
                </div>
              )}
            </div>
          ))}
        </>
      )}
    </div>
  );
}
