import { Elysia, t, type Context } from "elysia";
import { UserStore } from "../stores/user-store";
import { SessionStore } from "../stores/session-store";
import { StatsStore } from "../stores/stats-store";
import { HistoryStore } from "../stores/history-store";
import { CATEGORIES } from "../lib/categories";
import { AtuinCli } from "../services/atuin-cli";
import { ExactDelete, MAX_COMMAND_BATCH } from "../services/exact-delete";
import type { SearchRule } from "../services/atuin-cli";
import { readClientMeta, historyAvailable, HistoryUnavailableError } from "../db/history";
import { AuditStore, redactCommand } from "../stores/audit-store";
import { SecretStore } from "../stores/secret-store";
import { SyncHealthStore } from "../stores/sync-health-store";
import { Doctor } from "../services/doctor";
import { installAtuin } from "../services/atuin-binary";
import { envConfig } from "../env-config";
import { Account } from "../services/account";
import { sessionPlugin } from "./routeSession";
import { APP_VERSION } from "../version";
import { InsightsStore } from "../stores/insights-store";
import { insightsGuard, insightsQuerySchema, topCommandsQuerySchema } from "./insights-params";

/** Body schema for a batch-selection rule. Mirrors {@link SearchRule}. */
/**
 * Verb lists for the purge routes.
 *
 * The pattern rejects whitespace-only entries at the boundary. `minLength: 1`
 * accepts " ", which the service then refuses — correctly, but as a 500, which
 * describes a bad request as a server fault.
 */
const verbListSchema = t.Object({
  verbs: t.Array(t.String({ minLength: 1, pattern: "\\S" }), {
    minItems: 1,
    maxItems: 50,
  }),
});

const ruleSchema = t.Object({
  query: t.String(),
  searchMode: t.Optional(
    t.Union([
      t.Literal("prefix"),
      t.Literal("full-text"),
      t.Literal("fuzzy"),
      t.Literal("skim"),
    ])
  ),
  filterMode: t.Optional(
    t.Union([
      t.Literal("global"),
      t.Literal("host"),
      t.Literal("session"),
      t.Literal("directory"),
      t.Literal("workspace"),
    ])
  ),
  cwd: t.Optional(t.String()),
  exit: t.Optional(t.Number()),
  before: t.Optional(t.String()),
  after: t.Optional(t.String()),
  limit: t.Optional(t.Number()),
});

/** An atuin history entry id: a UUID, hyphenated or not. */
const historyIdSchema = t.String({ minLength: 1, maxLength: 64, pattern: "^[A-Za-z0-9-]+$" });

/**
 * Opaque finding ids from /secrets/scan, which are history entry ids. At most
 * MAX_COMMAND_BATCH: each id costs full-table scans; see there.
 */
const secretIdsSchema = t.Array(historyIdSchema, { minItems: 1, maxItems: MAX_COMMAND_BATCH });

/** A setup login is running; see /setup/login. */
let setupInFlight = false;

/**
 * Logs the client in and records who now owns the dashboard. Runs only while
 * holding {@link setupInFlight}.
 */
async function finishSetup(
  body: { username: string; password: string; key: string },
  request: Request,
  set: Context["set"]
) {
  const res = await AtuinCli.login(body);
  if (!res.ok) {
    set.status = 400;
    return { message: res.stderr.trim() || "Login failed." };
  }
  // Credentials are deliberately not persisted here: atuin writes the
  // session token to meta.db and the key to data_dir/key. What is kept is
  // who the owner now is, and this browser is signed in as them.
  try {
    set.headers["set-cookie"] = Account.completeSetup(request, body.username);
  } catch (err) {
    // The client *is* logged in; only the dashboard's own database failed
    // (Doctor reports why). The owner is resolved from the sync server
    // later, and the token still works meanwhile.
    console.error("Could not record the dashboard owner:", err instanceof Error ? err.message : err);
  }
  return { success: true };
}

