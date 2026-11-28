import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// The --on-dark-* steps are tuned for contrast on #121214: white at 0.55 is 4.6:1 (AA text),
// --on-dark-idle is 3.5:1 (glyphs only, WCAG 1.4.11), --on-dark-dim is 2.5:1 (decoration).

const EXPECTED_ON_DARK: Record<string, string> = {
    '--on-dark-strong': '#ffffff',
    '--on-dark': 'rgba(255, 255, 255, 0.9)',
    '--on-dark-body': '#f0f0f0',
    '--on-dark-secondary': 'rgba(255, 255, 255, 0.7)',
    '--on-dark-muted': 'rgba(255, 255, 255, 0.55)',
    '--on-dark-idle': 'rgba(255, 255, 255, 0.4)',
    '--on-dark-dim': 'rgba(255, 255, 255, 0.25)',

    '--on-dark-surface': 'rgba(20, 20, 20, 0.9)',
    '--on-dark-panel-rgb': '10, 10, 10',
    '--on-dark-panel': 'rgba(var(--on-dark-panel-rgb), 0.95)',
    '--on-dark-tooltip': 'rgba(15, 15, 15, 0.92)',

    '--on-dark-scrim-soft': 'rgba(0, 0, 0, 0.5)',
    '--on-dark-scrim': 'rgba(0, 0, 0, 0.7)',
    '--on-dark-scrim-strong': 'rgba(0, 0, 0, 0.92)',

    '--on-dark-fill': 'rgba(255, 255, 255, 0.06)',
    '--on-dark-fill-hover': 'rgba(255, 255, 255, 0.12)',
    '--on-dark-fill-active': 'rgba(255, 255, 255, 0.2)',

    '--on-dark-border-soft': 'rgba(255, 255, 255, 0.06)',
    '--on-dark-border': 'rgba(255, 255, 255, 0.12)',
    '--on-dark-border-strong': 'rgba(255, 255, 255, 0.2)',
    '--on-dark-border-bright': 'rgba(255, 255, 255, 0.35)',

    '--on-dark-track': 'rgba(255, 255, 255, 0.2)',
    '--on-dark-progress': 'rgba(255, 255, 255, 0.9)',

    '--on-dark-accent': '#3b82f6',
    '--on-dark-accent-border': 'rgba(59, 130, 246, 0.5)',
    '--on-dark-accent-fill': 'rgba(59, 130, 246, 0.15)',
    '--on-dark-danger': '#ef4444',
    '--on-dark-danger-fill': 'rgba(239, 68, 68, 0.15)',
    '--on-dark-danger-fill-hover': 'rgba(239, 68, 68, 0.25)',
    '--on-dark-success': '#22c55e',
    '--on-dark-success-fill': 'rgba(34, 197, 94, 0.2)',
    '--on-dark-success-fill-hover': 'rgba(34, 197, 94, 0.3)',

    '--on-dark-checker-light': '#3a3a3a',
    '--on-dark-checker-dark': '#2a2a2a'
};

/** `--name: value;` declarations from `app.css`, in file order. */
function declarationsOf(prefix: string): Record<string, string> {
    const source = readFileSync(resolve(process.cwd(), 'src/app.css'), 'utf-8');
    const found: Record<string, string> = {};
    for (const match of source.matchAll(/^\s*(--[a-z0-9-]+)\s*:\s*([^;]+);/gim)) {
        const [, name, value] = match;
        if (name.startsWith(prefix)) found[name] = value.trim();
    }
    return found;
}

describe('--on-dark-* ladder', () => {
    it('is declared in app.css with exactly the steps listed here', () => {
        expect(declarationsOf('--on-dark')).toEqual(EXPECTED_ON_DARK);
    });

    it('does not depend on the theme: no step is redeclared in [data-theme]', () => {
        const source = readFileSync(resolve(process.cwd(), 'src/app.css'), 'utf-8');
        const themed = source.slice(source.indexOf("[data-theme='dark']"));
        const redeclared = [...themed.matchAll(/^\s*(--on-dark[a-z0-9-]*)\s*:/gim)].map(
            (m) => m[1]
        );
        expect(redeclared).toEqual([]);
    });
});

describe('highlight on a surface that follows the theme', () => {
    // Gray is visible in both themes; an opaque --bg-tertiary would hide the image under the bar.
    it('is declared with a single value outside the theme blocks', () => {
        expect(declarationsOf('--overlay-hover')).toEqual({
            '--overlay-hover': 'rgba(128, 128, 128, 0.2)'
        });
    });
});
