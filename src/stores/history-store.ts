import { and, desc, isNull, sql, count, type SQL } from "drizzle-orm";
import { getHistoryDb, readClientMeta } from "../db/history";
import { clientHistory } from "../db/history-schema";
import { searchHistory, sessionContext } from "./history-query";
import type { HistoryListPage, HistoryQuery, SessionContext } from "./history-query";
import { envConfig } from "../env-config";
import { categoriesFor, type ResolvedCategory } from "../lib/categories";
import { InsightsStore } from "./insights-store";
import type { HistoryDb } from "./history-query";
import { clusterNearDuplicates } from "../lib/similarity";
import { ExactDelete } from "../services/exact-delete";

export type { HistoryQuery, HistoryListPage as HistoryPage } from "./history-query";

export interface VerbCount {
  verb: string;
  count: number;
}

export interface ClientOverview {
  profile: string;
  loggedIn: boolean;
  hostId?: string;
  historyDbPath: string;
  totalCommands: number;
  totalHosts: number;
  totalSessions: number;
}

/**
 * "No live command but `command` itself is within atuin's prefix delete of
 * it", for a SQL expression naming the command.
 *
 * The same predicate as the delete guard (ExactDelete.scope), i.e. atuin's
 * own prefix LIKE with `*` as `%`, excluding the byte-exact command. Listing
 * only such commands matters: a narrower filter let pages fill with commands
 * the guard then refuses -- case variants, wildcard matches -- and a caller
 * that stops when a page deletes nothing never reached the safe commands
 * behind them.
 *
 * Two checks, cheapest first. A longer command that starts with this one
 * byte for byte is always within atuin's prefix LIKE (each character of the
 * command matches itself, wildcards included), so finding one is enough to
 * rule the command out -- and in binary order such commands sort straight
 * after it, which the command index answers with a range seek (x'ff' never
 * occurs in UTF-8, so it bounds every extension). Only the commands that pass
 * need the full LIKE scan, which no index can serve. Agent-run commands are
 * often prefixes of each other (`git diff`, `git diff --stat`), and each one
 * ruled out here saves a table scan.
 */
function deletableCommand(command: SQL): SQL {
  return sql`not exists (
      select 1 from ${clientHistory} ext
      where ext.command > ${command}
        and ext.command < ${command} || cast(x'ff' as text)
        and ext.deleted_at is null
    ) and not exists (
      select 1 from ${clientHistory} ext
      where ext.deleted_at is null
        and ext.command like replace(${command}, '*', '%') || '%'
        and ext.command != ${command}
    )`;
}

/**
 * Most commands one "keep one per command" plan checks and lists. Each costs
 * a full-table read (ExactDelete.scope): ~25ms on a 100,000-row history.db,
 * so 500 keeps a preview near ten seconds there and about one on a typical
 * one. Deleting them takes several minutes anyway; a larger cleanup is a
 * second run.
 */
export const KEEP_NEWEST_PLAN_MAX = 500;

/**
 * Most repeated commands one preview examines at all, refused by the cheap
 * checks or not. Those checks are index lookups on atuin's own history.db,
 * but a copy without its command index (the demo database) scans per
 * command, so they are bounded as well.
 */
export const KEEP_NEWEST_EXAMINE_MAX = 5_000;

/** Repeated commands read per query while building a plan. */
const KEEP_NEWEST_PAGE = 200;

/** See HistoryStore.keepNewestPlan. */
export interface KeepNewestPlan {
  /**
   * In command order. `newest` is atuin's nanosecond timestamp, as text;
   * `olderCopies` fingerprints which copies go (ExactDelete's copiesFingerprint).
   */
  plan: Array<{ command: string; newest: string; older: number; olderCopies: string }>;
  /** Commands in the plan. */
  commands: number;
  /** Older copies the plan removes. */
  removable: number;
  /** Repeated commands the delete would refuse, by reason, with their older copies. */
  excluded: Record<"sameSecond" | "overmatch", { commands: number; copies: number }>;
  /**
   * Where the next preview continues (pass as `after`): the last command this
   * one dealt with, or null when it reached the end.
   */
  next: string | null;
  /** Repeated commands after `next`, not yet checked: candidates, not known to be removable. */
  unchecked: number;
}

/** Reads over the atuin client's plaintext history. Read-only by design. */
export class HistoryStore {
  /** Only live rows: replayed deletions leave `deleted_at` set. */
  private static liveOnly() {
    return isNull(clientHistory.deletedAt);
  }

