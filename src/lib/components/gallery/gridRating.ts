import { matchesShortcut } from '#lib/services/keyboard/keymap.js';
import type { ShortcutSettings, ViewMode } from '#lib/types/settings.js';

const RATING_ACTIONS = [
    ['rating0', 0],
    ['rating1', 1],
    ['rating2', 2],
    ['rating3', 3],
    ['rating4', 4],
    ['rating5', 5]
] as const satisfies readonly (readonly [keyof ShortcutSettings, number])[];

function ratingOfKey(event: KeyboardEvent, shortcuts: ShortcutSettings): number | undefined {
    return RATING_ACTIONS.find(([action]) => matchesShortcut(event, shortcuts[action]))?.[1];
}

/**
 * Rates the viewer's file. The gallery hides that file, so there the key rates only grid
 * targets, and without them it does nothing.
 */
export function rateViewerFile(
    viewMode: ViewMode,
    path: string | undefined,
    rating: number,
    applyRating: (path: string, rating: number) => void
): void {
    if (viewMode === 'gallery' || path === undefined) return;
    applyRating(path, rating);
}

/**
 * Rates the grid targets and stops the key, because the window-level shortcut handler would
 * also see it. Without targets the key is left to that handler.
 */
export function rateGridTargets(
    event: KeyboardEvent,
    shortcuts: ShortcutSettings,
    targets: () => readonly string[],
    applyRating: (path: string, rating: number) => void
): boolean {
    const rating = ratingOfKey(event, shortcuts);
    if (rating === undefined) return false;

    const paths = targets();
    if (paths.length === 0) return false;

    event.preventDefault();
    event.stopPropagation();
    for (const path of paths) applyRating(path, rating);
    return true;
}
