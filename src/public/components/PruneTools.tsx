import React, { useCallback, useEffect, useRef, useState } from "react";
import { Search, Trash2, X, CopyMinus, RefreshCw, AlertTriangle, Sparkles, Check } from "lucide-react";
import { NOISE_VERBS } from "../lib/noise";
import { getJson, postJson, errorMessage, hasNumber, isArray } from "../lib/http";
import { purgeRunningTitle, usePurgeJobStore, usePurgeRunning } from "../stores/purge-job-store";
import { usePruneDraft, type PruneSearchMode } from "../stores/prune-draft-store";
import type { StartAnswer } from "../lib/purge-job";
import { QueuedScopeNote } from "./QueuePanel";
import type { PurgeJobSpec } from "../../services/purge-jobs";

interface VerbCount {
  verb: string;
  count: number;
}

interface DedupPreview {
  removable: number;
  groups: number;
  fingerprint: string;
  sample: Array<{ command: string; copies: number }>;
}

interface PreviewResult {
  /** Entries that will be deleted, duplicates included. */
  total: number;
  /** Distinct commands among them. */
  unique: number;
  sample: string[];
}

type SearchMode = PruneSearchMode;

/** The shape sent to the prune endpoints. */
interface SearchRule {
  query: string;
  searchMode: SearchMode;
  filterMode: "global";
  before?: string;
}

/**
 * Custom prunes, Cleanup's Custom tab (formerly the Batch Prune page): whole
 * verbs, a search rule, and dedup.
 *
 * Deletion always goes through `atuin search --delete`, never SQL: the change
 * has to be appended to the encrypted record store to sync to other machines.
 * Preview runs the identical query without `--delete`, so what is shown is
 * exactly what will be removed. A confirmed prune runs as a purge job,
 * queued behind one that is running; its outcome shows here when it ends.
 */
