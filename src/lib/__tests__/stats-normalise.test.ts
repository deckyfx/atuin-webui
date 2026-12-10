import { describe, expect, test } from "bun:test";
import {
  DEFAULT_STATS_SETTINGS,
  compareCodePoints,
  computeTopCommands,
  interestingCommand,
  isIgnored,
  parseStatsSettings,
  rustTrim,
  splitAtPipe,
  splitCommonPrefix,
  stripLeadingEnvVars,
  type StatsSettings,
} from "../stats-normalise";

/**
 * Most cases are upstream's own (crates/atuin-history/src/stats.rs tests), so
 * a drift from `atuin stats` shows up as a failure here rather than as two
 * dashboards disagreeing about what the user runs most.
 */

/** Upstream's `settings` fixture: defaults plus extra prefixes/subcommands. */
function settings(prefix: string[] = [], subcommands: string[] = []): StatsSettings {
  return {
    ...DEFAULT_STATS_SETTINGS,
    commonPrefix: [...DEFAULT_STATS_SETTINGS.commonPrefix, ...prefix],
    commonSubcommands: [...DEFAULT_STATS_SETTINGS.commonSubcommands, ...subcommands],
  };
}

describe("interestingCommand (defaults)", () => {
  test.each([
    ["cargo", "cargo"],
    ["cargo build foo bar", "cargo build"],
    ["sudo   cargo build foo bar", "cargo build"],
    ["sudo", "sudo"],
    ["sudo git commit -m x", "git commit"],
    ["ls -la", "ls"],
  ])("%p → %p", (input, expected) => {
    expect(interestingCommand(DEFAULT_STATS_SETTINGS, input)).toBe(expected);
  });
});

describe("splitCommonPrefix", () => {
  const s = settings(["sudo test"]);
  test.each<[string, [string, string] | null]>([
    ["echo hello", null],
    ["sudo echo hello", ["sudo", "echo hello"]],
    ["sudo test echo hello", ["sudo test", "echo hello"]],
    ["sudo test", ["sudo test", ""]],
    ["sudo test \t ", ["sudo test", ""]],
    ["sudo doas echo", ["sudo", "doas echo"]],
    // Upstream quirk, kept for parity: no word boundary.
    ["sudoedit file", ["sudo", "edit file"]],
  ])("%p", (input, expected) => {
    expect(splitCommonPrefix(s, input)).toEqual(expected);
  });
});

describe("interestingCommand with a spaced prefix", () => {
  const s = settings(["sudo test"]);
  test.each([
    ["sudo test", "sudo test"],
    ["sudo test  ", "sudo test"],
    ["sudo test foo bar", "foo"],
    ["sudo test    foo bar", "foo"],
    ["sudo test cargo build foo bar", "cargo build"],
    ["sudo", "sudo"],
    ["sudo foo", "foo"],
  ])("%p → %p", (input, expected) => {
    expect(interestingCommand(s, input)).toBe(expected);
  });
});

describe("interestingCommand with a spaced subcommand", () => {
  const s = settings([], ["cargo build"]);
  test.each([
    ["cargo build", "cargo build"],
    ["cargo build   ", "cargo build"],
    ["cargo build foo bar", "cargo build foo"],
    ["sudo cargo build foo bar", "cargo build foo"],
    ["cargo", "cargo"],
    ["cargo foo", "cargo foo"],
  ])("%p → %p", (input, expected) => {
    expect(interestingCommand(s, input)).toBe(expected);
  });
});

describe("splitAtPipe", () => {
  test.each<[string, string[]]>([
    ["fd | rg", ["fd ", " rg"]],
    ["kubectl | jq | rg", ["kubectl ", " jq ", " rg"]],
    ["foo | bar 'baz {} | quux' | xyzzy", ["foo ", " bar 'baz {} | quux' ", " xyzzy"]],
    ["foo | bar 'baz \"{}\" | quux' | xyzzy", ["foo ", " bar 'baz \"{}\" | quux' ", " xyzzy"]],
    ["foo | bar baz \\| quux", ["foo ", " bar baz \\| quux"]],
    ['git commit -m "🚀"', ['git commit -m "🚀"']],
    ["| sed 's/[0-9a-f]//g'", ["", " sed 's/[0-9a-f]//g'"]],
    ["  | sed 's/[0-9a-f]//g'", ["  ", " sed 's/[0-9a-f]//g'"]],
    ["make |& tee build.log", ["make ", " tee build.log"]],
    ["make |& tee log | wc -l", ["make ", " tee log ", " wc -l"]],
    ["a || b", ["a ", "", " b"]],
  ])("%p", (input, expected) => {
    expect(splitAtPipe(input)).toEqual(expected);
  });
});

