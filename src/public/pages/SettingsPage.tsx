import React, { useState } from "react";
import { LockKeyhole, Copy, Check, UserRound } from "lucide-react";
import { Card, Skeleton } from "../components/Card";
import { shownCallbackUrls, startsHere, useOidcStatus, type OidcStatus } from "../lib/oidc-status";
import { toHash } from "../stores/route-store";

const labelClass = "block text-xs uppercase tracking-wider text-ink-subtle mb-1.5";

/**
 * The OIDC provider as the dashboard is configured for it: off (with how to
 * turn it on), or the callback URL to register and the identity linked.
 * Linking itself is on the Profile page, where the provider sends you back.
 */
function OidcSettings({ status }: { status: OidcStatus }) {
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

  if (!status.enabled) {
    return (
      <p className="text-xs text-ink-muted">
        Off. To sign in with Pocket ID or another OpenID Connect provider, set{" "}
        <code className="font-mono">OIDC_ENABLED=1</code>, <code className="font-mono">OIDC_ISSUER</code>,{" "}
        <code className="font-mono">OIDC_CLIENT_ID</code> and <code className="font-mono">OIDC_CLIENT_SECRET</code>,
        then restart. The README has the steps.
      </p>
    );
  }

  const link = status.link;
  const urls = shownCallbackUrls(status);
  return (
    <div className="space-y-4">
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
            This is the callback for the address you are at now. Each address you open the dashboard at has its
            own: register one for each, and sign-in works at every address registered. To allow only some, list
            them in <code className="font-mono">PUBLIC_URL</code>.
          </p>
        )}
        {!startsHere(status) && (
          <p role="note" className="text-xs text-warn mt-2">
            This address ({window.location.origin}) is not in <code className="font-mono">PUBLIC_URL</code>, so OIDC
            sign-in cannot start here. Add it (origins separated by commas), register its callback URL, and restart.
          </p>
        )}
        <p className="text-xs text-ink-subtle mt-1">
          Provider: <span className="font-mono">{status.issuer}</span>. In Pocket ID, a new client is limited to
          user groups: under Allowed User Groups, choose Unrestrict (or add your group), or sign-in there fails
          with "You're not allowed to access this service". Only the identity linked on your Profile can sign in
          to the dashboard either way.
        </p>
      </div>

      <div>
        <p className={labelClass}>Sign-in button</p>
        <p className="text-sm text-ink">{status.buttonText}</p>
      </div>

      <div>
        <p className={labelClass}>Linked identity</p>
        <p className="text-sm text-ink">
          {link ? (
            <>
              {link.label ?? "An identity"} <span className="text-ink-subtle text-xs">at {link.issuer}</span>
              {!link.current && (
                <span role="note" className="block text-xs text-warn mt-1">
                  Linked at another provider than the one configured now, so it signs nobody in.
                </span>
              )}
            </>
          ) : (
            <span className="text-xs text-ink-muted">None yet, so the sign-in screen does not offer the button.</span>
          )}
        </p>
        <a
          href={toHash("profile")}
          className="mt-2 inline-flex items-center gap-1.5 rounded-lg border border-line px-3 py-1.5 text-xs text-ink-muted hover:text-ink hover:bg-hover"
        >
          <UserRound size={13} aria-hidden="true" />
          {link ? "Manage the link on your Profile" : "Link an identity on your Profile"}
        </a>
      </div>
    </div>
  );
}

/** Settings › Authentication: how one signs in to the dashboard. */
function AuthenticationSettings() {
  const [status] = useOidcStatus();
  return (
    <>
      <Card title="atuin password" sub="Always on">
        <p className="text-xs text-ink-muted">
          The owner's atuin username and password, checked by the sync server and never stored. It keeps working
          whatever else is set up here, so no other sign-in method can lock you out.
        </p>
      </Card>
      <Card title="Sign-in with OIDC" sub="Pocket ID or another OpenID Connect provider">
        {status === undefined ? (
          <Skeleton height={80} />
        ) : status === "error" ? (
          <p className="text-sm text-danger">Could not load the sign-in settings. Reload to try again.</p>
        ) : (
          <OidcSettings status={status} />
        )}
      </Card>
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
