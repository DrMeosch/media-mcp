import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FetchRun, type EpisodeFacts } from '../src/services/podfetchFetch.ts';

const MINUTE = 60_000;
const BUSY = { state: 'failed', reason: 'busy', message: 'The speech service was busy.' } as const;

/**
 * One speech service with one slot, asked through PodFetch: a job that meets it
 * busy fails, also the one that started the work and gave up on the answer
 * after ten minutes. The work goes on, and its text is kept for the next ask.
 */
function speechService() {
    let freeAt = 0;
    const doneAt = new Map<string, number>();
    const asks: number[] = [];
    const episode = (name: string, minutes: number) => {
        let job: EpisodeFacts['job'] = 'none';
        let failsAt = 0;
        let ready = false;
        const run = new FetchRun({
            read: async () => {
                if (job === 'running' && Date.now() >= failsAt) job = 'failed';
                return { hasAudio: true, downloadedAt: undefined, publisherPending: false, hasTranscript: ready, job, failure: job === 'failed' ? BUSY : undefined, refusal: undefined };
            },
            download: async () => undefined,
            transcribe: async () => {
                asks.push(Date.now());
                const done = doneAt.get(name);
                if (done !== undefined && Date.now() >= done) ready = true;
                else if (done === undefined && Date.now() >= freeAt) {
                    freeAt = Date.now() + minutes * MINUTE;
                    doneAt.set(name, freeAt);
                    job = 'running';
                    failsAt = Date.now() + Math.min(minutes, 10) * MINUTE;
                } else job = 'failed';
            }
        });
        return { run, ready: () => ready };
    };
    return { asks, episode };
}

describe('a fetch and a busy speech service', () => {
    beforeEach(() => void vi.useFakeTimers({ now: 0 }));
    afterEach(() => void vi.useRealTimers());

    it('gets the text of a job that takes far longer than 41 minutes', async () => {
        const service = speechService();
        const long = service.episode('long', 61);
        await long.run.start();
        await vi.advanceTimersByTimeAsync(64 * MINUTE);
        expect(long.ready()).toBe(true);
        // 20 in the five minutes after the first refusal, then one every 2 minutes.
        expect(service.asks.length).toBeLessThan(50);
    });

    it('gets the text of an episode that waits behind another', async () => {
        const service = speechService();
        const first = service.episode('first', 41);
        const second = service.episode('second', 32);
        await first.run.start();
        await second.run.start();
        await vi.advanceTimersByTimeAsync(80 * MINUTE);
        expect([first.ready(), second.ready()]).toEqual([true, true]);
    });

    it('gives up as busy after 6 hours, not before', async () => {
        const service = speechService();
        await service.episode('other', 7 * 60).run.start();
        const waiting = service.episode('waiting', 1);
        await waiting.run.start();
        await vi.advanceTimersByTimeAsync(357 * MINUTE);
        expect(waiting.run.live).toBe(true);
        await vi.advanceTimersByTimeAsync(4 * MINUTE);
        expect(waiting.run.ended).toEqual(BUSY);
    });
});
