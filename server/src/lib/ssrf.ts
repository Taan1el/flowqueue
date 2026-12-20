import net from 'node:net';

/**
 * Rules for where the server may send webhook requests.
 *
 * Private, loopback, link-local and other non-public destinations are refused.
 * An operator can allow some of them on purpose with WEBHOOK_ALLOWED_HOSTS:
 * a host name (allows whatever it resolves to), an address, or a CIDR range.
 */
export type HostRule = { type: 'host'; host: string } | { type: 'net'; text: string; list: net.BlockList };

export const BLOCKED_MESSAGE = 'a private, loopback or link-local address';

const BLOCKED_V4 = new net.BlockList();
const BLOCKED_V6 = new net.BlockList();

for (const [address, prefix] of [
  ['0.0.0.0', 8], // "this" network
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // carrier-grade NAT
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local, including cloud metadata services
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved and broadcast
] as const) {
  BLOCKED_V4.addSubnet(address, prefix, 'ipv4');
}

for (const [address, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['100::', 64], // discard-only
  ['2001::', 32], // Teredo
  ['2001:db8::', 32], // documentation
  ['64:ff9b:1::', 48], // local-use NAT64
  ['fc00::', 7], // unique local
  ['fe80::', 10], // link-local
  ['fec0::', 10], // deprecated site-local
  ['ff00::', 8], // multicast
] as const) {
  BLOCKED_V6.addSubnet(address, prefix, 'ipv6');
}

const PRIVATE_NAME_SUFFIXES = ['.localhost', '.local', '.internal', '.localdomain', '.home.arpa'];

function stripBrackets(host: string): string {
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  const zone = bare.indexOf('%');
  return (zone === -1 ? bare : bare.slice(0, zone)).toLowerCase();
}

function normalizeHost(host: string): string {
  const bare = stripBrackets(host);
  return bare.endsWith('.') ? bare.slice(0, -1) : bare;
}

