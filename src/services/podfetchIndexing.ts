import { logger } from '../core/logger.ts';
import type { MeaningIndex } from '../core/meaning.ts';
import { passagesOf, withoutTime } from '../core/transcript.ts';
import { PodfetchAdapter } from './podfetch.ts';
import { sleep } from './podfetchFetch.ts';
import type { ServiceAdapter } from './types.ts';

/** The rhythm in which PodFetch looks for new episodes. */
const EVERY_MS = 60 * 60_000;
/** After a run that could not finish: this long, then twice as long each time, up to the hour. */
const RETRY_MS = 60_000;
/** How soon a new or changed `embeddings` setting is noticed. */
const LOOK_MS = 5_000;
/** One failure may be the episode's, three in a row are the service's. */
const FAILURES_IN_A_ROW = 3;

type Job = { nextAt: number; retryMs: number; isRunning: boolean; failed: ReadonlySet<string> };

/**
 * Brings the index of one PodFetch up to date: drops what is gone and prepares
 * new and replaced transcripts, newest first. Each finished episode is stored
 * by itself, so a run that is interrupted goes on where it stopped.
 *
 * `current` is asked again for each episode, because a config reload replaces
 * the adapter in the middle of a run. Returns the episodes that failed, or
 * undefined when the run could not get to its end.
 */
export async function updateIndex(
    current: () => PodfetchAdapter | undefined,
    meaning: MeaningIndex,
    failedBefore: ReadonlySet<string> = new Set(),
    signal?: AbortSignal
): Promise<Set<string> | undefined> {
    const adapter = current();
    // First, because another model empties the index.
    if (adapter === undefined || (await meaning.check(true)) === undefined) return undefined;
    const before = [...meaning.states().keys()];
    const { episodes, complete } = await adapter.transcribed(0);
    if (meaning.isClosed) return undefined;
    const there = new Set(episodes.map(e => e.id));
    const gone = complete ? before.filter(id => !there.has(id)) : [];
    if (gone.length > 0) meaning.forget(gone);

    const states = meaning.states();
    const open = episodes
        .filter(e => states.get(e.id) !== e.state)
        // Compared as text, as PodFetch sorts them. What failed the last time goes last.
        .sort((a, b) => Number(failedBefore.has(a.id)) - Number(failedBefore.has(b.id)) || (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
    if (open.length > 0 || gone.length > 0) {
        logger.info({ service: adapter.id, transcripts: episodes.length, toPrepare: open.length, dropped: gone.length }, 'preparing podcast transcripts for search by meaning');
    }

    const failed = new Set<string>();
    let inARow = 0;
    for (const { id, podcast, state } of open) {
        const reader = current();
        if (reader === undefined || signal?.aborted === true) return undefined;
        let isStored = false;
        try {
            const { segments } = await reader.transcript(id);
            isStored = await meaning.add({ id, podcast, state }, passagesOf(segments).map(withoutTime));
        } catch (err) {
            logger.warn({ service: reader.id, err }, 'could not read a transcript to prepare it');
        }
        if (meaning.isClosed) return undefined;
        inARow = isStored ? 0 : inARow + 1;
        if (!isStored) failed.add(id);
        if (inARow === FAILURES_IN_A_ROW) return undefined;
        if (meaning.pausedMs > 0) await sleep(meaning.pausedMs);
    }
    if (open.length > 0) logger.info({ service: adapter.id, prepared: open.length - failed.size, failed: failed.size }, 'podcast transcripts prepared');
    return failed;
}

/**
 * Keeps the index of every PodFetch with an embedding service current: at the
 * start, when the setting appears or changes, and then every hour. Returns a
 * stop, after which nothing more is sent or stored.
 */
export function startIndexing(adapters: () => readonly ServiceAdapter[]): () => void {
    const jobs = new WeakMap<MeaningIndex, Job>();
    const controller = new AbortController();
    const indexed = (): PodfetchAdapter[] => adapters().filter((a): a is PodfetchAdapter => a instanceof PodfetchAdapter && a.meaning !== undefined);

    const run = async (meaning: MeaningIndex, job: Job): Promise<void> => {
        job.isRunning = true;
        const startedAt = Date.now();
        let failed: Set<string> | undefined;
        try {
            failed = await updateIndex(() => indexed().find(a => a.meaning === meaning), meaning, job.failed, controller.signal);
        } catch (err) {
            if (!meaning.isClosed) logger.warn({ err }, 'could not list the podcast transcripts; the index stays as it is');
        }
        if (failed?.size === 0) Object.assign(job, { failed, nextAt: startedAt + EVERY_MS, retryMs: RETRY_MS });
        else Object.assign(job, { failed: failed ?? job.failed, nextAt: Date.now() + job.retryMs, retryMs: Math.min(job.retryMs * 2, EVERY_MS) });
        job.isRunning = false;
    };
    const look = (): void => {
        for (const { meaning } of indexed()) {
            if (meaning === undefined) continue;
            const job = jobs.get(meaning) ?? { nextAt: 0, retryMs: RETRY_MS, isRunning: false, failed: new Set() };
            jobs.set(meaning, job);
            if (!job.isRunning && Date.now() >= job.nextAt) void run(meaning, job);
        }
    };
    const timer = setInterval(look, LOOK_MS);
    timer.unref();
    look();

    return () => {
        clearInterval(timer);
        controller.abort();
        for (const { meaning } of indexed()) meaning?.close();
    };
}
