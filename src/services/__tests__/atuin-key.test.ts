import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clientKeyId, decodeKeyFile, paserkLocalId } from "../atuin-key";
import * as history from "../../db/history";

/** Official PASERK k4.lid vectors (paseto-standard/test-vectors, PASERK/k4.lid.json). */
const VECTORS = [
  {
    key: "0000000000000000000000000000000000000000000000000000000000000000",
    paserk: "k4.lid.bqltbNc4JLUAmc9Xtpok-fBuI0dQN5_m3CD9W_nbh559",
  },
  {
    key: "707172737475767778797a7b7c7d7e7f808182838485868788898a8b8c8d8e8f",
    paserk: "k4.lid.iVtYQDjr5gEijCSjJC3fQaJm7nCeQSeaty0Jixy8dbsk",
  },
  {
    key: "707172737475767778797a7b7c7d7e7f808182838485868788898a8b8c8d8e90",
    paserk: "k4.lid.-v0wjDR1FVxNT2to41Ay1P4_8X6HIxnybX1nZ1a4FCTm",
  },
];

const bytes = (hex: string) => new Uint8Array(Buffer.from(hex, "hex"));
const b64 = (data: number[] | Uint8Array) => Buffer.from(Uint8Array.from(data)).toString("base64");

/** A key file as atuin writes it today: base64 of a msgpack array16 of uints. */
function msgpackArrayFile(key: Uint8Array): string {
  const out = [0xdc, 0x00, 0x20];
  for (const b of key) out.push(...(b <= 0x7f ? [b] : [0xcc, b]));
  return `${b64(out)}\n`;
}

const root = mkdtempSync(join(tmpdir(), "atuin-key-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("paserkLocalId", () => {
  for (const [i, v] of VECTORS.entries()) {
    test(`k4.lid-${i + 1}`, () => {
      expect(paserkLocalId(bytes(v.key))).toBe(v.paserk);
    });
  }

  test("k4.lid-fail-1: a short key does not serialise", () => {
    expect(() => paserkLocalId(bytes("707172737475767778797a7b7c7d7e7f808182838485868788898a8b8c8d8e"))).toThrow();
  });
});

describe("decodeKeyFile", () => {
  const key = bytes(VECTORS[1]!.key);

  test("reads every format atuin's Key::decode accepts", () => {
    expect(decodeKeyFile(msgpackArrayFile(key))).toEqual(key);
    expect(decodeKeyFile(b64(key))).toEqual(key);
    expect(decodeKeyFile(b64([0xc4, 0x20, ...key]))).toEqual(key);
  });

  test("refuses what atuin would refuse", () => {
    expect(decodeKeyFile("")).toBeNull();
    expect(decodeKeyFile("not base64!")).toBeNull();
    expect(decodeKeyFile(b64(key.slice(0, 31)))).toBeNull();
    expect(decodeKeyFile(b64([0xc4, 0x1f, ...key.slice(0, 31)]))).toBeNull();
    // An array16 with a trailing byte, or an element wider than a byte.
    expect(decodeKeyFile(b64([...Buffer.from(msgpackArrayFile(key), "base64"), 0]))).toBeNull();
    expect(decodeKeyFile(b64([0xdc, 0x00, 0x20, 0xcd, 0x01, 0x00]))).toBeNull();
  });
});

describe("clientKeyId", () => {
  // atuin resolves key_path itself (`atuin key --base64`), so these feed the
  // printed key in directly; only "is the client logged in" is stubbed.
  let meta: ReturnType<typeof spyOn<typeof history, "readClientMeta">> | undefined;
  const loggedIn = (yes: boolean) => {
    meta = spyOn(history, "readClientMeta").mockReturnValue({ loggedIn: yes, hostId: undefined });
  };
  afterEach(() => meta?.mockRestore());

  test("is the PASERK ID of the key atuin prints", async () => {
    loggedIn(true);
    const printed = msgpackArrayFile(bytes(VECTORS[1]!.key));
    expect(await clientKeyId(async () => printed)).toBe(VECTORS[1]!.paserk);
  });

  test("is null when atuin prints nothing usable", async () => {
    loggedIn(true);
    expect(await clientKeyId(async () => null)).toBeNull();
    expect(await clientKeyId(async () => "garbage")).toBeNull();
    expect(
      await clientKeyId(async () => {
        throw new Error("atuin failed");
      })
    ).toBeNull();
  });

  test("shows a logged-out client's key when its atuin only reads keys", async () => {
    loggedIn(false);
    const printed = msgpackArrayFile(bytes(VECTORS[1]!.key));
    for (const line of ["atuin 18.20.0", "atuin 18.25.1 (abc123)", "atuin 19.0.0"]) {
      expect(await clientKeyId(async () => printed, async () => line)).toBe(VECTORS[1]!.paserk);
    }
  });

  test("never asks an older atuin for a logged-out client's key", async () => {
    // Before 18.20.0, `atuin key` on a client without one generates and saves
    // a new key; a prerelease of 18.20.0 and an unknown version count as older.
    loggedIn(false);
    for (const line of ["atuin 18.19.0", "atuin 18.20.0-beta.2", "atuin 18.20.0-beta.3", "atuin", null]) {
      let asked = false;
      expect(
        await clientKeyId(
          async () => {
            asked = true;
            return msgpackArrayFile(bytes(VECTORS[1]!.key));
          },
          async () => line
        )
      ).toBeNull();
      expect(asked).toBe(false);
    }
  });

  test("does not check the version for a logged-in client", async () => {
    loggedIn(true);
    let checked = false;
    const printed = msgpackArrayFile(bytes(VECTORS[1]!.key));
    expect(
      await clientKeyId(
        async () => printed,
        async () => {
          checked = true;
          return null;
        }
      )
    ).toBe(VECTORS[1]!.paserk);
    expect(checked).toBe(false);
  });
});
