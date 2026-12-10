import { isAbsolute, join } from "node:path";

/**
 * Where the sync server's database path was learned from, in precedence order.
 *
 * - `ATUIN_SERVER_DB_PATH` / `ATUIN_DB_PATH`: a plain filesystem path, set for
 *   the dashboard specifically (the second is the legacy name).
 * - `ATUIN_DB_URI`: atuin server's *own* variable. When the dashboard runs
 *   beside the server it can share the server's env and volume, so the path is
 *   configured once, in one place, by the thing that owns the database.
 * - `server.toml`: the `db_uri` key from the server's config file, for a
 *   deployment that sets it there instead of in the environment.
 * - `conventional`: `atuin.db` in the server's config directory, which is
 *   where atuin's own docs and compose example put the SQLite file.
 */
export type ServerDbSource =
  | "ATUIN_SERVER_DB_PATH"
  | "ATUIN_DB_PATH"
  | "ATUIN_DB_URI"
  | "server.toml"
  | "conventional";

export type ServerDbLocation =
  /** A SQLite file the admin pages can open. */
  | { kind: "sqlite"; path: string; source: ServerDbSource }
  /** Configured, but on a backend the dashboard cannot read (Postgres). */
  | { kind: "unsupported"; scheme: string; source: ServerDbSource }
  /**
   * The server's config file exists but could not be read or parsed.
   * Reported rather than skipped: falling through to the conventional atuin.db
   * could show a stale database the server's real config no longer points at.
   */
  | { kind: "unreadable"; path: string; reason: string }
  /** Nothing configured and nothing found: the admin pages stay hidden. */
  | { kind: "none" };

/** The result of reading a `db_uri`, before its source is attached. */
export type ParsedDbUri =
  | { kind: "sqlite"; path: string }
  | { kind: "unsupported"; scheme: string };

/** The environment variables the locator reads. */
export interface ServerDbEnv {
  ATUIN_SERVER_DB_PATH?: string;
  ATUIN_DB_PATH?: string;
  ATUIN_DB_URI?: string;
  /** The server's config directory (its ATUIN_CONFIG_DIR, `/config` in atuin's image). */
  ATUIN_SERVER_CONFIG_DIR?: string;
}

/** Filesystem access, injected so the precedence rules are testable without disk. */
export interface LocatorFs {
  exists(path: string): boolean;
  /**
   * Returns null when the file does not exist, and THROWS on any other
   * failure (permission, I/O). The two must stay distinct: absence lets the
   * search continue, an unreadable file must stop it.
   */
  readText(path: string): string | null;
}

/**
 * Decodes valid %XX escapes and leaves anything else literal, as sqlx does.
 *
 * decodeURIComponent is all-or-nothing: one bare "%" ("/data/100%/a%20b.db")
 * makes it throw, and falling back to the raw string would also skip the
 * valid "%20" -- naming a different file than the server opens. Each run of
 * escapes is decoded on its own, and a run that is not valid UTF-8 is kept.
 */
function decodePercentEscapes(raw: string): string {
  return raw.replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run;
    }
  });
}

/**
 * Parses an sqlx-style database URI as atuin server accepts it.
 *
 * sqlx strips `sqlite://` (or the bare `sqlite:` form) and treats the rest, up
 * to any query string, as a file name, so `sqlite:///config/atuin.db?mode=rwc`
 * is the absolute path `/config/atuin.db`.
 *
 * A RELATIVE name is reported as unsupported. sqlx resolves it against the
 * server process's working directory -- `/app` in atuin's own image, not its
 * config directory -- which this process cannot see. Guessing would open a
 * different file than the server uses.
 *
 * @returns null for an empty or unrecognisable value.
 */
