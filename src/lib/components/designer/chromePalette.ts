/**
 * Colours of designer chrome drawn by canvas. Read once from the static CSS tokens.
 */

export interface ChromePalette {
    background: string;
    tick: string;
    text: string;
    /** Ruler strip edge and document grid lines. */
    edge: string;
    /** Guide colour, on the canvas and for its ruler mark. */
    guide: string;
}

/**
 * Fallback values used before styles apply; they mirror the declarations in `app.css` and
 * `DesignerMode.svelte`.
 */
const FALLBACK: ChromePalette = {
    background: 'rgba(10, 10, 10, 0.95)',
    tick: 'rgba(255, 255, 255, 0.55)',
    text: 'rgba(255, 255, 255, 0.7)',
    edge: 'rgba(255, 255, 255, 0.12)',
    guide: 'rgba(0, 200, 255, 0.8)'
};

const TOKENS: Record<keyof ChromePalette, string> = {
    background: '--designer-chrome-bg',
    tick: '--on-dark-muted',
    text: '--on-dark-secondary',
    edge: '--on-dark-border',
    guide: '--designer-guide'
};

let cached: ChromePalette | null = null;

/**
 * Chrome palette resolved from `element`; `--designer-*` is declared on the mode root, not
 * `:root`.
 */
export function chromePalette(element: Element | null | undefined): ChromePalette {
    if (cached) return cached;
    if (!element || typeof getComputedStyle === 'undefined') return FALLBACK;

    const style = getComputedStyle(element);
    const resolved = {} as ChromePalette;
    for (const [role, token] of Object.entries(TOKENS) as [keyof ChromePalette, string][]) {
        const value = style.getPropertyValue(token).trim();
        if (!value) return FALLBACK;
        resolved[role] = value;
    }

    cached = resolved;
    return cached;
}
