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

type Job = { nextAt: number; retryMs: number; isRunning: boolean; failed: Set<string> };

/**
 * Brings the index of one PodFetch up to date: drops what is gone and prepares
 * new and replaced transcripts, newest first. Each finished episode is stored
 * by itself, so a run that is interrupted goes on where it stopped. After an
 * hour a run ends between two episodes, so that the next one lists them again.
 *
 * `current` is asked again for each episode, because a config reload replaces
 * the adapter in the middle of a run. `failed` holds the episodes that failed,
 * the longest ago first, and is brought up to date however the run ends.
 * Returns 'done' when nothing is left to do, 'due' when the hour ended the run,
 * and 'retry' after a failure.
 */
export async function updateIndex(
    current: () => PodfetchAdapter | undefined,
    meaning: MeaningIndex,
    failed: Set<string>,
    signal?: AbortSignal
): Promise<'done' | 'due' | 'retry'> {
    const startedAt = Date.now();
    const adapter = current();
    // First, because another model empties the index.
    if (adapter === undefined || (await meaning.check(true)) === undefined) return 'retry';
    const before = [...meaning.states().keys()];
    const { episodes, complete } = await adapter.transcribed(0);
    if (meaning.isClosed) return 'retry';
    const there = new Set(episodes.map(e => e.id));
    const gone = complete ? before.filter(id => !there.has(id)) : [];
    if (gone.length > 0) meaning.forget(gone);

    const states = meaning.states();
    const failedBefore = [...failed];
    const open = episodes
        .filter(e => states.get(e.id) !== e.state)
        // What failed goes last, in turn. Dates are compared as text, as PodFetch sorts them.
        .sort((a, b) => failedBefore.indexOf(a.id) - failedBefore.indexOf(b.id) || (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
    if (open.length > 0 || gone.length > 0) {
        logger.info({ service: adapter.id, transcripts: episodes.length, toPrepare: open.length, dropped: gone.length }, 'preparing podcast transcripts for search by meaning');
    }

    let prepared = 0;
    let failures = 0;
    let inARow = 0;
    for (const { id, podcast, state } of open) {
        if (Date.now() - startedAt >= EVERY_MS) break;
        const reader = current();
        if (reader === undefined || signal?.aborted === true) return 'retry';
        let isStored = false;
        try {
            const { segments } = await reader.transcript(id);
            isStored = await meaning.add({ id, podcast, state }, passagesOf(segments).map(withoutTime));
        } catch (err) {
            logger.warn({ service: reader.id, err }, 'could not read a transcript to prepare it');
        }
        if (meaning.isClosed) return 'retry';
        // Added anew, so that it goes behind those that failed before it.
        failed.delete(id);
        if (isStored) {
            prepared += 1;
            inARow = 0;
        } else {
            failed.add(id);
            failures += 1;
            inARow += 1;
            if (inARow === FAILURES_IN_A_ROW) return 'retry';
        }
        if (meaning.pausedMs > 0) await sleep(meaning.pausedMs);
    }
    if (open.length > 0) logger.info({ service: adapter.id, prepared, failed: failures }, 'podcast transcripts prepared');
    if (prepared + failures < open.length) return 'due';
    if (failures > 0) return 'retry';
    failed.clear();
    return 'done';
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
        let end: 'done' | 'due' | 'retry' = 'retry';
        try {
            end = await updateIndex(() => indexed().find(a => a.meaning === meaning), meaning, job.failed, controller.signal);
        } catch (err) {
            if (!meaning.isClosed) logger.warn({ err }, 'could not list the podcast transcripts; the index stays as it is');
        }
        if (end === 'done') Object.assign(job, { nextAt: startedAt + EVERY_MS, retryMs: RETRY_MS });
        else if (end === 'due') job.nextAt = 0;
        else Object.assign(job, { nextAt: Date.now() + job.retryMs, retryMs: Math.min(job.retryMs * 2, EVERY_MS) });
        job.isRunning = false;
    };
    const look = (): void => {
        for (const { meaning } of indexed()) {
            if (meaning === undefined) continue;
            const job = jobs.get(meaning) ?? { nextAt: 0, retryMs: RETRY_MS, isRunning: false, failed: new Set<string>() };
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
