import './vscode_mock_setup';
import assert from 'node:assert/strict';
import childProcess, { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import Module from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { after, afterEach, beforeEach, describe, mock } from 'node:test';
import esbuild from 'esbuild';
import * as vscode from 'vscode';
import { isInvocationTimeoutError, processProtocolMessage } from '../../src/core/rpc';
import { editLimitReached } from '../../src/core/edit-limit';
import { createDatabaseEngine, createWorkerEndpoint } from '../../src/core/sqlite-db';
import { DatabaseFileSizeLimitError } from '../../src/databaseFileSizeLimit';
import { createNativeDatabaseConnection } from '../../src/nativeWorker';
import type { DatabaseOperations } from '../../src/core/types';
import { ModificationTracker } from '../../src/core/undo-history';
import { mockVscode } from './mocks/vscode';
import { createDeferred } from './helpers/deferred';
import { testsOf } from './helpers/tests-of';
import { NO_FILE_SYMLINKS } from './helpers/symlinks';
import { allEntries, nothingReadsEntries, NO_REAL_ENTRIES, OTHER_ACCOUNT } from './helpers/access-entries';

// The folders these tests make are closed to other accounts, as under the
// usual umask 022. Under umask 0 (the default of some container shells) they
// would be open to every account, and the rules for folders others can change
// would apply to each of them.
if (process.platform !== 'win32') process.umask(0o022);

const it = testsOf('database_lifecycle.test.ts');
/** The tests whose edits outlast a time limit, for each engine: seconds of computing each. */
const timed = {
  wasm: testsOf('database_lifecycle_edit_limits_wasm.test.ts'),
  native: testsOf('database_lifecycle_edit_limits_native.test.ts')
};

type Document = import('../../src/databaseModel').DatabaseDocument;
type Factory = typeof import('../../src/workerFactory');

/** Whether the next database worker is a thread of its own, running the built out/worker.cjs. */
let workerOfItsOwn = false;

/** The database worker's endpoint, run in this thread; messages are copied as between threads. */
class EndpointInThisThread {
  readonly #endpoint = createWorkerEndpoint();
  #receive: ((data: unknown) => void) | undefined;
  postMessage(data: unknown, transfer?: Transferable[]) {
    const envelope = structuredClone(data, { transfer: transfer as Transferable[] | undefined });
    setImmediate(() => processProtocolMessage(
      envelope,
      this.#endpoint as unknown as Record<string, (...args: unknown[]) => unknown>,
      (response: unknown, list?: Transferable[]) => {
        const copy = structuredClone(response, { transfer: list });
        setImmediate(() => this.#receive?.(copy));
      }
    ));
  }
  on(event: string, handler: (data: unknown) => void) {
    if (event === 'message') this.#receive = handler;
  }
  // The extension host ends a worker's save children at its 'exit' (saveChildHost.ts); nothing here makes one.
  once() {}
  terminate() {
    this.#endpoint.dispose();
  }
}

let factory: Factory | undefined;
/** The output channel the factory's code is given; none unless a test reads what it says. */
let factoryOutput: { appendLine(line: string): void } | null = null;
/** The editor's own connection factory, built for the desktop, with its database worker in this thread. */
function desktopFactory(): Factory {
  if (factory) return factory;
  const file = path.resolve(__dirname, '../../src/workerFactory.ts');
  const code = esbuild.transformSync(fs.readFileSync(file, 'utf8'), {
    loader: 'ts', format: 'cjs', define: { 'import.meta.env.VSCODE_BROWSER_EXT': 'false' }
  }).code;
  const built = new Module(file, module as unknown as Module) as Module & { _compile(code: string, file: string): void };
  built.filename = file;
  built.paths = (Module as unknown as { _nodeModulePaths(directory: string): string[] })._nodeModulePaths(path.dirname(file));
  const load = Module.prototype.require;
  Module.prototype.require = function (this: Module, id: string) {
    if (id === 'vscode') return mockVscode;
    if (id === './platform/threadPool') {
      return {
        Worker: function DatabaseWorker() {
          if (!workerOfItsOwn) return new EndpointInThisThread();
          return new (require('worker_threads') as typeof import('worker_threads')).Worker(path.resolve(__dirname, '../../out/worker.cjs'));
        }
      };
    }
    if (id === './main') return { get GlobalOutputChannel() { return factoryOutput; } };
    return load.call(this, id);
  } as typeof Module.prototype.require;
  try {
    built._compile(code, file);
  } finally {
    Module.prototype.require = load;
  }
  factory = built.exports as Factory;
  factory.setDesktopTestDatabaseBackend('wasm');
  return factory;
}
type Edit = vscode.CustomDocumentEditEvent<Document>;
type Engine = DatabaseOperations & { shutdown?: () => void };
type Provider = import('../../src/editorController').DatabaseEditorProvider;

const token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) } as vscode.CancellationToken;
const query = 'SELECT name FROM items WHERE id=1';
let directory: string;
let provider: Provider;
let documents: Set<Document>;
let backup: Uint8Array;
let events: Edit[];
let failOpenFor: string | undefined;
let nativeConnections: boolean;
// Opened through the editor's own connection factory, its database worker in this thread.
let throughFactory: boolean;
let deferOpen: ((uri: vscode.Uri) => Promise<void>) | undefined;
// Opening by path lets the engine read the file itself, as the desktop worker
// does; the hooks run just before and just after that read.
let openByPath: false | 'memory' | 'paged';
let beforeRead: (() => void) | undefined;
let afterRead: (() => void) | undefined;
let refuseNextOpen: boolean;
let openedStorage: string | undefined;
// The kind of volume the system names for a folder, and how often it was asked.
let volumeKind: string;
let kindQuestions: number;
// How often a save started the helper process that makes its copy where other accounts can rename.
let helperStarts: number;
let controllerModule: typeof import('../../src/editorController');
const engines: Engine[] = [];

async function engineFor(content: Uint8Array | null): Promise<Engine> {
  const result = await createDatabaseEngine({ content, maxSize: 0, readOnlyMode: false });
  assert.ok(result.operations);
  const engine = result.operations as Engine;
  engines.push(engine);
  return engine;
}

async function fixture(name: string, value: string) {
  const file = path.join(directory, name);
  const engine = await engineFor(null);
  await engine.executeQuery('CREATE TABLE items(id INTEGER PRIMARY KEY, name TEXT)');
  await engine.executeQuery('INSERT INTO items VALUES(1, ?)', [value]);
  fs.writeFileSync(file, await engine.serializeDatabase());
  return vscode.Uri.file(file);
}

async function open(uri: vscode.Uri, context: vscode.CustomDocumentOpenContext = { backupId: undefined, untitledDocumentData: undefined }) {
  const document = await provider.openCustomDocument(uri, context, token);
  documents.add(document);
  return document;
}

/** How long a save VS Code asks for leaves the folder notification unsaid, and its clock, in the model loaded for this test. */
function quiet(): { ms: number; now: () => number } {
  return (require('../../src/databaseModel') as typeof import('../../src/databaseModel')).folderNoticeQuiet;
}

/** Device and file number of what a path leads to. */
function identity(file: string) {
  const stats = fs.statSync(file, { bigint: true });
  return `${stats.dev}:${stats.ino}`;
}

function retarget(link: string, target: string) {
  fs.unlinkSync(link);
  fs.symlinkSync(target, link, 'junction');
}

/** Runs act with the path of each synchronous lookup, and whether it follows a link at the end, before the lookup. */
function onLookup(act: (at: string, follows: boolean) => void) {
  for (const name of ['statSync', 'lstatSync'] as const) {
    const lookup = fs[name] as (...args: unknown[]) => unknown;
    mock.method(fs, name, (...args: unknown[]) => { act(String(args[0]), name === 'statSync'); return lookup.apply(fs, args); });
  }
}

function caseInsensitiveVolume() {
  fs.writeFileSync(path.join(directory, 'probe'), '');
  try { return fs.existsSync(path.join(directory, 'PROBE')); } finally { fs.unlinkSync(path.join(directory, 'probe')); }
}

/** The exporter bound to this test's document registry. */
function exporter() {
  return require('../../src/tableExporter') as typeof import('../../src/tableExporter');
}

/** Lets every account add to and rename in a folder. */
function othersMayAdd(folder: string) {
  fs.chmodSync(folder, 0o777);
}

/** The value in a database file, read by another connection. */
function nameIn(file: string) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return (db.prepare(query).get() as { name: string }).name;
  } finally {
    db.close();
  }
}

async function value(document: Document) {
  return (await document.databaseOperations.executeQuery(query))[0].rows[0][0];
}

async function backupAndDispose(document: Document) {
  await document.backup(vscode.Uri.file(path.join(directory, 'lifecycle-backup')), token);
  await document.dispose(); documents.delete(document);
  return { backupId: 'file:///lifecycle-backup', untitledDocumentData: undefined };
}

