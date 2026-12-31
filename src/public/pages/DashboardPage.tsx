import React, { useCallback, useEffect, useRef, useState } from "react";
import { Terminal, Server, Layers, Trash2, Bot, CircleCheck, CircleX, CircleHelp, RefreshCw } from "lucide-react";
import { StatCard } from "../components/StatCard";
import { Card, Skeleton } from "../components/Card";
import { BarList } from "../components/BarList";
import { ColumnChart } from "../components/ColumnChart";
import { Heatmap } from "../components/Heatmap";
import { KpiRow } from "../components/KpiRow";
import { seriesColor } from "../components/viz";
import { getJson, errorMessage, isArray, hasNumber } from "../lib/http";
import { NOISE_VERBS } from "../lib/noise";
import { historyHref, type HistoryFilterState } from "../lib/history-filters";
import { usePurgeJobStore } from "../stores/purge-job-store";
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
  type TopCommandsResult,
} from "../lib/insights";

interface ClientOverview {
  profile: string;
  loggedIn: boolean;
  hostId?: string;
  historyDbPath: string;
  totalCommands: number;
  totalHosts: number;
  totalSessions: number;
}

interface VerbCount {
  verb: string;
  count: number;
}

interface HostCount {
  hostname: string;
  count: number;
}

/** Shared with Cleanup so the stat and the shortcut cannot disagree. */
const NOISE = new Set<string>(NOISE_VERBS);

const AUTHORS: Array<{ id: AuthorFilter; label: string }> = [
  { id: "all", label: "Everyone" },
  { id: "human", label: "Human" },
  { id: "agent", label: "Agent" },
];

/**
 * Subtitle for the most-run commands card.
 *
 * Which [stats] settings applied is known only from the response, so until
 * one arrives (and if it fails) the subtitle names neither source: defaulting
 * to "default settings" told a user with a [stats] section the wrong thing
 * while loading, and kept telling them beside the error.
 */
export function topCommandsSub(
  settings: Pick<TopCommandsResult["settings"], "source" | "invalidKeys"> | null
): string {
  const base = "All time, normalised like `atuin stats`";
  if (!settings) return base;
  return (
    base +
    (settings.source === "config" ? ", using your [stats] config" : ", with its default [stats] settings") +
    // Named, so a mistyped key does not look like it was applied.
    (settings.invalidKeys.length > 0 ? ` (ignored: ${settings.invalidKeys.join(", ")})` : "")
  );
}

