import type { ApiKeyRow } from "../db/app-schema";
import { ApiKeyStore } from "../stores/api-key-store";

/** The tag every key starts with, so one is recognisable in a leaked config or a log scanner. */
export const KEY_TAG = "adk_";

/** Characters of the random part kept for display. */
const PREFIX_LENGTH = 8;

/** Longest key name, in characters. */
export const MAX_KEY_NAME = 80;

/**
 * last_used_at is written at most this often per key: a write per request
 * would turn every read an agent makes into a database write, and "used in
 * the last minute" is as useful as "used this second".
 */
export const LAST_USED_RESOLUTION_MS = 60_000;

/** A well-formed key: the tag and 32 random bytes in base64url (43 characters). */
const KEY_SHAPE = /^adk_[A-Za-z0-9_-]{43}$/;

/** A key as listed: never the key or its hash. */
export interface ApiKeyView {
  id: number;
  name: string;
  /** The first characters after the tag, to tell keys apart. */
  prefix: string;
  createdAt: number;
  lastUsedAt: number | null;
  revoked: boolean;
  revokedAt: number | null;
}

/** A key that just authenticated a request. */
export interface ApiKeyIdentity {
  id: number;
  name: string;
  /** The owner it was minted under; see the schema. */
  owner: string | null;
}

/** What is stored for a key: SHA-256 hex of the whole key, tag included. */
export function keyHash(key: string): string {
  return new Bun.CryptoHasher("sha256").update(key).digest("hex");
}

/**
 * The bearer credential a request carries: null when it sends none, else the
 * key, or null as `key` when the header names the Bearer scheme but is not
 * one well-formed token (`Bearer`, `Bearer a b`).
 *
 * Only the Bearer scheme is read. Another scheme -- `Basic`, from a reverse
 * proxy that does its own password check and forwards the header -- is not
 * a credential for this API and must not stop the cookie from working.
 */
export function bearerCredential(request: Request): { key: string | null } | null {
  const header = request.headers.get("authorization");
  if (!header || !/^\s*bearer(?:\s|$)/i.test(header)) return null;
  const match = /^\s*bearer\s+(\S+)\s*$/i.exec(header);
  return { key: match?.[1] ?? null };
}

/** The listed form of a row. */
function view(row: ApiKeyRow): ApiKeyView {
  return {
    id: row.id,
    name: row.name,
    prefix: row.prefix,
    createdAt: row.createdAt,
    lastUsedAt: row.lastUsedAt,
    revoked: row.revokedAt !== null,
    revokedAt: row.revokedAt,
  };
}

/**
 * API keys: a credential per agent or script, each with full API access.
 *
 * The key itself exists only in the response that creates it. What is kept is
 * its hash (for lookup) and a short prefix (for the owner to recognise it),
 * so a copy of the database, a backup or the list endpoint yields no key.
 */
export class ApiKeys {
  /**
   * Mints a key and returns it with its listed form. The only time the key
   * is ever available: callers must hand it to the user now.
   *
   * @param name Already validated (non-empty, at most {@link MAX_KEY_NAME}).
   * @param owner The current owner, so the key lapses if that changes.
   * @param stillAuthorised Re-checks, inside the write transaction, that
   *   whatever authorised the request still holds; the key is not written
   *   (null) when it no longer does.
   */
  static create(
    name: string,
    owner: string,
    now = Date.now(),
    stillAuthorised: () => boolean = () => true
  ): (ApiKeyView & { key: string }) | null {
    const random = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
    const key = `${KEY_TAG}${random}`;
    const row = ApiKeyStore.createIf(
      { name, keyHash: keyHash(key), prefix: random.slice(0, PREFIX_LENGTH), owner, createdAt: now },
      stillAuthorised
    );
    return row ? { ...view(row), key } : null;
  }

  /** Every key, newest first, revoked ones included. */
  static list(): ApiKeyView[] {
    return ApiKeyStore.list().map(view);
  }

  /** Revokes a key; undefined when no key has that id. */
  static revoke(id: number, now = Date.now()): ApiKeyView | undefined {
    const row = ApiKeyStore.revoke(id, now);
    return row ? view(row) : undefined;
  }

  /**
   * The live key `presented` names, or null for a malformed, unknown or
   * revoked key.
   *
   * A lookup by hash rather than a comparison against each key: the hash of
   * a guess says nothing about how close it was, so timing leaks nothing a
   * constant-time compare would have protected.
   */
  static find(presented: string): ApiKeyIdentity | null {
    if (!KEY_SHAPE.test(presented)) return null;
    const row = ApiKeyStore.findLive(keyHash(presented));
    return row ? { id: row.id, name: row.name, owner: row.owner } : null;
  }

  /** The live (unrevoked) key with this id, or null. */
  static byId(id: number): ApiKeyIdentity | null {
    const row = ApiKeyStore.findLiveById(id);
    return row ? { id: row.id, name: row.name, owner: row.owner } : null;
  }

  /** Records that a key was used, at most once per {@link LAST_USED_RESOLUTION_MS}. */
  static recordUse(id: number, now = Date.now()): void {
    ApiKeyStore.touch(id, now, now - LAST_USED_RESOLUTION_MS);
  }
}
