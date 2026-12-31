/**
 * Address policy for OpenAI-compatible endpoints.
 *
 * Admins type these addresses, and the server then sends requests (with an
 * API key) to them, so an address must not reach places the server can see
 * but the admin should not, such as cloud metadata services. Private networks
 * are allowed only when the endpoint is marked as local (self-hosted servers).
 *
 * The check runs when an endpoint is tested or saved. A DNS answer that changes
 * after the check (rebinding) is not covered; only admins can add endpoints.
 */
import { BlockList, isIP } from 'node:net';
import { lookup } from 'node:dns/promises';

/** Resolves a host name to every address it points at. */
export type AddressLookup = (hostname: string) => Promise<string[]>;

const resolveAll: AddressLookup = async (hostname) =>
  (await lookup(hostname, { all: true, verbatim: true })).map(a => a.address);

/** Cloud metadata host names, refused even when they resolve to an allowed address. */
const METADATA_HOSTNAMES = new Set(['metadata.google.internal', 'metadata.goog', 'metadata']);

/** Never allowed: link-local and cloud metadata addresses, unspecified, multicast and broadcast. */
const ALWAYS_BLOCKED = new BlockList();
ALWAYS_BLOCKED.addSubnet('169.254.0.0', 16, 'ipv4');
ALWAYS_BLOCKED.addSubnet('0.0.0.0', 8, 'ipv4');
ALWAYS_BLOCKED.addSubnet('224.0.0.0', 4, 'ipv4');
ALWAYS_BLOCKED.addAddress('255.255.255.255', 'ipv4');
ALWAYS_BLOCKED.addAddress('100.100.100.200', 'ipv4');
ALWAYS_BLOCKED.addAddress('192.0.0.192', 'ipv4');
ALWAYS_BLOCKED.addAddress('fd00:ec2::254', 'ipv6');
ALWAYS_BLOCKED.addSubnet('fe80::', 10, 'ipv6');
ALWAYS_BLOCKED.addAddress('::', 'ipv6');
ALWAYS_BLOCKED.addSubnet('ff00::', 8, 'ipv6');

/** Allowed only for endpoints marked as on the local network. */
const PRIVATE = new BlockList();
PRIVATE.addSubnet('10.0.0.0', 8, 'ipv4');
PRIVATE.addSubnet('172.16.0.0', 12, 'ipv4');
PRIVATE.addSubnet('192.168.0.0', 16, 'ipv4');
PRIVATE.addSubnet('127.0.0.0', 8, 'ipv4');
PRIVATE.addSubnet('100.64.0.0', 10, 'ipv4');
PRIVATE.addAddress('::1', 'ipv6');
PRIVATE.addSubnet('fc00::', 7, 'ipv6');

const IPV4_MAPPED_PREFIX = '::ffff:';

/** An address as the family the block lists check (IPv4-mapped IPv6 counts as IPv4). */
function familyOf(address: string): { address: string; family: 'ipv4' | 'ipv6' } {
  const lower = address.toLowerCase();
  if (lower.startsWith(IPV4_MAPPED_PREFIX) && isIP(lower.slice(IPV4_MAPPED_PREFIX.length)) === 4) {
    return { address: lower.slice(IPV4_MAPPED_PREFIX.length), family: 'ipv4' };
  }
  return { address: lower, family: isIP(lower) === 4 ? 'ipv4' : 'ipv6' };
}

function urlShapeProblem(url: URL, localNetwork: boolean): string | null {
  if (url.protocol === 'http:' && !localNetwork) {
    return 'Use https://, or mark the endpoint as on your local network to allow http://';
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return 'Base URL must start with https://';
  if (url.username || url.password) return 'Base URL must not contain a user name or password';
  if (url.search || url.hash) return 'Base URL must not contain query parameters or a fragment';
  return null;
}

function addressProblem(rawAddress: string, localNetwork: boolean): string | null {
  const { address, family } = familyOf(rawAddress);
  if (ALWAYS_BLOCKED.check(address, family)) return 'This address is not allowed';
  if (!localNetwork && PRIVATE.check(address, family)) {
    return 'This address is on a private network; mark the endpoint as on your local network to use it';
  }
  return null;
}

/**
 * Why an endpoint address is unacceptable, or null when it is fine. Resolves
 * the host name and checks every address it points at.
 */
export async function compatibleAddressProblem(
  raw: string,
  localNetwork: boolean,
  resolve: AddressLookup = resolveAll,
): Promise<string | null> {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return 'Base URL must be a full address such as https://example.com/v1';
  }
  const shape = urlShapeProblem(url, localNetwork);
  if (shape) return shape;

  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (METADATA_HOSTNAMES.has(host)) return 'This address is not allowed';
  let addresses: string[];
  try {
    addresses = isIP(host) ? [host] : await resolve(host);
  } catch {
    return 'Could not find this address; check the host name';
  }
  if (addresses.length === 0) return 'Could not find this address; check the host name';
  for (const address of addresses) {
    const problem = addressProblem(address, localNetwork);
    if (problem) return problem;
  }
  return null;
}
