<script lang="ts">
    import { Button, Icon, TagInput } from '#lib/components/ui/index.js';
    import { t } from '#lib/i18n/index.js';
    import { toast } from '#lib/stores/toast.svelte.js';
    import { errorText } from '#lib/errors.js';
    import { settingsStore } from '#lib/stores/settings.svelte.js';
    import { rankKeywords } from '#lib/services/keyword-dictionary.js';
    import { changedFields, TEXT_FIELDS } from '#lib/components/settings/batchMetadata.js';
    import MetadataTextField from '#lib/components/settings/MetadataTextField.svelte';
    import {
        emptyMetadata,
        getMetadata,
        isMetadataEmpty,
        setMetadata,
        type ImageMetadata
    } from '#lib/services/tauri/index.js';

    interface Props {
        /** File whose captions are edited; an empty string means no open file. */
        path: string;
        /** Changes when the file or its XMP sidecar was modified externally under the same path. */
        revision?: unknown;
    }

    let { path, revision }: Props = $props();

    let open = $state(false);
    let loading = $state(false);
    /** File being written; the panel can be navigated while the write runs. */
    let savingFor = $state<string | null>(null);
    let stored = $state<ImageMetadata>(emptyMetadata());
    let draft = $state<ImageMetadata>(emptyMetadata());
    /** Path that `stored` and `draft` belong to; it lags `path` while navigating. */
    let loadedFor = $state('');
    /** Saving an empty form over an unread file would erase its fields. */
    let readable = $state(false);

    /** Token instead of cancelling: a stale response must not overwrite the new captions. */
    let loadToken = 0;
    /** Path of the in-flight request; returning to `loadedFor` must supersede it. */
    let loadingFor: string | null = null;

    async function load(target: string) {
        const token = ++loadToken;
        loading = true;
        loadingFor = target;
        try {
            const metadata = await getMetadata(target);
            if (token !== loadToken) return;
            stored = metadata;
            draft = {
                ...metadata,
                creators: [...metadata.creators],
                keywords: [...metadata.keywords]
            };
            loadedFor = target;
            readable = true;
        } catch (e) {
            if (token !== loadToken) return;
            console.error('Failed to read metadata:', e);
            stored = emptyMetadata();
            draft = emptyMetadata();
            loadedFor = target;
            readable = false;
        } finally {
            if (token === loadToken) {
                loading = false;
                loadingFor = null;
            }
        }
    }

    /**
     * Rereads captions after an external edit, keeping unsaved fields. Does not set `loading`,
     * since disabling the field during the read would drop its focus.
     */
    async function refresh(target: string) {
        const token = ++loadToken;
        let metadata: ImageMetadata;
        try {
            metadata = await getMetadata(target);
        } catch (e) {
            console.error('Failed to re-read metadata:', e);
            return;
        }
        if (token !== loadToken || loadedFor !== target) return;
        const previous = $state.snapshot(stored);
        const edited = $state.snapshot(draft);
        const fresh = structuredClone(metadata);
        const keys = Object.keys(fresh) as (keyof ImageMetadata)[];
        draft = Object.fromEntries(
            keys.map((key) => [
                key,
                JSON.stringify(edited[key]) === JSON.stringify(previous[key])
                    ? fresh[key]
                    : edited[key]
            ])
        ) as unknown as ImageMetadata;
        stored = metadata;
        readable = true;
    }

    let readRevision: unknown;

    /** Captions load on file change, not on expand, because the collapsed header shows them too. */
    $effect(() => {
        const target = path;
        const targetRevision = revision;
        if (!target) {
            loadToken++;
            loading = false;
            loadingFor = null;
            stored = emptyMetadata();
            draft = emptyMetadata();
            loadedFor = '';
            readable = false;
            return;
        }
        if (target === loadedFor && loadingFor === null) {
            // The component's own write already refreshes the form.
            if (targetRevision === readRevision || savingFor === target) return;
            readRevision = targetRevision;
            void refresh(target);
            return;
        }
        readRevision = targetRevision;
        void load(target);
    });

    let dirty = $derived(JSON.stringify(stored) !== JSON.stringify(draft));
    let empty = $derived(isMetadataEmpty(stored));
    let saving = $derived(savingFor !== null && savingFor === path);
    let current = $derived(!loading && readable && loadedFor === path);
    let canSave = $derived(current && dirty && savingFor === null);

    /**
     * Path and fields are captured before the write because the panel may navigate meanwhile.
     * Only edited fields are sent: the rest of the form may predate a newer external edit.
     */
    async function save() {
        if (!canSave) return;
        const savePath = loadedFor;
        const saveDraft = $state.snapshot(draft);
        savingFor = savePath;
        try {
            await setMetadata(savePath, changedFields($state.snapshot(stored), saveDraft));
            settingsStore.rememberKeywords(saveDraft.keywords);
            // The write trims whitespace and drops empty values.
            if (path === savePath) await load(savePath);
            toast.success($t('metadata.saved'));
        } catch (e) {
            console.error('Failed to write metadata:', e);
            toast.error(`${$t('metadata.saveFailed')}: ${errorText(e)}`);
        } finally {
            savingFor = null;
        }
    }

    function revert() {
        draft = $state.snapshot(stored);
    }

    let ranked = $derived(
        rankKeywords(settingsStore.state.keywordDictionary, Math.floor(Date.now() / 1000))
    );
