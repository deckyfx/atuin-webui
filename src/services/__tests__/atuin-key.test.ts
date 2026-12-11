import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { clientKeyId, decodeKeyFile, keyFilePath, paserkLocalId } from "../atuin-key";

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
  test("is the PASERK ID of the key in the file", async () => {
    const path = join(root, "key");
    writeFileSync(path, msgpackArrayFile(bytes(VECTORS[1]!.key)));
    expect(await clientKeyId(path)).toBe(VECTORS[1]!.paserk);
  });

  test("is null for a missing or unreadable key", async () => {
    expect(await clientKeyId(join(root, "absent"))).toBeNull();
    const bad = join(root, "bad");
    writeFileSync(bad, "garbage");
    expect(await clientKeyId(bad)).toBeNull();
  });

  test("follows key_path in config.toml, a relative one from the config's folder", async () => {
    const config = join(root, "config.toml");
    writeFileSync(config, `key_path = "/elsewhere/key"\n`);
    expect(await keyFilePath(config)).toBe("/elsewhere/key");
    // atuin resolves a relative key_path against the folder holding config.toml.
    writeFileSync(config, `key_path = "relative/key"\n`);
    expect(await keyFilePath(config)).toBe(join(root, "relative/key"));
    // `~` and environment variables expand first, as atuin does.
    writeFileSync(config, `key_path = "~/.local/share/atuin/key"\n`);
    expect(await keyFilePath(config)).toBe(join(homedir(), ".local/share/atuin/key"));
    Bun.env.KEYFIX_TEST_DIR = "/srv/keys";
    writeFileSync(config, `key_path = "\${KEYFIX_TEST_DIR}/key"\n`);
    expect(await keyFilePath(config)).toBe("/srv/keys/key");
    delete Bun.env.KEYFIX_TEST_DIR;
    // `..` is kept as written: collapsing it changes the file behind a symlink.
    writeFileSync(config, `key_path = "/cfg/link/../key"\n`);
    expect(await keyFilePath(config)).toBe("/cfg/link/../key");
  });
});
