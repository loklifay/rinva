<script lang="ts">
    import { flushSync, untrack } from 'svelte';
    import { Icon, IconButton, ToggleGroup, ToggleOption } from '#lib/components/ui/index.js';
    import { t } from '#lib/i18n/index.js';
    import { designerStore } from '#lib/stores/designer.svelte.js';
    import { settingsStore } from '#lib/stores/settings.svelte.js';
    import type {
        AssistantKind,
        ColorPickRequest,
        ContentMoveMode,
        DodgeBurnRange,
        GradientType,
        HistoryActionOptions,
        Layer,
        SelectionMode,
        LiquifyMode,
        PuppetDensity,
        SpongeMode,
        SymmetryMode,
        ToolOptions,
        TransformMode
    } from '#lib/types/designer.js';
    import type { BrushPreset } from '#lib/types/settings.js';
    import { contextMenuStore } from '#lib/stores/contextMenu.svelte.js';
    import {
        presetLabel as presetLabelOf,
        presetMatches,
        presetOptions,
        renamePreset,
        usedBrushTips
    } from './brushPresets';
    import { designerLibrary } from './designerLibrary.svelte';
    import { PAINT_MODES, modeOptions } from './blendModes';
    import { ASSISTANT_KINDS } from './assistants';
    import { TOOL_ICONS, TOOL_LABEL_KEYS, shownToolOptions, type ToolOptionId } from './toolDefs';
    import BrushDynamics from './BrushDynamics.svelte';
    import DesignerPopover from './DesignerPopover.svelte';
    import MenuSelect from './MenuSelect.svelte';
    import ScrubField from './ScrubField.svelte';
    import StableLabel from './StableLabel.svelte';
    import { getTool } from './tools';
    import { FILL_LINEART_MAX } from './tools/FillTool';
    import { MAGNETIC_WIDTH_MAX, MAGNETIC_WIDTH_MIN } from './tools/magneticTrace';
    import { WARP_MAX_CELLS } from './tools/meshTransform';
    import {
        ALIGN_ICONS,
        ALIGN_KINDS,
        DISTRIBUTE_ICONS,
        DISTRIBUTE_KINDS,
        MIN_DISTRIBUTE_UNITS,
        arrangeUnitCount,
        type ArrangeRequest
    } from './layerAlign';
    import type { TextTool } from './tools/TextTool';
    import {
        SHAPE_TOOLS,
        shapeOptionsOf,
        textOptionsOf,
        withShapeOptions,
        withTextOptions
    } from './vectorOptions';

    interface Props {
        /** Records a history step for an edit made in the bar (vector layer or assistants). */
        onHistory?: (action: string, options?: HistoryActionOptions) => void;
        /** The mode opens the colour picker: the bar is translated and blurred. */
        onPickColor?: (request: ColorPickRequest) => void;
        /** Align and distribute for the selected layers; a mode command. */
        onArrange?: (request: ArrangeRequest) => void;
    }

    let { onHistory, onPickColor, onArrange }: Props = $props();

    const arrangeable = $derived(arrangeUnitCount(designerStore.selectedLayers()));

    const currentTool = $derived(designerStore.state.currentTool);
    const options = $derived(designerStore.state.toolOptions);
    const shown = $derived(shownToolOptions(currentTool, options));

    /**
     * Vector layer edited by the bar: the selected text or shape. Without one, the bar sets
     * parameters for future layers.
     */
    const vectorTarget = $derived.by((): Layer | null => {
        const id = designerStore.state.activeLayerId;
        const layer = designerStore.state.layers.find((item) => item.id === id);
        if (!layer || layer.locked) return null;
        if (currentTool === 'text' && layer.kind === 'text') return layer;
        if (SHAPE_TOOLS[currentTool] && layer.kind === 'shape') return layer;
        return null;
    });

    // The selected layer's parameters are copied into the tool, including after undo.
    $effect(() => {
        const text = vectorTarget?.text;
        const shape = vectorTarget?.shape;
        untrack(() => {
            if (text) designerStore.setToolOptions(textOptionsOf(text));
            else if (shape) designerStore.setToolOptions(shapeOptionsOf(shape));
        });
    });

    /**
     * History step for a layer edit. While text input is open, the edit belongs to the input,
     * which records the step when it closes.
     */
    function recordVectorEdit(layer: Layer): void {
        const editing = (getTool('text') as TextTool | undefined)?.editingLayerId();
        if (editing === layer.id) return;
        const action = layer.kind === 'text' ? 'textEdit' : 'shapeEdit';
        onHistory?.(action, { layerIds: [], merge: `${action}:${layer.id}` });
    }

    function applyToTarget(): void {
        const layer = vectorTarget;
        if (!layer) return;
        const next = designerStore.state.toolOptions;
        if (layer.text) designerStore.setLayerText(layer.id, withTextOptions(layer.text, next));
        else if (layer.shape) {
            designerStore.setLayerShape(
                layer.id,
                withShapeOptions(layer.shape, next, designerStore.state.foregroundColor)
            );
        }
        recordVectorEdit(layer);
    }

    function pickColor(
        event: MouseEvent,
        title: string,
        read: () => string,
        apply: (color: string) => void
    ): void {
        const anchor = (event.currentTarget as HTMLElement).getBoundingClientRect();
        onPickColor?.({ title, anchor, read, apply });
    }

    /** Colour of the selected layer; edits go to the layer and merge into one step. */
    function pickLayerColor(
        event: MouseEvent,
        title: string,
        read: (layer: Layer) => string | null,
        write: (layer: Layer, color: string) => void
    ): void {
        pickColor(
            event,
            title,
            () => (vectorTarget && read(vectorTarget)) ?? designerStore.state.foregroundColor,
            (color) => {
                const layer = vectorTarget;
                if (!layer) return;
                write(layer, color);
                recordVectorEdit(layer);
            }
        );
    }

    let brushAnchor: HTMLButtonElement | undefined = $state();
    let textAnchor: HTMLButtonElement | undefined = $state();
    let brushOpen = $state(false);
    let textOpen = $state(false);

    function has(id: ToolOptionId): boolean {
        return shown.includes(id);
    }

    function set<K extends keyof ToolOptions>(key: K, value: ToolOptions[K]): void {
        designerStore.setToolOption(key, value);
        applyToTarget();
    }

    /**
     * The selected preset is the one whose parameters equal the current ones; no "active preset"
     * is stored.
     */
    const presets = $derived(settingsStore.state.designer.brushPresets);

    const presetName = $derived(
        presets.find((preset: BrushPreset) => presetMatches(preset, options))?.name ?? ''
    );

    function presetLabel(name: string): string {
        return presetLabelOf(name, $t);
    }

    const brushLabels = $derived([
        $t('designer.options.brushShape'),
        ...presets.map((preset: BrushPreset) => presetLabel(preset.name))
    ]);

    let renamingPreset = $state<string | null>(null);
    let renamedPreset = $state('');

    function startPresetRename(name: string) {
        renamingPreset = name;
        renamedPreset = presetLabel(name);
    }

    function finishPresetRename() {
        const from = renamingPreset;
        renamingPreset = null;
        if (!from) return;
        const next = renamePreset(presets, from, renamedPreset, $t);
        if (next) settingsStore.updateDesigner({ brushPresets: next });
    }

    /** Focus returns to the list item that replaced the field. */
    function handlePresetRenameKeydown(event: KeyboardEvent) {
        event.stopPropagation();
        if (event.key !== 'Enter' && event.key !== 'Escape') return;
        event.preventDefault();
        const field = event.currentTarget as HTMLElement;
        const list = field.parentElement;
        const index = list ? [...list.children].indexOf(field) : -1;
        if (event.key === 'Enter') finishPresetRename();
        else renamingPreset = null;
        flushSync();
        (list?.children[index] as HTMLElement | undefined)?.focus();
    }

    function handlePresetKeydown(event: KeyboardEvent, name: string) {
        if (event.key === 'F2') {
            event.preventDefault();
            startPresetRename(name);
        } else if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) {
            event.preventDefault();
            const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
            openPresetMenu(name, rect.left, rect.bottom);
        }
    }

    function openPresetMenu(name: string, x: number, y: number) {
        const translate = $t;
        contextMenuStore.open(
            x,
            y,
            [
                {
                    id: 'rename',
                    label: translate('designer.options.brushPresetRename'),
                    icon: 'edit',
                    action: () => startPresetRename(name)
                },
                {
                    id: 'delete',
                    label: translate('designer.options.brushPresetDelete'),
                    icon: 'delete',
                    danger: true,
                    action: () => deletePreset(name)
                }
            ],
            'designer-brush-presets'
        );
    }

    function applyPreset(name: string) {
        const preset = presets.find((item: BrushPreset) => item.name === name);
        if (preset) designerStore.setToolOptions(presetOptions(preset));
    }

    function saveBrushPreset() {
        const taken = presets.map((preset: BrushPreset) => preset.name);
        let index = presets.length + 1;
        let name = $t('designer.options.brushPresetName', { values: { n: index } });
        while (taken.includes(name)) {
            index += 1;
            name = $t('designer.options.brushPresetName', { values: { n: index } });
        }

        settingsStore.updateDesigner({
            brushPresets: [
                ...presets,
                {
                    name,
                    size: options.size,
                    hardness: options.hardness,
                    opacity: options.opacity,
                    flow: options.flow,
                    angle: options.brushAngle,
                    roundness: options.brushRoundness,
                    spacing: options.brushSpacing,
                    scatter: options.brushScatter,
                    ...(options.brushTip ? { tip: options.brushTip } : {}),
                    dynamics: $state.snapshot(options.brushDynamics)
                }
            ]
        });
    }

    function deletePreset(name: string) {
        const next = presets.filter((preset: BrushPreset) => preset.name !== name);
        settingsStore.updateDesigner({ brushPresets: next });
        designerLibrary.pruneBrushTips(usedBrushTips(next, options.brushTip));
    }

    const selectionModes: { value: SelectionMode; icon: string; label: string }[] = $derived([
        { value: 'new', icon: 'M3 3h18v18H3z', label: $t('designer.options.selectionNew') },
        {
            value: 'add',
            icon: 'M3 3h12v12H3zM9 9h12v12H9z',
            label: $t('designer.options.selectionAdd')
        },
        {
            value: 'subtract',
            icon: 'M3 3h12v12H3zM9 9h12v12H9zM9 9h6v6H9z',
            label: $t('designer.options.selectionSubtract')
        },
        {
            value: 'intersect',
            icon: 'M9 9h6v6H9zM3 9V3h6M21 15v6h-6',
            label: $t('designer.options.selectionIntersect')
        }
    ]);

    const transformModeOptions: { value: TransformMode; label: string }[] = $derived([
        { value: 'free', label: $t('designer.options.transformFree') },
        { value: 'skew', label: $t('designer.options.transformSkew') },
        { value: 'distort', label: $t('designer.options.transformDistort') },
        { value: 'perspective', label: $t('designer.options.transformPerspective') },
        { value: 'warp', label: $t('designer.options.transformWarp') },
        { value: 'puppet', label: $t('designer.options.transformPuppet') },
        { value: 'contentAware', label: $t('designer.options.transformContentAware') }
    ]);

    const contentAwareProtectOptions: { value: string; label: string }[] = $derived([
        { value: '', label: $t('designer.options.contentAwareProtectNone') },
        ...designerStore.state.savedSelections.map((saved) => ({
            value: saved.id,
            label: saved.name
        }))
    ]);

    const puppetDensityOptions: { value: PuppetDensity; label: string }[] = $derived([
        { value: 'fewer', label: $t('designer.options.puppetDensityFewer') },
        { value: 'normal', label: $t('designer.options.puppetDensityNormal') },
        { value: 'more', label: $t('designer.options.puppetDensityMore') }
    ]);

    const assistantKinds: { value: AssistantKind; label: string }[] = $derived(
        ASSISTANT_KINDS.map((kind) => ({
            value: kind,
            label: $t(`designer.options.assistantKinds.${kind}`)
        }))
    );

    function clearAssistants() {
        designerStore.setAssistants([]);
        onHistory?.('assistantsClear', { layerIds: [] });
    }

    const quickSelectModes: { value: ToolOptions['quickSelectMode']; label: string }[] = $derived([
        { value: 'color', label: $t('designer.options.quickSelectColor') },
        { value: 'object', label: $t('designer.options.quickSelectObject') }
    ]);

    const paintModeOptions = $derived(modeOptions(PAINT_MODES, $t));

    const gradientOptions: { value: GradientType; label: string }[] = $derived([
        { value: 'linear', label: $t('designer.options.gradientLinear') },
        { value: 'radial', label: $t('designer.options.gradientRadial') },
        { value: 'angle', label: $t('designer.options.gradientAngle') },
        { value: 'reflected', label: $t('designer.options.gradientReflected') }
    ]);

    const dodgeBurnOptions: { value: DodgeBurnRange; label: string }[] = $derived([
        { value: 'shadows', label: $t('designer.options.shadows') },
        { value: 'midtones', label: $t('designer.options.midtones') },
        { value: 'highlights', label: $t('designer.options.highlights') }
    ]);

    const spongeOptions: { value: SpongeMode; label: string }[] = $derived([
        { value: 'saturate', label: $t('designer.options.saturate') },
        { value: 'desaturate', label: $t('designer.options.desaturate') }
    ]);

    const contentMoveOptions: { value: ContentMoveMode; label: string }[] = $derived([
        { value: 'move', label: $t('designer.options.contentMoveMove') },
        { value: 'extend', label: $t('designer.options.contentMoveExtend') }
    ]);

    const symmetryOptions: { value: SymmetryMode; label: string }[] = $derived([
        { value: 'off', label: $t('designer.options.symmetryOff') },
        { value: 'vertical', label: $t('designer.options.symmetryVertical') },
        { value: 'horizontal', label: $t('designer.options.symmetryHorizontal') },
        { value: 'both', label: $t('designer.options.symmetryBoth') }
    ]);

    const liquifyOptions: { value: LiquifyMode; label: string }[] = $derived([
        { value: 'push', label: $t('designer.options.liquifyPush') },
        { value: 'bloat', label: $t('designer.options.liquifyBloat') },
        { value: 'pucker', label: $t('designer.options.liquifyPucker') },
        { value: 'reconstruct', label: $t('designer.options.liquifyReconstruct') }
    ]);

    const sampleOptions: { value: number; label: string }[] = $derived([
        { value: 1, label: $t('designer.options.samplePoint') },
        { value: 3, label: $t('designer.options.sample3') },
        { value: 5, label: $t('designer.options.sample5') },
        { value: 9, label: $t('designer.options.sample9') }
    ]);

    // WebView2 cannot list system fonts; this set contains only fonts shipped with Windows.
    const fontOptions = [
        'Arial',
        'Calibri',
        'Cambria',
        'Comic Sans MS',
        'Consolas',
        'Courier New',
        'Georgia',
        'Impact',
        'Segoe UI',
        'Tahoma',
        'Times New Roman',
        'Trebuchet MS',
        'Verdana'
    ].map((font) => ({ value: font, label: font }));

    const alignOptions: { value: ToolOptions['textAlign']; label: string }[] = $derived([
        { value: 'left', label: $t('designer.options.alignLeft') },
        { value: 'center', label: $t('designer.options.alignCenter') },
        { value: 'right', label: $t('designer.options.alignRight') }
    ]);
