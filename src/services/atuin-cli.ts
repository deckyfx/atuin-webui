import { envConfig } from "../env-config";
import { mkdir } from "node:fs/promises";

/**
 * atuin settings the dashboard forwards to the CLI as environment overrides.
 *
 * atuin reads `ATUIN_<KEY>` variables over its config.toml (settings.rs:
 * `Environment::with_prefix("atuin")`), so ATUIN_SYNC_ADDRESS sets
 * `sync_address` for every command -- login and sync included. Without this
 * the dashboard's spawn environment, a deliberate whitelist, dropped it, and
 * a fresh container's client silently synced to atuin's public server
 * instead of the one named in its compose file.
 *
 * Only named settings pass: forwarding every ATUIN_* variable would also hand
 * the CLI the dashboard's own configuration (ATUIN_PROFILE, ATUIN_BIN, ...),
 * which atuin would try to parse as settings.
 */
export function atuinSettingOverrides(): Record<string, string> {
  const sync = envConfig.SYNC_ADDRESS?.trim();
  return sync ? { ATUIN_SYNC_ADDRESS: sync } : {};
}

/**
 * Points the CLI at the history.db the dashboard itself reads.
 *
 * Every delete is previewed and guarded against {@link envConfig.HISTORY_DB_PATH}
 * (ExactDelete.scope, the Secrets preview), but atuin opens its `db_path`
 * setting, which config.toml can move elsewhere (atuin v18.25.1,
 * crates/atuin/src/command/client.rs: `Sqlite::new(&settings.db_path, ...)`).
 * With the two apart, the guard would check one database while the CLI
 * searched, and deleted by id from, another. `ATUIN_DB_PATH` overrides
 * config.toml the same way ATUIN_SYNC_ADDRESS does. With the default config
 * it names the path atuin would have used anyway.
 *
 * Only for those guarded commands, not every invocation: `atuin sync` applies
 * what it downloads to `db_path` too (atuin v18.25.1 reads the environment
 * over config.toml), so pinning it would send synced history into this file
 * and report success while the database the user's shell reads stayed stale.
 * Commands that talk to the sync server opt out; see {@link RunOptions}.
 *
 * Unrelated to the dashboard's own ATUIN_DB_PATH (the sync server's database,
 * see envConfig.SERVER_DB_PATH): that is never forwarded, and this value is
 * set in the child's environment only.
 */
export function atuinPathPins(): Record<string, string> {
  return { ATUIN_DB_PATH: envConfig.HISTORY_DB_PATH };
}
import { resolveAtuinBin } from "./atuin-binary";

/**
 * The environment the binary runs with, short of its session id: only these
 * variables, so config.toml's `$VAR`s expand against them and nothing else.
 */
export function atuinChildEnv(options: RunOptions = {}): Record<string, string> {
  return {
    PATH: Bun.env.PATH ?? "/usr/bin:/bin",
    HOME: Bun.env.HOME ?? "",
    ATUIN_CONFIG_DIR: envConfig.CLIENT_CONFIG_DIR,
    XDG_DATA_HOME: envConfig.XDG_DATA_HOME,
    ...(options.configuredDb ? {} : atuinPathPins()),
    ...atuinSettingOverrides(),
  };
}

/** How one invocation of the binary is set up. */
interface RunOptions {
  /**
   * Use the `db_path` config.toml names instead of the dashboard's history.db
   * (see {@link atuinPathPins}). Opt-out rather than opt-in on purpose: a new
   * delete that forgot to ask for the pin would check one database and delete
   * from another, while a non-delete that forgot to opt out only reads or
   * writes the file the dashboard itself shows.
   */
  configuredDb?: boolean;
}

/** Matching strategy passed to `atuin search --search-mode`. */
export type SearchMode = "prefix" | "full-text" | "fuzzy" | "skim";

/**
 * Modes offered by the dashboard. "exact" is not an atuin mode: the CLI has
 * no whole-string matcher, so it is bridged here (prefix search, then filtered
 * in code). See {@link AtuinCli.previewExact}.
 */
export type UiSearchMode = SearchMode | "exact";

