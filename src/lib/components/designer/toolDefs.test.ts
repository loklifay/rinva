import { describe, it, expect } from 'vitest';
import en from '#lib/i18n/en.json';
import ru from '#lib/i18n/ru.json';
import { defaultSettings } from '#lib/types/settings.js';
import { TOOL_DEFS, TOOL_GROUPS, TOOL_LABEL_KEYS, cycledToolForShortcut } from './toolDefs';
import type { ToolType } from '#lib/types/designer.js';

// A missing tool is caught by the `Record<ToolType, ToolDef>` type; these tests catch a missing
// dictionary string and a drifted toolbar.

function lookup(dictionary: unknown, key: string): unknown {
    return key.split('.').reduce<unknown>((node, part) => {
        if (typeof node !== 'object' || node === null) return undefined;
        return (node as Record<string, unknown>)[part];
    }, dictionary);
}

describe('designer tool labels', () => {
    it.each(['en', 'ru'] as const)('%s.json has a string for every tool', (lang) => {
        const dictionary = lang === 'en' ? en : ru;
        const missing = Object.entries(TOOL_LABEL_KEYS)
            .filter(([, key]) => typeof lookup(dictionary, key as string) !== 'string')
            .map(([tool]) => tool);
        expect(missing).toEqual([]);
    });

    it('the dictionary has no labels beyond the map', () => {
        const declared = new Set(
            Object.values(TOOL_LABEL_KEYS).map((key) =>
                (key as string).replace('designer.tools.', '')
            )
        );
        const extra = Object.keys(en.designer.tools).filter((key) => !declared.has(key));
        expect(extra).toEqual([]);
    });

    it('every tool has its own key', () => {
        const keys = Object.values(TOOL_LABEL_KEYS);
        expect(new Set(keys).size).toBe(keys.length);
    });
});

describe('toolbar', () => {
    const onToolbar = Object.entries(TOOL_DEFS)
        .filter(([, def]) => 'section' in def)
        .map(([tool]) => tool as ToolType);

    it('shows every tool with a section exactly once', () => {
        const shown = TOOL_GROUPS.filter((item) => item !== 'separator').flat();
        expect(shown).toEqual(onToolbar);
    });

    it('neither starts nor ends with a separator', () => {
        expect(TOOL_GROUPS.at(0)).not.toBe('separator');
        expect(TOOL_GROUPS.at(-1)).not.toBe('separator');
    });

    describe('cycling a button with Shift and a letter', () => {
        const shortcuts = defaultSettings.designer.shortcuts;
        const pressed = (combo: string) => (shortcut: string) => shortcut === combo;

        const groupOf = (tool: ToolType) =>
            TOOL_GROUPS.find((item) => Array.isArray(item) && item.includes(tool)) as ToolType[];

        it('walks through the button tools and wraps from the last to the first', () => {
            const lasso = groupOf('lasso');

            expect(cycledToolForShortcut(shortcuts, 'lasso', pressed('Shift+L'))).toBe(lasso[1]);
            expect(
                cycledToolForShortcut(shortcuts, lasso[lasso.length - 1], pressed('Shift+L'))
            ).toBe(lasso[0]);
        });

        it('from another button it picks the tool with that letter', () => {
            expect(cycledToolForShortcut(shortcuts, 'move', pressed('Shift+L'))).toBe('lasso');
        });

        it('the letter of any of its tools serves as the button letter', () => {
            const brush = groupOf('pencil');
            const next = brush[(brush.indexOf('pencil') + 1) % brush.length];

            expect(cycledToolForShortcut(shortcuts, 'pencil', pressed('Shift+B'))).toBe(next);
        });

        it('without Shift it cycles nothing', () => {
            expect(cycledToolForShortcut(shortcuts, 'lasso', pressed('L'))).toBeUndefined();
        });
    });

    it('keeps every section as one block between separators', () => {
        const sectionOf = (tool: ToolType) => (TOOL_DEFS[tool] as { section?: string }).section;
        const sections = TOOL_GROUPS.filter((item) => item !== 'separator').map((group) =>
            sectionOf(group[0])
        );
        const runs = sections.filter((section, i) => section !== sections[i - 1]);

        expect(new Set(runs).size).toBe(runs.length);
    });

    it('never places two separators in a row', () => {
        const doubled = TOOL_GROUPS.some(
            (item, i) => item === 'separator' && TOOL_GROUPS[i + 1] === 'separator'
        );
        expect(doubled).toBe(false);
    });
});
