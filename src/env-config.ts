import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import {
  describeLocation,
  locateServerDb,
  type LocatorFs,
  type ServerDbLocation,
} from "./lib/server-db-location";

/**
 * Synchronous on purpose: the location is read from property getters, and the
 * only file involved is a server.toml of about a kilobyte.
 */
const nodeLocatorFs: LocatorFs = {
  exists: (path) => existsSync(path),
  readText: (path) => {
    try {
      return readFileSync(path, "utf8");
    } catch (err) {
      // Only absence continues the search; a permission or I/O failure is
      // rethrown so the locator can report it instead of guessing past it.
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
  },
};

/** Which atuin client profile the dashboard drives. */
export type AtuinProfile = "live" | "sandbox";

/** Sign-in with an OpenID Connect provider, as configured; see EnvConfig.OIDC. */
export interface OidcSettings {
  /** The provider's issuer URL, exactly as its discovery document names it. */
  issuer: string;
  clientId: string;
  /** Empty for a public client, which PKCE alone protects. */
  clientSecret: string;
  /** The sign-in button's text. */
  buttonText: string;
  /**
   * The only addresses a sign-in may start at, as origins
   * (`http://atuin.home.lan`), from PUBLIC_URL; each comes back to the one it
   * started at. Empty when PUBLIC_URL is not set: then any address the
   * browser is at may start one, and the callback URLs registered at the
   * provider are what limit them.
   */
  publicUrls: string[];
}

/**
 * What the OIDC settings' errors call each field: the environment variable,
 * or the label on Settings › Authentication.
 */
export interface OidcFieldNames {
  /** Leads a "required" error: "OIDC_ENABLED is set" or "Sign-in with OIDC is on". */
  turnedOn: string;
  issuer: string;
  clientId: string;
  buttonText: string;
  publicUrl: string;
}

/** The names the environment variables give the fields. */
export const OIDC_ENV_NAMES: OidcFieldNames = {
  turnedOn: "OIDC_ENABLED is set",
  issuer: "OIDC_ISSUER",
  clientId: "OIDC_CLIENT_ID",
  buttonText: "OIDC_BUTTON_TEXT",
  publicUrl: "PUBLIC_URL",
};

/** The OIDC settings as typed: into the environment or on the Settings page. */
export interface OidcInput {
  issuer: string;
  clientId: string;
  clientSecret: string;
  buttonText: string;
  /** One origin or several, separated by commas; blank for any address. */
  publicUrl: string;
}

/**
 * One PUBLIC_URL entry as the origin browsers send, or an error. The value is
 * not echoed: a URL can carry a password.
 */
function publicOriginOf(entry: string, name = "PUBLIC_URL"): string {
  let url: URL;
  try {
    url = new URL(entry);
  } catch {
    throw new Error(`Invalid ${name}: expected an origin such as http://atuin.home.lan.`);
  }
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    /[?#]/.test(entry)
  ) {
    throw new Error(
      `Invalid ${name}: expected only a scheme and host, such as http://atuin.home.lan, with no path.`
    );
  }
  return url.origin;
}

/** The longest sign-in button text accepted. */
const OIDC_BUTTON_TEXT_MAX = 64;

/** Whether a URL host names this machine: localhost, 127.0.0.0/8 or ::1. */
export function isLoopbackHostname(hostname: string): boolean {
  const h = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return h === "localhost" || h === "::1" || /^127\.\d+\.\d+\.\d+$/.test(h);
}

/**
 * Runtime configuration for the dashboard.
 *
 * The dashboard never re-implements atuin's sync or crypto: it reads the
 * client's plaintext `history.db` and mutates through the `atuin` binary.
 * Credentials are therefore only needed to *bootstrap* a client that has
 * never logged in (a fresh container, or the sandbox). Once `meta.db` holds
 * a session token, sync needs no credentials at all.
 */
class EnvConfig {
  private static instance: EnvConfig;

  private constructor() {
    this.validate();
  }

  static getInstance(): EnvConfig {
    if (!EnvConfig.instance) {
      EnvConfig.instance = new EnvConfig();
    }
    return EnvConfig.instance;
  }

  private validate(): void {
    if (this.PROFILE !== "live" && this.PROFILE !== "sandbox") {
      throw new Error(
        `Invalid ATUIN_PROFILE: "${this.PROFILE}". Expected "live" or "sandbox".`
      );
    }

    // Touched during construction so a malformed value fails at startup with a
    // clear message, rather than on the first request that happens to read it.
    void this.PORT;
    void this.HOST;
    void this.TRUST_PROXY_HOPS;
    // OIDC is checked by server.ts once the database is up: settings saved
    // on the Settings page make the environment's irrelevant.

    if (this.KEY_INLINE && this.KEY_FILE) {
      throw new Error(
        "Set either ATUIN_KEY_FILE or ATUIN_KEY, not both. Prefer ATUIN_KEY_FILE."
      );
    }
  }

  /** Selects which client profile to drive. Defaults to the sandbox, so a
   *  misconfigured run cannot touch real history. */
  get PROFILE(): AtuinProfile {
    return (Bun.env.ATUIN_PROFILE ?? "sandbox") as AtuinProfile;
  }

  /** Client data dir: holds history.db, records.db, meta.db and key. */
  get CLIENT_DATA_DIR(): string {
    const explicit = Bun.env.ATUIN_CLIENT_DATA_DIR;
    if (explicit) return explicit;
    return this.PROFILE === "live"
      ? join(homedir(), ".local", "share", "atuin")
      : join(process.cwd(), "sandbox", "clients", "alpha", "data", "atuin");
  }

  /** Client config dir, passed to the binary as ATUIN_CONFIG_DIR. */
  get CLIENT_CONFIG_DIR(): string {
    const explicit = Bun.env.ATUIN_CLIENT_CONFIG_DIR;
    if (explicit) return explicit;
    return this.PROFILE === "live"
      ? join(homedir(), ".config", "atuin")
      : join(process.cwd(), "sandbox", "clients", "alpha", "config", "atuin");
  }

  /** Plaintext history, already decrypted by the client at sync time. */
  get HISTORY_DB_PATH(): string {
    return join(this.CLIENT_DATA_DIR, "history.db");
  }

  /** Holds the `session` token and `host_id` keys. */
  get META_DB_PATH(): string {
    return join(this.CLIENT_DATA_DIR, "meta.db");
  }

  /** XDG_DATA_HOME to hand the binary so it resolves CLIENT_DATA_DIR.
   *  See atuin crates/atuin-common/src/utils.rs data_dir(). */
  get XDG_DATA_HOME(): string {
    const dir = this.CLIENT_DATA_DIR;
    // atuin computes its data directory as XDG_DATA_HOME/atuin, so handing it
    // the parent only works when the last segment *is* "atuin". Otherwise the
    // dashboard reads one directory while the CLI writes to another —
    // ATUIN_CLIENT_DATA_DIR=/custom/path would have the dashboard read
    // /custom/path and every mutation land in /custom/atuin, silently.
    if (basename(dir) !== "atuin") {
      throw new Error(
        `ATUIN_CLIENT_DATA_DIR must end in "atuin" (got ${dir}). ` +
          `atuin derives its data directory as XDG_DATA_HOME/atuin, so any other ` +
          `name would point the CLI at a different directory than the dashboard reads.`
      );
    }
    return join(dir, "..");
  }

  /** Sync server address. Forwarded to every atuin CLI call as
   *  ATUIN_SYNC_ADDRESS, which atuin applies over config.toml's
   *  `sync_address` -- see atuinSettingOverrides. Unset, config.toml governs. */
  get SYNC_ADDRESS(): string | undefined {
    return Bun.env.ATUIN_SYNC_ADDRESS;
  }

  get USERNAME(): string | undefined {
    return Bun.env.ATUIN_USERNAME;
  }

  /** Bootstrap-only. Never needed once a session token exists. */
  get PASSWORD(): string | undefined {
    return Bun.env.ATUIN_PASSWORD;
  }

  /** Path to a file containing the bip39 key. Preferred over KEY_INLINE:
   *  keeps the secret at 0600 outside the repo. */
  get KEY_FILE(): string | undefined {
    return Bun.env.ATUIN_KEY_FILE;
  }

  /** Inline bip39 key. Container-bootstrap fallback only. */
  get KEY_INLINE(): string | undefined {
    return Bun.env.ATUIN_KEY;
  }

  /** Resolves the bootstrap key from file or inline, whichever is set. */
  async resolveKey(): Promise<string | undefined> {
    if (this.KEY_FILE) {
      let contents: string;
      try {
        contents = await Bun.file(this.KEY_FILE).text();
      } catch (err) {
        // Named explicitly: an unreadable key file otherwise surfaces as an
        // opaque login failure far from the actual misconfiguration.
        throw new Error(
          `Cannot read ATUIN_KEY_FILE ${this.KEY_FILE}: ${
            err instanceof Error ? err.message : String(err)
          }`,
          { cause: err }
        );
      }

      // Outside the catch: an empty file is a distinct problem from an
      // unreadable one, and wrapping it in the read handler reported it as a
      // read failure.
      const key = contents.trim();
      if (!key) {
        throw new Error(`ATUIN_KEY_FILE ${this.KEY_FILE} is empty.`);
      }
      return key;
    }
    return this.KEY_INLINE?.trim();
  }

  /**
   * Where the sync server's database is, and how that was learned.
   *
   * Recomputed on every read rather than cached: it is a stat and at most one
   * small file read, and caching would pin a "not found" from before the
   * server's volume finished mounting.
   *
   * @see locateServerDb for the precedence order.
   */
  get SERVER_DB_LOCATION(): ServerDbLocation {
    // Named explicitly rather than passing Bun.env whole: the locator's input
    // is then exactly the four variables it documents, and nothing else.
    return locateServerDb(
      {
        ATUIN_SERVER_DB_PATH: Bun.env.ATUIN_SERVER_DB_PATH,
        ATUIN_DB_PATH: Bun.env.ATUIN_DB_PATH,
        ATUIN_DB_URI: Bun.env.ATUIN_DB_URI,
        ATUIN_SERVER_CONFIG_DIR: Bun.env.ATUIN_SERVER_CONFIG_DIR,
      },
      nodeLocatorFs
    );
  }

  /** True when a sync-server SQLite database has been located. */
  get HAS_SERVER_DB(): boolean {
    return this.SERVER_DB_LOCATION.kind === "sqlite";
  }

  /**
   * Path to the sync server's own SQLite db, used for the user/session admin
   * views. Its `history.data` and `store.data` columns are E2E-encrypted and
   * can never yield command text -- that comes from {@link HISTORY_DB_PATH}.
   *
   * @throws when no SQLite database was located; the message says why.
   */
  get SERVER_DB_PATH(): string {
    const loc = this.SERVER_DB_LOCATION;
    if (loc.kind !== "sqlite") throw new Error(describeLocation(loc));
    return loc.path;
  }

  /**
   * Directory the dashboard owns for its own state: its SQLite database and
   * the migrations materialised out of the compiled binary.
   */
  get RUNTIME_CONFIG_DIR(): string {
    return (
      Bun.env.DASHBOARD_CONFIG_DIR ??
      join(homedir(), ".local", "share", "atuin-dashboard")
    );
  }

  /** The dashboard's own database. Never an atuin-owned file. */
  get APP_DB_PATH(): string {
    return Bun.env.DASHBOARD_DB_PATH ?? join(this.RUNTIME_CONFIG_DIR, "dashboard.db");
  }

  /**
   * atuin release to fetch when no binary is present, and the minimum a
   * downloaded one is raised to at startup (never a downgrade; see
   * upgradeManagedAtuin).
   *
   * Read at runtime rather than compiled in, so upgrading atuin is an env
   * change and a restart — not a dashboard image rebuild.
   *
   * The default tracks a release the dashboard is known to work against.
   * atuin changes its CLI between minor versions — 18.23 made `--before` and
   * `--dupkeep` mandatory on `history dedup`, which 18.20 does not accept at
   * all — so the code probes for the shape it needs rather than trusting this
   * number.
   */
  get ATUIN_VERSION(): string {
    return Bun.env.ATUIN_VERSION ?? "18.25.1";
  }

  /** Explicit path to an atuin binary, overriding discovery. */
  get ATUIN_BIN(): string | undefined {
    return Bun.env.ATUIN_BIN;
  }

  /**
   * Listen address. Loopback by default.
   *
   * Every endpoint is unauthenticated: the API deletes history across every
   * synced machine, accepts an account key, writes an executable to disk, and
   * returns command text that routinely contains tokens. Binding 0.0.0.0 hands
   * that to anyone on the network, so exposing it is an explicit choice —
   * set HOST=0.0.0.0 and put authentication in front.
   */
  get HOST(): string {
    return Bun.env.HOST ?? "127.0.0.1";
  }

  /**
   * Whether a trusted reverse proxy terminates TLS in front of this server.
   *
   * X-Forwarded-Proto is set by whoever sends the request, so honouring it
   * unconditionally lets a direct client claim TLS by typing the header. Only
   * an operator knows whether something trustworthy is actually in front.
   */
  get TRUST_PROXY_HEADERS(): boolean {
    const raw = Bun.env.TRUST_PROXY_HEADERS;
    return raw === "1" || raw?.toLowerCase() === "true";
  }

  /**
   * How many trusted reverse proxies sit in front, each appending to
   * X-Forwarded-For. The client is the entry this many places from the end;
   * with the default of 1 that is the address the single proxy saw. Set it to
   * 2 for a chain such as an edge proxy in front of a LAN proxy.
   *
   * It must match the real chain EXACTLY, in both directions. Too low judges
   * an inner proxy's private address. Too high judges an entry the client
   * wrote itself: with one proxy and a value of 2, a client sending
   * "X-Forwarded-For: 10.0.0.7" reaches us as "10.0.0.7, <its real address>"
   * and is judged as 10.0.0.7. Nothing here can detect a wrong count.
   */
  get TRUST_PROXY_HOPS(): number {
    const raw = Bun.env.TRUST_PROXY_HOPS;
    if (raw === undefined || raw === "") return 1;
    const hops = Number(raw);
    if (!Number.isInteger(hops) || hops < 1 || hops > 16) {
      throw new Error(`Invalid TRUST_PROXY_HOPS ${JSON.stringify(raw)}: expected 1-16.`);
    }
    return hops;
  }

  /** Explicit confirmation required before binding beyond loopback. */
  /** Whether HOST refers to the loopback interface. */
  get IS_LOOPBACK_HOST(): boolean {
    // The whole 127.0.0.0/8 block and IPv6 loopback, not just 127.0.0.1:
    // 127.0.0.2 is as local as 127.0.0.1, and ::1 is what an IPv6-first host
    // resolves "localhost" to. Both were refused as if they were public.
    return isLoopbackHostname(this.HOST);
  }

  /**
   * Accept the API token over plain HTTP from loopback and private-network
   * clients even when bound beyond loopback.
   *
   * The containerised local deployment needs it: inside a container the
   * server binds 0.0.0.0, and a request from the host's own browser arrives
   * from the Docker bridge, so without this nothing can sign in unless a TLS
   * proxy is in front. Public clients are still refused over plain HTTP.
   */
  get ALLOW_LOCAL_HTTP(): boolean {
    const raw = Bun.env.ALLOW_LOCAL_HTTP;
    return raw === "1" || raw?.toLowerCase() === "true";
  }

  get ALLOW_PUBLIC_BIND(): boolean {
    const raw = Bun.env.ALLOW_PUBLIC_BIND;
    return raw === "1" || raw?.toLowerCase() === "true";
  }

  get PORT(): number {
    const raw = Bun.env.PORT;
    // `undefined`, not falsy: PORT="" is a configured value and a mistake,
    // and treating it as unset silently binds the default instead of saying so.
    if (raw === undefined) return 3001;

    // parseInt("3001abc") is 3001 and parseInt("abc") is NaN, which Bun then
    // turns into a confusing listen error far from the actual mistake.
    const port = Number(raw);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`Invalid PORT ${JSON.stringify(raw)}: expected 1-65535.`);
    }
    return port;
  }

  /**
   * Sign-in with an OpenID Connect provider (Pocket ID or any other), or null
   * while OIDC_ENABLED is not set.
   *
   * Turned on, the issuer and the client ID are required, and a malformed
   * value stops the server at startup rather than at the first sign-in. The
   * issuer must be https (or http to this machine): the token endpoint
   * discovered from it receives the client secret. PUBLIC_URL is optional:
   * one origin or several separated by commas (a LAN name and a public one)
   * that sign-ins may start at, each exactly an origin since the callback URL
   * is built from it. Without it a sign-in starts at whatever address the
   * browser is at.
   */
  get OIDC(): OidcSettings | null {
    const raw = Bun.env.OIDC_ENABLED;
    if (!(raw === "1" || raw?.toLowerCase() === "true")) return null;
    return parseOidcSettings(
      {
        issuer: Bun.env.OIDC_ISSUER ?? "",
        clientId: Bun.env.OIDC_CLIENT_ID ?? "",
        clientSecret: Bun.env.OIDC_CLIENT_SECRET ?? "",
        buttonText: Bun.env.OIDC_BUTTON_TEXT ?? "",
        publicUrl: Bun.env.PUBLIC_URL ?? "",
      },
      OIDC_ENV_NAMES
    );
  }

  /**
   * OIDC_ENABLED set to 0, false or off: OIDC is off whatever the Settings
   * page saved. The way back to the password from the host, should a saved
   * provider ever stand in the way.
   */
  get OIDC_FORCED_OFF(): boolean {
    const raw = Bun.env.OIDC_ENABLED?.trim().toLowerCase();
    return raw === "0" || raw === "false" || raw === "off";
  }

  get NODE_ENV(): string {
    return Bun.env.NODE_ENV ?? "development";
  }
}

