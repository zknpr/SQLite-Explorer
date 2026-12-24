/**
 * Worker Thread Factory Module
 *
 * Creates and configures Worker threads for database operations.
 * Provides the bridge between extension host and worker thread.
 *
 * Supports two backends:
 * - Native: txiki-js with native SQLite (faster, desktop only)
 * - WASM: sql.js WebAssembly (works everywhere, including browser)
 */

import type { TelemetryReporter } from '@vscode/extension-telemetry';

import * as vsc from 'vscode';
import path from 'path';

import {
  connectWorkerPort,
  DEFAULT_INVOCATION_TIMEOUT_MS,
  rejectPendingInvocations,
  Transfer,
  type ProxyWithPendingInvocations
} from './core/rpc';
import { serializeOperations } from './core/operation-serializer';
import { GlobalOutputChannel } from './main';
import type {
  CellValue,
  RecordId,
  DeletedRow,
  QueryResultSet,
  ModificationEntry,
  DatabaseOperations,
  DatabaseInitConfig,
  DatabaseInitResult,
  CellUpdate,
  CellUpdateResult,
  ColumnDefinition,
  CreateTableOptions,
  TableQueryOptions,
  TableCountOptions,
  TableCountResult,
  SchemaSnapshot,
  ColumnMetadata,
  ViewDefinition,
  ViewDefinitionIntent,
  ViewEditResult,
  ViewTriggerDefinition,
  CellMetadata,
  CellReadChunk,
  CellReadSession,
  CellReadTarget,
  QueryReadChunk,
  QueryReadSession,
  OversizedCellMetadata,
  DatabaseWriteResult,
  SaveDestination,
  ColumnDropTableState
} from './core/types';
import type { PagedWritableOverlaySnapshot } from './core/paged-writable-overlay';

import { Worker } from './platform/threadPool';
import type { DatabaseConnectionBundle, EstablishedDatabaseConnection } from './connectionTypes';
import {
  WASM_ONLY_VIRTUAL_TABLE_MODULES,
  type ModuleCheckResult,
  type ModuleTable
} from './core/virtual-table-modules';
import { getMaximumFileSizeBytes, getQueryTimeout } from './config';
import { createWorkerEndpoint } from './core/sqlite-db';
import { EDIT_METHODS_WITHOUT_LIMIT, liftedEditLimit, NO_EDIT_LIMIT_MS } from './core/edit-limit';
import { getNodeFs } from './core/platform/fs';
import { DESTINATION_READ_CAP_BYTES } from './atomicWorkspaceWrite';
import { besideUri, foundUnderAnyName } from './besideWorkspaceFile';
import { WAL_HEADER_SIZE_BYTES } from './core/paged-open';
import { createSharedCancellationFlag } from './core/cancellation-utils';
import { assertSidecarsUsable, assertSidecarsUsableHere, JOURNAL_RECOVERY_REFUSED, writePagedWritableOverlayToFile } from './pagedWritableSave';
import { journalHoldsTransaction, superJournalRecordRefused, takeRecoveredView, type RecoveredView } from './recoveredView';
import { journalBesideNotAFile } from './core/journal-name';
import { learnRuntime, runtimeKnowledge, runtimeWriteLock, startRuntimeInBackground, type RuntimeKnowledge } from './runtimeWriteLock';
import { stagingFolders } from './atomicDatabaseWrite';
import { canPersistLocalDatabase } from './fileWritability';
import { checkBeforeReading, DatabaseFileSizeLimitError } from './databaseFileSizeLimit';
import { plainNotificationText } from './notificationText';
import { isReadStatement } from './core/read-statement';
import { childrenOfWorker } from './saveChildHost';
import { endingWait } from './heldLocks';
import { closeHandleHere } from './heldLocks';

// Native worker support (only in Node.js environment)
let nativeSupport: {
  isNativeAvailable: (path: string) => Promise<boolean>;
  createNativeDatabaseConnection: typeof import('./nativeWorker').createNativeDatabaseConnection;
  nativeRequestsWrittenByV8: typeof import('./nativeWorker').nativeRequestsWrittenByV8;
  nativeEditLimitForTests: typeof import('./nativeWorker').nativeEditLimitForTests;
} | null = null;

type DesktopTestBackend = 'native' | 'wasm';
let desktopTestBackend: DesktopTestBackend | undefined;
let desktopTestPagedOpenThresholdBytes: number | undefined;
let desktopTestEditLimitMs: number | undefined;

/** Set only by the non-production integration API; normal backend selection is unchanged. */
export function setDesktopTestDatabaseBackend(backend: DesktopTestBackend | undefined): void {
  if (backend !== undefined && backend !== 'native' && backend !== 'wasm') {
    throw new Error(`Unsupported desktop test backend: ${String(backend)}`);
  }
  desktopTestBackend = backend;
}

/** For the integration API: how many requests to the native engine the editor's V8 wrote, where the extension writes them itself. */
export function nativeRequestsLeftToV8(): number {
  return nativeSupport?.nativeRequestsWrittenByV8.count ?? 0;
}

/** Set only by the non-production integration API; normal paging policy is unchanged. */
export function setDesktopTestPagedOpenThresholdBytes(
  thresholdBytes: number | undefined
): void {
  if (
    thresholdBytes !== undefined
    && (!Number.isSafeInteger(thresholdBytes) || thresholdBytes < 1)
  ) {
    throw new Error('Desktop test paging threshold must be a positive safe integer');
  }
  desktopTestPagedOpenThresholdBytes = thresholdBytes;
}

let desktopTestHostWaitMs: number | undefined;

/** For tests: how long the extension host waits for a call to the WebAssembly worker at least, in place of 60 s. */
export function setDesktopTestHostWaitMs(waitMs: number | undefined): void {
  if (waitMs !== undefined && (!Number.isSafeInteger(waitMs) || waitMs < 1)) {
    throw new Error('Desktop test host wait must be a positive safe integer');
  }
  desktopTestHostWaitMs = waitMs;
}

/** Set only by the non-production integration API: the limit of an edit statement on both engines. */
export function setDesktopTestEditLimitMs(limitMs: number | undefined): void {
  if (limitMs !== undefined && (!Number.isSafeInteger(limitMs) || limitMs < 1)) {
    throw new Error('Desktop test edit limit must be a positive safe integer');
  }
  desktopTestEditLimitMs = limitMs;
  if (nativeSupport) nativeSupport.nativeEditLimitForTests.limitMs = limitMs;
}

// Dynamically import native worker in Node.js environment
if (!import.meta.env?.VSCODE_BROWSER_EXT) {
  try {
    // Use dynamic import for native worker
    nativeSupport = require('./nativeWorker');
  } catch {
    // Native worker not available
  }
}

// ============================================================================
// Worker Interface Types
// ============================================================================

/**
 * Methods exposed by the database worker.
 *
 * Keep every parameter structured-cloneable. AbortSignal is deliberately not
 * part of this RPC contract: worker_threads clones it into a plain object.
 * Bounded query paths and memory-backed saves mirror it into a probed shared
 * flag; other cancellable operations retain their host-side pre-dispatch check.
 */
interface WorkerMethods {
  initializeDatabase(
    filename: string,
    config: DatabaseInitConfig
  ): Promise<DatabaseInitResult>;
  runQuery(
    sql: string,
    params?: CellValue[],
    cancellationFlag?: Int32Array
  ): Promise<QueryResultSet[]>;
  getCellMetadata(target: CellReadTarget): Promise<CellMetadata>;
  openCellReadSession(target: CellReadTarget): Promise<CellReadSession>;
  readCellChunk(
    sessionId: string,
    byteOffset: number,
    maxBytes: number
  ): Promise<CellReadChunk>;
  closeCellReadSession(sessionId: string): Promise<void>;
  openQueryReadSession(sql: string): Promise<QueryReadSession>;
  readQueryRows(sessionId: string, maxRows: number, maxBytes?: number): Promise<QueryReadChunk>;
  closeQueryReadSession(sessionId: string): Promise<void>;
  exportDatabase(): Promise<Uint8Array>;
  exportPagedWritableOverlay(): Promise<PagedWritableOverlaySnapshot>;
  applyModifications(mods: ModificationEntry[]): Promise<void>;
  undoModification(mod: ModificationEntry): Promise<void>;
  redoModification(mod: ModificationEntry): Promise<void>;
  flushChanges(): Promise<void>;
  discardModifications(mods: ModificationEntry[]): Promise<void>;
  updateCell(
    table: string,
    rowId: RecordId,
    column: string,
    value: CellValue,
    patch?: string,
    maxEditValueBytes?: number
  ): Promise<RecordId | void>;
  replaceOversizedCell(
    table: string,
    rowId: RecordId,
    column: string,
    value: CellValue,
    expected: OversizedCellMetadata,
    maxEditValueBytes?: number
  ): Promise<RecordId | void>;
  insertRow(
    table: string,
    data: Record<string, CellValue>,
    maxEditValueBytes?: number
  ): Promise<RecordId | undefined>;
  insertRowWithHistory(
    table: string,
    data: Record<string, CellValue>,
    maxEditValueBytes?: number,
    maxUndoSnapshotBytes?: number
  ): Promise<DeletedRow>;
  insertRowsWithHistory(
    table: string,
    rows: Record<string, CellValue>[],
    maxEditValueBytes?: number,
    maxUndoSnapshotBytes?: number
  ): Promise<DeletedRow[]>;
  insertRowBatch(
    table: string,
    rows: Record<string, CellValue>[],
    maxEditValueBytes?: number
  ): Promise<void>;
  deleteRows(
    table: string,
    rowIds: RecordId[],
    maxUndoSnapshotBytes?: number
  ): Promise<DeletedRow[]>;
  deleteColumns(
    table: string,
    columns: string[],
    dropDependentIndexes?: string[],
    expectedCurrentState?: ColumnDropTableState
  ): Promise<ColumnDropTableState>;
  findDependentIndexes(table: string, columns: string[]): Promise<string[]>;
  createTable(table: string, columns: ColumnDefinition[], options?: CreateTableOptions): Promise<ColumnDropTableState>;
  getViewDefinition(view: string): Promise<ViewDefinition>;
  validateViewDefinition(
    view: string,
    selectSql: string,
    intent?: ViewDefinitionIntent
  ): Promise<void>;
  executeReadQuery(sql: string, params?: CellValue[], explain?: boolean, cancellationFlag?: Int32Array): Promise<QueryResultSet>;
  previewViewDefinition(
    view: string,
    selectSql: string,
    limit?: number,
    intent?: ViewDefinitionIntent,
    cancellationFlag?: Int32Array
  ): Promise<QueryResultSet>;
  createView(view: string, selectSql: string): Promise<ViewDefinition>;
  editView(
    view: string,
    selectSql: string,
    preserveTriggers?: boolean,
    expectedSql?: string,
    expectedTriggers?: readonly ViewTriggerDefinition[]
  ): Promise<ViewEditResult>;
  dropView(
    view: string,
    expectedSql?: string,
    expectedTriggers?: readonly ViewTriggerDefinition[]
  ): Promise<ViewDefinition>;
  updateCellBatch(
    table: string,
    updates: CellUpdate[],
    maxEditValueBytes?: number,
    maxUndoSnapshotBytes?: number
  ): Promise<CellUpdateResult[]>;
  addColumn(
    table: string,
    column: string,
    type: string,
    defaultValue?: string
  ): Promise<ColumnDropTableState>;
  fetchTableData(table: string, options: TableQueryOptions): Promise<QueryResultSet>;
  fetchTableCount(table: string, options: TableCountOptions): Promise<TableCountResult>;
  prepareCellHelpers(): Promise<boolean>;
  fetchSchema(): Promise<SchemaSnapshot>;
  getTableInfo(table: string): Promise<ColumnMetadata[]>;
  getPragmas(): Promise<Record<string, CellValue>>;
  setPragma(pragma: string, value: CellValue): Promise<void>;
  ping(): Promise<boolean>;
  writeToFile(
    path: string,
    cancellationFlag?: Int32Array,
    runtime?: RuntimeKnowledge,
    expected?: SaveDestination
  ): Promise<(DatabaseWriteResult & { runtime?: RuntimeKnowledge }) | void>;
  runtimeLearned(): Promise<RuntimeKnowledge | undefined>;
  withoutEditLimit(method: string, args: unknown[], cancellationFlag?: Int32Array): Promise<unknown>;
  withinHostWait(method: string, args: unknown[], at: number, afterMs: number): Promise<unknown>;
}

const WORKER_METHOD_NAMES = [
  'initializeDatabase',
  'runQuery',
  'getCellMetadata',
  'openCellReadSession',
  'readCellChunk',
  'closeCellReadSession',
  'openQueryReadSession',
  'readQueryRows',
  'closeQueryReadSession',
  'exportDatabase',
  'exportPagedWritableOverlay',
  'applyModifications',
  'undoModification',
  'redoModification',
  'flushChanges',
  'discardModifications',
  'updateCell',
  'replaceOversizedCell',
  'insertRow',
  'insertRowWithHistory',
  'insertRowsWithHistory',
  'insertRowBatch',
  'deleteRows',
  'deleteColumns',
  'findDependentIndexes',
  'createTable',
  'getViewDefinition',
  'validateViewDefinition',
  'previewViewDefinition',
  'executeReadQuery',
  'createView',
  'editView',
  'dropView',
  'updateCellBatch',
  'addColumn',
  'fetchTableData',
  'fetchTableCount',
  'prepareCellHelpers',
  'fetchSchema',
  'getTableInfo',
  'getPragmas',
  'setPragma',
  'ping',
  'writeToFile',
  'runtimeLearned',
  'withoutEditLimit',
  'withinHostWait'
] as const satisfies ReadonlyArray<keyof WorkerMethods>;

type MissingWorkerMethod = Exclude<keyof WorkerMethods, typeof WORKER_METHOD_NAMES[number]>;
const COMPLETE_WORKER_METHOD_NAMES: [MissingWorkerMethod] extends [never]
  ? typeof WORKER_METHOD_NAMES
  : never = WORKER_METHOD_NAMES;

type WorkerLogLevel = 'log' | 'warn' | 'error';

function formatWorkerLogArgument(value: unknown): string {
  if (value instanceof Error) return value.message;
  if (typeof value === 'string') return value;
  try {
    const serialized = JSON.stringify(value);
    return serialized === undefined ? String(value) : serialized;
  } catch {
    // Logging must not mask the database failure it is trying to report.
    return String(value);
  }
}

