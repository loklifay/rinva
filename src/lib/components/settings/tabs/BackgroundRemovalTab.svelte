<script lang="ts">
    import {
        Button,
        CloseIcon,
        Icon,
        IconButton,
        Select,
        ToggleGroup,
        ToggleOption
    } from '#lib/components/ui/index.js';
    import { locale, t } from '#lib/i18n/index.js';
    import { settingsStore } from '#lib/stores/settings.svelte.js';
    import { listen } from '@tauri-apps/api/event';
    import { createListeners } from '#lib/services/listeners.js';
    import { open } from '@tauri-apps/plugin-dialog';
    import { onMount } from 'svelte';
    import {
        listAvailableModels,
        listDownloadedModels,
        downloadModel,
        deleteModel,
        getModelsDir,
        isLocalProcessingAvailable,
        type ModelInfo
    } from '#lib/services/tauri/backgroundService.js';
    import { formatFileSize } from '#lib/utils.js';
    import type { BackgroundRemovalProvider } from '#lib/types/index.js';
    import { errorText, isCancelled } from '#lib/errors.js';
    import { toast } from '#lib/stores/toast.svelte.js';
    import { cancelBatch, nextBatchId } from '#lib/services/batch-cancel.js';
    import { localModelOptions } from '#lib/services/background-models.js';
    import SettingsSection from '../SettingsSection.svelte';
    import SettingRow from '../SettingRow.svelte';

    /**
     * The API key can be entered but is never displayed: storage holds ciphertext that only the
     * provider request on the Rust side decrypts.
     */
    type CloudProvider = Exclude<BackgroundRemovalProvider, 'local'>;

    const CLOUD_PROVIDERS: Record<
        CloudProvider,
        {
            name: string;
            descriptionKey: string;
            url: string;
            stored: () => string | null;
            store: (plain: string | null) => Promise<void>;
        }
    > = {
        'remove-bg': {
            name: 'remove.bg',
            descriptionKey: 'settings.bgRemovalRemoveBgApiDesc',
            url: 'https://www.remove.bg/api',
            stored: () => settingsStore.state.backgroundRemoval.removeBgApiKey,
            store: (plain) => settingsStore.setBackgroundRemovalRemoveBgApiKey(plain)
        },
        'carve-photos': {
            name: 'carve.photos',
            descriptionKey: 'settings.bgRemovalCarveApiDesc',
            url: 'https://carve.photos/api',
            stored: () => settingsStore.state.backgroundRemoval.carvePhotosApiKey,
            store: (plain) => settingsStore.setBackgroundRemovalCarvePhotosApiKey(plain)
        }
    };

    /** One draft per provider, so switching does not carry a key over. */
    let drafts = $state<Record<CloudProvider, string>>({ 'remove-bg': '', 'carve-photos': '' });

    let cloudProvider = $derived.by((): CloudProvider | null => {
        const provider = settingsStore.state.backgroundRemoval.provider;
        return provider === 'local' ? null : provider;
    });

    async function saveKey(provider: CloudProvider) {
        const draft = drafts[provider].trim();
        if (!draft) return;
        try {
            await CLOUD_PROVIDERS[provider].store(draft);
            drafts[provider] = '';
        } catch (e) {
            // Outside Windows there is no encryption backend, so the key is not saved.
            toast.error(`${$t('settings.bgRemovalApiKeySaveFailed')}: ${errorText(e)}`);
        }
    }

    async function clearKey(provider: CloudProvider) {
        await CLOUD_PROVIDERS[provider].store(null);
        drafts[provider] = '';
    }

    let availableModels = $state<ModelInfo[]>([]);
    let downloadedModels = $state<ModelInfo[]>([]);
    let modelOptions = $derived(
        localModelOptions(
            downloadedModels,
            settingsStore.state.backgroundRemoval.customModelPath,
            $t('settings.bgRemovalCustomModel')
        )
    );
    let modelsDir = $state<string>('');
    let downloadingModel = $state<string | null>(null);
    let downloadProgress = $state<number>(0);
    let downloadRequestId: number | null = null;
    let loading = $state(false);
    let error = $state<string | null>(null);
    let localProcessingAvailable = $state<boolean | null>(null);

    let removeBgShortcut = $derived((settingsStore.state.shortcuts.removeBackground ?? '').trim());

    onMount(() => {
        const listeners = createListeners();
        void listeners.add(
            () =>
                listen<{ modelId: string; progress: number }>(
                    'model-download-progress',
                    (event) => {
                        if (event.payload.modelId === downloadingModel) {
                            downloadProgress = event.payload.progress;
                        }
                    }
                ),
            (e) => console.error('Failed to listen for model-download-progress:', e)
        );

        void (async () => {
            localProcessingAvailable = await isLocalProcessingAvailable();
            await loadModels();
        })();

        return () => listeners.dispose();
    });

    async function loadModels() {
        loading = true;
        error = null;
        try {
            [availableModels, downloadedModels, modelsDir] = await Promise.all([
                listAvailableModels(),
                listDownloadedModels(),
                getModelsDir()
            ]);
        } catch (e) {
            error = errorText(e);
        } finally {
            loading = false;
        }
    }

    async function handleDownloadModel(modelId: string) {
        downloadingModel = modelId;
        downloadProgress = 0;
        error = null;
        const requestId = nextBatchId();
        downloadRequestId = requestId;

        try {
            await downloadModel(requestId, modelId);
            settingsStore.addBackgroundRemovalDownloadedModel(modelId);
            await loadModels();
        } catch (e) {
            // A partial download is kept and the next attempt resumes it.
            if (!isCancelled(e)) error = errorText(e);
        } finally {
            downloadingModel = null;
            downloadProgress = 0;
            downloadRequestId = null;
        }
    }

    function handleCancelDownload() {
        if (downloadRequestId !== null) cancelBatch(downloadRequestId);
    }

    async function handleDeleteModel(model: ModelInfo) {
        if (!model.localPath) return;

        error = null;
        try {
            await deleteModel(model.localPath);
            settingsStore.removeBackgroundRemovalDownloadedModel(model.id);
            await loadModels();
        } catch (e) {
            error = errorText(e);
        }
    }

    async function handleSelectCustomModel() {
        const selected = await open({
            multiple: false,
            filters: [{ name: $t('settings.bgRemovalModelFilter'), extensions: ['onnx'] }]
        });

        if (selected) {
            settingsStore.updateBackgroundRemoval({
                customModelPath: selected as string,
                localModel: 'custom'
            });
        }
    }

    async function handleSelectModelsDirectory() {
        const selected = await open({
            directory: true,
            multiple: false
        });

        if (selected) {
            settingsStore.updateBackgroundRemoval({ modelsDirectory: selected as string });
            // The backend reads the folder from the saved settings.
            await settingsStore.flush();
            await loadModels();
        }
    }
