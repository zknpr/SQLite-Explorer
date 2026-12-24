import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';

import * as vscode from 'vscode';

declare function suite(title: string, body: () => void): void;
declare function test(title: string, body: () => void | Promise<void>): void;
declare function setup(body: () => void | Promise<void>): void;
declare function teardown(body: () => void | Promise<void>): void;
declare function suiteSetup(body: () => void | Promise<void>): void;
declare function suiteTeardown(body: () => void | Promise<void>): void;

type SqlValue = number | string | Uint8Array | null;

interface SqlJsDatabase {
  run(sql: string, params?: SqlValue[]): void;
  exec(sql: string): Array<{ columns: string[]; values: SqlValue[][] }>;
  export(): Uint8Array;
  close(): void;
}

interface SqlJsStatic {
  Database: new (data?: Uint8Array | ArrayBuffer) => SqlJsDatabase;
}

const initSqlJs = require('sql.js') as (config?: {
  locateFile?: (filename: string) => string;
}) => Promise<SqlJsStatic>;

type Backend = 'native' | 'wasm';
type Storage = 'native' | 'memory' | 'paged';
type CellValue = string | number | bigint | null | Uint8Array;

interface QueryResult {
  headers: string[];
  rows: CellValue[][];
}

interface DesktopDocumentState {
  documentId: string;
  uri: string;
  documentKey: string;
  referenceCount: number;
  engineKind: Backend;
  storage: Storage;
  readOnly: boolean;
  dirty: boolean;
  workerDisposeRequested: boolean;
  resolvedEditorCount: number;
}

interface DesktopTestApi {
  readonly version: 1;
  setBackend(backend: Backend): void;
  setPagedOpenThresholdBytes(thresholdBytes: number | undefined): void;
  setEditLimitMs(limitMs: number | undefined): void;
  answerQuestions(answers: Array<string | undefined> | undefined): void;
  questionsAsked(): string[];
  cancelProgressAfter(milliseconds: number | undefined): void;
  historyCallbacks(): { undoCalls: number; redoCalls: number };
  nativeRequestsLeftToV8(): number;
  /** The folder of the extension's storage on this machine. */
  readonly globalStorage: string;
  inspectDocument(uri: string): Promise<DesktopDocumentState | null>;
  inspectLifecycle(documentId: string): DesktopDocumentState | null;
  openCustomDocument(
    viewType: string,
    uri: string,
    backupId?: string
  ): Promise<{ handle: string; state: DesktopDocumentState }>;
  disposeCustomDocument(handle: string): Promise<void>;
  query(target: string, sql: string, params?: CellValue[]): Promise<QueryResult[]>;
  updateCell(
    target: string,
    table: string,
    rowId: string | number,
    column: string,
    value: CellValue
  ): Promise<string | number | void>;
  setPragma(target: string, pragma: string, value: CellValue): Promise<void>;
  deleteColumns(target: string, table: string, columns: string[]): Promise<unknown>;
  deleteRows(target: string, table: string, rowIds: Array<string | number>): Promise<unknown>;
  save(target: string): Promise<void>;
  revert(target: string): Promise<void>;
  backup(target: string, destination: string): Promise<string>;
  exportTable(
    target: string,
    destination: string,
    table: string,
    columns: string[],
    options: { format: 'csv' | 'json' | 'sql'; header?: boolean; includeTableName?: boolean }
  ): Promise<number>;
}

interface ExtensionExports {
  desktopTest?: DesktopTestApi;
}

interface Fixture {
  filePath: string;
  uri: vscode.Uri;
  originalBytes: Buffer;
}

/**
 * A file system of another scheme, kept in a folder of the test's own, as a
 * remote or virtual workspace gives VS Code. It records each write, and
 * whether it held only zeros.
 */
class FolderFileSystem implements vscode.FileSystemProvider {
  readonly #changes = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
  readonly onDidChangeFile = this.#changes.event;
  readonly writes: Array<{ name: string; length: number; onlyZeros: boolean }> = [];
  beforeWrite?: (name: string) => void;

  constructor(readonly root: string) {}

  #at(uri: vscode.Uri): string {
    return path.join(this.root, ...uri.path.split('/').filter(part => part !== ''));
  }

  #answer<T>(uri: vscode.Uri, step: () => T): T {
    try {
      return step();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') throw vscode.FileSystemError.FileNotFound(uri);
      if (code === 'EEXIST') throw vscode.FileSystemError.FileExists(uri);
      throw error;
    }
  }

  watch(): vscode.Disposable {
    return new vscode.Disposable(() => {});
  }

  stat(uri: vscode.Uri): vscode.FileStat {
    return this.#answer(uri, () => {
      const stats = fs.statSync(this.#at(uri));
      return {
        type: stats.isDirectory() ? vscode.FileType.Directory : vscode.FileType.File,
        ctime: Math.floor(stats.ctimeMs),
        mtime: Math.floor(stats.mtimeMs),
        size: stats.size
      };
    });
  }

  readDirectory(uri: vscode.Uri): [string, vscode.FileType][] {
    return this.#answer(uri, () => fs.readdirSync(this.#at(uri), { withFileTypes: true }).map(entry => [
      entry.name,
      entry.isDirectory() ? vscode.FileType.Directory : vscode.FileType.File
    ]));
  }

  createDirectory(uri: vscode.Uri): void {
    this.#answer(uri, () => fs.mkdirSync(this.#at(uri)));
  }

  readFile(uri: vscode.Uri): Uint8Array {
    return this.#answer(uri, () => fs.readFileSync(this.#at(uri)));
  }

  writeFile(uri: vscode.Uri, content: Uint8Array): void {
    const name = path.basename(this.#at(uri));
    this.writes.push({ name, length: content.byteLength, onlyZeros: content.every(byte => byte === 0) });
    this.beforeWrite?.(name);
    this.#answer(uri, () => fs.writeFileSync(this.#at(uri), content));
  }

  delete(uri: vscode.Uri): void {
    this.#answer(uri, () => fs.rmSync(this.#at(uri)));
  }

  rename(from: vscode.Uri, to: vscode.Uri, options: { overwrite: boolean }): void {
    this.#answer(to, () => {
      if (!options.overwrite && fs.existsSync(this.#at(to))) throw Object.assign(new Error('exists'), { code: 'EEXIST' });
      fs.renameSync(this.#at(from), this.#at(to));
    });
  }
}

const EXTENSION_ID = 'zknpr.sqlite-explorer';
const EXPECTED_VIEW_TYPES = ['sqlite-explorer.view', 'sqlite-explorer.option'] as const;
const DEFAULT_MAX_FILE_SIZE_MIB = 200;
const PAGED_TEST_THRESHOLD_BYTES = 64 * 1024;

let api: DesktopTestApi;
let SQL: SqlJsStatic;
let fixtureRoot: string;
let viewTypes: string[];
const directHandles = new Set<string>();

function sleep(milliseconds: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, milliseconds));
}

async function waitFor<T>(
  description: string,
  probe: () => T | undefined | null | false | Promise<T | undefined | null | false>,
  timeoutMilliseconds = 30_000
): Promise<T> {
  const deadline = Date.now() + timeoutMilliseconds;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const result = await probe();
      if (result) return result;
    } catch (error) {
      lastError = error;
    }
    await sleep(50);
  }
  const suffix = lastError instanceof Error ? `: ${lastError.message}` : '';
  throw new Error(`Timed out waiting for ${description}${suffix}`);
}

function customTabs(uri?: vscode.Uri): vscode.Tab[] {
  return vscode.window.tabGroups.all.flatMap(group => group.tabs).filter(tab => {
    if (!(tab.input instanceof vscode.TabInputCustom)) return false;
    return uri === undefined || tab.input.uri.toString() === uri.toString();
  });
}

function findCustomTab(uri: vscode.Uri, viewType: string): vscode.Tab | undefined {
  return customTabs(uri).find(tab => {
    const input = tab.input as vscode.TabInputCustom;
    return input.viewType === viewType;
  });
}

async function closeCustomTab(uri: vscode.Uri, viewType: string): Promise<void> {
  // TabGroups.close validates object identity against its current tab model.
  // Re-resolve immediately before closing: opening/resolving another editor can
  // replace the API snapshot while leaving the same visible tab alive.
  const tab = findCustomTab(uri, viewType);
  assert.ok(tab, `Custom editor tab disappeared before close: ${viewType}`);
  assert.equal(await vscode.window.tabGroups.close(tab), true, 'VS Code refused to close the custom-editor tab');
}

async function closeAllCustomTabs(): Promise<void> {
  const tabs = customTabs();
  if (tabs.length > 0) {
    assert.equal(await vscode.window.tabGroups.close(tabs), true, 'VS Code refused to close test tabs');
  }
  await waitFor('the document registry to empty', async () => {
    for (const tab of customTabs()) {
      const input = tab.input as vscode.TabInputCustom;
      if (await api.inspectDocument(input.uri.toString())) return false;
    }
    return true;
  });
}

async function setMaxFileSize(mebibytes: number): Promise<void> {
  await vscode.workspace.getConfiguration('sqliteExplorer').update(
    'maxFileSize',
    mebibytes,
    vscode.ConfigurationTarget.Workspace
  );
  assert.equal(
    vscode.workspace.getConfiguration('sqliteExplorer').get<number>('maxFileSize'),
    mebibytes
  );
}

