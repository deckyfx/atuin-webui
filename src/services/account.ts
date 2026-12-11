import { readClientSession } from "../db/history";
import { ApiKeys, bearerCredential, type ApiKeyView } from "./api-keys";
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
      /** The stored hash of the session id, to re-check the sign-in later in the request. */
      idHash: string;
    }
  | {
      ok: true;
      via: "key";
      /** Which API key; never the key itself. */
      key: { id: number; name: string };
    };

/**
 * Who an authenticated request is, as the audit log records it: "owner" for
 * a browser signed in as the owner, "token" for the setup token, and
 * "key:<id>:<name>" for an API key.
 *
 * @throws for an unauthenticated request, which no audited route can see:
 *   the guard answers 401 before any handler runs.
 */
export function actorOf(auth: Authentication): string {
  if (!auth.ok) throw new Error("actorOf: the request was not authenticated.");
  switch (auth.via) {
    case "session":
      return "owner";
    case "token":
      return "token";
    case "key":
      // The id first: two keys may share a name, and the id is what the
      // Profile page's list and a revoke name. The name keeps it readable.
      return `key:${auth.key.id}:${auth.key.name}`;
  }
}

/**
 * Whether a credential granted under `grantedTo` counts while `owner` is the
 * owner: granted under the current owner, or both null (setup mode).
 */
function grantedToCurrent(grantedTo: string | null, owner: string | null): boolean {
  return owner === null ? grantedTo === null : grantedTo !== null && sameAccount(grantedTo, owner);
}

/** Outcome of signing a browser out; see {@link Account.endSession}. */
export type SignOutResult =
  | {
      ok: true;
      /** Set-Cookie clearing the session; null when the request sent none. */
      cookie: string | null;
    }
  | { ok: false; reason: "transport" };

/** Outcome of a password sign-in attempt. */
export type SignInResult =
  | { ok: true; cookie: string }
  | { ok: false; reason: "transport" | "setup" }
  | { ok: false; reason: "throttled"; retryAfterS: number }
  | { ok: false; reason: "refused" };

/**
 * Outcome of re-confirming the owner's password; see
 * {@link Account.confirmPassword}. "not-browser": the request came with the
 * setup token or an API key, which never qualify.
 */
