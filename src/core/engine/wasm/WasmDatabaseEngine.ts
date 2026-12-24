import { prepareReadQuery, buildReadTransport, decodeReadTransport, queryPlanRequest, decodeQueryPlan, SQL_RESULT_ROWS, SQL_MAX_COLUMNS } from '../../sql-workspace';
import { isReadStatement } from '../../read-statement';
import { NO_EDIT_LIMIT_MS, editCallScope, outsideEditCall } from '../../edit-limit';
/**
 * WebAssembly-based SQLite database engine (sql.js).
 *
 * Extracted from src/core/sqlite-db.ts as a standalone module so the
 * factory and worker entry point in sqlite-db can stay slim and so a
 * future native engine can sit alongside under src/core/engine/.
 *
 * Imports getNodeFs from src/core/platform/fs to avoid a circular
 * dependency back into sqlite-db.
 */

import type {
  CellValue,
  RecordId,
  QueryResultSet,
  ModificationEntry,
  DatabaseOperations,
  CellUpdate,
  CellUpdateResult,
  TableQueryOptions,
  TableCountOptions,
  TableCountResult,
  SchemaSnapshot,
  ColumnMetadata,
  ColumnDefinition,
  ViewDefinition,
  ViewDefinitionIntent,
  ViewEditResult,
  ViewTriggerDefinition,
  TableIdentity,
  DeletedRow,
  CellMetadata,
  CellReadChunk,
  CellReadSession,
  CellReadTarget,
  QueryReadChunk,
  QueryReadSession,
  CellTextEncoding,
  OversizedCellMetadata,
  DatabaseWriteResult,
  SaveDestination,
  ColumnDropTableState,
  StoredCellState
} from '../../types';
import {
  assertUsableSqlIdentifier,
  escapeIdentifier,
  escapeMainIdentifier,
  validateSqlType,
  validateRowId
} from '../../sql-utils';
import {
  assertColumnNameAvailable,
  buildCreateTableSql,
  buildColumnDefaultClause,
  buildIndexDependencyProbeIndexSql,
  buildIndexDependencyProbeTableSql,
  resolveIndexDependencyColumns
} from '../../schema-ddl';
import { crypto } from '../../../platform/cryptoShim';
import { buildSelectQuery, buildCountQuery, type EngineQueryOptions } from '../../query-builder';
import { getActiveFilterValue } from '../../filter-utils';
import { normalizeTablePageOptions } from '../../table-pagination';
import {
  computeKeysetKey,
  computeKeysetQueryTag,
  keysetFallbackOrder,
  mintKeysetAnchors,
  ordersBySyntheticRowId,
  primaryKeyCollations,
  resolveKeysetPlan,
  type ResolvedKeysetPlan
} from '../../keyset-pagination';
import {
  applyMergePatch,
  parseJsonValueForPatching,
  planJsonPatchHistoryReplay,
  prepareCellUpdateForStorage
} from '../../json-utils';
import {
  assertStoredCellState,
  buildStoredCellPredicate,
  buildStoredCellStateProjection,
  buildStoredCellWrite,
  CellHistoryConflictError,
  LegacyCellHistoryError,
  parseStoredCellState,
  storedCellHoldsWrite,
  storedCellStatesEqual,
  storedIntegerOfRecordedReal,
  type StoredCellSqlFragment
} from '../../cell-history';
import {
  buildRealZeroCheck,
  buildRowHistoryPredicate,
  buildRowHistoryWrites,
  chunkRowHistoryColumns,
  LegacyRowHistoryError,
  realZerosMatch,
  RowHistoryConflictError,
  rowHistoryStates
} from '../../row-history';
import {
  assertWebviewTransportPayload,
  MAX_WEBVIEW_AGGREGATE_PAYLOAD_BYTES,
  MAX_WEBVIEW_BINARY_VALUE_BYTES,
  WEBVIEW_TRANSPORT_SURFACES,
  WebviewPayloadLimitError
} from '../../webview-transport';
import {
  buildExactNumericTextQuery,
  buildRowIdExactRealTextQueries,
  collectRowIdExactRealTexts,
  hasUnsafeBigIntAtColumn,
  normalizeIntegerRowsForTransport,
  parseRowIdAliasColumn,
  ROWID_ALIAS_COLUMN_SQL,
  sqliteIdentifiersEqual,
  TABLE_XINFO_WITH_ROWID_ALIAS_SQL,
  ROWID_TABLE_AUTHORITY_SQL
} from '../../integer-utils';
import {
  buildByteFaithfulPrimaryKeyProjection,
  buildCellContainmentQuery,
  containUnrepresentableTextCells,
  decodeRawTextColumns,
  decodeCellContainment,
  encodeByteFaithfulPrimaryKeyRecordId,
  findUnrepresentableTextRows,
  mergeCellContainmentMetadataRows,
  prependCellContainmentColumn,
  remapShadowedRowIdContainment,
  SQLITE_MAX_RESULT_COLUMNS,
  remapPrimaryKeyContainment,
  type CellContainmentQuery
} from '../../cell-containment';
import {
  buildCellPackSelectList,
  buildCellPackWrappedQuery,
  cellPackApplies,
  CellPackDecoder
} from '../../cell-pack';
import { getNodeFs } from '../../platform/fs';
import { assertDatabaseFileGenerationCurrent, writeDatabaseSnapshotAtomically, type DatabaseFileGeneration } from '../../../atomicDatabaseWrite';
import type { HeldFolder } from '../../../folderAccess';
import { VIEW_SOURCE_CHANGED_MESSAGE } from '../../view-utils';
import {
  buildCappedCountProbeSql,
  buildCountUpperBoundSql,
  PAGED_COUNT_PROBE_MAX_ROWS,
  resolveCappedCount,
  resolveCountUpperBound,
  resolveFileSizeRowUpperBound,
  WITHOUT_ROWID_TABLE_SQL,
  shouldAnswerCountWithUpperBound
} from '../../paged-count';
import {
  assertDeleteChangedOnlyItsRows,
  assertUpdateChangedOneRow,
  assertUpdateChangedOnlyItsRows,
  assertMutableRecordId,
  assertNoApplicableUpdateTriggerTargetWrites,
  assertNoUntrackedMutationPrograms,
  assertOneRowPerIdentity,
  assertUniqueCellUpdateTargets,
  buildDeleteTriggerProbeSql,
  buildInsertTriggerProbeSql,
  buildRecordIdentitiesPredicate,
  buildRecordIdentityPredicateChunks,
  buildRecordIdentityPredicate,
  buildUpdateTriggerProbeSql,
  buildTableIdentityMap,
  shadowTablesOf,
  classifyTableIdentity,
  encodePrimaryKeyRecordId,
  isPrimaryKeyRecordId,
  MAIN_TABLE_ROOT_PAGE_SQL,
  parseMainTableRootPage,
  parseTotalChanges,
  primaryKeyColumnsFromTableInfo,
  replacePrimaryKeyRecordIdValues,
  TABLE_IDENTITY_METADATA_SQL,
  unresolvableTriggeredPrimaryKeyUpdateError,
  unresolvableTriggeredRowIdUpdateError,
  type RecordIdentityPredicate
} from '../../row-identity';
import {
  assertDeleteSnapshotFitsUndoBudget,
  buildDeleteSnapshotSizeQuery,
  deleteSnapshotValueColumns,
  deleteSnapshotCharger,
  isUndoSnapshotBudgetError,
  parseDeleteSnapshotSizeRow,
  undoSnapshotBudgetError
} from '../../delete-history';
import { SharedStorageClassLists } from '../../undo-history';
import {
  assertViewDefinitionSnapshotCurrent,
  assertViewDefinitionStateCurrent,
  assertViewDefinitionIntent,
  assertViewTriggerSnapshotIsMutationSafe,
  assertViewTriggersCompatibleWithColumns,
  buildStoredTriggerValidationSql,
  buildCreateViewTriggerSql,
  buildCreateViewSql,
  extractViewColumnListSql,
  viewColumnListToKeep,
  VIEW_COLUMN_NAMES_SQL,
  extractViewSelectSql,
  escapeMainViewIdentifier,
  explainIncludesTriggerProgram,
  mapViewTriggerRows,
  VIEW_TRIGGER_SCHEMA_QUERIES,
  normalizeViewDefinitionError,
  normalizeViewSelectSql,
  qualifyMainTriggerTargetSql
} from '../../view-utils';
import {
  assertNoNewBrokenSchemaDependencies,
  captureSchemaDependencySnapshot,
  readHasTriggers,
  SCHEMA_HAS_TRIGGERS_SQL,
  type SchemaDependencySnapshot
} from '../../schema-dependency';
import {
  buildCellChunkQuery,
  buildCellMetadataQuery,
  decodeCellMetadata,
  DEFAULT_CELL_READ_SESSION_ABSOLUTE_TIMEOUT_MS,
  DEFAULT_CELL_READ_SESSION_IDLE_TIMEOUT_MS,
  normalizeCellReadTimeout,
  normalizeCellTextEncoding,
  validateCellReadTarget,
  validateCellReadWindow,
  type CellReadSqlTarget
} from '../../cell-read';
import {
  assertCellValueWithinEditLimit,
  assertCellValuesWithinEditLimit,
  assertOversizedCellReplacementExpectation,
  OVERSIZED_CELL_REPLACEMENT_CONFLICT_MESSAGE,
  OversizedCellReplacementRequiredError
} from '../../cell-edit-policy';
import {
  assertBatchHistoryFitsUndoBudget,
  assertBatchPriorLimitResult,
  buildBatchHistorySizePreflight,
  buildBatchPriorLimitQueries
} from '../../batch-update';
import {
  assertNoNewColumnDropForeignKeyViolations,
  assertColumnDropTableStateCurrent,
  assertColumnDropTableTextExact,
  columnDropStatisticsRestore,
  STATISTICS_TABLE_SQL,
  columnDropKeepsStoredText,
  columnDropStoredTextRestore,
  COLUMN_DROP_STORED_TEXT_BLOCK_SQL,
  assertTableSchemaStateCurrent,
  buildColumnDropRestorePlan,
  captureColumnDropForeignKeyBaseline,
  columnDropForeignKeyViolationBytes,
  COLUMN_DROP_FOREIGN_KEY_VIOLATION_BYTES_LIMIT,
  COLUMN_DROP_FOREIGN_KEY_VIOLATION_LIMIT,
  COLUMN_DROP_TABLE_STATE_SQL,
  COLUMN_DROP_TABLE_TEXT_SQL,
  columnDropValueStates,
  executeSchemaPreservingColumnDrop,
  mapColumnDropTableState,
  normalizeColumnDropForeignKeyViolation,
  restoredColumnTypeSql
} from '../../column-drop';
import {
  normalizePagedWritableOverlay,
  shouldWarnForPagedAtomicRewrite,
  shouldWarnForPagedOverlayCopy,
  type PagedFileIdentity,
  type PagedWritableOverlaySnapshot,
  type RawPagedWritableOverlay
} from '../../paged-writable-overlay';
import { defineStatistics, type AggregateHost } from '../../sqljs-functions';

// ============================================================================
// Internal sql.js Types
// ============================================================================

type WasmBindValue = Exclude<CellValue, bigint>;

// Public mutation entry points enforce Stage D. History replay supplies this
// unforgeable in-process token so restoring an already-existing legacy value
// is not misclassified as creating a new oversized value.
const HISTORY_REPLAY_EDIT_TOKEN = Symbol('history-replay-edit');

interface WasmPreparedStatement {
  run(params?: WasmBindValue[]): void;
  bind(params?: WasmBindValue[]): boolean;
  get(params?: WasmBindValue[]): CellValue[] | undefined;
  get(
    params: WasmBindValue[] | null | undefined,
    config: { useBigInt: true }
  ): Array<CellValue | bigint> | undefined;
  step(): boolean;
  reset(): void;
  free(): boolean;
  getColumnNames(): string[];
  getSQL(): string;
  /** The sqlite3_stmt pointer; the runtime build adds this accessor. */
  sqliteExplorerPointer?(): number;
}

export interface WasmDatabaseInstance {
  exec(sql: string, params?: WasmBindValue[]): Array<{ columns: string[]; values: CellValue[][] }>;
  prepare(sql: string, params?: WasmBindValue[]): WasmPreparedStatement;
  iterateStatements(sql: string): Iterable<WasmPreparedStatement>;
  progress_handler(nOps?: number | null, callback?: (() => unknown) | null): void;
  interrupt(): void;
  /** sqlite3_changes() of the statement last run. */
  getRowsModified(): number;
  create_aggregate?: AggregateHost['create_aggregate'];
  export(): Uint8Array;
  exportPagedWritableOverlay?: () => RawPagedWritableOverlay;
  close(): void;
}

/**
 * Host I/O contract for both paged open variants: absolute-offset synchronous
 * reads over an immutable base whose size is pinned at open. Writable paging
 * layers its copy-on-write overlay above this unchanged reader.
 */
export interface WasmPagedHostIo {
  size(): number;
  read(offset: number, length: number): Uint8Array;
}

export interface WasmEngineModule {
  _sqlite_explorer_register_query_plan?: () => number;
  Database: (new (data?: ArrayLike<number>) => WasmDatabaseInstance) & {
    /**
     * Page-on-demand read-only open, present only in the patched sql.js
     * fork (stage 0 of the paged-VFS program). Optional so a stale
     * vendored build degrades to the buffer paths instead of crashing.
     */
    openPaged?: (hostIo: WasmPagedHostIo) => WasmDatabaseInstance;
    /** Copy-on-write paged open, present in stage 3 fork builds. */
    openPagedWritable?: (hostIo: WasmPagedHostIo) => WasmDatabaseInstance;
  };
}

/**
 * The sql.js heap and the C column readers, for reading a packed row in
 * place. The runtime build exports HEAPU8, which the glue replaces when
 * memory grows, and a Statement accessor for the statement pointer.
 */
export interface WasmPackHeap {
  module: {
    HEAPU8: Uint8Array;
    _sqlite3_column_count(statement: number): number;
    _sqlite3_column_type(statement: number, column: number): number;
    _sqlite3_column_blob(statement: number, column: number): number;
    _sqlite3_column_bytes(statement: number, column: number): number;
    _sqlite3_column_name(statement: number, column: number): number;
    _sqlite3_column_text(statement: number, column: number): number;
    _sqlite3_column_double(statement: number, column: number): number;
    _sqlite3_data_count(statement: number): number;
    _sqlite3_sql(statement: number): number;
    UTF8ToString(pointer: number): string;
  };
}

/**
 * WebAssembly memory never shrinks: a statement that needed a large heap
 * leaves its module that large for as long as the module lives. Past `bytes`,
 * the connection moves to a new module's instance (releaseGrownHeap).
 */
export const wasmHeapRelease = { bytes: 512 * 1024 * 1024 };

/** The connection's settings an export or a new instance must keep. */
const WASM_CONNECTION_PRAGMAS = [
  'foreign_keys', 'journal_mode', 'synchronous', 'cache_size',
  'locking_mode', 'temp_store', 'query_only'
] as const;

// Keyed by the module's Database class: every engine on one module shares it.
const wasmPackHeaps = new WeakMap<object, WasmPackHeap>();

export function registerWasmPackHeap(databaseClass: object, heap: WasmPackHeap): void {
  wasmPackHeaps.set(databaseClass, heap);
}

export type WasmEngineLogHandler = (
  level: 'log' | 'warn' | 'error',
  ...args: unknown[]
) => void;

export type WasmOperationCancellation = AbortSignal | Int32Array;
export type WasmQueryCancellation = WasmOperationCancellation;

function cancellationCheck(
  cancellation?: WasmOperationCancellation
): Pick<AbortSignal, 'throwIfAborted'> | undefined {
  if (!cancellation || 'aborted' in cancellation) return cancellation;
  return {
    throwIfAborted() {
      if (cancellation.length > 0 && Atomics.load(cancellation, 0) !== 0) {
        const error = new Error('Database operation cancelled');
        error.name = 'AbortError';
        throw error;
      }
    }
  };
}

interface ExistingViewForIntent {
  storedSql: CellValue | undefined;
  columnListSql: string | undefined;
}

interface GuardedCellHistoryEntry {
  rowId: RecordId;
  newRowId?: RecordId;
  columnName: string;
  newValue?: CellValue;
  operation?: ModificationEntry['operation'];
  priorState: StoredCellState;
  postState: StoredCellState;
}

/**
 * sql.js does not expose a native int64 bind; its current BigInt branch binds
 * decimal text internally. Perform that conversion at our boundary so history
 * replay remains exact without depending on an undocumented binder detail.
 */
function normalizeWasmBindParams(
  params?: readonly CellValue[]
): WasmBindValue[] | undefined {
  return params?.map(value => {
    if (typeof value !== 'bigint') return value;
    const numericValue = Number(value);
    return Number.isSafeInteger(numericValue) ? numericValue : value.toString();
  });
}

/** Statements withHistoryStatements keeps for one call (prepareHistoryStatement). */
const MAX_HISTORY_STATEMENTS = 32;

/**
 * A bigint past int32 reaches sql.js as a double when safe (see
 * normalizeWasmBindParams) and as decimal text when not; either way a column
 * without INTEGER affinity would keep it as REAL or TEXT, so cast it back.
 */
function wasmBindPlaceholder(value: CellValue): string {
  return typeof value === 'bigint' && (value < -2147483648n || value > 2147483647n)
    ? 'CAST(? AS INTEGER)'
    : '?';
}

// Every write this engine records in undo history says OR ABORT. That
// overrides a schema ON CONFLICT clause: REPLACE would delete conflicting rows
// history never saw, IGNORE would skip a write history claims, and ROLLBACK
// would end the enclosing transaction.
function buildWasmInsert(
  table: string,
  data: Record<string, CellValue>
): { columns: string[]; sql: string; params: CellValue[] } {
  const columns = Object.keys(data);
  if (columns.length === 0) {
    return { columns, sql: `INSERT OR ABORT INTO ${escapeMainIdentifier(table)} DEFAULT VALUES`, params: [] };
  }
  const params = columns.map(col => data[col]);
  return {
    columns,
    sql: `INSERT OR ABORT INTO ${escapeMainIdentifier(table)} (${columns.map(escapeIdentifier).join(', ')}) ` +
      `VALUES (${params.map(wasmBindPlaceholder).join(', ')})`,
    params
  };
}

// ============================================================================
// Database Engine Implementation
// ============================================================================

/**
 * Default query timeout in milliseconds (30 seconds).
 */
const DEFAULT_QUERY_TIMEOUT_MS = 30000;
/** One limit over several calls: each stops once `at` passes, reporting timeoutMs. */
interface SharedDeadline { timeoutMs: number; at: number }
type ColumnDropPragma = 'foreign_keys' | 'legacy_alter_table' | 'ignore_check_constraints';
// Edit statements the engine steps itself, outside executeQuery, get at least
// the limit native gives each write statement: a short queryTimeout must not
// cut a write short, which rolls back the caller's whole transaction. A longer
// queryTimeout raises it, as it does on native.
const EDIT_STATEMENT_MIN_TIMEOUT_MS = DEFAULT_QUERY_TIMEOUT_MS;
const PROGRESS_HANDLER_INTERVAL = 1000;
// Generated history statements run synchronously in chunks of this many rows,
// each chunk under one handler registration (see mapInDeadlineChunks).
const HISTORY_DEADLINE_CHUNK_ROWS = 256;

interface WasmCellReadSessionState {
  sessionId: string;
  target: CellReadTarget;
  sqlTarget: CellReadSqlTarget;
  metadata: CellMetadata;
  savepointName: string;
  absoluteExpiresAt: number;
  expiresAt: number;
  idleTimer: ReturnType<typeof setTimeout>;
  absoluteTimer: ReturnType<typeof setTimeout>;
}

interface WasmQueryReadSessionState {
  sessionId: string;
  statement: WasmPreparedStatement;
}

const MAX_QUERY_READ_ROWS = 128;

/**
 * The bytes of a view preview's response that the host's guard
 * (measureWebviewTransportPayload) refuses: a BLOB longer than
 * MAX_WEBVIEW_BINARY_VALUE_BYTES, or more than
 * MAX_WEBVIEW_AGGREGATE_PAYLOAD_BYTES in all. A preview counts its column
 * names, TEXT values (their UTF-8 bytes, all of which sql.js decodes) and
 * BLOBs as SQLite holds them, before sql.js copies them, and keeps the
 * guard's error once they pass either limit. The guard counts at least as
 * much for the same response: a BLOB as Base64, a TEXT as its JSON text,
 * which keeps every byte (TextDecoder turns a byte it cannot decode into a
 * three-byte U+FFFD) except a leading byte-order mark, and a separator for
 * each array item, which makes up for that mark. So a preview refused here
 * is one the guard would refuse.
 */
class PreviewResponseBudget {
  /** The guard's error for this response, once it has passed a limit. */
  refusal: WebviewPayloadLimitError | undefined;
  /**
   * Whether the value that passed a limit is more than one response carries
   * by itself: a TEXT past the aggregate limit or a BLOB past the binary
   * value limit. Such a value is not read; the guard refuses the response at
   * or before it whatever it holds.
   */
  withheld = false;
  private bytes = 0;

  addBlob(bytes: number): void {
    if (bytes > MAX_WEBVIEW_BINARY_VALUE_BYTES) this.refuse('binary-value', bytes, MAX_WEBVIEW_BINARY_VALUE_BYTES);
    else this.add(bytes);
  }

  add(bytes: number): void {
    this.bytes += bytes;
    if (this.bytes > MAX_WEBVIEW_AGGREGATE_PAYLOAD_BYTES) {
      this.refuse('aggregate-payload', this.bytes, MAX_WEBVIEW_AGGREGATE_PAYLOAD_BYTES);
    }
  }

  private refuse(kind: 'binary-value' | 'aggregate-payload', actualBytes: number, limitBytes: number): void {
    this.refusal ??= new WebviewPayloadLimitError({
      surface: WEBVIEW_TRANSPORT_SURFACES.hostResponse,
      kind,
      actualBytes,
      limitBytes
    });
  }

  /**
   * A statement's column names, read as sql.js reads them: up to their NUL.
   * Returns the column count, or undefined when the build lacks the heap
   * export or the statement accessor.
   */
  addColumnNames(heap: WasmPackHeap | undefined, statement: number | undefined): number | undefined {
    if (!heap || typeof statement !== 'number') return undefined;
    const count = heap.module._sqlite3_column_count(statement);
    for (let column = 0; column < count && !this.refusal; column++) {
      const name = heap.module._sqlite3_column_name(statement, column) >>> 0;
      if (name !== 0) this.add(Math.max(0, heap.module.HEAPU8.indexOf(0, name) - name));
    }
    return count;
  }

  /**
   * The stepped row's first `columns` values, before sql.js copies them, up
   * to the one that passes a limit. Returns how many of them may be read: the
   * values counted, less the one that passed the limit when it is withheld.
   * Undefined when the build lacks the heap export or the statement accessor.
   */
  addStepValues(heap: WasmPackHeap | undefined, statement: number | undefined, columns: number): number | undefined {
    if (!heap || typeof statement !== 'number') return undefined;
    let column = 0;
    for (; column < columns && !this.refusal; column++) {
      // Only TEXT and BLOB are asked for their bytes: sqlite3_column_bytes
      // would turn a number into text in place.
      const type = heap.module._sqlite3_column_type(statement, column);
      if (type !== 3 && type !== 4) continue;
      const bytes = heap.module._sqlite3_column_bytes(statement, column);
      if (type === 3) this.add(bytes);
      else this.addBlob(bytes);
      if (this.refusal) {
        this.withheld = bytes > (type === 3 ? MAX_WEBVIEW_AGGREGATE_PAYLOAD_BYTES : MAX_WEBVIEW_BINARY_VALUE_BYTES);
      }
    }
    return this.withheld ? column - 1 : column;
  }

  /** Without the heap export: names or values sql.js has copied. */
  addCopied(values: ArrayLike<unknown>, columns: number): void {
    for (let column = 0; column < columns && !this.refusal; column++) {
      const value = values[column];
      if (typeof value === 'string') this.add(value.length);
      else if (value instanceof Uint8Array) this.addBlob(value.byteLength);
    }
  }
}

const previewTextDecoder = new TextDecoder();

/**
 * The stepped row as sql.js's get(null, { useBigInt: true }) reads it, for its
 * first `count` of `columns` values and their REAL texts, and NULL for the
 * rest.
 */
function readRowThrough(heap: WasmPackHeap, statement: number, columns: number, count: number): Array<CellValue | bigint> {
  const module = heap.module;
  const row: Array<CellValue | bigint> = [];
  for (let column = 0, total = module._sqlite3_data_count(statement); column < total; column++) {
    // The REAL text of value i is column columns + i (buildExactNumericTextQuery).
    const type = column % columns < count ? module._sqlite3_column_type(statement, column) : 5;
    let value: CellValue | bigint = null;
    if (type === 2) {
      value = module._sqlite3_column_double(statement, column);
    } else if (type === 4) {
      const bytes = module._sqlite3_column_bytes(statement, column);
      const blob = module._sqlite3_column_blob(statement, column);
      value = module.HEAPU8.slice(blob, blob + bytes);
    } else if (type === 1 || type === 3) {
      const text = module._sqlite3_column_text(statement, column);
      const bytes = module._sqlite3_column_bytes(statement, column);
      value = text ? previewTextDecoder.decode(module.HEAPU8.subarray(text, text + bytes)) : '';
      if (type === 1) value = BigInt(value);
    }
    row.push(value);
  }
  return row;
}

/**
 * Whether `data` alone passes the host's response limits. The guard counts
 * the reply around it too, so it then refuses within `data`.
 */
function passesResponseLimit(data: object): boolean {
  try {
    assertWebviewTransportPayload(data, { surface: WEBVIEW_TRANSPORT_SURFACES.hostResponse });
    return false;
  } catch (error) {
    if (error instanceof WebviewPayloadLimitError) return true;
    throw error;
  }
}

/**
 * State a page-on-demand (openPaged) open hands the engine. Presence of
 * this object is what marks the engine as paged: counts consult the shared
 * paged count policy, serialization is allowed only for writable overlays,
 * and shutdown releases the host read resources after the WASM instance
 * closes.
 */
export interface WasmEnginePagedState {
  /** True only when the fork supplied a copy-on-write overlay. */
  writable: boolean;
  /** Size of the snapshot; upper-bounds any table scan within it. */
  fileSizeBytes: number;
  /** Resolved exact-count gate (resolvePagedExactCountMaxFileBytes). */
  exactCountMaxFileBytes: number;
  /** Identity of the frozen base originally opened by the worker. */
  baseIdentity: PagedFileIdentity;
  /** Persistent host-read failure, used to replace SQLite's generic I/O error. */
  getReadError?: () => Error | undefined;
  /** Revalidate the frozen base even when every export read hits the host cache. */
  assertBaseUnchanged?: () => void;
  /** Permit atomic replacement without discarding a retryable writable overlay. */
  releaseBaseHandle?: () => void;
  /** Release host read resources; called once from shutdown(). */
  dispose?: () => void;
}

export class WasmDatabaseEngine implements DatabaseOperations {
  // Replaced only by releaseGrownHeap, between operations.
  private instance: WasmDatabaseInstance;
  private readonly queryTimeout: number;
  /** The limit of each edit statement the engine steps itself: max(30 s, queryTimeout). */
  private editStatementTimeoutMs: number;
  private readonly readOnlyMode: boolean;
  private readonly logger: WasmEngineLogHandler;
  /** Whether SQLite's json_patch() function is available (JSON1 extension). */
  private readonly hasJsonPatch: boolean;
  /** Whether the runtime registered its grid cell helpers on this connection. */
  private readonly hasCellHelpers: boolean;
  private cellHelperEncodingLogged = false;
  /**
   * Transport for grid pages that take 'checked' transport: 'wrapped' reads
   * one sqlite_explorer_cell_pack() BLOB per 100 values through the same
   * co-routine; 'off' keeps the four per-cell helpers; 'direct' puts the pack
   * calls in the base SELECT when its plan has no sorter, else wraps. Direct
   * decides from EXPLAIN QUERY PLAN wording, which SQLite may change, so it
   * stays opt-in.
   */
  gridRowPackTransport: 'off' | 'wrapped' | 'direct' = 'wrapped';
  /** Whether this module's runtime can serve packed pages (probeCellPack). */
  private readonly hasCellPack: boolean;
  /** Whether the runtime registered sqlite_explorer_like_any for global filters. */
  private readonly hasLikeAny: boolean;
  /**
   * Statements prepared once per batched row-history call (withHistoryStatements).
   * Its rows run the same few generated statements, and preparing each one
   * per row was most of an import's time. Rows build their SQL afresh, and a
   * Map would hash every new text; comparing it with === to the few cached
   * texts costs about a tenth of that.
   */
  private historyStatements: Array<{ sql: string; statement: WasmPreparedStatement }> | undefined;
  private readonly cellReadSessionIdleTimeoutMs: number;
  private readonly cellReadSessionAbsoluteTimeoutMs: number;
  private cellReadSession: WasmCellReadSessionState | undefined;
  private readonly closedCellReadSessionIds = new Set<string>();
  private queryReadSession: WasmQueryReadSessionState | undefined;
  private readonly closedQueryReadSessionIds = new Set<string>();
  private instanceClosed = false;
  /** Set only for page-on-demand opens; undefined for buffer opens. */
  private readonly pagedState: WasmEnginePagedState | undefined;
  private pagedOverlayMemoryWarningEmitted = false;
  private pagedAtomicRewriteWarningEmitted = false;
  readonly engineKind = Promise.resolve('wasm' as const);

