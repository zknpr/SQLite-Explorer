import type {
  CellMetadata,
  CellReadSession,
  CellStorageClass,
  CellTextEncoding,
  CellValue,
  DatabaseOperations,
  ExportOptions,
  PrimaryKeyColumn,
  RecordId,
  TableIdentity
} from './core/types';
import { crypto as webCrypto } from './platform/cryptoShim';
import {
  escapeIdentifier,
  escapeMainIdentifier,
  escapeSqlNulText,
  SQL_NUL_CHAIN_MAX_NULS,
  SQL_NUL_TEXT_PREFIX,
  SQL_NUL_TEXT_SUFFIX,
  validateRowId
} from './core/sql-utils';
import { normalizeCellTextEncoding } from './core/cell-read';
import {
  createCsvTextInspection,
  encodeCsvExportCell,
  encodeCsvExportText,
  encodeCsvFirstField,
  encodeCsvFirstRecord,
  encodeJsonExportCell,
  encodeSqlExportCell,
  getUnrepresentableTextExportEnvelope,
  guardCsvInnerLines,
  guardExcelFieldText,
  inspectCsvTextChunk,
  quotedCsvField,
  quotesExcelTextField,
  scanCsvSeparatorLine,
  type CsvTextInspection
} from './core/export-encoding';
import {
  buildRecordIdentityPredicate,
  buildRecordIdentityPredicateChunks,
  buildRecordIdentitiesPredicate,
  buildStorageClassGuards,
  isPrimaryKeyRecordId,
  isReadOnlyPrimaryKeyRecordId,
  primaryKeyColumnSql
} from './core/row-identity';
import { runReadSnapshot } from './core/operation-serializer';
import { utf8ByteLength } from './core/cell-containment';
import { foldSqliteIdentifier, ROWID_TABLE_AUTHORITY_SQL } from './core/integer-utils';

/**
 * Source window selected so even the worst JSON control-character expansion
 * stays below a 1 MiB write. It also deliberately is not divisible by three,
 * exercising the Base64 carry instead of relying on a lucky chunk size.
 */
export const EXPORT_CELL_CHUNK_BYTES = 128 * 1024;

const EXPORT_ROW_BATCH_SIZE = 128;
const EXPORT_INLINE_TEXT_BYTES = 64 * 1024;
const UNSTABLE_CELL_INLINE_BYTES = 1024 * 1024;
const SQLITE_MAX_RESULT_COLUMNS = 2000;
const EXPORT_PACKED_INLINE_BATCH_BYTES = 16 * 1024 * 1024;
// Covers the packed type/length prefix, scalar payloads, row identity, and
// array/string framing which accompany each worst-case hex-encoded cell.
const EXPORT_PACKED_CELL_OVERHEAD_BYTES = 64;
// Formatted cells that need no read session collect into one write of about
// this many UTF-16 units instead of one awaited write per cell and separator.
const EXPORT_TEXT_BATCH_UNITS = 64 * 1024;
// A spool row's packed size, stored beside its cells so a batch of rows can be
// chosen by bytes before any of them is read.
const EXPORT_SPOOL_ROW_BYTES_COLUMN = '__export_row_bytes';

export interface AsyncExportSink {
  /** Resolves only after the sink has accepted this emission. */
  write(chunk: string): Promise<void>;
  /** Told after each row how many there have been. */
  rows?(count: number): void;
}

export interface ExportCancellation {
  readonly isCancellationRequested: boolean;
  readonly onCancellationRequested?: (
    listener: () => void
  ) => { dispose(): void };
}

interface ExportCell {
  table: string;
  column: string;
  rowId?: RecordId;
  snapshotPosition?: {
    orderByColumns: readonly PrimaryKeyColumn[];
    rowOffset: number;
    textEncoding: CellTextEncoding;
  };
  storageClass: CellStorageClass;
  byteLength: number;
  value: CellValue;
  unrepresentableTextBytes?: Uint8Array;
  textEncoding?: CellTextEncoding;
}

interface ExportRow {
  cells: ExportCell[];
}

interface ExportCellSession {
  session: Pick<CellReadSession, 'metadata'>;
  cell: ExportCell;
  readChunk(byteOffset: number, maxBytes: number): ReturnType<DatabaseOperations['readCellChunk']>;
}

function cancellationError(): Error {
  const error = new Error('Export cancelled');
  error.name = 'CancellationError';
  return error;
}

function assertNotCancelled(cancellation?: ExportCancellation): void {
  if (cancellation?.isCancellationRequested) throw cancellationError();
}

export function bindCancellationSignal(cancellation?: ExportCancellation): {
  signal: AbortSignal | undefined;
  dispose(): void;
} {
  if (!cancellation) return { signal: undefined, dispose() {} };

  const controller = new AbortController();
  const abort = (): void => {
    if (!controller.signal.aborted) controller.abort(cancellationError());
  };
  const subscription = cancellation.onCancellationRequested?.(abort);
  // Close the subscribe/check race for token implementations whose callback
  // registration does not synchronously report an earlier cancellation.
  if (cancellation.isCancellationRequested) abort();
  return {
    signal: controller.signal,
    dispose() {
      subscription?.dispose();
    }
  };
}

async function emit(
  sink: AsyncExportSink,
  chunk: string,
  cancellation?: ExportCancellation
): Promise<void> {
  if (chunk.length === 0) return;
  assertNotCancelled(cancellation);
  await sink.write(chunk);
  assertNotCancelled(cancellation);
}

function byteLength(value: unknown, context: string): number {
  const normalized = typeof value === 'bigint' ? Number(value) : value;
  if (!Number.isSafeInteger(normalized) || Number(normalized) < 0) {
    throw new Error(`SQLite returned an unsafe byte length for ${context}`);
  }
  return Number(normalized);
}

/** Bound one stable query by a conservative model of its packed result. */
function deriveStableExportProjectionPlan(
  columnCount: number,
  requestedRowCount: number
): { rowCount: number; inlineBytes: number } {
  if (
    !Number.isSafeInteger(columnCount)
    || columnCount < 1
    || !Number.isSafeInteger(requestedRowCount)
    || requestedRowCount < 1
  ) {
    throw new Error('Stable export projection dimensions must be positive safe integers');
  }
  const modeledRowOverhead = columnCount * EXPORT_PACKED_CELL_OVERHEAD_BYTES;
  if (!Number.isSafeInteger(modeledRowOverhead)) {
    throw new Error('Stable export projection dimensions exceed the safe integer range');
  }
  const maxRowsByEnvelope = Math.floor(
    EXPORT_PACKED_INLINE_BATCH_BYTES / modeledRowOverhead
  );
  if (maxRowsByEnvelope < 1) {
    throw new Error('One stable export row exceeds the packed result budget');
  }
  const rowCount = Math.min(requestedRowCount, maxRowsByEnvelope);
  const cellSlots = columnCount * rowCount;
  const packedBytesPerCell = Math.floor(
    EXPORT_PACKED_INLINE_BATCH_BYTES / cellSlots
  );
  return {
    rowCount,
    inlineBytes: Math.min(
      EXPORT_INLINE_TEXT_BYTES,
      Math.max(
        0,
        Math.floor(
          (packedBytesPerCell - EXPORT_PACKED_CELL_OVERHEAD_BYTES) / 2
        )
      )
    )
  };
}

function buildCellProjection(
  columns: readonly string[],
  inlineBytes: number,
  includeInlineBlobs: boolean,
  plainTextCells: boolean,
  sourceAlias?: string
): string {
  const qualifier = sourceAlias ? `${escapeIdentifier(sourceAlias)}.` : '';
  return columns.map((column, index) => {
    const escaped = `${qualifier}${escapeIdentifier(column)}`;
    const storageClass = `typeof(${escaped})`;
    const byteLength = `octet_length(${escaped})`;
    // One ASCII envelope per source column keeps even SQLite's 2,000-column
    // maximum exportable. Hex protects raw TEXT bytes (including malformed
    // database encodings) without asking the JS transport to decode them.
    // With the runtime's cell helpers on a UTF-8 database, TEXT the helper
    // has checked as plain UTF-8 travels as SQLite's own text instead.
    const hexText =
      `'t:' || CAST(${byteLength} AS TEXT) || ':' || ` +
      `CASE WHEN ${byteLength} <= ${inlineBytes} ` +
      `THEN hex(CAST(${escaped} AS BLOB)) ELSE '' END `;
    // SQLite writes a REAL -0.0 as 0.0. atan2(-0.0, -1) is -pi where
    // atan2(0.0, -1) is pi; the zero test keeps it off every other value.
    const realText =
      `CASE WHEN ${escaped} = 0 AND atan2(${escaped}, -1.0) < 0 ` +
      `THEN '-0.0' ELSE printf('%!.17g', ${escaped}) END `;
    return (
      `CASE ${storageClass} ` +
      `WHEN 'null' THEN 'n:0:' ` +
      `WHEN 'integer' THEN 'i:0:' || CAST(${escaped} AS TEXT) ` +
      `WHEN 'real' THEN 'r:0:' || ${realText}` +
      `WHEN 'text' THEN ` +
      (plainTextCells
        ? `CASE WHEN sqlite_explorer_cell_text_check(${escaped}, ${inlineBytes}) IS NULL ` +
          `THEN 'T:' || CAST(${byteLength} AS TEXT) || ':' || ${escaped} ELSE ${hexText}END `
        : hexText) +
      `WHEN 'blob' THEN 'b:' || CAST(${byteLength} AS TEXT) || ':' || ` +
      (includeInlineBlobs
        ? `CASE WHEN ${byteLength} <= ${inlineBytes} THEN hex(${escaped}) ELSE '' END `
        : `'' `) +
      `END AS ${escapeIdentifier(`__export_cell_${index}`)}`
    );
  }).join(', ');
}

