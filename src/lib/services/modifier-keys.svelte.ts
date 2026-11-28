/**
 * Whether Alt and Shift are held, shared app-wide so the `blur` reset after Alt+Tab
 * reaches every tile. State comes from `altKey`, not the key name: right Alt is `AltGraph`.
 */

let alt = $state(false);
let shift = $state(false);

export const modifiers = {
    get alt(): boolean {
        return alt;
    },
    get shift(): boolean {
        return shift;
    }
};

/** Call once, from the root layout. */
export function initModifierKeys(): () => void {
    const sync = (event: KeyboardEvent) => {
        alt = event.altKey;
        shift = event.shiftKey;
    };

    const reset = () => {
        alt = false;
        shift = false;
    };

    window.addEventListener('keydown', sync);
    window.addEventListener('keyup', sync);
    window.addEventListener('blur', reset);

    return () => {
        window.removeEventListener('keydown', sync);
        window.removeEventListener('keyup', sync);
        window.removeEventListener('blur', reset);
    };
}
