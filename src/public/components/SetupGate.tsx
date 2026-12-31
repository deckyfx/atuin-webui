import React, { useEffect, useRef, useState } from "react";
import { LogIn, KeyRound, Download } from "lucide-react";
import { getJson, postJson, errorMessage, SESSION_LOST_EVENT } from "../lib/http";
import { useProfileStore } from "../stores/profile-store";
import { SignInForm } from "./SignInForm";

interface SetupStatus {
  profile: string;
  loggedIn: boolean;
  hostId?: string;
  needsSetup: boolean;
  atuinInstalled: boolean;
  historyAvailable: boolean;
  /** No binary: the setup form cannot do anything useful. */
  blocked: boolean;
}

/** `/api/session`: whether this browser is in, and which screen to show if not. */
interface SessionState {
  authenticated: boolean;
  /** "setup": no owner yet, only the token gets in. "login": the owner's password does. */
  mode: "setup" | "login";
  /** The OIDC sign-in button while one is linked, else null; `only` when password sign-in is off. */
  oidc?: { buttonText: string; only: boolean } | null;
}

/**
 * Sign-in, then first-run bootstrap.
 *
 * Signed out, it shows the atuin-account sign-in form once the dashboard has
 * an owner, and the token instructions before it does. Signed in on a client
 * that has never logged in, it shows the setup form, whose success makes the
 * account entered there the owner.
 *
 * Credentials are collected here rather than stored in .env: the password is
 * used once by `atuin login` and never persisted by the dashboard, and the key
 * is handed to atuin which writes it to data_dir/key at 0600. Once meta.db
 * holds a session token this gate never appears again.
 */
