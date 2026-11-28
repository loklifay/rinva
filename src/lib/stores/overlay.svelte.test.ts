import { describe, it, expect, beforeEach } from 'vitest';
import { overlayStore } from './overlay.svelte';

beforeEach(() => {
    for (const id of [...overlayStore.layers]) overlayStore.set(id, false);
});

describe('layers above the viewer', () => {
    it('the last opened layer is the top one', () => {
        overlayStore.set('settings', true);
        overlayStore.set('print', true);

        expect(overlayStore.top).toBe('print');

        overlayStore.set('print', false);
        expect(overlayStore.top).toBe('settings');
    });

    it('opening again does not move the layer in the stack', () => {
        overlayStore.set('settings', true);
        overlayStore.set('print', true);
        overlayStore.set('settings', true);

        expect(overlayStore.top).toBe('print');
    });

    it('closing a middle layer does not touch the top layer', () => {
        overlayStore.set('settings', true);
        overlayStore.set('resize', true);
        overlayStore.set('print', true);
        overlayStore.set('resize', false);

        expect([...overlayStore.layers]).toEqual(['settings', 'print']);
        expect(overlayStore.top).toBe('print');
    });

    it('viewer hotkeys are silent under an open layer', () => {
        expect(overlayStore.anyOpen).toBe(false);

        overlayStore.set('settings', true);
        expect(overlayStore.anyOpen).toBe(true);

        overlayStore.set('settings', false);
        expect(overlayStore.anyOpen).toBe(false);
    });

    it('closing a nonexistent layer changes nothing', () => {
        overlayStore.set('settings', true);
        overlayStore.set('print', false);

        expect([...overlayStore.layers]).toEqual(['settings']);
    });
});
