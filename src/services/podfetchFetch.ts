import { ServiceError } from '../core/errors.ts';
import { logger } from '../core/logger.ts';

/**
 * What stands between an episode and its transcript, and the work that closes
 * the gap. PodFetch downloads and transcribes on its own once asked, but it
 * asks for nothing by itself, gives up on a busy speech service after three
 * quick tries and says nothing about a download that failed. A `FetchRun`
 * watches one episode and takes the next step.
 *
 * A run lives in memory only. What an episode's state is comes from PodFetch
 * every time, so a restart loses the watching, never the result: asking again
 * picks the work up where PodFetch left it.
 */

type EpisodeState = 'not_fetched' | 'downloaded' | 'queued' | 'transcribing' | 'ready' | 'failed' | 'refused';
type EpisodeReason = 'busy' | 'too_long' | 'no_audio' | 'language' | 'other';
export type EpisodeStatus = {
    state: EpisodeState;
    reason?: EpisodeReason;
    /** Who the transcript is from, once there is one. */
    source?: 'feed' | 'generated';
    /** One plain sentence. Any words of the service in it are fenced. */
    message?: string;
};

/** What a run needs to know, read afresh each time. */
export type EpisodeFacts = {
    hasAudio: boolean;
    /** Changes when the file is downloaded again. */
    downloadedAt: string | undefined;
    /** The feed names a transcript that is not read in yet. */
    publisherPending: boolean;
    hasTranscript: boolean;
    job: 'none' | 'waiting' | 'running' | 'failed';
    failure: EpisodeStatus | undefined;
    /** Set when the settings do not let this episode be transcribed. */
    refusal: EpisodeStatus | undefined;
};

type FetchSteps = {
    read(): Promise<EpisodeFacts>;
    download(): Promise<void>;
    transcribe(): Promise<void>;
};

export type FetchTiming = {
    pollMs: number;
    /** PodFetch does not report a failed download, so it is one once this has passed. */
    downloadMs: number;
    publisherMs: number;
    busyRetryMs: number;
    /** Every question uploads the whole file again, so a long wait asks less often. */
    busySlowAfterMs: number;
    busySlowRetryMs: number;
    /** PodFetch may restart in the middle; the run outlives that. */
    unreachableMs: number;
    /** How long an episode waits for the speech service. Long episodes are transcribed one at a time, so a long queue is normal. */
    totalMs: number;
};

const MINUTE = 60_000;
export const FETCH_TIMING: FetchTiming = {
    pollMs: 5_000,
    downloadMs: 15 * MINUTE,
    publisherMs: 2 * MINUTE,
    busyRetryMs: 15_000,
    busySlowAfterMs: 5 * MINUTE,
    busySlowRetryMs: 2 * MINUTE,
    unreachableMs: 10 * MINUTE,
    totalMs: 6 * 60 * MINUTE
};

type Phase = 'download' | 'publisher' | 'transcribe' | 'busy';

/**
 * PodFetch cuts a request after ten minutes, and the speech service works on.
 * An address nobody answers at reads the same, so one of these is asked about
 * again and a second in a row ends the fetch: a service at work says busy.
 */
export const NO_ANSWER: EpisodeStatus = {
    state: 'failed',
    reason: 'other',
    message: 'PodFetch got no answer from the speech service: it could not be reached, or the request was cut off while it was still working.'
};

/** Nothing `fetch_episode` could still do about it. */
export const isFinal = (status: EpisodeStatus): boolean =>
    status.state === 'ready' || status.state === 'refused' || (status.state === 'failed' && status.reason === 'too_long');

export class FetchRun {
    readonly #steps: FetchSteps;
    readonly #timing: FetchTiming;
    #phase: Phase = 'download';
    #live = true;
    #ended: EpisodeStatus | undefined;

    constructor(steps: FetchSteps, timing: FetchTiming = FETCH_TIMING) {
        this.#steps = steps;
        this.#timing = timing;
    }

    get live(): boolean {
        return this.#live;
    }

    /** How it ended, where PodFetch itself cannot tell. */
    get ended(): EpisodeStatus | undefined {
        return this.#ended;
    }

