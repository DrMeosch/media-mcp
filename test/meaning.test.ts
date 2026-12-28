import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { attachLogStore, detachLogStore } from '../src/core/logger.ts';
import type { LogStore } from '../src/core/logs.ts';
import { MeaningIndex } from '../src/core/meaning.ts';
import { VectorStore } from '../src/core/vectorStore.ts';
import { PodfetchAdapter } from '../src/services/podfetch.ts';
import { EMBEDDINGS, FakeEmbeddings, isCheck } from './helpers/embeddings.ts';
import { FAST, FakePodfetch, json, podfetchConfig, podfetchTools } from './helpers/podfetch.ts';

/** Forty passages of small talk with one about a submarine and one about bread. */
const SUBMARINE = 21;
const BREAD = 33;
const said = (i: number): string =>
    i === SUBMARINE ? 'She served on a submarine for years.' : i === BREAD ? 'The bakery opened before dawn.' : `Small talk number ${i} goes on for a while.`;
const TEXTS = Array.from({ length: 40 }, (_, i) => said(i));

const held = (): { promise: Promise<void>; release: () => void } => {
    let release = (): void => {};
    const promise = new Promise<void>(resolve => {
        release = resolve;
    });
    return { promise, release };
};

let gateway: FakeEmbeddings;
let logged: string[];
beforeEach(() => {
    gateway = new FakeEmbeddings();
    logged = [];
    attachLogStore({ write: (line: string) => logged.push(line) } as unknown as LogStore);
});
afterEach(() => {
    detachLogStore();
    vi.useRealTimers();
    vi.restoreAllMocks();
});

const index = (over: Record<string, unknown> = {}, store = new VectorStore()) => new MeaningIndex('podfetch', { ...EMBEDDINGS, ...over }, store, gateway.fetch);
const ref = (id: string) => ({ id, podcast: 'show' });
const passagesSent = (): string[] => gateway.texts.filter(t => TEXTS.includes(t));

