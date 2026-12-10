/**
 * Process entry point.
 *
 * Handles the flags that must NOT start a server before loading one. The
 * server module migrates the dashboard's database and binds a port as soon as
 * it is imported, so it is loaded dynamically, and only when actually serving:
 * a container healthcheck that ran migrations on every probe would contend
 * with the live process for the database lock.
 */
import { APP_VERSION } from "./version";

const args = new Set(Bun.argv.slice(2));

if (args.has("--version") || args.has("-v")) {
  console.log(APP_VERSION);
  process.exit(0);
}

if (args.has("--healthcheck")) {
  const { runHealthcheck } = await import("./services/healthcheck");
  process.exit(await runHealthcheck());
}

await import("./server");
