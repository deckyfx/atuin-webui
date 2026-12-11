import React from "react";
import {
  LayoutDashboard,
  Terminal,
  Scissors,
  ScrollText,
  Users,
  KeyRound,
  Activity,
  Keyboard,
  ChartPie,
  Stethoscope,
  Lightbulb,
  ShieldAlert,
} from "lucide-react";
import { toHash, useRouteStore } from "../stores/route-store";
import { useStatusStore } from "../stores/status-store";
import type { Section } from "../stores/route-store";
import { SignOutButton } from "./SignOutButton";
import { OwnerBadge } from "./OwnerBadge";

export interface NavItem {
  id: Section;
  label: string;
  icon: typeof Terminal;
  /** Default sub-route, so the address bar always shows a full path. */
  rest?: string[];
}

export interface NavGroupDef {
  title: string;
  items: NavItem[];
}

/**
 * The navigation, grouped by what each section reads.
 *
 * Exported once and rendered by both the sidebar and the narrow-screen drawer,
 * so the two trees cannot drift apart.
 */
export const NAV_GROUPS: NavGroupDef[] = [
  {
    title: "Shell history",
    items: [
      { id: "overview", label: "Overview", icon: LayoutDashboard },
      { id: "analysis", label: "Analysis", icon: ChartPie },
      { id: "insights", label: "Insights", icon: Lightbulb },
      { id: "history", label: "History", icon: Terminal, rest: ["list"] },
      { id: "prune", label: "Batch Prune", icon: Scissors },
      { id: "secrets", label: "Secrets", icon: ShieldAlert },
      { id: "audit", label: "Audit Log", icon: ScrollText },
      { id: "doctor", label: "Doctor", icon: Stethoscope },
    ],
  },
  {
    title: "Sync server",
    items: [
      { id: "users", label: "Users", icon: Users },
      { id: "sessions", label: "Sessions", icon: KeyRound },
      { id: "activity", label: "Activity", icon: Activity },
    ],
  },
];

interface NavGroupProps extends NavGroupDef {
  /** Distinguishes the heading ids of the sidebar and drawer copies. */
  idPrefix: string;
  /** Runs when a link is activated, e.g. to close the drawer. */
  onNavigate?: () => void;
}

function NavGroup({ title, items, idPrefix, onNavigate }: NavGroupProps) {
  const section = useRouteStore((s) => s.route.section);
  const headingId = `${idPrefix}-${title.replace(/\s+/g, "-").toLowerCase()}`;

  return (
    // A named group, so the heading labels the links inside it rather than
    // being read as loose text before them.
    <div className="px-3 py-2" role="group" aria-labelledby={headingId}>
      <p
        id={headingId}
        className="px-3 pb-1.5 text-[10px] font-semibold uppercase tracking-wider text-ink-subtle"
      >
        {title}
      </p>
      <ul className="space-y-0.5">
        {items.map(({ id, label, icon: Icon, rest }) => {
          const active = section === id;
          return (
            <li key={id}>
              {/* Links, not buttons: navigation should open in a new tab,
                  copy as a URL and announce as a link. The hash change is
                  what the route store reacts to. */}
              <a
                href={toHash(id, rest ?? [])}
                onClick={onNavigate}
                aria-current={active ? "page" : undefined}
                // The inline-start bar marks the current page by shape as
                // well as colour, which colour-blind users and forced-colours
                // mode both need.
                className={`relative w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-sm transition-colors ${
                  active
                    ? "bg-brand-soft text-brand font-semibold before:absolute before:inset-y-1.5 before:start-0 before:w-0.5 before:rounded-full before:bg-brand"
                    : "text-ink-muted hover:text-ink hover:bg-hover"
                }`}
              >
                <Icon size={16} aria-hidden="true" />
                {label}
              </a>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** Every navigation group, for the sidebar or the drawer. */
export function NavGroups({
  idPrefix,
  onNavigate,
}: {
  idPrefix: string;
  onNavigate?: () => void;
}) {
  return (
    <>
      {NAV_GROUPS.map((g) => (
        <NavGroup key={g.title} {...g} idPrefix={idPrefix} onNavigate={onNavigate} />
      ))}
    </>
  );
}

/**
 * Product mark shared by the sidebar and the drawer header.
 *
 * Shows the dashboard version from the ribbon's status request when the
 * server reports one; an older server omits the field and nothing is shown.
 */
export function Brand() {
  const version = useStatusStore((s) => s.status?.version);
  return (
    <div className="flex items-center gap-2">
      <Keyboard size={20} className="text-brand" aria-hidden="true" />
      <div>
        <p className="font-semibold text-ink text-sm leading-tight">Atuin</p>
        <p className="text-ink-subtle text-xs leading-tight">
          Dashboard
          {version && (
            <span className="ms-1.5 tabular-nums">
              <span className="sr-only">version </span>v{version}
            </span>
          )}
        </p>
      </div>
    </div>
  );
}

/**
 * Persistent sidebar, from the lg breakpoint up. Narrower screens get the
 * same groups in NavDrawer instead, opened from the ribbon.
 */
export function Sidebar() {
  return (
    <aside className="hidden lg:flex w-56 shrink-0 sticky top-0 h-dvh overflow-y-auto border-r border-line bg-raised flex-col">
      <div className="px-5 py-4 border-b border-line">
        <Brand />
      </div>

      <nav aria-label="Primary" className="flex-1 py-2">
        <NavGroups idPrefix="sidebar-nav" />
      </nav>

      <div className="px-3 py-3 border-t border-line space-y-1">
        <OwnerBadge />
        <SignOutButton />
      </div>
    </aside>
  );
}
