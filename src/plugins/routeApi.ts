import { Elysia, t, type Context } from "elysia";
import { UserStore } from "../stores/user-store";
import { SessionStore } from "../stores/session-store";
import { StatsStore } from "../stores/stats-store";
import { HistoryStore } from "../stores/history-store";
import { AtuinCli } from "../services/atuin-cli";
import { ExactDelete, MAX_COMMAND_BATCH } from "../services/exact-delete";
import { runExactBatch, type ExactBatchRequest } from "../services/exact-batch";
import { purgeJobs, type PurgeJobSpec, type PurgeJobState } from "../services/purge-jobs";
import type { SearchRule } from "../services/atuin-cli";
import { readClientMeta, historyAvailable, HistoryUnavailableError, readClientSession } from "../db/history";
import { AuditStore, redactCommand } from "../stores/audit-store";
import { SecretStore } from "../stores/secret-store";
import { SyncHealthStore } from "../stores/sync-health-store";
import { Doctor } from "../services/doctor";
import { binaryVersion, findAtuinBin, installAtuin } from "../services/atuin-binary";
import { latestAtuinRelease } from "../services/atuin-versions";
import { clientKeyId } from "../services/atuin-key";
import { compareVersions } from "../lib/semver";
import { envConfig } from "../env-config";
import { Account, actorOf, type Authentication } from "../services/account";
import { VerbPurge } from "../services/verb-purge";
import { ApiKeys, MAX_KEY_NAME } from "../services/api-keys";
import { MAX_DISPLAY_NAME, Profile } from "../services/profile";
import { sessionPlugin } from "./routeSession";
import { liveOidcLink, oidcStatus } from "./routeOidc";
import { OidcConfig } from "../services/oidc-config";
import { oidcClient } from "../services/oidc";
import { oidcFlows } from "../services/oidc-flows";
import { OidcLinkStore } from "../stores/oidc-link-store";
import { APP_VERSION } from "../version";
import { InsightsStore } from "../stores/insights-store";
import { insightsGuard, insightsQuerySchema, topCommandsQuerySchema } from "./insights-params";
import { historyFiltersBodySchema, historyFiltersSchema, toHistoryFilters, unknownFiltersMessage } from "./history-params";
import { measureOf, refuseCutoff } from "../lib/measures";
import { pruneByRule, pruneDuplicates, pruneVerbs } from "../services/prune-runs";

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

/** What a verb preview said each verb's bare half removes (its perVerb `bare`; 0 keeps them). */
const expectedBareSchema = t.Array(
  t.Object({
    verb: t.String({ minLength: 1 }),
    bare: t.Integer({ minimum: 0 }),
    // The preview's `bareCopies`; required when `bare` is not 0.
    bareCopies: t.Optional(t.String({ pattern: "^[0-9a-f]{64}$" })),
    // The preview's `joinedForms`: each separator form, its count and
    // copies. A form not listed is not deleted.
    joined: t.Optional(
      t.Array(
        t.Object({
          command: t.String({ minLength: 1 }),
          total: t.Integer({ minimum: 1 }),
          copies: t.String({ pattern: "^[0-9a-f]{64}$" }),
        }),
        { maxItems: 10_000 }
      )
    ),
  }),
  { maxItems: 50 }
);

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

/**
 * Refuses an API-key request to a key-management route (403), or returns
 * undefined to let a browser session or the setup token through.
 */
function notWithKey(auth: Authentication, set: Context["set"]): { message: string } | undefined {
  if (!auth.ok || auth.via !== "key") return undefined;
  set.status = 403;
  return {
    message: "API keys are managed from a signed-in browser or with the setup token, not with an API key.",
  };
}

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
  // who the owner now is (as the sync server names them), and this browser
  // is signed in as them.
  try {
    const cookie = await Account.completeSetup(request, body.username);
    if (cookie) set.headers["set-cookie"] = cookie;
  } catch (err) {
    // The client *is* logged in; only the dashboard's own database failed
    // (Doctor reports why). The owner is resolved from the sync server
    // later, and the token still works meanwhile.
    console.error("Could not record the dashboard owner:", err instanceof Error ? err.message : err);
  }
  return { success: true };
}

/**
 * A job's progress as Server-Sent Events: its state at once, then on every
 * change until it finishes, with a comment every 5 s so neither Bun's idle
 * timeout nor a proxy closes a quiet stream. The browser's EventSource
 * reconnects by itself after a dropped connection, and each connection
 * starts with the full state, so nothing is missed. Null when `id` is not
 * the current job.
 */
