import { describe, it, expect } from 'vitest';
import { createHeldKey } from './heldKey';

function key(type: 'keydown' | 'keyup', code: string, init: KeyboardEventInit = {}) {
    return { type, code, ...init } as KeyboardEvent;
}

describe('createHeldKey', () => {
    it('releases a Shift combo when Shift is let go first', () => {
        const held = createHeldKey();

        expect(held.press(key('keydown', 'KeyZ', { shiftKey: true }), 'Shift+Z')).toBe(true);
        expect(held.release(key('keyup', 'ShiftLeft'))).toBe(false);
        expect(held.release(key('keyup', 'KeyZ'))).toBe(true);
    });

    it('ignores auto-repeat of the held key', () => {
        const held = createHeldKey();

        expect(held.press(key('keydown', 'KeyZ'), 'Z')).toBe(true);
        expect(held.press(key('keydown', 'KeyZ', { repeat: true }), 'Z')).toBe(false);
    });

    it('never fires for a cleared binding', () => {
        const held = createHeldKey();

        expect(held.press(key('keydown', 'KeyZ'), '')).toBe(false);
        expect(held.release(key('keyup', 'KeyZ'))).toBe(false);
    });

    it('reports a held key once on reset', () => {
        const held = createHeldKey();
        held.press(key('keydown', 'KeyC'), 'C');

        expect(held.reset()).toBe(true);
        expect(held.reset()).toBe(false);
        expect(held.release(key('keyup', 'KeyC'))).toBe(false);
    });
});
