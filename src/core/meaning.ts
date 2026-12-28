import { createHash } from 'node:crypto';
import { setImmediate as nextTurn } from 'node:timers/promises';
import type { EmbeddingsConfig } from '../config/schema.ts';
import { apiKeyHeader, noAuth } from './auth.ts';
import { ServiceError } from './errors.ts';
import { ServiceHttp } from './http.ts';
import { logger } from './logger.ts';
import { TIMED_OUT, withTimeout } from './timeout.ts';
import { PASSAGE_RULE } from './transcript.ts';
import { VectorStore } from './vectorStore.ts';

/**
 * Few enough that a question asked meanwhile soon gets its turn at the model,
 * and that a slow machine answers before a proxy in between gives up on it.
 * Twice as many would hardly be faster: the time goes into the passages, not into the calls.
 */
const TEXTS_PER_CALL = 8;
const PASSAGES_TIMEOUT_MS = 60_000;
const QUESTION_TIMEOUT_MS = 10_000;
/** How long the model is left alone after a failure. */
const PAUSE_MS = 60_000;
/** Unfinished episodes, with their texts. Finished ones are in the store. */
const EPISODES_OPEN = 50;
const NEAREST = 12;
const NEAREST_PER_EPISODE = 3;
/** Comparing takes about half a millisecond per two-hour episode. Everything else gets a turn this often. */
const TURN_MS = 10;
/**
 * Prepared like a passage at every start and compared with what the same model
 * made of it before. The same model on another machine or build stays far above
 * the limit; another one is far below it.
 */
const PROBE = 'The lighthouse keeper wrote down the weather every evening before he lit the lamp.';
const SAME_MODEL = 0.99;

/** Scaled to length 1, so the product of two is their similarity. */
type Vector = Float32Array;

/** `podcast` is the show's id, `state` which transcript it is, when the caller knows. */
export type EpisodeRef = { id: string; podcast: string; state?: string };
/** `at` are the positions of the closest passages, best first. */
type Closest = { id: string; at: number[] };

type Episode = EpisodeRef & {
    hash: string;
    texts: readonly string[];
    /** One per text so far, in order; all zero for a text the model refused. Replaced when the model changes. */
    vectors: Int8Array[];
    /** Who waits for this episode, each called when it is ready or cannot be. */
    waiting: Set<() => void>;
    /** How many of them are questions, which go first. */
    questions: number;
    /** Somebody read it, so it goes before what is only prepared in advance. */
    isRead: boolean;
    startedAt: number;
};

const isReady = (episode: Episode): boolean => episode.vectors.length === episode.texts.length;
const hashOf = (texts: readonly string[]): string => createHash('sha256').update(JSON.stringify(texts)).digest('base64');

/** The model took the request and will not have the text: too long, in every wording a server has for it. */
const isRefusedText = (err: unknown): boolean => err instanceof ServiceError && (err.status === 400 || err.status === 413 || err.status === 422);

function vectorOf(value: unknown): Vector | undefined {
    if (!Array.isArray(value) || value.length === 0 || !value.every(n => typeof n === 'number')) return undefined;
    const length = Math.sqrt(value.reduce((sum, n) => sum + n * n, 0));
    return length > 0 && Number.isFinite(length) ? Float32Array.from(value, n => n / length) : undefined;
}

/** One byte per number, over the whole range the vector uses. */
function toBytes(vector: Vector): Int8Array {
    const largest = vector.reduce((max, n) => Math.max(max, Math.abs(n)), 0);
    return Int8Array.from(vector, n => Math.round((n / largest) * 127));
}

function joined(vectors: readonly Int8Array[], numbers: number): Int8Array {
    const all = new Int8Array(vectors.length * numbers);
    vectors.forEach((vector, i) => all.set(vector, i * numbers));
    return all;
}

/** The similarity of each passage to the question, and its position, best first. Refused passages are left out. */
function ranked(question: Vector, vectors: Int8Array): { at: number; score: number }[] {
    const numbers = question.length;
    const found: { at: number; score: number }[] = [];
    // Plain loops over typed arrays: this runs over every number of the index for each question.
    for (let i = 0, at = 0; i < vectors.length; at += 1) {
        let product = 0;
        let square = 0;
        for (let n = 0; n < numbers; n += 1, i += 1) {
            const value = vectors[i]!;
            product += question[n]! * value;
            square += value * value;
        }
        if (square > 0) found.push({ at, score: product / Math.sqrt(square) });
    }
    return found.sort((a, b) => b.score - a.score);
}

