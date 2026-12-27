/**
 * PodFetch scrubbing for `capture-fixtures.ts`, split out so it can be unit
 * tested: `capture-fixtures.ts` runs `loadConfig()` on import.
 *
 * PodFetch puts the operator's API key into links to itself and passes the
 * address of a feed, with the listener's key in it, on in five fields and in
 * the show notes. Every address is replaced whole. The stand-ins still carry a
 * query with a key in it, so a test can show that neither gets out.
 */
import type { ConfigByService } from '../../src/config/schema.ts';
import { apiKeyHeader, noAuth } from '../../src/core/auth.ts';
import { ServiceHttp } from '../../src/core/http.ts';
import { isRow, type Row } from './redact.ts';

const API = '/api/v1';
const URLS = /[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi;
/** Rows kept per list, enough for the shape. */
const KEPT = 4;

const standIn = (url: string): string =>
    /[?&]apiKey=/i.test(url) ? 'http://podfetch.example/file?apiKey=example-api-key' : 'https://feeds.example/feed.xml?key=example-feed-key';

export function anonymisePodfetch(body: unknown): unknown {
    if (typeof body === 'string') return body.replace(URLS, standIn);
    if (Array.isArray(body)) return body.map(anonymisePodfetch);
    if (!isRow(body)) return body;
    return Object.fromEntries(Object.entries(body).map(([key, value]) => [key, anonymisePodfetch(value)]));
}

/** The words of a real programme are its publisher's: a few segments with stand-in text, times kept. */
export function anonymisePodfetchTranscript(body: unknown): unknown {
    if (!isRow(body) || !Array.isArray(body.segments)) return body;
    return {
        ...body,
        segments: (body.segments as unknown[]).slice(0, KEPT).map((s, i) => (isRow(s) ? { ...s, text: `Example sentence ${i + 1}.`, speaker: s.speaker === null ? null : 'Example Speaker' } : s))
    };
}

/** Likewise for what a search in the transcripts finds: the pieces keep where they start and the marks around the match. */
export function anonymisePodfetchSpoken(body: unknown): unknown {
    const groups = firstRows(anonymisePodfetch(body));
    if (!Array.isArray(groups)) return groups;
    return (groups as unknown[]).map(g =>
        isRow(g) && Array.isArray(g.hits)
            ? { ...g, hits: (g.hits as unknown[]).map((h, i) => (isRow(h) ? { ...h, snippet: `Example sentence ${i + 1} about <b>the</b> sea.` } : h)) }
            : g
    );
}

export const firstRows = (body: unknown): unknown => (Array.isArray(body) ? body.slice(0, KEPT) : body);

/** The directory answers with Apple's own rows: a few, with the fields that are read and the feed address that must not be. */
export function anonymisePodfetchDirectory(body: unknown): unknown {
    if (!isRow(body) || !Array.isArray(body.results)) return body;
    const kept = ['collectionId', 'collectionName', 'artistName', 'trackCount', 'releaseDate', 'feedUrl'];
    const results = (body.results as unknown[])
        .slice(0, KEPT)
        .map(row => (isRow(row) ? Object.fromEntries(kept.map(key => [key, row[key]])) : row));
    return anonymisePodfetch({ resultCount: results.length, results });
}

/**
 * One transcript row for every source, status and kind of error in the library,
 * so they come from different episodes. Reads only the newest page of a show.
 */
export async function podfetchTranscripts(http: ServiceHttp, captured: Map<string, unknown>): Promise<{ path: string; body: Row[] } | undefined> {
    const shows = captured.get('podcasts');
    if (!Array.isArray(shows)) return undefined;
    const found = new Map<string, Row>();
    for (const show of shows.filter(isRow)) {
        const rows = await http.getArray<{ podcastEpisode?: Row }>(`${API}/podcasts/${String(show.id)}/episodes`);
        for (const { podcastEpisode } of rows) {
            const path = `${API}/podcasts/episodes/${String(podcastEpisode?.id)}/transcripts`;
            for (const row of await http.getArray<Row>(path)) {
                const key = [row.source, row.status, String(row.error ?? '').slice(0, 120)].join('|');
                if (!found.has(key)) found.set(key, row);
                if (row.status === 'parsed' && !captured.has('transcribed')) captured.set('transcribed', podcastEpisode?.id);
            }
        }
    }
    return found.size === 0 ? undefined : { path: `${API}/podcasts/episodes/{id}/transcripts`, body: [...found.values()] };
}

/** Two made-up sentences, answered by the embedding service of the `embeddings` setting. Skipped without one. */
export async function podfetchEmbeddings(_http: unknown, _captured: unknown, config: unknown): Promise<{ path: string; body: unknown } | undefined> {
    const { embeddings } = config as ConfigByService['podfetch'];
    if (embeddings === undefined) return undefined;
    const auth = embeddings.api_key === undefined ? noAuth : apiKeyHeader('Authorization', `Bearer ${embeddings.api_key}`);
    const http = new ServiceHttp('embeddings', { url: embeddings.url, timeout_ms: 60_000, permissions: { safe_write: false, destructive: false } }, auth);
    const path = '/embeddings';
    return { path, body: await http.post(path, { model: embeddings.model, input: ['The ship left the harbour at night.', 'Bread needs time to rise.'] }) };
}
