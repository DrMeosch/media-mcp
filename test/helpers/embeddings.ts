import { readFileSync } from 'node:fs';
import { json } from './podfetch.ts';

/**
 * A stand-in for an embedding service. Its answers are the recorded one with
 * the numbers replaced: a text points in the direction of its subject, so a
 * question lands next to the passages about the same thing, whatever words and
 * language either of them uses.
 */

type Answer = { data: { embedding: number[]; index: number }[] };
const RECORDED = JSON.parse(readFileSync(new URL('../fixtures/podfetch/embeddings.json', import.meta.url), 'utf8')) as Answer;

const SUBJECTS = [/submarine|under water|u-boot/i, /bread|bakery/i, /harbour/i];
const vectorFor = (text: string): number[] => [...SUBJECTS.map(s => (s.test(text) ? 3 : 0)), 0.5 + (text.length % 7) / 100];

export const EMBEDDINGS = { url: 'http://embeddings:8080/v1', model: 'some-model', api_key: 'embeddings-key' };

export const isCheck = (text: string): boolean => text.endsWith('before he lit the lamp.');

export class FakeEmbeddings {
    /** The texts of each call, in order. */
    readonly calls: string[][] = [];
    readonly keys: (string | null)[] = [];
    /** What the model makes of a text. Replaced, it is another model. */
    vectorOf: (text: string) => number[] = vectorFor;
    /** Set to answer something else, or to wait first. Undefined answers normally. */
    before: (texts: string[]) => Response | undefined | Promise<Response | undefined> = () => undefined;

    /** What was sent, without the fixed sentence that checks the model. */
    get texts(): string[] {
        return this.calls.flat().filter(text => !isCheck(text));
    }

    answer(texts: readonly string[]): Answer {
        return { ...RECORDED, data: texts.map((text, index) => ({ ...RECORDED.data[0]!, index, embedding: this.vectorOf(text) })) };
    }

    readonly fetch: typeof fetch = (async (_input: unknown, init?: RequestInit) => {
        const { input } = JSON.parse(String(init?.body)) as { input: string[] };
        this.calls.push(input);
        this.keys.push(new Headers(init?.headers).get('authorization'));
        const signal = init?.signal;
        const aborted = new Promise<never>((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason as Error)));
        return (await Promise.race([this.before(input), aborted])) ?? json(this.answer(input));
    }) as unknown as typeof fetch;
}
