import { and, eq, isNull, lt } from "drizzle-orm";
import { getAppDb } from "../db/app";
import {
  apiKeys,
  dashboardOwner,
  dashboardSessions,
  oidcLinks,
  ownerProfile,
  type DashboardOwnerRow,
  type DashboardSessionRow,
} from "../db/app-schema";

/** The single owner row's id: there is one owner per dashboard. */
const OWNER_ROW = 1;

/** Persistence for the dashboard's owner. Policy lives in services/account. */
export class OwnerStore {
  /** The recorded owner, if any. */
  static get(): DashboardOwnerRow | undefined {
    return getAppDb().select().from(dashboardOwner).where(eq(dashboardOwner.id, OWNER_ROW)).get();
  }

  /**
   * Records the owner, revoking in the same transaction the browser sessions
   * that it makes invalid:
   *
   * - a different username than before: every session, as they were granted
   *   to someone else;
   * - otherwise, the sessions granted while there was no owner (owner null,
   *   issued by the setup token in setup mode). The guard already refuses
   *   them once an owner resolves, but kept, they would count again whenever
   *   the owner cannot be resolved -- a client whose meta.db reads as absent
   *   looks like setup mode -- and so outlive the hand-over to the owner.
   *   This covers the first owner and a client logged back in as the
   *   recorded one after a spell in setup mode alike.
   *
   * A refresh for the same account (the client re-logged in) keeps the
   * sessions granted to that account. API keys are revoked by the same rule,
   * and a change of account also deletes the saved profile and the linked
   * OpenID Connect identity.
   *
   * @param clientSessionHash SHA-256 of the client's session token the
   *   owner was established from; see the schema.
   */
  static set(username: string, clientSessionHash: string, now = Date.now()): void {
    getAppDb().transaction((tx) => {
      const previous = tx
        .select()
        .from(dashboardOwner)
        .where(eq(dashboardOwner.id, OWNER_ROW))
        .get();
      // Case-insensitive, as atuin's own uniqueness is (a unique index on
      // LOWER(username)): "Alice" and "alice" cannot be two accounts.
      // API keys follow the same rule, revoked rather than deleted so the
      // owner can still see in the list what existed and when it stopped.
      const liveKeys = isNull(apiKeys.revokedAt);
      if (previous && previous.username.toLowerCase() !== username.toLowerCase()) {
        tx.delete(dashboardSessions).run();
        tx.update(apiKeys).set({ revokedAt: now }).where(liveKeys).run();
        // The saved name and email were the previous owner's, and so was the
        // identity linked for sign-in.
        tx.delete(ownerProfile).run();
        tx.delete(oidcLinks).run();
      } else {
        tx.delete(dashboardSessions).where(isNull(dashboardSessions.owner)).run();
        tx.update(apiKeys).set({ revokedAt: now }).where(and(liveKeys, isNull(apiKeys.owner))).run();
      }
      tx.insert(dashboardOwner)
        .values({ id: OWNER_ROW, username, clientSessionHash, recordedAt: now })
        .onConflictDoUpdate({
          target: dashboardOwner.id,
          set: { username, clientSessionHash, recordedAt: now },
        })
        .run();
    });
  }
}

/** Persistence for browser sign-ins. Ids arrive already hashed. */
export class LoginSessionStore {
  /** Stores a new session and drops any that have expired. */
  static create(row: DashboardSessionRow): void {
    const db = getAppDb();
    // Pruned here rather than on a timer: sign-ins are rare, and this keeps
    // the table bounded without a background job.
    db.delete(dashboardSessions).where(lt(dashboardSessions.expiresAt, row.createdAt)).run();
    db.insert(dashboardSessions).values(row).run();
  }

  /** The session with this id hash, if one is stored (expired or not). */
  static find(idHash: string): DashboardSessionRow | undefined {
    return getAppDb()
      .select()
      .from(dashboardSessions)
      .where(eq(dashboardSessions.idHash, idHash))
      .get();
  }

  /** Records use of a session and pushes its expiry out. */
  static touch(idHash: string, lastSeenAt: number, expiresAt: number): void {
    getAppDb()
      .update(dashboardSessions)
      .set({ lastSeenAt, expiresAt })
      .where(eq(dashboardSessions.idHash, idHash))
      .run();
  }

  /** Deletes one session. */
  static delete(idHash: string): void {
    getAppDb().delete(dashboardSessions).where(eq(dashboardSessions.idHash, idHash)).run();
  }

  /** Deletes every session: everyone is signed out. */
  static deleteAll(): void {
    getAppDb().delete(dashboardSessions).run();
  }
}
