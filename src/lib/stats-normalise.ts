/**
 * Command normalisation, ported from `atuin stats`.
 *
 * Source: atuinsh/atuin `crates/atuin-history/src/stats.rs` (`interesting_command`,
 * `split_common_prefix`, `split_at_pipe`, `strip_leading_env_vars`, `is_ignored`,
 * `compute`) and the `[stats]` defaults in `crates/atuin-client/src/settings.rs`.
 *
 * Ported from atuin v18.27.0. Older clients count differently in places:
 *
 * - before v18.25.0, `make |& tee log` counts `&` rather than `tee`;
 * - before v18.27.0, commands with equal counts are in no defined order
 *   (`sort_unstable_by_key` on the count alone), so which of them survive the
 *   limit can differ from the name order used here. (v18.27.0 also rewrote the
 *   `common_subcommands` match; two equally long matches are the same string,
 *   so which of them wins changes nothing.)
 *
 * The dashboard's default ATUIN_VERSION (18.25.1) has the first difference
 * fixed but not the second -- and that binary only runs the dashboard's own
 * CLI work, not these counts, so it is not what a user's `atuin stats` is
 * compared with.
 *
 * The point of porting rather than approximating is that the dashboard's "most
 * run" list and the user's own `atuin stats` output should agree. Two quirks
 * are therefore kept on purpose, because upstream's tests pin them:
 *
 * - prefixes match on a plain `startsWith`, so with `sudo` configured,
 *   `sudoedit file` becomes `edit` (upstream case `partial_word`);
 * - a subcommand tool matches the same way, so `gitk` is "git" plus "k".
 *
 * Pure: no I/O. Reading config.toml is the caller's job, so this can be tested
 * without a filesystem.
 */

/** The `[stats]` section of the atuin client's config.toml. */
export interface StatsSettings {
  /** Stripped from the front before counting, e.g. `sudo`. */
  commonPrefix: readonly string[];
  /** Counted together with their next word, e.g. `git` → `git commit`. */
  commonSubcommands: readonly string[];
  /** Left out of the counts entirely. */
  ignoredCommands: readonly string[];
}

/** atuin's defaults, used for any key the config does not set. */
export const DEFAULT_STATS_SETTINGS: StatsSettings = {
  commonPrefix: ["sudo", "doas"],
  commonSubcommands: [
    "apt",
    "cargo",
    "composer",
    "dnf",
    "docker",
    "dotnet",
    "git",
    "go",
    "ip",
    "jj",
    "kubectl",
    "nix",
    "nmcli",
    "npm",
    "pecl",
    "pnpm",
    "podman",
    "port",
    "systemctl",
    "tmux",
    "yarn",
  ],
  ignoredCommands: [],
};

/** Where the settings in effect came from, so the UI can say so. */
export type StatsSettingsSource = "config" | "defaults";

/** The parsed settings plus which keys the config actually supplied. */
export interface ResolvedStatsSettings {
  settings: StatsSettings;
  source: StatsSettingsSource;
  /** Keys present but not a list of strings, and therefore ignored. */
  invalidKeys: string[];
}

/** One parsed TOML document, as Bun.TOML.parse returns it. */
type TomlTable = { [key: string]: TomlValue };
type TomlValue = string | number | boolean | Date | TomlValue[] | TomlTable;

function isTable(value: TomlValue | undefined): value is TomlTable {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof Date)
  );
}

function isStringList(value: TomlValue | undefined): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === "string");
}

/**
 * Resolves `[stats]` from a parsed config.toml.
 *
 * Per key, like serde's `#[serde(default = ...)]` upstream: an absent key
 * takes atuin's default, so a config that only sets `ignored_commands` keeps
 * the default prefixes and subcommands. A key of the wrong type also falls
 * back — atuin would refuse to start on it, and the dashboard showing
 * nothing at all is less useful than showing the defaults and naming the key.
 */
