import type { RemoveBackgroundOptions } from '#lib/services/tauri/backgroundService.js';
import type { LocalModelType } from '#lib/types/settings.js';

/** Inputs that determine the background-removal result; excludes request id and output path. */
export type RemovalParams = Omit<RemoveBackgroundOptions, 'requestId' | 'outputPath'>;

/**
 * A preview can be saved only while the params are unchanged; otherwise "Save as"
 * would write something other than what was shown.
 */
export function sameRemovalParams(a: RemovalParams, b: RemovalParams): boolean {
    return (
        a.path === b.path &&
        a.provider === b.provider &&
        a.modelType === b.modelType &&
        a.customModelPath === b.customModelPath &&
        a.device === b.device
    );
}

export interface LocalModelOption {
    value: LocalModelType;
    label: string;
}

/**
 * Background-removal models available locally: downloaded ones plus the custom file if set.
 * Shared by the settings tab and the removal dialog so both offer the same choices.
 */
export function localModelOptions(
    downloaded: readonly { id: string; name: string }[],
    customModelPath: string | null | undefined,
    customLabel: string
): LocalModelOption[] {
    return [
        ...downloaded.map((model) => ({ value: model.id as LocalModelType, label: model.name })),
        ...(customModelPath ? [{ value: 'custom' as const, label: customLabel }] : [])
    ];
}

/** The preferred model if available, otherwise the first available one. */
export function pickLocalModel(
    options: readonly LocalModelOption[],
    preferred: LocalModelType
): LocalModelType | null {
    if (options.some((option) => option.value === preferred)) return preferred;
    return options[0]?.value ?? null;
}
