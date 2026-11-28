/** @typedef {import('./edge.js').Page} Page */
/** @typedef {import('./edge.js').Point} Point */

/**
 * @typedef {object} Scenario
 * @property {string} name baseline name in `baselines/`
 * @property {string} description what the frame shows
 * @property {number} [deviceScaleFactor] pixel density; defaults to 1
 * @property {object} [settings] settings override applied over the stand settings
 * @property {string} [clip] capture only this element instead of the whole window
 * @property {(page: Page) => Promise<void>} [run]
 */

/**
 * @param {Page} page
 * @param {string} expression a `window.__visual` call that returns a point
 * @returns {Promise<Point>}
 */
async function point(page, expression) {
    const value = await page.evaluate(`window.__visual.${expression}`);
    if (!value) throw new Error(`nothing found for ${expression}`);
    return value;
}

/**
 * @param {Page} page
 * @param {string} selector
 * @param {string} [text]
 */
function find(page, selector, text) {
    const args = [selector, text]
        .filter((arg) => arg !== undefined)
        .map((arg) => JSON.stringify(arg));
    return point(page, `find(${args.join(', ')})`);
}

/**
 * @param {Page} page
 * @param {number} x
 * @param {number} y
 */
function doc(page, x, y) {
    return point(page, `docPoint(${x}, ${y})`);
}

/**
 * @param {Page} page
 * @param {string} tool
 */
async function setTool(page, tool) {
    await page.evaluate(`window.__visual.setTool(${JSON.stringify(tool)})`);
    await page.settle();
}

/**
 * @param {Page} page
 * @param {number} zoom
 * @param {number} x
 * @param {number} y
 */
async function zoomAt(page, zoom, x, y) {
    await page.evaluate(`window.__visual.zoomAt(${zoom}, ${x}, ${y})`);
    await page.settle();
}

/** @param {Page} page */
async function cropFrame(page) {
    await setTool(page, 'crop');
    await page.drag(await doc(page, 200, 150), await doc(page, 700, 450));
    await page.settle();
    await zoomAt(page, 8, 200, 150);
}