</script>

<div class="metadata-section">
    <button class="metadata-toggle" onclick={() => (open = !open)} aria-expanded={open}>
        <Icon name="edit" size={16} strokeWidth={1.5} />
        <span>{$t('metadata.section')}</span>
        {#if !open && !empty}
            <span class="metadata-badge">{$t('metadata.present')}</span>
        {/if}
        <Icon name="chevronDown" size={14} class={open ? 'chevron open' : 'chevron'} />
    </button>

    {#if open}
        <div class="metadata-fields">
            {#each TEXT_FIELDS as field (field)}
                <MetadataTextField
                    {field}
                    disabled={!current || saving}
                    bind:value={draft[field]}
                />
            {/each}

            <TagInput
                value={draft.creators}
                label={$t('metadata.creators')}
                placeholder={$t('metadata.tagHint')}
                disabled={!current || saving}
                onchange={(value) => (draft.creators = value)}
            />
            <TagInput
                value={draft.keywords}
                suggestions={ranked}
                label={$t('metadata.keywords')}
                placeholder={$t('metadata.tagHint')}
                disabled={!current || saving}
                onchange={(value) => (draft.keywords = value)}
            />

            <div class="metadata-actions">
                <Button icon="undo" onclick={revert} disabled={!current || !dirty || saving}>
                    {$t('metadata.revert')}
                </Button>
                <Button variant="primary" icon="save" onclick={save} disabled={!canSave}>
                    {saving ? $t('metadata.saving') : $t('metadata.save')}
                </Button>
            </div>
            <p class="metadata-note">{$t('metadata.storageNote')}</p>
        </div>
    {/if}
</div>

<style>
    .metadata-section {
        padding: var(--space-md) 0;
    }

    .metadata-toggle {
        display: flex;
        align-items: center;
        gap: var(--space-sm);
        width: 100%;
        padding: 0;
        border: none;
        background: none;
        color: var(--text-primary);
        font-size: var(--font-sm);
        cursor: pointer;
    }

    .metadata-toggle :global(.chevron) {
        margin-left: auto;
        transition: transform var(--duration-base);
    }

    .metadata-toggle :global(.chevron.open) {
        transform: rotate(180deg);
    }

    .metadata-badge {
        padding: 0 var(--space-2xs);
        border-radius: var(--radius-sm);
        background: var(--bg-tertiary);
        color: var(--text-secondary);
        font-size: var(--font-2xs);
    }

    .metadata-fields {
        display: flex;
        flex-direction: column;
        gap: var(--space-sm);
        margin-top: var(--space-md);
    }

    .metadata-actions {
        display: flex;
        gap: var(--space-sm);
    }

    .metadata-note {
        margin: 0;
        font-size: var(--font-2xs);
        color: var(--text-muted);
    }
</style>
