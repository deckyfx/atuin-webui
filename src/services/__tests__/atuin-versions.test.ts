import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  forgetLatestRelease,
  LATEST_TTL_MS,
  latestAtuinRelease,
  parseLatestRelease,
  syncServerVersion,
} from "../atuin-versions";

/** A fetch stand-in answering every request with `answer()`, counting calls. */
function fakeFetch(answer: (url: string) => Response | Promise<Response>) {
  const calls: string[] = [];
  const fn = (async (input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : String(input);
    calls.push(url);
    return answer(url);
  }) as typeof fetch;
  return { fn, calls };
}

beforeEach(forgetLatestRelease);

describe("parseLatestRelease", () => {
  test("takes the version from a v-prefixed tag", () => {
    expect(parseLatestRelease({ tag_name: "v18.27.0", name: "v18.27.0" })).toBe("18.27.0");
    expect(parseLatestRelease({ tag_name: "18.27.0" })).toBe("18.27.0");
  });

  test("is null for anything that is not a release tag", () => {
    expect(parseLatestRelease({ tag_name: "nightly" })).toBeNull();
    expect(parseLatestRelease({ message: "API rate limit exceeded" })).toBeNull();
    expect(parseLatestRelease(null)).toBeNull();
    expect(parseLatestRelease({ tag_name: "v18.27.0/../../evil" })).toBeNull();
  });
});

describe("latestAtuinRelease", () => {
  test("asks GitHub once and reuses the answer for about an hour", async () => {
    const gh = fakeFetch(() => Response.json({ tag_name: "v18.27.0" }));
    expect(await latestAtuinRelease(gh.fn, 0)).toBe("18.27.0");
    expect(await latestAtuinRelease(gh.fn, LATEST_TTL_MS - 1)).toBe("18.27.0");
    expect(gh.calls).toEqual(["https://api.github.com/repos/atuinsh/atuin/releases/latest"]);
    expect(await latestAtuinRelease(gh.fn, LATEST_TTL_MS + 1)).toBe("18.27.0");
    expect(gh.calls.length).toBe(2);
  });

  test("falls back to unknown on an error status, a network failure or odd JSON", async () => {
    for (const answer of [
      () => new Response("rate limited", { status: 403 }),
      () => Promise.reject(new Error("offline")),
      () => new Response("not json"),
    ]) {
      forgetLatestRelease();
      expect(await latestAtuinRelease(fakeFetch(answer).fn, 0)).toBeNull();
    }
  });
});

describe("syncServerVersion", () => {
  const VARS = ["ATUIN_SYNC_ADDRESS", "ATUIN_CLIENT_CONFIG_DIR"] as const;
  const saved = Object.fromEntries(VARS.map((v) => [v, Bun.env[v]]));
  beforeEach(() => {
    Bun.env.ATUIN_SYNC_ADDRESS = "http://sync.test/";
    // A config folder with no config.toml, whatever this machine has.
    Bun.env.ATUIN_CLIENT_CONFIG_DIR = join(tmpdir(), "atuin-versions-no-config");
  });
  afterEach(() => {
    for (const v of VARS) {
      if (saved[v] === undefined) delete Bun.env[v];
      else Bun.env[v] = saved[v];
    }
  });

  test("reads the version from the server's index", async () => {
    const sync = fakeFetch(() => Response.json({ homage: "An homage to an Atuin", version: "18.27.0" }));
    expect(await syncServerVersion(sync.fn)).toBe("18.27.0");
    expect(sync.calls).toEqual(["http://sync.test/"]);
  });

  test("is unknown when the server is down, odd, or not configured", async () => {
    expect(await syncServerVersion(fakeFetch(() => new Response("down", { status: 503 })).fn)).toBeNull();
    expect(await syncServerVersion(fakeFetch(() => Promise.reject(new Error("refused"))).fn)).toBeNull();
    expect(await syncServerVersion(fakeFetch(() => Response.json({ version: 18 })).fn)).toBeNull();
    expect(await syncServerVersion(fakeFetch(() => new Response("<html>")).fn)).toBeNull();
    // No address anywhere: nothing is sent, not even to atuin's hosted server.
    delete Bun.env.ATUIN_SYNC_ADDRESS;
    const none = fakeFetch(() => Response.json({ version: "18.27.0" }));
    expect(await syncServerVersion(none.fn)).toBeNull();
    expect(none.calls).toEqual([]);
  });
});
