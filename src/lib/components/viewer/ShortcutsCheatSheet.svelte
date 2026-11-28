<script lang="ts">
    import { t } from '#lib/i18n/index.js';
    import { Icon, Modal } from '#lib/components/ui/index.js';
    import type { IconName } from '#lib/icons.js';
    import {
        DESIGNER_SHORTCUT_ICONS,
        VIEWER_SHORTCUT_ICONS
    } from '#lib/services/keyboard/shortcutIcons.js';
    import { settingsStore } from '#lib/stores/settings.svelte.js';
    import { designerSession } from '#lib/stores/designerSession.svelte.js';
    import { formatShortcut } from '#lib/services/keyboard/index.js';
    import {
        DESIGNER_SHORTCUT_GROUPS,
        VIEWER_SHORTCUT_GROUPS
    } from '#lib/services/keyboard/groups.js';

    interface Props {
        open?: boolean;
    }

    let { open = $bindable(false) }: Props = $props();

    let designer = $derived(designerSession.active);

    interface Row {
        label: string;
        combo: string;
        icon: IconName | null;
    }

    let groups = $derived.by((): { title: string; rows: Row[] }[] => {
        if (designer) {
            const shortcuts = settingsStore.state.designer.shortcuts;
            return DESIGNER_SHORTCUT_GROUPS.map((group) => ({
                title: $t(group.titleKey),
                rows: group.actions
                    .map((action) => ({
                        label: $t(`designerShortcuts.${action}`),
                        combo: shortcuts[action],
                        icon: DESIGNER_SHORTCUT_ICONS[action]
                    }))
                    .filter((row) => row.combo)
            }));
        }

        const shortcuts = settingsStore.state.shortcuts;
        return VIEWER_SHORTCUT_GROUPS.map((group) => ({
            title: $t(group.titleKey),
            rows: group.actions
                .map((action) => ({
                    label: $t(`shortcuts.${action}`),
                    combo: shortcuts[action],
                    icon: VIEWER_SHORTCUT_ICONS[action]
                }))
                .filter((row) => row.combo)
        }));
    });
</script>

<Modal bind:open title={$t('cheatSheet.title')} icon="keyboard">
    <div class="cheat-sheet">
        {#each groups as group (group.title)}
            {#if group.rows.length > 0}
                <section class="cheat-group">
                    <h3>{group.title}</h3>
                    <dl>
                        {#each group.rows as row (row.label)}
                            <div class="cheat-row">
                                <dt>
                                    <span class="cheat-icon">
                                        {#if row.icon}<Icon name={row.icon} size={14} />{/if}
                                    </span>
                                    {row.label}
                                </dt>
                                <dd><kbd>{formatShortcut(row.combo)}</kbd></dd>
                            </div>
                        {/each}
                    </dl>
                </section>
            {/if}
        {/each}
    </div>
</Modal>

<style>
    /* Explicit width: the window sizes to its content, so without it only one column would fit. */
    .cheat-sheet {
        width: min(1100px, calc(90vw * var(--modal-unzoom, 1) - 2 * var(--space-lg)));
        column-width: 320px;
        column-gap: var(--space-2xl);
    }

    .cheat-group {
        break-inside: avoid;
        margin-bottom: var(--space-lg);
    }

    .cheat-group h3 {
        margin: 0 0 var(--space-xs);
        color: var(--text-secondary);
        font-size: var(--font-sm);
        font-weight: var(--weight-semibold);
        text-transform: uppercase;
        letter-spacing: 0.04em;
    }

    dl {
        margin: 0;
    }

    .cheat-row {
        display: flex;
        align-items: baseline;
        justify-content: space-between;
        gap: var(--space-md);
        padding: var(--space-3xs) 0;
    }

    dt {
        display: flex;
        align-items: center;
        gap: var(--space-xs);
        color: var(--text-primary);
        font-size: var(--font-md);
    }

    .cheat-icon {
        display: flex;
        width: 14px;
        flex-shrink: 0;
        color: var(--text-secondary);
    }

    dd {
        margin: 0;
    }

    kbd {
        padding: 1px var(--space-2xs);
        border: 1px solid var(--border);
        border-radius: var(--radius-sm);
        background: var(--surface-hover);
        color: var(--text-secondary);
        font-family: 'SF Mono', 'Consolas', monospace;
        font-size: var(--font-sm);
        white-space: nowrap;
    }
</style>
