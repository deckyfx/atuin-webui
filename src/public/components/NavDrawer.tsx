import React, { useCallback, useEffect, useId, useRef, useState } from "react";
import { Menu, X } from "lucide-react";
import { Brand, NavGroups } from "./Sidebar";
import { SignOutButton } from "./SignOutButton";
import { OwnerBadge } from "./OwnerBadge";

/** Matches Tailwind's `lg`, where the persistent sidebar takes over. */
const WIDE_QUERY = "(min-width: 64rem)";

/** Two frames: one is not enough for a jump-scroll to commit before the next. */
function nextFrames(): Promise<void> {
  return new Promise((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
  );
}

/**
 * Menu button plus the navigation drawer it opens, below the lg breakpoint.
 *
 * The drawer is a modal <dialog> — the page goes inert, Escape and focus
 * return come from the platform — wrapping a horizontal scroll-snap track
 * (see `.nav-drawer` in styles.css). Opening and closing are scrolls between
 * the two snap stops, so a swipe is native scrolling with real momentum. An
 * IntersectionObserver on the sheet is the single source of truth for state:
 * every way of dismissing (swipe, backdrop tap, Escape, the close button)
 * ends with the sheet leaving the viewport, and that is when it closes.
 */
export function NavDrawer() {
  const drawerId = `nav-drawer-${useId()}`;
  const dialogRef = useRef<HTMLDialogElement>(null);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const sheetRef = useRef<HTMLElement>(null);
  const [expanded, setExpanded] = useState(false);

  /** Slides the sheet out; the observer closes the dialog once it is gone. */
  const slideClosed = useCallback(() => {
    const scroller = scrollerRef.current;
    // Not dialog.close(): that would drop it from the top layer mid-slide.
    scroller?.scrollTo({ left: scroller.offsetWidth, behavior: "auto" });
  }, []);

  /**
   * Closes immediately. Used when a link is followed: the page underneath is
   * about to change in its own view transition, and that snapshot must not
   * include a half-closed drawer.
   */
  const closeNow = useCallback(() => {
    dialogRef.current?.close();
    setExpanded(false);
  }, []);

  async function open() {
    const dialog = dialogRef.current;
    const scroller = scrollerRef.current;
    if (!dialog || !scroller || dialog.open) return;

    // In the top layer first, then scroll; `scroll-initial-target` on the
    // spacer means it enters at the closed stop, already off-screen.
    dialog.showModal();

    if (!CSS.supports("scroll-initial-target", "nearest")) {
      // Without it the dialog would appear already open with no slide. Jump to
      // the closed stop in the same task as showModal, so the observer never
      // sees the sheet visible and then "closing".
      scroller.scrollTo({ left: scroller.offsetWidth, behavior: "instant" });
      await nextFrames();
    }
    // "auto" defers to CSS scroll-behavior: smooth unless reduced motion.
    scroller.scrollTo({ left: 0, behavior: "auto" });
  }

  useEffect(() => {
    const dialog = dialogRef.current;
    const scroller = scrollerRef.current;
    const sheet = sheetRef.current;
    if (!dialog || !scroller || !sheet) return;

    // Any visible pixel counts as "not closed", so closing fires only once
    // the sheet has fully left.
    const visible = 1 / window.innerWidth;
    const observer = new IntersectionObserver(
      (entries) => {
        // A programmatic scroll can batch several entries; only the last is
        // the current position.
        const entry = entries.at(-1);
        if (!entry) return;
        if (entry.intersectionRatio < visible) {
          if (dialog.open) dialog.close();
          setExpanded(false);
        } else if (entry.intersectionRatio === 1) {
          setExpanded(true);
        }
      },
      { root: dialog, threshold: [visible, 1] }
    );
    observer.observe(sheet);

    // Backdrop fade where scroll-driven animations are missing. The CSS for
    // it is @supports-gated, so this is the only writer in those browsers.
    let onScroll: (() => void) | null = null;
    if (!CSS.supports("animation-timeline: scroll()")) {
      onScroll = () => {
        const ratio = 1 - scroller.scrollLeft / sheet.offsetWidth;
        dialog.style.setProperty("--drawer-backdrop", String(ratio));
      };
      scroller.addEventListener("scroll", onScroll);
    }

    // Escape fires `cancel`; slide out instead of vanishing. Browsers may make
    // a repeated Escape non-cancelable, in which case it closes outright.
    const onCancel = (e: Event) => {
      if (!e.cancelable) return;
      e.preventDefault();
      slideClosed();
    };
    dialog.addEventListener("cancel", onCancel);

    // Growing past lg shows the sidebar; a drawer left open on top would be a
    // second, modal copy of the same navigation.
    const wide = window.matchMedia(WIDE_QUERY);
    const onWide = () => {
      if (wide.matches && dialog.open) closeNow();
    };
    wide.addEventListener("change", onWide);

    return () => {
      observer.disconnect();
      if (onScroll) scroller.removeEventListener("scroll", onScroll);
      dialog.removeEventListener("cancel", onCancel);
      wide.removeEventListener("change", onWide);
    };
  }, [slideClosed, closeNow]);

  return (
    <>
      <button
        type="button"
        onClick={open}
        aria-expanded={expanded}
        aria-controls={drawerId}
        className="lg:hidden -ms-1.5 rounded-lg p-1.5 text-ink-muted hover:text-ink hover:bg-hover"
      >
        <Menu size={18} aria-hidden="true" />
        <span className="sr-only">Menu</span>
      </button>

      <dialog
        ref={dialogRef}
        id={drawerId}
        aria-label="Navigation"
        className="nav-drawer"
        // Light dismiss. Not closedby="any": the dialog fills the viewport,
        // so taps land on it rather than its ::backdrop, and it would close
        // without the slide-out.
        onClick={(e) => {
          if (!sheetRef.current?.contains(e.target as Node)) slideClosed();
        }}
      >
        <div ref={scrollerRef} className="nav-drawer-scroller">
          <nav
            ref={sheetRef}
            aria-label="Primary"
            className="nav-drawer-sheet bg-raised text-ink border-r border-line"
          >
            <div className="flex items-center justify-between px-5 py-4 border-b border-line">
              <Brand />
              <button
                type="button"
                onClick={slideClosed}
                // An attribute, not React's autoFocus: React implements that
                // with a focus() call on mount, and the dialog would never see
                // it when it later opens. showModal() honours the attribute.
                ref={(el) => el?.setAttribute("autofocus", "")}
                className="rounded-lg p-1.5 text-ink-muted hover:text-ink hover:bg-hover"
              >
                <X size={18} aria-hidden="true" />
                <span className="sr-only">Close menu</span>
              </button>
            </div>
            <div className="py-2">
              <NavGroups idPrefix="drawer-nav" onNavigate={closeNow} />
            </div>
            <div className="px-3 py-3 border-t border-line space-y-1">
              <OwnerBadge onNavigate={closeNow} />
              <SignOutButton />
            </div>
          </nav>
        </div>
      </dialog>
    </>
  );
}
