const FOCUSABLE =
    'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** Elements Tab can reach in `scope`: those under an `inert` or `hidden` ancestor are skipped. */
export function tabbableIn(scope: HTMLElement): HTMLElement[] {
    return Array.from(scope.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
        (element) => !element.closest('[inert], [hidden]')
    );
}

/**
 * Keeps Tab inside `scope`, wrapping from the last element to the first and Shift+Tab the other
 * way. With nothing focusable, focus stays on `fallback`.
 */
export function trapTab(event: KeyboardEvent, scope: HTMLElement, fallback: HTMLElement): void {
    if (event.key !== 'Tab') return;

    const focusable = tabbableIn(scope);
    if (focusable.length === 0) {
        event.preventDefault();
        fallback.focus();
        return;
    }

    const first = focusable[0];
    const last = focusable[focusable.length - 1];

    if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
    }
}

export function initialFocus(scope: HTMLElement): HTMLElement | null {
    return scope.querySelector<HTMLElement>('[data-autofocus]') ?? tabbableIn(scope)[0] ?? null;
}
