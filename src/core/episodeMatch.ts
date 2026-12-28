import { normaliseTitle, searchText } from './titleMatch.ts';

/**
 * Which episode of a show someone means by a number, by title words or by
 * "latest", and whether that is certain. An episode is downloaded and
 * transcribed on the strength of this, so `certain` is only true when nothing
 * was guessed; everything else is a list to ask about.
 */
type EpisodeMatch<T> = { certain: boolean; reason: string; episodes: T[] };

const LATEST = /^(?:the )?(?:latest|newest|most recent|last)(?: (?:episode|one))?$/;
/** "37", "#37", "episode 37", "Folge Nr. 37". */
const NUMBER = /^(?:(?:the|episode|folge|ep|no|nr|number|nummer|#)[\s.:]*)*0*(\d{1,6})$/;
const NO_MATCH_SHOWN = 5;
/** "S02E05", "Season 2", "Staffel 2", "Series 2": the number may count within that season only. */
const SEASON = /(?<![\p{L}\p{N}])(?:s\d+(?=(?:e(?:p(?:isode)?)?)?(?!\p{L}))|(?:season|staffel|(?:mini)?series)(?!\p{L}))/iu;

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The number on its own, so 37 is found in neither 137, 370, 3.37 nor 37.5. */
const whole = (n: string): string => `0*${escapeRegExp(n)}(?!\\d|[.,:]\\d)`;
const carries = (n: string): RegExp => new RegExp(`(?<!\\d)(?<!\\d[.,:])${whole(n)}`);
/**
 * The number as the episode's own: at the start of the title, bare or after
 * `#`, `Episode`, `Ep`, `E` or `Folge`, with a separator or nothing behind it.
 * The show's name before all that does not count.
 * Anywhere else it can be read as something else, so it is asked about.
 */
const numbered = (n: string): RegExp =>
    new RegExp(
        `^[^\\p{L}\\p{N}]*(?:(?:#|(?:(?:s\\d+\\s*)?(?:e|ep|episode)|folge)(?!\\p{L}))[\\s.:#]*)?${whole(n)}\\s*(?:$|[:|)\\]]|[\\-\\u2013\\u2014](?!\\S))`,
        'iu'
    );

/** `text` behind the show's name, as in "Radio Show 1038", or `text` as it is. */
function behindName(text: string, show: string): string {
    const name = show.trim().normalize('NFC');
    const said = text.normalize('NFC');
    // Something has to part the two, or the 19 of "COVID-19" would count.
    const found = name === '' ? null : new RegExp(`^\\s*${escapeRegExp(name)}(?=[\\s#:|,])[\\s:|,]*`, 'iu').exec(said);
    return found === null ? text : said.slice(found[0].length);
}

/** `title` without the show's name before it, or set off behind it: a "Season" in the name is not this episode's season. */
function apartFromName(title: string, show: string): string {
    const said = behindName(title, show).normalize('NFC');
    const name = show.trim().normalize('NFC');
    return name === '' ? said : said.replace(new RegExp(`(?:\\||\\s[\\-\\u2013\\u2014]\\s|\\()\\s*${escapeRegExp(name)}\\s*\\)?\\s*$`, 'iu'), '');
}

const wordsOf = (text: string): string[] => text.split(' ').filter(w => w !== '');

/**
 * `episodes` newest first, as the answer is too; one without a `date` has no
 * known place in that order, though `publishedBy` (ms) may bound it. With
 * `complete` false some are missing, so only the newest can be certain.
 */
export function matchEpisodes<T extends { title: string; date?: string | undefined; publishedBy?: number | undefined }>(
    episodes: readonly T[],
    asked: string,
    { show = '', complete = true }: { show?: string; complete?: boolean } = {}
): EpisodeMatch<T> {
    const wanted = asked.trim().toLowerCase().replace(/\s+/g, ' ');
    if (LATEST.test(wanted)) return newest(episodes, complete);

    const found = matchNamed(episodes, asked, wanted, show);
    return !complete && found.certain
        ? { ...found, certain: false, reason: 'Not every episode of the show could be read, so another one may match too.' }
        : found;
}

function newest<T extends { date?: string | undefined; publishedBy?: number | undefined }>(episodes: readonly T[], complete: boolean): EpisodeMatch<T> {
    if (episodes.length === 0) return { certain: false, reason: 'The show has no episodes yet.', episodes: [] };
    const dated = episodes.find(e => e.date !== undefined);
    const since = dated?.date === undefined ? Number.NaN : Date.parse(dated.date);
    // Among episodes that were not read there may be more without a date, of which nothing is known.
    const doubtful = episodes.filter(e => e.date === undefined && !(complete && e.publishedBy !== undefined && e.publishedBy < since));
    if (doubtful.length === 0 || episodes.length === 1) {
        return { certain: true, reason: 'The newest episode of the show.', episodes: [dated ?? episodes[0]!] };
    }
    return {
        certain: false,
        reason:
            dated === undefined
                ? 'No episode of this show has a readable date, so which one is the newest is not known. These are some of its episodes.'
                : `The first one listed is the newest with a date. ${doubtful.length === 1 ? '1 episode has' : `${doubtful.length} episodes have`} no readable date and may be newer.`,
        episodes: [...(dated === undefined ? [] : [dated]), ...doubtful].slice(0, NO_MATCH_SHOWN)
    };
}

function matchNamed<T extends { title: string; date?: string | undefined }>(episodes: readonly T[], asked: string, wanted: string, show: string): EpisodeMatch<T> {
    const query = normaliseTitle(asked);
    // "Radio Show 1038" asks for number 1038, unless a title says just that.
    const number =
        NUMBER.exec(wanted)?.[1] ??
        (episodes.some(e => normaliseTitle(e.title) === query) ? undefined : NUMBER.exec(behindName(wanted, show.toLowerCase()))?.[1]);
    if (number !== undefined) {
        const n = String(Number(number));
        const having = episodes.filter(e => carries(n).test(e.title));
        const own = having.filter(e => numbered(n).test(behindName(e.title, show)));
        const seasonal = having.length === 1 && own.length === 1 && SEASON.test(apartFromName(having[0]!.title, show));
        if (seasonal) {
            return { certain: false, reason: `The title with ${n} names a season, and episode ${n} of another season may be meant.`, episodes: having };
        }
        if (having.length === 1 && own.length === 1) {
            return { certain: true, reason: `The only episode numbered ${n}.`, episodes: having };
        }
        if (having.length > 0) {
            const rest = having.filter(e => !own.includes(e));
            return {
                certain: false,
                reason:
                    having.length === 1
                        ? `One title contains ${n}, but not clearly as its episode number.`
                        : `${having.length} titles contain ${n}.`,
                episodes: [...own, ...rest]
            };
        }
        return nothing(episodes, `No title carries the number ${n}.`);
    }

    const words = wordsOf(query);
    if (words.length === 0) return nothing(episodes, 'That names no episode.');
    const same = episodes.filter(e => normaliseTitle(e.title) === query);
    if (same.length === 1) return { certain: true, reason: 'The title is exactly the one asked for.', episodes: same };
    if (same.length > 1) return { certain: false, reason: `${same.length} episodes have exactly this title.`, episodes: same };
    // Joined words count both as one and apart: "U.S.-China" is found as "uschina" and as "us china".
    const spellings = [words, wordsOf(normaliseTitle(searchText(asked)))];
    const loose = episodes.filter(e => {
        const title = new Set([...wordsOf(normaliseTitle(e.title)), ...wordsOf(searchText(e.title))]);
        return spellings.some(spelling => spelling.every(w => title.has(w)));
    });
    if (loose.length === 0) return nothing(episodes, 'No title contains all of these words.');
    return {
        certain: false,
        reason: loose.length === 1 ? 'One title contains these words, but it is not the whole title.' : `${loose.length} titles contain these words.`,
        episodes: loose
    };
}

const nothing = <T extends { date?: string | undefined }>(episodes: readonly T[], why: string): EpisodeMatch<T> => ({
    certain: false,
    reason: `${why} These are ${episodes.some(e => e.date === undefined) ? 'some of its' : 'the newest'} episodes instead.`,
    episodes: episodes.slice(0, NO_MATCH_SHOWN)
});