function jobEvents(id: string, request: Request): Response | null {
  if (purgeJobs.current()?.id !== id) return null;
  const encoder = new TextEncoder();
  let closed = false;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let unsubscribe: (() => void) | null = null;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const close = () => {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        unsubscribe?.();
        try {
          controller.close();
        } catch {
          // Already closed by the client.
        }
      };
      const write = (text: string) => {
        if (!closed) controller.enqueue(encoder.encode(text));
      };
      write("retry: 2000\n\n");
      unsubscribe = purgeJobs.subscribe(id, (state: PurgeJobState) => {
        write(`event: state\ndata: ${JSON.stringify(state)}\n\n`);
        if (state.status !== "running") close();
      });
      if (closed) return;
      heartbeat = setInterval(() => write(": keep-alive\n\n"), 5_000);
      request.signal.addEventListener("abort", close);
    },
    cancel() {
      closed = true;
      clearInterval(heartbeat);
      unsubscribe?.();
    },
  });
  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      // Nginx (Nginx Proxy Manager) buffers responses by default, which
      // would hold every event back until the stream ends.
      "x-accel-buffering": "no",
    },
  });
}

/**
 * Routes that write to atuin's history, sync it, or replace or log in its
 * binary. Each runs only with a writer slot from the purge job runner
 * (purgeJobs.acquireWriter), taken in the guard below before its handler and
 * released after its response: never alongside a purge job's deletes, and a
 * job does not start while one of them is still running. The pages disable
 * these buttons during a purge too; this is what holds for a stale page,
 * another tab or an API key.
 */
const ATUIN_WRITERS = new Set([
  "/api/setup/login",
  "/api/doctor/install-atuin",
  "/api/doctor/update-atuin",
  "/api/history/delete-exact",
  "/api/history/delete-batch",
  "/api/prune/execute",
  "/api/prune/execute-verbs",
  "/api/dedup",
  "/api/sync",
  "/api/secrets/delete",
]);

/** Each admitted writer's release, until its response is done. */
const writerSlots = new WeakMap<Request, () => void>();

/** Gives back `request`'s writer slot, if it holds one; safe to call twice. */
function releaseWriter(request: Request): void {
  writerSlots.get(request)?.();
  writerSlots.delete(request);
}

/** {@link runExactBatch} as a route's answer: its status on the response. */
async function answerBatch(set: Context["set"], batch: ExactBatchRequest) {
  const { status, body } = await runExactBatch(batch);
  if (status !== 200) set.status = status;
  return body;
}

