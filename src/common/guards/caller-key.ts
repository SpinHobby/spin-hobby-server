import { createHmac, randomBytes } from 'node:crypto';
import { isIPv6 } from 'node:net';

/** New in every process: what the counters keep cannot be matched to an email, a code or an address outside of it. */
const SECRET = randomBytes(32);

/** A short keyed hash, so the counters never hold what they count. */
export const secretKey = (...parts: string[]) =>
  createHmac('sha256', SECRET).update(JSON.stringify(parts)).digest('base64url');

/**
 * The network a request came from. An IPv4 address is itself. One household gets a whole /64 of IPv6 addresses, and its devices change
 * theirs every day, so an IPv6 address counts as its first 64 bits.
 */
export function networkOf(ip: string | null | undefined): string {
  const address = (ip ?? '').split('%')[0];
  const v4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (v4) return v4[1];
  if (!isIPv6(address)) return address || 'unknown';
  const [head, tail] = address.split('::');
  const groups = head ? head.split(':') : [];
  if (tail !== undefined) {
    const after = tail ? tail.split(':') : [];
    // a dotted IPv4 ending stands for two groups
    const width = after.length + (after.at(-1)?.includes('.') ? 1 : 0);
    while (groups.length + width < 8) groups.push('0');
    groups.push(...after);
  }
  return `${groups
    .slice(0, 4)
    .map((g) => parseInt(g, 16).toString(16))
    .join(':')}::/64`;
}
