import './vscode_mock_setup';

import { describe, it, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  connectWorkerPort,
  DEFAULT_INVOCATION_TIMEOUT_MS,
  rejectPendingInvocations,
  type PendingInvocation
} from '../../src/core/rpc';
import { runReadSnapshot } from '../../src/core/operation-serializer';
import type { DatabaseOperations } from '../../src/core/types';
import type { DatabaseConnectionBundle } from '../../src/connectionTypes';
import { checkBeforeReading } from '../../src/databaseFileSizeLimit';
import { endingWait, noteLockHeld } from '../../src/heldLocks';

// 1. Mock module cache before importing the module under test
const moduleCache = require('module')._cache;

let connectionFailed = false;
let workerTerminated = false;
/** Set: a worker asked to end does not, until `endStuckWorker`. */
let workerEndsStuck = false;
let stuckExits: (() => void)[] = [];
const endStuckWorker = (): void => {
  workerEndsStuck = false;
  for (const exit of stuckExits.splice(0)) exit();
};
// What the extension host handed the last worker thread it made.
let lastWorkerData: unknown;
let wasmWorkerCreationCount = 0;
let wasmWorkerTerminationCount = 0;
let exposedWorkerMethods: string[] = [];
let workerProxy: Record<string, (...args: any[]) => any> = {};
/** Each edit the factory sent with the moment it stops waiting for it. */
let editCallsWithHostWait: Array<{ method: string; at: number; afterMs: number }> = [];
let workerTimeoutPolicy: ((methodName: string, parameters: readonly unknown[]) => number) | undefined;
let pagedHostSaveCalls: unknown[][] = [];
let nativeAvailable = false;
let nativeAvailabilityChecks = 0;
let nativeConnectionCalls = 0;
let nativeBundleFactory: (() => Promise<any>) | undefined;
let outputLines: string[] = [];
let serializeOperationsCalls = 0;
let maximumFileSizeBytes = 0;
let queryTimeoutMs = 5000;
let localFileWritable = true;
let useRealWorkerRpc = false;
let workerMessageHandler: ((data: unknown) => void) | undefined;
let postedWorkerMessages: { correlationId: string; methodName: string; parameters: unknown[] }[] = [];
let realWorkerPending: Map<string, PendingInvocation> | undefined;

const Module = require('module');

// Provide a polyfill for import.meta.env to prevent crashes during TSX evaluation.
// We intercept compilation of workerFactory to inject the polyfill at the top of the file.
const originalCompile = Module.prototype._compile;
Module.prototype._compile = function(content: string, filename: string) {
    if (filename.endsWith('workerFactory.ts')) {
        content = `const import_meta_env = { VSCODE_BROWSER_EXT: false };\n` + content.replace(/import\.meta\.env/g, 'import_meta_env');
    }
    return originalCompile.call(this, content, filename);
};