/** A local `yyyy-mm-dd` for an instant, as History's date fields take it. */
function localDate(epochMs: number): string {
  const d = new Date(epochMs);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/**
 * A card body whose data has not arrived: loading, or (once its request has
 * failed) a short note pointing at the error above, so a failure does not
 * look like a load that never ends.
 */
function Pending({ failed, height }: { failed: boolean; height: number }) {
  return failed ? <p className="text-sm text-ink-subtle">Not available; see the error above.</p> : <Skeleton height={height} />;
}

/**
 * The history at a glance: what it holds, when commands run, and how often
 * they fail. Overview and Insights were two pages, with figures repeated
 * between them and labels that left out the time window, so one count read
 * as contradicting another; every figure now says its window.
 *
 * Every figure leads to History filtered to what it counts. The page reads
 * again when a purge ends, and on Refresh.
 *
 * Usage and failures are bucketed in the viewer's time zone (sent as an IANA
 * name, so DST is applied per instant) and, on a history new enough to record
 * authors, can be narrowed to commands a human typed or an agent ran.
 */
export function DashboardPage() {
  const [overview, setOverview] = useState<ClientOverview | null>(null);
  const [verbs, setVerbs] = useState<VerbCount[]>([]);
  const [hosts, setHosts] = useState<HostCount[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);

  const [author, setAuthor] = useState<AuthorFilter>("all");
  const [split, setSplit] = useState<AuthorSplit | null>(null);
  const [patterns, setPatterns] = useState<TimePatterns | null>(null);
  const [failures, setFailures] = useState<FailureStats | null>(null);
  const [top, setTop] = useState<TopCommandsResult | null>(null);
  // One error per request: a shared one let a later success clear another's
  // failure, and a failed card then looked like one still loading.
  const [authorsError, setAuthorsError] = useState<string | null>(null);
  const [patternsError, setPatternsError] = useState<string | null>(null);
  const [failuresError, setFailuresError] = useState<string | null>(null);
  const [topError, setTopError] = useState<string | null>(null);

  /** Bumped by Refresh and when a purge ends: every request runs again. */
  const [reloadKey, setReloadKey] = useState(0);
  const [loadedAt, setLoadedAt] = useState<number | null>(null);
  const refresh = useCallback(() => setReloadKey((k) => k + 1), []);

  // A purge ending changes most of these numbers.
  const lastEnded = usePurgeJobStore((st) => st.recent[0]?.id ?? null);
  const seenEnded = useRef(lastEnded);
  useEffect(() => {
    if (lastEnded === seenEnded.current) return;
    seenEnded.current = lastEnded;
    refresh();
  }, [lastEnded, refresh]);

  useEffect(() => {
    const ctrl = new AbortController();
    Promise.all([
      getJson<ClientOverview>("/api/client/overview", {
        signal: ctrl.signal,
        // All three: validating one let the others arrive undefined and
        // render as "undefined" in a stat tile.
        expect: hasNumber("totalCommands", "totalHosts", "totalSessions"),
      }),
      getJson<VerbCount[]>("/api/history/verbs", { signal: ctrl.signal, expect: isArray }),
      getJson<HostCount[]>("/api/history/hosts", { signal: ctrl.signal, expect: isArray }),
    ])
      .then(([o, v, h]) => {
        setOverview(o);
        setVerbs(v);
        setHosts(h);
        setError(null);
        setLoadedAt(Date.now());
      })
      .catch((e) => {
        if (!ctrl.signal.aborted) setError(errorMessage(e, "Failed to load the overview"));
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setLoaded(true);
      });
    getJson<AuthorSplit>("/api/insights/authors", { signal: ctrl.signal, expect: hasNumber("total", "agent", "human") })
      .then((s) => {
        setSplit(s);
        setAuthorsError(null);
      })
      .catch((e) => {
        if (!ctrl.signal.aborted) setAuthorsError(errorMessage(e, "Failed to load the author split"));
      });
    return () => ctrl.abort();
  }, [reloadKey]);

  useEffect(() => {
    // Aborted on change: switching filters quickly must not let a slower,
    // older response overwrite the newer one. Staleness is read off the
    // signal: an abort while an error body is read surfaces as an HttpError.
    const ctrl = new AbortController();
    const q = insightsQuery(author);
    setPatternsError(null);
    setFailuresError(null);
    setTopError(null);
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
    getJson<TopCommandsResult>(`/api/insights/top-commands?limit=10&author=${author}`, {
      signal: ctrl.signal,
      expect: (v) => Array.isArray((v as Partial<TopCommandsResult> | null)?.top),
    })
      .then(setTop)
      .catch((e) => {
        if (!ctrl.signal.aborted) setTopError(errorMessage(e, "Could not load the most-run commands"));
      });
    return () => ctrl.abort();
  }, [author, reloadKey]);

  // Previous figures stay up while the next author's load; a switch says so.
  useEffect(() => {
    setPatterns(null);
    setFailures(null);
    setTop(null);
  }, [author]);

  const canSplit = split !== null && split.basis !== null;
  const scope = author === "all" ? "" : author === "human" ? " · human only" : " · agent only";
  /** A History link for a figure that follows the author toggle. */
  const scoped = (filters: Partial<HistoryFilterState>) =>
    historyHref({ ...filters, ...(author === "all" ? {} : { author }) });
  const day = (date: string) => scoped({ fromDate: date, toDate: date });

  const noiseCount = verbs.filter((v) => NOISE.has(v.verb)).reduce((sum, v) => sum + v.count, 0);
  const noisePct = overview && overview.totalCommands > 0 ? Math.round((noiseCount / overview.totalCommands) * 100) : 0;
  const o = failures?.overall;
  const k = patterns?.kpis ?? null;

  return (
    <div className="p-4 sm:p-8 space-y-6">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-ink">Overview</h1>
          <p className="text-ink-subtle text-sm mt-1">
            {overview ? (
              <>
                Reading <code className="font-mono text-ink-muted">{overview.profile}</code> profile, plaintext history
                {patterns ? (
                  <>
                    , times in <code className="font-mono text-ink-muted">{patterns.timeZone}</code>
                  </>
                ) : null}
                . Every figure opens History filtered to it.
              </>
            ) : error ? (
              "Not loaded; see the error below, then Refresh."
            ) : (
              "Loading…"
            )}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          {canSplit && (
            <div role="group" aria-label="Whose commands" className="inline-flex rounded-lg border border-line bg-raised p-0.5">
              {AUTHORS.map((f) => (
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
          <button
            type="button"
            onClick={refresh}
            title={loadedAt ? `Read at ${new Date(loadedAt).toLocaleTimeString()}` : undefined}
            className="inline-flex items-center gap-1.5 rounded-lg border border-line px-3 py-1.5 text-xs text-ink-muted hover:bg-hover hover:text-ink"
          >
            <RefreshCw size={13} aria-hidden="true" />
            Refresh
          </button>
        </div>
      </header>

      {error && (
        <p role="alert" className="text-danger text-sm bg-danger-soft border border-danger/30 rounded-lg px-4 py-3">
          {error}
        </p>
      )}
      {/* Each failure says what it costs: the authors one explains why the
          toggle is missing, which otherwise just looks like an old atuin. */}
      {authorsError && (
        <p role="alert" className="text-danger text-sm bg-danger-soft border border-danger/30 rounded-lg px-4 py-3">
          The human/agent filter is unavailable: {authorsError}
        </p>
      )}
      {/* Keyed by source, not text: requests failing for a shared cause fail
          with the same message, and a shared key dropped one alert. */}
      {(
        [
          ["patterns", patternsError],
          ["failures", failuresError],
        ] as const
      ).map(
        ([source, message]) =>
          message && (
            <p key={source} role="alert" className="text-danger text-sm bg-danger-soft border border-danger/30 rounded-lg px-4 py-3">
              {message}
            </p>
          )
      )}

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <StatCard
          label="Commands"
          value={overview ? overview.totalCommands.toLocaleString() : "—"}
          sub="All time"
          tone="brand"
          icon={Terminal}
          href={historyHref({})}
        />
        <StatCard
          label="Machines"
          value={overview ? overview.totalHosts.toLocaleString() : "—"}
          sub="All time; each is listed below"
          icon={Server}
          href={historyHref({})}
        />
        <StatCard
          label="Shell sessions"
          value={overview ? overview.totalSessions.toLocaleString() : "—"}
          sub="All time"
          icon={Layers}
          href={historyHref({})}
        />
        <StatCard
          label="Navigation noise"
          value={overview ? `${noisePct}%` : "—"}
          sub={noiseCount ? `${noiseCount.toLocaleString()} prunable, all time` : "All time"}
          tone="warn"
          icon={Trash2}
          href={historyHref({ words: NOISE_VERBS.join(", ") })}
        />
      </div>

      {canSplit && split && (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <StatCard
            label="Agent-authored"
            value={formatPct(split.agent, split.total)}
            sub={`${split.agent.toLocaleString()} of ${split.total.toLocaleString()} commands, all time`}
            icon={Bot}
            href={historyHref({ author: "agent" })}
          />
          <StatCard
            label="Human-authored"
            value={formatPct(split.human, split.total)}
            sub={
              split.basis === "name"
                ? "All time; classified by author name: this atuin predates author_kind"
                : `${split.human.toLocaleString()} commands, all time`
            }
            href={historyHref({ author: "human" })}
          />
        </div>
      )}

      <KpiRow
        kpis={k}
        links={{
          ...(k?.busiestDay ? { busiestDay: day(k.busiestDay.date) } : {}),
          ...(k?.busiestHour ? { busiestHour: scoped({ hour: String(k.busiestHour.hour) }) } : {}),
          unique: scoped({}),
          perSession: scoped({}),
          time: scoped({ sort: "duration" }),
          ...(k?.firstSeenMs != null ? { firstSeen: day(localDate(k.firstSeenMs)) } : {}),
          ...(k?.lastSeenMs != null ? { lastSeen: day(localDate(k.lastSeenMs)) } : {}),
        }}
      />

      <Card title="Daily activity" sub={`Commands recorded per local day, last 30 days${scope}`}>
        {!failures ? (
          <Pending failed={failuresError !== null} height={160} />
        ) : (
          <ColumnChart
            columns={failures.daily.map((d, i) => ({
              key: d.date,
              value: d.total,
              tick: i === 0 || i === failures.daily.length - 1 ? formatDate(d.date) : undefined,
              description: `${formatDate(d.date)}: ${d.total.toLocaleString()} commands`,
              href: day(d.date),
            }))}
            label={`Commands per day over the last ${failures.daily.length} days`}
            emptyText="Nothing recorded in the last 30 days."
          />
        )}
      </Card>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <Card
          title="Most-run commands"
          // Counted as `atuin stats` counts them, so the two agree: prefixes
          // like sudo dropped, `git commit` kept whole, ignored commands out,
          // and each piece of a pipeline counted.
          sub={topCommandsSub(top?.settings ?? null) + scope}
        >
          {topError ? (
            <p className="text-sm text-danger">{topError}</p>
          ) : !top ? (
            <Skeleton height={200} />
          ) : (
            <BarList
              // Opens History searching for it: pipeline pieces (`… | grep`)
              // and dropped prefixes are why that lists more than the count.
              items={top.top.map((c) => ({ label: c.command, value: c.count, href: scoped({ search: c.command }) }))}
            />
          )}
        </Card>

        <Card title="By machine" sub="Where the commands were run, all time">
          {!loaded ? (
            <Skeleton height={200} />
          ) : (
            <BarList
              items={hosts.map((h, i) => ({
                label: h.hostname.split(":")[0] ?? h.hostname,
                value: h.count,
                color: seriesColor(i),
                href: historyHref({ host: h.hostname }),
              }))}
            />
          )}
        </Card>
      </div>

      <div className="grid grid-cols-1 xl:grid-cols-2 gap-6">
        <Card title="Hour of day" sub={`Commands by local hour, all time${scope}`}>
          {!patterns ? (
            <Pending failed={patternsError !== null} height={160} />
          ) : (
            <ColumnChart
              columns={patterns.hourly.map((count, hour) => ({
                key: String(hour),
                value: count,
                tick: hour % 3 === 0 ? hourLabel(hour) : undefined,
                description: `${hourRange(hour)}: ${count.toLocaleString()} commands`,
                href: scoped({ hour: String(hour) }),
              }))}
              label={`Commands by hour of day, ${patterns.timeZone}`}
            />
          )}
        </Card>

        <Card title="Day of week" sub={`Commands by local weekday, all time${scope}`}>
          {!patterns ? (
            <Pending failed={patternsError !== null} height={160} />
          ) : (
            <BarList
              items={WEEK_ORDER.map((d) => ({
                label: weekdayLabel(d, "long"),
                value: patterns.weekday[d] ?? 0,
                href: scoped({ weekday: String(d) }),
              }))}
              unit="cmds"
            />
          )}
        </Card>
      </div>

      <Card title="Weekly rhythm" sub={`Hour × weekday, all time${scope}`}>
        {!patterns ? (
          <Pending failed={patternsError !== null} height={190} />
        ) : (
          <Heatmap
            data={patterns.heatmap}
            timeZone={patterns.timeZone}
            hrefFor={(d, hour) => scoped({ weekday: String(d), hour: String(hour) })}
          />
        )}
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
            sub={o ? `${o.succeeded.toLocaleString()} exited 0, all time` : undefined}
            tone="brand"
            icon={CircleCheck}
            href={scoped({ status: "success" })}
          />
          <StatCard
            label="Failed"
            value={o ? formatPct(o.failed, o.known) : "—"}
            sub={o ? `${o.failed.toLocaleString()} non-zero exits, all time` : undefined}
            tone="danger"
            icon={CircleX}
            href={scoped({ status: "failed" })}
          />
          <StatCard
            label="Exit unknown"
            value={o ? o.unknown.toLocaleString() : "—"}
            // Why these are excluded, stated where the number is.
            sub="All time; imported or still running (-1), in neither rate"
            icon={CircleHelp}
            href={scoped({ status: "unknown" })}
          />
        </div>

        <Card title="Failures per day" sub={`Non-zero exits per local day, last 30 days${scope}`}>
          {!failures ? (
            <Pending failed={failuresError !== null} height={160} />
          ) : (
            <ColumnChart
              columns={failures.daily.map((d, i) => ({
                key: d.date,
                value: d.failed,
                // Ends only: thirty date labels do not fit, and the tooltip names each.
                tick: i === 0 || i === failures.daily.length - 1 ? formatDate(d.date) : undefined,
                description:
                  `${formatDate(d.date)}: ${d.failed.toLocaleString()} failed of ` +
                  `${d.known.toLocaleString()} with a known exit (${formatPct(d.failed, d.known)})`,
                href: scoped({ status: "failed", fromDate: d.date, toDate: d.date }),
              }))}
              label={`Failed commands per day over the last ${failures.daily.length} days`}
              emptyText="No failures in the last 30 days."
            />
          )}
        </Card>

        <div className="grid grid-cols-1 xl:grid-cols-2 gap-6">
          <Card title="Most failing programs" sub={`By first word, all time${scope}`}>
            {!failures ? (
              <Pending failed={failuresError !== null} height={200} />
            ) : failures.byFirstWord.length === 0 ? (
              <p className="text-sm text-ink-subtle">No failures recorded.</p>
            ) : (
              <BarList
                items={failures.byFirstWord.map((c) => ({
                  label: c.label,
                  value: c.failed,
                  href: scoped({ status: "failed", words: c.label }),
                }))}
                unit="failed"
              />
            )}
          </Card>
          <Card title="Most failing commands" sub={`Exact command line, all time${scope}`}>
            {!failures ? (
              <Pending failed={failuresError !== null} height={200} />
            ) : failures.byCommand.length === 0 ? (
              <p className="text-sm text-ink-subtle">No failures recorded.</p>
            ) : (
              <BarList
                items={failures.byCommand.map((c) => ({
                  label: c.label,
                  value: c.failed,
                  href: scoped({ status: "failed", search: c.label, match: "exact" }),
                }))}
                unit="failed"
              />
            )}
          </Card>
        </div>
      </section>
    </div>
  );
}
