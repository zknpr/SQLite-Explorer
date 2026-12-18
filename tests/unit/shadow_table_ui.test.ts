import './vscode_mock_setup';

import assert from 'node:assert';
import { afterEach, describe, it } from 'node:test';

(globalThis as any).acquireVsCodeApi = () => ({
    getState: () => undefined,
    setState() {},
    postMessage() {}
});

const stateModulePath = '../../core/ui/modules/state.js';
const apiModulePath = '../../core/ui/modules/api.js';
const uiModulePath = '../../core/ui/modules/ui.js';
const crudModulePath = '../../core/ui/modules/crud.js';
const modalsModulePath = '../../core/ui/modules/modals.js';
const sidebarModulePath = '../../core/ui/modules/sidebar.js';
const editModulePath = '../../core/ui/modules/edit.js';
const clipboardModulePath = '../../core/ui/modules/clipboard.js';
const dataUtilsModulePath = '../../core/ui/modules/data-utils.js';

const reason = 'search_content is kept by the virtual table search. Change search instead.';
const MUTATIONS = ['updateCell', 'updateCellBatch', 'insertRow', 'deleteRows', 'deleteColumns', 'addColumn', 'openCellEditor'];

function makeClassList(initial: string[] = []) {
    const classes = new Set(initial);
    return {
        add(...names: string[]) { for (const name of names) classes.add(name); },
        remove(...names: string[]) { for (const name of names) classes.delete(name); },
        contains(name: string) { return classes.has(name); },
        toggle(name: string, force?: boolean) {
            const on = force ?? !classes.has(name);
            if (on) classes.add(name); else classes.delete(name);
            return on;
        }
    };
}

function makeNode(tagName = 'div', isFragment = false): any {
    return {
        tagName,
        isFragment,
        children: [] as any[],
        classList: makeClassList(),
        className: '',
        dataset: {} as Record<string, string>,
        style: {} as Record<string, string>,
        textContent: '',
        disabled: false,
        title: '',
        appendChild(child: any) {
            if (child?.isFragment) this.children.push(...child.children);
            else this.children.push(child);
            return child;
        },
        replaceChildren(...children: any[]) { this.children = [...children]; },
        querySelector() { return null; },
        setAttribute() {},
        removeAttribute() {},
        addEventListener() {},
        focus() {}
    };
}

function installDocument() {
    const elements: Record<string, any> = {};
    for (const id of [
        'statusText', 'btnAddRow', 'btnAddColumn', 'btnDeleteRows', 'btnExport', 'btnApplyBatchUpdate',
        'tableNameLabel', 'deleteConfirmText', 'deleteModal', 'batchUpdateSectionTitle', 'batchUpdateList',
        'batchUpdateCount', 'batchUpdateFields'
    ]) elements[id] = makeNode();
    elements.deleteModal.classList.add('hidden');
    (globalThis as any).document = {
        getElementById(id: string) { return elements[id] ?? null; },
        querySelector() { return null; },
        querySelectorAll() { return []; },
        createElement(tagName: string) { return makeNode(tagName); },
        createTextNode(text: string) { return { textContent: text, children: [] }; },
        createDocumentFragment() { return makeNode('fragment', true); }
    };
    return elements;
}

async function prepare(table: 'search_content' | 'plain') {
    const elements = installDocument();
    const { state } = await import(stateModulePath);
    state.isReadOnly = false;
    state.isDbConnected = true;
    state.isGridReloading = false;
    state.isRefreshingContent = false;
    state.isLoadingColumns = false;
    state.schemaCache = {
        tables: [
            { name: 'search_content', identity: { kind: 'rowid' }, readOnlyReason: reason },
            { name: 'plain', identity: { kind: 'rowid' } }
        ],
        views: [],
        indexes: []
    };
    state.selectedTable = table;
    state.renderedTable = table;
    state.selectedTableType = 'table';
    state.tableColumns = [{ name: 'c0', type: '' }];
    state.gridData = [[1, 'hello']];
    state.gridReadOnlyRowReasons = {};
    state.gridOversizedCells = {};
    state.selectedColumns = new Set();
    state.selectedRowIds = new Set([1]);
    state.selectedCells = [{ rowIdx: 0, colIdx: 0, rowId: 1, value: 'hello' }];

    const { backendApi } = await import(apiModulePath);
    const calls: string[] = [];
    const originals = Object.fromEntries(MUTATIONS.map(name => [name, backendApi[name]]));
    for (const name of MUTATIONS) {
        backendApi[name] = async () => {
            calls.push(name);
            throw new Error('stop after the call');
        };
    }
    const restore = () => { for (const name of MUTATIONS) backendApi[name] = originals[name]; };
    return { elements, state, calls, restore };
}

