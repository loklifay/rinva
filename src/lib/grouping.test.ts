import { afterEach, describe, it, expect, vi } from 'vitest';
import {
    DATE_GROUPS,
    DIGITS_GROUP,
    OTHER_GROUP,
    SIZE_GROUPS,
    dateGroupIndex,
    groupLabel,
    nameGroupKey,
    sizeGroupIndex
} from './grouping';

/** Saturday, 22 August 2026; all ranges are computed from it. */
const NOW = new Date(2026, 7, 22, 12, 0, 0);
/** Monday; the week started on 17 August. */
const WEEK_START_DAY = 1;

function groupOf(year: number, month: number, day: number): string {
    const seconds = new Date(year, month, day, 12, 0, 0).getTime() / 1000;
    return DATE_GROUPS[dateGroupIndex(seconds, NOW, WEEK_START_DAY)];
}

describe('date ranges', () => {
    it('are laid out as in Explorer', () => {
        expect(groupOf(2026, 7, 22)).toBe('today');
        expect(groupOf(2026, 7, 21)).toBe('yesterday');
        expect(groupOf(2026, 7, 18)).toBe('earlierThisWeek');
        expect(groupOf(2026, 7, 14)).toBe('lastWeek');
        expect(groupOf(2026, 7, 3)).toBe('earlierThisMonth');
        expect(groupOf(2026, 6, 15)).toBe('lastMonth');
        expect(groupOf(2026, 1, 10)).toBe('earlierThisYear');
        expect(groupOf(2025, 11, 31)).toBe('longAgo');
    });

    it('a future date counts as today', () => {
        expect(groupOf(2027, 0, 1)).toBe('today');
    });

    it('the Monday of the week is already "earlier this week"', () => {
        expect(groupOf(2026, 7, 17)).toBe('earlierThisWeek');
        expect(groupOf(2026, 7, 16)).toBe('lastWeek');
    });

    describe('on a day that changes the clock', () => {
        afterEach(() => vi.unstubAllEnvs());

        it.each([
            ['spring', 2, 30],
            ['autumn', 9, 26]
        ])('yesterday stays yesterday in %s', (_season, month, day) => {
            vi.stubEnv('TZ', 'Europe/Berlin');
            const today = new Date(2026, month, day, 12);
            const seconds = new Date(2026, month, day - 1, 12).getTime() / 1000;

            expect(DATE_GROUPS[dateGroupIndex(seconds, today, WEEK_START_DAY)]).toBe('yesterday');
        });
    });
});

describe('size ranges', () => {
    it('match the Explorer boundaries', () => {
        const groupOfSize = (size: number) => SIZE_GROUPS[sizeGroupIndex(size)];

        expect(groupOfSize(0)).toBe('empty');
        expect(groupOfSize(1)).toBe('tiny');
        expect(groupOfSize(16 * 1024)).toBe('tiny');
        expect(groupOfSize(16 * 1024 + 1)).toBe('small');
        expect(groupOfSize(1024 * 1024)).toBe('small');
        expect(groupOfSize(1024 * 1024 + 1)).toBe('medium');
        expect(groupOfSize(128 * 1024 * 1024)).toBe('medium');
        expect(groupOfSize(128 * 1024 * 1024 + 1)).toBe('large');
        expect(groupOfSize(1024 ** 3)).toBe('large');
        expect(groupOfSize(1024 ** 3 + 1)).toBe('huge');
        expect(groupOfSize(4 * 1024 ** 3)).toBe('huge');
        expect(groupOfSize(4 * 1024 ** 3 + 1)).toBe('gigantic');
    });
});

describe('name groups', () => {
    it('digits collapse into one group, letters are uppercased', () => {
        expect(nameGroupKey('apple.png')).toBe('A');
        expect(nameGroupKey('Apple.png')).toBe('A');
        expect(nameGroupKey('яблоко.png')).toBe('Я');
        expect(nameGroupKey('10.png')).toBe(DIGITS_GROUP);
        expect(nameGroupKey('0001.png')).toBe(DIGITS_GROUP);
    });

    it('a name starting with neither a letter nor a digit goes to other', () => {
        expect(nameGroupKey('_draft.png')).toBe(OTHER_GROUP);
        expect(nameGroupKey('#1.png')).toBe(OTHER_GROUP);
        expect(nameGroupKey('')).toBe(OTHER_GROUP);
    });
});

describe('group labels', () => {
    const translate = (key: string) => key;

    it('date and size are labeled by key, type by its own name', () => {
        expect(groupLabel('yesterday', 'date', translate)).toBe('gallery.groups.date.yesterday');
        expect(groupLabel('small', 'size', translate)).toBe('gallery.groups.size.small');
        expect(groupLabel('PNG Image File', 'type', translate)).toBe('PNG Image File');
        expect(groupLabel('A', 'name', translate)).toBe('A');
    });

    it('unnamed groups have their own label', () => {
        expect(groupLabel(OTHER_GROUP, 'type', translate)).toBe('gallery.groups.unknownType');
        expect(groupLabel(OTHER_GROUP, 'name', translate)).toBe('gallery.groups.otherNames');
    });
});
