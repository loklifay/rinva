<script lang="ts">
    import { onMount } from 'svelte';
    import { ToggleOption } from '#lib/components/ui/index.js';
    import { t } from '#lib/i18n/index.js';
    import { getCopyWebpGroups, type CopyWebpGroup } from '#lib/services/tauri/index.js';
    import { settingsStore } from '#lib/stores/settings.svelte.js';

    let groups = $state<CopyWebpGroup[]>([]);

    onMount(() => {
        getCopyWebpGroups()
            .then((loaded) => (groups = loaded))
            .catch((error: unknown) => console.error('Failed to load copy format groups:', error));
    });

    let behavior = $derived(settingsStore.state.behavior);
    let formats = $derived(behavior.copyWebpFormats);

    function chosenCount(group: CopyWebpGroup): number {
        return group.extensions.filter((ext) => formats.includes(ext)).length;
    }

    /** A partly chosen group is completed first, so one click never drops a hand-made pick. */
    function toggleGroup(group: CopyWebpGroup) {
        const complete = chosenCount(group) === group.extensions.length;
        const copyWebpFormats = complete
            ? formats.filter((ext) => !group.extensions.includes(ext))
            : [...formats, ...group.extensions.filter((ext) => !formats.includes(ext))];
        settingsStore.updateBehavior({ copyWebpFormats });
    }

    function toggleExtension(ext: string) {
        const copyWebpFormats = formats.includes(ext)
            ? formats.filter((chosen) => chosen !== ext)
            : [...formats, ext];
        settingsStore.updateBehavior({ copyWebpFormats });
    }

    function extensionList(group: CopyWebpGroup): string {
        return group.extensions.map((ext) => ext.toUpperCase()).join(', ');
    }
</script>

<div class="copy-formats">
    <div class="copy-formats-head">
        <span class="copy-formats-title">{$t('settings.copyWebpFormats')}</span>
        <label class="copy-check">
            <span>{$t('settings.copyWebpAdvanced')}</span>
            <input
                type="checkbox"
                checked={behavior.copyWebpAdvanced}
                onchange={(event) =>
                    settingsStore.updateBehavior({
                        copyWebpAdvanced: event.currentTarget.checked
                    })}
            />
        </label>
    </div>

    {#if behavior.copyWebpAdvanced}
        {#each groups as group (group.id)}
            <div class="copy-group-row">
                <span class="copy-group-name">{$t(`settings.copyWebpGroup.${group.id}`)}</span>
                <div class="copy-chips">
                    {#each group.extensions as ext (ext)}
                        <ToggleOption
                            active={formats.includes(ext)}
                            onclick={() => toggleExtension(ext)}
                        >
                            {ext.toUpperCase()}
                        </ToggleOption>
                    {/each}
                </div>
            </div>
        {/each}
    {:else}
        <div class="copy-chips">
            {#each groups as group (group.id)}
                {@const count = chosenCount(group)}
                <ToggleOption
                    active={count > 0}
                    title={extensionList(group)}
                    onclick={() => toggleGroup(group)}
                >
                    {$t(`settings.copyWebpGroup.${group.id}`)}
                    {#if count > 0 && count < group.extensions.length}
                        <span class="copy-partial">{count}/{group.extensions.length}</span>
                    {/if}
                </ToggleOption>
            {/each}
        </div>
    {/if}

    <label class="copy-check" title={$t('settings.copyWebpOnlySmallerDesc')}>
        <span>{$t('settings.copyWebpOnlySmaller')}</span>
        <input
            type="checkbox"
            checked={behavior.copyWebpOnlySmaller}
            onchange={(event) =>
                settingsStore.updateBehavior({ copyWebpOnlySmaller: event.currentTarget.checked })}
        />
    </label>
</div>

<style>
    .copy-formats {
        --toggle-bg-active: transparent;

        display: flex;
        flex-direction: column;
        gap: var(--space-sm);
    }

    .copy-formats-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--space-md);
    }

    .copy-formats-title {
        font-size: var(--font-md);
        color: var(--settings-text);
    }

    .copy-group-row {
        display: flex;
        flex-direction: column;
    }

    .copy-group-name {
        font-size: var(--font-sm);
        color: var(--settings-text-dim);
    }

    .copy-chips {
        display: flex;
        flex-wrap: wrap;
        gap: var(--space-3xs) var(--space-2xs);
        margin-left: calc(-1 * var(--space-sm));
    }

    .copy-chips :global(.toggle-option) {
        padding: var(--space-3xs) var(--space-sm);
    }

    .copy-partial {
        margin-left: var(--space-xs);
        color: var(--settings-text-muted);
        font-variant-numeric: tabular-nums;
    }

    .copy-check {
        display: flex;
        align-items: center;
        gap: var(--space-xs);
        font-size: var(--font-md);
        color: var(--settings-text-muted);
        cursor: pointer;
    }
</style>
