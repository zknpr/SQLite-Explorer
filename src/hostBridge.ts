/**
 * Host Bridge Module
 *
 * Provides methods exposed to the webview for communicating with VS Code.
 * These methods are called via RPC from the webview to perform operations
 * like file operations, dialogs, and database queries.
 */

import * as vsc from 'vscode';

import type { DatabaseEditorProvider, DatabaseViewerProvider } from './editorController';
import { ConfigurationSection, ExtensionId, getMaxInlineCellBytes, getMaxUndoMemoryBytes, SidebarLeft, SidebarRight, UriScheme } from './config';
import { IsCursorIDE } from './helpers';

import type { DatabaseDocument } from './databaseModel';
import type { CellValue, RecordId, DialogConfig, DialogButton, CellUpdate, CellUpdateResult, TableQueryOptions, TableCountOptions, TableCountResult, QueryResultSet, WebviewQueryResultSet, SchemaSnapshot, ColumnMetadata, CellContentType, DbParams, ExportOptions, ViewDefinitionIntent, ViewTriggerDefinition, TableIdentity, ColumnDropTableState, CellReadTarget, CellReadSession, CellReadChunk } from './core/types';
import { prepareCellUpdateForStorage } from './core/json-utils';
import {
  assertMutableRecordId,
  buildRecordIdentityPredicate,
  classifyTableIdentity,
  decodePrimaryKeyRecordId,
  encodePrimaryKeyRecordId,
  isPrimaryKeyRecordId,
  primaryKeyColumnsFromTableInfo,
  MAIN_TABLE_KIND_SQL,
  shadowTableReason
} from './core/row-identity';
import {
  assertUsableSqlIdentifier,
  escapeIdentifier,
  escapeMainIdentifier,
  validateRowId
} from './core/sql-utils';
import {
  assertColumnDropHistoryFitsUndoBudget,
  assertColumnDropTableAlterable,
  hasStoredBytes,
  readColumnDropStatistics,
  assertColumnDropTableTextExact,
  assertTableSchemaStateCurrent,
  buildColumnDropHistorySizePreflight,
  buildColumnDropValueProjection,
  columnDropPrimaryKeyRecordId,
  COLUMN_DROP_TABLE_STATE_SQL,
  COLUMN_DROP_TABLE_TEXT_SQL,
  mapColumnDropTableState,
  readColumnDropValue
} from './core/column-drop';
import { runReadSnapshot } from './core/operation-serializer';
import {
  isViewDefinitionConflictError,
  MAX_VIEW_DEFINITION_CONFIRMATION_ATTEMPTS,
  VIEW_DEFINITION_RETRY_EXHAUSTED_MESSAGE
} from './core/view-utils';
import { DEFAULT_MAX_PAGE_RESPONSE_BYTES } from './core/cell-containment';
import { normalizeTablePageOptions } from './core/table-pagination';
import { normalizeCellTextEncoding } from './core/cell-read';
import { bindableIntegerValue } from './core/integer-utils';
import { estimateUndoMemoryBytes } from './core/undo-history';
import type { CellMaterializationService } from './cellMaterialization';
import { openCellContentViewer } from './cellContentViewer';
import { writeCellFile } from './tableExporter';
import { plainNotificationText } from './notificationText';
import { checkBeforeReading } from './databaseFileSizeLimit';
import {
  assertCellValueWithinEditLimit,
  assertCellValuesWithinEditLimit,
  CellEditPolicyError,
  DEFAULT_MAX_CELL_EDIT_BYTES,
  formatOversizedCellReplacementWarning,
  isOversizedCellReplacementConflictError,
  isOversizedCellReplacementRequiredError,
  MAX_OVERSIZED_CELL_REPLACEMENT_ATTEMPTS,
  OVERSIZED_CELL_REPLACEMENT_RETRY_EXHAUSTED_MESSAGE
} from './core/cell-edit-policy';

interface ActiveCellMediaPreview {
  requestId: string;
  previewId: string;
  uri: vsc.Uri;
  panel: vsc.WebviewPanel;
}

interface ActiveCellMediaRequest {
  requestId: string;
  controller: AbortController;
  panel: vsc.WebviewPanel;
}

function primaryKeyReplacementGrowthBytes(value: CellValue): number {
  const sourceUnits = typeof value === 'string'
    ? value.length
    : value instanceof Uint8Array
      ? value.byteLength
      : typeof value === 'bigint'
        ? value.toString().length
        : 32;
  // A PK TEXT code unit can expand to at most nine URI-encoded characters
  // after JSON escaping; the history estimator counts two bytes per JS char.
  const estimate = sourceUnits * 18 + 256;
  return Number.isSafeInteger(estimate) ? estimate : Number.MAX_SAFE_INTEGER;
}

/** Upper-bound growth of repeated encoded PK identities returned by a batch. */
function estimatePrimaryKeyIdentityGrowthReserve(updates: readonly CellUpdate[]): number {
  const rows = new Map<string, { resultCount: number; replacementBytes: number }>();
  for (const update of updates) {
    if (!isPrimaryKeyRecordId(update.rowId)) continue;
    const rowKey = update.rowId;
    let row = rows.get(rowKey);
    if (!row) {
      row = { resultCount: 0, replacementBytes: 0 };
      rows.set(rowKey, row);
    }
    row.resultCount++;
    if (decodePrimaryKeyRecordId(update.rowId).columns.includes(update.column)) {
      row.replacementBytes += primaryKeyReplacementGrowthBytes(update.value);
    }
  }
  let reserve = 0;
  for (const row of rows.values()) {
    reserve += row.resultCount * row.replacementBytes;
  }
  return reserve;
}

/** Keep the provisional post-drop schema separately owned for history accounting. */
function cloneColumnDropTableState(state: ColumnDropTableState): ColumnDropTableState {
  return {
    tableSql: state.tableSql,
    columns: [...state.columns],
    ...(state.generatedColumns
      ? { generatedColumns: [...state.generatedColumns] }
      : {}),
    ...(state.dataVersion !== undefined ? { dataVersion: state.dataVersion } : {}),
    identity: state.identity.kind === 'rowid'
      ? { kind: 'rowid' }
      : {
          kind: 'primaryKey',
          columns: state.identity.columns.map(column => ({ ...column }))
        },
    schemaObjects: state.schemaObjects.map(object => ({ ...object }))
  };
}

interface CellMediaPreviewOptions {
  type: CellContentType;
  webviewId: string;
  requestId: string;
  /** UI snapshot length; the host rejects drift against authoritative reads. */
  sourceByteLength?: number;
}

const OVERSIZED_MEDIA_TYPES: Readonly<Record<string, {
  type: 'image' | 'audio' | 'video' | 'pdf';
  extension: string;
}>> = {
  'image/png': { type: 'image', extension: 'png' },
  'image/jpeg': { type: 'image', extension: 'jpg' },
  'image/gif': { type: 'image', extension: 'gif' },
  'image/bmp': { type: 'image', extension: 'bmp' },
  'image/webp': { type: 'image', extension: 'webp' },
  'audio/mpeg': { type: 'audio', extension: 'mp3' },
  'audio/ogg': { type: 'audio', extension: 'ogg' },
  'audio/wav': { type: 'audio', extension: 'wav' },
  'audio/flac': { type: 'audio', extension: 'flac' },
  'video/mp4': { type: 'video', extension: 'mp4' },
  'video/quicktime': { type: 'video', extension: 'mov' },
  'video/webm': { type: 'video', extension: 'webm' },
  'video/avi': { type: 'video', extension: 'avi' },
  'application/pdf': { type: 'pdf', extension: 'pdf' }
};

function bytesMatch(bytes: Uint8Array, offset: number, expected: readonly number[]): boolean {
  return offset >= 0
    && offset + expected.length <= bytes.byteLength
    && expected.every((value, index) => bytes[offset + index] === value);
}

/** Validate UI media classification against bytes from the materialization snapshot. */
function mediaSignatureMatches(mime: string, bytes: Uint8Array): boolean {
  const ascii = (offset: number, value: string) => bytesMatch(
    bytes,
    offset,
    Array.from(value, character => character.charCodeAt(0))
  );
  switch (mime) {
    case 'image/png': return bytesMatch(bytes, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    case 'image/jpeg': return bytesMatch(bytes, 0, [0xff, 0xd8, 0xff]);
    case 'image/gif': return ascii(0, 'GIF8');
    case 'image/bmp': return ascii(0, 'BM');
    case 'image/webp': return ascii(0, 'RIFF') && ascii(8, 'WEBP');
    case 'application/pdf': return ascii(0, '%PDF-');
    case 'audio/mpeg':
      return ascii(0, 'ID3')
        || bytesMatch(bytes, 0, [0xff, 0xfb])
        || bytesMatch(bytes, 0, [0xff, 0xf3])
        || bytesMatch(bytes, 0, [0xff, 0xf2]);
    case 'audio/ogg': return ascii(0, 'OggS');
    case 'audio/wav': return ascii(0, 'RIFF') && ascii(8, 'WAVE');
    case 'audio/flac': return ascii(0, 'fLaC');
    case 'video/webm': return bytesMatch(bytes, 0, [0x1a, 0x45, 0xdf, 0xa3]);
    case 'video/avi': return ascii(0, 'RIFF') && ascii(8, 'AVI ');
    case 'video/mp4':
    case 'video/quicktime': {
      if (bytes.byteLength < 12 || !ascii(4, 'ftyp')) return false;
      const brand = new TextDecoder('ascii').decode(bytes.subarray(8, 12));
      const quickTime = brand === 'qt  ' || brand.startsWith('M4A');
      return mime === 'video/quicktime' ? quickTime : !quickTime;
    }
    default: return false;
  }
}

/** A webview result has one canonical row matrix; sql.js aliases stay internal. */
export function toWebviewQueryResultSet(result: QueryResultSet): WebviewQueryResultSet {
  const { values: _values, records: _records, ...webviewResult } = result;
  return webviewResult;
}

/** Normalize a workspace URI path without importing Node's browser-incompatible path module. */
function normalizeUriPath(value: string): string {
  const segments: string[] = [];
  for (const segment of value.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      segments.pop();
    } else {
      segments.push(segment);
    }
  }
  return `/${segments.join('/')}`;
}

function uriPathDirname(value: string): string {
  const normalized = normalizeUriPath(value);
  const separator = normalized.lastIndexOf('/');
  return separator <= 0 ? '/' : normalized.slice(0, separator);
}

function uriDirectory(uri: vsc.Uri): vsc.Uri {
  const directoryPath = uriPathDirname(uri.path);
  // Uri.file derives the platform fsPath without Node's path module. Other
  // providers must retain their scheme and authority in browser workspaces.
  return uri.scheme === 'file'
    ? vsc.Uri.file(directoryPath)
    : uri.with({ path: directoryPath, query: '', fragment: '' });
}

function pathLeaf(value: string): string {
  const withoutTrailingSeparators = value.replace(/[\\/]+$/g, '');
  const separator = Math.max(
    withoutTrailingSeparators.lastIndexOf('/'),
    withoutTrailingSeparators.lastIndexOf('\\')
  );
  return withoutTrailingSeparators.slice(separator + 1);
}

// Type for Uint8Array-like objects (transferable over postMessage)
type Uint8ArrayLike = { buffer: ArrayBufferLike, byteOffset: number, byteLength: number };

/**
 * SECURITY: true when `candidate` names the base directory itself or a resource
 * inside it, decided on fully normalized paths. This is the single containment
 * implementation for readWorkspaceFileUri — both the workspace-folder branch
 * and the document-directory branch must go through it, because two subtly
 * different checks are exactly what allowed traversal bypasses in the past.
 *
 * `base` is either the directory itself (a workspace folder) or a file whose
 * parent directory is the boundary (the open database document).
 *
 * workspace.fs addresses every provider, including file:, by URI. Compare the
 * normalized POSIX URI path so this guard behaves identically in desktop and
 * browser extension hosts. A backslash is rejected rather than interpreted:
 * URI paths use `/`, while some Windows-backed providers may treat `\` as a
 * second separator. (Module-level on purpose: webviewMessageHandler dispatches
 * any function-valued HostBridge property by name, and this must not be callable.)
 */
