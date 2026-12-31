import React, { useCallback, useEffect, useRef, useState } from "react";
import { Eraser, Trash2, Eye, X, Info, Loader2, WifiOff, Layers, SlidersHorizontal, Scissors } from "lucide-react";
import { Card, Skeleton } from "../components/Card";
import { getJson, errorMessage, hasNumber } from "../lib/http";
import type { SearchRule } from "../../services/atuin-cli";
import { usePurgeJob, type JobConnection, type PurgeJobState, type StartAnswer } from "../lib/purge-job";
import { useToastStore, type ToastKind } from "../stores/toast-store";
import { estimateDuration } from "../lib/estimate-duration";
import { MeasureCard } from "../components/MeasureCard";
import { MEASURES } from "../../lib/measures";
import { QueuePanel, QueuedScopeNote } from "../components/QueuePanel";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { SampleList } from "../components/SampleList";
import { OutcomeCleanup } from "../components/OutcomeCleanup";
import { usePurgeJobStore } from "../stores/purge-job-store";
import { toHash, useRouteStore } from "../stores/route-store";
import { PruneTools } from "../components/PruneTools";

interface Category {
  id: string;
  label: string;
  description: string;
  cost: string;
  /** Rows its own rule matches: what its sample shows and its purge reaches. */
  count: number;
  /** Of those, rows an earlier category also matches. */
  overlap: number;
  purgeable: boolean;
  why?: string;
  mechanism: "rule" | "verbs" | "dedup" | "exact" | "none";
}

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

/** Cleanup's tabs, each a sub-route (#analysis/groups …); Groups when none is named. */
const TABS = [
  { id: "groups", label: "Groups", icon: Layers, sub: "What the history is made of, by kind, each with a purge." },
  {
    id: "thresholds",
    label: "Thresholds",
    icon: SlidersHorizontal,
    sub: "Purges by a cut-off you set: length, chained commands, similarity.",
  },
  { id: "custom", label: "Custom", icon: Scissors, sub: "Whole commands, a search of your own, exact duplicates." },
] as const;

type TabId = (typeof TABS)[number]["id"];

/** The toast a finished purge job ends with. */
function jobToast(job: PurgeJobState): { kind: ToastKind; text: string } {
  const text = job.message ?? `${job.label}: ${job.status}.`;
  // Done, but with some refused (a verb whose count moved): kept on screen,
  // as an error is, so the reasons can be read.
  if (job.status === "done") return { kind: job.refused > 0 ? "error" : "success", text };
  if (job.status === "failed") return { kind: "error", text };
  if (job.status === "stopped" && (job.stop === "refused" || job.stop === "uncertain")) return { kind: "error", text };
  return { kind: "info", text };
}

/**
 * The running purge job: what it is doing, how far it got, and Stop. Shown at
 * the top of the page, whichever purge started it, so a reloaded page shows
 * it too. The purge runs on the server; a lost connection only pauses this.
 */
