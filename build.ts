/**
 * Production build for the Atuin Dashboard.
 *
 *   bun run build.ts                         every release target
 *   bun run build.ts --current               only this machine's target
 *   bun run build.ts --target=linux-arm64    named targets (repeatable, or comma-separated)
 *   bun run build.ts --skip-web              binaries only, no ./dist
 *
 * Stage 1 emits web assets to ./dist for a source-run deployment.
 * Stage 2 compiles standalone binaries to ./binaries and writes SHA256SUMS.
 *
 * Bun cross-compiles every target from any host, which is what lets the
 * Docker build produce an arm64 binary on an amd64 runner natively instead of
 * compiling under QEMU emulation.
 *
 * Migrations are embedded via src/db/migrations-embedded.ts, which imports the
 * .sql files with `type: "text"` so they survive into the single-file binary.
 * The manifest is regenerated first so it can never lag behind drizzle/.
 *
 * The version comes from package.json only (see resolveVersion); src/version.ts
 * imports the same field, so the binary and its file name cannot disagree.
 *
 * `bytecode` is deliberately off: src/server.ts awaits Migrator.run() at the
 * top level, which bytecode compilation does not support.
 *
 * The binary for the machine running the build is compiled ahead of time
 * (`aot`, Bun 1.5, experimental): JavaScript to machine code, for a much
 * faster start and less memory. It is also trimmed: with `aot`, `trim` sees
 * every Bun API the program calls and removes the rest (the CLI, the JIT,
 * the test runner, WebAssembly, workers, node:vm, bun:jsc on linux-x64;
 * BUILD_TRIM_LOG=1 prints the list). Elysia builds its handlers with
 * `new Function` at run time; they still run, interpreted, and measured as
 * fast as with the JIT kept. AOT cannot cross-compile, so every other
 * target is a regular executable with `trim`, which then only drops Bun's
 * own command-line tools (about 70 MB). Releases build each platform on its
 * own runner, so each gets AOT; BUILD_REQUIRE_AOT=1 refuses to fall back.
 * `--no-aot` builds this machine's binary the trimmed way too. Windows is
 * always trimmed: AOT is not used there.
 *
 * Bun 1.5.0's AOT drops the text loader when a build plugin is present (the
 * tailwind one is), turning `import sql from "./x.sql" with { type: "text" }`
 * into a path string: the embedded migrations would run file paths as SQL.
 * {@link embedText} loads those imports itself, ahead of the tailwind plugin.
 * scripts/smoke-binary.ts is what catches it if that ever breaks again.
 */
import { basename, resolve } from "node:path";
import type { BunPlugin } from "bun";
import twPlugin from "bun-plugin-tailwind";
import pkg from "./package.json" with { type: "json" };

type BunCrossTarget =
  | "bun-linux-x64"
  | "bun-linux-arm64"
  | "bun-darwin-x64"
  | "bun-darwin-arm64"
  | "bun-windows-x64";

interface BinaryTarget {
  /** Short name used on the command line and in Docker's TARGETARCH mapping. */
  name: string;
  target: BunCrossTarget;
  outfile: string;
}

const ENTRY = "./src/index.ts";

/**
 * Inlines `with { type: "text" }` imports as string modules, so they do not
 * depend on Bun's own text loader (lost under AOT with a plugin present; see
 * the header).
 */
const embedText: BunPlugin = {
  name: "embed-text",
  setup(build) {
    build.onResolve({ filter: /.*/ }, (args) =>
      args.with?.type === "text" ? { path: resolve(args.resolveDir, args.path), namespace: "embed-text" } : undefined
    );
    build.onLoad({ filter: /.*/, namespace: "embed-text" }, async (args) => ({
      contents: `export default ${JSON.stringify(await Bun.file(args.path).text())};`,
      loader: "js",
    }));
  },
};

