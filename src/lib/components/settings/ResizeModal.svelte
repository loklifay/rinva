<script lang="ts">
    import { t } from '#lib/i18n/index.js';
    import { imageStore } from '#lib/stores/image.svelte.js';
    import { galleryStore } from '#lib/stores/gallery.svelte.js';
    import { besideCurrentImage } from '#lib/services/file-actions.js';
    import { Modal, Button, Slider, StepperArrows } from '#lib/components/ui/index.js';
    import { resizeImage, resizedSides, type ResizeTarget } from '#lib/services/tauri/index.js';
    import {
        chooseSaveTarget,
        writeResolvingConflict
    } from '#lib/services/file-transfer.svelte.js';
    import { toast } from '#lib/stores/toast.svelte.js';
    import { errorText } from '#lib/errors.js';
    import { saveImageFilters } from '#lib/services/extensions.js';
    import { MAX_IMAGE_SIDE } from '#lib/limits.js';
    import { splitExtension } from '#lib/paths.js';
    import DimensionFields from './DimensionFields.svelte';

    interface Props {
        open?: boolean;
    }

    let { open = $bindable(false) }: Props = $props();

    const SCALE_MIN = 25;
    const SCALE_MAX = 200;
    const SCALE_TICKS = [25, 50, 100, 150, 200] as const;

    /** The last edit as the backend applies it. The fields always show its result. */
    let intent: ResizeTarget = { kind: 'scale', percent: 100 };
    let width = $state(0);
    let height = $state(0);
    let scalePercent = $state(100);
    let maintainAspect = $state(true);
    let loading = $state(false);
    let error = $state('');

    const uid = $props.id();
    const originalWidth = $derived(imageStore.state.width);
    const originalHeight = $derived(imageStore.state.height);
    const tooLarge = $derived(width > MAX_IMAGE_SIDE || height > MAX_IMAGE_SIDE);
    const invalidSize = $derived(width <= 0 || height <= 0 || tooLarge);
    const isOriginal = $derived(width === originalWidth && height === originalHeight);

    $effect(() => {
        if (open && imageStore.state.width && imageStore.state.height) {
            intent = { kind: 'scale', percent: 100 };
            width = imageStore.state.width;
            height = imageStore.state.height;
            scalePercent = 100;
        }
    });

    function original() {
        return { width: originalWidth, height: originalHeight };
    }

    function setWidth(value: number) {
        width = value;
        intent = maintainAspect ? { kind: 'width', width } : { kind: 'exact', width, height };
        if (maintainAspect && width > 0) height = resizedSides(intent, original()).height;
    }

    function setHeight(value: number) {
        height = value;
        intent = maintainAspect ? { kind: 'height', height } : { kind: 'exact', width, height };
        if (maintainAspect && height > 0) width = resizedSides(intent, original()).width;
    }

    function setScale(value: number) {
        scalePercent = value || 100;
        intent = { kind: 'scale', percent: scalePercent };
        ({ width, height } = resizedSides(intent, original()));
    }

    /**
     * Fields are sides of the shown frame, which the backend transforms. They are read
     * before the save dialog, since a file opened from Explorer may refill them.
     */
    async function handleResize() {
        const currentImage = galleryStore.currentImage;
        if (!currentImage || invalidSize || !imageStore.shows(currentImage.path)) return;
        const view = imageStore.state;
        const order = {
            path: currentImage.path,
            shown: {
                rotation: view.rotation,
                flipHorizontal: view.flipHorizontal,
                flipVertical: view.flipVertical,
                invert: view.inverted,
                frame: view.frameIndex
            },
            intent,
            width,
            height
        };

        loading = true;
        error = '';

        try {
            const { stem, extension } = splitExtension(currentImage.name);
            const ext = extension.toLowerCase() || 'png';
            const defaultName = `${stem}_${order.width}x${order.height}.${ext}`;

            const destination = await chooseSaveTarget({
                defaultPath: besideCurrentImage(defaultName),
                filters: await saveImageFilters($t('common.images'))
            });

            if (destination) {
                const resized = await writeResolvingConflict(
                    order.path,
                    destination,
                    (target, existing) =>
                        resizeImage(order.path, target, existing, order.intent, order.shown)
                );
                if (!resized) return;
                open = false;
                toast.success($t('toast.imageResized'));
            }
        } catch (e) {
            error = errorText(e);
        } finally {
            loading = false;
        }
    }
