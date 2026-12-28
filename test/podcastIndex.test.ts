import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { attachLogStore, detachLogStore } from '../src/core/logger.ts';
import type { LogStore } from '../src/core/logs.ts';
import { VectorStore } from '../src/core/vectorStore.ts';
import type { PodfetchAdapter } from '../src/services/podfetch.ts';
import { startIndexing, updateIndex } from '../src/services/podfetchIndexing.ts';
import { EMBEDDINGS, FakeEmbeddings, isCheck } from './helpers/embeddings.ts';
import { FAST, FakePodfetch, json, podfetchTools, type FakeEpisode } from './helpers/podfetch.ts';

type Answer = {
    items: { id: string; podcast: string; passages: { time?: string; text: string }[] }[];
    total: number;
    truncated: boolean;
    note?: string;
    degraded: string[];
    searched_by: string;
    searchable?: { ready: number; transcripts: number };
    told: string;
};

const SEA = 'She served on a submarine for years.';
const BREAD = 'The bakery opened before dawn.';
const TALK = 'Small talk goes on for a while.';
const QUESTION = 'Wer fuhr auf einem U-Boot?';

let gateway: FakeEmbeddings;
let server: FakePodfetch;
let show: string;
let dir: string;
let logged: string[];
let day: number;
beforeEach(() => {
    gateway = new FakeEmbeddings();
    server = new FakePodfetch();
    show = server.show({ name: 'Sea Talk' });
    dir = mkdtempSync(join(tmpdir(), 'podcast-index-'));
    logged = [];
    day = 28;
    attachLogStore({ write: (line: string) => logged.push(line) } as unknown as LogStore);
});
afterEach(() => {
    detachLogStore();
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
});

/** An episode that says `lines`, each a passage of its own, a minute apart. Each one is a day older than the one before. */
function episode(name: string, lines: string[], podcast = show): FakeEpisode {
    const e = server.episode(podcast, name, { status: true, date_of_recording: `2026-01-${String(day--).padStart(2, '0')}T00:00:00Z` });
    server.feedTranscript(e, 'parsed');
    say(e, lines);
    return e;
}
const say = (e: FakeEpisode, lines: string[]): void => {
    e.segments = lines.map((text, i) => ({ startMs: i * 60_000, speaker: `S${i}`, text }));
};

/** The server as a start finds it: a new adapter over the file in `dir`. */
function started(over: Record<string, unknown> = { embeddings: EMBEDDINGS }) {
    const store = new VectorStore(dir);
    const { adapter, call } = podfetchTools(server, over, FAST, gateway.fetch, store);
    return {
        adapter,
        store,
        update: (failed = new Set<string>(), current: () => PodfetchAdapter | undefined = () => adapter) => updateIndex(current, adapter.meaning!, failed),
        prepared: () => [...adapter.meaning!.states().keys()].sort(),
        call,
        find: async (query: string, args: Record<string, unknown> = {}): Promise<Answer> => {
            const { structuredContent, content } = await call('search_media', { query, kind: 'podcast', source: 'transcripts', ...args });
            return { ...(structuredContent as unknown as Answer), told: content[0]!.text };
        }
    };
}
const sent = (text: string): number => gateway.texts.filter(t => t.includes(text)).length;

