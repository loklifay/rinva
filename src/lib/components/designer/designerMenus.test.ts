import { describe, it, expect, beforeAll, vi } from 'vitest';
import { addMessages, init } from 'svelte-i18n';
import en from '#lib/i18n/en.json';
import ru from '#lib/i18n/ru.json';
import type { ContextMenuEntry, ContextMenuItem } from '#lib/stores/contextMenu.svelte.js';
import { designerStore } from '#lib/stores/designer.svelte.js';
import { KEY_BINDINGS, type DesignerCommands } from './designerCommands';
import { installFakeCanvas } from './history/fakeCanvas';
import { hasLayerPixels } from './vectorLayers';
import { DESIGNER_SHORTCUT_ICONS } from '#lib/services/keyboard/shortcutIcons.js';
import {
    DESIGNER_MENU_IDS,
    buildDesignerMainMenu,
    buildDesignerMenu,
    type DesignerMenuActions
} from './designerMenus';
import {
    buildDesignerMenu as buildCanvasMenu,
    type DesignerMenuActions as CanvasMenuActions
} from './designerContextMenu';

installFakeCanvas();

/** Stub actions: the test checks menu contents, not what commands do. */
function stubActions(
    objectSelection: DesignerMenuActions['objectSelection'] = 'ready',
    command: (key: string) => unknown = () => vi.fn()
): DesignerCommands {
    const values = {
        panelsHidden: false,
        isFullscreen: false,
        objectSelection,
        canTransformAgain: true
    };
    return new Proxy(values as DesignerCommands, {
        get(target, key) {
            if (key in values) return target[key as keyof typeof values];
            return command(String(key));
        }
    });
}

/** A command set that records each call with its arguments. */
function recordingActions(calls: unknown[][]): DesignerCommands {
    return stubActions(
        'ready',
        (key) =>
            (...args: unknown[]) =>
                calls.push([key, ...args])
    );
}

function items(entries: ContextMenuEntry[]): ContextMenuItem[] {
    const flat: ContextMenuItem[] = [];
    for (const entry of entries) {
        if ('type' in entry) continue;
        flat.push(entry);
        if (entry.submenu) flat.push(...items(entry.submenu));
    }
    return flat;
}

function allEntries(): ContextMenuEntry[] {
    const actions = stubActions();
    return DESIGNER_MENU_IDS.flatMap((id) => buildDesignerMenu(id, actions));
}