export function resolveStatsSettings(doc: TomlTable | null): ResolvedStatsSettings {
  const stats = doc ? doc["stats"] : undefined;
  if (!isTable(stats)) {
    // `stats = "custom"` parses, but is not the section it looks like: name
    // it, or the page reads exactly as it does for a config with no [stats].
    const invalidKeys = stats === undefined ? [] : ["stats"];
    return { settings: DEFAULT_STATS_SETTINGS, source: "defaults", invalidKeys };
  }

  const invalidKeys: string[] = [];
  // Counted so the label is honest: a [stats] table whose every key was
  // absent or rejected is atuin's defaults, whatever file it came from. An
  // explicit empty list is a valid override and counts.
  let applied = 0;
  const pick = (key: string, fallback: readonly string[]): readonly string[] => {
    const value = stats[key];
    if (value === undefined) return fallback;
    if (isStringList(value)) {
      applied += 1;
      return value;
    }
    invalidKeys.push(key);
    return fallback;
  };

  const settings: StatsSettings = {
    commonPrefix: pick("common_prefix", DEFAULT_STATS_SETTINGS.commonPrefix),
    commonSubcommands: pick("common_subcommands", DEFAULT_STATS_SETTINGS.commonSubcommands),
    ignoredCommands: pick("ignored_commands", DEFAULT_STATS_SETTINGS.ignoredCommands),
  };
  return { settings, source: applied > 0 ? "config" : "defaults", invalidKeys };
}

/**
 * Parses config.toml text and resolves `[stats]` from it.
 *
 * Unparseable TOML resolves to the defaults rather than throwing: the
 * dashboard is a reader of this file, not its validator, and a broken config
 * should not take a chart down with it.
 */
export function parseStatsSettings(text: string | null): ResolvedStatsSettings {
  if (text === null) return resolveStatsSettings(null);
  let doc: TomlTable;
  try {
    doc = Bun.TOML.parse(text) as TomlTable;
  } catch {
    return { ...resolveStatsSettings(null), invalidKeys: ["(config.toml did not parse)"] };
  }
  return resolveStatsSettings(doc);
}

/**
 * Rust's `str::trim` and `trim_start`: Unicode `White_Space`, which is not
 * what JS `trim()` strips. Rust includes U+0085 (NEL) and JS does not; JS
 * includes U+FEFF and Rust does not. Upstream trims the whole command, each
 * pipeline segment and a prefix's remainder this way, so a command starting
 * with U+0085 is ignored by `atuin stats` but would be counted here with
 * `trim()`. Everything else — the ASCII token scans — stays ASCII, as
 * upstream's does.
 */
const WHITE_SPACE = /^\p{White_Space}$/u;

/** True when JS `trim()` and Rust's `trim()` could differ on `s`. */
function trimMayDiffer(s: string): boolean {
  return s.includes("\u0085") || s.includes("\uFEFF");
}

/**
 * Index of the first non-whitespace unit, or `s.length`. Every White_Space
 * character is in the BMP, so one code unit at a time is exact: a surrogate
 * half is never whitespace.
 */
function leadingWhiteSpace(s: string): number {
  let i = 0;
  while (i < s.length && WHITE_SPACE.test(s[i]!)) i++;
  return i;
}

/** Rust's `str::trim`. */
export function rustTrim(s: string): string {
  // Nearly every command has neither character, and `trim()` is far cheaper
  // than a Unicode-property test over every distinct command.
  if (!trimMayDiffer(s)) return s.trim();
  // Scanned inward from each end rather than with `\p{White_Space}+$`: that
  // pattern retries from every space of an inner run, quadratic in its length.
  const start = leadingWhiteSpace(s);
  let end = s.length;
  while (end > start && WHITE_SPACE.test(s[end - 1]!)) end--;
  return s.slice(start, end);
}

/** Rust's `str::trim_start`. */
function rustTrimStart(s: string): string {
  return trimMayDiffer(s) ? s.slice(leadingWhiteSpace(s)) : s.trimStart();
}

/** Rust's `char::is_ascii_whitespace`: space, \t, \n, \x0C, \r — not \x0B. */
function isAsciiWhitespace(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\f" || ch === "\r";
}

function firstNonWhitespace(s: string): number | null {
  for (let i = 0; i < s.length; i++) {
    if (!isAsciiWhitespace(s[i]!)) return i;
  }
  return null;
}

function firstWhitespace(s: string): number {
  for (let i = 0; i < s.length; i++) {
    if (isAsciiWhitespace(s[i]!)) return i;
  }
  return s.length;
}

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
// Printable ASCII, tab and LF: one grapheme per char. CR is excluded because
// "\r\n" is a single grapheme. LF is included because multi-line commands
// (heredocs, pasted scripts) are a large share of real histories and would
// otherwise all take the slow path for no difference in result.
const SIMPLE_ASCII = /^[\t\n\x20-\x7e]*$/;

/** What a {@link walkGraphemes} visitor wants next. */
const NEXT = 0;
const SKIP_ONE = 1;
const STOP = 2;
type Step = typeof NEXT | typeof SKIP_ONE | typeof STOP;