const targets: BinaryTarget[] = [
  { name: "linux-x64", target: "bun-linux-x64", outfile: "./binaries/atuin-dashboard-linux-x64" },
  { name: "linux-arm64", target: "bun-linux-arm64", outfile: "./binaries/atuin-dashboard-linux-arm64" },
  { name: "macos-x64", target: "bun-darwin-x64", outfile: "./binaries/atuin-dashboard-macos-x64" },
  { name: "macos-arm64", target: "bun-darwin-arm64", outfile: "./binaries/atuin-dashboard-macos-arm64" },
  // Listed because hostTarget() can resolve to it; without an entry here
  // `--current` on Windows finds no target and exits.
  { name: "windows-x64", target: "bun-windows-x64", outfile: "./binaries/atuin-dashboard-windows-x64.exe" },
];

/** Maps the host to its release target, rather than assuming linux. */
function hostTarget(): BunCrossTarget | null {
  const arch = process.arch === "arm64" ? "arm64" : "x64";
  if (process.platform === "darwin") return `bun-darwin-${arch}` as BunCrossTarget;
  if (process.platform === "linux") return `bun-linux-${arch}` as BunCrossTarget;
  // Windows: only x64 is published.
  if (process.platform === "win32" && arch === "x64") return "bun-windows-x64";
  return null;
}

/**
 * The version stamped into the binary: package.json's, and nothing else.
 *
 * package.json is the single source of truth for the release: the binary,
 * the image tag and the GitHub release are all named from it, so a release is
 * cut by bumping one field. Deriving it from git tags instead would let the
 * three disagree.
 */
function resolveVersion(): string {
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(pkg.version)) {
    console.error(`package.json version ${JSON.stringify(pkg.version)} is not semver.`);
    process.exit(1);
  }
  return pkg.version;
}

/** Collects `--target=a,b` and `--target a` forms. */
function requestedTargets(argv: string[]): string[] {
  const names: string[] = [];
  argv.forEach((arg, i) => {
    if (arg.startsWith("--target=")) names.push(...arg.slice("--target=".length).split(","));
    else if (arg === "--target" && argv[i + 1]) names.push(...argv[i + 1]!.split(","));
  });
  return names.map((n) => n.trim()).filter(Boolean);
}

const argv = process.argv.slice(2);
const currentOnly = argv.includes("--current");
const skipWeb = argv.includes("--skip-web");
const noAot = argv.includes("--no-aot");
const requireAot = Bun.env.BUILD_REQUIRE_AOT === "1";

/** Whether `target` is built ahead of time here: this machine's own, not Windows. */
function aotFor(target: BunCrossTarget): boolean {
  return !noAot && target === hostTarget() && process.platform !== "win32";
}
const named = requestedTargets(argv);

let selected: BinaryTarget[];
if (named.length > 0) {
  const unknown = named.filter((n) => !targets.some((t) => t.name === n));
  if (unknown.length > 0) {
    console.error(`Unknown target(s): ${unknown.join(", ")}. Known: ${targets.map((t) => t.name).join(", ")}`);
    process.exit(1);
  }
  selected = targets.filter((t) => named.includes(t.name));
} else if (currentOnly) {
  const host = hostTarget();
  selected = targets.filter((t) => t.target === host);
  if (selected.length === 0) {
    console.error(`No Bun target for ${process.platform}/${process.arch}.`);
    process.exit(1);
  }
} else {
  selected = targets;
}

const version = resolveVersion();

const notAot = selected.filter((t) => !aotFor(t.target));
if (requireAot && notAot.length > 0) {
  console.error(
    `BUILD_REQUIRE_AOT=1, but ${notAot.map((t) => t.name).join(", ")} cannot be compiled ahead of time here ` +
      `(AOT builds only for this machine, ${hostTarget() ?? "unknown"}, and never for Windows).`
  );
  process.exit(1);
}

/** Only genuinely static values belong here. Paths and credentials vary per
 *  machine and are read at runtime through env-config.ts. */
const define = {
  "process.env.NODE_ENV": JSON.stringify("production"),
  "process.env.BUILD_TIME": JSON.stringify(new Date().toISOString()),
};

console.log(`🏗️  Building atuin-dashboard ${version}\n`);