describe('MeaningIndex', () => {
    it('finds the passage about it, asked in other words and in another language', async () => {
        const meaning = index();
        for (const question of ['Who went under water?', 'Wer fuhr auf einem U-Boot?']) {
            const nearest = await meaning.nearest(ref('e'), TEXTS, question, 1000);
            expect(nearest?.[0]).toBe(SUBMARINE);
            expect(nearest).toHaveLength(12);
        }
        expect(passagesSent()).toEqual(TEXTS);
    });

    it('sends the prefixes and the key as set', async () => {
        await index({ query_prefix: 'query: ', passage_prefix: 'text: ' }).nearest(ref('e'), ['one'], 'two', 1000);
        expect([...gateway.texts].sort()).toEqual(['query: two', 'text: one']);
        expect(new Set(gateway.keys)).toEqual(new Set(['Bearer embeddings-key']));
    });

    it('shares the work between a read and two questions at once', async () => {
        const meaning = index();
        meaning.prepare(ref('e'), TEXTS);
        const both = await Promise.all([meaning.nearest(ref('e'), TEXTS, 'under water', 1000), meaning.nearest(ref('e'), TEXTS, 'bread', 1000)]);
        expect(both.map(n => n?.[0])).toEqual([SUBMARINE, BREAD]);
        expect(passagesSent()).toEqual(TEXTS);
    });

    it('prepares again when the transcript changed', async () => {
        const meaning = index();
        await meaning.nearest(ref('e'), TEXTS, 'bread', 1000);
        const changed = TEXTS.map((t, i) => (i === 5 ? 'Fresh bread.' : i === BREAD ? 'Nothing.' : t));
        expect((await meaning.nearest(ref('e'), changed, 'bread', 1000))?.[0]).toBe(5);
    });

    it('leaves out only the passage that is too long', async () => {
        gateway.before = texts => (texts.includes(said(3)) ? json({ error: { code: 400, message: 'too large to process' } }, 400) : undefined);
        const nearest = await index().nearest(ref('e'), TEXTS.slice(0, 10), 'small talk', 1000);
        expect([...nearest!].sort()).toEqual([0, 1, 2, 4, 5, 6, 7, 8, 9]);
        expect(logged.join()).toContain('"leftOut":1');
    });

    it('does not take a service that refuses everything for a long passage', async () => {
        gateway.before = texts => (texts[0] === 'bread' || isCheck(texts[0]!) ? undefined : json({ error: 'no such text' }, 400));
        expect(await index().nearest(ref('e'), TEXTS, 'bread', 1000)).toBeUndefined();
        expect(logged.join()).toContain('"during":"passages"');
    });

    it.each<[string, (texts: string[]) => Response]>([
        ['a wrong key', () => json({ error: 'the question was bread' }, 401)],
        ['a server error', () => json({}, 500)],
        ['no JSON', () => new Response('<html>')],
        ['one vector too few', texts => json({ data: new FakeEmbeddings().answer(texts.slice(1)).data })],
        ['vectors in another order', texts => json({ data: new FakeEmbeddings().answer([...texts, 'x']).data.slice(1) })],
        ['something else than numbers', texts => json({ data: texts.map((_, index) => ({ index, embedding: ['a'] })) })]
    ])('gives up at once on %s, tries nothing for a minute, then again', async (_, answer) => {
        vi.useFakeTimers({ toFake: ['Date'] });
        const meaning = index();
        gateway.before = answer;
        expect(await meaning.nearest(ref('e'), TEXTS, 'bread', 60_000)).toBeUndefined();
        const calls = gateway.calls.length;
        gateway.before = () => undefined;
        vi.advanceTimersByTime(59_000);
        meaning.prepare(ref('e'), TEXTS);
        expect(await meaning.nearest(ref('e'), TEXTS, 'bread', 1000)).toBeUndefined();
        expect(gateway.calls).toHaveLength(calls);
        vi.advanceTimersByTime(2_000);
        expect((await meaning.nearest(ref('e'), TEXTS, 'bread', 1000))?.[0]).toBe(BREAD);
    });

    it('goes on where a failure stopped it', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        const meaning = index();
        gateway.before = texts => (texts.includes(said(20)) ? json({}, 503) : undefined);
        expect(await meaning.nearest(ref('e'), TEXTS, 'bread', 1000)).toBeUndefined();
        gateway.before = () => undefined;
        vi.advanceTimersByTime(61_000);
        expect((await meaning.nearest(ref('e'), TEXTS, 'bread', 1000))?.[0]).toBe(BREAD);
        expect(gateway.texts.filter(t => t === said(0))).toHaveLength(1);
    });

    it('keeps a question no longer than it asked for, and has the episode ready for the next', async () => {
        const slow = held();
        gateway.before = async texts => {
            if (texts.includes(said(0))) await slow.promise;
            return undefined;
        };
        const meaning = index();
        expect(await meaning.nearest(ref('e'), TEXTS, 'bread', 30)).toBeUndefined();
        slow.release();
        expect((await meaning.nearest(ref('e'), TEXTS, 'bread', 1000))?.[0]).toBe(BREAD);
        expect(passagesSent()).toEqual(TEXTS);
    });

    /** Lets the fake timers run out the time limit of a call too. */
    const fakeTime = (): void => {
        vi.useFakeTimers();
        vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
            const controller = new AbortController();
            setTimeout(() => controller.abort(new DOMException('timed out', 'TimeoutError')), ms);
            return controller.signal;
        });
    };
    const never = new Promise<undefined>(() => {});

    it('waits more than ten seconds for a question only while the episode is being prepared', async () => {
        fakeTime();
        const slow = held();
        gateway.before = async texts => {
            if (!isCheck(texts[0]!)) await slow.promise;
            return undefined;
        };
        const meaning = index();
        const first = meaning.nearest(ref('e'), TEXTS, 'bread', 100_000);
        await vi.advanceTimersByTimeAsync(11_000);
        slow.release();
        expect((await first)?.[0]).toBe(BREAD);

        gateway.before = () => never;
        const next = meaning.nearest(ref('e'), TEXTS, 'bread', 100_000);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(await next).toBeUndefined();
        expect(logged.join()).toContain('"during":"question"');
    });

    it('ends a hanging question when the passages fail, and pauses once only', async () => {
        fakeTime();
        gateway.before = texts => (texts[0] === 'bread' ? never : json({}, 500));
        const meaning = index();
        expect(await meaning.nearest(ref('e'), TEXTS, 'bread', 100_000)).toBeUndefined();
        gateway.before = () => undefined;
        await vi.advanceTimersByTimeAsync(101_000);
        expect((await meaning.nearest(ref('e'), TEXTS, 'bread', 1000))?.[0]).toBe(BREAD);
        expect(logged.filter(line => line.includes('the embedding service failed'))).toHaveLength(1);
    });

    it('lets go of a question about an episode added during a call that fails', async () => {
        const slow = held();
        gateway.before = async texts => {
            if (!texts.includes('read')) return undefined;
            await slow.promise;
            return json({}, 500);
        };
        const meaning = index();
        meaning.prepare(ref('read'), ['read']);
        const asked = meaning.nearest(ref('asked'), TEXTS, 'bread', 60_000);
        slow.release();
        expect(await asked).toBeUndefined();
    });

    it('does not pause for a question that only had too little time', async () => {
        const meaning = index();
        await meaning.nearest(ref('e'), TEXTS, 'bread', 1000);
        gateway.before = () => never;
        expect(await meaning.nearest(ref('e'), TEXTS, 'bread', 30)).toBeUndefined();
        gateway.before = () => undefined;
        expect((await meaning.nearest(ref('e'), TEXTS, 'bread', 1000))?.[0]).toBe(BREAD);
        expect(logged.join()).not.toContain('the embedding service failed');
    });

    it('prepares the episode even with no time left to wait', async () => {
        expect(await index().nearest(ref('e'), TEXTS, 'bread', 0)).toBeUndefined();
        await vi.waitFor(() => expect(passagesSent()).toEqual(TEXTS));
    });

    it('puts an episode somebody waits for before one that was only read', async () => {
        const slow = held();
        gateway.before = async texts => {
            if (texts.includes('read 0')) await slow.promise;
            return undefined;
        };
        const meaning = index();
        meaning.prepare(ref('read'), Array.from({ length: 40 }, (_, i) => `read ${i}`));
        const asked = meaning.nearest(ref('asked'), TEXTS, 'bread', 1000);
        slow.release();
        expect((await asked)?.[0]).toBe(BREAD);
        expect(gateway.texts).not.toContain('read 39');
        await vi.waitFor(() => expect(gateway.texts).toContain('read 39'));
    });

    it('prepares each of many episodes once', async () => {
        const meaning = index();
        for (let i = 0; i <= 60; i += 1) await meaning.nearest(ref(`e${i}`), [`episode ${i}`], 'bread', 1000);
        await meaning.nearest(ref('e0'), ['episode 0'], 'bread', 1000);
        expect(gateway.texts.filter(t => t === 'episode 0')).toHaveLength(1);
    });

    it('sends the halves of a refused call no more once closed', async () => {
        const slow = held();
        gateway.before = async texts => {
            if (!texts.includes(said(0))) return undefined;
            await slow.promise;
            return json({}, 400);
        };
        const meaning = index();
        meaning.prepare(ref('e'), TEXTS);
        await vi.waitFor(() => expect(passagesSent()).toContain(said(0)));
        const { length } = gateway.calls;
        meaning.close();
        slow.release();
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(gateway.calls).toHaveLength(length);
    });

    it('asks a service that failed five times with one call first, and then answers', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        const meaning = index();
        gateway.before = () => json({}, 500);
        for (let i = 0; i < 6; i += 1) {
            expect(await meaning.nearest(ref('e'), TEXTS, 'bread', 1000)).toBeUndefined();
            vi.advanceTimersByTime(61_000);
        }
        gateway.before = () => undefined;
        expect((await meaning.nearest(ref('e'), TEXTS, 'bread', 1000))?.[0]).toBe(BREAD);
    });

    it('sends nothing more once closed, and lets go of who waits', async () => {
        const slow = held();
        gateway.before = async texts => {
            if (texts.includes(said(0))) await slow.promise;
            return undefined;
        };
        const meaning = index();
        const asked = meaning.nearest(ref('e'), TEXTS, 'bread', 60_000);
        await vi.waitFor(() => expect(gateway.calls).toHaveLength(3));
        meaning.close();
        expect(await asked).toBeUndefined();
        slow.release();
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(await meaning.nearest(ref('e'), TEXTS, 'bread', 1000)).toBeUndefined();
        expect(gateway.calls).toHaveLength(3);
    });
});

