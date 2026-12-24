import { prepareReadQuery, buildReadTransport, decodeReadTransport, queryPlanRequest, decodeQueryPlan, SQL_MAX_COLUMNS } from './core/sql-workspace';
import { openJournalName } from './core/journal-name';
/**
 * Native SQLite Worker Manager
 *
 * Spawns and manages the txiki-js native runtime for high-performance
 * SQLite operations. Falls back to sql.js (WASM) when native is unavailable.
 *
 * Communication uses V8 serialization over stdin/stdout for compatibility
 * between Node.js and txiki-js.
 */

import * as vsc from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'node:os';
import { spawn, ChildProcess } from 'child_process';
import * as v8 from 'node:v8';
import { encodeNativeRequest } from './nativeRequestFormat';
import { liftedEditLimit } from './core/edit-limit';
import { canPersistLocalDatabase } from './fileWritability';
import { buildSpawnEnv, nativeBinaryPathFor, nativeOpenedFileIs } from './nativeRuntime';
import { sayReplaced } from './runtimeWriteLock';
import { freeSpaceOf, freeSpaceReserve } from './freeSpace';

import { uiKindToString } from './helpers';

import type { TelemetryReporter } from '@vscode/extension-telemetry';
import type { DatabaseConnectionBundle } from './connectionTypes';
import type {
  CellValue,
  CellTextEncoding,
  RecordId,
  QueryResultSet,
  DatabaseOperations,
  DatabaseInitConfig,
  DatabaseInitResult,
  ModificationEntry,
  CellUpdate,
  CellUpdateResult,
  TableQueryOptions,
  TableCountOptions,
  SchemaSnapshot,
  ColumnMetadata,
  ColumnDefinition,
  TableMetadata,
  ViewMetadata,
  IndexMetadata,
  ViewDefinition,
  ViewDefinitionIntent,
  ViewEditResult,
  ViewTriggerDefinition,
  ExactIntegerTextMap,
  TableIdentity,
  DeletedRow,
  CellMetadata,
  CellReadChunk,
  CellReadSession,
  CellReadTarget,
  OversizedCellMetadata,
  DatabaseWriteResult,
  SaveDestination,
  ColumnDropTableState,
  StoredCellState
} from './core/types';
import { writeDatabaseSnapshotAtomically, type EngineOutput } from './atomicDatabaseWrite';
import { assertJournalRecoverable, assertSidecarsUsable, JOURNAL_RECOVERY_REFUSED } from './pagedWritableSave';
import { accountHasOwnGroup, assertFolderKept, holdFolder, isFolderRefusal, othersCanRenameIn, privateGroupsForRuntime, type HeldFolder } from './folderAccess';
import {
  assertUsableSqlIdentifier,
  escapeIdentifier,
  escapeMainIdentifier,
  joinExpressionTerms,
  validateSqlType,
  validateRowId
} from './core/sql-utils';
import {
  assertColumnNameAvailable,
  buildCreateTableSql,
  buildColumnDefaultClause,
  buildIndexDependencyProbeIndexSql,
  buildIndexDependencyProbeTableSql,
  resolveIndexDependencyColumns
} from './core/schema-ddl';
import { buildSelectQuery, buildCountQuery } from './core/query-builder';
import { getActiveFilterValue } from './core/filter-utils';
import { normalizeTablePageOptions } from './core/table-pagination';
import {
  computeKeysetKey,
  computeKeysetQueryTag,
  keysetFallbackOrder,
  mintKeysetAnchors,
  ordersBySyntheticRowId,
  primaryKeyCollations,
  resolveKeysetPlan
} from './core/keyset-pagination';
import {
  applyMergePatch,
  parseJsonValueForPatching,
  planJsonPatchHistoryReplay,
  prepareCellUpdateForStorage
} from './core/json-utils';
import {
  assertStoredCellState,
  buildStoredCellPredicate,
  buildStoredCellStateProjection,
  buildStoredCellWrite,
  CellHistoryConflictError,
  LegacyCellHistoryError,
  isSmallestInt64Real,
  parseStoredCellState,
  storedCellHoldsWrite,
  storedCellStatesEqual,
  storedIntegerOfRecordedReal
} from './core/cell-history';
import {
  buildRealZeroCheck,
  buildRowHistoryPredicate,
  buildRowHistoryWrites,
  chunkRowHistoryColumns,
  LegacyRowHistoryError,
  realZerosMatch,
  RowHistoryConflictError,
  rowHistoryStates
} from './core/row-history';
import {
  assertDeleteChangedOnlyItsRows,
  assertUpdateChangedOnlyItsRows,
  type UpdateProgramEffects,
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
  addFts3ShadowReasons,
  FTS3_MODULES,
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
  unresolvableTriggeredRowIdUpdateError
} from './core/row-identity';
import {
  assertDeleteSnapshotFitsUndoBudget,
  buildDeleteSnapshotSizeQuery,
  deleteSnapshotCharger,
  deleteSnapshotValueColumns,
  isUndoSnapshotBudgetError,
  parseDeleteSnapshotSizeRow,
  projectDeleteSnapshotBytes,
  undoSnapshotBudgetError
} from './core/delete-history';
import { SharedStorageClassLists } from './core/undo-history';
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
} from './core/integer-utils';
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
} from './core/cell-containment';
import {
  buildCellPackWrappedQuery,
  cellPackApplies,
  CellPackDecoder,
  decodeCellPackRows
} from './core/cell-pack';
import { serializeOperations } from './core/operation-serializer';
import { DatabaseFileChangedError } from './core/database-file-changed';
import { type DatabaseConnectionInvalidatedError, DatabaseTransactionRecoveryError } from './core/database-connection-invalidated';
import { InvocationTimeoutError } from './core/rpc';
import { isReadStatement } from './core/read-statement';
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
} from './core/view-utils';
import {
  assertNoNewBrokenSchemaDependencies,
  captureSchemaDependencySnapshot,
  readHasTriggers,
  SCHEMA_HAS_TRIGGERS_SQL,
  type SchemaDependencySnapshot
} from './core/schema-dependency';
import { findTablesWithMissingModules } from './core/virtual-table-modules';
import {
  assertWebviewTransportPayload,
  MAX_WEBVIEW_AGGREGATE_PAYLOAD_BYTES,
  MAX_WEBVIEW_BINARY_VALUE_BYTES,
  WEBVIEW_TRANSPORT_SURFACES,
  WebviewPayloadLimitError,
  type WebviewPayloadLimitKind
} from './core/webview-transport';
import { crypto } from './platform/cryptoShim';
import { DEFAULT_QUERY_TIMEOUT_MS } from './config';
import {
  normalizeCellTextEncoding,
  validateCellReadTarget,
  validateCellReadWindow
} from './core/cell-read';
import {
  assertCellValueWithinEditLimit,
  assertCellValuesWithinEditLimit,
  assertOversizedCellReplacementExpectation,
  OVERSIZED_CELL_REPLACEMENT_CONFLICT_MESSAGE,
  OversizedCellReplacementRequiredError
} from './core/cell-edit-policy';
import {
  assertBatchHistoryFitsUndoBudget,
  assertBatchPriorLimitResult,
  buildBatchHistorySizePreflight,
  buildBatchPriorLimitQueries
} from './core/batch-update';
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
  COLUMN_DROP_FOREIGN_KEY_FIELD_BYTES_LIMIT,
  COLUMN_DROP_FOREIGN_KEY_VIOLATION_BYTES_LIMIT,
  COLUMN_DROP_FOREIGN_KEY_VIOLATION_LIMIT,
  COLUMN_DROP_TABLE_STATE_SQL,
  COLUMN_DROP_TABLE_TEXT_SQL,
  columnDropValueStates,
  executeSchemaPreservingColumnDrop,
  mapColumnDropTableState,
  restoredColumnTypeSql
} from './core/column-drop';

// ============================================================================
// Utility Functions
// ============================================================================

// Utility functions moved to src/core/sql-utils.ts

// This token never crosses RPC. It distinguishes restoration of a value that
// already existed in history from a user request to create oversized content.
const HISTORY_REPLAY_EDIT_TOKEN = Symbol('history-replay-edit');

interface GuardedCellHistoryEntry {
  rowId: RecordId;
  newRowId?: RecordId;
  columnName: string;
  newValue?: CellValue;
  operation?: ModificationEntry['operation'];
  priorState: StoredCellState;
  postState: StoredCellState;
}

function mergeExactIntegerTextMaps(
  companionTexts: ExactIntegerTextMap | undefined,
  nativeTexts: ExactIntegerTextMap | undefined
): ExactIntegerTextMap | undefined {
  if (!companionTexts) return nativeTexts;
  if (!nativeTexts) return companionTexts;

  const merged: ExactIntegerTextMap = {};
  for (const source of [companionTexts, nativeTexts]) {
    for (const [rowIndex, columns] of Object.entries(source)) {
      const numericRowIndex = Number(rowIndex);
      merged[numericRowIndex] ??= {};
      Object.assign(merged[numericRowIndex], columns);
    }
  }
  return merged;
}

// ============================================================================
// Constants
// ============================================================================

/** Header size for length-prefixed messages (4 bytes, big-endian) */
const HEADER_SIZE = 4;

// Intended query/grid responses are already bounded well below this. Refuse a
// corrupt or compromised worker's advertised multi-gigabyte frame before the
// extension host starts retaining chunks toward that allocation.
const MAX_NATIVE_WORKER_RESPONSE_BYTES = 64 * 1024 * 1024;

/** What a view preview's read answers past the response limits (readPreviewWithinBudget in natives/native-worker.js). */
interface NativePreviewRefusal {
  refused: { kind: WebviewPayloadLimitKind; actualBytes: number; limitBytes: number };
  values?: unknown[][];
  rowCount?: number;
  exactIntegerTexts?: NativeQueryResult['exactIntegerTexts'];
}

/** The terms of `items` in groups of 100, so no expression or call grows past SQLite's limits. */
function inGroups(items: string[], join: (group: string[]) => string): string {
  const groups: string[] = [];
  for (let start = 0; start < items.length; start += 100) groups.push(join(items.slice(start, start + 100)));
  return groups.length === 1 ? groups[0] : join(groups);
}

/**
 * The statements a native view preview reads (readPreviewWithinBudget in
 * natives/native-worker.js), over the preview's source evaluated as in
 * buildExactNumericTextQuery.
 *
 * `values` gives the preview's values, the stored size of each value of the
 * row as one more value where the row has room for it (`withList`: TEXT
 * positive, BLOB negative, anything else 0), and the REAL text where
 * buildExactNumericTextQuery gives it. It leaves out (as NULL) what no
 * response carries: a BLOB past the binary value limit, a TEXT past the
 * aggregate limit. It stops with "integer overflow" at a row whose values
 * take more than twice the aggregate limit, and once the rows up to one take
 * more than that (a running sum over the rows read, which keeps no row it has
 * passed); in a UTF-16 database, whose TEXT is stored at up to twice its UTF-8
 * size, the TEXT limits are twice as large. So the worker never holds much
 * more than one response of values, and an ordinary preview evaluates its
 * source once. `sizes` lists the sizes alone.
 */
export function buildNativePreviewQuery(sourceSql: string, columnCount: number, wide: boolean): {
  sizes: { sql: string; column: string };
  values: { sql: string; transportColumns: string[]; valueColumnCount?: number };
  withList: boolean;
} {
  const ratio = wide ? 2 : 1;
  const most = 2 * ratio * MAX_WEBVIEW_AGGREGATE_PAYLOAD_BYTES;
  const source = Array.from({ length: columnCount }, (_, index) => escapeIdentifier(`__sqlite_explorer_preview_${index}`));
  const withRealText = columnCount * 2 <= SQLITE_MAX_RESULT_COLUMNS;
  const withList = withRealText
    ? (columnCount + 1) * 2 <= SQLITE_MAX_RESULT_COLUMNS
    : columnCount + 1 <= SQLITE_MAX_RESULT_COLUMNS;
  const width = columnCount + (withList ? 1 : 0);
  const values = Array.from({ length: width }, (_, index) => `__sqlite_explorer_preview_value_${index}`);
  const texts = Array.from({ length: width }, (_, index) => `__sqlite_explorer_preview_text_${index}`);
  const sizeColumn = '__sqlite_explorer_preview_sizes';
  const stop = 'abs(-9223372036854775807 - 1)';
  const list = inGroups(
    source.map(column =>
      `CASE typeof(${column}) WHEN 'text' THEN octet_length(${column}) WHEN 'blob' THEN -octet_length(${column}) ELSE 0 END`),
    group => `concat_ws(',', ${group.join(', ')})`
  );
  const rowBytes = inGroups(
    source.map(column => `CASE WHEN typeof(${column}) IN ('text', 'blob') THEN octet_length(${column}) ELSE 0 END`),
    group => `(${group.join(' + ')})`
  );
  const kept = (column: string) =>
    `CASE WHEN typeof(${column}) = 'blob' AND octet_length(${column}) > ${MAX_WEBVIEW_BINARY_VALUE_BYTES} THEN NULL ` +
    `WHEN typeof(${column}) = 'text' AND octet_length(${column}) > ${ratio * MAX_WEBVIEW_AGGREGATE_PAYLOAD_BYTES} THEN NULL ` +
    `ELSE ${column} END`;
  const projected = source.map((column, index) => (index === 0
    ? `CASE WHEN sum(${rowBytes}) OVER (ROWS UNBOUNDED PRECEDING) > ${most} THEN ${stop} ELSE ${kept(column)} END`
    : kept(column)) + ` AS ${escapeIdentifier(values[index])}`);
  if (withList) projected.push(`${list} AS ${escapeIdentifier(values[columnCount])}`);
  if (withRealText) {
    projected.push(...texts.map((text, index) => (index < columnCount
      ? `CASE WHEN typeof(${source[index]}) = 'real' THEN CAST(${source[index]} AS TEXT) END`
      : 'NULL') + ` AS ${escapeIdentifier(text)}`));
  }
  const from =
    `WITH "__sqlite_explorer_preview_source" (${source.join(', ')}) AS (\n` +
    `SELECT * FROM (\n${sourceSql}\n) LIMIT -1 OFFSET 0\n)`;
  return {
    sizes: {
      sql: `${from}\nSELECT ${list} AS ${escapeIdentifier(sizeColumn)} FROM "__sqlite_explorer_preview_source"`,
      column: sizeColumn
    },
    values: {
      sql:
        `${from},\n"__sqlite_explorer_preview_bounded" AS (\nSELECT * FROM "__sqlite_explorer_preview_source" ` +
        `WHERE CASE WHEN ${rowBytes} > ${most} THEN ${stop} ELSE 1 END\n)\n` +
        `SELECT ${projected.join(', ')} FROM "__sqlite_explorer_preview_bounded"`,
      transportColumns: withRealText ? [...values, ...texts] : values,
      ...(withRealText ? { valueColumnCount: width } : {})
    },
    withList
  };
}

/** Whether `data` alone passes the host's response limits, as the WebAssembly engine asks it. */
function passesResponseLimit(data: object): boolean {
  try {
    assertWebviewTransportPayload(data, { surface: WEBVIEW_TRANSPORT_SURFACES.hostResponse });
    return false;
  } catch (error) {
    if (error instanceof WebviewPayloadLimitError) return true;
    throw error;
  }
}


/** Timeout for native worker initialization (ms) */
const INIT_TIMEOUT = 10000;
/**
 * How long a worker whose input was ended may take to close its databases
 * and exit before it is killed. An idle worker needs a few milliseconds; one
 * still inside a statement cannot see the end of its input.
 */
const WORKER_EXIT_GRACE_MS = 2000;
/** How long stopUntilGone waits for a worker's process after SIGKILL before it goes on. */
const WORKER_KILL_WAIT_MS = 1000;

/**
 * The -wal that the open of a worker stopped through `Symbol.asyncDispose`
 * made, by its path, as `dev:ino`. The next open of that database takes a
 * -wal that is still that file as one it made itself.
 */
const walsOfStoppedOpens = new Map<string, string>();

/** The `dev:ino` of a -wal, or undefined where it cannot be read. */
function walIdentity(walPath: string): string | undefined {
  try {
    const found = fs.statSync(walPath, { bigint: true });
    return `${found.dev}:${found.ino}`;
  } catch {
    return undefined;
  }
}

/**
 * The worker's refusal of a file beside the database (a reply marked
 * `sidecar`), in the words the host's own check gives it
 * (`JOURNAL_RECOVERY_REFUSED`): without the tag the worker puts before every
 * error, which names the request (`[open] `). That tag stays in every other
 * error, and in this one's `workerText`, which the output channel gives.
 */
function besideRefusal(text: string, method: string): Error {
  const tag = `[${method}] `;
  return Object.assign(new Error(text.startsWith(tag) ? text.slice(tag.length) : text), {
    code: JOURNAL_RECOVERY_REFUSED,
    workerText: text
  });
}

/** Characters of a worker's stderr that a failed start quotes. */
const STARTUP_STDERR_CHARS = 2000;
/**
 * Bytes kept to decode them, once: even at four bytes a character this is
 * more than STARTUP_STDERR_CHARS, so the byte cut never splits a quoted one.
 */
const STARTUP_STDERR_BYTES = 8 * 1024;

/**
 * What a worker wrote to stderr before ready, for the message of a failed
 * start. Control characters other than newline and tab are replaced: the
 * text reaches the output channel and notifications.
 */
function startupStderrExcerpt(stderr: Buffer): string {
  const text = stderr.toString('utf8');
  const excerpt = text.slice(0, STARTUP_STDERR_CHARS)
    .replace(/\r\n/g, '\n')
    .replace(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g, '\uFFFD')
    .trim();
  return excerpt && text.length > STARTUP_STDERR_CHARS ? `${excerpt}…` : excerpt;
}

/** Timeout for individual queries (ms) */
const QUERY_TIMEOUT = DEFAULT_QUERY_TIMEOUT_MS;
const EXPORT_SPOOL_NAME = '__sqlite_explorer_export_[0-9a-f]{32}';

function isGeneratedExportSpoolStatement(sql: string): boolean {
  const quotedName = `"${EXPORT_SPOOL_NAME}"`;
  return (
    new RegExp(`^CREATE TEMP TABLE ${quotedName} AS SELECT[\\s\\S]+$`, 'i').test(sql)
    || new RegExp(
      `^SELECT CAST\\(rowid AS TEXT\\), \\* FROM ${quotedName} ` +
      'WHERE rowid > \\? ORDER BY rowid LIMIT 1$',
      'i'
    ).test(sql)
    // A batch of rows: the next rows' sizes, then the rows up to a chosen rowid.
    || new RegExp(
      `^SELECT CAST\\(rowid AS TEXT\\), "__export_row_bytes" FROM ${quotedName} ` +
      'WHERE rowid > \\? ORDER BY rowid LIMIT 128$',
      'i'
    ).test(sql)
    || new RegExp(
      `^SELECT CAST\\(rowid AS TEXT\\), \\* FROM ${quotedName} ` +
      'WHERE rowid > \\? AND rowid <= \\? ORDER BY rowid$',
      'i'
    ).test(sql)
    || new RegExp(`^DROP TABLE IF EXISTS temp\\.${quotedName}$`, 'i').test(sql)
  );
}

/** Let a bounded worker query report its own precise timeout before RPC expires. */
const BOUNDED_QUERY_TRANSPORT_MARGIN_MS = 2000;
type NativeRequest = <T = unknown>(method: string, args: unknown[]) => Promise<T>;

// Row-history work sends many generated statements per queryHistoryBatch
// request. Groups are bounded in request bytes (SQL plus parameters) and items.
// The worker gives each unit its own deadline and returns early once a request
// has run for the time budget or produced the response budget, which bounds
// response frames whose size the request cannot predict (RETURNING defaults).
const NATIVE_HISTORY_BATCH_BYTES = 8 * 1024 * 1024;
const NATIVE_HISTORY_BATCH_ITEMS = 512;
const NATIVE_HISTORY_REQUEST_BUDGET_MS = 1000;
// Statements a column restore sends in one request. Between requests the host
// checks the restore's deadline; within one, the worker's deadline is checked
// as each statement's steps add up, so a request of statements that each take
// few steps is bounded by this count.
const NATIVE_RESTORE_STATEMENTS_PER_REQUEST = 64;
const NATIVE_HISTORY_RESPONSE_BUDGET_BYTES = 8 * 1024 * 1024;
/** Distinct texts one queryHistoryBatch call sends once; the worker caches 32 statements. */
const NATIVE_HISTORY_SHARED_TEXTS = 32;
/**
 * The largest value history reads whole. A request returns after the unit
 * that crosses the response budget, so it holds less than the budget plus
 * one unit, and that must stay under the frame cap.
 */
const NATIVE_HISTORY_CELL_MAX_BYTES = MAX_NATIVE_WORKER_RESPONSE_BYTES - 2 * NATIVE_HISTORY_RESPONSE_BUDGET_BYTES;
/**
 * The largest value history reads at all: one that a response carries when
 * it holds nothing else, with room left under the frame cap for its
 * encoding. 1.8.3 deleted and restored rows with such values, and failed
 * past the frame cap by losing the worker.
 */
const NATIVE_HISTORY_LONE_CELL_MAX_BYTES = MAX_NATIVE_WORKER_RESPONSE_BYTES - 1024 * 1024;
/**
 * A history read that one response carries is kept to the bound of the
 * per-cell path's largest response, leaving the rest of the frame cap for
 * the encoding. Beside its value bytes each row and each cell is counted at
 * NATIVE_HISTORY_ITEM_BYTES; the encoding of a row with its rowid, one
 * cell's storage class and its value measured 36 bytes.
 */
const NATIVE_HISTORY_RESPONSE_MAX_BYTES = NATIVE_HISTORY_CELL_MAX_BYTES;
const NATIVE_HISTORY_ITEM_BYTES = 64;

/**
 * The most stored bytes, summed over `columnCount` columns, each of
 * `rowCount` rows may hold for one response to carry them all. Negative when
 * not even empty rows would fit.
 */
export function nativeHistoryRowByteLimit(rowCount: number, columnCount: number): number {
  return Math.floor(NATIVE_HISTORY_RESPONSE_MAX_BYTES / rowCount) - NATIVE_HISTORY_ITEM_BYTES * (columnCount + 1);
}

/**
 * A row's stored bytes in these columns. octet_length reads a TEXT or BLOB
 * size from the record header without loading the value, and a TEXT value's
 * size is that of the bytes buildStoredCellStateProjection returns.
 */
function storedRowBytesSql(columns: readonly string[]): string {
  return joinExpressionTerms(
    columns.map(column => `coalesce(octet_length(${escapeIdentifier(column)}), 0)`),
    '+'
  ) || '0';
}

function approximateParamBytes(params: readonly CellValue[]): number {
  let bytes = 0;
  for (const value of params) {
    if (typeof value === 'string') bytes += value.length * 2;
    else if (value instanceof Uint8Array) bytes += value.byteLength;
    else bytes += 8;
  }
  return bytes;
}

function approximateQueryBytes(query: { sql: string; params: readonly CellValue[] }): number {
  return query.sql.length * 2 + approximateParamBytes(query.params);
}