  /**
   * Collapses an atuin hostname to the physical machine.
   *
   * atuin records `hostname:username`, and the same machine can appear under
   * more than one string -- a Mac reports both `foo` and `foo.local` depending
   * on how the hostname resolved when the command ran. Counting the raw column
   * therefore overstates the machine count. The dashboard itself never adds a
   * host: it runs under the client's existing host_id.
   */
  private static machineExpr = sql<string>`(
    with h(name) as (
      select case when instr(${clientHistory.hostname}, ':') > 0
                  then substr(${clientHistory.hostname}, 1, instr(${clientHistory.hostname}, ':') - 1)
                  else ${clientHistory.hostname} end
    )
    -- Only a *terminal* .local: replace() would also strip it from the middle
    -- of a name like "my.local.box", merging two genuinely distinct machines.
    select case when name like '%.local' then substr(name, 1, length(name) - 6)
                else name end
    from h
  )`;

  /**
   * Paginated, filtered history listing.
   *
   * The query itself lives in history-query.ts, which takes the database as
   * an argument so the filters can be tested against a fixture database.
   */
  static async search(query: HistoryQuery): Promise<HistoryListPage> {
    return searchHistory(getHistoryDb(), query);
  }

  /** The commands either side of one entry in its own shell session. */
  static async context(id: string, n: number): Promise<SessionContext | null> {
    return sessionContext(getHistoryDb(), id, n);
  }

  /** High-level counts plus which client profile is being driven. */
  static async overview(): Promise<ClientOverview> {
    const meta = readClientMeta();
    const [res] = await getHistoryDb()
      .select({
        commands: count(),
        hosts: sql<number>`count(distinct ${HistoryStore.machineExpr})`,
        sessions: sql<number>`count(distinct ${clientHistory.session})`,
      })
      .from(clientHistory)
      .where(this.liveOnly());

    return {
      profile: envConfig.PROFILE,
      loggedIn: meta.loggedIn,
      hostId: meta.hostId,
      historyDbPath: envConfig.HISTORY_DB_PATH,
      totalCommands: res?.commands ?? 0,
      totalHosts: res?.hosts ?? 0,
      totalSessions: res?.sessions ?? 0,
    };
  }

  /** Command counts per physical machine, with hostname variants merged. */
  static async byHost(): Promise<Array<{ hostname: string; count: number }>> {
    return getHistoryDb()
      .select({ hostname: this.machineExpr, count: count() })
      .from(clientHistory)
      .where(this.liveOnly())
      .groupBy(sql`1`)
      .orderBy(desc(count()));
  }

  /**
   * Most-run commands by first word. This is the signal that drives batch
   * pruning: on a typical history `cd`/`ls`/`cat` dominate and are pure noise.
   */
  static async topVerbs(limit = 20): Promise<VerbCount[]> {
    return getHistoryDb()
      .select({
        verb: sql<string>`substr(${clientHistory.command}, 1, instr(${clientHistory.command} || ' ', ' ') - 1)`,
        count: count(),
      })
      .from(clientHistory)
      .where(this.liveOnly())
      .groupBy(sql`1`)
      .orderBy(desc(count()))
      .limit(limit);
  }

  /**
   * What `atuin history dedup` would remove.
   *
   * dedup deletes entries sharing command, cwd and hostname, keeping one of
   * each group — so the removable count is total rows minus distinct groups.
   * Computed here rather than by running the command, because the CLI has no
   * dry-run and the confirm has to show a scope the user can actually inspect.
   */
  static async duplicatePreview(sampleSize = 20): Promise<{
    removable: number;
    groups: number;
    /** Identifies *which* duplicates these are, not merely how many. */
    fingerprint: string;
    sample: Array<{ command: string; copies: number }>;
  }> {
    const db = getHistoryDb();

    const grouped = await db
      .select({
        command: clientHistory.command,
        copies: count(),
      })
      .from(clientHistory)
      .where(this.liveOnly())
      .groupBy(clientHistory.command, clientHistory.cwd, clientHistory.hostname)
      .having(sql`count(*) > 1`)
      .orderBy(desc(count()))
      .limit(sampleSize);

    const [agg] = await db
      .select({
        removable: sql<number>`coalesce(sum(c - 1), 0)`,
        groups: sql<number>`count(*)`,
      })
      .from(
        db
          .select({ c: count().as("c") })
          .from(clientHistory)
          .where(this.liveOnly())
          .groupBy(clientHistory.command, clientHistory.cwd, clientHistory.hostname)
          .having(sql`count(*) > 1`)
          .as("dupes")
      );

    // A hash over the whole duplicate set: two different sets can share a
    // removable count, so the count alone cannot confirm the user is deleting
    // what they were shown.
    const [digest] = await db
      .select({
        value: sql<string>`group_concat(k, char(31))`,
      })
      .from(
        db
          .select({
            k: sql<string>`${clientHistory.command} || char(30) || ${clientHistory.cwd} || char(30) || ${clientHistory.hostname} || char(30) || count(*)`.as(
              "k"
            ),
          })
          .from(clientHistory)
          .where(this.liveOnly())
          .groupBy(clientHistory.command, clientHistory.cwd, clientHistory.hostname)
          .having(sql`count(*) > 1`)
          .orderBy(clientHistory.command, clientHistory.cwd, clientHistory.hostname)
          .as("keys")
      );

    const fingerprint = new Bun.CryptoHasher("sha256")
      .update(digest?.value ?? "")
      .digest("hex");

    return {
      removable: agg?.removable ?? 0,
      groups: agg?.groups ?? 0,
      fingerprint,
      sample: grouped,
    };
  }