function PurgeJobBanner({
  job,
  connection,
  onStop,
}: {
  job: PurgeJobState;
  connection: JobConnection;
  onStop: () => Promise<void>;
}) {
  const [stopping, setStopping] = useState(false);
  const listing = job.total === 0 && job.batches === 0;
  const gone = job.total - job.distinctLeft;
  const percent = job.total > 0 ? Math.floor((gone / job.total) * 100) : 0;
  return (
    <div role="status" aria-live="polite" className="rounded-xl border border-line bg-raised p-4">
      <div className="flex items-start justify-between gap-4">
      <div className="min-w-0 text-sm">
        <p className="font-medium text-ink inline-flex items-center gap-2">
          <Loader2 size={14} className="motion-safe:animate-spin text-ink-muted" aria-hidden="true" />
          Purging {job.label}
        </p>
        <p className="text-xs text-ink-muted mt-1">
          {listing ? (
            "Listing the commands to purge…"
          ) : (
            <>
          {job.deleted.toLocaleString()} removed ({job.removedRows.toLocaleString()} entries)
          {job.alreadyGone > 0 && ` · ${job.alreadyGone.toLocaleString()} already gone`}
          {job.refused > 0 && ` · ${job.refused.toLocaleString()} refused`}
          {` · ${gone.toLocaleString()} of ${job.total.toLocaleString()} gone through`}
            </>
          )}
        </p>
        {connection === "reconnecting" && (
          <p className="text-xs text-warn mt-1 inline-flex items-center gap-1.5">
            <WifiOff size={13} aria-hidden="true" />
            Connection lost, reconnecting. The purge carries on on the server.
          </p>
        )}
      </div>
      <button
        type="button"
        onClick={() => {
          setStopping(true);
          // Back to Stop if the request failed: the purge is still running.
          onStop().catch(() => setStopping(false));
        }}
        disabled={stopping}
        className="shrink-0 inline-flex items-center gap-1 rounded-lg border border-line px-2.5 py-1.5 text-xs text-ink-muted hover:text-ink hover:bg-hover disabled:opacity-50"
      >
        <X size={13} aria-hidden="true" />
        {stopping ? "Stopping…" : "Stop"}
      </button>
      </div>
      {!listing && job.total > 0 && (
        <div className="mt-3">
          <progress
            max={job.total}
            value={gone}
            aria-label={`Purging ${job.label}`}
            aria-valuetext={`${percent}%, ${gone.toLocaleString()} of ${job.total.toLocaleString()} commands`}
            className={
              "block h-2 w-full appearance-none overflow-hidden rounded-full bg-hover " +
              "[&::-webkit-progress-bar]:bg-hover [&::-webkit-progress-value]:rounded-full " +
              "[&::-webkit-progress-value]:bg-brand motion-safe:[&::-webkit-progress-value]:transition-[width] " +
              "motion-safe:[&::-webkit-progress-value]:duration-300 [&::-moz-progress-bar]:rounded-full " +
              "[&::-moz-progress-bar]:bg-brand"
            }
          />
          <p className="mt-1.5 flex justify-between text-xs text-ink-subtle tabular-nums">
            <span>{percent}%</span>
            <span>{timeLeft(job, gone)}</span>
          </p>
        </div>
      )}
    </div>
  );
}

/**
 * Roughly how long the rest of `job` takes, at the pace it has kept so far
 * (listing included, so it starts a little pessimistic); "" until enough is
 * done to tell.
 */
