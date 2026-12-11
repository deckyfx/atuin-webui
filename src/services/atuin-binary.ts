import { join } from "node:path";
import { chmod, mkdir, rename, rm } from "node:fs/promises";
import { envConfig } from "../env-config";
import { compareVersions, isVersion } from "../lib/semver";

/** ATUIN_VERSION: fetched when none is installed, and the managed copy's minimum. */
export function defaultAtuinVersion(): string {
  return envConfig.ATUIN_VERSION;
}

interface TargetSpec {
  /** Rust target triple used in the release asset name. */
  triple: string;
}

/**
 * Maps the running platform to an atuin release target.
 *
 * musl is preferred on Linux: the binary is static, so it runs on a slim
 * Debian or Alpine image without matching the host's glibc.
 */
export function resolveTarget(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
): TargetSpec | null {
  if (platform === "linux") {
    if (arch === "x64") return { triple: "x86_64-unknown-linux-musl" };
    if (arch === "arm64") return { triple: "aarch64-unknown-linux-musl" };
  }
  if (platform === "darwin") {
    if (arch === "x64") return { triple: "x86_64-apple-darwin" };
    if (arch === "arm64") return { triple: "aarch64-apple-darwin" };
  }
  return null;
}

/**
 * Reads a response body, aborting once it exceeds `limit`.
 *
 * The point is to stop *before* allocating an oversized buffer, so a server
 * that lies about content-length cannot make this process hold the whole body
 * in memory first.
 */
async function readBounded(res: Response, limit: number, label: string): Promise<Uint8Array> {
  const reader = res.body?.getReader();
  if (!reader) throw new Error(`No response body for ${label}.`);

  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      throw new Error(`Download of ${label} exceeded the ${limit}-byte limit.`);
    }
    chunks.push(value);
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

/** Where a downloaded binary is kept: dashboard-owned and writable. */
export function managedBinPath(): string {
  return join(envConfig.RUNTIME_CONFIG_DIR, "bin", "atuin");
}

/** Where the resolved binary came from, for reporting. */
export type BinSource = "env" | "system" | "managed" | "missing";

export interface ResolvedBin {
  /** Absolute path, or "atuin" if nothing was found. */
  path: string;
  source: BinSource;
}

/**
 * Finds which `atuin` to run.
 *
 * 1. ATUIN_BIN — an operator's explicit choice always wins.
 * 2. A system install on PATH — what local development already uses, so the
 *    dashboard drives the same binary as the developer's own shell.
 * 3. A binary this dashboard downloaded — the fallback for a container or host
 *    where atuin was never installed.
 *
 * System is preferred over managed so a normal `bun run dev` needs no download
 * at all. To force the managed copy (say, a newer release than the system one),
 * set ATUIN_BIN to the path that {@link managedBinPath} reports.
 */
export async function findAtuinBin(): Promise<ResolvedBin> {
  const explicit = envConfig.ATUIN_BIN;
  if (explicit) return { path: explicit, source: "env" };

  // PATH passed explicitly: Bun.which otherwise keeps the PATH the process
  // started with and ignores later changes to it.
  const system = Bun.which("atuin", { PATH: Bun.env.PATH ?? "" });
  if (system) return { path: system, source: "system" };

  const managed = managedBinPath();
  if (await Bun.file(managed).exists()) return { path: managed, source: "managed" };

  return { path: "atuin", source: "missing" };
}

/** Convenience for callers that only need something to spawn. */
export async function resolveAtuinBin(): Promise<string> {
  return (await findAtuinBin()).path;
}

export interface InstallProgress {
  step: string;
  detail?: string;
}

/**
 * Serialises installs within this process.
 *
 * The install route is reachable over HTTP, so two requests can overlap. Even
 * with the atomic rename, concurrent runs would download and extract the same
 * archive twice for no benefit; chaining them makes the second wait and then
 * observe the first one's result.
 */
let installChain: Promise<unknown> = Promise.resolve();

/**
 * Downloads the atuin client from GitHub Releases and installs it.
 *
 * The published .sha256 is fetched and checked before anything is extracted or
 * marked executable: this code runs a downloaded binary, so an unverified
 * artefact would be a supply-chain hole rather than a convenience.
 *
 * @throws if the platform is unsupported, the download fails, or the digest
 *         does not match.
 */