// We need to intercept required modules in the compiled code
const originalRequire = Module.prototype.require;
Module.prototype.require = function(id: string) {
    if (id === 'vscode') return require('./mocks/vscode').mockVscode;
    if (id.endsWith('/fileWritability')) {
        return { canPersistLocalDatabase: async () => localFileWritable };
    }
    if (id.endsWith('core/rpc')) {
        return {
          connectWorkerPort: (
            port: Parameters<typeof connectWorkerPort>[0],
            methods: string[],
            _onLog?: unknown,
            timeoutPolicy?: (methodName: string, parameters: readonly unknown[]) => number
          ) => {
            exposedWorkerMethods = methods;
            workerTimeoutPolicy = timeoutPolicy;
            if (useRealWorkerRpc) {
              const proxy = connectWorkerPort<Record<string, (...args: unknown[]) => Promise<unknown>>>(
                port, methods, undefined, timeoutPolicy
              );
              realWorkerPending = (proxy as unknown as { __pendingInvocations: Map<string, PendingInvocation> })
                .__pendingInvocations;
              return proxy;
            }
            // The worker's endpoint runs an edit sent with the host's wait as
            // the method it names (createWorkerEndpoint's withinHostWait).
            return new Proxy({}, {
              get: (_target, property) => {
                if (property === 'withinHostWait' && !workerProxy.withinHostWait) {
                  return (method: string, args: unknown[], at: number, afterMs: number) => {
                    editCallsWithHostWait.push({ method, at, afterMs });
                    return workerProxy[method](...args);
                  };
                }
                return workerProxy[property as string];
              },
              has: (_target, property) => property in workerProxy
            });
          },
          DEFAULT_INVOCATION_TIMEOUT_MS,
          rejectPendingInvocations,
          Transfer: class Transfer<T> {
            value: T;
            transferables: Transferable[];

            constructor(value: T, transferables: Transferable[]) {
              this.transferables = transferables;
              // Model the point at which buildMethodProxy posts the payload:
              // transferred buffers detach in the caller and arrive intact in
              // the worker. Keeping this behavior in the mock catches facade
              // code that accidentally transfers a history-owned buffer.
              this.value = transferables.length > 0
                ? structuredClone(value, { transfer: transferables })
                : value;
            }
          }
        };
    }
    if (id.endsWith('platform/threadPool')) {
        return {
          Worker: class Worker {
            #exits: (() => void)[] = [];
            threadId = 7;
            constructor(_script?: unknown, options?: { workerData?: unknown }) {
              wasmWorkerCreationCount++;
              lastWorkerData = options?.workerData;
            }
            terminate() {
              workerTerminated = true;
              // Node says 'exit' once a thread it ended has ended.
              const exits = this.#exits.splice(0);
              if (workerEndsStuck) stuckExits.push(...exits);
              else for (const exit of exits) queueMicrotask(exit);
              wasmWorkerTerminationCount++;
            }
            // Node accepts postMessage after termination without replying.
            // Keep that transport behavior while exercising the real RPC code.
            postMessage(data: typeof postedWorkerMessages[number]) { postedWorkerMessages.push(data); }
            on(_event: string, handler: (data: unknown) => void) { workerMessageHandler = handler; }
            // The extension host ends a worker's save children at its 'exit' (saveChildHost.ts).
            once(event: string, listener: () => void) { if (event === 'exit') this.#exits.push(listener); }
            addEventListener() {}
          }
        };
    }
    if (id.endsWith('config')) {
        return {
          getMaximumFileSizeBytes: () => maximumFileSizeBytes,
          getQueryTimeout: () => queryTimeoutMs
        };
    }
    if (id.endsWith('core/operation-serializer')) {
        // Exercise the desktop facade's own Promise contract directly. The
        // production serializer is async and would otherwise mask a synchronous
        // throw from the facade method it wraps.
        return {
          serializeOperations: (operations: unknown) => {
            serializeOperationsCalls++;
            return operations;
          }
        };
    }
    if (id.endsWith('pagedWritableSave')) {
        return {
          JOURNAL_RECOVERY_REFUSED: 'ERR_JOURNAL_RECOVERY_REFUSED',
          writePagedWritableOverlayToFile: async (...args: unknown[]) => {
            pagedHostSaveCalls.push(args);
            return { requiresReopen: true };
          }
        };
    }
    if (id.endsWith('main')) {
        return { GlobalOutputChannel: { appendLine: (line: string) => outputLines.push(line) } };
    }
    if (id.endsWith('nativeWorker')) {
        return {
          isNativeAvailable: async () => {
            nativeAvailabilityChecks++;
            return nativeAvailable;
          },
          createNativeDatabaseConnection: async () => {
            nativeConnectionCalls++;
            if (nativeBundleFactory) return nativeBundleFactory();
            throw new Error('native connection must not be created without its binary');
          }
        };
    }
    return originalRequire.call(this, id);
};

// Import after interceptors are set up
const workerFactory = require('../../src/workerFactory');
Module.prototype._compile = originalCompile;

import { mockVscode } from './mocks/vscode';

describe('workerFactory error path tests', () => {
  beforeEach(() => {
    connectionFailed = false;
    workerTerminated = false;
    wasmWorkerCreationCount = 0;
    wasmWorkerTerminationCount = 0;
    exposedWorkerMethods = [];
    workerTimeoutPolicy = undefined;
    pagedHostSaveCalls = [];
    nativeAvailable = false;
    nativeAvailabilityChecks = 0;
    nativeConnectionCalls = 0;
    nativeBundleFactory = undefined;
    outputLines = [];
    serializeOperationsCalls = 0;
    maximumFileSizeBytes = 0;
    queryTimeoutMs = 5000;
    localFileWritable = true;
    useRealWorkerRpc = false;
    workerMessageHandler = undefined;
    postedWorkerMessages = [];
    realWorkerPending = undefined;
    workerProxy = {
      initializeDatabase: async () => {
        if (connectionFailed) throw new Error('Connection failed');
        return { isReadOnly: false };
      }
    };

    // Reset VSCode mock behaviors
    Object.defineProperty(mockVscode.workspace, 'fs', {
      value: {
        readFile: async () => new Uint8Array(),
        stat: async () => ({ size: 0 })
      },
      writable: true,
      configurable: true
    });
    Object.defineProperty(mockVscode.Uri, 'joinPath', {
      value: () => ({ scheme: 'file', fsPath: '/test/path/assets/sqlite3.wasm' }),
      writable: true,
      configurable: true
    });
  });

  afterEach(() => {
    // Restore the original require implementation to avoid leaking to other tests
    Module.prototype.require = originalRequire;
    mock.restoreAll();
  });

  // The factory derives the sibling -wal URI via uri.with() (WAL read-only
  // gate), so database-file mocks must implement it like real vsc.Uri does.
  const testDbUri = () => ({
    scheme: 'file',
    fsPath: '/test/db.sqlite',
    path: '/test/db.sqlite',
    with({ path: nextPath }: { path: string }) {
      return { ...this, path: nextPath, fsPath: nextPath };
    }
  } as any);

  it('opens an OS-read-only local file read-only in the WASM backend', async () => {
    localFileWritable = false;
    let requestedReadOnly: boolean | undefined;
    workerProxy.initializeDatabase = async (_name, transferred) => {
      requestedReadOnly = transferred.value.readOnlyMode;
      return { isReadOnly: requestedReadOnly, storage: 'memory' };
    };
    const bundle = await workerFactory.createDatabaseConnection(
      { scheme: 'file', fsPath: '/test/extensionPath' } as any
    );
    try {
      const connected = await bundle.establishConnection(testDbUri(), 'db.sqlite');
      assert.strictEqual(requestedReadOnly, true);
      assert.strictEqual(connected.isReadOnly, true);
    } finally {
      bundle.workerMethods[Symbol.dispose]();
    }
  });

  // A local database reached through a link: a URI for the link, and a
  // workspace.fs.stat that reports what is on disk.
  function linkedDatabase(t: { after(fn: () => void): void }) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'linked-wal-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    fs.mkdirSync(path.join(directory, 'sub'));
    const target = path.join(directory, 'sub', 'real.sqlite');
    fs.writeFileSync(target, Buffer.alloc(2048));
    const link = path.join(directory, 'link.sqlite');
    fs.symlinkSync(target, link);
    mock.method(mockVscode.workspace.fs, 'stat', async (uri: { fsPath: string }) => {
      try {
        return { size: fs.statSync(uri.fsPath).size };
      } catch (error) {
        if ((error as { code?: string }).code === 'ENOENT') {
          throw Object.assign(new Error('not found'), { code: 'FileNotFound' });
        }
        throw error;
      }
    });
    const uri = {
      scheme: 'file',
      fsPath: link,
      path: link,
      with({ path: nextPath }: { path: string }) {
        return { ...this, path: nextPath, fsPath: nextPath };
      }
    } as any;
    return { target, uri };
  }

  async function readOnlyModeRequested(uri: unknown): Promise<boolean | undefined> {
    let requested: boolean | undefined;
    workerProxy.initializeDatabase = async (_name, transferred) => {
      requested = transferred.value.readOnlyMode;
      return { isReadOnly: requested, storage: 'memory' };
    };
    const bundle = await workerFactory.createDatabaseConnection({ scheme: 'file', fsPath: '/test/extensionPath' } as any);
    try {
      await bundle.establishConnection(uri, 'link.sqlite');
    } finally {
      bundle.workerMethods[Symbol.dispose]();
    }
    return requested;
  }

  const LINKS = process.platform === 'win32' ? 'links need extra rights on Windows' : false;

  it('opens a linked local database read-only when the -wal beside the file the link leads to holds frames', { skip: LINKS }, async (t) => {
    const { target, uri } = linkedDatabase(t);
    fs.writeFileSync(`${target}-wal`, Buffer.alloc(32 + 24 + 4096));
    assert.strictEqual(await readOnlyModeRequested(uri), true);
  });

  it('tells the worker when the frames are beside the file a link leads to and not beside the link', { skip: LINKS }, async (t) => {
    const { target, uri } = linkedDatabase(t);
    const told = async (at: unknown) => {
      let besideTarget: unknown;
      workerProxy.initializeDatabase = async (_name, transferred) => {
        besideTarget = transferred.value.walFramesBesideTargetOnly;
        return { isReadOnly: transferred.value.readOnlyMode, storage: 'paged' };
      };
      const bundle = await workerFactory.createDatabaseConnection({ scheme: 'file', fsPath: '/test/extensionPath' } as any);
      try {
        await bundle.establishConnection(at, 'link.sqlite');
      } finally {
        bundle.workerMethods[Symbol.dispose]();
      }
      return besideTarget;
    };
    fs.writeFileSync(`${target}-wal`, Buffer.alloc(32 + 24 + 4096));
    assert.strictEqual(await told(uri), true);
    // Control: frames beside the path as given, and no frames, as before.
    assert.strictEqual(await told({ ...uri, fsPath: target, path: target }), false);
    fs.writeFileSync(`${target}-wal`, Buffer.alloc(0));
    assert.strictEqual(await told(uri), false);
  });

  it('refuses a linked local database over the size limit when the -wal beside the file the link leads to holds frames', { skip: LINKS }, async (t) => {
    const { target, uri } = linkedDatabase(t);
    fs.writeFileSync(`${target}-wal`, Buffer.alloc(32 + 24 + 4096));
    maximumFileSizeBytes = 1024;
    const bundle = await workerFactory.createDatabaseConnection({ scheme: 'file', fsPath: '/test/extensionPath' } as any);
    try {
      await assert.rejects(() => bundle.establishConnection(uri, 'link.sqlite'), /uncheckpointed WAL data/);
    } finally {
      bundle.workerMethods[Symbol.dispose]();
    }
  });

  it('refuses a local database over the size limit when the -wal beside its path holds frames, as before', { skip: LINKS }, async (t) => {
    const { target, uri } = linkedDatabase(t);
    fs.writeFileSync(`${target}-wal`, Buffer.alloc(32 + 24 + 4096));
    maximumFileSizeBytes = 1024;
    const bundle = await workerFactory.createDatabaseConnection({ scheme: 'file', fsPath: '/test/extensionPath' } as any);
    try {
      await assert.rejects(() => bundle.establishConnection({ ...uri, fsPath: target, path: target }, 'real.sqlite'), /uncheckpointed WAL data/);
    } finally {
      bundle.workerMethods[Symbol.dispose]();
    }
  });

  it('opens a local database read-only, naming its rollback journal, where a link or a pipe is at the journal\'s name', { skip: LINKS }, async (t) => {
    const { target, uri } = linkedDatabase(t);
    const warnings = mock.method(mockVscode.window, 'showWarningMessage', async () => undefined);
    const elsewhere = `${target}.elsewhere`;
    fs.writeFileSync(elsewhere, '');
    for (const [label, make] of [
      ['a link', () => fs.symlinkSync(elsewhere, `${target}-journal`)],
      ['a pipe', () => execFileSync('mkfifo', [`${target}-journal`])]
    ] as const) {
      fs.rmSync(`${target}-journal`, { force: true });
      make();
      warnings.mock.resetCalls();
      outputLines.length = 0;
      assert.strictEqual(await readOnlyModeRequested(uri), true, label);
      assert.match(String(warnings.mock.calls.at(-1)?.arguments[0]), /opened read-only: the name of its rollback journal/, label);
      assert.ok(outputLines.some(line => line.includes(`'${fs.realpathSync(target)}-journal' is not a regular file`)), label);
    }
    // Control: a link whose text is /dev/null, an empty file and no journal open writable, as before.
    for (const make of [
      () => fs.symlinkSync('/dev/null', `${target}-journal`),
      () => fs.writeFileSync(`${target}-journal`, ''),
      () => {}
    ]) {
      fs.rmSync(`${target}-journal`, { force: true });
      make();
      assert.strictEqual(await readOnlyModeRequested(uri), false);
    }
  });

  it('opens a linked local database writable beside no -wal, an empty one or a header-only one, as before', { skip: LINKS }, async (t) => {
    const { target, uri } = linkedDatabase(t);
    assert.strictEqual(await readOnlyModeRequested(uri), false);
    for (const wal of [Buffer.alloc(0), Buffer.alloc(32)]) {
      fs.writeFileSync(`${target}-wal`, wal);
      assert.strictEqual(await readOnlyModeRequested(uri), false);
    }
  });

  it('forwards Create Table options through the desktop WASM facade', async () => {
    const calls: unknown[][] = [];
    workerProxy.createTable = async (...args: unknown[]) => { calls.push(args); return {}; };
    const bundle = await workerFactory.createDatabaseConnection({ scheme: 'file', fsPath: '/test/extensionPath' } as any);
    try {
      const connected = await bundle.establishConnection(testDbUri(), 'db.sqlite');
      await connected.databaseOps.createTable('keyed', [], { withoutRowid: true });
      assert.deepStrictEqual(calls, [['keyed', [], { withoutRowid: true }]]);
    } finally { bundle.workerMethods[Symbol.dispose](); }
  });

  it('opens with WASM without an error notification when the install has no native binary', async () => {
    const showErrorMessage = mock.method(mockVscode.window, 'showErrorMessage');
    const extensionUri = { scheme: 'file', fsPath: '/test/natives-less-extension' } as any;

    const bundle = await workerFactory.createDatabaseConnection(extensionUri, null as any);
    const connection = await bundle.establishConnection(testDbUri(), 'test.sqlite');

    assert.strictEqual(nativeAvailabilityChecks, 1);
    assert.strictEqual(nativeConnectionCalls, 0);
    assert.strictEqual(await connection.databaseOps.engineKind, 'wasm');
    assert.strictEqual(showErrorMessage.mock.callCount(), 0);
    assert.deepStrictEqual(outputLines, ['[SQLite Explorer] Using WebAssembly SQLite backend']);
  });

  it('opens a native database above maxFileSize without changing the configured limit', async () => {
    nativeAvailable = true;
    maximumFileSizeBytes = 1024;
    let opened = 0;
    const connection = { databaseOps: { engineKind: Promise.resolve('native') }, isReadOnly: false, storage: 'native' };
    nativeBundleFactory = async () => ({ workerMethods: { [Symbol.dispose]() {} },
      establishConnection: async () => { opened++; return connection; } });
    mock.method(mockVscode.workspace.fs, 'stat', async () => ({ size: 2048 }));
    const bundle = await workerFactory.createDatabaseConnection({ scheme: 'file', fsPath: '/test/extension' });
    try {
      assert.strictEqual(await bundle.establishConnection(testDbUri(), 'large.db'), connection);
      assert.strictEqual(opened, 1);
      assert.strictEqual(wasmWorkerCreationCount, 0);
      assert.strictEqual(maximumFileSizeBytes, 1024);
    } finally { bundle.workerMethods[Symbol.dispose](); }
  });

  it('retains maxFileSize and the WASM size refusal when native open fails for a large database', async () => {
    nativeAvailable = true;
    maximumFileSizeBytes = 1024;
    let nativeOpens = 0;
    let requestedMaxSize: number | undefined;
    const wasmSizeError = new Error('file size (2048 bytes) exceeds the maximum allowed size (1024 bytes)');
    nativeBundleFactory = async () => ({
      workerMethods: { [Symbol.dispose]() {} },
      establishConnection: async () => { nativeOpens++; throw new Error('native open failed'); }
    });
    mock.method(mockVscode.workspace.fs, 'stat', async (uri: { path: string }) => ({ size: uri.path.endsWith('-wal') ? 0 : 2048 }));
    workerProxy.initializeDatabase = async (_name, transferred) => {
      requestedMaxSize = transferred.value.maxSize;
      throw wasmSizeError;
    };
    const bundle = await workerFactory.createDatabaseConnection({ scheme: 'file', fsPath: '/test/extension' });
    try {
      let refusal: Error | undefined;
      await assert.rejects(() => bundle.establishConnection(testDbUri(), 'large.db'), (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /exceeds the maximum allowed size.*maxFileSize/);
        refusal = error;
        return true;
      });
      assert.strictEqual(nativeOpens, 1);
      assert.strictEqual(requestedMaxSize, 1024);
      assert.strictEqual(refusal?.cause, wasmSizeError);
      assert.strictEqual(wasmWorkerCreationCount, 1);
      assert.strictEqual(workerTerminated, true);
      assert.strictEqual(maximumFileSizeBytes, 1024);
    } finally { bundle.workerMethods[Symbol.dispose](); }
  });

  it('opens read-only on WebAssembly, its engine as for edits and saying why, a database the native engine refuses for a file beside it', async () => {
    nativeAvailable = true;
    localFileWritable = true;
    let nativeOpens = 0;
    const refusal = Object.assign(
      new Error("SQLite Explorer does not use '/test/db.sqlite-wal', which SQLite would take as part of the database: it belongs to another account."),
      { code: 'ERR_JOURNAL_RECOVERY_REFUSED' }
    );
    const nativeError = new Error('Failed to open database "db.sqlite": refused', { cause: refusal });
    nativeBundleFactory = async () => ({
      workerMethods: { [Symbol.dispose]() {} },
      establishConnection: async () => { nativeOpens++; throw nativeError; }
    });
    let requestedReadOnly: boolean | undefined;
    workerProxy.initializeDatabase = async (_name, transferred) => {
      requestedReadOnly = transferred.value.readOnlyMode;
      return { isReadOnly: requestedReadOnly, storage: 'memory' };
    };
    const warnings = mock.method(mockVscode.window, 'showWarningMessage', async () => undefined);
    const bundle = await workerFactory.createDatabaseConnection({ scheme: 'file', fsPath: '/test/extension' });
    try {
      const connected = await bundle.establishConnection(testDbUri(), 'db.sqlite');
      assert.strictEqual(nativeOpens, 1);
      assert.strictEqual(wasmWorkerCreationCount, 1);
      assert.strictEqual(requestedReadOnly, false);
      assert.strictEqual(connected.isReadOnly, true);
      assert.strictEqual(connected.besideRefused, true);
      assert.deepStrictEqual(outputLines.filter(line => /falling back to WASM/.test(line)), []);
      assert.ok(outputLines.some(line => line.includes(refusal.message)));
      // The log is refused and holds nothing: another program has the database open.
      assert.deepStrictEqual(warnings.mock.calls.map(call => call.arguments[0]), ['{0} is opened read-only: SQLite Explorer does not use a file beside it that SQLite would take as part of the database (the output channel says why). If a program has the database open, close it, then reopen the database here. Save As makes a copy that can be edited.']);
    } finally { bundle.workerMethods[Symbol.dispose](); }
  });

  it('writes down why the native engine refused a file beside a database that WebAssembly opens read-only for a reason of its own, and says that reason alone', async () => {
    nativeAvailable = true;
    localFileWritable = true;
    const refusal = Object.assign(
      new Error("SQLite Explorer does not use '/test/db.sqlite-wal', which SQLite would take as part of the database: it belongs to another account."),
      { code: 'ERR_JOURNAL_RECOVERY_REFUSED' }
    );
    nativeBundleFactory = async () => ({
      workerMethods: { [Symbol.dispose]() {} },
      establishConnection: async () => { throw new Error('Failed to open database "db.sqlite": refused', { cause: refusal }); }
    });
    // The worker opens the file read-only, as it does page-on-demand.
    workerProxy.initializeDatabase = async () => ({ isReadOnly: true, storage: 'paged' });
    const warnings = mock.method(mockVscode.window, 'showWarningMessage', async () => undefined);
    const bundle = await workerFactory.createDatabaseConnection({ scheme: 'file', fsPath: '/test/extension' });
    try {
      const connected = await bundle.establishConnection(testDbUri(), 'db.sqlite');
      assert.strictEqual(connected.isReadOnly, true);
      assert.strictEqual(connected.besideRefused, undefined);
      assert.ok(outputLines.some(line => line.includes(refusal.message)));
      assert.ok(warnings.mock.calls.every(call => !/does not use a file beside it/.test(String(call.arguments[0]))));
      assert.match(String(warnings.mock.calls.at(-1)?.arguments[0]), /page-on-demand as read-only/);
    } finally { bundle.workerMethods[Symbol.dispose](); }
  });

  // The native engine's refusal of a file beside the database, as natives/native-worker.js words it.
  const refusalOf = (name: string, reason: string) => Object.assign(
    new Error(`SQLite Explorer does not use '${name}', which SQLite would take as part of the database: ${reason}`),
    { code: 'ERR_JOURNAL_RECOVERY_REFUSED' }
  );
  const WRITERS_REASON = "it can be changed by accounts that cannot change the database. Give it the same permissions as the database and none inherited from its folder (or ask its owner to), then open the database again.";
  const WIDER_REASON = "it can be changed by accounts that cannot change the database. Give it the same permissions as the database and none inherited from its folder (or ask its owner to), or use Save As to a folder only you can change.";
  const OWNER_REASON = "it belongs to another account, which the database's owner and permissions do not let change the database. Ask the person who uses that account about it, or copy the database file alone into a folder of your own and open the copy.";
  const FRAMES_NOTICE = {
    permissions: "{0} is opened read-only, without the changes still in its write-ahead log: SQLite Explorer does not use '{1}' (the output channel says why). If a program has the database open, close it, then reopen the database here. If none has, open the database once with the program that wrote it, or give '{1}' the same permissions as the database and none inherited from its folder, then reopen it here.",
    named: "{0} is opened read-only, without the changes still in its write-ahead log: SQLite Explorer does not use '{1}' (the output channel says why). If a program has the database open, close it, then reopen the database here. If none has, open the database once with the program that wrote it, then reopen it here.",
    unnamed: '{0} is opened read-only, without the changes still in its write-ahead log: SQLite Explorer does not use a file beside it that SQLite would take as part of the database (the output channel says why). If a program has the database open, close it, then reopen the database here. If none has, open the database once with the program that wrote it, then reopen it here.'
  };
  const WAL_NOTICE = '{0} has WAL changes the WebAssembly SQLite backend cannot read, so it is opened read-only and the data shown may be incomplete. Run "PRAGMA wal_checkpoint(TRUNCATE)" on the database (or close the program writing to it), then reopen it.';
  const BESIDE_NOTICE = '{0} is opened read-only: SQLite Explorer does not use a file beside it that SQLite would take as part of the database (the output channel says why). Save As makes a copy that can be edited.';
  const HELD_NOTICE = '{0} is opened read-only: SQLite Explorer does not use a file beside it that SQLite would take as part of the database (the output channel says why). If a program has the database open, close it, then reopen the database here. Save As makes a copy that can be edited.';

  /**
   * Opens db.sqlite, whose -wal is `walBytes` long, on WebAssembly once the
   * native engine refused `refusal`, or on WebAssembly alone without one:
   * what the open returned, the notices shown, and the arguments of a text.
   */
  async function openBeside(refusal: Error | undefined, walBytes: number) {
    nativeAvailable = refusal !== undefined;
    localFileWritable = true;
    nativeBundleFactory = async () => ({
      workerMethods: { [Symbol.dispose]() {} },
      establishConnection: async () => { throw new Error('Failed to open database "db.sqlite": refused', { cause: refusal }); }
    });
    mock.method(mockVscode.workspace.fs, 'stat', async (uri: { path: string }) => ({ size: uri.path.endsWith('-wal') ? walBytes : 2048 }));
    workerProxy.initializeDatabase = async (_name, transferred) => ({ isReadOnly: transferred.value.readOnlyMode, storage: 'memory' });
    const texts = mock.method(mockVscode.l10n, 't', (key: string) => key);
    const warnings = mock.method(mockVscode.window, 'showWarningMessage', async () => undefined);
    const bundle = await workerFactory.createDatabaseConnection({ scheme: 'file', fsPath: '/test/extension' });
    try {
      const connected = await bundle.establishConnection(testDbUri(), 'db.sqlite');
      return {
        connected,
        shown: warnings.mock.calls.map(call => String(call.arguments[0])),
        argumentsOf: (key: string) => texts.mock.calls.find(call => call.arguments[0] === key)?.arguments.slice(1)
      };
    } finally { bundle.workerMethods[Symbol.dispose](); }
  }

  for (const [reason, notice] of [[WRITERS_REASON, FRAMES_NOTICE.permissions], [WIDER_REASON, FRAMES_NOTICE.permissions], [OWNER_REASON, FRAMES_NOTICE.named]] as const) {
    it(`says how to open for edits, without the advice to checkpoint, a database whose log holds changes once the native engine refused its log for ${reason === OWNER_REASON ? 'its owner' : 'the accounts that can change it'}`, async () => {
      const refusal = refusalOf('/test/db.sqlite-wal', reason);
      const { connected, shown, argumentsOf } = await openBeside(refusal, 4096);
      assert.deepStrictEqual(shown, [notice]);
      assert.deepStrictEqual(argumentsOf(notice), ['db.sqlite', 'db.sqlite-wal']);
      assert.ok(outputLines.some(line => line.includes(refusal.message)));
      assert.deepStrictEqual(outputLines.filter(line => /wal_checkpoint/.test(line)), []);
      assert.strictEqual(connected.isReadOnly, true);
      assert.strictEqual(connected.besideRefused, undefined);
      assert.strictEqual(connected.walFramesUnread, true);
    });
  }

  it('says how to open for edits a database whose log holds changes once the native engine refused a file beside it it does not name', async () => {
    const refusal = Object.assign(new Error('The files beside the database could not be checked.'), { code: 'ERR_JOURNAL_RECOVERY_REFUSED' });
    const { connected, shown, argumentsOf } = await openBeside(refusal, 4096);
    assert.deepStrictEqual(shown, [FRAMES_NOTICE.unnamed]);
    assert.deepStrictEqual(argumentsOf(FRAMES_NOTICE.unnamed), ['db.sqlite']);
    assert.strictEqual(connected.walFramesUnread, true);
  });

  for (const suffix of ['-wal', '-shm']) {
    it(`says to close the program that has it open, for a database the native engine refused its ${suffix} beside and whose log holds no changes`, async () => {
      const { connected, shown } = await openBeside(refusalOf(`/test/db.sqlite${suffix}`, OWNER_REASON), 0);
      assert.deepStrictEqual(shown, [HELD_NOTICE]);
      assert.strictEqual(connected.isReadOnly, true);
      assert.strictEqual(connected.besideRefused, true);
      assert.strictEqual(connected.walFramesUnread, undefined);
    });
  }

  it('keeps its notice for a database the native engine refused its rollback journal beside', async () => {
    const { connected, shown } = await openBeside(refusalOf('/test/db.sqlite-journal', OWNER_REASON), 0);
    assert.strictEqual(connected.besideRefused, true);
    assert.strictEqual(connected.walFramesUnread, undefined);
    assert.deepStrictEqual(shown, [BESIDE_NOTICE]);
  });

  it('keeps the notice of a WebAssembly open whose log holds changes, and marks the document as one without them', async () => {
    const { connected, shown } = await openBeside(undefined, 4096);
    assert.deepStrictEqual(shown, [WAL_NOTICE]);
    assert.strictEqual(connected.isReadOnly, true);
    assert.strictEqual(connected.walFramesUnread, true);
  });

  for (const walBytes of [0, 32]) {
    it(`opens for edits, unmarked and with no notice, a WebAssembly database whose log is ${walBytes} bytes long`, async () => {
      const { connected, shown } = await openBeside(undefined, walBytes);
      assert.strictEqual(connected.isReadOnly, false);
      assert.strictEqual(connected.walFramesUnread, undefined);
      assert.deepStrictEqual(shown, []);
    });
  }

  it('refuses a database past the size limit whose log holds changes, once the native engine refused its log, with how to open it and not with the advice to checkpoint', async () => {
    maximumFileSizeBytes = 1024;
    const refusal = refusalOf('/test/db.sqlite-wal', WRITERS_REASON);
    await assert.rejects(openBeside(refusal, 4096), (error: Error) => {
      assert.ok(error.message.startsWith(refusal.message), error.message);
      assert.match(error.message, /If a program has the database open, close it, then reopen the database here\. If none has, open the database once with the program that wrote it, or give 'db\.sqlite-wal' the same permissions as the database and none inherited from its folder, then reopen it here\.$/);
      assert.doesNotMatch(error.message, /wal_checkpoint/);
      return true;
    });
  });

  it('refuses a WebAssembly database past the size limit whose log holds changes with the advice to checkpoint, as before', async () => {
    maximumFileSizeBytes = 1024;
    await assert.rejects(openBeside(undefined, 4096), /Run "PRAGMA wal_checkpoint\(TRUNCATE\)" on the database \(or close the program writing to it\), then reopen it\.$/);
  });

  it('words the refusals whose remedy is to give the file the database\'s permissions as the notice expects', () => {
    const host = fs.readFileSync(path.resolve(__dirname, '../../src/pagedWritableSave.ts'), 'utf8');
    const worker = fs.readFileSync(path.resolve(__dirname, '../../natives/native-worker.js'), 'utf8');
    const quoted = (text: string) => `'${text.replace(/'/g, "\\'")}'`;
    assert.ok(host.includes(`export const WRITERS_REASON = ${quoted(WRITERS_REASON)};`));
    assert.ok(host.includes(`export const WIDER_REASON = ${quoted(WIDER_REASON)};`));
    assert.ok(worker.includes(`const WRITERS_REASON = ${quoted(WRITERS_REASON)};`));
    assert.ok(worker.includes(`const OWNER_REASON = ${quoted(OWNER_REASON)};`));
  });

  it('does not create an unused WASM worker when the native connection succeeds', async () => {
    nativeAvailable = true;
    let nativeDisposals = 0;
    nativeBundleFactory = async () => ({
      workerMethods: {
        initializeDatabase: async () => ({ isReadOnly: false }),
        runQuery: async () => [],
        exportDatabase: async () => new Uint8Array(),
        [Symbol.dispose]: () => { nativeDisposals++; }
      },
      establishConnection: async () => ({
        databaseOps: { engineKind: Promise.resolve('native') },
        isReadOnly: false,
        storage: 'native'
      })
    });

    const bundle = await workerFactory.createDatabaseConnection(
      { scheme: 'file', fsPath: '/test/extensionPath' } as any,
      null as any
    );
    await bundle.establishConnection(testDbUri(), 'test.sqlite');

    assert.strictEqual(wasmWorkerCreationCount, 0);
    bundle.workerMethods[Symbol.dispose]();
    assert.strictEqual(nativeDisposals, 1);
    assert.strictEqual(wasmWorkerTerminationCount, 0);
  });

  it('disposes both sides of a native-to-WASM open fallback exactly once', async () => {
    nativeAvailable = true;
    let nativeDisposals = 0;
    nativeBundleFactory = async () => ({
      workerMethods: {
        initializeDatabase: async () => ({ isReadOnly: false }),
        runQuery: async () => [],
        exportDatabase: async () => new Uint8Array(),
        [Symbol.dispose]: () => { nativeDisposals++; }
      },
      establishConnection: async () => {
        throw new Error('native open refused this database');
      }
    });

    const bundle = await workerFactory.createDatabaseConnection(
      { scheme: 'file', fsPath: '/test/extensionPath' } as any,
      null as any
    );
    const connection = await bundle.establishConnection(testDbUri(), 'test.sqlite');
    assert.strictEqual(await connection.databaseOps.engineKind, 'wasm');
    assert.strictEqual(nativeDisposals, 1, 'failed native worker must be retired immediately');
    assert.strictEqual(wasmWorkerCreationCount, 1);

    bundle.workerMethods[Symbol.dispose]();
    bundle.workerMethods[Symbol.dispose]();
    assert.strictEqual(nativeDisposals, 1);
    assert.strictEqual(wasmWorkerTerminationCount, 1);
  });

  describe('a schema that uses a module only the WebAssembly build has', () => {
    let nativeOpens = 0;
    let nativeDisposals = 0;
    let moduleChecks = 0;
    let checkResult: () => Promise<unknown>;
    const nativeConnection = () => ({
      databaseOps: { engineKind: Promise.resolve('native') },
      isReadOnly: false,
      findTablesWithMissingModules: async (modules: readonly string[]) => {
        moduleChecks++;
        assert.deepStrictEqual(modules, ['fts3', 'fts3tokenize', 'fts4', 'fts4aux']);
        return checkResult();
      }
    });

    beforeEach(() => {
      nativeAvailable = true;
      nativeOpens = 0;
      nativeDisposals = 0;
      moduleChecks = 0;
      checkResult = async () => ({ checked: true, tables: [{ table: 'docs_fts', module: 'fts4' }] });
      workerProxy.runQuery = async () => [];
      nativeBundleFactory = async () => ({
        workerMethods: { [Symbol.dispose]: () => { nativeDisposals++; } },
        establishConnection: async () => { nativeOpens++; return nativeConnection(); }
      });
      mock.method(mockVscode.workspace.fs, 'stat', async (uri: { path: string }) => ({ size: uri.path.endsWith('-wal') ? 0 : 2048 }));
    });

    const open = async (backupEngine?: 'native' | 'wasm') => {
      const bundle = await workerFactory.createDatabaseConnection({ scheme: 'file', fsPath: '/test/extension' });
      const connection = await bundle.establishConnection(testDbUri(), 'docs.db', false, false, backupEngine);
      return { bundle, connection, engine: await connection.databaseOps.engineKind };
    };

    it('opens it with WASM under an unlimited maxFileSize and retires native once', async () => {
      maximumFileSizeBytes = 0;
      const { bundle, engine } = await open();
      assert.strictEqual(engine, 'wasm');
      assert.strictEqual(nativeDisposals, 1);
      assert.strictEqual(wasmWorkerCreationCount, 1);
      assert.deepStrictEqual(outputLines.filter(line => line.startsWith('[SQLite Explorer] docs.db: ')), [
        '[SQLite Explorer] docs.db: table "docs_fts" uses fts4, which the native SQLite engine does not include; '
        + 'opening it with the WebAssembly engine.'
      ]);
      bundle.workerMethods[Symbol.dispose]();
      bundle.workerMethods[Symbol.dispose]();
      assert.strictEqual(nativeDisposals, 1);
      assert.strictEqual(wasmWorkerTerminationCount, 1);
    });

    it('keeps native without a WASM worker when maxFileSize refuses the file', async () => {
      maximumFileSizeBytes = 1024;
      const { bundle, engine } = await open();
      try {
        assert.strictEqual(engine, 'native');
        assert.strictEqual(wasmWorkerCreationCount, 0);
        assert.strictEqual(nativeDisposals, 0);
        const logged = outputLines.filter(line => line.startsWith('[SQLite Explorer] docs.db: '));
        assert.strictEqual(logged.length, 1);
        assert.match(logged[0], /uses fts4.*larger than sqliteExplorer\.maxFileSize.*stays on the native engine/);
      } finally { bundle.workerMethods[Symbol.dispose](); }
    });

    it('keeps the native connection open when the WASM open fails', async () => {
      workerProxy.initializeDatabase = async () => { throw new Error('rollback journal needs recovery'); };
      const { bundle, engine } = await open();
      try {
        assert.strictEqual(engine, 'native');
        assert.strictEqual(nativeDisposals, 0);
        assert.match(
          outputLines.find(line => line.startsWith('[SQLite Explorer] docs.db: ')) ?? '',
          /WebAssembly engine could not open it \(rollback journal needs recovery\), so the file stays on the native engine/
        );
      } finally { bundle.workerMethods[Symbol.dispose](); }
    });

    it('keeps native and says so when the check cannot finish or is past its bounds', async () => {
      for (const [result, line] of [
        [async () => { throw new Error('database is locked'); }, /could not check the schema .*\(database is locked\); using the native engine/],
        [async () => ({ checked: false, reason: 'more than 256 virtual tables might use them' }), /did not check .*more than 256 virtual tables might use them/]
      ] as const) {
        checkResult = result;
        outputLines = [];
        const { bundle, engine } = await open();
        try {
          assert.strictEqual(engine, 'native');
          assert.strictEqual(wasmWorkerCreationCount, 0);
          assert.match(outputLines.find(entry => entry.startsWith('[SQLite Explorer] docs.db: ')) ?? '', line);
        } finally { bundle.workerMethods[Symbol.dispose](); }
      }
    });

    it('opens the database read-only on WebAssembly, as a refusal at the open does, where the check meets a refusal of a file beside it', async () => {
      const refusal = Object.assign(
        new Error("SQLite Explorer does not use '/test/db.sqlite-wal', which SQLite would take as part of the database: it belongs to another account."),
        { code: 'ERR_JOURNAL_RECOVERY_REFUSED' }
      );
      checkResult = async () => { throw refusal; };
      let requestedReadOnly: boolean | undefined;
      workerProxy.initializeDatabase = async (_name, transferred) => {
        requestedReadOnly = transferred.value.readOnlyMode;
        return { isReadOnly: requestedReadOnly, storage: 'memory' };
      };
      const warnings = mock.method(mockVscode.window, 'showWarningMessage', async () => undefined);
      const { bundle, connection, engine } = await open();
      try {
        assert.strictEqual(engine, 'wasm');
        assert.strictEqual(moduleChecks, 1);
        assert.strictEqual(nativeDisposals, 1);
        assert.strictEqual(requestedReadOnly, false);
        assert.strictEqual(connection.isReadOnly, true);
        assert.strictEqual(connection.besideRefused, true);
        assert.deepStrictEqual(outputLines.filter(line => /could not check the schema/.test(line)), []);
        assert.ok(outputLines.some(line => line.includes(refusal.message)));
          // The log is refused and holds nothing: another program has the database open.
      assert.deepStrictEqual(warnings.mock.calls.map(call => call.arguments[0]), ['{0} is opened read-only: SQLite Explorer does not use a file beside it that SQLite would take as part of the database (the output channel says why). If a program has the database open, close it, then reopen the database here. Save As makes a copy that can be edited.']);
      } finally { bundle.workerMethods[Symbol.dispose](); }
    });

    it('never checks or moves under the forced native test backend', async () => {
      workerFactory.setDesktopTestDatabaseBackend('native');
      try {
        for (const backupEngine of [undefined, 'wasm'] as const) {
          const { bundle, engine } = await open(backupEngine);
          bundle.workerMethods[Symbol.dispose]();
          assert.strictEqual(engine, 'native');
        }
        assert.strictEqual(moduleChecks, 0);
        assert.strictEqual(wasmWorkerCreationCount, 0);
      } finally {
        workerFactory.setDesktopTestDatabaseBackend(undefined);
      }
    });

    it('reopens the engine a hot-exit backup names without checking', async () => {
      const wasm = await open('wasm');
      wasm.bundle.workerMethods[Symbol.dispose]();
      assert.strictEqual(wasm.engine, 'wasm');
      assert.strictEqual(nativeOpens, 0);
      const native = await open('native');
      native.bundle.workerMethods[Symbol.dispose]();
      assert.strictEqual(native.engine, 'native');
      assert.strictEqual(moduleChecks, 0);
    });
  });

  describe('a native open that could not be checked by the file it reached', () => {
    let nativeDisposals = 0;
    let moduleChecks = 0;
    let openedByName: string | undefined;
    // The file the native connection reports having open.
    let nativeFile: string | undefined;
    // The files' own sizes, for a test whose files are on disk.
    let sizesOnDisk = false;

    beforeEach(() => {
      nativeAvailable = true;
      nativeDisposals = 0;
      moduleChecks = 0;
      sizesOnDisk = false;
      nativeFile = undefined;
      workerProxy.runQuery = async () => [];
      nativeBundleFactory = async () => ({
        workerMethods: { [Symbol.dispose]: () => { nativeDisposals++; } },
        establishConnection: async () => ({
          databaseOps: { engineKind: Promise.resolve('native') },
          isReadOnly: false,
          openedByName,
          file: nativeFile,
          findTablesWithMissingModules: async () => { moduleChecks++; return { checked: true, tables: [] }; }
        })
      });
      mock.method(mockVscode.workspace.fs, 'stat', async (uri: { path: string }) =>
        (sizesOnDisk ? { size: fs.statSync(uri.path).size } : { size: uri.path.endsWith('-wal') ? 0 : 2048 }));
    });

    const open = async (backupEngine?: 'native' | 'wasm', uri = testDbUri()) => {
      const bundle = await workerFactory.createDatabaseConnection({ scheme: 'file', fsPath: '/test/extension' });
      const connection = await bundle.establishConnection(uri, 'docs.db', false, false, backupEngine);
      return { bundle, engine: await connection.databaseOps.engineKind };
    };
    const said = (): string[] => outputLines.filter(line => line.startsWith('[SQLite Explorer] docs.db: '));

    it('opens it with WASM where other accounts may rename on the way to it, and retires native once', async () => {
      openedByName = '/shared/folder';
      const { bundle, engine } = await open();
      assert.strictEqual(engine, 'wasm');
      assert.strictEqual(nativeDisposals, 1);
      assert.strictEqual(wasmWorkerCreationCount, 1);
      assert.deepStrictEqual(said(), [
        '[SQLite Explorer] docs.db: the native engine could not confirm which file it opened, and other accounts may rename in '
        + '\'/shared/folder\'; opening it with the WebAssembly engine.'
      ]);
      bundle.workerMethods[Symbol.dispose]();
      assert.strictEqual(nativeDisposals, 1);
    });

    it('keeps native where no other account may rename on the way to it', async () => {
      openedByName = undefined;
      const { bundle, engine } = await open();
      try {
        assert.strictEqual(engine, 'native');
        assert.strictEqual(wasmWorkerCreationCount, 0);
        assert.strictEqual(moduleChecks, 1);
        assert.deepStrictEqual(said(), []);
      } finally { bundle.workerMethods[Symbol.dispose](); }
    });

    it('keeps native, and says why, where the WASM engine cannot take the file', async () => {
      openedByName = '/shared/folder';
      maximumFileSizeBytes = 1024;
      const { bundle, engine } = await open();
      try {
        assert.strictEqual(engine, 'native');
        assert.strictEqual(nativeDisposals, 0);
        assert.strictEqual(wasmWorkerCreationCount, 0);
        assert.match(said()[0] ?? '', /could not confirm which file it opened.*larger than sqliteExplorer\.maxFileSize.*, so the file stays on the native engine\.$/);
      } finally { bundle.workerMethods[Symbol.dispose](); }
    });

    it('opens on WASM only the file the native engine was checked to have open, reading it once more where it read another', async (t) => {
      openedByName = '/shared/folder';
      nativeFile = '7:1';
      const initializeDatabase = workerProxy.initializeDatabase;
      t.after(() => { workerProxy.initializeDatabase = initializeDatabase; });
      for (const [reads, expected] of [
        [['7:1'], 'wasm'],
        [['7:2', '7:1'], 'wasm'],
        [['7:2', '7:2'], 'refused']
      ] as const) {
        const files = [...reads];
        let initializations = 0;
        workerProxy.initializeDatabase = async () => ({ isReadOnly: false, storage: 'memory', file: files[initializations++] });
        outputLines.length = 0;
        nativeDisposals = 0;
        wasmWorkerCreationCount = 0;
        if (expected === 'refused') {
          const bundle = await workerFactory.createDatabaseConnection({ scheme: 'file', fsPath: '/test/extension' });
          try {
            await assert.rejects(bundle.establishConnection(testDbUri(), 'docs.db'), /was replaced by another file while it was being opened\. Open it again\./);
            assert.strictEqual(nativeDisposals, 1, 'native is not kept in its place');
          } finally { bundle.workerMethods[Symbol.dispose](); }
        } else {
          const { bundle, engine } = await open();
          try {
            assert.strictEqual(engine, expected, reads.join());
            assert.strictEqual(nativeDisposals, 1);
          } finally { bundle.workerMethods[Symbol.dispose](); }
        }
        assert.strictEqual(initializations, reads.length, reads.join());
      }
    });

    it('keeps a library-checked native connection where the WASM engine read another file for a table native lacks', async (t) => {
      openedByName = undefined;
      nativeFile = '7:1';
      nativeBundleFactory = async () => ({
        workerMethods: { [Symbol.dispose]: () => { nativeDisposals++; } },
        establishConnection: async () => ({
          databaseOps: { engineKind: Promise.resolve('native') },
          isReadOnly: false,
          file: nativeFile,
          findTablesWithMissingModules: async () => ({ checked: true, tables: [{ table: 'docs', module: 'fts4' }] })
        })
      });
      const initializeDatabase = workerProxy.initializeDatabase;
      t.after(() => { workerProxy.initializeDatabase = initializeDatabase; });
      for (const [reads, expected] of [[['7:2', '7:2'], 'native'], [['7:1'], 'wasm']] as const) {
        const files = [...reads];
        let initializations = 0;
        workerProxy.initializeDatabase = async () => ({ isReadOnly: false, storage: 'memory', file: files[initializations++] });
        outputLines.length = 0;
        nativeDisposals = 0;
        const { bundle, engine } = await open();
        try {
          assert.strictEqual(engine, expected, reads.join());
          assert.strictEqual(nativeDisposals, expected === 'wasm' ? 1 : 0);
          assert.strictEqual(initializations, reads.length);
          if (expected === 'native') {
            assert.match(said().join(' | '), /could not open the file the native engine has open .*so the file stays on the native engine and those tables will not open\./);
          }
        } finally { bundle.workerMethods[Symbol.dispose](); }
      }
    });

    it('keeps a native hot-exit backup on native', async () => {
      openedByName = '/shared/folder';
      const { bundle, engine } = await open('native');
      bundle.workerMethods[Symbol.dispose]();
      assert.strictEqual(engine, 'native');
      assert.strictEqual(wasmWorkerCreationCount, 0);
    });

    /** A -wal as SQLite wrote it beside a database whose row 1 is only in it: its first frame holds that row. */
    const writtenWal = (directory: string): { database: Buffer; wal: Buffer } => {
      const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
      const source = path.join(directory, 'source.db');
      const db = new DatabaseSync(source);
      try {
        db.exec('PRAGMA journal_mode=WAL; CREATE TABLE t(x); PRAGMA wal_checkpoint(TRUNCATE); PRAGMA wal_autocheckpoint=0; INSERT INTO t VALUES (1);');
        return { database: fs.readFileSync(source), wal: fs.readFileSync(`${source}-wal`) };
      } finally {
        db.close();
      }
    };

    /** The same -wal with checksums whose words are read big-endian, as SQLite writes them on such a machine. */
    const bigEndianSums = (wal: Buffer): Buffer => {
      const out = Buffer.from(wal);
      const sum = (bytes: Buffer, start: [number, number]): [number, number] => {
        let [s1, s2] = start;
        for (let at = 0; at < bytes.length; at += 8) {
          s1 = (s1 + bytes.readUInt32BE(at) + s2) >>> 0;
          s2 = (s2 + bytes.readUInt32BE(at + 4) + s1) >>> 0;
        }
        return [s1, s2];
      };
      out.writeUInt32BE(0x377f0683, 0);
      let running = sum(out.subarray(0, 24), [0, 0]);
      out.writeUInt32BE(running[0], 24);
      out.writeUInt32BE(running[1], 28);
      const pageSize = out.readUInt32BE(8);
      for (let frame = 32; frame + 24 + pageSize <= out.length; frame += 24 + pageSize) {
        running = sum(out.subarray(frame + 24, frame + 24 + pageSize), sum(out.subarray(frame, frame + 8), running));
        out.writeUInt32BE(running[0], frame + 16);
        out.writeUInt32BE(running[1], frame + 20);
      }
      return out;
    };

    /** Whether SQLite reads row 1 from `wal` beside `database` (on a copy of both). */
    const sqliteReadsFrame = (directory: string, database: Buffer, wal: Buffer): boolean => {
      const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
      const copy = path.join(directory, `check-${Math.random().toString(36).slice(2)}.db`);
      fs.writeFileSync(copy, database);
      fs.writeFileSync(`${copy}-wal`, wal);
      const db = new DatabaseSync(copy);
      try {
        return (db.prepare('SELECT count(*) AS n FROM t').get() as { n: number }).n === 1;
      } finally {
        db.close();
      }
    };

    for (const [label, makeWal, reads] of [
      ['33 bytes that are not a -wal', () => Buffer.alloc(33, 0x41), false],
      ['a -wal SQLite wrote', (wal: Buffer) => wal, true],
      ['a -wal whose checksums read their words big-endian', bigEndianSums, true],
      ['a -wal SQLite wrote, with a byte of its first page changed', (wal: Buffer) => { const out = Buffer.from(wal); out[32 + 24 + 100] ^= 0xff; return out; }, false]
    ] as const) {
      it(`decides by whether SQLite would read the -wal beside it: ${label}`, async () => {
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'wal-beside-'));
        try {
          openedByName = directory;
          sizesOnDisk = true;
          const { database, wal } = writtenWal(directory);
          const besideIt = Buffer.from(makeWal(wal));
          assert.strictEqual(sqliteReadsFrame(directory, database, besideIt), reads, 'what SQLite itself reads');
          const target = path.join(directory, 'docs.db');
          fs.writeFileSync(target, database);
          fs.writeFileSync(`${target}-wal`, besideIt);
          const uri = { scheme: 'file', fsPath: target, path: target, with({ path: next }: { path: string }) { return { ...this, path: next, fsPath: next }; } } as any;

          const { bundle, engine } = await open(undefined, uri);
          try {
            assert.strictEqual(engine, reads ? 'native' : 'wasm');
            assert.strictEqual(nativeDisposals, reads ? 0 : 1);
            if (reads) {
              assert.deepStrictEqual(said().length, 1);
              assert.match(said()[0], /could not confirm which file it opened.*Its -wal file holds changes the WebAssembly engine cannot read, so the file stays on the native engine\.$/);
            } else {
              assert.ok(said().some(line => /could not confirm which file it opened.*; opening it with the WebAssembly engine\.$/.test(line)), said().join(' | '));
              // The WebAssembly open goes by the -wal's size, as before: it opens the file read-only and says why.
              assert.ok(said().some(line => /uncheckpointed WAL data found next to the database\..*opens read-only/.test(line)), said().join(' | '));
            }
          } finally {
            bundle.workerMethods[Symbol.dispose]();
          }
        } finally {
          fs.rmSync(directory, { recursive: true, force: true });
        }
      });
    }
  });

  it('serializes the desktop worker-backed WASM facade as one operation queue', async () => {
    const bundle = await workerFactory.createDatabaseConnection(
      { scheme: 'file', fsPath: '/test/extensionPath' } as any,
      null as any
    );

    await bundle.establishConnection(testDbUri(), 'test.sqlite');

    assert.strictEqual(
      serializeOperationsCalls,
      1,
      'runReadSnapshot must hold the same lease as every worker-backed mutation'
    );
  });

  it('should terminate worker and re-throw error if establishConnection fails in WASM factory', async () => {
    connectionFailed = true;

    // NOTE: createDatabaseConnection handles Native + WASM
    // We can just test createDatabaseConnection without native support
    const extensionUri = { scheme: 'file', fsPath: '/test/extensionPath' } as any;

    // get WASM database bundle
    // We have to cast to access the returned WASM bundle for testing establishConnection directly
    const bundle = await workerFactory.createDatabaseConnection(extensionUri, null as any);

    const fileUri = testDbUri();

    try {
      await bundle.establishConnection(fileUri, 'test.sqlite');
      assert.fail('establishConnection should have thrown an error');
    } catch (err: any) {
      assert.strictEqual(err.message, 'Connection failed');
      assert.strictEqual(workerTerminated, true, 'terminateWorker should be called to prevent memory leaks');
    }
  });

  describe('ending its worker thread', { skip: process.platform === 'win32' ? 'POSIX only' : false }, () => {
    /**
     * A database, the connection's worker thread made (its thread a stand-in),
     * and a thread given what the extension host handed that worker, which
     * holds what the worker would hold.
     */
    const withWorker = async (run: (it: { database: string; bundle: any; ask: (route: string) => Promise<unknown> }) => Promise<void>): Promise<void> => {
      connectionFailed = true;
      const directory = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'sqlite-explorer-ended-'));
      const database = path.join(directory, 'a.db');
      execFileSync(process.execPath, ['-e', 'const { DatabaseSync } = require("node:sqlite"); const db = new DatabaseSync(process.argv[1]); db.exec("CREATE TABLE t(x)"); db.close();', database]);
      const bundle = await workerFactory.createDatabaseConnection({ scheme: 'file', fsPath: '/test/extensionPath' } as any, null as any);
      const { Worker } = require('node:worker_threads') as typeof import('node:worker_threads');
      const keeper = new Worker(path.join(__dirname, 'helpers', 'held-locks-worker.ts'), { workerData: lastWorkerData });
      const ask = (route: string): Promise<unknown> => new Promise((resolve, reject) => {
        keeper.once('message', resolve);
        keeper.once('error', reject);
        keeper.postMessage({ route, database, snapshot: '' });
      });
      try {
        await run({ database, bundle, ask });
      } finally {
        await keeper.terminate();
        fs.rmSync(directory, { recursive: true, force: true });
      }
    };
    const lockElsewhere = (database: string) => {
      const found = fs.statSync(database, { bigint: true });
      return noteLockHeld({ dev: found.dev, ino: found.ino });
    };
    /** Its connection fails, which ends its worker thread; then whether it was ended within 200 ms, and once the other lock is let go. */
    const endedOnlyOnceLetGo = async (bundle: any, other: { release(): void }): Promise<void> => {
      await assert.rejects(bundle.establishConnection(testDbUri(), 'test.sqlite'), /Connection failed/);
      await new Promise(resolve => setTimeout(resolve, 200));
      assert.strictEqual(workerTerminated, false, 'ended while another thread held a lock');
      other.release();
      for (let tries = 0; tries < 100 && !workerTerminated; tries++) await new Promise(resolve => setTimeout(resolve, 20));
      assert.strictEqual(workerTerminated, true);
    };

    it('waits while it keeps a descriptor of a file another thread holds a lock on', async () => {
      await withWorker(async ({ database, bundle, ask }) => {
        const other = lockElsewhere(database);
        assert.deepStrictEqual(await ask('keep'), { done: true });
        await endedOnlyOnceLetGo(bundle, other);
      });
    });

    it('waits while it holds a document\'s file open that another thread holds a lock on', async () => {
      await withWorker(async ({ database, bundle, ask }) => {
        assert.deepStrictEqual(await ask('open'), { done: true });
        await endedOnlyOnceLetGo(bundle, lockElsewhere(database));
      });
    });

    it('waits while it keeps a second name of a database another thread holds a lock on', async () => {
      await withWorker(async ({ database, bundle, ask }) => {
        assert.deepStrictEqual(await ask('second'), { done: true });
        await endedOnlyOnceLetGo(bundle, lockElsewhere(database));
      });
    });

    it('does not end it, however long it waits, while another thread holds a lock', async (t) => {
      await withWorker(async ({ database, bundle, ask }) => {
        const other = lockElsewhere(database);
        assert.deepStrictEqual(await ask('keep'), { done: true });
        await assert.rejects(bundle.establishConnection(testDbUri(), 'test.sqlite'), /Connection failed/);
        // Two minutes on this thread's clock.
        t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
        try {
          t.mock.timers.setTime(Date.now() + 120_000);
          await new Promise(resolve => setTimeout(resolve, 200));
          assert.strictEqual(workerTerminated, false, 'ended while another thread held a lock');
        } finally {
          t.mock.timers.reset();
        }
        other.release();
        for (let tries = 0; tries < 100 && !workerTerminated; tries++) await new Promise(resolve => setTimeout(resolve, 20));
        assert.strictEqual(workerTerminated, true);
      });
    });

    it('ends it at once where what it keeps guards only its own lock, which ends with it', async () => {
      await withWorker(async ({ bundle, ask }) => {
        assert.deepStrictEqual(await ask('hold'), { done: true });
        await assert.rejects(bundle.establishConnection(testDbUri(), 'test.sqlite'), /Connection failed/);
        assert.strictEqual(workerTerminated, true);
      });
    });

    for (const stuck of [true, false]) {
      it(stuck
        ? 'says once, naming it, that it has not ended in the time a lock waits for its end'
        : 'says nothing of one that ends in that time', async () => {
        const before = endingWait.ms;
        endingWait.ms = 50;
        workerEndsStuck = stuck;
        try {
          connectionFailed = true;
          const bundle = await workerFactory.createDatabaseConnection({ scheme: 'file', fsPath: '/test/extensionPath' } as any, null as any);
          outputLines.length = 0;
          await assert.rejects(bundle.establishConnection(testDbUri(), 'test.sqlite'), /Connection failed/);
          assert.strictEqual(workerTerminated, true);
          await new Promise(resolve => setTimeout(resolve, 200));
          assert.deepStrictEqual(outputLines.filter(line => /has not ended/.test(line)), stuck
            ? ['[SQLite Explorer] Worker thread 7 has not ended 0.05 s after it was asked to: a call of it that cannot be cut short is still running, and a lock taken in this process meanwhile is refused.']
            : []);
        } finally {
          endingWait.ms = before;
          endStuckWorker();
        }
      });
    }

    it('ends it at once where it holds a file open that no other thread holds a lock on', async () => {
      await withWorker(async ({ bundle, ask }) => {
        assert.deepStrictEqual(await ask('open'), { done: true });
        await assert.rejects(bundle.establishConnection(testDbUri(), 'test.sqlite'), /Connection failed/);
        assert.strictEqual(workerTerminated, true);
      });
    });
  });

  it('rejects new worker calls after disposal without waiting for an RPC timeout', async () => {
    useRealWorkerRpc = true;
    const bundle: DatabaseConnectionBundle = await workerFactory.createDatabaseConnection(mockVscode.Uri.file('/test/extension'));
    const pending = bundle.workerMethods.runQuery('SELECT 1');
    const pendingRejected = assert.rejects(pending, /worker terminated/);
    bundle.workerMethods[Symbol.dispose]();
    await pendingRejected;

    let outcome: unknown;
    const afterDisposal = bundle.workerMethods.runQuery('SELECT 1').then(
      () => { outcome = 'unexpected success'; },
      (error: unknown) => { outcome = error; }
    );
    try {
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.ok(outcome instanceof Error, 'a disposed worker call must reject before any timeout expires');
      assert.match(outcome.message, /worker terminated/);
      assert.strictEqual(realWorkerPending!.size, 0, 'retired calls must not leave expiration timers');
      bundle.workerMethods[Symbol.dispose]();
      assert.strictEqual(wasmWorkerTerminationCount, 1, 'disposal must terminate the worker once');
    } finally {
      rejectPendingInvocations(realWorkerPending!, new Error('test cleanup'));
      await afterDisposal;
    }
  });

  it('settles snapshot cleanup promptly when its worker is disposed during the operation', async () => {
    useRealWorkerRpc = true;
    const bundle: DatabaseConnectionBundle = await workerFactory.createDatabaseConnection(mockVscode.Uri.file('/test/extension'));
    const started = Promise.withResolvers<void>();
    const operations = {
      executeQuery: bundle.workerMethods.runQuery
    } as unknown as DatabaseOperations;
    let outcome: unknown;
    const snapshot = runReadSnapshot(operations, async () => {
      const pending = bundle.workerMethods.runQuery('SELECT 1');
      started.resolve();
      await pending;
    }).then(
      () => { outcome = 'unexpected success'; },
      (error: unknown) => { outcome = error; }
    );
    const savepoint = postedWorkerMessages[0];
    assert.strictEqual(savepoint.methodName, 'runQuery');
    assert.match(String(savepoint.parameters[0]), /^SAVEPOINT /);
    workerMessageHandler!({ kind: 'result', correlationId: savepoint.correlationId, payload: [] });
    await started.promise;
    bundle.workerMethods[Symbol.dispose]();
    try {
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.ok(outcome instanceof AggregateError, 'snapshot rollback/release must settle before any timeout expires');
      assert.strictEqual(outcome.errors.length, 3);
      for (const error of outcome.errors) {
        assert.match(error.message, /worker terminated/);
      }
      assert.strictEqual(realWorkerPending!.size, 0);
    } finally {
      // Also clean the unfixed path, where each cleanup step starts a new timer.
      for (let step = 0; step < 3; step++) {
        rejectPendingInvocations(realWorkerPending!, new Error('test cleanup'));
        await new Promise<void>(resolve => setImmediate(resolve));
      }
      await snapshot;
    }
  });

  it('does not bypass the whole-file size guard when a remote provider cannot stat the database', async () => {
    let readCalls = 0;
    const remoteUri = {
      scheme: 'vscode-vfs',
      authority: 'provider',
      path: '/repo/test.sqlite',
      fsPath: '',
      toString: () => 'vscode-vfs://provider/repo/test.sqlite',
      with({ path }: { path: string }) {
        return {
          ...this,
          path,
          toString: () => `vscode-vfs://provider${path}`
        };
      }
    } as any;
    Object.defineProperty(mockVscode.workspace, 'fs', {
      value: {
        stat: async (uri: any) => {
          if (uri.path.endsWith('-wal')) {
            const error = new Error('not found');
            (error as any).code = 'FileNotFound';
            throw error;
          }
          throw new Error('provider stat unavailable');
        },
        readFile: async () => {
          readCalls++;
          return new Uint8Array([1, 2, 3]);
        }
      },
      writable: true,
      configurable: true
    });

    const bundle = await workerFactory.createDatabaseConnection(
      { scheme: 'file', fsPath: '/test/extensionPath' } as any,
      null as any
    );
    await assert.rejects(
      () => bundle.establishConnection(remoteUri, 'test.sqlite'),
      /Cannot verify database file size.*provider stat unavailable/i
    );
    assert.strictEqual(readCalls, 0, 'an unbounded provider read must not start without a size result');
    assert.strictEqual(workerTerminated, true);
  });

  it('rejects a remote provider read that grows beyond maxFileSize after the stat check', async () => {
    maximumFileSizeBytes = 2;
    let initializeCalls = 0;
    workerProxy.initializeDatabase = async () => {
      initializeCalls++;
      return { isReadOnly: false };
    };
    const remoteUri = {
      scheme: 'vscode-vfs',
      authority: 'provider',
      path: '/repo/growing.sqlite',
      fsPath: '',
      toString: () => 'vscode-vfs://provider/repo/growing.sqlite',
      with({ path }: { path: string }) {
        return { ...this, path, toString: () => `vscode-vfs://provider${path}` };
      }
    } as any;
    Object.defineProperty(mockVscode.workspace, 'fs', {
      value: {
        stat: async (uri: any) => {
          if (uri.path.endsWith('-wal')) {
            const error = new Error('not found');
            (error as any).code = 'FileNotFound';
            throw error;
          }
          return { type: mockVscode.FileType.File, size: 1 };
        },
        readFile: async () => new Uint8Array(3)
      },
      writable: true,
      configurable: true
    });

    const bundle = await workerFactory.createDatabaseConnection(
      { scheme: 'file', fsPath: '/test/extensionPath' } as any,
      null as any
    );
    await assert.rejects(
      () => bundle.establishConnection(remoteUri, 'growing.sqlite'),
      /File size \(0\.00 MB\) exceeds the maximum allowed size \(0\.00 MB\)/
    );
    assert.strictEqual(initializeCalls, 0, 'oversized bytes must not cross into sql.js');
    assert.strictEqual(workerTerminated, true);
  });

  it('refuses a provider link that leads to neither a file nor a folder before reading it', async () => {
    let readCalls = 0;
    const remoteUri = {
      scheme: 'vscode-vfs',
      authority: 'provider',
      path: '/repo/linked.sqlite',
      fsPath: '',
      toString: () => 'vscode-vfs://provider/repo/linked.sqlite',
      with({ path }: { path: string }) {
        return { ...this, path, toString: () => `vscode-vfs://provider${path}` };
      }
    } as any;
    Object.defineProperty(mockVscode.workspace, 'fs', {
      value: {
        stat: async (uri: any) => {
          if (uri.path.endsWith('-wal')) {
            const error = new Error('not found');
            (error as any).code = 'FileNotFound';
            throw error;
          }
          return { type: mockVscode.FileType.SymbolicLink, size: 0 };
        },
        readFile: async (uri: any) => {
          if (uri.path === '/repo/linked.sqlite') readCalls++;
          return new Uint8Array(0);
        }
      },
      writable: true,
      configurable: true
    });

    const bundle = await workerFactory.createDatabaseConnection(
      { scheme: 'file', fsPath: '/test/extensionPath' } as any,
      null as any
    );
    await assert.rejects(
      () => bundle.establishConnection(remoteUri, 'linked.sqlite'),
      /link that does not lead to a file/
    );
    assert.strictEqual(readCalls, 0);
    assert.strictEqual(workerTerminated, true);
  });

  it('reads a provider link to a file as before, and refuses without reading a link that leads to no file, an entry typed Unknown and an untyped stat', async () => {
    const { File, SymbolicLink, Unknown } = mockVscode.FileType;
    for (const [stat, opens] of [
      [{ type: File | SymbolicLink, size: 0 }, true],
      [{ type: SymbolicLink, size: 24 }, false],
      [{ type: Unknown, size: 0 }, false],
      [{ size: 0 }, false]
    ] as Array<[object, boolean]>) {
      let readCalls = 0;
      const remoteUri = {
        scheme: 'vscode-vfs',
        authority: 'provider',
        path: '/repo/read.sqlite',
        fsPath: '',
        toString: () => 'vscode-vfs://provider/repo/read.sqlite',
        with({ path }: { path: string }) {
          return { ...this, path, toString: () => `vscode-vfs://provider${path}` };
        }
      } as any;
      Object.defineProperty(mockVscode.workspace, 'fs', {
        value: {
          stat: async (uri: any) => {
            if (uri.path.endsWith('-wal')) {
              const error = new Error('not found');
              (error as any).code = 'FileNotFound';
              throw error;
            }
            return stat;
          },
          // A provider that lists nothing as a file in any folder up to the root.
          readDirectory: async (uri: any) => uri.path === '/' ? [['repo', Unknown]] : [['read.sqlite', Unknown]],
          readFile: async (uri: any) => {
            if (uri.path === '/repo/read.sqlite') readCalls++;
            return new Uint8Array(0);
          }
        },
        writable: true,
        configurable: true
      });

      const bundle = await workerFactory.createDatabaseConnection(
        { scheme: 'file', fsPath: '/test/extensionPath' } as any,
        null as any
      );
      const outcome = await bundle.establishConnection(remoteUri, 'read.sqlite').then(() => 'opened', (error: Error) => error.message);
      assert.strictEqual(outcome, opens ? 'opened' : "'read.sqlite' is not a file, so it cannot be opened as a database.", JSON.stringify(stat));
      assert.strictEqual(readCalls, opens ? 1 : 0, JSON.stringify(stat));
    }
  });

  /** A remote workspace entry at `entryPath` whose stat is `stat`, and how often its bytes were read. */
  async function establishRemoteEntry(entryPath: string, stat: object, forceReadOnly?: boolean): Promise<{ outcome: unknown; readCalls: number; connection?: any }> {
    let readCalls = 0;
    const remoteUri = {
      scheme: 'vscode-remote',
      authority: 'ssh-remote+host',
      path: entryPath,
      fsPath: '',
      toString: () => `vscode-remote://ssh-remote+host${entryPath}`,
      with({ path }: { path: string }) {
        return { ...this, path, toString: () => `vscode-remote://ssh-remote+host${path}` };
      }
    } as any;
    Object.defineProperty(mockVscode.workspace, 'fs', {
      value: {
        stat: async (uri: any) => {
          if (uri.path.endsWith('-wal')) {
            const error = new Error('not found');
            (error as any).code = 'FileNotFound';
            throw error;
          }
          return stat;
        },
        readFile: async (uri: any) => {
          if (uri.path === entryPath) readCalls++;
          return new Uint8Array(0);
        }
      },
      writable: true,
      configurable: true
    });
    const bundle = await workerFactory.createDatabaseConnection(
      { scheme: 'file', fsPath: '/test/extensionPath' } as any,
      null as any
    );
    let outcome: unknown = 'opened';
    let connection: any;
    try {
      connection = await bundle.establishConnection(remoteUri, 'remote.sqlite', forceReadOnly);
    } catch (error) {
      outcome = error;
    }
    return { outcome, readCalls, connection };
  }

  it('refuses a remote workspace entry that is neither a file, a folder nor a link before reading it', async () => {
    for (const size of [0, 5]) {
      const { outcome, readCalls } = await establishRemoteEntry('/repo/special.sqlite', { type: mockVscode.FileType.Unknown, size });
      assert.match(String((outcome as Error)?.message), /it is not a file/, `size ${size}`);
      assert.strictEqual(readCalls, 0, `size ${size}`);
    }
  });

  it('refuses a remote workspace link that leads to neither a file nor a folder, whatever size it reports, before reading it', async () => {
    const outcomes = [];
    for (const size of [24, 0]) {
      const { outcome, readCalls } = await establishRemoteEntry('/repo/linked.sqlite', { type: mockVscode.FileType.SymbolicLink, size });
      outcomes.push({ size, readCalls, message: (outcome as Error)?.message });
    }
    assert.deepStrictEqual(outcomes.map(({ size, readCalls }) => [size, readCalls]), [[24, 0], [0, 0]]);
    for (const { message } of outcomes) assert.match(String(message), /link that does not lead to a file/);
  });

  it('reads a remote workspace file, a link to one and an untyped stat as before', async () => {
    const { File, SymbolicLink } = mockVscode.FileType;
    for (const stat of [
      { type: File, size: 0 },
      { type: File | SymbolicLink, size: 0 },
      { size: 0 }
    ]) {
      const { outcome, readCalls } = await establishRemoteEntry('/repo/read.sqlite', stat);
      assert.strictEqual(outcome, 'opened', JSON.stringify(stat));
      assert.strictEqual(readCalls, 1, JSON.stringify(stat));
    }
  });

  it('opens read-only, for Save As to another file, a remote entry its file system marks as a link, with its engine open for edits', async () => {
    const { File, SymbolicLink } = mockVscode.FileType;
    const warnings = mock.method(mockVscode.window, 'showWarningMessage', async () => undefined);
    const opened = [];
    // VS Code's disk provider types a linked file File | SymbolicLink; a plain
    // file and a stat with no type are the controls. A link opened read-only
    // for another reason (here the reopen after a backup failed to replay)
    // gets no note that offers Save As, which only the flag allows.
    for (const [stat, forceReadOnly] of [
      [{ type: File | SymbolicLink, size: 0 }, undefined], [{ type: File, size: 0 }, undefined], [{ size: 0 }, undefined],
      [{ type: File | SymbolicLink, size: 0 }, true]
    ] as const) {
      let readOnlyMode: unknown;
      workerProxy.initializeDatabase = async (_name, transferred) => {
        readOnlyMode = transferred.value.readOnlyMode;
        return { isReadOnly: readOnlyMode === true };
      };
      warnings.mock.resetCalls();
      outputLines.length = 0;
      const { outcome, connection } = await establishRemoteEntry('/repo/linked.sqlite', stat, forceReadOnly);
      assert.strictEqual(outcome, 'opened', JSON.stringify(stat));
      opened.push([
        JSON.stringify(stat), readOnlyMode, connection.isReadOnly, connection.throughLink,
        warnings.mock.calls.map(call => /reached through a link.*opened read-only.*Save As makes a copy that can be edited/s.test(String(call.arguments[0]))),
        outputLines.filter(line => line.includes('remote.sqlite') && line.includes('reached through a link')).length
      ]);
    }
    assert.deepStrictEqual(opened, [
      [JSON.stringify({ type: File | SymbolicLink, size: 0 }), false, true, true, [true], 1],
      [JSON.stringify({ type: File, size: 0 }), false, false, undefined, [], 0],
      [JSON.stringify({ size: 0 }), false, false, undefined, [], 0],
      [JSON.stringify({ type: File | SymbolicLink, size: 0 }), true, true, undefined, [], 0]
    ]);
  });

  /**
   * Opens `/repo/<name>` of a provider, with the entry's stat `stat`.
   * `listing` is what `/repo` lists, or a listing per folder; `answer` is
   * what the user picks when asked.
   */
  async function establishProviderEntry(
    name: string,
    stat: object,
    listing: [string, number][] | Record<string, [string, number][]> | undefined,
    answer: string | undefined
  ): Promise<{ outcome: unknown; readCalls: number; asked: number; listed: number; noted: number }> {
    let readCalls = 0;
    let asked = 0;
    let listed = 0;
    let noted = 0;
    const entryPath = `/repo/${name}`;
    const listings = Array.isArray(listing)
      ? { '/repo': listing, '/': [['repo', mockVscode.FileType.Directory]] as [string, number][] }
      : listing;
    const providerUri = {
      scheme: 'vscode-vfs',
      authority: 'provider',
      path: entryPath,
      fsPath: '',
      toString: () => `vscode-vfs://provider${entryPath}`,
      with({ path }: { path: string }) {
        return { ...this, path, toString: () => `vscode-vfs://provider${path}` };
      }
    } as any;
    Object.defineProperty(mockVscode.workspace, 'fs', {
      value: {
        stat: async (uri: any) => {
          if (uri.path.endsWith('-wal')) {
            const error = new Error('not found');
            (error as any).code = 'FileNotFound';
            throw error;
          }
          return stat;
        },
        ...(listings === undefined ? {} : {
          readDirectory: async (uri: any) => {
            listed++;
            const entries = listings[uri.path];
            if (!entries) throw Object.assign(new Error('not found'), { code: 'FileNotFound' });
            return entries;
          }
        }),
        readFile: async (uri: any) => {
          if (uri.path === entryPath) readCalls++;
          return new Uint8Array(0);
        }
      },
      writable: true,
      configurable: true
    });
    mock.method(mockVscode.window, 'showWarningMessage', async (_message: string, options: { modal?: boolean }) => {
      // A note that asks nothing, such as the one a read-only open shows.
      if (options?.modal !== true) {
        noted++;
        return undefined;
      }
      asked++;
      return answer;
    });
    const bundle = await workerFactory.createDatabaseConnection(
      { scheme: 'file', fsPath: '/test/extensionPath' } as any,
      null as any
    );
    let outcome: unknown = 'opened';
    try {
      await bundle.establishConnection(providerUri, name);
    } catch (error) {
      outcome = error;
    }
    mock.restoreAll();
    return { outcome, readCalls, asked, listed, noted };
  }

  it('refuses, without asking, listing or reading, an entry its provider types as neither a file nor a folder, wherever it is', async () => {
    const { Directory, File, SymbolicLink, Unknown } = mockVscode.FileType;
    const deep: Record<string, [string, number][]> = {};
    let folder = '/repo';
    for (let level = 0; level < 40; level++) {
      deep[folder] = [['d', Directory]];
      folder += '/d';
    }
    deep[folder] = [['entry.sqlite', Unknown]];
    const cases: Array<[string, string, object, [string, number][] | Record<string, [string, number][]>]> = [
      ['beside files its provider types', 'special.sqlite', { type: Unknown, size: 0 }, [['special.sqlite', Unknown], ['other.sqlite', File]]],
      ['a link typed by its own entry', 'linked.sqlite', { type: SymbolicLink, size: 5 }, [['linked.sqlite', SymbolicLink], ['other.sqlite', File]]],
      ['alone below a folder with a file', 'nested/alone.sqlite', { type: Unknown, size: 0 }, {
        '/repo/nested': [['alone.sqlite', Unknown]],
        '/repo': [['nested', Directory], ['README.md', File]]
      }],
      ['in a folder that cannot be listed', 'locked/entry.sqlite', { type: Unknown, size: 0 }, { '/repo': [['locked', Directory]], '/': [['repo', Directory]] }],
      ['40 folders down', `${'d/'.repeat(40)}entry.sqlite`, { type: Unknown, size: 0 }, deep],
      ['where no folder up to the root lists a file', 'nested/unlisted.sqlite', { type: Unknown, size: 0 }, {
        '/repo/nested': [['unlisted.sqlite', Unknown]],
        '/repo': [['nested', Directory]],
        '/': [['repo', Directory]]
      }],
      ['with no type in its stat', 'untyped.sqlite', { size: 0 }, [['untyped.sqlite', Unknown], ['other.sqlite', Unknown]]]
    ];
    for (const [label, name, stat, listing] of cases) {
      const { outcome, readCalls, asked, listed, noted } = await establishProviderEntry(name, stat, listing, 'Open Anyway');
      const leaf = name.slice(name.lastIndexOf('/') + 1);
      assert.strictEqual(String((outcome as Error)?.message), `'${leaf}' is not a file, so it cannot be opened as a database.`, label);
      assert.deepStrictEqual([asked, listed, readCalls, noted], [0, 0, 0, 0], label);
    }
  });

  it('refuses at the check, without asking or listing, entries of a provider that follows links that it types as neither a file nor a folder', async () => {
    const { Directory, File, SymbolicLink, Unknown } = mockVscode.FileType;
    const providerUri = (at: string): any => ({
      scheme: 'sshfs', authority: 'host', path: at, fsPath: '',
      toString: () => `sshfs://host${at}`,
      with({ path: next }: { path: string }) { return providerUri(next); }
    });
    const levels = Array.from({ length: 33 }, (_, index) => `d${index}`);
    const deepListings: Record<string, [string, number][] | 'refused'> = { '/home/u/repo': [['d0', Directory], ['README.md', File]] };
    let deepPath = '/home/u/repo';
    levels.forEach((level, index) => {
      deepPath += `/${level}`;
      deepListings[deepPath] = levels[index + 1] ? [[levels[index + 1], Directory]] : [['x.sqlite', Unknown]];
    });
    const nothingTyped: Record<string, [string, number][] | 'refused'> = {};
    let nothingPath = '';
    for (const part of ['home', 'u', 'repo', 'a', 'b', 'c']) {
      nothingTyped[nothingPath || '/'] = [[part, Unknown]];
      nothingPath += `/${part}`;
    }
    nothingTyped[nothingPath] = [['x.sqlite', Unknown]];
    const cases: Array<[string, string, object, Record<string, [string, number][] | 'refused'>]> = [
      ['two folders below a folder with a file', '/home/u/repo/a/x.sqlite', { type: Unknown, size: 0 }, {
        '/home/u/repo/a': [['x.sqlite', Unknown]], '/home/u/repo': [['a', Directory], ['README.md', File]]
      }],
      ['33 single folders down', `${deepPath}/x.sqlite`, { type: Unknown, size: 0 }, deepListings],
      ['in a folder that cannot be listed', '/home/u/repo/locked/x.sqlite', { type: Unknown, size: 0 }, {
        '/home/u/repo/locked': 'refused', '/home/u/repo': [['locked', Directory], ['README.md', File]]
      }],
      ['a link typed by its own entry', '/home/u/repo/data.sqlite', { type: SymbolicLink, size: 8192 }, {
        '/home/u/repo': [['data.sqlite', SymbolicLink], ['README.md', File]]
      }],
      ['on a provider whose folders list no file', `${nothingPath}/x.sqlite`, { type: Unknown, size: 0 }, nothingTyped]
    ];
    for (const [label, at, stat, listings] of cases) {
      let listed = 0;
      Object.defineProperty(mockVscode.workspace, 'fs', {
        value: {
          readDirectory: async (uri: any) => {
            listed++;
            const entries = listings[uri.path];
            if (!entries || entries === 'refused') throw Object.assign(new Error('refused'), { code: 'NoPermissions' });
            return entries;
          }
        },
        writable: true,
        configurable: true
      });
      const asked = mock.method(mockVscode.window, 'showWarningMessage', async () => 'Open Anyway');
      assert.throws(() => checkBeforeReading(providerUri(at), stat as any, 'opened as a database'), {
        message: `'${at.slice(at.lastIndexOf('/') + 1)}' is not a file, so it cannot be opened as a database.`
      }, label);
      assert.deepStrictEqual([asked.mock.callCount(), listed], [0, 0], label);
      mock.restoreAll();
    }
  });

  it('reads an entry its provider types as a file, or as a link to one, without asking; a link with a note that it is read-only', async () => {
    const { File, SymbolicLink, Unknown } = mockVscode.FileType;
    for (const [type, noted] of [[File, 0], [File | SymbolicLink, 1]]) {
      const listing: [string, number][] = [['typed.sqlite', type], ['other.sqlite', Unknown]];
      const entry = await establishProviderEntry('typed.sqlite', { type, size: 0 }, listing, undefined);
      assert.strictEqual(entry.outcome, 'opened', String(type));
      assert.deepStrictEqual([entry.asked, entry.readCalls, entry.noted], [0, 1, noted], String(type));
    }
  });

  it('routes writable paged saves through the host streamer without a worker full-image path', async () => {
    let directWorkerWriteCalls = 0;
    let fullExportCalls = 0;
    const runData = new Uint8Array([9, 8, 7, 6]).buffer;
    const snapshot = {
      chunkSize: 4,
      logicalSize: 4,
      baseLimit: 4,
      dirtyBytes: 4,
      baseIdentity: { dev: 1n, ino: 2n, size: 4n, mtimeNs: 3n, mode: 0o600n },
      runs: [{ startChunkIndex: 0, data: runData }]
    };
    workerProxy = {
      initializeDatabase: async () => ({ isReadOnly: false, storage: 'paged' }),
      exportPagedWritableOverlay: async () => snapshot,
      writeToFile: async () => {
        directWorkerWriteCalls++;
        return { requiresReopen: false };
      },
      exportDatabase: async () => {
        fullExportCalls++;
        return new Uint8Array([1, 2, 3, 4]);
      }
    };

    const extensionUri = { scheme: 'file', fsPath: '/test/extensionPath' } as any;
    const fileUri = testDbUri();
    const bundle = await workerFactory.createDatabaseConnection(extensionUri, null as any);
    const { databaseOps } = await bundle.establishConnection(fileUri, 'test.sqlite');

    const signal = new AbortController().signal;
    const result = await databaseOps.writeToFile('/test/save-as.sqlite', signal);

    assert.deepStrictEqual(result, { requiresReopen: true });
    assert.strictEqual(directWorkerWriteCalls, 0);
    assert.strictEqual(fullExportCalls, 0);
    assert.strictEqual(pagedHostSaveCalls.length, 1);
    assert.strictEqual(pagedHostSaveCalls[0][1], '/test/db.sqlite');
    assert.strictEqual(pagedHostSaveCalls[0][2], '/test/save-as.sqlite');
    assert.strictEqual(pagedHostSaveCalls[0][3], snapshot, 'transferred buffers must be consumed directly');
    assert.strictEqual(pagedHostSaveCalls[0][6], signal);
  });

  it('hands a Save As destination to the worker and to the paged writer', async () => {
    const expected = { path: '/test/save-as.sqlite', folder: '1:2' };
    const received: unknown[] = [];
    workerProxy = {
      initializeDatabase: async () => ({ isReadOnly: false }),
      writeToFile: async (...args: unknown[]) => {
        // After what the extension host knows of the runtime.
        received.push(args[3]);
        return { requiresReopen: false };
      }
    };
    const extensionUri = { scheme: 'file', fsPath: '/test/extensionPath' } as any;
    let bundle = await workerFactory.createDatabaseConnection(extensionUri, null as any);
    let { databaseOps } = await bundle.establishConnection(testDbUri(), 'test.sqlite');
    await databaseOps.writeToFile('/test/save-as.sqlite', new AbortController().signal, expected);
    await databaseOps.writeToFile('/test/save-as.sqlite', undefined, expected);
    assert.deepStrictEqual(received, [expected, expected]);

    const snapshot = {
      chunkSize: 4, logicalSize: 4, baseLimit: 4, dirtyBytes: 0,
      baseIdentity: { dev: 1n, ino: 2n, size: 4n, mtimeNs: 3n, mode: 0o600n },
      runs: []
    };
    workerProxy = {
      initializeDatabase: async () => ({ isReadOnly: false, storage: 'paged' }),
      exportPagedWritableOverlay: async () => snapshot
    };
    bundle = await workerFactory.createDatabaseConnection(extensionUri, null as any);
    ({ databaseOps } = await bundle.establishConnection(testDbUri(), 'test.sqlite'));
    await databaseOps.writeToFile('/test/save-as.sqlite', new AbortController().signal, expected);
    assert.strictEqual(pagedHostSaveCalls.length, 1);
    assert.strictEqual(pagedHostSaveCalls[0][8], expected);
  });

  it('stops a paged save cancelled during overlay export before host reconstruction', async () => {
    let releaseExport!: () => void;
    let exportStarted!: () => void;
    const started = new Promise<void>(resolve => { exportStarted = resolve; });
    const release = new Promise<void>(resolve => { releaseExport = resolve; });
    const snapshot = {
      chunkSize: 4,
      logicalSize: 4,
      baseLimit: 4,
      dirtyBytes: 0,
      baseIdentity: { dev: 1n, ino: 2n, size: 4n, mtimeNs: 3n, mode: 0o600n },
      runs: []
    };
    workerProxy = {
      initializeDatabase: async () => ({ isReadOnly: false, storage: 'paged' }),
      exportPagedWritableOverlay: async (...args: unknown[]) => {
        assert.strictEqual(args.length, 0, 'AbortSignal must not cross worker RPC');
        exportStarted();
        await release;
        return snapshot;
      }
    };

    const bundle = await workerFactory.createDatabaseConnection(
      { scheme: 'file', fsPath: '/test/extensionPath' } as any,
      null as any
    );
    const { databaseOps } = await bundle.establishConnection(testDbUri(), 'test.sqlite');
    const controller = new AbortController();
    const cancellation = new Error('cancelled during overlay export');
    const pending = databaseOps.writeToFile('/test/cancelled.sqlite', controller.signal);
    await started;
    controller.abort(cancellation);
    releaseExport();

    let caught: unknown;
    await pending.catch((error: unknown) => { caught = error; });
    assert.strictEqual(caught, cancellation);
    assert.deepStrictEqual(pagedHostSaveCalls, []);
  });

  it('keeps memory-backed saves on the worker writeToFile path', async () => {
    let directWorkerWriteCalls = 0;
    workerProxy = {
      initializeDatabase: async () => ({ isReadOnly: false, storage: 'memory' }),
      writeToFile: async (targetPath: string) => {
        directWorkerWriteCalls++;
        assert.strictEqual(targetPath, '/test/memory-save.sqlite');
        return { requiresReopen: false };
      },
      exportPagedWritableOverlay: async () => {
        throw new Error('memory save must not request a paged overlay');
      }
    };

    const bundle = await workerFactory.createDatabaseConnection(
      { scheme: 'file', fsPath: '/test/extensionPath' } as any,
      null as any
    );
    const { databaseOps } = await bundle.establishConnection(testDbUri(), 'test.sqlite');

    assert.deepStrictEqual(
      await databaseOps.writeToFile('/test/memory-save.sqlite'),
      { requiresReopen: false }
    );
    assert.strictEqual(directWorkerWriteCalls, 1);
    assert.deepStrictEqual(pagedHostSaveCalls, []);
  });

  it('propagates mid-flight cancellation to memory-backed worker saves', async () => {
    let saveStarted!: () => void;
    let releaseSave!: () => void;
    const started = new Promise<void>(resolve => { saveStarted = resolve; });
    const release = new Promise<void>(resolve => { releaseSave = resolve; });
    let cancellationFlag: Int32Array | undefined;
    let committed = false;
    workerProxy = {
      initializeDatabase: async () => ({ isReadOnly: false, storage: 'memory' }),
      writeToFile: async (_targetPath: string, flag?: Int32Array) => {
        cancellationFlag = flag;
        saveStarted();
        await release;
        if (flag && Atomics.load(flag, 0) !== 0) {
          const error = new Error('worker save cancelled');
          error.name = 'AbortError';
          throw error;
        }
        committed = true;
        return { requiresReopen: false };
      }
    };

    const bundle = await workerFactory.createDatabaseConnection(
      { scheme: 'file', fsPath: '/test/extensionPath' } as any,
      null as any
    );
    const { databaseOps } = await bundle.establishConnection(testDbUri(), 'test.sqlite');
    const controller = new AbortController();
    const cancellation = new Error('cancelled during memory save');
    const pending = databaseOps.writeToFile(
      '/test/cancelled-memory-save.sqlite',
      controller.signal
    );
    await started;

    controller.abort(cancellation);
    releaseSave();
    let caught: unknown;
    await pending.catch((error: unknown) => { caught = error; });

    assert.ok(cancellationFlag instanceof Int32Array);
    assert.strictEqual(Atomics.load(cancellationFlag, 0), 1);
    assert.strictEqual(caught, cancellation);
    assert.strictEqual(committed, false);
  });

  it('routes view history through the desktop worker-backed WASM facade', async () => {
    const views = new Map<string, any>();
    const applyRpcArgumentCounts: number[] = [];
    const discardRpcArgumentCounts: number[] = [];
    const flushRpcArgumentCounts: number[] = [];
    const definition = (name: string, selectSql: string) => ({
      identifier: name,
      sql: `CREATE VIEW "${name}" AS ${selectSql}`,
      selectSql,
      triggers: []
    });
    workerProxy = {
      initializeDatabase: async () => ({ isReadOnly: false }),
      createView: async (name: string, selectSql: string) => {
        const created = definition(name, selectSql);
        views.set(name, created);
        return created;
      },
      getViewDefinition: async (name: string) => {
        const current = views.get(name);
        if (!current) throw new Error(`View not found: ${name}`);
        return current;
      },
      editView: async (name: string, selectSql: string) => {
        const before = views.get(name);
        const after = definition(name, selectSql);
        views.set(name, after);
        return { before, after };
      },
      dropView: async (name: string) => {
        const before = views.get(name);
        views.delete(name);
        return before;
      },
      undoModification: async (mod: any) => {
        if (mod.modificationType === 'view_create') views.delete(mod.targetTable);
        else if (mod.viewDefBefore) views.set(mod.targetTable, mod.viewDefBefore);
      },
      redoModification: async (mod: any) => {
        if (mod.modificationType === 'view_drop') views.delete(mod.targetTable);
        else if (mod.viewDefAfter) views.set(mod.targetTable, mod.viewDefAfter);
      },
      applyModifications: async (...args: any[]) => {
        applyRpcArgumentCounts.push(args.length);
        const [mods, transmittedSignal] = args;
        // Model worker_threads structured cloning: AbortSignal loses its
        // prototype and reaches the worker as a plain object.
        const clonedSignal = transmittedSignal === undefined
          ? undefined
          : structuredClone(transmittedSignal);
        (clonedSignal as any)?.throwIfAborted();
        for (const mod of mods) await workerProxy.redoModification(mod);
      },
      discardModifications: async (...args: any[]) => {
        discardRpcArgumentCounts.push(args.length);
        const [mods, transmittedSignal] = args;
        const clonedSignal = transmittedSignal === undefined
          ? undefined
          : structuredClone(transmittedSignal);
        (clonedSignal as any)?.throwIfAborted();
        for (let index = mods.length - 1; index >= 0; index--) {
          await workerProxy.undoModification(mods[index]);
        }
      },
      flushChanges: async (...args: any[]) => {
        flushRpcArgumentCounts.push(args.length);
        const [transmittedSignal] = args;
        const clonedSignal = transmittedSignal === undefined
          ? undefined
          : structuredClone(transmittedSignal);
        (clonedSignal as any)?.throwIfAborted();
      },
      // The restore reads and sets foreign keys around its replay.
      runQuery: async (sql: string) => {
        const set = /^PRAGMA foreign_keys = (ON|OFF)$/.exec(sql);
        if (set) foreignKeys = set[1] === 'ON' ? 1 : 0;
        return set ? [] : [{ headers: ['foreign_keys'], rows: [[foreignKeys]] }];
      }
    };
    let foreignKeys = 1;

    const extensionUri = { scheme: 'file', fsPath: '/test/extensionPath' } as any;
    const fileUri = testDbUri();
    const bundle = await workerFactory.createDatabaseConnection(extensionUri, null as any);
    const { databaseOps } = await bundle.establishConnection(fileUri, 'test.sqlite');

    const created = await databaseOps.createView('history_view', 'SELECT 1 AS value');
    const createMod = {
      label: 'Create history_view',
      description: 'Create history_view',
      modificationType: 'view_create' as const,
      targetTable: 'history_view',
      viewDefAfter: created
    };
    await databaseOps.undoModification(createMod);
    await assert.rejects(databaseOps.getViewDefinition('history_view'), /View not found/);
    await databaseOps.redoModification(createMod);
    assert.strictEqual((await databaseOps.getViewDefinition('history_view')).selectSql, 'SELECT 1 AS value');

    const edited = await databaseOps.editView('history_view', 'SELECT 2 AS value', true);
    const editMod = {
      description: 'Edit history_view',
      modificationType: 'view_edit' as const,
      targetTable: 'history_view',
      viewDefBefore: edited.before,
      viewDefAfter: edited.after
    };
    await databaseOps.undoModification(editMod);
    assert.strictEqual((await databaseOps.getViewDefinition('history_view')).selectSql, 'SELECT 1 AS value');
    await databaseOps.redoModification(editMod);
    assert.strictEqual((await databaseOps.getViewDefinition('history_view')).selectSql, 'SELECT 2 AS value');

    const dropped = await databaseOps.dropView('history_view');
    const dropMod = {
      description: 'Drop history_view',
      modificationType: 'view_drop' as const,
      targetTable: 'history_view',
      viewDefBefore: dropped
    };
    await databaseOps.undoModification(dropMod);
    assert.strictEqual((await databaseOps.getViewDefinition('history_view')).selectSql, 'SELECT 2 AS value');
    await databaseOps.redoModification(dropMod);
    await assert.rejects(databaseOps.getViewDefinition('history_view'), /View not found/);

    await databaseOps.applyModifications([createMod]);
    assert.strictEqual((await databaseOps.getViewDefinition('history_view')).selectSql, 'SELECT 1 AS value');
    await databaseOps.discardModifications([createMod]);
    await assert.rejects(databaseOps.getViewDefinition('history_view'), /View not found/);
    await databaseOps.flushChanges();

    // Hot-exit restoration supplies a real AbortSignal. The desktop facade
    // must check it host-side without serializing it into worker RPC.
    const { ModificationTracker } = require('../../src/core/undo-history');
    const { reconcileRestoredDatabase } = require('../../src/core/restore-reconciler');
    const restoredTracker = new ModificationTracker(10);
    restoredTracker.record(createMod);
    await reconcileRestoredDatabase(
      databaseOps,
      restoredTracker,
      'wasm',
      new AbortController().signal
    );
    assert.strictEqual(
      (await databaseOps.getViewDefinition('history_view')).selectSql,
      'SELECT 1 AS value'
    );
    assert.strictEqual(
      applyRpcArgumentCounts.at(-1),
      1,
      'AbortSignal must not cross the worker_threads RPC boundary'
    );
    const rpcSignal = new AbortController().signal;
    await databaseOps.discardModifications([], rpcSignal);
    await databaseOps.flushChanges(rpcSignal);
    assert.strictEqual(discardRpcArgumentCounts.at(-1), 1);
    assert.strictEqual(flushRpcArgumentCounts.at(-1), 0);

    for (const method of [
      'exportPagedWritableOverlay',
      'applyModifications',
      'undoModification',
      'redoModification',
      'flushChanges',
      'discardModifications'
    ]) {
      assert.ok(exposedWorkerMethods.includes(method), `${method} was not exposed over worker RPC`);
    }
  });

  it('routes bounded read sessions through the desktop WASM worker facade', async () => {
    const target = { table: 'items', rowId: 7, column: 'payload' };
    const metadata = { storageClass: 'blob', byteLength: 3 };
    workerProxy = {
      initializeDatabase: async () => ({ isReadOnly: false }),
      getCellMetadata: async (received: unknown) => {
        assert.deepStrictEqual(received, target);
        return metadata;
      },
      openCellReadSession: async (received: unknown) => {
        assert.deepStrictEqual(received, target);
        return { sessionId: 'session-1', metadata, expiresAt: 1234 };
      },
      readCellChunk: async (sessionId: string, byteOffset: number, maxBytes: number) => {
        assert.deepStrictEqual([sessionId, byteOffset, maxBytes], ['session-1', 0, 3]);
        return { byteOffset: 0, bytes: new Uint8Array([1, 2, 3]), done: true };
      },
      closeCellReadSession: async (sessionId: string) => {
        assert.strictEqual(sessionId, 'session-1');
      },
      openQueryReadSession: async (sql: string) => {
        assert.strictEqual(sql, 'SELECT value FROM items');
        return { sessionId: 'query-session-1' };
      },
      readQueryRows: async (sessionId: string, maxRows: number) => {
        assert.deepStrictEqual([sessionId, maxRows], ['query-session-1', 1]);
        return { rows: [['value']], done: false };
      },
      closeQueryReadSession: async (sessionId: string) => {
        assert.strictEqual(sessionId, 'query-session-1');
      }
    };

    const bundle = await workerFactory.createDatabaseConnection(
      { scheme: 'file', fsPath: '/test/extensionPath' } as any,
      null as any
    );
    const connection = await bundle.establishConnection(
      testDbUri(),
      'test.sqlite'
    );

    assert.ok(exposedWorkerMethods.includes('getCellMetadata'));
    assert.ok(exposedWorkerMethods.includes('openCellReadSession'));
    assert.ok(exposedWorkerMethods.includes('readCellChunk'));
    assert.ok(exposedWorkerMethods.includes('closeCellReadSession'));
    assert.ok(exposedWorkerMethods.includes('openQueryReadSession'));
    assert.ok(exposedWorkerMethods.includes('readQueryRows'));
    assert.ok(exposedWorkerMethods.includes('closeQueryReadSession'));
    assert.deepStrictEqual(await connection.databaseOps.getCellMetadata(target), metadata);
    const session = await connection.databaseOps.openCellReadSession(target);
    assert.strictEqual(session.sessionId, 'session-1');
    assert.deepStrictEqual(
      await connection.databaseOps.readCellChunk(session.sessionId, 0, 3),
      { byteOffset: 0, bytes: new Uint8Array([1, 2, 3]), done: true }
    );
    await connection.databaseOps.closeCellReadSession(session.sessionId);
    const querySession = await connection.databaseOps.openQueryReadSession!(
      'SELECT value FROM items'
    );
    assert.deepStrictEqual(
      await connection.databaseOps.readQueryRows!(querySession.sessionId, 1),
      { rows: [['value']], done: false }
    );
    await connection.databaseOps.closeQueryReadSession!(querySession.sessionId);
  });

  it('rejects pre-aborted desktop worker operations instead of throwing synchronously', async () => {
    let applyCalls = 0;
    workerProxy = {
      initializeDatabase: async () => ({ isReadOnly: false }),
      applyModifications: async () => { applyCalls++; }
    };

    const extensionUri = { scheme: 'file', fsPath: '/test/extensionPath' } as any;
    const fileUri = testDbUri();
    const bundle = await workerFactory.createDatabaseConnection(extensionUri, null as any);
    const { databaseOps } = await bundle.establishConnection(fileUri, 'test.sqlite');
    const controller = new AbortController();
    const cancellation = new Error('cancelled before worker dispatch');
    controller.abort(cancellation);

    let pending: Promise<void> | undefined;
    assert.doesNotThrow(() => {
      pending = databaseOps.applyModifications([], controller.signal);
    });

    let caught: unknown;
    await pending!.catch(error => { caught = error; });
    assert.strictEqual(caught, cancellation);
    assert.strictEqual(applyCalls, 0);
  });

  it('preempts desktop WASM queries through a host-owned shared flag', async () => {
    let cancellationFlag: Int32Array | undefined;
    let releaseWorker: (() => void) | undefined;
    workerProxy = {
      initializeDatabase: async () => ({ isReadOnly: false }),
      runQuery: async (
        _sql: string,
        _params?: unknown[],
        receivedFlag?: Int32Array
      ) => {
        cancellationFlag = receivedFlag;
        await new Promise<void>(resolve => { releaseWorker = resolve; });
        return [];
      }
    };

    const extensionUri = { scheme: 'file', fsPath: '/test/extensionPath' } as any;
    const fileUri = testDbUri();
    const bundle = await workerFactory.createDatabaseConnection(extensionUri, null as any);
    const { databaseOps } = await bundle.establishConnection(fileUri, 'test.sqlite');
    const controller = new AbortController();
    const cancellation = new Error('cancelled while worker query was running');
    const pending = databaseOps.executeQuery(
      'SELECT long_running_query()',
      [],
      controller.signal
    );
    await Promise.resolve();

    try {
      assert.ok(cancellationFlag, 'desktop facade did not pass a cancellation flag');
      assert.ok(cancellationFlag.buffer instanceof SharedArrayBuffer);
      assert.strictEqual(Atomics.load(cancellationFlag, 0), 0);
      controller.abort(cancellation);
      assert.strictEqual(Atomics.load(cancellationFlag, 0), 1);
    } finally {
      releaseWorker?.();
    }

    let caught: unknown;
    await pending.catch((error: unknown) => { caught = error; });
    assert.strictEqual(caught, cancellation);
  });

  it('keeps BLOB history bytes owned by the host while transferring mutation payloads', async () => {
    let storedValue = new Uint8Array();
    let insertedValue = new Uint8Array();
    let batchValue = new Uint8Array();
    let redoValue = new Uint8Array();
    workerProxy = {
      initializeDatabase: async () => ({ isReadOnly: false }),
      updateCell: async (_table: string, _rowId: number, _column: string, transferred: any) => {
        storedValue = transferred.value;
      },
      insertRow: async (_table: string, data: any) => {
        insertedValue = data.payload.value;
        return 2;
      },
      updateCellBatch: async (_table: string, updates: any[]) => {
        batchValue = updates[0].value.value;
      },
      redoModification: async (modification: any) => {
        redoValue = modification.newValue;
      }
    };

    const extensionUri = { scheme: 'file', fsPath: '/test/extensionPath' } as any;
    const fileUri = testDbUri();
    const bundle = await workerFactory.createDatabaseConnection(extensionUri, null as any);
    const { databaseOps } = await bundle.establishConnection(fileUri, 'test.sqlite');
    const blob = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);

    await databaseOps.updateCell('items', 1, 'payload', blob);
    assert.deepStrictEqual(storedValue, new Uint8Array([0xde, 0xad, 0xbe, 0xef]));
    assert.deepStrictEqual(
      blob,
      new Uint8Array([0xde, 0xad, 0xbe, 0xef]),
      'worker transfer must not detach the value retained for undo/redo history'
    );

    const insertedBlob = new Uint8Array([3, 4, 5]);
    const insertedRow = { payload: insertedBlob };
    await databaseOps.insertRow('items', insertedRow);
    assert.deepStrictEqual(insertedValue, new Uint8Array([3, 4, 5]));
    assert.deepStrictEqual(insertedRow.payload, new Uint8Array([3, 4, 5]));

    const batchedBlob = new Uint8Array([6, 7, 8]);
    const batch = [{ rowId: 2, column: 'payload', value: batchedBlob }];
    await databaseOps.updateCellBatch('items', batch);
    assert.deepStrictEqual(batchValue, new Uint8Array([6, 7, 8]));
    assert.deepStrictEqual(batch[0].value, new Uint8Array([6, 7, 8]));

    const modification = {
      label: 'Update payload',
      description: 'Update items.payload',
      modificationType: 'cell_update' as const,
      targetTable: 'items',
      targetRowId: 1,
      targetColumn: 'payload',
      priorValue: new Uint8Array([1, 2]),
      newValue: blob
    };
    const { ModificationTracker } = require('../../src/core/undo-history');
    const tracker = new ModificationTracker(10);
    tracker.record(modification);

    await databaseOps.redoModification(modification);
    assert.deepStrictEqual(redoValue, new Uint8Array([0xde, 0xad, 0xbe, 0xef]));

    const restored = ModificationTracker.deserialize(tracker.serialize());
    const restoredModification = restored.getUncommittedEntries()[0];
    assert.deepStrictEqual(
      restoredModification.newValue,
      new Uint8Array([0xde, 0xad, 0xbe, 0xef]),
      'hot-exit serialization must retain the transferred BLOB bytes'
    );
  });

  it('preserves own prototype-spelled columns while copying a desktop WASM insert', async () => {
    let insertedData: Record<string, any> | undefined;
    workerProxy = {
      initializeDatabase: async () => ({ isReadOnly: false }),
      insertRow: async (_table: string, data: Record<string, any>) => {
        insertedData = data;
        return 1;
      }
    };

    const extensionUri = { scheme: 'file', fsPath: '/test/extensionPath' } as any;
    const bundle = await workerFactory.createDatabaseConnection(extensionUri, null as any);
    const { databaseOps } = await bundle.establishConnection(testDbUri(), 'test.sqlite');
    const insertedBlob = new Uint8Array([0xaa, 0xbb]);
    const row = Object.create(null) as Record<string, any> & {
      constructor: string;
      prototype: string;
    };
    Object.defineProperty(row, '__proto__', {
      value: insertedBlob,
      enumerable: true,
      configurable: true,
      writable: true
    });
    row.constructor = 'constructor-value';
    row.prototype = 'prototype-value';

    await databaseOps.insertRow('items', row);

    assert.ok(insertedData);
    assert.strictEqual(
      Object.prototype.propertyIsEnumerable.call(insertedData, '__proto__'),
      true
    );
    assert.deepStrictEqual(insertedData.__proto__.value, new Uint8Array([0xaa, 0xbb]));
    assert.strictEqual(insertedData.constructor, 'constructor-value');
    assert.strictEqual(insertedData.prototype, 'prototype-value');
    assert.deepStrictEqual(insertedBlob, new Uint8Array([0xaa, 0xbb]));
  });

  it('waits for a delayed batch revert under a modification-scaled worker deadline', async () => {
    let releaseDiscard: (() => void) | undefined;
    let discarded: unknown[] | undefined;
    workerProxy = {
      initializeDatabase: async () => ({ isReadOnly: false }),
      discardModifications: async (mods: unknown[]) => {
        discarded = mods;
        await new Promise<void>(resolve => { releaseDiscard = resolve; });
      }
    };

    const extensionUri = { scheme: 'file', fsPath: '/test/extensionPath' } as any;
    const fileUri = testDbUri();
    const bundle = await workerFactory.createDatabaseConnection(extensionUri, null as any);
    const { databaseOps } = await bundle.establishConnection(fileUri, 'test.sqlite');
    const { ModificationTracker } = require('../../src/core/undo-history');
    const { revertDatabaseToSaved } = require('../../src/core/restore-reconciler');
    const tracker = new ModificationTracker(10);
    const modifications = [1, 2, 3].map(index => ({
      description: `Update ${index}`,
      modificationType: 'cell_update',
      targetTable: 'items',
      targetRowId: index,
      targetColumn: 'value',
      priorValue: index,
      newValue: index + 1
    }));
    for (const modification of modifications) tracker.record(modification);

    const pendingRevert = revertDatabaseToSaved(databaseOps, tracker);
    await Promise.resolve();

    assert.deepStrictEqual(discarded, modifications);
    assert.strictEqual(tracker.hasUncommittedChanges(), true);
    assert.ok(workerTimeoutPolicy, 'desktop worker should install a timeout policy');
    assert.strictEqual(
      workerTimeoutPolicy!('discardModifications', [modifications]),
      DEFAULT_INVOCATION_TIMEOUT_MS * modifications.length
    );

    releaseDiscard!();
    await pendingRevert;
    assert.strictEqual(tracker.hasUncommittedChanges(), false);
    assert.deepStrictEqual(tracker.getUncommittedEntries(), []);
  });

  async function establishTimeoutPolicy() {
    workerProxy = {
      initializeDatabase: async () => ({ isReadOnly: false })
    };

    const extensionUri = { scheme: 'file', fsPath: '/test/extensionPath' } as any;
    const fileUri = testDbUri();
    const bundle = await workerFactory.createDatabaseConnection(extensionUri, null as any);
    await bundle.establishConnection(fileUri, 'test.sqlite');
    assert.ok(workerTimeoutPolicy, 'desktop worker should install a timeout policy');
    return workerTimeoutPolicy!;
  }

  async function assertSingleEntryDeadline(modification: unknown, expected: number) {
    const timeoutPolicy = await establishTimeoutPolicy();
    assert.strictEqual(timeoutPolicy('undoModification', [modification]), expected);
    assert.strictEqual(timeoutPolicy('redoModification', [modification]), expected);
  }

  const createViewDefinition = (triggerCount: number) => ({
    identifier: 'history_view',
    sql: 'CREATE VIEW history_view AS SELECT 1 AS value',
    selectSql: 'SELECT 1 AS value',
    triggers: Array.from({ length: triggerCount }, (_, index) => ({
      identifier: `history_trigger_${index}`,
      sql: `CREATE TRIGGER history_trigger_${index} INSTEAD OF INSERT ON history_view BEGIN SELECT 1; END`
    }))
  });

  it('scales single-entry deadlines by affectedCells', async () => {
    await assertSingleEntryDeadline({
      affectedCells: Array.from({ length: 3 }, (_, index) => ({
        rowId: index,
        columnName: 'value',
        priorValue: index,
        newValue: index + 1
      }))
    }, 3 * DEFAULT_INVOCATION_TIMEOUT_MS);
  });

  it('scales single-entry deadlines by deletedRows', async () => {
    await assertSingleEntryDeadline({
      deletedRows: [
        { rowId: 1, row: { value: 'one' } },
        { rowId: 2, row: { value: 'two' } }
      ]
    }, 2 * DEFAULT_INVOCATION_TIMEOUT_MS);
  });

  it('scales single-entry deadlines by affectedRowIds', async () => {
    await assertSingleEntryDeadline({ affectedRowIds: [1, 2, 3, 4] }, 4 * DEFAULT_INVOCATION_TIMEOUT_MS);
  });

  it('scales single-entry deadlines by deletedColumns', async () => {
    await assertSingleEntryDeadline({
      deletedColumns: [
        { name: 'first', type: 'TEXT', data: [] },
        { name: 'second', type: 'INTEGER', data: [] }
      ]
    }, 2 * DEFAULT_INVOCATION_TIMEOUT_MS);
  });

  it('scales single-entry deadlines by droppedIndexes', async () => {
    await assertSingleEntryDeadline({
      droppedIndexes: ['idx_first', 'idx_second', 'idx_third']
    }, 3 * DEFAULT_INVOCATION_TIMEOUT_MS);
  });

  it('scales single-entry deadlines by viewDefBefore triggers', async () => {
    await assertSingleEntryDeadline({
      viewDefBefore: createViewDefinition(2)
    }, 2 * DEFAULT_INVOCATION_TIMEOUT_MS);
  });

  it('scales single-entry deadlines by viewDefAfter triggers', async () => {
    await assertSingleEntryDeadline({
      viewDefAfter: createViewDefinition(3)
    }, 3 * DEFAULT_INVOCATION_TIMEOUT_MS);
  });

  it('uses one work unit for absent or empty single-entry payloads', async () => {
    await assertSingleEntryDeadline(undefined, DEFAULT_INVOCATION_TIMEOUT_MS);
    await assertSingleEntryDeadline({
      affectedCells: [],
      deletedRows: [],
      affectedRowIds: [],
      deletedColumns: [],
      droppedIndexes: [],
      viewDefBefore: createViewDefinition(0),
      viewDefAfter: createViewDefinition(0)
    }, DEFAULT_INVOCATION_TIMEOUT_MS);
  });

  it('sums mixed single-entry payload work', async () => {
    await assertSingleEntryDeadline({
      affectedCells: [{ rowId: 1, columnName: 'value' }, { rowId: 2, columnName: 'value' }],
      deletedRows: [{ rowId: 1, row: {} }],
      affectedRowIds: [1, 2],
      deletedColumns: [{ name: 'old', type: 'TEXT', data: [] }],
      droppedIndexes: ['idx_old'],
      viewDefBefore: createViewDefinition(1),
      viewDefAfter: createViewDefinition(1)
    }, 9 * DEFAULT_INVOCATION_TIMEOUT_MS);
  });

  it('caps payload-scaled single-entry deadlines', async () => {
    await assertSingleEntryDeadline({
      affectedRowIds: Array.from({ length: 11 }, (_, index) => index)
    }, 10 * DEFAULT_INVOCATION_TIMEOUT_MS);
  });

  it('caps modification-scaled worker deadlines so a hung history call cannot wait all session', async () => {
    workerProxy = {
      initializeDatabase: async () => ({ isReadOnly: false })
    };

    const extensionUri = { scheme: 'file', fsPath: '/test/extensionPath' } as any;
    const fileUri = testDbUri();
    const bundle = await workerFactory.createDatabaseConnection(extensionUri, null as any);
    await bundle.establishConnection(fileUri, 'test.sqlite');
    const veryLargeHistory = Array.from({ length: 10_000 }, (_, index) => ({ index }));

    assert.ok(workerTimeoutPolicy, 'desktop worker should install a timeout policy');
    assert.strictEqual(
      workerTimeoutPolicy!('discardModifications', [veryLargeHistory]),
      10 * DEFAULT_INVOCATION_TIMEOUT_MS
    );
    assert.strictEqual(
      workerTimeoutPolicy!('applyModifications', [veryLargeHistory]),
      10 * DEFAULT_INVOCATION_TIMEOUT_MS
    );
    assert.strictEqual(
      workerTimeoutPolicy!('runQuery', ['SELECT 1']),
      DEFAULT_INVOCATION_TIMEOUT_MS
    );
  });

  it('scales the import batch deadline with its rows, as one insert call per row had', async () => {
    const timeoutPolicy = await establishTimeoutPolicy();
    const rows = (count: number) => Array.from({ length: count }, (_, index) => ({ id: index }));
    assert.strictEqual(timeoutPolicy('insertRowsWithHistory', ['items', rows(1)]), DEFAULT_INVOCATION_TIMEOUT_MS);
    assert.strictEqual(timeoutPolicy('insertRowsWithHistory', ['items', rows(3)]), 3 * DEFAULT_INVOCATION_TIMEOUT_MS);
    assert.strictEqual(timeoutPolicy('insertRowsWithHistory', ['items', rows(500)]), 10 * DEFAULT_INVOCATION_TIMEOUT_MS);
  });

  // The worker stops a read at queryTimeout (WasmDatabaseEngine's progress
  // handler); the host must wait at least that long, plus a margin, so the
  // worker's own error arrives before the transport gives up.
  const columnDropEntry = { modificationType: 'column_drop', deletedColumns: [{ name: 'c', type: '', data: [] }] };
  const READ_METHODS = [
    'executeReadQuery', 'previewViewDefinition', 'fetchTableData', 'fetchTableCount',
    'fetchSchema', 'getTableInfo', 'getPragmas', 'readQueryRows'
  ];

  it('waits for a read that queryTimeout allows past the fixed 60 s transport limit', async () => {
    queryTimeoutMs = 600_000;
    useRealWorkerRpc = true;
    const bundle: DatabaseConnectionBundle = await workerFactory.createDatabaseConnection(mockVscode.Uri.file('/test/extension'));
    try {
      const opening = bundle.establishConnection(testDbUri(), 'test.sqlite');
      // establishConnection awaits fs.promises.realpath (statWalSize) before it posts: a thread-pool call, not a number of turns.
      for (const end = Date.now() + 5_000; Date.now() < end && !postedWorkerMessages.some(message => message.methodName === 'initializeDatabase');) {
        await new Promise<void>(resolve => setTimeout(resolve, 1));
      }
      const initialize = postedWorkerMessages.find(message => message.methodName === 'initializeDatabase');
      assert.ok(initialize, 'establishConnection did not initialize the worker');
      workerMessageHandler!({ kind: 'result', correlationId: initialize.correlationId, payload: { isReadOnly: false } });
      const { databaseOps } = await opening;

      mock.timers.enable({ apis: ['setTimeout'] });
      const settle = () => new Promise<void>(resolve => setImmediate(resolve));
      let outcome: unknown = 'pending';
      const reading = databaseOps.executeReadQuery('SELECT slow_read()', []).then(
        value => { outcome = value; },
        error => { outcome = error; }
      );
      const call = postedWorkerMessages.find(message => message.methodName === 'executeReadQuery');
      assert.ok(call);
      mock.timers.tick(DEFAULT_INVOCATION_TIMEOUT_MS + 1);
      await settle();
      assert.strictEqual(outcome, 'pending', 'a read within queryTimeout must not fail at the 60 s transport limit');
      const rows = { headers: ['value'], rows: [[1]] };
      workerMessageHandler!({ kind: 'result', correlationId: call.correlationId, payload: rows });
      await reading;
      assert.deepStrictEqual(outcome, rows);

      // A worker that never answers still fails, once queryTimeout and the margin pass.
      let counted: unknown = 'pending';
      const counting = databaseOps.fetchTableCount('items', {} as never).then(
        value => { counted = value; },
        error => { counted = error; }
      );
      mock.timers.tick(601_999);
      await settle();
      assert.strictEqual(counted, 'pending');
      mock.timers.tick(1);
      await counting;
      const timedOut = counted as unknown;
      assert.ok(timedOut instanceof Error && timedOut.name === 'InvocationTimeoutError', String(timedOut));

      const policy = workerTimeoutPolicy!;
      for (const method of READ_METHODS) assert.strictEqual(policy(method, []), 602_000, method);
      assert.strictEqual(policy('runQuery', ['  select count(*) FROM items']), 602_000);
      // Writes, saves and history wait as long: the engine gives an edit
      // statement max(30 s, queryTimeout).
      assert.strictEqual(policy('runQuery', ['INSERT INTO items VALUES (1)']), 602_000);
      assert.strictEqual(policy('runQuery', ['SAVEPOINT snapshot']), 602_000);
      assert.strictEqual(policy('writeToFile', ['/test/db.sqlite']), 602_000);
      assert.strictEqual(policy('updateCellBatch', ['items', []]), 602_000);
      assert.strictEqual(policy('undoModification', [{ affectedRowIds: [1, 2, 3] }]), 602_000);
      assert.strictEqual(policy('insertRowsWithHistory', ['items', [{}, {}]]), 602_000);
      // A column-drop undo runs inside one edit limit, here 600 s; the host
      // waits the margin longer.
      assert.strictEqual(policy('undoModification', [columnDropEntry]), 602_000);
    } finally {
      mock.timers.reset();
      bundle.workerMethods[Symbol.dispose]();
    }
  });

  it('keeps reads at the 60 s transport limit when queryTimeout is shorter', async () => {
    const timeoutPolicy = await establishTimeoutPolicy();
    for (const method of READ_METHODS) assert.strictEqual(timeoutPolicy(method, []), DEFAULT_INVOCATION_TIMEOUT_MS, method);
    // A column-drop undo runs inside one 30 s edit limit.
    assert.strictEqual(timeoutPolicy('undoModification', [columnDropEntry]), DEFAULT_INVOCATION_TIMEOUT_MS);
  });

  it('sends an edit with the moment the host stops waiting for it, and one run again without the limit as a withoutEditLimit call that carries the Cancel and waits a day', async () => {
    editCallsWithHostWait = [];
    const { editLimitScope, NO_EDIT_LIMIT_MS } = await import('../../src/core/edit-limit');
    const direct: unknown[][] = [];
    const lifted: unknown[][] = [];
    workerProxy = {
      initializeDatabase: async () => ({ isReadOnly: false }),
      undoModification: async (...args: unknown[]) => { direct.push(args); },
      withoutEditLimit: async (...args: unknown[]) => { lifted.push(args); }
    };
    const bundle = await workerFactory.createDatabaseConnection({ scheme: 'file', fsPath: '/test/extensionPath' } as any, null as any);
    try {
      const { databaseOps } = await bundle.establishConnection(testDbUri(), 'test.sqlite');
      const entry = { label: 'Delete Column', modificationType: 'column_drop' };
      const sentAt = Date.now();
      await databaseOps.undoModification(entry as never);
      assert.deepStrictEqual(direct, [[entry]]);
      assert.deepStrictEqual(lifted, []);
      // The worker stops it when the host would stop waiting for it, and the
      // host waits the margin longer, for its rollback and answer.
      const waitMs = workerTimeoutPolicy!('undoModification', [entry]);
      assert.deepStrictEqual(editCallsWithHostWait.map(({ method, afterMs }) => [method, afterMs]), [['undoModification', waitMs]]);
      assert.ok(editCallsWithHostWait[0].at >= sentAt + waitMs && editCallsWithHostWait[0].at <= Date.now() + waitMs);
      assert.strictEqual(workerTimeoutPolicy!('withinHostWait', ['undoModification', [entry], editCallsWithHostWait[0].at, waitMs]), waitMs + 2000);

      const controller = new AbortController();
      await editLimitScope!.run({ timeoutMs: NO_EDIT_LIMIT_MS, signal: controller.signal }, () => databaseOps.undoModification(entry as never));
      assert.strictEqual(direct.length, 1, 'the call is not made the usual way');
      assert.strictEqual(lifted.length, 1);
      const [method, args, flag] = lifted[0] as [string, unknown[], Int32Array];
      assert.strictEqual(method, 'undoModification');
      assert.deepStrictEqual(args, [entry]);
      assert.ok(flag instanceof Int32Array && flag.buffer instanceof SharedArrayBuffer);
      assert.strictEqual(Atomics.load(flag, 0), 0);
      controller.abort();
      // The flag no longer follows the signal once the call has ended.
      assert.strictEqual(Atomics.load(flag, 0), 0);
      assert.strictEqual(workerTimeoutPolicy!('withoutEditLimit', ['undoModification', [entry]]), NO_EDIT_LIMIT_MS + 2000);
    } finally {
      bundle.workerMethods[Symbol.dispose]();
    }
  });

  it('gives writes and history a queryTimeout longer than the transport limit', async () => {
    queryTimeoutMs = 90_000;
    const timeoutPolicy = await establishTimeoutPolicy();
    assert.strictEqual(timeoutPolicy('updateCellBatch', ['items', []]), 92_000);
    assert.strictEqual(timeoutPolicy('runQuery', ['INSERT INTO items VALUES (1)']), 92_000);
    assert.strictEqual(timeoutPolicy('undoModification', [{ affectedRowIds: [1, 2, 3] }]), 3 * 92_000);
    assert.strictEqual(timeoutPolicy('undoModification', [{ affectedRowIds: Array.from({ length: 50 }, (_, i) => i) }]), 10 * DEFAULT_INVOCATION_TIMEOUT_MS);
  });
});
