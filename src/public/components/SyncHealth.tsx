import React, { useEffect, useId, useState } from "react";
import { AlertTriangle } from "lucide-react";
import { getJson, errorMessage, isAbort, isArray, hasNumber } from "../lib/http";
import { TableRegion } from "./TableRegion";

interface TagHealth {
  tag: string;
  records: number;
  maxIdx: number;
  lastRecord: number | null;
  payloadBytes: number;
}

interface HostHealth {
  host: string;
  lastRecord: number | null;
  stale: boolean;
  records: number;
  payloadBytes: number;
  tags: TagHealth[];
}

interface UserHealth {
  userId: number;
  username: string | null;
  hosts: HostHealth[];
  staleHosts: number;
}

interface SyncHealthData {
  staleDays: number;
  asOf: number;
  users: UserHealth[];
}

const isHealth = (v: unknown): boolean =>
  hasNumber("staleDays", "asOf")(v) && isArray((v as SyncHealthData).users);

/** Bytes in the largest unit that keeps the number at or above 1. */
function formatBytes(n: number): string {
  const units = ["B", "KB", "MB", "GB"];
  let value = n;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
}

/** A whole number of days in the range the server accepts, or null. */
export function parseDays(value: string): number | null {
  if (!/^\d+$/.test(value.trim())) return null;
  const n = Number(value);
  return n >= 1 && n <= 3650 ? n : null;
}

function formatWhen(ms: number | null): string {
  return ms === null ? "never" : new Date(ms).toLocaleString();
}

/**
 * Record-store health per user, host and tag.
 *
 * What upstream's sync STATUS answers (the newest idx per host and tag), plus
 * counts, sizes and recency, with hosts that have gone quiet flagged. The
 * server stores records encrypted, so this is all it can say about them.
 */
