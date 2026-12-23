import './vscode_mock_setup';
import { describe, it, before, after, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import Module from 'node:module';
import esbuild from 'esbuild';
import * as vscode from 'vscode';
import { mockVscode } from './mocks/vscode';
import { createDeferred } from './helpers/deferred';
import { ModificationTracker } from '../../src/core/undo-history';
import { plainNotificationError } from '../../src/notificationText';
import { createDatabaseEngine } from '../../src/core/sqlite-db';
import { NativeWorkerProcess } from '../../src/nativeWorker';
import type { DatabaseOperations, LabeledModification, ModificationEntry } from '../../src/core/types';
import { serializeOperations } from '../../src/core/operation-serializer';
import { importRowsAtomically } from '../../src/core/bulk-import';
import { encodePrimaryKeyRecordId, MAIN_TABLE_KIND_SQL } from '../../src/core/row-identity';
import { DESTINATION_READ_CAP_BYTES } from '../../src/atomicWorkspaceWrite';

const databaseModelPath = path.resolve(__dirname, '../../src/databaseModel.ts');
const databaseModelSource = fs.readFileSync(databaseModelPath, 'utf8');

// `browser: false` builds it as the desktop runs it; `outputChannel` stands in for the extension's.
function loadBrowserDatabaseModel(options: { browser?: boolean; outputChannel?: { appendLine(line: string): void } } = {}) {
    const jsCode = esbuild.transformSync(databaseModelSource, {
        loader: 'ts',
        format: 'cjs',
        define: {
            'import.meta.env.VSCODE_BROWSER_EXT': String(options.browser ?? true)
        }
    }).code;

    const scriptModule = new Module(databaseModelPath, module as unknown as Module);
    scriptModule.filename = databaseModelPath;
    scriptModule.paths = (Module as unknown as { _nodeModulePaths(dirname: string): string[] })
        ._nodeModulePaths(path.dirname(databaseModelPath));

    const originalRequire = Module.prototype.require;
    Module.prototype.require = function(request: string) {
        if (request === 'vscode') return mockVscode;
        if (request.endsWith('workerFactory')) {
            return { createDatabaseConnection: async () => ({}) };
        }
        if (request.endsWith('main')) {
            return { GlobalOutputChannel: options.outputChannel ?? null };
        }
        return originalRequire.call(this, request);
    };

    try {
        (scriptModule as unknown as { _compile(code: string, filename: string): void })
            ._compile(jsCode, databaseModelPath);
    } finally {
        Module.prototype.require = originalRequire;
    }

    return scriptModule.exports as typeof import('../../src/databaseModel');
}

// Setup environment definitions that match VS Code ExtensionKind
(mockVscode as any).ExtensionKind = { Workspace: 2, UI: 1 };
mockVscode.env.remoteName = 'remote';
(mockVscode as any).extensions = {
    getExtension: () => ({ extensionKind: 2 })
};

describe('SupportsWriteMode', () => {
    it('allows the browser extension host even when remoteName is set and the extension is UI-kind', () => {
        const originalRemoteName = mockVscode.env.remoteName;
        const originalExtensionKind = (mockVscode as any).ExtensionKind;
        const originalExtensions = (mockVscode as any).extensions;

        Object.defineProperty(mockVscode, 'ExtensionKind', {
            value: { Workspace: 2, UI: 1 },
            writable: true,
            configurable: true
        });
        Object.defineProperty(mockVscode.env, 'remoteName', {
            value: 'github',
            writable: true,
            configurable: true
        });
        Object.defineProperty(mockVscode, 'extensions', {
            value: { getExtension: () => ({ extensionKind: 1 }) },
            writable: true,
            configurable: true
        });

        try {
            const { SupportsWriteMode } = loadBrowserDatabaseModel();
            assert.strictEqual(SupportsWriteMode, true);
        } finally {
            Object.defineProperty(mockVscode, 'ExtensionKind', {
                value: originalExtensionKind,
                writable: true,
                configurable: true
            });
            Object.defineProperty(mockVscode.env, 'remoteName', {
                value: originalRemoteName,
                writable: true,
                configurable: true
            });
            Object.defineProperty(mockVscode, 'extensions', {
                value: originalExtensions,
                writable: true,
                configurable: true
            });
        }
    });
});

describe('isAutoCommitEnabled', () => {
    let originalGetConfiguration: any;
    let configMap: Map<string, any>;
    let originalGetExtension: any;
    let originalRemoteName: any;

    before(async () => {
        originalGetConfiguration = mockVscode.workspace.getConfiguration;
        originalGetExtension = (mockVscode as any).extensions?.getExtension;
        originalRemoteName = mockVscode.env.remoteName;

        configMap = new Map();
        mockVscode.workspace.getConfiguration = () => ({
            get: (key: string, defaultVal: any) => configMap.has(key) ? configMap.get(key) : defaultVal,
            inspect: (key: string) => ({ key, globalValue: configMap.get(key), workspaceValue: undefined }),
            update: () => Promise.resolve()
        });

        // Mock workerFactory so it doesn't load threadPool and crash due to import.meta.env inside node test runner
        const moduleCache = require('module')._cache;
        const workerFactoryPath = require.resolve('../../src/workerFactory');
        moduleCache[workerFactoryPath] = {
            id: workerFactoryPath,
            filename: workerFactoryPath,
            loaded: true,
            exports: {
                createDatabaseConnection: () => {}
            }
        };
    });

    after(() => {
        mockVscode.workspace.getConfiguration = originalGetConfiguration;
        if ((mockVscode as any).extensions) {
            (mockVscode as any).extensions.getExtension = originalGetExtension;
        }
        mockVscode.env.remoteName = originalRemoteName;
    });

    beforeEach(() => {
        configMap.clear();
        mockVscode.workspace.getConfiguration = () => ({
            get: (key: string, defaultVal: any) => configMap.has(key) ? configMap.get(key) : defaultVal,
            inspect: (key: string) => ({ key, globalValue: configMap.get(key), workspaceValue: undefined }),
            update: () => Promise.resolve()
        });
    });

    const setupEnvironmentAndTest = async (
        configValue: string | undefined,
        remoteName: string | undefined,
        extensionKind: number | undefined,
        expected: boolean
    ) => {
        // Mock environment BEFORE loading module, so IsRemoteWorkspaceMode is calculated correctly
        mockVscode.env.remoteName = remoteName as string;

        // Ensure getExtension always returns what we specify
        (mockVscode as any).extensions = {
            getExtension: () => {
                // Return an object that has extensionKind property
                return extensionKind !== undefined ? { extensionKind } : undefined;
            }
        };

        if (configValue !== undefined) {
            configMap.set('instantCommit', configValue);
        }

        // Clear module cache for databaseModel.ts and any other src modules (excluding mocks)
        // to re-evaluate the IsRemoteWorkspaceMode constant
        Object.keys(require('module')._cache).forEach(key => {
            if (key.replace(/\\/g, '/').includes('src/') && !key.includes('workerFactory')) {
                delete require('module')._cache[key];
            }
        });

        // Force a re-require of databaseModel
        const { isAutoCommitEnabled } = require('../../src/databaseModel');
        assert.strictEqual(isAutoCommitEnabled(), expected);
    };

    it('should be true if instantCommit is always, regardless of environment', async () => {
        await setupEnvironmentAndTest('always', undefined, undefined, true);
        await setupEnvironmentAndTest('always', 'ssh-remote', 2 /* Workspace */, true);
    });

    it('should be false if instantCommit is never, regardless of environment', async () => {
        await setupEnvironmentAndTest('never', undefined, undefined, false);
        await setupEnvironmentAndTest('never', 'ssh-remote', 2 /* Workspace */, false);
    });

    it('should be true if instantCommit is remote-only and IsRemoteWorkspaceMode is true', async () => {
        // IsRemoteWorkspaceMode requires both remoteName and ExtensionKind.Workspace
        await setupEnvironmentAndTest('remote-only', 'ssh-remote', 2 /* Workspace */, true);
    });

    it('should be false if instantCommit is remote-only and IsRemoteWorkspaceMode is false', async () => {
        // Not remote (no remoteName)
        await setupEnvironmentAndTest('remote-only', undefined, 2 /* Workspace */, false);
        // Remote but extension is not Workspace kind (e.g., UI kind)
        await setupEnvironmentAndTest('remote-only', 'ssh-remote', 1 /* UI */, false);
    });

    it('should be false by default if instantCommit is not set (defaults to never)', async () => {
        // Set configMap to return undefined for 'instantCommit' (by omitting it from configMap)
        // IsRemoteWorkspaceMode is true, but config defaults to 'never'
        await setupEnvironmentAndTest(undefined, 'ssh-remote', 2 /* Workspace */, false);
    });
});




// Production DatabaseOperations always includes executeQuery: the document
// reads PRAGMA foreign_keys through it on each WebAssembly connection.
// Focused doubles that omit it answer that one statement, enforced.
const answerForeignKeys = (ops: any) => {
    if (ops && typeof ops === 'object') {
        ops.executeQuery ??= async (sql: string) => {
            if (sql !== 'PRAGMA foreign_keys') throw new Error(`Unexpected statement for a test double: ${sql}`);
            return [{ headers: ['foreign_keys'], rows: [[1]] }];
        };
    }
    return ops;
};

describe('DatabaseDocument save/saveAs fallback', () => {
    let DatabaseDocument: any;

    beforeEach(() => {
        // Clear module cache to ensure we get a fresh instance that uses our mocked workerFactory
        const moduleCache = require('module')._cache;
        Object.keys(moduleCache).forEach(key => {
            if (key.includes('src/') && !key.includes('workerFactory') && !key.includes('mocks')) {
                delete moduleCache[key];
            }
        });

        const workerFactoryPath = require.resolve('../../src/workerFactory');
        moduleCache[workerFactoryPath] = {
            id: workerFactoryPath,
            filename: workerFactoryPath,
            loaded: true,
            exports: {
                createDatabaseConnection: async () => ({
                    establishConnection: async () => ({
                        databaseOps: {
                            engineKind: Promise.resolve('wasm'),
                            writeToFile: async () => { throw new Error('Simulated write failure'); },
                            serializeDatabase: async () => new Uint8Array([1, 2, 3]),
                            applyModifications: async () => {}
                        },
                        isReadOnly: false
                    }),
                    workerMethods: {
                        [Symbol.dispose]: () => {}
                    }
                })
            }
        };

        const dbModel = require('../../src/databaseModel');
        DatabaseDocument = dbModel.DatabaseDocument;
    });

    const createUri = (scheme: string, path: string) => {
        const uri = {
            scheme,
            authority: '',
            path: path,
            query: '',
            fragment: '',
            fsPath: scheme === 'file' ? path : '',
            with: (changes: { path?: string }) => createUri(scheme, changes.path ?? path),
            toString: () => `${scheme}://${path}`,
            toJSON: () => ({})
        };
        return uri;
    };

    const createFileUri = (path: string) => {
        return {
            scheme: 'file',
            authority: '',
            path: path,
            query: '',
            fragment: '',
            fsPath: path,
            with: () => ({}),
            toJSON: () => ({})
        };
    };

    const createDocBypassingFactory = (
        dbOps: any,
        uri: any = createFileUri('/test/db.sqlite'),
        establishConnection: (...args: any[]) => any = async () => {},
        options: {
            forceReadOnly?: boolean;
            autoCommitEnabled?: boolean;
            outputChannel?: { appendLine(message: string): void };
            initialReadOnly?: boolean;
            initialStorage?: 'memory' | 'paged';
            activeWorkerMethods?: { [Symbol.dispose](): void };
            connectionFactory?: () => Promise<any>;
            onDidInvalidate?: import('../../src/connectionTypes').EstablishedDatabaseConnection['onDidInvalidate'];
            documentClass?: unknown;
            tracker?: unknown;
            recoveredView?: boolean;
            throughLink?: boolean;
        } = {}
    ) => {
        const mockViewerProvider = {
            reporter: {},
            isVerified: true,
            context: { extensionUri: createFileUri('/ext') },
            forceReadOnly: options.forceReadOnly ?? false,
            outputChannel: options.outputChannel,
            webviews: { get: () => [] }
        };

        // Production DatabaseOperations always includes ping. Supply the
        // no-op barrier for focused persistence doubles that omit it.
        dbOps.ping ??= async () => true;
        answerForeignKeys(dbOps);
        const answeringConnections = (open: (...args: any[]) => any) => async (...args: any[]) => {
            const result = await open(...args);
            if (result?.databaseOps) answerForeignKeys(result.databaseOps);
            return result;
        };
        const connectionFactory = options.connectionFactory
            ? async () => {
                const bundle = await options.connectionFactory!();
                return bundle?.establishConnection
                    ? { ...bundle, establishConnection: answeringConnections(bundle.establishConnection.bind(bundle)) }
                    : bundle;
            }
            : (async () => ({
                workerMethods: { [Symbol.dispose]: () => {} },
                establishConnection: answeringConnections(establishConnection)
            }));

        return new ((options.documentClass ?? DatabaseDocument) as any)(
            mockViewerProvider,
            uri,
            options.tracker ?? null,
            options.autoCommitEnabled ?? false,
            {
                databaseOps: dbOps,
                isReadOnly: options.initialReadOnly ?? false,
                storage: options.initialStorage,
                recoveredView: options.recoveredView,
                throughLink: options.throughLink,
                onDidInvalidate: options.onDidInvalidate
            },
            options.activeWorkerMethods ?? { [Symbol.dispose]: () => {} },
            connectionFactory,
            {}, // reporter
            options.forceReadOnly ?? false,
            ''
        );
    };

    it('save: throws CancellationError and writes nothing when the token is already cancelled', async () => {
        let serializeCalled = false;
        let writeToFileCalled = false;
        const dbOps = {
            engineKind: Promise.resolve('wasm'),
            writeToFile: async () => { writeToFileCalled = true; },
            serializeDatabase: async () => {
                serializeCalled = true;
                return new Uint8Array([1, 2, 3]);
            }
        };

        const doc = createDocBypassingFactory(dbOps);

        // A pre-cancelled token must abort save before any serialize/write work.
        const cancelledToken = {
            isCancellationRequested: true,
            onCancellationRequested: () => ({ dispose() {} })
        } as any;

        await assert.rejects(
            () => doc.save(cancelledToken),
            (err: any) => err instanceof Error && err.name === 'Canceled'
        );
        assert.strictEqual(serializeCalled, false, 'serializeDatabase must not run when cancelled');
        assert.strictEqual(writeToFileCalled, false, 'writeToFile must not run when cancelled');
    });

    for (const operation of ['save', 'saveAs'] as const) {
        it(`${operation}: passes the non-paged file AbortSignal to writeToFile`, async () => {
            let cancelled = false;
            let cancellationListener: (() => void) | undefined;
            let receivedPath: string | undefined;
            let receivedSignal: AbortSignal | undefined;
            const token = {
                get isCancellationRequested() { return cancelled; },
                onCancellationRequested(listener: () => void) {
                    cancellationListener = listener;
                    return { dispose() { cancellationListener = undefined; } };
                }
            } as any;
            const doc = createDocBypassingFactory({
                engineKind: Promise.resolve('wasm'),
                writeToFile: async (filePath: string, signal?: AbortSignal) => {
                    receivedPath = filePath;
                    receivedSignal = signal;
                    return { requiresReopen: false };
                },
                serializeDatabase: async () => {
                    throw new Error('local file persistence must use writeToFile');
                }
            });

            if (operation === 'save') {
                await doc.save(token);
                assert.strictEqual(receivedPath, '/test/db.sqlite');
            } else {
                await doc.saveAs(createFileUri('/test/non-paged-copy.sqlite'), token);
                assert.strictEqual(receivedPath, '/test/non-paged-copy.sqlite');
            }
            assert.ok(receivedSignal instanceof AbortSignal);
            assert.strictEqual(receivedSignal.aborted, false);

            cancelled = true;
            cancellationListener?.();
            assert.strictEqual(receivedSignal.aborted, true);
        });
    }

    it('save: refuses a paged non-file provider before stat, serialization, or write', async () => {
        const sourceUri = createUri('vscode-vfs', '/github/user/repo/paged.db');
        let writeToFileCalled = false;
        let serializeCalled = false;
        let statCalled = false;
        let workspaceWriteCalled = false;
        const doc = createDocBypassingFactory(
            {
                engineKind: Promise.resolve('wasm'),
                writeToFile: async () => { writeToFileCalled = true; },
                serializeDatabase: async () => {
                    serializeCalled = true;
                    return new Uint8Array();
                }
            },
            sourceUri,
            async () => {},
            { initialStorage: 'paged' }
        );

        const originalFs = mockVscode.workspace.fs;
        Object.defineProperty(mockVscode.workspace, 'fs', {
            value: {
                ...originalFs,
                stat: async () => {
                    statCalled = true;
                    return { size: 1 };
                },
                writeFile: async () => { workspaceWriteCalled = true; }
            } as any,
            writable: true,
            configurable: true
        });

        try {
            await assert.rejects(
                () => doc.save(),
                (error: Error) => {
                    assert.match(error.message, /non-file providers.*required streaming path/i);
                    assert.match(error.message, /save locally, then copy the file/i);
                    return true;
                }
            );
            assert.strictEqual(statCalled, false);
            assert.strictEqual(writeToFileCalled, false);
            assert.strictEqual(serializeCalled, false);
            assert.strictEqual(workspaceWriteCalled, false);
        } finally {
            Object.defineProperty(mockVscode.workspace, 'fs', {
                value: originalFs,
                writable: true,
                configurable: true
            });
        }
    });

    it('save: pairs a concurrent bulk import snapshot with its recorded history', async () => {
        const opened = await createDatabaseEngine({ content: null, maxSize: 0, readOnlyMode: false });
        const engine = opened.operations!;
        await engine.executeQuery('CREATE TABLE items (id INTEGER PRIMARY KEY)');
        const started = createDeferred<void>(), resume = createDeferred<void>();
        // Pause inside the import's snapshot, after its first guarded insert call.
        const insert = engine.insertRowsWithHistory!.bind(engine);
        let first = true, saved: Uint8Array | undefined;
        engine.insertRowsWithHistory = async (...args) => {
            const row = await insert(...args);
            if (first) { first = false; started.resolve(); await resume.promise; }
            return row;
        };
        engine.writeToFile = async () => { saved = await engine.serializeDatabase(); };
        const doc = createDocBypassingFactory(serializeOperations(engine), createFileUri('/test/import-save.db'));
        const importing = doc.runTrackedMutation(async () => {
            const modification = await importRowsAtomically(doc.databaseOperations, 'items', [{ id: 1 }, { id: 2 }], 1024 * 1024);
            doc.recordExternalModification(modification);
        }, true);
        try {
            await started.promise;
            const saving = doc.save();
            await new Promise(resolve => setImmediate(resolve));
            resume.resolve();
            await Promise.all([importing, saving]);
            assert.ok(saved);
            const check = await createDatabaseEngine({ content: saved, maxSize: 0, readOnlyMode: false });
            try { assert.deepStrictEqual((await check.operations!.executeQuery('SELECT id FROM items ORDER BY id'))[0].rows, [[1], [2]]); }
            finally { (check.operations as any).shutdown(); }
            assert.strictEqual((await doc.getDesktopTestState()).dirty, false, 'saved import must be the clean checkpoint');
        } finally { resume.resolve(); await importing; doc.dispose(); (engine as any).shutdown(); }
    });

    it('save: freezes mutations, writes the paged base, then reopens before completing', async () => {
        const events: string[] = [];
        const replacementOps = { engineKind: Promise.resolve('wasm') };
        let doc: any;
        const pagedOps = {
            engineKind: Promise.resolve('wasm'),
            writeToFile: async (filePath: string) => {
                events.push('write');
                assert.strictEqual(filePath, '/test/paged.db');
                assert.strictEqual(doc.connectionGeneration, 1);
                assert.strictEqual(doc.isReadOnlyMode, true, 'new mutations must be gated during replace');
                return { requiresReopen: true };
            },
            serializeDatabase: async () => {
                throw new Error('paged save must not fall back to a second merged export');
            }
        };
        doc = createDocBypassingFactory(
            pagedOps,
            createFileUri('/test/paged.db'),
            async () => {
                events.push('reopen');
                return { databaseOps: replacementOps, isReadOnly: false, storage: 'paged' };
            },
            { initialStorage: 'paged' }
        );

        await doc.save();

        assert.deepStrictEqual(events, ['write', 'reopen']);
        assert.strictEqual(doc.databaseOperations, replacementOps);
        assert.strictEqual(doc.isReadOnlyMode, false);
        assert.strictEqual(doc.connectionGeneration, 1);
    });

    it('save: records no file for a document whose open recorded none', async () => {
        const ops = {
            engineKind: Promise.resolve('wasm'),
            writeToFile: async () => ({ requiresReopen: false, installed: { dev: 1n, ino: 5n } })
        };
        const doc = createDocBypassingFactory(ops, createFileUri('/test/unrecorded.db'));
        try {
            assert.strictEqual(doc.openedFrom, undefined);
            await doc.save();
            assert.strictEqual(doc.openedFrom, undefined);
        } finally {
            doc.dispose();
        }
    });

    it('save: reopens a paged document only on the file its save left', async () => {
        for (const [file, adopted] of [['7:10', false], ['7:9', true]] as const) {
            let disposed = 0;
            const replacementOps = { engineKind: Promise.resolve('wasm') };
            const pagedOps = {
                engineKind: Promise.resolve('wasm'),
                writeToFile: async () => ({ requiresReopen: true, installed: { dev: 7n, ino: 9n } })
            };
            const doc = createDocBypassingFactory(pagedOps, createFileUri('/test/paged-installed.db'), undefined, {
                initialStorage: 'paged',
                connectionFactory: async () => ({
                    workerMethods: { [Symbol.dispose]: () => { disposed++; } },
                    establishConnection: async () => ({ databaseOps: replacementOps, isReadOnly: false, storage: 'paged', file })
                })
            });
            try {
                if (adopted) {
                    await doc.save();
                    assert.strictEqual(doc.databaseOperations, replacementOps);
                    assert.strictEqual(doc.isReadOnlyMode, false);
                    assert.strictEqual(disposed, 0);
                } else {
                    await assert.rejects(doc.save(), /^Error: The database was saved, but its path now leads to another file than the one just saved\. Reload opens the file there now\.$/);
                    assert.notStrictEqual(doc.databaseOperations, replacementOps);
                    assert.strictEqual(doc.isReadOnlyMode, true);
                    assert.strictEqual(disposed, 1);
                }
            } finally {
                doc.dispose();
            }
        }
    });

    it('saveAs: reopens a document whose own file it replaced only on the file the save left', async () => {
        for (const [file, adopted] of [['3:5', false], ['3:4', true]] as const) {
            const replacementOps = { engineKind: Promise.resolve('native') };
            const ops = {
                engineKind: Promise.resolve('native'),
                writeToFile: async () => ({ requiresReopen: true, installed: { dev: 3n, ino: 4n } })
            };
            const doc = createDocBypassingFactory(
                ops,
                createFileUri('/test/own-file.db'),
                async () => ({ databaseOps: replacementOps, isReadOnly: false, file })
            );
            try {
                const saving = doc.saveAs(createFileUri('/test/own-file-alias.db'), undefined);
                if (adopted) {
                    await saving;
                    assert.strictEqual(doc.databaseOperations, replacementOps);
                } else {
                    // The file was saved: the message says so, and that the path leads elsewhere now.
                    await assert.rejects(saving, (error: Error) =>
                        /^The database was saved, but its path now leads to another file than the one just saved\./.test(error.message));
                    assert.notStrictEqual(doc.databaseOperations, replacementOps);
                }
            } finally {
                doc.dispose();
            }
        }
    });

    it('save: drains a deferred atomic batch before advancing the connection generation', async () => {
        const mutationStarted = createDeferred<void>();
        const finishMutation = createDeferred<void>();
        const events: string[] = [];
        let liveValue = 'before';
        let savedValue = 'before';
        const rawOps = {
            engineKind: Promise.resolve('wasm' as const),
            // The grid's edits first read the kind of their table.
            executeQuery: async (sql: string) => {
                assert.strictEqual(sql, MAIN_TABLE_KIND_SQL);
                return [{ headers: ['type'], rows: [['table']] }];
            },
            updateCellBatch: async () => {
                events.push('mutation-start');
                mutationStarted.resolve();
                await finishMutation.promise;
                liveValue = 'after';
                events.push('mutation-finish');
                return [{
                    rowId: 1,
                    columnName: 'value',
                    priorValue: 'before',
                    newValue: 'after',
                    operation: 'set' as const
                }];
            },
            ping: async () => {
                events.push('drain');
                return true;
            },
            writeToFile: async () => {
                events.push('write');
                savedValue = liveValue;
                return { requiresReopen: true };
            }
        };
        const replacementOps = {
            engineKind: Promise.resolve('wasm' as const),
            ping: async () => true
        };
        const contentChanges: unknown[] = [];
        const doc = createDocBypassingFactory(
            serializeOperations(rawOps as any),
            createFileUri('/test/paged-deferred-edit.db'),
            async () => ({ databaseOps: replacementOps, isReadOnly: false, storage: 'paged' }),
            { initialStorage: 'paged' }
        );
        doc.onDidChangeContent((event: unknown) => contentChanges.push(event));

        const editPromise = doc.hostBridge.updateCellBatch(
            'keyed',
            [{ rowId: 1, column: 'value', value: 'after' }],
            'Deferred batch'
        );
        await mutationStarted.promise;
        const savePromise = doc.save();
        await new Promise(resolve => setImmediate(resolve));
        assert.strictEqual(
            doc.isReadOnlyMode,
            false,
            'the connection generation must remain valid while the tracked mutation drains'
        );
        await assert.rejects(
            doc.runTrackedMutation(async () => 'late mutation'),
            /temporarily read-only.*save is in progress/i
        );
        finishMutation.resolve();

        await editPromise;
        await savePromise;

        assert.strictEqual(savedValue, 'after');
        assert.deepStrictEqual(events, ['mutation-start', 'mutation-finish', 'drain', 'write']);
        assert.strictEqual(doc.databaseOperations, replacementOps);
        assert.strictEqual((await doc.getDesktopTestState()).dirty, false);
        assert.strictEqual(contentChanges.length, 1, 'the saved edit must remain represented in history');
    });

    it('save: rejects undo for the whole paged replacement window', async () => {
        const writeStarted = createDeferred<void>();
        const finishWrite = createDeferred<void>();
        let undoCalls = 0;
        const replacementOps = {
            engineKind: Promise.resolve('wasm' as const),
            ping: async () => true
        };
        const doc = createDocBypassingFactory(
            {
                engineKind: Promise.resolve('wasm' as const),
                ping: async () => true,
                writeToFile: async () => {
                    writeStarted.resolve();
                    await finishWrite.promise;
                    return { requiresReopen: true };
                },
                undoModification: async () => { undoCalls++; }
            },
            createFileUri('/test/paged-undo-gate.db'),
            async () => ({ databaseOps: replacementOps, isReadOnly: false, storage: 'paged' }),
            { initialStorage: 'paged' }
        );
        let undo: (() => Promise<void>) | undefined;
        doc.onDidChange((event: { undo(): Promise<void> }) => { undo = event.undo; });
        doc.recordModification({
            label: 'Update before save',
            description: 'Update keyed.value',
            modificationType: 'cell_update',
            targetTable: 'keyed',
            targetRowId: 1,
            targetColumn: 'value',
            priorValue: 'before',
            newValue: 'after'
        });

        const savePromise = doc.save();
        await writeStarted.promise;
        await assert.rejects(undo!(), /temporarily read-only.*save is in progress/i);
        assert.strictEqual(undoCalls, 0);

        finishWrite.resolve();
        await savePromise;
        assert.strictEqual((await doc.getDesktopTestState()).dirty, false);
    });

    it('save: a concurrent paged save cannot thaw the active save owner', async () => {
        const writeStarted = createDeferred<void>();
        const finishWrite = createDeferred<void>();
        let writeCalls = 0;
        const replacementOps = {
            engineKind: Promise.resolve('wasm' as const),
            ping: async () => true
        };
        const doc = createDocBypassingFactory(
            {
                engineKind: Promise.resolve('wasm' as const),
                ping: async () => true,
                writeToFile: async () => {
                    writeCalls++;
                    writeStarted.resolve();
                    await finishWrite.promise;
                    return { requiresReopen: true };
                }
            },
            createFileUri('/test/paged-concurrent-save.db'),
            async () => ({ databaseOps: replacementOps, isReadOnly: false, storage: 'paged' }),
            { initialStorage: 'paged' }
        );

        const firstSave = doc.save();
        await writeStarted.promise;
        await assert.rejects(doc.save(), /document is read-only|save is already in progress/i);
        assert.strictEqual(doc.isReadOnlyMode, true);
        assert.strictEqual(writeCalls, 1);

        finishWrite.resolve();
        await firstSave;
        assert.strictEqual(doc.isReadOnlyMode, false);
    });

    it('save: always reconnects after a successful same-path paged write', async () => {
        const events: string[] = [];
        let serializeCalled = false;
        const replacementOps = { engineKind: Promise.resolve('wasm') };
        const pagedOps = {
            engineKind: Promise.resolve('wasm'),
            writeToFile: async () => {
                events.push('write');
                // Same-path save owns the active base regardless of metadata.
                return { requiresReopen: false };
            },
            serializeDatabase: async () => {
                serializeCalled = true;
                return new Uint8Array();
            }
        };
        const doc = createDocBypassingFactory(
            pagedOps,
            createFileUri('/test/paged-no-reopen.db'),
            async () => {
                events.push('reopen');
                return { databaseOps: replacementOps, isReadOnly: false, storage: 'paged' };
            },
            { initialStorage: 'paged' }
        );

        await doc.save();

        assert.strictEqual(serializeCalled, false);
        assert.deepStrictEqual(events, ['write', 'reopen']);
        assert.strictEqual(doc.databaseOperations, replacementOps);
        assert.strictEqual(doc.isReadOnlyMode, false);
        assert.strictEqual(doc.connectionGeneration, 1);
    });

    it('save: surfaces a paged mid-transaction refusal without buffer fallback', async () => {
        const midEditError = new Error(
            'Cannot save while a database transaction is open; retry after the edit completes.'
        );
        let serializeCalled = false;
        let reconnectCalled = false;
        const doc = createDocBypassingFactory(
            {
                engineKind: Promise.resolve('wasm'),
                writeToFile: async () => { throw midEditError; },
                serializeDatabase: async () => {
                    serializeCalled = true;
                    return new Uint8Array();
                }
            },
            createFileUri('/test/paged-mid-edit.db'),
            async () => {
                reconnectCalled = true;
                throw new Error('must not reconnect when no rename occurred');
            },
            { initialStorage: 'paged' }
        );

        await assert.rejects(doc.save(), midEditError);

        assert.strictEqual(serializeCalled, false);
        assert.strictEqual(reconnectCalled, false);
        assert.strictEqual(doc.isReadOnlyMode, false, 'failed export must leave the overlay editable');
        assert.strictEqual(doc.connectionGeneration, 1, 'in-flight pre-save mutations remain invalidated');
    });

    it('save: preserves the dirty paged overlay after a base-generation TOCTOU failure', async () => {
        const baseChangedError = new Error(
            'The database base changed while the paged save was in progress.'
        );
        let serializeCalled = false;
        let reconnectCalled = false;
        const pagedOps = {
            engineKind: Promise.resolve('wasm'),
            writeToFile: async () => { throw baseChangedError; },
            serializeDatabase: async () => {
                serializeCalled = true;
                return new Uint8Array();
            }
        };
        const doc = createDocBypassingFactory(
            pagedOps,
            createFileUri('/test/paged-base-changed.db'),
            async () => {
                reconnectCalled = true;
                throw new Error('must not reconnect when the active base was not replaced');
            },
            { initialStorage: 'paged' }
        );
        doc.recordModification({
            label: 'Unsaved paged update',
            description: 'Update items.value',
            modificationType: 'cell_update',
            targetTable: 'items',
            targetRowId: 1,
            targetColumn: 'value',
            priorValue: 'before',
            newValue: 'after'
        });

        await assert.rejects(doc.save(), baseChangedError);

        const state = await doc.getDesktopTestState();
        assert.strictEqual(serializeCalled, false, 'TOCTOU refusal must not materialize a fallback image');
        assert.strictEqual(reconnectCalled, false, 'an unchanged target must not reconnect');
        assert.strictEqual(doc.databaseOperations, pagedOps, 'the original overlay engine must remain active');
        assert.strictEqual(state.storage, 'paged');
        assert.strictEqual(state.dirty, true, 'the rejected save must not checkpoint overlay edits');
        assert.strictEqual(state.readOnly, false, 'the original overlay must become editable again');
        assert.strictEqual(doc.connectionGeneration, 1, 'in-flight pre-save mutations remain invalidated');
    });

    for (const operation of ['save', 'saveAs'] as const) {
        it(`${operation}: cancellation aborts a paged write and releases the mutation barrier`, async () => {
            const writerStarted = createDeferred<void>();
            const releaseWriter = createDeferred<void>();
            let receivedSignal: AbortSignal | undefined;
            let reconnectCalls = 0;
            let cancellationListener: (() => void) | undefined;
            let cancelled = false;
            const token = {
                get isCancellationRequested() { return cancelled; },
                onCancellationRequested(listener: () => void) {
                    cancellationListener = listener;
                    return { dispose() { cancellationListener = undefined; } };
                }
            } as any;
            const pagedOps = {
                engineKind: Promise.resolve('wasm' as const),
                ping: async () => true,
                writeToFile: async (_filePath: string, signal?: AbortSignal) => {
                    receivedSignal = signal;
                    writerStarted.resolve();
                    await releaseWriter.promise;
                    signal?.throwIfAborted();
                    return { requiresReopen: operation === 'save' };
                },
                serializeDatabase: async () => {
                    throw new Error('cancelled paged save must not use a whole-image fallback');
                }
            };
            const doc = createDocBypassingFactory(
                pagedOps,
                createFileUri('/test/paged-cancel.db'),
                async () => {
                    reconnectCalls++;
                    return {
                        databaseOps: { engineKind: Promise.resolve('wasm' as const) },
                        isReadOnly: false,
                        storage: 'paged'
                    };
                },
                { initialStorage: 'paged' }
            );
            doc.recordModification({
                label: 'Unsaved paged update',
                description: 'Update items.value',
                modificationType: 'cell_update',
                targetTable: 'items',
                targetRowId: 1,
                targetColumn: 'value',
                priorValue: 'before',
                newValue: 'after'
            });

            const pending = operation === 'save'
                ? doc.save(token)
                : doc.saveAs(createFileUri('/test/paged-cancel-copy.db'), token);
            await writerStarted.promise;
            cancelled = true;
            cancellationListener?.();
            releaseWriter.resolve();

            await assert.rejects(
                pending,
                (error: Error) => error.name === 'Canceled'
            );
            assert.strictEqual(receivedSignal?.aborted, true);
            assert.strictEqual(reconnectCalls, 0);
            assert.strictEqual(doc.databaseOperations, pagedOps);
            const state = await doc.getDesktopTestState();
            assert.strictEqual(state.storage, 'paged');
            assert.strictEqual(state.dirty, true);
            assert.strictEqual(state.readOnly, false);
            assert.strictEqual(
                await doc.runTrackedMutation(async () => 'mutation admitted'),
                'mutation admitted'
            );
        });
    }

    for (const operation of ['save', 'saveAs'] as const) {
        it(`${operation}: Reload recovers a paged session after rename succeeds but reconnect fails`, async () => {
            const replacementOps = {
                engineKind: Promise.resolve('wasm' as const),
                ping: async () => true
            };
            let reconnectCalls = 0;
            const doc = createDocBypassingFactory(
                {
                    engineKind: Promise.resolve('wasm' as const),
                    ping: async () => true,
                    writeToFile: async () => ({ requiresReopen: true }),
                    serializeDatabase: async () => {
                        throw new Error('paged recovery must not materialize a fallback image');
                    }
                },
                createFileUri('/test/paged-recovery.db'),
                async () => {
                    reconnectCalls++;
                    if (reconnectCalls === 1) {
                        throw new Error('synthetic post-rename reconnect failure');
                    }
                    return { databaseOps: replacementOps, isReadOnly: false, storage: 'paged' };
                },
                { initialStorage: 'paged' }
            );

            const save = operation === 'save'
                ? () => doc.save()
                : () => doc.saveAs(createFileUri('/test/paged-recovery-alias.db'), undefined);
            await assert.rejects(save, /database was saved.*reload the document/i);
            await assert.rejects(
                doc.runTrackedMutation(async () => 'ordinary mutation'),
                /temporarily read-only.*save is in progress/i
            );

            const refreshed = await doc.hostBridge.refreshFile();
            assert.strictEqual(refreshed.connected, true);
            assert.strictEqual(doc.databaseOperations, replacementOps);
            assert.strictEqual(doc.isReadOnlyMode, false);
            assert.strictEqual(
                await doc.runTrackedMutation(async () => 'mutations restored'),
                'mutations restored'
            );
            assert.strictEqual(reconnectCalls, 2);
        });
    }

    it('saveAs: writes a paged merged image directly without reopening the base', async () => {
        let writtenPath: string | undefined;
        let serializeCalled = false;
        let reconnectCalled = false;
        const doc = createDocBypassingFactory(
            {
                engineKind: Promise.resolve('wasm'),
                writeToFile: async (filePath: string) => {
                    assert.strictEqual(doc.isReadOnlyMode, true);
                    assert.strictEqual(doc.connectionGeneration, 1);
                    writtenPath = filePath;
                    return { requiresReopen: false };
                },
                serializeDatabase: async () => {
                    serializeCalled = true;
                    throw new Error('paged Save As must not export twice');
                }
            },
            createFileUri('/test/paged.db'),
            async () => {
                reconnectCalled = true;
                throw new Error('Save As must not replace the active base');
            },
            { initialStorage: 'paged' }
        );

        await doc.saveAs(createFileUri('/test/paged-copy.db'), undefined);

        assert.strictEqual(writtenPath, '/test/paged-copy.db');
        assert.strictEqual(serializeCalled, false);
        assert.strictEqual(reconnectCalled, false);
        assert.strictEqual(doc.isReadOnlyMode, false);
        assert.strictEqual(doc.connectionGeneration, 1);
    });

    it('saveAs: reopens when the target resolves to the active paged base', async () => {
        const events: string[] = [];
        const replacementOps = { engineKind: Promise.resolve('wasm') };
        let doc: any;
        doc = createDocBypassingFactory(
            {
                engineKind: Promise.resolve('wasm'),
                writeToFile: async () => {
                    events.push('write');
                    assert.strictEqual(doc.isReadOnlyMode, true);
                    return { requiresReopen: true };
                },
                serializeDatabase: async () => {
                    throw new Error('paged Save As must not export twice');
                }
            },
            createFileUri('/test/paged.db'),
            async () => {
                events.push('reopen');
                return { databaseOps: replacementOps, isReadOnly: false, storage: 'paged' };
            },
            { initialStorage: 'paged' }
        );

        await doc.saveAs(createFileUri('/test/paged-alias.db'), undefined);

        assert.deepStrictEqual(events, ['write', 'reopen']);
        assert.strictEqual(doc.databaseOperations, replacementOps);
        assert.strictEqual(doc.isReadOnlyMode, false);
        assert.strictEqual(doc.connectionGeneration, 1);
    });

    it('saveAs: surfaces a paged mid-transaction refusal without buffer fallback', async () => {
        const midEditError = new Error(
            'Cannot save while a database transaction is open; retry after the edit completes.'
        );
        let serializeCalled = false;
        const doc = createDocBypassingFactory(
            {
                engineKind: Promise.resolve('wasm'),
                writeToFile: async () => { throw midEditError; },
                serializeDatabase: async () => {
                    serializeCalled = true;
                    return new Uint8Array();
                }
            },
            createFileUri('/test/paged.db'),
            async () => {},
            { initialStorage: 'paged' }
        );

        await assert.rejects(
            doc.saveAs(createFileUri('/test/paged-copy.db'), undefined),
            midEditError
        );
        assert.strictEqual(serializeCalled, false);
        assert.strictEqual(doc.isReadOnlyMode, false);
        assert.strictEqual(doc.connectionGeneration, 1);
    });

    it('saveAs: refuses a paged non-file target before stat, serialization, or write', async () => {
        const targetUri = createUri('vscode-vfs', '/github/user/repo/paged-copy.db');
        let writeToFileCalled = false;
        let serializeCalled = false;
        let statCalled = false;
        let workspaceWriteCalled = false;
        const doc = createDocBypassingFactory(
            {
                engineKind: Promise.resolve('wasm'),
                writeToFile: async () => { writeToFileCalled = true; },
                serializeDatabase: async () => {
                    serializeCalled = true;
                    return new Uint8Array();
                }
            },
            createFileUri('/test/paged.db'),
            async () => {},
            { initialStorage: 'paged' }
        );

        const originalFs = mockVscode.workspace.fs;
        Object.defineProperty(mockVscode.workspace, 'fs', {
            value: {
                ...originalFs,
                stat: async () => {
                    statCalled = true;
                    return { size: 1 };
                },
                writeFile: async () => { workspaceWriteCalled = true; }
            } as any,
            writable: true,
            configurable: true
        });

        try {
            await assert.rejects(
                () => doc.saveAs(targetUri, undefined),
                (error: Error) => {
                    assert.match(error.message, /non-file providers.*required streaming path/i);
                    assert.match(error.message, /save locally, then copy the file/i);
                    return true;
                }
            );
            assert.strictEqual(statCalled, false);
            assert.strictEqual(writeToFileCalled, false);
            assert.strictEqual(serializeCalled, false);
            assert.strictEqual(workspaceWriteCalled, false);
        } finally {
            Object.defineProperty(mockVscode.workspace, 'fs', {
                value: originalFs,
                writable: true,
                configurable: true
            });
        }
    });

    it('saveAs: never falls back to a truncating buffer write after atomic local failure', async () => {
        let serialized = false;
        const dbOps = {
            engineKind: Promise.resolve('wasm'),
            writeToFile: async () => { throw new Error('Simulated write failure'); },
            serializeDatabase: async () => {
                serialized = true;
                return new Uint8Array([1, 2, 3]);
            }
        };

        const doc = createDocBypassingFactory(dbOps);

        const targetUri = createFileUri('/test/target.sqlite');

        let statCalled = false;
        let writeFileCalled = false;

        const originalFs = mockVscode.workspace.fs;
        Object.defineProperty(mockVscode.workspace, 'fs', {
            value: {
                ...originalFs,
                stat: async () => {
                    statCalled = true;
                    return { size: 100 }; // Less than getFileSizeLimit()
                },
                writeFile: async (uri: any, content: any) => {
                    writeFileCalled = true;
                    assert.deepStrictEqual(content, new Uint8Array([1, 2, 3]));
                },
                readFile: async () => new Uint8Array([])
            } as any,
            writable: true,
            configurable: true
        });

        try {
            await assert.rejects(
                doc.saveAs(targetUri, undefined),
                /Failed to save database atomically: Simulated write failure/
            );
            assert.strictEqual(statCalled, false);
            assert.strictEqual(serialized, false);
            assert.strictEqual(writeFileCalled, false);
        } finally {
            Object.defineProperty(mockVscode.workspace, 'fs', {
                value: originalFs,
                writable: true,
                configurable: true
            });

        }
    });

    it('saveAs: treats a zero maxFileSize as unlimited in the buffer fallback', async () => {
        const bytes = new Uint8Array([1, 2, 3]);
        const dbOps = {
            engineKind: Promise.resolve('wasm'),
            writeToFile: async () => { throw new Error('force buffer fallback'); },
            serializeDatabase: async () => bytes
        };
        const doc = createDocBypassingFactory(dbOps);
        doc.getFileSizeLimit = () => 0;
        const targetUri = createUri('vscode-vfs', '/test/unlimited-copy.sqlite');
        let written: Uint8Array | undefined;

        const originalFs = mockVscode.workspace.fs;
        Object.defineProperty(mockVscode.workspace, 'fs', {
            value: {
                ...originalFs,
                stat: async () => ({ type: 1, ctime: 1, mtime: 1, size: 1 }),
                readFile: async () => new Uint8Array([0]),
                writeFile: async (_uri: unknown, content: Uint8Array) => { written = content; }
            } as any,
            writable: true,
            configurable: true
        });

        try {
            await doc.saveAs(targetUri, undefined);
            assert.deepStrictEqual(written, bytes);
        } finally {
            Object.defineProperty(mockVscode.workspace, 'fs', {
                value: originalFs,
                writable: true,
                configurable: true
            });
        }
    });

    it('saveAs: can persist an untitled in-memory database to a non-file provider', async () => {
        const bytes = new Uint8Array([4, 5, 6]);
        const sourceUri = createUri('untitled', '/new.sqlite');
        const targetUri = createUri('vscode-vfs', '/repo/new.sqlite');
        const doc = createDocBypassingFactory({
            engineKind: Promise.resolve('wasm'),
            serializeDatabase: async () => bytes
        }, sourceUri);
        let targetStatCalls = 0;
        let written: Uint8Array | undefined;
        let renamed = false;
        const originalFs = mockVscode.workspace.fs;
        Object.defineProperty(mockVscode.workspace, 'fs', {
            value: {
                ...originalFs,
                stat: async (uri: any) => {
                    if (uri.toString() === targetUri.toString()) targetStatCalls++;
                    const error = new Error('target does not exist');
                    (error as any).code = 'FileNotFound';
                    throw error;
                },
                writeFile: async (uri: any, content: Uint8Array) => {
                    assert.notStrictEqual(uri.toString(), targetUri.toString());
                    written = content;
                },
                rename: async (from: any, to: any) => {
                    assert.notStrictEqual(from.toString(), targetUri.toString());
                    assert.strictEqual(to, targetUri);
                    renamed = true;
                }
            } as any,
            writable: true,
            configurable: true
        });

        try {
            await doc.saveAs(targetUri, undefined);
            assert.strictEqual(targetStatCalls, 2);
            assert.deepStrictEqual(written, bytes);
            assert.strictEqual(renamed, true);
        } finally {
            Object.defineProperty(mockVscode.workspace, 'fs', {
                value: originalFs,
                writable: true,
                configurable: true
            });
        }
    });

    for (const way of ['saveAs', 'save'] as const) {
        it(`${way}: writes no database to a workspace name that has none where a journal or a log that holds something is already beside it`, async () => {
            const target = '/repo/new.db';
            const journal = new Uint8Array(1024).fill(1);
            const image = new Uint8Array([4, 5, 6]);
            const originalFs = mockVscode.workspace.fs;
            // What was thrown, and whether the image was then under the name; nothing is ever written by a refused save.
            const outcome = async (beside: Record<string, Uint8Array>, stat?: (at: string) => unknown) => {
                const files = new Map(Object.entries(beside).map(([suffix, bytes]) => [target + suffix, bytes]));
                const missing = () => Object.assign(new Error('not there'), { code: 'FileNotFound' });
                let writes = 0;
                const doc = createDocBypassingFactory({
                    engineKind: Promise.resolve('wasm'),
                    serializeDatabase: async () => image
                }, createUri('vscode-vfs', way === 'save' ? target : '/repo/source.db'));
                Object.defineProperty(mockVscode.workspace, 'fs', {
                    value: {
                        ...originalFs,
                        stat: async ({ path: at }: { path: string }) => {
                            const answer = stat?.(at);
                            if (answer) return answer;
                            const found = files.get(at);
                            if (!found) throw missing();
                            return { type: 1, ctime: 1, mtime: 1, size: found.length };
                        },
                        readFile: async ({ path: at }: { path: string }) => files.get(at) ?? files.get(target)!,
                        writeFile: async ({ path: at }: { path: string }, bytes: Uint8Array) => { writes++; files.set(at, bytes); },
                        rename: async (from: { path: string }, to: { path: string }) => { files.set(to.path, files.get(from.path)!); files.delete(from.path); },
                        delete: async ({ path: at }: { path: string }) => { files.delete(at); }
                    } as any,
                    writable: true,
                    configurable: true
                });
                try {
                    const error = await (way === 'save' ? doc.save(undefined) : doc.saveAs(createUri('vscode-vfs', target), undefined)).then(() => undefined, (reason: Error) => reason);
                    if (!error) return files.get(target) === image ? 'written' : 'lost';
                    assert.strictEqual(writes, 0, error.message);
                    return error.message;
                } finally {
                    Object.defineProperty(mockVscode.workspace, 'fs', { value: originalFs, writable: true, configurable: true });
                }
            };
            const refusal = (suffix: string) => `The database was not saved as '/repo/new.db': '/repo/new.db${suffix}' is already there, and SQLite would take it as part of the new file. `
                + 'Move it away if no other database needs it, or use Save As to another name.';
            assert.strictEqual(await outcome({ '-journal': journal }), refusal('-journal'));
            assert.strictEqual(await outcome({ '-wal': new Uint8Array(33) }), refusal('-wal'));
            assert.strictEqual(await outcome({ '': new Uint8Array(0), '-journal': journal }), refusal('-journal'), 'an empty file has the name');
            assert.strictEqual(await outcome({ '': new Uint8Array(64), '-journal': journal }), refusal('-journal'), 'a file that is no database has the name');
            // By SQLite's own rules these hold nothing.
            assert.strictEqual(await outcome({}), 'written');
            assert.strictEqual(await outcome({ '-journal': new Uint8Array(1024), '-wal': new Uint8Array(32) }), 'written');
            // A file system that cannot say what is beside the name, or that finds a file by something other than its path.
            assert.strictEqual(await outcome({}, at => {
                if (/-(journal|wal)$/.test(at)) throw Object.assign(new Error('refused'), { code: 'NoPermissions' });
            }), 'written');
            assert.strictEqual(await outcome({ '': new Uint8Array(1024) }, () => ({ type: 1, ctime: 1, mtime: 1, size: 1024 })), 'written');
        });
    }

    it('writes a read-only view whose journal holds a transaction only to another file: not by Save, nor by Save As over its own', async () => {
        const bytes = new Uint8Array([7, 8, 9]);
        const sourceUri = createUri('vscode-vfs', '/repo/main.db');
        const targetUri = createUri('vscode-vfs', '/repo/copy.db');
        const doc = createDocBypassingFactory({
            engineKind: Promise.resolve('wasm'),
            serializeDatabase: async () => bytes
        }, sourceUri, undefined, { initialReadOnly: true, recoveredView: true });
        const written: string[] = [];
        let content: Uint8Array | undefined;
        const originalFs = mockVscode.workspace.fs;
        Object.defineProperty(mockVscode.workspace, 'fs', {
            value: {
                ...originalFs,
                stat: async () => { throw Object.assign(new Error('not there'), { code: 'FileNotFound' }); },
                writeFile: async (uri: any, data: Uint8Array) => { written.push(uri.toString()); content = data; },
                rename: async (_from: any, to: any) => { written.push(`rename ${to.toString()}`); }
            } as any,
            writable: true,
            configurable: true
        });
        try {
            await assert.rejects(doc.save(undefined), /Document is read-only/);
            await assert.rejects(
                doc.saveAs(createUri('vscode-vfs', '/repo/main.db'), undefined),
                /is shown read-only from a copy, because its rollback journal holds a transaction\. Save it with Save As to another file\./
            );
            assert.strictEqual(written.length, 0);
            await doc.saveAs(targetUri, undefined);
            assert.deepStrictEqual(content, bytes);
            assert.ok(written.includes(`rename ${targetUri.toString()}`));
            assert.ok(!written.some(at => at.includes('main.db')));
        } finally {
            Object.defineProperty(mockVscode.workspace, 'fs', { value: originalFs, writable: true, configurable: true });
        }
    });

    it('writes a database reached through a link its file system does not resolve only to another file: not by Save, nor by Save As over its own', async () => {
        const bytes = new Uint8Array([7, 8, 9]);
        const sourceUri = createUri('vscode-remote', '/repo/linked.db');
        const targetUri = createUri('vscode-remote', '/repo/copy.db');
        const doc = createDocBypassingFactory({
            engineKind: Promise.resolve('wasm'),
            serializeDatabase: async () => bytes
        }, sourceUri, undefined, { initialReadOnly: true, throughLink: true });
        const written: string[] = [];
        let content: Uint8Array | undefined;
        const originalFs = mockVscode.workspace.fs;
        Object.defineProperty(mockVscode.workspace, 'fs', {
            value: {
                ...originalFs,
                stat: async () => { throw Object.assign(new Error('not there'), { code: 'FileNotFound' }); },
                writeFile: async (uri: any, data: Uint8Array) => { written.push(uri.toString()); content = data; },
                rename: async (_from: any, to: any) => { written.push(`rename ${to.toString()}`); }
            } as any,
            writable: true,
            configurable: true
        });
        try {
            await assert.rejects(doc.save(undefined), /Document is read-only/);
            await assert.rejects(
                doc.saveAs(createUri('vscode-remote', '/repo/linked.db'), undefined),
                /is shown read-only, because it is reached through a link whose target this file system does not show\. Save it with Save As to another file\./
            );
            assert.strictEqual(written.length, 0);
            await doc.saveAs(targetUri, undefined);
            assert.deepStrictEqual(content, bytes);
            assert.ok(written.includes(`rename ${targetUri.toString()}`));
            assert.ok(!written.some(at => at.includes('linked.db')));
        } finally {
            Object.defineProperty(mockVscode.workspace, 'fs', { value: originalFs, writable: true, configurable: true });
        }
    });

    it('save: refuses, as before, a workspace destination its file system marks as a link, writing nothing', async () => {
        const sourceUri = createUri('vscode-remote', '/repo/linked.db');
        const doc = createDocBypassingFactory({
            engineKind: Promise.resolve('wasm'),
            serializeDatabase: async () => new Uint8Array([1, 2, 3])
        }, sourceUri);
        const written: string[] = [];
        const originalFs = mockVscode.workspace.fs;
        Object.defineProperty(mockVscode.workspace, 'fs', {
            value: {
                ...originalFs,
                // VS Code's disk provider types a linked file File | SymbolicLink.
                stat: async () => ({ type: mockVscode.FileType.File | mockVscode.FileType.SymbolicLink, ctime: 1, mtime: 1, size: 3 }),
                readFile: async () => new Uint8Array([1, 2, 3]),
                writeFile: async (uri: any) => { written.push(uri.toString()); }
            } as any,
            writable: true,
            configurable: true
        });
        try {
            await assert.rejects(doc.save(undefined), /Cannot inspect the database destination before saving/);
            assert.deepStrictEqual(written, []);
        } finally {
            Object.defineProperty(mockVscode.workspace, 'fs', { value: originalFs, writable: true, configurable: true });
        }
    });

    it('saveAs: reads an existing destination within the size limit, and compares a larger one by its stat', async () => {
        const sourceUri = createUri('vscode-vfs', '/repo/source.sqlite');
        const targetUri = createUri('vscode-vfs', '/repo/copy.sqlite');
        const originalFs = mockVscode.workspace.fs;
        try {
            const outcomes: Array<[number, number, number]> = [];
            for (const [limit, size] of [[1000, 5000], [0, DESTINATION_READ_CAP_BYTES + 1], [8000, 5000], [0, 5000]]) {
                const doc = createDocBypassingFactory({
                    engineKind: Promise.resolve('wasm'),
                    serializeDatabase: async () => new Uint8Array(3)
                }, sourceUri);
                doc.getFileSizeLimit = () => limit;
                let reads = 0;
                Object.defineProperty(mockVscode.workspace, 'fs', {
                    value: {
                        ...originalFs,
                        stat: async () => ({ type: 1, ctime: 1, mtime: 1, size }),
                        readFile: async () => { reads++; return new Uint8Array(size); },
                        writeFile: async () => {},
                        delete: async () => {}
                    } as any,
                    writable: true,
                    configurable: true
                });
                await doc.saveAs(targetUri, undefined);
                outcomes.push([limit, size, reads]);
            }
            // Read twice where it is read: before the save and right before the write.
            assert.deepStrictEqual(outcomes, [[1000, 5000, 0], [0, DESTINATION_READ_CAP_BYTES + 1, 0], [8000, 5000, 2], [0, 5000, 2]]);
        } finally {
            Object.defineProperty(mockVscode.workspace, 'fs', { value: originalFs, writable: true, configurable: true });
        }
    });

    it('saveAs: enforces maxFileSize against the serialized image, not stale source metadata', async () => {
        const sourceUri = createUri('vscode-vfs', '/repo/source.sqlite');
        const targetUri = createUri('vscode-vfs', '/repo/copy.sqlite');
        const doc = createDocBypassingFactory({
            engineKind: Promise.resolve('wasm'),
            serializeDatabase: async () => new Uint8Array(9)
        }, sourceUri);
        doc.getFileSizeLimit = () => 8;
        let writeCalled = false;
        const originalFs = mockVscode.workspace.fs;
        Object.defineProperty(mockVscode.workspace, 'fs', {
            value: {
                ...originalFs,
                stat: async () => ({ type: 1, ctime: 1, mtime: 1, size: 1 }),
                readFile: async () => new Uint8Array([0]),
                writeFile: async () => { writeCalled = true; }
            } as any,
            writable: true,
            configurable: true
        });

        try {
            await assert.rejects(
                () => doc.saveAs(targetUri, undefined),
                /Database too large for copy operation/
            );
            assert.strictEqual(writeCalled, false);
        } finally {
            Object.defineProperty(mockVscode.workspace, 'fs', {
                value: originalFs,
                writable: true,
                configurable: true
            });
        }
    });

    it('targets its URI and retains a pending instant-commit save after the VS Code save API fails', async t => {
        const doc = createDocBypassingFactory({
            engineKind: Promise.resolve('wasm'),
            serializeDatabase: async () => new Uint8Array()
        });
        let attempts = 0;
        const save = t.mock.method(mockVscode.workspace, 'save', async (uri: vscode.Uri) => {
            assert.strictEqual(uri, doc.uri);
            attempts++;
            if (attempts === 1) throw new Error('provider write failed');
            return uri;
        });

        await assert.rejects(() => doc.triggerSave(), /provider write failed/);
        assert.strictEqual(doc.hasPendingSave, true);

        await doc.triggerSave();
        assert.strictEqual(doc.hasPendingSave, false);
        assert.strictEqual(save.mock.callCount(), 2);
    });

    it('keeps an instant-commit retry pending when VS Code reports no saved resource', async t => {
        const doc = createDocBypassingFactory({ engineKind: Promise.resolve('wasm') });
        const save = t.mock.method(mockVscode.workspace, 'save', async () => undefined);
        await assert.rejects(() => doc.triggerSave(), /could not save/i);
        assert.strictEqual(doc.hasPendingSave, true);
        assert.strictEqual(save.mock.callCount(), 1);
    });

    it('does not let an older successful save clear a newer failed request', async t => {
        const doc = createDocBypassingFactory({ engineKind: Promise.resolve('wasm') });
        const earlier = createDeferred<vscode.Uri | undefined>();
        let attempts = 0;
        t.mock.method(mockVscode.workspace, 'save', () => ++attempts === 1
            ? earlier.promise : Promise.resolve(undefined));
        const first = doc.triggerSave();
        await assert.rejects(() => doc.triggerSave(), /could not save/i);
        earlier.resolve(doc.uri);
        await first;
        assert.strictEqual(doc.hasPendingSave, true);
    });

    it('does not let an older manual save clear a newer failed request', async t => {
        const writeStarted = createDeferred<void>();
        const finishWrite = createDeferred<void>();
        const doc = createDocBypassingFactory({
            engineKind: Promise.resolve('wasm'),
            writeToFile: async () => {
                writeStarted.resolve();
                await finishWrite.promise;
            }
        });
        t.mock.method(mockVscode.workspace, 'save', async () => undefined);
        const manual = doc.save();
        await writeStarted.promise;
        await assert.rejects(() => doc.triggerSave(), /could not save/i);
        finishWrite.resolve();
        await manual;
        assert.strictEqual(doc.hasPendingSave, true);
    });

    it('backup honors a pre-cancelled hot-exit request without writing state', async () => {
        const doc = createDocBypassingFactory({
            engineKind: Promise.resolve('wasm'),
            serializeDatabase: async () => new Uint8Array()
        });
        let writes = 0;
        const originalFs = mockVscode.workspace.fs;
        Object.defineProperty(mockVscode.workspace, 'fs', {
            value: {
                ...originalFs,
                writeFile: async () => { writes++; }
            } as any,
            writable: true,
            configurable: true
        });
        const cancelled = {
            isCancellationRequested: true,
            onCancellationRequested: () => ({ dispose() {} })
        } as any;

        try {
            await assert.rejects(
                () => doc.backup(createUri('vscode-userdata', '/backups/cancelled.db'), cancelled),
                (error: Error) => error.name === 'Canceled'
            );
            assert.strictEqual(writes, 0);
        } finally {
            Object.defineProperty(mockVscode.workspace, 'fs', {
                value: originalFs,
                writable: true,
                configurable: true
            });
        }
    });

    it('save: never falls back to a truncating buffer write after atomic local failure', async () => {
        let serialized = false;
        const dbOps = {
            engineKind: Promise.resolve('wasm'),
            writeToFile: async () => { throw new Error('Simulated write failure'); },
            serializeDatabase: async () => {
                serialized = true;
                return new Uint8Array([1, 2, 3]);
            }
        };

        const doc = createDocBypassingFactory(dbOps);

        let writeFileCalled = false;

        const originalFs = mockVscode.workspace.fs;
        Object.defineProperty(mockVscode.workspace, 'fs', {
            value: {
                ...originalFs,
                stat: async () => {
                    return { size: 100 };
                },
                writeFile: async (uri: any, content: any) => {
                    writeFileCalled = true;
                    assert.deepStrictEqual(content, new Uint8Array([1, 2, 3]));
                },
                readFile: async () => new Uint8Array([])
            } as any,
            writable: true,
            configurable: true
        });

        try {
            await assert.rejects(
                doc.save(),
                /Failed to save database atomically: Simulated write failure/
            );
            assert.strictEqual(serialized, false);
            assert.strictEqual(writeFileCalled, false);
        } finally {
            Object.defineProperty(mockVscode.workspace, 'fs', {
                value: originalFs,
                writable: true,
                configurable: true
            });

        }
    });

    it('save: serializes and writes WASM database content for non-file URI', async () => {
        const sourceUri = createUri('vscode-vfs', '/github/user/repo/test.db');
        let serializeCallCount = 0;
        let serializeArgCount = -1;
        let writeFileCalled = false;
        const written: string[] = [];

        const dbOps = {
            engineKind: Promise.resolve('wasm'),
            writeToFile: async () => { throw new Error('writeToFile should not be called for non-file URIs'); },
            // Capture call count + arity so the test fails if save() regresses to passing a
            // filename argument instead of the cancellation signal.
            serializeDatabase: async (...args: unknown[]) => {
                serializeCallCount++;
                serializeArgCount = args.length;
                return new Uint8Array([4, 5, 6]);
            }
        };

        const doc = createDocBypassingFactory(dbOps, sourceUri);

        const originalFs = mockVscode.workspace.fs;
        Object.defineProperty(mockVscode.workspace, 'fs', {
            value: {
                ...originalFs,
                writeFile: async (uri: any, content: any) => {
                    writeFileCalled = true;
                    written.push(uri.toString());
                    assert.deepStrictEqual(content, new Uint8Array([4, 5, 6]));
                },
                readFile: async () => new Uint8Array([])
            } as any,
            writable: true,
            configurable: true
        });

        try {
            await doc.save();

            assert.strictEqual(serializeCallCount, 1, 'serializeDatabase should be called exactly once');
            assert.strictEqual(serializeArgCount, 1, 'serializeDatabase should receive the save AbortSignal');
            assert.strictEqual(writeFileCalled, true, 'fs.writeFile should be called');
            // A complete sibling copy first, then the existing destination in place.
            assert.strictEqual(written.length, 2);
            assert.notStrictEqual(written[0], sourceUri.toString());
            assert.strictEqual(written[1], sourceUri.toString());
        } finally {
            Object.defineProperty(mockVscode.workspace, 'fs', {
                value: originalFs,
                writable: true,
                configurable: true
            });
        }
    });

    it('save: preserves the existing non-file database when a provider partially writes then rejects', async () => {
        const sourceUri = createUri('vscode-vfs', '/github/user/repo/test.db');
        const originalBytes = new Uint8Array([9, 9, 9]);
        const resources = new Map<string, Uint8Array>([[sourceUri.toString(), originalBytes]]);
        const deleted: string[] = [];
        let renameCalled = false;
        const doc = createDocBypassingFactory({
            engineKind: Promise.resolve('wasm'),
            serializeDatabase: async () => new Uint8Array([4, 5, 6])
        }, sourceUri);

        const originalFs = mockVscode.workspace.fs;
        Object.defineProperty(mockVscode.workspace, 'fs', {
            value: {
                ...originalFs,
                stat: async (uri: any) => {
                    const bytes = resources.get(uri.toString());
                    if (!bytes) {
                        const error = new Error('missing');
                        (error as any).code = 'FileNotFound';
                        throw error;
                    }
                    return { type: 1, ctime: 1, mtime: 1, size: bytes.byteLength };
                },
                readFile: async (uri: any) => resources.get(uri.toString())!,
                writeFile: async (uri: any) => {
                    resources.set(uri.toString(), new Uint8Array([4]));
                    throw new Error('provider failed after truncating its write target');
                },
                rename: async () => { renameCalled = true; },
                delete: async (uri: any) => {
                    deleted.push(uri.toString());
                    resources.delete(uri.toString());
                }
            } as any,
            writable: true,
            configurable: true
        });

        try {
            await assert.rejects(
                () => doc.save(),
                /provider failed after truncating its write target/
            );
            assert.deepStrictEqual(resources.get(sourceUri.toString()), originalBytes);
            assert.strictEqual(renameCalled, false);
            assert.strictEqual(deleted.length, 1, 'the partial sibling temporary must be cleaned');
        } finally {
            Object.defineProperty(mockVscode.workspace, 'fs', {
                value: originalFs,
                writable: true,
                configurable: true
            });
        }
    });

    it('save: names the complete sibling copy when the non-file destination write fails', async () => {
        const sourceUri = createUri('vscode-vfs', '/github/user/repo/test.db');
        const image = new Uint8Array([4, 5, 6]);
        const resources = new Map<string, Uint8Array>([[sourceUri.toString(), new Uint8Array([9, 9, 9])]]);
        const doc = createDocBypassingFactory({
            engineKind: Promise.resolve('wasm'),
            serializeDatabase: async () => image
        }, sourceUri);

        const originalFs = mockVscode.workspace.fs;
        Object.defineProperty(mockVscode.workspace, 'fs', {
            value: {
                ...originalFs,
                stat: async (uri: any) => {
                    const bytes = resources.get(uri.toString());
                    if (!bytes) {
                        const error = new Error('missing');
                        (error as any).code = 'FileNotFound';
                        throw error;
                    }
                    return { type: 1, ctime: 1, mtime: 1, size: bytes.byteLength };
                },
                readFile: async (uri: any) => resources.get(uri.toString())!,
                writeFile: async (uri: any, content: Uint8Array) => {
                    if (uri.toString() === sourceUri.toString()) {
                        resources.set(uri.toString(), new Uint8Array([4]));
                        throw new Error('provider failed while writing the destination');
                    }
                    resources.set(uri.toString(), content);
                },
                delete: async (uri: any) => { resources.delete(uri.toString()); }
            } as any,
            writable: true,
            configurable: true
        });

        try {
            const error = await doc.save().then(() => undefined, (reason: unknown) => reason);
            assert.ok(error instanceof Error);
            // VS Code shows this message after the provider wrapper, which only disarms link syntax.
            const shown = (plainNotificationError(error) as Error).message;
            const siblings = [...resources.keys()].filter(key => key !== sourceUri.toString());
            assert.strictEqual(siblings.length, 1, 'the complete copy must remain');
            assert.match(shown, /^Failed to save database: /);
            assert.ok(shown.includes(siblings[0]), shown);
            assert.deepStrictEqual(resources.get(siblings[0]), image);
        } finally {
            Object.defineProperty(mockVscode.workspace, 'fs', {
                value: originalFs,
                writable: true,
                configurable: true
            });
        }
    });

    it('saveAs: refuses to overwrite a non-file destination changed while the snapshot is staged', async () => {
        const sourceUri = createUri('untitled', '/new.sqlite');
        const targetUri = createUri('vscode-vfs', '/repo/copy.sqlite');
        const targetKey = targetUri.toString();
        let targetGeneration = { type: 1, ctime: 1, mtime: 1, size: 3 };
        let stagedUri: any;
        let renameCalled = false;
        let deleted = false;
        const doc = createDocBypassingFactory({
            engineKind: Promise.resolve('wasm'),
            serializeDatabase: async () => new Uint8Array([4, 5, 6])
        }, sourceUri);

        const originalFs = mockVscode.workspace.fs;
        Object.defineProperty(mockVscode.workspace, 'fs', {
            value: {
                ...originalFs,
                stat: async (uri: any) => {
                    if (uri.toString() === targetKey) return targetGeneration;
                    return { type: 1, ctime: 2, mtime: 2, size: 3 };
                },
                readFile: async () => new Uint8Array([1, 2, 3]),
                writeFile: async (uri: any) => {
                    stagedUri = uri;
                    targetGeneration = { ...targetGeneration, mtime: 2 };
                },
                rename: async () => { renameCalled = true; },
                delete: async (uri: any) => {
                    assert.strictEqual(uri, stagedUri);
                    deleted = true;
                }
            } as any,
            writable: true,
            configurable: true
        });

        try {
            await assert.rejects(
                () => doc.saveAs(targetUri, undefined),
                /destination changed while the database was being saved/i
            );
            assert.strictEqual(renameCalled, false);
            assert.strictEqual(deleted, true);
        } finally {
            Object.defineProperty(mockVscode.workspace, 'fs', {
                value: originalFs,
                writable: true,
                configurable: true
            });
        }
    });

    it('saveAs: refuses a same-size non-file destination change with unchanged provider timestamps', async () => {
        const sourceUri = createUri('untitled', '/new.sqlite');
        const targetUri = createUri('vscode-vfs', '/repo/copy.sqlite');
        const targetKey = targetUri.toString();
        const unchangedStat = { type: 1, ctime: 1, mtime: 1, size: 3 };
        let targetBytes = new Uint8Array([1, 2, 3]);
        let stagedUri: any;
        let renameCalled = false;
        let deleted = false;
        const doc = createDocBypassingFactory({
            engineKind: Promise.resolve('wasm'),
            serializeDatabase: async () => new Uint8Array([4, 5, 6])
        }, sourceUri);

        const originalFs = mockVscode.workspace.fs;
        Object.defineProperty(mockVscode.workspace, 'fs', {
            value: {
                ...originalFs,
                stat: async () => unchangedStat,
                readFile: async (uri: any) => {
                    assert.strictEqual(uri.toString(), targetKey);
                    return targetBytes;
                },
                writeFile: async (uri: any) => {
                    stagedUri = uri;
                    // Model a provider whose metadata token does not change within
                    // its timestamp granularity while another writer replaces bytes.
                    targetBytes = new Uint8Array([9, 8, 7]);
                },
                rename: async () => { renameCalled = true; },
                delete: async (uri: any) => {
                    assert.strictEqual(uri, stagedUri);
                    deleted = true;
                }
            } as any,
            writable: true,
            configurable: true
        });

        try {
            await assert.rejects(
                () => doc.saveAs(targetUri, undefined),
                /destination changed while the database was being saved/i
            );
            assert.strictEqual(renameCalled, false);
            assert.strictEqual(deleted, true);
        } finally {
            Object.defineProperty(mockVscode.workspace, 'fs', {
                value: originalFs,
                writable: true,
                configurable: true
            });
        }
    });

    it('save: converts cancellation after a staged non-file write and removes the temporary', async () => {
        const sourceUri = createUri('vscode-vfs', '/repo/cancel.db');
        let cancelled = false;
        let cancellationListener: (() => void) | undefined;
        let renameCalled = false;
        let deleted = false;
        const token = {
            get isCancellationRequested() { return cancelled; },
            onCancellationRequested(listener: () => void) {
                cancellationListener = listener;
                return { dispose() { cancellationListener = undefined; } };
            }
        } as any;
        const doc = createDocBypassingFactory({
            engineKind: Promise.resolve('wasm'),
            serializeDatabase: async () => new Uint8Array([1, 2, 3])
        }, sourceUri);
        const originalFs = mockVscode.workspace.fs;
        Object.defineProperty(mockVscode.workspace, 'fs', {
            value: {
                ...originalFs,
                writeFile: async () => {
                    cancelled = true;
                    cancellationListener?.();
                },
                rename: async () => { renameCalled = true; },
                delete: async () => { deleted = true; }
            } as any,
            writable: true,
            configurable: true
        });

        try {
            await assert.rejects(
                () => doc.save(token),
                (error: Error) => error.name === 'Canceled'
            );
            assert.strictEqual(renameCalled, false);
            assert.strictEqual(deleted, true);
        } finally {
            Object.defineProperty(mockVscode.workspace, 'fs', {
                value: originalFs,
                writable: true,
                configurable: true
            });
        }
    });

    it('save: keeps failed non-file WASM writes uncommitted for backup and retry', async () => {
        const sourceUri = createUri('vscode-vfs', '/github/user/repo/test.db');
        let backupContent: Uint8Array | undefined;

        const dbOps = {
            engineKind: Promise.resolve('wasm'),
            serializeDatabase: async () => new Uint8Array([7, 8, 9])
        };

        const doc = createDocBypassingFactory(dbOps, sourceUri);
        doc.recordModification({
            label: 'Update Cell',
            description: 'Update items.name',
            modificationType: 'cell_update',
            targetTable: 'items',
            targetRowId: 1,
            targetColumn: 'name',
            newValue: 'after',
            priorValue: 'before'
        });

        const originalFs = mockVscode.workspace.fs;
        Object.defineProperty(mockVscode.workspace, 'fs', {
            value: {
                ...originalFs,
                writeFile: async (uri: any, content: any) => {
                    if (uri.scheme === sourceUri.scheme) {
                        throw new Error('NoPermissions: read-only filesystem');
                    }
                    backupContent = content;
                },
                readFile: async () => new Uint8Array([])
            } as any,
            writable: true,
            configurable: true
        });

        try {
            await assert.rejects(
                () => doc.save(),
                /NoPermissions: read-only filesystem/
            );

            await doc.backup(createUri('vscode-userdata', '/backups/test.db'), undefined);

            assert.ok(backupContent, 'backup should be written after failed save');
            const restored = ModificationTracker.deserialize(backupContent);
            const uncommitted = restored.getUncommittedEntries();
            assert.strictEqual(uncommitted.length, 1);
            assert.strictEqual(uncommitted[0].label, 'Update Cell');
        } finally {
            Object.defineProperty(mockVscode.workspace, 'fs', {
                value: originalFs,
                writable: true,
                configurable: true
            });
        }
    });

    describe('with the extension storage on this machine', () => {
        let storageFolder: string;
        beforeEach(() => {
            storageFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-explorer-storage-'));
        });
        afterEach(() => {
            fs.rmSync(storageFolder, { recursive: true, force: true });
        });

        const storageUri = () => ({ ...mockVscode.Uri.file(storageFolder), scheme: 'vscode-userdata' });
        const copies = () => {
            const folder = path.join(storageFolder, 'workspace-save-copies');
            return fs.existsSync(folder) ? fs.readdirSync(folder).map(name => path.join(folder, name)) : [];
        };
        const providerOver = (resources: Map<string, Uint8Array>, writeFile: (uri: any, content: Uint8Array) => Promise<void>) => ({
            ...mockVscode.workspace.fs,
            stat: async (uri: any) => {
                const bytes = resources.get(uri.toString());
                if (!bytes) {
                    const error = new Error('missing');
                    (error as any).code = 'FileNotFound';
                    throw error;
                }
                return { type: 1, ctime: 1, mtime: 1, size: bytes.byteLength };
            },
            readFile: async (uri: any) => resources.get(uri.toString())!,
            writeFile,
            delete: async (uri: any) => { resources.delete(uri.toString()); }
        });
        const withProvider = async (provider: unknown, run: () => Promise<void>) => {
            const originalFs = mockVscode.workspace.fs;
            Object.defineProperty(mockVscode.workspace, 'fs', { value: provider, writable: true, configurable: true });
            try {
                await run();
            } finally {
                Object.defineProperty(mockVscode.workspace, 'fs', { value: originalFs, writable: true, configurable: true });
            }
        };

        it('save: keeps the complete copy of a non-file database there when the destination write fails', async () => {
            const sourceUri = createUri('vscode-vfs', '/github/user/repo/test.db');
            const image = new Uint8Array([4, 5, 6]);
            const resources = new Map<string, Uint8Array>([[sourceUri.toString(), new Uint8Array([9, 9, 9])]]);
            const doc = createDocBypassingFactory({
                engineKind: Promise.resolve('wasm'),
                serializeDatabase: async () => image
            }, sourceUri);
            doc.viewerProvider.context.globalStorageUri = storageUri();

            await withProvider(providerOver(resources, async (uri, content) => {
                if (uri.toString() === sourceUri.toString()) {
                    resources.set(uri.toString(), new Uint8Array([4]));
                    throw new Error('provider failed while writing the destination');
                }
                resources.set(uri.toString(), content);
            }), async () => {
                const error = await doc.save().then(() => undefined, (reason: unknown) => reason);
                assert.ok(error instanceof Error);
                const shown = (plainNotificationError(error) as Error).message;
                const kept = copies();
                assert.strictEqual(kept.length, 1, 'the complete copy must remain');
                assert.match(shown, /^Failed to save database: /);
                assert.ok(shown.includes(path.basename(kept[0])), shown);
                assert.deepStrictEqual(new Uint8Array(fs.readFileSync(kept[0])), image);
                assert.deepStrictEqual([...resources.keys()], [sourceUri.toString()]);
            });
        });

        it('saveAs: writes an existing non-file destination in place after a copy there', async () => {
            const sourceUri = createUri('untitled', '/new.sqlite');
            const targetUri = createUri('vscode-vfs', '/repo/copy.sqlite');
            const image = new Uint8Array([4, 5, 6]);
            const resources = new Map<string, Uint8Array>([[targetUri.toString(), new Uint8Array([1, 2, 3])]]);
            const written: Array<{ uri: string; length: number }> = [];
            let copiesDuringWrite: string[] = [];
            let besideBytes: Uint8Array | undefined;
            const doc = createDocBypassingFactory({
                engineKind: Promise.resolve('wasm'),
                serializeDatabase: async () => image
            }, sourceUri);
            doc.viewerProvider.context.globalStorageUri = storageUri();

            await withProvider(providerOver(resources, async (uri, content) => {
                written.push({ uri: uri.toString(), length: content.byteLength });
                if (uri.toString() === targetUri.toString()) copiesDuringWrite = copies();
                else besideBytes = content.slice();
                resources.set(uri.toString(), content);
            }), async () => {
                await doc.saveAs(targetUri, undefined);
                assert.strictEqual(written.length, 2);
                assert.notStrictEqual(written[0].uri, targetUri.toString());
                assert.deepStrictEqual(besideBytes, new Uint8Array(image.byteLength), "the file beside the destination holds zeros of the image's length");
                assert.deepStrictEqual(written[1], { uri: targetUri.toString(), length: image.byteLength });
                assert.strictEqual(copiesDuringWrite.length, 1);
                assert.deepStrictEqual(copies(), []);
                assert.deepStrictEqual([...resources.keys()], [targetUri.toString()]);
                assert.deepStrictEqual(resources.get(targetUri.toString()), image);
            });
        });

        it('save and Save As: write the error of a failed non-file save, and the errors it came from, to the output channel', async () => {
            const lines: string[] = [];
            const { DatabaseDocument: LoggingDocument } = loadBrowserDatabaseModel({
                browser: false,
                outputChannel: { appendLine: line => lines.push(line) }
            });
            const sourceUri = createUri('vscode-vfs', '/github/user/repo/test.db');
            const otherUri = createUri('vscode-vfs', '/github/user/repo/other.db');
            const resources = new Map<string, Uint8Array>([
                [sourceUri.toString(), new Uint8Array([9, 9, 9])],
                [otherUri.toString(), new Uint8Array([8, 8, 8])]
            ]);
            const doc = createDocBypassingFactory({
                engineKind: Promise.resolve('wasm'),
                serializeDatabase: async () => new Uint8Array([7, 8, 9])
            }, sourceUri, undefined, { documentClass: LoggingDocument });
            // Neither the extension storage nor the temporary folder can take the copy.
            const blocked = path.join(storageFolder, 'not-a-folder');
            fs.writeFileSync(blocked, '');
            doc.viewerProvider.context.globalStorageUri = { ...mockVscode.Uri.file(blocked), scheme: 'vscode-userdata' };
            const saved = { TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP };
            Object.assign(process.env, { TMPDIR: blocked, TEMP: blocked, TMP: blocked });
            try {
                await withProvider(providerOver(resources, async (uri, content) => {
                    resources.set(uri.toString(), content);
                }), async () => {
                    // Save As passes the error on as it is; save shows it in its own message.
                    const refusal = await doc.saveAs(otherUri, undefined).then(() => undefined, (reason: unknown) => reason);
                    assert.ok(refusal instanceof Error);
                    assert.match(refusal.message, /^No private copy of the database could be made in .* or in the temporary folder; the database was not changed\.$/);
                    assert.ok(refusal.cause instanceof Error);
                    const logged = [`[Save] Not saved: ${refusal.message}`, `[Save] Caused by: ${refusal.cause.message}`];
                    // Lines that say where the copy went may come first.
                    const failure = () => lines.filter(line => /^\[Save\] (Not saved|Caused by): /.test(line));
                    assert.deepStrictEqual(failure(), logged);

                    lines.length = 0;
                    await assert.rejects(() => doc.save(), (error: Error) => error.message === `Failed to save database: ${refusal.message}`
                        && (error.cause as Error | undefined)?.message === refusal.message);
                    assert.deepStrictEqual(failure(), logged);
                    assert.deepStrictEqual(resources.get(sourceUri.toString()), new Uint8Array([9, 9, 9]));
                    assert.deepStrictEqual(resources.get(otherUri.toString()), new Uint8Array([8, 8, 8]));
                });
            } finally {
                for (const [key, value] of Object.entries(saved)) {
                    if (value === undefined) delete process.env[key];
                    else process.env[key] = value;
                }
            }
        });

        it('saveAs: says once, without the credentials its address carries, that a destination past the size limit was compared by its stat', async () => {
            const sourceUri = createUri('vscode-vfs', '/repo/source.sqlite');
            const said: string[][] = [];
            for (const [name, address] of [
                ['with credentials', 'vscode-vfs://userpart:passpart@host.example/repo/copy.sqlite?token=querypart&x=1'],
                ['plain', 'vscode-vfs://host.example/repo/copy.sqlite']
            ]) {
                const lines: string[] = [];
                const { DatabaseDocument: LoggingDocument } = loadBrowserDatabaseModel({
                    browser: false,
                    outputChannel: { appendLine: line => lines.push(line) }
                });
                const doc = createDocBypassingFactory({
                    engineKind: Promise.resolve('wasm'),
                    serializeDatabase: async () => new Uint8Array(3)
                }, sourceUri, undefined, { documentClass: LoggingDocument });
                doc.getFileSizeLimit = () => 1000;
                const target = { ...createUri('vscode-vfs', '/repo/copy.sqlite'), toString: () => address, with: (changes: { path?: string }) => createUri('vscode-vfs', changes.path ?? '/repo/copy.sqlite') };
                // The instance the document loaded above uses.
                (Module.createRequire(databaseModelPath)('./atomicWorkspaceWrite') as typeof import('../../src/atomicWorkspaceWrite')).comparedByStat.told = false;
                const originalFs = mockVscode.workspace.fs;
                Object.defineProperty(mockVscode.workspace, 'fs', {
                    value: {
                        ...originalFs,
                        stat: async () => ({ type: 1, ctime: 1, mtime: 1, size: 5000 }),
                        readFile: async () => { throw new Error('not read'); },
                        writeFile: async () => {},
                        delete: async () => {}
                    } as any,
                    writable: true,
                    configurable: true
                });
                try {
                    await doc.saveAs(target as any, undefined);
                } finally {
                    Object.defineProperty(mockVscode.workspace, 'fs', { value: originalFs, writable: true, configurable: true });
                }
                said.push([name, ...lines.filter(line => line.includes('compared with what it held by its size'))]);
            }
            assert.deepStrictEqual(said, [
                ['with credentials', '[Save] A destination larger than 1000 bytes is compared with what it held by its size, times and permissions, not by its contents (said once per session): vscode-vfs://***@host.example/repo/copy.sqlite?***'],
                ['plain', '[Save] A destination larger than 1000 bytes is compared with what it held by its size, times and permissions, not by its contents (said once per session): vscode-vfs://host.example/repo/copy.sqlite']
            ]);
        });

        it('save: writes the errors a provider gives to the output channel without the credentials they carry', async () => {
            const lines: string[] = [];
            const { DatabaseDocument: LoggingDocument } = loadBrowserDatabaseModel({
                browser: false,
                outputChannel: { appendLine: line => lines.push(line) }
            });
            const sourceUri = createUri('vscode-vfs', '/github/user/repo/test.db');
            const resources = new Map<string, Uint8Array>([[sourceUri.toString(), new Uint8Array([9, 9, 9])]]);
            const doc = createDocBypassingFactory({
                engineKind: Promise.resolve('wasm'),
                serializeDatabase: async () => new Uint8Array([7, 8, 9])
            }, sourceUri, undefined, { documentClass: LoggingDocument });
            doc.viewerProvider.context.globalStorageUri = storageUri();
            const secrets = ['userpart:passpart', 'querypart', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlcGFydA',
                'ghp_abcdefghijklmnopqrstuvwxyz0123456789', 'bearerpart0123456789', 'apikeypart'];
            const providerText = 'Unable to write https://userpart:passpart@storage.example/db/test.db?sig=querypart&x=1 ' +
                `(token ${secrets[2]}, ${secrets[3]}, Authorization: Bearer ${secrets[4]}, api_key=${secrets[5]}) at /github/user/repo/test.db`;
            await withProvider(providerOver(resources, async (uri, content) => {
                if (uri.toString() === sourceUri.toString()) throw new Error(providerText);
                resources.set(uri.toString(), content);
            }), async () => {
                await assert.rejects(() => doc.save());
                const logged = lines.filter(line => line.startsWith('[Save]')).join('\n');
                assert.match(logged, /(Not saved|Caused by): .*Unable to write https:\/\/\S*storage\.example\/db\/test\.db.* at \/github\/user\/repo\/test\.db/,
                    'the provider\'s text reaches the channel with its host, path and words');
                for (const secret of secrets) assert.ok(!logged.includes(secret), `the channel holds no ${secret}`);
            });
        });

        it('save: writes each line about where the copy went to the output channel, with the error only where there is one', { skip: process.platform !== 'darwin' }, async t => {
            const lines: string[] = [];
            const { DatabaseDocument: LoggingDocument } = loadBrowserDatabaseModel({
                browser: false,
                outputChannel: { appendLine: line => lines.push(line) }
            });
            const sourceUri = createUri('vscode-vfs', '/github/user/repo/test.db');
            const resources = new Map<string, Uint8Array>([[sourceUri.toString(), new Uint8Array([9, 9, 9])]]);
            const doc = createDocBypassingFactory({
                engineKind: Promise.resolve('wasm'),
                serializeDatabase: async () => new Uint8Array([7, 8, 9])
            }, sourceUri, undefined, { documentClass: LoggingDocument });
            // No program that reads access entries is on this machine.
            const childProcess = require('node:child_process') as typeof import('node:child_process');
            const spawn = childProcess.spawnSync;
            t.mock.method(childProcess, 'spawnSync', ((program: string, ...rest: unknown[]) => (['/bin/ls', '/bin/chmod', '/usr/bin/ruby'].includes(program)
                ? { pid: 0, output: null, stdout: '', stderr: '', status: null, signal: null, error: Object.assign(new Error(`spawnSync ${program} ENOENT`), { code: 'ENOENT' }) }
                : (spawn as (...all: unknown[]) => unknown)(program, ...rest))) as typeof spawn);
            const temporary = path.join(storageFolder, 'temporary');
            fs.mkdirSync(temporary, { mode: 0o700 });
            const saved = { TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP };
            Object.assign(process.env, { TMPDIR: temporary, TEMP: temporary, TMP: temporary });
            try {
                await withProvider(providerOver(resources, async (uri, content) => {
                    resources.set(uri.toString(), content);
                }), async () => {
                    doc.viewerProvider.context.globalStorageUri = storageUri();
                    await doc.save();
                    assert.deepStrictEqual(resources.get(sourceUri.toString()), new Uint8Array([7, 8, 9]));
                    assert.deepStrictEqual(lines.filter(line => line.startsWith('[Save] ')), [
                        `[Save] The access entries of ${path.join(storageFolder, 'workspace-save-copies')} could not be read: no program that reads them can be started; its mode decides`
                    ]);

                    // The control: a line with an error after it. The storage cannot take the copy.
                    lines.length = 0;
                    const blocked = path.join(storageFolder, 'not-a-folder');
                    fs.writeFileSync(blocked, '');
                    doc.viewerProvider.context.globalStorageUri = { ...mockVscode.Uri.file(blocked), scheme: 'vscode-userdata' };
                    resources.set(sourceUri.toString(), new Uint8Array([9, 9, 9]));
                    await doc.save();
                    assert.deepStrictEqual(resources.get(sourceUri.toString()), new Uint8Array([7, 8, 9]));
                    const own = path.join(fs.realpathSync.native(temporary), `sqlite-explorer-copies-${process.geteuid!()}`);
                    const made = lines.filter(line => line.startsWith(`[Save] The copy of the database is made in ${own} (`));
                    assert.strictEqual(made.length, 1, lines.join('\n'));
                    assert.match(made[0], /\(ENOTDIR: not a directory, mkdir .*\)$/);
                    assert.ok(lines.includes(`[Save] The access entries of ${own} could not be read: no program that reads them can be started; its mode decides`), lines.join('\n'));
                });
            } finally {
                for (const [key, value] of Object.entries(saved)) {
                    if (value === undefined) delete process.env[key];
                    else process.env[key] = value;
                }
            }
        });

        it('save: reports a refused non-file write with the same message and keeps no copy', async () => {
            const sourceUri = createUri('vscode-vfs', '/github/user/repo/test.db');
            const resources = new Map<string, Uint8Array>([[sourceUri.toString(), new Uint8Array([9, 9, 9])]]);
            const doc = createDocBypassingFactory({
                engineKind: Promise.resolve('wasm'),
                serializeDatabase: async () => new Uint8Array([7, 8, 9])
            }, sourceUri);
            doc.viewerProvider.context.globalStorageUri = storageUri();

            await withProvider(providerOver(resources, async (uri, content) => {
                if (uri.scheme === sourceUri.scheme) throw new Error('NoPermissions: read-only filesystem');
                resources.set(uri.toString(), content);
            }), async () => {
                await assert.rejects(
                    () => doc.save(),
                    (error: Error) => error.message === 'Failed to save database: NoPermissions: read-only filesystem'
                );
                assert.deepStrictEqual(copies(), []);
                assert.deepStrictEqual([...resources.keys()], [sourceUri.toString()]);
                assert.deepStrictEqual(resources.get(sourceUri.toString()), new Uint8Array([9, 9, 9]));
            });
        });
    });

    it('save: does not checkpoint edits recorded while writeFile is still pending', async () => {
        const sourceUri = createUri('vscode-vfs', '/github/user/repo/test.db');
        let resolveWrite: () => void = () => {};
        let markWriteStarted: () => void = () => {};
        const writeMayFinish = new Promise<void>(resolve => {
            resolveWrite = resolve;
        });
        const writeStarted = new Promise<void>(resolve => {
            markWriteStarted = resolve;
        });

        const firstModification = {
            label: 'First Update',
            description: 'Update first item',
            modificationType: 'cell_update' as const,
            targetTable: 'items',
            targetRowId: 1,
            targetColumn: 'name',
            priorValue: 'before',
            newValue: 'after'
        };
        const concurrentModification = {
            label: 'Concurrent Update',
            description: 'Update concurrent item',
            modificationType: 'cell_update' as const,
            targetTable: 'items',
            targetRowId: 2,
            targetColumn: 'name',
            priorValue: 'old',
            newValue: 'new'
        };
        let discardedModifications: unknown[] | undefined;

        const dbOps = {
            engineKind: Promise.resolve('wasm'),
            serializeDatabase: async () => new Uint8Array([7, 8, 9]),
            discardModifications: async (mods: unknown[]) => {
                discardedModifications = mods;
            }
        };

        const doc = createDocBypassingFactory(dbOps, sourceUri);
        doc.recordModification(firstModification);

        const originalFs = mockVscode.workspace.fs;
        Object.defineProperty(mockVscode.workspace, 'fs', {
            value: {
                ...originalFs,
                // The sibling copy and then the destination; both wait here.
                writeFile: async (_uri: any, content: any) => {
                    assert.deepStrictEqual(content, new Uint8Array([7, 8, 9]));
                    markWriteStarted();
                    await writeMayFinish;
                },
                readFile: async () => new Uint8Array([])
            } as any,
            writable: true,
            configurable: true
        });

        try {
            const savePromise = doc.save();
            await writeStarted;

            doc.recordModification(concurrentModification);
            resolveWrite();
            await savePromise;

            await doc.revert(undefined);

            assert.deepStrictEqual(discardedModifications, [concurrentModification]);
        } finally {
            Object.defineProperty(mockVscode.workspace, 'fs', {
                value: originalFs,
                writable: true,
                configurable: true
            });
        }
    });

    it('save: stays dirty when undo shrinks the timeline while writeFile is still pending', async () => {
        const sourceUri = createUri('vscode-vfs', '/github/user/repo/test.db');
        let resolveWrite: () => void = () => {};
        let markWriteStarted: () => void = () => {};
        const writeMayFinish = new Promise<void>(resolve => {
            resolveWrite = resolve;
        });
        const writeStarted = new Promise<void>(resolve => {
            markWriteStarted = resolve;
        });

        const firstModification = {
            label: 'First Update',
            description: 'Update first item',
            modificationType: 'cell_update' as const,
            targetTable: 'items',
            targetRowId: 1,
            targetColumn: 'name',
            priorValue: 'before-a',
            newValue: 'after-a'
        };
        const undoneModification = {
            label: 'Second Update',
            description: 'Update second item',
            modificationType: 'cell_update' as const,
            targetTable: 'items',
            targetRowId: 2,
            targetColumn: 'name',
            priorValue: 'before-b',
            newValue: 'after-b'
        };
        let undoSecondUpdate: (() => Promise<void>) | undefined;
        let discardedModifications: unknown[] | undefined;

        const dbOps = {
            engineKind: Promise.resolve('wasm'),
            serializeDatabase: async () => new Uint8Array([10, 11, 12]),
            undoModification: async (modification: unknown) => {
                assert.strictEqual(modification, undoneModification);
            },
            discardModifications: async (mods: unknown[]) => {
                discardedModifications = mods;
            }
        };

        const doc = createDocBypassingFactory(dbOps, sourceUri);
        doc.recordModification(firstModification);
        doc.onDidChange((modification: any) => {
            if (modification.label === 'Second Update') {
                undoSecondUpdate = modification.undo;
            }
        });
        doc.recordModification(undoneModification);
        assert.ok(undoSecondUpdate, 'second update undo action should be emitted');

        const originalFs = mockVscode.workspace.fs;
        Object.defineProperty(mockVscode.workspace, 'fs', {
            value: {
                ...originalFs,
                // The sibling copy and then the destination; both wait here.
                writeFile: async (_uri: any, content: any) => {
                    assert.deepStrictEqual(content, new Uint8Array([10, 11, 12]));
                    markWriteStarted();
                    await writeMayFinish;
                },
                readFile: async () => new Uint8Array([])
            } as any,
            writable: true,
            configurable: true
        });

        try {
            const savePromise = doc.save();
            await writeStarted;

            await undoSecondUpdate!();
            resolveWrite();
            await savePromise;

            await doc.revert(undefined);

            assert.deepStrictEqual(discardedModifications, [firstModification]);
        } finally {
            Object.defineProperty(mockVscode.workspace, 'fs', {
                value: originalFs,
                writable: true,
                configurable: true
            });
        }
    });

    it('save: stays dirty when undo shrinks the timeline while file writeToFile is still pending', async () => {
        const sourceUri = createFileUri('/test/db.sqlite');
        let resolveWrite: () => void = () => {};
        let markWriteStarted: () => void = () => {};
        const writeMayFinish = new Promise<void>(resolve => {
            resolveWrite = resolve;
        });
        const writeStarted = new Promise<void>(resolve => {
            markWriteStarted = resolve;
        });

        const firstModification = {
            label: 'First File Update',
            description: 'Update first file item',
            modificationType: 'cell_update' as const,
            targetTable: 'items',
            targetRowId: 1,
            targetColumn: 'name',
            priorValue: 'before-a',
            newValue: 'after-a'
        };
        const undoneModification = {
            label: 'Second File Update',
            description: 'Update second file item',
            modificationType: 'cell_update' as const,
            targetTable: 'items',
            targetRowId: 2,
            targetColumn: 'name',
            priorValue: 'before-b',
            newValue: 'after-b'
        };
        let undoSecondUpdate: (() => Promise<void>) | undefined;
        let discardedModifications: unknown[] | undefined;

        const dbOps = {
            engineKind: Promise.resolve('wasm'),
            writeToFile: async (filePath: string) => {
                assert.strictEqual(filePath, '/test/db.sqlite');
                markWriteStarted();
                await writeMayFinish;
            },
            serializeDatabase: async () => {
                throw new Error('serializeDatabase should not be called when file writeToFile succeeds');
            },
            undoModification: async (modification: unknown) => {
                assert.strictEqual(modification, undoneModification);
            },
            discardModifications: async (mods: unknown[]) => {
                discardedModifications = mods;
            }
        };

        const doc = createDocBypassingFactory(dbOps, sourceUri);
        doc.recordModification(firstModification);
        doc.onDidChange((modification: any) => {
            if (modification.label === 'Second File Update') {
                undoSecondUpdate = modification.undo;
            }
        });
        doc.recordModification(undoneModification);
        assert.ok(undoSecondUpdate, 'second update undo action should be emitted');

        const savePromise = doc.save();
        await writeStarted;

        await undoSecondUpdate!();
        resolveWrite();
        await savePromise;

        await doc.revert(undefined);

        assert.deepStrictEqual(discardedModifications, [firstModification]);
    });

    it('identifies view mutations on content changes from edits, undo, and redo', async () => {
        const applied: unknown[] = [];
        const modification = {
            label: 'Edit View',
            description: 'Edit report view',
            modificationType: 'view_edit' as const,
            targetTable: 'report_view'
        };
        const dbOps = {
            undoModification: async (entry: unknown) => assert.strictEqual(entry, modification),
            redoModification: async (entry: unknown) => assert.strictEqual(entry, modification)
        };
        const doc = createDocBypassingFactory(dbOps);
        let undo: (() => Promise<void>) | undefined;
        let redo: (() => Promise<void>) | undefined;
        doc.onDidChangeContent((event: any) => applied.push({
            modification: event.modification,
            direction: event.modificationDirection
        }));
        doc.onDidChange((event: any) => {
            undo = event.undo;
            redo = event.redo;
        });

        doc.recordExternalModification(modification);
        await undo!();
        await redo!();

        assert.deepStrictEqual(applied, [
            { modification, direction: 'forward' },
            { modification, direction: 'undo' },
            { modification, direction: 'forward' }
        ]);
    });

    it('surfaces the oversized-edit barrier while a later normal edit still undoes and redoes', async () => {
        const undoCalls: unknown[] = [];
        const redoCalls: unknown[] = [];
        const dbOps = {
            undoModification: async (entry: unknown) => { undoCalls.push(entry); },
            redoModification: async (entry: unknown) => { redoCalls.push(entry); }
        };
        const doc = createDocBypassingFactory(dbOps);
        const actions = new Map<string, { undo(): Promise<void>; redo(): Promise<void> }>();
        doc.onDidChange((event: any) => actions.set(event.label, event));

        const originalShowWarningMessage = mockVscode.window.showWarningMessage;
        const warnings: string[] = [];
        mockVscode.window.showWarningMessage = async (message?: string) => {
            warnings.push(String(message));
            return undefined;
        };
        try {
            doc.recordModification({
                label: 'Before Barrier',
                description: 'old edit',
                modificationType: 'cell_update'
            });
            doc.recordModification({
                label: 'Replace Oversized Cell',
                description: 'forward-only replacement',
                modificationType: 'cell_update',
                targetTable: 'items',
                targetRowId: 1,
                targetColumn: 'payload',
                newValue: 'bounded',
                undoPolicy: 'barrier'
            });
            const normal = {
                label: 'After Barrier',
                description: 'normal edit',
                modificationType: 'cell_update' as const,
                targetTable: 'items',
                targetRowId: 2,
                targetColumn: 'name',
                priorValue: 'a',
                newValue: 'b'
            };
            doc.recordModification(normal);

            await actions.get('After Barrier')!.undo();
            assert.deepStrictEqual(undoCalls, [normal]);

            await actions.get('Replace Oversized Cell')!.undo();
            assert.deepStrictEqual(undoCalls, [normal]);
            assert.strictEqual(warnings.length, 1);
            assert.match(warnings[0], /cannot be undone/i);
            assert.match(warnings[0], /oversized cell/i);

            await actions.get('After Barrier')!.redo();
            assert.deepStrictEqual(redoCalls, [normal]);
        } finally {
            mockVscode.window.showWarningMessage = originalShowWarningMessage;
        }
    });

    it('blocks backend edits at a saturated barrier segment, warns once, and resumes after Save', async () => {
        let backendCalls = 0;
        const dbOps = {
            engineKind: Promise.resolve('native' as const),
            executeQuery: async () => [],
            updateCellBatch: async () => {
                backendCalls++;
                return [{
                    rowId: 1,
                    columnName: 'value',
                    priorValue: 'before',
                    newValue: 'after',
                    operation: 'set' as const
                }];
            }
        };
        const doc = createDocBypassingFactory(dbOps);
        const warnings: string[] = [];
        const originalShowWarningMessage = mockVscode.window.showWarningMessage;
        mockVscode.window.showWarningMessage = async (message?: string) => {
            warnings.push(String(message));
            return undefined;
        };
        let backupContent: Uint8Array | undefined;
        const originalFs = mockVscode.workspace.fs;
        Object.defineProperty(mockVscode.workspace, 'fs', {
            value: {
                ...originalFs,
                writeFile: async (_uri: unknown, content: Uint8Array) => {
                    backupContent = content;
                }
            },
            writable: true,
            configurable: true
        });

        try {
            doc.recordModification({
                label: 'Barrier',
                description: 'forward-only replacement',
                modificationType: 'cell_update',
                undoPolicy: 'barrier'
            });
            for (let index = 0; index < 99; index++) {
                doc.recordModification({
                    label: `Later ${index}`,
                    description: `Later ${index}`,
                    modificationType: 'cell_update'
                });
            }

            await doc.backup(createUri('vscode-userdata', '/backups/saturated.db'), undefined);
            assert.ok(backupContent);
            const restored = ModificationTracker.deserialize<LabeledModification>(
                backupContent,
                100
            );
            assert.deepStrictEqual(
                restored.getUncommittedEntries().map(entry => entry.label),
                ['Barrier', ...Array.from({ length: 99 }, (_, index) => `Later ${index}`)]
            );

            await assert.rejects(
                doc.hostBridge.updateCellBatch(
                    'items',
                    [{ rowId: 1, column: 'value', value: 'after' }],
                    'Blocked edit'
                ),
                /undo history.*limit.*save.*before making more changes/i
            );
            assert.strictEqual(backendCalls, 0, 'the rejected edit must not reach SQLite');
            assert.strictEqual((await doc.getDesktopTestState()).dirty, true);
            assert.strictEqual(warnings.length, 1);
            assert.match(warnings[0], /undo history.*limit/i);
            assert.match(warnings[0], /save.*before making more changes/i);

            await doc.save();
            await doc.hostBridge.updateCellBatch(
                'items',
                [{ rowId: 1, column: 'value', value: 'after' }],
                'Allowed after Save'
            );
            assert.strictEqual(backendCalls, 1);
            assert.strictEqual(warnings.length, 1, 'one saturated segment emits one warning');
        } finally {
            mockVscode.window.showWarningMessage = originalShowWarningMessage;
            Object.defineProperty(mockVscode.workspace, 'fs', {
                value: originalFs,
                writable: true,
                configurable: true
            });
        }
    });

    it('admits only one concurrent backend edit when a barrier segment has one slot left', async () => {
        let backendCalls = 0;
        const dbOps = {
            engineKind: Promise.resolve('native' as const),
            executeQuery: async () => [],
            updateCellBatch: async (_table: string, updates: any[]) => {
                backendCalls++;
                return [{
                    rowId: updates[0].rowId,
                    columnName: updates[0].column,
                    priorValue: 'before',
                    newValue: updates[0].value,
                    operation: 'set' as const
                }];
            }
        };
        const doc = createDocBypassingFactory(dbOps);
        doc.recordModification({
            label: 'Barrier',
            description: 'forward-only replacement',
            modificationType: 'cell_update',
            undoPolicy: 'barrier'
        });
        for (let index = 0; index < 98; index++) {
            doc.recordModification({
                label: `Later ${index}`,
                description: `Later ${index}`,
                modificationType: 'cell_update'
            });
        }

        const outcomes = await Promise.allSettled([
            doc.hostBridge.updateCellBatch(
                'items',
                [{ rowId: 1, column: 'value', value: 'first' }],
                'First contender'
            ),
            doc.hostBridge.updateCellBatch(
                'items',
                [{ rowId: 2, column: 'value', value: 'second' }],
                'Second contender'
            )
        ]);

        assert.strictEqual(backendCalls, 1, 'the losing admission must stop before SQLite');
        assert.strictEqual(outcomes.filter(outcome => outcome.status === 'fulfilled').length, 1);
        const rejection = outcomes.find(outcome => outcome.status === 'rejected');
        assert.ok(rejection && rejection.status === 'rejected');
        assert.match(
            String(rejection.reason?.message ?? rejection.reason),
            /undo history.*limit.*save.*before making more changes/i
        );
    });

    it('refuses File Revert before an unsaved oversized-edit barrier can write a fake prior value', async () => {
        const discardCalls: unknown[][] = [];
        const doc = createDocBypassingFactory({
            discardModifications: async (entries: unknown[]) => { discardCalls.push(entries); }
        });
        doc.recordExternalModification({
            label: 'Replace Oversized Cell',
            description: 'forward-only replacement',
            modificationType: 'cell_update',
            targetTable: 'items',
            targetRowId: 1,
            targetColumn: 'payload',
            newValue: 'bounded',
            undoPolicy: 'barrier'
        });
        for (let index = 0; index < 10; index++) {
            doc.recordExternalModification({
                label: `Later edit ${index}`,
                description: `Later edit ${index}`,
                modificationType: 'cell_update',
                targetTable: 'items',
                targetRowId: index + 2,
                targetColumn: 'name',
                priorValue: 'before',
                newValue: 'after'
            });
        }

        const originalShowWarningMessage = mockVscode.window.showWarningMessage;
        const warnings: string[] = [];
        mockVscode.window.showWarningMessage = async (message?: string) => {
            warnings.push(String(message));
            return undefined;
        };
        try {
            await assert.rejects(
                doc.revert(undefined),
                /File Revert cannot cross an unsaved oversized-cell history barrier/
            );
            assert.deepStrictEqual(discardCalls, []);
            assert.strictEqual(warnings.length, 1);
            assert.match(warnings[0], /save the database first/i);
            assert.match(warnings[0], /prior value was not retained/i);
        } finally {
            mockVscode.window.showWarningMessage = originalShowWarningMessage;
        }
    });

    it('File Revert discards a persistent-PRAGMA barrier by reopening saved bytes', async () => {
        let discardCalls = 0;
        const originalOps = {
            engineKind: Promise.resolve('wasm' as const),
            discardModifications: async () => { discardCalls++; }
        };
        const replacementOps = { engineKind: Promise.resolve('wasm' as const) };
        const doc = createDocBypassingFactory(
            originalOps,
            createFileUri('/test/paged-pragma-revert.db'),
            async () => ({ databaseOps: replacementOps, isReadOnly: false, storage: 'paged' }),
            { initialStorage: 'paged' }
        );
        doc.recordModification({
            label: 'Change PRAGMA auto_vacuum',
            description: 'Set PRAGMA auto_vacuum',
            modificationType: 'pragma_update',
            targetPragma: 'auto_vacuum',
            priorValue: 0,
            newValue: 1,
            undoPolicy: 'barrier',
            undoBarrierKind: 'persistent_pragma'
        });
        assert.strictEqual((await doc.getDesktopTestState()).dirty, true);

        await doc.revert(undefined);

        assert.strictEqual(discardCalls, 0);
        assert.strictEqual(doc.databaseOperations, replacementOps);
        assert.strictEqual((await doc.getDesktopTestState()).dirty, false);
    });

    it('File Revert drains admitted history writes and rejects mutations admitted after exclusivity', async () => {
        const mutationStarted = createDeferred<void>();
        const finishMutation = createDeferred<void>();
        const modification: LabeledModification = {
            label: 'Racing edit',
            description: 'Racing edit',
            modificationType: 'row_insert',
            targetTable: 'items',
            targetRowId: 7,
            rowData: { value: 'racing' }
        };
        let discarded: ModificationEntry[] = [];
        const doc = createDocBypassingFactory({
            discardModifications: async (entries: ModificationEntry[]) => {
                discarded = entries;
            }
        });

        const admitted = doc.runTrackedMutation(async () => {
            mutationStarted.resolve();
            await finishMutation.promise;
            doc.recordExternalModification(modification);
        }, true);
        await mutationStarted.promise;
        const revert = doc.revert(undefined);
        const late = doc.runTrackedMutation(async () => 'late').then(
            (value: unknown) => ({ status: 'fulfilled' as const, value }),
            (reason: unknown) => ({ status: 'rejected' as const, reason })
        );
        await new Promise(resolve => setImmediate(resolve));
        assert.deepStrictEqual(discarded, [], 'Revert must wait for admitted history bookkeeping');

        finishMutation.resolve();
        await Promise.all([admitted, revert]);
        const lateResult = await late;

        assert.deepStrictEqual(discarded, [modification]);
        assert.strictEqual(lateResult.status, 'rejected');
        assert.match(String(lateResult.reason), /File Revert is in progress/i);
        assert.strictEqual((await doc.getDesktopTestState()).dirty, false);
    });

    it('invalidates every open view document after File Revert', async () => {
        const doc = createDocBypassingFactory({});
        const contentChanges: unknown[] = [];
        doc.onDidChangeContent((event: unknown) => contentChanges.push(event));

        await doc.revert(undefined);

        assert.deepStrictEqual(contentChanges, [{ invalidateAllViewDocuments: true }]);
    });

    it('replaces connection capabilities and invalidates view documents after Reload', async () => {
        const originalOps = { engineKind: Promise.resolve('wasm') };
        const replacementOps = { engineKind: Promise.resolve('wasm') };
        const connectionCalls: unknown[][] = [];
        const doc = createDocBypassingFactory(
            originalOps,
            createFileUri('/test/db.sqlite'),
            async (...args: unknown[]) => {
                connectionCalls.push(args);
                return { databaseOps: replacementOps, isReadOnly: true };
            }
        );
        const contentChanges: unknown[] = [];
        doc.onDidChangeContent((event: unknown) => contentChanges.push(event));

        const reloaded = await doc.reloadFromDisk();

        assert.strictEqual(reloaded, replacementOps);
        assert.strictEqual(doc.databaseOperations, replacementOps);
        assert.strictEqual(doc.isReadOnlyMode, true);
        assert.strictEqual(connectionCalls.length, 1);
        assert.deepStrictEqual(contentChanges, [{ invalidateAllViewDocuments: true }]);
    });

    it('keeps the active connection usable when a fresh Reload connection fails', async () => {
        const reloadError = new Error('replacement open failed');
        let activeUsable = true;
        let activeReconnectCalled = false;
        let activeDisposed = false;
        let failedReplacementDisposed = false;
        const originalOps = {
            engineKind: Promise.resolve('wasm' as const),
            executeQuery: async () => {
                if (!activeUsable) throw new Error('active connection was retired');
                return [];
            }
        };
        const doc = createDocBypassingFactory(
            originalOps,
            createFileUri('/test/reload-open-failure.db'),
            async () => {
                activeReconnectCalled = true;
                activeUsable = false;
                throw reloadError;
            },
            {
                activeWorkerMethods: {
                    [Symbol.dispose]: () => {
                        activeDisposed = true;
                        activeUsable = false;
                    }
                },
                connectionFactory: async () => ({
                    workerMethods: {
                        [Symbol.dispose]: () => { failedReplacementDisposed = true; }
                    },
                    establishConnection: async () => { throw reloadError; }
                })
            }
        );

        await assert.rejects(doc.reloadFromDisk(), error => error === reloadError);

        assert.strictEqual(doc.databaseOperations, originalOps);
        await assert.doesNotReject(() => originalOps.executeQuery());
        assert.strictEqual(activeReconnectCalled, false);
        assert.strictEqual(activeDisposed, false);
        assert.strictEqual(failedReplacementDisposed, true);
    });

    it('transfers worker ownership after a successful fresh Reload connection', async () => {
        let activeDisposed = 0;
        let replacementDisposed = 0;
        const originalOps = { engineKind: Promise.resolve('wasm' as const) };
        const replacementOps = { engineKind: Promise.resolve('wasm' as const) };
        const doc = createDocBypassingFactory(
            originalOps,
            createFileUri('/test/reload-worker-lifecycle.db'),
            async () => ({ databaseOps: replacementOps, isReadOnly: false }),
            {
                activeWorkerMethods: {
                    [Symbol.dispose]: () => { activeDisposed++; }
                },
                connectionFactory: async () => ({
                    workerMethods: {
                        [Symbol.dispose]: () => { replacementDisposed++; }
                    },
                    establishConnection: async () => ({
                        databaseOps: replacementOps,
                        isReadOnly: false
                    })
                })
            }
        );

        await doc.reloadFromDisk();

        assert.strictEqual(activeDisposed, 1);
        assert.strictEqual(replacementDisposed, 0);
        await doc.dispose();
        assert.strictEqual(replacementDisposed, 1);
    });

    it('disposes a fresh Reload connection that opens after the document is disposed', async () => {
        const replacementOpenStarted = createDeferred<void>();
        const finishReplacementOpen = createDeferred<void>();
        let activeDisposed = 0;
        let replacementDisposed = 0;
        const originalOps = { engineKind: Promise.resolve('wasm' as const) };
        const replacementOps = { engineKind: Promise.resolve('wasm' as const) };
        const doc = createDocBypassingFactory(
            originalOps,
            createFileUri('/test/dispose-during-reload.db'),
            async () => ({ databaseOps: replacementOps, isReadOnly: false }),
            {
                activeWorkerMethods: {
                    [Symbol.dispose]: () => { activeDisposed++; }
                },
                connectionFactory: async () => ({
                    workerMethods: {
                        [Symbol.dispose]: () => { replacementDisposed++; }
                    },
                    establishConnection: async () => {
                        replacementOpenStarted.resolve();
                        await finishReplacementOpen.promise;
                        return { databaseOps: replacementOps, isReadOnly: false };
                    }
                })
            }
        );

        const reload = doc.reloadFromDisk();
        await replacementOpenStarted.promise;
        await doc.dispose();
        finishReplacementOpen.resolve();

        await assert.rejects(reload, /disposed while reopening/i);
        assert.strictEqual(doc.databaseOperations, originalOps);
        assert.strictEqual(activeDisposed, 1);
        assert.strictEqual(replacementDisposed, 1);
    });

    it('reopens native SQLite so Reload observes an atomically replaced file inode', async () => {
        const originalOps = { engineKind: Promise.resolve('native' as const) };
        const replacementOps = { engineKind: Promise.resolve('native' as const) };
        let reconnectCalls = 0;
        const doc = createDocBypassingFactory(
            originalOps,
            createFileUri('/test/native-atomic-replacement.db'),
            async () => {
                reconnectCalls++;
                return { databaseOps: replacementOps, isReadOnly: false };
            }
        );

        const reloaded = await doc.reloadFromDisk();

        assert.strictEqual(reconnectCalls, 1);
        assert.strictEqual(reloaded, replacementOps);
        assert.strictEqual(doc.databaseOperations, replacementOps);
    });

    for (const invalidationKind of ['file identity', 'transaction recovery']) {
    it(`invalidates native document history and refuses stale Save until explicit Reload (${invalidationKind})`, async () => {
        const { DatabaseFileChangedError } = require('../../src/core/database-file-changed');
        const { DatabaseTransactionRecoveryError } = require('../../src/core/database-connection-invalidated');
        const changed = invalidationKind === 'file identity'
            ? new DatabaseFileChangedError()
            : new DatabaseTransactionRecoveryError('test cleanup');
        const invalidation = new vscode.EventEmitter<typeof changed>();
        const replacementOps = { engineKind: Promise.resolve('native' as const) };
        let reconnectCalls = 0;
        const doc = createDocBypassingFactory({
            engineKind: Promise.resolve('native' as const),
            executeQuery: async () => {
                invalidation.fire(changed);
                throw changed;
            }
        }, createFileUri('/test/native-stale-save.sqlite'), async () => {
            reconnectCalls++;
            return { databaseOps: replacementOps, isReadOnly: false };
        }, { onDidInvalidate: invalidation.event });
        doc.recordModification({ label: 'Old edit', modificationType: 'cell_update', targetTable: 'entries', targetRowId: 1, targetColumn: 'value', priorValue: 'before', newValue: 'after' });
        const changes: unknown[] = [];
        doc.onDidChangeContent((event: unknown) => changes.push(event));
        const generation = doc.connectionGeneration;

        await assert.rejects(doc.save(), error => error === changed);
        assert.strictEqual(doc.connectionGeneration, generation + 1);
        assert.strictEqual(doc.isReadOnlyMode, true);
        assert.strictEqual(doc.reloadRequiredReason, changed.message);
        assert.strictEqual((await doc.getDesktopTestState()).dirty, false);
        assert.deepStrictEqual(changes, [{ invalidateAllViewDocuments: true }]);
        assert.strictEqual(reconnectCalls, 0, 'invalidation must not automatically open another file');
        await assert.rejects(doc.ensureWritable(), /Reload Database/);
        await assert.rejects(doc.runTrackedMutation(async () => 'stale write'), /Reload Database/);

        await doc.reloadFromDisk();
        assert.strictEqual(doc.isReadOnlyMode, false);
        assert.strictEqual(doc.reloadRequiredReason, undefined);
        assert.strictEqual(reconnectCalls, 1);
        const generationAfterReload = doc.connectionGeneration;
        invalidation.fire(changed);
        assert.strictEqual(doc.connectionGeneration, generationAfterReload, 'retired connection listeners must be removed');
        await doc.dispose();
    });
    }

    it('native Reload reads replacement bytes and cannot replay an old undo callback into them', async t => {
        const { createNativeDatabaseConnection } = require('../../src/nativeWorker') as typeof import('../../src/nativeWorker');
        let bundle: Awaited<ReturnType<typeof createNativeDatabaseConnection>>;
        try { bundle = await createNativeDatabaseConnection(vscode.Uri.file(process.cwd())); }
        catch (error) {
            if (!/Native SQLite not available/.test(String(error))) throw error;
            t.skip('Bundled native runtime is unavailable on this platform');
            return;
        }
        t.after(() => bundle.workerMethods[Symbol.dispose]());
        const tmpRoot = path.join(process.cwd(), '.tmp');
        fs.mkdirSync(tmpRoot, { recursive: true });
        const directory = fs.mkdtempSync(path.join(tmpRoot, 'native-document-replacement-'));
        const source = path.join(directory, 'source.sqlite'), replacement = path.join(directory, 'replacement.sqlite');
        const openedSeed = await createDatabaseEngine({ content: null, maxSize: 0, readOnlyMode: false });
        const seedEngine = openedSeed.operations!;
        await seedEngine.executeQuery("CREATE TABLE entries (id INTEGER PRIMARY KEY, value TEXT); INSERT INTO entries VALUES (1, 'before');");
        fs.writeFileSync(source, await seedEngine.serializeDatabase());
        await seedEngine.executeQuery("UPDATE entries SET value = 'replacement'");
        fs.writeFileSync(replacement, await seedEngine.serializeDatabase());
        const connection = await bundle.establishConnection(vscode.Uri.file(source), 'source.sqlite');
        const doc = createDocBypassingFactory(connection.databaseOps, createFileUri(source), async () => {}, {
            onDidInvalidate: connection.onDidInvalidate,
            activeWorkerMethods: bundle.workerMethods,
            connectionFactory: () => createNativeDatabaseConnection(vscode.Uri.file(process.cwd()))
        });
        t.after(async () => { await doc.dispose(); fs.rmSync(directory, { recursive: true, force: true }); });
        let oldUndo: (() => Promise<void>) | undefined;
        doc.onDidChange((edit: { undo(): Promise<void> }) => { oldUndo = edit.undo; });
        await doc.hostBridge.updateCellBatch('entries', [{ rowId: 1, column: 'value', value: 'edited' }], 'Old edit');
        assert.ok(oldUndo);
        assert.strictEqual((await doc.getDesktopTestState()).dirty, true);
        try { fs.renameSync(replacement, source); }
        catch (error) {
            if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
            assert.deepStrictEqual((await doc.databaseOperations.executeQuery('SELECT value FROM entries'))[0].rows, [['edited']]);
            assert.strictEqual(fs.existsSync(replacement), true);
            t.diagnostic('The OS refused replacement of the open file; the native connection still reads its committed edit.');
            return;
        }
        const replacementBytes = fs.readFileSync(source);
        await assert.rejects(doc.databaseOperations.executeQuery('SELECT value FROM entries'), /Reload Database/);
        assert.strictEqual(doc.isReadOnlyMode, true);
        assert.strictEqual((await doc.getDesktopTestState()).dirty, false);
        await doc.reloadFromDisk();
        assert.deepStrictEqual((await doc.databaseOperations.executeQuery('SELECT value FROM entries'))[0].rows, [['replacement']]);
        await oldUndo!();
        assert.deepStrictEqual(fs.readFileSync(source), replacementBytes);
        assert.deepStrictEqual((await doc.databaseOperations.executeQuery('SELECT value FROM entries'))[0].rows, [['replacement']]);
    });

    for (const invalidationKind of ['file identity', 'transaction recovery']) {
    it(`hot-exit checks native file identity before retaining history for a dormant replacement (${invalidationKind})`, async () => {
        const { DatabaseFileChangedError } = require('../../src/core/database-file-changed');
        const { DatabaseTransactionRecoveryError } = require('../../src/core/database-connection-invalidated');
        const changed = invalidationKind === 'file identity'
            ? new DatabaseFileChangedError()
            : new DatabaseTransactionRecoveryError('test cleanup');
        const invalidation = new vscode.EventEmitter<typeof changed>();
        const doc = createDocBypassingFactory({
            engineKind: Promise.resolve('native' as const),
            ping: async () => { invalidation.fire(changed); throw changed; }
        }, createFileUri('/test/native-stale-backup.sqlite'), async () => {}, { onDidInvalidate: invalidation.event });
        doc.recordModification({ label: 'Old edit', modificationType: 'cell_update', targetTable: 'entries', targetRowId: 1, targetColumn: 'value', priorValue: 'before', newValue: 'after' });
        let backedUp: Uint8Array | undefined;
        const originalWrite = mockVscode.workspace.fs.writeFile;
        mockVscode.workspace.fs.writeFile = async (_uri, content) => { backedUp = content; };
        try {
            await doc.backup(createFileUri('/test/backup'), undefined);
            assert.ok(backedUp);
            const restored = ModificationTracker.deserialize(backedUp, 100, 1024 * 1024);
            assert.strictEqual(restored.hasUncommittedChanges(), false, 'hot-exit must not retain edits from a retired native inode');
            assert.strictEqual(doc.isReadOnlyMode, true);
        } finally {
            mockVscode.workspace.fs.writeFile = originalWrite;
            await doc.dispose();
        }
    });
    }

    it('cancels Reload without replacing WASM state when unsaved changes are not discarded', async () => {
        const originalOps = { engineKind: Promise.resolve('wasm' as const) };
        let reconnectCalls = 0;
        const doc = createDocBypassingFactory(
            originalOps,
            createFileUri('/test/dirty-reload-cancel.db'),
            async () => {
                reconnectCalls++;
                return {
                    databaseOps: { engineKind: Promise.resolve('wasm' as const) },
                    isReadOnly: false
                };
            }
        );
        doc.recordModification({
            label: 'Unsaved update',
            description: 'Update items.value',
            modificationType: 'cell_update',
            targetTable: 'items',
            targetRowId: 1,
            targetColumn: 'value',
            priorValue: 'before',
            newValue: 'after'
        });
        const generationBeforeReload = doc.connectionGeneration;
        const originalShowWarningMessage = mockVscode.window.showWarningMessage;
        const warnings: string[] = [];
        mockVscode.window.showWarningMessage = async (message?: string) => {
            warnings.push(String(message));
            return undefined;
        };

        try {
            await assert.rejects(
                doc.reloadFromDisk(),
                (error: Error) => error.name === 'Canceled'
            );

            assert.strictEqual(reconnectCalls, 0);
            assert.strictEqual(doc.databaseOperations, originalOps);
            assert.strictEqual(doc.connectionGeneration, generationBeforeReload);
            assert.strictEqual((await doc.getDesktopTestState()).dirty, true);
            assert.strictEqual(warnings.length, 1);
            assert.match(warnings[0], /changes not present in the database file will be discarded/i);
        } finally {
            mockVscode.window.showWarningMessage = originalShowWarningMessage;
        }
    });

    it('accepted dirty Reload replaces WASM state and clears stale history', async () => {
        const originalOps = { engineKind: Promise.resolve('wasm' as const) };
        let replacementUndoCalls = 0;
        const replacementOps = {
            engineKind: Promise.resolve('wasm' as const),
            undoModification: async () => { replacementUndoCalls++; }
        };
        const doc = createDocBypassingFactory(
            originalOps,
            createFileUri('/test/dirty-reload-discard.db'),
            async () => ({ databaseOps: replacementOps, isReadOnly: false })
        );
        let staleUndo: (() => Promise<void>) | undefined;
        doc.onDidChange((edit: { undo(): Promise<void> }) => { staleUndo = edit.undo; });
        doc.recordModification({
            label: 'Unsaved update',
            description: 'Update items.value',
            modificationType: 'cell_update',
            targetTable: 'items',
            targetRowId: 1,
            targetColumn: 'value',
            priorValue: 'before',
            newValue: 'after'
        });
        const originalShowWarningMessage = mockVscode.window.showWarningMessage;
        mockVscode.window.showWarningMessage = async (_message?: string, ...items: any[]) => (
            items.find(item => item?.value === true)
        );

        try {
            await doc.reloadFromDisk();

            assert.strictEqual(doc.databaseOperations, replacementOps);
            assert.strictEqual((await doc.getDesktopTestState()).dirty, false);
            await staleUndo!();
            assert.strictEqual(
                replacementUndoCalls,
                0,
                'an edit callback from the discarded database must not mutate the replacement'
            );
        } finally {
            mockVscode.window.showWarningMessage = originalShowWarningMessage;
        }
    });

    it('acknowledges the reloaded host checkpoint without writing or admitting another mutation', async t => {
        let writes = 0;
        const replacementOps = {
            engineKind: Promise.resolve('wasm' as const),
            writeToFile: async () => { writes++; },
            serializeDatabase: async () => { writes++; return new Uint8Array(); }
        };
        const doc = createDocBypassingFactory(
            { engineKind: Promise.resolve('wasm' as const) },
            createFileUri('/test/reload-host-checkpoint.db'),
            async () => ({ databaseOps: replacementOps, isReadOnly: false })
        );
        doc.recordModification({ label: 'Discarded edit', modificationType: 'cell_update' });
        t.mock.method(mockVscode.window, 'showWarningMessage', async (_message?: string, ...items: any[]) =>
            items.find(item => item?.value === true));
        const save = t.mock.method(mockVscode.workspace, 'save', async (uri: vscode.Uri) => {
            assert.strictEqual(uri, doc.uri, 'acknowledgement must target this resource, not the active editor');
            assert.strictEqual((await doc.getDesktopTestState()).dirty, false);
            await assert.rejects(doc.runTrackedMutation(async () => {}), /Reload is in progress/);
            await assert.rejects(doc.saveAs(createFileUri('/test/other.db'), undefined), /Reload is in progress/);
            await assert.rejects(doc.save({ isCancellationRequested: true }), (error: Error) => error.name === 'Canceled');
            await doc.save();
            return uri;
        });

        await doc.reloadFromDisk();
        assert.strictEqual(save.mock.callCount(), 1);
        assert.strictEqual(writes, 0, 'synchronizing VS Code must not serialize or replace the saved database');
        await doc.save();
        assert.strictEqual(writes, 1, 'the no-write lease must end before a later ordinary Save');
    });

    // SQLite's error quotes the name of the CHECK constraint a crafted file's
    // rows already violate, and the notification shows it.
    const VSCODE_LINK = /\[([^\]]+)\]\(((?:https?:\/\/|command:|file:)[^\)\s]+)(?: (["'])(.+?)(\3))?\)/gi;
    const LINKED = '[Open details](command:workbench.action.showCommands)';

    /** A document whose one edit, 'before' to 'after', the CHECK constraint refuses to undo or redo while it holds. */
    async function documentWithGuardedEdit(t: { after(fn: () => void): void; mock: typeof mock }, earlierEdit = false) {
        const { operations } = await createDatabaseEngine({ content: null, maxSize: 0, readOnlyMode: false });
        const engine = operations as DatabaseOperations & { shutdown(): void };
        t.after(() => engine.shutdown());
        await engine.executeQuery(
            `CREATE TABLE t(v TEXT CONSTRAINT "${LINKED}" CHECK (v NOT IN ('before', 'after')));`
            + " PRAGMA ignore_check_constraints = ON; INSERT INTO t VALUES ('after'); PRAGMA ignore_check_constraints = OFF"
        );
        const shown: string[] = [];
        t.mock.method(mockVscode.window, 'showErrorMessage', async (message: string) => { shown.push(message); return undefined; });
        t.mock.method(mockVscode.l10n, 't', (message: string, ...args: unknown[]) => message.replace(/\{(\d+)\}/g, (_, index) => String(args[Number(index)])));
        const doc = createDocBypassingFactory(engine, createFileUri('/test/linked-history-error.db'));
        const published: Array<{ label: string; undo(): Promise<void>; redo(): Promise<void> }> = [];
        doc.onDidChange((event: { label: string; undo(): Promise<void>; redo(): Promise<void> }) => { published.push(event); });
        let keptUnsaved = 0;
        doc.onDidKeepUnsavedChanges(() => { keptUnsaved++; });
        if (earlierEdit) {
            await engine.executeQuery("CREATE TABLE u(w TEXT); INSERT INTO u VALUES ('second')");
            doc.recordModification({
                label: 'Update u.w',
                description: 'Update u.w',
                modificationType: 'cell_update',
                targetTable: 'u',
                targetRowId: 1,
                targetColumn: 'w',
                priorValue: 'first',
                newValue: 'second',
                priorState: { storageClass: 'text', value: 'first' },
                postState: { storageClass: 'text', value: 'second' }
            });
            published.pop();
        }
        doc.recordModification({
            label: 'Update t.v',
            description: 'Update t.v',
            modificationType: 'cell_update',
            targetTable: 't',
            targetRowId: 1,
            targetColumn: 'v',
            priorValue: 'before',
            newValue: 'after',
            priorState: { storageClass: 'text', value: 'before' },
            postState: { storageClass: 'text', value: 'after' }
        });
        const value = async () => (await engine.executeQuery('SELECT v FROM t'))[0].rows[0][0];
        const checks = (on: boolean) => engine.executeQuery(`PRAGMA ignore_check_constraints = ${on ? 'OFF' : 'ON'}`);
        return { shown, published, value, checks, keptUnsaved: () => keptUnsaved };
    }
    const withoutLinks = (message: string | undefined) => {
        assert.match(message ?? '', /Open details/, 'control arm: the constraint name supplied the error');
        assert.deepStrictEqual([...(message ?? '').matchAll(VSCODE_LINK)], []);
    };
    const settled = () => new Promise(resolve => setTimeout(resolve, 0));

    // A rejected Undo makes VS Code drop the document's whole undo history and
    // show its tab clean, over unsaved WebAssembly edits too.
    it('gives VS Code an Undo that failed again as a new edit, so it stays the next Undo, and shows the error without links', async t => {
        const { shown, published, value, checks } = await documentWithGuardedEdit(t);
        const [edit] = published;
        await edit.undo();
        withoutLinks(shown.pop());
        assert.equal(await value(), 'after');
        await settled();
        assert.equal(published.length, 2);
        const again = published[1];
        assert.equal(again.label, edit.label);
        // VS Code took the first as undone and may still offer its Redo, which
        // must not apply the edit a second time.
        await edit.redo();
        await edit.undo();
        assert.equal(await value(), 'after');
        await checks(false);
        await again.undo();
        assert.equal(await value(), 'before');
        await again.redo();
        assert.equal(await value(), 'after');
        await settled();
        assert.equal(published.length, 2, 'an Undo and a Redo that worked publish nothing');
        assert.deepStrictEqual(shown, []);
    });

    it('keeps the tab unsaved once an edit made after undoing the saved state leaves it beyond Undo and Redo, until a save', async () => {
        const tracker = new ModificationTracker<any>();
        const doc = createDocBypassingFactory({ undoModification: async () => {}, redoModification: async () => {} }, undefined, undefined, { tracker });
        let kept = 0;
        doc.onDidKeepUnsavedChanges(() => { kept++; });
        const edits: Array<{ undo(): Promise<void> }> = [];
        doc.onDidChange((event: { undo(): Promise<void> }) => { edits.push(event); });
        const edit = (label: string) => doc.recordModification({ label, description: label, modificationType: 'cell_update', targetTable: 't', targetRowId: 1, targetColumn: 'v' });
        edit('E');
        edit('F');
        await tracker.createCheckpoint();
        // Control: an edit after the saved state, and an Undo back to it.
        edit('G');
        await edits[2].undo();
        assert.equal(kept, 0);
        assert.equal(tracker.hasUncommittedChanges(), false);
        // Undo the saved edit, then edit: VS Code's save point now names the new edit.
        await edits[1].undo();
        edit('H');
        assert.equal(kept, 1);
        assert.equal(tracker.hasUncommittedChanges(), true);
        edit('I');
        assert.equal(kept, 2, 'it stays so until a save');
        await tracker.createCheckpoint();
        edit('J');
        assert.equal(kept, 2);
    });

    it('resolves a Redo that failed, keeps the tab unsaved while edits are, and runs it after VS Code\'s next Undo and Redo', async t => {
        const { shown, published, value, checks, keptUnsaved } = await documentWithGuardedEdit(t, true);
        const [edit] = published;
        await checks(false);
        await edit.undo();
        assert.equal(await value(), 'before');
        await checks(true);
        await edit.redo();
        withoutLinks(shown.pop());
        assert.equal(await value(), 'before');
        assert.equal(keptUnsaved(), 1);
        await settled();
        assert.equal(published.length, 1, 'VS Code cannot be given a Redo');
        // VS Code now takes the edit as applied: its Undo changes nothing, and
        // the Redo after it runs the edit.
        await edit.undo();
        assert.equal(await value(), 'before');
        await checks(false);
        await edit.redo();
        assert.equal(await value(), 'after');
    });

    it('keeps obsolete host Undo and Redo clean without replaying discarded history', async t => {
        const replayed: string[] = [];
        const replacementOps = {
            engineKind: Promise.resolve('wasm' as const),
            undoModification: async (edit: { label: string }) => { replayed.push(`undo:${edit.label}`); },
            redoModification: async (edit: { label: string }) => { replayed.push(`redo:${edit.label}`); },
            writeToFile: async () => { throw new Error('checkpoint acknowledgement attempted a file write'); }
        };
        const doc = createDocBypassingFactory(
            { engineKind: Promise.resolve('wasm' as const) },
            createFileUri('/test/reload-obsolete-host-history.db'),
            async () => ({ databaseOps: replacementOps, isReadOnly: false })
        );
        const edits: Array<{ undo(): Promise<void>; redo(): Promise<void> }> = [];
        doc.onDidChange((edit: { undo(): Promise<void>; redo(): Promise<void> }) => edits.push(edit));
        doc.recordModification({ label: 'Old edit', modificationType: 'cell_update' });
        t.mock.method(mockVscode.window, 'showWarningMessage', async (_message?: string, ...items: any[]) =>
            items.find(item => item?.value === true));
        const save = t.mock.method(mockVscode.workspace, 'save', async (uri: vscode.Uri) => {
            assert.strictEqual(uri, doc.uri);
            await doc.save();
            return uri;
        });

        await doc.reloadFromDisk();
        await edits[0].undo();
        await edits[0].redo();
        assert.strictEqual(save.mock.callCount(), 3, 'the host moves its edit cursor before invoking obsolete callbacks');
        assert.deepStrictEqual(replayed, []);
        doc.recordModification({ label: 'New edit', modificationType: 'cell_update' });
        await edits[0].undo();
        assert.strictEqual(save.mock.callCount(), 3, 'an obsolete callback must never acknowledge newer unsaved data');
        assert.strictEqual((await doc.getDesktopTestState()).dirty, true);
        await edits[1].undo();
        await edits[1].redo();
        assert.deepStrictEqual(replayed, ['undo:New edit', 'redo:New edit']);
    });

    it('reports failed host checkpoint acknowledgement and releases its no-write lease', async t => {
        let writes = 0;
        const replacementOps = {
            engineKind: Promise.resolve('wasm' as const),
            writeToFile: async () => { writes++; }
        };
        const doc = createDocBypassingFactory(
            { engineKind: Promise.resolve('wasm' as const) },
            createFileUri('/test/reload-acknowledgement-error.db'),
            async () => ({ databaseOps: replacementOps, isReadOnly: false })
        );
        doc.recordModification({ label: 'Discarded edit', modificationType: 'cell_update' });
        t.mock.method(mockVscode.window, 'showWarningMessage', async (_message?: string, ...items: any[]) =>
            items.find(item => item?.value === true));
        t.mock.method(mockVscode.workspace, 'save', async () => undefined);

        await assert.rejects(doc.reloadFromDisk(), /reloaded.*VS Code.*checkpoint/i);
        assert.strictEqual(doc.databaseOperations, replacementOps, 'host failure must not revive discarded memory');
        assert.strictEqual((await doc.getDesktopTestState()).dirty, false);
        assert.strictEqual(writes, 0);
        await doc.save();
        assert.strictEqual(writes, 1);
    });

    it('Reload waits for a native mutation to commit and record history before discarding it', async () => {
        const mutationStarted = createDeferred<void>();
        const finishMutation = createDeferred<void>();
        let committed = false;
        const replacementOps = { engineKind: Promise.resolve('native' as const) };
        const dbOps = {
            engineKind: Promise.resolve('native' as const),
            // The grid's edits first read the kind of their table.
            executeQuery: async (sql: string) => {
                assert.strictEqual(sql, MAIN_TABLE_KIND_SQL);
                return [{ headers: ['type'], rows: [['table']] }];
            },
            updateCellBatch: async () => {
                mutationStarted.resolve();
                await finishMutation.promise;
                committed = true;
                return [{
                    rowId: 1,
                    columnName: 'value',
                    priorValue: 'before',
                    newValue: 'after',
                    operation: 'set' as const
                }];
            }
        };
        const doc = createDocBypassingFactory(
            dbOps,
            createFileUri('/test/native-reload-race.db'),
            async () => ({ databaseOps: replacementOps, isReadOnly: false })
        );
        const originalShowWarningMessage = mockVscode.window.showWarningMessage;
        let warningCalls = 0;
        mockVscode.window.showWarningMessage = async (_message?: string, ...items: any[]) => {
            warningCalls++;
            return items.find(item => item?.value === true);
        };

        try {
            const mutation = doc.hostBridge.updateCellBatch(
                'items',
                [{ rowId: 1, column: 'value', value: 'after' }],
                'Native update'
            );
            await mutationStarted.promise;
            let reloadSettled = false;
            const reload = doc.reloadFromDisk().finally(() => { reloadSettled = true; });
            const lateMutation = doc.runTrackedMutation(async () => 'late mutation').then(
                (value: unknown) => ({ status: 'fulfilled' as const, value }),
                (reason: unknown) => ({ status: 'rejected' as const, reason })
            );
            await new Promise(resolve => setImmediate(resolve));
            const generationBeforeCommit = doc.connectionGeneration;
            const reloadSettledBeforeCommit = reloadSettled;

            finishMutation.resolve();
            const [mutationResult, reloadResult] = await Promise.allSettled([
                mutation,
                reload
            ]);
            const lateMutationResult = await lateMutation;

            assert.strictEqual(committed, true);
            assert.strictEqual(generationBeforeCommit, 0);
            assert.strictEqual(reloadSettledBeforeCommit, false);
            assert.strictEqual(mutationResult.status, 'fulfilled');
            assert.strictEqual(reloadResult.status, 'fulfilled');
            assert.strictEqual(doc.databaseOperations, replacementOps);
            assert.strictEqual(lateMutationResult.status, 'rejected');
            assert.match(String(lateMutationResult.reason), /Reload is in progress/i);
            assert.strictEqual(warningCalls, 1);
            assert.strictEqual((await doc.getDesktopTestState()).dirty, false);
        } finally {
            finishMutation.resolve();
            mockVscode.window.showWarningMessage = originalShowWarningMessage;
        }
    });

    it('Reload waits for a WASM mutation so its old-connection history cannot appear after replacement', async () => {
        const mutationStarted = createDeferred<void>();
        const finishMutation = createDeferred<void>();
        const tableSql = 'CREATE TABLE "items" ("id" INTEGER PRIMARY KEY)';
        const originalOps = {
            engineKind: Promise.resolve('wasm' as const),
            getTableInfo: async () => [{
                ordinal: 0,
                identifier: 'id',
                declaredType: 'INTEGER',
                isRequired: 0,
                defaultExpression: null,
                primaryKeyPosition: 1,
                isRowidAlias: true
            }],
            executeQuery: async (sql: string) => {
                if (/^(?:SAVEPOINT|RELEASE|ROLLBACK TO)\b/i.test(sql)) return [];
                if (sql.includes('pragma_table_list')) {
                    return [{ headers: ['type', 'wr'], rows: [['table', 0]] }];
                }
                if (sql.includes('sqlite_schema')) {
                    return [{ headers: ['type', 'name', 'sql'], rows: [['table', 'items', tableSql]] }];
                }
                if (sql === 'PRAGMA data_version') {
                    return [{ headers: ['data_version'], rows: [[1]] }];
                }
                throw new Error(`Unexpected query: ${sql}`);
            },
            addColumn: async () => {
                mutationStarted.resolve();
                await finishMutation.promise;
                return {
                    tableSql: 'CREATE TABLE "items" ("id" INTEGER PRIMARY KEY, "added" TEXT)',
                    columns: ['id', 'added'],
                    dataVersion: 1,
                    identity: { kind: 'rowid' as const },
                    schemaObjects: []
                };
            }
        };
        const replacementOps = { engineKind: Promise.resolve('wasm' as const) };
        let reconnectCalls = 0;
        const doc = createDocBypassingFactory(
            originalOps,
            createFileUri('/test/wasm-reload-race.db'),
            async () => {
                reconnectCalls++;
                return { databaseOps: replacementOps, isReadOnly: false };
            }
        );
        const originalShowWarningMessage = mockVscode.window.showWarningMessage;
        mockVscode.window.showWarningMessage = async (_message?: string, ...items: any[]) => (
            items.find(item => item?.value === true)
        );

        try {
            const mutation = doc.hostBridge.addColumn('items', 'added', 'TEXT');
            await mutationStarted.promise;
            let reloadSettled = false;
            const reload = doc.reloadFromDisk().finally(() => { reloadSettled = true; });
            await new Promise(resolve => setImmediate(resolve));
            const reconnectCallsBeforeMutationFinished = reconnectCalls;
            const reloadSettledBeforeMutationFinished = reloadSettled;

            finishMutation.resolve();
            const [mutationResult, reloadResult] = await Promise.allSettled([mutation, reload]);

            assert.strictEqual(reconnectCallsBeforeMutationFinished, 0);
            assert.strictEqual(reloadSettledBeforeMutationFinished, false);
            assert.strictEqual(mutationResult.status, 'fulfilled');
            assert.strictEqual(
                reloadResult.status,
                'fulfilled',
                reloadResult.status === 'rejected'
                    ? String(reloadResult.reason)
                    : 'Reload should complete after the admitted mutation'
            );
            assert.strictEqual(reconnectCalls, 1);
            assert.strictEqual(doc.databaseOperations, replacementOps);
            assert.strictEqual(
                (await doc.getDesktopTestState()).dirty,
                false,
                'the discarded old-connection mutation must not survive as phantom history'
            );
        } finally {
            finishMutation.resolve();
            mockVscode.window.showWarningMessage = originalShowWarningMessage;
        }
    });

    it('Reload waits for an in-flight WASM save before reconnecting to its completed file image', async () => {
        const writeStarted = createDeferred<void>();
        const finishWrite = createDeferred<void>();
        const originalOps = {
            engineKind: Promise.resolve('wasm' as const),
            writeToFile: async () => {
                writeStarted.resolve();
                await finishWrite.promise;
            }
        };
        const replacementOps = { engineKind: Promise.resolve('wasm' as const) };
        let reconnectCalls = 0;
        const doc = createDocBypassingFactory(
            originalOps,
            createFileUri('/test/wasm-save-reload-race.db'),
            async () => {
                reconnectCalls++;
                return { databaseOps: replacementOps, isReadOnly: false };
            }
        );
        doc.recordModification({
            label: 'Unsaved update',
            description: 'Update items.value',
            modificationType: 'cell_update',
            targetTable: 'items',
            targetRowId: 1,
            targetColumn: 'value',
            priorValue: 'before',
            newValue: 'after'
        });
        const originalShowWarningMessage = mockVscode.window.showWarningMessage;
        let warningCalls = 0;
        mockVscode.window.showWarningMessage = async (_message?: string, ...items: any[]) => {
            warningCalls++;
            return items.find(item => item?.value === true);
        };

        try {
            const save = doc.save();
            await writeStarted.promise;
            let reloadSettled = false;
            const reload = doc.reloadFromDisk().finally(() => { reloadSettled = true; });
            await new Promise(resolve => setImmediate(resolve));
            const reconnectCallsBeforeSaveFinished = reconnectCalls;
            const reloadSettledBeforeSaveFinished = reloadSettled;

            finishWrite.resolve();
            const [saveResult, reloadResult] = await Promise.allSettled([save, reload]);

            assert.strictEqual(reconnectCallsBeforeSaveFinished, 0);
            assert.strictEqual(reloadSettledBeforeSaveFinished, false);
            assert.strictEqual(saveResult.status, 'fulfilled');
            assert.strictEqual(reloadResult.status, 'fulfilled');
            assert.strictEqual(reconnectCalls, 1);
            assert.strictEqual(doc.databaseOperations, replacementOps);
            assert.strictEqual(warningCalls, 0, 'the completed save should make Reload clean');
            assert.strictEqual((await doc.getDesktopTestState()).dirty, false);
        } finally {
            finishWrite.resolve();
            mockVscode.window.showWarningMessage = originalShowWarningMessage;
        }
    });

    it('advances the connection generation as soon as Reload starts', async () => {
        const engineKind = createDeferred<'native'>();
        const replacementOps = { engineKind: Promise.resolve('native' as const) };
        const doc = createDocBypassingFactory(
            { engineKind: engineKind.promise },
            createFileUri('/test/native-generation-reload.db'),
            async () => ({ databaseOps: replacementOps, isReadOnly: false })
        );

        assert.strictEqual(doc.connectionGeneration, 0);
        const pendingReload = doc.reloadFromDisk();
        assert.strictEqual(
            doc.connectionGeneration,
            1,
            'in-flight host mutations must observe Reload before its first await completes'
        );

        engineKind.resolve('native');
        await pendingReload;
    });

    it('preserves forced read-only, auto-commit, and SQL logging when reconnecting', async () => {
        const originalOps = { engineKind: Promise.resolve('wasm') };
        const freshQueries: string[] = [];
        const freshOps = {
            engineKind: Promise.resolve('wasm'),
            executeQuery: async (sql: string) => {
                freshQueries.push(sql);
                return sql === 'PRAGMA foreign_keys'
                    ? [{ headers: ['foreign_keys'], rows: [[1]] }]
                    : [{ headers: ['value'], rows: [[1]] }];
            }
        };
        const connectionCalls: unknown[][] = [];
        const loggedLines: string[] = [];
        const doc = createDocBypassingFactory(
            originalOps,
            mockVscode.Uri.file('/test/reconnect.db'),
            async (...args: unknown[]) => {
                connectionCalls.push(args);
                return { databaseOps: freshOps, isReadOnly: true };
            },
            {
                forceReadOnly: true,
                autoCommitEnabled: true,
                outputChannel: { appendLine: message => loggedLines.push(message) }
            }
        );

        const reloaded = await doc.reloadFromDisk();
        const queryResult = await reloaded.executeQuery('SELECT 1');

        assert.deepStrictEqual(connectionCalls, [[
            doc.uri,
            'reconnect.db',
            true,
            true,
            // No backup's engine, and no folder recorded to open it in.
            undefined,
            undefined
        ]]);
        assert.strictEqual(doc.isReadOnlyMode, true);
        assert.deepStrictEqual(queryResult[0].rows, [[1]]);
        // The reconnect reads the connection's foreign-key setting once.
        assert.deepStrictEqual(freshQueries, ['PRAGMA foreign_keys', 'SELECT 1']);
        assert.strictEqual(loggedLines.length, 2);
        assert.match(loggedLines[0], /\[reconnect\.db\] PRAGMA foreign_keys/);
        assert.match(loggedLines[1], /\[reconnect\.db\] SELECT 1/);
    });

    it('force-reloads saved bytes and rolls history back after a revert RPC timeout', async () => {
        const { InvocationTimeoutError } = require('../../src/core/rpc');
        const replacementOps = { engineKind: Promise.resolve('wasm') };
        let discardCalls = 0;
        const timedOutOps = {
            engineKind: Promise.resolve('wasm'),
            discardModifications: async () => {
                discardCalls++;
                throw new InvocationTimeoutError('discardModifications');
            }
        };
        const doc = createDocBypassingFactory(
            timedOutOps,
            createFileUri('/test/db.sqlite'),
            async () => ({ databaseOps: replacementOps, isReadOnly: false })
        );
        doc.recordModification({
            label: 'Update Cell',
            description: 'Update items.value',
            modificationType: 'cell_update',
            targetTable: 'items',
            targetRowId: 1,
            targetColumn: 'value',
            priorValue: 'before',
            newValue: 'after'
        });
        const contentChanges: unknown[] = [];
        doc.onDidChangeContent((event: unknown) => contentChanges.push(event));
        let backupContent: Uint8Array | undefined;
        const originalFs = mockVscode.workspace.fs;
        Object.defineProperty(mockVscode.workspace, 'fs', {
            value: {
                ...originalFs,
                writeFile: async (_uri: unknown, content: Uint8Array) => {
                    backupContent = content;
                }
            },
            writable: true,
            configurable: true
        });

        try {
            await doc.revert(undefined);
            await doc.backup(createUri('vscode-userdata', '/backups/test.db'), undefined);

            assert.strictEqual(discardCalls, 1);
            assert.strictEqual(doc.databaseOperations, replacementOps);
            assert.deepStrictEqual(contentChanges, [{ invalidateAllViewDocuments: true }]);
            assert.ok(backupContent);
            const restoredTracker = ModificationTracker.deserialize(backupContent);
            assert.strictEqual(restoredTracker.hasUncommittedChanges(), false);
        } finally {
            Object.defineProperty(mockVscode.workspace, 'fs', {
                value: originalFs,
                writable: true,
                configurable: true
            });
        }
    });

    it('reconnects a native database before rolling history back after a revert RPC timeout', async () => {
        const reconnectStarted = createDeferred<void>();
        const reconnectMayFinish = createDeferred<void>();
        const freshNativeOps = { engineKind: Promise.resolve('native'), ping: async () => true };
        let reconnectCalls = 0;
        const timedOutWorker = new NativeWorkerProcess('/fake/bin', '/fake/script');
        (timedOutWorker as any).process = {
            stdin: { write: () => true },
            kill: () => {}
        };
        const timedOutNativeOps = {
            engineKind: Promise.resolve('native'),
            executeQuery: async () => [],
            discardModifications: () => timedOutWorker.call('discardModifications', [], 1)
        };
        const doc = createDocBypassingFactory(
            timedOutNativeOps,
            createFileUri('/test/native.db'),
            async () => {
                reconnectCalls++;
                reconnectStarted.resolve(undefined);
                await reconnectMayFinish.promise;
                return { databaseOps: freshNativeOps, isReadOnly: false };
            }
        );
        const savedModification = {
            label: 'Saved Update',
            description: 'Update saved row',
            modificationType: 'cell_update' as const,
            targetTable: 'items',
            targetRowId: 1,
            targetColumn: 'value',
            priorValue: 'before-save',
            newValue: 'saved'
        };
        const unsavedModification = {
            label: 'Unsaved Update',
            description: 'Update unsaved row',
            modificationType: 'cell_update' as const,
            targetTable: 'items',
            targetRowId: 2,
            targetColumn: 'value',
            priorValue: 'before-draft',
            newValue: 'draft'
        };
        doc.recordModification(savedModification);
        await doc.save();
        doc.recordModification(unsavedModification);

        let backupContent: Uint8Array | undefined;
        const originalFs = mockVscode.workspace.fs;
        Object.defineProperty(mockVscode.workspace, 'fs', {
            value: {
                ...originalFs,
                writeFile: async (_uri: unknown, content: Uint8Array) => {
                    backupContent = content;
                }
            },
            writable: true,
            configurable: true
        });

        try {
            const pendingRevert = doc.revert(undefined);
            await reconnectStarted.promise;

            assert.strictEqual(reconnectCalls, 1, 'native recovery must open a fresh connection');
            await doc.backup(createUri('vscode-userdata', '/backups/native-before-reconnect.db'), undefined);
            assert.ok(backupContent);
            assert.strictEqual(
                ModificationTracker.deserialize(backupContent).hasUncommittedChanges(),
                true,
                'history must stay dirty until the fresh native connection is ready'
            );

            reconnectMayFinish.resolve();
            await pendingRevert;
            assert.strictEqual(doc.databaseOperations, freshNativeOps);

            backupContent = undefined;
            await doc.backup(createUri('vscode-userdata', '/backups/native-after-reconnect.db'), undefined);
            assert.ok(backupContent);
            assert.strictEqual(
                ModificationTracker.deserialize(backupContent).hasUncommittedChanges(),
                false,
                'history may be rolled back only after native reconnection completes'
            );
        } finally {
            reconnectMayFinish.resolve();
            timedOutWorker.stop();
            Object.defineProperty(mockVscode.workspace, 'fs', {
                value: originalFs,
                writable: true,
                configurable: true
            });
        }
    });

    it('notifies document-disposal subscribers before emitter teardown', async () => {
        const doc = createDocBypassingFactory({});
        let disposalNotifications = 0;
        doc.onDidDispose(() => { disposalNotifications++; });

        await doc.dispose();

        assert.strictEqual(disposalNotifications, 1);
    });
});

describe('DatabaseDocument hot-exit restore', () => {
    it('replays backup modifications into the restored WASM database', async () => {
        const result = await createDatabaseEngine({
            content: null,
            maxSize: 0,
            readOnlyMode: false
        });
        const engine = result.operations as DatabaseOperations & { shutdown?: () => void };
        await engine.executeQuery(
            "CREATE TABLE restored_items (id INTEGER PRIMARY KEY, name TEXT, counter INTEGER)"
        );
        const unsafePriorValue = BigInt('9007199254740993');
        const unsafeNewValue = BigInt('9007199254740995');

        const restoredEntries: LabeledModification[] = [
            {
                label: 'Insert Restored Item',
                description: 'Insert restored item',
                modificationType: 'row_insert',
                targetTable: 'restored_items',
                targetRowId: 1,
                rowData: { id: 1n, name: 'Draft', counter: unsafePriorValue },
                insertedRow: {
                    rowId: 1,
                    row: { id: 1n, name: 'Draft', counter: unsafePriorValue },
                    storageClasses: [
                        { column: 'id', storageClass: 'integer' },
                        { column: 'name', storageClass: 'text' },
                        { column: 'counter', storageClass: 'integer' }
                    ]
                }
            },
            {
                label: 'Update Restored Item',
                description: 'Update restored item',
                modificationType: 'cell_update',
                targetTable: 'restored_items',
                targetRowId: 1,
                targetColumn: 'name',
                priorValue: 'Draft',
                newValue: 'Recovered',
                priorState: { storageClass: 'text', value: 'Draft' },
                postState: { storageClass: 'text', value: 'Recovered' }
            },
            {
                label: 'Update unsafe INTEGER',
                description: 'Update restored unsafe INTEGER exactly',
                modificationType: 'cell_update',
                targetTable: 'restored_items',
                targetRowId: 1,
                targetColumn: 'counter',
                priorValue: unsafePriorValue,
                newValue: unsafeNewValue,
                priorState: { storageClass: 'integer', value: unsafePriorValue },
                postState: { storageClass: 'integer', value: unsafeNewValue }
            }
        ];
        const tracker = new ModificationTracker<LabeledModification>(100);
        for (const entry of restoredEntries) {
            tracker.record(entry);
        }

        const backupData = tracker.serialize();
        let applyWasCalled = false;
        let appliedModificationCount = 0;
        let appliedModifications: ModificationEntry[] = [];
        let rawBigIntBindObserved = false;
        const wasmInstance = (engine as unknown as {
            instance: {
                iterateStatements(sql: string): Iterable<{
                    bind(params?: unknown[]): boolean;
                }>;
            };
        }).instance;
        const originalIterateStatements = wasmInstance.iterateStatements.bind(wasmInstance);
        wasmInstance.iterateStatements = function* (sql: string) {
            for (const statement of originalIterateStatements(sql)) {
                const originalBind = statement.bind.bind(statement);
                statement.bind = (params?: unknown[]) => {
                    if (params?.some(value => typeof value === 'bigint')) {
                        rawBigIntBindObserved = true;
                        throw new Error('BigInt reached the sql.js binding boundary');
                    }
                    return originalBind(params);
                };
                yield statement;
            }
        };
        const originalApplyModifications = engine.applyModifications.bind(engine);
        engine.applyModifications = async (mods, signal) => {
            applyWasCalled = true;
            appliedModificationCount = mods.length;
            appliedModifications = mods;
            return originalApplyModifications(mods, signal);
        };

        const originalFs = mockVscode.workspace.fs;
        const moduleCache = require('module')._cache;
        const workerFactoryPath = require.resolve('../../src/workerFactory');
        const originalWorkerFactoryCacheEntry = moduleCache[workerFactoryPath];
        const databaseModelModulePath = require.resolve('../../src/databaseModel');

        Object.defineProperty(mockVscode.workspace, 'fs', {
            value: {
                ...originalFs,
                readFile: async () => backupData
            } as any,
            writable: true,
            configurable: true
        });

        moduleCache[workerFactoryPath] = {
            id: workerFactoryPath,
            filename: workerFactoryPath,
            loaded: true,
            exports: {
                createDatabaseConnection: async () => ({
                    establishConnection: async () => ({
                        databaseOps: engine,
                        isReadOnly: false
                    }),
                    workerMethods: {
                        [Symbol.dispose]: () => engine.shutdown?.()
                    }
                })
            }
        };
        delete moduleCache[databaseModelModulePath];

        try {
            const { DatabaseDocument } = require('../../src/databaseModel');
            await DatabaseDocument.create(
                {
                    reporter: undefined,
                    isVerified: true,
                    context: { extensionUri: mockVscode.Uri.file('/ext') },
                    forceReadOnly: false,
                    outputChannel: undefined
                },
                mockVscode.Uri.file('/test/restored.db'),
                { backupId: 'vscode-userdata:///backup/restored.db' }
            );

            const restoredRows = await engine.executeQuery(
                "SELECT id, name, CAST(counter AS TEXT) FROM restored_items ORDER BY id"
            );

            assert.strictEqual(
                rawBigIntBindObserved,
                false,
                'hot-exit replay must normalize BigInt before binding through sql.js'
            );
            assert.strictEqual(applyWasCalled, true);
            assert.strictEqual(appliedModificationCount, 3);
            assert.deepStrictEqual(restoredRows[0].rows, [[1, 'Recovered', '9007199254740995']]);

            await engine.undoModification(appliedModifications[2]);
            const undoneCounter = await engine.executeQuery(
                'SELECT CAST(counter AS TEXT) FROM restored_items WHERE id = 1'
            );
            assert.deepStrictEqual(undoneCounter[0].rows, [['9007199254740993']]);
            assert.strictEqual(
                rawBigIntBindObserved,
                false,
                'unsafe INTEGER priorValue must also be normalized before sql.js undo binding'
            );
        } finally {
            Object.defineProperty(mockVscode.workspace, 'fs', {
                value: originalFs,
                writable: true,
                configurable: true
            });
            if (originalWorkerFactoryCacheEntry) {
                moduleCache[workerFactoryPath] = originalWorkerFactoryCacheEntry;
            } else {
                delete moduleCache[workerFactoryPath];
            }
            delete moduleCache[databaseModelModulePath];
            engine.shutdown?.();
        }
    });

    it('keeps a failed hot-exit restore read-only across a later reconnect', async () => {
        const tracker = new ModificationTracker<LabeledModification>(100);
        tracker.record({
            label: 'Restore draft',
            description: 'Restore draft value',
            modificationType: 'cell_update',
            targetTable: 'items',
            targetRowId: 1,
            targetColumn: 'value',
            priorValue: 'saved',
            newValue: 'draft'
        });
        const backupData = tracker.serialize();
        const restoreOps = answerForeignKeys({
            engineKind: Promise.resolve('wasm' as const),
            applyModifications: async () => { throw new Error('restore failed'); }
        });
        const reconnectedOps = answerForeignKeys({ engineKind: Promise.resolve('wasm' as const) });
        const connectionCalls: unknown[][] = [];
        const originalFs = mockVscode.workspace.fs;
        const originalShowErrorMessage = mockVscode.window.showErrorMessage;
        const originalShowWarningMessage = mockVscode.window.showWarningMessage;
        const moduleCache = require('module')._cache;
        const workerFactoryPath = require.resolve('../../src/workerFactory');
        const originalWorkerFactoryCacheEntry = moduleCache[workerFactoryPath];
        const databaseModelModulePath = require.resolve('../../src/databaseModel');

        Object.defineProperty(mockVscode.workspace, 'fs', {
            value: { ...originalFs, readFile: async () => backupData },
            writable: true,
            configurable: true
        });
        mockVscode.window.showErrorMessage = async () => undefined;
        mockVscode.window.showWarningMessage = async (_message?: string, ...items: any[]) => (
            items.find(item => item?.value === true)
        );
        moduleCache[workerFactoryPath] = {
            id: workerFactoryPath,
            filename: workerFactoryPath,
            loaded: true,
            exports: {
                createDatabaseConnection: async () => ({
                    establishConnection: async (...args: unknown[]) => {
                        connectionCalls.push(args);
                        return connectionCalls.length === 1
                            ? { databaseOps: restoreOps, isReadOnly: false }
                            : { databaseOps: reconnectedOps, isReadOnly: true };
                    },
                    workerMethods: { [Symbol.dispose]: () => {} }
                })
            }
        };
        delete moduleCache[databaseModelModulePath];

        try {
            const { DatabaseDocument } = require('../../src/databaseModel');
            const doc = await DatabaseDocument.create(
                {
                    reporter: undefined,
                    isVerified: true,
                    context: { extensionUri: mockVscode.Uri.file('/ext') },
                    forceReadOnly: false,
                    outputChannel: undefined
                },
                mockVscode.Uri.file('/test/failed-restore.db'),
                { backupId: 'vscode-userdata:///backup/failed-restore.db' }
            );

            assert.strictEqual(doc.isReadOnlyMode, true);
            assert.strictEqual(
                connectionCalls.length,
                2,
                'failed replay must reopen the saved bytes before exposing the document'
            );
            assert.strictEqual(doc.databaseOperations, reconnectedOps);
            assert.strictEqual(connectionCalls[1][2], true);
            await doc.reloadFromDisk();
            assert.strictEqual(connectionCalls.length, 3);
            assert.strictEqual(
                connectionCalls[2][2],
                true,
                'the reconnect must retain the safety downgrade from failed restore'
            );
        } finally {
            Object.defineProperty(mockVscode.workspace, 'fs', {
                value: originalFs,
                writable: true,
                configurable: true
            });
            mockVscode.window.showErrorMessage = originalShowErrorMessage;
            mockVscode.window.showWarningMessage = originalShowWarningMessage;
            if (originalWorkerFactoryCacheEntry) {
                moduleCache[workerFactoryPath] = originalWorkerFactoryCacheEntry;
            } else {
                delete moduleCache[workerFactoryPath];
            }
            delete moduleCache[databaseModelModulePath];
        }
    });

    it('marks WebAssembly edits made with foreign keys off and replays them so after a hot exit', async () => {
        let openedEngine: 'native' | 'wasm' = 'wasm';
        let backupBytes: Uint8Array | undefined;
        let foreignKeys = 1;
        // The setting a new connection opens with.
        let openedForeignKeys = 1;
        const replayed: Array<[string, number]> = [];
        const originalFs = mockVscode.workspace.fs;
        const moduleCache = require('module')._cache;
        const workerFactoryPath = require.resolve('../../src/workerFactory');
        const originalWorkerFactoryCacheEntry = moduleCache[workerFactoryPath];
        const databaseModelModulePath = require.resolve('../../src/databaseModel');

        Object.defineProperty(mockVscode.workspace, 'fs', {
            value: {
                ...originalFs,
                readFile: async () => backupBytes,
                writeFile: async (_uri: unknown, bytes: Uint8Array) => { backupBytes = bytes; }
            },
            writable: true,
            configurable: true
        });
        moduleCache[workerFactoryPath] = {
            id: workerFactoryPath,
            filename: workerFactoryPath,
            loaded: true,
            exports: {
                createDatabaseConnection: async () => ({
                    establishConnection: async () => {
                        foreignKeys = openedForeignKeys;
                        return {
                            databaseOps: {
                                engineKind: Promise.resolve(openedEngine),
                                ping: async () => {},
                                undoModification: async () => {},
                                applyModifications: async (entries: LabeledModification[]) => {
                                    for (const entry of entries) replayed.push([entry.label, foreignKeys]);
                                },
                                executeQuery: async (sql: string) => {
                                    const set = /^PRAGMA foreign_keys = (ON|OFF)$/.exec(sql);
                                    if (set) foreignKeys = set[1] === 'ON' ? 1 : 0;
                                    return set ? [] : [{ headers: ['foreign_keys'], rows: [[foreignKeys]] }];
                                }
                            },
                            isReadOnly: false
                        };
                    },
                    workerMethods: { [Symbol.dispose]: () => {} }
                })
            }
        };
        delete moduleCache[databaseModelModulePath];

        try {
            const { DatabaseDocument } = require('../../src/databaseModel');
            let documentCount = 0;
            const create = (backupId?: string) => DatabaseDocument.create(
                {
                    reporter: undefined,
                    isVerified: true,
                    context: { extensionUri: mockVscode.Uri.file('/ext') },
                    forceReadOnly: false,
                    outputChannel: undefined
                },
                mockVscode.Uri.file(`/test/foreign-keys-${++documentCount}.db`),
                { backupId }
            );
            const cancellation = {
                isCancellationRequested: false,
                onCancellationRequested: () => ({ dispose: () => {} })
            };
            const edit = (label: string): LabeledModification => ({
                label,
                description: label,
                modificationType: 'cell_update',
                targetTable: 'items',
                targetRowId: 1,
                targetColumn: 'value',
                priorValue: 'saved',
                newValue: label
            });
            const backup = async (document: { backup: (uri: unknown, token: unknown) => Promise<unknown> }) => {
                await document.backup(mockVscode.Uri.file('/backup/foreign-keys'), cancellation);
                return JSON.parse(new TextDecoder().decode(backupBytes!));
            };

            const wasm = await create();
            const on = edit('on');
            const off = edit('off');
            wasm.recordModification(on);
            wasm.noteForeignKeys(false);
            // The host bridge records through this method.
            wasm.recordExternalModification(off);
            assert.strictEqual(on.foreignKeysOff, undefined);
            assert.strictEqual(off.foreignKeysOff, true);
            const written = await backup(wasm);
            assert.strictEqual(written.foreignKeys, 0);
            assert.deepStrictEqual(written.timeline.map((entry: LabeledModification) => entry.foreignKeysOff), [undefined, true]);
            wasm.noteForeignKeys(true);
            assert.strictEqual((await backup(wasm)).foreignKeys, 1);
            wasm.noteForeignKeys(false);
            await backup(wasm);

            // The restore replays each edit with its own setting and the
            // session goes on with foreign keys off, marking its next edit.
            const restored = await create('vscode-userdata:///backup/foreign-keys');
            assert.deepStrictEqual(replayed, [['on', 1], ['off', 0]]);
            assert.strictEqual(foreignKeys, 0);
            const next = edit('next');
            restored.recordModification(next);
            assert.strictEqual(next.foreignKeysOff, true);

            // A connection that opens with foreign keys off marks the edits
            // made on it, at an open and at a reconnect.
            openedForeignKeys = 0;
            const opensOff = await create();
            const atOpen = edit('at open');
            opensOff.recordModification(atOpen);
            assert.strictEqual(atOpen.foreignKeysOff, true);
            openedForeignKeys = 1;
            const reopened = await create();
            openedForeignKeys = 0;
            await reopened.reloadFromDisk();
            const atReconnect = edit('at reconnect');
            reopened.recordModification(atReconnect);
            assert.strictEqual(atReconnect.foreignKeysOff, true);
            const reopenedOn = await create();
            openedForeignKeys = 1;
            await reopenedOn.reloadFromDisk();
            const enforcedAgain = edit('enforced again');
            reopenedOn.recordModification(enforcedAgain);
            assert.strictEqual(enforcedAgain.foreignKeysOff, undefined);

            // Native writes every edit to the file: nothing is marked or recorded.
            openedEngine = 'native';
            const native = await create();
            native.noteForeignKeys(false);
            const nativeEdit = edit('native');
            native.recordModification(nativeEdit);
            assert.strictEqual(nativeEdit.foreignKeysOff, undefined);
            assert.strictEqual((await backup(native)).foreignKeys, undefined);
        } finally {
            Object.defineProperty(mockVscode.workspace, 'fs', {
                value: originalFs,
                writable: true,
                configurable: true
            });
            if (originalWorkerFactoryCacheEntry) {
                moduleCache[workerFactoryPath] = originalWorkerFactoryCacheEntry;
            } else {
                delete moduleCache[workerFactoryPath];
            }
            delete moduleCache[databaseModelModulePath];
        }
    });

    it('restores a hot-exit backup on the engine that wrote it', async () => {
        // Native has written a backup's unsaved edits to the file already and
        // WebAssembly replays them, so a restore on the other engine would
        // apply them twice or drop them.
        const connectionCalls: unknown[][] = [];
        let openedEngine: 'native' | 'wasm' = 'native';
        let replayFails = false;
        let backupBytes: Uint8Array | undefined;
        const originalFs = mockVscode.workspace.fs;
        const originalShowErrorMessage = mockVscode.window.showErrorMessage;
        const moduleCache = require('module')._cache;
        const workerFactoryPath = require.resolve('../../src/workerFactory');
        const originalWorkerFactoryCacheEntry = moduleCache[workerFactoryPath];
        const databaseModelModulePath = require.resolve('../../src/databaseModel');

        Object.defineProperty(mockVscode.workspace, 'fs', {
            value: {
                ...originalFs,
                readFile: async () => backupBytes,
                writeFile: async (_uri: unknown, bytes: Uint8Array) => { backupBytes = bytes; }
            },
            writable: true,
            configurable: true
        });
        mockVscode.window.showErrorMessage = async () => undefined;
        moduleCache[workerFactoryPath] = {
            id: workerFactoryPath,
            filename: workerFactoryPath,
            loaded: true,
            exports: {
                createDatabaseConnection: async () => ({
                    establishConnection: async (...args: unknown[]) => {
                        connectionCalls.push(args);
                        return {
                            databaseOps: answerForeignKeys({
                                engineKind: Promise.resolve(openedEngine),
                                ping: async () => {},
                                applyModifications: async () => {
                                    if (replayFails) throw new Error('replay failed');
                                }
                            }),
                            isReadOnly: false
                        };
                    },
                    workerMethods: { [Symbol.dispose]: () => {} }
                })
            }
        };
        delete moduleCache[databaseModelModulePath];

        try {
            const { DatabaseDocument } = require('../../src/databaseModel');
            let documentCount = 0;
            const create = (backupId?: string) => DatabaseDocument.create(
                {
                    reporter: undefined,
                    isVerified: true,
                    context: { extensionUri: mockVscode.Uri.file('/ext') },
                    forceReadOnly: false,
                    outputChannel: undefined
                },
                mockVscode.Uri.file(`/test/engine-backup-${++documentCount}.db`),
                { backupId }
            );
            const cancellation = {
                isCancellationRequested: false,
                onCancellationRequested: () => ({ dispose: () => {} })
            };
            const draft: LabeledModification = {
                label: 'Draft',
                description: 'Draft value',
                modificationType: 'cell_update',
                targetTable: 'items',
                targetRowId: 1,
                targetColumn: 'value',
                priorValue: 'saved',
                newValue: 'draft'
            };

            for (const engine of ['native', 'wasm'] as const) {
                openedEngine = engine;
                const document = await create();
                assert.strictEqual(connectionCalls.at(-1)![4], undefined, 'a plain open leaves the engine to the factory');
                await document.backup(mockVscode.Uri.file('/backup/engine'), cancellation);
                await create('vscode-userdata:///backup/engine');
                assert.strictEqual(connectionCalls.at(-1)![4], engine);
            }

            // A failed replay reopens read-only on the backup's engine too.
            const wasmBackup = new ModificationTracker<LabeledModification>(100);
            wasmBackup.record(draft);
            backupBytes = wasmBackup.serialize('wasm');
            openedEngine = 'wasm';
            replayFails = true;
            const callsBefore = connectionCalls.length;
            await create('vscode-userdata:///backup/failed');
            assert.deepStrictEqual(
                connectionCalls.slice(callsBefore).map(args => [args[2], args[4]]),
                [[false, 'wasm'], [true, 'wasm']]
            );
            replayFails = false;

            const legacy = new ModificationTracker<LabeledModification>(100);
            legacy.record(draft);
            backupBytes = legacy.serialize();
            openedEngine = 'native';
            await create('vscode-userdata:///backup/legacy');
            assert.strictEqual(
                connectionCalls.at(-1)![4],
                'native',
                'a backup without an engine predates per-file engine choice, when such a file opened natively'
            );
        } finally {
            Object.defineProperty(mockVscode.workspace, 'fs', {
                value: originalFs,
                writable: true,
                configurable: true
            });
            mockVscode.window.showErrorMessage = originalShowErrorMessage;
            if (originalWorkerFactoryCacheEntry) {
                moduleCache[workerFactoryPath] = originalWorkerFactoryCacheEntry;
            } else {
                delete moduleCache[workerFactoryPath];
            }
            delete moduleCache[databaseModelModulePath];
        }
    });

    it('rejects document creation when failed hot-exit recovery cannot reopen the database', async () => {
        const tracker = new ModificationTracker<LabeledModification>(100);
        tracker.record({
            label: 'Restore draft',
            description: 'Restore draft value',
            modificationType: 'cell_update',
            targetTable: 'items',
            targetRowId: 1,
            targetColumn: 'value',
            priorValue: 'saved',
            newValue: 'draft'
        });
        const backupData = tracker.serialize();
        const recoveryError = new Error('read-only recovery failed');
        const restoreOps = {
            engineKind: Promise.resolve('wasm' as const),
            applyModifications: async () => { throw new Error('restore failed'); }
        };
        let connectionCalls = 0;
        let shownDetail = '';
        const originalFs = mockVscode.workspace.fs;
        const originalShowErrorMessage = mockVscode.window.showErrorMessage;
        const moduleCache = require('module')._cache;
        const workerFactoryPath = require.resolve('../../src/workerFactory');
        const originalWorkerFactoryCacheEntry = moduleCache[workerFactoryPath];
        const databaseModelModulePath = require.resolve('../../src/databaseModel');

        Object.defineProperty(mockVscode.workspace, 'fs', {
            value: { ...originalFs, readFile: async () => backupData },
            writable: true,
            configurable: true
        });
        mockVscode.window.showErrorMessage = async (_message?: string, options?: any) => {
            shownDetail = options?.detail ?? '';
            return undefined;
        };
        moduleCache[workerFactoryPath] = {
            id: workerFactoryPath,
            filename: workerFactoryPath,
            loaded: true,
            exports: {
                createDatabaseConnection: async () => ({
                    establishConnection: async () => {
                        connectionCalls += 1;
                        if (connectionCalls === 1) {
                            return { databaseOps: restoreOps, isReadOnly: false };
                        }
                        throw recoveryError;
                    },
                    workerMethods: { [Symbol.dispose]: () => {} }
                })
            }
        };
        delete moduleCache[databaseModelModulePath];

        try {
            const { DatabaseDocument } = require('../../src/databaseModel');
            await assert.rejects(
                () => DatabaseDocument.create(
                    {
                        reporter: undefined,
                        isVerified: true,
                        context: { extensionUri: mockVscode.Uri.file('/ext') },
                        forceReadOnly: false,
                        outputChannel: undefined
                    },
                    mockVscode.Uri.file('/test/unrecoverable-restore.db'),
                    { backupId: 'vscode-userdata:///backup/unrecoverable-restore.db' }
                ),
                (error: unknown) => error === recoveryError
            );

            assert.strictEqual(connectionCalls, 2);
            assert.match(shownDetail, /Reopening the saved database also failed/);
        } finally {
            Object.defineProperty(mockVscode.workspace, 'fs', {
                value: originalFs,
                writable: true,
                configurable: true
            });
            mockVscode.window.showErrorMessage = originalShowErrorMessage;
            if (originalWorkerFactoryCacheEntry) {
                moduleCache[workerFactoryPath] = originalWorkerFactoryCacheEntry;
            } else {
                delete moduleCache[workerFactoryPath];
            }
            delete moduleCache[databaseModelModulePath];
        }
    });
});


describe('DatabaseDocument undo/redo error handling', () => {
    let mockViewerProvider: any;
    let mockOpenContext: any;
    let originalShowErrorMessage: any;
    let originalL10n: any;

    beforeEach(() => {
        originalShowErrorMessage = mockVscode.window.showErrorMessage;
        originalL10n = mockVscode.l10n.t;

        mockVscode.l10n.t = (key: string, ...args: any[]) => {
            let res = key;
            args.forEach((arg, i) => {
                res = res.replace(`{${i}}`, String(arg));
            });
            return res;
        };

        mockViewerProvider = {
            reporter: undefined,
            isVerified: true,
            context: { extensionUri: mockVscode.Uri.parse('file:///ext') },
            forceReadOnly: false
        };

        mockOpenContext = {
            backupId: undefined
        };

        const moduleCache = require('module')._cache;
        const workerFactoryPath = require.resolve('../../src/workerFactory');
        moduleCache[workerFactoryPath] = {
            id: workerFactoryPath,
            filename: workerFactoryPath,
            loaded: true,
            exports: {
                createDatabaseConnection: () => {
                    const databaseOps = {
                        engineKind: Promise.resolve('native' as const),
                        undoModification: () => Promise.resolve(),
                        redoModification: () => Promise.resolve(),
                        close: () => Promise.resolve(),
                        getSchema: () => Promise.resolve([]),
                        query: () => Promise.resolve([])
                    };
                    return Promise.resolve({
                        workerMethods: {
                            open: () => Promise.resolve({ isReadOnly: false, bufferInfo: {} }),
                            exec: () => Promise.resolve(),
                        },
                        establishConnection: () => Promise.resolve({
                            isReadOnly: false,
                            databaseOps
                        }),
                        databaseOps
                    });
                }
            }
        };

    });

    afterEach(() => {
        mockVscode.window.showErrorMessage = originalShowErrorMessage;
        mockVscode.l10n.t = originalL10n;
    });

    it('should show error message when undoModification fails', async () => {
        let errorMessageShown = false;
        let undoAttempts = 0;
        mockVscode.window.showErrorMessage = async (msg?: string) => {
            if (msg?.includes('Test Undo Error')) {
                errorMessageShown = true;
            }
        };

        // We clear module cache of databaseModel so it uses the mocked workerFactory
        delete require('module')._cache[require.resolve('../../src/databaseModel')];
        const { DatabaseDocument } = require('../../src/databaseModel');

        const uri = mockVscode.Uri.parse('file:///test.db');
        const doc = await DatabaseDocument.create(mockViewerProvider, uri, mockOpenContext);

        // Mock database operations to throw error on undo
        const dbOps = doc.databaseOperations;
        if(dbOps) {
            dbOps.undoModification = () => {
                undoAttempts++;
                return Promise.reject(new Error("Test Undo Error"));
            };
        } else {
             // force override via any
             (doc as any).connectionState = {
                databaseOps: {
                    undoModification: () => {
                        undoAttempts++;
                        return Promise.reject(new Error("Test Undo Error"));
                    },
                    redoModification: () => Promise.resolve()
                }
             };
        }

        let undoAction: (() => Promise<void>) | undefined;
        doc.onDidChange((modification: any) => {
            undoAction = modification.undo;
        });

        doc.recordModification({
            label: 'Test Mod',
            action: 'Test Mod Action',
            sql: [],
            inverseSql: []
        });

        assert.ok(undoAction, 'Undo action should be emitted');

        const failed = undoAction;
        await undoAction!();
        // VS Code is given the edit again as a new one, its next Undo.
        await new Promise(resolve => setTimeout(resolve, 0));
        assert.notStrictEqual(undoAction, failed);
        await undoAction!();

        assert.strictEqual(errorMessageShown, true, 'Error message should be shown for failed undo');
        assert.strictEqual(undoAttempts, 2, 'A failed undo must remain available for retry');
    });

    it('should show error message when redoModification fails', async () => {
        let errorMessageShown = false;
        let redoAttempts = 0;
        mockVscode.window.showErrorMessage = async (msg?: string) => {
            if (msg?.includes('Test Redo Error')) {
                errorMessageShown = true;
            }
        };

        const { DatabaseDocument } = require('../../src/databaseModel');
        const uri = mockVscode.Uri.parse('file:///test.db');
        const doc = await DatabaseDocument.create(mockViewerProvider, uri, mockOpenContext);

        // Mock database operations to throw error on redo
        const dbOps = doc.databaseOperations;
        if(dbOps) {
             dbOps.redoModification = () => {
                 redoAttempts++;
                 return Promise.reject(new Error("Test Redo Error"));
             };
        } else {
            (doc as any).connectionState = {
                databaseOps: {
                    undoModification: () => Promise.resolve(),
                    redoModification: () => {
                        redoAttempts++;
                        return Promise.reject(new Error("Test Redo Error"));
                    }
                }
             };
        }

        let redoAction: (() => Promise<void>) | undefined;
        let undoAction: (() => Promise<void>) | undefined;
        doc.onDidChange((modification: any) => {
            undoAction = modification.undo;
            redoAction = modification.redo;
        });

        doc.recordModification({
            label: 'Test Mod',
            action: 'Test Mod Action',
            sql: [],
            inverseSql: []
        });

        assert.ok(redoAction, 'Redo action should be emitted');

        await undoAction!();
        await redoAction!();
        // VS Code takes it as redone: its next Undo finds it not redone, and
        // the Redo after that runs it again.
        await undoAction!();
        await redoAction!();

        assert.strictEqual(errorMessageShown, true, 'Error message should be shown for failed redo');
        assert.strictEqual(redoAttempts, 2, 'A failed redo must remain available for retry');
    });
});
