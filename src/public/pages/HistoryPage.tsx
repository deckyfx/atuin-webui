import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  Search,
  ChevronLeft,
  ChevronRight,
  Terminal,
  Trash2,
  X,
  AlertTriangle,
  ListTree,
  Scissors,
} from "lucide-react";
import { useToastStore } from "../stores/toast-store";
import { getJson, postJson, errorMessage, isAbort, isArray, hasNumber, HttpError } from "../lib/http";
import {
  describeBatchDelete,
  describeRefused,
  dropsConfirmation,
  type RefusedLine,
} from "../lib/batch-delete";
import { highlightSegments } from "../lib/highlight";
import { TableRegion } from "../components/TableRegion";
import { SessionContext } from "../components/SessionContext";
import { purgeRunningTitle, usePurgeRunning } from "../stores/purge-job-store";
import { usePruneDraft } from "../stores/prune-draft-store";
import { queryString, useRouteStore } from "../stores/route-store";
import {
  filtersFromQuery,
  filtersToQuery,
  DEFAULT_FILTERS,
  type HistoryFilterState,
  type SearchMatch,
  type StatusKey,
  type SortKey,
  type AuthorKey,
} from "../lib/history-filters";

interface HistoryRow {
  id: string;
  timestamp: number;
  duration: number;
  exit: number;
  command: string;
  cwd: string;
  session: string;
  hostname: string;
  /** 1 human, 2 agent; null on a history.db without the column. */
  authorKind: number | null;
}

interface HistoryPageData {
  rows: HistoryRow[];
  total: number;
  limit: number;
  offset: number;
  /** Which optional atuin columns this history.db has (history-query.ts). */
  capabilities?: { authorKind: boolean; author: boolean };
}

/** atuin stores timestamps in nanoseconds. */
function formatTime(ns: number): string {
  return new Date(ns / 1_000_000).toLocaleString();
}

function formatDuration(ns: number): string {
  const ms = ns / 1_000_000;
  return ms < 1000 ? `${ms.toFixed(0)}ms` : `${(ms / 1000).toFixed(1)}s`;
}

/**
 * Local midnight of a `yyyy-mm-dd` date input, plus `days`, as epoch ms.
 *
 * Built from parts rather than `new Date("yyyy-mm-dd")`, which parses as UTC
 * midnight and shifts the range by the user's offset — a "from today" filter
 * west of Greenwich would include yesterday evening.
 */
export function localDayStart(value: string, days = 0): number | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return undefined;
  // setFullYear, not the Date constructor: the constructor reads years 0-99
  // as 1900-1999, so "0099-01-01" became a valid-looking 1999 bound.
  const d = new Date(2000, 0, 1);
  d.setFullYear(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + days);
  return d.getTime();
}

/**
 * Latest epoch millisecond the history API accepts as a bound: the last one an
 * int64 of nanoseconds holds (routeApi.ts, GET /history).
 */
const MAX_BOUND_MS = 9_223_372_036_854;

/**
 * The `from` and `to` query bounds for the From and To date fields, or which
 * field cannot be sent.
 *
 * Checked here because the API refuses a bound outside 0..MAX_BOUND_MS, and a
 * refused load clears the rows and the selection: a From of 1969-12-31 (a
 * negative bound) wiped a selection the user had built across pages. Local
 * midnight east of Greenwich is before the epoch on 1 January 1970 too, so the
 * message names the limit in UTC.
 */
export function dateBounds(
  fromDate: string,
  toDate: string
): { ok: true; from?: number; to?: number } | { ok: false; field: "from" | "to"; message: string } {
  const from = localDayStart(fromDate);
  // Through the end of the chosen day: the server's bound is exclusive.
  const to = localDayStart(toDate, 1);
  const outside = (v: number | undefined) => v !== undefined && (v < 0 || v > MAX_BOUND_MS);
  const limits = "History can be filtered between 1 January 1970 and 11 April 2262 (UTC).";
  if (outside(from)) return { ok: false, field: "from", message: `From is out of range. ${limits}` };
  if (outside(to)) return { ok: false, field: "to", message: `To is out of range. ${limits}` };
  return { ok: true, from, to };
}

/**
 * True while the user is entering text, when single-key shortcuts must stay
 * out of the way. A checkbox or button is not text entry: `j` on a focused
 * row checkbox should still move.
 */
function isTyping(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  if (target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) return true;
  if (target instanceof HTMLInputElement) {
    return !["checkbox", "radio", "button", "submit", "reset"].includes(target.type);
  }
  return false;
}

/**
 * Whether a prune rule (atuin's own search) means what History's literal
 * search does for `search`: plain lowercase text with no spaces. atuin's
 * prefix and full-text searches are unescaped LIKE patterns (`_`, `%`, `*`),
 * full-text reads `!`, `^`, `$`, `'`, `|` and `r/` as operators and turns
 * case-sensitive on an uppercase letter, and a trimmed space widens a prefix.
 * Anything else stays out of the shortcut.
 */
