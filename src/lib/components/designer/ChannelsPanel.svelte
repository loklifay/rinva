<script lang="ts">
    import type { Attachment } from 'svelte/attachments';
    import { Icon, IconButton } from '#lib/components/ui/index.js';
    import { t } from '#lib/i18n/index.js';
    import { designerStore } from '#lib/stores/designer.svelte.js';
    import type { SavedSelection, SelectionMode } from '#lib/types/designer.js';
    import { handleRenameKey } from './designerKeys';
    import { selectionModeForKeys } from './selection';
    import {
        ALL_CHANNELS_VISIBLE,
        COLOR_CHANNELS,
        allChannelsVisible,
        channelToGray,
        maskThumbnail,
        soloChannel,
        thumbnailSize,
        toggleChannel,
        type ColorChannel
    } from './channels';

    interface Props {
        /** Downscaled document copy shared with the navigator. */
        preview: OffscreenCanvas | null;
        onLoad: (id: string, mode: SelectionMode) => void;
        onSave: () => void;
    }

    let { preview, onLoad, onSave }: Props = $props();

    const THUMBNAIL_SIDE = 32;

    const visibility = $derived(designerStore.state.channelVisibility);
    const everyChannel = $derived(allChannelsVisible(visibility));
    const alphaChannels = $derived(designerStore.state.savedSelections);

    let selectedAlpha = $state<string | null>(null);
    let renamingAlpha = $state<string | null>(null);
    let renamedName = $state('');

    const selected = $derived(alphaChannels.find((item) => item.id === selectedAlpha) ?? null);

    function documentThumbnail(channel: ColorChannel | null): Attachment<HTMLCanvasElement> {
        return (canvas) => {
            const source = preview;
            if (!source) return;
            const size = thumbnailSize(source.width, source.height, THUMBNAIL_SIDE);
            canvas.width = size.width;
            canvas.height = size.height;
            const context = canvas.getContext('2d', { willReadFrequently: channel !== null });
            if (!context) return;
            context.drawImage(source, 0, 0, size.width, size.height);
            if (!channel) return;
            const image = context.getImageData(0, 0, size.width, size.height);
            channelToGray(image.data, channel);
            context.putImageData(image, 0, 0);
        };
    }

    function alphaThumbnail(saved: SavedSelection): Attachment<HTMLCanvasElement> {
        return (canvas) => {
            const size = thumbnailSize(saved.mask.width, saved.mask.height, THUMBNAIL_SIDE);
            canvas.width = size.width;
            canvas.height = size.height;
            const pixels = maskThumbnail(saved.mask, size.width, size.height);
            canvas
                .getContext('2d')
                ?.putImageData(new ImageData(pixels, size.width, size.height), 0, 0);
        };
    }

    const channelLabel = (channel: ColorChannel) => $t(`designer.channels.${channel}`);

    /** Ctrl-click loads the channel as a selection; Shift and Alt choose the combine mode. */
    function handleAlphaClick(event: MouseEvent, saved: SavedSelection) {
        selectedAlpha = saved.id;
        if (event.ctrlKey || event.metaKey) onLoad(saved.id, selectionModeForKeys(event, 'new'));
    }

    function startRename(saved: SavedSelection) {
        renamingAlpha = saved.id;
        renamedName = saved.name;
    }

    function finishRename() {
        const name = renamedName.trim();
        if (renamingAlpha && name) designerStore.renameSavedSelection(renamingAlpha, name);
        renamingAlpha = null;
    }

    function handleRenameKeydown(event: KeyboardEvent) {
        handleRenameKey(event, { commit: finishRename, cancel: () => (renamingAlpha = null) });
    }

    function handleAlphaKeydown(event: KeyboardEvent, saved: SavedSelection) {
        if (event.key !== 'F2') return;
        event.preventDefault();
        startRename(saved);
    }

    function remove(id: string) {
        designerStore.removeSavedSelection(id);
        if (selectedAlpha === id) selectedAlpha = null;
    }
</script>

