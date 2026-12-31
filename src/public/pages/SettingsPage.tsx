import React, { useId, useState } from "react";
import { LockKeyhole, Copy, Check, KeyRound, Save } from "lucide-react";
import { Card, Skeleton } from "../components/Card";
import { PasswordDialog } from "../components/PasswordDialog";
import { errorMessage, putJson } from "../lib/http";
import { shownCallbackUrls, startsHere, useOidcStatus, type OidcStatus } from "../lib/oidc-status";
import { useToastStore } from "../stores/toast-store";

const labelClass = "block text-xs uppercase tracking-wider text-ink-subtle mb-1.5";

/** The callback URL(s) to register at the provider, each with a Copy button. */
function CallbackUrls({ status }: { status: OidcStatus }) {
  /** The callback URL last copied. */
  const [copied, setCopied] = useState<string | null>(null);

  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(text);
    } catch {
      // Refused clipboard: the URL stays selectable for a manual copy.
    }
  }

  const urls = shownCallbackUrls(status);
  return (
    <div>
      <p className={labelClass}>
        {urls.length > 1 ? "Callback URLs to register at the provider" : "Callback URL to register at the provider"}
      </p>
      <ul className="space-y-2">
        {urls.map((url) => (
          <li key={url} className="flex items-center gap-2">
            <code className="font-mono text-xs text-ink bg-surface border border-line rounded-lg px-3 py-2 break-all select-all flex-1">
              {url}
            </code>
            <button
              type="button"
              onClick={() => void copy(url)}
              aria-label={`Copy ${url}`}
              className="inline-flex items-center gap-1.5 rounded-lg border border-line px-3 py-1.5 text-xs text-ink-muted hover:text-ink hover:bg-hover"
            >
              {copied === url ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
              {copied === url ? "Copied" : "Copy"}
            </button>
          </li>
        ))}
      </ul>
      {status.anyAddress && (
        <p className="text-xs text-ink-muted mt-2">
          This is the callback for the address you are at now. Each address you open the dashboard at has its own:
          register one for each, and sign-in works at every address registered.
        </p>
      )}
      {!startsHere(status) && (
        <p role="note" className="text-xs text-warn mt-2">
          This address ({window.location.origin}) is not among the allowed addresses, so OIDC sign-in cannot start
          here. Add it below, and register its callback URL.
        </p>
      )}
      <p className="text-xs text-ink-subtle mt-2">
        In Pocket ID, a new client is limited to user groups: under Allowed User Groups, choose Unrestrict (or add
        your group), or sign-in there fails with "You're not allowed to access this service". Only the identity linked
        on your Profile can sign in to the dashboard either way.
      </p>
    </div>
  );
}

/**
 * The OIDC provider, edited here: the environment's OIDC_* settings until
 * the first save, the saved ones after. Saving with OIDC on asks for the
 * atuin password in a dialog (a new provider is a new way in); saving it off
 * does not, so turning OIDC off never stands in the way.
 */
