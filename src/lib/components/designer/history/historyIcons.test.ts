import { describe, it, expect } from 'vitest';
import en from '#lib/i18n/en.json';
import { historyIcon } from './historyIcons';

describe('history step icons', () => {
    it('every step in the dictionary has an icon', () => {
        const missing = Object.keys(en.designer.history.actions).filter(
            (key) => historyIcon(key) === null
        );
        expect(missing).toEqual([]);
    });

    it('a key missing from the table has no icon', () => {
        expect(historyIcon('constructor')).toBeNull();
    });
});
