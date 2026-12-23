/**
 * SQLite Web Worker for Browser-based Database Operations
 *
 * This worker runs sql.js (SQLite compiled to WebAssembly) in a separate
 * thread to keep the UI responsive. It communicates with the main thread
 * using the same RPC protocol as the VS Code extension.
 *
 * Architecture:
 * - Loads the repository-pinned sql.js fork from self-hosted public assets
 * - Handles RPC messages for database operations
 * - All SQL execution happens in this worker
 */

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
  normalizeViewSelectSql,
  qualifyMainTriggerTargetSql
} from '../../../src/core/view-utils.ts';
import {
  assertNoNewBrokenSchemaDependencies,
  captureSchemaDependencySnapshot
} from '../../../src/core/schema-dependency.ts';
import {
  buildCreateTableSql,
  buildIndexDependencyProbeIndexSql,
  buildIndexDependencyProbeTableSql,
  resolveIndexDependencyColumns
} from '../../../src/core/schema-ddl.ts';
import {
  assertUsableSqlIdentifier,
  escapeIdentifier,
  escapeMainIdentifier,
  validateRowId
} from '../../../src/core/sql-utils.ts';
import {
  encodeCsvExportCell,
  encodeCsvFirstRecord,
  encodeJsonExportCell,
  encodeSqlExportCell,
  quotedCsvField,
  quotesExcelTextField
} from '../../../src/core/export-encoding.ts';
import { executeSchemaPreservingColumnDrop } from '../../../src/core/column-drop.ts';
import {
  prepareReadQuery,
  parseQueryParameters,
  buildReadTransport,
  decodeReadTransport,
  SQL_RESULT_ROWS,
  SQL_MAX_COLUMNS
} from '../../../src/core/sql-workspace.ts';
import { getActiveFilterValue } from '../../../src/core/filter-utils.ts';
import { startKeepingByteOrderMarks } from '../../../src/core/sqljs-text-decoder.ts';
import { SQLJS_SETTINGS, defineStatistics } from '../../../src/core/sqljs-functions.ts';
import {
  applyMergePatch,
  planJsonPatchHistoryReplay,
  parseJsonValueForPatching,
  prepareCellUpdateForStorage
} from '../../../src/core/json-utils.ts';
import {
  assertStoredCellState,
  buildStoredCellStateProjection,
  buildStoredCellPredicate,
  buildStoredCellWrite,
  parseStoredCellState,
  storedCellHoldsWrite,
  storedCellStatesEqual,
  storedIntegerOfRecordedReal,
  CellHistoryConflictError,
  LegacyCellHistoryError
} from '../../../src/core/cell-history.ts';
import {
  buildRealZeroCheck,
  buildRowHistoryPredicate,
  buildRowHistoryWrites,
  realZerosMatch,
  rowHistoryStates,
  LegacyRowHistoryError,
  RowHistoryConflictError
} from '../../../src/core/row-history.ts';
import {
  assertDeleteSnapshotFitsUndoBudget,
  buildDeleteSnapshotSizeQuery,
  deleteSnapshotValueColumns,
  parseDeleteSnapshotSizeRow
} from '../../../src/core/delete-history.ts';
import {
  assertDeleteChangedOnlyItsRows,
  assertUpdateChangedOneRow,
  assertUpdateChangedOnlyItsRows,
  assertMutableRecordId,
  assertNoApplicableUpdateTriggerTargetWrites,
  assertNoUntrackedMutationPrograms,
  assertOneRowPerIdentity,
  buildInsertTriggerProbeSql,
  buildRecordIdentityPredicateChunks,
  buildRecordIdentityPredicate,
  buildTableIdentityMap,
  shadowTablesOf,
  buildUpdateTriggerProbeSql,
  classifyTableIdentity,
  decodePrimaryKeyRecordId,
  encodePrimaryKeyRecordId,
  isPrimaryKeyRecordId,
  MAIN_TABLE_ROOT_PAGE_SQL,
  parseMainTableRootPage,
  parseTotalChanges,
  primaryKeyColumnsFromTableInfo,
  replacePrimaryKeyRecordIdValues,
  TABLE_IDENTITY_METADATA_SQL,
  unresolvableTriggeredRowIdUpdateError
} from '../../../src/core/row-identity.ts';
import {
  bindableIntegerValue,
  buildExactNumericTextQuery,
  buildRowIdExactRealTextQueries,
  collectRowIdExactRealTexts,
  foldSqliteIdentifier,
  hasUnsafeBigIntAtColumn,
  normalizeIntegerRowsForTransport,
  parseRowIdAliasColumn,
  ROWID_ALIAS_COLUMN_SQL,
  sqliteIdentifiersEqual,
  TABLE_XINFO_WITH_ROWID_ALIAS_SQL,
  ROWID_TABLE_AUTHORITY_SQL
} from '../../../src/core/integer-utils.ts';
import {
  buildByteFaithfulPrimaryKeyProjection,
  buildCellContainmentQuery,
  containUnrepresentableTextCells,
  decodeRawTextColumns,
  decodeCellContainment,
  DEFAULT_MAX_INLINE_CELL_BYTES,
  DEFAULT_MAX_PAGE_RESPONSE_BYTES,
  encodeByteFaithfulPrimaryKeyRecordId,
  findUnrepresentableTextRows,
  mergeCellContainmentMetadataRows,
  prependCellContainmentColumn,
  remapPrimaryKeyContainment,
  remapShadowedRowIdContainment
} from '../../../src/core/cell-containment.ts';
import {
  assembleKeysetSelect,
  buildRowIdLookupSelect,
  computeKeysetKey,
  computeKeysetQueryTag,
  keyColumnOrderSql,
  keysetFallbackOrder,
  mintKeysetAnchors,
  ordersBySyntheticRowId,
  primaryKeyCollations,
  resolveKeysetPlan,
  ROW_ID_LOOKUP_ROW,
  rowIdLookupApplies
} from '../../../src/core/keyset-pagination.ts';
import { buildFilterConditions } from '../../../src/core/query-builder.ts';
import { isReadStatement } from '../../../src/core/read-statement.ts';
import { normalizeTablePageOptions } from '../../../src/core/table-pagination.ts';
import {
  decodeCellMetadata,
  DEFAULT_CELL_READ_SESSION_ABSOLUTE_TIMEOUT_MS,
  DEFAULT_CELL_READ_SESSION_IDLE_TIMEOUT_MS,
  normalizeCellReadTimeout,
  normalizeCellTextEncoding,
  validateCellReadTarget,
  validateCellReadWindow
} from '../../../src/core/cell-read.ts';
import {
  assertCellValueWithinEditLimit,
  assertCellValuesWithinEditLimit,
  assertOversizedCellReplacementExpectation,
  OVERSIZED_CELL_REPLACEMENT_CONFLICT_MESSAGE,
  OversizedCellReplacementRequiredError,
  toCellEditRpcErrorData
} from '../../../src/core/cell-edit-policy.ts';
import {
  BUFFER_OPEN_CEILING_BYTES,
  decideOpenPlan,
  isWalMarkedHeader,
  SQLITE_HEADER_PROBE_BYTES
} from '../../../src/core/paged-open.ts';
import {
  MAX_WEBVIEW_AGGREGATE_PAYLOAD_BYTES,
  MAX_WEBVIEW_BINARY_VALUE_BYTES,
  WEBVIEW_TRANSPORT_SURFACES,
  WebviewPayloadLimitError,
  toWebviewPayloadLimitErrorData
} from '../../../src/core/webview-transport.ts';
import {
  buildCappedCountProbeSql,
  buildCountUpperBoundSql,
  PAGED_COUNT_PROBE_MAX_ROWS,
  resolveCappedCount,
  resolvePagedExactCountMaxFileBytes,
  resolveCountUpperBound,
  resolveFileSizeRowUpperBound,
  WITHOUT_ROWID_TABLE_SQL,
  shouldAnswerCountWithUpperBound
} from '../../../src/core/paged-count.ts';
import { createChunkedReadCache } from '../../../src/core/chunked-read-cache.ts';
import { RPC_TIMEOUT_MS } from '../../../core/ui/modules/rpc-constants.js';

// ============================================================================
// Configuration
// ============================================================================

const SQL_JS_GLUE_URL = './sql-wasm.js';
const SQL_JS_WASM_URL = './sql-wasm.wasm';
const DEFAULT_QUERY_TIMEOUT_MS = 30000;
// An edit's own statements (cell edits, row inserts and deletes) run under the
// fixed limit the extension gives a write statement, not queryTimeout.
const EDIT_STATEMENT_TIMEOUT_MS = DEFAULT_QUERY_TIMEOUT_MS;
// One deadline for all the statements of a row delete, below the viewer's
// 60 s wait for the call: a delete that runs out of time is rolled back
// before the viewer stops waiting for it, never committed after.
const DELETE_CALL_TIMEOUT_MS = 50_000;

/** The time left of a call's deadline for its next statement, at most one statement's limit. */
function deadlineLeft(deadline) {
  const left = Math.min(EDIT_STATEMENT_TIMEOUT_MS, deadline - Date.now());
  if (left <= 0) throw new Error(`Query execution timed out after ${DELETE_CALL_TIMEOUT_MS}ms`);
  return left;
}
// A grid page or count stops once the viewer has stopped waiting for it
// (RPC_TIMEOUT_MS): no answer the viewer still waits for changes, and the
// calls queued behind it can run.
const PAGE_READ_TIMEOUT_MS = RPC_TIMEOUT_MS;
const MAX_WORKER_ERROR_MESSAGE_LENGTH = 8192;
const PROGRESS_HANDLER_INTERVAL = 1000;
// How often a running export asks whether the viewer has stopped it
// (exportStopSignal).
const EXPORT_STOP_CHECK_INTERVAL_MS = 100;
const WEB_DEMO_EXPORT_MAX_BYTES = 16 * 1024 * 1024;
const WEB_DEMO_EXPORT_CHUNK_CHARS = 64 * 1024;
const WEB_DEMO_EXPORT_LIMIT_DESCRIPTION = '16 MiB (16,777,216 bytes)';
const SQLITE_MAX_RESULT_COLUMNS = 2000;
// RPC payloads cannot forge this Symbol; only in-worker history restoration
// may bypass the new-value policy for a value that already existed.
const HISTORY_REPLAY_EDIT_TOKEN = Symbol('history-replay-edit');

// ============================================================================
// State
// ============================================================================

/**
 * The active sql.js database instance.
 * @type {Object|null}
 */
let db = null;

/**
 * The sql.js module (SQL object).
 * @type {Object|null}
 */
let SQL = null;
let queryTimeout = DEFAULT_QUERY_TIMEOUT_MS;
let readOnlyMode = false;
/** User-facing explanation when safety policy forces a read-only open. */
let readOnlyReason = null;
/**
 * How the active database is backed: 'memory' (bytes in the WASM-side
 * filesystem — today's buffer path) or 'paged' (page-on-demand reads
 * through host callbacks, optionally with the fork's copy-on-write
 * overlay). Count queries consult this to keep full-table scans bounded
 * on paged storage.
 * @type {'memory' | 'paged'}
 */
let storageMode = 'memory';
/** File size behind the current paged open; 0 for buffer opens. */
let pagedFileSizeBytes = 0;
/**
 * A writable paged export materializes the complete merged database in
 * browser memory. Keep the hard ceiling at the browser buffer-path limit;
 * the page warns before every paged download because the transient peak is
 * still materially larger than the on-disk image.
 */
let pagedExportMaxBytes = BUFFER_OPEN_CEILING_BYTES;
/**
 * Exact-count gate for paged opens; policy and default live in the shared
 * src/core/paged-count.ts module (also consumed by the desktop engine).
 */
let pagedExactCountMaxFileBytes = resolvePagedExactCountMaxFileBytes(undefined);
let cellReadSessionIdleTimeoutMs = DEFAULT_CELL_READ_SESSION_IDLE_TIMEOUT_MS;
let cellReadSessionAbsoluteTimeoutMs = DEFAULT_CELL_READ_SESSION_ABSOLUTE_TIMEOUT_MS;
let activeCellReadSession = null;
const closedCellReadSessionIds = new Set();

// ============================================================================
// sql.js Loading
// ============================================================================

/**
 * Load the self-hosted sql.js glue using importScripts.
 * This populates the global `initSqlJs` function.
 */
async function loadSqlJs() {
  if (SQL) return SQL;

  // Import the sql.js script
  importScripts(SQL_JS_GLUE_URL);

  // Initialize sql.js with WASM binary
  // The WASM file will be provided via initializeDatabase call
  return null;
}

// ============================================================================
// SQL Validation Utilities
// ============================================================================

/**
 * Validate a SQL type definition to ensure it is safe.
 * Allows standard SQLite types and common variants.
 *
 * @param {string} type - The type string to validate (e.g. "INTEGER", "VARCHAR(255)")
 * @throws Error if the type is potentially unsafe
 */
