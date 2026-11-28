import { prefersReducedMotion } from 'svelte/motion';

/** Svelte transitions write inline styles, which the CSS `prefers-reduced-motion` rule does not cover. */
export function motionDuration(ms: number): number {
    return prefersReducedMotion.current ? 0 : ms;
}
