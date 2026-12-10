/**
 * Generates an entirely fictional atuin dataset for demos and screenshots.
 *
 *   bun scripts/demo/seed.ts <dir> [--atuin <path-to-atuin>]
 *
 * Writes, under `<dir>`:
 *
 * - `client/data/atuin/history.db` and `meta.db`: an atuin *client*, logged in
 *   (meta.db holds a `session` key), with ~90 days of history across three
 *   hosts. The directory ends in `/atuin` because env-config derives the CLI's
 *   XDG_DATA_HOME from it.
 * - `client/config/atuin/config.toml`: points sync at an unroutable loopback
 *   port, so nothing the demo does can reach a real sync server.
 * - `server/atuin.db`: an atuin *sync server* database with three users, their
 *   sessions and record-store rows over the same period.
 *
 * Nothing here reads real history. Every host, user, path, token and "secret"
 * is invented; the secret-looking strings are deliberately obvious fakes
 * (`demo_XXXX…`) so the cleanup pages have something to find.
 *
 * Deterministic: the same seed and the same day produce the same rows. Times
 * are anchored to midnight UTC of the current day rather than a fixed date,
 * because the dashboard's "last 30 days" windows are computed from the
 * server's clock, and a fixed anchor would age out of them.
 *
 * With `--atuin`, the client databases are first created by that binary (a
 * read-only `atuin search` in the empty directory), so they carry atuin's own
 * schema and migration ledger and the CLI-backed pages (batch-prune previews)
 * work against them. Without it, the tables are created here with the columns
 * the dashboard reads, which is enough for every read-only page.
 */
