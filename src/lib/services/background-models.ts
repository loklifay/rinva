import type { RemoveBackgroundOptions } from '#lib/services/tauri/backgroundService.js';
import { samePath } from '#lib/paths.js';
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

/** A model as the settings store it: a catalog id, or `custom` with the model file. */
export interface LocalModelChoice {
    localModel: LocalModelType;
    customModelPath: string | null;
}

export interface LocalModelOption {
    /** A catalog id, or the path of a custom model file. */
    value: string;
    label: string;
    choice: LocalModelChoice;
}

type CatalogModel = Exclude<LocalModelType, 'custom'>;

const CATALOG_MODELS: readonly string[] = [
    'rmbg-1.4',
    'birefnet',
    'u2net',
    'u2net-lite',
    'isnet'
] satisfies CatalogModel[];

function isCatalogModel(id: string): id is CatalogModel {
    return CATALOG_MODELS.includes(id);
}

/**
 * Local background-removal models: downloaded catalog models, other files of the models folder
 * and the custom file, the same in the settings tab and the removal dialog.
 */
export function localModelOptions(
    downloaded: readonly { id: string; name: string; localPath?: string | null }[],
    customModelPath: string | null | undefined,
    customLabel: string
): LocalModelOption[] {
    const kept = customModelPath ?? null;
    const options = downloaded.flatMap(({ id, name, localPath }): LocalModelOption[] => {
        if (isCatalogModel(id)) {
            return [{ value: id, label: name, choice: { localModel: id, customModelPath: kept } }];
        }
        if (!localPath) return [];
        return [
            {
                value: localPath,
                label: name,
                choice: { localModel: 'custom', customModelPath: localPath }
            }
        ];
    });
    if (customModelPath && !options.some((option) => samePath(option.value, customModelPath))) {
        options.push({
            value: customModelPath,
            label: customLabel,
            choice: { localModel: 'custom', customModelPath }
        });
    }
    return options;
}

/** The option for a stored choice. A custom file matches under any spelling of its path. */
export function findLocalModel(
    options: readonly LocalModelOption[],
    choice: LocalModelChoice
): LocalModelOption | undefined {
    if (choice.localModel !== 'custom') {
        return options.find((option) => option.value === choice.localModel);
    }
    const path = choice.customModelPath;
    return path
        ? options.find(
              (option) => option.choice.localModel === 'custom' && samePath(option.value, path)
          )
        : undefined;
}

/** The preferred model if available, otherwise the first available one. */
export function pickLocalModel(
    options: readonly LocalModelOption[],
    preferred: LocalModelChoice
): LocalModelOption | null {
    return findLocalModel(options, preferred) ?? options[0] ?? null;
}