function isUriContainedInDirectory(
  candidate: vsc.Uri,
  base: vsc.Uri,
  baseKind: 'directory' | 'parent-of-file'
): boolean {
  // An equal path on a different provider/authority is a different resource
  // space entirely.
  if (candidate.scheme !== base.scheme || candidate.authority !== base.authority) {
    return false;
  }
  if (candidate.path.includes('\\') || base.path.includes('\\')) {
    return false;
  }
  const baseDir = baseKind === 'directory' ? base.path : uriPathDirname(base.path);
  let resolvedDir = normalizeUriPath(baseDir);
  let resolvedCandidate = normalizeUriPath(candidate.path);
  if (candidate.scheme === 'file' && !candidate.authority && !import.meta.env?.VSCODE_BROWSER_EXT
    && typeof process !== 'undefined' && process.platform === 'win32') {
    // Uri.file may retain /C:/ while its serialized drag URI round-trips as /c:/.
    // Fold only that local Windows drive letter, never directory/provider case.
    const drive = /^\/([A-Z]):(?=\/|$)/;
    const lowerDrive = (_match: string, letter: string) => `/${letter.toLowerCase()}:`;
    resolvedDir = resolvedDir.replace(drive, lowerDrive);
    resolvedCandidate = resolvedCandidate.replace(drive, lowerDrive);
  }
  const prefix = resolvedDir.endsWith('/') ? resolvedDir : resolvedDir + '/';
  return resolvedCandidate === resolvedDir || resolvedCandidate.startsWith(prefix);
}

// Column type information
interface ColumnTypeInfo {
  [key: string]: unknown;
}

// Toast service interface for showing dialogs
interface ToastService {
  showInformationToast<T extends string | DialogButton>(message: string, options?: DialogConfig, ...items: T[]): Promise<T | undefined>;
  showWarningToast<T extends string | DialogButton>(message: string, options?: DialogConfig, ...items: T[]): Promise<T | undefined>;
  showErrorToast<T extends string | DialogButton>(message: string, options?: DialogConfig, ...items: T[]): Promise<T | undefined>;
}

/** Calls that create a new history entry after their backend mutation succeeds. */
const HISTORY_RECORDING_METHODS = [
  'updateCell',
  'insertRow',
  'deleteRows',
  'deleteColumns',
  'createTable',
  'createView',
  'editView',
  'dropView',
  'updateCellBatch',
  'addColumn',
  'setPragma'
] as const;

/** Methods whose complete host-side lifecycle must precede a paged snapshot. */
const TRACKED_MUTATION_METHODS = [
  ...HISTORY_RECORDING_METHODS,
  'triggerUndo',
  'triggerRedo'
] as const;

const HISTORY_RECORDING_METHOD_NAMES = new Set<string>(HISTORY_RECORDING_METHODS);

/** Keep this paired with the settings modal's stored-vs-session-only wording. */
const WASM_PERSISTENT_PRAGMAS = new Set(['journal_mode', 'auto_vacuum']);

function sameEffectivePragmaValue(left: CellValue, right: CellValue): boolean {
  return typeof left === 'string' && typeof right === 'string'
    ? left.toLowerCase() === right.toLowerCase()
    : Object.is(left, right);
}

/**
 * Bridge between VS Code host and webview.
 *
 * These methods are called from within the webview via the RPC mechanism.
 * They provide access to VS Code APIs and extension functionality.
 */
/**
 * SQL text cannot name a column or an index whose stored name is not valid
 * UTF-8, so a drop could not remove it: refuse it before anything changes.
 */
function assertDropNamesWritable(
  table: string,
  columns: readonly string[],
  tableInfo: readonly { identifier: string }[],
  state: ColumnDropTableState,
  dependentIndexes: readonly string[]
): void {
  for (const column of columns) {
    const place = tableInfo.findIndex(info => info.identifier === column);
    if (place >= 0 && hasStoredBytes(state.columns[place] ?? '')) {
      throw new Error(`Cannot delete columns on ${table}: the name of column ${column} is not valid UTF-8`);
    }
  }
  const unnamed = dependentIndexes.find(name => !state.schemaObjects.some(object => (
    object.type === 'index' && object.identifier === name
  )));
  if (unnamed !== undefined) {
    throw new Error(`Cannot delete columns on ${table}: the name of index ${unnamed} is not valid UTF-8`);
  }
}

export class HostBridge implements ToastService {
  private activePreviewController: AbortController | undefined;
  private activeCellMaterializationController: AbortController | undefined;
  private readonly activeCellMediaPreviews = new Map<string, ActiveCellMediaPreview>();
  private readonly activeCellMediaRequests = new Map<string, ActiveCellMediaRequest>();
  private readonly mediaPanelSubscriptions = new Map<vsc.WebviewPanel, vsc.Disposable>();

  constructor(
    private readonly viewerProvider: DatabaseEditorProvider | DatabaseViewerProvider,
    private readonly document: DatabaseDocument,
  ) {
    // Track the whole bridge call rather than only its worker Promise: history
    // and content-change events are part of the snapshot's logical state.
    // Lightweight document doubles used by focused HostBridge tests predate
    // this lifecycle API and intentionally keep their direct method behavior.
    if (typeof this.document.runTrackedMutation !== 'function') return;
    const methods = this as unknown as Record<string, (...args: unknown[]) => unknown>;
    for (const methodName of TRACKED_MUTATION_METHODS) {
      const implementation = methods[methodName].bind(this);
      Object.defineProperty(this, methodName, {
        configurable: false,
        enumerable: false,
        value: (...args: unknown[]) => this.document.runTrackedMutation(
          () => implementation(...args),
          HISTORY_RECORDING_METHOD_NAMES.has(methodName)
        )
      });
    }
  }

  // Getters for provider properties
  private get webviews() { return this.viewerProvider.webviews; }
  private get reporter() { return this.viewerProvider.reporter; }
  private get context() { return this.viewerProvider.context; }
  private get cellMaterializer(): CellMaterializationService | undefined {
    return this.viewerProvider.cellMaterializer;
  }

  /**
   * Ensures the database operations are initialized and returns them.
   * Throws an error if they are not.
   */
  private ensureDatabaseInitialized() {
    const ops = this.document.databaseOperations;
    if (!ops) {
      throw new Error("Database not initialized");
    }
    return ops;
  }

  private captureConnectionGeneration(): number {
    return this.document.connectionGeneration;
  }

  private isConnectionGenerationCurrent(generation: number): boolean {
    return generation === this.document.connectionGeneration;
  }

  /** Refuse a write whose read/confirmation phase belonged to an older database. */
  private assertConnectionGeneration(generation: number): void {
    if (!this.isConnectionGenerationCurrent(generation)) {
      throw new Error(vsc.l10n.t(
        'The document was reloaded while this operation was in progress. No changes were applied.'
      ));
    }
  }

  /**
   * The grid leaves a shadow table as it is: its virtual table keeps its rows,
   * and a change made to them directly leaves the virtual table's index out
   * of step with them. The SQL editor is not affected.
   */
  private async assertTableEditable(
    dbOps: ReturnType<HostBridge['ensureDatabaseInitialized']>,
    table: string
  ): Promise<void> {
    const kind = (await dbOps.executeQuery(MAIN_TABLE_KIND_SQL, [table]))[0]?.rows[0]?.[0];
    const reason = await shadowTableReason(dbOps, table, kind);
    if (reason) throw new Error(reason);
  }

  /**
   * Resolve declared table identity before interpreting an untrusted RecordId.
   * `refuseShadowTables` refuses as assertTableEditable does, from the same row.
   */
  private async resolveTableIdentity(
    dbOps: ReturnType<HostBridge['ensureDatabaseInitialized']>,
    table: string,
    knownColumns?: readonly ColumnMetadata[],
    refuseShadowTables = false
  ): Promise<TableIdentity> {
    const metadata = await dbOps.executeQuery(
      `SELECT "type", "wr" FROM pragma.pragma_table_list ` +
      `WHERE "schema" = 'main' AND "name" = ? LIMIT 1`,
      [table]
    );
    if ((metadata[0]?.rows.length ?? 0) === 0) {
      throw new Error(`Table not found: ${table}`);
    }
    if (refuseShadowTables) {
      const reason = await shadowTableReason(dbOps, table, metadata[0].rows[0][0]);
      if (reason) throw new Error(reason);
    }
    const kind = classifyTableIdentity(metadata[0].rows[0][0], metadata[0].rows[0][1]);
    if (!kind) throw new Error(`Table not found: ${table}`);
    if (kind === 'rowid') return { kind: 'rowid' };
    const columns = primaryKeyColumnsFromTableInfo(
      knownColumns ?? await dbOps.getTableInfo(table)
    );
    if (columns.length === 0) throw new Error(`WITHOUT ROWID table ${table} has no declared primary key`);
    return { kind: 'primaryKey', columns };
  }

  /** Capture exact DDL and owned schema objects for guarded column-drop history. */
  private async captureColumnDropTableState(
    dbOps: ReturnType<HostBridge['ensureDatabaseInitialized']>,
    table: string,
    columns: readonly ColumnMetadata[],
    identity: TableIdentity
  ): Promise<ColumnDropTableState> {
    const result = await dbOps.executeQuery(
      COLUMN_DROP_TABLE_STATE_SQL,
      [table, table]
    );
    const dataVersionResult = await dbOps.executeQuery('PRAGMA data_version');
    const dataVersion = Number(dataVersionResult[0]?.rows[0]?.[0]);
    return mapColumnDropTableState(
      table,
      columns.map(column => column.identifier),
      identity,
      result[0]?.rows ?? [],
      columns.filter(column => column.isGenerated).map(column => column.identifier),
      dataVersion
    );
  }

  /**
   * Initialize the connection - returns metadata about the database connection.
   * Database operations (executeQuery, serializeDatabase, etc.) are exposed as separate methods
   * on HostBridge to avoid nested proxy issues.
   *
   * @returns Connection info including filename and read-only status
   */
  async initialize() {
    const { document } = this;
    if (this.webviews.has(document.uri)) {
      this.reporter?.sendTelemetryEvent("open");
      // Return connection info instead of proxying databaseOps directly.
      return {
        connected: document.isConnected,
        filename: document.fileParts.filename,
        readOnly: this.isReadOnly,
        cellEditBehavior: document.cellEditBehavior,
        ...(document.reloadRequiredReason ? { reloadRequiredReason: document.reloadRequiredReason } : {}),
        ...(Number.isSafeInteger(document.connectionGeneration)
          ? { connectionGeneration: document.connectionGeneration }
          : {}),
      };
    }
    throw new Error("Document not found in webviews");
  }

  /**
   * Test database connection.
   */
  async ping() {
    const { document } = this;
    if (!document.databaseOperations) {
      return false;
    }
    if ('ping' in document.databaseOperations) {
      return await document.databaseOperations.ping();
    }
    return false;
  }

  /** Expose the engine's bounded snapshot reader without materializing a cell in the host. */
  async openCellReadSession(target: CellReadTarget): Promise<CellReadSession> {
    return this.ensureDatabaseInitialized().openCellReadSession(target);
  }

  async readCellChunk(
    sessionId: string,
    byteOffset: number,
    maxBytes: number
  ): Promise<CellReadChunk> {
    return this.ensureDatabaseInitialized().readCellChunk(sessionId, byteOffset, maxBytes);
  }

  async closeCellReadSession(sessionId: string): Promise<void> {
    await this.ensureDatabaseInitialized().closeCellReadSession(sessionId);
  }

  /**
   * Export the database as a Uint8Array.
   * This is an explicit user-requested whole-image export, not an automatic
   * document save, so it intentionally remains materializing. Exposed directly
   * to avoid nested proxy issues. Writable paged engines return their merged
   * base-plus-overlay image; read-only paged engines keep the engine's explicit
   * unsupported-export error.
   *
   * @param filename - The filename for the export
   * @returns The database as a Uint8Array
   */
  async exportDb(filename: string) {
    const dbOps = this.ensureDatabaseInitialized();
    return dbOps.serializeDatabase();
  }