  /**
   * The purge categories this history.db can show. Agent-run is left out
   * when the file has neither `author_kind` nor `author` (an older atuin):
   * there is no way to tell who ran a command there.
   */
  static categories(db: HistoryDb = getHistoryDb()): ResolvedCategory[] {
    return categoriesFor({ agentBasis: InsightsStore.agentBasis(db) });
  }

  /** One category by id. @throws for an id this history.db does not show. */
  static category(id: string, db: HistoryDb = getHistoryDb()): ResolvedCategory {
    const found = this.categories(db).find((c) => c.id === id);
    if (!found) throw new Error(`Unknown category: ${id}`);
    return found;
  }

  /**
   * Counts each purge category, plus what is left over.
   *
   * One pass with conditional sums rather than a query per category: the
   * categories overlap (an agent command is often also a `cd`), and counting
   * them independently would produce figures that sum to more than the
   * history. Each row is assigned to the first category it matches, in the
   * order they are declared, so the numbers add up.
   */
  static async categorise(db: HistoryDb = getHistoryDb()): Promise<{
    total: number;
    categories: Array<{ id: string; count: number }>;
    remaining: number;
  }> {
    const shown = this.categories(db);

    // CASE assigns each row exactly once, in declaration order. A predicate
    // with an uncorrelated `command in (select ...)` (agent-run) is
    // evaluated once for the statement, not per row.
    const branches = shown.map(
      (c, i) => sql.raw(`when ${c.predicate} then ${i}`)
    );
    const bucket = sql.join(
      [sql.raw("case"), ...branches, sql.raw(`else ${shown.length} end`)],
      sql.raw(" ")
    );

    const rows = await db
      .select({ bucket: sql<number>`${bucket}`, count: count() })
      .from(clientHistory)
      .where(this.liveOnly())
      .groupBy(sql`1`);

    const byBucket = new Map(rows.map((r) => [Number(r.bucket), r.count]));
    const categories = shown.map((c, i) => ({
      id: c.id,
      count: byBucket.get(i) ?? 0,
    }));

    return {
      total: rows.reduce((n, r) => n + r.count, 0),
      categories,
      remaining: byBucket.get(shown.length) ?? 0,
    };
  }

  /**
   * Distinct commands in a category, for the exact-delete path.
   *
   * Capped: a category can hold thousands of unique commands, and the caller
   * deletes them one at a time. The cap is returned alongside so the UI can
   * say "this is a first batch" rather than implying the category is done.
   */
  static async commandsIn(
    categoryId: string,
    limit = 500,
    db: HistoryDb = getHistoryDb()
  ): Promise<{ commands: string[]; distinct: number }> {
    const category = this.category(categoryId, db);

    const [totals] = await db
      .select({ distinct: sql<number>`count(distinct ${clientHistory.command})` })
      .from(clientHistory)
      .where(and(this.liveOnly(), sql.raw(category.predicate)));

    const deletable = deletableCommand(sql`${clientHistory.command}`);

    const rows = await db
      .selectDistinct({ command: clientHistory.command })
      .from(clientHistory)
      .where(and(this.liveOnly(), sql.raw(category.predicate), deletable))
      .limit(limit);

    // No blocked count here. Counting them means evaluating the NOT EXISTS
    // against every command in the category rather than stopping at `limit`,
    // which turned a 0.3s page into a 63s one. The filtered page is what the
    // caller needs; how many were excluded is reported once by the analysis
    // endpoint instead of on every page.
    return { commands: rows.map((r) => r.command), distinct: totals?.distinct ?? 0 };
  }

