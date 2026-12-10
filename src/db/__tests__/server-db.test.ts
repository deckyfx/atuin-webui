import { test, expect, beforeAll, afterAll } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getServerDb } from "../index";

const saved = Bun.env.ATUIN_SERVER_DB_PATH;
let dir = "";

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "server-db-test-"));
  for (const name of ["a.db", "b.db"]) new Database(join(dir, name)).close();
});

afterAll(() => {
  if (saved === undefined) delete Bun.env.ATUIN_SERVER_DB_PATH;
  else Bun.env.ATUIN_SERVER_DB_PATH = saved;
  rmSync(dir, { recursive: true, force: true });
});

test("the handle follows the configured database instead of the first one opened", () => {
  Bun.env.ATUIN_SERVER_DB_PATH = join(dir, "a.db");
  const a = getServerDb();
  expect(getServerDb()).toBe(a); // unchanged configuration reuses the handle

  // Now naming a file that does not exist: the cached handle on a.db must not
  // be reported as success.
  Bun.env.ATUIN_SERVER_DB_PATH = join(dir, "missing.db");
  expect(() => getServerDb()).toThrow();

  Bun.env.ATUIN_SERVER_DB_PATH = join(dir, "b.db");
  expect(getServerDb()).not.toBe(a);
});
