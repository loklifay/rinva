<script lang="ts">
    import { open } from '@tauri-apps/plugin-dialog';
    import { Icon, IconButton } from '#lib/components/ui/index.js';
    import { t } from '#lib/i18n/index.js';
    import { errorText } from '#lib/errors.js';
    import { loadActionsFile, saveActionsFile } from '#lib/services/tauri/index.js';
    import { chooseSaveTarget } from '#lib/services/file-transfer.svelte.js';
    import { logError } from '#lib/services/diagnostics.js';
    import { contextMenuStore } from '#lib/stores/contextMenu.svelte.js';
    import { settingsStore } from '#lib/stores/settings.svelte.js';
    import { toast } from '#lib/stores/toast.svelte.js';
    import { whenIdle } from './designerCommands';
    import { handleRenameKey } from './designerKeys';
    import {
        ACTIONS_FILE_EXTENSION,
        ActionsFileError,
        actionsFile,
        addAction,
        addSet,
        duplicateStep,
        findAction,
        moveStep,
        parseActionsFile,
        readActionSets,
        removeAction,
        removeSet,
        removeStep,
        renameAction,
        renameSet,
        storedActionSets,
        updateStep,
        type ActionRef,
        type ActionSet
    } from './actions/actionSets';
    import { recorder } from './actions/recorder.svelte';
    import { describeStep, hasDialog, isReadable, type ActionStep } from './actions/steps';

    interface Props {
        onPlay?: (steps: ActionStep[]) => void;
    }

    let { onPlay }: Props = $props();

    const sets = $derived(readActionSets(settingsStore.state.designer.actionSets));

    let selected = $state<ActionRef | null>(null);
    let selectedSetId = $state<string | null>(null);
    let selectedStepId = $state<string | null>(null);
    let renaming = $state<{ kind: 'set' | 'action'; id: string } | null>(null);
    let renamedName = $state('');

    const action = $derived(selected ? findAction(sets, selected) : null);
    const recording = $derived(recorder.target);
    const targetSetId = $derived(selected?.setId ?? selectedSetId ?? sets[0]?.id ?? null);

    function commit(next: ActionSet[]) {
        settingsStore.updateDesigner({ actionSets: storedActionSets(next) });
    }

    function newSet(): string {
        const next = addSet(sets, $t('designer.actions.setN', { values: { n: sets.length + 1 } }));
        commit(next);
        const id = next[next.length - 1].id;
        selectedSetId = id;
        return id;
    }

    function newAction(): ActionRef {
        const setId = targetSetId ?? newSet();
        const current = readActionSets(settingsStore.state.designer.actionSets);
        const count = current.find((set) => set.id === setId)?.actions.length ?? 0;
        const added = addAction(
            current,
            setId,
            $t('designer.actions.actionN', { values: { n: count + 1 } })
        );
        commit(added.sets);
        selected = added.ref;
        selectedStepId = null;
        return added.ref;
    }

    /** Records into the selected action, or creates one when none is selected. */
    function toggleRecording() {
        if (recording) {
            recorder.stop();
            return;
        }
        recorder.start(action && selected ? selected : newAction());
    }

    const play = whenIdle(() => {
        if (!action || recording) return;
        onPlay?.(action.steps);
    });

    function selectAction(ref: ActionRef) {
        selected = ref;
        selectedSetId = ref.setId;
        selectedStepId = null;
    }

    function startRename(kind: 'set' | 'action', id: string, name: string) {
        renaming = { kind, id };
        renamedName = name;
    }

    function finishRename() {
        const target = renaming;
        renaming = null;
        if (!target) return;
        if (target.kind === 'set') {
            commit(renameSet(sets, target.id, renamedName));
            return;
        }
        const set = sets.find((item) => item.actions.some((entry) => entry.id === target.id));
        if (set) commit(renameAction(sets, { setId: set.id, actionId: target.id }, renamedName));
    }

    function handleRenameKeydown(event: KeyboardEvent) {
        handleRenameKey(event, { commit: finishRename, cancel: () => (renaming = null) });
    }

    function deleteAction(ref: ActionRef) {
        if (recording?.actionId === ref.actionId) recorder.stop();
        commit(removeAction(sets, ref));
        if (selected?.actionId === ref.actionId) selected = null;
    }

    function deleteSet(setId: string) {
        if (recording?.setId === setId) recorder.stop();
        commit(removeSet(sets, setId));
        if (selected?.setId === setId) selected = null;
        if (selectedSetId === setId) selectedSetId = null;
    }

    async function exportSet(set: ActionSet) {
        try {
            const target = await chooseSaveTarget({
                defaultPath: `${set.name}.${ACTIONS_FILE_EXTENSION}`,
                filters: [
                    {
                        name: $t('designer.actions.fileFilter'),
                        extensions: [ACTIONS_FILE_EXTENSION]
                    }
                ]
            });
            if (!target) return;
            await saveActionsFile(target.path, target.existing, actionsFile(set));
            toast.success($t('designer.actions.exported'));
        } catch (error) {
            logError('Actions export failed', error);
            toast.error(`${$t('designer.actions.exportFailed')}: ${errorText(error)}`);
        }
    }

    async function importSet() {
        try {
            const path = await open({
                multiple: false,
                filters: [
                    {
                        name: $t('designer.actions.fileFilter'),
                        extensions: [ACTIONS_FILE_EXTENSION]
                    }
                ]
            });
            if (typeof path !== 'string') return;
            const set = parseActionsFile(await loadActionsFile(path));
            commit([...sets, set]);
            selectedSetId = set.id;
            toast.success($t('designer.actions.imported', { values: { name: set.name } }));
        } catch (error) {
            logError('Actions import failed', error);
            const reason =
                error instanceof ActionsFileError
                    ? $t(`designer.actions.file.${error.reason}`)
                    : errorText(error);
            toast.error(`${$t('designer.actions.importFailed')}: ${reason}`);
        }
    }

    function openSetMenu(set: ActionSet, x: number, y: number) {
        contextMenuStore.open(
            x,
            y,
            [
                {
                    id: 'newAction',
                    label: $t('designer.actions.newAction'),
                    icon: 'plus',
                    action: () => {
                        selectedSetId = set.id;
                        selected = null;
                        newAction();
                    }
                },
                {
                    id: 'rename',
                    label: $t('designer.actions.rename'),
                    icon: 'rename',
                    action: () => startRename('set', set.id, set.name)
                },
                {
                    id: 'export',
                    label: $t('designer.actions.exportSet'),
                    icon: 'download',
                    action: () => void exportSet(set)
                },
                { type: 'divider' },
                {
                    id: 'remove',
                    label: $t('designer.actions.removeSet'),
                    icon: 'delete',
                    danger: true,
                    action: () => deleteSet(set.id)
                }
            ],
            'designer-actions-set'
        );
    }

    function openActionMenu(ref: ActionRef, name: string, x: number, y: number) {
        contextMenuStore.open(
            x,
            y,
            [
                {
                    id: 'play',
                    label: $t('designer.actions.play'),
                    icon: 'play',
                    disabled: recording !== null,
                    action: () => {
                        selectAction(ref);
                        play();
                    }
                },
                {
                    id: 'rename',
                    label: $t('designer.actions.rename'),
                    icon: 'rename',
                    action: () => startRename('action', ref.actionId, name)
                },
                { type: 'divider' },
                {
                    id: 'remove',
                    label: $t('designer.actions.removeAction'),
                    icon: 'delete',
                    danger: true,
                    action: () => deleteAction(ref)
                }
            ],
            'designer-actions-action'
        );
    }

    function editStep(stepId: string, update: (step: ActionStep) => ActionStep) {
        if (selected) commit(updateStep(sets, selected, stepId, update));
    }

    function shiftStep(stepId: string, delta: number) {
        if (selected) commit(moveStep(sets, selected, stepId, delta));
    }

    function openStepMenu(step: ActionStep, x: number, y: number) {
        const ref = selected;
        if (!ref) return;
        contextMenuStore.open(
            x,
            y,
            [
                {
                    id: 'moveUp',
                    label: $t('designer.actions.moveUp'),
                    icon: 'arrowUp',
                    action: () => shiftStep(step.id, -1)
                },
                {
                    id: 'moveDown',
                    label: $t('designer.actions.moveDown'),
                    icon: 'arrowDown',
                    action: () => shiftStep(step.id, 1)
                },
                {
                    id: 'duplicate',
                    label: $t('designer.actions.duplicateStep'),
                    icon: 'copy',
                    action: () => commit(duplicateStep(sets, ref, step.id))
                },
                { type: 'divider' },
                {
                    id: 'remove',
                    label: $t('designer.actions.removeStep'),
                    icon: 'delete',
                    danger: true,
                    action: () => commit(removeStep(sets, ref, step.id))
                }
            ],
            'designer-actions-step'
        );
    }

    function handleStepKeydown(event: KeyboardEvent, step: ActionStep) {
        if (!selected) return;
        if (event.key === 'Delete') {
            event.preventDefault();
            commit(removeStep(sets, selected, step.id));
        } else if (event.altKey && event.key === 'ArrowUp') {
            event.preventDefault();
            shiftStep(step.id, -1);
        } else if (event.altKey && event.key === 'ArrowDown') {
            event.preventDefault();
            shiftStep(step.id, 1);
        } else if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) {
            event.preventDefault();
            const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
            openStepMenu(step, rect.left, rect.bottom);
        }
    }

    function stepLabel(step: ActionStep): string {
        return isReadable(step)
            ? describeStep(step.command, $t)
            : $t('designer.actions.unreadableStep');
    }
