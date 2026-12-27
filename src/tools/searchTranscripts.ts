import { ServiceError } from '../core/errors.ts';
import { stripDangerous } from '../core/fence.ts';
import { gather } from '../core/gather.ts';
import { logger } from '../core/logger.ts';
import { applyLimit, unreachableTail, windowEnd } from '../core/shape.ts';
import { TIMED_OUT, withTimeout } from '../core/timeout.ts';
import { PodfetchAdapter } from '../services/podfetch.ts';
import type { SearchHit, ServiceAdapter } from '../services/types.ts';
import { podfetchOf } from './podfetchTarget.ts';
import type { GetSearchResult } from './searchMedia.ts';

const DEFAULT_EPISODES = 10;
const MAX_QUERY_CHARS = 300;
/** A count still running then goes on, and the next search has it. */
const COUNT_WAIT_MS = 15_000;

type TranscriptSearchResult = GetSearchResult & {
    searched_by: 'words';
    /** Missing when the transcripts could not be counted. */
    searchable?: { ready: number; transcripts: number };
};

type TranscriptSearch = { query: string; podcast?: string | undefined; limit?: number | undefined; offset: number };

export async function searchTranscripts(adapters: readonly ServiceAdapter[], opts: TranscriptSearch): Promise<TranscriptSearchResult> {
    if (opts.query.length > MAX_QUERY_CHARS) throw new Error(`With \`source: "transcripts"\` a query has at most ${MAX_QUERY_CHARS} characters.`);
    // PodFetch answers a control character with an error.
    const words = stripDangerous(opts.query).trim();
    const asked = adapters.filter(a => a instanceof PodfetchAdapter);
    // Refuses with the reason that PodFetch is not configured.
    if (asked.length === 0) podfetchOf(adapters, undefined);

    const limit = opts.limit ?? DEFAULT_EPISODES;
    // One more than the page, to know whether there is another.
    const atLeast = windowEnd(limit, opts.offset) + 1;
    let complete = true;
    let holders = 0;
    const [{ items, degraded, counts }, transcripts] = await Promise.all([
        gather(
            asked.map(a => ({
                id: a.id,
                fetch: async () => {
                    const found = await a.searchTranscripts(words, atLeast, opts.podcast);
                    if (found === undefined) return [];
                    holders += 1;
                    complete &&= found.complete;
                    return found.hits.map((hit, place) => ({ hit, place }));
                }
            }))
        ),
        countAll(asked)
    ]);
    if (holders === 0 && degraded.length === 0) {
        throw new ServiceError('NotFound', 'podfetch', 'there is no subscribed podcast with that id', {
            remedy: 'Take `podcast` from a search_media row of kind podcast with `source: "library"`.'
        });
    }

    // Scores of two PodFetches do not compare, so their lists are merged by place.
    const hits: SearchHit[] = items.sort((a, b) => a.place - b.place).map(i => i.hit);
    const note = noteOf(hits.length, atLeast, complete, degraded);
    const page = applyLimit(hits, limit, opts.offset);
    return {
        ...page,
        truncated: page.truncated || !complete,
        degraded,
        counts,
        searched_by: 'words',
        // Nothing is prepared for a search by meaning yet. The count is up to five minutes old, and what was found counts too.
        ...(transcripts === undefined ? {} : { searchable: { ready: 0, transcripts: Math.max(transcripts, hits.length) } }),
        ...(note === undefined ? {} : { note })
    };
}

function noteOf(found: number, atLeast: number, complete: boolean, degraded: readonly string[]): string | undefined {
    if (found === 0) {
        return degraded.length > 0
            ? undefined
            : 'All words have to be said within a few seconds of each other, so a whole question finds nothing. Use one to three words as they would be said, in the language of the podcast, then try others.';
    }
    if (complete) return undefined;
    return found >= atLeast
        ? '`total` counts only the episodes read so far; there may be more.'
        : 'These words are said so often that only the best matches were read; there may be more episodes. Rarer words or `podcast` narrow it.';
}

async function countAll(asked: readonly PodfetchAdapter[]): Promise<number | undefined> {
    try {
        const counted = await withTimeout(Promise.all(asked.map(a => a.transcriptCount())), COUNT_WAIT_MS);
        return counted === TIMED_OUT ? undefined : counted.reduce((sum, n) => sum + n, 0);
    } catch (err) {
        logger.warn({ err }, 'could not count the transcripts; answering without');
        return undefined;
    }
}

export function transcriptSummary(result: TranscriptSearchResult, query: string): string {
    const { total, returned, degraded, searchable, note } = result;
    const none = degraded.length > 0 ? `Not every transcript could be searched for "${query}"` : `No transcript says "${query}"`;
    const found = total === 0 ? none : `${returned} of ${total} episode(s) whose transcript says "${query}", best first`;
    const searched = searchable === undefined ? '' : ` There are ${searchable.transcripts} transcript(s), ${searchable.ready} of them ready for a search by meaning.`;
    return `${found}${unreachableTail(degraded)} Searched by words only.${searched}${note === undefined ? '' : ` ${note}`}`;
}
