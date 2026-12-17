import { lookup as dnsLookup } from "node:dns/promises";
import { permanentError, transientError } from "./errors.ts";
import type { DnsAddress, DnsLookupFn } from "./types.ts";

/**
 * SSRF protection for source adapters.
 *
 * Every URL is validated before a connection is opened:
 * - only http:// and https:// schemes are allowed;
 * - embedded credentials are rejected;
 * - localhost-style host names are rejected;
 * - IP literals are checked against private/reserved ranges;
 * - host names are resolved and EVERY resolved address must be public;
 * - the connection itself uses the already validated addresses (custom
 *   `lookup`), so a second DNS answer (DNS rebinding) cannot redirect the
 *   socket to a forbidden destination.
 */

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "ip6-localhost",
  "ip6-loopback",
  "metadata",
  "metadata.google.internal",
]);

const BLOCKED_HOSTNAME_SUFFIXES = [
  ".localhost",
  ".local",
  ".localdomain",
  ".internal",
  ".home.arpa",
];

function parseIPv4(address: string): readonly [number, number, number, number] | null {
  const parts = address.split(".");
  if (parts.length !== 4) {
    return null;
  }
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) {
      return null;
    }
    const value = Number(part);
    if (value > 255) {
      return null;
    }
    octets.push(value);
  }
  return [octets[0]!, octets[1]!, octets[2]!, octets[3]!];
}

function isBlockedIPv4(a: number, b: number, c: number): boolean {
  // 0.0.0.0/8 ("this" network)
  if (a === 0) return true;
  // 10.0.0.0/8 private
  if (a === 10) return true;
  // 100.64.0.0/10 carrier-grade NAT
  if (a === 100 && b >= 64 && b <= 127) return true;
  // 127.0.0.0/8 loopback
  if (a === 127) return true;
  // 169.254.0.0/16 link-local
  if (a === 169 && b === 254) return true;
  // 172.16.0.0/12 private
  if (a === 172 && b >= 16 && b <= 31) return true;
  // 192.0.0.0/24 IETF protocol assignments
  if (a === 192 && b === 0 && c === 0) return true;
  // 192.0.2.0/24 documentation (TEST-NET-1)
  if (a === 192 && b === 0 && c === 2) return true;
  // 192.88.99.0/24 6to4 relay anycast (deprecated)
  if (a === 192 && b === 88 && c === 99) return true;
  // 192.168.0.0/16 private
  if (a === 192 && b === 168) return true;
  // 198.18.0.0/15 benchmarking
  if (a === 198 && (b === 18 || b === 19)) return true;
  // 198.51.100.0/24 documentation (TEST-NET-2)
  if (a === 198 && b === 51 && c === 100) return true;
  // 203.0.113.0/24 documentation (TEST-NET-3)
  if (a === 203 && b === 0 && c === 113) return true;
  // 224.0.0.0/4 multicast
  if (a >= 224 && a <= 239) return true;
  // 240.0.0.0/4 reserved + 255.255.255.255 broadcast
  if (a >= 240) return true;
  return false;
}

function parseIPv6(address: string): number[] | null {
  let input = address.trim();
  if (input.startsWith("[") && input.endsWith("]")) {
    input = input.slice(1, -1);
  }
  if (input.length === 0 || input.includes("%")) {
    return null;
  }
  const lower = input.toLowerCase();

  // Embedded IPv4 tail (e.g. ::ffff:127.0.0.1 or 2001:db8::192.0.2.1)
  let tail: number[] = [];
  let head = lower;
  const lastColon = lower.lastIndexOf(":");
  if (lastColon >= 0) {
    const maybeV4 = lower.slice(lastColon + 1);
    if (maybeV4.includes(".")) {
      const v4 = parseIPv4(maybeV4);
      if (!v4) return null;
      tail = [(v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]];
      head = lower.slice(0, lastColon);
      if (head.endsWith(":")) {
        head = head.slice(0, -1);
      }
    }
  }

  const halves = head.split("::");
  if (halves.length > 2) {
    return null;
  }
  const parseGroups = (segment: string): number[] | null => {
    if (segment.length === 0) {
      return [];
    }
    const groups: number[] = [];
    for (const part of segment.split(":")) {
      if (!/^[0-9a-f]{1,4}$/.test(part)) {
        return null;
      }
      groups.push(Number.parseInt(part, 16));
    }
    return groups;
  };

  const left = parseGroups(halves[0] ?? "");
  if (!left) return null;
  const right = halves.length === 2 ? parseGroups(halves[1] ?? "") : [];
  if (!right) return null;

  const tailGroups = tail.length;
  const explicit = left.length + right.length + tailGroups;
  if (halves.length === 1) {
    return explicit === 8 ? [...left, ...tail] : null;
  }
  if (explicit > 7) {
    return null;
  }
  const zeros = new Array<number>(8 - explicit).fill(0);
  return [...left, ...zeros, ...right, ...tail];
}

