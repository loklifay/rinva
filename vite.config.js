import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import adapter from '@sveltejs/adapter-static';
import { sveltekit } from '@sveltejs/kit/vite';
import { vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import { glslIndentation } from './scripts/glsl-indentation.js';

const host = process.env.TAURI_DEV_HOST;

const { version } = JSON.parse(
    readFileSync(fileURLToPath(new URL('./package.json', import.meta.url)), 'utf-8')
);

const DOM_TESTS = [
    'src/lib/components/ui/**/*.test.ts',
    'src/lib/components/designer/blendIfSlider.test.ts',
    'src/lib/components/designer/canvasCompositor.test.ts',
    'src/lib/components/designer/designerCompare.test.ts',
    'src/lib/components/designer/designerKeys.test.ts',
    'src/lib/components/designer/designerSlider.test.ts',
    'src/lib/components/designer/exportDialog.test.ts',
    'src/lib/components/designer/filters/filterControls.test.ts',
    'src/lib/components/designer/imageLoad.svelte.test.ts',
    'src/lib/components/designer/menuSelect.test.ts',
    'src/lib/components/designer/refineEdgeDialog.test.ts',
    'src/lib/components/designer/scrubField.test.ts',
    'src/lib/components/designer/sizeDialogs.test.ts',
    'src/lib/components/designer/timelapseDialog.test.ts',
    'src/lib/components/designer/tools/ContentAwareMoveTool.test.ts',
    'src/lib/components/designer/tools/LassoTool.test.ts',
    'src/lib/components/designer/tools/MagneticLassoTool.test.ts',
    'src/lib/components/designer/tools/toolBounds.test.ts',
    'src/lib/components/designer/tools/toolChrome.test.ts',
    'src/lib/components/gallery/duplicatesModal.test.ts',
    'src/lib/components/gallery/galleryDelete.test.ts',
    'src/lib/components/gallery/galleryPreview.test.ts',
    'src/lib/components/gallery/gridRating.test.ts',
    'src/lib/components/settings/aboutModal.test.ts',
    'src/lib/components/settings/batchRename.test.ts',
    'src/lib/components/settings/backgroundRemovalTab.test.ts',
    'src/lib/components/settings/batchProgress.test.ts',
    'src/lib/components/settings/convertModal.test.ts',
    'src/lib/components/settings/licensesModal.test.ts',
    'src/lib/components/settings/removeBgModal.test.ts',
    'src/lib/components/settings/updateModal.test.ts',
    'src/lib/components/sidebar/exifPanel.test.ts',
    'src/lib/components/sidebar/metadataEditor.test.ts',
    'src/lib/components/slideshow/slideshow.test.ts',
    'src/lib/components/thumbnails/thumbnailStrip.test.ts',
    'src/lib/components/viewer/compareView.test.ts',
    'src/lib/components/viewer/cropToolbar.test.ts',
    'src/lib/components/viewer/frameBar.test.ts',
    'src/lib/components/viewer/imageCanvas.test.ts',
    'src/lib/components/viewer/imageControls.test.ts',
    'src/lib/components/viewer/magnifier.test.ts',
    'src/lib/components/viewer/modalManager.svelte.test.ts',
    'src/lib/components/viewer/modalManager.test.ts',
    'src/lib/components/viewer/printDialog.test.ts',
    'src/lib/services/focus-source.test.ts',
    'src/lib/services/keyboard/shortcuts.test.ts',
    'src/lib/stores/marks.svelte.test.ts',
    'src/lib/stores/settings.svelte.test.ts',
    'src/lib/toolbar/dropSlot.test.ts'
];

export default defineConfig({
    plugins: [
        sveltekit({
            preprocess: vitePreprocess(),
            adapter: adapter({ fallback: 'index.html' })
        }),
        glslIndentation()
    ],

    clearScreen: false,

    define: {
        __APP_VERSION__: JSON.stringify(version)
    },

    server: {
        port: 1420,
        strictPort: true,
        host: host || false,
        hmr: host
            ? {
                  protocol: 'ws',
                  host,
                  port: 1421
              }
            : undefined,
        watch: {
            ignored: ['**/src-tauri/**']
        }
    },

    test: {
        setupFiles: ['src/vitest.setup.ts'],

        projects: [
            {
                extends: true,
                test: {
                    name: 'node',
                    include: ['src/**/*.test.ts'],
                    exclude: DOM_TESTS,
                    environment: 'node'
                }
            },
            {
                extends: true,
                test: {
                    name: 'jsdom',
                    include: DOM_TESTS,
                    environment: 'jsdom'
                }
            }
        ],

        coverage: {
            provider: 'v8',
            include: ['src/**/*.{ts,svelte}'],
            exclude: ['src/**/*.test.ts', 'src/**/*.fixture.svelte', 'src/vitest.setup.ts'],
            reporter: ['text', 'html']
        }
    },

    resolve: process.env.VITEST ? { conditions: ['browser'] } : undefined,

    build: {
        target: ['es2022', 'chrome100'],

        sourcemap: false,
        chunkSizeWarningLimit: 1000,

        rolldownOptions: {
            output: {
                minify: {
                    compress: {
                        dropConsole: true
                    }
                }
            }
        }
    }
});
