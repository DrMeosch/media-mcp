import { describe, expect, it } from 'vitest';
import { matchEpisodes } from '../src/core/episodeMatch.ts';

const titles = (...names: string[]) => names.map(title => ({ title, date: '2026-01-01' }));
const match = (names: string[], asked: string) => {
    const { certain, episodes } = matchEpisodes(titles(...names), asked);
    return { certain, titles: episodes.map(e => e.title) };
};

describe('matchEpisodes', () => {
    it('takes a number as a whole number', () => {
        const show = ['#370 - Later', '#137 - Before', '#37 - The one', '3.37 percent'];
        for (const asked of ['37', '#37', 'episode 37', 'Folge 37', '037', 'number 37']) {
            expect(match(show, asked), asked).toEqual({ certain: true, titles: ['#37 - The one'] });
        }
    });

    it.each(['37: Colon', '37 | Bar', '#037', 'Episode 37 - Words', 'Ep. 37: Words', 'Folge 37: Worte'])('knows the episode number in %s', title => {
        expect(match([title, 'Another'], '37')).toEqual({ certain: true, titles: [title] });
    });

    it('is not certain when a second title has the number, and lists the numbered one first', () => {
        expect(match(['#90 - 37 ways to count', '#37 - The one'], '37')).toEqual({ certain: false, titles: ['#37 - The one', '#90 - 37 ways to count'] });
    });

    it('is not certain when the number is only some number in the title', () => {
        expect(match(['37 ways to count', 'Another'], '37')).toEqual({ certain: false, titles: ['37 ways to count'] });
    });

    it.each([
        ['10-Minute Meditation', '10'],
        ['9-11 Revisited', '9'],
        ['Inside Number 10', '10'],
        ['The #1 mistake', '1'],
        ['House of the Dragon Episode 5 Recap', '5'],
        ['#120 - Star Wars: Episode 4', '4'],
        ['No. 10 Downing Street', '10'],
        ['Number 1 Hits', '1'],
        ['Why We Are #1', '1'],
        ['24. Dezember in Wien', '24'],
        ['Nr. 37 Worte', '37']
    ])('does not take the number in %s for an episode number', (title, asked) => {
        expect(match([title, 'Another'], asked)).toEqual({ certain: false, titles: [title] });
    });

    it('is certain about words only when they are the whole title', () => {
        const show = ['The Long Winter', 'A Long Winter in Rome'];
        expect(match(show, 'the long winter')).toEqual({ certain: true, titles: ['The Long Winter'] });
        expect(match(show, 'winter rome')).toEqual({ certain: false, titles: ['A Long Winter in Rome'] });
        expect(match(show, 'winter')).toEqual({ certain: false, titles: show });
        expect(match(['Rerun', 'Rerun'], 'rerun')).toEqual({ certain: false, titles: ['Rerun', 'Rerun'] });
    });

    it('is not certain about a number that belongs to a season', () => {
        for (const title of [
            'S02E05',
            'S01E05 - Words',
            's2 ep 5: Words',
            'S2 Ep. 5: Words',
            'S2 Ep.5',
            'S2 Episode #5',
            'S02E.05',
            '5: Words (S2)',
            '5 - Words (Season 2)',
            'Episode 5 - S02',
            'Episode 5 | Staffel 2',
            'Episode 5 | Season: 2',
            '#5 - Season Two',
            '5 - Second season',
            'Ep 5 - 2. Staffel',
            'Episode 5 - Series 2',
            '5: Words (Series: II)',
            '#5 - Series Two',
            '5 - Second series',
            'Ep 5 - 2nd Series',
            'Episode 5 - Series No. 2',
            'Episode 5 - Series Number 2',
            'Episode 5 - Series Eleven',
            'Episode 5 - Eleventh Series',
            '5: A series of mistakes',
            'Episode 5 - The series finale',
            'Episode 5: Miniseries 2'
        ]) {
            expect(match([title, 'Another'], '5'), title).toEqual({ certain: false, titles: [title] });
        }
        expect(match(['S02E05', 'Another'], 's02e05')).toEqual({ certain: true, titles: ['S02E05'] });
    });

    it.each([
        ['The U.S.-China trade war', 'china trade war'],
        ['The U.S.-China trade war', 'US China war'],
        ['Wait...what happened', 'wait what'],
        ['Wait… what/why', 'what why'],
        ['China trade war', 'china-trade war'],
        ['US China trade war explained', 'the US-China trade war'],
        ['Spider-Man returns', 'spiderman']
    ])('finds %s by the words %s', (title, asked) => {
        expect(match([title, 'Another'], asked)).toEqual({ certain: false, titles: [title] });
    });

    it('is certain of nothing but the latest when not every episode was read', () => {
        const show = titles('#37 - The one', 'Winter');
        expect(matchEpisodes(show, '37', { complete: false }).certain).toBe(false);
        expect(matchEpisodes(show, 'winter', { complete: false }).certain).toBe(false);
        expect(matchEpisodes(show, 'latest', { complete: false }).certain).toBe(true);
    });

    it('takes the first one as the latest', () => {
        for (const asked of ['latest', 'Latest', 'the latest episode', 'newest']) expect(match(['New', 'Old'], asked)).toEqual({ certain: true, titles: ['New'] });
        expect(match([], 'latest')).toEqual({ certain: false, titles: [] });
    });

    it('offers the newest ones when nothing matches, and never as certain', () => {
        const show = Array.from({ length: 9 }, (_, i) => `#${9 - i} - Words`);
        expect(match(show, '42')).toEqual({ certain: false, titles: show.slice(0, 5) });
        expect(match(show, 'nothing like it').certain).toBe(false);
        expect(match(show, '?!').certain).toBe(false);
    });

    const inShow = (show: string, names: string[], asked: string) => {
        const { certain, episodes } = matchEpisodes(titles(...names), asked, { show });
        return { certain, titles: episodes.map(e => e.title) };
    };

    it.each([
        ['Радио-Т', 'Радио-Т 1038', '1038'],
        ['Радио-Т', 'Радио-Т 1038', 'Радио-Т 1038'],
        ['Радио-Т', 'радио-т #1038 - Words', 'episode 1038'],
        ['The Show', 'The Show, Episode 1038: Words', 'the show 1038'],
        ['Studio 54', 'Studio 54 1038', '1038']
    ])('knows the number behind the name of %s in %s', (show, title, asked) => {
        expect(inShow(show, [title, 'Another'], asked)).toEqual({ certain: true, titles: [title] });
    });

    it.each([
        ['Studio 54', 'Studio 54', '54'],
        ['Studio 54', 'Studio 54 revisited', '54'],
        ['COVID', 'COVID-19', '19'],
        ['Radio', 'Radiohead 5', '5'],
        ['The Show', 'The Show looks at 1984', '1984'],
        ['The Show', 'Other Show 7', '7']
    ])('takes no number of its own from %s: %s', (show, title, asked) => {
        expect(inShow(show, [title, 'Another'], asked)).toEqual({ certain: false, titles: [title] });
    });

    it.each([
        ['Season Pass', 'Season Pass 5 - Words', '5'],
        ['Season Pass', 'Season Pass, Episode 5', 'Season Pass 5'],
        ['The Series', '#5 - Words | The Series', '5'],
        ['The Series', 'Episode 5: Words - The Series', '5'],
        ['Staffel Eins', '5 - Words (Staffel Eins)', '5']
    ])('does not read a season in the name of %s: %s', (show, title, asked) => {
        expect(inShow(show, [title, 'Another'], asked)).toEqual({ certain: true, titles: [title] });
    });

    it.each([
        ['Season Pass', 'Season Pass S02E05', '5'],
        ['Season Pass', 'Season Pass, Season 2, Episode 5', '5'],
        ['Season Pass', 'Season Pass - Season 2: 5', '5'],
        ['Season Pass', '5 - Season Pass finale of season 2', '5'],
        ['The Series', '5 - The series finale', '5']
    ])('still asks about a season beside the name of %s: %s', (show, title, asked) => {
        expect(inShow(show, [title, 'Another'], asked)).toEqual({ certain: false, titles: [title] });
    });

    it('is not certain of the latest while an episode has no date', () => {
        const show = [{ title: 'Dated', date: '2026-01-01' }, { title: 'Older', date: '2025-01-01' }, { title: 'Unread' }];
        const found = matchEpisodes(show, 'latest');
        expect(found.certain).toBe(false);
        expect(found.episodes.map(e => e.title)).toEqual(['Dated', 'Unread']);
        expect(matchEpisodes([{ title: 'A' }, { title: 'B' }], 'latest').reason).toContain('not known');
        expect(matchEpisodes([{ title: 'Only' }], 'latest').certain).toBe(true);
        expect(matchEpisodes(show, '42').reason).toContain('some of its episodes');
    });

    it('is certain of the latest when every undated episode was there before it came out', () => {
        const published = Date.parse('2026-01-01');
        const old = Array.from({ length: 40 }, (_, i) => ({ title: `Old ${i}`, publishedBy: published - 1 }));
        const show = [{ title: 'New', date: '2026-01-01' }, { title: 'Before', date: '2025-01-01' }, ...old];
        const found = matchEpisodes(show, 'latest');
        expect(found.certain).toBe(true);
        expect(found.episodes.map(e => e.title)).toEqual(['New']);
        // An undated one sorted above the newest dated one is not taken for it.
        expect(matchEpisodes([old[0]!, ...show], 'latest').episodes.map(e => e.title)).toEqual(['New']);
        expect(matchEpisodes(show, 'latest', { complete: false }).certain).toBe(false);
        const later = matchEpisodes([...show, { title: 'Later', publishedBy: published + 1 }], 'latest');
        expect(later.certain).toBe(false);
        expect(later.episodes.map(e => e.title)).toEqual(['New', 'Later']);
    });
});
