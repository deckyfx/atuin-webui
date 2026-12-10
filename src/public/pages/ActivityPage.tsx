import React, { useEffect, useState } from "react";
import { getJson, errorMessage, isArray } from "../lib/http";
import { TableRegion } from "../components/TableRegion";
import { SyncHealth } from "../components/SyncHealth";

interface ActivityDay {
  date: string;
  count: number;
}

export function ActivityPage() {
  const [activity, setActivity] = useState<ActivityDay[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    getJson<ActivityDay[]>("/api/stats/activity", { expect: isArray })
      .then(setActivity)
      .catch((err) => setError(errorMessage(err, "Failed to load activity")))
      .finally(() => setLoading(false));
  }, []);

  const maxCount = Math.max(...activity.map((a) => a.count), 1);
  const total = activity.reduce((sum, a) => sum + a.count, 0);

  return (
    // Same padding as every other page: without it the admin pages sat flush
    // against the sidebar.
    <div className="p-4 sm:p-8 space-y-6">
      <div>
        <h1 className="text-xl font-semibold text-ink">Sync Activity</h1>
        {!loading && !error && (
          <p className="text-ink-subtle text-sm mt-1">
            {total.toLocaleString()} records synced across {activity.length} day{activity.length !== 1 ? "s" : ""}
          </p>
        )}
      </div>

      {/* Loading and error cover only this section. They used to return
          before SyncHealth mounted, so one failed activity request (never
          retried) also hid sync health, which has its own endpoint and
          reports its own errors. */}
      {loading ? (
        <div className="text-ink-subtle text-sm">Loading…</div>
      ) : error ? (
        <div role="alert" className="text-danger text-sm">
          {error}
        </div>
      ) : activity.length === 0 ? (
        <div className="text-ink-subtle text-sm">No sync activity found.</div>
      ) : (
        <div className="space-y-4">
          {/* Bar chart */}
          <div className="rounded-xl border border-line p-5 space-y-3">
            <h2 className="text-sm font-medium text-ink-muted uppercase tracking-wider">
              Records per Day
            </h2>
            <div className="space-y-2">
              {activity.map((day) => {
                const pct = (day.count / maxCount) * 100;
                return (
                  <div key={day.date} className="flex items-center gap-3">
                    <span className="text-xs text-ink-subtle w-24 shrink-0 text-right">{day.date}</span>
                    <div className="flex-1 h-5 bg-hover rounded-sm overflow-hidden">
                      <div
                        className="h-full bg-brand rounded-sm transition-all"
                        style={{ width: `${pct}%` }}
                      />
                    </div>
                    <span className="text-xs text-ink-muted w-16 shrink-0 text-right">
                      {day.count.toLocaleString()}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>

          {/* Table */}
          <TableRegion label="Record-store activity by day">
            <table data-stack aria-label="Record-store activity by day" className="w-full text-sm">
              <thead>
                <tr className="border-b border-line bg-hover">
                  <th className="text-left px-4 py-3 text-ink-subtle font-medium">Date</th>
                  <th className="text-right px-4 py-3 text-ink-subtle font-medium">Records Synced</th>
                  <th className="text-right px-4 py-3 text-ink-subtle font-medium">% of Total</th>
                </tr>
              </thead>
              <tbody>
                {activity.map((day, i) => (
                  <tr
                    key={day.date}
                    className={`border-b border-line ${i % 2 === 0 ? "" : "bg-raised"}`}
                  >
                    <th scope="row" data-label="Date" className="px-4 py-3 text-left font-normal text-ink">
                      {day.date}
                    </th>
                    <td data-label="Records synced" className="px-4 py-3 text-right text-brand font-medium">
                      {day.count.toLocaleString()}
                    </td>
                    <td data-label="% of total" className="px-4 py-3 text-right text-ink-subtle">
                      {total > 0 ? ((day.count / total) * 100).toFixed(1) : "0.0"}%
                    </td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr className="border-t border-line-strong bg-hover">
                  <th scope="row" className="px-4 py-3 text-left text-ink-muted font-medium">Total</th>
                  <td data-label="Records synced" className="px-4 py-3 text-right text-ink font-bold">
                    {total.toLocaleString()}
                  </td>
                  <td data-label="% of total" className="px-4 py-3 text-right text-ink-muted">100%</td>
                </tr>
              </tfoot>
            </table>
          </TableRegion>
        </div>
      )}

      <SyncHealth />
    </div>
  );
}