  /**
   * The plan for "keep one per command": for each repeated command, the
   * newest live copy to keep and how many older copies go. Every copy of a
   * command older than its newest one, wherever and on whichever machine it
   * ran -- unlike dedup, which only merges copies sharing a directory and
   * host.
   *
   * The plan is what the purge is confirmed against and then held to: the
   * page sends each entry back with its batch, and ExactDelete skips a
   * command whose newest copy or older count moved since. So nothing
   * outside the plan is ever deleted, however history changes meanwhile.
   *
   * Left out, and counted, are the commands the delete would refuse:
   * - `sameSecond`: an older copy in the newest copy's second, or tied with
   *   it. atuin's `--before` counts whole seconds (see atuinInstant), so it
   *   cannot keep the newest alone.
   * - `overmatch`: atuin's prefix delete, bounded to before the newest copy,
   *   would also reach a longer command (or a case or wildcard variant)
   *   recorded before it. Checked with ExactDelete.scope itself, the check
   *   the delete repeats, so the plan and the delete cannot disagree. A
   *   longer command recorded after the newest copy is out of the delete's
   *   reach and blocks nothing.
   *
   * The overmatch check reads the whole table per command (no index serves
   * atuin's LIKE), so at most `max` commands get it, planned or refused, and
   * at most `examine` repeated commands are looked at in all. A preview that
   * stops early says where (`next`) and how many are left (`unchecked`); the
   * next one continues from there with `after`, in command order, so it
   * moves past commands already refused rather than checking them again.
   */
  static async keepNewestPlan(
    db: HistoryDb = getHistoryDb(),
    options: { after?: string; max?: number; examine?: number } = {}
  ): Promise<KeepNewestPlan> {
    const max = options.max ?? KEEP_NEWEST_PLAN_MAX;
    const examine = options.examine ?? KEEP_NEWEST_EXAMINE_MAX;
    const excluded = { sameSecond: { commands: 0, copies: 0 }, overmatch: { commands: 0, copies: 0 } };
    const exclude = (why: keyof typeof excluded, older: number) => {
      excluded[why].commands += 1;
      excluded[why].copies += older;
    };
    const plan: KeepNewestPlan["plan"] = [];
    // Scope checks made, accepted or not: refused ones (a case variant the
    // cheap check cannot see) cost as much as accepted ones.
    let checked = 0;
    let examined = 0;
    // The last command dealt with, in command order: where the next preview
    // picks up, so a run of refused commands is passed once, not re-checked
    // by every preview.
    let cursor: string | null = options.after ?? null;
    let stopped = false;

    pages: for (;;) {
      const page = this.repeatedPage(db, cursor, Math.min(KEEP_NEWEST_PAGE, examine - examined));
      if (page.length === 0) break;
      for (const g of page) {
        if (examined >= examine) {
          stopped = true;
          break pages;
        }
        if (g.separable && !g.extended && checked >= max) {
          stopped = true;
          break pages;
        }
        examined += 1;
        if (!g.separable) exclude("sameSecond", g.older);
        else if (g.extended) exclude("overmatch", g.older);
        else {
          checked += 1;
          const newest = BigInt(g.newest);
          const scope = await ExactDelete.scope(g.command, db, newest);
          if (scope.overmatches > 0) exclude("overmatch", g.older);
          else
            plan.push({
              command: g.command,
              newest: g.newest,
              older: scope.matched,
              olderCopies: await ExactDelete.olderCopies(g.command, newest, db),
            });
        }
        cursor = g.command;
      }
      if (examined >= examine) {
        stopped = this.repeatedAfter(db, cursor) > 0;
        break;
      }
    }

    const unchecked = stopped ? this.repeatedAfter(db, cursor) : 0;
    return {
      plan,
      commands: plan.length,
      removable: plan.reduce((n, p) => n + p.older, 0),
      excluded,
      next: unchecked > 0 ? cursor : null,
      unchecked,
    };
  }

