import { eq } from "drizzle-orm";
import { getAppDb } from "../db/app";
import { ownerProfile, type OwnerProfileRow } from "../db/app-schema";

/** The single profile row's id: one owner, one profile. */
const PROFILE_ROW = 1;

/** Persistence for the owner's profile. Validation lives in services/profile. */
export class ProfileStore {
  /** The saved profile, if it was ever saved. */
  static get(): OwnerProfileRow | undefined {
    return getAppDb().select().from(ownerProfile).where(eq(ownerProfile.id, PROFILE_ROW)).get();
  }

  /**
   * Saves the profile, creating the row on first save, if `check` still
   * passes -- read inside the same IMMEDIATE transaction, as
   * ApiKeyStore.createIf does, so an owner hand-over cannot land between
   * the check and the write.
   *
   * @returns The row, or null when `check` failed and nothing was written.
   */
  static setIf(
    values: { displayName: string; email: string; owner: string },
    check: () => boolean,
    now = Date.now()
  ): OwnerProfileRow | null {
    return getAppDb().transaction(
      (tx) => {
        if (!check()) return null;
        const saved = tx
          .insert(ownerProfile)
          .values({ id: PROFILE_ROW, ...values, updatedAt: now })
          .onConflictDoUpdate({ target: ownerProfile.id, set: { ...values, updatedAt: now } })
          .returning()
          .get();
        if (!saved) throw new Error("Profile write returned no row.");
        return saved;
      },
      { behavior: "immediate" }
    );
  }
}
