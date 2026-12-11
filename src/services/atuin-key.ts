import { readClientMeta } from "../db/history";
import { AtuinCli } from "./atuin-cli";
import { blake2b } from "../lib/blake2b";

/**
 * The atuin encryption key's public identity.
 *
 * The key itself never leaves this module: only its PASERK ID does, which is
 * a one-way hash. atuin prints the same `k4.lid.…` string when a record was
 * encrypted under a key the client does not hold, so comparing IDs is how two
 * machines are checked for the same key without revealing it.
 */

const base64url = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64url");

/**
 * The 32 raw key bytes from the text of atuin's key file, or null when it is
 * not a key atuin could load.
 *
 * Mirrors `Key::decode` (atuin v18.25.1,
 * crates/atuin-common/src/encryption/paseto_v4.rs): standard base64 of either
 * the raw 32 bytes (legacy files) or a msgpack encoding of them, an array16
 * of 32 integers (what atuin writes today) or a bin8 of length 32.
 */
export function decodeKeyFile(text: string): Uint8Array | null {
  const trimmed = text.trimEnd();
  if (!trimmed || !/^[A-Za-z0-9+/]+=*$/.test(trimmed)) return null;
  const buf = new Uint8Array(Buffer.from(trimmed, "base64"));
  if (buf.length === 32) return buf;

  // bin8: 0xc4, length, bytes.
  if (buf[0] === 0xc4) {
    return buf[1] === 32 && buf.length === 34 ? buf.slice(2) : null;
  }
  // array16: 0xdc, u16 length, then each element as a msgpack integer:
  // a positive fixint (one byte) or a uint8 (0xcc + byte). rmp's read_int
  // would take wider forms too, but a byte never needs one.
  if (buf[0] === 0xdc && buf[1] === 0 && buf[2] === 32) {
    const key = new Uint8Array(32);
    let at = 3;
    for (let i = 0; i < 32; i++) {
      const marker = buf[at];
      if (marker === undefined) return null;
      if (marker <= 0x7f) {
        key[i] = marker;
        at += 1;
      } else if (marker === 0xcc && buf[at + 1] !== undefined) {
        key[i] = buf[at + 1]!;
        at += 2;
      } else {
        return null;
      }
    }
    return at === buf.length ? key : null;
  }
  return null;
}

/**
 * The PASERK `k4.lid` ID of a v4 local key.
 *
 * Per the PASERK ID operation for versions 2, 4 and 6
 * (paseto-standard/paserk, operations/ID.md): with `h = "k4.lid."` and the
 * key's PASERK `p = "k4.local." + base64url(key)`, the ID is
 * `h + base64url(BLAKE2b-264(h || p))`, base64url without padding.
 *
 * @throws RangeError for a key that is not 32 bytes: PASERK refuses to
 *   serialise one, and an ID of it would match nothing atuin prints.
 */
export function paserkLocalId(key: Uint8Array): string {
  if (key.length !== 32) throw new RangeError(`A v4 local key is 32 bytes, got ${key.length}.`);
  const h = "k4.lid.";
  const p = `k4.local.${base64url(key)}`;
  return h + base64url(blake2b(new TextEncoder().encode(h + p), 33));
}

/**
 * The client's key ID, or null when it has no key yet (not logged in) or
 * atuin could not print one.
 *
 * The key comes from `atuin key --base64`, run like every other CLI call, so
 * atuin resolves `key_path` itself (its `~`, variables, relative anchoring)
 * and nothing here re-implements that. Only for a logged-in client: on one
 * without a key, `atuin key` would generate and save a new one. The key stays
 * in memory for the hash and is never returned or logged.
 *
 * @param read Where the key comes from; injectable for tests.
 */
export async function clientKeyId(
  read: () => Promise<string | null> = () => AtuinCli.keyBase64()
): Promise<string | null> {
  try {
    if (!readClientMeta().loggedIn) return null;
    const text = await read();
    const key = text ? decodeKeyFile(text) : null;
    return key ? paserkLocalId(key) : null;
  } catch {
    return null;
  }
}
