import { eq } from "drizzle-orm";
import { getAppDb } from "../db/app";
import { oidcSettings, type OidcSettingsRow } from "../db/app-schema";

/** The one row's id. */
const ROW_ID = 1;

/**
 * Persistence for the OIDC settings saved on Settings › Authentication.
 * Policy (what applies, what is checked) lives in services/oidc-config.
 */
export class OidcSettingsStore {
  /** The saved settings, or undefined while none were ever saved. */
  static get(): OidcSettingsRow | undefined {
    return getAppDb().select().from(oidcSettings).where(eq(oidcSettings.id, ROW_ID)).get();
  }

  /** Saves the settings, replacing what was saved before. */
  static put(values: Omit<OidcSettingsRow, "id">): void {
    getAppDb()
      .insert(oidcSettings)
      .values({ id: ROW_ID, ...values })
      .onConflictDoUpdate({ target: oidcSettings.id, set: values })
      .run();
  }

  /** Forgets the saved settings, so the environment applies again. For tests. */
  static clear(): void {
    getAppDb().delete(oidcSettings).run();
  }
}
