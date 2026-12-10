import { readClientSession } from "../db/history";
import { LoginSessionStore, OwnerStore } from "../stores/account-store";
import {
  clearedSessionCookie,
  clientAddressOf,
  isAuthorised,
  newSessionId,
  readSessionCookie,
  SESSION_MAX_AGE_S,
  sessionCookie,
  sessionIdHash,
  transportAllowed,
} from "./auth";
import { checkCredentials, usernameForSession } from "./sync-server";

/**
 * "setup": no owner can be established (the client is not logged in, or who
 * it is logged in as cannot be confirmed), so only the setup token gets in.
 * "login": an owner exists, and signs in with their atuin password.
 */
export type SessionMode = "setup" | "login";

/** How a request was let in, or that it was not. */
export type Authentication =
  | { ok: false }
  | { ok: true; via: "token" }
  | {
      ok: true;
      via: "session";
      /** Set-Cookie renewing the sign-in, when it was due; else null. */
      renewal: string | null;
    };

/** Outcome of a password sign-in attempt. */
export type SignInResult =
  | { ok: true; cookie: string }
  | { ok: false; reason: "transport" | "setup" }
  | { ok: false; reason: "throttled"; retryAfterS: number }
  | { ok: false; reason: "refused" };

/**
 * The one message for every refused sign-in. Which half was wrong is never
 * said: telling "not the owner" from "wrong password" would let anyone find
 * the owner's username first and then spend their attempts on the password.
 */
export const SIGN_IN_REFUSED =
  "Sign-in failed: the username or password is wrong, or the sync server could not be reached.";

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const SESSION_LIFETIME_MS = SESSION_MAX_AGE_S * 1000;

/**
 * A session is renewed at most this often. Renewing on every request would be
 * a database write per API call for no gain: a 400-day cookie loses nothing
 * by being refreshed a day late.
 */
const RENEW_AFTER_MS = DAY_MS;

/** How long a failed owner lookup is remembered before asking the server again. */
const OWNER_RETRY_MS = MINUTE_MS;

/** SHA-256 hex, for fingerprinting the client's session token. */
function sha256(text: string): string {
  return new Bun.CryptoHasher("sha256").update(text).digest("hex");
}

/**
 * Whether two atuin usernames name the same account. atuin's sync server
 * keeps usernames unique case-insensitively (a unique index on
 * LOWER(username), postgres and sqlite alike), so case cannot separate two
 * accounts. The sync server still checks the password against the name as
 * typed, so this never widens what it accepts.
 */
