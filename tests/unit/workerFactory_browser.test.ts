import './vscode_mock_setup';

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert';
import path from 'node:path';
import fs from 'node:fs';
import Module from 'node:module';
import esbuild from 'esbuild';
import { mockVscode } from './mocks/vscode';
import type { CellUpdate, CellValue, CreateTableOptions, DatabaseInitConfig, ModificationEntry } from '../../src/core/types';

const workerFactoryPath = path.resolve(__dirname, '../../src/workerFactory.ts');
const workerFactorySource = fs.readFileSync(workerFactoryPath, 'utf8');

interface FakeEndpoint {
  initializeDatabase(filename: string, config: DatabaseInitConfig): Promise<{ isReadOnly: boolean }>;
  runQuery(sql: string, params?: CellValue[]): Promise<unknown[]>;
  exportDatabase(): Promise<Uint8Array>;
  applyModifications?(mods: ModificationEntry[], signal?: AbortSignal): Promise<void>;
  undoModification?(mod: ModificationEntry): Promise<void>;
  redoModification?(mod: ModificationEntry): Promise<void>;
  flushChanges?(signal?: AbortSignal): Promise<void>;
  discardModifications?(mods: ModificationEntry[], signal?: AbortSignal): Promise<void>;
  updateCell(table: string, rowId: string | number, column: string, value: CellValue, patch?: string): Promise<void>;
  insertRow(table: string, data: Record<string, CellValue>): Promise<string | number | undefined>;
  updateCellBatch(table: string, updates: CellUpdate[]): Promise<void>;
  ping(): Promise<boolean>;
  createTable?(table: string, columns: unknown[], options?: CreateTableOptions): Promise<unknown>;
  writeToFile?(path: string, signal?: AbortSignal): Promise<void>;
}

type EndpointLogger = (
  level: 'log' | 'warn' | 'error',
  ...args: unknown[]
) => void;

function loadBrowserWorkerFactory(endpoint: FakeEndpoint | undefined, options: {
  captureLogger?: (logger: EndpointLogger | undefined) => void;
  outputChannel?: { appendLine(line: string): void };
  maximumFileSizeBytes?: number;
} = {}) {
  const jsCode = esbuild.transformSync(workerFactorySource, {
    loader: 'ts',
    format: 'cjs',
    define: {
      'import.meta.env.VSCODE_BROWSER_EXT': 'true'
    }
  }).code;

  const scriptModule = new Module(workerFactoryPath, module as unknown as Module);
  scriptModule.filename = workerFactoryPath;
  scriptModule.paths = (Module as unknown as { _nodeModulePaths(dirname: string): string[] })
    ._nodeModulePaths(path.dirname(workerFactoryPath));

  const originalRequire = Module.prototype.require;
  Module.prototype.require = function(request: string) {
    if (request === 'vscode') return mockVscode;
    // Without an endpoint of the test's own, the engine itself runs, as in the web.
    if (request.endsWith('core/sqlite-db') && endpoint) {
      return {
        createWorkerEndpoint: (logger?: EndpointLogger) => {
          options.captureLogger?.(logger);
          return endpoint;
        }
      };
    }
    if (request.endsWith('core/rpc')) {
      return {
        connectWorkerPort: () => {
          throw new Error('Browser mode must not create an RPC worker proxy');
        },
        Transfer: class Transfer<T> {
          constructor(public readonly value: T, public readonly transferables: Transferable[]) {}
        }
      };
    }
    if (request.endsWith('platform/threadPool')) {
      return {
        Worker: class Worker {
          constructor() {
            throw new Error('Browser mode must not construct a worker');
          }
        }
      };
    }
    if (request.endsWith('config')) {
      return {
        getMaximumFileSizeBytes: () => options.maximumFileSizeBytes ?? 0,
        getQueryTimeout: () => 5000
      };
    }
    if (request.endsWith('main')) {
      return { GlobalOutputChannel: options.outputChannel ?? null };
    }
    return originalRequire.call(this, request);
  };

  try {
    (scriptModule as unknown as { _compile(code: string, filename: string): void })
      ._compile(jsCode, workerFactoryPath);
  } finally {
    Module.prototype.require = originalRequire;
  }

  return scriptModule.exports as {
    createDatabaseConnection: typeof import('../../src/workerFactory').createDatabaseConnection;
  };
}

