<script lang="ts">
    import { onDestroy, untrack } from 'svelte';
    import { locale, t } from '#lib/i18n/index.js';
    import { entriesForPaths, generateThumbnail } from '#lib/services/tauri/index.js';
    import { discardThumbUrl } from '#lib/services/thumbnail-cache.js';
    import { fileNameOf, isBareFileName } from '#lib/paths.js';
    import type { ConflictAnswer, ConflictQuestion } from '#lib/stores/conflict.svelte.js';
    import { overlayStore } from '#lib/stores/overlay.svelte.js';
    import { formatDateTimeDisplay, formatFileSize } from '#lib/utils.js';
    import Button from './Button.svelte';
    import Icon from './Icon.svelte';
    import Modal from './Modal.svelte';
    import Switch from './Switch.svelte';

    interface Props {
        question: ConflictQuestion;
        onanswer: (answer: ConflictAnswer) => void;
    }

    let { question, onanswer }: Props = $props();

    type Side = 'existing' | 'incoming';

    interface SideInfo {
        path: string;
        thumbnail: string;
        size: number | null;
        modified: number | null;
    }

    const uid = $props.id();
    const layerId = `conflict:${uid}`;

    let open = $state(true);
    let answered = false;
    let applyToAll = $state(false);
    let newName = $state(untrack(() => question.suggestedName));
    let sides = $state<Record<Side, SideInfo>>(
        untrack(() => ({
            existing: { path: question.target, thumbnail: '', size: null, modified: null },
            incoming: { path: question.source, thumbnail: '', size: null, modified: null }
        }))
    );

    const targetName = $derived(fileNameOf(question.target));
    /** The incoming side is unsaved pixels with no file to preview. */
    const changed = $derived(question.operation === 'saveChanged');
    const sharedSidecar = $derived(question.sharedSidecar);
    const replaceable = $derived(
        sharedSidecar === undefined && !question.folder && !question.unprocessed
    );
    const trimmedName = $derived(newName.trim());
    const renameAllowed = $derived(
        trimmedName.length > 0 &&
            isBareFileName(trimmedName) &&
            trimmedName.toLowerCase() !== targetName.toLowerCase()
    );

    /** The layer mutes viewer and gallery hotkeys below. */
    $effect(() => {
        untrack(() => overlayStore.set(layerId, true));
        return () => untrack(() => overlayStore.set(layerId, false));
    });

    /** Info and thumbnails load after the window shows, so the decision never waits on decoding. */
    let disposed = false;
    $effect(() => {
        const paths = untrack(() => [question.target, question.source]);
        void entriesForPaths(paths)
            .then((entries) => {
                for (const side of ['existing', 'incoming'] as const) {
                    const key = sides[side].path.toLowerCase();
                    const entry = entries.find((item) => item.path.toLowerCase() === key);
                    if (entry) {
                        sides[side].size = entry.size;
                        // A listing reports an unknown or pre-1970 time as zero.
                        sides[side].modified = entry.modified > 0 ? entry.modified : null;
                    }
                }
            })
            .catch(() => {});
        for (const side of ['existing', 'incoming'] as const) {
            void generateThumbnail(sides[side].path, 192, 192)
                .then((result) => {
                    if (disposed) discardThumbUrl(result.data);
                    else if (result.data) sides[side].thumbnail = result.data;
                })
                .catch(() => {});
        }
    });

    onDestroy(() => {
        disposed = true;
        discardThumbUrl(sides.existing.thumbnail);
        discardThumbUrl(sides.incoming.thumbnail);
    });

    function answer(value: ConflictAnswer) {
        if (answered) return;
        answered = true;
        open = false;
        onanswer(value);
    }

    function rename() {
        if (!renameAllowed) return;
        answer({ action: 'rename', newName: trimmedName, applyToAll });
    }

    function dateText(modified: number | null): string {
        const display = formatDateTimeDisplay(modified, $locale ?? undefined);
        return display ? `${display.date} ${display.time}` : '—';
    }
</script>