/**
 * Finds the passages of one episode, or the episodes of a whole PodFetch, that
 * are closest in meaning to a question, through an OpenAI-compatible embedding
 * service.
 *
 * An episode is prepared once and kept in the store. Nothing here ever throws
 * at a caller or keeps one longer than it asked for: without an answer from the
 * model, the search by words is the answer. Logs carry counts, times and
 * status codes, never a question, a passage or the service's own words.
 */
export class MeaningIndex {
    readonly #service: string;
    readonly #id: string;
    readonly #config: EmbeddingsConfig;
    readonly #http: ServiceHttp;
    readonly #store: VectorStore;
    /** Not finished yet, or not storable. Least recently used first. */
    readonly #open = new Map<string, Episode>();
    #working = false;
    #closed = false;
    #pausedUntil = 0;
    /** Set while the model is known to answer and to fit the store. */
    #checked: Promise<{ version: string; numbers: number } | undefined> | undefined;

    constructor(service: string, config: EmbeddingsConfig, store: VectorStore, fetchImpl: typeof fetch = fetch) {
        this.#service = service;
        this.#id = `${service} embeddings`;
        this.#config = config;
        this.#store = store;
        this.#http = new ServiceHttp(
            this.#id,
            { url: config.url, timeout_ms: PASSAGES_TIMEOUT_MS, permissions: { safe_write: false, destructive: false } },
            config.api_key === undefined ? noAuth : apiKeyHeader('Authorization', `Bearer ${config.api_key}`),
            fetchImpl
        );
    }

    /** Whether an index with these settings would do the same, so that it can live on through a config reload. */
    hasSettings(config: EmbeddingsConfig | undefined): boolean {
        const keys = ['url', 'model', 'api_key', 'query_prefix', 'passage_prefix'] as const;
        return config !== undefined && keys.every(key => config[key] === this.#config[key]);
    }

    get isClosed(): boolean {
        return this.#closed;
    }

    /** Milliseconds until the model may be asked again after a failure. */
    get pausedMs(): number {
        return Math.max(0, this.#pausedUntil - Date.now());
    }

    /** Sends nothing more: the settings changed, and the old address gets no more text. What is stored stays. */
    close(): void {
        this.#closed = true;
        this.#releaseAll();
        this.#open.clear();
    }

    /** Starts preparing an episode somebody reads in the background, or goes on where that stopped. */
    prepare(ref: EpisodeRef, texts: readonly string[]): void {
        this.#quietly(() => {
            const hash = hashOf(texts);
            if (this.#closed || this.#store.hashOf(this.#service, ref.id) === hash) return;
            this.#episode(ref, texts, hash).isRead = true;
            this.#start();
        });
    }

    /** Prepares an episode nobody asked for yet. True once it is stored. */
    async add(ref: Required<EpisodeRef>, texts: readonly string[]): Promise<boolean> {
        if ((await this.check()) === undefined) return false;
        const hash = hashOf(texts);
        const isStored = (): boolean => this.#quietly(() => this.#store.hashOf(this.#service, ref.id) === hash) === true;
        if (!isStored()) {
            const episode = this.#episode(ref, texts, hash);
            episode.state = ref.state;
            if (isReady(episode)) await this.#keep(episode);
            else {
                await new Promise<void>(resolve => {
                    episode.waiting.add(resolve);
                    this.#start();
                });
            }
            return isStored();
        }
        this.#quietly(() => this.#store.setState(this.#service, ref.id, ref.state));
        return true;
    }

    /** Which transcript of each episode is prepared, by episode id. */
    states(podcast?: string): Map<string, string> {
        return this.#quietly(() => this.#store.states(this.#service, podcast)) ?? new Map<string, string>();
    }

    forget(ids: readonly string[]): void {
        for (const id of ids) {
            const episode = this.#open.get(id);
            if (episode !== undefined) this.#drop(episode);
        }
        this.#quietly(() => this.#store.forget(this.#service, ids));
    }

    /** Whether the positions `closest` gave for this episode mean these texts. */
    holds(id: string, texts: readonly string[]): boolean {
        return this.#quietly(() => this.#store.hashOf(this.#service, id)) === hashOf(texts);
    }

    /**
     * The positions of the closest passages, or undefined when the model does
     * not answer within `ms`. The question goes out beside the preparation, not
     * after it, so a service that is down costs no waiting.
     */
    async nearest(ref: EpisodeRef, texts: readonly string[], question: string, ms: number): Promise<number[] | undefined> {
        if (this.#closed || this.pausedMs > 0 || texts.length === 0) return undefined;
        const until = Date.now() + ms;
        const checked = ms <= 0 ? TIMED_OUT : await withTimeout(this.check(), ms);
        if (checked === TIMED_OUT) {
            this.prepare(ref, texts);
            return undefined;
        }
        if (checked === undefined || this.#closed) return undefined;
        const hash = hashOf(texts);
        const stored = this.#quietly(() => this.#store.episode(this.#service, ref.id));
        if (stored?.hash === hash) {
            const asked = await this.#question(question, checked.numbers, Math.min(until - Date.now(), QUESTION_TIMEOUT_MS));
            return asked === undefined ? undefined : positions(asked, stored.vectors, NEAREST);
        }

        const episode = this.#episode(ref, texts, hash);
        // Goes on when the question no longer waits, so that the next one has it.
        episode.isRead = true;
        let isDropped = false;
        let done = (): void => {};
        const settled = new Promise<undefined>(resolve => {
            done = () => {
                isDropped = !isReady(episode);
                resolve(undefined);
            };
        });
        if (isReady(episode)) done();
        else episode.waiting.add(done);
        episode.questions += 1;
        try {
            this.#start();
            const left = until - Date.now();
            const asking = this.#question(question, checked.numbers, isReady(episode) ? Math.min(left, QUESTION_TIMEOUT_MS) : left, () => isDropped);
            // Ends at once when the episode cannot be prepared, however long the question still takes.
            const asked = await Promise.race([asking, settled.then(() => (isDropped ? undefined : asking))]);
            if (asked === undefined) return undefined;
            await withTimeout(settled, Math.max(0, until - Date.now()));
            return isReady(episode) ? positions(asked, joined(episode.vectors, asked.length), NEAREST) : undefined;
        } finally {
            episode.waiting.delete(done);
            episode.questions -= 1;
        }
    }

    /**
     * Every prepared episode, of one show or of all, by its closest passage.
     * Undefined when nothing is prepared or the model does not answer. Episodes
     * are read from the store one at a time, so the size of the index costs time
     * and no memory.
     */
    async closest(question: string, podcast?: string): Promise<Closest[] | undefined> {
        if (this.#closed || this.pausedMs > 0 || this.states(podcast).size === 0) return undefined;
        const checked = await this.check();
        // Read again: another model empties the store.
        const ids = [...this.states(podcast).keys()];
        if (checked === undefined || ids.length === 0) return undefined;
        const asked = await this.#question(question, checked.numbers, QUESTION_TIMEOUT_MS);
        if (asked === undefined) return undefined;
        try {
            return await this.#compare(asked, ids, checked.version);
        } catch (err) {
            if (!this.#closed) logger.warn({ service: this.#id, err }, 'the index of the transcripts cannot be used');
            return undefined;
        }
    }

    async #compare(asked: Vector, ids: readonly string[], version: string): Promise<Closest[] | undefined> {
        const found: (Closest & { score: number })[] = [];
        let turnEnds = Date.now() + TURN_MS;
        for (const id of ids) {
            if (Date.now() >= turnEnds) {
                await nextTurn();
                turnEnds = Date.now() + TURN_MS;
            }
            if (this.#closed) return undefined;
            const stored = this.#store.episode(this.#service, id);
            const best = stored === undefined ? [] : ranked(asked, stored.vectors).slice(0, NEAREST_PER_EPISODE);
            if (best[0] !== undefined) found.push({ id, score: best[0].score, at: best.map(({ at }) => at) });
        }
        // Another model may have taken over while this was comparing.
        if (this.#store.model(this.#service)?.version !== version) {
            this.#checked = undefined;
            return undefined;
        }
        return found.sort((a, b) => b.score - a.score).map(({ id, at }) => ({ id, at }));
    }

    /**
     * Asks the model for the vector of a fixed sentence before anything else is
     * sent, and empties the store when it is not the model that filled it. One
     * small call at a time also finds out whether a failed service is back.
     */
    check(again = false): Promise<{ version: string; numbers: number } | undefined> {
        if (this.#closed || this.pausedMs > 0) return Promise.resolve(undefined);
        if (again) this.#checked = undefined;
        return (this.#checked ??= this.#checkModel());
    }

    async #checkModel(): Promise<{ version: string; numbers: number } | undefined> {
        try {
            const [probe] = await this.#embed([`${this.#config.passage_prefix ?? ''}${PROBE}`], QUESTION_TIMEOUT_MS);
            if (probe === undefined || this.#closed) return undefined;
            const { model, query_prefix, passage_prefix } = this.#config;
            const made = JSON.stringify([model, query_prefix ?? '', passage_prefix ?? '', PASSAGE_RULE]);
            const before = this.#store.model(this.#service);
            const isSame = before?.model === made && before.probe.length === probe.length && probe.reduce((sum, n, i) => sum + n * before.probe[i]!, 0) >= SAME_MODEL;
            if (isSame) return { version: before.version, numbers: probe.length };
            const episodes = this.states().size;
            const version = this.#store.reset(this.#service, made, probe);
            for (const episode of this.#open.values()) episode.vectors = [];
            if (before !== undefined) logger.info({ service: this.#id, episodes }, 'the embedding model or its settings changed; every podcast episode is prepared again');
            return { version, numbers: probe.length };
        } catch (err) {
            this.#pause(err, 'check');
            return undefined;
        }
    }

    /** The store holds nothing that cannot be made again, so a failing one never fails a caller. */
    #quietly<T>(work: () => T): T | undefined {
        if (this.#closed) return undefined;
        try {
            return work();
        } catch (err) {
            logger.warn({ service: this.#id, err }, 'the index of the transcripts cannot be used');
            return undefined;
        }
    }

    /** The unfinished episode as it is kept, new when its text is not the one that was started. */
    #episode(ref: EpisodeRef, texts: readonly string[], hash: string): Episode {
        let episode = this.#open.get(ref.id);
        if (episode?.hash !== hash) {
            if (episode !== undefined) this.#drop(episode);
            episode = { ...ref, hash, texts, vectors: [], waiting: new Set(), questions: 0, isRead: false, startedAt: Date.now() };
        }
        this.#open.delete(ref.id);
        this.#open.set(ref.id, episode);
        const [oldest] = this.#open.values();
        if (this.#open.size > EPISODES_OPEN && oldest !== undefined) this.#drop(oldest);
        return episode;
    }

    #drop(episode: Episode): void {
        if (this.#open.get(episode.id) === episode) this.#open.delete(episode.id);
        this.#release(episode);
    }

    #release(episode: Episode): void {
        for (const done of episode.waiting) done();
        episode.waiting.clear();
    }

    #releaseAll(): void {
        for (const episode of this.#open.values()) this.#release(episode);
    }

    #start(): void {
        if (this.pausedMs > 0) this.#releaseAll();
        else if (!this.#working && !this.#closed) void this.#work();
    }

    /**
     * One call after another until every episode that somebody wants is ready. One with
     * a question waiting goes first, then one that somebody reads, also in the
     * middle of another one.
     */
    async #work(): Promise<void> {
        this.#working = true;
        while (!this.#closed) {
            const open = [...this.#open.values()].filter(e => !isReady(e) && (e.waiting.size > 0 || e.isRead));
            const episode = open.find(e => e.questions > 0) ?? open.find(e => e.isRead) ?? open[0];
            if (episode === undefined) break;
            const { vectors } = episode;
            const at = vectors.length;
            try {
                const checked = await this.check();
                if (checked === undefined) {
                    this.#releaseAll();
                    break;
                }
                // The check may have found another model and started the episode again.
                if (episode.vectors !== vectors) continue;
                const more = await this.#passages(episode.texts.slice(at, at + TEXTS_PER_CALL), at === 0, checked.numbers);
                if (episode.vectors === vectors) vectors.push(...more);
            } catch (err) {
                this.#pause(err, 'passages');
                this.#releaseAll();
                // Left until somebody asks for it again, so that one the model always fails on cannot hold up the others.
                episode.isRead = false;
                break;
            }
            if (!isReady(episode)) continue;
            await this.#keep(episode);
            this.#release(episode);
        }
        this.#working = false;
    }

    /** Moves a finished episode to the store. It stays in memory when that fails, so what was prepared still answers. */
    async #keep(episode: Episode): Promise<void> {
        const checked = await this.check();
        if (checked === undefined || !isReady(episode) || this.#open.get(episode.id) !== episode) return;
        const { id, podcast, state = '', hash, texts, vectors, startedAt } = episode;
        const isSaved = this.#quietly(() => this.#store.save(this.#service, checked.version, { id, podcast, state, hash, vectors: joined(vectors, checked.numbers) }));
        if (isSaved === undefined) return;
        this.#open.delete(id);
        if (!isSaved) {
            // Another process emptied the store for another model.
            this.#checked = undefined;
            return;
        }
        logger.info(
            { service: this.#id, passages: texts.length, leftOut: vectors.filter(v => v.every(n => n === 0)).length, ms: Date.now() - startedAt },
            'podcast episode ready for search by meaning'
        );
    }

    /**
     * The vectors of one call's passages. One text that is too long fails the
     * whole call, so a refused call is halved until only that text is left out.
     * When nothing at all is taken, it is not about the length.
     */
    async #passages(texts: readonly string[], first: boolean, numbers: number): Promise<Int8Array[]> {
        const vectors = await this.#halving(texts.map(text => `${this.#config.passage_prefix ?? ''}${text}`));
        if ((first || texts.length > 1) && vectors.every(v => v === undefined)) {
            throw new ServiceError('UpstreamError', this.#id, 'every text was refused', { status: 400 });
        }
        if (vectors.some(v => v !== undefined && v.length !== numbers)) throw this.#otherModel();
        return vectors.map(v => (v === undefined ? new Int8Array(numbers) : toBytes(v)));
    }

    async #halving(texts: readonly string[]): Promise<(Vector | undefined)[]> {
        if (this.#closed) throw new ServiceError('UpstreamError', this.#id, 'the settings changed');
        try {
            return await this.#embed(texts, PASSAGES_TIMEOUT_MS);
        } catch (err) {
            if (!isRefusedText(err)) throw err;
            if (texts.length === 1) return [undefined];
            const half = Math.ceil(texts.length / 2);
            return [...(await this.#halving(texts.slice(0, half))), ...(await this.#halving(texts.slice(half)))];
        }
    }

    async #question(question: string, numbers: number, timeoutMs: number, isDropped = () => false): Promise<Vector | undefined> {
        if (timeoutMs <= 0) return undefined;
        try {
            const [asked] = await this.#embed([`${this.#config.query_prefix ?? ''}${question}`], timeoutMs);
            if (asked?.length !== numbers) throw this.#otherModel();
            return asked;
        } catch (err) {
            const outOfTime = timeoutMs < QUESTION_TIMEOUT_MS && err instanceof ServiceError && err.kind === 'Timeout';
            if (!isDropped() && !outOfTime) this.#pause(err, 'question');
            return undefined;
        }
    }

    #otherModel(): ServiceError {
        return new ServiceError('UpstreamError', this.#id, 'the vectors have another length than before');
    }

    async #embed(texts: readonly string[], timeoutMs: number): Promise<Vector[]> {
        const body = await this.#http.post<{ data?: unknown } | null>('/embeddings', { model: this.#config.model, input: texts }, false, { timeoutMs });
        const rows = Array.isArray(body?.data) ? (body.data as ({ embedding?: unknown; index?: unknown } | null)[]) : [];
        const vectors = rows.flatMap((row, at) => (row?.index === undefined || row.index === at ? (vectorOf(row?.embedding) ?? []) : []));
        if (rows.length !== texts.length || vectors.length !== texts.length) {
            throw new ServiceError('UpstreamError', this.#id, 'the answer does not hold one vector per text, in order');
        }
        return vectors;
    }

    /** The next attempt starts with the check, because the service may come back with another model. */
    #pause(err: unknown, during: 'check' | 'question' | 'passages'): void {
        this.#checked = undefined;
        if (this.#closed) return;
        this.#pausedUntil = Date.now() + PAUSE_MS;
        const { kind, status } = err instanceof ServiceError ? err : { kind: String((err as { code?: unknown }).code ?? 'internal'), status: undefined };
        logger.warn({ service: this.#id, during, kind, status }, 'the embedding service failed; podcasts are searched by words only for a minute');
    }
}

const positions = (question: Vector, vectors: Int8Array, most: number): number[] =>
    ranked(question, vectors)
        .slice(0, most)
        .map(({ at }) => at);