describe('the index of the transcripts', () => {
    it('is filled newest first, survives a restart, and holds no text and no title', async () => {
        const [sea, bread] = [episode('Under water', [TALK, SEA]), episode('Early', [BREAD])];
        const first = started();
        expect(await first.update()).toBe('done');
        expect(gateway.texts.map(t => t.replace(/^S\d: /, ''))).toEqual([TALK, SEA, BREAD]);
        first.store.close();

        const next = started();
        expect(next.prepared()).toEqual([sea.id, bread.id].sort());
        await next.update();
        expect(sent(SEA)).toBe(1);
        expect((await next.find(QUESTION)).items[0]?.id).toBe(sea.id);
        next.store.close();
        const file = readFileSync(join(dir, 'transcripts.db')).toString('latin1');
        for (const secret of ['submarine', 'bakery', 'Under water', 'Sea Talk']) expect(file).not.toContain(secret);
        expect(statSync(join(dir, 'transcripts.db')).mode & 0o077).toBe(0);
    });

    it('takes in new episodes and replaced transcripts, and drops what is gone', async () => {
        const [stays, goes, changes] = [episode('Stays', [TALK]), episode('Goes', [SEA]), episode('Changes', [TALK])];
        const { update, prepared, find } = started();
        await update();
        const added = episode('New', [BREAD]);
        server.episodes.splice(server.episodes.indexOf(goes), 1);
        server.transcripts.delete(changes.id);
        server.job(changes, 'parsed');
        say(changes, [TALK, SEA]);
        await update();
        expect(prepared()).toEqual([stays.id, changes.id, added.id].sort());
        expect((await find(QUESTION)).items.map(i => i.id)[0]).toBe(changes.id);
        expect(sent(TALK)).toBe(3);
    });

    it('prepares nothing again for another transcript with the same text', async () => {
        const e = episode('Same', [SEA]);
        const { update } = started();
        await update();
        server.transcripts.delete(e.id);
        server.job(e, 'parsed');
        await update();
        await update();
        expect(sent(SEA)).toBe(1);
    });

    it('drops nothing when PodFetch does not answer every read', async () => {
        const e = episode('Stays', [SEA]);
        const { update, prepared, store } = started();
        await update();
        store.save('podfetch', store.model('podfetch')!.version, { id: 'other', podcast: show, state: 'x', hash: 'x', vectors: new Int8Array(4) });
        server.unreachable = 1;
        await expect(update()).rejects.toThrow(/unreachable/);
        expect(prepared()).toEqual([e.id, 'other'].sort());
    });

    it.each<[string, () => Record<string, unknown>]>([
        ['another name', () => ({ ...EMBEDDINGS, model: 'other' })],
        ['another prefix', () => ({ ...EMBEDDINGS, passage_prefix: 'text: ' })],
        [
            'another model under the same name',
            () => {
                const before = gateway.vectorOf;
                gateway.vectorOf = text => [...before(text)].reverse();
                return EMBEDDINGS;
            }
        ],
        [
            'vectors of another length',
            () => {
                const before = gateway.vectorOf;
                gateway.vectorOf = text => [...before(text), 0];
                return EMBEDDINGS;
            }
        ]
    ])('is built again after a change of the model: %s', async (_, change) => {
        const e = episode('Under water', [TALK, SEA]);
        const old = started();
        await old.update();
        old.store.close();
        const next = started({ embeddings: change() });
        // Not one question is compared with the vectors of the other model.
        expect((await next.find(QUESTION)).searched_by).toBe('words');
        expect(next.prepared()).toEqual([]);
        await next.update();
        expect(sent(SEA)).toBe(2);
        expect((await next.find(QUESTION)).items[0]?.id).toBe(e.id);
    });

    it('does not save what the old model made after another process moved on to a new one', async () => {
        episode('Under water', [SEA]);
        const { update, store, prepared } = started();
        await update();
        gateway.before = texts => {
            if (texts.some(t => t.includes(BREAD))) store.reset('podfetch', 'new', new Float32Array([1]));
            return undefined;
        };
        const late = episode('Late', [BREAD]);
        const failed = new Set<string>();
        expect(await update(failed)).toBe('retry');
        expect([...failed]).toEqual([late.id]);
        expect(prepared()).toEqual([]);
    });

    it('goes on where it was stopped', async () => {
        const all = [episode('One', [SEA]), episode('Two', [BREAD]), episode('Three', [TALK])];
        const first = started();
        gateway.before = texts => {
            if (texts.some(t => t.includes(BREAD))) first.adapter.meaning!.close();
            return undefined;
        };
        expect(await first.update()).toBe('retry');
        first.store.close();
        gateway.before = () => undefined;
        const next = started();
        expect(next.prepared()).toEqual([all[0]!.id]);
        await next.update();
        expect(next.prepared()).toHaveLength(3);
        expect(sent(SEA)).toBe(1);
    });

    it('is not held up by one episode the model always fails on', async () => {
        vi.useFakeTimers({ toFake: ['Date', 'setTimeout'] });
        const poison = episode('Poison', [BREAD]);
        const good = episode('Good', [SEA]);
        gateway.before = texts => (texts.some(t => t.includes(BREAD)) ? json({}, 500) : undefined);
        const { update, prepared } = started();
        const failed = new Set<string>();
        const first = update(failed);
        await vi.waitFor(() => expect(logged.join()).toContain('the embedding service failed'));
        await vi.advanceTimersByTimeAsync(61_000);
        expect(await first).toBe('retry');
        expect([...failed]).toEqual([poison.id]);
        expect(prepared()).toEqual([good.id]);
        const newer = episode('Newer', [TALK]);
        gateway.calls.length = 0;
        const second = update(failed);
        await vi.waitFor(() => expect(logged.filter(line => line.includes('the embedding service failed'))).toHaveLength(2));
        expect(prepared()).toContain(newer.id);
        await vi.advanceTimersByTimeAsync(61_000);
        await second;
        expect(gateway.texts[0]).toContain(TALK);
    });

    it('reaches the older episodes past three that always fail', async () => {
        const broken = ['One', 'Two', 'Three'].map(name => episode(name, [TALK]).id);
        const older = episode('Older', [SEA]);
        const { adapter, prepared } = started();
        const read = adapter.transcript.bind(adapter);
        const reads = vi.spyOn(adapter, 'transcript').mockImplementation(id => (broken.includes(id) ? Promise.reject(new Error('unreadable')) : read(id)));
        vi.useFakeTimers({ toFake: ['setInterval', 'Date'] });
        const stop = startIndexing(() => [adapter]);
        await vi.waitFor(() => expect(reads).toHaveBeenCalledTimes(3));
        await vi.advanceTimersByTimeAsync(65_000);
        await vi.waitFor(() => expect(reads).toHaveBeenCalledTimes(7));
        expect(prepared()).toEqual([older.id]);
        await vi.advanceTimersByTimeAsync(110_000);
        expect(reads).toHaveBeenCalledTimes(7);
        await vi.advanceTimersByTimeAsync(15_000);
        await vi.waitFor(() => expect(reads).toHaveBeenCalledTimes(10));
        stop();
    });

    it('takes in a new transcript before the rest of a long fill', async () => {
        episode('First', [SEA]);
        episode('Backlog', [TALK]);
        const { adapter, prepared } = started();
        let late: FakeEpisode | undefined;
        gateway.before = texts => {
            if (late === undefined && texts.some(t => t.includes(SEA))) {
                late = episode('Late', [BREAD]);
                late.row.date_of_recording = '2026-02-01T00:00:00Z';
                vi.setSystemTime(Date.now() + 61 * 60_000);
            }
            return undefined;
        };
        vi.useFakeTimers({ toFake: ['setInterval', 'Date'] });
        const stop = startIndexing(() => [adapter]);
        await vi.waitFor(() => expect(prepared()).toHaveLength(1));
        await vi.advanceTimersByTimeAsync(5_000);
        await vi.waitFor(() => expect(prepared()).toHaveLength(3));
        expect(gateway.texts.map(t => t.replace(/^S\d: /, ''))).toEqual([SEA, BREAD, TALK]);
        stop();
    });

    it('replaces a damaged file', async () => {
        episode('Under water', [SEA]);
        writeFileSync(join(dir, 'transcripts.db'), 'no database '.repeat(1000));
        const { update, prepared } = started();
        await update();
        expect(prepared()).toHaveLength(1);
        expect(logged.join()).toContain('is damaged');
    });

    it('still answers about one episode when nothing can be stored', async () => {
        const e = episode('Under water', [TALK, SEA]);
        const { store, call } = started();
        store.save = () => {
            throw new Error('disk full');
        };
        const { structuredContent } = await call('get_transcript', { id: e.id, query: QUESTION });
        expect(structuredContent).toMatchObject({ searched_by: 'words_and_meaning' });
    });

    it('starts by itself, follows a new setting, and stops', async () => {
        const e = episode('Under water', [SEA]);
        const [off, on] = [started({}), started()];
        let adapters = [off.adapter];
        vi.useFakeTimers({ toFake: ['setInterval', 'Date'] });
        const stop = startIndexing(() => adapters);
        await vi.advanceTimersByTimeAsync(20_000);
        expect(gateway.calls).toEqual([]);
        adapters = [on.adapter];
        await vi.advanceTimersByTimeAsync(5_000);
        await vi.waitFor(() => expect(on.prepared()).toEqual([e.id]));
        const later = episode('Later', [BREAD]);
        await vi.advanceTimersByTimeAsync(50 * 60_000);
        expect(on.prepared()).toEqual([e.id]);
        await vi.advanceTimersByTimeAsync(11 * 60_000);
        await vi.waitFor(() => expect(on.prepared()).toContain(later.id));
        stop();
        const { length } = gateway.calls;
        await vi.advanceTimersByTimeAsync(3 * 60 * 60_000);
        expect(gateway.calls).toHaveLength(length);
    });
});

