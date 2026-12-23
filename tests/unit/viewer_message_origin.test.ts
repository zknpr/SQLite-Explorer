import './vscode_mock_setup';

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import esbuild from 'esbuild';
import { chromium, type Browser, type Frame, type Page } from 'playwright-core';

const root = path.resolve(__dirname, '../..');
const browserPath = [
    process.env.SQLITE_EXPLORER_CHROMIUM_PATH,
    chromium.executablePath(),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    process.env.PROGRAMFILES && path.join(process.env.PROGRAMFILES, 'Google/Chrome/Application/chrome.exe')
].find(candidate => candidate && existsSync(candidate));

/**
 * The frame VS Code (desktop and web) puts around a webview's page: it writes
 * the page into an empty document of its own origin, replaces the page's
 * `parent`, and hands on what the extension sends with postMessage.
 */
const shell = `<!DOCTYPE html><body><script>
    const frame = document.createElement('iframe');
    frame.setAttribute('sandbox', 'allow-same-origin allow-pointer-lock allow-scripts allow-downloads allow-forms');
    frame.src = './fake.html';
    document.body.appendChild(frame);
    frame.contentWindow.addEventListener('DOMContentLoaded', event => setTimeout(async () => {
        const page = await (await fetch('./page')).text();
        event.target.open(); event.target.write(page); event.target.close();
    }));
    window.fromExtension = message => frame.contentWindow.postMessage(message, window.origin);
</script></body>`;

describe('messages to the viewer page', {
    skip: browserPath ? false : 'Install Chromium or set SQLITE_EXPLORER_CHROMIUM_PATH for real DOM regressions'
}, () => {
    let browser: Browser;
    let page: Page;
    let viewer: Frame, host: Frame, other: Frame;

    before(async () => {
        const bundle = await esbuild.build({
            stdin: {
                contents: `
                    window.sent = [];
                    window.acquireVsCodeApi = () => ({ getState() {}, setState() {}, postMessage: message => window.sent.push(message) });
                    window.parent = window;
                    const { initRpc, backendApi } = require('./core/ui/modules/rpc.js');
                    initRpc();
                    window.backendApi = backendApi;
                `,
                resolveDir: root
            },
            bundle: true, format: 'iife', platform: 'browser', write: false
        });
        browser = await chromium.launch({ executablePath: browserPath, headless: true });
        page = await browser.newPage();
        const pages: Record<string, string> = {
            'https://editor.test/': '<iframe src="https://webview.test/index.html"></iframe><iframe src="https://other.test/"></iframe>',
            'https://webview.test/index.html': shell,
            'https://webview.test/fake.html': '<!DOCTYPE html><body></body>',
            'https://webview.test/page': `<!DOCTYPE html><body><script>${bundle.outputFiles[0].text.replaceAll('</script', '<\\/script')}</script></body>`,
            'https://other.test/': '<!DOCTYPE html><body></body>'
        };
        await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: pages[route.request().url()] ?? '' }));
        await page.goto('https://editor.test/');
        const frame = (url: string) => page.frames().find(candidate => candidate.url().startsWith(url))!;
        host = frame('https://webview.test/index.html');
        other = frame('https://other.test/');
        viewer = host.childFrames()[0];
        await viewer.waitForFunction(() => 'backendApi' in window);
    });

    after(async () => { await browser?.close(); });

    /** Posts from the page of another origin, and then waits until the viewer has had the message. */
    async function postFromOther(message: unknown) {
        const had = viewer.evaluate(() => new Promise<void>(resolve => {
            window.addEventListener('message', () => resolve(), { once: true });
        }));
        await other.evaluate(message => window.parent.frames[0].frames[0].postMessage(message, '*'), message);
        await had;
    }
    const fromExtension = (message: unknown) => host.evaluate(message => (window as any).fromExtension(message), message);
    const colorScheme = () => viewer.evaluate(() => document.documentElement.style.colorScheme);
    const invoke = (correlationId: string, scheme: string) => ({
        kind: 'invoke', correlationId, methodName: 'updateColorScheme', parameters: [scheme]
    });
    const answered = (id: string) => viewer.waitForFunction(
        id => (window as any).sent.some((message: any) => message.kind === 'result' && message.correlationId === id), id
    );

    it('runs a method for the extension, and none for a page of another origin', async () => {
        await fromExtension(invoke('extension_1', 'light'));
        await answered('extension_1');
        assert.equal(await colorScheme(), 'light');
        await postFromOther(invoke('other_1', 'dark'));
        assert.equal(await colorScheme(), 'light');
        await fromExtension(invoke('extension_2', 'dark'));
        await answered('extension_2');
        assert.equal(await colorScheme(), 'dark');
        assert.deepEqual(
            await viewer.evaluate(() => (window as any).sent.map((message: any) => message.correlationId)),
            ['extension_1', 'extension_2']
        );
    });

    it('takes the answer to a call from the extension, and none from a page of another origin', async () => {
        await viewer.evaluate(() => {
            (window as any).answer = undefined;
            (window as any).backendApi.ping().then((answer: unknown) => { (window as any).answer = answer; });
        });
        const messageId = await (await viewer.waitForFunction(
            () => (window as any).sent.find((message: any) => message.content?.targetMethod === 'ping')?.content.messageId
        )).jsonValue();
        const answer = (data: string) => ({ channel: 'rpc', content: { kind: 'response', messageId, success: true, data } });
        await postFromOther(answer('other'));
        assert.equal(await viewer.evaluate(() => (window as any).answer), undefined);
        await fromExtension(answer('extension'));
        await viewer.waitForFunction(() => (window as any).answer !== undefined);
        assert.equal(await viewer.evaluate(() => (window as any).answer), 'extension');
    });
});
