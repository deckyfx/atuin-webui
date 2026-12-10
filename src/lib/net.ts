/**
 * Address classification for the plain-HTTP sign-in mode.
 *
 * "Private" here means an address that cannot be routed across the public
 * internet, so a request from one came from this machine, its container
 * network, or a network the operator controls (a LAN, a VPN like Tailscale).
 */

/** Parses dotted-quad IPv4 into four octets, or null. */
function ipv4Octets(ip: string): [number, number, number, number] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return null;
  const octets = m.slice(1).map(Number);
  if (octets.some((o) => o > 255)) return null;
  return octets as [number, number, number, number];
}

function isPrivateIPv4(ip: string): boolean {
  const o = ipv4Octets(ip);
  if (!o) return false;
  const [a, b] = o;
  return (
    a === 127 || // loopback
    a === 10 || // RFC 1918
    (a === 172 && b >= 16 && b <= 31) || // RFC 1918, includes Docker's bridges
    (a === 192 && b === 168) || // RFC 1918
    (a === 169 && b === 254) || // link-local
    // RFC 6598 shared address space: carrier-grade NAT, and the range
    // Tailscale assigns, which is how a home-lab dashboard is often reached.
    (a === 100 && b >= 64 && b <= 127)
  );
}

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
  if (!ip) return false;

  if (ipv4Octets(ip)) return isPrivateIPv4(ip);

  // IPv4-mapped IPv6 (::ffff:10.0.0.1) is how a dual-stack socket reports an
  // IPv4 client; judge it by the IPv4 address it carries.
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(ip);
  if (mapped?.[1]) return isPrivateIPv4(mapped[1]);

  if (!ip.includes(":")) return false;
  if (ip === "::1") return true; // loopback
  const first = Number.parseInt(ip.split(":")[0] || "0", 16);
  if (Number.isNaN(first)) return false;
  return (
    (first & 0xfe00) === 0xfc00 || // fc00::/7 unique local
    (first & 0xffc0) === 0xfe80 // fe80::/10 link-local
  );
}