</script>

{#snippet swatch(label: string, color: string, onpick: (event: MouseEvent) => void)}
    <button
        class="swatch"
        title={label}
        aria-label={label}
        style:--swatch-color={color}
        onclick={onpick}
    ></button>
{/snippet}

{#snippet chip(
    key:
        | 'contiguous'
        | 'sampleAllLayers'
        | 'antiAlias'
        | 'stampAligned'
        | 'shapeFill'
        | 'mixLoadAfter'
        | 'mixCleanAfter'
        | 'cropStraighten'
        | 'shapeStroke'
        | 'gradientReverse'
        | 'gradientTransparent'
        | 'puppetShowMesh'
        | 'contentAwareSkin'
        | 'contentMoveTransform'
)}
    <ToggleOption
        active={options[key]}
        onclick={() => set(key, !options[key])}
        title={$t(`designer.options.${key}`)}
    >
        {$t(`designer.options.${key}`)}
    </ToggleOption>
{/snippet}

<div class="tool-options">
    <span class="tool-label" title={$t(TOOL_LABEL_KEYS[currentTool])}>
        <Icon name={TOOL_ICONS[currentTool]} size={15} strokeWidth={1.5} />
        <span class="tool-name">{$t(TOOL_LABEL_KEYS[currentTool])}</span>
    </span>

    {#if has('arrange')}
        <div class="arrange" role="group" aria-label={$t('designer.arrange.align')}>
            {#each ALIGN_KINDS as kind (kind)}
                <IconButton
                    size={24}
                    disabled={arrangeable === 0}
                    title={$t(`designer.arrange.alignKind.${kind}`)}
                    onclick={() => onArrange?.({ mode: 'align', kind })}
                >
                    <Icon name={ALIGN_ICONS[kind]} size={15} strokeWidth={1.5} />
                </IconButton>
            {/each}
        </div>
        <div class="arrange" role="group" aria-label={$t('designer.arrange.distribute')}>
            {#each DISTRIBUTE_KINDS as kind (kind)}
                <IconButton
                    size={24}
                    disabled={arrangeable < MIN_DISTRIBUTE_UNITS}
                    title={$t(`designer.arrange.distributeKind.${kind}`)}
                    onclick={() => onArrange?.({ mode: 'distribute', kind })}
                >
                    <Icon name={DISTRIBUTE_ICONS[kind]} size={15} strokeWidth={1.5} />
                </IconButton>
            {/each}
        </div>
    {/if}

    {#if has('quickSelectMode')}
        <MenuSelect
            label={$t('designer.options.quickSelectMode')}
            value={options.quickSelectMode}
            options={quickSelectModes}
            onchange={(value) => set('quickSelectMode', value)}
        />
    {/if}

    {#if has('selectionMode')}
        <ToggleGroup
            value={options.selectionMode}
            onchange={(mode) => set('selectionMode', mode)}
            label={$t('designer.options.selectionMode')}
        >
            {#each selectionModes as mode (mode.value)}
                <ToggleOption value={mode.value} icon title={mode.label}>
                    <svg
                        width="14"
                        height="14"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="1.5"
                    >
                        <path d={mode.icon} />
                    </svg>
                </ToggleOption>
            {/each}
        </ToggleGroup>
    {/if}

    {#if has('size')}
        <ScrubField
            label={$t('designer.options.size')}
            value={options.size}
            min={1}
            max={500}
            unit="px"
            onchange={(value) => set('size', value)}
        />
    {/if}

    {#if has('hardness')}
        <ScrubField
            label={$t('designer.options.hardness')}
            value={options.hardness}
            min={0}
            max={100}
            unit="%"
            onchange={(value) => set('hardness', value)}
        />
    {/if}

    {#if has('paintMode')}
        <MenuSelect
            label={$t('designer.options.paintMode')}
            value={options.paintMode}
            options={paintModeOptions}
            onchange={(value) => set('paintMode', value)}
        />
    {/if}

    {#if has('opacity')}
        <ScrubField
            label={$t('designer.options.opacity')}
            value={options.opacity}
            min={1}
            max={100}
            unit="%"
            onchange={(value) => set('opacity', value)}
        />
    {/if}

    {#if has('flow')}
        <ScrubField
            label={$t('designer.options.flow')}
            value={options.flow}
            min={1}
            max={100}
            unit="%"
            onchange={(value) => set('flow', value)}
        />
    {/if}

    {#if has('mix')}
        <ScrubField
            label={$t('designer.options.mixWetness')}
            value={options.mixWetness}
            min={0}
            max={100}
            unit="%"
            onchange={(value) => set('mixWetness', value)}
        />
        <ScrubField
            label={$t('designer.options.mixLoad')}
            value={options.mixLoad}
            min={1}
            max={100}
            unit="%"
            onchange={(value) => set('mixLoad', value)}
        />
        <ScrubField
            label={$t('designer.options.mixBlend')}
            value={options.mixBlend}
            min={0}
            max={100}
            unit="%"
            onchange={(value) => set('mixBlend', value)}
        />
        {@render chip('mixLoadAfter')}
        {@render chip('mixCleanAfter')}
    {/if}

    {#if has('brushShape')}
        <div class="popover-host">
            <button
                bind:this={brushAnchor}
                class="option-button"
                class:open={brushOpen}
                aria-expanded={brushOpen}
                onclick={() => (brushOpen = !brushOpen)}
                title={$t('designer.options.brushShape')}
            >
                <span
                    class="brush-tip"
                    style:--tip-squeeze={options.brushRoundness / 100}
                    style:--tip-angle="{options.brushAngle}deg"
                    style:--tip-soft="{100 - options.hardness}%"
                ></span>
                <StableLabel
                    text={presetName ? presetLabel(presetName) : $t('designer.options.brushShape')}
                    variants={brushLabels}
                />
                <Icon name="chevronDown" size={12} />
            </button>
            <DesignerPopover
                open={brushOpen}
                label={$t('designer.options.brushShape')}
                anchor={brushAnchor}
                onclose={() => (brushOpen = false)}
            >
                <div class="popover-row">
                    <span class="popover-caption">{$t('designer.options.brushPreset')}</span>
                    <IconButton
                        size={24}
                        title={$t('designer.options.brushPresetSave')}
                        onclick={saveBrushPreset}
                    >
                        <Icon name="plus" size={14} />
                    </IconButton>
                    <IconButton
                        size={24}
                        disabled={presetName === ''}
                        title={$t('designer.options.brushPresetDelete')}
                        onclick={() => deletePreset(presetName)}
                    >
                        <Icon name="delete" size={14} />
                    </IconButton>
                </div>
                <div
                    class="preset-list"
                    role="listbox"
                    aria-label={$t('designer.options.brushPreset')}
                >
                    {#each presets as preset (preset.name)}
                        {#if renamingPreset === preset.name}
                            <!-- svelte-ignore a11y_autofocus -->
                            <input
                                class="preset-name-input underline-field"
                                type="text"
                                aria-label={$t('designer.options.brushPresetRename')}
                                bind:value={renamedPreset}
                                onblur={finishPresetRename}
                                onkeydown={handlePresetRenameKeydown}
                                autofocus
                            />
                        {:else}
                            <button
                                class="preset-item"
                                class:selected={preset.name === presetName}
                                role="option"
                                aria-selected={preset.name === presetName}
                                title={$t('designer.options.brushPresetHint')}
                                data-designer-keys="F2 ContextMenu Shift+F10"
                                onclick={() => applyPreset(preset.name)}
                                ondblclick={() => startPresetRename(preset.name)}
                                onkeydown={(event) => handlePresetKeydown(event, preset.name)}
                                oncontextmenu={(event) => {
                                    event.preventDefault();
                                    openPresetMenu(preset.name, event.clientX, event.clientY);
                                }}
                            >
                                {presetLabel(preset.name)}
                            </button>
                        {/if}
                    {/each}
                </div>
                <div class="popover-grid">
                    <ScrubField
                        label={$t('designer.options.brushAngle')}
                        value={options.brushAngle}
                        min={0}
                        max={180}
                        unit="°"
                        onchange={(value) => set('brushAngle', value)}
                    />
                    <ScrubField
                        label={$t('designer.options.brushRoundness')}
                        value={options.brushRoundness}
                        min={5}
                        max={100}
                        unit="%"
                        onchange={(value) => set('brushRoundness', value)}
                    />
                    <ScrubField
                        label={$t('designer.options.brushSpacing')}
                        value={options.brushSpacing}
                        min={1}
                        max={200}
                        unit="%"
                        onchange={(value) => set('brushSpacing', value)}
                    />
                    <ScrubField
                        label={$t('designer.options.brushScatter')}
                        value={options.brushScatter}
                        min={0}
                        max={200}
                        unit="%"
                        onchange={(value) => set('brushScatter', value)}
                    />
                    {#if options.brushTip}
                        <ToggleOption
                            active
                            onclick={() => set('brushTip', null)}
                            title={$t('designer.options.brushTipReset')}
                        >
                            {$t('designer.options.brushTip')}
                        </ToggleOption>
                    {/if}
                </div>
                <BrushDynamics
                    links={options.brushDynamics}
                    onchange={(links) => set('brushDynamics', links)}
                />
            </DesignerPopover>
        </div>
    {/if}

    {#if has('symmetry')}
        <MenuSelect
            label={$t('designer.options.symmetry')}
            value={options.symmetry}
            options={symmetryOptions}
            onchange={(value) => set('symmetry', value)}
        />
    {/if}

    {#if has('quickShape')}
        <ToggleOption
            active={settingsStore.state.designer.quickShape}
            onclick={() =>
                settingsStore.updateDesigner({
                    quickShape: !settingsStore.state.designer.quickShape
                })}
            title={$t('settings.designerQuickShapeDesc')}
        >
            {$t('designer.options.quickShape')}
        </ToggleOption>
    {/if}

    {#if has('assistantKind')}
        <MenuSelect
            label={$t('designer.options.assistantKind')}
            value={options.assistantKind}
            options={assistantKinds}
            onchange={(value) => set('assistantKind', value)}
        />
    {/if}

    {#if has('snapToAssistants')}
        <ToggleOption
            active={settingsStore.state.designer.snapToAssistants}
            onclick={() =>
                settingsStore.updateDesigner({
                    snapToAssistants: !settingsStore.state.designer.snapToAssistants
                })}
            title={$t('designer.options.snapToAssistantsDesc')}
        >
            {$t('designer.options.snapToAssistants')}
        </ToggleOption>
        <IconButton
            size={24}
            disabled={designerStore.state.assistants.length === 0}
            title={$t('designer.options.clearAssistants')}
            onclick={clearAssistants}
        >
            <Icon name="delete" size={15} strokeWidth={1.5} />
        </IconButton>
    {/if}

    {#if has('tolerance')}
        <ScrubField
            label={$t('designer.options.tolerance')}
            value={options.tolerance}
            min={0}
            max={255}
            onchange={(value) => set('tolerance', value)}
        />
    {/if}

    {#if has('fillGap')}
        <ScrubField
            label={$t('designer.options.fillGap')}
            value={options.fillGap}
            min={0}
            max={FILL_LINEART_MAX}
            unit="px"
            onchange={(value) => set('fillGap', value)}
        />
    {/if}

    {#if has('fillExpand')}
        <ScrubField
            label={$t('designer.options.fillExpand')}
            value={options.fillExpand}
            min={0}
            max={FILL_LINEART_MAX}
            unit="px"
            onchange={(value) => set('fillExpand', value)}
        />
    {/if}

    {#if has('magneticWidth')}
        <ScrubField
            label={$t('designer.options.magneticWidth')}
            value={options.magneticWidth}
            min={MAGNETIC_WIDTH_MIN}
            max={MAGNETIC_WIDTH_MAX}
            unit="px"
            onchange={(value) => set('magneticWidth', value)}
        />
    {/if}

    {#if has('magneticContrast')}
        <ScrubField
            label={$t('designer.options.magneticContrast')}
            value={options.magneticContrast}
            min={1}
            max={100}
            unit="%"
            onchange={(value) => set('magneticContrast', value)}
        />
    {/if}

    {#if has('magneticFrequency')}
        <ScrubField
            label={$t('designer.options.magneticFrequency')}
            value={options.magneticFrequency}
            min={0}
            max={100}
            onchange={(value) => set('magneticFrequency', value)}
        />
    {/if}

    {#if has('redEyeThreshold')}
        <ScrubField
            label={$t('designer.options.redEyeThreshold')}
            value={options.redEyeThreshold}
            min={0}
            max={100}
            onchange={(value) => set('redEyeThreshold', value)}
        />
    {/if}

    {#if has('feather')}
        <ScrubField
            label={$t('designer.options.feather')}
            value={options.feather}
            min={0}
            max={100}
            unit="px"
            onchange={(value) => set('feather', value)}
        />
    {/if}

    {#if has('contiguous')}{@render chip('contiguous')}{/if}
    {#if has('sampleAllLayers')}{@render chip('sampleAllLayers')}{/if}
    {#if has('antiAlias')}{@render chip('antiAlias')}{/if}
    {#if has('stampAligned')}{@render chip('stampAligned')}{/if}

    {#if has('gradientType')}
        <MenuSelect
            label={$t('designer.options.gradientType')}
            value={options.gradientType}
            options={gradientOptions}
            onchange={(value) => set('gradientType', value)}
        />
    {/if}
    {#if has('gradientReverse')}{@render chip('gradientReverse')}{/if}
    {#if has('gradientTransparent')}{@render chip('gradientTransparent')}{/if}

    {#if has('transformMode')}
        <MenuSelect
            label={$t('designer.options.transformMode')}
            value={options.transformMode}
            options={transformModeOptions}
            onchange={(value) => set('transformMode', value)}
        />
    {/if}

    {#if has('warpGrid')}
        <ScrubField
            label={$t('designer.options.warpColumns')}
            value={options.warpColumns}
            min={1}
            max={WARP_MAX_CELLS}
            onchange={(value) => set('warpColumns', value)}
        />
        <ScrubField
            label={$t('designer.options.warpRows')}
            value={options.warpRows}
            min={1}
            max={WARP_MAX_CELLS}
            onchange={(value) => set('warpRows', value)}
        />
    {/if}

    {#if has('puppetDensity')}
        <MenuSelect
            label={$t('designer.options.puppetDensity')}
            value={options.puppetDensity}
            options={puppetDensityOptions}
            onchange={(value) => set('puppetDensity', value)}
        />
    {/if}
    {#if has('puppetShowMesh')}{@render chip('puppetShowMesh')}{/if}

    {#if has('contentAwareAmount')}
        <ScrubField
            label={$t('designer.options.contentAwareAmount')}
            value={options.contentAwareAmount}
            min={0}
            max={100}
            unit="%"
            onchange={(value) => set('contentAwareAmount', value)}
        />
    {/if}
    {#if has('contentAwareProtect')}
        <MenuSelect
            label={$t('designer.options.contentAwareProtect')}
            value={contentAwareProtectOptions.some(
                (option) => option.value === options.contentAwareProtect
            )
                ? options.contentAwareProtect
                : ''}
            options={contentAwareProtectOptions}
            showLabel
            onchange={(value) => set('contentAwareProtect', value)}
        />
    {/if}
    {#if has('contentAwareSkin')}{@render chip('contentAwareSkin')}{/if}

    {#if has('cropStraighten')}{@render chip('cropStraighten')}{/if}

    {#if has('cropAngle')}
        <ScrubField
            label={$t('designer.options.cropAngle')}
            value={options.cropAngle}
            min={-45}
            max={45}
            step={0.1}
            unit="°"
            onchange={(value) => set('cropAngle', value)}
        />
    {/if}

    {#if has('sampleSize')}
        <MenuSelect
            label={$t('designer.options.sampleSize')}
            value={options.sampleSize}
            options={sampleOptions}
            onchange={(value) => set('sampleSize', value)}
        />
    {/if}

    {#if has('dodgeBurn')}
        <MenuSelect
            label={$t('designer.options.range')}
            value={options.dodgeBurnRange}
            options={dodgeBurnOptions}
            onchange={(value) => set('dodgeBurnRange', value)}
        />
        <ScrubField
            label={$t('designer.options.exposure')}
            value={options.exposure}
            min={1}
            max={100}
            unit="%"
            onchange={(value) => set('exposure', value)}
        />
    {/if}

    {#if has('spongeMode')}
        <MenuSelect
            label={$t('designer.options.mode')}
            value={options.spongeMode}
            options={spongeOptions}
            onchange={(value) => set('spongeMode', value)}
        />
    {/if}

    {#if has('contentMoveMode')}
        <MenuSelect
            label={$t('designer.options.mode')}
            value={options.contentMoveMode}
            options={contentMoveOptions}
            onchange={(value) => set('contentMoveMode', value)}
        />
    {/if}

    {#if has('contentMoveStructure')}
        <ScrubField
            label={$t('designer.options.contentMoveStructure')}
            value={options.contentMoveStructure}
            min={1}
            max={7}
            onchange={(value) => set('contentMoveStructure', value)}
        />
    {/if}

    {#if has('contentMoveColor')}
        <ScrubField
            label={$t('designer.options.contentMoveColor')}
            value={options.contentMoveColor}
            min={0}
            max={10}
            onchange={(value) => set('contentMoveColor', value)}
        />
    {/if}

    {#if has('contentMoveTransform')}{@render chip('contentMoveTransform')}{/if}

    {#if has('liquifyMode')}
        <MenuSelect
            label={$t('designer.options.mode')}
            value={options.liquifyMode}
            options={liquifyOptions}
            onchange={(value) => set('liquifyMode', value)}
        />
    {/if}

    {#if has('liquifyStrength')}
        <ScrubField
            label={$t('designer.options.strength')}
            value={options.liquifyStrength}
            min={0}
            max={100}
            unit="%"
            onchange={(value) => set('liquifyStrength', value)}
        />
    {/if}

    {#if has('shape')}
        {@render chip('shapeFill')}
        {@render chip('shapeStroke')}
        {#if vectorTarget?.shape}
            {@render swatch(
                $t('designer.options.fillColor'),
                vectorTarget.shape.fill ?? 'transparent',
                (event) =>
                    pickLayerColor(
                        event,
                        $t('designer.options.fillColor'),
                        (layer) => layer.shape?.fill ?? null,
                        (layer, fill) => {
                            if (layer.shape)
                                designerStore.setLayerShape(layer.id, { ...layer.shape, fill });
                        }
                    )
            )}
            {@render swatch(
                $t('designer.options.strokeColor'),
                vectorTarget.shape.stroke ?? 'transparent',
                (event) =>
                    pickLayerColor(
                        event,
                        $t('designer.options.strokeColor'),
                        (layer) => layer.shape?.stroke ?? null,
                        (layer, stroke) => {
                            if (layer.shape) {
                                designerStore.setLayerShape(layer.id, { ...layer.shape, stroke });
                            }
                        }
                    )
            )}
        {/if}
        {#if currentTool === 'shape-polygon' || currentTool === 'shape-star'}
            <ScrubField
                label={$t('designer.options.shapeSides')}
                value={options.shapeSides}
                min={3}
                max={12}
                onchange={(value) => set('shapeSides', value)}
            />
        {/if}
    {/if}

    {#if has('text')}
        {#if vectorTarget?.text}
            {@render swatch($t('designer.options.textColor'), vectorTarget.text.color, (event) =>
                pickLayerColor(
                    event,
                    $t('designer.options.textColor'),
                    (layer) => layer.text?.color ?? null,
                    (layer, color) => {
                        if (layer.text)
                            designerStore.setLayerText(layer.id, { ...layer.text, color });
                    }
                )
            )}
        {/if}
        <MenuSelect
            label={$t('designer.options.textFont')}
            value={options.textFont}
            options={fontOptions}
            onchange={(value) => set('textFont', value)}
        />
        <ScrubField
            label={$t('designer.options.textSize')}
            value={options.textSize}
            min={8}
            max={200}
            unit="px"
            onchange={(value) => set('textSize', value)}
        />
        <div class="text-style">
            <IconButton
                size={24}
                active={options.textBold}
                onclick={() => set('textBold', !options.textBold)}
                title={$t('designer.options.textBold')}
            >
                <strong>B</strong>
            </IconButton>
            <IconButton
                size={24}
                active={options.textItalic}
                onclick={() => set('textItalic', !options.textItalic)}
                title={$t('designer.options.textItalic')}
            >
                <em>I</em>
            </IconButton>
            <IconButton
                size={24}
                active={options.textUnderline}
                onclick={() => set('textUnderline', !options.textUnderline)}
                title={$t('designer.options.underline')}
            >
                <span style="text-decoration: underline">U</span>
            </IconButton>
            <IconButton
                size={24}
                active={options.textStrikethrough}
                onclick={() => set('textStrikethrough', !options.textStrikethrough)}
                title={$t('designer.options.strikethrough')}
            >
                <span style="text-decoration: line-through">S</span>
            </IconButton>
        </div>
        <MenuSelect
            label={$t('designer.options.textAlign')}
            value={options.textAlign}
            options={alignOptions}
            onchange={(value) => set('textAlign', value)}
        />
        <div class="popover-host">
            <button
                bind:this={textAnchor}
                class="option-button"
                class:open={textOpen}
                aria-expanded={textOpen}
                onclick={() => (textOpen = !textOpen)}
                title={$t('designer.options.more')}
            >
                <span>{$t('designer.options.more')}</span>
                <Icon name="chevronDown" size={12} />
            </button>
            <DesignerPopover
                open={textOpen}
                label={$t('designer.options.more')}
                anchor={textAnchor}
                align="end"
                onclose={() => (textOpen = false)}
            >
                <div class="popover-grid">
                    <ScrubField
                        label={$t('designer.options.spacing')}
                        value={options.textLetterSpacing}
                        min={-10}
                        max={50}
                        unit="px"
                        onchange={(value) => set('textLetterSpacing', value)}
                    />
                    <ScrubField
                        label={$t('designer.options.outline')}
                        value={options.textOutlineWidth}
                        min={0}
                        max={20}
                        unit="px"
                        onchange={(value) => set('textOutlineWidth', value)}
                    />
                    <ToggleOption
                        active={options.textShadow}
                        onclick={() => set('textShadow', !options.textShadow)}
                        title={$t('designer.options.shadow')}
                    >
                        {$t('designer.options.shadow')}
                    </ToggleOption>
                    <ScrubField
                        label={$t('designer.options.shadowBlur')}
                        value={options.textShadowBlur}
                        min={0}
                        max={50}
                        unit="px"
                        onchange={(value) => set('textShadowBlur', value)}
                    />
                    <div class="popover-row">
                        {@render swatch(
                            $t('designer.options.outlineColor'),
                            options.textOutlineColor,
                            (event) =>
                                pickColor(
                                    event,
                                    $t('designer.options.outlineColor'),
                                    () => designerStore.state.toolOptions.textOutlineColor,
                                    (color) => set('textOutlineColor', color)
                                )
                        )}
                        <span>{$t('designer.options.outlineColor')}</span>
                    </div>
                    <div class="popover-row">
                        {@render swatch(
                            $t('designer.options.shadowColor'),
                            options.textShadowColor,
                            (event) =>
                                pickColor(
                                    event,
                                    $t('designer.options.shadowColor'),
                                    () => designerStore.state.toolOptions.textShadowColor,
                                    (color) => set('textShadowColor', color)
                                )
                        )}
                        <span>{$t('designer.options.shadowColor')}</span>
                    </div>
                </div>
            </DesignerPopover>
        </div>
    {/if}
</div>

<style>
    .tool-options {
        display: flex;
        align-items: center;
        gap: var(--space-2xs);
        padding-right: var(--space-2xs);

        --toggle-fg: var(--on-dark-muted);
        --toggle-fg-hover: var(--on-dark);
        --toggle-bg-hover: var(--on-dark-fill);
        --toggle-bg-active: var(--on-dark-fill-active);
        --toggle-fg-active: var(--on-dark-strong);
        --toggle-group-bg: var(--on-dark-fill);
        --icon-btn-fg: var(--on-dark-secondary);
        --icon-btn-fg-hover: var(--on-dark-strong);
        --icon-btn-bg-hover: var(--on-dark-fill);
        --icon-btn-fg-active: var(--on-dark-strong);
        --icon-btn-bg-active: var(--on-dark-fill-active);
        --text-primary: var(--on-dark-strong);
        --text-secondary: var(--on-dark-secondary);
        --bg-secondary: var(--on-dark-fill);
        --bg-tertiary: var(--on-dark-fill);
        --border: var(--on-dark-border);
        --border-strong: var(--on-dark-border-strong);
    }

    .tool-options :global(.toggle-option) {
        height: 24px;
        font-size: var(--font-sm);
    }

    .tool-label {
        display: flex;
        align-items: center;
        gap: var(--space-2xs);
        padding: 0 var(--space-xs) 0 var(--space-3xs);
        color: var(--on-dark-secondary);
        font-size: var(--font-sm);
        white-space: nowrap;
    }

    @media (max-width: 1100px) {
        .tool-name {
            display: none;
        }
    }

    .popover-host {
        position: relative;
        flex-shrink: 0;
    }

    .option-button {
        display: flex;
        align-items: center;
        gap: var(--space-2xs);
        height: 24px;
        padding: 0 var(--space-2xs) 0 var(--space-xs);
        background: transparent;
        border: none;
        border-radius: var(--radius-md);
        color: var(--on-dark);
        font-family: inherit;
        font-size: var(--font-sm);
        white-space: nowrap;
        cursor: pointer;
        transition: background-color var(--duration-fast);
    }

    .option-button:hover,
    .option-button.open {
        background: var(--on-dark-fill-hover);
    }

    .option-button:focus-visible {
        outline: 2px solid var(--accent);
        outline-offset: 1px;
    }

    .brush-tip {
        width: 14px;
        height: 14px;
        border-radius: 50%;
        background: radial-gradient(
            circle,
            var(--on-dark-strong) calc(100% - var(--tip-soft)),
            transparent 100%
        );
        rotate: var(--tip-angle);
        scale: 1 var(--tip-squeeze);
    }

    .popover-row {
        display: flex;
        align-items: center;
        gap: var(--space-2xs);
    }

    .popover-grid {
        display: grid;
        grid-template-columns: repeat(2, minmax(170px, 1fr));
        gap: var(--space-2xs) var(--space-md);
    }

    .popover-caption {
        flex: 1;
        color: var(--on-dark-secondary);
        font-size: var(--font-sm);
    }

    .preset-list {
        display: flex;
        flex-direction: column;
        max-height: 180px;
        overflow-y: auto;
    }

    .preset-item,
    .preset-name-input {
        height: 24px;
        padding: 0 var(--space-2xs);
        font-family: inherit;
        font-size: var(--font-sm);
        text-align: left;
    }

    .preset-item {
        background: transparent;
        border: none;
        color: var(--on-dark);
        cursor: pointer;
    }

    .preset-item:hover {
        background: var(--on-dark-fill);
    }

    .preset-item.selected {
        background: var(--on-dark-fill-active);
        color: var(--on-dark-strong);
    }

    .preset-item:focus-visible {
        outline: 2px solid var(--accent);
        outline-offset: -2px;
    }

    .preset-name-input {
        color: var(--on-dark-strong);
    }

    .text-style,
    .arrange {
        display: flex;
        gap: 1px;
    }

    .swatch {
        flex-shrink: 0;
        width: 22px;
        height: 22px;
        padding: 0;
        border: 1px solid var(--on-dark-border-strong);
        border-radius: var(--radius-sm);
        background:
            linear-gradient(var(--swatch-color), var(--swatch-color)),
            repeating-conic-gradient(
                    var(--on-dark-checker-dark) 0 25%,
                    var(--on-dark-checker-light) 0 50%
                )
                50% / 8px 8px;
        cursor: pointer;
    }

    .swatch:focus-visible {
        outline: 2px solid var(--accent);
        outline-offset: 1px;
    }
</style>
