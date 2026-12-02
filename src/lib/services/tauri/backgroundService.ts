import { invoke } from '@tauri-apps/api/core';
import { reportOwnWrites } from '#lib/services/own-writes.js';
import { assetSrc, withAssetSrc } from './asset';
import type {
    BackgroundRemovalProvider,
    LocalModelType,
    InferenceDevice
} from '#lib/types/settings.js';
import type { ImageData } from '#lib/types/index.js';
import type { ExistingDestination } from './fileService';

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

export interface RemoveBackgroundOptions {
    /** Id from `nextBatchId()`; the operation is cancelled by it. */
    requestId: number;
    path: string;
    provider: BackgroundRemovalProvider;
    modelType?: LocalModelType;
    customModelPath?: string;
    device?: InferenceDevice;
    outputPath?: string;
    /** What writing to `outputPath` does with a file already there, `refuse` when omitted. */
    existing?: ExistingDestination;
}

export interface PreviewRemoveBackgroundOptions extends RemoveBackgroundOptions {
    maxPreviewSize?: number;
}

/** Whether the ONNX plugin is loaded. */
export async function isLocalProcessingAvailable(): Promise<boolean> {
    return await invoke<boolean>('is_local_processing_available');
}

export async function removeBackground(options: RemoveBackgroundOptions): Promise<ImageData> {
    const result = await invoke<ImageData>('remove_background', {
        requestId: options.requestId,
        path: options.path,
        provider: options.provider,
        modelType: options.modelType,
        customModelPath: options.customModelPath,
        device: options.device,
        outputPath: options.outputPath,
        existing: options.existing
    });

    if (options.outputPath) reportOwnWrites([options.outputPath]);
    return withAssetSrc(result);
}

export async function previewRemoveBackground(
    options: PreviewRemoveBackgroundOptions
): Promise<string> {
    const result = await invoke<string>('preview_remove_background', {
        requestId: options.requestId,
        path: options.path,
        provider: options.provider,
        modelType: options.modelType,
        customModelPath: options.customModelPath,
        device: options.device,
        maxPreviewSize: options.maxPreviewSize ?? 800
    });

    return assetSrc(result);
}

export async function downloadModel(requestId: number, modelId: string): Promise<string> {
    return await invoke<string>('download_model', { requestId, modelId });
}

export async function listAvailableModels(): Promise<ModelInfo[]> {
    return await invoke<ModelInfo[]>('list_available_models');
}

/** Lists the models folder from the saved settings. Flush the settings after changing it. */
export async function listDownloadedModels(): Promise<ModelInfo[]> {
    return await invoke<ModelInfo[]>('list_downloaded_models');
}

export async function deleteModel(modelPath: string): Promise<void> {
    return await invoke('delete_model', { modelPath });
}

export async function getModelsDir(): Promise<string> {
    return await invoke<string>('get_models_dir');
}
