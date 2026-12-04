<script lang="ts">
    import {
        Icon,
        IconButton,
        Select,
        Slider,
        ToggleGroup,
        ToggleOption
    } from '#lib/components/ui/index.js';
    import { locale, t } from '#lib/i18n/index.js';
    import { settingsStore } from '#lib/stores/settings.svelte.js';
    import { clearThumbnailCache } from '#lib/services/thumbnail-cache.js';
    import { clearThumbCache } from '#lib/services/tauri/index.js';
    import { formatFileSize } from '#lib/utils.js';
    import { toast } from '#lib/stores/toast.svelte.js';
    import { confirm } from '#lib/stores/confirm.svelte.js';
    import type { AppIconStyle, ScaleMode, SettingsScale, Theme } from '#lib/types/index.js';
    import type { RevealOrigin } from '#lib/services/themeReveal.js';
    import {
        INTERFACE_SCALE_RANGE,
        MODE_SCALE_RANGE,
        type ScaleRange
    } from '#lib/interfaceScale.js';
    import BackgroundSelector from '../BackgroundSelector.svelte';
    import AccentSelector from '../AccentSelector.svelte';
    import SettingsSection from '../SettingsSection.svelte';
    import SettingRow from '../SettingRow.svelte';

    const SETTINGS_SCALES: readonly SettingsScale[] = [75, 100, 125, 150];
    const SETTINGS_SCALE_RANGE: ScaleRange = { min: 75, max: 150, step: 25 };

    const SCALE_TICK_STEP = 25;

    function scaleTicks(range: ScaleRange): number[] {
        const ticks: number[] = [];
        for (let at = range.min; at <= range.max; at += SCALE_TICK_STEP) ticks.push(at);
        return ticks;
    }

    const SCALE_MODES: readonly { value: ScaleMode; label: string }[] = [
        { value: 'viewer', label: 'settings.scaleViewer' },
        { value: 'gallery', label: 'settings.scaleGallery' },
        { value: 'designer', label: 'settings.scaleDesigner' }
    ];

    interface Props {
        /** `origin` is the point the new theme spreads from. */
        onThemeChange: (theme: Theme, origin: RevealOrigin) => void;
        onLanguageChange: (lang: string) => void;
    }

    /** A tile gets focus from both mouse and arrows, so one origin serves both. */
    function focusedCenter(): RevealOrigin {
        const rect = (document.activeElement as HTMLElement | null)?.getBoundingClientRect();
        if (!rect) return { x: window.innerWidth / 2, y: window.innerHeight / 2 };
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    }

    let { onThemeChange, onLanguageChange }: Props = $props();

    const THEMES: readonly { value: Theme; label: string }[] = [
        { value: 'light', label: 'settings.themeLight' },
        { value: 'dark', label: 'settings.themeDark' },
        { value: 'system', label: 'settings.themeSystem' }
    ];

    const APP_ICONS: readonly { value: AppIconStyle; label: string }[] = [
        { value: 'auto', label: 'settings.appIconAuto' },
        { value: 'light', label: 'settings.appIconLight' },
        { value: 'dark', label: 'settings.appIconDark' }
    ];

    /** Language names are not translated, so they stay readable in any current language. */
    let languages = $derived([
        { value: 'system', label: $t('settings.langSystem') },
        { value: 'en', label: 'English' },
        { value: 'ru', label: 'Русский' }
    ]);

    /** Flags are images because Windows renders flag emoji as two letters. */
    const FLAGS: Record<string, string> = {
        en: '/flags/gb.svg',
        ru: '/flags/ru.svg'
    };

    const OPACITIES = $derived([
        {
            label: $t('settings.windowOpacity'),
            value: settingsStore.state.appearance.windowOpacity,
            min: 30,
            set: (value: number) => settingsStore.setWindowOpacity(value)
        },
        {
            label: $t('settings.fullscreenOpacity'),
            value: settingsStore.state.appearance.fullscreenOpacity,
            min: 0,
            set: (value: number) => settingsStore.setFullscreenOpacity(value)
        },
        {
            label: $t('settings.imageInfoOpacity'),
            value: settingsStore.state.appearance.imageInfoOpacity,
            min: 0,
            set: (value: number) => settingsStore.setImageInfoOpacity(value)
        },
        {
            label: $t('settings.galleryOpacity'),
            value: settingsStore.state.gallery.backgroundOpacity,
            min: 0,
            set: (value: number) => settingsStore.setGalleryBackgroundOpacity(value)
        }
    ]);

    let clearingCache = $state(false);

    async function handleClearCache() {
        const confirmed = await confirm({
            title: $t('dialogs.clearCacheTitle'),
            message: $t('dialogs.clearCacheMessage'),
            confirmLabel: $t('dialogs.confirmClear'),
            variant: 'primary',
            icon: 'delete'
        });
        if (!confirmed) return;
        clearThumbnailCache();
        clearingCache = true;
        try {
            const freed = await clearThumbCache();
            toast.success(
                freed === null
                    ? $t('toast.cacheCleared')
                    : $t('toast.cacheClearedFreed', {
                          values: { size: formatFileSize(freed, $locale ?? undefined) }
                      })
            );
        } catch (error) {
            console.error('Failed to clear the thumbnail cache:', error);
            toast.error($t('toast.cacheClearFailed'));
        } finally {
            clearingCache = false;
        }
    }
