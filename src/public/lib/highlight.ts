/** A run of text, flagged when it is an occurrence of the query. */
export interface Segment {
  text: string;
  match: boolean;
}

/**
 * Lowercases ASCII letters only.
 *
 * Must agree with the server, which matches with SQLite's `lower()` — ASCII
 * only. `toLowerCase()` folds more than that, and can change a string's
 * length ("İ" becomes two code units), which would shift every index after it
 * and highlight the wrong characters.
 */
function asciiLower(s: string): string {
  return s.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

/** How the search matched, as the history API's `match` (history-query.ts). */
export type HighlightMatch = "prefix" | "contains" | "suffix" | "exact";

/**
 * Splits `text` around what `query` matched, case-insensitively: each
 * occurrence for contains, the start or the end for prefix and suffix, the
 * whole command for exact (compared as written, as the server does).
 *
 * Returns plain segments rather than markup, so the caller renders them as
 * text nodes and a command can never be interpreted as HTML.
 */
export function highlightSegments(text: string, query: string, match: HighlightMatch = "contains"): Segment[] {
  if (!query) return [{ text, match: false }];

  const haystack = asciiLower(text);
  const needle = asciiLower(query);
  if (match === "exact") return [{ text, match: text === query }];
  if (match === "prefix" || match === "suffix") {
    const at = match === "prefix" ? 0 : text.length - needle.length;
    if (at < 0 || haystack.slice(at, at + needle.length) !== needle) return [{ text, match: false }];
    const parts: Segment[] = [
      { text: text.slice(0, at), match: false },
      { text: text.slice(at, at + needle.length), match: true },
      { text: text.slice(at + needle.length), match: false },
    ];
    return parts.filter((p) => p.text.length > 0);
  }
  const out: Segment[] = [];
  let cursor = 0;
  for (;;) {
    const at = haystack.indexOf(needle, cursor);
    if (at < 0) break;
    if (at > cursor) out.push({ text: text.slice(cursor, at), match: false });
    out.push({ text: text.slice(at, at + needle.length), match: true });
    cursor = at + needle.length;
  }
  if (cursor < text.length) out.push({ text: text.slice(cursor), match: false });
  return out.length > 0 ? out : [{ text, match: false }];
}
