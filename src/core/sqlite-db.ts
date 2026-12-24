/**
 * SQLite Database Engine Module
 *
 * Slim public surface for the WASM engine. The implementation lives in
 * src/core/engine/wasm/WasmDatabaseEngine.ts; this file owns the factory
 * (createDatabaseEngine) and the worker-side endpoint that wires the
 * RPC dispatcher to the engine instance.
 *
 * WasmDatabaseEngine is re-exported so existing imports
 * (`import { WasmDatabaseEngine } from '.../core/sqlite-db'`) keep working.
 */

import type {
  CellValue,
  RecordId,
  DeletedRow,
  QueryResultSet,
  DatabaseInitConfig,
  DatabaseInitResult,
  CellUpdate,
  CellUpdateResult,
  TableQueryOptions,
  TableCountOptions,
  TableCountResult,
  SchemaSnapshot,
  ColumnMetadata,
  ColumnDefinition,
  CreateTableOptions,
  ModificationEntry,
  ViewDefinitionIntent,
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
} from './types';
import path from 'path';

import { getNodeFs } from './platform/fs';
import { holdFolder, type HeldFolder } from '../folderAccess';
import { notAFile, openJournalName } from './journal-name';
import {
  captureDatabaseFileGeneration,
  type DatabaseFileGeneration
} from '../atomicDatabaseWrite';
import {
  registerWasmPackHeap,
  WasmDatabaseEngine,
  wasmHeapRelease,
  type WasmPackHeap,
  type WasmDatabaseInstance,
  type WasmEngineModule,
  type WasmEngineLogHandler,
  type WasmOperationCancellation,
  type WasmQueryCancellation
} from './engine/wasm/WasmDatabaseEngine';
import { createChunkedReadCache } from './chunked-read-cache';
import { startKeepingByteOrderMarks } from './sqljs-text-decoder';
import { SQLJS_SETTINGS } from './sqljs-functions';
import { resolvePagedExactCountMaxFileBytes } from './paged-count';
import { Transfer } from './rpc';
import { EDIT_METHODS_WITHOUT_LIMIT } from './edit-limit';
import { openForReading, openForReadingSync, openRetryDeadline } from './open-without-waiting';
import { closeHandleHere, closeHere } from '../heldLocks';
import type {
  PagedFileIdentity,
  PagedWritableOverlaySnapshot
} from './paged-writable-overlay';
import {
  isWalMarkedHeader,
  patchWalHeaderToRollback,
  SQLITE_HEADER_PROBE_BYTES,
  WAL_HEADER_SIZE_BYTES
} from './paged-open';

export { WasmDatabaseEngine } from './engine/wasm/WasmDatabaseEngine';
export { getNodeFs } from './platform/fs';

/**
 * Desktop WASM's historical default maxFileSize (200 MiB) was also its
 * effective materialization boundary. Freeze that boundary as an internal
 * paging threshold so default small-file routing stays unchanged while user
 * cap changes no longer opt multi-GB files back into full materialization.
 */
const DESKTOP_PAGED_OPEN_THRESHOLD_BYTES = 200 * 1024 * 1024;

// ============================================================================
// Database Factory
// ============================================================================

/**
 * Initialize the sql.js engine and create a database instance.
 *
 * @param config - Initialization configuration
 * @returns Database operations handle and read-only flag
 */
export async function createDatabaseEngine(
  config: DatabaseInitConfig,
  logger?: WasmEngineLogHandler
): Promise<DatabaseInitResult> {
  const wasm = { wasmBinary: config.wasmBinary, resourceMap: config.resourceMap };
  const SqlJsModule = await loadWasmModule(wasm);
  const opened = await createEngineFromModule(SqlJsModule, config, logger);
  if (opened.storage !== 'memory' || !(opened.operations instanceof WasmDatabaseEngine)) return opened;
  // Each load gives a module of its own in the bundles (scripts/build.mjs), so
  // the one this connection leaves is freed. `wasm` holds no module.
  return { ...opened, operations: releasingGrownHeap(opened.operations, () => loadWasmModule(wasm), logger) };
}

/**
 * Load a sql.js module with the runtime registered. The bundles load a new
 * module for each call (scripts/build.mjs); the glue run from source keeps the
 * first one it loaded and gives it again.
 */
async function loadWasmModule(
  config: Pick<DatabaseInitConfig, 'wasmBinary' | 'resourceMap'>
): Promise<WasmEngineModule> {
  // Load the pinned fork directly so source tests and both esbuild worker
  // targets cannot silently resolve the stock npm runtime.
  const loadEngine = (await import('../../vendor/sql.js/sql-wasm.js')).default;

  // Configure WASM loading
  const engineConfig: Record<string, unknown> = { ...SQLJS_SETTINGS };
  if (config.wasmBinary && config.wasmBinary.byteLength > 0) {
    engineConfig.wasmBinary = config.wasmBinary;
  } else if (config.resourceMap?.['sqlite3.wasm']) {
    const located = config.resourceMap['sqlite3.wasm'];
    engineConfig.locateFile = () => located;
  }

  // Names and values read back as SQLite holds them, a leading U+FEFF included.
  const loading = startKeepingByteOrderMarks(globalThis, () => loadEngine(engineConfig));
  const SqlJsModule = await loading as unknown as WasmEngineModule;
  // Spike: the runtime build exports the heap view, so packed grid rows can
  // be read in place. A glue without it keeps the cell helper transport.
  const heapModule = SqlJsModule as unknown as WasmPackHeap['module'];
  if (heapModule.HEAPU8 instanceof Uint8Array) registerWasmPackHeap(SqlJsModule.Database, { module: heapModule });
  return SqlJsModule;
}

/** Tests: the move a connection's heap is waiting for, settled once it ended (releasingGrownHeap). */
export const pendingHeapMove = Symbol('pending heap move');

/**
 * The engine's methods, and once none is running, a move to a new module's
 * instance when the heap has grown past wasmHeapRelease.bytes
 * (WasmDatabaseEngine.releaseGrownHeap). The module is loaded while calls go
 * on, and the move is made between calls, so every method answers as the
 * engine's own does. `newModule` gives a module with the runtime registered.
 */