export function pruneRuleSays(search: string): boolean {
  return /^[a-z0-9.\-/:=@,+~]+$/.test(search);
}

/** The command with what the search matched marked. Text nodes only:
 *  a command is never parsed as markup. */
function Highlighted({ text, query, match }: { text: string; query: string; match: SearchMatch }) {
  return (
    <>
      {highlightSegments(text, query, match).map((seg, i) =>
        seg.match ? (
          <mark key={i} className="rounded-sm bg-brand-soft text-brand">
            {seg.text}
          </mark>
        ) : (
          <React.Fragment key={i}>{seg.text}</React.Fragment>
        )
      )}
    </>
  );
}

const fieldClass =
  "bg-raised border border-line rounded-lg px-3 py-2 text-sm text-ink placeholder-ink-subtle focus:outline-none focus:border-brand/60";

/**
 * Options for the host selector: the machines /api/history/hosts lists, plus
 * the selected host when that list lacks it.
 *
 * "Filter to this session" selects the session's exact atuin hostname
 * (`box:me`), while the list names machines (`box`). A controlled <select>
 * with no option for its value displays the first one, "All hosts", while the
 * filter it hides still narrows every request; with "Clear filters" leaving
 * the host alone, nothing on screen explained the missing rows.
 */
export function hostOptions(
  hosts: ReadonlyArray<{ hostname: string; count: number }>,
  selected: string
): Array<{ value: string; label: string }> {
  const options = hosts.map((h) => ({ value: h.hostname, label: `${h.hostname} (${h.count})` }));
  if (selected && !hosts.some((h) => h.hostname === selected)) {
    options.unshift({ value: selected, label: selected });
  }
  return options;
}

/**
 * A command /api/history/delete-batch did not delete. Read loosely: the
 * endpoint passes ExactDelete's results through, and every field but the
 * command text is optional there.
 */
interface RefusedCommand {
  command?: string;
  masked?: string;
  message?: string;
  outcomeUnknown?: boolean;
  scopeChanged?: boolean;
}

/** What /api/history/delete-batch answers; counts beyond these two are optional. */
interface BatchDeleteBody {
  deleted: number;
  total: number;
  alreadyGone?: number;
  removedRows?: number;
  refused?: RefusedCommand[];
  outcomeUnknown?: boolean;
  message?: string;
}

/** Refused commands as the toast lines name them, each with the server's reason. */
function refusedLines(refused: readonly RefusedCommand[]): RefusedLine[] {
  return refused.map((r) => ({ text: r.command ?? r.masked ?? "", message: r.message ?? "not deleted." }));
}

/**
 * The toast for a batch delete the server answered with 2xx.
 *
 * Each refused command is named with the reason the server gave. The toast
 * used to say every refusal was a prefix overmatch, but a command is also
 * refused when atuin and history.db count it differently, when its scope
 * could not be read, or when atuin failed partway.
 */
export function describeHistoryDelete(body: BatchDeleteBody): string {
  return describeBatchDelete({
    deleted: body.deleted,
    total: body.total,
    alreadyGone: body.alreadyGone ?? 0,
    removedRows: body.removedRows ?? 0,
    refused: refusedLines(body.refused ?? []),
  });
}

/**
 * The toast for a batch delete the server refused outright (every command
 * refused, a non-2xx): its own message, followed by each refused command with
 * its reason when there are several (the message carries a single one's
 * reason already, but only summarises many); else the refused list alone,
 * else the HTTP error.
 */
export function describeHistoryDeleteFailure(err: unknown): string {
  if (err instanceof HttpError && typeof err.body === "object" && err.body !== null) {
    const body = err.body as Partial<BatchDeleteBody>;
    const refused = Array.isArray(body.refused) ? body.refused : [];
    if (typeof body.message === "string" && body.message) {
      return refused.length > 1
        ? `${body.message}\n${describeRefused(refusedLines(refused))}`
        : body.message;
    }
    if (refused.length > 0) {
      return `Nothing was deleted:\n${describeRefused(refusedLines(refused))}`;
    }
  }
  return errorMessage(err, "Delete failed.");
}

/**
 * Most commands one batch delete may name: the API's `maxItems`
 * (MAX_COMMAND_BATCH in services/exact-delete.ts, where the cost behind the
 * number is measured). The selection carries across pages, so it can pass
 * this; the toolbar then says so and holds the delete rather than trimming.
 */
export const MAX_BATCH = 100;