/** Scope passed to `atuin search --filter-mode`. */
export type FilterMode = "global" | "host" | "session" | "directory" | "workspace";

/** A batch-selection rule. The same rule drives preview and delete, so what
 *  the user confirms is exactly what gets removed. */
export interface SearchRule {
  query: string;
  searchMode?: SearchMode;
  filterMode?: FilterMode;
  /** Restrict to a working directory. */
  cwd?: string;
  /** Restrict to an exit code. */
  exit?: number;
  /**
   * `--author`, each value one flag: `$all-agent`, `$all-user` or a name.
   * atuin applies it to every search pass of a `--delete` too (verified
   * against v18.25.1), so it bounds what a delete can reach, not just what
   * a preview shows. A binary without the flag rejects it, so a caller
   * relying on it fails closed.
   */
  author?: string[];
  /** Natural-language dates, e.g. "30 days ago". */
  before?: string;
  after?: string;
  limit?: number;
}

export interface PreviewResult {
  /** Entries that will actually be deleted, duplicates included. */
  total: number;
  /** Distinct command strings among them. */
  unique: number;
  /** Distinct commands, capped, for display. */
  sample: string[];
}

export interface ExactPreview {
  /** Entries whose command equals the query exactly. */
  total: number;
  /** Distinct commands that merely *start with* the query and would be
   *  collateral damage if the prefix delete ran. Empty means exact is safe. */
  overmatches: string[];
}

export interface CommandResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  exitCode: number;
  /** False when stdout was cut short by the size cap or a read error. */
  stdoutComplete?: boolean;
  /**
   * True when `ok` only means "atuin found nothing to act on": a delete that
   * matched nothing is reported as success so a retry is safe, but it removed
   * nothing, and a caller counting rows must not count it.
   */
  nothingMatched?: boolean;
}

/**
 * Thin wrapper over the `atuin` binary.
 *
 * Every mutation the dashboard performs goes through here rather than through
 * SQL. The binary is the only correct implementation of record encryption,
 * per-record CEK wrapping and per-host `idx` sequencing -- writing rows
 * directly into history.db would neither sync nor survive a store rebuild.
 */
/**
 * How long any single `atuin` invocation may take.
 *
 * Generous: a first sync over a slow link is legitimately slow. The point is
 * to have a ceiling at all, not to be tight.
 */
const COMMAND_TIMEOUT_MS = 120_000;

/**
 * Caps on what a single invocation may return.
 *
 * A `--cmd-only --print0` listing of an entire history is legitimately large,
 * so stdout is generous; stderr carries messages, not data.
 */
const MAX_OUTPUT_BYTES = 32 * 1024 * 1024;
const MAX_STDERR_BYTES = 256 * 1024;

/**
 * Reads a stream up to `limit` bytes, then stops.
 *
 * Truncation is reported in-band so a caller parsing the output cannot mistake
 * a cut-short listing for a complete one — which for a preview would mean
 * showing fewer entries than a delete would remove.
 */
async function readCapped(
  stream: ReadableStream<Uint8Array>,
  limit: number
): Promise<{ text: string; complete: boolean }> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let complete = true;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (total + value.byteLength > limit) {
        complete = false;
        await reader.cancel();
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } catch {
    // A partial read is not a short answer; the caller must be able to tell.
    complete = false;
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return { text: new TextDecoder().decode(out), complete };
}

/** Client folders already known to exist, so each is created at most once. */
const ensuredDirs = new Set<string>();

/**
 * Creates the client's config and data folders when they are missing.
 *
 * atuin creates its data folder itself but not the folder that holds its
 * config.toml: it fails with "could not create config file ... No such file
 * or directory". The image ships both folders, but a bind-mounted state
 * directory starts empty (only a named volume is seeded from the image), so a
 * container whose state lived in a host folder could not log in at all.
 * Failures are left for atuin to report in its own words.
 */
export async function ensureClientDirs(): Promise<void> {
  for (const dir of [envConfig.CLIENT_CONFIG_DIR, envConfig.CLIENT_DATA_DIR]) {
    if (ensuredDirs.has(dir)) continue;
    try {
      await mkdir(dir, { recursive: true });
      ensuredDirs.add(dir);
    } catch {
      // atuin's own error names the path and the cause.
    }
  }
}