function validateSqlType(type) {
  if (!type || typeof type !== 'string') {
    throw new Error('Invalid SQL type: Type must be a non-empty string');
  }

  // Check for dangerous characters that could be used for injection
  // Disallow: quotes, semicolons, dashes (comments), slashes, asterisks
  if (/['";\-\/\*]/.test(type)) {
     throw new Error(`Invalid SQL type: "${type}" contains potentially unsafe characters`);
  }

  // Strict validation pattern
  // Matches:
  // 1. Start with alphanumeric words/spaces (e.g. "INTEGER", "UNSIGNED INT")
  // 2. Optional: Parentheses with numbers/commas (e.g. "(255)", "(10, 2)")
  // 3. Optional: Trailing alphanumeric words/spaces (e.g. "UNSIGNED")
  const validPattern = /^[a-zA-Z0-9_\s]+(?:\([0-9\s,]+\)[a-zA-Z0-9_\s]*)?$/;

  if (!validPattern.test(type.trim())) {
     throw new Error(`Invalid SQL type: "${type}" does not match allowed format`);
  }
}

/**
 * Format a default value for SQL inclusion, ensuring it is properly escaped.
 *
 * @param {string|number} defaultValue - The default value to format
 * @returns {string} The safely formatted default value expression
 */
function formatDefaultValue(defaultValue) {
  const strValue = String(defaultValue);

  if (strValue.toLowerCase() === 'null') {
    return 'NULL';
  } else if (/^-?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(strValue)) {
    // Strict numeric pattern: optional sign, digits with optional decimal, optional exponent
    // This prevents hex (0x), special values, and other edge cases
    return strValue;
  } else {
    // Standard string literal - escape internal single quotes and wrap in single quotes
    return `'${strValue.replace(/'/g, "''")}'`;
  }
}

let viewSavepointCounter = 0;

function createViewSavepointName(prefix) {
  viewSavepointCounter++;
  return escapeIdentifier(`${prefix}_${viewSavepointCounter}`);
}

function prepareSingleStatement(sql) {
  const boundary = `/*sqlite_explorer_boundary_${crypto.randomUUID().replace(/-/g, '')}*/`;
  const statement = db.prepare(`${sql}\n${boundary}`);
  if (!statement.getSQL().trimEnd().endsWith(boundary)) {
    statement.free();
    throw new Error('Exactly one SQL statement is required');
  }
  return statement;
}

function runSingleStatement(sql) {
  const checkedStatement = prepareSingleStatement(sql);
  checkedStatement.free();
  const statement = db.prepare(sql);
  try {
    statement.run();
  } finally {
    statement.free();
  }
}

function normalizeBindParams(params) {
  return params?.map(value => {
    if (typeof value !== 'bigint') return value;
    const numericValue = Number(value);
    return Number.isSafeInteger(numericValue) ? numericValue : value.toString();
  });
}

// A bigint past int32 binds as a double when safe (normalizeBindParams) and
// as decimal text when not; cast it back so it stays INTEGER in any column.
function bindPlaceholder(value) {
  return typeof value === 'bigint' && (value < -2147483648n || value > 2147483647n)
    ? 'CAST(? AS INTEGER)'
    : '?';
}

function compileSingleStatement(sql) {
  const statement = prepareSingleStatement(sql);
  statement.free();
}

/** The stop of each request's stop URLs, shared by the statements it runs. */
const requestStops = new WeakMap();

/**
 * How a request's cancellation flag says the page cancelled it: a
 * SharedArrayBuffer flag where the page is cross-origin isolated, otherwise
 * a pair of blob: URLs of this origin, `{ stopToken, liveToken }`, read as an
 * export reads its own (exportStopSignal). Anything else is refused.
 *
 * @returns {(now?: boolean) => boolean}
 */
function requestCancellation(cancellationFlag) {
  if (
    typeof SharedArrayBuffer === 'function' &&
    cancellationFlag instanceof Int32Array &&
    cancellationFlag.length > 0 &&
    cancellationFlag.buffer instanceof SharedArrayBuffer
  ) {
    return () => Atomics.load(cancellationFlag, 0) !== 0;
  }
  const pair = cancellationFlag !== null && typeof cancellationFlag === 'object' &&
    !ArrayBuffer.isView(cancellationFlag) && !Array.isArray(cancellationFlag)
    ? cancellationFlag
    : undefined;
  if (
    pair === undefined ||
    Object.keys(pair).sort().join() !== 'liveToken,stopToken' ||
    ownBlobUrl(pair.stopToken) === undefined ||
    ownBlobUrl(pair.liveToken) === undefined ||
    pair.stopToken === pair.liveToken
  ) {
    throw new Error('Invalid query cancellation flag');
  }
  let stop = requestStops.get(pair);
  if (stop === undefined) {
    // URLs this worker cannot read leave the request to its deadline.
    stop = exportStopSignal(pair.stopToken, pair.liveToken) ?? (() => false);
    requestStops.set(pair, stop);
  }
  return stop;
}

function executeWithProgressHandler(operation, cancellationFlag, timeoutMs = queryTimeout, stopRequested) {
  const cancelled = cancellationFlag === undefined ? undefined : requestCancellation(cancellationFlag);
  const isCancelled = (now = false) => cancelled?.(now) === true || stopRequested?.(now) === true;
  const throwCancellation = () => {
    const error = new Error('Query execution cancelled');
    error.name = 'AbortError';
    throw error;
  };
  // Read at each statement a request runs, so a stop between them counts.
  if (isCancelled(true)) throwCancellation();

  const deadline = Date.now() + timeoutMs;
  let termination;
  db.progress_handler(PROGRESS_HANDLER_INTERVAL, () => {
    if (isCancelled()) {
      termination = 'cancelled';
      return true;
    }
    if (Date.now() < deadline) return false;
    termination = 'timeout';
    return true;
  });

  try {
    return operation();
  } catch (error) {
    if (termination === 'timeout') {
      throw new Error(`Query execution timed out after ${timeoutMs}ms`);
    }
    if (termination === 'cancelled' || isCancelled()) throwCancellation();
    throw error;
  } finally {
    db.progress_handler(null);
  }
}

const EXPORT_STOP_TOKEN_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A blob: URL this worker's origin made, or undefined. */
function ownBlobUrl(token) {
  if (typeof token !== 'string') return undefined;
  const origin = self.location?.origin;
  const prefix = `blob:${origin}/`;
  return typeof origin === 'string' &&
    token.startsWith(prefix) &&
    EXPORT_STOP_TOKEN_PATTERN.test(token.slice(prefix.length))
    ? token
    : undefined;
}

/** Whether a synchronous request can read url now; a revoked one cannot. */
function blobUrlReadable(url) {
  try {
    const request = new XMLHttpRequest();
    request.open('GET', url, false);
    request.send();
    return request.status === 200;
  } catch {
    return false;
  }
}

/**
 * Whether the viewer has stopped an export, for executeWithProgressHandler.
 * A page that is not cross-origin isolated has no SharedArrayBuffer, and this
 * worker reads no message while SQLite steps synchronously. The viewer hands
 * the export a blob: URL of this origin instead and revokes it to stop the
 * export: the check reads that URL synchronously, at most once every
 * EXPORT_STOP_CHECK_INTERVAL_MS (always when called with true), and a revoked
 * URL can no longer be read.
 *
 * The viewer also hands a second URL, liveToken, that it revokes only once
 * the export has ended. When the stop URL cannot be read at the start but the
 * live one can, the viewer stopped the export before this worker reached it.
 * Returns undefined when neither can be read at the start, or when there is no
 * such URL: the export then runs as it does without one.
 *
 * @param {unknown} token
 * @param {unknown} [liveToken]
 * @returns {((now?: boolean) => boolean) | undefined}
 */
function exportStopSignal(token, liveToken) {
  const url = ownBlobUrl(token);
  if (url === undefined || typeof XMLHttpRequest !== 'function') return undefined;
  if (!blobUrlReadable(url)) {
    const live = ownBlobUrl(liveToken);
    return live !== undefined && live !== url && blobUrlReadable(live) ? () => true : undefined;
  }
  let stopped = false;
  let nextCheck = Date.now() + EXPORT_STOP_CHECK_INTERVAL_MS;
  return (now = false) => {
    if (stopped) return true;
    const time = Date.now();
    if (!now && time < nextCheck) return false;
    nextCheck = time + EXPORT_STOP_CHECK_INTERVAL_MS;
    stopped = !blobUrlReadable(url);
    return stopped;
  };
}

/** Whether exportStopSignal can follow this URL, for the viewer to offer Cancel. */
function probeExportStop(token) {
  return exportStopSignal(token) !== undefined;
}

/**
 * Step a read while SQLite refuses every write on the connection. `read` is
 * synchronous, so no other request sees the flag, and callers put the
 * deadline handler inside it so the flag is restored after a timeout.
 */
function readRefusingWrites(read) {
  const queryOnly = Number(db.exec('PRAGMA query_only')[0]?.values[0]?.[0]) === 1;
  if (!queryOnly) db.exec('PRAGMA query_only = ON');
  try {
    return read();
  } finally {
    if (!queryOnly) db.exec('PRAGMA query_only = OFF');
  }
}

/** Step a grid page or count read with writes refused, under PAGE_READ_TIMEOUT_MS. */
function readGridPage(read) {
  return readRefusingWrites(() => executeWithProgressHandler(read, undefined, PAGE_READ_TIMEOUT_MS));
}

/**
 * The bytes of a view preview's response that the page's guard
 * (guardDemoWorkerResponse) refuses: a BLOB longer than
 * MAX_WEBVIEW_BINARY_VALUE_BYTES, or more than
 * MAX_WEBVIEW_AGGREGATE_PAYLOAD_BYTES in all. A preview counts its column
 * names, TEXT values (their UTF-8 bytes, all of which sql.js decodes) and
 * BLOBs as SQLite holds them, before sql.js copies them, and copies nothing
 * once they pass either limit. The guard counts at least as much for the same
 * response: a BLOB as Base64, a TEXT as its JSON text, which keeps every byte
 * (a byte that does not decode becomes a three-byte U+FFFD) except a leading
 * byte-order mark, and a separator for each array item, which makes up for
 * that mark. So a preview refused here is one the guard would refuse.
 */
class PreviewResponseBudget {
  constructor() {
    /** @type {WebviewPayloadLimitError | undefined} */
    this.refusal = undefined;
    this.bytes = 0;
  }

  addBlob(bytes) {
    if (bytes > MAX_WEBVIEW_BINARY_VALUE_BYTES) {
      this.refuse('binary-value', bytes, MAX_WEBVIEW_BINARY_VALUE_BYTES);
    } else {
      this.add(bytes);
    }
  }

  add(bytes) {
    this.bytes += bytes;
    if (this.bytes > MAX_WEBVIEW_AGGREGATE_PAYLOAD_BYTES) {
      this.refuse('aggregate-payload', this.bytes, MAX_WEBVIEW_AGGREGATE_PAYLOAD_BYTES);
    }
  }

  refuse(kind, actualBytes, limitBytes) {
    this.refusal ??= new WebviewPayloadLimitError({
      surface: WEBVIEW_TRANSPORT_SURFACES.demoWorkerResponse,
      kind,
      actualBytes,
      limitBytes
    });
  }

  /**
   * A statement's column names, read as sql.js reads them: up to their NUL.
   * Returns the column count, or undefined without the heap or the statement.
   */
  addColumnNames(module, statement) {
    if (!module || typeof statement !== 'number') return undefined;
    const count = module._sqlite3_column_count(statement);
    for (let column = 0; column < count && !this.refusal; column++) {
      const name = module._sqlite3_column_name(statement, column) >>> 0;
      if (name !== 0) this.add(Math.max(0, module.HEAPU8.indexOf(0, name) - name));
    }
    return count;
  }

  /**
   * The stepped row's first `columns` values, before sql.js copies them, up to
   * the one that passes a limit. Returns false without the heap or the
   * statement.
   */
  addStepValues(module, statement, columns) {
    if (!module || typeof statement !== 'number') return false;
    for (let column = 0; column < columns && !this.refusal; column++) {
      // Only TEXT and BLOB are asked for their bytes: sqlite3_column_bytes
      // would turn a number into text in place.
      const type = module._sqlite3_column_type(statement, column);
      if (type === 3) this.add(module._sqlite3_column_bytes(statement, column));
      else if (type === 4) this.addBlob(module._sqlite3_column_bytes(statement, column));
    }
    return true;
  }

  /** Without the heap: names or values sql.js has copied. */
  addCopied(values, columns) {
    for (let column = 0; column < columns && !this.refusal; column++) {
      const value = values[column];
      if (typeof value === 'string') this.add(value.length);
      else if (value instanceof Uint8Array) this.addBlob(value.byteLength);
    }
  }
}

/**
 * The sql.js module when it exposes its heap and the column accessors the
 * preview budget reads, else undefined. Read on each use: the heap view is
 * replaced when the WebAssembly memory grows.
 */
function previewHeapModule() {
  const module = SQL;
  return module?.HEAPU8 instanceof Uint8Array &&
    typeof module._sqlite3_column_count === 'function' &&
    typeof module._sqlite3_column_name === 'function' &&
    typeof module._sqlite3_column_type === 'function' &&
    typeof module._sqlite3_column_bytes === 'function'
    ? module
    : undefined;
}

function querySingleStatement(sql, cancellationFlag) {
  return readRefusingWrites(() => executeWithProgressHandler(() => {
    const module = previewHeapModule();
    const budget = new PreviewResponseBudget();
    const sourceStatement = prepareSingleStatement(sql);
    let headers;
    let columnCount;
    try {
      const countedColumns = budget.addColumnNames(module, sourceStatement.sqliteExplorerPointer?.());
      headers = budget.refusal ? [] : sourceStatement.getColumnNames();
      if (countedColumns === undefined) budget.addCopied(headers, headers.length);
      columnCount = countedColumns ?? headers.length;
    } finally {
      sourceStatement.free();
    }
    const transportQuery = buildExactNumericTextQuery(sql, columnCount);
    const statement = prepareSingleStatement(transportQuery.sql);
    const pointer = statement.sqliteExplorerPointer?.();
    const sourceRows = [];
    try {
      while (statement.step()) {
        // Rows after the one that passes the response limit are stepped but
        // not copied, so an error in a later row is still the one reported.
        if (budget.refusal) continue;
        const counted = budget.addStepValues(module, pointer, columnCount);
        if (budget.refusal) continue;
        const row = statement.get(null, { useBigInt: true });
        if (!counted) budget.addCopied(row, columnCount);
        sourceRows.push(row);
      }
      if (budget.refusal) throw budget.refusal;
      const { rows, exactIntegerTexts } = normalizeIntegerRowsForTransport(
        sourceRows,
        transportQuery.valueColumnCount
      );
      return { headers, rows, exactIntegerTexts };
    } finally {
      statement.free();
    }
  }, cancellationFlag));
}

function resolveGlobalFilterColumns(columns, globalFilterColumns) {
  if (globalFilterColumns != null) return globalFilterColumns;

  const fallbackColumns = columns ?? [];
  // Only the leading rowid that this worker prepends for table identity is
  // synthetic. An explicitly supplied list may legitimately name a declared
  // column "rowid" and must be trusted verbatim.
  return fallbackColumns[0] === 'rowid' ? fallbackColumns.slice(1) : fallbackColumns;
}

function safeRollbackSavepoint(savepointName, context) {
  try {
    runSingleStatement(`ROLLBACK TO ${savepointName}`);
    runSingleStatement(`RELEASE ${savepointName}`);
  } catch (rollbackError) {
    console.warn(
      `Failed to rollback savepoint (${context}):`,
      getErrorMessage(rollbackError)
    );
  }
}

function rememberClosedCellReadSession(sessionId) {
  closedCellReadSessionIds.add(sessionId);
  while (closedCellReadSessionIds.size > 64) {
    closedCellReadSessionIds.delete(closedCellReadSessionIds.values().next().value);
  }
}

function rollbackAndReleaseCellReadSavepoint(savepointName) {
  runSingleStatement(`ROLLBACK TO ${savepointName}`);
  runSingleStatement(`RELEASE ${savepointName}`);
}

function closeActiveCellReadSession(expectedSessionId) {
  const session = activeCellReadSession;
  if (!session) return false;
  if (expectedSessionId !== undefined && session.sessionId !== expectedSessionId) return false;

  activeCellReadSession = null;
  rememberClosedCellReadSession(session.sessionId);
  if (session.expiryTimer !== undefined) clearTimeout(session.expiryTimer);
  try {
    runSingleStatement(`RELEASE ${session.savepointName}`);
  } catch (releaseError) {
    try {
      rollbackAndReleaseCellReadSavepoint(session.savepointName);
    } catch (rollbackError) {
      // Closing the only connection is the final fail-closed release mechanism:
      // a damaged bracket must never retain a snapshot indefinitely.
      const cleanupErrors = [releaseError, rollbackError];
      try {
        db?.close();
      } catch (closeError) {
        cleanupErrors.push(closeError);
      } finally {
        db = null;
      }
      throw new AggregateError(
        cleanupErrors,
        'Cell read snapshot cleanup failed; the owning web database was closed'
      );
    }
  }
  return true;
}

function scheduleCellReadSessionExpiry(session) {
  if (session.expiryTimer !== undefined) clearTimeout(session.expiryTimer);
  session.expiresAt = Math.min(
    session.absoluteExpiresAt,
    session.lastAccessAt + cellReadSessionIdleTimeoutMs
  );
  session.expiryTimer = setTimeout(() => {
    try {
      closeActiveCellReadSession(session.sessionId);
    } catch (error) {
      console.error('[Worker] Failed to expire cell read session:', getErrorMessage(error));
    }
  }, Math.max(1, session.expiresAt - Date.now()));
}

async function resolveCellReadSqlTarget(target) {
  validateCellReadTarget(target);
  const identity = await resolveTableIdentity(target.table);
  const predicate = buildRecordIdentityPredicate(target.rowId, identity);
  return {
    table: target.table,
    column: target.column,
    predicateSql: predicate.sql,
    predicateParams: predicate.params
  };
}

function buildMainCellMetadataQuery(target) {
  const column = escapeIdentifier(target.column);
  return {
    sql:
      `SELECT typeof(${column}), ` +
      `CASE WHEN ${column} IS NULL THEN 0 ELSE length(CAST(${column} AS BLOB)) END ` +
      `FROM ${escapeMainIdentifier(target.table)} ` +
      `WHERE ${target.predicateSql} LIMIT 2`,
    params: target.predicateParams
  };
}

function buildMainCellChunkQuery(target) {
  const column = escapeIdentifier(target.column);
  return {
    // Offsets are bytes in SQLite's database encoding, so cast before substr.
    sql:
      `SELECT substr(CAST(${column} AS BLOB), ? + 1, ?) ` +
      `FROM ${escapeMainIdentifier(target.table)} ` +
      `WHERE ${target.predicateSql} LIMIT 2`,
    params: target.predicateParams
  };
}

function getCellTextEncoding() {
  return normalizeCellTextEncoding(db.exec('PRAGMA encoding')[0]?.values?.[0]?.[0]);
}

/** Per open database: whether the runtime's cell helpers are callable. */
const cellHelperDatabases = new WeakMap();
/** Per open database: whether the runtime has sqlite_explorer_like_any. */
const likeAnyDatabases = new WeakMap();

/** Whether a global filter can call sqlite_explorer_like_any: the cell helpers' UTF-8 rule, then a probe. */
function likeAnyApplies() {
  if (!cellHelpersApply()) return false;
  let available = likeAnyDatabases.get(db);
  if (available === undefined) {
    try {
      db.exec("SELECT sqlite_explorer_like_any('a', 'A')");
      available = true;
    } catch (error) {
      available = false;
      console.warn("[Worker] The runtime's filter function is unavailable; filters use one LIKE per column:", getErrorMessage(error));
    }
    likeAnyDatabases.set(db, available);
  }
  return available;
}

/** Filters for a page or count, as the extension's engines build them. */
function buildDemoFilterConditions(filters, globalFilter, columns, globalFilterColumns) {
  const globalFilterActive = getActiveFilterValue(globalFilter) !== undefined;
  return buildFilterConditions(
    // An entry without a column name has never filtered anything.
    (filters ?? []).filter(filter => filter.column),
    globalFilter,
    globalFilterActive ? resolveGlobalFilterColumns(columns, globalFilterColumns) : [],
    { likeAny: globalFilterActive && likeAnyApplies() }
  );
}
const cellHelperEncodingLogged = new WeakSet();

/**
 * The cell helpers read TEXT as stored, which is UTF-8 only in a UTF-8
 * database. Missing helpers and another encoding are logged once per database.
 */
function cellHelpersApply(textEncoding) {
  let available = cellHelperDatabases.get(db);
  if (available === undefined) {
    try {
      db.exec('SELECT sqlite_explorer_cell_preview(NULL, 0, 0)');
      available = true;
    } catch (error) {
      available = false;
      console.warn('[Worker] Grid cell helpers are unavailable; table pages use SQL containment:', getErrorMessage(error));
    }
    cellHelperDatabases.set(db, available);
  }
  if (!available) return false;
  const encoding = textEncoding ?? getCellTextEncoding();
  if (encoding === 'utf-8') return true;
  if (!cellHelperEncodingLogged.has(db)) {
    cellHelperEncodingLogged.add(db);
    console.warn(`[Worker] Grid cell helpers read UTF-8 only; this ${encoding} database's table pages use SQL containment`);
  }
  return false;
}

function queryCellMetadata(target, sqlTarget) {
  const query = buildMainCellMetadataQuery(sqlTarget);
  const result = readRefusingWrites(() => executeWithProgressHandler(() => db.exec(
    query.sql,
    normalizeBindParams(query.params),
    { useBigInt: true }
  )));
  return decodeCellMetadata(result[0]?.values ?? [], getCellTextEncoding(), target);
}

async function getCellMetadata(target) {
  if (!db) throw new Error('No database initialized');
  const sqlTarget = await resolveCellReadSqlTarget(target);
  return queryCellMetadata(target, sqlTarget);
}

async function openCellReadSession(target) {
  if (!db) throw new Error('No database initialized');
  if (activeCellReadSession) {
    throw new Error('At most one web cell read session may be open');
  }
  const sqlTarget = await resolveCellReadSqlTarget(target);
  const savepointName = createViewSavepointName('sp_cell_read');
  runSingleStatement(`SAVEPOINT ${savepointName}`);
  try {
    // This first read fixes sql.js's connection snapshot before returning.
    const metadata = queryCellMetadata(target, sqlTarget);
    const now = Date.now();
    const session = {
      sessionId: crypto.randomUUID(),
      target,
      sqlTarget,
      metadata,
      savepointName,
      lastAccessAt: now,
      absoluteExpiresAt: now + cellReadSessionAbsoluteTimeoutMs,
      expiresAt: now + cellReadSessionIdleTimeoutMs,
      expiryTimer: undefined
    };
    activeCellReadSession = session;
    scheduleCellReadSessionExpiry(session);
    return {
      sessionId: session.sessionId,
      metadata,
      expiresAt: session.expiresAt
    };
  } catch (error) {
    try {
      rollbackAndReleaseCellReadSavepoint(savepointName);
    } catch (cleanupError) {
      const cleanupErrors = [error, cleanupError];
      try {
        db?.close();
      } catch (closeError) {
        cleanupErrors.push(closeError);
      } finally {
        db = null;
      }
      throw new AggregateError(
        cleanupErrors,
        'Cell read session open failed; the owning web database was closed'
      );
    }
    throw error;
  }
}

async function readCellChunk(sessionId, byteOffset, maxBytes) {
  validateCellReadWindow(byteOffset, maxBytes);
  const session = activeCellReadSession;
  if (!session || session.sessionId !== sessionId) {
    throw new Error(
      closedCellReadSessionIds.has(sessionId)
        ? `Cell read session ${sessionId} is closed or expired`
        : `Unknown cell read session: ${String(sessionId)}`
    );
  }
  if (Date.now() >= session.expiresAt) {
    closeActiveCellReadSession(sessionId);
    throw new Error(`Cell read session ${sessionId} is closed or expired`);
  }
  const query = buildMainCellChunkQuery(session.sqlTarget);
  const result = readRefusingWrites(() => executeWithProgressHandler(() => db.exec(
    query.sql,
    normalizeBindParams([byteOffset, maxBytes, ...query.params])
  )));
  const rows = result[0]?.values ?? [];
  if (rows.length !== 1) {
    throw new Error(
      rows.length === 0
        ? `Cell ${session.target.table}.${session.target.column} no longer exists in its snapshot`
        : `Cell ${session.target.table}.${session.target.column} matched more than one row`
    );
  }
  const value = rows[0][0];
  const bytes = value === null ? new Uint8Array(0) : value;
  if (!(bytes instanceof Uint8Array)) {
    throw new Error(
      `SQLite returned a non-BLOB chunk for ${session.target.table}.${session.target.column}`
    );
  }
  session.lastAccessAt = Date.now();
  scheduleCellReadSessionExpiry(session);
  return {
    byteOffset,
    bytes: bytes.slice(),
    done: byteOffset + bytes.byteLength >= session.metadata.byteLength
  };
}

async function closeCellReadSession(sessionId) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    throw new Error('Cell read session id is required');
  }
  if (!closeActiveCellReadSession(sessionId) && !closedCellReadSessionIds.has(sessionId)) {
    throw new Error(`Unknown cell read session: ${sessionId}`);
  }
}

function assertCellReadSessionAllowsMethod(targetMethod) {
  if (
    activeCellReadSession &&
    !['readCellChunk', 'closeCellReadSession', 'initializeDatabase'].includes(targetMethod)
  ) {
    throw new Error('A cell read snapshot is active; close it before another database operation');
  }
}

// ============================================================================
// Database Operations
// ============================================================================

/**
 * True for File-like handles posted by the demo page. Duck-typed rather
 * than `instanceof File` so the unit harness can drive this path with a
 * stub File class from outside the worker realm.
 *
 * @param {unknown} candidate
 * @returns {candidate is File}
 */
function isFileLike(candidate) {
  return !!candidate
    && typeof candidate === 'object'
    && typeof (/** @type {File} */ (candidate).slice) === 'function'
    && typeof (/** @type {File} */ (candidate).size) === 'number';
}

/**
 * Host I/O adapter shared by both paged database variants: serves absolute-
 * offset reads of the File through FileReaderSync. Blob.slice clamps overhangs,
 * so reads at EOF come back short — the paged VFS zero-fills and reports
 * the short read to SQLite per the VFS contract. The size is pinned at
 * open time: Chromium invalidates a File snapshot whose backing file
 * changes on disk, making later reads throw, which the VFS surfaces as
 * an I/O error rather than serving torn pages.
 *
 * Reads go through the shared chunked read cache
 * (src/core/chunked-read-cache.ts): the flat FileReaderSync per-call cost
 * dominates per-4KB-page reads, so SQLite's page requests are coalesced
 * into 64KiB host reads. The cache is created per open (this function is
 * called once per initializeDatabase) and dropped with the handle.
 *
 * @param {File} file
 * @param {FileReaderSync} reader
 */
function createFileHostIo(file, reader) {
  const size = file.size;
  const read = createChunkedReadCache((offset, length) => new Uint8Array(
    reader.readAsArrayBuffer(file.slice(offset, offset + length))
  ));
  return {
    size: () => size,
    read
  };
}

/**
 * Resolve optional open-routing limit overrides from the init config.
 * Bounds tuning is compile-time (src/core/paged-open.ts); these exist so
 * tests can exercise the ladder without multi-GB fixtures.
 *
 * @param {Object} config
 * @returns {{pagedThresholdBytes?: number, bufferCeilingBytes?: number}}
 */
function resolveOpenLimits(config) {
  const limits = {};
  if (config.pagedOpenThresholdBytes !== undefined) {
    limits.pagedThresholdBytes = config.pagedOpenThresholdBytes;
  }
  if (config.bufferOpenCeilingBytes !== undefined) {
    limits.bufferCeilingBytes = config.bufferOpenCeilingBytes;
  }
  return limits;
}

/**
 * Resolve the hard merged-image download ceiling. The override is internal
 * test plumbing; production stays pinned to the measured browser ArrayBuffer
 * ceiling and callers cannot raise it beyond that bound.
 *
 * @param {unknown} value
 * @returns {number}
 */
function resolvePagedExportMaxBytes(value) {
  if (value === undefined) return BUFFER_OPEN_CEILING_BYTES;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error('pagedExportMaxBytes must be a positive safe integer');
  }
  if (value > BUFFER_OPEN_CEILING_BYTES) {
    throw new Error(
      `pagedExportMaxBytes must not exceed ${BUFFER_OPEN_CEILING_BYTES} bytes`
    );
  }
  return value;
}

/** Preserve and bound messages from worker, VM, browser, and SQLite realms. */
function getErrorMessage(error) {
  let message = 'Unknown error';
  try {
    message = error
      && typeof error === 'object'
      && typeof error.message === 'string'
      && error.message
      ? error.message
      : String(error);
  } catch {
    // A response still needs a safe scalar when coercion itself is hostile.
  }
  if (!message) message = 'Unknown error';
  if (message.length <= MAX_WORKER_ERROR_MESSAGE_LENGTH) return message;
  return message.slice(0, MAX_WORKER_ERROR_MESSAGE_LENGTH)
    + `... [truncated from ${message.length} characters]`;
}

/**
 * Initialize a new database from binary content or a File handle.
 *
 * @param {string} filename - Display name for the database
 * @param {Object} config - Configuration object
 * @param {Uint8Array} [config.content] - SQLite database binary content
 * @param {File} [config.file] - Database file handle; opens page-on-demand
 *   with a copy-on-write overlay when large and the runtime supports it,
 *   otherwise degrades through read-only paging to the buffer path
 * @param {Uint8Array} [config.wasmBinary] - Optional WASM binary
 * @returns {Promise<Object>} Database handle info
 */
async function initializeDatabase(filename, config) {
  // Close existing database
  closeActiveCellReadSession();
  if (db) {
    db.close();
    db = null;
  }

  queryTimeout = Number.isFinite(config.queryTimeout) && config.queryTimeout > 0
    ? config.queryTimeout
    : DEFAULT_QUERY_TIMEOUT_MS;
  readOnlyMode = config.readOnlyMode === true;
  readOnlyReason = null;
  storageMode = 'memory';
  pagedFileSizeBytes = 0;
  pagedExportMaxBytes = resolvePagedExportMaxBytes(config.pagedExportMaxBytes);
  pagedExactCountMaxFileBytes = resolvePagedExactCountMaxFileBytes(
    config.pagedExactCountMaxFileBytes
  );
  cellReadSessionIdleTimeoutMs = normalizeCellReadTimeout(
    config.cellReadSessionIdleTimeoutMs,
    DEFAULT_CELL_READ_SESSION_IDLE_TIMEOUT_MS
  );
  cellReadSessionAbsoluteTimeoutMs = normalizeCellReadTimeout(
    config.cellReadSessionAbsoluteTimeoutMs,
    DEFAULT_CELL_READ_SESSION_ABSOLUTE_TIMEOUT_MS
  );
  closedCellReadSessionIds.clear();

  // Initialize sql.js with WASM
  if (!SQL) {
    // Load sql.js script
    importScripts(SQL_JS_GLUE_URL);

    // Initialize with WASM binary if provided
    const sqlConfig = { ...SQLJS_SETTINGS };
    if (config.wasmBinary) {
      sqlConfig.wasmBinary = config.wasmBinary;
    } else {
      sqlConfig.locateFile = () => SQL_JS_WASM_URL;
    }
    // The glue makes its module out of the object it is given: each load takes its own.
    sqlJsConfig = { ...sqlConfig };

    // Names and values read back as SQLite holds them, a leading U+FEFF included.
    SQL = await startKeepingByteOrderMarks(globalThis, () => self.initSqlJs(sqlConfig));
    // The runtime's query-plan reader and cell helpers become an automatic
    // extension of every database opened after this call. A build without
    // them still works: each database's probe below then fails.
    const registerRuntime = SQL._sqlite_explorer_register_query_plan;
    const registration = typeof registerRuntime === 'function' ? registerRuntime() : undefined;
    if (registration !== 0) {
      console.warn(
        '[Worker] The sql.js runtime functions did not register:',
        registration === undefined ? 'missing from this build' : `SQLite result code ${registration}`
      );
    }
  }

  // Create the database. A File handle runs the open ladder (WAL sniff,
  // then paged-vs-buffer by size — see src/core/paged-open.ts); inline
  // bytes keep today's buffer path unchanged.
  if (isFileLike(config.file)) {
    storageMode = openDatabaseFromFile(config.file, resolveOpenLimits(config));
  } else if (config.content && config.content.length > 0) {
    db = new SQL.Database(config.content);
  } else {
    // Create empty database
    db = new SQL.Database();
  }
  defineStatistics(db);
  if (readOnlyMode) {
    // Defense in depth for every current and future RPC path. Public mutators
    // still fail early with operation-specific errors, while SQLite itself
    // refuses an accidentally unguarded write on this connection. Read-only
    // paged databases are additionally immutable at the VFS level.
    db.run('PRAGMA query_only = ON');
  }

  return {
    operations: {},
    isReadOnly: readOnlyMode,
    storage: storageMode,
    ...(readOnlyReason ? { readOnlyReason } : {})
  };
}

