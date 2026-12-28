import { ServiceError } from '../core/errors.ts';
import { stripDangerous } from '../core/fence.ts';
import { gather, mapLimit } from '../core/gather.ts';
import { logger } from '../core/logger.ts';
import { applyLimit, unreachableTail, windowEnd } from '../core/shape.ts';
import { TIMED_OUT, withTimeout } from '../core/timeout.ts';
import { PodfetchAdapter, type Said } from '../services/podfetch.ts';
import type { SearchHit, ServiceAdapter } from '../services/types.ts';
import { podfetchOf } from './podfetchTarget.ts';
import type { GetSearchResult } from './searchMedia.ts';

const DEFAULT_EPISODES = 10;
const MAX_QUERY_CHARS = 300;
/** Rows of one page read at the same time. */
const ROWS_AT_ONCE = 6;
/** A count still running then goes on, and the next search has it. */
const COUNT_WAIT_MS = 15_000;

type TranscriptSearchResult = GetSearchResult & {
    searched_by: 'words' | 'words_and_meaning';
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
    let byMeaning = false;
    const [{ items, degraded, counts }, searchable] = await Promise.all([
        gather(
            asked.map(a => ({
                id: a.id,
                fetch: async () => {
                    const found = await a.findSaid(words, atLeast, opts.podcast);
                    if (found === undefined) return [];
                    holders += 1;
                    complete &&= found.complete;
                    byMeaning ||= found.byMeaning;
                    return found.found.map((said, place) => ({ adapter: a, said, place }));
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
    const page = applyLimit(items.sort((a, b) => a.place - b.place), limit, opts.offset);
    const hits = await rowsOf(page.items, words, degraded);
    const isOff = asked.every(a => a.meaning === undefined);
    const note = byMeaning ? meaningNote(complete) : noteOf(items.length, atLeast, complete, degraded, isOff);
    return {
        ...page,
        items: hits,
        returned: hits.length,
        truncated: page.truncated || !complete,
        degraded,
        counts,
        searched_by: byMeaning ? 'words_and_meaning' : 'words',
        // The count is up to five minutes old, and what was found counts too.
        ...(searchable === undefined ? {} : { searchable: { ...searchable, transcripts: Math.max(searchable.transcripts, items.length) } }),
        ...(note === undefined ? {} : { note })
    };
}

type Found = { adapter: PodfetchAdapter; said: Said };

/** The rows of the page. One that cannot be read is left out, and its PodFetch named. */
async function rowsOf(page: readonly Found[], query: string, degraded: string[]): Promise<SearchHit[]> {
    const rows = await mapLimit(page, ROWS_AT_ONCE, async ({ adapter, said }) => {
        try {
            return await adapter.saidHit(said, query);
        } catch (err) {
            logger.warn({ service: adapter.id, err }, 'could not read an episode that was found; answering without it');
            if (!degraded.includes(adapter.id)) degraded.push(adapter.id);
            return said.hit;
        }
    });
    return rows.filter(row => row !== undefined);
}

const meaningNote = (complete: boolean): string =>
    `The closest episodes always come back, also when none of them answers the question: read the passages.${complete ? '' : ' The words are said so often that only the best matches counted for the order.'}`;

function noteOf(found: number, atLeast: number, complete: boolean, degraded: readonly string[], isOff: boolean): string | undefined {
    if (found === 0) {
        return degraded.length > 0
            ? undefined
            : (isOff ? '' : 'The search by meaning is not ready or not reachable; try again in a few minutes. Until then: ') +
              'All words have to be said within a few seconds of each other, so a whole question finds nothing. Use one to three words as they would be said, in the language of the podcast, then try others.';
    }
    if (complete) return undefined;
    return found >= atLeast
        ? '`total` counts only the episodes read so far; there may be more.'
        : 'These words are said so often that only the best matches were read; there may be more episodes. Rarer words or `podcast` narrow it.';
}

async function countAll(asked: readonly PodfetchAdapter[]): Promise<{ ready: number; transcripts: number } | undefined> {
    try {
        const counted = await withTimeout(Promise.all(asked.map(a => a.searchable())), COUNT_WAIT_MS);
        return counted === TIMED_OUT ? undefined : counted.reduce((sum, n) => ({ ready: sum.ready + n.ready, transcripts: sum.transcripts + n.transcripts }));
    } catch (err) {
        logger.warn({ err }, 'could not count the transcripts; answering without');
        return undefined;
    }
}

export function transcriptSummary(result: TranscriptSearchResult, query: string): string {
    const { total, returned, degraded, searchable, note } = result;
    const byMeaning = result.searched_by === 'words_and_meaning';
    const none = degraded.length > 0 ? `Not every transcript could be searched for "${query}"` : `No transcript says "${query}"`;
    const matching = byMeaning ? `ranked by how close they come to "${query}"` : `whose transcript says "${query}"`;
    const found = total === 0 ? none : `${returned} of ${total} episode(s) ${matching}, best first`;
    const searched = searchable === undefined ? '' : ` There are ${searchable.transcripts} transcript(s), ${searchable.ready} of them ready for a search by meaning.`;
    return `${found}${unreachableTail(degraded)} Searched by ${byMeaning ? 'words and meaning' : 'words only'}.${searched}${note === undefined ? '' : ` ${note}`}`;
}