function isBlockedIPv6(groups: readonly number[]): boolean {
  const g = (index: number): number => groups[index] ?? 0;

  // :: (unspecified), ::1 (loopback) and IPv4-compatible ::/96: the first five
  // groups are zero. Note that WHATWG URL normalizes `::ffff:127.0.0.1` into
  // `::ffff:7f00:1`, so the mapped prefix is groups[5] === 0xffff, not groups[6].
  const firstFiveZero = [0, 1, 2, 3, 4].every((index) => g(index) === 0);
  if (firstFiveZero && (g(5) === 0 || g(5) === 0xffff)) {
    return true;
  }
  // IPv4-translated ::ffff:0:0:0/96
  if ([0, 1, 2, 3].every((i) => g(i) === 0) && g(4) === 0xffff && g(5) === 0) {
    return true;
  }
  const first = g(0);
  // fc00::/7 unique local
  if ((first & 0xfe00) === 0xfc00) return true;
  // fe80::/10 link-local
  if ((first & 0xffc0) === 0xfe80) return true;
  // fec0::/10 deprecated site-local
  if ((first & 0xffc0) === 0xfec0) return true;
  // ff00::/8 multicast
  if ((first & 0xff00) === 0xff00) return true;
  // 100::/64 discard-only
  if (first === 0x0100 && g(1) === 0 && g(2) === 0 && g(3) === 0) return true;
  // 2001:db8::/32 documentation
  if (first === 0x2001 && g(1) === 0x0db8) return true;
  // 2001:10::/28 ORCHID / 2001:20::/28 ORCHIDv2
  if (first === 0x2001 && ((g(1) & 0xfff0) === 0x0010 || (g(1) & 0xfff0) === 0x0020)) return true;
  // 2002::/16 6to4 — always blocked: it embeds an IPv4 address in groups 1..2
  if (first === 0x2002) {
    return true;
  }
  // 64:ff9b::/96 NAT64 well-known prefix
  if (first === 0x0064 && g(1) === 0xff9b && g(2) === 0 && g(3) === 0 && g(4) === 0 && g(5) === 0) {
    return true;
  }
  // 64:ff9b:1::/48 local-use NAT64
  if (first === 0x0064 && g(1) === 0xff9b && g(2) === 0x0001) return true;
  return false;
}

/** Returns true when the literal IP address belongs to a private, loopback, link-local or reserved range. */
export function isBlockedAddress(address: string): boolean {
  const v4 = parseIPv4(address);
  if (v4) {
    return isBlockedIPv4(v4[0], v4[1], v4[2]);
  }
  const v6 = parseIPv6(address);
  if (v6) {
    return isBlockedIPv6(v6);
  }
  // Unparseable address: treat as blocked rather than allowing it.
  return true;
}

/** Detects whether a hostname string is an IP literal (IPv4 or bracketed/unbracketed IPv6). */
export function isIpLiteral(hostname: string): boolean {
  return parseIPv4(hostname) !== null || parseIPv6(hostname) !== null;
}

/** True for IPv4 127.0.0.0/8 and IPv6 ::1 loopback addresses. */
export function isLoopbackAddress(address: string): boolean {
  const v4 = parseIPv4(address);
  if (v4) {
    return v4[0] === 127;
  }
  const v6 = parseIPv6(address);
  if (!v6) {
    return false;
  }
  return [0, 1, 2, 3, 4, 5, 6].every((index) => v6[index] === 0) && v6[7] === 1;
}

/**
 * Validates a URL before any network activity. Throws a permanent
 * `invalid_url` or `blocked_destination` error with a redacted message.
 *
 * `allowLoopback` (used only for local fixtures/tests) permits loopback
 * destinations; private, link-local, metadata and reserved ranges stay blocked.
 */
