<script lang="ts">
    import {
        Button,
        HexColorField,
        Icon,
        IconButton,
        Modal,
        Slider,
        Switch
    } from '#lib/components/ui/index.js';
    import { t } from '#lib/i18n/index.js';
    import type {
        BevelKind,
        BevelTechnique,
        BlendIfChannel,
        BlendIfChannelKey,
        BlendMode,
        ContourShape,
        GlobalLight,
        GlowSource,
        GradientStop,
        LayerStyle,
        StrokeFill,
        StrokePosition,
        StyleChannels,
        StyleGradient
    } from '#lib/types/designer.js';
    import { hexToRgb, rgbToHex } from '#lib/utils.js';
    import { BLEND_MODES, modeOptions } from './blendModes';
    import BlendIfSlider from './BlendIfSlider.svelte';
    import { CONTOUR_IDS } from './contours';
    import { GRADIENT_SHAPES } from './gradientGeometry';
    import MenuSelect from './MenuSelect.svelte';
    import {
        BLEND_IF_CHANNELS,
        DEFAULT_LAYER_STYLE,
        STYLE_EFFECTS,
        STYLE_LIMITS,
        withEffect,
        type StyleEffectKey
    } from './layerStyleFormat';
    import { PATTERN_IDS, type PatternRef } from './patterns';
    import { designerLibrary } from './designerLibrary.svelte';

    interface Props {
        /** Layer whose style is edited; `null` when the dialog is closed. */
        layerId: string | null;
        style: LayerStyle | null;
        /** Document-wide global light, edited by effects that have the global-light flag. */
        light: GlobalLight;
        onchange: (style: LayerStyle) => void;
        onlight: (light: GlobalLight) => void;
        /** Restores the style the dialog opened with, keeping the dialog open. */
        onreset: () => void;
        onaccept: () => void;
        oncancel: () => void;
    }

    let { layerId, style, light, onchange, onlight, onreset, onaccept, oncancel }: Props = $props();

    type Page = 'blending' | StyleEffectKey;

    const current = $derived(style ?? DEFAULT_LAYER_STYLE);

    let page = $state<Page>('blending');
    let openedFor: string | null = null;

    $effect(() => {
        if (layerId === openedFor) return;
        openedFor = layerId;
        if (!layerId) return;
        page = STYLE_EFFECTS.find((key) => current[key].enabled) ?? 'blending';
    });

    const effectKey = (key: StyleEffectKey) => `layers.fx.effect.${key}`;

    const blendOptions = $derived(modeOptions(BLEND_MODES, $t));

    function patch<K extends StyleEffectKey>(key: K, fields: Partial<LayerStyle[K]>): void {
        onchange(withEffect(current, key, fields));
    }

    function toggle(key: StyleEffectKey, enabled: boolean): void {
        patch(key, { enabled });
    }

    function open(key: StyleEffectKey): void {
        page = key;
        if (!current[key].enabled) toggle(key, true);
    }

    const sortedStops = (stops: GradientStop[]) =>
        [...stops].sort((a, b) => a.position - b.position);

    function editStop(stops: GradientStop[], index: number, fields: Partial<GradientStop>) {
        return stops.map((stop, at) => (at === index ? { ...stop, ...fields } : stop));
    }

    /** A new stop goes in the middle of the widest gap, with the colour interpolated there. */
    function withStop(stops: GradientStop[]): GradientStop[] {
        const gap = (index: number) => stops[index + 1].position - stops[index].position;
        let widest = 0;
        for (let index = 1; index < stops.length - 1; index++) {
            if (gap(index) > gap(widest)) widest = index;
        }
        const left = stops[widest];
        const right = stops[widest + 1];
        const a = hexToRgb(left.color);
        const b = hexToRgb(right.color);
        return sortedStops([
            ...stops,
            {
                position: (left.position + right.position) / 2,
                color: rgbToHex({ r: (a.r + b.r) / 2, g: (a.g + b.g) / 2, b: (a.b + b.b) / 2 }),
                opacity: (left.opacity + right.opacity) / 2
            }
        ]);
    }

    const contourOptions = $derived(
        CONTOUR_IDS.map((id) => ({ value: id, label: $t(`layers.fx.contours.${id}`) }))
    );

    const gradientOptions = $derived(
        GRADIENT_SHAPES.map((shape) => ({
            value: shape,
            label: $t(`designer.fills.style.${shape}`)
        }))
    );

    const patternOptions = $derived([
        ...PATTERN_IDS.map((id): { value: PatternRef; label: string } => ({
            value: id,
            label: $t(`designer.patterns.${id}`)
        })),
        ...designerLibrary.knownPatterns.map((pattern) => ({
            value: pattern.id,
            label: pattern.name
        }))
    ]);

    /** With global light on, the effect angle is the document angle shared by all such effects. */
    function angleOf(effect: { useGlobalLight: boolean; angle: number }): number {
        return effect.useGlobalLight ? light.angle : effect.angle;
    }

    function setAngle(
        key: 'dropShadow' | 'innerShadow' | 'bevel',
        effect: { useGlobalLight: boolean },
        angle: number
    ): void {
        if (effect.useGlobalLight) onlight({ ...light, angle });
        else patch(key, { angle });
    }

    function setChannel(channel: keyof StyleChannels, on: boolean): void {
        onchange({ ...current, channels: { ...current.channels, [channel]: on } });
    }

    let blendIfChannel = $state<BlendIfChannelKey>('gray');

    function setBlendIf(fields: Partial<BlendIfChannel>): void {
        const blendIf = {
            ...current.blendIf,
            [blendIfChannel]: { ...current.blendIf[blendIfChannel], ...fields }
        };
        onchange({ ...current, blendIf });
    }