    /** Where the run is, for a state PodFetch alone would describe wrongly. */
    get now(): EpisodeStatus | undefined {
        if (!this.#live) return undefined;
        switch (this.#phase) {
            case 'download':
                return { state: 'not_fetched', message: 'The episode is being downloaded.' };
            case 'publisher':
                return { state: 'downloaded', message: "Downloaded. The publisher's transcript is being read in." };
            case 'transcribe':
                return { state: 'queued', message: 'Waiting to be transcribed.' };
            case 'busy':
                return { state: 'queued', message: `The speech service is busy. It is asked again until the episode has waited ${this.#timing.totalMs / (60 * MINUTE)} hours.` };
        }
    }

    /**
     * Takes the first step before it returns, so a refusal by PodFetch reaches
     * the caller, and leaves the rest running.
     */
    async start(): Promise<void> {
        let first: EpisodeFacts;
        let asked = false;
        try {
            first = await this.#steps.read();
            if (!first.hasTranscript) {
                if (!first.hasAudio || first.failure?.reason === 'no_audio') await this.#steps.download();
                else if (!first.publisherPending && first.refusal === undefined && (first.job === 'none' || first.job === 'failed')) {
                    this.#phase = 'transcribe';
                    asked = true;
                    await this.#transcribe();
                }
            }
        } catch (err) {
            this.#live = false;
            throw err;
        }
        void this.#watch(first, asked)
            .then(ended => {
                this.#ended = ended;
            })
            .catch((err: unknown) => {
                logger.warn({ service: 'podfetch', err }, 'the podcast fetch stopped');
                this.#ended = { state: 'failed', reason: 'other', message: err instanceof ServiceError ? err.message : 'The fetch stopped on an internal error.' };
            })
            .finally(() => {
                this.#live = false;
            });
    }

    async #watch(first: EpisodeFacts, alreadyAsked: boolean): Promise<EpisodeStatus | undefined> {
        const t = this.#timing;
        /** The facts `until` was waiting for, or the last ones read once `ms` has passed. */
        const poll = async (ms: number, until: (facts: EpisodeFacts) => boolean): Promise<EpisodeFacts> => {
            const end = Date.now() + ms;
            for (;;) {
                const facts = await this.#keepTrying(() => this.#steps.read());
                if (facts.hasTranscript || until(facts) || Date.now() >= end) return facts;
                await sleep(t.pollMs);
            }
        };

        const again = first.hasAudio && first.failure?.reason === 'no_audio';
        const arrived = (f: EpisodeFacts): boolean => f.hasAudio && (!again || f.downloadedAt !== first.downloadedAt);
        const audio = await poll(t.downloadMs, arrived);
        if (audio.hasTranscript) return undefined;
        if (!arrived(audio)) {
            return { state: 'failed', reason: 'no_audio', message: `PodFetch had no audio file after ${Math.round(t.downloadMs / MINUTE)} minutes. The publisher may have removed it.` };
        }

        if (this.#phase === 'download') this.#phase = 'publisher';
        const settled = await poll(t.publisherMs, f => !f.publisherPending);
        if (settled.hasTranscript) return undefined;
        // Read again after the download: the length in a feed can be wrong or
        // missing, and PodFetch corrects it from the file.
        if (settled.refusal !== undefined) return settled.refusal;

        this.#phase = 'transcribe';
        const deadline = Date.now() + t.totalMs;
        let busySince: number | undefined;
        let asked = alreadyAsked;
        let unanswered = false;
        for (;;) {
            const facts = await this.#keepTrying(() => this.#steps.read());
            if (facts.hasTranscript) return undefined;
            if (facts.job === 'running') this.#phase = 'transcribe';
            if (facts.job === 'failed' && asked) {
                busySince ??= Date.now();
                const wait = Date.now() - busySince < t.busySlowAfterMs ? t.busyRetryMs : t.busySlowRetryMs;
                const silent = facts.failure === NO_ANSWER;
                if ((facts.failure?.reason !== 'busy' && (!silent || unanswered)) || Date.now() + wait >= deadline) return facts.failure;
                unanswered = silent;
                this.#phase = 'busy';
                await sleep(wait);
                // Someone may have started it on PodFetch's own page meanwhile.
                const latest = await this.#keepTrying(() => this.#steps.read());
                if (latest.hasTranscript) return undefined;
                if (latest.job === 'failed') await this.#keepTrying(() => this.#transcribe());
            } else if (facts.job === 'failed' || facts.job === 'none') {
                await this.#keepTrying(() => this.#transcribe());
            }
            asked = true;
            if (Date.now() >= deadline) {
                return { state: 'failed', reason: 'other', message: 'The transcription did not finish in time.' };
            }
            await sleep(t.pollMs);
        }
    }

    /** A job PodFetch already has is as good as a new one. */
    async #transcribe(): Promise<void> {
        try {
            await this.#steps.transcribe();
        } catch (err) {
            if (!(err instanceof ServiceError) || err.status !== 409) throw err;
        }
    }

    /** Through a restart of PodFetch. An answer with a status is an answer, so it ends the run. */
    async #keepTrying<T>(call: () => Promise<T>): Promise<T> {
        const until = Date.now() + this.#timing.unreachableMs;
        for (;;) {
            try {
                return await call();
            } catch (err) {
                if ((err instanceof ServiceError && err.status !== undefined) || Date.now() >= until) throw err;
                await sleep(this.#timing.pollMs);
            }
        }
    }
}

/** Never keeps the process alive: a run ends with it, and PodFetch keeps what it has. */
export const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms).unref());