function hexDigit(code: number): number {
  if (code >= 48 && code <= 57) return code - 48;
  const lowerCase = code | 32;
  return lowerCase >= 97 && lowerCase <= 102 ? lowerCase - 87 : -1;
}

function decodePackedHex(
  payload: string,
  expectedBytes: number,
  context: string
): Uint8Array {
  if (payload.length !== expectedBytes * 2) {
    throw new Error(`SQLite returned invalid packed bytes for ${context}`);
  }
  const bytes = new Uint8Array(expectedBytes);
  for (let index = 0; index < expectedBytes; index++) {
    const high = hexDigit(payload.charCodeAt(index * 2));
    const low = hexDigit(payload.charCodeAt(index * 2 + 1));
    if (high < 0 || low < 0) {
      throw new Error(`SQLite returned invalid packed bytes for ${context}`);
    }
    bytes[index] = high * 16 + low;
  }
  return bytes;
}

// decode() without { stream: true } starts fresh on every call, so one strict
// decoder per encoding serves every cell.
const strictTextDecoders = new Map<CellTextEncoding, TextDecoder>();
function strictTextDecoder(textEncoding: CellTextEncoding): TextDecoder {
  let decoder = strictTextDecoders.get(textEncoding);
  if (!decoder) {
    decoder = new TextDecoder(textEncoding, { fatal: true, ignoreBOM: true });
    strictTextDecoders.set(textEncoding, decoder);
  }
  return decoder;
}

function parsePackedCell(
  table: string,
  column: string,
  packed: CellValue,
  inlineBytes: number,
  includeInlineBlobs: boolean,
  textEncoding: CellTextEncoding,
  rowId?: RecordId,
  snapshotPosition?: ExportCell['snapshotPosition']
): ExportCell {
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
  const sourceBytes = byteLength(Number(lengthText), context);
  const payload = packed.slice(secondSeparator + 1);
  const storageClass: CellStorageClass = storageCode === 'n'
    ? 'null'
    : storageCode === 'i'
      ? 'integer'
      : storageCode === 'r'
        ? 'real'
        : storageCode === 't' || storageCode === 'T'
          ? 'text'
          : storageCode === 'b'
            ? 'blob'
            : (() => { throw new Error(`SQLite returned an invalid storage class for ${context}`); })();
  if ((storageClass === 'null' || storageClass === 'integer' || storageClass === 'real') && sourceBytes !== 0) {
    throw new Error(`SQLite returned invalid scalar byte metadata for ${context}`);
  }

  let value: CellValue;
  let unrepresentableTextBytes: Uint8Array | undefined;
  if (storageClass === 'null') {
    if (payload !== '') throw new Error(`SQLite returned a value for NULL cell ${context}`);
    value = null;
  } else if (storageClass === 'integer') {
    // Exactly the strings BigInt(payload).toString() reproduces.
    if (!/^(?:0|-?[1-9][0-9]*)$/.test(payload)) {
      throw new Error(`SQLite returned non-canonical INTEGER text for ${context}`);
    }
    value = payload;
  } else if (storageClass === 'real') {
    value = payload === 'Inf'
      ? Number.POSITIVE_INFINITY
      : payload === '-Inf'
        ? Number.NEGATIVE_INFINITY
        : Number(payload);
    if (typeof value !== 'number' || Number.isNaN(value)) {
      throw new Error(`SQLite returned invalid REAL text for ${context}`);
    }
  } else if (storageClass === 'text') {
    if (storageCode === 'T') {
      if (sourceBytes > inlineBytes || utf8ByteLength(payload) !== sourceBytes) {
        throw new Error(`SQLite returned invalid plain TEXT for ${context}`);
      }
      value = payload;
    } else if (sourceBytes <= inlineBytes) {
      const bytes = decodePackedHex(payload, sourceBytes, context);
      try {
        value = strictTextDecoder(textEncoding).decode(bytes);
      } catch {
        value = bytes;
        unrepresentableTextBytes = bytes;
      }
    } else {
      if (payload !== '') throw new Error(`SQLite returned oversized packed TEXT for ${context}`);
      value = null;
    }
  } else if (includeInlineBlobs && sourceBytes <= inlineBytes) {
    value = decodePackedHex(payload, sourceBytes, context);
  } else {
    if (payload !== '') throw new Error(`SQLite returned unexpected packed BLOB bytes for ${context}`);
    value = null;
  }

  const cell: ExportCell = { table, column, rowId, storageClass, byteLength: sourceBytes, value };
  if (snapshotPosition) cell.snapshotPosition = snapshotPosition;
  if (unrepresentableTextBytes !== undefined) {
    cell.unrepresentableTextBytes = unrepresentableTextBytes;
    cell.textEncoding = textEncoding;
  }
  return cell;
}

function parseCells(
  table: string,
  columns: readonly string[],
  row: readonly CellValue[],
  startIndex: number,
  inlineBytes: number,
  includeInlineBlobs: boolean,
  textEncoding: CellTextEncoding,
  rowId?: RecordId,
  snapshotPosition?: ExportCell['snapshotPosition']
): ExportCell[] {
  const expectedLength = startIndex + columns.length;
  if (row.length !== expectedLength) {
    throw new Error(
      `Export row has ${row.length} values; expected ${expectedLength}`
    );
  }

  return columns.map((column, columnIndex) => parsePackedCell(
    table,
    column,
    row[startIndex + columnIndex],
    inlineBytes,
    includeInlineBlobs,
    textEncoding,
    rowId,
    snapshotPosition
  ));
}

async function resolveColumns(
  operations: DatabaseOperations,
  table: string,
  requestedColumns: readonly string[]
): Promise<string[]> {
  if (requestedColumns.length > 0) return [...requestedColumns];
  const result = await operations.executeQuery(
    `SELECT * FROM ${escapeMainIdentifier(table)} LIMIT 0`
  );
  const headers = result[0]?.headers;
  if (!headers) throw new Error(`Cannot resolve export columns for ${table}`);
  if (headers.length > 0) return [...headers];
  // The native engine names a result's columns from its first row, so this
  // query names none there. table_xinfo less hidden virtual-table columns,
  // which getTableInfo leaves out, is the list SELECT * expands to.
  const columns = (await operations.getTableInfo(table)).map(column => column.identifier);
  if (columns.length === 0) throw new Error(`Cannot resolve export columns for ${table}`);
  return columns;
}

/**
 * SQLite refuses an INSERT that names a VIRTUAL or STORED generated column, so
 * SQL exports list only the other columns, as sqlite3's .dump does; loading the
 * file recomputes the generated values.
 */