/**
 * Visits a string's grapheme clusters in order.
 *
 * Upstream walks graphemes, not chars, so a backslash escapes a whole cluster.
 * Pure printable ASCII — nearly every shell command — has one grapheme per
 * char, so it is walked by plain index and the segmenter is skipped: that is
 * the slow path by an order of magnitude, and this runs over every distinct
 * command in the history. Other strings are segmented lazily, so a visitor
 * that stops at the first token never pays for segmenting a 40KB heredoc.
 *
 * The visitor sees a cluster's text only when it is a single code unit, and
 * "" otherwise: every character the parsers act on (quotes, `|`, `\`, `=`,
 * space, tab) is one unit, so a longer cluster can only be "something else".
 */
function walkGraphemes(s: string, visit: (index: number, ch: string) => Step): void {
  if (SIMPLE_ASCII.test(s)) {
    for (let i = 0; i < s.length; i++) {
      const step = visit(i, s[i]!);
      if (step === STOP) return;
      if (step === SKIP_ONE) i++;
    }
    return;
  }
  const it = segmenter.segment(s)[Symbol.iterator]();
  for (let n = it.next(); !n.done; n = it.next()) {
    const seg = n.value;
    const step = visit(seg.index, seg.segment.length === 1 ? seg.segment : "");
    if (step === STOP) return;
    if (step === SKIP_ONE) it.next();
  }
}

/**
 * Splits off the longest configured prefix.
 *
 * Returns the matched prefix and the remainder with leading whitespace
 * removed, or null when no prefix matches.
 */
export function splitCommonPrefix(
  settings: StatsSettings,
  command: string
): [prefix: string, remainder: string] | null {
  // Longest first, so `sudo test` wins over `sudo` when both are configured.
  // Stable sort keeps config order among equal lengths, as Rust's sort_by_key does.
  const prefixes = [...settings.commonPrefix].sort((a, b) => b.length - a.length);
  for (const p of prefixes) {
    if (command.startsWith(p)) {
      return [command.slice(0, p.length), rustTrimStart(command.slice(p.length))];
    }
  }
  return null;
}

/**
 * The program a command runs: past any common prefix, and with its next word
 * when the program is a configured subcommand tool.
 */
export function interestingCommand(settings: StatsSettings, command: string): string {
  const split = splitCommonPrefix(settings, command);
  if (split) {
    const [prefix, remainder] = split;
    // Nothing follows the prefix: the prefix is the command.
    if (remainder === "") return prefix;
    command = remainder;
  }

  // The longest matching subcommand tool. `max_by_key` upstream returns the
  // last of equal maxima; `>=` reproduces that.
  let sub: string | null = null;
  for (const p of settings.commonSubcommands) {
    if (command.startsWith(p) && (sub === null || p.length >= sub.length)) sub = p;
  }
  if (sub !== null) {
    if (sub.length === command.length) return command;
    const rest = command.slice(sub.length);
    const skip = firstNonWhitespace(rest) ?? 0;
    const end = sub.length + skip + firstWhitespace(command.slice(sub.length + skip));
    return command.slice(0, end);
  }

  return command.slice(0, firstWhitespace(command));
}

/**
 * Splits a pipeline at each unquoted `|`.
 *
 * `|&` (pipe stderr too) is one operator. `||` yields an empty segment between
 * its two bars, exactly as upstream does; callers decide what to do with it.
 */
export function splitAtPipe(command: string): string[] {
  const result: string[] = [];
  let quoted = false;
  let start = 0;
  // Index arithmetic rather than slicing: upstream compares
  // `command[start..current]` on every grapheme, which as a JS slice copies
  // the string each time — quadratic, and seconds on a 40KB heredoc.
  const operatorLen = (at: number) => (command.startsWith("|&", at) ? 2 : 1);
  // Upstream's `command[start..current] != "\""`: the segment so far is not
  // exactly that one quote character.
  const notJust = (q: string, current: number) => !(current - start === 1 && command[start] === q);

  walkGraphemes(command, (current, c) => {
    if ((c === '"' && notJust('"', current)) || (c === "'" && notJust("'", current))) {
      quoted = !quoted;
    } else if (c === "\\") {
      // Consumes the escaped grapheme, so `\|` is never a pipe.
      return SKIP_ONE;
    } else if (c === "|" && !quoted) {
      if (current > start && command[start] === "|") start += operatorLen(start);
      result.push(command.slice(start, current));
      start = current;
    }
    return NEXT;
  });
  if (command[start] === "|") start += operatorLen(start);
  result.push(command.slice(start));
  return result;
}