describe('database custom-editor lifecycle', () => {
  beforeEach(async () => {
    fs.mkdirSync(path.resolve('.tmp/unit-database-lifecycle'), { recursive: true });
    directory = fs.mkdtempSync(path.resolve('.tmp/unit-database-lifecycle/run-'));
    documents = new Set(); events = []; backup = new Uint8Array(); failOpenFor = undefined;
    nativeConnections = false; deferOpen = undefined; throughFactory = false; workerOfItsOwn = false; factoryOutput = null;
    if (factory) {
      factory.setDesktopTestDatabaseBackend('wasm');
      factory.setDesktopTestEditLimitMs(undefined);
      factory.setDesktopTestHostWaitMs(undefined);
    }
    // What the system says of the volume of a folder now at the path of
    // the opened one, answered here for the programs a save asks
    // (`volumeKinds`), wherever this test's modules are loaded.
    volumeKind = 'apfs'; kindQuestions = 0; helperStarts = 0;
    const spawnSync = childProcess.spawnSync;
    mock.method(childProcess, 'spawnSync', ((program: string, args?: readonly string[], ...rest: unknown[]) => {
      if (program === process.execPath && args?.[0] === '-e') helperStarts++;
      if (args?.[args.length - 1] !== 'kind') return (spawnSync as (...all: unknown[]) => unknown)(program, args, ...rest);
      kindQuestions++;
      return { stdout: `${program === '/usr/bin/ruby' ? '' : 'started\n'}${volumeKind} 1\n`, status: 0 };
    }) as typeof spawnSync);
    desktopFactory().setDesktopTestPagedOpenThresholdBytes(undefined);
    openByPath = false; beforeRead = undefined; afterRead = undefined; refuseNextOpen = false; openedStorage = undefined;
    const cache = require('node:module')._cache;
    for (const name of [
      '../../src/databaseModel', '../../src/editorController', '../../src/documentRegistry',
      '../../src/fileReplacementConfirmation', '../../src/tableExporter'
    ]) delete cache[require.resolve(name)];
    const factoryPath = require.resolve('../../src/workerFactory');
    cache[factoryPath] = { id: factoryPath, filename: factoryPath, loaded: true, exports: {
      createDatabaseConnection: async () => {
        if (nativeConnections) return createNativeDatabaseConnection(vscode.Uri.file(process.cwd()));
        if (throughFactory) return desktopFactory().createDatabaseConnection(vscode.Uri.file(process.cwd()));
        let active: Engine | undefined;
        return {
          establishConnection: async (uri: vscode.Uri) => {
            if (uri.fsPath === failOpenFor) throw new Error('Controlled replacement-open failure');
            if (refuseNextOpen) {
              refuseNextOpen = false;
              throw new DatabaseFileSizeLimitError(fs.statSync(uri.fsPath).size, 1);
            }
            if (openByPath) {
              beforeRead?.();
              const result = await createDatabaseEngine({
                content: null, filePath: uri.fsPath, maxSize: 0, readOnlyMode: false,
                ...(openByPath === 'paged' ? { allowPagedFallback: true, pagedOpenThresholdBytes: 1 } : {})
              });
              afterRead?.();
              active = result.operations as Engine;
              engines.push(active);
              openedStorage = result.storage;
              return {
                databaseOps: active, isReadOnly: result.isReadOnly, storage: result.storage,
                file: (result as { file?: string }).file
              };
            }
            // The file read, as the editor's engines report it.
            const file = identity(uri.fsPath);
            active = await engineFor(fs.readFileSync(uri.fsPath));
            await deferOpen?.(uri);
            return { databaseOps: active, isReadOnly: false, storage: 'memory', file };
          },
          workerMethods: { [Symbol.dispose]: () => active?.shutdown?.() }
        };
      }
    } };
    Object.defineProperty(mockVscode, 'ExtensionKind', { value: { Workspace: 2, UI: 1 }, configurable: true });
    Object.defineProperty(mockVscode.env, 'remoteName', { value: 'remote', configurable: true });
    Object.defineProperty(mockVscode, 'extensions', { value: { getExtension: () => ({ extensionKind: 2 }) }, configurable: true });
    Object.defineProperty(mockVscode.window, 'onDidChangeActiveColorTheme', {
      value: () => ({ dispose() {} }), configurable: true
    });
    Object.defineProperty(mockVscode.workspace, 'onDidChangeConfiguration', {
      value: () => ({ dispose() {} }), configurable: true
    });
    mock.method(vscode.workspace, 'getConfiguration', () => ({ get: (_name: string, fallback: unknown) => fallback, inspect: () => undefined }) as unknown as vscode.WorkspaceConfiguration);
    mock.method(mockVscode.window, 'showWarningMessage', async (message: string, _options: unknown, action?: string) => {
      // These Save As lifecycle cases explicitly replace an existing target.
      // Other prompts keep the default cancellation behavior.
      return message === 'Replace the existing file?' && action === 'Replace' ? action : undefined;
    });
    mock.method(vscode.workspace.fs, 'readFile', async () => backup);
    mock.method(vscode.workspace.fs, 'writeFile', async (_uri: vscode.Uri, bytes: Uint8Array) => { backup = bytes; });
    controllerModule = require('../../src/editorController');
    // The external webview shell is covered by tests/gui/lifecycle.mjs. Keep the
    // real provider's resolve override and document/SQLite lifecycle here.
    mock.method(controllerModule.DatabaseViewerProvider.prototype, 'resolveCustomEditor', async () => {});
    provider = new controllerModule.DatabaseEditorProvider('lifecycle.test', {
      extensionUri: vscode.Uri.file(directory), globalState: { update: async () => {} }
    } as unknown as vscode.ExtensionContext, undefined, null, true);
    provider.onDidChangeCustomDocument(event => events.push(event));
  });

  afterEach(async () => {
    for (const document of documents) await document.dispose();
    provider.dispose();
    for (const engine of engines.splice(0)) engine.shutdown?.();
    mock.restoreAll();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it('says so when the path of an open destination leads to another file than the one a Save As just left there', async () => {
    openByPath = 'memory';
    const source = await open(await fixture('source.db', 'copied value'));
    const destination = await fixture('target.db', 'old target');
    const target = await open(destination);
    // Once the Save As has left its file, another file is at the destination's name.
    let armed = true;
    beforeRead = () => {
      if (!armed) return;
      armed = false;
      fs.renameSync(destination.fsPath, path.join(directory, 'saved.db'));
      fs.copyFileSync(path.join(directory, 'source.db'), destination.fsPath);
    };
    await assert.rejects(
      provider.saveCustomDocumentAs(source, destination, token),
      /^Error: The database was saved, but its path now leads to another file than the one just saved\. Reload opens the file there now\.$/
    );
    assert.equal(armed, false);
    assert.equal(target.isReadOnlyMode, true);
    assert.equal(nameIn(path.join(directory, 'saved.db')), 'copied value');
  });

  for (const engine of ['memory', 'paged', 'native'] as const) {
    it(`Save As onto a ${engine} document open at the destination reopens it on the file the Save As left`, async () => {
      if (engine === 'native') nativeConnections = true;
      else throughFactory = true;
      if (engine === 'paged') desktopFactory().setDesktopTestPagedOpenThresholdBytes(1);
      mock.method(vscode.workspace.fs, 'readFile', async () => new Uint8Array(backup));
      const sourceUri = await fixture('source.db', 'copied value');
      const targetUri = await fixture('target.db', 'old target');
      const source = await open(sourceUri);
      const target = await open(targetUri);
      await target.hostBridge.updateCell('items', 1, 'name', 'saved target edit');
      await target.save();
      await provider.saveCustomDocumentAs(source, targetUri, token);
      assert.equal(await value(target), 'copied value');
      assert.equal(target.isReadOnlyMode, false);
      await target.hostBridge.updateCell('items', 1, 'name', 'target owns edit');
      await target.save();
      assert.equal(nameIn(targetUri.fsPath), 'target owns edit');
    });
  }

  it('Save As refreshes an already-open destination and retires its old history', async () => {
    const sourceUri = await fixture('source.db', 'copied value');
    const targetUri = await fixture('target.db', 'old target');
    const source = await open(sourceUri);
    const target = await open(targetUri);
    await target.hostBridge.updateCell('items', 1, 'name', 'saved target edit');
    const oldEdit = events.at(-1)!;
    await target.save();
    const sourceBytes = fs.readFileSync(sourceUri.fsPath);

    await provider.saveCustomDocumentAs(source, targetUri, token);

    assert.equal(await value(target), 'copied value', 'the same destination document must reopen the new bytes');
    await oldEdit.undo();
    assert.equal(await value(target), 'copied value', 'old destination callbacks must not mutate the replacement');
    await target.hostBridge.updateCell('items', 1, 'name', 'target owns edit');
    await target.save();
    assert.deepEqual(fs.readFileSync(sourceUri.fsPath), sourceBytes);
    assert.equal(await value(source), 'copied value');
  });

  for (const engine of ['memory', 'paged', 'native'] as const) {
    it(`records where a ${engine} document's database was read, and again when it is reopened`, { skip: NO_FILE_SYMLINKS }, async () => {
      fs.mkdirSync(path.join(directory, 'first'));
      fs.mkdirSync(path.join(directory, 'second'));
      fs.symlinkSync(path.join(directory, 'first'), path.join(directory, 'current'), 'junction');
      const created = await fixture('first/items.db', 'first value');
      fs.copyFileSync(created.fsPath, path.join(directory, 'second', 'items.db'));
      if (engine === 'native') nativeConnections = true;
      else openByPath = engine;
      const document = await open(vscode.Uri.file(path.join(directory, 'current', 'items.db')));
      if (engine !== 'native') assert.equal(openedStorage, engine);
      assert.deepEqual(document.openedFrom, {
        file: identity(path.join(directory, 'first', 'items.db')), folder: identity(path.join(directory, 'first'))
      });
      // A link on its path now leads to another folder, while the folder it was
      // opened from is where it was: a Reload shows what the path shows.
      retarget(path.join(directory, 'current'), path.join(directory, 'second'));
      await document.reloadFromDisk();
      assert.deepEqual(document.openedFrom, {
        file: identity(path.join(directory, 'second', 'items.db')), folder: identity(path.join(directory, 'second'))
      });
    });
  }

  it('saves a document into the file it opened where a link on its path now leads elsewhere, and reloads what the path shows', { skip: NO_FILE_SYMLINKS }, async () => {
    throughFactory = true;
    mock.method(vscode.workspace.fs, 'readFile', async () => new Uint8Array(backup));
    mock.method(mockVscode.window, 'showInformationMessage', async () => undefined);
    fs.mkdirSync(path.join(directory, 'first'));
    fs.mkdirSync(path.join(directory, 'second'));
    fs.symlinkSync(path.join(directory, 'first'), path.join(directory, 'current'), 'junction');
    await fixture('first/items.db', 'first value');
    await fixture('second/items.db', 'second value');
    const document = await open(vscode.Uri.file(path.join(directory, 'current', 'items.db')));
    await document.hostBridge.updateCell('items', 1, 'name', 'edited');
    retarget(path.join(directory, 'current'), path.join(directory, 'second'));
    await provider.saveCustomDocument(document, token);
    assert.equal(nameIn(path.join(directory, 'first', 'items.db')), 'edited');
    assert.equal(nameIn(path.join(directory, 'second', 'items.db')), 'second value');
    await document.reloadFromDisk();
    assert.equal(await value(document), 'second value');
  });

  for (const engine of ['memory', 'paged', 'native'] as const) {
    it(`writes a Save As of a ${engine} document only into the folder it was confirmed for`, async () => {
      if (engine === 'native') nativeConnections = true;
      else throughFactory = true;
      if (engine === 'paged') desktopFactory().setDesktopTestPagedOpenThresholdBytes(1);
      // As where the editor has its output channel: the document's operations are logged.
      Object.assign(provider, { outputChannel: { appendLine() {} } });
      const source = await open(await fixture('source.db', 'copied value'));
      const { storage } = (source as unknown as { connectionState: { storage?: string } }).connectionState;
      assert.equal(storage ?? 'memory', engine === 'native' ? 'memory' : engine);
      const folder = path.join(directory, 'folder'), moved = path.join(directory, 'moved');
      fs.mkdirSync(folder);
      const destination = await fixture('folder/x.db', 'kept');
      // The writer is held to the folder the Save As was confirmed for.
      const realpath = fs.promises.realpath;
      let moves = 0;
      let refused: NodeJS.ErrnoException | undefined;
      const lookup = mock.method(fs.promises, 'realpath', async (...args: Parameters<typeof fs.promises.realpath>) => {
        if (!moves && String(args[0]) === destination.fsPath && /at resolve(Replacement)?Target /.test(new Error().stack ?? '')) {
          moves++;
          try {
            fs.renameSync(folder, moved);
          } catch (error) {
            // Windows does not rename a folder while the save holds a file in it (holdDestinationFolder).
            refused = error as NodeJS.ErrnoException;
            return realpath(...args);
          }
          fs.mkdirSync(folder);
          fs.writeFileSync(destination.fsPath, 'other');
        }
        return realpath(...args);
      });
      try {
        if (process.platform === 'win32') await provider.saveCustomDocumentAs(source, destination, token);
        else await assert.rejects(provider.saveCustomDocumentAs(source, destination, token), /destination changed/);
      } finally {
        lookup.mock.restore();
      }
      assert.equal(moves, 1);
      if (process.platform === 'win32') {
        assert.equal(refused?.code, 'EPERM');
        assert.equal(nameIn(destination.fsPath), 'copied value');
        return;
      }
      assert.equal(refused, undefined);
      assert.equal(fs.readFileSync(destination.fsPath, 'utf8'), 'other');
      assert.equal(nameIn(path.join(moved, 'x.db')), 'kept');
      // Control: with nothing changed, it is written there.
      fs.rmSync(folder, { recursive: true });
      fs.renameSync(moved, folder);
      await provider.saveCustomDocumentAs(source, destination, token);
      assert.equal(nameIn(destination.fsPath), 'copied value');
    });
  }

  /**
   * Moves the folder of a database aside and puts a new folder with the given
   * mode at its path, holding another name of the database's file. Returns
   * where the folder went.
   */
  function newFolderAt(folder: string, mode: number) {
    const moved = `${folder}-moved`;
    fs.renameSync(folder, moved);
    fs.mkdirSync(folder);
    fs.chmodSync(folder, mode);
    fs.linkSync(path.join(moved, 'items.db'), path.join(folder, 'items.db'));
    return moved;
  }

  /**
   * Gives a file another name in the folder it was opened from, so that the
   * document no longer finds it there. Returns the file's path.
   */
  function renamedIn(moved: string, name = 'items.db') {
    const renamed = path.join(moved, `${name}.renamed`);
    fs.renameSync(path.join(moved, name), renamed);
    return renamed;
  }

  /** What SQLite keeps beside another database while a change to it is not committed. */
  function uncommittedSideFile() {
    const another = path.join(directory, 'another.db');
    const db = new DatabaseSync(another);
    db.exec(`PRAGMA journal_mode = DELETE; PRAGMA synchronous = OFF; PRAGMA cache_size = 1; CREATE TABLE items(name); INSERT INTO items VALUES ('theirs'); CREATE TABLE t(x);
      WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 100) INSERT INTO t SELECT randomblob(200) FROM c;
      BEGIN; UPDATE t SET x = randomblob(200);`);
    const side = fs.readFileSync(`${another}-journal`);
    db.exec('ROLLBACK');
    db.close();
    return side;
  }

  for (const engine of ['memory', 'paged', 'native'] as const) {
    it(`refuses to write a ${engine} document into a folder other accounts can change that is now at its own folder's path, where the folder it was opened from no longer has its file, says so with Save As, and saves it elsewhere`, { skip: process.platform === 'win32' }, async () => {
      if (engine === 'native') nativeConnections = true;
      else throughFactory = true;
      if (engine === 'paged') desktopFactory().setDesktopTestPagedOpenThresholdBytes(1);
      // Each read its own copy, as from the editor: the factory hands what it reads to the worker.
      mock.method(vscode.workspace.fs, 'readFile', async () => new Uint8Array(backup));
      const folder = path.join(directory, 'project');
      fs.mkdirSync(folder);
      const uri = await fixture('project/items.db', 'value');
      const document = await open(uri);
      const shown: unknown[][] = [], ran: unknown[][] = [];
      mock.method(mockVscode.window, 'showErrorMessage', async (...args: unknown[]) => { shown.push(args); return 'Save As...'; });
      mock.method(mockVscode.commands, 'executeCommand', async (...args: unknown[]) => { ran.push(args); });
      if (engine !== 'native') await document.hostBridge.updateCell('items', 1, 'name', 'edited');
      const moved = newFolderAt(folder, 0o777);
      const opened = renamedIn(moved);
      const size = fs.statSync(opened).size;
      // A file in that folder, kept under a second name as well.
      const kept = path.join(directory, 'kept');
      fs.writeFileSync(kept, '');
      fs.chmodSync(kept, 0o666);
      fs.linkSync(kept, `${uri.fsPath}-journal`);
      const said = /^The folder of 'items\.db' was replaced since it was opened, by one other accounts can change\. Nothing more is read from it or written to it: use Save As to keep the database elsewhere\.$/;
      if (engine === 'native') {
        await assert.rejects(document.hostBridge.updateCell('items', 1, 'name', 'edited'), /The folder of 'items.db' was replaced since it was opened/);
        fs.writeFileSync(kept, uncommittedSideFile());
        await assert.rejects(document.databaseOperations.executeQuery(query), /was replaced since it was opened/);
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(shown.length, 1);
      } else {
        await assert.rejects(async () => provider.saveCustomDocument(document, token), (error: unknown) => error instanceof vscode.CancellationError);
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(shown.length, 1);
        assert.equal(fs.readFileSync(kept).length, 0);
        // The document can still be edited.
        await document.hostBridge.updateCell('items', 1, 'name', 'edited again');
        // An automatic save in the same state says nothing more.
        const saves = mock.method(vscode.workspace, 'save', async (target: vscode.Uri) => {
          try { await provider.saveCustomDocument(document, token); return target; } catch { return undefined; }
        });
        document.autoCommitEnabled = true;
        await document.hostBridge.updateCell('items', 1, 'name', 'edited by an automatic save');
        for (let turn = 0; turn < 100 && saves.mock.callCount() === 0; turn++) await new Promise(resolve => setImmediate(resolve));
        assert.equal(saves.mock.callCount(), 1);
        await saves.mock.calls[0].result;
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(shown.length, 1);
        document.autoCommitEnabled = false;
        await document.hostBridge.updateCell('items', 1, 'name', 'edited again');
        // One VS Code asks for, which may be its own automatic save, in the same state says nothing more for a while.
        await assert.rejects(async () => provider.saveCustomDocument(document, token), (error: unknown) => error instanceof vscode.CancellationError);
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(shown.length, 1);
        // After that, it says it again.
        quiet().ms = 0;
        await assert.rejects(async () => provider.saveCustomDocument(document, token), (error: unknown) => error instanceof vscode.CancellationError);
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(shown.length, 2);
        fs.writeFileSync(kept, uncommittedSideFile());
      }
      for (const call of shown) {
        assert.match(String(call[0]), said);
        assert.deepEqual(call.slice(1), ['Save As...']);
      }
      assert.deepEqual(ran.slice(0, 2), [['vscode.openWith', document.uri, 'lifecycle.test'], ['workbench.action.files.saveAs']]);
      assert.equal(identity(uri.fsPath), identity(opened));
      assert.equal(fs.statSync(opened).size, size);
      assert.equal(nameIn(opened), 'value');
      // Save As into a folder of this account's own, with an uncommitted change of another database beside its name.
      // Native reads the file through the folder it was opened from, which no longer has it.
      if (engine === 'native') return;
      const besideIt = fs.readFileSync(kept);
      const copy = vscode.Uri.file(path.join(directory, 'copy.db'));
      await provider.saveCustomDocumentAs(document, copy, token);
      assert.equal(nameIn(copy.fsPath), 'edited again');
      assert.equal(nameIn(opened), 'value');
      assert.deepEqual(fs.readFileSync(kept), besideIt);
    });

    it(`writes a ${engine} document into the folder it was opened from when one only this account can change is at its path, and says where the file is`, { skip: process.platform === 'win32' }, async () => {
      if (engine === 'native') nativeConnections = true;
      else throughFactory = true;
      if (engine === 'paged') desktopFactory().setDesktopTestPagedOpenThresholdBytes(1);
      mock.method(vscode.workspace.fs, 'readFile', async () => new Uint8Array(backup));
      const folder = path.join(directory, 'project');
      fs.mkdirSync(folder);
      const uri = await fixture('project/items.db', 'value');
      const document = await open(uri);
      const said = mock.method(mockVscode.window, 'showInformationMessage', async () => undefined);
      const refused = mock.method(mockVscode.window, 'showErrorMessage', async () => undefined);
      if (engine !== 'native') await document.hostBridge.updateCell('items', 1, 'name', 'edited');
      const moved = newFolderAt(folder, 0o755);
      await document.hostBridge.updateCell('items', 1, 'name', 'edited');
      if (engine !== 'native') {
        await provider.saveCustomDocument(document, token);
        // The other name in the folder at its path still leads to the file as it was.
        assert.equal(nameIn(uri.fsPath), 'value');
      }
      assert.equal(nameIn(path.join(moved, 'items.db')), 'edited');
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(said.mock.callCount(), 1);
      // The mock's l10n.t leaves its placeholders.
      assert.match(String(said.mock.calls[0].arguments[0]), /^'(?:items\.db|\{0\})' is in (.*project-moved|\{1\})\. The path this tab opened no longer leads there; edits and saves go to the file in \1\.$/);
      assert.deepEqual(said.mock.calls[0].arguments.slice(1), ['Open There']);
      assert.equal(refused.mock.callCount(), 0);
    });
  }

  it('opens the file where its folder was moved, from the message that says where it is', { skip: process.platform === 'win32' }, async () => {
    throughFactory = true;
    mock.method(vscode.workspace.fs, 'readFile', async () => new Uint8Array(backup));
    const folder = path.join(directory, 'project');
    fs.mkdirSync(folder);
    const uri = await fixture('project/items.db', 'value');
    const document = await open(uri);
    mock.method(mockVscode.window, 'showInformationMessage', async () => 'Open There');
    const ran = mock.method(mockVscode.commands, 'executeCommand', async () => undefined);
    await document.hostBridge.updateCell('items', 1, 'name', 'edited');
    const moved = newFolderAt(folder, 0o777);
    await provider.saveCustomDocument(document, token);
    for (let turn = 0; turn < 20 && ran.mock.callCount() === 0; turn++) await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(
      ran.mock.calls.map(call => [call.arguments[0], (call.arguments[1] as vscode.Uri).fsPath, call.arguments[2]]),
      [['vscode.openWith', path.join(fs.realpathSync(moved), 'items.db'), 'lifecycle.test']]
    );
  });

  it('reads the view definitions of a WebAssembly document whose folder was moved, from the file there', { skip: process.platform === 'win32' }, async () => {
    throughFactory = true;
    mock.method(vscode.workspace.fs, 'readFile', async () => new Uint8Array(backup));
    const folder = path.join(directory, 'project');
    fs.mkdirSync(folder);
    const file = path.join(folder, 'items.db');
    const db = new DatabaseSync(file);
    db.exec("CREATE TABLE items(id INTEGER PRIMARY KEY, name TEXT); INSERT INTO items VALUES (1, 'value'); CREATE VIEW names AS SELECT name FROM items;");
    db.close();
    const document = await open(vscode.Uri.file(file));
    fs.renameSync(folder, `${folder}-moved`);
    fs.mkdirSync(folder);
    fs.chmodSync(folder, 0o777);
    const definition = await document.databaseOperations.getViewDefinition('names');
    assert.match(JSON.stringify(definition), /SELECT name FROM items/);
    // Control: once the file there has changed, the definition is refused as before.
    const again = new DatabaseSync(path.join(`${folder}-moved`, 'items.db'));
    again.exec("UPDATE items SET name = 'changed elsewhere'");
    again.close();
    await assert.rejects(document.databaseOperations.getViewDefinition('names'));
  });

  for (const engine of ['memory', 'paged'] as const) {
    it(`judges the place a ${engine} document's folder was moved to as it judges any place a save writes to`, { skip: process.platform !== 'darwin' }, async () => {
      throughFactory = true;
      if (engine === 'paged') desktopFactory().setDesktopTestPagedOpenThresholdBytes(1);
      mock.method(vscode.workspace.fs, 'readFile', async () => new Uint8Array(backup));
      mock.method(mockVscode.window, 'showInformationMessage', async () => undefined);
      const folder = path.join(directory, 'project');
      fs.mkdirSync(folder);
      const uri = await fixture('project/items.db', 'value');
      // Every account may write the database, as a save whose lock is taken in this process asks of a file in a
      // folder others can rename in (`assertRenamersMayWrite`), where it goes last.
      fs.chmodSync(uri.fsPath, 0o666);
      const document = await open(uri);
      // Moved into a folder of this account's own, and another folder at its path.
      const own = path.join(directory, 'own');
      fs.mkdirSync(own, { mode: 0o755 });
      fs.renameSync(folder, path.join(own, 'project'));
      fs.mkdirSync(folder);
      fs.chmodSync(folder, 0o777);
      await document.hostBridge.updateCell('items', 1, 'name', 'first');
      helperStarts = 0;
      await provider.saveCustomDocument(document, token);
      assert.equal(nameIn(path.join(own, 'project', 'items.db')), 'first');
      assert.equal(helperStarts, 0);
      // Then into one other accounts can rename in: its copy is made as for any file there.
      const shared = path.join(directory, 'shared');
      fs.mkdirSync(shared);
      fs.chmodSync(shared, 0o777);
      fs.renameSync(path.join(own, 'project'), path.join(shared, 'project'));
      await document.hostBridge.updateCell('items', 1, 'name', 'second');
      await provider.saveCustomDocument(document, token);
      assert.equal(nameIn(path.join(shared, 'project', 'items.db')), 'second');
      assert.ok(helperStarts > 0, 'the copy was not made as for a folder others can rename in');
      assert.deepEqual(fs.readdirSync(folder), []);
    });
  }

  for (const engine of ['memory', 'paged'] as const) {
    it(`writes a ${engine} document by its path, as before, where its name in the folder it was opened from has become a link to another file`, { skip: process.platform === 'win32' || NO_FILE_SYMLINKS }, async () => {
      throughFactory = true;
      if (engine === 'paged') desktopFactory().setDesktopTestPagedOpenThresholdBytes(1);
      mock.method(vscode.workspace.fs, 'readFile', async () => new Uint8Array(backup));
      const said = mock.method(mockVscode.window, 'showInformationMessage', async () => undefined);
      const folder = path.join(directory, 'project');
      fs.mkdirSync(folder);
      const uri = await fixture('project/items.db', 'value');
      const elsewhere = await fixture('elsewhere.db', 'elsewhere');
      const document = await open(uri);
      await document.hostBridge.updateCell('items', 1, 'name', 'edited');
      // A folder of this account's own at its path, with the file under its name,
      const moved = newFolderAt(folder, 0o755);
      // and under its name in the folder it was opened from, a link to another database.
      fs.renameSync(path.join(moved, 'items.db'), path.join(moved, 'items.db.kept'));
      fs.symlinkSync(elsewhere.fsPath, path.join(moved, 'items.db'));
      const elsewhereBytes = fs.readFileSync(elsewhere.fsPath);
      await provider.saveCustomDocument(document, token);
      assert.ok(fs.readFileSync(elsewhere.fsPath).equals(elsewhereBytes), 'the file the link leads to was written');
      assert.equal(fs.readlinkSync(path.join(moved, 'items.db')), elsewhere.fsPath);
      assert.equal(nameIn(uri.fsPath), 'edited');
      assert.equal(said.mock.callCount(), 0);
    });
  }

  it('keeps saving a document opened through a link where the folder of the link is moved and another is at its path', { skip: process.platform === 'win32' || NO_FILE_SYMLINKS }, async () => {
    throughFactory = true;
    mock.method(vscode.workspace.fs, 'readFile', async () => new Uint8Array(backup));
    const said = mock.method(mockVscode.window, 'showInformationMessage', async () => undefined);
    const errors = mock.method(mockVscode.window, 'showErrorMessage', async () => undefined);
    fs.mkdirSync(path.join(directory, 'data'));
    const target = await fixture('data/items.db', 'value');
    const folder = path.join(directory, 'project');
    fs.mkdirSync(folder);
    fs.symlinkSync(target.fsPath, path.join(folder, 'items.db'));
    const document = await open(vscode.Uri.file(path.join(folder, 'items.db')));
    fs.renameSync(folder, `${folder}-moved`);
    fs.mkdirSync(folder);
    fs.chmodSync(folder, 0o777);
    for (const name of ['first', 'second']) {
      await document.hostBridge.updateCell('items', 1, 'name', name);
      await provider.saveCustomDocument(document, token);
      assert.equal(nameIn(target.fsPath), name);
    }
    assert.deepEqual(fs.readdirSync(folder), []);
    assert.equal(errors.mock.callCount(), 0);
    assert.equal(said.mock.callCount(), 1);
  });

  it('fails a save as changed, and writes nowhere, when the folder it follows is no longer where the save found it', { skip: process.platform === 'win32' }, async () => {
    throughFactory = true;
    desktopFactory().setDesktopTestPagedOpenThresholdBytes(1);
    mock.method(vscode.workspace.fs, 'readFile', async () => new Uint8Array(backup));
    mock.method(mockVscode.window, 'showInformationMessage', async () => undefined);
    const folder = path.join(directory, 'project');
    fs.mkdirSync(folder);
    const uri = await fixture('project/items.db', 'value');
    const document = await open(uri);
    await document.hostBridge.updateCell('items', 1, 'name', 'edited');
    const moved = fs.realpathSync(newFolderAt(folder, 0o777));
    const located = path.join(moved, 'items.db');
    // The folder the save found the file in moves on, and
    // one of this account's own, with another name of the file, is at its path.
    const again = `${moved}-again`;
    const realOpen = fs.promises.open;
    mock.method(fs.promises, 'open', async (...args: Parameters<typeof fs.promises.open>) => {
      if (String(args[0]) === located && !fs.existsSync(again)) {
        fs.renameSync(moved, again);
        fs.mkdirSync(moved, { mode: 0o755 });
        fs.linkSync(path.join(again, 'items.db'), located);
      }
      return realOpen(...args);
    });
    await assert.rejects(async () => provider.saveCustomDocument(document, token), /Database save target changed during the save; retry\./);
    assert.ok(fs.existsSync(again), 'the folder did not move during the save');
    assert.deepEqual(fs.readdirSync(moved), ['items.db']);
    assert.equal(nameIn(located), 'value');
    assert.equal(nameIn(uri.fsPath), 'value');
  });

  it('fails a memory save as changed, and writes nowhere, when the folder it follows is no longer where the writer finds its file', { skip: process.platform === 'win32' }, async () => {
    throughFactory = true;
    mock.method(vscode.workspace.fs, 'readFile', async () => new Uint8Array(backup));
    mock.method(mockVscode.window, 'showInformationMessage', async () => undefined);
    const folder = path.join(directory, 'project');
    fs.mkdirSync(folder);
    const uri = await fixture('project/items.db', 'value');
    const document = await open(uri);
    await document.hostBridge.updateCell('items', 1, 'name', 'edited');
    const moved = fs.realpathSync(newFolderAt(folder, 0o777));
    const located = path.join(moved, 'items.db');
    // The folder the save found the file in moves on, and
    // one of this account's own, with another name of the file,
    // is put at its path.
    const again = `${moved}-again`;
    const realpath = fs.promises.realpath;
    mock.method(fs.promises, 'realpath', async (...args: Parameters<typeof fs.promises.realpath>) => {
      if (String(args[0]) === located && !fs.existsSync(again) && /at resolve(Replacement)?Target /.test(new Error().stack ?? '')) {
        fs.renameSync(moved, again);
        fs.mkdirSync(moved, { mode: 0o755 });
        fs.linkSync(path.join(again, 'items.db'), located);
      }
      return realpath(...args);
    });
    await assert.rejects(async () => provider.saveCustomDocument(document, token), /Database save target changed during the save; retry\./);
    assert.ok(fs.existsSync(again), 'the folder did not move during the save');
    assert.deepEqual(fs.readdirSync(moved), ['items.db']);
    assert.equal(nameIn(located), 'value');
    assert.equal(nameIn(uri.fsPath), 'value');
  });

  it('follows a folder moved into a trash folder, and names it in the notice', { skip: process.platform === 'win32' }, async () => {
    throughFactory = true;
    mock.method(vscode.workspace.fs, 'readFile', async () => new Uint8Array(backup));
    const said = mock.method(mockVscode.window, 'showInformationMessage', async () => undefined);
    mock.method(mockVscode.l10n, 't', (key: string, ...args: unknown[]) => key.replace(/\{(\d+)\}/g, (_: string, index: string) => String(args[Number(index)])));
    const folder = path.join(directory, 'project');
    fs.mkdirSync(folder);
    const uri = await fixture('project/items.db', 'value');
    const document = await open(uri);
    await document.hostBridge.updateCell('items', 1, 'name', 'edited');
    // As the Finder moves a folder to the Trash.
    const trash = path.join(directory, '.Trash');
    fs.mkdirSync(trash, { mode: 0o700 });
    fs.renameSync(folder, path.join(trash, 'project'));
    await provider.saveCustomDocument(document, token);
    const trashed = path.join(fs.realpathSync(trash), 'project');
    assert.equal(nameIn(path.join(trashed, 'items.db')), 'edited');
    assert.equal(said.mock.callCount(), 1);
    assert.equal(String(said.mock.calls[0].arguments[0]), `'items.db' is in ${trashed}. The path this tab opened no longer leads there; edits and saves go to the file in ${trashed}.`);
  });

  it('restores a WebAssembly document where its folder was moved, and by its own path once that folder is gone', { skip: process.platform === 'win32' }, async () => {
    throughFactory = true;
    mock.method(vscode.workspace.fs, 'readFile', async () => new Uint8Array(backup));
    mock.method(mockVscode.window, 'showInformationMessage', async () => undefined);
    const folder = path.join(directory, 'project');
    fs.mkdirSync(folder);
    const uri = await fixture('project/items.db', 'value');
    const original = await open(uri);
    await original.hostBridge.updateCell('items', 1, 'name', 'unsaved');
    const moved = newFolderAt(folder, 0o777);
    // Another database under the file's name in the folder at its path.
    fs.rmSync(uri.fsPath);
    await fixture('project/items.db', 'theirs');
    const restored = await open(uri, await backupAndDispose(original));
    assert.equal(await value(restored), 'unsaved');
    await provider.saveCustomDocument(restored, token);
    assert.equal(nameIn(path.join(moved, 'items.db')), 'unsaved');
    assert.equal(nameIn(uri.fsPath), 'theirs');
    // Control: with that folder gone, the restore opens its own path, as any open.
    const context = await backupAndDispose(restored);
    fs.rmSync(moved, { recursive: true });
    const reopened = await open(uri, context);
    assert.equal(await value(reopened), 'theirs');
  });

  it('opens a native file that follows its folder only in that folder', { skip: process.platform === 'win32' }, async () => {
    const folder = path.join(directory, 'project');
    fs.mkdirSync(folder);
    const uri = await fixture('project/items.db', 'value');
    const besideIt = uncommittedSideFile();
    fs.writeFileSync(`${uri.fsPath}-journal`, besideIt);
    const bytes = fs.readFileSync(uri.fsPath);
    const bundle = await createNativeDatabaseConnection(vscode.Uri.file(process.cwd()));
    try {
      await assert.rejects(Promise.resolve(bundle.establishConnection(uri, 'items.db', false, false, undefined, identity(directory))), /moved again while it was being opened/);
      assert.ok(fs.readFileSync(`${uri.fsPath}-journal`).equals(besideIt), 'the file beside its name changed');
      assert.ok(fs.readFileSync(uri.fsPath).equals(bytes), 'the file changed');
    } finally {
      bundle.workerMethods[Symbol.dispose]();
    }
    // Control: in its own folder.
    fs.rmSync(`${uri.fsPath}-journal`);
    const control = await createNativeDatabaseConnection(vscode.Uri.file(process.cwd()));
    try {
      const connection = await control.establishConnection(uri, 'items.db', false, false, undefined, identity(folder));
      assert.equal((await connection.databaseOps.executeQuery(query))[0].rows[0][0], 'value');
    } finally {
      control.workerMethods[Symbol.dispose]();
    }
  });

  it('keeps a native document in the folder it was opened from whatever folder is at its path, and leaves each such folder as it was', { skip: process.platform === 'win32' }, async () => {
    nativeConnections = true;
    const folder = path.join(directory, 'project');
    fs.mkdirSync(folder);
    const uri = await fixture('project/items.db', 'value');
    const document = await open(uri);
    const refused = mock.method(mockVscode.window, 'showErrorMessage', async () => undefined);
    const said = mock.method(mockVscode.window, 'showInformationMessage', async () => undefined);
    const moved = newFolderAt(folder, 0o755);
    await document.hostBridge.updateCell('items', 1, 'name', 'first');
    fs.chmodSync(folder, 0o777);
    await document.hostBridge.updateCell('items', 1, 'name', 'second');
    // A third folder in its place, with a change of another database beside the name of the file there.
    fs.renameSync(folder, `${folder}-second`);
    fs.mkdirSync(folder);
    fs.chmodSync(folder, 0o777);
    fs.linkSync(path.join(moved, 'items.db'), uri.fsPath);
    const besideIt = uncommittedSideFile();
    fs.writeFileSync(`${uri.fsPath}-journal`, besideIt);
    const listing = fs.readdirSync(folder).sort();
    await document.hostBridge.updateCell('items', 1, 'name', 'third');
    assert.equal(await value(document), 'third');
    assert.equal(nameIn(path.join(moved, 'items.db')), 'third');
    assert.deepEqual(fs.readdirSync(folder).sort(), listing);
    assert.ok(fs.readFileSync(`${uri.fsPath}-journal`).equals(besideIt), 'the file beside its name changed');
    // A Save As reads the file there too.
    const copy = path.join(directory, 'copy.db');
    await provider.saveCustomDocumentAs(document, vscode.Uri.file(copy), token);
    assert.equal(nameIn(copy), 'third');
    assert.deepEqual(fs.readdirSync(folder).sort(), listing);
    assert.equal(refused.mock.callCount(), 0);
    await new Promise(resolve => setImmediate(resolve));
    // Said once: the file stayed where it was found first.
    assert.equal(said.mock.callCount(), 1);
  });

  for (const engine of ['memory', 'paged', 'native'] as const) {
    it(`writes a ${engine} document as before into the folder at its own folder's path on a volume that keeps no permissions, where the folder it was opened from no longer has its file`, { skip: process.platform !== 'darwin' }, async () => {
      if (engine === 'native') nativeConnections = true;
      else throughFactory = true;
      if (engine === 'paged') desktopFactory().setDesktopTestPagedOpenThresholdBytes(1);
      mock.method(vscode.workspace.fs, 'readFile', async () => new Uint8Array(backup));
      const folder = path.join(directory, 'project');
      fs.mkdirSync(folder);
      const uri = await fixture('project/items.db', 'value');
      const document = await open(uri);
      // Modelled: the system says the folder is on an exFAT volume.
      volumeKind = 'exfat';
      const moved = newFolderAt(folder, 0o777);
      // Where the folder it was opened from no longer has its file. Native
      // writes to the file it holds open; SQLite refuses a write to one
      // renamed while it is open, so there it keeps its name and is followed.
      if (engine !== 'native') renamedIn(moved);
      await document.hostBridge.updateCell('items', 1, 'name', 'edited');
      if (engine !== 'native') await provider.saveCustomDocument(document, token);
      assert.equal(nameIn(uri.fsPath), 'edited');
      if (engine !== 'native') assert.ok(kindQuestions > 0);
    });
  }

  for (const engine of ['memory', 'paged'] as const) {
    it(`writes a ${engine} document into its file where nothing here reads the file's entries, which it keeps, and reads the file it wrote after each save (Linux)`, { skip: process.platform !== 'linux' ? 'Linux hosts' : NO_REAL_ENTRIES }, async (t) => {
      throughFactory = true;
      if (engine === 'paged') desktopFactory().setDesktopTestPagedOpenThresholdBytes(1);
      mock.method(vscode.workspace.fs, 'readFile', async () => new Uint8Array(backup));
      const uri = await fixture('items.db', 'value');
      // Its group may not use it; one other account may. The mode's group bits are the entries' mask.
      fs.chmodSync(uri.fsPath, 0o660);
      execFileSync('/usr/bin/setfacl', ['-m', `g::---,u:${OTHER_ACCOUNT}:rw-`, uri.fsPath]);
      const entries = allEntries(uri.fsPath);
      const id = fs.statSync(uri.fsPath, { bigint: true }).ino;
      nothingReadsEntries(t);
      const document = await open(uri);
      assert.equal(document.isPagedWritableMode, engine === 'paged');
      for (const name of ['first', 'second']) {
        await document.hostBridge.updateCell('items', 1, 'name', name);
        await provider.saveCustomDocument(document, token);
        assert.equal(nameIn(uri.fsPath), name);
        assert.equal(await value(document), name);
      }
      assert.equal(fs.statSync(uri.fsPath, { bigint: true }).ino, id);
      assert.deepEqual(allEntries(uri.fsPath), entries);
      assert.deepEqual(fs.readdirSync(directory).filter(name => name.startsWith('items.db')), ['items.db']);
    });
  }

  for (const engine of ['memory', 'paged', 'native'] as const) {
    it(`reopens a ${engine} document in the folder it was opened from when one other accounts can change is at its path, and reads nothing from that one`, { skip: process.platform === 'win32' }, async () => {
      if (engine === 'native') nativeConnections = true;
      else throughFactory = true;
      if (engine === 'paged') desktopFactory().setDesktopTestPagedOpenThresholdBytes(1);
      mock.method(vscode.workspace.fs, 'readFile', async () => new Uint8Array(backup));
      const folder = path.join(directory, 'project');
      fs.mkdirSync(folder);
      const uri = await fixture('project/items.db', 'value');
      const document = await open(uri);
      const refused = mock.method(mockVscode.window, 'showErrorMessage', async () => undefined);
      const said = mock.method(mockVscode.window, 'showInformationMessage', async () => undefined);
      const moved = newFolderAt(folder, 0o777);
      // An uncommitted change of another database, beside the name of the file there.
      const besideIt = uncommittedSideFile();
      fs.writeFileSync(`${uri.fsPath}-journal`, besideIt);
      const listing = fs.readdirSync(folder).sort();
      const bytes = fs.readFileSync(path.join(moved, 'items.db'));
      const generation = document.connectionGeneration;
      await document.reloadFromDisk();
      assert.equal(await value(document), 'value');
      assert.ok(fs.readFileSync(path.join(moved, 'items.db')).equals(bytes), 'the file was changed');
      assert.ok(fs.readFileSync(`${uri.fsPath}-journal`).equals(besideIt), 'the file beside its name changed');
      assert.deepEqual(fs.readdirSync(folder).sort(), listing);
      assert.notEqual(document.connectionGeneration, generation);
      // Edits after it go to the file there.
      await document.hostBridge.updateCell('items', 1, 'name', 'edited after the reload');
      if (engine !== 'native') await provider.saveCustomDocument(document, token);
      assert.equal(nameIn(path.join(moved, 'items.db')), 'edited after the reload');
      assert.ok(fs.readFileSync(`${uri.fsPath}-journal`).equals(besideIt), 'the file beside its name changed');
      assert.deepEqual(fs.readdirSync(folder).sort(), listing);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(refused.mock.callCount(), 0);
      assert.equal(said.mock.callCount(), 1);
      // Control: a folder of this account's own in its place, where the folder it was opened from no longer has the file, is reopened by its path and recorded.
      mock.method(mockVscode.window, 'showWarningMessage', async (_message: string, _options: unknown, accept: unknown) => accept);
      const opened = renamedIn(moved);
      fs.rmSync(folder, { recursive: true });
      fs.mkdirSync(folder, { mode: 0o755 });
      fs.linkSync(opened, uri.fsPath);
      await document.reloadFromDisk();
      await document.hostBridge.updateCell('items', 1, 'name', 'edited in its own folder');
      if (engine !== 'native') await provider.saveCustomDocument(document, token);
      assert.equal(nameIn(uri.fsPath), 'edited in its own folder');
    });
  }

  it('says once, for the folder, what several documents are refused whose folder\'s path leads to one other accounts can change', { skip: process.platform === 'win32' }, async () => {
    throughFactory = true;
    mock.method(vscode.workspace.fs, 'readFile', async () => new Uint8Array(backup));
    const folder = path.join(directory, 'project');
    fs.mkdirSync(folder);
    const first = await open(await fixture('project/a.db', 'value'));
    const second = await open(await fixture('project/b.db', 'value'));
    const answer = createDeferred<string | undefined>();
    const shown = mock.method(mockVscode.window, 'showErrorMessage', () => answer.promise);
    await first.hostBridge.updateCell('items', 1, 'name', 'edited');
    await second.hostBridge.updateCell('items', 1, 'name', 'edited');
    const moved = `${folder}-moved`;
    fs.renameSync(folder, moved);
    fs.mkdirSync(folder);
    fs.chmodSync(folder, 0o777);
    // The folder they were opened from no longer has their files.
    for (const name of ['a.db', 'b.db']) fs.linkSync(renamedIn(moved, name), path.join(folder, name));
    for (const document of [first, second, first]) {
      await assert.rejects(async () => provider.saveCustomDocument(document, token), (error: unknown) => error instanceof vscode.CancellationError);
    }
    assert.equal(shown.mock.callCount(), 1);
    answer.resolve(undefined);
    await new Promise(resolve => setImmediate(resolve));
    // Once it is closed, a save VS Code asks for says it again after a while, for either.
    await assert.rejects(async () => provider.saveCustomDocument(second, token), (error: unknown) => error instanceof vscode.CancellationError);
    assert.equal(shown.mock.callCount(), 1);
    quiet().ms = 0;
    await assert.rejects(async () => provider.saveCustomDocument(second, token), (error: unknown) => error instanceof vscode.CancellationError);
    assert.equal(shown.mock.callCount(), 2);
    assert.match(String(shown.mock.calls[1].arguments[0]), /^The folder of 'b\.db' was replaced/);
  });

  for (const engine of ['paged', 'native'] as const) {
    it(`does not offer Save As for a ${engine} document whose file is neither in the folder now at its folder's path nor in the one it was opened from`, { skip: process.platform === 'win32' }, async () => {
      if (engine === 'native') nativeConnections = true;
      else throughFactory = true;
      if (engine === 'paged') desktopFactory().setDesktopTestPagedOpenThresholdBytes(1);
      mock.method(vscode.workspace.fs, 'readFile', async () => new Uint8Array(backup));
      const folder = path.join(directory, 'project');
      fs.mkdirSync(folder);
      const uri = await fixture('project/items.db', 'value');
      const document = await open(uri);
      const shown = mock.method(mockVscode.window, 'showErrorMessage', async () => undefined);
      if (engine === 'paged') await document.hostBridge.updateCell('items', 1, 'name', 'edited');
      fs.renameSync(folder, `${folder}-moved`);
      fs.mkdirSync(folder);
      fs.chmodSync(folder, 0o777);
      // Nor in the folder it was opened from.
      renamedIn(`${folder}-moved`);
      if (engine === 'native') await assert.rejects(document.hostBridge.updateCell('items', 1, 'name', 'edited'));
      else await assert.rejects(async () => provider.saveCustomDocument(document, token));
      await assert.rejects(document.reloadFromDisk(), (error: unknown) => error instanceof vscode.CancellationError);
      await new Promise(resolve => setImmediate(resolve));
      const said = shown.mock.calls.at(-1)!.arguments;
      // The mock's l10n.t leaves its placeholders.
      assert.match(String(said[0]), /^The folder of '(?:items\.db|\{0\})' was replaced since it was opened, by one other accounts can change, and the database's file is no longer in it\. Nothing is opened from that folder again: open the file from where it is now\.$/);
      assert.deepEqual(said.slice(1), []);
    });
  }

  it('says again, within its quiet time, that a save is refused when its path leads to another folder than the one refused', { skip: process.platform === 'win32' }, async () => {
    throughFactory = true;
    mock.method(vscode.workspace.fs, 'readFile', async () => new Uint8Array(backup));
    const folder = path.join(directory, 'project');
    fs.mkdirSync(folder);
    const uri = await fixture('project/items.db', 'value');
    const document = await open(uri);
    const shown = mock.method(mockVscode.window, 'showErrorMessage', async () => undefined);
    const status = mock.method(mockVscode.window, 'setStatusBarMessage', () => ({ dispose: () => undefined }));
    await document.hostBridge.updateCell('items', 1, 'name', 'edited');
    // Where the folder it was opened from no longer has its file.
    const opened = renamedIn(newFolderAt(folder, 0o777));
    const refusedSave = async () => {
      await assert.rejects(async () => provider.saveCustomDocument(document, token), (error: unknown) => error instanceof vscode.CancellationError);
      await new Promise(resolve => setImmediate(resolve));
    };
    await refusedSave();
    // The first refusal is said in a notification.
    assert.equal(shown.mock.callCount(), 1);
    assert.equal(status.mock.callCount(), 0);
    await refusedSave();
    // Within the quiet time, in the status bar.
    assert.equal(shown.mock.callCount(), 1);
    assert.deepEqual(status.mock.calls.map(call => call.arguments), [["Not saved: the database's folder was replaced. Use Save As.", 8000]]);
    // A Reload asked for says it within the quiet time.
    await assert.rejects(document.reloadFromDisk(), (error: unknown) => error instanceof vscode.CancellationError);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(shown.mock.callCount(), 2);
    // Another folder others can change in its place. The one there is moved
    // aside, not removed: ext4 gives a folder made right after a removal the
    // number of the one removed, and the path would lead to the folder refused before.
    fs.renameSync(folder, `${folder}-before`);
    fs.mkdirSync(folder);
    fs.chmodSync(folder, 0o777);
    fs.linkSync(opened, uri.fsPath);
    await refusedSave();
    assert.equal(shown.mock.callCount(), 3);
    assert.equal(status.mock.callCount(), 1);
    await refusedSave();
    assert.equal(shown.mock.callCount(), 3);
    assert.equal(status.mock.callCount(), 2);
  });

  it('keeps a refused save quiet in its state while another document of the folder is refused in another', { skip: process.platform === 'win32' }, async () => {
    throughFactory = true;
    mock.method(vscode.workspace.fs, 'readFile', async () => new Uint8Array(backup));
    const folder = path.join(directory, 'project');
    fs.mkdirSync(folder);
    const memory = await open(await fixture('project/a.db', 'value'));
    desktopFactory().setDesktopTestPagedOpenThresholdBytes(1);
    const paged = await open(await fixture('project/b.db', 'value'));
    const shown = mock.method(mockVscode.window, 'showErrorMessage', async () => undefined);
    await memory.hostBridge.updateCell('items', 1, 'name', 'edited');
    fs.renameSync(folder, `${folder}-moved`);
    fs.mkdirSync(folder);
    fs.chmodSync(folder, 0o777);
    // Only the file held in memory is in the new folder, and neither is in the folder they were opened from.
    fs.linkSync(renamedIn(`${folder}-moved`, 'a.db'), path.join(folder, 'a.db'));
    renamedIn(`${folder}-moved`, 'b.db');
    const refusedSave = async () => {
      await assert.rejects(async () => provider.saveCustomDocument(memory, token), (error: unknown) => error instanceof vscode.CancellationError);
      await new Promise(resolve => setImmediate(resolve));
    };
    await refusedSave();
    // The paged document's file is not in the new folder: no Save As for it.
    await assert.rejects(paged.reloadFromDisk(), (error: unknown) => error instanceof vscode.CancellationError);
    await new Promise(resolve => setImmediate(resolve));
    await refusedSave();
    assert.deepEqual(shown.mock.calls.map(call => call.arguments.slice(1)), [['Save As...'], []]);
  });

  it('starts the quiet time of a refused save when its message closes', { skip: process.platform === 'win32' }, async () => {
    throughFactory = true;
    mock.method(vscode.workspace.fs, 'readFile', async () => new Uint8Array(backup));
    const folder = path.join(directory, 'project');
    fs.mkdirSync(folder);
    const document = await open(await fixture('project/items.db', 'value'));
    let clock = 0;
    quiet().now = () => clock;
    let close = (): void => undefined;
    const shown = mock.method(mockVscode.window, 'showErrorMessage', () => new Promise<undefined>(resolve => { close = () => resolve(undefined); }));
    await document.hostBridge.updateCell('items', 1, 'name', 'edited');
    renamedIn(newFolderAt(folder, 0o777));
    const refusedSave = async () => {
      await assert.rejects(async () => provider.saveCustomDocument(document, token), (error: unknown) => error instanceof vscode.CancellationError);
      await new Promise(resolve => setImmediate(resolve));
    };
    await refusedSave();
    assert.equal(shown.mock.callCount(), 1);
    // Left open past the quiet time, then closed.
    clock = quiet().ms + 1;
    close();
    await new Promise(resolve => setImmediate(resolve));
    await refusedSave();
    assert.equal(shown.mock.callCount(), 1);
    // A quiet time after it closed, it is said again.
    clock += quiet().ms;
    await refusedSave();
    assert.equal(shown.mock.callCount(), 2);
  });

  it('starts no Save As from the message once its document is closed', { skip: process.platform === 'win32' }, async () => {
    throughFactory = true;
    mock.method(vscode.workspace.fs, 'readFile', async () => new Uint8Array(backup));
    const folder = path.join(directory, 'project');
    fs.mkdirSync(folder);
    const uri = await fixture('project/items.db', 'value');
    const document = await open(uri);
    const answer = createDeferred<string | undefined>();
    mock.method(mockVscode.window, 'showErrorMessage', () => answer.promise);
    const ran = mock.method(mockVscode.commands, 'executeCommand', async () => undefined);
    await document.hostBridge.updateCell('items', 1, 'name', 'edited');
    renamedIn(newFolderAt(folder, 0o777));
    await assert.rejects(async () => provider.saveCustomDocument(document, token), (error: unknown) => error instanceof vscode.CancellationError);
    await document.dispose(); documents.delete(document);
    answer.resolve('Save As...');
    for (let turn = 0; turn < 20; turn++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(ran.mock.callCount(), 0);
  });

  it('says, for a File Revert that would reopen the file, that the folder now at its folder\'s path is not read from, where the folder it was opened from no longer has its file', { skip: process.platform === 'win32' }, async () => {
    throughFactory = true;
    mock.method(vscode.workspace.fs, 'readFile', async () => new Uint8Array(backup));
    const folder = path.join(directory, 'project');
    fs.mkdirSync(folder);
    const uri = await fixture('project/items.db', 'value');
    const document = await open(uri);
    const shown = mock.method(mockVscode.window, 'showErrorMessage', async () => undefined);
    // A change File Revert undoes by reading the file again.
    await document.hostBridge.setPragma('journal_mode', 'off');
    assert.equal(events.length, 1);
    renamedIn(newFolderAt(folder, 0o777));
    const generation = document.connectionGeneration;
    await assert.rejects(async () => provider.revertCustomDocument(document, token), (error: unknown) => error instanceof vscode.CancellationError);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(shown.mock.callCount(), 1);
    assert.match(String(shown.mock.calls[0].arguments[0]), /^The folder of 'items\.db' was replaced since it was opened/);
    assert.equal(document.connectionGeneration, generation);
  });


it('refuses a native Save As that cannot read the file through the folder it was opened from, and makes it from the name while the folder is its own', { skip: process.platform !== 'darwin' }, async () => {
    nativeConnections = true;
    const folder = path.join(directory, 'project');
    fs.mkdirSync(folder);
    const uri = await fixture('project/items.db', 'value');
    const document = await open(uri);
    mock.method(mockVscode.window, 'showErrorMessage', async () => undefined);
    // Control: the folder it was opened from is in place.
    const first = path.join(directory, 'first.db');
    await provider.saveCustomDocumentAs(document, vscode.Uri.file(first), token);
    assert.equal(nameIn(first), 'value');
    const moved = newFolderAt(folder, 0o777);
    // The file has another name in the folder it was opened from.
    fs.renameSync(path.join(moved, 'items.db'), path.join(moved, 'renamed.db'));
    const copy = path.join(directory, 'copy.db');
    await assert.rejects(async () => provider.saveCustomDocumentAs(document, vscode.Uri.file(copy), token), /could not be read from the folder it was opened from/);
    assert.equal(fs.existsSync(copy), false);
  });


  it('records where the database was read when a refused open is retried', async () => {
    openByPath = 'memory';
    refuseNextOpen = true;
    const uri = await fixture('refused.db', 'value');
    const document = await open(uri);
    assert.equal(document.isConnected, false);
    assert.equal(document.openedFrom, undefined);
    await document.reloadFromDisk();
    assert.deepEqual(document.openedFrom, { file: identity(uri.fsPath), folder: identity(directory) });
  });

  it('reports the file the worker read, in memory and paged', async () => {
    const uri = await fixture('reported.db', 'value');
    for (const paged of [false, true]) {
      const endpoint = createWorkerEndpoint();
      try {
        const result = await endpoint.initializeDatabase('reported.db', {
          content: null, filePath: uri.fsPath, maxSize: 0, readOnlyMode: false,
          ...(paged ? { allowPagedFallback: true, pagedOpenThresholdBytes: 1 } : {})
        });
        assert.equal(result.storage, paged ? 'paged' : 'memory');
        assert.equal(result.file, identity(uri.fsPath));
      } finally {
        endpoint.dispose();
      }
    }
  });

  it('exports and saves into the folder of an open database after the folder is renamed by case', async t => {
    if (!caseInsensitiveVolume()) return t.skip('the volume tells letter case apart');
    openByPath = 'memory';
    fs.mkdirSync(path.join(directory, 'Project', 'db'), { recursive: true });
    const document = await open(await fixture('Project/db/items.db', 'value'));
    const folder = path.join(directory, 'Project', 'db');
    const { writeQueryResultFile } = exporter();
    // A parent folder, then the database's own folder, renamed by letter case only.
    fs.renameSync(path.join(directory, 'Project'), path.join(directory, 'PROJECT'));
    await writeQueryResultFile(vscode.Uri.file(path.join(folder, 'parent.csv')), 'parent');
    fs.renameSync(path.join(directory, 'PROJECT', 'db'), path.join(directory, 'PROJECT', 'DB'));
    await writeQueryResultFile(vscode.Uri.file(path.join(folder, 'folder.csv')), 'folder');
    await provider.saveCustomDocumentAs(document, vscode.Uri.file(path.join(folder, 'copy.db')), token);
    assert.deepEqual(
      fs.readdirSync(path.join(directory, 'PROJECT', 'DB')).sort(),
      ['copy.db', 'folder.csv', 'items.db', 'parent.csv']
    );
    assert.equal(fs.readFileSync(path.join(folder, 'folder.csv'), 'utf8'), 'folder');
  });

  it('refuses exports into the folder of an open database once it leads elsewhere, also where it led elsewhere when the file was read', { skip: NO_FILE_SYMLINKS }, async () => {
    openByPath = 'memory';
    const real = path.join(directory, 'real'), other = path.join(directory, 'other'), link = path.join(directory, 'db');
    fs.mkdirSync(real); fs.mkdirSync(other); othersMayAdd(other);
    await fixture('real/items.db', 'value');
    fs.writeFileSync(path.join(other, 'kept.txt'), 'original');
    fs.symlinkSync(other, link, 'junction');
    beforeRead = () => retarget(link, real);
    await open(vscode.Uri.file(path.join(link, 'items.db')));
    beforeRead = undefined;
    const { writeQueryResultFile } = exporter();
    retarget(link, other);
    for (const name of ['kept.txt', 'new.csv']) {
      await assert.rejects(
        writeQueryResultFile(vscode.Uri.file(path.join(link, name)), 'replacement'), /than when the database was opened/
      );
    }
    assert.deepEqual(fs.readdirSync(other), ['kept.txt']);
    assert.equal(fs.readFileSync(path.join(other, 'kept.txt'), 'utf8'), 'original');
    // Control: the folder the file was read from.
    retarget(link, real);
    await writeQueryResultFile(vscode.Uri.file(path.join(link, 'read.csv')), 'read');
    assert.equal(fs.readFileSync(path.join(real, 'read.csv'), 'utf8'), 'read');
    // Control: another folder only this account can change.
    if (process.platform !== 'win32') {
      fs.chmodSync(other, 0o755);
      retarget(link, other);
      await writeQueryResultFile(vscode.Uri.file(path.join(link, 'new.csv')), 'new');
      assert.equal(fs.readFileSync(path.join(other, 'new.csv'), 'utf8'), 'new');
    }
    // Control: a folder no open database's path leads to.
    await writeQueryResultFile(vscode.Uri.file(path.join(directory, 'unrelated.csv')), 'unrelated');
    assert.equal(fs.readFileSync(path.join(directory, 'unrelated.csv'), 'utf8'), 'unrelated');
  });

  it('refuses exports into the folder of an open database once it leads elsewhere, whatever the letter case of the chosen folder', { skip: NO_FILE_SYMLINKS }, async t => {
    if (!caseInsensitiveVolume()) return t.skip('the volume tells letter case apart');
    openByPath = 'memory';
    const real = path.join(directory, 'real'), other = path.join(directory, 'other'), link = path.join(directory, 'db');
    fs.mkdirSync(real); fs.mkdirSync(other); othersMayAdd(other);
    await fixture('real/items.db', 'value');
    fs.writeFileSync(path.join(other, 'kept.txt'), 'original');
    fs.symlinkSync(real, link, 'junction');
    await open(vscode.Uri.file(path.join(link, 'items.db')));
    const { writeQueryResultFile } = exporter();
    // Control: before the folder leads elsewhere, either spelling writes beside the database.
    await writeQueryResultFile(vscode.Uri.file(path.join(directory, 'DB', 'read.csv')), 'read');
    assert.equal(fs.readFileSync(path.join(real, 'read.csv'), 'utf8'), 'read');
    retarget(link, other);
    for (const folder of [link, path.join(directory, 'DB'), path.join(directory, 'Db')]) {
      await assert.rejects(
        writeQueryResultFile(vscode.Uri.file(path.join(folder, 'kept.txt')), 'replacement'), /than when the database was opened/
      );
    }
    assert.equal(fs.readFileSync(path.join(other, 'kept.txt'), 'utf8'), 'original');
  });

  it('refuses exports into the folder of an open database whose folder was not found holding its file, while its path leads to another file', { skip: NO_FILE_SYMLINKS }, async () => {
    openByPath = 'memory';
    const real = path.join(directory, 'real'), other = path.join(directory, 'other'), link = path.join(directory, 'db');
    fs.mkdirSync(real); fs.mkdirSync(other); othersMayAdd(other);
    await fixture('real/items.db', 'value');
    fs.writeFileSync(path.join(other, 'kept.txt'), 'original');
    fs.symlinkSync(path.join(directory, 'missing'), link, 'junction');
    beforeRead = () => retarget(link, real);
    afterRead = () => retarget(link, other);
    await open(vscode.Uri.file(path.join(link, 'items.db')));
    beforeRead = undefined; afterRead = undefined;
    const { writeQueryResultFile } = exporter();
    for (const name of ['kept.txt', 'new.csv']) {
      await assert.rejects(
        writeQueryResultFile(vscode.Uri.file(path.join(link, name)), 'replacement'), /than when the database was opened/
      );
    }
    assert.deepEqual(fs.readdirSync(other), ['kept.txt']);
    assert.equal(fs.readFileSync(path.join(other, 'kept.txt'), 'utf8'), 'original');
    // Control: once the path leads to the file that was read again, exports beside it work.
    retarget(link, real);
    await writeQueryResultFile(vscode.Uri.file(path.join(link, 'new.csv')), 'new');
    assert.equal(fs.readFileSync(path.join(real, 'new.csv'), 'utf8'), 'new');
  });

  it('refuses exports into the folder of an open database when its folder path and the resolved destination disagree', { skip: NO_FILE_SYMLINKS }, async () => {
    openByPath = 'memory';
    const real = path.join(directory, 'real'), other = path.join(directory, 'other'), link = path.join(directory, 'db');
    fs.mkdirSync(real); fs.mkdirSync(other); othersMayAdd(other);
    await fixture('real/items.db', 'value');
    fs.writeFileSync(path.join(other, 'kept.txt'), 'original');
    fs.symlinkSync(real, link, 'junction');
    await open(vscode.Uri.file(path.join(link, 'items.db')));
    // The folder path leads back to the folder the file was read from once the destination is resolved.
    const realpath = fs.promises.realpath;
    let armed = false;
    mock.method(fs.promises, 'realpath', async (...args: Parameters<typeof fs.promises.realpath>) => {
      const result = await realpath(...args);
      if (armed && String(args[0]) === link) { armed = false; retarget(link, real); }
      return result;
    });
    const { writeQueryResultFile } = exporter();
    for (const name of ['kept.txt', 'new.csv']) {
      retarget(link, other);
      armed = true;
      await assert.rejects(
        writeQueryResultFile(vscode.Uri.file(path.join(link, name)), 'replacement'), /than when the database was opened/
      );
    }
    assert.deepEqual(fs.readdirSync(other), ['kept.txt']);
    assert.equal(fs.readFileSync(path.join(other, 'kept.txt'), 'utf8'), 'original');
  });

  /**
   * The edit limit of the tests whose edit has a step before the slow one that must end within it (a
   * column drop, a one-cell edit). Those steps take some tens of milliseconds; the limit leaves room
   * for the pauses of several hundred milliseconds a loaded machine adds to them.
   */
  const EDIT_LIMIT_MS = 800;

  /**
   * The bytes per row of slowIndex for those tests, for each engine: the slow step then takes three
   * times EDIT_LIMIT_MS at least, on an idle machine, so that it outlasts the limit however fast the
   * machine is.
   */
  const PAST_EDIT_LIMIT_BYTES = { wasm: 2_000_000, native: 2_750_000 } as const;

  /** The folder each size of slowIndex's table is built in once a run, removed after the run. */
  let slowTables: string | undefined;
  /** Each size built so far: its file there and the columns it holds. */
  const slowTablesBuilt = new Map<number, { file: string; columns: string }>();
  after(() => {
    if (slowTables) fs.rmSync(slowTables, { recursive: true, force: true });
  });

  /**
   * A table whose expression index costs about a millisecond a row to build,
   * so that putting back a dropped column outlasts a short edit limit. Each
   * size is built once a run, and each test gets a new file of its own with
   * its bytes. The index is built from the values the expression has, and
   * its text then put into the schema: computing it here would take seconds.
   */
  function slowIndex(file: string, bytesPerRow = 1_000_000): string {
    let built = slowTablesBuilt.get(bytesPerRow);
    if (!built) {
      slowTables ??= fs.mkdtempSync(path.resolve('.tmp/unit-database-lifecycle/slow-'));
      const at = path.join(slowTables, `${bytesPerRow}.db`);
      // Defensive mode, on by default in later Node releases, refuses the edit of sqlite_schema below.
      const db = new DatabaseSync(at, { defensive: false });
      db.exec(`CREATE TABLE slow(id INTEGER PRIMARY KEY, n INTEGER, c INTEGER);
        WITH RECURSIVE s(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM s WHERE i < 1200) INSERT INTO slow(n, c) SELECT i, i * 7 FROM s;
        CREATE INDEX slow_cost ON slow(2 * (${bytesPerRow} + n));
        PRAGMA writable_schema = ON;
        UPDATE sqlite_schema SET sql = 'CREATE INDEX slow_cost ON slow(length(hex(zeroblob(${bytesPerRow} + n))))' WHERE name = 'slow_cost';
        PRAGMA writable_schema = RESET;`);
      const columns = (db.prepare("SELECT group_concat(id || ':' || c, ',') AS v FROM slow").get() as { v: string }).v;
      db.close();
      built = { file: at, columns };
      slowTablesBuilt.set(bytesPerRow, built);
    }
    fs.writeFileSync(file, fs.readFileSync(built.file), { flag: 'wx' });
    return built.columns;
  }

  async function columnsShown(document: Document): Promise<unknown> {
    return (await document.databaseOperations.executeQuery("SELECT group_concat(id || ':' || c, ',') FROM slow"))[0].rows[0][0];
  }

  const EVERY_SLOW_ROW = Array.from({ length: 1200 }, (_, index) => index + 1);

  /**
   * The table of slowIndex for a delete of every row. The WebAssembly engine
   * runs a DELETE it makes under queryTimeout, which cannot be set below a
   * second, so its rows cost twice as much and queryTimeout is that second.
   */
  function slowDelete(engine: 'wasm' | 'native', file: string, nativeBytesPerRow?: number): string {
    if (engine === 'native') return slowIndex(file, nativeBytesPerRow);
    mock.method(vscode.workspace, 'getConfiguration', () => ({
      get: (_name: string, fallback: unknown) => fallback,
      inspect: (name: string) => (name === 'queryTimeout' ? { globalValue: 1000 } : undefined)
    }) as unknown as vscode.WorkspaceConfiguration);
    return slowIndex(file, 2_000_000);
  }

  /**
   * Runs the WebAssembly engine in a worker thread of its own, as the extension
   * does: a Cancel reaches it as a flag that thread reads while it steps.
   */
  function useBuiltWorker(): void {
    workerOfItsOwn = true;
    const built = path.resolve(__dirname, '../../out/worker.cjs');
    assert.ok(fs.existsSync(built), 'Run node scripts/build.mjs: this test runs the built worker');
    for (const source of ['../../src/core/sqlite-db.ts', '../../src/core/engine/wasm/WasmDatabaseEngine.ts', '../../src/databaseWorker.ts']) {
      assert.ok(fs.statSync(built).mtimeMs >= fs.statSync(path.resolve(__dirname, source)).mtimeMs, `out/worker.cjs is older than ${source}; run node scripts/build.mjs`);
    }
    // The worker is given the WebAssembly build the extension ships.
    mock.method(vscode.workspace.fs, 'readFile', async (uri: vscode.Uri) => (
      uri.fsPath.endsWith('sqlite3.wasm') ? new Uint8Array(fs.readFileSync(uri.fsPath)) : new Uint8Array(backup)
    ));
  }

  /** Each native engine process the tests start. */
  function nativeWorkers(): Array<{ writeTimeoutMs: number }> {
    const { NativeWorkerProcess } = require('../../src/nativeWorker') as typeof import('../../src/nativeWorker');
    const started: Array<{ writeTimeoutMs: number }> = [];
    const start = NativeWorkerProcess.prototype.start;
    mock.method(NativeWorkerProcess.prototype, 'start', function (this: InstanceType<typeof NativeWorkerProcess>, ...args: unknown[]) {
      started.push(this);
      return (start as (...given: unknown[]) => Promise<void>).apply(this, args);
    });
    return started;
  }

  /** Answers each question about running an edit again with the next of `answers`, and records it. */
  function answerRunAgain(answers: boolean[]): string[] {
    const asked: string[] = [];
    mock.method(mockVscode.window, 'showWarningMessage', async (message: string, options: { modal?: boolean; detail?: string }, ...items: unknown[]) => {
      asked.push(`${message} | ${options?.detail} | modal ${options?.modal}`);
      return answers.shift() ? items[0] : undefined;
    });
    return asked;
  }

  /** Runs each progress notification's task, and presses the first one's Cancel after `cancelAfterMs` when given. */
  function progressShown(cancelAfterMs?: number): string[] {
    const titles: string[] = [];
    mock.method(mockVscode.window, 'withProgress', async (options: { title?: string; cancellable?: boolean }, task: (progress: unknown, token: unknown) => Promise<unknown>) => {
      titles.push(`${options.title} | cancellable ${options.cancellable}`);
      const listeners: Array<() => void> = [];
      const token = {
        isCancellationRequested: false,
        onCancellationRequested: (listener: () => void) => { listeners.push(listener); return { dispose() {} }; }
      };
      const timer = cancelAfterMs === undefined || titles.length > 1 ? undefined : setTimeout(() => {
        token.isCancellationRequested = true;
        for (const listener of listeners) listener();
      }, cancelAfterMs);
      try {
        return await task({ report() {} }, token);
      } finally {
        clearTimeout(timer);
      }
    });
    return titles;
  }

  /**
   * Gives the native engine 30 seconds past each request's limit to answer, in
   * place of two. The host ends an engine that does not answer by then, and a
   * commit waits for the disk whatever its limit is: on a busy machine that is
   * past the short limits here by more than two seconds.
   */
  function patientHost(): void {
    const { NativeWorkerProcess } = require('../../src/nativeWorker') as typeof import('../../src/nativeWorker');
    const call = NativeWorkerProcess.prototype.call;
    // Once a test: of two mocks of one method, restoreAll leaves the first in place.
    if ((call as { mock?: unknown }).mock) return;
    mock.method(NativeWorkerProcess.prototype, 'call', function (this: InstanceType<typeof NativeWorkerProcess>, ...[method, args, timeoutMs, signal, workerTimeoutMs]: Parameters<typeof call>) {
      // A read, which commits nothing, keeps its wait: one test is about it.
      if (method.startsWith('query') && workerTimeoutMs !== undefined) return call.call(this, method, args, timeoutMs, signal, workerTimeoutMs);
      const limit = workerTimeoutMs ?? timeoutMs ?? this.writeTimeoutMs;
      return call.call(this, method, args, limit + 30_000, signal, limit);
    });
  }

  /**
   * Opens `file` on `engine` through the editor's own factory, each edit
   * statement limited to `limitMs`; the engine stays the one later opens use.
   * `patient` is false for a test of the host that stops waiting.
   */
  async function openLimited(engine: 'wasm' | 'native', file: string, limitMs: number, patient = true): Promise<Document> {
    if (engine === 'native' && patient) patientHost();
    throughFactory = true;
    desktopFactory().setDesktopTestDatabaseBackend(engine);
    desktopFactory().setDesktopTestEditLimitMs(limitMs);
    try {
      const document = await open(vscode.Uri.file(file));
      assert.equal(await document.databaseOperations.engineKind, engine);
      return document;
    } finally {
      desktopFactory().setDesktopTestEditLimitMs(undefined);
    }
  }

  const RUN_AGAIN_ASKED = /stopped after .+ the time limit for an edit, and changed nothing\. \| Run it again without a time limit\? It can be cancelled while it runs\. \| modal true$/;

  for (const engine of ['wasm', 'native'] as const) {
    timed[engine](`runs an undo the ${engine} engine stopped at the edit limit again without the limit, when the user asks, and keeps the history`, async () => {
      const workers = nativeWorkers();
      const file = path.join(fs.realpathSync.native(directory), 'slow.db');
      const original = slowIndex(file, PAST_EDIT_LIMIT_BYTES[engine]);
      const asked = answerRunAgain([true, true, true]);
      const progress = progressShown();
      const document = await openLimited(engine, file, EDIT_LIMIT_MS);
      await document.hostBridge.deleteColumns('slow', ['c']);
      const drop = events.at(-1)!;
      await drop.undo();
      assert.equal(await columnsShown(document), original);
      assert.equal(asked.length, 1);
      assert.match(asked[0], RUN_AGAIN_ASKED);
      assert.deepEqual(progress.map(title => title.replace(/^.*?, without/, 'without')), ['without a time limit | cancellable true']);
      // The history goes on from there: the drop is redone and undone again.
      await drop.redo();
      await assert.rejects(document.databaseOperations.executeQuery('SELECT c FROM slow'), /no such column/);
      await drop.undo();
      assert.equal(await columnsShown(document), original);
      assert.equal(document.isReadOnlyMode, false);
      if (engine === 'native') assert.equal(workers.length, 1);
    });

    timed[engine](`keeps the edit an undo the ${engine} engine stopped at the edit limit left, and gives it to VS Code again as its next Undo, when the user declines to run it again`, async () => {
      const file = path.join(fs.realpathSync.native(directory), 'slow.db');
      const original = slowIndex(file, PAST_EDIT_LIMIT_BYTES[engine]);
      const asked = answerRunAgain([false, true]);
      const progress = progressShown();
      const document = await openLimited(engine, file, EDIT_LIMIT_MS);
      await document.hostBridge.deleteColumns('slow', ['c']);
      const drop = events.at(-1)!;
      // Resolved, so that VS Code keeps the document's history; it is given
      // the drop again as a new edit, its next Undo.
      await drop.undo();
      assert.equal(asked.length, 1);
      assert.deepEqual(progress, []);
      await assert.rejects(document.databaseOperations.executeQuery('SELECT c FROM slow'), /no such column/);
      await new Promise(resolve => setTimeout(resolve, 0));
      const again = events.at(-1)!;
      assert.notEqual(again, drop);
      await again.undo();
      assert.equal(await columnsShown(document), original);
    });

    timed[engine](`stops an undo the ${engine} engine runs without the edit limit when the user cancels it, and keeps the document and its history`, async () => {
      if (engine === 'wasm') useBuiltWorker();
      const workers = nativeWorkers();
      const file = path.join(fs.realpathSync.native(directory), 'slow.db');
      const original = slowIndex(file, PAST_EDIT_LIMIT_BYTES[engine]);
      answerRunAgain([true, true]);
      // Later than the limit that stopped it, which the undo run again must not have.
      const progress = progressShown(EDIT_LIMIT_MS * 1.5);
      const document = await openLimited(engine, file, EDIT_LIMIT_MS);
      await document.hostBridge.deleteColumns('slow', ['c']);
      const drop = events.at(-1)!;
      const started = Date.now();
      await drop.undo();
      const cancelledAfterMs = Date.now() - started;
      // Nothing of it is left open: a transaction can begin.
      await document.databaseOperations.executeQuery('BEGIN');
      await document.databaseOperations.executeQuery('ROLLBACK');
      await assert.rejects(document.databaseOperations.executeQuery('SELECT c FROM slow'), /no such column/);
      assert.equal(document.isReadOnlyMode, false);
      if (engine === 'native') {
        assert.equal(workers.length, 2, 'the native engine was started again');
        const check = new DatabaseSync(file, { readOnly: true });
        try {
          assert.deepEqual(JSON.parse(JSON.stringify(check.prepare('PRAGMA quick_check').all())), [{ quick_check: 'ok' }]);
        } finally {
          check.close();
        }
      }
      await new Promise(resolve => setTimeout(resolve, 0));
      const again = events.at(-1)!;
      assert.notEqual(again, drop);
      await again.undo();
      assert.equal(await columnsShown(document), original);
      // The native engine was opened again with the usual limit, which this undo keeps.
      assert.equal(progress.length, engine === 'native' ? 1 : 2);
      console.log(`[edit limit] ${engine}: cancelled undo ended ${cancelledAfterMs} ms after it was asked for`);
    });

    timed[engine](`runs a delete the ${engine} engine stopped at the edit limit again without the limit, when the user asks, and records it`, async () => {
      const file = path.join(fs.realpathSync.native(directory), 'slow.db');
      const original = slowDelete(engine, file);
      const asked = answerRunAgain([true, true]);
      const progress = progressShown();
      const document = await openLimited(engine, file, 200);
      const recorded = events.length;
      await document.hostBridge.deleteRows('slow', EVERY_SLOW_ROW);
      assert.equal(await columnsShown(document), null);
      assert.equal(asked.length, 1);
      assert.match(asked[0], RUN_AGAIN_ASKED);
      assert.equal(progress.length, 1);
      assert.equal(events.length, recorded + 1);
      // Its undo puts the rows back.
      await events.at(-1)!.undo();
      assert.equal(await columnsShown(document), original);
    });

    timed[engine](`stops a delete the ${engine} engine runs without the edit limit when the user cancels it, and keeps the rows and the history before it`, async () => {
      if (engine === 'wasm') useBuiltWorker();
      const workers = nativeWorkers();
      const file = path.join(fs.realpathSync.native(directory), 'slow.db');
      const original = slowDelete(engine, file, PAST_EDIT_LIMIT_BYTES.native);
      answerRunAgain([true]);
      // Later than the limit that stopped it, which the delete run again must not have.
      const progress = progressShown(engine === 'wasm' ? 1500 : EDIT_LIMIT_MS * 1.5);
      const document = await openLimited(engine, file, EDIT_LIMIT_MS);
      await document.hostBridge.updateCell('slow', 1, 'c', 70);
      const earlier = events.at(-1)!;
      const edited = await columnsShown(document);
      const recorded = events.length;
      await assert.rejects(document.hostBridge.deleteRows('slow', EVERY_SLOW_ROW), (error: unknown) => error instanceof vscode.CancellationError);
      // Nothing of it is left open: a transaction can begin.
      await document.databaseOperations.executeQuery('BEGIN');
      await document.databaseOperations.executeQuery('ROLLBACK');
      assert.equal(await columnsShown(document), edited);
      assert.equal(events.length, recorded);
      assert.equal(document.isReadOnlyMode, false);
      assert.equal(progress.length, 1);
      if (engine === 'native') assert.equal(workers.length, 2, 'the native engine was started again');
      // The edit before it can still be undone.
      await earlier.undo();
      assert.equal(await columnsShown(document), original);
    });
  }

  /**
   * The native engine's process that a Cancel ends: its `kill` replaced by
   * `standIn`, which is given the process's own.
   */
  function killedThrough(worker: unknown, standIn: (kill: (signal?: NodeJS.Signals | number) => boolean, signal?: NodeJS.Signals | number) => boolean): childProcess.ChildProcess {
    const child = (worker as { process: childProcess.ChildProcess | null }).process;
    assert.ok(child, 'the native engine has a process');
    const kill = child.kill.bind(child);
    child.kill = ((signal?: NodeJS.Signals | number) => standIn(kill, signal)) as typeof child.kill;
    return child;
  }

  const ended = (child: childProcess.ChildProcess): boolean => child.exitCode !== null || child.signalCode !== null;

  timed.native('opens the file again after a Cancel of a native edit only once its process has ended, so that an undo right after it works', async () => {
    const workers = nativeWorkers();
    const file = path.join(fs.realpathSync.native(directory), 'slow.db');
    const original = slowDelete('native', file, PAST_EDIT_LIMIT_BYTES.native);
    answerRunAgain([true]);
    progressShown(EDIT_LIMIT_MS * 1.5);
    const failed = mock.method(mockVscode.window, 'showErrorMessage', async () => undefined);
    const document = await openLimited('native', file, EDIT_LIMIT_MS);
    // Its process ends 300 ms after it is told to.
    const child = killedThrough(workers[0], (kill, signal) => { setTimeout(() => kill(signal), 300); return true; });
    await document.hostBridge.updateCell('slow', 1, 'c', 70);
    const earlier = events.at(-1)!;
    await assert.rejects(document.hostBridge.deleteRows('slow', EVERY_SLOW_ROW), (error: unknown) => error instanceof mockVscode.CancellationError);
    await earlier.undo();
    assert.deepEqual(failed.mock.calls.map(call => call.arguments[0]), []);
    assert.equal(await columnsShown(document), original);
    assert.ok(ended(child));
    assert.equal(workers.length, 2);
  });

  timed.native('ends the process of a native edit with SIGKILL where a Cancel\'s first signal does not end it, and then opens the file again', async () => {
    const workers = nativeWorkers();
    const file = path.join(fs.realpathSync.native(directory), 'slow.db');
    const original = slowDelete('native', file, PAST_EDIT_LIMIT_BYTES.native);
    answerRunAgain([true]);
    progressShown(EDIT_LIMIT_MS * 1.5);
    const failed = mock.method(mockVscode.window, 'showErrorMessage', async () => undefined);
    const document = await openLimited('native', file, EDIT_LIMIT_MS);
    const signals: unknown[] = [];
    // A process that the first signal does not end.
    const child = killedThrough(workers[0], (kill, signal) => {
      signals.push(signal ?? 'SIGTERM');
      return signal === 'SIGKILL' ? kill(signal) : true;
    });
    try {
      await document.hostBridge.updateCell('slow', 1, 'c', 70);
      const earlier = events.at(-1)!;
      await assert.rejects(document.hostBridge.deleteRows('slow', EVERY_SLOW_ROW), (error: unknown) => error instanceof mockVscode.CancellationError);
      await earlier.undo();
      assert.deepEqual(failed.mock.calls.map(call => call.arguments[0]), []);
      assert.equal(await columnsShown(document), original);
      assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);
      assert.equal(child.signalCode, 'SIGKILL');
    } finally {
      if (!ended(child) && child.pid !== undefined) process.kill(child.pid, 'SIGKILL');
    }
  });

  timed.native('ends the process of a native edit at a Cancel beside a write-ahead log that holds nothing yet, so that an edit right after it works and the cancelled delete changes nothing', async () => {
    const workers = nativeWorkers();
    const file = path.join(fs.realpathSync.native(directory), 'slow.db');
    const original = slowDelete('native', file, PAST_EDIT_LIMIT_BYTES.native);
    const wal = new DatabaseSync(file);
    wal.exec('PRAGMA journal_mode = WAL');
    wal.close();
    answerRunAgain([true]);
    progressShown(EDIT_LIMIT_MS * 1.5);
    const failed = mock.method(mockVscode.window, 'showErrorMessage', async () => undefined);
    const document = await openLimited('native', file, EDIT_LIMIT_MS);
    const child = killedThrough(workers[0], (kill, signal) => kill(signal));
    await assert.rejects(document.hostBridge.deleteRows('slow', EVERY_SLOW_ROW), (error: unknown) => error instanceof mockVscode.CancellationError);
    await document.hostBridge.updateCell('slow', 1, 'c', 70);
    assert.deepEqual(failed.mock.calls.map(call => call.arguments[0]), []);
    assert.equal(await columnsShown(document), original.replace(/^1:7,/, '1:70,'));
    assert.ok(ended(child), 'the file was opened again before the process ended');
    assert.equal(workers.length, 2);
  });

  timed.native('opens the file again after a native revert the host stopped waiting for only once the engine\'s process has ended, so that an edit right after it works', { skip: process.platform === 'win32' }, async () => {
    const workers = nativeWorkers();
    const file = path.join(fs.realpathSync.native(directory), 'slow.db');
    slowIndex(file);
    const failed = mock.method(mockVscode.window, 'showErrorMessage', async () => undefined);
    const document = await openLimited('native', file, EDIT_LIMIT_MS, false);
    await document.hostBridge.updateCell('slow', 1, 'c', 70);
    // The engine holds a write transaction and answers nothing more.
    await document.databaseOperations.executeQuery('BEGIN IMMEDIATE');
    // Its process ends 300 ms after it is told to.
    const child = killedThrough(workers[0], (kill, signal) => { setTimeout(() => kill(signal), 300); return true; });
    process.kill(child.pid!, 'SIGSTOP');
    try {
      await document.revert(token);
      await document.hostBridge.updateCell('slow', 2, 'c', 71);
      assert.deepEqual(failed.mock.calls.map(call => call.arguments[0]), []);
      const cells = await document.databaseOperations.executeQuery('SELECT group_concat(c, \',\') FROM (SELECT c FROM slow WHERE rowid <= 2 ORDER BY rowid)');
      assert.equal(cells[0].rows[0][0], '70,71');
      assert.ok(ended(child));
    } finally {
      if (!ended(child)) process.kill(child.pid!, 'SIGKILL');
    }
  });

  /** Puts the database in WAL mode, with no -wal or -shm left beside it. */
  function inWalMode(file: string): void {
    const wal = new DatabaseSync(file);
    wal.exec('PRAGMA journal_mode = WAL');
    wal.close();
    assert.deepEqual(besideFiles(file), []);
  }

  const besideFiles = (file: string): string[] => ['-wal', '-shm'].filter(suffix => fs.existsSync(file + suffix));

  /** Closes the document, and returns once the last native engine's process has ended. */
  async function closedAfter(document: Awaited<ReturnType<typeof openLimited>>, workers: unknown[]): Promise<void> {
    const child = (workers.at(-1) as { process: childProcess.ChildProcess | null }).process;
    const gone = !child || ended(child) ? Promise.resolve() : new Promise<void>(resolve => child.once('exit', () => resolve()));
    await document.dispose();
    documents.delete(document);
    await gone;
  }

  /** An empty -wal of the database's mode, made by the test. */
  function emptyWal(file: string): string {
    fs.writeFileSync(`${file}-wal`, '');
    fs.chmodSync(`${file}-wal`, fs.statSync(file).mode & 0o777);
    const made = fs.statSync(`${file}-wal`, { bigint: true });
    return `${made.dev}:${made.ino}`;
  }

  timed.native('removes at the close the write-ahead log and index that an open made, also where a Cancel of a native edit opened the file again', async () => {
    const workers = nativeWorkers();
    const file = path.join(fs.realpathSync.native(directory), 'slow.db');
    const original = slowDelete('native', file, PAST_EDIT_LIMIT_BYTES.native);
    inWalMode(file);
    // Opened and closed without an edit.
    await closedAfter(await openLimited('native', file, EDIT_LIMIT_MS), workers);
    assert.deepEqual(besideFiles(file), []);
    answerRunAgain([true]);
    progressShown(EDIT_LIMIT_MS * 1.5);
    const document = await openLimited('native', file, EDIT_LIMIT_MS);
    await assert.rejects(document.hostBridge.deleteRows('slow', EVERY_SLOW_ROW), (error: unknown) => error instanceof mockVscode.CancellationError);
    assert.equal(workers.length, 3);
    assert.equal(await columnsShown(document), original);
    await closedAfter(document, workers);
    assert.deepEqual(besideFiles(file), []);
  });

  timed.native('removes at the close the write-ahead log and index that an open made, also where a native revert the host stopped waiting for opened the file again', { skip: process.platform === 'win32' }, async () => {
    const workers = nativeWorkers();
    const file = path.join(fs.realpathSync.native(directory), 'slow.db');
    slowIndex(file);
    inWalMode(file);
    // Edited, its log emptied into the file, and closed.
    const edited = await openLimited('native', file, EDIT_LIMIT_MS, false);
    await edited.hostBridge.updateCell('slow', 2, 'c', 72);
    await edited.databaseOperations.executeQuery('PRAGMA wal_checkpoint(TRUNCATE)');
    await closedAfter(edited, workers);
    assert.deepEqual(besideFiles(file), []);
    const document = await openLimited('native', file, EDIT_LIMIT_MS, false);
    await document.hostBridge.updateCell('slow', 1, 'c', 70);
    await document.databaseOperations.executeQuery('PRAGMA wal_checkpoint(TRUNCATE)');
    // The engine holds a write transaction and answers nothing more.
    await document.databaseOperations.executeQuery('BEGIN IMMEDIATE');
    const child = killedThrough(workers[1], (kill, signal) => { setTimeout(() => kill(signal), 300); return true; });
    process.kill(child.pid!, 'SIGSTOP');
    try {
      await document.revert(token);
      assert.equal(workers.length, 3);
      await closedAfter(document, workers);
      assert.deepEqual(besideFiles(file), []);
    } finally {
      if (!ended(child)) process.kill(child.pid!, 'SIGKILL');
    }
  });

  timed.native('keeps at the close a write-ahead log that was beside the database before its first open, also where a Cancel of a native edit opened the file again', async () => {
    const workers = nativeWorkers();
    const file = path.join(fs.realpathSync.native(directory), 'slow.db');
    const original = slowDelete('native', file, PAST_EDIT_LIMIT_BYTES.native);
    inWalMode(file);
    const before = emptyWal(file);
    answerRunAgain([true]);
    progressShown(EDIT_LIMIT_MS * 1.5);
    const document = await openLimited('native', file, EDIT_LIMIT_MS);
    await assert.rejects(document.hostBridge.deleteRows('slow', EVERY_SLOW_ROW), (error: unknown) => error instanceof mockVscode.CancellationError);
    assert.equal(workers.length, 2);
    assert.equal(await columnsShown(document), original);
    await closedAfter(document, workers);
    const kept = fs.statSync(`${file}-wal`, { bigint: true });
    assert.equal(`${kept.dev}:${kept.ino}`, before);
  });

  timed.native('keeps at the close a write-ahead log that another program put beside the database while a Cancel of a native edit ended the engine', { skip: process.platform === 'win32' }, async () => {
    const workers = nativeWorkers();
    const file = path.join(fs.realpathSync.native(directory), 'slow.db');
    const original = slowDelete('native', file, PAST_EDIT_LIMIT_BYTES.native);
    inWalMode(file);
    answerRunAgain([true]);
    progressShown(EDIT_LIMIT_MS * 1.5);
    const document = await openLimited('native', file, EDIT_LIMIT_MS);
    let put: string | undefined;
    // Before the engine's process ends, its -wal is replaced by another file.
    killedThrough(workers[0], (kill, signal) => {
      if (put === undefined) {
        fs.rmSync(`${file}-wal`);
        put = emptyWal(file);
      }
      return kill(signal);
    });
    await assert.rejects(document.hostBridge.deleteRows('slow', EVERY_SLOW_ROW), (error: unknown) => error instanceof mockVscode.CancellationError);
    assert.equal(workers.length, 2);
    assert.equal(await columnsShown(document), original);
    await closedAfter(document, workers);
    assert.ok(put, 'the -wal was replaced');
    const kept = fs.statSync(`${file}-wal`, { bigint: true });
    assert.equal(`${kept.dev}:${kept.ino}`, put);
  });

  timed.native('holds a native read made beside an edit run without a limit until the edit ends, so that its own limit does not end the engine', async () => {
    const workers = nativeWorkers();
    const file = path.join(fs.realpathSync.native(directory), 'slow.db');
    const original = slowIndex(file, 5_000_000);
    mock.method(vscode.workspace, 'getConfiguration', () => ({
      get: (_name: string, fallback: unknown) => fallback,
      inspect: (name: string) => (name === 'queryTimeout' ? { globalValue: 1000 } : undefined)
    }) as unknown as vscode.WorkspaceConfiguration);
    // The delete, and its undo where a busy machine takes that past the limit too.
    answerRunAgain([true, true]);
    let beside: Promise<unknown> | undefined;
    const document = await openLimited('native', file, 200);
    // A page read while the delete runs: its own limit is a second, and the
    // delete's one request takes several.
    mock.method(mockVscode.window, 'withProgress', async (_options: unknown, task: (progress: unknown, token: unknown) => Promise<unknown>) => {
      const running = task({ report() {} }, { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) });
      await new Promise(resolve => setTimeout(resolve, 100));
      beside = document.databaseOperations.executeQuery('SELECT count(*) FROM slow').then(rows => rows[0].rows[0][0], error => error);
      return running;
    });
    const recorded = events.length;
    await document.hostBridge.deleteRows('slow', EVERY_SLOW_ROW);
    assert.equal(Number(await beside), 0, 'the read beside it ran after the delete');
    assert.equal(await columnsShown(document), null);
    assert.equal(events.length, recorded + 1);
    assert.equal(workers.length, 1, 'the native engine was not ended');
    assert.equal(document.isReadOnlyMode, false);
    await events.at(-1)!.undo();
    assert.equal(await columnsShown(document), original);
  });

  /** queryTimeout a second, and the host's least wait for a worker call a second: it waits three for an edit. */
  function shortHostWait(): void {
    mock.method(vscode.workspace, 'getConfiguration', () => ({
      get: (_name: string, fallback: unknown) => fallback,
      inspect: (name: string) => (name === 'queryTimeout' ? { globalValue: 1000 } : undefined)
    }) as unknown as vscode.WorkspaceConfiguration);
    desktopFactory().setDesktopTestHostWaitMs(1000);
  }

  const nShown = async (document: Document): Promise<unknown> => (
    (await document.databaseOperations.executeQuery("SELECT group_concat(n, ',') FROM slow"))[0].rows[0][0]
  );

  // A WebAssembly edit's statements each stay under their own limit; together
  // they can outlast the host's wait for the call. The worker stops the call
  // when the host would stop waiting, so it never commits unrecorded after.
  timed.wasm('rolls back a WebAssembly edit whose statements together outlast the host\'s wait, rather than commit it after the host has failed it', async () => {
    useBuiltWorker();
    const file = path.join(fs.realpathSync.native(directory), 'slow.db');
    slowIndex(file, 2_000_000);
    shortHostWait();
    const asked = answerRunAgain([false, true]);
    progressShown();
    const document = await openLimited('wasm', file, 30_000);
    const before = await nShown(document);
    const recorded = events.length;
    const updates = EVERY_SLOW_ROW.map(id => ({ rowId: id, column: 'n', value: id + 5000 }));
    const outcome = await document.hostBridge.updateCellBatch('slow', updates, 'Edit n').then(
      () => 'committed',
      (error: unknown) => isInvocationTimeoutError(error) ? 'the host stopped waiting' : `stopped at ${editLimitReached(error)} ms`
    );
    // What the worker holds once it has answered every call before this one.
    const state = `${outcome}; cells ${await nShown(document) === before ? 'unchanged' : 'changed'}; history entries ${events.length - recorded}; asked ${asked.length}`;
    assert.equal(state, 'stopped at 3000 ms; cells unchanged; history entries 0; asked 1');
    await document.databaseOperations.executeQuery('BEGIN');
    await document.databaseOperations.executeQuery('ROLLBACK');
    // Run again when asked, it completes and is recorded.
    await document.hostBridge.updateCellBatch('slow', updates, 'Edit n');
    assert.equal(asked.length, 2);
    assert.notEqual(await nShown(document), before);
    assert.equal(events.length, recorded + 1);
  });

  timed.wasm('commits a WebAssembly edit that ends within the host\'s wait, as before', async () => {
    useBuiltWorker();
    const file = path.join(fs.realpathSync.native(directory), 'slow.db');
    slowIndex(file, 2_000_000);
    shortHostWait();
    const asked = answerRunAgain([]);
    const document = await openLimited('wasm', file, 30_000);
    const before = await nShown(document);
    const recorded = events.length;
    // About a sixth of the host's wait, so that a loaded machine still ends it in time.
    await document.hostBridge.updateCellBatch('slow', EVERY_SLOW_ROW.slice(0, 100).map(id => ({ rowId: id, column: 'n', value: id + 5000 })), 'Edit n');
    assert.notEqual(await nShown(document), before);
    assert.equal(events.length, recorded + 1);
    assert.deepEqual(asked, []);
  });

  timed.wasm('reverts a WebAssembly document whose revert outlasts the host\'s wait, by opening the saved file again', async () => {
    useBuiltWorker();
    const file = path.join(fs.realpathSync.native(directory), 'slow.db');
    slowIndex(file, 2_000_000);
    shortHostWait();
    answerRunAgain([true]);
    progressShown();
    const document = await openLimited('wasm', file, 30_000);
    const saved = await nShown(document);
    await document.hostBridge.updateCellBatch('slow', EVERY_SLOW_ROW.map(id => ({ rowId: id, column: 'n', value: id + 5000 })), 'Edit n');
    assert.notEqual(await nShown(document), saved);
    await document.revert(token);
    assert.equal(await nShown(document), saved);
  });

  timed.native('gives the native engine\'s reads no limit either while an edit runs without one', async () => {
    const file = path.join(fs.realpathSync.native(directory), 'slow.db');
    slowIndex(file);
    mock.method(vscode.workspace, 'getConfiguration', () => ({
      get: (_name: string, fallback: unknown) => fallback,
      inspect: (name: string) => (name === 'queryTimeout' ? { globalValue: 1000 } : undefined)
    }) as unknown as vscode.WorkspaceConfiguration);
    const document = await openLimited('native', file, 200);
    // The index's expression read for each row: about two seconds.
    const read = "SELECT count(*) FROM slow WHERE length(hex(zeroblob(2000000 + n))) > 0";
    await assert.rejects(document.databaseOperations.executeQuery(read), /Query execution timed out after \d+ms/);
    const { editLimitScope, NO_EDIT_LIMIT_MS } = await import('../../src/core/edit-limit');
    const rows = await editLimitScope!.run({ timeoutMs: NO_EDIT_LIMIT_MS, signal: new AbortController().signal }, () => document.databaseOperations.executeQuery(read));
    assert.equal(Number(rows[0].rows[0][0]), 1200);
  });

  it('asks nothing and shows no progress for an undo that ends within the edit limit', async () => {
    const asked = answerRunAgain([true]);
    const progress = progressShown();
    const document = await open(await fixture('items.db', 'original'));
    await document.hostBridge.updateCell('items', 1, 'name', 'edited');
    await events.at(-1)!.undo();
    assert.equal(await value(document), 'original');
    assert.deepEqual(asked, []);
    assert.deepEqual(progress, []);
  });

  /** Every name in the database at `file` read alone, without what is beside it. */
  function namesAlone(file: string): string {
    const alone = path.join(path.dirname(file), `alone-${Math.random().toString(36).slice(2)}.db`);
    fs.copyFileSync(file, alone);
    try {
      const db = new DatabaseSync(alone, { readOnly: true });
      try {
        return (db.prepare("SELECT group_concat(name, char(10)) AS names FROM (SELECT name FROM items ORDER BY id)").get() as { names: string }).names;
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(alone);
    }
  }

  /** What SQLite's quick check finds of the database at `file` read alone. */
  function quickCheckAlone(file: string): string {
    const alone = path.join(path.dirname(file), `alone-${Math.random().toString(36).slice(2)}.db`);
    fs.copyFileSync(file, alone);
    try {
      const db = new DatabaseSync(alone, { readOnly: true });
      try {
        return Object.values(db.prepare('PRAGMA quick_check(1)').get() as object)[0] as string;
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(alone);
    }
  }

  async function namesShown(document: Document): Promise<unknown> {
    return (await document.databaseOperations.executeQuery("SELECT group_concat(name, char(10)) FROM (SELECT name FROM items ORDER BY id)"))[0].rows[0][0];
  }

  /**
   * A database whose last transaction was cut off once its pages reached the
   * file: its hot journal holds the rows as they were, which it returns. With
   * an index on the names (`indexed`), SQLite's quick check finds the main
   * file alone damaged; without, it finds it whole.
   */
  function crashedTransaction(file: string, indexed = false): string {
    const db = new DatabaseSync(file);
    db.exec("PRAGMA page_size = 1024; PRAGMA journal_mode = DELETE; CREATE TABLE items(id INTEGER PRIMARY KEY, name TEXT); "
      // Its pages are written part way too: the main file alone is then damaged.
      + (indexed ? 'CREATE INDEX items_name ON items(name); ' : '')
      + "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 200) INSERT INTO items SELECT i, 'before-' || i || '-' || hex(randomblob(40)) FROM n;");
    db.close();
    const before = namesAlone(file);
    const stopped = childProcess.spawnSync(process.execPath, ['-e', [
      "const { DatabaseSync } = require('node:sqlite');",
      'const db = new DatabaseSync(process.argv[1]);',
      "db.exec(\"PRAGMA cache_size = 2; BEGIN; UPDATE items SET name = 'after-' || id || '-' || hex(randomblob(40));\");",
      "process.kill(process.pid, 'SIGKILL');"
    ].join('\n'), file], { encoding: 'utf8' });
    assertKilled(stopped);
    assert.notEqual(fs.readFileSync(`${file}-journal`)[0], 0);
    // Some of the transaction's pages reached the file.
    assert.notEqual(namesAlone(file), before);
    return before;
  }

  /** Ends the journal beside `file` with a record naming `name` as its transaction's super-journal, as SQLite writes one. */
  function nameSuperJournal(file: string, name: string): void {
    const bytes = Buffer.from(name, 'utf8');
    const record = Buffer.alloc(bytes.length + 20);
    record.writeUInt32BE(Math.floor(0x40000000 / 1024) + 1, 0);
    bytes.copy(record, 4);
    record.writeUInt32BE(bytes.length, bytes.length + 4);
    record.writeUInt32BE(bytes.reduce((sum, byte) => (sum + byte) >>> 0, 0), bytes.length + 8);
    Buffer.from([0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7]).copy(record, bytes.length + 12);
    fs.appendFileSync(`${file}-journal`, record);
  }

  /** What a file is, holds and when it last changed. */
  const fileState = (file: string) => {
    const stats = fs.statSync(file, { bigint: true });
    return { ino: stats.ino, mtimeNs: stats.mtimeNs, bytes: fs.readFileSync(file).toString('base64') };
  };

  /**
   * The folders of the copies read-only views are opened from that this
   * test's opens make from now on, as they are made. Other test files make
   * such copies in the same temporary folder at the same time, so a count of
   * that folder's names is not this test's.
   */
  function viewCopiesMade(): string[] {
    const made: string[] = [];
    const mkdtemp = fs.mkdtempSync;
    mock.method(fs, 'mkdtempSync', (prefix: string, options?: fs.EncodingOption) => {
      const at = mkdtemp.call(fs, prefix, options) as string;
      if (path.basename(prefix) === 'sqlite-explorer-view-') made.push(at);
      return at;
    });
    return made;
  }

  /** Runs `run` with `folder` of `mode`, then gives it back the mode it had. */
  async function inFolderOfMode<T>(folder: string, mode: number, run: () => Promise<T>): Promise<T> {
    const had = fs.statSync(folder).mode & 0o7777;
    fs.chmodSync(folder, mode);
    try {
      return await run();
    } finally {
      fs.chmodSync(folder, had);
    }
  }

  /** Runs `act` with the desktop factory taking the native engine first, as the extension does. */
  async function nativeFirst<T>(act: () => Promise<T>): Promise<T> {
    throughFactory = true;
    desktopFactory().setDesktopTestDatabaseBackend(undefined);
    try {
      return await act();
    } finally {
      desktopFactory().setDesktopTestDatabaseBackend('wasm');
    }
  }

  function warningsShown(): string[] {
    // Each open hands its engine a buffer of its own.
    mock.method(vscode.workspace.fs, 'readFile', async () => new Uint8Array(backup));
    const shown: string[] = [];
    mock.method(mockVscode.window, 'showWarningMessage', async (message: string) => { shown.push(String(message)); return undefined; });
    return shown;
  }

  it('opens read-only, as it was before that transaction, a database whose rollback journal names a transaction across several databases', async () => {
    const shown = warningsShown();
    const folder = fs.realpathSync.native(directory), file = path.join(folder, 'main.db');
    const committed = crashedTransaction(file);
    const superJournal = `${file}-mj0A1B2C9F1`;
    fs.writeFileSync(superJournal, `${file}-journal\0`);
    nameSuperJournal(file, superJournal);
    const before = [fileState(file), fileState(`${file}-journal`), fileState(superJournal)];
    const copies = viewCopiesMade();
    const document = await nativeFirst(() => open(vscode.Uri.file(file)));
    assert.equal(document.isReadOnlyMode, true);
    assert.equal(await namesShown(document), committed);
    assert.equal(shown.length, 1);
    assert.match(shown[0], /is opened read-only, as it was before the transaction in its rollback journal, which spans several databases\. Open the database with the program that wrote it to finish that transaction, then reopen it here to edit it\.$/);
    // Recorded as the database's own file and folder, never the copy.
    assert.deepEqual(document.openedFrom, { file: identity(file), folder: identity(folder) });
    assert.equal(copies.filter(at => fs.existsSync(at)).length, 1);
    await document.dispose(); documents.delete(document);
    assert.deepEqual([fileState(file), fileState(`${file}-journal`), fileState(superJournal)], before);
    assert.deepEqual(copies.filter(at => fs.existsSync(at)), []);
  });

  for (const where of ['in another folder', 'in its own folder'] as const) {
    it(`opens read-only, and changes nothing a record names, a database whose rollback journal names a file ${where} as its transaction's super-journal`, async () => {
      const shown = warningsShown();
      const folder = fs.realpathSync.native(directory), file = path.join(folder, 'main.db');
      fs.mkdirSync(path.join(folder, 'other'));
      const named = where === 'in another folder' ? path.join(folder, 'other', 'kept.txt') : path.join(folder, 'kept.txt');
      fs.writeFileSync(named, 'kept');
      const committed = crashedTransaction(file);
      nameSuperJournal(file, named);
      const before = [fileState(file), fileState(`${file}-journal`), fileState(named)];
      const document = await nativeFirst(() => open(vscode.Uri.file(file)));
      assert.equal(document.isReadOnlyMode, true);
      assert.equal(await namesShown(document), committed);
      assert.match(shown[0], where === 'in another folder' ? /may have been completed/ : /which spans several databases\. Open/);
      await nativeFirst(() => document.reloadFromDisk());
      assert.equal(document.isReadOnlyMode, true);
      assert.equal(await namesShown(document), committed);
      await document.dispose(); documents.delete(document);
      assert.deepEqual([fileState(file), fileState(`${file}-journal`), fileState(named)], before);
    });
  }

  for (const whose of ['this account\'s', 'of an account that may not change the database'] as const) {
    it(`opens read-only, ${whose === 'this account\'s' ? 'as it was before that transaction' : 'from its main file alone'}, a database whose rollback journal, ${whose}, names a transaction across several databases`, { skip: process.platform === 'win32' }, async () => {
      const shown = warningsShown();
      const folder = fs.realpathSync.native(directory), file = path.join(folder, 'main.db');
      const committed = crashedTransaction(file), alone = namesAlone(file);
      nameSuperJournal(file, path.join(folder, 'other', 'main.db-mj0A1B2C9F1'));
      const { sidecarOwner } = require('../../src/pagedWritableSave') as typeof import('../../src/pagedWritableSave');
      if (whose !== 'this account\'s') mock.method(sidecarOwner, 'of', (stats: fs.Stats, name: string) => name.endsWith('-journal') ? stats.uid + 1 : stats.uid);
      const before = [fileState(file), fileState(`${file}-journal`)], copies = viewCopiesMade();
      const document = await nativeFirst(() => open(vscode.Uri.file(file)));
      assert.equal(document.isReadOnlyMode, true);
      assert.equal(await namesShown(document), whose === 'this account\'s' ? committed : alone);
      assert.equal(shown.length, 1);
      assert.match(shown[0], whose === 'this account\'s'
        ? /is opened read-only, as it was before the transaction in its rollback journal\. That transaction spans several databases/
        : /is opened read-only from its main file alone, which may be part way through a transaction: SQLite Explorer does not use the rollback journal beside it/);
      await document.dispose(); documents.delete(document);
      assert.deepEqual([fileState(file), fileState(`${file}-journal`)], before);
      assert.deepEqual(copies.filter(at => fs.existsSync(at)), []);
    });
  }

  it('names in one line of the output channel, control characters escaped, the super-journal a rollback journal names in another folder', async () => {
    warningsShown();
    const said: string[] = [];
    factoryOutput = { appendLine: (line: string) => { said.push(line); } };
    const folder = fs.realpathSync.native(directory);
    for (const [at, [name, given]] of [
      ['a\r\nb\x1b[2K\u0085\u2028c', '/other/a\\r\\nb\\u001b[2K\\u0085\\u2028c'],
      ['main.db-mj0A1B2C9F1', '/other/main.db-mj0A1B2C9F1'],
      ['n'.repeat(400), `/other/${'n'.repeat(400)}`]
    ].entries()) {
      const file = path.join(folder, `${at}.db`);
      const committed = crashedTransaction(file);
      // A name of the record's alone: no such file is made.
      nameSuperJournal(file, `/other/${name}`);
      said.length = 0;
      const document = await nativeFirst(() => open(vscode.Uri.file(file)));
      assert.equal(await namesShown(document), committed);
      assert.deepEqual(said.filter(line => /[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(line)), []);
      const lines = said.filter(line => line.includes('its record names'));
      assert.equal(lines.length, 1);
      assert.ok(lines[0].includes(`(its record names "${given}")`), lines[0]);
      await document.dispose(); documents.delete(document);
    }
  });

  it('copies nothing of such a database past the size limit, saying why, and shows it once the limit is raised', async () => {
    warningsShown();
    const folder = fs.realpathSync.native(directory), file = path.join(folder, 'main.db');
    const committed = crashedTransaction(file);
    nameSuperJournal(file, path.join(folder, 'other', 'main.db-mj0A1B2C9F1'));
    let limitMb = (fs.statSync(file).size - 1) / 2 ** 20;
    mock.method(vscode.workspace, 'getConfiguration', () => ({ get: (name: string, fallback: unknown) => name === 'maxFileSize' ? limitMb : fallback, inspect: () => undefined }) as unknown as vscode.WorkspaceConfiguration);
    const copies = viewCopiesMade();
    await nativeFirst(async () => {
      const document = await open(vscode.Uri.file(file));
      assert.equal(document.isConnected, false);
      assert.match(document.reloadRequiredReason!, /holds a transaction that SQLite Explorer does not recover\.[^]* It could not be shown read-only from a copy either: File size \(.*\) exceeds the maximum allowed size/);
      assert.deepEqual(copies, []);
      // Raised to the database's own size: the journal beside it does not count.
      limitMb = fs.statSync(file).size / 2 ** 20;
      await document.reloadFromDisk();
      assert.equal(document.isReadOnlyMode, true);
      assert.equal(await namesShown(document), committed);
    });
  });

  it('opens read-only, as it is, a database whose rollback journal names a super-journal in its own folder that is not there', async () => {
    const shown = warningsShown();
    const folder = fs.realpathSync.native(directory), file = path.join(folder, 'main.db');
    crashedTransaction(file);
    nameSuperJournal(file, path.join(folder, 'completed'));
    const before = [fileState(file), fileState(`${file}-journal`)];
    const expected = namesAlone(file);
    const document = await nativeFirst(() => open(vscode.Uri.file(file)));
    assert.equal(document.isReadOnlyMode, true);
    assert.equal(await namesShown(document), expected);
    assert.match(shown[0], /belongs to a transaction across several databases that was completed/);
    await document.dispose(); documents.delete(document);
    assert.deepEqual([fileState(file), fileState(`${file}-journal`)], before);
  });

  for (const journal of ['a journal of one database', 'a journal whose super-journal SQLite would have made in its folder and is not there'] as const) {
    it(`opens a database with ${journal} as before, writable, and SQLite recovers it`, async () => {
      const shown = warningsShown();
      const folder = fs.realpathSync.native(directory), file = path.join(folder, 'main.db');
      const committed = crashedTransaction(file);
      if (journal !== 'a journal of one database') nameSuperJournal(file, `${file}-mj0A1B2C9F1`);
      const document = await nativeFirst(() => open(vscode.Uri.file(file)));
      assert.equal(document.isReadOnlyMode, false);
      assert.deepEqual(shown, []);
      // SQLite rolls a journal of one database back, and takes the other as completed.
      if (journal === 'a journal of one database') assert.equal(await namesShown(document), committed);
      else assert.notEqual(await namesShown(document), committed);
    });
  }

  /** That a child ended killed: by SIGKILL, which Windows reports as an exit with no signal. */
  function assertKilled(stopped: childProcess.SpawnSyncReturns<string>): void {
    if (process.platform === 'win32') assert.ok(stopped.signal === 'SIGKILL' || (stopped.signal === null && stopped.status !== 0), stopped.stderr);
    else assert.equal(stopped.signal, 'SIGKILL', stopped.stderr);
  }

  /** Cuts off another program's transaction on `file` once its pages reached the file (crashedTransaction's second step). */
  function cutOffTransaction(file: string): void {
    const stopped = childProcess.spawnSync(process.execPath, ['-e', [
      "const { DatabaseSync } = require('node:sqlite');",
      'const db = new DatabaseSync(process.argv[1]);',
      "db.exec(\"PRAGMA cache_size = 2; BEGIN; UPDATE items SET name = 'after-' || id || '-' || hex(randomblob(40));\");",
      "process.kill(process.pid, 'SIGKILL');"
    ].join('\n'), file], { encoding: 'utf8' });
    assertKilled(stopped);
  }

  /**
   * Another program in the middle of a transaction on `file`, until `end`:
   * its pages in the file (`spill`), or its journal written with its header at
   * once and the file untouched.
   */
  async function writerInTransaction(file: string, spill: boolean): Promise<{ end(): Promise<void> }> {
    const child = childProcess.spawn(process.execPath, ['-e', [
      "const { DatabaseSync } = require('node:sqlite');",
      'const db = new DatabaseSync(process.argv[1]);',
      spill
        ? "db.exec(\"PRAGMA cache_size = 2; BEGIN; UPDATE items SET name = 'after-' || id || '-' || hex(randomblob(40));\");"
        : "db.exec(\"PRAGMA synchronous = OFF; BEGIN; UPDATE items SET name = 'after' WHERE id = 1;\");",
      "process.stdout.write('ready');",
      "process.stdin.on('data', () => {}); process.stdin.on('end', () => process.exit(0));"
    ].join('\n'), file], { stdio: ['pipe', 'pipe', 'inherit'] });
    await new Promise<void>((resolve, reject) => {
      child.stdout!.once('data', () => resolve());
      child.once('exit', code => reject(new Error(`the writer ended (${code})`)));
    });
    return { end: () => new Promise<void>(resolve => { child.once('exit', () => resolve()); child.stdin!.end(); }) };
  }

  const storageOf = (document: Document) => (document as unknown as { connectionState: { storage?: string } }).connectionState.storage;

  for (const storage of ['memory', 'paged'] as const) {
    it(`opens on WebAssembly read-only, as it was before that transaction, a database whose rollback journal holds one (${storage})`, async (t) => {
      const shown = warningsShown();
      throughFactory = true;
      if (storage === 'paged') desktopFactory().setDesktopTestPagedOpenThresholdBytes(1);
      const folder = fs.realpathSync.native(directory), file = path.join(folder, 'main.db');
      const committed = crashedTransaction(file);
      const before = [fileState(file), fileState(`${file}-journal`)];
      const copies = viewCopiesMade();
      const document = await open(vscode.Uri.file(file));
      // A copy another test file makes in the same temporary folder meanwhile is not this open's.
      const elsewhere = path.join(fs.realpathSync.native(require('os').tmpdir()), `sqlite-explorer-view-${process.pid}-${storage}`);
      fs.mkdirSync(elsewhere);
      t.after(() => fs.rmSync(elsewhere, { recursive: true, force: true }));
      assert.equal(document.isReadOnlyMode, true);
      assert.equal(storageOf(document), storage);
      assert.equal(await namesShown(document), committed);
      // One notice for the view, and none that the copy's engine was opened read-only.
      assert.equal(shown.filter(message => /rollback journal|page-on-demand/.test(message)).length, 1, JSON.stringify(shown));
      assert.ok(shown.some(message => /is opened read-only, as it was before the transaction in its rollback journal, which is unfinished or still being written: this engine cannot roll it back on the file\. Save As makes a copy that can be edited\.$/.test(message)), JSON.stringify(shown));
      assert.deepEqual(document.openedFrom, { file: identity(file), folder: identity(folder) });
      assert.equal(copies.filter(at => fs.existsSync(at)).length, 1);
      await document.dispose(); documents.delete(document);
      assert.deepEqual([fileState(file), fileState(`${file}-journal`)], before);
      assert.deepEqual(copies.filter(at => fs.existsSync(at)), []);
    });

    it(`refuses edits on such a view (${storage})`, async () => {
      warningsShown();
      throughFactory = true;
      if (storage === 'paged') desktopFactory().setDesktopTestPagedOpenThresholdBytes(1);
      const folder = fs.realpathSync.native(directory), file = path.join(folder, 'main.db');
      const committed = crashedTransaction(file);
      const before = [fileState(file), fileState(`${file}-journal`)];
      const document = await open(vscode.Uri.file(file));
      await assert.rejects(document.hostBridge.updateCell('items', 1, 'name', 'edited'));
      await assert.rejects(document.hostBridge.insertRow('items', { name: 'added' }));
      await assert.rejects(document.hostBridge.deleteRows('items', [1]));
      await assert.rejects(document.hostBridge.setPragma('user_version', 7));
      await assert.rejects(document.save(token), /Document is read-only/);
      assert.equal(await namesShown(document), committed);
      assert.equal((await document.databaseOperations.executeQuery('PRAGMA user_version'))[0].rows[0][0], 0);
      await document.dispose(); documents.delete(document);
      assert.deepEqual([fileState(file), fileState(`${file}-journal`)], before);
    });

    it(`refuses every edit the webview asks for on such a view (${storage})`, async () => {
      warningsShown();
      throughFactory = true;
      if (storage === 'paged') desktopFactory().setDesktopTestPagedOpenThresholdBytes(1);
      const folder = fs.realpathSync.native(directory), file = path.join(folder, 'main.db');
      const committed = crashedTransaction(file);
      const document = await open(vscode.Uri.file(file));
      const schema = async () => JSON.stringify((await document.databaseOperations.executeQuery('SELECT type, name, sql FROM sqlite_schema ORDER BY name'))[0].rows);
      const schemaBefore = await schema();
      const { WebviewMessageHandler } = require('../../src/webviewMessageHandler') as typeof import('../../src/webviewMessageHandler');
      const answers = new Map<string, { success: boolean; errorMessage?: string }>();
      const handler = new WebviewMessageHandler(async (message: unknown) => {
        const content = (message as { content?: { messageId: string; success: boolean; errorMessage?: string } }).content;
        if (content) answers.set(content.messageId, content);
        return true;
      }, document.hostBridge);
      const asked: Array<[string, unknown[]]> = [
        ['updateCell', ['items', 1, 'name', 'edited']],
        ['updateCellBatch', ['items', [{ rowId: 1, column: 'name', value: 'edited' }]]],
        ['insertRow', ['items', { name: 'added' }]],
        ['deleteRows', ['items', [1]]],
        ['deleteColumns', ['items', ['name']]],
        ['addColumn', ['items', 'extra', 'TEXT']],
        ['createTable', ['made', [{ name: 'a', type: 'TEXT' }]]],
        ['createView', ['made_view', 'SELECT 1']],
        ['setPragma', ['user_version', 7]]
      ];
      for (const [method, payload] of asked) {
        handler.handleMessage({ channel: 'rpc', content: { kind: 'invoke', messageId: method, targetMethod: method, payload } });
      }
      for (let waited = 0; answers.size < asked.length && waited < 5000; waited += 10) await new Promise(resolve => setTimeout(resolve, 10));
      for (const [method] of asked) assert.equal(answers.get(method)?.success, false, `${method}: ${JSON.stringify(answers.get(method))}`);
      assert.equal(await namesShown(document), committed);
      assert.equal(await schema(), schemaBefore);
      assert.equal((await document.databaseOperations.executeQuery('PRAGMA user_version'))[0].rows[0][0], 0);
    });

    it(`saves such a view with Save As to another file, which then opens writable as the view showed it, and not over its own file (${storage})`, async () => {
      warningsShown();
      throughFactory = true;
      if (storage === 'paged') desktopFactory().setDesktopTestPagedOpenThresholdBytes(1);
      const folder = fs.realpathSync.native(directory), file = path.join(folder, 'main.db');
      const committed = crashedTransaction(file);
      fs.chmodSync(file, 0o640);
      const before = [fileState(file), fileState(`${file}-journal`)];
      const document = await open(vscode.Uri.file(file));
      await assert.rejects(
        document.saveAs(vscode.Uri.file(file), token),
        /^Error: '(main\.db|\{0\})' is shown read-only from a copy, because its rollback journal holds a transaction\. Save it with Save As to another file\.$/
      );
      assert.deepEqual([fileState(file), fileState(`${file}-journal`)], before);
      const recovered = path.join(folder, 'recovered.db');
      await document.saveAs(vscode.Uri.file(recovered), token);
      assert.equal(namesAlone(recovered), committed);
      // An ordinary document's Save As gives its new file the same mode.
      const plainFile = (await fixture('plain.db', 'value')).fsPath;
      fs.chmodSync(plainFile, fs.statSync(file).mode & 0o777);
      const plain = await open(vscode.Uri.file(plainFile));
      assert.equal(storageOf(plain), storage);
      await plain.saveAs(vscode.Uri.file(path.join(folder, 'plain-copy.db')), token);
      assert.equal(fs.statSync(recovered).mode, fs.statSync(path.join(folder, 'plain-copy.db')).mode);
      await document.dispose(); documents.delete(document);
      const reopened = await open(vscode.Uri.file(recovered));
      assert.equal(reopened.isReadOnlyMode, false);
      assert.equal(await namesShown(reopened), committed);
      assert.deepEqual([fileState(file), fileState(`${file}-journal`)], before);
    });
  }

  it('opens on WebAssembly read-only, from its main file alone, a database whose rollback journal belongs to an account that may not change it', { skip: process.platform === 'win32' }, async () => {
    const shown = warningsShown();
    throughFactory = true;
    const folder = fs.realpathSync.native(directory), file = path.join(folder, 'main.db');
    crashedTransaction(file);
    const alone = namesAlone(file);
    const { sidecarOwner } = require('../../src/pagedWritableSave') as typeof import('../../src/pagedWritableSave');
    mock.method(sidecarOwner, 'of', (stats: fs.Stats, name: string) => name.endsWith('-journal') ? stats.uid + 1 : stats.uid);
    const before = [fileState(file), fileState(`${file}-journal`)];
    const document = await open(vscode.Uri.file(file));
    assert.equal(document.isReadOnlyMode, true);
    assert.equal(await namesShown(document), alone);
    assert.match(shown[0], /is opened read-only from its main file alone, which may be part way through a transaction: SQLite Explorer does not use the rollback journal beside it/);
    await document.dispose(); documents.delete(document);
    assert.deepEqual([fileState(file), fileState(`${file}-journal`)], before);
  });

  it('opens on WebAssembly read-only, as it was before the transaction, a database whose main file alone is damaged and whose rollback journal belongs to an account that may not change it', { skip: process.platform === 'win32' }, async () => {
    const shown = warningsShown();
    throughFactory = true;
    const folder = fs.realpathSync.native(directory), file = path.join(folder, 'main.db');
    const committed = crashedTransaction(file, true);
    assert.notEqual(quickCheckAlone(file), 'ok');
    const { sidecarOwner } = require('../../src/pagedWritableSave') as typeof import('../../src/pagedWritableSave');
    mock.method(sidecarOwner, 'of', (stats: fs.Stats, name: string) => name.endsWith('-journal') ? stats.uid + 1 : stats.uid);
    const before = [fileState(file), fileState(`${file}-journal`)], copies = viewCopiesMade();
    const document = await open(vscode.Uri.file(file));
    assert.equal(document.isReadOnlyMode, true);
    assert.equal(await namesShown(document), committed);
    assert.deepEqual(shown, [`{0} is opened read-only, as it was before the transaction in its rollback journal: its main file alone is damaged, so that journal was applied to a copy, although SQLite Explorer could not confirm whose it is (the output channel says why). Save As makes a copy that can be edited.`]);
    await document.dispose(); documents.delete(document);
    assert.deepEqual([fileState(file), fileState(`${file}-journal`)], before);
    assert.deepEqual(copies.filter(at => fs.existsSync(at)), []);
  });

  it('refuses, and applies nothing to, a file that is no SQLite database beside which is a rollback journal whose owner is not confirmed', { skip: process.platform === 'win32' }, async () => {
    warningsShown();
    throughFactory = true;
    const folder = fs.realpathSync.native(directory), file = path.join(folder, 'main.db');
    crashedTransaction(file, true);
    // A journal that holds a transaction, beside a file that is none of its database.
    const other = path.join(folder, 'other.bin');
    fs.writeFileSync(other, Buffer.alloc(4096, 0x5a));
    fs.renameSync(`${file}-journal`, `${other}-journal`);
    const { sidecarOwner } = require('../../src/pagedWritableSave') as typeof import('../../src/pagedWritableSave');
    mock.method(sidecarOwner, 'of', (stats: fs.Stats, name: string) => name.endsWith('-journal') ? stats.uid + 1 : stats.uid);
    const before = [fileState(other), fileState(`${other}-journal`)], copies = viewCopiesMade();
    await assert.rejects(open(vscode.Uri.file(other)), /It could not be shown read-only from a copy either: its main file is not an SQLite database, so the journal beside it is not applied to it/);
    assert.deepEqual([fileState(other), fileState(`${other}-journal`)], before);
    assert.deepEqual(copies.filter(at => fs.existsSync(at)), []);
  });

  it('opens on WebAssembly read-only, from its main file alone, such a database whose journal and main file together pass the size limit, and says SQLite finds it damaged', { skip: process.platform === 'win32' }, async () => {
    const shown = warningsShown();
    throughFactory = true;
    const folder = fs.realpathSync.native(directory), file = path.join(folder, 'main.db');
    crashedTransaction(file, true);
    const alone = namesAlone(file);
    const limit = (fs.statSync(file).size + fs.statSync(`${file}-journal`).size) / 2;
    assert.ok(fs.statSync(file).size < limit);
    mock.method(vscode.workspace, 'getConfiguration', () => ({ get: (name: string, fallback: unknown) => name === 'maxFileSize' ? limit / 2 ** 20 : fallback, inspect: () => undefined }) as unknown as vscode.WorkspaceConfiguration);
    const { sidecarOwner } = require('../../src/pagedWritableSave') as typeof import('../../src/pagedWritableSave');
    mock.method(sidecarOwner, 'of', (stats: fs.Stats, name: string) => name.endsWith('-journal') ? stats.uid + 1 : stats.uid);
    const document = await open(vscode.Uri.file(file));
    assert.equal(document.isReadOnlyMode, true);
    assert.equal(await namesShown(document), alone);
    assert.deepEqual(shown, ['{0} is opened read-only from its main file alone, which SQLite finds damaged: SQLite Explorer does not use the rollback journal beside it (the output channel says why). Save As makes a copy that can be edited.']);
    await document.dispose(); documents.delete(document);
  });

  for (const damaged of [false, true]) {
    it(`opens on WebAssembly read-only, ${damaged ? 'as it was before the transaction' : 'from its main file alone'}, a database whose rollback journal has a second name in a folder others can add files to, which the native engine refuses, and whose main file alone SQLite finds ${damaged ? 'damaged' : 'whole'}`, { skip: process.platform === 'win32' }, async () => {
      const shown = warningsShown();
      const folder = fs.realpathSync.native(directory), file = path.join(folder, 'main.db');
      const committed = crashedTransaction(file, damaged);
      const alone = namesAlone(file);
      // The journal, which holds a transaction, has a second name: the native engine's runtime library
      // refuses it where other accounts can add names to its folder, and does not replace it.
      fs.linkSync(`${file}-journal`, path.join(folder, 'journal-elsewhere'));
      const before = [fileState(file), fileState(`${file}-journal`)];
      await inFolderOfMode(folder, 0o777, () => nativeFirst(async () => {
        const document = await open(vscode.Uri.file(file));
        assert.equal(await document.databaseOperations.engineKind, 'wasm');
        assert.equal(document.isReadOnlyMode, true);
        assert.equal(await namesShown(document), damaged ? committed : alone);
        assert.deepEqual(shown, [damaged
          ? '{0} is opened read-only, as it was before the transaction in its rollback journal: its main file alone is damaged, so that journal was applied to a copy, although SQLite Explorer could not confirm whose it is (the output channel says why). Save As makes a copy that can be edited.'
          : '{0} is opened read-only from its main file alone, which may be part way through a transaction: SQLite Explorer does not use the rollback journal beside it (the output channel says why). Save As makes a copy that can be edited.']);
        await document.dispose(); documents.delete(document);
      }));
      assert.deepEqual([fileState(file), fileState(`${file}-journal`)], before);
    });
  }

  it('opens read-only on WebAssembly, and says why, a database beside which is another account\'s file that holds no transaction, where a save would refuse it; Save As writes a copy that can be edited', { skip: process.platform === 'win32' }, async () => {
    const shown = warningsShown();
    const folder = fs.realpathSync.native(directory), file = path.join(folder, 'beside.db');
    fs.copyFileSync((await fixture('source.db', 'value')).fsPath, file);
    fs.writeFileSync(`${file}-wal`, '');
    const { sidecarOwner } = require('../../src/pagedWritableSave') as typeof import('../../src/pagedWritableSave');
    const owners = mock.method(sidecarOwner, 'of', (stats: fs.Stats, name: string) => name.endsWith('-wal') ? stats.uid + 1 : stats.uid);
    const copy = path.join(folder, 'copy.db');
    // Save As is asked to replace what the mocked file system says is there.
    mock.method(mockVscode.window, 'showWarningMessage', async (message: string, _options: unknown, action?: string) => {
      if (message === 'Replace the existing file?') return action;
      shown.push(String(message));
      return undefined;
    });
    const act = async () => {
      const document = await open(vscode.Uri.file(file));
      assert.equal(await document.databaseOperations.engineKind, 'wasm');
      assert.equal(document.isReadOnlyMode, true);
      assert.equal(await value(document), 'value');
      assert.equal(shown.length, 1);
      assert.equal(shown[0], '{0} is opened read-only: SQLite Explorer does not use a file beside it that SQLite would take as part of the database (the output channel says why). Save As makes a copy that can be edited.');
      await assert.rejects(document.hostBridge.updateCell('items', 1, 'name', 'edited'), /read-only/);
      await assert.rejects(provider.saveCustomDocumentAs(document, vscode.Uri.file(file), token), /is shown read-only, because SQLite Explorer does not use a file beside it that SQLite would take as part of the database\. Save it with Save As to another file\./);
      await provider.saveCustomDocumentAs(document, vscode.Uri.file(copy), token);
      await document.dispose(); documents.delete(document);
    };
    throughFactory = true;
    await act();
    assert.equal(fs.statSync(`${file}-wal`).size, 0);
    // The copy has no file beside it, and opens to be edited.
    owners.mock.restore();
    throughFactory = true;
    const edited = await open(vscode.Uri.file(copy));
    assert.equal(edited.isReadOnlyMode, false);
    assert.equal(await value(edited), 'value');
    assert.equal(shown.length, 1);
  });

  it('opens on the native engine, to be edited, a database beside which is a log that holds nothing, under a second name in a folder others can add files to: the runtime library replaces it, and the output channel names it', { skip: process.platform === 'win32' }, async () => {
    const shown = warningsShown();
    const said: string[] = [];
    factoryOutput = { appendLine: (line: string) => { said.push(line); } };
    const folder = fs.realpathSync.native(directory), file = path.join(folder, 'beside.db');
    fs.copyFileSync((await fixture('source.db', 'value')).fsPath, file);
    // Bytes that are no log's header: SQLite opens a log that is not empty, and finds nothing in this one
    // to recover. (An empty one it never opens.)
    const other = path.join(folder, 'log-elsewhere'), otherBytes = Buffer.alloc(4096, 0x78);
    fs.writeFileSync(other, otherBytes);
    fs.linkSync(other, `${file}-wal`);
    await inFolderOfMode(folder, 0o777, () => nativeFirst(async () => {
      const document = await open(vscode.Uri.file(file));
      assert.equal(await document.databaseOperations.engineKind, 'native');
      assert.equal(document.isReadOnlyMode, false);
      await document.hostBridge.updateCell('items', 1, 'name', 'edited');
      assert.equal(await value(document), 'edited');
      assert.deepEqual(shown, []);
      await document.dispose(); documents.delete(document);
    }));
    assert.equal(said.filter(line => line.includes(`'${file}-wal'`) && line.includes('held nothing to recover')).length, 1, said.join('\n'));
    // Only the name was taken: the other file is as it was, under its own name alone.
    assert.deepEqual(fs.readFileSync(other), otherBytes);
    assert.equal(fs.statSync(other).nlink, 1);
    assert.deepEqual(fs.readdirSync(folder).filter(name => name.includes('.replaced')), []);
  });

  it('opens to be edited, without a word, a database beside which is a file of this account that holds no transaction', { skip: process.platform === 'win32' }, async () => {
    const shown = warningsShown();
    throughFactory = true;
    const folder = fs.realpathSync.native(directory), file = path.join(folder, 'beside.db');
    fs.copyFileSync((await fixture('source.db', 'value')).fsPath, file);
    fs.writeFileSync(`${file}-wal`, '');
    const document = await open(vscode.Uri.file(file));
    assert.equal(document.isReadOnlyMode, false);
    assert.deepEqual(shown, []);
  });

  for (const engine of ['native', 'wasm'] as const) {
    it(`opens read-only on WebAssembly, from its main file and saying its log is not read, a database beside which is ${engine === 'native' ? 'a log that holds frames under a second name in a folder others can add files to, which the native engine refuses' : 'another account\'s log that holds frames, which a save would refuse'}`, { skip: process.platform === 'win32' }, async () => {
      const shown = warningsShown();
      // The size of each file as the extension host reads it; the mocked Uri.with gives a name without a path.
      mock.method(vscode.workspace.fs, 'stat', async (uri: vscode.Uri) => {
        if (typeof uri.path !== 'string') throw Object.assign(new Error('not found'), { code: 'FileNotFound' });
        return { type: 1, size: fs.statSync(uri.path).size, ctime: 0, mtime: 0 };
      });
      const folder = fs.realpathSync.native(directory), file = path.join(folder, 'framed.db');
      const source = path.join(folder, 'source.db');
      const writer = new DatabaseSync(source);
      writer.exec("CREATE TABLE items(id INTEGER PRIMARY KEY, name TEXT); INSERT INTO items VALUES (1, 'value'); PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; INSERT INTO items VALUES (2, 'in the log');");
      // Copied while the writer has it open, so that the copy's log keeps its frames.
      fs.copyFileSync(source, file);
      fs.copyFileSync(`${source}-wal`, `${file}-wal`);
      writer.close();
      assert.ok(fs.statSync(`${file}-wal`).size > 32);
      if (engine === 'wasm') {
        // Another account's log as this host's own check reads it.
        const { sidecarOwner } = require('../../src/pagedWritableSave') as typeof import('../../src/pagedWritableSave');
        mock.method(sidecarOwner, 'of', (stats: fs.Stats, name: string) => name.endsWith('-wal') ? stats.uid + 1 : stats.uid);
      } else {
        // The log has a second name: the native engine's runtime library refuses it where other accounts
        // can add names to its folder, and does not replace it, since it holds frames.
        fs.linkSync(`${file}-wal`, path.join(folder, 'log-elsewhere'));
      }
      const before = [fileState(file), fileState(`${file}-wal`)];
      const texts = mock.method(mockVscode.l10n, 't', (key: string) => key);
      // A name whose `with` gives the name it is asked for, as VS Code's does, so that the log beside it is looked at.
      const named = (at: string): vscode.Uri => Object.assign(vscode.Uri.file(at), { with: (change: { path?: string }) => named(change.path ?? at) });
      const act = async () => {
        const document = await open(named(file));
        assert.equal(await document.databaseOperations.engineKind, 'wasm');
        assert.equal(document.isReadOnlyMode, true);
        assert.deepEqual((await document.databaseOperations.executeQuery('SELECT name FROM items ORDER BY id'))[0].rows, [['value']]);
        assert.equal(shown.length, 1);
        if (engine === 'wasm') {
          assert.match(shown[0], /has WAL changes the WebAssembly SQLite backend cannot read, so it is opened read-only and the data shown may be incomplete/);
        } else {
          // The native engine refused the log: how to open the database for edits, and no advice to checkpoint.
          const notice = "{0} is opened read-only, without the changes still in its write-ahead log: SQLite Explorer does not use '{1}' (the output channel says why). If a program has the database open, close it, then reopen the database here. If none has, open the database once with the program that wrote it, then reopen it here.";
          assert.equal(shown[0], notice);
          assert.deepEqual(texts.mock.calls.find(call => call.arguments[0] === notice)?.arguments.slice(1), ['framed.db', 'framed.db-wal']);
        }
        assert.equal(document.walFramesUnread, true);
        await document.dispose(); documents.delete(document);
      };
      if (engine === 'native') await inFolderOfMode(folder, 0o777, () => nativeFirst(act));
      else {
        throughFactory = true;
        await act();
      }
      assert.deepEqual([fileState(file), fileState(`${file}-wal`)], before);
    });
  }

  it('opens read-only on WebAssembly, saying to close the program that has it open, a database whose emptied log another program holds under a second name', { skip: process.platform === 'win32' }, async () => {
    const shown = warningsShown();
    const folder = fs.realpathSync.native(directory), file = path.join(folder, 'held.db');
    const holder = new DatabaseSync(file);
    try {
      holder.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE items(id INTEGER PRIMARY KEY, name TEXT); INSERT INTO items VALUES (1, 'value'), (2, 'checkpointed');");
      holder.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
      assert.equal(fs.statSync(`${file}-wal`).size, 0);
      // The emptied log has a second name: the native engine's runtime library refuses it where other accounts
      // can add names to its folder, and cannot replace it while the holder has the database open.
      fs.linkSync(`${file}-wal`, path.join(folder, 'log-elsewhere'));
      const document = await inFolderOfMode(folder, 0o777, () => nativeFirst(() => open(vscode.Uri.file(file))));
      assert.equal(await document.databaseOperations.engineKind, 'wasm');
      assert.equal(document.isReadOnlyMode, true);
      assert.notEqual(document.walFramesUnread, true);
      assert.deepEqual((await document.databaseOperations.executeQuery('SELECT name FROM items ORDER BY id'))[0].rows, [['value'], ['checkpointed']]);
      assert.deepEqual(shown, ['{0} is opened read-only: SQLite Explorer does not use a file beside it that SQLite would take as part of the database (the output channel says why). If a program has the database open, close it, then reopen the database here. Save As makes a copy that can be edited.']);
      await document.dispose(); documents.delete(document);
    } finally {
      holder.close();
    }
  });

  it('opens for edits on the native engine, unmarked and with no notice, a database whose log holds changes another program is still making', async () => {
    const shown = warningsShown();
    const folder = fs.realpathSync.native(directory), file = path.join(folder, 'live.db');
    const holder = new DatabaseSync(file);
    try {
      holder.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE items(id INTEGER PRIMARY KEY, name TEXT); INSERT INTO items VALUES (1, 'value'), (2, 'in the log');");
      assert.ok(fs.statSync(`${file}-wal`).size > 32);
      const document = await nativeFirst(() => open(vscode.Uri.file(file)));
      assert.equal(await document.databaseOperations.engineKind, 'native');
      assert.equal(document.isReadOnlyMode, false);
      assert.notEqual(document.walFramesUnread, true);
      assert.deepEqual((await document.databaseOperations.executeQuery('SELECT name FROM items ORDER BY id'))[0].rows, [['value'], ['in the log']]);
      assert.deepEqual(shown, []);
      await document.dispose(); documents.delete(document);
    } finally {
      holder.close();
    }
  });

  /** Answers a modal dialog with `answer.label` (none: dismissed), and keeps its message; other notifications are kept in `shown`. */
  function modalsAnswered(answer: { label?: string }): { asked: string[]; shown: string[] } {
    mock.method(mockVscode.workspace.fs, 'readFile', async () => new Uint8Array(backup));
    const asked: string[] = [], shown: string[] = [];
    mock.method(mockVscode.window, 'showWarningMessage', async (message: string, options?: { modal?: boolean }, ...items: string[]) => {
      if (options?.modal !== true) { shown.push(String(message)); return undefined; }
      asked.push(String(message));
      return items.find(item => item === answer.label);
    });
    return { asked, shown };
  }

  /** A stat of each file as it is on disk, and a URI whose `with` gives the path it is asked for, as VS Code's does. */
  function besideLooksReal(file: string): vscode.Uri {
    mock.method(mockVscode.workspace.fs, 'stat', async (uri: { fsPath?: string; path: string }) => {
      try {
        return { type: 1, ctime: 0, mtime: 0, size: fs.statSync(uri.fsPath ?? uri.path).size };
      } catch {
        throw Object.assign(new Error('not found'), { code: 'FileNotFound' });
      }
    });
    const named = (at: string): vscode.Uri => Object.assign(vscode.Uri.file(at), { with: (change: { path?: string }) => named(change.path ?? at) });
    return named(file);
  }

  const COPY_WITHOUT_LOG = "The file written will leave out the changes still in the write-ahead log of '{0}', which this read-only view does not show.";

  it('asks before Save As writes the view of a database whose journal holds a transaction and whose log holds changes, and writes nothing when dismissed', async () => {
    const answer: { label?: string } = {};
    const { asked } = modalsAnswered(answer);
    throughFactory = true;
    const folder = fs.realpathSync.native(directory), file = path.join(folder, 'main.db');
    const committed = crashedTransaction(file);
    fs.writeFileSync(`${file}-wal`, Buffer.alloc(4096, 1));
    const document = await open(besideLooksReal(file));
    assert.equal(document.isReadOnlyMode, true);
    const copy = path.join(folder, 'copy.db');
    await assert.rejects(document.saveAs(vscode.Uri.file(copy), token), (error: unknown) => error instanceof mockVscode.CancellationError);
    assert.deepEqual(asked, [COPY_WITHOUT_LOG]);
    assert.equal(fs.existsSync(copy), false);
    answer.label = 'Continue';
    await document.saveAs(vscode.Uri.file(copy), token);
    assert.deepEqual(asked, [COPY_WITHOUT_LOG, COPY_WITHOUT_LOG]);
    assert.equal(namesAlone(copy), committed);
    assert.equal(document.walFramesUnread, true);
  });

  it('refuses Save As, asking nothing, for a WebAssembly view of a database whose log holds changes, and asks before a table export of it', { skip: process.platform === 'win32' }, async () => {
    const answer: { label?: string } = {};
    const { asked } = modalsAnswered(answer);
    throughFactory = true;
    const folder = fs.realpathSync.native(directory), file = path.join(folder, 'framed.db');
    const source = path.join(folder, 'source.db');
    const writer = new DatabaseSync(source);
    writer.exec("CREATE TABLE items(id INTEGER PRIMARY KEY, name TEXT); INSERT INTO items VALUES (1, 'value'); PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; INSERT INTO items VALUES (2, 'in the log');");
    // Copied while the writer has it open, so that the copy's log keeps its frames.
    fs.copyFileSync(source, file);
    fs.copyFileSync(`${source}-wal`, `${file}-wal`);
    writer.close();
    const document = await open(besideLooksReal(file));
    assert.equal(document.isReadOnlyMode, true);
    const copy = path.join(folder, 'copy.db');
    await assert.rejects(document.saveAs(vscode.Uri.file(copy), token), /^Error: Document is read-only$/);
    assert.deepEqual(asked, []);
    assert.equal(fs.existsSync(copy), false);

    const exported = path.join(folder, 'items.csv');
    let dialogs = 0;
    mock.method(mockVscode.window, 'showSaveDialog', async () => { dialogs++; return vscode.Uri.file(exported); });
    mock.method(mockVscode.window, 'withProgress', async (_options: unknown, task: (progress: unknown, token: unknown) => Promise<unknown>) =>
      task({ report() {} }, { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) }));
    const exportItems = () => exporter().exportTableCommand({} as never, undefined,
      { table: 'items', uri: document.uri.toString() } as never, ['id', 'name'], undefined, undefined, { format: 'csv' } as never);
    assert.deepEqual(await exportItems(), { success: false, cancelled: true });
    assert.deepEqual(asked, [COPY_WITHOUT_LOG]);
    assert.equal(dialogs, 0);
    assert.equal(fs.existsSync(exported), false);
    answer.label = 'Continue';
    assert.equal((await exportItems()).success, true);
    assert.deepEqual(asked, [COPY_WITHOUT_LOG, COPY_WITHOUT_LOG]);
    assert.equal(dialogs, 1);
    assert.match(fs.readFileSync(exported, 'utf8'), /value/);
    assert.doesNotMatch(fs.readFileSync(exported, 'utf8'), /in the log/);
    assert.equal(document.walFramesUnread, true);
  });

  it('asks nothing before a table export of a document opened for edits', async () => {
    const { asked } = modalsAnswered({});
    const document = await open(await fixture('source.db', 'value'));
    assert.notEqual(document.walFramesUnread, true);
    const exported = path.join(directory, 'items.csv');
    mock.method(mockVscode.window, 'showSaveDialog', async () => vscode.Uri.file(exported));
    mock.method(mockVscode.window, 'withProgress', async (_options: unknown, task: (progress: unknown, token: unknown) => Promise<unknown>) =>
      task({ report() {} }, { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) }));
    const result = await exporter().exportTableCommand({} as never, undefined,
      { table: 'items', uri: document.uri.toString() } as never, ['id', 'name'], undefined, undefined, { format: 'csv' } as never);
    assert.equal(result.success, true);
    assert.deepEqual(asked, []);
    assert.match(fs.readFileSync(exported, 'utf8'), /value/);
  });

  it('restores unsaved WebAssembly edits onto a database beside which is another account\'s file, read-only, for Save As to write them to another file', { skip: process.platform === 'win32' }, async () => {
    const shown = warningsShown();
    throughFactory = true;
    const folder = fs.realpathSync.native(directory), file = path.join(folder, 'beside.db');
    fs.copyFileSync((await fixture('source.db', 'value')).fsPath, file);
    const original = await open(vscode.Uri.file(file));
    await original.hostBridge.updateCell('items', 1, 'name', 'unsaved');
    const context = await backupAndDispose(original);
    fs.writeFileSync(`${file}-shm`, '');
    const { sidecarOwner } = require('../../src/pagedWritableSave') as typeof import('../../src/pagedWritableSave');
    mock.method(sidecarOwner, 'of', (stats: fs.Stats, name: string) => name.endsWith('-shm') ? stats.uid + 1 : stats.uid);
    const before = fileState(file);
    const restored = await open(vscode.Uri.file(file), context);
    assert.equal(restored.isReadOnlyMode, true);
    assert.equal(await value(restored), 'unsaved');
    assert.match(shown.at(-1)!, /is opened read-only: SQLite Explorer does not use a file beside it/);
    // Refused by this host's own check, with no native refusal before it: the notice as before.
    assert.doesNotMatch(shown.at(-1)!, /If a program has the database open/);
    const copy = path.join(folder, 'copy.db');
    await restored.saveAs(vscode.Uri.file(copy), token);
    assert.equal(nameIn(copy), 'unsaved');
    assert.deepEqual(fileState(file), before);
  });

  it('restores unsaved WebAssembly edits onto a workspace entry its file system marks as a link, read-only, for Save As to another file', async () => {
    const shown = warningsShown();
    throughFactory = true;
    const folder = fs.realpathSync.native(directory), file = path.join(folder, 'linked.db');
    fs.copyFileSync((await fixture('source.db', 'value')).fsPath, file);
    const remote = (at: string): vscode.Uri => ({
      scheme: 'vscode-remote', authority: 'ssh-remote+host', path: at, fsPath: at, query: '', fragment: '',
      with: (change: { path?: string }) => remote(change.path ?? at),
      toString: () => `vscode-remote://ssh-remote+host${at}`
    }) as unknown as vscode.Uri;
    let type = vscode.FileType.File;
    mock.method(vscode.workspace.fs, 'stat', async (uri: vscode.Uri) => {
      try {
        return { type: uri.path === file ? type : vscode.FileType.File, ctime: 0, mtime: 0, size: fs.statSync(uri.path).size };
      } catch {
        throw Object.assign(new Error('not found'), { code: 'FileNotFound' });
      }
    });
    // The entry from the file; the backup as warningsShown hands it.
    mock.method(vscode.workspace.fs, 'readFile', async (uri: vscode.Uri) => uri.path === file ? new Uint8Array(fs.readFileSync(file)) : new Uint8Array(backup));
    const original = await open(remote(file));
    assert.equal(original.isReadOnlyMode, false);
    await original.hostBridge.updateCell('items', 1, 'name', 'unsaved');
    const context = await backupAndDispose(original);
    type = vscode.FileType.File | vscode.FileType.SymbolicLink;
    const restored = await open(remote(file), context);
    assert.equal(restored.isReadOnlyMode, true);
    assert.equal(await value(restored), 'unsaved');
    assert.match(shown.at(-1)!, /reached through a link, so it is opened read-only/);
    await assert.rejects(restored.saveAs(remote(file), token), /reached through a link whose target this file system does not show/);
    assert.equal(nameIn(file), 'value');
  });

  /** A database at a local file's path on another file system, which serves `bytes` there. */
  function servedAt(file: string, bytes: Uint8Array, scheme: string): vscode.Uri {
    const served = (at: string): vscode.Uri => ({
      scheme, authority: '', path: at, fsPath: at, query: 'ref=HEAD', fragment: '',
      with: (change: { path?: string }) => served(change.path ?? at),
      toString: () => `${scheme}:${at}?ref=HEAD`
    }) as unknown as vscode.Uri;
    mock.method(vscode.workspace.fs, 'stat', async (uri: vscode.Uri) => {
      if (uri.scheme === scheme && uri.path === file) return { type: vscode.FileType.File, ctime: 0, mtime: 0, size: bytes.length };
      throw Object.assign(new Error('not found'), { code: 'FileNotFound' });
    });
    // The served database; the backup as warningsShown hands it.
    mock.method(vscode.workspace.fs, 'readFile', async (uri: vscode.Uri) => new Uint8Array(uri.scheme === scheme && uri.path === file ? bytes : backup));
    return served(file);
  }

  for (const scheme of ['git', 'vscode-remote']) {
    it(`opens a ${scheme}: database as its file system serves it`, async () => {
      const file = (await fixture('data.db', 'local')).fsPath;
      const served = servedAt(file, fs.readFileSync((await fixture('served.db', 'served')).fsPath), scheme);
      const before = fileState(file);
      const document = await nativeFirst(() => open(served));
      assert.equal(await value(document), 'served');
      assert.equal(await document.databaseOperations.engineKind, 'wasm');
      await document.hostBridge.updateCell('items', 1, 'name', 'edited');
      assert.equal(await value(document), 'edited');
      assert.deepEqual(fileState(file), before);
      // A save goes to that file system too.
      const written: vscode.Uri[] = [];
      mock.method(vscode.workspace.fs, 'writeFile', async (uri: vscode.Uri) => { written.push(uri); });
      await document.save(token);
      assert.ok(written.length > 0 && written.every(uri => uri.scheme === scheme));
      assert.deepEqual(fileState(file), before);
      // The local file itself opens on the native engine as before.
      const local = await nativeFirst(() => open(vscode.Uri.file(file)));
      assert.equal(await local.databaseOperations.engineKind, 'native');
      assert.equal(await value(local), 'local');
    });
  }

  /**
   * `files`, by path, on a file system of `scheme`; the URI of the one at `at`.
   * Git's file system reads the path its URI's query holds, not the URI's own (`byQuery`).
   */
  function servedFiles(files: Record<string, Uint8Array>, at: string, scheme: string, byQuery = false): vscode.Uri {
    const uriOf = (of: { path: string; query: string }): vscode.Uri => ({
      scheme, authority: '', fsPath: of.path, fragment: '', ...of,
      with: (change: { path?: string; query?: string }) => uriOf({ path: change.path ?? of.path, query: change.query ?? of.query }),
      toString: () => `${scheme}:${of.path}?${of.query}`
    }) as unknown as vscode.Uri;
    const fileAt = (uri: vscode.Uri): Uint8Array | undefined =>
      uri.scheme === scheme ? files[byQuery ? JSON.parse(uri.query).path : uri.path] : undefined;
    mock.method(vscode.workspace.fs, 'stat', async (uri: vscode.Uri) => {
      const found = fileAt(uri);
      if (found) return { type: vscode.FileType.File, ctime: 0, mtime: 0, size: found.length };
      throw Object.assign(new Error('not found'), { code: 'FileNotFound' });
    });
    mock.method(vscode.workspace.fs, 'readFile', async (uri: vscode.Uri) => new Uint8Array(fileAt(uri) ?? backup));
    return uriOf({ path: at, query: byQuery ? JSON.stringify({ path: at, ref: 'HEAD' }) : '' });
  }

  it('opens read-only from its main file alone a database whose rollback journal on another file system holds a transaction, for Save As to write to another file', async () => {
    const shown = warningsShown();
    const folder = fs.realpathSync.native(directory), file = path.join(folder, 'main.db');
    crashedTransaction(file);
    const alone = namesAlone(file);
    const uri = servedFiles({ '/work/main.db': fs.readFileSync(file), '/work/main.db-journal': fs.readFileSync(`${file}-journal`) }, '/work/main.db', 'vscode-vfs');
    const written: vscode.Uri[] = [];
    mock.method(vscode.workspace.fs, 'writeFile', async (at: vscode.Uri) => { written.push(at); });
    const document = await nativeFirst(() => open(uri));
    assert.equal(document.isReadOnlyMode, true);
    assert.equal(await namesShown(document), alone);
    assert.deepEqual(shown, ['{0} is opened read-only from its main file alone, which may be part way through a transaction: SQLite Explorer does not use the rollback journal beside it (the output channel says why). Save As makes a copy that can be edited.']);
    await assert.rejects(document.hostBridge.updateCell('items', 1, 'name', 'edited'), /read-only/);
    await assert.rejects(document.save(token), /Document is read-only/);
    await assert.rejects(document.saveAs(uri, token), /because its rollback journal holds a transaction\. Save it with Save As to another file/);
    assert.deepEqual(written, []);
    const copy = path.join(folder, 'copy.db');
    await document.saveAs(vscode.Uri.file(copy), token);
    assert.equal(namesAlone(copy), alone);
  });

  it('finds the rollback journal beside a database on Git\'s file system', async () => {
    const shown = warningsShown();
    const folder = fs.realpathSync.native(directory), file = path.join(folder, 'main.db');
    crashedTransaction(file);
    const files = { '/work/main.db': fs.readFileSync(file), '/work/main.db-journal': fs.readFileSync(`${file}-journal`) };
    const document = await nativeFirst(() => open(servedFiles(files, '/work/main.db', 'git', true)));
    assert.equal(document.isReadOnlyMode, true);
    assert.equal(shown.filter(message => /from its main file alone, .* does not use the rollback journal beside it/.test(message)).length, 1);
  });

  it('opens for edits, with no notice, a database whose rollback journal on another file system holds no transaction', async () => {
    const shown = warningsShown();
    const file = (await fixture('main.db', 'value')).fsPath;
    // As journal_mode=PERSIST leaves it: its header cleared.
    const uri = servedFiles({ '/work/main.db': fs.readFileSync(file), '/work/main.db-journal': new Uint8Array(4096) }, '/work/main.db', 'vscode-vfs');
    const document = await nativeFirst(() => open(uri));
    assert.equal(document.isReadOnlyMode, false);
    await document.hostBridge.updateCell('items', 1, 'name', 'edited');
    assert.equal(await value(document), 'edited');
    assert.deepEqual(shown, []);
  });

  it('tells a finished rollback journal of more than a megabyte on another file system from one that holds a transaction', async () => {
    const shown = warningsShown();
    const file = path.join(fs.realpathSync.native(directory), 'main.db');
    const db = new DatabaseSync(file);
    db.exec(`PRAGMA journal_mode = PERSIST; CREATE TABLE items(id INTEGER PRIMARY KEY, name TEXT);
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 3000) INSERT INTO items SELECT i, hex(zeroblob(400)) FROM n;
      UPDATE items SET name = 'value'`);
    db.close();
    const files = { '/work/main.db': fs.readFileSync(file), '/work/main.db-journal': fs.readFileSync(`${file}-journal`) };
    assert.ok(files['/work/main.db-journal'].length > 2 ** 20);
    const uri = servedFiles(files, '/work/main.db', 'vscode-vfs');
    const finished = await nativeFirst(() => open(uri));
    assert.deepEqual(shown, []);
    assert.equal(finished.isReadOnlyMode, false);
    await finished.hostBridge.updateCell('items', 1, 'name', 'edited');
    assert.equal(await value(finished), 'edited');
    await finished.dispose(); documents.delete(finished);
    files['/work/main.db-journal'].set([0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7]);
    const held = await nativeFirst(() => open(uri));
    assert.equal(held.isReadOnlyMode, true);
    assert.equal(shown.filter(message => /from its main file alone, .* does not use the rollback journal beside it/.test(message)).length, 1);
  });

  it('does not take a database of more than a megabyte on Git\'s file system for its own rollback journal or write-ahead log', async () => {
    const shown = warningsShown();
    const file = (await fixture('main.db', 'value')).fsPath;
    const larger = new DatabaseSync(file);
    larger.exec('CREATE TABLE filler(b); INSERT INTO filler VALUES (zeroblob(2097152))');
    larger.close();
    const document = await nativeFirst(() => open(servedFiles({ '/work/main.db': fs.readFileSync(file) }, '/work/main.db', 'git', true)));
    assert.equal(await value(document), 'value');
    assert.equal(document.isReadOnlyMode, false);
    assert.deepEqual(shown, []);
  });

  // VS Code's Local History, and any other file system, whose URI's query alone says which file it is.
  for (const scheme of ['vscode-local-history', 'elsewhere']) {
    it(`does not take a database that its file system (${scheme}:) serves under any path for its own rollback journal or write-ahead log`, async () => {
      const shown = warningsShown();
      const file = (await fixture('main.db', 'value')).fsPath;
      const larger = new DatabaseSync(file);
      larger.exec('CREATE TABLE filler(b); INSERT INTO filler VALUES (zeroblob(2097152))');
      larger.close();
      const bytes = fs.readFileSync(file);
      const document = await nativeFirst(() => open(servedFiles(new Proxy({}, { get: () => bytes }), '/work/main.db', scheme)));
      assert.equal(await value(document), 'value');
      assert.deepEqual(shown, []);
      assert.equal(document.isReadOnlyMode, false);
      assert.equal(document.walFramesUnread, false);
    });
  }

  it('looks for one name more on another file system only where something lies beside the database, and takes a log as long as the database for a log', async () => {
    const shown = warningsShown();
    const bytes = fs.readFileSync((await fixture('main.db', 'value')).fsPath);
    const files: Record<string, Uint8Array> = { '/work/main.db': bytes };
    const uri = servedFiles(files, '/work/main.db', 'vscode-remote');
    const looks = (vscode.workspace.fs.stat as unknown as { mock: { callCount(): number; resetCalls(): void } }).mock;
    const opened = async () => {
      looks.resetCalls();
      const document = await nativeFirst(() => open(uri));
      const seen = [document.isReadOnlyMode, document.walFramesUnread, looks.callCount()];
      await document.dispose(); documents.delete(document);
      return seen;
    };
    assert.deepEqual(await opened(), [false, false, 3]);
    assert.deepEqual(shown, []);
    files['/work/main.db-wal'] = new Uint8Array(bytes.length);
    assert.deepEqual(await opened(), [true, true, 4]);
    assert.equal(shown.length, 1);
  });

  it('restores unsaved edits, read-only, onto a database whose rollback journal on another file system now holds a transaction, for Save As to write them to another file', async () => {
    const shown = warningsShown();
    const folder = fs.realpathSync.native(directory), file = path.join(folder, 'main.db');
    crashedTransaction(file);
    const alone = namesAlone(file);
    const files: Record<string, Uint8Array> = { '/work/main.db': fs.readFileSync(file) };
    const uri = servedFiles(files, '/work/main.db', 'vscode-vfs');
    const original = await nativeFirst(() => open(uri));
    await original.hostBridge.updateCell('items', 1, 'name', 'unsaved');
    const context = await backupAndDispose(original);
    assert.deepEqual(shown, []);
    files['/work/main.db-journal'] = fs.readFileSync(`${file}-journal`);
    const restored = await nativeFirst(() => open(uri, context));
    assert.equal(restored.isReadOnlyMode, true);
    const expected = ['unsaved', ...alone.split('\n').slice(1)].join('\n');
    assert.equal(await namesShown(restored), expected);
    assert.equal(shown.length, 1);
    const recovered = path.join(folder, 'recovered.db');
    await restored.saveAs(vscode.Uri.file(recovered), token);
    assert.equal(namesAlone(recovered), expected);
  });

  it('opens read-only a database on a file system that takes no writes, for Save As to write it, and the unsaved edits of a backup, to another file', async () => {
    const shown = warningsShown();
    const folder = fs.realpathSync.native(directory), file = (await fixture('main.db', 'value')).fsPath;
    const uri = servedFiles({ '/work/main.db': fs.readFileSync(file) }, '/work/main.db', 'git', true);
    let writable: boolean | undefined = true;
    const asked = mock.method(vscode.workspace.fs, 'isWritableFileSystem', () => writable);
    const original = await nativeFirst(() => open(uri));
    assert.equal(original.isReadOnlyMode, false);
    await original.hostBridge.updateCell('items', 1, 'name', 'unsaved');
    const context = await backupAndDispose(original);
    writable = false;
    const document = await nativeFirst(() => open(uri));
    assert.equal(document.isReadOnlyMode, true);
    assert.equal(await value(document), 'value');
    await assert.rejects(document.hostBridge.updateCell('items', 1, 'name', 'edited'), /read-only/);
    await assert.rejects(document.save(token), /Document is read-only/);
    await assert.rejects(document.saveAs(uri, token), /is shown read-only, because its file system takes no writes\. Save it with Save As to another file\./);
    const copy = path.join(folder, 'copy.db');
    await document.saveAs(vscode.Uri.file(copy), token);
    assert.equal(nameIn(copy), 'value');
    await document.dispose(); documents.delete(document);
    const restored = await nativeFirst(() => open(uri, context));
    assert.equal(restored.isReadOnlyMode, true);
    assert.equal(await value(restored), 'unsaved');
    const recovered = path.join(folder, 'recovered.db');
    await restored.saveAs(vscode.Uri.file(recovered), token);
    assert.equal(nameIn(recovered), 'unsaved');
    // Ordinary for the older side of a comparison: written to the output channel alone.
    assert.deepEqual(shown, []);
    assert.deepEqual([...new Set(asked.mock.calls.map(call => (call.arguments as unknown[])[0]))], ['git']);
  });

  it('opens read-only the database its file system serves where the edits of a backup made on the native engine do not fit it', async () => {
    const file = (await fixture('data.db', 'local')).fsPath;
    const bytes = fs.readFileSync((await fixture('served.db', 'served')).fsPath);
    const original = await nativeFirst(() => open(vscode.Uri.file(file)));
    await original.hostBridge.updateCell('items', 1, 'name', 'edited');
    const context = await backupAndDispose(original);
    const before = fileState(file);
    const restored = await nativeFirst(() => open(servedAt(file, bytes, 'git'), context));
    assert.equal(await restored.databaseOperations.engineKind, 'wasm');
    assert.equal(restored.isReadOnlyMode, true);
    assert.equal(await value(restored), 'served');
    assert.deepEqual(fileState(file), before);
  });

  it('keeps a database the native engine refuses for a file beside it refused where WebAssembly cannot open it past the size limit, saying both, and opens it once the limit is raised', { skip: process.platform === 'win32' }, async () => {
    warningsShown();
    const said: string[] = [];
    factoryOutput = { appendLine: (line: string) => { said.push(line); } };
    const folder = fs.realpathSync.native(directory), file = path.join(folder, 'beside.db');
    const source = path.join(folder, 'source.db');
    const writer = new DatabaseSync(source);
    writer.exec("CREATE TABLE items(id INTEGER PRIMARY KEY, name TEXT); INSERT INTO items VALUES (1, 'value'); PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; INSERT INTO items VALUES (2, 'in the log');");
    // Copied while the writer has it open, so that the copy's log keeps its frames.
    fs.copyFileSync(source, file);
    fs.copyFileSync(`${source}-wal`, `${file}-wal`);
    writer.close();
    // The log has a second name: the native engine's runtime library refuses it where other accounts
    // can add names to its folder, and does not replace it, since it holds frames.
    fs.linkSync(`${file}-wal`, path.join(folder, 'log-elsewhere'));
    let limitMb = 1 / 2 ** 20;
    // The size the extension host reads before WebAssembly opens the file.
    // The mocked Uri.with gives a name without a path: no such file.
    mock.method(vscode.workspace.fs, 'stat', async (uri: vscode.Uri) => {
      if (typeof uri.path !== 'string') throw Object.assign(new Error('not found'), { code: 'FileNotFound' });
      return { type: 1, size: fs.statSync(uri.path).size, ctime: 0, mtime: 0 };
    });
    mock.method(vscode.workspace, 'getConfiguration', () => ({ get: (name: string, fallback: unknown) => name === 'maxFileSize' ? limitMb : fallback, inspect: () => undefined }) as unknown as vscode.WorkspaceConfiguration);
    await inFolderOfMode(folder, 0o777, () => nativeFirst(async () => {
      const document = await open(vscode.Uri.file(file));
      assert.equal(document.isConnected, false);
      assert.match(document.reloadRequiredReason!, /^SQLite Explorer does not use '.*beside\.db-wal', which SQLite would take as part of the database: it is also the name of another file[^]* It could not be shown read-only either: File size \(.*\) exceeds the maximum allowed size/);
      limitMb = 0;
      await document.reloadFromDisk();
      assert.equal(document.isReadOnlyMode, true);
      assert.equal(await value(document), 'value');
      // The output channel gives the native worker's own words, which name its request.
      assert.ok(said.some(line => /\[open\] SQLite Explorer does not use '.*beside\.db-wal'/.test(line)), JSON.stringify(said));
    }));
  });

  it('opens on WebAssembly read-only, as it was before it, a database another program is writing a transaction into', async () => {
    const shown = warningsShown();
    throughFactory = true;
    const folder = fs.realpathSync.native(directory), file = path.join(folder, 'main.db');
    const committed = crashedTransaction(file);
    // That journal rolled back, the program's own transaction is the one in the file.
    const recovering = new DatabaseSync(file);
    recovering.prepare('PRAGMA schema_version').get();
    recovering.close();
    assert.equal(fs.existsSync(`${file}-journal`), false);
    const writer = await writerInTransaction(file, true);
    try {
      assert.notEqual(namesAlone(file), committed);
      const document = await open(vscode.Uri.file(file));
      assert.equal(document.isReadOnlyMode, true);
      assert.equal(await namesShown(document), committed);
      assert.match(shown.at(-1)!, /which is unfinished or still being written/);
      await document.dispose(); documents.delete(document);
    } finally {
      await writer.end();
    }
  });

  it('opens read-only on WebAssembly, as it was before that transaction, a database this account may only read whose journal holds one, where the native engine cannot read it', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
    const shown = warningsShown();
    const folder = fs.realpathSync.native(directory), file = path.join(folder, 'main.db');
    const committed = crashedTransaction(file);
    fs.chmodSync(file, 0o444);
    const before = [fileState(file), fileState(`${file}-journal`)];
    const document = await nativeFirst(() => open(vscode.Uri.file(file)));
    assert.equal(await document.databaseOperations.engineKind, 'wasm');
    assert.equal(document.isReadOnlyMode, true);
    assert.equal(await namesShown(document), committed);
    assert.match(shown.at(-1)!, /as it was before the transaction in its rollback journal/);
    await document.dispose(); documents.delete(document);
    assert.deepEqual([fileState(file), fileState(`${file}-journal`)], before);
  });

  it('keeps on the native engine, writable, a database with tables native lacks while another program holds a transaction open in it', async () => {
    warningsShown();
    const folder = fs.realpathSync.native(directory), file = path.join(folder, 'main.db');
    const db = new DatabaseSync(file);
    db.exec("PRAGMA journal_mode = DELETE; CREATE TABLE items(id INTEGER PRIMARY KEY, name TEXT); INSERT INTO items VALUES (1, 'before'); CREATE VIRTUAL TABLE notes USING fts4(body);");
    db.close();
    const writer = await writerInTransaction(file, false);
    try {
      assert.notEqual(fs.readFileSync(`${file}-journal`)[0], 0);
      const document = await nativeFirst(() => open(vscode.Uri.file(file)));
      assert.equal(await document.databaseOperations.engineKind, 'native');
      assert.equal(document.isReadOnlyMode, false);
      await document.dispose(); documents.delete(document);
    } finally {
      await writer.end();
    }
  });

  it('says that a WebAssembly view of a database whose journal holds a transaction leaves out the frames of its -wal', async () => {
    const shown = warningsShown();
    throughFactory = true;
    const folder = fs.realpathSync.native(directory), file = path.join(folder, 'main.db');
    const committed = crashedTransaction(file);
    fs.writeFileSync(`${file}-wal`, Buffer.alloc(4096, 1));
    mock.method(vscode.workspace.fs, 'stat', async (uri: vscode.Uri) => {
      try {
        return { type: 1, ctime: 0, mtime: 0, size: fs.statSync(uri.fsPath ?? uri.path).size };
      } catch {
        throw Object.assign(new Error('not found'), { code: 'FileNotFound' });
      }
    });
    // The mock's Uri.with keeps no path; the -wal beside the file is looked up by it.
    const uri = Object.assign(vscode.Uri.file(file), { with: (change: { path: string }) => vscode.Uri.file(change.path) });
    const document = await open(uri);
    assert.equal(document.isReadOnlyMode, true);
    assert.equal(await namesShown(document), committed);
    assert.equal(shown.length, 2);
    assert.match(shown[0], /has WAL changes the WebAssembly SQLite backend cannot read, so it is opened read-only and the data shown may be incomplete/);
    assert.match(shown[1], /as it was before the transaction in its rollback journal/);
  });

  it('restores unsaved WebAssembly edits onto the view of a file whose journal now holds a transaction, read-only, for Save As to write them to another file', async () => {
    const shown = warningsShown();
    throughFactory = true;
    const folder = fs.realpathSync.native(directory), file = path.join(folder, 'main.db');
    const committed = crashedTransaction(file);
    const recovering = new DatabaseSync(file);
    recovering.prepare('PRAGMA schema_version').get();
    recovering.close();
    const original = await open(vscode.Uri.file(file));
    await original.hostBridge.updateCell('items', 1, 'name', 'unsaved');
    const context = await backupAndDispose(original);
    cutOffTransaction(file);
    const before = [fileState(file), fileState(`${file}-journal`)];
    const restored = await open(vscode.Uri.file(file), context);
    assert.equal(restored.isReadOnlyMode, true);
    const expected = ['unsaved', ...committed.split('\n').slice(1)].join('\n');
    assert.equal(await namesShown(restored), expected);
    assert.match(shown.at(-1)!, /as it was before the transaction in its rollback journal/);
    const recovered = path.join(folder, 'recovered.db');
    await restored.saveAs(vscode.Uri.file(recovered), token);
    // Nothing in a log beside it: no question before the copy.
    assert.deepEqual(shown.filter(message => /write-ahead log/.test(message)), []);
    assert.equal(namesAlone(recovered), expected);
    assert.deepEqual([fileState(file), fileState(`${file}-journal`)], before);
  });

  it('opens on WebAssembly, as it is, a database whose journal is gone once its open was refused for it', async () => {
    const shown = warningsShown();
    throughFactory = true;
    const folder = fs.realpathSync.native(directory), file = path.join(folder, 'main.db');
    crashedTransaction(file);
    const alone = namesAlone(file);
    const realpath = fs.realpathSync.native;
    mock.method(fs.realpathSync, 'native', (at: string, ...rest: unknown[]) => {
      if (at === file && new Error().stack!.includes('viewAfterJournalRefusal')) fs.renameSync(`${file}-journal`, `${file}-gone`);
      return (realpath as (...args: unknown[]) => string)(at, ...rest);
    });
    const document = await open(vscode.Uri.file(file));
    assert.equal(document.isReadOnlyMode, false);
    assert.equal(await namesShown(document), alone);
    assert.deepEqual(shown, []);
  });

  it('refuses on WebAssembly, as before, a database opened by a link whose journal is beside the link alone', { skip: NO_FILE_SYMLINKS }, async () => {
    warningsShown();
    throughFactory = true;
    const folder = fs.realpathSync.native(directory), file = path.join(folder, 'main.db');
    crashedTransaction(file);
    fs.mkdirSync(path.join(folder, 'links'));
    const link = path.join(folder, 'links', 'main.db');
    fs.symlinkSync(file, link);
    fs.renameSync(`${file}-journal`, `${link}-journal`);
    await assert.rejects(open(vscode.Uri.file(link)), /rollback journal.*links[\\/]main\.db-journal.*may require crash recovery/s);
  });

  for (const engine of ['memory', 'paged', 'native'] as const) {
    // A volume that numbers its folders as they are looked up (a FUSE volume such as sshfs) keeps a folder's
    // number while something holds it open, so the folder an export is checked against keeps its number.
    it(`holds the folder of an open ${engine} database until it is closed`, { skip: process.platform !== 'linux' }, async () => {
      if (engine === 'native') nativeConnections = true;
      else throughFactory = true;
      if (engine === 'paged') desktopFactory().setDesktopTestPagedOpenThresholdBytes(1);
      fs.mkdirSync(path.join(directory, 'db'));
      const uri = await fixture('db/items.db', 'value');
      const folder = fs.realpathSync.native(path.join(directory, 'db'));
      const held = () => fs.readdirSync('/proc/self/fd').some(fd => {
        try { return fs.readlinkSync(`/proc/self/fd/${fd}`) === folder; } catch { return false; }
      });
      assert.equal(held(), false);
      const document = await open(uri);
      assert.equal(held(), true);
      await document.dispose(); documents.delete(document);
      // Control: let go once the document is closed.
      for (let waited = 0; held() && waited < 2000; waited += 50) await new Promise(resolve => setTimeout(resolve, 50));
      assert.equal(held(), false);
    });
  }

  it('records the folder held before the read when another folder is at its path, and holds exports to it', async () => {
    openByPath = 'memory';
    const base = fs.realpathSync.native(directory);
    const folder = path.join(base, 'db'), other = path.join(base, 'other'), aside = path.join(base, 'read');
    fs.mkdirSync(folder); fs.mkdirSync(other); othersMayAdd(other);
    await fixture('db/items.db', 'value');
    fs.writeFileSync(path.join(other, 'kept.txt'), 'original');
    const read = identity(path.join(folder, 'items.db'));
    afterRead = () => { fs.renameSync(folder, aside); fs.renameSync(other, folder); };
    const document = await open(vscode.Uri.file(path.join(folder, 'items.db')));
    afterRead = undefined;
    // Windows records no folder: it finds the one read by its identity when a file is written there.
    assert.deepEqual(document.openedFrom, process.platform === 'win32' ? { file: read } : { file: read, folder: identity(aside) });
    await assert.rejects(
      exporter().writeQueryResultFile(vscode.Uri.file(path.join(folder, 'kept.txt')), 'replacement'), /than when the database was opened/
    );
    assert.equal(fs.readFileSync(path.join(folder, 'kept.txt'), 'utf8'), 'original');
  });

  it('records the folder held before the read, not one with another name of the file now at its path, and saves into the held folder', { skip: process.platform === 'win32' }, async () => {
    openByPath = 'memory';
    mock.method(mockVscode.window, 'showInformationMessage', async () => undefined);
    const base = fs.realpathSync.native(directory);
    const folder = path.join(base, 'db'), standIn = path.join(base, 'stand-in'), aside = path.join(base, 'read');
    fs.mkdirSync(folder); fs.mkdirSync(standIn); othersMayAdd(standIn);
    const uri = await fixture('db/items.db', 'value');
    const read = identity(uri.fsPath);
    fs.linkSync(uri.fsPath, path.join(standIn, 'items.db'));
    // The folder moves aside and a folder others may change, holding another name
    // of the same file, is put at its path.
    afterRead = () => { fs.renameSync(folder, aside); fs.renameSync(standIn, folder); };
    const document = await open(uri);
    afterRead = undefined;
    assert.deepEqual(document.openedFrom, { file: read, folder: identity(aside) });
    await document.hostBridge.updateCell('items', 1, 'name', 'edited');
    await document.save(token);
    assert.equal(nameIn(path.join(aside, 'items.db')), 'edited');
    assert.equal(nameIn(path.join(folder, 'items.db')), 'value');
  });

  it('records the folder the native worker opened the file in where a folder with another name of the file is at its path after the open', { skip: process.platform === 'win32' }, async () => {
    nativeConnections = true;
    const notices: string[] = [];
    mock.method(mockVscode.window, 'showInformationMessage', async (message: string) => { notices.push(message); return undefined; });
    const base = fs.realpathSync.native(directory);
    const folder = path.join(base, 'db'), standIn = path.join(base, 'stand-in'), aside = path.join(base, 'read');
    fs.mkdirSync(folder); fs.mkdirSync(standIn); othersMayAdd(standIn);
    const uri = await fixture('db/items.db', 'value');
    const read = identity(uri.fsPath);
    fs.linkSync(uri.fsPath, path.join(standIn, 'items.db'));
    fs.writeFileSync(path.join(standIn, 'kept.txt'), 'original');
    const { NativeWorkerProcess } = require('../../src/nativeWorker') as typeof import('../../src/nativeWorker');
    const call = NativeWorkerProcess.prototype.call;
    let swapped = false;
    mock.method(NativeWorkerProcess.prototype, 'call', async function (this: InstanceType<typeof NativeWorkerProcess>, ...args: Parameters<typeof call>) {
      const answer = await call.apply(this, args);
      if (args[0] === 'open' && !swapped) { swapped = true; fs.renameSync(folder, aside); fs.renameSync(standIn, folder); }
      return answer;
    });
    const document = await open(uri);
    assert.equal(swapped, true);
    assert.deepEqual(document.openedFrom, { file: read, folder: identity(aside) });
    await assert.rejects(
      exporter().writeQueryResultFile(vscode.Uri.file(path.join(folder, 'kept.txt')), 'replacement'), /than when the database was opened/
    );
    assert.equal(fs.readFileSync(path.join(folder, 'kept.txt'), 'utf8'), 'original');
    // Edits follow the file to the folder the worker opened it in, and say so.
    await document.hostBridge.updateCell('items', 1, 'name', 'edited');
    assert.equal(notices.length, 1);
    assert.match(notices[0], /no longer leads there/);
    assert.equal(nameIn(path.join(aside, 'items.db')), 'edited');
  });

  it('records the folder the native worker opened the file in where a folder with another name of the file is at the path of the folder held before the read when the worker opens it', { skip: process.platform === 'win32' }, async () => {
    nativeConnections = true;
    mock.method(mockVscode.window, 'showInformationMessage', async () => undefined);
    const base = fs.realpathSync.native(directory);
    const folder = path.join(base, 'db'), standIn = path.join(base, 'stand-in'), aside = path.join(base, 'read');
    fs.mkdirSync(folder); fs.mkdirSync(standIn);
    const uri = await fixture('db/items.db', 'value');
    const read = identity(uri.fsPath);
    fs.linkSync(uri.fsPath, path.join(standIn, 'items.db'));
    const standInId = identity(standIn);
    // The folder is replaced.
    let swapped = false;
    onLookup((at, follows) => {
      if (swapped || at !== folder || !follows || !/nativeWorker/.test(new Error().stack ?? '')) return;
      swapped = true;
      fs.renameSync(folder, aside);
      fs.renameSync(standIn, folder);
    });
    const document = await open(uri);
    mock.restoreAll();
    assert.equal(swapped, true);
    assert.deepEqual(document.openedFrom, { file: read, folder: standInId });
  });

  it('records no folder when its lookups of the folder disagree, and holds the database to its file', async () => {
    // The lookups by path, as where the folder cannot be held before the read.
    (require('../../src/fileReplacementConfirmation') as typeof import('../../src/fileReplacementConfirmation')).readLocationHold.enabled = false;
    openByPath = 'memory';
    const base = fs.realpathSync.native(directory);
    const folder = path.join(base, 'db'), other = path.join(base, 'other');
    fs.mkdirSync(folder); fs.mkdirSync(other); othersMayAdd(other);
    await fixture('db/items.db', 'value');
    fs.writeFileSync(path.join(other, 'kept.txt'), 'original');
    const read = identity(path.join(folder, 'items.db'));
    // After the read, another folder is moved into the folder's place.
    let armed = false, lookups = 0;
    onLookup(at => {
      if (!armed || at !== folder || ++lookups !== 2) return;
      fs.renameSync(folder, path.join(base, 'read'));
      fs.renameSync(other, folder);
    });
    afterRead = () => { armed = true; };
    const document = await open(vscode.Uri.file(path.join(folder, 'items.db')));
    afterRead = undefined; armed = false;
    assert.equal(lookups, 2);
    assert.deepEqual(document.openedFrom, { file: read });
    await assert.rejects(
      exporter().writeQueryResultFile(vscode.Uri.file(path.join(folder, 'kept.txt')), 'replacement'), /than when the database was opened/
    );
    assert.equal(fs.readFileSync(path.join(folder, 'kept.txt'), 'utf8'), 'original');
  });

  it('records the folder the file was read from when its folder path is a link whose lookups disagree', { skip: NO_FILE_SYMLINKS }, async () => {
    openByPath = 'memory';
    const base = fs.realpathSync.native(directory);
    const real = path.join(base, 'real'), other = path.join(base, 'other'), link = path.join(base, 'db');
    fs.mkdirSync(real); fs.mkdirSync(other); othersMayAdd(other);
    await fixture('real/items.db', 'value');
    fs.writeFileSync(path.join(other, 'kept.txt'), 'original');
    fs.symlinkSync(real, link, 'junction');
    const file = path.join(link, 'items.db');
    // The folder path leads elsewhere, and the file's path leads to the folder read from.
    let armed = false;
    onLookup(at => {
      if (armed && at === link) retarget(link, other);
      if (armed && at === file) retarget(link, real);
    });
    afterRead = () => { armed = true; };
    const document = await open(vscode.Uri.file(file));
    afterRead = undefined; armed = false;
    assert.deepEqual(document.openedFrom, { file: identity(path.join(real, 'items.db')), folder: identity(real) });
    retarget(link, other);
    await assert.rejects(
      exporter().writeQueryResultFile(vscode.Uri.file(path.join(link, 'kept.txt')), 'replacement'), /than when the database was opened/
    );
    assert.equal(fs.readFileSync(path.join(other, 'kept.txt'), 'utf8'), 'original');
  });

  it('records no folder when a link is at the path of the resolved folder', { skip: NO_FILE_SYMLINKS }, async () => {
    // The lookups by path, as where the folder cannot be held before the read.
    (require('../../src/fileReplacementConfirmation') as typeof import('../../src/fileReplacementConfirmation')).readLocationHold.enabled = false;
    openByPath = 'memory';
    const base = fs.realpathSync.native(directory);
    const folder = path.join(base, 'db'), read = path.join(base, 'read'), other = path.join(base, 'other');
    fs.mkdirSync(folder); fs.mkdirSync(other); othersMayAdd(other);
    await fixture('db/items.db', 'value');
    fs.writeFileSync(path.join(other, 'kept.txt'), 'original');
    const file = path.join(folder, 'items.db');
    const opened = identity(file);
    // The folder path is a link: elsewhere for the
    // folder, and to the folder read from for the file.
    let armed = false, aside = false;
    const point = (target: string) => {
      if (aside) return retarget(folder, target);
      aside = true;
      fs.renameSync(folder, read);
      fs.symlinkSync(target, folder, 'junction');
    };
    onLookup(at => {
      if (armed && at === folder) point(other);
      if (armed && at === file) point(read);
    });
    afterRead = () => { armed = true; };
    const document = await open(vscode.Uri.file(file));
    afterRead = undefined; armed = false;
    assert.equal(aside, true);
    assert.deepEqual(document.openedFrom, { file: opened });
    retarget(folder, other);
    await assert.rejects(
      exporter().writeQueryResultFile(vscode.Uri.file(path.join(folder, 'kept.txt')), 'replacement'), /than when the database was opened/
    );
    assert.equal(fs.readFileSync(path.join(other, 'kept.txt'), 'utf8'), 'original');
    // Control: once the path leads to the folder read from, exports beside the database are written.
    retarget(folder, read);
    await exporter().writeQueryResultFile(vscode.Uri.file(path.join(folder, 'beside.csv')), 'beside');
    assert.equal(fs.readFileSync(path.join(read, 'beside.csv'), 'utf8'), 'beside');
  });

  it('records no folder when the name in the folder and the entry it is followed to differ', { skip: NO_FILE_SYMLINKS }, async () => {
    // The lookups by path, as where the folder cannot be held before the read.
    (require('../../src/fileReplacementConfirmation') as typeof import('../../src/fileReplacementConfirmation')).readLocationHold.enabled = false;
    openByPath = 'memory';
    const base = fs.realpathSync.native(directory);
    const folder = path.join(base, 'db'), file = path.join(folder, 'items.db');
    fs.mkdirSync(folder);
    await fixture('db/items.db', 'value');
    const read = identity(file);
    fs.mkdirSync(path.join(base, 'other')); othersMayAdd(path.join(base, 'other')); fs.writeFileSync(path.join(base, 'other', 'kept.txt'), 'original');
    fs.mkdirSync(path.join(base, 'linked')); fs.symlinkSync(path.join(base, 'read', 'items.db'), path.join(base, 'linked', 'items.db'));
    // Puts one of the folders above at the folder path.
    let at: string | undefined;
    const put = (name: string) => {
      if (at === name) return;
      if (at !== undefined) fs.renameSync(folder, path.join(base, at));
      fs.renameSync(path.join(base, name), folder);
      at = name;
    };
    // Another folder at the folder path; the name a link to the file read
    // at one time and missing at another.
    let armed = false, names = 0;
    onLookup((looked, follows) => {
      if (!armed) return;
      if (looked === folder) put('other');
      if (looked === file && !follows) put(++names === 1 ? 'linked' : 'other');
    });
    afterRead = () => { fs.renameSync(folder, path.join(base, 'read')); put('other'); armed = true; };
    const document = await open(vscode.Uri.file(file));
    afterRead = undefined; armed = false;
    assert.deepEqual(document.openedFrom, { file: read });
    put('other');
    await assert.rejects(
      exporter().writeQueryResultFile(vscode.Uri.file(path.join(folder, 'kept.txt')), 'replacement'), /than when the database was opened/
    );
    assert.equal(fs.readFileSync(path.join(folder, 'kept.txt'), 'utf8'), 'original');
  });

  it('records the folder of a database opened by a name that is a link, and exports beside it after a save', { skip: NO_FILE_SYMLINKS }, async t => {
    openByPath = 'memory';
    const uri = await fixture('items.db', 'value');
    const alias = path.join(directory, 'alias.db');
    fs.symlinkSync(uri.fsPath, alias);
    const document = await open(vscode.Uri.file(alias));
    assert.deepEqual(document.openedFrom, { file: identity(uri.fsPath), folder: identity(directory) });
    const read = identity(alias);
    await document.hostBridge.updateCell('items', 1, 'name', 'edited');
    await document.save(token);
    if (identity(alias) === read) t.diagnostic('the save wrote into the file it had read');
    await exporter().writeQueryResultFile(vscode.Uri.file(path.join(directory, 'beside.csv')), 'beside');
    assert.equal(fs.readFileSync(path.join(directory, 'beside.csv'), 'utf8'), 'beside');
  });

  it('exports beside a database whose folder was not recorded, after a save replaced its file', async t => {
    // The lookups by path, as where the folder cannot be held before the read.
    (require('../../src/fileReplacementConfirmation') as typeof import('../../src/fileReplacementConfirmation')).readLocationHold.enabled = false;
    openByPath = 'memory';
    const uri = await fixture('unrecorded.db', 'value');
    const folder = fs.realpathSync.native(directory);
    // After the read, the first lookup of the folder fails: no folder is recorded.
    let armed = false, failed = false;
    onLookup(at => {
      if (!armed || failed || at !== folder) return;
      failed = true;
      throw Object.assign(new Error('lookup failed'), { code: 'EIO' });
    });
    afterRead = () => { armed = true; };
    const document = await open(uri);
    afterRead = undefined; armed = false;
    assert.equal(failed, true);
    const read = identity(uri.fsPath);
    assert.deepEqual(document.openedFrom, { file: read });
    // Control: before the save, exports beside it are written.
    await exporter().writeQueryResultFile(vscode.Uri.file(path.join(directory, 'before-save.csv')), 'before');
    await document.hostBridge.updateCell('items', 1, 'name', 'edited');
    await document.save(token);
    if (identity(uri.fsPath) === read) return t.skip('the save wrote into the file it had read');
    await exporter().writeQueryResultFile(vscode.Uri.file(path.join(directory, 'after-save.csv')), 'after');
    assert.equal(fs.readFileSync(path.join(directory, 'after-save.csv'), 'utf8'), 'after');
    assert.deepEqual(document.openedFrom, { file: identity(uri.fsPath) });
  });

  it('exports into the folder of an open database after a save replaced its file', async t => {
    openByPath = 'memory';
    const uri = await fixture('saved.db', 'value');
    const document = await open(uri);
    const read = identity(uri.fsPath);
    await document.hostBridge.updateCell('items', 1, 'name', 'edited');
    await document.save(token);
    if (identity(uri.fsPath) === read) return t.skip('the save wrote into the file it had read');
    await exporter().writeQueryResultFile(vscode.Uri.file(path.join(directory, 'after-save.csv')), 'saved');
    assert.equal(fs.readFileSync(path.join(directory, 'after-save.csv'), 'utf8'), 'saved');
  });

  it('exports beside a database whose folder was removed and made again as it was, under a folder others can rename in', { skip: process.platform === 'win32' }, async () => {
    openByPath = 'memory';
    const folder = path.join(directory, 'build');
    fs.mkdirSync(folder);
    fs.chmodSync(folder, 0o750);
    const uri = await fixture('build/items.db', 'value');
    const document = await open(uri);
    othersMayAdd(directory);
    try {
      // As a build that removes its output folder and makes it again.
      fs.rmSync(folder, { recursive: true });
      fs.mkdirSync(folder);
      fs.chmodSync(folder, 0o750);
      await exporter().writeQueryResultFile(vscode.Uri.file(path.join(folder, 'rows.csv')), 'rows');
      assert.equal(fs.readFileSync(path.join(folder, 'rows.csv'), 'utf8'), 'rows');
      // Made again for everyone to list: refused, and nothing is written there.
      fs.rmSync(folder, { recursive: true });
      fs.mkdirSync(folder);
      fs.chmodSync(folder, 0o755);
      await assert.rejects(
        exporter().writeQueryResultFile(vscode.Uri.file(path.join(folder, 'rows.csv')), 'rows'), /than when the database was opened/
      );
      assert.deepEqual(fs.readdirSync(folder), []);
      // Control: the document's own rows are what it holds.
      assert.equal(await value(document), 'value');
    } finally {
      fs.chmodSync(directory, 0o755);
    }
  });

  it('Save As refuses an open WASM destination with unsaved edits', async () => {
    const sourceUri = await fixture('source.db', 'copied value');
    const targetUri = await fixture('target.db', 'original target');
    const source = await open(sourceUri);
    const target = await open(targetUri);
    await target.hostBridge.updateCell('items', 1, 'name', 'unsaved target');
    const bytes = fs.readFileSync(targetUri.fsPath);

    await assert.rejects(() => provider.saveCustomDocumentAs(source, targetUri, token), /save|revert/i);

    assert.deepEqual(fs.readFileSync(targetUri.fsPath), bytes);
    assert.equal(await value(target), 'unsaved target');
    await events.at(-1)!.undo();
    assert.equal(await value(target), 'original target');
  });

  for (const aliasSide of ['destination', 'open document'] as const) {
    it(`Save As refreshes a destination reached through a symlink on the ${aliasSide}`, { skip: NO_FILE_SYMLINKS }, async () => {
      const sourceUri = await fixture('source.db', 'copied value');
      const targetUri = await fixture('target.db', 'original target');
      const aliasUri = vscode.Uri.file(path.join(directory, 'alias.db'));
      fs.symlinkSync(targetUri.fsPath, aliasUri.fsPath);
      const source = await open(sourceUri);
      const target = await open(aliasSide === 'destination' ? targetUri : aliasUri);
      const oldOperations = target.databaseOperations;

      await provider.saveCustomDocumentAs(source, aliasSide === 'destination' ? aliasUri : targetUri, token);

      assert.equal(await value(target), 'copied value');
      await assert.rejects(() => oldOperations.executeQuery(query), /closed/i);
      assert.equal(fs.lstatSync(aliasUri.fsPath).isSymbolicLink(), true);
      await target.hostBridge.updateCell('items', 1, 'name', 'target still owns edits');
      await target.save();
      assert.equal(await value(source), 'copied value');
    });
  }

  it('Save As refuses a dirty alias even when the literal destination document is clean', { skip: NO_FILE_SYMLINKS }, async () => {
    const sourceUri = await fixture('source.db', 'copied value');
    const targetUri = await fixture('target.db', 'original target');
    const aliasUri = vscode.Uri.file(path.join(directory, 'alias.db'));
    fs.symlinkSync(targetUri.fsPath, aliasUri.fsPath);
    const source = await open(sourceUri);
    const target = await open(targetUri);
    const alias = await open(aliasUri);
    await alias.hostBridge.updateCell('items', 1, 'name', 'unsaved alias');
    const bytes = fs.readFileSync(targetUri.fsPath);

    await assert.rejects(() => provider.saveCustomDocumentAs(source, targetUri, token), /unsaved changes/i);

    assert.deepEqual(fs.readFileSync(targetUri.fsPath), bytes);
    assert.equal(await value(target), 'original target');
    assert.equal(await value(alias), 'unsaved alias');
    assert.equal(fs.lstatSync(aliasUri.fsPath).isSymbolicLink(), true);
  });

  it('Save As pins the writer to the canonical destination whose handles were retired', { skip: NO_FILE_SYMLINKS }, async () => {
    const sourceUri = await fixture('source.db', 'copied value');
    const targetUri = await fixture('target.db', 'original target');
    const otherUri = await fixture('other.db', 'unrelated database');
    const aliasUri = vscode.Uri.file(path.join(directory, 'alias.db'));
    fs.symlinkSync(targetUri.fsPath, aliasUri.fsPath);
    const source = await open(sourceUri);
    const target = await open(targetUri);
    const other = await open(otherUri);
    const write = source.databaseOperations.writeToFile.bind(source.databaseOperations);
    mock.method(source.databaseOperations, 'writeToFile', async (...args: Parameters<typeof write>) => {
      fs.unlinkSync(aliasUri.fsPath);
      fs.symlinkSync(otherUri.fsPath, aliasUri.fsPath);
      return write(...args);
    });

    await provider.saveCustomDocumentAs(source, aliasUri, token);

    assert.equal(await value(target), 'copied value');
    assert.equal(await value(other), 'unrelated database');
    const onDisk = await engineFor(fs.readFileSync(otherUri.fsPath));
    assert.equal((await onDisk.executeQuery(query))[0].rows[0][0], 'unrelated database');
  });

  it('Save As refreshes every clean document for the same canonical destination', { skip: NO_FILE_SYMLINKS }, async () => {
    const sourceUri = await fixture('source.db', 'copied value');
    const targetUri = await fixture('target.db', 'original target');
    const aliasUri = vscode.Uri.file(path.join(directory, 'alias.db'));
    fs.symlinkSync(targetUri.fsPath, aliasUri.fsPath);
    const source = await open(sourceUri);
    const target = await open(targetUri);
    const alias = await open(aliasUri);
    const oldTarget = target.databaseOperations;
    const oldAlias = alias.databaseOperations;
    const write = source.databaseOperations.writeToFile.bind(source.databaseOperations);
    mock.method(source.databaseOperations, 'writeToFile', async (...args: Parameters<typeof write>) => {
      await assert.rejects(() => oldTarget.executeQuery(query), /closed/i);
      await assert.rejects(() => oldAlias.executeQuery(query), /closed/i);
      return write(...args);
    });

    await provider.saveCustomDocumentAs(source, targetUri, token);

    assert.equal(await value(target), 'copied value');
    assert.equal(await value(alias), 'copied value');
  });

  it('Save As waits for an alias that is still opening before replacing its bytes', { skip: NO_FILE_SYMLINKS }, async () => {
    const sourceUri = await fixture('source.db', 'copied value');
    const targetUri = await fixture('target.db', 'original target');
    const aliasUri = vscode.Uri.file(path.join(directory, 'alias.db'));
    fs.symlinkSync(targetUri.fsPath, aliasUri.fsPath);
    const source = await open(sourceUri);
    const opening = createDeferred<void>();
    const release = createDeferred<void>();
    deferOpen = async uri => {
      if (uri.fsPath === aliasUri.fsPath) { opening.resolve(); await release.promise; }
    };
    const pending = open(aliasUri);
    await opening.promise;
    const copying = provider.saveCustomDocumentAs(source, targetUri, token);
    // Yield through filesystem lookup without making the test depend on a timer.
    await fs.promises.stat(targetUri.fsPath);
    assert.equal(await value(source), 'copied value');
    release.resolve();
    const target = await pending;
    await copying;
    assert.equal(await value(target), 'copied value');
  });

  it('a failed alias reopen does not preserve another destination document\'s obsolete Undo', { skip: NO_FILE_SYMLINKS }, async () => {
    const sourceUri = await fixture('source.db', 'copied value');
    const targetUri = await fixture('target.db', 'original target');
    const aliasUri = vscode.Uri.file(path.join(directory, 'alias.db'));
    fs.symlinkSync(targetUri.fsPath, aliasUri.fsPath);
    const source = await open(sourceUri);
    const target = await open(targetUri);
    await target.hostBridge.updateCell('items', 1, 'name', 'saved target edit');
    const oldEdit = events.at(-1)!;
    await target.save();
    const alias = await open(aliasUri);
    const write = source.databaseOperations.writeToFile.bind(source.databaseOperations);
    mock.method(source.databaseOperations, 'writeToFile', async (...args: Parameters<typeof write>) => {
      const result = await write(...args); failOpenFor = aliasUri.fsPath; return result;
    });

    await assert.rejects(() => provider.saveCustomDocumentAs(source, targetUri, token), /saved.*destination could not be reopened/i);

    assert.equal(await value(target), 'copied value');
    await oldEdit.undo();
    assert.equal(await value(target), 'copied value');
    assert.equal(alias.isReadOnlyMode, true);
    failOpenFor = undefined;
    await alias.reloadFromDisk();
    assert.equal(await value(alias), 'copied value');
  });

  it('native Save As through a directory symlink reopens the existing destination handle', async () => {
    const sourceUri = await fixture('source.db', 'copied value');
    const targetUri = await fixture('target.db', 'original target');
    const aliasDirectory = path.join(directory, 'linked');
    fs.symlinkSync(directory, aliasDirectory, 'junction');
    const aliasUri = vscode.Uri.file(path.join(aliasDirectory, 'target.db'));
    nativeConnections = true;
    const source = await open(sourceUri);
    const target = await open(targetUri);
    const sourceBytes = fs.readFileSync(sourceUri.fsPath);

    await provider.saveCustomDocumentAs(source, aliasUri, token);

    assert.equal(await value(target), 'copied value');
    await target.hostBridge.updateCell('items', 1, 'name', 'native replacement edit');
    assert.equal(await value(target), 'native replacement edit');
    assert.deepEqual(fs.readFileSync(sourceUri.fsPath), sourceBytes);
    assert.equal(fs.lstatSync(aliasDirectory).isSymbolicLink(), true);
  });

  it('Save As drains an admitted destination edit before deciding whether its overlay can be replaced', async () => {
    const sourceUri = await fixture('source.db', 'copied value');
    const targetUri = await fixture('target.db', 'original target');
    const source = await open(sourceUri);
    const target = await open(targetUri);
    const release = createDeferred<void>();
    const admitted = createDeferred<void>();
    const replacementStarted = createDeferred<void>();
    const replace = target.replaceFromSaveAs.bind(target);
    mock.method(target, 'replaceFromSaveAs', (...args: Parameters<typeof replace>) => {
      replacementStarted.resolve(); return replace(...args);
    });
    const execute = target.databaseOperations.executeQuery.bind(target.databaseOperations);
    mock.method(target.databaseOperations, 'executeQuery', async (...args: Parameters<typeof execute>) => {
      if (args[0].startsWith('SELECT typeof(')) {
        admitted.resolve(); await release.promise;
      }
      return execute(...args);
    });
    const mutation = target.hostBridge.updateCell('items', 1, 'name', 'admitted target edit');
    await admitted.promise;
    const copying = provider.saveCustomDocumentAs(source, targetUri, token);
    const rejected = assert.rejects(copying, /unsaved changes/i);
    await replacementStarted.promise;
    await assert.rejects(() => target.runTrackedMutation(async () => {}), /Save As is in progress/);
    release.resolve(); await mutation; await rejected;
    assert.equal(await value(target), 'admitted target edit');
  });

  it('retires the destination connection before the replacement writer runs', async () => {
    const sourceUri = await fixture('source.db', 'copied value');
    const targetUri = await fixture('target.db', 'original target');
    const source = await open(sourceUri);
    const target = await open(targetUri);
    const oldOperations = target.databaseOperations;
    const write = source.databaseOperations.writeToFile.bind(source.databaseOperations);
    mock.method(source.databaseOperations, 'writeToFile', async (...args: Parameters<typeof write>) => {
      await assert.rejects(() => oldOperations.executeQuery(query), /closed/i);
      return write(...args);
    });
    await provider.saveCustomDocumentAs(source, targetUri, token);
    assert.equal(await value(target), 'copied value');
  });

  it('reopens a failed Save As destination without losing its prior saved Undo history', async () => {
    const sourceUri = await fixture('source.db', 'copied value');
    const targetUri = await fixture('target.db', 'original target');
    const source = await open(sourceUri);
    const target = await open(targetUri);
    await target.hostBridge.updateCell('items', 1, 'name', 'saved target edit');
    const oldEdit = events.at(-1)!;
    await target.save();
    const originalBytes = fs.readFileSync(targetUri.fsPath);
    mock.method(source.databaseOperations, 'writeToFile', async () => { throw new Error('Controlled writer failure'); });
    await assert.rejects(() => provider.saveCustomDocumentAs(source, targetUri, token), /Controlled writer failure/);
    assert.deepEqual(fs.readFileSync(targetUri.fsPath), originalBytes);
    assert.equal(await value(target), 'saved target edit');
    await oldEdit.undo(); assert.equal(await value(target), 'original target');
  });

  it('reports a committed Save As reopen failure and keeps the target read-only until Reload', async () => {
    const sourceUri = await fixture('source.db', 'copied value');
    const targetUri = await fixture('target.db', 'original target');
    const source = await open(sourceUri);
    const target = await open(targetUri);
    const write = source.databaseOperations.writeToFile.bind(source.databaseOperations);
    mock.method(source.databaseOperations, 'writeToFile', async (...args: Parameters<typeof write>) => {
      const result = await write(...args); failOpenFor = targetUri.fsPath; return result;
    });
    await assert.rejects(() => provider.saveCustomDocumentAs(source, targetUri, token), /saved.*destination could not be reopened/i);
    assert.equal(target.isReadOnlyMode, true);
    failOpenFor = undefined;
    await target.reloadFromDisk();
    assert.equal(target.isReadOnlyMode, false);
    assert.equal(await value(target), 'copied value');
  });

  it('publishes restored unsaved edits only after resolve, with sequential Undo and Redo', async () => {
    const uri = await fixture('restore.db', 'saved');
    const original = await open(uri);
    await original.hostBridge.updateCell('items', 1, 'name', 'first');
    await original.hostBridge.updateCell('items', 1, 'name', 'second');
    const openContext = await backupAndDispose(original);
    events = [];
    const restored = await open(uri, openContext);
    assert.equal(await value(restored), 'second');
    assert.equal(events.length, 0, 'openCustomDocument precedes VS Code document registration');

    await provider.resolveCustomEditor(restored, {} as vscode.WebviewPanel, token);
    assert.equal(events.length, 2, 'resolve must publish each restored applied unsaved edit');
    await provider.resolveCustomEditor(restored, {} as vscode.WebviewPanel, token);
    assert.equal(events.length, 2, 'split or recreated viewers must not duplicate Undo entries');
    await events[1].undo(); assert.equal(await value(restored), 'first');
    await events[0].undo(); assert.equal(await value(restored), 'saved');
    await events[0].redo(); assert.equal(await value(restored), 'first');
    await events[1].redo(); assert.equal(await value(restored), 'second');
  });

  it('keeps the saved checkpoint and pre-exit Redo branch out of the restored UI Undo stack', async () => {
    const uri = await fixture('restore.db', 'initial');
    const original = await open(uri);
    await original.hostBridge.updateCell('items', 1, 'name', 'checkpoint');
    await original.save();
    await original.hostBridge.updateCell('items', 1, 'name', 'pending');
    await original.hostBridge.updateCell('items', 1, 'name', 'undone before exit');
    await events.at(-1)!.undo();
    const openContext = await backupAndDispose(original);
    assert.equal(ModificationTracker.deserialize(backup).canStepForward, true);
    events = [];
    const restored = await open(uri, openContext);
    await provider.resolveCustomEditor(restored, {} as vscode.WebviewPanel, token);

    assert.equal(events.length, 1, 'the API can seed only applied edits after the saved checkpoint');
    assert.equal(await value(restored), 'pending');
    await events[0].undo(); assert.equal(await value(restored), 'checkpoint');
    await events[0].redo(); assert.equal(await value(restored), 'pending');
    await restored.backup(vscode.Uri.file(path.join(directory, 'lifecycle-backup')), token);
    assert.equal(ModificationTracker.deserialize(backup).canStepForward, true, 'unregistered Redo remains available to restore bookkeeping');
  });

  it('auto-commits the owning inactive WASM document through VS Code and keeps its Undo checkpoint', async () => {
    const uri = await fixture('inactive.db', 'before');
    const otherUri = await fixture('active.db', 'other database');
    const document = await open(uri);
    const other = await open(otherUri);
    const otherBytes = fs.readFileSync(otherUri.fsPath);
    let saved = createDeferred<void>();
    const save = mock.method(vscode.workspace, 'save', async (target: vscode.Uri) => {
      assert.equal(target.toString(), uri.toString());
      await provider.saveCustomDocument(document, token);
      saved.resolve();
      return target;
    });
    document.autoCommitEnabled = true;
    // No active viewer: imports and SQL workspaces keep their preview selected.
    await document.hostBridge.updateCell('items', 1, 'name', 'background edit');
    assert.equal(save.mock.callCount(), 1);
    await saved.promise;
    await document.backup(vscode.Uri.file(path.join(directory, 'checkpoint')), token);
    assert.equal(ModificationTracker.deserialize(backup).hasUncommittedChanges(), false);
    const persisted = await engineFor(fs.readFileSync(uri.fsPath));
    assert.equal((await persisted.executeQuery(query))[0].rows[0][0], 'background edit');
    assert.deepEqual(fs.readFileSync(otherUri.fsPath), otherBytes);
    assert.equal(await value(other), 'other database');

    saved = createDeferred<void>();
    await events.at(-1)!.undo(); await saved.promise;
    const independent = await engineFor(fs.readFileSync(uri.fsPath));
    assert.equal((await independent.executeQuery(query))[0].rows[0][0], 'before');
    assert.deepEqual(fs.readFileSync(otherUri.fsPath), otherBytes);
  });

  /**
   * The dirty bookkeeping of VS Code 1.145.0's custom-editor model
   * (workbench.desktop.main.js): Undo moves the cursor before it calls the
   * extension, whatever the callback does; an event without undo/redo is a
   * content change that only Save or Revert clears.
   */
  class HostDirtyModel {
    #edits: Edit[] = [];
    #index = -1;
    #savePoint = -1;
    #dirtyFromContentChange = false;
    constructor(source: Provider) {
      source.onDidChangeCustomDocument(event => {
        const edit = event as Partial<Edit>;
        if (typeof edit.undo === 'function' && typeof edit.redo === 'function') {
          this.#edits.splice(this.#index + 1, this.#edits.length, event as Edit);
          this.#index = this.#edits.length - 1;
        } else {
          this.#dirtyFromContentChange = true;
        }
      });
    }
    get dirty() {
      if (this.#dirtyFromContentChange) return true;
      return this.#edits.length > 0 ? this.#savePoint !== this.#index : false;
    }
    async undo() {
      if (this.#index < 0) return;
      const edit = this.#edits[this.#index];
      this.#index--;
      await edit.undo();
    }
    save() {
      this.#dirtyFromContentChange = false;
      this.#savePoint = this.#index;
    }
  }

  it('keeps the tab dirty when Undo is refused at an unsaved history barrier', async () => {
    const uri = await fixture('barrier.db', 'saved');
    const document = await open(uri);
    const host = new HostDirtyModel(provider);
    await document.hostBridge.setPragma('journal_mode', 'off');
    assert.equal(events.length, 1, 'the persistent PRAGMA is recorded as a barrier edit');
    assert.equal(host.dirty, true);

    await host.undo();
    assert.match(warnings()[0] ?? '', /cannot be undone/i);
    assert.equal((await document.getDesktopTestState()).dirty, true, 'the barrier edit is still unsaved');
    assert.equal(host.dirty, true, 'VS Code would close the tab without asking to save');

    await provider.saveCustomDocument(document, token);
    host.save();
    assert.equal(host.dirty, false);
  });

  it('lets an ordinary Undo back to the saved state leave the tab clean', async () => {
    const uri = await fixture('clean-undo.db', 'saved');
    const document = await open(uri);
    const host = new HostDirtyModel(provider);
    await document.hostBridge.updateCell('items', 1, 'name', 'unsaved');
    assert.equal(host.dirty, true);

    await host.undo();
    assert.equal(await value(document), 'saved');
    assert.equal(host.dirty, false);
    assert.equal(events.length, 1, 'a successful Undo sends VS Code nothing more');
  });

  function bundledNativeBinary(): boolean {
    const platformDir = process.platform === 'darwin'
      ? (process.arch === 'arm64' ? 'aarch64-macos' : 'x86_64-macos')
      : process.platform === 'linux'
        ? (process.arch === 'arm64' ? 'aarch64-linux-gnu' : 'x86_64-linux-gnu')
        : process.platform === 'win32' && process.arch === 'x64' ? 'x86_64-windows' : undefined;
    return !!platformDir && fs.existsSync(
      path.join('natives', platformDir, process.platform === 'win32' ? 'tjs.exe' : 'tjs')
    );
  }

  function warnings(): string[] {
    return (mockVscode.window.showWarningMessage as unknown as {
      mock: { calls: Array<{ arguments: unknown[] }> }
    }).mock.calls.map(call => String(call.arguments[0]));
  }

  // The tracker keeps 100 entries; the native engine has written every edit.
  async function nativeEdits(count: number) {
    nativeConnections = true;
    const uri = await fixture('native-history.db', 'saved');
    const document = await open(uri);
    for (let edit = 1; edit <= count; edit++) {
      await document.hostBridge.updateCell('items', 1, 'name', `edit ${edit}`);
    }
    return { uri, document };
  }

  it('native File Revert restores the saved value when history holds every unsaved edit', async t => {
    if (!bundledNativeBinary()) return t.skip('no bundled txiki binary for this platform');
    const { document } = await nativeEdits(100);
    await provider.revertCustomDocument(document, token);
    assert.equal(await value(document), 'saved');
    assert.deepEqual(warnings(), []);
  });

  it('native File Revert says it cannot restore the saved value once history dropped an unsaved edit', async t => {
    if (!bundledNativeBinary()) return t.skip('no bundled txiki binary for this platform');
    const { document } = await nativeEdits(101);
    await assert.rejects(async () => provider.revertCustomDocument(document, token), /cannot restore the saved database/i);
    assert.equal(await value(document), 'edit 101', 'a refused revert must change nothing');
    assert.equal(warnings().length, 1);
    assert.match(warnings()[0], /cannot restore the saved database.*nothing was reverted/i);
  });

  it('native File Revert after a hot-exit restore still knows history dropped an unsaved edit', async t => {
    if (!bundledNativeBinary()) return t.skip('no bundled txiki binary for this platform');
    const { uri, document } = await nativeEdits(101);
    const restored = await open(uri, await backupAndDispose(document));
    await assert.rejects(async () => provider.revertCustomDocument(restored, token), /cannot restore the saved database/i);
    assert.equal(await value(restored), 'edit 101');
    assert.equal(warnings().length, 1);
  });

  it('native Undo tells the user when an edit is no longer in history', async t => {
    if (!bundledNativeBinary()) return t.skip('no bundled txiki binary for this platform');
    const { document } = await nativeEdits(101);
    assert.equal(events.length, 101);
    for (const edit of [...events].reverse()) await edit.undo();
    assert.equal(await value(document), 'edit 1', 'the dropped edit stays in the file');
    assert.equal(warnings().length, 1);
    assert.match(warnings()[0], /no longer in the undo history.*not undone/i);
  });

  function setInstantCommit(value: string) {
    (vscode.workspace.getConfiguration as unknown as {
      mock: { mockImplementation(fn: () => vscode.WorkspaceConfiguration): void }
    }).mock.mockImplementation(() => ({
      get: (name: string, fallback: unknown) => name === 'instantCommit' ? value : fallback,
      inspect: () => undefined
    }) as unknown as vscode.WorkspaceConfiguration);
  }

  it('restores unsaved WebAssembly edits after instantCommit is switched on before the reload', async () => {
    const uri = await fixture('instant-commit.db', 'saved');
    const original = await open(uri);
    await original.hostBridge.updateCell('items', 1, 'name', 'unsaved');
    const openContext = await backupAndDispose(original);
    setInstantCommit('always');
    events = [];

    const restored = await open(uri, openContext);
    assert.equal(await value(restored), 'unsaved');
    await provider.resolveCustomEditor(restored, {} as vscode.WebviewPanel, token);
    assert.equal(events.length, 1, 'the restored edit must stay unsaved and undoable');
  });

  it('restores unsaved WebAssembly edits whose instant commit failed before the reload', async () => {
    setInstantCommit('always');
    mock.method(vscode.workspace, 'save', async () => undefined);
    const uri = await fixture('failed-instant-commit.db', 'saved');
    const original = await open(uri);
    assert.equal(original.autoCommitEnabled, true);
    await original.hostBridge.updateCell('items', 1, 'name', 'unsaved');
    assert.equal((await original.getDesktopTestState()).dirty, true);
    const openContext = await backupAndDispose(original);

    const restored = await open(uri, openContext);
    assert.equal(await value(restored), 'unsaved');
  });

  // A column without affinity stores REAL -0.0 as written (from SQLite 3.55 a
  // REAL, INTEGER or NUMERIC column does too). JSON writes -0 as 0.
  async function negativeZeroFixture() {
    const file = path.join(directory, 'negative-zero.db');
    const engine = await engineFor(null);
    await engine.executeQuery('CREATE TABLE items(id INTEGER PRIMARY KEY, amount DEFAULT -0.0)');
    await engine.executeQuery('INSERT INTO items VALUES(1, -0.0)');
    fs.writeFileSync(file, await engine.serializeDatabase());
    return vscode.Uri.file(file);
  }

  async function amounts(document: Document) {
    const result = await document.databaseOperations.executeQuery(
      'SELECT id, typeof(amount), amount FROM items ORDER BY id'
    );
    return result[0].rows.map(([id, storageClass, amount]) => [
      id, storageClass, Object.is(amount, -0) ? '-0' : amount
    ]);
  }

  it('restores an edit of a REAL -0.0 cell from a hot-exit backup and undoes it to -0.0', async () => {
    const uri = await negativeZeroFixture();
    const original = await open(uri);
    await original.hostBridge.updateCell('items', 1, 'amount', 2.5);
    const openContext = await backupAndDispose(original);
    events = [];

    const restored = await open(uri, openContext);
    assert.equal(restored.isReadOnlyMode, false, 'the restore must replay the edit, not refuse it');
    assert.deepEqual(await amounts(restored), [[1, 'real', 2.5]]);
    await provider.resolveCustomEditor(restored, {} as vscode.WebviewPanel, token);
    await events[0].undo();
    assert.deepEqual(await amounts(restored), [[1, 'real', '-0']]);
  });

  it('restores an inserted row holding REAL -0.0 from a hot-exit backup', async () => {
    const uri = await negativeZeroFixture();
    const original = await open(uri);
    await original.hostBridge.insertRow('items', { id: 2 });
    assert.deepEqual(await amounts(original), [[1, 'real', '-0'], [2, 'real', '-0']]);
    const openContext = await backupAndDispose(original);

    const restored = await open(uri, openContext);
    assert.deepEqual(await amounts(restored), [[1, 'real', '-0'], [2, 'real', '-0']]);
  });
});
