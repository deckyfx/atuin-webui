import React, { useEffect, useState } from "react";
import { Bot, CircleCheck, CircleX, CircleHelp } from "lucide-react";
import { Card, Skeleton } from "../components/Card";
import { StatCard } from "../components/StatCard";
import { BarList } from "../components/BarList";
import { ColumnChart } from "../components/ColumnChart";
import { Heatmap } from "../components/Heatmap";
import { KpiRow } from "../components/KpiRow";
import { getJson, errorMessage, hasNumber, isAbort } from "../lib/http";
import {
  WEEK_ORDER,
  formatDate,
  formatPct,
  hourLabel,
  hourRange,
  insightsQuery,
  weekdayLabel,
  type AuthorFilter,
  type AuthorSplit,
  type FailureStats,
  type TimePatterns,
} from "../lib/insights";

const FILTERS: Array<{ id: AuthorFilter; label: string }> = [
  { id: "all", label: "Everyone" },
  { id: "human", label: "Human" },
  { id: "agent", label: "Agent" },
];

/** Hour-of-day columns, labelled every third hour. */
function hourColumns(hourly: number[]) {
  return hourly.map((count, hour) => ({
    key: String(hour),
    value: count,
    tick: hour % 3 === 0 ? hourLabel(hour) : undefined,
    description: `${hourRange(hour)}: ${count.toLocaleString()} commands`,
  }));
}

/** Daily failure columns; the rate rides along in the accessible name. */
function failureColumns(daily: FailureStats["daily"]) {
  return daily.map((d, i) => ({
    key: d.date,
    value: d.failed,
    // Ends only: thirty date labels do not fit, and the tooltip names each.
    tick: i === 0 || i === daily.length - 1 ? formatDate(d.date) : undefined,
    description:
      `${formatDate(d.date)}: ${d.failed.toLocaleString()} failed of ` +
      `${d.known.toLocaleString()} with a known exit (${formatPct(d.failed, d.known)})`,
  }));
}

/**
 * A card body whose data has not arrived: loading, or — once its request
 * has failed — a short note pointing at the error above, so a failure does
 * not look like a load that never ends.
 */
function Pending({ failed, height }: { failed: boolean; height: number }) {
  return failed ? (
    <p className="text-sm text-ink-subtle">Not available; see the error above.</p>
  ) : (
    <Skeleton height={height} />
  );
}

/**
 * When commands are run, and how often they fail.
 *
 * Everything is bucketed in the viewer's time zone (sent as an IANA name, so
 * DST is applied per instant), and — on a history new enough to record
 * authors — can be narrowed to commands a human typed or an agent ran.
 */
