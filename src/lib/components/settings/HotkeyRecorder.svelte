<script lang="ts">
    import { t } from '#lib/i18n/index.js';
    import { settingsStore } from '#lib/stores/settings.svelte.js';
    import { toast } from '#lib/stores/toast.svelte.js';
    import type { ShortcutSettings, DesignerShortcutSettings } from '#lib/types/index.js';
    import { designerActionsShareKey } from '#lib/services/keyboard/groups.js';
    import { formatShortcut, sameShortcut, shortcutParts } from '#lib/services/keyboard/index.js';

    export type HotkeySection = 'app' | 'designer';

    interface Props {
        /** Key in ShortcutSettings; for 'app' it equals the panel action id. */
        action: string;
        section?: HotkeySection;
        /** Empty and recording states show a symbol; the full text is in the name and tooltip. */
        compact?: boolean;
    }

    let { action, section = 'app', compact = false }: Props = $props();

    let recording = $state(false);
    let cleanup: (() => void) | null = null;

    let bindings = $derived<Record<string, string>>(
        section === 'app'
            ? (settingsStore.state.shortcuts as unknown as Record<string, string>)
            : (settingsStore.state.designer.shortcuts as unknown as Record<string, string>)
    );

    let shortcut = $derived(bindings[action] ?? '');
    let shortcutLabel = $derived(formatShortcut(shortcut));

    function apply(combo: string) {
        if (section === 'app') {
            settingsStore.setShortcut(action as keyof ShortcutSettings, combo);
        } else {
            settingsStore.setDesignerShortcut(action as keyof DesignerShortcutSettings, combo);
        }
    }

    function normalizeKey(code: string): string {
        if (code.startsWith('Key')) return code.slice(3);
        if (code.startsWith('Digit')) return code.slice(5);
        return code;
    }

    /** Conflicts are searched within one section only; modes never overlap. */
    function findConflict(combo: string): string | null {
        for (const [other, value] of Object.entries(bindings)) {
            if (other === action || !sameShortcut(value, combo)) continue;
            if (
                section === 'designer' &&
                designerActionsShareKey(
                    action as keyof DesignerShortcutSettings,
                    other as keyof DesignerShortcutSettings
                )
            ) {
                continue;
            }
            return other;
        }
        return null;
    }

    function conflictName(conflict: string): string {
        return section === 'app'
            ? $t(`shortcuts.${conflict}`)
            : $t(`designerShortcuts.${conflict}`);
    }

    /** Nothing links the button to the name in the neighbouring cell, so it needs its own label. */
    let actionName = $derived(conflictName(action));

    function stop() {
        recording = false;
        cleanup?.();
        cleanup = null;
    }

    function start(button: HTMLButtonElement) {
        if (recording) {
            stop();
            return;
        }
        recording = true;

        const onKeyDown = (e: KeyboardEvent) => {
            e.preventDefault();
            e.stopPropagation();

            if (e.key === 'Escape') {
                stop();
                return;
            }
            if (['Control', 'Shift', 'Alt', 'Meta'].includes(e.key)) return;

            const parts: string[] = [];
            if (e.ctrlKey) parts.push('Ctrl');
            if (e.shiftKey) parts.push('Shift');
            if (e.altKey) parts.push('Alt');
            parts.push(normalizeKey(e.code));
            const combo = parts.join('+');

            const conflict = findConflict(combo);
            if (conflict) {
                toast.warning(
                    $t('settings.hotkeyConflict', {
                        values: { action: conflictName(conflict) }
                    })
                );
                stop();
                return;
            }

            apply(combo);
            stop();
        };

        const onClick = (e: MouseEvent) => {
            if (e.target !== button) stop();
        };

        window.addEventListener('keydown', onKeyDown, true);
        window.addEventListener('click', onClick, true);

        cleanup = () => {
            window.removeEventListener('keydown', onKeyDown, true);
            window.removeEventListener('click', onClick, true);
        };
    }

    $effect(() => () => cleanup?.());
</script>

<button
    class="hotkey-input"
    class:empty={!shortcut}
    class:compact
    onclick={(e) => start(e.currentTarget)}
    onkeydown={(e) => {
        if (recording || (e.key !== 'Delete' && e.key !== 'Backspace')) return;
        e.preventDefault();
        apply('');
    }}
    oncontextmenu={(e) => {
        e.preventDefault();
        apply('');
    }}
    aria-label="{actionName}: {recording
        ? $t('settings.hotkeyRecording')
        : shortcutLabel || $t('settings.hotkeyEmpty')}"
    title={compact && !shortcut
        ? `${$t('settings.hotkeyEmpty')}. ${$t('settings.hotkeyClearHint')}`
        : $t('settings.hotkeyClearHint')}
>
    {#if recording}
        {compact ? '…' : $t('settings.hotkeyRecording')}
    {:else if !shortcut}
        {compact ? '—' : $t('settings.hotkeyEmpty')}
    {:else if compact}
        {#each shortcutParts(shortcut) as part, index (index)}{#if index > 0}+<wbr
                />{/if}{part}{/each}
    {:else}
        {shortcutLabel}
    {/if}
</button>

<style>
    .compact {
        min-width: 28px;
        padding: var(--space-3xs) var(--space-2xs);
        font-size: var(--font-xs);
        line-height: 1.3;
        text-align: center;
    }
</style>
