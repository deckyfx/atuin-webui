/**
 * `document.ariaNotify()`, which lib.dom does not describe yet.
 *
 * Declared optional on purpose: it is newly available, so every call site has
 * to feature-detect it and keep a live-region fallback.
 */
declare global {
  interface Document {
    ariaNotify?(message: string, options?: { priority?: "normal" | "high" }): void;
  }
}

/**
 * Announces through `ariaNotify` when the browser has it.
 *
 * @returns false when the caller must use its live-region fallback instead.
 */
export function ariaNotify(message: string, urgent: boolean): boolean {
  if (typeof document.ariaNotify !== "function") return false;
  document.ariaNotify(message, { priority: urgent ? "high" : "normal" });
  return true;
}
