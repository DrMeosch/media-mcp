import { createHash } from 'node:crypto';
import type { EmbeddingsConfig } from '../config/schema.ts';
import { apiKeyHeader, noAuth } from './auth.ts';
import { ServiceError } from './errors.ts';
import { ServiceHttp } from './http.ts';
import { logger } from './logger.ts';

/** Few enough that a question asked meanwhile gets its turn at the model within a second or two. */
const TEXTS_PER_CALL = 16;
const PASSAGES_TIMEOUT_MS = 60_000;
const QUESTION_TIMEOUT_MS = 10_000;
/** How long the model is left alone after a failure. */
const PAUSE_MS = 60_000;
/** About 45 MB of vectors with 768 numbers per passage. */
const EPISODES_KEPT = 50;
const NEAREST = 12;

/** Scaled to length 1, so the product of two is their similarity. */
type Vector = Float32Array;

type Episode = {
    hash: string;
    texts: readonly string[];
    /** One per text so far, in order; undefined for a text the model refused. */
    vectors: (Vector | undefined)[];
    /** The questions waiting for this episode, each called when it is ready or cannot be. */
    waiting: Set<() => void>;
    startedAt: number;
};

const isReady = (episode: Episode): boolean => episode.vectors.length === episode.texts.length;

/** The model took the request and will not have the text: too long, in every wording a server has for it. */
const isRefusedText = (err: unknown): boolean => err instanceof ServiceError && (err.status === 400 || err.status === 413 || err.status === 422);

function vectorOf(value: unknown): Vector | undefined {
    if (!Array.isArray(value) || value.length === 0 || !value.every(n => typeof n === 'number')) return undefined;
    const length = Math.sqrt(value.reduce((sum, n) => sum + n * n, 0));
    return length > 0 && Number.isFinite(length) ? Float32Array.from(value, n => n / length) : undefined;
}

const similarity = (a: Vector, b: Vector): number => a.reduce((sum, n, i) => sum + n * (b[i] ?? 0), 0);

/**
 * Finds the passages of an episode that are closest in meaning to a question,
 * through an OpenAI-compatible embedding service.
 *
 * An episode is prepared once and kept in memory. Nothing here ever throws at
 * a caller or keeps one longer than it asked for: without an answer from the
 * model, the search by words is the answer. Logs carry counts, times and
 * status codes, never a question, a passage or the service's own words.
 */
export class MeaningIndex {
    readonly #id: string;
    readonly #config: EmbeddingsConfig;
    readonly #http: ServiceHttp;
    /** Least recently used first. */
    readonly #episodes = new Map<string, Episode>();
    #working = false;
    #closed = false;
    #pausedUntil = 0;