describe("stripLeadingEnvVars", () => {
  test.each([
    ["FOO=bar BAZ=quux echo foo", "echo foo"],
    ["FOO='BAR=baz' echo foo", "echo foo"],
    ['FOO="BAR=baz" echo foo', "echo foo"],
    ["FOO='BAR=\"baz\"' echo foo \"BAR=quux\"", 'echo foo "BAR=quux"'],
    ["FOO='BAR=🚀' echo foo \"BAR=quux\" foo", 'echo foo "BAR=quux" foo'],
    ["FOO='bar' bar baz", "bar baz"],
    ["echo a=b", "echo a=b"],
  ])("%p → %p", (input, expected) => {
    expect(stripLeadingEnvVars(input)).toBe(expected);
  });
});

describe("isIgnored", () => {
  test("matches on the normalised program, past prefixes and env vars", () => {
    const s = { ...DEFAULT_STATS_SETTINGS, ignoredCommands: ["cd", "git status"] };
    expect(isIgnored(s, "cd foo")).toBe(true);
    expect(isIgnored(s, "  sudo cd /root")).toBe(true);
    expect(isIgnored(s, "FOO=1 git status -s")).toBe(true);
    expect(isIgnored(s, "git commit")).toBe(false);
  });
});

describe("Rust-compatible details", () => {
  test("U+0085 is trimmed as Rust's trim() does, so an ignored command stays ignored", () => {
    const s = { ...DEFAULT_STATS_SETTINGS, ignoredCommands: ["echo"] };
    expect(isIgnored(s, "\u0085echo hi")).toBe(true);
    // U+FEFF is not Rust whitespace, so it is not trimmed away.
    expect(isIgnored(s, "\uFEFFecho hi")).toBe(false);
  });

  test("rustTrim trims both ends by Rust's rules", () => {
    expect(rustTrim("\u0085 a b \u3000\u0085")).toBe("a b");
    expect(rustTrim("\uFEFFa\uFEFF")).toBe("\uFEFFa\uFEFF");
    expect(rustTrim("\u0085 \u2028")).toBe("");
  });

  test("rustTrim stays linear on a long inner run of spaces", () => {
    // A trailing-whitespace regex retries from every space of the run, so
    // 32k spaces took over a second; a scan from each end does not care.
    const input = (n: number) => "\u0085x" + " ".repeat(n) + "z";
    const big = input(32_000);
    expect(rustTrim(big)).toBe(big.slice(1));

    // Scaling, not a wall-clock budget: 8x the run may cost at most 16x the
    // time (a quadratic scan costs 64x). The fastest of several runs, so a
    // runner pause, which only ever adds time, cannot fail it, and a 1 ms
    // floor keeps timer resolution from deciding it.
    const fastest = (s: string) => {
      let best = Infinity;
      for (let i = 0; i < 5; i++) {
        const t0 = performance.now();
        rustTrim(s);
        best = Math.min(best, performance.now() - t0);
      }
      return best;
    };
    const small = fastest(input(4_000));
    expect(fastest(big)).toBeLessThan(16 * Math.max(small, 1));
  });

  test("ties order by code point, as Rust orders strings", () => {
    // Fullwidth g (U+FF47) is below U+1F680 by code point, above it in UTF-16.
    expect(compareCodePoints("\uFF47it", "\u{1F680}")).toBeLessThan(0);
    expect(compareCodePoints("a", "b")).toBeLessThan(0);
    expect(compareCodePoints("ab", "a")).toBeGreaterThan(0);
    const top = computeTopCommands(
      DEFAULT_STATS_SETTINGS,
      [
        { command: "\u{1F680}", count: 1 },
        { command: "\uFF47it", count: 1 },
      ],
      1
    ).top;
    expect(top.map((c) => c.command)).toEqual(["\uFF47it"]);
  });
});

