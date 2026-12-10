import { describe, expect, test } from "bun:test";
import {
  locateServerDb,
  parseDbUri,
  readDbUriFromToml,
  type LocatorFs,
} from "../server-db-location";

/** An in-memory filesystem: path → contents. */
function fakeFs(files: Record<string, string> = {}): LocatorFs {
  return {
    exists: (p) => p in files,
    readText: (p) => files[p] ?? null,
  };
}

describe("parseDbUri", () => {
  test("reads the URI atuin's own docker example uses", () => {
    // The exact value from atuin's compose example and the running server.
    expect(parseDbUri("sqlite:///config/atuin.db")).toEqual({
      kind: "sqlite",
      path: "/config/atuin.db",
    });
  });

  test("drops sqlx query options", () => {
    expect(parseDbUri("sqlite:///config/atuin.db?mode=rwc")).toEqual({
      kind: "sqlite",
      path: "/config/atuin.db",
    });
  });

  test("accepts the bare sqlite: form", () => {
    expect(parseDbUri("sqlite:/srv/atuin.db")).toEqual({ kind: "sqlite", path: "/srv/atuin.db" });
  });

  test("a relative name is unsupported: it resolves against the server's cwd", () => {
    // atuin's image runs from WORKDIR /app, not /config, and this process
    // cannot see that directory -- so it must not guess.
    expect(parseDbUri("sqlite://atuin.db")?.kind).toBe("unsupported");
  });

  test("a literal percent sign does not throw", () => {
    expect(parseDbUri("sqlite:///data/100%/atuin.db")).toEqual({
      kind: "sqlite",
      path: "/data/100%/atuin.db",
    });
    expect(parseDbUri("sqlite:///data/a%20b.db")).toEqual({ kind: "sqlite", path: "/data/a b.db" });
    // Both at once: the bare "%" stays, the valid escape still decodes.
    expect(parseDbUri("sqlite:///data/100%/a%20b.db")).toEqual({
      kind: "sqlite",
      path: "/data/100%/a b.db",
    });
  });

  test("reports postgres as unsupported rather than unrecognised", () => {
    expect(parseDbUri("postgres://atuin:pw@db/atuin")).toEqual({
      kind: "unsupported",
      scheme: "postgres",
    });
    expect(parseDbUri("postgresql://db/atuin")).toEqual({ kind: "unsupported", scheme: "postgres" });
  });

  test("an in-memory database has no file to open", () => {
    expect(parseDbUri("sqlite::memory:")?.kind).toBe("unsupported");
  });

  test("?mode=memory is in-memory even though it names a file", () => {
    // sqlx keeps this database in process memory; a file of that name, if one
    // exists, is not the server's data and must not be opened.
    for (const q of ["mode=memory", "cache=shared&mode=memory", "mode=MEMORY", "mode=%6Demory"]) {
      expect(parseDbUri(`sqlite:///config/atuin.db?${q}`)?.kind).toBe("unsupported");
    }
    // File modes still resolve to the file.
    for (const q of ["mode=rwc", "mode=ro", "mode=rw"]) {
      expect(parseDbUri(`sqlite:///config/atuin.db?${q}`)).toEqual({
        kind: "sqlite",
        path: "/config/atuin.db",
      });
    }
  });

  test("garbage is null, so the search can continue", () => {
    expect(parseDbUri("")).toBeNull();
    expect(parseDbUri("/just/a/path.db")).toBeNull();
  });
});

describe("readDbUriFromToml", () => {
  test("reads a top-level db_uri", () => {
    expect(readDbUriFromToml('host = "0.0.0.0"\ndb_uri = "sqlite:///config/atuin.db"\n')).toBe(
      "sqlite:///config/atuin.db"
    );
  });

  test("a commented-out key is absent", () => {
    // The shape of the server.toml atuin writes on first start.
    expect(readDbUriFromToml('# db_uri = "postgres://..."\n')).toBeNull();
  });

  test("a malformed file is an error, not an absent key", () => {
    expect(() => readDbUriFromToml("db_uri = = =")).toThrow(/not valid TOML/);
  });
});