function timeLeft(job: PurgeJobState, gone: number): string {
  const left = job.total - gone;
  const elapsed = Date.now() - job.startedAt;
  if (gone < 20 || elapsed < 3_000 || left <= 0) return "";
  const seconds = Math.ceil((left * elapsed) / gone / 1000);
  if (seconds < 60) return "under a minute left";
  return `about ${Math.round(seconds / 60)} min left`;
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
  const push = useToastStore((s) => s.push);
  const seq = useRef(0);
  const sampleSeq = useRef(0);

  // Near-duplicates are computed on demand: the pass is ~1.5s over the whole
  // history, which is fine for a button and wrong for a page load.
  const [threshold, setThreshold] = useState(0.9);
  const [fuzzy, setFuzzy] = useState<FuzzyResult | null>(null);
  const [fuzzyBusy, setFuzzyBusy] = useState(false);
  const [fuzzyConfirm, setFuzzyConfirm] = useState(false);
  /** The near-duplicate purge's start request is out: one click, one job. */
  const [fuzzyStarting, setFuzzyStarting] = useState(false);
  const fuzzySeq = useRef(0);
  /** Bumped when a purge job ends: the measure cards count again. */
  const [purged, setPurged] = useState(0);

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

  // Exact-delete purges (category and near-duplicate) run as a job on the
  // server; see lib/purge-job.
  const purgeJob = usePurgeJob((job) => {
    const toast = jobToast(job);
    push(toast.kind, toast.text);
    // A scan still out describes the history before the purge: drop it.
    fuzzySeq.current++;
    setFuzzyBusy(false);
    setFuzzy(null);
    setFuzzyConfirm(false);
    setPurged((n) => n + 1);
    load();
  });
  const jobRunning = purgeJob.running !== null;
  const confirmingCategory = confirming ? analysis?.categories.find((c) => c.id === confirming.id) : undefined;
  const queued = usePurgeJobStore((st) => st.queue.length);
  const finishedLately = usePurgeJobStore((st) => st.recent.length);
  const tabParam = useRouteStore((st) => st.route.rest[0]);
  const tab: TabId = TABS.some((t) => t.id === tabParam) ? (tabParam as TabId) : "groups";

  /** Says where a purge went when it was queued rather than started. */
  function sayIfQueued(answer: StartAnswer) {
    if ("queued" in answer) {
      push("info", `Queued ${answer.queued.label} (number ${answer.position}): it starts when the current purge ends.`);
    }
  }

  /** Opens a category's sample, or closes it when it is the one open. */
  async function showSample(id: string) {
    if (sample?.id === id) {
      sampleSeq.current += 1;
      setSample(null);
      return;
    }
    setSample(null);
    // Only the latest request lands: an older one for another group must not
    // replace the sample a confirmation is waiting for.
    const mine = ++sampleSeq.current;
    try {
      const body = await getJson<{ sample: string[] }>(`/api/history/analysis/${id}/sample`);
      if (mine === sampleSeq.current) setSample({ id, lines: body.sample });
    } catch (err) {
      if (mine === sampleSeq.current) push("error", errorMessage(err, "Could not read a sample."));
    }
  }

  /**
   * Runs the purge the server said this category supports, as a purge job:
   * started now, or queued behind the one running. Its banner and toast
   * take it from there.
   */
  async function purge(c: Category) {
    setBusy(c.id);
    try {
      let answer: StartAnswer;
      if (c.mechanism === "dedup") {
        // Held to the duplicate set as it is now: one that has changed by the
        // time its turn comes is refused, and the toast says so.
        const pre = await getJson<{ fingerprint: string }>("/api/dedup/preview", { expect: hasNumber("removable") });
        answer = await purgeJob.start({ kind: "dedup", expectedFingerprint: pre.fingerprint });
      } else if (c.mechanism === "verbs") {
        const plan = await getJson<{ purge: { verbs: string[] } }>(`/api/history/analysis/${c.id}/plan`);
        answer = await purgeJob.start({ kind: "verbs", verbs: plan.purge.verbs });
      } else if (c.mechanism === "rule") {
        const plan = await getJson<{ purge: { rule: SearchRule } }>(`/api/history/analysis/${c.id}/plan`);
        answer = await purgeJob.start({ kind: "rule", rule: plan.purge.rule });
      } else if (c.mechanism === "exact") {
        // One command at a time (atuin cannot match "is multi-line"); the
        // server re-checks the category's per-copy rule right before each
        // delete.
        answer = await purgeJob.start({ kind: "category", category: c.id });
      } else {
        return;
      }
      sayIfQueued(answer);
      setConfirming(null);
    } catch (err) {
      push("error", errorMessage(err, "Purge failed."));
    } finally {
      setBusy(null);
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

  /** Removes the near-duplicates at the scanned threshold, as a job on the server. */
  async function purgeFuzzy() {
    setFuzzyStarting(true);
    try {
      sayIfQueued(await purgeJob.start({ kind: "near-duplicates", threshold }));
      setFuzzyConfirm(false);
    } catch (err) {
      push("error", errorMessage(err, "Purge failed."));
    } finally {
      setFuzzyStarting(false);
    }
  }

  const pct = (n: number) => (analysis?.total ? (n / analysis.total) * 100 : 0);

  return (
    // A second column on wide screens for the queue, which otherwise sits
    // under the banner while anything waits.
    <div className="p-8 xl:grid xl:grid-cols-[minmax(0,56rem)_20rem] xl:items-start xl:gap-6">
    <div className="max-w-4xl min-w-0 space-y-6">
      <header>
        <h1 className="text-2xl font-bold text-ink flex items-center gap-2">
          <Eraser size={22} className="text-ink-muted" />
          Cleanup
        </h1>
        <p className="text-ink-muted text-sm mt-1">
          {analysis
            ? `${analysis.total.toLocaleString()} commands — ${analysis.remaining.toLocaleString()} of them real work.`
            : "Analysing…"}
        </p>
      </header>

      {purgeJob.running && (
        <PurgeJobBanner
          // One per job: a banner left "Stopping…" for one must not carry
          // over to the next.
          key={purgeJob.running.id}
          job={purgeJob.running}
          connection={purgeJob.connection}
          onStop={() =>
            purgeJob.cancel().catch((err: unknown) => {
              push("error", errorMessage(err, "Could not stop the purge."));
              throw err;
            })
          }
        />
      )}

      {/* Also while only outcomes are left: one that ended while this page
          was closed (its toast never ran) is still there to read. */}
      {(queued > 0 || finishedLately > 0) && (
        <div className="xl:hidden">
          <QueuePanel />
        </div>
      )}

      {loadError && (
        <p role="alert" className="text-danger text-sm bg-danger-soft border border-danger/30 rounded-lg px-4 py-3">
          {loadError}
        </p>
      )}

      {analysis && (
        <Card title="Composition" sub="Each command is counted once, in the order below">
        <div className="flex h-3 rounded-full overflow-hidden bg-hover mb-4">
          {/* Stacked, so each row once: a category's rows minus those an
              earlier one already claimed. The cards show the full counts. */}
          {analysis.categories.map((c, i) => (
            <span
              key={c.id}
              title={`${c.label}: ${(c.count - c.overlap).toLocaleString()}`}
              style={{ width: `${pct(c.count - c.overlap)}%`, backgroundColor: `var(--c-series-${(i % 3) + 1})` }}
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
              {c.label} {pct(c.count - c.overlap).toFixed(1)}%
            </span>
          ))}
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2 w-2 rounded-sm bg-brand/40" />
            Real work {pct(analysis.remaining).toFixed(1)}%
          </span>
        </div>
      </Card>
      )}

      <nav aria-label="Kinds of cleanup" className="flex gap-1 border-b border-line">
        {TABS.map((t) => (
          <a
            key={t.id}
            href={toHash("analysis", [t.id])}
            aria-current={tab === t.id ? "page" : undefined}
            className={`-mb-px inline-flex items-center gap-1.5 border-b-2 px-3 py-2 text-sm ${
              tab === t.id
                ? "border-brand text-ink font-medium"
                : "border-transparent text-ink-muted hover:text-ink hover:border-line"
            }`}
          >
            <t.icon size={14} aria-hidden="true" />
            {t.label}
          </a>
        ))}
      </nav>
      <p className="text-xs text-ink-subtle -mt-3">{TABS.find((t) => t.id === tab)!.sub}</p>

      {tab === "custom" ? (
        <PruneTools
          refreshKey={purged}
          startJob={async (spec) => {
            const answer = await purgeJob.start(spec);
            sayIfQueued(answer);
            return answer;
          }}
        />
      ) : !analysis ? (
        !loadError && <Skeleton height={320} />
      ) : tab === "thresholds" ? (
        <>
          {Object.values(MEASURES).map((m) => (
            <MeasureCard
              key={m.id}
              measure={m}
              jobRunning={jobRunning}
              refreshKey={purged}
              onPurge={async (min) => {
                // As Multi-line scripts: one command at a time, as a job on
                // the server (queued behind one running). Its banner and
                // toast take it from here.
                sayIfQueued(await purgeJob.start({ kind: "measure", measure: m.id, min }));
              }}
            />
          ))}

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

                {fuzzy.removable > 0 && (
                  <button
                    onClick={() => setFuzzyConfirm(true)}
                    disabled={fuzzyBusy}
                    className="mt-3 inline-flex items-center gap-1.5 rounded-lg border border-danger/40 bg-danger-soft px-3 py-1.5 text-xs font-medium text-danger disabled:opacity-50 hover:brightness-110"
                  >
                    <Trash2 size={13} />
                    Purge {fuzzy.removable.toLocaleString()}…
                  </button>
                )}
              </div>
            )}
          </Card>
        </>
      ) : (
        <>
          <OutcomeCleanup startJob={purgeJob.start} onStarted={sayIfQueued} />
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
                  {c.overlap > 0 && (
                    <p className="text-xs text-ink-subtle mt-0.5">
                      Includes {c.overlap.toLocaleString()} also in a group above; purging either removes them.
                    </p>
                  )}
                  <p className="text-xs text-ink-muted mt-1">{c.description}</p>
                  <p className="text-xs text-ink-subtle mt-1.5">
                    <span className="font-medium">What you lose:</span> {c.cost}
                  </p>
                  {c.mechanism === "exact" && (
                    <p className="text-xs text-warn mt-1.5 inline-flex items-start gap-1.5">
                      <Info size={13} className="shrink-0 mt-0.5" />
                      Removed one command at a time — atuin cannot match this as a
                      search. It runs on the server, {estimateDuration(c.count)}.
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
                    aria-expanded={sample?.id === c.id}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-line px-2.5 py-1.5 text-xs text-ink-muted hover:text-ink hover:bg-hover"
                  >
                    <Eye size={13} />
                    {sample?.id === c.id ? "Hide sample" : "Sample"}
                  </button>
                  {c.purgeable && c.count > 0 && (
                    <button
                      onClick={() => {
                        setConfirming({ id: c.id, count: c.count });
                        // The dialog lists what goes: this category's sample.
                        if (sample?.id !== c.id) void showSample(c.id);
                      }}
                      // Queued behind a running purge, if there is one.
                      disabled={busy !== null}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-danger/40 bg-danger-soft px-2.5 py-1.5 text-xs font-medium text-danger disabled:opacity-50 hover:brightness-110"
                    >
                      <Trash2 size={13} />
                      Purge
                    </button>
                  )}
                </div>
              </div>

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

            </div>
          ))}
        </>
      )}
    </div>
    <ConfirmDialog
      open={confirming !== null && confirmingCategory !== undefined}
      title={`Purge ${confirmingCategory?.label ?? "this group"}?`}
      confirmLabel={jobRunning ? "Queue it" : `Purge about ${(confirming?.count ?? 0).toLocaleString()}`}
      busy={busy !== null}
      onConfirm={() => {
        if (confirmingCategory) void purge(confirmingCategory);
      }}
      onClose={() => setConfirming(null)}
    >
      <p>
        Removes about <span className="font-semibold text-ink">{(confirming?.count ?? 0).toLocaleString()}</span>{" "}
        commands: {confirmingCategory?.description}
      </p>
      {confirmingCategory?.cost && (
        <p className="text-xs">
          <span className="font-medium">What you lose:</span> {confirmingCategory.cost}
        </p>
      )}
      {sample && sample.id === confirming?.id ? (
        <SampleList>
          {sample.lines.length === 0 && <p className="text-xs text-ink-subtle">Nothing in this group.</p>}
          {sample.lines.map((line, i) => (
            <code key={i} className="block truncate font-mono text-xs text-ink-muted">
              {line.split("\n")[0]}
              {line.includes("\n") && " …"}
            </code>
          ))}
        </SampleList>
      ) : (
        <p className="text-xs text-ink-subtle">Loading a sample…</p>
      )}
      <QueuedScopeNote running={jobRunning} />
    </ConfirmDialog>
    <ConfirmDialog
      open={fuzzyConfirm && fuzzy !== null}
      title="Purge near-duplicates?"
      confirmLabel={jobRunning ? "Queue it" : `Purge ${(fuzzy?.removable ?? 0).toLocaleString()}`}
      busy={fuzzyBusy || fuzzyStarting}
      onConfirm={() => void purgeFuzzy()}
      onClose={() => setFuzzyConfirm(false)}
    >
      <p>
        Removes <span className="font-semibold text-ink">{(fuzzy?.removable ?? 0).toLocaleString()}</span> commands
        across {(fuzzy?.clusters ?? 0).toLocaleString()} clusters at {Math.round(threshold * 100)}%, keeping one of
        each.
      </p>
      {fuzzy && fuzzy.sample.length > 0 && (
        <SampleList label="Loosest matches: the ones to check">
          {fuzzy.sample.map((cl, i) => (
            <div key={i} className="text-xs">
              <code className="block truncate font-mono text-ink-muted">keep: {cl.keep.split("\n")[0]}</code>
              {cl.remove.map((r, j) => (
                <code key={j} className="block truncate pl-4 font-mono text-ink-subtle">
                  drop: {r.split("\n")[0]} <span className="opacity-60">({Math.round(cl.worst * 100)}%)</span>
                </code>
              ))}
            </div>
          ))}
        </SampleList>
      )}
      <QueuedScopeNote running={jobRunning} />
    </ConfirmDialog>
    <div className="hidden xl:block xl:sticky xl:top-16">
      <QueuePanel />
    </div>
    </div>
  );
}
