export interface KeyCombo {
    code: string;
    ctrl?: boolean;
    shift?: boolean;
    alt?: boolean;
}

/** `matchShortcut` parses every shortcut on each keydown; combos are read-only. */
const parseCache = new Map<string, KeyCombo | null>();

export function parseShortcut(shortcut: string): KeyCombo | null {
    const cached = parseCache.get(shortcut);
    if (cached !== undefined) return cached;
    const combo = parseShortcutUncached(shortcut);
    parseCache.set(shortcut, combo);
    return combo;
}

function parseShortcutUncached(shortcut: string): KeyCombo | null {
    if (!shortcut) return null;

    const parts = shortcut.split('+');
    const combo: KeyCombo = { code: '' };

    for (const part of parts) {
        const normalized = part.trim();
        if (normalized === 'Ctrl') {
            combo.ctrl = true;
        } else if (normalized === 'Shift') {
            combo.shift = true;
        } else if (normalized === 'Alt') {
            combo.alt = true;
        } else {
            combo.code = normalizeKeyCode(normalized);
        }
    }

    return combo.code ? combo : null;
}

function normalizeKeyCode(key: string): string {
    if (
        key.startsWith('Key') ||
        key.startsWith('Digit') ||
        key.startsWith('Arrow') ||
        key.startsWith('F1') ||
        key === 'Home' ||
        key === 'End' ||
        key === 'Delete' ||
        key === 'Backspace' ||
        key === 'Escape' ||
        key === 'Enter' ||
        key === 'Space' ||
        key === 'Tab' ||
        key === 'Equal' ||
        key === 'Minus' ||
        key === 'Comma'
    ) {
        return key;
    }

    if (/^[A-Z]$/i.test(key)) {
        return `Key${key.toUpperCase()}`;
    }

    if (/^[0-9]$/.test(key)) {
        return `Digit${key}`;
    }

    if (key === 'Left' || key === 'ArrowLeft') return 'ArrowLeft';
    if (key === 'Right' || key === 'ArrowRight') return 'ArrowRight';
    if (key === 'Up' || key === 'ArrowUp') return 'ArrowUp';
    if (key === 'Down' || key === 'ArrowDown') return 'ArrowDown';

    if (key === '+' || key === '=') return 'Equal';
    if (key === '-') return 'Minus';
    if (key === ',') return 'Comma';
    if (key === '.') return 'Period';
    if (key === '/') return 'Slash';
    if (key === '\\') return 'Backslash';
    if (key === '[') return 'BracketLeft';
    if (key === ']') return 'BracketRight';

    if (/^F\d+$/i.test(key)) {
        return key.toUpperCase();
    }

    return key;
}

/**
 * Matches an event to a combo by physical key (`event.code`). `event.key` depends on the
 * layout and yields the Cyrillic U+0441 instead of "c".
 */
export function matchesShortcut(event: KeyboardEvent, shortcut: string): boolean {
    const combo = parseShortcut(shortcut);
    if (!combo) return false;

    return sameCombo(combo, {
        code: event.code,
        ctrl: event.ctrlKey,
        shift: event.shiftKey,
        alt: event.altKey
    });
}

function sameCombo(left: KeyCombo, right: KeyCombo): boolean {
    return (
        left.code === right.code &&
        !!left.ctrl === !!right.ctrl &&
        !!left.shift === !!right.shift &&
        !!left.alt === !!right.alt
    );
}

/** Whether two spellings, for example with modifiers in another order, name the same keys. */
export function sameShortcut(left: string, right: string): boolean {
    const [first, second] = [parseShortcut(left), parseShortcut(right)];
    return first !== null && second !== null && sameCombo(first, second);
}

export function matchShortcut<Action extends string>(
    event: KeyboardEvent,
    shortcuts: { readonly [action in Action]: string }
): Action | null {
    for (const action in shortcuts) {
        if (matchesShortcut(event, shortcuts[action])) {
            return action;
        }
    }
    return null;
}

/**
 * Symbol keys are labeled with their US-layout character. Numpad keys get a `Num` prefix
 * so `Num 1` differs from `1` above the letters.
 */
const SHORTCUT_LABELS: Record<string, string> = {
    Control: 'Ctrl',
    ArrowLeft: '←',
    ArrowRight: '→',
    ArrowUp: '↑',
    ArrowDown: '↓',
    Equal: '=',
    Minus: '-',
    Comma: ',',
    Period: '.',
    Slash: '/',
    Backslash: '\\',
    BracketLeft: '[',
    BracketRight: ']',
    Semicolon: ';',
    Quote: "'",
    Backquote: '`',
    NumpadAdd: 'Num +',
    NumpadSubtract: 'Num -',
    NumpadMultiply: 'Num *',
    NumpadDivide: 'Num /',
    NumpadDecimal: 'Num .',
    NumpadEnter: 'Num Enter'
};

function labelOf(part: string): string {
    const label = SHORTCUT_LABELS[part];
    if (label) return label;
    const numpadDigit = /^Numpad(\d)$/.exec(part);
    return numpadDigit ? `Num ${numpadDigit[1]}` : part;
}

/** A formatted label cannot be split on "+": the plus can be part of it (`Num +`). */
export function shortcutParts(shortcut: string): string[] {
    return shortcut ? shortcut.split('+').map(labelOf) : [];
}

export function formatShortcut(shortcut: string): string {
    return shortcutParts(shortcut).join('+');
}
