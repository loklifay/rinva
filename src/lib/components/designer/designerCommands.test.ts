import { describe, it, expect, afterEach, vi } from 'vitest';
import { designerStore } from '#lib/stores/designer.svelte.js';
import { defaultSettings } from '#lib/types/settings.js';
import {
    KEY_BINDINGS,
    commandForKey,
    guardCommands,
    runExclusive,
    type DesignerCommands
} from './designerCommands';
import { TOOL_DEFS, type ToolDef } from './toolDefs';

const shortcuts = defaultSettings.designer.shortcuts;

/** A command set that records which commands were called. */
function recordingCommands(called: string[]): DesignerCommands {
    return new Proxy({} as DesignerCommands, {
        get(_target, key) {
            return () => called.push(String(key));
        }
    });
}

let release: (() => void) | null = null;

afterEach(() => {
    release?.();
    release = null;
});

describe('command dispatcher', () => {
    it('a command does not run while the document is busy', () => {
        const onSave = vi.fn();
        const commands = guardCommands({ onSave });

        release = designerStore.beginProcessing();
        commands.onSave();
        expect(onSave).not.toHaveBeenCalled();

        release?.();
        commands.onSave();
        expect(onSave).toHaveBeenCalledOnce();
    });

    it('a document command ends the tool press first, a view command does not', () => {
        const calls: string[] = [];
        const commands = guardCommands(
            {
                onSave: () => calls.push('save'),
                onSelectLayer: () => calls.push('selectLayer'),
                onZoomIn: () => calls.push('zoomIn')
            },
            () => calls.push('settle')
        );

        commands.onZoomIn();
        commands.onSelectLayer();
        commands.onSave();

        expect(calls).toEqual(['zoomIn', 'settle', 'selectLayer', 'settle', 'save']);
    });

    it('set properties are read at the time of access', () => {
        let hidden = false;
        const commands = guardCommands({
            get panelsHidden() {
                return hidden;
            }
        });

        hidden = true;

        expect(commands.panelsHidden).toBe(true);
    });

    it('a long operation holds the document until it finishes', async () => {
        let busyInside = false;

        await runExclusive(async () => {
            busyInside = designerStore.state.isProcessing;
        });

        expect(busyInside).toBe(true);
        expect(designerStore.state.isProcessing).toBe(false);
    });

    it('a failed long operation releases the document', async () => {
        const failing = runExclusive(async () => {
            throw new Error('write failure');
        });

        await expect(failing).rejects.toThrow('write failure');
        expect(designerStore.state.isProcessing).toBe(false);
    });

    it('a long operation does not start while another is running', async () => {
        const operation = vi.fn(async () => true);
        release = designerStore.beginProcessing();

        expect(await runExclusive(operation)).toBeNull();
        expect(operation).not.toHaveBeenCalled();
    });
});

describe('designer key bindings', () => {
    it('every binding leads to a command, a tool or a view rotation', () => {
        const bound = new Set<string>(KEY_BINDINGS.map(([action]) => action));
        for (const def of Object.values(TOOL_DEFS) as ToolDef[]) {
            if (def.shortcut) bound.add(def.shortcut);
        }
        // View rotation is a held key handled by the mode, not by the shortcut table.
        bound.add('rotateView');

        const unbound = Object.keys(shortcuts).filter((action) => !bound.has(action));
        expect(unbound).toEqual([]);
    });

    it('no action is bound to two commands', () => {
        const actions = KEY_BINDINGS.map(([action]) => action);
        expect(new Set(actions).size).toBe(actions.length);
    });

    it('a key press invokes the command assigned to it', () => {
        const called: string[] = [];

        commandForKey(
            shortcuts,
            (shortcut) => shortcut === shortcuts.undo
        )?.(recordingCommands(called));

        expect(called).toEqual(['onUndo']);
    });
});
