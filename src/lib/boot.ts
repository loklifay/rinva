import type { AppSettings } from '#lib/types/index.js';

/** Boot payload injected by Rust through `initialization_script` before HTML parsing; avoids IPC on cold start. */
export interface RinvaBoot {
    file: string | null;
    warm: boolean;
    theme: 'dark' | 'light';
    /** `null` once the settings have been taken. */
    settings: AppSettings | null;
}

declare global {
    interface Window {
        __RINVA_BOOT__?: RinvaBoot;
        /** Boot file requested ahead of the page, freed by {@link releaseWarmFrame}. */
        __RINVA_WARM__?: HTMLImageElement;
    }
}

/** The boot script checks the same marker before it requests the boot file. */
export const SEEN_MARKER = 'rinva.bootPayloadSeen';

let reloadedDocument: boolean | undefined;

/**
 * After `location.reload()` the script republishes the payload captured at window creation,
 * which is stale. The `sessionStorage` marker survives a reload but not a window re-creation.
 */
function isReloadedDocument(): boolean {
    if (reloadedDocument === undefined) {
        try {
            reloadedDocument = sessionStorage.getItem(SEEN_MARKER) !== null;
            sessionStorage.setItem(SEEN_MARKER, '1');
        } catch {
            reloadedDocument = false;
        }
    }
    return reloadedDocument;
}

export function getBoot(): RinvaBoot | null {
    if (typeof window === 'undefined' || isReloadedDocument()) return null;
    return window.__RINVA_BOOT__ ?? null;
}

/** Once a frame is on screen, the warmed copy only holds memory. */
export function releaseWarmFrame(): void {
    delete window.__RINVA_WARM__;
}

/** Single use: later calls return `null`. */
export function takeBootFile(): string | null {
    const boot = getBoot();
    if (!boot?.file) return null;
    const file = boot.file;
    boot.file = null;
    return file;
}

/**
 * Single use: later calls return `null`, so a `load()` after a settings import
 * does not read the stale payload.
 */
export function takeBootSettings(): AppSettings | null {
    const boot = getBoot();
    if (!boot?.settings) return null;
    const settings = boot.settings;
    boot.settings = null;
    return settings;
}