import { Database } from "bun:sqlite";
import { mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

/** Paths of everything the seed writes, for the caller to wire up. */
export interface DemoLayout {
  root: string;
  clientDataDir: string;
  clientConfigDir: string;
  historyDb: string;
  metaDb: string;
  serverDb: string;
}

export interface SeedOptions {
  /** An existing atuin binary to initialise the client databases with. */
  atuinBin?: string;
  /** Anchor for "now"; defaults to midnight UTC today. */
  now?: Date;
  /** PRNG seed. */
  seed?: number;
}

export interface SeedSummary extends DemoLayout {
  historyRows: number;
  serverUsers: number;
  storeRows: number;
  initialisedByAtuin: boolean;
}

const DAY_MS = 86_400_000;
const MS_TO_NS = 1_000_000n;

// ─── Deterministic randomness ──────────────────────────────────────────────

/** mulberry32: small, fast and good enough for synthetic data. */
class Rng {
  private state: number;

  constructor(seed: number) {
    this.state = seed >>> 0;
  }

  /** Uniform in [0, 1). */
  next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  /** Integer in [min, max]. */
  int(min: number, max: number): number {
    return min + Math.floor(this.next() * (max - min + 1));
  }

  chance(p: number): boolean {
    return this.next() < p;
  }

  pick<T>(items: readonly T[]): T {
    const item = items[Math.floor(this.next() * items.length)];
    if (item === undefined) throw new Error("pick() from an empty list");
    return item;
  }

  /** Picks by weight; `weights` and `items` are parallel. */
  weighted<T>(items: readonly { value: T; weight: number }[]): T {
    const total = items.reduce((n, i) => n + i.weight, 0);
    let roll = this.next() * total;
    for (const item of items) {
      roll -= item.weight;
      if (roll < 0) return item.value;
    }
    const last = items.at(-1);
    if (!last) throw new Error("weighted() from an empty list");
    return last.value;
  }

  hex(bytes: number): string {
    let out = "";
    for (let i = 0; i < bytes; i++) out += this.int(0, 255).toString(16).padStart(2, "0");
    return out;
  }

  bytes(n: number): Uint8Array {
    const out = new Uint8Array(n);
    for (let i = 0; i < n; i++) out[i] = this.int(0, 255);
    return out;
  }

  /** A UUIDv7-shaped id in atuin's simple (undashed) form, ordered by time. */
  uuid7(ms: number): string {
    const time = Math.floor(ms).toString(16).padStart(12, "0");
    return `${time}7${this.hex(2).slice(1)}${(8 + this.int(0, 3)).toString(16)}${this.hex(8).slice(1)}`;
  }
}

// ─── Fictional command vocabulary ─────────────────────────────────────────

/** A command template: `{a|b|c}` picks one alternative per expansion. */
interface Template {
  cmd: string;
  weight: number;
  /** Duration range in milliseconds. */
  ms?: [number, number];
  /** Probability of a non-zero exit, and which code. */
  fail?: [number, number];
  /** Overrides the session's working directory. */
  cwd?: string;
  /**
   * Taken as written, without expansion: its braces are part of the command
   * (a JSON payload), and expanding them as `{a|b}` groups stripped them.
   */
  literal?: boolean;
}

interface HostProfile {
  hostname: string;
  user: string;
  home: string;
  dirs: string[];
  /** Commands per active day, weekday and weekend. */
  perDay: { weekday: [number, number]; weekend: [number, number] };
  /** Working hours (UTC) the sessions fall in. */
  hours: [number, number];
  templates: Template[];
}

const FAST: [number, number] = [2, 60];
const MEDIUM: [number, number] = [150, 4_000];
const SLOW: [number, number] = [20_000, 240_000];

const WORKSTATION: HostProfile = {
  hostname: "workstation",
  user: "alex",
  home: "/home/alex",
  dirs: [
    "/home/alex/code/acme-web",
    "/home/alex/code/acme-web/src",
    "/home/alex/code/acme-api",
    "/home/alex/code/dotfiles",
    "/home/alex/code/acme-api/tests",
    "/home/alex/code/rust-playground",
    "/home/alex",
  ],
  perDay: { weekday: [30, 75], weekend: [0, 14] },
  hours: [8, 19],
  templates: [
    { cmd: "cd {~/code/acme-web|~/code/acme-api|~/code/dotfiles|~/code/rust-playground|..|src|-}", weight: 80, ms: FAST },
    { cmd: "cd", weight: 12, ms: FAST },
    { cmd: "{ls|ls -la|ll|ls src}", weight: 60, ms: FAST },
    { cmd: "git status", weight: 55, ms: FAST },
    { cmd: "git diff{| --staged| src/routes}", weight: 40, ms: MEDIUM },
    { cmd: "git add {-p|.|src}", weight: 30, ms: MEDIUM },
    {
      cmd: 'git commit -m "{fix|add|refactor|tidy|document|test} {auth middleware|health endpoint|item search|csv export|login redirect|rate limiter|error toasts|pagination|config loader} (ACME-{#100-480})"',
      weight: 36,
      ms: MEDIUM,
    },
    { cmd: 'git commit -m "{fix typo in readme|fix typo in README|bump deps|wip}"', weight: 6, ms: MEDIUM },
    { cmd: "git push{| origin main| --force-with-lease}", weight: 14, ms: [800, 4_000], fail: [0.08, 1] },
    { cmd: "git pull --rebase", weight: 14, ms: [600, 3_000] },
    { cmd: "git log --oneline -{10|20}", weight: 12, ms: FAST },
    { cmd: "git switch {main|main|-c feat/ACME-{#100-480}-{search|export|billing|login}}", weight: 10, ms: FAST },
    { cmd: "gh pr {view|checks|diff} {#40-160}", weight: 8, ms: MEDIUM },
    { cmd: "bun install", weight: 18, ms: [300, 6_000] },
    { cmd: "bun test{| --watch| src/{auth|items|search|export|config}.test.ts}", weight: 26, ms: [1_500, 25_000], fail: [0.18, 1] },
    { cmd: "bun run {dev|build|lint|typecheck}", weight: 30, ms: [2_000, 900_000], fail: [0.22, 130] },
    { cmd: "cargo {build|build --release|test|clippy|run --example demo}", weight: 14, ms: SLOW, fail: [0.15, 101] },
    { cmd: "docker compose {up -d|down|logs -f api|ps|restart api}", weight: 16, ms: [400, 60_000], fail: [0.12, 130] },
    { cmd: "docker ps{| -a}", weight: 10, ms: FAST },
    { cmd: "kubectl get pods -n {staging|prod|default}", weight: 14, ms: MEDIUM },
    {
      cmd: "kubectl logs -n {staging|prod} api-7d9f8c6b5-{$5} --tail={200|500}",
      weight: 8,
      ms: MEDIUM,
    },
    { cmd: "kubectl rollout restart deploy/api -n {staging|prod}", weight: 4, ms: MEDIUM },
    { cmd: "curl -s http://localhost:3000/{health|api/items|api/items?page={#2-9}|api/items/{#1-400}} | jq", weight: 14, ms: FAST, fail: [0.1, 7] },
    { cmd: 'rg "{TODO|FIXME|deprecated|console.log|useEffect|fetchItems|parseConfig|retryAfter}" {src|tests|.}', weight: 14, ms: FAST, fail: [0.15, 1] },
    { cmd: "fd -e {ts|tsx|rs|toml}", weight: 6, ms: FAST },
    { cmd: "{nvim|vim} {src/{routes|lib|components}/{items|auth|search|export|users|config}.ts|README.md|package.json|Cargo.toml}", weight: 34, ms: [30_000, 1_200_000] },
    { cmd: "cat {package.json|.env.example|Cargo.toml|docker-compose.yml}", weight: 20, ms: FAST },
    { cmd: "docker exec -it acme-api-{#1-3} sh", weight: 4, ms: [10_000, 600_000] },
    { cmd: "jq '.items[{#0-9}]' tests/fixtures/items.json", weight: 4, ms: FAST, fail: [0.1, 5] },
    { cmd: "man {rsync|tar|find|jq|ssh|curl}", weight: 3, ms: [5_000, 120_000] },
    { cmd: "{htop|btop}", weight: 6, ms: [20_000, 300_000], fail: [0.3, 130] },
    { cmd: "ssh {build-box|pi-cluster|pi@pi-cluster}", weight: 8, ms: [60_000, 2_400_000], fail: [0.05, 255] },
    { cmd: "make {lint|test|release}", weight: 8, ms: SLOW, fail: [0.2, 2] },
    { cmd: "terraform {plan|fmt|validate}", weight: 5, ms: [2_000, 40_000], cwd: "/home/alex/code/acme-infra" },
    { cmd: "gti status", weight: 3, ms: FAST, fail: [1, 127] },
    { cmd: "{clear|pwd|whoami|date|which bun}", weight: 25, ms: FAST },
    { cmd: "echo $PATH", weight: 4, ms: FAST },
    { cmd: "npm outdated", weight: 3, ms: [1_000, 5_000], fail: [0.6, 1] },
    { cmd: "export API_KEY=demo_XXXXXXXXXXXXXXXXXXXX", weight: 2, ms: FAST },
    { cmd: 'curl -H "Authorization: Bearer demo_not_a_real_token_0000" https://api.example.com/v1/me', weight: 2, ms: MEDIUM },
    { cmd: "export DATABASE_URL=postgres://demo:demo_password_XXXX@db.example.internal:5432/acme", weight: 1, ms: FAST },
    // These three DO match atuin's own secret patterns (atuin login -p, a
    // HashiCorp token variable, kubectl patch secret), so the Secrets page
    // has findings to show. Deliberately formats that GitHub's push
    // protection does not scan for, and obviously not real values.
    { cmd: "atuin login -u alex -p demo-not-a-real-password", weight: 1, ms: MEDIUM },
    { cmd: "export VAULT_TOKEN=demo.not.a.real.vault.token", weight: 1, ms: FAST },
    { cmd: `kubectl patch secret db-creds -p '{"data":{"password":"ZGVtbw=="}}'`, weight: 1, ms: MEDIUM, literal: true },
    { cmd: "ls /tmp/claude-1000/scratchpad", weight: 2, ms: FAST },
    { cmd: "cat /tmp/claude-1000/scratchpad/{plan.md|notes.txt|diff.patch}", weight: 3, ms: FAST },
    { cmd: "bash -c 'cd /tmp/claude-1000/work && bun test'", weight: 2, ms: [2_000, 9_000], fail: [0.3, 1] },
    {
      cmd: "python3 - <<'EOF'\nimport json\nwith open('package.json') as f:\n    print(json.load(f)['version'])\nEOF",
      weight: 2,
      ms: [40, 200],
    },
    {
      cmd: "cat > .env.local <<'EOF'\nPORT=3000\nLOG_LEVEL={debug|info}\nEOF",
      weight: 2,
      ms: FAST,
    },
    {
      cmd: "for f in src/*.ts; do\n  wc -l \"$f\"\ndone",
      weight: 1,
      ms: FAST,
    },
  ],
};

const BUILD_BOX: HostProfile = {
  hostname: "build-box",
  user: "builder",
  home: "/home/builder",
  dirs: ["/srv/builds/acme-api", "/srv/builds/acme-web", "/var/lib/docker", "/home/builder"],
  perDay: { weekday: [6, 22], weekend: [0, 5] },
  hours: [9, 22],
  templates: [
    { cmd: "cd /srv/builds/{acme-api|acme-web}", weight: 30, ms: FAST },
    { cmd: "{ls|ls -lh|ll}", weight: 25, ms: FAST },
    { cmd: "docker build -t registry.example.com/acme/api:1.4.{0|1|2|3} .", weight: 18, ms: SLOW, fail: [0.12, 1] },
    { cmd: "docker push registry.example.com/acme/api:1.4.{0|1|2|3}", weight: 12, ms: [10_000, 90_000], fail: [0.06, 1] },
    { cmd: "docker system prune -f", weight: 4, ms: [2_000, 30_000] },
    { cmd: "docker images | head", weight: 6, ms: FAST },
    { cmd: "make release VERSION=1.4.{1|2|3}", weight: 6, ms: SLOW, fail: [0.2, 2] },
    { cmd: "journalctl -u build-agent {-f|--since today|-n 200}", weight: 10, ms: [500, 600_000], fail: [0.4, 130] },
    { cmd: "systemctl status {build-agent|docker}", weight: 8, ms: FAST, fail: [0.1, 3] },
    { cmd: "sudo systemctl restart build-agent", weight: 3, ms: MEDIUM },
    { cmd: "df -h", weight: 12, ms: FAST },
    { cmd: "du -sh /var/lib/docker", weight: 5, ms: [500, 8_000] },
    { cmd: "tail -f /var/log/build-agent/agent.log", weight: 6, ms: [10_000, 900_000], fail: [0.9, 130] },
    { cmd: "sudo apt {update|upgrade -y}", weight: 4, ms: [5_000, 120_000] },
    { cmd: "git fetch --all --prune", weight: 8, ms: [500, 4_000] },
    { cmd: "git checkout v1.{#2-4}.{#0-9}", weight: 6, ms: FAST, fail: [0.1, 1] },
    { cmd: "docker logs --tail 100 build-{$6}", weight: 6, ms: MEDIUM, fail: [0.15, 1] },
    { cmd: "{uptime|free -h|clear|exit}", weight: 14, ms: FAST },
  ],
};

const PI_CLUSTER: HostProfile = {
  hostname: "pi-cluster",
  user: "pi",
  home: "/home/pi",
  dirs: ["/home/pi", "/home/pi/k3s", "/etc/rancher/k3s"],
  perDay: { weekday: [2, 14], weekend: [4, 20] },
  hours: [17, 23],
  templates: [
    { cmd: "kubectl get {nodes|pods -A|svc -A|ingress -A}", weight: 30, ms: MEDIUM },
    { cmd: "kubectl top {nodes|pods -A}", weight: 10, ms: MEDIUM, fail: [0.1, 1] },
    { cmd: "kubectl describe node pi-node-{1|2|3}", weight: 6, ms: MEDIUM },
    { cmd: "kubectl apply -f {homeassistant.yaml|pihole.yaml|grafana.yaml}", weight: 6, ms: MEDIUM, fail: [0.15, 1] },
    { cmd: "vcgencmd measure_temp", weight: 10, ms: FAST },
    { cmd: "ping -c 3 192.0.2.{10|11|12}", weight: 8, ms: [2_000, 3_000], fail: [0.1, 1] },
    { cmd: "sudo apt {update|upgrade -y|autoremove}", weight: 6, ms: [5_000, 300_000] },
    { cmd: "{htop|uptime|free -h|ls|ls -la|clear}", weight: 22, ms: FAST },
    { cmd: "cd {k3s|/etc/rancher/k3s|~}", weight: 14, ms: FAST },
    { cmd: "sudo reboot", weight: 1, ms: FAST, fail: [0, 0] },
    { cmd: "kubectl logs -n home {homeassistant|pihole|grafana}-{$5}", weight: 6, ms: MEDIUM },
    { cmd: "docker logs -f {pihole|grafana}", weight: 4, ms: [5_000, 300_000], fail: [0.9, 130] },
  ],
};

const HOSTS = [WORKSTATION, BUILD_BOX, PI_CLUSTER];

/**
 * Expands a template: `{a|b}` picks one alternative, `{#10-99}` a number in
 * that range, `{$6}` that many hex digits, and a leading `~` the home
 * directory. Groups nest; the innermost are expanded first.
 */
function expand(rng: Rng, template: string, home: string): string {
  const group = /\{([^{}]*)\}/g;
  let out = template;
  while (/\{[^{}]*\}/.test(out)) {
    out = out.replace(group, (_, body: string) => {
      const range = /^#(\d+)-(\d+)$/.exec(body);
      if (range) return String(rng.int(Number(range[1]), Number(range[2])));
      const hex = /^\$(\d+)$/.exec(body);
      if (hex) return rng.hex(Math.ceil(Number(hex[1]) / 2)).slice(0, Number(hex[1]));
      return rng.pick(body.split("|"));
    });
  }
  return out.replace(/(^|\s)~(?=\/|\s|$)/g, `$1${home}`);
}

// ─── Client history ───────────────────────────────────────────────────────

interface HistoryRow {
  id: string;
  timestamp: bigint;
  duration: bigint;
  exit: number;
  command: string;
  cwd: string;
  session: string;
  hostname: string;
}

function generateHistory(rng: Rng, anchorMs: number): HistoryRow[] {
  const rows: HistoryRow[] = [];
  const seen = new Set<string>();

  for (let dayOffset = 90; dayOffset >= 1; dayOffset--) {
    const dayStart = anchorMs - dayOffset * DAY_MS;
    const weekday = new Date(dayStart).getUTCDay();
    const weekend = weekday === 0 || weekday === 6;

    for (const host of HOSTS) {
      const [lo, hi] = weekend ? host.perDay.weekend : host.perDay.weekday;
      let budget = rng.int(lo, hi);
      if (budget === 0) continue;

      // A host name variant, as a Mac reports: the dashboard merges these.
      const hostname =
        host === WORKSTATION && rng.chance(0.08)
          ? `${host.hostname}.local:${host.user}`
          : `${host.hostname}:${host.user}`;

      const sessions = Math.max(1, Math.min(4, Math.round(budget / 30) + rng.int(0, 1)));
      for (let s = 0; s < sessions && budget > 0; s++) {
        const count = s === sessions - 1 ? budget : rng.int(1, budget);
        budget -= count;

        const [h0, h1] = host.hours;
        let t = dayStart + rng.int(h0, h1 - 1) * 3_600_000 + rng.int(0, 3_599_999);
        const session = rng.uuid7(t);
        let cwd = rng.pick(host.dirs);

        for (let c = 0; c < count; c++) {
          const tpl = rng.weighted(host.templates.map((value) => ({ value, weight: value.weight })));
          const command = tpl.literal ? tpl.cmd : expand(rng, tpl.cmd, host.home);
          const [m0, m1] = tpl.ms ?? FAST;
          const durationMs = rng.int(m0, m1);
          const [p, code] = tpl.fail ?? [0.02, 1];
          const exit = rng.chance(p) ? code : 0;
          const runCwd = tpl.cwd ?? cwd;

          // history has unique(timestamp, cwd, command); skip the vanishing
          // chance of a collision rather than fail the insert.
          const key = `${t}|${runCwd}|${command}`;
          if (!seen.has(key)) {
            seen.add(key);
            rows.push({
              id: rng.uuid7(t),
              timestamp: BigInt(t) * MS_TO_NS + BigInt(rng.int(0, 999_999)),
              duration: BigInt(durationMs) * MS_TO_NS,
              exit,
              command,
              cwd: runCwd,
              session,
              hostname,
            });
          }

          // Follow `cd` so later commands run where the user went.
          const target = /^cd (\/\S+)$/.exec(command)?.[1];
          if (target) cwd = target;

          t += durationMs + rng.int(1_500, 240_000);
        }
      }
    }
  }
  return rows;
}

/**
 * Lets the atuin binary create its own client databases.
 *
 * `atuin search` opens (and migrates) history.db, meta.db and records.db,
 * reads nothing because there is nothing yet, and exits 1 for "no matches".
 * The environment is built from scratch so that no variable from the caller's
 * shell -- an ATUIN_* override, a real data dir -- can redirect it.
 */
async function initialiseWithAtuin(atuinBin: string, layout: DemoLayout): Promise<void> {
  const proc = Bun.spawn(
    [atuinBin, "search", "--search-mode", "prefix", "--filter-mode", "global", "--limit", "1", "demo-init"],
    {
      env: {
        PATH: Bun.env.PATH ?? "/usr/bin:/bin",
        HOME: Bun.env.HOME ?? "",
        ATUIN_SESSION: "0".repeat(32),
        ATUIN_CONFIG_DIR: layout.clientConfigDir,
        XDG_DATA_HOME: join(layout.clientDataDir, ".."),
      },
      stdout: "ignore",
      stderr: "pipe",
      stdin: "ignore",
    }
  );
  const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
  // 0 = matches, 1 with empty stderr = no matches. Anything else is a failure.
  if (code !== 0 && !(code === 1 && !stderr.trim())) {
    throw new Error(`atuin could not initialise the demo client (exit ${code}): ${stderr.trim()}`);
  }
}

function writeClient(rng: Rng, layout: DemoLayout, anchorMs: number): number {
  const history = new Database(layout.historyDb, { create: true });
  // The shape atuin's own migrations produce, so a seed made without the
  // binary still matches what the dashboard reads. IF NOT EXISTS leaves an
  // atuin-created table (and its migration ledger) untouched.
  history.run(`create table if not exists history (
    id text primary key,
    timestamp integer not null,
    duration integer not null,
    exit integer not null,
    command text not null,
    cwd text not null,
    session text not null,
    hostname text not null,
    deleted_at integer,
    author text,
    intent text,
    shell text,
    unique(timestamp, cwd, command)
  )`);
  history.run("create index if not exists idx_history_timestamp on history(timestamp)");

  const columns = new Set(
    history.query<{ name: string }, []>("select name from pragma_table_info('history')").all().map((c) => c.name)
  );
  const hasShell = columns.has("shell");

  const rows = generateHistory(rng, anchorMs);
  const insert = history.prepare(
    hasShell
      ? "insert into history (id, timestamp, duration, exit, command, cwd, session, hostname, deleted_at, shell) values (?, ?, ?, ?, ?, ?, ?, ?, null, ?)"
      : "insert into history (id, timestamp, duration, exit, command, cwd, session, hostname, deleted_at) values (?, ?, ?, ?, ?, ?, ?, ?, null)"
  );
  history.transaction(() => {
    for (const r of rows) {
      const shell = r.hostname.startsWith("workstation") ? "zsh" : "bash";
      const base = [r.id, r.timestamp, r.duration, r.exit, r.command, r.cwd, r.session, r.hostname] as const;
      if (hasShell) insert.run(...base, shell);
      else insert.run(...base);
    }
  })();
  // Fold any WAL back into the main file so a read-only open sees every row.
  history.run("pragma wal_checkpoint(TRUNCATE)");
  history.close();

  const meta = new Database(layout.metaDb, { create: true });
  meta.run(`create table if not exists meta (
    key text not null primary key,
    value text not null,
    updated_at integer not null default (strftime('%s', 'now'))
  )`);
  const set = meta.prepare("insert or replace into meta (key, value) values (?, ?)");
  // `session` is what readClientMeta treats as "logged in". A fabricated
  // token: the config points sync at a dead port, so it is never sent.
  set.run("session", `demo_session_${rng.hex(16)}`);
  set.run("host_id", rng.uuid7(anchorMs - 90 * DAY_MS));
  meta.run("pragma wal_checkpoint(TRUNCATE)");
  meta.close();

  return rows.length;
}

// ─── Sync-server database ─────────────────────────────────────────────────

interface DemoUser {
  username: string;
  email: string;
  joinedDaysAgo: number;
  sessions: number;
  hosts: number;
  /** Records per active day. */
  perDay: [number, number];
}

const USERS: DemoUser[] = [
  { username: "alex", email: "alex@example.com", joinedDaysAgo: 89, sessions: 3, hosts: 3, perDay: [20, 90] },
  { username: "sam", email: "sam@example.org", joinedDaysAgo: 61, sessions: 2, hosts: 2, perDay: [5, 40] },
  { username: "ci-bot", email: "ci@example.net", joinedDaysAgo: 24, sessions: 1, hosts: 1, perDay: [2, 15] },
];

const TAGS = [
  { value: "history", weight: 92 },
  { value: "kv", weight: 3 },
  { value: "dotfiles-alias", weight: 3 },
  { value: "dotfiles-var", weight: 2 },
];

/** SQLite datetime text, as `current_timestamp` writes it (UTC). */
function sqlTime(ms: number): string {
  return new Date(ms).toISOString().slice(0, 19).replace("T", " ");
}

function writeServer(rng: Rng, path: string, anchorMs: number): { users: number; store: number } {
  const db = new Database(path, { create: true });
  // The tables the dashboard reads, as atuin's SQLite server migrations
  // define them.
  db.run(`create table users (
    id integer primary key autoincrement,
    username text not null unique,
    email text not null unique,
    password text not null unique,
    created_at timestamp not null default (datetime('now','localtime'))
  )`);
  db.run(`create table sessions (
    id integer primary key autoincrement,
    user_id integer,
    token text unique not null
  )`);
  db.run(`create table history (
    id integer primary key autoincrement,
    client_id text not null unique,
    user_id integer not null,
    hostname text not null,
    timestamp timestamp not null,
    data text not null,
    created_at timestamp not null default current_timestamp,
    deleted_at timestamp
  )`);
  db.run(`create table store (
    id text primary key,
    client_id text not null,
    host text not null,
    idx bigint not null,
    timestamp bigint not null,
    version text not null,
    tag text not null,
    data text not null,
    cek text not null,
    user_id bigint not null,
    created_at timestamp not null default current_timestamp
  )`);
  db.run(`create table store_idx_cache (
    id integer primary key autoincrement,
    user_id bigint,
    host bytea,
    tag text,
    idx bigint
  )`);

  const insertUser = db.prepare(
    "insert into users (username, email, password, created_at) values (?, ?, ?, ?) returning id"
  );
  const insertSession = db.prepare("insert into sessions (user_id, token) values (?, ?)");
  const insertHistory = db.prepare(
    "insert into history (client_id, user_id, hostname, timestamp, data, created_at) values (?, ?, ?, ?, ?, ?)"
  );
  const insertStore = db.prepare(
    "insert into store (id, client_id, host, idx, timestamp, version, tag, data, cek, user_id, created_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
  );

  let storeRows = 0;
  db.transaction(() => {
    for (const u of USERS) {
      const joined = anchorMs - u.joinedDaysAgo * DAY_MS + rng.int(9, 20) * 3_600_000;
      // Not a real hash: a placeholder in the argon2 shape, never verifiable.
      const password = `$argon2id$v=19$m=19456,t=2,p=1$demo${rng.hex(8)}$demo${rng.hex(16)}`;
      const row = insertUser.get(u.username, u.email, password, sqlTime(joined)) as { id: number };

      for (let s = 0; s < u.sessions; s++) insertSession.run(row.id, `demo${rng.hex(14)}`);

      const hosts = Array.from({ length: u.hosts }, () => rng.bytes(16));
      const idx = new Map<string, number>();

      // A handful of legacy (v1 sync) history rows, as an older client leaves.
      for (let h = 0; h < 6; h++) {
        const at = joined + h * 3_600_000;
        insertHistory.run(rng.hex(16), row.id, rng.hex(32), sqlTime(at), `demo-ciphertext-${rng.hex(24)}`, sqlTime(at));
      }

      for (let day = u.joinedDaysAgo; day >= 1; day--) {
        if (rng.chance(0.18)) continue;
        const dayStart = anchorMs - day * DAY_MS;
        const n = rng.int(u.perDay[0], u.perDay[1]);
        for (let r = 0; r < n; r++) {
          const host = rng.pick(hosts);
          const tag = rng.weighted(TAGS);
          const key = `${Buffer.from(host).toString("hex")}|${tag}`;
          const next = (idx.get(key) ?? -1) + 1;
          idx.set(key, next);
          const at = dayStart + rng.int(7, 23) * 3_600_000 + rng.int(0, 3_599_999);
          insertStore.run(
            rng.bytes(16),
            rng.bytes(16),
            host,
            next,
            BigInt(at) * MS_TO_NS,
            "v0",
            tag,
            `demo-ciphertext-${rng.hex(24)}`,
            `demo-cek-${rng.hex(12)}`,
            row.id,
            sqlTime(at)
          );
          storeRows++;
        }
      }
    }
  })();
  db.close();
  return { users: USERS.length, store: storeRows };
}

// ─── Entry points ─────────────────────────────────────────────────────────

/** Where {@link seedDemo} puts each file under `root`. */
export function demoLayout(root: string): DemoLayout {
  const abs = resolve(root);
  const clientDataDir = join(abs, "client", "data", "atuin");
  return {
    root: abs,
    clientDataDir,
    clientConfigDir: join(abs, "client", "config", "atuin"),
    historyDb: join(clientDataDir, "history.db"),
    metaDb: join(clientDataDir, "meta.db"),
    serverDb: join(abs, "server", "atuin.db"),
  };
}

/**
 * Writes the demo dataset under `root`, replacing any earlier one there.
 *
 * @throws if `--atuin` was given and the binary could not initialise the client.
 */
export async function seedDemo(root: string, options: SeedOptions = {}): Promise<SeedSummary> {
  const layout = demoLayout(root);
  const now = options.now ?? new Date();
  const anchorMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());

  for (const dir of [join(layout.root, "client"), join(layout.root, "server")]) {
    rmSync(dir, { recursive: true, force: true });
  }
  mkdirSync(layout.clientDataDir, { recursive: true });
  mkdirSync(layout.clientConfigDir, { recursive: true });
  mkdirSync(join(layout.root, "server"), { recursive: true });

  // Written before atuin first runs, so it never creates a default config
  // pointing at the public sync service.
  await Bun.write(
    join(layout.clientConfigDir, "config.toml"),
    [
      "# Demo client generated by scripts/demo/seed.ts.",
      "# Sync points at a closed loopback port: nothing here leaves the machine.",
      'sync_address = "http://127.0.0.1:9"',
      "auto_sync = false",
      "update_check = false",
      "",
    ].join("\n")
  );

  if (options.atuinBin) await initialiseWithAtuin(options.atuinBin, layout);

  const rng = new Rng(options.seed ?? 0x5eeda7a1);
  const historyRows = writeClient(rng, layout, anchorMs);
  const server = writeServer(rng, layout.serverDb, anchorMs);

  return {
    ...layout,
    historyRows,
    serverUsers: server.users,
    storeRows: server.store,
    initialisedByAtuin: Boolean(options.atuinBin),
  };
}

if (import.meta.main) {
  const args = Bun.argv.slice(2);
  const atuinAt = args.indexOf("--atuin");
  const atuinBin = atuinAt >= 0 ? args[atuinAt + 1] : undefined;
  const dir = args.find((a, i) => !a.startsWith("--") && (atuinAt < 0 || i !== atuinAt + 1));
  if (!dir || (atuinAt >= 0 && !atuinBin)) {
    console.error("usage: bun scripts/demo/seed.ts <dir> [--atuin <path-to-atuin>]");
    process.exit(2);
  }
  const summary = await seedDemo(dir, { atuinBin });
  console.log(
    `Seeded ${summary.historyRows.toLocaleString()} history rows and ` +
      `${summary.storeRows.toLocaleString()} store records for ${summary.serverUsers} users.\n` +
      `  ATUIN_CLIENT_DATA_DIR=${summary.clientDataDir}\n` +
      `  ATUIN_CLIENT_CONFIG_DIR=${summary.clientConfigDir}\n` +
      `  ATUIN_SERVER_DB_PATH=${summary.serverDb}`
  );
}
