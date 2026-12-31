import { envConfig, parseOidcSettings, type OidcFieldNames, type OidcSettings } from "../env-config";
import { OidcSettingsStore } from "../stores/oidc-settings-store";

/** What the Settings page's errors call each field. */
export const OIDC_FORM_NAMES: OidcFieldNames = {
  turnedOn: "Sign-in with OIDC is on",
  issuer: "Issuer",
  clientId: "Client ID",
  buttonText: "Button text",
  publicUrl: "Allowed addresses",
};

/** The settings as the Settings page shows them: never the client secret itself. */
export interface OidcForm {
  enabled: boolean;
  issuer: string;
  clientId: string;
  /** Whether a client secret is set; the secret is never sent to a browser. */
  hasClientSecret: boolean;
  buttonText: string;
  /** Allowed addresses, as typed; blank for any. */
  publicUrl: string;
  /** "env" until the page saves them, "saved" after. */
  source: "env" | "saved";
  /** OIDC_ENABLED=0 in the environment: off whatever is saved. */
  forcedOff: boolean;
}

/** A save from the Settings page. */
export interface OidcSave {
  enabled: boolean;
  issuer: string;
  clientId: string;
  /** Null keeps the secret set now. */
  clientSecret: string | null;
  buttonText: string;
  publicUrl: string;
}

/**
 * The saved row, or undefined while none was saved or the database cannot be
 * read (a failed migration, which Doctor reports): the environment applies.
 */
function savedRow() {
  try {
    return OidcSettingsStore.get();
  } catch {
    return undefined;
  }
}

/**
 * Sign-in with OIDC as it applies now. The OIDC_* environment variables until
 * the Settings page saves settings, those after; OIDC_ENABLED=0 turns it off
 * whatever was saved, the way back to the password from the host.
 */
export class OidcConfig {
  /** The settings in force, or null while OIDC is off. */
  static current(): OidcSettings | null {
    if (envConfig.OIDC_FORCED_OFF) return null;
    const row = savedRow();
    if (!row) return envConfig.OIDC;
    if (!row.enabled) return null;
    try {
      return parseOidcSettings(row, OIDC_FORM_NAMES);
    } catch {
      // Checked when saved; a row that no longer passes signs nobody in.
      return null;
    }
  }

  /**
   * Which settings are in force, changing with every save: a sign-in that
   * read one revision and finishes under another is refused.
   */
  static revision(): number {
    return savedRow()?.updatedAt ?? 0;
  }

  /** The settings for the form, from the saved row or else the environment. */
  static form(): OidcForm {
    const row = savedRow();
    const forcedOff = envConfig.OIDC_FORCED_OFF;
    if (row) {
      return {
        enabled: row.enabled,
        issuer: row.issuer,
        clientId: row.clientId,
        hasClientSecret: row.clientSecret !== "",
        buttonText: row.buttonText,
        publicUrl: row.publicUrl,
        source: "saved",
        forcedOff,
      };
    }
    return {
      enabled: envConfig.OIDC !== null,
      issuer: (Bun.env.OIDC_ISSUER ?? "").trim(),
      clientId: (Bun.env.OIDC_CLIENT_ID ?? "").trim(),
      hasClientSecret: (Bun.env.OIDC_CLIENT_SECRET ?? "") !== "",
      buttonText: (Bun.env.OIDC_BUTTON_TEXT ?? "").trim(),
      publicUrl: (Bun.env.PUBLIC_URL ?? "").trim(),
      source: "env",
      forcedOff,
    };
  }

  /** Why `input` cannot be saved, or null when it can. Checked before the password. */
  static problem(input: OidcSave): string | null {
    if (!input.enabled) return null;
    try {
      parseOidcSettings({ ...input, clientSecret: input.clientSecret ?? "" }, OIDC_FORM_NAMES);
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : "These settings are not valid.";
    }
  }

  /**
   * Saves settings from the page. Turned on they are checked as the
   * environment's are; turned off they are kept as typed, for later.
   *
   * @throws Error naming the field, when turned on with a bad value.
   */
  static save(input: OidcSave, now = Date.now()): void {
    const before = OidcSettingsStore.get();
    const keptSecret = before?.clientSecret ?? Bun.env.OIDC_CLIENT_SECRET ?? "";
    const values = {
      enabled: input.enabled,
      issuer: input.issuer.trim(),
      clientId: input.clientId.trim(),
      clientSecret: input.clientSecret ?? keptSecret,
      buttonText: input.buttonText.trim(),
      publicUrl: input.publicUrl.trim(),
    };
    if (values.enabled) parseOidcSettings(values, OIDC_FORM_NAMES);
    // Strictly later than the save before, so two saves in one millisecond
    // are still two revisions.
    OidcSettingsStore.put({ ...values, updatedAt: Math.max(now, (before?.updatedAt ?? 0) + 1) });
  }
}
