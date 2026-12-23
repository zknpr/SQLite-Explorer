import './vscode_mock_setup';

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, afterEach, beforeEach, describe, it, mock } from 'node:test';
import * as vscode from 'vscode';
import { createNativeDatabaseConnection } from '../../src/nativeWorker';
import { mockVscode } from './mocks/vscode';

type Document = import('../../src/databaseModel').DatabaseDocument;
type Provider = import('../../src/editorController').DatabaseViewerProvider;

if (process.platform !== 'win32') process.umask(0o022);

// A remote window whose extension runs on this computer: it gets the read-only
// viewer. databaseModel.ts reads both when it is loaded.
Object.defineProperty(mockVscode, 'ExtensionKind', { value: { Workspace: 2, UI: 1 }, configurable: true });
Object.defineProperty(mockVscode.env, 'remoteName', { value: 'remote', configurable: true });
Object.defineProperty(mockVscode, 'extensions', { value: { getExtension: () => ({ extensionKind: 1 }) }, configurable: true });

const cache = require('node:module')._cache;
for (const name of ['databaseModel', 'editorController', 'documentRegistry', 'virtualFileSystem', 'fileReplacementConfirmation']) {
    delete cache[require.resolve(`../../src/${name}`)];
}
const factoryPath = require.resolve('../../src/workerFactory');
const factoryBefore = cache[factoryPath];
cache[factoryPath] = { id: factoryPath, filename: factoryPath, loaded: true, exports: {
    createDatabaseConnection: async () => createNativeDatabaseConnection(vscode.Uri.file(process.cwd()))
} };
const { registerEditorProvider, DatabaseEditorProvider } = require('../../src/editorController') as typeof import('../../src/editorController');
const { SQLiteFileSystemProvider } = require('../../src/virtualFileSystem') as typeof import('../../src/virtualFileSystem');

const token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) } as vscode.CancellationToken;
const context = {
    extensionUri: vscode.Uri.file(process.cwd()), globalState: { get: () => undefined, update: async () => {} }
} as unknown as vscode.ExtensionContext;

describe('the read-only viewer', () => {
    let directory: string;
    let other: DatabaseSync | undefined;
    let documents: Document[];

    beforeEach(() => {
        fs.mkdirSync(path.resolve('.tmp'), { recursive: true });
        directory = fs.realpathSync.native(fs.mkdtempSync(path.resolve('.tmp/read-only-viewer-')));
        documents = [];
        Object.defineProperty(mockVscode.window, 'onDidChangeActiveColorTheme', { value: () => ({ dispose() {} }), configurable: true });
        Object.defineProperty(mockVscode.workspace, 'onDidChangeConfiguration', { value: () => ({ dispose() {} }), configurable: true });
    });
    afterEach(async () => {
        for (const document of documents) await document.dispose();
        other?.close(); other = undefined;
        mock.restoreAll();
        // Not rmSync: on Windows the files stay open until the engine's process, which this one is closing, has ended.
        await fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    });
    after(() => {
        if (factoryBefore) cache[factoryPath] = factoryBefore;
        else delete cache[factoryPath];
    });

    function registered(): Provider {
        let provider: unknown;
        const register = (mockVscode.window as any).registerCustomEditorProvider;
        (mockVscode.window as any).registerCustomEditorProvider = (_viewType: string, given: unknown) => { provider = given; return { dispose() {} }; };
        try { registerEditorProvider('sqlite-explorer.view', context, undefined, null, { verified: true }); }
        finally { (mockVscode.window as any).registerCustomEditorProvider = register; }
        return provider as Provider;
    }

    async function open(provider: Provider, file: string): Promise<Document> {
        const document = await provider.openCustomDocument(vscode.Uri.file(file), { backupId: undefined, untitledDocumentData: undefined }, token);
        documents.push(document);
        return document;
    }

    /** The tab the viewer opens for a cell. */
    async function cellTab(document: Document): Promise<vscode.Uri> {
        let tab: vscode.Uri | undefined;
        const command = mock.method(vscode.commands, 'executeCommand', async (_command: string, uri: vscode.Uri) => { tab ??= uri; });
        try { await document.hostBridge.openCellEditor({ table: 'items', name: '' }, 1, 'name', {}, { value: 'stored' }); }
        finally { command.mock.restore(); }
        return tab!;
    }

    const save = (tab: vscode.Uri, text: string) =>
        new SQLiteFileSystemProvider().writeFile(tab, new TextEncoder().encode(text), { create: false, overwrite: true });
    const inViewer = async (document: Document) =>
        (await document.databaseOperations.executeQuery('SELECT name FROM items WHERE id = 1'))[0].rows[0][0];
    const inFile = (file: string) => {
        const database = new DatabaseSync(file, { readOnly: true });
        try { return (database.prepare('SELECT name FROM items WHERE id = 1').get() as { name: string }).name; }
        finally { database.close(); }
    };

    for (const [journal, elsewhere] of [['delete', false], ['wal', false], ['wal', true]] as const) {
        it(`shows a database in ${journal} mode${elsewhere ? ' that another program has open' : ''}, and a cell's own tab does not change it`, async () => {
            const file = path.join(directory, 'items.db');
            other = new DatabaseSync(file);
            // Where the other program keeps the database open, its rows are still in the log.
            other.exec(`PRAGMA journal_mode = ${journal}; PRAGMA wal_autocheckpoint = 0;
                CREATE TABLE items(id INTEGER PRIMARY KEY, name TEXT); INSERT INTO items VALUES (1, 'stored')`);
            if (!elsewhere) { other.close(); other = undefined; }
            assert.equal(fs.existsSync(`${file}-wal`), elsewhere);
            const provider = registered();
            assert.ok(!(provider instanceof DatabaseEditorProvider));
            const document = await open(provider, file);
            assert.equal(await inViewer(document), 'stored');
            const tab = await cellTab(document);
            assert.equal(new TextDecoder().decode(await new SQLiteFileSystemProvider().readFile(tab)), 'stored');
            await assert.rejects(save(tab, 'edited'), /read-only/);
            assert.equal((await new SQLiteFileSystemProvider().stat(tab)).permissions, vscode.FilePermission.Readonly);
            assert.equal(inFile(file), 'stored');
        });
    }

    it('leaves the editor its cell tabs', async () => {
        const file = path.join(directory, 'items.db');
        const database = new DatabaseSync(file);
        database.exec("CREATE TABLE items(id INTEGER PRIMARY KEY, name TEXT); INSERT INTO items VALUES (1, 'stored')");
        database.close();
        const document = await open(new DatabaseEditorProvider('sqlite-explorer.view', context, undefined, null, true), file);
        const tab = await cellTab(document);
        await save(tab, 'edited');
        assert.equal(await inViewer(document), 'edited');
        assert.equal(inFile(file), 'edited');
    });
});