function createFixture(name: string, options: { large?: boolean; exportCases?: boolean } = {}): Fixture {
  const database = new SQL.Database();
  database.run('CREATE TABLE items (id INTEGER PRIMARY KEY, value TEXT NOT NULL)');
  database.run('INSERT INTO items VALUES (?, ?)', [1, 'original']);

  if (options.large) {
    database.run('CREATE TABLE padding (payload BLOB NOT NULL)');
    database.run('INSERT INTO padding VALUES (zeroblob(131072))');
  }

  if (options.exportCases) {
    database.run(
      'CREATE TABLE export_cases (id INTEGER, payload BLOB, nul_text TEXT)'
    );
    database.run(
      'INSERT INTO export_cases VALUES (?, ?, CAST(? AS TEXT))',
      [
        1,
        new Uint8Array([0, 1, 2, 253, 254, 255]),
        new TextEncoder().encode('before\0after')
      ]
    );
  }

  const filePath = path.join(fixtureRoot, `${name}.sqlite`);
  const originalBytes = Buffer.from(database.export());
  database.close();
  fs.writeFileSync(filePath, originalBytes, { flag: 'wx' });
  return { filePath, uri: vscode.Uri.file(filePath), originalBytes };
}

function queryFile(filePath: string, sql: string): SqlValue[][] {
  const database = new SQL.Database(new Uint8Array(fs.readFileSync(filePath)));
  try {
    return database.exec(sql)[0]?.values ?? [];
  } finally {
    database.close();
  }
}

async function openDirect(
  fixture: Fixture,
  backupId?: string
): Promise<{ handle: string; state: DesktopDocumentState }> {
  const opened = await api.openCustomDocument(viewTypes[0], fixture.uri.toString(), backupId);
  directHandles.add(opened.handle);
  return opened;
}

async function disposeDirect(handle: string): Promise<void> {
  await api.disposeCustomDocument(handle);
  directHandles.delete(handle);
}

function assertSingleValue(results: QueryResult[], expected: CellValue): void {
  assert.deepEqual(results[0]?.rows, [[expected]]);
}

function cellUri(state: DesktopDocumentState, column: string): vscode.Uri {
  const uriPath = [state.documentKey, 'items', '-', '1', `${column}.txt`]
    .map(part => encodeURIComponent(part))
    .join('/');
  return vscode.Uri.from({ scheme: 'sqlite-explorer', path: `/${uriPath}` });
}

/**
 * Run VS Code's own Undo command. A refused Undo awaits its warning, and a
 * notification without actions settles only when it closes, so close
 * notifications until the command returns.
 */
async function undoThroughVsCode(command: 'undo' | 'redo' = 'undo'): Promise<void> {
  let settled = false;
  const undo = Promise.resolve(vscode.commands.executeCommand(command)).finally(() => { settled = true; });
  await waitFor(`VS Code ${command} to return`, async () => {
    if (!settled) await vscode.commands.executeCommand('notifications.clearAll');
    return settled;
  });
  await undo;
}

/**
 * A table whose expression index costs about a millisecond a row to build, so
 * that putting back a dropped column outlasts a short edit limit.
 */
function createSlowFixture(name: string, bytesPerRow = 1_000_000): Fixture {
  const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
  const filePath = path.join(fixtureRoot, `${name}.sqlite`);
  const database = new DatabaseSync(filePath);
  database.exec(`CREATE TABLE slow(id INTEGER PRIMARY KEY, n INTEGER, c INTEGER);
    WITH RECURSIVE s(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM s WHERE i < 1200) INSERT INTO slow(n, c) SELECT i, i * 7 FROM s;
    CREATE INDEX slow_cost ON slow(length(hex(zeroblob(${bytesPerRow} + n))));`);
  database.close();
  return { filePath, uri: vscode.Uri.file(filePath), originalBytes: fs.readFileSync(filePath) };
}

/** Whether the table `slow` of the document has the column `c`. */
async function hasColumnC(target: string): Promise<boolean> {
  const rows = (await api.query(target, "SELECT count(*) FROM pragma_table_info('slow') WHERE name = 'c'"))[0].rows;
  return Number(rows[0][0]) === 1;
}

const RUN_AGAIN = 'Run Without a Time Limit';

/** Record every dirty value VS Code reports for one custom-editor tab. */
function recordTabDirtyStates(uri: vscode.Uri, viewType: string): { states: boolean[]; dispose(): void } {
  const states: boolean[] = [];
  const subscription = vscode.window.tabGroups.onDidChangeTabs(() => {
    const tab = findCustomTab(uri, viewType);
    if (tab && states.at(-1) !== tab.isDirty) states.push(tab.isDirty);
  });
  return { states, dispose: () => subscription.dispose() };
}

/**
 * The lines SQLite Explorer has written to its output channel in this
 * session, from the file this editor keeps the channel in (the newest
 * session under the logs of the user data folder its storage is in).
 */
function outputLines(): string[] {
  const logs = path.join(path.resolve(api.globalStorage, '..', '..', '..'), 'logs');
  const session = path.join(logs, fs.readdirSync(logs).sort().at(-1) ?? '');
  const lines: string[] = [];
  for (const window of fs.readdirSync(session).filter(name => name.startsWith('window'))) {
    const host = path.join(session, window, 'exthost');
    if (!fs.existsSync(host)) continue;
    for (const folder of fs.readdirSync(host).filter(name => name.startsWith('output_logging_'))) {
      for (const name of fs.readdirSync(path.join(host, folder)).filter(name => name.endsWith('SQLite Explorer.log'))) {
        lines.push(...fs.readFileSync(path.join(host, folder, name), 'utf8').split('\n'));
      }
    }
  }
  return lines;
}

function assertFileBytes(filePath: string, expected: string): void {
  assert.deepEqual(fs.readFileSync(filePath), Buffer.from(expected, 'utf8'));
}

// The runner checks the version an application's files state before it
// launches it; this checks the editor that runs the suite, before any test.
// A failure here skips every test.
suiteSetup(() => {
  const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
  const memory = new DatabaseSync(':memory:');
  let sqliteVersion: string;
  try {
    sqliteVersion = (memory.prepare('SELECT sqlite_version() AS v').get() as { v: string }).v;
  } finally {
    memory.close();
  }
  console.log(`[Desktop tests] Running in VS Code ${vscode.version}: Electron ${process.versions.electron}, `
    + `Node ${process.versions.node}, V8 ${process.versions.v8}, SQLite ${sqliteVersion}`);
  const verified = process.env.SQLITE_EXPLORER_DESKTOP_VSCODE_VERSION;
  assert.ok(verified, 'the runner names the VS Code version it verified in SQLITE_EXPLORER_DESKTOP_VSCODE_VERSION');
  assert.equal(vscode.version, verified, 'the editor running the suite is the version the runner verified');
});

