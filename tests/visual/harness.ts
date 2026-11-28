import './mocks';
import '../../src/app.css';
import { mount } from 'svelte';
import { initI18n, setLocale } from '#lib/i18n/index.js';
import { settingsStore } from '#lib/stores/settings.svelte.js';
import { designerStore } from '#lib/stores/designer.svelte.js';
import { TOOL_GROUPS } from '#lib/components/designer/toolDefs.js';
import type { ToolOptions, ToolType } from '#lib/types/designer.js';
import { FIXTURE_HEIGHT, FIXTURE_WIDTH, fixtureDataUrl } from './fixture';
import Harness from './Harness.svelte';

interface Point {
    x: number;
    y: number;
}

/**
 * The store sets only what is not under test; the captured parts (menus, windows, overlays)
 * are triggered with real mouse input.
 */
interface VisualHooks {
    ready(): boolean;
    setTool(tool: ToolType): void;
    setToolOption<K extends keyof ToolOptions>(key: K, value: ToolOptions[K]): void;
    /** Zoom with the document point at the canvas window center. */
    zoomAt(zoom: number, x: number, y: number): void;
    /** Rotates the view in degrees; `docPoint` is wrong afterwards, so scenarios call it last. */
    rotate(degrees: number): void;
    /** Center of the first visible element; `text` must match the label exactly. */
    find(selector: string, text?: string): Point | null;
    docPoint(x: number, y: number): Point | null;
    toolGroup(tool: ToolType): Point | null;
}

declare global {
    interface Window {
        __visual?: VisualHooks;
    }
}

function centerOf(element: Element): Point | null {
    const rect = element.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return null;
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
}

const hooks: VisualHooks = {
    ready() {
        const canvas = document.querySelector<HTMLCanvasElement>('.main-canvas');
        return designerStore.state.layers.length > 0 && (canvas?.width ?? 0) > 0;
    },
    setTool(tool) {
        designerStore.setTool(tool);
    },
    setToolOption(key, value) {
        designerStore.setToolOption(key, value);
    },
    zoomAt(zoom, x, y) {
        designerStore.setZoom(zoom);
        designerStore.setPan(-x, -y);
    },
    rotate(degrees) {
        designerStore.setRotation(degrees);
    },
    find(selector, text) {
        for (const element of document.querySelectorAll(selector)) {
            if (text !== undefined && element.textContent?.trim() !== text) continue;
            const center = centerOf(element);
            if (center) return center;
        }
        return null;
    },
    docPoint(x, y) {
        const canvas = document.querySelector<HTMLCanvasElement>('.main-canvas');
        if (!canvas || canvas.width === 0) return null;
        const rect = canvas.getBoundingClientRect();
        return {
            x: rect.left + (x * rect.width) / canvas.width,
            y: rect.top + (y * rect.height) / canvas.height
        };
    },
    toolGroup(tool) {
        const groups = TOOL_GROUPS.filter((group) => group !== 'separator');
        const index = groups.findIndex((group) => group.includes(tool));
        const wrapper = document.querySelectorAll('.tool-group-wrapper')[index];
        return wrapper ? centerOf(wrapper) : null;
    }
};

async function start() {
    await initI18n('ru');
    await settingsStore.load();
    await setLocale(settingsStore.state.appearance.language);

    const target = document.getElementById('app');
    if (!target) throw new Error('#app is missing');
    mount(Harness, {
        target,
        props: { image: fixtureDataUrl(), width: FIXTURE_WIDTH, height: FIXTURE_HEIGHT }
    });
    window.__visual = hooks;
}

void start();
