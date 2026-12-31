import { useCallback, useEffect, useState } from "react";
import { getJson } from "./http";

/** GET /api/oidc: the OIDC settings and the owner's linked identity. */
export interface OidcStatus {
  enabled: boolean;
  buttonText: string | null;
  issuer: string | null;
  /** One per allowed address (PUBLIC_URL); a sign-in starts only at one of these origins. */
  callbackUrls: string[];
  /** No allowed addresses: a sign-in starts at any address, with that address's callback. */
  anyAddress: boolean;
  /** What Settings › Authentication edits; never the client secret. */
  settings: {
    enabled: boolean;
    issuer: string;
    clientId: string;
    hasClientSecret: boolean;
    buttonText: string;
    publicUrl: string;
    /** "env" until saved on the page, "saved" after. */
    source: "env" | "saved";
    /** OIDC_ENABLED=0 in the environment: off whatever is saved. */
    forcedOff: boolean;
  };
  link: {
    label: string | null;
    issuer: string;
    /** False when linked at another issuer than the one configured now. */
    current: boolean;
    createdAt: number;
    lastUsedAt: number | null;
    /** Password sign-in is off: only this identity signs in. */
    oidcOnly: boolean;
  } | null;
}

/**
 * GET /api/oidc, for Settings › Authentication and the Profile page's link
 * card. `undefined` while loading, `"error"` when it could not be read.
 */
export function useOidcStatus(): [OidcStatus | undefined | "error", () => Promise<void>] {
  const [status, setStatus] = useState<OidcStatus | undefined | "error">(undefined);
  const load = useCallback(
    () =>
      getJson<OidcStatus>("/api/oidc")
        .then(setStatus)
        .catch(() => setStatus("error")),
    []
  );
  useEffect(() => {
    void load();
  }, [load]);
  return [status, load];
}

/** The provider's path back to the dashboard, after the origin. */
const CALLBACK_PATH = "/auth/oidc/callback";

/** Whether a sign-in or link can start from the address this page is open at. */
export function startsHere(status: OidcStatus): boolean {
  return status.anyAddress || status.callbackUrls.some((url) => new URL(url).origin === window.location.origin);
}

/** The callback URLs to show: the allowed addresses', or without them this address's own. */
export function shownCallbackUrls(status: OidcStatus): string[] {
  return status.anyAddress ? [`${window.location.origin}${CALLBACK_PATH}`] : status.callbackUrls;
}