</script>

<Modal
    bind:open
    title={$t('resize.title')}
    icon="resize"
    busy={loading}
    busyLabel={$t('resize.resizing')}
>
    <div class="resize-container">
        {#if error}
            <div class="error-message">{error}</div>
        {:else if tooLarge}
            <div class="error-message">
                {$t('resize.tooLarge', { values: { max: MAX_IMAGE_SIDE } })}
            </div>
        {/if}

        <DimensionFields
            {width}
            {height}
            linked={maintainAspect}
            max={MAX_IMAGE_SIDE}
            onwidth={setWidth}
            onheight={setHeight}
            onlink={(linked) => (maintainAspect = linked)}
        />

        <button
            type="button"
            class="original-size"
            disabled={isOriginal}
            title={$t('resize.resetToOriginal')}
            onclick={() => setScale(100)}
        >
            <span class="modal-caption">{$t('resize.original')}</span>
            <span class="original-value">{originalWidth} × {originalHeight} px</span>
        </button>

        <div class="scale">
            <div class="scale-header">
                <label class="modal-caption" for="{uid}-scale">{$t('resize.scale')}</label>
                <span class="scale-value modal-number modal-underline">
                    <input
                        id="{uid}-scale"
                        type="number"
                        value={scalePercent}
                        min="1"
                        max="1000"
                        oninput={(event) => setScale(parseInt(event.currentTarget.value))}
                    />
                    <span class="modal-number-suffix">
                        %
                        <StepperArrows
                            increaseLabel={$t('common.increase')}
                            decreaseLabel={$t('common.decrease')}
                            onstep={(delta) =>
                                setScale(Math.min(1000, Math.max(1, scalePercent + delta)))}
                        />
                    </span>
                </span>
            </div>
            <Slider
                value={Math.min(SCALE_MAX, Math.max(SCALE_MIN, scalePercent))}
                min={SCALE_MIN}
                max={SCALE_MAX}
                step={5}
                label={$t('resize.scale')}
                showLabel={false}
                showValue={false}
                ticks={SCALE_TICKS}
                format={(value) => `${value}%`}
                resetValue={100}
                onchange={setScale}
            />
        </div>
    </div>

    {#snippet footer()}
        <Button icon="close" onclick={() => (open = false)} disabled={loading}>
            {$t('common.cancel')}
        </Button>
        <Button
            variant="primary"
            icon="resize"
            onclick={handleResize}
            disabled={loading || invalidSize}
        >
            {loading ? $t('app.loading') : $t('resize.resize')}
        </Button>
    {/snippet}
</Modal>

<style>
    .resize-container {
        width: 420px;
        display: flex;
        flex-direction: column;
        gap: var(--space-xl);
        color: var(--text-primary);
    }

    .error-message {
        padding: var(--space-sm) var(--space-md);
        background: color-mix(in srgb, var(--danger) 12%, transparent);
        border-radius: var(--radius-lg);
        color: var(--danger);
        font-size: var(--font-md);
    }

    .original-size {
        display: flex;
        align-items: baseline;
        justify-content: center;
        gap: var(--space-sm);
        margin-top: calc(-1 * var(--space-sm));
        padding: var(--space-2xs) var(--space-sm);
        border: none;
        border-radius: var(--radius-pill);
        background: transparent;
        color: var(--text-muted);
        font-family: inherit;
        font-size: var(--font-md);
        cursor: pointer;
        transition:
            background-color var(--duration-base),
            color var(--duration-base);
    }

    .original-size:hover:not(:disabled) {
        background: var(--modal-well);
        color: var(--text-primary);
    }

    .original-size:disabled {
        cursor: default;
    }

    .original-value {
        font-variant-numeric: tabular-nums;
    }

    .scale {
        display: flex;
        flex-direction: column;
        gap: var(--space-md);
    }

    .scale-header {
        display: flex;
        justify-content: space-between;
        align-items: baseline;
    }

    .scale-value {
        width: 120px;
    }

    .scale-value input {
        font-size: var(--font-xl);
    }
</style>
