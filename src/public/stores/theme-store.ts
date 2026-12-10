import { create } from "zustand";

/** A pinned scheme. Absence of one means "follow the OS". */
export type SchemeOverride = "light" | "dark";

interface ThemeState {
  /** The stored override, or null while following the OS. */
  override: SchemeOverride | null;
  /** Flips to the opposite of what is on screen right now. */
  toggle: () => void;
  /** Applies the stored override and keeps tabs in sync; returns a teardown. */
  init: () => () => void;
}

/** Shared with the inline script in index.html — change both together. */
const STORAGE_KEY = "atuin-dashboard:theme";

function systemScheme(): SchemeOverride {
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

/**
 * Reads the override. Anything else — including the "auto" this key held
 * before the toggle became two-state — means "follow the OS".
 */
function readStored(): SchemeOverride | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw === "light" || raw === "dark" ? raw : null;
  } catch {
    // Storage blocked: there is no override to honour.
    return null;
  }
}

function writeStored(value: SchemeOverride | null): void {
  try {
    if (value) localStorage.setItem(STORAGE_KEY, value);
    else localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Non-fatal: the scheme still applies, it just will not survive a reload.
  }
}

/**
 * Writes the override into <meta name="color-scheme">.
 *
 * The meta is the single switch: styles.css maps its content onto the
 * `color-scheme` property, and every token resolves through light-dark() from
 * there. No class or attribute is stamped on the document, so if this script
 * never runs the page still follows the OS correctly.
 */
function apply(value: SchemeOverride | null): void {
  const meta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
  if (meta) meta.content = value ?? "light dark";
}

/**
 * Two-state colour scheme toggle.
 *
 * The control offers "the opposite of what you see" rather than a three-way
 * light/dark/system picker: in a persistent header control the intent is a
 * comfort adjustment, and the reachable states are "system" and "the other
 * one". Selecting the scheme the OS already uses therefore *removes* the
 * override instead of storing a value that would silently pin it.
 */
export const useThemeStore = create<ThemeState>((set, get) => ({
  override: null,

  toggle: () => {
    const rendered = get().override ?? systemScheme();
    const target: SchemeOverride = rendered === "dark" ? "light" : "dark";
    // Compared only now, at storage time. A stored value the OS later comes
    // to match is deliberately kept: many systems switch scheme by time of
    // day, and clearing on coincidence would make pinning impossible.
    const next = target === systemScheme() ? null : target;
    writeStored(next);
    apply(next);
    set({ override: next });
  },

  init: () => {
    const stored = readStored();
    // Clears a legacy "auto" (or any junk) so the key holds only real overrides.
    if (stored === null) writeStored(null);
    apply(stored);
    set({ override: stored });

    // Another tab toggled: follow it, or the two disagree until a reload.
    const onStorage = (e: StorageEvent) => {
      if (e.key !== STORAGE_KEY && e.key !== null) return;
      const value = readStored();
      apply(value);
      set({ override: value });
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  },
}));
