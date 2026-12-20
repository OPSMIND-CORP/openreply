import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";

/** Resolves a hostname to every address it points to. Injectable for tests. */
export type Resolver = (hostname: string) => Promise<string[]>;

export const defaultResolver: Resolver = async (hostname) => {
  const found = await dnsLookup(hostname, { all: true, verbatim: true });
  return found.map((f) => f.address);
};

function v4Parts(ip: string): number[] | null {
  const parts = ip.split(".").map(Number);
  return parts.length === 4 && parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)
    ? parts
    : null;
}

/** True for loopback, private, link-local, CGNAT, multicast and other non-public addresses. */
export function isPrivateAddress(raw: string): boolean {
  const ip = raw.toLowerCase().replace(/^\[|\]$/g, "").split("%")[0];
  const kind = isIP(ip);
  if (kind === 4) {
    const p = v4Parts(ip);
    if (!p) return true;
    const [a, b, c] = p;
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 0 && c === 0) ||
      (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    );
  }
  if (kind === 6) {
    if (ip === "::" || ip === "::1") return true;
    // IPv4-mapped (::ffff:a.b.c.d or ::ffff:aabb:ccdd): judge the embedded v4.
    const mapped = ip.match(/^::ffff:(.+)$/);
    if (mapped) {
      const tail = mapped[1];
      if (tail.includes(".")) return isPrivateAddress(tail);
      const hex = tail.split(":").map((h) => parseInt(h, 16));
      if (hex.length === 2 && hex.every((n) => Number.isInteger(n))) {
        return isPrivateAddress(`${hex[0] >> 8}.${hex[0] & 255}.${hex[1] >> 8}.${hex[1] & 255}`);
      }
      return true;
    }
    const first = parseInt(ip.split(":")[0] || "0", 16);
    return (
      (first & 0xfe00) === 0xfc00 || // fc00::/7 unique local
      (first & 0xffc0) === 0xfe80 || // fe80::/10 link-local
      (first & 0xff00) === 0xff00 // multicast
    );
  }
  return true; // not an IP at all: refuse
}

export class UnsafeUrlError extends Error {}

/**
 * Throws unless the URL is https and every address its host resolves to is public.
 * Returns the parsed URL.
 */
export async function assertPublicHttpsUrl(
  rawUrl: string,
  resolve: Resolver = defaultResolver
): Promise<URL> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new UnsafeUrlError("The URL is not valid");
  }
  if (url.protocol !== "https:") throw new UnsafeUrlError("The URL must start with https://");
  if (url.username || url.password) throw new UnsafeUrlError("The URL can't contain credentials");

  const host = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = isIP(host) ? [host] : await resolve(host).catch(() => []);
  if (addresses.length === 0) throw new UnsafeUrlError("The host could not be resolved");
  if (addresses.some(isPrivateAddress)) {
    throw new UnsafeUrlError("The URL points to a private or internal address");
  }
  return url;
}
