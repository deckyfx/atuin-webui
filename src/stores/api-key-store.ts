import { and, desc, eq, isNull, lte, or } from "drizzle-orm";
import { getAppDb } from "../db/app";
import { apiKeys, type ApiKeyRow } from "../db/app-schema";

/** A new key's row, before the database assigns its id. */
export type NewApiKey = Pick<ApiKeyRow, "name" | "keyHash" | "prefix" | "createdAt"> & { owner: string };

/** Persistence for API keys. Keys arrive already hashed; policy lives in services/api-keys. */
export class ApiKeyStore {
  /**
   * Stores a key if `check` still passes, in one IMMEDIATE transaction: the
   * write lock is taken before `check` reads, so an owner hand-over
   * (OwnerStore.set) from this or another process lands wholly before or
   * wholly after it, never between the check and the insert. `check` reads
   * through getAppDb(), the same connection, so it sees the transaction.
   *
   * @returns The row, or null when `check` failed and nothing was written.
   */
  static createIf(key: NewApiKey, check: () => boolean): ApiKeyRow | null {
    return getAppDb().transaction(
      (tx) => {
        if (!check()) return null;
        const row = tx.insert(apiKeys).values(key).returning().get();
        if (!row) throw new Error("API key insert returned no row.");
        return row;
      },
      { behavior: "immediate" }
    );
  }

  /** Every key, newest first, revoked ones included. */
  static list(): ApiKeyRow[] {
    return getAppDb().select().from(apiKeys).orderBy(desc(apiKeys.id)).all();
  }

  /** The unrevoked key with this hash, if any. */
  static findLive(keyHash: string): ApiKeyRow | undefined {
    return getAppDb()
      .select()
      .from(apiKeys)
      .where(and(eq(apiKeys.keyHash, keyHash), isNull(apiKeys.revokedAt)))
      .get();
  }

  /** The unrevoked key with this id, if any. */
  static findLiveById(id: number): ApiKeyRow | undefined {
    return getAppDb()
      .select()
      .from(apiKeys)
      .where(and(eq(apiKeys.id, id), isNull(apiKeys.revokedAt)))
      .get();
  }

  /**
   * Records use of a key, unless its last recorded use is after `staleAt`.
   *
   * The condition is in the UPDATE rather than read first: concurrent
   * requests with the same key then write at most once between them.
   */
  static touch(id: number, now: number, staleAt: number): void {
    getAppDb()
      .update(apiKeys)
      .set({ lastUsedAt: now })
      .where(and(eq(apiKeys.id, id), or(isNull(apiKeys.lastUsedAt), lte(apiKeys.lastUsedAt, staleAt))))
      .run();
  }

  /**
   * Revokes one key. Returns the row as it now stands, or undefined when no
   * key has that id. Revoking an already revoked key keeps its first date.
   */
  static revoke(id: number, now: number): ApiKeyRow | undefined {
    const db = getAppDb();
    db.update(apiKeys)
      .set({ revokedAt: now })
      .where(and(eq(apiKeys.id, id), isNull(apiKeys.revokedAt)))
      .run();
    return db.select().from(apiKeys).where(eq(apiKeys.id, id)).get();
  }
}