export function releasingGrownHeap(
  engine: WasmDatabaseEngine,
  newModule: () => Promise<WasmEngineModule>,
  logger?: WasmEngineLogHandler
): WasmDatabaseEngine {
  const log = logger ?? ((level, ...args) => console[level](...args));
  let running = 0;
  let ended = false;
  // A module being loaded for a move, and one loaded while a call was running.
  let loading: Promise<void> | undefined;
  let loaded: { module: WasmEngineModule; heap: number } | undefined;
  let lastStay: string | undefined;
  // After a move that failed, the next try waits this long.
  let retryAt = 0;
  const failed = (heap: number, error: unknown): void => {
    log('warn', `The WebAssembly heap of ${heap} bytes is kept: ${error instanceof Error ? error.message : String(error)}`);
    lastStay = undefined;
    retryAt = Date.now() + 60_000;
  };
  const stays = (heap: number, held: string | undefined): void => {
    if (held !== undefined && held !== lastStay) log('log', `The WebAssembly heap of ${heap} bytes is kept for now: ${held}`);
    lastStay = held;
  };
  // Synchronous: no call of the engine runs between its steps.
  const moveTo = (module: WasmEngineModule, heap: number): void => {
    if (ended) return;
    try {
      if (module.Database === engine.instanceClass()) {
        throw new Error('the glue gave the module this connection is on');
      }
      const registerPlan = module._sqlite_explorer_register_query_plan;
      if (registerPlan && registerPlan() !== 0) throw new Error('Unable to initialize the bounded query-plan reader.');
      stays(heap, engine.releaseGrownHeap(image => new module.Database(image)));
    } catch (error) {
      failed(heap, error);
    }
  };
  const settle = (): void => {
    running--;
    if (running > 0 || ended) return;
    if (loaded) {
      const { module, heap } = loaded;
      loaded = undefined;
      moveTo(module, heap);
      return;
    }
    if (loading) return;
    const heap = engine.heapBytes();
    if (heap === undefined || heap <= wasmHeapRelease.bytes || Date.now() < retryAt) return;
    // Loading a module costs a compile: none while the connection must stay.
    let held: string | undefined;
    try {
      held = engine.heldState();
    } catch (error) {
      failed(heap, error);
      return;
    }
    if (held !== undefined) {
      stays(heap, held);
      return;
    }
    loading = newModule().then(
      module => {
        if (running === 0) moveTo(module, heap);
        else if (!ended) loaded = { module, heap };
      },
      error => failed(heap, error)
    ).finally(() => { loading = undefined; });
  };
  const call = (method: (...args: unknown[]) => unknown, args: unknown[]): unknown => {
    running++;
    let result: unknown;
    try {
      result = method.apply(engine, args);
    } catch (error) {
      settle();
      throw error;
    }
    if (result instanceof Promise) return result.finally(settle);
    settle();
    return result;
  };
  return new Proxy(engine, {
    get(target, property, receiver) {
      if (property === pendingHeapMove) return loading ?? Promise.resolve();
      const value: unknown = Reflect.get(target, property, receiver);
      if (typeof value !== 'function' || property === 'constructor') return value;
      const method = value as (...args: unknown[]) => unknown;
      // Neither reads through the instance a move replaces.
      if (property === 'heapBytes') return method.bind(target);
      if (property === 'shutdown') {
        return (...args: unknown[]) => {
          ended = true;
          loaded = undefined;
          return method.apply(target, args);
        };
      }
      return (...args: unknown[]) => call(method, args);
    }
  });
}

/**
 * Open a database on an already-initialized sql.js module.
 *
 * Split from createDatabaseEngine so tests can drive the open routing
 * (buffer vs paged vs rejection) against a module whose capabilities they
 * control — e.g. masking openPaged to pin the stale-vendored-build
 * fallback — while production always goes through createDatabaseEngine.
 */