export function sameAccount(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/**
 * Failed sign-ins per client address: after {@link LoginThrottle.MAX_FAILURES}
 * inside the window, that address is refused outright for the lockout.
 *
 * In memory on purpose: a restart clearing it costs an attacker a restart they
 * cannot cause, and a table would be a write per guess.
 */
export class LoginThrottle {
  static readonly MAX_FAILURES = 5;
  static readonly WINDOW_MS = 15 * MINUTE_MS;
  static readonly LOCKOUT_MS = 15 * MINUTE_MS;
  /** Bound on tracked addresses, so a spray from many addresses cannot grow it forever. */
  private static readonly MAX_TRACKED = 10_000;

  private static readonly entries = new Map<string, { failures: number[]; lockedUntil: number }>();

  /** Seconds until `key` may try again; 0 when it may try now. */
  static retryAfterS(key: string, now = Date.now()): number {
    const entry = this.entries.get(key);
    if (!entry || entry.lockedUntil <= now) return 0;
    return Math.ceil((entry.lockedUntil - now) / 1000);
  }

  /** Counts a failure, locking the address out once it reaches the limit. */
  static fail(key: string, now = Date.now()): void {
    if (this.entries.size >= this.MAX_TRACKED && !this.entries.has(key)) this.prune(now);
    const entry = this.entries.get(key) ?? { failures: [], lockedUntil: 0 };
    entry.failures = entry.failures.filter((t) => now - t < this.WINDOW_MS);
    entry.failures.push(now);
    if (entry.failures.length >= this.MAX_FAILURES) {
      entry.lockedUntil = now + this.LOCKOUT_MS;
      entry.failures = [];
    }
    this.entries.set(key, entry);
  }

  /** Forgets an address's failures after it signs in. */
  static succeed(key: string): void {
    this.entries.delete(key);
  }

  /** Forgets everything. For tests. */
  static reset(): void {
    this.entries.clear();
  }

  private static prune(now: number): void {
    for (const [key, entry] of this.entries) {
      const recent = entry.failures.some((t) => now - t < this.WINDOW_MS);
      if (!recent && entry.lockedUntil <= now) this.entries.delete(key);
    }
    // Still full of live entries: drop the oldest rather than refuse to count.
    while (this.entries.size >= this.MAX_TRACKED) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }
}

/**
 * Who may use the dashboard, and how a browser proves it.
 *
 * The dashboard is single-owner: the owner is the atuin account its own
 * client is logged in as, and only that account may sign in with a password.
 * Until an owner can be established, the setup token is the only way in.
 */
export class Account {
  /**
   * Failed sign-ins are answered no sooner than this after they arrived, so
   * a refusal for "not the owner" (decided locally) takes as long as one for
   * a wrong password (decided by a round trip to the sync server). Mutable
   * for tests.
   */
  static failureFloorMs = 1_000;

  /** A failed owner lookup, so a down sync server is not asked on every request. */
  private static ownerMiss: { fingerprint: string; until: number } | null = null;
  /** The lookup in progress, shared by concurrent requests. */
  private static ownerLookup: { fingerprint: string; promise: Promise<string | null> } | null = null;

  /**
   * The owner's username, or null when there is none (setup mode).
   *
   * Recorded owners are trusted only while the client is still logged in
   * with the session they were recorded from. Otherwise -- an install that
   * was set up before owners were recorded, or a client logged in again
   * outside the dashboard -- the sync server is asked whose session the
   * client holds. If it cannot say, there is no owner: fail closed to the
   * setup token rather than guess.
   */
  static async owner(now = Date.now()): Promise<string | null> {
    const session = readClientSession();
    if (!session) return null;
    const fingerprint = sha256(session);

    const recorded = OwnerStore.get();
    if (recorded?.clientSessionHash === fingerprint) return recorded.username;

    if (this.ownerMiss?.fingerprint === fingerprint && this.ownerMiss.until > now) return null;
    if (this.ownerLookup?.fingerprint !== fingerprint) {
      const promise = usernameForSession(session).finally(() => {
        if (this.ownerLookup?.promise === promise) this.ownerLookup = null;
      });
      this.ownerLookup = { fingerprint, promise };
    }
    const username = await this.ownerLookup.promise;
    // The answer is about the session the lookup started with. If the client
    // logged in as someone else meanwhile, it is stale: no owner for now, and
    // the next request looks the new session up.
    const current = readClientSession();
    if (!current || sha256(current) !== fingerprint) return null;
    if (!username) {
      this.ownerMiss = { fingerprint, until: now + OWNER_RETRY_MS };
      return null;
    }
    // A different account than the one recorded signs every browser out.
    OwnerStore.set(username, fingerprint, now);
    this.ownerMiss = null;
    return username;
  }

  /** Whether the dashboard is waiting for setup or for a password. */
  static async mode(): Promise<SessionMode> {
    return (await this.owner()) ? "login" : "setup";
  }

  /**
   * Records the owner after the setup form logged the client in, signs every
   * other browser out, and returns the cookie signing this one in.
   *
   * @param username As the sync server accepted it in `atuin login`.
   */
  static completeSetup(request: Request, username: string, now = Date.now()): string {
    const session = readClientSession();
    if (session) {
      OwnerStore.set(username, sha256(session), now);
      this.ownerMiss = null;
    }
    // A (re-)login is a change of hands as far as the dashboard can tell:
    // nobody signed in before it stays signed in after it.
    LoginSessionStore.deleteAll();
    return this.startSession(request, session ? username : null, now);
  }

  /**
   * Stores a new session and returns the Set-Cookie for it.
   *
   * @param owner The owner it is granted under; null in setup mode.
   */
  static startSession(request: Request, owner: string | null, now = Date.now()): string {
    const id = newSessionId();
    LoginSessionStore.create({
      idHash: sessionIdHash(id),
      owner,
      createdAt: now,
      lastSeenAt: now,
      expiresAt: now + SESSION_LIFETIME_MS,
    });
    return sessionCookie(request, id);
  }

  /** Deletes the request's session, if it has one, and returns the clearing cookie. */
  static endSession(request: Request): string {
    const id = readSessionCookie(request);
    if (id) LoginSessionStore.delete(sessionIdHash(id));
    return clearedSessionCookie(request);
  }

  /**
   * Whether the request may use the API: the token (header or `?token=`), or
   * a live session cookie granted under the current owner.
   */
  static async authenticate(
    request: Request,
    peer: string | null | undefined,
    now = Date.now()
  ): Promise<Authentication> {
    // Checked here as well as in isAuthorised: a cookie crossing a cleartext
    // hop off-host is as capturable as the token.
    if (!transportAllowed(request, peer)) return { ok: false };
    if (isAuthorised(request, peer)) return { ok: true, via: "token" };

    const id = readSessionCookie(request);
    if (!id) return { ok: false };
    const idHash = sessionIdHash(id);
    const row = LoginSessionStore.find(idHash);
    if (!row || row.expiresAt <= now) return { ok: false };

    // Granted under someone who is no longer the owner (or before there was
    // one): not valid now. Not deleted, though -- a sync server that is
    // briefly unreachable also yields "no owner", and that must not sign
    // everyone out. A real change of owner deletes them (OwnerStore.set).
    const owner = await this.owner(now);
    // Read again after the wait: signing out (or an owner change) may have
    // deleted the session meanwhile, and the row read before is stale.
    const live = LoginSessionStore.find(idHash);
    if (!live || live.expiresAt <= now) return { ok: false };
    const grantedTo = live.owner;
    if (owner === null ? grantedTo !== null : grantedTo === null || !sameAccount(grantedTo, owner)) {
      return { ok: false };
    }

    if (now - live.lastSeenAt < RENEW_AFTER_MS) return { ok: true, via: "session", renewal: null };
    LoginSessionStore.touch(idHash, now, now + SESSION_LIFETIME_MS);
    return { ok: true, via: "session", renewal: sessionCookie(request, id) };
  }

  /**
   * Signs a browser in with the owner's atuin username and password.
   *
   * The password goes to the client's sync server, never to disk. Every
   * refusal looks the same from outside (see {@link SIGN_IN_REFUSED} and
   * {@link failureFloorMs}), and counts toward the address's lockout.
   */
  static async signIn(
    request: Request,
    peer: string | null | undefined,
    credentials: { username: string; password: string }
  ): Promise<SignInResult> {
    const started = Date.now();
    if (!transportAllowed(request, peer)) return { ok: false, reason: "transport" };

    // Unknown addresses share one bucket: fail closed, at the cost of a
    // lockout there affecting every such client.
    const key = clientAddressOf(request, peer) ?? "unknown";
    const retryAfterS = LoginThrottle.retryAfterS(key, started);
    if (retryAfterS > 0) return { ok: false, reason: "throttled", retryAfterS };
    // Counted now, before any await, and forgotten on success. Counted only
    // on failure, a burst of parallel guesses all passed the check above
    // before the first one failed, so the whole burst reached the server.
    LoginThrottle.fail(key, started);

    const owner = await this.owner(started);
    if (!owner) return { ok: false, reason: "setup" };

    let accepted = false;
    if (sameAccount(credentials.username, owner)) {
      const check = await checkCredentials(credentials.username, credentials.password);
      if (check === "unavailable") {
        // For the operator: the browser is told only that sign-in failed.
        console.warn("Sign-in could not be checked: the sync server did not answer as expected.");
      }
      accepted = check === "accepted";
    }

    if (!accepted) {
      const wait = this.failureFloorMs - (Date.now() - started);
      if (wait > 0) await Bun.sleep(wait);
      return { ok: false, reason: "refused" };
    }
    LoginThrottle.succeed(key);
    return { ok: true, cookie: this.startSession(request, owner) };
  }

  /** Drops the in-memory owner lookup state. For tests. */
  static forget(): void {
    this.ownerMiss = null;
    this.ownerLookup = null;
  }
}