{#snippet eye(visible: boolean, label: string, onclick: () => void)}
    <IconButton
        size={22}
        active={visible}
        title={label}
        {label}
        onclick={(event) => {
            event.stopPropagation();
            onclick();
        }}
    >
        <Icon name={visible ? 'eye' : 'eyeOff'} size={13} strokeWidth={1.5} />
    </IconButton>
{/snippet}

<div class="channels-panel">
    <ul class="channel-list" aria-label={$t('designer.tabs.channels')}>
        <li class="channel-row" class:active={everyChannel}>
            {@render eye(everyChannel, $t('designer.channels.showAll'), () =>
                designerStore.setChannelVisibility(ALL_CHANNELS_VISIBLE)
            )}
            <button
                class="channel-body"
                onclick={() => designerStore.setChannelVisibility(ALL_CHANNELS_VISIBLE)}
            >
                <canvas class="channel-thumb" {@attach documentThumbnail(null)}></canvas>
                <span class="channel-name">RGB</span>
            </button>
        </li>
        {#each COLOR_CHANNELS as channel (channel)}
            <li class="channel-row" class:active={!everyChannel && visibility[channel]}>
                {@render eye(
                    visibility[channel],
                    $t('designer.channels.toggle', { values: { name: channelLabel(channel) } }),
                    () => designerStore.setChannelVisibility(toggleChannel(visibility, channel))
                )}
                <button
                    class="channel-body"
                    title={$t('designer.channels.soloHint')}
                    onclick={() => designerStore.setChannelVisibility(soloChannel(channel))}
                >
                    <canvas class="channel-thumb" {@attach documentThumbnail(channel)}></canvas>
                    <span class="channel-name">{channelLabel(channel)}</span>
                </button>
            </li>
        {/each}
    </ul>

    {#if alphaChannels.length > 0}
        <ul
            class="channel-list alpha-list"
            role="listbox"
            aria-label={$t('designer.channels.alpha')}
        >
            {#each alphaChannels as saved (saved.id)}
                <li class="channel-row" class:active={saved.id === selectedAlpha}>
                    <span class="eye-spacer" aria-hidden="true"></span>
                    {#if renamingAlpha === saved.id}
                        <canvas class="channel-thumb" {@attach alphaThumbnail(saved)}></canvas>
                        <!-- Shown only on an explicit rename request, so it takes focus. -->
                        <!-- svelte-ignore a11y_autofocus -->
                        <input
                            class="rename-input underline-field"
                            type="text"
                            aria-label={$t('designer.channels.rename')}
                            bind:value={renamedName}
                            onblur={finishRename}
                            onkeydown={handleRenameKeydown}
                            autofocus
                        />
                    {:else}
                        <button
                            class="channel-body"
                            role="option"
                            aria-selected={saved.id === selectedAlpha}
                            title={$t('designer.channels.alphaHint')}
                            data-designer-keys="F2"
                            onclick={(event) => handleAlphaClick(event, saved)}
                            ondblclick={() => startRename(saved)}
                            onkeydown={(event) => handleAlphaKeydown(event, saved)}
                        >
                            <canvas class="channel-thumb" {@attach alphaThumbnail(saved)}></canvas>
                            <span class="channel-name">{saved.name}</span>
                        </button>
                    {/if}
                </li>
            {/each}
        </ul>
    {/if}

    <div class="channel-actions">
        <IconButton
            size={24}
            title={$t('designer.channels.load')}
            disabled={!selected}
            onclick={() =>
                selected && onLoad(selected.id, designerStore.state.toolOptions.selectionMode)}
        >
            <Icon name="selection" size={14} />
        </IconButton>
        <IconButton
            size={24}
            title={$t('designer.channels.save')}
            disabled={!designerStore.state.selection}
            onclick={onSave}
        >
            <Icon name="save" size={14} />
        </IconButton>
        <IconButton
            size={24}
            danger
            title={$t('designer.channels.remove')}
            disabled={!selected}
            onclick={() => selected && remove(selected.id)}
        >
            <Icon name="delete" size={14} />
        </IconButton>
    </div>
</div>

<style>
    /* The pressed eye has no fill, matching layers; the icon itself shows visibility. */
    .channels-panel {
        --icon-btn-fg: var(--on-dark-idle);
        --icon-btn-fg-hover: var(--on-dark);
        --icon-btn-bg-hover: var(--on-dark-fill);
        --icon-btn-fg-active: var(--on-dark-secondary);
        --icon-btn-bg-active: transparent;

        display: flex;
        flex-direction: column;
        padding: var(--space-2xs);
        gap: var(--space-2xs);
    }

    .channel-list {
        display: flex;
        flex-direction: column;
        gap: 1px;
        margin: 0;
        padding: 0;
        list-style: none;
    }

    .alpha-list {
        padding-top: var(--space-2xs);
        border-top: 1px solid var(--on-dark-border-soft);
    }

    .channel-row {
        display: flex;
        align-items: center;
        gap: var(--space-2xs);
        padding: var(--space-3xs) var(--space-2xs);
        border-radius: var(--radius-md);
    }

    .channel-row.active {
        background: var(--on-dark-fill-hover);
    }

    .eye-spacer {
        width: 22px;
        flex-shrink: 0;
    }

    .channel-body {
        flex: 1;
        min-width: 0;
        display: flex;
        align-items: center;
        gap: var(--space-xs);
        padding: 0;
        background: none;
        border: none;
        color: var(--on-dark-secondary);
        font: inherit;
        font-size: var(--font-sm);
        text-align: left;
        cursor: pointer;
    }

    .channel-row.active .channel-body {
        color: var(--on-dark);
    }

    .channel-body:focus-visible {
        outline: 2px solid var(--accent);
        outline-offset: 1px;
        border-radius: var(--radius-sm);
    }

    .channel-thumb {
        width: 32px;
        height: 32px;
        object-fit: contain;
        flex-shrink: 0;
        border: 1px solid var(--on-dark-border-soft);
        border-radius: var(--radius-xs);
        background: var(--on-dark-fill);
    }

    .channel-name {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }

    .rename-input {
        flex: 1;
        min-width: 0;
        padding: var(--space-3xs) var(--space-2xs);
        font-size: var(--font-sm);
        color: var(--on-dark);
    }

    .channel-actions {
        display: flex;
        justify-content: flex-end;
        gap: var(--space-3xs);
        padding-top: var(--space-2xs);
        border-top: 1px solid var(--on-dark-border-soft);
    }
</style>
