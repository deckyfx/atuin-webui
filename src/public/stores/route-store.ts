import { create } from "zustand";
import { flushSync } from "react-dom";

/** Top-level sections. The hash owns client navigation; the path stays server-side. */
const SECTIONS = [
  "overview",
  "analysis",
  "history",
  "secrets",
  "audit",
  "doctor",
  "users",
  "sessions",
  "activity",
  "profile",
  "settings",
] as const;

/** Derived from SECTIONS so a section added to one cannot be missing from the
 *  other — the runtime list is what parseHash validates against. */
export type Section = (typeof SECTIONS)[number];

export interface Route {
  section: Section;
  /** Everything after the section, e.g. ["list"] for #history/list. */
  rest: string[];
  /** The page's own state after a `?`, e.g. History's filters in #history?status=failed. */
  query: Record<string, string>;
}

interface RouteState {
  route: Route;
  navigate: (section: Section, ...rest: string[]) => void;
  /**
   * Rewrites the current route's query in place: no history entry, no
   * navigation. For a page keeping its own state in the URL as it changes.
   */
  replaceQuery: (query: Record<string, string>) => void;
  init: () => () => void;
}

const DEFAULT: Route = { section: "overview", rest: [], query: {} };

/** A query as the URL spells it; equal queries spell the same. */
export function queryString(query: Readonly<Record<string, string>>): string {
  return new URLSearchParams(query).toString();
}

/** decodeURIComponent throws on a malformed escape; a bad URL is not a crash. */
function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Parses `#history/list` into a route.
 *
 * The server path (`/app`) and the client route are deliberately split by the
 * `#`: the fragment never reaches the server, so any client route deep-links
 * and reloads without needing a server-side catch-all per section.
 */
export function parseHash(hash: string): Route {
  const trimmed = hash.replace(/^#\/?/, "").trim();
  if (!trimmed) return DEFAULT;

  // The query is everything after the first "?": path segments encode theirs.
  const mark = trimmed.indexOf("?");
  const raw = mark < 0 ? trimmed : trimmed.slice(0, mark);
  const query = mark < 0 ? {} : Object.fromEntries(new URLSearchParams(trimmed.slice(mark + 1)));

  const [head, ...rest] = raw.split("/").filter(Boolean);
  // Batch Prune is the Cleanup page's Custom tab now; old links land there.
  if (head === "prune") return { section: "analysis", rest: ["custom"], query: {} };
  // Insights is part of the Overview now.
  if (head === "insights") return { section: "overview", rest: [], query: {} };
  const section = SECTIONS.find((s) => s === head);
  if (!section) return DEFAULT;
  return { section, rest: rest.map((r) => safeDecode(r)), query };
}

export function toHash(section: Section, rest: string[] = [], query: Readonly<Record<string, string>> = {}): string {
  // Encoded per segment: an unescaped "?" or "#" in a sub-route truncates the
  // fragment, and the app then reads a route it never wrote.
  const q = queryString(query);
  return `#${[section, ...rest.map(encodeURIComponent)].join("/")}${q ? `?${q}` : ""}`;
}

/**
 * Moves focus to the content area after a section change.
 *
 * Without this, focus stays on the link that was activated — or, from the
 * drawer, on an element that just left the page — and a keyboard or screen
 * reader user is given no sign that the view changed.
 */
function focusMain(): void {
  document.getElementById("main")?.focus({ preventScroll: true });
}

export const useRouteStore = create<RouteState>((set, get) => ({
  route: DEFAULT,

  /**
   * Navigates by writing the hash and nothing else. The resulting hashchange
   * is the one code path that updates state, so a link click, a programmatic
   * call and the back button all behave identically.
   */
  navigate: (section, ...rest) => {
    const hash = toHash(section, rest);
    if (window.location.hash !== hash) window.location.hash = hash;
  },

  replaceQuery: (query) => {
    const { route } = get();
    if (queryString(query) === queryString(route.query)) return;
    // Only while the address bar still shows this route exactly, query
    // included: a link followed a moment ago (its hashchange not yet handled)
    // already names the next page or the next filters, and a write here
    // would put the URL back on what is no longer shown.
    if (window.location.hash !== toHash(route.section, route.rest, route.query)) return;
    try {
      window.history.replaceState(null, "", toHash(route.section, route.rest, query));
    } catch {
      // A browser refusing the update (too many too fast) keeps the old URL;
      // the page itself carries on.
      return;
    }
    set({ route: { ...route, query } });
  },

  init: () => {
    // Bumped on every sync. A view transition's update callback runs
    // asynchronously, so A -> B -> A in quick succession could otherwise let
    // the stale B callback commit after A and leave the page out of step with
    // the hash. Each callback commits only if it is still the latest sync.
    let generation = 0;
    // Which section transition still owes a focus move. Separate from
    // `generation`: a same-section update (history -> history/list) landing
    // before the transition finishes must not cancel the focus the section
    // change promised. Only a later SECTION change takes the obligation over.
    let focusOwner = 0;

    const sync = (initial: boolean) => {
      const mine = ++generation;
      const route = parseHash(window.location.hash);

      // An unsupported fragment falls back to the default section, so rewrite
      // the address bar to match. Otherwise the URL keeps claiming a route the
      // app is not on, and sharing or reloading it is misleading.
      const canonical = toHash(route.section, route.rest, route.query);
      if (window.location.hash !== canonical) {
        window.history.replaceState(null, "", canonical);
      }

      // Only a change of section is a page change worth animating and
      // announcing. Sub-routes update in place, and the first sync is the
      // initial render, not a navigation.
      const sectionChanged = !initial && route.section !== get().route.section;
      if (!sectionChanged) {
        set({ route });
        return;
      }

      focusOwner = mine;
      if (!document.startViewTransition) {
        set({ route });
        focusMain();
        return;
      }
      // flushSync, so React commits inside the callback: the browser snapshots
      // the new state when the callback returns, and a deferred render would
      // be captured as "nothing changed".
      const transition = document.startViewTransition(() => {
        if (mine !== generation) return;
        flushSync(() => set({ route }));
      });
      // finally, not then: a skipped transition rejects, and focus must still
      // move when it does. Only the latest navigation moves focus.
      transition.finished.finally(() => {
        if (mine === focusOwner) focusMain();
      });
    };
    sync(true);

    const onHashChange = () => sync(false);
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  },
}));
