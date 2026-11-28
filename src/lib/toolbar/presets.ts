import type { ToolbarItemConfig, ToolbarSettings } from '#lib/types/index.js';
import { defaultSettings } from '#lib/types/index.js';
import { TOOLBAR_ACTIONS, isSeparator } from './actions';

export type ToolbarPresetId = 'default' | 'minimal' | 'full';

export const TOOLBAR_PRESET_IDS: readonly ToolbarPresetId[] = ['default', 'minimal', 'full'];

const shown = (...ids: string[]): ToolbarItemConfig[] => ids.map((id) => ({ id, visible: true }));

function actionsOf(...categories: string[]): ToolbarItemConfig[] {
    return TOOLBAR_ACTIONS.filter((a) => categories.includes(a.category)).map((a) => ({
        id: a.id,
        visible: true
    }));
}

function minimal(): ToolbarSettings {
    return {
        left: shown('settings', 'changeFolder', 'separator:1', 'gallery'),
        center: shown('rotateLeft', 'rotateRight', 'separator:2', 'crop'),
        right: shown('zoomValue', 'zoomOut', 'zoomIn'),
        iconSize: 18,
        gap: 4,
        hideDisabled: true,
        position: 'bottom',
        autoHide: false
    };
}

function full(): ToolbarSettings {
    return {
        left: [...actionsOf('file'), { id: 'separator:1', visible: true }, ...actionsOf('view')],
        center: [
            ...actionsOf('transform'),
            { id: 'separator:2', visible: true },
            ...actionsOf('tools')
        ],
        right: [
            ...actionsOf('navigation'),
            { id: 'separator:3', visible: true },
            ...actionsOf('zoom')
        ],
        iconSize: 18,
        gap: 2,
        hideDisabled: false,
        position: 'bottom',
        autoHide: false
    };
}

export function buildPreset(id: ToolbarPresetId): ToolbarSettings {
    if (id === 'minimal') return minimal();
    if (id === 'full') return full();
    return structuredClone(defaultSettings.toolbar);
}

/** Compares only the set and order of visible items; icon size and density are ignored. */
export function matchPreset(toolbar: ToolbarSettings): ToolbarPresetId | null {
    const signature = (t: ToolbarSettings) =>
        (['left', 'center', 'right'] as const)
            .map((zone) =>
                t[zone]
                    .filter((i) => i.visible && !isSeparator(i.id))
                    .map((i) => i.id)
                    .join(',')
            )
            .join('|');

    const target = signature(toolbar);
    for (const id of TOOLBAR_PRESET_IDS) {
        if (signature(buildPreset(id)) === target) return id;
    }
    return null;
}
