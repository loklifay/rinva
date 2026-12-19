import type { GroupBy } from '#lib/types/index.js';

/** Explorer date ranges, newest first. */
export const DATE_GROUPS = [
    'today',
    'yesterday',
    'earlierThisWeek',
    'lastWeek',
    'earlierThisMonth',
    'lastMonth',
    'earlierThisYear',
    'longAgo'
] as const;

/** Explorer size ranges, from empty to gigantic. */
export const SIZE_GROUPS = [
    'empty',
    'tiny',
    'small',
    'medium',
    'large',
    'huge',
    'gigantic'
] as const;

/** Inclusive upper bound of every size range except the last. */
const SIZE_LIMITS = [
    0,
    16 * 1024,
    1024 * 1024,
    128 * 1024 * 1024,
    1024 * 1024 * 1024,
    4 * 1024 * 1024 * 1024
];

/** Explorer puts names that start with a digit into one group. */
export const DIGITS_GROUP = '0-9';

/** Name that starts with neither a letter nor a digit, or an unknown type. The empty string matches no other key. */
export const OTHER_GROUP = '';

export interface GroupContext {
    now: Date;
    /** First day of the week in `Date.getDay` numbering (0 is Sunday). */
    weekStartDay: number;
    /** Localized type name for an extension; empty when the type is unknown. */
    typeNameOf: (extension: string) => string;
}

export interface GroupableEntry {
    name: string;
    extension: string;
    size: number;
    modified: number;
}

/** First day of the week from the locale, in `Date.getDay` numbering (0 is Sunday). */
export function firstDayOfWeek(): number {
    try {
        const locale = new Intl.Locale(navigator.language) as unknown as {
            weekInfo?: { firstDay: number };
            getWeekInfo?: () => { firstDay: number };
        };
        const info = locale.weekInfo ?? locale.getWeekInfo?.();
        // Intl numbers Monday to Sunday as 1 to 7; `getDay` numbers Sunday as 0.
        if (info?.firstDay) return info.firstDay % 7;
    } catch {
        // Locale without week info.
    }
    return 1;
}

/**
 * Index into [`DATE_GROUPS`]; future dates map to "today". Of overlapping ranges
 * the narrowest wins, as in Explorer.
 */
export function dateGroupIndex(modifiedSec: number, now: Date, weekStartDay: number): number {
    const stamp = new Date(modifiedSec * 1000);
    // Counted in calendar days: a day that changes the clock is 23 or 25 hours long.
    const midnight = (daysAgo: number) =>
        new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo).getTime();
    const day = new Date(stamp.getFullYear(), stamp.getMonth(), stamp.getDate()).getTime();

    if (day >= midnight(0)) return 0;
    if (day === midnight(1)) return 1;

    const daysSinceWeekStart = (now.getDay() - weekStartDay + 7) % 7;
    if (day >= midnight(daysSinceWeekStart)) return 2;
    if (day >= midnight(daysSinceWeekStart + 7)) return 3;

    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1).getTime();
    if (day >= monthStart) return 4;

    const lastMonthStart = new Date(now.getFullYear(), now.getMonth() - 1, 1).getTime();
    if (day >= lastMonthStart) return 5;

    const yearStart = new Date(now.getFullYear(), 0, 1).getTime();
    if (day >= yearStart) return 6;

    return 7;
}

export function sizeGroupIndex(size: number): number {
    const index = SIZE_LIMITS.findIndex((limit) => size <= limit);
    return index >= 0 ? index : SIZE_GROUPS.length - 1;
}

/** First character of the name, uppercased. A letter is a character that has case. */
export function nameGroupKey(name: string): string {
    const first = [...name][0] ?? '';
    if (first >= '0' && first <= '9') return DIGITS_GROUP;
    const upper = first.toLocaleUpperCase();
    return upper !== first.toLocaleLowerCase() ? upper : OTHER_GROUP;
}

/** Group key of a file. Empty for `none`: there are no groups and no headers. */
export function groupKeyOf(entry: GroupableEntry, groupBy: GroupBy, context: GroupContext): string {
    switch (groupBy) {
        case 'name':
            return nameGroupKey(entry.name);
        case 'date':
            return DATE_GROUPS[dateGroupIndex(entry.modified, context.now, context.weekStartDay)];
        case 'type':
            return context.typeNameOf(entry.extension) || OTHER_GROUP;
        case 'size':
            return SIZE_GROUPS[sizeGroupIndex(entry.size)];
        default:
            return OTHER_GROUP;
    }
}

export function groupLabel(
    key: string,
    groupBy: GroupBy,
    translate: (key: string) => string
): string {
    switch (groupBy) {
        case 'date':
            return translate(`gallery.groups.date.${key}`);
        case 'size':
            return translate(`gallery.groups.size.${key}`);
        case 'type':
            return key === OTHER_GROUP ? translate('gallery.groups.unknownType') : key;
        case 'name':
            return key === OTHER_GROUP ? translate('gallery.groups.otherNames') : key;
        default:
            return '';
    }
}
