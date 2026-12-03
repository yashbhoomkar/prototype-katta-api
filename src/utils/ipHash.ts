import { createHmac } from 'node:crypto';

// One person can hold a whole IPv6 /64, so count those as one sender. IPv4 stays as is.
export function senderKey(ip: string | undefined): string {
  if (!ip) return 'unknown';
  ip = ip.toLowerCase();
  if (ip.includes('.')) return ip.slice(ip.lastIndexOf(':') + 1); // IPv4, or IPv4 embedded in IPv6 (::ffff:1.2.3.4)
  if (!ip.includes(':')) return ip; // IPv4
  const [head = '', tail = ''] = ip.split('::');
  const groups = head ? head.split(':') : [];
  if (ip.includes('::')) {
    const rest = tail ? tail.split(':') : [];
    while (groups.length + rest.length < 8) groups.push('0');
    groups.push(...rest);
  }
  // IPv4-mapped in hex form (::ffff:c000:201) is an IPv4 sender too.
  if (ip.includes('::') || groups.length === 8) {
    const n = groups.map((g) => parseInt(g || '0', 16));
    if (n.length === 8 && n.slice(0, 5).every((x) => x === 0) && n[5] === 0xffff) {
      return `${n[6]! >> 8}.${n[6]! & 255}.${n[7]! >> 8}.${n[7]! & 255}`;
    }
  }
  // Numeric, so 2001:0db8 and 2001:db8 are the same prefix.
  return groups
    .slice(0, 4)
    .map((g) => parseInt(g || '0', 16).toString(16))
    .join(':');
}

// A hash of the sender's address that changes every UTC day and cannot be reversed without the
// secret salt. Used only to spot repeats within one day; the address itself is never stored.
export function dailyIpHash(salt: string, ip: string, now = new Date()): string {
  const day = now.toISOString().slice(0, 10);
  return createHmac('sha256', salt).update(`${day}|${ip}`).digest('hex');
}
