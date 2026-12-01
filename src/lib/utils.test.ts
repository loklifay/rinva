import { describe, it, expect } from 'vitest';
import {
    formatDateTimeDisplay,
    formatFileSize,
    getExtension,
    filterImages,
    hexToRgb,
    parseHexInput,
    rgbToHex,
    pickContrastColor
} from './utils';

describe('hexToRgb / rgbToHex', () => {
    it('parses hex with and without a hash', () => {
        expect(hexToRgb('#ff8000')).toEqual({ r: 255, g: 128, b: 0 });
        expect(hexToRgb('ff8000')).toEqual({ r: 255, g: 128, b: 0 });
    });

    it('expands the three-digit form', () => {
        expect(hexToRgb('#f80')).toEqual({ r: 255, g: 136, b: 0 });
        expect(hexToRgb('abc')).toEqual({ r: 170, g: 187, b: 204 });
    });

    it('returns black instead of NaN on garbage', () => {
        expect(hexToRgb('#zzzzzz')).toEqual({ r: 0, g: 0, b: 0 });
    });

    it('builds hex back with leading zeros', () => {
        expect(rgbToHex({ r: 255, g: 128, b: 0 })).toBe('#ff8000');
        expect(rgbToHex({ r: 0, g: 0, b: 5 })).toBe('#000005');
    });

    it('HEX from a field is accepted with and without a hash, in full and short form', () => {
        expect(parseHexInput('AbCdEf')).toBe('#abcdef');
        expect(parseHexInput(' #0f8 ')).toBe('#00ff88');
        expect(parseHexInput('12345')).toBeNull();
        expect(parseHexInput('#12')).toBeNull();
    });

    it('without the short form HEX from a field is accepted only in full', () => {
        expect(parseHexInput('#0f8', { short: false })).toBeNull();
        expect(parseHexInput('00FF88', { short: false })).toBe('#00ff88');
    });

    it('clamps values outside the range', () => {
        expect(rgbToHex({ r: 300, g: -20, b: 128 })).toBe('#ff0080');
    });

    it('survives a round trip', () => {
        expect(rgbToHex(hexToRgb('#3a7bd5'))).toBe('#3a7bd5');
    });
});

describe('pickContrastColor', () => {
    it('black on light, white on dark', () => {
        expect(pickContrastColor('#ffffff')).toBe('#000000');
        expect(pickContrastColor('#000000')).toBe('#ffffff');
    });

    it('accepts both hex and channels', () => {
        expect(pickContrastColor({ r: 255, g: 255, b: 255 })).toBe('#000000');
        expect(pickContrastColor('#ffff00')).toBe('#000000');
    });
});

describe('formatFileSize', () => {
    it('formats bytes without a fractional part', () => {
        expect(formatFileSize(0, 'en')).toBe('0 byte');
        expect(formatFileSize(512, 'en')).toBe('512 byte');
    });

    it('switches to KB and MB at the boundaries', () => {
        expect(formatFileSize(1024, 'en')).toBe('1.0 kB');
        expect(formatFileSize(1024 * 1024, 'en')).toBe('1.0 MB');
    });

    it('uses GB for files of a gigabyte and above', () => {
        expect(formatFileSize(1024 ** 3, 'en')).toBe('1.0 GB');
        expect(formatFileSize(2 * 1024 ** 3, 'en')).toBe('2.0 GB');
    });

    it('in Russian gives Cyrillic units and a decimal point', () => {
        const megabyte = formatFileSize(1024 * 1024 * 1.5, 'ru');
        expect(megabyte).toContain('МБ');
        expect(megabyte).toContain('1.5');
    });

    it('a negative size does not push the format below zero', () => {
        expect(formatFileSize(-1, 'en')).toBe('0 byte');
    });
});

describe('formatDateTimeDisplay', () => {
    // 2026-08-20 14:05 local time.
    const stamp = Math.floor(new Date(2026, 7, 20, 14, 5).getTime() / 1000);

    it('orders date parts according to the language', () => {
        expect(formatDateTimeDisplay(stamp, 'ru')?.date).toBe('20 августа 2026 г.');
        expect(formatDateTimeDisplay(stamp, 'en')?.date).toBe('August 20, 2026');
    });

    it('time is always 24-hour', () => {
        expect(formatDateTimeDisplay(stamp, 'en')?.time).toBe('14:05');
        expect(formatDateTimeDisplay(stamp, 'ru')?.time).toBe('14:05');
    });

    it('an empty or invalid timestamp gives null', () => {
        expect(formatDateTimeDisplay(null, 'en')).toBeNull();
        expect(formatDateTimeDisplay(Number.NaN, 'en')).toBeNull();
    });

    it('the start of the epoch and dates before it are shown', () => {
        const before = Math.floor(new Date(1960, 0, 1, 9, 30).getTime() / 1000);

        expect(formatDateTimeDisplay(0, 'en')).not.toBeNull();
        expect(formatDateTimeDisplay(before, 'en')?.date).toBe('January 1, 1960');
        expect(formatDateTimeDisplay(before, 'en')?.time).toBe('09:30');
    });
});

