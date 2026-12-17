import React, { useEffect, useId, useState } from "react";
import { UserRound, KeyRound, Copy, Check, Trash2, AlertTriangle, Plus, X, Eye, ShieldAlert, LogIn, Link2 } from "lucide-react";
import { Card, Skeleton } from "../components/Card";
import { Avatar } from "../components/Avatar";
import { deleteJson, errorMessage, getJson, HttpError, isArray, postJson, putJson } from "../lib/http";
import { shownName, useProfileStore, type OwnerProfile } from "../stores/profile-store";
import { useToastStore } from "../stores/toast-store";

/** An API key as GET /api/keys lists it: never the key itself. */
interface ApiKey {
  id: number;
  name: string;
  prefix: string;
  createdAt: number;
  lastUsedAt: number | null;
  revoked: boolean;
  revokedAt: number | null;
}

/** Field errors as PUT /api/profile and POST /api/keys report them. */
type FieldErrors = Partial<Record<string, string>>;

/** The per-field errors in a 422 body, or null for any other failure. */
function fieldErrors(err: unknown): FieldErrors | null {
  if (!(err instanceof HttpError) || err.status !== 422) return null;
  const errors = (err.body as { errors?: unknown } | undefined)?.errors;
  if (!errors || typeof errors !== "object") return null;
  return Object.fromEntries(
    Object.entries(errors as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === "string")
  );
}

/** Epoch milliseconds in the viewer's zone. */
const when = (ms: number) => new Date(ms).toLocaleString();

const inputClass =
  "w-full bg-surface border border-line rounded-lg px-3 py-2 text-sm text-ink aria-[invalid=true]:border-danger/60";
const labelClass = "block text-xs uppercase tracking-wider text-ink-subtle mb-1.5";

/** Display name and email, with the avatar they produce. */
function ProfileForm({ profile }: { profile: OwnerProfile }) {
  const applySave = useProfileStore((s) => s.applySave);
  const sessionToken = useProfileStore((s) => s.session);
  const push = useToastStore((s) => s.push);
  const [displayName, setDisplayName] = useState(profile.displayName);
  const [email, setEmail] = useState(profile.email);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const id = useId();

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErrors({});
    setError(null);
    // Taken before the request: an answer that lands after the session
    // changed is the previous owner's and is dropped by applySave.
    const token = sessionToken();
    try {
      const saved = await putJson<OwnerProfile>("/api/profile", { displayName, email });
      // Remounts this form (keyed by save time) with the normalised values.
      applySave(token, saved);
      push("success", "Profile saved.");
    } catch (err) {
      const fields = fieldErrors(err);
      if (fields) setErrors(fields);
      else setError(errorMessage(err, "Could not save the profile."));
    } finally {
      setBusy(false);
    }
  }

  const fallback = profile.username ?? "Owner";
  return (
    <form onSubmit={save} noValidate className="space-y-4">
      <div className="flex items-center gap-4">
        {/* The saved address, not the draft: every keystroke would otherwise
            send the hash of a half-typed address to gravatar.com. */}
        <Avatar email={profile.email} name={profile.displayName.trim() || fallback} size={56} />
        <p className="text-xs text-ink-subtle">
          The picture is your{" "}
          <a href="https://gravatar.com" target="_blank" rel="noreferrer" className="underline hover:text-ink">
            Gravatar
          </a>
          , looked up by a hash of the saved email (it changes when you save); without one, a
          generated pattern or your initial.
        </p>
      </div>

      {!profile.saved && profile.prefilledFrom === "sync-server" && (
        <p className="text-xs text-ink-muted bg-hover rounded-lg px-3 py-2">
          Filled in from your account on the sync server. Nothing is stored until you save.
        </p>
      )}

      <div>
        <label htmlFor={`${id}-name`} className={labelClass}>
          Display name
        </label>
        <input
          id={`${id}-name`}
          name="name"
          autoComplete="name"
          value={displayName}
          onChange={(e) => setDisplayName(e.target.value)}
          placeholder={fallback}
          maxLength={80}
          aria-invalid={errors.displayName ? true : undefined}
          aria-describedby={errors.displayName ? `${id}-name-error` : `${id}-name-hint`}
          className={inputClass}
        />
        {errors.displayName ? (
          <p id={`${id}-name-error`} role="alert" className="text-xs text-danger mt-1">
            {errors.displayName}
          </p>
        ) : (
          <p id={`${id}-name-hint`} className="text-xs text-ink-subtle mt-1">
            Leave empty to use your atuin username{profile.username ? ` (${profile.username})` : ""}.
          </p>
        )}
      </div>

      <div>
        <label htmlFor={`${id}-email`} className={labelClass}>
          Email
        </label>
        <input
          id={`${id}-email`}
          name="email"
          type="email"
          inputMode="email"
          autoComplete="email"
          autoCapitalize="off"
          spellCheck={false}
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          aria-invalid={errors.email ? true : undefined}
          aria-describedby={errors.email ? `${id}-email-error` : `${id}-email-hint`}
          className={inputClass}
        />
        {errors.email ? (
          <p id={`${id}-email-error`} role="alert" className="text-xs text-danger mt-1">
            {errors.email}
          </p>
        ) : (
          <p id={`${id}-email-hint`} className="text-xs text-ink-subtle mt-1">
            Optional. Used only for the avatar.
          </p>
        )}
      </div>

      {error && (
        <p role="alert" className="text-danger text-sm bg-danger-soft border border-danger/30 rounded-lg px-3 py-2">
          {error}
        </p>
      )}

      <button
        type="submit"
        disabled={busy}
        className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-brand-soft border border-brand/40 text-brand text-sm font-medium disabled:opacity-40 hover:brightness-110"
      >
        {busy ? "Saving…" : "Save profile"}
      </button>
    </form>
  );
}

