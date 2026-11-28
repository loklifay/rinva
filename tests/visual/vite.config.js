import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';

const root = fileURLToPath(new URL('.', import.meta.url));
const repo = fileURLToPath(new URL('../..', import.meta.url));
const { version } = JSON.parse(readFileSync(`${repo}package.json`, 'utf-8'));

/**
 * `mocks.ts` replaces the backend at the IPC level, so `@tauri-apps/api` is the real one.
 * Builds into `node_modules/.cache` so the linter and `svelte-check` skip the bundle.
 */
export default defineConfig({
    root,
    base: './',
    publicDir: `${repo}static`,
    logLevel: 'warn',
    plugins: [svelte({ preprocess: vitePreprocess() })],
    define: { __APP_VERSION__: JSON.stringify(version) },
    build: {
        outDir: `${repo}node_modules/.cache/rinva-visual`,
        emptyOutDir: true,
        target: ['es2022', 'chrome100'],
        sourcemap: false,
        chunkSizeWarningLimit: 4000
    },
    preview: { host: '127.0.0.1', port: 1430, strictPort: false }
});