async function withoutGeneratedColumns(
  operations: DatabaseOperations,
  table: string,
  columns: readonly string[]
): Promise<string[]> {
  const generated = new Set(
    (await operations.getTableInfo(table))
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

async function resolveIdentity(
  operations: DatabaseOperations,
  table: string
): Promise<TableIdentity | undefined> {
  const schemaIdentity = typeof operations.fetchSchema === 'function'
    ? (await operations.fetchSchema()).tables
      .find(candidate => candidate.identifier === table)?.identity
    : undefined;
  if (schemaIdentity?.kind === 'primaryKey') return schemaIdentity;
  if (schemaIdentity === undefined && typeof operations.fetchSchema === 'function') {
    return undefined;
  }

  // Schema identity classifies ordinary rowid tables structurally, but export
  // seeks use the literal `rowid` alias. Reuse the canonical authority check so
  // a declared nullable/non-unique `rowid` column can never become a seek key.
  const authority = await operations.executeQuery(
    ROWID_TABLE_AUTHORITY_SQL,
    [table, table]
  );
  return (authority[0]?.rows.length ?? 0) > 0 ? { kind: 'rowid' } : undefined;
}

async function resolveTextEncoding(
  operations: DatabaseOperations
): Promise<CellTextEncoding> {
  const result = await operations.executeQuery('PRAGMA encoding');
  return normalizeCellTextEncoding(result[0]?.rows[0]?.[0]);
}

function recordIdKey(recordId: RecordId): string {
  return `${typeof recordId}:${String(recordId)}`;
}

function sortUniqueRowIdsForExport(recordIds: readonly RecordId[]): RecordId[] {
  const seen = new Set<string>();
  const unique: RecordId[] = [];
  for (const recordId of recordIds) {
    const normalized = validateRowId(recordId);
    const key = String(normalized);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(normalized);
  }
  unique.sort((left, right) => {
    const leftInteger = BigInt(left);
    const rightInteger = BigInt(right);
    return leftInteger < rightInteger ? -1 : leftInteger > rightInteger ? 1 : 0;
  });
  return unique;
}

async function* readRowIdTableRows(
  operations: DatabaseOperations,
  table: string,
  columns: readonly string[],
  selectedRowIds: readonly RecordId[],
  textEncoding: CellTextEncoding,
  plainTextCells: boolean,
  includeInlineBlobs: boolean,
  cancellation?: ExportCancellation
): AsyncGenerator<ExportRow> {
  if (columns.length > SQLITE_MAX_RESULT_COLUMNS) {
    throw new Error(`Cannot export more than ${SQLITE_MAX_RESULT_COLUMNS} columns`);
  }
  const projectionPlan = deriveStableExportProjectionPlan(
    columns.length,
    EXPORT_ROW_BATCH_SIZE
  );
  const inlineBytes = projectionPlan.inlineBytes;
  const projection = buildCellProjection(columns, inlineBytes, includeInlineBlobs, plainTextCells);
  const includeRowIdInProjection = columns.length < SQLITE_MAX_RESULT_COLUMNS;
  const selectedPredicates = selectedRowIds.length > 0
    ? buildRecordIdentityPredicateChunks(
      sortUniqueRowIdsForExport(selectedRowIds),
      { kind: 'rowid' }
    )
    : [undefined];

  for (const selected of selectedPredicates) {
    let lastId: RecordId | undefined;
    while (true) {
      assertNotCancelled(cancellation);
      const predicates: string[] = [];
      const params: CellValue[] = [];
      if (lastId !== undefined) {
        predicates.push('rowid > ?');
        params.push(lastId);
      }
      if (selected) {
        predicates.push(`(${selected.sql})`);
        params.push(...selected.params);
      }
      let sql =
        `SELECT CAST(rowid AS TEXT) AS ${escapeIdentifier('__export_rowid__')}` +
        (includeRowIdInProjection && projection ? `, ${projection}` : '') +
        ` FROM ${escapeMainIdentifier(table)}`;
      if (predicates.length > 0) sql += ` WHERE ${predicates.join(' AND ')}`;
      sql += ` ORDER BY rowid ASC LIMIT ${projectionPlan.rowCount}`;

      const result = await operations.executeQuery(sql, params);
      const identityRows = result[0]?.rows ?? [];
      if (identityRows.length === 0) break;
      const rowIds = identityRows.map(row => {
        const rowId = row[0];
        if (typeof rowId !== 'string' && typeof rowId !== 'number') {
          throw new Error(`SQLite returned an invalid rowid for ${table}`);
        }
        return rowId;
      });
      let valueRows = identityRows;
      if (!includeRowIdInProjection) {
        const batchPredicate = buildRecordIdentitiesPredicate(rowIds, { kind: 'rowid' });
        const valuesResult = await operations.executeQuery(
          `SELECT ${projection} FROM ${escapeMainIdentifier(table)} ` +
          `WHERE ${batchPredicate.sql} ORDER BY rowid ASC`,
          batchPredicate.params
        );
        valueRows = valuesResult[0]?.rows ?? [];
        if (valueRows.length !== rowIds.length) {
          throw new Error(`Table ${table} changed while export rowids were being enumerated`);
        }
      }
      for (let rowIndex = 0; rowIndex < rowIds.length; rowIndex++) {
        assertNotCancelled(cancellation);
        const rowId = rowIds[rowIndex];
        lastId = rowId;
        yield {
          cells: parseCells(
            table,
            columns,
            valueRows[rowIndex],
            includeRowIdInProjection ? 1 : 0,
            inlineBytes,
            includeInlineBlobs,
            textEncoding,
            rowId
          )
        };
      }
      if (identityRows.length < projectionPlan.rowCount) break;
    }
  }
}

const SELECTED_PK_SOURCE_ALIAS = '__sqlite_explorer_export_source';
const SELECTED_PK_CTE = '__sqlite_explorer_export_selected';
const SELECTED_PK_ORDER_COLUMN = '__sqlite_explorer_export_order';
const SELECTED_PK_GUARD_COLUMN = '__sqlite_explorer_export_guards';

function buildSelectedPrimaryKeyJoin(
  table: string,
  identity: Extract<TableIdentity, { kind: 'primaryKey' }>,
  recordIds: readonly RecordId[]
): { cte: string; from: string; orderBy: string; params: CellValue[] } {
  const keyAliases = identity.columns.map((_, index) => `__sqlite_explorer_export_key_${index}`);
  const escapedCte = escapeIdentifier(SELECTED_PK_CTE);
  const escapedSource = escapeIdentifier(SELECTED_PK_SOURCE_ALIAS);
  const sourceColumns = identity.columns.map(column => (
    `${escapedSource}.${escapeIdentifier(column.identifier)}`
  ));
  // Each row also needs the storage-class guards of its single-row predicate.
  // Rows carry the index of their set of guards, one column for any key width.
  const guardSets = new Map<string, number>();
  const params: CellValue[] = [];
  const valueRows = recordIds.map((rowId, order) => {
    const predicate = buildRecordIdentityPredicate(rowId, identity);
    if (
      !predicate.primaryKey
      || !predicate.primaryKeyIntegerCasts
      || predicate.primaryKeyIntegerCasts.length !== identity.columns.length
      || !predicate.primaryKeyStorageClasses
      || predicate.primaryKeyStorageClasses.length !== identity.columns.length
    ) {
      throw new Error(`Cannot bind selected primary-key identity for ${table}`);
    }
    params.push(...predicate.params);
    // As in buildRecordIdentityPredicate, the unary plus keeps the CTE column
    // free of INTEGER affinity, so the join cannot match a typeless key's
    // numeric-looking TEXT twin.
    const placeholders = predicate.primaryKeyIntegerCasts.map(
      integerCast => integerCast ? '+CAST(? AS INTEGER)' : '?'
    );
    const guards = buildStorageClassGuards(sourceColumns, predicate.primaryKeyStorageClasses).join(' AND ');
    let guardSet = guardSets.get(guards);
    if (guardSet === undefined) {
      guardSet = guardSets.size;
      guardSets.set(guards, guardSet);
    }
    return `(${[order, ...placeholders, guardSet].join(', ')})`;
  });
  const cteColumns = [SELECTED_PK_ORDER_COLUMN, ...keyAliases, SELECTED_PK_GUARD_COLUMN]
    .map(escapeIdentifier)
    .join(', ');
  const guardBranches = [...guardSets]
    .filter(([guards]) => guards !== '')
    .map(([guards, guardSet]) => `WHEN ${guardSet} THEN (${guards})`);
  const join = identity.columns.map((column, index) => (
    `${primaryKeyColumnSql(column, `${escapedSource}.`)} = ${escapedCte}.${escapeIdentifier(keyAliases[index])}`
  )).concat(guardBranches.length === 0 ? [] : [
    `CASE ${escapedCte}.${escapeIdentifier(SELECTED_PK_GUARD_COLUMN)} ${guardBranches.join(' ')} ELSE 1 END`
  ]).join(' AND ');
  return {
    cte: `WITH ${escapedCte} (${cteColumns}) AS (VALUES ${valueRows.join(', ')})`,
    from:
      `FROM ${escapeMainIdentifier(table)} AS ${escapedSource} ` +
      `INNER JOIN ${escapedCte} ON ${join}`,
    orderBy: `ORDER BY ${escapedCte}.${escapeIdentifier(SELECTED_PK_ORDER_COLUMN)}`,
    params
  };
}

function parseSelectedPrimaryKeyOrder(
  value: CellValue,
  rowCount: number,
  table: string
): number {
  if (!Number.isSafeInteger(value) || Number(value) < 0 || Number(value) >= rowCount) {
    throw new Error(`SQLite returned an invalid selected-row order for ${table}`);
  }
  return Number(value);
}

async function* readPrimaryKeyTableRows(
  operations: DatabaseOperations,
  table: string,
  columns: readonly string[],
  identity: Extract<TableIdentity, { kind: 'primaryKey' }>,
  selectedRowIds: readonly RecordId[],
  textEncoding: CellTextEncoding,
  plainTextCells: boolean,
  includeInlineBlobs: boolean,
  cancellation?: ExportCancellation
): AsyncGenerator<ExportRow> {
  if (columns.length > SQLITE_MAX_RESULT_COLUMNS) {
    throw new Error(`Cannot export more than ${SQLITE_MAX_RESULT_COLUMNS} columns`);
  }
  const projectionPlan = deriveStableExportProjectionPlan(
    columns.length,
    EXPORT_ROW_BATCH_SIZE
  );
  const inlineBytes = projectionPlan.inlineBytes;
  const projection = buildCellProjection(columns, inlineBytes, includeInlineBlobs, plainTextCells);
  if (selectedRowIds.length > 0) {
    const seen = new Set<string>();
    const uniqueRowIds: RecordId[] = [];
    for (const rowId of selectedRowIds) {
      const key = recordIdKey(rowId);
      if (seen.has(key)) continue;
      seen.add(key);
      uniqueRowIds.push(rowId);
    }

    const predicateChunks = buildRecordIdentityPredicateChunks(uniqueRowIds, identity);
    let chunkOffset = 0;
    for (const predicateChunk of predicateChunks) {
      assertNotCancelled(cancellation);
      const groupSize = predicateChunk.params.length / identity.columns.length;
      if (!Number.isSafeInteger(groupSize) || groupSize < 1) {
        throw new Error(`Invalid selected primary-key export chunk for ${table}`);
      }
      const predicateGroupIds = uniqueRowIds.slice(chunkOffset, chunkOffset + groupSize);
      chunkOffset += groupSize;
      const selectedProjectionPlan = deriveStableExportProjectionPlan(
        columns.length,
        predicateGroupIds.length
      );
      for (
        let groupOffset = 0;
        groupOffset < predicateGroupIds.length;
        groupOffset += selectedProjectionPlan.rowCount
      ) {
        const groupIds = predicateGroupIds.slice(
          groupOffset,
          groupOffset + selectedProjectionPlan.rowCount
        );
        const selectedInlineBytes = deriveStableExportProjectionPlan(
          columns.length,
          groupIds.length
        ).inlineBytes;

        if (columns.length < SQLITE_MAX_RESULT_COLUMNS) {
          const join = buildSelectedPrimaryKeyJoin(table, identity, groupIds);
          const selectedProjection = buildCellProjection(
            columns,
            selectedInlineBytes,
            includeInlineBlobs,
            plainTextCells,
            SELECTED_PK_SOURCE_ALIAS
          );
          const result = await operations.executeQuery(
            `${join.cte} SELECT ` +
            `${escapeIdentifier(SELECTED_PK_CTE)}.${escapeIdentifier(SELECTED_PK_ORDER_COLUMN)}` +
            (selectedProjection ? `, ${selectedProjection} ` : ' ') +
            `${join.from} ${join.orderBy}`,
            join.params
          );
          const yieldedOrders = new Set<number>();
          for (const row of result[0]?.rows ?? []) {
            const order = parseSelectedPrimaryKeyOrder(row[0], groupIds.length, table);
            if (yieldedOrders.has(order)) {
              throw new Error(`Primary-key identity matched multiple rows in ${table}`);
            }
            yieldedOrders.add(order);
            yield {
              cells: parseCells(
                table,
                columns,
                row,
                1,
                selectedInlineBytes,
                includeInlineBlobs,
                textEncoding,
                groupIds[order]
              )
            };
          }
        } else {
          // The selected ordinal would become result column 2,001. Resolve only
          // the surviving ordinals first, then project the exact 2,000 columns in
          // the same savepoint and CTE order.
          const existenceJoin = buildSelectedPrimaryKeyJoin(table, identity, groupIds);
          const existence = await operations.executeQuery(
            `${existenceJoin.cte} SELECT ` +
            `${escapeIdentifier(SELECTED_PK_CTE)}.${escapeIdentifier(SELECTED_PK_ORDER_COLUMN)} ` +
            `${existenceJoin.from} ${existenceJoin.orderBy}`,
            existenceJoin.params
          );
          const existingIds = (existence[0]?.rows ?? []).map(row => (
            groupIds[parseSelectedPrimaryKeyOrder(row[0], groupIds.length, table)]
          ));
          if (existingIds.length === 0) continue;
          const valuesJoin = buildSelectedPrimaryKeyJoin(table, identity, existingIds);
          const selectedProjection = buildCellProjection(
            columns,
            selectedInlineBytes,
            includeInlineBlobs,
            plainTextCells,
            SELECTED_PK_SOURCE_ALIAS
          );
          const values = await operations.executeQuery(
            `${valuesJoin.cte} SELECT ${selectedProjection} ` +
            `${valuesJoin.from} ${valuesJoin.orderBy}`,
            valuesJoin.params
          );
          const rows = values[0]?.rows ?? [];
          if (rows.length !== existingIds.length) {
            throw new Error(`Table ${table} changed while selected identities were being exported`);
          }
          for (let rowIndex = 0; rowIndex < rows.length; rowIndex++) {
            yield {
              cells: parseCells(
                table,
                columns,
                rows[rowIndex],
                0,
                selectedInlineBytes,
                includeInlineBlobs,
                textEncoding,
                existingIds[rowIndex]
              )
            };
          }
        }
      }
    }
    return;
  }

  // Under the key collations: rows are matched to the identities of the page
  // fetched below by position, in this order.
  const orderBy = identity.columns
    .map(column => `${primaryKeyColumnSql(column)} ASC`)
    .join(', ');
  let offset = 0;
  let keyset: { mode: 'first' } | { mode: 'after'; anchor: string } | undefined = {
    mode: 'first'
  };

  while (true) {
    assertNotCancelled(cancellation);
    const identities = await operations.fetchTableData(table, {
      columns: ['rowid'],
      orderBy: 'rowid',
      orderDir: 'ASC',
      limit: projectionPlan.rowCount,
      offset,
      ...(keyset ? { keyset } : {}),
      maxInlineCellBytes: UNSTABLE_CELL_INLINE_BYTES,
      maxPageResponseBytes: 16 * 1024 * 1024
    });
    const identityRows = identities.rows;
    if (identityRows.length === 0) return;

    const recordIds = identityRows.map(identityRow => {
      const rowId = identityRow?.[0];
      if (typeof rowId !== 'string' && typeof rowId !== 'number') {
        throw new Error(`SQLite returned an invalid primary-key identity for ${table}`);
      }
      return rowId;
    });

    // SQLite guarantees at least 999 bind slots. Cap each stable-identity
    // projection group so even a wide composite key stays inside that floor.
    const maxBoundRows = Math.max(1, Math.floor(999 / identity.columns.length));
    let rowIndex = 0;
    while (rowIndex < recordIds.length) {
      assertNotCancelled(cancellation);
      const rowId = recordIds[rowIndex];

      if (isReadOnlyPrimaryKeyRecordId(rowId)) {
        // Oversized primary keys deliberately have no bindable identity. They
        // also cannot open an identity-bound cell-read session, so keep their
        // absolute position in the export's PK order. The export-wide savepoint
        // makes that position stable across the bounded cell-window queries.
        const rowOffset = offset + rowIndex;
        const result = await operations.executeQuery(
          `SELECT ${projection} FROM ${escapeMainIdentifier(table)} ` +
          `ORDER BY ${orderBy} LIMIT 1 OFFSET ${rowOffset}`
        );
        const row = result[0]?.rows?.[0];
        if (!row || (result[0]?.rows.length ?? 0) !== 1) {
          throw new Error(`Table ${table} changed while export identities were being enumerated`);
        }
        yield {
          cells: parseCells(
            table,
            columns,
            row,
            0,
            inlineBytes,
            includeInlineBlobs,
            textEncoding,
            rowId,
            {
              orderByColumns: identity.columns,
              rowOffset,
              textEncoding
            }
          )
        };
        rowIndex++;
        continue;
      }

      let groupEnd = rowIndex + 1;
      while (
        groupEnd < recordIds.length
        && groupEnd - rowIndex < maxBoundRows
        && !isReadOnlyPrimaryKeyRecordId(recordIds[groupEnd])
      ) {
        groupEnd++;
      }
      const groupIds = recordIds.slice(rowIndex, groupEnd);
      // Restrict the projection query to the exact identities fetched for
      // this page. ORDER BY can no longer pull in an unrelated replacement
      // row after a concurrent equal-cardinality delete+insert.
      const predicate = buildRecordIdentitiesPredicate(groupIds, identity);
      const result = await operations.executeQuery(
        `SELECT ${projection} FROM ${escapeMainIdentifier(table)} ` +
        `WHERE ${predicate.sql} ORDER BY ${orderBy}`,
        predicate.params
      );
      const rows = result[0]?.rows ?? [];
      if (rows.length !== groupIds.length) {
        throw new Error(`Table ${table} changed while export identities were being enumerated`);
      }
      for (let groupIndex = 0; groupIndex < rows.length; groupIndex++) {
        assertNotCancelled(cancellation);
        yield {
          cells: parseCells(
            table,
            columns,
            rows[groupIndex],
            0,
            inlineBytes,
            includeInlineBlobs,
            textEncoding,
            groupIds[groupIndex]
          )
        };
      }
      rowIndex = groupEnd;
    }

    offset += identityRows.length;
    keyset = identities.keysetAnchors?.last
      ? { mode: 'after', anchor: identities.keysetAnchors.last }
      : undefined;
    if (identityRows.length < projectionPlan.rowCount) return;
  }
}

async function* readUnstableCursorRows(
  operations: DatabaseOperations,
  table: string,
  columns: readonly string[],
  projection: string,
  textEncoding: CellTextEncoding,
  includeInlineBlobs: boolean,
  cancellation?: ExportCancellation
): AsyncGenerator<ExportRow> {
  const openQueryReadSession = operations.openQueryReadSession!;
  const readQueryRows = operations.readQueryRows!;
  const closeQueryReadSession = operations.closeQueryReadSession!;
  const session = await openQueryReadSession.call(
    operations,
    `SELECT ${projection} FROM ${escapeMainIdentifier(table)}`
  );
  let primaryError: unknown;
  try {
    while (true) {
      assertNotCancelled(cancellation);
      // A single row can already contain one bounded value per selected column,
      // so a row count alone cannot bound a batch: the byte limit ends it
      // after the row that fills it. One row per call cost a worker round
      // trip for every row of a view.
      const chunk = await readQueryRows.call(
        operations,
        session.sessionId,
        EXPORT_ROW_BATCH_SIZE,
        EXPORT_PACKED_INLINE_BATCH_BYTES
      );
      if (chunk.rows.length > EXPORT_ROW_BATCH_SIZE) {
        throw new Error(`Query read session returned too many rows for ${table}`);
      }
      if (chunk.rows.length === 0 && !chunk.done) {
        throw new Error(`Query read session made no progress for ${table}`);
      }
      for (const row of chunk.rows) {
        yield {
          cells: parseCells(
            table,
            columns,
            row,
            0,
            UNSTABLE_CELL_INLINE_BYTES,
            includeInlineBlobs,
            textEncoding
          )
        };
      }
      if (chunk.done) return;
    }
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    try {
      await closeQueryReadSession.call(operations, session.sessionId);
    } catch (cleanupError) {
      if (primaryError !== undefined) {
        throw new AggregateError(
          [primaryError, cleanupError],
          `View export failed and its query read session could not be closed`
        );
      }
      throw cleanupError;
    }
  }
}

/** The packed bytes of one spool row: the sum of its cells' lengths. */
function buildSpoolRowBytes(columnCount: number): string {
  // SQLite refuses an expression nested more than 1,000 deep, which one flat
  // sum reaches near that many terms; sum in groups instead.
  const groups: string[] = [];
  for (let start = 0; start < columnCount; start += 200) {
    const terms: string[] = [];
    for (let index = start; index < Math.min(columnCount, start + 200); index++) {
      terms.push(`octet_length(${escapeIdentifier(`__export_cell_${index}`)})`);
    }
    groups.push(`(${terms.join(' + ')})`);
  }
  return groups.join(' + ');
}

async function* readUnstableSpoolRows(
  operations: DatabaseOperations,
  table: string,
  columns: readonly string[],
  projection: string,
  textEncoding: CellTextEncoding,
  includeInlineBlobs: boolean,
  cancellation?: ExportCancellation
): AsyncGenerator<ExportRow> {
  const spoolTable = `__sqlite_explorer_export_${webCrypto.randomUUID().replace(/-/g, '')}`;
  const escapedSpool = escapeIdentifier(spoolTable);
  const cancellationBinding = bindCancellationSignal(cancellation);
  let spoolAttempted = false;
  let primaryError: unknown;
  try {
    assertNotCancelled(cancellation);
    // Views and keyless sources cannot be resumed safely: volatile expressions
    // and ORDER BY random() are re-evaluated by every LIMIT/OFFSET statement.
    // Evaluate once into SQLite-owned TEMP storage, then stream bounded rows
    // from its intrinsic rowid order without transporting the full result.
    spoolAttempted = true;
    // The size column and the rowid must fit in SQLite's result width beside
    // the cells; a wider selection keeps reading one row per query.
    const batched = columns.length >= 1 && columns.length + 2 <= SQLITE_MAX_RESULT_COLUMNS;
    await operations.executeQuery(
      `CREATE TEMP TABLE ${escapedSpool} AS ` + (batched
        // OFFSET keeps SQLite from flattening the subquery, so each packed
        // cell is computed once and the outer query only measures it.
        ? `SELECT *, ${buildSpoolRowBytes(columns.length)} AS ${escapeIdentifier(EXPORT_SPOOL_ROW_BYTES_COLUMN)} ` +
          `FROM (SELECT ${projection} FROM ${escapeMainIdentifier(table)} LIMIT -1 OFFSET 0)`
        : `SELECT ${projection} FROM ${escapeMainIdentifier(table)}`),
      undefined,
      cancellationBinding.signal
    );
    assertNotCancelled(cancellation);

    let lastSpoolRowId: RecordId = 0;
    while (batched) {
      assertNotCancelled(cancellation);
      // One row can hold a megabyte per column, so a fixed row count cannot
      // bound a batch. Read the next rows' sizes, then the longest run of
      // them that fits the budget: two queries per batch instead of one per
      // row, which on the native engine is a worker round trip each.
      const sizes: CellValue[][] = (await operations.executeQuery(
        `SELECT CAST(rowid AS TEXT), ${escapeIdentifier(EXPORT_SPOOL_ROW_BYTES_COLUMN)} ` +
        `FROM ${escapedSpool} ` +
        `WHERE rowid > ? ORDER BY rowid LIMIT ${EXPORT_ROW_BATCH_SIZE}`,
        [lastSpoolRowId],
        cancellationBinding.signal
      ))[0]?.rows ?? [];
      assertNotCancelled(cancellation);
      if (sizes.length === 0) return;
      let take = 0;
      let batchBytes = 0;
      for (const sizeRow of sizes) {
        const rowBytes = byteLength(sizeRow[1], `${table} export spool`);
        if (take > 0 && batchBytes + rowBytes > EXPORT_PACKED_INLINE_BATCH_BYTES) break;
        batchBytes += rowBytes;
        take++;
      }
      const lastInBatch: CellValue = sizes[take - 1][0];
      if (typeof lastInBatch !== 'string') {
        throw new Error(`SQLite returned an invalid export spool rowid for ${table}`);
      }
      const rows: CellValue[][] = (await operations.executeQuery(
        `SELECT CAST(rowid AS TEXT), * FROM ${escapedSpool} ` +
        `WHERE rowid > ? AND rowid <= ? ORDER BY rowid`,
        [lastSpoolRowId, lastInBatch],
        cancellationBinding.signal
      ))[0]?.rows ?? [];
      assertNotCancelled(cancellation);
      if (rows.length !== take || rows.some((row, index) => row[0] !== sizes[index][0])) {
        throw new Error(`Export spool ${spoolTable} changed while reading ${table}`);
      }
      for (const row of rows) {
        yield {
          cells: parseCells(
            table,
            columns,
            // Drop the size column that follows the cells.
            row.slice(0, 1 + columns.length),
            1,
            UNSTABLE_CELL_INLINE_BYTES,
            includeInlineBlobs,
            textEncoding
          )
        };
      }
      lastSpoolRowId = lastInBatch;
    }
    while (true) {
      assertNotCancelled(cancellation);
      const includeRowIdInProjection = columns.length < SQLITE_MAX_RESULT_COLUMNS;
      const result = await operations.executeQuery(
        `SELECT CAST(rowid AS TEXT)` +
        (includeRowIdInProjection ? ', * ' : ' ') +
        `FROM ${escapedSpool} ` +
        `WHERE rowid > ? ORDER BY rowid LIMIT 1`,
        [lastSpoolRowId],
        cancellationBinding.signal
      );
      assertNotCancelled(cancellation);
      const row = result[0]?.rows[0];
      if (!row) return;
      if (typeof row[0] !== 'string' && typeof row[0] !== 'number') {
        throw new Error(`SQLite returned an invalid export spool rowid for ${table}`);
      }
      lastSpoolRowId = row[0];
      let valueRow = row;
      if (!includeRowIdInProjection) {
        const values = await operations.executeQuery(
          `SELECT * FROM ${escapedSpool} WHERE rowid = ? LIMIT 1`,
          [lastSpoolRowId],
          cancellationBinding.signal
        );
        valueRow = values[0]?.rows[0];
        if (!valueRow || (values[0]?.rows.length ?? 0) !== 1) {
          throw new Error(`Export spool ${spoolTable} changed while reading ${table}`);
        }
      }
      yield {
        cells: parseCells(
          table,
          columns,
          valueRow,
          includeRowIdInProjection ? 1 : 0,
          UNSTABLE_CELL_INLINE_BYTES,
          includeInlineBlobs,
          textEncoding
        )
      };
    }
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    cancellationBinding.dispose();
    if (spoolAttempted) {
      try {
        // Do not forward an already-aborted signal to cleanup. CREATE may have
        // completed just before its cancelled response was observed.
        await operations.executeQuery(`DROP TABLE IF EXISTS temp.${escapedSpool}`);
      } catch (cleanupError) {
        if (primaryError !== undefined) {
          throw new AggregateError(
            [primaryError, cleanupError],
            `View export failed and temporary spool ${spoolTable} could not be removed: ${primaryError instanceof Error ? primaryError.message : String(primaryError)}`
          );
        }
        throw cleanupError;
      }
    }
  }
}

async function* readUnstableRows(
  operations: DatabaseOperations,
  table: string,
  columns: readonly string[],
  textEncoding: CellTextEncoding,
  plainTextCells: boolean,
  includeInlineBlobs: boolean,
  cancellation?: ExportCancellation
): AsyncGenerator<ExportRow> {
  if (
    operations.openQueryReadSession
    && operations.readQueryRows
    && operations.closeQueryReadSession
  ) {
    yield* readUnstableCursorRows(
      operations,
      table,
      columns,
      buildCellProjection(columns, UNSTABLE_CELL_INLINE_BYTES, includeInlineBlobs, plainTextCells),
      textEncoding,
      includeInlineBlobs,
      cancellation
    );
    return;
  }
  // The native engine builds the spool on its second connection, which does
  // not load the runtime's cell helpers.
  yield* readUnstableSpoolRows(
    operations,
    table,
    columns,
    buildCellProjection(columns, UNSTABLE_CELL_INLINE_BYTES, includeInlineBlobs, false),
    textEncoding,
    includeInlineBlobs,
    cancellation
  );
}

function readRows(
  operations: DatabaseOperations,
  table: string,
  columns: readonly string[],
  identity: TableIdentity | undefined,
  selectedRowIds: readonly RecordId[],
  textEncoding: CellTextEncoding,
  plainTextCells: boolean,
  includeInlineBlobs: boolean,
  cancellation?: ExportCancellation
): AsyncGenerator<ExportRow> {
  // A BLOB within a batch's per-cell share travels in the row batch as hex,
  // which the share already allows for; only a larger one opens a read
  // session. A session costs several engine calls, so opening one per cell
  // made a table with a 16-byte BLOB column export over a hundred times
  // slower than the same table with TEXT.
  if (identity?.kind === 'rowid') {
    return readRowIdTableRows(
      operations,
      table,
      columns,
      selectedRowIds,
      textEncoding,
      plainTextCells,
      includeInlineBlobs,
      cancellation
    );
  }
  if (identity?.kind === 'primaryKey') {
    return readPrimaryKeyTableRows(
      operations,
      table,
      columns,
      identity,
      selectedRowIds,
      textEncoding,
      plainTextCells,
      includeInlineBlobs,
      cancellation
    );
  }
  return readUnstableRows(
    operations,
    table,
    columns,
    textEncoding,
    plainTextCells,
    includeInlineBlobs,
    cancellation
  );
}

function validateChunk(
  chunk: Awaited<ReturnType<DatabaseOperations['readCellChunk']>>,
  expectedOffset: number,
  requestedBytes: number,
  sourceByteLength: number
): void {
  if (chunk.byteOffset !== expectedOffset) {
    throw new Error(
      `Cell read chunk offset mismatch: expected ${expectedOffset}, received ${chunk.byteOffset}`
    );
  }
  if (!(chunk.bytes instanceof Uint8Array) || chunk.bytes.byteLength > requestedBytes) {
    throw new Error('Cell read session returned an invalid or oversized chunk');
  }
  if (chunk.bytes.byteLength === 0 && expectedOffset < sourceByteLength) {
    throw new Error('Cell read session ended before the advertised byte length');
  }
  const nextOffset = expectedOffset + chunk.bytes.byteLength;
  if (nextOffset > sourceByteLength || chunk.done !== (nextOffset >= sourceByteLength)) {
    throw new Error('Cell read session completion did not match its advertised byte length');
  }
}

function assertSessionMetadata(cell: ExportCell, metadata: CellMetadata): void {
  if (
    metadata.storageClass !== cell.storageClass ||
    metadata.byteLength !== cell.byteLength
  ) {
    throw new Error(
      `Cell ${cell.table}.${cell.column} changed while the export was in progress`
    );
  }
}

function requireStableRowId(cell: ExportCell): RecordId {
  if (cell.rowId === undefined) {
    throw new Error(
      `Cannot stream ${cell.storageClass.toUpperCase()} cell ${cell.table}.${cell.column} ` +
      `(${cell.byteLength} bytes) because it has no stable table row identity; ` +
      `view exports are limited to ${UNSTABLE_CELL_INLINE_BYTES} bytes per TEXT/BLOB cell.`
    );
  }
  if (isReadOnlyPrimaryKeyRecordId(cell.rowId)) {
    throw new Error(
      `Cannot stream ${cell.table}.${cell.column}: its oversized primary-key identity ` +
      'was deliberately not transported'
    );
  }
  return cell.rowId;
}

async function readPositionedCellChunk(
  operations: DatabaseOperations,
  cell: ExportCell,
  byteOffset: number,
  maxBytes: number
): ReturnType<DatabaseOperations['readCellChunk']> {
  const position = cell.snapshotPosition;
  if (!position) throw new Error(`Cell ${cell.table}.${cell.column} has no snapshot position`);
  const orderBy = position.orderByColumns
    .map(column => `${primaryKeyColumnSql(column)} ASC`)
    .join(', ');
  const result = await operations.executeQuery(
    `SELECT substr(CAST(${escapeIdentifier(cell.column)} AS BLOB), ?, ?) ` +
    `FROM ${escapeMainIdentifier(cell.table)} ORDER BY ${orderBy} LIMIT 1 OFFSET ?`,
    [byteOffset + 1, maxBytes, position.rowOffset]
  );
  const rows = result[0]?.rows ?? [];
  if (rows.length !== 1) {
    throw new Error(
      `Snapshot row for ${cell.table}.${cell.column} disappeared during export`
    );
  }
  const bytes = rows[0]?.[0];
  if (!(bytes instanceof Uint8Array)) {
    throw new Error(`SQLite returned a non-BLOB window for ${cell.table}.${cell.column}`);
  }
  if (bytes.byteLength > maxBytes) {
    throw new Error('SQLite returned a positioned cell window larger than requested');
  }
  return {
    byteOffset,
    bytes,
    done: byteOffset + bytes.byteLength >= cell.byteLength
  };
}

async function withCellSession<T>(
  operations: DatabaseOperations,
  cell: ExportCell,
  cancellation: ExportCancellation | undefined,
  body: (input: ExportCellSession) => Promise<T>
): Promise<T> {
  assertNotCancelled(cancellation);
  if (cell.snapshotPosition) {
    const metadata: CellMetadata = {
      storageClass: cell.storageClass,
      byteLength: cell.byteLength,
      ...(cell.storageClass === 'text'
        ? { textEncoding: cell.snapshotPosition.textEncoding }
        : {})
    };
    return body({
      session: { metadata },
      cell,
      readChunk: (byteOffset, maxBytes) => (
        readPositionedCellChunk(operations, cell, byteOffset, maxBytes)
      )
    });
  }
  const rowId = requireStableRowId(cell);
  const session = await operations.openCellReadSession({
    table: cell.table,
    rowId,
    column: cell.column
  });
  let primaryError: unknown;
  try {
    assertNotCancelled(cancellation);
    assertSessionMetadata(cell, session.metadata);
    return await body({
      session,
      cell,
      readChunk: (byteOffset, maxBytes) => operations.readCellChunk(
        session.sessionId,
        byteOffset,
        maxBytes
      )
    });
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    try {
      await operations.closeCellReadSession(session.sessionId);
    } catch (cleanupError) {
      if (primaryError !== undefined) {
        throw new AggregateError(
          [primaryError, cleanupError],
          `Export failed and the ${cell.table}.${cell.column} read session could not be closed`
        );
      }
      throw cleanupError;
    }
  }
}

async function forEachRawChunk(
  input: ExportCellSession,
  cancellation: ExportCancellation | undefined,
  consume: (bytes: Uint8Array) => Promise<void>
): Promise<void> {
  let sourceOffset = 0;
  while (sourceOffset < input.session.metadata.byteLength) {
    assertNotCancelled(cancellation);
    const requestedBytes = Math.min(
      EXPORT_CELL_CHUNK_BYTES,
      input.session.metadata.byteLength - sourceOffset
    );
    const chunk = await input.readChunk(sourceOffset, requestedBytes);
    assertNotCancelled(cancellation);
    validateChunk(
      chunk,
      sourceOffset,
      requestedBytes,
      input.session.metadata.byteLength
    );
    await consume(chunk.bytes);
    sourceOffset += chunk.bytes.byteLength;
  }
}

function requireTextEncoding(metadata: CellMetadata): 'utf-8' | 'utf-16le' | 'utf-16be' {
  if (!metadata.textEncoding) {
    throw new Error('SQLite omitted the encoding for a TEXT cell read session');
  }
  return metadata.textEncoding;
}

async function forEachDecodedText(
  operations: DatabaseOperations,
  input: ExportCellSession,
  cancellation: ExportCancellation | undefined,
  consume: (text: string) => Promise<void>
): Promise<void> {
  const representable = await inspectDecodedText(
    operations,
    input,
    cancellation,
    consume
  );
  if (!representable) {
    throw new Error('SQLite TEXT bytes are not representable in the database encoding');
  }
}

/** Decode a complete pass without allowing an invalid suffix to leak partial output. */
async function inspectDecodedText(
  operations: DatabaseOperations,
  input: ExportCellSession,
  cancellation: ExportCancellation | undefined,
  consume: (text: string) => Promise<void>
): Promise<boolean> {
  const decoder = new TextDecoder(
    requireTextEncoding(input.session.metadata),
    { fatal: true, ignoreBOM: true }
  );
  let representable = true;
  await forEachRawChunk(input, cancellation, async bytes => {
    if (!representable) return;
    let decoded: string;
    try {
      decoded = decoder.decode(bytes, { stream: true });
    } catch {
      representable = false;
      return;
    }
    if (decoded) await consume(decoded);
  });
  if (!representable) return false;
  try {
    const finalText = decoder.decode();
    if (finalText) await consume(finalText);
    return true;
  } catch {
    return false;
  }
}

function concatBytes(left: Uint8Array, right: Uint8Array): Uint8Array {
  if (left.byteLength === 0) return right;
  const combined = new Uint8Array(left.byteLength + right.byteLength);
  combined.set(left);
  combined.set(right, left.byteLength);
  return combined;
}

async function writeBase64(
  operations: DatabaseOperations,
  input: ExportCellSession,
  sink: AsyncExportSink,
  cancellation?: ExportCancellation
): Promise<void> {
  let carry = new Uint8Array();
  await forEachRawChunk(input, cancellation, async bytes => {
    const combined = concatBytes(carry, bytes);
    const alignedLength = combined.byteLength - (combined.byteLength % 3);
    if (alignedLength > 0) {
      await emit(
        sink,
        Buffer.from(combined.subarray(0, alignedLength)).toString('base64'),
        cancellation
      );
    }
    carry = combined.slice(alignedLength);
  });
  if (carry.byteLength > 0) {
    await emit(sink, Buffer.from(carry).toString('base64'), cancellation);
  }
}

async function writeHexBytes(
  operations: DatabaseOperations,
  input: ExportCellSession,
  sink: AsyncExportSink,
  cancellation?: ExportCancellation
): Promise<void> {
  await forEachRawChunk(input, cancellation, async bytes => {
    await emit(sink, Buffer.from(bytes).toString('hex'), cancellation);
  });
}

async function writeUnrepresentableText(
  operations: DatabaseOperations,
  input: ExportCellSession,
  sink: AsyncExportSink,
  format: 'csv' | 'json' | 'sql',
  cancellation?: ExportCancellation
): Promise<void> {
  const envelope = getUnrepresentableTextExportEnvelope(
    format,
    requireTextEncoding(input.session.metadata)
  );
  await emit(sink, envelope.prefix, cancellation);
  if (envelope.byteEncoding === 'hex') {
    await writeHexBytes(operations, input, sink, cancellation);
  } else {
    await writeBase64(operations, input, sink, cancellation);
  }
  await emit(sink, envelope.suffix, cancellation);
}

class IncrementalJsonEscaper {
  private pendingHighSurrogate = '';

  push(text: string): string {
    let source = this.pendingHighSurrogate + text;
    this.pendingHighSurrogate = '';
    if (source.length > 0) {
      const finalCodeUnit = source.charCodeAt(source.length - 1);
      if (finalCodeUnit >= 0xd800 && finalCodeUnit <= 0xdbff) {
        this.pendingHighSurrogate = source.slice(-1);
        source = source.slice(0, -1);
      }
    }
    return source ? JSON.stringify(source).slice(1, -1) : '';
  }

  finish(): string {
    if (!this.pendingHighSurrogate) return '';
    const escaped = JSON.stringify(this.pendingHighSurrogate).slice(1, -1);
    this.pendingHighSurrogate = '';
    return escaped;
  }
}

async function writeJsonText(
  operations: DatabaseOperations,
  input: ExportCellSession,
  sink: AsyncExportSink,
  cancellation?: ExportCancellation
): Promise<void> {
  const escaper = new IncrementalJsonEscaper();
  await forEachDecodedText(operations, input, cancellation, async text => {
    await emit(sink, escaper.push(text), cancellation);
  });
  await emit(sink, escaper.finish(), cancellation);
}

async function inspectSqlText(
  operations: DatabaseOperations,
  input: ExportCellSession,
  cancellation?: ExportCancellation
): Promise<{ representable: boolean; nulCount: number }> {
  let nulCount = 0;
  const representable = await inspectDecodedText(operations, input, cancellation, async text => {
    for (let index = text.indexOf('\0'); index !== -1; index = text.indexOf('\0', index + 1)) nulCount++;
  });
  return { representable, nulCount };
}

/**
 * Quoted SQL text, with each NUL closed out to char(0), or escaped for
 * SQL_NUL_TEXT_PREFIX's replace() calls, as cellValueToSql writes it.
 */
async function writeSqlQuotedText(
  operations: DatabaseOperations,
  input: ExportCellSession,
  sink: AsyncExportSink,
  nulEscaped: boolean,
  cancellation?: ExportCancellation
): Promise<void> {
  await forEachDecodedText(operations, input, cancellation, async text => {
    await emit(
      sink,
      nulEscaped ? escapeSqlNulText(text) : text.replace(/'/g, "''").replace(/\0/g, "' || char(0) || '"),
      cancellation
    );
  });
}

async function inspectCsvText(
  operations: DatabaseOperations,
  input: ExportCellSession,
  cancellation?: ExportCancellation,
  firstField = false
): Promise<{ representable: boolean; inspection: CsvTextInspection }> {
  const inspection = createCsvTextInspection();
  const separatorLine = firstField ? { kept: '' } : undefined;
  const representable = await inspectDecodedText(operations, input, cancellation, async text => {
    inspectCsvTextChunk(inspection, text);
    if (separatorLine) scanCsvSeparatorLine(separatorLine, text);
  });
  // See CsvSeparatorLineScan: decided by the whole value.
  if (separatorLine && scanCsvSeparatorLine(separatorLine, '')) {
    inspection.dangerousPrefix = true;
    inspection.needsQuotes = true;
  }
  return { representable, inspection };
}

function needsCellStream(cell: ExportCell): boolean {
  return (
    (cell.storageClass === 'text' || cell.storageClass === 'blob') &&
    cell.value === null
  );
}

async function writeCsvCell(
  operations: DatabaseOperations,
  cell: ExportCell,
  sink: AsyncExportSink,
  cancellation?: ExportCancellation,
  firstField = false,
  excel = false,
  quoted = false
): Promise<void> {
  if (cell.storageClass === 'blob') {
    // CSV intentionally exposes only the established placeholder. No BLOB read
    // session is opened, including for small values.
    await emit(sink, '[BLOB]', cancellation);
    return;
  }
  if (!needsCellStream(cell)) {
    const encoded = encodeCsvExportCell(cell, excel);
    await emit(sink, quoted ? quotedCsvField(encoded) : encoded, cancellation);
    return;
  }
  await withCellSession(operations, cell, cancellation, async input => {
    const inspected = await inspectCsvText(operations, input, cancellation, firstField);
    if (!inspected.representable) {
      await writeUnrepresentableText(operations, input, sink, 'csv', cancellation);
      return;
    }
    const inspection = inspected.inspection;
    const needsQuotes = quoted || inspection.needsQuotes;
    if (needsQuotes) await emit(sink, '"', cancellation);
    if (inspection.dangerousPrefix) await emit(sink, "'", cancellation);
    const guard = excel ? { open: false } : undefined;
    await forEachDecodedText(operations, input, cancellation, async decoded => {
      const text = guard ? guardExcelFieldText(guard, decoded) : decoded;
      await emit(
        sink,
        needsQuotes ? text.replace(/"/g, '""') : text,
        cancellation
      );
    });
    if (needsQuotes) await emit(sink, '"', cancellation);
  });
}

async function writeJsonCell(
  operations: DatabaseOperations,
  cell: ExportCell,
  sink: AsyncExportSink,
  cancellation?: ExportCancellation
): Promise<void> {
  if (!needsCellStream(cell)) {
    await emit(sink, encodeJsonExportCell(cell), cancellation);
    return;
  }

  await withCellSession(operations, cell, cancellation, async input => {
    if (cell.storageClass === 'blob') {
      await emit(sink, '"', cancellation);
      await writeBase64(operations, input, sink, cancellation);
      await emit(sink, '"', cancellation);
      return;
    }

    const representable = await inspectDecodedText(
      operations,
      input,
      cancellation,
      async () => {}
    );
    if (!representable) {
      await writeUnrepresentableText(operations, input, sink, 'json', cancellation);
      return;
    }
    await emit(sink, '"', cancellation);
    await writeJsonText(operations, input, sink, cancellation);
    await emit(sink, '"', cancellation);
  });
}

async function writeSqlCell(
  operations: DatabaseOperations,
  cell: ExportCell,
  sink: AsyncExportSink,
  cancellation?: ExportCancellation
): Promise<void> {
  if (!needsCellStream(cell)) {
    await emit(sink, encodeSqlExportCell(cell), cancellation);
    return;
  }

  await withCellSession(operations, cell, cancellation, async input => {
    if (cell.storageClass === 'blob') {
      await emit(sink, "X'", cancellation);
      await writeHexBytes(operations, input, sink, cancellation);
      await emit(sink, "'", cancellation);
      return;
    }

    // The output grammar changes when any NUL exists, so scan and then rewind
    // this same snapshot session. Buffering until the decision would re-create
    // the large-cell amplification Stage E is removing.
    const inspection = await inspectSqlText(operations, input, cancellation);
    if (!inspection.representable) {
      await writeUnrepresentableText(operations, input, sink, 'sql', cancellation);
    } else if (inspection.nulCount > SQL_NUL_CHAIN_MAX_NULS) {
      await emit(sink, SQL_NUL_TEXT_PREFIX, cancellation);
      await writeSqlQuotedText(operations, input, sink, true, cancellation);
      await emit(sink, SQL_NUL_TEXT_SUFFIX, cancellation);
    } else if (inspection.nulCount > 0) {
      await emit(sink, "('", cancellation);
      await writeSqlQuotedText(operations, input, sink, false, cancellation);
      await emit(sink, "')", cancellation);
    } else {
      await emit(sink, "'", cancellation);
      await writeSqlQuotedText(operations, input, sink, false, cancellation);
      await emit(sink, "'", cancellation);
    }
  });
}

function jsonPropertyIndices(columns: readonly string[]): Array<{ name: string; index: number }> {
  // Column names are data, so keep them out of Object.prototype's legacy
  // __proto__ setter while retaining JSON.stringify's key ordering rules.
  const objectOrder = Object.create(null) as Record<string, number>;
  columns.forEach((column, index) => {
    objectOrder[column] = index;
  });
  // Object.keys reproduces JSON.stringify's integer-key ordering as well as its
  // duplicate-column overwrite behavior.
  return Object.keys(objectOrder).map(name => ({ name, index: objectOrder[name] }));
}

async function writeCsvRows(
  operations: DatabaseOperations,
  rows: AsyncGenerator<ExportRow>,
  columns: readonly string[],
  sink: AsyncExportSink,
  includeHeader: boolean,
  excel: boolean,
  cancellation?: ExportCancellation
): Promise<number> {
  let rowCount = 0;
  if (excel) await emit(sink, '\uFEFF', cancellation);
  if (includeHeader) {
    // A record of one empty field is written as "". As a blank line it would be
    // no record at all to CSV readers at the end of the file (a trailing
    // newline ends the last record), and to many readers anywhere.
    const header = columns.map(column => encodeCsvExportText(column, excel));
    await emit(sink, encodeCsvFirstRecord(header) || '""', cancellation);
  }
  let text = '';
  // Without a header the first row is the first record: it passes through a
  // CsvInnerLineGuard as written, which holds back at most six code units.
  const lines = { carry: '' };
  let out: AsyncExportSink = includeHeader
    ? sink
    : { write: chunk => emit(sink, guardCsvInnerLines(lines, chunk, false)) };
  for await (const row of rows) {
    if (includeHeader || rowCount > 0) text += '\n';
    for (let index = 0; index < row.cells.length; index++) {
      if (index > 0) text += ',';
      const cell = row.cells[index];
      const firstField = out !== sink && row.cells.length === 1;
      // See quotesExcelTextField.
      const quoted = excel && index > 0 && quotesExcelTextField(row.cells[0], cell);
      if (cell.storageClass === 'blob') {
        // CSV intentionally exposes only the established placeholder.
        text += '[BLOB]';
      } else if (!needsCellStream(cell)) {
        // Streamed cells are never empty; see the header for why "".
        const encoded = encodeCsvExportCell(cell, excel);
        text += encoded === '' && row.cells.length === 1
          ? '""'
          : firstField ? encodeCsvFirstField(encoded) : quoted ? quotedCsvField(encoded) : encoded;
      } else {
        await emit(out, text, cancellation);
        text = '';
        await writeCsvCell(operations, cell, out, cancellation, firstField, excel, quoted);
      }
    }
    rowCount++;
    sink.rows?.(rowCount);
    if (out !== sink) {
      // The first row ends here; the text it still holds passes the guard whole.
      text = guardCsvInnerLines(lines, text, true);
      out = sink;
    }
    if (text.length >= EXPORT_TEXT_BATCH_UNITS) {
      await emit(sink, text, cancellation);
      text = '';
    }
  }
  await emit(sink, text, cancellation);
  return rowCount;
}

async function writeJsonRows(
  operations: DatabaseOperations,
  rows: AsyncGenerator<ExportRow>,
  columns: readonly string[],
  sink: AsyncExportSink,
  cancellation?: ExportCancellation
): Promise<number> {
  const properties = jsonPropertyIndices(columns);
  const propertyPrefixes = properties.map((property, propertyIndex) => (
    `${propertyIndex > 0 ? ',\n' : ''}    ${JSON.stringify(property.name)}: `
  ));
  let rowCount = 0;
  let text = '[';
  for await (const row of rows) {
    text += rowCount === 0 ? '\n  {\n' : ',\n  {\n';
    for (let propertyIndex = 0; propertyIndex < properties.length; propertyIndex++) {
      text += propertyPrefixes[propertyIndex];
      const cell = row.cells[properties[propertyIndex].index];
      if (!needsCellStream(cell)) {
        text += encodeJsonExportCell(cell);
      } else {
        await emit(sink, text, cancellation);
        text = '';
        await writeJsonCell(operations, cell, sink, cancellation);
      }
    }
    text += '\n  }';
    rowCount++;
    sink.rows?.(rowCount);
    if (text.length >= EXPORT_TEXT_BATCH_UNITS) {
      await emit(sink, text, cancellation);
      text = '';
    }
  }
  text += rowCount === 0 ? ']' : '\n]';
  await emit(sink, text, cancellation);
  return rowCount;
}

async function writeSqlRows(
  operations: DatabaseOperations,
  rows: AsyncGenerator<ExportRow>,
  table: string,
  columns: readonly string[],
  sink: AsyncExportSink,
  includeTableName: boolean,
  cancellation?: ExportCancellation
): Promise<number> {
  const targetTable = includeTableName ? escapeIdentifier(table) : 'table_name';
  const columnList = columns.map(escapeIdentifier).join(', ');
  const statementPrefix = `INSERT INTO ${targetTable} (${columnList}) VALUES (`;
  let rowCount = 0;
  let text = '';
  for await (const row of rows) {
    if (rowCount > 0) text += '\n';
    text += statementPrefix;
    for (let index = 0; index < row.cells.length; index++) {
      if (index > 0) text += ', ';
      const cell = row.cells[index];
      if (!needsCellStream(cell)) {
        text += encodeSqlExportCell(cell);
      } else {
        await emit(sink, text, cancellation);
        text = '';
        await writeSqlCell(operations, cell, sink, cancellation);
      }
    }
    text += ');';
    rowCount++;
    sink.rows?.(rowCount);
    if (text.length >= EXPORT_TEXT_BATCH_UNITS) {
      await emit(sink, text, cancellation);
      text = '';
    }
  }
  await emit(sink, text, cancellation);
  return rowCount;
}

/**
 * Stream one table export through Stage B's snapshot cell windows. Row queries
 * carry only identities, scalar values, bounded TEXT, and TEXT/BLOB metadata;
 * complete large values never enter a row result.
 */
export async function streamTableExport(
  operations: DatabaseOperations,
  table: string,
  requestedColumns: readonly string[],
  options: ExportOptions,
  sink: AsyncExportSink,
  cancellation?: ExportCancellation
): Promise<number> {
  const format = options.format;
  if (!format || !['csv', 'excel', 'json', 'sql'].includes(format)) {
    throw new Error(`Unsupported export format: ${format || 'undefined'}`);
  }
  if (!table) throw new Error('No table specified for export');
  if (!sink || typeof sink.write !== 'function') throw new Error('Export sink is required');
  assertNotCancelled(cancellation);

  // The projection intentionally omits oversized values. Keep every later
  // cell session inside its projection's SQLite snapshot; metadata equality
  // alone cannot detect a same-class, same-length replacement.
  return runReadSnapshot(operations, async snapshotOperations => {
    const resolvedColumns = await resolveColumns(snapshotOperations, table, requestedColumns);
    const columns = format === 'sql'
      ? await withoutGeneratedColumns(snapshotOperations, table, resolvedColumns)
      : resolvedColumns;
    const identity = await resolveIdentity(snapshotOperations, table);
    const textEncoding = await resolveTextEncoding(snapshotOperations);
    const plainTextCells = textEncoding === 'utf-8'
      && await snapshotOperations.prepareCellHelpers?.() === true;
    const selectedRowIds = options.rowIds ?? [];
    const containsPrimaryKeyIds = selectedRowIds.some(isPrimaryKeyRecordId);
    if (containsPrimaryKeyIds && !selectedRowIds.every(isPrimaryKeyRecordId)) {
      throw new Error('Cannot mix rowid and primary-key row identities');
    }
    if (selectedRowIds.length > 0 && !identity) {
      throw new Error(`Cannot export selected rows: ${table} has no stable row identity`);
    }
    if (
      selectedRowIds.length > 0 &&
      identity?.kind === 'primaryKey' &&
      !selectedRowIds.every(isPrimaryKeyRecordId)
    ) {
      throw new Error(`Cannot export selected rows: ${table} requires primary-key identities`);
    }
    if (containsPrimaryKeyIds && identity?.kind !== 'primaryKey') {
      throw new Error(`Cannot export selected rows: ${table} has no declared primary-key identity`);
    }
    const rows = readRows(
      snapshotOperations,
      table,
      columns,
      identity,
      selectedRowIds,
      textEncoding,
      plainTextCells,
      format !== 'csv' && format !== 'excel',
      cancellation
    );

    switch (format) {
      case 'csv':
        return writeCsvRows(
          snapshotOperations,
          rows,
          columns,
          sink,
          options.header ?? true,
          false,
          cancellation
        );
      case 'excel':
        return writeCsvRows(
          snapshotOperations,
          rows,
          columns,
          sink,
          options.header ?? true,
          true,
          cancellation
        );
      case 'json':
        return writeJsonRows(snapshotOperations, rows, columns, sink, cancellation);
      case 'sql':
        return writeSqlRows(
          snapshotOperations,
          rows,
          table,
          columns,
          sink,
          options.includeTableName ?? true,
          cancellation
        );
      default:
        throw new Error(`Unsupported export format: ${format}`);
    }
  });
}