export function SyncHealth() {
  const [staleDays, setStaleDays] = useState(30);
  /** What the threshold field shows, possibly empty or mid-edit. */
  const [draft, setDraft] = useState("30");
  const draftValid = parseDays(draft) !== null;
  const [data, setData] = useState<SyncHealthData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const headingId = useId();
  const inputId = useId();

  useEffect(() => {
    // Debounced and aborted on change, so stepping the threshold with the
    // arrow keys neither floods the server nor lets an older response win.
    const controller = new AbortController();
    const timer = setTimeout(() => {
      getJson<SyncHealthData>(`/api/sync-health?staleDays=${staleDays}`, {
        signal: controller.signal,
        expect: isHealth,
      })
        .then((d) => {
          setData(d);
          setError(null);
        })
        .catch((err) => {
          if (!isAbort(err)) setError(errorMessage(err, "Failed to load sync health"));
        });
    }, 250);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [staleDays]);

  return (
    <section aria-labelledby={headingId} className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 id={headingId} className="text-lg font-semibold text-ink">
            Sync health
          </h2>
          <p className="text-ink-subtle text-sm mt-0.5">
            Per host and record type: count, newest index, last record and encrypted size.
            {/* A snapshot: "stale" is judged at this moment and not refreshed
                while the page stays open, so say when that was. */}
            {data && <> Measured {formatWhen(data.asOf)}.</>}
          </p>
        </div>
        <label htmlFor={inputId} className="flex items-center gap-2 text-xs text-ink-subtle">
          Flag hosts silent for
          <input
            id={inputId}
            type="number"
            min={1}
            max={3650}
            value={draft}
            aria-invalid={!draftValid || undefined}
            onChange={(e) => {
              // The field shows the draft as typed, so it can be cleared and
              // retyped; a controlled number bound to `staleDays` snapped back
              // to the last valid value on every keystroke that emptied it.
              // Only a whole number in range moves the threshold.
              setDraft(e.target.value);
              const n = parseDays(e.target.value);
              if (n !== null) setStaleDays(n);
            }}
            // Leaving the field with nothing usable in it shows the threshold
            // actually in force again, rather than a value nothing reflects.
            onBlur={() => {
              if (!draftValid) setDraft(String(staleDays));
            }}
            className="w-20 rounded-lg border border-line bg-raised px-2 py-1 text-sm text-ink tabular-nums"
          />
          days
        </label>
      </div>

      {error && (
        <p role="alert" className="text-danger text-sm">
          {error}
        </p>
      )}
      {!data && !error && <p className="text-ink-subtle text-sm">Loading…</p>}
      {data && data.users.length === 0 && (
        <p className="text-ink-subtle text-sm">The record store is empty.</p>
      )}

      {data?.users.map((user) => {
        const name = user.username ?? `Deleted user #${user.userId}`;
        return (
          <div key={user.userId} className="space-y-2">
            <h3 className="text-sm font-medium text-ink flex items-center gap-2">
              {name}
              <span className="text-xs font-normal text-ink-subtle">
                {user.hosts.length} host{user.hosts.length === 1 ? "" : "s"}
              </span>
              {user.staleHosts > 0 && (
                <span className="inline-flex items-center gap-1 rounded-full bg-warn-soft px-2 py-0.5 text-xs font-normal text-warn">
                  <AlertTriangle size={11} aria-hidden="true" />
                  {user.staleHosts} silent {data.staleDays}+ days
                </span>
              )}
            </h3>
            <TableRegion label={`Sync health for ${name}`}>
              <table data-stack aria-label={`Sync health for ${name}`} className="w-full text-sm">
                <thead>
                  <tr className="border-b border-line bg-hover">
                    <th className="text-left px-4 py-2 text-ink-subtle font-medium">Host</th>
                    <th className="text-left px-4 py-2 text-ink-subtle font-medium">Tag</th>
                    <th className="text-right px-4 py-2 text-ink-subtle font-medium">Records</th>
                    <th className="text-right px-4 py-2 text-ink-subtle font-medium">Max idx</th>
                    <th className="text-left px-4 py-2 text-ink-subtle font-medium">Last record</th>
                    <th className="text-right px-4 py-2 text-ink-subtle font-medium">Payload</th>
                  </tr>
                </thead>
                <tbody>
                  {user.hosts.flatMap((host) =>
                    host.tags.map((tag, i) => (
                      <tr
                        key={`${host.host}:${tag.tag}`}
                        className={`border-b border-line ${host.stale ? "bg-warn-soft/40" : ""}`}
                      >
                        <th
                          scope="row"
                          data-label="Host"
                          className="px-4 py-2 text-left font-normal"
                        >
                          {/* Repeated on every row, not spanned: the stacked
                              layout shows each row on its own, and a row
                              without its host would be unattributable. */}
                          <code className="font-mono text-xs text-ink" title={host.host}>
                            {host.host.slice(0, 12)}
                          </code>
                          {host.stale && i === 0 && (
                            <span className="ms-2 text-xs text-warn">
                              silent since {formatWhen(host.lastRecord)}
                            </span>
                          )}
                        </th>
                        <td data-label="Tag" className="px-4 py-2 font-mono text-xs text-ink-muted">
                          {tag.tag}
                        </td>
                        <td data-label="Records" className="px-4 py-2 text-right tabular-nums text-ink-muted">
                          {tag.records.toLocaleString()}
                        </td>
                        <td data-label="Max idx" className="px-4 py-2 text-right tabular-nums text-ink-muted">
                          {tag.maxIdx.toLocaleString()}
                        </td>
                        <td data-label="Last record" className="px-4 py-2 text-xs text-ink-subtle">
                          {formatWhen(tag.lastRecord)}
                        </td>
                        <td data-label="Payload" className="px-4 py-2 text-right tabular-nums text-xs text-ink-subtle">
                          {formatBytes(tag.payloadBytes)}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </TableRegion>
          </div>
        );
      })}
    </section>
  );
}