function forwardWorkerLog(level: WorkerLogLevel, args: unknown[]): void {
  const text = args.map(formatWorkerLogArgument).join(' ');
  if (GlobalOutputChannel) {
    GlobalOutputChannel.appendLine(`[Worker/${level}] ${text}`);
  } else {
    console[level]('[Worker]', ...args);
  }
}

/** Keep AbortSignal host-local while exposing its state to synchronous worker code. */
async function callWorkerWithCancellation<T>(
  signal: AbortSignal,
  call: (cancellationFlag?: Int32Array) => Promise<T>
): Promise<T> {
  signal.throwIfAborted();
  const sharedCancellation = createSharedCancellationFlag(signal);
  try {
    const result = await call(sharedCancellation?.flag);
    signal.throwIfAborted();
    return result;
  } catch (error) {
    if (signal.aborted) signal.throwIfAborted();
    throw error;
  } finally {
    sharedCancellation?.dispose();
  }
}

/**
 * History batches execute entries serially in the worker, while one undo/redo
 * entry can carry several payload arrays that each add replay work. Scale the
 * host RPC deadline with the explicit work units so healthy history operations
 * do not time out merely because one invocation contains many steps.
 */

/** Count the payload arrays that make a single history replay scale with stored work. */
function getModificationWorkUnits(modification: ModificationEntry | undefined): number {
  const scaledPayloads = [
    modification?.affectedCells,
    modification?.deletedRows,
    modification?.insertedRows,
    modification?.affectedRowIds,
    modification?.deletedColumns,
    modification?.droppedIndexes,
    modification?.viewDefBefore?.triggers,
    modification?.viewDefAfter?.triggers
  ];
  const workUnits = scaledPayloads.reduce(
    (total, payload) => total + (payload?.length ?? 0),
    0
  );
  return Math.max(1, workUnits);
}

/**
 * Reads that the worker runs under its queryTimeout deadline (the engine's
 * progress handler). Their host deadline must outlast it, or the transport
 * fails a read the setting allows while the worker keeps running it.
 */
const WORKER_READ_METHODS = new Set([
  'executeReadQuery',
  'previewViewDefinition',
  'fetchTableData',
  'fetchTableCount',
  'fetchSchema',
  'getTableInfo',
  'getPragmas',
  'readQueryRows'
]);
const WORKER_READ_TIMEOUT_MARGIN_MS = 2000;

/**
 * The worker's methods, with each edit method sent as one call that says how
 * long the host waits for it: withinHostWait, whose statements the worker
 * stops at that moment, so that an edit never commits after the host has
 * stopped waiting for it (and has no history of it); or, for an edit the user
 * runs again without the limit (edit-limit.ts), withoutEditLimit, which
 * carries the user's Cancel as a flag the worker's statements read.
 */
function routeEdits(proxy: WorkerMethods, hostWaitFor: (method: string, args: unknown[]) => number): WorkerMethods {
  return new Proxy(proxy, {
    get(target, property, receiver) {
      const value: unknown = Reflect.get(target, property, receiver);
      if (typeof property !== 'string' || typeof value !== 'function' || !EDIT_METHODS_WITHOUT_LIMIT.has(property)) return value;
      return (...args: unknown[]) => {
        const lifted = liftedEditLimit();
        if (!lifted) {
          const afterMs = hostWaitFor(property, args);
          return target.withinHostWait(property, args, Date.now() + afterMs, afterMs);
        }
        const cancellation = createSharedCancellationFlag(lifted.signal);
        if (!cancellation) throw new Error('This edit cannot be cancelled here, so it is not run without its time limit');
        return target.withoutEditLimit(property, args, cancellation.flag).finally(() => cancellation.dispose());
      };
    }
  });
}

function getWorkerInvocationTimeout(
  methodName: string,
  parameters: readonly unknown[],
  queryTimeout = 0
): number {
  // Only a SELECT sent through runQuery counts as a read, as on native. No call
  // gets less than the fixed limit, because one call can run several
  // statements under their own deadlines, and a raised queryTimeout raises it
  // for writes too: the engine gives an edit statement max(30 s, queryTimeout).
  const fixedTimeoutMs = desktopTestHostWaitMs ?? DEFAULT_INVOCATION_TIMEOUT_MS;
  const baseTimeoutMs = Math.max(fixedTimeoutMs, queryTimeout + WORKER_READ_TIMEOUT_MARGIN_MS);
  // An edit the user runs again without the limit: its statements get a day,
  // and the user's Cancel stops them.
  if (methodName === 'withoutEditLimit') return NO_EDIT_LIMIT_MS + WORKER_READ_TIMEOUT_MARGIN_MS;
  // An edit's call, which the worker stops when the host would stop waiting
  // for the edit: the host waits the margin longer, for its rollback and answer.
  if (methodName === 'withinHostWait') {
    return getWorkerInvocationTimeout(String(parameters[0]), Array.isArray(parameters[1]) ? parameters[1] : [], queryTimeout)
      + WORKER_READ_TIMEOUT_MARGIN_MS;
  }
  if (WORKER_READ_METHODS.has(methodName)
    || (methodName === 'runQuery' && typeof parameters[0] === 'string' && isReadStatement(parameters[0]))) {
    return baseTimeoutMs;
  }
  let workUnits: number;
  if (methodName === 'applyModifications' || methodName === 'discardModifications') {
    const modifications = parameters[0];
    workUnits = Array.isArray(modifications) ? Math.max(1, modifications.length) : 1;
  } else if (methodName === 'insertRowsWithHistory') {
    // One import batch replaces one guarded insert call per row.
    const rows = parameters[1];
    workUnits = Array.isArray(rows) ? Math.max(1, rows.length) : 1;
  } else if (methodName === 'undoModification' || methodName === 'redoModification') {
    const modification = parameters[0] as ModificationEntry | undefined;
    workUnits = getModificationWorkUnits(modification);
  } else {
    return baseTimeoutMs;
  }

  // Past ten fixed intervals, fail into DatabaseDocument's reconnect/reload
  // recovery instead of letting a hung worker invocation survive the session.
  return Math.min(
    Math.max(10 * fixedTimeoutMs, baseTimeoutMs),
    baseTimeoutMs * workUnits
  );
}

// ============================================================================
// Worker Factory
// ============================================================================

const MAX_LOGGED_TABLES = 5;
const MAX_LOGGED_TABLE_NAME_CHARS = 64;
/** A path a file gives: as long as any SQLite reads from a journal on macOS and Linux. */
const MAX_LOGGED_PATH_CHARS = 512;