describe('search_media by meaning', () => {
    it('finds the episode in another language, with the passage first', async () => {
        const sea = episode('Under water', [TALK, SEA, TALK, TALK]);
        episode('Early', [BREAD, TALK]);
        const { update, find } = started();
        await update();
        const found = await find(QUESTION);
        expect(found).toMatchObject({ total: 2, searched_by: 'words_and_meaning', searchable: { ready: 2, transcripts: 2 }, degraded: [] });
        expect(found.items[0]).toMatchObject({ id: sea.id, podcast: expect.stringContaining('Sea Talk') });
        expect(found.items[0]!.passages).toHaveLength(3);
        expect(found.items[0]!.passages[0]).toEqual({ time: '0:01:00', text: `<<untrusted:podfetch.transcript>>S1: ${SEA}<</>>` });
        expect(found.told).toMatch(/words and meaning.*2 transcript\(s\), 2 of them/);
        expect(found.note).toContain('read the passages');
        expect(logged.join()).not.toMatch(/U-Boot|submarine|bakery/);
    });

    it('moves an episode up that says the words, and shows where', async () => {
        const close = Array.from({ length: 3 }, (_, i) => episode(`Close ${i}`, [SEA]));
        const says = episode('Says it', [TALK, 'An underwear water joke.']);
        server.says(says, 'An underwear water joke.', 60_000);
        const { update, find } = started();
        await update();
        expect((await find('U-Boot')).items.map(i => i.id).slice(0, 3).sort()).toEqual(close.map(e => e.id).sort());
        const found = await find('under water');
        expect(found.items[0]!.id).toBe(says.id);
        expect(found.items[0]!.passages[0]).toMatchObject({ time: '0:01:00', text: expect.stringContaining('joke') });
    });

    it('searches one show only, and pages without a gap or a repetition', async () => {
        const other = server.show({ name: 'Land Talk' });
        episode('Elsewhere', [SEA], other);
        const ids = Array.from({ length: 25 }, (_, i) => {
            const e = episode(`Episode ${i}`, [i % 2 === 0 ? SEA : TALK]);
            if (i % 3 === 0) server.says(e, 'submarine');
            return e.id;
        });
        const { update, find } = started();
        await update();
        const pages = await Promise.all([0, 10, 20].map(offset => find('submarine', { podcast: show, offset })));
        expect(pages.flatMap(p => p.items.map(i => i.id)).sort()).toEqual([...ids].sort());
        expect(pages[0]).toMatchObject({ total: 25, searchable: { ready: 26, transcripts: 26 } });
    });

    it('answers by words while the model is down, and says so', async () => {
        const e = episode('Under water', [SEA]);
        server.says(e, SEA);
        const { update, find } = started();
        await update();
        gateway.before = () => json({ error: 'secret words' }, 500);
        const found = await find('submarine');
        expect(found).toMatchObject({ searched_by: 'words', searchable: { ready: 1, transcripts: 1 } });
        expect(found.items.map(i => i.id)).toEqual([e.id]);
        const none = await find('Who went under water?');
        expect(none.total).toBe(0);
        expect(none.told).toMatch(/not ready or not reachable.*one to three words/);
        expect(logged.join()).not.toContain('secret words');
    });

    it('answers by words when the index cannot be read, and says it once', async () => {
        const e = episode('Under water', [SEA]);
        episode('Early', [BREAD]);
        server.says(e, SEA);
        const { update, find, store } = started();
        await update();
        store.episode = () => {
            throw new Error('disk I/O error');
        };
        expect(await find('submarine')).toMatchObject({ searched_by: 'words', total: 1 });
        expect(logged.filter(line => line.includes('cannot be used'))).toHaveLength(1);
    });

    it('checks the model again after another process changed it', async () => {
        const e = episode('Under water', [SEA]);
        const { update, find, store } = started();
        await update();
        const rows = store.episode('podfetch', e.id)!;
        const { model, probe } = store.model('podfetch')!;
        store.save('podfetch', store.reset('podfetch', model, probe), rows);
        expect((await find(QUESTION)).searched_by).toBe('words');
        expect((await find(QUESTION)).searched_by).toBe('words_and_meaning');
    });

    it('searches words beside what is not prepared yet, and lets the question go first', async () => {
        const [ready, waits] = [episode('Ready', [TALK]), episode('Waits', [SEA])];
        server.says(waits, SEA);
        const { update, find } = started();
        let answered: Answer | undefined;
        gateway.before = async texts => {
            if (texts.some(t => t.includes(SEA))) answered ??= await find('submarine');
            return undefined;
        };
        await update();
        expect(answered).toMatchObject({ searched_by: 'words_and_meaning', searchable: { ready: 1, transcripts: 2 } });
        expect(answered!.items.map(i => i.id).sort()).toEqual([ready.id, waits.id].sort());
    });

    it('shows no passage of a text that is not the one compared, and prepares the new one', async () => {
        const e = episode('Under water', [TALK, SEA]);
        const { update, find } = started();
        await update();
        say(e, [BREAD]);
        expect((await find(QUESTION)).items[0]).toMatchObject({ id: e.id, passages: [] });
        await vi.waitFor(() => expect(sent(BREAD)).toBe(1));
        await vi.waitFor(async () => expect((await find('bread')).items[0]!.passages).toHaveLength(1));
    });

    it('leaves out an episode that is gone from PodFetch', async () => {
        const [stays, goes] = [episode('Stays', [TALK]), episode('Goes', [SEA])];
        const { update, find, prepared } = started();
        await update();
        server.episodes.splice(server.episodes.indexOf(goes), 1);
        expect((await find(QUESTION)).items.map(i => i.id)).toEqual([stays.id]);
        expect(prepared()).toEqual([stays.id]);
    });

    it('sends nothing and stores nothing without the setting', async () => {
        server.says(episode('Under water', [SEA]), SEA);
        const { find } = started({});
        expect(await find('submarine')).toMatchObject({ total: 1, searched_by: 'words', searchable: { ready: 0, transcripts: 1 } });
        expect(gateway.calls).toEqual([]);
        expect(() => statSync(join(dir, 'transcripts.db'))).toThrow(/ENOENT/);
    });

    it('answers a question about one episode from what the job prepared', async () => {
        const e = episode('Under water', [TALK, SEA]);
        const { update, call } = started();
        await update();
        const { structuredContent } = await call('get_transcript', { id: e.id, query: QUESTION });
        expect(structuredContent).toMatchObject({ searched_by: 'words_and_meaning' });
        expect(gateway.calls.flat().filter(t => !isCheck(t))).toHaveLength(3);
    });
});
