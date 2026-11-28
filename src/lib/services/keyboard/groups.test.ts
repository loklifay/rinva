import { describe, it, expect } from 'vitest';
import { defaultSettings } from '#lib/types/settings.js';
import {
    VIEWER_SHORTCUT_GROUPS,
    DESIGNER_SHORTCUT_GROUPS,
    designerActionsShareKey
} from './groups';

describe('shortcut groups', () => {
    it('cover every viewer shortcut exactly once', () => {
        const listed = VIEWER_SHORTCUT_GROUPS.flatMap((group) => group.actions);
        expect([...listed].sort()).toEqual(Object.keys(defaultSettings.shortcuts).sort());
    });

    it('cover every designer shortcut exactly once', () => {
        const listed = DESIGNER_SHORTCUT_GROUPS.flatMap((group) => group.actions);
        expect([...listed].sort()).toEqual(Object.keys(defaultSettings.designer.shortcuts).sort());
    });
});

describe('shared designer key', () => {
    it('view rotation shares a key with a tool but not with a command', () => {
        expect(designerActionsShareKey('rotateView', 'toolBlur')).toBe(true);
        expect(designerActionsShareKey('toolBlur', 'rotateView')).toBe(true);
        expect(designerActionsShareKey('rotateView', 'zoomIn')).toBe(false);
        expect(designerActionsShareKey('toolBlur', 'toolBrush')).toBe(false);
    });

    it('apart from this pair, default shortcuts have no duplicates', () => {
        const shortcuts = Object.entries(defaultSettings.designer.shortcuts) as [
            keyof typeof defaultSettings.designer.shortcuts,
            string
        ][];
        const clashes = shortcuts.flatMap(([action, combo], index) =>
            shortcuts
                .slice(index + 1)
                .filter(
                    ([other, otherCombo]) =>
                        combo !== '' &&
                        combo === otherCombo &&
                        !designerActionsShareKey(action, other)
                )
                .map(([other]) => `${action} = ${other}`)
        );
        expect(clashes).toEqual([]);
    });
});