export const apiPlugin = new Elysia({ prefix: "/api" })
  // Sign-in state, sign-in and sign-out: registered before the guard, so
  // outside it.
  .use(sessionPlugin)
  // Every other route behind a sign-in or the token. Loopback is not an
  // authorisation boundary: another local account can reach 127.0.0.1, and
  // these endpoints read command text containing credentials and delete
  // history on every synced machine.
  //
  // Resolved once per request and handed to every handler as `auth`, so a
  // mutating route records in the audit log who ran it (actorOf) without
  // authenticating again. The check itself is the onBeforeHandle below.
  .resolve(async ({ request, server }) => ({
    // The peer address is what lets the opt-in local mode tell a browser on
    // the host or LAN from one on the internet; see isAuthorised.
    auth: await Account.authenticate(request, server?.requestIP(request)?.address),
  }))
  .onBeforeHandle(({ auth, set }) => {
    if (auth.ok) {
      // Sliding session: a browser in use keeps being signed in. Token
      // clients (scripts) are left without a cookie they never asked for.
      if (auth.via === "session" && auth.renewal) set.headers["set-cookie"] = auth.renewal;
      return;
    }
    set.status = 401;
    return { message: "Unauthorised: sign in, or supply the dashboard token or an API key." };
  })
  // One writer at a time against atuin: see ATUIN_WRITERS.
  .onBeforeHandle(({ request, set }) => {
    // Trailing slashes off: the router takes /api/sync/ for /api/sync.
    const path = new URL(request.url).pathname.replace(/\/+$/, "");
    if (request.method !== "POST" || !ATUIN_WRITERS.has(path)) return;
    const release = purgeJobs.acquireWriter();
    if (release) {
      writerSlots.set(request, release);
      return;
    }
    const job = purgeJobs.current();
    set.status = 409;
    return {
      message: `A purge of ${job?.label ?? "the history"} is running. Wait for it to finish, or stop it on the Analysis page, then try again.`,
    };
  })
  .onAfterResponse(({ request }) => releaseWriter(request))
  // A machine without atuin set up is an expected deployment state (a fresh
  // container on first boot), not a server fault: report it as 503 with the
  // remedy rather than a stack trace.
  .onError(({ error, set, request }) => {
    // A handler that throws skips onAfterResponse: its writer slot is given
    // back here, or every later purge would wait for it forever.
    releaseWriter(request);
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
  // Installs the newest atuin release over the dashboard's own copy. The
  // version in the body is the one Doctor showed: anything else (a newer
  // release since, or a stale page) is refused rather than installed unseen.
  .post(
    "/doctor/update-atuin",
    async ({ body, set, auth }) => {
      const auditId = await AuditStore.begin({
        action: "atuin-update",
        profile: envConfig.PROFILE,
        actor: actorOf(auth),
        rule: { version: body.version },
      });
      const refuse = async (status: number, message: string) => {
        await AuditStore.complete(auditId, { succeeded: false, output: message });
        set.status = status;
        return { success: false, message };
      };

      const bin = await findAtuinBin();
      if (bin.source !== "managed") {
        return refuse(
          409,
          bin.source === "missing"
            ? "No atuin is installed yet: download it first."
            : `This atuin (${bin.source === "env" ? "ATUIN_BIN" : "PATH"}: ${bin.path}) is managed outside the dashboard; update it there.`
        );
      }
      const latest = await latestAtuinRelease();
      if (latest === null) return refuse(502, "Could not find the latest atuin release on GitHub.");
      if (latest !== body.version) {
        return refuse(409, `The latest release is ${latest}, not ${body.version}. Reload Doctor and try again.`);
      }
      const installed = await binaryVersion(bin.path);
      if (installed !== null && compareVersions(installed, latest) >= 0) {
        return refuse(409, `atuin ${installed} is already at or past ${latest}.`);
      }

      const steps: string[] = [];
      try {
        // `onlyIfOlder`: compared again inside the install queue, so an
        // install already running (the startup floor upgrade) that leaves a
        // binary at or past `latest` is not overwritten by this one.
        const result = await installAtuin(latest, (p) => steps.push(p.detail ? `${p.step}: ${p.detail}` : p.step), {
          onlyIfOlder: true,
        });
        if (!result.installed) {
          return refuse(409, `atuin ${result.version} is already at or past ${latest}.`);
        }
        // The cached "is it installed" probe described the old binary.
        AtuinCli.forgetInstalled();
        await AuditStore.complete(auditId, {
          succeeded: true,
          output: `Updated atuin ${installed ?? "unknown"} to ${result.version}.`,
        });
        return { success: true, ...result, steps };
      } catch (err) {
        const message = err instanceof Error ? err.message : "Update failed.";
        await AuditStore.complete(auditId, { succeeded: false, output: message });
        set.status = 502;
        return { success: false, message, steps };
      }
    },
    { body: t.Object({ version: t.String({ maxLength: 64 }) }) }
  )

  // ─── The atuin key ──────────────────────────────────────────────────────
  // Its public ID only: a hash that tells machines' keys apart, never the key.
  .get("/atuin-key", async () => ({ id: await clientKeyId() }))
  // The key itself, as BIP39 words: anyone holding it and the account's
  // password can read all synced history. A signed-in browser only, after the
  // owner's password again (Account.confirmPassword), every attempt audited.
  // Neither the words nor the password are logged or stored.
  .post(
    "/atuin-key/reveal",
    async ({ body, request, server, set, auth }) => {
      const auditId = await AuditStore.begin({
        action: "atuin-key-reveal",
        profile: envConfig.PROFILE,
        actor: actorOf(auth),
      });
      // The client's login as the password was checked against it. If it
      // changes before the words are read (an `atuin login` as someone else
      // meanwhile), the words would be the other account's key.
      const clientBefore = readClientSession();
      const confirmed = await Account.confirmPassword(
        request,
        server?.requestIP(request)?.address,
        auth,
        body.password
      );
      if (!confirmed.ok) {
        const refusal = {
          "not-browser": [403, "The atuin key can only be shown in a signed-in browser, not to a token or API key."],
          transport: [403, "Showing the key needs TLS here."],
          throttled: [429, "Too many wrong passwords. Try again later."],
          setup: [409, "This dashboard is not set up yet."],
          // 403, not 401: the request is signed in, and the UI reads any 401
          // as a lost sign-in (lib/http SESSION_LOST_EVENT).
          refused: [403, "The password is wrong, or the sync server could not check it."],
        } as const;
        const [status, message] = refusal[confirmed.reason];
        await AuditStore.complete(auditId, { succeeded: false, output: `Not shown: ${message}` });
        set.status = status;
        if (confirmed.reason === "throttled") set.headers["retry-after"] = String(confirmed.retryAfterS);
        return { message };
      }
      const words = await AtuinCli.keyWords();
      if (readClientSession() !== clientBefore) {
        await AuditStore.complete(auditId, { succeeded: false, output: "Not shown: the client's login changed during the check." });
        set.status = 409;
        set.headers["cache-control"] = "no-store";
        return { message: "The client's atuin login changed while checking. Try again." };
      }
      // The outcome only: the words never reach the audit log.
      await AuditStore.complete(auditId, {
        succeeded: words !== null,
        output: words ? "Key shown." : "atuin could not print the key.",
      });
      set.headers["cache-control"] = "no-store";
      if (!words) {
        set.status = 502;
        return { message: "atuin could not print the key. Is the client logged in?" };
      }
      return { words };
    },
    { body: t.Object({ password: t.String({ minLength: 1, maxLength: 1024 }) }) }
  )

  // ─── Client: history reads ──────────────────────────────────────────────
  .get("/client/overview", async () => await HistoryStore.overview())
  .get(
    "/history",
    async ({ query, set }) => {
      const parsed = toHistoryFilters(query);
      if (!parsed.ok) {
        set.status = 400;
        return { message: parsed.message };
      }
      return await HistoryStore.search({
        ...parsed.filters,
        sort: query.sort,
        limit: query.limit,
        offset: query.offset,
      });
    },
    {
      query: t.Composite([
        historyFiltersSchema,
        t.Object({
          sort: t.Optional(t.Union([t.Literal("time"), t.Literal("duration")])),
          limit: t.Optional(t.Numeric({ minimum: 1, maximum: 500 })),
          offset: t.Optional(t.Numeric({ minimum: 0 })),
        }),
      ]),
    }
  )
  // What a purge of History's filters would remove, and keep: atuin deletes
  // a command with every copy, so one with runs outside them stays whole.
  .post(
    "/history/filter-preview",
    ({ body, set }) => {
      const unknown = unknownFiltersMessage(body.filters);
      if (unknown) {
        set.status = 400;
        return { message: unknown };
      }
      const parsed = toHistoryFilters(body.filters);
      if (!parsed.ok) {
        set.status = 400;
        return { message: parsed.message };
      }
      // A filter this history.db would drop is refused here as by the purge,
      // so a preview never counts more than the purge would be allowed to.
      const unappliable = HistoryStore.filtersUnappliable(parsed.filters);
      if (unappliable) {
        set.status = 422;
        return { message: unappliable };
      }
      return HistoryStore.filterPreview(parsed.filters);
    },
    // Wrapped, as a purge job's are: unwrapped, a body sent as { filters }
    // lost its fields to Elysia's normalising and previewed the whole history.
    { body: t.Object({ filters: historyFiltersBodySchema }) }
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
    async ({ body, set, auth }) => {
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
        actor: actorOf(auth),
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
    async ({ body, set, auth }) => {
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
      // The category a purge round came from, when it came from one: its
      // per-copy rule (Agent-run: every copy an agent's) is checked again
      // right before each delete, since the listing can be stale by then.
      let everyCopy: string | undefined;
      let atuinAuthor: string | undefined;
      if (body.category !== undefined) {
        const category = HistoryStore.categories().find((c) => c.id === body.category);
        if (!category) {
          set.status = 404;
          return { message: `Unknown category: ${body.category}` };
        }
        everyCopy = category.copyPredicate;
        atuinAuthor = category.atuinAuthor;
      }
      // The counts the user confirmed, when the page sends them (History
      // does; the Analysis purges, which never show per-command counts, do
      // not). run() then skips a command whose scope moved since the preview,
      // so a copy synced in after it was shown is not deleted unseen.
      return await answerBatch(set, {
        actor: actorOf(auth),
        action: "delete-batch",
        rule: { mode: "exact", requested: body.commands.length, ...(body.category ? { category: body.category } : {}) },
        commands: body.commands,
        run: {
          ...(body.expected ? { expected: new Map(body.expected.map((e) => [e.command, e.total])) } : {}),
          ...(everyCopy !== undefined ? { everyCopy } : {}),
          ...(atuinAuthor !== undefined ? { atuinAuthor } : {}),
        },
      });
    },
    {
      body: t.Object({
        commands: t.Array(t.String({ minLength: 1 }), { minItems: 1, maxItems: MAX_COMMAND_BATCH }),
        expected: t.Optional(
          t.Array(t.Object({ command: t.String({ minLength: 1 }), total: t.Integer({ minimum: 0 }) }), {
            maxItems: MAX_COMMAND_BATCH,
          })
        ),
        /** The Analysis category the commands were listed from, if any. */
        category: t.Optional(t.String({ minLength: 1, maxLength: 64 })),
      }),
    }
  )
  .get("/history/analysis", async () => {
    const counts = await HistoryStore.categorise();
    const byId = new Map(counts.categories.map((c) => [c.id, c]));
    return {
      total: counts.total,
      remaining: counts.remaining,
      // The categories this history.db can show: Agent-run needs atuin's
      // author columns, and is absent without them.
      categories: HistoryStore.categories().map((c) => ({
        id: c.id,
        label: c.label,
        description: c.description,
        cost: c.cost,
        // Its own rule's rows (what its sample and purge reach); categories
        // overlap, and `overlap` is how many an earlier one also matches.
        count: byId.get(c.id)?.count ?? 0,
        overlap: byId.get(c.id)?.overlap ?? 0,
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
      const category = HistoryStore.categories().find((c) => c.id === params.id);
      if (!category) {
        set.status = 404;
        return { message: `Unknown category: ${params.id}` };
      }
      return { id: category.id, purge: category.purge };
    },
    { params: t.Object({ id: t.String({ minLength: 1 }) }) }
  )
  // ─── Purge jobs ─────────────────────────────────────────────────────────
  // Purges that delete commands one at a time run here, not in the page:
  // see services/purge-jobs.
  .post(
    "/jobs",
    ({ body, set, auth }) => {
      // History's filters, read as its list reads them.
      let spec: PurgeJobSpec;
      if (body.kind === "filter") {
        // A filter this API does not know is refused, never dropped: dropped,
        // the purge would reach everything the rest of the filters match.
        const unknown = unknownFiltersMessage(body.filters);
        if (unknown) {
          set.status = 400;
          return { message: unknown };
        }
        const parsed = toHistoryFilters(body.filters);
        if (!parsed.ok) {
          set.status = 400;
          return { message: parsed.message };
        }
        spec = { kind: "filter", filters: parsed.filters };
      } else spec = body;
      const started = purgeJobs.start(spec, actorOf(auth));
      if (!started.ok) {
        set.status = started.status;
        return { message: started.message, ...(started.current ? { job: started.current } : {}) };
      }
      set.status = 202;
      // Queued behind the running purge: it starts when that one ends.
      if ("queued" in started) return { queued: started.queued, position: started.position };
      return { job: started.job };
    },
    {
      body: t.Union([
        t.Object({ kind: t.Literal("category"), category: t.String({ minLength: 1, maxLength: 64 }) }),
        // As /history/near-duplicates: below 0.5 the clusters stop being duplicates.
        t.Object({ kind: t.Literal("near-duplicates"), threshold: t.Number({ minimum: 0.5, maximum: 1 }) }),
        // Each measure's own floor and ceiling are checked by start() (422).
        t.Object({
          kind: t.Literal("measure"),
          measure: t.Union([t.Literal("length"), t.Literal("chain")]),
          min: t.Integer({ minimum: 1 }),
        }),
        // The one-call purges, as /prune/execute, /prune/execute-verbs and
        // /dedup take them: queued behind a running purge, or run at once.
        t.Object({ kind: t.Literal("rule"), rule: ruleSchema }),
        t.Object({ kind: t.Literal("verbs"), ...verbListSchema.properties, expected: t.Optional(expectedBareSchema) }),
        t.Object({ kind: t.Literal("dedup"), expectedFingerprint: t.String({ minLength: 1 }) }),
        // What History's filters match (Cleanup's Custom tab, or History itself).
        t.Object({ kind: t.Literal("filter"), filters: historyFiltersBodySchema }),
      ]),
    }
  )
  // The running job, or the last to finish, so a reloaded page can attach;
  // with what is queued and what finished lately, for the queue panel.
  .get("/jobs/current", () => purgeJobs.overview())
  .get(
    "/jobs/:id/events",
    ({ params, request, set }) => {
      const stream = jobEvents(params.id, request);
      if (stream) return stream;
      set.status = 404;
      return { message: "No such purge job: it finished before the last restart, or another has started since." };
    },
    { params: t.Object({ id: t.String({ minLength: 1, maxLength: 64 }) }) }
  )
  .post(
    "/jobs/:id/cancel",
    ({ params, set }) => {
      const outcome = purgeJobs.cancel(params.id);
      if (outcome === "cancelling") return { cancelling: true };
      if (outcome === "removed") return { removed: true };
      set.status = 409;
      return { message: "That purge is not running or queued." };
    },
    { params: t.Object({ id: t.String({ minLength: 1, maxLength: 64 }) }) }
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
  // Analysis's slider purges (lib/measures): what a cut-off takes, before
  // the page offers to purge it.
  .get(
    "/history/measure/:measure",
    async ({ params, query, set }) => {
      const measure = measureOf(params.measure);
      if (!measure) {
        set.status = 404;
        return { message: `Unknown measure: ${params.measure}` };
      }
      const min = query.min ?? measure.initial;
      const refused = refuseCutoff(measure, min);
      if (refused) {
        set.status = 422;
        return { message: refused };
      }
      return await HistoryStore.measured(measure, min);
    },
    {
      params: t.Object({ measure: t.String({ minLength: 1, maxLength: 32 }) }),
      query: t.Object({ min: t.Optional(t.Numeric()) }),
    }
  )
  .get("/history/hosts", async () => await HistoryStore.byHost())
  .get("/history/verbs", async () => await HistoryStore.topVerbs(20))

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
    async ({ body, set, auth }) => {
      const answer = await pruneByRule(body as SearchRule, actorOf(auth));
      set.status = answer.status;
      return answer.body;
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
          perVerb.push(await VerbPurge.preview(verb));
        }
        return {
          perVerb,
          // Bare invocations included: VerbPurge removes them by exact match.
          total: perVerb.reduce((n, p) => n + p.total, 0),
          unique: perVerb.reduce((n, p) => n + p.unique, 0),
          bare: perVerb.reduce((n, p) => n + p.bare, 0),
          bareKept: perVerb.reduce((n, p) => n + p.bareKept, 0),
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
    async ({ body, set, auth }) => {
      const answer = await pruneVerbs(body.verbs, body.expected, actorOf(auth));
      set.status = answer.status;
      return answer.body;
    },
    {
      body: t.Object({
        ...verbListSchema.properties,
        // What the confirmed preview said each verb's bare half removes
        // (its perVerb `bare`; 0 keeps them).
        expected: t.Optional(expectedBareSchema),
      }),
    }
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
    async ({ body, set, auth }) => {
      const answer = await pruneDuplicates(body.expectedFingerprint, actorOf(auth));
      set.status = answer.status;
      return answer.body;
    },
    { body: t.Object({ expectedFingerprint: t.String({ minLength: 1 }) }) }
  )
  .get("/audit", async () => await AuditStore.recent(100))

  // ─── Owner profile ──────────────────────────────────────────────────────
  .get("/profile", async () => await Profile.get())
  .put(
    "/profile",
    async ({ body, set, auth }) => {
      const checked = Profile.check(body);
      if (!checked.ok) {
        set.status = 422;
        return { message: "The profile was not saved: check the marked fields.", errors: checked.errors };
      }
      const saved = await Profile.save(checked.value, auth);
      if (!saved.ok) {
        const refusal = {
          setup: [409, "There is no owner to save a profile for yet: finish setup first."],
          unresolved: [503, "The sync server could not confirm who owns this dashboard. Try again shortly."],
          revoked: [401, "Your sign-in ended before the profile was saved (the client changed accounts). Sign in again."],
        } as const;
        const [status, message] = refusal[saved.reason];
        set.status = status;
        if (saved.reason === "unresolved") set.headers["retry-after"] = "60";
        return { message };
      }
      return await Profile.get();
    },
    {
      // Coarse bounds only, so oversized input never reaches the checks;
      // Profile.check owns the real rules and their per-field messages.
      body: t.Object({
        displayName: t.String({ maxLength: MAX_DISPLAY_NAME * 8 }),
        email: t.String({ maxLength: 1024 }),
      }),
    }
  )

  // ─── Sign-in with OIDC ──────────────────────────────────────────────────
  // Linking starts at /auth/oidc/link (routeOidc), from a browser with the
  // atuin password. Status and unlinking are here, and like API keys not
  // for an API key: a leaked key must not change how the owner signs in.
  .get("/oidc", async ({ auth, set }) => {
    if (auth.ok && auth.via === "key") {
      set.status = 403;
      return { message: "Sign-in settings are for a signed-in browser or the setup token, not an API key." };
    }
    return await oidcStatus();
  })
  // The provider settings. Saved with OIDC on, they take the browser session
  // and the atuin password: pointing sign-in at another provider is a new
  // way in. Saved off, they take neither, so the setup token can always turn
  // OIDC off. Every save is audited, never with the secret.
  .put(
    "/oidc/settings",
    async ({ body, request, server, set, auth }) => {
      if (auth.ok && auth.via === "key") {
        set.status = 403;
        return { message: "Sign-in settings are for a signed-in browser or the setup token, not an API key." };
      }
      const input = {
        enabled: body.enabled,
        issuer: body.issuer,
        clientId: body.clientId,
        // Blank keeps the secret set now: the form never holds it.
        clientSecret: body.clientSecret ? body.clientSecret : null,
        buttonText: body.buttonText,
        publicUrl: body.publicUrl,
      };
      const problem = OidcConfig.problem(input);
      if (problem) {
        set.status = 400;
        return { message: problem };
      }
      const auditId = await AuditStore.begin({ action: "oidc-settings", profile: envConfig.PROFILE, actor: actorOf(auth) });
      if (input.enabled) {
        const confirmed = await Account.confirmPassword(
          request,
          server?.requestIP(request)?.address,
          auth,
          body.password ?? ""
        );
        if (!confirmed.ok) {
          const refusal = {
            "not-browser": [403, "Turn OIDC on or change its provider from a signed-in browser, not with a token or API key."],
            transport: [403, "This needs TLS here."],
            throttled: [429, "Too many wrong passwords. Try again later."],
            setup: [409, "This dashboard is not set up yet."],
            // 403, not 401: the request is signed in, and the UI reads any
            // 401 as a lost sign-in.
            refused: [403, "The password is wrong, or the sync server could not check it."],
          } as const;
          const [status, message] = refusal[confirmed.reason];
          await AuditStore.complete(auditId, { succeeded: false, output: `Not saved: ${message}` });
          set.status = status;
          if (confirmed.reason === "throttled") set.headers["retry-after"] = String(confirmed.retryAfterS);
          return { message };
        }
      }
      OidcConfig.save(input);
      // Discovery and keys belong to the provider saved before, and flows
      // under way were started with its settings.
      oidcClient.forget();
      oidcFlows.clear();
      await AuditStore.complete(auditId, {
        succeeded: true,
        output: input.enabled ? `OIDC on, at ${input.issuer.trim()}.` : "OIDC turned off.",
      });
      return await oidcStatus();
    },
    {
      body: t.Object({
        enabled: t.Boolean(),
        issuer: t.String({ maxLength: 2048 }),
        clientId: t.String({ maxLength: 512 }),
        clientSecret: t.Optional(t.String({ maxLength: 4096 })),
        buttonText: t.String({ maxLength: 256 }),
        publicUrl: t.String({ maxLength: 4096 }),
        password: t.Optional(t.String({ minLength: 1, maxLength: 1024 })),
      }),
    }
  )
  // OIDC only (password sign-in off), or the password back. Turning it on
  // takes a linked identity, the browser session and the atuin password.
  // Turning it off takes neither, so the setup token is a way back in when
  // the provider is down.
  .put(
    "/oidc/only",
    async ({ body, request, server, set, auth }) => {
      if (auth.ok && auth.via === "key") {
        set.status = 403;
        return { message: "Sign-in settings are for a signed-in browser or the setup token, not an API key." };
      }
      const link = liveOidcLink(await Account.owner());
      if (!link) {
        set.status = 409;
        return { message: "No identity is linked at the configured provider." };
      }
      const action = body.on ? "oidc-only-on" : "oidc-only-off";
      const auditId = await AuditStore.begin({ action, profile: envConfig.PROFILE, actor: actorOf(auth) });
      if (body.on) {
        const confirmed = await Account.confirmPassword(
          request,
          server?.requestIP(request)?.address,
          auth,
          body.password ?? ""
        );
        if (!confirmed.ok) {
          const refusal = {
            "not-browser": [403, "Turn password sign-in off from a signed-in browser, not with a token or API key."],
            transport: [403, "This needs TLS here."],
            throttled: [429, "Too many wrong passwords. Try again later."],
            setup: [409, "This dashboard is not set up yet."],
            // 403, not 401: the request is signed in, and the UI reads any
            // 401 as a lost sign-in.
            refused: [403, "The password is wrong, or the sync server could not check it."],
          } as const;
          const [status, message] = refusal[confirmed.reason];
          await AuditStore.complete(auditId, { succeeded: false, output: `Not changed: ${message}` });
          set.status = status;
          if (confirmed.reason === "throttled") set.headers["retry-after"] = String(confirmed.retryAfterS);
          return { message };
        }
      }
      // Read again after the password check: the link may have been
      // replaced or removed meanwhile, and the switch belongs to it alone.
      // The write checks the id once more.
      if (liveOidcLink(await Account.owner())?.id !== link.id || !OidcLinkStore.setOidcOnly(link.id, body.on)) {
        await AuditStore.complete(auditId, { succeeded: false, output: "Not changed: the link changed meanwhile." });
        set.status = 409;
        return { message: "The linked identity changed meanwhile. Reload and try again." };
      }
      await AuditStore.complete(auditId, {
        succeeded: true,
        output: body.on ? "Password sign-in turned off: OIDC only." : "Password sign-in turned back on.",
      });
      return { oidcOnly: body.on };
    },
    {
      body: t.Object({
        on: t.Boolean(),
        password: t.Optional(t.String({ minLength: 1, maxLength: 1024 })),
      }),
    }
  )
  .delete("/oidc/link", async ({ auth, set }) => {
    if (auth.ok && auth.via === "key") {
      set.status = 403;
      return { message: "Sign-in settings are for a signed-in browser or the setup token, not an API key." };
    }
    const auditId = await AuditStore.begin({ action: "oidc-unlink", profile: envConfig.PROFILE, actor: actorOf(auth) });
    // Never the last way in: unlinking removes its password switch too, so
    // the owner's atuin password signs in again.
    const removed = OidcLinkStore.unlink();
    await AuditStore.complete(auditId, {
      succeeded: removed,
      output: removed ? "Unlinked the OIDC identity." : "Nothing was linked.",
    });
    if (!removed) {
      set.status = 404;
      return { message: "No identity is linked." };
    }
    return { unlinked: true };
  })

  // ─── API keys ───────────────────────────────────────────────────────────
  // Managed only from a browser session or with the setup token. A key has
  // full access to everything else, but not to these: a leaked key must not
  // be able to mint more keys, list them, or revoke the owner's others to
  // hide among fewer.
  .get("/keys", ({ auth, set }) => notWithKey(auth, set) ?? ApiKeys.list())
  .post(
    "/keys",
    async ({ body, set, auth }) => {
      const refused = notWithKey(auth, set);
      if (refused) return refused;
      const name = body.name.trim();
      if (!name || [...name].length > MAX_KEY_NAME || /\p{Cc}/u.test(name)) {
        set.status = 422;
        return {
          message: `Name the key (at most ${MAX_KEY_NAME} characters), e.g. after the agent that will use it.`,
          errors: { name: `Use 1 to ${MAX_KEY_NAME} characters, no line breaks.` },
        };
      }
      const auditId = await AuditStore.begin({
        action: "api-key-create",
        profile: envConfig.PROFILE,
        actor: actorOf(auth),
        rule: { name },
      });
      const issued = await Account.issueKey(auth, name);
      if (!issued.ok) {
        const refusal = {
          setup: [409, "Finish setup first: a key made before there is an owner would stop working once there is one."],
          unresolved: [503, "The sync server could not confirm who owns this dashboard. Try again shortly."],
          revoked: [401, "Your sign-in ended before the key was made (the client changed accounts). Sign in again."],
        } as const;
        const [status, message] = refusal[issued.reason];
        await AuditStore.complete(auditId, { succeeded: false, output: `No key created: ${message}` });
        set.status = status;
        if (issued.reason === "unresolved") set.headers["retry-after"] = "60";
        return { message };
      }
      const created = issued.key;
      await AuditStore.complete(auditId, { succeeded: true, output: `Key ${created.id} (${created.prefix}…) created.` });
      // The one response that carries the key: keep it out of every cache.
      set.headers["cache-control"] = "no-store";
      set.status = 201;
      return created;
    },
    { body: t.Object({ name: t.String({ maxLength: MAX_KEY_NAME * 8 }) }) }
  )
  .delete(
    "/keys/:id",
    async ({ params, set, auth }) => {
      const refused = notWithKey(auth, set);
      if (refused) return refused;
      const auditId = await AuditStore.begin({
        action: "api-key-revoke",
        profile: envConfig.PROFILE,
        actor: actorOf(auth),
        rule: { id: params.id },
      });
      const revoked = ApiKeys.revoke(params.id);
      await AuditStore.complete(auditId, {
        succeeded: revoked !== undefined,
        output: revoked ? `Key ${revoked.id} "${revoked.name}" (${revoked.prefix}…) revoked.` : "No key with that id.",
      });
      if (!revoked) {
        set.status = 404;
        return { message: "No API key with that id." };
      }
      return revoked;
    },
    { params: t.Object({ id: t.Integer({ minimum: 1 }) }) }
  )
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
    async ({ body, set, auth }) => {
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
        actor: actorOf(auth),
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