export function installAtuin(
  version: string = defaultAtuinVersion(),
  onProgress: (p: InstallProgress) => void = () => {},
  options: { onlyIfOlder?: boolean } = {}
): Promise<{ path: string; version: string; installed: boolean }> {
  // With `onlyIfOlder` the comparison runs inside the queue, against the
  // binary as it is once every earlier install has finished: compared before
  // queueing, a startup floor upgrade could land after a newer release
  // installed from Doctor and downgrade it.
  const step = async () => {
    if (options.onlyIfOlder) {
      const installed = await binaryVersion(managedBinPath());
      if (installed !== null && compareVersions(installed, version) >= 0) {
        return { path: managedBinPath(), version: installed, installed: false };
      }
    }
    return { ...(await performInstall(version, onProgress)), installed: true };
  };
  const run = installChain.then(step, step);
  // The chain must not reject, or every later install inherits the failure.
  installChain = run.catch(() => undefined);
  return run;
}

async function performInstall(
  version: string,
  onProgress: (p: InstallProgress) => void
): Promise<{ path: string; version: string }> {
  const target = resolveTarget();
  if (!target) {
    throw new Error(
      `No atuin release for ${process.platform}/${process.arch}. Install atuin manually and set ATUIN_BIN.`
    );
  }

  // The version reaches this function from an HTTP body. Interpolating it
  // unchecked lets a caller steer the URL to any path on the host -- and the
  // sha256 does not help, because the digest is fetched from that same
  // attacker-chosen location. The result would be an arbitrary binary
  // downloaded, marked executable, and then run by this process.
  if (!isVersion(version)) {
    throw new Error(
      `Invalid atuin version ${JSON.stringify(version)}: expected a release like "18.20.1".`
    );
  }

  const asset = `atuin-${target.triple}.tar.gz`;
  const base = `https://github.com/atuinsh/atuin/releases/download/v${version}/${asset}`;

  // Bounded: without a timeout a stalled connection hangs the request handler
  // indefinitely, and this runs from an HTTP endpoint.
  const DOWNLOAD_TIMEOUT_MS = 120_000;

  onProgress({ step: "fetching checksum", detail: `${asset}.sha256` });
  const sumRes = await fetch(`${base}.sha256`, {
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
  });
  if (!sumRes.ok) {
    throw new Error(`Could not fetch checksum for atuin v${version} (${sumRes.status}).`);
  }
  // The file is "<hex>  <filename>"; take the digest only.
  const expected = (await sumRes.text()).trim().split(/\s+/)[0]?.toLowerCase();
  if (!expected || !/^[0-9a-f]{64}$/.test(expected)) {
    throw new Error("Checksum file was not a valid sha256 digest.");
  }

  onProgress({ step: "downloading", detail: asset });
  const binRes = await fetch(base, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  if (!binRes.ok) {
    throw new Error(`Download failed for atuin v${version} (${binRes.status}).`);
  }
  // Bounded before buffering: the response is read fully into memory, and an
  // unexpected redirect to something enormous would otherwise be an
  // out-of-memory crash rather than an error message. The real asset is ~40MB.
  const MAX_DOWNLOAD_BYTES = 200 * 1024 * 1024;
  const declared = Number(binRes.headers.get("content-length") ?? "0");
  if (declared > MAX_DOWNLOAD_BYTES) {
    throw new Error(
      `Refusing to download ${declared} bytes for ${asset}: over the ${MAX_DOWNLOAD_BYTES}-byte limit.`
    );
  }
  // Streamed with a running total rather than buffered whole and measured
  // afterwards: content-length is a claim the server makes, and an absent or
  // untruthful one would let an oversized body be fully materialised before
  // the check that rejects it.
  const bytes = await readBounded(binRes, MAX_DOWNLOAD_BYTES, asset);

  onProgress({ step: "verifying", detail: "sha256" });
  const actual = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
  if (actual !== expected) {
    throw new Error(
      `Checksum mismatch for ${asset}: expected ${expected}, got ${actual}. Refusing to install.`
    );
  }

  onProgress({ step: "extracting" });
  // Read in-process with Bun.Archive rather than by spawning `tar`: the
  // runtime image is distroless and has no tar, and the archive is already in
  // memory. Only the one entry needed is materialised, and nothing is written
  // to a scratch directory that a failure could leave behind.
  //
  // The release nests the binary one level down ("atuin-<triple>/atuin");
  // the top-level pattern covers a release that ever flattens it.
  const entries = await new Bun.Archive(bytes).files(["*/atuin", "atuin"]);
  const extracted = entries.values().next().value;
  if (!extracted) {
    throw new Error("Archive did not contain an `atuin` binary.");
  }

  await mkdir(join(envConfig.RUNTIME_CONFIG_DIR, "bin"), { recursive: true });

  // Staged beside the destination, then renamed. Writing straight to `dest`
  // is not atomic: a 39MB copy leaves the file truncated for most of its
  // duration, and any CLI call landing in that window executes a partial
  // binary. rename(2) within one filesystem is atomic, so readers see either
  // the old file or the complete new one.
  const dest = managedBinPath();
  const staged = `${dest}.incoming-${process.pid}-${Date.now().toString(36)}`;
  try {
    await Bun.write(staged, extracted);
    await chmod(staged, 0o755);
    await rename(staged, dest);
  } catch (err) {
    await rm(staged, { force: true });
    throw err;
  }

  onProgress({ step: "installed", detail: dest });
  return { path: dest, version };
}

/** What {@link upgradeManagedAtuin} did. */
export type ManagedUpgrade = "skipped" | "current" | "upgraded" | "failed";

/**
 * The release an atuin binary reports for `--version` (`atuin 18.25.1 (sha)`),
 * prerelease suffix included (`18.25.0-beta.1`), or null if it cannot say.
 * The suffix matters: compared without it, a beta looked like its stable
 * release, and a beta pin never matched the beta it installed, so every
 * start downloaded it again.
 */
export async function binaryVersion(path: string, timeoutMs = 10_000): Promise<string | null> {
  try {
    const proc = Bun.spawn([path, "--version"], { stdout: "pipe", stderr: "ignore" });
    // Bounded: Doctor awaits this, and a binary that never exits (a wrong
    // file, a hung wrapper) would otherwise hold the whole health report. The
    // deadline settles the probe itself: killing a wrapper that started a
    // child without `exec` leaves the child holding stdout open, so waiting
    // for EOF after the kill would still overrun.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<null>((done) => {
      timer = setTimeout(() => done(null), timeoutMs);
    });
    const read = Promise.all([new Response(proc.stdout).text(), proc.exited]);
    const outcome = await Promise.race([read, deadline]);
    clearTimeout(timer);
    if (outcome === null) {
      proc.kill();
      void proc.stdout.cancel().catch(() => undefined);
      read.catch(() => undefined);
      return null;
    }
    const [text, code] = outcome;
    if (code !== 0) return null;
    // The same shape performInstall accepts for a pin, ended by whitespace.
    return /(?:^|\s)v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?=\s|$)/m.exec(text)?.[1] ?? null;
  } catch {
    return null;
  }
}

