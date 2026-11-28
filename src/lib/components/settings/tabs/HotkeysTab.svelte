<script lang="ts">
    import { Icon, IconButton, SearchBar } from '#lib/components/ui/index.js';
    import { t } from '#lib/i18n/index.js';
    import { settingsStore } from '#lib/stores/settings.svelte.js';
    import HotkeyRecorder, { type HotkeySection } from '../HotkeyRecorder.svelte';
    import SettingsSection from '../SettingsSection.svelte';
    import {
        DESIGNER_SHORTCUT_GROUPS,
        VIEWER_SHORTCUT_GROUPS
    } from '#lib/services/keyboard/groups.js';
    import { formatShortcut } from '#lib/services/keyboard/index.js';
    import {
        DESIGNER_SHORTCUT_ICONS,
        VIEWER_SHORTCUT_ICONS
    } from '#lib/services/keyboard/shortcutIcons.js';
    import type { IconName } from '#lib/icons.js';

    let hotkeySearch = $state('');

    interface Group {
        title: string;
        actions: { action: string; icon: IconName | null }[];
    }

    /** Groups reduced to the shortcuts matching the search. */
    function filtered<K extends string>(
        groups: { titleKey: string; actions: K[] }[],
        shortcuts: Record<K, string>,
        icons: Record<K, IconName | null>,
        prefix: string
    ): Group[] {
        const search = hotkeySearch.toLowerCase().trim();
        return groups
            .map((group) => ({
                title: $t(group.titleKey),
                actions: group.actions
                    .filter((action) => {
                        if (!search) return true;
                        const name = $t(`${prefix}.${action}`).toLowerCase();
                        const combo = shortcuts[action] ?? '';
                        return (
                            name.includes(search) ||
                            combo.toLowerCase().includes(search) ||
                            formatShortcut(combo).toLowerCase().includes(search)
                        );
                    })
                    .map((action) => ({ action, icon: icons[action] }))
            }))
            .filter((group) => group.actions.length > 0);
    }

    let viewerGroups = $derived(
        filtered(
            VIEWER_SHORTCUT_GROUPS,
            settingsStore.state.shortcuts,
            VIEWER_SHORTCUT_ICONS,
            'shortcuts'
        )
    );

    let designerGroups = $derived(
        filtered(
            DESIGNER_SHORTCUT_GROUPS,
            settingsStore.state.designer.shortcuts,
            DESIGNER_SHORTCUT_ICONS,
            'designerShortcuts'
        )
    );
</script>

{#snippet groupList(groups: Group[], prefix: string, section: HotkeySection)}
    {#if groups.length > 0}
        <div class="hotkey-columns">
            {#each groups as group (group.title)}
                <div class="hotkey-group-label">{group.title}</div>
                {#each group.actions as { action, icon } (action)}
                    <div class="hotkey-row">
                        <span class="hotkey-icon">
                            {#if icon}<Icon name={icon} size={16} />{/if}
                        </span>
                        <span class="hotkey-action">{$t(`${prefix}.${action}`)}</span>
                        <HotkeyRecorder {action} {section} />
                    </div>
                {/each}
            {/each}
        </div>
    {:else}
        <div class="hotkey-empty">{$t('settings.hotkeyNoResults')}</div>
    {/if}
{/snippet}

<div class="hotkey-search">
    <SearchBar
        value={hotkeySearch}
        onInput={(value) => (hotkeySearch = value)}
        onClose={() => (hotkeySearch = '')}
        placeholder={$t('settings.hotkeySearchPlaceholder')}
    />
</div>

<SettingsSection title={$t('settings.hotkeysList')} icon="keyboard" wide>
    {#snippet actions()}
        <IconButton
            size="sm"
            title={$t('settings.hotkeyReset')}
            onclick={() => settingsStore.resetShortcuts()}
        >
            <Icon name="reset" size={16} />
        </IconButton>
    {/snippet}

    {@render groupList(viewerGroups, 'shortcuts', 'app')}
</SettingsSection>

<SettingsSection title={$t('designerShortcuts.title')} icon="designer" wide>
    {#snippet actions()}
        <IconButton
            size="sm"
            title={$t('settings.hotkeyReset')}
            onclick={() => settingsStore.resetDesignerShortcuts()}
        >
            <Icon name="reset" size={16} />
        </IconButton>
    {/snippet}

    {@render groupList(designerGroups, 'designerShortcuts', 'designer')}
</SettingsSection>

<style>
    .hotkey-search {
        column-span: all;
        max-width: 420px;
        margin-bottom: var(--space-lg);
    }

    /* Columns break between rows; the designer list is three times longer than the others. */
    .hotkey-columns {
        columns: 20rem;
        column-gap: var(--space-xl);
    }

    .hotkey-row {
        break-inside: avoid;
    }

    /* A margin, not padding: at a column break the margin is dropped. */
    .hotkey-group-label {
        margin-top: var(--space-md);
        padding-bottom: var(--space-2xs);
        font-size: var(--font-xs);
        font-weight: var(--weight-semibold);
        color: var(--settings-text-dim);
        text-transform: uppercase;
        letter-spacing: 0.05em;
        break-after: avoid;
    }

    .hotkey-group-label:first-child {
        margin-top: 0;
    }
</style>