</script>

{#snippet renameField(label: string)}
    <!-- Shown only on an explicit rename request, so it takes focus immediately. -->
    <!-- svelte-ignore a11y_autofocus -->
    <input
        class="rename-input underline-field"
        type="text"
        aria-label={label}
        bind:value={renamedName}
        onblur={finishRename}
        onkeydown={handleRenameKeydown}
        autofocus
    />
{/snippet}

<div class="actions-panel">
    <div class="toolbar">
        <IconButton
            size={22}
            title={recording ? $t('designer.actions.stop') : $t('designer.actions.record')}
            active={recording !== null}
            onclick={toggleRecording}
        >
            <Icon name={recording ? 'stop' : 'record'} size={13} />
        </IconButton>
        <IconButton
            size={22}
            title={$t('designer.actions.play')}
            disabled={!action || action.steps.length === 0 || recording !== null}
            onclick={play}
        >
            <Icon name="play" size={13} />
        </IconButton>
        <span class="spacer"></span>
        <IconButton size={22} title={$t('designer.actions.newAction')} onclick={newAction}>
            <Icon name="plus" size={13} />
        </IconButton>
        <IconButton size={22} title={$t('designer.actions.newSet')} onclick={newSet}>
            <Icon name="folder" size={13} />
        </IconButton>
        <IconButton
            size={22}
            title={$t('designer.actions.importSet')}
            onclick={() => void importSet()}
        >
            <Icon name="upload" size={13} />
        </IconButton>
    </div>

    {#if recording}
        <p class="recording-hint" role="status">{$t('designer.actions.recordingHint')}</p>
    {/if}

    {#if sets.length === 0}
        <span class="empty">{$t('designer.actions.empty')}</span>
    {:else}
        <ul class="tree" aria-label={$t('designer.tabs.actions')}>
            {#each sets as set (set.id)}
                <li>
                    {#if renaming?.kind === 'set' && renaming.id === set.id}
                        {@render renameField($t('designer.actions.rename'))}
                    {:else}
                        <button
                            class="row set-row"
                            class:current={targetSetId === set.id && !selected}
                            onclick={() => {
                                selectedSetId = set.id;
                                selected = null;
                            }}
                            ondblclick={() => startRename('set', set.id, set.name)}
                            oncontextmenu={(event) => {
                                event.preventDefault();
                                openSetMenu(set, event.clientX, event.clientY);
                            }}
                        >
                            <Icon name="folder" size={13} strokeWidth={1.5} />
                            <span class="name">{set.name}</span>
                        </button>
                    {/if}
                    <ul class="actions">
                        {#each set.actions as entry (entry.id)}
                            {@const ref = { setId: set.id, actionId: entry.id }}
                            <li>
                                {#if renaming?.kind === 'action' && renaming.id === entry.id}
                                    {@render renameField($t('designer.actions.rename'))}
                                {:else}
                                    <button
                                        class="row action-row"
                                        class:current={selected?.actionId === entry.id}
                                        class:recording={recording?.actionId === entry.id}
                                        onclick={() => selectAction(ref)}
                                        ondblclick={() =>
                                            startRename('action', entry.id, entry.name)}
                                        oncontextmenu={(event) => {
                                            event.preventDefault();
                                            openActionMenu(
                                                ref,
                                                entry.name,
                                                event.clientX,
                                                event.clientY
                                            );
                                        }}
                                    >
                                        <Icon
                                            name={recording?.actionId === entry.id
                                                ? 'record'
                                                : 'actions'}
                                            size={13}
                                            strokeWidth={1.5}
                                        />
                                        <span class="name">{entry.name}</span>
                                        <span class="count">{entry.steps.length}</span>
                                    </button>
                                {/if}
                            </li>
                        {/each}
                    </ul>
                </li>
            {/each}
        </ul>
    {/if}

    {#if action}
        <div class="steps-header">
            <span class="section-label">{$t('designer.actions.steps')}</span>
        </div>
        {#if action.steps.length === 0}
            <span class="empty">{$t('designer.actions.noSteps')}</span>
        {:else}
            <ol class="steps">
                {#each action.steps as step, index (step.id)}
                    <li class="step" class:current={selectedStepId === step.id}>
                        <input
                            type="checkbox"
                            class="step-toggle"
                            title={$t('designer.actions.enabled')}
                            aria-label={$t('designer.actions.enabled')}
                            checked={isReadable(step) && step.enabled}
                            disabled={!isReadable(step)}
                            onchange={(event) => {
                                const enabled = event.currentTarget.checked;
                                editStep(step.id, (item) =>
                                    isReadable(item) ? { ...item, enabled } : item
                                );
                            }}
                        />
                        <IconButton
                            size={20}
                            title={$t('designer.actions.dialog')}
                            active={isReadable(step) && step.dialog}
                            disabled={!isReadable(step) || !hasDialog(step.command)}
                            onclick={() =>
                                editStep(step.id, (item) =>
                                    isReadable(item) ? { ...item, dialog: !item.dialog } : item
                                )}
                        >
                            <Icon name="dialogStep" size={12} />
                        </IconButton>
                        <button
                            class="row step-row"
                            class:unreadable={!isReadable(step)}
                            data-designer-keys="Delete Alt+ArrowUp Alt+ArrowDown ContextMenu Shift+F10"
                            onclick={() => (selectedStepId = step.id)}
                            onkeydown={(event) => handleStepKeydown(event, step)}
                            oncontextmenu={(event) => {
                                event.preventDefault();
                                selectedStepId = step.id;
                                openStepMenu(step, event.clientX, event.clientY);
                            }}
                        >
                            <span class="index">{index + 1}.</span>
                            <span class="name">{stepLabel(step)}</span>
                        </button>
                    </li>
                {/each}
            </ol>
        {/if}
    {/if}
</div>

<style>
    .actions-panel {
        display: flex;
        flex-direction: column;
        gap: var(--space-xs);
        padding: var(--space-sm);
    }

    .toolbar {
        display: flex;
        align-items: center;
        gap: var(--space-3xs);
    }

    .spacer {
        flex: 1;
    }

    .recording-hint {
        margin: 0;
        font-size: var(--font-xs);
        color: var(--danger);
    }

    .empty {
        font-size: var(--font-xs);
        color: var(--on-dark-muted);
    }

    .tree,
    .actions,
    .steps {
        display: flex;
        flex-direction: column;
        gap: 1px;
        margin: 0;
        padding: 0;
        list-style: none;
    }

    .actions {
        padding-left: var(--space-md);
    }

    .row {
        display: flex;
        align-items: center;
        gap: var(--space-xs);
        width: 100%;
        min-width: 0;
        padding: var(--space-2xs) var(--space-xs);
        background: none;
        border: none;
        border-radius: var(--radius-md);
        color: var(--on-dark-secondary);
        font: inherit;
        font-size: var(--font-sm);
        text-align: left;
        cursor: pointer;
    }

    .row:hover {
        background: var(--on-dark-fill);
        color: var(--on-dark);
    }

    .row.current,
    .step.current .row {
        background: var(--on-dark-fill-hover);
        color: var(--on-dark);
    }

    .row:focus-visible {
        outline: 2px solid var(--accent);
        outline-offset: -2px;
    }

    .action-row.recording {
        color: var(--danger);
    }

    .name {
        flex: 1;
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }

    .count,
    .index {
        font-size: var(--font-3xs);
        color: var(--on-dark-muted);
    }

    .steps-header {
        display: flex;
        align-items: center;
        margin-top: var(--space-xs);
    }

    .section-label {
        font-size: var(--font-3xs);
        color: var(--on-dark-muted);
        text-transform: uppercase;
        letter-spacing: 0.5px;
    }

    .step {
        display: flex;
        align-items: center;
        gap: var(--space-3xs);
    }

    .step-toggle {
        flex: none;
        margin: 0;
        accent-color: var(--accent);
    }

    .step-row.unreadable {
        color: var(--on-dark-muted);
        font-style: italic;
    }

    .rename-input {
        width: 100%;
        padding: var(--space-3xs) var(--space-2xs);
        font-size: var(--font-sm);
        color: var(--on-dark);
    }
</style>
