import { describe, expect, test } from "bun:test";
import { UserStore } from "../user-store";
import { addRecord, serverFixture } from "./server-fixture";

const HOST = new Uint8Array(16).fill(7);

/** Two users, each with a session, records and legacy v1 history rows. */
function seeded() {
  const f = serverFixture();
  f.sqlite.run("insert into users (username, email, password) values ('alice','a@x','h'), ('bob','b@x','h')");
  f.sqlite.run("insert into sessions (user_id, token) values (1,'t1'), (1,'t2'), (2,'t3')");
  for (const [userId, n] of [[1, 3], [2, 1]] as const) {
    for (let i = 0; i < n; i++) {
      f.sqlite.run(
        `insert into history (client_id, user_id, hostname, timestamp, data) values ('c${userId}${i}', ${userId}, 'h', '2023-01-01', 'enc')`
      );
    }
  }
  addRecord(f.sqlite, { userId: 1, host: HOST, tag: "history", idx: 0, atMs: 1 });
  addRecord(f.sqlite, { userId: 1, host: HOST, tag: "history", idx: 1, atMs: 2 });
  addRecord(f.sqlite, { userId: 2, host: HOST, tag: "kv", idx: 0, atMs: 3 });
  return f;
}

const countOf = (f: ReturnType<typeof seeded>, table: string, userId: number): number =>
  f.sqlite.query<{ n: number }, []>(`select count(*) as n from ${table} where user_id = ${userId}`).get()?.n ?? -1;

describe("UserStore.deletePreview", () => {
  test("includes the legacy v1 history rows the delete removes", async () => {
    const f = seeded();
    expect(await UserStore.deletePreview(1, f.db)).toEqual({
      sessions: 2,
      records: 2,
      legacyHistory: 3,
    });
  });

  test("null for an unknown user", async () => {
    expect(await UserStore.deletePreview(99, seeded().db)).toBeNull();
  });
});

describe("UserStore.delete", () => {
  test("removes sessions, records and legacy history with the user, and only theirs", async () => {
    const f = seeded();
    const scope = await UserStore.deletePreview(1, f.db);
    expect(scope).not.toBeNull();
    expect(await UserStore.delete(1, scope!, f.db)).toBe("deleted");

    for (const table of ["sessions", "store", "history"]) {
      expect(countOf(f, table, 1)).toBe(0);
      // The other account is untouched.
      expect(countOf(f, table, 2)).toBeGreaterThan(0);
    }
    expect(f.sqlite.query("select id from users").all()).toEqual([{ id: 2 }]);
  });

  test("refuses, and deletes nothing, when legacy history moved since the preview", async () => {
    const f = seeded();
    const scope = await UserStore.deletePreview(1, f.db);
    // A preview that predates the legacy rows: the confirmation would not
    // have shown them, so the delete must not go ahead.
    const stale = { ...scope!, legacyHistory: scope!.legacyHistory - 1 };
    // The declared result, not a thrown rollback: the route maps it to a
    // fresh preview, and a rejection is reserved for real database failures.
    expect(await UserStore.delete(1, stale, f.db)).toBe("scope-changed");

    expect(countOf(f, "history", 1)).toBe(3);
    expect(countOf(f, "store", 1)).toBe(2);
    expect(countOf(f, "sessions", 1)).toBe(2);
  });
});
