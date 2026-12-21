<script lang="ts">
    import {
        Button,
        Icon,
        Modal,
        Select,
        ToggleGroup,
        ToggleOption
    } from '#lib/components/ui/index.js';
    import { t } from '#lib/i18n/index.js';
    import { imageStore } from '#lib/stores/image.svelte.js';
    import { galleryStore } from '#lib/stores/gallery.svelte.js';
    import { besideCurrentImage } from '#lib/services/file-actions.js';
    import { settingsStore } from '#lib/stores/settings.svelte.js';
    import {
        previewRemoveBackground,
        releaseRemovedBackground,
        removeBackground,
        readModelsFolder,
        isLocalProcessingAvailable,
        type CutOutPreview
    } from '#lib/services/tauri/backgroundService.js';
    import { cancelBatch, nextBatchId } from '#lib/services/batch-cancel.js';
    import {
        findLocalModel,
        localModelOptions,
        pickLocalModel,
        sameRemovalParams,
        type LocalModelChoice,
        type RemovalParams
    } from '#lib/services/background-models.js';
    import {
        chooseSaveTarget,
        writeResolvingConflict
    } from '#lib/services/file-transfer.svelte.js';
    import { listen } from '@tauri-apps/api/event';
    import { createListeners } from '#lib/services/listeners.js';
    import { logError } from '#lib/services/diagnostics.js';
    import { toast } from '#lib/stores/toast.svelte.js';
    import { errorText, isCancelled, isFileChanged } from '#lib/errors.js';
    import type { BackgroundRemovalProvider, InferenceDevice } from '#lib/types/settings.js';

    interface Props {
        open?: boolean;
    }

    let { open = $bindable(false) }: Props = $props();

    let processing = $state(false);
    let error = $state('');
    let preview = $state<(CutOutPreview & { params: RemovalParams }) | null>(null);
    let showProcessed = $state(false);
    let downloadedModels = $state<{ id: string; name: string; localPath?: string | null }[]>([]);
    let localAvailable = $state<boolean | null>(null);
    let closed = $state(false);

    let provider = $state<BackgroundRemovalProvider>('local');
    let localModel = $state<LocalModelChoice>({ localModel: 'rmbg-1.4', customModelPath: null });
    let device = $state<InferenceDevice>('auto');

    let pollingAttempt = $state(0);
    let pollingMax = $state(60);
    let isPolling = $derived(processing && provider === 'carve-photos' && pollingAttempt > 0);
    let activeRequestId: number | null = null;

    const providerOptions = $derived([
        { value: 'local' as const, label: $t('settings.bgRemovalProviderLocal') },
        { value: 'remove-bg' as const, label: $t('settings.bgRemovalProviderRemoveBg') },
        { value: 'carve-photos' as const, label: $t('settings.bgRemovalProviderCarve') }
    ]);

    const availableModels = $derived(
        localModelOptions(
            downloadedModels,
            settingsStore.state.backgroundRemoval.customModelPath,
            $t('settings.bgRemovalCustomModel')
        )
    );
    let selectedModel = $derived(findLocalModel(availableModels, localModel));
    let hasLocalModel = $derived(selectedModel !== undefined);

    const modelOptions = $derived(
        availableModels.length > 0
            ? availableModels
            : [
                  {
                      value: localModel.localModel,
                      label: $t('settings.bgRemovalNoModels'),
                      disabled: true
                  }
              ]
    );

    const deviceOptions = $derived([
        { value: 'auto' as const, label: $t('settings.bgRemovalDeviceAuto') },
        { value: 'gpu' as const, label: $t('settings.bgRemovalDeviceGpu') },
        { value: 'cpu' as const, label: $t('settings.bgRemovalDeviceCpu') }
    ]);

    /** `null` while the frame on screen is another file's. */
    let shown = $derived.by(() => {
        const path = galleryStore.currentImage?.path;
        const { data } = imageStore.state;
        return path && data && imageStore.shows(path) ? { path, data } : null;
    });

    let currentParams = $derived.by((): RemovalParams | null => {
        if (!shown) return null;
        return {
            path: shown.path,
            provider,
            modelType: provider === 'local' ? localModel.localModel : undefined,
            customModelPath:
                localModel.localModel === 'custom'
                    ? (localModel.customModelPath ?? undefined)
                    : undefined,
            device
        };
    });
    /** A preview is valid only while it matches the current parameters. */
    let previewData = $derived(
        preview && currentParams && sameRemovalParams(preview.params, currentParams)
            ? preview.data
            : null
    );

    let hasImage = $derived(shown !== null);
    let displayData = $derived(showProcessed && previewData ? previewData : shown?.data);

    let canProcess = $derived(() => {
        if (!hasImage) return false;
        if (provider === 'local') {
            return localAvailable === true && hasLocalModel;
        }
        if (provider === 'remove-bg') {
            return !!settingsStore.state.backgroundRemoval.removeBgApiKey;
        }
        if (provider === 'carve-photos') {
            return !!settingsStore.state.backgroundRemoval.carvePhotosApiKey;
        }
        return false;
    });

    let errorMessage = $derived(() => {
        if (!hasImage) return $t('removeBg.noImage');
        if (provider === 'local' && localAvailable === false) {
            return $t('removeBg.localUnavailable');
        }
        if (provider === 'local' && !hasLocalModel) {
            return $t('removeBg.modelRequired');
        }
        if (provider === 'remove-bg' && !settingsStore.state.backgroundRemoval.removeBgApiKey) {
            return $t('removeBg.apiKeyRequired');
        }
        if (
            provider === 'carve-photos' &&
            !settingsStore.state.backgroundRemoval.carvePhotosApiKey
        ) {
            return $t('removeBg.apiKeyRequired');
        }
        return '';
    });

    $effect(() => {
        if (!open) {
            closed = true;
            return;
        }
        closed = false;
        provider = settingsStore.state.backgroundRemoval.provider;
        localModel = {
            localModel: settingsStore.state.backgroundRemoval.localModel,
            customModelPath: settingsStore.state.backgroundRemoval.customModelPath
        };
        device = settingsStore.state.backgroundRemoval.device;

        checkLocalAvailability();
        loadDownloadedModels();

        preview = null;
        showProcessed = false;
        error = '';
        pollingAttempt = 0;

        const listeners = createListeners();
        void listeners.add(
            () =>
                listen<{ attempt: number; maxAttempts: number; elapsedSecs: number }>(
                    'carve-polling-progress',
                    (event) => {
                        pollingAttempt = event.payload.attempt;
                        pollingMax = event.payload.maxAttempts;
                    }
                ),
            (failure) => logError('Failed to listen for carve-polling-progress', failure)
        );

        return () => {
            closed = true;
            listeners.dispose();
        };
    });

    async function checkLocalAvailability() {
        localAvailable = await isLocalProcessingAvailable();
    }

    async function loadDownloadedModels() {
        try {
            downloadedModels = (await readModelsFolder()).downloaded;
        } catch (e) {
            console.error('Failed to load downloaded models:', e);
            toast.warning($t('toast.modelListFailed'));
            downloadedModels = settingsStore.state.backgroundRemoval.downloadedModels.map((id) => ({
                id,
                name: id
            }));
        }
        localModel = pickLocalModel(availableModels, localModel)?.choice ?? localModel;
    }

    /** The backend reads the provider key from the settings file, so a cloud request waits for it. */
    async function keySaved(params: RemovalParams): Promise<boolean> {
        if (params.provider === 'local' || (await settingsStore.flush())) return true;
        error = $t('toast.settingsSaveFailed');
        return false;
    }

    async function handleProcess() {
        const params = currentParams;
        if (!params || !canProcess()) return;

        processing = true;
        error = '';
        pollingAttempt = 0;
        const requestId = nextBatchId();
        activeRequestId = requestId;

        try {
            if (!(await keySaved(params))) return;
            const result = await previewRemoveBackground({
                ...params,
                requestId,
                maxPreviewSize: 1024
            });

            if (closed) return;
            preview = { ...result, params };
            showProcessed = true;
        } catch (e) {
            if (closed) return;
            if (!isCancelled(e)) {
                error = errorText(e);
                toast.error($t('toast.backgroundRemovalFailed'));
            }
        } finally {
            processing = false;
            activeRequestId = null;
        }
    }

    async function handleSaveAs() {
        const currentImage = galleryStore.currentImage;
        if (!currentImage || !preview || previewData === null) return;
        const { params, revision: previewed } = preview;

        processing = true;
        error = '';
        const requestId = nextBatchId();
        activeRequestId = requestId;

        try {
            const baseName = currentImage.name.replace(/\.[^.]+$/, '');
            const defaultName = `${baseName}_nobg.png`;

            const destination = await chooseSaveTarget({
                defaultPath: besideCurrentImage(defaultName),
                filters: [{ name: 'PNG Image', extensions: ['png'] }]
            });

            if (destination && (await keySaved(params))) {
                const removed = await writeResolvingConflict(
                    params.path,
                    destination,
                    (target, existing) =>
                        removeBackground({
                            ...params,
                            requestId,
                            previewed,
                            outputPath: target,
                            existing
                        })
                );

                if (closed || !removed) return;
                open = false;
                toast.success($t('toast.backgroundRemoved'));
            }
        } catch (e) {
            // The preview shows a picture the file no longer holds.
            if (isFileChanged(e)) preview = null;
            if (!isCancelled(e)) {
                error = errorText(e);
                toast.error($t('toast.backgroundRemovalFailed'));
            }
        } finally {
            processing = false;
            activeRequestId = null;
            void releaseRemovedBackground(requestId).catch((e) =>
                logError('Failed to release the removed background', e)
            );
        }
    }

    function handleCancel() {
        if (activeRequestId !== null) cancelBatch(activeRequestId);
    }