{#snippet sideCard(side: Side, caption: string)}
    {@const info = sides[side]}
    <figure class="side">
        <figcaption class="side-caption">{caption}</figcaption>
        <span class="side-frame">
            {#if info.thumbnail}
                <img src={info.thumbnail} alt={fileNameOf(info.path)} />
            {:else}
                <Icon name="image" size={32} strokeWidth={1.5} />
            {/if}
        </span>
        <span class="side-name" title={info.path}>{fileNameOf(info.path)}</span>
        <span class="side-meta">
            {info.size === null ? '—' : formatFileSize(info.size, $locale ?? undefined)}
        </span>
        <span class="side-meta">{dateText(info.modified)}</span>
    </figure>
{/snippet}

<!-- The close icon and Escape cancel the batch. Focus is on "Skip" so Enter loses nothing. -->
<Modal
    bind:open
    title={$t(changed ? 'fileTransfer.changedTitle' : 'fileTransfer.conflictTitle')}
    icon="copy"
    tone="warning"
    compact
    onclose={() => answer({ action: 'cancel' })}
>
    <div class="conflict">
        <p class="conflict-message">
            {#if sharedSidecar !== undefined}
                {$t('fileTransfer.sidecarSharedMessage', {
                    values: { name: targetName, sidecar: sharedSidecar }
                })}
            {:else if question.folder}
                {$t('fileTransfer.folderMessage', { values: { name: targetName } })}
            {:else if question.unprocessed}
                {$t('fileTransfer.unprocessedMessage', { values: { name: targetName } })}
            {:else}
                {$t(changed ? 'fileTransfer.changedMessage' : 'fileTransfer.conflictMessage', {
                    values: { name: targetName }
                })}
            {/if}
        </p>

        <div class="sides">
            {#if changed}
                {@render sideCard('existing', $t('fileTransfer.changedExisting'))}
            {:else}
                {@render sideCard('existing', $t('fileTransfer.existing'))}
                {@render sideCard('incoming', $t('fileTransfer.incoming'))}
            {/if}
        </div>

        <label class="rename-field">
            <span class="rename-label">{$t('fileTransfer.newName')}</span>
            <input
                class="text-input modal-underline"
                type="text"
                bind:value={newName}
                spellcheck="false"
                onkeydown={(event) => {
                    if (event.key === 'Enter') {
                        event.preventDefault();
                        rename();
                    }
                }}
            />
        </label>

        {#if replaceable}
            <p class="replace-hint">{$t('fileTransfer.replaceHint')}</p>
        {/if}

        {#if question.batch}
            <Switch
                checked={applyToAll}
                label={$t('fileTransfer.applyToAll')}
                onchange={(checked) => (applyToAll = checked)}
            />
        {/if}
    </div>

    {#snippet footer()}
        {#if replaceable}
            <Button
                variant="danger-ghost"
                class="footer-start"
                icon="swapColors"
                onclick={() => answer({ action: 'replace', applyToAll })}
            >
                {$t('fileTransfer.replace')}
            </Button>
        {/if}
        <Button icon="rename" disabled={!renameAllowed} onclick={rename}>
            {$t('fileTransfer.rename')}
        </Button>
        <Button
            variant="primary"
            icon="next"
            autofocus
            onclick={() => answer({ action: 'skip', applyToAll })}
        >
            {$t('fileTransfer.skip')}
        </Button>
    {/snippet}
</Modal>

<style>
    .conflict {
        display: flex;
        flex-direction: column;
        gap: var(--space-md);
        width: min(520px, 80vw);
    }

    .conflict-message {
        margin: 0;
        font-size: var(--font-lg);
        line-height: 1.5;
        color: var(--text-primary);
        overflow-wrap: anywhere;
    }

    .sides {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: var(--space-md);
    }

    .side {
        display: flex;
        flex-direction: column;
        gap: var(--space-2xs);
        min-width: 0;
        margin: 0;
    }

    .side-caption {
        font-size: var(--font-sm);
        color: var(--text-muted);
    }

    .side-frame {
        display: flex;
        align-items: center;
        justify-content: center;
        aspect-ratio: 1;
        border: 1px solid var(--border);
        border-radius: var(--radius-md);
        overflow: hidden;
        color: var(--text-muted);
        background-color: var(--checker-dark);
        background-image:
            linear-gradient(45deg, var(--checker-light) 25%, transparent 25%),
            linear-gradient(-45deg, var(--checker-light) 25%, transparent 25%),
            linear-gradient(45deg, transparent 75%, var(--checker-light) 75%),
            linear-gradient(-45deg, transparent 75%, var(--checker-light) 75%);
        background-size: 16px 16px;
        background-position:
            0 0,
            0 8px,
            8px -8px,
            -8px 0;
    }

    .side-frame img {
        max-width: 100%;
        max-height: 100%;
        object-fit: contain;
    }

    .side-name {
        font-size: var(--font-md);
        color: var(--text-primary);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }

    .side-meta {
        font-size: var(--font-sm);
        color: var(--text-secondary);
        font-variant-numeric: tabular-nums;
    }

    .rename-field {
        display: flex;
        flex-direction: column;
        gap: var(--space-xs);
    }

    .rename-label {
        font-size: var(--font-md);
        color: var(--text-secondary);
    }

    .text-input {
        width: 100%;
        padding: var(--space-xs) var(--space-2xs);
        color: var(--text-primary);
        font-size: var(--font-lg);
        box-sizing: border-box;
    }

    .replace-hint {
        margin: 0;
        font-size: var(--font-sm);
        color: var(--text-muted);
    }
</style>