  /**
   * One engine call of an edit of `object`: where the engine stopped it at
   * its time limit and rolled it back, the user may run it again without one
   * (DatabaseDocument.runAgainWithoutEditLimit).
   */
  async #edit<T>(object: string, call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (stopped) {
      const runAgain = (this.document as { runAgainWithoutEditLimit?: DatabaseDocument['runAgainWithoutEditLimit'] }).runAgainWithoutEditLimit;
      const again = await runAgain?.call(this.document, vsc.l10n.t('The change to {0}', object), stopped, call) as { value: T } | undefined;
      if (again) return again.value;
      throw stopped;
    }
  }

  /**
   * Update a single cell value.
   */
  async updateCell(table: string, rowId: RecordId, column: string, value: CellValue, _originalValue?: CellValue) {
    value = bindableIntegerValue(value);
    const dbOps = this.ensureDatabaseInitialized();
    const connectionGeneration = this.captureConnectionGeneration();

    // Check if the document is read-only
    if (this.isReadOnly) {
      throw new Error("Document is read-only");
    }
    assertMutableRecordId(rowId);
    const editLimitBytes = DEFAULT_MAX_CELL_EDIT_BYTES;
    // Refuse values the transport cannot carry before any database read or
    // confirmation work. Inline preview settings are read-only concerns.
    assertCellValueWithinEditLimit(value, editLimitBytes);

    const identity = await this.resolveTableIdentity(dbOps, table, undefined, true);
    const predicate = buildRecordIdentityPredicate(rowId, identity);
    this.assertConnectionGeneration(connectionGeneration);

    const escapedColumn = escapeIdentifier(column);
    const byteLengthExpression =
      `CASE WHEN ${escapedColumn} IS NULL THEN 0 ` +
      `ELSE length(CAST(${escapedColumn} AS BLOB)) END`;
    let databaseTextEncoding: ReturnType<typeof normalizeCellTextEncoding> | undefined;

    for (let attempt = 1; attempt <= MAX_OVERSIZED_CELL_REPLACEMENT_ATTEMPTS; attempt++) {
      // The CASE expression is the containment boundary for edit history: a
      // bounded prior follows the existing path, while an oversized prior is
      // represented only by typeof()/exact byte length and is never returned.
      const current = await dbOps.executeQuery(
        `SELECT typeof(${escapedColumn}), ${byteLengthExpression}, ` +
        `CASE WHEN typeof(${escapedColumn}) IN ('text', 'blob') ` +
        `AND ${byteLengthExpression} > ? THEN NULL ELSE ${escapedColumn} END, ` +
        `CASE WHEN typeof(${escapedColumn}) = 'text' ` +
        `AND ${byteLengthExpression} <= ? THEN CAST(${escapedColumn} AS BLOB) END ` +
        `FROM ${escapeMainIdentifier(table)} WHERE ${predicate.sql} LIMIT 1`,
        [editLimitBytes, editLimitBytes, ...predicate.params]
      );
      this.assertConnectionGeneration(connectionGeneration);
      const currentRow = current[0]?.rows[0];
      if (!currentRow) {
        throw new Error(`Cannot update ${table}.${column}: row ${rowId} no longer exists`);
      }
      const storageClass = currentRow[0];
      const rawByteLength = currentRow[1];
      const byteLength = typeof rawByteLength === 'bigint'
        ? Number(rawByteLength)
        : rawByteLength;
      if (
        !['null', 'integer', 'real', 'text', 'blob'].includes(String(storageClass))
        || !Number.isSafeInteger(byteLength)
        || Number(byteLength) < 0
      ) {
        throw new Error(`SQLite returned invalid cell metadata for ${table}.${column}`);
      }

      const oversized = (storageClass === 'text' || storageClass === 'blob')
        && Number(byteLength) > editLimitBytes;
      if (oversized) {
        const expected = {
          storageClass,
          byteLength: Number(byteLength)
        } as const;
        const answer = await vsc.window.showWarningMessage(
          plainNotificationText(formatOversizedCellReplacementWarning(table, column, expected)),
          { modal: true },
          { title: vsc.l10n.t('Replace Without Undo'), value: true },
          { title: vsc.l10n.t('Cancel'), value: false, isCloseAffordance: true }
        );
        if (!answer?.value) throw new vsc.CancellationError();

        this.assertConnectionGeneration(connectionGeneration);
        if (!('replaceOversizedCell' in dbOps)) {
          throw new Error('Backend does not support guarded oversized-cell replacement');
        }
        try {
          const updatedRowId = await this.#edit(table, () => dbOps.replaceOversizedCell(
            table,
            rowId,
            column,
            value,
            expected,
            editLimitBytes
          ));
          this.assertConnectionGeneration(connectionGeneration);
          const newTargetRowId = updatedRowId ?? rowId;
          // This bounded forward entry is the future file-backed-undo hook: a
          // later stage can attach a checksummed prior snapshot and remove the
          // barrier policy without changing the confirmed backend operation.
          this.document.recordExternalModification({
            label: 'Replace Oversized Cell',
            description: `Replace oversized ${table}.${column} without undo`,
            modificationType: 'cell_update',
            targetTable: table,
            targetRowId: rowId,
            ...(isPrimaryKeyRecordId(rowId) || newTargetRowId !== rowId
              ? { newTargetRowId }
              : {}),
            targetColumn: column,
            newValue: value,
            operation: 'set',
            undoPolicy: 'barrier',
            undoBarrierKind: 'oversized_cell'
          });
          return newTargetRowId;
        } catch (error) {
          // Metadata is exactly what the user confirmed. Re-read and re-confirm
          // if another writer changed it while the modal was open.
          if (isOversizedCellReplacementConflictError(error)) {
            if (attempt < MAX_OVERSIZED_CELL_REPLACEMENT_ATTEMPTS) continue;
            throw new Error(OVERSIZED_CELL_REPLACEMENT_RETRY_EXHAUSTED_MESSAGE, {
              cause: error
            });
          }
          throw error;
        }
      }

      let observedPriorValue = currentRow[2] as CellValue;
      if (storageClass === 'text') {
        const rawText = currentRow[3];
        if (!(rawText instanceof Uint8Array)) {
          throw new Error(`SQLite returned invalid raw TEXT metadata for ${table}.${column}`);
        }
        if (!databaseTextEncoding) {
          const encoding = await dbOps.executeQuery('PRAGMA encoding');
          this.assertConnectionGeneration(connectionGeneration);
          databaseTextEncoding = normalizeCellTextEncoding(encoding[0]?.rows[0]?.[0]);
        }
        let decoded: string;
        try {
          decoded = new TextDecoder(databaseTextEncoding, {
            fatal: true,
            ignoreBOM: true
          }).decode(rawText);
        } catch {
          decoded = '';
        }
        if (decoded !== currentRow[2]) {
          // The backend now records malformed TEXT as raw bytes. Prevent the
          // host's JSON-patch heuristic from interpreting a lossy JS string;
          // the guarded backend snapshot remains authoritative for undo.
          observedPriorValue = rawText;
        }
      }

      const primaryKeyIndex = identity.kind === 'primaryKey'
        ? identity.columns.findIndex(keyColumn => keyColumn.identifier === column)
        : -1;
      const priorValue = primaryKeyIndex >= 0
        ? predicate.primaryKey!.values[primaryKeyIndex]
        : observedPriorValue;
      const prepared = prepareCellUpdateForStorage(value, priorValue);

      this.assertConnectionGeneration(connectionGeneration);

      // Use specific method instead of generic exec
      // This allows the backend to handle safe SQL construction
      if ('updateCellBatch' in dbOps) {
        let historyCell: CellUpdateResult | undefined;
        try {
          [historyCell] = await this.#edit(table, () => dbOps.updateCellBatch(
            table,
            [{
              rowId,
              column,
              value: prepared.value,
              operation: prepared.operation
            }],
            editLimitBytes
          ));
        } catch (error) {
          // A concurrent writer can make the prior oversized after our
          // metadata read. Re-enter the metadata/confirmation loop rather than
          // bypassing the extension-host confirmation with a normal update.
          if (isOversizedCellReplacementRequiredError(error)) {
            if (attempt < MAX_OVERSIZED_CELL_REPLACEMENT_ATTEMPTS) continue;
            throw new Error(OVERSIZED_CELL_REPLACEMENT_RETRY_EXHAUSTED_MESSAGE, {
              cause: error
            });
          }
          throw error;
        }
        if (!historyCell) {
          throw new Error(`Backend did not return cell history for ${table}.${column}`);
        }
        const newTargetRowId = historyCell.newRowId ?? rowId;

        // Fire edit event
        this.document.recordExternalModification({
          label: 'Update Cell',
          description: `Update ${table}.${column}`,
          modificationType: 'cell_update',
          targetTable: table,
          targetRowId: rowId,
          ...(isPrimaryKeyRecordId(rowId) || newTargetRowId !== rowId
            ? { newTargetRowId }
            : {}),
          targetColumn: column,
          newValue: historyCell.newValue,
          operation: historyCell.operation,
          priorValue: historyCell.priorValue,
          priorState: historyCell.priorState,
          postState: historyCell.postState
        });
        return newTargetRowId;
      } else {
        // Fallback for older backend versions (shouldn't happen if built correctly)
        throw new Error("Backend does not support updateCell");
      }
    }
    throw new Error(OVERSIZED_CELL_REPLACEMENT_RETRY_EXHAUSTED_MESSAGE);
  }

  /**
   * Insert a new row.
   */
  async insertRow(table: string, data: Record<string, CellValue>) {
    data = Object.fromEntries(Object.entries(data).map(([column, value]) => [column, bindableIntegerValue(value)]));
    const dbOps = this.ensureDatabaseInitialized();
    const connectionGeneration = this.captureConnectionGeneration();

    if (this.isReadOnly) {
      throw new Error("Document is read-only");
    }

    const editLimitBytes = assertCellValuesWithinEditLimit(
      Object.values(data),
      DEFAULT_MAX_CELL_EDIT_BYTES
    );
    await this.assertTableEditable(dbOps, table);
    const modification = {
      label: 'Insert Row',
      description: `Insert row into ${table}`,
      modificationType: 'row_insert' as const,
      targetTable: table,
      rowData: data,
      insertedRow: { rowId: 0, row: {}, storageClasses: [] }
    };
    const undoMemoryLimitBytes = this.document.undoMemoryLimitBytes
      ?? getMaxUndoMemoryBytes();
    const baseMemoryBytes = estimateUndoMemoryBytes(modification);
    if (baseMemoryBytes > undoMemoryLimitBytes) {
      throw new Error(
        `Insert undo metadata exceeds the ${undoMemoryLimitBytes}-byte memory limit; ` +
        'insert fewer values or increase sqliteExplorer.maxUndoMemory.'
      );
    }

    if (typeof dbOps.insertRowWithHistory !== 'function') {
      throw new Error('Backend does not support guarded row insertion history');
    }
    const insertedRow = await this.#edit(table, () => dbOps.insertRowWithHistory!(
      table,
      data,
      editLimitBytes,
      undoMemoryLimitBytes - baseMemoryBytes
    ));
    this.assertConnectionGeneration(connectionGeneration);
    const rowId = insertedRow.rowId;

    // Fire edit event
    this.document.recordExternalModification({
      ...modification,
      targetRowId: rowId,
      rowData: insertedRow.row,
      insertedRow
    });

    return rowId;
  }

  /**
   * Delete rows.
   */
  async deleteRows(table: string, rowIds: RecordId[]) {
    const dbOps = this.ensureDatabaseInitialized();
    const connectionGeneration = this.captureConnectionGeneration();

    if (this.isReadOnly) {
      throw new Error("Document is read-only");
    }
    rowIds.forEach(assertMutableRecordId);
    await this.assertTableEditable(dbOps, table);

    const modification = {
      label: 'Delete Rows',
      description: `Delete ${rowIds.length} rows from ${table}`,
      modificationType: 'row_delete' as const,
      targetTable: table,
      affectedRowIds: rowIds,
      deletedRows: []
    };
    const undoMemoryLimitBytes = this.document.undoMemoryLimitBytes
      ?? getMaxUndoMemoryBytes();
    const baseMemoryBytes = estimateUndoMemoryBytes(modification);
    if (baseMemoryBytes > undoMemoryLimitBytes) {
      throw new Error(
        `Delete undo metadata exceeds the ${undoMemoryLimitBytes}-byte memory limit; ` +
        'delete fewer rows or increase sqliteExplorer.maxUndoMemory.'
      );
    }

    if (!('deleteRows' in dbOps)) {
      throw new Error("Backend does not support deleteRows");
    }
    const deletedRowsData = await this.#edit(table, () => dbOps.deleteRows(
      table,
      rowIds,
      undoMemoryLimitBytes - baseMemoryBytes
    ));
    this.assertConnectionGeneration(connectionGeneration);

    // Fire edit event
    this.document.recordExternalModification({
      ...modification,
      deletedRows: deletedRowsData
    });
  }

  /**
   * Delete columns.
   *
   * If columns have dependent indexes, shows a confirmation dialog to the user.
   * User can choose to drop the indexes and continue, or cancel the operation.
   *
   * @returns Object with `cancelled: true` if user cancelled, otherwise undefined
   */
  async deleteColumns(table: string, columns: string[]): Promise<{ cancelled: boolean } | void> {
    const dbOps = this.ensureDatabaseInitialized();
    const connectionGeneration = this.captureConnectionGeneration();

    if (this.isReadOnly) {
      throw new Error("Document is read-only");
    }
    await this.assertTableEditable(dbOps, table);

    // Check for dependent indexes before deletion
    let dependentIndexes: string[] = [];
    if ('findDependentIndexes' in dbOps) {
      dependentIndexes = await dbOps.findDependentIndexes(table, columns);
    }

    // If there are dependent indexes, ask the user for confirmation
    let confirmedSchemaState: ColumnDropTableState | undefined;
    if (dependentIndexes.length > 0) {
      // Bind the confirmation text to exact schema definitions, not only index
      // names. Another connection can replace a same-named index while the
      // modal is open; silently dropping that replacement would exceed what
      // the user actually confirmed.
      confirmedSchemaState = await runReadSnapshot(dbOps, async snapshotOps => {
        const tableInfo = await snapshotOps.getTableInfo(table);
        const identity = await this.resolveTableIdentity(snapshotOps, table, tableInfo);
        const state = await this.captureColumnDropTableState(
          snapshotOps,
          table,
          tableInfo,
          identity
        );
        // Before the confirmation: a drop that cannot run is not offered.
        assertDropNamesWritable(table, columns, tableInfo, state, dependentIndexes);
        return state;
      });
      const indexList = dependentIndexes.join(', ');
      const message = vsc.l10n.t(
        'The following indexes depend on the selected column(s) and will be dropped: {0}',
        indexList
      );

      const result = await vsc.window.showWarningMessage(
        plainNotificationText(message),
        { modal: true },
        { title: vsc.l10n.t('Drop Indexes & Continue'), value: true },
        { title: vsc.l10n.t('Cancel'), value: false, isCloseAffordance: true }
      );

      if (!result?.value) {
        // User cancelled the operation - return cancelled flag
        return { cancelled: true };
      }
    }

    // Keep the aggregate gate and full-value projection on one read snapshot.
    // The engine's schema-changing savepoint starts only after this snapshot is
    // admitted and released.
    const captured = await runReadSnapshot(dbOps, async snapshotOps => {
      const tableInfoBefore = await snapshotOps.getTableInfo(table);
      const identityBefore = await this.resolveTableIdentity(
        snapshotOps,
        table,
        tableInfoBefore
      );
      const stateBefore = await this.captureColumnDropTableState(
        snapshotOps,
        table,
        tableInfoBefore,
        identityBefore
      );
      if (confirmedSchemaState) {
        assertTableSchemaStateCurrent(
          table,
          confirmedSchemaState,
          stateBefore,
          'delete columns',
          'while the confirmation was open'
        );
      }
      // The table's schema text must read back exactly.
      assertColumnDropTableTextExact(
        table,
        stateBefore,
        (await snapshotOps.executeQuery(COLUMN_DROP_TABLE_TEXT_SQL, [table, table]))[0]?.rows ?? [],
        'delete columns'
      );
      assertColumnDropTableAlterable(table, stateBefore.tableSql);
      // A column whose name is not valid UTF-8 is read by its place: SQL text
      // cannot name it. Undo finds a row by its key's values, read by name.
      const namedByPlace = stateBefore.columns.some(hasStoredBytes);
      if (stateBefore.identity.kind === 'primaryKey' && stateBefore.identity.columns.some(column => hasStoredBytes(column.identifier))) {
        throw new Error(`Cannot delete columns on ${table}: the name of a key column is not valid UTF-8`);
      }
      assertDropNamesWritable(table, columns, tableInfoBefore, stateBefore, dependentIndexes);
      const colMap = new Map(tableInfoBefore.map(column => [
        column.identifier,
        // An empty declared type is meaningful in SQLite: staging it as TEXT
        // would apply affinity and could change restored INTEGER/BLOB values.
        column.declaredType
      ]));
      for (const column of columns) {
        if (!colMap.has(column)) {
          throw new Error(`Column not found in ${table}: ${column}`);
        }
      }
      // Undo puts every row back through the table's own definition, which a
      // NOT NULL column holding NULL refuses. SQLite reads "x IS NULL" on such
      // a column as false, so the test is typeof().
      const required = tableInfoBefore.flatMap((column, place) => column.isRequired && !column.isGenerated
        ? [`typeof(${namedByPlace ? `c${place}` : escapeIdentifier(column.identifier)}) = 'null'`]
        : []);
      const rows = namedByPlace
        ? `WITH s(${tableInfoBefore.map((_, place) => `c${place}`).join(', ')}) AS (SELECT * FROM ${escapeMainIdentifier(table)}) SELECT 1 FROM s`
        : `SELECT 1 FROM ${escapeMainIdentifier(table)}`;
      for (let start = 0; start < required.length; start += 100) {
        const found = await snapshotOps.executeQuery(
          `${rows} WHERE ${required.slice(start, start + 100).join(' OR ')} LIMIT 1`
        );
        if (found[0]?.rows.length) {
          throw new Error(`Cannot delete columns on ${table}: a NOT NULL column holds NULL, so the deletion could not be undone`);
        }
      }

      const modificationShape = {
        label: 'Delete Columns',
        description: `Delete columns ${columns.join(', ')} from ${table}`,
        modificationType: 'column_drop' as const,
        targetTable: table,
        deletedColumns: columns.map(column => ({
          name: column,
          type: colMap.get(column)!,
          data: [] as { rowId: RecordId; value: CellValue }[],
          // Its letters are counted per entry by the preflight.
          storageClasses: ''
        })),
        // A drop removes schema text and objects. A separately owned copy of
        // the pre-drop state is therefore a conservative post-drop reserve.
        columnDropSnapshot: {
          before: stateBefore,
          after: cloneColumnDropTableState(stateBefore)
        },
        droppedIndexes: dependentIndexes.length > 0 ? dependentIndexes : undefined
      };
      const undoMemoryLimitBytes = this.document.undoMemoryLimitBytes
        ?? getMaxUndoMemoryBytes();
      const baseMemoryBytes = estimateUndoMemoryBytes(modificationShape);
      if (!Number.isSafeInteger(baseMemoryBytes) || baseMemoryBytes > undoMemoryLimitBytes) {
        throw new Error(
          `Column-drop undo metadata exceeds the ${undoMemoryLimitBytes}-byte memory limit; ` +
          'drop fewer columns or increase sqliteExplorer.maxUndoMemory.'
        );
      }

      const colsData = columns.map(() => [] as { rowId: RecordId; value: CellValue }[]);
      const storageClasses = columns.map(() => [] as string[]);
      if (columns.length > 0) {
        const preflight = buildColumnDropHistorySizePreflight(
          table,
          columns,
          identityBefore
        );
        const resultRows: Array<readonly unknown[] | undefined> = [];
        for (const query of preflight.queries) {
          const result = await snapshotOps.executeQuery(query.sql, query.params);
          resultRows.push(result[0]?.rows[0]);
        }
        assertColumnDropHistoryFitsUndoBudget({
          table,
          droppedColumnCount: columns.length,
          preflight,
          resultRows,
          maxSnapshotBytes: undoMemoryLimitBytes - baseMemoryBytes
        });

        const identityColumns = identityBefore.kind === 'primaryKey'
          ? identityBefore.columns.map(column => column.identifier)
          : [];
        const identityProjection = identityBefore.kind === 'rowid'
          ? ['CAST(rowid AS TEXT)']
          : identityColumns.map(buildColumnDropValueProjection);
        const valueProjection = columns.map(buildColumnDropValueProjection);
        const result = await snapshotOps.executeQuery(
          `SELECT ${[...identityProjection, ...valueProjection].join(', ')} ` +
          `FROM ${escapeMainIdentifier(table)}`
        );
        const identityWidth = identityBefore.kind === 'rowid' ? 1 : identityColumns.length * 2;
        // A TEXT key is decoded in the database encoding and must reproduce its bytes.
        const keyEncoding = identityBefore.kind === 'primaryKey'
          ? normalizeCellTextEncoding((await snapshotOps.executeQuery('PRAGMA encoding'))[0]?.rows[0]?.[0])
          : undefined;
        for (const row of result[0]?.rows ?? []) {
          const rowId = identityBefore.kind === 'rowid'
            ? validateRowId(row[0] as RecordId)
            : columnDropPrimaryKeyRecordId(
                identityBefore,
                row.slice(0, identityWidth),
                keyEncoding!,
                `Cannot record undo for dropping ${columns.join(', ')} from ${table}`
              );
          for (let index = 0; index < columns.length; index++) {
            const offset = identityWidth + index * 2;
            const cell = readColumnDropValue(row[offset], row[offset + 1], `${table}.${columns[index]}`);
            colsData[index].push({ rowId, value: cell.value });
            storageClasses[index].push(cell.code);
          }
        }
      }
      const deletedColumnsData = columns.map((column, index) => ({
        name: column,
        type: colMap.get(column)!,
        data: colsData[index],
        storageClasses: storageClasses[index].join('')
      }));
      // Defend the DDL boundary even if a backend returns malformed aggregate
      // metadata. This exact check still runs before deleteColumns' savepoint.
      const entryBytes = estimateUndoMemoryBytes({
        ...modificationShape,
        deletedColumns: deletedColumnsData
      });
      if (entryBytes > undoMemoryLimitBytes) {
        throw new Error(
          `Column-drop undo snapshot exceeds the ${undoMemoryLimitBytes}-byte memory budget; ` +
          'drop fewer columns or rows, or increase sqliteExplorer.maxUndoMemory.'
        );
      }
      // The table's statistics are recorded only in what the entry leaves of
      // the budget, so they never refuse a drop: those that do not fit are
      // computed again by the undo.
      const statistics = await readColumnDropStatistics(snapshotOps, table, undoMemoryLimitBytes - entryBytes);
      if (statistics === 'recompute') stateBefore.recomputeStatistics = true;
      else if (statistics) {
        stateBefore.statistics = statistics;
        if (estimateUndoMemoryBytes({ ...modificationShape, deletedColumns: deletedColumnsData }) > undoMemoryLimitBytes) {
          delete stateBefore.statistics;
          stateBefore.recomputeStatistics = true;
        }
      }
      return { stateBefore, deletedColumnsData };
    });
    const { stateBefore, deletedColumnsData } = captured;

    this.assertConnectionGeneration(connectionGeneration);
    let stateAfter: ColumnDropTableState;
    if ('deleteColumns' in dbOps) {
      // Pass dependent indexes to be dropped first if user confirmed
      stateAfter = await this.#edit(table, () => dbOps.deleteColumns(
        table,
        columns,
        dependentIndexes.length > 0 ? dependentIndexes : undefined,
        stateBefore
      ));
    } else {
      throw new Error("Backend does not support deleteColumns");
    }

    // Fire edit event
    this.document.recordExternalModification({
      label: 'Delete Columns',
      description: `Delete columns ${columns.join(', ')} from ${table}`,
      modificationType: 'column_drop',
      targetTable: table,
      deletedColumns: deletedColumnsData,
      columnDropSnapshot: { before: stateBefore, after: stateAfter },
      droppedIndexes: dependentIndexes.length > 0 ? dependentIndexes : undefined
    });
  }

  /**
   * Create a new table.
   */
  async createTable(table: string, columns: import('./core/types').ColumnDefinition[], options?: import('./core/types').CreateTableOptions) {
    assertUsableSqlIdentifier(table, 'Table name');
    for (const column of columns) {
      assertUsableSqlIdentifier(column.name, 'Column name');
    }
    const dbOps = this.ensureDatabaseInitialized();

    if (this.isReadOnly) {
      throw new Error("Document is read-only");
    }

    let tableCreateSnapshot: ColumnDropTableState;
    if ('createTable' in dbOps) {
      tableCreateSnapshot = await this.#edit(table, () => options === undefined ? dbOps.createTable(table, columns) : dbOps.createTable(table, columns, options));
    } else {
      throw new Error("Backend does not support createTable");
    }

    // Fire edit event
    this.document.recordExternalModification({
      label: 'Create Table',
      description: `Create table ${table}`,
      modificationType: 'table_create',
      targetTable: table,
      tableDef: { columns, ...(options === undefined ? {} : { options }) },
      tableCreateSnapshot
    });
  }

  /** Read the editable SELECT body and attached INSTEAD OF triggers for a view. */
  async getViewDefinition(view: string) {
    return this.ensureDatabaseInitialized().getViewDefinition(view);
  }

  /** The owning viewer supplies the binding; another active tab cannot retarget it. */
  async openQueryEditor() {
    this.ensureDatabaseInitialized();
    await vsc.commands.executeCommand(`${ExtensionId}.newQuery`, this.document.uri);
  }

  /** Ask SQLite to compile a proposed view definition without changing the schema. */
  async validateViewDefinition(
    view: string,
    selectSql: string,
    intent: ViewDefinitionIntent = 'edit'
  ) {
    assertUsableSqlIdentifier(view, 'View name');
    const dbOps = this.ensureDatabaseInitialized();
    if (this.isReadOnly) {
      throw new Error('Document is read-only');
    }
    return dbOps.validateViewDefinition(view, selectSql, intent);
  }

  /** Return a bounded preview for a proposed view definition. */
  async previewViewDefinition(
    view: string,
    selectSql: string,
    limit: number = 50,
    intent: ViewDefinitionIntent = 'edit'
  ) {
    assertUsableSqlIdentifier(view, 'View name');
    const dbOps = this.ensureDatabaseInitialized();
    if (this.isReadOnly) {
      throw new Error('Document is read-only');
    }
    this.activePreviewController?.abort();
    const controller = new AbortController();
    this.activePreviewController = controller;
    try {
      return toWebviewQueryResultSet(await dbOps.previewViewDefinition(
        view,
        selectSql,
        limit,
        intent,
        controller.signal
      ));
    } finally {
      if (this.activePreviewController === controller) {
        this.activePreviewController = undefined;
      }
    }
  }

  /** Create a view and record enough state for save, undo, and redo. */
  async createView(view: string, selectSql: string) {
    assertUsableSqlIdentifier(view, 'View name');
    const dbOps = this.ensureDatabaseInitialized();
    const connectionGeneration = this.captureConnectionGeneration();
    if (this.isReadOnly) {
      throw new Error('Document is read-only');
    }

    this.assertConnectionGeneration(connectionGeneration);
    const definition = await this.#edit(view, () => dbOps.createView(view, selectSql));
    this.assertConnectionGeneration(connectionGeneration);
    this.document.recordExternalModification({
      label: 'Create View',
      description: `Create view ${view}`,
      modificationType: 'view_create',
      targetTable: view,
      viewDefAfter: definition
    });
    return definition;
  }

  /**
   * Atomically replace a view. Trigger preservation is the default; discarding
   * attached triggers requires a separate modal confirmation.
   */
  async editView(
    view: string,
    selectSql: string,
    preserveTriggers: boolean = true,
    expectedSql?: string,
    expectedTriggers?: readonly ViewTriggerDefinition[]
  ) {
    const dbOps = this.ensureDatabaseInitialized();
    const connectionGeneration = this.captureConnectionGeneration();
    if (this.isReadOnly) {
      throw new Error('Document is read-only');
    }

    let triggerSnapshot = expectedTriggers;
    if (!preserveTriggers) {
      const current = await dbOps.getViewDefinition(view);
      // Direct callers may not already hold a modal/editor snapshot. Capture
      // the exact trigger state shown in this confirmation so the engine can
      // reject a trigger added or changed while the dialog is open.
      triggerSnapshot = current.triggers;
      if (current.triggers.length > 0) {
        const triggerNames = current.triggers.map(trigger => trigger.identifier).join(', ');
        const answer = await vsc.window.showWarningMessage(
          plainNotificationText(vsc.l10n.t(
            'Editing view "{0}" without preserving triggers will permanently drop: {1}',
            view,
            triggerNames
          )),
          { modal: true },
          { title: vsc.l10n.t('Edit and Drop Triggers'), value: true },
          { title: vsc.l10n.t('Cancel'), value: false, isCloseAffordance: true }
        );
        if (!answer?.value) {
          return { cancelled: true } as const;
        }
      }
    }

    this.assertConnectionGeneration(connectionGeneration);
    const result = await this.#edit(view, () => dbOps.editView(
      view,
      selectSql,
      preserveTriggers,
      expectedSql,
      triggerSnapshot
    ));
    this.assertConnectionGeneration(connectionGeneration);
    this.document.recordExternalModification({
      label: 'Edit View',
      description: `Edit view ${view}`,
      modificationType: 'view_edit',
      targetTable: view,
      viewDefBefore: result.before,
      viewDefAfter: result.after
    });
    return result;
  }

  /** Drop a view only after a modal confirmation. */
  async dropView(view: string) {
    const dbOps = this.ensureDatabaseInitialized();
    const connectionGeneration = this.captureConnectionGeneration();
    if (this.isReadOnly) {
      throw new Error('Document is read-only');
    }

    for (let attempt = 1; attempt <= MAX_VIEW_DEFINITION_CONFIRMATION_ATTEMPTS; attempt++) {
      const current = await dbOps.getViewDefinition(view);
      const triggerNames = current.triggers.map(trigger => trigger.identifier).join(', ');
      const confirmationMessage = triggerNames
        ? vsc.l10n.t(
            'Drop view "{0}"? This will permanently drop its INSTEAD OF triggers: {1}',
            view,
            triggerNames
          )
        : vsc.l10n.t('Drop view "{0}"?', view);
      const answer = await vsc.window.showWarningMessage(
        plainNotificationText(confirmationMessage),
        { modal: true },
        { title: vsc.l10n.t('Drop View'), value: true },
        { title: vsc.l10n.t('Cancel'), value: false, isCloseAffordance: true }
      );
      if (!answer?.value) {
        return { cancelled: true } as const;
      }

      try {
        this.assertConnectionGeneration(connectionGeneration);
        const definition = await this.#edit(view, () => dbOps.dropView(
          view,
          current.sql,
          current.triggers
        ));
        this.assertConnectionGeneration(connectionGeneration);
        this.document.recordExternalModification({
          label: 'Drop View',
          description: `Drop view ${view}`,
          modificationType: 'view_drop',
          targetTable: view,
          viewDefBefore: definition
        });
        return;
      } catch (err) {
        // Re-read and re-confirm so the dialog always names the exact trigger
        // set guarded by the engine-side compare-and-swap.
        if (isViewDefinitionConflictError(err)) {
          if (attempt < MAX_VIEW_DEFINITION_CONFIRMATION_ATTEMPTS) continue;
          throw new Error(VIEW_DEFINITION_RETRY_EXHAUSTED_MESSAGE, { cause: err });
        }
        throw err;
      }
    }
    throw new Error(VIEW_DEFINITION_RETRY_EXHAUSTED_MESSAGE);
  }

  /**
   * Update multiple cells in batch.
   */
  async updateCellBatch(
    table: string,
    updates: CellUpdate[],
    label: string
  ): Promise<Pick<CellUpdateResult, 'rowId' | 'newRowId' | 'columnName'>[] | undefined> {
    updates = updates.map(update => ({ ...update, value: bindableIntegerValue(update.value) }));
    const dbOps = this.ensureDatabaseInitialized();
    const connectionGeneration = this.captureConnectionGeneration();

    if (this.isReadOnly) {
      throw new Error("Document is read-only");
    }
    updates.forEach(update => assertMutableRecordId(update.rowId));

    if (updates.length === 0) return;
    await this.assertTableEditable(dbOps, table);
    const editLimitBytes = assertCellValuesWithinEditLimit(
      updates.map(update => update.value),
      DEFAULT_MAX_CELL_EDIT_BYTES
    );

    const cellCountLabel = `${updates.length} cell${updates.length === 1 ? '' : 's'}`;
    const modification = {
      label: label || `Update ${cellCountLabel}`,
      description: `Update ${cellCountLabel} in ${table}`,
      modificationType: 'cell_update' as const,
      targetTable: table
    };
    // Account for every known field before the backend allocates prior values.
    // newRowId is conservatively present for all cells. A PK replacement can
    // make that URI-safe identity larger, and the larger ID is repeated in
    // every result for the affected row, so reserve its bounded growth too.
    const historyShape = {
      ...modification,
      affectedCells: updates.map(update => ({
        rowId: update.rowId,
        newRowId: update.rowId,
        columnName: update.column,
        priorValue: null,
        newValue: update.value,
        priorState: { storageClass: 'null' as const, value: null },
        postState: { storageClass: 'null' as const, value: null },
        operation: update.operation ?? 'set'
      }))
    };
    const identityRewriteReserve = estimatePrimaryKeyIdentityGrowthReserve(updates);
    const undoMemoryLimitBytes = this.document.undoMemoryLimitBytes
      ?? getMaxUndoMemoryBytes();
    const baseMemoryBytes = estimateUndoMemoryBytes(historyShape) + identityRewriteReserve;
    if (!Number.isSafeInteger(baseMemoryBytes) || baseMemoryBytes > undoMemoryLimitBytes) {
      throw new Error(
        `Batch update undo metadata exceeds the ${undoMemoryLimitBytes}-byte memory limit; `
        + 'update fewer cells or increase sqliteExplorer.maxUndoMemory.'
      );
    }

    this.assertConnectionGeneration(connectionGeneration);
    const historyCells = await this.#edit(table, () => dbOps.updateCellBatch(
      table,
      updates,
      editLimitBytes,
      undoMemoryLimitBytes - baseMemoryBytes
    ));
    this.assertConnectionGeneration(connectionGeneration);

    // Fire batch edit event
    this.document.recordExternalModification({
      ...modification,
      affectedCells: historyCells
    });
    // The viewer only reconciles identities. Exact INTEGERs and prior BLOBs
    // belong to host history, not VS Code's JSON-only webview reply channel.
    return historyCells.map(({ rowId, newRowId, columnName }) => ({
      rowId,
      ...(newRowId !== undefined ? { newRowId } : {}),
      columnName
    }));
  }

  /**
   * Add a new column to a table.
   */
  async addColumn(table: string, column: string, type: string, defaultValue?: string) {
    assertUsableSqlIdentifier(table, 'Table name');
    assertUsableSqlIdentifier(column, 'Column name');
    const dbOps = this.ensureDatabaseInitialized();
    const connectionGeneration = this.captureConnectionGeneration();

    if (this.isReadOnly) {
      throw new Error("Document is read-only");
    }

    await this.assertTableEditable(dbOps, table);
    const columnAddBeforeSnapshot = await runReadSnapshot(dbOps, async snapshotOps => {
      const tableInfo = await snapshotOps.getTableInfo(table);
      const identity = await this.resolveTableIdentity(snapshotOps, table, tableInfo);
      return this.captureColumnDropTableState(snapshotOps, table, tableInfo, identity);
    });
    this.assertConnectionGeneration(connectionGeneration);

    let columnAddSnapshot: ColumnDropTableState;
    if ('addColumn' in dbOps) {
      columnAddSnapshot = await this.#edit(table, () => dbOps.addColumn(
        table,
        column,
        type,
        defaultValue,
        columnAddBeforeSnapshot
      ));
    } else {
      throw new Error("Backend does not support addColumn");
    }
    this.assertConnectionGeneration(connectionGeneration);

    // Fire edit event
    this.document.recordExternalModification({
      label: 'Add Column',
      description: `Add column ${column} to ${table}`,
      modificationType: 'column_add',
      targetTable: table,
      targetColumn: column,
      columnDef: { type, defaultValue },
      columnAddBeforeSnapshot,
      columnAddSnapshot
    });
  }

  /**
   * Fetch table data (SELECT).
   */
  async fetchTableData(table: string, options: TableQueryOptions): Promise<WebviewQueryResultSet> {
    const dbOps = this.ensureDatabaseInitialized();

    if ('fetchTableData' in dbOps) {
      const boundedOptions = normalizeTablePageOptions(options);
      const configuredCellLimit = getMaxInlineCellBytes();
      const requestedCellLimit = Number.isSafeInteger(boundedOptions.maxInlineCellBytes)
        && (boundedOptions.maxInlineCellBytes ?? 0) > 0
        ? boundedOptions.maxInlineCellBytes!
        : configuredCellLimit;
      const requestedPageLimit = Number.isSafeInteger(boundedOptions.maxPageResponseBytes)
        && (boundedOptions.maxPageResponseBytes ?? 0) > 0
        ? boundedOptions.maxPageResponseBytes!
        : DEFAULT_MAX_PAGE_RESPONSE_BYTES;
      return toWebviewQueryResultSet(await dbOps.fetchTableData(table, {
        ...boundedOptions,
        maxInlineCellBytes: Math.min(configuredCellLimit, requestedCellLimit),
        maxPageResponseBytes: Math.min(DEFAULT_MAX_PAGE_RESPONSE_BYTES, requestedPageLimit)
      }));
    } else {
      throw new Error("Backend does not support fetchTableData");
    }
  }

  /**
   * Fetch table count (SELECT COUNT(*)).
   */
  async fetchTableCount(table: string, options: TableCountOptions): Promise<TableCountResult> {
    const dbOps = this.ensureDatabaseInitialized();

    if ('fetchTableCount' in dbOps) {
      return await dbOps.fetchTableCount(table, options);
    } else {
      throw new Error("Backend does not support fetchTableCount");
    }
  }

  /**
   * Fetch schema (tables, views, indexes).
   */
  async fetchSchema(): Promise<SchemaSnapshot> {
    const dbOps = this.ensureDatabaseInitialized();

    if ('fetchSchema' in dbOps) {
      return await dbOps.fetchSchema();
    } else {
      throw new Error("Backend does not support fetchSchema");
    }
  }

  /**
   * Get table columns metadata.
   */
  async getTableInfo(table: string): Promise<ColumnMetadata[]> {
    const dbOps = this.ensureDatabaseInitialized();

    if ('getTableInfo' in dbOps) {
      return await dbOps.getTableInfo(table);
    } else {
      throw new Error("Backend does not support getTableInfo");
    }
  }

  /**
   * Get database PRAGMA settings.
   */
  async getPragmas(): Promise<Record<string, CellValue>> {
    const dbOps = this.ensureDatabaseInitialized();

    if ('getPragmas' in dbOps) {
      return await dbOps.getPragmas();
    } else {
      throw new Error("Backend does not support getPragmas");
    }
  }

  /**
   * Set database PRAGMA value.
   */
  async setPragma(pragma: string, value: CellValue): Promise<void> {
    const dbOps = this.ensureDatabaseInitialized();

    if (this.isReadOnly) {
      throw new Error("Document is read-only");
    }

    if (!('setPragma' in dbOps)) {
      throw new Error("Backend does not support setPragma");
    }
    // Native SQLite persists these PRAGMAs directly to the opened file. Both
    // memory-backed and paged WASM engines instead need an explicit dirty entry
    // so VS Code knows that Save must serialize the changed database image.
    const trackPersistentWasmChange = WASM_PERSISTENT_PRAGMAS.has(pragma)
      && await dbOps.engineKind === 'wasm';
    if (!trackPersistentWasmChange) {
      await dbOps.setPragma(pragma, value);
      if (pragma === 'foreign_keys' && await dbOps.engineKind === 'wasm') {
        // Edits from here on are marked with it for a hot-exit replay.
        this.document.noteForeignKeys(Number((await dbOps.getPragmas()).foreign_keys) === 1);
      }
      return;
    }
    if (!('getPragmas' in dbOps)) {
      throw new Error('Backend cannot verify a persistent PRAGMA change');
    }

    const priorValue = (await dbOps.getPragmas())[pragma];
    if (priorValue === undefined) {
      throw new Error(`Backend did not report PRAGMA ${pragma} before changing it`);
    }
    await dbOps.setPragma(pragma, value);

    let effectiveValue: CellValue = value;
    try {
      const reportedValue = (await dbOps.getPragmas())[pragma];
      if (reportedValue === undefined) {
        throw new Error(`Backend did not report PRAGMA ${pragma} after changing it`);
      }
      effectiveValue = reportedValue;
    } catch (error) {
      // The mutation already succeeded. Preserve a replayable dirty entry even
      // when the verification read fails, then propagate the diagnostic.
      this.document.recordExternalModification({
        label: `Change PRAGMA ${pragma}`,
        description: `Set PRAGMA ${pragma}`,
        modificationType: 'pragma_update',
        targetPragma: pragma,
        priorValue,
        newValue: value,
        undoPolicy: 'barrier',
        undoBarrierKind: 'persistent_pragma'
      });
      throw new Error(
        `PRAGMA ${pragma} changed, but its effective value could not be verified`,
        { cause: error }
      );
    }

    if (sameEffectivePragmaValue(priorValue, effectiveValue)) return;
    this.document.recordExternalModification({
      label: `Change PRAGMA ${pragma}`,
      description: `Set PRAGMA ${pragma}`,
      modificationType: 'pragma_update',
      targetPragma: pragma,
      priorValue,
      newValue: effectiveValue,
      undoPolicy: 'barrier',
      undoBarrierKind: 'persistent_pragma'
    });
  }

  // History replay (undo/redo/commit/rollback) is driven by DatabaseDocument on the
  // extension side, never by the webview. These methods remain host lifecycle helpers
  // and are deliberately absent from the webview RPC capability allowlist.

  /**
   * Trigger VS Code Undo command.
   */
  async triggerUndo() {
    await vsc.commands.executeCommand('undo');
  }

  /**
   * Trigger VS Code Redo command.
   */
  async triggerRedo() {
    await vsc.commands.executeCommand('redo');
  }

  /**
   * Check if the document is read-only.
   *
   * Read-only when EITHER the editor provider is the read-only variant OR the
   * specific connection opened read-only. The latter matters in VS Code for Web:
   * a database with an active WAL opens read-only at the connection level even
   * though the read-write DatabaseEditorProvider is registered, so the edit gate
   * must honor the connection state too — otherwise the webview would allow edits
   * that save()/revert() then reject, stranding the user with unsavable changes.
   */
  get isReadOnly() {
    return this.viewerProvider.isReadOnly || this.document.isReadOnlyMode;
  }

  /**
   * Refresh the database from disk.
   *
   * @returns Refreshed connection capabilities for immediate webview gating
   */
  async refreshFile() {
    const { document } = this;
    if (document.uri.scheme !== 'untitled') {
      await document.reloadFromDisk();
      return {
        connected: true,
        filename: document.fileParts.filename,
        readOnly: this.isReadOnly,
        ...(Number.isSafeInteger(document.connectionGeneration)
          ? { connectionGeneration: document.connectionGeneration }
          : {})
      };
    }
    throw new Error(vsc.l10n.t('Reload is unavailable for untitled databases'));
  }


  /**
   * Save sidebar state to global storage.
   *
   * @param side - Which sidebar ('left' or 'right')
   * @param position - Sidebar width in pixels
   */
  async saveSidebarState(side: 'left' | 'right', position: number) {
    // The width is stored for every database's viewer.
    if (!Number.isFinite(position)) throw new TypeError('Sidebar width must be a finite number');
    const key = side === 'left' ? SidebarLeft : SidebarRight;
    await this.context.globalState.update(key, position);
  }

  /**
   * Get the output channel for SQL logging.
   *
   * @returns Output channel or null
   */
  acquireOutputChannel() {
    return this.viewerProvider.outputChannel;
  }

  /**
   * Show an information toast message.
   */
  async showInformationToast<T extends string | DialogButton>(message: string, options?: DialogConfig, ...items: T[]): Promise<T | undefined> {
    return showToast('information', message, options, items);
  }

  /**
   * Show a warning toast message.
   */
  async showWarningToast<T extends string | DialogButton>(message: string, options?: DialogConfig, ...items: T[]): Promise<T | undefined> {
    return showToast('warning', message, options, items);
  }

  /**
   * Show an error toast message.
   */
  async showErrorToast<T extends string | DialogButton>(message: string, options?: DialogConfig, ...items: T[]): Promise<T | undefined> {
    return showToast('error', message, options, items);
  }

  /**
   * Open a cell editor for viewing/editing cell content.
   *
   * @param params - Database and table parameters
   * @param rowId - Row identifier
   * @param colName - Column name
   * @param colTypes - Column type information
   * @param options - Additional options
   */
  async openCellEditor(params: DbParams, rowId: RecordId, colName?: string, colTypes: ColumnTypeInfo = {}, {
    value, type, webviewId, rowCount, download = false, view = 'content'
  }: {
    value?: CellValue,
    type?: CellContentType,
    webviewId?: string,
    rowCount?: number,
    download?: boolean,
    view?: 'content' | 'hex' | 'snapshot',
  } = {}) {
    assertMutableRecordId(rowId);
    if (typeof download !== 'boolean') throw new Error('Invalid full-content download option');
    if (view !== 'content' && view !== 'hex' && view !== 'snapshot') throw new Error('Invalid full-content view');
    const openHex = view === 'hex' && !download;
    const openSnapshot = view === 'snapshot' && !download;
    const { document } = this;
    if (document.uri.scheme !== 'untitled') {
      let cellParts: string[];
      let explicitColumn: string | undefined;

      if (rowId === '__create__.sql') {
        cellParts = [params.table, params.name || '-', '__create__.sql'];
      } else {
        if (colName === undefined) {
          throw new Error('A column name is required to open a cell editor');
        }
        explicitColumn = colName;
        // Determine file extension based on content type
        const extname = await determineCellExtension(value, type);
        const materializer = this.cellMaterializer;
        if (download && !materializer) throw new Error('Full-content downloads require the desktop extension');
        if (openHex && !materializer) throw new Error('Full Hex documents require the desktop extension');
        if (openSnapshot && !materializer) throw new Error('Cell snapshot documents require the desktop extension');
        if (materializer) {
          const target = { table: params.table, rowId, column: colName };
          const metadata = await this.ensureDatabaseInitialized().getCellMetadata(target);
          if (metadata.byteLength > getMaxInlineCellBytes() || download || openHex || openSnapshot) {
            const destination = download ? await vsc.window.showSaveDialog({
              defaultUri: vsc.Uri.joinPath(document.uri, '..', `cell${extname}`),
              saveLabel: 'Save Cell'
            }) : undefined;
            if (download && !destination) return { success: false, cancelled: true, message: 'Save cancelled' };
            let materialized;
            this.activeCellMaterializationController?.abort();
            const materializationController = new AbortController();
            this.activeCellMaterializationController = materializationController;
            const documentDisposeSubscription = document.onDidDispose(
              () => materializationController.abort()
            );
            try {
              materialized = await materializer.materialize(
                this.ensureDatabaseInitialized(),
                target,
                {
                  signal: materializationController.signal,
                  fileExtension: extname.slice(1),
                  owner: document,
                  format: openHex ? 'hex' : 'raw'
                }
              );
            } catch (error) {
              const details = error instanceof Error ? error.message : String(error);
              throw new Error(
                `The oversized cell could not be opened from a temporary file: ${details}. ` +
                'Export the cell instead to choose an explicit destination.',
                { cause: error }
              );
            } finally {
              documentDisposeSubscription.dispose();
              if (this.activeCellMaterializationController === materializationController) {
                this.activeCellMaterializationController = undefined;
              }
            }

            if (destination) {
              try {
                // Copy the verified complete snapshot through the host. Sending
                // its bytes through the webview would defeat the preview bounds.
                await writeCellFile(destination, materialized.uri);
                return { success: true, mode: 'download' as const };
              } catch (error) {
                if (error instanceof vsc.CancellationError) return { success: false, cancelled: true, message: 'Save cancelled' };
                throw error;
              } finally {
                materializer.release(materialized.uri);
              }
            }

            try {
              if (openHex) {
                await vsc.commands.executeCommand('vscode.openWith', materialized.uri, 'default', vsc.ViewColumn.Two);
              } else if (!openSnapshot && type?.type === 'video'
                && (type.mime === 'video/mp4' || type.mime === 'video/webm')
                && extname === `.${OVERSIZED_MEDIA_TYPES[type.mime].extension}`
                && materialized.metadata.storageClass === 'blob'
                && materialized.contentEncoding === 'raw-database-bytes'
                && materialized.sourcePrefix instanceof Uint8Array
                && mediaSignatureMatches(type.mime, materialized.sourcePrefix)) {
                // Keep supported videos out of the raw pager. Trust only the
                // same-snapshot signature, and never fall back to a text editor.
                await vsc.commands.executeCommand('vscode.openWith', materialized.uri, 'vscode.videoPreview', vsc.ViewColumn.Two);
              } else {
                const snapshot = materialized;
                openCellContentViewer(snapshot, {
                  title: `${colName} — cell content`,
                  owner: document,
                  release: () => materializer.release(snapshot.uri),
                  download: async () => {
                    const targetUri = await vsc.window.showSaveDialog({
                      defaultUri: vsc.Uri.joinPath(document.uri, '..', `cell${extname}`), saveLabel: 'Save Cell'
                    });
                    if (!targetUri) return false;
                    try { await writeCellFile(targetUri, snapshot.uri); return true; }
                    catch (error) { if (error instanceof vsc.CancellationError) return false; throw error; }
                  }
                });
                return { success: true, mode: 'paged-read-only' as const };
              }
              await vsc.commands.executeCommand(
                'workbench.action.files.setActiveEditorReadonlyInSession'
              );
            } catch (error) {
              materializer.release(materialized.uri);
              throw error;
            }
            return { success: true, mode: 'temporary-read-only' as const };
          }
        }
        const cellFilename = (colName || 'cell') + extname;

        // Use simple path structure
        cellParts = [params.table, params.name || '-', String(rowId), cellFilename];
      }

      // Ensure documentKey is safe for URI path
      const docKey = await document.documentKey;

      // Construct URI path explicitly: /docKey/table/rowId/filename
      const uriPath = [docKey, ...cellParts].map(p => encodeURIComponent(p)).join('/');
      const query = [
        ...(webviewId === undefined ? [] : [`webview-id=${encodeURIComponent(webviewId)}`]),
        ...(explicitColumn === undefined
          ? []
          : [`column=${encodeURIComponent(explicitColumn)}`])
      ].join('&');

      const cellUri = vsc.Uri.from({
          scheme: UriScheme,
          path: '/' + uriPath,
          query
      });

      await vsc.commands.executeCommand('vscode.open', cellUri, vsc.ViewColumn.Two);
      return { success: true, mode: 'virtual-document' as const };
    }
    return {
      success: false,
      message: vsc.l10n.t('The external cell editor is unavailable for untitled databases')
    };
  }

  /**
   * Materialize an oversized media cell and expose only its webview-local URI.
   * The complete value never enters the RPC response or a structured clone.
   */
  async prepareCellMediaPreview(
    params: DbParams,
    rowId: RecordId,
    colName: string,
    options: CellMediaPreviewOptions
  ): Promise<
    | {
      success: true;
      previewId: string;
      uri: string;
      mime: string;
      byteLength: number;
    }
    | { success: false; message: string }
  > {
    assertMutableRecordId(rowId);
    if (!params || typeof params.table !== 'string' || params.table.length === 0) {
      throw new TypeError('Oversized media preview requires a table name');
    }
    if (typeof colName !== 'string' || colName.length === 0) {
      throw new TypeError('Oversized media preview requires a column name');
    }
    if (!options || typeof options.webviewId !== 'string' || options.webviewId.length === 0) {
      throw new TypeError('Oversized media preview requires a webview ID');
    }
    if (
      typeof options.requestId !== 'string'
      || options.requestId.length === 0
      || options.requestId.length > 128
    ) {
      throw new TypeError('Oversized media preview requires a bounded request ID');
    }
    if (
      options.sourceByteLength !== undefined
      && (!Number.isSafeInteger(options.sourceByteLength) || options.sourceByteLength < 0)
    ) {
      throw new TypeError('Oversized media preview source byte length is invalid');
    }

    const media = resolveOversizedMediaType(options.type);
    const materializer = this.cellMaterializer;
    if (!materializer) {
      return {
        success: false,
        message: 'Oversized media previews are available only in VS Code Desktop'
      };
    }

    const panel = this.webviews.getByWebviewId(options.webviewId);
    if (!panel || ![...this.webviews.get(this.document.uri)].includes(panel)) {
      throw new Error('Oversized media preview webview does not belong to this database document');
    }

    const target = { table: params.table, rowId, column: colName };
    const operations = this.ensureDatabaseInitialized();
    this.activeCellMediaRequests.get(options.webviewId)?.controller.abort();
    const controller = new AbortController();
    const request: ActiveCellMediaRequest = {
      requestId: options.requestId,
      controller,
      panel
    };
    this.activeCellMediaRequests.set(options.webviewId, request);
    const panelDisposeSubscription = panel.onDidDispose(() => controller.abort());
    const assertRequestCurrent = () => {
      if (
        controller.signal.aborted
        || this.activeCellMediaRequests.get(options.webviewId) !== request
        || this.webviews.getByWebviewId(options.webviewId) !== panel
      ) {
        const error = new Error('Oversized media preview was cancelled by a newer request or closed webview');
        error.name = 'AbortError';
        throw error;
      }
    };

    let materialized: Awaited<ReturnType<CellMaterializationService['materialize']>> | undefined;
    let installed = false;
    try {
      const metadata = await operations.getCellMetadata(target);
      assertRequestCurrent();
      if (metadata.storageClass !== 'blob') {
        throw new Error('Oversized media preview requires a BLOB cell');
      }
      if (
        options.sourceByteLength !== undefined
        && options.sourceByteLength !== metadata.byteLength
      ) {
        throw new Error(
          `Oversized media cell changed size from ${options.sourceByteLength} to ` +
          `${metadata.byteLength} bytes; reopen the inspector`
        );
      }
      if (metadata.byteLength <= getMaxInlineCellBytes()) {
        return {
          success: false,
          message: 'This media cell is within the inline transport budget and does not need a temp URI'
        };
      }

      materialized = await materializer.materialize(operations, target, {
        signal: controller.signal,
        fileExtension: media.extension,
        owner: panel,
        mediaPreview: true
      });
      assertRequestCurrent();
      if (materialized.metadata.storageClass !== 'blob') {
        throw new Error(
          `Oversized media cell changed from BLOB to ` +
          `${materialized.metadata.storageClass.toUpperCase()} during materialization`
        );
      }
      if (
        materialized.metadata.byteLength !== metadata.byteLength
        || materialized.byteLength !== metadata.byteLength
      ) {
        throw new Error(
          `Oversized media cell changed size during materialization; reopen the inspector`
        );
      }
      if (!(materialized.sourcePrefix instanceof Uint8Array)) {
        throw new Error('Oversized media materialization did not return an authoritative prefix');
      }
      if (!mediaSignatureMatches(options.type.mime!, materialized.sourcePrefix)) {
        throw new Error(
          `Materialized cell signature does not match ${options.type.mime}; reopen the inspector`
        );
      }

      const previewId = crypto.randomUUID();
      const resourceUri = panel.webview.asWebviewUri(materialized.uri).toString();
      assertRequestCurrent();

      const previous = this.activeCellMediaPreviews.get(options.webviewId);
      if (previous) materializer.release(previous.uri);
      this.activeCellMediaPreviews.set(options.webviewId, {
        requestId: options.requestId,
        previewId,
        uri: materialized.uri,
        panel
      });
      installed = true;
      this.trackMediaPanel(panel);

      return {
        success: true,
        previewId,
        uri: resourceUri,
        mime: options.type.mime!,
        byteLength: materialized.byteLength
      };
    } catch (error) {
      if (materialized && !installed) {
        try {
          materializer.release(materialized.uri);
        } catch (releaseError) {
          throw new AggregateError(
            [error, releaseError],
            'Oversized media preview failed and temporary-file cleanup also failed'
          );
        }
      }
      throw error;
    } finally {
      panelDisposeSubscription.dispose();
      if (this.activeCellMediaRequests.get(options.webviewId) === request) {
        this.activeCellMediaRequests.delete(options.webviewId);
      }
    }
  }

  /** Cancel only the media request/lease carrying this opaque UI operation ID. */
  async cancelCellMediaPreview(webviewId: string, requestId: string): Promise<void> {
    const request = this.activeCellMediaRequests.get(webviewId);
    if (request?.requestId === requestId) {
      this.activeCellMediaRequests.delete(webviewId);
      request.controller.abort();
    }
    const active = this.activeCellMediaPreviews.get(webviewId);
    if (active?.requestId === requestId) {
      await this.releaseCellMediaPreview(webviewId, active.previewId);
    }
  }

  /** Release a URI lease. Stale cleanup calls are intentionally idempotent. */
  async releaseCellMediaPreview(webviewId: string, previewId: string): Promise<void> {
    const active = this.activeCellMediaPreviews.get(webviewId);
    if (!active || active.previewId !== previewId) return;

    this.activeCellMediaPreviews.delete(webviewId);
    this.cellMaterializer?.release(active.uri);
  }

  private trackMediaPanel(panel: vsc.WebviewPanel): void {
    if (this.mediaPanelSubscriptions.has(panel)) return;
    const subscription = panel.onDidDispose(() => {
      for (const [webviewId, active] of this.activeCellMediaPreviews) {
        if (active.panel === panel) this.activeCellMediaPreviews.delete(webviewId);
      }
      this.mediaPanelSubscriptions.delete(panel);
      // Stage B owns panel-disposal file removal. This listener only drops the
      // RPC lease so a later stale release cannot affect another preview.
    });
    this.mediaPanelSubscriptions.set(panel, subscription);
  }

  /** Open a view's SELECT body in the writable virtual filesystem as SQL. */
  async openViewEditor(view: string, webviewId?: string) {
    if (this.isReadOnly) {
      throw new Error('Document is read-only');
    }

    const { document } = this;
    if (document.uri.scheme === 'untitled') {
      throw new Error(vsc.l10n.t(
        'The external view editor is unavailable for untitled databases'
      ));
    }

    const docKey = await document.documentKey;
    const uriPath = [docKey, view, '-', '__view__.sql', 'definition.sql']
      .map(part => encodeURIComponent(part))
      .join('/');
    const viewUri = vsc.Uri.from({
      scheme: UriScheme,
      path: `/${uriPath}`,
      query: webviewId ? `webview-id=${encodeURIComponent(webviewId)}` : ''
    });

    await vsc.commands.executeCommand('vscode.open', viewUri, vsc.ViewColumn.Two);
  }

  /**
   * Open the AI chat panel.
   */
  async openChat() {
    if (IsCursorIDE) {
      await vsc.commands.executeCommand('workbench.action.focusAuxiliaryBar');
    } else {
      await vsc.commands.executeCommand('workbench.action.chat.open', {
        query: `@db Hello!`,
        mode: "ask",
      });
    }
  }

  /**
   * Show confirmation dialog for large changes.
   *
   * @returns True if the user confirms
   */
  async confirmLargeChanges(itemCount: number, unit: 'rows' | 'cells'): Promise<boolean> {
    if (!Number.isSafeInteger(itemCount) || itemCount <= 0) throw new Error('Large change count must be a positive safe integer');
    if (unit !== 'rows' && unit !== 'cells') throw new Error('Large change unit must be rows or cells');
    const answer = await vsc.window.showWarningMessage(vsc.l10n.t('Large Change Warning'), {
      detail: plainNotificationText(`This operation changes ${itemCount.toLocaleString()} ${unit}. Do you want to continue?`),
      modal: true,
    }, { title: vsc.l10n.t('Continue'), value: true }, { title: vsc.l10n.t('Cancel'), value: false, isCloseAffordance: true });
    return answer?.value ?? false;
  }

  /**
   * Show confirmation dialog for large selection.
   *
   * The webview RPC protocol can carry data, not callbacks. Returning one
   * boolean keeps the decision serializable and leaves all UI mutation in the
   * webview that requested it.
   *
   * @returns True if the user wants to continue with selection.
   */
  async confirmLargeSelection(
    itemCount: number,
    unit: 'rows' | 'cells'
  ): Promise<boolean> {
    if (!Number.isSafeInteger(itemCount) || itemCount <= 0) {
      throw new Error('Large selection count must be a positive safe integer');
    }
    if (unit !== 'rows' && unit !== 'cells') {
      throw new Error('Large selection unit must be rows or cells');
    }

    const answer = await vsc.window.showWarningMessage(vsc.l10n.t('Large Selection Warning'), {
      detail: plainNotificationText(vsc.l10n.t(
        'Selecting {0} {1} may slow or freeze the editor. Cancel and use Export for large data operations. Continue?',
        itemCount.toLocaleString(),
        unit
      )),
      modal: true,
    }, { title: vsc.l10n.t('Continue'), value: true }, {
      title: vsc.l10n.t('Cancel'),
      value: false,
      isCloseAffordance: true
    });
    return answer?.value === true;
  }

  /**
   * Get extension settings.
   */
  async getExtensionSettings() {
    // Read fileOperations setting from VS Code configuration
    const config = vsc.workspace.getConfiguration(ConfigurationSection);
    const fileOperations = config.get<string>('fileOperations', 'native');
    const nativeWritesImmediately = await this.ensureDatabaseInitialized().engineKind === 'native';
    
    return {
      autoCommit: this.document.autoCommitEnabled,
      nativeWritesImmediately,
      cellEditBehavior: this.document.cellEditBehavior,
      fileOperations: fileOperations
    };
  }

  /**
   * Update extension setting.
   */
  async updateExtensionSetting(key: string, value: boolean | string) {
    if (key === 'autoCommit') {
      if (typeof value !== 'boolean') {
        throw new TypeError('autoCommit must be a boolean');
      }
      // The live document must not diverge from the persisted setting when a
      // configuration provider rejects the write (read-only profile, policy,
      // remote failure). Commit in-memory behavior only after persistence.
      await vsc.workspace.getConfiguration(ConfigurationSection).update(
        'instantCommit',
        value ? 'always' : 'never',
        vsc.ConfigurationTarget.Global
      );
      this.document.autoCommitEnabled = value;
    } else if (key === 'doubleClickBehavior') {
        if (value !== 'inline' && value !== 'modal' && value !== 'vscode') {
          throw new TypeError('doubleClickBehavior must be inline, modal or vscode');
        }
        // Update persistent configuration
        await vsc.workspace.getConfiguration(ConfigurationSection).update('doubleClickBehavior', value, vsc.ConfigurationTarget.Global);
    }
  }

  /**
   * Export a table to a file.
   *
   * @param dbParams - Database and table parameters
   * @param columns - Column names to export
   * @param dbOptions - Database options
   * @param tableStore - Table store data
   * @param exportOptions - Export format options
   * @param extras - Additional options
   */
  async exportTable(dbParams: DbParams, columns: string[], dbOptions?: unknown, tableStore?: unknown, exportOptions?: ExportOptions, extras?: unknown) {
    // Inject the URI of the current document so the command knows which database to use
    const enrichedParams = {
      ...dbParams,
      uri: this.document.uri.toString()
    };
    return await vsc.commands.executeCommand(
      `${ExtensionId}.exportTable`,
      enrichedParams,
      columns,
      dbOptions,
      tableStore,
      exportOptions,
      extras
    );
  }

  /**
   * Read a file from the workspace.
   *
   * @param uriString - URI of the file to read
   * @returns File contents as Uint8Array
   */
  async readWorkspaceFileUri(uriString: string): Promise<Uint8Array> {
    const uri = vsc.Uri.parse(uriString);

    // SECURITY: Block dangerous URI schemes that could execute code or fetch remote
    // resources. Our own virtual scheme is blocked too: it resolves through the global
    // DocumentRegistry, so it would let this webview read cells out of a different
    // open database.
    const blockedSchemes = ['http', 'https', 'command', 'javascript', 'data', 'vbscript', 'vscode-command', UriScheme];
    if (blockedSchemes.includes(uri.scheme)) {
      throw new Error(`Access denied: Cannot read from scheme "${uri.scheme}"`);
    }

    // SECURITY: Whitelist approach for every scheme — workspace.fs applies per-provider
    // ACLs, not a workspace boundary, so non-file schemes (vscode-userdata:,
    // vscode-vfs:, ...) must not bypass containment. Only allow access to files in:
    // 1. Explicit workspace folders
    // 2. The same directory as the open database (or subdirectories)
    // Both branches run the same normalized containment check
    // (isUriContainedInDirectory); membership lookups alone never authorize a read.

    // 1. Check if file is within workspace folders. getWorkspaceFolder matches
    // scheme/authority/path, so vscode-remote and vscode-vfs workspace folders resolve
    // here — this is what keeps explorer drag-and-drop working in remote workspaces.
    // It is only a lookup, though: it prefix-matches literal path segments without
    // collapsing dot segments ('..' is just another segment to it), so
    // '<folder>/../../etc/passwd' still returns the folder. Containment must be
    // re-verified on normalized paths before the read.
    const workspaceFolder = vsc.workspace.getWorkspaceFolder(uri);
    const isInWorkspace = Boolean(
      workspaceFolder
      && isUriContainedInDirectory(uri, workspaceFolder.uri, 'directory')
    );

    // 2. Check if file is in the same directory tree as the open document.
    // This allows drag-and-drop from the same directory tree in single-file mode.
    if (!isInWorkspace && !isUriContainedInDirectory(uri, this.document.uri, 'parent-of-file')) {
      throw new Error(`Access denied: File "${uri.toString()}" is not in the current workspace or document directory.`);
    }

    const stat = await vsc.workspace.fs.stat(uri);
    if (!Number.isSafeInteger(stat.size) || stat.size < 0) {
      throw new Error(`Cannot verify file size for "${uri.toString()}"`);
    }
    if (stat.size > DEFAULT_MAX_CELL_EDIT_BYTES) {
      throw new Error(
        `File too large (${stat.size} bytes). Maximum is 16 MB ` +
        `(${DEFAULT_MAX_CELL_EDIT_BYTES} bytes).`
      );
    }
    checkBeforeReading(uri, stat, 'read into a cell');

    const bytes = await vsc.workspace.fs.readFile(uri);
    // The provider may change the resource between stat and read. Retain an
    // authoritative post-read check so that race cannot cross the RPC bound.
    if (bytes.byteLength > DEFAULT_MAX_CELL_EDIT_BYTES) {
      throw new Error(
        `File too large (${bytes.byteLength} bytes). Maximum is 16 MB ` +
        `(${DEFAULT_MAX_CELL_EDIT_BYTES} bytes).`
      );
    }
    return bytes;
  }

  /**
   * Save a file to the workspace via dialog.
   */
  async saveFile(
    filename: string,
    data: Uint8ArrayLike
  ): Promise<{ success: true } | { success: false; cancelled: true }> {
    // Use the database file's directory as the default location
    const safeFilename = pathLeaf(filename);
    const defaultUri = vsc.Uri.joinPath(uriDirectory(this.document.uri), safeFilename);
    
    const uri = await vsc.window.showSaveDialog({
        defaultUri,
        saveLabel: 'Save Blob'
    });

    if (!uri) return { success: false, cancelled: true };

    // Convert data to Uint8Array if needed
    let buffer: Uint8Array;
    if (data instanceof Uint8Array) {
        buffer = data;
    } else {
        buffer = new Uint8Array(data.buffer || (data as unknown as ArrayBufferLike), data.byteOffset, data.byteLength);
    }
    try { await writeCellFile(uri, buffer); }
    catch (error) { if (error instanceof vsc.CancellationError) return { success: false, cancelled: true }; throw error; }
    return { success: true };
  }

  /**
   * Select a file from the workspace via dialog.
   */
  async selectFile(): Promise<{ name: string, data: Uint8Array } | undefined> {
    const uris = await vsc.window.showOpenDialog({
        canSelectFiles: true,
        canSelectFolders: false,
        canSelectMany: false,
        openLabel: 'Select File to Upload'
    });

    if (uris && uris.length > 0) {
        const uri = uris[0];
        const stat = await vsc.workspace.fs.stat(uri);
        if (!Number.isSafeInteger(stat.size) || stat.size < 0) {
            throw new Error('Unable to determine the selected file size safely.');
        }
        if (stat.size > DEFAULT_MAX_CELL_EDIT_BYTES) {
            throw new CellEditPolicyError('blob', stat.size, DEFAULT_MAX_CELL_EDIT_BYTES);
        }
        checkBeforeReading(uri, stat, 'read into a cell');
        const data = await vsc.workspace.fs.readFile(uri);
        assertCellValueWithinEditLimit(data, DEFAULT_MAX_CELL_EDIT_BYTES);
        return {
            name: pathLeaf(uri.path),
            data: data
        };
    }
    return undefined;
  }
}