suite('SQLite Explorer desktop extension-host matrix', () => {
  suiteSetup(async () => {
    const extension = vscode.extensions.getExtension<ExtensionExports>(EXTENSION_ID);
    assert.ok(extension, `${EXTENSION_ID} was not loaded as the extension under development`);
    const exports = await extension.activate();
    assert.equal(extension.isActive, true);
    assert.ok(exports.desktopTest, 'Test-host activation did not expose the desktop test API');
    assert.equal(exports.desktopTest.version, 1);
    api = exports.desktopTest;

    viewTypes = (extension.packageJSON.contributes?.customEditors ?? []).map(
      (editor: { viewType: string }) => editor.viewType
    );
    assert.deepEqual(viewTypes, EXPECTED_VIEW_TYPES);
    assert.equal(vscode.workspace.isTrusted, true, 'runner must disable Workspace Trust restrictions');

    const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    assert.ok(workspaceRoot, 'desktop test runner did not open its temporary workspace');
    fixtureRoot = fs.mkdtempSync(path.join(workspaceRoot, 'runtime-fixtures-'));

    SQL = await initSqlJs({
      locateFile: filename => path.join(extension.extensionPath, 'node_modules', 'sql.js', 'dist', filename)
    });
  });

  suiteTeardown(async () => {
    // Every request to the native engine is written by the extension itself, in the format the
    // engine reads, so that this editor's own runtime cannot change it (`nativeRequestFormat.ts`).
    assert.strictEqual(api.nativeRequestsLeftToV8(), 0, 'no request to the native engine was left to the editor to write');
    for (const handle of [...directHandles]) {
      await disposeDirect(handle);
    }
    await closeAllCustomTabs();
    api.setPagedOpenThresholdBytes(undefined);
    await setMaxFileSize(DEFAULT_MAX_FILE_SIZE_MIB);
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
  });

  // Where the system has no path through a descriptor for a save's file, a helper process makes
  // it (`makeFileInside` in src/insideDirectory.ts). That
  // process is the editor's own runtime told to run as Node, which only the real extension host shows.
  // It is given its values as JSON on its input.
  test('the editor\'s runtime runs as Node for a child that is told to, with its input', () => {
    const { spawnSync } = require('node:child_process') as typeof import('node:child_process');
    assert.ok(process.versions.electron, 'this suite runs in the editor\'s extension host');
    const env: NodeJS.ProcessEnv = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
    delete env.NODE_OPTIONS;
    const answer = spawnSync(
      process.execPath,
      ['-e', "const v=JSON.parse(require('fs').readFileSync(0,'utf8'));process.stdout.write([typeof process.chdir, String(Boolean(process.versions.electron)), ...v].join(' '))"],
      { env, encoding: 'utf8', input: JSON.stringify(['one', 'two words']), stdio: ['pipe', 'pipe', 'pipe'], timeout: 20_000 }
    );
    assert.equal(answer.error, undefined);
    assert.equal(answer.status, 0, answer.stderr);
    assert.equal(answer.stdout, 'function true one two words');
  });

  // A save's SQLite work that the bundled runtime does not do runs in a child of the save's own
  // (src/saveChildHost.ts): the editor's runtime told to run as Node, on out/save-child.cjs, which
  // needs its node:sqlite. POSIX only: Windows makes that work in the extension host.
  test('the editor\'s runtime runs a save\'s child, which asks SQLite about a journal and holds a lock until it is let go', () => {
    if (process.platform === 'win32') return;
    const { spawnSync } = require('node:child_process') as typeof import('node:child_process');
    const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
    const extension = vscode.extensions.getExtension(EXTENSION_ID);
    assert.ok(extension);
    const env: NodeJS.ProcessEnv = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
    delete env.NODE_OPTIONS;
    const filePath = path.join(fixtureRoot, 'save-child.db');
    const seed = new DatabaseSync(filePath);
    seed.exec('CREATE TABLE t (v); INSERT INTO t VALUES (1)');
    seed.close();
    const { dev, ino } = fs.statSync(filePath, { bigint: true });
    const settings = { knowledge: null, tools: 'own', platform: process.platform };
    const answer = spawnSync(process.execPath, [path.join(extension.extensionPath, 'out', 'save-child.cjs')], {
      env, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 20_000,
      input: [
        JSON.stringify({ recovery: filePath, settings }),
        JSON.stringify({ lock: filePath, dev: String(dev), ino: String(ino), settings }),
        'held', 'release', ''
      ].join('\n')
    });
    assert.equal(answer.error, undefined);
    assert.equal(answer.status, 0, answer.stderr);
    // The lock and each held answer say what lies beside the file (`besideHere` in src/saveChild.ts):
    // null here, where the request names no folder for the child to enter.
    assert.deepEqual(answer.stdout.split('\n').filter(line => line !== '').map(line => JSON.parse(line)), [
      { started: true }, { pending: false }, { locked: true, beside: null }, { held: true, beside: null }, { released: true }
    ]);
  });

  // A save asks the editor's own SQLite, on a read-only connection, whether the rollback journal
  // beside a file needs recovering (`assertJournalRecoverable` in src/pagedWritableSave.ts). Each
  // editor ships its own SQLite; this checks that the one it runs answers with code 776.
  test('the editor\'s SQLite refuses a read-only read beside a hot rollback journal with code 776', () => {
    const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
    const memory = new DatabaseSync(':memory:');
    const version = (memory.prepare('SELECT sqlite_version() AS version').get() as { version: string }).version;
    memory.close();
    console.log(`[Desktop tests] VS Code ${vscode.version}, Electron ${process.versions.electron}, Node ${process.versions.node}, SQLite ${version}`);
    const filePath = path.join(fixtureRoot, 'hot-journal.db');
    const seed = new DatabaseSync(filePath);
    seed.exec('CREATE TABLE t (v); INSERT INTO t VALUES (1)');
    seed.close();
    const journal = Buffer.alloc(1024);
    journal[0] = 1;
    fs.writeFileSync(`${filePath}-journal`, journal);
    const reader = new DatabaseSync(filePath, { readOnly: true });
    try {
      assert.throws(() => reader.prepare('PRAGMA schema_version').get(), (error: unknown) => {
        assert.equal((error as { errcode?: unknown }).errcode, 776, String(error));
        return true;
      });
    } finally {
      reader.close();
    }
    assert.deepEqual(fs.readFileSync(`${filePath}-journal`), journal, 'the read-only connection recovers nothing');
  });

  // A database whose rollback journal names a transaction across several databases opens
  // read-only from a copy that a child of the editor's own runtime, told to run as Node, rolls
  // back with the editor's SQLite (src/recoveredView.ts); the file and its journal stay as they are.
  test('a database whose rollback journal names a transaction across several databases opens read-only, as it was before that transaction', async () => {
    const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
    const { spawnSync } = require('node:child_process') as typeof import('node:child_process');
    const folder = fs.mkdtempSync(path.join(fs.realpathSync.native(fixtureRoot), 'several-'));
    const filePath = path.join(folder, 'main.db');
    const seed = new DatabaseSync(filePath);
    seed.exec("PRAGMA page_size = 1024; PRAGMA journal_mode = DELETE; CREATE TABLE items(id INTEGER PRIMARY KEY, name TEXT); "
      + "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 200) INSERT INTO items SELECT i, 'before-' || i || '-' || hex(randomblob(40)) FROM n;");
    const names = "SELECT group_concat(name, char(10)) AS names FROM (SELECT name FROM items ORDER BY id)";
    const committed = (seed.prepare(names).get() as { names: string }).names;
    seed.close();
    const env: NodeJS.ProcessEnv = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
    delete env.NODE_OPTIONS;
    const stopped = spawnSync(process.execPath, ['-e', [
      "const { DatabaseSync } = require('node:sqlite');",
      'const db = new DatabaseSync(process.argv[1]);',
      "db.exec(\"PRAGMA cache_size = 2; BEGIN; UPDATE items SET name = 'after-' || id || '-' || hex(randomblob(40));\");",
      "process.kill(process.pid, 'SIGKILL');"
    ].join('\n'), filePath], { env, encoding: 'utf8', timeout: 20_000 });
    assert.equal(stopped.signal, 'SIGKILL', stopped.stderr);
    assert.notEqual(fs.readFileSync(`${filePath}-journal`)[0], 0, 'the transaction left a hot journal');
    // The journal's record names the super-journal, as SQLite writes one.
    const superJournal = `${filePath}-mj0A1B2C9F1`;
    fs.writeFileSync(superJournal, `${filePath}-journal\0`);
    const name = Buffer.from(superJournal, 'utf8');
    const record = Buffer.alloc(name.length + 20);
    record.writeUInt32BE(Math.floor(0x40000000 / 1024) + 1, 0);
    name.copy(record, 4);
    record.writeUInt32BE(name.length, name.length + 4);
    record.writeUInt32BE(name.reduce((sum, byte) => (sum + byte) >>> 0, 0), name.length + 8);
    Buffer.from([0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7]).copy(record, name.length + 12);
    fs.appendFileSync(`${filePath}-journal`, record);
    const files = [filePath, `${filePath}-journal`, superJournal];
    const before = files.map(file => fs.readFileSync(file).toString('base64'));

    const uri = vscode.Uri.file(filePath);
    await vscode.commands.executeCommand('vscode.openWith', uri, viewTypes[0], vscode.ViewColumn.One);
    const state = await waitFor('the view of the database', () => api.inspectDocument(uri.toString()));
    assert.equal(state.readOnly, true);
    assert.equal(state.engineKind, 'wasm');
    assert.deepEqual((await api.query(uri.toString(), names))[0].rows, [[committed]]);
    await closeAllCustomTabs();
    assert.deepEqual(files.map(file => fs.readFileSync(file).toString('base64')), before, 'the file, its journal and the super-journal are as they were');
  });

  // A database moved into a folder that hands write on the files made in it to another account: the
  // log another program then writes beside it lets that account write it, which the native engine does
  // not use (natives/native-worker.js, WRITERS_REASON). The WebAssembly engine reads the main file alone.
  test('a database whose log another program is writing, in a folder that hands write on it to another account, opens read-only without those changes, says how to open it for edits, and opens for edits once that program has closed it', async () => {
    if (process.platform !== 'darwin') return;
    const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
    const { execFileSync } = require('node:child_process') as typeof import('node:child_process');
    const root = fs.realpathSync.native(fixtureRoot);
    const folder = fs.mkdtempSync(path.join(root, 'handed-'));
    execFileSync('/bin/chmod', ['+a', 'user:nobody allow write,append,file_inherit,only_inherit', folder]);
    const made = path.join(fs.mkdtempSync(path.join(root, 'made-')), 'moved.db');
    const seed = new DatabaseSync(made);
    seed.exec("CREATE TABLE items(id INTEGER PRIMARY KEY, name TEXT); INSERT INTO items VALUES (1, 'value');");
    seed.close();
    fs.chmodSync(made, 0o644);
    const filePath = path.join(folder, 'moved.db');
    fs.renameSync(made, filePath);
    const names = 'SELECT group_concat(name, char(10)) AS names FROM (SELECT name FROM items ORDER BY id)';
    const uri = vscode.Uri.file(filePath);
    const holder = new DatabaseSync(filePath);
    try {
      holder.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; INSERT INTO items VALUES (2, 'in the log');");
      assert.ok(fs.statSync(`${filePath}-wal`).size > 32, 'the log holds the second row');
      await vscode.commands.executeCommand('vscode.openWith', uri, viewTypes[0], vscode.ViewColumn.One);
      const state = await waitFor('the read-only open', () => api.inspectDocument(uri.toString()));
      assert.equal(state.readOnly, true);
      assert.equal(state.engineKind, 'wasm');
      assert.deepEqual((await api.query(uri.toString(), names))[0].rows, [['value']]);
      const said = await waitFor('the output line of the open', () => outputLines().find(line => line.includes('moved.db: its write-ahead log holds changes the WebAssembly engine cannot read')));
      assert.match(said, /the native engine does not use 'moved\.db-(?:wal|shm)', so the database opens read-only from its main file, without those changes\. If a program has the database open, close it, then reopen the database here\. If none has, open the database once with the program that wrote it, or give 'moved\.db-(?:wal|shm)' the same permissions as the database and none inherited from its folder, then reopen it here\.$/);
      assert.equal(outputLines().some(line => line.includes('moved.db: uncheckpointed WAL data')), false, 'no advice to checkpoint');
      await closeAllCustomTabs();
    } finally {
      holder.close();
    }
    // With that program closed, the database opens for edits, with every row.
    assert.equal(fs.existsSync(`${filePath}-wal`), false, 'the last connection to close removed the log');
    await vscode.commands.executeCommand('vscode.openWith', uri, viewTypes[0], vscode.ViewColumn.One);
    const reopened = await waitFor('the open for edits', () => api.inspectDocument(uri.toString()));
    assert.equal(reopened.readOnly, false);
    assert.equal(reopened.engineKind, 'native');
    assert.deepEqual((await api.query(uri.toString(), names))[0].rows, [['value\nin the log']]);
    await closeAllCustomTabs();
  });

  // A save onto an existing database takes SQLite's lock through the bundled runtime
  // (src/runtimeWriteLock.ts, natives/write-lock.js), started from the extension host.
  test('the bundled runtime started from the extension host holds a database\'s lock until it is let go', async () => {
    const extension = vscode.extensions.getExtension(EXTENSION_ID);
    assert.ok(extension);
    const platformDirectory = ({ darwin: { arm64: 'aarch64-macos', x64: 'x86_64-macos' }, linux: { arm64: 'aarch64-linux-gnu', x64: 'x86_64-linux-gnu' }, win32: { x64: 'x86_64-windows', arm64: 'x86_64-windows' } } as Record<string, Record<string, string>>)[process.platform]?.[process.arch];
    assert.ok(platformDirectory, 'a runtime is bundled for this platform');
    const binary = path.join(extension.extensionPath, 'natives', platformDirectory, process.platform === 'win32' ? 'tjs.exe' : 'tjs');
    const library = path.join(path.dirname(binary), `query-plan.${process.platform === 'darwin' ? 'dylib' : process.platform === 'win32' ? 'dll' : 'so'}`);
    const filePath = path.join(fixtureRoot, 'runtime-lock.db');
    const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
    const seed = new DatabaseSync(filePath);
    seed.exec('CREATE TABLE t (v); INSERT INTO t VALUES (1)');
    seed.close();
    const writable = (): boolean => {
      const other = new DatabaseSync(filePath);
      try {
        other.exec('PRAGMA busy_timeout = 0; BEGIN IMMEDIATE; ROLLBACK');
        return true;
      } catch {
        return false;
      } finally {
        other.close();
      }
    };

    const { spawn } = require('node:child_process') as typeof import('node:child_process');
    const env: NodeJS.ProcessEnv = {};
    for (const key of process.platform === 'win32' ? ['SystemRoot', 'TEMP', 'TMP', 'PATH', 'PATHEXT'] : ['HOME', 'TMPDIR']) {
      if (process.env[key] !== undefined) env[key] = process.env[key];
    }
    const child = spawn(binary, ['run', path.join(extension.extensionPath, 'natives', 'write-lock.js')], { stdio: ['pipe', 'pipe', 'pipe'], env, windowsHide: true });
    const lines: string[] = [];
    let text = '';
    child.stdout!.setEncoding('utf8');
    child.stdout!.on('data', (chunk: string) => {
      text += chunk;
      for (let end; (end = text.indexOf('\n')) !== -1; text = text.slice(end + 1)) lines.push(text.slice(0, end));
    });
    const exited = new Promise<number | null>(resolve => child.once('close', code => resolve(code)));
    const answer = (count: number) => waitFor(`answer ${count}`, () => lines.length >= count && JSON.parse(lines[count - 1]) as Record<string, unknown>, 20_000);

    child.stdin!.write(JSON.stringify({ path: filePath, library }) + '\n');
    assert.deepEqual(await answer(1), { started: true });
    const opened = await answer(2);
    const stats = fs.statSync(filePath, { bigint: true });
    const [device, inode] = String(opened.opened).split(':').map(BigInt);
    assert.equal(inode, BigInt.asUintN(64, stats.ino), JSON.stringify(opened));
    if (process.platform !== 'win32') assert.equal(device, BigInt.asUintN(64, stats.dev));
    // What lies beside the file in the folder the runtime holds (`besideHere` in natives/write-lock.js):
    // no log and no journal; null on Windows, where no folder is held.
    const beside = process.platform === 'win32' ? null : { journal: 'none', wal: 'none' };
    child.stdin!.write('lock\n');
    assert.deepEqual(await answer(3), { locked: true, beside });
    assert.equal(writable(), false, 'the runtime holds the lock');
    child.stdin!.write('held\n');
    assert.deepEqual(await answer(4), { held: true, beside });
    child.stdin!.end('release\n');
    assert.deepEqual(await answer(5), { released: true });
    assert.equal(await exited, 0);
    assert.equal(writable(), true, 'the lock is let go');
  });

  for (const backend of ['native', 'wasm'] as const) {
    suite(`backend=${backend}`, () => {
      setup(async () => {
        await closeAllCustomTabs();
        api.setPagedOpenThresholdBytes(undefined);
        await setMaxFileSize(DEFAULT_MAX_FILE_SIZE_MIB);
        api.setBackend(backend);
      });

      teardown(async () => {
        for (const handle of [...directHandles]) {
          await disposeDirect(handle);
        }
        await closeAllCustomTabs();
        api.setPagedOpenThresholdBytes(undefined);
        await setMaxFileSize(DEFAULT_MAX_FILE_SIZE_MIB);
      });

      test('SQL workspace commands run a selected query in the real extension host', async () => {
        const fixture = createFixture(`query-workspace-${backend}`);
        await openDirect(fixture);
        await vscode.commands.executeCommand('sqlite-explorer.newQuery');
        const editor = vscode.window.activeTextEditor;
        assert.ok(editor);
        assert.equal(editor.document.languageId, 'sql');
        await editor.edit(edit => edit.replace(new vscode.Range(0, 0, editor.document.lineCount, 0), 'SELECT 42 AS selected;\nSELECT 99 AS ignored;\n'));
        editor.selection = new vscode.Selection(0, 0, 0, 'SELECT 42 AS selected;'.length);
        const queryDocument = editor.document;
        try {
          await vscode.commands.executeCommand('sqlite-explorer.runQuery');
          const result = vscode.window.activeTextEditor?.document;
          assert.equal(result?.uri.scheme, 'sqlite-query-result');
          assert.match(result!.getText(), /"42"/);
          assert.doesNotMatch(result!.getText(), /"99"/);
          assert.match(result!.getText(), /1 row \|/);
        } finally {
          await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
          await vscode.window.showTextDocument(queryDocument);
          await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
        }
      });

      test('SQL result documents cap displayed rows and explain queries through the shipped command', async () => {
        const fixture = createFixture(`query-limits-${backend}`);
        await openDirect(fixture);
        const queryPath = path.join(fixtureRoot, `query-limits-${backend}.sql`);
        fs.writeFileSync(queryPath, 'WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<1001) SELECT x AS sequence FROM n;');
        const document = await vscode.workspace.openTextDocument(vscode.Uri.file(queryPath));
        await vscode.window.showTextDocument(document);
        try {
          await vscode.commands.executeCommand('sqlite-explorer.runQuery');
          const result = vscode.window.activeTextEditor?.document;
          assert.equal(result?.uri.scheme, 'sqlite-query-result');
          const text = result!.getText();
          assert.match(text, /1000 rows.*TRUNCATED at 1000 rows/);
          // VS Code normalizes the provider's mixed metadata/CSV line endings.
          const csv = text.replace(/\r\n/g, '\n').split('\n\n')[1].split('\n');
          assert.equal(csv.length, 1001, 'the CSV contains one header and exactly 1000 displayed rows');
          assert.equal(csv[0], '"sequence"'); assert.equal(csv[1000], '"1000"');
          assert.ok((await vscode.commands.getCommands(true)).includes('sqlite-explorer.explainQuery'));
          await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
          await vscode.window.showTextDocument(document);
          await vscode.commands.executeCommand('sqlite-explorer.explainQuery');
          const plan = vscode.window.activeTextEditor?.document;
          assert.equal(plan?.uri.scheme, 'sqlite-query-result');
          assert.match(plan!.getText(), /Query plan/);
          assert.match(plan!.getText(), /RECURSIVE STEP/);
        } finally {
          await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
          await vscode.window.showTextDocument(document);
          await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
        }
      });

      test('[row 1] real custom-editor open resolves, registers, and tears down its document worker', async () => {
        const fixture = createFixture(`lifecycle-${backend}`);
        await vscode.commands.executeCommand(
          'vscode.openWith',
          fixture.uri,
          viewTypes[0],
          vscode.ViewColumn.One
        );

        const tab = await waitFor('the real custom editor tab', () => findCustomTab(fixture.uri, viewTypes[0]));
        const input = tab.input as vscode.TabInputCustom;
        assert.equal(input.viewType, viewTypes[0]);

        const state = await waitFor('the registered and resolved DatabaseDocument', async () => {
          const candidate = await api.inspectDocument(fixture.uri.toString());
          return candidate?.resolvedEditorCount === 1 ? candidate : undefined;
        });
        assert.equal(state.referenceCount, 1);
        assert.equal(state.engineKind, backend);
        assert.equal(state.workerDisposeRequested, false);
        // The viewer's page asks for the schema only once it has taken the host's answers to two calls before.
        await waitFor('the schema request of the viewer page', () => outputLines().find(line => (
          line.includes(`[${path.basename(fixture.uri.fsPath)}] Fetching schema`)
        )));

        await closeCustomTab(fixture.uri, viewTypes[0]);
        await waitFor('registry removal after editor close', async () => (
          (await api.inspectDocument(fixture.uri.toString())) === null
        ));
        const disposed = await waitFor('document worker disposal', () => {
          const candidate = api.inspectLifecycle(state.documentId);
          return candidate?.workerDisposeRequested ? candidate : undefined;
        });
        assert.equal(disposed.referenceCount, 0);
      });

      test('[row 2] both contributed viewTypes share one ref-counted DatabaseDocument', async () => {
        const fixture = createFixture(`dual-editor-${backend}`);
        await vscode.commands.executeCommand(
          'vscode.openWith',
          fixture.uri,
          viewTypes[0],
          vscode.ViewColumn.One
        );
        await waitFor('the default custom editor', () => findCustomTab(fixture.uri, viewTypes[0]));
        const firstState = await waitFor('the first registered document', () => (
          api.inspectDocument(fixture.uri.toString())
        ));

        await vscode.commands.executeCommand(
          'vscode.openWith',
          fixture.uri,
          viewTypes[1],
          vscode.ViewColumn.Beside
        );
        await waitFor('the optional custom editor', () => (
          findCustomTab(fixture.uri, viewTypes[1])
        ));
        const defaultTab = findCustomTab(fixture.uri, viewTypes[0]);
        assert.ok(defaultTab);
        assert.equal(customTabs(fixture.uri).length, 2);

        const shared = await waitFor('a two-reference shared document', async () => {
          const candidate = await api.inspectDocument(fixture.uri.toString());
          return candidate?.referenceCount === 2 ? candidate : undefined;
        });
        assert.equal(shared.documentId, firstState.documentId);
        assert.equal(shared.engineKind, backend);

        await api.updateCell(fixture.uri.toString(), 'items', 1, 'value', 'first-edit');
        await api.updateCell(fixture.uri.toString(), 'items', 1, 'value', 'second-edit');
        assertSingleValue(
          await api.query(fixture.uri.toString(), 'SELECT value FROM items WHERE id = 1'),
          'second-edit'
        );
        await vscode.commands.executeCommand(
          'vscode.openWith',
          fixture.uri,
          viewTypes[0],
          vscode.ViewColumn.One
        );
        await vscode.commands.executeCommand('undo');
        assertSingleValue(
          await api.query(fixture.uri.toString(), 'SELECT value FROM items WHERE id = 1'),
          'first-edit'
        );

        await vscode.commands.executeCommand(
          'vscode.openWith',
          fixture.uri,
          viewTypes[1],
          vscode.ViewColumn.Beside
        );
        // The URI-level host stack next consumes the other viewType's edit ID
        // for the same logical Second edit. Its shared callback is a no-op.
        await vscode.commands.executeCommand('undo');
        assertSingleValue(
          await api.query(fixture.uri.toString(), 'SELECT value FROM items WHERE id = 1'),
          'first-edit'
        );

        // The next logical entry is First edit, regardless of which shared view
        // initiated the URI-level command.
        await vscode.commands.executeCommand(
          'vscode.openWith',
          fixture.uri,
          viewTypes[0],
          vscode.ViewColumn.One
        );
        await vscode.commands.executeCommand('undo');
        assertSingleValue(
          await api.query(fixture.uri.toString(), 'SELECT value FROM items WHERE id = 1'),
          'original'
        );

        // Drain the other model's duplicate First edit before closing it. This
        // is a document no-op, but it aligns both VS Code model dirty cursors.
        await vscode.commands.executeCommand('undo');
        assertSingleValue(
          await api.query(fixture.uri.toString(), 'SELECT value FROM items WHERE id = 1'),
          'original'
        );

        await closeCustomTab(fixture.uri, viewTypes[0]);
        const retained = await waitFor('the remaining document reference', async () => {
          const candidate = await api.inspectDocument(fixture.uri.toString());
          return candidate?.referenceCount === 1 ? candidate : undefined;
        });
        assert.equal(retained.documentId, firstState.documentId);
        assertSingleValue(
          await api.query(fixture.uri.toString(), 'SELECT value FROM items WHERE id = 1'),
          'original'
        );

        await closeCustomTab(fixture.uri, viewTypes[1]);
        await waitFor('final shared-document disposal', async () => (
          (await api.inspectDocument(fixture.uri.toString())) === null
        ));
        await waitFor('shared document worker disposal', () => {
          const candidate = api.inspectLifecycle(firstState.documentId);
          return candidate?.workerDisposeRequested ? candidate : undefined;
        });
      });

      test('[row 10] backend matrix selects and observes the requested real engine', async () => {
        const fixture = createFixture(`engine-coverage-${backend}`);
        const { handle, state } = await openDirect(fixture);
        assert.equal(state.engineKind, backend);
        assert.equal(state.storage, backend === 'native' ? 'native' : 'memory');
        assertSingleValue(await api.query(handle, 'SELECT value FROM items WHERE id = 1'), 'original');
        await disposeDirect(handle);
      });

      if (backend === 'native') {
        test('[row 3][native-only] save checkpoints native write-through; atomic rename is not applicable', async () => {
          const fixture = createFixture('save-native');
          const { handle, state } = await openDirect(fixture);
          assert.equal(state.storage, 'native');

          await api.updateCell(handle, 'items', 1, 'value', 'native-saved');
          assert.deepEqual(queryFile(fixture.filePath, 'SELECT value FROM items'), [['native-saved']]);
          assert.equal((await api.inspectDocument(fixture.uri.toString()))?.dirty, true);

          await api.save(handle);
          assert.equal((await api.inspectDocument(fixture.uri.toString()))?.dirty, false);
          assert.deepEqual(queryFile(fixture.filePath, 'SELECT value FROM items'), [['native-saved']]);
          await disposeDirect(handle);
        });

        test('[row 7][native-only] WASM paging threshold is not applicable to native file I/O', async () => {
          api.setPagedOpenThresholdBytes(PAGED_TEST_THRESHOLD_BYTES);
          const fixture = createFixture('materialization-native', { large: true });
          const { handle, state } = await openDirect(fixture);
          assert.equal(state.engineKind, 'native');
          assert.equal(state.storage, 'native');
          assertSingleValue(await api.query(handle, 'SELECT length(payload) FROM padding'), 131072);
          await disposeDirect(handle);
        });
      } else {
        test('[row 3][WASM paged-only] worker-to-host streaming save atomically renames and reconnects', async () => {
          api.setPagedOpenThresholdBytes(PAGED_TEST_THRESHOLD_BYTES);
          const fixture = createFixture('save-wasm-paged', { large: true });
          assert.ok(
            fixture.originalBytes.length < 2 ** 20,
            'the forced-paged streaming fixture must remain below 1 MiB'
          );
          assert.ok(
            fixture.originalBytes.length > PAGED_TEST_THRESHOLD_BYTES,
            'the streaming fixture must remain above the test paging threshold'
          );
          const { handle, state } = await openDirect(fixture);
          assert.equal(state.storage, 'paged');
          assert.equal(state.readOnly, false);

          // The test-only threshold forces edits into the worker's paged
          // overlay without changing the user-facing refusal cap. Saving must
          // stream its runs to the host-side adjacent-temp writer, rename
          // atomically, and reconnect the document to the replacement inode.
          const originalStat = fs.statSync(fixture.filePath, { bigint: true });
          // Windows refuses a rename onto a file this process holds open, so
          // the descriptor check below is POSIX-only. The file identity checks
          // show the replacement on every platform.
          const frozenDescriptor = process.platform === 'win32' ? undefined : fs.openSync(fixture.filePath, 'r');
          try {
            await api.updateCell(handle, 'items', 1, 'value', 'wasm-paged-saved');
            assert.deepEqual(fs.readFileSync(fixture.filePath), fixture.originalBytes);
            await api.save(handle);

            const firstFinalBytes = fs.readFileSync(fixture.filePath);
            assert.notDeepEqual(firstFinalBytes, fixture.originalBytes);
            assert.deepEqual(queryFile(fixture.filePath, 'SELECT value FROM items'), [['wasm-paged-saved']]);
            assertSingleValue(
              await api.query(handle, 'SELECT value FROM items WHERE id = 1'),
              'wasm-paged-saved'
            );
            const firstReplacementStat = fs.statSync(fixture.filePath, { bigint: true });
            assert.notEqual(
              `${originalStat.dev}:${originalStat.ino}`,
              `${firstReplacementStat.dev}:${firstReplacementStat.ino}`,
              'the first save must atomically replace the original file'
            );

            await api.updateCell(handle, 'items', 1, 'value', 'wasm-paged-saved-again');
            assert.deepEqual(
              queryFile(fixture.filePath, 'SELECT value FROM items'),
              [['wasm-paged-saved']],
              'the second edit must remain in the reconnected worker overlay until save'
            );
            assertSingleValue(
              await api.query(handle, 'SELECT value FROM items WHERE id = 1'),
              'wasm-paged-saved-again'
            );
            assert.equal((await api.inspectDocument(fixture.uri.toString()))?.dirty, true);

            // If the first save did not reconnect, this second host save sees
            // the first replacement as a foreign base generation and fails.
            await api.save(handle);
            assert.deepEqual(
              queryFile(fixture.filePath, 'SELECT value FROM items'),
              [['wasm-paged-saved-again']]
            );
            assertSingleValue(
              await api.query(handle, 'SELECT value FROM items WHERE id = 1'),
              'wasm-paged-saved-again'
            );
            const secondReplacementStat = fs.statSync(fixture.filePath, { bigint: true });
            assert.notEqual(
              `${firstReplacementStat.dev}:${firstReplacementStat.ino}`,
              `${secondReplacementStat.dev}:${secondReplacementStat.ino}`,
              'the second save must atomically replace the first saved file'
            );

            // An in-place overwrite would change reads through this already-open
            // descriptor. Atomic rename leaves it on the byte-identical old inode.
            if (frozenDescriptor !== undefined) {
              const frozenBytes = Buffer.alloc(fixture.originalBytes.length);
              const bytesRead = fs.readSync(frozenDescriptor, frozenBytes, 0, frozenBytes.length, 0);
              assert.equal(bytesRead, fixture.originalBytes.length);
              assert.deepEqual(frozenBytes, fixture.originalBytes);
            }

            assert.equal(
              fs.readdirSync(fixtureRoot).some(name => name.includes('.sqlite-explorer-') && name.endsWith('.tmp')),
              false,
              'adjacent save temp files must be removed after rename'
            );
            const savedState = await api.inspectDocument(fixture.uri.toString());
            assert.equal(savedState?.dirty, false);
            assert.equal(savedState?.storage, 'paged');
          } finally {
            if (frozenDescriptor !== undefined) fs.closeSync(frozenDescriptor);
          }
          await disposeDirect(handle);
        });

        // A document of another scheme saves through workspace.fs. Its copy must be
        // in the extension's storage on this machine, reached through the real
        // globalStorageUri, and only zeros of its length beside the database.
        test('[WASM-only] a document of another file system saves with its copy in the extension storage', async () => {
          const root = fs.mkdtempSync(path.join(fixtureRoot, 'provider-'));
          const database = new SQL.Database();
          database.run('CREATE TABLE items (id INTEGER PRIMARY KEY, value TEXT NOT NULL)');
          database.run('INSERT INTO items VALUES (?, ?)', [1, 'original']);
          fs.writeFileSync(path.join(root, 'provider.sqlite'), database.export(), { flag: 'wx' });
          database.close();
          const fileSystem = new FolderFileSystem(root);
          const registration = vscode.workspace.registerFileSystemProvider('sqlite-explorer-test', fileSystem, { isCaseSensitive: true });
          const uri = vscode.Uri.from({ scheme: 'sqlite-explorer-test', path: '/provider.sqlite' });
          const copyFolder = path.join(api.globalStorage, 'workspace-save-copies');
          // The editor's profile outlives a run: a copy an earlier run kept is not this save's.
          fs.rmSync(copyFolder, { recursive: true, force: true });
          let seen: Array<{ bytes: Buffer; mode: number }> | undefined;
          fileSystem.beforeWrite = name => {
            if (name !== 'provider.sqlite' || !fs.existsSync(copyFolder)) return;
            seen = fs.readdirSync(copyFolder).map(copy => ({
              bytes: fs.readFileSync(path.join(copyFolder, copy)),
              mode: fs.statSync(path.join(copyFolder, copy)).mode & 0o777
            }));
          };
          try {
            const { handle, state } = await api.openCustomDocument(viewTypes[0], uri.toString());
            directHandles.add(handle);
            assert.equal(state.engineKind, 'wasm');
            assert.equal(state.readOnly, false);
            await api.updateCell(handle, 'items', 1, 'value', 'saved-through-provider');
            fileSystem.writes.length = 0;

            await api.save(handle);

            const savedPath = path.join(root, 'provider.sqlite');
            const saved = fs.readFileSync(savedPath);
            assert.deepEqual(queryFile(savedPath, 'SELECT value FROM items'), [['saved-through-provider']]);
            assert.deepEqual(fileSystem.writes.map(write => (write.name === 'provider.sqlite' ? 'database' : 'beside')), ['beside', 'database']);
            const [beside] = fileSystem.writes;
            assert.match(beside.name, /^\.provider\.sqlite\..+\.tmp$/);
            assert.deepEqual([beside.length, beside.onlyZeros], [saved.length, true], "beside the database: zeros of the image's length");
            assert.ok(seen, 'the extension storage held the copy while the database was written');
            assert.equal(seen.length, 1);
            assert.deepEqual(seen[0].bytes, saved);
            if (process.platform !== 'win32') {
              assert.equal(seen[0].mode, 0o600);
              assert.equal(fs.statSync(copyFolder).mode & 0o777, 0o700);
            }
            assert.deepEqual(fs.readdirSync(copyFolder), [], 'the copy is removed once the database is written');
            assert.deepEqual(fs.readdirSync(root), ['provider.sqlite']);
            assert.equal((await api.inspectDocument(uri.toString()))?.dirty, false);
            await disposeDirect(handle);
          } finally {
            registration.dispose();
          }
        });

        test('[row 6][WASM-only] a frame-bearing WAL sibling forces read-only and rejects writes loudly', async () => {
          const fixture = createFixture('wal-read-only-wasm');
          fs.writeFileSync(`${fixture.filePath}-wal`, Buffer.alloc(33, 7), { flag: 'wx' });
          const { handle, state } = await openDirect(fixture);
          assert.equal(state.engineKind, 'wasm');
          assert.equal(state.storage, 'memory');
          assert.equal(state.readOnly, true);
          assertSingleValue(await api.query(handle, 'SELECT value FROM items WHERE id = 1'), 'original');
          await assert.rejects(
            api.updateCell(handle, 'items', 1, 'value', 'must-not-write'),
            /read-only/i
          );
          assert.deepEqual(fs.readFileSync(fixture.filePath), fixture.originalBytes);
          await disposeDirect(handle);
        });

        test('[row 11][WASM-only] Undo refused at an unsaved history barrier leaves the tab dirty', async () => {
          const fixture = createFixture('barrier-undo-wasm');
          await vscode.commands.executeCommand('vscode.openWith', fixture.uri, viewTypes[0], vscode.ViewColumn.One);
          await waitFor('the barrier editor', () => findCustomTab(fixture.uri, viewTypes[0]));
          await waitFor('the barrier document', () => api.inspectDocument(fixture.uri.toString()));

          // On WebAssembly a persistent PRAGMA is a forward-only history barrier,
          // and the only edit since the file was opened.
          await api.setPragma(fixture.uri.toString(), 'journal_mode', 'off');
          await waitFor('the dirty barrier tab', () => findCustomTab(fixture.uri, viewTypes[0])?.isDirty === true);

          const recorded = recordTabDirtyStates(fixture.uri, viewTypes[0]);
          try {
            await undoThroughVsCode();
            // Tab state reaches the extension host asynchronously.
            await sleep(1000);
          } finally {
            recorded.dispose();
          }
          console.log(`[row 11] tab isDirty after the refused Undo: ${JSON.stringify(recorded.states)}`);
          assert.equal((await api.inspectDocument(fixture.uri.toString()))?.dirty, true, 'the barrier edit is still unsaved');
          assert.equal(
            findCustomTab(fixture.uri, viewTypes[0])?.isDirty,
            true,
            'a clean tab closes without asking to save, which discards the unsaved WebAssembly edit'
          );

          assert.ok(await vscode.workspace.save(fixture.uri));
          await waitFor('the saved tab', () => findCustomTab(fixture.uri, viewTypes[0])?.isDirty === false);
        });

        test('[row 7][WASM-only] observable storage selects memory below and paged above the dedicated threshold', async () => {
          api.setPagedOpenThresholdBytes(PAGED_TEST_THRESHOLD_BYTES);
          const small = createFixture('materialization-wasm-small');
          const large = createFixture('materialization-wasm-large', { large: true });
          assert.ok(small.originalBytes.length < PAGED_TEST_THRESHOLD_BYTES);
          assert.ok(large.originalBytes.length > PAGED_TEST_THRESHOLD_BYTES);

          const smallOpen = await openDirect(small);
          const largeOpen = await openDirect(large);
          assert.equal(smallOpen.state.storage, 'memory');
          assert.equal(largeOpen.state.storage, 'paged');
          assert.equal(largeOpen.state.readOnly, false);
          assertSingleValue(await api.query(smallOpen.handle, 'SELECT value FROM items'), 'original');
          assertSingleValue(await api.query(largeOpen.handle, 'SELECT length(payload) FROM padding'), 131072);
          await disposeDirect(smallOpen.handle);
          await disposeDirect(largeOpen.handle);
        });
      }

      test(`[row 4] revert restores content and clean state${backend === 'native' ? '; byte identity is WASM-only' : ' with byte-identical disk'}`, async () => {
        const fixture = createFixture(`revert-${backend}`);
        const { handle } = await openDirect(fixture);
        await api.updateCell(handle, 'items', 1, 'value', `changed-${backend}`);
        assert.equal((await api.inspectDocument(fixture.uri.toString()))?.dirty, true);
        assertSingleValue(await api.query(handle, 'SELECT value FROM items'), `changed-${backend}`);

        await api.revert(handle);
        assert.equal((await api.inspectDocument(fixture.uri.toString()))?.dirty, false);
        assertSingleValue(await api.query(handle, 'SELECT value FROM items'), 'original');
        assert.deepEqual(queryFile(fixture.filePath, 'SELECT value FROM items'), [['original']]);
        if (backend === 'wasm') {
          assert.deepEqual(fs.readFileSync(fixture.filePath), fixture.originalBytes);
        }
        await disposeDirect(handle);
      });

      test('[row 4] Reload and obsolete host history acknowledge only the target saved checkpoint', async () => {
        const fixture = createFixture(`reload-checkpoint-${backend}`);
        const other = createFixture(`reload-unrelated-${backend}`);
        await vscode.commands.executeCommand('vscode.openWith', fixture.uri, viewTypes[0], vscode.ViewColumn.One);
        await waitFor('the reload target editor', () => findCustomTab(fixture.uri, viewTypes[0]));
        await waitFor('the reload target document', () => api.inspectDocument(fixture.uri.toString()));
        await api.updateCell(fixture.uri.toString(), 'items', 1, 'value', 'saved-edit');
        assert.ok(await vscode.workspace.save(fixture.uri));
        await waitFor('the saved host checkpoint', () => findCustomTab(fixture.uri, viewTypes[0])?.isDirty === false);

        await vscode.commands.executeCommand('vscode.openWith', other.uri, viewTypes[0], vscode.ViewColumn.Beside);
        await waitFor('the unrelated document', () => api.inspectDocument(other.uri.toString()));
        await api.updateCell(other.uri.toString(), 'items', 1, 'value', 'unrelated-pending');
        await waitFor('the unrelated dirty tab', () => findCustomTab(other.uri, viewTypes[0])?.isDirty === true);
        const unrelatedBytes = fs.readFileSync(other.filePath);

        // An external writer replaces the saved baseline while the target has
        // retained host Undo entries but no unsaved data (no discard prompt).
        const disk = new SQL.Database(fs.readFileSync(fixture.filePath));
        try {
          disk.run('UPDATE items SET value=? WHERE id=1', ['external-baseline']);
          fs.writeFileSync(fixture.filePath, disk.export());
        } finally { disk.close(); }
        const reloadedBytes = fs.readFileSync(fixture.filePath);
        await vscode.commands.executeCommand('vscode.openWith', fixture.uri, viewTypes[0], vscode.ViewColumn.One);
        await vscode.commands.executeCommand('sqlite-explorer.refresh');
        assertSingleValue(await api.query(fixture.uri.toString(), 'SELECT value FROM items'), 'external-baseline');
        await waitFor('the clean reloaded tab', () => findCustomTab(fixture.uri, viewTypes[0])?.isDirty === false);

        for (const command of ['undo', 'redo']) {
          await vscode.commands.executeCommand(command);
          await waitFor(`clean state after obsolete ${command}`, () => findCustomTab(fixture.uri, viewTypes[0])?.isDirty === false);
          assertSingleValue(await api.query(fixture.uri.toString(), 'SELECT value FROM items'), 'external-baseline');
          assert.deepEqual(fs.readFileSync(fixture.filePath), reloadedBytes, `${command} must not rewrite the reloaded database`);
          assert.equal(findCustomTab(other.uri, viewTypes[0])?.isDirty, true);
          assert.deepEqual(fs.readFileSync(other.filePath), unrelatedBytes, 'the target acknowledgement must not save another database');
        }

        await api.updateCell(fixture.uri.toString(), 'items', 1, 'value', 'new-edit');
        await vscode.commands.executeCommand('undo');
        assertSingleValue(await api.query(fixture.uri.toString(), 'SELECT value FROM items'), 'external-baseline');
        await vscode.commands.executeCommand('redo');
        assertSingleValue(await api.query(fixture.uri.toString(), 'SELECT value FROM items'), 'new-edit');
        assert.ok(await vscode.workspace.save(fixture.uri));
        assert.ok(await vscode.workspace.save(other.uri));
        await closeAllCustomTabs();
      });

      // An edit, Undo or Redo the engine stops at the edit limit asks whether
      // to run it again without one (DatabaseDocument.runAgainWithoutEditLimit),
      // inside VS Code's own callback. An Undo not run again, or cancelled
      // while it runs, is given to VS Code again as a new edit, so it stays
      // the next Undo and the tab stays unsaved; a Redo not run again stays
      // undone. Each stage has a document of its own.
      suite(`edits stopped at the edit limit (${backend})`, () => {
        const columns = "SELECT group_concat(id || ':' || c, ',') FROM slow";
        const numbers = "SELECT group_concat(id || ':' || n, ',') FROM slow";
        const rowCount = async (target: string) => Number((await api.query(target, 'SELECT count(*) FROM slow'))[0].rows[0][0]);
        const dirty = (fixture: Fixture) => findCustomTab(fixture.uri, viewTypes[0])?.isDirty;

        async function openStage(name: string, bytesPerRow?: number): Promise<{ fixture: Fixture; target: string }> {
          const fixture = createSlowFixture(`edit-limit-${name}-${backend}`, bytesPerRow);
          const target = fixture.uri.toString();
          await vscode.commands.executeCommand('vscode.openWith', fixture.uri, viewTypes[0], vscode.ViewColumn.One);
          await waitFor('the editor', () => findCustomTab(fixture.uri, viewTypes[0]));
          await waitFor('the document', () => api.inspectDocument(target));
          return { fixture, target };
        }

        /** Answers `answers` to the questions `step` asks; resolves the questions asked and every dirty value the tab took meanwhile. */
        async function step(fixture: Fixture, answers: Array<string | undefined>, run: () => Promise<unknown>): Promise<{ asked: number; tab: boolean[] }> {
          api.answerQuestions(answers);
          const recorded = recordTabDirtyStates(fixture.uri, viewTypes[0]);
          try {
            await run();
            // Tab state reaches the extension host asynchronously.
            await sleep(1000);
          } finally {
            recorded.dispose();
          }
          const asked = api.questionsAsked();
          for (const question of asked) assert.match(question, /the time limit for an edit/);
          return { asked: asked.length, tab: [...recorded.states, dirty(fixture) as boolean] };
        }

        const queryTimeout = (milliseconds: number | undefined) => vscode.workspace.getConfiguration('sqliteExplorer')
          .update('queryTimeout', milliseconds, vscode.ConfigurationTarget.Global);

        setup(() => api.setEditLimitMs(200));
        teardown(async () => {
          api.answerQuestions(undefined);
          api.cancelProgressAfter(undefined);
          api.setEditLimitMs(undefined);
          await queryTimeout(undefined);
          // A stage that failed half way leaves its tab unsaved: revert it
          // rather than meet the dialog that closing it asks.
          for (const tab of customTabs().filter(tab => tab.isDirty)) {
            await vscode.commands.executeCommand('vscode.openWith', (tab.input as vscode.TabInputCustom).uri, viewTypes[0], vscode.ViewColumn.One);
            await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
          }
          await closeAllCustomTabs();
        });

        test('an Undo run again when asked puts the column back, and Redo and Undo go on', async () => {
          const { fixture, target } = await openStage('run-again');
          const original = (await api.query(target, columns))[0].rows[0][0];
          await api.deleteColumns(target, 'slow', ['c']);
          await waitFor('the dirty tab', () => dirty(fixture) === true);
          const undo = await step(fixture, [RUN_AGAIN], () => undoThroughVsCode());
          console.log(`[edit limit] ${backend} run again: ${JSON.stringify(undo)}`);
          assert.equal(undo.asked, 1);
          assert.equal((await api.query(target, columns))[0].rows[0][0], original);
          assert.equal(undo.tab.at(-1), false, 'back at the saved state');
          await step(fixture, [RUN_AGAIN], () => undoThroughVsCode('redo'));
          assert.equal(await hasColumnC(target), false);
          await step(fixture, [RUN_AGAIN], () => undoThroughVsCode());
          assert.equal((await api.query(target, columns))[0].rows[0][0], original);
        });

        test('an Undo not run again keeps the column dropped and the tab unsaved, a Redo right after changes nothing, and the next Undo asks again', async () => {
          const { fixture, target } = await openStage('declined');
          const original = (await api.query(target, columns))[0].rows[0][0];
          const kept = (await api.query(target, numbers))[0].rows[0][0];
          await api.deleteColumns(target, 'slow', ['c']);
          await waitFor('the dirty tab', () => dirty(fixture) === true);
          const declined = await step(fixture, [undefined], () => undoThroughVsCode());
          // The edit given to VS Code again replaced the one it took as
          // undone, and with it the Redo it kept: Redo calls no callback.
          const callbacks = api.historyCallbacks();
          const redo = await step(fixture, [], () => undoThroughVsCode('redo'));
          const redoCalls = api.historyCallbacks().redoCalls - callbacks.redoCalls;
          const columnAfterRedo = await hasColumnC(target);
          const redoCells = (await api.query(target, numbers))[0].rows[0][0] === kept;
          const again = await step(fixture, [RUN_AGAIN], () => undoThroughVsCode());
          console.log(`[edit limit] ${backend} declined: ${JSON.stringify({ declined, redo, redoCalls, columnAfterRedo, redoCells, again })}`);
          // VS Code shows the tab clean while it waits for an Undo that would
          // reach the saved state (it moves to the edit before it calls the
          // callback); the last state is what a close goes by.
          assert.equal(declined.tab.at(-1), true, 'unsaved once the Undo was declined');
          assert.equal(declined.asked, 1);
          assert.equal(redo.asked, 0);
          assert.equal(redoCalls, 0);
          assert.equal(columnAfterRedo, false);
          assert.equal(redoCells, true);
          assert.equal(redo.tab.at(-1), true);
          assert.equal(again.asked, 1);
          assert.equal((await api.query(target, columns))[0].rows[0][0], original);
        });

        test('an Undo cancelled while it runs keeps the column dropped and the tab unsaved, and the next Undo asks again', async () => {
          const { fixture, target } = await openStage('cancelled');
          const original = (await api.query(target, columns))[0].rows[0][0];
          await api.deleteColumns(target, 'slow', ['c']);
          await waitFor('the dirty tab', () => dirty(fixture) === true);
          api.cancelProgressAfter(150);
          const cancelled = await step(fixture, [RUN_AGAIN], () => undoThroughVsCode());
          api.cancelProgressAfter(undefined);
          const columnAfterCancel = await hasColumnC(target);
          const again = await step(fixture, [RUN_AGAIN], () => undoThroughVsCode());
          console.log(`[edit limit] ${backend} cancelled: ${JSON.stringify({ cancelled, columnAfterCancel, again })}`);
          assert.equal(cancelled.asked, 1);
          assert.equal(columnAfterCancel, false);
          assert.equal(cancelled.tab.at(-1), true, 'unsaved once the Undo was cancelled');
          assert.equal(again.asked, 1);
          assert.equal((await api.query(target, columns))[0].rows[0][0], original);
        });

        test('an Undo of a saved drop not run again keeps the column dropped, and the next Undo asks again', async () => {
          const { fixture, target } = await openStage('saved');
          const original = (await api.query(target, columns))[0].rows[0][0];
          await api.deleteColumns(target, 'slow', ['c']);
          assert.ok(await vscode.workspace.save(fixture.uri));
          await waitFor('the saved tab', () => dirty(fixture) === false);
          const declined = await step(fixture, [undefined], () => undoThroughVsCode());
          const columnAfterDecline = await hasColumnC(target);
          const again = await step(fixture, [RUN_AGAIN], () => undoThroughVsCode());
          console.log(`[edit limit] ${backend} saved: ${JSON.stringify({ declined, columnAfterDecline, again })}`);
          assert.equal(declined.asked, 1);
          assert.equal(columnAfterDecline, false);
          // The file holds the drop, and VS Code counts the edit given to it
          // again, in the saved edit's place, as the saved state.
          assert.equal(declined.tab.at(-1), false);
          assert.equal(again.asked, 1);
          assert.equal((await api.query(target, columns))[0].rows[0][0], original);
          assert.equal(again.tab.at(-1), true, 'the column is back and unsaved');
          assert.ok(await vscode.workspace.save(fixture.uri));
        });

        // VS Code 1.110 keeps a custom editor's save point as a position in its
        // list of edits, and a new edit takes the place of those undone: after
        // Save, Undo and a new edit it would show the tab clean.
        test('a new edit after an Undo back past the saved state keeps the tab unsaved until it is saved, and Undo and Redo go on', async () => {
          api.setEditLimitMs(undefined);
          const fixture = createFixture(`new-edit-past-save-${backend}`);
          const target = fixture.uri.toString();
          const value = async () => (await api.query(target, 'SELECT value FROM items WHERE id = 1'))[0].rows[0][0];
          await vscode.commands.executeCommand('vscode.openWith', fixture.uri, viewTypes[0], vscode.ViewColumn.One);
          await waitFor('the document', () => api.inspectDocument(target));
          await api.updateCell(target, 'items', 1, 'value', 'saved');
          assert.ok(await vscode.workspace.save(fixture.uri));
          await waitFor('the saved tab', () => dirty(fixture) === false);
          await undoThroughVsCode();
          const edit = await step(fixture, [], () => api.updateCell(target, 'items', 1, 'value', 'not saved'));
          const unsaved = (await api.inspectDocument(target))?.dirty;
          const undo = await step(fixture, [], () => undoThroughVsCode());
          const valueAfterUndo = await value();
          const redo = await step(fixture, [], () => undoThroughVsCode('redo'));
          const valueAfterRedo = await value();
          console.log(`[edit limit] ${backend} new edit past the save point: ${JSON.stringify({ edit, unsaved, undo, valueAfterUndo, redo, valueAfterRedo })}`);
          assert.equal(unsaved, true);
          assert.equal(edit.tab.at(-1), true);
          assert.equal(valueAfterUndo, 'original');
          assert.equal(undo.tab.at(-1), true);
          assert.equal(valueAfterRedo, 'not saved');
          assert.equal(redo.tab.at(-1), true);
          // A close of an unsaved tab asks to save it; VS Code's extension tests
          // answer that question with Don't Save without showing it
          // (skipDialogs), so the tab is unsaved as it closes and the file keeps
          // the saved edit.
          const tab = findCustomTab(fixture.uri, viewTypes[0])!;
          assert.equal(tab.isDirty, true);
          assert.equal(await vscode.window.tabGroups.close(tab), true);
          await waitFor('the closed document', async () => !(await api.inspectDocument(target)));
          if (backend === 'wasm') {
            const disk = new SQL.Database(fs.readFileSync(fixture.filePath));
            try {
              assert.equal(disk.exec('SELECT value FROM items WHERE id = 1')[0].values[0][0], 'saved');
            } finally { disk.close(); }
          }
        });

        // A delete runs as one statement and can pass the limit; its Redo
        // deletes the rows again in statements that each stay under it.
        test('a saved delete stopped at the edit limit and run again, then undone and redone: the tab is clean where the rows are as saved', async () => {
          // A WebAssembly delete runs under the query time limit.
          await queryTimeout(1000);
          const { fixture, target } = await openStage('delete', 2_000_000);
          const ids = Array.from({ length: 1200 }, (_, index) => index + 1);
          const forward = await step(fixture, [RUN_AGAIN], () => api.deleteRows(target, 'slow', ids));
          assert.equal(forward.asked, 1, 'the delete itself was stopped at the limit and run again');
          assert.equal(await rowCount(target), 0);
          assert.equal(forward.tab.at(-1), true);
          assert.ok(await vscode.workspace.save(fixture.uri));
          await waitFor('the saved tab', () => dirty(fixture) === false);
          await step(fixture, [RUN_AGAIN], () => undoThroughVsCode());
          assert.equal(await rowCount(target), 1200);
          const redo = await step(fixture, [], () => undoThroughVsCode('redo'));
          const rowsAfterRedo = await rowCount(target);
          const undo = await step(fixture, [], () => undoThroughVsCode());
          const rowsAfterUndo = await rowCount(target);
          const again = await step(fixture, [], () => undoThroughVsCode('redo'));
          const rowsAfterAgain = await rowCount(target);
          console.log(`[edit limit] ${backend} delete: ${JSON.stringify({ forward, redo, rowsAfterRedo, undo, rowsAfterUndo, again, rowsAfterAgain })}`);
          assert.equal(redo.asked, 0);
          assert.equal(rowsAfterRedo, 0);
          assert.equal(redo.tab.at(-1), false, 'back at the saved state');
          assert.equal(undo.asked, 0);
          assert.equal(rowsAfterUndo, 1200);
          assert.equal(undo.tab.at(-1), true);
          assert.equal(again.asked, 0);
          assert.equal(rowsAfterAgain, 0);
          assert.equal(again.tab.at(-1), false);
        });
      });

      test('[row 11] an ordinary Undo back to the saved state leaves the tab clean', async () => {
        const fixture = createFixture(`clean-undo-${backend}`);
        await vscode.commands.executeCommand('vscode.openWith', fixture.uri, viewTypes[0], vscode.ViewColumn.One);
        await waitFor('the editor', () => findCustomTab(fixture.uri, viewTypes[0]));
        await waitFor('the document', () => api.inspectDocument(fixture.uri.toString()));
        await api.updateCell(fixture.uri.toString(), 'items', 1, 'value', 'unsaved');
        await waitFor('the dirty tab', () => findCustomTab(fixture.uri, viewTypes[0])?.isDirty === true);

        const recorded = recordTabDirtyStates(fixture.uri, viewTypes[0]);
        try {
          await undoThroughVsCode();
          await sleep(1000);
        } finally {
          recorded.dispose();
        }
        console.log(`[row 11] tab isDirty after an ordinary Undo (${backend}): ${JSON.stringify(recorded.states)}`);
        assertSingleValue(await api.query(fixture.uri.toString(), 'SELECT value FROM items'), 'original');
        assert.equal((await api.inspectDocument(fixture.uri.toString()))?.dirty, false);
        assert.equal(findCustomTab(fixture.uri, viewTypes[0])?.isDirty, false);
      });

      test('[row 5] backup reopens through openCustomDocument(backupId) with unsaved mutations present', async () => {
        const fixture = createFixture(`hot-exit-${backend}`);
        const first = await openDirect(fixture);
        const restoredValue = `restored-${backend}`;
        await api.updateCell(first.handle, 'items', 1, 'value', restoredValue);

        const backupPath = path.join(fixtureRoot, `hot-exit-${backend}.backup`);
        const backupId = await api.backup(first.handle, backupPath);
        assert.ok(fs.statSync(backupPath).size > 0);
        await disposeDirect(first.handle);
        assert.equal(await api.inspectDocument(fixture.uri.toString()), null);

        const second = await openDirect(fixture, backupId);
        assert.notEqual(second.state.documentId, first.state.documentId);
        assert.equal(second.state.dirty, true);
        assertSingleValue(await api.query(second.handle, 'SELECT value FROM items'), restoredValue);
        await disposeDirect(second.handle);
        fs.rmSync(backupPath, { force: true });
      });

      test('[row 8] registered sqlite-explorer:// provider reads and round-trips a cell update', async () => {
        const fixture = createFixture(`virtual-fs-${backend}`);
        const { handle, state } = await openDirect(fixture);
        const uri = cellUri(state, 'value');
        assert.equal(new TextDecoder().decode(await vscode.workspace.fs.readFile(uri)), 'original');

        const replacement = `virtual-${backend}`;
        await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(replacement));
        assert.equal(new TextDecoder().decode(await vscode.workspace.fs.readFile(uri)), replacement);
        assertSingleValue(await api.query(handle, 'SELECT value FROM items WHERE id = 1'), replacement);

        await api.revert(handle);
        await disposeDirect(handle);
      });

      test('[row 9] tableExporter writes exact CSV/JSON/SQL bytes for BLOB and NUL text', async () => {
        const fixture = createFixture(`exports-${backend}`, { exportCases: true });
        const { handle } = await openDirect(fixture);
        const columns = ['id', 'payload', 'nul_text'];
        const csvPath = path.join(fixtureRoot, `export-${backend}.csv`);
        const jsonPath = path.join(fixtureRoot, `export-${backend}.json`);
        const sqlPath = path.join(fixtureRoot, `export-${backend}.sql`);

        assert.equal(await api.exportTable(handle, csvPath, 'export_cases', columns, {
          format: 'csv', header: true
        }), 1);
        assert.equal(await api.exportTable(handle, jsonPath, 'export_cases', columns, {
          format: 'json'
        }), 1);
        assert.equal(await api.exportTable(handle, sqlPath, 'export_cases', columns, {
          format: 'sql', includeTableName: true
        }), 1);

        assertFileBytes(csvPath, 'id,payload,nul_text\n1,[BLOB],before\0after');
        assertFileBytes(
          jsonPath,
          '[\n' +
          '  {\n' +
          '    "id": 1,\n' +
          '    "payload": "AAEC/f7/",\n' +
          '    "nul_text": "before\\u0000after"\n' +
          '  }\n' +
          ']'
        );
        assertFileBytes(
          sqlPath,
          'INSERT INTO "export_cases" ("id", "payload", "nul_text") VALUES ' +
          '(1, X\'000102fdfeff\', (\'before\' || char(0) || \'after\'));'
        );
        assert.equal(
          fs.readdirSync(fixtureRoot).some(name => /^\.export-.*\.tmp$/.test(name)),
          false,
          'atomic export temp files must not remain'
        );
        await disposeDirect(handle);
      });
    });
  }
});
