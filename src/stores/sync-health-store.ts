import { count, eq, sql } from "drizzle-orm";
import { getServerDb } from "../db";
import type { ServerDb } from "../db";
import { store, users } from "../db/schema";

/** One record series: a (host, tag) pair, which is what atuin syncs by. */
export interface TagHealth {
  /** e.g. history, kv, config-shell-alias, dotfiles-var, script. */
  tag: string;
  records: number;
  /** Highest record index the server holds; what a client's status compares against. */
  maxIdx: number;
  /** Newest record's own timestamp, epoch ms. Null on an empty series. */
  lastRecord: number | null;
  /** Encrypted payload size; the server cannot see anything finer. */
  payloadBytes: number;
}

export interface HostHealth {
  /** atuin's host id, hex-encoded. */
  host: string;
  /** Newest record across every tag, epoch ms. */
  lastRecord: number | null;
  /** No record for `staleDays` or more. */
  stale: boolean;
  records: number;
  payloadBytes: number;
  tags: TagHealth[];
}

export interface UserSyncHealth {
  userId: number;
  /** Null for records whose user no longer exists (pre-fix orphans). */
  username: string | null;
  hosts: HostHealth[];
  staleHosts: number;
}

export interface SyncHealth {
  staleDays: number;
  /** When "stale" was measured from, epoch ms, so the UI states it rather than implies it. */
  asOf: number;
  users: UserSyncHealth[];
}

/**
 * Per-user, per-host, per-tag state of the record store.
 *
 * Mirrors upstream's STATUS query (`SELECT host, tag, MAX(idx) FROM store
 * WHERE user_id = ? GROUP BY host, tag`, crates/atuin-server/src/db/mod.rs)
 * for every user at once, plus the counts and recency an operator needs to
 * spot a machine that has stopped syncing.
 *
 * Payloads are E2E-encrypted, so this reports sizes and timestamps only.
 */
export class SyncHealthStore {
  static async get(staleDays: number, db: ServerDb = getServerDb(), now = Date.now()): Promise<SyncHealth> {
    const cutoff = now - staleDays * 86_400_000;
    const rows = await db
      .select({
        userId: store.userId,
        // `host` is declared text but atuin writes the UUID as a 16-byte
        // blob. hex() in SQL, guarded on the stored type so a database that
        // does hold text ids shows them unchanged rather than hex-of-text.
        host: sql<string>`case when typeof(${store.host}) = 'blob' then lower(hex(${store.host})) else ${store.host} end`,
        tag: store.tag,
        records: count(),
        maxIdx: sql<number>`max(${store.idx})`,
        // ms in SQL: the ns value is past 2^53 and arrives in JS rounded.
        lastRecord: sql<number | null>`max(${store.timestamp}) / 1000000`,
        // Freshness from the stored ns, not from lastRecord: the division
        // drops the sub-millisecond part, so a record a fraction of a
        // millisecond newer than the cutoff would compare as stale.
        fresh: sql<number>`coalesce(max(${store.timestamp}) > ${BigInt(cutoff) * 1_000_000n}, 0)`,
        // Bytes, not characters: length() of text counts characters.
        payloadBytes: sql<number>`coalesce(sum(length(cast(${store.data} as blob))), 0)`,
        // Joined, not read in a second query: one statement is one snapshot.
        // Separately, an account deleted between the two reads had its
        // records reported as orphans that neither state contained. Constant
        // within a group, since the group includes the user id; a genuine
        // orphan has no match and stays null.
        username: users.username,
      })
      .from(store)
      .leftJoin(users, eq(users.id, store.userId))
      .groupBy(store.userId, sql`2`, store.tag);

    const byUser = new Map<number, Map<string, HostHealth>>();
    const names = new Map<number, string | null>();
    /** Hosts with at least one record newer than the cutoff. */
    const fresh = new Set<HostHealth>();
    for (const r of rows) {
      names.set(r.userId, r.username);
      const hosts = byUser.get(r.userId) ?? new Map<string, HostHealth>();
      byUser.set(r.userId, hosts);
      const host = hosts.get(r.host) ?? {
        host: r.host,
        lastRecord: null,
        stale: false,
        records: 0,
        payloadBytes: 0,
        tags: [],
      };
      hosts.set(r.host, host);
      host.tags.push({
        tag: r.tag,
        records: r.records,
        maxIdx: r.maxIdx,
        lastRecord: r.lastRecord,
        payloadBytes: r.payloadBytes,
      });
      host.records += r.records;
      host.payloadBytes += r.payloadBytes;
      if (r.fresh === 1) fresh.add(host);
      if (r.lastRecord !== null && (host.lastRecord === null || r.lastRecord > host.lastRecord)) {
        host.lastRecord = r.lastRecord;
      }
    }

    const result: UserSyncHealth[] = [];
    for (const [userId, hosts] of byUser) {
      const list = [...hosts.values()];
      for (const h of list) {
        // Per host, not per tag: a machine that syncs history daily but set
        // an alias once a year is healthy. A host with no timestamp at all
        // counts as stale — it cannot show it is alive. Exactly `staleDays`
        // old is "staleDays or more", so fresh means strictly newer.
        h.stale = !fresh.has(h);
        h.tags.sort((a, b) => b.records - a.records);
      }
      list.sort((a, b) => (b.lastRecord ?? 0) - (a.lastRecord ?? 0));
      result.push({
        userId,
        username: names.get(userId) ?? null,
        hosts: list,
        staleHosts: list.filter((h) => h.stale).length,
      });
    }
    result.sort((a, b) => (a.username ?? "").localeCompare(b.username ?? "") || a.userId - b.userId);

    return { staleDays, asOf: now, users: result };
  }
}