/**
 * Open a database from a File handle, choosing between the paged
 * (page-on-demand, writable when supported) and buffer (in-memory) paths.
 *
 * Sets the module-level `db`, and widens `readOnlyMode` when the chosen
 * path is a read-only one (read-only paged fallback, or WAL-marked above
 * the paged threshold). Writable paging is preferred for an editable open;
 * failure degrades to read-only openPaged, then re-enters the ladder with
 * paging unavailable. Oversized files therefore fail with one clear message
 * instead of an opaque reader error or a doomed multi-GB allocation.
 *
 * @param {File} file
 * @param {{pagedThresholdBytes?: number, bufferCeilingBytes?: number}} limits
 * @returns {'paged' | 'memory'} storage mode actually opened
 */
function openDatabaseFromFile(file, limits) {
  const reader = new FileReaderSync();
  const header = new Uint8Array(
    reader.readAsArrayBuffer(file.slice(0, SQLITE_HEADER_PROBE_BYTES))
  );
  const canOpenPagedWritable = !readOnlyMode
    && typeof SQL.Database.openPagedWritable === 'function';
  const canOpenPagedReadOnly = typeof SQL.Database.openPaged === 'function';
  const input = {
    sizeBytes: file.size,
    walMarked: isWalMarkedHeader(header),
    pagedAvailable: canOpenPagedWritable || canOpenPagedReadOnly
  };

  let plan = decideOpenPlan(input, limits);
  let pagedFailure = null;
  if (plan.mode === 'paged') {
    const writablePagedMaxBytes = Math.min(
      pagedExportMaxBytes,
      limits.bufferCeilingBytes ?? BUFFER_OPEN_CEILING_BYTES
    );
    const exceedsWritableSaveLimit = file.size > writablePagedMaxBytes;
    const forcedReadOnlyReason = !readOnlyMode && exceedsWritableSaveLimit
      ? `This database exceeds the ${writablePagedMaxBytes}-byte browser save limit ` +
        'and is open read-only so edits cannot be stranded. Use the desktop extension ' +
        'to edit and save it.'
      : null;
    // Both VFS variants use exactly the same guarded/cached reader. The
    // writable fork layers changed pages in host memory; base reads remain
    // pinned to the File snapshot captured above.
    const hostIo = createFileHostIo(file, reader);
    const failures = [];
    if (canOpenPagedWritable && !exceedsWritableSaveLimit) {
      try {
        db = SQL.Database.openPagedWritable(hostIo);
        pagedFileSizeBytes = file.size;
        return 'paged';
      } catch (error) {
        const message = getErrorMessage(error);
        failures.push(`writable paged open failed: ${message}`);
        db = null;
      }
    }
    if (canOpenPagedReadOnly) {
      try {
        db = SQL.Database.openPaged(hostIo);
        readOnlyMode = true;
        // Download is the demo's only persistence path. Publish the notice only
        // after the read-only fallback actually wins; a safe buffer fallback may
        // still remain available under test-configured limits.
        readOnlyReason = forcedReadOnlyReason;
        pagedFileSizeBytes = file.size;
        return 'paged';
      } catch (error) {
        const message = getErrorMessage(error);
        failures.push(`read-only paged open failed: ${message}`);
        db = null;
      }
    }
    // Fall back exactly as if paging were absent; keep the causes for the
    // oversized-rejection message below.
    pagedFailure = failures.length > 0 ? new Error(failures.join('; ')) : null;
    plan = decideOpenPlan({ ...input, pagedAvailable: false }, limits);
  }
  if (plan.mode === 'reject') {
    throw new Error(
      pagedFailure
        ? `${plan.message} (paged open failed: ${pagedFailure.message})`
        : plan.message
    );
  }
  db = new SQL.Database(new Uint8Array(reader.readAsArrayBuffer(file)));
  if (plan.readOnly) readOnlyMode = true;
  return 'memory';
}

/**
 * Execute a SQL query and return results.
 *
 * @param {string} sql - SQL statement to execute
 * @param {Array} [params] - Bound parameters
 * @returns {Promise<Array>} Array of result sets
 */
async function runQuery(sql, params = [], cancellationFlag) {
  if (!db) throw new Error('No database initialized');
  if (readOnlyMode) {
    // This low-level test/debug RPC accepts arbitrary SQL, so there is no safe
    // statement-level capability distinction to infer in JavaScript.
    throw new Error('Ad hoc SQL execution is unavailable because the database is read-only');
  }

  try {
    const run = () => executeWithProgressHandler(
      () => db.exec(sql, params),
      cancellationFlag
    );
    const results = isReadStatement(sql) ? readRefusingWrites(run) : run();

    // Convert to our result format
    return results.map(result => ({
      headers: result.columns,
      rows: result.values
    }));
  } catch (error) {
    throw error;
  }
}

/** Browser SQL workspace: one read query, with the extension's transport limits. */
async function executeReadQuery(sql, parameterText = '[]', cancellationFlag) {
  if (!db) throw new Error('No database initialized');
  if (typeof sql !== 'string' || typeof parameterText !== 'string') {
    throw new TypeError('SQL and parameter JSON must be strings');
  }
  const params = parseQueryParameters(parameterText);
  const prepared = prepareReadQuery(sql, params);
  if (params.length !== prepared.parameterCount) {
    throw new Error(`Expected ${prepared.parameterCount} positional parameters.`);
  }
  const metadataView = `query_columns_${crypto.randomUUID().replace(/-/g, '')}`;
  const queryOnly = Number(db.exec('PRAGMA query_only')[0]?.values[0]?.[0]) === 1;
  let createdMetadataView = false;
  let headers;
  try {
    // Match the WASM engine: TEMP metadata DDL needs query_only lifted, but no
    // user query is stepped and no await occurs before the guard is restored.
    if (queryOnly) runSingleStatement('PRAGMA query_only = OFF');
    headers = executeWithProgressHandler(() => {
      runSingleStatement(`CREATE TEMP VIEW "${metadataView}" AS ${prepared.metadataSql}`);
      createdMetadataView = true;
      // Bound database-controlled labels before extracting them into JavaScript.
      const names = (db.exec(
        "SELECT substr(name, 1, 4097) FROM pragma.pragma_table_info(?, 'temp') ORDER BY cid LIMIT ?",
        [metadataView, SQL_MAX_COLUMNS + 1]
      )[0]?.values ?? []).map(row => String(row[0]));
      if (!names.length || names.length > SQL_MAX_COLUMNS) throw new Error('Queries support 1 to 128 result columns.');
      if (names.some(header => header.length > 4096)) throw new Error('Result column labels must be at most 4096 characters.');
      return names;
    }, cancellationFlag);
  } finally {
    try { if (createdMetadataView) runSingleStatement(`DROP VIEW temp."${metadataView}"`); }
    finally {
      if (queryOnly) {
        try { runSingleStatement('PRAGMA query_only = ON'); }
        catch (error) {
          const failedDatabase = db;
          db = null;
          failedDatabase.close();
          throw error;
        }
      }
    }
  }
  // Match the WASM engine: query_only makes SQLite refuse every write, nested
  // statements included. Hold it around the user's statement only and restore
  // it outside the deadline.
  if (!queryOnly) runSingleStatement('PRAGMA query_only = ON');
  try {
    return executeWithProgressHandler(() => {
      const transport = buildReadTransport(prepared.sql, headers.length);
      const statement = prepareSingleStatement(transport.sql);
      try {
        statement.bind(prepared.params);
        const rows = [];
        while (rows.length <= SQL_RESULT_ROWS && statement.step()) {
          rows.push(statement.get(null, { useBigInt: true }));
        }
        return decodeReadTransport(headers, rows, transport);
      } finally { statement.free(); }
    }, cancellationFlag);
  } finally {
    if (!queryOnly) runSingleStatement('PRAGMA query_only = OFF');
  }
}

/**
 * Export the database to binary.
 *
 * @param {string} _name - Database name (ignored, uses 'main')
 * @returns {Promise<Uint8Array>} Binary database content
 */
async function exportDatabase(_name) {
  if (!db) throw new Error('No database initialized');
  const writablePaged = storageMode === 'paged' && !readOnlyMode;
  if (storageMode === 'paged' && readOnlyMode) {
    throw new Error(
      'paged databases are read-only snapshots; export() is only available ' +
      'on openPagedWritable instances'
    );
  }
  const limitError = () => new Error(
    'Cannot download this page-on-demand database: the merged image would ' +
    `exceed the ${pagedExportMaxBytes}-byte browser memory limit. Saving ` +
    'materializes the complete database in memory; use the desktop extension ' +
    'or reduce the database size.'
  );
  if (writablePaged && pagedFileSizeBytes > pagedExportMaxBytes) {
    throw limitError();
  }

  // A writable page-on-demand database is never in WAL mode.
  const walMode = !writablePaged && db.exec('PRAGMA journal_mode')[0]?.values[0]?.[0] === 'wal';
  let exported;
  try {
    exported = db.export();
    // sql.js exports through the backup API and marks the copy as a
    // rollback-journal file; download a WAL database in WAL mode, as the
    // extension's save writes it.
    if (walMode && exported.length >= 20) {
      exported[18] = 2;
      exported[19] = 2;
    }
  } catch (error) {
    const message = getErrorMessage(error);
    if (writablePaged && /transaction is open|while a transaction/i.test(message)) {
      throw new Error(
        'Cannot save while a database transaction is open; retry after the edit completes.',
        { cause: error }
      );
    }
    throw error;
  }
  // Inserts can grow the merged image beyond the snapshotted base size. This
  // post-check cannot undo the allocation, but it prevents another oversized
  // transfer/Blob allocation and keeps the external limit exact.
  if (writablePaged && exported.byteLength > pagedExportMaxBytes) {
    throw limitError();
  }
  return exported;
}

/**
 * Export a table to various formats (CSV, JSON, SQL).
 * The worker RPC is request/response only: it cannot progressively transfer a
 * download. Keep the honest bounded fallback explicit by refusing a worst-case
 * source/output estimate above 16 MiB, then return small assembly chunks rather
 * than one monolithic string. The desktop extension owns genuinely streamed
 * exports.
 *
 * @param {Object} dbParams - Database parameters with 'table' property
 * @param {Array<string>} columns - Columns to export
 * @param {Object} _dbOptions - Database options (unused)
 * @param {Object} _tableStore - Table store (unused)
 * @param {Object} exportOptions - Export options including 'format'
 * @param {Object} [extras] - `stopToken`: the URL the viewer revokes to stop
 *   the export, `liveToken`: the URL it revokes once the export has ended
 *   (exportStopSignal)
 * @returns {Promise<Object>} Export result with contentChunks and filename
 */
async function exportTable(dbParams, columns, _dbOptions, _tableStore, exportOptions = {}, extras) {
  if (!db) throw new Error('No database initialized');

  const table = dbParams?.table;
  if (!table) throw new Error('No table specified');

  const { format = 'csv', header = true, includeTableName = true, rowIds = null } = exportOptions;
  if (!['csv', 'json', 'sql', 'excel'].includes(format)) {
    throw new Error(`Unsupported export format: ${format}`);
  }
  let predicateChunks = [{ sql: '', params: [] }];

  // Filter by rowIds if specified
  if (rowIds && rowIds.length > 0) {
    const identity = await resolveTableIdentity(table);
    if (rowIds.some(isPrimaryKeyRecordId) && !rowIds.every(isPrimaryKeyRecordId)) {
      throw new Error('Cannot mix rowid and primary-key row identities');
    }
    const seen = new Set();
    const uniqueRowIds = [];
    for (const rowId of rowIds) {
      const normalized = identity.kind === 'rowid' ? validateRowId(rowId) : rowId;
      const key = String(normalized);
      if (seen.has(key)) continue;
      seen.add(key);
      uniqueRowIds.push(normalized);
    }
    predicateChunks = buildRecordIdentityPredicateChunks(uniqueRowIds, identity);
  }

  const requestedColumns = columns && columns.length > 0
    ? columns
    : getExportProjectionColumns(table);
  const selectedColumns = format === 'sql'
    ? await withoutGeneratedColumns(table, requestedColumns)
    : requestedColumns;
  if (selectedColumns.length > SQLITE_MAX_RESULT_COLUMNS) {
    throw new Error(`Cannot export more than ${SQLITE_MAX_RESULT_COLUMNS} columns`);
  }
  const includeBlobBytes = format !== 'csv' && format !== 'excel';
  // One ASCII envelope per source column stays within SQLite's 2,000-result-
  // column ceiling while preserving exact INTEGER and raw TEXT/BLOB bytes.
  const projection = selectedColumns.map((column, index) => {
    const identifier = escapeIdentifier(column);
    const storageClass = `typeof(${identifier})`;
    const byteLength = `octet_length(${identifier})`;
    return (
      `CASE ${storageClass} ` +
      `WHEN 'null' THEN 'n:0:' ` +
      `WHEN 'integer' THEN 'i:0:' || CAST(${identifier} AS TEXT) ` +
      // SQLite writes a REAL -0.0 as 0.0. atan2(-0.0, -1) is -pi where
      // atan2(0.0, -1) is pi; the zero test keeps it off every other value.
      `WHEN 'real' THEN 'r:0:' || CASE WHEN ${identifier} = 0 AND atan2(${identifier}, -1.0) < 0 ` +
      `THEN '-0.0' ELSE printf('%!.17g', ${identifier}) END ` +
      `WHEN 'text' THEN 't:' || CAST(${byteLength} AS TEXT) || ':' || ` +
      `hex(CAST(${identifier} AS BLOB)) ` +
      `WHEN 'blob' THEN 'b:' || CAST(${byteLength} AS TEXT) || ':' || ` +
      (includeBlobBytes ? `hex(${identifier}) ` : `'' `) +
      `END AS ${escapeIdentifier(`__export_cell_${index}`)}`
    );
  }).join(', ');
  // Both scans read the object under the progress handler with no deadline,
  // so a slow export still completes while the viewer can stop one at any
  // point, also inside a single step.
  const stopRequested = exportStopSignal(extras?.stopToken, extras?.liveToken);
  const readForExport = read => readRefusingWrites(
    () => executeWithProgressHandler(read, undefined, Infinity, stopRequested)
  );
  const savepointName = createViewSavepointName('sp_export_rows');
  runSingleStatement(`SAVEPOINT ${savepointName}`);
  let rawRows = [];
  try {
    let estimatedBytes = 1024;
    for (const predicate of predicateChunks) {
      const whereSql = predicate.sql ? ` WHERE ${predicate.sql}` : '';
      estimatedBytes += readForExport(() => estimateWebDemoExportBytes(
        table,
        selectedColumns,
        whereSql,
        predicate.params,
        format
      ));
      if (!Number.isSafeInteger(estimatedBytes) || estimatedBytes > WEB_DEMO_EXPORT_MAX_BYTES) {
        throw webDemoExportLimitError();
      }
    }
    for (const predicate of predicateChunks) {
      const whereSql = predicate.sql ? ` WHERE ${predicate.sql}` : '';
      const results = readForExport(() => db.exec(
        `SELECT ${projection} FROM ${escapeMainIdentifier(table)}${whereSql}`,
        predicate.params
      ));
      if (results.length > 0) {
        rawRows.push(...results[0].values);
      }
    }
    runSingleStatement(`RELEASE ${savepointName}`);
  } catch (error) {
    safeRollbackSavepoint(savepointName, 'exportTable');
    throw error;
  }

  const headers = selectedColumns;
  const textEncoding = normalizeCellTextEncoding(
    db.exec('PRAGMA encoding')[0]?.values?.[0]?.[0]
  );
  const rows = rawRows.map((row, rowIndex) => {
    if (row.length !== selectedColumns.length) {
      throw new Error(
        `SQLite returned ${row.length} packed export cells for row ${rowIndex}; ` +
        `expected ${selectedColumns.length}`
      );
    }
    return selectedColumns.map((column, index) => parseWebDemoExportCell(
      table,
      column,
      row[index],
      includeBlobBytes,
      textEncoding
    ));
  });

  const output = new WebDemoExportChunkCollector();
  let mimeType = 'text/plain';
  let filename = `${table}.${format}`;

  switch (format) {
    case 'csv':
      exportToCsv(headers, rows, header, output);
      mimeType = 'text/csv';
      break;
    case 'json':
      exportToJson(headers, rows, output);
      mimeType = 'application/json';
      break;
    case 'sql':
      exportToSql(table, headers, rows, includeTableName, output);
      mimeType = 'text/sql';
      break;
    case 'excel':
      // CSV after a byte order mark, as the extension writes it: Excel reads a
      // CSV file without one in the system's code page.
      output.append('\uFEFF');
      exportToCsv(headers, rows, header, output, true);
      mimeType = 'text/csv';
      filename = `${table}.csv`;
      break;
  }

  const contentChunks = output.finish();
  // A stop that came after the last check of the reads still keeps the file
  // from being downloaded.
  if (stopRequested?.(true) === true) {
    const error = new Error('Query execution cancelled');
    error.name = 'AbortError';
    throw error;
  }
  return { contentChunks, filename, mimeType };
}

function webDemoExportLimitError() {
  return new Error(
    `Web demo exports are limited to ${WEB_DEMO_EXPORT_LIMIT_DESCRIPTION} because ` +
    'the worker RPC cannot stream downloads; use the desktop extension for larger exports.'
  );
}

function getExportProjectionColumns(table) {
  const statement = db.prepare(`SELECT * FROM ${escapeMainIdentifier(table)} LIMIT 0`);
  try {
    return statement.getColumnNames();
  } finally {
    statement.free();
  }
}

// SQLite refuses an INSERT that names a VIRTUAL or STORED generated column, so
// SQL exports list only the other columns, as sqlite3's .dump does; loading
// the file recomputes the generated values.
async function withoutGeneratedColumns(table, columns) {
  const generated = new Set(
    (await getTableInfo(table))
      .filter(column => column.isGenerated)
      .map(column => foldSqliteIdentifier(column.identifier))
  );
  const insertable = columns.filter(column => !generated.has(foldSqliteIdentifier(column)));
  if (insertable.length === 0) {
    throw new Error(
      `Cannot export ${table} as SQL: every selected column is generated, and SQLite ` +
      'computes generated values itself. Select at least one other column.'
    );
  }
  return insertable;
}

