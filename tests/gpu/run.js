import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { build, preview } from 'vite';
import { Connection, Page, findEdge, launchEdge } from '../visual/edge.js';

const root = fileURLToPath(new URL('.', import.meta.url));
const configFile = join(root, 'vite.config.js');

const args = process.argv.slice(2);
const skipBuild = args.includes('--no-build');
const benchOnly = args.includes('--bench');
const cdpPort = args.find((arg) => arg.startsWith('--cdp='))?.slice('--cdp='.length);
const only = args.filter((arg) => !arg.startsWith('--'));

const BENCH_SIZE = { width: 6000, height: 4000 };
const BENCH_RUNS = 5;
const COMPARE_SIZE = { width: 480, height: 320 };
/** Allowed screen-to-file difference, in levels per channel. */
const TOLERANCE = 2;

/** @param {number[]} values */
function median(values) {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
}

/** @param {number} value */
const ms = (value) => `${value.toFixed(0)} ms`;

/**
 * With `--cdp=port` it attaches to the running app's WebView2 page, measuring the app's own
 * runtime; otherwise it launches headless Edge.
 *
 * @returns {Promise<{ page: Page, close(): Promise<void> }>}
 */
async function openPage() {
    if (cdpPort) {
        const version = await fetch(`http://127.0.0.1:${cdpPort}/json/version`).then((response) =>
            response.json()
        );
        const socket = new WebSocket(version.webSocketDebuggerUrl);
        await new Promise((resolve, reject) => {
            socket.addEventListener('open', resolve, { once: true });
            socket.addEventListener('error', reject, { once: true });
        });
        const connection = new Connection(socket);
        const { targetInfos } = await connection.send('Target.getTargets');
        const target = targetInfos.find((/** @type {any} */ info) => info.type === 'page');
        if (!target) throw new Error('WebView2 has no page target');
        const { sessionId } = await connection.send('Target.attachToTarget', {
            targetId: target.targetId,
            flatten: true
        });
        const page = new Page(connection, sessionId, target.targetId);
        await page.send('Runtime.enable');
        await page.send('Page.enable');
        return {
            page,
            close: async () => socket.close()
        };
    }
    const edge = findEdge();
    if (!edge) {
        console.error('Microsoft Edge not found. Install it or point RINVA_EDGE at msedge.exe.');
        process.exit(2);
    }
    const browser = await launchEdge(edge);
    const page = await browser.newPage({ width: 1200, height: 800, deviceScaleFactor: 1 });
    return { page, close: () => browser.close() };
}

if (!skipBuild) await build({ configFile, logLevel: 'warn' });
const server = await preview({ configFile });
const base = server.resolvedUrls?.local[0];
if (!base) throw new Error('preview server has no local URL');

const { page, close } = await openPage();
let failed = false;

try {
    await page.send('Page.navigate', { url: `${base}index.html` });
    await page.waitFor('window.__gpuBench !== undefined');
    /** @type {{ name: string, bench: boolean, tolerated: number, onGpu: boolean }[]} */
    const scenes = await page.evaluate('window.__gpuBench.scenes()');
    const picked = scenes.filter(
        (scene) => (only.length === 0 || only.includes(scene.name)) && (!benchOnly || scene.bench)
    );

    console.log(`Graphics card:${await page.evaluate('window.__gpuBench.renderer()')}`);

    if (!benchOnly) {
        for (const scene of picked) {
            const { width, height } = COMPARE_SIZE;
            /** @type {{ max: number, over: number, worst: any, cpuReasons: string[] }[]} */
            const results = await page.evaluate(
                `window.__gpuBench.compare(${JSON.stringify(scene.name)}, ${width}, ${height}, ${TOLERANCE})`
            );
            const channels = width * height * 4;
            results.forEach((result, index) => {
                const label = `${scene.name}${index === 0 ? '' : ' (partial)'}`;
                const cpu = result.cpuReasons.length
                    ? `, on CPU:${result.cpuReasons.join(', ')}`
                    : '';
                const summary = `largest difference ${result.max}, beyond ±${TOLERANCE}: ${result.over} channels${cpu}`;
                if (scene.bench) {
                    console.log(`· ${label}: ${summary}`);
                } else if (
                    result.over > scene.tolerated * channels ||
                    (scene.onGpu && result.cpuReasons.length > 0)
                ) {
                    failed = true;
                    console.log(`✗ ${label}: ${summary}`);
                    console.log(`    ${JSON.stringify(result.worst)}`);
                } else {
                    console.log(`✓ ${label}: ${summary}`);
                }
            });
        }
    }

    for (const scene of picked.filter((item) => item.bench)) {
        const { width, height } = BENCH_SIZE;
        /** @param {'cpu' | 'gpu'} executor @returns {Promise<{ full: number[], partial: number[] }>} */
        const measure = (executor) =>
            page.evaluate(
                `window.__gpuBench.measure(${JSON.stringify(scene.name)}, '${executor}', ${width}, ${height}, ${BENCH_RUNS})`
            );
        const cpu = await measure('cpu');
        const gpu = await measure('gpu');
        console.log(
            `${scene.name}: CPU ${ms(median(cpu.full))} / ${ms(median(cpu.partial))}, ` +
                `GPU ${ms(median(gpu.full))} / ${ms(median(gpu.partial))} (full / partial)`
        );
    }
    if (page.errors.length > 0) {
        failed = true;
        for (const error of page.errors) console.log(`    ${error}`);
    }
} finally {
    await close();
    await new Promise((resolve) => server.httpServer.close(resolve));
}

process.exit(failed ? 1 : 0);
