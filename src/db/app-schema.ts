import { sqliteTable, integer, text, index, uniqueIndex } from "drizzle-orm/sqlite-core";
import { sql } from "drizzle-orm";

/**
 * Dashboard-owned tables.
 *
 * Deliberately separate from `schema.ts` (atuin's sync-server tables) and
 * `history-schema.ts` (the atuin client's tables): those two databases belong
 * to atuin and run their own migrations. Drizzle manages only this file.
 */

/**
 * Record of every batch mutation the dashboard performed.
 *
 * Deletions are appended to atuin's record store and propagate to every synced
 * machine, so the dashboard cannot undo one. This log is the only trace of
 * what a prune actually removed.
 */
export const pruneAudit = sqliteTable(
  "prune_audit",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    /** "delete" | "delete-exact" | "delete-batch" | "purge-verbs" | "dedup" */
    action: text("action").notNull(),
    /** The atuin profile the action ran against. */
    profile: text("profile").notNull(),
    /** JSON-serialised SearchRule, null for parameterless actions. */
    rule: text("rule"),
    /** How many commands the preview matched before execution. */
    matchedCount: integer("matched_count").notNull().default(0),
    /**
     * First N matched commands, JSON array — the only record of what went.
     *
     * Redacted before storage (see AuditStore.redactCommand): shell history
     * routinely carries tokens inline, so an unredacted log would be a durable
     * copy of exactly the material a deletion was often meant to remove.
     */
    sample: text("sample"),
    /**
     * Superseded by {@link status}; kept so this change is a pure column
     * addition. Dropping it at the same time would make the migration a
     * rename-or-drop question that drizzle-kit can only resolve through an
     * interactive prompt — which the compiled binary's migration path has no
     * way to answer.
     *
     * @deprecated read `status`.
     */
    succeeded: integer("succeeded", { mode: "boolean" }).notNull().default(true),

    /**
     * "pending" until the operation reports back, then "succeeded"/"failed".
     *
     * A boolean cannot distinguish "this failed" from "we never found out":
     * if the completing update is lost, a boolean row stays false and the
     * audit page claims a destructive operation failed when it in fact
     * succeeded.
     */
    status: text("status", { enum: ["pending", "succeeded", "failed"] })
      .notNull()
      .default("pending"),
    output: text("output"),
    /**
     * Who ran it: "owner" (a browser signed in as the owner), "token" (the
     * setup token) or "key:<name>" (an API key). Null on rows written before
     * this was recorded, which the UI shows as unknown rather than guessing.
     */
    actor: text("actor"),
    createdAt: text("created_at")
      .notNull()
      // UTC, not localtime: rows written either side of a DST change or on a
      // machine in another zone otherwise sort and compare incoherently.
      // Rendered in local time at the UI boundary instead.
      .default(sql`(datetime('now'))`),
  },
  (table) => [index("idx_prune_audit_created").on(table.createdAt)]
);

export type PruneAuditRow = typeof pruneAudit.$inferSelect;
export type NewPruneAudit = typeof pruneAudit.$inferInsert;

/**
 * The atuin account that owns this dashboard: the one its own client is
 * logged in as. Only this account may sign in with a password.
 *
 * A single row (id 1). `clientSessionHash` is a SHA-256 of the client's sync
 * session token at the time the owner was established: when the client is
 * logged in again (possibly as someone else), the hash stops matching and the
 * owner is re-resolved from the sync server rather than trusted from here.
 */
export const dashboardOwner = sqliteTable("dashboard_owner", {
  id: integer("id").primaryKey(),
  username: text("username").notNull(),
  clientSessionHash: text("client_session_hash").notNull(),
  /** Epoch milliseconds. */
  recordedAt: integer("recorded_at").notNull(),
});

export type DashboardOwnerRow = typeof dashboardOwner.$inferSelect;

/**
 * Browser sign-ins.
 *
 * Only a keyed hash of the cookie's session id is stored (HMAC-SHA256 with
 * the API token as the key), so a copy of this database cannot be replayed
 * as a cookie, and replacing the token file makes every stored row unmatchable
 * at once: the token stays the master switch that signs everyone out.
 */
export const dashboardSessions = sqliteTable(
  "dashboard_sessions",
  {
    idHash: text("id_hash").primaryKey(),
    /**
     * The owner this sign-in was made for; null for a sign-in made with the
     * setup token before any owner existed. A session only counts while this
     * still names the current owner, so a change of owner signs everyone out.
     */
    owner: text("owner"),
    /** Epoch milliseconds, like the two below. */
    createdAt: integer("created_at").notNull(),
    lastSeenAt: integer("last_seen_at").notNull(),
    expiresAt: integer("expires_at").notNull(),
  },
  (table) => [index("idx_dashboard_sessions_expires").on(table.expiresAt)]
);

