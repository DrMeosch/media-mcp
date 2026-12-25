import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (p: string): string => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

interface Locked {
    license?: string;
    dev?: boolean;
}

describe('THIRD-PARTY.md', () => {
    // Names and licences, not versions, so that a security update of a package stays green.
    it('lists exactly the npm packages the image ships, with their licences', () => {
        const { packages } = JSON.parse(read('package-lock.json')) as { packages: Record<string, Locked> };
        const shipped = Object.entries(packages)
            .filter(([path, p]) => path !== '' && !p.dev)
            .map(([path, p]) => `${path.split('node_modules/').at(-1)} ${p.license}`);
        const table = read('THIRD-PARTY.md').split('\n## Base image')[0]!;
        const listed = [...table.matchAll(/^\| (\S+) \| (\S+) \|$/gm)]
            .filter(([, name]) => name !== 'Package')
            .map(([, name, licence]) => `${name} ${licence}`);
        expect(listed.sort()).toEqual([...new Set(shipped)].sort());
    });
});