describe("locateServerDb precedence", () => {
  test("an explicit path wins over everything", () => {
    const loc = locateServerDb(
      { ATUIN_SERVER_DB_PATH: "/a.db", ATUIN_DB_PATH: "/b.db", ATUIN_DB_URI: "sqlite:///c.db" },
      fakeFs()
    );
    expect(loc).toEqual({ kind: "sqlite", path: "/a.db", source: "ATUIN_SERVER_DB_PATH" });
  });

  test("the legacy name still works", () => {
    expect(locateServerDb({ ATUIN_DB_PATH: "/b.db" }, fakeFs())).toEqual({
      kind: "sqlite",
      path: "/b.db",
      source: "ATUIN_DB_PATH",
    });
  });

  test("the server's own ATUIN_DB_URI is used when shared", () => {
    expect(locateServerDb({ ATUIN_DB_URI: "sqlite:///config/atuin.db" }, fakeFs())).toEqual({
      kind: "sqlite",
      path: "/config/atuin.db",
      source: "ATUIN_DB_URI",
    });
  });

  test("a postgres URI stops the search instead of falling through to a stray file", () => {
    // Showing a leftover SQLite file the server no longer uses would be worse
    // than showing nothing.
    const loc = locateServerDb(
      { ATUIN_DB_URI: "postgres://db/atuin", ATUIN_SERVER_CONFIG_DIR: "/config" },
      fakeFs({ "/config/atuin.db": "" })
    );
    expect(loc).toEqual({ kind: "unsupported", scheme: "postgres", source: "ATUIN_DB_URI" });
  });

  test("server.toml is read when the env is not shared", () => {
    const loc = locateServerDb(
      { ATUIN_SERVER_CONFIG_DIR: "/config" },
      fakeFs({ "/config/server.toml": 'db_uri = "sqlite:///config/other.db"' })
    );
    expect(loc).toEqual({ kind: "sqlite", path: "/config/other.db", source: "server.toml" });
  });

  test("falls back to atuin.db in the config dir only when it exists", () => {
    const env = { ATUIN_SERVER_CONFIG_DIR: "/config" };
    expect(locateServerDb(env, fakeFs({ "/config/atuin.db": "" }))).toEqual({
      kind: "sqlite",
      path: "/config/atuin.db",
      source: "conventional",
    });
    expect(locateServerDb(env, fakeFs())).toEqual({ kind: "none" });
  });

  test("nothing configured is none", () => {
    expect(locateServerDb({}, fakeFs())).toEqual({ kind: "none" });
  });

  test("an unreadable server.toml stops the search instead of guessing", () => {
    // A stale atuin.db next to an unreadable config must not be picked: the
    // config might point somewhere else entirely.
    const fs: LocatorFs = {
      exists: () => true,
      readText: () => {
        throw new Error("EACCES: permission denied");
      },
    };
    const loc = locateServerDb({ ATUIN_SERVER_CONFIG_DIR: "/config" }, fs);
    expect(loc.kind).toBe("unreadable");
  });

  test("a malformed server.toml stops the search instead of guessing", () => {
    // atuin's server will not start on it, so a leftover atuin.db beside it is
    // not known to be the server's database and must not be opened.
    const loc = locateServerDb(
      { ATUIN_SERVER_CONFIG_DIR: "/config" },
      fakeFs({ "/config/server.toml": "db_uri = = =", "/config/atuin.db": "" })
    );
    expect(loc.kind).toBe("unreadable");
  });

  test("a set but unrecognisable URI stops the search", () => {
    // "The first source that is set wins" -- including when it is wrong.
    const fs = fakeFs({ "/config/atuin.db": "" });
    const env = { ATUIN_DB_URI: "/config/atuin.db", ATUIN_SERVER_CONFIG_DIR: "/config" };
    expect(locateServerDb(env, fs).kind).toBe("unsupported");
    const toml = fakeFs({ "/config/server.toml": 'db_uri = "atuin.db"', "/config/atuin.db": "" });
    expect(locateServerDb({ ATUIN_SERVER_CONFIG_DIR: "/config" }, toml).kind).toBe("unsupported");
  });

  test("a db_uri of the wrong type is a broken setting, not an absent one", () => {
    const fs = fakeFs({
      "/config/server.toml": 'db_uri = ["sqlite:///config/real.db"]',
      "/config/atuin.db": "",
    });
    expect(locateServerDb({ ATUIN_SERVER_CONFIG_DIR: "/config" }, fs).kind).toBe("unreadable");
  });

  test("ATUIN_DB_URI and server.toml naming different databases is refused", () => {
    // Older servers obey the file, newer ones the environment: no single
    // order is right, so neither database is opened.
    const fs = fakeFs({ "/config/server.toml": 'db_uri = "sqlite:///config/other.db"' });
    const env = { ATUIN_DB_URI: "sqlite:///config/atuin.db", ATUIN_SERVER_CONFIG_DIR: "/config" };
    expect(locateServerDb(env, fs).kind).toBe("unsupported");
  });

  test("the same database spelled two ways is not a conflict", () => {
    const fs = fakeFs({ "/config/server.toml": 'db_uri = "sqlite:///config/atuin.db?mode=rwc"' });
    const env = { ATUIN_DB_URI: "sqlite:///config/atuin.db", ATUIN_SERVER_CONFIG_DIR: "/config" };
    expect(locateServerDb(env, fs)).toEqual({
      kind: "sqlite",
      path: "/config/atuin.db",
      source: "ATUIN_DB_URI",
    });
  });

  test("paths are compared literally: any other spelling is a conflict", () => {
    // No normalisation, on purpose -- see sameDatabase. The operator resolves
    // this by writing both settings the same way.
    const env = { ATUIN_DB_URI: "sqlite:///config/atuin.db", ATUIN_SERVER_CONFIG_DIR: "/config" };
    for (const spelling of ["/config/./atuin.db", "/config//atuin.db", "/config/atuin.db/"]) {
      const fs = fakeFs({ "/config/server.toml": `db_uri = "sqlite://${spelling}"` });
      expect(locateServerDb(env, fs).kind).toBe("unsupported");
    }
  });

  test("a different root stays a conflict: //nas is a network path, not /nas", () => {
    const fs = fakeFs({ "/config/server.toml": 'db_uri = "sqlite:///nas/share/atuin.db"' });
    const env = { ATUIN_DB_URI: "sqlite:////nas/share/atuin.db", ATUIN_SERVER_CONFIG_DIR: "/config" };
    expect(locateServerDb(env, fs).kind).toBe("unsupported");
  });

  test("a `..` spelling stays a conflict: after a symlink it is another file", () => {
    const fs = fakeFs({ "/config/server.toml": 'db_uri = "sqlite:///config/link/../atuin.db"' });
    const env = { ATUIN_DB_URI: "sqlite:///config/atuin.db", ATUIN_SERVER_CONFIG_DIR: "/config" };
    expect(locateServerDb(env, fs).kind).toBe("unsupported");
  });
});
