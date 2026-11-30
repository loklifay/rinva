<script lang="ts">
    import {
        Icon,
        IconButton,
        Slider,
        Switch,
        ToggleGroup,
        ToggleOption
    } from '#lib/components/ui/index.js';
    import { onMount } from 'svelte';
    import { t } from '#lib/i18n/index.js';
    import { galleryStore } from '#lib/stores/gallery.svelte.js';
    import { settingsStore } from '#lib/stores/settings.svelte.js';
    import {
        getLogsDir,
        getStorageInfo,
        isThumbCacheAvailable,
        openWithDefault,
        type StorageInfo
    } from '#lib/services/tauri/index.js';
    import { toast } from '#lib/stores/toast.svelte.js';
    import { overlayStore } from '#lib/stores/overlay.svelte.js';
    import SettingsSection from '../SettingsSection.svelte';
    import SettingRow from '../SettingRow.svelte';
    import CopyWebpFormats from '../CopyWebpFormats.svelte';

    let logsDir = $state('');
    let thumbCacheAvailable = $state<boolean | null>(null);
    let storage = $state<StorageInfo | null>(null);

    onMount(() => {
        getLogsDir()
            .then((dir) => (logsDir = dir))
            .catch((e) => console.error('Failed to resolve logs dir:', e));
        isThumbCacheAvailable()
            .then((available) => (thumbCacheAvailable = available))
            .catch((e) => console.error('Failed to resolve thumbnail cache status:', e));
        getStorageInfo()
            .then((info) => (storage = info))
            .catch((e) => console.error('Failed to resolve storage layout:', e));
    });

    async function openLogsFolder() {
        try {
            await openWithDefault(logsDir || (await getLogsDir()));
        } catch (e) {
            console.error('Failed to open logs folder:', e);
            toast.error($t('toast.openExplorerFailed'));
        }
    }

    async function openStorageFolder() {
        const root = storage?.root;
        if (!root) return;
        try {
            await openWithDefault(root);
        } catch (e) {
            console.error('Failed to open storage folder:', e);
            toast.error($t('toast.openExplorerFailed'));
        }
    }

    function setShowRatings(value: boolean) {
        settingsStore.updateBehavior({ showRatings: value });
        // With ratings off, the rating sort option disappears from the sort menu.
        if (!value && galleryStore.state.sortBy === 'rating') galleryStore.setSortBy('name');
    }

    function getHideOnFocusLossDesc(): string {
        const value = settingsStore.state.behavior.hideOnFocusLoss;
        if (value === 'yes') return $t('settings.hideOnFocusLossDescYes');
        if (value === 'no') return $t('settings.hideOnFocusLossDescNo');
        return $t('settings.hideOnFocusLossDescFullscreen');
    }

    function getZoomOnNavigateDesc(): string {
        const value = settingsStore.state.behavior.zoomOnNavigate;
        if (value === 'keep') return $t('settings.zoomOnNavigateDescKeep');
        if (value === 'actual') return $t('settings.zoomOnNavigateDescActual');
        return $t('settings.zoomOnNavigateDescFit');
    }
</script>

