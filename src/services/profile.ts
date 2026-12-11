import { sql } from "drizzle-orm";
import { getServerDb, serverDbAvailable, type ServerDb } from "../db";
import { users } from "../db/schema";
import { ProfileStore } from "../stores/profile-store";
import { Account, sameAccount, type Authentication } from "./account";

/** The owner's profile as the API returns it. */
export interface ProfileView {
  /** What to call the owner; empty means "use {@link username}". */
  displayName: string;
  /** For the Gravatar image; empty means an initial instead. */
  email: string;
  /** The owner's atuin username, or null while there is no owner (setup mode). */
  username: string | null;
  /** Whether these values were saved, rather than only offered as a starting point. */
  saved: boolean;
  /** Where unsaved values came from: the sync server's account, or nowhere. */
  prefilledFrom: "sync-server" | null;
  /** Epoch milliseconds of the last save; null when never saved. */
  updatedAt: number | null;
}

/** A field of the profile form. */
export type ProfileField = "displayName" | "email";

/** The outcome of checking a submitted profile. */
export type ProfileCheck =
  | { ok: true; value: { displayName: string; email: string } }
  | { ok: false; errors: Partial<Record<ProfileField, string>> };

/** Longest display name, in characters (code points, so an emoji counts once). */
export const MAX_DISPLAY_NAME = 80;

/** RFC 5321's limit on a forward path, which bounds any usable address. */
const MAX_EMAIL = 254;

/**
 * Plausible, not valid: something@something.tld with no spaces. Full RFC 5322
 * parsing accepts addresses no mail system delivers to and rejects nothing a
 * typo produces that this does not; the address is only ever hashed for an
 * avatar, so a false accept costs a placeholder image.
 */
const EMAIL = /^[^\s@]+@[^\s@.][^\s@]*\.[^\s@]+$/;

/** Control characters (newlines, escapes): never part of a name or an address. */
const CONTROL = /\p{Cc}/u;

/** Whether a trimmed, non-empty address is worth keeping; see {@link EMAIL}. */
function plausibleEmail(email: string): boolean {
  return email.length <= MAX_EMAIL && !CONTROL.test(email) && EMAIL.test(email);
}

/** The sync server's database when it is mounted here, else null. Never throws. */
function availableServerDb(): ServerDb | null {
  return serverDbAvailable() ? getServerDb() : null;
}

/** How the dashboard names and pictures its owner. */
export class Profile {
  /**
   * Checks and normalises a submitted profile: both fields trimmed, the name
   * at most {@link MAX_DISPLAY_NAME} characters, the email empty or plausible.
   */
  static check(input: { displayName: string; email: string }): ProfileCheck {
    const displayName = input.displayName.trim();
    const email = input.email.trim();
    const errors: Partial<Record<ProfileField, string>> = {};

    if ([...displayName].length > MAX_DISPLAY_NAME) {
      errors.displayName = `Use at most ${MAX_DISPLAY_NAME} characters.`;
    } else if (CONTROL.test(displayName)) {
      errors.displayName = "Use letters, digits, spaces and punctuation only.";
    }

    if (email && !plausibleEmail(email)) {
      errors.email = "Enter an address like name@example.com, or leave it empty.";
    }

    return Object.keys(errors).length > 0 ? { ok: false, errors } : { ok: true, value: { displayName, email } };
  }

  /**
   * The profile: the saved one, or -- before the first save -- one prefilled
   * from the owner's account on the sync server, when its database is
   * mounted here. Prefilled values are offered, not stored: nothing is
   * written until the owner saves.
   *
   * @param serverDb Where to look the owner up; injectable for tests. Any
   *   failure there (absent, unreadable, no such user) is no prefill, never
   *   an error: the profile is cosmetic and must not break the page.
   */
  static async get(serverDb: () => ServerDb | null = availableServerDb): Promise<ProfileView> {
    const username = await Account.owner();
    const saved = ProfileStore.get();
    // Only the owner's own: OwnerStore.set deletes a previous owner's row,
    // and this also hides one while the owner cannot be resolved.
    if (saved && saved.owner !== null && username !== null && sameAccount(saved.owner, username)) {
      return {
        displayName: saved.displayName,
        email: saved.email,
        username,
        saved: true,
        prefilledFrom: null,
        updatedAt: saved.updatedAt,
      };
    }

    const account = username ? this.serverAccount(username, serverDb) : null;
    return {
      displayName: account?.username ?? "",
      email: account?.email ?? "",
      username,
      saved: false,
      prefilledFrom: account ? "sync-server" : null,
      updatedAt: null,
    };
  }

  /**
   * Saves a profile that passed {@link check}, as the owner `auth` speaks
   * for. Refused while there is no owner (setup mode, or an outage hiding
   * who it is: the profile would be nobody's), and when the request's
   * authorisation no longer holds at the moment of writing -- an owner
   * hand-over while the owner was being looked up must not file one owner's
   * submission under the next.
   */
  static async save(
    value: { displayName: string; email: string },
    auth: Authentication,
    now = Date.now()
  ): Promise<{ ok: true } | { ok: false; reason: "setup" | "unresolved" | "revoked" }> {
    const status = await Account.ownerStatus(now);
    if (status.kind !== "owner") return { ok: false, reason: status.kind };
    const owner = status.username;
    const saved = ProfileStore.setIf({ ...value, owner }, () => Account.stillAuthorised(auth, owner, now), now);
    return saved ? { ok: true } : { ok: false, reason: "revoked" };
  }

  /**
   * The owner's row on the sync server, matched case-insensitively as atuin
   * keeps usernames unique (see sameAccount), or null.
   */
  private static serverAccount(
    username: string,
    serverDb: () => ServerDb | null
  ): { username: string; email: string } | null {
    try {
      const db = serverDb();
      if (!db) return null;
      const row = db
        .select({ username: users.username, email: users.email })
        .from(users)
        .where(sql`lower(${users.username}) = lower(${username})`)
        .get();
      if (!row) return null;
      // An address the form would refuse is not offered: saving the prefill
      // unchanged must not fail validation.
      const email = row.email.trim();
      return { username: row.username, email: plausibleEmail(email) ? email : "" };
    } catch (err) {
      console.warn("Profile: could not read the owner's sync-server account:", err instanceof Error ? err.message : err);
      return null;
    }
  }
}