/**
 * Map DialogConfig/DialogButton to VS Code MessageOptions/MessageItem and show the message.
 *
 * DialogConfig.detailText → MessageOptions.detail
 * DialogButton.caption    → MessageItem.title
 * DialogButton.isCloseAction → MessageItem.isCloseAffordance
 *
 * The message and detail are shown without links like every other notification
 * text.
 */
async function showToast<T extends string | DialogButton>(
  severity: 'information' | 'warning' | 'error',
  message: string,
  options: DialogConfig | undefined,
  items: T[]
): Promise<T | undefined> {
  // Map DialogButton items → MessageItem, pass strings through. The show
  // functions' overloads take either strings or MessageItems; VS Code accepts
  // a mix of both.
  const msgItems = items.map(item =>
    typeof item === 'string'
      ? item
      : { title: (item as DialogButton).caption, isCloseAffordance: (item as DialogButton).isCloseAction }
  ) as vsc.MessageItem[];

  let result: string | vsc.MessageItem | undefined;
  switch (severity) {
    case 'information':
      result = await vsc.window.showInformationMessage(plainNotificationText(message), {
        modal: options?.modal,
        detail: options?.detailText == null ? undefined : plainNotificationText(options.detailText)
      }, ...msgItems);
      break;
    case 'warning':
      result = await vsc.window.showWarningMessage(plainNotificationText(message), {
        modal: options?.modal,
        detail: options?.detailText == null ? undefined : plainNotificationText(options.detailText)
      }, ...msgItems);
      break;
    case 'error':
      result = await vsc.window.showErrorMessage(plainNotificationText(message), {
        modal: options?.modal,
        detail: options?.detailText == null ? undefined : plainNotificationText(options.detailText)
      }, ...msgItems);
      break;
  }

  // Map MessageItem result back to the original DialogButton
  if (result && typeof result === 'object' && 'title' in result) {
    return items.find(
      item => typeof item !== 'string' && (item as DialogButton).caption === result.title
    );
  }
  return result as T | undefined;
}

