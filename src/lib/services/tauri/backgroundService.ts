import { invoke } from '@tauri-apps/api/core';
import { reportOwnWrites } from '#lib/services/own-writes.js';
import { assetSrc, withAssetSrc } from './asset';
import type {
    BackgroundRemovalProvider,
    LocalModelType,
    InferenceDevice
} from '#lib/types/settings.js';
import type { ImageData } from '#lib/types/index.js';
import type { ExistingDestination, FileRevision } from './fileService';

export type { ImageData };

export interface ModelInfo {
    id: string;
    name: string;
    sizeBytes: number;
    downloadUrl: string;
    description: string;
    downloaded: boolean;
    localPath: string | null;
}

export interface ModelsFolder {
    directory: string;
    /** Models offered for download, with the ones already in the folder marked. */
    catalog: ModelInfo[];
    /** Catalog models in the folder, then its other `.onnx` files. */
    downloaded: ModelInfo[];
}

export interface CutOutOptions {
    /** Id from `nextBatchId()`; the operation is cancelled by it. */
    requestId: number;
    path: string;
    provider: BackgroundRemovalProvider;
    modelType?: LocalModelType;
    customModelPath?: string;
    device?: InferenceDevice;
}

export interface CutOutPreview {
    data: string;
    revision: FileRevision;
}

export interface RemoveBackgroundOptions extends CutOutOptions {
    /** Version the user saw. Another one fails with `file.changed`. */
    previewed: FileRevision;
    outputPath: string;
    /** What writing to `outputPath` does with a file already there, `refuse` when omitted. */
    existing?: ExistingDestination;
}

export interface PreviewRemoveBackgroundOptions extends CutOutOptions {
    maxPreviewSize?: number;
}

/** Whether the ONNX plugin is loaded. */
export async function isLocalProcessingAvailable(): Promise<boolean> {
    return await invoke<boolean>('is_local_processing_available');
}

/**
 * After a name conflict the backend keeps the result, and a call with the same `requestId` writes
 * it under another name. {@link releaseRemovedBackground} frees it when no call follows.
 */
export async function removeBackground(options: RemoveBackgroundOptions): Promise<ImageData> {
    const result = await invoke<ImageData>('remove_background', {
        requestId: options.requestId,
        path: options.path,
        provider: options.provider,
        modelType: options.modelType,
        customModelPath: options.customModelPath,
        device: options.device,
        previewed: options.previewed,
        outputPath: options.outputPath,
        existing: options.existing
    });

    reportOwnWrites([options.outputPath]);
    return withAssetSrc(result);
}

export async function releaseRemovedBackground(requestId: number): Promise<void> {
    await invoke('release_removed_background', { requestId });
}

export async function previewRemoveBackground(
    options: PreviewRemoveBackgroundOptions
): Promise<CutOutPreview> {
    const result = await invoke<CutOutPreview>('preview_remove_background', {
        requestId: options.requestId,
        path: options.path,
        provider: options.provider,
        modelType: options.modelType,
        customModelPath: options.customModelPath,
        device: options.device,
        maxPreviewSize: options.maxPreviewSize ?? 800
    });

    return { ...result, data: assetSrc(result.data) };
}

export async function downloadModel(requestId: number, modelId: string): Promise<string> {
    return await invoke<string>('download_model', { requestId, modelId });
}

/** Reads the folder named by the saved settings. Flush the settings after changing it. */
export async function readModelsFolder(): Promise<ModelsFolder> {
    return await invoke<ModelsFolder>('read_models_folder');
}

export async function deleteModel(modelPath: string): Promise<void> {
    return await invoke('delete_model', { modelPath });
}
