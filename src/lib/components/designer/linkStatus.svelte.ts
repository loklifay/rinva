import { pathKey } from '#lib/paths.js';
import type { SmartLink } from '#lib/types/designer.js';

/** Link files that could not be read this session, keyed by path. Never saved or undoable. */
const missing = $state<Record<string, boolean>>({});

export function isLinkMissing(link: SmartLink): boolean {
    return missing[pathKey(link.path)] === true;
}

export function markLink(path: string, available: boolean): void {
    const key = pathKey(path);
    if (available) delete missing[key];
    else missing[key] = true;
}