function OidcProvider({ status, reload }: { status: OidcStatus; reload: () => Promise<void> }) {
  const push = useToastStore((s) => s.push);
  const id = useId();
  const saved = status.settings;
  const [enabled, setEnabled] = useState(saved.enabled);
  const [issuer, setIssuer] = useState(saved.issuer);
  const [clientId, setClientId] = useState(saved.clientId);
  const [clientSecret, setClientSecret] = useState("");
  const [buttonText, setButtonText] = useState(saved.buttonText);
  const [publicUrl, setPublicUrl] = useState(saved.publicUrl);
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** A required field left empty or malformed, found before the password is asked for. */
  const [fieldError, setFieldError] = useState<{ field: "issuer" | "client-id"; message: string } | null>(null);

  /** Saves the form; with OIDC on, `password` is the atuin password from the dialog. */
  async function save(password?: string) {
    const withPassword = password !== undefined;
    setBusy(true);
    setError(null);
    try {
      await putJson("/api/oidc/settings", {
        enabled,
        issuer,
        clientId,
        ...(clientSecret ? { clientSecret } : {}),
        buttonText,
        publicUrl,
        ...(withPassword ? { password } : {}),
      });
      push("success", enabled ? "OIDC settings saved." : "Sign-in with OIDC is off.");
      setAsking(false);
      setClientSecret("");
      await reload();
    } catch (err) {
      const message = errorMessage(err, "Could not save.");
      if (withPassword) setError(message);
      else push("error", message);
    } finally {
      setBusy(false);
    }
  }

  /**
   * What is plainly wrong with the form, field by field, so the password is
   * not asked for in vain. The server checks it all again, and more.
   */
  function draftProblem(): { field: "issuer" | "client-id"; message: string } | null {
    const typed = issuer.trim();
    if (!typed) return { field: "issuer", message: "Enter the provider's issuer URL." };
    let url: URL | null = null;
    try {
      url = new URL(typed);
    } catch {
      // Reported below.
    }
    if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) {
      return { field: "issuer", message: "Enter a URL such as https://id.example.com." };
    }
    if (!clientId.trim()) return { field: "client-id", message: "Enter the client ID from the provider." };
    return null;
  }

  function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!enabled) {
      setFieldError(null);
      void save();
      return;
    }
    const problem = draftProblem();
    setFieldError(problem);
    if (problem) {
      document.getElementById(`${id}-${problem.field}`)?.focus();
      return;
    }
    setError(null);
    setAsking(true);
  }

  /** Props tying a field to its error, when it has one. */
  const invalid = (key: "issuer" | "client-id") =>
    fieldError?.field === key ? { "aria-invalid": true, "aria-describedby": `${id}-${key}-error` } : {};

  const inputClass =
    "w-full bg-surface border border-line rounded-lg px-3 py-2 text-sm text-ink aria-[invalid=true]:border-danger/60";
  const field = (key: string, label: string, input: React.ReactNode, hint?: string) => (
    <div>
      <label htmlFor={`${id}-${key}`} className={labelClass}>
        {label}
      </label>
      {input}
      {fieldError?.field === key && (
        <p id={`${id}-${key}-error`} role="alert" className="text-xs text-danger mt-1">
          {fieldError.message}
        </p>
      )}
      {hint && (
        <p id={`${id}-${key}-hint`} className="text-xs text-ink-subtle mt-1">
          {hint}
        </p>
      )}
    </div>
  );

  return (
    <div className="space-y-4">
      {saved.forcedOff && (
        <p role="note" className="text-xs text-warn">
          <code className="font-mono">OIDC_ENABLED=0</code> is set in the environment, so OIDC is off whatever is
          saved here. Remove it and restart to use these settings.
        </p>
      )}
      <p className="text-xs text-ink-muted">
        {saved.source === "env"
          ? "From the OIDC_* environment variables. Saving here keeps the settings in the dashboard, and the environment no longer applies."
          : "Saved here; the OIDC_* environment variables no longer apply (OIDC_ENABLED=0 still turns OIDC off)."}
      </p>

      {status.enabled && <CallbackUrls status={status} />}

      <form onSubmit={submit} noValidate className="space-y-4">
        <label className="flex items-center gap-2 text-sm text-ink">
          <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
          Offer sign-in with OIDC
        </label>
        {field(
          "issuer",
          "Issuer",
          <input
            id={`${id}-issuer`}
            type="url"
            inputMode="url"
            autoComplete="off"
            spellCheck={false}
            placeholder="https://id.example.com"
            value={issuer}
            onChange={(e) => {
              setIssuer(e.target.value);
              if (fieldError?.field === "issuer") setFieldError(null);
            }}
            {...invalid("issuer")}
            className={inputClass}
          />
        )}
        {field(
          "client-id",
          "Client ID",
          <input
            id={`${id}-client-id`}
            autoComplete="off"
            spellCheck={false}
            value={clientId}
            onChange={(e) => {
              setClientId(e.target.value);
              if (fieldError?.field === "client-id") setFieldError(null);
            }}
            {...invalid("client-id")}
            className={inputClass}
          />
        )}
        {field(
          "client-secret",
          "Client secret",
          <input
            id={`${id}-client-secret`}
            type="password"
            autoComplete="new-password"
            placeholder={saved.hasClientSecret ? "Set; leave blank to keep it" : "Not set (a public client)"}
            value={clientSecret}
            onChange={(e) => setClientSecret(e.target.value)}
            aria-describedby={`${id}-client-secret-hint`}
            className={inputClass}
          />,
          "Never shown once saved."
        )}
        {field(
          "button",
          "Button text",
          <input
            id={`${id}-button`}
            placeholder="Login with OIDC"
            maxLength={64}
            value={buttonText}
            onChange={(e) => setButtonText(e.target.value)}
            className={inputClass}
          />
        )}
        {field(
          "addresses",
          "Allowed addresses",
          <input
            id={`${id}-addresses`}
            autoComplete="off"
            spellCheck={false}
            placeholder="Any address"
            value={publicUrl}
            onChange={(e) => setPublicUrl(e.target.value)}
            aria-describedby={`${id}-addresses-hint`}
            className={inputClass}
          />,
          "Optional. Origins such as http://atuin.home.lan, separated by commas; sign-in starts only there. Blank: any address whose callback is registered."
        )}
        <button
          type="submit"
          disabled={busy}
          className="inline-flex items-center gap-1.5 rounded-lg bg-brand-soft border border-brand/40 px-3 py-2 text-sm font-medium text-brand disabled:opacity-40 hover:brightness-110"
        >
          <Save size={14} aria-hidden="true" />
          {busy && !asking ? "Saving…" : "Save"}
        </button>
      </form>

      <PasswordDialog
        open={asking}
        title="Save the OIDC settings"
        confirmLabel="Save"
        busyLabel="Saving…"
        busy={busy}
        error={error}
        confirmIcon={<Save size={14} aria-hidden="true" />}
        onSubmit={(password) => void save(password)}
        onClose={() => setAsking(false)}
      >
        <p>
          The provider decides who can sign in, so changing it takes your atuin password. Turning OIDC off does not.
        </p>
      </PasswordDialog>
    </div>
  );
}

