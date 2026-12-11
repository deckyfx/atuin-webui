import { describe, expect, test } from "bun:test";
import { gravatarHash, gravatarUrl, initialOf, sha256Hex } from "../gravatar";
import { createHash } from "node:crypto";

describe("gravatar", () => {
  test("hashes the trimmed, lowercased address with SHA-256, as Gravatar documents", async () => {
    const expected = new Bun.CryptoHasher("sha256").update("myemailaddress@example.com").digest("hex");
    expect(await gravatarHash("  MyEmailAddress@example.com ")).toBe(expected);
  });

  test("no address, no hash", async () => {
    expect(await gravatarHash("   ")).toBeNull();
  });

  test("asks for twice the size, with identicons for addresses without one", () => {
    expect(gravatarUrl("abc", 24)).toBe("https://gravatar.com/avatar/abc?s=48&d=identicon");
  });

  test("the placeholder is the first letter or digit, uppercased", () => {
    expect(initialOf("alice")).toBe("A");
    expect(initialOf("  @émile")).toBe("É");
    expect(initialOf("")).toBe("?");
  });
});

describe("sha256Hex, the fallback for plain-HTTP pages", () => {
  test("matches a reference SHA-256 across block boundaries", () => {
    const enc = new TextEncoder();
    for (const input of ["", "abc", "a".repeat(55), "a".repeat(56), "a".repeat(64), "a".repeat(200), "  Ünïcode@例え.jp "]) {
      expect(sha256Hex(enc.encode(input))).toBe(createHash("sha256").update(input).digest("hex"));
    }
  });
});