describe('a config reload', () => {
    const adapter = (over: Record<string, unknown> = {}) => new PodfetchAdapter(podfetchConfig(over), gateway.fetch);

    it('keeps what was prepared while the settings are the same', () => {
        const old = adapter({ embeddings: EMBEDDINGS });
        const next = adapter({ embeddings: EMBEDDINGS, transcribe_max_minutes: 60 });
        const { meaning } = old;
        old.replacedBy(next);
        expect(next.meaning).toBe(meaning);
    });

    it.each([
        ['another key', { embeddings: { ...EMBEDDINGS, api_key: 'new' } }],
        ['another model', { embeddings: { ...EMBEDDINGS, model: 'new' } }],
        ['no embedding service', {}]
    ])('stops for %s', async (_, over) => {
        const old = adapter({ embeddings: EMBEDDINGS });
        const next = adapter(over);
        const { meaning } = old;
        old.replacedBy(next);
        expect(next.meaning).not.toBe(meaning);
        expect(await meaning!.nearest(ref('e'), TEXTS, 'bread', 1000)).toBeUndefined();
        expect(gateway.calls).toHaveLength(0);
    });

    it('stops when the instance is gone', async () => {
        const old = adapter({ embeddings: EMBEDDINGS });
        old.replacedBy(undefined);
        expect(await old.meaning!.nearest(ref('e'), TEXTS, 'bread', 1000)).toBeUndefined();
    });
});

