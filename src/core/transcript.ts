import { stripDangerous } from './fence.ts';
import { needle, searchText, wholeNeedle } from './titleMatch.ts';

/** One line of a transcript as a service stores it. Times are milliseconds. */
export type TranscriptSegment = { startMs?: number; speaker?: string; text: string };

/** Characters of one page of `get_transcript`, times and speakers included. Two hours of talk are about three pages. */
export const PAGE_CHARS = 40_000;
/** A passage is closed once it is this long, so a time mark comes every few sentences. */
const PASSAGE_CHARS = 280;
const PASSAGE_MAX_CHARS = 1000;
/** Raise it when `passagesOf` cuts or words passages differently: what was prepared for a search by meaning is then made again. */
export const PASSAGE_RULE = 1;
const SPEAKER_MAX_CHARS = 80;

export function timeMark(ms: number): string {
    const s = Math.max(0, Math.floor(ms / 1000));
    const two = (n: number): string => String(n).padStart(2, '0');
    return `${Math.floor(s / 3600)}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}`;
}

/** `text` in pieces of at most `max` characters, cut at a space where there is one. */
function pieces(text: string, max: number): string[] {
    const out: string[] = [];
    let rest = text;
    while (rest.length > max) {
        const space = rest.lastIndexOf(' ', max);
        let at = space > 0 ? space : max;
        const last = rest.charCodeAt(at - 1);
        if (last >= 0xd800 && last <= 0xdbff) at -= 1;
        out.push(rest.slice(0, at));
        rest = rest.slice(at).trimStart();
    }
    if (rest !== '') out.push(rest);
    return out;
}

/**
 * The transcript as time-marked lines: `[0:12:40] Ada: ...`. A speech service
 * returns a segment every few seconds, so short ones are joined, never across a
 * change of speaker. Angle brackets are escaped here, before anything is
 * measured, so a page has its size after escaping as well.
 */
export function passagesOf(segments: readonly TranscriptSegment[]): string[] {
    const clean = (value: string): string =>
        stripDangerous(value).replace(/\s+/g, ' ').trim().replaceAll('<', '\\u003c').replaceAll('>', '\\u003e');
    const open: { startMs?: number; speaker: string; text: string }[] = [];
    for (const segment of segments) {
        const text = clean(segment.text);
        if (text === '') continue;
        const speaker = clean(segment.speaker ?? '').slice(0, SPEAKER_MAX_CHARS);
        const last = open.at(-1);
        if (last !== undefined && last.speaker === speaker && last.text.length < PASSAGE_CHARS) last.text += ` ${text}`;
        else open.push({ ...(segment.startMs === undefined ? {} : { startMs: segment.startMs }), speaker, text });
    }
    return open.flatMap(({ startMs, speaker, text }) => {
        const head = `${startMs === undefined ? '' : `[${timeMark(startMs)}] `}${speaker === '' ? '' : `${speaker}: `}`;
        return pieces(text, PASSAGE_MAX_CHARS).map(piece => head + piece);
    });
}

const TIME = /^\[(\d+:\d\d:\d\d)\] /;
export const withoutTime = (passage: string): string => passage.replace(TIME, '');
export const timeOf = (passage: string): string | undefined => TIME.exec(passage)?.[1];
const spoken = (passage: string): string => searchText(withoutTime(passage));

/**
 * The passages a search in the transcript returns. The phrase first, also where
 * it runs from one passage into the next; without a hit, the passages that hold
 * every word. `nearest` are the positions of passages to return as well.
 */
export function findPassages(passages: readonly string[], query: string, nearest: readonly number[] = []): string[] {
    const hits = wordHits(passages, query);
    for (const i of nearest) hits.add(i);
    return passages.filter((_, i) => hits.has(i));
}

/** The positions of the passages that say `query`. */
export function wordHits(passages: readonly string[], query: string): Set<number> {
    const hits = new Set<number>();
    const phrase = searchText(query).trim();
    if (phrase === '') return hits;
    const wanted = needle(phrase);
    const texts = passages.map(spoken);
    texts.forEach((text, i) => {
        const next = texts[i + 1];
        if (text.includes(wanted)) hits.add(i);
        else if (next !== undefined && !next.includes(wanted)) {
            // A script without spaces runs on into the next passage without one.
            const rest = wanted === phrase ? next.trimStart() : next;
            if (`${text.trimEnd()}${rest}`.includes(wanted)) hits.add(i).add(i + 1);
        }
    });
    if (hits.size === 0) {
        const words = phrase.split(' ').map(wholeNeedle);
        texts.forEach((text, i) => {
            if (words.every(w => text.includes(w))) hits.add(i);
        });
    }
    return hits;
}

type TranscriptPage = { text: string; offset: number; returned: number; total: number; nextOffset?: number };

/** As many whole passages from `offset` as fit in one page. */
export function pageOf(passages: readonly string[], offset: number, maxChars: number = PAGE_CHARS): TranscriptPage {
    const lines: string[] = [];
    let size = 0;
    for (const passage of passages.slice(offset)) {
        const cost = passage.length + 1;
        if (lines.length > 0 && size + cost > maxChars) break;
        lines.push(passage);
        size += cost;
    }
    const end = offset + lines.length;
    return {
        text: lines.join('\n'),
        offset,
        returned: lines.length,
        total: passages.length,
        ...(end < passages.length ? { nextOffset: end } : {})
    };
}