/**
 * OIDC only: password sign-in off, so the linked identity is the one way in
 * (the setup token aside). Turning it on asks for the atuin password in a
 * dialog; turning it off does not, so it never stands between the owner and
 * the password.
 */
function OidcOnly({ status, reload }: { status: OidcStatus; reload: () => Promise<void> }) {
  const push = useToastStore((s) => s.push);
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const link = status.link!;
  const who = link.label ?? "the linked identity";

  /** Turning it on takes `password`, the atuin password from the dialog. */
  async function change(on: boolean, password?: string) {
    setBusy(true);
    setError(null);
    try {
      await putJson("/api/oidc/only", on ? { on, password } : { on });
      push("success", on ? "Password sign-in is off." : "Password sign-in is back on.");
      setAsking(false);
      await reload();
    } catch (err) {
      const message = errorMessage(err, "Could not change it.");
      if (on) setError(message);
      else push("error", message);
    } finally {
      setBusy(false);
    }
  }

  if (link.oidcOnly) {
    return (
      <div className="space-y-3 text-xs text-ink-muted">
        <p>
          On. Only <span className="text-ink">{who}</span> signs in; the sign-in screen has no password form. The
          atuin password still confirms sensitive steps, such as showing the atuin key.
        </p>
        <p>
          If the provider is down, open the dashboard with the setup token and turn this off. Unlinking the
          identity, or turning OIDC off, brings the password back too.
        </p>
        <button
          type="button"
          onClick={() => void change(false)}
          disabled={busy}
          className="inline-flex items-center gap-1.5 rounded-lg border border-line px-3 py-1.5 text-xs text-ink-muted hover:text-ink hover:bg-hover disabled:opacity-40"
        >
          <KeyRound size={13} aria-hidden="true" />
          {busy ? "Allowing…" : "Allow the atuin password again"}
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-3 text-xs text-ink-muted">
      <p>
        Off. Turn it on and only <span className="text-ink">{who}</span> signs in: the username and password form
        leaves the sign-in screen. It applies from the next sign-in; however you signed in now, this browser stays
        signed in.
      </p>
      <button
        type="button"
        onClick={() => {
          setError(null);
          setAsking(true);
        }}
        className="inline-flex items-center gap-1.5 rounded-lg border border-line px-3 py-1.5 text-xs text-ink-muted hover:text-ink hover:bg-hover disabled:opacity-40"
      >
        <LockKeyhole size={13} aria-hidden="true" />
        Sign in only with OIDC…
      </button>
      <PasswordDialog
        open={asking}
        title="Sign in only with OIDC"
        confirmLabel="Turn password sign-in off"
        busyLabel="Turning off…"
        busy={busy}
        error={error}
        confirmIcon={<LockKeyhole size={14} aria-hidden="true" />}
        onSubmit={(password) => void change(true, password)}
        onClose={() => setAsking(false)}
      >
        <p>
          From your next sign-in, the sign-in screen offers only "{status.buttonText}" for {who}; this browser stays
          signed in. If the provider is down, the setup token still opens the dashboard, and you can turn this off
          there.
        </p>
      </PasswordDialog>
    </div>
  );
}

/** Settings › Authentication: how one signs in to the dashboard. */
function AuthenticationSettings() {
  const [status, reload] = useOidcStatus();
  const live = typeof status === "object" && status.enabled && status.link?.current === true ? status : null;
  const passwordOff = live?.link?.oidcOnly === true;
  return (
    <>
      <Card
        title="atuin password"
        // Claimed only from a status that loaded: until then (or after a
        // failed reload) whether it signs in is not known here.
        sub={status === undefined ? "Checking…" : status === "error" ? "Unknown" : passwordOff ? "Off for sign-in" : "On"}
      >
        <p className="text-xs text-ink-muted">
          {passwordOff
            ? "The owner's atuin password no longer signs in: Sign in only with OIDC is on. It still confirms sensitive steps, checked by the sync server and never stored."
            : "The owner's atuin username and password, checked by the sync server and never stored."}
        </p>
      </Card>
      <Card title="Sign-in with OIDC" sub="Pocket ID or another OpenID Connect provider">
        {status === undefined ? (
          <Skeleton height={80} />
        ) : status === "error" ? (
          <p className="text-sm text-danger">Could not load the sign-in settings. Reload to try again.</p>
        ) : (
          // Keyed on what was loaded, so a reload after a save refills the form.
          <OidcProvider key={JSON.stringify(status.settings)} status={status} reload={reload} />
        )}
      </Card>
      {live && (
        <Card title="Sign in only with OIDC" sub="Drop the username and password">
          <OidcOnly status={live} reload={reload} />
        </Card>
      )}
    </>
  );
}

/** The Settings section. Authentication is its only page so far. */
export function SettingsPage() {
  return (
    <div className="p-8 max-w-3xl space-y-6">
      <header>
        <p className="text-xs uppercase tracking-wider text-ink-subtle">Settings</p>
        <h1 className="text-2xl font-bold text-ink flex items-center gap-2">
          <LockKeyhole size={22} className="text-ink-muted" aria-hidden="true" />
          Authentication
        </h1>
        <p className="text-ink-muted text-sm mt-1">How you sign in to the dashboard.</p>
      </header>
      <AuthenticationSettings />
    </div>
  );
}