export type ConfirmResult = { ok: true } | Exclude<SignInResult, { ok: true }> | { ok: false; reason: "not-browser" };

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
/** An owner record as one comparable value; "" when there is none. */
function ownerRecordKey(record: ReturnType<typeof OwnerStore.get>): string {
  return record ? `${record.username}\u0000${record.clientSessionHash}\u0000${record.recordedAt}` : "";
}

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

  /**
   * Who owns the dashboard, telling the two kinds of "no owner" apart:
   * "setup" when the client is not logged in at all, "unresolved" when it is
   * but the sync server could not say as whom (an outage). {@link owner}
   * answers null for both; a caller about to grant something durable must
   * not treat an outage as setup mode.
   */
  static async ownerStatus(
    now = Date.now()
  ): Promise<{ kind: "owner"; username: string } | { kind: "setup" } | { kind: "unresolved" }> {
    if (!readClientSession()) return { kind: "setup" };
    const username = await this.owner(now);
    return username ? { kind: "owner", username } : { kind: "unresolved" };
  }

  /**
   * Issues an API key for the request `auth` let in: a browser session or the
   * setup token, never another key (the route refuses those first).
   *
   * Refused while there is no owner -- in setup mode, because the key would
   * stop working the moment setup completes, and during an outage, because
   * an ownerless key is exactly that. The key is written only if, at the
   * moment of writing, the owner is still the one just resolved and (for a
   * browser) the session that authorised the request is still live and
   * granted to that owner: a hand-over between the guard and this point
   * revokes the session, and must not leave a key behind for the new owner.
   */
  static async issueKey(
    auth: Authentication,
    name: string,
    now = Date.now()
  ): Promise<{ ok: true; key: ApiKeyView & { key: string } } | { ok: false; reason: "setup" | "unresolved" | "revoked" }> {
    if (!auth.ok || auth.via === "key") return { ok: false, reason: "revoked" };
    const status = await this.ownerStatus(now);
    if (status.kind !== "owner") return { ok: false, reason: status.kind };
    const owner = status.username;
    const key = ApiKeys.create(name, owner, now, () => this.stillAuthorised(auth, owner, now));
    return key ? { ok: true, key } : { ok: false, reason: "revoked" };
  }

  /**
   * Whether `auth`, checked at the guard, still speaks for `owner` now: the
   * recorded owner is still them and, for a browser, its session is still
   * live and granted to them. Synchronous, for use inside the write
   * transaction of something granted on the owner's behalf (a key, a saved
   * profile), so an owner hand-over cannot land between it and the write.
   */
  static stillAuthorised(auth: Authentication, owner: string, now = Date.now()): boolean {
    if (!auth.ok) return false;
    const recorded = OwnerStore.get();
    if (!recorded || !sameAccount(recorded.username, owner)) return false;
    switch (auth.via) {
      case "token":
        return true;
      case "session": {
        const session = LoginSessionStore.find(auth.idHash);
        return session !== undefined && session.expiresAt > now && grantedToCurrent(session.owner, owner);
      }
      case "key": {
        const key = ApiKeys.byId(auth.key.id);
        return key !== null && grantedToCurrent(key.owner, owner);
      }
    }
  }

  /** Whether the dashboard is waiting for setup or for a password. */
  static async mode(): Promise<SessionMode> {
    return (await this.owner()) ? "login" : "setup";
  }

  /**
   * Records the owner after the setup form logged the client in, signs every
   * other browser out, and returns the cookie signing this one in.
   *
   * The owner recorded is the account the sync server says owns the client's
   * session, not the name typed into the form. They can differ: `atuin
   * login` succeeds without changing anything when the client already holds
   * a session, so a login run outside the dashboard (as someone else) between
   * the setup check and this call would otherwise pair the typed name with
   * another account's session. That pair is trusted without asking the
   * server again (see {@link owner}), so it must be right when written.
   *
   * Nothing is recorded when the server cannot confirm the typed account, or
   * the client's session changed during the lookup: {@link owner} then
   * resolves it through the server later, and this browser gets a setup-mode
   * session (granted to no owner), which lapses once an owner resolves.
   *
   * @param username As typed into the setup form and accepted by `atuin login`.
   */
  static async completeSetup(request: Request, username: string, now = Date.now()): Promise<string | null> {
    let owner: string | null = null;
    const session = readClientSession();
    // What the owner record was before the lookup. If it changed while the
    // lookup waited, another request (an /auth?token= visit resolving the
    // owner) already did this hand-over: this one changes nothing, deletes no
    // session it granted, and grants none of its own.
    const before = ownerRecordKey(OwnerStore.get());
    if (session) {
      const confirmed = await usernameForSession(session);
      if (ownerRecordKey(OwnerStore.get()) !== before) return null;
      // Re-read after the wait: an answer about a session the client no
      // longer holds says nothing about who owns it now.
      if (confirmed && sameAccount(confirmed, username) && readClientSession() === session) {
        // The server's spelling: it is what /api/v0/me will answer later.
        OwnerStore.set(confirmed, sha256(session), now);
        this.ownerMiss = null;
        owner = confirmed;
      }
    }
    // A (re-)login is a change of hands as far as the dashboard can tell:
    // nobody signed in before it stays signed in after it.
    LoginSessionStore.deleteAll();
    return this.startSession(request, owner, now);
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

  /**
   * Signs this browser out: deletes the session its cookie names, if any,
   * and returns the Set-Cookie clearing it.
   *
   * Needs neither the owner nor a valid session, so it works while the owner
   * cannot be resolved (a sync server outage) and for a session that already
   * lapsed: the row is gone either way, rather than coming back to life once
   * the owner resolves again. The cookie only names the one session it
   * revokes, so holding it is all the authority needed.
   *
   * Two limits: the transport rule credentials are held to (a cookie sent
   * over a cleartext hop off-host is refused, as for every other request),
   * and a request carrying no session cookie changes nothing. Without the
   * latter, any site could sign a browser out by posting here: its
   * SameSite=Strict cookie is not sent cross-site, but a clearing Set-Cookie
   * in the answer would still be applied.
   */
  static endSession(request: Request, peer: string | null | undefined): SignOutResult {
    if (!transportAllowed(request, peer)) return { ok: false, reason: "transport" };
    const id = readSessionCookie(request);
    if (!id) return { ok: true, cookie: null };
    LoginSessionStore.delete(sessionIdHash(id));
    return { ok: true, cookie: clearedSessionCookie(request) };
  }

  /**
   * Whether the request may use the API: the token (header or `?token=`), an
   * API key (`Authorization: Bearer adk_…`), or a live session cookie --
   * the last two only while granted under the current owner.
   */
  static async authenticate(
    request: Request,
    peer: string | null | undefined,
    now = Date.now()
  ): Promise<Authentication> {
    // Checked here as well as in isAuthorised: a cookie or key crossing a
    // cleartext hop off-host is as capturable as the token.
    if (!transportAllowed(request, peer)) return { ok: false };
    if (isAuthorised(request, peer)) return { ok: true, via: "token" };

    // A bearer credential decides alone: a wrong or revoked key is refused
    // even beside a valid cookie, so a script never runs on a browser's
    // sign-in by accident, and the actor recorded is the one it presented.
    const bearer = bearerCredential(request);
    if (bearer !== null) return bearer.key === null ? { ok: false } : this.authenticateKey(bearer.key, now);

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
    if (!grantedToCurrent(live.owner, owner)) return { ok: false };

    if (now - live.lastSeenAt < RENEW_AFTER_MS) return { ok: true, via: "session", renewal: null, idHash };
    LoginSessionStore.touch(idHash, now, now + SESSION_LIFETIME_MS);
    return { ok: true, via: "session", renewal: sessionCookie(request, id), idHash };
  }

  /**
   * An API key's half of {@link authenticate}. Like a session, a key counts
   * only while it was minted under the current owner; OwnerStore.set revokes
   * the rest when the owner changes, and this catches the window where the
   * owner cannot be resolved at all.
   */
  private static async authenticateKey(presented: string, now: number): Promise<Authentication> {
    if (!ApiKeys.find(presented)) return { ok: false };
    const owner = await this.owner(now);
    // Looked up again after the wait: the key may have been revoked meanwhile.
    const key = ApiKeys.find(presented);
    if (!key || !grantedToCurrent(key.owner, owner)) return { ok: false };
    ApiKeys.recordUse(key.id, now);
    return { ok: true, via: "key", key: { id: key.id, name: key.name } };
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
    const checked = await this.checkOwnerPassword(request, peer, credentials.username, credentials.password);
    if (!checked.ok) return checked;
    LoginThrottle.succeed(checked.throttleKey);
    return { ok: true, cookie: this.startSession(request, checked.owner) };
  }

  /**
   * Re-confirms the owner's atuin password for a browser that is already
   * signed in, before something as sensitive as revealing the atuin key.
   *
   * Only a browser session qualifies: the setup token and API keys are
   * credentials a script holds, and the point is proof that the owner is at
   * the keyboard. The password is checked exactly as {@link signIn} checks
   * it, under the same lockout and failure floor, so this is no cheaper a
   * guessing oracle than the sign-in form. The session must still be live
   * and granted to the owner once the check returns.
   */
  static async confirmPassword(
    request: Request,
    peer: string | null | undefined,
    auth: Authentication,
    password: string
  ): Promise<ConfirmResult> {
    if (!auth.ok || auth.via !== "session") return { ok: false, reason: "not-browser" };
    const checked = await this.checkOwnerPassword(request, peer, null, password);
    if (!checked.ok) return checked;
    LoginThrottle.succeed(checked.throttleKey);
    return this.stillAuthorised(auth, checked.owner) ? { ok: true } : { ok: false, reason: "refused" };
  }

  /**
   * The shared half of {@link signIn} and {@link confirmPassword}: transport,
   * lockout, owner, and the sync server's verdict on the password.
   *
   * @param username As typed, or null to check the owner's own name.
   */
  private static async checkOwnerPassword(
    request: Request,
    peer: string | null | undefined,
    username: string | null,
    password: string
  ): Promise<{ ok: true; owner: string; throttleKey: string } | Exclude<SignInResult, { ok: true }>> {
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

    const name = username ?? owner;
    let accepted = false;
    if (sameAccount(name, owner)) {
      const check = await checkCredentials(name, password);
      if (check === "unavailable") {
        // For the operator: the browser is told only that the check failed.
        console.warn("A password could not be checked: the sync server did not answer as expected.");
      }
      accepted = check === "accepted";
    }

    if (!accepted) {
      const wait = this.failureFloorMs - (Date.now() - started);
      if (wait > 0) await Bun.sleep(wait);
      return { ok: false, reason: "refused" };
    }
    return { ok: true, owner, throttleKey: key };
  }

  /** Drops the in-memory owner lookup state. For tests. */
  static forget(): void {
    this.ownerMiss = null;
    this.ownerLookup = null;
  }
}
