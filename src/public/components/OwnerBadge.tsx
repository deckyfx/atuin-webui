import React, { useEffect } from "react";
import { Avatar } from "./Avatar";
import { shownName, useProfileStore } from "../stores/profile-store";
import { toHash, useRouteStore } from "../stores/route-store";

/**
 * The owner's avatar and name, linking to the Profile page. Rendered by both
 * the sidebar and the drawer, above Sign out.
 */
export function OwnerBadge({ onNavigate }: { onNavigate?: () => void }) {
  const profile = useProfileStore((s) => s.profile);
  const ensure = useProfileStore((s) => s.ensure);
  const active = useRouteStore((s) => s.route.section === "profile");

  // Both copies mount at once (the drawer is in the DOM, closed); the store
  // shares one fetch between them.
  useEffect(ensure, [ensure]);

  const name = shownName(profile);
  return (
    <a
      href={toHash("profile")}
      onClick={onNavigate}
      aria-current={active ? "page" : undefined}
      className={`w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-sm transition-colors ${
        active ? "bg-brand-soft text-brand font-semibold" : "text-ink-muted hover:text-ink hover:bg-hover"
      }`}
    >
      <Avatar email={profile?.email ?? ""} name={name} size={24} />
      <span className="min-w-0">
        <span className="block truncate text-ink">{name}</span>
        <span className="block text-xs text-ink-subtle">Profile &amp; API keys</span>
      </span>
    </a>
  );
}