// ─── Stage 0: migration manifest ────────────────────────────────────────────
console.log("📜 Regenerating embedded migration manifest...");
const embed = Bun.spawnSync(["bun", "run", "scripts/embed-migrations.ts"], {
  stdout: "inherit",
  stderr: "inherit",
});
if (embed.exitCode !== 0) {
  console.error("❌ Migration manifest generation failed.");
  process.exit(1);
}

console.log("\n🧹 Cleaning ./binaries" + (skipWeb ? "" : " and ./dist") + "...");
await Bun.$`rm -rf ./binaries ${skipWeb ? [] : ["./dist"]}`.quiet();
await Bun.$`mkdir -p ./binaries`.quiet();

// ─── Stage 1: web assets ────────────────────────────────────────────────────
if (!skipWeb) {
  console.log("🎨 Stage 1: building web assets → ./dist");
  const webResult = await Bun.build({
    entrypoints: [ENTRY],
    outdir: "./dist",
    target: "bun",
    minify: true,
    sourcemap: "external",
    plugins: [twPlugin],
    define: { ...define, "process.env.RUN_MODE": JSON.stringify("source") },
  });

  if (!webResult.success) {
    console.error("❌ Web asset build failed:");
    for (const log of webResult.logs) console.error(`   ${log.message}`);
    process.exit(1);
  }
  console.log(`   ✅ ${webResult.outputs.length} artefact(s)`);
}

// ─── Stage 2: binaries ──────────────────────────────────────────────────────
/**
 * Never read a bunfig.toml where the binary happens to run: one can name
 * preload scripts. Do read a .env there, as the README's binary instructions
 * expect: AOT would stop doing so by default, so both are said explicitly.
 */
const AUTOLOAD = { autoloadBunfig: false, autoloadDotenv: true } as const;

console.log("\n📦 Stage 2: compiling binaries → ./binaries");
let allPassed = true;
const sums: string[] = [];

for (const { target, outfile } of selected) {
  const aot = aotFor(target);
  process.stdout.write(`   ${target} (${aot ? "AOT" : "trimmed"})...`);

  const result = await Bun.build({
    entrypoints: [ENTRY],
    // AOT builds for this machine only: naming a target, even this machine's
    // own, asks it to cross-compile, which it cannot.
    compile: aot
      ? { outfile, aot: true, trim: { log: Bun.env.BUILD_TRIM_LOG === "1" }, ...AUTOLOAD }
      : { outfile, target, trim: true, ...AUTOLOAD },
    plugins: [embedText, twPlugin],
    minify: true,
    target: "bun",
    define: { ...define, "process.env.RUN_MODE": JSON.stringify("binary") },
  });

  if (!result.success) {
    console.log(" ❌");
    for (const log of result.logs) console.error(`      ${log.message}`);
    allPassed = false;
    continue;
  }
  // BUILD_TRIM_LOG=1: what trim removed, from the build's own notes.
  if (Bun.env.BUILD_TRIM_LOG === "1") {
    for (const log of result.logs) console.log(`\n      ${log.message}`);
  }

  // result.outputs[0].size reads 0 for compiled binaries; stat the file.
  const file = Bun.file(outfile);
  const digest = new Bun.CryptoHasher("sha256").update(await file.bytes()).digest("hex");
  // sha256sum's own format, so `sha256sum -c SHA256SUMS` verifies a download.
  sums.push(`${digest}  ${basename(outfile)}`);
  console.log(` ✅  (${(file.size / 1024 / 1024).toFixed(1)} MB)`);
}

if (!allPassed) {
  console.error("\n❌ One or more binary builds failed.");
  process.exit(1);
}

await Bun.write("./binaries/SHA256SUMS", sums.join("\n") + "\n");

console.log("\n🎉 Build successful!");
if (!skipWeb) console.log("   📂 Web assets: ./dist/");
console.log("   📂 Binaries:   ./binaries/ (with SHA256SUMS)");
console.log("\n⚠️  Verify the artefact, not the source tree:");
console.log("   run a binary from an unrelated directory to confirm the");
console.log("   embedded migrations and web assets resolve correctly.");
