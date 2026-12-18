<script lang="ts">
    import { open as openDialog } from '@tauri-apps/plugin-dialog';
    import { t } from '#lib/i18n/index.js';
    import {
        Button,
        Icon,
        Modal,
        Select,
        Slider,
        ToggleGroup,
        ToggleOption
    } from '#lib/components/ui/index.js';
    import {
        destinationRevision,
        saveDesignerImage,
        suggestFreeName
    } from '#lib/services/tauri/index.js';
    import { nextBatchId } from '#lib/services/batch-cancel.js';
    import { BatchRun } from '#lib/services/batch-run.svelte.js';
    import { logError } from '#lib/services/diagnostics.js';
    import { replacedFiles, strandedIn } from '#lib/services/file-transfer.svelte.js';
    import { SidecarWarnings } from '#lib/services/sidecar-warnings.js';
    import { errorText } from '#lib/errors.js';
    import { fileNameOf } from '#lib/paths.js';
    import { askConflict } from '#lib/stores/conflict.svelte.js';
    import { confirm } from '#lib/stores/confirm.svelte.js';
    import { settingsStore } from '#lib/stores/settings.svelte.js';
    import { toast } from '#lib/stores/toast.svelte.js';
    import { announceBatchSummary } from '#lib/services/batch-summary.js';
    import { designerLibrary } from '#lib/components/designer/designerLibrary.svelte.js';
    import { decodeFileImage } from '#lib/components/designer/placeFile.js';
    import { readActionSets } from '#lib/components/designer/actions/actionSets.js';
    import {
        runActionBatch,
        type BatchDestination,
        type BatchFormat
    } from '#lib/components/designer/actions/batch.js';
    import {
        ActionPlaybackError,
        renderBatchDocument
    } from '#lib/components/designer/actions/batchDocument.js';
    import {
        claimDesignerForBatch,
        releaseDesignerFromBatch
    } from '#lib/services/action-batch.svelte.js';
    import { describeStep } from '#lib/components/designer/actions/steps.js';

    interface Props {
        open?: boolean;
        selectedPaths: string[];
        onComplete?: () => void;
    }

    let { open = $bindable(false), selectedPaths, onComplete }: Props = $props();

    const sets = $derived(readActionSets(settingsStore.state.designer.actionSets));
    const choices = $derived(
        sets.flatMap((set) =>
            set.actions.map((action) => ({
                value: `${set.id}/${action.id}`,
                label: `${set.name} • ${action.name}`,
                action
            }))
        )
    );

    let choice = $state('');
    const chosen = $derived(
        choices.find((item) => item.value === choice)?.action ?? choices[0]?.action ?? null
    );

    let destination = $state<BatchDestination['kind']>('suffix');
    let suffix = $state('_edited');
    let folder = $state<string | null>(null);
    let format = $state<BatchFormat>('source');
    let quality = $state(settingsStore.state.convert.jpegQuality);
    let onError = $state<'skip' | 'stop'>('skip');

    const run = new BatchRun();

    const ready = $derived(
        chosen !== null &&
            chosen.steps.length > 0 &&
            (destination !== 'suffix' || suffix.trim() !== '') &&
            (destination !== 'folder' || folder !== null)
    );

    async function chooseFolder() {
        const picked = await openDialog({ directory: true, multiple: false });
        if (typeof picked === 'string') folder = picked;
    }

    function failureText(error: unknown): string {
        if (error instanceof ActionPlaybackError) {
            const step = 'step' in error.outcome ? error.outcome.step.command : null;
            return step
                ? $t('designer.actions.stepFailed', { values: { step: describeStep(step, $t) } })
                : $t('designer.actions.stepUnreadable');
        }
        return errorText(error);
    }

    /**
     * The operation and parameters are captured before the first file; the window fields stay
     * editable, and an edit mid-batch must not change the rest.
     */
    async function handleRun() {
        const action = chosen;
        if (!action || !ready) return;
        const paths = [...selectedPaths];
        const target: BatchDestination =
            destination === 'suffix'
                ? { kind: 'suffix', suffix: suffix.trim() }
                : destination === 'folder' && folder
                  ? { kind: 'folder', folder }
                  : { kind: 'overwrite' };

        if (target.kind === 'overwrite') {
            const confirmed = await confirm({
                title: $t('batchAction.overwriteTitle'),
                message: $t('batchAction.overwriteMessage', { values: { count: paths.length } }),
                confirmLabel: $t('dialogs.confirmOverwrite')
            });
            if (!confirmed) return;
        }
        if (!claimDesignerForBatch()) {
            toast.error($t('batchAction.designerBusy'));
            return;
        }

        run.start(paths.length, $t('batchAction.progress'));
        open = false;
        const sidecarWarnings = new SidecarWarnings();
        const replaced = replacedFiles(sidecarWarnings);
        try {
            // Steps may draw the user's patterns. Without the library those steps fail.
            await designerLibrary.load();
            const outcome = await runActionBatch(
                paths,
                { steps: action.steps, destination: target, format, quality, onError },
                {
                    revision: destinationRevision,
                    render: async (source, steps) => {
                        const image = await decodeFileImage(source);
                        return renderBatchDocument(
                            {
                                source: image,
                                width: image.naturalWidth,
                                height: image.naturalHeight
                            },
                            source,
                            steps,
                            () => run.cancelled
                        );
                    },
                    save: (png, args) =>
                        saveDesignerImage(png, {
                            path: args.path,
                            format: null,
                            quality: args.quality,
                            metadataFrom: args.metadataFrom,
                            metadataRevision: args.metadataRevision,
                            existing: args.existing,
                            requestId: args.requestId
                        }),
                    nextRequestId: nextBatchId,
                    track: (requestId, work) => run.track(requestId, work),
                    suggestName: suggestFreeName,
                    ...replaced,
                    ask: askConflict,
                    onProgress: (done) => (run.progress = done),
                    stopped: () => run.cancelled
                }
            );

            for (const { source, error } of outcome.failed) {
                logError(`batch action failed for ${source}: ${errorText(error)}`);
            }
            announceBatchSummary(
                {
                    done: outcome.done,
                    skipped: outcome.skipped,
                    failed: outcome.failed.length
                },
                {
                    sidecarWarnings,
                    failure: outcome.halted
                        ? $t('batchAction.halted', {
                              values: {
                                  name: fileNameOf(outcome.halted.source),
                                  reason: failureText(outcome.halted.error)
                              }
                          })
                        : undefined
                }
            );
            replaced.offerStranded(strandedIn(outcome.failed));
        } finally {
            releaseDesignerFromBatch();
            run.finish();
            onComplete?.();
        }
    }