  /**
   * The next `limit` repeated commands after `after`, in command order, with
   * the two checks an index answers: whether the newest copy has its second
   * to itself, and whether a longer command extends this one byte for byte
   * before it. Limited inside the grouping, so the correlated checks run for
   * this page only, never the whole history.
   */
  private static repeatedPage(
    db: HistoryDb,
    after: string | null,
    limit: number
  ): Array<{ command: string; newest: string; older: number; separable: number; extended: number }> {
    if (limit <= 0) return [];
    return db.all(sql`
      select d.command as command, cast(d.newest as text) as newest, d.copies - 1 as older,
        (select count(*) from history s
          where s.command = d.command and s.deleted_at is null
            and s.timestamp >= d.newest - d.newest % 1000000000) = 1 as separable,
        exists (select 1 from history ext
          where ext.command > d.command and ext.command < d.command || cast(x'ff' as text)
            and ext.deleted_at is null and ext.timestamp < d.newest) as extended
      from (
        select command, max(timestamp) as newest, count(*) as copies
        from history where deleted_at is null ${after === null ? sql`` : sql`and command > ${after}`}
        group by command having count(*) > 1
        order by command
        limit ${limit}
      ) d
      order by d.command
    `);
  }

  /** How many repeated commands come after `after` in command order. */
  private static repeatedAfter(db: HistoryDb, after: string | null): number {
    const [row] = db.all<{ n: number }>(sql`
      select count(*) as n from (
        select 1 from history where deleted_at is null ${after === null ? sql`` : sql`and command > ${after}`}
        group by command having count(*) > 1
      )
    `);
    return row?.n ?? 0;
  }

  /** A few examples of what a category holds, so a purge can be inspected. */
  static async sampleOf(categoryId: string, limit = 8, db: HistoryDb = getHistoryDb()): Promise<string[]> {
    const category = this.category(categoryId, db);

    const rows = await db
      .selectDistinct({ command: clientHistory.command })
      .from(clientHistory)
      .where(and(this.liveOnly(), sql.raw(category.predicate)))
      .limit(limit);
    return rows.map((r) => r.command);
  }

  /**
   * Near-duplicate clusters at a similarity threshold.
   *
   * Distinct commands only: exact repeats are already handled by dedup, and
   * feeding them in would just produce clusters of identical text.
   */
  static async nearDuplicates(
    threshold: number,
    sampleSize = 10
  ): Promise<{
    threshold: number;
    clusters: number;
    removable: number;
    sample: Array<{ keep: string; remove: string[]; worst: number }>;
  }> {
    const rows = await getHistoryDb()
      .selectDistinct({ command: clientHistory.command })
      .from(clientHistory)
      .where(this.liveOnly());

    const clusters = clusterNearDuplicates(
      rows.map((r) => r.command),
      threshold
    );

    return {
      threshold,
      clusters: clusters.length,
      removable: clusters.reduce((n, c) => n + c.remove.length, 0),
      // Loosest matches first: those are the ones worth eyeballing before
      // accepting a threshold, because they are what it only just admitted.
      sample: [...clusters]
        .sort((a, b) => a.worst - b.worst)
        .slice(0, sampleSize)
        .map((c) => ({ keep: c.keep, remove: c.remove.slice(0, 3), worst: c.worst })),
    };
  }

  /** Every command a near-duplicate purge would remove, keeping one per cluster. */
  static async nearDuplicateRemovals(threshold: number, limit = 500): Promise<string[]> {
    const rows = await getHistoryDb()
      .selectDistinct({ command: clientHistory.command })
      .from(clientHistory)
      .where(this.liveOnly());

    return clusterNearDuplicates(rows.map((r) => r.command), threshold)
      .flatMap((c) => c.remove)
      .slice(0, limit);
  }

  /** Daily command counts for the trailing `days` window. */
  static async activity(days = 30): Promise<Array<{ day: string; count: number }>> {
    const cutoff = (Date.now() - days * 86_400_000) * 1_000_000; // ns
    return getHistoryDb()
      .select({
        day: sql<string>`date(${clientHistory.timestamp} / 1000000000, 'unixepoch', 'localtime')`,
        count: count(),
      })
      .from(clientHistory)
      // Upper-bounded too: a future-dated row (clock skew on another machine)
      // otherwise lands inside a window the UI labels "last 30 days".
      .where(
        and(
          this.liveOnly(),
          sql`${clientHistory.timestamp} >= ${cutoff}`,
          sql`${clientHistory.timestamp} <= ${Date.now() * 1_000_000}`
        )
      )
      .groupBy(sql`1`)
      .orderBy(sql`1`);
  }
}
