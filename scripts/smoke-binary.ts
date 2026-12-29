/**
 * Smoke-tests a compiled binary: the artefact, not the source tree.
 *
 *   bun run scripts/smoke-binary.ts ./binaries/atuin-dashboard-linux-x64
 *
 * Starts the binary from a scratch directory, on loopback and a free port,
 * with a hand-built environment (sandbox profile, every path inside the
 * scratch directory, no .env), then checks what a build can silently break:
 *
 * - `--version` is package.json's version;
 * - every embedded migration ran (a text import that lost its loader would
 *   run a file path as SQL, or nothing at all);
 * - the page, its stylesheet and the favicon are served, the stylesheet with
 *   Tailwind's output in it (a build without the plugin serves it unstyled);
 * - /health answers, and an API route answers JSON: Elysia compiles its
 *   handlers at run time (new Function), which an AOT build with trim must
 *   still run.
 *
 * Exits non-zero on the first failure. Real history is never touched.
 */
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import pkg from "../package.json" with { type: "json" };
import journal from "../drizzle/meta/_journal.json" with { type: "json" };

const binaryArg = Bun.argv[2];
if (!binaryArg) {
  console.error("Usage: bun run scripts/smoke-binary.ts <binary>");
  process.exit(2);
}
const binary = resolve(binaryArg);

function check(ok: boolean, what: string): void {
  if (!ok) throw new Error(`FAILED: ${what}`);
  console.log(`  ok  ${what}`);
}

const version = (await Bun.$`${binary} --version`.quiet().text()).trim();
check(version === pkg.version, `--version is ${pkg.version} (got ${JSON.stringify(version)})`);

const root = mkdtempSync(join(tmpdir(), "atuin-webui-smoke-"));
const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
const port = probe.port;
probe.stop(true);
const origin = `http://127.0.0.1:${port}`;
const dashboardDir = join(root, "dashboard");

// From the scratch directory, so nothing beside the repo (a .env, a bunfig)
// can stand in for what the binary should carry itself.
const proc = Bun.spawn([binary], {
  cwd: root,
  env: {
    PATH: Bun.env.PATH ?? "/usr/bin:/bin",
    HOME: root,
    HOST: "127.0.0.1",
    PORT: String(port),
    ATUIN_PROFILE: "sandbox",
    ATUIN_CLIENT_DATA_DIR: join(root, "client", "data", "atuin"),
    ATUIN_CLIENT_CONFIG_DIR: join(root, "client", "config", "atuin"),
    ATUIN_SERVER_DB_PATH: join(root, "no-server", "server.db"),
    DASHBOARD_CONFIG_DIR: dashboardDir,
    // Not the CI's own atuin: the smoke test needs no client.
    ATUIN_BIN: join(root, "no-atuin"),
  },
  stdout: "pipe",
  stderr: "pipe",
});

let output = "";
try {
  const started = performance.now();
  await new Promise<void>((ready, fail) => {
    const timer = setTimeout(() => fail(new Error(`no startup line within 30s:\n${output}`)), 30_000);
    void (async () => {
      for await (const chunk of proc.stdout) {
        output += new TextDecoder().decode(chunk);
        if (output.includes("running at")) {
          clearTimeout(timer);
          ready();
          return;
        }
      }
      clearTimeout(timer);
      fail(new Error(`exited before starting:\n${output}\n${await new Response(proc.stderr).text()}`));
    })();
  });
  console.log(`  ok  started in ${Math.round(performance.now() - started)} ms`);

  const health = await fetch(`${origin}/health`);
  check(health.status === 200, "/health answers 200");
  const session = await fetch(`${origin}/api/session`);
  const sessionBody = (await session.json().catch(() => null)) as { authenticated?: unknown; mode?: unknown } | null;
  check(
    session.status === 200 && sessionBody?.authenticated === false && sessionBody.mode === "setup",
    "/api/session answers JSON for a signed-out browser"
  );

  const db = new Database(join(dashboardDir, "dashboard.db"), { readonly: true });
  const applied = (db.query("select count(*) as n from __drizzle_migrations").get() as { n: number }).n;
  check(applied === journal.entries.length, `all ${journal.entries.length} migrations applied (got ${applied})`);
  const tables = db.query("select name from sqlite_master where type = 'table'").all() as Array<{ name: string }>;
  const last = journal.entries.at(-1)!.tag;
  check(tables.some((t) => t.name === "oidc_links"), `the newest migration's table exists (${last})`);
  db.close();

  const page = await (await fetch(origin)).text();
  const css = /href="([^"]+\.css)"/.exec(page)?.[1];
  const icon = /rel="icon"[^>]*href="([^"]+)"/.exec(page)?.[1];
  check(page.includes('<div id="root">'), "the page is served");
  check(css !== undefined, "the page links its stylesheet");
  const cssRes = await fetch(new URL(css!, origin));
  const cssText = await cssRes.text();
  // .bg-surface is a utility the page's <body> uses and only Tailwind
  // generates: the source stylesheet defines the token, not the class.
  check(cssRes.status === 200 && cssText.includes(".bg-surface"), "the stylesheet is served, with Tailwind's output");
  check(icon !== undefined, "the page links its favicon");
  const iconRes = await fetch(new URL(icon!, origin));
  check(iconRes.status === 200 && (iconRes.headers.get("content-type") ?? "").includes("svg"), "the favicon is served");

  console.log(`Smoke test passed: ${binaryArg}`);
} finally {
  proc.kill("SIGTERM");
  await Promise.race([proc.exited, Bun.sleep(3_000)]);
  if (proc.exitCode === null) proc.kill("SIGKILL");
  rmSync(root, { recursive: true, force: true });
}
