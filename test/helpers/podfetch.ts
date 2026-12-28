import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { vi } from 'vitest';
import type * as z from 'zod/v4';
import { ConfigSchema, type AnyServiceConfig } from '../../src/config/schema.ts';
import { WriteAudit } from '../../src/core/audit.ts';
import { ConfirmTokens } from '../../src/core/confirm.ts';
import { permissionSourceFrom } from '../../src/core/permissions.ts';
import type { VectorStore } from '../../src/core/vectorStore.ts';
import { PodfetchAdapter } from '../../src/services/podfetch.ts';
import type { FetchTiming } from '../../src/services/podfetchFetch.ts';
import { registerAddMedia } from '../../src/tools/addMedia.ts';
import { registerFetchEpisode } from '../../src/tools/fetchEpisode.ts';
import { registerGetMediaDetails } from '../../src/tools/getMediaDetails.ts';
import { registerGetTranscript } from '../../src/tools/getTranscript.ts';
import type { LibraryLoader } from '../../src/tools/library.ts';
import { registerSearchMedia } from '../../src/tools/searchMedia.ts';
import { instancesOf } from './instances.ts';

/**
 * A PodFetch that keeps state: what a download or a transcription changes is
 * seen by the next read, which is what the fetch waits for. Every row is a
 * captured one with a few fields changed, so the links and feed addresses with
 * keys in them are where the real service puts them.
 */

export const podfetchFixture = <T = unknown>(name: string): T =>
    JSON.parse(readFileSync(new URL(`../fixtures/podfetch/${name}.json`, import.meta.url), 'utf8')) as T;

type Row = Record<string, unknown>;
const SHOW = podfetchFixture<Row[]>('podcasts')[0]!;
const EPISODE = podfetchFixture<{ podcastEpisode: Row }[]>('episodes')[0]!.podcastEpisode;
const TRANSCRIPTS = podfetchFixture<{ source: string; status: string; error: string | null }[]>('transcripts');
const SPOKEN = podfetchFixture<{ hits: Row[] }[]>('transcript-search')[0]!;
/** Every key and address in the captured rows. None may ever be in an answer, an error or the audit. */
export const SECRETS = ['example-api-key', 'example-feed-key', 'feeds.example', 'podfetch.example'];

/** The captured text PodFetch stores when a job fails. */
export const failure = (kind: 'busy' | 'too long' | 'no audio'): string => {
    const words = { busy: '429', 'too long': 'longer than', 'no audio': 'no downloaded audio' }[kind];
    return TRANSCRIPTS.find(t => t.error?.includes(words))!.error!;
};

/** `segments` is what this one's transcript says, when it is not the same as everywhere. */
export type FakeEpisode = { id: string; routeId: string; name: string; row: Row; segments?: Row[] };
type Transcript = { source: 'feed' | 'generated'; status: string; error?: string | null };

type Spoken = { episode: FakeEpisode; text: string; startMs: number | null; transcriptId: string };

export class FakePodfetch {
    /** What the transcripts say, best match first. */
    readonly spoken: Spoken[] = [];
    readonly shows: Row[] = [];
    readonly episodes: FakeEpisode[] = [];
    readonly transcripts = new Map<string, Transcript[]>();
    readonly sent: { method: string; path: string; body?: unknown }[] = [];
    segments: Row[] = podfetchFixture<{ segments: Row[] }>('transcript').segments;
    /** How many of the next calls fail as a stopped server does. Five in a row open the circuit breaker for a minute. */
    unreachable = 0;
    onDownload = (e: FakeEpisode): void => void Object.assign(e.row, { status: true, download_time: new Date().toISOString() });
    onTranscribe = (e: FakeEpisode): Response | void => this.job(e, 'parsed');
    onSubscribe = (): Response => json({ ...SHOW, id: randomUUID(), name: 'New Show' });

    show(over: Row = {}): string {
        const id = randomUUID();
        this.shows.push({ ...SHOW, id, name: 'A Show', ...over });
        return id;
    }

    /** Added newest first, as PodFetch lists them. */
    episode(podcastId: string, name: string, over: Row = {}): FakeEpisode {
        const id = randomUUID();
        const routeId = randomUUID();
        const e: FakeEpisode = { id, routeId, name, row: { ...EPISODE, id, episode_id: routeId, podcast_id: podcastId, name, status: false, download_time: null, ...over } };
        this.episodes.push(e);
        return e;
    }

