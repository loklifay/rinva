<script lang="ts">
    import { settingsStore } from '#lib/stores/settings.svelte.js';
    import { createHeldKey, formatShortcut, isKeyboardBusy } from '#lib/services/keyboard/index.js';
    import { t } from '#lib/i18n/index.js';
    import DraggablePanel from '#lib/components/ui/DraggablePanel.svelte';
    import ColorDisplay from './ColorDisplay.svelte';
    import { createColorTracker, type ColorData } from './colorTracking.svelte';
    import type { ColorPickerPosition } from '#lib/types/index.js';
    import type { ViewportGeometry } from './viewportMapping';
    import type { PanelPosition } from '#lib/stores/panels.svelte.js';

    interface Props {
        imagePath: string | null;
        geometry: ViewportGeometry;
        rotation: number;
        flipHorizontal: boolean;
        flipVertical: boolean;
        inverted: boolean;
        /** Displayed frame or page of a multi-frame file. */
        frameIndex: number;
        active: boolean;
        onActiveChange: (active: boolean) => void;
        isMaximized?: boolean;
        isDraggingImage?: boolean;
        /** Pointer position when enabled, before the first mouse move. */
        getPointer?: () => { x: number; y: number } | null;
    }

    let {
        imagePath,
        geometry,
        rotation,
        flipHorizontal,
        flipVertical,
        inverted,
        frameIndex,
        active,
        onActiveChange,
        isMaximized = false,
        isDraggingImage = false,
        getPointer
    }: Props = $props();

    let locked = $state(false);
    let lockedColor = $state<ColorData | null>(null);
    let pendingLock = $state(false);

    /** The parent owns the state; there is no local copy of `active`. */
    function setActive(value: boolean) {
        onActiveChange(value);
        if (!value) {
            unlockColor();
        }
    }

    const position = $derived(settingsStore.state.colorPicker.position);
    const colorPickerShortcut = $derived(settingsStore.state.shortcuts.colorPicker);
    const heldKey = createHeldKey();
    const shortcutLabel = $derived(formatShortcut(colorPickerShortcut));
    const enabled = $derived(settingsStore.state.colorPicker?.enabled ?? true);
    const activationMode = $derived(settingsStore.state.colorPicker?.activation ?? 'hold');

    const tracker = createColorTracker();

    $effect(() => {
        tracker.sync({
            imagePath,
            geometry,
            transform: { rotation, flipHorizontal, flipVertical },
            inverted,
            frameIndex,
            enabled: active && !locked && !isDraggingImage
        });
    });

    /**
     * `defer` is for key-triggered capture: the first press opens the panel, the color arrives
     * from the backend later, and the capture waits for it.
     */
    function lockCurrentColor(defer = false) {
        if (!tracker.currentColor) {
            pendingLock = defer;
            return;
        }
        pendingLock = false;
        locked = true;
        lockedColor = { ...tracker.currentColor };
    }

    $effect(() => {
        if (pendingLock && tracker.currentColor) lockCurrentColor();
    });

    function unlockColor() {
        pendingLock = false;
        locked = false;
        lockedColor = null;
    }

    function handleKeyDown(e: KeyboardEvent) {
        if (!enabled || isKeyboardBusy(e)) return;
        if (!heldKey.press(e, colorPickerShortcut)) return;

        e.preventDefault();

        if (activationMode === 'toggle') {
            setActive(!active);
            return;
        }

        if (!active) setActive(true);
        lockCurrentColor(true);
    }

    function handleKeyUp(e: KeyboardEvent) {
        if (heldKey.release(e) && activationMode === 'hold') unlockColor();
    }

    function handleBlur() {
        if (heldKey.reset() && activationMode === 'hold') unlockColor();
    }

    /** In toggle mode the key opens and closes the panel; a click on the image captures. */
    function handleClick(e: MouseEvent) {
        if (!enabled) return;

        if (e.altKey) {
            setActive(!active);
            return;
        }

        if (activationMode !== 'toggle') return;
        if (!(e.target instanceof HTMLElement) || !e.target.closest('.image')) return;
        if (locked) {
            unlockColor();
        } else {
            lockCurrentColor();
        }
    }

    function closePanel() {
        setActive(false);
    }

    $effect(() => {
        window.addEventListener('keydown', handleKeyDown);
        window.addEventListener('keyup', handleKeyUp);
        window.addEventListener('blur', handleBlur);

        return () => {
            window.removeEventListener('keydown', handleKeyDown);
            window.removeEventListener('keyup', handleKeyUp);
            window.removeEventListener('blur', handleBlur);
        };
    });

    $effect(() => {
        if (!active) return;

        const pointer = getPointer?.();
        if (pointer) tracker.setPointer(pointer.x, pointer.y);

        window.addEventListener('mousemove', tracker.handleMouseMove);
        window.addEventListener('click', handleClick);

        return () => {
            window.removeEventListener('mousemove', tracker.handleMouseMove);
            window.removeEventListener('click', handleClick);
            tracker.cleanup();
        };
    });

    const displayColor = $derived(locked && lockedColor ? lockedColor : tracker.currentColor);

    function toRgba(c: ColorData): string {
        return `rgba(${c.r}, ${c.g}, ${c.b}, ${(c.a / 255).toFixed(2)})`;
    }

    function handlePositionChange(newPos: PanelPosition) {
        settingsStore.updateColorPicker({ position: newPos as ColorPickerPosition });
    }
</script>

{#if active && imagePath && enabled}
    {#if displayColor}
        <div
            class="color-cursor"
            style:transform="translate({tracker.mouseX + 12}px, {tracker.mouseY + 12}px)"
        >
            <div class="color-swatch-cursor" style:background-color={toRgba(displayColor)}></div>
        </div>
    {/if}

    <DraggablePanel
        panelId="colorPicker"
        title={$t('colorPicker.title')}
        {position}
        {isMaximized}
        {locked}
        onClose={closePanel}
        onPositionChange={handlePositionChange}
    >
        {#snippet headerExtra()}
            {#if locked}
                <span class="locked-indicator">{$t('colorPicker.locked')}</span>
            {/if}
        {/snippet}

        <ColorDisplay color={displayColor} {activationMode} shortcutKey={shortcutLabel} />
    </DraggablePanel>
{/if}

<style>
    /* Position uses transform, not left/top, to avoid a layout pass per mouse move. */
    .color-cursor {
        position: fixed;
        top: 0;
        left: 0;
        pointer-events: none;
        z-index: calc(var(--z-viewer-tool) + 2);
        will-change: transform;
    }

    /* The ring sits on the frame; white with a black edge is visible on any image. */
    .color-swatch-cursor {
        width: 32px;
        height: 32px;
        border-radius: var(--radius-round);
        border: 2px solid white;
        box-shadow:
            0 0 0 1px rgba(0, 0, 0, 0.3),
            var(--shadow-sm);
    }

    .locked-indicator {
        font-size: var(--font-xs);
        color: var(--on-dark-accent);
        font-weight: var(--weight-medium);
        text-transform: uppercase;
        letter-spacing: 0.5px;
    }
</style>
