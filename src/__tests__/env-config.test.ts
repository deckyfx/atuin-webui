import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { envConfig } from "../env-config";

/**
 * TRUST_PROXY_HOPS indexes X-Forwarded-For from the end. A value that is
 * missing, zero, negative or fractional must never reach that indexing,
 * where it would select a client-written entry.
 */
describe("TRUST_PROXY_HOPS", () => {
  // Saved and restored, so a developer's own TRUST_PROXY_HOPS neither breaks
  // the "default" assertion nor is wiped by the test run.
  const original = Bun.env.TRUST_PROXY_HOPS;
  beforeEach(() => {
    delete Bun.env.TRUST_PROXY_HOPS;
  });
  afterEach(() => {
    if (original === undefined) delete Bun.env.TRUST_PROXY_HOPS;
    else Bun.env.TRUST_PROXY_HOPS = original;
  });

  test("defaults to 1", () => {
    expect(envConfig.TRUST_PROXY_HOPS).toBe(1);
    Bun.env.TRUST_PROXY_HOPS = "";
    expect(envConfig.TRUST_PROXY_HOPS).toBe(1);
  });

  test.each(["0", "-1", "1.5", "abc", "17"])("rejects %s", (raw) => {
    Bun.env.TRUST_PROXY_HOPS = raw;
    expect(() => envConfig.TRUST_PROXY_HOPS).toThrow(/TRUST_PROXY_HOPS/);
  });

  test("accepts a real chain length", () => {
    Bun.env.TRUST_PROXY_HOPS = "2";
    expect(envConfig.TRUST_PROXY_HOPS).toBe(2);
  });
});