    job(e: FakeEpisode, status: string, error: string | null = null): void {
        const others = (this.transcripts.get(e.id) ?? []).filter(t => t.source !== 'generated');
        this.transcripts.set(e.id, [...others, { source: 'generated', status, error }]);
    }

    feedTranscript(e: FakeEpisode, status: string): void {
        this.transcripts.set(e.id, [{ source: 'feed', status, error: null }]);
    }

    /** `e` has a transcript that says `text`. */
    says(e: FakeEpisode, text: string, startMs: number | null = 0, transcriptId = e.id): void {
        if (!this.transcripts.has(e.id)) this.feedTranscript(e, 'parsed');
        this.spoken.push({ episode: e, text, startMs, transcriptId });
    }

    /** PodFetch's own rule: every word starts a word of the piece, 60 pieces a page, at most three of them per episode. */
    #spoken(query: URLSearchParams): Response {
        const words = (query.get('q') ?? '').toLowerCase().split(/\s+/).filter(w => w !== '');
        const show = query.get('podcastId');
        const at = Number(query.get('page') ?? 0) * 60;
        const groups = new Map<FakeEpisode, Row[]>();
        const holds = (text: string): boolean => words.every(w => text.toLowerCase().split(/[^\p{L}\p{N}]+/u).some(t => t.startsWith(w)));
        for (const s of this.spoken.filter(s => holds(s.text) && (show === null || s.episode.row.podcast_id === show)).slice(at, at + 60)) {
            const hits = groups.get(s.episode) ?? [];
            groups.set(s.episode, hits);
            const snippet = s.text.replace(new RegExp(`(?<!\\p{L})(${words.join('|')})\\p{L}*`, 'giu'), '<b>$&</b>');
            if (hits.length < 3) hits.push({ ...SPOKEN.hits[0], transcriptId: s.transcriptId, startMs: s.startMs, snippet });
        }
        return json([...groups].map(([e, hits]) => ({ ...SPOKEN, episodeId: e.id, episode: e.row, hits })));
    }

    count(method: string, ending: string): number {
        return this.sent.filter(s => s.method === method && s.path.endsWith(ending)).length;
    }

    readonly fetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input));
        const method = init?.method ?? 'GET';
        const path = decodeURIComponent(url.pathname.replace('/api/v1', ''));
        const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
        this.sent.push({ method, path, ...(body === undefined ? {} : { body }) });
        if (this.unreachable > 0 && (this.unreachable -= 1) >= 0) throw new TypeError('fetch failed');
        return this.#answer(method, path, url.searchParams);
    }) as unknown as typeof fetch;

    #answer(method: string, path: string, query: URLSearchParams): Response {
        const [, a = '', b = '', c = '', d = ''] = path.split('/');
        const missing = new Response('Requested file was not found', { status: 404 });
        if (method === 'POST' && (path === '/podcasts/feed' || path === '/podcasts/itunes')) return this.onSubscribe();
        if (path === '/info') return json(podfetchFixture('info'));
        if (path === '/podcasts') return json(this.shows);
        if (path === '/transcripts/search') return this.#spoken(query);
        if (d === 'search') return json(podfetchFixture('directory-search'));
        if (c === 'query') return json(this.episodes.filter(e => `${e.name} ${String(e.row.description)}`.toLowerCase().includes(b.toLowerCase())).map(e => e.row));
        if (a === 'podcasts' && b === 'episodes') {
            const e = this.episodes.find(x => x.id === c);
            // The recorded row of the same status where there is one: a failed job has no language, a parsed one has.
            const recorded = (t: Transcript) => TRANSCRIPTS.find(r => r.source === t.source && r.status === t.status) ?? TRANSCRIPTS.find(r => r.source === t.source)!;
            const rows = (this.transcripts.get(c) ?? []).map(t => ({ ...recorded(t), ...t }));
            if (d === 'transcripts') return json(rows);
            if (e === undefined) return missing;
            if (d === 'transcribe') return this.onTranscribe(e) ?? new Response(null, { status: 200 });
            return json({ ...rows.find(r => r.status === 'parsed'), segments: e.segments ?? this.segments });
        }
        if (a === 'episodes') {
            const e = this.episodes.find(x => x.routeId === b);
            return e === undefined ? missing : json({ podcastEpisode: e.row, podcastHistoryItem: null });
        }
        if (c === 'episodes' && d === 'download') {
            const e = this.episodes.find(x => x.routeId === b);
            if (e === undefined) return missing;
            this.onDownload(e);
            return new Response(null, { status: 200 });
        }
        const showId = b === 'reverse' ? this.episodes.find(x => x.id === d)?.row.podcast_id : b;
        const show = this.shows.find(s => s.id === showId);
        if (show === undefined) return missing;
        if (c !== 'episodes' || b === 'reverse') return json(show);
        // Pages of 75, newest first, strictly older than the cursor, compared as text: PodFetch's own rule.
        const cursor = query.get('last_podcast_episode');
        const rows = this.episodes
            .filter(e => e.row.podcast_id === showId && (cursor === null || String(e.row.date_of_recording) < cursor))
            .sort((x, y) => String(y.row.date_of_recording).localeCompare(String(x.row.date_of_recording)))
            .slice(0, 75);
        return json(rows.map(e => ({ podcastEpisode: e.row, podcastHistoryItem: null })));
    }
}

