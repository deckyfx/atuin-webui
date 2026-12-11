import React, { useState } from "react";
import { Eye, EyeOff, LogIn, Lock } from "lucide-react";
import { errorMessage, postJson } from "../lib/http";

/**
 * Daily sign-in with the owner's atuin account.
 *
 * The password is checked by the atuin sync server and never stored by the
 * dashboard. Stable ids and names, a real <form> with a submit button and the
 * autocomplete tokens are what let password managers save and fill it.
 */
export function SignInForm({ onSignedIn }: { onSignedIn: () => void }) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await postJson("/api/session/login", { username: username.trim(), password });
      setPassword("");
      onSignedIn();
    } catch (err) {
      setError(errorMessage(err, "Sign-in failed."));
    } finally {
      setBusy(false);
    }
  }

  const inputClass =
    "w-full bg-raised border border-line rounded-lg px-4 py-2 text-sm text-ink aria-[invalid=true]:border-danger/60";

  return (
    <div className="min-h-screen flex items-center justify-center p-8">
      <form onSubmit={submit} className="w-full max-w-sm" aria-describedby="signin-intro">
        <h1 className="text-2xl font-bold text-ink mb-1 flex items-center gap-2">
          <Lock size={20} className="text-ink-muted" aria-hidden="true" />
          Sign in
        </h1>
        <p id="signin-intro" className="text-ink-subtle text-sm mb-6">
          Use the atuin account this dashboard's client is logged in as.
        </p>

        <div className="space-y-4">
          <div>
            <label
              htmlFor="signin-username"
              className="block text-xs uppercase tracking-wider text-ink-subtle mb-2"
            >
              Username
            </label>
            <input
              id="signin-username"
              name="username"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              autoComplete="username"
              // An identifier, not prose: never "corrected" into another name.
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              required
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? "signin-error" : undefined}
              className={inputClass}
            />
          </div>
          <div>
            <label
              htmlFor="signin-password"
              className="block text-xs uppercase tracking-wider text-ink-subtle mb-2"
            >
              Password
            </label>
            <div className="relative">
              <input
                id="signin-password"
                name="password"
                type={showPassword ? "text" : "password"}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete="current-password"
                enterKeyHint="done"
                required
                aria-invalid={error ? true : undefined}
                aria-describedby={error ? "signin-error" : undefined}
                className={`${inputClass} pe-10`}
              />
              <button
                type="button"
                onClick={() => setShowPassword((v) => !v)}
                aria-pressed={showPassword}
                className="absolute inset-y-0 end-0 px-3 text-ink-subtle hover:text-ink"
              >
                {showPassword ? (
                  <EyeOff size={15} aria-hidden="true" />
                ) : (
                  <Eye size={15} aria-hidden="true" />
                )}
                <span className="sr-only">Show password</span>
              </button>
            </div>
          </div>
        </div>

        {error && (
          <p
            id="signin-error"
            role="alert"
            className="mt-4 text-danger text-sm bg-danger-soft border border-danger/30 rounded-lg px-4 py-2"
          >
            {error}
          </p>
        )}

        <button
          type="submit"
          disabled={busy}
          className="mt-6 w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-lg bg-brand-soft border border-brand/40 text-brand text-sm font-medium disabled:opacity-40 hover:brightness-110"
        >
          <LogIn size={15} aria-hidden="true" />
          {busy ? "Signing in…" : "Sign in"}
        </button>

        <p className="text-ink-subtle text-xs mt-6">
          Locked out? The setup token still opens the dashboard: visit{" "}
          <code className="font-mono">/auth?token=&lt;token&gt;</code>.
        </p>
      </form>
    </div>
  );
}