describe('grid actions on a shadow table', () => {
    let restore: (() => void) | undefined;
    const originalConsoleError = console.error;

    afterEach(async () => {
        restore?.();
        restore = undefined;
        console.error = originalConsoleError;
        const { closeModal } = await import(modalsModulePath);
        closeModal('deleteModal');
        delete (globalThis as any).document;
        const { state } = await import(stateModulePath);
        state.schemaCache = { tables: [], views: [], indexes: [] };
        state.selectedTable = null;
        state.renderedTable = null;
        state.selectedTableType = 'table';
        state.tableColumns = [];
        state.gridData = [];
        state.selectedRowIds = new Set();
        state.selectedCells = [];
    });

    it('do not reach the bridge, and each says why', async () => {
        const prepared = await prepare('search_content');
        restore = prepared.restore;
        const { elements, calls } = prepared;
        console.error = () => {};
        const { getCellMutationBlockReason } = await import(dataUtilsModulePath);
        const { startCellEdit } = await import(editModulePath);
        const { clearSelectedCellValues } = await import(clipboardModulePath);
        const { applyBatchUpdate, syncSelectedTableIdentity } = await import(sidebarModulePath);
        const { openAddRowModal, openAddColumnModal, openDeleteModal, submitDelete } = await import(crudModulePath);
        const { updateToolbarButtons } = await import(uiModulePath);

        assert.strictEqual(getCellMutationBlockReason(0, 0), reason);
        assert.strictEqual(getCellMutationBlockReason(0, 0, { allowOversizedReplacement: true }), reason);

        const actions: Array<[string, () => unknown]> = [
            ['inline edit', () => startCellEdit(0, 0, 1)],
            ['clear cells', () => clearSelectedCellValues()],
            ['batch update', () => applyBatchUpdate()],
            ['add row', () => openAddRowModal()],
            ['add column', () => openAddColumnModal()],
            ['delete dialog', () => openDeleteModal()],
            ['delete', () => submitDelete()]
        ];
        for (const [label, action] of actions) {
            elements.statusText.textContent = '';
            await action();
            assert.strictEqual(elements.statusText.textContent, reason, label);
        }
        assert.deepStrictEqual(calls, []);

        updateToolbarButtons();
        for (const id of ['btnAddRow', 'btnAddColumn']) {
            assert.strictEqual(elements[id].disabled, true, id);
            assert.strictEqual(elements[id].title, reason, id);
        }
        assert.strictEqual(elements.btnDeleteRows.disabled, true);
        assert.strictEqual(elements.btnDeleteRows.title, `Delete unavailable: ${reason}`);

        syncSelectedTableIdentity();
        assert.strictEqual(elements.tableNameLabel.title, reason);
    });

    it('on an ordinary table reach the bridge as before', async () => {
        const prepared = await prepare('plain');
        restore = prepared.restore;
        const { elements, calls } = prepared;
        console.error = () => {};
        const { getCellMutationBlockReason } = await import(dataUtilsModulePath);
        const { clearSelectedCellValues } = await import(clipboardModulePath);
        const { syncSelectedTableIdentity } = await import(sidebarModulePath);
        const { submitDelete } = await import(crudModulePath);
        const { updateToolbarButtons } = await import(uiModulePath);

        assert.strictEqual(getCellMutationBlockReason(0, 0), undefined);

        await clearSelectedCellValues();
        await submitDelete();
        assert.deepStrictEqual(calls, ['updateCellBatch', 'deleteRows']);

        updateToolbarButtons();
        for (const id of ['btnAddRow', 'btnAddColumn']) {
            assert.strictEqual(elements[id].disabled, false, id);
            assert.strictEqual(elements[id].title, '', id);
        }
        assert.strictEqual(elements.btnDeleteRows.title, 'Delete selected rows or columns');

        syncSelectedTableIdentity();
        assert.strictEqual(elements.tableNameLabel.title, '');
    });
});
