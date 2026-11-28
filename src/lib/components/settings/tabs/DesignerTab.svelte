<script lang="ts">
    import { Slider, Switch } from '#lib/components/ui/index.js';
    import { t } from '#lib/i18n/index.js';
    import { settingsStore } from '#lib/stores/settings.svelte.js';
    import type { DesignerCanvasBackground } from '#lib/types/index.js';
    import BackgroundSelector from '../BackgroundSelector.svelte';
    import ColorField from '../ColorField.svelte';
    import SettingsSection from '../SettingsSection.svelte';
    import SettingRow from '../SettingRow.svelte';
    import { gpuStatus } from '#lib/components/designer/gpu/gpuStatus.svelte.js';

    const designer = $derived(settingsStore.state.designer);
    const canvas = $derived(designer.canvasBackground);

    function setCanvas(patch: Partial<DesignerCanvasBackground>) {
        settingsStore.updateDesigner({ canvasBackground: { ...canvas, ...patch } });
    }

    /** Current compositing path of the designer screen and what fell back to the CPU. */
    const gpuModeText = $derived.by(() => {
        if (!gpuStatus.known) return $t('settings.designerGpuMode.unknown');
        if (gpuStatus.reason) return $t(`settings.designerGpuMode.${gpuStatus.reason}`);
        if (gpuStatus.cpuParts.length === 0) return $t('settings.designerGpuMode.gpu');
        const parts = gpuStatus.cpuParts
            .map((part) => $t(`settings.designerGpuPart.${part}`))
            .join(', ');
        return $t('settings.designerGpuMode.gpuPartial', { values: { parts } });
    });

    const percent = (value: number) => `${value}%`;
    const factor = (value: number) => `${value.toFixed(1)}×`;
</script>