export const apiPlugin = new Elysia({ prefix: "/api" })
  // Sign-in state and sign-in: registered before the guard, so outside it.
  .use(sessionPlugin)
  // Every other route behind a sign-in or the token. Loopback is not an
  // authorisation boundary: another local account can reach 127.0.0.1, and
  // these endpoints read command text containing credentials and delete
  // history on every synced machine.
  .onBeforeHandle(async ({ request, set, server }) => {
    // The peer address is what lets the opt-in local mode tell a browser on
    // the host or LAN from one on the internet; see isAuthorised.
    const auth = await Account.authenticate(request, server?.requestIP(request)?.address);
    if (auth.ok) {
      // Sliding session: a browser in use keeps being signed in. Token
      // clients (scripts) are left without a cookie they never asked for.
      if (auth.via === "session" && auth.renewal) set.headers["set-cookie"] = auth.renewal;
      return;
    }
    set.status = 401;
    return { message: "Unauthorised: sign in, or supply the dashboard token." };
  })
  // A machine without atuin set up is an expected deployment state (a fresh
  // container on first boot), not a server fault: report it as 503 with the
  // remedy rather than a stack trace.
  .onError(({ error, set }) => {
    if (error instanceof HistoryUnavailableError) {
      set.status = 503;
      return { message: error.message, code: "HISTORY_UNAVAILABLE" };
    }
  })
  // ─── Client: setup / bootstrap ──────────────────────────────────────────
  .get("/setup/status", async () => {
    const meta = readClientMeta();
    const atuinInstalled = await AtuinCli.isInstalled();
    return {
      version: APP_VERSION,
      profile: envConfig.PROFILE,
      loggedIn: meta.loggedIn,
      hostId: meta.hostId,
      atuinInstalled,
      historyAvailable: historyAvailable(),
      // Without the binary there is nothing the setup form can do.
      needsSetup: !meta.loggedIn,
      blocked: !atuinInstalled,
    };
  })
  .post(
    "/setup/login",
    async ({ body, request, set }) => {
      // Refuse while already bootstrapped: leaving this open would let anyone
      // who can reach the dashboard re-point the client at another account.
      if (readClientMeta().loggedIn) {
        set.status = 409;
        return { message: "Client is already logged in." };
      }
      // One setup login at a time: two in flight could both pass the check
      // above, and the one finishing last would record its account as owner
      // while the client holds the other's session.
      if (setupInFlight) {
        set.status = 409;
        return { message: "A setup login is already in progress." };
      }
      setupInFlight = true;
      try {
        return await finishSetup(body, request, set);
      } finally {
        setupInFlight = false;
      }
    },
    {
      body: t.Object({
        username: t.String({ minLength: 1 }),
        password: t.String({ minLength: 1 }),
        key: t.String({ minLength: 1 }),
      }),
    }
  )

  .post("/session/logout", ({ request, set }) => {
    // Behind the guard like everything else; a browser whose session already
    // lapsed has nothing to sign out of, and its stale cookie is harmless.
    set.headers["set-cookie"] = Account.endSession(request);
    return { authenticated: false };
  })

  // ─── Environment self-check ─────────────────────────────────────────────
  .get("/doctor", async () => await Doctor.run())
  .post(
    "/doctor/install-atuin",
    async ({ body, set }) => {
      const steps: string[] = [];
      try {
        const result = await installAtuin(body?.version, (p) =>
          steps.push(p.detail ? `${p.step}: ${p.detail}` : p.step)
        );
        // The cached "is it installed" probe is now stale.
        AtuinCli.forgetInstalled();
        return { success: true, ...result, steps };
      } catch (err) {
        set.status = 502;
        return {
          success: false,
          message: err instanceof Error ? err.message : "Install failed.",
          steps,
        };
      }
    },
    { body: t.Optional(t.Object({ version: t.Optional(t.String()) })) }
  )

  // ─── Client: history reads ──────────────────────────────────────────────
  .get("/client/overview", async () => await HistoryStore.overview())
  .get(
    "/history",
    async ({ query }) =>
      await HistoryStore.search({
        search: query.search,
        hostname: query.hostname,
        exit: query.exit,
        session: query.session,
        cwdPrefix: query.cwd,
        from: query.from,
        to: query.to,
        author: query.author,
        sort: query.sort,
        limit: query.limit,
        offset: query.offset,
      }),
    {
      // t.Numeric coerces and *validates*: as t.String() these reached
      // Number() unchecked, so "abc" became NaN and silently changed the query.
      query: t.Object({
        search: t.Optional(t.String()),
        hostname: t.Optional(t.String()),
        exit: t.Optional(t.Numeric()),
        session: t.Optional(t.String({ maxLength: 128 })),
        cwd: t.Optional(t.String({ maxLength: 4096 })),
        // Whole epoch milliseconds; `to` is exclusive. Integer, not Numeric:
        // the store converts to nanoseconds by truncating, so `from=1.5`
        // would silently mean 1 and admit a row at 1.2ms. The maximum is the
        // last millisecond an int64 of nanoseconds holds (April 2262); past
        // it there is no timestamp to compare with.
        from: t.Optional(t.Integer({ minimum: 0, maximum: 9_223_372_036_854 })),
        to: t.Optional(t.Integer({ minimum: 0, maximum: 9_223_372_036_854 })),
        author: t.Optional(t.Union([t.Literal("human"), t.Literal("agent")])),
        sort: t.Optional(t.Union([t.Literal("time"), t.Literal("duration")])),
        limit: t.Optional(t.Numeric({ minimum: 1, maximum: 500 })),
        offset: t.Optional(t.Numeric({ minimum: 0 })),
      }),
    }
  )
  .post(
    "/history/preview-exact",
    async ({ body, set }) => {
      try {
        return await AtuinCli.previewExact(body.command);
      } catch (err) {
        set.status = 500;
        return { message: err instanceof Error ? err.message : "Preview failed." };
      }
    },
    { body: t.Object({ command: t.String({ minLength: 1 }) }) }
  )
  .post(
    "/history/delete-exact",
    async ({ body, set }) => {
      // Counted before the delete: `matchedCount` records how many entries
      // went, and 1 was the number of *commands* asked for, not the number of
      // rows removed.
      // No preview, no delete: proceeding would remove history whose scope was
      // never established, irreversibly and on every synced machine. Checked
      // before the audit row is opened so a refusal leaves no dangling entry.
      let matched: number;
      try {
        matched = (await AtuinCli.previewExact(body.command)).total;
      } catch (err) {
        set.status = 503;
        return {
          message: `Refusing to delete: could not preview the scope first. ${
            err instanceof Error ? err.message : ""
          }`.trim(),
        };
      }

      const auditId = await AuditStore.begin({
        action: "delete-exact",
        profile: envConfig.PROFILE,
        rule: { mode: "exact" },
        matchedCount: matched,
        sample: [body.command],
      });

      const res = await AtuinCli.deleteExact(body.command);
      await AuditStore.complete(auditId, {
        succeeded: res.ok,
        // Zero on any failure, not only a refusal: a delete that errored
        // removed nothing, and recording the previewed count would overstate it.
        // Likewise when atuin found nothing left to delete.
        matchedCount: res.ok && !res.nothingMatched ? matched : 0,
        output: (res.stdout || res.stderr).trim(),
      });

      if (!res.ok) {
        // A refusal is the caller asking for something atuin cannot express,
        // not a server fault.
        set.status = res.refused ? 409 : 500;
        return { message: res.stderr, overmatches: res.refused?.overmatches ?? [] };
      }
      return { success: true, output: res.stdout.trim() };
    },
    { body: t.Object({ command: t.String({ minLength: 1 }) }) }
  )
  .post(
    "/history/preview-batch",
    async ({ body, set }) => {
      try {
        // Sequential: concurrent `atuin` processes contend on one sqlite file.
        let total = 0;
        const perCommand: Array<{ command: string; total: number; overmatches: number }> = [];
        for (const command of body.commands) {
          const p = await AtuinCli.previewExact(command);
          total += p.total;
          perCommand.push({
            command,
            total: p.total,
            overmatches: p.overmatches.length,
          });
        }
        return { total, commands: body.commands.length, perCommand };
      } catch (err) {
        set.status = 503;
        return { message: err instanceof Error ? err.message : "Preview failed." };
      }
    },
    {
      body: t.Object({
        commands: t.Array(t.String({ minLength: 1 }), { minItems: 1, maxItems: MAX_COMMAND_BATCH }),
      }),
    }
  )
  .post(
    "/history/delete-batch",
    async ({ body, set }) => {
      // Counts, when sent, must cover every command: one left out would be
      // deleted at whatever size it has grown to, which is the very thing
      // sending them is meant to prevent.
      if (body.expected) {
        const counted = new Set(body.expected.map((e) => e.command));
        const uncounted = body.commands.filter((c) => !counted.has(c)).length;
        if (uncounted > 0) {
          set.status = 422;
          return {
            message: `${uncounted} of the commands have no previewed count. Preview again before deleting.`,
          };
        }
      }
      // Sequential rather than parallel: each delete appends to the record
      // store, and concurrent writers would contend on the same sqlite file.
      const auditId = await AuditStore.begin({
        action: "delete-batch",
        profile: envConfig.PROFILE,
        rule: { mode: "exact", requested: body.commands.length },
        sample: body.commands,
      });

      // Scope check, overmatch refusal and the CLI delete live in ExactDelete,
      // shared with the secret scanner so both run the same guard.
      // The counts the user confirmed, when the page sends them (History
      // does; the Analysis purges, which never show per-command counts, do
      // not). run() then skips a command whose scope moved since the preview,
      // so a copy synced in after it was shown is not deleted unseen.
      const { results, removedRows } = await ExactDelete.run(
        body.commands,
        body.expected ? { expected: new Map(body.expected.map((e) => [e.command, e.total])) } : {}
      );

      // `ok` with nothing removed is a command that was already gone: not a
      // refusal (deleting it again is a no-op), and not a deletion this
      // request made either, so it is counted apart from both.
      const refused = results.filter((r) => !r.ok);
      const alreadyGone = results.filter((r) => r.ok && r.removed === 0).length;
      const deleted = results.length - refused.length - alreadyGone;
      // A partial batch is "failed" on the status line, so the first line
      // says what did go: the deletions that completed before a failure are
      // in matchedCount, and the sample alone lists every command requested.
      await AuditStore.complete(auditId, {
        succeeded: refused.length === 0,
        matchedCount: removedRows,
        output: [
          `Deleted ${deleted} of ${body.commands.length} commands (${removedRows} entries)` +
            (alreadyGone > 0 ? `; ${alreadyGone} already gone.` : "."),
          ...refused.map((r) => `${r.command}: ${r.message}`),
        ].join("\n"),
      });

      // As /secrets/delete: atuin failed partway through at least one delete,
      // so some entries may be gone and the counts the caller confirmed no
      // longer describe history.db. Set on every answer, partial or not, so a
      // caller drops its confirmation and previews again rather than
      // resubmitting. The counts of what did complete are kept beside it.
      const uncertain = refused.some((r) => r.outcomeUnknown === true);
      const payload = {
        deleted,
        alreadyGone,
        removedRows,
        // Each with ExactDelete's own reason: an overmatch, a count atuin and
        // history.db disagree on, a scope that moved, or a failed CLI run.
        refused,
        outcomeUnknown: uncertain,
        total: body.commands.length,
      };
      // `results` always has an entry here: the body requires at least one
      // command, so the length test only obscured the real condition.
      if (refused.length === results.length) {
        // Every command was refused: a 2xx here reads as "done" to anything
        // checking the status line, which is how /dedup already behaves. A
        // batch that was all already gone is not that: there is nothing left
        // to do, so it answers 2xx with `deleted` 0. Not "nothing was
        // deleted" when atuin failed mid-run: that may be untrue.
        set.status = 500;
        const lead = uncertain
          ? "No delete completed, but atuin may have removed some entries."
          : "Nothing was deleted.";
        // One reason when one stands out; the per-command reasons are in
        // `refused` either way.
        const detail =
          refused.find((r) => r.outcomeUnknown)?.message ??
          (refused.length === 1
            ? (refused[0]?.message ?? "")
            : `None of the ${refused.length} commands could be deleted.`);
        return { ...payload, message: `${lead} ${detail}`.trim() };
      }
      return payload;
    },
    {
      body: t.Object({
        commands: t.Array(t.String({ minLength: 1 }), { minItems: 1, maxItems: MAX_COMMAND_BATCH }),
        expected: t.Optional(
          t.Array(t.Object({ command: t.String({ minLength: 1 }), total: t.Integer({ minimum: 0 }) }), {
            maxItems: MAX_COMMAND_BATCH,
          })
        ),
      }),
    }
  )
  .get("/history/analysis", async () => {
    const counts = await HistoryStore.categorise();
    const byId = new Map(counts.categories.map((c) => [c.id, c.count]));
    return {
      total: counts.total,
      remaining: counts.remaining,
      categories: CATEGORIES.map((c) => ({
        id: c.id,
        label: c.label,
        description: c.description,
        cost: c.cost,
        count: byId.get(c.id) ?? 0,
        // The UI needs to know whether a purge is even possible, and why not.
        purgeable: c.purge.kind !== "none",
        why: c.purge.kind === "none" ? c.purge.because : undefined,
        mechanism: c.purge.kind,
      })),
    };
  })
  .get(
    "/history/analysis/:id/sample",
    async ({ params, set }) => {
      try {
        return { sample: await HistoryStore.sampleOf(params.id, 8) };
      } catch (err) {
        set.status = 404;
        return { message: err instanceof Error ? err.message : "Unknown category." };
      }
    },
    { params: t.Object({ id: t.String({ minLength: 1 }) }) }
  )
  .get(
    "/history/analysis/:id/commands",
    async ({ params, query, set }) => {
      try {
        // Capped at what one delete-batch accepts, so a purge round never
        // fetches a batch the delete would then refuse.
        return await HistoryStore.commandsIn(params.id, query.limit ?? MAX_COMMAND_BATCH);
      } catch (err) {
        set.status = 404;
        return { message: err instanceof Error ? err.message : "Unknown category." };
      }
    },
    {
      params: t.Object({ id: t.String({ minLength: 1 }) }),
      query: t.Object({ limit: t.Optional(t.Integer({ minimum: 1, maximum: MAX_COMMAND_BATCH })) }),
    }
  )
  .get(
    "/history/analysis/:id/plan",
    async ({ params, set }) => {
      // The server owns what a category means. The client names one and gets
      // back the exact arguments to hand to the existing purge endpoints, so
      // the definition cannot drift between the count and the deletion.
      const category = CATEGORIES.find((c) => c.id === params.id);
      if (!category) {
        set.status = 404;
        return { message: `Unknown category: ${params.id}` };
      }
      return { id: category.id, purge: category.purge };
    },
    { params: t.Object({ id: t.String({ minLength: 1 }) }) }
  )
  .get(
    "/history/near-duplicates",
    async ({ query }) => await HistoryStore.nearDuplicates(query.threshold ?? 0.9),
    {
      query: t.Object({
        // 0.5 floor: below that the clusters stop being duplicates and start
        // being "commands that share a verb".
        threshold: t.Optional(t.Numeric({ minimum: 0.5, maximum: 1 })),
      }),
    }
  )
  .get(
    "/history/near-duplicates/commands",
    async ({ query }) => ({
      commands: await HistoryStore.nearDuplicateRemovals(query.threshold ?? 0.9, MAX_COMMAND_BATCH),
    }),
    { query: t.Object({ threshold: t.Optional(t.Numeric({ minimum: 0.5, maximum: 1 })) }) }
  )
  .get("/history/hosts", async () => await HistoryStore.byHost())
  .get("/history/verbs", async () => await HistoryStore.topVerbs(20))
  .get("/history/activity", async () => await HistoryStore.activity(30))

  // ─── Client: batch mutations ────────────────────────────────────────────
  .post(
    "/prune/preview",
    async ({ body, set }) => {
      try {
        return await AtuinCli.previewDelete(body as SearchRule);
      } catch (err) {
        set.status = 500;
        return { message: err instanceof Error ? err.message : "Preview failed." };
      }
    },
    { body: ruleSchema }
  )
  .post(
    "/prune/execute",
    async ({ body, set }) => {
      const rule = body as SearchRule;
      if (!rule.query.trim()) {
        // An empty query matches everything; require an explicit rule.
        set.status = 400;
        return { message: "Refusing to run a delete with an empty query." };
      }
      // Capture what is about to go: the deletion propagates to every synced
      // machine and the dashboard cannot undo it.
      let matched: { total: number; unique: number; sample: string[] };
      try {
        matched = await AtuinCli.previewDelete(rule);
      } catch (err) {
        // No preview, no delete: an irreversible deletion of unknown scope is
        // exactly what the preview exists to prevent.
        set.status = 503;
        return {
          message: `Refusing to delete: could not preview the scope first. ${
            err instanceof Error ? err.message : ""
          }`.trim(),
        };
      }

      const auditId = await AuditStore.begin({
        action: "delete",
        profile: envConfig.PROFILE,
        rule,
        matchedCount: matched.total,
        sample: matched.sample,
      });

      const res = await AtuinCli.deleteMatching(rule);
      await AuditStore.complete(auditId, {
        succeeded: res.ok,
        // Zero on failure: the row opened with the previewed count, and a
        // delete that errored removed nothing.
        matchedCount: res.ok ? matched.total : 0,
        output: (res.stdout || res.stderr).trim(),
      });

      if (!res.ok) {
        set.status = 500;
        return { message: res.stderr.trim() || "Delete failed." };
      }
      return { success: true, output: res.stdout.trim() };
    },
    { body: ruleSchema }
  )
  .post(
    "/prune/preview-verbs",
    async ({ body, set }) => {
      try {
        // Sequential, not Promise.all: concurrent `atuin` processes contend on
        // the same sqlite file and the losers exit non-zero.
        const perVerb = [];
        for (const verb of body.verbs) {
          perVerb.push(await AtuinCli.previewVerb(verb));
        }
        return {
          perVerb,
          total: perVerb.reduce((n, p) => n + p.total, 0),
          unique: perVerb.reduce((n, p) => n + p.unique, 0),
          bare: perVerb.reduce((n, p) => n + p.bare, 0),
          sample: perVerb.flatMap((p) => p.sample).slice(0, 200),
        };
      } catch (err) {
        set.status = 500;
        return { message: err instanceof Error ? err.message : "Preview failed." };
      }
    },
    { body: verbListSchema }
  )
  .post(
    "/prune/execute-verbs",
    async ({ body, set }) => {
      // Sequential: each delete appends to the record store, and concurrent
      // writers would contend on the same sqlite file.
      const auditId = await AuditStore.begin({
        action: "purge-verbs",
        profile: envConfig.PROFILE,
        rule: { verbs: body.verbs, mode: "verb-prefix" },
      });

      const results: Array<{ verb: string; ok: boolean; removed: number; message?: string }> = [];

      for (const verb of body.verbs) {
        let removed: number;
        try {
          removed = (await AtuinCli.previewVerb(verb)).total;
        } catch (err) {
          results.push({
            verb,
            ok: false,
            removed: 0,
            message: `Skipped: could not preview scope. ${
              err instanceof Error ? err.message : ""
            }`.trim(),
          });
          continue;
        }
        const res = await AtuinCli.deleteVerb(verb);
        results.push({
          verb,
          ok: res.ok,
          removed: res.ok ? removed : 0,
          message: res.ok ? undefined : (res.stderr || "").trim(),
        });
      }

      const removed = results.reduce((n, r) => n + r.removed, 0);
      await AuditStore.complete(auditId, {
        succeeded: results.every((r) => r.ok),
        matchedCount: removed,
        output: results.filter((r) => !r.ok).map((r) => `${r.verb}: ${r.message}`).join("\n"),
      });

      if (results.length > 0 && results.every((r) => !r.ok)) {
        // Consistent with /dedup and /history/delete-batch: nothing was
        // removed and every verb was refused, so the status line says so.
        set.status = 500;
      }
      return { removed, results };
    },
    { body: verbListSchema }
  )
  .get("/dedup/preview", async () => {
    const preview = await HistoryStore.duplicatePreview(20);
    // atuin's own dry-run when the binary offers one: it is the same selection
    // the delete makes, where the SQL figure is a reimplementation of it that
    // can drift as upstream changes what "duplicate" means. The SQL count is
    // kept as the fallback and for the fingerprint, which dry-run cannot give.
    const fromAtuin = await AtuinCli.dedupDryRun();
    return fromAtuin === null
      ? preview
      : { ...preview, removable: fromAtuin, countedBy: "atuin" as const };
  })
  .post(
    "/dedup",
    async ({ body, set }) => {
      // Revalidated against what the caller actually saw: history keeps
      // arriving, and dedup run against a newer database would delete entries
      // that were never previewed.
      const current = await HistoryStore.duplicatePreview(0);
      // Compared by fingerprint, not by count: a different duplicate set can
      // have the same removable total, and the count alone would wave through
      // a deletion of entries the user never previewed.
      if (body.expectedFingerprint !== current.fingerprint) {
        set.status = 409;
        return {
          message:
            "The duplicate set changed since it was previewed. Review the new scope and confirm again.",
          preview: current,
        };
      }

      const auditId = await AuditStore.begin({
        action: "dedup",
        profile: envConfig.PROFILE,
        matchedCount: current.removable,
      });
      const res = await AtuinCli.dedup();
      await AuditStore.complete(auditId, {
        succeeded: res.ok,
        output: (res.stdout || res.stderr).trim(),
      });
      if (!res.ok) {
        // A 2xx with success:false reads as "done" to anything that checks the
        // status line, including the browser helper.
        set.status = 500;
        return { message: (res.stderr || res.stdout).trim() || "Dedup failed." };
      }
      return { success: true, output: res.stdout.trim() };
    },
    { body: t.Object({ expectedFingerprint: t.String({ minLength: 1 }) }) }
  )
  .get("/audit", async () => await AuditStore.recent(100))
  .post("/sync", async ({ set }) => {
    const res = await AtuinCli.sync();
    if (!res.ok) {
      set.status = 502;
      return { message: (res.stderr || res.stdout).trim() || "Sync failed." };
    }
    return { success: true, output: res.stdout.trim() };
  })

  // ─── Sync-server admin (E2E-encrypted: counts only, never commands) ──────
  .get("/stats", async () => await StatsStore.getOverview())
  .get("/stats/hosts", async () => await StatsStore.getHostStats())
  .get("/stats/activity", async () => await StatsStore.getActivity())
  .get("/users", async () => await UserStore.findAll())
  .get(
    "/users/:id/delete-preview",
    async ({ params, set }) => {
      const preview = await UserStore.deletePreview(params.id);
      if (!preview) {
        set.status = 404;
        return { message: "User not found" };
      }
      return preview;
    },
    { params: t.Object({ id: t.Numeric() }) }
  )
  .delete(
    "/users/:id",
    async ({ params, body, set }) => {
      // No catch: "the scope moved" is a returned outcome, so anything thrown
      // is a genuine database failure, which must not be reported as a stale
      // preview that invites the operator to simply confirm again.
      const outcome = await UserStore.delete(params.id, body.expectedScope);
      if (outcome === "scope-changed") {
        set.status = 409;
        const fresh = await UserStore.deletePreview(params.id);
        return {
          message: "This account's data changed since it was previewed. Review and confirm again.",
          preview: fresh,
        };
      }
      if (outcome === "not-found") {
        set.status = 404;
        return { message: "User not found" };
      }
      return { success: true };
    },
    // t.Numeric rejects "12abc" and "" outright; parseInt accepted both.
    {
      params: t.Object({ id: t.Numeric() }),
      // Required. An optional scope is not a guard: omitting it skipped the
      // transaction-time recheck entirely and deleted the account, its
      // sessions and every synced record with nothing previewed. Callers
      // outside the UI must preview first too.
      body: t.Object({
        expectedScope: t.Object({
          sessions: t.Integer({ minimum: 0 }),
          records: t.Integer({ minimum: 0 }),
          // Required like the others: the delete removes these rows too, so
          // a confirmation that never saw their count is not a confirmation.
          legacyHistory: t.Integer({ minimum: 0 }),
        }),
      }),
    }
  )
  .get("/sessions", async () => await SessionStore.findAll())
  .delete(
    "/sessions/:id",
    async ({ params, set }) => {
      const revoked = await SessionStore.revoke(params.id);
      if (!revoked) {
        set.status = 404;
        return { message: "Session not found" };
      }
      return { success: true };
    },
    // t.Numeric rejects "12abc" and "" outright; parseInt accepted both.
    { params: t.Object({ id: t.Numeric() }) }
  )

  // ─── Insights (analytics) ───────────────────────────────────────────────
  // Read-only analytics over the client history, bucketed in the browser's
  // IANA zone (lib/zone-clock.ts explains why a zone and not an offset) and
  // optionally scoped to human- or agent-authored commands.
  .get("/insights/authors", () => InsightsStore.authorSplit())
  .get(
    "/insights/patterns",
    ({ query, set }) =>
      insightsGuard(query, set, (tz, author) => InsightsStore.timePatterns(tz, author)),
    { query: insightsQuerySchema }
  )
  .get(
    "/insights/failures",
    ({ query, set }) =>
      insightsGuard(query, set, (tz, author) => InsightsStore.failures(tz, author)),
    { query: insightsQuerySchema }
  )
  .get(
    "/insights/top-commands",
    ({ query, set }) =>
      // No zone in this one; the guard's UTC default is never read.
      insightsGuard({ author: query.author }, set, (_tz, author) =>
        InsightsStore.topCommands(author, query.limit ?? 20)
      ),
    { query: topCommandsQuerySchema }
  )
  // ─── /Insights (analytics) ──────────────────────────────────────────────

  // ─── History & cleanup ───────────────────────────────────────────────────
  .get(
    "/history/:id/context",
    async ({ params, query, set }) => {
      const context = await HistoryStore.context(params.id, query.n ?? 10);
      if (!context) {
        set.status = 404;
        return { message: "No live history entry with that id." };
      }
      return context;
    },
    {
      params: t.Object({ id: historyIdSchema }),
      // Integer: `n` becomes a LIMIT, and SQLite rejects `LIMIT 2.5` with a
      // datatype mismatch, which would surface as a 500 rather than a 422.
      query: t.Object({ n: t.Optional(t.Integer({ minimum: 1, maximum: 50 })) }),
    }
  )
  // The scanner's responses carry masked text and opaque ids only; the raw
  // command, and so the credential, never leaves the server. See SecretStore.
  .get("/secrets/scan", async () => await SecretStore.scan())
  .post(
    "/secrets/preview",
    async ({ body }) => (await SecretStore.preview(body.ids)).preview,
    { body: t.Object({ ids: secretIdsSchema }) }
  )
  .post(
    "/secrets/delete",
    async ({ body, set }) => {
      // Recomputed with the same function the preview used, and refused when
      // it moved: history keeps arriving, and a command that gained entries
      // (or lost its last one) since the preview would otherwise be deleted
      // at a scope the user never saw.
      // The fingerprint binds the confirmation to *which* commands were
      // deletable at what count; matching totals alone let a swap between a
      // deletable and a blocked command through. See previewFingerprint.
      const { preview, deletable } = await SecretStore.preview(body.ids);
      if (
        preview.fingerprint !== body.expectedFingerprint ||
        preview.total !== body.expectedTotal ||
        preview.deletable !== body.expectedCommands
      ) {
        set.status = 409;
        return {
          message: "These commands changed since they were previewed. Review and confirm again.",
          preview,
        };
      }
      if (deletable.length === 0) {
        set.status = 400;
        return { message: "Nothing to delete: every selected command was refused or is gone." };
      }

      // The sample is the masked text the user confirmed against; AuditStore
      // redacts again on write. The raw commands are only ever handed to the
      // CLI.
      const auditId = await AuditStore.begin({
        action: "delete-secrets",
        profile: envConfig.PROFILE,
        rule: { mode: "exact", source: "secret-scan", requested: body.ids.length },
        matchedCount: preview.total,
        sample: deletable.map((d) => d.masked),
      });

      // The per-command counts just re-verified against the confirmed totals
      // go along as `expected`: run() re-reads each command's scope right
      // before its own delete and skips any that moved, which catches growth
      // while earlier commands in the batch were being deleted. What remains
      // is the window between that last read and the CLI's query; see
      // ExactDelete.run.
      const commands = deletable.map((d) => d.command);
      const { results, removedRows } = await ExactDelete.run(commands, {
        expected: new Map(deletable.map((d) => [d.command, d.matched])),
      });
      // Results name commands by their text; map them back to the masked form
      // before they reach the log or the response.
      const maskedOf = new Map(deletable.map((d) => [d.command, d.masked]));
      const refused = results
        .filter((r) => !r.ok)
        .map((r) => ({
          masked: maskedOf.get(r.command) ?? "",
          message: redactCommand(r.message ?? ""),
          // atuin failed mid-delete: some entries may be gone. See
          // ExactDeleteResult.outcomeUnknown.
          outcomeUnknown: r.outcomeUnknown === true,
        }));
      // As /history/delete-batch: a command already gone is neither refused
      // nor deleted by this request, and is counted apart from both.
      const alreadyGone = results.filter((r) => r.ok && r.removed === 0).length;
      const deleted = results.length - refused.length - alreadyGone;
      const uncertain = refused.some((r) => r.outcomeUnknown);
      const noneSucceeded = refused.length === results.length;

      // As /history/delete-batch: the first line says what a partial run did
      // remove, which a "failed" status alone would hide.
      await AuditStore.complete(auditId, {
        succeeded: refused.length === 0,
        matchedCount: removedRows,
        output: [
          `Deleted ${deleted} of ${commands.length} commands (${removedRows} entries)` +
            (alreadyGone > 0 ? `; ${alreadyGone} already gone.` : "."),
          ...refused.map((r) => `${r.masked}: ${r.message}`),
        ].join("\n"),
      });

      // Every command skipped because its scope moved between the check
      // above and its own final check: the same situation as the 409 above,
      // caught later, so it gets the same answer. The browser replaces its
      // confirmation only from a 409 carrying a fresh preview; a 500 here
      // left the stale one armed.
      if (noneSucceeded && results.every((r) => r.scopeChanged)) {
        set.status = 409;
        return {
          message: "These commands changed while being deleted. Nothing was removed; review and confirm again.",
          preview: (await SecretStore.preview(body.ids)).preview,
        };
      }
      // Consistent with /history/delete-batch: every command refused is a
      // failure on the status line, not a 2xx that reads as "done". Not
      // "nothing was deleted" when atuin failed mid-run: that may be untrue.
      // `outcomeUnknown` tells the browser to drop the confirmation it holds
      // (keeping the selection), since the scope it shows may no longer be
      // the one on disk: the next action is then a fresh preview, not a
      // resubmission of the old one. A known failure leaves it armed.
      if (noneSucceeded) {
        set.status = 500;
        const lead = uncertain
          ? "No delete completed, but atuin may have removed some entries."
          : "Nothing was deleted.";
        const detail = refused.find((r) => r.outcomeUnknown)?.message ?? refused[0]?.message ?? "";
        return {
          message: `${lead} ${detail}`.trim(),
          outcomeUnknown: uncertain,
          deleted,
          alreadyGone,
          removedRows,
          refused,
          total: commands.length,
        };
      }
      return { deleted, alreadyGone, removedRows, refused, total: commands.length };
    },
    {
      body: t.Object({
        ids: secretIdsSchema,
        expectedTotal: t.Integer({ minimum: 0 }),
        expectedCommands: t.Integer({ minimum: 0 }),
        expectedFingerprint: t.String({ minLength: 1, maxLength: 128 }),
      }),
    }
  )
  .get(
    "/sync-health",
    async ({ query }) => await SyncHealthStore.get(query.staleDays ?? 30),
    // Whole days, as the UI's input allows: a fractional day made a
    // fractional millisecond cutoff, which BigInt() refuses with a RangeError.
    { query: t.Object({ staleDays: t.Optional(t.Integer({ minimum: 1, maximum: 3650 })) }) }
  );
// ─── History & cleanup (end) ───────────────────────────────────────────────