</script>

{#snippet contourControls(shape: ContourShape, onpick: (fields: Partial<ContourShape>) => void)}
    <MenuSelect
        label={$t('layers.fx.contour')}
        value={shape.contour}
        showLabel
        stretch
        options={contourOptions}
        onchange={(contour) => onpick({ contour })}
    />
    <Switch
        checked={shape.antiAliased}
        label={$t('layers.fx.antiAliased')}
        onchange={(antiAliased) => onpick({ antiAliased })}
    />
{/snippet}

{#snippet globalLightSwitch(checked: boolean, onpick: (useGlobalLight: boolean) => void)}
    <Switch {checked} label={$t('layers.fx.globalLight')} onchange={onpick} />
{/snippet}

{#snippet gradientControls(
    gradient: StyleGradient,
    onpick: (fields: Partial<StyleGradient>) => void
)}
    <MenuSelect
        label={$t('layers.fx.gradientKind')}
        value={gradient.kind}
        showLabel
        stretch
        options={gradientOptions}
        onchange={(kind) => onpick({ kind })}
    />
    <Slider
        value={gradient.angle}
        {...STYLE_LIMITS.angle}
        label={$t('layers.fx.angle')}
        format={(v) => `${v}°`}
        onchange={(angle) => onpick({ angle })}
    />
    <Slider
        value={gradient.scale}
        {...STYLE_LIMITS.gradientScale}
        label={$t('layers.fx.scale')}
        format={(v) => `${v} %`}
        onchange={(scale) => onpick({ scale })}
    />
    <Switch
        checked={gradient.reverse}
        label={$t('layers.fx.reverse')}
        onchange={(reverse) => onpick({ reverse })}
    />
    <div class="stops">
        <span class="pair-title">{$t('layers.fx.stops')}</span>
        {#each gradient.stops as stop, index (index)}
            {@const n = index + 1}
            <div class="stop">
                <HexColorField
                    value={stop.color}
                    label={$t('layers.fx.stopColor', { values: { n } })}
                    onchange={(color) =>
                        onpick({ stops: editStop(gradient.stops, index, { color }) })}
                />
                <Slider
                    value={stop.position}
                    {...STYLE_LIMITS.percent}
                    label={$t('layers.fx.stopPosition', { values: { n } })}
                    format={(v) => `${v} %`}
                    onchange={(position) =>
                        onpick({
                            stops: sortedStops(editStop(gradient.stops, index, { position }))
                        })}
                />
                <Slider
                    value={stop.opacity}
                    {...STYLE_LIMITS.percent}
                    label={$t('layers.fx.stopOpacity', { values: { n } })}
                    format={(v) => `${v} %`}
                    onchange={(opacity) =>
                        onpick({ stops: editStop(gradient.stops, index, { opacity }) })}
                />
                <IconButton
                    size="sm"
                    title={$t('layers.fx.removeStop', { values: { n } })}
                    disabled={gradient.stops.length <= STYLE_LIMITS.gradientStops.min}
                    onclick={() =>
                        onpick({ stops: gradient.stops.filter((_stop, at) => at !== index) })}
                >
                    <Icon name="delete" size={14} />
                </IconButton>
            </div>
        {/each}
        <Button
            size="sm"
            disabled={gradient.stops.length >= STYLE_LIMITS.gradientStops.max}
            onclick={() => onpick({ stops: withStop(gradient.stops) })}
        >
            {$t('layers.fx.addStop')}
        </Button>
    </div>
{/snippet}

{#snippet modeSelect(value: BlendMode, label: string, onpick: (mode: BlendMode) => void)}
    <MenuSelect {label} {value} options={blendOptions} showLabel stretch onchange={onpick} />
{/snippet}

{#snippet percent(value: number, label: string, onpick: (value: number) => void)}
    <Slider {value} {...STYLE_LIMITS.percent} {label} format={(v) => `${v} %`} onchange={onpick} />
{/snippet}

{#snippet pixels(
    value: number,
    limits: { min: number; max: number },
    label: string,
    onpick: (value: number) => void
)}
    <Slider {value} {...limits} {label} format={(v) => `${v} px`} onchange={onpick} />
{/snippet}

{#snippet degrees(value: number, label: string, onpick: (value: number) => void)}
    <Slider {value} {...STYLE_LIMITS.angle} {label} format={(v) => `${v}°`} onchange={onpick} />
{/snippet}

<Modal open={layerId !== null} title={$t('layers.fx.title')} icon="fx" onclose={oncancel}>
    <div class="style-dialog">
        <nav class="effect-list" aria-label={$t('layers.fx.effects')}>
            <button
                class="effect-name blending"
                class:selected={page === 'blending'}
                aria-current={page === 'blending'}
                onclick={() => (page = 'blending')}
            >
                {$t('layers.fx.blending')}
            </button>
            {#each STYLE_EFFECTS as key (key)}
                <div class="effect-row" class:selected={page === key}>
                    <input
                        type="checkbox"
                        checked={current[key].enabled}
                        aria-label={$t('layers.fx.enable', {
                            values: { name: $t(effectKey(key)) }
                        })}
                        onchange={(event) => toggle(key, event.currentTarget.checked)}
                    />
                    <button
                        class="effect-name"
                        aria-current={page === key}
                        onclick={() => open(key)}
                    >
                        {$t(effectKey(key))}
                    </button>
                </div>
            {/each}
        </nav>

        <section class="effect-settings">
            <h3 class="settings-title">
                {page === 'blending' ? $t('layers.fx.blending') : $t(effectKey(page))}
            </h3>

            {#if page === 'blending'}
                {@render percent(current.fillOpacity, $t('layers.fx.fillOpacity'), (fillOpacity) =>
                    onchange({ ...current, fillOpacity })
                )}
                <p class="hint">{$t('layers.fx.fillHint')}</p>
                <Switch
                    checked={current.blendInteriorAsGroup}
                    label={$t('layers.fx.blendInteriorAsGroup')}
                    onchange={(blendInteriorAsGroup) =>
                        onchange({ ...current, blendInteriorAsGroup })}
                />
                <div class="pair">
                    <span class="pair-title">{$t('layers.fx.channels')}</span>
                    {#each ['red', 'green', 'blue'] as const as channel (channel)}
                        <Switch
                            checked={current.channels[channel]}
                            label={$t(`layers.fx.channel.${channel}`)}
                            onchange={(on) => setChannel(channel, on)}
                        />
                    {/each}
                </div>
                <div class="pair">
                    <span class="pair-title">{$t('layers.fx.blendIf')}</span>
                    <MenuSelect
                        label={$t('layers.fx.blendIfChannel')}
                        value={blendIfChannel}
                        showLabel
                        stretch
                        options={BLEND_IF_CHANNELS.map((key) => ({
                            value: key,
                            label: $t(`layers.fx.channel.${key}`)
                        }))}
                        onchange={(key) => (blendIfChannel = key)}
                    />
                    <BlendIfSlider
                        label={$t('layers.fx.blendIfLayer')}
                        channel={blendIfChannel}
                        value={current.blendIf[blendIfChannel].layer}
                        onchange={(layer) => setBlendIf({ layer })}
                    />
                    <BlendIfSlider
                        label={$t('layers.fx.blendIfUnderlying')}
                        channel={blendIfChannel}
                        value={current.blendIf[blendIfChannel].underlying}
                        onchange={(underlying) => setBlendIf({ underlying })}
                    />
                    <p class="hint">{$t('layers.fx.blendIfHint')}</p>
                </div>
            {:else if page === 'bevel'}
                {@const bevel = current.bevel}
                <MenuSelect
                    label={$t('layers.fx.bevelKind')}
                    value={bevel.kind}
                    showLabel
                    stretch
                    options={[
                        { value: 'inner' as BevelKind, label: $t('layers.fx.bevelInner') },
                        { value: 'outer' as BevelKind, label: $t('layers.fx.bevelOuter') },
                        { value: 'emboss' as BevelKind, label: $t('layers.fx.bevelEmboss') },
                        { value: 'pillow' as BevelKind, label: $t('layers.fx.bevelPillow') }
                    ]}
                    onchange={(kind) => patch('bevel', { kind })}
                />
                <MenuSelect
                    label={$t('layers.fx.technique')}
                    value={bevel.technique}
                    showLabel
                    stretch
                    options={[
                        {
                            value: 'smooth' as BevelTechnique,
                            label: $t('layers.fx.techniqueSmooth')
                        },
                        {
                            value: 'chiselHard' as BevelTechnique,
                            label: $t('layers.fx.techniqueChiselHard')
                        },
                        {
                            value: 'chiselSoft' as BevelTechnique,
                            label: $t('layers.fx.techniqueChiselSoft')
                        }
                    ]}
                    onchange={(technique) => patch('bevel', { technique })}
                />
                <MenuSelect
                    label={$t('layers.fx.direction')}
                    value={bevel.direction}
                    showLabel
                    stretch
                    options={[
                        { value: 'up' as const, label: $t('layers.fx.directionUp') },
                        { value: 'down' as const, label: $t('layers.fx.directionDown') }
                    ]}
                    onchange={(direction) => patch('bevel', { direction })}
                />
                <Slider
                    value={bevel.depth}
                    {...STYLE_LIMITS.depth}
                    label={$t('layers.fx.depth')}
                    format={(v) => `${v} %`}
                    onchange={(depth) => patch('bevel', { depth })}
                />
                {@render pixels(bevel.size, STYLE_LIMITS.size, $t('layers.fx.size'), (size) =>
                    patch('bevel', { size })
                )}
                {@render pixels(
                    bevel.soften,
                    STYLE_LIMITS.soften,
                    $t('layers.fx.soften'),
                    (soften) => patch('bevel', { soften })
                )}
                {@render globalLightSwitch(bevel.useGlobalLight, (useGlobalLight) =>
                    patch('bevel', { useGlobalLight })
                )}
                {@render degrees(angleOf(bevel), $t('layers.fx.angle'), (angle) =>
                    setAngle('bevel', bevel, angle)
                )}
                <Slider
                    value={bevel.useGlobalLight ? light.altitude : bevel.altitude}
                    {...STYLE_LIMITS.altitude}
                    label={$t('layers.fx.altitude')}
                    format={(v) => `${v}°`}
                    onchange={(altitude) =>
                        bevel.useGlobalLight
                            ? onlight({ ...light, altitude })
                            : patch('bevel', { altitude })}
                />
                {@render contourControls(bevel, (fields) => patch('bevel', fields))}
                <div class="pair">
                    <span class="pair-title">{$t('layers.fx.highlight')}</span>
                    {@render modeSelect(
                        bevel.highlightMode,
                        $t('layers.fx.blendMode'),
                        (highlightMode) => patch('bevel', { highlightMode })
                    )}
                    <HexColorField
                        value={bevel.highlightColor}
                        label={$t('layers.fx.color')}
                        onchange={(highlightColor) => patch('bevel', { highlightColor })}
                    />
                    {@render percent(
                        bevel.highlightOpacity,
                        $t('layers.fx.opacity'),
                        (highlightOpacity) => patch('bevel', { highlightOpacity })
                    )}
                </div>
                <div class="pair">
                    <span class="pair-title">{$t('layers.fx.shadow')}</span>
                    {@render modeSelect(bevel.shadowMode, $t('layers.fx.blendMode'), (shadowMode) =>
                        patch('bevel', { shadowMode })
                    )}
                    <HexColorField
                        value={bevel.shadowColor}
                        label={$t('layers.fx.color')}
                        onchange={(shadowColor) => patch('bevel', { shadowColor })}
                    />
                    {@render percent(
                        bevel.shadowOpacity,
                        $t('layers.fx.opacity'),
                        (shadowOpacity) => patch('bevel', { shadowOpacity })
                    )}
                </div>
            {:else}
                {@const effect = current[page]}
                {@const key = page}
                {@render modeSelect(effect.blendMode, $t('layers.fx.blendMode'), (blendMode) =>
                    patch(key, { blendMode })
                )}
                {@render percent(effect.opacity, $t('layers.fx.opacity'), (opacity) =>
                    patch(key, { opacity })
                )}

                {#if page === 'stroke'}
                    {@const stroke = current.stroke}
                    {@render pixels(
                        stroke.width,
                        STYLE_LIMITS.strokeWidth,
                        $t('layers.fx.size'),
                        (width) => patch('stroke', { width })
                    )}
                    <MenuSelect
                        label={$t('layers.fx.position')}
                        value={stroke.position}
                        showLabel
                        stretch
                        options={[
                            {
                                value: 'outside' as StrokePosition,
                                label: $t('layers.fx.positionOutside')
                            },
                            {
                                value: 'inside' as StrokePosition,
                                label: $t('layers.fx.positionInside')
                            },
                            {
                                value: 'center' as StrokePosition,
                                label: $t('layers.fx.positionCenter')
                            }
                        ]}
                        onchange={(position) => patch('stroke', { position })}
                    />
                    <MenuSelect
                        label={$t('layers.fx.strokeFill')}
                        value={stroke.fill}
                        showLabel
                        stretch
                        options={[
                            { value: 'color' as StrokeFill, label: $t('layers.fx.fillColor') },
                            {
                                value: 'gradient' as StrokeFill,
                                label: $t('layers.fx.fillGradient')
                            },
                            { value: 'pattern' as StrokeFill, label: $t('layers.fx.fillPattern') }
                        ]}
                        onchange={(fill) => patch('stroke', { fill })}
                    />
                    {#if stroke.fill === 'gradient'}
                        {@render gradientControls(stroke.gradient, (fields) =>
                            patch('stroke', { gradient: { ...stroke.gradient, ...fields } })
                        )}
                    {:else if stroke.fill === 'pattern'}
                        <MenuSelect
                            label={$t('layers.fx.pattern')}
                            value={stroke.pattern}
                            showLabel
                            stretch
                            options={patternOptions}
                            onchange={(id) => patch('stroke', { pattern: id })}
                        />
                        <Slider
                            value={stroke.patternScale}
                            {...STYLE_LIMITS.patternScale}
                            label={$t('layers.fx.scale')}
                            format={(v) => `${v} %`}
                            onchange={(patternScale) => patch('stroke', { patternScale })}
                        />
                    {:else}
                        <HexColorField
                            value={stroke.color}
                            label={$t('layers.fx.color')}
                            onchange={(color) => patch('stroke', { color })}
                        />
                    {/if}
                {:else if page === 'dropShadow' || page === 'innerShadow'}
                    {@const shadow = current[page]}
                    {@const shadowKey = page}
                    <HexColorField
                        value={shadow.color}
                        label={$t('layers.fx.color')}
                        onchange={(color) => patch(shadowKey, { color })}
                    />
                    {@render globalLightSwitch(shadow.useGlobalLight, (useGlobalLight) =>
                        patch(shadowKey, { useGlobalLight })
                    )}
                    {@render degrees(angleOf(shadow), $t('layers.fx.angle'), (angle) =>
                        setAngle(shadowKey, shadow, angle)
                    )}
                    {@render pixels(
                        shadow.distance,
                        STYLE_LIMITS.distance,
                        $t('layers.fx.distance'),
                        (distance) => patch(shadowKey, { distance })
                    )}
                    {#if page === 'dropShadow'}
                        {@render percent(
                            current.dropShadow.spread,
                            $t('layers.fx.spread'),
                            (spread) => patch('dropShadow', { spread })
                        )}
                    {:else}
                        {@render percent(
                            current.innerShadow.choke,
                            $t('layers.fx.choke'),
                            (choke) => patch('innerShadow', { choke })
                        )}
                    {/if}
                    {@render pixels(shadow.size, STYLE_LIMITS.size, $t('layers.fx.size'), (size) =>
                        patch(shadowKey, { size })
                    )}
                    {@render percent(shadow.noise, $t('layers.fx.noise'), (noise) =>
                        patch(shadowKey, { noise })
                    )}
                    {@render contourControls(shadow, (fields) => patch(shadowKey, fields))}
                    {#if page === 'dropShadow'}
                        <Switch
                            checked={current.dropShadow.knockout}
                            label={$t('layers.fx.knockout')}
                            onchange={(knockout) => patch('dropShadow', { knockout })}
                        />
                    {/if}
                {:else if page === 'outerGlow' || page === 'innerGlow'}
                    {@const glow = current[page]}
                    {@const glowKey = page}
                    <HexColorField
                        value={glow.color}
                        label={$t('layers.fx.color')}
                        onchange={(color) => patch(glowKey, { color })}
                    />
                    {#if page === 'outerGlow'}
                        {@render percent(
                            current.outerGlow.spread,
                            $t('layers.fx.spread'),
                            (spread) => patch('outerGlow', { spread })
                        )}
                    {:else}
                        <MenuSelect
                            label={$t('layers.fx.source')}
                            value={current.innerGlow.source}
                            showLabel
                            stretch
                            options={[
                                { value: 'edge' as GlowSource, label: $t('layers.fx.sourceEdge') },
                                {
                                    value: 'center' as GlowSource,
                                    label: $t('layers.fx.sourceCenter')
                                }
                            ]}
                            onchange={(source) => patch('innerGlow', { source })}
                        />
                        {@render percent(current.innerGlow.choke, $t('layers.fx.choke'), (choke) =>
                            patch('innerGlow', { choke })
                        )}
                    {/if}
                    {@render pixels(glow.size, STYLE_LIMITS.size, $t('layers.fx.size'), (size) =>
                        patch(glowKey, { size })
                    )}
                    {@render percent(glow.noise, $t('layers.fx.noise'), (noise) =>
                        patch(glowKey, { noise })
                    )}
                    {@render contourControls(glow, (fields) => patch(glowKey, fields))}
                    <Slider
                        value={glow.range}
                        {...STYLE_LIMITS.range}
                        label={$t('layers.fx.range')}
                        format={(v) => `${v} %`}
                        onchange={(range) => patch(glowKey, { range })}
                    />
                {:else if page === 'satin'}
                    {@const satin = current.satin}
                    <HexColorField
                        value={satin.color}
                        label={$t('layers.fx.color')}
                        onchange={(color) => patch('satin', { color })}
                    />
                    {@render degrees(satin.angle, $t('layers.fx.angle'), (angle) =>
                        patch('satin', { angle })
                    )}
                    {@render pixels(
                        satin.distance,
                        STYLE_LIMITS.distance,
                        $t('layers.fx.distance'),
                        (distance) => patch('satin', { distance })
                    )}
                    {@render pixels(satin.size, STYLE_LIMITS.size, $t('layers.fx.size'), (size) =>
                        patch('satin', { size })
                    )}
                    <Switch
                        checked={satin.invert}
                        label={$t('layers.fx.invert')}
                        onchange={(invert) => patch('satin', { invert })}
                    />
                    {@render contourControls(satin, (fields) => patch('satin', fields))}
                {:else if page === 'colorOverlay'}
                    <HexColorField
                        value={current.colorOverlay.color}
                        label={$t('layers.fx.color')}
                        onchange={(color) => patch('colorOverlay', { color })}
                    />
                {:else if page === 'gradientOverlay'}
                    {@render gradientControls(current.gradientOverlay, (fields) =>
                        patch('gradientOverlay', fields)
                    )}
                {:else if page === 'patternOverlay'}
                    {@const pattern = current.patternOverlay}
                    <MenuSelect
                        label={$t('layers.fx.pattern')}
                        value={pattern.pattern}
                        showLabel
                        stretch
                        options={patternOptions}
                        onchange={(id) => patch('patternOverlay', { pattern: id })}
                    />
                    <Slider
                        value={pattern.scale}
                        {...STYLE_LIMITS.patternScale}
                        label={$t('layers.fx.scale')}
                        format={(v) => `${v} %`}
                        onchange={(scale) => patch('patternOverlay', { scale })}
                    />
                {/if}
            {/if}
        </section>
    </div>

    {#snippet footer()}
        <Button icon="reset" onclick={onreset}>{$t('layers.fx.reset')}</Button>
        <Button icon="close" onclick={oncancel}>{$t('common.cancel')}</Button>
        <Button variant="primary" icon="check" onclick={onaccept}>{$t('layers.fx.ok')}</Button>
    {/snippet}
</Modal>

<style>
    .style-dialog {
        display: grid;
        grid-template-columns: minmax(200px, auto) minmax(360px, 1fr);
        gap: var(--space-lg);
        width: min(780px, calc(84vw * var(--modal-unzoom, 1)));
        min-height: 440px;
    }

    .effect-list {
        display: flex;
        flex-direction: column;
        gap: 1px;
        border-right: 1px solid var(--border);
        padding-right: var(--space-md);
    }

    .effect-row {
        display: flex;
        align-items: center;
        gap: var(--space-xs);
        padding-left: var(--space-xs);
        border-radius: var(--radius-md);
    }

    .effect-name {
        flex: 1;
        min-width: 0;
        padding: var(--space-xs) var(--space-sm);
        background: none;
        border: none;
        border-radius: var(--radius-md);
        color: var(--text-primary);
        font: inherit;
        font-size: var(--font-md);
        text-align: left;
        white-space: nowrap;
        cursor: pointer;
    }

    .effect-name.blending {
        flex: none;
        font-weight: var(--weight-medium);
        margin-bottom: var(--space-xs);
    }

    .effect-row.selected,
    .effect-name.blending.selected {
        background: var(--bg-tertiary);
    }

    .effect-name:hover {
        color: var(--accent);
    }

    .effect-name:focus-visible {
        outline: 2px solid var(--accent);
        outline-offset: -2px;
    }

    .effect-settings {
        display: flex;
        flex-direction: column;
        gap: var(--space-sm);
        min-width: 0;
        max-height: calc(60vh * var(--modal-unzoom, 1));
        overflow-y: auto;
        padding-right: var(--space-xs);
    }

    .settings-title {
        margin: 0 0 var(--space-xs);
        font-size: var(--font-lg);
        font-weight: var(--weight-semibold);
        color: var(--text-primary);
    }

    .pair,
    .stops {
        display: flex;
        flex-direction: column;
        gap: var(--space-xs);
        padding-top: var(--space-sm);
        border-top: 1px solid var(--border);
    }

    .pair-title {
        font-size: var(--font-md);
        font-weight: var(--weight-medium);
        color: var(--text-secondary);
    }

    .stop {
        display: grid;
        grid-template-columns: 1fr 1fr 1fr auto;
        align-items: end;
        gap: var(--space-sm);
    }

    .hint {
        margin: 0;
        font-size: var(--font-sm);
        line-height: 1.4;
        color: var(--text-secondary);
    }

    /* MenuSelect sits on the dialog surface here. */
    .style-dialog :global(.menu-select) {
        background: none;
        color: var(--text-primary);
    }

    .style-dialog :global(.menu-select:hover),
    .style-dialog :global(.menu-select.open) {
        background: var(--bg-tertiary);
    }

    .style-dialog :global(.menu-select-label) {
        color: var(--text-secondary);
    }
</style>