/** The key just created, shown once with a copy button. */
function NewKey({ name, keyText, onDone }: { name: string; keyText: string; onDone: () => void }) {
  const [copied, setCopied] = useState(false);
  const id = useId();

  async function copy() {
    try {
      await navigator.clipboard.writeText(keyText);
      setCopied(true);
    } catch {
      // Clipboard access can be refused (no secure context, permissions);
      // the field stays selectable for a manual copy.
      document.getElementById(`${id}-key`)?.focus();
    }
  }

  return (
    <div className="rounded-lg border border-warn/40 bg-warn-soft p-3 space-y-2">
      <p className="text-xs text-warn inline-flex items-start gap-1.5" role="status">
        <AlertTriangle size={13} className="shrink-0 mt-0.5" aria-hidden="true" />
        Copy the key for "{name}" now. It is shown once and cannot be retrieved again.
      </p>
      <div className="flex gap-2">
        <label htmlFor={`${id}-key`} className="sr-only">
          New API key
        </label>
        <input
          id={`${id}-key`}
          readOnly
          value={keyText}
          onFocus={(e) => e.currentTarget.select()}
          spellCheck={false}
          autoComplete="off"
          className={`${inputClass} font-mono text-xs`}
        />
        <button
          type="button"
          onClick={() => void copy()}
          className="inline-flex items-center gap-1.5 rounded-lg border border-line px-3 text-xs text-ink-muted hover:text-ink hover:bg-hover"
        >
          {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
          {copied ? "Copied" : "Copy"}
        </button>
        <button
          type="button"
          onClick={onDone}
          className="inline-flex items-center gap-1 rounded-lg px-2 text-xs text-ink-muted hover:text-ink"
        >
          <X size={13} aria-hidden="true" />
          Done
        </button>
      </div>
      <p className="text-xs text-ink-subtle">
        Use it as <code className="font-mono">Authorization: Bearer {keyText.slice(0, 8)}…</code>
      </p>
    </div>
  );
}

/** Create, list and revoke API keys. */
function ApiKeys() {
  const [keys, setKeys] = useState<ApiKey[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [nameError, setNameError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState<{ name: string; key: string } | null>(null);
  const [confirmRevoke, setConfirmRevoke] = useState<number | null>(null);
  const push = useToastStore((s) => s.push);
  const id = useId();

  async function load() {
    try {
      setKeys(await getJson<ApiKey[]>("/api/keys", { expect: isArray }));
      setLoadError(null);
    } catch (err) {
      setLoadError(errorMessage(err, "Could not load the API keys."));
    }
  }

  useEffect(() => {
    void load();
  }, []);

  async function create(e: React.FormEvent) {
    e.preventDefault();
    setNameError(null);
    if (!name.trim()) {
      setNameError("Name the key, e.g. after the agent that will use it.");
      return;
    }
    setBusy(true);
    try {
      const body = await postJson<ApiKey & { key: string }>("/api/keys", { name });
      setCreated({ name: body.name, key: body.key });
      setName("");
      await load();
    } catch (err) {
      setNameError(fieldErrors(err)?.name ?? errorMessage(err, "Could not create the key."));
    } finally {
      setBusy(false);
    }
  }

  async function revoke(key: ApiKey) {
    if (confirmRevoke !== key.id) {
      setConfirmRevoke(key.id);
      return;
    }
    setConfirmRevoke(null);
    try {
      await deleteJson(`/api/keys/${key.id}`);
      push("success", `Revoked "${key.name}".`);
      await load();
    } catch (err) {
      push("error", errorMessage(err, "Could not revoke the key."));
    }
  }

  return (
    <div className="space-y-4">
      <p className="text-xs text-ink-muted">
        A key lets an agent or script use this dashboard's API without signing in. Each key has{" "}
        <strong className="text-ink">full access</strong>: it can read every command in your history,
        including any secrets typed into it, and delete history on every synced machine. Keys can only
        be created, listed and revoked here (or with the setup token), never with another key.
      </p>

      <form onSubmit={create} noValidate className="flex flex-wrap items-start gap-2">
        <div className="flex-1 min-w-48">
          <label htmlFor={`${id}-keyname`} className={labelClass}>
            New key name
          </label>
          <input
            id={`${id}-keyname`}
            name="key-name"
            autoComplete="off"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. claude-code on laptop"
            maxLength={80}
            aria-invalid={nameError ? true : undefined}
            aria-describedby={nameError ? `${id}-keyname-error` : undefined}
            className={inputClass}
          />
          {nameError && (
            <p id={`${id}-keyname-error`} role="alert" className="text-xs text-danger mt-1">
              {nameError}
            </p>
          )}
        </div>
        <button
          type="submit"
          disabled={busy}
          className="mt-6 inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-brand-soft border border-brand/40 text-brand text-sm font-medium disabled:opacity-40 hover:brightness-110"
        >
          <Plus size={14} aria-hidden="true" />
          {busy ? "Creating…" : "Create key"}
        </button>
      </form>

      {/* Keyed by the key, so "Copied" never carries over to the next one. */}
      {created && (
        <NewKey key={created.key} name={created.name} keyText={created.key} onDone={() => setCreated(null)} />
      )}

      {loadError && (
        <p role="alert" className="text-danger text-sm bg-danger-soft border border-danger/30 rounded-lg px-3 py-2">
          {loadError}
        </p>
      )}
      {keys === null && !loadError && <Skeleton height={80} />}
      {keys?.length === 0 && <p className="text-sm text-ink-subtle">No keys yet.</p>}

      {keys && keys.length > 0 && (
        <ul className="divide-y divide-line rounded-lg border border-line">
          {keys.map((k) => (
            <li key={k.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 px-3 py-2.5">
              <div className="min-w-0 flex-1">
                <p className={`text-sm font-medium truncate ${k.revoked ? "text-ink-subtle line-through" : "text-ink"}`}>
                  {k.name}
                </p>
                <p className="text-xs text-ink-subtle">
                  <code className="font-mono">adk_{k.prefix}…</code> · created {when(k.createdAt)} ·{" "}
                  {k.lastUsedAt ? `last used ${when(k.lastUsedAt)}` : "never used"}
                  {k.revokedAt && ` · revoked ${when(k.revokedAt)}`}
                </p>
              </div>
              {!k.revoked && (
                <div className="flex items-center gap-2">
                  {confirmRevoke === k.id && (
                    <button
                      type="button"
                      onClick={() => setConfirmRevoke(null)}
                      className="text-xs text-ink-muted hover:text-ink"
                    >
                      Cancel
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => void revoke(k)}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-danger/40 bg-danger-soft px-2.5 py-1.5 text-xs font-medium text-danger hover:brightness-110"
                  >
                    <Trash2 size={13} aria-hidden="true" />
                    {confirmRevoke === k.id ? "Yes, revoke" : "Revoke"}
                    <span className="sr-only"> {k.name}</span>
                  </button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** How long revealed key words stay on screen. */
const REVEAL_MS = 60_000;

/**
 * The atuin key's public ID, and the key itself as BIP39 words behind the
 * owner's password.
 *
 * The words live only in this component's state: they are dropped after
 * {@link REVEAL_MS}, on "Hide", and when the page is left (unmount), and are
 * never put in a store.
 */
function AtuinKey() {
  /** undefined: loading; null: no key yet; "error": could not be loaded. */
  const [keyId, setKeyId] = useState<string | null | undefined | "error">(undefined);
  const [prompting, setPrompting] = useState(false);
  const [password, setPassword] = useState("");
  const [words, setWords] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const id = useId();

  useEffect(() => {
    getJson<{ id: string | null }>("/api/atuin-key")
      .then((body) => setKeyId(body.id))
      .catch(() => setKeyId("error"));
  }, []);

  // The timer restarts per reveal and is cleared with the words.
  useEffect(() => {
    if (!words) return;
    const timer = setTimeout(() => setWords(null), REVEAL_MS);
    return () => clearTimeout(timer);
  }, [words]);

  async function reveal(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    if (!password) {
      setError("Enter your atuin password.");
      return;
    }
    setBusy(true);
    try {
      const body = await postJson<{ words: string }>("/api/atuin-key/reveal", { password }, {
        expect: (v) => typeof (v as { words?: unknown })?.words === "string",
      });
      setWords(body.words);
      setCopied(false);
      setPrompting(false);
    } catch (err) {
      setError(errorMessage(err, "Could not show the key."));
    } finally {
      // Never kept once used, right or wrong.
      setPassword("");
      setBusy(false);
    }
  }

  async function copy() {
    if (!words) return;
    try {
      await navigator.clipboard.writeText(words);
      setCopied(true);
    } catch {
      // Refused clipboard: the words stay selectable for a manual copy.
    }
  }

  return (
    <div className="space-y-4">
      <p className="text-xs text-ink-muted">
        The key encrypts your history before it is synced. Anyone with it{" "}
        <strong className="text-ink">and your password</strong> can read all of it, so keep it like a
        password. Compare machines by Key ID instead: it is a one-way hash, the same{" "}
        <code className="font-mono">k4.lid.…</code> atuin prints when a record was written under another
        key.
      </p>

      <div>
        <p className={labelClass}>Key ID</p>
        <p className="font-mono text-xs text-ink break-all">
          {keyId === undefined
            ? "…"
            : keyId === "error"
              ? "Could not load the Key ID. Reload to try again."
              : (keyId ?? "No key yet: the client has not logged in.")}
        </p>
      </div>

      {words ? (
        <div className="rounded-lg border border-warn/40 bg-warn-soft p-3 space-y-2">
          <p className="text-xs text-warn inline-flex items-start gap-1.5" role="status">
            <ShieldAlert size={13} className="shrink-0 mt-0.5" aria-hidden="true" />
            Your atuin key. It hides itself after a minute.
          </p>
          <p
            id={`${id}-words`}
            className="font-mono text-sm text-ink bg-surface border border-line rounded-lg px-3 py-2 break-words select-all"
          >
            {words}
          </p>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => void copy()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-line px-3 py-1.5 text-xs text-ink-muted hover:text-ink hover:bg-hover"
            >
              {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
              {copied ? "Copied" : "Copy"}
            </button>
            <button
              type="button"
              onClick={() => setWords(null)}
              className="inline-flex items-center gap-1 rounded-lg px-2 text-xs text-ink-muted hover:text-ink"
            >
              <X size={13} aria-hidden="true" />
              Hide
            </button>
          </div>
        </div>
      ) : prompting ? (
        <form onSubmit={reveal} noValidate className="flex flex-wrap items-start gap-2">
          <div className="flex-1 min-w-48">
            <label htmlFor={`${id}-password`} className={labelClass}>
              atuin password
            </label>
            <input
              id={`${id}-password`}
              name="password"
              type="password"
              autoComplete="current-password"
              autoFocus
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? `${id}-password-error` : `${id}-password-hint`}
              className={inputClass}
            />
            {error ? (
              <p id={`${id}-password-error`} role="alert" className="text-xs text-danger mt-1">
                {error}
              </p>
            ) : (
              <p id={`${id}-password-hint`} className="text-xs text-ink-subtle mt-1">
                Checked by your sync server, as at sign-in.
              </p>
            )}
          </div>
          <button
            type="submit"
            disabled={busy}
            className="mt-6 inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-brand-soft border border-brand/40 text-brand text-sm font-medium disabled:opacity-40 hover:brightness-110"
          >
            {busy ? "Checking…" : "Show key"}
          </button>
          <button
            type="button"
            // Not while the reveal is in flight: its answer would still show
            // the key after the user had cancelled.
            disabled={busy}
            onClick={() => {
              setPrompting(false);
              setPassword("");
              setError(null);
            }}
            className="mt-6 px-2 py-2 text-xs text-ink-muted hover:text-ink disabled:opacity-40"
          >
            Cancel
          </button>
        </form>
      ) : (
        <button
          type="button"
          onClick={() => setPrompting(true)}
          className="inline-flex items-center gap-1.5 rounded-lg border border-line px-3 py-1.5 text-xs text-ink-muted hover:text-ink hover:bg-hover"
        >
          <Eye size={13} aria-hidden="true" />
          Show atuin key
        </button>
      )}
    </div>
  );
}

/** GET /api/oidc: the OIDC settings and the owner's linked identity. */
interface OidcStatus {
  enabled: boolean;
  buttonText: string | null;
  issuer: string | null;
  callbackUrl: string | null;
  link: {
    label: string | null;
    issuer: string;
    /** False when linked at another issuer than the one configured now. */
    current: boolean;
    createdAt: number;
    lastUsedAt: number | null;
  } | null;
}

/**
 * Sign-in with an OpenID Connect provider (Pocket ID): the callback URL to
 * register, and linking the one identity that may sign in.
 *
 * Linking asks for the atuin password, then leaves for the provider and comes
 * back here. Unlinking takes no password: the atuin password always still
 * signs in, so it can never lock the owner out.
 */
function OidcSignIn() {
  /** undefined: loading; "error": could not be loaded. */
  const [status, setStatus] = useState<OidcStatus | undefined | "error">(undefined);
  const [prompting, setPrompting] = useState(false);
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  /** Unlink was pressed once and waits for its confirm. */
  const [confirmingUnlink, setConfirmingUnlink] = useState(false);
  const push = useToastStore((s) => s.push);
  const id = useId();

  const load = () =>
    getJson<OidcStatus>("/api/oidc")
      .then(setStatus)
      .catch(() => setStatus("error"));
  useEffect(() => {
    void load();
    // Back from the provider with the browser's back button, the page can
    // come out of the back-forward cache still busy, every button disabled.
    const onShow = (e: PageTransitionEvent) => {
      if (e.persisted) setBusy(false);
    };
    window.addEventListener("pageshow", onShow);
    return () => window.removeEventListener("pageshow", onShow);
  }, []);

  async function startLink(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    if (!password) {
      setError("Enter your atuin password.");
      return;
    }
    setBusy(true);
    try {
      const body = await postJson<{ url: string }>("/auth/oidc/link", { password }, {
        expect: (v) => typeof (v as { url?: unknown })?.url === "string",
      });
      window.location.assign(body.url);
    } catch (err) {
      setError(errorMessage(err, "Could not start linking."));
      setBusy(false);
    } finally {
      setPassword("");
    }
  }

  async function unlink() {
    setBusy(true);
    try {
      await deleteJson("/api/oidc/link");
      push("success", "Unlinked. Sign in with your atuin password from now on.");
      await load();
    } catch (err) {
      push("error", errorMessage(err, "Could not unlink."));
    } finally {
      setBusy(false);
      setConfirmingUnlink(false);
    }
  }

  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
    } catch {
      // Refused clipboard: the URL stays selectable for a manual copy.
    }
  }

  if (status === undefined) return <Skeleton height={80} />;
  if (status === "error") {
    return <p className="text-sm text-danger">Could not load the sign-in settings. Reload to try again.</p>;
  }
  if (!status.enabled) {
    return (
      <p className="text-xs text-ink-muted">
        Off. To sign in with Pocket ID or another OpenID Connect provider, set{" "}
        <code className="font-mono">OIDC_ENABLED=1</code>, <code className="font-mono">OIDC_ISSUER</code>,{" "}
        <code className="font-mono">OIDC_CLIENT_ID</code>, <code className="font-mono">OIDC_CLIENT_SECRET</code> and{" "}
        <code className="font-mono">PUBLIC_URL</code>, then restart. The README has the steps.
      </p>
    );
  }

  const link = status.link;
  return (
    <div className="space-y-4">
      <div>
        <p className={labelClass}>Callback URL to register at the provider</p>
        <div className="flex items-center gap-2">
          <code className="font-mono text-xs text-ink bg-surface border border-line rounded-lg px-3 py-2 break-all select-all flex-1">
            {status.callbackUrl}
          </code>
          <button
            type="button"
            onClick={() => status.callbackUrl && void copy(status.callbackUrl)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-line px-3 py-1.5 text-xs text-ink-muted hover:text-ink hover:bg-hover"
          >
            {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
            {copied ? "Copied" : "Copy"}
          </button>
        </div>
        <p className="text-xs text-ink-subtle mt-1">
          Provider: <span className="font-mono">{status.issuer}</span>. In Pocket ID, a new client is limited to
          user groups: under Allowed User Groups, choose Unrestrict (or add your group), or sign-in there fails
          with "You're not allowed to access this service". Only the identity linked here can sign in to the
          dashboard either way.
        </p>
      </div>

      <div>
        <p className={labelClass}>Linked identity</p>
        {link ? (
          <p className="text-sm text-ink">
            {link.label ?? "An identity"} <span className="text-ink-subtle text-xs">at {link.issuer}</span>
            <span className="block text-xs text-ink-subtle">
              Linked {when(link.createdAt)} ·{" "}
              {link.lastUsedAt ? `last signed in ${when(link.lastUsedAt)}` : "not used to sign in yet"}
            </span>
            {!link.current && (
              <span role="note" className="block text-xs text-warn mt-1">
                Linked at another provider than the one configured now, so it signs nobody in. Link again.
              </span>
            )}
          </p>
        ) : (
          <p className="text-xs text-ink-muted">
            None yet. Link the identity you sign in with at the provider; the sign-in screen then offers "
            {status.buttonText}".
          </p>
        )}
      </div>

      {prompting ? (
        <form onSubmit={startLink} noValidate className="flex flex-wrap items-start gap-2">
          <div className="flex-1 min-w-48">
            <label htmlFor={`${id}-password`} className={labelClass}>
              atuin password
            </label>
            <input
              id={`${id}-password`}
              name="password"
              type="password"
              autoComplete="current-password"
              autoFocus
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? `${id}-password-error` : `${id}-password-hint`}
              className={inputClass}
            />
            {error ? (
              <p id={`${id}-password-error`} role="alert" className="text-xs text-danger mt-1">
                {error}
              </p>
            ) : (
              <p id={`${id}-password-hint`} className="text-xs text-ink-subtle mt-1">
                A linked identity is a new way in, so it takes your password. You then sign in at the provider.
              </p>
            )}
          </div>
          <button
            type="submit"
            disabled={busy}
            className="mt-6 inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-brand-soft border border-brand/40 text-brand text-sm font-medium disabled:opacity-40 hover:brightness-110"
          >
            <LogIn size={14} aria-hidden="true" />
            {busy ? "Redirecting…" : "Continue"}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setPrompting(false);
              setPassword("");
              setError(null);
            }}
            className="mt-6 px-2 py-2 text-xs text-ink-muted hover:text-ink disabled:opacity-40"
          >
            Cancel
          </button>
        </form>
      ) : (
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => setPrompting(true)}
            disabled={busy}
            className="inline-flex items-center gap-1.5 rounded-lg border border-line px-3 py-1.5 text-xs text-ink-muted hover:text-ink hover:bg-hover disabled:opacity-40"
          >
            <Link2 size={13} aria-hidden="true" />
            {link ? "Replace with another identity" : "Link an identity"}
          </button>
          {link &&
            (confirmingUnlink ? (
              <span role="group" aria-label="Confirm unlinking" className="inline-flex items-center gap-2">
                <span className="text-xs text-ink-muted">
                  Unlink {link.label ?? "this identity"}? The button leaves the sign-in screen.
                </span>
                <button
                  type="button"
                  onClick={() => void unlink()}
                  disabled={busy}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-danger/40 bg-danger-soft px-3 py-1.5 text-xs text-danger disabled:opacity-40"
                >
                  <Trash2 size={13} aria-hidden="true" />
                  {busy ? "Unlinking…" : "Unlink"}
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmingUnlink(false)}
                  disabled={busy}
                  className="px-2 py-1.5 text-xs text-ink-muted hover:text-ink disabled:opacity-40"
                >
                  Cancel
                </button>
              </span>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmingUnlink(true)}
                disabled={busy}
                className="inline-flex items-center gap-1.5 rounded-lg border border-line px-3 py-1.5 text-xs text-ink-muted hover:text-danger hover:bg-hover disabled:opacity-40"
              >
                <Trash2 size={13} aria-hidden="true" />
                Unlink…
              </button>
            ))}
        </div>
      )}
    </div>
  );
}

/** The owner's profile and the API keys agents use. */
export function ProfilePage() {
  const profile = useProfileStore((s) => s.profile);
  const loadError = useProfileStore((s) => s.error);
  const ensure = useProfileStore((s) => s.ensure);
  const retry = useProfileStore((s) => s.retry);
  useEffect(ensure, [ensure]);

  return (
    <div className="p-8 max-w-3xl space-y-6">
      <header>
        <h1 className="text-2xl font-bold text-ink flex items-center gap-2">
          <UserRound size={22} className="text-ink-muted" aria-hidden="true" />
          {profile ? shownName(profile) : "Profile"}
        </h1>
        <p className="text-ink-muted text-sm mt-1">How the dashboard names you, and keys for agents.</p>
      </header>

      <Card title="Profile">
        {/* Keyed by save time, so the form starts over from what was saved. */}
        {profile ? (
          <ProfileForm key={profile.updatedAt ?? "unsaved"} profile={profile} />
        ) : loadError ? (
          <div role="alert" className="text-sm text-danger bg-danger-soft border border-danger/30 rounded-lg px-3 py-2 flex items-center justify-between gap-3">
            <span>Could not load the profile: {loadError}</span>
            <button
              type="button"
              onClick={retry}
              className="shrink-0 rounded-lg border border-line px-2.5 py-1 text-xs text-ink-muted hover:text-ink hover:bg-hover"
            >
              Retry
            </button>
          </div>
        ) : (
          <Skeleton height={160} />
        )}
      </Card>

      <Card title="atuin key" sub="What encrypts your synced history">
        <AtuinKey />
      </Card>

      <Card title="Sign-in with OIDC" sub="Pocket ID or another OpenID Connect provider">
        <OidcSignIn />
      </Card>

      <Card title="API keys" sub="For agents and scripts">
        <div className="flex items-start gap-2 mb-1">
          <KeyRound size={14} className="text-ink-subtle shrink-0 mt-0.5" aria-hidden="true" />
          <div className="flex-1">
            <ApiKeys />
          </div>
        </div>
      </Card>
    </div>
  );
}
