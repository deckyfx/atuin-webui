import React, { useState } from "react";
import { LogOut } from "lucide-react";
import { errorMessage, postJson, SESSION_LOST_EVENT } from "../lib/http";
import { useToastStore } from "../stores/toast-store";

/**
 * Ends this browser's sign-in. Rendered by both the sidebar and the drawer.
 *
 * Reloads afterwards rather than resetting state piecemeal: every page holds
 * data fetched while signed in, and a fresh load is the one way to be sure
 * none of it is left on screen.
 */
export function SignOutButton() {
  const [busy, setBusy] = useState(false);
  const push = useToastStore((s) => s.push);

  async function signOut() {
    setBusy(true);
    try {
      await postJson("/api/session/logout");
      window.location.reload();
    } catch (err) {
      setBusy(false);
      push("error", errorMessage(err, "Could not sign out."));
      // Have SetupGate ask the server where this browser stands: when the
      // session is already gone (or this hop cannot carry it) that is the
      // sign-in screen, not a dashboard left up with an error toast. A
      // session that is still live keeps the dashboard, which is the truth.
      window.dispatchEvent(new Event(SESSION_LOST_EVENT));
    }
  }

  return (
    <button
      type="button"
      onClick={() => void signOut()}
      disabled={busy}
      className="w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-sm text-ink-muted hover:text-ink hover:bg-hover disabled:opacity-50"
    >
      <LogOut size={16} aria-hidden="true" />
      {busy ? "Signing out…" : "Sign out"}
    </button>
  );
}