/**
 * Determine the file extension for a cell based on its content type.
 *
 * @param colTypes - Column type information
 * @param value - Cell value
 * @param type - File type result
 * @returns File extension including the dot
 */
async function determineCellExtension(value?: CellValue, type?: CellContentType): Promise<string> {
  const suppliedExtension = type?.ext?.replace(/^\./, '');
  if (suppliedExtension && /^[a-z0-9]{1,12}$/i.test(suppliedExtension)) {
    return '.' + suppliedExtension.toLowerCase();
  }

  // Default to .txt for text, .bin for binary
  const contentCategory = type?.type?.toLowerCase();
  if (
    value instanceof Uint8Array
    || (value && typeof value === 'object' && 'buffer' in value)
    || contentCategory === 'blob'
    || contentCategory === 'binary'
  ) {
    return '.bin';
  }
  return '.txt';
}

function resolveOversizedMediaType(type: CellContentType | undefined): {
  type: 'image' | 'audio' | 'video' | 'pdf';
  extension: string;
} {
  const media = type?.mime ? OVERSIZED_MEDIA_TYPES[type.mime] : undefined;
  if (!media || type?.type !== media.type) {
    throw new Error(
      `Unsupported oversized media type: ${type?.mime ?? 'unknown'} (${type?.type ?? 'unknown'})`
    );
  }
  return media;
}
