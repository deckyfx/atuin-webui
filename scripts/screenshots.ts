/**
 * Regenerates the README screenshots from synthetic data.
 *
 *   bun run screenshots            # all shots into docs/images/
 *   bun run screenshots overview   # only shots whose name contains "overview"
 *
 * 1. Seeds a fictional dataset (scripts/demo/seed.ts) into a scratch directory.
 * 2. Starts the dashboard on 127.0.0.1 and a free port, with every path --
 *    client data, client config, dashboard state, server database -- inside
 *    that directory, and no .env file loaded.
 * 3. Signs in with the URL the server prints, drives headless Chromium through
 *    each page, and writes WebP images to docs/images/.
 * 4. Stops the server and deletes the scratch directory, whatever happened.
 *
 * Real history is never touched: the child process gets a hand-built
 * environment rather than this shell's, so no ATUIN_* variable, profile or
 * .env setting can point it at a real client or server.
 *
 * The UI is gated on an atuin binary answering `--version`, so one must
 * already be installed (or named by ATUIN_BIN). It is not downloaded here.
 * The dashboard also runs it for the batch-prune preview, which is a
 * read-only `atuin search` against the demo database; nothing is confirmed,
 * so nothing is deleted, and the demo config points sync at a closed port.
 *
 * Browser: playwright-core, pinned to the release whose Chromium build is
 * 1208. It uses an installed copy of that build (`bunx playwright-core
 * install chromium-headless-shell` fetches it); set SCREENSHOT_CHROMIUM to use
 * another Chromium-based browser instead.
 */
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { existsSync, lstatSync, mkdirSync, rmSync, symlinkSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { seedDemo } from "./demo/seed";

const REPO = resolve(import.meta.dir, "..");
const OUT_DIR = join(REPO, "docs", "images");

/**
 * A fixed name, not mkdtemp: the Doctor page prints these paths, and a random
 * suffix would change that image on every run. The marker file is what makes
 * it safe to delete: a directory without it is not ours and is refused.
 */
const WORK_DIR = join(tmpdir(), "atuin-webui-demo");
const MARKER = ".atuin-webui-demo";

const DESKTOP = { width: 1440, height: 900 };
const MOBILE = { width: 390, height: 844 };
/** WebP quality. 0.82 keeps text crisp and each image well under 250 KB. */
const QUALITY = 0.82;

type Theme = "light" | "dark";

interface Shot {
  /** Output file name, without extension. */
  name: string;
  /** Hash route, e.g. "history/list". */
  route: string;
  theme: Theme;
  mobile?: boolean;
  /** Interactions after the page has loaded, ending in the state to capture. */
  act?: (page: Page) => Promise<void>;
}

const SHOTS: Shot[] = [
  { name: "overview", route: "overview", theme: "light" },
  // History's filters as a link carries them: commands starting with "git".
  { name: "history", route: "history/list?search=git&match=prefix", theme: "light" },
  {
    name: "secrets",
    route: "secrets",
    theme: "light",
    // The scan runs on mount; wait for its result rather than the skeleton.
    act: async (page) => {
      await page.getByText("Commands scanned").waitFor();
    },
  },
  { name: "analysis", route: "analysis/groups", theme: "light" },
  {
    name: "thresholds",
    route: "analysis/thresholds",
    theme: "light",
    act: async (page) => {
      await page.getByRole("button", { name: "Scan" }).click();
      const result = page.getByText(/removable across/);
      await result.waitFor();
      // The card's heading at the top, its clusters below.
      await page.getByText("Near-duplicates", { exact: true }).evaluate((el) => el.scrollIntoView({ block: "start" }));
    },
  },
  {
    name: "custom-purge",
    // History's filters sent to the Custom tab: every failed run. The preview
    // only counts; the purge button that would open the confirm is never pressed.
    route: "analysis/custom?status=failed",
    theme: "light",
    act: async (page) => {
      await page.getByRole("button", { name: "Preview purge" }).click();
      const result = page.getByText(/runs match\. A purge/);
      await result.waitFor();
      // The filters' last row and the preview below them.
      await result.evaluate((el) => el.scrollIntoView({ block: "center" }));
    },
  },
  { name: "doctor", route: "doctor", theme: "light" },
  { name: "users", route: "users", theme: "light" },
  { name: "activity", route: "activity", theme: "light" },
  {
    name: "mobile-nav",
    route: "overview",
    theme: "light",
    mobile: true,
    act: async (page) => {
      const menu = page.getByRole("button", { name: "Menu" });
      await menu.click();
      // The drawer reports itself expanded once the sheet is fully on screen.
      await page.waitForFunction(
        () => document.querySelector('button[aria-controls^="nav-drawer"]')?.getAttribute("aria-expanded") === "true"
      );
    },
  },
];

// ─── Scratch directory ────────────────────────────────────────────────────

/** Whether a process id is still running (signal 0 probes without sending). */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** The pid recorded in a workspace marker, or NaN when it cannot be read. */
function markerOwner(marker: string): number {
  return Number(readFileSync(marker, "utf8").trim().split(/\s+/).at(-1));
}

function claimWorkDir(): void {
  if (existsSync(WORK_DIR)) {
    const marker = join(WORK_DIR, MARKER);
    if (!existsSync(marker)) {
      throw new Error(`${WORK_DIR} exists and was not created by this script; refusing to touch it.`);
    }
    // The marker records its owner's pid. The path is fixed (so the Doctor
    // shot is stable), which means two overlapping runs would otherwise
    // delete each other's live workspace.
    const owner = markerOwner(marker);
    if (Number.isInteger(owner) && owner !== process.pid && isAlive(owner)) {
      throw new Error(`Another screenshot run (pid ${owner}) is using ${WORK_DIR}; wait for it to finish.`);
    }
    // Left behind by a run that was killed before its cleanup.
    rmSync(WORK_DIR, { recursive: true, force: true });
  }
  // Not recursive: mkdir is the atomic claim. Two runs that both passed the
  // check above race here, and the loser gets EEXIST rather than sharing the
  // directory and later deleting it from under the winner.
  try {
    mkdirSync(WORK_DIR, { mode: 0o700 });
  } catch (err) {
    if (err instanceof Error && "code" in err && err.code === "EEXIST") {
      throw new Error(`Another screenshot run claimed ${WORK_DIR} first; wait for it to finish.`, { cause: err });
    }
    throw err;
  }
  // Synchronous: the marker must exist before anything else can fail.
  writeFileSync(join(WORK_DIR, MARKER), `scripts/screenshots.ts ${process.pid}\n`);
}

function releaseWorkDir(): void {
  const marker = join(WORK_DIR, MARKER);
  // Only the run the marker names deletes it: a run that lost the workspace
  // to another must not take that run's files with it on the way out.
  if (existsSync(marker) && markerOwner(marker) === process.pid) {
    rmSync(WORK_DIR, { recursive: true, force: true });
  }
}

// ─── atuin binary ─────────────────────────────────────────────────────────

/**
 * Finds an atuin that is already installed. Never downloads one: the UI only
 * needs it to answer `--version` and to run read-only searches.
 */
function findAtuin(): string {
  const found = Bun.env.ATUIN_BIN || Bun.which("atuin");
  if (!found) {
    throw new Error(
      "No atuin binary found. The dashboard shows a setup screen instead of its pages " +
        "until `atuin --version` succeeds. Install atuin (https://atuin.sh) or set ATUIN_BIN, then re-run."
    );
  }
  return found;
}

// ─── Dashboard process ────────────────────────────────────────────────────

/** Asks the OS for a free port by binding port 0 and releasing it. */
function freePort(): number {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = probe.port;
  probe.stop(true);
  if (!port) throw new Error("Could not obtain a free port.");
  return port;
}

interface Dashboard {
  proc: Bun.Subprocess<"ignore", "pipe", "pipe">;
  signInUrl: string;
  origin: string;
}

async function startDashboard(env: Record<string, string>, port: number): Promise<Dashboard> {
  const proc = Bun.spawn([process.execPath, "--no-env-file", "src/index.ts"], {
    cwd: REPO,
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });

  let stderr = "";
  void (async () => {
    for await (const chunk of proc.stderr) stderr += new TextDecoder().decode(chunk);
  })();

  // The startup line carries the one-time sign-in URL, token included.
  // On any failure the child is stopped here: the caller never receives a
  // handle for it, so its cleanup could not, and would delete the workspace
  // from under a still-running server.
  const signInUrl = await new Promise<string>((resolveUrl, reject) => {
    const timer = setTimeout(() => reject(new Error(`Dashboard did not start within 30s.\n${stderr}`)), 30_000);
    let out = "";
    void (async () => {
      for await (const chunk of proc.stdout) {
        out += new TextDecoder().decode(chunk);
        const url = /(http:\/\/127\.0\.0\.1:\d+\/auth\?token=[0-9a-f]+)/.exec(out)?.[1];
        if (url) {
          clearTimeout(timer);
          resolveUrl(url);
          return;
        }
      }
      clearTimeout(timer);
      reject(new Error(`Dashboard exited before printing its sign-in URL.\n${out}\n${stderr}`));
    })();
  }).catch(async (err: unknown) => {
    await stopDashboard(proc);
    throw err;
  });

  return { proc, signInUrl, origin: `http://127.0.0.1:${port}` };
}

async function stopDashboard(proc: Bun.Subprocess): Promise<void> {
  if (proc.exitCode !== null) return;
  proc.kill("SIGTERM");
  const exited = await Promise.race([proc.exited.then(() => true), Bun.sleep(3_000).then(() => false)]);
  if (!exited) proc.kill("SIGKILL");
}

// ─── Browser ──────────────────────────────────────────────────────────────

async function launchBrowser(): Promise<Browser> {
  const explicit = Bun.env.SCREENSHOT_CHROMIUM;
  if (explicit) return chromium.launch({ executablePath: explicit });
  try {
    return await chromium.launch();
  } catch (err) {
    // The pinned build is not installed: an installed Chrome renders the same.
    for (const candidate of ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"]) {
      if (existsSync(candidate)) return chromium.launch({ executablePath: candidate });
    }
    throw new Error(
      `No Chromium available: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}\n` +
        "Run `bunx playwright-core install chromium-headless-shell`, or set SCREENSHOT_CHROMIUM.",
      { cause: err }
    );
  }
}

/** A signed-in browser context for one theme and viewport. */
async function openContext(browser: Browser, dashboard: Dashboard, shot: Shot): Promise<BrowserContext> {
  const context = await browser.newContext({
    viewport: shot.mobile ? MOBILE : DESKTOP,
    // 2x everywhere: text stays legible when GitHub scales the image down.
    deviceScaleFactor: 2,
    isMobile: shot.mobile ?? false,
    hasTouch: shot.mobile ?? false,
    colorScheme: shot.theme,
    reducedMotion: "reduce",
    locale: "en-US",
    timezoneId: "UTC",
  });
  // The app's own theme switch: the inline script in index.html reads this
  // key before first paint.
  await context.addInitScript((theme: string) => {
    try {
      localStorage.setItem("atuin-dashboard:theme", theme);
    } catch {
      // Storage unavailable: colorScheme above still selects the theme.
    }
  }, shot.theme);

  const page = await context.newPage();
  const res = await page.goto(dashboard.signInUrl);
  if (!res?.ok()) throw new Error(`Sign-in failed with HTTP ${res?.status()}.`);
  await page.close();
  return context;
}

/** Waits until nothing on the page is a placeholder or still loading. */
async function settle(page: Page): Promise<void> {
  await page.waitForLoadState("networkidle");
  await page.waitForFunction(() => {
    const busy = /Loading…|Analysing…|Checking…|Scanning…|Working…/;
    const main = document.querySelector("main");
    const ribbon = document.querySelector("header");
    return (
      main !== null &&
      main.innerText.trim().length > 0 &&
      !busy.test(document.body.innerText) &&
      !document.querySelector('[class*="animate-pulse"]') &&
      // The profile badge shows "…" until /api/setup/status answers.
      ribbon !== null &&
      !ribbon.innerText.includes("…")
    );
  });
  await page.evaluate(() => document.fonts.ready);
}

/** Encodes a PNG as WebP inside the browser, so no image tool is required. */
async function toWebp(page: Page, png: Buffer): Promise<{ bytes: Buffer; ext: "webp" | "png" }> {
  const dataUrl = await page.evaluate(
    async ([b64, quality]) => {
      const img = new Image();
      img.src = `data:image/png;base64,${b64}`;
      await img.decode();
      const canvas = document.createElement("canvas");
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      canvas.getContext("2d")?.drawImage(img, 0, 0);
      return canvas.toDataURL("image/webp", quality);
    },
    [png.toString("base64"), QUALITY] as const
  );
  // A browser without a WebP encoder returns PNG; keep the original then.
  if (!dataUrl.startsWith("data:image/webp")) return { bytes: png, ext: "png" };
  return { bytes: Buffer.from(dataUrl.slice(dataUrl.indexOf(",") + 1), "base64"), ext: "webp" };
}

async function capture(context: BrowserContext, dashboard: Dashboard, shot: Shot): Promise<string> {
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (err) => errors.push(err.message));
  page.on("response", (res) => {
    if (res.url().includes("/api/") && res.status() >= 400) errors.push(`${res.status()} ${res.url()}`);
  });

  try {
    await page.goto(`${dashboard.origin}/#${shot.route}`);
    await settle(page);
    if (shot.act) {
      await shot.act(page);
      await settle(page);
    }
    if (errors.length) throw new Error(`Errors while rendering ${shot.name}:\n  ${errors.join("\n  ")}`);

    const png = await page.screenshot({ animations: "disabled", caret: "hide" });
    const { bytes, ext } = await toWebp(page, png);
    const file = join(OUT_DIR, `${shot.name}.${ext}`);
    await Bun.write(file, bytes);
    return `${shot.name}.${ext}  ${(bytes.byteLength / 1024).toFixed(0)} KB`;
  } finally {
    await page.close();
  }
}