function decodeWebDemoExportHex(payload, expectedBytes, context) {
  if (payload.length !== expectedBytes * 2 || /[^0-9a-f]/i.test(payload)) {
    throw new Error(`SQLite returned invalid packed bytes for ${context}`);
  }
  const bytes = new Uint8Array(expectedBytes);
  for (let index = 0; index < expectedBytes; index++) {
    bytes[index] = Number.parseInt(payload.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}

function parseWebDemoExportCell(
  table,
  column,
  packed,
  includeBlobBytes,
  textEncoding
) {
  const context = `${table}.${column}`;
  if (typeof packed !== 'string') {
    throw new Error(`SQLite returned an invalid packed export cell for ${context}`);
  }
  const firstSeparator = packed.indexOf(':');
  const secondSeparator = packed.indexOf(':', firstSeparator + 1);
  if (firstSeparator !== 1 || secondSeparator < 0) {
    throw new Error(`SQLite returned malformed packed export metadata for ${context}`);
  }
  const storageCode = packed[0];
  const lengthText = packed.slice(firstSeparator + 1, secondSeparator);
  if (!/^(?:0|[1-9][0-9]*)$/.test(lengthText)) {
    throw new Error(`SQLite returned an unsafe byte length for ${context}`);
  }
  const byteLength = Number(lengthText);
  if (!Number.isSafeInteger(byteLength)) {
    throw new Error(`SQLite returned an unsafe byte length for ${context}`);
  }
  const payload = packed.slice(secondSeparator + 1);
  const storageClass = storageCode === 'n'
    ? 'null'
    : storageCode === 'i'
      ? 'integer'
      : storageCode === 'r'
        ? 'real'
        : storageCode === 't'
          ? 'text'
          : storageCode === 'b'
            ? 'blob'
            : null;
  if (!storageClass) {
    throw new Error(`SQLite returned an invalid storage class for ${context}`);
  }
  if (['null', 'integer', 'real'].includes(storageClass) && byteLength !== 0) {
    throw new Error(`SQLite returned invalid scalar byte metadata for ${context}`);
  }

  if (storageClass === 'null') {
    if (payload !== '') throw new Error(`SQLite returned a value for NULL cell ${context}`);
    return { storageClass, value: null };
  }
  if (storageClass === 'integer') {
    try {
      if (BigInt(payload).toString() !== payload) throw new Error();
    } catch {
      throw new Error(`SQLite returned non-canonical INTEGER text for ${context}`);
    }
    return { storageClass, value: payload };
  }
  if (storageClass === 'real') {
    const value = payload === 'Inf'
      ? Number.POSITIVE_INFINITY
      : payload === '-Inf'
        ? Number.NEGATIVE_INFINITY
        : Number(payload);
    if (Number.isNaN(value)) {
      throw new Error(`SQLite returned invalid REAL text for ${context}`);
    }
    return { storageClass, value };
  }
  if (storageClass === 'blob' && !includeBlobBytes) {
    if (payload !== '') throw new Error(`SQLite returned unexpected BLOB bytes for ${context}`);
    return { storageClass, value: null };
  }

  const bytes = decodeWebDemoExportHex(payload, byteLength, context);
  if (storageClass === 'blob') return { storageClass, value: bytes };
  try {
    return {
      storageClass,
      value: new TextDecoder(textEncoding, { fatal: true, ignoreBOM: true }).decode(bytes)
    };
  } catch {
    return {
      storageClass,
      value: bytes,
      unrepresentableTextBytes: bytes,
      textEncoding
    };
  }
}

function buildBalancedSqlSum(expressions) {
  if (expressions.length === 0) return '0';
  let level = expressions;
  while (level.length > 1) {
    const next = [];
    for (let index = 0; index < level.length; index += 2) {
      next.push(index + 1 < level.length
        ? `(${level[index]} + ${level[index + 1]})`
        : level[index]);
    }
    level = next;
  }
  return level[0];
}

function estimateWebDemoExportBytes(table, columns, whereSql, params, format) {
  // A left-deep `a + b + ...` exceeds SQLite's expression-depth limit on wide
  // tables. A balanced sum keeps the estimate in one snapshot-consistent scan.
  const estimateCells = buildBalancedSqlSum(columns.map(column => {
    const identifier = escapeIdentifier(column);
    const blobBytes = `length(${identifier})`;
    const blobEstimate = format === 'csv' || format === 'excel'
      ? '64'
      : format === 'json'
        ? `((${blobBytes} + 2) / 3) * 4 + 64`
        : `${blobBytes} * 2 + 64`;
    return `CASE typeof(${identifier}) ` +
      `WHEN 'text' THEN length(CAST(${identifier} AS BLOB)) * 6 + 64 ` +
      `WHEN 'blob' THEN ${blobEstimate} ELSE 64 END`;
  }));
  const result = db.exec(
    `SELECT COUNT(*), COALESCE(SUM(${estimateCells}), 0) ` +
    `FROM ${escapeMainIdentifier(table)}${whereSql}`,
    params
  );
  const row = result[0]?.values?.[0] ?? [0, 0];
  const rowCount = Number(row[0]);
  const estimatedBytes = Number(row[1]) + rowCount * 128;
  if (!Number.isSafeInteger(estimatedBytes) || estimatedBytes < 0) {
    throw webDemoExportLimitError();
  }
  return estimatedBytes;
}

function utf8ByteLength(value) {
  let bytes = 0;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && index + 1 < value.length) {
      const low = value.charCodeAt(index + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        bytes += 4;
        index++;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

class WebDemoExportChunkCollector {
  constructor() {
    this.chunks = [];
    this.pending = '';
    this.outputBytes = 0;
  }

  append(value) {
    this.outputBytes += utf8ByteLength(value);
    if (!Number.isSafeInteger(this.outputBytes) || this.outputBytes > WEB_DEMO_EXPORT_MAX_BYTES) {
      throw webDemoExportLimitError();
    }

    let offset = 0;
    while (offset < value.length) {
      let take = Math.min(
        WEB_DEMO_EXPORT_CHUNK_CHARS - this.pending.length,
        value.length - offset
      );
      const boundary = offset + take;
      if (
        boundary < value.length &&
        take > 0 &&
        value.charCodeAt(boundary - 1) >= 0xd800 &&
        value.charCodeAt(boundary - 1) <= 0xdbff &&
        value.charCodeAt(boundary) >= 0xdc00 &&
        value.charCodeAt(boundary) <= 0xdfff
      ) {
        take--;
      }
      if (take === 0) {
        this.flush();
        continue;
      }
      this.pending += value.slice(offset, offset + take);
      offset += take;
      if (this.pending.length >= WEB_DEMO_EXPORT_CHUNK_CHARS) this.flush();
    }
  }

  flush() {
    if (this.pending.length > 0) {
      this.chunks.push(this.pending);
      this.pending = '';
    }
  }

  finish() {
    this.flush();
    return this.chunks;
  }
}

/**
 * Convert data to CSV format; `excel` for the Excel format (see
 * guardExcelFieldText in export-encoding.ts).
 */
function exportToCsv(headers, rows, includeHeader, output, excel = false) {
  let wroteLine = false;
  const writeLine = cells => {
    if (wroteLine) output.append('\n');
    // A record of one empty field is written as "": as a blank line it would
    // be no record at all to CSV readers at the end of the file, and to many
    // readers anywhere. For the first record see encodeCsvFirstRecord in
    // export-encoding.ts.
    output.append((wroteLine ? cells.join(',') : encodeCsvFirstRecord(cells)) || '""');
    wroteLine = true;
  };
  if (includeHeader) {
    writeLine(headers.map(value => encodeCsvExportCell({
      storageClass: 'text',
      value
    }, excel)));
  }
  for (const row of rows) {
    const cells = row.map(cell => encodeCsvExportCell(cell, excel));
    for (let index = 1; excel && index < row.length; index++) {
      if (quotesExcelTextField(row[0], row[index])) cells[index] = quotedCsvField(cells[index]);
    }
    writeLine(cells);
  }
}

/**
 * Convert data to JSON format.
 */
function exportToJson(headers, rows, output) {
  output.append('[');
  for (let rowIndex = 0; rowIndex < rows.length; rowIndex++) {
    const row = rows[rowIndex];
    const obj = Object.create(null);
    for (let i = 0; i < headers.length; i++) {
      obj[headers[i]] = row[i];
    }
    output.append(rowIndex === 0 ? '\n' : ',\n');
    const keys = Object.keys(obj);
    if (keys.length === 0) {
      output.append('  {}');
      continue;
    }
    output.append('  {\n');
    keys.forEach((key, keyIndex) => {
      if (keyIndex > 0) output.append(',\n');
      output.append(`    ${JSON.stringify(key)}: ${encodeJsonExportCell(obj[key])}`);
    });
    output.append('\n  }');
  }
  output.append(rows.length === 0 ? ']' : '\n]');
}

/**
 * Convert data to SQL INSERT statements.
 */
function exportToSql(table, headers, rows, includeTableName, output) {
  const tableName = includeTableName ? escapeIdentifier(table) : '"table_name"';
  const columnList = headers.map(escapeIdentifier).join(', ');

  rows.forEach((row, rowIndex) => {
    const values = row.map(encodeSqlExportCell).join(', ');
    if (rowIndex > 0) output.append('\n');
    output.append(`INSERT INTO ${tableName} (${columnList}) VALUES (${values});`);
  });
}

async function findTableIdentity(table) {
  const metadata = db.exec(
    `SELECT "type", "wr" FROM pragma.pragma_table_list ` +
    `WHERE "schema" = 'main' AND "name" = ? LIMIT 1`,
    [table]
  );
  if ((metadata[0]?.values.length ?? 0) === 0) return undefined;
  const kind = classifyTableIdentity(metadata[0].values[0][0], metadata[0].values[0][1]);
  if (!kind) return undefined;
  if (kind === 'rowid') return { kind: 'rowid' };
  const columns = primaryKeyColumnsFromTableInfo(await getTableInfo(table));
  if (columns.length === 0) {
    throw new Error(`WITHOUT ROWID table ${table} has no declared primary key`);
  }
  return { kind: 'primaryKey', columns };
}

async function resolveTableIdentity(table) {
  const identity = await findTableIdentity(table);
  if (!identity) throw new Error(`Table not found: ${table}`);
  if (identity.kind === 'rowid') {
    const authority = db.exec(ROWID_TABLE_AUTHORITY_SQL, [table, table]);
    if ((authority[0]?.values.length ?? 0) !== 1) {
      throw new Error(
        `Table ${table} is read-only because a declared "rowid" column ` +
        `shadows SQLite's intrinsic row identity`
      );
    }
  }
  return identity;
}

function unresolvableTriggeredPrimaryKeyUpdateError(table) {
  return new Error(
    `An UPDATE trigger changed or removed the primary-key identity in ${table}; ` +
    'the edit was rolled back because SQLite Explorer cannot safely identify the resulting row.'
  );
}

function readPrimaryKeyRecordId(table, identity, predicate, missingRowError) {
  const result = db.exec(
    `SELECT ${buildByteFaithfulPrimaryKeyProjection(identity)} ` +
    `FROM ${escapeMainIdentifier(table)} WHERE ${predicate.sql} LIMIT 2`,
    normalizeBindParams(predicate.params),
    { useBigInt: true }
  );
  const rows = result[0]?.values ?? [];
  if (rows.length === 0) {
    throw missingRowError ?? new Error(`Updated row in ${table} no longer exists`);
  }
  if (rows.length !== 1) {
    throw new Error(`Primary-key identity for ${table} matched more than one row`);
  }
  return encodeByteFaithfulPrimaryKeyRecordId(
    identity,
    rows[0],
    normalizeCellTextEncoding(db.exec('PRAGMA encoding')[0]?.values?.[0]?.[0]),
    `Cannot resolve updated identity in ${table}`
  );
}

function readRowIdAliasColumn(table) {
  const result = db.exec(ROWID_ALIAS_COLUMN_SQL, [table]);
  return parseRowIdAliasColumn(result[0]?.values ?? [], table);
}

function buildMainDeleteTriggerProbeSql(table) {
  return `EXPLAIN DELETE FROM ${escapeMainIdentifier(table)} WHERE 0`;
}

/** Refuses triggers; returns whether an ON UPDATE SET NULL or SET DEFAULT action can change other rows. */
function assertUpdateHasNoTargetTableTriggerWrites(
  table,
  columns,
  hasIntrinsicRowId = true
) {
  const rootPageResult = db.exec(
    MAIN_TABLE_ROOT_PAGE_SQL,
    normalizeBindParams([table]),
    { useBigInt: true }
  );
  const rootPage = parseMainTableRootPage(
    rootPageResult[0]?.values ?? [],
    table
  );
  const result = db.exec(
    buildUpdateTriggerProbeSql(table, columns, hasIntrinsicRowId),
    normalizeBindParams(hasIntrinsicRowId ? [0] : []),
    { useBigInt: true }
  );
  return assertNoApplicableUpdateTriggerTargetWrites(
    table,
    rootPage,
    result[0]?.values ?? [],
    hasIntrinsicRowId ? 'rowid' : 'primary-key'
  ).setsChildKeys;
}

/** Refuses triggers; for DELETE, returns whether a foreign-key action can change other rows. */
function assertMutationHasNoUntrackedPrograms(operation, table, columns = []) {
  const sql = operation === 'INSERT'
    ? buildInsertTriggerProbeSql(table, columns)
    : buildMainDeleteTriggerProbeSql(table);
  const result = db.exec(sql, [], { useBigInt: true });
  return assertNoUntrackedMutationPrograms(operation, table, result[0]?.values ?? []);
}

function readTotalChanges() {
  return parseTotalChanges(db.exec('SELECT total_changes()', undefined, { useBigInt: true })[0]?.values?.[0]?.[0]);
}

function readUpdatedRowId(
  table,
  aliasColumn,
  previousRowId,
  updatedColumn,
  updatedValue
) {
  const aliasWasUpdated = aliasColumn !== undefined
    && updatedColumn !== undefined
    && sqliteIdentifiersEqual(aliasColumn, updatedColumn);
  const predicateColumn = aliasWasUpdated ? escapeIdentifier(aliasColumn) : 'rowid';
  const candidate = aliasWasUpdated ? updatedValue : previousRowId;
  const result = executeWithProgressHandler(() => db.exec(
    `SELECT CAST(rowid AS TEXT) FROM ${escapeMainIdentifier(table)} ` +
    `WHERE ${predicateColumn} = ? LIMIT 2`,
    normalizeBindParams([candidate ?? null]),
    { useBigInt: true }
  ), undefined, EDIT_STATEMENT_TIMEOUT_MS);
  const rows = result[0]?.values ?? [];
  if (rows.length === 0) throw unresolvableTriggeredRowIdUpdateError(table);
  if (rows.length !== 1) {
    throw new Error(`Rowid identity for ${table} matched more than one row`);
  }
  return validateRowId(rows[0][0]);
}

function applyJsonPatchValue(currentValue, patch) {
  const patchText = typeof patch === 'string' ? patch : JSON.stringify(patch);
  const value = db.exec(
    `SELECT json_patch(COALESCE(?, '{}'), ?)`,
    normalizeBindParams([currentValue, patchText])
  )[0]?.values?.[0]?.[0];
  if (typeof value !== 'string') {
    throw new Error('SQLite returned an invalid json_patch result');
  }
  return value;
}

function updateRowIdAliasCellBatchWithinSavepoint(
  table,
  aliasColumn,
  updates,
  editLimitBytes,
  isHistoryReplay
) {
  const textEncoding = getCellTextEncoding();
  const updatesByRow = new Map();
  for (const update of updates) {
    const rowId = validateRowId(update.rowId);
    const rowUpdates = updatesByRow.get(rowId) ?? [];
    rowUpdates.push({ ...update, rowId });
    updatesByRow.set(rowId, rowUpdates);
  }

  const results = [];
  for (const [rowId, rowUpdates] of updatesByRow) {
    const columns = [...new Set(rowUpdates.map(update => update.column))];
    if (columns.length !== rowUpdates.length) {
      throw new Error(`Batch update for ${table} contains the same column more than once`);
    }
    const current = db.exec(
      `SELECT ${columns.map(buildStoredCellStateProjection).join(', ')} ` +
      `FROM ${escapeMainIdentifier(table)} WHERE rowid = ? LIMIT 2`,
      normalizeBindParams([rowId]),
      { useBigInt: true }
    )[0];
    if ((current?.values.length ?? 0) !== 1) {
      throw new Error(`Cannot update ${table}: row identity no longer exists`);
    }

    const preparedUpdates = rowUpdates.map((update, index) => {
      const priorState = parseStoredCellState(
        current.values[0][index * 2],
        current.values[0][index * 2 + 1],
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
        ? applyJsonPatchValue(priorValue, prepared.value)
        : prepared.value;
      if (!isHistoryReplay && prepared.operation === 'json_patch') {
        assertCellValueWithinEditLimit(storedValue, editLimitBytes);
      }
      return { update, priorValue, priorState, prepared, storedValue };
    });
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
        : bindPlaceholder(preparedUpdate.storedValue);
      db.run(
        `UPDATE OR ABORT ${escapeMainIdentifier(table)} SET ${escapedColumn} = ${expression} ` +
        'WHERE rowid = ?',
        normalizeBindParams([storedBindValue, newRowId])
      );
      const changes = db.exec('SELECT changes()')[0]?.values?.[0]?.[0];
      if (changes !== 1) {
        throw new Error(`Cannot update ${table}: row identity no longer exists`);
      }
      newRowId = readUpdatedRowId(
        table,
        aliasColumn,
        newRowId,
        preparedUpdate.update.column,
        preparedUpdate.storedValue
      );
    }
    const post = db.exec(
      `SELECT ${columns.map(buildStoredCellStateProjection).join(', ')} ` +
      `FROM ${escapeMainIdentifier(table)} WHERE rowid = ? LIMIT 2`,
      normalizeBindParams([newRowId]),
      { useBigInt: true }
    )[0];
    if ((post?.values.length ?? 0) !== 1) {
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
          post.values[0][index * 2],
          post.values[0][index * 2 + 1],
          `${table}.${preparedUpdate.update.column}`,
          { textEncoding }
        ),
        operation: preparedUpdate.prepared.operation
      });
    }
  }
  return results;
}

/**
 * Fetch table data with pagination and filtering.
 *
 * @param {string} table - Table name
 * @param {Object} options - Query options
 * @returns {Promise<Object>} Result set with headers and rows
 */
async function fetchTableData(table, options = {}) {
  if (!db) throw new Error('No database initialized');

  options = normalizeTablePageOptions(options, 1000);

  const {
    columns = null,
    offset,
    limit,
    orderBy = null,
    orderDir = 'ASC',
    filters = [],
    globalFilter = '',
    globalFilterColumns = null
  } = options;

  let projectionColumns = columns;
  let effectiveOrderBy = orderBy;
  let identityOrderBy = null;
  let primaryKeyContext;
  let tableIdentity;
  let isRowIdTable = false;
  let rowIdTableType;
  if (columns?.[0]?.toLowerCase() === 'rowid') {
    tableIdentity = await findTableIdentity(table);
    if (tableIdentity?.kind === 'primaryKey') {
      const identity = tableIdentity;
      const visibleColumns = columns.slice(1);
      const hiddenPrimaryKeyColumns = identity.columns
        .map(column => column.identifier)
        .filter(column => !visibleColumns.includes(column));
      projectionColumns = [...visibleColumns, ...hiddenPrimaryKeyColumns];
      primaryKeyContext = { identity, visibleColumns };
      if (ordersBySyntheticRowId({ ...options, columns })) {
        effectiveOrderBy = null;
        identityOrderBy = identity.columns.map(column => column.identifier);
      }
    } else if (tableIdentity?.kind === 'rowid') {
      // Keyset seeks and anchors require an unshadowed intrinsic rowid; a
      // declared rowid/_rowid_/oid column would make "rowid" nullable,
      // non-unique table data. The demo owns a private in-memory database,
      // so this early read matches the fetch below.
      const authority = db.exec(ROWID_TABLE_AUTHORITY_SQL, [table, table]);
      isRowIdTable = (authority[0]?.values.length ?? 0) > 0;
      rowIdTableType = authority[0]?.values[0]?.[0];
    }
  }
  const keysetIdentity = tableIdentity?.kind === 'primaryKey'
    ? tableIdentity
    : (isRowIdTable ? tableIdentity : undefined);
  const keysetKey = computeKeysetKey(options, keysetIdentity);
  const keysetTag = keysetKey ? computeKeysetQueryTag(table, options) : undefined;
  const keysetPlan = keysetKey ? resolveKeysetPlan(table, options, keysetIdentity) : undefined;

  const splitSyntheticRowId = isRowIdTable
    && projectionColumns?.[0]?.toLowerCase() === 'rowid'
    && projectionColumns.length > SQLITE_MAX_RESULT_COLUMNS;
  const valueProjectionColumns = splitSyntheticRowId
    ? projectionColumns.slice(1)
    : projectionColumns;

  // Build column list - if columns specified, use them; otherwise SELECT *
  let columnList;
  if (valueProjectionColumns && valueProjectionColumns.length > 0) {
    columnList = valueProjectionColumns.map(escapeIdentifier).join(', ');
  } else {
    columnList = '*';
  }

  // Build WHERE clause from filters array and globalFilter
  const { conditions: whereClauses, params: filterParams } = buildDemoFilterConditions(
    filters, globalFilter, columns, globalFilterColumns
  );
  let params;

  const buildPageQuery = (selectListSql, rowIdLookupSelectListSql) => {
    if (keysetPlan) {
      // Validated seek: the shared assembly owns WHERE, ORDER BY, and LIMIT so
      // this worker cannot drift from the extension engines. Any invalid or
      // stale request resolved to no plan and takes the unchanged path below.
      return assembleKeysetSelect({
        selectListSql,
        escapedTable: escapeMainIdentifier(table),
        whereClauses,
        filterParams,
        plan: keysetPlan,
        rowIdLookupSelectListSql
      });
    }

    const whereSql = whereClauses.length > 0 ? ` WHERE ${whereClauses.join(' AND ')}` : '';
    let querySql = `SELECT ${selectListSql} FROM ${escapeMainIdentifier(table)}${whereSql}`;

    // Add ordering. One total order for both paths: an anchorable query's
    // OFFSET fallback adopts the exact keyset ORDER BY (full key columns,
    // key direction) so keyset and OFFSET pages interleave in one session
    // without skips or duplicates. keysetKey is gated on the early authority
    // read above, so shadowed-rowid tables and views keep the pre-keyset SQL
    // byte-identical.
    const fallbackOrder = keysetFallbackOrder(keysetKey, keysetPlan);
    const orderedColumns = fallbackOrder
      ? fallbackOrder.orderByColumns
      : (identityOrderBy ?? (effectiveOrderBy ? [effectiveOrderBy] : []));
    const direction = fallbackOrder
      ? fallbackOrder.orderDir
      : (orderDir === 'DESC' ? 'DESC' : 'ASC');
    const pageSql = ` LIMIT ${parseInt(limit, 10)} OFFSET ${parseInt(offset, 10)}`;
    if (rowIdLookupSelectListSql !== undefined && rowIdLookupApplies(orderedColumns)) {
      return {
        sql: buildRowIdLookupSelect({
          selectListSql: rowIdLookupSelectListSql,
          escapedTable: escapeMainIdentifier(table),
          whereSql,
          keyColumns: orderedColumns,
          innerDirection: direction,
          outerDirection: direction,
          pageSql
        }),
        params: filterParams
      };
    }
    if (orderedColumns.length > 0) {
      // Key members order under their key collations, as in buildSelectQuery.
      const keyCollations = primaryKeyCollations(tableIdentity);
      querySql += ` ORDER BY ${orderedColumns
        .map(column => `${keyColumnOrderSql(column, keyCollations.get(column))} ${direction}`)
        .join(', ')}`;
    }

    // Add pagination
    querySql += pageSql;
    return { sql: querySql, params: filterParams };
  };
  // An ordinary rowid table's sorted page sorts only its keys and reads its
  // rows by rowid, as the extension's engines do (buildRowIdLookupSelect).
  // A virtual table need not serve rowid IN without a scan.
  const rowIdLookup = isRowIdTable && rowIdTableType !== 'virtual';
  const lookupColumn = column => `${ROW_ID_LOOKUP_ROW}.${escapeIdentifier(column)}`;
  const lookupColumnList = !rowIdLookup ? undefined
    : columnList === '*' ? `${ROW_ID_LOOKUP_ROW}.*`
      : valueProjectionColumns.map(lookupColumn).join(', ');
  const { sql, params: pageParams } = buildPageQuery(columnList, lookupColumnList);
  params = pageParams;
  const rowIdQuery = splitSyntheticRowId
    ? buildPageQuery(escapeIdentifier('rowid'), rowIdLookup ? lookupColumn('rowid') : undefined)
    : undefined;

  const sourceStatement = db.prepare(sql, params);
  const valueHeaders = sourceStatement.getColumnNames();
  const headers = splitSyntheticRowId ? ['rowid', ...valueHeaders] : valueHeaders;
  sourceStatement.free();
  const requestedCellLimit = Number.isSafeInteger(options.maxInlineCellBytes)
    && options.maxInlineCellBytes > 0
    ? options.maxInlineCellBytes
    : DEFAULT_MAX_INLINE_CELL_BYTES;
  const requestedPageLimit = Number.isSafeInteger(options.maxPageResponseBytes)
    && options.maxPageResponseBytes > 0
    ? options.maxPageResponseBytes
    : DEFAULT_MAX_PAGE_RESPONSE_BYTES;
  const containmentOptions = {
    limit: parseInt(limit, 10),
    maxInlineCellBytes: Math.min(DEFAULT_MAX_INLINE_CELL_BYTES, requestedCellLimit),
    maxPageResponseBytes: Math.min(DEFAULT_MAX_PAGE_RESPONSE_BYTES, requestedPageLimit)
  };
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
    ? getCellTextEncoding()
    : undefined;
  const containmentQuery = buildCellContainmentQuery(
    sql,
    valueHeaders.length,
    containmentOptions,
    containmentRawTextColumnIndices,
    cellHelpersApply(textEncoding) ? 'checked' : 'blob',
    true,
    true
  );
  const transportQuery = containmentQuery.numericTransport;
  const results = readGridPage(() => db.exec(transportQuery.sql, params, { useBigInt: true }));
  const valueSourceRows = mergeCellContainmentMetadataRows(
    results[0]?.values ?? [],
    undefined,
    containmentQuery
  );
  const rowIdResults = rowIdQuery
    ? readGridPage(() => db.exec(rowIdQuery.sql, rowIdQuery.params, { useBigInt: true }))
    : undefined;
  const rowIdRows = rowIdResults?.[0]?.values;
  if (rowIdRows && rowIdRows.length !== valueSourceRows.length) {
    throw new Error('Synthetic rowid companion row count does not match the value page');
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
  // The demo owns a private in-memory database, so no external process can
  // commit between the source read and this authority/companion work. The
  // early keyset-eligibility read above may have settled isRowIdTable already.
  if (
    !isRowIdTable
    && (needsRowIdCompanions || needsExactRowIdIdentity)
    && sourceRows.length > 0
  ) {
    const authority = db.exec(ROWID_TABLE_AUTHORITY_SQL, [table, table]);
    isRowIdTable = (authority[0]?.values.length ?? 0) > 0;
  }
  if (isRowIdTable && needsRowIdCompanions) {
    for (const query of buildRowIdExactRealTextQueries(
      table,
      headers,
      sourceRows.map(row => row[0])
    )) {
      const result = readGridPage(() => db.exec(query.sql, query.params, { useBigInt: true }));
      companionResults.push({ query, rows: result[0]?.values ?? [] });
    }
  }
  const companionExactTexts = collectRowIdExactRealTexts(sourceRows, companionResults);
  const normalized = normalizeIntegerRowsForTransport(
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
    containmentOptions.maxPageResponseBytes,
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
  const shadowedRowId = tableIdentity?.kind === 'rowid'
    && hasRowIdShape
    && !isRowIdTable
    ? remapShadowedRowIdContainment({
        rows,
        oversizedCells,
        exactIntegerTexts,
        rowOffset: parseInt(offset, 10)
      })
    : undefined;
  const remapped = primaryKeyContext && textEncoding
    ? remapPrimaryKeyContainment({
        identity: primaryKeyContext.identity,
        sourceColumns: headers,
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
        rowOffset: parseInt(offset, 10)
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
  // Anchors come from the exact source rows (BigInt-preserving, display order)
  // so every OFFSET or keyset page re-anchors itself.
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
    return {
      headers: ['rowid', ...primaryKeyContext.visibleColumns],
      rows: remapped.rows,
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
}

/**
 * Count rows in a table.
 *
 * @param {string} table - Table name
 * @param {Object} options - Query options
 * @returns {Promise<{count: number, isExact: boolean}>} Exact count or safe upper bound
 */
async function fetchTableCount(table, options = {}) {
  if (!db) throw new Error('No database initialized');

  const {
    columns = [],
    filters = [],
    globalFilter = '',
    globalFilterColumns = null
  } = options;

  let sql = `SELECT COUNT(*) FROM ${escapeMainIdentifier(table)}`;

  // Build WHERE clause from filters array and globalFilter
  const { conditions: whereClauses, params } = buildDemoFilterConditions(
    filters, globalFilter, columns, globalFilterColumns
  );

  if (whereClauses.length > 0) {
    sql += ` WHERE ${whereClauses.join(' AND ')}`;
  }

  // Shared paged count policy (src/core/paged-count.ts, also consumed by
  // the desktop WASM engine): large paged opens answer unfiltered counts
  // without a complete b-tree scan. A full scan through per-page host
  // callbacks takes minutes on a large file and holds every queued RPC behind
  // it; the progress handler ends it at the deadline (the bundled build calls
  // it from OP_Count too), which leaves no count. Filtered counts stay exact.
  const countPolicyInput = {
    storage: storageMode,
    filtered: whereClauses.length > 0,
    // Stage the cheap size/filter decision before paying for authority.
    authorityConfirmedRowIdTable: true,
    pagedFileSizeBytes,
    exactCountMaxFileBytes: pagedExactCountMaxFileBytes
  };
  if (shouldAnswerCountWithUpperBound(countPolicyInput)) {
    let authorityConfirmedRowIdTable = false;
    try {
      const authority = db.exec(ROWID_TABLE_AUTHORITY_SQL, [table, table]);
      authorityConfirmedRowIdTable = (authority[0]?.values.length ?? 0) > 0;
      if (shouldAnswerCountWithUpperBound({
        ...countPolicyInput,
        authorityConfirmedRowIdTable
      })) {
        const upperBound = readGridPage(() => db.exec(buildCountUpperBoundSql(table)));
        const resolvedUpperBound = resolveCountUpperBound(upperBound[0]?.values?.[0]);
        if (resolvedUpperBound !== undefined) {
          return { count: resolvedUpperBound, isExact: false };
        }
      }
    } catch {
      // A failed rowid shortcut may still be a WITHOUT ROWID table below.
    }

    if (!authorityConfirmedRowIdTable) {
      let withoutRowIdTable = false;
      try {
        const metadata = db.exec(WITHOUT_ROWID_TABLE_SQL, [table]);
        withoutRowIdTable = (metadata[0]?.values.length ?? 0) > 0;
      } catch {
        // Preserve exact semantics for views and relations we cannot classify.
      }
      if (withoutRowIdTable) {
        try {
          const probe = db.exec(
            buildCappedCountProbeSql(table),
            [PAGED_COUNT_PROBE_MAX_ROWS + 1]
          );
          const resolved = resolveCappedCount(
            probe[0]?.values?.[0]?.[0],
            pagedFileSizeBytes
          );
          if (resolved) return resolved;
        } catch {
          // Never trade a failed bounded probe for the full scan.
        }
        return {
          count: resolveFileSizeRowUpperBound(pagedFileSizeBytes),
          isExact: false
        };
      }
    }
  }

  const results = readGridPage(() => db.exec(sql, params));

  if (results.length === 0 || results[0].values.length === 0) {
    return { count: 0, isExact: true };
  }

  return { count: results[0].values[0][0], isExact: true };
}

/**
 * Fetch database schema (tables, views, indexes).
 *
 * @returns {Promise<Object>} Schema snapshot
 */
async function fetchSchema() {
  if (!db) throw new Error('No database initialized');

  // Get tables
  // Note: Property names must match VS Code extension format (identifier, parentTable, etc.)
  const tablesResult = db.exec(`
    SELECT name FROM sqlite_master
    WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
    ORDER BY name
  `);
  const identityResult = db.exec(TABLE_IDENTITY_METADATA_SQL);
  const identities = buildTableIdentityMap(identityResult[0]?.values || []);
  // sql.js has every module whose shadow tables SQLite names, so it lists them as 'shadow'.
  const shadowReasons = shadowTablesOf(identityResult[0]?.values || []).reasons;
  const tables = (tablesResult[0]?.values || []).map(row => {
    const identifier = row[0];
    const identity = identities.get(identifier);
    if (!identity) throw new Error(`Table not found: ${identifier}`);
    const readOnlyReason = shadowReasons.get(identifier);
    return { identifier, identity, ...(readOnlyReason ? { readOnlyReason } : {}) };
  });

  // Get views
  const viewsResult = db.exec(`
    SELECT name FROM sqlite_master
    WHERE type = 'view'
    ORDER BY name
  `);
  const views = (viewsResult[0]?.values || []).map(row => ({ identifier: row[0] }));

  // Get indexes
  const indexesResult = db.exec(`
    SELECT name, tbl_name FROM sqlite_master
    WHERE type = 'index' AND name NOT LIKE 'sqlite_%'
    ORDER BY name
  `);
  const indexes = (indexesResult[0]?.values || []).map(row => ({
    identifier: row[0],
    parentTable: row[1]
  }));

  return { tables, views, indexes };
}

/**
 * Get column information for a table.
 *
 * @param {string} table - Table name
 * @returns {Promise<Array>} Column metadata
 */
async function getTableInfo(table) {
  if (!db) throw new Error('No database initialized');

  const results = db.exec(TABLE_XINFO_WITH_ROWID_ALIAS_SQL, [table]);

  if (results.length === 0) {
    return [];
  }

  // Property names must match VS Code extension format
  return results[0].values
    .filter(row => Number(row[6] ?? 0) !== 1)
    .map(row => ({
      ordinal: row[0],
      identifier: row[1],
      declaredType: row[2],
      isRequired: row[3],
      defaultExpression: row[4],
      primaryKeyPosition: row[5],
      isGenerated: Number(row[6] ?? 0) === 2 || Number(row[6] ?? 0) === 3,
      isRowidAlias: Number(row[7] ?? 0) === 1,
      ...(typeof row[8] === 'string' ? { primaryKeyCollation: row[8] } : {})
    }));
}

// Row-history columns, as getInsertableColumnNames in the WASM engine: no
// generated columns, and no FTS command, docid or rank column.
function getInsertableColumnNames(table) {
  const result = db.exec(
    'SELECT name FROM pragma.pragma_table_xinfo(?1) WHERE hidden NOT IN (2, 3) ' +
    "AND NOT (hidden = 1 AND (name = ?1 COLLATE NOCASE OR name COLLATE NOCASE IN ('docid', 'rank')) " +
    'AND EXISTS (SELECT 1 FROM pragma.pragma_table_xinfo(?1) WHERE hidden = 1 AND name = ?1 COLLATE NOCASE)) ' +
    'ORDER BY cid',
    [table]
  );
  return (result[0]?.values ?? []).map(row => {
    if (typeof row[0] !== 'string') {
      throw new Error(`SQLite returned invalid column metadata for ${table}`);
    }
    return row[0];
  });
}

function readRowHistorySnapshot(table, identity, rowId, insertableColumns) {
  const textEncoding = getCellTextEncoding();
  const predicate = buildRecordIdentityPredicate(rowId, identity);
  const projections = insertableColumns.map(buildStoredCellStateProjection);
  const result = db.exec(
    `SELECT ${projections.join(', ') || '1'} ` +
    `FROM ${escapeMainIdentifier(table)} WHERE ${predicate.sql} LIMIT 2`,
    normalizeBindParams(predicate.params),
    { useBigInt: true }
  )[0];
  const rows = result?.values ?? [];
  if (rows.length !== 1) throw new RowHistoryConflictError(table);
  const states = insertableColumns.map((column, index) => parseStoredCellState(
    rows[0][index * 2],
    rows[0][index * 2 + 1],
    `${table}.${column}`,
    { textEncoding }
  ));
  return {
    rowId,
    row: Object.fromEntries(insertableColumns.map((column, index) => [
      column,
      states[index].rawTextBytes ?? states[index].value
    ])),
    storageClasses: insertableColumns.map((column, index) => ({
      column,
      storageClass: states[index].storageClass
    }))
  };
}

function assertRowHistoryFitsUndoBudget(
  table,
  identity,
  rowId,
  insertableColumns,
  maxUndoSnapshotBytes
) {
  if (maxUndoSnapshotBytes === undefined) return;
  const predicate = buildRecordIdentityPredicate(rowId, identity);
  const valueColumns = deleteSnapshotValueColumns(
    insertableColumns,
    identity.kind === 'rowid'
  );
  const query = buildDeleteSnapshotSizeQuery(table, valueColumns, predicate);
  const result = db.exec(
    query.sql,
    normalizeBindParams(query.params),
    { useBigInt: true }
  )[0]?.values?.[0];
  const size = parseDeleteSnapshotSizeRow(result);
  assertDeleteSnapshotFitsUndoBudget({
    table,
    insertableColumns,
    includeSyntheticRowId: identity.kind === 'rowid',
    rowIds: [rowId],
    rowCount: size.rowCount,
    valueBytes: size.valueBytes,
    maxSnapshotBytes: maxUndoSnapshotBytes,
    operation: 'Insert'
  });
}

function captureInsertedRowHistory(table, identity, rowId, maxUndoSnapshotBytes) {
  const insertableColumns = getInsertableColumnNames(table);
  const predicate = buildRecordIdentityPredicate(rowId, identity);
  assertDeleteSnapshotFitsWebTransport(
    table,
    [rowId],
    insertableColumns,
    [predicate]
  );
  assertRowHistoryFitsUndoBudget(
    table,
    identity,
    rowId,
    insertableColumns,
    maxUndoSnapshotBytes
  );
  return readRowHistorySnapshot(table, identity, rowId, insertableColumns);
}

/**
 * Get current pragma values.
 *
 * @returns {Promise<Object>} Pragma key-value pairs
 */
async function getPragmas() {
  if (!db) throw new Error('No database initialized');

  const pragmas = {};
  const pragmaNames = [
    'foreign_keys',
    'journal_mode',
    'synchronous',
    'cache_size',
    'locking_mode',
    'temp_store',
    'encoding',
    'auto_vacuum'
  ];

  for (const name of pragmaNames) {
    try {
      const results = db.exec(`PRAGMA ${name}`);
      if (results.length > 0 && results[0].values.length > 0) {
        pragmas[name] = results[0].values[0][0];
      }
    } catch (e) {
      // Pragma not supported
    }
  }

  return pragmas;
}

/**
 * Set a pragma value.
 *
 * @param {string} pragma - Pragma name
 * @param {*} value - Pragma value
 */
async function setPragma(pragma, value) {
  if (!db) throw new Error('No database initialized');
  assertWritableMutation('Pragma updates');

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

  let sql;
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

  runSingleStatement(sql);
}

/**
 * Update a cell value.
 *
 * @param {string} table - Table name
 * @param {string|number} rowId - Row ID (rowid)
 * @param {string} column - Column name
 * @param {*} value - New value
 */
async function updateCell(
  table,
  rowId,
  column,
  value,
  _originalValue,
  maxEditValueBytes,
  historyReplayToken
) {
  const isHistoryReplay = historyReplayToken === HISTORY_REPLAY_EDIT_TOKEN;
  // An edit's whole number past int32 stores INTEGER, as in the extension.
  if (!isHistoryReplay) value = bindableIntegerValue(value);
  const enforcePriorPolicy = !isHistoryReplay && maxEditValueBytes !== undefined;
  const editLimitBytes = isHistoryReplay
    ? 0
    : assertCellValuesWithinEditLimit([value], maxEditValueBytes);
  assertMutableRecordId(rowId);
  if (!db) throw new Error('No database initialized');
  assertWritableMutation('Cell updates');

  if (isPrimaryKeyRecordId(rowId)) {
    const outcomes = await updateCellBatch(table, [{
      rowId,
      column,
      value,
      operation: 'set'
    }], undefined, maxEditValueBytes, historyReplayToken);
    return outcomes[0]?.newRowId ?? rowId;
  }

  const rowIdValue = validateRowId(rowId);
  const identity = await resolveTableIdentity(table);
  if (identity.kind !== 'rowid') {
    throw new Error(`Rowid identity cannot target WITHOUT ROWID table ${table}`);
  }
  const savepointName = createViewSavepointName('sp_update_rowid_cell');
  runSingleStatement(`SAVEPOINT ${savepointName}`);
  try {
    const rowIdAliasColumn = readRowIdAliasColumn(table);
    const setsChildKeys = assertUpdateHasNoTargetTableTriggerWrites(table, [column]);
    const changesBefore = setsChildKeys ? readTotalChanges() : 0;
    const escapedColumn = escapeIdentifier(column);
    // Every edit write in this worker says OR ABORT, as the extension's do. It
    // overrides a schema ON CONFLICT clause: REPLACE would delete a colliding
    // row history never saw, IGNORE would skip a write reported as done. The
    // shared trigger probes compile the same OR ABORT.
    executeWithProgressHandler(() => db.run(
      `UPDATE OR ABORT ${escapeMainIdentifier(table)} SET ${escapedColumn} = ` +
      `${bindPlaceholder(value)} WHERE rowid = ?` +
      (enforcePriorPolicy
        ? ` AND NOT (typeof(${escapedColumn}) IN ('text', 'blob') ` +
          `AND length(CAST(${escapedColumn} AS BLOB)) > ?)`
        : ''),
      normalizeBindParams(
        enforcePriorPolicy ? [value, rowIdValue, editLimitBytes] : [value, rowIdValue]
      )
    ), undefined, EDIT_STATEMENT_TIMEOUT_MS);
    const changes = db.exec('SELECT changes()')[0]?.values?.[0]?.[0];
    if (changes !== 1) {
      if (enforcePriorPolicy) {
        const metadata = await getCellMetadata({ table, rowId: rowIdValue, column });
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
      throw new Error(`Cannot update ${table}.${column}: row ${rowId} no longer exists`);
    }
    const newRowId = readUpdatedRowId(
      table,
      rowIdAliasColumn,
      rowIdValue,
      column,
      value
    );
    if (setsChildKeys) assertUpdateChangedOnlyItsRows(table, changesBefore, readTotalChanges(), changes, 1);
    runSingleStatement(`RELEASE ${savepointName}`);
    return newRowId;
  } catch (error) {
    safeRollbackSavepoint(savepointName, 'updateCell');
    throw error;
  }
}

/** Exact-metadata compare-and-set that never selects the previous cell value. */
async function replaceOversizedCell(
  table,
  rowId,
  column,
  value,
  expected,
  maxEditValueBytes
) {
  const editLimitBytes = assertCellValuesWithinEditLimit(
    [value],
    maxEditValueBytes
  );
  assertOversizedCellReplacementExpectation(expected, editLimitBytes);
  assertMutableRecordId(rowId);
  if (!db) throw new Error('No database initialized');
  assertWritableMutation('Oversized cell replacement');

  const identity = await resolveTableIdentity(table);
  const predicate = buildRecordIdentityPredicate(rowId, identity);
  const escapedColumn = escapeIdentifier(column);
  const applyGuardedUpdate = () => {
    executeWithProgressHandler(() => db.run(
      `UPDATE OR ABORT ${escapeMainIdentifier(table)} SET ${escapedColumn} = ${bindPlaceholder(value)} ` +
      `WHERE ${predicate.sql} AND typeof(${escapedColumn}) = ? ` +
      `AND length(CAST(${escapedColumn} AS BLOB)) = ?`,
      normalizeBindParams([
        value,
        ...predicate.params,
        expected.storageClass,
        expected.byteLength
      ])
    ), undefined, EDIT_STATEMENT_TIMEOUT_MS);
    const changes = db.exec('SELECT changes()')[0]?.values?.[0]?.[0];
    if (changes !== 1) throw new Error(OVERSIZED_CELL_REPLACEMENT_CONFLICT_MESSAGE);
    if (identity.kind === 'rowid') {
      return readUpdatedRowId(
        table,
        readRowIdAliasColumn(table),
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
    return readPrimaryKeyRecordId(
      table,
      identity,
      buildRecordIdentityPredicate(candidateId, identity, keyIndex >= 0 ? [column] : []),
      unresolvableTriggeredPrimaryKeyUpdateError(table)
    );
  };

  const savepointName = createViewSavepointName('sp_replace_oversized_cell');
  runSingleStatement(`SAVEPOINT ${savepointName}`);
  try {
    const setsChildKeys = assertUpdateHasNoTargetTableTriggerWrites(
      table,
      [column],
      identity.kind === 'rowid'
    );
    const changesBefore = setsChildKeys ? readTotalChanges() : 0;
    const newRowId = applyGuardedUpdate();
    // Its one UPDATE changed exactly its own row.
    if (setsChildKeys) assertUpdateChangedOnlyItsRows(table, changesBefore, readTotalChanges(), 1, 1);
    runSingleStatement(`RELEASE ${savepointName}`);
    return newRowId;
  } catch (error) {
    safeRollbackSavepoint(savepointName, 'replaceOversizedCell');
    throw error;
  }
}

/**
 * Insert a new row.
 *
 * @param {string} table - Table name
 * @param {Object} data - Column-value pairs
 * @returns {Promise<number>} Inserted row ID
 */
async function insertRowInternal(
  table,
  data,
  maxEditValueBytes,
  historyReplayToken,
  captureHistory,
  maxUndoSnapshotBytes
) {
  if (!db) throw new Error('No database initialized');
  assertWritableMutation('Row insertion');
  if (historyReplayToken !== HISTORY_REPLAY_EDIT_TOKEN) {
    data = Object.fromEntries(Object.entries(data).map(([column, value]) => [column, bindableIntegerValue(value)]));
    assertCellValuesWithinEditLimit(Object.values(data), maxEditValueBytes);
  }

  const columns = Object.keys(data);
  const values = Object.values(data);
  const identity = await resolveTableIdentity(table);

  let insertSql;

  if (columns.length === 0) {
    insertSql = `INSERT OR ABORT INTO ${escapeMainIdentifier(table)} DEFAULT VALUES`;
  } else {
    const columnList = columns.map(escapeIdentifier).join(', ');
    const placeholders = values.map(bindPlaceholder).join(', ');

    insertSql = `INSERT OR ABORT INTO ${escapeMainIdentifier(table)} (${columnList}) VALUES (${placeholders})`;
  }

  if (identity.kind === 'primaryKey') {
    const savepointName = createViewSavepointName('sp_insert_pk_row');
    runSingleStatement(`SAVEPOINT ${savepointName}`);
    try {
      assertMutationHasNoUntrackedPrograms('INSERT', table, columns);
      const statement = db.prepare(
        `${insertSql} RETURNING ` +
        buildByteFaithfulPrimaryKeyProjection(identity),
        normalizeBindParams(values)
      );
      let row;
      try {
        if (!statement.step()) {
          throw new Error(`Insert into ${table} did not return a primary-key identity`);
        }
        row = statement.get(null, { useBigInt: true });
        if (!row || statement.step()) {
          throw new Error(`Insert into ${table} did not return exactly one primary-key identity`);
        }
      } finally {
        statement.free();
      }
      const candidateId = encodeByteFaithfulPrimaryKeyRecordId(
        identity,
        row,
        normalizeCellTextEncoding(db.exec('PRAGMA encoding')[0]?.values?.[0]?.[0]),
        `Cannot insert into ${table}`
      );
      const rowId = readPrimaryKeyRecordId(
        table,
        identity,
        buildRecordIdentityPredicate(candidateId, identity)
      );
      const result = captureHistory
        ? captureInsertedRowHistory(table, identity, rowId, maxUndoSnapshotBytes)
        : rowId;
      runSingleStatement(`RELEASE ${savepointName}`);
      return result;
    } catch (error) {
      safeRollbackSavepoint(savepointName, 'insertPrimaryKeyRow');
      throw error;
    }
  }

  const savepointName = createViewSavepointName('sp_insert_rowid_row');
  runSingleStatement(`SAVEPOINT ${savepointName}`);
  try {
    assertMutationHasNoUntrackedPrograms('INSERT', table, columns);
    executeWithProgressHandler(() => db.run(insertSql, normalizeBindParams(values)), undefined, EDIT_STATEMENT_TIMEOUT_MS);
    const metadata = db.exec(
      'SELECT changes(), CAST(last_insert_rowid() AS TEXT)'
    )[0]?.values?.[0];
    if (!metadata || Number(metadata[0]) !== 1) {
      throw new Error(`Insert into ${table} did not create exactly one row`);
    }
    const rowId = validateRowId(metadata[1]);
    const predicate = buildRecordIdentityPredicate(rowId, identity);
    const current = executeWithProgressHandler(() => db.exec(
      `SELECT 1 FROM ${escapeMainIdentifier(table)} WHERE ${predicate.sql} LIMIT 2`,
      normalizeBindParams(predicate.params)
    ), undefined, EDIT_STATEMENT_TIMEOUT_MS)[0];
    if ((current?.values.length ?? 0) !== 1) {
      throw new Error(
        `Insert into ${table} did not leave one addressable row; the insert was rolled back`
      );
    }
    const result = captureHistory
      ? captureInsertedRowHistory(table, identity, rowId, maxUndoSnapshotBytes)
      : rowId;
    runSingleStatement(`RELEASE ${savepointName}`);
    return result;
  } catch (error) {
    safeRollbackSavepoint(savepointName, 'insertRowIdRow');
    throw error;
  }
}

async function insertRow(table, data, maxEditValueBytes, historyReplayToken) {
  return insertRowInternal(
    table,
    data,
    maxEditValueBytes,
    historyReplayToken,
    false
  );
}

async function insertRowWithHistory(
  table,
  data,
  maxEditValueBytes,
  maxUndoSnapshotBytes
) {
  return insertRowInternal(
    table,
    data,
    maxEditValueBytes,
    undefined,
    true,
    maxUndoSnapshotBytes
  );
}

const DELETE_SNAPSHOT_PREFLIGHT_COLUMN_CHUNK_SIZE = 64;

function readDeleteSnapshotPreflightInteger(value, label) {
  const normalized = typeof value === 'bigint' ? Number(value) : value;
  if (!Number.isSafeInteger(normalized) || normalized < 0) {
    throw new Error(`Demo delete snapshot ${label} exceeds the web transport safety bound`);
  }
  return normalized;
}

function deleteSnapshotValueEstimateSql(column) {
  const escaped = escapeIdentifier(column);
  // JSON can escape one source TEXT byte as six ASCII bytes. Raw worker BLOBs
  // are budgeted as their eventual base64 representation by the shared guard.
  return (
    `CASE typeof(${escaped}) ` +
    `WHEN 'text' THEN 6 * octet_length(${escaped}) ` +
    `WHEN 'blob' THEN 4 * ((octet_length(${escaped}) + 2) / 3) + 40 ` +
    `WHEN 'integer' THEN 8 WHEN 'real' THEN 8 ELSE 4 END`
  );
}

function deleteSnapshotBlobLengthSql(column) {
  const escaped = escapeIdentifier(column);
  return `COALESCE(MAX(CASE WHEN typeof(${escaped}) = 'blob' ` +
    `THEN octet_length(${escaped}) ELSE 0 END), 0)`;
}

/** Refuse before SELECTing row values or executing DELETE when the result cannot cross RPC. */
function assertDeleteSnapshotFitsWebTransport(table, rowIds, insertableColumns, predicates, deadline) {
  let estimatedBytes = 1024;
  for (const rowId of rowIds) {
    estimatedBytes += 64 + 6 * String(rowId).length;
  }

  const rowStructureBytes = 128 + insertableColumns.reduce(
    (total, column) => total + 48 + 6 * column.length,
    0
  );
  let matchedRows = 0;
  for (const predicate of predicates) {
    for (
      let offset = 0;
      offset < insertableColumns.length;
      offset += DELETE_SNAPSHOT_PREFLIGHT_COLUMN_CHUNK_SIZE
    ) {
      const columnChunk = insertableColumns.slice(
        offset,
        offset + DELETE_SNAPSHOT_PREFLIGHT_COLUMN_CHUNK_SIZE
      );
      const result = executeWithProgressHandler(() => db.exec(
        `SELECT COUNT(*), COALESCE(SUM(` +
        `${columnChunk.map(deleteSnapshotValueEstimateSql).join(' + ') || '0'}), 0)` +
        `${columnChunk.length > 0 ? ', ' : ''}` +
        columnChunk.map(deleteSnapshotBlobLengthSql).join(', ') +
        ` FROM ${escapeMainIdentifier(table)} WHERE ${predicate.sql}`,
        normalizeBindParams(predicate.params),
        { useBigInt: true }
      ), undefined, deadline === undefined ? EDIT_STATEMENT_TIMEOUT_MS : deadlineLeft(deadline))[0]?.values?.[0];
      if (!result) throw new Error('Demo delete snapshot preflight returned no metadata');

      const rowCount = readDeleteSnapshotPreflightInteger(result[0], 'row count');
      if (offset === 0) {
        matchedRows += rowCount;
        estimatedBytes += rowCount * rowStructureBytes;
      }
      estimatedBytes += readDeleteSnapshotPreflightInteger(result[1], 'encoded size');
      for (const blobLength of result.slice(2)) {
        if (
          readDeleteSnapshotPreflightInteger(blobLength, 'BLOB size')
          > MAX_WEBVIEW_BINARY_VALUE_BYTES
        ) {
          throw new Error(
            `Demo delete snapshot exceeds the ${MAX_WEBVIEW_BINARY_VALUE_BYTES}-byte ` +
            `web transport binary limit; the row was not deleted`
          );
        }
      }
      if (!Number.isSafeInteger(estimatedBytes)) {
        throw new Error('Demo delete snapshot exceeds the web transport safety bound');
      }
    }
  }
  if (matchedRows !== rowIds.length) {
    throw new Error(`Cannot delete from ${table}: one or more row identities no longer exist`);
  }
  if (estimatedBytes > MAX_WEBVIEW_AGGREGATE_PAYLOAD_BYTES) {
    throw new Error(
      `Demo delete snapshot exceeds the ${MAX_WEBVIEW_AGGREGATE_PAYLOAD_BYTES}-byte ` +
      `web transport response limit; no rows were deleted`
    );
  }
}

/**
 * Delete rows by ID.
 *
 * @param {string} table - Table name
 * @param {Array<string|number>} rowIds - Row IDs to delete
 */
async function deleteRows(table, rowIds) {
  rowIds.forEach(assertMutableRecordId);
  if (!db) throw new Error('No database initialized');
  assertWritableMutation('Row deletion');

  if (rowIds.length === 0) return [];
  const callDeadline = Date.now() + DELETE_CALL_TIMEOUT_MS;
  const identity = await resolveTableIdentity(table);
  const textEncoding = getCellTextEncoding();

  if (rowIds.some(isPrimaryKeyRecordId)) {
    if (!rowIds.every(isPrimaryKeyRecordId)) {
      throw new Error('Cannot mix rowid and primary-key row identities');
    }
    if (identity.kind !== 'primaryKey') {
      throw new Error(`Primary-key identity cannot target rowid table ${table}`);
    }
    const predicates = buildRecordIdentityPredicateChunks(rowIds, identity);
    const savepointName = createViewSavepointName('sp_delete_pk_rows');
    runSingleStatement(`SAVEPOINT ${savepointName}`);
    try {
      const actions = assertMutationHasNoUntrackedPrograms('DELETE', table);
      const insertableColumns = getInsertableColumnNames(table);
      assertDeleteSnapshotFitsWebTransport(
        table,
        rowIds,
        insertableColumns,
        predicates,
        callDeadline
      );
      const deletedRows = [];
      for (const predicate of predicates) {
        const current = executeWithProgressHandler(() => db.exec(
          `SELECT ${insertableColumns.map(buildStoredCellStateProjection).join(', ') || '1'} ` +
          `FROM ${escapeMainIdentifier(table)} WHERE ${predicate.sql}`,
          normalizeBindParams(predicate.params),
          { useBigInt: true }
        ), undefined, deadlineLeft(callDeadline))[0];
        const rows = current?.values ?? [];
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
          return {
            rowId: encodePrimaryKeyRecordId(
              identity.columns,
              primaryKeyIndices.map(index => states[index].value)
            ),
            row: Object.fromEntries(insertableColumns.map((column, index) => [
              column,
              states[index].rawTextBytes ?? states[index].value
            ])),
            storageClasses: insertableColumns.map((column, index) => ({
              column,
              storageClass: states[index].storageClass
            }))
          };
        }));
      }
      assertOneRowPerIdentity(table, rowIds, deletedRows.map(row => row.rowId));
      const changesBefore = actions ? readTotalChanges() : 0;
      let deletedDirectly = 0;
      for (const predicate of predicates) {
        executeWithProgressHandler(() => db.run(
          `DELETE FROM ${escapeMainIdentifier(table)} WHERE ${predicate.sql}`,
          normalizeBindParams(predicate.params)
        ), undefined, deadlineLeft(callDeadline));
        if (actions) deletedDirectly += readChangesCount();
      }
      if (actions) {
        assertDeleteChangedOnlyItsRows(table, changesBefore, readTotalChanges(), deletedDirectly, deletedRows.length);
      }
      runSingleStatement(`RELEASE ${savepointName}`);
      return deletedRows;
    } catch (error) {
      safeRollbackSavepoint(savepointName, 'deletePrimaryKeyRows');
      throw error;
    }
  }

  if (identity.kind !== 'rowid') {
    throw new Error(`Rowid identity cannot target WITHOUT ROWID table ${table}`);
  }

  const predicates = buildRecordIdentityPredicateChunks(rowIds, identity);
  const savepointName = createViewSavepointName('sp_delete_rowid_rows');
  runSingleStatement(`SAVEPOINT ${savepointName}`);
  try {
    const actions = assertMutationHasNoUntrackedPrograms('DELETE', table);
    const insertableColumns = getInsertableColumnNames(table);
    assertDeleteSnapshotFitsWebTransport(
      table,
      rowIds,
      insertableColumns,
      predicates,
      callDeadline
      );
      const deletedRows = [];
    for (const predicate of predicates) {
      const current = executeWithProgressHandler(() => db.exec(
        `SELECT CAST(rowid AS TEXT)` +
        `${insertableColumns.length > 0 ? ', ' : ''}` +
        `${insertableColumns.map(buildStoredCellStateProjection).join(', ')} ` +
        `FROM ${escapeMainIdentifier(table)} WHERE ${predicate.sql}`,
        normalizeBindParams(predicate.params),
        { useBigInt: true }
      ), undefined, deadlineLeft(callDeadline))[0];
      deletedRows.push(...(current?.values ?? []).map(row => {
        const deletedRowId = validateRowId(row[0]);
        const states = insertableColumns.map((column, index) => parseStoredCellState(
          row[index * 2 + 1],
          row[index * 2 + 2],
          `${table}.${column}`,
          { textEncoding }
        ));
        return {
          rowId: deletedRowId,
          row: Object.fromEntries(insertableColumns.map((column, index) => [
            column,
            states[index].rawTextBytes ?? states[index].value
          ])),
          storageClasses: insertableColumns.map((column, index) => ({
            column,
            storageClass: states[index].storageClass
          }))
        };
      }));
    }
    if (deletedRows.length !== rowIds.length) {
      throw new Error(`Cannot delete from ${table}: one or more row identities no longer exist`);
    }
    const changesBefore = actions ? readTotalChanges() : 0;
    let deletedDirectly = 0;
    for (const predicate of predicates) {
      executeWithProgressHandler(() => db.run(
        `DELETE FROM ${escapeMainIdentifier(table)} WHERE ${predicate.sql}`,
        normalizeBindParams(predicate.params)
      ), undefined, deadlineLeft(callDeadline));
      if (actions) deletedDirectly += readChangesCount();
    }
    if (actions) {
      assertDeleteChangedOnlyItsRows(table, changesBefore, readTotalChanges(), deletedDirectly, deletedRows.length);
    }
    runSingleStatement(`RELEASE ${savepointName}`);
    return deletedRows;
  } catch (error) {
    safeRollbackSavepoint(savepointName, 'deleteRowidRows');
    throw error;
  }
}

/**
 * Discover persistent indexes whose expressions or predicates reference any
 * selected column. SQLite itself is the parser: each stored definition is
 * recreated against a temporary table, then DROP COLUMN determines whether
 * that definition depends on the target.
 *
 * @returns {Promise<Array<{identifier: string, sql: string}>>}
 */
async function findDependentIndexes(table, columns) {
  if (!db) throw new Error('No database initialized');
  if (!Array.isArray(columns)) throw new Error('Column names must be an array');
  assertUsableSqlIdentifier(table, 'Table name');
  columns.forEach(column => assertUsableSqlIdentifier(column, 'Column name'));

  const indexResult = db.exec(
    `SELECT name, sql FROM main.sqlite_schema ` +
    `WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL ORDER BY name`,
    [table]
  );
  const indexes = (indexResult[0]?.values ?? []).map(row => ({
    identifier: row[0],
    sql: row[1]
  }));
  if (indexes.length === 0 || columns.length === 0) return [];

  const tableInfo = db.exec(`PRAGMA main.table_xinfo(${escapeIdentifier(table)})`);
  const tableColumns = (tableInfo[0]?.values ?? []).map(row => row[1]);
  const targetColumns = resolveIndexDependencyColumns(tableColumns, columns);
  if (targetColumns.length === 0) return [];

  const suffix = crypto.randomUUID().replace(/-/g, '');
  const probeTable = `__sqlite_explorer_index_probe_${suffix}`;
  const probeIndex = `__sqlite_explorer_index_candidate_${suffix}`;
  const savepointName = createViewSavepointName('sp_index_dependencies');
  runSingleStatement(`SAVEPOINT ${savepointName}`);
  try {
    runSingleStatement(buildIndexDependencyProbeTableSql(probeTable, tableColumns));

    const baselineSavepoint = createViewSavepointName('sp_index_baseline');
    runSingleStatement(`SAVEPOINT ${baselineSavepoint}`);
    try {
      for (const column of targetColumns) {
        runSingleStatement(
          `ALTER TABLE temp.${escapeIdentifier(probeTable)} ` +
          `DROP COLUMN ${escapeIdentifier(column)}`
        );
      }
      runSingleStatement(`ROLLBACK TO ${baselineSavepoint}`);
      runSingleStatement(`RELEASE ${baselineSavepoint}`);
    } catch (error) {
      safeRollbackSavepoint(baselineSavepoint, 'findDependentIndexBaseline');
      throw new Error('Cannot establish the index dependency probe baseline', { cause: error });
    }

    const dependentIndexes = [];
    for (const index of indexes) {
      const candidateSavepoint = createViewSavepointName('sp_index_candidate');
      runSingleStatement(`SAVEPOINT ${candidateSavepoint}`);
      try {
        runSingleStatement(buildIndexDependencyProbeIndexSql(
          probeTable,
          probeIndex,
          index.sql
        ));
        let isDependent = false;
        for (const column of targetColumns) {
          try {
            runSingleStatement(
              `ALTER TABLE temp.${escapeIdentifier(probeTable)} ` +
              `DROP COLUMN ${escapeIdentifier(column)}`
            );
          } catch {
            isDependent = true;
            break;
          }
        }
        runSingleStatement(`ROLLBACK TO ${candidateSavepoint}`);
        runSingleStatement(`RELEASE ${candidateSavepoint}`);
        if (isDependent) dependentIndexes.push(index);
      } catch (error) {
        safeRollbackSavepoint(candidateSavepoint, 'findDependentIndex');
        throw new Error(
          `Cannot inspect dependency for index ${escapeIdentifier(index.identifier)}`,
          { cause: error }
        );
      }
    }

    runSingleStatement(`ROLLBACK TO ${savepointName}`);
    runSingleStatement(`RELEASE ${savepointName}`);
    return dependentIndexes;
  } catch (error) {
    safeRollbackSavepoint(savepointName, 'findDependentIndexes');
    throw error;
  }
}

function normalizeDependentIndexConfirmation(value) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw new Error('Dependent-index confirmation must be an array');
  }
  return value.map(entry => {
    if (
      !entry
      || typeof entry !== 'object'
      || Array.isArray(entry)
      || typeof entry.identifier !== 'string'
      || typeof entry.sql !== 'string'
    ) {
      throw new Error('Dependent-index confirmation contains an invalid definition');
    }
    assertUsableSqlIdentifier(entry.identifier, 'Index name');
    return { identifier: entry.identifier, sql: entry.sql };
  });
}

function assertDependentIndexConfirmationCurrent(table, current, confirmed) {
  if (current.length === 0 && (confirmed?.length ?? 0) === 0) return;
  if (!confirmed) {
    throw new Error(
      `Column deletion requires confirmation for dependent indexes: ` +
      current.map(index => index.identifier).join(', ')
    );
  }
  const confirmedByName = new Map(
    confirmed.map(index => [index.identifier, index.sql])
  );
  const isCurrent = confirmedByName.size === confirmed.length
    && confirmed.length === current.length
    && current.every(index => confirmedByName.get(index.identifier) === index.sql);
  if (!isCurrent) {
    throw new Error(
      `Cannot delete columns from ${table}: dependent indexes changed while the confirmation was open`
    );
  }
}

/**
 * Delete columns from a table.
 * @param {string} table - Table name
 * @param {Array<string>} columns - Columns to delete
 * @param {Array<{identifier: string, sql: string}>|undefined} dropDependentIndexes - Exact confirmed index definitions to drop first
 */
async function deleteColumns(table, columns, dropDependentIndexes) {
  if (!db) throw new Error('No database initialized');
  assertWritableMutation('Column deletion');
  if (columns.length === 0) return;

  const savepointName = createViewSavepointName('sp_delete_columns');
  runSingleStatement(`SAVEPOINT ${savepointName}`);
  try {
    const confirmedIndexes = normalizeDependentIndexConfirmation(dropDependentIndexes);
    const currentIndexes = await findDependentIndexes(table, columns);
    assertDependentIndexConfirmationCurrent(table, currentIndexes, confirmedIndexes);
    await executeSchemaPreservingColumnDrop(
      table,
      columns,
      currentIndexes.map(index => index.identifier),
      sql => runSingleStatement(sql)
    );
    runSingleStatement(`RELEASE ${savepointName}`);
  } catch (e) {
    safeRollbackSavepoint(savepointName, 'deleteColumns');
    throw e;
  }
}

/**
 * Create a new table.
 *
 * @param {string} table - Table name
 * @param {Array<Object>} columns - Column definitions
 */
async function createTable(table, columns, options) {
  if (!db) throw new Error('No database initialized');
  assertWritableMutation('Table creation');
  const createSql = buildCreateTableSql(table, columns, options);
  const savepointName = createViewSavepointName('sp_create_table');
  runSingleStatement(`SAVEPOINT ${savepointName}`);
  try {
    const dependenciesBefore = await captureViewDependencySnapshot();
    runSingleStatement(createSql);
    assertNoNewBrokenSchemaDependencies(
      dependenciesBefore,
      await captureViewDependencySnapshot()
    );
    runSingleStatement(`RELEASE ${savepointName}`);
  } catch (error) {
    safeRollbackSavepoint(savepointName, 'createTable');
    throw error;
  }
}

async function findViewDefinition(view, allowUnparsed = false) {
  if (!db) throw new Error('No database initialized');
  const viewResult = db.exec(
    "SELECT sql FROM sqlite_schema WHERE type = 'view' AND name = ?",
    [view]
  );
  const createSql = viewResult[0]?.values?.[0]?.[0];
  if (typeof createSql !== 'string') return null;

  const triggerRows = VIEW_TRIGGER_SCHEMA_QUERIES.map(source => (
    db.exec(source.sql, source.params(view))[0]?.values || []
  ));
  const {
    triggers,
    ambiguousTemporaryTriggerNames,
    unqualifiedTemporaryTriggers
  } = mapViewTriggerRows(
    view,
    triggerRows
  );
  if (unqualifiedTemporaryTriggers.length > 0) {
    const columnsResult = db.exec(
      "SELECT name FROM pragma.pragma_table_xinfo(?, 'main') ORDER BY cid",
      [view]
    );
    const writableColumns = (columnsResult[0]?.values ?? []).map(row => {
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
        const probe = db.exec(validationSql);
        if (explainIncludesTriggerProgram(probe[0]?.values ?? [], trigger.identifier)) {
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

  let selectSql;
  let columnListSql;
  try {
    selectSql = extractViewSelectSql(createSql);
    columnListSql = await viewColumnListToKeep(
      extractViewColumnListSql(createSql),
      async () => viewColumnNames(view)
    );
  } catch (error) {
    if (!allowUnparsed) throw error;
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

async function readViewDefinition(view, allowUnparsed = false) {
  const definition = await findViewDefinition(view, allowUnparsed);
  if (!definition) throw new Error(`View not found: ${view}`);
  return definition;
}

async function getViewDefinition(view) {
  return readViewDefinition(view, false);
}

function captureViewDependencySnapshot() {
  return captureSchemaDependencySnapshot({
    queryRows: async (sql, params) => (
      db.exec(sql, normalizeBindParams(params))[0]?.values ?? []
    ),
    compileStatements: async statements => statements.map(sql => {
      try {
        compileSingleStatement(sql);
        return undefined;
      } catch (error) {
        return getErrorMessage(error);
      }
    })
  });
}

/** The view's column names as SQLite reports them. */
function viewColumnNames(view) {
  return (db.exec(VIEW_COLUMN_NAMES_SQL, [view])[0]?.values ?? []).map(row => {
    if (typeof row[0] !== 'string') throw new Error(`SQLite returned invalid view column metadata for ${view}`);
    return row[0];
  });
}

/** Resolve one canonical installed-view snapshot for intent checks and column preservation. */
async function resolveExistingViewForIntent(view, intent) {
  const result = db.exec(
    "SELECT sql FROM sqlite_schema WHERE type = 'view' AND name = ?",
    [view]
  );
  const row = result[0]?.values?.[0];
  assertViewDefinitionIntent(view, row !== undefined, intent);
  const storedSql = row?.[0];
  return {
    storedSql,
    columnListSql: typeof storedSql === 'string'
      ? await viewColumnListToKeep(extractViewColumnListSql(storedSql), async () => viewColumnNames(view))
      : undefined
  };
}

function assertWritableMutation(operation) {
  if (readOnlyMode) {
    throw new Error(`${operation} is unavailable because the database is read-only`);
  }
}

async function validateViewDefinition(view, selectSql, intent = 'edit') {
  assertUsableSqlIdentifier(view, 'View name');
  if (!db) throw new Error('No database initialized');
  if (readOnlyMode) {
    throw new Error('View validation is unavailable because the database is read-only');
  }
  const body = normalizeViewSelectSql(selectSql);
  const { storedSql: existingSql, columnListSql } =
    await resolveExistingViewForIntent(view, intent);
  const savepointName = createViewSavepointName('sp_validate_view');
  runSingleStatement(`SAVEPOINT ${savepointName}`);
  try {
    const dependenciesBefore = await captureViewDependencySnapshot();
    if (typeof existingSql === 'string') {
      runSingleStatement(`DROP VIEW ${escapeMainViewIdentifier(view)}`);
    }
    runSingleStatement(buildCreateViewSql(view, body, columnListSql));
    compileSingleStatement(`EXPLAIN SELECT * FROM ${escapeMainViewIdentifier(view)}`);
    assertNoNewBrokenSchemaDependencies(
      dependenciesBefore,
      await captureViewDependencySnapshot()
    );
    runSingleStatement(`ROLLBACK TO ${savepointName}`);
    runSingleStatement(`RELEASE ${savepointName}`);
  } catch (error) {
    safeRollbackSavepoint(savepointName, 'validateViewDefinition');
    throw error;
  }
}

async function previewViewDefinition(
  view,
  selectSql,
  limit = 50,
  intent = 'edit',
  cancellationFlag
) {
  assertUsableSqlIdentifier(view, 'View name');
  if (!db) throw new Error('No database initialized');
  const body = normalizeViewSelectSql(selectSql);
  const boundedLimit = Math.max(1, Math.min(100, Math.trunc(limit) || 50));
  const { storedSql: existingSql, columnListSql } =
    await resolveExistingViewForIntent(view, intent);

  if (readOnlyMode) {
    // Read-only demo databases cannot run disposable schema DDL. Match WASM's
    // target-named CTE fallback; writable previews below use the exact CREATE
    // VIEW context and therefore also catch schema-qualified self-references.
    const previewSource = escapeIdentifier(view);
    if (columnListSql) {
      return querySingleStatement(
        `WITH ${previewSource} ${columnListSql} AS (${body}\n) ` +
        `SELECT * FROM ${previewSource} LIMIT ${boundedLimit}`,
        cancellationFlag
      );
    }
    return querySingleStatement(
      `WITH ${previewSource} AS (${body}\n) ` +
      `SELECT * FROM ${previewSource} LIMIT ${boundedLimit}`,
      cancellationFlag
    );
  }

  const savepointName = createViewSavepointName('sp_preview_view');
  runSingleStatement(`SAVEPOINT ${savepointName}`);
  try {
    const dependenciesBefore = await captureViewDependencySnapshot();
    if (typeof existingSql === 'string') {
      runSingleStatement(`DROP VIEW ${escapeMainViewIdentifier(view)}`);
    }
    runSingleStatement(buildCreateViewSql(view, body, columnListSql));
    compileSingleStatement(`EXPLAIN SELECT * FROM ${escapeMainViewIdentifier(view)}`);
    assertNoNewBrokenSchemaDependencies(
      dependenciesBefore,
      await captureViewDependencySnapshot()
    );
    const result = querySingleStatement(
      `SELECT * FROM ${escapeMainViewIdentifier(view)} LIMIT ${boundedLimit}`,
      cancellationFlag
    );
    runSingleStatement(`ROLLBACK TO ${savepointName}`);
    runSingleStatement(`RELEASE ${savepointName}`);
    return result;
  } catch (error) {
    safeRollbackSavepoint(savepointName, 'previewViewDefinition');
    throw error;
  }
}

async function createView(view, selectSql) {
  assertUsableSqlIdentifier(view, 'View name');
  if (!db) throw new Error('No database initialized');
  assertWritableMutation('View creation');
  const body = normalizeViewSelectSql(selectSql);
  const savepointName = createViewSavepointName('sp_create_view');
  runSingleStatement(`SAVEPOINT ${savepointName}`);
  try {
    const dependenciesBefore = await captureViewDependencySnapshot();
    runSingleStatement(buildCreateViewSql(view, body));
    // A raw SELECT can bind to TEMP shadows differently from a stored main
    // view. Compile the installed object, which is the definition Save creates.
    compileSingleStatement(`EXPLAIN SELECT * FROM ${escapeMainViewIdentifier(view)}`);
    const definition = await getViewDefinition(view);
    assertNoNewBrokenSchemaDependencies(
      dependenciesBefore,
      await captureViewDependencySnapshot()
    );
    runSingleStatement(`RELEASE ${savepointName}`);
    return definition;
  } catch (error) {
    safeRollbackSavepoint(savepointName, 'createView');
    throw error;
  }
}

async function editView(
  view,
  selectSql,
  preserveTriggers = true,
  expectedSql,
  expectedTriggers
) {
  if (!db) throw new Error('No database initialized');
  assertWritableMutation('View editing');
  const body = normalizeViewSelectSql(selectSql);
  const savepointName = createViewSavepointName('sp_edit_view');
  runSingleStatement(`SAVEPOINT ${savepointName}`);
  try {
    const before = await getViewDefinition(view);
    assertViewTriggerSnapshotIsMutationSafe(before);
    assertViewDefinitionSnapshotCurrent(
      expectedSql,
      before.sql,
      expectedTriggers,
      before.triggers
    );
    const dependenciesBefore = await captureViewDependencySnapshot();
    runSingleStatement(`DROP VIEW ${escapeMainViewIdentifier(view)}`);
    runSingleStatement(buildCreateViewSql(view, body, before.columnListSql, before.columns));
    // Validate the installed main-schema object, not the raw body in TEMP's
    // name-resolution context.
    compileSingleStatement(`EXPLAIN SELECT * FROM ${escapeMainViewIdentifier(view)}`);
    if (preserveTriggers) {
      const columnResult = db.exec(`PRAGMA main.table_info(${escapeIdentifier(view)})`);
      const columns = (columnResult[0]?.values ?? []).map(row => {
        if (typeof row[1] !== 'string') {
          throw new Error(`SQLite returned invalid column metadata for view ${view}`);
        }
        return row[1];
      });
      assertViewTriggersCompatibleWithColumns(before.triggers, columns);
      for (const trigger of before.triggers) {
        runSingleStatement(buildCreateViewTriggerSql(trigger));
      }
    }
    const after = await getViewDefinition(view);
    assertNoNewBrokenSchemaDependencies(
      dependenciesBefore,
      await captureViewDependencySnapshot()
    );
    runSingleStatement(`RELEASE ${savepointName}`);
    return { before, after };
  } catch (error) {
    safeRollbackSavepoint(savepointName, 'editView');
    throw error;
  }
}

async function dropView(view, expectedSql, expectedTriggers) {
  if (!db) throw new Error('No database initialized');
  assertWritableMutation('View deletion');
  const savepointName = createViewSavepointName('sp_drop_view');
  runSingleStatement(`SAVEPOINT ${savepointName}`);
  try {
    const before = await readViewDefinition(view, true);
    assertViewTriggerSnapshotIsMutationSafe(before);
    assertViewDefinitionSnapshotCurrent(
      expectedSql,
      before.sql,
      expectedTriggers,
      before.triggers
    );
    const dependenciesBefore = await captureViewDependencySnapshot();
    runSingleStatement(`DROP VIEW ${escapeMainViewIdentifier(view)}`);
    assertNoNewBrokenSchemaDependencies(
      dependenciesBefore,
      await captureViewDependencySnapshot()
    );
    runSingleStatement(`RELEASE ${savepointName}`);
    return before;
  } catch (error) {
    safeRollbackSavepoint(savepointName, 'dropView');
    throw error;
  }
}

async function applyViewHistoryState(view, expectedCurrent, replacement) {
  assertWritableMutation('View history replay');
  const savepointName = createViewSavepointName('sp_restore_view');
  runSingleStatement(`SAVEPOINT ${savepointName}`);
  try {
    const current = await findViewDefinition(view, true);
    if (current) assertViewTriggerSnapshotIsMutationSafe(current);
    assertViewDefinitionStateCurrent(expectedCurrent, current);
    const dependenciesBefore = await captureViewDependencySnapshot();
    if (current) {
      runSingleStatement(`DROP VIEW ${escapeMainViewIdentifier(view)}`);
    }
    if (replacement) {
      runSingleStatement(replacement.sql);
      compileSingleStatement(
        `EXPLAIN SELECT * FROM ${escapeMainViewIdentifier(replacement.identifier)}`
      );
      for (const trigger of replacement.triggers) {
        runSingleStatement(buildCreateViewTriggerSql(trigger));
      }
    }
    assertNoNewBrokenSchemaDependencies(
      dependenciesBefore,
      await captureViewDependencySnapshot()
    );
    runSingleStatement(`RELEASE ${savepointName}`);
  } catch (error) {
    safeRollbackSavepoint(savepointName, 'restoreViewDefinition');
    throw error;
  }
}

function readChangesCount() {
  const raw = db.exec('SELECT changes()', undefined, { useBigInt: true })[0]?.values?.[0]?.[0];
  const changes = typeof raw === 'bigint' ? Number(raw) : raw;
  if (!Number.isSafeInteger(changes) || changes < 0) {
    throw new Error('SQLite returned an invalid changes() count');
  }
  return changes;
}

async function deleteRowHistorySnapshots(table, snapshots) {
  if (!Array.isArray(snapshots) || snapshots.length === 0) {
    throw new LegacyRowHistoryError();
  }
  const states = snapshots.map(rowHistoryStates);
  const identity = await resolveTableIdentity(table);
  const savepointName = createViewSavepointName('sp_history_delete_rows');
  runSingleStatement(`SAVEPOINT ${savepointName}`);
  try {
    // Keys between the rows of one history step are checked when its transaction
    // ends. SQLite turns the setting off then; do not turn it off before, which
    // drops the violations counted so far.
    runSingleStatement('PRAGMA defer_foreign_keys = ON');
    const actions = assertMutationHasNoUntrackedPrograms('DELETE', table);
    const changesBefore = actions ? readTotalChanges() : 0;
    for (const [index, snapshot] of snapshots.entries()) {
      const rowIdentity = buildRecordIdentityPredicate(snapshot.rowId, identity);
      // SQL compares REAL 0.0 and -0.0 as equal, so the row's zeros are read
      // and compared first.
      const zeroCheck = buildRealZeroCheck(states[index]);
      if (zeroCheck) {
        const current = db.exec(
          `SELECT ${zeroCheck.projection} FROM ${escapeMainIdentifier(table)} WHERE ${rowIdentity.sql} LIMIT 2`,
          normalizeBindParams(rowIdentity.params)
        )[0]?.values ?? [];
        if (!realZerosMatch(zeroCheck, current.length === 1 ? current[0] : undefined)) {
          throw new RowHistoryConflictError(table);
        }
      }
      const rowState = buildRowHistoryPredicate(snapshot, bindPlaceholder, states[index]);
      db.run(
        `DELETE FROM ${escapeMainIdentifier(table)} WHERE ` +
        `(${rowIdentity.sql}) AND (${rowState.sql})`,
        normalizeBindParams([...rowIdentity.params, ...rowState.params])
      );
      if (readChangesCount() !== 1) throw new RowHistoryConflictError(table);
    }
    // Each DELETE above removed exactly its own row.
    if (actions) assertDeleteChangedOnlyItsRows(table, changesBefore, readTotalChanges(), snapshots.length, snapshots.length);
    runSingleStatement(`RELEASE ${savepointName}`);
  } catch (error) {
    safeRollbackSavepoint(savepointName, 'deleteRowHistorySnapshots');
    throw error;
  }
}

async function restoreRowHistorySnapshots(table, snapshots) {
  if (!Array.isArray(snapshots) || snapshots.length === 0) {
    throw new LegacyRowHistoryError();
  }
  const identity = await resolveTableIdentity(table);
  const prepared = snapshots.map(snapshot => {
    const states = rowHistoryStates(snapshot);
    return { snapshot, states, writes: buildRowHistoryWrites(snapshot, bindPlaceholder, states) };
  });
  const savepointName = createViewSavepointName('sp_history_restore_rows');
  runSingleStatement(`SAVEPOINT ${savepointName}`);
  try {
    // Keys between the rows of one history step are checked when its transaction
    // ends. SQLite turns the setting off then; do not turn it off before, which
    // drops the violations counted so far.
    runSingleStatement('PRAGMA defer_foreign_keys = ON');
    for (const entry of prepared) {
      assertMutationHasNoUntrackedPrograms(
        'INSERT',
        table,
        entry.states.map(state => state.column)
      );
    }
    const identityChunks = buildRecordIdentityPredicateChunks(
      prepared.map(entry => entry.snapshot.rowId),
      identity
    );
    for (const chunk of identityChunks) {
      const existing = db.exec(
        `SELECT 1 FROM ${escapeMainIdentifier(table)} WHERE ${chunk.sql} LIMIT 1`,
        normalizeBindParams(chunk.params)
      );
      if ((existing[0]?.values.length ?? 0) !== 0) {
        throw new RowHistoryConflictError(table);
      }
    }

    for (const entry of prepared) {
      const columns = entry.writes.map(item => item.column);
      const values = entry.writes.map(item => item.write.sql);
      const params = entry.writes.flatMap(item => item.write.params);
      if (
        identity.kind === 'rowid'
        && !columns.some(column => column.toLowerCase() === 'rowid')
      ) {
        columns.unshift('rowid');
        values.unshift(bindPlaceholder(entry.snapshot.rowId));
        params.unshift(entry.snapshot.rowId);
      }
      db.run(
        `INSERT OR ABORT INTO ${escapeMainIdentifier(table)} ` +
        `(${columns.map(escapeIdentifier).join(', ')}) VALUES (${values.join(', ')})`,
        normalizeBindParams(params)
      );
      if (readChangesCount() !== 1) throw new RowHistoryConflictError(table);

      const rowIdentity = buildRecordIdentityPredicate(entry.snapshot.rowId, identity);
      const rowState = buildRowHistoryPredicate(entry.snapshot, bindPlaceholder, entry.states);
      const verified = db.exec(
        `SELECT 1 FROM ${escapeMainIdentifier(table)} WHERE ` +
        `(${rowIdentity.sql}) AND (${rowState.sql}) LIMIT 2`,
        normalizeBindParams([...rowIdentity.params, ...rowState.params])
      );
      if ((verified[0]?.values.length ?? 0) !== 1) {
        throw new RowHistoryConflictError(table);
      }
    }
    runSingleStatement(`RELEASE ${savepointName}`);
  } catch (error) {
    safeRollbackSavepoint(savepointName, 'restoreRowHistorySnapshots');
    throw error;
  }
}

function guardedCellHistoryEntries(modification) {
  const entries = modification.affectedCells ?? (
    modification.targetRowId !== undefined && modification.targetColumn
      ? [{
          rowId: modification.targetRowId,
          newRowId: modification.newTargetRowId,
          columnName: modification.targetColumn,
          newValue: modification.newValue,
          operation: modification.operation,
          priorState: modification.priorState,
          postState: modification.postState
        }]
      : []
  );
  if (entries.length === 0) throw new LegacyCellHistoryError();
  return entries.map(entry => {
    assertStoredCellState(entry.priorState);
    assertStoredCellState(entry.postState);
    return entry;
  });
}

/** Replay one cell edit as an exact-state compare-and-swap transaction. */
async function replayCellHistory(table, modification, direction) {
  if (modification.undoPolicy === 'barrier') {
    throw new Error('Forward-only cell history barriers cannot be replayed');
  }
  const cells = guardedCellHistoryEntries(modification);
  const usesPrimaryKey = cells.some(cell => isPrimaryKeyRecordId(cell.rowId));
  if (usesPrimaryKey && !cells.every(cell => isPrimaryKeyRecordId(cell.rowId))) {
    throw new Error('Cannot mix rowid and primary-key row identities');
  }
  const identity = await resolveTableIdentity(table);
  if (usesPrimaryKey && identity.kind !== 'primaryKey') {
    throw new Error(`Primary-key identity cannot target rowid table ${table}`);
  }
  if (!usesPrimaryKey && identity.kind !== 'rowid') {
    throw new Error(`Rowid identity cannot target WITHOUT ROWID table ${table}`);
  }
  const textEncoding = getCellTextEncoding();

  const grouped = new Map();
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

  const savepointName = createViewSavepointName('sp_replay_cell_history');
  runSingleStatement(`SAVEPOINT ${savepointName}`);
  try {
    const setsChildKeys = assertUpdateHasNoTargetTableTriggerWrites(
      table,
      cells.map(cell => cell.columnName),
      identity.kind === 'rowid'
    );
    const changesBefore = setsChildKeys ? readTotalChanges() : 0;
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
      const projections = rowCells.map(cell => buildStoredCellStateProjection(cell.columnName));
      const current = db.exec(
        `SELECT ${projections.join(', ')} FROM ${escapeMainIdentifier(table)} ` +
        `WHERE ${currentPredicate.sql} LIMIT 2`,
        normalizeBindParams(currentPredicate.params),
        { useBigInt: true }
      )[0];
      if ((current?.values.length ?? 0) !== 1) {
        throw new CellHistoryConflictError(table, rowCells.map(cell => cell.columnName));
      }

      const currentStates = rowCells.map((cell, index) => parseStoredCellState(
        current.values[0][index * 2],
        current.values[0][index * 2 + 1],
        `${table}.${cell.columnName}`,
        { textEncoding }
      ));
      const guardStates = [...currentStates];
      const targetStates = rowCells.map((cell, index) => {
        const expected = direction === 'undo' ? cell.postState : cell.priorState;
        const recordedTarget = direction === 'undo' ? cell.priorState : cell.postState;
        const currentState = currentStates[index];
        if (cell.operation !== 'json_patch') {
          if (!storedCellStatesEqual(currentState, expected)) {
            if (!storedIntegerOfRecordedReal(expected, currentState)) {
              throw new CellHistoryConflictError(table, [cell.columnName]);
            }
            // Its guard holds the column to the affinity that makes them one value.
            guardStates[index] = expected;
          }
          return recordedTarget;
        }
        if (
          currentState.storageClass !== expected.storageClass
          || cell.newValue === undefined
        ) {
          throw new CellHistoryConflictError(table, [cell.columnName]);
        }
        const plan = planJsonPatchHistoryReplay(
          currentState.value,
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
          : parseStoredCellState(
              'text',
              plan.value,
              `${table}.${cell.columnName} JSON replay`
            );
      });

      const writes = targetStates.map(state => buildStoredCellWrite(state, bindPlaceholder));
      const guards = guardStates.map((state, index) => buildStoredCellPredicate(
        rowCells[index].columnName,
        state,
        bindPlaceholder
      ));
      db.run(
        `UPDATE OR ABORT ${escapeMainIdentifier(table)} SET ` +
        `${rowCells.map((cell, index) => (
          `${escapeIdentifier(cell.columnName)} = ${writes[index].sql}`
        )).join(', ')} WHERE ${currentPredicate.sql} AND ` +
        guards.map(guard => `(${guard.sql})`).join(' AND '),
        normalizeBindParams([
          ...writes.flatMap(write => write.params),
          ...currentPredicate.params,
          ...guards.flatMap(guard => guard.params)
        ])
      );
      if (readChangesCount() !== 1) {
        throw new CellHistoryConflictError(table, rowCells.map(cell => cell.columnName));
      }

      const targetPredicate = buildRecordIdentityPredicate(targetRowId, identity);
      const actual = db.exec(
        `SELECT ${projections.join(', ')} FROM ${escapeMainIdentifier(table)} ` +
        `WHERE ${targetPredicate.sql} LIMIT 2`,
        normalizeBindParams(targetPredicate.params),
        { useBigInt: true }
      )[0];
      if ((actual?.values.length ?? 0) !== 1) {
        throw new CellHistoryConflictError(table, rowCells.map(cell => cell.columnName));
      }
      const exactTarget = targetStates.every((state, index) => storedCellHoldsWrite(
        state,
        parseStoredCellState(
          actual.values[0][index * 2],
          actual.values[0][index * 2 + 1],
          `${table}.${rowCells[index].columnName}`,
          { textEncoding }
        )
      ));
      if (!exactTarget) {
        throw new CellHistoryConflictError(table, rowCells.map(cell => cell.columnName));
      }
    }
    // Each UPDATE above changed exactly its own row.
    if (setsChildKeys) assertUpdateChangedOnlyItsRows(table, changesBefore, readTotalChanges(), groups.length, groups.length);
    runSingleStatement(`RELEASE ${savepointName}`);
  } catch (error) {
    safeRollbackSavepoint(savepointName, 'replayCellHistory');
    throw error;
  }
}

async function undoModification(modification) {
  if (!db) throw new Error('No database initialized');
  assertWritableMutation('Undo');
  const {
    modificationType,
    targetTable,
    viewDefBefore,
    viewDefAfter,
    affectedCells,
    targetRowId,
    newTargetRowId,
    targetColumn,
    priorValue,
    newValue,
    operation,
    deletedRows,
    insertedRow
  } = modification;
  if (!targetTable) return;
  switch (modificationType) {
    case 'cell_update':
      await replayCellHistory(targetTable, modification, 'undo');
      return;
    case 'row_insert':
      if (!insertedRow || targetRowId === undefined) {
        throw new LegacyRowHistoryError();
      }
      if (
        typeof insertedRow.rowId !== typeof targetRowId
        || String(insertedRow.rowId) !== String(targetRowId)
      ) {
        throw new LegacyRowHistoryError();
      }
      await deleteRowHistorySnapshots(targetTable, [insertedRow]);
      return;
    case 'row_delete': {
      if (!deletedRows || deletedRows.length === 0) throw new LegacyRowHistoryError();
      await restoreRowHistorySnapshots(targetTable, deletedRows);
      return;
    }
    case 'view_create':
      if (viewDefAfter) {
        await applyViewHistoryState(targetTable, viewDefAfter, null);
      } else {
        throw new Error('Cannot undo view_create: missing view definition');
      }
      return;
    case 'view_edit':
      if (viewDefBefore && viewDefAfter) {
        await applyViewHistoryState(targetTable, viewDefAfter, viewDefBefore);
      } else {
        throw new Error('Cannot undo view_edit: missing view definition');
      }
      return;
    case 'view_drop':
      if (viewDefBefore) {
        await applyViewHistoryState(targetTable, null, viewDefBefore);
      } else {
        throw new Error('Cannot undo view_drop: missing view definition');
      }
      return;
    default:
      throw new Error(`Demo history replay does not support undoing ${String(modificationType)}`);
  }
}

async function redoModification(modification) {
  if (!db) throw new Error('No database initialized');
  assertWritableMutation('Redo');
  const {
    modificationType,
    targetTable,
    viewDefBefore,
    viewDefAfter,
    affectedCells,
    targetRowId,
    targetColumn,
    newValue,
    operation,
    rowData,
    affectedRowIds,
    insertedRow,
    deletedRows
  } = modification;
  if (!targetTable) return;
  switch (modificationType) {
    case 'cell_update':
      await replayCellHistory(targetTable, modification, 'redo');
      return;
    case 'row_insert': {
      if (!insertedRow) throw new LegacyRowHistoryError();
      await restoreRowHistorySnapshots(targetTable, [insertedRow]);
      return;
    }
    case 'row_delete':
      if (!deletedRows || deletedRows.length === 0) throw new LegacyRowHistoryError();
      await deleteRowHistorySnapshots(targetTable, deletedRows);
      return;
    case 'view_create':
      if (viewDefAfter) {
        await applyViewHistoryState(targetTable, null, viewDefAfter);
      } else {
        throw new Error('Cannot redo view_create: missing view definition');
      }
      return;
    case 'view_edit':
      if (viewDefBefore && viewDefAfter) {
        await applyViewHistoryState(targetTable, viewDefBefore, viewDefAfter);
      } else {
        throw new Error('Cannot redo view_edit: missing view definition');
      }
      return;
    case 'view_drop':
      if (viewDefBefore) {
        await applyViewHistoryState(targetTable, viewDefBefore, null);
      } else {
        throw new Error('Cannot redo view_drop: missing view definition');
      }
      return;
    default:
      throw new Error(`Demo history replay does not support redoing ${String(modificationType)}`);
  }
}

function assertNoDuplicateBatchTargets(table, updates) {
  const columnsByIdentity = new Map();
  for (const update of updates) {
    assertUsableSqlIdentifier(update.column, 'Column name');
    let identityKey;
    if (isPrimaryKeyRecordId(update.rowId)) {
      // Decoding proves the opaque identity is canonical before it is used as
      // a map key or any update preflight can touch SQLite.
      decodePrimaryKeyRecordId(update.rowId);
      identityKey = `primary-key:${update.rowId}`;
    } else {
      identityKey = `rowid:${String(validateRowId(update.rowId))}`;
    }
    const columns = columnsByIdentity.get(identityKey) ?? [];
    if (columns.some(column => sqliteIdentifiersEqual(column, update.column))) {
      throw new Error(
        `Batch update for ${table} contains a duplicate row identity/column target: ` +
        `${String(update.rowId)} / ${update.column}`
      );
    }
    columns.push(update.column);
    columnsByIdentity.set(identityKey, columns);
  }
}

/**
 * Batch update cells.
 *
 * @param {string} table - Table name
 * @param {Array<Object>} updates - Array of {rowId, column, value}
 */
async function updateCellBatch(
  table,
  updates,
  _label,
  maxEditValueBytes,
  historyReplayToken
) {
  updates.forEach(update => assertMutableRecordId(update.rowId));
  if (!db) throw new Error('No database initialized');
  assertWritableMutation('Batch cell updates');

  if (updates.length === 0) return [];
  assertNoDuplicateBatchTargets(table, updates);
  const isHistoryReplay = historyReplayToken === HISTORY_REPLAY_EDIT_TOKEN;
  if (!isHistoryReplay) updates = updates.map(update => ({ ...update, value: bindableIntegerValue(update.value) }));
  const editLimitBytes = isHistoryReplay
    ? 0
    : assertCellValuesWithinEditLimit(
        updates.map(update => update.value),
        maxEditValueBytes
      );
  const textEncoding = getCellTextEncoding();

  if (updates.some(update => isPrimaryKeyRecordId(update.rowId))) {
    if (!updates.every(update => isPrimaryKeyRecordId(update.rowId))) {
      throw new Error('Cannot mix rowid and primary-key row identities');
    }
    const identity = await resolveTableIdentity(table);
    if (identity.kind !== 'primaryKey') {
      throw new Error(`Primary-key identity cannot target rowid table ${table}`);
    }

    const savepointName = createViewSavepointName('sp_update_pk_batch');
    runSingleStatement(`SAVEPOINT ${savepointName}`);
    try {
      const setsChildKeys = assertUpdateHasNoTargetTableTriggerWrites(
        table,
        updates.map(update => update.column),
        false
      );
      const changesBefore = setsChildKeys ? readTotalChanges() : 0;
      if (!isHistoryReplay && maxEditValueBytes !== undefined) {
        for (const update of updates) {
          const metadata = await getCellMetadata({
            table,
            rowId: update.rowId,
            column: update.column
          });
          if (
            (metadata.storageClass === 'text' || metadata.storageClass === 'blob')
            && metadata.byteLength > editLimitBytes
          ) {
            throw new OversizedCellReplacementRequiredError(
              table,
              update.column,
              metadata.storageClass,
              metadata.byteLength,
              editLimitBytes
            );
          }
        }
      }
      const updatesByRow = new Map();
      for (const update of updates) {
        const rowUpdates = updatesByRow.get(update.rowId) ?? [];
        rowUpdates.push(update);
        updatesByRow.set(update.rowId, rowUpdates);
      }

      const results = [];
      for (const [rowId, rowUpdates] of updatesByRow) {
        const oldPredicate = buildRecordIdentityPredicate(rowId, identity);
        const columns = [...new Set(rowUpdates.map(update => update.column))];
        if (columns.length !== rowUpdates.length) {
          throw new Error(`Batch update for ${table} contains the same column more than once`);
        }
        const current = db.exec(
          `SELECT ${columns.map(buildStoredCellStateProjection).join(', ')} ` +
          `FROM ${escapeMainIdentifier(table)} WHERE ${oldPredicate.sql} LIMIT 2`,
          normalizeBindParams(oldPredicate.params),
          { useBigInt: true }
        )[0];
        if ((current?.values.length ?? 0) !== 1) {
          throw new Error(`Cannot update ${table}: row identity no longer exists`);
        }

        const preparedUpdates = rowUpdates.map((update, index) => {
          const priorState = parseStoredCellState(
            current.values[0][index * 2],
            current.values[0][index * 2 + 1],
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
            ? applyJsonPatchValue(priorValue, prepared.value)
            : prepared.value;
          if (!isHistoryReplay && prepared.operation === 'json_patch') {
            // The resulting JSON can exceed the limit even when the patch does not.
            assertCellValueWithinEditLimit(storedValue, editLimitBytes);
          }
          return { update, priorValue, priorState, prepared, storedValue };
        });
        const setClause = preparedUpdates.map(({ update, storedValue }) => (
          `${escapeIdentifier(update.column)} = ${bindPlaceholder(storedValue)}`
        )).join(', ');
        db.run(
          `UPDATE OR ABORT ${escapeMainIdentifier(table)} SET ${setClause} WHERE ${oldPredicate.sql}`,
          normalizeBindParams([
            ...preparedUpdates.map(update => update.storedValue),
            ...oldPredicate.params
          ])
        );
        if (readChangesCount() !== 1) {
          throw new Error(`Cannot update ${table}: row identity no longer exists`);
        }

        const primaryKeyReplacements = [];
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
        const newRowId = readPrimaryKeyRecordId(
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
        const post = db.exec(
          `SELECT ${columns.map(buildStoredCellStateProjection).join(', ')} ` +
          `FROM ${escapeMainIdentifier(table)} WHERE ${newPredicate.sql} LIMIT 2`,
          normalizeBindParams(newPredicate.params),
          { useBigInt: true }
        )[0];
        if ((post?.values.length ?? 0) !== 1) {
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
              post.values[0][index * 2],
              post.values[0][index * 2 + 1],
              `${table}.${preparedUpdate.update.column}`,
              { textEncoding }
            ),
            operation: preparedUpdate.prepared.operation
          });
        }
      }

      // Each row's UPDATE above changed exactly that row.
      if (setsChildKeys) {
        assertUpdateChangedOnlyItsRows(table, changesBefore, readTotalChanges(), updatesByRow.size, updatesByRow.size);
      }
      runSingleStatement(`RELEASE ${savepointName}`);
      return results;
    } catch (error) {
      safeRollbackSavepoint(savepointName, 'updatePrimaryKeyCellBatch');
      throw error;
    }
  }

  const rowIdIdentity = await resolveTableIdentity(table);
  if (rowIdIdentity.kind !== 'rowid') {
    throw new Error(`Rowid identity cannot target WITHOUT ROWID table ${table}`);
  }

  const savepointName = createViewSavepointName('sp_update_cell_batch');
  runSingleStatement(`SAVEPOINT ${savepointName}`);
  try {
    if (!isHistoryReplay && maxEditValueBytes !== undefined) {
      for (const update of updates) {
        const metadata = await getCellMetadata({
          table,
          rowId: update.rowId,
          column: update.column
        });
        if (
          (metadata.storageClass === 'text' || metadata.storageClass === 'blob')
          && metadata.byteLength > editLimitBytes
        ) {
          throw new OversizedCellReplacementRequiredError(
            table,
            update.column,
            metadata.storageClass,
            metadata.byteLength,
            editLimitBytes
          );
        }
      }
    }
    const rowIdAliasColumn = readRowIdAliasColumn(table);
    const setsChildKeys = assertUpdateHasNoTargetTableTriggerWrites(
      table,
      updates.map(update => update.column)
    );
    const changesBefore = setsChildKeys ? readTotalChanges() : 0;
    if (
      rowIdAliasColumn !== undefined
      && updates.some(update => sqliteIdentifiersEqual(update.column, rowIdAliasColumn))
    ) {
      const results = updateRowIdAliasCellBatchWithinSavepoint(
        table,
        rowIdAliasColumn,
        updates,
        editLimitBytes,
        isHistoryReplay
      );
      // Each cell's UPDATE there changed exactly its own row.
      if (setsChildKeys) {
        assertUpdateChangedOnlyItsRows(table, changesBefore, readTotalChanges(), updates.length, updates.length);
      }
      runSingleStatement(`RELEASE ${savepointName}`);
      return results;
    }
    const rowIds = [...new Set(updates.map(update => validateRowId(update.rowId)))];
    const columns = [...new Set(updates.map(update => update.column))];
    const escapedTable = escapeMainIdentifier(table);
    const currentValues = new Map();
    const predicates = buildRecordIdentityPredicateChunks(rowIds, { kind: 'rowid' });
    for (const predicate of predicates) {
      const currentResult = executeWithProgressHandler(() => db.exec(
        `SELECT CAST(rowid AS TEXT), ${columns.map(buildStoredCellStateProjection).join(', ')} ` +
        `FROM ${escapedTable} WHERE ${predicate.sql}`,
        normalizeBindParams(predicate.params),
        { useBigInt: true }
      ), undefined, EDIT_STATEMENT_TIMEOUT_MS)[0];
      for (const row of currentResult?.values ?? []) {
        const values = new Map();
        columns.forEach((column, index) => values.set(column, parseStoredCellState(
          row[index * 2 + 1],
          row[index * 2 + 2],
          `${table}.${column}`,
          { textEncoding }
        )));
        currentValues.set(String(validateRowId(row[0])), values);
      }
    }
    const results = [];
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
        const storedValue = applyJsonPatchValue(priorValue, prepared.value);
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
    let updatedDirectly = 0;
    for (const update of processedUpdates) {
      const escapedColumn = escapeIdentifier(update.column);
      const sql = update.operation === 'json_patch'
        ? `UPDATE OR ABORT ${escapedTable} SET ${escapedColumn} = json_patch(COALESCE(${escapedColumn}, '{}'), ?) WHERE rowid = ?`
        : `UPDATE OR ABORT ${escapedTable} SET ${escapedColumn} = ${bindPlaceholder(update.value)} WHERE rowid = ?`;
      executeWithProgressHandler(
        () => db.run(sql, normalizeBindParams([update.value, update.rowId])),
        undefined,
        EDIT_STATEMENT_TIMEOUT_MS
      );
      const changed = db.getRowsModified();
      if (changed === 1) updatedDirectly++;
      else if (!setsChildKeys) assertUpdateChangedOneRow(table, update.column, changed);
    }
    if (setsChildKeys) {
      assertUpdateChangedOnlyItsRows(table, changesBefore, readTotalChanges(), updatedDirectly, updates.length);
    }
    const remainingRowIds = new Set();
    for (const predicate of predicates) {
      const remaining = executeWithProgressHandler(() => db.exec(
        `SELECT CAST(rowid AS TEXT) FROM ${escapedTable} WHERE ${predicate.sql}`,
        normalizeBindParams(predicate.params),
        { useBigInt: true }
      ), undefined, EDIT_STATEMENT_TIMEOUT_MS)[0];
      for (const row of remaining?.values ?? []) {
        remainingRowIds.add(String(validateRowId(row[0])));
      }
    }
    if (rowIds.some(rowId => !remainingRowIds.has(String(rowId)))) {
      throw unresolvableTriggeredRowIdUpdateError(table);
    }
    const postValues = new Map();
    for (const predicate of predicates) {
      const post = executeWithProgressHandler(() => db.exec(
        `SELECT CAST(rowid AS TEXT), ${columns.map(buildStoredCellStateProjection).join(', ')} ` +
        `FROM ${escapedTable} WHERE ${predicate.sql}`,
        normalizeBindParams(predicate.params),
        { useBigInt: true }
      ), undefined, EDIT_STATEMENT_TIMEOUT_MS)[0];
      for (const row of post?.values ?? []) {
        const values = new Map();
        columns.forEach((column, index) => values.set(column, parseStoredCellState(
          row[index * 2 + 1],
          row[index * 2 + 2],
          `${table}.${column}`,
          { textEncoding }
        )));
        postValues.set(String(validateRowId(row[0])), values);
      }
    }
    const completedResults = results.map(result => {
      const postState = postValues.get(String(result.rowId))?.get(result.columnName);
      if (!postState) throw unresolvableTriggeredRowIdUpdateError(table);
      return { ...result, postState };
    });
    runSingleStatement(`RELEASE ${savepointName}`);
    return completedResults;
  } catch (e) {
    safeRollbackSavepoint(savepointName, 'updateCellBatch');
    throw e;
  }
}

/**
 * Add a column to a table.
 *
 * @param {string} table - Table name
 * @param {string} column - Column name
 * @param {string} type - Column type
 * @param {string} [defaultValue] - Default value
 */
async function addColumn(table, column, type, defaultValue) {
  assertUsableSqlIdentifier(table, 'Table name');
  assertUsableSqlIdentifier(column, 'Column name');
  if (!db) throw new Error('No database initialized');
  assertWritableMutation('Column creation');

  validateSqlType(type);

  let sql = `ALTER TABLE ${escapeMainIdentifier(table)} ` +
    `ADD COLUMN ${escapeIdentifier(column)} ${type}`;
  if (defaultValue !== undefined && defaultValue !== null && defaultValue !== "") {
    sql += ` DEFAULT ${formatDefaultValue(defaultValue)}`;
  }

  const savepointName = createViewSavepointName('sp_add_column');
  runSingleStatement(`SAVEPOINT ${savepointName}`);
  try {
    const dependenciesBefore = await captureViewDependencySnapshot();
    runSingleStatement(sql);
    assertNoNewBrokenSchemaDependencies(
      dependenciesBefore,
      await captureViewDependencySnapshot()
    );
    runSingleStatement(`RELEASE ${savepointName}`);
  } catch (error) {
    safeRollbackSavepoint(savepointName, 'addColumn');
    throw error;
  }
}

/**
 * Ping to check if database is responsive.
 *
 * @returns {Promise<boolean>} True if responsive
 */
async function ping() {
  if (!db) return false;
  try {
    db.exec('SELECT 1');
    return true;
  } catch {
    return false;
  }
}

/**
 * Reject worker-local reload requests. The demo host owns the original source,
 * so only it can authoritatively replace the database with fresh source bytes.
 *
 * @returns {Promise<void>}
 */
async function refreshFile() {
  throw new Error(
    'Reload must be handled by the demo host so it can reinitialize from the original database source'
  );
}

// ============================================================================
// RPC Message Handler
// ============================================================================

/**
 * Map of method names to handler functions.
 */
const methods = {
  initializeDatabase,
  runQuery,
  executeReadQuery,
  getCellMetadata,
  openCellReadSession,
  readCellChunk,
  closeCellReadSession,
  exportDatabase,
  exportTable,
  probeExportStop,
  fetchTableData,
  fetchTableCount,
  fetchSchema,
  getTableInfo,
  getPragmas,
  setPragma,
  updateCell,
  replaceOversizedCell,
  insertRow,
  insertRowWithHistory,
  deleteRows,
  findDependentIndexes,
  deleteColumns,
  createTable,
  getViewDefinition,
  validateViewDefinition,
  previewViewDefinition,
  createView,
  editView,
  dropView,
  undoModification,
  redoModification,
  updateCellBatch,
  addColumn,
  ping,
  refreshFile
};

/**
 * Handle incoming RPC messages from the main thread.
 */
self.onmessage = async (event) => {
  const envelope = event.data;

  // Validate message format
  if (!envelope || envelope.channel !== 'rpc' || !envelope.content) {
    // Never retain or print an attacker-controlled envelope: it may contain a
    // complete database, cell values, or an intentionally huge object graph.
    console.warn('[Worker] Invalid message format', {
      valueType: envelope === null
        ? 'null'
        : Array.isArray(envelope)
          ? 'array'
          : typeof envelope,
      hasRpcChannel: envelope?.channel === 'rpc',
      hasContent: Boolean(envelope?.content)
    });
    return;
  }

  const { kind, messageId, targetMethod, payload } = envelope.content;

  // Only handle invoke messages
  if (kind !== 'invoke') {
    return;
  }

  // Correlation IDs are reflected in the response. Keep that reflection
  // bounded and typed so a malformed caller cannot make every response carry
  // an attacker-sized object graph.
  if (typeof messageId !== 'string' || messageId.length === 0 || messageId.length > 256) {
    console.warn('[Worker] Invalid RPC correlation ID');
    return;
  }

  // Find handler
  const hasHandler = typeof targetMethod === 'string'
    && Object.prototype.hasOwnProperty.call(methods, targetMethod);
  const handler = hasHandler ? methods[targetMethod] : undefined;
  if (typeof handler !== 'function') {
    self.postMessage({
      channel: 'rpc',
      content: {
        kind: 'response',
        messageId,
        success: false,
        errorMessage: `Unknown method: ${typeof targetMethod === 'string'
          ? targetMethod.slice(0, 256)
          : '<invalid>'}`
      }
    });
    return;
  }

  if (!Array.isArray(payload)) {
    self.postMessage({
      channel: 'rpc',
      content: {
        kind: 'response',
        messageId,
        success: false,
        errorMessage: 'Worker RPC payload must be an array'
      }
    });
    return;
  }

  // Execute handler
  if (movingHeap) await movingHeap;
  runningCalls++;
  try {
    assertCellReadSessionAllowsMethod(targetMethod);
    const result = await handler(...payload);

    const response = {
      channel: 'rpc',
      content: {
        kind: 'response',
        messageId,
        success: true,
        data: result
      }
    };
    // A merged database image is already a dedicated Uint8Array from sql.js.
    // Transfer its buffer so the page does not retain a second structured-
    // clone copy before constructing the download Blob.
    if (targetMethod === 'exportDatabase' && result instanceof Uint8Array) {
      const transferableResult = result.byteOffset === 0
        && result.byteLength === result.buffer.byteLength
        && result.buffer instanceof ArrayBuffer
        ? result
        : result.slice();
      response.content.data = transferableResult;
      self.postMessage(response, [transferableResult.buffer]);
    } else {
      self.postMessage(response);
    }
  } catch (error) {
    const errorMessage = getErrorMessage(error);
    console.error('[Worker] Method error:', targetMethod, errorMessage);

    let errorData;
    try {
      errorData = toCellEditRpcErrorData(error) ?? toWebviewPayloadLimitErrorData(error);
    } catch {
      // Hostile rejection objects are reported as bounded scalar errors only.
    }
    self.postMessage({
      channel: 'rpc',
      content: {
        kind: 'response',
        messageId,
        success: false,
        errorMessage,
        ...(errorData ? { error: errorData } : {})
      }
    });
  } finally {
    runningCalls--;
    if (runningCalls === 0) releaseGrownHeapWhenIdle();
  }
};

/**
 * WebAssembly memory never shrinks: a statement that needed a large heap
 * leaves the module that large while anything holds it. Past this size, and
 * once no call runs, the connection moves to a module of its own
 * (releaseGrownHeap) and the old one can be freed. Calls that arrive
 * meanwhile wait for the move.
 */
const HEAP_RELEASE_BYTES = 512 * 1024 * 1024;
const CONNECTION_PRAGMAS = ['foreign_keys', 'journal_mode', 'synchronous', 'cache_size', 'locking_mode', 'temp_store', 'query_only'];
let runningCalls = 0;
let movingHeap = null;
let sqlJsConfig = null;

function releaseGrownHeapWhenIdle() {
  if (movingHeap || !db || !SQL || storageMode !== 'memory' || !(SQL.HEAPU8 instanceof Uint8Array)
    || SQL.HEAPU8.length <= HEAP_RELEASE_BYTES) return;
  const heap = SQL.HEAPU8.length;
  movingHeap = releaseGrownHeap()
    .then(stay => { if (stay) console.warn(`[Worker] The WebAssembly heap of ${heap} bytes is kept for now: ${stay}`); })
    .catch(error => console.warn(`[Worker] The WebAssembly heap of ${heap} bytes is kept: ${getErrorMessage(error)}`))
    .finally(() => { movingHeap = null; });
}

/** Why the connection cannot move to another module's instance now, or undefined. */
function heldState() {
  if (!db || storageMode !== 'memory') return 'the database is not held as an image';
  if (activeCellReadSession) return 'a read session is open';
  if (db.exec('SELECT 1 FROM temp.sqlite_schema LIMIT 1').length > 0) return 'the connection has TEMP objects';
  if ((db.exec('PRAGMA database_list')[0]?.values.length ?? 0) > 2) return 'another database is attached';
  try {
    db.exec('BEGIN');
  } catch {
    return 'a transaction is open';
  }
  db.exec('ROLLBACK');
  return undefined;
}

/** Moves the connection to a new module's instance; returns why it stayed, where it did. */
async function releaseGrownHeap() {
  const held = heldState();
  if (held) return held;
  // The glue keeps the first module it loads; loading it again starts over.
  const previousInit = self.initSqlJs;
  importScripts(SQL_JS_GLUE_URL);
  const next = await startKeepingByteOrderMarks(globalThis, () => self.initSqlJs({ ...sqlJsConfig }));
  if (next === SQL || self.initSqlJs === previousInit) return 'the glue gave the same module';
  const registerRuntime = next._sqlite_explorer_register_query_plan;
  if (typeof registerRuntime === 'function' && registerRuntime() !== 0) return 'the runtime functions did not register';
  const heldNow = heldState();
  if (heldNow) return heldNow;
  const pragmas = CONNECTION_PRAGMAS.map(pragma => [pragma, db.exec(`PRAGMA ${pragma}`)[0]?.values[0]?.[0]]);
  const opened = new next.Database(db.export());
  try {
    defineStatistics(opened);
    for (const [pragma, value] of pragmas) {
      if (!(Number.isSafeInteger(value) || (typeof value === 'string' && /^[a-zA-Z0-9_-]+$/.test(value)))) {
        throw new Error(`SQLite returned an invalid PRAGMA ${pragma} value`);
      }
      if (opened.exec(`PRAGMA ${pragma}`)[0]?.values[0]?.[0] === value) continue;
      opened.exec(`PRAGMA ${pragma} = ${typeof value === 'number' ? value : `'${value}'`}`);
      if (opened.exec(`PRAGMA ${pragma}`)[0]?.values[0]?.[0] !== value) {
        throw new Error(`SQLite did not apply PRAGMA ${pragma} on the new instance`);
      }
    }
  } catch (error) {
    opened.close();
    throw error;
  }
  db.close();
  db = opened;
  SQL = next;
  return undefined;
}

// ============================================================================
// Worker Ready
// ============================================================================
