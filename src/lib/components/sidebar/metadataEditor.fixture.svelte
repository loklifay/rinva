<script lang="ts">
    import MetadataEditor from './MetadataEditor.svelte';

    interface Props {
        path: string;
    }

    let { path = $bindable('') }: Props = $props();
    let revision = $state({});

    /** Navigating to another file is just a new prop value from the outside. */
    export function goTo(next: string): void {
        path = next;
        revision = {};
    }

    /** The file changed externally; the gallery gives it a new entry under the same path. */
    export function touch(): void {
        revision = {};
    }
</script>

<MetadataEditor {path} {revision} />
