import { spyOn } from "bun:test";
import { sql } from "drizzle-orm";
import { AtuinCli, type SearchRule } from "../atuin-cli";
import { atuinPrefixPattern } from "../exact-delete";
import type { HistoryDb } from "../../stores/history-query";
import { agentPredicate } from "../../stores/insights-store";

/**
 * atuin's `--before` as v18.25.1 applies it: parsed to the second, the
 * fraction dropped (measured: `--before 12:00:00.500+00:00` leaves out a copy
 * at 12:00:00.200). In atuin's nanoseconds.
 */
export function atuinBeforeNs(before: string): bigint {
  const ms = Date.parse(before);
  if (Number.isNaN(ms)) throw new Error(`invalid before: ${before}`);
  return BigInt(Math.floor(ms / 1000)) * 1_000_000_000n;
}

/** The ids atuin's prefix search for `rule` reaches in `db`. */
function matches(db: HistoryDb, rule: SearchRule): string[] {
  const bound = rule.before === undefined ? sql`` : sql`and timestamp < ${atuinBeforeNs(rule.before)}`;
  // `--author '$all-agent'` as atuin applies it, which agentPredicate mirrors.
  const author = rule.author?.includes("$all-agent") ? sql`and ${sql.raw(agentPredicate("kind"))}` : sql``;
  return db
    .all<{ id: string }>(
      sql`select id from history where deleted_at is null
          and command like ${atuinPrefixPattern(rule.query)} ${bound} ${author}`
    )
    .map((r) => r.id);
}

/**
 * Replaces the atuin CLI with a model of it over a fixture history.db: prefix
 * searches with atuin's LIKE and `--before` semantics, and deletes that mark
 * the matched rows deleted, as atuin's soft delete does. Returns the spies, so
 * a test can count calls and must restore them.
 */
export function fakeAtuin(db: HistoryDb) {
  const deleteRule = (rule: SearchRule) => {
    const ids = matches(db, rule);
    for (const id of ids) db.run(sql`update history set deleted_at = 1 where id = ${id}`);
    return ids.length;
  };
  return [
    spyOn(AtuinCli, "previewDeleteIds").mockImplementation(async (rule) => matches(db, rule)),
    spyOn(AtuinCli, "deleteMatching").mockImplementation(async (rule) => {
      const n = deleteRule(rule);
      return { ok: true, stdout: "", stderr: "", exitCode: 0, ...(n === 0 ? { nothingMatched: true } : {}) };
    }),
    spyOn(AtuinCli, "previewVerb").mockImplementation(async (verb) => {
      const rows = db.all<{ command: string }>(
        sql`select command from history where deleted_at is null and command like ${atuinPrefixPattern(`${verb} `)}`
      );
      const unique = [...new Set(rows.map((r) => r.command))];
      return { verb, total: rows.length, unique: unique.length, sample: unique };
    }),
    spyOn(AtuinCli, "deleteVerb").mockImplementation(async (verb) => {
      deleteRule({ query: `${verb} `, searchMode: "prefix", filterMode: "global" });
      return { ok: true, stdout: "", stderr: "", exitCode: 0 };
    }),
  ];
}
