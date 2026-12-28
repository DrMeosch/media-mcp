import { instanceId } from '../config/instances.ts';
import type { ConfigByService, EmbeddingsConfig, ServiceId } from '../config/schema.ts';
import { apiKeyHeader } from '../core/auth.ts';
import { checkPublicUrl, type Resolve } from '../core/publicAddress.ts';
import { matchEpisodes } from '../core/episodeMatch.ts';
import { ServiceError } from '../core/errors.ts';
import { bareName, fencer } from '../core/fence.ts';
import { ServiceHttp } from '../core/http.ts';
import { MeaningIndex, type EpisodeRef } from '../core/meaning.ts';
import { needle, searchText } from '../core/titleMatch.ts';
import { passagesOf, timeMark, timeOf, withoutTime, wordHits, type TranscriptSegment } from '../core/transcript.ts';
import { VectorStore } from '../core/vectorStore.ts';
import type { SearchKind } from '../tools/mediaKind.ts';
import { FETCH_TIMING, FetchRun, isFinal, NO_ANSWER, sleep, type EpisodeFacts, type EpisodeStatus, type FetchTiming } from './podfetchFetch.ts';
import {
    diagnoseConnection,
    type ConnectionDiagnosis,
    type MediaDetailCapable,
    type MediaDetails,
    type Passage,
    type PodcastEpisode,
    type SearchCapable,
    type SearchHit,
    type SearchSource,
    type ServiceAdapter
} from './types.ts';

const API = '/api/v1';
/** What PodFetch returns per page of a show's episodes. */
const PAGE = 75;
const MAX_PAGES = 200;
/** Transcript states are one small read per episode; this many at a time. */
const READS_AT_ONCE = 6;
/** The largest show that can be listed fits. */
const REMEMBERED = MAX_PAGES * PAGE;
/** Subscribing reads the whole feed and its images before it answers. */
const SUBSCRIBE_TIMEOUT_MS = 90_000;
/** PodFetch reads an iTunes id into 32 bits. */
const MAX_ITUNES_ID = 2 ** 31 - 1;
const LIST_DESCRIPTION_CHARS = 400;
/** What PodFetch stores for a date in a feed that it cannot read. */
const UNREAD_DATE = '2021-01-01T00:00:00+00:00';
/** PodFetch answers a transcript search with 60 pieces of speech a page, so a common word fills a page with few episodes. */
const MAX_SEARCH_PAGES = 20;
const PASSAGES_PER_EPISODE = 3;
/** Some publishers' transcripts have a whole paragraph as one piece. */
const PASSAGE_CHARS = 600;
const LISTING_KEPT_MS = 5 * 60_000;
/** How deep the search by words is read to be combined with the one by meaning: the same for every page, so that none shifts. */
const WORD_EPISODES = 100;
/** Dampens the first places when two rankings are added up; the value everybody uses. */
const RANK_OFFSET = 60;

const REMEDY_AUTH =
    'Set api_key to the key on the profile page of a PodFetch user with the role admin or uploader. PodFetch also takes one from its API_KEY environment variable.';

type RawPodcast = {
    id?: unknown;
    name?: unknown;
    directory_id?: unknown;
    rssfeed?: unknown;
    summary?: unknown;
    language?: unknown;
    author?: unknown;
    keywords?: unknown;
};
type RawEpisode = {
    id?: unknown;
    podcast_id?: unknown;
    episode_id?: unknown;
    name?: unknown;
    date_of_recording?: unknown;
    total_time?: unknown;
    description?: unknown;
    status?: unknown;
    download_time?: unknown;
};
type RawTranscript = { id?: unknown; source?: unknown; status?: unknown; error?: unknown };
type RawSegment = { startMs?: unknown; speaker?: unknown; text?: unknown };
type RawSpoken = { episode?: unknown; hits?: unknown };
type RawSpokenHit = { transcriptId?: unknown; startMs?: unknown; snippet?: unknown };
type RawFound = { collectionId?: unknown; collectionName?: unknown; artistName?: unknown; trackCount?: unknown; releaseDate?: unknown };

/**
 * A show and an episode as this adapter keeps them, copied field by field.
 * PodFetch's own rows carry the feed address, which holds the key of a private
 * feed, and links to PodFetch with its API key in them, so a row is never
 * passed on or spread.
 */
