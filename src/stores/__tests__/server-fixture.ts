import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import * as serverSchema from "../../db/schema";
import type { ServerDb } from "../../db";

/**
 * An in-memory database with the atuin sync server's tables, as its sqlite
 * migrations create them. Never the real server database: these tests delete.
 */
export function serverFixture(): { db: ServerDb; sqlite: Database } {
  const sqlite = new Database(":memory:");
  sqlite.run(`create table users (
    id integer primary key autoincrement,
    username text not null,
    email text not null,
    password text not null,
    created_at text not null default (datetime('now','localtime'))
  )`);
  sqlite.run(`create table sessions (
    id integer primary key autoincrement,
    user_id integer,
    token text not null
  )`);
  sqlite.run(`create table history (
    id integer primary key autoincrement,
    client_id text not null,
    user_id integer not null,
    hostname text not null,
    timestamp text not null,
    data text not null,
    created_at text not null default current_timestamp,
    deleted_at text
  )`);
  sqlite.run(`create table store (
    id text primary key,
    client_id text not null,
    host blob not null,
    idx integer not null,
    timestamp integer not null,
    version text not null,
    tag text not null,
    data text not null,
    cek text not null,
    user_id integer not null,
    created_at text not null default current_timestamp
  )`);
  return { db: drizzle(sqlite, { schema: serverSchema }), sqlite };
}

let seq = 0;

/** Inserts a store record; `host` is raw bytes, as atuin writes it. */
export function addRecord(
  sqlite: Database,
  r: { userId: number; host: Uint8Array; tag: string; idx: number; atMs: number; data?: string }
): void {
  seq += 1;
  sqlite
    .prepare(
      "insert into store (id, client_id, host, idx, timestamp, version, tag, data, cek, user_id) values (?, ?, ?, ?, ?, 'v0', ?, ?, 'cek', ?)"
    )
    .run(`rec-${seq}`, `c-${seq}`, r.host, r.idx, BigInt(r.atMs) * 1_000_000n, r.tag, r.data ?? "xxxx", r.userId);
}