export async function createEngineFromModule(
  SqlJsModule: WasmEngineModule,
  config: DatabaseInitConfig,
  logger?: WasmEngineLogHandler
): Promise<DatabaseInitResult> {
  const registerPlan = SqlJsModule._sqlite_explorer_register_query_plan;
  if (registerPlan && registerPlan() !== 0) throw new Error('Unable to initialize the bounded query-plan reader.');
  // Create database instance
  let wasmInstance: WasmDatabaseInstance;
  let buffer = config.content;
  let localFileFs: NodeFsModule | undefined;
  let localFileGeneration: DatabaseFileGeneration | undefined;
  // Every open this call makes is tried again only until one deadline, so the
  // host, which waits a fixed time for the whole call, still hears why it failed.
  const openDeadline = openRetryDeadline();

  // If content is missing but filePath is provided, read from disk (Node.js only)
  // NOTE: this reads only the main database file — sql.js cannot merge a
  // sibling -wal file, so committed-but-uncheckpointed WAL frames would be
  // invisible here. The layer that owns file access (workerFactory) checks
  // for WAL data before handing over a filePath (or content bytes), while this
  // factory terminally refuses recovery-bearing rollback journals because its
  // byte-only in-memory fallback cannot give SQLite access to that sibling.
  //
  // A filePath that cannot be stat'd/read MUST fail the open. Falling through
  // to the empty-database branch below would show an empty writable view of a
  // real file, and a later save would overwrite that file with it — silent
  // data destruction if the host-side existence check raced a delete or
  // permission change. Only the explicit empty inputs (no filePath and
  // missing/zero-length content, or a filePath whose read yields zero bytes)
  // legitimately mean "start with a fresh empty database".
  if (!buffer && config.filePath) {
    // Dynamic require to avoid bundling fs in browser builds
    // In actual build, this code path only runs in Node worker
    const fs = getNodeFs();
    if (!fs) {
      throw new Error(
        `Failed to open database file '${config.filePath}': file system access is unavailable in this environment`
      );
    }
    localFileFs = fs;
    try {
      const pagedOpenThresholdBytes =
        config.pagedOpenThresholdBytes ?? DESKTOP_PAGED_OPEN_THRESHOLD_BYTES;
      if (
        !Number.isSafeInteger(pagedOpenThresholdBytes)
        || pagedOpenThresholdBytes < 1
      ) {
        throw new Error('Paged-open threshold must be a positive safe integer');
      }

      // Paging policy and refusal policy are intentionally independent:
      // maxSize gates both WASM modes, while files that pass it
      // use the separate paging threshold to avoid a multi-GB readFile +
      // sql.js materialization. A zero cap remains unlimited.
      let pagedFailure: unknown;
      let pagedAttempted = false;
      const tryOpenPagedFile = (actualSize: number): DatabaseInitResult | undefined => {
        pagedAttempted = true;
        if (config.allowPagedFallback) {
          const modes: Array<'writable' | 'readOnly'> = [];
          if (
            config.readOnlyMode !== true
            && typeof SqlJsModule.Database.openPagedWritable === 'function'
          ) {
            modes.push('writable');
          }
          if (typeof SqlJsModule.Database.openPaged === 'function') {
            modes.push('readOnly');
          }
          for (const mode of modes) {
            try {
              return openPagedDatabaseEngine(
                SqlJsModule,
                fs,
                config.filePath!,
                config,
                mode,
                logger,
                openDeadline
              );
            } catch (pagedError) {
              // No later WASM rung can safely recover a sibling rollback
              // journal because every rung receives only main-file bytes.
              if (
                pagedError instanceof RollbackJournalSafetyError
                || pagedError instanceof WalSafetyError
              ) {
                throw pagedError;
              }
              pagedFailure = pagedError;
              const fallback = config.maxSize > 0 && actualSize > config.maxSize
                ? 'falling back to the size-limit rejection'
                : 'falling back to the in-memory open';
              logger?.(
                'warn',
                `${mode === 'writable' ? 'Writable p' : 'P'}age-on-demand open failed for `
                + `'${config.filePath}'; ${mode === 'writable' && modes.includes('readOnly')
                  ? 'trying the read-only paged fallback'
                  : fallback}:`,
                pagedError instanceof Error ? pagedError.message : String(pagedError)
              );
            }
          }
        }
        return undefined;
      };
      const rejectOverLimitFile = (actualSize: number): never => {
        throw new Error(
          `file size (${actualSize} bytes) exceeds the maximum allowed size (${config.maxSize} bytes)`,
          pagedFailure === undefined ? undefined : { cause: pagedFailure }
        );
      };
      const routeKnownSize = (actualSize: number): DatabaseInitResult | undefined => {
        if (config.maxSize > 0 && actualSize > config.maxSize) {
          rejectOverLimitFile(actualSize);
        }
        assertNoRecoveryBearingRollbackJournal(fs, config.filePath!, openDeadline, config.readOnlyMode === true);
        if (actualSize > pagedOpenThresholdBytes && !pagedAttempted) {
          const paged = tryOpenPagedFile(actualSize);
          if (paged) return paged;
        }
        return undefined;
      };

      // Route on metadata before allocating the whole image. Re-run the same
      // policy against the bytes actually read to close the stat/read TOCTOU
      // for refusal and to distrust providers that exceed their stat result.
      const stats = await fs.promises.stat(config.filePath);
      const statRoute = routeKnownSize(stats.size);
      if (statRoute) return statRoute;
      const handle = await openForReading(fs, config.filePath, openDeadline);
      try {
        const descriptorStats = await handle.stat({ bigint: true });
        // A pipe holds no database image.
        if (descriptorStats.isFIFO()) throw new Error(NOT_A_REGULAR_FILE);
        const descriptorRoute = routeKnownSize(Number(descriptorStats.size));
        if (descriptorRoute) return descriptorRoute;
        buffer = await readDatabaseImage(handle, descriptorStats, config.maxSize);
        const generation = captureDatabaseFileGeneration(fs, config.filePath, descriptorStats, buffer);
        // A file that is not a regular file is accepted only when it holds nothing.
        if (!descriptorStats.isFile() && buffer.byteLength > 0) throw new Error(NOT_A_REGULAR_FILE);
        const bufferRoute = routeKnownSize(buffer.byteLength);
        if (bufferRoute) return bufferRoute;
        localFileGeneration = generation;
      } finally {
        await closeHandleHere(fs, handle);
      }
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      throw new Error(
        `Failed to open database file '${config.filePath}': ${reason}`,
        { cause: e }
      );
    }
  }

  // Byte-loading providers are outside this worker's trust boundary: their
  // read can exceed the metadata size checked by the host. With no local fd
  // to page from, the only safe outcome is the ordinary size rejection.
  if (buffer && config.maxSize > 0 && buffer.byteLength > config.maxSize) {
    throw new Error(
      `file size (${buffer.byteLength} bytes) exceeds the maximum allowed size (${config.maxSize} bytes)`
    );
  }

  if (buffer && buffer.byteLength > 0) {
    // Open existing database from binary
    // Avoid creating an intermediate copy

    if (config.filePath && localFileFs) {
      try {
        // This final synchronous check is deliberately adjacent to the raw
        // constructor. It minimizes the cross-process inspection/open window;
        // Node cannot acquire SQLite's RESERVED lock, so the earlier and paged
        // checks remain conservative rather than claiming a lock-safe snapshot.
        assertNoRecoveryBearingRollbackJournal(localFileFs, config.filePath, openDeadline, config.readOnlyMode === true);
      } catch (e) {
        const reason = e instanceof Error ? e.message : String(e);
        throw new Error(
          `Failed to open database file '${config.filePath}': ${reason}`,
          { cause: e }
        );
      }
    }

    const data = (buffer.buffer && buffer.byteLength === buffer.buffer.byteLength)
        ? new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength)
        : buffer;

    wasmInstance = new SqlJsModule.Database(data);

    // Help GC
    buffer = null;
    config.content = null;
  } else {
    // Create new empty database
    wasmInstance = new SqlJsModule.Database();
  }

  // The folder the file was read in, held so that the engine's checks follow it where it moves.
  const readFrom = localFileGeneration?.fingerprint;
  const sourceFolder = localFileGeneration && readFrom && localFileFs
    ? heldBaseFolder(localFileFs, localFileGeneration.canonicalPath, readFrom)
    : undefined;
  const engine = new WasmDatabaseEngine(
    wasmInstance,
    config.queryTimeout,
    config.readOnlyMode ?? false,
    logger,
    {
      idleTimeoutMs: config.cellReadSessionIdleTimeoutMs,
      absoluteTimeoutMs: config.cellReadSessionAbsoluteTimeoutMs
    },
    undefined,
    localFileGeneration,
    sourceFolder
  );
  if (config.editStatementLimitMs !== undefined) engine.setEditStatementLimitForTests(config.editStatementLimitMs);

  const read = localFileGeneration?.fingerprint;
  return {
    operations: engine,
    isReadOnly: config.readOnlyMode ?? false,
    storage: 'memory',
    file: read && `${read.dev}:${read.ino}`
  };
}

type NodeFsModule = NonNullable<ReturnType<typeof getNodeFs>>;

const ROLLBACK_JOURNAL_MIN_HOT_BYTES = 512;
const ROLLBACK_JOURNAL_HEADER_MAGIC = [
  0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7
] as const;

class RollbackJournalSafetyError extends Error {
  readonly name = 'RollbackJournalSafetyError';
}

class WalSafetyError extends Error {
  readonly name = 'WalSafetyError';
}

const PAGED_FILE_CHANGED_MESSAGE =
  'Database file changed on disk; reload the document.';

const NOT_A_REGULAR_FILE = 'it is not a regular file';

/**
 * The bytes of an opened database file, read no further than the size its
 * descriptor reported and the checks above admitted. A regular file that
 * reports no size is read to one byte past maxSize, which the size check then
 * refuses, and a file that is not a regular file to one byte.
 */
