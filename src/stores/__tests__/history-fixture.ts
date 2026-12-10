import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import * as historySchema from "../../db/history-schema";
import type { HistoryDb } from "../history-query";

/** A row for the fixture; omitted fields get unremarkable defaults. */
export interface FixtureRow {
  id: string;
  /** Epoch milliseconds; stored as atuin's nanoseconds. */
  at: number;
  command: string;
  duration?: number;
  exit?: number;
  cwd?: string;
  session?: string;
  hostname?: string;
  deleted?: boolean;
  /** atuin's author_kind; null for a row from a client that did not set it. */
  authorKind?: number | null;
  /** The `author` name; null by default. */
  author?: string;
}

/**
 * An in-memory history.db shaped like atuin's.
 *
 * `modern` adds the columns newer clients write (`author`, `intent`, `shell`,
 * `author_kind`). Without it the table matches an older client, which is the
 * case the explicit column lists in history-query.ts exist for.
 */
export function historyFixture(rows: FixtureRow[], modern: boolean): HistoryDb {
  const sqlite = new Database(":memory:");
  sqlite.run(`create table history (
    id text primary key,
    timestamp integer not null,
    duration integer not null,
    exit integer not null,
    command text not null,
    cwd text not null,
    session text not null,
    hostname text not null,
    deleted_at integer
    ${modern ? ", author text, intent text, shell text, author_kind integer" : ""}
  )`);
  const insert = sqlite.prepare(
    modern
      ? "insert into history values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, null, null, ?)"
      : "insert into history values (?, ?, ?, ?, ?, ?, ?, ?, ?)"
  );
  for (const r of rows) {
    const values = [
      r.id,
      // BigInt: a nanosecond epoch is past 2^53 and a double would round it.
      BigInt(r.at) * 1_000_000n,
      r.duration ?? 1_000_000,
      r.exit ?? 0,
      r.command,
      r.cwd ?? "/home/u",
      r.session ?? "s1",
      r.hostname ?? "box:u",
      r.deleted ? BigInt(r.at) * 1_000_000n : null,
    ];
    if (modern) values.push(r.author ?? null, r.authorKind === undefined ? 1 : r.authorKind);
    insert.run(...values);
  }
  return drizzle(sqlite, { schema: historySchema });
}
