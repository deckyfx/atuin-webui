import { describe, expect, test } from "bun:test";
import { SyncHealthStore } from "../sync-health-store";
import { addRecord, serverFixture } from "./server-fixture";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 1);
const LAPTOP = Uint8Array.from({ length: 16 }, (_, i) => i);
const SERVER = new Uint8Array(16).fill(0xab);

describe("SyncHealthStore.get", () => {
  const f = serverFixture();
  f.sqlite.run("insert into users (username, email, password) values ('alice','a@x','h')");
  addRecord(f.sqlite, { userId: 1, host: LAPTOP, tag: "history", idx: 0, atMs: NOW - 2 * DAY, data: "abcd" });
  // Not a whole millisecond, as real atuin timestamps are not.
  addRecord(f.sqlite, { userId: 1, host: LAPTOP, tag: "history", idx: 1, atMs: NOW - DAY, atNs: 123_456, data: "abcdef" });
  addRecord(f.sqlite, { userId: 1, host: LAPTOP, tag: "kv", idx: 0, atMs: NOW - 90 * DAY });
  addRecord(f.sqlite, { userId: 1, host: SERVER, tag: "history", idx: 4, atMs: NOW - 45 * DAY });

  test("reports per host and tag: count, max idx, last record, payload bytes", async () => {
    const health = await SyncHealthStore.get(30, f.db, NOW);
    const [user] = health.users;
    expect(user?.username).toBe("alice");

    const laptop = user?.hosts.find((h) => h.host === "000102030405060708090a0b0c0d0e0f");
    expect(laptop).toBeDefined();
    expect(laptop?.tags.find((t) => t.tag === "history")).toEqual({
      tag: "history",
      records: 2,
      maxIdx: 1,
      lastRecord: NOW - DAY,
      payloadBytes: 10,
    });
  });

  test("last record is whole milliseconds, truncated from the stored nanoseconds", async () => {
    const health = await SyncHealthStore.get(30, f.db, NOW);
    const laptop = health.users[0]?.hosts.find((h) => h.host.startsWith("00"));
    const history = laptop?.tags.find((t) => t.tag === "history");
    expect(history?.lastRecord).toBe(NOW - DAY);
    expect(Number.isInteger(history?.lastRecord)).toBe(true);
    expect(Number.isInteger(laptop?.lastRecord)).toBe(true);
  });

  test("binary host ids render as hex", async () => {
    const health = await SyncHealthStore.get(30, f.db, NOW);
    expect(health.users[0]?.hosts.map((h) => h.host).sort()).toEqual([
      "000102030405060708090a0b0c0d0e0f",
      "ab".repeat(16),
    ]);
  });

  test("a host is stale by its newest record across tags, at the chosen threshold", async () => {
    const at30 = await SyncHealthStore.get(30, f.db, NOW);
    const stale30 = Object.fromEntries(at30.users[0]!.hosts.map((h) => [h.host.slice(0, 2), h.stale]));
    // The laptop's kv series is 90 days old, but it synced history yesterday.
    expect(stale30).toEqual({ "00": false, ab: true });
    expect(at30.users[0]?.staleHosts).toBe(1);

    const at60 = await SyncHealthStore.get(60, f.db, NOW);
    expect(at60.users[0]?.staleHosts).toBe(0);
  });
});

describe("SyncHealthStore.get, edges", () => {
  test("a host whose newest record is exactly the threshold old is stale; a millisecond newer is not", async () => {
    const f = serverFixture();
    f.sqlite.run("insert into users (username, email, password) values ('alice','a@x','h')");
    addRecord(f.sqlite, { userId: 1, host: LAPTOP, tag: "history", idx: 0, atMs: NOW - 7 * DAY });
    addRecord(f.sqlite, { userId: 1, host: SERVER, tag: "history", idx: 0, atMs: NOW - 7 * DAY + 1 });

    const health = await SyncHealthStore.get(7, f.db, NOW);
    const stale = Object.fromEntries(health.users[0]!.hosts.map((h) => [h.host.slice(0, 2), h.stale]));
    expect(stale).toEqual({ "00": true, ab: false });
  });

  test("a record a fraction of a millisecond newer than the threshold is fresh", async () => {
    const f = serverFixture();
    f.sqlite.run("insert into users (username, email, password) values ('alice','a@x','h')");
    addRecord(f.sqlite, { userId: 1, host: LAPTOP, tag: "history", idx: 0, atMs: NOW - 7 * DAY, atNs: 123_456 });

    const health = await SyncHealthStore.get(7, f.db, NOW);
    const host = health.users[0]!.hosts[0]!;
    expect(host.stale).toBe(false);
    expect(host.lastRecord).toBe(NOW - 7 * DAY);
  });

  test("records of an account that no longer exists are reported with no username", async () => {
    const f = serverFixture();
    f.sqlite.run("insert into users (username, email, password) values ('alice','a@x','h')");
    addRecord(f.sqlite, { userId: 1, host: LAPTOP, tag: "history", idx: 0, atMs: NOW - DAY });
    addRecord(f.sqlite, { userId: 9, host: SERVER, tag: "history", idx: 0, atMs: NOW - DAY });

    const health = await SyncHealthStore.get(30, f.db, NOW);
    expect(health.users.map((u) => [u.userId, u.username])).toEqual([
      [9, null],
      [1, "alice"],
    ]);
  });
});