async function readDatabaseImage(
  handle: import('fs/promises').FileHandle,
  stats: import('fs').BigIntStats,
  maxSize: number
): Promise<Uint8Array> {
  const size = Number(stats.size);
  if (stats.isFile() && size > 0 && size <= 2 ** 31 - 1) {
    const image = Buffer.allocUnsafeSlow(size);
    let filled = 0;
    while (filled < size) {
      const { bytesRead } = await handle.read(image, filled, Math.min(size - filled, 512 * 1024), null);
      if (bytesRead === 0) break;
      filled += bytesRead;
    }
    return filled === size ? image : image.subarray(0, filled);
  }
  // Past 2 GiB readFile refuses the file before reading it, with its own error.
  if (stats.isFile() && (size > 0 || !(maxSize > 0))) return handle.readFile();
  const limit = stats.isFile() ? maxSize + 1 : 1;
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (total < limit) {
    const chunk = new Uint8Array(Math.min(limit - total, 64 * 1024));
    const { bytesRead } = await handle.read(chunk, 0, chunk.byteLength, null);
    if (bytesRead === 0) break;
    chunks.push(chunk.subarray(0, bytesRead));
    total += bytesRead;
  }
  return Buffer.concat(chunks, total);
}

function pagedFileIdentityFromStats(stats: {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  mode: bigint;
}): PagedFileIdentity {
  return {
    dev: stats.dev,
    ino: stats.ino,
    size: stats.size,
    mtimeNs: stats.mtimeNs,
    mode: stats.mode
  };
}

function readPagedFileIdentity(fs: NodeFsModule, fd: number): PagedFileIdentity {
  return pagedFileIdentityFromStats(fs.fstatSync(fd, { bigint: true }));
}

function readPagedPathIdentity(fs: NodeFsModule, filePath: string): PagedFileIdentity {
  return pagedFileIdentityFromStats(fs.statSync(filePath, { bigint: true }));
}

function samePagedFileIdentity(
  expected: PagedFileIdentity,
  actual: PagedFileIdentity
): boolean {
  return expected.dev === actual.dev
    && expected.ino === actual.ino
    && expected.size === actual.size
    && expected.mtimeNs === actual.mtimeNs;
}

/**
 * The path a database path resolves to, or the path as given when it cannot
 * be resolved: the open of the file itself decides what happens to a path
 * that is gone.
 */
function resolvedDatabasePath(fs: NodeFsModule, filePath: string): string {
  try {
    return fs.realpathSync(filePath);
  } catch {
    return filePath;
  }
}

/**
 * Defensive re-check of the sibling `-wal` immediately before a paged
 * open. The host classifies frame-bearing siblings before permitting the
 * fallback, but a frame could appear between that check and this open (a
 * writer showing up), and a snapshot taken then would silently miss committed
 * rows. This is terminal for every WASM rung: the in-memory constructor also
 * receives only the main-file bytes.
 */
function assertNoSiblingWalFrames(fs: NodeFsModule, filePath: string, besideTargetAccepted = false): void {
  // SQLite keeps the -wal beside the file a linked path resolves to.
  const resolvedPath = resolvedDatabasePath(fs, filePath);
  assertNoWalFramesAt(fs, `${filePath}-wal`);
  // A read-only view the host opened through a link, saying so (walFramesBesideTargetOnly).
  if (resolvedPath !== filePath && !besideTargetAccepted) {
    assertNoWalFramesAt(fs, `${resolvedPath}-wal`);
  }
}

function assertNoWalFramesAt(fs: NodeFsModule, walPath: string): void {
  let walSize: number;
  try {
    walSize = fs.statSync(walPath).size;
  } catch (error) {
    const code = (error as { code?: string } | undefined)?.code;
    // No sibling: there is no WAL state a main-file snapshot could miss.
    if (code === 'ENOENT') return;
    const reason = error instanceof Error ? error.message : String(error);
    throw new WalSafetyError(
      `cannot verify WAL state of '${walPath}': ${reason}`,
      { cause: error }
    );
  }
  if (walSize > WAL_HEADER_SIZE_BYTES) {
    throw new WalSafetyError(
      `sibling WAL file '${walPath}' holds uncheckpointed frames (${walSize} bytes); `
      + 'a page-on-demand snapshot of the main file would miss them'
    );
  }
}

/**
 * Refuse a rollback journal that SQLite could need for crash recovery. The
 * documented hot-journal shape includes a size above 512 bytes and a valid,
 * non-zero eight-byte header. Determining the RESERVED-lock part of SQLite's
 * hot-journal test is not safely available through Node's file APIs, so a
 * recovery-bearing header is treated conservatively as potentially hot.
 * Empty, header-only, and zeroed PERSIST-mode leftovers remain openable.
 *
 * SQLite, and a save's lock, open the journal beside the file's resolved
 * path, while the name the file was opened by can be a link to it, so the
 * journal beside each is checked. A path that cannot be resolved is checked
 * as given.
 */
function assertNoRecoveryBearingRollbackJournal(
  fs: NodeFsModule,
  filePath: string,
  openDeadline?: number,
  readOnly = false
): void {
  const resolvedPath = resolvedDatabasePath(fs, filePath);
  assertNoRecoveryBearingJournalAt(fs, `${filePath}-journal`, openDeadline, readOnly);
  if (resolvedPath !== filePath) {
    assertNoRecoveryBearingJournalAt(fs, `${resolvedPath}-journal`, openDeadline, readOnly);
  }
}

/**
 * A name that holds a link, a pipe, a socket or a device (`journalNameNotAFile`)
 * is not opened. A read-only open, which the host makes of such a database,
 * reads the main file only; a writable one is refused.
 */
