import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';

/**
 * Whether an address someone typed may be handed to a service that will fetch
 * it. Only http and https, and only a host whose every address is public: a
 * service that fetches what it is told would otherwise read an admin page on
 * the local network for whoever asks.
 *
 * What this cannot see: the service resolves the name again itself and follows
 * redirects, so a public host that answers with a redirect to an internal
 * address, or changes its DNS record in between, is up to that service.
 */

const NOT_PUBLIC = new BlockList();
for (const [net, prefix] of [
    ['0.0.0.0', 8],
    ['10.0.0.0', 8],
    ['100.64.0.0', 10],
    ['127.0.0.0', 8],
    ['169.254.0.0', 16],
    ['172.16.0.0', 12],
    ['192.0.0.0', 24],
    ['192.0.2.0', 24],
    ['192.88.99.0', 24],
    ['192.168.0.0', 16],
    ['198.18.0.0', 15],
    ['198.51.100.0', 24],
    ['203.0.113.0', 24],
    ['224.0.0.0', 4],
    ['240.0.0.0', 4]
] as const) {
    NOT_PUBLIC.addSubnet(net, prefix, 'ipv4');
}
// Inside 2000::/3, the only range handed out as public: protocol assignments
// with Teredo, documentation, and 6to4, which carries an IPv4 address.
for (const [net, prefix] of [
    ['2001::', 23],
    ['2001:db8::', 32],
    ['2002::', 16],
    ['3fff::', 20]
] as const) {
    NOT_PUBLIC.addSubnet(net, prefix, 'ipv6');
}
const GLOBAL_V6 = new BlockList();
GLOBAL_V6.addSubnet('2000::', 3, 'ipv6');

/** Fails closed: anything that is not an address, or only wraps one (`::ffff:…`, NAT64), is not public. */
export function isPublicAddress(ip: string): boolean {
    const family = isIP(ip);
    if (family === 4) return !NOT_PUBLIC.check(ip, 'ipv4');
    return family === 6 && GLOBAL_V6.check(ip, 'ipv6') && !NOT_PUBLIC.check(ip, 'ipv6');
}

export type Resolve = (host: string) => Promise<string[]>;
const resolveHost: Resolve = async host => (await lookup(host, { all: true })).map(found => found.address);

/** The parsed address, or why it is refused. The reason never repeats the address: it can carry a key. */
export async function checkPublicUrl(value: string, resolve: Resolve = resolveHost): Promise<{ url: URL } | { refused: string }> {
    let url: URL;
    try {
        url = new URL(value.trim());
    } catch {
        return { refused: 'it is not a full web address starting with http:// or https://' };
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return { refused: 'only http and https addresses are accepted' };
    // The parser has already turned 0x7f000001, 2130706433 and 127.1 into 127.0.0.1.
    const host = url.hostname.replace(/^\[|\]$/g, '');
    let addresses: string[];
    if (isIP(host) !== 0) {
        addresses = [host];
    } else {
        try {
            addresses = await resolve(host);
        } catch {
            addresses = [];
        }
    }
    if (addresses.length === 0) return { refused: 'its host name could not be resolved' };
    if (!addresses.every(isPublicAddress)) return { refused: 'it points to an internal address' };
    return { url };
}
