import { and, eq, isNotNull } from "drizzle-orm";
import { getAppDb } from "../db/app";
import { oidcLinks, type OidcLinkRow } from "../db/app-schema";

/**
 * Persistence for the owner's linked OpenID Connect identity. Policy lives in
 * services/oidc-sign-in.
 *
 * One link at a time: the dashboard has one owner, and linking again replaces
 * the identity linked before.
 */
export class OidcLinkStore {
  /** The linked identity, if there is one. */
  static get(): OidcLinkRow | undefined {
    return getAppDb().select().from(oidcLinks).get();
  }

  /** The link for exactly this identity, if it is the linked one. */
  static find(issuer: string, subject: string): OidcLinkRow | undefined {
    return getAppDb()
      .select()
      .from(oidcLinks)
      .where(and(eq(oidcLinks.issuer, issuer), eq(oidcLinks.subject, subject)))
      .get();
  }

  /**
   * Links an identity for `owner`, replacing any link before it, in one
   * transaction. Its label is the provider's email or username, for display.
   *
   * @param stillAllowed Checked inside the transaction, so the owner cannot
   *   change between that check and the write; nothing is written when it
   *   answers false.
   * @returns Whether the link was written.
   */
  static link(
    owner: string,
    identity: { issuer: string; subject: string; label: string | null },
    now: number,
    stillAllowed: () => boolean
  ): boolean {
    return getAppDb().transaction((tx) => {
      if (!stillAllowed()) return false;
      tx.delete(oidcLinks).run();
      tx.insert(oidcLinks).values({ owner, ...identity, createdAt: now }).run();
      return true;
    });
  }

  /** Records a sign-in with link `id`. */
  static touch(id: number, now: number): void {
    getAppDb().update(oidcLinks).set({ lastUsedAt: now }).where(eq(oidcLinks.id, id)).run();
  }

  /**
   * Turns password sign-in off (only link `id` signs in) or back on, in one
   * statement: off only while that very link (ids are never reused) has
   * signed in at least once.
   *
   * @returns Whether the link was there to change.
   */
  static setOidcOnly(id: number, on: boolean): boolean {
    const where = on ? and(eq(oidcLinks.id, id), isNotNull(oidcLinks.lastUsedAt)) : eq(oidcLinks.id, id);
    return (
      getAppDb().update(oidcLinks).set({ oidcOnly: on }).where(where).returning({ id: oidcLinks.id }).all().length > 0
    );
  }

  /** Removes the link. False when there was none. */
  static unlink(): boolean {
    return getAppDb().delete(oidcLinks).returning({ id: oidcLinks.id }).all().length > 0;
  }
}