function assertNoRecoveryBearingJournalAt(
  fs: NodeFsModule,
  journalPath: string,
  openDeadline: number | undefined,
  readOnly: boolean
): void {
  const notARegularFile = (kind?: string): void => {
    if (readOnly) return;
    throw new RollbackJournalSafetyError(
      `Cannot verify rollback journal '${journalPath}': ${kind?.endsWith('under another name') ? `it is ${kind}` : NOT_A_REGULAR_FILE}. ` +
      'The WebAssembly backend cannot safely recover sibling journals.'
    );
  };
  // Never the database or its log index under a second name, nor on Windows
  // a file other than the one looked at (`openJournalName`).
  const opened = openJournalName(fs, journalPath, () => openForReadingSync(fs, journalPath, openDeadline, true));
  if (opened.kind !== undefined) return notARegularFile(opened.kind);
  if (opened.error !== undefined) {
    const error = opened.error;
    const code = (error as { code?: string } | undefined)?.code;
    if (code === 'ENOENT') return;
    // A link at the name, which the open did not follow.
    if (code === 'ELOOP') return notARegularFile();
    const reason = error instanceof Error ? error.message : String(error);
    throw new RollbackJournalSafetyError(
      `Cannot verify rollback journal '${journalPath}': ${reason}. ` +
      'The WebAssembly backend cannot safely recover sibling journals.',
      { cause: error }
    );
  }
  // Nor is the null device or a link whose text is /dev/null, which SQLite
  // reads as an empty journal: no transaction.
  if (opened.fd === undefined) return;
  const fd = opened.fd;

  let failure: RollbackJournalSafetyError | undefined;
  try {
    const journalStats = fs.fstatSync(fd);
    const journalSize = journalStats.size;
    // A pipe or a device that the open finds under the name is refused.
    if (notAFile(fs, journalStats) !== undefined) {
      failure = new RollbackJournalSafetyError(
        `Cannot verify rollback journal '${journalPath}': ${NOT_A_REGULAR_FILE}. ` +
        'The WebAssembly backend cannot safely recover sibling journals.'
      );
    } else if (!Number.isSafeInteger(journalSize) || journalSize < 0) {
      failure = new RollbackJournalSafetyError(
        `Cannot verify rollback journal '${journalPath}': its size is not a safe integer. ` +
        'The WebAssembly backend cannot safely recover sibling journals.'
      );
    } else if (journalSize > ROLLBACK_JOURNAL_MIN_HOT_BYTES) {
      const header = new Uint8Array(ROLLBACK_JOURNAL_HEADER_MAGIC.length);
      let bytesRead = 0;
      while (bytesRead < header.byteLength) {
        const read = fs.readSync(
          fd,
          header,
          bytesRead,
          header.byteLength - bytesRead,
          bytesRead
        );
        if (read === 0) break;
        bytesRead += read;
      }
      if (bytesRead !== header.byteLength) {
        failure = new RollbackJournalSafetyError(
          `Cannot verify rollback journal '${journalPath}': its header changed during inspection. ` +
          'The WebAssembly backend cannot safely recover sibling journals.'
        );
      } else if (ROLLBACK_JOURNAL_HEADER_MAGIC.every((byte, index) => header[index] === byte)) {
        failure = new RollbackJournalSafetyError(
          `Sibling rollback journal '${journalPath}' has a valid SQLite header and may require ` +
          'crash recovery. This WebAssembly open reads only the main database file and cannot ' +
          'safely recover it. Open the database once with writable native SQLite, then reopen it.'
        );
      }
    }
  } catch (error) {
    failure = error instanceof RollbackJournalSafetyError
      ? error
      : new RollbackJournalSafetyError(
          `Cannot verify rollback journal '${journalPath}': ${
            error instanceof Error ? error.message : String(error)
          }. The WebAssembly backend cannot safely recover sibling journals.`,
          { cause: error }
        );
  }

  try {
    fs.closeSync(fd);
  } catch (error) {
    failure = new RollbackJournalSafetyError(
      `Cannot safely close rollback journal '${journalPath}' after inspection.`,
      { cause: failure === undefined ? error : new AggregateError([failure, error]) }
    );
  }
  if (failure) throw failure;
}

/**
 * Open a large local database page-on-demand. Writable opens keep all
 * changes in the fork's host-memory overlay; read-only opens retain the stage-0
 * behavior.
 *
 * The hostIo serves absolute-offset reads through a positional
 * fs.readSync loop over one long-lived file descriptor, wrapped in the
 * shared chunked read cache so SQLite's per-4KB-page reads coalesce into
 * 64KiB host reads (see src/core/chunked-read-cache.ts). The descriptor
 * is released after overlay extraction so a Windows save can replace the
 * base. Later reads reopen and verify the same generation, preserving the
 * overlay after a failed save. Shutdown and failed opens also release it.
 */
