import { Elysia, t } from "elysia";
import { Account, SIGN_IN_REFUSED } from "../services/account";

/**
 * The only /api routes reachable without signing in: what the sign-in screen
 * needs to decide what to show, and the sign-in itself. Used by apiPlugin
 * *before* its guard, which applies only to routes registered after it.
 *
 * Signing out is deliberately not here: it sits behind the guard with
 * everything else.
 */
export const sessionPlugin = new Elysia({ prefix: "/session" })
  .get("/", async ({ request, server, set }) => {
    const auth = await Account.authenticate(request, server?.requestIP(request)?.address);
    if (auth.ok && auth.via === "session" && auth.renewal) set.headers["set-cookie"] = auth.renewal;
    // No username: an unauthenticated caller learns only which screen to show.
    return { authenticated: auth.ok, mode: await Account.mode() };
  })
  .post(
    "/login",
    async ({ body, request, server, set }) => {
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
          return {
            message:
              "Signing in needs TLS here. Use https, or set ALLOW_LOCAL_HTTP for a private network.",
          };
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
  );
