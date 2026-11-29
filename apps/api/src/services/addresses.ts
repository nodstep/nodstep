/**
 * Which network addresses the server may reach on someone else's say-so: a
 * download link, a connector's address, or the sign-in service a connector's
 * server points to. Link-local addresses (where clouds keep their metadata
 * service), unspecified, multicast and reserved addresses are never reached.
 * Addresses inside a network are reached only where a system admin chose
 * them.
 */
import { BlockList, isIP } from 'node:net';

/** Addresses inside a network. Reached only for a host a system admin named exactly. */
const INSIDE = new BlockList();
INSIDE.addSubnet('10.0.0.0', 8);
INSIDE.addSubnet('172.16.0.0', 12);
INSIDE.addSubnet('192.168.0.0', 16);
INSIDE.addSubnet('100.64.0.0', 10);
INSIDE.addSubnet('127.0.0.0', 8);
// Kept for testing network equipment, and used inside some networks.
INSIDE.addSubnet('198.18.0.0', 15);
INSIDE.addAddress('::1', 'ipv6');
INSIDE.addSubnet('fc00::', 7, 'ipv6');
// Site-local, an old form of private IPv6 address.
INSIDE.addSubnet('fec0::', 10, 'ipv6');

/** Addresses never reached: link-local (where clouds keep their metadata service), unspecified, multicast and reserved. */
const NEVER = new BlockList();
NEVER.addSubnet('169.254.0.0', 16);
NEVER.addSubnet('0.0.0.0', 8);
NEVER.addSubnet('224.0.0.0', 4);
NEVER.addSubnet('240.0.0.0', 4);
// Reserved for protocol use, and for documentation.
NEVER.addSubnet('192.0.0.0', 24);
NEVER.addSubnet('192.0.2.0', 24);
NEVER.addSubnet('198.51.100.0', 24);
NEVER.addSubnet('203.0.113.0', 24);
NEVER.addSubnet('fe80::', 10, 'ipv6');
NEVER.addAddress('::', 'ipv6');
NEVER.addSubnet('ff00::', 8, 'ipv6');
NEVER.addAddress('fd00:ec2::254', 'ipv6');
// Teredo hides the IPv4 address it reaches; documentation addresses reach nothing real.
NEVER.addSubnet('2001::', 32, 'ipv6');
NEVER.addSubnet('2001:db8::', 32, 'ipv6');

/** An IPv6 address as its 16 bytes. */
function ipv6Bytes(address: string): number[] | null {
  let text = address.toLowerCase().split('%')[0]!;
  // A trailing IPv4 part (::ffff:10.0.0.1) as two groups.
  const v4 = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (v4) text = text.slice(0, v4.index) + ((+v4[1]! << 8) | +v4[2]!).toString(16) + ':' + ((+v4[3]! << 8) | +v4[4]!).toString(16);
  const [head, tail] = text.split('::') as [string, string | undefined];
  const groups = (s: string) => (s ? s.split(':').map((g) => parseInt(g, 16)) : []);
  const h = groups(head);
  const t = tail === undefined ? [] : groups(tail);
  const all = tail === undefined ? h : [...h, ...Array(8 - h.length - t.length).fill(0), ...t];
  if (all.length !== 8 || all.some((g) => Number.isNaN(g))) return null;
  return all.flatMap((g) => [g >> 8, g & 0xff]);
}

/**
 * The IPv4 address an IPv6 address carries, if it is a form that reaches an
 * IPv4 host: mapped (::ffff:a.b.c.d), translated (::ffff:0:a.b.c.d),
 * compatible (::a.b.c.d), NAT64 (64:ff9b::a.b.c.d, 64:ff9b:1::a.b.c.d) or
 * 6to4 (2002:a.b.c.d::).
 */
function embeddedIpv4(address: string): string | null {
  const b = ipv6Bytes(address);
  if (!b) return null;
  const zero = (from: number, to: number) => b.slice(from, to).every((x) => x === 0);
  const v4 = (at: number) => b.slice(at, at + 4).join('.');
  if (zero(0, 10) && b[10] === 0xff && b[11] === 0xff) return v4(12);
  // IPv4-translated (::ffff:0:a.b.c.d).
  if (zero(0, 8) && b[8] === 0xff && b[9] === 0xff && zero(10, 12)) return v4(12);
  if (zero(0, 12) && !zero(12, 14)) return v4(12);
  if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b) {
    // Well-known NAT64 (64:ff9b::/96) and local-use NAT64 (64:ff9b:1::/48).
    if (zero(4, 12) || (b[4] === 0x00 && b[5] === 0x01)) return v4(12);
  }
  if (b[0] === 0x20 && b[1] === 0x02) return v4(2);
  return null;
}

/** An IPv6 address that carries an IPv4 one is judged as that IPv4 address. */
function normalise(address: string): { address: string; family: 4 | 6 } {
  if (isIP(address) !== 6) return { address, family: 4 };
  const v4 = embeddedIpv4(address);
  return v4 ? { address: v4, family: 4 } : { address, family: 6 };
}

export function addressKind(address: string): 'never' | 'inside' | 'public' {
  const { address: a, family } = normalise(address);
  const type = family === 6 ? 'ipv6' : 'ipv4';
  if (NEVER.check(a, type)) return 'never';
  if (INSIDE.check(a, type)) return 'inside';
  return 'public';
}