describe('workerFactory browser WASM connection', () => {
  beforeEach(() => {
    const dbContent = new Uint8Array([1, 2, 3]);
    const wasmContent = new Uint8Array([4, 5, 6]);

    Object.defineProperty(mockVscode.workspace, 'fs', {
      value: {
        stat: async (uri: { path?: string; fsPath?: string }) => {
          const pathValue = uri.path ?? uri.fsPath ?? '';
          if (pathValue.endsWith('-wal')) {
            throw new Error('No WAL file');
          }
          return { type: mockVscode.FileType.File, size: dbContent.byteLength };
        },
        readFile: async (uri: { path?: string; fsPath?: string }) => {
          const pathValue = uri.path ?? uri.fsPath ?? '';
          if (pathValue.endsWith('sqlite3.wasm')) {
            return wasmContent;
          }
          return dbContent;
        }
      },
      writable: true,
      configurable: true
    });
  });

  it('uses an in-process endpoint and passes raw Uint8Array values directly', async () => {
    let initConfig: DatabaseInitConfig | undefined;
    let updateCellValue: CellValue | undefined;
    let updateCellPatch: string | undefined;
    let insertRowValue: CellValue | undefined;
    let updateBatchValue: CellValue | undefined;
    let createOptions: CreateTableOptions | undefined;

    const endpoint: FakeEndpoint = {
      initializeDatabase: async (_filename, config) => {
        initConfig = config;
        return { isReadOnly: false };
      },
      runQuery: async () => [],
      exportDatabase: async () => new Uint8Array(),
      updateCell: async (_table, _rowId, _column, value, patch) => {
        updateCellValue = value;
        updateCellPatch = patch;
      },
      insertRow: async (_table, data) => {
        insertRowValue = data.blob;
        return 1;
      },
      updateCellBatch: async (_table, updates) => {
        updateBatchValue = updates[0].value;
      },
      ping: async () => true,
      createTable: async (_table, _columns, options) => { createOptions = options; return {}; }
    };

    const workerFactory = loadBrowserWorkerFactory(endpoint);
    const extensionUri = { scheme: 'vscode-vfs', fsPath: '/ext', path: '/ext' } as any;
    const fileUri = {
      scheme: 'vscode-vfs',
      fsPath: '/workspace/test.db',
      path: '/workspace/test.db',
      with: ({ path: nextPath }: { path: string }) => ({
        scheme: 'vscode-vfs',
        fsPath: nextPath,
        path: nextPath
      })
    } as any;

    const bundle = await workerFactory.createDatabaseConnection(extensionUri, null as any);
    const connection = await bundle.establishConnection(fileUri, 'test.db');

    assert.strictEqual(initConfig?.content?.byteLength, 3);
    assert.ok(initConfig && !('walContent' in initConfig), 'WAL bytes are never shipped to the engine');
    assert.strictEqual(initConfig?.wasmBinary?.byteLength, 3);
    assert.strictEqual(connection.isReadOnly, false);

    const blobValue = new Uint8Array([9, 8, 7]);
    // The browser facade calls the in-process endpoint directly, so the patch
    // argument must survive this delegation layer alongside the raw Uint8Array.
    await connection.databaseOps.updateCell('items', 1, 'blob', blobValue, '{"merged":true}');
    await connection.databaseOps.insertRow('items', { blob: blobValue });
    await connection.databaseOps.updateCellBatch('items', [{ rowId: 1, column: 'blob', value: blobValue }]);

    assert.strictEqual(updateCellValue, blobValue);
    assert.strictEqual(updateCellPatch, '{"merged":true}');
    assert.strictEqual(insertRowValue, blobValue);
    assert.strictEqual(updateBatchValue, blobValue);
    await connection.databaseOps.createTable('keyed', [], { withoutRowid: true });
    assert.deepStrictEqual(createOptions, { withoutRowid: true });
  });

  it('opens browser WAL databases read-only instead of silently writing without WAL pages', async () => {
    const dbContent = new Uint8Array([1, 2, 3]);
    const walSize = 3;
    const wasmContent = new Uint8Array([4, 5, 6]);
    let initConfig: DatabaseInitConfig | undefined;

    Object.defineProperty(mockVscode.workspace, 'fs', {
      value: {
        stat: async (uri: { path?: string; fsPath?: string }) => {
          const pathValue = uri.path ?? uri.fsPath ?? '';
          if (pathValue.endsWith('-wal')) {
            return { size: walSize };
          }
          return { type: mockVscode.FileType.File, size: dbContent.byteLength };
        },
        readFile: async (uri: { path?: string; fsPath?: string }) => {
          const pathValue = uri.path ?? uri.fsPath ?? '';
          if (pathValue.endsWith('sqlite3.wasm')) {
            return wasmContent;
          }
          return dbContent;
        }
      },
      writable: true,
      configurable: true
    });

    const endpoint: FakeEndpoint = {
      initializeDatabase: async (_filename, config) => {
        initConfig = config;
        return { isReadOnly: config.readOnlyMode ?? false };
      },
      runQuery: async () => [],
      exportDatabase: async () => new Uint8Array(),
      updateCell: async () => {},
      insertRow: async () => 1,
      updateCellBatch: async () => {},
      ping: async () => true
    };

    const workerFactory = loadBrowserWorkerFactory(endpoint);
    const extensionUri = { scheme: 'vscode-vfs', fsPath: '/ext', path: '/ext' } as any;
    const fileUri = {
      scheme: 'vscode-vfs',
      fsPath: '/workspace/test.db',
      path: '/workspace/test.db',
      with: ({ path: nextPath }: { path: string }) => ({
        scheme: 'vscode-vfs',
        fsPath: nextPath,
        path: nextPath
      })
    } as any;

    const bundle = await workerFactory.createDatabaseConnection(extensionUri, null as any);
    const connection = await bundle.establishConnection(fileUri, 'test.db');

    assert.ok(initConfig && !('walContent' in initConfig), 'WAL bytes are never shipped to the engine');
    assert.strictEqual(initConfig?.readOnlyMode, true);
    assert.strictEqual(connection.isReadOnly, true);
  });

  for (const walSize of [0, 3, 32, 33, 4096]) {
    it(`marks the document as one without the changes in its log only where its -wal of ${walSize} bytes holds more than a header`, async () => {
      Object.defineProperty(mockVscode.workspace, 'fs', {
        value: {
          stat: async (uri: { path?: string; fsPath?: string }) => {
            const pathValue = uri.path ?? uri.fsPath ?? '';
            if (pathValue.endsWith('-wal')) return { size: walSize };
            if (pathValue.endsWith('-journal')) throw Object.assign(new Error('none'), { code: 'FileNotFound' });
            return { type: mockVscode.FileType.File, size: 3 };
          },
          readFile: async () => new Uint8Array([1, 2, 3])
        },
        writable: true,
        configurable: true
      });
      const endpoint: FakeEndpoint = {
        initializeDatabase: async (_filename, config) => ({ isReadOnly: config.readOnlyMode ?? false }),
        runQuery: async () => [],
        exportDatabase: async () => new Uint8Array(),
        updateCell: async () => {},
        insertRow: async () => 1,
        updateCellBatch: async () => {},
        ping: async () => true
      };
      const workerFactory = loadBrowserWorkerFactory(endpoint);
      const fileUri = {
        scheme: 'vscode-vfs', fsPath: '/workspace/test.db', path: '/workspace/test.db',
        with: ({ path: nextPath }: { path: string }) => ({ scheme: 'vscode-vfs', fsPath: nextPath, path: nextPath })
      } as any;
      const bundle = await workerFactory.createDatabaseConnection({ scheme: 'vscode-vfs', fsPath: '/ext', path: '/ext' } as any, null as any);
      const connection = await bundle.establishConnection(fileUri, 'test.db');
      assert.strictEqual(connection.isReadOnly, walSize > 0);
      assert.strictEqual(connection.walFramesUnread, walSize > 32 ? true : undefined);
    });
  }

  it('delegates in-process modification operations through the endpoint', async () => {
    const calls: string[] = [];
    const mod = {
      label: 'Update',
      description: 'Update item',
      modificationType: 'cell_update' as const,
      targetTable: 'items',
      targetRowId: 1,
      targetColumn: 'name',
      priorValue: 'before',
      newValue: 'after'
    };
    const abortController = new AbortController();

    const endpoint: FakeEndpoint = {
      initializeDatabase: async () => ({ isReadOnly: false }),
      runQuery: async () => [],
      exportDatabase: async () => new Uint8Array(),
      applyModifications: async (mods, signal) => {
        assert.deepStrictEqual(mods, [mod]);
        assert.strictEqual(signal, abortController.signal);
        calls.push('apply');
      },
      undoModification: async (entry) => {
        assert.strictEqual(entry, mod);
        calls.push('undo');
      },
      redoModification: async (entry) => {
        assert.strictEqual(entry, mod);
        calls.push('redo');
      },
      flushChanges: async (signal) => {
        assert.strictEqual(signal, abortController.signal);
        calls.push('flush');
      },
      discardModifications: async (mods, signal) => {
        assert.deepStrictEqual(mods, [mod]);
        assert.strictEqual(signal, abortController.signal);
        calls.push('discard');
      },
      writeToFile: async (targetPath, signal) => {
        assert.strictEqual(targetPath, '/workspace/copy.db');
        assert.strictEqual(signal, abortController.signal);
        calls.push('write');
      },
      updateCell: async () => {},
      insertRow: async () => 1,
      updateCellBatch: async () => {},
      ping: async () => true
    };

    const workerFactory = loadBrowserWorkerFactory(endpoint);
    const extensionUri = { scheme: 'vscode-vfs', fsPath: '/ext', path: '/ext' } as any;
    const fileUri = {
      scheme: 'vscode-vfs',
      fsPath: '/workspace/test.db',
      path: '/workspace/test.db',
      with: ({ path: nextPath }: { path: string }) => ({
        scheme: 'vscode-vfs',
        fsPath: nextPath,
        path: nextPath
      })
    } as any;

    const bundle = await workerFactory.createDatabaseConnection(extensionUri, null as any);
    const connection = await bundle.establishConnection(fileUri, 'test.db');

    await connection.databaseOps.applyModifications([mod], abortController.signal);
    await connection.databaseOps.undoModification(mod);
    await connection.databaseOps.redoModification(mod);
    await connection.databaseOps.flushChanges(abortController.signal);
    await connection.databaseOps.discardModifications([mod], abortController.signal);
    await connection.databaseOps.writeToFile('/workspace/copy.db', abortController.signal);

    assert.deepStrictEqual(calls, ['apply', 'undo', 'redo', 'flush', 'discard', 'write']);
  });

  it('routes in-process engine diagnostics to the SQLite Explorer output channel', async () => {
    let logger: EndpointLogger | undefined;
    const lines: string[] = [];
    const endpoint: FakeEndpoint = {
      initializeDatabase: async () => ({ isReadOnly: false }),
      runQuery: async () => [],
      exportDatabase: async () => new Uint8Array(),
      updateCell: async () => {},
      insertRow: async () => 1,
      updateCellBatch: async () => {},
      ping: async () => true
    };

    const workerFactory = loadBrowserWorkerFactory(endpoint, {
      captureLogger: value => { logger = value; },
      outputChannel: { appendLine: line => lines.push(line) }
    });
    await workerFactory.createDatabaseConnection(
      { scheme: 'vscode-vfs', fsPath: '/ext', path: '/ext' } as any,
      null as any
    );

    assert.ok(logger, 'the in-process endpoint must receive a logger');
    logger('warn', 'Skipping view undo:', new Error('definition missing from history entry'));
    assert.strictEqual(
      lines.at(-1),
      '[Worker/warn] Skipping view undo: definition missing from history entry'
    );
  });
});

