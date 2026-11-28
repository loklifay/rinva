<script lang="ts">
    /**
     * The accent is lightness-adjusted per theme, so the applied color usually differs from the
     * chosen one; the preview shows both themes.
     */
    import { HsvPicker, Icon, ToggleGroup, ToggleOption } from '#lib/components/ui/index.js';
    import { t } from '#lib/i18n/index.js';
    import {
        ACCENT_BASE,
        ACCENT_PRESETS,
        CONTRAST_TARGET,
        THEME_BG,
        deriveAccent,
        type ResolvedTheme
    } from '#lib/services/accent.js';
    import type { AccentPreset, AccentSettings } from '#lib/types/index.js';

    interface Props {
        value: AccentSettings;
        onchange: (value: AccentSettings) => void;
    }

    let { value, onchange }: Props = $props();

    const uid = $props.id();

    const OPTIONS: readonly AccentPreset[] = [...ACCENT_PRESETS, 'custom'];

    const THEME_LABEL: Record<ResolvedTheme, string> = {
        light: 'settings.themeLight',
        dark: 'settings.themeDark'
    };

    const THEMES: readonly ResolvedTheme[] = ['light', 'dark'];

    const base = $derived(
        value.preset === 'custom'
            ? value.custom
            : value.preset === 'mono'
              ? null
              : (ACCENT_BASE[value.preset] ?? null)
    );

    /** Mono in `app.css` is the other theme's background, so it previews as that exact color. */
    function variants(theme: ResolvedTheme) {
        return base === null
            ? deriveAccent(THEME_BG[theme === 'light' ? 'dark' : 'light'], theme, true)
            : deriveAccent(base, theme, value.exact);
    }

    const preview = $derived({ light: variants('light'), dark: variants('dark') });

    /** Dark-theme variant; for most presets it equals the base. */
    function swatch(preset: AccentPreset): string {
        if (preset === 'mono' || preset === 'custom') return '';
        return deriveAccent(ACCENT_BASE[preset], 'dark', value.exact).accent;
    }

    function choose(preset: AccentPreset) {
        onchange({ ...value, preset });
    }

    function chooseCustom(custom: string) {
        onchange({ ...value, preset: 'custom', custom });
    }

    /** Accepts `#rgb` and input without the leading `#`. */
    function setHex(input: string) {
        const normalized = input.trim().replace(/^#?/, '#');
        if (!/^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(normalized)) return;
        const hex =
            normalized.length === 4
                ? `#${normalized[1]}${normalized[1]}${normalized[2]}${normalized[2]}${normalized[3]}${normalized[3]}`
                : normalized.toLowerCase();
        chooseCustom(hex);
    }

    /** While editing, the field keeps its own value so a partial `#3` is not reverted. */
    let hexDraft = $state('');
    let hexEditing = $state(false);
    const hexShown = $derived(hexEditing ? hexDraft : value.custom);

    function ratio(n: number): string {
        return `${n.toFixed(1)}:1`;
    }
</script>

<div class="accent">
    <div class="accent-bar">
        <!-- The wrapper holds the row; a `variant="bare"` group has no box of its own. -->
        <div class="accent-dots">
            <ToggleGroup
                value={value.preset}
                onchange={choose}
                label={$t('settings.accent')}
                variant="bare"
            >
                {#each OPTIONS as preset (preset)}
                    <ToggleOption
                        value={preset}
                        class="accent-option"
                        title={$t(`settings.accentColor.${preset}`)}
                    >
                        {#if preset === 'custom'}
                            <span class="accent-dot custom">
                                <Icon name="toolEyedropper" size={11} strokeWidth={2} />
                            </span>
                        {:else}
                            <span
                                class="accent-dot"
                                class:mono={preset === 'mono'}
                                style:background={swatch(preset)}
                            ></span>
                        {/if}
                    </ToggleOption>
                {/each}
            </ToggleGroup>
        </div>
        {#if base !== null}
            <label class="accent-exact" title={$t('settings.accentExactDesc')}>
                <span>{$t('settings.accentExact')}</span>
                <input
                    type="checkbox"
                    checked={value.exact}
                    onchange={(event) => onchange({ ...value, exact: event.currentTarget.checked })}
                />
            </label>
        {/if}
    </div>

    <div class="accent-body" class:with-picker={value.preset === 'custom'}>
        {#if value.preset === 'custom'}
            <div class="accent-custom">
                <HsvPicker
                    value={value.custom}
                    areaLabel={$t('settings.accentSaturationValue')}
                    hueLabel={$t('settings.accentHue')}
                    onchange={chooseCustom}
                />
                <div class="accent-hex">
                    <label for="{uid}-hex">HEX</label>
                    <input
                        id="{uid}-hex"
                        class="underline-field"
                        type="text"
                        spellcheck="false"
                        maxlength="7"
                        value={hexShown}
                        oninput={(event) => {
                            hexEditing = true;
                            hexDraft = event.currentTarget.value;
                            setHex(event.currentTarget.value);
                        }}
                        onblur={() => (hexEditing = false)}
                    />
                </div>
            </div>
        {/if}

        {#each THEMES as theme (theme)}
            {@const derived = preview[theme]}
            {@const readable = derived.contrast >= CONTRAST_TARGET}
            <!-- Background from THEME_BG, not tokens: the card also shows the other theme,
                     and contrast is computed against the same values. -->
            <div
                class="accent-theme"
                style:background={THEME_BG[theme]}
                style:color={THEME_BG[theme === 'light' ? 'dark' : 'light']}
                style:--sample={derived.accent}
                style:--sample-text={derived.accentText}
            >
                <div class="accent-theme-head">
                    <span class="accent-theme-name">{$t(THEME_LABEL[theme])}</span>
                    <span
                        class="accent-contrast"
                        class:low={!readable}
                        title={$t('settings.accentContrast')}
                    >
                        <Icon name={readable ? 'check' : 'alert'} size={12} strokeWidth={2.5} />
                        {ratio(derived.contrast)}
                    </span>
                </div>

                <div class="sample-nav" aria-hidden="true">
                    <span class="sample-nav-item active">
                        <Icon name="sun" size={12} />
                        <span class="sample-line"></span>
                    </span>
                    <span class="sample-nav-item">
                        <Icon name="settings" size={12} />
                        <span class="sample-line short"></span>
                    </span>
                </div>

                <div class="sample-row">
                    <span class="sample-button">{$t('settings.accentSampleButton')}</span>
                    <span class="sample-switch" aria-hidden="true"></span>
                    <span class="sample-check" aria-hidden="true">
                        <Icon name="check" size={11} strokeWidth={3} />
                    </span>
                    <span class="sample-link">{$t('settings.accentSampleText')}</span>
                </div>

                <span class="sample-slider" aria-hidden="true"></span>

                <span class="accent-hexcode">{derived.accent}</span>
            </div>
        {/each}
    </div>
</div>

<style>
    .accent {
        container-type: inline-size;
        display: flex;
        flex-direction: column;
        gap: var(--space-md);
    }

    .accent-bar {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        justify-content: space-between;
        gap: var(--space-sm) var(--space-lg);
    }

    .accent-dots {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: var(--space-2xs);
    }

    .accent :global(.accent-option) {
        padding: var(--space-3xs);
        border: none;
        background: transparent;
        border-radius: var(--radius-round);
        cursor: pointer;
    }

    .accent :global(.accent-option .accent-dot) {
        transition:
            transform var(--duration-base),
            box-shadow var(--duration-base);
    }

    .accent :global(.accent-option:hover .accent-dot) {
        transform: scale(1.1);
    }

    .accent :global(.accent-option[aria-checked='true'] .accent-dot) {
        box-shadow: 0 0 0 2px var(--settings-accent);
    }

    .accent-dot {
        display: block;
        width: 22px;
        height: 22px;
        border-radius: var(--radius-round);
        border: 1px solid var(--border-strong);
    }

    .accent-dot.custom {
        display: flex;
        align-items: center;
        justify-content: center;
        border: 3px solid transparent;
        background:
            linear-gradient(var(--settings-bg), var(--settings-bg)) padding-box,
            conic-gradient(in hsl longer hue, hsl(0 85% 58%), hsl(0 85% 58%)) border-box;
        color: var(--settings-text-muted);
    }

    .accent-dot.mono {
        background: linear-gradient(135deg, var(--text-primary) 0 50%, var(--bg-primary) 50% 100%);
    }

    .accent-exact {
        display: flex;
        align-items: center;
        gap: var(--space-xs);
        font-size: var(--font-md);
        color: var(--settings-text-muted);
        cursor: pointer;
    }

    .accent-body {
        display: grid;
        grid-template-columns: repeat(2, minmax(0, 1fr));
        gap: var(--space-md);
    }

    .accent-body.with-picker {
        grid-template-columns: 240px repeat(2, minmax(0, 1fr));
    }

    @container (max-width: 640px) {
        .accent-body,
        .accent-body.with-picker {
            grid-template-columns: minmax(0, 1fr);
        }

        .accent-custom {
            max-width: 240px;
        }
    }

    .accent-custom {
        display: flex;
        flex-direction: column;
        gap: var(--space-sm);
    }

    .accent-hex {
        display: flex;
        align-items: center;
        gap: var(--space-sm);
        font-size: var(--font-sm);
        color: var(--settings-text-muted);
    }

    .accent-hex input {
        width: 92px;
        padding: var(--space-2xs);
        color: var(--settings-text);
        font-family: ui-monospace, monospace;
        font-size: var(--font-md);
    }

    .accent-theme {
        display: flex;
        flex-direction: column;
        gap: var(--space-md);
        padding: var(--space-md) var(--space-lg);
        border: 1px solid var(--settings-border);
        border-radius: var(--radius-xl);
    }

    .accent-theme-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--space-sm);
    }

    .accent-theme-name {
        font-size: var(--font-xs);
        font-weight: var(--weight-semibold);
        text-transform: uppercase;
        letter-spacing: 0.08em;
        opacity: 0.6;
    }

    .accent-contrast {
        display: inline-flex;
        align-items: center;
        gap: var(--space-3xs);
        font-size: var(--font-xs);
        font-family: ui-monospace, monospace;
        font-variant-numeric: tabular-nums;
        opacity: 0.7;
    }

    .accent-contrast.low {
        color: var(--warning);
        opacity: 1;
    }

    .sample-nav {
        display: flex;
        flex-direction: column;
        gap: var(--space-3xs);
    }

    .sample-nav-item {
        position: relative;
        display: flex;
        align-items: center;
        gap: var(--space-sm);
        padding: var(--space-xs) var(--space-sm);
        border-radius: var(--radius-md);
        opacity: 0.55;
    }

    .sample-nav-item.active {
        background: color-mix(in srgb, currentColor 7%, transparent);
        opacity: 1;
    }

    .sample-nav-item.active::before {
        content: '';
        position: absolute;
        top: 25%;
        bottom: 25%;
        left: 0;
        width: 3px;
        border-radius: var(--radius-pill);
        background: var(--sample);
    }

    .sample-nav-item.active :global(svg) {
        color: var(--sample);
    }

    .sample-line {
        width: 96px;
        height: 6px;
        border-radius: var(--radius-pill);
        background: color-mix(in srgb, currentColor 35%, transparent);
    }

    .sample-line.short {
        width: 64px;
    }

    .sample-row {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: var(--space-md);
    }

    .sample-button {
        padding: var(--space-xs) var(--space-md);
        border-radius: var(--radius-md);
        background: var(--sample);
        color: var(--sample-text);
        font-size: var(--font-sm);
        font-weight: var(--weight-medium);
    }

    .sample-switch {
        position: relative;
        width: 30px;
        height: 17px;
        border-radius: var(--radius-pill);
        background: var(--sample);
    }

    .sample-switch::after {
        content: '';
        position: absolute;
        top: 2px;
        right: 2px;
        width: 13px;
        height: 13px;
        border-radius: var(--radius-round);
        background: var(--sample-text);
    }

    .sample-check {
        display: flex;
        align-items: center;
        justify-content: center;
        width: 16px;
        height: 16px;
        border-radius: var(--radius-xs);
        background: var(--sample);
        color: var(--sample-text);
    }

    .sample-link {
        color: var(--sample);
        font-size: var(--font-sm);
        text-decoration: underline;
        text-underline-offset: 2px;
    }

    /* Track in the card's text color, so it reads on either theme without a token. */
    .sample-slider {
        position: relative;
        height: 4px;
        border-radius: var(--radius-pill);
        background: linear-gradient(
            to right,
            var(--sample) 0 62%,
            color-mix(in srgb, currentColor 15%, transparent) 62% 100%
        );
    }

    .sample-slider::after {
        content: '';
        position: absolute;
        top: 50%;
        left: 62%;
        width: 12px;
        height: 12px;
        border-radius: var(--radius-round);
        background: var(--sample);
        translate: -50% -50%;
    }

    .accent-hexcode {
        margin-top: auto;
        font-size: var(--font-2xs);
        font-family: ui-monospace, monospace;
        text-transform: uppercase;
        opacity: 0.6;
    }
</style>