</script>

<Modal bind:open title={$t('removeBg.title')} icon="removeBackground" busy={processing}>
    <div class="removebg-container">
        {#if error}
            <div class="error-message">{error}</div>
        {/if}

        <div class="preview-area">
            {#if processing}
                <div class="processing-overlay">
                    <div class="spinner"></div>
                    <span>{$t('removeBg.processing')}</span>
                    {#if isPolling}
                        <div class="polling-progress">
                            <div class="polling-bar">
                                <div
                                    class="polling-fill"
                                    style="width: {(pollingAttempt / pollingMax) * 100}%"
                                ></div>
                            </div>
                            <span class="polling-text">{pollingAttempt}/{pollingMax}</span>
                        </div>
                    {/if}
                    <Button size="sm" class="cancel-btn" onclick={handleCancel}>
                        {$t('common.cancel')}
                    </Button>
                </div>
            {/if}

            {#if displayData}
                <div class="preview-image-container">
                    <img
                        src={displayData}
                        alt={$t('removeBg.preview')}
                        class="preview-image"
                        class:checkerboard={showProcessed && previewData}
                    />
                </div>
            {:else}
                <div class="no-image">
                    {$t('removeBg.noImage')}
                </div>
            {/if}
        </div>

        {#if previewData}
            <div class="view-toggle">
                <ToggleGroup
                    value={showProcessed}
                    onchange={(processed) => (showProcessed = processed)}
                    label={$t('removeBg.preview')}
                    variant="plain"
                >
                    <ToggleOption value={false}>{$t('removeBg.showOriginal')}</ToggleOption>
                    <ToggleOption value={true}>{$t('removeBg.showProcessed')}</ToggleOption>
                </ToggleGroup>
            </div>
        {/if}

        <div class="section">
            <span class="section-label">{$t('removeBg.quickSettings')}</span>
            <div class="quick-settings">
                <div class="setting-row">
                    <span class="setting-row-label">{$t('settings.bgRemovalProvider')}</span>
                    <Select
                        value={provider}
                        options={providerOptions}
                        label={$t('settings.bgRemovalProvider')}
                        onchange={(value) => (provider = value)}
                    />
                </div>

                {#if provider === 'local'}
                    <div class="setting-row">
                        <span class="setting-row-label">{$t('settings.bgRemovalLocalModel')}</span>
                        <Select
                            value={selectedModel?.value ?? localModel.localModel}
                            options={modelOptions}
                            label={$t('settings.bgRemovalLocalModel')}
                            disabled={availableModels.length === 0}
                            onchange={(value) => {
                                const option = availableModels.find(
                                    (candidate) => candidate.value === value
                                );
                                if (option) localModel = option.choice;
                            }}
                        />
                    </div>

                    <div class="setting-row">
                        <span class="setting-row-label">{$t('settings.bgRemovalDevice')}</span>
                        <Select
                            value={device}
                            options={deviceOptions}
                            label={$t('settings.bgRemovalDevice')}
                            onchange={(value) => (device = value)}
                        />
                    </div>
                {/if}
            </div>
        </div>

        {#if errorMessage()}
            <div class="validation-message">
                <Icon name="alert" size={16} />
                <span>{errorMessage()}</span>
            </div>
        {/if}

        {#if hasImage && !imageStore.state.format.toLowerCase().includes('png')}
            <div class="info-message">
                <Icon name="info" size={14} />
                <span>{$t('removeBg.willSaveAsPng')}</span>
            </div>
        {/if}
    </div>

    {#snippet footer()}
        <Button icon="close" onclick={() => (open = false)} disabled={processing}>
            {$t('common.cancel')}
        </Button>
        {#if !previewData}
            <Button
                variant="primary"
                icon="removeBackground"
                onclick={handleProcess}
                disabled={processing || !canProcess()}
            >
                {processing ? $t('removeBg.processing') : $t('removeBg.apply')}
            </Button>
        {:else}
            <Button variant="primary" icon="saveAs" onclick={handleSaveAs} disabled={processing}>
                {processing ? $t('removeBg.processing') : $t('removeBg.saveAs')}
            </Button>
        {/if}
    {/snippet}
</Modal>

<style>
    .removebg-container {
        width: 500px;
        display: flex;
        flex-direction: column;
        gap: var(--space-lg);
        color: var(--text-primary);

        /* `plain` has no backing, which the large preview toggle needs. */
        --toggle-bg-hover: var(--bg-secondary);
        --toggle-bg-active: var(--bg-tertiary);
    }

    .error-message {
        padding: var(--space-md);
        background: color-mix(in srgb, var(--danger) 15%, transparent);
        border: 1px solid var(--danger);
        border-radius: var(--radius-lg);
        color: var(--danger);
        font-size: var(--font-md);
    }

    .preview-area {
        position: relative;
        width: 100%;
        aspect-ratio: 4 / 3;
        background: var(--bg-secondary);
        border-radius: var(--radius-lg);
        overflow: hidden;
        display: flex;
        align-items: center;
        justify-content: center;
    }

    .preview-image-container {
        width: 100%;
        height: 100%;
        display: flex;
        align-items: center;
        justify-content: center;
    }

    .preview-image {
        max-width: 100%;
        max-height: 100%;
        object-fit: contain;
    }

    .preview-image.checkerboard {
        background-image:
            linear-gradient(45deg, var(--checker-dark) 25%, transparent 25%),
            linear-gradient(-45deg, var(--checker-dark) 25%, transparent 25%),
            linear-gradient(45deg, transparent 75%, var(--checker-dark) 75%),
            linear-gradient(-45deg, transparent 75%, var(--checker-dark) 75%);
        background-size: 16px 16px;
        background-position:
            0 0,
            0 8px,
            8px -8px,
            -8px 0px;
        background-color: var(--checker-light);
    }

    .no-image {
        color: var(--text-secondary);
        font-size: var(--font-lg);
    }

    /* The overlay is dark in both themes, so everything on it uses --on-dark-*. */
    .processing-overlay {
        position: absolute;
        inset: 0;
        background: var(--on-dark-scrim);
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        gap: var(--space-lg);
        z-index: 10;
    }

    .spinner {
        width: 40px;
        height: 40px;
        border: 3px solid var(--on-dark-dim);
        border-top-color: var(--on-dark);
        border-radius: var(--radius-round);
        animation: rinva-spin 0.8s linear infinite;
    }

    .processing-overlay span {
        color: var(--on-dark);
        font-size: var(--font-lg);
    }

    .polling-progress {
        display: flex;
        align-items: center;
        gap: var(--space-sm);
        width: 200px;
    }

    .polling-bar {
        flex: 1;
        height: 4px;
        background: var(--on-dark-track);
        border-radius: var(--radius-xs);
        overflow: hidden;
    }

    .polling-fill {
        height: 100%;
        background: var(--on-dark-progress);
        border-radius: var(--radius-xs);
        transition: width var(--duration-slower);
    }

    .polling-text {
        font-size: var(--font-sm);
        color: var(--on-dark-muted);
        white-space: nowrap;
    }

    .processing-overlay :global(.cancel-btn) {
        --btn-secondary-bg: var(--on-dark-fill-hover);
        --btn-secondary-fg: var(--on-dark);
        --btn-secondary-bg-hover: var(--on-dark-fill-active);

        margin-top: var(--space-2xs);
    }

    .view-toggle {
        display: flex;
        gap: var(--space-sm);
        justify-content: center;
    }

    .view-toggle :global(.toggle-option) {
        flex: 1;
        max-width: 150px;
    }

    .section {
        display: flex;
        flex-direction: column;
        gap: var(--space-sm);
    }

    .section-label {
        font-size: var(--font-sm);
        font-weight: var(--weight-semibold);
        color: var(--text-secondary);
        text-transform: uppercase;
        letter-spacing: 0.5px;
    }

    .quick-settings {
        display: flex;
        flex-direction: column;
        gap: var(--space-md);
    }

    .setting-row {
        display: flex;
        align-items: center;
        gap: var(--space-lg);
    }

    .setting-row-label {
        flex: 0 0 140px;
        font-size: var(--font-md);
        color: var(--text-secondary);
    }

    .setting-row :global(.select) {
        flex: 1;
    }

    .validation-message {
        display: flex;
        align-items: center;
        gap: var(--space-sm);
        padding: var(--space-sm) var(--space-md);
        background: color-mix(in srgb, var(--warning) 10%, transparent);
        border: 1px solid color-mix(in srgb, var(--warning) 30%, transparent);
        border-radius: var(--radius-md);
        color: var(--warning);
        font-size: var(--font-md);
    }

    .validation-message :global(svg) {
        flex-shrink: 0;
    }

    .info-message {
        display: flex;
        align-items: center;
        gap: var(--space-sm);
        padding: var(--space-sm) var(--space-md);
        background: color-mix(in srgb, var(--accent) 6%, transparent);
        border-radius: var(--radius-md);
        color: var(--text-secondary);
        font-size: var(--font-sm);
    }

    .info-message :global(svg) {
        flex-shrink: 0;
    }
</style>