export class AtuinCli {
  /**
   * Environment that pins the binary to the configured profile.
   * See atuin crates/atuin-common/src/utils.rs: config_dir() reads
   * ATUIN_CONFIG_DIR, data_dir() reads XDG_DATA_HOME.
   */
  /** Lazily-generated session id, reused for the process lifetime. */
  private static sessionId?: string;

  /**
   * `atuin search` refuses to run without $ATUIN_SESSION, which a shell
   * normally exports during init. The dashboard is not a shell, so it mints
   * one id per process -- the value only groups commands by shell session and
   * does not affect global-scoped searches.
   */
  private static async session(): Promise<string> {
    if (!this.sessionId) {
      let out = "";
      try {
        const proc = Bun.spawn([await resolveAtuinBin(), "uuid"], { stdout: "pipe", stderr: "ignore" });
        // Exit status first: a non-zero run can still have written partial
        // output, and a truncated uuid is worse than the random fallback
        // because it looks like a real session id.
        const [text, code] = await Promise.all([
          new Response(proc.stdout).text(),
          proc.exited,
        ]);
        out = code === 0 ? text.trim() : "";
      } catch {
        // Binary missing: fall back so run() can report the real problem.
      }
      this.sessionId = out || crypto.randomUUID().replace(/-/g, "");
    }
    return this.sessionId;
  }

  private static async env(options: RunOptions): Promise<Record<string, string>> {
    await ensureClientDirs();
    return { ...atuinChildEnv(options), ATUIN_SESSION: await this.session() };
  }