function openPagedDatabaseEngine(
  SqlJsModule: WasmEngineModule,
  fs: NodeFsModule,
  filePath: string,
  config: DatabaseInitConfig,
  mode: 'writable' | 'readOnly',
  logger?: WasmEngineLogHandler,
  openDeadline?: number
): DatabaseInitResult {
  assertNoRecoveryBearingRollbackJournal(fs, filePath, openDeadline, config.readOnlyMode === true);
  assertNoSiblingWalFrames(fs, filePath, config.readOnlyMode === true && config.walFramesBesideTargetOnly === true);

  let fd: number | undefined = openForReadingSync(fs, filePath, openDeadline);
  let engineOwnsFd = false;
  let baseFolder: HeldFolder | undefined;
  const closeFd = (context: string, propagateFailure = false): void => {
    if (fd === undefined) return;
    const closingFd = fd;
    fd = undefined;
    try {
      closeHere(fs, closingFd);
    } catch (closeError) {
      if (propagateFailure) throw closeError;
      // Descriptor release must never mask the open's outcome.
      logger?.('warn', `Failed to close paged database file (${context}):`, closeError);
    }
  };

  try {
    const openedIdentity = readPagedFileIdentity(fs, fd);
    // The snapshot is pinned to a size only a regular file has.
    if ((openedIdentity.mode & BigInt(fs.constants.S_IFMT)) !== BigInt(fs.constants.S_IFREG)) {
      throw new Error(NOT_A_REGULAR_FILE);
    }
    const canonicalBasePath = fs.realpathSync(filePath);
    // The folder the base is in, held so that a look at the base by its path
    // follows that folder where it moves; where it is not held, the path, as before.
    baseFolder = heldBaseFolder(fs, canonicalBasePath, openedIdentity);
    const basePathNow = (): string => {
      if (baseFolder === undefined) return canonicalBasePath;
      let atPath: string | undefined;
      try {
        const folder = fs.statSync(path.dirname(canonicalBasePath), { bigint: true });
        atPath = `${folder.dev}:${folder.ino}`;
      } catch {
        // Nothing there: the held folder answers.
      }
      if (atPath === baseFolder.identity) return canonicalBasePath;
      // Where that folder no longer has a file under its name, by its path, as before.
      const name = path.basename(canonicalBasePath);
      return baseFolder.entry(name)?.isFile ? baseFolder.inside(name) ?? canonicalBasePath : canonicalBasePath;
    };
    const snapshotFileSizeBytes = Number(openedIdentity.size);
    if (!Number.isSafeInteger(snapshotFileSizeBytes) || snapshotFileSizeBytes < 0) {
      throw new Error(`paged database size is not a safe integer: ${openedIdentity.size}`);
    }
    let pagedReadError: Error | undefined;
    const assertFileGeneration = (): void => {
      if (pagedReadError) throw pagedReadError;
      let descriptorIdentity: PagedFileIdentity | undefined;
      let pathIdentity: PagedFileIdentity;
      try {
        descriptorIdentity = fd === undefined ? undefined : readPagedFileIdentity(fs, fd);
        pathIdentity = readPagedPathIdentity(fs, basePathNow());
      } catch (error) {
        pagedReadError = new Error(PAGED_FILE_CHANGED_MESSAGE, { cause: error });
        throw pagedReadError;
      }
      if (
        (descriptorIdentity !== undefined && !samePagedFileIdentity(openedIdentity, descriptorIdentity))
        || !samePagedFileIdentity(openedIdentity, pathIdentity)
      ) {
        pagedReadError = new Error(PAGED_FILE_CHANGED_MESSAGE);
        throw pagedReadError;
      }
    };

    // Positional reads (pread semantics) so no shared file-position state
    // exists. POSIX permits short reads, so loop until the request is
    // filled or EOF (readSync returning 0); the result is short exactly
    // when the request overruns EOF, which is the contract both the paged
    // VFS and the chunked cache are built on.
    const readFromFd = (offset: number, length: number): Uint8Array => {
      // createChunkedReadCache invokes this only on misses. Validate after
      // the read, before returning its bytes to the cache: this also closes
      // the fstat/read window where a writer could otherwise replace bytes
      // immediately after a successful pre-read check.
      if (pagedReadError) throw pagedReadError;
      if (fd === undefined) {
        try {
          fd = openForReadingSync(fs, basePathNow());
        } catch (error) {
          pagedReadError = new Error(PAGED_FILE_CHANGED_MESSAGE, { cause: error });
          throw pagedReadError;
        }
      }
      assertFileGeneration();
      const out = new Uint8Array(length);
      let filled = 0;
      while (filled < length) {
        const got = fs.readSync(fd, out, filled, length - filled, offset + filled);
        if (got === 0) break;
        filled += got;
      }
      assertFileGeneration();
      return filled === length ? out : out.subarray(0, filled);
    };

    // WAL-at-rest sniff (header bytes 18/19 == 0x02 0x02). Decision:
    // PAGEABLE. The sibling -wal has already been verified frame-free
    // (workerFactory's gate, plus assertNoSiblingWalFrames above), so the
    // main image alone is the complete committed state — there are no
    // invisible frames a snapshot could miss. The engine itself cannot be
    // relied on either way here: SQLite refuses to open a WAL-marked
    // database through a read-only VFS that cannot create the -shm
    // (SQLITE_CANTOPEN, observed with the pinned fork), so the hostIo
    // presents the header as rollback-journal (bytes 18/19 -> 0x01) — the
    // identical rewrite `PRAGMA journal_mode=DELETE` would persist, applied
    // to read results only, never to disk. Patching sits inside the cache
    // wrapper so chunk 0 is patched once when fetched.
    const headerProbe = readFromFd(0, SQLITE_HEADER_PROBE_BYTES);
    const walMarked = isWalMarkedHeader(headerProbe);
    const rawRead = walMarked
      ? (offset: number, length: number): Uint8Array => {
          const out = readFromFd(offset, length);
          patchWalHeaderToRollback(out, offset);
          return out;
        }
      : readFromFd;

    // Fresh cache per open: the paged file is an immutable snapshot from
    // the engine's viewpoint (size pinned below).
    const read = createChunkedReadCache(rawRead);

    // A WAL-marked main image is never writable through the overlay. Even with
    // a frame-free sibling, the header must be presented as rollback-journal;
    // retain the existing read-only paged behavior for that compatibility case.
    const writable = mode === 'writable' && !walMarked;
    const openPaged = writable
      ? SqlJsModule.Database.openPagedWritable
      : SqlJsModule.Database.openPaged;
    if (!openPaged) {
      throw new Error(
        writable
          ? 'Writable page-on-demand mode is unavailable'
          : 'Read-only page-on-demand mode is unavailable'
      );
    }
    const instance = openPaged({
      size: () => snapshotFileSizeBytes,
      read
    });
    try {
      // Close the stat/open race: a writer can create a frame-bearing WAL
      // or recovery-bearing rollback journal while openPaged is initializing
      // even when the pre-open checks missed it.
      assertNoRecoveryBearingRollbackJournal(fs, filePath, openDeadline, config.readOnlyMode === true);
      assertNoSiblingWalFrames(fs, filePath, config.readOnlyMode === true && config.walFramesBesideTargetOnly === true);
      const engine = new WasmDatabaseEngine(
        instance,
        config.queryTimeout,
        !writable,
        logger,
        {
          idleTimeoutMs: config.cellReadSessionIdleTimeoutMs,
          absoluteTimeoutMs: config.cellReadSessionAbsoluteTimeoutMs
        },
        {
          writable,
          fileSizeBytes: snapshotFileSizeBytes,
          exactCountMaxFileBytes: resolvePagedExactCountMaxFileBytes(
            config.pagedExactCountMaxFileBytes
          ),
          baseIdentity: openedIdentity,
          getReadError: () => pagedReadError,
          assertBaseUnchanged: assertFileGeneration,
          releaseBaseHandle: () => {
            try {
              closeFd('overlay export', true);
            } catch (error) {
              pagedReadError = new Error('Cannot release the paged database file for saving.', { cause: error });
              throw pagedReadError;
            }
          },
          dispose: () => {
            closeFd('shutdown');
            baseFolder?.close();
          }
        }
      );
      engineOwnsFd = true;
      if (config.editStatementLimitMs !== undefined) engine.setEditStatementLimitForTests(config.editStatementLimitMs);
      return {
        operations: engine, isReadOnly: !writable, storage: 'paged',
        file: `${openedIdentity.dev}:${openedIdentity.ino}`
      };
    } catch (engineError) {
      try {
        instance.close();
      } catch {
        // The construction error is the one that matters.
      }
      throw engineError;
    }
  } finally {
    if (!engineOwnsFd) {
      closeFd('failed open');
      baseFolder?.close();
    }
  }
}

/**
 * The folder of `basePath`, held (`holdFolder`) where it has the file
 * `opened` under that name.
 */
function heldBaseFolder(fs: NodeFsModule, basePath: string, opened: { dev: bigint; ino: bigint }): HeldFolder | undefined {
  try {
    const folderPath = path.dirname(basePath);
    const folder = fs.statSync(folderPath, { bigint: true });
    const held = holdFolder(fs, folderPath, `${folder.dev}:${folder.ino}`);
    const entry = held?.entry(path.basename(basePath));
    if (entry?.isFile && entry.dev === opened.dev && entry.ino === opened.ino) return held;
    held?.close();
  } catch {
    // Not held.
  }
  return undefined;
}

// ============================================================================
// Worker Entry Point
// ============================================================================

/**
 * Create a handler object for worker-side database operations.
 *
 * This factory creates an object with methods that can be exposed
 * to the extension host via the IPC module.
 */