type Show = { id: string; title: string; language?: string; author?: string; summary?: string; keywords?: string; directoryId?: string };
type Episode = {
    id: string;
    /** The id PodFetch's own episode routes take. New on every subscription, and of no use to a caller. */
    routeId: string;
    podcastId: string;
    title: string;
    /** The day it was published, when that is known. */
    date?: string;
    /** Without a `date`: when PodFetch first had it (ms), so it was published by then. */
    publishedBy?: number;
    /** `date_of_recording` as PodFetch has it, which its pages are cut by. */
    storedDate?: string;
    seconds?: number;
    hasAudio: boolean;
    downloadedAt?: string;
    description?: string;
};

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v : undefined);
const ANY_URL = /[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi;
/** Show notes are HTML, and their links can carry the listener's key. */
const plain = (html: string): string => html.replace(/<[^>]*>/g, ' ').replace(ANY_URL, '[link]').replace(/\s+/g, ' ').trim();
/** Rounded up, so a refused episode never reads as no longer than the limit. */
const minutesOf = (seconds: number): number => Math.ceil(seconds / 60);
const clip = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max).replace(/\s+\S*$/, '')}...`);
const fence = fencer('podfetch');

/** The words around the first match, which PodFetch puts in `<b>`. */
function aroundMatch(snippet: string): string {
    const text = snippet.replace(/\s+/g, ' ').trim();
    const at = text.indexOf('<b>');
    const bare = text.replace(/<\/?b>/g, '');
    if (bare.length <= PASSAGE_CHARS) return bare;
    const from = Math.max(0, Math.min(at - PASSAGE_CHARS / 2, bare.length - PASSAGE_CHARS));
    // Half of a character that takes two goes.
    const part = bare.slice(from, from + PASSAGE_CHARS).replace(/^\p{Cs}|\p{Cs}$/gu, '');
    // Only a space near an edge ends a partial word: text with few spaces would lose the match.
    const head = from === 0 ? part : `...${part.replace(/^\S{0,30}\s/, '')}`;
    return from + PASSAGE_CHARS >= bare.length ? head : `${head.replace(/\s\S{0,30}$/, '')}...`;
}

function showOf(raw: RawPodcast): Show | undefined {
    const id = str(raw.id);
    if (id === undefined) return undefined;
    const language = str(raw.language);
    const author = str(raw.author);
    const summary = str(raw.summary);
    const keywords = str(raw.keywords);
    const directoryId = str(raw.directory_id);
    return {
        id,
        title: str(raw.name) ?? 'untitled',
        ...(language === undefined ? {} : { language }),
        ...(author === undefined ? {} : { author }),
        ...(summary === undefined ? {} : { summary }),
        ...(keywords === undefined ? {} : { keywords }),
        ...(directoryId === undefined ? {} : { directoryId })
    };
}

/** The time in a UUIDv7, which PodFetch gives a new row. Rows it had before have a random v4. */
function madeAt(id: string): number | undefined {
    const time = /^([0-9a-f]{8})-([0-9a-f]{4})-7/i.exec(id);
    return time === null ? undefined : Number.parseInt(`${time[1]}${time[2]}`, 16);
}

function episodeOf(raw: RawEpisode): Episode | undefined {
    const id = str(raw.id);
    const routeId = str(raw.episode_id);
    const podcastId = str(raw.podcast_id);
    if (id === undefined || routeId === undefined || podcastId === undefined) return undefined;
    const storedDate = str(raw.date_of_recording);
    const downloadedAt = str(raw.download_time);
    const description = str(raw.description);
    const date = storedDate === UNREAD_DATE ? undefined : storedDate;
    const publishedBy = date === undefined ? madeAt(id) : undefined;
    return {
        id,
        routeId,
        podcastId,
        title: str(raw.name) ?? 'untitled',
        hasAudio: raw.status === true,
        ...(storedDate === undefined ? {} : { storedDate }),
        ...(date === undefined ? {} : { date }),
        ...(publishedBy === undefined ? {} : { publishedBy }),
        ...(typeof raw.total_time === 'number' && raw.total_time > 0 ? { seconds: raw.total_time } : {}),
        ...(downloadedAt === undefined ? {} : { downloadedAt }),
        ...(description === undefined ? {} : { description })
    };
}

/** `en` of `en-US`. A feed that spells its language out (`English`) has named none that can be compared. */
const primaryLanguage = (tag: string | undefined): string | undefined => /^([a-z]{2,3})(?:[-_].*)?$/i.exec(tag?.trim() ?? '')?.[1]?.toLowerCase();

/** PodFetch stores the speech service's answer as text, so its status and words are all there is to go by. */
function failureOf(error: string | undefined): EpisodeStatus {
    const text = error ?? '';
    const status = /HTTP status (\d{3})/.exec(text)?.[1];
    if (status === '429' || status === '503') return { state: 'failed', reason: 'busy', message: 'The speech service was busy.' };
    if (status === '413' || /longer than|too long/i.test(text)) return { state: 'failed', reason: 'too_long', message: 'The speech service does not take a recording this long.' };
    if (/unsupported_language|does not transcribe the language/i.test(text)) {
        return { state: 'failed', reason: 'language', message: 'The speech service does not transcribe the language of this episode.' };
    }
    if (status === undefined && text.includes('Error requesting resource from server')) return NO_ANSWER;
    if (/no downloaded audio/i.test(text)) return { state: 'failed', reason: 'no_audio', message: 'PodFetch had no audio file for this episode.' };
    const detail = clip(text.replace(ANY_URL, '[link]').replace(/^Initial error: |Error context:\s*$/g, '').replace(/\s+/g, ' ').trim(), 300);
    return { state: 'failed', reason: 'other', message: `The transcription failed${detail === '' ? '.' : `: ${fence(detail, 'error')}`}` };
}

/** Kept outside the adapter: a config reload builds a new one, and a running fetch must stay visible to it. */
const runs = new Map<string, FetchRun>();

/** Oldest first out, so a long-lived server does not keep every episode it ever listed. */
function remember<V>(map: Map<string, V>, key: string, value: V): void {
    map.delete(key);
    map.set(key, value);
    if (map.size > REMEMBERED) map.delete(map.keys().next().value ?? key);
}

async function eachOf<T, R>(items: readonly T[], work: (item: T) => Promise<R>): Promise<R[]> {
    const out: R[] = [];
    for (let i = 0; i < items.length; i += READS_AT_ONCE) out.push(...(await Promise.all(items.slice(i, i + READS_AT_ONCE).map(work))));
    return out;
}

export type EpisodeView = { episode: PodcastEpisode; podcast: string; podcastId: string; language?: string; status: EpisodeStatus };
/** `complete` is false when there may be more episodes than `hits`. */
type TranscriptHits = { hits: SearchHit[]; complete: boolean };
/** An episode with a transcript. `state` changes when it gets another one. */
type Transcribed = Required<EpisodeRef> & { date: string };
type Listing = { episodes: Transcribed[]; complete: boolean };
/** An episode a search found: by its words (`hit`), by its meaning (`at`, the closest passages), or both. */
export type Said = { id: string; hit?: SearchHit; at?: readonly number[] };
type Subscription = { externalId: string; title?: string; existing?: { id: string; title: string } };

/**
 * PodFetch's JSON API, written and captured against tag v6.1.0.
 *
 * Podcasts are searched only when asked for by kind: a directory search sends
 * its words to Apple, and a film lookup has no reason to.
 */
export class PodfetchAdapter implements ServiceAdapter, SearchCapable, MediaDetailCapable {
    readonly type: ServiceId = 'podfetch';
    readonly id: string;
    readonly instance?: string | undefined;
    readonly searchKind: SearchKind = 'podcast';
    readonly #http: ServiceHttp;
    readonly #languages: readonly string[] | undefined;
    readonly #maxMinutes: number | undefined;
    readonly #timing: FetchTiming;
    readonly #resolve: Resolve | undefined;
    /** Which show and route an episode id belongs to. PodFetch has no read by this id. */
    readonly #known = new Map<string, { routeId: string; podcastId: string }>();
    /** Names from the last directory searches, so a preview can say what an iTunes id is. */
    readonly #found = new Map<string, string>();
    readonly #embeddings: EmbeddingsConfig | undefined;
    #meaning: MeaningIndex | undefined;
    /** `endedAt` is missing while it is being read. */
    #listing: { endedAt?: number; read: Promise<Listing> } | undefined;

    constructor(config: ConfigByService['podfetch'], fetchImpl: typeof fetch = fetch, opts: { timing?: FetchTiming; resolve?: Resolve; vectors?: VectorStore | undefined } = {}) {
        this.instance = config.name;
        this.id = instanceId('podfetch', config.name);
        this.#http = new ServiceHttp(this.id, config, { ...apiKeyHeader('X-API-Key', config.api_key), remedy: REMEDY_AUTH }, fetchImpl, { apiRoot: API });
        this.#languages = config.transcribe_languages?.map(l => l.toLowerCase());
        this.#maxMinutes = config.transcribe_max_minutes;
        this.#timing = opts.timing ?? FETCH_TIMING;
        this.#resolve = opts.resolve;
        this.#embeddings = config.embeddings;
        this.#meaning = config.embeddings === undefined ? undefined : new MeaningIndex(this.id, config.embeddings, opts.vectors ?? new VectorStore(), fetchImpl);
    }

    /** Search by meaning in transcripts. Undefined without the `embeddings` setting. */
    get meaning(): MeaningIndex | undefined {
        return this.#meaning;
    }

    /** What was prepared stays through a reload that did not touch its settings. */
    replacedBy(next: ServiceAdapter | undefined): void {
        if (next instanceof PodfetchAdapter && this.#meaning?.hasSettings(next.#embeddings) === true) next.#meaning = this.#meaning;
        else this.#meaning?.close();
    }

    async getVersion(): Promise<string> {
        const { version } = await this.#http.get<{ version?: unknown }>(`${API}/info`);
        const number = /\d+\.\d+\.\d+/.exec(str(version) ?? '')?.[0];
        if (number === undefined) throw new ServiceError('UpstreamError', this.id, 'its info page names no version');
        return number;
    }

    async testConnection(): Promise<ConnectionDiagnosis> {
        return diagnoseConnection(this.id, this.type, () => this.getVersion());
    }

    // --- search ---

    async search(query: string, source: SearchSource, kind?: SearchKind): Promise<SearchHit[]> {
        const words = query.trim();
        // Dots alone would be read as a relative path.
        if (kind !== 'podcast' || source === 'indexers' || /^\.*$/.test(words)) return [];
        return source === 'discover' ? this.#searchDirectory(words) : this.#searchSubscribed(words);
    }

    async #searchDirectory(words: string): Promise<SearchHit[]> {
        const body = await this.#http.get<{ results?: unknown }>(`${API}/podcasts/0/${encodeURIComponent(words)}/search`);
        const rows = Array.isArray(body.results) ? (body.results as RawFound[]) : [];
        return rows.flatMap(row => {
            const title = str(row.collectionName);
            if (typeof row.collectionId !== 'number' || title === undefined) return [];
            const itunes = String(row.collectionId);
            const author = str(row.artistName);
            const latest = str(row.releaseDate);
            remember(this.#found, itunes, title);
            const hit: SearchHit = {
                service: this.id,
                source: 'discover',
                kind: 'podcast',
                id: itunes,
                title: fence(title, 'title'),
                ids: { itunes },
                ...(author === undefined ? {} : { artist: fence(author, 'author') }),
                ...(typeof row.trackCount === 'number' ? { episodeCount: row.trackCount } : {}),
                ...(latest === undefined ? {} : { publishDate: latest })
            };
            return [hit];
        });
    }

    async #searchSubscribed(words: string): Promise<SearchHit[]> {
        const wanted = searchText(words).split(' ').filter(w => w !== '');
        const [shows, whole] = await Promise.all([this.#shows(), this.#episodesWith(words)]);
        // PodFetch finds the words only side by side. Apart, the longest one finds the candidates.
        // As typed: PodFetch compares its stored text, accents and hyphens included.
        const longest = words
            .split(/\s+/)
            .map(w => w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ''))
            .sort((a, b) => b.length - a.length)[0];
        const holdsAll = (text: string): boolean => {
            const held = searchText(text);
            return wanted.every(w => held.includes(needle(w)));
        };
        const episodes =
            whole.length > 0 || wanted.length < 2 || longest === undefined
                ? whole
                : (await this.#episodesWith(longest)).filter(e => holdsAll(`${e.title} ${plain(e.description ?? '')}`));
        const byId = new Map(shows.map(s => [s.id, s]));
        return [
            ...shows.filter(s => wanted.length > 0 && holdsAll(s.title)).map(
                (s): SearchHit => ({
                    service: this.id,
                    source: 'library',
                    kind: 'podcast',
                    id: s.id,
                    title: fence(s.title, 'title'),
                    ids: {},
                    ...(s.author === undefined ? {} : { artist: fence(s.author, 'author') })
                })
            ),
            ...episodes.map(e => this.#episodeHit(e, 'library', byId.get(e.podcastId)))
        ];
    }

    #episodeHit(e: Episode, source: SearchHit['source'], show: Show | undefined): SearchHit {
        const { id, title, date, minutes, audio } = this.#view(e);
        return {
            service: this.id,
            source,
            kind: 'episode',
            id,
            title,
            ids: {},
            hasFile: audio,
            ...(show === undefined ? {} : { podcast: fence(show.title, 'title') }),
            ...(date === undefined ? {} : { date }),
            ...(minutes === undefined ? {} : { minutes })
        };
    }

    async #episodesWith(words: string): Promise<Episode[]> {
        const rows = await this.#http.getArray<RawEpisode>(`${API}/podcasts/${encodeURIComponent(words)}/query`);
        return rows.flatMap(row => this.#learn(row));
    }

    /** The transcript state of each episode among `hits`, for the page a search returns. */
    async addTranscriptStates(hits: readonly SearchHit[]): Promise<SearchHit[]> {
        return eachOf(hits, async hit => {
            if (hit.kind !== 'episode' || hit.service !== this.id) return hit;
            const { status } = await this.episode(hit.id);
            return { ...hit, transcript: status };
        });
    }

    /**
     * The episodes whose transcript says all of `words` in one piece of speech,
     * best first, read until `atLeast` are found. Undefined when `podcastId` is
     * no show of this PodFetch.
     */
    async searchTranscripts(words: string, atLeast: number, podcastId?: string): Promise<TranscriptHits | undefined> {
        const shows = new Map((await this.#shows()).map(s => [s.id, s]));
        if (podcastId !== undefined && !shows.has(podcastId)) return undefined;
        const found = new Map<string, { episode: Episode; transcriptId: unknown; passages: Passage[] }>();
        let complete = false;
        for (let page = 0; page < MAX_SEARCH_PAGES && found.size < atLeast; page += 1) {
            const query = new URLSearchParams({ q: words, page: String(page), ...(podcastId === undefined ? {} : { podcastId }) });
            const rows = await this.#http.getArray<RawSpoken>(`${API}/transcripts/search?${query.toString()}`);
            if (rows.length === 0) {
                complete = true;
                break;
            }
            for (const row of rows) {
                const [episode] = this.#learn(row.episode ?? {});
                if (episode === undefined || !Array.isArray(row.hits)) continue;
                for (const hit of row.hits as RawSpokenHit[]) {
                    if (typeof hit.snippet !== 'string') continue;
                    const entry = found.get(episode.id) ?? { episode, transcriptId: hit.transcriptId, passages: [] };
                    found.set(episode.id, entry);
                    // An episode can have the publisher's transcript and a generated one, which say the same twice.
                    if (entry.passages.length >= PASSAGES_PER_EPISODE || entry.transcriptId !== hit.transcriptId) continue;
                    entry.passages.push({
                        ...(typeof hit.startMs === 'number' ? { time: timeMark(hit.startMs) } : {}),
                        text: fence(aroundMatch(hit.snippet), 'transcript')
                    });
                }
            }
        }
        const hits = [...found.values()].map(({ episode, passages }): SearchHit => {
            const show = shows.get(episode.podcastId);
            return { ...this.#episodeHit(episode, 'transcripts', show), transcript: { state: 'ready' }, passages };
        });
        return { hits, complete };
    }

    /**
     * The episodes that say the words of `query` or come closest to its meaning,
     * best first. Both rankings are added up by place, because their scores do
     * not compare. Undefined when `podcastId` is no show of this PodFetch.
     */
    async findSaid(query: string, atLeast: number, podcastId?: string): Promise<{ found: Said[]; complete: boolean; byMeaning: boolean } | undefined> {
        const [words, closest] = await Promise.all([
            this.searchTranscripts(query, this.#meaning === undefined ? atLeast : Math.max(atLeast, WORD_EPISODES), podcastId),
            this.#meaning?.closest(query, podcastId)
        ]);
        if (words === undefined) return undefined;
        if (closest === undefined) return { found: words.hits.map(hit => ({ id: hit.id, hit })), complete: words.complete, byMeaning: false };
        const found = new Map<string, Said & { score: number }>();
        closest.forEach(({ id, at }, place) => found.set(id, { id, at, score: 1 / (RANK_OFFSET + place + 1) }));
        words.hits.slice(0, WORD_EPISODES).forEach((hit, place) => {
            const entry = found.get(hit.id) ?? { id: hit.id, score: 0 };
            found.set(hit.id, { ...entry, hit, score: entry.score + 1 / (RANK_OFFSET + place + 1) });
        });
        return {
            found: [...found.values()].sort((a, b) => b.score - a.score),
            complete: words.complete && words.hits.length <= WORD_EPISODES,
            byMeaning: true
        };
    }

    /**
     * The row of an episode `findSaid` returned, with its passages read from
     * PodFetch now. Undefined when the episode or its transcript is gone.
     */
    async saidHit({ id, hit, at }: Said, query: string): Promise<SearchHit | undefined> {
        if (at === undefined || this.#meaning === undefined) return hit;
        try {
            const [row, { segments }] = await Promise.all([hit ?? this.#transcribedHit(id), this.transcript(id)]);
            const all = passagesOf(segments);
            const texts = all.map(withoutTime);
            const says = hit === undefined ? new Set<number>() : wordHits(all, query);
            let nearest = at;
            if (!this.#meaning.holds(id, texts)) {
                // Another transcript than the one compared: its positions mean nothing here.
                nearest = [];
                const podcast = this.#known.get(id)?.podcastId;
                if (podcast !== undefined) this.#meaning.prepare({ id, podcast }, texts);
            }
            const passages = [...new Set([...nearest.filter(i => says.has(i)), ...[...says].slice(0, 1), ...nearest])].map((i): Passage => {
                const time = timeOf(all[i]!);
                return { ...(time === undefined ? {} : { time }), text: fence(texts[i]!, 'transcript') };
            });
            // PodFetch also matches beginnings of words, which the passages are not searched for.
            const first = says.size === 0 ? (hit?.passages ?? []).slice(0, nearest.length === 0 ? PASSAGES_PER_EPISODE : 1) : [];
            return { ...row, passages: [...first, ...passages].slice(0, PASSAGES_PER_EPISODE) };
        } catch (err) {
            if (!(err instanceof ServiceError) || err.kind !== 'NotFound') throw err;
            this.#meaning.forget([id]);
            return undefined;
        }
    }

    async #transcribedHit(id: string): Promise<SearchHit> {
        const { episode, show } = await this.#episode(id);
        return { ...this.#episodeHit(episode, 'transcripts', show), transcript: { state: 'ready' } };
    }

    /** How many episodes have a transcript, and how many of those are prepared for a search by meaning. */
    async searchable(): Promise<{ ready: number; transcripts: number }> {
        const { episodes } = await this.transcribed();
        const prepared = this.#meaning?.states();
        return { ready: prepared === undefined ? 0 : episodes.filter(e => prepared.has(e.id)).length, transcripts: episodes.length };
    }

    /**
     * Every episode with a transcript. PodFetch lists them nowhere, so this
     * reads the state of each episode, and whoever asks meanwhile or within
     * `maxAgeMs` of its end gets the same answer.
     */
    transcribed(maxAgeMs = LISTING_KEPT_MS): Promise<Listing> {
        const kept = this.#listing;
        if (kept !== undefined && (kept.endedAt === undefined || Date.now() - kept.endedAt < maxAgeMs)) return kept.read;
        const listing: { endedAt?: number; read: Promise<Listing> } = { read: this.#listTranscribed() };
        this.#listing = listing;
        listing.read.then(
            () => (listing.endedAt = Date.now()),
            () => {
                if (this.#listing === listing) this.#listing = undefined;
            }
        );
        return listing.read;
    }

    async #listTranscribed(): Promise<Listing> {
        const found: Transcribed[] = [];
        let isComplete = true;
        for (const show of await this.#shows()) {
            const { episodes, complete } = await this.#episodes(show.id, Infinity);
            isComplete &&= complete;
            const states = await eachOf(episodes, async e => {
                const parsed = (await this.#transcripts(e.id)).filter(t => t.status === 'parsed');
                return parsed.map(t => `${String(t.source)}:${String(t.id)}`).sort().join(' ');
            });
            episodes.forEach((e, i) => {
                if (states[i] !== '') found.push({ id: e.id, podcast: e.podcastId, date: e.date ?? '', state: states[i]! });
            });
        }
        return { episodes: found, complete: isComplete };
    }

    // --- details ---

    async getMediaDetails(id: string, opts: { includeEpisodes: boolean; episodeLimit: number; episode?: string }): Promise<MediaDetails> {
        const show = await this.#show(id);
        let listed: Episode[];
        let complete: boolean;
        let match: { certain: boolean; reason: string; count: number } | undefined;
        if (opts.episode === undefined) {
            ({ episodes: listed, complete } = await this.#episodes(id, opts.episodeLimit + 1));
        } else {
            const all = await this.#episodes(id, Infinity);
            const found = matchEpisodes(all.episodes, opts.episode, { show: show.title, complete: all.complete });
            listed = found.episodes;
            complete = true;
            match = { certain: found.certain, reason: found.reason, count: found.episodes.length };
        }
        const shown = listed.slice(0, opts.episodeLimit);
        const descriptionChars = shown.length > 5 ? LIST_DESCRIPTION_CHARS : 2_000;
        const episodes = await eachOf(shown, async (e): Promise<PodcastEpisode> => ({
            ...this.#view(e),
            transcript: this.#status(e.id, await this.#facts(e, show)),
            ...(opts.includeEpisodes && e.description !== undefined ? { description: fence(clip(plain(e.description), descriptionChars), 'description') } : {})
        }));
        return {
            service: this.id,
            kind: 'podcast',
            id: show.id,
            title: fence(show.title, 'title'),
            ids: {},
            ...(show.summary === undefined ? {} : { overview: fence(plain(show.summary), 'summary') }),
            podcast: {
                ...(show.author === undefined ? {} : { author: fence(show.author, 'author') }),
                ...(show.language === undefined ? {} : { language: fence(show.language, 'language') }),
                ...(show.keywords === undefined ? {} : { categories: fence(show.keywords, 'keywords') }),
                ...(match === undefined ? {} : { match: { certain: match.certain, reason: match.reason } }),
                episodes,
                ...(complete && opts.episode === undefined ? { episodeCount: listed.length } : {}),
                ...(match === undefined ? {} : { matchCount: match.count }),
                ...(listed.length > shown.length || !complete ? { episodesTruncated: true } : {})
            }
        };
    }

    #view(e: Episode): PodcastEpisode {
        return {
            id: e.id,
            title: fence(e.title, 'title'),
            ...(e.date === undefined ? {} : { date: e.date.slice(0, 10) }),
            ...(e.seconds === undefined ? {} : { minutes: minutesOf(e.seconds) }),
            audio: e.hasAudio
        };
    }

    async #shows(): Promise<Show[]> {
        return (await this.#http.getArray<RawPodcast>(`${API}/podcasts`)).flatMap(raw => showOf(raw) ?? []);
    }

    async #show(id: string): Promise<Show> {
        const missing = (): ServiceError =>
            new ServiceError('NotFound', this.id, 'there is no subscribed podcast with that id', {
                remedy: 'Take the id from a search_media row with `kind: "podcast"` and `source: "library"`.'
            });
        if (!UUID.test(id)) throw missing();
        try {
            const show = showOf(await this.#http.get<RawPodcast>(`${API}/podcasts/${id}`));
            if (show !== undefined) return show;
        } catch (err) {
            if (!(err instanceof ServiceError) || err.kind !== 'NotFound') throw err;
        }
        throw missing();
    }

    /**
     * Newest first. PodFetch pages by "older than the last one's date", which
     * loses the rest of a group of episodes with one date at the end of a page.
     * `~` sorts after every character of a date, so that date is read again
     * and the known episodes dropped. When a whole page has one date, the rest
     * of that date cannot be read, and the list is not complete.
     */
    async #episodes(podcastId: string, atLeast: number): Promise<{ episodes: Episode[]; complete: boolean }> {
        const seen = new Map<string, Episode>();
        let cursor: string | undefined;
        let isSkipped = false;
        for (let page = 0; page < MAX_PAGES; page += 1) {
            const rows = await this.#http.getArray<{ podcastEpisode?: RawEpisode }>(
                `${API}/podcasts/${podcastId}/episodes${cursor === undefined ? '' : `?last_podcast_episode=${encodeURIComponent(cursor)}`}`
            );
            const before = seen.size;
            const episodes = rows.flatMap(row => this.#learn(row.podcastEpisode ?? {}));
            for (const e of episodes) if (!seen.has(e.id)) seen.set(e.id, e);
            if (rows.length < PAGE) return { episodes: [...seen.values()], complete: !isSkipped };
            const last = episodes.at(-1)?.storedDate;
            // Nothing is older than no date at all.
            if (last === undefined) break;
            if (seen.size >= atLeast) return { episodes: [...seen.values()], complete: false };
            // A whole page of one date: only the strict cursor gets past it.
            isSkipped ||= seen.size === before;
            cursor = seen.size === before ? last : `${last}~`;
        }
        return { episodes: [...seen.values()], complete: false };
    }

    #learn(raw: RawEpisode): Episode[] {
        const episode = episodeOf(raw);
        if (episode === undefined) return [];
        remember(this.#known, episode.id, { routeId: episode.routeId, podcastId: episode.podcastId });
        return [episode];
    }

    // --- one episode ---

    /** Where an episode stands. The id is PodFetch's own, so it holds after a restart of either side. */
    async episode(id: string): Promise<EpisodeView> {
        const { episode, show } = await this.#episode(id);
        const facts = await this.#facts(episode, show);
        return {
            episode: this.#view(episode),
            podcast: fence(show.title, 'title'),
            podcastId: show.id,
            ...(show.language === undefined ? {} : { language: show.language }),
            status: this.#status(id, facts)
        };
    }

    async #episode(id: string): Promise<{ episode: Episode; show: Show }> {
        const missing = (): ServiceError =>
            new ServiceError('NotFound', this.id, 'there is no episode with that id', {
                remedy: 'Take the id from an episode row of get_media_details or search_media with `kind: "podcast"`.'
            });
        if (!UUID.test(id)) throw missing();
        try {
            let known = this.#known.get(id);
            if (known === undefined) {
                const show = showOf(await this.#http.get<RawPodcast>(`${API}/podcasts/reverse/episode/${id}`));
                if (show === undefined) throw missing();
                // Taken from the listing itself: another show's may push it out of `#known` meanwhile.
                known = (await this.#episodes(show.id, Infinity)).episodes.find(e => e.id === id);
                if (known === undefined) throw missing();
                remember(this.#known, id, known);
            }
            const [row, show] = await Promise.all([
                this.#http.get<{ podcastEpisode?: RawEpisode }>(`${API}/episodes/${known.routeId}`),
                this.#show(known.podcastId)
            ]);
            const episode = episodeOf(row.podcastEpisode ?? {});
            if (episode === undefined || episode.id !== id) throw missing();
            return { episode, show };
        } catch (err) {
            if (err instanceof ServiceError && err.kind === 'NotFound') {
                this.#known.delete(id);
                throw missing();
            }
            throw err;
        }
    }

    #transcripts(episodeId: string): Promise<RawTranscript[]> {
        return this.#http.getArray<RawTranscript>(`${API}/podcasts/episodes/${episodeId}/transcripts`);
    }

    async #facts(episode: Episode, show: Show): Promise<EpisodeFacts & { source?: 'feed' | 'generated' }> {
        const rows = await this.#transcripts(episode.id);
        const has = (source: string, ...statuses: string[]): boolean => rows.some(r => r.source === source && statuses.includes(String(r.status)));
        const failed = rows.find(r => r.source === 'generated' && r.status === 'failed');
        const source = has('feed', 'parsed') ? 'feed' : has('generated', 'parsed') ? 'generated' : undefined;
        return {
            hasAudio: episode.hasAudio,
            downloadedAt: episode.downloadedAt,
            publisherPending: has('feed', 'pending', 'downloaded'),
            hasTranscript: source !== undefined,
            job: has('generated', 'running') ? 'running' : has('generated', 'pending') ? 'waiting' : failed !== undefined ? 'failed' : 'none',
            failure: failed === undefined ? undefined : failureOf(str(failed.error)),
            refusal: this.#refusal(episode, show),
            ...(source === undefined ? {} : { source })
        };
    }

    #status(id: string, facts: EpisodeFacts & { source?: 'feed' | 'generated' }): EpisodeStatus {
        if (facts.hasTranscript) return { state: 'ready', ...(facts.source === undefined ? {} : { source: facts.source }) };
        if (facts.job === 'running') return { state: 'transcribing', message: 'It is being transcribed.' };
        const run = runs.get(this.#runKey(id));
        if (run?.now !== undefined) return run.now;
        if (facts.job === 'waiting') return { state: 'queued', message: 'Waiting to be transcribed.' };
        const ended = run?.ended;
        // A refusal is always today's: the settings may have changed since the run. A run that
        // ended in one has already waited long enough for the publisher's transcript.
        if (facts.refusal !== undefined && (!facts.publisherPending || ended?.state === 'refused')) return facts.refusal;
        if (ended !== undefined && ended.state !== 'refused' && !(ended.reason === 'no_audio' && facts.hasAudio)) return ended;
        if (facts.failure !== undefined) return facts.failure;
        return facts.hasAudio
            ? { state: 'downloaded', message: 'The audio is there, but no transcript yet.' }
            : { state: 'not_fetched', message: 'No audio and no transcript yet.' };
    }

    /** The settings' say on transcribing. A publisher's transcript is never held back by them. */
    #refusal(episode: Episode, show: Show): EpisodeStatus | undefined {
        const spoken = primaryLanguage(show.language);
        if (this.#languages !== undefined && spoken !== undefined && !this.#languages.some(l => primaryLanguage(l) === spoken)) {
            return {
                state: 'refused',
                reason: 'language',
                message: `The podcast is in "${spoken}", and only ${this.#languages.join(', ')} may be transcribed (transcribe_languages). The feed has no transcript of its own.`
            };
        }
        if (this.#maxMinutes !== undefined && episode.seconds !== undefined && episode.seconds > this.#maxMinutes * 60) {
            return {
                state: 'refused',
                reason: 'too_long',
                message: `The episode is ${minutesOf(episode.seconds)} minutes long, and at most ${this.#maxMinutes} may be transcribed (transcribe_max_minutes). The feed has no transcript of its own.`
            };
        }
        return undefined;
    }

    /** What a preview should say about what it cannot know yet. */
    transcriptionDoubts(view: EpisodeView): string[] {
        const doubts: string[] = [];
        if (primaryLanguage(view.language) === undefined) {
            doubts.push('The feed names no usable language, so it is not known before transcribing which one it is. A speech service that detects languages finds it by listening.');
        }
        if (this.#maxMinutes !== undefined && view.episode.minutes === undefined) {
            doubts.push(`The feed gives no length. If the file turns out longer than ${this.#maxMinutes} minutes, it is downloaded but not transcribed.`);
        }
        return doubts;
    }

    isWatched(id: string): boolean {
        return runs.get(this.#runKey(id))?.live === true;
    }

    #runKey(id: string): string {
        return `${this.id} ${id}`;
    }

    /** Downloads and transcribes what is missing. Returns once the first step is under way. */
    async fetchEpisode(id: string): Promise<EpisodeView> {
        const view = await this.episode(id);
        const key = this.#runKey(id);
        if (isFinal(view.status) || runs.get(key)?.live === true) return view;
        const { routeId } = this.#known.get(id) ?? (await this.#episode(id)).episode;
        const run = new FetchRun(
            {
                read: async () => {
                    const { episode, show } = await this.#episode(id);
                    return this.#facts(episode, show);
                },
                download: () => this.#http.put(`${API}/podcasts/${routeId}/episodes/download`, undefined, true),
                transcribe: () => this.#transcribe(id)
            },
            this.#timing
        );
        remember(runs, key, run);
        await run.start();
        return this.episode(id);
    }

    async #transcribe(id: string): Promise<void> {
        try {
            await this.#http.post(`${API}/podcasts/episodes/${id}/transcribe`, undefined, true);
        } catch (err) {
            if (err instanceof ServiceError && err.status === 503) {
                throw new ServiceError('UpstreamError', this.id, 'PodFetch has no speech service set up', {
                    remedy: 'Set TRANSCRIPTION_API_BASE_URL and TRANSCRIPTION_MODEL on PodFetch.',
                    status: 503
                });
            }
            throw err;
        }
    }

    /** The state once nothing more is going on, or as it is after `ms`. */
    async waitForEpisode(id: string, ms: number, pollMs = 3_000): Promise<EpisodeView> {
        const until = Date.now() + ms;
        for (;;) {
            const view = await this.episode(id);
            const { state } = view.status;
            const moving = state === 'queued' || state === 'transcribing' || this.isWatched(id);
            if (!moving || Date.now() + pollMs > until) return view;
            await sleep(pollMs);
        }
    }

    async transcript(id: string): Promise<{ segments: TranscriptSegment[]; language?: string }> {
        const { segments, language } = await this.#http.get<{ segments?: unknown; language?: unknown }>(`${API}/podcasts/episodes/${id}/transcript`, { timeoutMs: 30_000 });
        if (!Array.isArray(segments)) throw new ServiceError('UpstreamError', this.id, 'the transcript has no segments');
        // A publisher's language comes out of the feed and is read outside a fence.
        const spoken = bareName(language);
        return {
            ...(spoken === undefined ? {} : { language: spoken }),
            segments: (segments as RawSegment[]).flatMap(s => {
                if (typeof s.text !== 'string') return [];
                const speaker = str(s.speaker);
                return [{ text: s.text, ...(typeof s.startMs === 'number' ? { startMs: s.startMs } : {}), ...(speaker === undefined ? {} : { speaker }) }];
            })
        };
    }

    // --- subscribing ---

    /** Checks an `external_id` and says what it would subscribe to. Errors never repeat a feed address. */
    async lookupSubscription(externalId: string): Promise<Subscription> {
        const given = externalId.trim();
        if (/^\d+$/.test(given)) {
            if (Number(given) === 0 || Number(given) > MAX_ITUNES_ID) {
                throw new ServiceError('NotFound', this.id, 'PodFetch cannot take that iTunes id', { remedy: 'Use the feed address of the podcast instead.' });
            }
            // A show subscribed by its feed has a random number here, of at most seven digits.
            const existing = (await this.#shows()).find(s => s.directoryId === given);
            const title = this.#found.get(given);
            return {
                externalId: given,
                ...(title === undefined ? {} : { title: fence(title, 'title') }),
                ...(existing === undefined ? {} : { existing: { id: existing.id, title: fence(existing.title, 'title') } })
            };
        }
        const checked = await checkPublicUrl(given, this.#resolve);
        if ('refused' in checked) {
            throw new ServiceError('NotFound', this.id, `that external_id cannot be used: ${checked.refused}`, {
                remedy: 'Pass `ids.itunes` of a search_media `source: "discover"` row with `kind: "podcast"`, or the public address of a podcast feed.'
            });
        }
        const rows = await this.#http.getArray<RawPodcast>(`${API}/podcasts`);
        const same = rows.find(raw => sameAddress(raw.rssfeed, checked.url));
        const existing = same === undefined ? undefined : showOf(same);
        return { externalId: given, ...(existing === undefined ? {} : { existing: { id: existing.id, title: fence(existing.title, 'title') } }) };
    }

    async subscribe(externalId: string): Promise<{ id: string; title: string }> {
        const itunes = /^\d+$/.test(externalId);
        let raw: RawPodcast;
        try {
            raw = itunes
                ? await this.#http.post<RawPodcast>(`${API}/podcasts/itunes`, { trackId: Number(externalId), userId: 0 }, false, { timeoutMs: SUBSCRIBE_TIMEOUT_MS })
                : await this.#http.post<RawPodcast>(`${API}/podcasts/feed`, { rssFeedUrl: externalId }, false, { timeoutMs: SUBSCRIBE_TIMEOUT_MS });
        } catch (err) {
            if (!(err instanceof ServiceError)) throw err;
            if (err.status === 409) throw new ServiceError('UpstreamError', this.id, 'that podcast is already subscribed', { status: 409 });
            if (err.status === 400) {
                throw new ServiceError('NotFound', this.id, itunes ? 'iTunes has no podcast with that id' : 'that address does not lead to a podcast feed', { status: 400 });
            }
            throw err;
        }
        const show = showOf(raw);
        if (show === undefined) throw new ServiceError('UpstreamError', this.id, 'PodFetch did not say which podcast it added');
        return { id: show.id, title: fence(show.title, 'title') };
    }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function sameAddress(stored: unknown, url: URL): boolean {
    try {
        return new URL(String(stored)).href === url.href;
    } catch {
        return false;
    }
}
