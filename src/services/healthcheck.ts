import { envConfig } from "../env-config";

/** Kept below Docker's default 30s probe timeout, so a hang reads as a failure. */
const TIMEOUT_MS = 3_000;

/**
 * The address a probe inside the same host or container should dial.
 *
 * A wildcard bind (0.0.0.0, ::) accepts loopback, and loopback is what a probe
 * running beside the server can always reach. A specific address is dialled
 * as-is, because the server is not listening on loopback in that case.
 *
 * A name such as `localhost` is dialled as the name, not pinned to 127.0.0.1:
 * the listener bound whatever the resolver gave first, which is ::1 on an
 * IPv6-first host, and the probe resolving it the same way reaches it.
 */
export function probeHost(host: string): string {
  const h = host.trim().replace(/^\[|\]$/g, "");
  if (h === "0.0.0.0" || h === "::" || h === "") return "127.0.0.1";
  return h.includes(":") ? `[${h}]` : h;
}

/**
 * Probes the running server's /health and returns a process exit code.
 *
 * Exists so the container needs no curl: the image is distroless, and the
 * dashboard binary is the only executable in it besides atuin.
 *
 * @returns 0 when the server answered 200, 1 otherwise.
 */
export async function runHealthcheck(): Promise<number> {
  const url = `http://${probeHost(envConfig.HOST)}:${envConfig.PORT}/health`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (res.ok) return 0;
    console.error(`healthcheck: ${url} returned ${res.status}`);
  } catch (err) {
    console.error(`healthcheck: ${url} unreachable: ${err instanceof Error ? err.message : String(err)}`);
  }
  return 1;
}
