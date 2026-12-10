type Fields = Record<string, unknown>;

function isFields(value: unknown): value is Fields {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function overlayFields(before: Fields, after: Fields, target: Fields): boolean {
    let changed = false;
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
        const was = before[key];
        const now = after[key];
        const into = target[key];
        if (isFields(was) && isFields(now) && isFields(into)) {
            if (overlayFields(was, now, into)) changed = true;
            continue;
        }
        if (JSON.stringify(was) === JSON.stringify(now)) continue;
        if (now === undefined) delete target[key];
        else target[key] = structuredClone(now);
        changed = true;
    }
    return changed;
}

/**
 * Copies onto `target` every value that differs between `before` and `after`, arrays whole.
 * `true` when anything was copied.
 */
export function overlayChanges<T extends object>(before: T, after: T, target: T): boolean {
    return overlayFields(before as Fields, after as Fields, target as Fields);
}
