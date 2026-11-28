<script lang="ts">
    import Modal from './Modal.svelte';
    import { overlayLayer } from '#lib/stores/overlay.svelte.js';

    const layer = overlayLayer('fixture');
</script>

<Modal bind:open={layer.open} title="Duplicates">
    <button class="inner">Inside the window</button>
</Modal>
