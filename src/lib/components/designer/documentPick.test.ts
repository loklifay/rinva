import { describe, it, expect, vi, afterEach } from 'vitest';
import { documentPick, type DocumentPickRequest } from './documentPick.svelte';

function request() {
    return {
        cursor: 'crosshair',
        press: vi.fn<DocumentPickRequest['press']>(),
        release: vi.fn<() => void>()
    } satisfies DocumentPickRequest;
}

describe('sampling from the document for a panel', () => {
    afterEach(() => documentPick.clear());

    it('a press goes to the armed request, and while the button is held a drag is tracked', () => {
        const owner = request();
        documentPick.arm(owner);
        const event = { clientX: 10, clientY: 20 } as MouseEvent;
        const sample = () => ({ r: 1, g: 2, b: 3 });

        expect(documentPick.press(sample, event)).toBe(owner);
        expect(owner.press).toHaveBeenCalledWith(sample, event);
        expect(documentPick.dragging).toBe(true);

        documentPick.release(owner);
        expect(documentPick.dragging).toBe(false);
        expect(owner.release).toHaveBeenCalledTimes(1);
    });

    it('without a request the press stays with the tool', () => {
        expect(documentPick.press(() => null, { clientX: 0 } as MouseEvent)).toBeNull();
        expect(documentPick.dragging).toBe(false);
    });

    it('an owner clears only its own request', () => {
        const first = request();
        const second = request();
        documentPick.arm(first);
        documentPick.arm(second);

        documentPick.disarm(first);
        expect(documentPick.request).toBe(second);
        documentPick.disarm(second);
        expect(documentPick.request).toBeNull();
    });
});
