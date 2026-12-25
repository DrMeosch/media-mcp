import { describe, expect, it } from 'vitest';
import { checkPublicUrl, isPublicAddress } from '../src/core/publicAddress.ts';

const resolve = async (host: string): Promise<string[]> => {
    const known: Record<string, string[]> = {
        'feeds.example.org': ['93.184.216.34', '2606:2800:220:1:248:1893:25c8:1946'],
        'inside.example.org': ['192.168.1.5'],
        'half.example.org': ['93.184.216.34', '10.0.0.5'],
        localhost: ['127.0.0.1'],
        'empty.example.org': []
    };
    const found = known[host];
    if (found === undefined) throw new Error(`ENOTFOUND ${host}`);
    return found;
};
const refused = async (url: string): Promise<string | undefined> => {
    const result = await checkPublicUrl(url, resolve);
    return 'refused' in result ? result.refused : undefined;
};

describe('isPublicAddress', () => {
    it.each(['93.184.216.34', '8.8.8.8', '172.32.0.1', '100.128.0.1', '2606:2800:220:1::1', '2a00:1450:4001::1'])('%s is public', ip => {
        expect(isPublicAddress(ip)).toBe(true);
    });

    it.each([
        '0.0.0.0', '10.1.2.3', '100.64.0.1', '127.0.0.1', '169.254.169.254', '172.16.0.1', '172.31.255.255', '192.168.0.1', '198.18.0.1', '224.0.0.1', '255.255.255.255',
        '::', '::1', 'fe80::1', 'fc00::1', 'fd12::1', 'ff02::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '64:ff9b::7f00:1', '2002:7f00:1::', '2001:db8::1', 'feeds.example.org', ''
    ])('%s is not', ip => {
        expect(isPublicAddress(ip)).toBe(false);
    });
});

describe('checkPublicUrl', () => {
    it('takes http and https addresses of a public host', async () => {
        expect(await refused('https://feeds.example.org/a.xml?key=1')).toBeUndefined();
        expect(await refused('http://93.184.216.34/a.xml')).toBeUndefined();
    });

    it('refuses an internal address however it is written', async () => {
        for (const host of ['localhost', '127.0.0.1', '127.1', '2130706433', '0x7f000001', '0177.0.0.1', '[::1]', '[::ffff:127.0.0.1]', 'inside.example.org', 'half.example.org']) {
            expect(await refused(`http://${host}/feed`), host).toContain('internal');
        }
    });

    it('refuses what it cannot resolve, other schemes and half addresses', async () => {
        expect(await refused('https://nowhere.example.org/')).toContain('resolved');
        expect(await refused('https://empty.example.org/')).toContain('resolved');
        expect(await refused('file:///etc/passwd')).toContain('http');
        expect(await refused('feeds.example.org/a.xml')).toContain('http');
    });

    it('never repeats the address, which can carry a key', async () => {
        for (const url of ['http://inside.example.org/?key=abc', 'ftp://x.example.org/?key=abc', 'not an address key=abc', 'https://nowhere.example.org/?key=abc']) {
            expect(await refused(url)).not.toMatch(/key|abc|example/);
        }
    });
});
