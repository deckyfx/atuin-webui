import { sqliteTable, integer, text } from "drizzle-orm/sqlite-core";
import { sql } from "drizzle-orm";

export const users = sqliteTable("users", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  username: text("username").notNull(),
  email: text("email").notNull(),
  password: text("password").notNull(),
  createdAt: text("created_at").notNull().default(sql`(datetime('now','localtime'))`),
});

export const sessions = sqliteTable("sessions", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: integer("user_id"),
  token: text("token").notNull(),
});

export const history = sqliteTable("history", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  clientId: text("client_id").notNull(),
  userId: integer("user_id").notNull(),
  hostname: text("hostname").notNull(),
  timestamp: text("timestamp").notNull(),
  data: text("data").notNull(),
  createdAt: text("created_at").notNull().default(sql`current_timestamp`),
  deletedAt: text("deleted_at"),
});

export const store = sqliteTable("store", {
  id: text("id").primaryKey(),
  clientId: text("client_id").notNull(),
  host: text("host").notNull(),
  idx: integer("idx").notNull(),
  timestamp: integer("timestamp").notNull(),
  version: text("version").notNull(),
  tag: text("tag").notNull(),
  data: text("data").notNull(),
  cek: text("cek").notNull(),
  userId: integer("user_id").notNull(),
  createdAt: text("created_at").notNull().default(sql`current_timestamp`),
});

// No `store_idx_cache`: upstream dropped it (atuin-server sqlite migration
// 20260827000000_drop-store-idx-cache), so a current server has no such
// table, and nothing here ever read it.

/**
 * A user row *without* its password hash.
 *
 * The column stays in the table definition because the atuin server owns the
 * schema, but it is kept out of the exported type: a hash that is not in the
 * type cannot be selected into a response by accident.
 */
export type User = Omit<typeof users.$inferSelect, "password">;

/** The full row, including the hash. Use only where the hash is genuinely needed. */
export type UserRow = typeof users.$inferSelect;
export type Session = typeof sessions.$inferSelect;
export type StoreRecord = typeof store.$inferSelect;