    constructor(service: string, config: EmbeddingsConfig, fetchImpl: typeof fetch = fetch) {
        this.#id = `${service} embeddings`;
        this.#config = config;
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

    /** Sends nothing more and forgets everything: the settings changed, and the old address gets no more text. */
    close(): void {
        this.#closed = true;
        for (const episode of this.#episodes.values()) this.#release(episode);
        this.#episodes.clear();
    }

    /** Starts preparing an episode in the background, or goes on where that stopped. */
    prepare(id: string, texts: readonly string[]): void {
        if (!this.#closed) this.#start(this.#episode(id, texts));
    }

    /**
     * The positions of the closest passages, or undefined when the model does
     * not answer within `ms`. The question goes out at once, not after the
     * episode is ready, so a service that is down costs no waiting.
     */
    async nearest(id: string, texts: readonly string[], question: string, ms: number): Promise<number[] | undefined> {
        if (this.#closed || this.#isPaused() || texts.length === 0) return undefined;
        const episode = this.#episode(id, texts);
        if (ms <= 0) {
            this.#start(episode);
            return undefined;
        }
        let release = (): void => {};
        let timer: NodeJS.Timeout | undefined;
        let isDropped = false;
        let drop = (): void => {};
        const dropped = new Promise<undefined>(resolve => {
            drop = () => {
                isDropped = true;
                resolve(undefined);
            };
        });
        const settled = new Promise<void>(resolve => {
            release = () => {
                if (!isReady(episode)) drop();
                resolve();
            };
            timer = setTimeout(resolve, ms);
        });
        episode.waiting.add(release);
        try {
            this.#start(episode);
            const timeoutMs = isReady(episode) ? Math.min(ms, QUESTION_TIMEOUT_MS) : ms;
            const asked = await Promise.race([this.#question(question, timeoutMs, () => isDropped), dropped]);
            if (asked === undefined) return undefined;
            if (!isReady(episode)) await settled;
            if (!isReady(episode)) return undefined;
            if (episode.vectors.some(vector => vector !== undefined && vector.length !== asked.length)) {
                // Another model answers under the same name now, so what was prepared fits no question any more.
                this.#episodes.delete(id);
                return undefined;
            }
            return episode.vectors
                .flatMap((vector, at) => (vector === undefined ? [] : [{ at, score: similarity(asked, vector) }]))
                .sort((a, b) => b.score - a.score)
                .slice(0, NEAREST)
                .map(({ at }) => at);
        } finally {
            clearTimeout(timer);
            episode.waiting.delete(release);
        }
    }

    #isPaused(): boolean {
        return Date.now() < this.#pausedUntil;
    }

    /** The episode as it is kept, new when its text is not the one that was prepared. */
    #episode(id: string, texts: readonly string[]): Episode {
        const hash = createHash('sha256').update(JSON.stringify(texts)).digest('base64');
        let episode = this.#episodes.get(id);
        if (episode?.hash !== hash) {
            if (episode !== undefined) this.#release(episode);
            episode = { hash, texts, vectors: [], waiting: new Set(), startedAt: Date.now() };
        }
        this.#episodes.delete(id);
        this.#episodes.set(id, episode);
        if (this.#episodes.size > EPISODES_KEPT) {
            const [oldest, dropped] = [...this.#episodes][0]!;
            this.#episodes.delete(oldest);
            this.#release(dropped);
        }
        return episode;
    }

    #release(episode: Episode): void {
        for (const done of episode.waiting) done();
    }

    #start(episode: Episode): void {
        if (this.#working || this.#isPaused() || isReady(episode)) return;
        void this.#work();
    }

    /**
     * One call after another until every kept episode is ready. An episode with
     * a question waiting goes first, also in the middle of another one.
     */
    async #work(): Promise<void> {
        this.#working = true;
        while (!this.#closed) {
            const open = [...this.#episodes].filter(([, episode]) => !isReady(episode));
            const [id, episode] = open.find(([, { waiting }]) => waiting.size > 0) ?? open[0] ?? [];
            if (id === undefined || episode === undefined) break;
            const at = episode.vectors.length;
            try {
                episode.vectors.push(...(await this.#passages(episode.texts.slice(at, at + TEXTS_PER_CALL), at === 0)));
            } catch (err) {
                this.#pause(err, 'passages');
                for (const each of this.#episodes.values()) this.#release(each);
                // To the end, so that one the model always fails on cannot hold up the others.
                if (this.#episodes.get(id) === episode) {
                    this.#episodes.delete(id);
                    this.#episodes.set(id, episode);
                }
                break;
            }
            if (!isReady(episode)) continue;
            this.#release(episode);
            logger.info(
                {
                    service: this.#id,
                    passages: episode.texts.length,
                    leftOut: episode.vectors.filter(v => v === undefined).length,
                    ms: Date.now() - episode.startedAt
                },
                'podcast episode ready for search by meaning'
            );
        }
        this.#working = false;
    }

    /**
     * The vectors of one call's passages. One text that is too long fails the
     * whole call, so a refused call is halved until only that text is left out.
     * When nothing at all is taken, it is not about the length.
     */
    async #passages(texts: readonly string[], first: boolean): Promise<(Vector | undefined)[]> {
        const vectors = await this.#halving(texts.map(text => `${this.#config.passage_prefix ?? ''}${text}`));
        if ((first || texts.length > 1) && vectors.every(v => v === undefined)) {
            throw new ServiceError('UpstreamError', this.#id, 'every text was refused', { status: 400 });
        }
        return vectors;
    }

    async #halving(texts: readonly string[]): Promise<(Vector | undefined)[]> {
        try {
            return await this.#embed(texts, PASSAGES_TIMEOUT_MS);
        } catch (err) {
            if (!isRefusedText(err)) throw err;
            if (texts.length === 1) return [undefined];
            const half = Math.ceil(texts.length / 2);
            return [...(await this.#halving(texts.slice(0, half))), ...(await this.#halving(texts.slice(half)))];
        }
    }

    async #question(question: string, timeoutMs: number, isDropped: () => boolean): Promise<Vector | undefined> {
        try {
            return (await this.#embed([`${this.#config.query_prefix ?? ''}${question}`], timeoutMs))[0];
        } catch (err) {
            const outOfTime = timeoutMs < QUESTION_TIMEOUT_MS && err instanceof ServiceError && err.kind === 'Timeout';
            if (!isDropped() && !outOfTime) this.#pause(err, 'question');
            return undefined;
        }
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

    #pause(err: unknown, during: 'question' | 'passages'): void {
        this.#pausedUntil = Date.now() + PAUSE_MS;
        const { kind, status } = err instanceof ServiceError ? err : { kind: 'internal', status: undefined };
        logger.warn({ service: this.#id, during, kind, status }, 'the embedding service failed; podcasts are searched by words only for a minute');
    }
}
