import type { EpisodeStatus } from '../services/podfetchFetch.ts';
import type { MediaDetails, PodcastEpisode } from '../services/types.ts';

const STATE_WORDS: Record<EpisodeStatus['state'], string> = {
    not_fetched: 'not fetched',
    downloaded: 'none yet',
    queued: 'queued',
    transcribing: 'being made',
    ready: 'ready',
    failed: 'failed',
    refused: 'refused'
};

/** `ready (feed)`, `failed (busy)`. */
const statusWords = (status: EpisodeStatus): string => {
    const detail = status.reason ?? status.source;
    return `${STATE_WORDS[status.state]}${detail === undefined ? '' : ` (${detail})`}`;
};

/** An episode's facts in words, the same in a search and in a show's list. */
export const episodeFacts = (e: { audio?: boolean | undefined; date?: string | undefined; minutes?: number | undefined; transcript?: EpisodeStatus | undefined }): string[] => [
    ...(e.date === undefined ? [] : [e.date]),
    ...(e.minutes === undefined ? [] : [`${e.minutes} min`]),
    ...(e.audio === undefined ? [] : [`audio ${e.audio ? 'yes' : 'no'}`]),
    ...(e.transcript === undefined ? [] : [`transcript ${statusWords(e.transcript)}`])
];

export const episodeLine = (e: PodcastEpisode): string => `${e.title}: ${['episode', `id ${e.id}`, ...episodeFacts(e)].join(', ')}`;

export function podcastSummary(service: string, podcast: NonNullable<MediaDetails['podcast']>): string {
    const shown = podcast.episodes.length;
    if (podcast.match === undefined) {
        const undated = podcast.episodes.some(e => e.date === undefined) ? ' One without a date has no known place in this order.' : '';
        return `podcast from ${service}, newest ${shown}${podcast.episodeCount === undefined ? '' : ` of ${podcast.episodeCount}`} episode(s)${podcast.episodesTruncated === true ? '; raise `limit` or name an `episode` for older ones' : ''}.${undated}`;
    }
    const { certain, reason } = podcast.match;
    if (certain) return `podcast from ${service}. This is certainly the episode meant: ${reason}`;
    const of = podcast.matchCount !== undefined && podcast.matchCount > shown ? ` ${shown} of ${podcast.matchCount} shown.` : '';
    return `podcast from ${service}. Not certain which episode is meant: ${reason}${of} Ask the user which one before fetching any.`;
}
