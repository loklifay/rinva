<script lang="ts">
    import { Icon, Slider, Switch, ToggleGroup, ToggleOption } from '#lib/components/ui/index.js';
    import { t } from '#lib/i18n/index.js';
    import { settingsStore } from '#lib/stores/settings.svelte.js';
    import PositionSelector from '../PositionSelector.svelte';
    import SettingsSection from '../SettingsSection.svelte';
    import SettingRow from '../SettingRow.svelte';
    import ColorField from '../ColorField.svelte';
    import type { ColorPickerPosition } from '#lib/types/index.js';

    const MINI_MAP_SCALES = [75, 100, 125, 150, 175, 200] as const;

    interface Props {
        onNavigateToHotkeys: () => void;
    }

    let { onNavigateToHotkeys }: Props = $props();
</script>

<SettingsSection title={$t('settings.magnifier')} icon="magnifier">
    <Switch
        label={$t('settings.magnifierEnabled')}
        description={$t('settings.magnifierEnabledDesc')}
        checked={settingsStore.state.magnifier.enabled}
        onchange={(enabled) => settingsStore.updateMagnifier({ enabled })}
    />

    {#if settingsStore.state.magnifier.enabled}
        <div class="setting-children">
            <SettingRow label={$t('settings.magnifierKeyLabel')}>
                <button
                    class="hotkey-display"
                    onclick={onNavigateToHotkeys}
                    title={$t('settings.magnifierKeyHint')}
                >
                    {settingsStore.state.shortcuts.magnifier || 'Z'}
                    <Icon name="keyboard" size={12} />
                </button>
            </SettingRow>

            <SettingRow
                label={$t('settings.magnifierMode')}
                description={settingsStore.state.magnifier.activation === 'hold'
                    ? $t('settings.magnifierActivationHoldDesc')
                    : $t('settings.magnifierActivationToggleDesc')}
                dynamic
            >
                <ToggleGroup
                    value={settingsStore.state.magnifier.activation}
                    onchange={(activation) => settingsStore.updateMagnifier({ activation })}
                    label={$t('settings.magnifierMode')}
                >
                    <ToggleOption value="hold">
                        {$t('settings.magnifierActivationHold')}
                    </ToggleOption>
                    <ToggleOption value="toggle">
                        {$t('settings.magnifierActivationToggle')}
                    </ToggleOption>
                </ToggleGroup>
            </SettingRow>

            <div class="slider-row">
                <Slider
                    layout="inline"
                    label={$t('settings.magnifierZoom')}
                    value={settingsStore.state.magnifier.zoom}
                    min={1.5}
                    max={10}
                    step={0.5}
                    format={(value) => `${value.toFixed(1)}×`}
                    onchange={(v) => settingsStore.setMagnifierZoom(v)}
                />
            </div>
            <div class="slider-row">
                <Slider
                    layout="inline"
                    label={$t('settings.magnifierSize')}
                    value={settingsStore.state.magnifier.size}
                    min={100}
                    max={750}
                    step={25}
                    format={(value) => `${value}px`}
                    onchange={(v) => settingsStore.setMagnifierSize(v)}
                />
            </div>

            <div class="info-box">
                <Icon name="info" size={16} />
                <p>{$t('settings.magnifierUsageDesc')}</p>
            </div>
        </div>
    {/if}
</SettingsSection>

<SettingsSection title={$t('settings.colorPicker')} icon="colorPicker">
    <Switch
        label={$t('settings.colorPickerEnabled')}
        description={$t('settings.colorPickerEnabledDesc')}
        checked={settingsStore.state.colorPicker.enabled}
        onchange={(value) => settingsStore.updateColorPicker({ enabled: value })}
    />

    {#if settingsStore.state.colorPicker.enabled}
        <div class="setting-children">
            <SettingRow
                label={$t('settings.colorPickerActivation')}
                description={settingsStore.state.colorPicker.activation === 'hold'
                    ? $t('settings.colorPickerActivationHoldDesc')
                    : $t('settings.colorPickerActivationToggleDesc')}
                dynamic
            >
                <ToggleGroup
                    value={settingsStore.state.colorPicker.activation}
                    onchange={(mode) => settingsStore.updateColorPicker({ activation: mode })}
                    label={$t('settings.colorPickerActivation')}
                >
                    <ToggleOption value="hold">
                        {$t('settings.colorPickerActivationHold')}
                    </ToggleOption>
                    <ToggleOption value="toggle">
                        {$t('settings.colorPickerActivationToggle')}
                    </ToggleOption>
                </ToggleGroup>
            </SettingRow>

            <SettingRow
                label={$t('settings.colorPickerPosition')}
                description={$t('settings.colorPickerPositionDesc')}
            >
                <PositionSelector
                    value={settingsStore.state.colorPicker.position}
                    label={$t('settings.colorPickerPosition')}
                    positions={['top-left', 'top-right', 'bottom-left']}
                    onchange={(v) =>
                        settingsStore.updateColorPicker({ position: v as ColorPickerPosition })}
                />
            </SettingRow>
        </div>
    {/if}
</SettingsSection>

<SettingsSection title={$t('settings.miniMap')} icon="miniMap">
    <Switch
        label={$t('settings.miniMapEnabled')}
        description={$t('settings.miniMapEnabledDesc')}
        checked={settingsStore.state.miniMap.enabled}
        onchange={(enabled) => settingsStore.updateMiniMap({ enabled })}
    />

    {#if settingsStore.state.miniMap.enabled}
        <div class="setting-children">
            <SettingRow label={$t('settings.miniMapPosition')}>
                <PositionSelector
                    value={settingsStore.state.miniMap.position}
                    label={$t('settings.miniMapPosition')}
                    onchange={(position) => settingsStore.updateMiniMap({ position })}
                />
            </SettingRow>

            <SettingRow
                label={$t('settings.miniMapScale')}
                description={$t('settings.miniMapScaleDesc')}
            >
                <ToggleGroup
                    value={settingsStore.state.miniMap.scale}
                    onchange={(scale) => settingsStore.updateMiniMap({ scale })}
                    label={$t('settings.miniMapScale')}
                    wrap
                    minWidth={40}
                >
                    {#each MINI_MAP_SCALES as scaleValue (scaleValue)}
                        <ToggleOption value={scaleValue}>{scaleValue}%</ToggleOption>
                    {/each}
                </ToggleGroup>
            </SettingRow>
        </div>
    {/if}
</SettingsSection>

<SettingsSection title={$t('settings.cropSection')} icon="crop">
    <Switch
        label={$t('settings.cropOverwrite')}
        description={$t('settings.cropOverwriteDesc')}
        checked={settingsStore.state.crop?.overwriteOriginal ?? false}
        onchange={(overwriteOriginal) => settingsStore.updateCrop({ overwriteOriginal })}
    />

    <SettingRow
        label={$t('settings.cropGridMode')}
        description={settingsStore.state.crop?.gridMode === 'adaptive'
            ? $t('settings.cropGridAdaptiveDesc')
            : $t('settings.cropGridFixedDesc')}
        dynamic
    >
        <ToggleGroup
            value={settingsStore.state.crop?.gridMode}
            onchange={(gridMode) => settingsStore.updateCrop({ gridMode })}
            label={$t('settings.cropGridMode')}
        >
            <ToggleOption value="adaptive">{$t('settings.cropGridAdaptive')}</ToggleOption>
            <ToggleOption value="fixed">{$t('settings.cropGridFixed')}</ToggleOption>
        </ToggleGroup>
    </SettingRow>

    {#if settingsStore.state.crop?.gridMode === 'fixed'}
        <div class="setting-children">
            <SettingRow label={$t('settings.cropGridColor')}>
                <!-- White is not a UI color: the grid is drawn over the image itself. -->
                <ColorField
                    value={settingsStore.state.crop?.gridColor || '#ffffff'}
                    label={$t('settings.cropGridColor')}
                    onchange={(gridColor) => settingsStore.updateCrop({ gridColor })}
                />
            </SettingRow>
        </div>
    {/if}
</SettingsSection>
