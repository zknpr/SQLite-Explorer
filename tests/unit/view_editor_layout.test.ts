import './vscode_mock_setup';

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import esbuild from 'esbuild';
import { chromium, type BrowserContext, type Page } from 'playwright-core';

// How the view editor lays out a stored definition, in the real viewer bundle:
// line layout needs a real browser.

const root = path.resolve(__dirname, '../..');
const browserPath = [
    process.env.SQLITE_EXPLORER_CHROMIUM_PATH,
    chromium.executablePath(),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    process.env.PROGRAMFILES && path.join(process.env.PROGRAMFILES, 'Google/Chrome/Application/chrome.exe')
].find(candidate => candidate && existsSync(candidate));

declare global {
    interface Window {
        __viewHarness: { openEditViewModal(view: string): Promise<void> };
    }
}

type EditorMetrics = {
    value: string;
    /** Height of the sideways scrollbar, 0 when there is none. */
    sidewaysScrollbar: number;
    scrollHeight: number;
    clientHeight: number;
    scrollWidth: number;
    clientWidth: number;
};

describe('view editor layout', {
    skip: browserPath ? false : 'Install Chromium or set SQLITE_EXPLORER_CHROMIUM_PATH for real DOM regressions'
}, () => {
    let context: BrowserContext;
    let profile: string;
    let html: string;
    const errors: Error[] = [];

    before(async () => {
        const bundle = await esbuild.build({
            stdin: {
                contents: `
                    import './core/ui/viewer.js';
                    import { openEditViewModal } from './core/ui/modules/views.js';
                    window.__viewHarness = { openEditViewModal };
                `,
                resolveDir: root
            },
            bundle: true,
            format: 'iife',
            platform: 'browser',
            write: false
        });
        html = readFileSync(path.join(root, 'core/ui/viewer.template.html'), 'utf8')
            .replace('<!--HEAD-->', '<meta id="vscode-env" data-sidebar-left="220" data-default-page-size="5000" data-cell-edit-behavior="inline">')
            .replace('<!--STYLES-->', () => readFileSync(path.join(root, 'core/ui/viewer.css'), 'utf8'))
            .replace('<!--SCRIPTS-->', () => bundle.outputFiles[0].text);
        // Under the ignored .tmp, so a crashed run leaves nothing untracked.
        mkdirSync(path.join(root, '.tmp'), { recursive: true });
        profile = mkdtempSync(path.join(root, '.tmp', 'ui-view-editor-test-'));
        context = await chromium.launchPersistentContext(profile, {
            executablePath: browserPath,
            headless: true,
            viewport: { width: 1280, height: 720 },
            acceptDownloads: false,
            // Scrollbars are part of what this suite checks.
            ignoreDefaultArgs: ['--hide-scrollbars']
        });
        await context.route('**/*', route => route.fulfill({ contentType: 'text/html', body: html }));
    });

    after(async () => {
        await context?.close();
        if (profile) rmSync(profile, { recursive: true, force: true });
        assert.deepEqual(errors, [], 'the real viewer must run without browser errors');
    });

    /** Open the Edit View dialog on a view whose stored body is `selectSql`. */
    async function openViewEditor(selectSql: string): Promise<{ page: Page; metrics: EditorMetrics }> {
        const page = await context.newPage();
        page.on('pageerror', error => errors.push(error));
        const install = (body: string) => {
            Object.assign(window, {
                acquireVsCodeApi: () => ({
                    getState: () => undefined,
                    setState() {},
                    postMessage(message: { channel?: string; content?: { kind: string; messageId: string; targetMethod: string } }) {
                        if (message.channel !== 'rpc' || message.content?.kind !== 'invoke') return;
                        const { messageId, targetMethod } = message.content;
                        let data: unknown;
                        if (targetMethod === 'initialize') {
                            data = { connected: true, readOnly: false, connectionGeneration: 1, cellEditBehavior: 'inline' };
                        } else if (targetMethod === 'ping') data = true;
                        else if (targetMethod === 'fetchSchema') {
                            data = { tables: [{ identifier: 'ledger' }], views: [{ identifier: 'totals' }], indexes: [], hasTriggers: false };
                        } else if (targetMethod === 'getViewDefinition') {
                            data = { identifier: 'totals', sql: `CREATE VIEW totals AS ${body}`, selectSql: body, triggers: [] };
                        } else if (targetMethod === 'saveSidebarState') data = undefined;
                        else if (targetMethod === 'validateViewDefinition') data = true;
                        else if (targetMethod === 'editView') {
                            (window as unknown as { __editView?: unknown[] }).__editView =
                                (message.content as unknown as { payload: unknown[] }).payload;
                            data = { success: true };
                        } else throw new Error(`Unexpected viewer RPC: ${targetMethod}`);
                        queueMicrotask(() => window.dispatchEvent(new MessageEvent('message', {
                            origin: window.origin,
                            data: { channel: 'rpc', content: { kind: 'response', messageId, success: true, data } }
                        })));
                    }
                })
            });
        };
        await page.addInitScript({ content: `
            globalThis.__name = value => value;
            (${install.toString()})(${JSON.stringify(selectSql)});
        ` });
        await page.goto('https://sqlite-explorer.test/viewer');
        await page.waitForFunction(() => typeof window.__viewHarness?.openEditViewModal === 'function');
        await page.evaluate(() => window.__viewHarness.openEditViewModal('totals'));
        await page.waitForFunction(() => !document.getElementById('viewModal')?.classList.contains('hidden'));
        const metrics = await page.locator('#viewSelectSql').evaluate((editor: HTMLTextAreaElement) => ({
            value: editor.value,
            sidewaysScrollbar: editor.offsetHeight - editor.clientHeight
                - parseFloat(getComputedStyle(editor).borderTopWidth)
                - parseFloat(getComputedStyle(editor).borderBottomWidth),
            scrollHeight: editor.scrollHeight,
            clientHeight: editor.clientHeight,
            scrollWidth: editor.scrollWidth,
            clientWidth: editor.clientWidth
        }));
        return { page, metrics };
    }

    /** The comments the layer under the editor tints, with the rows each starts and ends on. */
    async function readTintedComments(page: Page) {
        return page.locator('#viewSelectSqlBackdrop').evaluate((layer: HTMLElement) =>
            [...layer.querySelectorAll('.view-sql-comment')].map(comment => {
                const rects = [...comment.getClientRects()];
                return { text: comment.textContent, firstTop: rects[0].top, lastTop: rects[rects.length - 1].top };
            }));
    }

    it('wraps a long line and tints the comment text of every row it covers', async () => {
        const clause = 'WHERE amount > 5';
        const hidden = await openViewEditor(`SELECT amount FROM ledger -- note${' '.repeat(200)}${clause}`);
        // Control: the same clause after the same spaces, outside a comment.
        const active = await openViewEditor(`SELECT amount FROM ledger${' '.repeat(200)}${clause}`);
        try {
            for (const { metrics } of [hidden, active]) {
                assert.equal(metrics.scrollWidth, metrics.clientWidth, 'no line scrolls sideways');
                assert.equal(metrics.sidewaysScrollbar, 0);
            }
            const [comment, ...others] = await readTintedComments(hidden.page);
            assert.deepEqual(others, []);
            assert.equal(comment.text, `-- note${' '.repeat(200)}${clause}`);
            assert.ok(comment.lastTop > comment.firstTop, 'the clause sits on a row of its own, tinted as comment');
            assert.deepEqual(await readTintedComments(active.page), []);
            assert.equal(hidden.metrics.value, `SELECT amount FROM ledger -- note${' '.repeat(200)}${clause}`);
        } finally {
            await hidden.page.close();
            await active.page.close();
        }
    });

    /**
     * The number of pixels of the editor's inside that differ between the
     * editor's own text and the layer's text drawn in its place, and the number
     * that hold text: the layer's tint sits under the text the editor draws
     * only when both lay it out alike.
     */
    async function compareLayerWithEditor(page: Page) {
        const box = await page.locator('#viewSelectSql').evaluate((editor: HTMLTextAreaElement) => {
            const rect = editor.getBoundingClientRect();
            return { x: rect.x + editor.clientLeft, y: rect.y + editor.clientTop, width: editor.clientWidth, height: editor.clientHeight };
        });
        const shoot = async (layerText: boolean) => {
            await page.evaluate(layerText => {
                const editor = document.getElementById('viewSelectSql') as HTMLTextAreaElement;
                const layer = document.getElementById('viewSelectSqlBackdrop')!;
                editor.style.color = '';
                const color = getComputedStyle(editor).color;
                editor.style.caretColor = 'transparent';
                editor.style.color = layerText ? 'transparent' : '';
                layer.style.color = layerText ? color : '';
            }, layerText);
            return (await page.screenshot({ clip: box })).toString('base64');
        };
        const editorShot = await shoot(false);
        const layerShot = await shoot(true);
        await page.evaluate(() => {
            (document.getElementById('viewSelectSql') as HTMLTextAreaElement).style.color = '';
            document.getElementById('viewSelectSqlBackdrop')!.style.color = '';
        });
        return page.evaluate(async ({ editorShot, layerShot }) => {
            const read = async (data: string) => {
                const image = new Image();
                image.src = `data:image/png;base64,${data}`;
                await image.decode();
                const canvas = document.createElement('canvas');
                canvas.width = image.width;
                canvas.height = image.height;
                const context = canvas.getContext('2d')!;
                context.drawImage(image, 0, 0);
                return { data: context.getImageData(0, 0, canvas.width, canvas.height).data, width: canvas.width };
            };
            const [{ data: a, width }, { data: b }] = [await read(editorShot), await read(layerShot)];
            // Each picture as the mean brightness of every pixel and its eight
            // neighbours: the two draw some glyphs at positions that differ by
            // part of a pixel, which changes single pixels but not the means;
            // text a pixel or more out of place changes the means around it.
            const height = a.length / 4 / width;
            const blurred = (data: Uint8ClampedArray) => {
                const out = new Float32Array(width * height);
                for (let y = 0; y < height; y++) {
                    for (let x = 0; x < width; x++) {
                        let sum = 0;
                        let count = 0;
                        for (let dy = -1; dy <= 1; dy++) {
                            for (let dx = -1; dx <= 1; dx++) {
                                if (x + dx < 0 || x + dx >= width || y + dy < 0 || y + dy >= height) continue;
                                const offset = ((y + dy) * width + x + dx) * 4;
                                sum += (data[offset] + data[offset + 1] + data[offset + 2]) / 3;
                                count++;
                            }
                        }
                        out[y * width + x] = sum / count;
                    }
                }
                return out;
            };
            const [meanA, meanB] = [blurred(a), blurred(b)];
            let differing = 0;
            const colors = new Map<string, number>();
            for (let offset = 0; offset < a.length; offset += 4) {
                const key = `${a[offset]},${a[offset + 1]},${a[offset + 2]}`;
                colors.set(key, (colors.get(key) ?? 0) + 1);
                if (Math.abs(meanA[offset / 4] - meanB[offset / 4]) > 16) differing++;
            }
            // Pixels of neither the background nor the tint: the text.
            const background = [...colors.values()].sort((x, y) => y - x).slice(0, 2).reduce((sum, count) => sum + count, 0);
            return { differing, text: a.length / 4 - background };
        }, { editorShot, layerShot });
    }

    it('lays out the comment layer as the editor lays out its text', async () => {
        const bodies = [
            `SELECT amount FROM ledger -- note${' '.repeat(200)}WHERE amount > 5`,
            Array(40).fill(`SELECT amount, 'a -- b' AS c /* x ${'y '.repeat(30)}*/ FROM ledger -- ${'note '.repeat(25)}end`).join('\n'),
            `SELECT [x -- y], "p /* q", \`r -- s\` -- ${'w'.repeat(500)}\n\tFROM ledger /* open\n${'z '.repeat(300)}`,
            `SELECT 'caf\u00e9 \u65e5\u672c\u8a9e' AS t -- \u00fcber ${'\u00e9t\u00e9 '.repeat(60)}\nFROM ledger`,
            // Right-to-left letters drawn out of their order, the tint with them.
            Array(12).fill('SELECT amount /* \u05d0\u05d1 */ \u05d2 FROM ledger WHERE amount > 5 -- \u05d3 \u0627').join('\n')
        ];
        for (const body of bodies) {
            const { page } = await openViewEditor(body);
            try {
                assert.ok((await readTintedComments(page)).length > 0);
                for (const scroll of ['top', 'middle', 'bottom']) {
                    await page.locator('#viewSelectSql').evaluate((editor: HTMLTextAreaElement, scroll) => {
                        const room = editor.scrollHeight - editor.clientHeight;
                        editor.scrollTop = scroll === 'top' ? 0 : scroll === 'middle' ? Math.floor(room / 2) : room;
                    }, scroll);
                    // The layer follows the editor's scroll event.
                    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
                    const { differing, text } = await compareLayerWithEditor(page);
                    assert.ok(text > 500, `text is drawn (${scroll}): ${text}`);
                    assert.ok(differing <= text / 100, `layer and editor differ in ${differing} of ${text} text pixels (${scroll})`);
                }
                // Control: the comparison sees a layer two pixels to the side.
                await page.evaluate(() => { document.getElementById('viewSelectSqlBackdrop')!.style.transform = 'translateX(2px)'; });
                const shifted = await compareLayerWithEditor(page);
                await page.evaluate(() => { document.getElementById('viewSelectSqlBackdrop')!.style.transform = ''; });
                assert.ok(shifted.differing > shifted.text / 10, `a shifted layer differs in ${shifted.differing} of ${shifted.text} text pixels`);
            } finally {
                await page.close();
            }
        }
    });

    /** Caret and scroll of the editor. */
    async function readPosition(page: Page) {
        return page.locator('#viewSelectSql').evaluate((editor: HTMLTextAreaElement) => ({
            focused: document.activeElement === editor,
            selection: [editor.selectionStart, editor.selectionEnd],
            scrollLeft: editor.scrollLeft,
            scrollTop: editor.scrollTop
        }));
    }

    const atStart = { selection: [0, 0], scrollLeft: 0, scrollTop: 0 };

    it('opens a definition at the start of its text when the editor is reached by keyboard or label', async () => {
        const wide = Array(3).fill(`SELECT amount FROM ledger -- ${'note '.repeat(40)}end`).join('\n');
        const tall = Array(60).fill('SELECT amount FROM ledger -- note').join('\n');
        for (const body of [wide, tall]) {
            const { page } = await openViewEditor(body);
            try {
                await page.keyboard.press('Tab');
                assert.deepEqual(await readPosition(page), { focused: true, ...atStart });
                await page.locator('#viewModal .modal-close').focus();
                await page.locator('label[for="viewSelectSql"]').click();
                assert.deepEqual(await readPosition(page), { focused: true, ...atStart });

                // Opened again after the caret was left at the end.
                await page.locator('#viewSelectSql').evaluate((editor: HTMLTextAreaElement) => {
                    editor.setSelectionRange(editor.value.length, editor.value.length);
                    editor.scrollLeft = editor.scrollWidth;
                    editor.scrollTop = editor.scrollHeight;
                });
                await page.locator('#viewModal .modal-close').click();
                await page.evaluate(() => window.__viewHarness.openEditViewModal('totals'));
                await page.waitForFunction(() => !document.getElementById('viewModal')?.classList.contains('hidden'));
                assert.deepEqual(await readPosition(page), { focused: false, ...atStart });
                await page.keyboard.press('Tab');
                assert.deepEqual(await readPosition(page), { focused: true, ...atStart });
            } finally {
                await page.close();
            }
        }
    });

    it('opens a definition with its scroll at the top left before a key is pressed', async () => {
        const { page } = await openViewEditor(Array(60).fill('SELECT amount FROM ledger -- note').join('\n'));
        try {
            const { scrollLeft, scrollTop } = await readPosition(page);
            assert.deepEqual({ scrollLeft, scrollTop }, { scrollLeft: 0, scrollTop: 0 });
        } finally {
            await page.close();
        }
    });

    it('wraps every definition, and tints a comment typed into it', async () => {
        const oneLine = `SELECT ${Array.from({ length: 60 }, (_, index) => `amount AS a${index}`).join(', ')} FROM ledger`;
        const plain = await openViewEditor(oneLine);
        const commented = await openViewEditor(`${oneLine} -- note`);
        try {
            for (const { metrics } of [plain, commented]) {
                assert.equal(metrics.scrollWidth, metrics.clientWidth);
                assert.equal(metrics.sidewaysScrollbar, 0);
            }
            assert.deepEqual(await readTintedComments(plain.page), []);
            await plain.page.locator('#viewSelectSql').fill(`${oneLine} -- note`);
            assert.deepEqual((await readTintedComments(plain.page)).map(comment => comment.text), ['-- note']);
            await plain.page.locator('#viewSelectSql').fill(oneLine);
            assert.deepEqual(await readTintedComments(plain.page), []);
        } finally {
            await plain.page.close();
            await commented.page.close();
        }
    });

    it('shows the formatted views of the sample database without sideways scrolling', async () => {
        const sample = new DatabaseSync(path.join(root, 'website/public/samples/northwind.db'), { readOnly: true });
        const views = sample.prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'view' ORDER BY name").all() as { name: string; sql: string }[];
        sample.close();
        assert.ok(views.length > 0);
        const overflowing: string[] = [];
        for (const { name, sql } of views) {
            const body = sql.slice(sql.search(/\bAS\b/i) + 2).trim();
            // As stored, and with a line comment added.
            for (const shown of [body, `${body}\n-- note`]) {
                const { page, metrics } = await openViewEditor(shown);
                await page.close();
                if (metrics.scrollWidth > metrics.clientWidth) overflowing.push(shown === body ? name : `${name} (with a line comment)`);
            }
        }
        assert.deepEqual(overflowing, []);
    });

    const OPEN = '\u27E6';
    const CLOSE = '\u27E7';
    const out = (code: string) => `${OPEN}U+${code}${CLOSE}`;

    it('shows the bidirectional controls and direction marks of a definition written out', async () => {
        for (const [body, shown] of [
            ['SELECT amount\nFROM ledger /* \u202E note */\nWHERE amount > 5', `SELECT amount\nFROM ledger /* ${out('202E')} note */\nWHERE amount > 5`],
            ['SELECT amount FROM ledger -- \u2067note\u2069', `SELECT amount FROM ledger -- ${out('2067')}note${out('2069')}`],
            ['SELECT amount FROM ledger -- \u200Fnote \u200E \u061C \u070F', `SELECT amount FROM ledger -- ${out('200F')}note ${out('200E')} ${out('061C')} ${out('070F')}`],
            // A direction mark beside right-to-left letters is written out too, as VS Code's editor does.
            ["SELECT amount FROM ledger WHERE memo = '\u05e9\u05dc\u05d5\u05dd\u200f'", `SELECT amount FROM ledger WHERE memo = '\u05e9\u05dc\u05d5\u05dd${out('200F')}'`],
            // The bracket itself is written twice, so the text reads back as stored.
            [`SELECT 1 -- ${OPEN} ${OPEN}U+202E${CLOSE}`, `SELECT 1 -- ${OPEN}${OPEN} ${OPEN}${OPEN}U+202E${CLOSE}`]
        ]) {
            const { page, metrics } = await openViewEditor(body);
            try {
                assert.equal(metrics.value, shown, body);
            } finally {
                await page.close();
            }
        }
    });

    it('saves a definition unchanged with the controls it holds, as stored', async () => {
        const body = `SELECT amount FROM ledger -- \u202E\u2066 ${OPEN} ${OPEN}U+202E${CLOSE} ${OPEN}${OPEN} \u200F\u05d0 ${OPEN}u+202e${CLOSE}`;
        const { page } = await openViewEditor(body);
        try {
            await page.locator('#btnSaveView').click();
            await page.waitForFunction(() => (window as unknown as { __editView?: unknown[] }).__editView !== undefined);
            const payload = await page.evaluate(() => (window as unknown as { __editView: unknown[] }).__editView);
            assert.equal(payload[1], body);
        } finally {
            await page.close();
        }
    });

    it('writes out a control typed or pasted into the editor and keeps the caret after it', async () => {
        const { page } = await openViewEditor('SELECT amount FROM ledger -- note');
        try {
            const editor = page.locator('#viewSelectSql');
            await editor.focus();
            await editor.evaluate((element: HTMLTextAreaElement) => element.setSelectionRange(29, 29));
            await page.keyboard.insertText('\u202Ex');
            const state = await editor.evaluate((element: HTMLTextAreaElement) => ({ value: element.value, caret: element.selectionStart }));
            const shown = `SELECT amount FROM ledger -- ${out('202E')}xnote`;
            assert.deepEqual(state, { value: shown, caret: shown.indexOf('xnote') + 1 });
            // Ordinary typing goes on after it, and the saved text holds the control.
            await page.keyboard.type('y');
            assert.equal(await editor.inputValue(), `SELECT amount FROM ledger -- ${out('202E')}xynote`);
            await page.locator('#btnSaveView').click();
            await page.waitForFunction(() => (window as unknown as { __editView?: unknown[] }).__editView !== undefined);
            const payload = await page.evaluate(() => (window as unknown as { __editView: unknown[] }).__editView);
            assert.equal(payload[1], 'SELECT amount FROM ledger -- \u202Exynote');
        } finally {
            await page.close();
        }
    });

    it('shows ordinary definitions as stored, right-to-left text included', async () => {
        for (const body of [
            'SELECT amount, memo\nFROM ledger -- recent rows\nWHERE amount > 5',
            "SELECT amount FROM ledger WHERE memo = '\u05e9\u05dc\u05d5\u05dd' -- \u05d4\u05e2\u05e8\u05d4",
            "SELECT amount FROM ledger WHERE memo = '\u0645\u0631\u062d\u0628\u0627'",
            "SELECT amount FROM ledger WHERE memo = '\u05e9\u05b8\u05c1\u05dc\u05d5\u05b9\u05dd' AND [name] = 'x'"
        ]) {
            const { page, metrics } = await openViewEditor(body);
            try {
                assert.equal(metrics.value, body);
            } finally {
                await page.close();
            }
        }
    });

    it('keeps an ordinary definition as stored, within the editor', async () => {
        const body = 'SELECT amount, memo\nFROM ledger -- recent rows\nWHERE amount > 5';
        const { page, metrics } = await openViewEditor(body);
        try {
            assert.equal(metrics.value, body);
            assert.equal(metrics.scrollWidth, metrics.clientWidth);
            assert.equal(metrics.scrollHeight, metrics.clientHeight);
            assert.equal(metrics.sidewaysScrollbar, 0);
        } finally {
            await page.close();
        }
    });
});
