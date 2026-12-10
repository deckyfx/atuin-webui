import { Elysia } from "elysia";
import index from "../public/index.html";
import { isAuthorised } from "../services/auth";
import { Account } from "../services/account";

/**
 * Serves the single-page app.
 *
 * The shell is not gated: it is bundled JS and CSS with no user data, and
 * everything that matters comes from /api, which requires a sign-in. It also
 * cannot be gated from here — a Bun HTML module only serves correctly when it
 * is the handler itself; returning it from a function produces an empty JSON
 * body instead of the document.
 *
 * `/auth?token=…` is a separate route for the same reason: it exchanges the
 * token for a session cookie and redirects to `/`, so the token leaves the
 * address bar, browser history and any Referer header after one use. It is
 * how a browser gets in before there is an owner to sign in as, and the
 * recovery path when signing in with the atuin password is not possible.
 */
export const appPlugin = new Elysia()
  .get("/auth", async ({ request, set, server }) => {
    if (!isAuthorised(request, server?.requestIP(request)?.address)) {
      set.status = 401;
      return { message: "Invalid or missing token." };
    }
    // Granted under the current owner (none before setup), so it lapses like
    // a password sign-in when the owner changes.
    set.headers["set-cookie"] = Account.startSession(request, await Account.owner());
    set.status = 302;
    set.headers["location"] = "/";
    return "";
  })
  // Liveness for container orchestration. Deliberately outside /api: every
  // /api route requires the token, so the previous probe of
  // /api/setup/status was answered 401 and the container was never healthy.
  // Carries no data -- not even the version -- because it is unauthenticated.
  .get("/health", () => ({ status: "ok" }))
  .get("/", index)
  .get("/*", index);