describe('workerFactory browser WASM connection over files', () => {
  it('opens read-only from its main file alone a database whose rollback journal holds a transaction, for Save As to write to another file', async () => {
    const childProcess = require('node:child_process') as typeof import('node:child_process');
    const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
    const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'web-journal-'));
    const originalFs = mockVscode.workspace.fs;
    const originalWarn = mockVscode.window.showWarningMessage;
    try {
      const file = path.join(dir, 'main.db');
      const db = new DatabaseSync(file);
      db.exec("PRAGMA page_size = 1024; PRAGMA journal_mode = DELETE; CREATE TABLE items(id INTEGER PRIMARY KEY, name TEXT); "
        + "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 200) INSERT INTO items SELECT i, 'before-' || i FROM n;");
      db.close();
      const stopped = childProcess.spawnSync(process.execPath, ['-e', [
        "const { DatabaseSync } = require('node:sqlite');",
        'const db = new DatabaseSync(process.argv[1]);',
        "db.exec(\"PRAGMA cache_size = 2; BEGIN; UPDATE items SET name = 'after-' || id || '-' || hex(randomblob(40));\");",
        "process.kill(process.pid, 'SIGKILL');"
      ].join('\n'), file], { encoding: 'utf8' });
      // Killed by SIGKILL, which Windows reports as an exit with no signal.
      if (process.platform === 'win32') assert.ok(stopped.signal === 'SIGKILL' || (stopped.signal === null && stopped.status !== 0), stopped.stderr);
      else assert.strictEqual(stopped.signal, 'SIGKILL', stopped.stderr);
      const before = [fs.readFileSync(file), fs.readFileSync(`${file}-journal`)];
      const names = (bytes: Uint8Array) => {
        const at = path.join(dir, `read-${Math.random().toString(36).slice(2)}.db`);
        fs.writeFileSync(at, bytes);
        const reader = new DatabaseSync(at, { readOnly: true });
        try {
          return (reader.prepare("SELECT group_concat(name, char(10)) AS names FROM (SELECT name FROM items ORDER BY id)").get() as { names: string }).names;
        } finally {
          reader.close();
        }
      };
      // The workspace's file system, over the disk.
      Object.defineProperty(mockVscode.workspace, 'fs', {
        value: {
          stat: async (uri: { path: string }) => {
            try {
              const found = fs.statSync(uri.path);
              return { type: found.isFile() ? 1 : found.isDirectory() ? 2 : 0, ctime: found.ctimeMs, mtime: found.mtimeMs, size: found.size };
            } catch {
              throw Object.assign(new Error('not found'), { code: 'FileNotFound' });
            }
          },
          readFile: async (uri: { path: string }) => new Uint8Array(fs.readFileSync(uri.path))
        },
        writable: true,
        configurable: true
      });
      const shown: string[] = [];
      mockVscode.window.showWarningMessage = (async (message: string) => { shown.push(String(message)); return undefined; }) as any;
      const workerFactory = loadBrowserWorkerFactory(undefined);
      const root = path.resolve(__dirname, '../..');
      const extensionUri = { scheme: 'vscode-vfs', fsPath: root, path: root } as any;
      const uriOf = (at: string): any => ({ scheme: 'vscode-vfs', fsPath: at, path: at, with: ({ path: next }: { path: string }) => uriOf(next), toString: () => `vscode-vfs://${at}` });
      const bundle = await workerFactory.createDatabaseConnection(extensionUri, null as any);
      const connection = await bundle.establishConnection(uriOf(file), 'main.db');
      assert.strictEqual(connection.isReadOnly, true);
      assert.strictEqual(connection.recoveredView, true);
      assert.strictEqual(shown.length, 1);
      assert.match(shown[0], /is opened read-only from its main file alone, which may be part way through a transaction/);
      const image = await connection.databaseOps.serializeDatabase();
      assert.strictEqual(names(image), names(before[0]));
      await assert.rejects(connection.databaseOps.updateCell('items', 1, 'name', 'edited'));
      assert.deepStrictEqual([fs.readFileSync(file), fs.readFileSync(`${file}-journal`)], before);
      bundle.workerMethods[Symbol.dispose]();
    } finally {
      Object.defineProperty(mockVscode.workspace, 'fs', { value: originalFs, writable: true, configurable: true });
      mockVscode.window.showWarningMessage = originalWarn;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('workerFactory browser journal check', () => {
  const sizes = [
    ['reports a size past what is read to look at its header', 2 ** 40],
    ['reports a size that is not a whole number', 1.5e300],
    ['reports a size past the file size limit', 600_000]
  ] as const;
  for (const [what, size] of sizes) {
    it(`opens read-only, without reading it, a database whose journal ${what}`, async () => {
      const read: string[] = [];
      Object.defineProperty(mockVscode.workspace, 'fs', {
        value: {
          stat: async (uri: { path: string }) => {
            if (uri.path.endsWith('-wal')) throw Object.assign(new Error('none'), { code: 'FileNotFound' });
            return { type: 1, ctime: 0, mtime: 0, size: uri.path.endsWith('-journal') ? size : 3 };
          },
          readFile: async (uri: { path: string }) => { read.push(uri.path); return new Uint8Array([1, 2, 3]); }
        },
        writable: true,
        configurable: true
      });
      let readOnlyMode: boolean | undefined;
      const workerFactory = loadBrowserWorkerFactory({
        initializeDatabase: async (_name, config) => { readOnlyMode = config.readOnlyMode; return { isReadOnly: config.readOnlyMode === true }; }
      } as FakeEndpoint, { maximumFileSizeBytes: size === 600_000 ? 500_000 : 0 });
      const uriOf = (at: string): any => ({ scheme: 'vscode-vfs', fsPath: at, path: at, with: ({ path: next }: { path: string }) => uriOf(next) });
      const bundle = await workerFactory.createDatabaseConnection({ scheme: 'vscode-vfs', fsPath: '/ext', path: '/ext' } as any, null as any);
      const connection = await bundle.establishConnection(uriOf('/workspace/test.db'), 'test.db');
      assert.deepStrictEqual(read.filter(at => at.endsWith('-journal')), []);
      assert.strictEqual(readOnlyMode, true);
      assert.strictEqual(connection.recoveredView, true);
    });
  }

  it('opens for edits a database that its file system serves under any path, with no log or journal taken to be beside it', async () => {
    const lines: string[] = [];
    Object.defineProperty(mockVscode.workspace, 'fs', {
      value: {
        stat: async () => ({ type: 1, ctime: 0, mtime: 0, size: 3 * 2 ** 20 }),
        readFile: async () => new Uint8Array(3 * 2 ** 20)
      },
      writable: true,
      configurable: true
    });
    let readOnlyMode: boolean | undefined;
    const workerFactory = loadBrowserWorkerFactory({
      initializeDatabase: async (_name, config) => { readOnlyMode = config.readOnlyMode; return { isReadOnly: config.readOnlyMode === true }; }
    } as FakeEndpoint, { outputChannel: { appendLine: line => lines.push(line) }, maximumFileSizeBytes: 2 ** 22 });
    const uriOf = (at: string): any => ({ scheme: 'vscode-local-history', fsPath: at, path: at, query: '{"location":"file:///history/entry.db"}', with: ({ path: next }: { path: string }) => uriOf(next) });
    const bundle = await workerFactory.createDatabaseConnection({ scheme: 'vscode-vfs', fsPath: '/ext', path: '/ext' } as any, null as any);
    const connection = await bundle.establishConnection(uriOf('/workspace/test.db'), 'test.db');
    assert.strictEqual(readOnlyMode, false);
    assert.strictEqual(connection.recoveredView, undefined);
    assert.strictEqual(connection.walFramesUnread, undefined);
    assert.deepStrictEqual(lines, ['[SQLite Explorer] Using WebAssembly SQLite backend']);
  });

  it('opens read-only, with its engine open for edits, a database only where VS Code says its file system takes no writes', async () => {
    const outcomes: unknown[] = [];
    for (const writable of [false, true, undefined]) {
      Object.defineProperty(mockVscode.workspace, 'fs', {
        value: {
          stat: async (uri: { path: string }) => {
            if (/-(wal|journal)$/.test(uri.path)) throw Object.assign(new Error('none'), { code: 'FileNotFound' });
            return { type: 1, ctime: 0, mtime: 0, size: 3 };
          },
          readFile: async () => new Uint8Array([1, 2, 3]),
          isWritableFileSystem: () => writable
        },
        writable: true,
        configurable: true
      });
      let readOnlyMode: boolean | undefined;
      const workerFactory = loadBrowserWorkerFactory({
        initializeDatabase: async (_name, config) => { readOnlyMode = config.readOnlyMode; return { isReadOnly: config.readOnlyMode === true }; }
      } as FakeEndpoint);
      const uriOf = (at: string): any => ({ scheme: 'github', fsPath: at, path: at, with: ({ path: next }: { path: string }) => uriOf(next) });
      const bundle = await workerFactory.createDatabaseConnection({ scheme: 'vscode-vfs', fsPath: '/ext', path: '/ext' } as any, null as any);
      const connection = await bundle.establishConnection(uriOf('/workspace/test.db'), 'test.db');
      outcomes.push([writable, readOnlyMode, connection.isReadOnly, connection.fileSystemReadOnly]);
    }
    assert.deepStrictEqual(outcomes, [[false, false, true, true], [true, false, false, undefined], [undefined, false, false, undefined]]);
  });

  it('opens a new untitled database for edits, as before, with no journal looked for', async () => {
    const looked: string[] = [];
    Object.defineProperty(mockVscode.workspace, 'fs', {
      value: {
        stat: async (uri: { scheme: string; path: string }) => {
          looked.push(uri.path);
          // No provider serves the untitled scheme.
          throw Object.assign(new Error(`no provider for ${uri.scheme}`), { code: 'Unavailable' });
        },
        readFile: async (uri: { path: string }) => { looked.push(uri.path); return new Uint8Array([1, 2, 3]); }
      },
      writable: true,
      configurable: true
    });
    let readOnlyMode: boolean | undefined;
    const workerFactory = loadBrowserWorkerFactory({
      initializeDatabase: async (_name, config) => { readOnlyMode = config.readOnlyMode; return { isReadOnly: config.readOnlyMode === true }; }
    } as FakeEndpoint);
    const uriOf = (at: string): any => ({ scheme: 'untitled', fsPath: at, path: at, with: ({ path: next }: { path: string }) => uriOf(next) });
    const bundle = await workerFactory.createDatabaseConnection({ scheme: 'vscode-vfs', fsPath: '/ext', path: '/ext' } as any, null as any);
    const connection = await bundle.establishConnection(uriOf('Untitled-1'), 'Untitled-1');
    assert.strictEqual(readOnlyMode, false);
    assert.strictEqual(connection.recoveredView, undefined);
    assert.deepStrictEqual(looked.filter(at => at.endsWith('-journal')), []);
  });

  for (const size of [4096, 3 * 2 ** 20]) it(`opens for edits, as before, a database whose journal of ${size} bytes is read and has a cleared header`, async () => {
    const read: string[] = [];
    Object.defineProperty(mockVscode.workspace, 'fs', {
      value: {
        stat: async (uri: { path: string }) => {
          if (uri.path.endsWith('-wal')) throw Object.assign(new Error('none'), { code: 'FileNotFound' });
          return { type: 1, ctime: 0, mtime: 0, size: uri.path.endsWith('-journal') ? size : 3 };
        },
        readFile: async (uri: { path: string }) => { read.push(uri.path); return uri.path.endsWith('-journal') ? new Uint8Array(size) : new Uint8Array([1, 2, 3]); }
      },
      writable: true,
      configurable: true
    });
    let readOnlyMode: boolean | undefined;
    const workerFactory = loadBrowserWorkerFactory({
      initializeDatabase: async (_name, config) => { readOnlyMode = config.readOnlyMode; return { isReadOnly: config.readOnlyMode === true }; }
    } as FakeEndpoint);
    const uriOf = (at: string): any => ({ scheme: 'vscode-vfs', fsPath: at, path: at, with: ({ path: next }: { path: string }) => uriOf(next) });
    const bundle = await workerFactory.createDatabaseConnection({ scheme: 'vscode-vfs', fsPath: '/ext', path: '/ext' } as any, null as any);
    const connection = await bundle.establishConnection(uriOf('/workspace/test.db'), 'test.db');
    assert.deepStrictEqual(read.filter(at => at.endsWith('-journal')), ['/workspace/test.db-journal']);
    assert.strictEqual(readOnlyMode, false);
    assert.strictEqual(connection.recoveredView, undefined);
  });
});

describe('workerFactory browser link check', () => {
  it('opens read-only, for Save As to another file, an entry its file system marks as a link, with its engine open for edits', async () => {
    const { File, SymbolicLink } = mockVscode.FileType;
    const originalWarn = mockVscode.window.showWarningMessage;
    const shown: string[] = [];
    mockVscode.window.showWarningMessage = (async (message: string) => { shown.push(String(message)); return undefined; }) as any;
    try {
      const outcomes: unknown[] = [];
      // VS Code's disk provider types a linked file File | SymbolicLink; a plain file is the control.
      // A link read-only for another reason (a -wal with frames, a journal the web cannot judge) keeps that reason alone.
      for (const [type, beside] of [[File | SymbolicLink, 'nothing'], [File, 'nothing'], [File | SymbolicLink, 'a log with frames'], [File | SymbolicLink, 'a journal']] as const) {
        Object.defineProperty(mockVscode.workspace, 'fs', {
          value: {
            stat: async (uri: { path: string }) => {
              if (uri.path.endsWith('-wal')) {
                if (beside === 'a log with frames') return { type: File, ctime: 0, mtime: 0, size: 4096 };
                throw Object.assign(new Error('none'), { code: 'FileNotFound' });
              }
              if (uri.path.endsWith('-journal')) {
                // Neither found nor missing: the web cannot tell whose it is.
                if (beside === 'a journal') throw Object.assign(new Error('refused'), { code: 'NoPermissions' });
                throw Object.assign(new Error('none'), { code: 'FileNotFound' });
              }
              return { type, ctime: 0, mtime: 0, size: 3 };
            },
            readFile: async () => new Uint8Array([1, 2, 3])
          },
          writable: true,
          configurable: true
        });
        let readOnlyMode: boolean | undefined;
        const workerFactory = loadBrowserWorkerFactory({
          initializeDatabase: async (_name, config) => { readOnlyMode = config.readOnlyMode; return { isReadOnly: config.readOnlyMode === true }; }
        } as FakeEndpoint);
        const uriOf = (at: string): any => ({ scheme: 'vscode-vfs', fsPath: at, path: at, with: ({ path: next }: { path: string }) => uriOf(next), toString: () => `vscode-vfs://${at}` });
        const bundle = await workerFactory.createDatabaseConnection({ scheme: 'vscode-vfs', fsPath: '/ext', path: '/ext' } as any, null as any);
        shown.length = 0;
        const connection = await bundle.establishConnection(uriOf('/workspace/linked.db'), 'linked.db');
        const flags = connection as { throughLink?: boolean; recoveredView?: boolean };
        outcomes.push([type, beside, readOnlyMode, connection.isReadOnly, flags.throughLink, flags.recoveredView,
          shown.map(message => /reached through a link.*opened read-only.*Save As makes a copy that can be edited/s.test(message))]);
      }
      assert.deepStrictEqual(outcomes, [
        [File | SymbolicLink, 'nothing', false, true, true, undefined, [true]],
        [File, 'nothing', false, false, undefined, undefined, []],
        [File | SymbolicLink, 'a log with frames', true, true, undefined, undefined, []],
        [File | SymbolicLink, 'a journal', true, true, undefined, true, [false]]
      ]);
    } finally {
      mockVscode.window.showWarningMessage = originalWarn;
    }
  });
});
