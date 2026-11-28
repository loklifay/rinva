import type { IconName } from '#lib/icons.js';
import type { DuplicateMatchType } from '#lib/stores/duplicates.svelte.js';

type Translate = (key: string, options?: { values: Record<string, number> }) => string;

export function matchBadge(
    matchType: DuplicateMatchType,
    similarity: number,
    translate: Translate
): { icon: IconName; label: string } {
    switch (matchType) {
        case 'exact':
            return { icon: 'check', label: translate('duplicates.exact') };
        case 'pixels':
            return { icon: 'image', label: translate('duplicates.pixels') };
        case 'similar':
            return {
                icon: 'compare',
                label: translate('duplicates.similarPercent', { values: { value: similarity } })
            };
    }
}