export function SetupGate({ children }: { children: React.ReactNode }) {
  const [status, setStatus] = useState<SetupStatus | null>(null);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  /** The first sync after a successful setup login is running. */
  const [syncing, setSyncing] = useState(false);
  /** Why that first sync failed; shown until the user continues. */
  const [syncError, setSyncError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [loadError, setLoadError] = useState<string | null>(null);
  const [session, setSession] = useState<SessionState | null>(null);
  const [installing, setInstalling] = useState(false);
  const [installError, setInstallError] = useState<string | null>(null);
  // Retry can start concurrent requests; only the newest may write state, or a
  // slow earlier failure lands after a fast success and hides a working page.
  const requestSeq = useRef(0);

  /**
   * Re-reads sign-in and setup state.
   *
   * @param signedIn A successful sign-in just answered: that answer is the
   *   proof, so it is taken as is rather than probed again, where a failed
   *   probe would leave the sign-in form up after a sign-in that worked.
   */
  const refresh = async (signedIn?: SessionState) => {
    const seq = ++requestSeq.current;
    try {
      // Sign-in state first: /api/setup/status is behind the guard, and a
      // 401 there cannot say whether to ask for a password or the token.
      const s = signedIn ?? (await getJson<SessionState>("/api/session"));
      if (seq !== requestSeq.current) return;
      setSession(s);
      if (!s.authenticated) {
        // Confirmed signed out: whoever signs in next may be another owner.
        useProfileStore.getState().reset();
        setStatus(null);
        setLoadError(null);
        return;
      }
      const st = await getJson<SetupStatus>("/api/setup/status");
      if (seq !== requestSeq.current) return;
      setStatus(st);
      setLoadError(null);
    } catch (err) {
      // `status === null` also means "still loading", so a failure that only
      // cleared it rendered a permanently blank page with no explanation.
      if (seq !== requestSeq.current) return;
      setLoadError(errorMessage(err));
    }
  };

  useEffect(() => {
    void refresh();
    // Any API call answered 401 (the session lapsed or was revoked while the
    // page was open) brings the sign-in screen back.
    const onLost = () => void refresh();
    window.addEventListener(SESSION_LOST_EVENT, onLost);
    return () => window.removeEventListener(SESSION_LOST_EVENT, onLost);
  }, []);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await postJson("/api/setup/login", { username, password, key });
    } catch (err) {
      // Covers transport failure and a non-2xx alike.
      setError(errorMessage(err, "Login request failed."));
      setBusy(false);
      return;
    }
    // Drop the secrets from component state immediately on success.
    setPassword("");
    setKey("");

    // `atuin login` only connects the client: its history.db stays empty
    // until a sync, so the dashboard would open on zeros. Sync now, then
    // reload the whole page so every view starts from the synced data rather
    // than the empty state it cached.
    setSyncing(true);
    try {
      await postJson("/api/sync", {});
      window.location.reload();
      return;
    } catch (err) {
      // The login stands; say why the history is not there yet (a key that
      // cannot read this server's data is the usual cause) and continue, so
      // the cause can be fixed and Sync pressed again.
      setSyncError(errorMessage(err, "The sync failed."));
      setSyncing(false);
      setBusy(false);
    }
  }

  async function installAtuin() {
    setInstalling(true);
    setInstallError(null);
    try {
      await postJson("/api/doctor/install-atuin", {});
      // Re-read rather than assume: the status endpoint is what decides
      // whether this screen still applies.
      await refresh();
    } catch (err) {
      setInstallError(errorMessage(err, "Could not install atuin"));
    } finally {
      setInstalling(false);
    }
  }

  // Logged in, but the first sync failed: said here, on its own screen,
  // because continuing replaces this component with the (empty) dashboard.
  // Only while signed in: a sync answered 401 means the session lapsed, and
  // the sign-in screen below comes first.
  if (syncError && session?.authenticated) {
    return (
      <div className="min-h-screen flex items-center justify-center p-8">
        <div className="max-w-lg" role="alert">
          <h1 className="text-2xl font-bold text-ink mb-2">Logged in, but the first sync failed</h1>
          <p className="text-ink-muted text-sm mb-3">
            Your history is not in the dashboard yet. Fix the cause below, then use Sync now.
          </p>
          <pre className="whitespace-pre-wrap break-words text-xs text-danger bg-danger-soft border border-danger/30 rounded-lg px-4 py-2 max-h-64 overflow-auto">
            {syncError}
          </pre>
          <button
            type="button"
            onClick={() => {
              setSyncError(null);
              void refresh();
            }}
            className="mt-4 inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-brand-soft border border-brand/40 text-brand text-sm font-medium hover:brightness-110"
          >
            Continue to the dashboard
          </button>
        </div>
      </div>
    );
  }

  // Signed out with an owner to sign in as: the everyday case.
  if (session && !session.authenticated && session.mode === "login" && !loadError) {
    return (
      <SignInForm
        oidc={session.oidc ?? null}
        onSignedIn={() => {
          // A new sign-in may be a new owner: nothing cached from before it counts.
          useProfileStore.getState().reset();
          void refresh({ authenticated: true, mode: "login" });
        }}
      />
    );
  }

  // Signed out before there is an owner: the app shell loads for anyone, but
  // the data does not, so the visitor sees how to get in rather than a
  // dashboard that silently shows nothing.
  if (session && !session.authenticated && !loadError) {
    return (
      <div className="min-h-screen flex items-center justify-center p-8">
        <div className="max-w-lg">
          <h1 className="text-2xl font-bold text-ink mb-2 flex items-center gap-2">
            <KeyRound size={20} className="text-warn" />
            Setup token required
          </h1>
          <p className="text-ink-muted text-sm">
            This dashboard is not connected to an atuin account yet, so the first
            visit needs the setup token. After setup, you sign in with that atuin
            account instead.
          </p>
          <p className="text-ink-muted text-sm mt-3">
            Open the URL printed when the server started, or read the token and
            visit <code className="font-mono">/auth?token=&lt;token&gt;</code>:
          </p>
          <pre className="mt-3 rounded-lg border border-line bg-raised p-3 text-xs font-mono text-ink-muted overflow-x-auto">
            cat ~/.local/share/atuin-dashboard/api-token
          </pre>
        </div>
      </div>
    );
  }

  if (loadError) {
    return (
      <div className="min-h-screen flex items-center justify-center p-8">
        <div className="max-w-md">
          <h1 className="text-xl font-semibold text-ink mb-2">Cannot reach the dashboard API</h1>
          <p className="text-ink-muted text-sm">{loadError}</p>
          <button
            onClick={() => void refresh()}
            className="mt-4 rounded-lg border border-line px-3 py-1.5 text-sm text-ink-muted hover:text-ink hover:bg-hover"
          >
            Retry
          </button>
        </div>
      </div>
    );
  }

  if (!status) return null;

  // The dashboard shells out to the binary for every mutation, so without it
  // there is no recovery path from inside the UI.
  if (status.blocked) {
    return (
      <div className="min-h-screen flex items-center justify-center p-8">
        <div className="max-w-md">
          <h1 className="text-2xl font-bold text-ink mb-2 flex items-center gap-2">
            <KeyRound size={20} className="text-warn" />
            atuin is not installed
          </h1>
          <p className="text-ink-muted text-sm">
            The dashboard reads the atuin client's database and shells out to the
            <code className="font-mono mx-1">atuin</code> binary for every mutation.
            Neither is available on this host.
          </p>
          <p className="text-ink-subtle text-xs mt-4">
            The dashboard can fetch it from GitHub Releases and verify its published
            checksum, or you can install atuin yourself and restart.
          </p>

          {installError && (
            <p
              role="alert"
              className="mt-4 text-danger text-sm bg-danger-soft border border-danger/30 rounded-lg px-4 py-2"
            >
              {installError}
            </p>
          )}

          <button
            onClick={() => void installAtuin()}
            disabled={installing}
            className="mt-4 inline-flex items-center gap-2 rounded-lg border border-brand/40 bg-brand-soft px-4 py-2 text-sm font-medium text-brand disabled:opacity-50 hover:brightness-110"
          >
            <Download size={15} />
            {installing ? "Downloading…" : "Download atuin"}
          </button>
        </div>
      </div>
    );
  }

  if (!status.needsSetup) return <>{children}</>;

  return (
    <div className="min-h-screen flex items-center justify-center p-8">
      <form onSubmit={submit} className="w-full max-w-md">
        <h1 className="text-2xl font-bold text-ink mb-1 flex items-center gap-2">
          <KeyRound size={20} className="text-ink-muted" />
          Connect to Atuin sync
        </h1>
        <p className="text-ink-subtle text-sm mb-6">
          This client (<code className="font-mono">{status.profile}</code>) has never logged in.
          Credentials are used once and are not stored by the dashboard. This
          account becomes the one that signs in to the dashboard from now on.
        </p>

        <div className="space-y-4">
          <div>
            <label
              htmlFor="setup-username"
              className="block text-xs uppercase tracking-wider text-ink-subtle mb-2"
            >
              Username
            </label>
            <input
              id="setup-username"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              autoComplete="username"
              className="w-full bg-raised border border-line rounded-lg px-4 py-2 text-sm text-ink"
            />
          </div>
          <div>
            <label
              htmlFor="setup-password"
              className="block text-xs uppercase tracking-wider text-ink-subtle mb-2"
            >
              Password
            </label>
            <input
              id="setup-password"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="current-password"
              className="w-full bg-raised border border-line rounded-lg px-4 py-2 text-sm text-ink"
            />
          </div>
          <div>
            <label
              htmlFor="setup-key"
              className="block text-xs uppercase tracking-wider text-ink-subtle mb-2"
            >
              Encryption key
            </label>
            <textarea
              id="setup-key"
              // A bip39 phrase is a credential: keep it out of autofill stores
              // and out of a spellchecker, which may ship text to a service.
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              value={key}
              onChange={(e) => setKey(e.target.value)}
              rows={3}
              placeholder="your bip39 recovery phrase"
              className="w-full bg-raised border border-line rounded-lg px-4 py-2 text-sm font-mono text-ink placeholder-ink-subtle"
            />
            <p className="text-ink-subtle text-xs mt-1.5">
              Atuin stores this at <code className="font-mono">data_dir/key</code>; it is needed
              to decrypt every future sync.
            </p>
          </div>
        </div>

        {error && (
          <p
            role="alert"
            className="mt-4 text-danger text-sm bg-danger-soft border border-danger/30 rounded-lg px-4 py-2"
          >
            {error}
          </p>
        )}

        <button
          type="submit"
          disabled={busy || !username || !password || !key}
          className="mt-6 w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-lg bg-brand-soft border border-brand/40 text-brand text-sm font-medium disabled:opacity-40 hover:brightness-110"
        >
          <LogIn size={15} />
          {syncing ? "Syncing your history…" : busy ? "Logging in…" : "Log in and sync"}
        </button>
        {/* Read out: the first sync of a large history takes a while, and the
            button text alone changes silently for screen readers. */}
        <p className="sr-only" role="status" aria-live="polite">
          {syncing ? "Logged in. Syncing your history; the page reloads when it is done." : ""}
        </p>
      </form>
    </div>
  );
}