/** Eight 16-bit groups of an IPv6 address, or null when the text is not one. */
export function expandIPv6(address: string): number[] | null {
  let text = stripBrackets(address);
  if (!net.isIPv6(text)) return null;
  const tail = text.lastIndexOf(':');
  if (text.includes('.')) {
    const quad = text.slice(tail + 1).split('.').map(Number);
    if (quad.length !== 4 || quad.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    text = `${text.slice(0, tail + 1)}${((quad[0] << 8) | quad[1]).toString(16)}:${((quad[2] << 8) | quad[3]).toString(16)}`;
  }
  const [head, rest] = text.split('::');
  const left = head === '' ? [] : head.split(':');
  const right = rest === undefined || rest === '' ? [] : rest.split(':');
  const missing = 8 - left.length - right.length;
  if (rest === undefined ? missing !== 0 : missing < 1) return null;
  const groups = [...left, ...Array(rest === undefined ? 0 : missing).fill('0'), ...right].map((g) => parseInt(g, 16));
  return groups.length === 8 && groups.every((g) => g >= 0 && g <= 0xffff) ? groups : null;
}

function dotted(high: number, low: number): string {
  return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
}

/** The IPv4 address an IPv6 address carries (mapped, NAT64, 6to4 or the old compatible form), if any. */
export function embeddedIPv4(groups: number[]): string | null {
  const zeroPrefix = groups.slice(0, 5).every((g) => g === 0);
  if (zeroPrefix && groups[5] === 0xffff) return dotted(groups[6], groups[7]); // ::ffff:a.b.c.d
  if (zeroPrefix && groups[5] === 0) return dotted(groups[6], groups[7]); // ::a.b.c.d
  if (groups[0] === 0x64 && groups[1] === 0xff9b && groups.slice(2, 6).every((g) => g === 0)) return dotted(groups[6], groups[7]);
  if (groups[0] === 0x2002) return dotted(groups[1], groups[2]); // 6to4
  return null;
}

/** True for an address that is not a public destination. Text that is not an IP address counts as blocked. */
export function isBlockedAddress(address: string): boolean {
  const text = stripBrackets(address);
  if (net.isIPv4(text)) return BLOCKED_V4.check(text, 'ipv4');
  const groups = expandIPv6(text);
  if (!groups) return true;
  const embedded = embeddedIPv4(groups);
  if (embedded && BLOCKED_V4.check(embedded, 'ipv4')) return true;
  return BLOCKED_V6.check(text, 'ipv6');
}

/** Reads WEBHOOK_ALLOWED_HOSTS: comma separated host names, addresses or CIDR ranges. Throws on a bad entry. */
export function parseHostRules(raw: string | undefined): HostRule[] {
  if (!raw) return [];
  const rules: HostRule[] = [];
  for (const part of raw.split(',')) {
    const entry = part.trim().toLowerCase();
    if (entry === '') continue;
    const fail = (): never => {
      throw new Error(`WEBHOOK_ALLOWED_HOSTS entries must be host names, IP addresses or CIDR ranges, got "${part.trim()}"`);
    };
    if (entry.includes('/')) {
      const [address, prefixText, ...more] = entry.split('/');
      const family = net.isIPv4(address) ? 'ipv4' : net.isIPv6(address) ? 'ipv6' : null;
      const prefix = Number(prefixText);
      if (more.length > 0 || !family || !/^\d+$/.test(prefixText) || prefix > (family === 'ipv4' ? 32 : 128)) fail();
      const list = new net.BlockList();
      list.addSubnet(address, prefix, family!);
      rules.push({ type: 'net', text: entry, list });
    } else if (net.isIP(stripBrackets(entry))) {
      const address = stripBrackets(entry);
      const list = new net.BlockList();
      list.addAddress(address, net.isIPv4(address) ? 'ipv4' : 'ipv6');
      rules.push({ type: 'net', text: address, list });
    } else if (/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(entry)) {
      rules.push({ type: 'host', host: entry });
    } else {
      fail();
    }
  }
  return rules;
}

function allowsHost(rules: HostRule[], host: string): boolean {
  const name = normalizeHost(host);
  return rules.some((rule) => rule.type === 'host' && rule.host === name);
}

function allowsAddress(rules: HostRule[], address: string): boolean {
  const text = stripBrackets(address);
  const groups = net.isIPv6(text) ? expandIPv6(text) : null;
  const mapped = groups && groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff ? dotted(groups[6], groups[7]) : null;
  const candidate = mapped ?? text;
  const family = net.isIPv4(candidate) ? 'ipv4' : 'ipv6';
  return rules.some((rule) => rule.type === 'net' && rule.list.check(candidate, family));
}

/**
 * Why a resolved address may not be used for `host`, or null when it may.
 * A blocked address is accepted only when the operator allowed the host name or the address.
 */
export function addressProblem(host: string, address: string, rules: HostRule[]): string | null {
  if (!isBlockedAddress(address)) return null;
  return allowsHost(rules, host) || allowsAddress(rules, address) ? null : BLOCKED_MESSAGE;
}

/** Checks what can be known without a lookup: the scheme, credentials, address literals and private host names. */
export function urlProblem(url: URL, rules: HostRule[]): string | null {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'must be a valid http or https URL';
  if (url.username !== '' || url.password !== '') return 'must not contain a user name or password';
  const host = normalizeHost(url.hostname);
  if (host === '') return 'must be a valid http or https URL';
  if (net.isIP(host)) return addressProblem(host, host, rules) ? `must not point to ${BLOCKED_MESSAGE}` : null;
  const privateName = host === 'localhost' || PRIVATE_NAME_SUFFIXES.some((suffix) => host.endsWith(suffix));
  if (privateName && !allowsHost(rules, host)) return `must not point to ${BLOCKED_MESSAGE}`;
  return null;
}
