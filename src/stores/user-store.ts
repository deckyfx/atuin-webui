import { eq, count, sql } from "drizzle-orm";
import { getServerDb } from "../db";
import type { ServerDb } from "../db";
import { users, sessions, store, history } from "../db/schema";
import type { User } from "../db/schema";

/** Everything deleting an account removes besides the account row. */
export interface UserDeleteScope {
  sessions: number;
  /** Rows in the record store (`store`). */
  records: number;
  /** Rows in the legacy v1 `history` table, which current servers no longer write. */
  legacyHistory: number;
}

/**
 * A user as the dashboard exposes it.
 *
 * {@link User} already excludes the password hash, so extending it cannot
 * reintroduce the hash by accident.
 */
export interface UserWithStats extends User {
  sessionCount: number;
  storeRecords: number;
}

export class UserStore {
  /** Get all users with their session and store record counts */
  static async findAll(): Promise<UserWithStats[]> {
    const allUsers = await getServerDb()
      .select({
        id: users.id,
        username: users.username,
        email: users.email,
        // The password hash is deliberately not selected: this feeds
        // GET /api/users, and serving every user's hash to any caller that can
        // reach the port is a credential disclosure, not a display detail.
        // Cast explicitly to string so Drizzle never coerces to a Date object
        createdAt: sql<string>`CAST(${users.createdAt} AS TEXT)`,
      })
      .from(users)
      .orderBy(users.createdAt);

    // Two grouped queries rather than 2N+1: the previous shape issued a pair
    // of counts per user, and `store` holds a row per synced record, so the
    // cost grew with both the user count and the size of the store.
    const [sessionCounts, storeCounts] = await Promise.all([
      getServerDb()
        .select({ userId: sessions.userId, count: count() })
        .from(sessions)
        .groupBy(sessions.userId),
      getServerDb()
        .select({ userId: store.userId, count: count() })
        .from(store)
        .groupBy(store.userId),
    ]);

    const sessionByUser = new Map(sessionCounts.map((r) => [r.userId, r.count]));
    const storeByUser = new Map(storeCounts.map((r) => [r.userId, r.count]));

    return allUsers.map((user) => ({
      ...user,
      sessionCount: sessionByUser.get(user.id) ?? 0,
      storeRecords: storeByUser.get(user.id) ?? 0,
    }));
  }

  /**
   * What {@link delete} would remove for a user.
   *
   * The cascade is not visible from the row: deleting an account also drops
   * its sessions, every synced record and its legacy (v1) history rows, which
   * together can be tens of thousands.
   */
  static async deletePreview(
    userId: number,
    db: ServerDb = getServerDb()
  ): Promise<UserDeleteScope | null> {
    const [user] = await db.select({ id: users.id }).from(users).where(eq(users.id, userId));
    if (!user) return null;

    const [sessionRes, storeRes, historyRes] = await Promise.all([
      db.select({ count: count() }).from(sessions).where(eq(sessions.userId, userId)),
      db.select({ count: count() }).from(store).where(eq(store.userId, userId)),
      db.select({ count: count() }).from(history).where(eq(history.userId, userId)),
    ]);
    return {
      sessions: sessionRes[0]?.count ?? 0,
      records: storeRes[0]?.count ?? 0,
      legacyHistory: historyRes[0]?.count ?? 0,
    };
  }

  /**
   * Deletes a user and everything belonging to them, in one transaction.
   *
   * The same four deletes as upstream's `delete_user`
   * (crates/atuin-server/src/db/mod.rs): sessions, legacy history, store, then
   * the user. Omitting the legacy `history` rows left them orphaned under a
   * user id that no longer existed, which upstream has since had to clean up
   * after for `store` (migration 20260828000000_purge-orphaned-store).
   *
   * `expectedScope` is required: the counts are recomputed inside the same
   * transaction and the delete is refused if any moved. The preview shows an
   * operator how much data this destroys; rows created between that preview
   * and the confirmation would otherwise be deleted without ever having been
   * displayed. Making it optional made the check skippable by omission, which
   * is the same as not having it.
   */
  static async delete(
    userId: number,
    expectedScope: UserDeleteScope,
    db: ServerDb = getServerDb()
  ): Promise<"deleted" | "not-found" | "scope-changed"> {
    return db.transaction((tx) => {
      const [s] = tx.select({ c: count() }).from(sessions).where(eq(sessions.userId, userId)).all();
      const [r] = tx.select({ c: count() }).from(store).where(eq(store.userId, userId)).all();
      const [h] = tx.select({ c: count() }).from(history).where(eq(history.userId, userId)).all();
      if (
        (s?.c ?? 0) !== expectedScope.sessions ||
        (r?.c ?? 0) !== expectedScope.records ||
        (h?.c ?? 0) !== expectedScope.legacyHistory
      ) {
        // Returned, not tx.rollback(): rollback throws, so the declared
        // "scope-changed" was never produced and every caller had to know to
        // catch drizzle's error instead. Nothing has been written yet, so
        // committing the empty transaction changes nothing.
        return "scope-changed";
      }
      tx.delete(sessions).where(eq(sessions.userId, userId)).run();
      tx.delete(history).where(eq(history.userId, userId)).run();
      tx.delete(store).where(eq(store.userId, userId)).run();
      const result = tx.delete(users).where(eq(users.id, userId)).returning().all();
      return result.length > 0 ? "deleted" : "not-found";
    });
  }
}
