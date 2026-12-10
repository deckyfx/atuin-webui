import { describe, expect, test } from "bun:test";
import { isPrivateAddress } from "../net";

describe("isPrivateAddress", () => {
  test.each([
    "127.0.0.1",
    "127.8.9.10",
    "10.0.0.5",
    "172.16.0.1",
    "172.17.0.1", // Docker's default bridge gateway: the host, as a container sees it
    "172.31.255.255",
    "192.168.1.20",
    "169.254.10.10",
    "100.64.0.1",
    "100.101.102.103", // a Tailscale address
    "::1",
    "[::1]",
    "fd12:3456::1",
    "fc00::1",
    "fe80::1",
    "fe80::1%eth0",
    "::ffff:192.168.0.2",
    "::ffff:127.0.0.1",
    "::ffff:ac11:1", // ::ffff:172.17.0.1 in hex form
    "0:0:0:0:0:0:0:1", // expanded loopback
    "::ffff:6440:1", // ::ffff:100.64.0.1
  ])("%s is private", (ip) => {
    expect(isPrivateAddress(ip)).toBe(true);
  });

  test.each([
    "8.8.8.8",
    "172.15.0.1", // just below the RFC 1918 172.16/12 block
    "172.32.0.1", // just above it
    "100.63.255.255", // just below shared address space
    "100.128.0.1", // just above it
    "192.169.0.1",
    "2001:4860:4860::8888",
    "::ffff:8.8.8.8",
    "",
    "not-an-ip",
    "999.1.1.1",
    "10.0.0", // truncated
    "::ffff:808:808", // ::ffff:8.8.8.8 in hex form
    "fd00:evil", // a private-looking prefix on a non-address
    "fe80:hello",
    "::",
  ])("%s is not private", (ip) => {
    expect(isPrivateAddress(ip)).toBe(false);
  });
});