describe('designer menus', () => {
    beforeAll(() => {
        addMessages('en', en);
        addMessages('ru', ru);
        init({ fallbackLocale: 'en', initialLocale: 'en' });
        designerStore.activate('', 100, 100);
        designerStore.initLayers(100, 100);
    });

    it.each(DESIGNER_MENU_IDS)('menu "%s" is not empty', (id) => {
        expect(buildDesignerMenu(id, stubActions()).length).toBeGreaterThan(0);
    });

    it('every item has either an action or a submenu', () => {
        const inert = items(allEntries()).filter((item) => !item.action && !item.submenu);
        expect(inert.map((item) => item.id)).toEqual([]);
    });

    it('labels come from the dictionary and are not left as keys', () => {
        const raw = items(allEntries()).filter((item) => /^[a-z][\w.]*\.[\w.]+$/.test(item.label));
        expect(raw.map((item) => item.label)).toEqual([]);
    });

    it('shortcuts are looked up in the designer set', () => {
        const foreign = items(allEntries()).filter(
            (item) => item.shortcut && item.shortcutScope !== 'designer'
        );
        expect(foreign.map((item) => item.id)).toEqual([]);
    });

    it('an item with a shortcut does the same as pressing that shortcut', () => {
        const calls: unknown[][] = [];
        const commands = recordingActions(calls);
        const differing = items(buildDesignerMainMenu(commands)).flatMap((item) => {
            const binding = KEY_BINDINGS.find(([action]) => action === item.shortcut);
            if (!binding || !item.action) return [];
            calls.length = 0;
            item.action();
            const byMenu = calls.splice(0);
            binding[1](commands);
            return JSON.stringify(byMenu) === JSON.stringify(calls)
                ? []
                : [{ id: item.id, byMenu, byKey: [...calls] }];
        });

        expect(differing).toEqual([]);
    });

    it('an item with a shortcut draws the same icon as the shortcut row in settings', () => {
        const differing = items(allEntries()).flatMap((item) => {
            if (!item.icon || !item.shortcut || !(item.shortcut in DESIGNER_SHORTCUT_ICONS)) {
                return [];
            }
            const listed =
                DESIGNER_SHORTCUT_ICONS[item.shortcut as keyof typeof DESIGNER_SHORTCUT_ICONS];
            return listed === item.icon ? [] : [`${item.shortcut}: ${item.icon} ≠ ${listed}`];
        });

        expect(differing).toEqual([]);
    });

    it('item ids within one menu are unique', () => {
        for (const id of DESIGNER_MENU_IDS) {
            const ids = items(buildDesignerMenu(id, stubActions())).map((item) => item.id);
            expect(new Set(ids).size).toBe(ids.length);
        }
    });

    it('the main menu expands every submenu section in section order', () => {
        const main = buildDesignerMainMenu(stubActions());
        const sections = items(main).filter((item) => item.id.startsWith('menu-'));

        expect(sections.map((item) => item.id)).toEqual(
            DESIGNER_MENU_IDS.map((id) => `menu-${id}`)
        );
        for (const [index, id] of DESIGNER_MENU_IDS.entries()) {
            const expected = items(buildDesignerMenu(id, stubActions())).map((item) => item.id);
            expect(items(sections[index].submenu ?? []).map((item) => item.id)).toEqual(expected);
        }
    });

    it.each(['noPlugin', 'noModel'] as const)(
        'with "%s" the "Select Object" item is unavailable and says why',
        (status) => {
            const entry = items(buildDesignerMenu('select', stubActions(status))).find(
                (item) => item.id === 'selectObject'
            );

            expect(entry?.disabled).toBe(true);
            expect(entry?.hint).toBe(en.designer.selectObject[status]);
        }
    );

    // As in Photoshop, Ctrl+J without a selection duplicates the layer.
    it('without a selection copying to a new layer is allowed, cutting is not', () => {
        designerStore.clearSelection();
        const layer = items(buildDesignerMenu('layer', stubActions()));

        expect(layer.find((item) => item.id === 'copyToLayer')?.disabled).toBe(false);
        expect(layer.find((item) => item.id === 'cutToLayer')?.disabled).toBe(true);
    });

    it('"Paste Into" is unavailable without a selection, "Paste In Place" is available', () => {
        designerStore.clearSelection();
        const edit = items(buildDesignerMenu('edit', stubActions()));
        const inPlace = edit.find((item) => item.id === 'pasteInPlace');

        expect(inPlace).toBeDefined();
        expect(inPlace?.disabled).toBeFalsy();
        expect(edit.find((item) => item.id === 'pasteInto')?.disabled).toBe(true);
    });

    it('an adjustment layer has nothing to cut to a new layer even with a selection', () => {
        designerStore.addAdjustmentLayer({ kind: 'invert' }, 'Invert');
        designerStore.setSelection({
            type: 'rectangle',
            bounds: { x: 0, y: 0, width: 50, height: 50 },
            feather: 0,
            antiAlias: true
        });
        const layer = items(buildDesignerMenu('layer', stubActions()));

        expect(layer.find((item) => item.id === 'copyToLayer')?.disabled).toBe(false);
        expect(layer.find((item) => item.id === 'cutToLayer')?.disabled).toBe(true);
    });

    // The canvas passes history as an argument; the main menu reads it from the store.
    it('shared canvas and "Edit" commands match without history and selection', () => {
        designerStore.clearSelection();
        const canvasActions = new Proxy(
            { canUndo: false, canRedo: false, hasSelection: false } as CanvasMenuActions,
            {
                get: (target, key) =>
                    key in target ? target[key as keyof CanvasMenuActions] : vi.fn()
            }
        );
        const canvas = items(buildCanvasMenu('canvas', canvasActions));
        const edit = items(buildDesignerMenu('edit', stubActions()));
        const shared = ['undo', 'redo', 'cut', 'copy', 'copyMerged', 'paste', 'fill', 'stroke'];
        const look = (from: ContextMenuItem[], id: string) => {
            const found = from.find((item) => item.id === id);
            return found && { ...found, action: undefined, danger: undefined };
        };

        for (const id of [...shared, 'delete']) {
            expect(look(canvas, id), id).toEqual(look(edit, id));
        }
        expect(canvas.find((item) => item.id === 'delete')?.danger).toBe(true);
        expect(edit.find((item) => item.id === 'delete')?.danger).toBeFalsy();
        expect(items(buildCanvasMenu('empty', canvasActions)).map((item) => item.id)).toEqual([
            'paste',
            'selectAll'
        ]);
    });

    // The canvas passes layer state as arguments; the menus read it from the store.
    it('canvas selection items match "Select" and "Layer"', () => {
        designerStore.clearSelection();
        const active = designerStore.getActiveLayer();
        const state = {
            hasSelection: false,
            hasActiveLayer: active !== null,
            activeLayerHasPixels: hasLayerPixels(active)
        };
        const canvasActions = new Proxy(
            { canUndo: false, canRedo: false, ...state } as CanvasMenuActions,
            {
                get: (target, key) =>
                    key in target ? target[key as keyof CanvasMenuActions] : vi.fn()
            }
        );
        const canvas = items(buildCanvasMenu('canvas', canvasActions));
        const menus = [
            ...items(buildDesignerMenu('select', stubActions())),
            ...items(buildDesignerMenu('layer', stubActions()))
        ];
        const look = (from: ContextMenuItem[], id: string) => {
            const found = from.find((item) => item.id === id);
            return found && { ...found, action: undefined };
        };

        for (const id of [
            'selectAll',
            'deselect',
            'invertSelection',
            'copyToLayer',
            'cutToLayer'
        ]) {
            expect(look(canvas, id), id).toEqual(look(menus, id));
        }
    });

    it('no menu starts or ends with a separator', () => {
        for (const id of DESIGNER_MENU_IDS) {
            const entries = buildDesignerMenu(id, stubActions());
            expect(entries.at(0)).not.toHaveProperty('type');
            expect(entries.at(-1)).not.toHaveProperty('type');
        }
    });
});