/**
 * Raises the dashboard's own downloaded atuin to ATUIN_VERSION when it is
 * older. ATUIN_VERSION is a floor, not a pin.
 *
 * "Bump ATUIN_VERSION and restart to upgrade" was documented but never done:
 * the persisted binary was reused whatever its version, so an install that
 * first downloaded 18.23.0 kept it, and 18.23.0 cannot read records a newer
 * client wrote -- it reports them as a wrong encryption key. Never a
 * downgrade, though: a newer release installed from Doctor must survive the
 * next restart, and going back would reopen that same unreadable-records
 * problem. A prerelease ranks below its release (see compareVersions).
 *
 * Only the managed binary is touched; one supplied through ATUIN_BIN or PATH
 * is the operator's. The client's databases and key live elsewhere and are
 * not affected. A binary whose version cannot be read is replaced.
 *
 * @param install Injectable for tests.
 */
export async function upgradeManagedAtuin(
  install: (version: string) => Promise<{ installed?: boolean } | void> = (version) =>
    installAtuin(version, () => {}, { onlyIfOlder: true })
): Promise<ManagedUpgrade> {
  const bin = await findAtuinBin();
  if (bin.source !== "managed") return "skipped";
  const floor = defaultAtuinVersion();
  const installed = await binaryVersion(bin.path);
  try {
    if (installed !== null && compareVersions(installed, floor) >= 0) return "current";
    // Skipped inside the queue: a newer binary landed first (see installAtuin).
    const result = await install(floor);
    return result && result.installed === false ? "current" : "upgraded";
  } catch (err) {
    console.warn(
      `Could not replace the managed atuin with ${floor}: ${err instanceof Error ? err.message : String(err)}`
    );
    return "failed";
  }
}