export function HistoryPage() {
  const navigate = useRouteStore((st) => st.navigate);
  const [data, setData] = useState<HistoryPageData | null>(null);
  const [hosts, setHosts] = useState<Array<{ hostname: string; count: number }>>([]);
  // Kept in the URL (#history?status=failed): other pages link in filtered,
  // and a filtered list reloads and shares as shown.
  const [filters, setFilters] = useState<HistoryFilterState>(() =>
    filtersFromQuery(useRouteStore.getState().route.query)
  );
  const { search, match, host, session, cwd, fromDate, toDate, status, sort, author } = filters;
  /** The filters as last rendered, for the URL effect below to compare against. */
  const filtersRef = useRef(filters);
  useEffect(() => {
    filtersRef.current = filters;
  }, [filters]);
  const [offset, setOffset] = useState(0);
  const routeQuery = useRouteStore((st) => (st.route.section === "history" ? st.route.query : null));
  /** The pending write of the filters to the URL (below). */
  const writeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const replaceQuery = useRouteStore((st) => st.replaceQuery);
  const [loading, setLoading] = useState(true);
  /** The entry whose session context is open, or null. */
  const [contextId, setContextId] = useState<string | null>(null);
  /** Row holding the roving tab stop: the last one focused. */
  const [activeRow, setActiveRow] = useState(0);
  const rowRefs = useRef<Array<HTMLTableRowElement | null>>([]);
  const searchRef = useRef<HTMLInputElement>(null);
  const [reloadKey, setReloadKey] = useState(0);

  // Selection is by command *string*, not row id: atuin deletes by query, so
  // every occurrence of a selected command goes together.
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [confirming, setConfirming] = useState(false);
  // Selection names commands; this is how many *entries* those commands cover,
  // which is the number that matters before an irreversible delete.
  const [batchPreview, setBatchPreview] = useState<{ total: number } | null>(null);
  // The commands the preview covered. Deleting `selected` instead would remove
  // rows ticked after the count was shown.
  const [previewedCommands, setPreviewedCommands] = useState<string[]>([]);
  /** Each previewed command's count, sent back so the delete skips any that grew. */
  const [previewedCounts, setPreviewedCounts] = useState<Array<{ command: string; total: number }>>([]);
  /** Invalidates in-flight previews when the selection changes. */
  const previewSeq = useRef(0);
  /** True while a delete request is in flight; see changeSelection. */
  const deletingRef = useRef(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  /** A date field the API cannot take; see dateBounds. */
  const [rangeError, setRangeError] = useState<{ field: "from" | "to"; message: string } | null>(null);
  const [busy, setBusy] = useState(false);
  /** A purge job holds atuin: deleting waits for it (the server answers 409 meanwhile). */
  const purgeRunning = usePurgeRunning();
  const push = useToastStore((s) => s.push);
  const limit = 50;

  /**
   * Every selection change goes through here.
   *
   * Changing the selection invalidates any preview describing the old one: a
   * pending response would otherwise arm the confirm with a count for commands
   * the user has already deselected, and the delete sends `previewedCommands`.
   * Bumping the sequence here means no caller can forget to.
   */
  const changeSelection = useCallback(
    (update: (prev: Set<string>) => Set<string>) => {
      previewSeq.current += 1;
      setSelected(update);
      setConfirming(false);
      setBatchPreview(null);
      setPreviewedCommands([]);
      setPreviewedCounts([]);
      // Only a pending *preview* is released here. Clearing it unconditionally
      // re-enabled the controls in the middle of a delete, because a selection
      // change during the request looked the same as one before it.
      if (!deletingRef.current) setBusy(false);
    },
    []
  );

  // A link followed while History is open brings its own filters. The URL
  // rewritten below for a change made here already matches, and is skipped.
  useEffect(() => {
    if (routeQuery === null) return;
    const incoming = queryString(routeQuery);
    if (queryString(filtersToQuery(filtersRef.current)) === incoming) return;
    // A write of the filters this replaces must not land after them.
    if (writeTimer.current) clearTimeout(writeTimer.current);
    setFilters(filtersFromQuery(routeQuery));
    setOffset(0);
  }, [routeQuery]);

  // Rewritten in place: a history entry per keystroke would make Back useless.
  // After a pause, as the list loads: browsers cap history updates (Safari
  // throws past 100 in 10 seconds), and a held Backspace is one per key.
  useEffect(() => {
    writeTimer.current = setTimeout(() => replaceQuery(filtersToQuery(filters)), 300);
    return () => {
      if (writeTimer.current) clearTimeout(writeTimer.current);
    };
  }, [filters, replaceQuery]);

  useEffect(() => {
    getJson<Array<{ hostname: string; count: number }>>("/api/history/hosts", {
      expect: isArray,
    })
      .then(setHosts)
      .catch(() => setHosts([]));
  }, []);

  useEffect(() => {
    // Not sent: the API would refuse it, and a failed load clears the rows
    // and the selection. The last valid results stay, under a message saying
    // these dates were not applied.
    const bounds = dateBounds(fromDate, toDate);
    setRangeError(bounds.ok ? null : bounds);
    if (!bounds.ok) {
      setLoading(false);
      return;
    }
    setLoading(true);
    const params = new URLSearchParams({ limit: String(limit), offset: String(offset) });
    if (search) {
      params.set("search", search);
      if (match !== "contains") params.set("match", match);
    }
    if (host) params.set("hostname", host);
    if (status) params.set("status", status);
    if (session.trim()) params.set("session", session.trim());
    if (cwd) params.set("cwd", cwd);
    if (bounds.from !== undefined) params.set("from", String(bounds.from));
    if (bounds.to !== undefined) params.set("to", String(bounds.to));
    if (sort !== "time") params.set("sort", sort);
    if (author) params.set("author", author);

    // Debounce so typing does not fire a query per keystroke, and abort in
    // flight on the next change: without it a slow earlier request can resolve
    // after a later one and overwrite current results with stale rows.
    const controller = new AbortController();
    const t = setTimeout(() => {
      getJson<HistoryPageData>(`/api/history?${params}`, {
        signal: controller.signal,
        // rows *and* total: the pager renders the count, so validating only
        // the array let "1–50 of undefined" reach the screen.
        expect: (v) =>
          isArray((v as HistoryPageData)?.rows) &&
          typeof (v as HistoryPageData)?.total === "number",
      })
        .then((d) => {
          setData(d);
          setLoadError(null);
          // New rows: a remembered index would point at a different command.
          setActiveRow(0);
        })
        .catch((err) => {
          // The signal as well as the error: an abort during an error body's
          // read arrives as an HttpError, and would toast and clear the
          // selection for filters that are no longer applied.
          if (isAbort(err) || controller.signal.aborted) return;
          setLoadError(errorMessage(err, "Failed to load history"));
          // Cleared, not retained: keeping the previous page's rows under the
          // new filters would show a selection that does not match what the
          // filters describe — and selection drives deletion.
          setData(null);
          changeSelection(() => new Set());
          push("error", errorMessage(err, "Failed to load history."));
        })
        .finally(() => {
          if (!controller.signal.aborted) setLoading(false);
        });
    }, 250);
    return () => {
      clearTimeout(t);
      controller.abort();
    };
  }, [search, match, host, session, cwd, fromDate, toDate, status, sort, author, offset, reloadKey, changeSelection, push]);

  /**
   * Every filter change goes through here, and returns to the first page:
   * the old offset can lie past the end of the new result set.
   */
  function changeFilters(update: (prev: HistoryFilterState) => HistoryFilterState) {
    setFilters(update);
    setOffset(0);
  }

  /** Sets one filter. */
  function setFilter<K extends keyof HistoryFilterState>(key: K, value: HistoryFilterState[K]) {
    changeFilters((prev) => ({ ...prev, [key]: value }));
  }

  const anyFilter = Boolean(session || cwd || fromDate || toDate || status || author || sort !== "time");
  /** Clears the secondary filters; the search and host stay, as they sit apart. */
  function clearFilters() {
    changeFilters((prev) => ({ ...DEFAULT_FILTERS, search: prev.search, match: prev.match, host: prev.host }));
  }

  /** Moves row focus by `delta` from the focused row, clamped to the page. */
  const moveRow = useCallback((delta: number) => {
    const rows = rowRefs.current.filter((r): r is HTMLTableRowElement => r !== null);
    if (rows.length === 0) return;
    const current = rows.findIndex((r) => r.contains(document.activeElement));
    // From nowhere, `j` lands on the first row and `k` stays there.
    const next = current < 0 ? 0 : Math.min(Math.max(current + delta, 0), rows.length - 1);
    rows[next]?.focus();
  }, []);

  // Page-level shortcuts. On document rather than the table so `/` works from
  // anywhere on the page; ignored while typing, and while any modal dialog
  // (the context view, the nav drawer) owns the keyboard.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
      if (isTyping(e.target)) return;
      if (document.querySelector("dialog[open]")) return;
      if (e.key === "/") {
        e.preventDefault();
        searchRef.current?.focus();
      } else if (e.key === "j" || e.key === "k") {
        e.preventDefault();
        moveRow(e.key === "j" ? 1 : -1);
      }
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [moveRow]);

  const toggle = useCallback(
    (command: string) => {
      changeSelection((prev) => {
        const next = new Set(prev);
        if (next.has(command)) next.delete(command);
        else next.add(command);
        return next;
      });
    },
    [changeSelection]
  );

  const pageCommands = [...new Set(data?.rows.map((r) => r.command) ?? [])];
  const allSelected = pageCommands.length > 0 && pageCommands.every((c) => selected.has(c));
  const someSelected = pageCommands.some((c) => selected.has(c));

  function toggleAll() {
    changeSelection((prev) => {
      const next = new Set(prev);
      if (allSelected) pageCommands.forEach((c) => next.delete(c));
      else pageCommands.forEach((c) => next.add(c));
      return next;
    });
  }

  async function previewBatch() {
    setBusy(true);
    const seq = ++previewSeq.current;
    try {
      const taken = [...selected];
      const body = await postJson<{ total: number; perCommand?: Array<{ command: string; total: number }> }>(
        "/api/history/preview-batch",
        { commands: taken },
        { expect: hasNumber("total") }
      );
      // A slower earlier preview must not arm the confirm: its count belongs
      // to a selection the user has already changed, and confirming would
      // delete a scope that was never shown.
      if (seq !== previewSeq.current) return;
      // Every selected command needs its own count, or the delete could not
      // hold it to what was shown: an incomplete preview does not arm.
      const counts = (body.perCommand ?? []).map(({ command, total }) => ({ command, total }));
      const counted = new Set(counts.map((c) => c.command));
      if (taken.some((c) => !counted.has(c))) {
        push("error", "The preview did not count every selected command. Preview again.");
        return;
      }
      setPreviewedCommands(taken);
      setPreviewedCounts(counts);
      setBatchPreview({ total: body.total });
      setConfirming(true);
    } catch (err) {
      if (seq !== previewSeq.current) return;
      push("error", err instanceof Error ? err.message : "Preview failed.");
    } finally {
      if (seq === previewSeq.current) setBusy(false);
    }
  }

  async function deleteSelected() {
    deletingRef.current = true;
    setBusy(true);
    try {
      const body = await postJson<BatchDeleteBody>(
        "/api/history/delete-batch",
        { commands: previewedCommands, expected: previewedCounts },
        // Both counts: the toast reports them, and "Deleted undefined of
        // undefined" is worse than an error.
        { expect: hasNumber("deleted", "total") }
      );

      push(body.refused?.length ? "error" : "success", describeHistoryDelete(body));

      // Clearing the selection also drops the confirmation, which is what an
      // uncertain batch (scopeStale) needs: what is left gets a fresh preview.
      changeSelection(() => new Set());
      // Back to the first page: deleting can shrink the result set past the
      // current offset, which would otherwise render an empty table that looks
      // like "no matching commands".
      setOffset(0);
      setReloadKey((k) => k + 1);
      // The rows on screen list what was just deleted. Dropped every time,
      // not only when the dates are invalid: this callback's view of them is
      // from before the request, and invalid dates hold the reload back.
      setData(null);
    } catch (err) {
      // Covers transport failure and non-2xx alike: a deletion that did not
      // happen must never clear the selection as though it had. One that may
      // have half happened drops the confirmation, though, keeping the
      // selection: the count it shows may be stale, and the next click must
      // fetch a fresh preview rather than resubmit it. A known refusal
      // removed nothing, so its confirmation still holds.
      if (dropsConfirmation(err)) changeSelection((prev) => prev);
      push("error", describeHistoryDeleteFailure(err));
    } finally {
      deletingRef.current = false;
      setBusy(false);
    }
  }

  return (
    <div className="p-4 sm:p-8">
      <h1 className="text-2xl font-bold text-ink mb-1 flex items-center gap-2">
        <Terminal size={22} className="text-ink-muted" />
        Command History
      </h1>
      <p className="text-ink-subtle text-sm mb-6">
        Plaintext, read directly from the client's history.db — no key required.
      </p>

      <div className="flex gap-3 mb-3">
        <div className="relative flex-1">
          <Search
            size={15}
            className="absolute left-3 top-1/2 -translate-y-1/2 text-ink-subtle pointer-events-none"
          />
          <input
            ref={searchRef}
            type="search"
            value={search}
            onChange={(e) => setFilter("search", e.target.value)}
            placeholder="Search commands…"
            aria-label="Search commands"
            aria-keyshortcuts="/"
            className="w-full bg-raised border border-line rounded-lg pl-9 pr-4 py-2 text-sm text-ink placeholder-ink-subtle focus:outline-none focus:border-brand/60"
          />
        </div>
        <select
          value={match}
          onChange={(e) => setFilter("match", e.target.value as SearchMatch)}
          aria-label="How the search matches"
          className="bg-raised border border-line rounded-lg px-3 py-2 text-sm text-ink"
        >
          <option value="contains">Contains</option>
          <option value="prefix">Starts with</option>
          <option value="suffix">Ends with</option>
          <option value="exact">Exact</option>
        </select>
        {/* Only what a prune rule can say: the Custom tab previews it through
            atuin, whose prefix and full-text searches are LIKE patterns with
            no escape, so `_`, `%` and `*` there would match more than History
            does. */}
        {(match === "contains" || match === "prefix") && pruneRuleSays(search) && (
          <button
            type="button"
            onClick={() => {
              usePruneDraft.getState().send({ query: search, searchMode: match === "prefix" ? "prefix" : "full-text" });
              navigate("analysis", "custom");
            }}
            title="Open Cleanup's Custom tab with this search as a prune rule, previewed"
            className="shrink-0 inline-flex items-center gap-1.5 rounded-lg border border-line px-3 py-2 text-sm text-ink-muted hover:text-ink hover:bg-hover"
          >
            <Scissors size={14} aria-hidden="true" />
            Prune this search…
          </button>
        )}
        <select
          value={host}
          onChange={(e) => setFilter("host", e.target.value)}
          aria-label="Host"
          className="bg-raised border border-line rounded-lg px-3 py-2 text-sm text-ink"
        >
          <option value="">All hosts</option>
          {hostOptions(hosts, host).map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      </div>

      {/* Secondary filters. Labelled visibly, not by placeholder alone: a
          placeholder disappears as soon as the field has a value. */}
      <fieldset className="mb-3 flex flex-wrap items-end gap-3 text-xs text-ink-subtle">
        <legend className="sr-only">More filters</legend>
        {/* Set from a row's session context ("Filter to this session"): an
            atuin session id is a random UUID nobody types. */}
        {session && (
          <div className="flex flex-col gap-1">
            Session
            <span className="inline-flex items-center gap-1 rounded-lg border border-brand/40 bg-brand-soft py-1.5 pl-3 pr-1 font-mono text-xs text-brand">
              <span title={session}>{session.length > 12 ? `${session.slice(0, 12)}…` : session}</span>
              <button
                type="button"
                onClick={() => setFilter("session", "")}
                aria-label="Stop filtering to this session"
                title="Stop filtering to this session"
                className="rounded p-1 hover:bg-hover"
              >
                <X size={12} aria-hidden="true" />
              </button>
            </span>
          </div>
        )}
        <label className="flex flex-col gap-1">
          Directory starts with
          <input
            value={cwd}
            onChange={(e) => setFilter("cwd", e.target.value)}
            placeholder="/home/…"
            spellCheck={false}
            className={`${fieldClass} w-56 font-mono text-xs`}
          />
        </label>
        <label className="flex flex-col gap-1">
          From
          <input
            type="date"
            value={fromDate}
            max={toDate || undefined}
            onChange={(e) => setFilter("fromDate", e.target.value)}
            aria-invalid={rangeError?.field === "from" || undefined}
            aria-describedby={rangeError?.field === "from" ? "history-range-error" : undefined}
            className={fieldClass}
          />
        </label>
        <label className="flex flex-col gap-1">
          To
          <input
            type="date"
            value={toDate}
            min={fromDate || undefined}
            onChange={(e) => setFilter("toDate", e.target.value)}
            aria-invalid={rangeError?.field === "to" || undefined}
            aria-describedby={rangeError?.field === "to" ? "history-range-error" : undefined}
            className={fieldClass}
          />
        </label>
        <label className="flex flex-col gap-1">
          Outcome
          <select
            value={status}
            onChange={(e) => setFilter("status", e.target.value as StatusKey)}
            className={fieldClass}
          >
            <option value="">Any outcome</option>
            <option value="success">Succeeded</option>
            <option value="failed">Failed</option>
            <option value="unknown">Exit unknown</option>
          </select>
        </label>
        {/* Either column will do: the API filters on whichever this
            history.db has (historyWhere in history-query.ts). */}
        {(data?.capabilities?.authorKind || data?.capabilities?.author) && (
          <label className="flex flex-col gap-1">
            Author
            <select
              value={author}
              onChange={(e) => setFilter("author", e.target.value as AuthorKey)}
              className={fieldClass}
            >
              <option value="">Anyone</option>
              <option value="human">Human</option>
              <option value="agent">Agent</option>
            </select>
          </label>
        )}
        <label className="flex flex-col gap-1">
          Sort
          <select
            value={sort}
            onChange={(e) => setFilter("sort", e.target.value as SortKey)}
            className={fieldClass}
          >
            <option value="time">Newest first</option>
            <option value="duration">Longest running first</option>
          </select>
        </label>
        {anyFilter && (
          <button
            type="button"
            onClick={clearFilters}
            className="rounded-lg px-2 py-2 text-xs text-ink-muted hover:bg-hover hover:text-ink"
          >
            Clear filters
          </button>
        )}
      </fieldset>
      {rangeError && (
        <p id="history-range-error" role="alert" className="mb-3 text-xs text-danger">
          {rangeError.message}{" "}
          {data ? "The list below still shows the previous dates." : "History reloads once the dates are fixed."}
        </p>
      )}

      {/* Discoverable without a help page, and in the DOM rather than a
          tooltip so it is read in order with the controls it describes. */}
      <p className="mb-5 text-xs text-ink-subtle">
        <span className="sr-only">Keyboard shortcuts: </span>
        <kbd className="rounded border border-line bg-raised px-1 font-mono">/</kbd> search ·{" "}
        <kbd className="rounded border border-line bg-raised px-1 font-mono">j</kbd>{" "}
        <kbd className="rounded border border-line bg-raised px-1 font-mono">k</kbd> move between rows ·{" "}
        <kbd className="rounded border border-line bg-raised px-1 font-mono">Enter</kbd> show the
        row's session context, where the list can be filtered to that session
      </p>

      {/* Selection toolbar. Sticky so the action stays reachable while
          scrolling a long page of results. */}
      {selected.size > 0 && (
        <div className="sticky top-12 z-20 flex items-center gap-3 rounded-lg border border-warn/30 bg-warn-soft px-4 py-2.5 mb-3">
          <span className="text-sm font-medium text-warn">
            {selected.size} command{selected.size === 1 ? "" : "s"} selected
          </span>
          <span className="text-xs text-ink-muted">
            {selected.size > MAX_BATCH
              ? `One delete takes up to ${MAX_BATCH} commands; deselect ${selected.size - MAX_BATCH} to continue.`
              : "Every occurrence of each is removed — atuin deletes by command, not by entry."}
          </span>
          <span className="flex-1" />
          {!confirming ? (
            <button
              onClick={() => void previewBatch()}
              disabled={selected.size > MAX_BATCH || purgeRunning !== null}
              title={purgeRunningTitle(purgeRunning)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-danger/40 bg-danger-soft px-3 py-1.5 text-xs font-medium text-danger hover:brightness-110 disabled:opacity-50 disabled:hover:brightness-100"
            >
              <Trash2 size={13} />
              Delete
            </button>
          ) : (
            <>
              <span className="inline-flex items-center gap-1.5 text-xs text-danger">
                <AlertTriangle size={13} />
                {batchPreview
                  ? `${batchPreview.total.toLocaleString()} ${
                      batchPreview.total === 1 ? "entry" : "entries"
                    } across ${selected.size} command${
                      selected.size === 1 ? "" : "s"
                    }. Propagates to every machine. Sure?`
                  : "Propagates to every machine. Sure?"}
              </span>
              <button
                onClick={deleteSelected}
                disabled={busy || purgeRunning !== null}
                title={purgeRunningTitle(purgeRunning)}
                className="rounded-lg bg-danger px-3 py-1.5 text-xs font-medium text-surface disabled:opacity-50"
              >
                {busy ? "Deleting…" : "Yes, delete"}
              </button>
              <button
                onClick={() => setConfirming(false)}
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
            <X size={14} />
          </button>
        </div>
      )}

      {data && (
        <p className="text-ink-subtle text-xs mb-3">
          {data.total.toLocaleString()} matching commands
        </p>
      )}

      {/* Scrolls sideways on narrow screens rather than stacking: the
          select-all checkbox lives in the header row, which the stacked
          layout would have to hide. */}
      <TableRegion label="Command history">
        <table aria-label="Command history" className="w-full min-w-[52rem] text-sm">
          <thead className="bg-raised text-ink-subtle text-xs uppercase tracking-wider">
            <tr>
              <th className="w-10 px-3 py-3">
                <input
                  type="checkbox"
                  checked={allSelected}
                  // Partial selections read as "none selected" without this,
                  // which misrepresents what a delete would cover.
                  ref={(el) => {
                    if (el) el.indeterminate = someSelected && !allSelected;
                  }}
                  onChange={toggleAll}
                  aria-label="Select all on this page"
                  className="accent-current cursor-pointer"
                />
              </th>
              <th className="text-left px-4 py-3 font-medium">Command</th>
              <th className="text-left px-4 py-3 font-medium w-40">Host</th>
              <th className="text-left px-4 py-3 font-medium w-44">When</th>
              <th className="text-right px-4 py-3 font-medium w-24">Took</th>
              <th className="text-right px-4 py-3 font-medium w-16">Exit</th>
              <th className="w-20"><span className="sr-only">Actions</span></th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {loading && (
              <tr>
                <td colSpan={7} className="px-4 py-8 text-center text-ink-subtle">
                  Loading…
                </td>
              </tr>
            )}
            {!loading && loadError && (
              <tr>
                <td colSpan={7} className="px-4 py-8 text-center text-danger">
                  {loadError}
                </td>
              </tr>
            )}
            {/* Rows dropped after a delete while the dates were not applied:
                the reload waits for valid dates, so say so rather than show
                an empty table with no status. */}
            {!loading && !loadError && !data && rangeError && (
              <tr>
                <td colSpan={7} className="px-4 py-8 text-center text-ink-subtle">
                  Fix the dates above to reload history.
                </td>
              </tr>
            )}
            {!loading && !loadError && data?.rows.length === 0 && (
              <tr>
                <td colSpan={7} className="px-4 py-8 text-center text-ink-subtle">
                  No matching commands.
                </td>
              </tr>
            )}
            {!loading &&
              data?.rows.map((row, i) => {
                const isSelected = selected.has(row.command);
                return (
                  <tr
                    key={row.id}
                    ref={(el) => {
                      rowRefs.current[i] = el;
                    }}
                    // Roving tab stop: one row is in the tab order, so Tab
                    // reaches the table once and j/k move within it.
                    tabIndex={i === activeRow ? 0 : -1}
                    onFocus={() => setActiveRow(i)}
                    onKeyDown={(e) => {
                      // Only on the row itself: Enter on the checkbox or a
                      // button inside it keeps its own meaning.
                      if (e.key === "Enter" && e.target === e.currentTarget) {
                        e.preventDefault();
                        setContextId(row.id);
                      }
                    }}
                    aria-label={`${row.command.slice(0, 80)}, ${formatTime(row.timestamp)}`}
                    className={`focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-brand ${
                      isSelected ? "bg-warn-soft/40" : "hover:bg-hover"
                    }`}
                  >
                    <td className="px-3 py-2.5 align-top">
                      <input
                        type="checkbox"
                        checked={isSelected}
                        onChange={() => toggle(row.command)}
                        aria-label={`Select ${row.command.slice(0, 40)}`}
                        className="cursor-pointer"
                      />
                    </td>
                    <td className="px-4 py-2.5">
                      <code
                        className="block text-ink font-mono text-xs break-all line-clamp-2"
                        title={row.command}
                      >
                        <Highlighted text={row.command} query={search} match={match} />
                      </code>
                      <p className="text-ink-subtle text-xs mt-0.5 truncate">{row.cwd}</p>
                    </td>
                    <td className="px-4 py-2.5 text-ink-muted text-xs">{row.hostname}</td>
                    <td className="px-4 py-2.5 text-ink-subtle text-xs">
                      {formatTime(row.timestamp)}
                    </td>
                    <td className="px-4 py-2.5 text-right text-ink-subtle text-xs">
                      {formatDuration(row.duration)}
                    </td>
                    <td className="px-4 py-2.5 text-right">
                      <span
                        className={`text-xs font-mono ${
                          row.exit === 0 ? "text-ink-subtle" : "text-danger"
                        }`}
                      >
                        {row.exit}
                      </span>
                    </td>
                    <td className="px-2 py-2.5 text-right whitespace-nowrap">
                      <button
                        onClick={() => setContextId(row.id)}
                        aria-label="Show session context"
                        title="Commands before and after this one in the same session"
                        className="rounded-md p-1.5 text-ink-subtle hover:text-ink hover:bg-hover"
                      >
                        <ListTree size={14} />
                      </button>
                      <button
                        onClick={() => {
                          changeSelection(() => new Set([row.command]));
                          setConfirming(false);
                          setBatchPreview(null);
                        }}
                        aria-label="Delete this command"
                        title="Delete every occurrence of this command"
                        className="rounded-md p-1.5 text-ink-subtle hover:text-danger hover:bg-danger-soft"
                      >
                        <Trash2 size={14} />
                      </button>
                    </td>
                  </tr>
                );
              })}
          </tbody>
        </table>
      </TableRegion>

      {/* The pager follows the rows on screen (`data.offset`), not the
          requested offset: dates that were not applied keep the last valid
          rows while the request offset has already reset to 0. */}
      {data && data.total > limit && (
        <div className="flex items-center justify-between mt-4">
          <button
            disabled={data.offset === 0}
            onClick={() => setOffset(Math.max(0, data.offset - limit))}
            className="inline-flex items-center gap-1 px-3 py-1.5 text-sm rounded-lg bg-raised border border-line text-ink-muted hover:text-ink hover:bg-hover disabled:opacity-40"
          >
            <ChevronLeft size={14} />
            Previous
          </button>
          <span className="text-ink-subtle text-xs">
            {data.offset + 1}–{Math.min(data.offset + limit, data.total)} of{" "}
            {data.total.toLocaleString()}
          </span>
          <button
            disabled={data.offset + limit >= data.total}
            onClick={() => setOffset(data.offset + limit)}
            className="inline-flex items-center gap-1 px-3 py-1.5 text-sm rounded-lg bg-raised border border-line text-ink-muted hover:text-ink hover:bg-hover disabled:opacity-40"
          >
            Next
            <ChevronRight size={14} />
          </button>
        </div>
      )}

      <SessionContext
        entryId={contextId}
        onClose={() => setContextId(null)}
        onFilterSession={(id, hostname) => {
          // Every other narrowing filter is cleared too: left in place, a
          // search, directory, date range or author would show only the part
          // of the session that matched it, not the session. The host is set
          // to the session's own, matching the dialog's scope. Sort is kept;
          // it reorders without hiding anything.
          changeFilters((prev) => ({ ...DEFAULT_FILTERS, sort: prev.sort, host: hostname, session: id }));
        }}
      />
    </div>
  );
}
