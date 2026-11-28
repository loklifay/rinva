import { mockIPC, mockWindows } from '@tauri-apps/api/mocks';
import { defaultSettings } from '#lib/types/index.js';
import type { AppSettings } from '#lib/types/index.js';

type Patch = { [key: string]: unknown };

function isRecord(value: unknown): value is Patch {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function merge(target: Patch, patch: Patch): void {
    for (const [key, value] of Object.entries(patch)) {
        const current = target[key];
        if (isRecord(current) && isRecord(value)) merge(current, value);
        else target[key] = value;
    }
}

/**
 * Autosave is off so its timer does not write a draft mid-capture. The scenario override from
 * `?settings=` is applied on top.
 */
function visualSettings(): AppSettings {
    const settings = structuredClone(defaultSettings);
    merge(settings as unknown as Patch, {
        appearance: { language: 'ru', theme: 'dark' },
        designer: { marchingAntsSpeed: 0, autosaveEnabled: false }
    });
    const raw = new URLSearchParams(location.search).get('settings');
    if (raw) merge(settings as unknown as Patch, JSON.parse(raw) as Patch);
    return settings;
}

/**
 * Backend reply while the library file does not exist: a four-byte JSON header length
 * followed by the header.
 */
function emptyProjectReply(): ArrayBuffer {
    const header = new TextEncoder().encode(JSON.stringify({ manifest: null, blobs: [] }));
    const reply = new Uint8Array(4 + header.length);
    new DataView(reply.buffer).setUint32(0, header.length, true);
    reply.set(header, 4);
    return reply.buffer;
}

/** An unknown command answers `null` and shows up in the run log. */
const RESPONSES: Record<string, () => unknown> = {
    load_settings: visualSettings,
    set_resident_mode: () => null,
    set_app_icon: () => null,
    log_frontend: () => null,
    is_local_processing_available: () => false,
    designer_recovery_saved_at: () => null,
    load_designer_library: emptyProjectReply,
    'plugin:window|is_fullscreen': () => false,
    'plugin:window|is_maximized': () => false
};

mockWindows('main');
mockIPC(
    (command) => {
        const respond = RESPONSES[command];
        if (respond) return respond();
        console.debug(`[visual] unmocked command: ${command}`);
        return null;
    },
    { shouldMockEvents: true }
);
