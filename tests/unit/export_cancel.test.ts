import './vscode_mock_setup';

import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert';

(globalThis as any).acquireVsCodeApi = () => ({
    getState: () => undefined,
    setState() {},
    postMessage() {}
});

const stateModulePath = '../../core/ui/modules/state.js';
const apiModulePath = '../../core/ui/modules/api.js';
const exportModulePath = '../../core/ui/modules/export.js';

function createClassList(initial: string[] = []) {
    const classes = new Set(initial);
    return {
        add: (...names: string[]) => names.forEach(name => classes.add(name)),
        remove: (...names: string[]) => names.forEach(name => classes.delete(name)),
        contains: (name: string) => classes.has(name)
    };
}

function installExportDocument() {
    const listeners = new Map<string, () => void>();
    const cancelButton = {
        hidden: true,
        addEventListener(type: string, listener: () => void) { listeners.set(type, listener); },
        removeEventListener(type: string, listener: () => void) {
            if (listeners.get(type) === listener) listeners.delete(type);
        },
        click() { listeners.get('click')?.(); }
    };
    const container = () => ({
        children: [] as any[],
        style: {} as Record<string, string>,
        appendChild(child: any) { this.children.push(child); return child; },
        replaceChildren(...children: any[]) { this.children = children; }
    });
    const elements: Record<string, any> = {
        statusText: { textContent: '' },
        exportModal: { id: 'exportModal', classList: createClassList(), querySelector() { return null; } },
        exportColumns: container(),
        exportOptions: container(),
        btnSubmitExport: { disabled: false, title: '' },
        btnCancelExport: cancelButton,
        exportFormat: { value: 'csv' },
        exportHeader: { checked: true }
    };
    (globalThis as any).document = {
        getElementById(id: string) { return elements[id] ?? null; },
        querySelectorAll(selector: string) {
            return selector === '.export-col-check:checked' ? [{ value: 'value' }] : [];
        },
        querySelector() { return null; },
        createElement() { return { ...container(), className: '', type: '', value: '', checked: false, id: '' }; },
        createTextNode(text: string) { return { textContent: text }; }
    };
    return { cancelButton, status: elements.statusText, listeners };
}

async function prepareState() {
    const { state } = await import(stateModulePath);
    state.isReadOnly = false;
    state.selectedTable = 'items';
    state.selectedTableType = 'table';
    state.selectedRowIds = new Set();
    state.selectedCells = [];
    state.tableColumns = [{ name: 'value', type: 'TEXT', notnull: 0 }];
}

describe('export Cancel beside the status', () => {
    let restore: (() => void) | undefined;

    beforeEach(() => {
        mock.timers.enable({ apis: ['setTimeout'] });
    });

    afterEach(() => {
        mock.timers.reset();
        restore?.();
        restore = undefined;
        delete (globalThis as any).document;
    });

    async function withBackend(
        canStop: boolean | undefined,
        exportTable: (...args: any[]) => Promise<unknown>
    ) {
        const { backendApi } = await import(apiModulePath);
        const original = { exportTable: backendApi.exportTable, exportCanStop: backendApi.exportCanStop };
        backendApi.exportTable = exportTable;
        if (canStop === undefined) delete backendApi.exportCanStop;
        else backendApi.exportCanStop = canStop;
        restore = () => {
            backendApi.exportTable = original.exportTable;
            if (original.exportCanStop === undefined) delete backendApi.exportCanStop;
            else backendApi.exportCanStop = original.exportCanStop;
        };
    }

    it('offers Cancel on an export still running after a moment and reports the stop', async () => {
        const page = installExportDocument();
        await prepareState();
        let signal: AbortSignal | undefined;
        await withBackend(true, async (...args: any[]) => {
            const extras = args[5];
            signal = extras?.signal;
            assert.ok(signal instanceof AbortSignal, 'the export was given no signal');
            extras.onStoppable();
            await new Promise(resolve => signal!.addEventListener('abort', resolve, { once: true }));
            return { success: false, cancelled: true };
        });
        const { submitExport } = await import(exportModulePath);
        const submitted = submitExport();
        await Promise.resolve();
        assert.strictEqual(page.status.textContent, 'Exporting...');
        mock.timers.tick(399);
        assert.strictEqual(page.cancelButton.hidden, true, 'Cancel showed before the delay');
        mock.timers.tick(1);
        assert.strictEqual(page.cancelButton.hidden, false, 'Cancel did not show for a running export');

        page.cancelButton.click();
        assert.strictEqual(signal!.aborted, true);
        assert.strictEqual(page.cancelButton.hidden, true);
        assert.strictEqual(page.status.textContent, 'Cancelling export...');
        await submitted;
        assert.strictEqual(page.status.textContent, 'Export cancelled');
        assert.strictEqual(page.listeners.size, 0, 'the Cancel listener was left on the button');
    });

    it('keeps Cancel hidden for an export that ends before the delay', async () => {
        const page = installExportDocument();
        await prepareState();
        await withBackend(true, async (...args: any[]) => {
            args[5]?.onStoppable?.();
            return { success: true, rowCount: 3 };
        });
        const { submitExport } = await import(exportModulePath);
        await submitExport();
        mock.timers.tick(1000);
        assert.strictEqual(page.cancelButton.hidden, true);
        assert.strictEqual(page.status.textContent, 'Exported 3 rows');
        assert.strictEqual(page.listeners.size, 0);
    });

    it('keeps Cancel hidden when the export cannot be stopped there', async () => {
        for (const canStop of [undefined, true]) {
            const page = installExportDocument();
            await prepareState();
            let extrasSeen: unknown = 'unset';
            let finish!: () => void;
            await withBackend(canStop, async (...args: any[]) => {
                // VS Code (no exportCanStop) passes no extras; a demo worker
                // that cannot follow a stop URL never calls onStoppable.
                extrasSeen = args[5];
                await new Promise<void>(resolve => { finish = resolve; });
                return { success: true, rowCount: 1 };
            });
            const { submitExport } = await import(exportModulePath);
            const submitted = submitExport();
            await Promise.resolve();
            mock.timers.tick(1000);
            assert.strictEqual(page.cancelButton.hidden, true, String(canStop));
            if (canStop === undefined) assert.strictEqual(extrasSeen, undefined);
            finish();
            await submitted;
            assert.strictEqual(page.status.textContent, 'Exported 1 row');
            restore?.();
            restore = undefined;
        }
    });
});
