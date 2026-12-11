/**
 * The release shape atuin publishes and the installer accepts:
 * `18.25.1`, or with a prerelease suffix, `18.25.0-beta.1`.
 */
export const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/**
 * The release in an atuin `--version` line (`atuin 18.25.1 (sha)`), prerelease
 * suffix included (`18.25.0-beta.1`), or null when there is none.
 */
export function versionIn(text: string): string | null {
  // The same shape as VERSION_PATTERN, ended by whitespace.
  return /(?:^|\s)v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?=\s|$)/m.exec(text)?.[1] ?? null;
}

/** Whether `value` is a release string in {@link VERSION_PATTERN}'s shape. */
export function isVersion(value: unknown): value is string {
  return typeof value === "string" && VERSION_PATTERN.test(value);
}

/** Compares two prerelease identifiers by SemVer 2.0.0 §11.4. */
function compareIdentifier(a: string, b: string): number {
  const numA = /^\d+$/.test(a);
  const numB = /^\d+$/.test(b);
  // Numeric identifiers compare as numbers and rank below alphanumeric ones.
  if (numA && numB) return Math.sign(Number(a) - Number(b));
  if (numA !== numB) return numA ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * SemVer precedence of two release strings: negative when `a` is older,
 * positive when newer, 0 when equal.
 *
 * A prerelease ranks below its release (`18.25.0-beta.1` < `18.25.0`), which
 * a string or numeric-only compare gets wrong in one direction or the other.
 *
 * @throws for a string that is not a version, so a caller deciding whether to
 *   download cannot mistake garbage for "older".
 */
export function compareVersions(a: string, b: string): number {
  if (!isVersion(a) || !isVersion(b)) {
    throw new Error(`Not a version: ${JSON.stringify(isVersion(a) ? b : a)}`);
  }
  const [coreA, preA] = splitVersion(a);
  const [coreB, preB] = splitVersion(b);
  for (let i = 0; i < 3; i++) {
    const diff = coreA[i]! - coreB[i]!;
    if (diff !== 0) return Math.sign(diff);
  }
  if (preA === null || preB === null) return preA === preB ? 0 : preA === null ? 1 : -1;

  const idsA = preA.split(".");
  const idsB = preB.split(".");
  for (let i = 0; i < Math.min(idsA.length, idsB.length); i++) {
    const c = compareIdentifier(idsA[i]!, idsB[i]!);
    if (c !== 0) return c;
  }
  // A longer prerelease with an equal prefix is the later one.
  return Math.sign(idsA.length - idsB.length);
}

function splitVersion(v: string): [number[], string | null] {
  const dash = v.indexOf("-");
  const core = (dash === -1 ? v : v.slice(0, dash)).split(".").map(Number);
  return [core, dash === -1 ? null : v.slice(dash + 1)];
}