</script>

<SettingsSection title={$t('settings.theme')} icon="moon">
    <div class="tiles">
        <ToggleGroup
            value={settingsStore.state.appearance.theme}
            onchange={(theme) => onThemeChange(theme, focusedCenter())}
            label={$t('settings.theme')}
            variant="bare"
        >
            {#each THEMES as theme (theme.value)}
                <ToggleOption value={theme.value} class="tile">
                    <span class="theme-preview theme-{theme.value}" aria-hidden="true">
                        <span class="preview-half preview-light">
                            <span class="preview-bar"></span>
                            <span class="preview-image"></span>
                        </span>
                        <span class="preview-half preview-dark">
                            <span class="preview-bar"></span>
                            <span class="preview-image"></span>
                        </span>
                    </span>
                    <span class="tile-label">{$t(theme.label)}</span>
                </ToggleOption>
            {/each}
        </ToggleGroup>
    </div>
</SettingsSection>

<SettingsSection title={$t('settings.appIcon')} icon="image">
    <div class="tiles">
        <ToggleGroup
            value={settingsStore.state.appearance.appIcon}
            onchange={(style) => settingsStore.setAppIcon(style)}
            label={$t('settings.appIcon')}
            variant="bare"
        >
            {#each APP_ICONS as style (style.value)}
                <ToggleOption value={style.value} class="tile">
                    <span class="icon-preview icon-{style.value}" aria-hidden="true">
                        {#if style.value !== 'dark'}
                            <img class="icon-light" src="/app-icon/light.webp" alt="" />
                        {/if}
                        {#if style.value !== 'light'}
                            <img class="icon-dark" src="/app-icon/dark.webp" alt="" />
                        {/if}
                    </span>
                    <span class="tile-label">{$t(style.label)}</span>
                </ToggleOption>
            {/each}
        </ToggleGroup>
    </div>
</SettingsSection>

<SettingsSection title={$t('settings.language')} icon="globe">
    <div class="language">
        <Select
            value={settingsStore.state.appearance.language}
            options={languages}
            label={$t('settings.language')}
            onchange={onLanguageChange}
        >
            {#snippet leading(language)}
                {#if FLAGS[language]}
                    <img class="flag" src={FLAGS[language]} alt="" />
                {:else}
                    <span class="flag flag-system" aria-hidden="true">
                        <Icon name="monitor" size={14} />
                    </span>
                {/if}
            {/snippet}
        </Select>
    </div>
</SettingsSection>

<SettingsSection title={$t('settings.accent')} icon="palette" wide>
    <AccentSelector
        value={settingsStore.state.appearance.accent}
        onchange={(accent) => settingsStore.setAccent(accent)}
    />
</SettingsSection>

<SettingsSection title={$t('settings.opacity')} icon="opacity">
    {#each OPACITIES as opacity (opacity.label)}
        <div class="slider-row">
            <Slider
                layout="inline"
                label={opacity.label}
                value={opacity.value}
                min={opacity.min}
                max={100}
                step={5}
                format={(value) => `${value}%`}
                onchange={opacity.set}
            />
        </div>
    {/each}
</SettingsSection>

<SettingsSection title={$t('settings.background')} icon="layout">
    <SettingRow label={$t('settings.backgroundWindowed')}>
        <BackgroundSelector
            value={settingsStore.state.appearance.windowedBackground}
            label={$t('settings.backgroundWindowed')}
            onchange={(v) => settingsStore.setWindowedBackground(v)}
        />
    </SettingRow>
    <SettingRow label={$t('settings.backgroundFullscreen')}>
        <BackgroundSelector
            value={settingsStore.state.appearance.fullscreenBackground}
            label={$t('settings.backgroundFullscreen')}
            onchange={(v) => settingsStore.setFullscreenBackground(v)}
        />
    </SettingRow>
    <SettingRow label={$t('settings.galleryPreviewBackground')}>
        <BackgroundSelector
            value={settingsStore.state.appearance.galleryPreviewBackground}
            label={$t('settings.galleryPreviewBackground')}
            onchange={(v) => settingsStore.setGalleryPreviewBackground(v)}
        />
    </SettingRow>
</SettingsSection>

{#snippet smallGlyph()}
    <span class="scale-glyph small">A</span>
{/snippet}

{#snippet largeGlyph()}
    <span class="scale-glyph large">A</span>
{/snippet}

<!-- Applied on release: scaling live would move the slider from under the cursor. -->
{#snippet scaleSlider(
    value: number,
    range: ScaleRange,
    label: string,
    onchange: (value: number) => void
)}
    <div class="scale-slider">
        <Slider
            layout="inline"
            {value}
            min={range.min}
            max={range.max}
            step={range.step}
            {label}
            showLabel={false}
            ticks={scaleTicks(range)}
            format={(scale) => `${scale}%`}
            resetValue={100}
            title={$t('settings.scaleResetHint')}
            live={false}
            start={smallGlyph}
            end={largeGlyph}
            {onchange}
        />
    </div>
{/snippet}

<SettingsSection title={$t('settings.scale')} icon="scale">
    <SettingRow
        label={$t('settings.interfaceScale')}
        description={$t('settings.interfaceScaleDesc')}
        stacked
    >
        {@render scaleSlider(
            settingsStore.state.appearance.interfaceScale,
            INTERFACE_SCALE_RANGE,
            $t('settings.interfaceScale'),
            (scale) => settingsStore.setInterfaceScale(scale)
        )}
    </SettingRow>
    {#each SCALE_MODES as mode (mode.value)}
        <SettingRow label={$t(mode.label)} stacked>
            {@render scaleSlider(
                settingsStore.state.appearance.modeScale[mode.value],
                MODE_SCALE_RANGE,
                $t(mode.label),
                (scale) => settingsStore.setModeScale(mode.value, scale)
            )}
        </SettingRow>
    {/each}
    <SettingRow label={$t('settings.settingsScale')} stacked>
        {@render scaleSlider(
            settingsStore.state.appearance.settingsScale,
            SETTINGS_SCALE_RANGE,
            $t('settings.settingsScale'),
            (value) => {
                const settingsScale = SETTINGS_SCALES.find((scale) => scale === value);
                if (settingsScale) settingsStore.updateAppearance({ settingsScale });
            }
        )}
    </SettingRow>
</SettingsSection>

<SettingsSection title={$t('settings.cache')} icon="package">
    <SettingRow label={$t('settings.clearCache')} description={$t('settings.clearCacheDesc')}>
        <IconButton
            title={$t('settings.clearCacheBtn')}
            danger
            disabled={clearingCache}
            onclick={handleClearCache}
        >
            <Icon name="delete" size={18} />
        </IconButton>
    </SettingRow>
</SettingsSection>

<style>
    .tiles {
        display: flex;
        flex-wrap: wrap;
        gap: var(--space-sm);
    }

    .tiles :global(.tile) {
        display: flex;
        flex: 1 1 0;
        flex-direction: column;
        align-items: center;
        gap: var(--space-xs);
        min-width: 88px;
        padding: var(--space-sm);
        border: none;
        border-radius: var(--radius-xl);
        background: var(--settings-well);
        color: var(--settings-text-muted);
        cursor: pointer;
        transition:
            background-color var(--duration-base),
            color var(--duration-base),
            box-shadow var(--duration-slow),
            transform var(--duration-slow) cubic-bezier(0.34, 1.4, 0.64, 1);
    }

    .tiles :global(.tile:hover) {
        background: var(--settings-well-hover);
        color: var(--settings-text);
    }

    .tiles :global(.tile:active) {
        transform: scale(0.97);
    }

    .tiles :global(.tile.active) {
        color: var(--settings-text);
        box-shadow: inset 0 0 0 2px var(--settings-accent);
    }

    .tile-label {
        font-size: var(--font-md);
        font-weight: var(--weight-medium);
    }

    /* Literal colors: the swatch also shows the theme other than the current one. */
    .theme-preview {
        --swatch-light-bg: #f3f3f4;
        --swatch-light-bar: #ffffff;
        --swatch-light-image: linear-gradient(135deg, #d9d9de, #c4c4cc);
        --swatch-dark-bg: #0c0c0c;
        --swatch-dark-bar: #1b1b1b;
        --swatch-dark-image: linear-gradient(135deg, #2a2a2a, #3a3a3a);

        position: relative;
        display: flex;
        width: 100%;
        max-width: 132px;
        aspect-ratio: 16 / 10;
        border-radius: var(--radius-lg);
        overflow: hidden;
        box-shadow: var(--shadow-sm);
    }

    .preview-half {
        display: flex;
        flex: 1;
        flex-direction: column;
        gap: 12%;
        padding: 8%;
    }

    .theme-light .preview-dark,
    .theme-dark .preview-light {
        display: none;
    }

    .theme-system .preview-half {
        padding-inline: 10%;
    }

    .preview-light {
        background: var(--swatch-light-bg);
    }

    .preview-dark {
        background: var(--swatch-dark-bg);
    }

    .preview-bar {
        height: 14%;
        border-radius: var(--radius-sm);
    }

    .preview-light .preview-bar {
        background: var(--swatch-light-bar);
    }

    .preview-dark .preview-bar {
        background: var(--swatch-dark-bar);
    }

    .preview-image {
        flex: 1;
        border-radius: var(--radius-sm);
    }

    .preview-light .preview-image {
        background: var(--swatch-light-image);
    }

    .preview-dark .preview-image {
        background: var(--swatch-dark-image);
    }

    .icon-preview {
        position: relative;
        width: 48px;
        height: 48px;
    }

    .icon-preview img {
        position: absolute;
        inset: 0;
        width: 100%;
        height: 100%;
        transition: transform var(--duration-slower) cubic-bezier(0.34, 1.4, 0.64, 1);
    }

    .icon-auto .icon-light {
        clip-path: polygon(0 0, 100% 0, 0 100%);
    }

    .icon-auto .icon-dark {
        clip-path: polygon(100% 0, 100% 100%, 0 100%);
    }

    .tiles :global(.tile:hover .icon-preview img) {
        transform: rotate(-6deg) scale(1.06);
    }

    .scale-slider {
        flex: 1;
        min-width: 0;
    }

    .scale-glyph {
        font-weight: var(--weight-semibold);
        line-height: 1;
        color: var(--settings-text-dim);
    }

    .scale-glyph.small {
        font-size: var(--font-xs);
    }

    .scale-glyph.large {
        font-size: var(--font-xl);
    }

    .language :global(.select) {
        width: 100%;
    }

    .flag {
        flex-shrink: 0;
        width: 21px;
        height: 14px;
        border-radius: var(--radius-xs);
        object-fit: cover;
        box-shadow: 0 0 0 1px rgba(var(--accent-rgb), 0.12);
    }

    .flag-system {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        box-shadow: none;
    }
</style>
