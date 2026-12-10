import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import { useToastStore } from "../stores/toast-store";
import type { Toast } from "../stores/toast-store";
import { ariaNotify } from "../lib/announce";

/** Matches the `.toast` transition in styles.css. */
const LEAVE_MS = 180;

const supportsPopover =
  typeof HTMLElement !== "undefined" && Object.hasOwn(HTMLElement.prototype, "popover");

interface Rendered {
  toast: Toast;
  /** Still mounted only so its exit transition can play. */
  leaving: boolean;
}

/**
 * Keeps dismissed toasts mounted for one transition, at their old position,
 * so they fade out rather than vanishing and snapping the stack shut.
 */
function useLeavingToasts(toasts: Toast[]): Rendered[] {
  const [rendered, setRendered] = useState<Rendered[]>([]);
  const previous = useRef<Rendered[]>([]);

  useEffect(() => {
    const live = new Set(toasts.map((t) => t.id));
    const next: Rendered[] = toasts.map((toast) => ({ toast, leaving: false }));
    previous.current.forEach((r, i) => {
      if (live.has(r.toast.id)) return;
      next.splice(Math.min(i, next.length), 0, { toast: r.toast, leaving: true });
    });
    previous.current = next;
    setRendered(next);

    if (!next.some((r) => r.leaving)) return;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const handle = setTimeout(() => {
      previous.current = previous.current.filter((r) => !r.leaving);
      setRendered(previous.current);
    }, reduced ? 0 : LEAVE_MS);
    return () => clearTimeout(handle);
  }, [toasts]);

  return rendered;
}

/**
 * Announces each new or repeated toast once.
 *
 * Through `ariaNotify` where available; otherwise by writing into live regions
 * that are rendered from the start, because a live region inserted together
 * with its text is often not announced at all. The toast region itself is not
 * live, so nothing is read twice.
 */
function useAnnouncer(toasts: Toast[]) {
  const seen = useRef(new Set<string>());
  const [polite, setPolite] = useState("");
  const [assertive, setAssertive] = useState("");

  useEffect(() => {
    for (const t of toasts) {
      const key = `${t.id}:${t.stamp}`;
      if (seen.current.has(key)) continue;
      seen.current.add(key);

      const urgent = t.kind === "error";
      if (ariaNotify(t.message, urgent)) continue;
      // Cleared first, so the same text pushed twice still changes the region.
      const write = urgent ? setAssertive : setPolite;
      write("");
      requestAnimationFrame(() => write(t.message));
    }
  }, [toasts]);

  return { polite, assertive };
}

function ToastItem({ toast, leaving }: Rendered) {
  const dismiss = useToastStore((s) => s.dismiss);
  const pause = useToastStore((s) => s.pause);
  const resume = useToastStore((s) => s.resume);
  const ref = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  // Hover and focus pause independently; leaving one must not resume the
  // timer while the other still holds it.
  const hovered = useRef(false);
  const focused = useRef(false);

  function release() {
    if (!hovered.current && !focused.current) resume(toast.id);
  }

  function close() {
    const own = closeRef.current;
    let target: HTMLElement | null = null;
    if (own && ref.current?.contains(document.activeElement)) {
      // Focus would otherwise drop to <body> when this toast unmounts. Move it
      // to the next toast (or the previous one), else back to the page.
      // Toasts already fading out are inert and are skipped.
      const region = own.closest(".toast-region");
      const buttons = Array.from(
        region?.querySelectorAll<HTMLElement>("[data-toast-close]") ?? []
      ).filter((b) => b === own || !b.closest("[inert]"));
      const i = buttons.indexOf(own);
      target = buttons[i + 1] ?? buttons[i - 1] ?? document.getElementById("main");
    }
    dismiss(toast.id);
    target?.focus();
  }

  const tone =
    toast.kind === "error"
      ? "border-danger/40 bg-danger-soft text-danger"
      : toast.kind === "success"
        ? "border-brand/40 bg-brand-soft text-brand"
        : "border-line bg-overlay text-ink-muted";

  return (
    <div
      ref={ref}
      // Leaving toasts are inert: they are on screen only to fade, and a
      // click or tab stop on one would act on a dismissed message.
      inert={leaving}
      onPointerEnter={() => {
        hovered.current = true;
        pause(toast.id);
      }}
      onPointerLeave={() => {
        hovered.current = false;
        release();
      }}
      onFocus={() => {
        focused.current = true;
        pause(toast.id);
      }}
      onBlur={(e) => {
        if (e.currentTarget.contains(e.relatedTarget)) return;
        focused.current = false;
        release();
      }}
      data-leaving={leaving ? "" : undefined}
      className={`toast flex items-start gap-2 rounded-lg border ps-4 pe-1.5 py-1.5 text-xs shadow-lg ${tone}`}
    >
      <p className="flex-1 py-1 whitespace-pre-wrap break-words">{toast.message}</p>
      <button
        type="button"
        ref={closeRef}
        data-toast-close=""
        onClick={close}
        className="shrink-0 rounded-md p-1 opacity-80 hover:opacity-100 hover:bg-hover/60"
      >
        <X size={14} aria-hidden="true" />
        <span className="sr-only">Dismiss notification</span>
      </button>
    </div>
  );
}

/**
 * Transient feedback for ribbon and page actions.
 *
 * One consistently placed region, so assistive-tech users always find
 * notifications in the same landmark. It is a `popover="manual"` element:
 * that puts it in the top layer above every stacking context without the
 * light-dismiss an "auto" popover would add — clicking the page must not close
 * a failure the user has not read yet. Where popover is unsupported it falls
 * back to a fixed element with the same position.
 */
export function ToastStack() {
  const toasts = useToastStore((s) => s.toasts);
  const rendered = useLeavingToasts(toasts);
  const { polite, assertive } = useAnnouncer(toasts);
  const regionRef = useRef<HTMLDivElement>(null);
  const visible = rendered.length > 0;

  // setAttribute rather than a JSX prop: the attribute exists only where the
  // API does, so unsupported browsers keep an ordinary fixed element.
  useLayoutEffect(() => {
    if (supportsPopover) regionRef.current?.setAttribute("popover", "manual");
  }, []);

  useLayoutEffect(() => {
    const region = regionRef.current;
    if (!region || !supportsPopover) return;
    const open = region.matches(":popover-open");
    if (visible && !open) region.showPopover();
    else if (!visible && open) region.hidePopover();
  }, [visible]);

  return (
    <>
      <div
        ref={regionRef}
        role="region"
        aria-label="Notifications"
        // No display utility here: any author `display` beats the UA rule that
        // hides a closed popover, and it would stay on screen. Layout lives on
        // the inner element instead.
        className="toast-region"
        hidden={!supportsPopover && !visible}
      >
        <div className="flex flex-col gap-2">
          {rendered.map((r) => (
            <ToastItem key={r.toast.id} {...r} />
          ))}
        </div>
      </div>
      {/* Fallback announcers, present from the first render. */}
      <div className="sr-only" aria-live="polite">
        {polite}
      </div>
      <div className="sr-only" aria-live="assertive">
        {assertive}
      </div>
    </>
  );
}