export function InsightsPage() {
  const [author, setAuthor] = useState<AuthorFilter>("all");
  const [split, setSplit] = useState<AuthorSplit | null>(null);
  const [patterns, setPatterns] = useState<TimePatterns | null>(null);
  const [failures, setFailures] = useState<FailureStats | null>(null);
  // One error state per request. A shared one let a later metrics success
  // clear an authors failure, and the author filter then vanished with
  // nothing saying why. Patterns and failures are separate too, so a failed
  // one ends its own cards' loading state without hiding the other's data.
  const [authorsError, setAuthorsError] = useState<string | null>(null);
  const [patternsError, setPatternsError] = useState<string | null>(null);
  const [failuresError, setFailuresError] = useState<string | null>(null);

  // The split decides whether the filter exists at all, so it loads once and
  // independently of the filter.
  useEffect(() => {
    const ctrl = new AbortController();
    getJson<AuthorSplit>("/api/insights/authors", {
      signal: ctrl.signal,
      expect: hasNumber("total", "agent", "human"),
    })
      .then(setSplit)
      .catch((e) => {
        if (!isAbort(e)) setAuthorsError(errorMessage(e, "Failed to load the author split"));
      });
    return () => ctrl.abort();
  }, []);

  useEffect(() => {
    // Aborted on change: switching filters quickly must not let a slower,
    // older response overwrite the newer one.
    const ctrl = new AbortController();
    const q = insightsQuery(author);
    setPatterns(null);
    setFailures(null);
    // Cleared per load: an error from the previous filter no longer applies.
    setPatternsError(null);
    setFailuresError(null);
    // Independent rather than Promise.all, which discarded one response when
    // the other failed and left every card on its skeleton.
    //
    // Staleness is read off the signal, not the error: an abort that lands
    // while an error response's body is being read surfaces as an HttpError
    // (toError in lib/http swallows it), so isAbort missed it and the old
    // filter's error appeared after this effect had cleared it.
    getJson<TimePatterns>(`/api/insights/patterns?${q}`, {
      signal: ctrl.signal,
      expect: (v) => Array.isArray((v as Partial<TimePatterns> | null)?.hourly),
    })
      .then(setPatterns)
      .catch((e) => {
        if (!ctrl.signal.aborted) setPatternsError(errorMessage(e, "Failed to load usage patterns"));
      });
    getJson<FailureStats>(`/api/insights/failures?${q}`, {
      signal: ctrl.signal,
      expect: (v) => Array.isArray((v as Partial<FailureStats> | null)?.daily),
    })
      .then(setFailures)
      .catch((e) => {
        if (!ctrl.signal.aborted) setFailuresError(errorMessage(e, "Failed to load failure stats"));
      });
    return () => ctrl.abort();
  }, [author]);

  const canSplit = split !== null && split.basis !== null;
  const scope = author === "all" ? "" : author === "human" ? " · human only" : " · agent only";
  const o = failures?.overall;

  return (
    <div className="p-4 sm:p-8 space-y-6">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-ink">Insights</h1>
          <p className="text-ink-subtle text-sm mt-1">
            Usage patterns and failures
            {patterns ? (
              <>
                , in <code className="font-mono text-ink-muted">{patterns.timeZone}</code>
              </>
            ) : null}
            .
          </p>
        </div>

        {canSplit && (
          <div role="group" aria-label="Whose commands" className="inline-flex rounded-lg border border-line bg-raised p-0.5">
            {FILTERS.map((f) => (
              <button
                key={f.id}
                type="button"
                aria-pressed={author === f.id}
                onClick={() => setAuthor(f.id)}
                className={`px-3 py-1 rounded-md text-xs font-medium ${
                  author === f.id ? "bg-brand-soft text-brand" : "text-ink-muted hover:text-ink"
                }`}
              >
                {f.label}
              </button>
            ))}
          </div>
        )}
      </header>

      {/* Each failure says what it costs: the authors one explains why the
          filter is missing, which otherwise just looks like an old atuin. */}
      {authorsError && (
        <p role="alert" className="text-danger text-sm bg-danger-soft border border-danger/30 rounded-lg px-4 py-3">
          The human/agent filter is unavailable: {authorsError}
        </p>
      )}
      {/* Keyed by source, not text: both requests fail with the same message
          when the cause is shared (the server is down), and a shared key made
          React drop or duplicate one of the two alerts. */}
      {([["patterns", patternsError], ["failures", failuresError]] as const).map(
        ([source, message]) =>
          message && (
            <p key={source} role="alert" className="text-danger text-sm bg-danger-soft border border-danger/30 rounded-lg px-4 py-3">
              {message}
            </p>
          )
      )}

      {canSplit && split && (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <StatCard
            label="Agent-authored"
            value={formatPct(split.agent, split.total)}
            sub={`${split.agent.toLocaleString()} of ${split.total.toLocaleString()} commands`}
            icon={Bot}
          />
          <StatCard
            label="Human-authored"
            value={formatPct(split.human, split.total)}
            sub={
              split.basis === "name"
                ? "Classified by author name: this atuin predates author_kind"
                : `${split.human.toLocaleString()} commands`
            }
          />
        </div>
      )}

      <KpiRow kpis={patterns?.kpis ?? null} />

      <div className="grid grid-cols-1 xl:grid-cols-2 gap-6">
        <Card title="Hour of day" sub={`Commands by local hour${scope}`}>
          {!patterns ? (
            <Pending failed={patternsError !== null} height={160} />
          ) : (
            <ColumnChart
              columns={hourColumns(patterns.hourly)}
              label={`Commands by hour of day, ${patterns.timeZone}`}
            />
          )}
        </Card>

        <Card title="Day of week" sub={`Commands by local weekday${scope}`}>
          {!patterns ? (
            <Pending failed={patternsError !== null} height={160} />
          ) : (
            <BarList
              items={WEEK_ORDER.map((d) => ({
                label: weekdayLabel(d, "long"),
                value: patterns.weekday[d] ?? 0,
              }))}
              unit="cmds"
            />
          )}
        </Card>
      </div>

      <Card title="Weekly rhythm" sub={`Hour × weekday${scope}`}>
        {!patterns ? <Pending failed={patternsError !== null} height={190} /> : <Heatmap data={patterns.heatmap} timeZone={patterns.timeZone} />}
      </Card>

      <section className="space-y-4" aria-labelledby="failures-heading">
        <h2 id="failures-heading" className="text-lg font-semibold text-ink">
          Failures
        </h2>
        {/* Status colour is paired with an icon and a label on every tile,
            never carried by colour alone. */}
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <StatCard
            label="Success rate"
            value={o ? formatPct(o.succeeded, o.known) : "—"}
            sub={o ? `${o.succeeded.toLocaleString()} exited 0` : undefined}
            tone="brand"
            icon={CircleCheck}
          />
          <StatCard
            label="Failed"
            value={o ? formatPct(o.failed, o.known) : "—"}
            sub={o ? `${o.failed.toLocaleString()} non-zero exits` : undefined}
            tone="danger"
            icon={CircleX}
          />
          <StatCard
            label="Exit unknown"
            value={o ? o.unknown.toLocaleString() : "—"}
            // Why these are excluded, stated where the number is.
            sub="Imported or still running (-1); not in either rate"
            icon={CircleHelp}
          />
        </div>

        <Card title="Failures per day" sub={`Non-zero exits, last 30 days${scope}`}>
          {!failures ? (
            <Pending failed={failuresError !== null} height={160} />
          ) : (
            <ColumnChart
              columns={failureColumns(failures.daily)}
              label={`Failed commands per day over the last ${failures.daily.length} days`}
              emptyText="No failures in the last 30 days."
            />
          )}
        </Card>

        <div className="grid grid-cols-1 xl:grid-cols-2 gap-6">
          <Card title="Most failing programs" sub="By first word, all time">
            {!failures ? (
              <Pending failed={failuresError !== null} height={200} />
            ) : failures.byFirstWord.length === 0 ? (
              <p className="text-sm text-ink-subtle">No failures recorded.</p>
            ) : (
              <BarList
                items={failures.byFirstWord.map((c) => ({ label: c.label, value: c.failed }))}
                unit="failed"
              />
            )}
          </Card>
          <Card title="Most failing commands" sub="Exact command line, all time">
            {!failures ? (
              <Pending failed={failuresError !== null} height={200} />
            ) : failures.byCommand.length === 0 ? (
              <p className="text-sm text-ink-subtle">No failures recorded.</p>
            ) : (
              <BarList
                items={failures.byCommand.map((c) => ({ label: c.label, value: c.failed }))}
                unit="failed"
              />
            )}
          </Card>
        </div>
      </section>
    </div>
  );
}
