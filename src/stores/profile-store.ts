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

  /** Saves the profile, creating the row on first save. */
  static set(values: { displayName: string; email: string }, now = Date.now()): OwnerProfileRow {
    const row = { id: PROFILE_ROW, ...values, updatedAt: now };
    const saved = getAppDb()
      .insert(ownerProfile)
      .values(row)
      .onConflictDoUpdate({ target: ownerProfile.id, set: { ...values, updatedAt: now } })
      .returning()
      .get();
    if (!saved) throw new Error("Profile write returned no row.");
    return saved;
  }
}
