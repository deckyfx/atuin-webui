import { Elysia, t } from "elysia";
import { Account, SIGN_IN_REFUSED } from "../services/account";
import { oidcSignInOffer, passwordSignInOff } from "./routeOidc";

/** Why a credential crossing a cleartext hop was refused, and the remedy. */
const NEEDS_TLS = "needs TLS here. Use https, or set ALLOW_LOCAL_HTTP for a private network.";

/**
 * The only /api routes reachable without signing in: what the sign-in screen
 * needs to decide what to show, the sign-in itself, and signing out. Used by
 * apiPlugin *before* its guard, which applies only to routes registered after
 * it.
 *
 * Signing out is outside the guard so that it never depends on the owner
 * lookup: behind the guard, a sync server outage would answer 401 and leave
 * the session in place, to come back to life once the lookup recovered. See
 * Account.endSession for what it still requires.
 */
export const sessionPlugin = new Elysia({ prefix: "/session" })
  .get("/", async ({ request, server, set }) => {
    const auth = await Account.authenticate(request, server?.requestIP(request)?.address);
    if (auth.ok && auth.via === "session" && auth.renewal) set.headers["set-cookie"] = auth.renewal;
    // No username: an unauthenticated caller learns only which screen to
    // show, and whether it offers the OIDC button (and its text).
    const owner = await Account.owner();
    return { authenticated: auth.ok, mode: owner ? "login" : "setup", oidc: oidcSignInOffer(owner) };
  })
  .post(
    "/login",
    async ({ body, request, server, set }) => {
      // Before the password reaches the sync server: turned off, it is not
      // checked at all, so the form is no guessing oracle either.
      if (passwordSignInOff(await Account.owner())) {
        set.status = 403;
        return { message: "Password sign-in is off: sign in with the linked identity, or use the setup token." };
      }
      const result = await Account.signIn(request, server?.requestIP(request)?.address, body);
      if (result.ok) {
        set.headers["set-cookie"] = result.cookie;
        return { authenticated: true };
      }
      switch (result.reason) {
        case "transport":
          // The same rule the token is held to: a password crossing a
          // cleartext hop is as good as captured.
          set.status = 403;
          return { message: `Signing in ${NEEDS_TLS}` };
        case "throttled":
          set.status = 429;
          set.headers["retry-after"] = String(result.retryAfterS);
          return {
            message: `Too many failed sign-ins. Try again in ${Math.ceil(result.retryAfterS / 60)} minute(s).`,
          };
        case "setup":
          set.status = 409;
          return { message: "This dashboard is not set up yet: use the setup token.", mode: "setup" };
        case "refused":
          set.status = 401;
          return { message: SIGN_IN_REFUSED };
      }
    },
    {
      body: t.Object({
        // atuin usernames are at most 32 characters; the bounds only keep
        // oversized input away from the sync server.
        username: t.String({ minLength: 1, maxLength: 64 }),
        password: t.String({ minLength: 1, maxLength: 1024 }),
      }),
    }
  )
  .post("/logout", ({ request, server, set }) => {
    const result = Account.endSession(request, server?.requestIP(request)?.address);
    if (!result.ok) {
      // Refused like any other credential on that hop; the session stays.
      set.status = 403;
      return { message: `Signing out ${NEEDS_TLS}` };
    }
    if (result.cookie) set.headers["set-cookie"] = result.cookie;
    return { authenticated: false };
  });
