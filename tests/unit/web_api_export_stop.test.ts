import './vscode_mock_setup';

import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert';

const posted: any[] = [];
const created: string[] = [];
const revoked: string[] = [];
const originalWindow = (globalThis as any).window;
const originalCreateObjectURL = URL.createObjectURL;
const originalRevokeObjectURL = URL.revokeObjectURL;

const flush = async () => {
    for (let turn = 0; turn < 5; turn++) await new Promise<void>(resolve => setImmediate(resolve));
};

const webApiPath = require.resolve('../../core/ui/modules/web-api.js');
/** A fresh copy of the module, so what it learned about the worker starts empty. */
function loadWebApi() {
    delete require.cache[webApiPath];
    return require(webApiPath);
}

function requests(method: string) {
    return posted.filter(message => message?.content?.targetMethod === method).map(message => message.content);
}

function answer(api: any, request: any, data: unknown) {
    api.handleRpcResponse({ kind: 'response', messageId: request.messageId, success: true, data });
}

function fail(api: any, request: any, errorMessage: string) {
    api.handleRpcResponse({ kind: 'response', messageId: request.messageId, success: false, errorMessage });
}

const exportArgs = [{ table: 'notes' }, ['body'], null, null, { format: 'csv' }] as const;

describe('web demo export with a stop URL', () => {
    beforeEach(() => {
        posted.length = 0;
        created.length = 0;
        revoked.length = 0;
        (globalThis as any).window = {
            parent: { postMessage(message: unknown) { posted.push(message); } },
            location: { ancestorOrigins: ['https://demo.test'], origin: 'https://demo.test' },
            addEventListener() {}
        };
        URL.createObjectURL = (blob: Blob) => {
            const url = originalCreateObjectURL(blob);
            created.push(url);
            return url;
        };
        URL.revokeObjectURL = (url: string) => {
            revoked.push(url);
            originalRevokeObjectURL(url);
        };
        mock.timers.enable({ apis: ['setTimeout'] });
    });

    afterEach(() => {
        mock.timers.reset();
        URL.createObjectURL = originalCreateObjectURL;
        URL.revokeObjectURL = originalRevokeObjectURL;
        if (originalWindow === undefined) delete (globalThis as any).window;
        else (globalThis as any).window = originalWindow;
    });

    it('forwards a stop URL once the worker can follow it and revokes it after the export', async () => {
        const api = await loadWebApi();
        let stoppable = 0;
        const extras = { signal: new AbortController().signal, onStoppable: () => { stoppable++; } };
        const exported = api.backendApi.exportTable(...exportArgs, extras);
        await flush();
        const [probe] = requests('probeExportStop');
        assert.ok(probe, 'the worker was not asked whether it can follow a stop URL');
        assert.strictEqual(created.length, 1);
        assert.deepStrictEqual(probe.payload, [created[0]]);
        assert.strictEqual(requests('exportTable').length, 0, 'the export was sent before the answer');
        answer(api, probe, true);
        await flush();
        const [request] = requests('exportTable');
        // A second URL, revoked only when the export has ended.
        assert.strictEqual(created.length, 2);
        assert.deepStrictEqual(request.payload[5], { stopToken: created[0], liveToken: created[1] });
        assert.strictEqual(stoppable, 1);
        assert.deepStrictEqual(revoked, []);
        answer(api, request, { success: true });
        assert.deepStrictEqual(await exported, { success: true });
        assert.deepStrictEqual(revoked, [created[0], created[1]]);

        // The answer is kept: a second export asks no more.
        const second = api.backendApi.exportTable(...exportArgs, { signal: new AbortController().signal });
        await flush();
        assert.strictEqual(requests('probeExportStop').length, 1);
        const secondRequest = requests('exportTable')[1];
        assert.deepStrictEqual(secondRequest.payload[5], { stopToken: created[2], liveToken: created[3] });
        answer(api, secondRequest, { success: true });
        await second;
        assert.deepStrictEqual(revoked, created);
    });

    it('waits for the answer however long the worker takes and still offers the stop', async () => {
        const api = await loadWebApi();
        let stoppable = 0;
        const exported = api.backendApi.exportTable(...exportArgs, {
            signal: new AbortController().signal,
            onStoppable: () => { stoppable++; }
        });
        await flush();
        const [probe] = requests('probeExportStop');
        mock.timers.tick(10 * 60_000);
        await flush();
        assert.strictEqual(requests('exportTable').length, 0, 'the export was sent before the answer');
        answer(api, probe, true);
        await flush();
        const [request] = requests('exportTable');
        assert.deepStrictEqual(request.payload[5], { stopToken: created[0], liveToken: created[1] });
        assert.strictEqual(stoppable, 1);
        answer(api, request, { success: true });
        await exported;
    });

    it('exports without a stop URL where the worker cannot follow one, and asks again after a failed answer', async () => {
        const unable = await loadWebApi();
        let stoppable = 0;
        const onStoppable = () => { stoppable++; };
        const first = unable.backendApi.exportTable(...exportArgs, { signal: new AbortController().signal, onStoppable });
        await flush();
        answer(unable, requests('probeExportStop')[0], false);
        await flush();
        const [request] = requests('exportTable');
        assert.strictEqual(request.payload[5], undefined);
        answer(unable, request, { success: true });
        await first;
        assert.strictEqual(stoppable, 0);
        assert.deepStrictEqual(revoked, created);

        posted.length = 0;
        const failing = await loadWebApi();
        const second = failing.backendApi.exportTable(...exportArgs, { signal: new AbortController().signal, onStoppable });
        await flush();
        fail(failing, requests('probeExportStop')[0], 'Unknown method: probeExportStop');
        await flush();
        const secondRequest = requests('exportTable')[0];
        assert.strictEqual(secondRequest.payload[5], undefined);
        answer(failing, secondRequest, { success: true });
        await second;
        assert.strictEqual(stoppable, 0);

        const third = failing.backendApi.exportTable(...exportArgs, { signal: new AbortController().signal, onStoppable });
        await flush();
        assert.strictEqual(requests('probeExportStop').length, 2, 'a failed answer was kept');
        answer(failing, requests('probeExportStop')[1], true);
        await flush();
        answer(failing, requests('exportTable')[1], { success: true });
        await third;
        assert.strictEqual(stoppable, 1);
    });

    it('revokes the URL when the export is stopped and reports it as cancelled; other errors pass through', async () => {
        const api = await loadWebApi();
        const controller = new AbortController();
        const stopped = api.backendApi.exportTable(...exportArgs, { signal: controller.signal });
        await flush();
        answer(api, requests('probeExportStop')[0], true);
        await flush();
        const [request] = requests('exportTable');
        controller.abort();
        assert.deepStrictEqual(revoked, [created[0]], 'the stop URL was not revoked, or the live URL was, when Cancel was clicked');
        fail(api, request, 'Query execution cancelled');
        assert.deepStrictEqual(await stopped, { success: false, cancelled: true });
        assert.ok(revoked.includes(created[1]), 'the live URL was not revoked once the export ended');

        const failed = api.backendApi.exportTable(...exportArgs, { signal: new AbortController().signal });
        await flush();
        fail(api, requests('exportTable')[1], 'Web demo exports are limited to 16 MiB');
        await assert.rejects(failed, /limited to 16 MiB/);
        assert.deepStrictEqual(revoked.slice(-2), [created[2], created[3]]);
    });

    it('sends an export without a signal as before', async () => {
        const api = await loadWebApi();
        const plain = api.backendApi.exportTable(...exportArgs, undefined);
        await flush();
        assert.strictEqual(requests('probeExportStop').length, 0);
        const [request] = requests('exportTable');
        assert.strictEqual(request.payload.length, 6);
        assert.strictEqual(request.payload[5], undefined);
        assert.strictEqual(created.length, 0);
        answer(api, request, { success: true });
        assert.deepStrictEqual(await plain, { success: true });
    });

    it('sends nothing once the signal of the export has fired', async () => {
        const api = await loadWebApi();
        const controller = new AbortController();
        controller.abort();
        const exported = api.backendApi.exportTable(...exportArgs, { signal: controller.signal });
        await flush();
        assert.strictEqual(posted.length, 0);
        assert.strictEqual(created.length, 0);
        assert.deepStrictEqual(await exported, { success: false, cancelled: true });
    });
});