/**
 * OIDC settings as typed, checked: the issuer and client ID are required, the
 * issuer must be https (or http to this machine) since the token endpoint
 * discovered from it receives the client secret, and each allowed address
 * must be exactly an origin, since a callback URL is built from it.
 *
 * @param names What the errors call each field (environment variable or label).
 * @throws Error naming the field; values are never echoed (a URL can carry a password).
 */
export function parseOidcSettings(input: OidcInput, names: OidcFieldNames): OidcSettings {
  const issuer = input.issuer.trim();
  const clientId = input.clientId.trim();
  // Blank entries are skipped before the trailing slashes go, so "/" is
  // refused as malformed rather than taken for no PUBLIC_URL at all.
  const publicEntries = input.publicUrl
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => entry.replace(/\/+$/, ""));
  const missing = [
    [names.issuer, issuer],
    [names.clientId, clientId],
  ].filter(([, value]) => !value);
  if (missing.length > 0) {
    throw new Error(`${names.turnedOn}, but ${missing.map(([name]) => name).join(", ")} is not.`);
  }

  let issuerUrl: URL;
  try {
    issuerUrl = new URL(issuer);
  } catch {
    throw new Error(`Invalid ${names.issuer}: expected a URL such as https://id.example.com.`);
  }
  const secureIssuer =
    issuerUrl.protocol === "https:" ||
    (issuerUrl.protocol === "http:" && isLoopbackHostname(issuerUrl.hostname));
  // "?" and "#" are tested on the text: an empty query or fragment parses
  // to "", yet the issuer must still match the provider's name exactly.
  if (!secureIssuer || /[?#]/.test(issuer) || issuerUrl.username || issuerUrl.password) {
    throw new Error(
      `Invalid ${names.issuer}: it must be https (http only to this machine), with no query, fragment or user name.`
    );
  }

  // The parsed origins, so a default port written out (:443) or a trailing
  // slash matches the Origin header browsers send.
  const publicUrls = [...new Set(publicEntries.map((entry) => publicOriginOf(entry, names.publicUrl)))];

  const buttonText = input.buttonText.trim() || "Login with OIDC";
  if (buttonText.length > OIDC_BUTTON_TEXT_MAX) {
    throw new Error(`${names.buttonText} is longer than ${OIDC_BUTTON_TEXT_MAX} characters.`);
  }

  return { issuer, clientId, clientSecret: input.clientSecret, buttonText, publicUrls };
}

export const envConfig = EnvConfig.getInstance();
