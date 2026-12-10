/**
 * Address classification for the plain-HTTP sign-in mode.
 *
 * "Private" here means an address that cannot be routed across the public
 * internet, so a request from one came from this machine, its container
 * network, or a network the operator controls (a LAN, a VPN like Tailscale).
 */

import { BlockList, isIP } from "node:net";

/**
 * Loopback and private ranges, both families. A parsed matcher rather than
 * string patterns: every spelling of an address -- expanded loopback
 * (0:0:0:0:0:0:0:1), IPv4-mapped in dotted or hex form (::ffff:172.17.0.1,
 * ::ffff:ac11:1) -- is judged as the address it is, and an IPv4 rule also
 * matches that address IPv4-mapped, which is how a dual-stack socket or a
 * proxy may report an IPv4 client.
 */
const PRIVATE = new BlockList();
PRIVATE.addSubnet("127.0.0.0", 8, "ipv4"); // loopback
PRIVATE.addSubnet("10.0.0.0", 8, "ipv4"); // RFC 1918
PRIVATE.addSubnet("172.16.0.0", 12, "ipv4"); // RFC 1918, includes Docker's bridges
PRIVATE.addSubnet("192.168.0.0", 16, "ipv4"); // RFC 1918
PRIVATE.addSubnet("169.254.0.0", 16, "ipv4"); // link-local
// RFC 6598 shared address space: carrier-grade NAT, and the range
// Tailscale assigns, which is how a home-lab dashboard is often reached.
PRIVATE.addSubnet("100.64.0.0", 10, "ipv4");
PRIVATE.addAddress("::1", "ipv6"); // loopback
PRIVATE.addSubnet("fc00::", 7, "ipv6"); // unique local
PRIVATE.addSubnet("fe80::", 10, "ipv6"); // link-local

/**
 * Whether a client address is loopback or on a private network.
 *
 * Fails closed: anything unparseable is treated as public, because the only
 * consequence of a false "public" is a refused sign-in, while a false
 * "private" would accept a token over cleartext from the internet.
 */
export function isPrivateAddress(address: string): boolean {
  // Brackets and a zone id ("fe80::1%eth0") are presentation, not address.
  const ip = address.trim().replace(/^\[|\]$/g, "").replace(/%.*$/, "").toLowerCase();
  const family = isIP(ip);
  if (family === 0) return false;
  return PRIVATE.check(ip, family === 4 ? "ipv4" : "ipv6");
}