export function assertAllowedHttpUrl(rawUrl: string, allowLoopback = false): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw permanentError("invalid_url", "Source URL is not a valid absolute URL.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw permanentError("invalid_url", "Only http:// and https:// source URLs are allowed.");
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw permanentError("invalid_url", "Source URLs must not contain embedded credentials.");
  }
  const hostname = parsed.hostname.toLowerCase();
  if (hostname.length === 0) {
    throw permanentError("invalid_url", "Source URL must include a host name.");
  }
  if (hostname.startsWith("[") || isIpLiteral(hostname)) {
    const bare = hostname.startsWith("[") ? hostname.slice(1, -1) : hostname;
    if (allowLoopback && isLoopbackAddress(bare)) {
      return parsed;
    }
    if (isBlockedAddress(bare)) {
      throw permanentError(
        "blocked_destination",
        `Destination ${parsed.protocol}//${parsed.host} is a private, loopback, link-local or reserved address.`,
      );
    }
    return parsed;
  }
  const bareHost = hostname.endsWith(".") ? hostname.slice(0, -1) : hostname;
  const isLocalName =
    BLOCKED_HOSTNAMES.has(bareHost) ||
    BLOCKED_HOSTNAME_SUFFIXES.some((suffix) => bareHost.endsWith(suffix));
  if (isLocalName) {
    if (allowLoopback && (bareHost === "localhost" || bareHost.endsWith(".localhost"))) {
      return parsed;
    }
    throw permanentError(
      "blocked_destination",
      `Destination ${parsed.protocol}//${parsed.host} is a local host name and is not allowed.`,
    );
  }
  return parsed;
}

export async function defaultDnsLookup(hostname: string): Promise<readonly DnsAddress[]> {
  const records = await dnsLookup(hostname, { all: true, verbatim: true });
  return records.map((record) => ({ address: record.address, family: record.family }));
}

export interface ValidatedDestination {
  readonly url: URL;
  readonly addresses: readonly DnsAddress[];
}

/**
 * Validates the URL and resolves its host to a set of addresses that are all
 * allowed to be contacted. For IP literals the literal itself is returned.
 */
export async function resolveValidatedDestination(
  rawUrl: string,
  options: {
    readonly allowPrivateNetwork: boolean;
    readonly lookup?: DnsLookupFn;
  },
): Promise<ValidatedDestination> {
  const url = assertAllowedHttpUrl(rawUrl, options.allowPrivateNetwork);
  const hostname = url.hostname.toLowerCase();
  const bare = hostname.startsWith("[") ? hostname.slice(1, -1) : hostname;

  if (isIpLiteral(bare)) {
    return {
      url,
      addresses: [{ address: bare, family: bare.includes(":") ? 6 : 4 }],
    };
  }

  const lookupFn = options.lookup ?? defaultDnsLookup;
  let addresses: readonly DnsAddress[];
  try {
    addresses = await lookupFn(bare);
  } catch (error) {
    throw transientError("dns_error", `DNS lookup failed for host "${url.host}".`, {
      cause: error,
    });
  }
  if (addresses.length === 0) {
    throw transientError("dns_error", `DNS lookup returned no addresses for host "${url.host}".`);
  }
  for (const address of addresses) {
    const loopbackAllowed = options.allowPrivateNetwork && isLoopbackAddress(address.address);
    if (!loopbackAllowed && isBlockedAddress(address.address)) {
      throw permanentError(
        "blocked_destination",
        `Host "${url.host}" resolves to a private, loopback, link-local or reserved address.`,
      );
    }
  }
  return { url, addresses };
}

/**
 * Builds a `lookup` implementation for node:http/https that only ever returns
 * the addresses that were already validated for this request. This closes the
 * DNS-rebinding window between validation and socket connect.
 */
export function createPinnedLookup(addresses: readonly DnsAddress[]) {
  const first = addresses[0]!;
  return (
    _hostname: string,
    options: { all?: boolean } | undefined,
    callback: (
      error: NodeJS.ErrnoException | null,
      address: string | readonly DnsAddress[],
      family?: number,
    ) => void,
  ): void => {
    if (options?.all) {
      callback(
        null,
        addresses.map((entry) => ({ address: entry.address, family: entry.family })),
      );
      return;
    }
    callback(null, first.address, first.family);
  };
}