export const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** The real waits, a thousand times shorter. */
export const FAST: FetchTiming = { pollMs: 1, downloadMs: 60, publisherMs: 40, busyRetryMs: 5, busySlowAfterMs: 20, busySlowRetryMs: 10, unreachableMs: 200, totalMs: 2_000 };

export const podfetchConfig = (over: Record<string, unknown> = {}) =>
    ConfigSchema.parse({
        auth: { bearer_token: 'a'.repeat(64) },
        services: { podfetch: { url: 'http://podfetch:8000', api_key: 'the-key', permissions: { safe_write: true }, ...over } }
    }).services.podfetch as never;

type Result = { content: { type: 'text'; text: string }[]; structuredContent: Record<string, unknown> & { confirm_token?: string } };

/** The five tools podcasts go through, called as a client would, against one PodFetch. */
export function podfetchTools(server: FakePodfetch, over: Record<string, unknown> = {}, timing: FetchTiming = FAST, embeddings?: typeof fetch, vectors?: VectorStore) {
    const config = podfetchConfig(over);
    const resolve = async (host: string): Promise<string[]> => (host === 'inside.example.org' ? ['10.0.0.5'] : ['93.184.216.34']);
    const fetchImpl = ((input: string, init?: RequestInit) =>
        embeddings !== undefined && new URL(input).pathname.endsWith('/embeddings') ? embeddings(input, init) : server.fetch(input, init)) as typeof fetch;
    const adapter = new PodfetchAdapter(config, fetchImpl, { timing, resolve, vectors });
    const adapters = [adapter];
    const tools = new Map<string, (args: Record<string, unknown>) => Promise<Result>>();
    const mcp = {
        registerTool(name: string, spec: { inputSchema: z.ZodObject }, handler: (args: unknown, ctx: unknown) => Promise<Result>) {
            tools.set(name, args => handler(spec.inputSchema.parse(args), {}));
        }
    } as never;
    const audit = WriteAudit.ephemeral();
    const context = {
        permissions: permissionSourceFrom(instancesOf({ podfetch: config as AnyServiceConfig })),
        confirm: new ConfirmTokens(),
        audit,
        library: { invalidate: vi.fn() } as unknown as LibraryLoader
    };
    registerSearchMedia(mcp, adapters);
    registerGetMediaDetails(mcp, adapters, {} as LibraryLoader);
    registerAddMedia(mcp, context, adapters);
    registerFetchEpisode(mcp, context, adapters);
    registerGetTranscript(mcp, adapters);
    const call = async (name: string, args: Record<string, unknown>): Promise<Result> => tools.get(name)!(args);
    return {
        adapter,
        audit,
        call,
        /** Preview, then confirm. */
        apply: async (name: string, args: Record<string, unknown>): Promise<Result> => {
            const preview = await call(name, args);
            return call(name, { ...args, confirm: preview.structuredContent.confirm_token });
        }
    };
}
