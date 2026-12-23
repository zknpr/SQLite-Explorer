import './vscode_mock_setup'; // Must be first

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import vm from 'node:vm';
import esbuild from 'esbuild';

/**
 * The demo page passes the viewer frame's requests on to the database worker:
 * the ones the viewer makes, and no other the worker answers. The page itself
 * opens and downloads the database.
 */

const PAGE = 'https://demo.test';

/** The page's hook as one render of it runs, without the website's own packages. */
async function hookSource(): Promise<string> {
    const rendered = await esbuild.build({
        entryPoints: [path.resolve('website/app/demo/useViewerSession.ts')],
        bundle: true, platform: 'browser', format: 'cjs', target: 'es2022', write: false,
        define: { 'process.env.NEXT_PUBLIC_SQLITE_VIEWER_BASE_PATH': '"/sqlite-viewer"' },
        plugins: [{
            name: 'one-render',
            setup(build) {
                build.onResolve({ filter: /^react$/ }, () => ({ path: 'react', namespace: 'one-render' }));
                build.onLoad({ filter: /.*/, namespace: 'one-render' }, () => ({
                    contents: `export const useState = value => [value, () => {}];
                        export const useRef = value => ({ current: value });
                        export const useCallback = callback => callback;
                        export const useEffect = effect => { effect(); };`
                }));
            }
        }]
    });
    return rendered.outputFiles[0].text;
}

async function openDemo() {
    const forwarded: string[] = [];
    const answers: Array<{ messageId: string; success: boolean; errorMessage?: string }> = [];
    let onViewerMessage: ((event: object) => void) | undefined;
    const viewer = { postMessage: (message: { content: typeof answers[number] }) => { answers.push(message.content); } };
    class DatabaseWorker {
        onmessage?: (event: object) => void;
        postMessage({ content }: { content: { messageId: string; targetMethod: string } }) {
            forwarded.push(content.targetMethod);
            queueMicrotask(() => this.onmessage?.({
                data: { channel: 'rpc', content: { kind: 'response', messageId: content.messageId, success: true, data: {} } }
            }));
        }
        terminate() {}
    }
    const exported: { exports: Record<string, () => Record<string, any>> } = { exports: {} };
    vm.runInThisContext(`(function (module, exports, window, Worker) { ${await hookSource()} })`)(exported, exported.exports, {
        location: { origin: PAGE },
        addEventListener: (_kind: string, listener: typeof onViewerMessage) => { onViewerMessage = listener; },
        removeEventListener() {}
    }, DatabaseWorker);
    const session = exported.exports.useViewerSession();
    session.iframeRef.current = { contentWindow: viewer };
    await session.loadDatabaseFile(new File(['SQLite format 3\0'], 'demo.db'));
    assert.deepEqual(forwarded.splice(0), ['initializeDatabase']);

    let requests = 0;
    /** One request of the viewer: what reached the worker, and the answer. */
    const request = async (targetMethod: string, payload: unknown[] = []) => {
        const messageId = `request_${++requests}`;
        onViewerMessage!({
            source: viewer, origin: PAGE,
            data: { channel: 'rpc', content: { kind: 'invoke', messageId, targetMethod, payload } }
        });
        for (let turn = 0; turn < 50 && !answers.some(answer => answer.messageId === messageId); turn++) {
            await new Promise(resolve => setImmediate(resolve));
        }
        const answer = answers.find(({ messageId: id }) => id === messageId);
        assert.ok(answer, `no answer to ${targetMethod}`);
        return { answer, forwarded: forwarded.splice(0) };
    };
    return { request };
}

describe('requests of the web demo viewer', () => {
    it('reach the worker for everything the viewer asks', async () => {
        const { request } = await openDemo();
        // The viewer's own requests, by name (core/ui/modules/web-api.js).
        const asked = new Set([...readFileSync('core/ui/modules/web-api.js', 'utf8').matchAll(/sendRpcRequest\(\s*'(\w+)'/g)].map(([, name]) => name));
        assert.ok(asked.size > 30, `${asked.size} requests found`);
        const byPage = new Set(['initialize', 'openQueryEditor', 'getExtensionSettings', 'updateExtensionSetting', 'refreshFile', 'exportTable']);
        for (const name of asked) {
            if (byPage.has(name)) continue;
            const { answer, forwarded } = await request(name);
            assert.equal(answer.success, true, `${name}: ${answer.errorMessage}`);
            assert.deepEqual(forwarded, [name]);
        }
    });

    it('do not reach the worker for what the page does itself or no one asks', async () => {
        const { request } = await openDemo();
        for (const name of ['initializeDatabase', 'exportDatabase', 'runQuery', 'executeReadQuery', 'undoModification', 'redoModification', 'insertRowWithHistory', 'constructor', '__proto__']) {
            const { answer, forwarded } = await request(name);
            assert.deepEqual(forwarded, [], name);
            assert.equal(answer.success, false);
            assert.equal(answer.errorMessage, `Unknown method: ${name}`);
        }
        assert.equal((await request('fetchSchema')).answer.success, true);
    });
});