/** A command without its leading `FOO=bar` environment assignments. */
export function stripLeadingEnvVars(command: string): string {
  // Fast path, as upstream: no `=` means no assignment to strip.
  if (!command.includes("=")) return command;

  let inToken = false;
  let tokenStart = 0;
  let inSingle = false;
  let inDouble = false;
  let hasEquals = false;

  walkGraphemes(command, (i, g) => {
    if (!inToken) tokenStart = i;

    if (g === "\\") {
      // The escaped grapheme is skipped outright, as upstream's escape_next.
      inToken = true;
      return SKIP_ONE;
    } else if (g === "'" && !inDouble) {
      inSingle = !inSingle;
      inToken = true;
    } else if (g === '"' && !inSingle) {
      inDouble = !inDouble;
      inToken = true;
    } else if (g === "=" && !inSingle && !inDouble) {
      hasEquals = true;
      inToken = true;
    } else if ((g === " " || g === "\t") && !inSingle && !inDouble) {
      if (inToken) {
        // The first token without an `=` is the program: stop there.
        if (!hasEquals) return STOP;
        inToken = false;
        hasEquals = false;
      }
    } else {
      inToken = true;
    }
    return NEXT;
  });

  return rustTrim(command.slice(tokenStart));
}

/** Whether `ignored_commands` hides this command from the counts. */
export function isIgnored(settings: StatsSettings, command: string): boolean {
  if (settings.ignoredCommands.length === 0) return false;
  const program = interestingCommand(settings, stripLeadingEnvVars(rustTrim(command)));
  return settings.ignoredCommands.includes(program);
}

/** One normalised command and how many history entries counted toward it. */
export interface NormalisedCount {
  command: string;
  count: number;
}

/** What {@link computeTopCommands} returns. */
export interface TopCommands {
  /** History entries not ignored, i.e. what the counts are drawn from. */
  total: number;
  /** Distinct commands and pipeline segments, as `atuin stats` counts them. */
  unique: number;
  top: NormalisedCount[];
}

/**
 * Orders strings by Unicode code point, which is Rust's `str` order (UTF-8
 * byte order). Differs from `<` only past the BMP: a surrogate pair sorts
 * below U+E000–U+FFFF in UTF-16 but above them by code point.
 */
export function compareCodePoints(a: string, b: string): number {
  // Index advances together: equal code points so far mean equal widths.
  for (let i = 0; i < a.length && i < b.length; ) {
    const x = a.codePointAt(i)!;
    const y = b.codePointAt(i)!;
    if (x !== y) return x - y;
    i += x > 0xffff ? 2 : 1;
  }
  return a.length - b.length;
}

/**
 * The most-run commands, counted the way `atuin stats` counts them.
 *
 * Takes distinct commands with their run counts rather than one row per run:
 * the result is identical (every run of a command normalises the same way)
 * and the caller can GROUP BY in SQL instead of shipping every row.
 *
 * Each pipeline segment counts separately — `ls | grep x` adds one to `ls`
 * and one to `grep` — so the counts can sum to more than `total`; that is
 * upstream's definition, not a bug. One deliberate deviation: upstream also
 * counts the empty segment between the bars of `||`, which surfaces as a
 * blank "command" in its output. It is skipped here.
 */
export function computeTopCommands(
  settings: StatsSettings,
  commands: Iterable<{ command: string; count: number }>,
  limit: number
): TopCommands {
  const unique = new Set<string>();
  const counts = new Map<string, number>();
  let total = 0;

  for (const { command: raw, count } of commands) {
    if (isIgnored(settings, raw)) continue;
    // Legacy atuin kept leading spaces, so trim before anything else.
    const command = stripLeadingEnvVars(rustTrim(raw));
    total += count;
    unique.add(command);

    for (const segment of splitAtPipe(command)) {
      const part = rustTrim(segment);
      unique.add(part);
      const key = interestingCommand(settings, part);
      if (key === "") continue;
      counts.set(key, (counts.get(key) ?? 0) + count);
    }
  }

  // Ties by name, so the order is stable between loads (upstream does the
  // same from v18.27.0; earlier releases leave ties unordered). By code
  // point, as Rust orders strings (UTF-8 bytes): `<` compares UTF-16 units,
  // which put an emoji before `ｇit` and changed which of two tied commands
  // survived the limit.
  const top = [...counts]
    .map(([command, count]) => ({ command, count }))
    .sort((a, b) => b.count - a.count || compareCodePoints(a.command, b.command))
    .slice(0, limit);

  return { total, unique: unique.size, top };
}