</script>

<SettingsSection title={$t('settings.bgRemovalProvider')} icon="removeBackground">
    <SettingRow
        label={$t('settings.bgRemovalProviderLabel')}
        description={settingsStore.state.backgroundRemoval.provider === 'local'
            ? $t('settings.bgRemovalProviderLocalDesc')
            : settingsStore.state.backgroundRemoval.provider === 'remove-bg'
              ? $t('settings.bgRemovalProviderRemoveBgDesc')
              : $t('settings.bgRemovalProviderCarveDesc')}
        dynamic
    >
        <ToggleGroup
            value={settingsStore.state.backgroundRemoval.provider}
            onchange={(provider) => settingsStore.updateBackgroundRemoval({ provider })}
            label={$t('settings.bgRemovalProviderLabel')}
            minWidth={48}
        >
            <ToggleOption value="local">{$t('settings.bgRemovalLocal')}</ToggleOption>
            <ToggleOption value="remove-bg">remove.bg</ToggleOption>
            <ToggleOption value="carve-photos">carve.photos</ToggleOption>
        </ToggleGroup>
    </SettingRow>

    {#if settingsStore.state.backgroundRemoval.provider === 'local' && localProcessingAvailable === false}
        <div class="warning-box">
            <Icon name="alert" size={18} />
            <div class="warning-content">
                <strong>{$t('settings.bgRemovalLocalUnavailable')}</strong>
                <p>{$t('settings.bgRemovalLocalUnavailableDesc')}</p>
            </div>
        </div>
    {/if}
</SettingsSection>

{#if settingsStore.state.backgroundRemoval.provider === 'local' && localProcessingAvailable !== false}
    <SettingsSection title={$t('settings.bgRemovalModel')} icon="package">
        <SettingRow label={$t('settings.bgRemovalSelectModel')}>
            <Select
                value={settingsStore.state.backgroundRemoval.localModel}
                options={modelOptions}
                label={$t('settings.bgRemovalSelectModel')}
                onchange={(localModel) => settingsStore.updateBackgroundRemoval({ localModel })}
            />
        </SettingRow>

        <SettingRow
            label={$t('settings.bgRemovalDevice')}
            description={settingsStore.state.backgroundRemoval.device === 'auto'
                ? $t('settings.bgRemovalDeviceAutoDesc')
                : settingsStore.state.backgroundRemoval.device === 'gpu'
                  ? $t('settings.bgRemovalDeviceGpuDesc')
                  : $t('settings.bgRemovalDeviceCpuDesc')}
            dynamic
        >
            <ToggleGroup
                value={settingsStore.state.backgroundRemoval.device}
                onchange={(device) => settingsStore.updateBackgroundRemoval({ device })}
                label={$t('settings.bgRemovalDevice')}
                minWidth={48}
            >
                <ToggleOption value="auto">{$t('settings.bgRemovalDeviceAuto')}</ToggleOption>
                <ToggleOption value="gpu">GPU</ToggleOption>
                <ToggleOption value="cpu">CPU</ToggleOption>
            </ToggleGroup>
        </SettingRow>

        <SettingRow
            label={$t('settings.bgRemovalCustomModel')}
            description={$t('settings.bgRemovalCustomModelDesc')}
        >
            <IconButton title={$t('settings.bgRemovalBrowse')} onclick={handleSelectCustomModel}>
                <Icon name="folder" size={18} />
            </IconButton>
        </SettingRow>

        {#if settingsStore.state.backgroundRemoval.customModelPath}
            <div class="info-box compact">
                <span class="path-display">
                    {settingsStore.state.backgroundRemoval.customModelPath}
                </span>
                <IconButton
                    size={26}
                    danger
                    onclick={() => settingsStore.updateBackgroundRemoval({ customModelPath: null })}
                    title={$t('settings.bgRemovalClearCustom')}
                >
                    <CloseIcon size={14} />
                </IconButton>
            </div>
        {/if}
    </SettingsSection>

    <SettingsSection title={$t('settings.bgRemovalDownloadModels')} icon="download">
        {#if error}
            <div class="error-box">{error}</div>
        {/if}

        <div class="models-list">
            {#each availableModels as model (model.id)}
                <div class="model-item" class:downloaded={model.downloaded}>
                    <div class="model-info">
                        <span class="model-name">{model.name}</span>
                        <span class="model-desc">{model.description}</span>
                        <span class="model-size">
                            {formatFileSize(model.sizeBytes, $locale ?? undefined)}
                        </span>
                    </div>
                    <div class="model-actions">
                        {#if downloadingModel === model.id}
                            <div
                                class="download-progress"
                                role="progressbar"
                                aria-valuemin={0}
                                aria-valuemax={100}
                                aria-valuenow={downloadProgress}
                                aria-label={model.name}
                            >
                                <div class="progress-bar" style="width: {downloadProgress}%"></div>
                                <span class="progress-text">{downloadProgress}%</span>
                            </div>
                            <Button size="sm" onclick={handleCancelDownload}>
                                {$t('common.cancel')}
                            </Button>
                        {:else if model.downloaded}
                            <IconButton
                                size={28}
                                danger
                                onclick={() => handleDeleteModel(model)}
                                title={$t('settings.bgRemovalDeleteModel')}
                            >
                                <Icon name="delete" size={16} />
                            </IconButton>
                        {:else}
                            <IconButton
                                size={28}
                                onclick={() => handleDownloadModel(model.id)}
                                disabled={loading}
                                title={$t('settings.bgRemovalDownload')}
                            >
                                <Icon name="download" size={16} />
                            </IconButton>
                        {/if}
                    </div>
                </div>
            {/each}
        </div>

        <SettingRow
            label={$t('settings.bgRemovalModelsDir')}
            description={settingsStore.state.backgroundRemoval.modelsDirectory || modelsDir}
        >
            <IconButton
                title={$t('settings.bgRemovalChangeDir')}
                onclick={handleSelectModelsDirectory}
            >
                <Icon name="folder" size={18} />
            </IconButton>
        </SettingRow>
    </SettingsSection>
{/if}

{#if cloudProvider}
    {@const provider = cloudProvider}
    {@const cloud = CLOUD_PROVIDERS[provider]}
    {@const hasKey = !!cloud.stored()}
    <SettingsSection title={$t('settings.bgRemovalApiKey')} icon="lock">
        <p class="section-desc">{$t(cloud.descriptionKey)}</p>

        <div class="api-key-row">
            <input
                type="password"
                class="api-key-input"
                aria-label="{cloud.name} — {$t('settings.bgRemovalApiKey')}"
                bind:value={drafts[provider]}
                placeholder={hasKey
                    ? $t('settings.bgRemovalApiKeySet')
                    : $t('settings.bgRemovalApiKeyPlaceholder')}
                onblur={() => saveKey(provider)}
                onkeydown={(e) => {
                    if (e.key === 'Enter') saveKey(provider);
                }}
            />
            {#if hasKey}
                <Button size="sm" variant="ghost" onclick={() => clearKey(provider)}>
                    <Icon name="delete" size={14} />
                    {$t('settings.bgRemovalApiKeyClear')}
                </Button>
            {/if}
            <!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- external absolute URL from the provider table, not an app route -->
            <a href={cloud.url} target="_blank" rel="noopener noreferrer" class="api-link">
                {$t('settings.bgRemovalGetApiKey')}
                <Icon name="externalLink" size={12} />
            </a>
        </div>
    </SettingsSection>
{/if}

<SettingsSection title={$t('settings.bgRemovalUsage')} icon="info">
    <div class="info-box">
        <Icon name="keyboard" size={16} />
        {#if removeBgShortcut}
            <p>{$t('settings.bgRemovalUsageDesc', { values: { key: removeBgShortcut } })}</p>
        {:else}
            <p>{$t('settings.bgRemovalNoShortcut')}</p>
        {/if}
    </div>
</SettingsSection>

<style>
    .models-list {
        display: flex;
        flex-direction: column;
        gap: var(--space-sm);
        margin-bottom: var(--space-lg);
    }

    .model-item {
        display: flex;
        justify-content: space-between;
        align-items: center;
        padding: var(--space-md);
        border-radius: var(--radius-lg);
        background: var(--settings-well);
    }

    .model-item.downloaded {
        box-shadow: inset 3px 0 0 var(--settings-accent);
    }

    .model-info {
        display: flex;
        flex-direction: column;
        gap: var(--space-3xs);
    }

    .model-name {
        font-weight: var(--weight-medium);
        color: var(--text-primary);
    }

    .model-desc {
        font-size: var(--font-sm);
        color: var(--text-secondary);
    }

    .model-size {
        font-size: var(--font-xs);
        color: var(--text-muted);
    }

    .model-actions {
        display: flex;
        align-items: center;
        gap: var(--space-sm);
    }

    .download-progress {
        position: relative;
        width: 100px;
        height: 24px;
        background: var(--bg-tertiary);
        border-radius: var(--radius-sm);
        overflow: hidden;
    }

    .progress-bar {
        height: 100%;
        background: var(--accent);
        transition: width var(--duration-slower);
    }

    .progress-text {
        position: absolute;
        top: 50%;
        left: 50%;
        transform: translate(-50%, -50%);
        font-size: var(--font-xs);
        font-weight: var(--weight-medium);
        color: var(--text-primary);
    }

    .api-link {
        display: flex;
        align-items: center;
        gap: var(--space-xs);
        padding: var(--space-sm) var(--space-md);
        border-radius: var(--radius-lg);
        background: var(--settings-well);
        color: var(--settings-text);
        font-size: var(--font-sm);
        text-decoration: none;
        white-space: nowrap;
        transition: background-color var(--duration-base);
    }

    .api-link:hover {
        background: var(--settings-well-hover);
    }

    .api-key-row {
        display: flex;
        gap: var(--space-sm);
        align-items: center;
    }

    .api-key-input {
        flex: 1;
        min-width: 0;
        padding: var(--space-sm) var(--space-md);
        border: none;
        border-radius: var(--radius-lg);
        background: var(--settings-well);
        color: var(--settings-text);
        font-size: var(--font-md);
        font-family: monospace;
    }

    .api-key-input:focus {
        outline: 2px solid rgba(var(--accent-rgb), 0.5);
        outline-offset: 0;
    }

    .api-key-input::placeholder {
        color: var(--text-muted);
    }

    .error-box {
        padding: var(--space-sm) var(--space-md);
        border-radius: var(--radius-md);
        background: color-mix(in srgb, var(--danger) 12%, transparent);
        color: var(--danger);
        font-size: var(--font-sm);
        margin-bottom: var(--space-md);
    }

    .info-box.compact {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: var(--space-sm) var(--space-md);
    }

    .path-display {
        font-family: monospace;
        font-size: var(--font-xs);
        color: var(--text-secondary);
        word-break: break-all;
    }

    .warning-box {
        display: flex;
        align-items: flex-start;
        gap: var(--space-md);
        padding: var(--space-md) var(--space-lg);
        border-radius: var(--radius-lg);
        background: color-mix(in srgb, var(--warning) 12%, transparent);
        color: var(--text-primary);
    }

    .warning-box :global(svg) {
        flex-shrink: 0;
        color: var(--warning);
        margin-top: var(--space-3xs);
    }

    .warning-content {
        display: flex;
        flex-direction: column;
        gap: var(--space-2xs);
    }

    .warning-content strong {
        font-size: var(--font-md);
        color: var(--text-primary);
    }

    .warning-content p {
        font-size: var(--font-sm);
        color: var(--text-secondary);
        margin: 0;
        line-height: 1.4;
    }
</style>