</script>

<Modal bind:open title={$t('batchAction.title')} icon="actions">
    <div class="batch-action">
        <p class="batch-info">
            {selectedPaths.length}
            {$t('status.images', { values: { count: selectedPaths.length } })}
        </p>

        {#if choices.length === 0}
            <p class="hint">{$t('batchAction.noActions')}</p>
        {:else}
            <fieldset class="settings" disabled={run.running}>
                <div class="field">
                    <span class="modal-caption">{$t('batchAction.action')}</span>
                    <Select
                        value={choice || choices[0].value}
                        options={choices}
                        label={$t('batchAction.action')}
                        onchange={(value) => (choice = value)}
                    />
                </div>

                <div class="field">
                    <span class="modal-caption">{$t('batchAction.destination')}</span>
                    <ToggleGroup
                        value={destination}
                        onchange={(value) => (destination = value)}
                        label={$t('batchAction.destination')}
                        wrap
                    >
                        <ToggleOption value="suffix">{$t('batchAction.besideSource')}</ToggleOption>
                        <ToggleOption value="folder">{$t('batchAction.toFolder')}</ToggleOption>
                        <ToggleOption value="overwrite">{$t('batchAction.overwrite')}</ToggleOption>
                    </ToggleGroup>
                    {#if destination === 'suffix'}
                        <label class="inline-field">
                            <span>{$t('batchAction.suffix')}</span>
                            <input class="modal-underline" type="text" bind:value={suffix} />
                        </label>
                    {:else if destination === 'folder'}
                        <div class="inline-field">
                            <span class="folder" title={folder ?? ''}>
                                {folder ?? $t('batchAction.noFolder')}
                            </span>
                            <Button variant="secondary" onclick={() => void chooseFolder()}>
                                <Icon name="openFile" size={14} />
                                {$t('contextMenu.chooseFolder')}
                            </Button>
                        </div>
                    {:else}
                        <p class="hint">{$t('batchAction.overwriteHint')}</p>
                    {/if}
                </div>

                {#if destination !== 'overwrite'}
                    <div class="field">
                        <span class="modal-caption">{$t('batch.selectFormat')}</span>
                        <ToggleGroup
                            value={format}
                            onchange={(value) => (format = value)}
                            label={$t('batch.selectFormat')}
                        >
                            <ToggleOption value="source">
                                {$t('batchAction.sameFormat')}
                            </ToggleOption>
                            <ToggleOption value="png">PNG</ToggleOption>
                            <ToggleOption value="jpg">JPG</ToggleOption>
                            <ToggleOption value="webp">WebP</ToggleOption>
                        </ToggleGroup>
                    </div>
                {/if}

                {#if destination === 'overwrite' || format !== 'png'}
                    <div class="field">
                        <Slider
                            min={1}
                            max={100}
                            value={quality}
                            label={$t('convert.quality')}
                            onchange={(value) => (quality = value)}
                        />
                    </div>
                {/if}

                <div class="field">
                    <span class="modal-caption">{$t('batchAction.onError')}</span>
                    <ToggleGroup
                        value={onError}
                        onchange={(value) => (onError = value)}
                        label={$t('batchAction.onError')}
                    >
                        <ToggleOption value="skip">{$t('batchAction.skipFile')}</ToggleOption>
                        <ToggleOption value="stop">{$t('batchAction.stopBatch')}</ToggleOption>
                    </ToggleGroup>
                </div>
            </fieldset>
        {/if}
    </div>

    {#snippet footer()}
        <Button variant="secondary" icon="close" onclick={() => (open = false)}>
            {$t('common.cancel')}
        </Button>
        <Button
            variant="primary"
            icon="actions"
            onclick={() => void handleRun()}
            disabled={run.running || !ready}
        >
            {$t('batchAction.run')}
        </Button>
    {/snippet}
</Modal>

<style>
    .batch-action {
        --select-bg: var(--modal-well);
        --select-bg-hover: var(--modal-raised);

        min-width: 420px;
    }

    .settings {
        min-width: 0;
        margin: 0;
        padding: 0;
        border: 0;
    }

    .batch-info {
        margin: 0 0 var(--space-xl);
        color: var(--text-secondary);
        font-size: var(--font-lg);
    }

    .hint {
        margin: var(--space-sm) 0 0;
        font-size: var(--font-sm);
        color: var(--text-secondary);
    }

    .field {
        display: flex;
        flex-direction: column;
        gap: var(--space-sm);
        margin-bottom: var(--space-lg);
    }

    .inline-field {
        display: flex;
        align-items: center;
        gap: var(--space-sm);
        font-size: var(--font-md);
        color: var(--text-secondary);
    }

    .inline-field input {
        flex: 1;
        padding: var(--space-2xs) 0;
        color: var(--text-primary);
        font: inherit;
    }

    .folder {
        flex: 1;
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }
</style>