/** Text from a database, or a file beside it, for one output line: quoted, control characters escaped, at most `most` characters. */
function asLogged(text: string, most: number): string {
  return JSON.stringify(text.length > most ? `${text.slice(0, most)}...` : text)
    .replace(/[\u007f-\u009f\u2028\u2029]/g, character => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

/** Name a few tables for one output line; the names come from the file. */
function describeTables(tables: readonly ModuleTable[]): string {
  const names = tables.slice(0, MAX_LOGGED_TABLES).map(({ table }) => asLogged(table, MAX_LOGGED_TABLE_NAME_CHARS));
  const more = tables.length - names.length;
  return `${tables.length === 1 ? 'table' : 'tables'} ${names.join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
}

function moduleNames(tables: readonly ModuleTable[]): string {
  return [...new Set(tables.map(({ module }) => module))].join(', ');
}

/**
 * A refusal of a file beside a database as the output channel gives it: the
 * native worker's own text, which names the request it refused, where the
 * refusal is the worker's (`workerText`).
 */
function refusalAsLogged(refusal: unknown): string {
  const workerText = (refusal as { workerText?: unknown } | undefined)?.workerText;
  return typeof workerText === 'string' ? workerText : errorText(refusal);
}

/** Whether `error`, or what it carries, refuses a file beside a database (`JOURNAL_RECOVERY_REFUSED`). */
function refusedBeside(error: unknown): boolean {
  return [error, (error as { cause?: unknown } | undefined)?.cause]
    .some(each => (each as { code?: unknown } | undefined)?.code === JOURNAL_RECOVERY_REFUSED);
}

/**
 * Open a file with the WebAssembly engine when its schema uses a virtual-table
 * module that only that engine has (FTS3/FTS4), so those tables can be read and
 * edited. The native build leaves the modules out because they would parse
 * index data from the file unsandboxed. The file
 * stays native as `moveToWasm` says.
 * A check that cannot finish also keeps native: the native connection then
 * behaves as it did before this check existed, and its next query reports
 * the same error. A check refused for a file beside the database throws that
 * refusal, which the open shows as it shows one at the open.
 *
 * @returns The WebAssembly connection, or undefined to keep the native one
 */
async function openWithModulesNativeLacks(
  nativeConnection: EstablishedDatabaseConnection,
  fileUri: vsc.Uri,
  displayName: string,
  openWasm: () => Promise<EstablishedDatabaseConnection>,
  discardWasm: () => void
): Promise<EstablishedDatabaseConnection | undefined> {
  if (!nativeConnection.findTablesWithMissingModules) return undefined;
  const log = (line: string): undefined => {
    GlobalOutputChannel?.appendLine(`[SQLite Explorer] ${displayName}: ${line}`);
    return undefined;
  };
  const describeError = (error: unknown): string => (error instanceof Error ? error.message : String(error));

  let result: ModuleCheckResult;
  try {
    result = await nativeConnection.findTablesWithMissingModules(WASM_ONLY_VIRTUAL_TABLE_MODULES);
  } catch (error) {
    // A file beside the database refused since the open (the worker checks
    // before each request) is the open's case, and the caller's.
    if (refusedBeside(error)) throw error;
    return log(`could not check the schema for virtual-table modules the native SQLite engine lacks (${describeError(error)}); using the native engine.`);
  }
  if (!result.checked) {
    return log(`did not check which virtual tables use ${WASM_ONLY_VIRTUAL_TABLE_MODULES.join(', ')}: ${result.reason}. Using the native engine, which does not include them.`);
  }
  if (result.tables.length === 0) return undefined;

  return moveToWasm(
    `${describeTables(result.tables)} ${result.tables.length === 1 ? 'uses' : 'use'} `
      + `${moduleNames(result.tables)}, which the native SQLite engine does not include`,
    'so the file stays on the native engine and those tables will not open',
    fileUri,
    displayName,
    openWasm,
    discardWasm,
    undefined,
    { file: nativeConnection.file, refuse: false }
  );
}

/**
 * Open a file with the WebAssembly engine in place of its native connection,
 * for the reason `subject` gives. The file stays native, with one output line
 * ending in `stays`, when it is over the WebAssembly size limit, when its
 * -wal holds frames the WebAssembly engine cannot read (it would open a stale
 * read-only copy; `walHoldsFrames` decides, by default from the -wal's size),
 * or when the WebAssembly engine cannot open it or load its schema: the native
 * connection is kept open until both succeed.
 *
 * @returns The WebAssembly connection, or undefined to keep the native one
 */
async function moveToWasm(
  subject: string,
  stays: string,
  fileUri: vsc.Uri,
  displayName: string,
  openWasm: () => Promise<EstablishedDatabaseConnection>,
  discardWasm: () => void,
  walHoldsFrames: (uri: vsc.Uri) => Promise<boolean> = async uri => await statWalSize(uri) > WAL_HEADER_SIZE_BYTES,
  native?: { file?: string; refuse: boolean }
): Promise<EstablishedDatabaseConnection | undefined> {
  const log = (line: string): undefined => {
    GlobalOutputChannel?.appendLine(`[SQLite Explorer] ${displayName}: ${line}`);
    return undefined;
  };
  const describeError = (error: unknown): string => (error instanceof Error ? error.message : String(error));
  const stayNative = (reason: string): undefined => log(`${subject}. ${reason}, ${stays}.`);
  const maxSize = getMaximumFileSizeBytes();
  let size: number;
  try {
    size = (await vsc.workspace.fs.stat(fileUri)).size;
  } catch (error) {
    return stayNative(`Its size could not be read (${describeError(error)})`);
  }
  // The same gate the WebAssembly open enforces (0 is unlimited).
  if (maxSize !== 0 && size > maxSize) {
    return stayNative(
      `The file (${(size / (2 ** 20)).toFixed(2)} MB) is larger than sqliteExplorer.maxFileSize `
      + `(${(maxSize / (2 ** 20)).toFixed(2)} MB), which bounds the WebAssembly engine`
    );
  }
  if (await walHoldsFrames(fileUri)) {
    return stayNative('Its -wal file holds changes the WebAssembly engine cannot read');
  }
  let wasmConnection: EstablishedDatabaseConnection;
  try {
    wasmConnection = await openWasm();
  } catch (error) {
    return stayNative(`The WebAssembly engine could not open it (${describeError(error)})`);
  }
  try {
    // SQLite reads the schema for the first statement that needs it, not at
    // the open, and the WebAssembly build refuses some schemas the native
    // build accepts (a libm math function in an index). Every statement
    // would then fail, where native still reads the file's ordinary tables.
    await wasmConnection.databaseOps.executeQuery('SELECT 1 FROM sqlite_schema LIMIT 0');
  } catch (error) {
    try {
      discardWasm();
    } catch (releaseError) {
      log(`could not release the WebAssembly worker (${describeError(releaseError)}).`);
    }
    return stayNative(`The WebAssembly engine could not load its schema (${describeError(error)})`);
  }
  // The WebAssembly engine reads the file by its name again: it must have
  // read the file the native engine was checked to have open. It reads once
  // more where it did not. Then a native connection opened by name is not
  // kept in its place (refuse); one checked by its descriptor is.
  const nativeFile = native?.file;
  if (nativeFile !== undefined && wasmConnection.file !== nativeFile) {
    discardWasm();
    try {
      wasmConnection = await openWasm();
      if (wasmConnection.file !== nativeFile) {
        throw new Error(vsc.l10n.t('{0} was replaced by another file while it was being opened. Open it again.', displayName));
      }
      await wasmConnection.databaseOps.executeQuery('SELECT 1 FROM sqlite_schema LIMIT 0');
    } catch (error) {
      discardWasm();
      if (native!.refuse) throw error;
      return stayNative(`The WebAssembly engine could not open the file the native engine has open (${describeError(error)})`);
    }
  }

  // The WebAssembly build has every module the native build has, so the move
  // loses no table (native_module_fallback.test.ts compares the two builds).
  log(`${subject}; opening it with the WebAssembly engine.`);
  return wasmConnection;
}

/**
 * Create a database connection bundle.
 *
 * Attempts to use native SQLite (txiki-js) for better performance.
 * Falls back to sql.js (WebAssembly) when native is unavailable or fails, and
 * moves a file whose schema uses FTS3/FTS4 to it (openWithModulesNativeLacks).
 *
 * IMPORTANT: The fallback to WASM happens at bundle creation time. If native
 * backend creation succeeds but file open fails later (e.g., due to macOS
 * sandboxing), we wrap the native bundle to catch those errors and create
 * a hybrid that can fall back at connection time.
 *
 * @param extensionUri - Extension installation directory URI
 * @param _reporter - Optional telemetry reporter
 * @returns Connection bundle with worker methods
 */
export async function createDatabaseConnection(
  extensionUri: vsc.Uri,
  _reporter?: TelemetryReporter
): Promise<DatabaseConnectionBundle> {
  if (desktopTestBackend === 'wasm') {
    GlobalOutputChannel?.appendLine('[DesktopTest] Forcing WebAssembly SQLite backend');
    return import.meta.env?.VSCODE_BROWSER_EXT
      ? createWasmDatabaseConnection(extensionUri, _reporter)
      : createWasmDatabaseConnectionWithViews(extensionUri, _reporter);
  }

  // Try native SQLite first (desktop Node.js only)
  if (!import.meta.env?.VSCODE_BROWSER_EXT && nativeSupport) {
    const extensionPath = extensionUri.fsPath;
    if (await nativeSupport.isNativeAvailable(extensionPath)) {
      try {
        GlobalOutputChannel?.appendLine('[SQLite Explorer] Using native SQLite backend');
        const nativeBundle = await nativeSupport.createNativeDatabaseConnection(
          extensionUri,
          _reporter,
          GlobalOutputChannel,
          getQueryTimeout()
        );

        // Wrap the native bundle to provide fallback to WASM if file open fails
        // This handles cases where native SQLite can't access a specific file
        // (e.g., macOS sandboxing, permission issues, file locked)
        let wasmBundlePromise: Promise<DatabaseConnectionBundle> | undefined;
        let wasmBundle: DatabaseConnectionBundle | null = null;
        let nativeDisposed = false;
        let wasmDisposed = false;
        let wrapperDisposed = false;
        // Set once an open moved to WebAssembly by choice rather than failure,
        // so a later open through this bundle (a failed hot-exit replay reopens
        // read-only) lands on the same engine.
        let movedToWasm = false;
        // The copies read-only views were opened from (viewOfJournal), removed with the bundle.
        const recoveredViews: RecoveredView[] = [];

        const disposeNative = (): void => {
          if (nativeDisposed) return;
          nativeDisposed = true;
          nativeBundle.workerMethods[Symbol.dispose]();
        };
        const disposeWasm = (): void => {
          if (!wasmBundle || wasmDisposed) return;
          wasmDisposed = true;
          wasmBundle.workerMethods[Symbol.dispose]();
        };
        // Release a WebAssembly worker that will not be used, with its copy of
        // the file. A later open through this bundle starts a new one.
        const discardWasm = (): void => {
          try {
            disposeWasm();
          } finally {
            wasmBundlePromise = undefined;
            wasmBundle = null;
            wasmDisposed = false;
          }
        };
        const getWasmBundle = async (): Promise<DatabaseConnectionBundle> => {
          if (wrapperDisposed) throw new Error('Database connection bundle has been disposed');
          wasmBundlePromise ??= createWasmDatabaseConnection(extensionUri, _reporter);
          try {
            const created = await wasmBundlePromise;
            wasmBundle = created;
            if (wrapperDisposed) {
              disposeWasm();
              throw new Error('Database connection bundle was disposed during WASM fallback');
            }
            return created;
          } catch (error) {
            // Permit an explicit retry after a factory-level failure. A bundle
            // that was created and then disposed remains recorded above.
            if (!wasmBundle) wasmBundlePromise = undefined;
            throw error;
          }
        };

        // An open on WebAssembly, the engine chosen or the one left: a journal
        // that holds a transaction gives a read-only view (viewAfterJournalRefusal).
        const establishOnWasm = async (
          fileUri: vsc.Uri,
          displayName: string,
          forceReadOnly: boolean | undefined,
          autoCommit: boolean | undefined,
          besideRefusal?: string
        ): Promise<EstablishedDatabaseConnection> => {
          try {
            return await (await getWasmBundle()).establishConnection(fileUri, displayName, forceReadOnly, autoCommit, undefined, undefined, besideRefusal);
          } catch (refusal) {
            const viewed = await viewAfterJournalRefusal(refusal, fileUri, displayName, forceReadOnly, autoCommit, recoveredViews, async () => {
              discardWasm();
              return getWasmBundle();
            });
            if (viewed === undefined) throw refusal;
            return viewed;
          }
        };
        // The native engine does not use a file beside the database that SQLite
        // would take as part of it (its own check, or the one its library holds
        // on the file SQLite opened, which can refuse where this host's passes).
        // The document opens read-only on WebAssembly, which uses none of them,
        // and Save As writes it to another file; its engine is opened as for
        // edits, as where this host's own check refuses (besideFileRefused). A
        // journal that holds a transaction is then one whose owner is not
        // confirmed (takeRecoveredView).
        const openAfterBesideRefusal = async (
          fileUri: vsc.Uri,
          displayName: string,
          forceReadOnly: boolean | undefined,
          autoCommit: boolean | undefined,
          nativeError: unknown
        ): Promise<EstablishedDatabaseConnection> => {
          // The refusal itself, which the native engine's open error carries.
          const refusal = (nativeError as { cause?: unknown }).cause ?? nativeError;
          const held = journalHeldBeside(fileUri);
          if (held !== undefined) {
            return viewOfJournal(held, fileUri, displayName, forceReadOnly, autoCommit, refusal, recoveredViews, getWasmBundle, () => { throw refusal; });
          }
          let connection: EstablishedDatabaseConnection;
          try {
            connection = await establishOnWasm(fileUri, displayName, forceReadOnly, autoCommit, errorText(refusal));
          } catch (error) {
            throw alsoRefused(error, refusal, 'It could not be shown read-only either');
          }
          // Read-only already: the open has said why, where that is not the
          // user's own choice; the refusal is written down all the same.
          if (connection.isReadOnly) {
            GlobalOutputChannel?.appendLine(`[SQLite Explorer] ${displayName}: ${refusalAsLogged(refusal)}`);
            return connection;
          }
          warnBesideRefused(displayName, refusalAsLogged(refusal), errorText(refusal));
          return { ...connection, isReadOnly: true, besideRefused: true };
        };

        const workerMethods = {
          ...nativeBundle.workerMethods,
          [Symbol.dispose]: (): void => {
            if (wrapperDisposed) return;
            wrapperDisposed = true;
            const failures: unknown[] = [];
            try {
              disposeNative();
            } catch (error) {
              failures.push(error);
            }
            try {
              disposeWasm();
            } catch (error) {
              failures.push(error);
            }
            // Close a fallback that is still being constructed. This branch is
            // normally unreachable through DatabaseDocument's lifecycle but
            // keeps the bundle ownership contract complete under races.
            if (wasmBundlePromise && !wasmBundle) {
              void wasmBundlePromise.then(bundle => {
                wasmBundle = bundle;
                disposeWasm();
              }).catch(() => {});
            }
            for (const view of recoveredViews.splice(0)) removeRecoveredView(view);
            if (failures.length > 0) {
              throw new AggregateError(failures, 'Failed to dispose database connection workers');
            }
          },
          // As Symbol.dispose, with the native engine's process stopped and waited for.
          [Symbol.asyncDispose]: async (): Promise<void> => {
            const stopNative = nativeDisposed ? undefined : nativeBundle.workerMethods[Symbol.asyncDispose];
            if (!stopNative) {
              workerMethods[Symbol.dispose]();
              return;
            }
            nativeDisposed = true;
            const gone = stopNative();
            try {
              workerMethods[Symbol.dispose]();
            } finally {
              await gone;
            }
          }
        };

        return {
          workerMethods,
          async establishConnection(fileUri, displayName, forceReadOnly, autoCommit, backupEngine, openIn) {
            if (wrapperDisposed) throw new Error('Database connection bundle has been disposed');
            // The native engine opens files by local path, so only file: URIs go
            // to it. Any other (the older side of a Git comparison, a remote file)
            // is read through its own file system, whatever engine made its backup.
            if (fileUri.scheme !== 'file' || (desktopTestBackend !== 'native' && (movedToWasm || backupEngine === 'wasm'))) {
              // A WebAssembly backup's unsaved edits exist only in it, so its
              // restore must not land on native, which would drop them.
              const connection = await establishOnWasm(fileUri, displayName, forceReadOnly, autoCommit);
              movedToWasm = true;
              disposeNative();
              return connection;
            }
            let nativeConnection: EstablishedDatabaseConnection;
            try {
              // Native opens do not buffer the database. WASM fallback keeps
              // its own configured size checks if the native open fails.
              nativeConnection = await nativeBundle.establishConnection(fileUri, displayName, forceReadOnly, autoCommit, undefined, openIn);
            } catch (nativeErr) {
              disposeNative();
              // A rollback journal that names a transaction across several
              // databases: read-only, from a copy (recoveredView.ts).
              const recordFor = desktopTestBackend === 'native' ? undefined : superJournalRecordRefused(nativeErr);
              if (recordFor !== undefined) return viewOfJournal(recordFor, fileUri, displayName, forceReadOnly, autoCommit, nativeErr, recoveredViews, getWasmBundle);
              if (desktopTestBackend === 'native') throw nativeErr;
              if ((nativeErr as { cause?: { code?: unknown } } | undefined)?.cause?.code === JOURNAL_RECOVERY_REFUSED) {
                return openAfterBesideRefusal(fileUri, displayName, forceReadOnly, autoCommit, nativeErr);
              }
              // Native failed - fall back to WASM
              GlobalOutputChannel?.appendLine(`[SQLite Explorer] Native file open failed, falling back to WASM: ${nativeErr instanceof Error ? nativeErr.message : String(nativeErr)}`);
              return establishOnWasm(fileUri, displayName, forceReadOnly, autoCommit);
            }
            // A native backup's edits are in the file already; replaying them
            // on WebAssembly would apply them twice.
            if (desktopTestBackend === 'native' || backupEngine === 'native') return nativeConnection;
            // A read-only connection cannot roll a journal back, so SQLite
            // refuses every read of a database whose journal is hot: it opens
            // as the WebAssembly view instead (viewOfJournal).
            const heldBeside = nativeConnection.isReadOnly ? journalHeldBeside(fileUri) : undefined;
            if (heldBeside !== undefined) {
              const refused = await nativeConnection.databaseOps.executeQuery('PRAGMA schema_version').then(() => undefined, (error: unknown) => error ?? new Error('refused'));
              if (refused !== undefined) {
                disposeNative();
                return viewOfJournal(heldBeside, fileUri, displayName, forceReadOnly, autoCommit, refused, recoveredViews, getWasmBundle);
              }
            }
            const openWasm = async (): Promise<EstablishedDatabaseConnection> =>
              (await getWasmBundle()).establishConnection(fileUri, displayName, forceReadOnly, autoCommit);
            // Checked by name only, in a folder others may rename in: on the
            // WebAssembly engine where it can open the file.
            const folder = nativeConnection.openedByName;
            let movedByName: EstablishedDatabaseConnection | undefined;
            try {
              movedByName = folder === undefined ? undefined : await moveToWasm(
                `the native engine could not confirm which file it opened, and other accounts may rename in '${folder}'`,
                'so the file stays on the native engine',
                fileUri,
                displayName,
                openWasm,
                discardWasm,
                // Only a -wal SQLite would read keeps it native here.
                walHoldsValidFrame,
                { file: nativeConnection.file, refuse: true }
              );
            } catch (error) {
              disposeNative();
              throw error;
            }
            let wasmConnection: EstablishedDatabaseConnection | undefined;
            try {
              wasmConnection = movedByName
                ?? await openWithModulesNativeLacks(nativeConnection, fileUri, displayName, openWasm, discardWasm);
            } catch (error) {
              if (!refusedBeside(error)) throw error;
              // Refused since the open: shown as a refusal at the open is.
              disposeNative();
              return openAfterBesideRefusal(fileUri, displayName, forceReadOnly, autoCommit, error);
            }
            if (!wasmConnection) return nativeConnection;
            movedToWasm = true;
            // Stopping the worker kills its process, which keeps its lock on
            // a WAL database until it has exited: a save made at once then
            // found the file locked. Closing the database releases the lock
            // first and removes the -wal and -shm the open created.
            try {
              await nativeConnection.closeDatabase?.();
            } catch (error) {
              GlobalOutputChannel?.appendLine(
                `[SQLite Explorer] ${displayName}: the native engine could not close the database before stopping `
                + `(${error instanceof Error ? error.message : String(error)}).`
              );
            }
            disposeNative();
            return wasmConnection;
          }
        };
      } catch (err) {
        if (desktopTestBackend === 'native') throw err;
        GlobalOutputChannel?.appendLine(`[SQLite Explorer] Native SQLite failed, falling back to WASM: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  if (desktopTestBackend === 'native') {
    throw new Error('Native SQLite backend is unavailable on this platform');
  }

  // Fall back to WASM (sql.js)
  GlobalOutputChannel?.appendLine('[SQLite Explorer] Using WebAssembly SQLite backend');
  // VS Code for the Web has no file system and no process to roll a copy
  // back: there such a database stays refused (assertNoRecoveryBearingRollbackJournal).
  return import.meta.env?.VSCODE_BROWSER_EXT
    ? createWasmDatabaseConnection(extensionUri, _reporter)
    : createWasmDatabaseConnectionWithViews(extensionUri, _reporter);
}

/**
 * Create a database connection using sql.js (WebAssembly).
 *
 * Browser VS Code runs sql.js in-process to avoid CSP-blocked workers.
 * Desktop VS Code keeps sql.js in a worker thread to avoid blocking the
 * extension host during database operations.
 *
 * @param extensionUri - Extension installation directory URI
 * @param _reporter - Optional telemetry reporter
 * @returns Connection bundle with worker methods
 */
async function createWasmDatabaseConnection(
  extensionUri: vsc.Uri,
  _reporter?: TelemetryReporter
): Promise<DatabaseConnectionBundle> {
  if (import.meta.env?.VSCODE_BROWSER_EXT === true) {
    return createInProcessWasmDatabaseConnection(extensionUri);
  }

  return createWorkerBackedWasmDatabaseConnection(extensionUri);
}

/**
 * The WebAssembly engine on the desktop, where a database whose rollback
 * journal holds a transaction opens as a read-only view (viewAfterJournalRefusal).
 */
async function createWasmDatabaseConnectionWithViews(
  extensionUri: vsc.Uri,
  _reporter?: TelemetryReporter
): Promise<DatabaseConnectionBundle> {
  const first = await createWasmDatabaseConnection(extensionUri, _reporter);
  const bundles = [first];
  const views: RecoveredView[] = [];
  let disposed = false;
  return {
    workerMethods: {
      ...first.workerMethods,
      [Symbol.dispose]: (): void => {
        if (disposed) return;
        disposed = true;
        const failures: unknown[] = [];
        for (const bundle of bundles.splice(0)) {
          try {
            bundle.workerMethods[Symbol.dispose]();
          } catch (error) {
            failures.push(error);
          }
        }
        for (const view of views.splice(0)) removeRecoveredView(view);
        if (failures.length > 0) throw new AggregateError(failures, 'Failed to dispose database connection workers');
      }
    },
    async establishConnection(fileUri, displayName, forceReadOnly, autoCommit, ...rest) {
      if (disposed) throw new Error('Database connection bundle has been disposed');
      try {
        return await bundles[bundles.length - 1].establishConnection(fileUri, displayName, forceReadOnly, autoCommit, ...rest);
      } catch (refusal) {
        const viewed = await viewAfterJournalRefusal(refusal, fileUri, displayName, forceReadOnly, autoCommit, views, async () => {
          const fresh = await createWorkerBackedWasmDatabaseConnection(extensionUri);
          if (disposed) {
            fresh.workerMethods[Symbol.dispose]();
            throw refusal;
          }
          bundles.push(fresh);
          return fresh;
        });
        if (viewed === undefined) throw refusal;
        return viewed;
      }
    }
  };
}

/** The WebAssembly worker's refusal of a rollback journal that holds a transaction (sqlite-db.ts). */
const JOURNAL_HOLDS_TRANSACTION = /^.*Sibling rollback journal '.*' has a valid SQLite header and may require crash recovery/s;

/**
 * The WebAssembly engine reads a database's main file alone, so it refuses
 * one whose rollback journal holds a transaction, unfinished or still being
 * written, which SQLite would roll back on the file first. On the desktop such
 * a database opens read-only instead, from a copy rolled back as SQLite would
 * (takeRecoveredView), on a worker of its own (`fresh`): the refused open
 * ended its worker. A journal whose owner could not change the database is
 * not used (assertSidecarsUsable); the view is then the main file alone.
 * Nothing is written beside the file; Save As writes the view to another file.
 * A journal gone by the time the view is taken belonged to a transaction that
 * has ended, and the file is opened again as it is, once; so is a file whose
 * refused journal is beside a link's name only, which is refused again.
 * Undefined where the refusal is another.
 */
async function viewAfterJournalRefusal(
  refusal: unknown,
  fileUri: vsc.Uri,
  displayName: string,
  forceReadOnly: boolean | undefined,
  autoCommit: boolean | undefined,
  views: RecoveredView[],
  fresh: () => Promise<DatabaseConnectionBundle>
): Promise<EstablishedDatabaseConnection | undefined> {
  if (fileUri.scheme !== 'file' || !JOURNAL_HOLDS_TRANSACTION.test(errorText(refusal))) return undefined;
  const databasePath = journalHeldBeside(fileUri);
  // Gone since, or beside another name: the file is opened once more as it is.
  if (databasePath === undefined) return (await fresh()).establishConnection(fileUri, displayName, forceReadOnly, autoCommit);
  return viewOfJournal(databasePath, fileUri, displayName, forceReadOnly, autoCommit, refusal, views, fresh);
}

/** The resolved path of the local database `fileUri` names, where the journal beside it holds a transaction (journalHoldsTransaction). */
function journalHeldBeside(fileUri: vsc.Uri): string | undefined {
  if (fileUri.scheme !== 'file') return undefined;
  const fs = require('fs') as typeof import('fs');
  try {
    const databasePath = fs.realpathSync.native(fileUri.fsPath);
    return journalHoldsTransaction(fs, databasePath) ? databasePath : undefined;
  } catch {
    return undefined;
  }
}

/** The read-only view of the database at `databasePath`, opened on `fresh()` (viewAfterJournalRefusal). */
async function viewOfJournal(
  databasePath: string,
  fileUri: vsc.Uri,
  displayName: string,
  forceReadOnly: boolean | undefined,
  autoCommit: boolean | undefined,
  refusal: unknown,
  views: RecoveredView[],
  fresh: () => Promise<DatabaseConnectionBundle>,
  besideUsable: (databasePath: string) => void = process.platform === 'win32' ? assertSidecarsUsableHere : assertSidecarsUsable
): Promise<EstablishedDatabaseConnection> {
  let view: RecoveredView;
  try {
    view = await takeRecoveredView(require('fs') as typeof import('fs'), databasePath, besideUsable, getMaximumFileSizeBytes());
  } catch (error) {
    if (error instanceof DatabaseFileSizeLimitError) throw alsoRefused(error, refusal, 'It could not be shown read-only from a copy either');
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' && (error as NodeJS.ErrnoException).path === `${databasePath}-journal`) {
      return (await fresh()).establishConnection(fileUri, displayName, forceReadOnly, autoCommit);
    }
    throw new Error(
      `${errorText(refusal)} It could not be shown read-only from a copy either: ${errorText(error)}.`,
      { cause: refusal }
    );
  }
  return openRecoveredViewOn(await fresh().catch(error => { removeRecoveredView(view); throw error; }), databasePath, view, displayName, autoCommit, views);
}

/**
 * Opens on `bundle` the read-only view (`view`) of the database at
 * `databasePath`, recorded as the database's own file, and keeps the copy
 * in `views` to remove.
 */
async function openRecoveredViewOn(
  bundle: DatabaseConnectionBundle,
  databasePath: string,
  view: RecoveredView,
  displayName: string,
  autoCommit: boolean | undefined,
  views: RecoveredView[]
): Promise<EstablishedDatabaseConnection> {
  try {
    // The copy is this view's alone: its engine is opened as for edits, so that
    // Save As can write a large copy page by page, and the document is read-only.
    const connection = await bundle.establishConnection(vsc.Uri.file(view.path), displayName, false, autoCommit);
    views.push(view);
    // The copy holds no -wal: where one beside the file holds frames, the
    // refused open has said that the data shown may be incomplete.
    warnRecoveredView(displayName, databasePath, view);
    // Where the log beside the file holds changes, the view leaves them out,
    // and so does a copy written from it.
    return {
      ...connection, isReadOnly: true, file: view.file, folder: undefined, recoveredView: true,
      ...(logHoldsFrames(databasePath) ? { walFramesUnread: true } : {})
    };
  } catch (error) {
    removeRecoveredView(view);
    throw error;
  }
}

/**
 * Create a browser-safe WASM database connection.
 *
 * VS Code Web enforces Trusted Types (require-trusted-types-for 'script') on the
 * browser extension host with a fixed trusted-types policy allowlist, so
 * `new Worker(blobUrl)` with a plain string URL is blocked ("This document
 * requires 'TrustedScriptURL' assignment") and the worker never starts. (The CSP
 * does allow worker-src 'self' blob:; the blocker is Trusted Types, not
 * worker-src. WebAssembly instantiation is permitted.) This bundle therefore runs
 * the sql.js endpoint directly in the extension host and lets thrown
 * initialization/query errors reject the original operation.
 */
async function createInProcessWasmDatabaseConnection(
  extensionUri: vsc.Uri
): Promise<DatabaseConnectionBundle> {
  // The browser endpoint has no RPC worker envelope to carry engine warnings,
  // so bridge the same logger directly to the extension output channel.
  const endpoint = createWorkerEndpoint((level, ...args) => {
    forwardWorkerLog(level, args);
  });

  return {
    workerMethods: {
      ...endpoint,
      // Free the in-process sql.js WASM heap when the document is disposed.
      // Unlike the Node worker path (which terminates the whole thread), the
      // browser engine lives in the extension host, so closing a database must
      // explicitly shut the engine down or its WASM memory leaks until reload.
      [Symbol.dispose]: () => { endpoint.dispose(); }
    },

    /**
     * Establish a database connection in the browser extension host.
     *
     * The browser path must read binary content through VS Code's workspace
     * filesystem because local file paths are not available in vscode.dev.
     */
    async establishConnection(
      fileUri: vsc.Uri,
      displayName: string,
      forceReadOnly?: boolean,
      autoCommit?: boolean
    ) {
      // Browser mode always reads database bytes through the VS Code filesystem.
      // There is no file-path fast path because the web extension host cannot
      // access local disk paths directly.
      const [{ bytes: dbContent, linked }, walSize, journalHeld] = await Promise.all([
        loadDatabaseFile(fileUri),
        statWalSize(fileUri),
        journalHeldThrough(fileUri)
      ]);
      const hasActiveWal = walSize > 0;
      // sql.js opens one main database image and cannot merge a separate WAL
      // file, so browser editing is disabled when committed WAL pages may be
      // absent from the main database bytes that save() would later overwrite.
      // Nor can it roll back a journal that holds a transaction, and the web
      // cannot tell whose that journal is: a save over the file would leave it
      // for the next SQLite to roll into what was saved. Such a database opens
      // read-only as its main file is, and Save As writes it to another file.
      const readOnlyMode = (forceReadOnly ?? false) || hasActiveWal || journalHeld;
      if (journalHeld) {
        warnMainFileAlone(displayName, `${fileUri.path}-journal`, 'VS Code for the Web can neither tell whose it is nor roll it back');
      }

      // Preload sql.js WASM bytes from the extension assets directory so
      // WebAssembly instantiation does not depend on worker-relative URLs.
      const wasmUri = vsc.Uri.joinPath(extensionUri, 'assets', 'sqlite3.wasm');
      const wasmContent = await vsc.workspace.fs.readFile(wasmUri);

      const initConfig: DatabaseInitConfig = {
        content: dbContent,
        maxSize: getMaximumFileSizeBytes(),
        resourceMap: {},
        wasmBinary: wasmContent,
        readOnlyMode,
        queryTimeout: getQueryTimeout()
      };

      const result = await endpoint.initializeDatabase(displayName, initConfig);

      const operationsFacade: DatabaseOperations = {
        engineKind: Promise.resolve('wasm'),
        executeQuery: (sql: string, params?: CellValue[], signal?: AbortSignal) =>
          endpoint.runQuery(sql, params, signal),
        getCellMetadata: (target: CellReadTarget) =>
          endpoint.getCellMetadata(target),
        openCellReadSession: (target: CellReadTarget) =>
          endpoint.openCellReadSession(target),
        readCellChunk: (sessionId: string, byteOffset: number, maxBytes: number) =>
          endpoint.readCellChunk(sessionId, byteOffset, maxBytes),
        closeCellReadSession: (sessionId: string) =>
          endpoint.closeCellReadSession(sessionId),
        openQueryReadSession: (sql: string) =>
          endpoint.openQueryReadSession(sql),
        readQueryRows: (sessionId: string, maxRows: number, maxBytes?: number) =>
          endpoint.readQueryRows(sessionId, maxRows, maxBytes),
        closeQueryReadSession: (sessionId: string) =>
          endpoint.closeQueryReadSession(sessionId),
        // In-process facade plumbing; persistence policy belongs to the caller.
        serializeDatabase: () => endpoint.exportDatabase(),
        applyModifications: (mods: ModificationEntry[], signal?: AbortSignal) =>
          endpoint.applyModifications(mods, signal),
        undoModification: (mod: ModificationEntry) =>
          endpoint.undoModification(mod),
        redoModification: (mod: ModificationEntry) =>
          endpoint.redoModification(mod),
        flushChanges: (signal?: AbortSignal) =>
          endpoint.flushChanges(signal),
        discardModifications: (mods: ModificationEntry[], signal?: AbortSignal) =>
          endpoint.discardModifications(mods, signal),
        // Preserve JSON merge patches when the browser facade calls the
        // in-process endpoint directly.
        updateCell: (
          table: string,
          rowId: RecordId,
          column: string,
          value: CellValue,
          patch?: string,
          maxEditValueBytes?: number
        ) => endpoint.updateCell(
          table,
          rowId,
          column,
          value,
          patch,
          maxEditValueBytes
        ),
        replaceOversizedCell: (
          table: string,
          rowId: RecordId,
          column: string,
          value: CellValue,
          expected: OversizedCellMetadata,
          maxEditValueBytes?: number
        ) => endpoint.replaceOversizedCell(
          table,
          rowId,
          column,
          value,
          expected,
          maxEditValueBytes
        ),
        insertRow: (
          table: string,
          data: Record<string, CellValue>,
          maxEditValueBytes?: number
        ) => endpoint.insertRow(table, data, maxEditValueBytes),
        insertRowWithHistory: (
          table: string,
          data: Record<string, CellValue>,
          maxEditValueBytes?: number,
          maxUndoSnapshotBytes?: number
        ) => endpoint.insertRowWithHistory(
          table,
          data,
          maxEditValueBytes,
          maxUndoSnapshotBytes
        ),
        insertRowsWithHistory: (
          table: string,
          rows: Record<string, CellValue>[],
          maxEditValueBytes?: number,
          maxUndoSnapshotBytes?: number
        ) => endpoint.insertRowsWithHistory(
          table,
          rows,
          maxEditValueBytes,
          maxUndoSnapshotBytes
        ),
        insertRowBatch: (
          table: string,
          rows: Record<string, CellValue>[],
          maxEditValueBytes?: number
        ) => endpoint.insertRowBatch(table, rows, maxEditValueBytes),
        deleteRows: (table: string, rowIds: RecordId[], maxUndoSnapshotBytes?: number) =>
          endpoint.deleteRows(table, rowIds, maxUndoSnapshotBytes),
        deleteColumns: (
          table: string,
          columns: string[],
          dropDependentIndexes?: string[],
          expectedCurrentState?: ColumnDropTableState
        ) => endpoint.deleteColumns(
          table,
          columns,
          dropDependentIndexes,
          expectedCurrentState
        ),
        findDependentIndexes: (table: string, columns: string[]) =>
          endpoint.findDependentIndexes(table, columns),
        createTable: (table: string, columns: ColumnDefinition[], options?: CreateTableOptions) =>
          endpoint.createTable(table, columns, options),
        getViewDefinition: (view: string) =>
          endpoint.getViewDefinition(view),
        validateViewDefinition: (
          view: string,
          selectSql: string,
          intent?: ViewDefinitionIntent
        ) => endpoint.validateViewDefinition(view, selectSql, intent),
        executeReadQuery: (sql, params, explain, signal) => endpoint.executeReadQuery(sql, params, explain, signal),
        previewViewDefinition: (
          view: string,
          selectSql: string,
          limit?: number,
          intent?: ViewDefinitionIntent,
          signal?: AbortSignal
        ) => endpoint.previewViewDefinition(view, selectSql, limit, intent, signal),
        createView: (view: string, selectSql: string) =>
          endpoint.createView(view, selectSql),
        editView: (
          view: string,
          selectSql: string,
          preserveTriggers?: boolean,
          expectedSql?: string,
          expectedTriggers?: readonly ViewTriggerDefinition[]
        ) => endpoint.editView(
          view,
          selectSql,
          preserveTriggers,
          expectedSql,
          expectedTriggers
        ),
        dropView: (
          view: string,
          expectedSql?: string,
          expectedTriggers?: readonly ViewTriggerDefinition[]
        ) => endpoint.dropView(view, expectedSql, expectedTriggers),
        updateCellBatch: (
          table: string,
          updates: CellUpdate[],
          maxEditValueBytes?: number,
          maxUndoSnapshotBytes?: number
        ) => endpoint.updateCellBatch(
          table,
          updates,
          maxEditValueBytes,
          maxUndoSnapshotBytes
        ),
        addColumn: (table: string, column: string, type: string, defaultValue?: string) =>
          endpoint.addColumn(table, column, type, defaultValue),
        fetchTableData: (table: string, options: TableQueryOptions) =>
          endpoint.fetchTableData(table, options),
        fetchTableCount: (table: string, options: TableCountOptions) =>
          endpoint.fetchTableCount(table, options),
        prepareCellHelpers: () => endpoint.prepareCellHelpers(),
        fetchSchema: () =>
          endpoint.fetchSchema(),
        getTableInfo: (table: string) =>
          endpoint.getTableInfo(table),
        getPragmas: () =>
          endpoint.getPragmas(),
        setPragma: (pragma: string, value: CellValue) =>
          endpoint.setPragma(pragma, value),
        ping: () =>
          endpoint.ping(),
        writeToFile: (path: string, signal?: AbortSignal) =>
          endpoint.writeToFile(path, signal)
      };

      // Reached through a link the file system does not resolve: what SQLite
      // keeps beside the file it leads to cannot be looked at, and a save does
      // not write through a link. Read-only with Save As, as a view is; its
      // engine is opened as for edits, so that a hot-exit backup's edits replay.
      // A document read-only for another reason keeps that reason's note.
      const throughLink = linked && !journalHeld && !result.isReadOnly;
      if (throughLink) warnThroughLink(displayName);
      // Where no save can write, likewise.
      const fileSystemReadOnly = !linked && !journalHeld && !result.isReadOnly && takesNoWrites(fileUri);
      if (fileSystemReadOnly) tellFileSystemReadOnly(displayName, fileUri);
      return {
        databaseOps: serializeOperations(operationsFacade),
        isReadOnly: (result.isReadOnly ?? false) || linked || fileSystemReadOnly,
        storage: result.storage,
        ...(journalHeld ? { recoveredView: true } : throughLink ? { throughLink: true } : fileSystemReadOnly ? { fileSystemReadOnly: true } : {}),
        ...(walSize > WAL_HEADER_SIZE_BYTES ? { walFramesUnread: true } : {})
      };
    }
  };
}

/**
 * Create a Node.js WASM database connection backed by worker_threads.
 *
 * Desktop VS Code is not constrained by the browser extension host CSP, so it
 * keeps the existing worker/RPC path to avoid blocking the extension host.
 */
async function createWorkerBackedWasmDatabaseConnection(
  extensionUri: vsc.Uri
): Promise<DatabaseConnectionBundle> {
  // Node.js environment: use file path directly
  const workerScriptPath = path.resolve(__dirname, './worker.cjs');
  // Its saves' children are ended once it has ended (saveChildHost.ts).
  const children = childrenOfWorker();
  const workerThread: InstanceType<typeof Worker> = new Worker(workerScriptPath, { workerData: children.workerData } as never);
  (workerThread as unknown as { once(event: 'exit', listener: () => void): void }).once('exit', children.ended);
  // A WebAssembly document's saves take SQLite's lock through the bundled
  // runtime: the first such document of the session starts it in the
  // background, so that its first save need not wait for it. A session that
  // opens none starts no runtime here.
  if (!import.meta.env?.VSCODE_BROWSER_EXT) startRuntimeInBackground();
  let terminationError: Error | undefined;
  // The engine's read deadline is the queryTimeout it was opened with, not
  // the current setting.
  let workerQueryTimeout = 0;

  // Create IPC proxy for Node.js worker communication
  // Route worker log messages to the VS Code output channel for visibility.
  // Falls back to console if no output channel is available (e.g., during tests).
  const rpcProxy = connectWorkerPort<WorkerMethods>(
    {
      postMessage: (data: unknown, transfer?: Transferable[]) => {
        // Node accepts postMessage after termination but can never reply. Reject
        // cleanup calls started after disposal instead of waiting for each timer.
        if (terminationError) throw terminationError;
        if (transfer) {
          // worker_threads.Worker postMessage needs TransferListItem[], but we can pass it via any if necessary or let it be inferred if we cast it. Transferable in DOM is ArrayBuffer | MessagePort | ImageBitmap, which intersects with node's TransferListItem (ArrayBuffer | MessagePort | FileHandle | X509Certificate | Blob) at ArrayBuffer and MessagePort.
          workerThread.postMessage(data, transfer as any);
        } else {
          workerThread.postMessage(data);
        }
      },
      on: (event: 'message', handler: (data: unknown) => void) => {
        // Node.js worker_threads uses .on() with direct message payloads.
        (workerThread as unknown as { on(event: string, handler: (data: unknown) => void): void })
          .on(event, handler);
      }
    },
    COMPLETE_WORKER_METHOD_NAMES,
    forwardWorkerLog,
    (methodName, parameters) => getWorkerInvocationTimeout(methodName, parameters, workerQueryTimeout)
  );
  const workerProxy = routeEdits(rpcProxy, (method, args) => getWorkerInvocationTimeout(method, args, workerQueryTimeout));

  // Termination handler
  const terminateWorker = () => {
    if (terminationError) return;
    terminationError = new Error('Database worker terminated before its RPC completed');
    const pending = (workerProxy as Partial<ProxyWithPendingInvocations<WorkerMethods>>)
      .__pendingInvocations;
    try {
      if (pending) rejectPendingInvocations(pending, terminationError);
    } finally {
      // A worker thread that ends closes every descriptor it opened, and with
      // one of a file a save in another thread holds its lock on, that lock
      // (heldLocks.ts): it is ended once no other thread holds a lock, and no
      // lock is taken from then until it has ended. A lock waits for that
      // end for up to `endingWait.ms`; one line says when the thread takes longer.
      const endNow = (): void => {
        const late = setTimeout(() => {
          GlobalOutputChannel?.appendLine(`[SQLite Explorer] Worker thread ${(workerThread as unknown as { threadId?: number }).threadId} has not ended ${endingWait.ms / 1000} s after it was asked to: `
            + 'a call of it that cannot be cut short is still running, and a lock taken in this process meanwhile is refused.');
        }, endingWait.ms);
        (late as { unref?(): void }).unref?.();
        (workerThread as unknown as { once(event: 'exit', listener: () => void): void }).once('exit', () => clearTimeout(late));
        workerThread.terminate();
      };
      if (children.endsNow()) {
        endNow();
      } else {
        void children.settled().then(endNow);
      }
    }
  };

  return {
    workerMethods: {
      ...workerProxy,
      [Symbol.dispose]: terminateWorker
    },

    /**
     * Establish a database connection through the worker.
     *
     * @param fileUri - Database file URI
     * @param displayName - Filename for display
     * @param forceReadOnly - Open in read-only mode
     * @param autoCommit - Commit changes immediately
     * @returns Database handle and read-only status
     */
    async establishConnection(
      fileUri: vsc.Uri,
      displayName: string,
      forceReadOnly?: boolean,
      autoCommit?: boolean,
      _backupEngine?: 'native' | 'wasm',
      _folder?: string,
      besideRefusal?: string
    ) {
      // Keep the configured refusal message ready for local files above
      // maxFileSize. The WASM worker owns the authoritative size gate;
      // the host substitutes the existing user-facing units when it refuses.
      let oversizedFileError: DatabaseFileSizeLimitError | undefined;
      try {
        // Read database file
        // Optimization: If running in Node and file is local, pass path to worker instead of reading content here
        // This avoids blocking the extension host and transferring large buffers
        const isNode = !import.meta.env?.VSCODE_BROWSER_EXT;
        const isLocal = fileUri.scheme === 'file';

        let dbContent: Uint8Array | null = null;
        let filePath: string | undefined;
        let localFileReadOnly = false;
        let linked = false;
        let journalHeld = false;

        if (isNode && isLocal) {
            // Check size limit first
            const maxSize = getMaximumFileSizeBytes();
            const fileStat = await vsc.workspace.fs.stat(fileUri);
            if (maxSize !== 0 && fileStat.size > maxSize) {
               oversizedFileError = new DatabaseFileSizeLimitError(fileStat.size, maxSize);
            }
            filePath = fileUri.fsPath;
            localFileReadOnly = !(await canPersistLocalDatabase(filePath));
        } else {
            // The worker looks beside a local file itself. Of any other, the
            // workspace's file system tells what the journal holds, as in the web.
            [{ bytes: dbContent, linked }, journalHeld] = await Promise.all([loadDatabaseFile(fileUri), journalHeldThrough(fileUri)]);
        }

        // Like the browser guard above, sql.js only ever opens the main
        // database image: committed transactions still sitting in a sibling
        // -wal file are invisible to it, and saving that stale view would
        // erase them from disk. Force read-only whenever the -wal holds
        // frames (size > header; empty or header-only files are clean
        // checkpoint leftovers — see WAL_HEADER_SIZE_BYTES).
        const walSizes = await statWalSizes(fileUri);
        const walSize = Math.max(walSizes.given, walSizes.resolved);
        const hasUncheckpointedWal = walSize > WAL_HEADER_SIZE_BYTES;
        // Through a link whose target's -wal holds frames, a large file opens
        // page-on-demand as a read-only snapshot of its main file, with the
        // warning below (the worker checks the -wal beside the path as given).
        const walFramesBesideTargetOnly = walSizes.given <= WAL_HEADER_SIZE_BYTES
          && walSizes.resolved > WAL_HEADER_SIZE_BYTES;
        if (oversizedFileError !== undefined && hasUncheckpointedWal) {
          // Over the in-memory gate AND carrying (or possibly carrying) WAL
          // frames: the file can neither buffer (over the gate) nor open
          // page-on-demand (the snapshot reads only the main file and would
          // miss the committed WAL transactions). Reject with the actionable
          // checkpoint instruction instead of the bare size error.
          //
          // A WAL-at-rest HEADER (bytes 18/19 == 0x02) with no frame-bearing
          // sibling is a different case and deliberately stays pageable: with
          // this sibling gate clean there are no invisible frames, and the
          // worker-side sniff in openPagedDatabaseEngine (core/sqlite-db.ts)
          // presents such headers to the engine in pageable form.
          //
          // Deliberate final rejection: clear the size-error substitution so
          // the catch below surfaces the checkpoint instruction itself.
          oversizedFileError = undefined;
          throw new Error(
            `${displayName} has uncheckpointed WAL data and exceeds the in-memory size limit for the `
            + 'WebAssembly backend, so it cannot be opened: a page-on-demand snapshot reads only the '
            + 'main database file and would miss the WAL transactions. '
            // Where the native engine refused a file beside the database, no
            // checkpoint here can help until that file is dealt with.
            + (besideRefusal === undefined
              ? 'Run "PRAGMA wal_checkpoint(TRUNCATE)" on the database (or close the program writing to it), then reopen it.'
              : framesRemedy(refusedBesideFile(besideRefusal)))
          );
        }
        if (hasUncheckpointedWal) {
          if (besideRefusal !== undefined) warnFramesBesideRefused(displayName, besideRefusal);
          else warnWalReadOnlyDowngrade(displayName);
        }
        // SQLite cannot use what is under the journal's name as a journal; the
        // main file is read and shown read-only, and nothing there is opened.
        const nodeFs = filePath === undefined ? undefined : getNodeFs();
        const journalNotAFile = nodeFs && journalBesideNotAFile(nodeFs, filePath!);
        if (journalNotAFile) {
          warnJournalReadOnlyDowngrade(displayName, journalNotAFile.journal, journalNotAFile.kind);
        }
        // A save would refuse a file beside it that is not used: the
        // document is read-only instead, and says why. Its engine is opened as
        // for edits, as a view's is (openRecoveredViewOn), so that Save As can
        // write a large file page by page and a hot-exit backup's edits replay.
        const besideRefused = nodeFs && !(forceReadOnly || localFileReadOnly || hasUncheckpointedWal || journalNotAFile)
          ? besideFileRefused(nodeFs, filePath!)
          : undefined;
        if (besideRefused !== undefined) warnBesideRefused(displayName, besideRefused, besideRefusal);
        // A save over the file would leave the journal for the next SQLite to
        // roll into what was saved: read-only, its engine opened as above.
        if (journalHeld) {
          warnMainFileAlone(displayName, `${fileUri.path}-journal`, 'SQLite Explorer can neither tell whose it is nor roll it back on this file system');
        }

        // Load WASM binary from assets directory
        const wasmUri = vsc.Uri.joinPath(extensionUri, 'assets', 'sqlite3.wasm');
        const wasmContent = await vsc.workspace.fs.readFile(wasmUri);

        // Initialize database configuration
        const initConfig: DatabaseInitConfig = {
          content: dbContent,
          filePath,
          maxSize: getMaximumFileSizeBytes(),
          resourceMap: {},
          wasmBinary: wasmContent,
          readOnlyMode: (forceReadOnly ?? false) || localFileReadOnly || hasUncheckpointedWal || !!journalNotAFile,
          queryTimeout: getQueryTimeout(),
          // Desktop local files may use page-on-demand storage above the
          // worker's dedicated paging threshold (writable first, then
          // read-only) after the independent maxSize refusal gate passes.
          // The browser extension host never reaches this bundle, and paged
          // mode is impossible there anyway: workspace.fs is async-only
          // while the in-process engine needs synchronous reads.
          allowPagedFallback: filePath !== undefined,
          walFramesBesideTargetOnly,
          ...(desktopTestPagedOpenThresholdBytes === undefined
            ? {}
            : { pagedOpenThresholdBytes: desktopTestPagedOpenThresholdBytes }),
          ...(desktopTestEditLimitMs === undefined ? {} : { editStatementLimitMs: desktopTestEditLimitMs })
        };
        // A save made in the worker takes SQLite's lock through the runtime
        // this host was given at activation (`main.ts`); the worker thread
        // has its own copy of that setting.
        if (!import.meta.env?.VSCODE_BROWSER_EXT) {
          initConfig.writeLockRuntime = runtimeWriteLock.binary;
          initConfig.stagingFolder = stagingFolders.storage;
        }

        // Initialize database in worker
        // Use Transfer wrapper to zero-copy transfer the array buffers
        const transferables: Transferable[] = [];
        if (initConfig.content && initConfig.content.buffer) {
            transferables.push(initConfig.content.buffer);
        }
        if (initConfig.wasmBinary && initConfig.wasmBinary.buffer) {
            transferables.push(initConfig.wasmBinary.buffer);
        }

        workerQueryTimeout = initConfig.queryTimeout ?? 0;
        const result = await workerProxy.initializeDatabase(
            displayName,
            new Transfer(initConfig, transferables) as unknown as DatabaseInitConfig
        );

        // Mirror the WAL gate's surfacing: the webview only ever receives the
        // bare read-only flag, so the reason is raised here (toast + output
        // channel) when the worker chose the page-on-demand fallback.
        if (result.storage === 'paged' && result.isReadOnly) {
          warnPagedReadOnlyDowngrade(displayName);
        }

        // Create operations facade that routes to worker
        // Transfer a private copy. postMessage detaches transfer-list buffers, while
        // HostBridge retains the caller-owned value for undo/redo and hot-exit.
        // Copying once here preserves that history and keeps the worker crossing
        // itself zero-copy.
        const wrapForTransfer = (value: CellValue): CellValue => {
          if (value instanceof Uint8Array && value.buffer) {
            const transferableValue = value.slice();
            return new Transfer(
              transferableValue,
              [transferableValue.buffer]
            ) as unknown as CellValue;
          }
          return value;
        };

        // AbortSignal cannot cross worker_threads RPC without losing its
        // prototype. Mutation replays retain their existing pre-dispatch check;
        // bounded queries use callWorkerWithCancellation's shared flag instead.
        const callWorkerAfterAbortCheck = async <T>(
          signal: AbortSignal | undefined,
          call: () => Promise<T>
        ): Promise<T> => {
          signal?.throwIfAborted();
          return call();
        };

        const writeToFile = result.storage === 'paged' && result.isReadOnly !== true
          ? async (
              targetPath: string,
              signal?: AbortSignal,
              expected?: SaveDestination
            ): Promise<DatabaseWriteResult> => {
              signal?.throwIfAborted();
              if (!filePath) {
                throw new Error(
                  'Internal error: writable paged save has no local frozen base path.'
                );
              }
              const fs = getNodeFs();
              if (!fs) {
                throw new Error(
                  'Internal error: writable paged save requires desktop filesystem access.'
                );
              }
              const snapshot = await workerProxy.exportPagedWritableOverlay();
              // AbortSignal cannot cross worker_threads. Re-check after the
              // serialized export before starting host filesystem I/O.
              signal?.throwIfAborted();
              return writePagedWritableOverlayToFile(
                fs,
                // Where the file read is now, when its folder moved.
                expected?.source ?? filePath,
                targetPath,
                snapshot,
                (level, message, error) => forwardWorkerLog(level, [message, error]),
                undefined,
                signal,
                undefined,
                expected
              );
            }
          : async (targetPath: string, signal?: AbortSignal, expected?: SaveDestination): Promise<DatabaseWriteResult | void> => {
              // The worker's save is made with what this host knows of the
              // bundled runtime, and gives back what it learned of it.
              const runtime = import.meta.env?.VSCODE_BROWSER_EXT ? undefined : await runtimeKnowledge();
              signal?.throwIfAborted();
              let written: Awaited<ReturnType<WorkerMethods['writeToFile']>>;
              try {
                written = await (signal
                  ? callWorkerWithCancellation(
                      signal,
                      cancellationFlag => workerProxy.writeToFile(targetPath, cancellationFlag, runtime, expected)
                    )
                  : workerProxy.writeToFile(targetPath, undefined, runtime, expected));
              } catch (error) {
                // A save that failed can have learned of the runtime too; its
                // error carries only text, so it is asked, for a moment.
                if (!import.meta.env?.VSCODE_BROWSER_EXT && runtime) {
                  let stop = (): void => undefined;
                  learnRuntime(await Promise.race([
                    // Asked so that nothing it throws, at once or later, takes the save's error's place.
                    Promise.resolve().then(() => workerProxy.runtimeLearned()).catch(() => undefined),
                    new Promise<undefined>(resolve => {
                      const timer = setTimeout(resolve, 2000);
                      stop = () => clearTimeout(timer);
                    })
                  ]));
                  stop();
                }
                throw error;
              }
              if (!written) return written;
              const { runtime: learned, ...result } = written;
              if (!import.meta.env?.VSCODE_BROWSER_EXT) learnRuntime(learned);
              return Object.keys(result).length > 0 ? result as DatabaseWriteResult : undefined;
            };

        const operationsFacade: DatabaseOperations = {
          engineKind: Promise.resolve('wasm'),
          executeQuery: (sql: string, params?: CellValue[], signal?: AbortSignal) => (
            signal
              ? callWorkerWithCancellation(
                  signal,
                  cancellationFlag => workerProxy.runQuery(sql, params, cancellationFlag)
                )
              : workerProxy.runQuery(sql, params)
          ),
          getCellMetadata: (target: CellReadTarget) =>
            workerProxy.getCellMetadata(target),
          openCellReadSession: (target: CellReadTarget) =>
            workerProxy.openCellReadSession(target),
          readCellChunk: (sessionId: string, byteOffset: number, maxBytes: number) =>
            workerProxy.readCellChunk(sessionId, byteOffset, maxBytes),
          closeCellReadSession: (sessionId: string) =>
            workerProxy.closeCellReadSession(sessionId),
          openQueryReadSession: (sql: string) =>
            workerProxy.openQueryReadSession(sql),
          readQueryRows: (sessionId: string, maxRows: number, maxBytes?: number) =>
            workerProxy.readQueryRows(sessionId, maxRows, maxBytes),
          closeQueryReadSession: (sessionId: string) =>
            workerProxy.closeQueryReadSession(sessionId),
          // Worker facade plumbing; persistence policy belongs to the caller.
          serializeDatabase: () => workerProxy.exportDatabase(),
          applyModifications: (mods: ModificationEntry[], signal?: AbortSignal) =>
            callWorkerAfterAbortCheck(signal, () => workerProxy.applyModifications(mods)),
          undoModification: (mod: ModificationEntry) =>
            workerProxy.undoModification(mod),
          redoModification: (mod: ModificationEntry) =>
            workerProxy.redoModification(mod),
          flushChanges: (signal?: AbortSignal) =>
            callWorkerAfterAbortCheck(signal, () => workerProxy.flushChanges()),
          discardModifications: (mods: ModificationEntry[], signal?: AbortSignal) =>
            callWorkerAfterAbortCheck(signal, () => workerProxy.discardModifications(mods)),
          // Preserve JSON merge patches through worker RPC while transferring
          // a private Uint8Array copy (the host may retain the original in history).
          updateCell: (
            table: string,
            rowId: RecordId,
            column: string,
            value: CellValue,
            patch?: string,
            maxEditValueBytes?: number
          ) => workerProxy.updateCell(
            table,
            rowId,
            column,
            wrapForTransfer(value),
            patch,
            maxEditValueBytes
          ),
          replaceOversizedCell: (
            table: string,
            rowId: RecordId,
            column: string,
            value: CellValue,
            expected: OversizedCellMetadata,
            maxEditValueBytes?: number
          ) => workerProxy.replaceOversizedCell(
            table,
            rowId,
            column,
            wrapForTransfer(value),
            expected,
            maxEditValueBytes
          ),
          insertRow: (
            table: string,
            data: Record<string, CellValue>,
            maxEditValueBytes?: number
          ) => {
            // Retain caller-owned values because insert history records this object.
            const wrappedData = Object.create(null) as Record<string, CellValue>;
            for (const key of Object.keys(data)) {
              wrappedData[key] = wrapForTransfer(data[key]);
            }
            return workerProxy.insertRow(table, wrappedData, maxEditValueBytes);
          },
          insertRowWithHistory: (
            table: string,
            data: Record<string, CellValue>,
            maxEditValueBytes?: number,
            maxUndoSnapshotBytes?: number
          ) => {
            const wrappedData = Object.create(null) as Record<string, CellValue>;
            for (const key of Object.keys(data)) {
              wrappedData[key] = wrapForTransfer(data[key]);
            }
            return workerProxy.insertRowWithHistory(
              table,
              wrappedData,
              maxEditValueBytes,
              maxUndoSnapshotBytes
            );
          },
          insertRowsWithHistory: (
            table: string,
            rows: Record<string, CellValue>[],
            maxEditValueBytes?: number,
            maxUndoSnapshotBytes?: number
          ) => {
            const wrappedRows = rows.map(data => {
              const wrappedData = Object.create(null) as Record<string, CellValue>;
              for (const key of Object.keys(data)) {
                wrappedData[key] = wrapForTransfer(data[key]);
              }
              return wrappedData;
            });
            return workerProxy.insertRowsWithHistory(
              table,
              wrappedRows,
              maxEditValueBytes,
              maxUndoSnapshotBytes
            );
          },
          insertRowBatch: (
            table: string,
            rows: Record<string, CellValue>[],
            maxEditValueBytes?: number
          ) => workerProxy.insertRowBatch(table, rows, maxEditValueBytes),
          deleteRows: (table: string, rowIds: RecordId[], maxUndoSnapshotBytes?: number) =>
            workerProxy.deleteRows(table, rowIds, maxUndoSnapshotBytes),
          deleteColumns: (
            table: string,
            columns: string[],
            dropDependentIndexes?: string[],
            expectedCurrentState?: ColumnDropTableState
          ) => workerProxy.deleteColumns(
            table,
            columns,
            dropDependentIndexes,
            expectedCurrentState
          ),
          findDependentIndexes: (table: string, columns: string[]) =>
            workerProxy.findDependentIndexes(table, columns),
          createTable: (table: string, columns: ColumnDefinition[], options?: CreateTableOptions) =>
            workerProxy.createTable(table, columns, options),
          getViewDefinition: (view: string) =>
            workerProxy.getViewDefinition(view),
          validateViewDefinition: (
            view: string,
            selectSql: string,
            intent?: ViewDefinitionIntent
          ) => workerProxy.validateViewDefinition(view, selectSql, intent),
          executeReadQuery: (sql, params, explain, signal) => signal
            ? callWorkerWithCancellation(signal, flag => workerProxy.executeReadQuery(sql, params, explain, flag))
            : workerProxy.executeReadQuery(sql, params, explain),
          previewViewDefinition: (
            view: string,
            selectSql: string,
            limit?: number,
            intent?: ViewDefinitionIntent,
            signal?: AbortSignal
          ) => (
            signal
              ? callWorkerWithCancellation(
                  signal,
                  cancellationFlag => workerProxy.previewViewDefinition(
                    view,
                    selectSql,
                    limit,
                    intent,
                    cancellationFlag
                  )
                )
              : workerProxy.previewViewDefinition(view, selectSql, limit, intent)
          ),
          createView: (view: string, selectSql: string) =>
            workerProxy.createView(view, selectSql),
          editView: (
            view: string,
            selectSql: string,
            preserveTriggers?: boolean,
            expectedSql?: string,
            expectedTriggers?: readonly ViewTriggerDefinition[]
          ) => workerProxy.editView(
            view,
            selectSql,
            preserveTriggers,
            expectedSql,
            expectedTriggers
          ),
          dropView: (
            view: string,
            expectedSql?: string,
            expectedTriggers?: readonly ViewTriggerDefinition[]
          ) => workerProxy.dropView(view, expectedSql, expectedTriggers),
          updateCellBatch: (
            table: string,
            updates: CellUpdate[],
            maxEditValueBytes?: number,
            maxUndoSnapshotBytes?: number
          ) => {
            // Retain caller-owned values because batch history records these updates.
            const wrappedUpdates = updates.map(u => ({
              ...u,
              value: wrapForTransfer(u.value)
            }));
            return workerProxy.updateCellBatch(
              table,
              wrappedUpdates,
              maxEditValueBytes,
              maxUndoSnapshotBytes
            );
          },
          addColumn: (table: string, column: string, type: string, defaultValue?: string) =>
            workerProxy.addColumn(table, column, type, defaultValue),
          fetchTableData: (table: string, options: TableQueryOptions) =>
            workerProxy.fetchTableData(table, options),
          fetchTableCount: (table: string, options: TableCountOptions) =>
            workerProxy.fetchTableCount(table, options),
          prepareCellHelpers: () => workerProxy.prepareCellHelpers(),
          fetchSchema: () =>
            workerProxy.fetchSchema(),
          getTableInfo: (table: string) =>
            workerProxy.getTableInfo(table),
          getPragmas: () =>
            workerProxy.getPragmas(),
          setPragma: (pragma: string, value: CellValue) =>
            workerProxy.setPragma(pragma, value),
          ping: () =>
            workerProxy.ping(),
          writeToFile
        };

        // Reached through a link the workspace's file system does not resolve:
        // read-only with Save As, its engine opened as for edits (as in the
        // web). A document read-only for another reason keeps that reason's note.
        const throughLink = linked && !journalHeld && besideRefused === undefined && !result.isReadOnly;
        if (throughLink) warnThroughLink(displayName);
        // Where no save can write, likewise.
        const fileSystemReadOnly = !linked && !journalHeld && besideRefused === undefined && !result.isReadOnly && takesNoWrites(fileUri);
        if (fileSystemReadOnly) tellFileSystemReadOnly(displayName, fileUri);
        return {
          databaseOps: serializeOperations(operationsFacade),
          isReadOnly: (result.isReadOnly ?? false) || besideRefused !== undefined || journalHeld || linked || fileSystemReadOnly,
          storage: result.storage,
          file: result.file,
          ...(journalHeld ? { recoveredView: true } : besideRefused !== undefined && !result.isReadOnly ? { besideRefused: true } : throughLink ? { throughLink: true } : fileSystemReadOnly ? { fileSystemReadOnly: true } : {}),
          ...(hasUncheckpointedWal ? { walFramesUnread: true } : {})
        };
      } catch (err) {
        // Terminate worker on connection failure to prevent leak
        terminateWorker();
        if (oversizedFileError !== undefined) {
          // Preserve the configured refusal surface while retaining the
          // worker's authoritative byte-level reason on the cause chain.
          const reason = err instanceof Error ? err.message : String(err);
          GlobalOutputChannel?.appendLine(
            `[SQLite Explorer] ${displayName}: WebAssembly open failed (${reason}); `
            + 'reporting the configured maxFileSize refusal.'
          );
          throw new DatabaseFileSizeLimitError(
            oversizedFileError.byteLength,
            oversizedFileError.maximumBytes,
            { cause: err }
          );
        }
        throw err;
      }
    }
  };
}

// ============================================================================
// File Loading
// ============================================================================

/**
 * Load the database file content.
 *
 * @param uri - Database file URI
 * @returns Database content (empty for untitled documents), and whether its
 *   file system marks the entry as a link (`FileType.SymbolicLink`)
 */
async function loadDatabaseFile(uri: vsc.Uri): Promise<{ bytes: Uint8Array; linked: boolean }> {
  // Untitled documents start empty
  if (uri.scheme === 'untitled') {
    return { bytes: new Uint8Array(), linked: false };
  }

  const maxSize = getMaximumFileSizeBytes();

  // A failed or malformed stat cannot be treated as an empty file: doing so
  // turns the following provider read into an unbounded extension-host
  // allocation and bypasses maxFileSize entirely.
  let fileStat: vsc.FileStat;
  try {
    fileStat = await vsc.workspace.fs.stat(uri);
  } catch (error) {
    throw new Error(
      `Cannot verify database file size for ${uri.toString()}: `
      + (error instanceof Error ? error.message : String(error)),
      { cause: error }
    );
  }
  if (!Number.isSafeInteger(fileStat.size) || fileStat.size < 0) {
    throw new Error(`Cannot verify database file size for ${uri.toString()}: invalid provider size`);
  }
  if (maxSize !== 0 && fileStat.size > maxSize) {
    throw new DatabaseFileSizeLimitError(fileStat.size, maxSize);
  }
  checkBeforeReading(uri, fileStat, 'opened as a database');

  const bytes = await vsc.workspace.fs.readFile(uri);
  // The resource can grow between stat and read, and providers are not
  // required to give those two calls one snapshot. Enforce the bound again on
  // the allocation that will actually cross into sql.js.
  if (maxSize !== 0 && bytes.byteLength > maxSize) {
    throw new DatabaseFileSizeLimitError(bytes.byteLength, maxSize);
  }
  return { bytes, linked: (fileStat.type & vsc.FileType.SymbolicLink) !== 0 };
}

// WAL_HEADER_SIZE_BYTES (frame-detection threshold for sibling -wal files,
// with the full rationale) lives in ./core/paged-open so the engine-side
// paged fallback shares the identical definition.

/**
 * Measure the -wal file next to a database.
 *
 * @param uri - Database file URI
 * @returns Size of the sibling -wal file in bytes (the larger of the two when
 *   a local path resolves to another file), or 0 when it is absent
 */
async function statWalSize(uri: vsc.Uri): Promise<number> {
  const { given, resolved } = await statWalSizes(uri);
  return Math.max(given, resolved);
}

/** The sizes `statWalSize` takes the larger of: beside the path as given, and beside the file it resolves to (0 when it resolves to itself). */
async function statWalSizes(uri: vsc.Uri): Promise<{ given: number; resolved: number }> {
  if (uri.scheme === 'untitled') {
    return { given: 0, resolved: 0 };
  }
  const given = await statWalAt(besideUri(uri, '-wal'), uri);
  // SQLite keeps the -wal beside the file a linked path resolves to. Only a
  // local path can be resolved here; any other scheme is checked as given.
  const resolvedPath = await resolvedLocalPath(uri);
  if (resolvedPath === undefined) {
    return { given, resolved: 0 };
  }
  return { given, resolved: await statWalAt(vsc.Uri.file(`${resolvedPath}-wal`)) };
}

/**
 * Whether a -wal beside the database (as given, and beside the file a local
 * path resolves to) holds a frame SQLite would read: a header whose magic,
 * version, page size and checksum are valid, and a first frame whose salts
 * and checksum match it. A -wal that is not a regular file, cannot be read,
 * or fails a check holds none. Without Node's `fs` the size decides, as in
 * `statWalSize`.
 */
async function walHoldsValidFrame(uri: vsc.Uri): Promise<boolean> {
  const fs = import.meta.env?.VSCODE_BROWSER_EXT || uri.scheme !== 'file' ? undefined : getNodeFs();
  if (!fs) {
    return await statWalSize(uri) > WAL_HEADER_SIZE_BYTES;
  }
  const resolvedPath = await resolvedLocalPath(uri);
  for (const walPath of [`${uri.fsPath}-wal`, ...(resolvedPath === undefined ? [] : [`${resolvedPath}-wal`])]) {
    let handle: import('fs').promises.FileHandle;
    try {
      // Non-blocking: a FIFO under the name is not waited on.
      handle = await fs.promises.open(walPath, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
    } catch {
      continue;
    }
    try {
      if (!(await handle.stat()).isFile()) continue;
      // The header, one frame header and the largest page.
      const bytes = new Uint8Array(WAL_HEADER_SIZE_BYTES + 24 + 65536);
      let filled = 0;
      for (let read = -1; read !== 0 && filled < bytes.length; filled += read) {
        read = (await handle.read(bytes, filled, bytes.length - filled, filled)).bytesRead;
      }
      if (walFirstFrameIsValid(bytes.subarray(0, filled))) return true;
    } catch {
      // Holds no frame that can be read.
    } finally {
      // A second name of the database at the log's name is kept open while a save holds its lock here (heldLocks.ts).
      await closeHandleHere(fs, handle).catch(() => undefined);
    }
  }
  return false;
}

/** SQLite's WAL checksum of `bytes` (a multiple of 8 long) from `start`, its words read big-endian or not. */
function walChecksum(bytes: Uint8Array, bigEndian: boolean, start: readonly [number, number]): [number, number] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let [s1, s2] = start;
  for (let at = 0; at < bytes.byteLength; at += 8) {
    s1 = (s1 + view.getUint32(at, !bigEndian) + s2) >>> 0;
    s2 = (s2 + view.getUint32(at + 4, !bigEndian) + s1) >>> 0;
  }
  return [s1, s2];
}

/** Whether `wal` starts with a valid WAL header and a first frame SQLite would accept (`walIndexRecover`, `walDecodeFrame`). */
function walFirstFrameIsValid(wal: Uint8Array): boolean {
  if (wal.byteLength < WAL_HEADER_SIZE_BYTES + 24) return false;
  const view = new DataView(wal.buffer, wal.byteOffset, wal.byteLength);
  const magic = view.getUint32(0);
  const pageSize = view.getUint32(8);
  if ((magic & 0xfffffffe) !== 0x377f0682 || view.getUint32(4) !== 3007000
    || pageSize < 512 || pageSize > 65536 || (pageSize & (pageSize - 1)) !== 0) {
    return false;
  }
  // Bit 0 of the magic: the checksum reads its words big-endian.
  const bigEndian = (magic & 1) === 1;
  const headerSum = walChecksum(wal.subarray(0, 24), bigEndian, [0, 0]);
  if (headerSum[0] !== view.getUint32(24) || headerSum[1] !== view.getUint32(28)) return false;
  const frame = WAL_HEADER_SIZE_BYTES;
  if (wal.byteLength < frame + 24 + pageSize || view.getUint32(frame) === 0) return false;
  // The frame's salts are the header's.
  if (view.getUint32(frame + 8) !== view.getUint32(16) || view.getUint32(frame + 12) !== view.getUint32(20)) return false;
  const frameSum = walChecksum(wal.subarray(frame + 24, frame + 24 + pageSize), bigEndian,
    walChecksum(wal.subarray(frame, frame + 8), bigEndian, headerSum));
  return frameSum[0] === view.getUint32(frame + 16) && frameSum[1] === view.getUint32(frame + 20);
}

/** The path a local file URI resolves to, when it differs from the given one. */
async function resolvedLocalPath(uri: vsc.Uri): Promise<string | undefined> {
  if (import.meta.env?.VSCODE_BROWSER_EXT || uri.scheme !== 'file') {
    return undefined;
  }
  const fs = getNodeFs();
  if (!fs) {
    return undefined;
  }
  try {
    const resolved = await fs.promises.realpath(uri.fsPath);
    return resolved === uri.fsPath ? undefined : resolved;
  } catch {
    // The open of the file itself decides what happens to a path that is gone.
    return undefined;
  }
}

/** The size of the -wal at `walUri`; 0 where the file system of `database`, beside which it is, finds that name as it finds any (`foundUnderAnyName`). */
async function statWalAt(walUri: vsc.Uri, database?: vsc.Uri): Promise<number> {
  try {
    const found = await vsc.workspace.fs.stat(walUri);
    const size = found.size;
    if (!Number.isSafeInteger(size) || size < 0) {
      GlobalOutputChannel?.appendLine(
        `SQLite Explorer: could not inspect ${walUri.toString()} (`
        + `provider returned invalid size ${String(size)}); `
        + 'treating WAL state as unknown and opening read-only'
      );
      return Number.POSITIVE_INFINITY;
    }
    return database !== undefined && await foundUnderAnyName(database, found) ? 0 : size;
  } catch (err) {
    const code = (err as { code?: string } | undefined)?.code;
    if (code === 'FileNotFound' || code === 'ENOENT') {
      // No -wal file: the database has no separate WAL state to merge.
      return 0;
    }
    // Any other stat failure (permissions, transient provider error) leaves
    // the WAL state unknowable while committed frames may be invisible to
    // sql.js — fail toward the read-only gate rather than silently disarming
    // the only defense against saving a stale view over the real file.
    GlobalOutputChannel?.appendLine(
      `SQLite Explorer: could not inspect ${walUri.toString()} (`
      + `${err instanceof Error ? err.message : String(err)}); `
      + 'treating WAL state as unknown and opening read-only'
    );
    return Number.POSITIVE_INFINITY;
  }
}

/**
 * Surface the WAL read-only downgrade to the user.
 *
 * The webview only ever receives the bare read-only flag (the browser WAL
 * guard is silent for the same reason), so the desktop gate raises the reason
 * here: once as a toast and once in the output channel.
 */
function warnWalReadOnlyDowngrade(displayName: string): void {
  GlobalOutputChannel?.appendLine(
    `[SQLite Explorer] ${displayName}: uncheckpointed WAL data found next to the database. ` +
    'The WebAssembly backend reads only the main database file, so the database opens ' +
    'read-only to avoid saving a stale copy over the WAL transactions. Run ' +
    '"PRAGMA wal_checkpoint(TRUNCATE)" on it (or close the program writing to it), then reopen.'
  );
  // Fire-and-forget: the toast resolves when dismissed and must not block
  // connection establishment.
  void vsc.window.showWarningMessage(plainNotificationText(vsc.l10n.t(
    '{0} has WAL changes the WebAssembly SQLite backend cannot read, so it is opened read-only and the data shown may be incomplete. Run "PRAGMA wal_checkpoint(TRUNCATE)" on the database (or close the program writing to it), then reopen it.',
    displayName
  )));
}

/**
 * Surface the read-only open of a database its workspace's file system marks
 * as a link (`FileType.SymbolicLink`) without saying where the link leads.
 */
function warnThroughLink(displayName: string): void {
  GlobalOutputChannel?.appendLine(
    `[SQLite Explorer] ${displayName}: it is reached through a link, and this workspace's file system does not say where the link leads. `
    + 'SQLite keeps the changes it has not yet written into a database (its write-ahead log or rollback journal) beside the file a link leads to, '
    + 'so they cannot be looked at here, and a save is not written through a link. The database opens read-only from the file as read; Save As writes it to another file.'
  );
  void vsc.window.showWarningMessage(plainNotificationText(vsc.l10n.t(
    '{0} is reached through a link, so it is opened read-only: SQLite Explorer cannot look at the files SQLite keeps beside the file the link leads to, and the data shown may be older than that file. Save As makes a copy that can be edited.',
    displayName
  )));
}

/**
 * Whether VS Code says that the file system of `uri` takes no writes (Git's,
 * Local History's). One it does not know, or an editor that does not say, is
 * taken to be written to, and a save then finds out.
 */
function takesNoWrites(uri: vsc.Uri): boolean {
  return vsc.workspace.fs.isWritableFileSystem?.(uri.scheme) === false;
}

/**
 * Say in the output channel alone that a database opens read-only for its file
 * system: that is ordinary for the older side of a comparison.
 */
function tellFileSystemReadOnly(displayName: string, uri: vsc.Uri): void {
  GlobalOutputChannel?.appendLine(
    `[SQLite Explorer] ${displayName}: its file system (${uri.scheme}:) takes no writes, so the database opens read-only; Save As writes it to another file.`
  );
}

/**
 * Surface the read-only view of a database whose rollback journal holds a
 * transaction across several databases (`takeRecoveredView`).
 */
function warnRecoveredView(displayName: string, databasePath: string, view: RecoveredView): void {
  const journal = `${databasePath}-journal`;
  if (view.refused !== undefined) return warnUnconfirmedJournal(displayName, journal, view, view.refused);
  GlobalOutputChannel?.appendLine(
    `[SQLite Explorer] ${displayName}: '${journal}' holds ${view.record
      ? `a transaction across several databases${view.elsewhere ? ` (its record names ${asLogged(view.elsewhere, MAX_LOGGED_PATH_CHARS)})` : ''}, which SQLite Explorer does not let SQLite finish on the file`
      : 'a transaction, unfinished or still being written, which the WebAssembly engine cannot roll back on the file'}. `
    + `The database opens read-only, ${view.rolledBack ? 'as it was before that transaction' : 'as the completed transaction left it'}, `
    + `from a copy in '${path.dirname(view.path)}'; the file and its journal are not changed.`
  );
  const message = !view.record
    ? vsc.l10n.t('{0} is opened read-only, as it was before the transaction in its rollback journal, which is unfinished or still being written: this engine cannot roll it back on the file. Save As makes a copy that can be edited.', displayName)
    : !view.rolledBack
    ? vsc.l10n.t('{0} is opened read-only: its rollback journal belongs to a transaction across several databases that was completed. Open the database once with the program that wrote it, then reopen it here to edit it.', displayName)
    : view.elsewhere !== undefined
      ? vsc.l10n.t('{0} is opened read-only, as it was before the transaction in its rollback journal. That transaction spans several databases and may have been completed: open the database with the program that wrote it, then reopen it here to edit it.', displayName)
      : vsc.l10n.t('{0} is opened read-only, as it was before the transaction in its rollback journal, which spans several databases. Open the database with the program that wrote it to finish that transaction, then reopen it here to edit it.', displayName);
  void vsc.window.showWarningMessage(plainNotificationText(message));
}

/**
 * Surface the view of a database whose rollback journal holds a transaction
 * and whose owner could not be confirmed (`why`): its main file alone where
 * SQLite finds that file whole, otherwise the copy rolled back with that
 * journal (`takeRecoveredView`).
 */
function warnUnconfirmedJournal(displayName: string, journal: string, view: RecoveredView, why: string): void {
  if (!view.rolledBack && view.mainFile === 'ok') return warnMainFileAlone(displayName, journal, why);
  if (view.rolledBack) {
    GlobalOutputChannel?.appendLine(
      `[SQLite Explorer] ${displayName}: '${journal}' holds a transaction, and whose it is could not be confirmed: ${why}. `
      + 'SQLite finds the main file alone damaged, so the database opens read-only as it was before that transaction, '
      + `from a copy rolled back with that journal in '${path.dirname(view.path)}'; the file and its journal are not changed.`
    );
    void vsc.window.showWarningMessage(plainNotificationText(vsc.l10n.t('{0} is opened read-only, as it was before the transaction in its rollback journal: its main file alone is damaged, so that journal was applied to a copy, although SQLite Explorer could not confirm whose it is (the output channel says why). Save As makes a copy that can be edited.', displayName)));
    return;
  }
  const found = view.mainFile === 'damaged'
    ? `SQLite finds the main file alone damaged${view.overLimit ? ', and the journal is not applied to a copy because the two together are larger than the size limit (sqliteExplorer.maxFileSize)' : ''}`
    : 'The main file alone could not be checked';
  GlobalOutputChannel?.appendLine(
    `[SQLite Explorer] ${displayName}: '${journal}' holds a transaction, and is not used: ${why}. ${found}. `
    + 'The database opens read-only from its main file alone; Save As writes it to another file.'
  );
  void vsc.window.showWarningMessage(plainNotificationText(view.mainFile === 'damaged'
    ? vsc.l10n.t('{0} is opened read-only from its main file alone, which SQLite finds damaged: SQLite Explorer does not use the rollback journal beside it (the output channel says why). Save As makes a copy that can be edited.', displayName)
    : vsc.l10n.t('{0} is opened read-only from its main file alone, which may be damaged or part way through a transaction: SQLite Explorer does not use the rollback journal beside it (the output channel says why). Save As makes a copy that can be edited.', displayName)));
}

/**
 * Surface the read-only open of a database beside which is a file SQLite
 * would take as part of it and that is not used (`why`): a save would refuse
 * that file, so none is offered, and Save As writes the database to another
 * file.
 */
function warnBesideRefused(displayName: string, why: string, nativeRefusal?: string): void {
  GlobalOutputChannel?.appendLine(`[SQLite Explorer] ${displayName}: ${why} The database opens read-only from its main file; Save As writes it to another file.`);
  // The native engine's runtime library replaces a log or log index that
  // holds nothing under the database's EXCLUSIVE lock, which a connection
  // that has the database open refuses: where it refused one, the notice
  // says to close such a program.
  const logRefused = nativeRefusal !== undefined && /-(?:wal|shm)$/.test(refusedBesideFile(nativeRefusal)?.name ?? '');
  void vsc.window.showWarningMessage(plainNotificationText(logRefused
    ? vsc.l10n.t('{0} is opened read-only: SQLite Explorer does not use a file beside it that SQLite would take as part of the database (the output channel says why). If a program has the database open, close it, then reopen the database here. Save As makes a copy that can be edited.', displayName)
    : vsc.l10n.t('{0} is opened read-only: SQLite Explorer does not use a file beside it that SQLite would take as part of the database (the output channel says why). Save As makes a copy that can be edited.', displayName)));
}

/**
 * Surface the read-only open on WebAssembly of a database whose write-ahead
 * log holds changes, once the native engine refused a file beside it
 * (`refusal`): the changes are not shown, and no checkpoint here can help
 * while that file is refused. Whether a program still has the database open
 * cannot be told from here, so the notice gives the remedy for each case, in
 * order: close that program; where none has it open, open the database once
 * with the program that wrote the log, or give the refused file the
 * database's permissions where that is what the refusal asks. Those must
 * replace what the file inherited from its folder: copied over it, they leave
 * the inherited entries in place on Windows (an unprotected list), and the
 * refusal stands.
 */
function warnFramesBesideRefused(displayName: string, refusal: string): void {
  const refused = refusedBesideFile(refusal);
  GlobalOutputChannel?.appendLine(
    `[SQLite Explorer] ${displayName}: its write-ahead log holds changes the WebAssembly engine cannot read, and the native engine does not use ${refused === undefined ? 'a file beside it' : `'${refused.name}'`}, so the database opens read-only from its main file, without those changes. ${framesRemedy(refused)}`
  );
  void vsc.window.showWarningMessage(plainNotificationText(refused === undefined
    ? vsc.l10n.t('{0} is opened read-only, without the changes still in its write-ahead log: SQLite Explorer does not use a file beside it that SQLite would take as part of the database (the output channel says why). If a program has the database open, close it, then reopen the database here. If none has, open the database once with the program that wrote it, then reopen it here.', displayName)
    : refused.permissionsLift
      ? vsc.l10n.t("{0} is opened read-only, without the changes still in its write-ahead log: SQLite Explorer does not use '{1}' (the output channel says why). If a program has the database open, close it, then reopen the database here. If none has, open the database once with the program that wrote it, or give '{1}' the same permissions as the database and none inherited from its folder, then reopen it here.", displayName, refused.name)
      : vsc.l10n.t("{0} is opened read-only, without the changes still in its write-ahead log: SQLite Explorer does not use '{1}' (the output channel says why). If a program has the database open, close it, then reopen the database here. If none has, open the database once with the program that wrote it, then reopen it here.", displayName, refused.name)));
}

/** What `warnFramesBesideRefused` says to do, as the output channel and a refused open give it. */
function framesRemedy(refused: RefusedBesideFile | undefined): string {
  return 'If a program has the database open, close it, then reopen the database here. If none has, open the database once with the program that wrote it'
    + (refused?.permissionsLift ? `, or give '${refused.name}' the same permissions as the database and none inherited from its folder` : '')
    + ', then reopen it here.';
}

/** The start of the reason of a refusal that giving the file the database's permissions lifts (WRITERS_REASON and WIDER_REASON in pagedWritableSave.ts, WRITERS_REASON in natives/native-worker.js). */
const PERMISSIONS_REFUSAL_START = 'it can be changed by accounts that cannot change the database.';

interface RefusedBesideFile {
  /** The file's name, without its folder. */
  name: string;
  /** Whether the refusal is lifted by giving the file the database's permissions. */
  permissionsLift: boolean;
}

/**
 * The file that a refusal of a file beside a database names, as the native
 * worker and this host word one ("SQLite Explorer does not use '<path>',
 * which SQLite would take as part of the database: <reason>"). Undefined for
 * a refusal worded otherwise.
 */
function refusedBesideFile(refusal: string): RefusedBesideFile | undefined {
  const opening = "SQLite Explorer does not use '";
  const closing = "', which SQLite would take as part of the database: ";
  const start = refusal.indexOf(opening);
  if (start < 0) return undefined;
  const end = refusal.indexOf(closing, start + opening.length);
  if (end < 0) return undefined;
  const refusedPath = refusal.slice(start + opening.length, end);
  const name = refusedPath.slice(Math.max(refusedPath.lastIndexOf('/'), refusedPath.lastIndexOf('\\')) + 1);
  if (name === '') return undefined;
  return { name, permissionsLift: refusal.startsWith(PERMISSIONS_REFUSAL_START, end + closing.length) };
}

/** Whether the -wal beside the local database at `databasePath` holds more than its header. */
function logHoldsFrames(databasePath: string): boolean {
  try {
    return (require('fs') as typeof import('fs')).statSync(`${databasePath}-wal`).size > WAL_HEADER_SIZE_BYTES;
  } catch {
    return false;
  }
}

/**
 * The refusal of a file beside a local database (`assertSidecarsUsable`, or
 * `assertSidecarsUsableHere` on Windows), where a save would meet it. A
 * journal that holds a transaction is left to the view the engine's refusal
 * of it gives (`viewAfterJournalRefusal`).
 */
function besideFileRefused(fs: typeof import('fs'), filePath: string): string | undefined {
  let databasePath: string;
  try {
    databasePath = fs.realpathSync.native(filePath);
  } catch {
    return undefined;
  }
  try {
    (process.platform === 'win32' ? assertSidecarsUsableHere : assertSidecarsUsable)(databasePath);
    return undefined;
  } catch (error) {
    return journalHoldsTransaction(fs, databasePath) ? undefined : errorText(error);
  }
}

/**
 * `error`, an open that the refusal of a file beside the database left to
 * another way, said after that refusal. A size limit refusal stays one, so
 * the editor offers to open the file again once the limit is raised.
 */
function alsoRefused(error: unknown, refusal: unknown, either: string): Error {
  const text = `${errorText(refusal)} ${either}: ${errorText(error)}`;
  if (error instanceof DatabaseFileSizeLimitError) {
    error.message = text;
    return error;
  }
  return new Error(text, { cause: refusal });
}

/**
 * Surface a database shown read-only from its main file alone: the journal
 * beside it, which holds a transaction, is not used (`why`).
 */
function warnMainFileAlone(displayName: string, journal: string, why: string): void {
  GlobalOutputChannel?.appendLine(
    `[SQLite Explorer] ${displayName}: '${journal}' holds a transaction, and is not used: ${why}. `
    + 'The database opens read-only from its main file alone, which may be part way through that transaction; Save As writes it to another file.'
  );
  void vsc.window.showWarningMessage(plainNotificationText(vsc.l10n.t('{0} is opened read-only from its main file alone, which may be part way through a transaction: SQLite Explorer does not use the rollback journal beside it (the output channel says why). Save As makes a copy that can be edited.', displayName)));
}

/**
 * Whether the journal beside `uri`, read through the workspace's file system,
 * may hold a transaction: longer than 512 bytes and, where it is typed a
 * file, starting with the journal header's first eight bytes. A journal that
 * `journal_mode=PERSIST` left keeps its length with that header cleared, and
 * the workspace's file system reads only whole files, so one is read up to the
 * size the database itself may have (`DESTINATION_READ_CAP_BYTES` where that
 * has no limit); a larger one, an entry not typed a file, and one that cannot
 * be looked at or read count, as for the -wal (`statWalAt`), without being read.
 */
async function journalHeldThrough(uri: vsc.Uri): Promise<boolean> {
  // An untitled database has no file, and none beside it.
  if (uri.scheme === 'untitled') return false;
  const journal = besideUri(uri, '-journal');
  try {
    const found = await vsc.workspace.fs.stat(journal);
    if (Number.isSafeInteger(found.size) && found.size <= 512) return false;
    if (await foundUnderAnyName(uri, found)) return false;
    if (!Number.isSafeInteger(found.size) || found.size > (getMaximumFileSizeBytes() || DESTINATION_READ_CAP_BYTES)) return true;
    if ((found.type & vsc.FileType.File) === 0) return true;
    const head = await vsc.workspace.fs.readFile(journal);
    return [0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7].every((byte, at) => head[at] === byte);
  } catch (error) {
    const code = (error as { code?: string } | undefined)?.code;
    return code !== 'FileNotFound' && code !== 'ENOENT';
  }
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Removes the copy a view was opened from; a copy still in use is tried again once, and is otherwise removed a day later. */
function removeRecoveredView(view: RecoveredView): void {
  try {
    view.remove();
  } catch {
    setTimeout(() => {
      try {
        view.remove();
      } catch (error) {
        GlobalOutputChannel?.appendLine(`[SQLite Explorer] A read-only copy remains until it is a day old: ${path.dirname(view.path)} (${errorText(error)}).`);
      }
    }, 2000).unref?.();
  }
}

/**
 * Surface the read-only open of a database whose rollback journal's name holds
 * something other than a file (`journalBesideNotAFile`), as for the WAL.
 */
function warnJournalReadOnlyDowngrade(displayName: string, journal: string, kind?: string): void {
  GlobalOutputChannel?.appendLine(
    `[SQLite Explorer] ${displayName}: '${journal}' is ${kind?.endsWith('under another name') ? kind : 'not a regular file'}, so SQLite cannot use it as the `
    + 'database\'s rollback journal. The database opens read-only and nothing at that name is opened.'
  );
  void vsc.window.showWarningMessage(plainNotificationText(vsc.l10n.t(
    '{0} is opened read-only: the name of its rollback journal, {1}, does not hold a regular file.',
    displayName,
    journal
  )));
}

/**
 * Surface the paged (page-on-demand) read-only downgrade to the user.
 *
 * Same pattern as the WAL gate above: the webview only receives the bare
 * read-only flag, so the storage limitation is raised here — once as a toast
 * and once in the output channel. Paging is selected by a dedicated threshold,
 * so changing maxFileSize is not a way to force materialization.
 */
function warnPagedReadOnlyDowngrade(displayName: string): void {
  GlobalOutputChannel?.appendLine(
    `[SQLite Explorer] ${displayName}: the WebAssembly backend opened this database ` +
    'page-on-demand as a read-only snapshot. Reopen with writable page-on-demand support ' +
    'or use the native desktop backend to edit and save it.'
  );
  // Fire-and-forget, matching warnWalReadOnlyDowngrade.
  void vsc.window.showWarningMessage(plainNotificationText(vsc.l10n.t(
    '{0} is open page-on-demand as read-only. Reopen with writable page-on-demand support or use the native desktop backend to edit and save it.',
    displayName
  )));
}