/** @type {Scenario[]} */
export const SCENARIOS = [
    {
        name: 'default-layout',
        description: 'default layout: header, options bar, tools, right panel, status bar'
    },
    {
        name: 'main-menu-submenu',
        description: 'header main menu with the Image submenu expanded',
        async run(page) {
            await page.click(await find(page, '.designer-header .menu-button'));
            await page.settle();
            await page.move(await find(page, '.context-menu .menu-label', 'Изображение'), 6);
        }
    },
    {
        name: 'tool-group-menu',
        description: 'right click on the brush group: menu of hidden tools',
        async run(page) {
            await page.click(await point(page, 'toolGroup("brush")'), 'right');
        }
    },
    {
        name: 'brush-window',
        description: 'Brush popover on the options bar',
        async run(page) {
            await setTool(page, 'brush');
            await page.click(await find(page, '.popover-host button[title="Кисть"]'));
        }
    },
    {
        name: 'brush-ring-400',
        description: 'brush ring at 400 % over a painted stroke',
        async run(page) {
            await setTool(page, 'brush');
            await page.drag(await doc(page, 380, 200), await doc(page, 560, 330), 24);
            await page.settle();
            await zoomAt(page, 4, 470, 265);
            await page.move(await doc(page, 476, 262), 4);
        }
    },
    {
        name: 'crop-800',
        description: 'crop frame corner at 800 %',
        run: cropFrame
    },
    {
        name: 'crop-800-dpr150',
        description:
            'the same crop frame at 150 % density: a fractional DPR is where lines get blurry',
        deviceScaleFactor: 1.5,
        run: cropFrame
    },
    {
        name: 'assistants-rotated',
        description:
            'ruler, ellipse and two vanishing points with a perspective grid; brush strokes are snapped to the ruler and the ellipse, view rotated by 30°',
        settings: { designer: { perspectiveGrid: true } },
        async run(page) {
            await setTool(page, 'assistant');
            await page.drag(await doc(page, 100, 100), await doc(page, 700, 100));
            await page.evaluate(`window.__visual.setToolOption('assistantKind', 'ellipse')`);
            await page.drag(await doc(page, 420, 360), await doc(page, 580, 360));
            await page.evaluate(`window.__visual.setToolOption('assistantKind', 'perspective')`);
            await page.click(await doc(page, 40, 250));
            await page.click(await doc(page, 800, 250));
            await page.settle();

            await setTool(page, 'brush');
            await page.move(await doc(page, 150, 101));
            await page.down();
            await page.move(await doc(page, 300, 104), 8);
            await page.move(await doc(page, 620, 90), 16);
            await page.up();
            await page.move(await doc(page, 578, 372));
            await page.down();
            await page.move(await doc(page, 560, 420), 8);
            await page.move(await doc(page, 430, 430), 16);
            await page.up();
            await page.settle();

            await page.evaluate('window.__visual.rotate(30)');
            await page.settle();
        }
    },
    {
        name: 'marching-ants',
        description: 'rectangular selection, the marching ants stand still',
        async run(page) {
            await setTool(page, 'select-rectangle');
            await page.drag(await doc(page, 120, 80), await doc(page, 520, 380));
        }
    },
    {
        name: 'blend-mode-menu',
        description: 'layer blend mode list: icons by group and dividers between sections',
        clip: '.context-menu',
        async run(page) {
            await page.click(await find(page, '.active-layer-controls .menu-select'));
            await page.settle();
        }
    },
    {
        name: 'compare-overlay',
        description:
            'comparison with the original in overlay mode: a large mode switch with a backing under the selected one',
        clip: '.compare-header',
        async run(page) {
            await page.click(await find(page, '.designer-header button[title^="Сравнить"]'));
            await page.settle();
            await page.click(await find(page, '.compare-header [role="radio"]', 'Наложение'));
            await page.settle();
        }
    },
    {
        name: 'exit-confirm',
        description:
            'exit dialog with unsaved changes: icon and title in the header, a close cross instead of Cancel, Save as the primary button on the right',
        clip: '.modal',
        async run(page) {
            await setTool(page, 'brush');
            await page.drag(await doc(page, 380, 200), await doc(page, 560, 330), 12);
            await page.settle();
            await page.click(await find(page, '.designer-header button[title^="Выйти"]'));
            await page.settle();
        }
    },
    {
        name: 'properties-hue-saturation',
        description:
            'new Hue/Saturation layer from the menu: Properties tab with range circles, color scales and Before/After strips',
        clip: '.right-panel',
        async run(page) {
            await page.click(await find(page, '.designer-header .menu-button'));
            await page.settle();
            await page.move(await find(page, '.context-menu .menu-label', 'Слои'), 6);
            await page.settle();
            await page.move(
                await find(page, '.context-menu .menu-label', 'Новый корректирующий слой'),
                6
            );
            await page.settle();
            await page.click(
                await find(page, '.context-menu .menu-label', 'Цветовой тон и насыщенность')
            );
            await page.settle();
            await page.click(await find(page, '.correction-properties button[title="Красные"]'));
        }
    },
    {
        name: 'properties-hue-saturation-pick',
        description:
            'the Hue/Saturation eyedropper with All selected: clicking the yellow circle switches to Yellows and sets their bounds around its hue',
        clip: '.right-panel',
        async run(page) {
            await page.click(await find(page, '.designer-header .menu-button'));
            await page.settle();
            await page.move(await find(page, '.context-menu .menu-label', 'Слои'), 6);
            await page.settle();
            await page.move(
                await find(page, '.context-menu .menu-label', 'Новый корректирующий слой'),
                6
            );
            await page.settle();
            await page.click(
                await find(page, '.context-menu .menu-label', 'Цветовой тон и насыщенность')
            );
            await page.settle();
            await page.click(
                await find(
                    page,
                    '.correction-properties button[title="Выбрать цвет на изображении"]'
                )
            );
            await page.settle();
            await page.click(await doc(page, 300, 300));
            await page.settle();
        }
    },
    {
        name: 'right-panel-groups',
        description: 'right panel with three tab groups',
        clip: '.right-panel',
        settings: {
            designer: {
                rightPanelLayout: [
                    { tabs: ['layers', 'properties'], active: 'layers', flex: 1.2 },
                    { tabs: ['history', 'paths'], active: 'history', flex: 0.8 },
                    {
                        tabs: ['navigator', 'histogram', 'color', 'correction'],
                        active: 'navigator',
                        flex: 1
                    }
                ]
            }
        }
    }
];
