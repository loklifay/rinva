<script lang="ts">
    import { Button, Icon } from '#lib/components/ui/index.js';
    import { t } from '#lib/i18n/index.js';
    import { designerStore } from '#lib/stores/designer.svelte.js';

    interface Props {
        onSelection: (pathId: string) => void;
        onStroke: (pathId: string) => void;
        onFill: (pathId: string) => void;
        onRemove: (pathId: string) => void;
    }

    let { onSelection, onStroke, onFill, onRemove }: Props = $props();

    const paths = $derived(designerStore.state.paths);
    const activeId = $derived(designerStore.state.activePathId);
</script>

<div class="paths-panel">
    <div class="panel-content">
        {#if paths.length === 0}
            <p class="empty">{$t('designer.paths.empty')}</p>
        {:else}
            <ul class="path-list" role="listbox" aria-label={$t('designer.paths.title')}>
                {#each paths as path (path.id)}
                    <li>
                        <button
                            class="path-item"
                            class:active={path.id === activeId}
                            role="option"
                            aria-selected={path.id === activeId}
                            title={$t('designer.paths.editHint')}
                            onclick={() => designerStore.setActivePath(path.id)}
                            ondblclick={() => {
                                designerStore.setActivePath(path.id);
                                designerStore.setTool('pen');
                            }}
                        >
                            <Icon name="toolPen" size={14} strokeWidth={1.5} />
                            <span class="path-name">{path.name}</span>
                            <span class="path-info">
                                {$t('designer.paths.nodes', {
                                    values: { count: path.nodes.length }
                                })}
                            </span>
                        </button>
                    </li>
                {/each}
            </ul>

            <div class="path-actions">
                <Button
                    size="sm"
                    disabled={!activeId}
                    onclick={() => activeId && onSelection(activeId)}
                >
                    <Icon name="selection" size={14} strokeWidth={1.5} />
                    <span>{$t('designer.paths.toSelection')}</span>
                </Button>
                <Button
                    size="sm"
                    disabled={!activeId}
                    onclick={() => activeId && onStroke(activeId)}
                >
                    <Icon name="stroke" size={14} strokeWidth={1.5} />
                    <span>{$t('designer.paths.stroke')}</span>
                </Button>
                <Button size="sm" disabled={!activeId} onclick={() => activeId && onFill(activeId)}>
                    <Icon name="fill" size={14} strokeWidth={1.5} />
                    <span>{$t('designer.paths.fill')}</span>
                </Button>
                <Button
                    size="sm"
                    variant="danger"
                    disabled={!activeId}
                    onclick={() => activeId && onRemove(activeId)}
                >
                    <Icon name="delete" size={14} strokeWidth={1.5} />
                    <span>{$t('designer.paths.remove')}</span>
                </Button>
            </div>
        {/if}

        <p class="hint">{$t('designer.paths.hint')}</p>
    </div>
</div>

<style>
    .paths-panel {
        display: flex;
        flex-direction: column;
        overflow: hidden;
    }

    .panel-content {
        display: flex;
        flex-direction: column;
        gap: var(--space-sm);
        padding: var(--space-sm);
    }

    .path-list {
        display: flex;
        flex-direction: column;
        gap: var(--space-3xs);
        margin: 0;
        padding: 0;
        list-style: none;
    }

    .path-item {
        display: flex;
        align-items: center;
        gap: var(--space-xs);
        width: 100%;
        padding: var(--space-2xs) var(--space-xs);
        background: none;
        border: none;
        border-radius: var(--radius-md);
        color: var(--fullscreen-text);
        font-size: var(--font-md);
        font-family: inherit;
        text-align: left;
        cursor: pointer;
    }

    .path-item:hover {
        background: var(--on-dark-fill);
    }

    .path-item.active {
        background: var(--on-dark-fill-hover);
    }

    .path-item:focus-visible {
        outline: 2px solid var(--accent);
        outline-offset: -2px;
    }

    .path-name {
        flex: 1;
    }

    .path-info,
    .empty,
    .hint {
        font-size: var(--font-sm);
        color: var(--fullscreen-text-muted);
    }

    .empty,
    .hint {
        margin: 0;
        line-height: 1.4;
    }

    .path-actions {
        display: flex;
        flex-wrap: wrap;
        gap: var(--space-2xs);
    }
</style>
