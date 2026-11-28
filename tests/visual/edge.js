import { spawn, execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

/**
 * Search order: `RINVA_EDGE`, registry App Paths, then the usual install directories.
 *
 * @returns {string | null}
 */
export function findEdge() {
    const override = process.env.RINVA_EDGE;
    if (override) return existsSync(override) ? override : null;

    for (const hive of ['HKLM', 'HKCU']) {
        try {
            const output = execFileSync(
                'reg',
                [
                    'query',
                    `${hive}\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\msedge.exe`,
                    '/ve'
                ],
                { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }
            );
            const match = /REG_(?:EXPAND_)?SZ\s+(.+\.exe)/i.exec(output);
            if (match && existsSync(match[1].trim())) return match[1].trim();
        } catch {}
    }

    const roots = [
        process.env['ProgramFiles(x86)'],
        process.env.ProgramFiles,
        process.env.LOCALAPPDATA
    ];
    for (const root of roots) {
        if (!root) continue;
        const candidate = join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe');
        if (existsSync(candidate)) return candidate;
    }
    return null;
}

/** CDP client over flat sessions (`flatten: true`): tab commands carry its `sessionId`. */
export class Connection {
    /** @param {WebSocket} socket */
    constructor(socket) {
        this.socket = socket;
        this.nextId = 1;
        /** @type {Map<number, { resolve: (value: any) => void, reject: (error: Error) => void }>} */
        this.pending = new Map();
        /** @type {Set<(message: any) => void>} */
        this.listeners = new Set();
        socket.addEventListener('message', (event) => {
            const message = JSON.parse(String(event.data));
            if (message.id !== undefined) {
                const waiter = this.pending.get(message.id);
                this.pending.delete(message.id);
                if (message.error) waiter?.reject(new Error(`${message.error.message}`));
                else waiter?.resolve(message.result);
                return;
            }
            for (const listener of this.listeners) listener(message);
        });
    }

    /**
     * @param {string} method
     * @param {object} [params]
     * @param {string} [sessionId]
     * @returns {Promise<any>}
     */
    send(method, params = {}, sessionId) {
        const id = this.nextId++;
        this.socket.send(JSON.stringify({ id, method, params, sessionId }));
        return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
    }
}

/** @typedef {{ x: number, y: number }} Point */

export class Page {
    /**
     * @param {Connection} connection
     * @param {string} sessionId
     * @param {string} targetId
     */
    constructor(connection, sessionId, targetId) {
        this.connection = connection;
        this.sessionId = sessionId;
        this.targetId = targetId;
        /** @type {string[]} */
        this.errors = [];
        /** @type {Set<string>} */
        this.unmocked = new Set();
        this.mouse = { x: 0, y: 0, buttons: 0 };
        connection.listeners.add((message) => {
            if (message.sessionId !== sessionId) return;
            if (message.method === 'Runtime.exceptionThrown') {
                const details = message.params.exceptionDetails;
                this.errors.push(details.exception?.description ?? details.text);
            } else if (message.method === 'Runtime.consoleAPICalled') {
                const text = message.params.args
                    .map((/** @type {any} */ arg) => arg.value ?? arg.description ?? '')
                    .join(' ');
                const unmocked = /^\[visual\] unmocked command: (.+)$/.exec(text);
                if (unmocked) this.unmocked.add(unmocked[1]);
                else if (message.params.type === 'error') this.errors.push(text);
            }
        });
    }

    /**
     * @param {string} method
     * @param {object} [params]
     */
    send(method, params) {
        return this.connection.send(method, params, this.sessionId);
    }

    /**
     * @param {string} expression
     * @returns {Promise<any>}
     */
    async evaluate(expression) {
        const result = await this.send('Runtime.evaluate', {
            expression,
            awaitPromise: true,
            returnByValue: true
        });
        if (result.exceptionDetails) {
            const details = result.exceptionDetails;
            throw new Error(details.exception?.description ?? details.text);
        }
        return result.result.value;
    }

    /**
     * @param {string} expression
     * @param {number} [timeout]
     */
    async waitFor(expression, timeout = 15000) {
        const deadline = Date.now() + timeout;
        while (Date.now() < deadline) {
            if (await this.evaluate(expression).catch(() => false)) return;
            await delay(50);
        }
        throw new Error(`timed out waiting for ${expression}`);
    }

    async settle() {
        await this.evaluate(`(async () => {
            await document.fonts.ready;
            for (let i = 0; i < 3; i++) await new Promise((r) => requestAnimationFrame(r));
            await new Promise((r) => setTimeout(r, 150));
            for (let i = 0; i < 2; i++) await new Promise((r) => requestAnimationFrame(r));
        })()`);
    }

    /**
     * @param {'mouseMoved' | 'mousePressed' | 'mouseReleased'} type
     * @param {'none' | 'left' | 'right'} button
     */
    async #mouseEvent(type, button = 'none') {
        await this.send('Input.dispatchMouseEvent', {
            type,
            x: this.mouse.x,
            y: this.mouse.y,
            button,
            buttons: this.mouse.buttons,
            clickCount: type === 'mouseMoved' ? 0 : 1,
            pointerType: 'mouse'
        });
    }

    /**
     * @param {Point} to
     * @param {number} [steps]
     */
    async move(to, steps = 1) {
        const from = { x: this.mouse.x, y: this.mouse.y };
        for (let i = 1; i <= steps; i++) {
            this.mouse.x = from.x + ((to.x - from.x) * i) / steps;
            this.mouse.y = from.y + ((to.y - from.y) * i) / steps;
            await this.#mouseEvent('mouseMoved', this.mouse.buttons ? 'left' : 'none');
        }
    }

    /** @param {'left' | 'right'} [button] */
    async down(button = 'left') {
        this.mouse.buttons = button === 'left' ? 1 : 2;
        await this.#mouseEvent('mousePressed', button);
    }

    /** @param {'left' | 'right'} [button] */
    async up(button = 'left') {
        this.mouse.buttons = 0;
        await this.#mouseEvent('mouseReleased', button);
    }

    /**
     * @param {Point} at
     * @param {'left' | 'right'} [button]
     */
    async click(at, button = 'left') {
        await this.move(at);
        await this.down(button);
        await this.up(button);
    }

    /**
     * @param {Point} from
     * @param {Point} to
     * @param {number} [steps]
     */
    async drag(from, to, steps = 12) {
        await this.move(from);
        await this.down();
        await this.move(to, steps);
        await this.up();
    }

    async close() {
        await this.connection.send('Target.closeTarget', { targetId: this.targetId });
    }
}

