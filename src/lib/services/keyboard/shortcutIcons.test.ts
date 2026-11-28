import { describe, it, expect } from 'vitest';
import { defaultSettings } from '#lib/types/settings.js';
import { TOOLBAR_ACTIONS } from '#lib/toolbar/actions.js';
import { DESIGNER_SHORTCUT_ICONS, VIEWER_SHORTCUT_ICONS } from './shortcutIcons';

describe('shortcut icons', () => {
    it('every tool with a shortcut has its button icon', () => {
        const missing = Object.keys(defaultSettings.designer.shortcuts).filter(
            (action) =>
                action.startsWith('tool') &&
                !DESIGNER_SHORTCUT_ICONS[action as keyof typeof DESIGNER_SHORTCUT_ICONS]
        );
        expect(missing).toEqual([]);
    });

    it('a viewer panel action draws the same icon as its shortcut row', () => {
        const differing = TOOLBAR_ACTIONS.flatMap((action) => {
            if (!(action.id in VIEWER_SHORTCUT_ICONS)) return [];
            const listed = VIEWER_SHORTCUT_ICONS[action.id as keyof typeof VIEWER_SHORTCUT_ICONS];
            return listed === action.icon ? [] : [`${action.id}: ${action.icon} ≠ ${listed}`];
        });
        expect(differing).toEqual([]);
    });
});