export function createWorkerEndpoint(logger?: WasmEngineLogHandler) {
  let activeEngine: WasmDatabaseEngine | null = null;
  let writablePagedOperations = false;
  let operationTail: Promise<void> = Promise.resolve();
  // Each caller receives its own result, but engine replacement itself is
  // ordered. Without this tail, concurrent RPCs all observe activeEngine=null
  // before their first await and every superseded paged engine leaks its fd.
  let initializationTail: Promise<void> = Promise.resolve();

  const runWritablePagedOperation = async <T>(
    operation: () => T | PromiseLike<T>
  ): Promise<T> => {
    const previous = operationTail;
    let release!: () => void;
    operationTail = new Promise<void>(resolve => {
      release = resolve;
    });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  };

  function requireEngine(): WasmDatabaseEngine {
    if (!activeEngine) throw new Error('No database initialized');
    return activeEngine;
  }

  async function initializeDatabase(
    filename: string,
    config: DatabaseInitConfig
  ): Promise<DatabaseInitResult> {
    const queued = initializationTail.then(async () => {
      // Shutdown existing engine if present. Clear the reference before the
      // await below: if createDatabaseEngine rejects (e.g. unreadable
      // filePath), requireEngine() must report "no database" instead of
      // handing out the already-shut-down engine.
      if (activeEngine) {
        activeEngine.shutdown();
        activeEngine = null;
      }

      let result: Awaited<ReturnType<typeof createDatabaseEngine>>;
      try {
        result = await createDatabaseEngine(config, logger);
      } catch (error) {
        writablePagedOperations = false;
        throw error;
      }
      activeEngine = result.operations as WasmDatabaseEngine;
      writablePagedOperations = result.storage === 'paged' && !result.isReadOnly;

      // Return value is primarily used for the isReadOnly/storage flags.
      // The actual database operations are accessed via the worker endpoint methods below.
      return {
        isReadOnly: result.isReadOnly,
        storage: result.storage,
        file: result.file
      };
    });
    // A rejected initialization must not poison later queue entries.
    initializationTail = queued.then(() => undefined, () => undefined);
    return queued;
  }

  const endpoint = {
    /**
     * Initialize a database from binary content. Overlapping calls are
     * serialized so every superseded engine is shut down before replacement.
     *
     * @param filename - Display name for the database
     * @param config - Initialization configuration
     * @returns Database handle and read-only status
     */
    initializeDatabase,

    /**
     * Execute a query on the active database.
     *
     * @param sql - SQL statement
     * @param params - Bound parameters
     * @returns Query result sets
     */
    async executeReadQuery(sql: string, params?: CellValue[], explain?: boolean, cancellation?: WasmQueryCancellation): Promise<QueryResultSet> {
      return requireEngine().executeReadQuery(sql, params, explain, cancellation);
    },

    async runQuery(
      sql: string,
      params?: CellValue[],
      cancellation?: WasmQueryCancellation
    ): Promise<QueryResultSet[]> {
      return requireEngine().executeQuery(sql, params, cancellation);
    },

    async getCellMetadata(target: CellReadTarget): Promise<CellMetadata> {
      return requireEngine().getCellMetadata(target);
    },

    async openCellReadSession(target: CellReadTarget): Promise<CellReadSession> {
      return requireEngine().openCellReadSession(target);
    },

    async readCellChunk(
      sessionId: string,
      byteOffset: number,
      maxBytes: number
    ): Promise<CellReadChunk> {
      return requireEngine().readCellChunk(sessionId, byteOffset, maxBytes);
    },

    async closeCellReadSession(sessionId: string): Promise<void> {
      return requireEngine().closeCellReadSession(sessionId);
    },

    async openQueryReadSession(sql: string): Promise<QueryReadSession> {
      return requireEngine().openQueryReadSession(sql);
    },

    async readQueryRows(sessionId: string, maxRows: number, maxBytes?: number): Promise<QueryReadChunk> {
      return requireEngine().readQueryRows(sessionId, maxRows, maxBytes);
    },

    async closeQueryReadSession(sessionId: string): Promise<void> {
      return requireEngine().closeQueryReadSession(sessionId);
    },

    /**
     * Export the active database to binary.
     * RPC endpoint plumbing only: the caller decides whether whole-image
     * materialization is appropriate for its persistence/export surface.
     *
     * @param name - Database name
     * @returns Binary content
     */
    async exportDatabase(): Promise<Uint8Array> {
      return requireEngine().serializeDatabase();
    },

    async exportPagedWritableOverlay(): Promise<Transfer<PagedWritableOverlaySnapshot>> {
      const snapshot = requireEngine().exportPagedWritableOverlay();
      return new Transfer(snapshot, snapshot.runs.map(run => run.data));
    },

    // Expose undo/history operations for the browser in-process facade, which
    // calls this endpoint directly instead of going through worker RPC.
    async applyModifications(mods: ModificationEntry[], signal?: AbortSignal): Promise<void> {
      return requireEngine().applyModifications(mods, signal);
    },

    async undoModification(mod: ModificationEntry): Promise<void> {
      return requireEngine().undoModification(mod);
    },

    async redoModification(mod: ModificationEntry): Promise<void> {
      return requireEngine().redoModification(mod);
    },

    async flushChanges(signal?: AbortSignal): Promise<void> {
      return requireEngine().flushChanges(signal);
    },

    async discardModifications(mods: ModificationEntry[], signal?: AbortSignal): Promise<void> {
      return requireEngine().discardModifications(mods, signal);
    },

    async updateCell(
      table: string,
      rowId: RecordId,
      column: string,
      value: CellValue,
      patch?: string,
      maxEditValueBytes?: number
    ): Promise<RecordId | void> {
      // Forward the optional JSON merge patch so browser/in-process cell edits
      // can update the current document instead of replacing it with stale data.
      return requireEngine().updateCell(
        table,
        rowId,
        column,
        value,
        patch,
        maxEditValueBytes
      );
    },

    async replaceOversizedCell(
      table: string,
      rowId: RecordId,
      column: string,
      value: CellValue,
      expected: OversizedCellMetadata,
      maxEditValueBytes?: number
    ): Promise<RecordId | void> {
      return requireEngine().replaceOversizedCell(
        table,
        rowId,
        column,
        value,
        expected,
        maxEditValueBytes
      );
    },

    async insertRow(
      table: string,
      data: Record<string, CellValue>,
      maxEditValueBytes?: number
    ): Promise<RecordId | undefined> {
      return requireEngine().insertRow(table, data, maxEditValueBytes);
    },

    async insertRowWithHistory(
      table: string,
      data: Record<string, CellValue>,
      maxEditValueBytes?: number,
      maxUndoSnapshotBytes?: number
    ): Promise<DeletedRow> {
      return requireEngine().insertRowWithHistory(
        table,
        data,
        maxEditValueBytes,
        maxUndoSnapshotBytes
      );
    },

    async insertRowsWithHistory(
      table: string,
      rows: Record<string, CellValue>[],
      maxEditValueBytes?: number,
      maxUndoSnapshotBytes?: number
    ): Promise<DeletedRow[]> {
      return requireEngine().insertRowsWithHistory(
        table,
        rows,
        maxEditValueBytes,
        maxUndoSnapshotBytes
      );
    },

    async insertRowBatch(
      table: string,
      rows: Record<string, CellValue>[],
      maxEditValueBytes?: number
    ): Promise<void> {
      return requireEngine().insertRowBatch(table, rows, maxEditValueBytes);
    },

    async deleteRows(
      table: string,
      rowIds: RecordId[],
      maxUndoSnapshotBytes?: number
    ): Promise<DeletedRow[]> {
      return requireEngine().deleteRows(table, rowIds, maxUndoSnapshotBytes);
    },

    async deleteColumns(
      table: string,
      columns: string[],
      dropDependentIndexes?: string[],
      expectedCurrentState?: ColumnDropTableState
    ): Promise<ColumnDropTableState> {
      return requireEngine().deleteColumns(
        table,
        columns,
        dropDependentIndexes,
        expectedCurrentState
      );
    },

    async findDependentIndexes(table: string, columns: string[]): Promise<string[]> {
      return requireEngine().findDependentIndexes(table, columns);
    },

    async createTable(
      table: string,
      columns: ColumnDefinition[],
      options?: CreateTableOptions
    ): Promise<ColumnDropTableState> {
      return requireEngine().createTable(table, columns, options);
    },

    async getViewDefinition(view: string) {
      return requireEngine().getViewDefinition(view);
    },

    async validateViewDefinition(
      view: string,
      selectSql: string,
      intent?: ViewDefinitionIntent
    ): Promise<void> {
      return requireEngine().validateViewDefinition(view, selectSql, intent);
    },

    async previewViewDefinition(
      view: string,
      selectSql: string,
      limit?: number,
      intent?: ViewDefinitionIntent,
      cancellation?: WasmQueryCancellation
    ) {
      return requireEngine().previewViewDefinition(
        view,
        selectSql,
        limit,
        intent,
        cancellation
      );
    },

    async createView(view: string, selectSql: string) {
      return requireEngine().createView(view, selectSql);
    },

    async editView(
      view: string,
      selectSql: string,
      preserveTriggers?: boolean,
      expectedSql?: string,
      expectedTriggers?: readonly ViewTriggerDefinition[]
    ) {
      return requireEngine().editView(
        view,
        selectSql,
        preserveTriggers,
        expectedSql,
        expectedTriggers
      );
    },

    async dropView(
      view: string,
      expectedSql?: string,
      expectedTriggers?: readonly ViewTriggerDefinition[]
    ) {
      return requireEngine().dropView(view, expectedSql, expectedTriggers);
    },

    async updateCellBatch(
      table: string,
      updates: CellUpdate[],
      maxEditValueBytes?: number,
      maxUndoSnapshotBytes?: number
    ): Promise<CellUpdateResult[]> {
      return requireEngine().updateCellBatch(
        table,
        updates,
        maxEditValueBytes,
        maxUndoSnapshotBytes
      );
    },

    async addColumn(
      table: string,
      column: string,
      type: string,
      defaultValue?: string
    ): Promise<ColumnDropTableState> {
      return requireEngine().addColumn(table, column, type, defaultValue);
    },

    async fetchTableData(table: string, options: TableQueryOptions): Promise<QueryResultSet> {
      return requireEngine().fetchTableData(table, options);
    },

    async prepareCellHelpers(): Promise<boolean> {
      return requireEngine().prepareCellHelpers();
    },

    async fetchTableCount(table: string, options: TableCountOptions): Promise<TableCountResult> {
      return requireEngine().fetchTableCount(table, options);
    },

    async fetchSchema(): Promise<SchemaSnapshot> {
      return requireEngine().fetchSchema();
    },

    async getTableInfo(table: string): Promise<ColumnMetadata[]> {
      return requireEngine().getTableInfo(table);
    },

    async getPragmas(): Promise<Record<string, CellValue>> {
      return requireEngine().getPragmas();
    },

    async setPragma(pragma: string, value: CellValue): Promise<void> {
      return requireEngine().setPragma(pragma, value);
    },

    async ping(): Promise<boolean> {
      if (!activeEngine) return false;
      return activeEngine.ping();
    },

    async writeToFile(
      path: string,
      cancellation?: WasmOperationCancellation,
      // What the extension host knows of the bundled runtime, in the place the
      // worker thread takes it from (databaseWorker.ts); not used here.
      _runtime?: unknown,
      expected?: SaveDestination
    ): Promise<DatabaseWriteResult | void> {
      return requireEngine().writeToFile(path, cancellation, expected);
    },

    /**
     * Runs one edit method again without the limit of an edit statement, as
     * the user asked after it stopped there; `cancellation` stops it.
     */
    /**
     * Runs one edit method that the extension host waits for until `at`
     * (Date.now()), `afterMs` after it sent it: the engine stops it there.
     */
    async withinHostWait(method: string, args: unknown[], at: number, afterMs: number): Promise<unknown> {
      if (!EDIT_METHODS_WITHOUT_LIMIT.has(method)) throw new Error(`${method} is not an edit`);
      if (!Number.isFinite(at) || !Number.isFinite(afterMs) || afterMs <= 0) throw new Error('An edit needs the moment its host stops waiting');
      const operation = (endpoint as unknown as Record<string, (...given: unknown[]) => unknown>)[method];
      return requireEngine().withinHostWait(at, afterMs, () => operation.apply(endpoint, args));
    },

    async withoutEditLimit(method: string, args: unknown[], cancellation: Int32Array): Promise<unknown> {
      if (!EDIT_METHODS_WITHOUT_LIMIT.has(method)) throw new Error(`${method} is not an edit`);
      if (!(cancellation instanceof Int32Array)) throw new Error('An edit is run without its time limit only where it can be cancelled');
      const operation = (endpoint as unknown as Record<string, (...given: unknown[]) => unknown>)[method];
      return requireEngine().withEditLimitLifted(cancellation, () => operation.apply(endpoint, args));
    },

    /**
     * Release the active engine and its underlying sql.js WASM heap.
     *
     * Safe to call when no database is active (no-op) and idempotent. The
     * in-process browser connection wires this to its bundle's [Symbol.dispose]
     * so closing a database frees the WASM instance instead of leaking it; the
     * Node worker path tears down the whole worker thread instead.
     */
    dispose(): void {
      writablePagedOperations = false;
      if (activeEngine) {
        activeEngine.shutdown();
        activeEngine = null;
      }
    }
  };

  const wrappedMethods = new Map<PropertyKey, unknown>();
  return new Proxy(endpoint, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (property === 'dispose' || typeof value !== 'function') return value;
      if (!wrappedMethods.has(property)) {
        wrappedMethods.set(property, (...args: unknown[]) => {
          const invoke = () => value.apply(target, args);
          // Browser/in-memory behavior remains unchanged. Only a writable
          // page-on-demand engine needs the worker-side FIFO: it makes ping and
          // overlay extraction true barriers even after a host RPC timeout.
          return writablePagedOperations
            ? runWritablePagedOperation(invoke)
            : invoke();
        });
      }
      return wrappedMethods.get(property);
    }
  });
}
