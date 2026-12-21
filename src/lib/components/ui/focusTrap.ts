const FOCUSABLE = 'a[href], button, input, select, textarea, [tabindex]';

export function tabbableIn(scope: HTMLElement): HTMLElement[] {
    return Array.from(scope.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
        (element) =>
            element.tabIndex >= 0 &&
            !element.matches(':disabled') &&
            !element.closest('[inert], [hidden]') &&
            // jsdom has no layout and no `checkVisibility`.
            element.checkVisibility?.({ visibilityProperty: true }) !== false
    );
}

/**
 * Keeps Tab inside `scope`, wrapping from the last element to the first and Shift+Tab the other
 * way. From `scope` itself or from outside, focus enters at the matching end. With nothing
 * focusable, focus stays on `fallback`.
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
    const active = document.activeElement;
    const onEdge = active === scope || !scope.contains(active);

    if (event.shiftKey && (onEdge || active === first)) {
        event.preventDefault();
        last.focus();
    } else if (!event.shiftKey && (onEdge || active === last)) {
        event.preventDefault();
        first.focus();
    }
}

export function initialFocus(scope: HTMLElement): HTMLElement | null {
    return scope.querySelector<HTMLElement>('[data-autofocus]') ?? tabbableIn(scope)[0] ?? null;
}