describe("computeTopCommands", () => {
  test("normalises prefixes, keeps subcommands, and drops ignored", () => {
    const s = { ...DEFAULT_STATS_SETTINGS, ignoredCommands: ["cd"] };
    const result = computeTopCommands(
      s,
      [
        { command: "sudo git commit -m one", count: 2 },
        { command: "git commit -m two", count: 3 },
        { command: "git push", count: 1 },
        { command: "cd foo", count: 50 },
        { command: "ls | grep x", count: 4 },
      ],
      10
    );
    expect(result.total).toBe(10);
    expect(result.top).toEqual([
      { command: "git commit", count: 5 },
      // Each pipeline segment counts, so `ls | grep` adds to both.
      { command: "grep", count: 4 },
      { command: "ls", count: 4 },
      { command: "git push", count: 1 },
    ]);
  });

  test("env vars are stripped before counting (upstream ignored_env_vars)", () => {
    const r = computeTopCommands(DEFAULT_STATS_SETTINGS, [{ command: "FOO='BAR=🚀' echo foo", count: 1 }], 10);
    expect(r.top[0]?.command).toBe("echo");
  });

  test("ties rank by name (upstream ties_rank_by_name)", () => {
    const commands = ["make", "ls", "git", "cargo", "ls", "vim", "pwd", "cd", "rg", "fd"];
    const r = computeTopCommands(
      DEFAULT_STATS_SETTINGS,
      commands.map((command) => ({ command, count: 1 })),
      6
    );
    expect(r.top.map((t) => [t.command, t.count])).toEqual([
      ["ls", 2],
      ["cargo", 1],
      ["cd", 1],
      ["fd", 1],
      ["git", 1],
      ["make", 1],
    ]);
  });

  test("the empty segment of || is not counted", () => {
    const r = computeTopCommands(DEFAULT_STATS_SETTINGS, [{ command: "a || b", count: 1 }], 10);
    expect(r.top.map((t) => t.command)).toEqual(["a", "b"]);
  });
});

describe("parseStatsSettings", () => {
  test("a missing file means atuin's defaults", () => {
    const r = parseStatsSettings(null);
    expect(r.source).toBe("defaults");
    expect(r.settings).toEqual(DEFAULT_STATS_SETTINGS);
  });

  test("a config without [stats] means the defaults", () => {
    expect(parseStatsSettings('sync_address = "https://x"\n').source).toBe("defaults");
  });

  test("keys are defaulted individually", () => {
    const r = parseStatsSettings('[stats]\nignored_commands = ["cd", "ls"]\n');
    expect(r.source).toBe("config");
    expect(r.settings.ignoredCommands).toEqual(["cd", "ls"]);
    expect(r.settings.commonPrefix).toEqual(DEFAULT_STATS_SETTINGS.commonPrefix);
    expect(r.settings.commonSubcommands).toEqual(DEFAULT_STATS_SETTINGS.commonSubcommands);
  });

  test("an explicit empty list overrides the default", () => {
    const r = parseStatsSettings("[stats]\ncommon_prefix = []\n");
    expect(r.settings.commonPrefix).toEqual([]);
    expect(interestingCommand(r.settings, "sudo git commit")).toBe("sudo");
  });

  test("a wrongly typed key falls back and is named", () => {
    const r = parseStatsSettings('[stats]\ncommon_prefix = "sudo"\n');
    expect(r.settings.commonPrefix).toEqual(DEFAULT_STATS_SETTINGS.commonPrefix);
    expect(r.invalidKeys).toEqual(["common_prefix"]);
    // Nothing from the file was applied, so it is not labelled as config.
    expect(r.source).toBe("defaults");
  });

  test("an empty [stats] table is the defaults; an empty list is still config", () => {
    expect(parseStatsSettings("[stats]\n").source).toBe("defaults");
    expect(parseStatsSettings("[stats]\ncommon_prefix = []\n").source).toBe("config");
  });

  test("a stats key that is not a table falls back and is named", () => {
    const r = parseStatsSettings('stats = "custom"\n');
    expect(r.settings).toEqual(DEFAULT_STATS_SETTINGS);
    expect(r.source).toBe("defaults");
    expect(r.invalidKeys).toEqual(["stats"]);
  });

  test("unparseable TOML falls back without throwing", () => {
    const r = parseStatsSettings("[stats\nnope");
    expect(r.source).toBe("defaults");
    expect(r.invalidKeys.length).toBe(1);
  });
});
