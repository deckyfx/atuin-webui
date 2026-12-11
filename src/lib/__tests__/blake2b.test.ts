import { describe, expect, test } from "bun:test";
import { blake2b } from "../blake2b";

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
const text = (s: string) => new TextEncoder().encode(s);

describe("blake2b", () => {
  test("matches the RFC 7693 Appendix A vector", () => {
    expect(hex(blake2b(text("abc"), 64))).toBe(
      "ba80a53f981c4d0d6a2797b69f12f6e94c212f14685ac4b74b12bb6fdbffa2d1" +
        "7d87c5392aab792dc252d5de4533cc9518d38aa8dbf1925ab92386edd4009923"
    );
  });

  test("matches the reference digest of the empty message", () => {
    expect(hex(blake2b(new Uint8Array(0), 64))).toBe(
      "786a02f742015903c6c6fd852552d272912f4740e15847618a86e217f71f5419" +
        "d25e1031afee585313896444934eb04b903a685b1448b755d56f701afe9be2ce"
    );
  });

  test("agrees with the native 256- and 512-bit BLAKE2b across block boundaries", () => {
    // Lengths around 128 (one block) and 256 exercise the counter and the
    // final-block flag, the usual places a hand-written BLAKE2b goes wrong.
    for (const length of [0, 1, 63, 127, 128, 129, 255, 256, 257, 300]) {
      const input = Uint8Array.from({ length }, (_, i) => (i * 31 + 7) & 0xff);
      expect(hex(blake2b(input, 32))).toBe(new Bun.CryptoHasher("blake2b256").update(input).digest("hex"));
      expect(hex(blake2b(input, 64))).toBe(new Bun.CryptoHasher("blake2b512").update(input).digest("hex"));
    }
  });

  test("a shorter digest is its own hash, not a truncation", () => {
    const input = text("k4.lid.");
    expect(blake2b(input, 33).length).toBe(33);
    expect(hex(blake2b(input, 33))).not.toBe(hex(blake2b(input, 64).slice(0, 33)));
  });

  test("refuses digest lengths BLAKE2b does not define", () => {
    expect(() => blake2b(new Uint8Array(0), 0)).toThrow(RangeError);
    expect(() => blake2b(new Uint8Array(0), 65)).toThrow(RangeError);
  });
});
