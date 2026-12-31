import React, { useCallback, useEffect, useRef, useState } from "react";
import { Search, CopyMinus, RefreshCw, Sparkles, Check } from "lucide-react";
import { NOISE_VERBS } from "../lib/noise";
import { getJson, postJson, errorMessage, hasNumber, isArray } from "../lib/http";
import { purgeRunningTitle, usePurgeJobStore, usePurgeRunning } from "../stores/purge-job-store";
import type { PurgeRequest, StartAnswer } from "../lib/purge-job";
import { QueuedScopeNote } from "./QueuePanel";
import { ConfirmDialog } from "./ConfirmDialog";
import { SampleList } from "./SampleList";
import { HistoryFilterFields } from "./HistoryFilterFields";
import { FilterPurge } from "./FilterPurge";
import { dateBounds, DEFAULT_FILTERS, filtersFromQuery, filtersToQuery, type HistoryFilterState } from "../lib/history-filters";
import { queryString, useRouteStore } from "../stores/route-store";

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

/**
 * Custom prunes, Cleanup's Custom tab (formerly the Batch Prune page): whole
 * verbs, History's filters, and dedup.
 *
 * Deletion always goes through atuin, never SQL: the change has to be
 * appended to the encrypted record store to sync to other machines. Each
 * prune is previewed, then confirmed in a dialog, and runs as a purge job,
 * queued behind one that is running; its outcome shows here when it ends.
 *
 * The filters are History's own (HistoryFilterFields), read by the server as
 * History's list reads them, so "Prune these results…" there opens here with
 * exactly what it listed (the filters ride in the URL).
 */
