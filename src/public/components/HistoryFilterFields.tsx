import React from "react";
import { Search, X } from "lucide-react";
import { hourRange, weekdayLabel, WEEK_ORDER } from "../lib/insights";
import type { AuthorKey, HistoryFilterState, SearchMatch, SortKey, StatusKey } from "../lib/history-filters";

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
 * History's filter controls: the search with its match mode and host on one
 * row, the rest below. Shared by History and Cleanup's Custom tab, so the two
 * offer the same filters and read them the same way (lib/history-filters).
 */
export function HistoryFilterFields({
  filters,
  setFilter,
  hosts,
  showAuthor,
  showSort = false,
  rangeError,
  rangeNote,
  searchRef,
  actions,
  onClear,
  idPrefix = "history",
}: {
  filters: HistoryFilterState;
  setFilter: <K extends keyof HistoryFilterState>(key: K, value: HistoryFilterState[K]) => void;
  hosts: ReadonlyArray<{ hostname: string; count: number }>;
  /** Whether this history.db can be filtered by author. */
  showAuthor: boolean;
  /** The sort order: History's list has one, a purge does not. */
  showSort?: boolean;
  /** A date field the API cannot take (dateBounds), with what is shown meanwhile. */
  rangeError: { field: "from" | "to"; message: string } | null;
  rangeNote?: string;
  searchRef?: React.Ref<HTMLInputElement>;
  /** Beside the search: History's "Prune these results…". */
  actions?: React.ReactNode;
  /** Shown as "Clear filters" when given. */
  onClear?: () => void;
  /** Keeps ids unique when two pages' fields are mounted. */
  idPrefix?: string;
}) {
  const { search, match, host, session, cwd, fromDate, toDate, status, author, sort, words, hour, weekday } = filters;
  const errorId = `${idPrefix}-range-error`;
  return (
    <>
      <div className="flex flex-wrap gap-3 mb-3">
        <div className="relative min-w-48 flex-1">
          <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-ink-subtle pointer-events-none" />
          <input
            ref={searchRef}
            type="search"
            value={search}
            onChange={(e) => setFilter("search", e.target.value)}
            placeholder="Search commands…"
            aria-label="Search commands"
            aria-keyshortcuts={searchRef ? "/" : undefined}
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
        {actions}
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
            aria-describedby={rangeError?.field === "from" ? errorId : undefined}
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
            aria-describedby={rangeError?.field === "to" ? errorId : undefined}
            className={fieldClass}
          />
        </label>
        <label className="flex flex-col gap-1">
          Outcome
          <select value={status} onChange={(e) => setFilter("status", e.target.value as StatusKey)} className={fieldClass}>
            <option value="">Any outcome</option>
            <option value="success">Succeeded</option>
            <option value="failed">Failed</option>
            <option value="unknown">Exit unknown</option>
            <option value="unsuccessful">Failed or unknown</option>
          </select>
        </label>
        <label className="flex flex-col gap-1">
          First word
          <input
            value={words}
            onChange={(e) => setFilter("words", e.target.value)}
            placeholder="cd, ls"
            spellCheck={false}
            title="Commands whose first word is one of these, comma-separated"
            className={`${fieldClass} w-36 font-mono text-xs`}
          />
        </label>
        <label className="flex flex-col gap-1">
          Hour
          <select value={hour} onChange={(e) => setFilter("hour", e.target.value)} className={fieldClass}>
            <option value="">Any hour</option>
            {Array.from({ length: 24 }, (_, h) => (
              <option key={h} value={String(h)}>
                {hourRange(h)}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1">
          Weekday
          <select value={weekday} onChange={(e) => setFilter("weekday", e.target.value)} className={fieldClass}>
            <option value="">Any day</option>
            {WEEK_ORDER.map((d) => (
              <option key={d} value={String(d)}>
                {weekdayLabel(d, "long")}
              </option>
            ))}
          </select>
        </label>
        {/* Either column will do: the API filters on whichever this
            history.db has (historyWhere in history-query.ts). */}
        {showAuthor && (
          <label className="flex flex-col gap-1">
            Author
            <select value={author} onChange={(e) => setFilter("author", e.target.value as AuthorKey)} className={fieldClass}>
              <option value="">Anyone</option>
              <option value="human">Human</option>
              <option value="agent">Agent</option>
            </select>
          </label>
        )}
        {showSort && (
          <label className="flex flex-col gap-1">
            Sort
            <select value={sort} onChange={(e) => setFilter("sort", e.target.value as SortKey)} className={fieldClass}>
              <option value="time">Newest first</option>
              <option value="duration">Longest running first</option>
            </select>
          </label>
        )}
        {onClear && (
          <button
            type="button"
            onClick={onClear}
            className="rounded-lg px-2 py-2 text-xs text-ink-muted hover:bg-hover hover:text-ink"
          >
            Clear filters
          </button>
        )}
      </fieldset>
      {rangeError && (
        <p id={errorId} role="alert" className="mb-3 text-xs text-danger">
          {rangeError.message}
          {rangeNote ? ` ${rangeNote}` : ""}
        </p>
      )}
    </>
  );
}
