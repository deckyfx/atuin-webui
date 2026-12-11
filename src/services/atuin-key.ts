import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { blake2b } from "../lib/blake2b";
import { envConfig } from "../env-config";

/**
 * The atuin encryption key's public identity, and where the key lives.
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

/** `~` at the start and `$VAR` / `${VAR}` expanded; an unset variable stays as written. */
function expandPath(value: string): string {
  const home = value === "~" || value.startsWith("~/") ? homedir() + value.slice(1) : value;
  return home.replace(/\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/g, (whole, braced, bare) => {
    const v = Bun.env[(braced ?? bare) as string];
    return v === undefined ? whole : v;
  });
}

/**
 * The key file atuin would load: `key_path` from the client's config.toml,
 * else `key` in the client's data folder (atuin's default). As atuin reads it
 * (`RelativeTo<ConfigDir>` in settings.rs): a leading `~` and `$VAR` /
 * `${VAR}` are expanded first, then a relative path is anchored at the folder
 * holding that config.toml. The path is joined as written, not normalised,
 * because `..` after a symlinked folder means something else once collapsed.
 */
export async function keyFilePath(
  configPath: string = join(envConfig.CLIENT_CONFIG_DIR, "config.toml")
): Promise<string> {
  try {
    const value = (Bun.TOML.parse(await Bun.file(configPath).text()) as Record<string, unknown>).key_path;
    if (typeof value === "string" && value.trim()) {
      const expanded = expandPath(value.trim());
      return isAbsolute(expanded) ? expanded : `${dirname(configPath)}/${expanded}`;
    }
  } catch {
    // No config, or not readable: atuin falls back to the default too.
  }
  return join(envConfig.CLIENT_DATA_DIR, "key");
}

/**
 * The client's key ID, or null when there is no readable key (a client that
 * never logged in, or a file atuin could not load either).
 *
 * @param path The key file; the client's own by default. Injectable for tests.
 */
export async function clientKeyId(path?: string): Promise<string | null> {
  try {
    const key = decodeKeyFile(await Bun.file(path ?? (await keyFilePath())).text());
    return key ? paserkLocalId(key) : null;
  } catch {
    return null;
  }
}
