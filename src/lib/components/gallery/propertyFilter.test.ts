import { afterEach, describe, it, expect, vi } from 'vitest';
import {
    filterByProperties,
    isPropertyFilterActive,
    matchesAspect,
    NO_PROPERTY_FILTER,
    parseByteSize,
    type PropertyFilter,
    type PropertyLookups
} from './propertyFilter';

describe('frame proportions', () => {
    it('the proportion does not depend on frame orientation', () => {
        expect(matchesAspect(4000, 3000, '4:3')).toBe(true);
        expect(matchesAspect(3000, 4000, '4:3')).toBe(true);
        expect(matchesAspect(4000, 3000, '3:2')).toBe(false);
    });

    it('the tolerance admits frames that only approximately equal the preset', () => {
        expect(matchesAspect(1366, 768, '16:9')).toBe(true);
        expect(matchesAspect(2560, 1080, '21:9')).toBe(true);
        expect(matchesAspect(1000, 1010, '1:1')).toBe(true);
    });

    it('portrait and landscape do not include a square', () => {
        expect(matchesAspect(3000, 4000, 'portrait')).toBe(true);
        expect(matchesAspect(4000, 3000, 'landscape')).toBe(true);
        expect(matchesAspect(1000, 1005, 'portrait')).toBe(false);
    });
});

describe('size with units', () => {
    it('reads kilo-, mega- and gigabytes in both keyboard layouts', () => {
        expect(parseByteSize('500 КБ')).toBe(500 * 1024);
        expect(parseByteSize('1,5 MB')).toBe(1.5 * 1024 ** 2);
        expect(parseByteSize('2g')).toBe(2 * 1024 ** 3);
        expect(parseByteSize('300 б')).toBe(300);
    });

    it('a number without a unit is megabytes', () => {
        expect(parseByteSize('3')).toBe(3 * 1024 ** 2);
    });

    it('an empty field means no bound, junk is not a size', () => {
        expect(parseByteSize('  ')).toBeNull();
        expect(parseByteSize('lots')).toBeNaN();
    });
});

function filter(overrides: Partial<PropertyFilter>): PropertyFilter {
    return { ...NO_PROPERTY_FILTER, ...overrides };
}

const MB = 1024 ** 2;
const images = [
    { path: 'wide.jpg', size: 2 * MB, modified: Date.UTC(2024, 0, 1) / 1000 },
    { path: 'tall.jpg', size: 5 * MB, modified: Date.UTC(2024, 0, 1) / 1000 },
    {
        path: 'screenshot.png',
        size: 300 * 1024,
        modified: new Date(2023, 5, 15, 12).getTime() / 1000
    },
    { path: 'unread.jpg', size: 1 * MB, modified: 0 }
];

const lookups: PropertyLookups = {
    dimensionsOf: (path) =>
        ({
            'wide.jpg': { width: 1920, height: 1080 },
            'tall.jpg': { width: 3000, height: 4000 },
            'screenshot.png': { width: 1000, height: 1000 }
        })[path],
    captureDateOf: (path) =>
        ({
            'wide.jpg': new Date(2023, 5, 14, 23, 59).getTime(),
            'tall.jpg': new Date(2023, 5, 16, 0, 0).getTime(),
            'screenshot.png': null
        })[path]
};

function paths(result: { path: string }[]): string[] {
    return result.map((image) => image.path);
}

describe('filtering by properties', () => {
    it('the list is left alone without any bounds set', () => {
        expect(filterByProperties(images, NO_PROPERTY_FILTER, lookups)).toBe(images);
        expect(isPropertyFilterActive(filter({ minSize: 'junk' }))).toBe(false);
    });

    it('size is filtered by both bounds inclusively', () => {
        expect(
            paths(filterByProperties(images, filter({ minSize: '1', maxSize: '2 МБ' }), lookups))
        ).toEqual(['wide.jpg', 'unread.jpg']);
    });

    it('a file without known dimensions does not pass the proportion filter', () => {
        const result = filterByProperties(
            images,
            filter({ aspects: new Set(['16:9', '1:1']) }),
            lookups
        );

        expect(paths(result)).toEqual(['wide.jpg', 'screenshot.png']);
    });

    it('the capture date is taken by local day, falling back to the modification date', () => {
        const result = filterByProperties(
            images,
            filter({ takenFrom: '2023-06-15', takenTo: '2023-06-15' }),
            lookups
        );

        expect(paths(result)).toEqual(['screenshot.png']);
    });

    it('a file with an unread date does not pass the date filter', () => {
        const result = filterByProperties(images, filter({ takenFrom: '1970-01-01' }), lookups);

        expect(paths(result)).not.toContain('unread.jpg');
    });
});

describe('date bounds across a clock change', () => {
    afterEach(() => {
        vi.unstubAllEnvs();
    });

    it('the last day of the range ends at the next local midnight, not 24 hours later', () => {
        vi.stubEnv('TZ', 'America/New_York');
        const lateEvening = { path: 'late.jpg', size: MB, modified: 0 };
        const late: PropertyLookups = {
            dimensionsOf: () => undefined,
            captureDateOf: () => new Date(2024, 10, 3, 23, 30).getTime()
        };

        const result = filterByProperties(
            [lateEvening],
            filter({ takenFrom: '2024-11-03', takenTo: '2024-11-03' }),
            late
        );

        expect(paths(result)).toEqual(['late.jpg']);
    });
});
