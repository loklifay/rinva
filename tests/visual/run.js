import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, relative } from 'node:path';
import { build, preview } from 'vite';
import { findEdge, launchEdge } from './edge.js';
import { comparePng, decodePng, encodePng } from './png.js';
import { SCENARIOS } from './scenarios.js';

const root = fileURLToPath(new URL('.', import.meta.url));
const configFile = join(root, 'vite.config.js');
const baselines = join(root, 'baselines');
const output = join(root, 'output');

const VIEWPORT = { width: 1440, height: 900 };
/** Channel difference still treated as the same pixel. */
const CHANNEL_THRESHOLD = 16;
/** Fraction of differing pixels still accepted. */
const MAX_DIFF_RATIO = 0.0005;

const args = process.argv.slice(2);
const update = args.includes('--update');
const skipBuild = args.includes('--no-build');
const only = args.filter((arg) => !arg.startsWith('--'));
const scenarios = only.length
    ? SCENARIOS.filter((scenario) => only.includes(scenario.name))
    : SCENARIOS;
if (scenarios.length === 0) {
    console.error(`No scenarios match: ${only.join(', ')}`);
    process.exit(2);
}

const edge = findEdge();
if (!edge) {
    console.error('Microsoft Edge not found. Install it or point RINVA_EDGE at msedge.exe.');
    process.exit(2);
}

/** @param {string} path */
const shown = (path) => relative(process.cwd(), path);

mkdirSync(output, { recursive: true });
for (const file of readdirSync(output)) {
    if (file.endsWith('.png')) rmSync(join(output, file));
}
mkdirSync(baselines, { recursive: true });

if (!skipBuild) await build({ configFile, logLevel: 'warn' });
const server = await preview({ configFile });
const base = server.resolvedUrls?.local[0];
if (!base) throw new Error('preview server has no local URL');

const browser = await launchEdge(edge);
/** @type {Set<string>} */
const failures = new Set();

try {
    for (const scenario of scenarios) {
        const page = await browser.newPage({
            ...VIEWPORT,
            deviceScaleFactor: scenario.deviceScaleFactor ?? 1
        });
        try {
            const query = scenario.settings
                ? `?settings=${encodeURIComponent(JSON.stringify(scenario.settings))}`
                : '';
            await page.send('Page.navigate', { url: `${base}index.html${query}` });
            await page.waitFor('window.__visual?.ready()');
            await page.settle();
            await scenario.run?.(page);
            await page.settle();

            const clip = scenario.clip
                ? await page.evaluate(`(() => {
                      const r = document.querySelector(${JSON.stringify(scenario.clip)})?.getBoundingClientRect();
                      return r ? { x: r.x, y: r.y, width: r.width, height: r.height, scale: 1 } : null;
                  })()`)
                : null;
            if (scenario.clip && !clip) throw new Error(`clip target ${scenario.clip} is missing`);
            const { data } = await page.send('Page.captureScreenshot', {
                format: 'png',
                ...(clip ? { clip } : {})
            });
            const actualBytes = Buffer.from(data, 'base64');

            if (page.unmocked.size > 0) {
                console.log(`  ${scenario.name}: unmocked ${[...page.unmocked].join(', ')}`);
            }
            if (page.errors.length > 0) {
                failures.add(scenario.name);
                console.log(`✗ ${scenario.name}: page errors`);
                for (const error of page.errors) console.log(`    ${error}`);
            }

            const baseline = join(baselines, `${scenario.name}.png`);
            if (update) {
                writeFileSync(baseline, actualBytes);
                console.log(`↻ ${scenario.name}: ${shown(baseline)}`);
                continue;
            }

            const actualPath = join(output, `${scenario.name}.actual.png`);
            if (!existsSync(baseline)) {
                writeFileSync(actualPath, actualBytes);
                failures.add(scenario.name);
                console.log(`✗ ${scenario.name}: no baseline, got ${shown(actualPath)}`);
                continue;
            }

            const result = comparePng(
                decodePng(readFileSync(baseline)),
                decodePng(actualBytes),
                CHANNEL_THRESHOLD
            );
            if (!result) {
                writeFileSync(actualPath, actualBytes);
                failures.add(scenario.name);
                console.log(`✗ ${scenario.name}: size differs, got ${shown(actualPath)}`);
                continue;
            }
            const ratio = result.different / result.total;
            const percent = (ratio * 100).toFixed(3);
            if (ratio > MAX_DIFF_RATIO) {
                const diffPath = join(output, `${scenario.name}.diff.png`);
                writeFileSync(actualPath, actualBytes);
                writeFileSync(diffPath, encodePng(result.diff));
                failures.add(scenario.name);
                console.log(
                    `✗ ${scenario.name}: ${result.different} px (${percent} %) differ, see ${shown(diffPath)}`
                );
            } else {
                console.log(`✓ ${scenario.name}: ${result.different} px (${percent} %)`);
            }
        } catch (error) {
            failures.add(scenario.name);
            console.log(`✗ ${scenario.name}: ${error instanceof Error ? error.message : error}`);
            for (const pageError of page.errors) console.log(`    ${pageError}`);
        } finally {
            await page.close();
        }
    }
} finally {
    await browser.close();
    await new Promise((resolve) => server.httpServer.close(resolve));
}

if (failures.size > 0) {
    console.log(`\n${failures.size} of ${scenarios.length} failed: ${[...failures].join(', ')}`);
    if (!update) console.log('Accept intended changes with `pnpm test:visual:update`.');
    process.exit(1);
}
console.log(`\n${scenarios.length} scenarios ${update ? 'recorded' : 'match'}`);