/** Consecutive groups within both bounds; an item larger than maxBytes stands alone. */
function groupConsecutive<T>(
  items: readonly T[],
  bytesOf: (item: T) => number,
  maxBytes: number = NATIVE_HISTORY_BATCH_BYTES,
  maxItems: number = NATIVE_HISTORY_BATCH_ITEMS
): T[][] {
  const groups: T[][] = [];
  let current: T[] = [];
  let currentBytes = 0;
  for (const item of items) {
    const bytes = bytesOf(item);
    if (current.length > 0 && (current.length >= maxItems || currentBytes + bytes > maxBytes)) {
      groups.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(item);
    currentBytes += bytes;
  }
  if (current.length > 0) groups.push(current);
  return groups;
}

// Every write this engine records in undo history says OR ABORT. That
// overrides a schema ON CONFLICT clause: REPLACE would delete conflicting rows
// history never saw, IGNORE would skip a write history claims, and ROLLBACK
// would end the enclosing transaction.
function buildNativeInsert(
  table: string,
  data: Record<string, CellValue>
): { columns: string[]; sql: string; params: CellValue[] } {
  const columns = Object.keys(data);
  if (columns.length === 0) {
    return { columns, sql: `INSERT OR ABORT INTO ${escapeMainIdentifier(table)} DEFAULT VALUES`, params: [] };
  }
  return {
    columns,
    sql: `INSERT OR ABORT INTO ${escapeMainIdentifier(table)} ` +
      `(${columns.map(escapeIdentifier).join(', ')}) ` +
      `VALUES (${columns.map(() => '?').join(', ')})`,
    params: columns.map(column => data[column])
  };
}

// ============================================================================
// Platform Detection
// ============================================================================

/**
 * Determine the native binary path based on current platform.
 *
 * @param extensionPath - Extension installation directory
 * @returns Path to native binary or null if unsupported
 */
export async function getNativeBinaryPath(extensionPath: string): Promise<string | null> {
  const binaryPath = nativeBinaryPathFor(extensionPath);
  if (binaryPath === null) return null;

  // Verify binary exists
  try {
    await fs.promises.access(binaryPath, fs.constants.F_OK);
    return binaryPath;
  } catch {
    return null;
  }
}

interface NativeFileIdentity {
  canonicalPath: string;
  dev: bigint;
  ino: bigint;
  /**
   * The path with its links followed one name at a time (`fs.realpathSync`),
   * read where an identity is admitted: macOS realpath(3) can name a file
   * that has names in several folders by any of them, which this does not.
   */
  walkedPath?: string;
}

async function readNativeFileIdentity(filePath: string, admitted = false): Promise<NativeFileIdentity> {
  const canonicalPath = await fs.promises.realpath(filePath);
  const stats = await fs.promises.stat(canonicalPath, { bigint: true });
  if (!stats.isFile()) throw new Error('The native database path is no longer a regular file');
  return { canonicalPath, dev: stats.dev, ino: stats.ino, ...(admitted ? { walkedPath: fs.realpathSync(filePath) } : {}) };
}

/**
 * Whether filePath, read as `right`, still leads to the file admitted as
 * `left`: the same device and file number, and the same resolved path. Where
 * the system named another of the file's names, the path followed one name at
 * a time must be the one admitted and lead to that file.
 */
function sameNativeFileIdentity(left: NativeFileIdentity, right: NativeFileIdentity, filePath: string): boolean {
  // Size and timestamps change during ordinary SQLite DML and checkpoints.
  if (left.dev !== right.dev || left.ino !== right.ino) return false;
  if (left.canonicalPath === right.canonicalPath) return true;
  if (left.walkedPath === undefined) return false;
  const walkedPath = fs.realpathSync(filePath);
  const stats = fs.statSync(walkedPath, { bigint: true });
  return walkedPath === left.walkedPath && stats.dev === left.dev && stats.ino === left.ino;
}

/** Most of a main database file that the native worker reads through a memory map. */
export const NATIVE_MMAP_BYTES = 256 * 1024 * 1024;

/** Linux statfs magic numbers (linux/magic.h) of local disk and memory filesystems. */
const LINUX_LOCAL_FILESYSTEM_TYPES = new Set<bigint>([
  0xEF53n,     // ext2, ext3, ext4
  0x58465342n, // xfs
  0x9123683En, // btrfs
  0xF2F52010n, // f2fs
  0x2FC12FC1n, // zfs
  0xCA451A4En, // bcachefs
  0x01021994n, // tmpfs
  0x794C7630n, // overlayfs
]);

/**
 * The identity of the folder `file` is in, as the native worker reads the
 * folder it holds: "device:inode" from the numbers its runtime gives, which
 * are doubles. Undefined on Windows, where the worker keeps the path.
 */
function nativeFolderIdentity(file: string): string | undefined {
  if (process.platform === 'win32') return undefined;
  const stats = fs.statSync(path.dirname(file), { bigint: true });
  return `${Number(stats.dev)}:${Number(stats.ino)}`;
}

/**
 * The native worker's side of a save's copy made through its directory's
 * descriptor (makeOutput and releaseOutput in natives/native-worker.js).
 * Device, number and owner cross as decimal text, never as a JS number, and
 * come back as this process's bigint stat gives them.
 */
function nativeEngineOutput(worker: NativeWorkerProcess, shared: boolean): EngineOutput {
  return {
    shared,
    async make(directory, made, name, mode, inShared) {
      const answer = await worker.call<{ file?: unknown; changed?: unknown; unavailable?: unknown } | undefined>(
        'makeOutput',
        [directory, { dev: String(BigInt.asUintN(64, made.dev)), ino: String(BigInt.asUintN(64, made.ino)), uid: String(BigInt.asUintN(64, made.uid)) }, name, mode,
          ...(inShared ? [true] : [])]
      );
      if (answer?.changed === true) return 'changed';
      const file = typeof answer?.file === 'string' ? /^(\d{1,20}):(\d{1,20})$/.exec(answer.file) : null;
      if (file === null) throw new Error(`The native engine could not make the save's copy: ${String(answer?.unavailable ?? 'it gave no answer')}`);
      return { dev: BigInt.asIntN(64, BigInt(file[1])), ino: BigInt.asIntN(64, BigInt(file[2])) };
    },
    async release(file) {
      await worker.call('releaseOutput', [file]);
    }
  };
}

/** `nativeFolderIdentity`'s form of a folder recorded as `dev:ino` from a bigint stat. */
function asNativeFolder(recorded: string): string {
  return recorded.split(':').map(part => String(Number(part))).join(':');
}

/** `dev:ino` of the folder at `folderPath`, or undefined where there is none. */
function lookUpFolder(folderPath: string): string | undefined {
  try {
    const { dev, ino } = fs.statSync(folderPath, { bigint: true });
    return `${dev}:${ino}`;
  } catch {
    return undefined;
  }
}

/** What a follow-up open says when the folder it follows is no longer the one at the path it was given. */
const FOLDER_MOVED_DURING_OPEN = "The database's folder moved again while it was being opened; try again.";

/**
 * How much of a native main database to read through a memory map.
 *
 * Mapped reads skip a copy per page: COUNT(*) over a 100 MB table takes 2 ms
 * instead of 17. SQLite cannot catch a fault on a mapped page, so an I/O error,
 * or another program truncating the file during a statement, kills the worker
 * where read() would fail that one statement. So only Linux local disk and
 * memory filesystems are mapped, named by statfs magic number. macOS is never
 * mapped: on APFS, removing the mapping at close or exit changes the file's
 * ctime even when the worker only read it, and the atomic save's target check
 * then sees a change it did not make. Windows is never mapped: while the
 * worker maps the file, other programs cannot truncate it.
 */
export async function nativeMemoryMapBytes(
  canonicalPath: string,
  platform: NodeJS.Platform = process.platform,
  statfs: typeof fs.promises.statfs = fs.promises.statfs
): Promise<number> {
  if (platform !== 'linux') return 0;
  let stats;
  try {
    stats = await statfs(canonicalPath, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    // SQLite creates a missing database in this directory.
    stats = await statfs(path.dirname(canonicalPath), { bigint: true });
  }
  return LINUX_LOCAL_FILESYSTEM_TYPES.has(stats.type) ? NATIVE_MMAP_BYTES : 0;
}

/**
 * The folder SQLite makes its temporary files in, in a runtime started with
 * `env`. On macOS and Linux the first of these that is a folder this account
 * may write and enter (unixTempFileDir in sqlite3.c; it asks SQLITE_TMPDIR
 * before them, which `buildSpawnEnv` does not pass on), on Windows the answer
 * of GetTempPathW (winGetTempname). Undefined where the path would be taken
 * from the worker's own folder, which is also SQLite's last resort.
 */
export function nativeTemporaryFolder(env: NodeJS.ProcessEnv, platform: string = process.platform): string | undefined {
  const given = platform === 'win32' ? env.TMP || env.TEMP : env.TMPDIR;
  if (given && !path.isAbsolute(given)) return undefined;
  if (platform === 'win32') return given || undefined;
  return [given, '/var/tmp', '/usr/tmp', '/tmp'].find(folder => {
    if (!folder) return false;
    try {
      fs.accessSync(folder, fs.constants.W_OK | fs.constants.X_OK);
      return fs.statSync(folder).isDirectory();
    } catch {
      return false;
    }
  });
}

// How long an export's spool is written between two looks at its volume: as
// long as SQLite would need for the room left at this rate, within these limits.
const SPOOL_BYTES_PER_MS = 2 * 1024 * 1024;
const SPOOL_LOOK_LEAST_MS = 2;
const SPOOL_LOOK_MOST_MS = 250;

/**
 * Runs `make`, which fills an export's spool, and stops it before it takes
 * the last free space of the volume SQLite's temporary files are on (in
 * `folder`), with the reserve of an export's own file. The volume is looked
 * at meanwhile, rather than the TEMP database limited: what SQLite sorts or
 * collects for a view goes to files of their own there. A volume that does
 * not say what it has free is not judged.
 */
async function leavingFreeSpace<T>(
  folder: string | undefined,
  signal: AbortSignal | undefined,
  make: (signal?: AbortSignal) => Promise<T>
): Promise<T> {
  const free = folder === undefined ? undefined : await freeSpaceOf(fs, folder);
  if (folder === undefined || free === undefined || free <= 0) return make(signal);
  const reserve = freeSpaceReserve(free);
  const stopped = (cause?: unknown): Error => new Error(vsc.l10n.t(
    "The export was stopped before its temporary copy filled the volume that holds '{0}'. The destination was not changed. Free some space there and export again.",
    folder
  ), { cause });
  const full = new AbortController();
  let ended = false;
  let timer: NodeJS.Timeout | undefined;
  const lookAgain = (room: number): void => {
    timer = setTimeout(async () => {
      const left = await freeSpaceOf(fs, folder);
      if (ended) return;
      if (left !== undefined && left < reserve) full.abort(stopped());
      else lookAgain(left === undefined ? room : left - reserve);
    }, Math.min(SPOOL_LOOK_MOST_MS, Math.max(SPOOL_LOOK_LEAST_MS, room / SPOOL_BYTES_PER_MS)));
  };
  lookAgain(free - reserve);
  try {
    return await make(signal ? AbortSignal.any([signal, full.signal]) : full.signal);
  } catch (error) {
    // The volume was full before the next look.
    if (error instanceof Error && /database or disk is full/.test(error.message)) throw stopped(error);
    throw error;
  } finally {
    ended = true;
    clearTimeout(timer);
  }
}

// ============================================================================
// Native Worker Communication
// ============================================================================

// A serialized value starts with this tag and the version of its format.
const WIRE_FORMAT_TAG = 0xff;
const WIRE_FORMAT_VERSION_THE_RUNTIME_READS = 15;
const WIRE_FORMAT_VERSION_OF_V8_15 = 16;
// The id the worker answers with when it could not read what it was sent.
const UNREAD_REQUEST_ID = -1;

/** How many requests held a value `encodeNativeRequest` does not write, and went out as V8 writes them. */
export const nativeRequestsWrittenByV8 = { count: 0 };

/** Set only by the desktop integration API (setDesktopTestEditLimitMs): the limit of an edit statement. */
export const nativeEditLimitForTests: { limitMs: number | undefined } = { limitMs: undefined };

/**
 * V8's own bytes, for a request with a value the extension's writer leaves
 * to it. No request the extension makes holds one, so the first is logged.
 *
 * The bundled runtime reads this format up to version 15 and refuses a newer
 * one ("Data clone error"). V8 15.0, which VS Code runs from 1.139 on, writes
 * version 16. It only writes the lengths and offsets of ArrayBuffers and
 * their views as 64-bit numbers (V8 commit 3f4cb1dd), which below 4 GB are
 * the same bytes as before, and the bytes after the version were compared
 * for 65 values between Node 24 and VS Code 1.145's runtime as well. So such
 * a message is labelled with the version the runtime reads. A version this
 * has not been compared for is left as it is: the engine then answers that
 * it could not read the request (`handleMessage`).
 */
function serializedByV8(msg: unknown): Buffer {
  if (nativeRequestsWrittenByV8.count++ === 0) {
    console.warn('[NativeWorker] A request held a value the extension does not write itself; it was sent as the editor writes it.');
  }
  const serialized = v8.serialize(msg);
  if (serialized[0] === WIRE_FORMAT_TAG && serialized[1] === WIRE_FORMAT_VERSION_OF_V8_15) {
    serialized[1] = WIRE_FORMAT_VERSION_THE_RUNTIME_READS;
  }
  return serialized;
}

/**
 * Write a length-prefixed V8-serialized message.
 *
 * @param stream - Writable stream (stdin)
 * @param msg - Message to send
 */
function writeMessage(stream: NodeJS.WritableStream, msg: unknown): void {
  // Written here, as version 15 of the format, whatever version the
  // editor's V8 writes (`nativeRequestFormat.ts`).
  const serialized = encodeNativeRequest(msg) ?? serializedByV8(msg);
  const header = Buffer.alloc(HEADER_SIZE);
  header.writeUInt32BE(serialized.byteLength, 0);

  stream.write(header);
  stream.write(serialized);
}

/**
 * Native worker process wrapper.
 *
 * Manages the txiki-js child process and provides RPC-style communication.
 */
export class NativeWorkerProcess {
  private process: ChildProcess | null = null;
  /** The process stop() last killed, which stopUntilGone waits for too. */
  private killedProcess: ChildProcess | null = null;
  private messageId = 0;
  private pendingRequests = new Map<number, {
    method: string;
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
    timeout: NodeJS.Timeout;
    signal?: AbortSignal;
    abortListener?: () => void;
  }>();

  private chunks: Buffer[] = [];
  private chunksTotalLength = 0;
  private expectedLength = -1;
  /** Fails a start() still waiting for ready; retire() calls it with its reason. */
  private rejectStart: ((reason: Error) => void) | null = null;
  #writeTimeoutMs = QUERY_TIMEOUT;
  /**
   * call()'s deadline for writes and the reads inside them: max(30 s,
   * queryTimeout), or a day for the calls of an edit the user runs again
   * without the limit (edit-limit.ts).
   */
  get writeTimeoutMs(): number {
    return liftedEditLimit()?.timeoutMs ?? this.#writeTimeoutMs;
  }
  set writeTimeoutMs(timeoutMs: number) {
    this.#writeTimeoutMs = timeoutMs;
  }
  /** Told the whole name of a file SQLite made beside the database without the database's access list. */
  onListMissed?: (name: string) => void;
  /** Told the whole name of a file SQLite made beside the database without the database's group, or with what its folder hands down, a tab, and what it has instead. */
  onRightsMissed?: (text: string) => void;
  /** The output channel's line for each file beside the database the runtime library replaced (`replacedBesideLine`). */
  onReplaced?: (message: string) => void;
  /** What the runtime was started with. */
  environment: NodeJS.ProcessEnv = {};

  constructor(
    private readonly binaryPath: string,
    private readonly workerScript: string
  ) {
    if (!path.isAbsolute(binaryPath)) {
      throw new Error(`Security Error: Expected absolute path for binary, got: ${binaryPath}`);
    }
    if (!path.isAbsolute(workerScript)) {
      throw new Error(`Security Error: Expected absolute path for worker script, got: ${workerScript}`);
    }
  }

  /**
   * Start the native worker process.
   *
   * @returns Promise resolving when worker is ready
   */
  async start(): Promise<void> {
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        // An exit whose stderr never closed is still the cause.
        failStart(exitError ?? new Error('Native worker initialization timed out'));
        this.stop();
      }, INIT_TIMEOUT);

      // Until ready, keep the start of stderr: a dynamic loader names the
      // GLIBC version it lacks there and exits 127.
      let startupStderr: Buffer[] | null = [];
      let startupStderrBytes = 0;
      let exitError: Error | undefined;
      const failStart = (error: Error) => {
        if (!startupStderr) return;
        const excerpt = startupStderrExcerpt(Buffer.concat(startupStderr));
        startupStderr = null;
        this.rejectStart = null;
        clearTimeout(timeout);
        reject(excerpt ? new Error(`${error.message}; stderr: ${excerpt}`, { cause: error }) : error);
      };
      this.rejectStart = failStart;

      // Spawn txiki-js with the worker script
      this.environment = buildSpawnEnv();
      const child = spawn(this.binaryPath, ['run', this.workerScript], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: this.environment,
        shell: false
      });
      this.process = child;

      const handleIpcError = (streamName: string, err: Error) => {
        if (this.process !== child) return;
        const error = new Error(`Native worker ${streamName} failed: ${err.message}`, { cause: err });
        console.error(`[NativeWorker] ${error.message}`);
        this.retire(error);
      };

      // Handle stdout (message responses). A retired child can still deliver
      // the rest of a frame; parsing it would report a second, bogus frame.
      child.stdout?.on('data', (chunk: Buffer) => {
        if (this.process !== child) return;
        try {
          this.handleData(chunk);
        } catch (cause) {
          const error = cause instanceof Error ? cause : new Error(String(cause));
          handleIpcError('response stream', error);
        }
      });
      child.stdout?.on('error', (err: Error) => handleIpcError('response stream', err));
      child.stdin?.on('error', (err: Error) => handleIpcError('request stream', err));

      // Handle stderr (debug output)
      child.stderr?.on('data', (chunk: Buffer) => {
        console.warn('[NativeWorker]', chunk.toString());
        if (startupStderr && startupStderrBytes < STARTUP_STDERR_BYTES) {
          const kept = chunk.subarray(0, STARTUP_STDERR_BYTES - startupStderrBytes);
          startupStderr.push(kept);
          startupStderrBytes += kept.length;
        }
      });
      child.stderr?.on('error', (err: Error) => handleIpcError('diagnostic stream', err));

      // Handle process exit
      child.on('exit', (code) => {
        if (this.process !== child) return;
        const error = new Error(
          code === 0 || code === null
            ? 'Native worker exited unexpectedly'
            : `Native worker process exited with code ${code}`
        );
        if (code !== 0 && code !== null) {
          console.error(`[NativeWorker] Process exited with code ${code}`);
        }
        if (startupStderr) {
          // Node can report the exit before it has read all of stderr; 'close'
          // follows once it has. The initialization timeout bounds the wait.
          exitError = error;
          this.rejectStart = null;
        }
        this.retire(error, false);
      });
      child.on('close', () => {
        if (exitError) failStart(exitError);
      });

      // Handle process errors
      child.on('error', (err) => {
        if (this.process !== child) return;
        this.retire(err, false);
      });

      // Wait for ready signal
      const onReady = (msg: { ready?: boolean }) => {
        if (msg.ready) {
          clearTimeout(timeout);
          startupStderr = null;
          this.rejectStart = null;
          resolve();
        }
      };

      // Temporarily intercept first message for ready signal
      const originalHandler = this.handleMessage.bind(this);
      this.handleMessage = (msg: unknown) => {
        this.handleMessage = originalHandler;
        const typedMsg = msg as { ready?: boolean };
        if (typedMsg.ready) {
          onReady(typedMsg);
        } else {
          originalHandler(msg);
        }
      };
    });
  }

  /**
   * Stop the native worker process at once, by killing it.
   */
  stop(): void {
    this.retire(new Error('Native worker stopped'));
  }

  /**
   * Stop the worker by ending its input. The worker then closes its
   * databases and exits: that releases their file locks and removes a -wal
   * and -shm that hold nothing. A killed worker keeps them until its process
   * is gone, and leaves the two files beside a WAL database it only read; on
   * Windows the database cannot be deleted or renamed meanwhile. Requests
   * fail from this call on, as after stop(). A worker that has not exited
   * after WORKER_EXIT_GRACE_MS is killed.
   *
   * Closing the last connection to a WAL database also checkpoints it, which
   * rewrites the main file from its -wal: the caller must know that the -wal
   * holds nothing (see createNativeDatabaseConnection).
   */
  end(): void {
    const child = this.process;
    this.retire(new Error('Native worker stopped'), false);
    if (!child) return;
    const kill = (): void => { child.kill(); };
    const timer = setTimeout(kill, WORKER_EXIT_GRACE_MS);
    timer.unref();
    child.once('exit', () => clearTimeout(timer));
    try {
      if (child.stdin && !child.stdin.destroyed) child.stdin.end();
      else kill();
    } catch {
      kill();
    }
  }

  /**
   * Kill the worker and resolve when its process is gone, which is when the
   * operating system has released its file locks, or after
   * WORKER_EXIT_GRACE_MS at the latest.
   */
  stopAndWait(): Promise<void> {
    const child = this.process;
    this.stop();
    if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
    return new Promise(resolve => {
      const timer = setTimeout(resolve, WORKER_EXIT_GRACE_MS);
      timer.unref();
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  /**
   * Stop the worker and resolve once its process has ended, which is when the
   * operating system has released its file locks: SIGTERM first, SIGKILL
   * where the process has not ended WORKER_EXIT_GRACE_MS later, and resolve
   * WORKER_KILL_WAIT_MS after that whether or not it has ended. Never rejects.
   * A process an earlier stop() killed is waited for the same way.
   */
  stopUntilGone(): Promise<void> {
    const child = this.process ?? this.killedProcess;
    this.stop();
    if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
    return new Promise(resolve => {
      let afterKill: ReturnType<typeof setTimeout> | undefined;
      const grace = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // Ended meanwhile: its 'exit' resolves.
        }
        afterKill = setTimeout(resolve, WORKER_KILL_WAIT_MS);
        afterKill.unref();
      }, WORKER_EXIT_GRACE_MS);
      grace.unref();
      child.once('exit', () => {
        clearTimeout(grace);
        clearTimeout(afterKill);
        resolve();
      });
    });
  }

  /**
   * Send an RPC request to the worker.
   *
   * @param method - Method name to call
   * @param args - Arguments to pass
   * @param timeoutMs - Host-side transport deadline. Without one, the call is
   *   a write: the worker's deadline is writeTimeoutMs and the host waits the
   *   transport margin longer, so the worker stops the statement and answers
   *   with its own error; the host stops only a worker that does not answer
   * @param signal - Optional cancellation for preemptible worker calls
   * @param workerTimeoutMs - Statement deadline the worker arms when it starts
   *   the request; a read sets it below timeoutMs so its own error arrives first
   * @returns Promise resolving to the result
   */
  async call<T>(
    method: string,
    args: unknown[] = [],
    timeoutMs?: number,
    signal?: AbortSignal,
    workerTimeoutMs?: number
  ): Promise<T> {
    // A request of an edit run without a time limit has none, read or write.
    const lifted = liftedEditLimit()?.timeoutMs;
    const workerMs = lifted ?? workerTimeoutMs ?? timeoutMs ?? this.writeTimeoutMs;
    const transportMs = lifted !== undefined
      ? lifted + BOUNDED_QUERY_TRANSPORT_MARGIN_MS
      : timeoutMs ?? this.writeTimeoutMs + BOUNDED_QUERY_TRANSPORT_MARGIN_MS;
    if (!this.process || !this.process.stdin) {
      throw new Error('Native worker not running');
    }
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException('The operation was aborted', 'AbortError');
    }
    // The worker steps a read with writes refused (requestOnlyReads in
    // native-worker.js). Every generic query passes through here, so the
    // statement is classified in one place for all callers.
    if (method === 'query') {
      args = [args[0], args[1], typeof args[0] === 'string' && isReadStatement(args[0])];
    } else if (method === 'querySingle') {
      args = [args[0], args[1], args[2], typeof args[0] === 'string' && isReadStatement(args[0])];
    } else if (method === 'queryBatch' && Array.isArray(args[0])) {
      args = [args[0], (args[0] as Array<{ sql?: unknown }>).every(
        query => typeof query?.sql === 'string' && isReadStatement(query.sql)
      )];
    }

    const id = ++this.messageId;

    return new Promise((resolve, reject) => {
      const removeAbortListener = () => {
        if (signal && abortListener) {
          signal.removeEventListener('abort', abortListener);
        }
      };
      const timeout = setTimeout(() => {
        this.pendingRequests.delete(id);
        removeAbortListener();
        const timeoutError = new InvocationTimeoutError(
          method,
          method === 'queryBounded'
            ? `Query execution timed out after ${transportMs}ms`
            : `Request ${method} timed out`
        );
        // A synchronous SQLite call cannot consume another request after the
        // host abandons it. Terminate the worker so one hostile query cannot
        // leave the document permanently queued behind orphaned native work.
        this.stop();
        reject(timeoutError);
      }, transportMs);

      const abortListener = signal && (
        method === 'queryBounded' || method === 'workspaceQuery' || method === 'workspaceQueryPlan'
        || method === 'queryExportSpool' || method === 'vacuumInto'
      )
        ? () => {
            if (!this.pendingRequests.has(id) || !this.process?.stdin) return;
            const cancelId = ++this.messageId;
            try {
              writeMessage(this.process.stdin, {
                id: cancelId,
                method: 'cancel',
                args: [id]
              });
            } catch (cause) {
              const error = cause instanceof Error ? cause : new Error(String(cause));
              this.retire(error);
            }
          }
        : undefined;

      this.pendingRequests.set(id, {
        method,
        resolve: resolve as (value: unknown) => void,
        reject,
        timeout,
        signal,
        abortListener
      });

      if (abortListener) signal!.addEventListener('abort', abortListener, { once: true });

      try {
        writeMessage(this.process!.stdin!, { id, method, args, timeoutMs: workerMs });
      } catch (cause) {
        const error = cause instanceof Error ? cause : new Error(String(cause));
        this.retire(error);
      }
    });
  }

  /**
   * Handle incoming data from stdout.
   */
  private handleData(chunk: Buffer): void {
    this.chunks.push(chunk);
    this.chunksTotalLength += chunk.length;

    while (this.chunksTotalLength >= HEADER_SIZE) {
      if (this.expectedLength < 0) {
        // Read length header
        if (this.chunks[0].length >= HEADER_SIZE) {
          // Fast path: header is in the first chunk
          this.expectedLength = this.chunks[0].readUInt32BE(0);
        } else {
          // Slow path: header is split across chunks
          const header = Buffer.alloc(HEADER_SIZE);
          let copied = 0;
          for (const c of this.chunks) {
            const len = Math.min(c.length, HEADER_SIZE - copied);
            c.copy(header, copied, 0, len);
            copied += len;
            if (copied === HEADER_SIZE) break;
          }
          this.expectedLength = header.readUInt32BE(0);
        }
        if (this.expectedLength > MAX_NATIVE_WORKER_RESPONSE_BYTES) {
          const error = new Error(
            `Native worker response frame ${this.expectedLength} bytes exceeds the ` +
            `${MAX_NATIVE_WORKER_RESPONSE_BYTES}-byte limit`
          );
          console.error(`[NativeWorker] ${error.message}`);
          this.retire(error);
          return;
        }
      }

      const totalNeeded = HEADER_SIZE + this.expectedLength;
      if (this.chunksTotalLength < totalNeeded) {
        // Need more data
        break;
      }

      // We have the full message
      // Note: We concat only when we have the full message, avoiding O(N^2) copying for large payloads
      const fullBuffer = Buffer.concat(this.chunks);
      const body = fullBuffer.subarray(HEADER_SIZE, totalNeeded);

      // An undecodable frame cannot be matched to its request, which would
      // otherwise wait for its timeout. Treat it like an oversized frame.
      let msg: unknown;
      try {
        msg = v8.deserialize(body);
      } catch (cause) {
        const error = new Error('Native worker response frame could not be deserialized', { cause });
        console.error('[NativeWorker] Failed to deserialize message:', cause);
        this.retire(error);
        return;
      }
      this.handleMessage(msg);

      // Handle remaining data
      const remaining = fullBuffer.subarray(totalNeeded);
      this.chunks = [];
      this.chunksTotalLength = 0;
      this.expectedLength = -1;

      if (remaining.length > 0) {
        this.chunks.push(remaining);
        this.chunksTotalLength = remaining.length;
      }
    }
  }

  /**
   * Handle a parsed message.
   */
  private handleMessage(msg: unknown): void {
    const typedMsg = msg as {
      id?: number;
      result?: unknown;
      error?: string;
      cancelled?: boolean;
      sidecar?: boolean;
      listMissed?: unknown;
      rightsMissed?: unknown;
      replaced?: unknown;
    };

    if (typedMsg.id === undefined) {
      return;
    }
    if (typeof typedMsg.listMissed === 'string') this.onListMissed?.(typedMsg.listMissed);
    if (typeof typedMsg.rightsMissed === 'string' && typedMsg.rightsMissed.includes('\t')) this.onRightsMissed?.(typedMsg.rightsMissed);
    // Each file beside the database the runtime library replaced is said, every time.
    sayReplaced(typedMsg.replaced, this.onReplaced);

    if (typedMsg.id === UNREAD_REQUEST_ID && typedMsg.error) {
      // The worker could not read a request, so it cannot say which one, and
      // that request would wait out its whole time limit. Every request in
      // flight fails now, with the worker's reason, and the worker is stopped.
      this.retire(new Error(`The native engine could not read a request: ${typedMsg.error}`));
      return;
    }

    const pending = this.pendingRequests.get(typedMsg.id);
    if (!pending) {
      return;
    }

    this.pendingRequests.delete(typedMsg.id);
    clearTimeout(pending.timeout);
    if (pending.signal && pending.abortListener) {
      pending.signal.removeEventListener('abort', pending.abortListener);
    }

    if (pending.signal?.aborted) {
      // SQLite may finish just before the worker observes the cancel RPC. The
      // caller still cancelled while the request was outstanding, so do not
      // surface a stale successful result.
      pending.reject(
        pending.signal.reason ?? new DOMException('The operation was aborted', 'AbortError')
      );
    } else if (typedMsg.cancelled) {
      pending.reject(
        pending.signal?.reason ?? new DOMException('The operation was aborted', 'AbortError')
      );
    } else if (typedMsg.error) {
      // A file beside the database that the worker or its runtime library did
      // not use is refused as the host's own check refuses it.
      pending.reject(typedMsg.sidecar === true
        ? besideRefusal(typedMsg.error, pending.method)
        : new Error(typedMsg.error));
    } else {
      pending.resolve(typedMsg.result);
    }
  }

  private retire(reason: Error, killProcess: boolean = true): void {
    const process = this.process;
    this.process = null;
    if (killProcess && process) {
      this.killedProcess = process;
      process.kill();
    }
    this.chunks = [];
    this.chunksTotalLength = 0;
    this.expectedLength = -1;
    this.cleanup(reason);
    this.rejectStart?.(reason);
  }

  /**
   * Clean up pending requests.
   */
  private cleanup(reason: Error = new Error('Native worker stopped')): void {
    for (const [, pending] of this.pendingRequests) {
      clearTimeout(pending.timeout);
      if (pending.signal && pending.abortListener) {
        pending.signal.removeEventListener('abort', pending.abortListener);
      }
      pending.reject(reason);
    }
    this.pendingRequests.clear();
  }
}

// ============================================================================
// Database Connection Factory
// ============================================================================

interface NativeQueryResult {
  columns: string[];
  values: CellValue[][];
  rowCount?: number;
  exactIntegerTexts?: ExactIntegerTextMap;
  resultSets?: NativeQueryResult[];
}

interface NativeQueryBatchResult {
  results: NativeQueryResult[];
}

interface NativeGridPagePreparation {
  encoding: unknown;
  cellHelpers: boolean;
  /** Present once per connection, when the runtime library failed to load. */
  cellHelperError?: string;
  /** Whether the loaded library serves packed grid pages. */
  cellPack: boolean;
  /** Present once per connection, when the library loaded without a usable pack function. */
  cellPackError?: string;
  /** Whether the loaded library has sqlite_explorer_like_any for global filters. */
  likeAny?: boolean;
  /** Present once per connection, when the library loaded without a usable like_any. */
  likeAnyError?: string;
}

interface NativeCompileBatchResult {
  errors: Array<string | null>;
}

// Helper to safely map rows by column name
/** @internal */
export function mapRowsByName<T = Record<string, CellValue>>(result: NativeQueryResult | undefined | null, mapping: Record<string, string>): T[] {
  if (!result || !result.columns || !result.values) return [];

  const headers = result.columns;
  const headerMap = new Map(headers.map((h, i) => [h, i]));

  return result.values.map((row) => {
    const obj: Record<string, CellValue> = {};
    for (const [targetProp, sourceCol] of Object.entries(mapping)) {
      const idx = headerMap.get(sourceCol);
      if (idx !== undefined) {
        obj[targetProp] = row[idx];
      }
    }
    return obj as T;
  });
}

/**
 * Check if native SQLite is available on this platform.
 *
 * @param extensionPath - Extension installation directory
 * @returns True if native binary is available
 */
export async function isNativeAvailable(extensionPath: string): Promise<boolean> {
  if (uiKindToString(vsc.env.uiKind) === 'web') {
    return false;
  }
  return (await getNativeBinaryPath(extensionPath)) !== null;
}

/**
 * Native grid pages that take 'checked' transport read one
 * sqlite_explorer_cell_pack() BLOB per 100 values of each row and decode it
 * on the host. Every packed cell carries a fixed-size descriptor, so a page of
 * many short values can be several times its queryNumeric size: past
 * maxBytes of packed data the worker returns nothing and the page is read
 * through queryNumeric, well inside MAX_NATIVE_WORKER_RESPONSE_BYTES.
 */
export const nativeGridRowPack = { enabled: true, maxBytes: 32 * 1024 * 1024 };

/**
 * A WITHOUT ROWID batch edit that cannot move a row or change another one runs
 * its per-row statements in a few requests (updateNativePrimaryKeyRowsTogether).
 * Off, every such batch takes the per-row sequence; tests compare the two.
 */
export const nativePrimaryKeyBatch = { enabled: true };

/**
 * Fetch a packed page and decode it on the host into what queryNumeric
 * returns: transport rows cut before the REAL text columns, REAL text that
 * differs from the number in exactIntegerTexts, and txiki's integer types
 * (a Number when safe, BigInt only beyond 2^53). Returns why the page must be
 * read through queryNumeric instead, when it must.
 */
async function fetchNativePackedPage(
  callRead: <T>(method: string, args: unknown[]) => Promise<T>,
  sourceSql: string,
  params: CellValue[],
  containmentQuery: CellContainmentQuery
): Promise<{ result: NativeQueryResult } | { fallback: string }> {
  const packed = await callRead<{ values?: unknown[][]; tooLarge?: true }>('queryPacked', [
    buildCellPackWrappedQuery(sourceSql, containmentQuery, true, true),
    params,
    nativeGridRowPack.maxBytes
  ]);
  if (packed.tooLarge) return { fallback: `packs to more than ${nativeGridRowPack.maxBytes} bytes` };
  if (!packed.values) throw new Error('Packed page response has no rows');
  // The statement returns NULL for a chunk longer than its cell window allows.
  if (packed.values.some(row => row.includes(null))) return { fallback: 'holds a TEXT preview longer than its cell window' };
  const decoder = new CellPackDecoder(containmentQuery);
  const decoded = decodeCellPackRows(packed.values, containmentQuery, decoder);
  // The host decodes non-plain TEXT as sql.js does, not as txiki's binding,
  // so such a page is read again; only that read's rows are returned.
  if (decoder.nonPlainTextValues > 0) return { fallback: 'holds TEXT that is not plain UTF-8' };
  const logicalColumnCount = containmentQuery.primaryTransportColumnCount;
  // Decoded rows end before any REAL text; the decoder kept the texts that differ.
  const values = decoded.map(out => {
    for (let column = 0; column < out.length; column++) {
      const value = out[column];
      if (typeof value === 'bigint' && Number.isSafeInteger(Number(value))) out[column] = Number(value);
    }
    return out as CellValue[];
  });
  const exactIntegerTexts = decoder.exactTexts;
  return {
    result: {
      columns: containmentQuery.numericTransport.transportColumns.slice(0, logicalColumnCount),
      values,
      rowCount: values.length,
      ...(exactIntegerTexts ? { exactIntegerTexts } : {})
    } as NativeQueryResult
  };
}

/**
 * Refuse a pipe at the rollback journal path beside `databasePath`: SQLite
 * opens that journal by name without O_NONBLOCK, so its open would wait there
 * until the request's deadline. Anything else, including an open refused for
 * another reason, is left to SQLite.
 */
