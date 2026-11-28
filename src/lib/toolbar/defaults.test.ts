import { describe, it, expect } from 'vitest';
import { defaultSettings } from '#lib/types/index.js';
import { TOOLBAR_ACTIONS, getAction, isSeparator, priorityOf } from './actions';
import { collapseToFit } from './collapse';

describe('default toolbar layout', () => {
    const ids = (['left', 'center', 'right'] as const).flatMap((zone) =>
        defaultSettings.toolbar[zone].map((item) => item.id)
    );

    it('references only existing actions', () => {
        const known = new Set(TOOLBAR_ACTIONS.map((a) => a.id));

        for (const id of ids) {
            if (isSeparator(id)) continue;
            expect(known, `unknown action "${id}" in the default layout`).toContain(id);
        }
    });

    it('contains no duplicate ids', () => {
        expect(ids).toHaveLength(new Set(ids).size);
    });

    it('in a narrow window the slider goes first, and settings, properties and zoom go last', () => {
        const zones = (['left', 'center', 'right'] as const).map((zone) =>
            defaultSettings.toolbar[zone].map((item) => {
                const action = getAction(item.id);
                return {
                    key: item.id,
                    width: action ? ({ zoomSlider: 80, zoomValue: 50 }[item.id] ?? 30) : 10,
                    priority: priorityOf(item),
                    inMenu: action !== undefined && action.kind !== 'widget'
                };
            })
        );
        const collapsedAt = (available: number) =>
            collapseToFit({ zones, itemGap: 0, zoneGap: 0, available, overflowWidth: 30 });

        const total = zones.flat().reduce((sum, item) => sum + item.width, 0);
        expect([...collapsedAt(total - 1)]).toEqual(['zoomSlider']);

        const survivors = ids.filter((id) => !isSeparator(id) && !collapsedAt(150).has(id));
        expect(survivors).toEqual(['settings', 'info', 'zoomValue']);
    });
});