describe('getExtension', () => {
    it('lowercases and takes the last extension', () => {
        expect(getExtension('photo.JPG')).toBe('jpg');
        expect(getExtension('archive.tar.gz')).toBe('gz');
    });

    it('returns an empty string when there is no extension', () => {
        expect(getExtension('README')).toBe('');
        expect(getExtension('.gitignore')).toBe('');
    });
});

describe('filterImages', () => {
    const images = [
        { name: 'a.jpg', path: 'D:/a.jpg' },
        { name: 'b.png', path: 'D:/b.png' },
        { name: 'cat.gif', path: 'D:/cat.gif' },
        { name: 'scan.tif', path: 'D:/scan.tif' },
        { name: 'old.bmp', path: 'D:/old.bmp' }
    ];

    const include = (...types: string[]) => ({ mode: 'include' as const, types: new Set(types) });
    const exclude = (...types: string[]) => ({ mode: 'exclude' as const, types: new Set(types) });

    it('filters by type', () => {
        expect(filterImages(images, { typeFilter: include('png') })).toEqual([images[1]]);
    });

    it('takes several types at once', () => {
        expect(filterImages(images, { typeFilter: include('png', 'bmp') })).toEqual([
            images[1],
            images[4]
        ]);
    });

    it('treats tif and tiff as one type', () => {
        expect(filterImages(images, { typeFilter: include('tiff') })).toEqual([images[3]]);
    });

    it('excludes types from the set', () => {
        expect(filterImages(images, { typeFilter: exclude('jpg', 'gif', 'tiff', 'bmp') })).toEqual([
            images[1]
        ]);
    });

    it('an empty type set discards nothing', () => {
        expect(filterImages(images, { typeFilter: exclude() })).toEqual(images);
    });

    it('searches by name case-insensitively', () => {
        expect(filterImages(images, { searchQuery: 'CAT' })).toEqual([images[2]]);
    });

    describe('wildcards', () => {
        const named = [
            { name: 'IMG_2024.png', path: 'D:/IMG_2024.png' },
            { name: 'img_20x4.png', path: 'D:/img_20x4.png' },
            { name: 'bobcat_1.jpg', path: 'D:/bobcat_1.jpg' },
            { name: 'cat (copy).png', path: 'D:/cat (copy).png' }
        ];

        it('* matches any number of characters', () => {
            expect(filterImages(named, { searchQuery: '*.PNG' })).toEqual([
                named[0],
                named[1],
                named[3]
            ]);
        });

        it('the pattern is searched anywhere in the name', () => {
            expect(filterImages(named, { searchQuery: 'cat*1' })).toEqual([named[2]]);
        });

        it('? matches exactly one character', () => {
            expect(filterImages(named, { searchQuery: 'img_20?4' })).toEqual([named[0], named[1]]);
        });

        it('# matches one digit', () => {
            expect(filterImages(named, { searchQuery: 'img_20#4' })).toEqual([named[0]]);
        });

        it('the remaining pattern characters are compared literally', () => {
            expect(filterImages(named, { searchQuery: '(copy)*' })).toEqual([named[3]]);
        });

        it('the segments between asterisks appear in the name in order', () => {
            expect(filterImages(named, { searchQuery: 'cat**(*)' })).toEqual([named[3]]);
            expect(filterImages(named, { searchQuery: 'png*cat' })).toEqual([]);
        });

        it('a long almost-matching name does not cause backtracking', () => {
            const long = [{ name: `${'a'.repeat(200)}.png`, path: 'D:/long.png' }];
            expect(filterImages(long, { searchQuery: 'a*a*a*a*a*a*a*b' })).toEqual([]);
            expect(filterImages(long, { searchQuery: 'a*a*a*a*a*a*a*.png' })).toEqual(long);
        });
    });

    const marks: Record<string, { rating: number; label: string | null }> = {
        'D:/a.jpg': { rating: 5, label: 'Red' },
        'D:/b.png': { rating: 2, label: null },
        'D:/cat.gif': { rating: 0, label: 'Red' },
        'D:/scan.tif': { rating: 2, label: 'Blue' },
        'D:/old.bmp': { rating: 5, label: 'Blue' }
    };
    const marksOf = (path: string) => marks[path] ?? { rating: 0, label: null };

    it('selects by a list of ratings, not by a threshold', () => {
        expect(filterImages(images, { ratings: new Set([2]), marksOf })).toEqual([
            images[1],
            images[3]
        ]);
    });

    it('takes several ratings at once', () => {
        expect(filterImages(images, { ratings: new Set([2, 5]), marksOf })).toEqual([
            images[0],
            images[1],
            images[3],
            images[4]
        ]);
    });

    it('selects by several label colors', () => {
        expect(filterImages(images, { labels: new Set(['Red', 'Blue']), marksOf })).toEqual([
            images[0],
            images[2],
            images[3],
            images[4]
        ]);
    });

    it('combines the rating filter with the label filter', () => {
        expect(
            filterImages(images, { ratings: new Set([5]), labels: new Set(['Blue']), marksOf })
        ).toEqual([images[4]]);
    });

    it('empty sets discard nothing', () => {
        expect(filterImages(images, { ratings: new Set(), labels: new Set(), marksOf })).toEqual(
            images
        );
    });

    it('without marks discards nothing', () => {
        expect(filterImages(images, { ratings: new Set([4]) })).toEqual(images);
    });
});