/**
 * A separate temporary profile leaves the user's windows alone, and the browser picks the
 * debugging port itself, so a busy 9222 does not matter.
 *
 * @param {string} executable
 */
export async function launchEdge(executable) {
    const profile = mkdtempSync(join(tmpdir(), 'rinva-visual-'));
    const child = spawn(
        executable,
        [
            '--headless=new',
            '--remote-debugging-port=0',
            `--user-data-dir=${profile}`,
            '--no-first-run',
            '--no-default-browser-check',
            '--disable-extensions',
            '--disable-sync',
            '--disable-background-networking',
            '--disable-component-update',
            '--force-color-profile=srgb',
            '--mute-audio',
            'about:blank'
        ],
        { stdio: 'ignore' }
    );

    const portFile = join(profile, 'DevToolsActivePort');
    const deadline = Date.now() + 20000;
    while (!existsSync(portFile) || readFileSync(portFile, 'utf-8').split('\n').length < 2) {
        if (Date.now() > deadline || child.exitCode !== null) {
            child.kill();
            throw new Error('Edge did not open a debugging port');
        }
        await delay(50);
    }
    const [port, path] = readFileSync(portFile, 'utf-8').trim().split('\n');
    const socket = new WebSocket(`ws://127.0.0.1:${port.trim()}${path.trim()}`);
    await new Promise((resolve, reject) => {
        socket.addEventListener('open', resolve, { once: true });
        socket.addEventListener('error', reject, { once: true });
    });
    const connection = new Connection(socket);

    return {
        /**
         * @param {{ width: number, height: number, deviceScaleFactor: number }} viewport
         */
        async newPage(viewport) {
            const { targetId } = await connection.send('Target.createTarget', {
                url: 'about:blank'
            });
            const { sessionId } = await connection.send('Target.attachToTarget', {
                targetId,
                flatten: true
            });
            const page = new Page(connection, sessionId, targetId);
            await page.send('Runtime.enable');
            await page.send('Page.enable');
            await page.send('Emulation.setDeviceMetricsOverride', { ...viewport, mobile: false });
            await page.send('Emulation.setFocusEmulationEnabled', { enabled: true });
            await page.send('Emulation.setLocaleOverride', { locale: 'ru-RU' });
            await page.send('Emulation.setTimezoneOverride', { timezoneId: 'Europe/Moscow' });
            await page.send('Emulation.setEmulatedMedia', {
                media: 'screen',
                features: [
                    { name: 'prefers-reduced-motion', value: 'reduce' },
                    { name: 'prefers-color-scheme', value: 'dark' }
                ]
            });
            return page;
        },

        async close() {
            socket.close();
            child.kill();
            await new Promise((resolve) => {
                if (child.exitCode !== null) resolve(null);
                else child.once('exit', resolve);
            });
            for (let attempt = 0; attempt < 10; attempt++) {
                try {
                    rmSync(profile, { recursive: true, force: true });
                    return;
                } catch {
                    await delay(200);
                }
            }
        }
    };
}
