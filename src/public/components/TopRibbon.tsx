import React, { useEffect, useState } from "react";
import { RefreshCw, Sun, Moon, ShieldAlert, Database, Loader2 } from "lucide-react";
import { useThemeStore } from "../stores/theme-store";
import { useToastStore } from "../stores/toast-store";
import { postJson, errorMessage } from "../lib/http";
import { useStatusStore } from "../stores/status-store";
import { NavDrawer } from "./NavDrawer";
import { purgeRunningTitle, usePurgeJobStore, usePurgeRunning } from "../stores/purge-job-store";

/**
 * Two-state colour scheme toggle: "follow the OS" or "the other one".
 *
 * Both faces are in the markup and styles.css shows the one matching the
 * scheme on screen, so the button stays truthful when the OS switches scheme
 * with no script running. Its accessible name is the visible face's hidden
 * text, which names the action rather than the state.
 */
function ThemeToggle() {
  const toggle = useThemeStore((s) => s.toggle);
  return (
    <button
      type="button"
      onClick={toggle}
      className="theme-toggle rounded-lg border border-line p-1.5 text-ink-muted hover:text-ink hover:bg-hover"
    >
      <span data-when="light" className="items-center">
        <Sun size={14} aria-hidden="true" />
        <span className="sr-only">Switch to dark theme</span>
      </span>
      <span data-when="dark" className="items-center">
        <Moon size={14} aria-hidden="true" />
        <span className="sr-only">Switch to light theme</span>
      </span>
    </button>
  );
}

/**
 * Sticky global ribbon.
 *
 * Carries the two things that must be reachable and visible from every page:
 * which profile is armed (a `live` prune reaches every synced machine) and a
 * manual sync.
 */
export function TopRibbon() {
  const push = useToastStore((s) => s.push);
  const status = useStatusStore((s) => s.status);
  // The badge distinguishes "unavailable" from "loading" rather than showing
  // an ellipsis forever when the request failed.
  const statusFailed = useStatusStore((s) => s.failed);
  const loadStatus = useStatusStore((s) => s.load);
  const [syncing, setSyncing] = useState(false);
  const purgeRunning = usePurgeRunning();
  const queued = usePurgeJobStore((s) => s.queue.length);

  // The ribbon is mounted on every page, so it owns the one status request;
  // the brand header reads the version from the same response.
  useEffect(() => loadStatus(), [loadStatus]);

  // Whether a purge job is running, for every page's buttons: read once
  // here, again when the tab comes back to the front, and polled while one
  // runs (stores/purge-job-store).
  useEffect(() => {
    const refresh = usePurgeJobStore.getState().refresh;
    refresh();
    const onFocus = () => refresh();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);

  async function sync() {
    setSyncing(true);
    try {
      const body = await postJson<{ success?: boolean; output?: string }>("/api/sync");
      push(body.success ? "success" : "error", body.output || "Sync finished.");
    } catch (err) {
      // The server's message names the actual failure; "Sync finished" did not.
      push("error", errorMessage(err, "Sync failed."));
    } finally {
      setSyncing(false);
    }
  }

  const live = status?.profile === "live";
  // Until the status arrives the profile is unknown, and "safe to experiment"
  // is the one claim that must not be made on a guess.
  const known = status !== null;

  return (
    <header className="sticky top-0 z-30 flex items-center gap-3 sm:gap-4 h-12 px-4 sm:px-5 border-b border-line bg-overlay/85 backdrop-blur-md">
      <NavDrawer />
      <div
        className={`flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium ${
          live && known
            ? "border-warn/40 bg-warn-soft text-warn"
            : "border-line bg-raised text-ink-muted"
        }`}
        title={
          !known
            ? statusFailed
              ? "Could not read the client profile — the dashboard API is unreachable"
              : "Checking which client profile is active…"
            : live
              ? "Deletions reach every synced machine"
              : status?.profile === "sandbox"
                ? "Disposable sandbox client — safe to experiment"
                : // Neither profile: say what it is rather than promising
                  // safety for a client this UI knows nothing about.
                  `Profile "${status?.profile}" — deletions affect whichever client this is`
        }
      >
        {known && live ? <ShieldAlert size={13} /> : <Database size={13} />}
        {/* "…" means still loading. A failed request never resolves, so it
            gets its own label rather than an ellipsis that waits forever. */}
        {status ? status.profile : statusFailed ? "unavailable" : "…"}
      </div>

      <div className="flex-1" />

      {purgeRunning && (
        <a
          href="#analysis"
          className="flex items-center gap-1.5 rounded-lg border border-line px-2.5 py-1.5 text-xs text-ink-muted hover:text-ink hover:bg-hover"
          title="Open Analysis to follow it, stop it, or see the queue"
        >
          <Loader2 size={13} className="motion-safe:animate-spin" aria-hidden="true" />
          Purging {purgeRunning.label}
          {purgeRunning.total > 0 &&
            ` · ${(purgeRunning.total - purgeRunning.distinctLeft).toLocaleString()}/${purgeRunning.total.toLocaleString()}`}
          {queued > 0 && <span className="text-ink-subtle">{` · +${queued} queued`}</span>}
        </a>
      )}

      <button
        onClick={sync}
        disabled={syncing || purgeRunning !== null}
        title={purgeRunningTitle(purgeRunning)}
        className="flex items-center gap-1.5 rounded-lg border border-line px-2.5 py-1.5 text-xs font-medium text-ink-muted hover:text-ink hover:bg-hover disabled:opacity-50"
      >
        <RefreshCw size={13} className={syncing ? "motion-safe:animate-spin" : undefined} />
        {syncing ? "Syncing…" : "Sync"}
      </button>

      <ThemeToggle />
    </header>
  );
}