<SettingsSection title={$t('settings.controls')} icon="sliders">
    <SettingRow label={$t('settings.wheelMode')}>
        <ToggleGroup
            value={settingsStore.state.behavior.wheelMode}
            onchange={(mode) => settingsStore.setWheelMode(mode)}
            label={$t('settings.wheelMode')}
        >
            <ToggleOption value="zoom">
                <Icon name="zoomIn" size={14} />
                {$t('settings.wheelModeZoom')}
            </ToggleOption>
            <ToggleOption value="navigate">
                <Icon name="arrowLeft" size={14} />
                {$t('settings.wheelModeNavigate')}
            </ToggleOption>
        </ToggleGroup>
    </SettingRow>

    <Switch
        label={$t('settings.ctrlWheelToggle')}
        description={$t('settings.ctrlWheelToggleDesc')}
        checked={settingsStore.state.behavior.ctrlWheelToggle}
        onchange={(value) => settingsStore.updateBehavior({ ctrlWheelToggle: value })}
    />

    <Switch
        label={$t('settings.swipeNavigation')}
        description={$t('settings.swipeNavigationDesc')}
        checked={settingsStore.state.behavior.swipeNavigation}
        onchange={(value) => settingsStore.updateBehavior({ swipeNavigation: value })}
    />

    {#if settingsStore.state.behavior.swipeNavigation}
        <div class="setting-children">
            <Switch
                label={$t('settings.swipeNavigationInvert')}
                description={$t('settings.swipeNavigationInvertDesc')}
                checked={settingsStore.state.behavior.swipeNavigationInvert}
                onchange={(value) => settingsStore.updateBehavior({ swipeNavigationInvert: value })}
            />
        </div>
    {/if}

    <SettingRow label={$t('settings.zoomOnNavigate')} description={getZoomOnNavigateDesc()} dynamic>
        <ToggleGroup
            value={settingsStore.state.behavior.zoomOnNavigate}
            onchange={(policy) => settingsStore.updateBehavior({ zoomOnNavigate: policy })}
            label={$t('settings.zoomOnNavigate')}
            minWidth={48}
        >
            <ToggleOption value="fit">{$t('settings.zoomOnNavigateFit')}</ToggleOption>
            <ToggleOption value="keep">{$t('settings.zoomOnNavigateKeep')}</ToggleOption>
            <ToggleOption value="actual">{$t('settings.zoomOnNavigateActual')}</ToggleOption>
        </ToggleGroup>
    </SettingRow>

    <Switch
        label={$t('settings.loopGallery')}
        checked={settingsStore.state.behavior.loopGallery}
        onchange={(value) => settingsStore.setLoopGallery(value)}
    />

    <SettingRow label={$t('settings.thumbnailInteraction')}>
        <ToggleGroup
            value={settingsStore.state.behavior.thumbnailInteraction}
            onchange={(mode) => settingsStore.updateBehavior({ thumbnailInteraction: mode })}
            label={$t('settings.thumbnailInteraction')}
            minWidth={48}
        >
            <ToggleOption value="resize">
                {$t('settings.thumbnailInteractionResize')}
            </ToggleOption>
            <ToggleOption value="scroll">
                {$t('settings.thumbnailInteractionScroll')}
            </ToggleOption>
            <ToggleOption value="navigate">
                {$t('settings.thumbnailInteractionNavigate')}
            </ToggleOption>
        </ToggleGroup>
    </SettingRow>

    <SettingRow
        label={$t('settings.hideOnFocusLoss')}
        description={getHideOnFocusLossDesc()}
        dynamic
    >
        <ToggleGroup
            value={settingsStore.state.behavior.hideOnFocusLoss}
            onchange={(mode) => settingsStore.updateBehavior({ hideOnFocusLoss: mode })}
            label={$t('settings.hideOnFocusLoss')}
            minWidth={48}
        >
            <ToggleOption value="yes">{$t('settings.hideOnFocusLossYes')}</ToggleOption>
            <ToggleOption value="no">{$t('settings.hideOnFocusLossNo')}</ToggleOption>
            <ToggleOption value="fullscreen">
                {$t('settings.hideOnFocusLossFullscreen')}
            </ToggleOption>
        </ToggleGroup>
    </SettingRow>
</SettingsSection>

<SettingsSection title={$t('settings.copying')} icon="copy">
    <Switch
        label={$t('settings.anonymizeCopyName')}
        description={$t('settings.anonymizeCopyNameDesc')}
        checked={settingsStore.state.behavior.anonymizeCopyName}
        onchange={(value) => settingsStore.updateBehavior({ anonymizeCopyName: value })}
    />

    <SettingRow label={$t('settings.copyFormat')} description={$t('settings.copyFormatDesc')}>
        <ToggleGroup
            value={settingsStore.state.behavior.copyFormat}
            onchange={(copyFormat) => settingsStore.updateBehavior({ copyFormat })}
            label={$t('settings.copyFormat')}
            minWidth={48}
        >
            <ToggleOption value="original">{$t('settings.copyFormatOriginal')}</ToggleOption>
            <ToggleOption value="webp">WebP</ToggleOption>
        </ToggleGroup>
    </SettingRow>

    {#if settingsStore.state.behavior.copyFormat === 'webp'}
        <div class="setting-children">
            <Slider
                layout="inline"
                label={$t('settings.copyWebpQuality')}
                value={settingsStore.state.behavior.copyWebpQuality}
                min={50}
                max={100}
                step={5}
                format={(quality) =>
                    quality === 100 ? $t('settings.copyWebpLossless') : `${quality}`}
                onchange={(copyWebpQuality) => settingsStore.updateBehavior({ copyWebpQuality })}
            />
            <CopyWebpFormats />
        </div>
    {/if}

    <Switch
        label={$t('settings.cutWithSidecars')}
        description={$t('settings.cutWithSidecarsDesc')}
        checked={settingsStore.state.behavior.cutWithSidecars}
        onchange={(value) => settingsStore.updateBehavior({ cutWithSidecars: value })}
    />
</SettingsSection>

<SettingsSection title={$t('settings.marks')} icon="star">
    <Switch
        label={$t('settings.showRatings')}
        description={$t('settings.showRatingsDesc')}
        checked={settingsStore.state.behavior.showRatings}
        onchange={setShowRatings}
    />
    <Switch
        label={$t('settings.showLabels')}
        description={$t('settings.showLabelsDesc')}
        checked={settingsStore.state.behavior.showLabels}
        onchange={(value) => settingsStore.updateBehavior({ showLabels: value })}
    />
</SettingsSection>

<SettingsSection title={$t('settings.window')} icon="window">
    <Switch
        label={$t('settings.startMaximized')}
        checked={settingsStore.state.window.startMaximized}
        onchange={(value) => settingsStore.setStartMaximized(value)}
    />
    <Switch
        label={$t('settings.autoHidePanel')}
        checked={settingsStore.state.window.autoHidePanelInFullscreen}
        onchange={(value) => settingsStore.setAutoHidePanel(value)}
    />
    <Switch
        label={$t('settings.residentMode')}
        description={$t('settings.residentModeDesc')}
        checked={settingsStore.state.window.residentMode}
        onchange={(value) => settingsStore.setResidentMode(value)}
    />
    <Switch
        label={$t('settings.svgExplorerThumbnails')}
        description={$t('settings.svgExplorerThumbnailsDesc')}
        checked={settingsStore.state.window.svgExplorerThumbnails}
        onchange={(value) => settingsStore.setSvgExplorerThumbnails(value)}
    />
</SettingsSection>

<SettingsSection title={$t('settings.updates')} icon="refresh">
    <Switch
        label={$t('settings.checkUpdatesOnStartup')}
        description={$t('settings.checkUpdatesOnStartupDesc')}
        checked={settingsStore.state.behavior.checkUpdatesOnStartup}
        onchange={(value) => settingsStore.updateBehavior({ checkUpdatesOnStartup: value })}
    />
    <SettingRow
        label={$t('settings.checkUpdatesNow')}
        description={$t('settings.checkUpdatesNowDesc')}
    >
        <IconButton title={$t('update.checkNow')} onclick={() => overlayStore.set('update', true)}>
            <Icon name="refresh" size={18} />
        </IconButton>
    </SettingRow>
</SettingsSection>

<SettingsSection title={$t('settings.diagnostics')} icon="document">
    <SettingRow label={$t('settings.logs')} description={logsDir || $t('settings.logsDesc')}>
        <IconButton title={$t('settings.openLogsFolder')} onclick={openLogsFolder}>
            <Icon name="openInExplorer" size={18} />
        </IconButton>
    </SettingRow>

    {#if storage}
        <SettingRow
            label={$t('settings.storage')}
            description={storage.portable
                ? $t('settings.storagePortableDesc')
                : $t('settings.storageProfileDesc', { values: { marker: storage.marker } })}
        >
            <IconButton
                title={$t('settings.openStorageFolder')}
                disabled={!storage.root}
                onclick={openStorageFolder}
            >
                <Icon name="openInExplorer" size={18} />
            </IconButton>
        </SettingRow>
    {/if}

    <SettingRow label={$t('settings.thumbCache')} description={$t('settings.thumbCacheDesc')}>
        {#if thumbCacheAvailable !== null}
            <span class="cache-status" class:degraded={!thumbCacheAvailable}>
                {thumbCacheAvailable ? $t('settings.thumbCacheOn') : $t('settings.thumbCacheOff')}
            </span>
        {/if}
    </SettingRow>
</SettingsSection>

<style>
    .cache-status {
        display: inline-flex;
        align-items: center;
        gap: var(--space-xs);
        font-size: var(--font-sm);
        font-weight: var(--weight-medium);
        color: var(--success);
        white-space: nowrap;
    }

    .cache-status::before {
        content: '';
        width: 8px;
        height: 8px;
        border-radius: var(--radius-round);
        background: currentColor;
        box-shadow: 0 0 0 3px color-mix(in srgb, currentColor 20%, transparent);
    }

    .cache-status.degraded {
        color: var(--danger);
    }
</style>