function refuseJournalPipe(databasePath: string): void {
  const journalPath = `${databasePath}-journal`;
  // A link, a pipe, a socket or a device under the name is not opened, here or
  // by SQLite; the open goes on to the WebAssembly engine, which reads the
  // main file read-only.
  const refuse = (kind: string): never => {
    throw new Error(`Cannot open the database: its rollback journal '${journalPath}' is ${kind}${kind.endsWith('under another name') ? '' : ', not a regular file'}`);
  };
  // O_NONBLOCK, O_NOFOLLOW: POSIX only. Never the database or its log index
  // under a second name, nor on Windows a file other than the one looked at
  // (`openJournalName`).
  const opened = openJournalName(fs, journalPath, () => fs.openSync(journalPath, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOFOLLOW ?? 0)));
  if (opened.kind !== undefined) refuse(opened.kind);
  // A link at the name, which the open did not follow.
  if ((opened.error as NodeJS.ErrnoException | undefined)?.code === 'ELOOP') refuse('a symbolic link');
  // Nor is the null device or a link whose text is /dev/null: they are left
  // to SQLite, which reads them as an empty journal. Nor is a name that cannot be opened.
  if (opened.fd === undefined) return;
  const fd = opened.fd;
  try {
    if (fs.fstatSync(fd).isFIFO()) {
      throw new Error(`Cannot open the database: its rollback journal '${journalPath}' is not a regular file`);
    }
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Create a native database connection.
 *
 * Spawns the txiki-js runtime and establishes communication.
 *
 * @param extensionUri - Extension installation directory URI
 * @param _reporter - Optional telemetry reporter
 * @param outputChannel - Optional extension output channel for worker diagnostics
 * @returns Connection bundle with native worker
 */
export async function createNativeDatabaseConnection(
  extensionUri: vsc.Uri,
  _reporter?: TelemetryReporter,
  outputChannel?: vsc.OutputChannel | null,
  queryTimeout: number = DEFAULT_QUERY_TIMEOUT_MS
): Promise<DatabaseConnectionBundle> {
  const extensionPath = extensionUri.fsPath;
  const binaryPath = await getNativeBinaryPath(extensionPath);

  if (!binaryPath) {
    throw new Error('Native SQLite not available on this platform');
  }

  const workerScript = path.join(extensionPath, 'natives', 'native-worker.js');
  const queryPlanLibrary = path.join(path.dirname(binaryPath), `query-plan.${process.platform === 'darwin' ? 'dylib' : process.platform === 'win32' ? 'dll' : 'so'}`);

  // Verify worker script exists
  if (!fs.existsSync(workerScript)) {
    throw new Error('Native worker script not found');
  }

  // Create and start worker
  const worker = new NativeWorkerProcess(binaryPath, workerScript);
  // Said once: the runtime library gives the files SQLite makes beside a
  // database the database's access list, and names one where that failed.
  let listMissedReported = false;
  worker.onListMissed = name => {
    if (listMissedReported) return;
    listMissedReported = true;
    outputChannel?.appendLine(`[NativeWorker] '${name}', which SQLite made beside the database, has the database's mode but not its access list.`);
  };
  // Said once: the runtime library gives those files the database's group,
  // and nothing their folder hands down, and names one where that failed.
  let rightsMissedReported = false;
  worker.onRightsMissed = text => {
    if (rightsMissedReported) return;
    rightsMissedReported = true;
    const at = text.indexOf('\t');
    outputChannel?.appendLine(`[NativeWorker] '${text.slice(0, at)}', which SQLite made beside the database, ${text.slice(at + 1)}.`);
  };
  worker.onReplaced = message => outputChannel?.appendLine(`[NativeWorker] ${message}`);
  // Writes, and the reads inside them, get at least the fixed QUERY_TIMEOUT:
  // an interrupted write rolls back the whole transaction (see
  // queryNativeBatch), so a short queryTimeout must not cut one short. A
  // longer queryTimeout raises it.
  worker.writeTimeoutMs = nativeEditLimitForTests.limitMs ?? Math.max(QUERY_TIMEOUT, queryTimeout);
  await worker.start();
  const sendNative: NativeRequest = (method, args) => worker.call(method, args);
  // Reads get queryTimeout as the worker's statement deadline, so a slow one
  // fails with the worker's own error and the worker stays usable; the host
  // deadline adds the margin and stops only a worker that no longer answers.
  const callRead = <T>(method: string, args: unknown[]): Promise<T> => worker.call<T>(
    method, args, queryTimeout + BOUNDED_QUERY_TRANSPORT_MARGIN_MS, undefined, queryTimeout
  );
  let currentOperations: DatabaseOperations | undefined;
  let invalidationEmitter: vsc.EventEmitter<DatabaseConnectionInvalidatedError> | undefined;
  let openedFileUncheckedReported = false;

  const exportNativeDatabase = async (signal?: AbortSignal): Promise<Uint8Array> => {
    // The txiki SQLite binding has no in-memory serialize primitive. Give
    // VACUUM INTO a private, collision-resistant host path and always remove it;
    // a predictable /tmp filename is both non-portable and racy.
    // Spelled as the file's own path: on Windows the runtime library opens a
    // database only by that (path_refusal in src/runtime/query-plan.c), and the
    // temporary folder can be given with short names.
    const scratchDirectory = fs.realpathSync.native(await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'sqlite-explorer-export-')
    ));
    const snapshotPath = path.join(scratchDirectory, 'snapshot.sqlite');
    try {
      await worker.call(
        'vacuumInto',
        [snapshotPath, queryTimeout],
        queryTimeout + BOUNDED_QUERY_TRANSPORT_MARGIN_MS,
        signal
      );
      signal?.throwIfAborted();
      const content = await fs.promises.readFile(snapshotPath);
      signal?.throwIfAborted();
      return new Uint8Array(content);
    } finally {
      await fs.promises.rm(scratchDirectory, { recursive: true, force: true });
    }
  };

  // The database this bundle has open, and whether its -wal was there before.
  let openedPath: string | undefined;
  /** The folder the worker holds the file in (`openedPath`), held here too (`holdFolder`). */
  let openedIn: HeldFolder | undefined;
  let walExistedBeforeOpen = false;

  /**
   * Whether closing the open database leaves every file as it was found.
   * The last connection to close a WAL database checkpoints it: the changes
   * waiting in its -wal are written into the main file and the -wal is
   * deleted. That must not happen to a database someone only looked at, nor
   * silently merge the edits made here, so the database is closed only when
   * its -wal was created by this open (or by the open of a worker stopped
   * before it, walsOfStoppedOpens) and still holds nothing; closing then
   * removes it and the -shm again. A connection opened read-only removes
   * neither: SQLite leaves both, empty, and they are not removed here, where
   * another program may have opened them since.
   */
  const closingChangesNothing = (): boolean => {
    if (!openedPath) return true;
    if (walExistedBeforeOpen) return false;
    try {
      return fs.statSync(`${openedPath}-wal`).size === 0;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT';
    }
  };

  /** Whether this open left an empty -wal (and its -shm) beside the database. */
  const leftEmptyWal = (): boolean => {
    if (!openedPath || walExistedBeforeOpen) return false;
    try {
      return fs.statSync(`${openedPath}-wal`).size === 0;
    } catch {
      return false;
    }
  };

  // Termination handler. Closing the database is worth its few milliseconds
  // only when it removes files this open created: for any other database the
  // kill releases the file sooner (on Windows 1 ms against about 25 before
  // it can be deleted or renamed), and for one whose -wal holds changes a
  // close would rewrite the main file.
  const terminateWorker = () => {
    invalidationEmitter?.dispose();
    openedIn?.close();
    openedIn = undefined;
    if (leftEmptyWal()) worker.end();
    else worker.stop();
  };
  // Stops the worker by a signal, whatever its -wal holds, and resolves once
  // its process has ended (stopUntilGone). A -wal this open made goes to the
  // next open of the file (walsOfStoppedOpens).
  const stopWorkerUntilGone = (): Promise<void> => {
    invalidationEmitter?.dispose();
    openedIn?.close();
    openedIn = undefined;
    if (openedPath && !walExistedBeforeOpen) {
      const walPath = `${openedPath}-wal`;
      const made = walIdentity(walPath);
      if (made) walsOfStoppedOpens.set(walPath, made);
    }
    return worker.stopUntilGone();
  };

  return {
    workerMethods: {
      initializeDatabase: async (...args: unknown[]) => worker.call('open', args),
      runQuery: async (sql: string, params?: CellValue[]) => currentOperations
        ? currentOperations.executeQuery(sql, params)
        : worker.call('query', [sql, params]),
      exportDatabase: () => currentOperations
        ? currentOperations.serializeDatabase()
        : exportNativeDatabase(),
      [Symbol.dispose]: terminateWorker,
      [Symbol.asyncDispose]: stopWorkerUntilGone
    },

    /**
     * Establish a database connection through the native worker.
     */
    async establishConnection(
      fileUri: vsc.Uri,
      displayName: string,
      forceReadOnly?: boolean,
      _autoCommit?: boolean,
      _backupEngine?: 'native' | 'wasm',
      // The folder (`dev:ino`) a document that follows its file opens it in.
      followedFolder?: string
    ) {
      const filePath = fileUri.fsPath;
      let readOnly = forceReadOnly ?? false;
      let identity: NativeFileIdentity;
      // The folder of the file SQLite has open, as it was at the open.
      let openedFolder: string | undefined;
      /** `openedFolder` where the worker reported the file it opened by its name there. */
      let openedWithin: string | undefined;
      let folderListener: ((error: Error) => void) | undefined;
      let folderMovedListener: (() => void) | undefined;
      let invalidatedError: DatabaseConnectionInvalidatedError | undefined;
      let closingInvalidatedWorker: Promise<never> | undefined;
      // Where the open could not be checked by the file it reached: a folder
      // on the way to it that other accounts may rename in (`othersCanRenameIn`).
      let openedByName: string | undefined;
      // Whether the worker makes a save's copy through its directory's descriptor (makeOutput), also in a folder of other files.
      let engineOutputs = false;
      let engineOutputsShared = false;
      invalidationEmitter?.dispose();
      const connectionInvalidationEmitter = new vsc.EventEmitter<DatabaseConnectionInvalidatedError>();
      invalidationEmitter = connectionInvalidationEmitter;

      const retireConnection = (error: DatabaseConnectionInvalidatedError): Promise<never> => {
        if (closingInvalidatedWorker) return closingInvalidatedWorker;
        invalidatedError = error;
        // Close gracefully so open read sessions and any snapshot transaction are
        // released. Reopening and discarding history require an explicit reload.
        closingInvalidatedWorker = (async () => {
          try {
            await worker.call('close');
          } catch (closeError) {
            outputChannel?.appendLine(`[NativeWorker] Closing an invalidated database failed: ${String(closeError)}`);
          } finally {
            worker.stop();
          }
          throw error;
        })();
        try {
          connectionInvalidationEmitter.fire(error);
        } catch (listenerError) {
          outputChannel?.appendLine(`[NativeWorker] Database invalidation listener failed: ${String(listenerError)}`);
        }
        return closingInvalidatedWorker;
      };
      const invalidateConnection = (cause?: unknown): Promise<never> => (
        retireConnection(new DatabaseFileChangedError({ cause }))
      );

      /**
       * Whether the file is in its folder elsewhere: another folder is at the
       * path the worker opened it by, while the folder the worker holds still
       * has it under its name. Requests are then made there, where the worker
       * makes them (natives/native-worker.js: enterDatabaseFolder).
       */
      const movedWithFolder = (): boolean => {
        if (!openedIn || !openedPath) return false;
        if (lookUpFolder(path.dirname(openedPath)) === openedIn.identity) return false;
        const entry = openedIn.entry(path.basename(openedPath));
        return entry?.isFile === true && entry.dev === identity.dev && entry.ino === identity.ino;
      };

      const assertCurrentFile = async (): Promise<void> => {
        if (invalidatedError) throw invalidatedError;
        if (movedWithFolder()) {
          folderMovedListener?.();
          return;
        }
        try {
          if (sameNativeFileIdentity(identity, await readNativeFileIdentity(filePath), filePath)) return;
        } catch (error) {
          return invalidateConnection(error);
        }
        return invalidateConnection();
      };

      const openTrackedDatabase = async (expectedIdentity?: NativeFileIdentity): Promise<void> => {
        let before: NativeFileIdentity | undefined;
        try {
          before = await readNativeFileIdentity(filePath, true);
        } catch (error) {
          if (expectedIdentity) return invalidateConnection(error);
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
        if (expectedIdentity && (!before || !sameNativeFileIdentity(expectedIdentity, before, filePath))) {
          return invalidateConnection();
        }
        // Pin the resolved spelling too: SQLite's sidecar paths must not follow
        // a different symlink target from the identity we admitted.
        const openPath = before?.canonicalPath ?? filePath;
        let mmapBytes = 0;
        try {
          mmapBytes = await nativeMemoryMapBytes(openPath);
        } catch (error) {
          outputChannel?.appendLine(
            `[NativeWorker] Reading ${displayName} without a memory map: its filesystem could not be identified (${error instanceof Error ? error.message : String(error)}).`
          );
        }
        // The worker opens the database from inside the folder these checks
        // read (natives/native-worker.js: enterDatabaseFolder), or refuses.
        const seen = process.platform === 'win32' ? undefined : fs.statSync(path.dirname(openPath), { bigint: true });
        const folder = seen && `${Number(seen.dev)}:${Number(seen.ino)}`;
        // Held from here on, so that the folder these checks read is the one used.
        let holding = seen && holdFolder(fs, path.dirname(openPath), `${seen.dev}:${seen.ino}`);
        try {
          // A document that follows its file opens it only in the folder it follows.
          if (followedFolder !== undefined && folder !== undefined && folder !== asNativeFolder(followedFolder)) {
            if (expectedIdentity) return invalidateConnection();
            throw new Error(FOLDER_MOVED_DURING_OPEN);
          }
          // A read-only connection reads the files beside the database too.
          refuseJournalPipe(openPath);
          // Whose they are is judged by the worker: by its library's VFS where that
          // replaces a refused file, else by its own check, which refuses as here.
          if (readOnly) assertSidecarsUsable(openPath, true);
          else assertJournalRecoverable(openPath, false, false, undefined, true);
          if (nativeFolderIdentity(openPath) !== folder) return invalidateConnection();
          // A -wal that the open of a worker stopped before this one made, and
          // that is still that file, counts as made by this open.
          const walPath = `${openPath}-wal`;
          const handedOn = walsOfStoppedOpens.get(walPath);
          walsOfStoppedOpens.delete(walPath);
          walExistedBeforeOpen = fs.existsSync(walPath)
            && (handedOn === undefined || walIdentity(walPath) !== handedOn);
          openedPath = openPath;
          const opened = await worker.call<{ file?: unknown; fileCheckError?: unknown; outputs?: unknown; outputsShared?: unknown } | undefined>(
            // The private groups go as a plain array of numbers (privateGroupsForRuntime), which this
            // extension's own request writer writes (nativeRequestFormat.ts).
            'open', [openPath, readOnly, mmapBytes, queryPlanLibrary, folder, accountHasOwnGroup(fs), privateGroupsForRuntime(fs)]
          );
          engineOutputs = opened?.outputs === true;
          engineOutputsShared = engineOutputs && opened?.outputsShared === true;
          const after = await readNativeFileIdentity(filePath, true);
          if (before && !sameNativeFileIdentity(before, after, filePath)) return invalidateConnection();
          // The worker reports the file of the handle SQLite opened.
          // Windows makes no record of a handle's file on some volumes, where the
          // name, looked up before and after the open, is all there is.
          if (typeof opened === 'object' && opened !== null && 'file' in opened && (opened.file !== null || process.platform !== 'win32')) {
            if (!nativeOpenedFileIs(opened.file, after)) return invalidateConnection();
            // Opened by its name inside that folder, which the worker holds.
            if (seen) openedWithin ??= `${seen.dev}:${seen.ino}`;
          } else if (opened?.file === null || typeof opened?.fileCheckError === 'string') {
            if (!openedFileUncheckedReported) {
              openedFileUncheckedReported = true;
              outputChannel?.appendLine(
                `[NativeWorker] The runtime library could not report the file of native connections: ${opened.fileCheckError ?? 'none was recorded'}`
              );
            }
            if (!expectedIdentity && process.platform !== 'win32') {
              const folder = path.dirname(openPath);
              try {
                openedByName = othersCanRenameIn(fs, folder);
              } catch {
                // Not known, so not trusted.
                openedByName = folder;
              }
            }
          }
          identity = after;
          const { dev, ino } = seen ?? fs.statSync(path.dirname(openPath), { bigint: true });
          openedFolder ??= `${dev}:${ino}`;
          openedIn?.close();
          if (holding?.identity === openedFolder) [openedIn, holding] = [holding, undefined];
          else openedIn = holdFolder(fs, path.dirname(openPath), openedFolder);
        } finally {
          holding?.close();
        }
      };

      /**
       * Where a save reads its copy of the file from: by its name, unless the
       * folder now at the path is not the one it was opened from and other
       * accounts can change it (`assertFolderKept`). On macOS it is then read
       * through the folder it was opened from, by its device and number
       * (`/.vol/<device>/<folder>/<name>`).
       */
      const copySource = (): string | undefined => {
        if (process.platform !== 'darwin' || !openedFolder || !openedPath) return undefined;
        if (movedWithFolder()) return openedIn!.inside(path.basename(openedPath));
        try {
          assertFolderKept(fs, path.dirname(openedPath), openedFolder, displayName, line => outputChannel?.appendLine(line));
          return undefined;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
          if (!isFolderRefusal(error)) throw error;
          const [device, folder] = openedFolder.split(':');
          return `/.vol/${device}/${folder}/${path.basename(openedPath)}`;
        }
      };

      const withCurrentFile = async <T>(operation: () => Promise<T>, inFolder = true): Promise<T> => {
        await assertCurrentFile();
        if (inFolder && openedFolder && !movedWithFolder()) {
          try {
            openedFolder = assertFolderKept(fs, path.dirname(openedPath!), openedFolder, displayName, line => outputChannel?.appendLine(line));
          } catch (error) {
            folderListener?.(error as Error);
            throw error;
          }
        }
        try {
          const result = await operation();
          // Do not publish a result if replacement occurred during asynchronous
          // native work. The next operation can only use an explicit reload.
          await assertCurrentFile();
          return result;
        } catch (error) {
          await assertCurrentFile();
          throw error;
        }
      };

      // Open database
      // Note: If this fails (e.g., SQLite error 14: unable to open database file),
      // the error will propagate up. Common causes on macOS:
      // - File doesn't exist
      // - Permission denied (sandboxing, Gatekeeper)
      // - File is locked by another process
      // - Path encoding issues with special characters
      try {
        if (!readOnly) readOnly = !(await canPersistLocalDatabase(filePath));
        await openTrackedDatabase();
      } catch (err) {
        // Re-throw with more context to help debugging
        const message = err instanceof Error ? err.message : String(err);
        throw new Error(`Failed to open database "${displayName}": ${message}. Path: ${filePath}`, { cause: err });
      }

      // Public mutating operations are wrapped below with a per-connection
      // promise-chain lock. The raw implementation is used for internal
      // facade-to-facade calls so composite operations do not deadlock.
      const createSavepointName = (prefix: string): string => (
        escapeIdentifier(`${prefix}_${crypto.randomUUID().replace(/-/g, '')}`)
      );

      const nativeSavepoints = new Map<string, boolean>();
      const beginNativeSavepoint = async (savepointName: string): Promise<void> => {
        const result = await worker.call<{ transactionWasActive?: unknown }>(
          'run', [`SAVEPOINT ${savepointName}`]
        );
        if (typeof result?.transactionWasActive !== 'boolean') {
          return retireConnection(new DatabaseTransactionRecoveryError('savepoint ownership admission', {
            cause: new Error('Native SQLite returned invalid transaction ownership metadata')
          }));
        }
        nativeSavepoints.set(savepointName, !result.transactionWasActive);
      };

      const releaseNativeSavepoint = async (savepointName: string): Promise<void> => {
        await worker.call('run', [`RELEASE ${savepointName}`]);
        nativeSavepoints.delete(savepointName);
      };

      const rollbackNativeSavepoint = async (savepointName: string): Promise<void> => {
        const ownsTransaction = nativeSavepoints.get(savepointName);
        if (ownsTransaction === undefined) {
          throw new Error('Native savepoint ownership is unavailable during rollback');
        }
        if (ownsTransaction) {
          // ROLLBACK TO retains a write transaction. Its following RELEASE can
          // still need an exclusive lock, so a competing reader can block both
          // the original commit and cleanup. Only this owned outer transaction
          // may be aborted completely; nested savepoints preserve their caller.
          try {
            await worker.call('run', ['ROLLBACK']);
          } catch (error) {
            // SQLite ends the whole transaction itself when the deadline stops a
            // write. This savepoint began it, so that is the state ROLLBACK gives.
            const probe = await worker.call<{ transactionWasActive?: unknown }>('run', ['SELECT 1']);
            if (probe?.transactionWasActive !== false) throw error;
          }
          nativeSavepoints.clear();
        } else {
          await worker.call('run', [`ROLLBACK TO ${savepointName}`]);
          await releaseNativeSavepoint(savepointName);
        }
      };

      const safeRollbackSavepoint = async (
        savepointName: string,
        context: string,
        operationError: unknown
      ): Promise<void> => {
        if (invalidatedError) throw invalidatedError;
        try {
          await rollbackNativeSavepoint(savepointName);
        } catch (rollbackErr) {
          const message = rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr);
          outputChannel?.appendLine(`[NativeWorker] Failed to rollback native savepoint (${context}): ${message}`);
          return retireConnection(new DatabaseTransactionRecoveryError(context, {
            cause: new AggregateError([operationError, rollbackErr], 'Native operation and savepoint cleanup both failed')
          }));
        }
      };

      /** The view's column names as SQLite reports them. */
      const readNativeViewColumnNames = async (view: string): Promise<string[]> => {
        const result = await callRead<NativeQueryResult>('query', [VIEW_COLUMN_NAMES_SQL, [view]]);
        return (result.values ?? []).map(row => {
          if (typeof row[0] !== 'string') throw new Error(`SQLite returned invalid view column metadata for ${view}`);
          return row[0];
        });
      };

      const findNativeViewDefinition = async (
        view: string,
        allowUnparsed: boolean = false
      ): Promise<ViewDefinition | null> => {
        const metadataQueries = [
          {
            sql: "SELECT sql FROM main.sqlite_schema WHERE type = 'view' AND name = ?",
            params: [view]
          },
          ...VIEW_TRIGGER_SCHEMA_QUERIES.map(source => ({
            sql: source.sql,
            params: source.params(view)
          }))
        ];
        const metadata = await worker.call<NativeQueryBatchResult>('queryBatch', [metadataQueries]);
        if (!metadata?.results || metadata.results.length < metadataQueries.length) {
          throw new Error('View definition fetch failed: queryBatch returned incomplete results');
        }

        const viewResult = metadata.results[0];
        const createSql = viewResult.values?.[0]?.[0];
        if (typeof createSql !== 'string') {
          return null;
        }

        const {
          triggers,
          ambiguousTemporaryTriggerNames,
          unqualifiedTemporaryTriggers
        } = mapViewTriggerRows(
          view,
          VIEW_TRIGGER_SCHEMA_QUERIES.map((_, index) => (
            metadata.results[index + 1].values ?? []
          ))
        );
        if (unqualifiedTemporaryTriggers.length > 0) {
          const columns = await worker.call<NativeQueryResult>('query', [
            "SELECT name FROM pragma.pragma_table_xinfo(?, 'main') ORDER BY cid",
            [view]
          ]);
          const writableColumns = (columns.values ?? []).map(row => {
            if (typeof row[0] !== 'string') {
              throw new Error(`SQLite returned invalid view column metadata for ${view}`);
            }
            return row[0];
          });
          for (const trigger of unqualifiedTemporaryTriggers) {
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
              const probe = await worker.call<NativeQueryResult>('query', [
                validationSql
              ]);
              if (explainIncludesTriggerProgram(probe.values ?? [], trigger.identifier)) {
                triggers.push({
                  ...trigger,
                  sql: qualifyMainTriggerTargetSql(trigger.sql, trigger.identifier)
                });
              }
            } catch {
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
            () => readNativeViewColumnNames(view)
          );
        } catch (err) {
          if (!allowUnparsed) throw err;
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
      };

      const getNativeViewDefinition = async (
        view: string,
        allowUnparsed: boolean = false
      ): Promise<ViewDefinition> => {
        const definition = await findNativeViewDefinition(view, allowUnparsed);
        if (!definition) throw new Error(`View not found: ${view}`);
        return definition;
      };

      /** Resolve one canonical installed-view snapshot for intent checks and column preservation. */
      const resolveExistingViewForIntent = async (
        view: string,
        intent: ViewDefinitionIntent
      ): Promise<{ storedSql: CellValue | undefined; columnListSql: string | undefined }> => {
        const result = await worker.call<NativeQueryResult>('query', [
          "SELECT sql FROM main.sqlite_schema WHERE type = 'view' AND name = ?",
          [view]
        ]);
        const row = result.values?.[0];
        assertViewDefinitionIntent(view, row !== undefined, intent);
        const storedSql = row?.[0];
        return {
          storedSql,
          columnListSql: typeof storedSql === 'string'
            ? await viewColumnListToKeep(extractViewColumnListSql(storedSql), () => readNativeViewColumnNames(view))
            : undefined
        };
      };

      const getNativeColumnNames = async (
        table: string,
        qualifyMain: boolean = true
      ): Promise<string[]> => {
        const pragma = qualifyMain ? 'PRAGMA main.table_xinfo' : 'PRAGMA table_xinfo';
        const info = await worker.call<NativeQueryResult>('query', [
          `${pragma}(${escapeIdentifier(table)})`
        ]);
        const nameIndex = info.columns.indexOf('name');
        const hiddenIndex = info.columns.indexOf('hidden');
        if ((nameIndex < 0 || hiddenIndex < 0) && (info.values?.length ?? 0) > 0) {
          throw new Error('SQLite returned incomplete extended table metadata');
        }
        return (info.values ?? []).filter(row => {
          const hidden = row[hiddenIndex];
          if (typeof hidden !== 'number') {
            throw new Error('SQLite returned invalid hidden-column metadata');
          }
          // SELECT * includes generated columns (2/3), but not hidden virtual
          // table inputs (1). Match that projection exactly.
          return hidden !== 1;
        }).map(row => {
          const name = row[nameIndex];
          if (typeof name !== 'string') {
            throw new Error('SQLite returned invalid column metadata');
          }
          return name;
        });
      };

      const getNativeTableInfo = async (table: string): Promise<ColumnMetadata[]> => {
        const result = await worker.call<NativeQueryResult>('query', [
          TABLE_XINFO_WITH_ROWID_ALIAS_SQL,
          [table]
        ]);
        const index = {
          cid: result.columns.indexOf('cid'),
          name: result.columns.indexOf('name'),
          type: result.columns.indexOf('type'),
          notnull: result.columns.indexOf('notnull'),
          dfltValue: result.columns.indexOf('dflt_value'),
          pk: result.columns.indexOf('pk'),
          hidden: result.columns.indexOf('hidden'),
          rowidAlias: result.columns.indexOf('is_rowid_alias'),
          primaryKeyCollation: result.columns.indexOf('primary_key_collation')
        };
        const hiddenCode = (row: readonly CellValue[]) => Number(
          index.hidden >= 0 ? row[index.hidden] : row[6] ?? 0
        );
        return (result.values ?? [])
          .filter(row => hiddenCode(row) !== 1)
          .map(row => ({
            ordinal: (index.cid >= 0 ? row[index.cid] : row[0]) as number,
            identifier: (index.name >= 0 ? row[index.name] : row[1]) as string,
            declaredType: (index.type >= 0 ? row[index.type] : row[2]) as string,
            isRequired: (index.notnull >= 0 ? row[index.notnull] : row[3]) as number,
            defaultExpression: index.dfltValue >= 0 ? row[index.dfltValue] : row[4],
            primaryKeyPosition: (index.pk >= 0 ? row[index.pk] : row[5]) as number,
            isGenerated: hiddenCode(row) === 2 || hiddenCode(row) === 3,
            isRowidAlias: Number(index.rowidAlias >= 0 ? row[index.rowidAlias] : row[7] ?? 0) === 1,
            ...(index.primaryKeyCollation >= 0 && typeof row[index.primaryKeyCollation] === 'string'
              ? { primaryKeyCollation: row[index.primaryKeyCollation] as string }
              : {})
          }));
      };

      const readNativeRowIdAliasColumn = async (
        table: string
      ): Promise<string | undefined> => {
        const result = await worker.call<NativeQueryResult>('query', [
          ROWID_ALIAS_COLUMN_SQL,
          [table]
        ]);
        return parseRowIdAliasColumn(result.values ?? [], table);
      };

      const assertNativeUpdateHasNoTargetTableTriggerWrites = async (
        table: string,
        columns: readonly string[],
        hasIntrinsicRowId: boolean = true
      ): Promise<UpdateProgramEffects> => {
        const result = await worker.call<NativeQueryBatchResult>('queryBatch', [[
          { sql: MAIN_TABLE_ROOT_PAGE_SQL, params: [table] },
          {
            sql: buildUpdateTriggerProbeSql(table, columns, hasIntrinsicRowId),
            params: hasIntrinsicRowId ? [0] : []
          }
        ]]);
        if (!result || !Array.isArray(result.results) || result.results.length !== 2) {
          throw new Error(`SQLite returned invalid UPDATE trigger metadata for ${table}`);
        }
        const rootPage = parseMainTableRootPage(
          result.results[0].values ?? [],
          table
        );
        return assertNoApplicableUpdateTriggerTargetWrites(
          table,
          rootPage,
          result.results[1].values ?? [],
          hasIntrinsicRowId ? 'rowid' : 'primary-key'
        );
      };

      /** Refuses triggers; for DELETE, returns whether a foreign-key action can change other rows. */
      const assertNativeMutationHasNoUntrackedPrograms = async (
        operation: 'INSERT' | 'DELETE',
        table: string,
        columns: readonly string[] = []
      ): Promise<boolean> => {
        const sql = operation === 'INSERT'
          ? buildInsertTriggerProbeSql(table, columns)
          : buildDeleteTriggerProbeSql(table);
        const result = await worker.call<NativeQueryResult>('query', [sql, []]);
        return assertNoUntrackedMutationPrograms(operation, table, result.values ?? []);
      };

      const readNativeTotalChanges = async (): Promise<number> => {
        const result = await worker.call<NativeQueryResult>('query', ['SELECT total_changes()', []]);
        return parseTotalChanges(result.values?.[0]?.[0]);
      };

      const readNativeUpdatedRowId = async (
        table: string,
        aliasColumn: string | undefined,
        previousRowId: RecordId,
        updatedColumn: string | undefined,
        updatedValue: CellValue | undefined
      ): Promise<RecordId> => {
        const aliasWasUpdated = aliasColumn !== undefined
          && updatedColumn !== undefined
          && sqliteIdentifiersEqual(aliasColumn, updatedColumn);
        const predicateColumn = aliasWasUpdated ? escapeIdentifier(aliasColumn) : 'rowid';
        const candidate = aliasWasUpdated ? updatedValue : previousRowId;
        const result = await worker.call<NativeQueryResult>('query', [
          `SELECT CAST(rowid AS TEXT) FROM ${escapeMainIdentifier(table)} ` +
          `WHERE ${predicateColumn} = ? LIMIT 2`,
          [candidate ?? null]
        ]);
        if (result.values.length === 0) {
          throw unresolvableTriggeredRowIdUpdateError(table);
        }
        if (result.values.length !== 1) {
          throw new Error(`Rowid identity for ${table} matched more than one row`);
        }
        return validateRowId(result.values[0][0] as RecordId);
      };

      // Row-history columns, as getInsertableColumnNames in the WASM engine:
      // no generated columns, and no FTS command, docid or rank column.
      const getNativeInsertableColumnNames = async (table: string): Promise<string[]> => {
        const result = await worker.call<NativeQueryResult>('query', [
          "SELECT name FROM pragma.pragma_table_xinfo(?1, 'main') WHERE hidden NOT IN (2, 3) " +
          "AND NOT (hidden = 1 AND (name = ?1 COLLATE NOCASE OR name COLLATE NOCASE IN ('docid', 'rank')) " +
          "AND EXISTS (SELECT 1 FROM pragma.pragma_table_xinfo(?1, 'main') WHERE hidden = 1 AND name = ?1 COLLATE NOCASE)) " +
          'ORDER BY cid',
          [table]
        ]);
        return (result.values ?? []).map(row => {
          if (typeof row[0] !== 'string') {
            throw new Error(`SQLite returned invalid column metadata for ${table}`);
          }
          return row[0];
        });
      };

      /** Each identity chunk's row count and value bytes, from metadata alone. */
      const readNativeDeleteSnapshotSizes = async (
        table: string,
        insertableColumns: readonly string[],
        predicates: ReturnType<typeof buildRecordIdentityPredicateChunks>,
        includeSyntheticRowId: boolean
      ): Promise<Array<{ rowCount: number; valueBytes: number; storageClassLists: number }>> => {
        const valueColumns = deleteSnapshotValueColumns(
          insertableColumns,
          includeSyntheticRowId
        );
        const sizes: Array<{ rowCount: number; valueBytes: number; storageClassLists: number }> = [];
        for (const predicate of predicates) {
          const query = buildDeleteSnapshotSizeQuery(table, valueColumns, predicate);
          const result = await worker.call<NativeQueryResult>('query', [query.sql, query.params]);
          sizes.push(parseDeleteSnapshotSizeRow(result.values?.[0]));
        }
        return sizes;
      };

      const assertNativeDeleteSnapshotWithinBudget = async (
        table: string,
        insertableColumns: readonly string[],
        predicates: ReturnType<typeof buildRecordIdentityPredicateChunks>,
        rowIds: readonly RecordId[],
        includeSyntheticRowId: boolean,
        maxSnapshotBytes: number,
        operation: 'Delete' | 'Insert' = 'Delete',
        sharedStorageClassLists = false
      ): Promise<Array<{ rowCount: number; valueBytes: number; storageClassLists: number }>> => {
        const sizes = await readNativeDeleteSnapshotSizes(
          table,
          insertableColumns,
          predicates,
          includeSyntheticRowId
        );
        assertDeleteSnapshotFitsUndoBudget({
          table,
          insertableColumns,
          includeSyntheticRowId,
          rowIds,
          rowCount: sizes.reduce((total, size) => total + size.rowCount, 0),
          valueBytes: sizes.reduce((total, size) => total + size.valueBytes, 0),
          maxSnapshotBytes,
          operation,
          // The distinct lists of each chunk, added: at least the entry's, so a
          // delete whose lists alone pass the budget is refused before its rows
          // are read. A list in several chunks counts once per chunk.
          storageClassListCount: sharedStorageClassLists
            ? sizes.reduce((total, size) => total + size.storageClassLists, 0)
            : undefined
        });
        return sizes;
      };

      /**
       * The rows a delete snapshots, one array per identity chunk, laid out as
       * one SELECT of the rowid when `withRowId` and every column's stored
       * state returns them. A chunk is read in that one statement when its
       * measured size fits one response; otherwise each of its rows is read
       * cell by cell. `sizes` come from the same savepoint, and count TEXT
       * twice, so the estimate errs large.
       */
      const readNativeDeleteSnapshotRows = async (
        table: string,
        identity: TableIdentity,
        insertableColumns: readonly string[],
        predicates: ReturnType<typeof buildRecordIdentityPredicateChunks>,
        sizes: ReadonlyArray<{ rowCount: number; valueBytes: number }>,
        rowIds: readonly RecordId[],
        withRowId: boolean
      ): Promise<CellValue[][][]> => {
        const chunks: CellValue[][][] = [];
        const bindsPerIdentity = identity.kind === 'rowid' ? 1 : identity.columns.length;
        let start = 0;
        for (const [index, predicate] of predicates.entries()) {
          const chunkRowIds = rowIds.slice(start, start += predicate.params.length / bindsPerIdentity);
          const responseBytes = sizes[index].valueBytes
            + sizes[index].rowCount * NATIVE_HISTORY_ITEM_BYTES * (insertableColumns.length + 1);
          if (responseBytes <= NATIVE_HISTORY_RESPONSE_MAX_BYTES) {
            chunks.push((await worker.call<NativeQueryResult>('query', [
              `SELECT ${withRowId ? 'CAST(rowid AS TEXT), ' : ''}` +
              `${insertableColumns.map(buildStoredCellStateProjection).join(', ')} ` +
              `FROM ${escapeMainIdentifier(table)} WHERE ${predicate.sql}`,
              predicate.params
            ])).values);
            continue;
          }
          const byCell = await readNativeRowsByCell(table, chunkRowIds.map(rowId => ({
            predicate: buildRecordIdentityPredicate(rowId, identity),
            columns: insertableColumns
          })));
          chunks.push(byCell.flatMap((cells, position) => cells
            ? [[...(withRowId ? [String(validateRowId(chunkRowIds[position]))] : []), ...cells.flat()]]
            : []));
        }
        return chunks;
      };

      const findNativeTableIdentity = async (table: string): Promise<TableIdentity | undefined> => {
        const metadata = await worker.call<NativeQueryResult>('query', [
          `SELECT "type", "wr" FROM pragma.pragma_table_list ` +
          `WHERE "schema" = 'main' AND "name" = ? LIMIT 1`,
          [table]
        ]);
        if ((metadata.values?.length ?? 0) === 0) return undefined;
        const kind = classifyTableIdentity(metadata.values[0][0], metadata.values[0][1]);
        if (!kind) return undefined;
        if (kind === 'rowid') return { kind: 'rowid' };
        const columns = primaryKeyColumnsFromTableInfo(await getNativeTableInfo(table));
        if (columns.length === 0) {
          throw new Error(`WITHOUT ROWID table ${table} has no declared primary key`);
        }
        return { kind: 'primaryKey', columns };
      };

      const assertNativeRowIdAuthority = async (table: string): Promise<void> => {
        const authority = await worker.call<NativeQueryResult>('query', [
          ROWID_TABLE_AUTHORITY_SQL,
          [table, table]
        ]);
        if ((authority.values?.length ?? 0) !== 1) {
          throw new Error(
            `Table ${table} is read-only because a declared "rowid" column ` +
            `shadows SQLite's intrinsic row identity`
          );
        }
      };

      const resolveNativeTableIdentity = async (table: string): Promise<TableIdentity> => {
        const identity = await findNativeTableIdentity(table);
        if (!identity) throw new Error(`Table not found: ${table}`);
        if (identity.kind === 'rowid') {
          await assertNativeRowIdAuthority(table);
        }
        return identity;
      };

      const readNativeRowHistorySnapshot = async (
        table: string,
        identity: TableIdentity,
        rowId: RecordId,
        insertableColumns: readonly string[]
      ): Promise<DeletedRow> => {
        const predicate = buildRecordIdentityPredicate(rowId, identity);
        const textEncoding = await readNativeCellTextEncoding();
        const columnChunks = chunkRowHistoryColumns(insertableColumns);
        if (columnChunks.length > 1) {
          const [row] = await readNativeWideRowHistoryRows(table, '', columnChunks, [predicate]);
          return parseNativeRowHistorySnapshot(
            table,
            rowId,
            insertableColumns,
            { columns: [], values: row ? [row] : [] },
            textEncoding
          );
        }
        const result = await worker.call<NativeQueryResult>('query', [
          `SELECT ${insertableColumns.map(buildStoredCellStateProjection).join(', ')} ` +
          `FROM ${escapeMainIdentifier(table)} WHERE ${predicate.sql} LIMIT 2`,
          predicate.params
        ]);
        return parseNativeRowHistorySnapshot(table, rowId, insertableColumns, result, textEncoding);
      };

      const parseNativeRowHistorySnapshot = (
        table: string,
        rowId: RecordId,
        insertableColumns: readonly string[],
        result: NativeQueryResult,
        textEncoding: CellTextEncoding
      ): DeletedRow => {
        if (result.values.length !== 1) throw new RowHistoryConflictError(table);
        const states = insertableColumns.map((column, index) => parseStoredCellState(
          result.values[0][index * 2],
          result.values[0][index * 2 + 1],
          `${table}.${column}`,
          { textEncoding }
        ));
        return {
          rowId,
          row: Object.fromEntries(insertableColumns.map(
            (column, index) => [
              column,
              states[index].rawTextBytes ?? states[index].value
            ]
          )),
          storageClasses: insertableColumns.map((column, index) => ({
            column,
            storageClass: states[index].storageClass
          }))
        };
      };

      const captureNativeInsertedRowHistory = async (
        table: string,
        identity: TableIdentity,
        rowId: RecordId,
        maxUndoSnapshotBytes?: number
      ): Promise<DeletedRow> => {
        const insertableColumns = await getNativeInsertableColumnNames(table);
        if (maxUndoSnapshotBytes !== undefined) {
          await assertNativeDeleteSnapshotWithinBudget(
            table,
            insertableColumns,
            [buildRecordIdentityPredicate(rowId, identity)],
            [rowId],
            identity.kind === 'rowid',
            maxUndoSnapshotBytes,
            'Insert'
          );
        }
        return readNativeRowHistorySnapshot(table, identity, rowId, insertableColumns);
      };

      /** Read the current table/catalog state while an undo transaction owns the schema snapshot. */
      const readNativeColumnDropTableState = async (
        table: string
      ): Promise<ColumnDropTableState> => {
        const [schema, columns, identity, dataVersionResult] = await Promise.all([
          worker.call<NativeQueryResult>('query', [COLUMN_DROP_TABLE_STATE_SQL, [table, table]]),
          getNativeTableInfo(table),
          resolveNativeTableIdentity(table),
          worker.call<NativeQueryResult>('query', ['PRAGMA data_version'])
        ]);
        const dataVersion = Number(dataVersionResult.values?.[0]?.[0]);
        return mapColumnDropTableState(
          table,
          columns.map(column => column.identifier),
          identity,
          schema.values ?? [],
          columns.filter(column => column.isGenerated).map(column => column.identifier),
          dataVersion
        );
      };

      /** Stage recorded values in the appended columns before rebuilding exact original DDL. */
      const restoreNativeDroppedColumnValues = async (
        table: string,
        deletedColumns: NonNullable<ModificationEntry['deletedColumns']>,
        identity: TableIdentity,
        request: NativeRequest = sendNative
      ): Promise<void> => {
        // Cells of one statement shape share one prepared statement. The
        // worker's deadline is checked every 1000 steps a statement takes,
        // counted over all its rows; a statement prepared afresh for each row
        // takes fewer, so a restore whose shapes alternate would never reach
        // a check. Each write sets one cell of its own row and the table has
        // no index or trigger while they run, so their order does not matter.
        const shapes = new Map<string, CellValue[][]>();
        for (const column of deletedColumns) {
          const escapedColumn = escapeIdentifier(column.name);
          // Exact class and bytes when the history kept them; older history
          // restores each value as its JS type binds.
          const states = columnDropValueStates(column);
          column.data.forEach((cell, index) => {
            const rowId = identity.kind === 'rowid'
              ? validateRowId(cell.rowId)
              : cell.rowId;
            const predicate = buildRecordIdentityPredicate(rowId, identity);
            const write = states
              ? buildStoredCellWrite(states[index])
              : { sql: '?', params: [cell.value ?? null] };
            const sql =
              `UPDATE OR ABORT ${escapeMainIdentifier(table)} SET ${escapedColumn} = ${write.sql} ` +
              `WHERE ${predicate.sql}`;
            const params = [...write.params, ...predicate.params];
            const rows = shapes.get(sql);
            if (rows) rows.push(params);
            else shapes.set(sql, [params]);
          });
        }
        // A bounded number of statements per request: before each one the
        // caller's request checks what is left of the restore's deadline.
        const batch = [...shapes].map(([sql, paramsList]) => ({ sql, paramsList }));
        for (let start = 0; start < batch.length; start += NATIVE_RESTORE_STATEMENTS_PER_REQUEST) {
          await request('execBatch', [batch.slice(start, start + NATIVE_RESTORE_STATEMENTS_PER_REQUEST)]);
        }
      };

      const buildNativeCellLocator = (
        rowId: RecordId,
        identity: TableIdentity
      ): {
        kind: 'rowid'; value: CellValue;
      } | {
        kind: 'primaryKey'; columns: string[]; values: CellValue[]; integerCasts: boolean[];
        collations?: (string | null)[];
      } => {
        const predicate = buildRecordIdentityPredicate(rowId, identity);
        return identity.kind === 'rowid'
          ? { kind: 'rowid', value: predicate.params[0] }
          : {
              kind: 'primaryKey',
              columns: identity.columns.map(column => column.identifier),
              values: predicate.params,
              integerCasts: predicate.primaryKeyIntegerCasts!,
              ...(identity.columns.some(column => column.collation !== undefined)
                ? { collations: identity.columns.map(column => column.collation ?? null) }
                : {})
            };
      };

      const readNativeCellMetadata = async (
        table: string,
        rowId: RecordId,
        column: string,
        identity?: TableIdentity
      ): Promise<CellMetadata> => worker.call<CellMetadata>('getCellMetadata', [
        table,
        column,
        buildNativeCellLocator(rowId, identity ?? await resolveNativeTableIdentity(table))
      ]);

      const assertNativeCellPriorWithinEditLimit = async (
        table: string,
        rowId: RecordId,
        column: string,
        editLimitBytes: number,
        identity?: TableIdentity
      ): Promise<void> => {
        const metadata = await readNativeCellMetadata(table, rowId, column, identity);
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
      };

      const assertNativeBatchPriorsWithinEditLimit = async (
        table: string,
        updates: readonly CellUpdate[],
        editLimitBytes: number,
        identity: TableIdentity
      ): Promise<void> => {
        // One metadata query per column and identity chunk. Only a refusal
        // checks cell by cell, so the error names the first oversized cell in
        // request order.
        const queries = buildBatchPriorLimitQueries(table, updates, editLimitBytes, identity);
        const metadata = await worker.call<NativeQueryBatchResult>('queryBatch', [
          queries.map(({ sql, params }) => ({ sql, params }))
        ]);
        if (metadata.results?.length !== queries.length) {
          throw new Error('Batch prior metadata fetch returned incomplete results');
        }
        const refused = queries.findIndex((_, index) => (metadata.results[index].values ?? []).length > 0);
        if (refused < 0) return;
        const seen = new Set<string>();
        for (const update of updates) {
          const key = `${String(update.rowId)}\0${update.column}`;
          if (seen.has(key)) continue;
          seen.add(key);
          await assertNativeCellPriorWithinEditLimit(
            table,
            update.rowId,
            update.column,
            editLimitBytes,
            identity
          );
        }
        assertBatchPriorLimitResult(table, queries[refused], metadata.results[refused].values ?? [], editLimitBytes);
      };

      const assertNativeRowIdBatchPriorsWithinEditLimit = async (
        table: string,
        updates: readonly CellUpdate[],
        editLimitBytes: number
      ): Promise<void> => {
        const queries = buildBatchPriorLimitQueries(table, updates, editLimitBytes);
        const metadata = await worker.call<NativeQueryBatchResult>('queryBatch', [
          queries.map(({ sql, params }) => ({ sql, params }))
        ]);
        if (metadata.results?.length !== queries.length) {
          throw new Error('Batch prior metadata fetch returned incomplete results');
        }
        queries.forEach((query, index) => {
          assertBatchPriorLimitResult(
            table,
            query,
            metadata.results[index].values ?? [],
            editLimitBytes
          );
        });
      };

      const assertNativeBatchHistoryWithinBudget = async (
        table: string,
        updates: readonly CellUpdate[],
        identity: TableIdentity,
        maxPriorValueBytes: number
      ): Promise<void> => {
        const preflight = buildBatchHistorySizePreflight(table, updates, identity);
        const metadata = await worker.call<NativeQueryBatchResult>('queryBatch', [
          preflight.queries.map(({ sql, params }) => ({ sql, params }))
        ]);
        assertBatchHistoryFitsUndoBudget({
          table,
          preflight,
          resultRows: preflight.queries.map((_, index) => metadata.results?.[index]?.values?.[0]),
          maxPriorValueBytes
        });
      };

      const queryNativeSingleStatement = async <T>(
        sql: string,
        params?: CellValue[]
      ): Promise<T> => {
        const boundary = `/*sqlite_explorer_boundary_${crypto.randomUUID().replace(/-/g, '')}*/`;
        return worker.call<T>('querySingle', [`${sql}\n${boundary}`, params, boundary]);
      };

      const runNativeSingleStatement = async (sql: string, params?: CellValue[], request: NativeRequest = sendNative): Promise<void> => {
        const boundary = `/*sqlite_explorer_boundary_${crypto.randomUUID().replace(/-/g, '')}*/`;
        await request('runSingle', [`${sql}\n${boundary}`, sql, params, boundary]);
      };

      let nativeCellTextEncoding: CellTextEncoding | undefined;
      const readNativeCellTextEncoding = async (): Promise<CellTextEncoding> => {
        if (nativeCellTextEncoding) return nativeCellTextEncoding;
        const result = await worker.call<NativeQueryResult>('query', [
          'PRAGMA encoding',
          []
        ]);
        // Every caller has already resolved an existing table. SQLite fixes the
        // database encoding once a table exists, so this connection-local cache
        // cannot become stale even when arbitrary SQL remains available.
        nativeCellTextEncoding = normalizeCellTextEncoding(result.values[0]?.[0]);
        return nativeCellTextEncoding;
      };

      let nativeCellHelperEncodingLogged = false;
      // Each reason a packed page was read again is logged once per connection.
      const nativePackFallbacksLogged = new Set<string>();
      // One round trip before a table page or query result: the database
      // encoding, and the runtime's cell helpers, which the worker loads once
      // per connection and whose load failure it reports once. The helpers
      // read TEXT as stored, which is UTF-8 only in a UTF-8 database.
      const prepareNativeCellHelpers = async (): Promise<{
        textEncoding: CellTextEncoding;
        cellHelpers: boolean;
        cellPack: boolean;
        likeAny: boolean;
      }> => {
        const preparation = await worker.call<NativeGridPagePreparation>('prepareGridPage', [queryPlanLibrary]);
        if (preparation.cellHelperError) {
          outputChannel?.appendLine(
            `[NativeWorker] Grid cell helpers are unavailable; table pages and query results use SQL containment: ` +
            preparation.cellHelperError
          );
        }
        if (preparation.cellPackError) {
          outputChannel?.appendLine(
            `[NativeWorker] Packed grid pages are unavailable; table pages use the cell helpers: ${preparation.cellPackError}`
          );
        }
        if (preparation.likeAnyError) {
          outputChannel?.appendLine(
            `[NativeWorker] The runtime's filter function is unavailable; filters use one LIKE per column: ${preparation.likeAnyError}`
          );
        }
        const textEncoding = normalizeCellTextEncoding(preparation.encoding);
        if (preparation.cellHelpers && textEncoding !== 'utf-8' && !nativeCellHelperEncodingLogged) {
          nativeCellHelperEncodingLogged = true;
          outputChannel?.appendLine(
            `[NativeWorker] Grid cell helpers read UTF-8 only; this ${textEncoding} database's table pages ` +
            `and query results use SQL containment`
          );
        }
        const cellHelpers = preparation.cellHelpers && textEncoding === 'utf-8';
        return {
          textEncoding,
          cellHelpers,
          cellPack: cellHelpers && preparation.cellPack,
          likeAny: cellHelpers && preparation.likeAny === true
        };
      };

      const readNativePrimaryKeyRecordId = async (
        table: string,
        identity: Extract<TableIdentity, { kind: 'primaryKey' }>,
        predicate: { sql: string; params: CellValue[] },
        missingRowError?: Error
      ): Promise<RecordId> => {
        const result = await worker.call<NativeQueryResult>('query', [
          `SELECT ${buildByteFaithfulPrimaryKeyProjection(identity)} ` +
          `FROM ${escapeMainIdentifier(table)} WHERE ${predicate.sql} LIMIT 2`,
          predicate.params
        ]);
        if (result.values.length === 0) {
          throw missingRowError ?? new Error(`Updated row in ${table} no longer exists`);
        }
        if (result.values.length !== 1) {
          throw new Error(`Primary-key identity for ${table} matched more than one row`);
        }
        return encodeByteFaithfulPrimaryKeyRecordId(
          identity,
          result.values[0],
          await readNativeCellTextEncoding(),
          `Cannot resolve updated identity in ${table}`
        );
      };

      const applyNativeJsonPatchValue = async (
        currentValue: CellValue,
        patch: CellValue
      ): Promise<string> => {
        const patchText = typeof patch === 'string' ? patch : JSON.stringify(patch);
        const result = await worker.call<NativeQueryResult>('query', [
          `SELECT json_patch(COALESCE(?, '{}'), ?)`,
          [currentValue, patchText]
        ]);
        const value = result.values[0]?.[0];
        if (typeof value !== 'string') {
          throw new Error('SQLite returned an invalid json_patch result');
        }
        return value;
      };

      /** Preserve per-cell UPDATE semantics while carrying a changed rowid forward. */
      const updateNativeRowIdAliasCellBatchWithinSavepoint = async (
        table: string,
        aliasColumn: string,
        updates: CellUpdate[],
        editLimitBytes: number,
        isHistoryReplay: boolean
      ): Promise<CellUpdateResult[]> => {
        const textEncoding = await readNativeCellTextEncoding();
        const updatesByRow = new Map<RecordId, CellUpdate[]>();
        for (const update of updates) {
          const rowId = validateRowId(update.rowId);
          const rowUpdates = updatesByRow.get(rowId) ?? [];
          rowUpdates.push({ ...update, rowId });
          updatesByRow.set(rowId, rowUpdates);
        }

        const results: CellUpdateResult[] = [];
        for (const [rowId, rowUpdates] of updatesByRow) {
          const columns = [...new Set(rowUpdates.map(update => update.column))];
          if (columns.length !== rowUpdates.length) {
            throw new Error(`Batch update for ${table} contains the same column more than once`);
          }
          const current = await readNativeRowCellStates(table, { sql: 'rowid = ?', params: [rowId] }, columns);
          if (!current) {
            throw new Error(`Cannot update ${table}: row identity no longer exists`);
          }

          const preparedUpdates = await Promise.all(rowUpdates.map(async (update, index) => {
            const priorState = parseStoredCellState(
              current[index][0],
              current[index][1],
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
              ? await applyNativeJsonPatchValue(priorValue, prepared.value)
              : prepared.value;
            if (!isHistoryReplay && prepared.operation === 'json_patch') {
              assertCellValueWithinEditLimit(storedValue, editLimitBytes);
            }
            return { update, priorValue, priorState, prepared, storedValue };
          }));
          let newRowId = rowId;
          for (const preparedUpdate of preparedUpdates) {
            const escapedColumn = escapeIdentifier(preparedUpdate.update.column);
            const useNativePatch = preparedUpdate.prepared.operation === 'json_patch';
            const storedBindValue = useNativePatch
              ? (typeof preparedUpdate.prepared.value === 'string'
                  ? preparedUpdate.prepared.value
                  : JSON.stringify(preparedUpdate.prepared.value))
              : preparedUpdate.storedValue;
            const expression = useNativePatch
              ? `json_patch(COALESCE(${escapedColumn}, '{}'), ?)`
              : '?';
            const result = await worker.call<{ changes: number }>('run', [
              `UPDATE OR ABORT ${escapeMainIdentifier(table)} SET ${escapedColumn} = ${expression} ` +
              'WHERE rowid = ?',
              [storedBindValue, newRowId]
            ]);
            if (result?.changes !== 1) {
              throw new Error(`Cannot update ${table}: row identity no longer exists`);
            }
            newRowId = await readNativeUpdatedRowId(
              table,
              aliasColumn,
              newRowId,
              preparedUpdate.update.column,
              preparedUpdate.storedValue
            );
          }
          const post = await readNativeRowCellStates(table, { sql: 'rowid = ?', params: [newRowId] }, columns);
          if (!post) {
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
                post[index][0],
                post[index][1],
                `${table}.${preparedUpdate.update.column}`,
                { textEncoding }
              ),
              operation: preparedUpdate.prepared.operation
            });
          }
        }
        return results;
      };

      /**
       * updateNativePrimaryKeyCellBatch's per-row sequence for a batch whose
       * UPDATEs each change only their own row and keep its key: every row's
       * key and prior cells are read, then every UPDATE runs with its
       * changes(), then every row's cells are read again, each phase in a few
       * requests. Returns undefined, having written nothing, when two
       * requested identities name one stored row; the per-row sequence then
       * reads each row after the edits before it, as it must.
       */
      const updateNativePrimaryKeyRowsTogether = async (
        table: string,
        identity: Extract<TableIdentity, { kind: 'primaryKey' }>,
        updatesByRow: ReadonlyMap<RecordId, CellUpdate[]>,
        textEncoding: CellTextEncoding,
        isHistoryReplay: boolean,
        editLimitBytes: number
      ): Promise<CellUpdateResult[] | undefined> => {
        const escapedTable = escapeMainIdentifier(table);
        const rows = [...updatesByRow].map(([rowId, rowUpdates]) => {
          const columns = [...new Set(rowUpdates.map(update => update.column))];
          if (columns.length !== rowUpdates.length) {
            throw new Error(`Batch update for ${table} contains the same column more than once`);
          }
          return { rowId, rowUpdates, columns, predicate: buildRecordIdentityPredicate(rowId, identity) };
        });
        // Runs units of statements in order, grouped within the request bounds.
        const runUnits = async (units: Array<Array<{ sql: string; params: CellValue[] }>>): Promise<NativeQueryResult[]> => {
          const results: NativeQueryResult[] = [];
          for (const group of groupConsecutive(units, unit => unit.reduce((bytes, query) => bytes + approximateQueryBytes(query), 0),
            NATIVE_HISTORY_BATCH_BYTES, Math.max(1, Math.floor(NATIVE_HISTORY_BATCH_ITEMS / units[0].length)))) {
            results.push(...await queryNativeBatch(group.flat(), units[0].length));
          }
          return results;
        };
        // Each row's cells as [typeof, value] pairs: one statement per row
        // when they fit one response, as readNativeRowCellStates decides, and
        // cell by cell otherwise.
        const readCells = async (reads: NativeQueryResult[]) => {
          const found = rows.map((_, index) => {
            const values = reads[index].values;
            return values?.length === 1 ? values[0] : undefined;
          });
          const unread = rows.filter((_, index) => !found[index]);
          const byCell = unread.length > 0
            ? await readNativeRowsByCell(table, unread.map(row => ({ predicate: row.predicate, columns: row.columns })))
            : [];
          let next = 0;
          return found.map((values, index) => values
            ? rows[index].columns.map((_, column): [CellValue, CellValue] => [values[column * 2], values[column * 2 + 1]])
            : byCell[next++]);
        };
        const cellRead = (row: (typeof rows)[number]) => ({
          sql: `SELECT ${row.columns.map(buildStoredCellStateProjection).join(', ')} FROM ${escapedTable} ` +
            `WHERE ${row.predicate.sql} AND ${storedRowBytesSql(row.columns)} <= ${nativeHistoryRowByteLimit(1, row.columns.length)} LIMIT 2`,
          params: row.predicate.params
        });

        // Keys get their own pass: a cell read may fill a response on its own,
        // and a key crosses as text and as bytes.
        const keys = await runUnits(rows.map(row => [{
          sql: `SELECT ${buildByteFaithfulPrimaryKeyProjection(identity)} FROM ${escapedTable} WHERE ${row.predicate.sql} LIMIT 2`,
          params: row.predicate.params
        }]));
        const storedIds = rows.map((_, index) => {
          const values = keys[index].values ?? [];
          if (values.length !== 1) throw new Error(`Cannot update ${table}: row identity no longer exists`);
          return encodeByteFaithfulPrimaryKeyRecordId(identity, values[0], textEncoding, `Cannot resolve updated identity in ${table}`);
        });
        if (new Set(storedIds).size !== rows.length) return undefined;
        const priors = await readCells(await runUnits(rows.map(row => [cellRead(row)])));

        const prepared: Array<Array<{
          update: CellUpdate;
          priorValue: CellValue;
          priorState: ReturnType<typeof parseStoredCellState>;
          prepared: ReturnType<typeof prepareCellUpdateForStorage>;
          storedValue: CellValue;
        }>> = [];
        for (const [rowIndex, row] of rows.entries()) {
          const current = priors[rowIndex];
          if (!current) throw new Error(`Cannot update ${table}: row identity no longer exists`);
          prepared.push(await Promise.all(row.rowUpdates.map(async (update, index) => {
            const priorState = parseStoredCellState(
              current[index][0],
              current[index][1],
              `${table}.${update.column}`,
              { textEncoding }
            );
            const priorValue = priorState.value;
            const preparedUpdate = prepareCellUpdateForStorage(update.value, priorValue, update.operation ?? 'set');
            const storedValue = preparedUpdate.operation === 'json_patch'
              ? await applyNativeJsonPatchValue(priorValue, preparedUpdate.value)
              : preparedUpdate.value;
            if (!isHistoryReplay && preparedUpdate.operation === 'json_patch') {
              assertCellValueWithinEditLimit(storedValue, editLimitBytes);
            }
            return { update, priorValue, priorState, prepared: preparedUpdate, storedValue };
          })));
        }

        const writes = await runUnits(rows.map((row, rowIndex) => [{
          sql: `UPDATE OR ABORT ${escapedTable} SET ` +
            `${prepared[rowIndex].map(({ update }) => `${escapeIdentifier(update.column)} = ?`).join(', ')} ` +
            `WHERE ${row.predicate.sql}`,
          params: [...prepared[rowIndex].map(update => update.storedValue), ...row.predicate.params]
        }, { sql: 'SELECT changes()', params: [] }]));
        rows.forEach((_, index) => {
          if (Number(writes[index * 2 + 1].values?.[0]?.[0]) !== 1) {
            throw new Error(`Cannot update ${table}: row identity no longer exists`);
          }
        });

        const posts = await readCells(await runUnits(rows.map(row => [cellRead(row)])));
        return rows.flatMap((row, rowIndex) => {
          const post = posts[rowIndex];
          if (!post) throw unresolvableTriggeredPrimaryKeyUpdateError(table);
          return prepared[rowIndex].map((preparedUpdate, index) => ({
            rowId: row.rowId,
            newRowId: storedIds[rowIndex],
            columnName: preparedUpdate.update.column,
            priorValue: preparedUpdate.priorValue,
            newValue: preparedUpdate.prepared.value,
            priorState: preparedUpdate.priorState,
            postState: parseStoredCellState(
              post[index][0],
              post[index][1],
              `${table}.${preparedUpdate.update.column}`,
              { textEncoding }
            ),
            operation: preparedUpdate.prepared.operation
          }));
        });
      };

      const updateNativePrimaryKeyCellBatch = async (
        table: string,
        identity: Extract<TableIdentity, { kind: 'primaryKey' }>,
        updates: CellUpdate[],
        maxEditValueBytes?: number,
        maxUndoSnapshotBytes?: number,
        historyReplayToken?: typeof HISTORY_REPLAY_EDIT_TOKEN
      ): Promise<CellUpdateResult[]> => {
        const isHistoryReplay = historyReplayToken === HISTORY_REPLAY_EDIT_TOKEN;
        const editLimitBytes = isHistoryReplay
          ? 0
          : assertCellValuesWithinEditLimit(
              updates.map(update => update.value),
              maxEditValueBytes
            );
        const savepointName = createSavepointName('sp_update_pk_batch');
        await beginNativeSavepoint(savepointName);
        try {
          const { cascades, setsChildKeys } = await assertNativeUpdateHasNoTargetTableTriggerWrites(
            table,
            updates.map(update => update.column),
            false
          );
          const changesBefore = setsChildKeys ? await readNativeTotalChanges() : 0;
          // A second metadata-only gate under the writer savepoint closes the
          // external-writer race after the pre-savepoint refusal.
          if (!isHistoryReplay && maxUndoSnapshotBytes !== undefined) {
            await assertNativeBatchHistoryWithinBudget(
              table,
              updates,
              identity,
              maxUndoSnapshotBytes
            );
          }
          // Keep the existing full prior-value read below for bounded history,
          // but refuse oversized priors from metadata before it can run.
          if (!isHistoryReplay && maxEditValueBytes !== undefined) {
            await assertNativeBatchPriorsWithinEditLimit(
              table,
              updates,
              editLimitBytes,
              identity
            );
          }
          const textEncoding = await readNativeCellTextEncoding();
          const updatesByRow = new Map<RecordId, CellUpdate[]>();
          for (const update of updates) {
            const rowUpdates = updatesByRow.get(update.rowId) ?? [];
            rowUpdates.push(update);
            updatesByRow.set(update.rowId, rowUpdates);
          }

          // Triggers are refused above. Without a key column or an ON UPDATE
          // action, each UPDATE changes only its own row and keeps its key.
          if (
            nativePrimaryKeyBatch.enabled
            && !cascades
            && !updates.some(update => identity.columns.some(column => sqliteIdentifiersEqual(column.identifier, update.column)))
          ) {
            const together = await updateNativePrimaryKeyRowsTogether(
              table,
              identity,
              updatesByRow,
              textEncoding,
              isHistoryReplay,
              editLimitBytes
            );
            if (together) {
              await releaseNativeSavepoint(savepointName);
              return together;
            }
          }

          const results: CellUpdateResult[] = [];
          for (const [rowId, rowUpdates] of updatesByRow) {
            const oldPredicate = buildRecordIdentityPredicate(rowId, identity);
            const columns = [...new Set(rowUpdates.map(update => update.column))];
            if (columns.length !== rowUpdates.length) {
              throw new Error(`Batch update for ${table} contains the same column more than once`);
            }
            const current = await readNativeRowCellStates(table, oldPredicate, columns);
            if (!current) {
              throw new Error(`Cannot update ${table}: row identity no longer exists`);
            }

            const preparedUpdates = await Promise.all(rowUpdates.map(async (update, index) => {
              const priorState = parseStoredCellState(
                current[index][0],
                current[index][1],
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
                ? await applyNativeJsonPatchValue(priorValue, prepared.value)
                : prepared.value;
              if (!isHistoryReplay && prepared.operation === 'json_patch') {
                // Validate the merged value, not only its bounded patch payload.
                assertCellValueWithinEditLimit(storedValue, editLimitBytes);
              }
              return { update, priorValue, priorState, prepared, storedValue };
            }));
            const updateResult = await worker.call<{ changes: number }>('run', [
              `UPDATE OR ABORT ${escapeMainIdentifier(table)} SET ` +
              `${preparedUpdates.map(({ update }) => `${escapeIdentifier(update.column)} = ?`).join(', ')} ` +
              `WHERE ${oldPredicate.sql}`,
              [
                ...preparedUpdates.map(update => update.storedValue),
                ...oldPredicate.params
              ]
            ]);
            if (updateResult?.changes !== 1) {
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
            const newRowId = await readNativePrimaryKeyRecordId(
              table,
              identity,
              buildRecordIdentityPredicate(
                candidateId,
                identity,
                primaryKeyReplacements.map(replacement => replacement.column)
              ),
              unresolvableTriggeredPrimaryKeyUpdateError(table)
            );
            const newPredicate = buildRecordIdentityPredicate(newRowId, identity);
            const post = await readNativeRowCellStates(table, newPredicate, columns);
            if (!post) {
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
                  post[index][0],
                  post[index][1],
                  `${table}.${preparedUpdate.update.column}`,
                  { textEncoding }
                ),
                operation: preparedUpdate.prepared.operation
              });
            }
          }

          // Each row's UPDATE above changed exactly that row.
          if (setsChildKeys) {
            assertUpdateChangedOnlyItsRows(
              table, changesBefore, await readNativeTotalChanges(), updatesByRow.size, updatesByRow.size
            );
          }
          await releaseNativeSavepoint(savepointName);
          return results;
        } catch (error) {
          await safeRollbackSavepoint(savepointName, 'updateNativePrimaryKeyCellBatch', error);
          throw error;
        }
      };

      const queryNativeBoundedStatement = async (
        sql: string,
        columns: string[],
        limit: number,
        signal?: AbortSignal
      ): Promise<NativeQueryResult> => {
        const transportQuery = buildExactNumericTextQuery(sql, columns.length);
        const boundary = `/*sqlite_explorer_boundary_${crypto.randomUUID().replace(/-/g, '')}*/`;
        return worker.call<NativeQueryResult>('queryBounded', [
          `${transportQuery.sql}\n${boundary}`,
          transportQuery.sql,
          boundary,
          transportQuery.transportColumns,
          transportQuery.valueColumnCount,
          limit,
          queryTimeout
        ], queryTimeout + BOUNDED_QUERY_TRANSPORT_MARGIN_MS, signal);
      };

      /**
       * A view preview's rows, read within the response limits as the
       * WebAssembly engine reads them (buildNativePreviewQuery). Past them it
       * throws the refusal the WebAssembly engine throws, or returns the rows
       * WebAssembly would read up to it, padded with NULLs, where they alone
       * pass the limit, for the host's guard to refuse with its own error.
       */
      const queryNativePreviewRows = async (
        sql: string,
        columns: string[],
        limit: number,
        signal?: AbortSignal
      ): Promise<NativeQueryResult> => {
        const encoding = await worker.call<NativeQueryResult>('query', ['PRAGMA encoding', []]);
        const wide = normalizeCellTextEncoding(encoding.values[0]?.[0]) !== 'utf-8';
        const preview = buildNativePreviewQuery(sql, columns.length, wide);
        const boundary = () => `/*sqlite_explorer_boundary_${crypto.randomUUID().replace(/-/g, '')}*/`;
        const valuesBoundary = boundary();
        const sizesBoundary = boundary();
        const answer = await worker.call<NativeQueryResult | NativePreviewRefusal>('queryBounded', [
          `${preview.values.sql}\n${valuesBoundary}`,
          preview.values.sql,
          valuesBoundary,
          preview.values.transportColumns,
          preview.values.valueColumnCount,
          limit,
          queryTimeout,
          {
            sizes: {
              markedSql: `${preview.sizes.sql}\n${sizesBoundary}`,
              sql: preview.sizes.sql,
              requiredSuffix: sizesBoundary,
              column: preview.sizes.column
            },
            names: columns.map(name => Buffer.byteLength(name, 'utf8')),
            aggregate: MAX_WEBVIEW_AGGREGATE_PAYLOAD_BYTES,
            binary: MAX_WEBVIEW_BINARY_VALUE_BYTES,
            // Room for the envelope of the worker's answer.
            frame: MAX_NATIVE_WORKER_RESPONSE_BYTES - 64 * 1024,
            wide,
            withList: preview.withList
          }
        ], queryTimeout + BOUNDED_QUERY_TRANSPORT_MARGIN_MS, signal);
        if (!('refused' in answer)) return answer;
        const refusal = new WebviewPayloadLimitError({ surface: WEBVIEW_TRANSPORT_SURFACES.hostResponse, ...answer.refused });
        if (!answer.values || answer.rowCount === undefined) throw refusal;
        const { rows: read } = normalizeIntegerRowsForTransport(answer.values, undefined, answer.exactIntegerTexts);
        if (!passesResponseLimit({ headers: columns, rows: read })) throw refusal;
        const values = answer.values.map(row => row.length < columns.length
          ? [...row, ...new Array(columns.length - row.length).fill(null)]
          : row);
        while (values.length < answer.rowCount) values.push(new Array(columns.length).fill(null));
        return { columns, values, exactIntegerTexts: answer.exactIntegerTexts } as NativeQueryResult;
      };

      const compileNativeView = async (view: string): Promise<void> => {
        await queryNativeSingleStatement(
          `EXPLAIN SELECT * FROM ${escapeMainViewIdentifier(view)}`
        );
      };

      const captureNativeViewDependencySnapshot = async (): Promise<SchemaDependencySnapshot> => (
        captureSchemaDependencySnapshot({
          queryRows: async (sql, params) => (
            (await worker.call<NativeQueryResult>('query', [sql, params])).values ?? []
          ),
          compileStatements: async statements => {
            const result = await worker.call<NativeCompileBatchResult>(
              'compileBatch',
              [statements]
            );
            if (!Array.isArray(result.errors)) {
              throw new Error('Native view dependency validation returned invalid results');
            }
            return result.errors.map(error => error ?? undefined);
          }
        })
      );

      const applyNativeViewHistoryState = async (
        view: string,
        expectedCurrent: ViewDefinition | null,
        replacement: ViewDefinition | null
      ): Promise<void> => {
        const savepointName = createSavepointName('sp_restore_view');
        await beginNativeSavepoint(savepointName);
        try {
          const current = await findNativeViewDefinition(view, true);
          if (current) assertViewTriggerSnapshotIsMutationSafe(current);
          assertViewDefinitionStateCurrent(expectedCurrent, current);
          const dependenciesBefore = await captureNativeViewDependencySnapshot();
          if (current) {
            await worker.call('run', [`DROP VIEW ${escapeMainViewIdentifier(view)}`]);
          }
          if (replacement) {
            await runNativeSingleStatement(replacement.sql);
            await compileNativeView(replacement.identifier);
            for (const trigger of replacement.triggers) {
              await runNativeSingleStatement(buildCreateViewTriggerSql(trigger));
            }
          }
          assertNoNewBrokenSchemaDependencies(
            dependenciesBefore,
            await captureNativeViewDependencySnapshot()
          );
          await releaseNativeSavepoint(savepointName);
        } catch (err) {
          await safeRollbackSavepoint(savepointName, 'restoreViewDefinition', err);
          throw err;
        }
      };

      const undoLegacyNativeColumnDrop = async (
        table: string,
        deletedColumns: NonNullable<ModificationEntry['deletedColumns']>
      ): Promise<void> => {
        const batch: Array<{ sql: string; params?: CellValue[]; paramsList?: CellValue[][] }> = [];
        for (const column of deletedColumns) {
          // A column without a declared type is added back without one.
          const type = column.type === '' ? '' : ` ${restoredColumnTypeSql(column.type)}`;
          batch.push({
            sql:
              `ALTER TABLE ${escapeMainIdentifier(table)} ADD COLUMN ` +
              `${escapeIdentifier(column.name)}${type}`
          });
        }
        for (const column of deletedColumns) {
          // One statement for all of a column's rows: the worker's deadline
          // counts its steps over every row (see restoreNativeDroppedColumnValues).
          const paramsList = column.data.map(({ rowId, value }) => [value, validateRowId(rowId)]);
          if (paramsList.length === 0) continue;
          batch.push({
            sql:
              `UPDATE OR ABORT ${escapeMainIdentifier(table)} SET ${escapeIdentifier(column.name)} = ? ` +
              'WHERE rowid = ?',
            paramsList
          });
        }
        if (batch.length > 0) await worker.call('execBatch', [batch]);
      };

      /**
       * Restore a dropped column from exact pre/post catalog snapshots.
       *
       * The caller may preconfigure the connection PRAGMAs and wrap this in an
       * outer history savepoint. The inner savepoint keeps standalone undo
       * atomic without preventing a multi-entry File Revert from composing it.
       */
      const undoNativeColumnDrop = async (
        table: string,
        deletedColumns: NonNullable<ModificationEntry['deletedColumns']>,
        snapshot: NonNullable<ModificationEntry['columnDropSnapshot']>
      ): Promise<void> => {
        const stagingTable = `__sqlite_explorer_column_restore_${crypto.randomUUID().replace(/-/g, '')}`;
        // Schema text with bytes that are not UTF-8 is restored through text
        // SQLite compiles, then written back as the file had it.
        const storedText = columnDropKeepsStoredText(deletedColumns, snapshot)
          ? columnDropStoredTextRestore(
              table,
              deletedColumns,
              snapshot,
              (await worker.call<NativeQueryResult>('query', [COLUMN_DROP_STORED_TEXT_BLOCK_SQL])).values?.[0]?.[0]
            )
          : undefined;
        const restoreSnapshot = storedText?.snapshot ?? snapshot;
        const restoreColumns = storedText?.deletedColumns ?? deletedColumns;
        const plan = buildColumnDropRestorePlan(table, stagingTable, restoreColumns, restoreSnapshot);
        const readPragma = async (
          pragma: 'foreign_keys' | 'legacy_alter_table' | 'ignore_check_constraints'
        ): Promise<number> => {
          const result = await worker.call<NativeQueryResult>('query', [`PRAGMA ${pragma}`]);
          const value = Number(result.values?.[0]?.[0]);
          if (value !== 0 && value !== 1) {
            throw new Error(`SQLite returned an invalid ${pragma} value`);
          }
          return value;
        };
        const setPragma = async (
          pragma: 'foreign_keys' | 'legacy_alter_table' | 'ignore_check_constraints',
          value: number
        ): Promise<void> => {
          await worker.call('run', [`PRAGMA ${pragma} = ${value ? 'ON' : 'OFF'}`]);
          if (await readPragma(pragma) !== value) {
            throw new Error(`Unable to set PRAGMA ${pragma} for column-drop undo`);
          }
        };
        // Every request of the restore that reads or writes rows, the index
        // rebuild included, gets what remains of one edit statement limit.
        let restoreDeadline = 0;
        const request: NativeRequest = (method, args) => {
          const remaining = restoreDeadline - Date.now();
          if (remaining <= 0) throw new Error(`Query execution timed out after ${worker.writeTimeoutMs}ms`);
          return worker.call(method, args, remaining + BOUNDED_QUERY_TRANSPORT_MARGIN_MS, undefined, remaining);
        };
        const readBoundedForeignKeyViolations = async (): Promise<NativeQueryResult['values']> => {
          const result = await request<NativeQueryResult>('foreignKeyCheckBounded', [
            table,
            COLUMN_DROP_FOREIGN_KEY_VIOLATION_LIMIT,
            COLUMN_DROP_FOREIGN_KEY_VIOLATION_BYTES_LIMIT,
            COLUMN_DROP_FOREIGN_KEY_FIELD_BYTES_LIMIT
          ]);
          return result.values ?? [];
        };

        const foreignKeysBefore = await readPragma('foreign_keys');
        const legacyAlterBefore = await readPragma('legacy_alter_table');
        const ignoreChecksBefore = await readPragma('ignore_check_constraints');
        const restoreSavepoint = createSavepointName('sp_undo_column_drop');
        let savepointStarted = false;
        let schemaRewritten = false;
        let operationError: unknown;
        try {
          if (foreignKeysBefore !== 0) await setPragma('foreign_keys', 0);
          if (legacyAlterBefore !== 1) await setPragma('legacy_alter_table', 1);
          // The restore puts back the table's own earlier rows, as they were.
          if (ignoreChecksBefore !== 1) await setPragma('ignore_check_constraints', 1);

          await beginNativeSavepoint(restoreSavepoint);
          savepointStarted = true;
          restoreDeadline = Date.now() + worker.writeTimeoutMs;
          const foreignKeyBaseline = captureColumnDropForeignKeyBaseline(
            table,
            await readBoundedForeignKeyViolations()
          );
          const current = await readNativeColumnDropTableState(table);
          assertColumnDropTableStateCurrent(table, snapshot.after, current);
          assertColumnDropTableTextExact(
            table,
            current,
            (await worker.call<NativeQueryResult>('query', [COLUMN_DROP_TABLE_TEXT_SQL, [table, table]])).values ?? [],
            'undo column drop'
          );
          const collision = await worker.call<NativeQueryResult>('query', [
            'SELECT 1 FROM main.sqlite_schema WHERE name = ? COLLATE NOCASE LIMIT 1',
            [stagingTable]
          ]);
          if ((collision.values?.length ?? 0) !== 0) {
            throw new Error(`Column-drop staging table already exists: ${stagingTable}`);
          }

          let sequenceState: { value: CellValue } | undefined;
          const sequenceCatalog = await worker.call<NativeQueryResult>('query', [
            "SELECT 1 FROM main.sqlite_schema WHERE type = 'table' AND name = 'sqlite_sequence'"
          ]);
          if ((sequenceCatalog.values?.length ?? 0) !== 0) {
            const sequence = await worker.call<NativeQueryResult>('query', [
              'SELECT seq FROM main.sqlite_sequence WHERE name = ? LIMIT 2',
              [table]
            ]);
            if ((sequence.values?.length ?? 0) > 1) {
              throw new Error(`Cannot undo column drop on ${table}: sqlite_sequence is ambiguous`);
            }
            if ((sequence.values?.length ?? 0) === 1) {
              sequenceState = { value: sequence.values[0][0] };
            }
          }

          if (storedText) {
            schemaRewritten = true;
            for (const [sql, params] of storedText.enter) await request('run', [sql, params]);
          }
          for (const sql of plan.stageColumns) await request('run', [sql]);
          // The table's own triggers and indexes go before the values are
          // staged, so no UPDATE trigger runs once per restored row.
          for (const sql of plan.dropCurrentSchemaObjects) await request('run', [sql]);
          await restoreNativeDroppedColumnValues(table, restoreColumns, restoreSnapshot.before.identity, request);
          await request('run', [plan.renameCurrentTable]);
          await runNativeSingleStatement(plan.createOriginalTable, undefined, request);
          await request('run', [plan.copyRows]);
          await request('run', [plan.dropStagingTable]);
          if (sequenceState) {
            await request('run', ['DELETE FROM main.sqlite_sequence WHERE name = ?', [table]]);
            await request('run', ['INSERT INTO main.sqlite_sequence(name, seq) VALUES (?, ?)', [table, sequenceState.value]]);
          }
          for (const sql of plan.restoreSchemaObjects) await runNativeSingleStatement(sql, undefined, request);
          if (storedText) {
            for (const [sql, params] of storedText.leave) await request('run', [sql, params]);
          }
          const statisticsTablePresent = ((await worker.call<NativeQueryResult>('query', [STATISTICS_TABLE_SQL])).values?.length ?? 0) > 0;
          for (const [sql, params] of columnDropStatisticsRestore(table, snapshot.before, statisticsTablePresent)) {
            await request('run', [sql, params]);
          }

          const restored = await readNativeColumnDropTableState(table);
          assertColumnDropTableStateCurrent(table, snapshot.before, restored);
          assertNoNewColumnDropForeignKeyViolations(
            table,
            foreignKeyBaseline,
            await readBoundedForeignKeyViolations()
          );
          await releaseNativeSavepoint(restoreSavepoint);
          savepointStarted = false;
        } catch (error) {
          operationError = error;
          if (savepointStarted) {
            await safeRollbackSavepoint(restoreSavepoint, 'undoColumnDrop', error);
          }
        }

        let pragmaRestoreError: unknown;
        try {
          // The schema as the rolled-back file has it.
          if (operationError !== undefined && schemaRewritten) await worker.call('run', ['PRAGMA writable_schema = RESET']);
          if (ignoreChecksBefore !== 1) await setPragma('ignore_check_constraints', ignoreChecksBefore);
          if (legacyAlterBefore !== 1) await setPragma('legacy_alter_table', legacyAlterBefore);
          if (foreignKeysBefore !== 0) await setPragma('foreign_keys', foreignKeysBefore);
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
      };

      const guardedNativeCellHistoryEntries = (
        mod: ModificationEntry
      ): GuardedCellHistoryEntry[] => {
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
      };

      const replayNativeCellHistory = async (
        table: string,
        mod: ModificationEntry,
        direction: 'undo' | 'redo'
      ): Promise<void> => {
        if (mod.undoPolicy === 'barrier') {
          throw new Error('Forward-only cell history barriers cannot be replayed');
        }
        const cells = guardedNativeCellHistoryEntries(mod);
        const usesPrimaryKey = cells.some(cell => isPrimaryKeyRecordId(cell.rowId));
        if (usesPrimaryKey && !cells.every(cell => isPrimaryKeyRecordId(cell.rowId))) {
          throw new Error('Cannot mix rowid and primary-key row identities');
        }
        const identity: TableIdentity = usesPrimaryKey
          ? await resolveNativeTableIdentity(table)
          : await (async () => {
              await assertNativeRowIdAuthority(table);
              return { kind: 'rowid' } as const;
            })();
        if (usesPrimaryKey && identity.kind !== 'primaryKey') {
          throw new Error(`Primary-key identity cannot target rowid table ${table}`);
        }
        if (!usesPrimaryKey && identity.kind !== 'rowid') {
          throw new Error(`Rowid identity cannot target WITHOUT ROWID table ${table}`);
        }
        const textEncoding = await readNativeCellTextEncoding();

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

        const savepointName = createSavepointName('sp_replay_cell_history');
        await beginNativeSavepoint(savepointName);
        try {
          const { setsChildKeys } = await assertNativeUpdateHasNoTargetTableTriggerWrites(
            table,
            cells.map(cell => cell.columnName),
            identity.kind === 'rowid'
          );
          const changesBefore = setsChildKeys ? await readNativeTotalChanges() : 0;
          // Each row's UPDATE changes exactly that row (`expectedChanges` and
          // the checks below).
          const assertOnlyItsRows = async () => {
            if (!setsChildKeys) return;
            assertUpdateChangedOnlyItsRows(
              table, changesBefore, await readNativeTotalChanges(), groups.length, groups.length
            );
          };
          // Stable, whole-value edits are independent rows. Keep the same
          // byte/storage checks and guarded writes, but amortize IPC in bounded
          // chunks. Identity moves and JSON merges still need ordered replay.
          // A REAL -2^63 goes row by row, where the row may hold it as the
          // INTEGER its column's affinity makes of it (isSmallestInt64Real).
          if (groups.length > 1 && cells.every(cell => cell.operation !== 'json_patch'
            && (cell.newRowId === undefined || cell.newRowId === cell.rowId)
            && !isSmallestInt64Real(cell.priorState) && !isSmallestInt64Real(cell.postState))) {
            // A rowid table's chunk is read in one statement each way, as
            // updateCellBatch reads; a primary-key row is read by its own
            // query. The history entry's own values keep each chunk's writes
            // within the request budget. A row whose current cells would take
            // a read past one response is read cell by cell instead.
            const rowIdReads = identity.kind === 'rowid';
            const maxChunkRows = rowIdReads ? 1024 : 128;
            const stateBytes = (state: StoredCellState) => approximateParamBytes([state.rawTextBytes ?? state.value]);
            for (let offset = 0; offset < groups.length;) {
              let end = offset;
              for (let bytes = 0; end < groups.length && end - offset < maxChunkRows; end++) {
                bytes += groups[end][1].reduce((sum, cell) => (
                  sum + Math.max(stateBytes(cell.priorState), stateBytes(cell.postState))
                ), 0);
                if (bytes > NATIVE_HISTORY_RESPONSE_BUDGET_BYTES && end > offset) break;
              }
              const plans = groups.slice(offset, end).map(([rowId, rowCells]) => {
                const predicate = buildRecordIdentityPredicate(rowId, identity);
                const expected = rowCells.map(cell => direction === 'undo' ? cell.postState : cell.priorState);
                const target = rowCells.map(cell => direction === 'undo' ? cell.priorState : cell.postState);
                return { rowId, rowCells, predicate, expected, target };
              });
              offset = end;
              // Each plan's cells as [typeof, value] pairs, or undefined when
              // its row is missing or not unique.
              const readRows = async (): Promise<Array<CellValue[] | undefined>> => {
                let rows: Array<CellValue[] | undefined>;
                if (!rowIdReads) {
                  const result = await worker.call<NativeQueryBatchResult>('queryBatch', [plans.map(plan => {
                    const columns = plan.rowCells.map(cell => cell.columnName);
                    return {
                      sql: `SELECT ${columns.map(buildStoredCellStateProjection).join(', ')} `
                        + `FROM ${escapeMainIdentifier(table)} WHERE ${plan.predicate.sql} AND `
                        + `${storedRowBytesSql(columns)} <= ${nativeHistoryRowByteLimit(plans.length, columns.length)} LIMIT 2`,
                      params: plan.predicate.params
                    };
                  })]);
                  if (result.results?.length !== plans.length) {
                    throw new Error('Cell history batch returned incomplete results');
                  }
                  rows = result.results.map(item => (item.values?.length === 1 ? item.values[0] : undefined));
                } else {
                  const columns = [...new Set(plans.flatMap(plan => plan.rowCells.map(cell => cell.columnName)))];
                  const found = new Map<string, CellValue[]>();
                  for (const predicate of buildRecordIdentityPredicateChunks(plans.map(plan => plan.rowId), identity)) {
                    const result = await worker.call<NativeQueryResult>('query', [
                      `SELECT CAST(rowid AS TEXT), ${columns.map(buildStoredCellStateProjection).join(', ')} `
                        + `FROM ${escapeMainIdentifier(table)} WHERE ${predicate.sql} AND `
                        + `${storedRowBytesSql(columns)} <= ${nativeHistoryRowByteLimit(predicate.params.length, columns.length)}`,
                      predicate.params
                    ]);
                    for (const row of result.values ?? []) found.set(String(validateRowId(row[0] as RecordId)), row);
                  }
                  rows = plans.map(plan => {
                    const row = found.get(String(validateRowId(plan.rowId)));
                    return row && plan.rowCells.flatMap(cell => {
                      const index = columns.indexOf(cell.columnName);
                      return [row[index * 2 + 1], row[index * 2 + 2]];
                    });
                  });
                }
                const unread = plans.filter((_, index) => !rows[index]);
                if (unread.length === 0) return rows;
                const byCell = await readNativeRowsByCell(table, unread.map(plan => ({
                  predicate: plan.predicate,
                  columns: plan.rowCells.map(cell => cell.columnName)
                })));
                let next = 0;
                return rows.map(row => row ?? byCell[next++]?.flat());
              };
              const assertStates = (rows: Array<CellValue[] | undefined>, target: boolean): void => {
                plans.forEach((plan, index) => {
                  const row = rows[index];
                  const states = target ? plan.target : plan.expected;
                  if (!row || !states.every((state, column) => storedCellStatesEqual(
                    state,
                    parseStoredCellState(row[column * 2], row[column * 2 + 1],
                      `${table}.${plan.rowCells[column].columnName}`, { textEncoding })
                  ))) {
                    throw new CellHistoryConflictError(table, plan.rowCells.map(cell => cell.columnName));
                  }
                });
              };
              assertStates(await readRows(), false);
              const batch: { sql: string; paramsList: CellValue[][]; expectedChanges: number }[] = [];
              for (const plan of plans) {
                const writes = plan.target.map(state => buildStoredCellWrite(state));
                const guards = plan.expected.map((state, index) => (
                  buildStoredCellPredicate(plan.rowCells[index].columnName, state)
                ));
                const sql = `UPDATE OR ABORT ${escapeMainIdentifier(table)} SET `
                  + plan.rowCells.map((cell, index) => `${escapeIdentifier(cell.columnName)} = ${writes[index].sql}`).join(', ')
                  + ` WHERE ${plan.predicate.sql} AND ${guards.map(guard => `(${guard.sql})`).join(' AND ')}`;
                const params = [
                  ...writes.flatMap(write => write.params), ...plan.predicate.params,
                  ...guards.flatMap(guard => guard.params)
                ];
                // Reuse only adjacent statement shapes so row order is unchanged.
                const last = batch[batch.length - 1];
                if (last?.sql === sql) last.paramsList.push(params);
                else batch.push({ sql, paramsList: [params], expectedChanges: 1 });
              }
              await worker.call('execBatch', [batch, savepointName]);
              assertStates(await readRows(), true);
            }
            await assertOnlyItsRows();
            await releaseNativeSavepoint(savepointName);
            return;
          }
          for (const [originalRowId, rowCells] of groups) {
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
            const currentResult = await readNativeRowCellStates(
              table,
              currentPredicate,
              rowCells.map(cell => cell.columnName)
            );
            if (!currentResult) {
              throw new CellHistoryConflictError(table, rowCells.map(cell => cell.columnName));
            }

            const currentStates = rowCells.map((cell, index) => parseStoredCellState(
              currentResult[index][0],
              currentResult[index][1],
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

            const writes = targetStates.map(state => buildStoredCellWrite(state));
            const guards = guardStates.map((state, index) => buildStoredCellPredicate(
              rowCells[index].columnName,
              state
            ));
            const update = await worker.call<{ changes: number }>('run', [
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
            ]);
            if (update?.changes !== 1) {
              throw new CellHistoryConflictError(table, rowCells.map(cell => cell.columnName));
            }

            const targetPredicate = buildRecordIdentityPredicate(targetRowId, identity);
            const actualResult = await readNativeRowCellStates(
              table,
              targetPredicate,
              rowCells.map(cell => cell.columnName)
            );
            if (!actualResult) {
              throw new CellHistoryConflictError(table, rowCells.map(cell => cell.columnName));
            }
            const exactTarget = targetStates.every((state, index) => storedCellHoldsWrite(
              state,
              parseStoredCellState(
                actualResult[index][0],
                actualResult[index][1],
                `${table}.${rowCells[index].columnName}`,
                { textEncoding }
              )
            ));
            if (!exactTarget) {
              throw new CellHistoryConflictError(table, rowCells.map(cell => cell.columnName));
            }
          }
          await assertOnlyItsRows();
          await releaseNativeSavepoint(savepointName);
        } catch (error) {
          await safeRollbackSavepoint(savepointName, 'replayNativeCellHistory', error);
          throw error;
        }
      };

      const insertNativeRowInternal = async (
        table: string,
        data: Record<string, CellValue>,
        maxEditValueBytes: number | undefined,
        historyReplayToken: typeof HISTORY_REPLAY_EDIT_TOKEN | undefined,
        captureHistory: boolean,
        maxUndoSnapshotBytes?: number
      ): Promise<RecordId | DeletedRow> => {
        if (historyReplayToken !== HISTORY_REPLAY_EDIT_TOKEN) {
          assertCellValuesWithinEditLimit(Object.values(data), maxEditValueBytes);
        }
        const identity = await resolveNativeTableIdentity(table);
        const { columns, sql, params } = buildNativeInsert(table, data);

        const savepointName = createSavepointName(
          identity.kind === 'primaryKey' ? 'sp_insert_pk_row' : 'sp_insert_rowid_row'
        );
        await beginNativeSavepoint(savepointName);
        try {
          await assertNativeMutationHasNoUntrackedPrograms('INSERT', table, columns);
          let rowId: RecordId;
          if (identity.kind === 'primaryKey') {
            const returning = await queryNativeSingleStatement<NativeQueryResult>(
              `${sql} RETURNING ${buildByteFaithfulPrimaryKeyProjection(identity)}`,
              params
            );
            if (returning.values.length !== 1) {
              throw new Error(`Insert into ${table} did not return exactly one primary-key identity`);
            }
            const candidateId = encodeByteFaithfulPrimaryKeyRecordId(
              identity,
              returning.values[0],
              await readNativeCellTextEncoding(),
              `Cannot insert into ${table}`
            );
            rowId = await readNativePrimaryKeyRecordId(
              table,
              identity,
              buildRecordIdentityPredicate(candidateId, identity)
            );
          } else {
            await worker.call('run', [sql, params]);
            const metadata = await queryNativeSingleStatement<NativeQueryResult>(
              'SELECT changes(), CAST(last_insert_rowid() AS TEXT)'
            );
            if (metadata.values.length !== 1 || Number(metadata.values[0][0]) !== 1) {
              throw new Error(`Insert into ${table} did not create exactly one row`);
            }
            rowId = validateRowId(metadata.values[0][1] as RecordId);
            const predicate = buildRecordIdentityPredicate(rowId, identity);
            const current = await queryNativeSingleStatement<NativeQueryResult>(
              `SELECT 1 FROM ${escapeMainIdentifier(table)} ` +
              `WHERE ${predicate.sql} LIMIT 2`,
              predicate.params
            );
            if (current.values.length !== 1) {
              throw new Error(
                `Insert into ${table} did not leave one addressable row; the insert was rolled back`
              );
            }
          }

          const history = captureHistory
            ? await captureNativeInsertedRowHistory(
                table,
                identity,
                rowId,
                maxUndoSnapshotBytes
              )
            : undefined;
          await releaseNativeSavepoint(savepointName);
          return history ?? rowId;
        } catch (error) {
          await safeRollbackSavepoint(savepointName, 'insertNativeRow', error);
          throw error;
        }
      };

      /**
       * Run generated history statements in order, `stride` queries per unit.
       * Each unit gets the write deadline, as one request per statement did;
       * the worker may return a prefix, and the rest is sent again.
       */
      const queryNativeBatch = async (
        queries: Array<{ sql: string; params: CellValue[] }>,
        stride: number = 1
      ): Promise<NativeQueryResult[]> => {
        // Rows repeat a few long texts: send each once and refer to it by
        // index. === against the few texts so far is far cheaper than hashing
        // every row's new string; past the bound, texts go inline.
        const texts: string[] = [];
        const shared = queries.map(query => {
          let index = texts.indexOf(query.sql);
          if (index < 0 && texts.length < NATIVE_HISTORY_SHARED_TEXTS) index = texts.push(query.sql) - 1;
          return index < 0 ? query : { sql: index, params: query.params };
        });
        const results: NativeQueryResult[] = [];
        while (results.length < shared.length) {
          const pending = results.length === 0 ? shared : shared.slice(results.length);
          const batch = await worker.call<NativeQueryBatchResult>(
            'queryHistoryBatch',
            [pending, stride, worker.writeTimeoutMs, NATIVE_HISTORY_REQUEST_BUDGET_MS, NATIVE_HISTORY_RESPONSE_BUDGET_BYTES, texts],
            worker.writeTimeoutMs + NATIVE_HISTORY_REQUEST_BUDGET_MS + BOUNDED_QUERY_TRANSPORT_MARGIN_MS
          );
          const completed = batch?.results;
          if (
            !Array.isArray(completed) || completed.length === 0
            || completed.length > pending.length || completed.length % stride !== 0
          ) {
            throw new Error('Native SQLite returned an incomplete query batch');
          }
          for (const result of completed) results.push(result);
        }
        return results;
      };

      /**
       * Each cell's [typeof, value] pair, or undefined when its row is missing
       * or not unique. Every cell is its own history unit, so a response holds
       * the response budget plus one cell, and no other cell is read. History
       * reads rows here that one response cannot carry. A value too large to
       * share a response is read again in a request of its own, and one too
       * large for any response is refused instead of read.
       */
      const readNativeCellStates = async (
        table: string,
        cells: ReadonlyArray<{ predicate: { sql: string; params: CellValue[] }; column: string }>
      ): Promise<Array<[CellValue, CellValue] | undefined>> => {
        // Read column by column: the worker keeps 32 statements a request, and
        // row by row over more columns than that would prepare most reads anew.
        const columnOrder = new Map<string, number>();
        for (const { column } of cells) if (!columnOrder.has(column)) columnOrder.set(column, columnOrder.size);
        const order = cells.map((_, index) => index)
          .sort((left, right) => columnOrder.get(cells[left].column)! - columnOrder.get(cells[right].column)!);
        const read = (index: number, maxBytes: number) => {
          const { predicate, column } = cells[index];
          const escaped = escapeIdentifier(column);
          return {
            // TEXT crosses as its bytes, as buildStoredCellStateProjection says.
            sql: `SELECT typeof(${escaped}), CASE WHEN octet_length(${escaped}) > ${maxBytes} THEN NULL ` +
              `WHEN typeof(${escaped}) = 'text' THEN CAST(${escaped} AS BLOB) ELSE ${escaped} END, ` +
              `octet_length(${escaped}) FROM ${escapeMainIdentifier(table)} WHERE ${predicate.sql} LIMIT 2`,
            params: predicate.params
          };
        };
        const reads = order.map(index => read(index, NATIVE_HISTORY_CELL_MAX_BYTES));
        const results: NativeQueryResult[] = [];
        for (const group of groupConsecutive(reads, approximateQueryBytes)) {
          results.push(...await queryNativeBatch(group));
        }
        const states: Array<[CellValue, CellValue] | undefined> = cells.map(() => undefined);
        const refuse = (index: number, storageClass: CellValue, bytes: CellValue): never => {
          throw new Error(
            `Cannot read ${table}.${cells[index].column} for undo history: its ${String(bytes)}-byte ` +
            `${String(storageClass)} value is larger than the native engine returns at once`
          );
        };
        const alone: number[] = [];
        results.forEach((result, position) => {
          const index = order[position];
          if (result.values?.length !== 1) return;
          const [storageClass, value, bytes] = result.values[0];
          if (Number(bytes) > NATIVE_HISTORY_LONE_CELL_MAX_BYTES) refuse(index, storageClass, bytes);
          if (Number(bytes) > NATIVE_HISTORY_CELL_MAX_BYTES) alone.push(index);
          else states[index] = [storageClass, value];
        });
        // Each in a request of its own, so the response holds this value only.
        for (const index of alone) {
          const [result] = await queryNativeBatch([read(index, NATIVE_HISTORY_LONE_CELL_MAX_BYTES)]);
          if (result?.values?.length !== 1) continue;
          const [storageClass, value, bytes] = result.values[0];
          // The row may have changed between the two reads.
          if (Number(bytes) > NATIVE_HISTORY_LONE_CELL_MAX_BYTES) refuse(index, storageClass, bytes);
          states[index] = [storageClass, value];
        }
        return states;
      };

      /** Each row's pairs from readNativeCellStates, or undefined when any is missing. */
      const readNativeRowsByCell = async (
        table: string,
        rows: ReadonlyArray<{ predicate: { sql: string; params: CellValue[] }; columns: readonly string[] }>
      ): Promise<Array<Array<[CellValue, CellValue]> | undefined>> => {
        const pairs = await readNativeCellStates(table, rows.flatMap(row => row.columns.map(column => ({
          predicate: row.predicate,
          column
        }))));
        let next = 0;
        return rows.map(row => {
          const cells = pairs.slice(next, next += row.columns.length);
          return cells.every(cell => cell !== undefined) ? cells : undefined;
        });
      };

      /**
       * One row's [typeof, value] pairs for columns, or undefined when the row
       * is missing or not unique. One statement reads the row if its cells fit
       * one response, which the statement checks from their stored sizes in
       * the same evaluation; otherwise each cell is read on its own.
       */
      const readNativeRowCellStates = async (
        table: string,
        predicate: { sql: string; params: CellValue[] },
        columns: readonly string[]
      ): Promise<Array<[CellValue, CellValue]> | undefined> => {
        const result = await worker.call<NativeQueryResult>('query', [
          `SELECT ${columns.map(buildStoredCellStateProjection).join(', ')} FROM ${escapeMainIdentifier(table)} ` +
          `WHERE ${predicate.sql} AND ${storedRowBytesSql(columns)} <= ${nativeHistoryRowByteLimit(1, columns.length)} LIMIT 2`,
          predicate.params
        ]);
        if (result.values.length === 1) {
          const row = result.values[0];
          return columns.map((_, index) => [row[index * 2], row[index * 2 + 1]]);
        }
        return (await readNativeRowsByCell(table, [{ predicate, columns }]))[0];
      };

      /**
       * The rows `SELECT ${prefix}<stored-cell projections>` returns for these
       * identities, on a table too wide for one SELECT: each identity is read
       * alone, one history unit of column chunks that join by position because
       * an identity names at most one row. A missing or ambiguous identity
       * yields undefined.
       */
      const readNativeWideRowHistoryRows = async (
        table: string,
        prefix: string,
        columnChunks: readonly string[][],
        identities: ReadonlyArray<{ sql: string; params: CellValue[] }>
      ): Promise<Array<CellValue[] | undefined>> => {
        const reads = identities.map(identity => columnChunks.map((columns, index) => ({
          sql: `SELECT ${index === 0 ? prefix : ''}${columns.map(buildStoredCellStateProjection).join(', ')} ` +
            `FROM ${escapeMainIdentifier(table)} WHERE ${identity.sql} LIMIT 2`,
          params: identity.params
        })));
        const rows: Array<CellValue[] | undefined> = [];
        for (const group of groupConsecutive(
          reads,
          unit => unit.reduce((bytes, read) => bytes + approximateQueryBytes(read), 0),
          NATIVE_HISTORY_BATCH_BYTES,
          Math.max(1, Math.floor(NATIVE_HISTORY_BATCH_ITEMS / columnChunks.length))
        )) {
          const results = await queryNativeBatch(group.flat(), columnChunks.length);
          for (let start = 0; start < results.length; start += columnChunks.length) {
            const chunks = results.slice(start, start + columnChunks.length);
            rows.push(chunks.every(chunk => chunk.values?.length === 1)
              ? chunks.flatMap(chunk => chunk.values[0])
              : undefined);
          }
        }
        return rows;
      };

      /**
       * insertNativeRowInternal's guards for many rows at a time. Each phase
       * sends its per-row statements in queryBatch round trips; per-row IPC
       * made a 100,000-row import take minutes.
       */
      const insertNativeRowsWithHistory = async (
        table: string,
        rows: Record<string, CellValue>[],
        maxEditValueBytes?: number,
        maxUndoSnapshotBytes?: number
      ): Promise<DeletedRow[]> => {
        if (rows.length === 0) return [];
        for (const row of rows) assertCellValuesWithinEditLimit(Object.values(row), maxEditValueBytes);
        // Schema, and with it identity, insertable columns and trigger programs,
        // cannot change inside the savepoint, so resolve them once per call.
        const identity = await resolveNativeTableIdentity(table);
        const insertableColumns = await getNativeInsertableColumnNames(table);
        const textEncoding = await readNativeCellTextEncoding();
        const escapedTable = escapeMainIdentifier(table);
        const inserts = rows.map(row => buildNativeInsert(table, row));
        const savepointName = createSavepointName('sp_insert_rows_history');
        let admitted = 0;
        await beginNativeSavepoint(savepointName);
        try {
          const probedShapes = new Set<string>();
          for (const insert of inserts) {
            const shape = JSON.stringify(insert.columns);
            if (probedShapes.has(shape)) continue;
            probedShapes.add(shape);
            await assertNativeMutationHasNoUntrackedPrograms('INSERT', table, insert.columns);
          }

          // Identity metadata is read right after each INSERT; the identity,
          // addressability and snapshot reads below run after later rows were
          // inserted. That matches per-row order unless a later INSERT removes an
          // earlier row, which only schema ON CONFLICT REPLACE can do: the earlier
          // row then reads as missing (refused here) or as the replacing row, a
          // history whose undo fails its conflict check instead of deleting data.
          const rowIds: RecordId[] = [];
          const insertGroups = groupConsecutive(inserts, approximateQueryBytes);
          if (identity.kind === 'primaryKey') {
            const projection = buildByteFaithfulPrimaryKeyProjection(identity);
            for (const group of insertGroups) {
              const returned = await queryNativeBatch(group.map(insert => ({
                sql: `${insert.sql} RETURNING ${projection}`,
                params: insert.params
              })));
              const resolved = await queryNativeBatch(returned.map(result => {
                if (result.values?.length !== 1) {
                  throw new Error(`Insert into ${table} did not return exactly one primary-key identity`);
                }
                const candidateId = encodeByteFaithfulPrimaryKeyRecordId(
                  identity,
                  result.values[0],
                  textEncoding,
                  `Cannot insert into ${table}`
                );
                const predicate = buildRecordIdentityPredicate(candidateId, identity);
                return {
                  sql: `SELECT ${projection} FROM ${escapedTable} WHERE ${predicate.sql} LIMIT 2`,
                  params: predicate.params
                };
              }));
              for (const result of resolved) {
                if (result.values.length === 0) throw new Error(`Updated row in ${table} no longer exists`);
                if (result.values.length !== 1) {
                  throw new Error(`Primary-key identity for ${table} matched more than one row`);
                }
                rowIds.push(encodeByteFaithfulPrimaryKeyRecordId(
                  identity,
                  result.values[0],
                  textEncoding,
                  `Cannot resolve updated identity in ${table}`
                ));
              }
            }
          } else {
            for (const group of insertGroups) {
              // changes() and last_insert_rowid() describe the INSERT just before them.
              const results = await queryNativeBatch(group.flatMap(insert => [
                { sql: insert.sql, params: insert.params },
                { sql: 'SELECT changes(), CAST(last_insert_rowid() AS TEXT)', params: [] }
              ]), 2);
              for (let index = 1; index < results.length; index += 2) {
                const metadata = results[index];
                if (metadata.values?.length !== 1 || Number(metadata.values[0][0]) !== 1) {
                  throw new Error(`Insert into ${table} did not create exactly one row`);
                }
                rowIds.push(validateRowId(metadata.values[0][1] as RecordId));
              }
            }
          }

          const predicates = rowIds.map(rowId => buildRecordIdentityPredicate(rowId, identity));
          const valueColumns = deleteSnapshotValueColumns(insertableColumns, identity.kind === 'rowid');
          const sizes: Array<{ rowCount: number; valueBytes: number }> = [];
          const sizeQueries = predicates.map(predicate => (
            buildDeleteSnapshotSizeQuery(table, valueColumns, predicate)
          ));
          for (const group of groupConsecutive(sizeQueries, approximateQueryBytes)) {
            const results = await queryNativeBatch(group);
            for (const result of results) sizes.push(parseDeleteSnapshotSizeRow(result.values?.[0]));
          }
          if (identity.kind === 'rowid' && sizes.some(size => size.rowCount !== 1)) {
            // The size COUNT(*) uses the addressable check's predicate.
            throw new Error(
              `Insert into ${table} did not leave one addressable row; the insert was rolled back`
            );
          }

          // Snapshot reads follow the single-row budget order exactly: each row
          // is checked against the budget left after every earlier snapshot.
          // A group's first row is checked before the group is read, and a row
          // whose projection exceeds the group bound is read alone, so no read
          // materializes more than one bound beyond what the budget admitted.
          const projections = insertableColumns.map(buildStoredCellStateProjection).join(', ');
          const columnChunks = chunkRowHistoryColumns(insertableColumns);
          let remainingSnapshotBytes = maxUndoSnapshotBytes;
          const checkBudget = (index: number): void => {
            if (remainingSnapshotBytes === undefined) return;
            assertDeleteSnapshotFitsUndoBudget({
              table,
              insertableColumns,
              includeSyntheticRowId: identity.kind === 'rowid',
              rowIds: [rowIds[index]],
              rowCount: sizes[index].rowCount,
              valueBytes: sizes[index].valueBytes,
              maxSnapshotBytes: remainingSnapshotBytes,
              operation: 'Insert'
            });
          };
          const snapshots: DeletedRow[] = [];
          const storageClassLists = new SharedStorageClassLists();
          const reads = predicates.map(predicate => ({
            sql: `SELECT ${projections} FROM ${escapedTable} WHERE ${predicate.sql} LIMIT 2`,
            params: predicate.params
          }));
          const indices = rowIds.map((_, index) => index);
          // Result column names repeat the projection text, so SQL bytes count too.
          const readGroups = groupConsecutive(indices, index => projectDeleteSnapshotBytes({
            insertableColumns,
            rowIds: [rowIds[index]],
            rowCount: sizes[index].rowCount,
            valueBytes: sizes[index].valueBytes
          }) + approximateQueryBytes(reads[index]));
          for (const group of readGroups) {
            checkBudget(group[0]);
            const results: NativeQueryResult[] = columnChunks.length === 1
              ? await queryNativeBatch(group.map(index => reads[index]))
              : (await readNativeWideRowHistoryRows(table, '', columnChunks, group.map(index => predicates[index])))
                .map(row => ({ columns: [], values: row ? [row] : [] }));
            group.forEach((index, position) => {
              if (position > 0) checkBudget(index);
              const snapshot = parseNativeRowHistorySnapshot(
                table,
                rowIds[index],
                insertableColumns,
                results[position],
                textEncoding
              );
              // Charged as the import's entry counts it: one list per distinct list.
              const snapshotBytes = storageClassLists.charge(snapshot);
              if (remainingSnapshotBytes !== undefined) {
                remainingSnapshotBytes -= snapshotBytes;
                if (remainingSnapshotBytes < 0) throw undoSnapshotBudgetError('Insert', maxUndoSnapshotBytes!);
              }
              snapshots.push(snapshot);
              admitted++;
            });
          }
          await releaseNativeSavepoint(savepointName);
          return snapshots;
        } catch (error) {
          await safeRollbackSavepoint(savepointName, 'insertNativeRowsWithHistory', error);
          // The rows before the refused one fit; an import reports how many.
          if (maxUndoSnapshotBytes !== undefined && isUndoSnapshotBudgetError(error, 'Insert')) {
            throw undoSnapshotBudgetError('Insert', maxUndoSnapshotBytes, admitted);
          }
          throw error;
        }
      };

      const deleteNativeRowHistorySnapshots = async (
        table: string,
        snapshots: readonly DeletedRow[]
      ): Promise<void> => {
        if (snapshots.length === 0) throw new LegacyRowHistoryError();
        const states = snapshots.map(rowHistoryStates);
        const identity = await resolveNativeTableIdentity(table);
        const savepointName = createSavepointName('sp_history_delete_rows');
        await beginNativeSavepoint(savepointName);
        try {
          // Keys between the rows of one history step are checked when its transaction
          // ends. SQLite turns the setting off then; do not turn it off before, which
          // drops the violations counted so far.
          await worker.call('run', ['PRAGMA defer_foreign_keys = ON', []]);
          const actions = await assertNativeMutationHasNoUntrackedPrograms('DELETE', table);
          // Rows whose snapshot holds a REAL zero are read before any delete:
          // the check above refuses triggers, and a foreign-key action that
          // changes another row refuses the whole delete below, so no delete
          // that is kept changes another row.
          const zeroReads = snapshots.flatMap((snapshot, index) => {
            const check = buildRealZeroCheck(states[index]);
            if (!check) return [];
            const rowIdentity = buildRecordIdentityPredicate(snapshot.rowId, identity);
            return [{
              check,
              query: {
                sql: `SELECT ${check.projection} FROM ${escapeMainIdentifier(table)} WHERE ${rowIdentity.sql} LIMIT 2`,
                params: rowIdentity.params
              }
            }];
          });
          for (const group of groupConsecutive(zeroReads, read => approximateQueryBytes(read.query))) {
            const results = await queryNativeBatch(group.map(read => read.query));
            group.forEach((read, index) => {
              const values = results[index].values;
              if (!realZerosMatch(read.check, values?.length === 1 ? values[0] : undefined)) {
                throw new RowHistoryConflictError(table);
              }
            });
          }
          const deletes = snapshots.map((snapshot, index) => {
            const rowIdentity = buildRecordIdentityPredicate(snapshot.rowId, identity);
            const rowState = buildRowHistoryPredicate(snapshot, undefined, states[index]);
            return {
              sql: `DELETE FROM ${escapeMainIdentifier(table)} WHERE ` +
                `(${rowIdentity.sql}) AND (${rowState.sql})`,
              params: [...rowIdentity.params, ...rowState.params]
            };
          });
          // Deletes keep their order (undo removes imported children first).
          // SQLite refuses RETURNING on a DELETE from a virtual table, so
          // changes() checks each row.
          const changesBefore = actions ? await readNativeTotalChanges() : 0;
          for (const group of groupConsecutive(deletes, approximateQueryBytes)) {
            const results = await queryNativeBatch(group.flatMap(item => [
              item,
              { sql: 'SELECT changes()', params: [] }
            ]), 2);
            for (let index = 1; index < results.length; index += 2) {
              if (Number(results[index].values?.[0]?.[0]) !== 1) throw new RowHistoryConflictError(table);
            }
          }
          // Each DELETE above removed exactly its own row.
          if (actions) {
            assertDeleteChangedOnlyItsRows(
              table, changesBefore, await readNativeTotalChanges(), snapshots.length, snapshots.length
            );
          }
          await releaseNativeSavepoint(savepointName);
        } catch (error) {
          await safeRollbackSavepoint(savepointName, 'deleteNativeRowHistorySnapshots', error);
          throw error;
        }
      };

      const restoreNativeRowHistorySnapshots = async (
        table: string,
        snapshots: readonly DeletedRow[]
      ): Promise<void> => {
        if (snapshots.length === 0) throw new LegacyRowHistoryError();
        const identity = await resolveNativeTableIdentity(table);
        const prepared = snapshots.map(snapshot => {
          const states = rowHistoryStates(snapshot);
          return { snapshot, states, writes: buildRowHistoryWrites(snapshot, undefined, states) };
        });
        const savepointName = createSavepointName('sp_history_restore_rows');
        await beginNativeSavepoint(savepointName);
        try {
          // Keys between the rows of one history step are checked when its transaction
          // ends. SQLite turns the setting off then; do not turn it off before, which
          // drops the violations counted so far.
          await worker.call('run', ['PRAGMA defer_foreign_keys = ON', []]);
          const probedShapes = new Set<string>();
          for (const entry of prepared) {
            const columns = entry.states.map(state => state.column);
            const shape = JSON.stringify(columns);
            if (probedShapes.has(shape)) continue;
            probedShapes.add(shape);
            await assertNativeMutationHasNoUntrackedPrograms('INSERT', table, columns);
          }
          const existenceChecks = buildRecordIdentityPredicateChunks(
            prepared.map(entry => entry.snapshot.rowId),
            identity
          ).map(chunk => ({
            sql: `SELECT 1 FROM ${escapeMainIdentifier(table)} WHERE ${chunk.sql} LIMIT 1`,
            params: chunk.params
          }));
          for (const group of groupConsecutive(existenceChecks, approximateQueryBytes)) {
            const results = await queryNativeBatch(group);
            if (results.some(result => result.values.length !== 0)) throw new RowHistoryConflictError(table);
          }

          // Each unit's checks run in SQL order right after its INSERT; results
          // are inspected after the group, and any failure rolls back all rows.
          const restores = prepared.map(entry => {
            const columns = entry.writes.map(item => item.column);
            const values = entry.writes.map(item => item.write.sql);
            const params = entry.writes.flatMap(item => item.write.params);
            if (
              identity.kind === 'rowid'
              && !columns.some(column => column.toLowerCase() === 'rowid')
            ) {
              columns.unshift('rowid');
              values.unshift('?');
              params.unshift(entry.snapshot.rowId);
            }
            const rowIdentity = buildRecordIdentityPredicate(entry.snapshot.rowId, identity);
            const rowState = buildRowHistoryPredicate(entry.snapshot, undefined, entry.states);
            return {
              // RETURNING reports the inserted row, as changes() did; SQLite
              // allows it on an INSERT into a virtual table.
              insert: {
                sql: `INSERT OR ABORT INTO ${escapeMainIdentifier(table)} ` +
                  `(${columns.map(escapeIdentifier).join(', ')}) VALUES (${values.join(', ')}) RETURNING 1`,
                params
              },
              verify: {
                sql: `SELECT 1 FROM ${escapeMainIdentifier(table)} WHERE ` +
                  `(${rowIdentity.sql}) AND (${rowState.sql}) LIMIT 2`,
                params: [...rowIdentity.params, ...rowState.params]
              }
            };
          });
          const restoreBytes = (item: typeof restores[number]): number => (
            approximateQueryBytes(item.insert) + approximateQueryBytes(item.verify)
          );
          for (const group of groupConsecutive(restores, restoreBytes)) {
            const results = await queryNativeBatch(group.flatMap(item => [item.insert, item.verify]), 2);
            for (let index = 0; index < results.length; index += 2) {
              if (results[index].values.length !== 1) throw new RowHistoryConflictError(table);
              if (results[index + 1].values.length !== 1) throw new RowHistoryConflictError(table);
            }
          }
          await releaseNativeSavepoint(savepointName);
        } catch (error) {
          await safeRollbackSavepoint(savepointName, 'restoreNativeRowHistorySnapshots', error);
          throw error;
        }
      };

      const rawOperations: DatabaseOperations = {
        engineKind: Promise.resolve('native'),

        executeReadQuery: async (sql, params = [], explain = false, signal) => {
          signal?.throwIfAborted();
          const prepared = prepareReadQuery(sql, params);
          if (params.length !== prepared.parameterCount) throw new Error(`Expected ${prepared.parameterCount} positional parameters.`);
          if (explain) {
            const request = queryPlanRequest(prepared.sourceSql, prepared.params);
            const value = await worker.call<CellValue>('workspaceQueryPlan', [request.sql, request.params, queryPlanLibrary, queryTimeout],
              queryTimeout + BOUNDED_QUERY_TRANSPORT_MARGIN_MS, signal);
            signal?.throwIfAborted();
            return decodeQueryPlan(value);
          }
          const boundary = `/*sqlite_explorer_boundary_${crypto.randomUUID().replace(/-/g, '')}*/`;
          const savepointName = createSavepointName('sp_workspace_read');
          await beginNativeSavepoint(savepointName);
          try {
            // The console may run before any table page loads the helpers.
            const { cellHelpers } = await prepareNativeCellHelpers();
            signal?.throwIfAborted();
            // Metadata and execution use the primary handle under one read
            // snapshot, so external DDL cannot relabel a different row layout.
            const headers = await worker.call<string[]>('describeReadQuery', [prepared.sql, prepared.metadataSql, boundary, SQL_MAX_COLUMNS, queryTimeout], queryTimeout + BOUNDED_QUERY_TRANSPORT_MARGIN_MS, signal);
            signal?.throwIfAborted();
            const transport = buildReadTransport(prepared.sql, headers.length, cellHelpers);
            const result = await worker.call<NativeQueryResult>('workspaceQuery', [transport.sql, boundary, prepared.params, transport.transportColumns, queryTimeout], queryTimeout + BOUNDED_QUERY_TRANSPORT_MARGIN_MS, signal);
            signal?.throwIfAborted();
            const decoded = decodeReadTransport(headers, result.values, transport);
            await releaseNativeSavepoint(savepointName);
            return decoded;
          } catch (error) {
            await safeRollbackSavepoint(savepointName, 'executeReadQuery snapshot', error);
            throw error;
          }
        },

        executeQuery: async (
          sql: string,
          params?: CellValue[],
          signal?: AbortSignal
        ): Promise<QueryResultSet[]> => {
          let result: NativeQueryResult;
          if (isGeneratedExportSpoolStatement(sql)) {
            const boundary = `/*sqlite_explorer_boundary_${crypto.randomUUID().replace(/-/g, '')}*/`;
            const run = (until?: AbortSignal): Promise<NativeQueryResult> => worker.call<NativeQueryResult>(
              'queryExportSpool',
              [`${sql}\n${boundary}`, sql, boundary, params, queryTimeout],
              queryTimeout + BOUNDED_QUERY_TRANSPORT_MARGIN_MS,
              until
            );
            result = /^CREATE /i.test(sql)
              ? await leavingFreeSpace(nativeTemporaryFolder(worker.environment), signal, run)
              : await run(signal);
          } else {
            signal?.throwIfAborted();
            // Only a SELECT counts as a read. Callers also send savepoint
            // control, whose RELEASE can commit an import run in a read
            // snapshot, and the save's WAL checkpoint: those keep the fixed limit.
            result = isReadStatement(sql)
              ? await callRead<NativeQueryResult>('query', [sql, params])
              : await worker.call<NativeQueryResult>('query', [sql, params]);
            signal?.throwIfAborted();
          }

          // Return in QueryResultSet format with multiple property names for compatibility:
          // - headers/rows: new naming convention from src/core/types.ts
          // - columns/values: sql.js compatible aliases
          // - columnNames/records: used by webview (core/ui/viewer.html) for schema queries
          const resultSets = result.resultSets ?? [result];
          return resultSets.map(resultSet => ({
            headers: resultSet.columns,
            rows: resultSet.values,
            columns: resultSet.columns,
            values: resultSet.values,
            columnNames: resultSet.columns,
            records: resultSet.values
          }));
        },

        getCellMetadata: async (target: CellReadTarget): Promise<CellMetadata> => {
          validateCellReadTarget(target);
          return readNativeCellMetadata(target.table, target.rowId, target.column);
        },

        openCellReadSession: async (target: CellReadTarget): Promise<CellReadSession> => {
          validateCellReadTarget(target);
          const identity = await resolveNativeTableIdentity(target.table);
          return worker.call<CellReadSession>(
            'openCellReadSession',
            [
              target.table,
              target.column,
              buildNativeCellLocator(target.rowId, identity),
              queryTimeout
            ],
            queryTimeout + BOUNDED_QUERY_TRANSPORT_MARGIN_MS
          );
        },

        readCellChunk: async (
          sessionId: string,
          byteOffset: number,
          maxBytes: number
        ): Promise<CellReadChunk> => {
          validateCellReadWindow(byteOffset, maxBytes);
          return worker.call<CellReadChunk>(
            'readCellChunk',
            [sessionId, byteOffset, maxBytes, queryTimeout],
            queryTimeout + BOUNDED_QUERY_TRANSPORT_MARGIN_MS
          );
        },

        closeCellReadSession: async (sessionId: string): Promise<void> => {
          await worker.call(
            'closeCellReadSession',
            [sessionId, queryTimeout],
            queryTimeout + BOUNDED_QUERY_TRANSPORT_MARGIN_MS
          );
        },

        serializeDatabase: async (signal?: AbortSignal): Promise<Uint8Array> => {
          return exportNativeDatabase(signal);
        },

        applyModifications: async () => {
          throw new Error(
            'applyModifications is not supported on the native backend; ' +
            'history replay uses redoModification'
          );
        },

        /**
         * Undo a modification by executing the inverse SQL.
         */
        undoModification: async (mod: ModificationEntry) => {
          const { modificationType, targetTable, targetRowId, newTargetRowId, targetColumn, priorValue, newValue, operation, affectedCells, deletedRows, columnDef, deletedColumns, columnDropSnapshot } = mod;
          if (modificationType === 'pragma_update') {
            throw new Error('Persistent PRAGMA changes are forward-only history barriers');
          }
          if (!targetTable) {
            throw new Error(`Cannot undo ${modificationType}: missing target table`);
          }

          switch (modificationType) {
            case 'cell_update': {
              await replayNativeCellHistory(targetTable, mod, 'undo');
              break;
            }

            case 'row_insert':
              if (mod.insertedRows?.length) {
                // Reverse insertion order so imported foreign-key children go first.
                await deleteNativeRowHistorySnapshots(targetTable, [...mod.insertedRows].reverse());
                break;
              }
              if (!mod.insertedRow || targetRowId === undefined) {
                throw new LegacyRowHistoryError();
              }
              if (
                typeof mod.insertedRow.rowId !== typeof targetRowId ||
                String(mod.insertedRow.rowId) !== String(targetRowId)
              ) throw new LegacyRowHistoryError();
              await deleteNativeRowHistorySnapshots(targetTable, [mod.insertedRow]);
              break;

            case 'row_delete':
              if (deletedRows && deletedRows.length > 0) {
                await restoreNativeRowHistorySnapshots(targetTable, deletedRows);
              } else {
                throw new Error('Cannot undo row_delete: missing deleted row data');
              }
              break;

            case 'column_add':
              if (targetColumn) {
                await rawOperations.deleteColumns(
                  targetTable,
                  [targetColumn],
                  undefined,
                  mod.columnAddSnapshot
                );
              } else {
                throw new Error('Cannot undo column_add: missing column name');
              }
              break;

            case 'column_drop':
              if (deletedColumns && deletedColumns.length > 0) {
                if (columnDropSnapshot) {
                  await undoNativeColumnDrop(targetTable, deletedColumns, columnDropSnapshot);
                } else {
                  await undoLegacyNativeColumnDrop(targetTable, deletedColumns);
                }
              } else {
                throw new Error('Cannot undo column_drop: missing deleted column data');
              }
              break;

            case 'table_create':
              if (!mod.tableCreateSnapshot) {
                throw new Error(
                  `Cannot undo table creation on ${targetTable}: history lacks the required schema snapshot`
                );
              }
              {
              const savepointName = createSavepointName('sp_undo_table_create');
              await beginNativeSavepoint(savepointName);
              try {
                const dependenciesBefore = await captureNativeViewDependencySnapshot();
                const current = await readNativeColumnDropTableState(targetTable);
                  assertTableSchemaStateCurrent(
                    targetTable,
                    mod.tableCreateSnapshot,
                    current,
                    'undo table creation',
                    'after the table was created'
                  );
                const rows = await worker.call<NativeQueryResult>('query', [
                  `SELECT 1 FROM ${escapeMainIdentifier(targetTable)} LIMIT 1`
                ]);
                  if ((rows.values?.length ?? 0) !== 0) {
                    throw new Error(
                      `Cannot undo table creation on ${targetTable}: the table contains data`
                    );
                  }
                await worker.call('run', [
                  `DROP TABLE ${escapeMainIdentifier(targetTable)}`
                ]);
                assertNoNewBrokenSchemaDependencies(
                  dependenciesBefore,
                  await captureNativeViewDependencySnapshot()
                );
                await releaseNativeSavepoint(savepointName);
                } catch (error) {
                  await safeRollbackSavepoint(savepointName, 'undoTableCreate', error);
                  throw error;
                }
              }
              break;

            case 'view_create':
                if (mod.viewDefAfter) {
                  await applyNativeViewHistoryState(targetTable, mod.viewDefAfter, null);
                } else {
                  throw new Error('Cannot undo view_create: missing view definition');
                }
                break;

            case 'view_edit':
                if (mod.viewDefBefore && mod.viewDefAfter) {
                  await applyNativeViewHistoryState(
                    targetTable,
                    mod.viewDefAfter,
                    mod.viewDefBefore
                  );
                } else {
                  throw new Error('Cannot undo view_edit: missing view definition');
                }
                break;

            case 'view_drop':
                if (mod.viewDefBefore) {
                  await applyNativeViewHistoryState(targetTable, null, mod.viewDefBefore);
                } else {
                  throw new Error('Cannot undo view_drop: missing view definition');
                }
                break;

            default:
              throw new Error(`Cannot undo unsupported modification type: ${String(modificationType)}`);
          }
        },

        /**
         * Redo a modification by re-executing the original change.
         */
        redoModification: async (mod: ModificationEntry) => {
          const { modificationType, targetTable, targetColumn, newValue, operation, affectedCells, tableDef, columnDef, deletedColumns, droppedIndexes } = mod;
          if (modificationType === 'pragma_update') {
            throw new Error('Persistent PRAGMA changes are forward-only history barriers');
          }
          if (!targetTable) {
            throw new Error(`Cannot redo ${modificationType}: missing target table`);
          }

          switch (modificationType) {
            case 'cell_update':
              await replayNativeCellHistory(targetTable, mod, 'redo');
              break;

            case 'row_insert':
              if (mod.insertedRows?.length) {
                await restoreNativeRowHistorySnapshots(targetTable, mod.insertedRows);
                break;
              }
              if (!mod.insertedRow) throw new LegacyRowHistoryError();
              await restoreNativeRowHistorySnapshots(targetTable, [mod.insertedRow]);
              break;

            case 'row_delete':
              if (!mod.deletedRows || mod.deletedRows.length === 0) {
                throw new LegacyRowHistoryError();
              }
              await deleteNativeRowHistorySnapshots(targetTable, mod.deletedRows);
              break;

            case 'column_add':
              if (targetColumn && columnDef) {
                if (!mod.columnAddBeforeSnapshot) {
                  throw new Error('Cannot redo column addition: pre-add schema snapshot is unavailable');
                }
                await rawOperations.addColumn(
                  targetTable,
                  targetColumn,
                  columnDef.type,
                  columnDef.defaultValue,
                  mod.columnAddBeforeSnapshot
                );
              } else {
                throw new Error('Cannot redo column_add: missing column definition');
              }
              break;

            case 'column_drop':
              if (deletedColumns) {
                await rawOperations.deleteColumns(
                  targetTable,
                  deletedColumns.map(c => c.name),
                  droppedIndexes ?? undefined,
                  mod.columnDropSnapshot?.before
                );
              } else {
                throw new Error('Cannot redo column_drop: missing deleted column data');
              }
              break;

            case 'table_create':
              if (tableDef && tableDef.columns) {
                await rawOperations.createTable(targetTable, tableDef.columns, tableDef.options);
              } else {
                throw new Error('Cannot redo table_create: missing table definition');
              }
              break;

            case 'view_create':
              if (mod.viewDefAfter) {
                await applyNativeViewHistoryState(targetTable, null, mod.viewDefAfter);
              } else {
                throw new Error('Cannot redo view_create: missing view definition');
              }
              break;

            case 'view_edit':
              if (mod.viewDefBefore && mod.viewDefAfter) {
                await applyNativeViewHistoryState(
                  targetTable,
                  mod.viewDefBefore,
                  mod.viewDefAfter
                );
              } else {
                throw new Error('Cannot redo view_edit: missing view definition');
              }
              break;

            case 'view_drop':
              if (mod.viewDefBefore) {
                await applyNativeViewHistoryState(targetTable, mod.viewDefBefore, null);
              } else {
                throw new Error('Cannot redo view_drop: missing view definition');
              }
              break;

            default:
              throw new Error(`Cannot redo unsupported modification type: ${String(modificationType)}`);
          }
        },

        flushChanges: async () => {},
        discardModifications: async (mods: ModificationEntry[]) => {
          await rawOperations.revertModifications!(mods, []);
        },

        revertModifications: async (
          discard: ModificationEntry[],
          restore: ModificationEntry[],
          signal?: AbortSignal
        ) => {
          signal?.throwIfAborted();
          const needsColumnRestorePragmas = discard.some(
            modification => modification.modificationType === 'column_drop'
          );
          const readBooleanPragma = async (
            pragma: 'foreign_keys' | 'legacy_alter_table'
          ): Promise<number> => {
            const result = await worker.call<NativeQueryResult>('query', [`PRAGMA ${pragma}`]);
            const value = Number(result.values?.[0]?.[0]);
            if (value !== 0 && value !== 1) {
              throw new Error(`SQLite returned an invalid ${pragma} value`);
            }
            return value;
          };
          const setBooleanPragma = async (
            pragma: 'foreign_keys' | 'legacy_alter_table',
            value: number
          ): Promise<void> => {
            await worker.call('run', [`PRAGMA ${pragma} = ${value ? 'ON' : 'OFF'}`]);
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
          const savepointName = createSavepointName('sp_revert_checkpoint');
          let savepointStarted = false;
          try {
            pragmasPrepared = true;
            if (needsColumnRestorePragmas) {
              if (foreignKeysBefore !== 0) await setBooleanPragma('foreign_keys', 0);
              if (legacyAlterBefore !== 1) await setBooleanPragma('legacy_alter_table', 1);
            }
            await beginNativeSavepoint(savepointName);
            savepointStarted = true;
            for (let index = discard.length - 1; index >= 0; index--) {
              signal?.throwIfAborted();
              await rawOperations.undoModification(discard[index]);
            }
            for (const modification of restore) {
              signal?.throwIfAborted();
              await rawOperations.redoModification(modification);
            }
            signal?.throwIfAborted();
            await releaseNativeSavepoint(savepointName);
            savepointStarted = false;
          } catch (error) {
            operationError = error;
            if (savepointStarted) {
              await safeRollbackSavepoint(savepointName, 'revertModifications', error);
            }
          }

          let pragmaRestoreError: unknown;
          if (pragmasPrepared && needsColumnRestorePragmas) {
            try {
              if (legacyAlterBefore !== 1) {
                await setBooleanPragma('legacy_alter_table', legacyAlterBefore);
              }
              if (foreignKeysBefore !== 0) {
                await setBooleanPragma('foreign_keys', foreignKeysBefore);
              }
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
            outputChannel?.appendLine(
              `[NativeWorker] History replay committed, but connection PRAGMAs could not be restored: ${String(pragmaRestoreError)}`
            );
          }
        },

        /**
         * Update a single cell value.
         */
        updateCell: async (
          table: string,
          rowId: RecordId,
          column: string,
          value: CellValue,
          patch?: string,
          maxEditValueBytes?: number,
          historyReplayToken?: typeof HISTORY_REPLAY_EDIT_TOKEN
        ) => {
          const isHistoryReplay = historyReplayToken === HISTORY_REPLAY_EDIT_TOKEN;
          const enforcePriorPolicy = !isHistoryReplay && maxEditValueBytes !== undefined;
          const editLimitBytes = isHistoryReplay
            ? 0
            : assertCellValuesWithinEditLimit([value], maxEditValueBytes);
          assertMutableRecordId(rowId);
          if (isPrimaryKeyRecordId(rowId)) {
            const identity = await resolveNativeTableIdentity(table);
            if (identity.kind !== 'primaryKey') {
              throw new Error(`Primary-key identity cannot target rowid table ${table}`);
            }
            const result = await updateNativePrimaryKeyCellBatch(table, identity, [{
              rowId,
              column,
              value: patch ?? value,
              operation: patch === undefined ? 'set' : 'json_patch'
            }], maxEditValueBytes, undefined, historyReplayToken);
            return result[0]?.newRowId ?? rowId;
          }

          // Validate rowId is a number
          const rowIdNum = validateRowId(rowId);
          await assertNativeRowIdAuthority(table);
          const savepointName = createSavepointName('sp_update_rowid_cell');
          await beginNativeSavepoint(savepointName);

          try {
            const rowIdAliasColumn = await readNativeRowIdAliasColumn(table);
            const { setsChildKeys } = await assertNativeUpdateHasNoTargetTableTriggerWrites(table, [column]);
            const changesBefore = setsChildKeys ? await readNativeTotalChanges() : 0;
            let sql: string;
            let params: CellValue[];

            if (patch) {
              // COALESCE handles NULL columns: json_patch(NULL, x) returns NULL,
              // but expected behavior is to treat NULL as empty object (matching WASM path)
              const escapedColumn = escapeIdentifier(column);
              sql =
                `UPDATE OR ABORT ${escapeMainIdentifier(table)} SET ${escapedColumn} = ` +
                `json_patch(COALESCE(${escapedColumn}, '{}'), ?) WHERE rowid = ?` +
                (enforcePriorPolicy
                  ? ` AND NOT (typeof(${escapedColumn}) IN ('text', 'blob') ` +
                    `AND length(CAST(${escapedColumn} AS BLOB)) > ?)`
                  : '');
              params = enforcePriorPolicy
                ? [patch, rowIdNum, editLimitBytes]
                : [patch, rowIdNum];
            } else {
              const escapedColumn = escapeIdentifier(column);
              sql =
                `UPDATE OR ABORT ${escapeMainIdentifier(table)} SET ${escapedColumn} = ? WHERE rowid = ?` +
                (enforcePriorPolicy
                  ? ` AND NOT (typeof(${escapedColumn}) IN ('text', 'blob') ` +
                    `AND length(CAST(${escapedColumn} AS BLOB)) > ?)`
                  : '');
              params = enforcePriorPolicy
                ? [value, rowIdNum, editLimitBytes]
                : [value, rowIdNum];
            }

            const result = await worker.call<{ changes: number }>('run', [sql, params]);
            const changes = result?.changes;
            if (changes !== 1) {
              if (enforcePriorPolicy) {
                await assertNativeCellPriorWithinEditLimit(
                  table,
                  rowIdNum,
                  column,
                  editLimitBytes,
                  { kind: 'rowid' }
                );
              }
              if (typeof changes === 'number' && changes > 1) {
                throw new Error(`Cell ${table}.${column} matched more than one row`);
              }
              throw new Error(`Cannot update ${table}.${column}: row ${rowId} no longer exists`);
            }
            const newRowId = await readNativeUpdatedRowId(
              table,
              rowIdAliasColumn,
              rowIdNum,
              column,
              patch ?? value
            );
            if (setsChildKeys) {
              assertUpdateChangedOnlyItsRows(table, changesBefore, await readNativeTotalChanges(), changes, 1);
            }
            await releaseNativeSavepoint(savepointName);
            return newRowId;
          } catch (error) {
            await safeRollbackSavepoint(savepointName, 'updateCell', error);
            throw error;
          }
        },

        replaceOversizedCell: async (
          table: string,
          rowId: RecordId,
          column: string,
          value: CellValue,
          expected: OversizedCellMetadata,
          maxEditValueBytes?: number
        ) => {
          const editLimitBytes = assertCellValuesWithinEditLimit(
            [value],
            maxEditValueBytes
          );
          assertOversizedCellReplacementExpectation(expected, editLimitBytes);
          assertMutableRecordId(rowId);
          const identity = await resolveNativeTableIdentity(table);
          const predicate = buildRecordIdentityPredicate(rowId, identity);
          const locator = buildNativeCellLocator(rowId, identity);

          const updateAndResolveIdentity = async (): Promise<RecordId> => {
            const result = await worker.call<{ changes: number }>('replaceOversizedCell', [
              table,
              column,
              locator,
              value,
              expected,
              editLimitBytes
            ]);
            if (result?.changes !== 1) {
              throw new Error(OVERSIZED_CELL_REPLACEMENT_CONFLICT_MESSAGE);
            }
            if (identity.kind === 'rowid') {
              return readNativeUpdatedRowId(
                table,
                await readNativeRowIdAliasColumn(table),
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
            return readNativePrimaryKeyRecordId(
              table,
              identity,
              buildRecordIdentityPredicate(candidateId, identity, keyIndex >= 0 ? [column] : []),
              unresolvableTriggeredPrimaryKeyUpdateError(table)
            );
          };

          const savepointName = createSavepointName('sp_replace_oversized_cell');
          await beginNativeSavepoint(savepointName);
          try {
            const { setsChildKeys } = await assertNativeUpdateHasNoTargetTableTriggerWrites(
              table,
              [column],
              identity.kind === 'rowid'
            );
            const changesBefore = setsChildKeys ? await readNativeTotalChanges() : 0;
            const newRowId = await updateAndResolveIdentity();
            // Its one UPDATE changed exactly its own row.
            if (setsChildKeys) {
              assertUpdateChangedOnlyItsRows(table, changesBefore, await readNativeTotalChanges(), 1, 1);
            }
            await releaseNativeSavepoint(savepointName);
            return newRowId;
          } catch (error) {
            await safeRollbackSavepoint(savepointName, 'replaceOversizedCell', error);
            throw error;
          }
        },

        /**
         * Insert a new row.
         */
        insertRow: async (
          table: string,
          data: Record<string, CellValue>,
          maxEditValueBytes?: number,
          historyReplayToken?: typeof HISTORY_REPLAY_EDIT_TOKEN
        ) => {
          const result = await insertNativeRowInternal(
            table,
            data,
            maxEditValueBytes,
            historyReplayToken,
            false
          );
          return typeof result === 'object' ? result.rowId : result;
        },

        insertRowWithHistory: async (
          table: string,
          data: Record<string, CellValue>,
          maxEditValueBytes?: number,
          maxUndoSnapshotBytes?: number
        ): Promise<DeletedRow> => {
          const result = await insertNativeRowInternal(
            table,
            data,
            maxEditValueBytes,
            undefined,
            true,
            maxUndoSnapshotBytes
          );
          if (typeof result !== 'object') {
            throw new Error(`Insert into ${table} did not capture guarded row history`);
          }
          return result;
        },

        insertRowsWithHistory: (
          table: string,
          rows: Record<string, CellValue>[],
          maxEditValueBytes?: number,
          maxUndoSnapshotBytes?: number
        ): Promise<DeletedRow[]> => insertNativeRowsWithHistory(
          table,
          rows,
          maxEditValueBytes,
          maxUndoSnapshotBytes
        ),

        /**
         * Insert multiple rows in a batch.
         */
        insertRowBatch: async (
          table: string,
          rows: Record<string, CellValue>[],
          maxEditValueBytes?: number,
          historyReplayToken?: typeof HISTORY_REPLAY_EDIT_TOKEN
        ) => {
          if (rows.length === 0) return;
          if (historyReplayToken !== HISTORY_REPLAY_EDIT_TOKEN) {
            assertCellValuesWithinEditLimit(
              rows.flatMap(row => Object.values(row)),
              maxEditValueBytes
            );
          }

          const batchItems: { sql: string; params: CellValue[] }[] = [];
          const escapedTable = escapeMainIdentifier(table);

          for (const row of rows) {
            const columns = Object.keys(row);
            let sql: string;
            let params: CellValue[] = [];

            if (columns.length === 0) {
              sql = `INSERT OR ABORT INTO ${escapedTable} DEFAULT VALUES`;
            } else {
              const colNames = columns.map(escapeIdentifier).join(', ');
              const placeholders = columns.map(() => '?').join(', ');
              params = columns.map(col => row[col]);
              sql = `INSERT OR ABORT INTO ${escapedTable} (${colNames}) VALUES (${placeholders})`;
            }
            batchItems.push({ sql, params });
          }

          if (batchItems.length > 0) {
            const guardedShapes = new Set<string>();
            for (const row of rows) {
              const columns = Object.keys(row);
              const shape = columns.join('\0');
              if (guardedShapes.has(shape)) continue;
              guardedShapes.add(shape);
              await assertNativeMutationHasNoUntrackedPrograms('INSERT', table, columns);
            }
            await worker.call('execBatch', [batchItems]);
          }
        },

        /**
         * Delete rows by ID.
         */
        deleteRows: async (
          table: string,
          rowIds: RecordId[],
          maxUndoSnapshotBytes?: number
        ): Promise<DeletedRow[]> => {
          rowIds.forEach(assertMutableRecordId);
          if (rowIds.length === 0) return [];
          const identity = await resolveNativeTableIdentity(table);

          if (rowIds.some(isPrimaryKeyRecordId)) {
            if (!rowIds.every(isPrimaryKeyRecordId)) {
              throw new Error('Cannot mix rowid and primary-key row identities');
            }
            if (identity.kind !== 'primaryKey') {
              throw new Error(`Primary-key identity cannot target rowid table ${table}`);
            }
            const predicates = buildRecordIdentityPredicateChunks(rowIds, identity);
            const savepointName = createSavepointName('sp_delete_pk_rows');
            await beginNativeSavepoint(savepointName);
            try {
              const actions = await assertNativeMutationHasNoUntrackedPrograms('DELETE', table);
              const insertableColumns = await getNativeInsertableColumnNames(table);
              const sizes = maxUndoSnapshotBytes !== undefined
                ? await assertNativeDeleteSnapshotWithinBudget(
                  table,
                  insertableColumns,
                  predicates,
                  rowIds,
                  false,
                  maxUndoSnapshotBytes,
                  'Delete',
                  true
                )
                : await readNativeDeleteSnapshotSizes(table, insertableColumns, predicates, false);
              const textEncoding = await readNativeCellTextEncoding();
              const chargeSnapshot = deleteSnapshotCharger(maxUndoSnapshotBytes);
              const deletedRows: DeletedRow[] = [];
              const columnChunks = chunkRowHistoryColumns(insertableColumns);
              const currentRows: CellValue[][][] = [];
              if (columnChunks.length === 1) {
                currentRows.push(...await readNativeDeleteSnapshotRows(
                  table,
                  identity,
                  insertableColumns,
                  predicates,
                  sizes,
                  rowIds,
                  false
                ));
              } else {
                currentRows.push((await readNativeWideRowHistoryRows(table, '', columnChunks, rowIds.map(
                  rowId => buildRecordIdentityPredicate(rowId, identity)
                ))).filter(row => row !== undefined));
              }
              for (const rows of currentRows) {
                const primaryKeyIndices = identity.columns.map(column => {
                  const index = insertableColumns.indexOf(column.identifier);
                  if (index < 0) {
                    throw new Error(`Primary-key column missing from ${table}: ${column.identifier}`);
                  }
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
              const changesBefore = actions ? await readNativeTotalChanges() : 0;
              let deletedDirectly = 0;
              for (const predicate of predicates) {
                const sql = `DELETE FROM ${escapeMainIdentifier(table)} WHERE ${predicate.sql}`;
                if (!actions) {
                  await worker.call('run', [sql, predicate.params]);
                  continue;
                }
                const [, counted] = await queryNativeBatch([
                  { sql, params: predicate.params },
                  { sql: 'SELECT changes()', params: [] }
                ], 2);
                deletedDirectly += Number(counted.values?.[0]?.[0]);
              }
              if (actions) {
                assertDeleteChangedOnlyItsRows(
                  table, changesBefore, await readNativeTotalChanges(), deletedDirectly, deletedRows.length
                );
              }
              await releaseNativeSavepoint(savepointName);
              return deletedRows;
            } catch (error) {
              await safeRollbackSavepoint(savepointName, 'deleteNativePrimaryKeyRows', error);
              throw error;
            }
          }

          if (identity.kind !== 'rowid') {
            throw new Error(`Rowid identity cannot target WITHOUT ROWID table ${table}`);
          }

          // Snapshot rowid rows atomically and return the same replay payload
          // shape as primary-key deletion.
          const predicates = buildRecordIdentityPredicateChunks(rowIds, identity);
          const savepointName = createSavepointName('sp_delete_rowid_rows');
          await beginNativeSavepoint(savepointName);
          try {
            const actions = await assertNativeMutationHasNoUntrackedPrograms('DELETE', table);
            const insertableColumns = await getNativeInsertableColumnNames(table);
            const sizes = maxUndoSnapshotBytes !== undefined
              ? await assertNativeDeleteSnapshotWithinBudget(
                table,
                insertableColumns,
                predicates,
                rowIds,
                true,
                maxUndoSnapshotBytes,
                'Delete',
                true
              )
              : await readNativeDeleteSnapshotSizes(table, insertableColumns, predicates, true);
            const textEncoding = await readNativeCellTextEncoding();
            const chargeSnapshot = deleteSnapshotCharger(maxUndoSnapshotBytes);
            const deletedRows: DeletedRow[] = [];
            const columnChunks = chunkRowHistoryColumns(insertableColumns);
            const currentRows: CellValue[][][] = [];
            if (columnChunks.length === 1) {
              currentRows.push(...await readNativeDeleteSnapshotRows(
                table,
                identity,
                insertableColumns,
                predicates,
                sizes,
                rowIds,
                true
              ));
            } else {
              currentRows.push((await readNativeWideRowHistoryRows(table, 'CAST(rowid AS TEXT), ', columnChunks, rowIds.map(
                rowId => buildRecordIdentityPredicate(rowId, identity)
              ))).filter(row => row !== undefined));
            }
            for (const rows of currentRows) {
              deletedRows.push(...rows.map(row => {
                const deletedRowId = validateRowId(row[0] as RecordId | bigint);
                const states = insertableColumns.map((column, index) => parseStoredCellState(
                  row[index * 2 + 1],
                  row[index * 2 + 2],
                  `${table}.${column}`,
                  { textEncoding }
                ));
                const rowData: Record<string, CellValue> = Object.fromEntries(
                  insertableColumns.map((column, index) => [
                    column,
                    states[index].rawTextBytes ?? states[index].value
                  ])
                );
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
            if (deletedRows.length !== rowIds.length) {
              throw new Error(`Cannot delete from ${table}: one or more row identities no longer exist`);
            }
            const changesBefore = actions ? await readNativeTotalChanges() : 0;
            let deletedDirectly = 0;
            for (const predicate of predicates) {
              const sql = `DELETE FROM ${escapeMainIdentifier(table)} WHERE ${predicate.sql}`;
              if (!actions) {
                await worker.call('run', [sql, predicate.params]);
                continue;
              }
              const [, counted] = await queryNativeBatch([
                { sql, params: predicate.params },
                { sql: 'SELECT changes()', params: [] }
              ], 2);
              deletedDirectly += Number(counted.values?.[0]?.[0]);
            }
            if (actions) {
              assertDeleteChangedOnlyItsRows(
                table, changesBefore, await readNativeTotalChanges(), deletedDirectly, deletedRows.length
              );
            }
            await releaseNativeSavepoint(savepointName);
            return deletedRows;
          } catch (error) {
            await safeRollbackSavepoint(savepointName, 'deleteNativeRowidRows', error);
            throw error;
          }
        },

        /**
         * Find indexes that depend on specific columns.
         */
        findDependentIndexes: async (table: string, columns: string[]): Promise<string[]> => {
          const indexQuery = `
            SELECT name, sql FROM main.sqlite_master
            WHERE type = 'index'
              AND tbl_name = ?
              AND sql IS NOT NULL
          `;
          const indexResult = await worker.call<NativeQueryResult>('query', [indexQuery, [table]]);
          const indexes = (indexResult.values ?? []).map(row => ({
            name: row[0] as string,
            sql: row[1] as string
          }));
          if (indexes.length === 0 || columns.length === 0) return [];

          const tableInfo = await worker.call<NativeQueryResult>('query', [
            `PRAGMA main.table_xinfo(${escapeIdentifier(table)})`
          ]);
          const tableColumns = (tableInfo.values ?? []).map(row => row[1] as string);
          const targetColumns = resolveIndexDependencyColumns(tableColumns, columns);
          if (targetColumns.length === 0) return [];
          const suffix = crypto.randomUUID().replace(/-/g, '');
          const probeTable = `__sqlite_explorer_index_probe_${suffix}`;
          const probeIndex = `__sqlite_explorer_index_candidate_${suffix}`;
          const savepointName = createSavepointName('sp_index_dependencies');

          await beginNativeSavepoint(savepointName);
          try {
            await worker.call('run', [
              buildIndexDependencyProbeTableSql(probeTable, tableColumns)
            ]);
            const baselineSavepoint = createSavepointName('sp_index_baseline');
            await beginNativeSavepoint(baselineSavepoint);
            try {
              for (const column of targetColumns) {
                await worker.call('run', [
                  `ALTER TABLE temp.${escapeIdentifier(probeTable)} `
                  + `DROP COLUMN ${escapeIdentifier(column)}`
                ]);
              }
              await rollbackNativeSavepoint(baselineSavepoint);
            } catch (error) {
              await safeRollbackSavepoint(baselineSavepoint, 'findDependentIndexBaseline', error);
              throw new Error(
                'Cannot establish the index dependency probe baseline',
                { cause: error }
              );
            }

            const dependentIndexes: string[] = [];
            for (const index of indexes) {
              const candidateSavepoint = createSavepointName('sp_index_candidate');
              await beginNativeSavepoint(candidateSavepoint);
              try {
                await worker.call('run', [buildIndexDependencyProbeIndexSql(
                  probeTable,
                  probeIndex,
                  index.sql
                )]);
                let isDependent = false;
                for (const column of targetColumns) {
                  try {
                    await worker.call('run', [
                      `ALTER TABLE temp.${escapeIdentifier(probeTable)} `
                      + `DROP COLUMN ${escapeIdentifier(column)}`
                    ]);
                  } catch {
                    isDependent = true;
                    break;
                  }
                }
                await rollbackNativeSavepoint(candidateSavepoint);
                if (isDependent) dependentIndexes.push(index.name);
              } catch (error) {
                await safeRollbackSavepoint(candidateSavepoint, 'findDependentIndex', error);
                throw new Error(
                  `Cannot inspect dependency for index ${escapeIdentifier(index.name)}`,
                  { cause: error }
                );
              }
            }

            await rollbackNativeSavepoint(savepointName);
            return dependentIndexes;
          } catch (error) {
            await safeRollbackSavepoint(savepointName, 'findDependentIndexes', error);
            throw error;
          }
        },

        /**
         * Delete columns by name.
         * If dropDependentIndexes is provided, those indexes will be dropped first.
         */
        deleteColumns: async (
          table: string,
          columns: string[],
          dropDependentIndexes?: string[],
          expectedCurrentState?: ColumnDropTableState
        ): Promise<ColumnDropTableState> => {
          if (columns.length === 0) return readNativeColumnDropTableState(table);

          // A SAVEPOINT composes with replay's outer transaction. The post-drop
          // snapshot is read before RELEASE so capture failure rolls the DDL back.
          const savepointName = createSavepointName('sp_delete_columns');
          await beginNativeSavepoint(savepointName);
          try {
            if (expectedCurrentState) {
              const current = await readNativeColumnDropTableState(table);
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
                await worker.call('run', [sql]);
              }
            );
            const stateAfter = await readNativeColumnDropTableState(table);
            await releaseNativeSavepoint(savepointName);
            return stateAfter;
          } catch (error) {
            await safeRollbackSavepoint(savepointName, 'deleteColumns', error);
            throw error;
          }
        },

        /**
         * Create a new table.
         */
        createTable: async (
          table: string,
          columns: ColumnDefinition[],
          options?: import('./core/types').CreateTableOptions
        ): Promise<ColumnDropTableState> => {
          const sql = buildCreateTableSql(table, columns, options);
          const savepointName = createSavepointName('sp_create_table');
          await beginNativeSavepoint(savepointName);
          try {
            const dependenciesBefore = await captureNativeViewDependencySnapshot();
            await worker.call('run', [sql]);
            assertNoNewBrokenSchemaDependencies(
              dependenciesBefore,
              await captureNativeViewDependencySnapshot()
            );
            const stateAfter = await readNativeColumnDropTableState(table);
            await releaseNativeSavepoint(savepointName);
            return stateAfter;
          } catch (error) {
            await safeRollbackSavepoint(savepointName, 'createTable', error);
            throw error;
          }
        },

        getViewDefinition: getNativeViewDefinition,

        validateViewDefinition: async (
          view: string,
          selectSql: string,
          intent: ViewDefinitionIntent = 'edit'
        ) => {
          assertUsableSqlIdentifier(view, 'View name');
          if (readOnly) {
            throw new Error('View validation is unavailable because the database is read-only');
          }
          const body = normalizeViewSelectSql(selectSql);
          const { storedSql: existingSql, columnListSql } =
            await resolveExistingViewForIntent(view, intent);
          const savepointName = createSavepointName('sp_validate_view');
          await beginNativeSavepoint(savepointName);
          try {
            const dependenciesBefore = await captureNativeViewDependencySnapshot();
            if (typeof existingSql === 'string') {
              await worker.call('run', [`DROP VIEW ${escapeMainViewIdentifier(view)}`]);
            }
            await runNativeSingleStatement(buildCreateViewSql(view, body, columnListSql));
            await compileNativeView(view);
            assertNoNewBrokenSchemaDependencies(
              dependenciesBefore,
              await captureNativeViewDependencySnapshot()
            );
            await rollbackNativeSavepoint(savepointName);
          } catch (err) {
            await safeRollbackSavepoint(savepointName, 'validateViewDefinition', err);
            throw normalizeViewDefinitionError(err, view, body);
          }
        },

        previewViewDefinition: async (
          view: string,
          selectSql: string,
          limit: number = 50,
          intent: ViewDefinitionIntent = 'edit',
          signal?: AbortSignal
        ) => {
          assertUsableSqlIdentifier(view, 'View name');
          if (readOnly) {
            throw new Error('View preview is unavailable because the database is read-only');
          }
          const body = normalizeViewSelectSql(selectSql);
          const boundedLimit = Math.max(1, Math.min(100, Math.trunc(limit) || 50));
          const { storedSql: existingSql, columnListSql } =
            await resolveExistingViewForIntent(view, intent);
          // Native preview always needs DDL because the txiki row-object API
          // needs the disposable view's positional schema; consequently it is
          // explicitly refused read-only. WASM/demo can use a target-named CTE
          // only as their read-only fallback. Replace the real target name here
          // so even schema-qualified self-references cannot resolve the old view.
          const savepointName = createSavepointName('sp_preview_view');
          await beginNativeSavepoint(savepointName);
          let columns: string[];
          let result: NativeQueryResult;
          try {
            const dependenciesBefore = await captureNativeViewDependencySnapshot();
            if (typeof existingSql === 'string') {
              await worker.call('run', [`DROP VIEW ${escapeMainViewIdentifier(view)}`]);
            }
            await runNativeSingleStatement(
              buildCreateViewSql(view, body, columnListSql)
            );
            await compileNativeView(view);
            assertNoNewBrokenSchemaDependencies(
              dependenciesBefore,
              await captureNativeViewDependencySnapshot()
            );
            columns = await getNativeColumnNames(view, true);
            // Query the installed disposable main view while its savepoint is
            // still active. Executing the raw body here would resolve ordinary
            // source names through TEMP first and could preview semantics that
            // the validated persistent view will never have.
            result = await queryNativePreviewRows(
              `SELECT * FROM ${escapeMainViewIdentifier(view)}`,
              columns,
              boundedLimit,
              signal
            );
            await rollbackNativeSavepoint(savepointName);
          } catch (err) {
            await safeRollbackSavepoint(savepointName, 'previewViewDefinition', err);
            throw normalizeViewDefinitionError(err, view, body);
          }

          const { rows, exactIntegerTexts } = normalizeIntegerRowsForTransport(
            result.values,
            undefined,
            result.exactIntegerTexts
          );
          return {
            headers: columns,
            rows,
            columns,
            values: rows,
            columnNames: columns,
            records: rows,
            exactIntegerTexts
          };
        },

        createView: async (view: string, selectSql: string): Promise<ViewDefinition> => {
          assertUsableSqlIdentifier(view, 'View name');
          if (readOnly) {
            throw new Error('View creation is unavailable because the database is read-only');
          }
          const body = normalizeViewSelectSql(selectSql);
          const savepointName = createSavepointName('sp_create_view');
          await beginNativeSavepoint(savepointName);
          try {
            const dependenciesBefore = await captureNativeViewDependencySnapshot();
            await runNativeSingleStatement(buildCreateViewSql(view, body));
            await compileNativeView(view);
            assertNoNewBrokenSchemaDependencies(
              dependenciesBefore,
              await captureNativeViewDependencySnapshot()
            );
            const definition = await getNativeViewDefinition(view);
            await releaseNativeSavepoint(savepointName);
            return definition;
          } catch (err) {
            await safeRollbackSavepoint(savepointName, 'createView', err);
            throw err;
          }
        },

        editView: async (
          view: string,
          selectSql: string,
          preserveTriggers: boolean = true,
          expectedSql?: string,
          expectedTriggers?: readonly ViewTriggerDefinition[]
        ): Promise<ViewEditResult> => {
          if (readOnly) {
            throw new Error('View editing is unavailable because the database is read-only');
          }
          const body = normalizeViewSelectSql(selectSql);
          const savepointName = createSavepointName('sp_edit_view');
          await beginNativeSavepoint(savepointName);
          try {
            const before = await getNativeViewDefinition(view);
            assertViewTriggerSnapshotIsMutationSafe(before);
            assertViewDefinitionSnapshotCurrent(
              expectedSql,
              before.sql,
              expectedTriggers,
              before.triggers
            );
            const dependenciesBefore = await captureNativeViewDependencySnapshot();
            await worker.call('run', [`DROP VIEW ${escapeMainViewIdentifier(view)}`]);
            await runNativeSingleStatement(buildCreateViewSql(view, body, before.columnListSql, before.columns));
            await compileNativeView(view);
            if (preserveTriggers) {
              const columns = await getNativeColumnNames(view, true);
              assertViewTriggersCompatibleWithColumns(before.triggers, columns);
              for (const trigger of before.triggers) {
                await runNativeSingleStatement(buildCreateViewTriggerSql(trigger));
              }
            }
            const after = await getNativeViewDefinition(view);
            // Only the native transport accepts duplicate validated/executable
            // SQL payloads, so only this engine needs a post-edit comparison to
            // detect transport divergence before releasing the savepoint.
            if (after.selectSql !== body) {
              throw new Error(
                'Native SQLite stored a view definition different from the submitted SQL; the replacement was rolled back'
              );
            }
            assertNoNewBrokenSchemaDependencies(
              dependenciesBefore,
              await captureNativeViewDependencySnapshot()
            );
            await releaseNativeSavepoint(savepointName);
            return { before, after };
          } catch (err) {
            await safeRollbackSavepoint(savepointName, 'editView', err);
            throw err;
          }
        },

        dropView: async (
          view: string,
          expectedSql?: string,
          expectedTriggers?: readonly ViewTriggerDefinition[]
        ): Promise<ViewDefinition> => {
          if (readOnly) {
            throw new Error('View deletion is unavailable because the database is read-only');
          }
          const savepointName = createSavepointName('sp_drop_view');
          await beginNativeSavepoint(savepointName);
          try {
            const before = await getNativeViewDefinition(view, true);
            assertViewTriggerSnapshotIsMutationSafe(before);
            assertViewDefinitionSnapshotCurrent(
              expectedSql,
              before.sql,
              expectedTriggers,
              before.triggers
            );
            const dependenciesBefore = await captureNativeViewDependencySnapshot();
            await worker.call('run', [`DROP VIEW ${escapeMainViewIdentifier(view)}`]);
            assertNoNewBrokenSchemaDependencies(
              dependenciesBefore,
              await captureNativeViewDependencySnapshot()
            );
            await releaseNativeSavepoint(savepointName);
            return before;
          } catch (err) {
            await safeRollbackSavepoint(savepointName, 'dropView', err);
            throw err;
          }
        },

        /**
         * Fetch table data.
         */
        fetchTableData: async (table: string, options: TableQueryOptions) => {
          options = normalizeTablePageOptions(options);
          let columns = options.columns;
          if (!columns || (columns.length === 1 && columns[0] === '*')) {
            columns = await getNativeColumnNames(table);
          }
          let identity: TableIdentity | undefined;
          let primaryKeyContext: {
            identity: Extract<TableIdentity, { kind: 'primaryKey' }>;
            visibleColumns: string[];
          } | undefined;
          let effectiveOrderBy = options.orderBy;
          let identityOrderBy: string[] | undefined;
          if (columns[0]?.toLowerCase() === 'rowid') {
            const syntheticRowIdOrder = ordersBySyntheticRowId({ ...options, columns });
            identity = await findNativeTableIdentity(table);
            if (identity?.kind === 'primaryKey') {
              const visibleColumns = columns.slice(1);
              const hiddenPrimaryKeyColumns = identity.columns
                .map(column => column.identifier)
                .filter(column => !visibleColumns.includes(column));
              columns = [...visibleColumns, ...hiddenPrimaryKeyColumns];
              primaryKeyContext = { identity, visibleColumns };
              if (syntheticRowIdOrder) {
                effectiveOrderBy = undefined;
                identityOrderBy = identity.columns.map(column => column.identifier);
              }
            }
          }
          const hasRowIdShape = columns[0]?.toLowerCase() === 'rowid';
          const snapshotName = hasRowIdShape || columns.length >= SQLITE_MAX_RESULT_COLUMNS
            ? createSavepointName('sp_numeric_snapshot')
            : undefined;
          if (snapshotName) {
            // Unlike the private WASM databases, the native file can receive a
            // WAL commit from another process between RPCs. The first read
            // inside this savepoint fixes one SQLite snapshot for the rowid
            // authority, the page values, and any companion text alike.
            await beginNativeSavepoint(snapshotName);
          }

          try {
            let isRowIdTable = false;
            let rowIdTableType: unknown;
            if (hasRowIdShape) {
              // This authority read fixes the WAL snapshot before the main data
              // read, so both exact identities and any companion text describe
              // one committed database state. It is also the single authority
              // for rowid keyset eligibility: the seek plan (or the fallback
              // ORDER BY), the page execution, and the anchor minting below all
              // derive from this one in-savepoint answer, so an external WAL
              // commit between reads can never desynchronize them.
              const authority = await callRead<NativeQueryResult>('query', [
                ROWID_TABLE_AUTHORITY_SQL,
                [table, table]
              ]);
              isRowIdTable = authority.values.length > 0;
              rowIdTableType = authority.values[0]?.[0];
            }

            // Keyset eligibility: a declared WITHOUT ROWID key (needs no
            // authority — that path never opens this savepoint), or an
            // authority-confirmed unshadowed rowid. Key/tag derive from the
            // untransformed options so minting and validation agree.
            const keysetIdentity = identity?.kind === 'primaryKey'
              ? identity
              : (identity?.kind === 'rowid' && isRowIdTable ? identity : undefined);
            const keysetKey = computeKeysetKey(options, keysetIdentity);
            const keysetTag = keysetKey ? computeKeysetQueryTag(table, options) : undefined;
            const keysetPlan = keysetKey
              ? resolveKeysetPlan(table, options, keysetIdentity)
              : undefined;
            const queryOptions = {
              ...options,
              columns,
              orderBy: effectiveOrderBy,
              orderByColumns: identityOrderBy
            };
            const fallbackOrder = keysetFallbackOrder(keysetKey, keysetPlan);
            if (fallbackOrder) {
              // One total order for both paths: this OFFSET/fallback page
              // re-anchors the grid, so its row order must match what those
              // anchors will seek. keysetKey is gated on the in-savepoint
              // authority above, so a shadowed rowid table keeps the
              // pre-keyset SQL unchanged.
              queryOptions.orderBy = undefined;
              queryOptions.orderByColumns = fallbackOrder.orderByColumns;
              queryOptions.orderDir = fallbackOrder.orderDir;
            }
            const splitSyntheticRowId = identity?.kind === 'rowid'
              && hasRowIdShape
              && columns.length > SQLITE_MAX_RESULT_COLUMNS;
            const valueColumns = splitSyntheticRowId ? columns.slice(1) : columns;
            const valueQueryOptions = splitSyntheticRowId
              ? { ...queryOptions, columns: valueColumns }
              : queryOptions;
            const {
              textEncoding: databaseTextEncoding,
              cellHelpers: checkedTransport,
              cellPack,
              likeAny
            } = await prepareNativeCellHelpers();
            // A virtual table need not serve rowid IN (...) without a scan.
            const engineOptions = {
              likeAny,
              rowIdLookup: isRowIdTable && rowIdTableType !== 'virtual',
              keyCollations: primaryKeyCollations(identity)
            };
            const { sql, params } = buildSelectQuery(table, valueQueryOptions, keysetPlan, undefined, engineOptions);
            const rowIdQuery = splitSyntheticRowId
              ? buildSelectQuery(
                  table,
                  { ...queryOptions, columns: ['rowid'] },
                  keysetPlan,
                  undefined,
                  engineOptions
                )
              : undefined;
            const primaryKeyColumnIndices = primaryKeyContext
              ? primaryKeyContext.identity.columns.map(column => {
                  const index = columns.indexOf(column.identifier);
                  if (index < 0) {
                    throw new Error(`Primary-key column missing from table fetch: ${column.identifier}`);
                  }
                  return index;
                })
              : [];
            const keysetColumnIndices = keysetKey
              ? keysetKey.keyColumns
                  .map(column => columns.indexOf(column))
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
              valueColumns.length * 2 + 1 <= SQLITE_MAX_RESULT_COLUMNS
                ? valueColumns.map((_, index) => index)
                : identityContainmentRawTextColumnIndices;
            const containmentQuery = buildCellContainmentQuery(
              sql,
              valueColumns.length,
              queryOptions,
              containmentRawTextColumnIndices,
              checkedTransport ? 'checked' : 'blob',
              true,
              true
            );
            const transportQuery = containmentQuery.numericTransport;
            const needsRowIdCompanions = transportQuery.valueColumnCount === undefined
              && hasRowIdShape;
            let packedResult: NativeQueryResult | undefined;
            if (nativeGridRowPack.enabled && cellPack && !splitSyntheticRowId && cellPackApplies(containmentQuery)) {
              const packed = await fetchNativePackedPage(callRead, sql, params, containmentQuery);
              if ('result' in packed) packedResult = packed.result;
              else if (!nativePackFallbacksLogged.has(packed.fallback)) {
                nativePackFallbacksLogged.add(packed.fallback);
                outputChannel?.appendLine(
                  `[NativeWorker] A packed grid page ${packed.fallback}, so it was read again without packing. ` +
                  `Later pages that do the same are not logged.`
                );
              }
            }
            const primaryResult = packedResult ?? await callRead<NativeQueryResult>('queryNumeric', [
                  transportQuery.sql,
                  params,
                  transportQuery.transportColumns,
                  transportQuery.valueColumnCount,
                  transportQuery.realTextColumnCount,
                  transportQuery.packedRealTextColumnCount
                ]);
            const valueSourceRows = mergeCellContainmentMetadataRows(
              primaryResult.values,
              undefined,
              containmentQuery
            ) as CellValue[][];
            const rowIdResult = rowIdQuery
              ? await callRead<NativeQueryResult>('query', [
                  rowIdQuery.sql,
                  rowIdQuery.params
                ])
              : undefined;
            if (rowIdResult && rowIdResult.values.length !== valueSourceRows.length) {
              throw new Error('Synthetic rowid companion row count does not match the value page');
            }
            const sourceRows = rowIdResult
              ? rowIdResult.values.map((row, rowIndex) => {
                  if (row.length !== 1) {
                    throw new Error(`Synthetic rowid companion row ${rowIndex} is not one value`);
                  }
                  return [row[0], ...valueSourceRows[rowIndex]];
                })
              : valueSourceRows;

            const companionResults = [];
            if (isRowIdTable && needsRowIdCompanions && sourceRows.length > 0) {
              const companionQueries = buildRowIdExactRealTextQueries(
                table,
                columns,
                sourceRows.map(row => row[0] as CellValue)
              );
              if (companionQueries.length > 0) {
                const companionBatch = await callRead<NativeQueryBatchResult>('queryBatch', [
                  companionQueries.map(query => ({ sql: query.sql, params: query.params }))
                ]);
                if (companionBatch.results?.length !== companionQueries.length) {
                  throw new Error('Exact REAL companion fetch failed: queryBatch returned incomplete results');
                }
                companionResults.push(...companionQueries.map((query, index) => ({
                  query,
                  rows: companionBatch.results[index].values
                })));
              }
            }
            const companionExactTexts = collectRowIdExactRealTexts(
              sourceRows,
              companionResults
            );
            const needsExactRowIdIdentity = isRowIdTable
              && hasUnsafeBigIntAtColumn(sourceRows, 0);

            // txiki preserves SQLite int64 values as BigInt. The generated
            // companion columns also retain authoritative REAL text before V8
            // normalizes the storage class into a JavaScript Number. A packed
            // page's texts were compared with its values on the host already.
            const workerExactTexts = packedResult ? undefined : primaryResult.exactIntegerTexts;
            const normalized = normalizeIntegerRowsForTransport(
              valueSourceRows,
              undefined,
              splitSyntheticRowId
                ? workerExactTexts
                : mergeExactIntegerTextMaps(
                    companionExactTexts,
                    workerExactTexts
                  ),
              !splitSyntheticRowId && needsExactRowIdIdentity ? 0 : undefined,
              undefined,
              undefined,
              packedResult?.exactIntegerTexts
            );
            const valueContained = decodeCellContainment(
              normalized.rows,
              valueColumns.length,
              normalized.exactIntegerTexts,
              queryOptions.maxPageResponseBytes,
              containmentQuery.metadataMayBeNull
            );
            const decodedContained = rowIdResult
              ? prependCellContainmentColumn(
                  normalizeIntegerRowsForTransport(
                    rowIdResult.values,
                    undefined,
                    undefined,
                    needsExactRowIdIdentity ? 0 : undefined
                  ).rows.map(row => row[0]),
                  valueContained,
                  companionExactTexts
                )
              : valueContained;
            const rawTextRows = decodeRawTextColumns(normalized.rows, containmentQuery);
            const textEncoding = containmentRawTextColumnIndices.length > 0
              ? databaseTextEncoding
              : undefined;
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
                  decodedWithinBudget: !rowIdResult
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
            const remapped = primaryKeyContext && textEncoding
              ? remapPrimaryKeyContainment({
                  identity: primaryKeyContext.identity,
                  sourceColumns: columns,
                  visibleColumnCount: primaryKeyContext.visibleColumns.length,
                  identityRows: sourceRows,
                  rawTextBytes: rawTextRows,
                  rawTextColumnIndices: sourceRawTextColumnIndices,
                  rawTextValidationUnavailable: containmentQuery.rawTextValidationUnavailable,
                  textEncoding,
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

            // Anchors come from the exact source rows (BigInt-preserving,
            // display order); keysetKey exists only when the in-savepoint
            // shadowing authority (or the declared PK) authorized seeking.
            const keysetAnchors = keysetKey && keysetTag !== undefined
              ? mintKeysetAnchors({
                  tag: keysetTag,
                  key: keysetKey,
                  projectionColumns: columns,
                  rows: sourceRows,
                  oversizedCells,
                  excludedRowIndices: unrepresentableKeysetTextRows
                })
              : undefined;

            if (primaryKeyContext && remapped) {
              const resultHeaders = ['rowid', ...primaryKeyContext.visibleColumns];
              if (snapshotName) {
                await releaseNativeSavepoint(snapshotName);
              }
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

            if (snapshotName) {
              await releaseNativeSavepoint(snapshotName);
            }
            return {
              headers: columns,
              rows: shadowedRowId?.rows ?? rows,
              columns,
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
          } catch (err) {
            if (snapshotName) {
              await safeRollbackSavepoint(snapshotName, 'fetchTableData numeric snapshot', err);
            }
            throw err;
          }
        },

        prepareCellHelpers: async () => (await prepareNativeCellHelpers()).cellHelpers,

        /**
         * Fetch table row count.
         */
        fetchTableCount: async (table: string, options: TableCountOptions) => {
          // Only a global filter can use the runtime, so others skip its round trip.
          const likeAny = getActiveFilterValue(options.globalFilter) !== undefined
            && (await prepareNativeCellHelpers()).likeAny;
          const { sql, params } = buildCountQuery(table, options, { likeAny });
          const result = await callRead<NativeQueryResult>('query', [sql, params]);
          if (result && result.values && result.values.length > 0) {
            const val = result.values[0][0];
            return { count: typeof val === 'number' ? val : 0, isExact: true };
          }
          return { count: 0, isExact: true };
        },

        /**
         * Fetch database schema.
         */
        fetchSchema: async () => {
          // Keep schema and identity discovery in one IPC round-trip.
          const queries = [
            { sql: "SELECT name FROM main.sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name" },
            { sql: "SELECT name FROM main.sqlite_schema WHERE type='view' ORDER BY name" },
            { sql: "SELECT name, tbl_name FROM main.sqlite_schema WHERE type='index' AND name NOT LIKE 'sqlite_%' ORDER BY name" },
            { sql: TABLE_IDENTITY_METADATA_SQL },
            { sql: SCHEMA_HAS_TRIGGERS_SQL }
          ];

          const res = await callRead<NativeQueryBatchResult>('queryBatch', [queries]);

          // Validate the response — throw instead of silently returning empty schema
          if (!res || !res.results || res.results.length < 5) {
            throw new Error('Schema fetch failed: queryBatch returned incomplete results');
          }

          const tableNames = mapRowsByName<TableMetadata>(res.results[0], { identifier: 'name' });
          const identities = buildTableIdentityMap(res.results[3].values ?? []);
          const { reasons: shadowReasons, fts3Candidates } = shadowTablesOf(res.results[3].values ?? []);
          if (fts3Candidates.size > 0) {
            // This build leaves FTS3 and FTS4 out, and SQLite then lists their
            // shadow tables as ordinary tables. Only tables whose names make
            // them one of a virtual table's get here.
            const check = await findTablesWithMissingModules({
              queryRows: async sql => (await callRead<NativeQueryResult>('query', [sql])).values ?? [],
              compileStatements: async statements => {
                const result = await worker.call<NativeCompileBatchResult>('compileBatch', [statements]);
                if (!Array.isArray(result.errors)) {
                  throw new Error('Native virtual-table module check returned invalid results');
                }
                return result.errors.map(error => error ?? undefined);
              }
            }, FTS3_MODULES);
            addFts3ShadowReasons(
              shadowReasons,
              fts3Candidates,
              check.checked ? new Set(check.tables.map(table => table.table)) : 'unchecked'
            );
          }
          const tables = tableNames.map(table => {
            const identity = identities.get(table.identifier);
            if (!identity) throw new Error(`Table not found: ${table.identifier}`);
            const readOnlyReason = shadowReasons.get(table.identifier);
            return { ...table, identity, ...(readOnlyReason ? { readOnlyReason } : {}) };
          });
          const views = mapRowsByName<ViewMetadata>(res.results[1], { identifier: 'name' });
          const indexes = mapRowsByName<IndexMetadata>(res.results[2], { identifier: 'name', parentTable: 'tbl_name' });

          return { tables, views, indexes, hasTriggers: readHasTriggers(res.results[4].values) } as SchemaSnapshot;
        },

        /**
         * Get table metadata.
         */
        getTableInfo: async (table: string) => {
          return getNativeTableInfo(table);
        },

        /**
         * Get database PRAGMA settings.
         */
        getPragmas: async () => {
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

          const queries = pragmasToFetch.map(pragma => ({ sql: `PRAGMA ${pragma}` }));
          const res = await callRead<NativeQueryBatchResult>('queryBatch', [queries]);

          const result: Record<string, CellValue> = {};

          if (res && res.results && Array.isArray(res.results)) {
            res.results.forEach((r, i) => {
              if (r && r.values && r.values.length > 0) {
                result[pragmasToFetch[i]] = r.values[0][0];
              }
            });
          }

          return result;
        },

        /**
         * Set database PRAGMA value.
         */
        setPragma: async (pragma: string, value: CellValue) => {
          // Validate pragma name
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
          // String values use a strict whitelist — only alphanumeric, underscores,
          // and hyphens allowed (covers all valid PRAGMA string values).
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

          if (pragma === 'journal_mode') {
            await worker.call('setJournalMode', [value]);
          } else {
            await worker.call('exec', [sql]);
          }
        },

        /**
         * Test connection.
         */
        ping: async () => {
          try {
            await callRead('query', ['SELECT 1']);
            return true;
          } catch {
            return false;
          }
        },

        /**
         * Write database to file.
         */
        writeToFile: async (
          targetPath: string,
          signal?: AbortSignal,
          expected?: SaveDestination
        ): Promise<DatabaseWriteResult> => {
          signal?.throwIfAborted();
          const source = copySource();
          let canonicalSource: string;
          let canonicalTarget: string;
          try {
            [canonicalSource, canonicalTarget] = await Promise.all([
              fs.promises.realpath(filePath),
              fs.promises.realpath(targetPath)
            ]);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
            canonicalSource = '';
            canonicalTarget = '';
          }

          const replacingActiveSource = canonicalSource !== ''
            && canonicalSource === canonicalTarget;
          if (replacingActiveSource) {
            let walHasFrames = false;
            try {
              walHasFrames = (
                await fs.promises.stat(`${canonicalSource}-wal`, { bigint: true })
              ).size > 32n;
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
            }
            if (walHasFrames) {
              // Only this connection can checkpoint its active source safely.
              // After snapshotting, this connection is closed so the atomic
              // writer can prove exclusive ownership and close the race between
              // this checkpoint and the final rename.
              const checkpoint = await worker.call<NativeQueryResult>(
                'query',
                ['PRAGMA wal_checkpoint(TRUNCATE)'],
                queryTimeout + BOUNDED_QUERY_TRANSPORT_MARGIN_MS,
                signal
              );
              const status = checkpoint.values?.[0];
              if (
                !Array.isArray(status)
                || status.length < 3
                || Number(status[0]) !== 0
                || Number(status[1]) !== Number(status[2])
              ) {
                throw new Error(
                  'Cannot checkpoint the active database WAL before atomic save; '
                  + 'close other readers or writers and retry.'
                );
              }
            }
          }

          let sourceConnectionClosed = false;
          let result: DatabaseWriteResult | undefined;
          let writeError: unknown;
          let writeCompleted = false;
          let savedIdentity: NativeFileIdentity | undefined;
          try {
            const written = await writeDatabaseSnapshotAtomically(
              fs,
              filePath,
              targetPath,
              async temporaryPath => {
                // The atomic helper has now captured its target generation.
                // A replacement between admission and that capture must not be
                // accepted as a new destination for the retired native source.
                await assertCurrentFile();
                // VACUUM INTO creates the snapshot at the path the atomic
                // helper gives. The helper keeps it off the destination until
                // fsync and target-generation validation have succeeded.
                await worker.call(
                  'vacuumInto',
                  [temporaryPath, queryTimeout, ...(source === undefined ? [] : [source])],
                  queryTimeout + BOUNDED_QUERY_TRANSPORT_MARGIN_MS,
                  signal
                );
                await assertCurrentFile();
                if (replacingActiveSource) {
                  // A WAL connection keeps a shared main-file lock even with no
                  // frames. Close both native handles before the helper obtains
                  // its exclusive lock; serialized operations prevent this
                  // connection from touching the retired inode before reopen.
                  sourceConnectionClosed = true;
                  await worker.call('close');
                }
              },
              signal,
              (_level, message, error) => {
                const details = error === undefined
                  ? ''
                  : ` ${error instanceof Error ? error.message : String(error)}`;
                outputChannel?.appendLine(`[NativeWorker] ${message}${details}`);
              },
              undefined,
              undefined,
              // Staged: VACUUM INTO creates its own file.
              true,
              expected,
              undefined,
              // Where the worker can, it makes that file itself, through a
              // descriptor of the directory made for it, and SQLite writes it
              // through the file's own descriptor.
              engineOutputs && process.platform !== 'win32' ? nativeEngineOutput(worker, engineOutputsShared) : undefined
            );
            result = written;
            // The file now at the path, as the helper verified it: the snapshot
            // it renamed there, or this same file when it wrote into it.
            savedIdentity = { ...identity, dev: written.installed.dev, ino: written.installed.ino };
            writeCompleted = true;
          } catch (error) {
            writeError = error;
          }

          if (sourceConnectionClosed) {
            try {
              // A failed save may reopen only the original inode. A completed
              // save may adopt only the exact snapshot this operation wrote.
              await openTrackedDatabase(writeCompleted ? savedIdentity : identity);
            } catch (reopenError) {
              if (invalidatedError) throw invalidatedError;
              if (!writeCompleted) {
                throw new AggregateError(
                  [writeError, reopenError],
                  'Native database save failed and reopening the source also failed'
                );
              }
              const details = reopenError instanceof Error
                ? reopenError.message
                : String(reopenError);
              outputChannel?.appendLine(
                `[NativeWorker] Database saved, but the native source connection `
                + `could not be reopened: ${details}`
              );
              return invalidateConnection(reopenError);
            }
          }
          if (!writeCompleted) throw writeError;
          return result!;
        },

        /**
         * Update multiple cells in a batch.
         */
        updateCellBatch: async (
          table: string,
          updates: CellUpdate[],
          maxEditValueBytes?: number,
          maxUndoSnapshotBytes?: number,
          historyReplayToken?: typeof HISTORY_REPLAY_EDIT_TOKEN
        ): Promise<CellUpdateResult[]> => {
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
            const identity = await resolveNativeTableIdentity(table);
            if (identity.kind !== 'primaryKey') {
              throw new Error(`Primary-key identity cannot target rowid table ${table}`);
            }
            assertUniqueCellUpdateTargets(updates, identity);
            if (!isHistoryReplay && maxUndoSnapshotBytes !== undefined) {
              await assertNativeBatchHistoryWithinBudget(
                table,
                updates,
                identity,
                maxUndoSnapshotBytes
              );
            }
            return updateNativePrimaryKeyCellBatch(
              table,
              identity,
              updates,
              maxEditValueBytes,
              maxUndoSnapshotBytes,
              historyReplayToken
            );
          }

          await assertNativeRowIdAuthority(table);
          const rowIdIdentity = { kind: 'rowid' } as const;
          assertUniqueCellUpdateTargets(updates, rowIdIdentity);
          if (!isHistoryReplay && maxUndoSnapshotBytes !== undefined) {
            await assertNativeBatchHistoryWithinBudget(
              table,
              updates,
              rowIdIdentity,
              maxUndoSnapshotBytes
            );
          }

          const batchItems: { sql: string; paramsList: CellValue[][]; expectedChanges: number }[] = [];
          const escapedTable = escapeMainIdentifier(table);
          const savepointName = createSavepointName('sp_update_batch');
          await beginNativeSavepoint(savepointName);

          try {
          if (!isHistoryReplay && maxUndoSnapshotBytes !== undefined) {
            await assertNativeBatchHistoryWithinBudget(
              table,
              updates,
              rowIdIdentity,
              maxUndoSnapshotBytes
            );
          }
          if (!isHistoryReplay && maxEditValueBytes !== undefined) {
            await assertNativeRowIdBatchPriorsWithinEditLimit(
              table,
              updates,
              editLimitBytes
            );
          }
          const rowIdAliasColumn = await readNativeRowIdAliasColumn(table);
          const { setsChildKeys } = await assertNativeUpdateHasNoTargetTableTriggerWrites(
            table,
            updates.map(update => update.column)
          );
          const changesBefore = setsChildKeys ? await readNativeTotalChanges() : 0;
          if (
            rowIdAliasColumn !== undefined
            && updates.some(update => sqliteIdentifiersEqual(update.column, rowIdAliasColumn))
          ) {
            const results = await updateNativeRowIdAliasCellBatchWithinSavepoint(
              table,
              rowIdAliasColumn,
              updates,
              editLimitBytes,
              isHistoryReplay
            );
            // Each cell's UPDATE there changed exactly its own row.
            if (setsChildKeys) {
              assertUpdateChangedOnlyItsRows(
                table, changesBefore, await readNativeTotalChanges(), updates.length, updates.length
              );
            }
            await releaseNativeSavepoint(savepointName);
            return results;
          }
          const rowIds = [...new Set(updates.map(update => validateRowId(update.rowId)))];
          const columns = [...new Set(updates.map(update => update.column))];
          const textEncoding = await readNativeCellTextEncoding();
          const rowIdPredicates = buildRecordIdentityPredicateChunks(rowIds, rowIdIdentity);
          // Each identity chunk is read in one statement, which also reads the
          // batch's other columns of each row. A row whose cells there would
          // take the response past its bound is left out by the same
          // statement, from the cells' stored sizes, and only its edited cells
          // are then read, each on its own.
          const readEditedCells = async (): Promise<Map<string, Map<string, StoredCellState>>> => {
            const states = new Map<string, Map<string, StoredCellState>>();
            for (const predicate of rowIdPredicates) {
              const current = await worker.call<NativeQueryResult>('query', [
                `SELECT CAST(rowid AS TEXT), ${columns.map(buildStoredCellStateProjection).join(', ')} ` +
                `FROM ${escapedTable} WHERE ${predicate.sql} AND ` +
                `${storedRowBytesSql(columns)} <= ${nativeHistoryRowByteLimit(predicate.params.length, columns.length)}`,
                predicate.params
              ]);
              for (const row of current.values ?? []) {
                const values = new Map<string, StoredCellState>();
                columns.forEach((column, index) => values.set(column, parseStoredCellState(
                  row[index * 2 + 1],
                  row[index * 2 + 2],
                  `${table}.${column}`,
                  { textEncoding }
                )));
                states.set(String(validateRowId(row[0] as RecordId)), values);
              }
            }
            const unread = updates.filter(update => !states.has(String(validateRowId(update.rowId))));
            if (unread.length === 0) return states;
            const pairs = await readNativeCellStates(table, unread.map(update => ({
              predicate: buildRecordIdentityPredicate(update.rowId, rowIdIdentity),
              column: update.column
            })));
            pairs.forEach((pair, index) => {
              if (!pair) return;
              const { rowId, column } = unread[index];
              const key = String(validateRowId(rowId));
              const row = states.get(key) ?? new Map<string, StoredCellState>();
              row.set(column, parseStoredCellState(pair[0], pair[1], `${table}.${column}`, { textEncoding }));
              states.set(key, row);
            });
            return states;
          };
          const currentValues = await readEditedCells();
          const results: Array<Omit<CellUpdateResult, 'postState'>> = [];
          const processedUpdates = await Promise.all(updates.map(async update => {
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
              const storedValue = await applyNativeJsonPatchValue(priorValue, prepared.value);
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
          }));

          const updatesByColumn = new Map<string, CellUpdate[]>();
          for (const update of processedUpdates) {
            const key = `${update.column}|${update.operation || 'set'}`;
            if (!updatesByColumn.has(key)) {
                updatesByColumn.set(key, []);
            }
            updatesByColumn.get(key)!.push(update);
          }

          for (const [key, columnUpdates] of updatesByColumn.entries()) {
            const column = columnUpdates[0].column;
            const op = columnUpdates[0].operation || 'set';
            const escapedColumn = escapeIdentifier(column);
            let sql: string;

            if (op === 'json_patch') {
              // COALESCE handles NULL columns: json_patch(NULL, x) returns NULL per SQL
              // semantics, but a patch on a NULL JSON cell must be applied to '{}' (matching
              // the single-cell updateCell path and both WasmDatabaseEngine json_patch sites).
              sql = `UPDATE OR ABORT ${escapedTable} SET ${escapedColumn} = json_patch(COALESCE(${escapedColumn}, '{}'), ?) WHERE rowid = ?`;
            } else {
              // Standard set
              sql = `UPDATE OR ABORT ${escapedTable} SET ${escapedColumn} = ? WHERE rowid = ?`;
            }

            const paramsList = columnUpdates.map(update => {
                const rowIdNum = validateRowId(update.rowId);
                return [update.value, rowIdNum];
            });

            batchItems.push({ sql, paramsList, expectedChanges: 1 });
          }

          if (batchItems.length > 0 && !setsChildKeys) {
            await worker.call('execBatch', [batchItems]);
          } else if (setsChildKeys) {
            // Each UPDATE with its changes(), in order, within the request bounds.
            const units = batchItems.flatMap(item => item.paramsList.map(params => [
              { sql: item.sql, params },
              { sql: 'SELECT changes()', params: [] as CellValue[] }
            ]));
            let updatedDirectly = 0;
            for (const group of groupConsecutive(
              units,
              unit => unit.reduce((bytes, query) => bytes + approximateQueryBytes(query), 0),
              NATIVE_HISTORY_BATCH_BYTES,
              Math.max(1, Math.floor(NATIVE_HISTORY_BATCH_ITEMS / 2))
            )) {
              const counted = await queryNativeBatch(group.flat(), 2);
              for (let index = 1; index < counted.length; index += 2) {
                if (Number(counted[index].values?.[0]?.[0]) === 1) updatedDirectly++;
              }
            }
            assertUpdateChangedOnlyItsRows(
              table, changesBefore, await readNativeTotalChanges(), updatedDirectly, updates.length
            );
          }
          const remainingRowIds = new Set<string>();
          for (const predicate of rowIdPredicates) {
            const remaining = await worker.call<NativeQueryResult>('query', [
              `SELECT CAST(rowid AS TEXT) FROM ${escapedTable} WHERE ${predicate.sql}`,
              predicate.params
            ]);
            for (const row of remaining.values ?? []) {
              remainingRowIds.add(String(validateRowId(row[0] as RecordId)));
            }
          }
          if (rowIds.some(rowId => !remainingRowIds.has(String(rowId)))) {
            throw unresolvableTriggeredRowIdUpdateError(table);
          }

          const postValues = await readEditedCells();
          const completedResults: CellUpdateResult[] = results.map(result => {
            const postState = postValues.get(String(result.rowId))?.get(result.columnName);
            if (!postState) {
              throw unresolvableTriggeredRowIdUpdateError(table);
            }
            return { ...result, postState };
          });
          await releaseNativeSavepoint(savepointName);
          return completedResults;
          } catch (err) {
            await safeRollbackSavepoint(savepointName, 'updateCellBatch', err);
            throw err;
          }
        },

        /**
         * Add a new column to a table.
         */
        addColumn: async (
          table: string,
          column: string,
          type: string,
          defaultValue?: string,
          expectedCurrentState?: ColumnDropTableState
        ): Promise<ColumnDropTableState> => {
          assertUsableSqlIdentifier(column, 'Column name');
          validateSqlType(type);
          const sql = `ALTER TABLE ${escapeMainIdentifier(table)} ADD COLUMN `
            + `${escapeIdentifier(column)} ${type}${buildColumnDefaultClause(defaultValue)}`;

          const savepointName = createSavepointName('sp_add_column');
          await beginNativeSavepoint(savepointName);
          try {
            const current = await readNativeColumnDropTableState(table);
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
            const dependenciesBefore = await captureNativeViewDependencySnapshot();
            await worker.call('run', [sql]);
            const stateAfter = await readNativeColumnDropTableState(table);
            assertNoNewBrokenSchemaDependencies(
              dependenciesBefore,
              await captureNativeViewDependencySnapshot()
            );
            await releaseNativeSavepoint(savepointName);
            return stateAfter;
          } catch (error) {
            await safeRollbackSavepoint(savepointName, 'addColumn', error);
            throw error;
          }
        }
      };

      const guardedMethods = new Map<PropertyKey, unknown>();
      const guardedOperations = new Proxy(rawOperations, {
        get(target, property, receiver) {
          const value = Reflect.get(target, property, receiver);
          if (typeof value !== 'function' || typeof property === 'symbol') return value;
          if (!guardedMethods.has(property)) {
            guardedMethods.set(property, (...args: unknown[]) => (
              // A Save As reads the file as an open would.
              withCurrentFile(() => value.apply(target, args), property !== 'writeToFile')
            ));
          }
          return guardedMethods.get(property);
        }
      });
      // Checks execute after queue admission. Snapshot callbacks receive the
      // guarded raw methods, so a caller awaiting between chunks/rows cannot
      // bypass identity checks, and composite engine helpers avoid duplicate I/O.
      const serializedOperations = serializeOperations(guardedOperations);
      const runSnapshot = serializedOperations.runReadSnapshot!.bind(serializedOperations);
      const guardedSnapshot = async <T>(operation: (operations: DatabaseOperations) => Promise<T>): Promise<T> => {
        try {
          return await runSnapshot(operation);
        } catch (error) {
          // Snapshot cleanup can fail after terminal invalidation closed SQLite.
          // Preserve the actionable cause instead of its cleanup AggregateError.
          throw invalidatedError ?? error;
        }
      };
      const operationsFacade = new Proxy(serializedOperations, {
        get(target, property, receiver) {
          return property === 'runReadSnapshot' ? guardedSnapshot : Reflect.get(target, property, receiver);
        }
      });
      currentOperations = operationsFacade;

      return {
        databaseOps: operationsFacade,
        isReadOnly: readOnly,
        file: `${identity!.dev}:${identity!.ino}`,
        folder: openedWithin,
        openedByName,
        onDidInvalidate: connectionInvalidationEmitter.event,
        onFolderReplaced: (listener: (error: Error) => void) => { folderListener = listener; },
        onFolderMoved: (listener: () => void) => { folderMovedListener = listener; },
        closeDatabase: async () => {
          if (closingChangesNothing()) await worker.call('close');
          else await worker.stopAndWait();
        },
        // compileBatch reports each prepare error as data; the query path
        // would also log every expected "no such module" as a worker error.
        findTablesWithMissingModules: modules => findTablesWithMissingModules({
          queryRows: async sql => (await callRead<NativeQueryResult>('query', [sql])).values ?? [],
          compileStatements: async statements => {
            const result = await worker.call<NativeCompileBatchResult>('compileBatch', [statements]);
            if (!Array.isArray(result.errors)) {
              throw new Error('Native virtual-table module check returned invalid results');
            }
            return result.errors.map(error => error ?? undefined);
          }
        }, modules)
      };
    }
  };
}
