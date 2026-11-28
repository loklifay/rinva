/**
 * Whether the last focus change came from mouse or keyboard, as `data-focus-source` on
 * `<html>`. `:focus-visible` is unusable here because hotkeys are single letters.
 */

const ATTRIBUTE = 'data-focus-source';

/** Alt+Tab delivers a lone `Alt` keydown to the page; it must not show the focus ring. */
const MODIFIER_KEYS = new Set(['Alt', 'AltGraph', 'Control', 'Shift', 'Meta', 'CapsLock', 'OS']);

let source: 'pointer' | 'keyboard' = 'pointer';

function apply() {
    document.documentElement.setAttribute(ATTRIBUTE, source);
}

export function isKeyboardFocus(): boolean {
    return document.documentElement.getAttribute(ATTRIBUTE) === 'keyboard';
}

/**
 * Call once, from the root layout. A click applies immediately; a key applies only on a
 * focus change. A click on empty space does not move focus but must hide the ring.
 */
export function initFocusSource(): () => void {
    const onPointerDown = () => {
        source = 'pointer';
        apply();
    };

    const onKeyDown = (event: KeyboardEvent) => {
        if (MODIFIER_KEYS.has(event.key)) return;
        source = 'keyboard';
    };

    const onFocusIn = () => apply();

    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('focusin', onFocusIn, true);
    apply();

    return () => {
        document.removeEventListener('pointerdown', onPointerDown, true);
        document.removeEventListener('keydown', onKeyDown, true);
        document.removeEventListener('focusin', onFocusIn, true);
    };
}
