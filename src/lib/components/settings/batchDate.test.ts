import { describe, it, expect } from 'vitest';
import { exifToInput, formatExifDate, inputToExif, shiftSeconds } from './batchDate';

describe('batch capture date edit', () => {
    it('the shift is assembled from parts and a sign', () => {
        const parts = { later: true, days: '1', hours: '2', minutes: '', seconds: '5' };

        expect(shiftSeconds(parts)).toBe(86_400 + 7_200 + 5);
        expect(shiftSeconds({ ...parts, later: false })).toBe(-(86_400 + 7_200 + 5));
    });

    it('a fractional or negative shift is rejected', () => {
        const parts = { later: true, days: '', hours: '1.5', minutes: '', seconds: '' };

        expect(shiftSeconds(parts)).toBeNull();
        expect(shiftSeconds({ ...parts, hours: '-1' })).toBeNull();
    });

    it('a date field value is converted to an EXIF string', () => {
        expect(inputToExif('2024-01-15T10:30')).toBe('2024:01:15 10:30:00');
        expect(inputToExif('2024-01-15T10:30:45')).toBe('2024:01:15 10:30:45');
        expect(inputToExif('')).toBeNull();
    });

    it('an EXIF string is converted to a date field value, seconds included', () => {
        expect(exifToInput('2024:01:15 10:30:45')).toBe('2024-01-15T10:30:45');
        expect(exifToInput('    :  :     :  :  ')).toBe('');
    });

    it('an unparseable EXIF date is shown as is', () => {
        expect(formatExifDate('    :  :     :  :  ', 'ru')).toBe('    :  :     :  :  ');
        expect(formatExifDate('2024:01:15 10:30:45', 'ru')).toContain('2024');
    });
});
