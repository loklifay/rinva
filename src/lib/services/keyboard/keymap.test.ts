import { describe, it, expect } from 'vitest';
import {
    parseShortcut,
    matchShortcut,
    matchesShortcut,
    formatShortcut,
    sameShortcut
} from './keymap';

describe('parseShortcut', () => {
    it('parses a single key', () => {
        const combo = parseShortcut('A');
        expect(combo).toEqual({ code: 'KeyA' });
    });

    it('parses Ctrl+key', () => {
        const combo = parseShortcut('Ctrl+S');
        expect(combo).toEqual({ code: 'KeyS', ctrl: true });
    });

    it('parses Ctrl+Shift+key', () => {
        const combo = parseShortcut('Ctrl+Shift+Z');
        expect(combo).toEqual({ code: 'KeyZ', ctrl: true, shift: true });
    });

    it('parses Alt+key', () => {
        const combo = parseShortcut('Alt+Enter');
        expect(combo).toEqual({ code: 'Enter', alt: true });
    });

    it('parses digit keys', () => {
        const combo = parseShortcut('Ctrl+0');
        expect(combo).toEqual({ code: 'Digit0', ctrl: true });
    });

    it('parses arrow keys', () => {
        expect(parseShortcut('Left')).toEqual({ code: 'ArrowLeft' });
        expect(parseShortcut('ArrowRight')).toEqual({ code: 'ArrowRight' });
    });

    it('parses function keys', () => {
        expect(parseShortcut('F12')).toEqual({ code: 'F12' });
        expect(parseShortcut('F1')).toEqual({ code: 'F1' });
    });

    it('parses special chars', () => {
        expect(parseShortcut('Ctrl+Equal')).toEqual({ code: 'Equal', ctrl: true });
        expect(parseShortcut('Ctrl+-')).toEqual({ code: 'Minus', ctrl: true });
    });

    it('returns null for empty string', () => {
        expect(parseShortcut('')).toBeNull();
    });

    it('returns null if no key code found', () => {
        expect(parseShortcut('Ctrl+Shift')).toBeNull();
    });
});

function makeKeyEvent(code: string, ctrl = false, shift = false, alt = false): KeyboardEvent {
    return { code, ctrlKey: ctrl, shiftKey: shift, altKey: alt } as KeyboardEvent;
}

describe('matchShortcut', () => {
    const shortcuts = {
        save: 'Ctrl+S',
        undo: 'Ctrl+Z',
        redo: 'Ctrl+Shift+Z',
        next: 'ArrowRight',
        zoomIn: 'Ctrl++'
    };

    it('matches Ctrl+S to save', () => {
        const event = makeKeyEvent('KeyS', true);
        expect(matchShortcut(event, shortcuts)).toBe('save');
    });

    it('matches Ctrl+Z to undo', () => {
        const event = makeKeyEvent('KeyZ', true);
        expect(matchShortcut(event, shortcuts)).toBe('undo');
    });

    it('matches Ctrl+Shift+Z to redo', () => {
        const event = makeKeyEvent('KeyZ', true, true);
        expect(matchShortcut(event, shortcuts)).toBe('redo');
    });

    it('matches ArrowRight to next', () => {
        const event = makeKeyEvent('ArrowRight');
        expect(matchShortcut(event, shortcuts)).toBe('next');
    });

    it('returns null for unmatched key', () => {
        const event = makeKeyEvent('KeyX');
        expect(matchShortcut(event, shortcuts)).toBeNull();
    });

    it('does not match if modifiers differ', () => {
        const event = makeKeyEvent('KeyS');
        expect(matchShortcut(event, shortcuts)).toBeNull();
    });

    it('does not match extra modifiers', () => {
        const event = makeKeyEvent('KeyS', true, true);
        expect(matchShortcut(event, shortcuts)).toBeNull();
    });
});

describe('matchesShortcut', () => {
    it('matches on the Cyrillic layout', () => {
        const event = { code: 'KeyC', key: 'с', ctrlKey: false, shiftKey: false, altKey: false };
        expect(matchesShortcut(event as KeyboardEvent, 'C')).toBe(true);
    });

    it('does not match with an extra modifier', () => {
        expect(matchesShortcut(makeKeyEvent('KeyC', true), 'C')).toBe(false);
    });

    it('understands character keys', () => {
        expect(matchesShortcut(makeKeyEvent('BracketRight'), 'BracketRight')).toBe(true);
        expect(matchesShortcut(makeKeyEvent('Semicolon', true), 'Ctrl+Semicolon')).toBe(true);
    });

    it('an empty combination matches nothing', () => {
        expect(matchesShortcut(makeKeyEvent('KeyC'), '')).toBe(false);
    });
});

describe('sameShortcut', () => {
    it('ignores the order of modifiers and the spelling of the key', () => {
        expect(sameShortcut('Ctrl+Shift+Alt+E', 'Ctrl+Alt+Shift+E')).toBe(true);
        expect(sameShortcut('Ctrl+BracketRight', 'Ctrl+]')).toBe(true);
    });

    it('tells different modifiers apart and matches no empty binding', () => {
        expect(sameShortcut('Ctrl+Shift+E', 'Ctrl+E')).toBe(false);
        expect(sameShortcut('', '')).toBe(false);
    });
});

describe('formatShortcut', () => {
    it('replaces Control with Ctrl', () => {
        expect(formatShortcut('Control+S')).toBe('Ctrl+S');
    });

    it('replaces arrows with symbols', () => {
        expect(formatShortcut('ArrowLeft')).toBe('←');
        expect(formatShortcut('Control+Shift+ArrowDown')).toBe('Ctrl+Shift+↓');
    });

    it('shows punctuation keys as their symbol', () => {
        expect(formatShortcut('Ctrl+Equal')).toBe('Ctrl+=');
        expect(formatShortcut('Ctrl+Minus')).toBe('Ctrl+-');
        expect(formatShortcut('Ctrl+Comma')).toBe('Ctrl+,');
        expect(formatShortcut('Shift+BracketLeft')).toBe('Shift+[');
        expect(formatShortcut('Backslash')).toBe('\\');
    });

    it('marks numpad keys', () => {
        expect(formatShortcut('Ctrl+NumpadAdd')).toBe('Ctrl+Num +');
        expect(formatShortcut('Numpad7')).toBe('Num 7');
    });

    it('leaves already readable keys alone', () => {
        expect(formatShortcut('Ctrl+S')).toBe('Ctrl+S');
        expect(formatShortcut('F11')).toBe('F11');
    });

    it('does not corrupt keys whose name starts with a modifier name', () => {
        // A naive replace('Control', 'Ctrl') would turn ControlLeft into CtrlLeft.
        expect(formatShortcut('ControlLeft')).toBe('ControlLeft');
    });
});
