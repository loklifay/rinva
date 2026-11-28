export interface RevealOrigin {
    x: number;
    y: number;
}

/**
 * Reveals a theme change as a circle growing from the click point; `apply` must be sync.
 * Reduced motion is read per call because `svelte/motion` needs `matchMedia` at load.
 */
export function revealChange(apply: () => void, origin: RevealOrigin): void {
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
    if (typeof document.startViewTransition !== 'function' || reduced) {
        apply();
        return;
    }

    const transition = document.startViewTransition(apply);
    const radius = Math.hypot(
        Math.max(origin.x, window.innerWidth - origin.x),
        Math.max(origin.y, window.innerHeight - origin.y)
    );
    const at = `at ${origin.x}px ${origin.y}px`;

    transition.ready
        .then(() => {
            document.documentElement.animate(
                { clipPath: [`circle(0px ${at})`, `circle(${radius}px ${at})`] },
                {
                    duration: 600,
                    easing: 'cubic-bezier(0.4, 0, 0.2, 1)',
                    pseudoElement: '::view-transition-new(root)'
                }
            );
        })
        .catch(() => {});
}
