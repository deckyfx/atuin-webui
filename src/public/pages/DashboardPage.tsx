import React, { useEffect, useState } from "react";
import { StatCard } from "../components/StatCard";
import { Terminal, Server, Layers, Trash2 } from "lucide-react";
import { Card, Skeleton } from "../components/Card";
import { ActivityChart } from "../components/ActivityChart";
import { BarList } from "../components/BarList";
import { seriesColor } from "../components/viz";
import { getJson, errorMessage, isArray, hasNumber, isAbort } from "../lib/http";
import { NOISE_VERBS } from "../lib/noise";
import { KpiRow } from "../components/KpiRow";
import { insightsQuery, type TimePatterns, type TopCommandsResult } from "../lib/insights";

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

interface DayCount {
  day: string;
  count: number;
}

/** Shared with the Prune page so the stat and the shortcut cannot disagree. */
const NOISE = new Set<string>(NOISE_VERBS);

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
  const base = "Normalised like `atuin stats`";
  if (!settings) return base;
  return (
    base +
    (settings.source === "config"
      ? ", using your [stats] config"
      : ", with its default [stats] settings") +
    // Named, so a mistyped key does not look like it was applied.
    (settings.invalidKeys.length > 0 ? ` (ignored: ${settings.invalidKeys.join(", ")})` : "")
  );
}

export function DashboardPage() {
  const [overview, setOverview] = useState<ClientOverview | null>(null);
  const [verbs, setVerbs] = useState<VerbCount[]>([]);
  const [hosts, setHosts] = useState<HostCount[]>([]);
  const [activity, setActivity] = useState<DayCount[]>([]);
  const [error, setError] = useState<string | null>(null);
  // Distinct from "arrays are empty": a genuinely empty history would
  // otherwise show loading placeholders forever.
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    Promise.all([
      getJson<ClientOverview>("/api/client/overview", {
        // All three: validating one let the others arrive undefined and
        // render as "undefined" in a stat tile.
        expect: hasNumber("totalCommands", "totalHosts", "totalSessions"),
      }),
      getJson<VerbCount[]>("/api/history/verbs", { expect: isArray }),
      getJson<HostCount[]>("/api/history/hosts", { expect: isArray }),
      getJson<DayCount[]>("/api/history/activity", { expect: isArray }),
    ])
      .then(([o, v, h, a]) => {
        setOverview(o);
        setVerbs(v);
        setHosts(h);
        setActivity(a);
      })
      .catch((e) => setError(errorMessage(e, "Failed to load the overview")))
      .finally(() => setLoaded(true));
  }, []);

  // Loaded apart from the overview above: these are extras, and a failure in
  // either (an unknown zone, a slow config read) should cost its own tile or
  // card, not blank the whole page through the shared Promise.all.
  const [patterns, setPatterns] = useState<TimePatterns | null>(null);
  const [top, setTop] = useState<TopCommandsResult | null>(null);
  const [topError, setTopError] = useState<string | null>(null);
  useEffect(() => {
    const ctrl = new AbortController();
    getJson<TimePatterns>(`/api/insights/patterns?${insightsQuery("all")}`, {
      signal: ctrl.signal,
      expect: (v) => typeof (v as Partial<TimePatterns> | null)?.kpis === "object",
    })
      .then(setPatterns)
      .catch(() => {
        // The tiles stay at "—"; the Insights page reports the error in full.
      });
    getJson<TopCommandsResult>("/api/insights/top-commands?limit=10", {
      signal: ctrl.signal,
      expect: (v) => Array.isArray((v as Partial<TopCommandsResult> | null)?.top),
    })
      .then(setTop)
      .catch((e) => {
        if (!isAbort(e)) setTopError(errorMessage(e, "Could not load the most-run commands"));
      });
    return () => ctrl.abort();
  }, []);

  const noiseCount = verbs
    .filter((v) => NOISE.has(v.verb))
    .reduce((sum, v) => sum + v.count, 0);
  const noisePct =
    overview && overview.totalCommands > 0
      ? Math.round((noiseCount / overview.totalCommands) * 100)
      : 0;

  if (error) {
    return (
      <div className="p-4 sm:p-8">
        <p className="text-danger text-sm bg-danger-soft border border-danger/30 rounded-lg px-4 py-3">
          {error}
        </p>
      </div>
    );
  }

  return (
    <div className="p-4 sm:p-8 space-y-6">
      <header>
        <h1 className="text-2xl font-bold text-ink">Overview</h1>
        <p className="text-ink-subtle text-sm mt-1">
          {overview ? (
            <>
              Reading <code className="font-mono text-ink-muted">{overview.profile}</code>{" "}
              profile — plaintext history, no key required.
            </>
          ) : (
            "Loading…"
          )}
        </p>
      </header>

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <StatCard
          label="Commands"
          value={overview ? overview.totalCommands.toLocaleString() : "—"}
          tone="brand" icon={Terminal}
        />
        <StatCard
          label="Machines"
          value={overview ? overview.totalHosts.toLocaleString() : "—"}
          icon={Server}
        />
        <StatCard
          label="Shell sessions"
          value={overview ? overview.totalSessions.toLocaleString() : "—"}
          icon={Layers}
        />
        <StatCard
          label="Navigation noise"
          value={overview ? `${noisePct}%` : "—"}
          sub={noiseCount ? `${noiseCount.toLocaleString()} prunable` : undefined}
          tone="warn" icon={Trash2}
        />
      </div>

      <KpiRow kpis={patterns?.kpis ?? null} />

      <Card title="Daily activity" sub="Commands recorded per day, last 30 days">
        {!loaded ? (
          <Skeleton height={160} />
        ) : (
          <ActivityChart data={activity} />
        )}
      </Card>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <Card
          title="Most-run commands"
          // Counted as `atuin stats` counts them, so the two agree: prefixes
          // like sudo dropped, `git commit` kept whole, ignored commands out.
          sub={topCommandsSub(top?.settings ?? null)}
        >
          {topError ? (
            <p className="text-sm text-danger">{topError}</p>
          ) : !top ? (
            <Skeleton height={200} />
          ) : (
            <BarList items={top.top.map((c) => ({ label: c.command, value: c.count }))} />
          )}
        </Card>

        <Card title="By machine" sub="Where the commands were run">
          {!loaded ? (
            <Skeleton height={200} />
          ) : (
            <BarList
              items={hosts.map((h, i) => ({
                label: h.hostname.split(":")[0] ?? h.hostname,
                value: h.count,
                color: seriesColor(i),
              }))}
            />
          )}
        </Card>
      </div>
    </div>
  );
}
