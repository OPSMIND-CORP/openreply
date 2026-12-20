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

/** Eight 16-bit groups of an IPv6 address (handles "::" and a dotted v4 tail), or null. */
function expandV6(ip: string): number[] | null {
  let s = ip;
  const dot = s.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (dot) {
    const p = v4Parts(dot[2]);
    if (!p) return null;
    s = `${dot[1]}${((p[0] << 8) | p[1]).toString(16)}:${((p[2] << 8) | p[3]).toString(16)}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const all = [...head, ...Array(halves.length === 2 ? missing : 0).fill("0"), ...tail];
  const nums = all.map((h) => parseInt(h, 16));
  return nums.length === 8 && nums.every((n) => Number.isInteger(n) && n >= 0 && n <= 0xffff) ? nums : null;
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
    const g = expandV6(ip);
    if (!g) return true;
    const v4 = (hi: number, lo: number) =>
      `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
    // IPv4-mapped ::ffff:a.b.c.d
    if (g.slice(0, 5).every((n) => n === 0) && g[5] === 0xffff) return isPrivateAddress(v4(g[6], g[7]));
    // IPv4-compatible ::a.b.c.d (first six groups zero)
    if (g.slice(0, 6).every((n) => n === 0)) return true;
    // NAT64 64:ff9b::/96: judge the embedded v4
    if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((n) => n === 0)) {
      return isPrivateAddress(v4(g[6], g[7]));
    }
    // 6to4 2002::/16 embeds the v4 in groups 1-2
    if (g[0] === 0x2002) return isPrivateAddress(v4(g[1], g[2]));
    // Teredo 2001:0::/32
    if (g[0] === 0x2001 && g[1] === 0) return true;
    const first = g[0];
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