  /**
   * Runs the binary and captures its output.
   *
   * Never throws: a missing binary is reported as a failed result, so a
   * dashboard shipped to a machine (or container) without atuin degrades to a
   * clear message instead of an opaque 500.
   */
  private static async run(args: string[], options: RunOptions = {}): Promise<CommandResult> {
    let proc;
    try {
      proc = Bun.spawn([await resolveAtuinBin(), ...args], {
        env: await this.env(options),
        stdout: "pipe",
        stderr: "pipe",
        stdin: "ignore",
      });
    } catch {
      return {
        ok: false,
        stdout: "",
        stderr:
          "The `atuin` binary was not found on PATH. Install atuin on this host " +
          "(or into the image) — the dashboard shells out to it for every mutation.",
        exitCode: 127,
      };
    }

    // Bounded. `atuin` can block indefinitely — a database lock held by the
    // daemon, a sync against an unreachable server — and this runs inside an
    // HTTP handler, so an unbounded wait ties up the request until the client
    // gives up with no explanation.
    // Tracked explicitly rather than read back from the process: `proc.killed`
    // is true for *any* exited process in Bun, not only one this timer stopped,
    // so testing it reported atuin's ordinary non-zero exits as timeouts — a
    // "did not finish within 120s" message returned in 21ms. Worse, it put
    // that text in stderr, which defeated the empty-stderr test that
    // distinguishes "matched nothing" from a real failure.
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill();
    }, COMMAND_TIMEOUT_MS);
    // stdout starts empty because a failed read reports what was read so far;
    // the other two are only read after a read that succeeded.
    let stdout = "";
    let stderr: string;
    // Whether stdout is the whole output. A preview that silently reports a
    // short count while the delete removes everything is exactly the
    // divergence the confirmation step exists to prevent.
    let stdoutComplete: boolean;
    let exitCode: number;
    try {
      // Bounded reads. A broad search returns the whole history — thousands of
      // commands — and `Response.text()` would materialise all of it. The
      // timeout caps how long a command runs, not how much it can produce.
      const [out, err] = await Promise.all([
        readCapped(proc.stdout, MAX_OUTPUT_BYTES),
        readCapped(proc.stderr, MAX_STDERR_BYTES),
      ]);
      stdout = out.text;
      stderr = err.text;
      stdoutComplete = out.complete;
      exitCode = await proc.exited;
    } catch (err) {
      // A failed read is reported as a failed command, not thrown: callers
      // treat a non-ok result as "this did not work", and letting a stream
      // error escape here would surface as an unhandled 500 instead.
      proc.kill();
      return {
        ok: false,
        stdout,
        stderr: err instanceof Error ? err.message : String(err),
        exitCode: -1,
      };
    } finally {
      clearTimeout(timer);
    }

    if (timedOut) {
      return {
        ok: false,
        stdout,
        stderr:
          stderr.trim() ||
          `atuin did not finish within ${COMMAND_TIMEOUT_MS / 1000}s and was stopped.`,
        exitCode,
      };
    }

    return { ok: exitCode === 0, stdout, stderr, exitCode, stdoutComplete };
  }

  /** Whether the binary is present. Cached for the process lifetime. */
  private static installed?: boolean;

  static async isInstalled(): Promise<boolean> {
    if (this.installed === undefined) {
      this.installed = (await this.run(["--version"])).ok;
    }
    return this.installed;
  }

  /**
   * Clears the cached probes after an install changes what is on disk. The
   * dedup flag probe too: a different binary may take different flags, and
   * a test that mocks the CLI's help would otherwise leave its answer cached
   * for every later dedup in the process.
   */
  static forgetInstalled(): void {
    this.installed = undefined;
    this.sessionId = undefined;
    this.dedupNeedsFlags = undefined;
  }

  /** Reported version string, or null when the binary is absent. */
  static async version(): Promise<string | null> {
    const res = await this.run(["--version"]);
    return res.ok ? res.stdout.trim().split("\n")[0] ?? null : null;
  }

  /**
   * Builds `atuin search` arguments for a rule.
   *
   * `extra` is spliced in before the positional query on purpose: atuin's
   * parser rejects flags that appear after the positional, so the query must
   * always be the final argument.
   */
  static searchArgs(rule: SearchRule, extra: string[]): string[] {
    const args: string[] = [
      "search",
      "--search-mode", rule.searchMode ?? "full-text",
      "--filter-mode", rule.filterMode ?? "global",
    ];
    if (rule.cwd) args.push("--cwd", rule.cwd);
    if (rule.exit !== undefined) args.push("--exit", String(rule.exit));
    for (const author of rule.author ?? []) args.push("--author", author);
    if (rule.before) args.push("--before", rule.before);
    if (rule.after) args.push("--after", rule.after);
    if (rule.limit !== undefined) args.push("--limit", String(rule.limit));
    args.push(...extra);

    // An empty query must never reach the CLI. `atuin search` with no
    // positional matches every entry, so dropping the argument turns "match
    // nothing" into "match everything" — 6,455 rows on the history this was
    // measured against — and deleteMatching would append deletion records for
    // all of them on every synced machine. Callers guard this today; the
    // primitive refuses so that remains true when a new caller appears.
    if (!rule.query) {
      throw new Error(
        "Refusing to build an atuin search with an empty query: it would match every entry."
      );
    }
    args.push(rule.query);
    return args;
  }

  /**
   * Distinguishes "no matches" from a real search failure.
   *
   * `atuin search` exits 1 when nothing matched, which is an answer rather
   * than an error. It writes to stderr only for genuine faults (a missing
   * $ATUIN_SESSION, an unreadable database), so an empty stderr with no output
   * means the query simply found nothing.
   *
   * The distinction has to be made carefully: silently turning a real failure
   * into "0 matches" would read as "this rule is safe" immediately before a
   * delete that would in fact match plenty.
   */
  /**
   * The "matched nothing" convention, in one place.
   *
   * Exit 1 specifically: that is the code atuin uses for an empty result.
   * Treating any non-zero exit this way would silently swallow a killed
   * process (SIGKILL, 137) or a missing binary (127) as "this rule is safe" —
   * immediately before a delete. Two copies of this test could drift apart,
   * and the preview and the delete must agree on what "nothing" means.
   */
  private static matchedNothing(res: CommandResult): boolean {
    return res.exitCode === 1 && !res.stderr.trim() && res.stdout.length === 0;
  }

  private static assertSearchOk(res: CommandResult): void {
    // A truncated listing cannot be previewed: the count would be short while
    // the delete still removes everything the query matches.
    if (res.stdoutComplete === false) {
      throw new Error(
        "atuin returned more output than this dashboard will read, so the " +
          "preview would understate what a delete removes. Narrow the query."
      );
    }
    if (res.ok || this.matchedNothing(res)) return;
    throw new Error(res.stderr.trim() || `atuin search failed (exit ${res.exitCode})`);
  }

  /**
   * Lists what {@link deleteMatching} would remove.
   *
   * Runs the identical query without `--delete`, plus `--include-duplicates`:
   * atuin deduplicates search output for display but `--delete` does not, so
   * without it the preview understates the damage (7,516 shown against 8,497
   * actually removed, on one real history). The count must be the number of
   * entries that will go; the sample is deduplicated only for readability.
   */
  static async previewDelete(rule: SearchRule): Promise<PreviewResult> {
    const res = await this.run(
      this.searchArgs(rule, ["--cmd-only", "--print0", "--include-duplicates"])
    );
    this.assertSearchOk(res);

    const matches = res.stdout.split("\0").filter((c) => c.length > 0);
    const unique = [...new Set(matches)];
    return { total: matches.length, unique: unique.length, sample: unique.slice(0, 200) };
  }

  /**
   * The history ids {@link deleteMatching} would remove, one per entry.
   *
   * The same query as {@link previewDelete}, printing atuin's `{uuid}` (the
   * `id` column of history.db) instead of the command. A command cannot say
   * which row it came from: atuin prints it trimmed (`--cmd-only` and
   * `{command}` alike, atuin v18.25.1 crates/atuin/src/command/client/history.rs,
   * `FormatKey for FmtHistory`), so `cmd` and `cmd ` print the same. `{uuid}`
   * exists from atuin v18.11.0; an older binary rejects the format string and
   * exits non-zero, which is thrown here as a failed search, so a caller
   * refuses rather than deleting unchecked.
   */
  static async previewDeleteIds(rule: SearchRule): Promise<string[]> {
    const res = await this.run(
      this.searchArgs(rule, ["--format", "{uuid}", "--print0", "--include-duplicates"])
    );
    this.assertSearchOk(res);
    return res.stdout.split("\0").filter((id) => id.length > 0);
  }

  /**
   * Appends deletion records for everything matching the rule.
   *
   * Carries `--include-duplicates` so the argument list matches the preview's
   * exactly. atuin deletes every matching entry either way, but a preview and
   * a delete that differ in their flags are one upstream change away from
   * differing in their results, and the whole confirm step rests on them
   * being the same query.
   */
  static async deleteMatching(rule: SearchRule): Promise<CommandResult> {
    const res = await this.run(this.searchArgs(rule, ["--delete", "--include-duplicates"]));
    // A delete that removed nothing because there was nothing to remove is a
    // success, not a failure to report to the user. Flagged, so a caller that
    // counted rows beforehand knows none of them went through this call.
    return this.matchedNothing(res) ? { ...res, ok: true, nothingMatched: true } : res;
  }

  /**
   * Preview for the bridged "exact" mode.
   *
   * atuin has no whole-string search, so this runs a prefix search and filters
   * the results in code. The filtering is honest about what it cannot do:
   * deletion still goes through a prefix query, so anything that merely starts
   * with the target would be swept up too. Those are returned as
   * `overmatches`, and {@link deleteExact} refuses while any exist.
   */
  static async previewExact(command: string): Promise<ExactPreview> {
    const res = await this.run(
      this.searchArgs(
        { query: command, searchMode: "prefix", filterMode: "global" },
        ["--cmd-only", "--print0", "--include-duplicates"]
      )
    );
    this.assertSearchOk(res);

    const matches = res.stdout.split("\0").filter((c) => c.length > 0);
    const total = matches.filter((c) => c === command).length;
    const overmatches = [...new Set(matches.filter((c) => c !== command))];
    return { total, overmatches };
  }

  /**
   * Deletes every entry whose command is exactly `command`.
   *
   * Refuses when a prefix delete would also remove longer commands, because
   * the CLI cannot express "this string and nothing longer" — running it
   * anyway would silently delete more than the caller asked for, across every
   * synced machine, with no undo.
   *
   * Note this removes *all* occurrences of the command, not one entry: atuin
   * deletes by query, and there is no delete-by-id.
   */
  static async deleteExact(
    command: string
  ): Promise<CommandResult & { refused?: ExactPreview }> {
    // Re-checked immediately before the delete rather than trusting an
    // earlier preview: the CLI cannot express "this string and nothing
    // longer", so the guard is a check-then-act. A command that arrives
    // between this check and the CLI exiting would still be swept up (atuin
    // re-runs its search after each deletion pass; see ExactDelete.run); the
    // window is well under a second, and the alternative is dropping
    // per-command delete entirely.
    const preview = await this.previewExact(command);
    if (preview.overmatches.length > 0) {
      return {
        ok: false,
        stdout: "",
        stderr:
          `Refusing: a prefix delete for this command would also remove ` +
          `${preview.overmatches.length} longer command(s). atuin cannot express an ` +
          `exact-only delete.`,
        exitCode: 1,
        refused: preview,
      };
    }
    return this.deleteMatching({
      query: command,
      searchMode: "prefix",
      filterMode: "global",
    });
  }

  /**
   * Rejects a verb that would build a meaningless rule.
   *
   * The query is `verb + " "`, so a blank verb yields a lone space: non-empty
   * enough to pass the query check, but a "commands starting with a space"
   * rule that nobody asked for.
   */
  private static normalisedVerb(verb: string): string {
    const trimmed = verb.trim();
    if (!trimmed) {
      throw new Error("Refusing to purge an empty query: it does not name a command.");
    }
    // Returned rather than validated in place: previewVerb and deleteVerb must
    // build the *same* query, and each trimming separately is how they drift.
    return trimmed;
  }

  /**
   * Previews `verb` invoked with arguments: the first half of a whole-verb
   * purge (services/verb-purge, which removes the bare verb separately).
   *
   * The query carries a trailing space on purpose. A bare "ls" prefix also
   * matches lsof and lsblk -- 135 entries of real history on one machine --
   * so purging a verb by its bare prefix silently deletes neighbours that
   * merely share an opening. "ls " cannot; it also cannot reach a bare `ls`,
   * which is why VerbPurge deletes that by exact match afterwards.
   */
  static async previewVerb(verb: string): Promise<PreviewResult & { verb: string }> {
    const name = this.normalisedVerb(verb);
    const preview = await this.previewDelete({
      query: `${name} `,
      searchMode: "prefix",
      filterMode: "global",
    });
    return { verb: name, ...preview };
  }

  /** Deletes everything invoking `verb` with arguments. See {@link previewVerb} on scope. */
  static async deleteVerb(verb: string): Promise<CommandResult> {
    const name = this.normalisedVerb(verb);
    return this.deleteMatching({
      query: `${name} `,
      searchMode: "prefix",
      filterMode: "global",
    });
  }

  /**
   * Whether this atuin requires the dedup selector flags.
   *
   * 18.23 made `--before` and `--dupkeep` mandatory; on 18.20 and earlier they
   * are not accepted at all. The dashboard can be pointed at either — a system
   * install, or whichever release it downloaded — so the shape is probed from
   * `--help` once rather than assumed from a version string, which would be a
   * second thing to keep in step with upstream.
   */
  private static dedupNeedsFlags?: boolean;

  private static async dedupWantsFlags(): Promise<boolean> {
    if (this.dedupNeedsFlags === undefined) {
      const help = await this.run(["history", "dedup", "--help"]);
      this.dedupNeedsFlags = help.stdout.includes("--dupkeep");
    }
    return this.dedupNeedsFlags;
  }

  /** Arguments selecting "every duplicate, keeping the most recent one". */
  private static async dedupArgs(extra: string[] = []): Promise<string[]> {
    const base = ["history", "dedup", ...extra];
    if (!(await this.dedupWantsFlags())) return base;
    // `--before now` is the whole history, and `--dupkeep 1` keeps one of each
    // group — the semantics the older bare command had, stated explicitly.
    return [...base, "--dupkeep", "1", "--before", "now"];
  }

  /** Test seam: the raw stdout of an invocation. */
  static async run0(args: string[]): Promise<string> {
    return (await this.run(args)).stdout;
  }

  /** Test seam: the dedup arguments this binary would receive. */
  static async dedupArgs0(): Promise<string[]> {
    return this.dedupArgs();
  }

  /** Resolves the dedup flag probe now, so a later {@link dedup} starts deleting at once. */
  static async prepareDedup(): Promise<void> {
    await this.dedupWantsFlags();
  }

  /** Deletes duplicate entries sharing command, cwd and hostname. */
  static async dedup(): Promise<CommandResult> {
    return this.run(await this.dedupArgs());
  }

  /**
   * What a dedup would remove, from atuin itself.
   *
   * Newer atuin has `--dry-run`, which is the same selection the delete makes
   * rather than a reimplementation of it in SQL. Returns null when the binary
   * is too old to offer it, so the caller can fall back rather than report a
   * count it did not get.
   */
  static async dedupDryRun(): Promise<number | null> {
    if (!(await this.dedupWantsFlags())) return null;
    const res = await this.run(await this.dedupArgs(["--dry-run"]));
    if (!res.ok) return null;
    return res.stdout.split("\n").filter((l) => l.trim().length > 0).length;
  }

  /** Deletes entries matching the client's configured exclusion filters. */
  static async prune(): Promise<CommandResult> {
    return this.run(["history", "prune"]);
  }

  /**
   * Pushes and pulls records with the sync server, into the history database
   * config.toml names: that is the one the user's shell reads back.
   */
  static async sync(): Promise<CommandResult> {
    return this.run(["sync"], { configuredDb: true });
  }

  static async status(): Promise<CommandResult> {
    return this.run(["status"], { configuredDb: true });
  }

  /**
   * The client's encryption key as its BIP39 words, from `atuin key`, or
   * null when atuin could not print it (no key yet, an unreadable file).
   *
   * The caller gates this (Account.confirmPassword) and must neither log nor
   * persist the answer. stdout is returned only when it has the shape of a
   * mnemonic, so an unexpected format (a base64 key, an error on stdout)
   * cannot reach the browser either.
   */
  /**
   * The client's key as atuin prints it with `--base64`, for its ID only;
   * null unless the whole output was read. Never logged or returned to a
   * client by the caller.
   */
  static async keyBase64(): Promise<string | null> {
    const res = await this.run(["key", "--base64"]);
    const text = res.stdout.trim();
    return res.ok && res.stdoutComplete !== false && text ? text : null;
  }

  static async keyWords(): Promise<string | null> {
    const res = await this.run(["key"]);
    const words = res.stdout.trim();
    // A truncated read could still be 12+ words of a 24-word phrase: only
    // complete output is a key.
    return res.ok && res.stdoutComplete !== false && /^[a-z]+(?: [a-z]+){11,23}$/.test(words) ? words : null;
  }

  /**
   * One-time bootstrap for a client that has never logged in.
   *
   * Both secrets go through argv, and are therefore briefly readable in
   * /proc by other users on the host. This is not preventable through the
   * CLI: `atuin login` reads the password with rpassword, which requires a
   * TTY and rejects a pipe; there is no --password-stdin; and pre-writing
   * data_dir/key does not help because login clears it before prompting.
   *
   * What bounds it instead: the dashboard binds loopback by default, this
   * endpoint refuses once a session exists, and neither value is persisted
   * by the dashboard. On a shared host, run `atuin login` by hand and skip
   * this flow.
   *
   * Nothing here is persisted by the dashboard: atuin stores the resulting
   * session token in meta.db and the key at data_dir/key.
   */
  static async login(params: {
    username: string;
    password: string;
    key: string;
  }): Promise<CommandResult> {
    return this.run([
      "login",
      "-u", params.username,
      "-p", params.password,
      "-k", params.key,
    ], { configuredDb: true });
  }
}