<SettingsSection title={$t('settings.designerCanvas')} icon="frame">
    <SettingRow label={$t('settings.designerCanvasBg')}>
        <BackgroundSelector
            value={canvas}
            label={$t('settings.designerCanvasBg')}
            checker={[canvas.checkerboardColor1, canvas.checkerboardColor2]}
            onchange={(next) => settingsStore.updateDesigner({ canvasBackground: next })}
        />
    </SettingRow>

    {#if canvas.type === 'checkerboard'}
        <div class="setting-children">
            <div class="slider-row">
                <Slider
                    layout="inline"
                    label={$t('settings.designerCheckerboardSize')}
                    min={4}
                    max={64}
                    step={4}
                    value={canvas.checkerboardSize}
                    format={(value) => `${value}px`}
                    onchange={(value) => setCanvas({ checkerboardSize: value })}
                />
            </div>
            <SettingRow label={$t('settings.designerCheckerboardColor1')}>
                <ColorField
                    value={canvas.checkerboardColor1}
                    label={$t('settings.designerCheckerboardColor1')}
                    onchange={(color) => setCanvas({ checkerboardColor1: color })}
                />
            </SettingRow>
            <SettingRow label={$t('settings.designerCheckerboardColor2')}>
                <ColorField
                    value={canvas.checkerboardColor2}
                    label={$t('settings.designerCheckerboardColor2')}
                    onchange={(color) => setCanvas({ checkerboardColor2: color })}
                />
            </SettingRow>
        </div>
    {/if}

    <SettingRow
        label={$t('settings.designerWorkspaceColor')}
        description={$t('settings.designerWorkspaceColorDesc')}
    >
        <ColorField
            value={designer.workspaceColor}
            label={$t('settings.designerWorkspaceColor')}
            onchange={(color) => settingsStore.updateDesigner({ workspaceColor: color })}
        />
    </SettingRow>
</SettingsSection>

<SettingsSection title={$t('settings.opacity')} icon="opacity">
    <div class="slider-row">
        <Slider
            layout="inline"
            label={$t('settings.designerCanvasBgOpacity')}
            min={0}
            max={100}
            step={1}
            value={designer.canvasBackgroundOpacity}
            format={percent}
            onchange={(v) => settingsStore.setDesignerCanvasBackgroundOpacity(v)}
        />
    </div>
    <div class="slider-row">
        <Slider
            layout="inline"
            label={$t('settings.designerWorkspaceOpacity')}
            min={0}
            max={100}
            step={5}
            value={designer.workspaceOpacity}
            format={percent}
            onchange={(v) => settingsStore.setDesignerWorkspaceOpacity(v)}
        />
        <span class="setting-desc">{$t('settings.designerWorkspaceOpacityDesc')}</span>
    </div>
    <div class="slider-row">
        <Slider
            layout="inline"
            label={$t('settings.designerPanelOpacity')}
            min={30}
            max={100}
            step={1}
            value={designer.panelOpacity}
            format={percent}
            onchange={(v) => settingsStore.setDesignerPanelOpacity(v)}
        />
    </div>
</SettingsSection>

<SettingsSection title={$t('settings.designerPanels')} icon="layout">
    <Switch
        label={$t('settings.designerAutoHideLeftPanel')}
        description={$t('settings.designerAutoHideLeftPanelDesc')}
        checked={designer.autoHideLeftPanel}
        onchange={(value) => settingsStore.updateDesigner({ autoHideLeftPanel: value })}
    />
    <Switch
        label={$t('settings.designerAutoHideRightPanel')}
        description={$t('settings.designerAutoHideRightPanelDesc')}
        checked={designer.autoHideRightPanel}
        onchange={(value) => settingsStore.updateDesigner({ autoHideRightPanel: value })}
    />

    {#if designer.autoHideLeftPanel || designer.autoHideRightPanel}
        <div class="setting-children">
            <div class="slider-row">
                <Slider
                    layout="inline"
                    label={$t('settings.designerAutoHideDelay')}
                    min={100}
                    max={2000}
                    step={50}
                    value={designer.autoHideDelay}
                    format={(value) => `${value} ${$t('settings.millisecondsShort')}`}
                    onchange={(v) => settingsStore.setDesignerAutoHideDelay(v)}
                />
            </div>
        </div>
    {/if}
</SettingsSection>

<SettingsSection title={$t('settings.designerBrush')} icon="toolBrush">
    <div class="slider-row">
        <Slider
            layout="inline"
            label={$t('settings.designerDefaultBrushFlow')}
            min={1}
            max={100}
            step={1}
            value={designer.defaultBrushFlow}
            format={percent}
            onchange={(v) => settingsStore.updateDesigner({ defaultBrushFlow: v })}
        />
    </div>
    <div class="slider-row">
        <Slider
            layout="inline"
            label={$t('settings.designerBrushSizeStep')}
            min={1}
            max={50}
            step={1}
            value={designer.brushSizeStep}
            format={(value) => `${value}px`}
            onchange={(v) => settingsStore.setDesignerBrushSizeStep(v)}
        />
        <span class="setting-desc">{$t('settings.designerBrushSizeStepDesc')}</span>
    </div>
    <div class="slider-row">
        <Slider
            layout="inline"
            label={$t('settings.designerBrushSmoothing')}
            min={0}
            max={100}
            step={5}
            value={designer.brushSmoothing}
            format={percent}
            onchange={(v) => settingsStore.setDesignerBrushSmoothing(v)}
        />
    </div>
    <Switch
        label={$t('settings.designerQuickShape')}
        description={$t('settings.designerQuickShapeDesc')}
        checked={designer.quickShape}
        onchange={(value) => settingsStore.updateDesigner({ quickShape: value })}
    />
</SettingsSection>

<SettingsSection title={$t('settings.designerHistory')} icon="history">
    <div class="slider-row">
        <Slider
            layout="inline"
            label={$t('settings.designerHistoryMemoryLimit')}
            min={100}
            max={2000}
            step={50}
            value={designer.historyMemoryLimitMb}
            format={(value) => `${value} MB`}
            onchange={(v) => settingsStore.setDesignerHistoryMemoryLimitMb(v)}
        />
    </div>

    <Switch
        label={$t('settings.designerAutosaveEnabled')}
        description={$t('settings.designerAutosaveEnabledDesc')}
        checked={designer.autosaveEnabled}
        onchange={(value) => settingsStore.updateDesigner({ autosaveEnabled: value })}
    />

    {#if designer.autosaveEnabled}
        <div class="setting-children">
            <div class="slider-row">
                <Slider
                    layout="inline"
                    label={$t('settings.designerAutosaveInterval')}
                    min={30}
                    max={600}
                    step={30}
                    value={designer.autosaveIntervalSec}
                    format={(value) => `${value} ${$t('settings.secondsShort')}`}
                    onchange={(v) => settingsStore.updateDesigner({ autosaveIntervalSec: v })}
                />
            </div>
        </div>
    {/if}
</SettingsSection>

<SettingsSection title={$t('settings.designerDisplay')} icon="monitor">
    <Switch
        label={$t('settings.designerShowRulersDefault')}
        description={$t('settings.designerShowRulersDefaultDesc')}
        checked={designer.showRulersDefault}
        onchange={(value) => settingsStore.updateDesigner({ showRulersDefault: value })}
    />
    <Switch
        label={$t('settings.designerShowGuidesDefault')}
        description={$t('settings.designerShowGuidesDefaultDesc')}
        checked={designer.showGuidesDefault}
        onchange={(value) => settingsStore.updateDesigner({ showGuidesDefault: value })}
    />
    <Switch
        label={$t('settings.designerSnapToPixels')}
        description={$t('settings.designerSnapToPixelsDesc')}
        checked={designer.snapToPixels}
        onchange={(value) => settingsStore.updateDesigner({ snapToPixels: value })}
    />
    <Switch
        label={$t('settings.designerSmartGuides')}
        description={$t('settings.designerSmartGuidesDesc')}
        checked={designer.smartGuides}
        onchange={(value) => settingsStore.updateDesigner({ smartGuides: value })}
    />
    <Switch
        label={$t('settings.designerCtrlWheelZoom')}
        description={$t('settings.designerCtrlWheelZoomDesc')}
        checked={designer.ctrlWheelZoom}
        onchange={(value) => settingsStore.updateDesigner({ ctrlWheelZoom: value })}
    />
    <Switch
        label={$t('settings.designerPlaceAsSmartObject')}
        description={$t('settings.designerPlaceAsSmartObjectDesc')}
        checked={designer.placeAsSmartObject}
        onchange={(value) => settingsStore.updateDesigner({ placeAsSmartObject: value })}
    />
    <Switch
        label={$t('settings.designerGpu')}
        description={$t('settings.designerGpuDesc')}
        checked={designer.gpuAcceleration}
        onchange={(value) => settingsStore.updateDesigner({ gpuAcceleration: value })}
    />
    <span class="setting-desc dynamic">{gpuModeText}</span>
    {#if designer.gpuAcceleration}
        <div class="slider-row">
            <Slider
                layout="inline"
                label={$t('settings.designerGpuMemoryLimit')}
                min={256}
                max={8192}
                step={256}
                value={designer.gpuMemoryLimitMb}
                format={(value) => `${value} MB`}
                onchange={(v) => settingsStore.setDesignerGpuMemoryLimitMb(v)}
            />
        </div>
    {/if}
    <div class="slider-row">
        <Slider
            layout="inline"
            label={$t('settings.designerZoomSpeed')}
            min={0.1}
            max={5}
            step={0.1}
            value={designer.zoomSpeed}
            format={factor}
            onchange={(v) => settingsStore.setDesignerZoomSpeed(v)}
        />
    </div>
    <div class="slider-row">
        <Slider
            layout="inline"
            label={$t('settings.designerMarchingAntsSpeed')}
            min={0.1}
            max={5}
            step={0.1}
            value={designer.marchingAntsSpeed}
            format={factor}
            onchange={(v) => settingsStore.setDesignerMarchingAntsSpeed(v)}
        />
    </div>
</SettingsSection>

<SettingsSection title={$t('settings.designerExport')} icon="saveAs">
    <Switch
        label={$t('settings.designerKeepGpsOnExport')}
        description={$t('settings.designerKeepGpsOnExportDesc')}
        checked={designer.keepGpsOnExport}
        onchange={(value) => settingsStore.updateDesigner({ keepGpsOnExport: value })}
    />
    <Switch
        label={$t('settings.designerKeepPlaceNamesOnExport')}
        description={$t('settings.designerKeepPlaceNamesOnExportDesc')}
        checked={designer.keepPlaceNamesOnExport}
        onchange={(value) => settingsStore.updateDesigner({ keepPlaceNamesOnExport: value })}
    />
</SettingsSection>