describe('get_transcript by meaning', () => {
    const made = (over: Record<string, unknown> = { embeddings: EMBEDDINGS }) => {
        const server = new FakePodfetch();
        const episode = server.episode(server.show(), 'The one', { status: true });
        server.job(episode, 'parsed');
        // A new speaker each time, so that every segment is a passage.
        server.segments = TEXTS.map((text, i) => ({ startMs: i * 60_000, speaker: `S${i}`, text }));
        const { call } = podfetchTools(server, over, FAST, gateway.fetch);
        return (args: Record<string, unknown> = {}) => call('get_transcript', { id: episode.id, ...args });
    };

    it('prepares the episode when it is read, and sends it without time marks', async () => {
        const read = made();
        const { structuredContent } = await read();
        expect(structuredContent).not.toHaveProperty('searched_by');
        await vi.waitFor(() => expect(gateway.texts).toHaveLength(TEXTS.length));
        expect(gateway.texts[SUBMARINE]).toBe(`S${SUBMARINE}: ${said(SUBMARINE)}`);
    });

    it('returns every word hit and the closest passages, in the order of the episode', async () => {
        const { structuredContent, content } = await made()({ query: 'bakery' });
        expect(structuredContent).toMatchObject({ searched_by: 'words_and_meaning', total: 12 });
        const marks = Array.from((structuredContent.text as string).matchAll(/\[(\d):(\d\d):00\]/g), m => Number(m[1]) * 60 + Number(m[2]));
        expect(marks).toEqual([...marks].sort((a, b) => a - b));
        expect(marks).toContain(BREAD);
        expect(content[0]!.text).toContain('Searched by words and meaning');

        const all = await made()({ query: 'small talk' });
        expect(all.structuredContent.total).toBeGreaterThanOrEqual(TEXTS.length - 2);
    });

    it('still names the arguments it takes when one is unknown', async () => {
        await expect(made()({ question: 'x' })).rejects.toThrow(/wait_seconds/);
    });

    it('answers by words, and says so, when the service fails', async () => {
        gateway.before = () => json({ error: 'the question was bakery' }, 401);
        const { structuredContent, content } = await made()({ query: 'bakery' });
        expect(structuredContent).toMatchObject({ searched_by: 'words', total: 1 });
        expect(content[0]!.text).toMatch(/Searched by words only\. .*not ready or not reachable/);
        const seen = JSON.stringify([structuredContent, content, logged]);
        expect(seen).not.toContain('embeddings-key');
        for (const secret of ['bakery', 'submarine', 'the question was']) expect(logged.join('\n')).not.toContain(secret);
        expect(logged.join('\n')).toContain('"status":401');
    });

    it('sends nothing without the setting, and still says how it searched', async () => {
        const { structuredContent, content } = await made({})({ query: 'bakery' });
        expect(structuredContent).toMatchObject({ searched_by: 'words', total: 1 });
        expect(content[0]!.text).toContain('Searched by words only.');
        expect(content[0]!.text).not.toContain('meaning');
        expect(gateway.calls).toEqual([]);
    });
});