  constructor(
    instance: WasmDatabaseInstance,
    timeoutMs: number = DEFAULT_QUERY_TIMEOUT_MS,
    readOnlyMode: boolean = false,
    logger?: WasmEngineLogHandler,
    cellReadOptions: {
      idleTimeoutMs?: number;
      absoluteTimeoutMs?: number;
    } = {},
    pagedState?: WasmEnginePagedState,
    private readonly memorySource?: DatabaseFileGeneration,
    // The folder memorySource was read in, held so that its checks follow it where it moves.
    private readonly memorySourceFolder?: HeldFolder
  ) {
    this.instance = instance;
    this.pagedState = pagedState;
    this.queryTimeout = timeoutMs;
    this.editStatementTimeoutMs = Math.max(EDIT_STATEMENT_MIN_TIMEOUT_MS, timeoutMs);
    this.readOnlyMode = readOnlyMode;
    this.logger = logger ?? ((level, ...args) => console[level](...args));
    this.cellReadSessionIdleTimeoutMs = normalizeCellReadTimeout(
      cellReadOptions.idleTimeoutMs,
      DEFAULT_CELL_READ_SESSION_IDLE_TIMEOUT_MS
    );
    this.cellReadSessionAbsoluteTimeoutMs = Math.max(
      this.cellReadSessionIdleTimeoutMs,
      normalizeCellReadTimeout(
        cellReadOptions.absoluteTimeoutMs,
        DEFAULT_CELL_READ_SESSION_ABSOLUTE_TIMEOUT_MS
      )
    );

    defineStatistics(instance);

    if (this.readOnlyMode) {
      // Public mutation methods fail early with operation-specific messages,
      // while SQLite itself blocks any overlooked or newly added write path.
      instance.exec('PRAGMA query_only = ON');
    }

    // Probe for json_patch() availability at construction time.
    // json_patch() is part of the JSON1 extension, which is included in most
    // sql.js WASM builds but not guaranteed in all environments.
    try {
      instance.exec("SELECT json_patch('{}', '{}')");
      this.hasJsonPatch = true;
    } catch {
      this.hasJsonPatch = false;
    }

    // The bundled runtime registers these with the query-plan reader. Grid
    // pages still work without them, through slower SQL.
    try {
      instance.exec('SELECT sqlite_explorer_cell_preview(NULL, 0, 0)');
      this.hasCellHelpers = true;
    } catch (error) {
      this.hasCellHelpers = false;
      this.logger('warn', 'Grid cell helpers are unavailable; table pages and query results use SQL containment:', error);
    }
    this.hasCellPack = this.hasCellHelpers && this.probeCellPack();
    this.hasLikeAny = this.hasCellHelpers && this.probeLikeAny();
  }

  private probeLikeAny(): boolean {
    try {
      this.instance.exec("SELECT sqlite_explorer_like_any('a', 'A')");
      return true;
    } catch (error) {
      this.logger('warn', "The runtime's filter function is unavailable; filters use one LIKE per column:", error);
      return false;
    }
  }

  /** Runtime functions a table page or count may call: only a global filter uses one. */
  private queryRuntimeFunctions(globalFilter: string | undefined): EngineQueryOptions {
    return {
      likeAny: this.hasLikeAny && getActiveFilterValue(globalFilter) !== undefined && this.cellHelpersApply()
    };
  }

  /**
   * Packed pages need the runtime's heap export, its statement accessor and
   * sqlite_explorer_cell_pack. Without any of them pages keep the helpers.
   */
  private probeCellPack(): boolean {
    const heap = this.packHeap();
    let reason = 'the sql.js build does not export its heap';
    if (heap) {
      const sql = 'SELECT sqlite_explorer_cell_pack(1, 1, 2)';
      let probe: WasmPreparedStatement | undefined;
      try {
        probe = this.instance.prepare(sql);
        const pointer = probe.sqliteExplorerPointer?.();
        if (typeof pointer !== 'number') reason = 'the sql.js build has no statement pointer accessor';
        else if (heap.module.UTF8ToString(heap.module._sqlite3_sql(pointer)) !== sql) reason = 'the statement pointer accessor names another statement';
        else if (!probe.step() || heap.module._sqlite3_column_type(pointer, 0) !== 4) reason = 'sqlite_explorer_cell_pack did not return a BLOB';
        else return true;
      } catch (error) {
        reason = `sqlite_explorer_cell_pack failed: ${error instanceof Error ? error.message : String(error)}`;
      } finally {
        probe?.free();
      }
    }
    this.logger('warn', `Packed grid pages are unavailable (${reason}); table pages use the cell helpers`);
    return false;
  }

  /**
   * Looked up per use, so the engine holds no reference to the module and
   * its heap view.
   */
  private packHeap(): WasmPackHeap | undefined {
    return wasmPackHeaps.get((this.instance as object).constructor);
  }

  /**
   * Attempt a ROLLBACK and log failures instead of throwing.
   * Used in catch blocks where the original error should propagate,
   * not a secondary rollback failure.
   */
  private async safeRollback(context: string): Promise<void> {
    try {
      await outsideEditCall(() => this.executeQuery('ROLLBACK'));
    } catch (rollbackErr) {
      this.logger('warn', `Failed to rollback (${context}):`, rollbackErr);
    }
  }

  /**
   * Build a quoted SAVEPOINT name that is unique enough for nested engine work.
   */
  private createSavepointName(prefix: string): string {
    return escapeIdentifier(`${prefix}_${crypto.randomUUID().replace(/-/g, '')}`);
  }

  /**
   * Roll back and release a SAVEPOINT without masking the original failure.
   */
  private async safeRollbackSavepoint(savepointName: string, context: string): Promise<void> {
    try {
      await outsideEditCall(async () => {
        await this.executeQuery(`ROLLBACK TO ${savepointName}`);
        await this.executeQuery(`RELEASE ${savepointName}`);
      });
    } catch (rollbackErr) {
      this.logger('warn', `Failed to rollback savepoint (${context}):`, rollbackErr);
    }
  }

  /** Prepare only when SQLite proves the statement consumed our generated suffix. */
  private prepareSingleStatement(sql: string): WasmPreparedStatement {
    this.restorePendingExportPragmas();
    const boundary = `/*sqlite_explorer_boundary_${crypto.randomUUID().replace(/-/g, '')}*/`;
    const statement = this.instance.prepare(`${sql}\n${boundary}`);
    if (!statement.getSQL().trimEnd().endsWith(boundary)) {
      statement.free();
      throw new Error('Exactly one SQL statement is required');
    }
    return statement;
  }

  /** Execute exactly the checked prepared statement, never a trailing statement. */
  private runSingleStatement(sql: string): void {
    // Validate with the boundary comment, then execute the original SQL so a
    // CREATE statement does not persist our private marker in sqlite_schema.
    this.compileSingleStatement(sql);
    const statement = this.instance.prepare(sql);
    try {
      statement.run();
    } finally {
      statement.free();
    }
  }

  /** Compile a statement through SQLite without retaining or executing it. */
  private compileSingleStatement(sql: string): void {
    const statement = this.prepareSingleStatement(sql);
    statement.free();
  }

  /** For tests (the desktop integration API): the limit of an edit statement. */
  setEditStatementLimitForTests(limitMs: number): void {
    this.editStatementTimeoutMs = limitMs;
  }

  /**
   * Runs one call of an edit the user runs again without a time limit: every
   * statement it steps has none, and stops when `cancellation` is set. Only an
   * engine in a worker thread can be given one, because a Cancel cannot reach
   * an engine that steps a statement in the thread that would deliver it.
   */
  async withEditLimitLifted<T>(cancellation: Int32Array, operation: () => T | PromiseLike<T>): Promise<T> {
    if (!editCallScope) throw new Error('An edit cannot be run without its time limit here');
    return editCallScope.run({ cancellation }, async () => operation());
  }

  /**
   * Runs one call of an edit the extension host waits for until `at`
   * (Date.now()), `afterMs` after it sent it: no statement of the call steps
   * past that moment, so the call rolls back rather than commit after the host
   * has stopped waiting for it.
   */
  async withinHostWait<T>(at: number, afterMs: number, operation: () => T | PromiseLike<T>): Promise<T> {
    if (!editCallScope) return operation();
    return editCallScope.run({ until: { at, afterMs } }, async () => operation());
  }

  /**
   * Run synchronous SQLite work with a real VM deadline and optional cooperative
   * cancellation. The handler is connection-global, so every registration is
   * paired with an unconditional clear before another engine operation can run.
   */
  private executeWithProgressHandler<T>(
    operation: (restartDeadline: () => void, checkDeadline: () => void) => T,
    cancellation?: WasmQueryCancellation,
    limit: number | SharedDeadline = this.queryTimeout
  ): T {
    const call = editCallScope?.getStore();
    const lifted = call?.cancellation;
    // A statement of an edit run without a time limit has none, whatever
    // limit its caller gives; the user's Cancel stops it instead.
    if (lifted) limit = NO_EDIT_LIMIT_MS;
    const timeoutMs = typeof limit === 'number' ? limit : limit.timeoutMs;
    // A statement of an edit's call stops when the host stops waiting for the
    // call, whatever its own limit, and says so with the call's limit.
    const until = call?.until;
    const within = (at: number): number => (until && until.at < at ? until.at : at);
    const timedOut = (): Error => new Error(`Query execution timed out after ${until && deadline === until.at ? until.afterMs : timeoutMs}ms`);
    const isCancelled = (): boolean => {
      if (lifted && Atomics.load(lifted, 0) !== 0) return true;
      if (!cancellation) return false;
      if ('aborted' in cancellation) return cancellation.aborted;
      return cancellation.length > 0 && Atomics.load(cancellation, 0) !== 0;
    };
    const throwCancellation = (): never => {
      if (cancellation && 'aborted' in cancellation) {
        cancellation.throwIfAborted();
      }
      const error = new Error('Query execution cancelled');
      error.name = 'AbortError';
      throw error;
    };

    if (isCancelled()) throwCancellation();

    let deadline = within(typeof limit === 'number' ? Date.now() + timeoutMs : limit.at);
    if (Date.now() >= deadline) throw timedOut();
    let termination: 'timeout' | 'cancelled' | undefined;
    this.instance.progress_handler(PROGRESS_HANDLER_INTERVAL, () => {
      if (isCancelled()) {
        termination = 'cancelled';
        return true;
      }
      if (Date.now() >= deadline) {
        termination = 'timeout';
        return true;
      }
      return false;
    });

    // SQLite's handler runs every PROGRESS_HANDLER_INTERVAL steps of one
    // statement; a loop of short statements checks the clock between them.
    const checkDeadline = (): void => {
      if (isCancelled()) termination = 'cancelled';
      else if (Date.now() >= deadline) termination = 'timeout';
      if (termination) throw new Error('Query execution stopped');
    };
    try {
      return operation(() => { if (typeof limit === 'number') deadline = within(Date.now() + timeoutMs); }, checkDeadline);
    } catch (error) {
      const pagedReadError = this.pagedState?.getReadError?.();
      if (pagedReadError) throw pagedReadError;
      if (termination === 'timeout') throw timedOut();
      if (termination === 'cancelled' || isCancelled()) throwCancellation();
      throw error;
    } finally {
      this.instance.progress_handler(null);
    }
  }

  /**
   * Run a strictly synchronous read while SQLite refuses every write on this
   * connection. Callers put the deadline handler inside `read`, so the flag
   * is restored after a timeout
   * or cancellation has been handled. Holds nest: only the outermost one
   * changes the flag.
   */
  private withWritesRefused<T>(read: () => T, apply = true): T {
    if (!apply) return read();
    this.restorePendingExportPragmas();
    const queryOnly = Number(this.instance.exec('PRAGMA query_only')[0]?.values[0]?.[0]) === 1;
    if (!queryOnly) this.instance.exec('PRAGMA query_only = ON');
    try {
      return read();
    } finally {
      if (!queryOnly) this.instance.exec('PRAGMA query_only = OFF');
    }
  }

  /**
   * Read a generated preview SELECT under the configured VM deadline. Its
   * names and values are counted before they are copied out of SQLite
   * (PreviewResponseBudget).
   */
  private executeSingleQuery(
    sql: string,
    cancellation: WasmQueryCancellation | undefined,
    rowLimit: number
  ): QueryResultSet {
    return this.withWritesRefused(() => this.executeWithProgressHandler(() => {
      const heap = this.packHeap();
      const budget = new PreviewResponseBudget();
      const sourceStatement = this.prepareSingleStatement(sql);
      let headers: string[];
      let columnCount: number;
      try {
        const countedColumns = budget.addColumnNames(heap, sourceStatement.sqliteExplorerPointer?.());
        headers = budget.refusal ? [] : sourceStatement.getColumnNames();
        if (countedColumns === undefined) budget.addCopied(headers, headers.length);
        columnCount = countedColumns ?? headers.length;
      } finally {
        sourceStatement.free();
      }
      const transportQuery = buildExactNumericTextQuery(sql, columnCount);
      const statement = this.prepareSingleStatement(transportQuery.sql);
      const pointer = statement.sqliteExplorerPointer?.();
      const sourceRows: Array<Array<CellValue | bigint>> = [];
      let steppedRows = 0;
      // The row that passed the response limit and how many of its values
      // were read.
      let readThrough: [row: number, values: number] | undefined;
      try {
        while (statement.step()) {
          // `sql` ends in LIMIT rowLimit.
          if (++steppedRows > rowLimit) {
            throw new Error(`The view preview returned more than its ${rowLimit} rows`);
          }
          // Rows after the one that passes the response limit are stepped but
          // not copied, so an error in a later row is still the one reported.
          // That row is copied through the value that passes it (see below),
          // or up to it when that value is withheld.
          if (budget.refusal) continue;
          const countedColumns = budget.addStepValues(heap, pointer, columnCount);
          if (budget.refusal && countedColumns !== undefined) readThrough = [sourceRows.length, countedColumns];
          const row = readThrough
            ? readRowThrough(heap!, pointer!, columnCount, readThrough[1])
            : statement.get(null, { useBigInt: true });
          if (!row) {
            throw new Error('SQLite returned no row after a successful statement step');
          }
          if (countedColumns === undefined) budget.addCopied(row, columnCount);
          sourceRows.push(row);
        }
        const { rows, exactIntegerTexts } = normalizeIntegerRowsForTransport(
          sourceRows,
          transportQuery.valueColumnCount
        );
        if (budget.refusal) {
          // When the names and values read pass the host's response limit by
          // themselves, the host's guard, which measures every preview it
          // sends (WebviewMessageHandler), refuses this response within them,
          // where it is the whole preview's response, with the error it gave
          // the whole preview. The values not read stand as NULLs after them
          // and are left out of the check. Otherwise the preview's own refusal
          // is thrown.
          const read = readThrough
            ? [...rows.slice(0, readThrough[0]), rows[readThrough[0]].slice(0, readThrough[1])]
            : rows;
          if (!passesResponseLimit({ headers, rows: read })) throw budget.refusal;
          for (let index = rows.length; index < steppedRows; index++) rows.push(new Array(columnCount).fill(null));
        }
        return { headers, rows, columns: headers, values: rows, exactIntegerTexts };
      } finally {
        statement.free();
      }
    }, cancellation));
  }

  /**
   * Execute a SQL query and return structured results.
   *
   * Returns results in sql.js compatible format for webview compatibility.
   * The webview expects { columns, values } format from the original sql.js.
   * Implements query timeout to prevent runaway queries.
   *
   * @param sql - SQL statement to execute
   * @param params - Optional bound parameters
   * @returns Array of result sets in sql.js format
   */
  async executeReadQuery(sql: string, params: CellValue[] = [], explain = false, cancellation?: WasmQueryCancellation): Promise<QueryResultSet> {
    this.assertNoActiveReadSession();
    const prepared = prepareReadQuery(sql, params);
    if (params.length !== prepared.parameterCount) throw new Error(`Expected ${prepared.parameterCount} positional parameters.`);
    if (explain) {
      return this.executeWithProgressHandler(() => {
        const request = queryPlanRequest(prepared.sourceSql, prepared.params);
        return decodeQueryPlan(this.queryRaw(request.sql, request.params).rows[0]?.[0]);
      }, cancellation);
    }
    const metadataView = `query_columns_${crypto.randomUUID().replace(/-/g, '')}`;
    let createdMetadataView = false;
    const queryOnly = Number(this.queryRaw('PRAGMA query_only').rows[0]?.[0]) === 1;
    let headers: string[];
    try {
      // query_only also blocks TEMP DDL. Lift it only for this synchronous,
      // host-generated metadata view, then restore it before executing the
      // user's SELECT. No await or user-query step occurs in this interval.
      if (queryOnly) this.runSingleStatement('PRAGMA query_only = OFF');
      headers = this.executeWithProgressHandler(() => {
      // Bound schema-derived names before get() extracts strings into JS.
      // getColumnNames() alone cannot enforce a pre-allocation label limit.
      this.runSingleStatement(`CREATE TEMP VIEW "${metadataView}" AS ${prepared.metadataSql}`);
      createdMetadataView = true;
      const names = this.queryRaw(
        "SELECT substr(name, 1, 4097) FROM pragma.pragma_table_info(?, 'temp') ORDER BY cid LIMIT ?",
        [metadataView, SQL_MAX_COLUMNS + 1]
      ).rows.map(row => String(row[0]));
      if (!names.length || names.length > SQL_MAX_COLUMNS) throw new Error('Queries support 1 to 128 result columns.');
      if (names.some(header => header.length > 4096)) throw new Error('Result column labels must be at most 4096 characters.');
      return names;
      }, cancellation);
    } finally {
      // Remove an expired deadline before cleanup, including on compiler errors.
      try { if (createdMetadataView) this.runSingleStatement(`DROP VIEW temp."${metadataView}"`); }
      finally {
        if (queryOnly) {
          try { this.runSingleStatement('PRAGMA query_only = ON'); }
          catch (error) { this.shutdown(); throw error; }
        }
      }
    }
    // query_only makes SQLite refuse every write, including nested
    // statements. Hold it only while the user's statement steps, and restore
    // it outside the deadline so a timeout or cancellation cannot skip it.
    if (!queryOnly) this.runSingleStatement('PRAGMA query_only = ON');
    try {
      return this.executeWithProgressHandler(() => {
        const transport = buildReadTransport(prepared.sql, headers.length, this.cellHelpersApply());
        const statement = this.prepareSingleStatement(transport.sql);
        try {
          statement.bind(normalizeWasmBindParams(prepared.params));
          const rows: Array<Array<CellValue | bigint>> = [];
          while (rows.length <= SQL_RESULT_ROWS && statement.step()) rows.push(statement.get(null, { useBigInt: true })!);
          return decodeReadTransport(headers, rows, transport);
        } finally { statement.free(); }
      }, cancellation);
    } finally {
      if (!queryOnly) this.runSingleStatement('PRAGMA query_only = OFF');
    }
  }

  async executeQuery(
    sql: string,
    params?: CellValue[],
    cancellation?: WasmQueryCancellation,
    limit?: SharedDeadline
  ): Promise<QueryResultSet[]> {
    this.assertNoActiveReadSession();
    const results: QueryResultSet[] = [];
    const executionState: { currentStmt?: WasmPreparedStatement } = {};

    try {
      return this.withWritesRefused(() => this.executeWithProgressHandler(() => {
        const iterator = this.instance.iterateStatements(sql);
        let isFirstStatement = true;

        for (const stmt of iterator) {
          executionState.currentStmt = stmt;

          // Bind parameters only to the first statement to match exec behavior
          if (isFirstStatement && params && params.length > 0) {
            stmt.bind(normalizeWasmBindParams(params));
          }
          isFirstStatement = false;

          const rows: CellValue[][] = [];

          while (stmt.step()) {
            const row = stmt.get();
            if (row) {
              rows.push(row);
            }
          }

          const columns = stmt.getColumnNames();
          // Only include results that have columns (matching exec behavior)
          if (columns.length > 0) {
            results.push({
              columns,
              values: rows,
              headers: columns,
              rows
            });
          }

          // iterateStatements handles freeing - clear reference
          executionState.currentStmt = undefined;
        }
        return results;
      }, cancellation, limit), isReadStatement(sql));
    } catch (err) {
      // Ensure current statement is freed if iteration was interrupted
      const interruptedStmt = executionState.currentStmt;
      if (interruptedStmt) {
        try {
          interruptedStmt.free();
        } catch (freeErr) {
          this.logger('warn', 'Failed to free statement on error:', freeErr);
        }
      }
      if (cancellation && 'aborted' in cancellation && cancellation.aborted) {
        cancellation.throwIfAborted();
      }
      const errorDetail = err instanceof Error ? err.message : String(err);
      throw new Error(`Query failed: ${errorDetail}`);
    }
  }

  private assertNoActiveReadSession(): void {
    if (this.cellReadSession) {
      throw new Error(
        'A cell read session is active; close it before running another database operation'
      );
    }
    if (this.queryReadSession) {
      throw new Error(
        'A query read session is active; close it before running another database operation'
      );
    }
    this.restorePendingExportPragmas();
  }

  private getCellTextEncoding(): CellTextEncoding {
    const encoding = this.instance.exec('PRAGMA encoding')[0]?.values?.[0]?.[0];
    return normalizeCellTextEncoding(encoding);
  }

  async prepareCellHelpers(): Promise<boolean> {
    return this.cellHelpersApply();
  }

  /**
   * The cell helpers read TEXT as stored, which is UTF-8 only in a UTF-8
   * database. Missing helpers are logged at construction, another encoding
   * once here.
   */
  private cellHelpersApply(textEncoding?: CellTextEncoding): boolean {
    if (!this.hasCellHelpers) return false;
    const encoding = textEncoding ?? this.getCellTextEncoding();
    if (encoding === 'utf-8') return true;
    if (!this.cellHelperEncodingLogged) {
      this.cellHelperEncodingLogged = true;
      this.logger('log', `Grid cell helpers read UTF-8 only; this ${encoding} database's table pages and query results use SQL containment`);
    }
    return false;
  }

  private async resolveCellReadSqlTarget(target: CellReadTarget): Promise<CellReadSqlTarget> {
    validateCellReadTarget(target);
    const identity = await this.resolveTableIdentity(target.table);
    const predicate = buildRecordIdentityPredicate(target.rowId, identity);
    return {
      table: target.table,
      column: target.column,
      predicateSql: predicate.sql,
      predicateParams: predicate.params
    };
  }

  private readCellMetadata(
    target: CellReadTarget,
    sqlTarget: CellReadSqlTarget
  ): CellMetadata {
    const query = buildCellMetadataQuery(sqlTarget);
    const rows = this.withWritesRefused(() => this.executeWithProgressHandler(
      () => this.queryRaw(query.sql, query.params).rows
    ));
    return decodeCellMetadata(rows, this.getCellTextEncoding(), target);
  }

  async getCellMetadata(target: CellReadTarget): Promise<CellMetadata> {
    this.assertNoActiveReadSession();
    const sqlTarget = await this.resolveCellReadSqlTarget(target);
    return this.readCellMetadata(target, sqlTarget);
  }

  async openCellReadSession(target: CellReadTarget): Promise<CellReadSession> {
    this.assertNoActiveReadSession();
    const sqlTarget = await this.resolveCellReadSqlTarget(target);
    const sessionId = crypto.randomUUID();
    const savepointName = this.createSavepointName('sp_cell_read');
    this.instance.exec(`SAVEPOINT ${savepointName}`);

    try {
      // The metadata SELECT is deliberately the first database read inside the
      // bracket. It fixes the snapshot before any chunk can be requested.
      const metadata = this.readCellMetadata(target, sqlTarget);
      const now = Date.now();
      const absoluteExpiresAt = now + this.cellReadSessionAbsoluteTimeoutMs;
      const expiresAt = Math.min(
        now + this.cellReadSessionIdleTimeoutMs,
        absoluteExpiresAt
      );
      const expire = () => this.expireCellReadSession(sessionId);
      const idleTimer = setTimeout(expire, Math.max(1, expiresAt - now));
      const absoluteTimer = setTimeout(
        expire,
        Math.max(1, absoluteExpiresAt - now)
      );
      (idleTimer as unknown as { unref?: () => void }).unref?.();
      (absoluteTimer as unknown as { unref?: () => void }).unref?.();
      this.cellReadSession = {
        sessionId,
        target: { ...target },
        sqlTarget,
        metadata,
        savepointName,
        absoluteExpiresAt,
        expiresAt,
        idleTimer,
        absoluteTimer
      };
      return { sessionId, metadata, expiresAt };
    } catch (error) {
      try {
        this.instance.exec(`ROLLBACK TO ${savepointName}`);
        this.instance.exec(`RELEASE ${savepointName}`);
      } catch (cleanupError) {
        this.closeInstanceAfterCellReadCleanupFailure(
          [error, cleanupError],
          'Cell read session open failed and its savepoint cleanup also failed'
        );
      }
      throw error;
    }
  }

  async readCellChunk(
    sessionId: string,
    byteOffset: number,
    maxBytes: number
  ): Promise<CellReadChunk> {
    validateCellReadWindow(byteOffset, maxBytes);
    const session = this.cellReadSession;
    if (!session || session.sessionId !== sessionId) {
      throw new Error(`Cell read session expired or not found: ${sessionId}`);
    }
    if (Date.now() >= session.expiresAt || Date.now() >= session.absoluteExpiresAt) {
      this.expireCellReadSession(sessionId);
      throw new Error(`Cell read session expired or not found: ${sessionId}`);
    }
    if (byteOffset > session.metadata.byteLength) {
      throw new Error(
        `Cell read byte offset ${byteOffset} exceeds source length ${session.metadata.byteLength}`
      );
    }

    const query = buildCellChunkQuery(session.sqlTarget);
    const rows = this.withWritesRefused(() => this.executeWithProgressHandler(() => this.queryRaw(
      query.sql,
      [byteOffset, maxBytes, ...query.params]
    ).rows));
    if (rows.length !== 1) {
      throw new Error(`Snapshot cell ${session.target.table}.${session.target.column} disappeared`);
    }
    const rawBytes = rows[0][0];
    if (!(rawBytes instanceof Uint8Array)) {
      throw new Error('SQLite returned a non-BLOB cell read window');
    }
    const bytes = rawBytes.slice();
    if (bytes.byteLength > maxBytes) {
      throw new Error('SQLite returned a cell read window larger than requested');
    }
    this.refreshCellReadSession(session);
    return {
      byteOffset,
      bytes,
      done: byteOffset + bytes.byteLength >= session.metadata.byteLength
    };
  }

  async closeCellReadSession(sessionId: string): Promise<void> {
    if (this.closedCellReadSessionIds.has(sessionId)) return;
    const session = this.cellReadSession;
    if (!session || session.sessionId !== sessionId) {
      throw new Error(`Cell read session expired or not found: ${sessionId}`);
    }
    this.releaseCellReadSession(session);
  }

  async openQueryReadSession(sql: string): Promise<QueryReadSession> {
    this.assertNoActiveReadSession();
    const sessionId = crypto.randomUUID();
    const statement = this.prepareSingleStatement(sql);
    this.queryReadSession = { sessionId, statement };
    return { sessionId };
  }

  async readQueryRows(sessionId: string, maxRows: number, maxBytes?: number): Promise<QueryReadChunk> {
    if (!Number.isSafeInteger(maxRows) || maxRows < 1 || maxRows > MAX_QUERY_READ_ROWS) {
      throw new Error(
        `Query read row limit must be an integer between 1 and ${MAX_QUERY_READ_ROWS}`
      );
    }
    if (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes < 1)) {
      throw new Error('Query read byte limit must be a positive integer');
    }
    const session = this.queryReadSession;
    if (!session || session.sessionId !== sessionId) {
      throw new Error(`Query read session not found: ${sessionId}`);
    }