export type DashboardSessionRow = typeof dashboardSessions.$inferSelect;

/**
 * The owner's profile: how the dashboard names and pictures them. A single
 * row (id 1), absent until first saved; until then the API offers values
 * prefilled from the sync server's account (services/profile).
 */
export const ownerProfile = sqliteTable("owner_profile", {
  id: integer("id").primaryKey(),
  /** Empty means "use the owner's atuin username". */
  displayName: text("display_name").notNull().default(""),
  /** Empty means no avatar image, only an initial. */
  email: text("email").notNull().default(""),
  /**
   * The owner who saved it. A profile is that person's: shown only while
   * they are still the owner, and deleted when the owner changes
   * (OwnerStore.set). Null on a row saved before this was recorded, which no
   * owner is shown.
   */
  owner: text("owner"),
  /** Epoch milliseconds. */
  updatedAt: integer("updated_at").notNull(),
});

export type OwnerProfileRow = typeof ownerProfile.$inferSelect;

/**
 * API keys for agents and scripts: each one is full API access, like a
 * signed-in browser.
 *
 * Only a SHA-256 of the key is stored. Keys are 32 random bytes, so an
 * unsalted fast hash is enough: there is no dictionary to try, and the lookup
 * by hash is what makes a key check one indexed read. `prefix` is the
 * first characters after the `adk_` tag, kept so the owner can tell keys
 * apart in the list; it is far too short to be guessed into a key.
 */
export const apiKeys = sqliteTable(
  "api_keys",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    name: text("name").notNull(),
    keyHash: text("key_hash").notNull(),
    prefix: text("prefix").notNull(),
    /**
     * The owner the key was minted under; null when minted with the setup
     * token before there was one. Like a browser session, a key only counts
     * while this still names the current owner.
     */
    owner: text("owner"),
    /** Epoch milliseconds, like the two below. */
    createdAt: integer("created_at").notNull(),
    /** Updated at most once a minute (services/api-keys). */
    lastUsedAt: integer("last_used_at"),
    /** Soft revocation: the row stays so the list can show what existed. */
    revokedAt: integer("revoked_at"),
  },
  (table) => [uniqueIndex("idx_api_keys_hash").on(table.keyHash)]
);

export type ApiKeyRow = typeof apiKeys.$inferSelect;

/**
 * The owner's identity at the OpenID Connect provider, once linked from the
 * Profile page: the one identity that may sign in with it.
 *
 * Found by the ID token's issuer and subject, and nothing else: an email or
 * username claim is never matched, so a provider account reaches the
 * dashboard only if it is exactly the one the owner linked. Like a session,
 * a link counts only while `owner` is still the owner, and a change of owner
 * deletes it (OwnerStore.set).
 */
export const oidcLinks = sqliteTable(
  "oidc_links",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    /** The owner who linked it. */
    owner: text("owner").notNull(),
    issuer: text("issuer").notNull(),
    subject: text("subject").notNull(),
    /** The provider's email or username at link time, for display only. */
    label: text("label"),
    /** Epoch milliseconds, like the one below. */
    createdAt: integer("created_at").notNull(),
    lastUsedAt: integer("last_used_at"),
    /**
     * The owner turned password sign-in off: only this identity signs in.
     * Kept on the link, so unlinking or linking another identity turns the
     * password back on.
     */
    oidcOnly: integer("oidc_only", { mode: "boolean" }).notNull().default(false),
  },
  (table) => [uniqueIndex("idx_oidc_links_identity").on(table.issuer, table.subject)]
);

export type OidcLinkRow = typeof oidcLinks.$inferSelect;

/**
 * Sign-in with OIDC as saved on Settings › Authentication: one row, id 1, or
 * none. While there is none the OIDC_* environment variables apply; once
 * saved, this row does (OIDC_ENABLED=0 aside, which turns OIDC off).
 *
 * The client secret is kept here as typed, like the environment holds it: it
 * is never sent back to a browser.
 */
export const oidcSettings = sqliteTable("oidc_settings", {
  id: integer("id").primaryKey(),
  enabled: integer("enabled", { mode: "boolean" }).notNull(),
  issuer: text("issuer").notNull(),
  clientId: text("client_id").notNull(),
  clientSecret: text("client_secret").notNull(),
  buttonText: text("button_text").notNull(),
  /** Allowed addresses, as PUBLIC_URL takes them; blank for any. */
  publicUrl: text("public_url").notNull(),
  /** Epoch milliseconds. */
  updatedAt: integer("updated_at").notNull(),
});

export type OidcSettingsRow = typeof oidcSettings.$inferSelect;
