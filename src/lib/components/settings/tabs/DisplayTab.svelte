<script lang="ts">
    import { Slider, Switch, ToggleGroup, ToggleOption } from '#lib/components/ui/index.js';
    import { t } from '#lib/i18n/index.js';
    import { settingsStore } from '#lib/stores/settings.svelte.js';
    import SettingsSection from '../SettingsSection.svelte';
    import SettingRow from '../SettingRow.svelte';

    function getThumbnailsDesc(): string {
        const value = settingsStore.state.appearance.showThumbnailsDefault;
        if (value === 'yes') return $t('settings.showThumbnailsDescYes');
        if (value === 'no') return $t('settings.showThumbnailsDescNo');
        return $t('settings.showThumbnailsDescAuto');
    }

    const px = (value: number) => `${value}px`;
</script>

<SettingsSection title={$t('settings.interface')} icon="grid">
    <SettingRow
        label={$t('settings.showThumbnailsDefault')}
        description={getThumbnailsDesc()}
        dynamic
    >
        <ToggleGroup
            value={settingsStore.state.appearance.showThumbnailsDefault}
            onchange={(mode) => settingsStore.updateAppearance({ showThumbnailsDefault: mode })}
            label={$t('settings.showThumbnailsDefault')}
            minWidth={48}
        >
            <ToggleOption value="yes">{$t('settings.optionYes')}</ToggleOption>
            <ToggleOption value="no">{$t('settings.optionNo')}</ToggleOption>
            <ToggleOption value="auto">{$t('settings.optionAuto')}</ToggleOption>
        </ToggleGroup>
    </SettingRow>

    <SettingRow
        label={$t('settings.breadcrumbsVisibility')}
        description={$t('settings.breadcrumbsVisibilityDesc')}
    >
        <ToggleGroup
            value={settingsStore.state.appearance.breadcrumbsVisibility}
            onchange={(mode) => settingsStore.updateAppearance({ breadcrumbsVisibility: mode })}
            label={$t('settings.breadcrumbsVisibility')}
        >
            <ToggleOption value="hover">{$t('settings.breadcrumbsHover')}</ToggleOption>
            <ToggleOption value="always">{$t('settings.breadcrumbsAlways')}</ToggleOption>
        </ToggleGroup>
    </SettingRow>

    <div class="slider-row">
        <Slider
            layout="inline"
            label={$t('settings.maxZoom')}
            value={settingsStore.state.appearance.maxZoomPercent}
            min={300}
            max={1200}
            step={100}
            format={(value) => `${value}%`}
            onchange={(v) => settingsStore.setMaxZoomPercent(v)}
        />
    </div>
</SettingsSection>

<SettingsSection title={$t('settings.galleryTiles')} icon="gallery">
    <div class="slider-row">
        <Slider
            layout="inline"
            label={$t('settings.thumbnailSize')}
            value={settingsStore.state.appearance.thumbnailSize}
            min={30}
            max={200}
            step={5}
            format={px}
            onchange={(v) => settingsStore.setThumbnailSize(v)}
        />
    </div>
    <div class="slider-row">
        <Slider
            layout="inline"
            label={$t('settings.galleryBorderRadius')}
            value={settingsStore.state.gallery.borderRadius}
            min={-1}
            max={24}
            step={1}
            format={(value) => (value === -1 ? $t('settings.optionAuto') : px(value))}
            onchange={(v) => settingsStore.setGalleryBorderRadius(v)}
        />
    </div>
    <div class="slider-row">
        <Slider
            layout="inline"
            label={$t('settings.galleryBorderWidth')}
            value={settingsStore.state.gallery.borderWidth}
            min={0}
            max={6}
            step={1}
            format={px}
            onchange={(v) => settingsStore.setGalleryBorderWidth(v)}
        />
    </div>
    <Switch
        label={$t('settings.galleryGroupHeadersLabel')}
        description={$t('settings.galleryGroupHeadersDesc')}
        checked={settingsStore.state.gallery.showGroupHeaders}
        onchange={(value) => settingsStore.updateGallery({ showGroupHeaders: value })}
    />
</SettingsSection>
