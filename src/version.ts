import pkg from "../package.json" with { type: "json" };

/**
 * The dashboard's release version, read from package.json.
 *
 * package.json is the single source of truth: build.ts names the binaries
 * from it and the release workflow tags the image and the GitHub release with
 * it. The import is resolved at bundle time, so a compiled binary carries the
 * value and never needs package.json on disk.
 */
export const APP_VERSION: string = pkg.version;