export function PruneTools({
  startJob,
  refreshKey,
}: {
  /** Starts (or queues) a purge job, as the Cleanup page's usePurgeJob does. */
  startJob: (spec: PurgeJobSpec) => Promise<StartAnswer>;
  /** Changes when a purge job ended: the verb counts are read again. */
  refreshKey: number;
}) {
  const [verbs, setVerbs] = useState<VerbCount[]>([]);
  const [query, setQuery] = useState("");
  const [searchMode, setSearchMode] = useState<SearchMode>("prefix");
  const [before, setBefore] = useState("");
  const [preview, setPreview] = useState<PreviewResult | null>(null);
  // The rule and verb set the preview was taken with. The confirm deletes
  // these, not whatever the inputs hold when it is clicked: editing the query
  // after previewing would otherwise delete something never shown.
  const [previewedRule, setPreviewedRule] = useState<SearchRule | null>(null);
  const [previewedVerbs, setPreviewedVerbs] = useState<string[]>([]);
  /**
   * Two flags, not one.
   *
   * A single `busy` meant a chip click could clear the flag while a delete was
   * still in flight, re-enabling the confirm and allowing a second
   * /api/prune/execute for the same rule. Selection changes settle only the
   * preview; a mutation clears its own.
   */
  const [previewBusy, setPreviewBusy] = useState(false);
  const [mutating, setMutating] = useState(false);
  // A purge job holds atuin. Previews and confirmed prunes still go ahead:
  // a prune queues behind the job. Only Sync waits for it.
  const purgeRunning = usePurgeRunning();
  /** This page's own request is out: what the "…ing" labels say. */
  const working = previewBusy || mutating;
  const busy = working;
  /** The purge job this tab started (or queued), whose outcome it shows when it ends. */
  const [followed, setFollowed] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [result, setResult] = useState<string | null>(null);

  // One-click verb purge: chips are multi-selectable and previewed together.
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [verbPreview, setVerbPreview] = useState<{
    total: number;
    unique: number;
    bare: number;
    bareKept: number;
    perVerb: Array<{
      verb: string;
      bare: number;
      bareCopies: string | null;
      joinedForms?: Array<{ command: string; total: number; copies: string }>;
    }>;
  } | null>(null);
  const [verbConfirming, setVerbConfirming] = useState(false);
  const [dedupConfirming, setDedupConfirming] = useState(false);
  /** Invalidates in-flight previews when the chip selection changes. */
  const previewSeq = useRef(0);

  /**
   * Every chip-selection change goes through here.
   *
   * Bumping the sequence alone is not enough: previewVerbs only clears `busy`
   * when its sequence is still current, so invalidating without settling the
   * state left the controls disabled for good.
   */
  const changePicked = useCallback((next: Set<string>) => {
    previewSeq.current += 1;
    setPicked(next);
    setVerbPreview(null);
    setVerbConfirming(false);
    setPreviewedVerbs([]);
    // Only the preview. Clearing a shared flag here re-enabled a confirmed
    // delete that was still in flight, which allowed a second execute for the
    // same rule.
    setPreviewBusy(false);
  }, []);
  const [dedupPreview, setDedupPreview] = useState<DedupPreview | null>(null);



  /** Refetched after every mutation: the counts these chips show are exactly
   *  what the delete just changed, so a stale list invites deleting nothing. */
  const loadVerbs = useCallback(() => {
    getJson<VerbCount[]>("/api/history/verbs", { expect: isArray })
      .then(setVerbs)
      .catch((err) => setResult(`Could not load commands: ${errorMessage(err)}`));
  }, []);

  useEffect(loadVerbs, [loadVerbs]);

  const rule = () => ({
    query,
    searchMode,
    filterMode: "global" as const,
    ...(before ? { before } : {}),
  });

  /** Says what became of a confirmed prune: started, or queued at a place. */
  function started(answer: StartAnswer) {
    if ("queued" in answer) {
      setFollowed(answer.queued.id);
      setResult(`Queued as number ${answer.position}: ${answer.queued.label}. It runs when the current purge ends.`);
    } else {
      setFollowed(answer.job.id);
      setResult(`Started: ${answer.job.label}. Its progress is in the banner above.`);
    }
  }

  /** Sends the fingerprint of the scope the user actually saw, so a changed
   *  duplicate set is refused (the job says so) rather than silently deleted. */
  async function runDedup(expectedFingerprint: string) {
    setMutating(true);
    try {
      started(await startJob({ kind: "dedup", expectedFingerprint }));
      setDedupConfirming(false);
      setDedupPreview(null);
    } catch (err) {
      setDedupPreview(null);
      setDedupConfirming(false);
      setResult(`Dedup failed: ${errorMessage(err)}`);
    } finally {
      setMutating(false);
    }
  }

  async function previewDedup() {
    setPreviewBusy(true);
    setResult(null);
    try {
      setDedupPreview(
        await getJson<DedupPreview>("/api/dedup/preview", {
          expect: hasNumber("removable", "groups"),
        })
      );
      setDedupConfirming(true);
    } catch (err) {
      setResult(`Preview failed: ${errorMessage(err)}`);
    } finally {
      setPreviewBusy(false);
    }
  }

  async function previewVerbs() {
    setPreviewBusy(true);
    setResult(null);
    const seq = ++previewSeq.current;
    try {
      const taken = [...picked];
      const preview = await postJson<{
        total: number;
        unique: number;
        bare: number;
        bareKept: number;
        perVerb: Array<{
          verb: string;
          bare: number;
          bareCopies: string | null;
          joinedForms?: Array<{ command: string; total: number; copies: string }>;
        }>;
      }>(
        "/api/prune/preview-verbs",
        { verbs: taken },
        // Every field the confirm renders: validating `total` alone let the
        // others arrive undefined and reach the UI as "undefined".
        { expect: hasNumber("total", "unique", "bare", "bareKept") }
      );
      // A preview for a chip selection the user has since changed must not arm
      // the confirm — the same race HistoryPage guards.
      if (seq !== previewSeq.current) return;
      setVerbPreview(preview);
      setPreviewedVerbs(taken);
    } catch (err) {
      if (seq !== previewSeq.current) return;
      setResult(`Preview failed: ${errorMessage(err)}`);
      setVerbPreview(null);
    } finally {
      if (seq === previewSeq.current) setPreviewBusy(false);
    }
  }

  async function purgeVerbs() {
    setMutating(true);
    try {
      if (previewedVerbs.length === 0) return;
      started(
        await startJob({
          kind: "verbs",
          verbs: previewedVerbs,
          // The bare copies the confirmation counted, per verb: the server
          // deletes those and no more, and refuses a verb whose count moved
          // (one queued for a while is checked when its turn comes).
          expected: (verbPreview?.perVerb ?? []).map((p) => ({
            verb: p.verb,
            bare: p.bare,
            ...(p.bareCopies ? { bareCopies: p.bareCopies } : {}),
            // The separator forms (`verb;`) it listed: those and no others go.
            ...(p.joinedForms?.length ? { joined: p.joinedForms } : {}),
          })),
        })
      );
      // The preview it was confirmed against goes with it: the next step is
      // a fresh preview rather than resending the old counts.
      changePicked(new Set());
    } catch (err) {
      // A rejected request: a purge that did not happen must never read as
      // one that did.
      setResult(`Purge failed: ${errorMessage(err)}`);
    } finally {
      setMutating(false);
    }
  }

  async function runPreview(given?: SearchRule) {
    const taken = given ?? rule();
    if (!taken.query.trim()) return;
    setPreviewBusy(true);
    setResult(null);
    setConfirming(false);
    try {
      setPreview(
        await postJson<PreviewResult>("/api/prune/preview", taken, {
          // Both counts: the confirm renders "N entries" and "M distinct".
          expect: hasNumber("total", "unique"),
        })
      );
      setPreviewedRule(taken);
    } catch (err) {
      setResult(`Preview failed: ${errorMessage(err)}`);
      setPreview(null);
    } finally {
      setPreviewBusy(false);
    }
  }

  async function runDelete() {
    setMutating(true);
    try {
      if (!previewedRule) return;
      started(await startJob({ kind: "rule", rule: previewedRule }));
      setPreview(null);
      setPreviewedRule(null);
      setConfirming(false);
      setQuery("");
    } catch (err) {
      setResult(`Failed: ${errorMessage(err)}`);
    } finally {
      setMutating(false);
    }
  }

  // A search sent from History ("Prune this search"): fill the rule with it
  // and preview it straight away.
  const draft = usePruneDraft((st) => st.draft);
  useEffect(() => {
    if (!draft) return;
    const taken = usePruneDraft.getState().take();
    if (!taken) return;
    setQuery(taken.query);
    setSearchMode(taken.searchMode);
    setBefore("");
    setPreview(null);
    void runPreview({ query: taken.query, searchMode: taken.searchMode, filterMode: "global" });
    // runPreview reads only its argument here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft]);

  // The outcome of the prune this tab started, once its job has ended.
  const recent = usePurgeJobStore((st) => st.recent);
  useEffect(() => {
    if (!followed) return;
    const ended = recent.find((j) => j.id === followed);
    if (!ended) return;
    setFollowed(null);
    setResult(ended.message ?? `${ended.label}: ${ended.status}.`);
    loadVerbs();
  }, [recent, followed, loadVerbs]);

  // Any purge ending changes the counts the chips show.
  useEffect(() => {
    if (refreshKey > 0) loadVerbs();
  }, [refreshKey, loadVerbs]);

  async function post(path: string) {
    setMutating(true);
    try {
      const body = await postJson<{ output?: string; success?: boolean }>(path);
      setResult(body.output || (body.success ? "Done." : "Failed."));
      loadVerbs();
    } catch (err) {
      setResult(errorMessage(err, "Request failed."));
    } finally {
      setMutating(false);
    }
  }

  return (
    <div>
      <p className="text-ink-subtle text-xs mb-4">
        Deletions are appended as records and propagate to every synced machine.
      </p>

      <div className="rounded-xl border border-line p-5 mb-6">
        <div className="flex items-center justify-between mb-3">
          <p className="text-xs uppercase tracking-wider text-ink-subtle">Noisiest commands</p>
          <button
            onClick={() => {
              const available = verbs.filter((v) => NOISE_VERBS.includes(v.verb)).map((v) => v.verb);
              changePicked(new Set(available));
            }}
            disabled={mutating}
            className="inline-flex items-center gap-1.5 text-xs text-ink-muted hover:text-ink"
          >
            <Sparkles size={13} />
            Select navigation noise
          </button>
        </div>

        <div className="flex flex-wrap gap-2">
          {verbs.slice(0, 14).map((v) => {
            const on = picked.has(v.verb);
            return (
              <button
                key={v.verb}
                onClick={() => {
                  const next = new Set(picked);
                  if (next.has(v.verb)) next.delete(v.verb);
                  else next.add(v.verb);
                  changePicked(next);
                }}
                aria-pressed={on}
                // Locked while a mutation runs: changing the selection
                // mid-delete is what let a stale scope reach a live confirm.
                disabled={mutating}
                className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border text-xs transition-colors disabled:opacity-50 ${
                  on
                    ? "border-warn/50 bg-warn-soft text-warn"
                    : "bg-raised border-line text-ink-muted hover:border-brand/40"
                }`}
              >
                {on && <Check size={12} />}
                <code className="font-mono">{v.verb || "(blank)"}</code>
                <span className="opacity-60">{v.count.toLocaleString()}</span>
              </button>
            );
          })}
        </div>

        {picked.size > 0 && (
          <div className="mt-4 pt-4 border-t border-line">
            {!verbPreview ? (
              <button
                onClick={previewVerbs}
                disabled={busy}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-hover text-ink text-sm font-medium disabled:opacity-40 hover:brightness-110"
              >
                <Search size={14} />
                {working ? "Working…" : `Purge ${picked.size} command${picked.size === 1 ? "" : "s"}…`}
              </button>
            ) : (
              <div>
                <p className="text-warn font-semibold text-sm mb-1">
                  {verbPreview.total.toLocaleString()} entries would be deleted
                </p>
                <p className="text-ink-subtle text-xs mb-3">
                  Everything invoking {[...picked].map((v) => `\`${v}\``).join(", ")}, with
                  arguments or bare{verbPreview.bare > 0 && ` (${verbPreview.bare.toLocaleString()} bare)`}.
                  Commands that merely share an opening —{" "}
                  <code className="font-mono">lsof</code> for <code className="font-mono">ls</code>{" "}
                  — are not touched.
                  {verbPreview.bareKept > 0 && (
                    <>
                      {" "}
                      {verbPreview.bareKept.toLocaleString()} bare invocation
                      {verbPreview.bareKept === 1 ? "" : "s"} stay: removing those by exact
                      match would also take a longer command that starts the same way.
                    </>
                  )}
                </p>
                {!verbConfirming ? (
                  <button
                    onClick={() => setVerbConfirming(true)}
                    className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-danger-soft border border-danger/40 text-danger text-sm font-medium hover:brightness-110"
                  >
                    <Trash2 size={14} />
                    Delete these {verbPreview.total.toLocaleString()}…
                  </button>
                ) : (
                  <>
                    <div className="flex items-center gap-3">
                      <span className="inline-flex items-center gap-1.5 text-danger text-sm">
                        <AlertTriangle size={14} />
                        Propagates to every machine. Sure?
                      </span>
                      <button
                        onClick={purgeVerbs}
                        disabled={busy}
                        className="px-4 py-2 rounded-lg bg-danger text-surface text-sm font-medium disabled:opacity-40"
                      >
                        {working ? "Deleting…" : purgeRunning ? "Yes, queue it" : "Yes, purge"}
                      </button>
                      <button
                        onClick={() => setVerbConfirming(false)}
                        className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-ink-muted text-sm hover:text-ink"
                      >
                        <X size={14} />
                        Cancel
                      </button>
                    </div>
                    {/* The with-arguments half matches when it runs; the bare and separator copies hold to the preview. */}
                    <QueuedScopeNote
                      running={purgeRunning !== null}
                      scope="A purge that waits removes the commands with arguments that match when each verb's turn comes, recorded meanwhile included; the bare and separator copies stay held to this preview, and if they moved only that half is refused."
                    />
                  </>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      <div className="rounded-xl border border-line p-5 mb-5 space-y-4">
        <div>
          <label
            htmlFor="prune-match"
            className="block text-xs uppercase tracking-wider text-ink-subtle mb-2"
          >
            Match
          </label>
          <input
            id="prune-match"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setPreview(null);
            }}
            placeholder="e.g. cd"
            className="w-full bg-raised border border-line rounded-lg px-4 py-2 text-sm font-mono text-ink placeholder-ink-subtle focus:outline-none focus:border-brand/50"
          />
        </div>

        <div className="flex gap-4">
          <div className="flex-1">
            <label
              htmlFor="prune-mode"
              className="block text-xs uppercase tracking-wider text-ink-subtle mb-2"
            >
              Mode
            </label>
            <select
              id="prune-mode"
              value={searchMode}
              onChange={(e) => {
                setSearchMode(e.target.value as SearchMode);
                setPreview(null);
              }}
              className="w-full bg-raised border border-line rounded-lg px-3 py-2 text-sm text-ink"
            >
              <option value="prefix">Prefix</option>
              <option value="full-text">Contains</option>
              <option value="fuzzy">Fuzzy</option>
            </select>
          </div>
          <div className="flex-1">
            <label
              htmlFor="prune-before"
              className="block text-xs uppercase tracking-wider text-ink-subtle mb-2"
            >
              Older than (optional)
            </label>
            <input
              id="prune-before"
              value={before}
              onChange={(e) => {
                setBefore(e.target.value);
                setPreview(null);
              }}
              placeholder="e.g. 30 days ago"
              className="w-full bg-raised border border-line rounded-lg px-3 py-2 text-sm text-ink placeholder-ink-subtle"
            />
          </div>
        </div>

        <button
          onClick={() => void runPreview()}
          disabled={busy || !query.trim()}
          className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-hover text-ink text-sm font-medium disabled:opacity-40 hover:brightness-110"
        >
          <Search size={14} />
          {working ? "Working…" : "Preview matches"}
        </button>
      </div>

      {preview && (
        <div className="rounded-xl border border-warn/30 bg-warn-soft p-5 mb-5">
          <p className="text-warn font-semibold mb-1">
            {preview.total.toLocaleString()} entries would be deleted
          </p>
          <p className="text-ink-subtle text-xs mb-4">
            {preview.unique !== preview.total && (
              <>
                {preview.unique.toLocaleString()} distinct commands, run{" "}
                {preview.total.toLocaleString()} times in total.{" "}
              </>
            )}
            This removes them from every synced machine on next sync.
          </p>

          {preview.total > 0 && (
            <>
              <div className="max-h-56 overflow-y-auto rounded-lg bg-surface border border-line p-3 mb-4">
                {preview.sample.map((cmd, i) => (
                  <code key={i} className="block text-xs font-mono text-ink-muted truncate">
                    {cmd}
                  </code>
                ))}
                {preview.unique > preview.sample.length && (
                  <p className="text-ink-subtle text-xs mt-2">
                    …and {(preview.unique - preview.sample.length).toLocaleString()} more
                    distinct commands
                  </p>
                )}
              </div>

              {!confirming ? (
                <button
                  onClick={() => setConfirming(true)}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-danger-soft border border-danger/40 text-danger text-sm font-medium hover:brightness-110"
                >
                  <Trash2 size={14} />
                  Delete these {preview.total.toLocaleString()}…
                </button>
              ) : (
                <>
                  <div className="flex items-center gap-3">
                    <span className="inline-flex items-center gap-1.5 text-danger text-sm">
                      <AlertTriangle size={14} />
                      Are you sure?
                    </span>
                    <button
                      onClick={runDelete}
                      disabled={busy}
                      className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-danger text-surface text-sm font-medium disabled:opacity-40"
                    >
                      <Trash2 size={14} />
                      {purgeRunning ? "Yes, queue it" : "Yes, delete"}
                    </button>
                    <button
                      onClick={() => setConfirming(false)}
                      className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-ink-muted text-sm hover:text-ink"
                    >
                      <X size={14} />
                      Cancel
                    </button>
                  </div>
                  {/* A queued rule delete matches when it starts; the others hold to their preview. */}
                  <QueuedScopeNote running={purgeRunning !== null} />
                </>
              )}
            </>
          )}
        </div>
      )}

      <div className="flex gap-3">
        <button
          onClick={() => {
            // Dedup deletes across every synced machine like any other prune,
            // so it shows its scope first and confirms second, rather than
            // firing on a single click.
            if (dedupConfirming && dedupPreview) {
              void runDedup(dedupPreview.fingerprint);
            } else {
              void previewDedup();
            }
          }}
          disabled={busy}
          className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-raised border border-line text-ink-muted text-sm hover:text-ink hover:bg-hover disabled:opacity-40"
        >
          <CopyMinus size={14} />
          {dedupConfirming
            ? `Confirm: ${purgeRunning ? "queue" : "delete"} ${dedupPreview?.removable.toLocaleString() ?? ""} duplicates`
            : "Remove duplicates"}
        </button>
        <button
          onClick={() => post("/api/sync")}
          disabled={busy || purgeRunning !== null}
          title={purgeRunningTitle(purgeRunning)}
          className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-raised border border-line text-ink-muted text-sm hover:text-ink hover:bg-hover disabled:opacity-40"
        >
          <RefreshCw size={14} />
          Sync now
        </button>
      </div>

      {dedupPreview && dedupConfirming && (
        <div className="mt-4 rounded-xl border border-warn/30 bg-warn-soft p-5">
          <p className="text-warn font-semibold text-sm mb-1">
            {dedupPreview.removable.toLocaleString()} duplicate entries would be deleted
          </p>
          <p className="text-ink-subtle text-xs mb-3">
            Across {dedupPreview.groups.toLocaleString()} commands that repeat with the same
            directory and machine. One copy of each is kept.
          </p>
          {dedupPreview.sample.length > 0 && (
            <div className="max-h-40 overflow-y-auto rounded-lg bg-surface border border-line p-2.5">
              {dedupPreview.sample.map((d) => (
                <div key={d.command} className="flex gap-3 text-xs">
                  <code className="font-mono text-ink-muted truncate flex-1">{d.command}</code>
                  <span className="text-ink-subtle tabular-nums shrink-0">×{d.copies}</span>
                </div>
              ))}
            </div>
          )}
          <button
            onClick={() => {
              setDedupConfirming(false);
              setDedupPreview(null);
            }}
            className="mt-3 text-xs text-ink-muted hover:text-ink"
          >
            Cancel
          </button>
        </div>
      )}

      {result && (
        <pre className="mt-5 rounded-lg bg-raised border border-line p-4 text-xs text-ink-muted whitespace-pre-wrap">
          {result}
        </pre>
      )}
    </div>
  );
}