    // Each call is one synchronous span, and a nested statement checks the
    // flag when it starts, so holding it per call covers the whole session.
    return this.withWritesRefused(() => this.executeWithProgressHandler(() => {
      const rows: CellValue[][] = [];
      let bytes = 0;
      let filled = false;
      while (rows.length < maxRows && session.statement.step()) {
        const row = session.statement.get();
        if (!row) {
          throw new Error('SQLite returned no row after a successful statement step');
        }
        rows.push(row);
        if (maxBytes !== undefined) {
          // UTF-16 units for text: the caller bounds what crosses to the
          // host, and that is how a string is held and sent.
          for (const value of row) {
            bytes += typeof value === 'string' ? value.length * 2
              : value instanceof Uint8Array ? value.byteLength : 8;
          }
          if (bytes >= maxBytes) { filled = true; break; }
        }
      }
      // When a batch fills exactly, EOF is learned by the next bounded read;
      // stepping ahead here would consume a row we cannot safely buffer.
      return { rows, done: !filled && rows.length < maxRows };
    }));
  }

  async closeQueryReadSession(sessionId: string): Promise<void> {
    if (this.closedQueryReadSessionIds.has(sessionId)) return;
    const session = this.queryReadSession;
    if (!session || session.sessionId !== sessionId) {
      throw new Error(`Query read session not found: ${sessionId}`);
    }
    this.queryReadSession = undefined;
    try {
      session.statement.free();
    } finally {
      this.closedQueryReadSessionIds.add(sessionId);
    }
  }

  private refreshCellReadSession(session: WasmCellReadSessionState): void {
    clearTimeout(session.idleTimer);
    const now = Date.now();
    session.expiresAt = Math.min(
      now + this.cellReadSessionIdleTimeoutMs,
      session.absoluteExpiresAt
    );
    session.idleTimer = setTimeout(
      () => this.expireCellReadSession(session.sessionId),
      Math.max(1, session.expiresAt - now)
    );
    (session.idleTimer as unknown as { unref?: () => void }).unref?.();
  }

  private expireCellReadSession(sessionId: string): void {
    const session = this.cellReadSession;
    if (!session || session.sessionId !== sessionId) return;
    try {
      this.releaseCellReadSession(session);
    } catch (error) {
      this.logger('error', 'Failed to release expired cell read session:', error);
    }
  }

  /**
   * A failed ROLLBACK/RELEASE leaves the savepoint state unknowable. Closing
   * the sql.js database is the only remaining way to ensure the snapshot
   * cannot stay pinned after the session has been removed from our registry.
   */
  private closeInstanceAfterCellReadCleanupFailure(
    errors: unknown[],
    message: string
  ): never {
    try {
      this.instance.close();
      this.instanceClosed = true;
    } catch (closeError) {
      errors.push(closeError);
    }
    throw new AggregateError(errors, message);
  }

  private releaseCellReadSession(session: WasmCellReadSessionState): void {
    clearTimeout(session.idleTimer);
    clearTimeout(session.absoluteTimer);
    this.cellReadSession = undefined;
    this.closedCellReadSessionIds.add(session.sessionId);
    if (this.closedCellReadSessionIds.size > 64) {
      this.closedCellReadSessionIds.delete(this.closedCellReadSessionIds.values().next().value!);
    }
    try {
      this.instance.exec(`RELEASE ${session.savepointName}`);
    } catch (releaseError) {
      try {
        this.instance.exec(`ROLLBACK TO ${session.savepointName}`);
        this.instance.exec(`RELEASE ${session.savepointName}`);
      } catch (cleanupError) {
        this.closeInstanceAfterCellReadCleanupFailure(
          [releaseError, cleanupError],
          'Failed to release cell read session savepoint'
        );
      }
      throw releaseError;
    }
  }

  /**
   * Serialize the database to binary format.
   * This implements a caller-selected whole-image export; save policy remains
   * with DatabaseDocument and explicit export policy with HostBridge.
   *
   * @param _name - Identifier (unused, for interface compatibility)
   * @returns Database binary content
   */
  async serializeDatabase(signal?: AbortSignal): Promise<Uint8Array> {
    signal?.throwIfAborted();
    const content = this.exportDatabaseImage();
    signal?.throwIfAborted();
    return content;
  }

  /** Why the connection cannot move to another instance now, or undefined. */
  heldState(): string | undefined {
    if (this.instanceClosed || this.pagedState) return 'the database is not held as an image';
    if (this.cellReadSession || this.queryReadSession || this.historyStatements) return 'a read session is open';
    if (this.instance.exec('SELECT 1 FROM temp.sqlite_schema LIMIT 1').length > 0) return 'the connection has TEMP objects';
    if ((this.instance.exec('PRAGMA database_list')[0]?.values.length ?? 0) > 2) return 'another database is attached';
    try {
      this.instance.exec('BEGIN');
    } catch {
      return 'a transaction is open';
    }
    this.instance.exec('ROLLBACK');
    return undefined;
  }

  /** The Database class of the module the connection is on. */
  instanceClass(): unknown {
    return (this.instance as object).constructor;
  }

  /** The size of the current module's heap, where the build exports it. */
  heapBytes(): number | undefined {
    return this.instanceClosed ? undefined : this.packHeap()?.module.HEAPU8.length;
  }

  /**
   * Moves this connection to the instance `openImage` opens from its image,
   * with its connection PRAGMAs, so the old module and its heap can be freed.
   * Called between operations. Returns why it stayed, where it did: a paged
   * open, a read session, TEMP objects and an open transaction are state an
   * image does not carry.
   */
  releaseGrownHeap(openImage: (image: Uint8Array) => WasmDatabaseInstance): string | undefined {
    const held = this.heldState();
    if (held !== undefined) return held;
    const pragmas = WASM_CONNECTION_PRAGMAS.map(pragma => ({
      pragma,
      value: this.instance.exec(`PRAGMA ${pragma}`)[0]?.values[0]?.[0]
    }));
    const next = openImage(this.exportDatabaseImage());
    try {
      defineStatistics(next);
      for (const { pragma, value } of pragmas) {
        if (!(typeof value === 'number' && Number.isSafeInteger(value))
          && !(typeof value === 'string' && /^[a-zA-Z0-9_-]+$/.test(value))) {
          throw new Error(`SQLite returned an invalid PRAGMA ${pragma} value`);
        }
        if (next.exec(`PRAGMA ${pragma}`)[0]?.values[0]?.[0] === value) continue;
        next.exec(`PRAGMA ${pragma} = ${typeof value === 'number' ? value : `'${value}'`}`);
        if (next.exec(`PRAGMA ${pragma}`)[0]?.values[0]?.[0] !== value) {
          throw new Error(`SQLite did not apply PRAGMA ${pragma} on the new instance`);
        }
      }
    } catch (error) {
      next.close();
      throw error;
    }
    const previous = this.instance;
    this.instance = next;
    previous.close();
    return undefined;
  }

  /** Export a buffer/paged-writable database and normalize the fork's save gate. */
  private exportDatabaseImage(): Uint8Array {
    this.restorePendingExportPragmas();
    this.assertSerializable();
    this.pagedState?.assertBaseUnchanged?.();
    // sql.js before 1.16 closed and reopened the connection to export, which
    // reset connection policy such as foreign-key enforcement. Its backup-based
    // export keeps the connection; the check and restore stay so a save can
    // never continue with reset policy. Paged export does not reopen SQLite and
    // must not alter its snapshot.
    const connectionPragmas = this.pagedState ? [] : WASM_CONNECTION_PRAGMAS.map(pragma => {
      const value = this.instance.exec(`PRAGMA ${pragma}`)[0]?.values[0]?.[0];
      if (!(typeof value === 'number' && Number.isSafeInteger(value))
        && !(typeof value === 'string' && /^[a-zA-Z0-9_-]+$/.test(value))) {
        throw new Error(`SQLite returned an invalid PRAGMA ${pragma} value before export`);
      }
      return { pragma, value };
    });
    this.pendingExportPragmas = connectionPragmas;
    let exportError: unknown;
    try {
      const data = this.instance.export();
      // sql.js exports through the backup API and marks the copy as a
      // rollback-journal file. Write a WAL database back in WAL mode, as the
      // close-and-reopen export did, so a save keeps the file's journal mode.
      if (data.length >= 20 && connectionPragmas.some(({ pragma, value }) => pragma === 'journal_mode' && value === 'wal')) {
        data[18] = 2;
        data[19] = 2;
      }
      // A cached base page does not invoke hostIo.read(), so revalidate after
      // export as well before any caller is allowed to persist the image.
      this.pagedState?.assertBaseUnchanged?.();
      return data;
    } catch (error) {
      exportError = error;
      const message = error instanceof Error ? error.message : String(error);
      if (this.pagedState?.writable && /transaction is open/i.test(message)) {
        throw new Error(
          'Cannot save while a database transaction is open; retry after the edit completes.',
          { cause: error }
        );
      }
      throw error;
    } finally {
      try {
        this.restorePendingExportPragmas();
      } catch (error) {
        if (exportError !== undefined) {
          throw new AggregateError([exportError, error], 'Database export failed and connection PRAGMAs could not be restored');
        }
        throw error;
      }
    }
  }

  private pendingExportPragmas: Array<{ pragma: string; value: number | string }> | undefined;

  private restorePendingExportPragmas(): void {
    if (!this.pendingExportPragmas) return;
    try {
      for (const { pragma, value } of this.pendingExportPragmas) {
        const current = this.instance.exec(`PRAGMA ${pragma}`)[0]?.values[0]?.[0];
        if (current !== value) {
          this.instance.exec(`PRAGMA ${pragma} = ${typeof value === 'number' ? value : `'${value}'`}`);
          const restored = this.instance.exec(`PRAGMA ${pragma}`)[0]?.values[0]?.[0];
          if (restored !== value) throw new Error(`SQLite did not restore PRAGMA ${pragma} after export`);
        }
      }
      this.pendingExportPragmas = undefined;
    } catch (error) {
      // Retain the live overlay and its required policy. A transient failure
      // can be retried, but no subsequent SQL may run with reset enforcement.
      throw new Error(
        `Connection PRAGMAs could not be restored; the operation was refused: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error }
      );
    }
  }

  /** Extract and validate the dirty copy-on-write state without reading the base. */
  exportPagedWritableOverlay(): PagedWritableOverlaySnapshot {
    const pagedState = this.pagedState;
    if (!pagedState?.writable) {
      throw new Error(
        'Paged overlay export is available only for writable page-on-demand databases.'
      );
    }
    const exportOverlay = this.instance.exportPagedWritableOverlay;
    if (!exportOverlay) {
      throw new Error(
        'Writable sql.js fork does not expose exportPagedWritableOverlay.'
      );
    }

    pagedState.assertBaseUnchanged?.();
    let rawOverlay: RawPagedWritableOverlay;
    try {
      rawOverlay = exportOverlay.call(this.instance);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/transaction is open/i.test(message)) {
        throw new Error(
          'Cannot save while a database transaction is open; retry after the edit completes.',
          { cause: error }
        );
      }
      throw error;
    }
    // Validate the frozen base before any normalization allocation or transfer.
    pagedState.assertBaseUnchanged?.();

    const snapshot = normalizePagedWritableOverlay(rawOverlay, pagedState.baseIdentity);
    if (
      shouldWarnForPagedOverlayCopy(
        snapshot.dirtyBytes,
        this.pagedOverlayMemoryWarningEmitted
      )
    ) {
      this.pagedOverlayMemoryWarningEmitted = true;
      this.logger(
        'warn',
        'Saving a writable page-on-demand database copied '
        + `${snapshot.dirtyBytes} dirty overlay bytes in worker memory.`
      );
    }
    if (
      shouldWarnForPagedAtomicRewrite(
        snapshot.logicalSize,
        this.pagedAtomicRewriteWarningEmitted
      )
    ) {
      this.pagedAtomicRewriteWarningEmitted = true;
      this.logger(
        'warn',
        'Atomic save rewrites the full '
        + `${snapshot.logicalSize} bytes to an adjacent temporary file; `
        + 'save time, disk I/O, and required free space scale with the database size.'
      );
    }
    // Desktop facade operations are serialized through the host save. Release
    // our read handle now: Windows denies replacement while it is open. The
    // base reader can reacquire it if Save As or a failed save leaves us alive.
    pagedState.releaseBaseHandle?.();
    return snapshot;
  }

  /**
   * Surface a clear, actionable error for whole-database serialization on
   * a paged open instead of the fork's terser stage-0 export() message.
   * Save/Save As are already gated by the document's read-only flag; this
   * covers the remaining desktop surfaces that reach export() directly
   * (the webview's exportDb RPC, future callers).
   */
  private assertSerializable(): void {
    if (this.pagedState && !this.pagedState.writable) {
      throw new Error(
        'Database export is unavailable for a read-only page-on-demand snapshot. '
        + 'Reopen with writable page-on-demand support or use the native desktop '
        + 'backend to edit and save this database.'
      );
    }
  }

  /**
   * Apply a batch of modifications.
   *
   * Hot-exit restore opens the last saved database bytes first, then replays
   * the serialized uncommitted edit entries into that fresh in-memory database.
   * Each entry is applied through the same forward path used by redo so restore
   * and redo cannot drift apart.
   */
  async applyModifications(
    mods: ModificationEntry[],
    signal?: AbortSignal
  ): Promise<void> {
    signal?.throwIfAborted();
    if (mods.length === 0) return;

    const firstPragma = mods.findIndex(mod => mod.modificationType === 'pragma_update');
    if (firstPragma < 0) {
      await this.applyTransactionalModificationRun(mods, signal);
      return;
    }

    // journal_mode cannot change inside a transaction. Preserve history order
    // while keeping each ordinary run atomic; a PRAGMA is verified immediately
    // before replay advances to the next entry.
    let runStart = 0;
    for (let index = firstPragma; index < mods.length; index++) {
      const mod = mods[index];
      if (mod.modificationType !== 'pragma_update') continue;
      await this.applyTransactionalModificationRun(mods.slice(runStart, index), signal);
      signal?.throwIfAborted();
      await this.forwardApply(mod, true);
      signal?.throwIfAborted();
      runStart = index + 1;
    }
    await this.applyTransactionalModificationRun(mods.slice(runStart), signal);
  }

  private async applyTransactionalModificationRun(
    mods: ModificationEntry[],
    signal?: AbortSignal
  ): Promise<void> {
    if (mods.length === 0) return;
    const savepointName = this.createSavepointName('sp_apply_modifications');
    await this.executeQuery(`SAVEPOINT ${savepointName}`);
    try {
      for (const mod of mods) {
        // Check cancellation at the replay boundary so an aborted restore stops
        // before the next modification starts mutating the in-memory database.
        signal?.throwIfAborted();
        await this.forwardApply(mod, true);
        signal?.throwIfAborted();
      }
      signal?.throwIfAborted();
      await this.executeQuery(`RELEASE ${savepointName}`);
    } catch (err) {
      await this.safeRollbackSavepoint(savepointName, 'applyModifications');
      throw err;
    }
  }

  /**
   * Undo a modification.
   */
  async undoModification(mod: ModificationEntry): Promise<void> {
    const { modificationType, targetTable } = mod;
    if (modificationType === 'pragma_update') {
      throw new Error('Persistent PRAGMA changes are forward-only history barriers');
    }
    if (!targetTable) {
      throw new Error(`Cannot undo ${modificationType}: missing target table`);
    }

    switch (modificationType) {
      case 'cell_update':
        await this.undoCellUpdate(targetTable, mod);
        break;

      case 'row_insert':
        await this.undoRowInsert(targetTable, mod);
        break;

      case 'row_delete':
        await this.undoRowDelete(targetTable, mod);
        break;

      case 'column_add':
        await this.undoColumnAdd(targetTable, mod);
        break;

      case 'column_drop':
        await this.undoColumnDrop(targetTable, mod);
        break;

      case 'table_create':
        await this.undoTableCreate(targetTable, mod);
        break;

      case 'view_create':
        if (mod.viewDefAfter) {
          await this.applyViewHistoryState(targetTable, mod.viewDefAfter, null);
        } else {
          throw new Error('Cannot undo view_create: missing view definition');
        }
        break;

      case 'view_edit':
        if (mod.viewDefBefore && mod.viewDefAfter) {
          await this.applyViewHistoryState(targetTable, mod.viewDefAfter, mod.viewDefBefore);
        } else {
          throw new Error('Cannot undo view_edit: missing view definition');
        }
        break;

      case 'view_drop':
        if (mod.viewDefBefore) {
          await this.applyViewHistoryState(targetTable, null, mod.viewDefBefore);
        } else {
          throw new Error('Cannot undo view_drop: missing view definition');
        }
        break;

      default:
        throw new Error(`Cannot undo unsupported modification type: ${String(modificationType)}`);
    }
  }

  private async undoCellUpdate(targetTable: string, mod: ModificationEntry): Promise<void> {
    await this.replayCellHistory(targetTable, mod, 'undo');
  }

  private guardedCellHistoryEntries(mod: ModificationEntry): GuardedCellHistoryEntry[] {
    const entries = mod.affectedCells ?? (
      mod.targetRowId !== undefined && mod.targetColumn
        ? [{
            rowId: mod.targetRowId,
            newRowId: mod.newTargetRowId,
            columnName: mod.targetColumn,
            newValue: mod.newValue,
            operation: mod.operation,
            priorState: mod.priorState,
            postState: mod.postState
          }]
        : []
    );
    if (entries.length === 0) throw new LegacyCellHistoryError();
    return entries.map(entry => {
      assertStoredCellState(entry.priorState);
      assertStoredCellState(entry.postState);
      return { ...entry, priorState: entry.priorState, postState: entry.postState };
    });
  }

  /**
   * Replay one cell-history entry under a single compare-and-swap savepoint.
   * Reads start after SAVEPOINT and every write matches the exact state read,
   * so a second connection cannot land between JSON planning and mutation.
   */
  private async replayCellHistory(
    table: string,
    mod: ModificationEntry,
    direction: 'undo' | 'redo'
  ): Promise<void> {
    if (mod.undoPolicy === 'barrier') {
      throw new Error('Forward-only cell history barriers cannot be replayed');
    }
    const cells = this.guardedCellHistoryEntries(mod);
    const usesPrimaryKey = cells.some(cell => isPrimaryKeyRecordId(cell.rowId));
    if (usesPrimaryKey && !cells.every(cell => isPrimaryKeyRecordId(cell.rowId))) {
      throw new Error('Cannot mix rowid and primary-key row identities');
    }
    const identity = await this.resolveTableIdentity(table);
    if (usesPrimaryKey && identity.kind !== 'primaryKey') {
      throw new Error(`Primary-key identity cannot target rowid table ${table}`);
    }
    if (!usesPrimaryKey && identity.kind !== 'rowid') {
      throw new Error(`Rowid identity cannot target WITHOUT ROWID table ${table}`);
    }

    const grouped = new Map<RecordId, GuardedCellHistoryEntry[]>();
    for (const cell of cells) {
      const row = grouped.get(cell.rowId) ?? [];
      if (row.some(existing => sqliteIdentifiersEqual(existing.columnName, cell.columnName))) {
        throw new Error(`Cell history for ${table} contains the same column more than once`);
      }
      row.push(cell);
      grouped.set(cell.rowId, row);
    }
    const groups = [...grouped.entries()];
    if (
      direction === 'undo'
      && cells.some(cell => cell.newRowId !== undefined && cell.newRowId !== cell.rowId)
    ) {
      groups.reverse();
    }

    const savepointName = this.createSavepointName('sp_replay_cell_history');
    await this.executeQuery(`SAVEPOINT ${savepointName}`);
    try {
      const setsChildKeys = await this.assertUpdateHasNoTargetTableTriggerWrites(
        table,
        cells.map(cell => cell.columnName),
        identity.kind === 'rowid'
      );
      const changesBefore = setsChildKeys ? this.readTotalChanges() : 0;
      const textEncoding = this.getCellTextEncoding();
      // Each row restarts the deadline, as when its UPDATE was its own call.
      this.withHistoryStatements(() => this.mapInDeadlineChunks(groups, ([originalRowId, rowCells]) => {
        const recordedNewRowIds = new Set(
          rowCells.map(cell => cell.newRowId ?? cell.rowId)
        );
        if (recordedNewRowIds.size !== 1) {
          throw new Error(`Cell history for ${table} has inconsistent post-update identities`);
        }
        const recordedNewRowId = rowCells[0].newRowId ?? originalRowId;
        const currentRowId = direction === 'undo' ? recordedNewRowId : originalRowId;
        const targetRowId = direction === 'undo' ? originalRowId : recordedNewRowId;
        const currentPredicate = buildRecordIdentityPredicate(currentRowId, identity);
        const projections = rowCells.map(cell => buildStoredCellStateProjection(cell.columnName));
        const currentResult = this.queryRaw(
          `SELECT ${projections.join(', ')} FROM ${escapeMainIdentifier(table)} ` +
          `WHERE ${currentPredicate.sql} LIMIT 2`,
          currentPredicate.params
        );
        if (currentResult.rows.length !== 1) {
          throw new CellHistoryConflictError(table, rowCells.map(cell => cell.columnName));
        }

        const currentStates = rowCells.map((cell, index) => parseStoredCellState(
          currentResult.rows[0][index * 2],
          currentResult.rows[0][index * 2 + 1],
          `${table}.${cell.columnName}`,
          { textEncoding }
        ));
        const guardStates = [...currentStates];
        const targetStates = rowCells.map((cell, index) => {
          const expected = direction === 'undo' ? cell.postState : cell.priorState;
          const recordedTarget = direction === 'undo' ? cell.priorState : cell.postState;
          const current = currentStates[index];
          if (cell.operation !== 'json_patch') {
            if (!storedCellStatesEqual(current, expected)) {
              if (!storedIntegerOfRecordedReal(expected, current)) {
                throw new CellHistoryConflictError(table, [cell.columnName]);
              }
              // Its guard holds the column to the affinity that makes them one value.
              guardStates[index] = expected;
            }
            return recordedTarget;
          }
          if (current.storageClass !== expected.storageClass || cell.newValue === undefined) {
            throw new CellHistoryConflictError(table, [cell.columnName]);
          }
          const plan = planJsonPatchHistoryReplay(
            current.value,
            cell.newValue,
            cell.priorState.value,
            cell.postState.value,
            direction
          );
          if (plan.kind === 'conflict') {
            throw new CellHistoryConflictError(table, [cell.columnName]);
          }
          return Object.is(plan.value, recordedTarget.value)
            ? recordedTarget
            : parseStoredCellState('text', plan.value, `${table}.${cell.columnName} JSON replay`);
        });

        const writes = targetStates.map(state => buildStoredCellWrite(state, wasmBindPlaceholder));
        const guards = guardStates.map((state, index) => buildStoredCellPredicate(
          rowCells[index].columnName,
          state,
          wasmBindPlaceholder
        ));
        this.runHistoryStatement(
          `UPDATE OR ABORT ${escapeMainIdentifier(table)} SET ` +
          `${rowCells.map((cell, index) => (
            `${escapeIdentifier(cell.columnName)} = ${writes[index].sql}`
          )).join(', ')} WHERE ${currentPredicate.sql} AND ` +
          guards.map(guard => `(${guard.sql})`).join(' AND '),
          [
            ...writes.flatMap(write => write.params),
            ...currentPredicate.params,
            ...guards.flatMap(guard => guard.params)
          ]
        );
        if (this.readChangesCount() !== 1) {
          throw new CellHistoryConflictError(table, rowCells.map(cell => cell.columnName));
        }

        const targetPredicate = buildRecordIdentityPredicate(targetRowId, identity);
        const actualResult = this.queryRaw(
          `SELECT ${projections.join(', ')} FROM ${escapeMainIdentifier(table)} ` +
          `WHERE ${targetPredicate.sql} LIMIT 2`,
          targetPredicate.params
        );
        if (actualResult.rows.length !== 1) {
          throw new CellHistoryConflictError(table, rowCells.map(cell => cell.columnName));
        }
        const exactTarget = targetStates.every((state, index) => storedCellHoldsWrite(
          state,
          parseStoredCellState(
            actualResult.rows[0][index * 2],
            actualResult.rows[0][index * 2 + 1],
            `${table}.${rowCells[index].columnName}`,
            { textEncoding }
          )
        ));
        if (!exactTarget) {
          throw new CellHistoryConflictError(table, rowCells.map(cell => cell.columnName));
        }
      }));
      // Each UPDATE above changed exactly its own row.
      if (setsChildKeys) assertUpdateChangedOnlyItsRows(table, changesBefore, this.readTotalChanges(), groups.length, groups.length);
      await this.executeQuery(`RELEASE ${savepointName}`);
    } catch (error) {
      await this.safeRollbackSavepoint(savepointName, 'replayCellHistory');
      throw error;
    }
  }

  private async undoRowInsert(targetTable: string, mod: ModificationEntry): Promise<void> {
    if (mod.insertedRows?.length) {
      // Reverse insertion order so a child is removed before its imported parent.
      await this.deleteRowHistorySnapshots(targetTable, [...mod.insertedRows].reverse());
      return;
    }
    if (!mod.insertedRow || mod.targetRowId === undefined) {
      throw new LegacyRowHistoryError();
    }
    if (
      typeof mod.insertedRow.rowId !== typeof mod.targetRowId ||
      String(mod.insertedRow.rowId) !== String(mod.targetRowId)
    ) {
      throw new LegacyRowHistoryError();
    }
    await this.deleteRowHistorySnapshots(targetTable, [mod.insertedRow]);
  }

  private async undoRowDelete(targetTable: string, mod: ModificationEntry): Promise<void> {
    const { deletedRows } = mod;
    if (deletedRows && deletedRows.length > 0) {
      await this.restoreRowHistorySnapshots(targetTable, deletedRows);
    } else {
      throw new Error('Cannot undo row_delete: missing deleted row data');
    }
  }

  private async deleteRowHistorySnapshots(
    table: string,
    snapshots: readonly DeletedRow[]
  ): Promise<void> {
    if (snapshots.length === 0) throw new LegacyRowHistoryError();
    const rows = snapshots.map(snapshot => ({ snapshot, states: rowHistoryStates(snapshot) }));
    const identity = await this.resolveTableIdentity(table);
    const savepointName = this.createSavepointName('sp_history_delete_rows');
    await this.executeQuery(`SAVEPOINT ${savepointName}`);
    try {
      // Keys between the rows of one history step are checked when its transaction
      // ends. SQLite turns the setting off then; do not turn it off before, which
      // drops the violations counted so far.
      await this.executeQuery('PRAGMA defer_foreign_keys = ON');
      const actions = await this.assertDeleteHasNoUntrackedPrograms(table);
      const changesBefore = actions ? this.readTotalChanges() : 0;
      this.withHistoryStatements(() => this.mapInDeadlineChunks(rows, ({ snapshot, states }) => {
        const rowIdentity = buildRecordIdentityPredicate(snapshot.rowId, identity);
        const zeroCheck = buildRealZeroCheck(states);
        if (zeroCheck) {
          const current = this.queryRaw(
            `SELECT ${zeroCheck.projection} FROM ${escapeMainIdentifier(table)} WHERE ${rowIdentity.sql} LIMIT 2`,
            rowIdentity.params
          ).rows;
          if (!realZerosMatch(zeroCheck, current.length === 1 ? current[0] : undefined)) {
            throw new RowHistoryConflictError(table);
          }
        }
        const rowState = buildRowHistoryPredicate(snapshot, wasmBindPlaceholder, states);
        this.runHistoryStatement(
          `DELETE FROM ${escapeMainIdentifier(table)} WHERE ` +
          `(${rowIdentity.sql}) AND (${rowState.sql})`,
          [...rowIdentity.params, ...rowState.params]
        );
        if (this.readChangesCount() !== 1) throw new RowHistoryConflictError(table);
      }));
      // Each DELETE above removed exactly its own row.
      if (actions) assertDeleteChangedOnlyItsRows(table, changesBefore, this.readTotalChanges(), rows.length, rows.length);
      await this.executeQuery(`RELEASE ${savepointName}`);
    } catch (error) {
      await this.safeRollbackSavepoint(savepointName, 'deleteRowHistorySnapshots');
      throw error;
    }
  }

  private async restoreRowHistorySnapshots(
    table: string,
    snapshots: readonly DeletedRow[]
  ): Promise<void> {
    if (snapshots.length === 0) throw new LegacyRowHistoryError();
    const identity = await this.resolveTableIdentity(table);
    const prepared = snapshots.map(snapshot => {
      const states = rowHistoryStates(snapshot);
      return { snapshot, states, writes: buildRowHistoryWrites(snapshot, wasmBindPlaceholder, states) };
    });
    const savepointName = this.createSavepointName('sp_history_restore_rows');
    await this.executeQuery(`SAVEPOINT ${savepointName}`);
    try {
      // Keys between the rows of one history step are checked when its transaction
      // ends. SQLite turns the setting off then; do not turn it off before, which
      // drops the violations counted so far.
      await this.executeQuery('PRAGMA defer_foreign_keys = ON');
      const probedShapes = new Set<string>();
      for (const entry of prepared) {
        const columns = entry.states.map(state => state.column);
        const shape = JSON.stringify(columns);
        if (probedShapes.has(shape)) continue;
        probedShapes.add(shape);
        await this.assertInsertHasNoUntrackedPrograms(table, columns);
      }
      const identityChunks = buildRecordIdentityPredicateChunks(
        prepared.map(entry => entry.snapshot.rowId),
        identity
      );
      this.withHistoryStatements(() => this.mapInDeadlineChunks(identityChunks, chunk => {
        const existing = this.queryRaw(
          `SELECT 1 FROM ${escapeMainIdentifier(table)} WHERE ${chunk.sql} LIMIT 1`,
          chunk.params
        );
        if (existing.rows.length !== 0) throw new RowHistoryConflictError(table);
      }));

      this.withHistoryStatements(() => this.mapInDeadlineChunks(prepared, entry => {
        const columns = entry.writes.map(item => item.column);
        const values = entry.writes.map(item => item.write.sql);
        const params = entry.writes.flatMap(item => item.write.params);
        if (
          identity.kind === 'rowid'
          && !columns.some(column => column.toLowerCase() === 'rowid')
        ) {
          columns.unshift('rowid');
          values.unshift(wasmBindPlaceholder(entry.snapshot.rowId));
          params.unshift(entry.snapshot.rowId);
        }
        this.runHistoryStatement(
          `INSERT OR ABORT INTO ${escapeMainIdentifier(table)} ` +
          `(${columns.map(escapeIdentifier).join(', ')}) VALUES (${values.join(', ')})`,
          params
        );
        if (this.readChangesCount() !== 1) throw new RowHistoryConflictError(table);

        const rowIdentity = buildRecordIdentityPredicate(entry.snapshot.rowId, identity);
        const rowState = buildRowHistoryPredicate(entry.snapshot, wasmBindPlaceholder, entry.states);
        const verified = this.queryRaw(
          `SELECT 1 FROM ${escapeMainIdentifier(table)} WHERE ` +
          `(${rowIdentity.sql}) AND (${rowState.sql}) LIMIT 2`,
          [...rowIdentity.params, ...rowState.params]
        );
        if (verified.rows.length !== 1) throw new RowHistoryConflictError(table);
      }));
      await this.executeQuery(`RELEASE ${savepointName}`);
    } catch (error) {
      await this.safeRollbackSavepoint(savepointName, 'restoreRowHistorySnapshots');
      throw error;
    }
  }

  private async undoColumnAdd(targetTable: string, mod: ModificationEntry): Promise<void> {
    const { targetColumn } = mod;
    // Undo add column = drop column
    if (targetColumn) {
      await this.deleteColumns(
        targetTable,
        [targetColumn],
        undefined,
        mod.columnAddSnapshot
      );
    } else {
      throw new Error('Cannot undo column_add: missing column name');
    }
  }

  private readBoundedColumnDropForeignKeyViolations(
    table: string
  ): Array<readonly [string, string | null, string, string]> {
    // Use the PRAGMA statement directly: an untrusted database can create a
    // table named pragma_foreign_key_check and shadow the table-valued form.
    const statement = this.instance.prepare('PRAGMA foreign_key_check');
    const rows: Array<readonly [string, string | null, string, string]> = [];
    let aggregateBytes = 0;
    try {
      while (statement.step()) {
        const row = statement.get(null, { useBigInt: true });
        if (!row) throw new Error(`Invalid foreign-key check result for ${table}`);
        aggregateBytes += columnDropForeignKeyViolationBytes(table, row);
        if (aggregateBytes > COLUMN_DROP_FOREIGN_KEY_VIOLATION_BYTES_LIMIT) {
          throw new Error(
            `Cannot undo column drop on ${table}: foreign-key violations exceed the byte safety bound`
          );
        }
        rows.push(normalizeColumnDropForeignKeyViolation(table, row));
        if (rows.length > COLUMN_DROP_FOREIGN_KEY_VIOLATION_LIMIT) break;
      }
      return rows;
    } finally {
      statement.free();
    }
  }

  private async undoColumnDrop(targetTable: string, mod: ModificationEntry): Promise<void> {
    const { deletedColumns, columnDropSnapshot } = mod;
    // Undo drop column = add column + restore values
    if (!deletedColumns || deletedColumns.length === 0) {
      throw new Error('Cannot undo column_drop: missing deleted column data');
    }
    if (!columnDropSnapshot) {
      await this.undoLegacyColumnDrop(targetTable, deletedColumns);
      return;
    }

    const stagingTable = `__sqlite_explorer_column_restore_${crypto.randomUUID().replace(/-/g, '')}`;
    // Schema text with bytes that are not UTF-8 is restored through text
    // SQLite compiles, then written back as the file had it.
    const storedText = columnDropKeepsStoredText(deletedColumns, columnDropSnapshot)
      ? columnDropStoredTextRestore(
          targetTable,
          deletedColumns,
          columnDropSnapshot,
          (await this.executeQuery(COLUMN_DROP_STORED_TEXT_BLOCK_SQL))[0]?.rows[0]?.[0]
        )
      : undefined;
    const restoreSnapshot = storedText?.snapshot ?? columnDropSnapshot;
    const restoreColumns = storedText?.deletedColumns ?? deletedColumns;
    const plan = buildColumnDropRestorePlan(
      targetTable,
      stagingTable,
      restoreColumns,
      restoreSnapshot
    );
    const readPragma = async (pragma: ColumnDropPragma): Promise<number> => {
      const result = await this.executeQuery(`PRAGMA ${pragma}`);
      const value = Number(result[0]?.rows[0]?.[0]);
      if (value !== 0 && value !== 1) {
        throw new Error(`SQLite returned an invalid ${pragma} value`);
      }
      return value;
    };
    const setPragma = async (
      pragma: ColumnDropPragma,
      value: number
    ): Promise<void> => {
      await this.executeQuery(`PRAGMA ${pragma} = ${value ? 'ON' : 'OFF'}`);
      if (await readPragma(pragma) !== value) {
        throw new Error(`Unable to set PRAGMA ${pragma} for column-drop undo`);
      }
    };

    const foreignKeysBefore = await readPragma('foreign_keys');
    const legacyAlterBefore = await readPragma('legacy_alter_table');
    const ignoreChecksBefore = await readPragma('ignore_check_constraints');
    const restoreSavepoint = this.createSavepointName('sp_undo_column_drop');
    let savepointStarted = false;
    let schemaRewritten = false;
    let operationError: unknown;
    try {
      if (foreignKeysBefore !== 0) await setPragma('foreign_keys', 0);
      if (legacyAlterBefore !== 1) await setPragma('legacy_alter_table', 1);
      // The restore puts back the table's own earlier rows, as they were.
      if (ignoreChecksBefore !== 1) await setPragma('ignore_check_constraints', 1);

      await this.executeQuery(`SAVEPOINT ${restoreSavepoint}`);
      savepointStarted = true;
      // Every statement of the restore that reads or writes rows, the index
      // rebuild included, runs inside one edit statement limit.
      const limit = { timeoutMs: this.editStatementTimeoutMs, at: Date.now() + this.editStatementTimeoutMs };
      const run = (sql: string, params?: CellValue[]) => this.executeQuery(sql, params, undefined, limit);
      const foreignKeyBaseline = captureColumnDropForeignKeyBaseline(
        targetTable,
        this.executeWithProgressHandler(
          () => this.readBoundedColumnDropForeignKeyViolations(targetTable),
          undefined,
          limit
        )
      );
      const current = await this.readColumnDropTableState(targetTable);
      assertColumnDropTableStateCurrent(targetTable, columnDropSnapshot.after, current);
      assertColumnDropTableTextExact(
        targetTable,
        current,
        (await this.executeQuery(COLUMN_DROP_TABLE_TEXT_SQL, [targetTable, targetTable]))[0]?.rows ?? [],
        'undo column drop'
      );
      const collision = await this.executeQuery(
        'SELECT 1 FROM main.sqlite_schema WHERE name = ? COLLATE NOCASE LIMIT 1',
        [stagingTable]
      );
      if ((collision[0]?.rows.length ?? 0) !== 0) {
        throw new Error(`Column-drop staging table already exists: ${stagingTable}`);
      }

      let sequenceState: { value: CellValue } | undefined;
      const sequenceCatalog = await this.executeQuery(
        "SELECT 1 FROM main.sqlite_schema WHERE type = 'table' AND name = 'sqlite_sequence'"
      );
      if ((sequenceCatalog[0]?.rows.length ?? 0) !== 0) {
        const sequence = await this.executeQuery(
          'SELECT seq FROM main.sqlite_sequence WHERE name = ? LIMIT 2',
          [targetTable]
        );
        if ((sequence[0]?.rows.length ?? 0) > 1) {
          throw new Error(`Cannot undo column drop on ${targetTable}: sqlite_sequence is ambiguous`);
        }
        if ((sequence[0]?.rows.length ?? 0) === 1) {
          sequenceState = { value: sequence[0].rows[0][0] };
        }
      }

      if (storedText) {
        schemaRewritten = true;
        for (const [sql, params] of storedText.enter) await run(sql, params);
      }
      for (const sql of plan.stageColumns) await run(sql);
      // The table's own triggers and indexes go before the values are staged:
      // undo puts the rows back as they were, and an UPDATE trigger would run
      // once per restored row and change other rows or tables.
      for (const sql of plan.dropCurrentSchemaObjects) await run(sql);
      await this.restoreDroppedColumnValues(
        targetTable,
        restoreColumns,
        restoreSnapshot.before.identity,
        limit
      );
      await run(plan.renameCurrentTable);
      this.executeWithProgressHandler(() => this.runSingleStatement(plan.createOriginalTable), undefined, limit);
      await run(plan.copyRows);
      await run(plan.dropStagingTable);
      if (sequenceState) {
        // RENAME transfers the retired-ID high-water mark to staging, while
        // INSERT...SELECT seeds the recreated table only at max(rowid). Restore
        // the exact pre-rebuild entry after dropping staging removes the old one.
        await run('DELETE FROM main.sqlite_sequence WHERE name = ?', [targetTable]);
        await run('INSERT INTO main.sqlite_sequence(name, seq) VALUES (?, ?)', [targetTable, sequenceState.value]);
      }
      this.executeWithProgressHandler((_restart, checkDeadline) => {
        for (const sql of plan.restoreSchemaObjects) {
          checkDeadline();
          this.runSingleStatement(sql);
        }
      }, undefined, limit);
      if (storedText) {
        for (const [sql, params] of storedText.leave) await run(sql, params);
      }
      const statisticsTablePresent = ((await this.executeQuery(STATISTICS_TABLE_SQL))[0]?.rows.length ?? 0) > 0;
      for (const [sql, params] of columnDropStatisticsRestore(targetTable, columnDropSnapshot.before, statisticsTablePresent)) {
        await run(sql, params);
      }

      const restored = await this.readColumnDropTableState(targetTable);
      assertColumnDropTableStateCurrent(targetTable, columnDropSnapshot.before, restored);
      assertNoNewColumnDropForeignKeyViolations(
        targetTable,
        foreignKeyBaseline,
        this.executeWithProgressHandler(
          () => this.readBoundedColumnDropForeignKeyViolations(targetTable),
          undefined,
          limit
        )
      );
      await this.executeQuery(`RELEASE ${restoreSavepoint}`);
      savepointStarted = false;
    } catch (error) {
      operationError = error;
      if (savepointStarted) {
        await this.safeRollbackSavepoint(restoreSavepoint, 'undoColumnDrop');
      }
    }

    let pragmaRestoreError: unknown;
    try {
      // Outside the edit's call, as its rollback: a Cancel or the host's
      // moment that stopped the undo does not stop the connection's restore.
      await outsideEditCall(async () => {
        // The schema as the rolled-back file has it.
        if (operationError !== undefined && schemaRewritten) await this.executeQuery('PRAGMA writable_schema = RESET');
        if (ignoreChecksBefore !== 1) await setPragma('ignore_check_constraints', ignoreChecksBefore);
        if (legacyAlterBefore !== 1) await setPragma('legacy_alter_table', legacyAlterBefore);
        if (foreignKeysBefore !== 0) await setPragma('foreign_keys', foreignKeysBefore);
      });
    } catch (error) {
      pragmaRestoreError = error;
    }
    if (operationError !== undefined) {
      if (pragmaRestoreError !== undefined) {
        throw new Error(
          `Column-drop undo failed and connection PRAGMAs could not be restored: ${String(pragmaRestoreError)}`,
          { cause: operationError }
        );
      }
      throw operationError;
    }
    if (pragmaRestoreError !== undefined) throw pragmaRestoreError;
  }

  /** Map the current catalog state while the undo transaction holds its schema snapshot. */
  private async readColumnDropTableState(table: string): Promise<ColumnDropTableState> {
    const [schema, columns, identity, dataVersionResult] = await Promise.all([
      this.executeQuery(COLUMN_DROP_TABLE_STATE_SQL, [table, table]),
      this.getTableInfo(table),
      this.resolveTableIdentity(table),
      this.executeQuery('PRAGMA data_version')
    ]);
    const dataVersion = Number(dataVersionResult[0]?.rows[0]?.[0]);
    return mapColumnDropTableState(
      table,
      columns.map(column => column.identifier),
      identity,
      schema[0]?.rows ?? [],
      columns.filter(column => column.isGenerated).map(column => column.identifier),
      dataVersion
    );
  }

  /** Stage recorded values before rebuilding the table from its exact original DDL. */
  private async restoreDroppedColumnValues(
    table: string,
    deletedColumns: NonNullable<ModificationEntry['deletedColumns']>,
    identity: TableIdentity,
    limit: number | SharedDeadline = this.editStatementTimeoutMs
  ): Promise<void> {
    const rowUpdates = new Map<RecordId, Map<string, StoredCellSqlFragment>>();
    for (const column of deletedColumns) {
      // Exact class and bytes when the history kept them; older history
      // restores each value as its JS type binds.
      const states = columnDropValueStates(column);
      column.data.forEach((cell, index) => {
        const rowId = identity.kind === 'rowid'
          ? validateRowId(cell.rowId)
          : cell.rowId;
        const writes = rowUpdates.get(rowId) ?? new Map<string, StoredCellSqlFragment>();
        const value = cell.value ?? null;
        writes.set(column.name, states
          ? buildStoredCellWrite(states[index], wasmBindPlaceholder)
          : { sql: wasmBindPlaceholder(value), params: [value] });
        rowUpdates.set(rowId, writes);
      });
    }

    // Storage classes multiply the statement shapes; keep a bounded few.
    const statements = new Map<string, WasmPreparedStatement>();
    try {
      this.executeWithProgressHandler((_restartDeadline, checkDeadline) => {
        for (const [rowId, writes] of rowUpdates) {
          checkDeadline();
          const columnWrites = deletedColumns.map(column => writes.get(column.name) ?? { sql: '?', params: [null] });
          const setClause = deletedColumns.map((column, index) => (
            `${escapeIdentifier(column.name)} = ${columnWrites[index].sql}`
          )).join(', ');
          const predicate = buildRecordIdentityPredicate(rowId, identity);
          const sql =
            `UPDATE OR ABORT ${escapeMainIdentifier(table)} SET ${setClause} WHERE ${predicate.sql}`;
          let statement = statements.get(sql);
          let owned = false;
          if (!statement) {
            statement = this.instance.prepare(sql);
            if (statements.size < MAX_HISTORY_STATEMENTS) statements.set(sql, statement);
            else owned = true;
          }
          try {
            statement.run(normalizeWasmBindParams([...columnWrites.flatMap(write => write.params), ...predicate.params]));
          } finally {
            if (owned) statement.free();
          }
        }
      }, undefined, limit);
    } finally {
      for (const statement of statements.values()) statement.free();
    }
  }

  /** Replay older history entries that predate exact schema snapshots. */
  private async undoLegacyColumnDrop(
    targetTable: string,
    deletedColumns: NonNullable<ModificationEntry['deletedColumns']>
  ): Promise<void> {
    const savepointName = this.createSavepointName('sp_undo_legacy_column_drop');
    await this.executeQuery(`SAVEPOINT ${savepointName}`);
    try {
      const addColumnStatements = deletedColumns.map(column => {
        // A column without a declared type is added back without one.
        const type = column.type === '' ? '' : ` ${restoredColumnTypeSql(column.type)}`;
        return `ALTER TABLE ${escapeMainIdentifier(targetTable)} ADD COLUMN ${escapeIdentifier(column.name)}${type};`;
      }).join('\n');
      if (addColumnStatements) await this.executeQuery(addColumnStatements);
      await this.restoreDroppedColumnValues(targetTable, deletedColumns, { kind: 'rowid' });
      await this.executeQuery(`RELEASE ${savepointName}`);
    } catch (error) {
      await this.safeRollbackSavepoint(savepointName, 'undoColumnDrop legacy');
      throw error;
    }
  }

  private async undoTableCreate(
    targetTable: string,
    mod: ModificationEntry
  ): Promise<void> {
    if (!mod.tableCreateSnapshot) {
      throw new Error(
        `Cannot undo table creation on ${targetTable}: history lacks the required schema snapshot`
      );
    }

    const savepointName = this.createSavepointName('sp_undo_table_create');
    await this.executeQuery(`SAVEPOINT ${savepointName}`);
    try {
      const dependenciesBefore = await this.captureViewDependencySnapshot();
      const current = await this.readColumnDropTableState(targetTable);
      assertTableSchemaStateCurrent(
        targetTable,
        mod.tableCreateSnapshot,
        current,
        'undo table creation',
        'after the table was created'
      );
      const rows = await this.executeQuery(
        `SELECT 1 FROM ${escapeMainIdentifier(targetTable)} LIMIT 1`
      );
      if ((rows[0]?.rows.length ?? 0) !== 0) {
        throw new Error(
          `Cannot undo table creation on ${targetTable}: the table contains data`
        );
      }
      await this.executeQuery(`DROP TABLE ${escapeMainIdentifier(targetTable)}`);
      assertNoNewBrokenSchemaDependencies(
        dependenciesBefore,
        await this.captureViewDependencySnapshot()
      );
      await this.executeQuery(`RELEASE ${savepointName}`);
    } catch (error) {
      await this.safeRollbackSavepoint(savepointName, 'undoTableCreate');
      throw error;
    }
  }

  /**
   * Apply one modification in the forward direction.
   *
   * `strict` is enabled for hot-exit restore so malformed or unsupported
   * entries fail loudly instead of silently dropping recovered edits. Redo uses
   * the historical non-strict behavior so existing undo/redo semantics are not
   * changed for entries that lack enough data to replay.
   *
   * Keep the non-strict redo shape paired with nativeWorker.redoModification so
   * ModificationEntry fields keep one interpretation across web and desktop.
   */
  private async forwardApply(mod: ModificationEntry, strict: boolean): Promise<void> {
    const { modificationType, targetTable, targetRowId, targetColumn, newValue, operation, affectedCells, tableDef, columnDef, deletedColumns, droppedIndexes } = mod;
    if (modificationType === 'pragma_update') {
      if (!mod.targetPragma || newValue === undefined) {
        throw new Error('Cannot apply pragma_update: missing PRAGMA name or new value');
      }
      await this.applyPragmaHistoryValue(mod.targetPragma, newValue);
      return;
    }
    if (!targetTable) {
      if (strict) throw new Error(`Cannot apply ${modificationType}: missing target table`);
      return;
    }

    switch (modificationType) {
        case 'cell_update':
            if (mod.undoPolicy === 'barrier') {
              if (!strict || targetRowId === undefined || !targetColumn) {
                throw new Error('Forward-only cell history barriers cannot be replayed by redo');
              }
              await this.updateCell(
                targetTable,
                targetRowId,
                targetColumn,
                newValue ?? null,
                undefined,
                undefined,
                HISTORY_REPLAY_EDIT_TOKEN
              );
              break;
            }
            await this.replayCellHistory(targetTable, mod, 'redo');
            break;

        case 'row_insert':
            if (mod.insertedRows?.length) {
              await this.restoreRowHistorySnapshots(targetTable, mod.insertedRows);
              break;
            }
            if (!mod.insertedRow) throw new LegacyRowHistoryError();
            await this.restoreRowHistorySnapshots(targetTable, [mod.insertedRow]);
            break;

        case 'row_delete':
            if (!mod.deletedRows || mod.deletedRows.length === 0) {
              throw new LegacyRowHistoryError();
            }
            await this.deleteRowHistorySnapshots(targetTable, mod.deletedRows);
            break;

        case 'column_add':
            if (targetColumn && columnDef) {
                if (!mod.columnAddBeforeSnapshot) {
                  throw new Error('Cannot redo column addition: pre-add schema snapshot is unavailable');
                }
                await this.addColumn(
                  targetTable,
                  targetColumn,
                  columnDef.type,
                  columnDef.defaultValue,
                  mod.columnAddBeforeSnapshot
                );
            } else if (strict) {
                throw new Error('Cannot apply column_add: missing column definition');
            }
            break;

        case 'column_drop':
            if (deletedColumns) {
                const colNames = deletedColumns.map(c => c.name);
                await this.deleteColumns(
                  targetTable,
                  colNames,
                  droppedIndexes ?? undefined,
                  mod.columnDropSnapshot?.before
                );
            } else if (strict) {
                throw new Error('Cannot apply column_drop: missing deleted column data');
            }
            break;

        case 'table_create':
            if (tableDef && tableDef.columns) {
                await this.createTable(targetTable, tableDef.columns, tableDef.options);
            } else if (strict) {
                throw new Error('Cannot apply table_create: missing table definition');
            }
            break;

        case 'view_create':
            if (mod.viewDefAfter) {
                await this.applyViewHistoryState(targetTable, null, mod.viewDefAfter);
            } else if (strict) {
                throw new Error('Cannot apply view_create: missing view definition');
            } else {
                this.logger(
                  'warn',
                  '[WasmDatabaseEngine] Skipping view redo: definition missing from history entry'
                );
            }
            break;

        case 'view_edit':
            if (mod.viewDefBefore && mod.viewDefAfter) {
                await this.applyViewHistoryState(
                  targetTable,
                  mod.viewDefBefore,
                  mod.viewDefAfter
                );
            } else if (strict) {
                throw new Error('Cannot apply view_edit: missing view definition');
            } else {
                this.logger(
                  'warn',
                  '[WasmDatabaseEngine] Skipping view redo: definition missing from history entry'
                );
            }
            break;

        case 'view_drop':
            if (mod.viewDefBefore) {
                await this.applyViewHistoryState(targetTable, mod.viewDefBefore, null);
            } else if (strict) {
                throw new Error('Cannot apply view_drop: missing view definition');
            } else {
                this.logger(
                  'warn',
                  '[WasmDatabaseEngine] Skipping view redo: definition missing from history entry'
                );
            }
            break;

        default:
            if (strict) {
                throw new Error(`Cannot apply unsupported modification type: ${String(modificationType)}`);
            }
            break;
    }
  }

  /**
   * Redo a modification.
   */
  async redoModification(mod: ModificationEntry): Promise<void> {
    await this.forwardApply(mod, true);
  }

  /**
   * Flush changes to storage.
   * No-op for in-memory database; actual persistence via serializeDatabase.
   */
  async flushChanges(_signal?: AbortSignal): Promise<void> {
    // In-memory database - flush handled by exporting to file
  }

  /**
   * Discard pending modifications.
   * Reverts changes by undoing them in reverse order.
   */
  async discardModifications(
    mods: ModificationEntry[],
    signal?: AbortSignal
  ): Promise<void> {
    await this.revertModifications(mods, [], signal);
  }

  async revertModifications(
    discard: ModificationEntry[],
    restore: ModificationEntry[],
    signal?: AbortSignal
  ): Promise<void> {
    signal?.throwIfAborted();
    const needsColumnRestorePragmas = discard.some(
      modification => modification.modificationType === 'column_drop'
    );
    const readBooleanPragma = async (
      pragma: 'foreign_keys' | 'legacy_alter_table'
    ): Promise<number> => {
      const value = Number((await this.executeQuery(`PRAGMA ${pragma}`))[0]?.rows[0]?.[0]);
      if (value !== 0 && value !== 1) {
        throw new Error(`SQLite returned an invalid ${pragma} value`);
      }
      return value;
    };
    const setBooleanPragma = async (
      pragma: 'foreign_keys' | 'legacy_alter_table',
      value: number
    ): Promise<void> => {
      await this.executeQuery(`PRAGMA ${pragma} = ${value ? 'ON' : 'OFF'}`);
      if (await readBooleanPragma(pragma) !== value) {
        throw new Error(`Unable to set PRAGMA ${pragma} for atomic history replay`);
      }
    };

    const foreignKeysBefore = needsColumnRestorePragmas
      ? await readBooleanPragma('foreign_keys')
      : 0;
    const legacyAlterBefore = needsColumnRestorePragmas
      ? await readBooleanPragma('legacy_alter_table')
      : 1;
    let pragmasPrepared = false;
    let operationError: unknown;
    const savepointName = this.createSavepointName('sp_revert_checkpoint');
    let savepointStarted = false;
    try {
      pragmasPrepared = true;
      if (needsColumnRestorePragmas) {
        if (foreignKeysBefore !== 0) await setBooleanPragma('foreign_keys', 0);
        if (legacyAlterBefore !== 1) await setBooleanPragma('legacy_alter_table', 1);
      }
      await this.executeQuery(`SAVEPOINT ${savepointName}`);
      savepointStarted = true;
      for (let index = discard.length - 1; index >= 0; index--) {
        signal?.throwIfAborted();
        await this.undoModification(discard[index]);
      }
      for (const modification of restore) {
        signal?.throwIfAborted();
        await this.forwardApply(modification, true);
      }
      signal?.throwIfAborted();
      await this.executeQuery(`RELEASE ${savepointName}`);
      savepointStarted = false;
    } catch (error) {
      operationError = error;
      if (savepointStarted) {
        await this.safeRollbackSavepoint(savepointName, 'revertModifications');
      }
    }

    let pragmaRestoreError: unknown;
    if (pragmasPrepared && needsColumnRestorePragmas) {
      try {
        // Outside the edit's call, as its rollback.
        await outsideEditCall(async () => {
          if (legacyAlterBefore !== 1) {
            await setBooleanPragma('legacy_alter_table', legacyAlterBefore);
          }
          if (foreignKeysBefore !== 0) {
            await setBooleanPragma('foreign_keys', foreignKeysBefore);
          }
        });
      } catch (error) {
        pragmaRestoreError = error;
      }
    }
    if (operationError !== undefined) {
      if (pragmaRestoreError !== undefined) {
        throw new AggregateError(
          [operationError, pragmaRestoreError],
          'Atomic history replay failed and connection PRAGMAs could not be restored'
        );
      }
      throw operationError;
    }
    if (pragmaRestoreError !== undefined) {
      this.logger(
        'warn',
        'History replay committed, but connection PRAGMAs could not be restored:',
        pragmaRestoreError
      );
    }
  }

  /**
   * Update a single cell value.
   */
  async updateCell(
    table: string,
    rowId: RecordId,
    column: string,
    value: CellValue,
    patch?: string,
    maxEditValueBytes?: number,
    historyReplayToken?: typeof HISTORY_REPLAY_EDIT_TOKEN
  ): Promise<RecordId> {
    this.assertNoActiveReadSession();
    const isHistoryReplay = historyReplayToken === HISTORY_REPLAY_EDIT_TOKEN;
    const enforcePriorPolicy = !isHistoryReplay && maxEditValueBytes !== undefined;
    const editLimitBytes = isHistoryReplay
      ? 0
      : assertCellValuesWithinEditLimit([value], maxEditValueBytes);
    assertMutableRecordId(rowId);
    if (isPrimaryKeyRecordId(rowId)) {
      const identity = await this.resolveTableIdentity(table);
      if (identity.kind !== 'primaryKey') {
        throw new Error(`Primary-key identity cannot target rowid table ${table}`);
      }
      const result = await this.updatePrimaryKeyCellBatch(table, identity, [{
        rowId,
        column,
        value: patch ?? value,
        operation: patch === undefined ? 'set' : 'json_patch'
      }], maxEditValueBytes, historyReplayToken);
      return result[0]?.newRowId ?? rowId;
    }

    // Validate rowId is a number
    const rowIdNum = validateRowId(rowId);
    const identity = await this.resolveTableIdentity(table);
    if (identity.kind !== 'rowid') {
      throw new Error(`Rowid identity cannot target WITHOUT ROWID table ${table}`);
    }
    const savepointName = this.createSavepointName('sp_update_rowid_cell');
    await this.executeQuery(`SAVEPOINT ${savepointName}`);

    try {
      const rowIdAliasColumn = await this.readRowIdAliasColumn(table);
      const setsChildKeys = await this.assertUpdateHasNoTargetTableTriggerWrites(table, [column]);
      const changesBefore = setsChildKeys ? this.readTotalChanges() : 0;
      let sql: string;
      let params: CellValue[];

      if (patch) {
        const escapedCol = escapeIdentifier(column);
        const escapedTbl = escapeMainIdentifier(table);

        if (this.hasJsonPatch) {
          // Use SQLite's native json_patch() — single UPDATE, no SELECT round-trip.
          // COALESCE handles NULL columns: json_patch(NULL, x) returns NULL per SQL semantics,
          // but the expected behavior is to treat NULL as empty object (matching JS fallback).
          sql =
            `UPDATE OR ABORT ${escapedTbl} SET ${escapedCol} = ` +
            `json_patch(COALESCE(${escapedCol}, '{}'), ?) WHERE rowid = ?` +
            (enforcePriorPolicy
              ? ` AND NOT (typeof(${escapedCol}) IN ('text', 'blob') ` +
                `AND length(CAST(${escapedCol} AS BLOB)) > ?)`
              : '');
          params = enforcePriorPolicy
            ? [
                typeof patch === 'string' ? patch : JSON.stringify(patch),
                rowIdNum,
                editLimitBytes
              ]
            : [typeof patch === 'string' ? patch : JSON.stringify(patch), rowIdNum];
        } else {
          // Fallback: read current value, apply patch in JS, write back
          if (enforcePriorPolicy) {
            await this.assertCellPriorWithinEditLimit(
              table,
              rowIdNum,
              column,
              editLimitBytes
            );
          }
          const currentResult = await this.executeQuery(
            `SELECT ${escapedCol} FROM ${escapedTbl} WHERE rowid = ?`,
            [rowIdNum]
          );
          const currentValue = currentResult[0]?.rows[0]?.[0];

          const currentObj = parseJsonValueForPatching(currentValue, 'updateCell');

          const patchObj = typeof patch === 'string' ? JSON.parse(patch) : patch;
          const newValueObj = applyMergePatch(currentObj, patchObj);
          const newValueStr = JSON.stringify(newValueObj);

          sql = `UPDATE OR ABORT ${escapedTbl} SET ${escapedCol} = ? WHERE rowid = ?`;
          params = [newValueStr, rowIdNum];
        }
      } else {
        const escapedColumn = escapeIdentifier(column);
        sql =
          `UPDATE OR ABORT ${escapeMainIdentifier(table)} SET ${escapedColumn} = ` +
          `${wasmBindPlaceholder(value)} WHERE rowid = ?` +
          (enforcePriorPolicy
            ? ` AND NOT (typeof(${escapedColumn}) IN ('text', 'blob') ` +
              `AND length(CAST(${escapedColumn} AS BLOB)) > ?)`
            : '');
        params = enforcePriorPolicy
          ? [value, rowIdNum, editLimitBytes]
          : [value, rowIdNum];
      }

      await this.executeQuery(sql, params);
      const changes = this.readChangesCount();
      if (changes !== 1) {
        if (enforcePriorPolicy) {
          await this.assertCellPriorWithinEditLimit(table, rowIdNum, column, editLimitBytes);
        }
        if (changes > 1) {
          throw new Error(`Cell ${table}.${column} matched more than one row`);
        }
        throw new Error(`Cannot update ${table}.${column}: row ${rowId} no longer exists`);
      }
      const newRowId = this.readUpdatedRowId(
        table,
        rowIdAliasColumn,
        rowIdNum,
        column,
        patch ?? value
      );
      if (setsChildKeys) assertUpdateChangedOnlyItsRows(table, changesBefore, this.readTotalChanges(), changes, 1);
      await this.executeQuery(`RELEASE ${savepointName}`);
      return newRowId;
    } catch (error) {
      await this.safeRollbackSavepoint(savepointName, 'updateCell');
      throw error;
    }
  }

  async replaceOversizedCell(
    table: string,
    rowId: RecordId,
    column: string,
    value: CellValue,
    expected: OversizedCellMetadata,
    maxEditValueBytes?: number
  ): Promise<RecordId> {
    this.assertNoActiveReadSession();
    const editLimitBytes = assertCellValuesWithinEditLimit([value], maxEditValueBytes);
    assertOversizedCellReplacementExpectation(expected, editLimitBytes);
    assertMutableRecordId(rowId);
    const identity = await this.resolveTableIdentity(table);
    const predicate = buildRecordIdentityPredicate(rowId, identity);
    const escapedTable = escapeMainIdentifier(table);
    const escapedColumn = escapeIdentifier(column);
    const guardedSql =
      `UPDATE OR ABORT ${escapedTable} SET ${escapedColumn} = ${wasmBindPlaceholder(value)} ` +
      `WHERE ${predicate.sql} AND typeof(${escapedColumn}) = ? ` +
      `AND length(CAST(${escapedColumn} AS BLOB)) = ?`;
    const guardedParams = [
      value,
      ...predicate.params,
      expected.storageClass,
      expected.byteLength
    ];

    const updateAndResolveIdentity = async (): Promise<RecordId> => {
      await this.executeQuery(guardedSql, guardedParams);
      if (this.readChangesCount() !== 1) {
        throw new Error(OVERSIZED_CELL_REPLACEMENT_CONFLICT_MESSAGE);
      }
      if (identity.kind === 'rowid') {
        return this.readUpdatedRowId(
          table,
          await this.readRowIdAliasColumn(table),
          validateRowId(rowId),
          column,
          value
        );
      }

      const keyIndex = identity.columns.findIndex(key => key.identifier === column);
      const candidateId = replacePrimaryKeyRecordIdValues(
        rowId,
        identity,
        keyIndex >= 0 ? [{ column, value }] : []
      );
      return this.readPrimaryKeyRecordId(
        table,
        identity,
        buildRecordIdentityPredicate(candidateId, identity, keyIndex >= 0 ? [column] : []),
        unresolvableTriggeredPrimaryKeyUpdateError(table)
      );
    };

    const savepointName = this.createSavepointName('sp_replace_oversized_cell');
    await this.executeQuery(`SAVEPOINT ${savepointName}`);
    try {
      const setsChildKeys = await this.assertUpdateHasNoTargetTableTriggerWrites(
        table,
        [column],
        identity.kind === 'rowid'
      );
      const changesBefore = setsChildKeys ? this.readTotalChanges() : 0;
      const newRowId = await updateAndResolveIdentity();
      // Its one UPDATE changed exactly its own row.
      if (setsChildKeys) assertUpdateChangedOnlyItsRows(table, changesBefore, this.readTotalChanges(), 1, 1);
      await this.executeQuery(`RELEASE ${savepointName}`);
      return newRowId;
    } catch (error) {
      await this.safeRollbackSavepoint(savepointName, 'replaceOversizedCell');
      throw error;
    }
  }

  /**
   * Insert a new row.
   */
  async insertRow(
    table: string,
    data: Record<string, CellValue>,
    maxEditValueBytes?: number,
    historyReplayToken?: typeof HISTORY_REPLAY_EDIT_TOKEN
  ): Promise<RecordId | undefined> {
    const result = await this.insertRowInternal(
      table,
      data,
      maxEditValueBytes,
      historyReplayToken,
      false
    );
    return typeof result === 'object' ? result.rowId : result;
  }

  async insertRowWithHistory(
    table: string,
    data: Record<string, CellValue>,
    maxEditValueBytes?: number,
    maxUndoSnapshotBytes?: number
  ): Promise<DeletedRow> {
    const result = await this.insertRowInternal(
      table,
      data,
      maxEditValueBytes,
      undefined,
      true,
      maxUndoSnapshotBytes
    );
    if (!result || typeof result !== 'object') {
      throw new Error(`Insert into ${table} did not capture guarded row history`);
    }
    return result;
  }

  async insertRowsWithHistory(
    table: string,
    rows: Record<string, CellValue>[],
    maxEditValueBytes?: number,
    maxUndoSnapshotBytes?: number
  ): Promise<DeletedRow[]> {
    this.assertNoActiveReadSession();
    if (rows.length === 0) return [];
    for (const row of rows) assertCellValuesWithinEditLimit(Object.values(row), maxEditValueBytes);
    // Schema, and with it identity, insertable columns and trigger programs,
    // cannot change inside the savepoint, so resolve them once per call.
    const identity = await this.resolveTableIdentity(table);
    const insertableColumns = await this.getInsertableColumnNames(table);
    const savepointName = this.createSavepointName('sp_insert_rows_history');
    let admitted = 0;
    await this.executeQuery(`SAVEPOINT ${savepointName}`);
    try {
      const probedShapes = new Set<string>();
      for (const row of rows) {
        const columns = Object.keys(row);
        const shape = JSON.stringify(columns);
        if (probedShapes.has(shape)) continue;
        probedShapes.add(shape);
        await this.assertInsertHasNoUntrackedPrograms(table, columns);
      }
      const textEncoding = this.getCellTextEncoding();
      let remainingSnapshotBytes = maxUndoSnapshotBytes;
      const storageClassLists = new SharedStorageClassLists();
      const snapshots = this.withHistoryStatements(() => this.mapInDeadlineChunks(rows, row => {
        const rowId = this.insertRowForHistory(table, identity, row, textEncoding);
        if (remainingSnapshotBytes !== undefined) {
          this.assertDeleteSnapshotWithinBudget(
            table,
            insertableColumns,
            [buildRecordIdentityPredicate(rowId, identity)],
            [rowId],
            identity.kind === 'rowid',
            remainingSnapshotBytes,
            'Insert'
          );
        }
        const snapshot = this.readRowHistorySnapshot(table, identity, rowId, insertableColumns, textEncoding);
        // Charged as the import's entry counts it: one list per distinct list.
        const snapshotBytes = storageClassLists.charge(snapshot);
        if (remainingSnapshotBytes !== undefined) {
          remainingSnapshotBytes -= snapshotBytes;
          if (remainingSnapshotBytes < 0) throw undoSnapshotBudgetError('Insert', maxUndoSnapshotBytes!);
        }
        admitted++;
        return snapshot;
      }));
      await this.executeQuery(`RELEASE ${savepointName}`);
      return snapshots;
    } catch (error) {
      await this.safeRollbackSavepoint(savepointName, 'insertRowsWithHistory');
      // The rows before the refused one fit; an import reports how many.
      if (maxUndoSnapshotBytes !== undefined && isUndoSnapshotBudgetError(error, 'Insert')) {
        throw undoSnapshotBudgetError('Insert', maxUndoSnapshotBytes, admitted);
      }
      throw error;
    }
  }

  /**
   * Run synchronous row-history work with queryRaw and runHistoryStatement
   * reusing one prepared statement per SQL text. The schema cannot change in
   * the caller's savepoint, so a statement stays valid for the whole call.
   */
  private withHistoryStatements<R>(work: () => R): R {
    if (this.historyStatements) return work();
    const statements: Array<{ sql: string; statement: WasmPreparedStatement }> = [];
    this.historyStatements = statements;
    try {
      return work();
    } finally {
      this.historyStatements = undefined;
      for (const { statement } of statements) statement.free();
    }
  }

  /**
   * A prepared statement for sql with params bound. Inside
   * withHistoryStatements it is the call's cached statement (`owned` false);
   * otherwise, or past the cache bound, the caller must free it.
   */
  private prepareHistoryStatement(
    sql: string,
    params: readonly CellValue[]
  ): { statement: WasmPreparedStatement; owned: boolean } {
    const statements = this.historyStatements;
    const cached = statements?.find(entry => entry.sql === sql)?.statement;
    if (cached) {
      // bind() resets the statement and clears its bindings first.
      cached.bind(normalizeWasmBindParams(params));
      return { statement: cached, owned: false };
    }
    const statement = this.instance.prepare(sql);
    if (params.length > 0) statement.bind(normalizeWasmBindParams(params));
    // Generated SQL differs only by each row's storage classes, so a few
    // texts recur; the bound keeps an unusual call from holding one per row.
    if (!statements || statements.length >= MAX_HISTORY_STATEMENTS) return { statement, owned: true };
    statements.push({ sql, statement });
    return { statement, owned: false };
  }

  /**
   * Map rows synchronously in bounded chunks. Registering the sql.js progress
   * handler costs about as much as a small statement, so per-row history work
   * shares one registration per chunk, but each row restarts the deadline:
   * queryTimeout, or timeoutMs, bounds one row's statements, as when each was
   * its own call.
   */
  private mapInDeadlineChunks<T, R>(items: readonly T[], work: (item: T) => R, timeoutMs?: number): R[] {
    const results: R[] = [];
    for (let start = 0; start < items.length; start += HISTORY_DEADLINE_CHUNK_ROWS) {
      const end = Math.min(items.length, start + HISTORY_DEADLINE_CHUNK_ROWS);
      this.executeWithProgressHandler(restartDeadline => {
        for (let index = start; index < end; index++) {
          restartDeadline();
          results.push(work(items[index]));
        }
      }, undefined, timeoutMs);
    }
    return results;
  }

  /**
   * Run one generated write statement synchronously, inside a caller's
   * executeWithProgressHandler, with executeQuery's error wording.
   */
  private runHistoryStatement(sql: string, params: readonly CellValue[]): void {
    let prepared: { statement: WasmPreparedStatement; owned: boolean } | undefined;
    try {
      prepared = this.prepareHistoryStatement(sql, params);
      while (prepared.statement.step()) { /* generated writes return no rows */ }
    } catch (err) {
      throw new Error(`Query failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      if (prepared?.owned) prepared.statement.free();
    }
  }

  /** insertRowInternal's per-row checks, run synchronously inside the caller's savepoint. */
  private insertRowForHistory(
    table: string,
    identity: TableIdentity,
    data: Record<string, CellValue>,
    textEncoding: CellTextEncoding
  ): RecordId {
    const { sql, params } = buildWasmInsert(table, data);
    if (identity.kind === 'primaryKey') {
      const result = this.queryRaw(
        `${sql} RETURNING ${buildByteFaithfulPrimaryKeyProjection(identity)}`,
        params
      );
      if (result.rows.length !== 1) {
        throw new Error(`Insert into ${table} did not return exactly one primary-key identity`);
      }
      const candidateId = encodeByteFaithfulPrimaryKeyRecordId(
        identity,
        result.rows[0],
        textEncoding,
        `Cannot insert into ${table}`
      );
      return this.readPrimaryKeyRecordId(
        table,
        identity,
        buildRecordIdentityPredicate(candidateId, identity),
        undefined,
        textEncoding
      );
    }
    this.runHistoryStatement(sql, params);
    if (this.readChangesCount() !== 1) {
      throw new Error(`Insert into ${table} did not create exactly one row`);
    }
    const rawRowId = this.queryRaw('SELECT CAST(last_insert_rowid() AS TEXT)').rows[0]?.[0];
    const rowId = validateRowId(rawRowId as RecordId | bigint);
    const predicate = buildRecordIdentityPredicate(rowId, identity);
    const current = this.queryRaw(
      `SELECT 1 FROM ${escapeMainIdentifier(table)} WHERE ${predicate.sql} LIMIT 2`,
      predicate.params
    );
    if (current.rows.length !== 1) {
      throw new Error(
        `Insert into ${table} did not leave one addressable row; the insert was rolled back`
      );
    }
    return rowId;
  }

  private async insertRowInternal(
    table: string,
    data: Record<string, CellValue>,
    maxEditValueBytes: number | undefined,
    historyReplayToken: typeof HISTORY_REPLAY_EDIT_TOKEN | undefined,
    captureHistory: boolean,
    maxUndoSnapshotBytes?: number
  ): Promise<RecordId | DeletedRow | undefined> {
    if (historyReplayToken !== HISTORY_REPLAY_EDIT_TOKEN) {
      assertCellValuesWithinEditLimit(Object.values(data), maxEditValueBytes);
    }
    const identity = await this.resolveTableIdentity(table);
    const { columns, sql, params } = buildWasmInsert(table, data);

    if (identity.kind === 'primaryKey') {
      const savepointName = this.createSavepointName('sp_insert_pk_row');
      await this.executeQuery(`SAVEPOINT ${savepointName}`);
      try {
        await this.assertInsertHasNoUntrackedPrograms(table, columns);
        const returningSql =
          `${sql} RETURNING ${buildByteFaithfulPrimaryKeyProjection(identity)}`;
        const result = this.queryRaw(returningSql, params);
        if (result.rows.length !== 1) {
          throw new Error(`Insert into ${table} did not return exactly one primary-key identity`);
        }
        const textEncoding = this.getCellTextEncoding();
        const candidateId = encodeByteFaithfulPrimaryKeyRecordId(
          identity,
          result.rows[0],
          textEncoding,
          `Cannot insert into ${table}`
        );
        const rowId = this.readPrimaryKeyRecordId(
          table,
          identity,
          buildRecordIdentityPredicate(candidateId, identity),
          undefined,
          textEncoding
        );
        const history = captureHistory
          ? await this.captureInsertedRowHistory(table, identity, rowId, maxUndoSnapshotBytes)
          : undefined;
        await this.executeQuery(`RELEASE ${savepointName}`);
        return history ?? rowId;
      } catch (error) {
        await this.safeRollbackSavepoint(savepointName, 'insertPrimaryKeyRow');
        throw error;
      }
    }

    const savepointName = this.createSavepointName('sp_insert_rowid_row');
    await this.executeQuery(`SAVEPOINT ${savepointName}`);
    try {
      await this.assertInsertHasNoUntrackedPrograms(table, columns);
      await this.executeQuery(sql, params);
      if (this.readChangesCount() !== 1) {
        throw new Error(`Insert into ${table} did not create exactly one row`);
      }
      const rawRowId = this.queryRaw(
        'SELECT CAST(last_insert_rowid() AS TEXT)'
      ).rows[0]?.[0];
      const rowId = validateRowId(rawRowId as RecordId | bigint);
      const predicate = buildRecordIdentityPredicate(rowId, identity);
      const current = this.executeWithProgressHandler(() => this.queryRaw(
        `SELECT 1 FROM ${escapeMainIdentifier(table)} WHERE ${predicate.sql} LIMIT 2`,
        predicate.params
      ), undefined, this.editStatementTimeoutMs);
      if (current.rows.length !== 1) {
        throw new Error(
          `Insert into ${table} did not leave one addressable row; the insert was rolled back`
        );
      }
      const history = captureHistory
        ? await this.captureInsertedRowHistory(table, identity, rowId, maxUndoSnapshotBytes)
        : undefined;
      await this.executeQuery(`RELEASE ${savepointName}`);
      return history ?? rowId;
    } catch (error) {
      await this.safeRollbackSavepoint(savepointName, 'insertRowIdRow');
      throw error;
    }
  }

  /**
   * Insert multiple rows in a batch within a transaction.
   */
  async insertRowBatch(
    table: string,
    rows: Record<string, CellValue>[],
    maxEditValueBytes?: number,
    historyReplayToken?: typeof HISTORY_REPLAY_EDIT_TOKEN
  ): Promise<void> {
    if (rows.length === 0) return;
    if (historyReplayToken !== HISTORY_REPLAY_EDIT_TOKEN) {
      assertCellValuesWithinEditLimit(
        rows.flatMap(row => Object.values(row)),
        maxEditValueBytes
      );
    }

    const escapedTable = escapeMainIdentifier(table);
    const statements = new Map<string, WasmPreparedStatement>();
    let operationFailed = false;
    let operationError: unknown;
    let failedStatement: WasmPreparedStatement | undefined;

    const savepointName = this.createSavepointName('sp_insert_row_batch');
    await this.executeQuery(`SAVEPOINT ${savepointName}`);
    try {
      for (const row of rows) {
        const columns = Object.keys(row);
        const values = columns.map(column => row[column]);
        const placeholders = values.map(wasmBindPlaceholder);
        const key = `${columns.join('\0')}\0\0${placeholders.join('\0')}`;
        let statement = statements.get(key);
        if (!statement) {
          await this.assertInsertHasNoUntrackedPrograms(table, columns);
          const sql = columns.length === 0
            ? `INSERT OR ABORT INTO ${escapedTable} DEFAULT VALUES`
            : `INSERT OR ABORT INTO ${escapedTable} (${columns.map(escapeIdentifier).join(', ')}) ` +
              `VALUES (${placeholders.join(', ')})`;
          statement = this.instance.prepare(sql);
          statements.set(key, statement);
        }
        try {
          if (columns.length === 0) statement.run();
          else statement.run(normalizeWasmBindParams(values));
        } catch (error) {
          failedStatement = statement;
          throw error;
        }
      }
    } catch (error) {
      operationFailed = true;
      operationError = error;
    }

    const cleanupErrors: unknown[] = [];
    for (const statement of statements.values()) {
      try {
        const finalized = statement.free();
        // sqlite3_finalize repeats the last sqlite3_step error as `false`.
        // That is the primary operation failure, not a second cleanup error.
        if (!finalized && statement !== failedStatement) {
          cleanupErrors.push(new Error('Failed to finalize batch insert statement'));
        }
      } catch (error) {
        // Keep finalizing the remaining shapes; one broken statement must not
        // leak every later cached statement or hide the primary insert error.
        cleanupErrors.push(error);
      }
    }

    if (operationFailed || cleanupErrors.length > 0) {
      let errorToThrow: unknown;
      if (operationFailed && cleanupErrors.length > 0) {
        errorToThrow = new AggregateError(
          [operationError, ...cleanupErrors],
          'Batch insertion failed and statement cleanup also failed'
        );
      } else if (operationFailed) {
        errorToThrow = operationError;
      } else if (cleanupErrors.length === 1) {
        errorToThrow = cleanupErrors[0];
      } else {
        errorToThrow = new AggregateError(
          cleanupErrors,
          'Multiple batch insert statements failed to finalize'
        );
      }
      await this.safeRollbackSavepoint(savepointName, 'insertRowBatch');
      throw errorToThrow;
    }

    try {
      // Finalize every statement before committing so cleanup failures still
      // roll back the batch instead of surfacing after durable side effects.
      await this.executeQuery(`RELEASE ${savepointName}`);
    } catch (error) {
      await this.safeRollbackSavepoint(savepointName, 'insertRowBatch');
      throw error;
    }
  }

  /**
   * Delete rows by ID.
   */
  async deleteRows(
    table: string,
    rowIds: RecordId[],
    maxUndoSnapshotBytes?: number
  ): Promise<DeletedRow[]> {
    rowIds.forEach(assertMutableRecordId);
    if (rowIds.length === 0) return [];
    const identity = await this.resolveTableIdentity(table);

    if (rowIds.some(isPrimaryKeyRecordId)) {
      if (!rowIds.every(isPrimaryKeyRecordId)) {
        throw new Error('Cannot mix rowid and primary-key row identities');
      }
      if (identity.kind !== 'primaryKey') {
        throw new Error(`Primary-key identity cannot target rowid table ${table}`);
      }
      const predicates = buildRecordIdentityPredicateChunks(rowIds, identity);
      const savepointName = this.createSavepointName('sp_delete_pk_rows');
      await this.executeQuery(`SAVEPOINT ${savepointName}`);
      try {
        const actions = await this.assertDeleteHasNoUntrackedPrograms(table);
        const insertableColumns = await this.getInsertableColumnNames(table);
        if (maxUndoSnapshotBytes !== undefined) {
          this.executeWithProgressHandler(restartDeadline => this.assertDeleteSnapshotWithinBudget(
            table,
            insertableColumns,
            predicates,
            rowIds,
            false,
            maxUndoSnapshotBytes,
            'Delete',
            true,
            restartDeadline
          ), undefined, this.editStatementTimeoutMs);
        }
        const chargeSnapshot = deleteSnapshotCharger(maxUndoSnapshotBytes);
        const deletedRows: DeletedRow[] = [];
        const textEncoding = this.getCellTextEncoding();
        const columnChunks = chunkRowHistoryColumns(insertableColumns);
        const currentRows = columnChunks.length === 1
          ? this.mapInDeadlineChunks(predicates, predicate => this.queryRaw(
            `SELECT ${insertableColumns.map(buildStoredCellStateProjection).join(', ')} ` +
            `FROM ${escapeMainIdentifier(table)} WHERE ${predicate.sql}`,
            predicate.params
          ).rows, this.editStatementTimeoutMs)
          : [this.readWideRowHistoryRows(table, '', columnChunks, rowIds.map(
            rowId => buildRecordIdentityPredicate(rowId, identity)
          ))];
        for (const rows of currentRows) {
          const primaryKeyIndices = identity.columns.map(column => {
            const index = insertableColumns.indexOf(column.identifier);
            if (index < 0) throw new Error(`Primary-key column missing from ${table}: ${column.identifier}`);
            return index;
          });
          deletedRows.push(...rows.map(row => {
            const states = insertableColumns.map((column, index) => parseStoredCellState(
              row[index * 2],
              row[index * 2 + 1],
              `${table}.${column}`,
              { textEncoding }
            ));
            const deletedRowId = encodePrimaryKeyRecordId(
              identity.columns,
              primaryKeyIndices.map(index => states[index].value)
            );
            const rowData = Object.fromEntries(insertableColumns.map(
              (column, index) => [
                column,
                states[index].rawTextBytes ?? states[index].value
              ]
            ));
            return chargeSnapshot({
              rowId: deletedRowId,
              row: rowData,
              storageClasses: insertableColumns.map((column, index) => ({
                column,
                storageClass: states[index].storageClass
              }))
            });
          }));
        }
        assertOneRowPerIdentity(table, rowIds, deletedRows.map(row => row.rowId));
        const changesBefore = actions ? this.readTotalChanges() : 0;
        let deletedDirectly = 0;
        for (const predicate of predicates) {
          await this.executeQuery(
            `DELETE FROM ${escapeMainIdentifier(table)} WHERE ${predicate.sql}`,
            predicate.params
          );
          if (actions) deletedDirectly += this.readChangesCount();
        }
        if (actions) {
          assertDeleteChangedOnlyItsRows(table, changesBefore, this.readTotalChanges(), deletedDirectly, deletedRows.length);
        }
        await this.executeQuery(`RELEASE ${savepointName}`);
        return deletedRows;
      } catch (error) {
        await this.safeRollbackSavepoint(savepointName, 'deletePrimaryKeyRows');
        throw error;
      }
    }

    if (identity.kind !== 'rowid') {
      throw new Error(`Rowid identity cannot target WITHOUT ROWID table ${table}`);
    }

    // Snapshot and delete rowid rows under one savepoint, matching the PK path.
    const predicates = buildRecordIdentityPredicateChunks(rowIds, identity);
    const savepointName = this.createSavepointName('sp_delete_rowid_rows');
    await this.executeQuery(`SAVEPOINT ${savepointName}`);
    try {
      const actions = await this.assertDeleteHasNoUntrackedPrograms(table);
      const insertableColumns = await this.getInsertableColumnNames(table);
      if (maxUndoSnapshotBytes !== undefined) {
        this.executeWithProgressHandler(restartDeadline => this.assertDeleteSnapshotWithinBudget(
          table,
          insertableColumns,
          predicates,
          rowIds,
          true,
          maxUndoSnapshotBytes,
          'Delete',
          true,
          restartDeadline
        ), undefined, this.editStatementTimeoutMs);
      }
      const chargeSnapshot = deleteSnapshotCharger(maxUndoSnapshotBytes);
      const deletedRows: DeletedRow[] = [];
      const textEncoding = this.getCellTextEncoding();
      const columnChunks = chunkRowHistoryColumns(insertableColumns);
      const currentRows = columnChunks.length === 1
        ? this.mapInDeadlineChunks(predicates, predicate => this.queryRaw(
          `SELECT CAST(rowid AS TEXT), ` +
          `${insertableColumns.map(buildStoredCellStateProjection).join(', ')} ` +
          `FROM ${escapeMainIdentifier(table)} WHERE ${predicate.sql}`,
          predicate.params
        ).rows, this.editStatementTimeoutMs)
        : [this.readWideRowHistoryRows(table, 'CAST(rowid AS TEXT), ', columnChunks, rowIds.map(
          rowId => buildRecordIdentityPredicate(rowId, identity)
        ))];
      for (const rows of currentRows) {
        deletedRows.push(...rows.map(row => {
          const rowId = validateRowId(row[0] as RecordId | bigint);
          const states = insertableColumns.map((column, index) => parseStoredCellState(
            row[index * 2 + 1],
            row[index * 2 + 2],
            `${table}.${column}`,
            { textEncoding }
          ));
          const rowData: Record<string, CellValue> = Object.fromEntries(insertableColumns.map(
            (column, index) => [
              column,
              states[index].rawTextBytes ?? states[index].value
            ]
          ));
          return chargeSnapshot({
            rowId,
            row: rowData,
            storageClasses: insertableColumns.map((column, index) => ({
              column,
              storageClass: states[index].storageClass
            }))
          });
        }));
      }
      if (deletedRows.length !== rowIds.length) {
        throw new Error(`Cannot delete from ${table}: one or more row identities no longer exist`);
      }
      const changesBefore = actions ? this.readTotalChanges() : 0;
      let deletedDirectly = 0;
      for (const predicate of predicates) {
        await this.executeQuery(
          `DELETE FROM ${escapeMainIdentifier(table)} WHERE ${predicate.sql}`,
          predicate.params
        );
        if (actions) deletedDirectly += this.readChangesCount();
      }
      if (actions) {
        assertDeleteChangedOnlyItsRows(table, changesBefore, this.readTotalChanges(), deletedDirectly, deletedRows.length);
      }
      await this.executeQuery(`RELEASE ${savepointName}`);
      return deletedRows;
    } catch (error) {
      await this.safeRollbackSavepoint(savepointName, 'deleteRowidRows');
      throw error;
    }
  }

  /**
   * Find indexes that depend on specific columns.
   *
   * @param table - Table name
   * @param columns - Column names to check
   * @returns Array of index names that reference any of the columns
   */
  async findDependentIndexes(table: string, columns: string[]): Promise<string[]> {
    const indexQuery = `
      SELECT name, sql FROM main.sqlite_master
      WHERE type = 'index'
        AND tbl_name = ?
        AND sql IS NOT NULL
    `;
    const indexResult = await this.executeQuery(indexQuery, [table]);
    const indexes = (indexResult[0]?.rows ?? []).map(row => ({
      name: row[0] as string,
      sql: row[1] as string
    }));
    if (indexes.length === 0 || columns.length === 0) return [];

    const tableInfo = await this.executeQuery(
      `PRAGMA main.table_xinfo(${escapeIdentifier(table)})`
    );
    const tableColumns = (tableInfo[0]?.rows ?? []).map(row => row[1] as string);
    const targetColumns = resolveIndexDependencyColumns(tableColumns, columns);
    if (targetColumns.length === 0) return [];
    const suffix = crypto.randomUUID().replace(/-/g, '');
    const probeTable = `__sqlite_explorer_index_probe_${suffix}`;
    const probeIndex = `__sqlite_explorer_index_candidate_${suffix}`;
    const savepointName = this.createSavepointName('sp_index_dependencies');

    await this.executeQuery(`SAVEPOINT ${savepointName}`);
    try {
      await this.executeQuery(
        buildIndexDependencyProbeTableSql(probeTable, tableColumns)
      );
      const baselineSavepoint = this.createSavepointName('sp_index_baseline');
      await this.executeQuery(`SAVEPOINT ${baselineSavepoint}`);
      try {
        for (const column of targetColumns) {
          await this.executeQuery(
            `ALTER TABLE temp.${escapeIdentifier(probeTable)} `
            + `DROP COLUMN ${escapeIdentifier(column)}`
          );
        }
        await this.executeQuery(`ROLLBACK TO ${baselineSavepoint}`);
        await this.executeQuery(`RELEASE ${baselineSavepoint}`);
      } catch (error) {
        await this.safeRollbackSavepoint(baselineSavepoint, 'findDependentIndexBaseline');
        throw new Error('Cannot establish the index dependency probe baseline', { cause: error });
      }

      const dependentIndexes: string[] = [];
      for (const index of indexes) {
        const candidateSavepoint = this.createSavepointName('sp_index_candidate');
        await this.executeQuery(`SAVEPOINT ${candidateSavepoint}`);
        try {
          await this.executeQuery(buildIndexDependencyProbeIndexSql(
            probeTable,
            probeIndex,
            index.sql
          ));
          let isDependent = false;
          for (const column of targetColumns) {
            try {
              await this.executeQuery(
                `ALTER TABLE temp.${escapeIdentifier(probeTable)} `
                + `DROP COLUMN ${escapeIdentifier(column)}`
              );
            } catch {
              isDependent = true;
              break;
            }
          }
          await this.executeQuery(`ROLLBACK TO ${candidateSavepoint}`);
          await this.executeQuery(`RELEASE ${candidateSavepoint}`);
          if (isDependent) dependentIndexes.push(index.name);
        } catch (error) {
          await this.safeRollbackSavepoint(candidateSavepoint, 'findDependentIndex');
          throw new Error(
            `Cannot inspect dependency for index ${escapeIdentifier(index.name)}`,
            { cause: error }
          );
        }
      }

      await this.executeQuery(`ROLLBACK TO ${savepointName}`);
      await this.executeQuery(`RELEASE ${savepointName}`);
      return dependentIndexes;
    } catch (error) {
      await this.safeRollbackSavepoint(savepointName, 'findDependentIndexes');
      throw error;
    }
  }

  /**
   * Delete columns by name.
   *
   * If dropDependentIndexes is provided, those indexes will be dropped first.
   * Otherwise, deletion may fail if indexes reference the columns.
   *
   * @param table - Table name
   * @param columns - Column names to delete
   * @param dropDependentIndexes - Optional list of indexes to drop first
   */
  async deleteColumns(
    table: string,
    columns: string[],
    dropDependentIndexes?: string[],
    expectedCurrentState?: ColumnDropTableState
  ): Promise<ColumnDropTableState> {
    if (columns.length === 0) return this.readColumnDropTableState(table);

    // Use a SAVEPOINT so column drops remain atomic on their own and can also
    // participate in the outer hot-exit restore transaction.
    const savepointName = this.createSavepointName('sp_delete_columns');
    await this.executeQuery(`SAVEPOINT ${savepointName}`);
    try {
      if (expectedCurrentState) {
        const current = await this.readColumnDropTableState(table);
        assertTableSchemaStateCurrent(
          table,
          expectedCurrentState,
          current,
          'apply column deletion history',
          'since this history entry was recorded'
        );
      }
      await executeSchemaPreservingColumnDrop(
        table,
        columns,
        dropDependentIndexes,
        async sql => {
          await this.executeQuery(sql);
        }
      );
      // Capture the exact undo guard while the DDL is still rollbackable.
      const stateAfter = await this.readColumnDropTableState(table);
      await this.executeQuery(`RELEASE ${savepointName}`);
      return stateAfter;
    } catch (e) {
      await this.safeRollbackSavepoint(savepointName, 'deleteColumns');
      throw e;
    }
  }

  /**
   * Helper to resolve wildcard columns to explicit column names when using global filter.
   */
  private async resolveQueryColumns(table: string, columns: string[] | undefined, globalFilter: string | undefined): Promise<string[] | undefined> {
    if (globalFilter && (!columns || (columns.length === 1 && columns[0] === '*'))) {
      const tableInfo = await this.getTableInfo(table);
      return tableInfo.map(c => c.identifier);
    }
    return columns;
  }

  /** Discover table identity while allowing callers that also read views. */
  private async findTableIdentity(table: string): Promise<TableIdentity | undefined> {
    const metadata = await this.executeQuery(
      `SELECT "type", "wr" FROM pragma.pragma_table_list ` +
      `WHERE "schema" = 'main' AND "name" = ? LIMIT 1`,
      [table]
    );
    if ((metadata[0]?.rows.length ?? 0) === 0) return undefined;
    const kind = classifyTableIdentity(metadata[0].rows[0][0], metadata[0].rows[0][1]);
    if (!kind) return undefined;
    if (kind === 'rowid') return { kind: 'rowid' };

    const columns = primaryKeyColumnsFromTableInfo(await this.getTableInfo(table));
    if (columns.length === 0) {
      throw new Error(`WITHOUT ROWID table ${table} has no declared primary key`);
    }
    return { kind: 'primaryKey', columns };
  }

  /** Resolve the declared identity without trusting a client-supplied PK token. */
  private async resolveTableIdentity(table: string): Promise<TableIdentity> {
    const identity = await this.findTableIdentity(table);
    if (!identity) throw new Error(`Table not found: ${table}`);
    if (identity.kind === 'rowid') {
      const authority = await this.executeQuery(ROWID_TABLE_AUTHORITY_SQL, [table, table]);
      if ((authority[0]?.rows.length ?? 0) !== 1) {
        throw new Error(
          `Table ${table} is read-only because a declared "rowid" column ` +
          `shadows SQLite's intrinsic row identity`
        );
      }
    }
    return identity;
  }

  /** Read rows with sql.js BigInt transport retained for identity/history. */
  private queryRaw(sql: string, params: readonly CellValue[] = []): {
    headers: string[];
    rows: Array<Array<CellValue | bigint>>;
  } {
    this.restorePendingExportPragmas();
    const { statement, owned } = this.historyStatements
      ? this.prepareHistoryStatement(sql, params)
      : { statement: this.instance.prepare(sql, normalizeWasmBindParams(params)), owned: true };
    try {
      const headers = statement.getColumnNames();
      const rows: Array<Array<CellValue | bigint>> = [];
      while (statement.step()) {
        const row = statement.get(null, { useBigInt: true });
        if (row) rows.push(row);
      }
      return { headers, rows };
    } finally {
      if (owned) statement.free();
    }
  }

  private readTotalChanges(): number {
    return parseTotalChanges(this.queryRaw('SELECT total_changes()').rows[0]?.[0]);
  }

  private readChangesCount(): number {
    const raw = this.queryRaw('SELECT changes()').rows[0]?.[0];
    const changes = typeof raw === 'bigint' ? Number(raw) : raw;
    if (!Number.isSafeInteger(changes) || Number(changes) < 0) {
      throw new Error('SQLite returned an invalid changes() count');
    }
    return Number(changes);
  }

  private async assertCellPriorWithinEditLimit(
    table: string,
    rowId: RecordId,
    column: string,
    editLimitBytes: number
  ): Promise<void> {
    const metadata = await this.getCellMetadata({ table, rowId, column });
    if (
      (metadata.storageClass === 'text' || metadata.storageClass === 'blob')
      && metadata.byteLength > editLimitBytes
    ) {
      throw new OversizedCellReplacementRequiredError(
        table,
        column,
        metadata.storageClass,
        metadata.byteLength,
        editLimitBytes
      );
    }
  }

  private async assertBatchPriorsWithinEditLimit(
    table: string,
    updates: readonly CellUpdate[],
    editLimitBytes: number,
    identity: TableIdentity
  ): Promise<void> {
    // One metadata query per column and identity chunk. Only a refusal checks
    // cell by cell, so the error names the first oversized cell in request order.
    const queries = buildBatchPriorLimitQueries(table, updates, editLimitBytes, identity);
    const refused: Array<{ query: (typeof queries)[number]; rows: unknown[][] }> = [];
    for (const query of queries) {
      const rows = (await this.executeQuery(query.sql, query.params))[0]?.rows ?? [];
      if (rows.length > 0) refused.push({ query, rows });
    }
    if (refused.length === 0) return;
    const seen = new Set<string>();
    for (const update of updates) {
      const key = `${String(update.rowId)}\0${update.column}`;
      if (seen.has(key)) continue;
      seen.add(key);
      await this.assertCellPriorWithinEditLimit(
        table,
        update.rowId,
        update.column,
        editLimitBytes
      );
    }
    assertBatchPriorLimitResult(table, refused[0].query, refused[0].rows, editLimitBytes);
  }

  private async assertRowIdBatchPriorsWithinEditLimit(
    table: string,
    updates: readonly CellUpdate[],
    editLimitBytes: number
  ): Promise<void> {
    const queries = buildBatchPriorLimitQueries(table, updates, editLimitBytes);
    for (const query of queries) {
      const result = await this.executeQuery(query.sql, query.params);
      assertBatchPriorLimitResult(
        table,
        query,
        result[0]?.rows ?? [],
        editLimitBytes
      );
    }
  }

  private async assertBatchHistoryWithinBudget(
    table: string,
    updates: readonly CellUpdate[],
    identity: TableIdentity,
    maxPriorValueBytes: number
  ): Promise<void> {
    const preflight = buildBatchHistorySizePreflight(table, updates, identity);
    const resultRows: Array<readonly unknown[] | undefined> = [];
    for (const query of preflight.queries) {
      const result = await this.executeQuery(query.sql, query.params);
      resultRows.push(result[0]?.rows[0]);
    }
    assertBatchHistoryFitsUndoBudget({
      table,
      preflight,
      resultRows,
      maxPriorValueBytes
    });
  }

  /**
   * Columns SQLite permits in an INSERT; generated columns have hidden 2/3.
   * FTS3, FTS4 and FTS5 declare a hidden column named like the table: a
   * command column, not data (FTS5 reads it as a changing integer, and
   * writing it runs a command). Their docid is FTS3/4's rowid alias, which
   * SQLite refuses to write beside the rowid, and rank is FTS5's per-query
   * score. Other hidden columns, such as FTS4's language column, are data.
   */
  private async getInsertableColumnNames(table: string): Promise<string[]> {
    const result = await this.executeQuery(
      "SELECT name FROM pragma.pragma_table_xinfo(?1, 'main') WHERE hidden NOT IN (2, 3) " +
      "AND NOT (hidden = 1 AND (name = ?1 COLLATE NOCASE OR name COLLATE NOCASE IN ('docid', 'rank')) " +
      "AND EXISTS (SELECT 1 FROM pragma.pragma_table_xinfo(?1, 'main') WHERE hidden = 1 AND name = ?1 COLLATE NOCASE)) " +
      'ORDER BY cid',
      [table]
    );
    return (result[0]?.rows ?? []).map(row => {
      if (typeof row[0] !== 'string') {
        throw new Error(`SQLite returned invalid column metadata for ${table}`);
      }
      return row[0];
    });
  }

  private assertDeleteSnapshotWithinBudget(
    table: string,
    insertableColumns: readonly string[],
    predicates: ReturnType<typeof buildRecordIdentityPredicateChunks>,
    rowIds: readonly RecordId[],
    includeSyntheticRowId: boolean,
    maxSnapshotBytes: number,
    operation: 'Delete' | 'Insert' = 'Delete',
    sharedStorageClassLists = false,
    restartDeadline?: () => void
  ): void {
    const valueColumns = deleteSnapshotValueColumns(
      insertableColumns,
      includeSyntheticRowId
    );
    let rowCount = 0;
    let valueBytes = 0;
    // The distinct lists of each chunk, added: at least the entry's, so a
    // delete whose lists alone pass the budget is refused before its rows
    // are read. A list in several chunks counts once per chunk.
    let storageClassLists = 0;
    for (const predicate of predicates) {
      // A caller that holds the deadline gives each chunk its own.
      restartDeadline?.();
      const query = buildDeleteSnapshotSizeQuery(table, valueColumns, predicate);
      const result = this.queryRaw(query.sql, query.params);
      const chunk = parseDeleteSnapshotSizeRow(result.rows[0]);
      rowCount += chunk.rowCount;
      valueBytes += chunk.valueBytes;
      storageClassLists += chunk.storageClassLists;
    }
    assertDeleteSnapshotFitsUndoBudget({
      table,
      insertableColumns,
      includeSyntheticRowId,
      rowIds,
      rowCount,
      valueBytes,
      maxSnapshotBytes,
      operation,
      storageClassListCount: sharedStorageClassLists ? storageClassLists : undefined
    });
  }

  /**
   * The rows `SELECT ${prefix}<stored-cell projections>` returns for these
   * identities, on a table too wide for one SELECT: each identity is read
   * alone, in column chunks that join by position because an identity names
   * at most one row. A missing or ambiguous identity yields no row, which the
   * caller's row count refuses as it would the one-SELECT read.
   */
  private readWideRowHistoryRows(
    table: string,
    prefix: string,
    columnChunks: readonly string[][],
    identities: readonly RecordIdentityPredicate[]
  ): Array<Array<CellValue | bigint>> {
    return this.withHistoryStatements(() => this.mapInDeadlineChunks(identities, identity => {
      const chunks = columnChunks.map((columns, index) => this.queryRaw(
        `SELECT ${index === 0 ? prefix : ''}${columns.map(buildStoredCellStateProjection).join(', ')} ` +
        `FROM ${escapeMainIdentifier(table)} WHERE ${identity.sql} LIMIT 2`,
        identity.params
      ).rows);
      return chunks.every(rows => rows.length === 1) ? [chunks.flatMap(rows => rows[0])] : [];
    }, this.editStatementTimeoutMs).flat());
  }

  private readRowHistorySnapshot(
    table: string,
    identity: TableIdentity,
    rowId: RecordId,
    insertableColumns: readonly string[],
    textEncoding: CellTextEncoding = this.getCellTextEncoding()
  ): DeletedRow {
    const predicate = buildRecordIdentityPredicate(rowId, identity);
    // Each chunk reads the one row the identity names, so the chunks join by position.
    const chunks = chunkRowHistoryColumns(insertableColumns).map(columns => this.queryRaw(
      `SELECT ${columns.map(buildStoredCellStateProjection).join(', ')} FROM ${escapeMainIdentifier(table)} ` +
      `WHERE ${predicate.sql} LIMIT 2`,
      predicate.params
    ).rows);
    if (chunks.some(rows => rows.length !== 1)) throw new RowHistoryConflictError(table);
    const values = chunks.flatMap(rows => rows[0]);
    const states = insertableColumns.map((column, index) => parseStoredCellState(
      values[index * 2],
      values[index * 2 + 1],
      `${table}.${column}`,
      { textEncoding }
    ));
    const row = Object.fromEntries(insertableColumns.map(
      (column, index) => [
        column,
        states[index].rawTextBytes ?? states[index].value
      ]
    ));
    return {
      rowId,
      row,
      storageClasses: insertableColumns.map((column, index) => ({
        column,
        storageClass: states[index].storageClass
      }))
    };
  }

  private async captureInsertedRowHistory(
    table: string,
    identity: TableIdentity,
    rowId: RecordId,
    maxUndoSnapshotBytes?: number
  ): Promise<DeletedRow> {
    const insertableColumns = await this.getInsertableColumnNames(table);
    return this.executeWithProgressHandler(restartDeadline => {
      if (maxUndoSnapshotBytes !== undefined) {
        this.assertDeleteSnapshotWithinBudget(
          table,
          insertableColumns,
          [buildRecordIdentityPredicate(rowId, identity)],
          [rowId],
          identity.kind === 'rowid',
          maxUndoSnapshotBytes,
          'Insert'
        );
        restartDeadline();
      }
      return this.readRowHistorySnapshot(table, identity, rowId, insertableColumns);
    }, undefined, this.editStatementTimeoutMs);
  }

  private readPrimaryKeyRecordId(
    table: string,
    identity: Extract<TableIdentity, { kind: 'primaryKey' }>,
    predicate: { sql: string; params: CellValue[] },
    missingRowError?: Error,
    textEncoding: CellTextEncoding = this.getCellTextEncoding()
  ): RecordId {
    const result = this.queryRaw(
      `SELECT ${buildByteFaithfulPrimaryKeyProjection(identity)} ` +
      `FROM ${escapeMainIdentifier(table)} WHERE ${predicate.sql} LIMIT 2`,
      predicate.params
    );
    if (result.rows.length === 0) {
      throw missingRowError ?? new Error(`Updated row in ${table} no longer exists`);
    }
    if (result.rows.length !== 1) {
      throw new Error(`Primary-key identity for ${table} matched more than one row`);
    }
    return encodeByteFaithfulPrimaryKeyRecordId(
      identity,
      result.rows[0],
      textEncoding,
      `Cannot resolve updated identity in ${table}`
    );
  }

  private async readRowIdAliasColumn(table: string): Promise<string | undefined> {
    const result = await this.executeQuery(ROWID_ALIAS_COLUMN_SQL, [table]);
    return parseRowIdAliasColumn(result[0]?.rows ?? [], table);
  }

  /** Refuses triggers; returns whether an ON UPDATE SET NULL or SET DEFAULT action can change other rows. */
  private async assertUpdateHasNoTargetTableTriggerWrites(
    table: string,
    columns: readonly string[],
    hasIntrinsicRowId: boolean = true
  ): Promise<boolean> {
    const rootPageResult = await this.executeQuery(MAIN_TABLE_ROOT_PAGE_SQL, [table]);
    const rootPage = parseMainTableRootPage(rootPageResult[0]?.rows ?? [], table);
    const result = await this.executeQuery(
      buildUpdateTriggerProbeSql(table, columns, hasIntrinsicRowId),
      hasIntrinsicRowId ? [0] : []
    );
    return assertNoApplicableUpdateTriggerTargetWrites(
      table,
      rootPage,
      result[0]?.rows ?? [],
      hasIntrinsicRowId ? 'rowid' : 'primary-key'
    ).setsChildKeys;
  }

  private async assertInsertHasNoUntrackedPrograms(
    table: string,
    columns: readonly string[]
  ): Promise<void> {
    const result = await this.executeQuery(buildInsertTriggerProbeSql(table, columns));
    assertNoUntrackedMutationPrograms('INSERT', table, result[0]?.rows ?? []);
  }

  /** Refuses DELETE triggers; returns whether a foreign-key action can change other rows. */
  private async assertDeleteHasNoUntrackedPrograms(table: string): Promise<boolean> {
    const result = await this.executeQuery(buildDeleteTriggerProbeSql(table));
    return assertNoUntrackedMutationPrograms('DELETE', table, result[0]?.rows ?? []);
  }

  /** Resolve the post-update rowid while the caller's savepoint is still open. */
  private readUpdatedRowId(
    table: string,
    aliasColumn: string | undefined,
    previousRowId: RecordId,
    updatedColumn: string | undefined,
    updatedValue: CellValue | undefined
  ): RecordId {
    const aliasWasUpdated = aliasColumn !== undefined
      && updatedColumn !== undefined
      && sqliteIdentifiersEqual(aliasColumn, updatedColumn);
    const predicateColumn = aliasWasUpdated ? escapeIdentifier(aliasColumn) : 'rowid';
    const candidate = aliasWasUpdated ? updatedValue : previousRowId;
    const result = this.executeWithProgressHandler(() => this.queryRaw(
      `SELECT CAST(rowid AS TEXT) FROM ${escapeMainIdentifier(table)} ` +
      `WHERE ${predicateColumn} = ? LIMIT 2`,
      [candidate ?? null]
    ), undefined, this.editStatementTimeoutMs);
    if (result.rows.length === 0) {
      throw unresolvableTriggeredRowIdUpdateError(table);
    }
    if (result.rows.length !== 1) {
      throw new Error(`Rowid identity for ${table} matched more than one row`);
    }
    return validateRowId(result.rows[0][0] as RecordId);
  }

  /** Preserve per-cell UPDATE semantics while carrying a changed rowid forward. */
  private async updateRowIdAliasCellBatchWithinSavepoint(
    table: string,
    aliasColumn: string,
    updates: CellUpdate[],
    editLimitBytes: number,
    isHistoryReplay: boolean
  ): Promise<CellUpdateResult[]> {
    const updatesByRow = new Map<RecordId, CellUpdate[]>();
    for (const update of updates) {
      const rowId = validateRowId(update.rowId);
      const rowUpdates = updatesByRow.get(rowId) ?? [];
      rowUpdates.push({ ...update, rowId });
      updatesByRow.set(rowId, rowUpdates);
    }

    const results: CellUpdateResult[] = [];
    const textEncoding = this.getCellTextEncoding();
    for (const [rowId, rowUpdates] of updatesByRow) {
      const columns = [...new Set(rowUpdates.map(update => update.column))];
      if (columns.length !== rowUpdates.length) {
        throw new Error(`Batch update for ${table} contains the same column more than once`);
      }
      const current = this.queryRaw(
        `SELECT ${columns.map(buildStoredCellStateProjection).join(', ')} ` +
        `FROM ${escapeMainIdentifier(table)} WHERE rowid = ? LIMIT 2`,
        [rowId]
      );
      if (current.rows.length !== 1) {
        throw new Error(`Cannot update ${table}: row identity no longer exists`);
      }

      const preparedUpdates = rowUpdates.map((update, index) => {
        const priorState = parseStoredCellState(
          current.rows[0][index * 2],
          current.rows[0][index * 2 + 1],
          `${table}.${update.column}`,
          { textEncoding }
        );
        const priorValue = priorState.value;
        const prepared = prepareCellUpdateForStorage(
          update.value,
          priorValue,
          update.operation ?? 'set'
        );
        const storedValue = prepared.operation === 'json_patch'
          ? this.applyJsonPatchValue(priorValue, prepared.value)
          : prepared.value;
        if (!isHistoryReplay && prepared.operation === 'json_patch') {
          assertCellValueWithinEditLimit(storedValue, editLimitBytes);
        }
        return { update, priorValue, priorState, prepared, storedValue };
      });
      let newRowId = rowId;
      for (const preparedUpdate of preparedUpdates) {
        const escapedColumn = escapeIdentifier(preparedUpdate.update.column);
        const useNativePatch = preparedUpdate.prepared.operation === 'json_patch'
          && this.hasJsonPatch;
        const storedBindValue = useNativePatch
          ? (typeof preparedUpdate.prepared.value === 'string'
              ? preparedUpdate.prepared.value
              : JSON.stringify(preparedUpdate.prepared.value))
          : preparedUpdate.storedValue;
        const expression = useNativePatch
          ? `json_patch(COALESCE(${escapedColumn}, '{}'), ?)`
          : wasmBindPlaceholder(preparedUpdate.storedValue);
        await this.executeQuery(
          `UPDATE OR ABORT ${escapeMainIdentifier(table)} SET ${escapedColumn} = ${expression} ` +
          'WHERE rowid = ?',
          [storedBindValue, newRowId]
        );
        if (this.readChangesCount() !== 1) {
          throw new Error(`Cannot update ${table}: row identity no longer exists`);
        }
        newRowId = this.readUpdatedRowId(
          table,
          aliasColumn,
          newRowId,
          preparedUpdate.update.column,
          preparedUpdate.storedValue
        );
      }
      const post = this.queryRaw(
        `SELECT ${columns.map(buildStoredCellStateProjection).join(', ')} ` +
        `FROM ${escapeMainIdentifier(table)} WHERE rowid = ? LIMIT 2`,
        [newRowId]
      );
      if (post.rows.length !== 1) {
        throw unresolvableTriggeredRowIdUpdateError(table);
      }
      for (const [index, preparedUpdate] of preparedUpdates.entries()) {
        results.push({
          rowId,
          newRowId,
          columnName: preparedUpdate.update.column,
          priorValue: preparedUpdate.priorValue,
          newValue: preparedUpdate.prepared.value,
          priorState: preparedUpdate.priorState,
          postState: parseStoredCellState(
            post.rows[0][index * 2],
            post.rows[0][index * 2 + 1],
            `${table}.${preparedUpdate.update.column}`,
            { textEncoding }
          ),
          operation: preparedUpdate.prepared.operation
        });
      }
    }
    return results;
  }

  private applyJsonPatchValue(currentValue: CellValue, patch: CellValue): string {
    if (this.hasJsonPatch) {
      const patchText = typeof patch === 'string' ? patch : JSON.stringify(patch);
      const value = this.queryRaw(
        `SELECT json_patch(COALESCE(?, '{}'), ?)`,
        [currentValue, patchText]
      ).rows[0]?.[0];
      if (typeof value !== 'string') {
        throw new Error('SQLite returned an invalid json_patch result');
      }
      return value;
    }
    const currentObject = parseJsonValueForPatching(currentValue, 'updateCellBatch');
    const patchObject = typeof patch === 'string' ? JSON.parse(patch) : patch;
    return JSON.stringify(applyMergePatch(currentObject, patchObject));
  }

  /** PK batches update each row once so changing any key member cannot stale later writes. */
  private async updatePrimaryKeyCellBatch(
    table: string,
    identity: Extract<TableIdentity, { kind: 'primaryKey' }>,
    updates: CellUpdate[],
    maxEditValueBytes?: number,
    historyReplayToken?: typeof HISTORY_REPLAY_EDIT_TOKEN
  ): Promise<CellUpdateResult[]> {
    const isHistoryReplay = historyReplayToken === HISTORY_REPLAY_EDIT_TOKEN;
    const editLimitBytes = isHistoryReplay
      ? 0
      : assertCellValuesWithinEditLimit(
          updates.map(update => update.value),
          maxEditValueBytes
        );
    const savepointName = this.createSavepointName('sp_update_pk_batch');
    await this.executeQuery(`SAVEPOINT ${savepointName}`);
    try {
      const setsChildKeys = await this.assertUpdateHasNoTargetTableTriggerWrites(
        table,
        updates.map(update => update.column),
        false
      );
      const changesBefore = setsChildKeys ? this.readTotalChanges() : 0;
      // Metadata-only preflight must run before the established full prior-value
      // SELECT below. Normal bounded edits retain the same SAVEPOINT and update path.
      if (!isHistoryReplay && maxEditValueBytes !== undefined) {
        await this.assertBatchPriorsWithinEditLimit(table, updates, editLimitBytes, identity);
      }
      const updatesByRow = new Map<RecordId, CellUpdate[]>();
      for (const update of updates) {
        const rowUpdates = updatesByRow.get(update.rowId) ?? [];
        rowUpdates.push(update);
        updatesByRow.set(update.rowId, rowUpdates);
      }

      const results: CellUpdateResult[] = [];
      const textEncoding = this.getCellTextEncoding();
      // The call compiles each statement once, and each row restarts the
      // deadline, as when its UPDATE was its own call.
      this.withHistoryStatements(() => this.mapInDeadlineChunks([...updatesByRow], ([rowId, rowUpdates]) => {
        const oldPredicate = buildRecordIdentityPredicate(rowId, identity);
        const columns = [...new Set(rowUpdates.map(update => update.column))];
        if (columns.length !== rowUpdates.length) {
          throw new Error(`Batch update for ${table} contains the same column more than once`);
        }
        const current = this.queryRaw(
          `SELECT ${columns.map(buildStoredCellStateProjection).join(', ')} ` +
          `FROM ${escapeMainIdentifier(table)} WHERE ${oldPredicate.sql} LIMIT 2`,
          oldPredicate.params
        );
        if (current.rows.length !== 1) {
          throw new Error(`Cannot update ${table}: row identity no longer exists`);
        }

        const preparedUpdates = rowUpdates.map((update, index) => {
          const priorState = parseStoredCellState(
            current.rows[0][index * 2],
            current.rows[0][index * 2 + 1],
            `${table}.${update.column}`,
            { textEncoding }
          );
          const priorValue = priorState.value;
          const prepared = prepareCellUpdateForStorage(
            update.value,
            priorValue,
            update.operation ?? 'set'
          );
          const storedValue = prepared.operation === 'json_patch'
            ? this.applyJsonPatchValue(priorValue, prepared.value)
            : prepared.value;
          if (!isHistoryReplay && prepared.operation === 'json_patch') {
            // A bounded merge-patch can still create an oversized stored value.
            // Validate the result while the row is still protected by the savepoint.
            assertCellValueWithinEditLimit(storedValue, editLimitBytes);
          }
          return { update, priorValue, priorState, prepared, storedValue };
        });

        const setClause = preparedUpdates.map(({ update, storedValue }) => (
          `${escapeIdentifier(update.column)} = ${wasmBindPlaceholder(storedValue)}`
        )).join(', ');
        this.runHistoryStatement(
          `UPDATE OR ABORT ${escapeMainIdentifier(table)} SET ${setClause} WHERE ${oldPredicate.sql}`,
          [
            ...preparedUpdates.map(update => update.storedValue),
            ...oldPredicate.params
          ]
        );
        if (this.readChangesCount() !== 1) {
          throw new Error(`Cannot update ${table}: row identity no longer exists`);
        }

        const primaryKeyReplacements: Array<{ column: string; value: CellValue }> = [];
        for (const preparedUpdate of preparedUpdates) {
          const keyIndex = identity.columns.findIndex(
            keyColumn => keyColumn.identifier === preparedUpdate.update.column
          );
          if (keyIndex >= 0) {
            primaryKeyReplacements.push({
              column: preparedUpdate.update.column,
              value: preparedUpdate.storedValue
            });
          }
        }
        const candidateId = replacePrimaryKeyRecordIdValues(
          rowId,
          identity,
          primaryKeyReplacements
        );
        const newRowId = this.readPrimaryKeyRecordId(
          table,
          identity,
          buildRecordIdentityPredicate(
            candidateId,
            identity,
            primaryKeyReplacements.map(replacement => replacement.column)
          ),
          unresolvableTriggeredPrimaryKeyUpdateError(table),
          textEncoding
        );
        const newPredicate = buildRecordIdentityPredicate(newRowId, identity);
        const post = this.queryRaw(
          `SELECT ${columns.map(buildStoredCellStateProjection).join(', ')} ` +
          `FROM ${escapeMainIdentifier(table)} WHERE ${newPredicate.sql} LIMIT 2`,
          newPredicate.params
        );
        if (post.rows.length !== 1) {
          throw unresolvableTriggeredPrimaryKeyUpdateError(table);
        }
        for (const [index, preparedUpdate] of preparedUpdates.entries()) {
          results.push({
            rowId,
            newRowId,
            columnName: preparedUpdate.update.column,
            priorValue: preparedUpdate.priorValue,
            newValue: preparedUpdate.prepared.value,
            priorState: preparedUpdate.priorState,
            postState: parseStoredCellState(
              post.rows[0][index * 2],
              post.rows[0][index * 2 + 1],
              `${table}.${preparedUpdate.update.column}`,
              { textEncoding }
            ),
            operation: preparedUpdate.prepared.operation
          });
        }
      }));

      // Each row's UPDATE above changed exactly that row.
      if (setsChildKeys) assertUpdateChangedOnlyItsRows(table, changesBefore, this.readTotalChanges(), updatesByRow.size, updatesByRow.size);
      await this.executeQuery(`RELEASE ${savepointName}`);
      return results;
    } catch (error) {
      await this.safeRollbackSavepoint(savepointName, 'updatePrimaryKeyCellBatch');
      throw error;
    }
  }

  /**
   * Create a new table.
   */
  async createTable(
    table: string,
    columns: ColumnDefinition[],
    options?: import('../../types').CreateTableOptions
  ): Promise<ColumnDropTableState> {
    const sql = buildCreateTableSql(table, columns, options);
    const savepointName = this.createSavepointName('sp_create_table');
    await this.executeQuery(`SAVEPOINT ${savepointName}`);
    try {
      const dependenciesBefore = await this.captureViewDependencySnapshot();
      await this.executeQuery(sql);
      assertNoNewBrokenSchemaDependencies(
        dependenciesBefore,
        await this.captureViewDependencySnapshot()
      );
      const stateAfter = await this.readColumnDropTableState(table);
      await this.executeQuery(`RELEASE ${savepointName}`);
      return stateAfter;
    } catch (error) {
      await this.safeRollbackSavepoint(savepointName, 'createTable');
      throw error;
    }
  }

  /** Read a view and every INSTEAD OF trigger SQLite associates with it. */
  private async findViewDefinition(
    view: string,
    allowUnparsed: boolean
  ): Promise<ViewDefinition | null> {
    const viewResult = await this.executeQuery(
      "SELECT sql FROM main.sqlite_schema WHERE type = 'view' AND name = ?",
      [view]
    );
    const createSql = viewResult[0]?.rows[0]?.[0];
    if (typeof createSql !== 'string') {
      return null;
    }

    const triggerRows: CellValue[][][] = [];
    for (const source of VIEW_TRIGGER_SCHEMA_QUERIES) {
      const result = await this.executeQuery(source.sql, source.params(view));
      triggerRows.push(result[0]?.rows ?? []);
    }
    const {
      triggers,
      ambiguousTemporaryTriggerNames,
      unqualifiedTemporaryTriggers
    } = mapViewTriggerRows(
      view,
      triggerRows
    );
    if (unqualifiedTemporaryTriggers.length > 0) {
      const columnsResult = await this.executeQuery(
        "SELECT name FROM pragma.pragma_table_xinfo(?, 'main') ORDER BY cid",
        [view]
      );
      const writableColumns = (columnsResult[0]?.rows ?? []).map(row => {
        if (typeof row[0] !== 'string') {
          throw new Error(`SQLite returned invalid view column metadata for ${view}`);
        }
        return row[0];
      });
      for (const trigger of unqualifiedTemporaryTriggers) {
        // A same-named persistent trigger makes EXPLAIN's program marker
        // schema-ambiguous even if the DML itself compiles.
        if (triggers.some(candidate => (
          !candidate.temporary
          && sqliteIdentifiersEqual(candidate.identifier, trigger.identifier)
        ))) {
          ambiguousTemporaryTriggerNames.push(trigger.identifier);
          continue;
        }
        try {
          const validationSql = buildStoredTriggerValidationSql(
            trigger.sql,
            'main',
            view,
            writableColumns
          );
          if (validationSql === undefined) {
            ambiguousTemporaryTriggerNames.push(trigger.identifier);
            continue;
          }
          const probe = await this.executeQuery(validationSql);
          if (explainIncludesTriggerProgram(probe[0]?.rows ?? [], trigger.identifier)) {
            triggers.push({
              ...trigger,
              sql: qualifyMainTriggerTargetSql(trigger.sql, trigger.identifier)
            });
          }
        } catch {
          // Failure to compile may be caused by the candidate main trigger or
          // by another broken program. Either way ownership is not provable.
          ambiguousTemporaryTriggerNames.push(trigger.identifier);
        }
      }
    }

    let selectSql: string;
    let columnListSql: string | undefined;
    try {
      selectSql = extractViewSelectSql(createSql);
      columnListSql = await viewColumnListToKeep(
        extractViewColumnListSql(createSql),
        () => this.readViewColumnNames(view)
      );
    } catch (err) {
      if (!allowUnparsed) throw err;
      // Dropping depends only on the schema object name. Preserve opaque raw SQL
      // for history and let SQLite remain authoritative if it is replayed.
      selectSql = '';
    }
    return {
      identifier: view,
      sql: createSql,
      selectSql,
      columnListSql,
      triggers,
      ...(ambiguousTemporaryTriggerNames.length > 0
        ? { ambiguousTemporaryTriggerNames }
        : {})
    };
  }

  private async readViewDefinition(view: string, allowUnparsed: boolean): Promise<ViewDefinition> {
    const definition = await this.findViewDefinition(view, allowUnparsed);
    if (!definition) throw new Error(`View not found: ${view}`);
    return definition;
  }

  async getViewDefinition(view: string): Promise<ViewDefinition> {
    // The in-memory schema cannot detect a different writer's file change.
    // Refuse the draft before DDL, without discarding unrelated unsaved edits.
    try {
      if (this.memorySource) {
        const fs = getNodeFs();
        if (!fs) throw new Error('Cannot verify the database source file');
        await this.followMemorySource(fs);
        assertDatabaseFileGenerationCurrent(fs, this.memorySource);
      }
      this.pagedState?.assertBaseUnchanged?.();
    } catch (error) {
      throw new Error(VIEW_SOURCE_CHANGED_MESSAGE, { cause: error });
    }
    return this.readViewDefinition(view, false);
  }

  /** Snapshot schema validity on this connection and therefore in the caller's savepoint. */
  private captureViewDependencySnapshot(): Promise<SchemaDependencySnapshot> {
    return captureSchemaDependencySnapshot({
      queryRows: async (sql, params) => (
        (await this.executeQuery(sql, params))[0]?.rows ?? []
      ),
      compileStatements: async statements => statements.map(sql => {
        try {
          this.compileSingleStatement(sql);
          return undefined;
        } catch (error) {
          return error instanceof Error ? error.message : String(error);
        }
      })
    });
  }

  /** Resolve the installed view state once so validate and preview enforce identical intent rules. */
  private async resolveExistingViewForIntent(
    view: string,
    intent: ViewDefinitionIntent
  ): Promise<ExistingViewForIntent> {
    const result = await this.executeQuery(
      "SELECT sql FROM main.sqlite_schema WHERE type = 'view' AND name = ?",
      [view]
    );
    const row = result[0]?.rows[0];
    assertViewDefinitionIntent(view, row !== undefined, intent);
    const storedSql = row?.[0];
    return {
      storedSql,
      columnListSql: typeof storedSql === 'string'
        ? await viewColumnListToKeep(extractViewColumnListSql(storedSql), () => this.readViewColumnNames(view))
        : undefined
    };
  }

  /** The view's column names as SQLite reports them. */
  private async readViewColumnNames(view: string): Promise<string[]> {
    const rows = (await this.executeQuery(VIEW_COLUMN_NAMES_SQL, [view]))[0]?.rows ?? [];
    return rows.map(row => {
      if (typeof row[0] !== 'string') throw new Error(`SQLite returned invalid view column metadata for ${view}`);
      return row[0];
    });
  }

  async validateViewDefinition(
    view: string,
    selectSql: string,
    intent: ViewDefinitionIntent = 'edit'
  ): Promise<void> {
    assertUsableSqlIdentifier(view, 'View name');
    if (this.readOnlyMode) {
      throw new Error('View validation is unavailable because the database is read-only');
    }
    const body = normalizeViewSelectSql(selectSql);
    const { storedSql: existingSql, columnListSql } =
      await this.resolveExistingViewForIntent(view, intent);
    const savepointName = this.createSavepointName('sp_validate_view');
    await this.executeQuery(`SAVEPOINT ${savepointName}`);
    try {
      const dependenciesBefore = await this.captureViewDependencySnapshot();
      if (typeof existingSql === 'string') {
        this.runSingleStatement(`DROP VIEW ${escapeMainViewIdentifier(view)}`);
      }
      this.runSingleStatement(buildCreateViewSql(view, body, columnListSql));
      this.compileSingleStatement(`EXPLAIN SELECT * FROM ${escapeMainViewIdentifier(view)}`);
      assertNoNewBrokenSchemaDependencies(
        dependenciesBefore,
        await this.captureViewDependencySnapshot()
      );
      // Successful validation is deliberately non-mutating.
      await this.executeQuery(`ROLLBACK TO ${savepointName}`);
      await this.executeQuery(`RELEASE ${savepointName}`);
    } catch (err) {
      await this.safeRollbackSavepoint(savepointName, 'validateViewDefinition');
      throw normalizeViewDefinitionError(err, view, body);
    }
  }

  async previewViewDefinition(
    view: string,
    selectSql: string,
    limit: number = 50,
    intent: ViewDefinitionIntent = 'edit',
    cancellation?: WasmQueryCancellation
  ): Promise<QueryResultSet> {
    assertUsableSqlIdentifier(view, 'View name');
    const body = normalizeViewSelectSql(selectSql);
    const boundedLimit = Math.max(1, Math.min(100, Math.trunc(limit) || 50));
    const { storedSql: existingSql, columnListSql } =
      await this.resolveExistingViewForIntent(view, intent);

    if (this.readOnlyMode) {
      // Read-only documents cannot run disposable schema DDL. A target-named
      // CTE still shadows ordinary unqualified references to the installed
      // view and preserves explicit output names; writable previews below use
      // the exact CREATE VIEW context and also catch schema-qualified cycles.
      const previewSource = escapeIdentifier(view);
      if (columnListSql) {
        return this.executeSingleQuery(
          `WITH ${previewSource} ${columnListSql} AS (${body}\n) ` +
          `SELECT * FROM ${previewSource} LIMIT ${boundedLimit}`,
          cancellation,
          boundedLimit
        );
      }
      return this.executeSingleQuery(
        `WITH ${previewSource} AS (${body}\n) ` +
        `SELECT * FROM ${previewSource} LIMIT ${boundedLimit}`,
        cancellation,
        boundedLimit
      );
    }

    const savepointName = this.createSavepointName('sp_preview_view');
    await this.executeQuery(`SAVEPOINT ${savepointName}`);
    try {
      const dependenciesBefore = await this.captureViewDependencySnapshot();
      if (typeof existingSql === 'string') {
        this.runSingleStatement(`DROP VIEW ${escapeMainViewIdentifier(view)}`);
      }
      this.runSingleStatement(buildCreateViewSql(view, body, columnListSql));
      this.compileSingleStatement(`EXPLAIN SELECT * FROM ${escapeMainViewIdentifier(view)}`);
      assertNoNewBrokenSchemaDependencies(
        dependenciesBefore,
        await this.captureViewDependencySnapshot()
      );
      const result = this.executeSingleQuery(
        `SELECT * FROM ${escapeMainViewIdentifier(view)} LIMIT ${boundedLimit}`,
        cancellation,
        boundedLimit
      );
      await this.executeQuery(`ROLLBACK TO ${savepointName}`);
      await this.executeQuery(`RELEASE ${savepointName}`);
      return result;
    } catch (err) {
      await this.safeRollbackSavepoint(savepointName, 'previewViewDefinition');
      throw normalizeViewDefinitionError(err, view, body);
    }
  }

  async createView(view: string, selectSql: string): Promise<ViewDefinition> {
    assertUsableSqlIdentifier(view, 'View name');
    this.assertWritableMutation('View creation');
    const body = normalizeViewSelectSql(selectSql);
    const savepointName = this.createSavepointName('sp_create_view');
    await this.executeQuery(`SAVEPOINT ${savepointName}`);
    try {
      const dependenciesBefore = await this.captureViewDependencySnapshot();
      this.runSingleStatement(buildCreateViewSql(view, body));
      this.compileSingleStatement(`EXPLAIN SELECT * FROM ${escapeMainViewIdentifier(view)}`);
      assertNoNewBrokenSchemaDependencies(
        dependenciesBefore,
        await this.captureViewDependencySnapshot()
      );
      const definition = await this.getViewDefinition(view);
      await this.executeQuery(`RELEASE ${savepointName}`);
      return definition;
    } catch (err) {
      await this.safeRollbackSavepoint(savepointName, 'createView');
      throw err;
    }
  }

  async editView(
    view: string,
    selectSql: string,
    preserveTriggers: boolean = true,
    expectedSql?: string,
    expectedTriggers?: readonly ViewTriggerDefinition[]
  ): Promise<ViewEditResult> {
    this.assertWritableMutation('View editing');
    const body = normalizeViewSelectSql(selectSql);
    const savepointName = this.createSavepointName('sp_edit_view');
    await this.executeQuery(`SAVEPOINT ${savepointName}`);
    try {
      // Read and compare after opening the savepoint. That read transaction
      // prevents a stale editor snapshot from being silently overwritten even
      // when another connection races between the UI check and this mutation.
      const before = await this.getViewDefinition(view);
      assertViewTriggerSnapshotIsMutationSafe(before);
      assertViewDefinitionSnapshotCurrent(
        expectedSql,
        before.sql,
        expectedTriggers,
        before.triggers
      );
      const dependenciesBefore = await this.captureViewDependencySnapshot();
      this.runSingleStatement(`DROP VIEW ${escapeMainViewIdentifier(view)}`);
      this.runSingleStatement(buildCreateViewSql(view, body, before.columnListSql, before.columns));
      this.compileSingleStatement(`EXPLAIN SELECT * FROM ${escapeMainViewIdentifier(view)}`);
      if (preserveTriggers) {
        const columnResult = await this.executeQuery(
          `PRAGMA main.table_info(${escapeIdentifier(view)})`
        );
        const columns = (columnResult[0]?.rows ?? []).map(row => {
          if (typeof row[1] !== 'string') {
            throw new Error(`SQLite returned invalid column metadata for view ${view}`);
          }
          return row[1];
        });
        assertViewTriggersCompatibleWithColumns(before.triggers, columns);
        for (const trigger of before.triggers) {
          this.runSingleStatement(buildCreateViewTriggerSql(trigger));
        }
      }
      const after = await this.getViewDefinition(view);
      assertNoNewBrokenSchemaDependencies(
        dependenciesBefore,
        await this.captureViewDependencySnapshot()
      );
      await this.executeQuery(`RELEASE ${savepointName}`);
      return { before, after };
    } catch (err) {
      await this.safeRollbackSavepoint(savepointName, 'editView');
      throw err;
    }
  }

  async dropView(
    view: string,
    expectedSql?: string,
    expectedTriggers?: readonly ViewTriggerDefinition[]
  ): Promise<ViewDefinition> {
    this.assertWritableMutation('View deletion');
    const savepointName = this.createSavepointName('sp_drop_view');
    await this.executeQuery(`SAVEPOINT ${savepointName}`);
    try {
      const before = await this.readViewDefinition(view, true);
      assertViewTriggerSnapshotIsMutationSafe(before);
      assertViewDefinitionSnapshotCurrent(
        expectedSql,
        before.sql,
        expectedTriggers,
        before.triggers
      );
      const dependenciesBefore = await this.captureViewDependencySnapshot();
      this.runSingleStatement(`DROP VIEW ${escapeMainViewIdentifier(view)}`);
      assertNoNewBrokenSchemaDependencies(
        dependenciesBefore,
        await this.captureViewDependencySnapshot()
      );
      await this.executeQuery(`RELEASE ${savepointName}`);
      return before;
    } catch (err) {
      await this.safeRollbackSavepoint(savepointName, 'dropView');
      throw err;
    }
  }

  private assertWritableMutation(operation: string): void {
    if (this.readOnlyMode) {
      throw new Error(`${operation} is unavailable because the database is read-only`);
    }
  }

  /** Atomically apply one tracked view-state transition for undo, redo, or hot exit. */
  private async applyViewHistoryState(
    view: string,
    expectedCurrent: ViewDefinition | null,
    replacement: ViewDefinition | null
  ): Promise<void> {
    const savepointName = this.createSavepointName('sp_restore_view');
    await this.executeQuery(`SAVEPOINT ${savepointName}`);
    try {
      const current = await this.findViewDefinition(view, true);
      if (current) assertViewTriggerSnapshotIsMutationSafe(current);
      assertViewDefinitionStateCurrent(expectedCurrent, current);
      const dependenciesBefore = await this.captureViewDependencySnapshot();
      if (current) {
        this.runSingleStatement(`DROP VIEW ${escapeMainViewIdentifier(view)}`);
      }
      if (replacement) {
        this.runSingleStatement(replacement.sql);
        this.compileSingleStatement(
          `EXPLAIN SELECT * FROM ${escapeMainViewIdentifier(replacement.identifier)}`
        );
        for (const trigger of replacement.triggers) {
          this.runSingleStatement(buildCreateViewTriggerSql(trigger));
        }
      }
      assertNoNewBrokenSchemaDependencies(
        dependenciesBefore,
        await this.captureViewDependencySnapshot()
      );
      await this.executeQuery(`RELEASE ${savepointName}`);
    } catch (err) {
      await this.safeRollbackSavepoint(savepointName, 'restoreViewDefinition');
      throw err;
    }
  }

  /**
   * Update multiple cells in a batch.
   */
  async updateCellBatch(
    table: string,
    updates: CellUpdate[],
    maxEditValueBytes?: number,
    maxUndoSnapshotBytes?: number,
    historyReplayToken?: typeof HISTORY_REPLAY_EDIT_TOKEN
  ): Promise<CellUpdateResult[]> {
    updates.forEach(update => assertMutableRecordId(update.rowId));
    if (updates.length === 0) return [];
    const isHistoryReplay = historyReplayToken === HISTORY_REPLAY_EDIT_TOKEN;
    const editLimitBytes = isHistoryReplay
      ? 0
      : assertCellValuesWithinEditLimit(
          updates.map(update => update.value),
          maxEditValueBytes
        );

    if (updates.some(update => isPrimaryKeyRecordId(update.rowId))) {
      if (!updates.every(update => isPrimaryKeyRecordId(update.rowId))) {
        throw new Error('Cannot mix rowid and primary-key row identities');
      }
      const identity = await this.resolveTableIdentity(table);
      if (identity.kind !== 'primaryKey') {
        throw new Error(`Primary-key identity cannot target rowid table ${table}`);
      }
      assertUniqueCellUpdateTargets(updates, identity);
      if (!isHistoryReplay && maxUndoSnapshotBytes !== undefined) {
        await this.assertBatchHistoryWithinBudget(
          table,
          updates,
          identity,
          maxUndoSnapshotBytes
        );
      }
      return this.updatePrimaryKeyCellBatch(
        table,
        identity,
        updates,
        maxEditValueBytes,
        historyReplayToken
      );
    }

    const rowIdIdentity = await this.resolveTableIdentity(table);
    if (rowIdIdentity.kind !== 'rowid') {
      throw new Error(`Rowid identity cannot target WITHOUT ROWID table ${table}`);
    }
    assertUniqueCellUpdateTargets(updates, rowIdIdentity);
    if (!isHistoryReplay && maxUndoSnapshotBytes !== undefined) {
      await this.assertBatchHistoryWithinBudget(
        table,
        updates,
        rowIdIdentity,
        maxUndoSnapshotBytes
      );
    }

    // Use SAVEPOINT instead of BEGIN TRANSACTION so this method can be called
    // safely from within an outer transaction (e.g., undoColumnDrop).
    // escapeIdentifier wraps in double quotes defensively — the generated name
    // is already [a-zA-Z0-9_] safe, but quoting prevents issues if the pattern changes.
    const savepointName = this.createSavepointName('sp_update_batch');
    await this.executeQuery(`SAVEPOINT ${savepointName}`);
    try {
      // Refuse the unconfirmed oversized case before the existing SELECT can
      // materialize any prior value into JavaScript history.
      if (!isHistoryReplay && maxEditValueBytes !== undefined) {
        await this.assertRowIdBatchPriorsWithinEditLimit(table, updates, editLimitBytes);
      }
      const rowIdAliasColumn = await this.readRowIdAliasColumn(table);
      const setsChildKeys = await this.assertUpdateHasNoTargetTableTriggerWrites(
        table,
        updates.map(update => update.column)
      );
      const changesBefore = setsChildKeys ? this.readTotalChanges() : 0;
      if (
        rowIdAliasColumn !== undefined
        && updates.some(update => sqliteIdentifiersEqual(update.column, rowIdAliasColumn))
      ) {
        const results = await this.updateRowIdAliasCellBatchWithinSavepoint(
          table,
          rowIdAliasColumn,
          updates,
          editLimitBytes,
          isHistoryReplay
        );
        // Each cell's UPDATE there changed exactly its own row.
        if (setsChildKeys) assertUpdateChangedOnlyItsRows(table, changesBefore, this.readTotalChanges(), updates.length, updates.length);
        await this.executeQuery(`RELEASE ${savepointName}`);
        return results;
      }
      let updatedDirectly = 0;
      const escapedTable = escapeMainIdentifier(table);
      const rowIds = [...new Set(updates.map(update => validateRowId(update.rowId)))];
      const columns = [...new Set(updates.map(update => update.column))];
      const rowIdPredicates = buildRecordIdentityPredicateChunks(rowIds, rowIdIdentity);
      const currentValues = new Map<string, Map<string, StoredCellState>>();
      const textEncoding = this.getCellTextEncoding();
      // Each read and write of the table below runs under the edit statement
      // limit, restarted per statement as when each was its own call.
      this.mapInDeadlineChunks(rowIdPredicates, predicate => {
        // History needs exact int64 values, not the display query conversion.
        const current = this.queryRaw(
          `SELECT CAST(rowid AS TEXT), ${columns.map(buildStoredCellStateProjection).join(', ')} ` +
          `FROM ${escapedTable} WHERE ${predicate.sql}`,
          predicate.params
        );
        for (const row of current.rows) {
          const values = new Map<string, StoredCellState>();
          columns.forEach((column, index) => values.set(column, parseStoredCellState(
            row[index * 2 + 1],
            row[index * 2 + 2],
            `${table}.${column}`,
            { textEncoding }
          )));
          currentValues.set(String(validateRowId(row[0] as RecordId)), values);
        }
      }, this.editStatementTimeoutMs);
      const results: Array<Omit<CellUpdateResult, 'postState'>> = [];
      const processedUpdates = updates.map(update => {
        const rowId = validateRowId(update.rowId);
        const row = currentValues.get(String(rowId));
        if (!row) {
          throw new Error(`Cannot update ${table}.${update.column}: row ${update.rowId} no longer exists`);
        }
        const priorState = row.get(update.column);
        if (!priorState) {
          throw new Error(`Cannot update ${table}.${update.column}: cell state is unavailable`);
        }
        const priorValue = priorState.value;
        const prepared = prepareCellUpdateForStorage(
          update.value,
          priorValue,
          update.operation ?? 'set'
        );
        if (!isHistoryReplay && prepared.operation === 'json_patch') {
          const storedValue = this.applyJsonPatchValue(priorValue, prepared.value);
          assertCellValueWithinEditLimit(storedValue, editLimitBytes);
        }
        results.push({
          rowId,
          columnName: update.column,
          priorValue,
          newValue: prepared.value,
          priorState,
          operation: prepared.operation
        });
        return { ...update, rowId, value: prepared.value, operation: prepared.operation };
      });
      // Group updates by column and operation type
      // Prepare statements one by one avoids full re-parse

      // Prepare per column.
      // Group by column.

      const updatesByColumn = new Map<string, CellUpdate[]>();
      for (const update of processedUpdates) {
          const key =
            `${update.column}|${update.operation || 'set'}|` +
            `${wasmBindPlaceholder(update.value)}`;
          if (!updatesByColumn.has(key)) {
              updatesByColumn.set(key, []);
          }
          updatesByColumn.get(key)!.push(update);
      }

      for (const columnUpdates of updatesByColumn.values()) {
          // Recover the tuple from the group itself, never by re-parsing the key:
          // SQLite identifiers may legally contain '|', so splitting it would
          // truncate a column named e.g. `notes|set|?` and write the wrong column.
          // Every member of a group shares one column/operation/placeholder by
          // construction, so the first entry is authoritative.
          const column = columnUpdates[0].column;
          const op = columnUpdates[0].operation || 'set';
          const valuePlaceholder = wasmBindPlaceholder(columnUpdates[0].value);
          const escapedColumn = escapeIdentifier(column);

          // For json_patch operations, choose between native SQLite json_patch()
          // and JS fallback depending on runtime availability
          const useNativePatch = op === 'json_patch' && this.hasJsonPatch;

          // COALESCE handles NULL columns: json_patch(NULL, x) returns NULL per SQL semantics,
          // but the expected behavior is to treat NULL as empty object (matching JS fallback).
          const sql = useNativePatch
            ? `UPDATE OR ABORT ${escapedTable} SET ${escapedColumn} = json_patch(COALESCE(${escapedColumn}, '{}'), ?) WHERE rowid = ?`
            : `UPDATE OR ABORT ${escapedTable} SET ${escapedColumn} = ${valuePlaceholder} WHERE rowid = ?`;

          const stmt = this.instance.prepare(sql);

          // Only need SELECT for JS fallback path
          let selectStmt: WasmPreparedStatement | null = null;

          try {
              if (op === 'json_patch' && !this.hasJsonPatch) {
                 selectStmt = this.instance.prepare(`SELECT ${escapedColumn} FROM ${escapedTable} WHERE rowid = ?`);
              }

              // Cache parsed patch objects to optimize JS fallback for batch updates
              const parsedPatchCache = new Map<string, unknown>();

              this.mapInDeadlineChunks(columnUpdates, update => {
                  const rowIdNum = validateRowId(update.rowId);

                  if (useNativePatch) {
                     // Native json_patch(): single UPDATE, no SELECT needed
                     const patchStr = typeof update.value === 'string'
                       ? update.value
                       : JSON.stringify(update.value);
                     stmt.run(normalizeWasmBindParams([patchStr, rowIdNum]));

                  } else if (op === 'json_patch') {
                     // JS fallback: read current value, apply patch, write back
                     let currentValue = null;
                     if (selectStmt) {
                        const row = selectStmt.get([rowIdNum]);
                        if (row && row.length > 0) {
                            currentValue = row[0];
                        }
                        selectStmt.reset();
                     }

                     const currentObj = parseJsonValueForPatching(currentValue, 'updateCells');

                     let patchObj;
                     if (typeof update.value === 'string') {
                         if (parsedPatchCache.has(update.value)) {
                             patchObj = parsedPatchCache.get(update.value);
                         } else {
                             patchObj = JSON.parse(update.value);
                             parsedPatchCache.set(update.value, patchObj);
                         }
                     } else {
                         patchObj = update.value;
                     }

                     const newValueObj = applyMergePatch(currentObj, patchObj);
                     const newValueStr = JSON.stringify(newValueObj);

                     stmt.run(normalizeWasmBindParams([newValueStr, rowIdNum]));
                  } else {
                      // Standard update
                      stmt.run(normalizeWasmBindParams([update.value, rowIdNum]));
                  }
                  const changed = this.instance.getRowsModified();
                  if (changed === 1) updatedDirectly++;
                  else if (!setsChildKeys) assertUpdateChangedOneRow(table, column, changed);
              }, this.editStatementTimeoutMs);
          } finally {
              stmt.free();
              if (selectStmt) selectStmt.free();
          }
      }
      if (setsChildKeys) {
        assertUpdateChangedOnlyItsRows(table, changesBefore, this.readTotalChanges(), updatedDirectly, updates.length);
      }

      // A trigger may move or delete an intrinsic rowid after an otherwise
      // successful per-cell UPDATE. Never commit history that still names a
      // vanished identity.
      const remainingRowIds = new Set<string>();
      this.mapInDeadlineChunks(rowIdPredicates, predicate => {
        const remaining = this.queryRaw(
          `SELECT CAST(rowid AS TEXT) FROM ${escapedTable} ` +
          `WHERE ${predicate.sql}`,
          predicate.params
        );
        for (const row of remaining.rows) {
          remainingRowIds.add(String(validateRowId(row[0] as RecordId)));
        }
      }, this.editStatementTimeoutMs);
      if (rowIds.some(rowId => !remainingRowIds.has(String(rowId)))) {
        throw unresolvableTriggeredRowIdUpdateError(table);
      }

      const postValues = new Map<string, Map<string, StoredCellState>>();
      this.mapInDeadlineChunks(rowIdPredicates, predicate => {
        const post = this.queryRaw(
          `SELECT CAST(rowid AS TEXT), ${columns.map(buildStoredCellStateProjection).join(', ')} ` +
          `FROM ${escapedTable} WHERE ${predicate.sql}`,
          predicate.params
        );
        for (const row of post.rows) {
          const values = new Map<string, StoredCellState>();
          columns.forEach((column, index) => values.set(column, parseStoredCellState(
            row[index * 2 + 1],
            row[index * 2 + 2],
            `${table}.${column}`,
            { textEncoding }
          )));
          postValues.set(String(validateRowId(row[0] as RecordId)), values);
        }
      }, this.editStatementTimeoutMs);
      const completedResults: CellUpdateResult[] = results.map(result => {
        const postState = postValues.get(String(result.rowId))?.get(result.columnName);
        if (!postState) {
          throw unresolvableTriggeredRowIdUpdateError(table);
        }
        return { ...result, postState };
      });

      await this.executeQuery(`RELEASE ${savepointName}`);
      return completedResults;
    } catch (err) {
      await this.safeRollbackSavepoint(savepointName, 'updateCellBatch');
      throw err;
    }
  }

  /**
   * Add a new column to a table.
   */
  async addColumn(
    table: string,
    column: string,
    type: string,
    defaultValue?: string,
    expectedCurrentState?: ColumnDropTableState
  ): Promise<ColumnDropTableState> {
    assertUsableSqlIdentifier(column, 'Column name');
    // Validate SQL type to prevent injection via malicious type definitions
    validateSqlType(type);
    const sql = `ALTER TABLE ${escapeMainIdentifier(table)} ADD COLUMN `
      + `${escapeIdentifier(column)} ${type}${buildColumnDefaultClause(defaultValue)}`;

    const savepointName = this.createSavepointName('sp_add_column');
    await this.executeQuery(`SAVEPOINT ${savepointName}`);
    try {
      const current = await this.readColumnDropTableState(table);
      if (expectedCurrentState) {
        assertTableSchemaStateCurrent(
          table,
          expectedCurrentState,
          current,
          'redo column addition',
          'after the column addition was undone'
        );
      }
      assertColumnNameAvailable(table, column, current.columns);
      const dependenciesBefore = await this.captureViewDependencySnapshot();
      await this.executeQuery(sql);
      const stateAfter = await this.readColumnDropTableState(table);
      assertNoNewBrokenSchemaDependencies(
        dependenciesBefore,
        await this.captureViewDependencySnapshot()
      );
      await this.executeQuery(`RELEASE ${savepointName}`);
      return stateAfter;
    } catch (error) {
      await this.safeRollbackSavepoint(savepointName, 'addColumn');
      throw error;
    }
  }

  /**
   * Fetch table data using options.
   *
   * Runs under the same progress-handler deadline as executeQuery():
   * LIMIT/OFFSET bound the rows returned, not the work performed, so an
   * expensive view, CTE or unindexed ORDER BY still hits queryTimeout.
   */
  async fetchTableData(table: string, options: TableQueryOptions): Promise<QueryResultSet> {
    options = normalizeTablePageOptions(options);
    const queryOptions = { ...options };
    queryOptions.columns = await this.resolveQueryColumns(table, queryOptions.columns, queryOptions.globalFilter);

    let identity: TableIdentity | undefined;
    let primaryKeyContext: {
      identity: Extract<TableIdentity, { kind: 'primaryKey' }>;
      visibleColumns: string[];
    } | undefined;
    if (queryOptions.columns?.[0]?.toLowerCase() === 'rowid') {
      identity = await this.findTableIdentity(table);
      if (identity?.kind === 'primaryKey') {
        const visibleColumns = queryOptions.columns.slice(1);
        const hiddenPrimaryKeyColumns = identity.columns
          .map(column => column.identifier)
          .filter(column => !visibleColumns.includes(column));
        queryOptions.columns = [...visibleColumns, ...hiddenPrimaryKeyColumns];
        primaryKeyContext = { identity, visibleColumns };
        if (ordersBySyntheticRowId(options)) {
          queryOptions.orderBy = undefined;
          queryOptions.orderByColumns = identity.columns.map(column => column.identifier);
        }
      }
    }

    // Use prepare/step/get to avoid overhead of exec() which builds intermediate objects
    // and to allow for potentially better memory management in the future
    const executionState: {
      headerStmt?: WasmPreparedStatement;
      stmt?: WasmPreparedStatement;
      rowIdStmt?: WasmPreparedStatement;
    } = {};
    try {
      // executeWithProgressHandler is strictly synchronous and its handler is
      // connection-global, so the awaited authority read must resolve before
      // the guarded span below. This engine owns a private in-memory copy, so
      // no external process can commit between this read and the page and
      // companion reads it authorizes.
      const firstColumn = queryOptions.columns?.[0]?.toLowerCase();
      let isRowIdTable = false;
      let rowIdTableType: CellValue | undefined;
      if (firstColumn === undefined || firstColumn === '*' || firstColumn === 'rowid') {
        const authority = await this.executeQuery(ROWID_TABLE_AUTHORITY_SQL, [table, table]);
        isRowIdTable = (authority[0]?.rows.length ?? 0) > 0;
        rowIdTableType = authority[0]?.rows[0]?.[0];
      }

      // Keyset eligibility: a declared WITHOUT ROWID key, or an authority-
      // confirmed unshadowed rowid. Key/tag derive from the untransformed
      // request options so minting and validation always agree.
      const keysetIdentity = identity?.kind === 'primaryKey'
        ? identity
        : (identity?.kind === 'rowid' && isRowIdTable ? identity : undefined);
      const keysetKey = computeKeysetKey(options, keysetIdentity);
      const keysetTag = keysetKey ? computeKeysetQueryTag(table, options) : undefined;
      const keysetPlan = keysetKey
        ? resolveKeysetPlan(table, options, keysetIdentity)
        : undefined;
      const fallbackOrder = keysetFallbackOrder(keysetKey, keysetPlan);
      if (fallbackOrder) {
        // One total order for both paths: this OFFSET/fallback page re-anchors
        // the grid (anchors minted below), so its row order must match what
        // those anchors will seek. keysetKey is authority-gated above, so a
        // shadowed rowid table keeps the pre-keyset SQL unchanged.
        queryOptions.orderBy = undefined;
        queryOptions.orderByColumns = fallbackOrder.orderByColumns;
        queryOptions.orderDir = fallbackOrder.orderDir;
      }

      const splitSyntheticRowId = identity?.kind === 'rowid'
        && firstColumn === 'rowid'
        && (queryOptions.columns?.length ?? 0) > SQLITE_MAX_RESULT_COLUMNS;
      const valueQueryOptions = splitSyntheticRowId
        ? { ...queryOptions, columns: queryOptions.columns!.slice(1) }
        : queryOptions;
      const functions: EngineQueryOptions = {
        ...this.queryRuntimeFunctions(queryOptions.globalFilter),
        // A virtual table need not serve rowid IN (...) without a scan.
        rowIdLookup: isRowIdTable && rowIdTableType !== 'virtual',
        keyCollations: primaryKeyCollations(identity)
      };
      const { sql, params } = buildSelectQuery(table, valueQueryOptions, keysetPlan, undefined, functions);
      const rowIdQuery = splitSyntheticRowId
        ? buildSelectQuery(
            table,
            { ...queryOptions, columns: ['rowid'] },
            keysetPlan,
            undefined,
            functions
          )
        : undefined;

      return this.withWritesRefused(() => this.executeWithProgressHandler(() => {
        const bindParams = normalizeWasmBindParams(params);
        const headerStmt = this.instance.prepare(sql, bindParams);
        executionState.headerStmt = headerStmt;
        const valueHeaders = headerStmt.getColumnNames();
        const headers = splitSyntheticRowId ? ['rowid', ...valueHeaders] : valueHeaders;
        headerStmt.free();
        executionState.headerStmt = undefined;

        const primaryKeyColumnIndices = primaryKeyContext
          ? primaryKeyContext.identity.columns.map(column => {
              const index = headers.indexOf(column.identifier);
              if (index < 0) {
                throw new Error(`Primary-key column missing from table fetch: ${column.identifier}`);
              }
              return index;
            })
          : [];
        const keysetColumnIndices = keysetKey
          ? keysetKey.keyColumns
              .map(column => headers.indexOf(column))
              .filter(index => index >= 0)
          : [];
        const identityRawTextColumnIndices = [
          ...new Set([...primaryKeyColumnIndices, ...keysetColumnIndices])
        ];
        const identityContainmentRawTextColumnIndices = splitSyntheticRowId
          ? identityRawTextColumnIndices
              .filter(index => index > 0)
              .map(index => index - 1)
          : identityRawTextColumnIndices;
        const containmentRawTextColumnIndices =
          valueHeaders.length * 2 + 1 <= SQLITE_MAX_RESULT_COLUMNS
            ? valueHeaders.map((_, index) => index)
            : identityContainmentRawTextColumnIndices;
        const textEncoding = containmentRawTextColumnIndices.length > 0
          ? this.getCellTextEncoding()
          : undefined;
        const checkedTransport = this.cellHelpersApply(textEncoding);
        const containmentQuery = buildCellContainmentQuery(
          sql,
          valueHeaders.length,
          queryOptions,
          containmentRawTextColumnIndices,
          checkedTransport ? 'checked' : 'hex',
          true,
          true
        );
        const transportQuery = containmentQuery.numericTransport;
        // Packed rows are read in place from the heap; without heap access
        // the page keeps the helpers rather than copy one BLOB per row.
        const packAccess = this.gridRowPackTransport !== 'off'
          && !splitSyntheticRowId
          && cellPackApplies(containmentQuery)
          && this.hasCellPack
          ? this.packHeap()
          : undefined;
        const packSql = packAccess
          ? this.buildGridRowPackSql(table, valueQueryOptions, keysetPlan, sql, bindParams, containmentQuery, functions)
          : undefined;
        const stmt = this.instance.prepare(packSql ?? transportQuery.sql, bindParams);
        executionState.stmt = stmt;
        let valueSourceRows: Array<Array<CellValue | bigint>>;
        const packDecoder = packAccess ? new CellPackDecoder(containmentQuery) : undefined;
        if (packDecoder) {
          valueSourceRows = this.readPackedRows(stmt, packSql!, packAccess!, packDecoder);
        } else {
          const primaryRows: Array<Array<CellValue | bigint>> = [];
          while (stmt.step()) {
              // We know a row exists because step() returned true
              const row = stmt.get(null, { useBigInt: true });
              if (row) {
                  primaryRows.push(row);
              }
          }
          valueSourceRows = mergeCellContainmentMetadataRows(
            primaryRows,
            undefined,
            containmentQuery
          ) as Array<Array<CellValue | bigint>>;
        }
        let rowIdRows: Array<Array<CellValue | bigint>> | undefined;
        if (rowIdQuery) {
          const rowIdStmt = this.instance.prepare(
            rowIdQuery.sql,
            normalizeWasmBindParams(rowIdQuery.params)
          );
          executionState.rowIdStmt = rowIdStmt;
          rowIdRows = [];
          while (rowIdStmt.step()) {
            const row = rowIdStmt.get(null, { useBigInt: true });
            if (row) rowIdRows.push(row);
          }
          rowIdStmt.free();
          executionState.rowIdStmt = undefined;
          if (rowIdRows.length !== valueSourceRows.length) {
            throw new Error('Synthetic rowid companion row count does not match the value page');
          }
        }
        const sourceRows = rowIdRows
          ? rowIdRows.map((row, rowIndex) => {
              if (row.length !== 1) {
                throw new Error(`Synthetic rowid companion row ${rowIndex} is not one value`);
              }
              return [row[0], ...valueSourceRows[rowIndex]];
            })
          : valueSourceRows;

        const companionResults = [];
        const hasRowIdShape = headers[0]?.toLowerCase() === 'rowid';
        const needsExactRowIdIdentity = hasRowIdShape
          && hasUnsafeBigIntAtColumn(sourceRows, 0);
        const needsRowIdCompanions = transportQuery.valueColumnCount === undefined
          && hasRowIdShape;
        if (isRowIdTable && needsRowIdCompanions) {
          for (const query of buildRowIdExactRealTextQueries(
            table,
            headers,
            sourceRows.map(row => row[0])
          )) {
            let companionStmt: WasmPreparedStatement | null = null;
            try {
              companionStmt = this.instance.prepare(
                query.sql,
                normalizeWasmBindParams(query.params)
              );
              const companionRows: Array<Array<CellValue | bigint>> = [];
              while (companionStmt.step()) {
                const row = companionStmt.get(null, { useBigInt: true });
                if (row) companionRows.push(row);
              }
              companionResults.push({ query, rows: companionRows });
            } finally {
              if (companionStmt) companionStmt.free();
            }
          }
        }
        const companionExactTexts = collectRowIdExactRealTexts(
          sourceRows,
          companionResults
        );

        // Packed rows end before any REAL text: the decoder kept the texts
        // that differ from their values.
        const normalized = packDecoder
          ? normalizeIntegerRowsForTransport(
              valueSourceRows,
              undefined,
              companionExactTexts,
              isRowIdTable && needsExactRowIdIdentity ? 0 : undefined,
              undefined,
              undefined,
              packDecoder.exactTexts
            )
          : normalizeIntegerRowsForTransport(
              valueSourceRows,
              transportQuery.valueColumnCount,
              splitSyntheticRowId ? undefined : companionExactTexts,
              !splitSyntheticRowId && isRowIdTable && needsExactRowIdIdentity ? 0 : undefined,
              transportQuery.realTextColumnCount,
              transportQuery.packedRealTextColumnCount
            );
        const valueContained = decodeCellContainment(
          normalized.rows,
          valueHeaders.length,
          normalized.exactIntegerTexts,
          queryOptions.maxPageResponseBytes,
          containmentQuery.metadataMayBeNull
        );
        const decodedContained = rowIdRows
          ? prependCellContainmentColumn(
              normalizeIntegerRowsForTransport(
                rowIdRows,
                undefined,
                undefined,
                needsExactRowIdIdentity ? 0 : undefined
              ).rows.map(row => row[0]),
              valueContained,
              companionExactTexts
            )
          : valueContained;
        const rawTextRows = decodeRawTextColumns(normalized.rows, containmentQuery);
        const sourceRawTextColumnIndices = splitSyntheticRowId
          ? containmentQuery.rawTextColumnIndices.map(index => index + 1)
          : containmentQuery.rawTextColumnIndices;
        const contained = textEncoding
          ? containUnrepresentableTextCells({
              sourceRows,
              rawTextRows,
              rawTextColumnIndices: sourceRawTextColumnIndices,
              textEncoding,
              contained: decodedContained,
              decodedWithinBudget: !rowIdRows
            })
          : decodedContained;
        const { rows, oversizedCells, exactIntegerTexts } = contained;
        const shadowedRowId = identity?.kind === 'rowid'
          && hasRowIdShape
          && !isRowIdTable
          ? remapShadowedRowIdContainment({
              rows,
              oversizedCells,
              exactIntegerTexts,
              rowOffset: queryOptions.offset
            })
          : undefined;
        const remapped = primaryKeyContext
          ? remapPrimaryKeyContainment({
              identity: primaryKeyContext.identity,
              sourceColumns: headers,
              visibleColumnCount: primaryKeyContext.visibleColumns.length,
              identityRows: sourceRows,
              rawTextBytes: rawTextRows,
              rawTextColumnIndices: sourceRawTextColumnIndices,
              rawTextValidationUnavailable: containmentQuery.rawTextValidationUnavailable,
              textEncoding: textEncoding!,
              rows,
              oversizedCells,
              exactIntegerTexts,
              effectiveInlineCellBytes: containmentQuery.effectiveInlineCellBytes,
              rowOffset: queryOptions.offset
            })
          : undefined;
        const unrepresentableKeysetTextRows = keysetKey && textEncoding
          ? findUnrepresentableTextRows({
              sourceRows,
              sourceColumnIndices: keysetColumnIndices,
              rawTextRows,
              rawTextColumnIndices: sourceRawTextColumnIndices,
              textEncoding,
              rawTextValidationUnavailable: containmentQuery.rawTextValidationUnavailable
            })
          : undefined;
        // Anchors come from the exact source rows (BigInt-preserving, already
        // in display order) so every OFFSET or keyset page re-anchors itself.
        const keysetAnchors = keysetKey && keysetTag !== undefined
          ? mintKeysetAnchors({
              tag: keysetTag,
              key: keysetKey,
              projectionColumns: headers,
              rows: sourceRows,
              oversizedCells,
              excludedRowIndices: unrepresentableKeysetTextRows
            })
          : undefined;
        if (primaryKeyContext && remapped) {
          const resultHeaders = ['rowid', ...primaryKeyContext.visibleColumns];
          return {
            headers: resultHeaders,
            rows: remapped.rows,
            columns: resultHeaders,
            values: remapped.rows,
            exactIntegerTexts: remapped.exactIntegerTexts,
            ...(remapped.oversizedCells ? { oversizedCells: remapped.oversizedCells } : {}),
            ...(remapped.readOnlyRowReasons
              ? { readOnlyRowReasons: remapped.readOnlyRowReasons }
              : {}),
            ...(keysetAnchors ? { keysetAnchors } : {})
          };
        }
        return {
            headers,
            rows: shadowedRowId?.rows ?? rows,
            columns: headers,
            values: shadowedRowId?.rows ?? rows,
            exactIntegerTexts: shadowedRowId
              ? shadowedRowId.exactIntegerTexts
              : exactIntegerTexts,
            ...((shadowedRowId ? shadowedRowId.oversizedCells : oversizedCells)
              ? { oversizedCells: shadowedRowId ? shadowedRowId.oversizedCells : oversizedCells }
              : {}),
            ...(shadowedRowId?.readOnlyRowReasons
              ? { readOnlyRowReasons: shadowedRowId.readOnlyRowReasons }
              : {}),
            ...(keysetAnchors ? { keysetAnchors } : {})
        };
      }));
    } catch (err) {
        const errorDetail = err instanceof Error ? err.message : String(err);
        throw new Error(`Fetch failed: ${errorDetail}`);
    } finally {
      executionState.headerStmt?.free();
      executionState.stmt?.free();
      executionState.rowIdStmt?.free();
    }
  }

  /**
   * Step a packed statement and decode each row from the heap while its
   * column BLOBs are still valid, so no row gets a copied backing store.
   */
  private readPackedRows(
    stmt: WasmPreparedStatement,
    sql: string,
    heap: WasmPackHeap,
    decoder: CellPackDecoder
  ): Array<Array<CellValue | bigint>> {
    const { module } = heap;
    const pointer = stmt.sqliteExplorerPointer?.();
    if (typeof pointer !== 'number' || module.UTF8ToString(module._sqlite3_sql(pointer)) !== sql) {
      throw new Error('Packed page statement pointer does not name the prepared page statement');
    }
    if (module._sqlite3_column_count(pointer) !== decoder.chunkCount) {
      throw new Error('Packed page statement does not have one column per value chunk');
    }
    const starts = new Array<number>(decoder.chunkCount);
    const lengths = new Array<number>(decoder.chunkCount);
    let bytes = module.HEAPU8;
    let view = new DataView(bytes.buffer);
    const rows: Array<Array<CellValue | bigint>> = [];
    while (stmt.step()) {
      for (let chunk = 0; chunk < decoder.chunkCount; chunk++) {
        // SQLITE_BLOB; sqlite3_column_blob before sqlite3_column_bytes.
        if (module._sqlite3_column_type(pointer, chunk) !== 4) {
          throw new Error(`Packed page row ${rows.length}, chunk ${chunk} is not a BLOB`);
        }
        starts[chunk] = module._sqlite3_column_blob(pointer, chunk) >>> 0;
        lengths[chunk] = module._sqlite3_column_bytes(pointer, chunk);
      }
      // A step can grow the memory, which detaches the previous view's
      // buffer; the glue then exports a view of the new one.
      if (module.HEAPU8 !== bytes) {
        bytes = module.HEAPU8;
        view = new DataView(bytes.buffer);
      }
      rows.push(decoder.decodeRow(bytes, view, starts, lengths, rows.length));
    }
    return rows;
  }

  /**
   * The row-packed page statement. The direct form evaluates the pack calls
   * in the base SELECT, so it is used only when SQLite emits rows in order
   * without a sorter: a sorter computes the select list for every candidate
   * row before the LIMIT cut, not only for the page.
   */
  private buildGridRowPackSql(
    table: string,
    options: TableQueryOptions,
    keysetPlan: ResolvedKeysetPlan | undefined,
    sourceSql: string,
    bindParams: ReturnType<typeof normalizeWasmBindParams>,
    containmentQuery: CellContainmentQuery,
    functions: EngineQueryOptions
  ): string {
    const columns = options.columns;
    if (
      this.gridRowPackTransport === 'direct'
      && columns && columns.length === containmentQuery.valueColumnCount
      && !columns.includes('*')
      && keysetPlan?.mode !== 'before' && keysetPlan?.mode !== 'last'
    ) {
      // The same functions as the source SQL, so bindParams still fit.
      const direct = buildSelectQuery(table, options, keysetPlan,
        expressions => buildCellPackSelectList(expressions, containmentQuery), functions).sql;
      let sorts = false;
      const plan = this.instance.prepare(`EXPLAIN QUERY PLAN ${direct}`, bindParams);
      try {
        while (plan.step()) {
          if (String(plan.get()?.[3]).startsWith('USE TEMP B-TREE')) sorts = true;
        }
      } finally {
        plan.free();
      }
      if (!sorts) return direct;
    }
    return buildCellPackWrappedQuery(sourceSql, containmentQuery, true);
  }

  /**
   * Fetch table row count using options.
   */
  async fetchTableCount(table: string, options: TableCountOptions): Promise<TableCountResult> {
    const queryOptions = { ...options };
    queryOptions.columns = await this.resolveQueryColumns(table, queryOptions.columns, queryOptions.globalFilter);

    const { sql, params } = buildCountQuery(table, queryOptions, this.queryRuntimeFunctions(queryOptions.globalFilter));
    // Shared paged count policy (see src/core/paged-count.ts): large paged
    // opens answer unfiltered counts without a complete b-tree scan — rowid
    // tables use their span, while WITHOUT ROWID tables use a capped probe.
    // A full scan through per-page host reads takes minutes on a large file:
    // the progress handler ends it at the deadline (this build calls it from
    // OP_Count too), which leaves no count. Every WHERE condition
    // buildCountQuery emits binds at least one parameter, so params.length
    // is exactly the "filtered" signal the demo worker derives from its own
    // WHERE clauses.
    const countPolicyInput = this.pagedState && {
        storage: 'paged',
        filtered: params.length > 0,
        // Stage the cheap size/filter decision before paying for authority.
        authorityConfirmedRowIdTable: true,
        pagedFileSizeBytes: this.pagedState.fileSizeBytes,
        exactCountMaxFileBytes: this.pagedState.exactCountMaxFileBytes
      } as const;
    if (countPolicyInput && shouldAnswerCountWithUpperBound(countPolicyInput)) {
      let authorityConfirmedRowIdTable = false;
      try {
        const authority = await this.executeQuery(ROWID_TABLE_AUTHORITY_SQL, [table, table]);
        authorityConfirmedRowIdTable = (authority[0]?.rows.length ?? 0) > 0;
        if (shouldAnswerCountWithUpperBound({
          ...countPolicyInput,
          authorityConfirmedRowIdTable
        })) {
          const bound = await this.executeQuery(buildCountUpperBoundSql(table));
          const upperBound = resolveCountUpperBound(bound[0]?.rows?.[0]);
          if (upperBound !== undefined) return { count: upperBound, isExact: false };
        }
      } catch {
        // A failed rowid shortcut may still be a WITHOUT ROWID table below.
      }

      if (!authorityConfirmedRowIdTable) {
        let withoutRowIdTable = false;
        try {
          const metadata = await this.executeQuery(WITHOUT_ROWID_TABLE_SQL, [table]);
          withoutRowIdTable = (metadata[0]?.rows.length ?? 0) > 0;
        } catch {
          // Preserve exact semantics for views and relations we cannot classify.
        }
        if (withoutRowIdTable) {
          try {
            const probe = await this.executeQuery(
              buildCappedCountProbeSql(table),
              [PAGED_COUNT_PROBE_MAX_ROWS + 1]
            );
            const resolved = resolveCappedCount(
              probe[0]?.rows?.[0]?.[0],
              this.pagedState.fileSizeBytes
            );
            if (resolved) return resolved;
          } catch {
            // Never trade a failed bounded probe for the full scan.
          }
          return {
            count: resolveFileSizeRowUpperBound(this.pagedState.fileSizeBytes),
            isExact: false
          };
        }
      }
    }
    const result = await this.executeQuery(sql, params);
    if (result && result.length > 0 && result[0].rows.length > 0) {
      const count = result[0].rows[0][0];
      return { count: typeof count === 'number' ? count : 0, isExact: true };
    }
    return { count: 0, isExact: true };
  }

  /**
   * Fetch database schema.
   */
  async fetchSchema(): Promise<SchemaSnapshot> {
    const [schemaResult, identityResult, triggerResult] = await Promise.all([
      this.executeQuery(
        "SELECT type, name, tbl_name, sql FROM main.sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name"
      ),
      this.executeQuery(TABLE_IDENTITY_METADATA_SQL),
      this.executeQuery(SCHEMA_HAS_TRIGGERS_SQL)
    ]);

    const rows = schemaResult[0]?.rows || [];
    const identities = buildTableIdentityMap(identityResult[0]?.rows || []);
    // This engine has every module whose shadow tables SQLite names, so it lists them as 'shadow'.
    const shadowReasons = shadowTablesOf(identityResult[0]?.rows || []).reasons;

    const tables = rows
        .filter(r => r[0] === 'table')
        .map(r => {
          const identifier = r[1] as string;
          const identity = identities.get(identifier);
          if (!identity) throw new Error(`Table not found: ${identifier}`);
          const readOnlyReason = shadowReasons.get(identifier);
          return { identifier, identity, ...(readOnlyReason ? { readOnlyReason } : {}) };
        });

    const views = rows
        .filter(r => r[0] === 'view')
        .map(r => ({ identifier: r[1] as string }));

    const indexes = rows
        .filter(r => r[0] === 'index')
        .map(r => ({ identifier: r[1] as string, parentTable: r[2] as string }));

    return { tables, views, indexes, hasTriggers: readHasTriggers(triggerResult[0]?.rows) };
  }

  /**
   * Get table metadata.
   */
  async getTableInfo(table: string): Promise<ColumnMetadata[]> {
    const result = await this.executeQuery(TABLE_XINFO_WITH_ROWID_ALIAS_SQL, [table]);
    return (result[0]?.rows || [])
      // table_xinfo also exposes hidden virtual-table implementation columns
      // (hidden=1). Preserve table_info's user-facing surface while adding the
      // generated VIRTUAL/STORED columns represented by hidden=2/3.
      .filter(row => Number(row[6] ?? 0) !== 1)
      .map(row => ({
        ordinal: row[0] as number,
        identifier: row[1] as string,
        declaredType: row[2] as string,
        isRequired: row[3] as number,
        defaultExpression: row[4],
        primaryKeyPosition: row[5] as number,
        isGenerated: Number(row[6] ?? 0) === 2 || Number(row[6] ?? 0) === 3,
        isRowidAlias: Number(row[7] ?? 0) === 1,
        ...(typeof row[8] === 'string' ? { primaryKeyCollation: row[8] } : {})
      }));
  }

  /**
   * Get PRAGMA settings.
   */
  async getPragmas(): Promise<Record<string, CellValue>> {
    const pragmasToFetch = [
      'foreign_keys',
      'journal_mode',
      'synchronous',
      'cache_size',
      'locking_mode',
      'temp_store',
      'encoding',
      'auto_vacuum'
    ];

    const result: Record<string, CellValue> = {};
    const query = pragmasToFetch.map(pragma => `PRAGMA ${pragma};`).join('\n');
    const res = await this.executeQuery(query);

    for (let i = 0; i < pragmasToFetch.length; i++) {
      if (res[i]?.rows?.[0]) {
        result[pragmasToFetch[i]] = res[i].rows[0][0];
      }
    }

    return result;
  }

  /**
   * Set PRAGMA value.
   */
  async setPragma(pragma: string, value: CellValue): Promise<void> {
    this.assertWritableMutation('PRAGMA changes');
    // Validate pragma name to prevent SQL injection
    const allowedPragmas = [
      'foreign_keys',
      'journal_mode',
      'synchronous',
      'cache_size',
      'locking_mode',
      'temp_store',
      'auto_vacuum'
    ];

    if (!allowedPragmas.includes(pragma)) {
      throw new Error(`Invalid or disallowed PRAGMA: ${pragma}`);
    }

    // Value sanitization depends on type.
    // String values use a strict whitelist to prevent injection — only
    // alphanumeric, underscores, and hyphens are allowed (covers all
    // valid PRAGMA string values like 'wal', 'delete', 'normal', etc.)
    let sql: string;
    if (typeof value === 'string') {
        if (!/^[a-zA-Z0-9_-]+$/.test(value)) {
          throw new Error('Invalid PRAGMA string value: contains disallowed characters');
        }
        sql = `PRAGMA ${pragma} = '${value}'`;
    } else if (typeof value === 'number') {
        if (!Number.isFinite(value)) {
          throw new Error('Invalid PRAGMA numeric value: must be finite');
        }
        sql = `PRAGMA ${pragma} = ${value}`;
    } else if (typeof value === 'boolean') {
        sql = `PRAGMA ${pragma} = ${value ? 'ON' : 'OFF'}`;
    } else {
        throw new Error(`Invalid PRAGMA value type: ${typeof value}`);
    }

    await this.executeQuery(sql);
  }

  /** Replay a persistent PRAGMA and refuse a normalized/no-op mismatch. */
  private async applyPragmaHistoryValue(pragma: string, value: CellValue): Promise<void> {
    await this.setPragma(pragma, value);
    const effective = (await this.getPragmas())[pragma];
    const matches = typeof effective === 'string' && typeof value === 'string'
      ? effective.toLowerCase() === value.toLowerCase()
      : Object.is(effective, value);
    if (!matches) {
      throw new Error(`SQLite did not apply the recorded PRAGMA ${pragma} value`);
    }
  }

  /**
   * Test connection.
   */
  async ping(): Promise<boolean> {
    try {
      await this.executeQuery('SELECT 1');
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Release database resources.
   */
  shutdown(): void {
    this.memorySourceFolder?.close();
    if (this.queryReadSession) {
      try {
        const { sessionId } = this.queryReadSession;
        this.queryReadSession.statement.free();
        this.queryReadSession = undefined;
        this.closedQueryReadSessionIds.add(sessionId);
      } catch (error) {
        this.logger('error', 'Failed to release query read session during shutdown:', error);
      }
    }
    if (this.cellReadSession) {
      try {
        this.releaseCellReadSession(this.cellReadSession);
      } catch (error) {
        this.logger('error', 'Failed to release cell read session during shutdown:', error);
      }
    }
    if (!this.instanceClosed) {
      this.instance.close();
      this.instanceClosed = true;
      // Release host read resources (the fd behind a paged open) only after
      // the WASM instance has closed, so no read callback can race a closed
      // descriptor. Failures must not mask the shutdown itself.
      try {
        this.pagedState?.dispose?.();
      } catch (error) {
        this.logger('error', 'Failed to release paged host I/O during shutdown:', error);
      }
    }
  }

  /**
   * Where the folder the database was read in moved, and another folder is
   * at its path, the file's place there becomes the place its generation is
   * checked at (`memorySourceFolder`).
   */
  private async followMemorySource(fs: NonNullable<ReturnType<typeof getNodeFs>>): Promise<void> {
    const source = this.memorySource;
    const held = this.memorySourceFolder;
    if (!source || !held) return;
    const separator = Math.max(source.canonicalPath.lastIndexOf('/'), source.canonicalPath.lastIndexOf('\\'));
    try {
      const folder = fs.statSync(source.canonicalPath.slice(0, separator) || '/', { bigint: true });
      if (`${folder.dev}:${folder.ino}` === held.identity) return;
    } catch {
      // Nothing there: the held folder answers.
    }
    const now = await held.whereNow();
    if (now === undefined) return;
    const name = source.canonicalPath.slice(separator + 1);
    const located = `${now}${source.canonicalPath.slice(separator)}`;
    // Only the file it read, under its name there.
    let entry = held.entry(name);
    if (entry === undefined) {
      try {
        const stats = fs.lstatSync(located, { bigint: true });
        entry = { dev: stats.dev, ino: stats.ino, isFile: stats.isFile() };
      } catch {
        return;
      }
    }
    if (!entry.isFile || entry.dev !== source.fingerprint?.dev || entry.ino !== source.fingerprint.ino) return;
    Object.assign(source, { sourcePath: located, canonicalPath: located });
  }


  /**
   * Write database directly to file system.
   */
  async writeToFile(
    path: string,
    cancellation?: WasmOperationCancellation,
    expected?: SaveDestination
  ): Promise<DatabaseWriteResult | void> {
    if (this.pagedState?.writable) {
      throw new Error(
        'Internal error: writable page-on-demand databases must be saved by the desktop host stream writer.'
      );
    }
    const fs = getNodeFs();
    if (!fs) throw new Error('File system access not available');

    const signal = cancellationCheck(cancellation);
    signal?.throwIfAborted();
    if (expected?.source && this.memorySource) {
      // The file read is now there, in the folder it was read from, which
      // moved: its generation is checked there, and a save of it lands there.
      Object.assign(this.memorySource, { sourcePath: expected.source, canonicalPath: fs.realpathSync.native(expected.source) });
    }
    const data = this.exportDatabaseImage();
    const { installed } = await writeDatabaseSnapshotAtomically(
      fs,
      this.memorySource?.sourcePath,
      path,
      async (temporaryPath, mode) => {
        // The helper supplies a new path in its private directory. `wx` keeps
        // an unexpected local race from converting it into an overwrite, and
        // `mode` applies from creation, before the first byte is written.
        await fs.promises.writeFile(temporaryPath, data, { flag: 'wx', mode });
      },
      signal,
      (level, message, error) => this.logger(level, message, error),
      this.memorySource,
      undefined,
      false,
      expected,
      // Where the snapshot would be staged, it is copied from this image.
      data
    );
    // The image and its history remain authoritative in memory; only paged
    // and native engines need to reopen a descriptor after replacing a file.
    return { requiresReopen: false, installed };
  }
}
