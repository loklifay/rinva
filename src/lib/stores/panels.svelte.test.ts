import { describe, it, expect, beforeEach } from 'vitest';
import { panelsStore, type PanelId } from './panels.svelte';

const ALL: PanelId[] = ['sidebar', 'colorPicker', 'miniMap'];

beforeEach(() => {
    for (const id of ALL) {
        panelsStore.registerPanel(id, 'top-right', 100, false);
    }
});

describe('floating panel order', () => {
    it('visible panels of a corner follow their own order', () => {
        panelsStore.registerPanel('sidebar', 'top-right', 100, true);
        panelsStore.registerPanel('miniMap', 'top-right', 60, true);
        panelsStore.setOrder('sidebar', 2);
        panelsStore.setOrder('miniMap', 1);

        expect(panelsStore.state.positionOrders.get('top-right')).toEqual(['miniMap', 'sidebar']);
    });

    it('a hidden panel drops out of the order by itself', () => {
        panelsStore.registerPanel('sidebar', 'top-right', 100, true);
        panelsStore.registerPanel('miniMap', 'top-right', 60, true);

        panelsStore.setVisible('sidebar', false);

        expect(panelsStore.state.positionOrders.get('top-right')).toEqual(['miniMap']);
    });

    it('changing the corner moves the panel between lists', () => {
        panelsStore.registerPanel('sidebar', 'top-right', 100, true);

        panelsStore.setPosition('sidebar', 'bottom-left');

        expect(panelsStore.state.positionOrders.get('top-right')).toEqual([]);
        expect(panelsStore.state.positionOrders.get('bottom-left')).toEqual(['sidebar']);
    });

    it('swapping the order exchanges neighbors in the same corner', () => {
        panelsStore.registerPanel('sidebar', 'top-right', 100, true);
        panelsStore.registerPanel('miniMap', 'top-right', 60, true);
        panelsStore.setOrder('sidebar', 1);
        panelsStore.setOrder('miniMap', 2);

        panelsStore.swapOrder('sidebar', 'miniMap');

        expect(panelsStore.state.positionOrders.get('top-right')).toEqual(['miniMap', 'sidebar']);
    });
});

describe('panel offset in the stack', () => {
    it('the second panel is offset by the height of the first plus the gap', () => {
        panelsStore.registerPanel('sidebar', 'top-right', 100, true);
        panelsStore.registerPanel('miniMap', 'top-right', 60, true);
        panelsStore.setOrder('sidebar', 1);
        panelsStore.setOrder('miniMap', 2);

        expect(panelsStore.getOffset('sidebar')).toBe(0);
        expect(panelsStore.getOffset('miniMap')).toBe(108);
    });

    it('a measured height immediately changes the neighbor offset', () => {
        panelsStore.registerPanel('sidebar', 'top-right', 100, true);
        panelsStore.registerPanel('miniMap', 'top-right', 60, true);
        panelsStore.setOrder('sidebar', 1);
        panelsStore.setOrder('miniMap', 2);

        panelsStore.setHeight('sidebar', 200);

        expect(panelsStore.getOffset('miniMap')).toBe(208);
    });

    it('the panel height ceiling shrinks by its offset in the stack', () => {
        panelsStore.registerPanel('sidebar', 'top-right', 100, true);
        panelsStore.registerPanel('miniMap', 'top-right', 60, true);
        panelsStore.setOrder('sidebar', 1);
        panelsStore.setOrder('miniMap', 2);

        expect(panelsStore.getPositionStyles('sidebar').maxHeight).toBe('calc(100vh - 120px)');
        expect(panelsStore.getPositionStyles('miniMap').maxHeight).toBe('calc(100vh - 228px)');
    });
});
