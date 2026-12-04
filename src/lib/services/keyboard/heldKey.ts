import { matchesShortcut } from './keymap';

export interface HeldKey {
    /** True on the first press of `shortcut`. Auto-repeat and other keys return false. */
    press(event: KeyboardEvent, shortcut: string): boolean;
    /** True when `event` releases the pressed key, whatever modifiers are still down. */
    release(event: KeyboardEvent): boolean;
    /** Forgets the pressed key, true when one was held. After window blur no release arrives. */
    reset(): boolean;
}

/**
 * State of a press-and-hold tool key. The release is matched by the physical `code` remembered on
 * press, since a modifier let go first makes the whole combo stop matching.
 */
export function createHeldKey(): HeldKey {
    let heldCode: string | null = null;

    return {
        press(event, shortcut) {
            if (!matchesShortcut(event, shortcut)) return false;
            if (event.repeat && heldCode === event.code) return false;
            heldCode = event.code;
            return true;
        },
        release(event) {
            if (heldCode === null || event.code !== heldCode) return false;
            heldCode = null;
            return true;
        },
        reset() {
            const held = heldCode !== null;
            heldCode = null;
            return held;
        }
    };
}