export function parseDbUri(uri: string): ParsedDbUri | null {
  const trimmed = uri.trim();
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(trimmed)?.[1]?.toLowerCase();
  if (!scheme) return null;

  if (scheme === "sqlite") {
    const rest = trimmed.slice("sqlite:".length).replace(/^\/\//, "");
    const queryAt = rest.indexOf("?");
    const name = decodePercentEscapes(queryAt === -1 ? rest : rest.slice(0, queryAt));
    // The query is read, not just dropped: `?mode=memory` names a file but
    // tells sqlx to keep the database in process memory, so the file (if one
    // exists) is not the server's data, and opening it read-write would let a
    // session revoke "succeed" against the wrong database. File modes such as
    // rwc, rw and ro are fine.
    const query = new URLSearchParams(queryAt === -1 ? "" : rest.slice(queryAt + 1));
    const inMemory = query.getAll("mode").some((m) => m.trim().toLowerCase() === "memory");
    // `sqlite::memory:` is the other sqlx spelling of the same thing: an
    // in-memory database lives and dies inside the server process.
    if (!name || name === ":memory:" || inMemory) {
      return { kind: "unsupported", scheme: "sqlite (in-memory)" };
    }
    if (!isAbsolute(name)) {
      return { kind: "unsupported", scheme: `sqlite with a relative path ("${name}")` };
    }
    return { kind: "sqlite", path: name };
  }

  // atuin's default backend. Reported by name rather than as "unrecognised",
  // so the operator learns that the configuration is fine and the dashboard
  // is what lacks support.
  if (scheme === "postgres" || scheme === "postgresql") {
    return { kind: "unsupported", scheme: "postgres" };
  }
  return { kind: "unsupported", scheme };
}

/**
 * Reads the top-level `db_uri` from a server.toml body.
 *
 * Returns null when the key is absent or commented out, which is the state of
 * the file atuin writes on first start, so that the search can continue.
 *
 * @throws When the file is not valid TOML. That is not "absent": atuin's
 * server refuses to start on it, so which database it means is unknown, and
 * falling through to the conventional atuin.db would guess -- read-write.
 */
export function readDbUriFromToml(text: string): string | null {
  let parsed: unknown;
  try {
    parsed = Bun.TOML.parse(text);
  } catch (err) {
    throw new Error(`not valid TOML: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const value = (parsed as Record<string, unknown>).db_uri;
  if (value === undefined) return null;
  // Present but not a string (an array, a table, a number) is a broken
  // setting, not an absent one: atuin requires a string, so the server's
  // database is unknown and falling back to atuin.db would guess.
  if (typeof value !== "string") throw new Error(`db_uri must be a string, got ${typeof value}`);
  return value.trim() ? value : null;
}

/**
 * Whether two db URIs name the same database, compared literally after
 * parseDbUri (which drops query options such as `?mode=rwc`).
 *
 * Deliberately no path normalisation. Every "harmless" rewrite turned out to
 * have a case where it is not: `..` after a symlink, a `//` UNC root, a
 * trailing `/` that demands a directory. A literal comparison has no such
 * case; its only cost is that two spellings of one file are refused as a
 * conflict, which the operator fixes by writing them the same way.
 */
function sameDatabase(a: string, b: string): boolean {
  return JSON.stringify(parseDbUri(a)) === JSON.stringify(parseDbUri(b));
}

/**
 * Finds the sync server's database, trying each source in precedence order.
 *
 * The first source that is *set* wins, even if it names Postgres: falling
 * through to a lower-precedence SQLite file in that case would show data from
 * a database the server is not using, which is worse than showing none.
 */
export function locateServerDb(env: ServerDbEnv, fs: LocatorFs): ServerDbLocation {
  const explicit = env.ATUIN_SERVER_DB_PATH?.trim();
  if (explicit) return { kind: "sqlite", path: explicit, source: "ATUIN_SERVER_DB_PATH" };

  const legacy = env.ATUIN_DB_PATH?.trim();
  if (legacy) return { kind: "sqlite", path: legacy, source: "ATUIN_DB_PATH" };

  const configDir = env.ATUIN_SERVER_CONFIG_DIR?.trim() || undefined;

  // server.toml is read even when ATUIN_DB_URI is set, to detect a conflict.
  // A file that cannot be read or parsed leaves the server's own setting
  // unknown, so it stops the search either way.
  let uri: string | null = null;
  if (configDir) {
    const tomlPath = join(configDir, "server.toml");
    try {
      const toml = fs.readText(tomlPath);
      uri = toml === null ? null : readDbUriFromToml(toml);
    } catch (err) {
      return {
        kind: "unreadable",
        path: tomlPath,
        reason: err instanceof Error ? err.message : String(err),
      };
    }
  }

  // Set means decided: a value that is not a recognisable URI stops the
  // search like any other set source, rather than letting a lower-precedence
  // atuin.db stand in for a database the server is not using.
  const envUri = env.ATUIN_DB_URI?.trim();
  if (envUri) {
    // Which of the two the server obeys depends on its version: before
    // v18.24.2 server.toml overrode the environment, since then the
    // environment wins. When they name different databases, no order chosen
    // here is right for every server, so refuse rather than risk deleting
    // users in a database the server is not using.
    if (uri && !sameDatabase(envUri, uri)) {
      return {
        kind: "unsupported",
        scheme:
          "conflicting ATUIN_DB_URI and server.toml db_uri (which one the server " +
          "uses depends on its version; make them agree, or set ATUIN_SERVER_DB_PATH)",
        source: "ATUIN_DB_URI",
      };
    }
    const fromEnv = parseDbUri(envUri);
    return fromEnv
      ? { ...fromEnv, source: "ATUIN_DB_URI" }
      : { kind: "unsupported", scheme: "an unrecognised URI", source: "ATUIN_DB_URI" };
  }

  if (configDir) {
    if (uri) {
      const fromToml = parseDbUri(uri);
      return fromToml
        ? { ...fromToml, source: "server.toml" }
        : { kind: "unsupported", scheme: "an unrecognised URI", source: "server.toml" };
    }

    // Only offered when the file actually exists. A guessed path that is
    // missing would report "cannot open" for a database nobody configured.
    const conventional = join(configDir, "atuin.db");
    if (fs.exists(conventional)) {
      return { kind: "sqlite", path: conventional, source: "conventional" };
    }
  }

  return { kind: "none" };
}

/** One-line, operator-facing account of a location, for Doctor and errors. */
export function describeLocation(loc: ServerDbLocation): string {
  switch (loc.kind) {
    case "sqlite":
      return loc.source === "conventional"
        ? `${loc.path} (found in the server's config directory)`
        : `${loc.path} (from ${loc.source})`;
    case "unsupported":
      return (
        `The sync server uses ${loc.scheme} (from ${loc.source}). The admin pages ` +
        `read SQLite only, so Users, Sessions and Activity stay hidden.`
      );
    case "unreadable":
      return (
        `Cannot read the server's config at ${loc.path} (${loc.reason}). ` +
        `Not guessing a database while the server's own setting is unknown.`
      );
    case "none":
      return (
        "Not configured. Optional: only the Users, Sessions and Activity pages need it. " +
        "Share the server's ATUIN_DB_URI and volume, or set ATUIN_SERVER_DB_PATH."
      );
  }
}