export function PruneTools({
  startJob,
  refreshKey,
}: {
  /** Starts (or queues) a purge job, as the Cleanup page's usePurgeJob does. */
  startJob: (spec: PurgeRequest) => Promise<StartAnswer>;
  /** Changes when a purge job ended: the verb counts are read again. */
  refreshKey: number;
}) {
  const [verbs, setVerbs] = useState<VerbCount[]>([]);
  // The verb set the preview was taken with. The confirm deletes these, not
  // whatever is picked when it is clicked: picking more after previewing
  // would otherwise delete something never shown.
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

  // History's filters, kept in the URL (#analysis/custom?status=failed) as
  // History keeps them: "Prune these results…" there lands here with them.
  const routeQuery = useRouteStore((st) =>
    st.route.section === "analysis" && st.route.rest[0] === "custom" ? st.route.query : null
  );
  const replaceQuery = useRouteStore((st) => st.replaceQuery);
  const [filters, setFilters] = useState<HistoryFilterState>(() => {
    const { route } = useRouteStore.getState();
    return route.rest[0] === "custom" ? filtersFromQuery(route.query) : { ...DEFAULT_FILTERS };
  });
  const filtersRef = useRef(filters);
  /** The pending write of the filters to the URL. */
  const writeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    filtersRef.current = filters;
  }, [filters]);
  /** Bumped when filters arrive from a link: FilterPurge previews them. */
  const [previewKey, setPreviewKey] = useState(() => {
    const { route } = useRouteStore.getState();
    return route.rest[0] === "custom" && Object.keys(route.query).length > 0 ? 1 : 0;
  });
  useEffect(() => {
    if (routeQuery === null) return;
    if (queryString(filtersToQuery(filtersRef.current)) === queryString(routeQuery)) return;
    // A write of the filters this replaces must not land after them.
    if (writeTimer.current) clearTimeout(writeTimer.current);
    setFilters(filtersFromQuery(routeQuery));
    setPreviewKey((k) => k + 1);
  }, [routeQuery]);
  useEffect(() => {
    writeTimer.current = setTimeout(() => {
      // Only onto this tab's own address, never another tab's.
      if (useRouteStore.getState().route.rest[0] === "custom") replaceQuery(filtersToQuery({ ...filters, sort: "time" }));
    }, 300);
    return () => {
      if (writeTimer.current) clearTimeout(writeTimer.current);
    };
  }, [filters, replaceQuery]);
  const setFilter = <K extends keyof HistoryFilterState>(key: K, value: HistoryFilterState[K]) =>
    setFilters((prev) => ({ ...prev, [key]: value }));
  const [hosts, setHosts] = useState<Array<{ hostname: string; count: number }>>([]);
  const [canFilterAuthor, setCanFilterAuthor] = useState(false);
  useEffect(() => {
    getJson<Array<{ hostname: string; count: number }>>("/api/history/hosts", { expect: isArray })
      .then(setHosts)
      .catch(() => setHosts([]));
    // Which optional columns this history.db has: the author filter needs one.
    getJson<{ capabilities?: { authorKind: boolean; author: boolean } }>("/api/history?limit=1")
      .then((d) => setCanFilterAuthor(Boolean(d.capabilities?.authorKind || d.capabilities?.author)))
      .catch(() => setCanFilterAuthor(false));
  }, []);
  const bounds = dateBounds(filters.fromDate, filters.toDate);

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
                <button
                  onClick={() => setVerbConfirming(true)}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-danger-soft border border-danger/40 text-danger text-sm font-medium hover:brightness-110"
                >
                  Delete these {verbPreview.total.toLocaleString()}…
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      <section aria-labelledby="prune-filters-title" className="rounded-xl border border-line p-5 mb-5">
        <h2 id="prune-filters-title" className="mb-1 text-xs uppercase tracking-wider text-ink-subtle">
          By History's filters
        </h2>
        <p className="mb-4 text-xs text-ink-subtle">
          The same filters as History, read the same way: what History lists is what this previews.
        </p>
        <HistoryFilterFields
          filters={filters}
          setFilter={setFilter}
          hosts={hosts}
          showAuthor={canFilterAuthor}
          rangeError={bounds.ok ? null : bounds}
          rangeNote="Fix the date to preview."
          idPrefix="prune"
          onClear={() => setFilters({ ...DEFAULT_FILTERS })}
        />
        <FilterPurge filters={filters} startJob={startJob} onStarted={started} previewKey={previewKey} />
      </section>

      <div className="flex gap-3">
        <button
          // Dedup deletes across every synced machine like any other prune,
          // so it shows its scope first and confirms second.
          onClick={() => void previewDedup()}
          disabled={busy}
          className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-raised border border-line text-ink-muted text-sm hover:text-ink hover:bg-hover disabled:opacity-40"
        >
          <CopyMinus size={14} />
          Remove duplicates…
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

      <ConfirmDialog
        open={dedupConfirming && dedupPreview !== null}
        title="Remove duplicates?"
        confirmLabel={purgeRunning ? "Queue it" : `Delete ${(dedupPreview?.removable ?? 0).toLocaleString()} duplicates`}
        busy={mutating}
        onConfirm={() => {
          if (dedupPreview) void runDedup(dedupPreview.fingerprint);
        }}
        onClose={() => setDedupConfirming(false)}
      >
        <p>
          <span className="font-semibold text-ink">{(dedupPreview?.removable ?? 0).toLocaleString()}</span> duplicate
          entries go, across {(dedupPreview?.groups ?? 0).toLocaleString()} commands that repeat with the same directory
          and machine. One copy of each is kept.
        </p>
        {dedupPreview && dedupPreview.sample.length > 0 && (
          <SampleList>
            {dedupPreview.sample.map((d) => (
              <div key={d.command} className="flex gap-3 text-xs">
                <code className="flex-1 truncate font-mono text-ink-muted">{d.command}</code>
                <span className="shrink-0 tabular-nums text-ink-subtle">×{d.copies}</span>
              </div>
            ))}
          </SampleList>
        )}
        <QueuedScopeNote
          running={purgeRunning !== null}
          scope="A purge that waits is held to this duplicate set: if it changed meanwhile, the purge is refused rather than widened."
        />
      </ConfirmDialog>
      <ConfirmDialog
        open={verbConfirming && verbPreview !== null}
        title={`Purge ${previewedVerbs.length === 1 ? "this command" : `${previewedVerbs.length} commands`}?`}
        confirmLabel={purgeRunning ? "Queue it" : `Purge ${(verbPreview?.total ?? 0).toLocaleString()} entries`}
        busyLabel="Deleting…"
        busy={mutating}
        onConfirm={() => void purgeVerbs()}
        onClose={() => setVerbConfirming(false)}
      >
        {verbPreview && (
          <>
            <p>
              <span className="font-semibold text-ink">{verbPreview.total.toLocaleString()}</span> entries go: everything
              invoking {previewedVerbs.map((v) => `\`${v}\``).join(", ")}, with arguments or bare
              {verbPreview.bare > 0 && ` (${verbPreview.bare.toLocaleString()} bare)`}. Commands that merely share an
              opening (<code className="font-mono">lsof</code> for <code className="font-mono">ls</code>) are not
              touched.
            </p>
            {verbPreview.bareKept > 0 && (
              <p className="text-xs">
                {verbPreview.bareKept.toLocaleString()} bare invocation{verbPreview.bareKept === 1 ? "" : "s"} stay:
                removing those by exact match would also take a longer command that starts the same way.
              </p>
            )}
          </>
        )}
        <QueuedScopeNote
          running={purgeRunning !== null}
          scope="A purge that waits removes the commands with arguments that match when each verb's turn comes, recorded meanwhile included; the bare and separator copies stay held to this preview, and if they moved only that half is refused."
        />
      </ConfirmDialog>

      {result && (
        <pre className="mt-5 rounded-lg bg-raised border border-line p-4 text-xs text-ink-muted whitespace-pre-wrap">
          {result}
        </pre>
      )}
    </div>
  );
}
