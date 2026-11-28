/** Date shift parts as typed in the window; an empty field is zero. */
export interface ShiftParts {
    later: boolean;
    days: string;
    hours: string;
    minutes: string;
    seconds: string;
}

/** Shift in seconds; `null` if a field is not a non-negative integer. */
export function shiftSeconds(parts: ShiftParts): number | null {
    const units: [string, number][] = [
        [parts.days, 86_400],
        [parts.hours, 3_600],
        [parts.minutes, 60],
        [parts.seconds, 1]
    ];
    let total = 0;
    for (const [text, scale] of units) {
        const trimmed = text.trim();
        if (trimmed === '') continue;
        const value = Number(trimmed);
        if (!Number.isInteger(value) || value < 0) return null;
        total += value * scale;
    }
    return parts.later ? total : -total;
}

/**
 * Converts a `datetime-local` value (`YYYY-MM-DDThh:mm[:ss]`) to EXIF format. The browser omits
 * zero seconds.
 */
export function inputToExif(value: string): string | null {
    const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?/.exec(value);
    if (!match) return null;
    const [, year, month, day, hour, minute, second = '00'] = match;
    return `${year}:${month}:${day} ${hour}:${minute}:${second}`;
}

/** Converts an EXIF date to a `datetime-local` value; unparsable input gives an empty string. */
export function exifToInput(text: string): string {
    const match = /^(\d{4}):(\d{2}):(\d{2})\s+(\d{2}):(\d{2})(?::(\d{2}))?/.exec(text);
    if (!match) return '';
    const [, year, month, day, hour, minute, second = '00'] = match;
    return `${year}-${month}-${day}T${hour}:${minute}:${second}`;
}

/** EXIF date in the UI language; unparsable input is returned as is. */
export function formatExifDate(text: string, locale?: string): string {
    const match = /^(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(text);
    if (!match) return text;
    const [year, month, day, hour, minute, second] = match.slice(1).map(Number);
    const date = new Date(year, month - 1, day, hour, minute, second);
    return new Intl.DateTimeFormat(locale, {
        dateStyle: 'long',
        timeStyle: 'medium'
    }).format(date);
}