// ─── Main ─────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const filter = Bun.argv[2];
  const shots = filter ? SHOTS.filter((s) => s.name.includes(filter)) : SHOTS;
  if (shots.length === 0) throw new Error(`No shot matches "${filter}".`);

  const atuin = findAtuin();
  let dashboard: Dashboard | undefined;
  let browser: Browser | undefined;

  claimWorkDir();
  try {
    // Linked into the scratch directory so the Doctor page shows a demo path
    // rather than wherever atuin lives on this machine.
    const atuinLink = join(WORK_DIR, "bin", "atuin");
    mkdirSync(join(WORK_DIR, "bin"));
    symlinkSync(resolve(atuin), atuinLink);
    if (!lstatSync(atuinLink).isSymbolicLink()) throw new Error("Could not link the atuin binary.");

    const demo = await seedDemo(join(WORK_DIR, "demo"), { atuinBin: atuinLink });
    console.log(`Seeded ${demo.historyRows.toLocaleString()} history rows, ${demo.storeRows.toLocaleString()} store records.`);

    const port = freePort();
    // Built from nothing: inheriting this shell's environment could carry an
    // ATUIN_PROFILE=live or a real server path into the child.
    const env: Record<string, string> = {
      PATH: Bun.env.PATH ?? "/usr/bin:/bin",
      HOME: Bun.env.HOME ?? WORK_DIR,
      TZ: "UTC",
      NODE_ENV: "production",
      HOST: "127.0.0.1",
      PORT: String(port),
      ATUIN_PROFILE: "sandbox",
      ATUIN_BIN: atuinLink,
      ATUIN_CLIENT_DATA_DIR: demo.clientDataDir,
      ATUIN_CLIENT_CONFIG_DIR: demo.clientConfigDir,
      ATUIN_SERVER_DB_PATH: demo.serverDb,
      DASHBOARD_CONFIG_DIR: join(WORK_DIR, "dashboard"),
    };
    dashboard = await startDashboard(env, port);
    console.log(`Dashboard up on ${dashboard.origin}.`);

    browser = await launchBrowser();
    mkdirSync(OUT_DIR, { recursive: true });

    for (const shot of shots) {
      const context = await openContext(browser, dashboard, shot);
      try {
        console.log(`  ${await capture(context, dashboard, shot)}`);
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser?.close().catch(() => undefined);
    if (dashboard) await stopDashboard(dashboard.proc);
    releaseWorkDir();
  }
}

try {
  await main();
  console.log(`Screenshots written to ${OUT_DIR}`);
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
}
