import type {
  CellStorageClass,
  CellTextEncoding,
  CellValue,
  ColumnDropSnapshot,
  ColumnDropTableState,
  QueryResultSet,
  RecordId,
  StoredCellState,
  TableIdentity
} from './types';
import { parseStoredCellState } from './cell-history';
import { encodeByteFaithfulPrimaryKeyRecordId } from './cell-containment';
import { encodePrimaryKeyRecordId } from './row-identity';
import { qualifyMainCreateIndexSql } from './schema-ddl';
import { escapeIdentifier, escapeMainIdentifier, validateSqlType } from './sql-utils';
import { qualifyMainCreateTriggerSql } from './view-utils';

/**
 * Read the table DDL plus every persistent index/trigger owned by it, each
 * name and definition also as the bytes the file stores, then the table's
 * column names as stored, in their order.
 */
export const COLUMN_DROP_TABLE_STATE_SQL = `
SELECT * FROM (
  SELECT type, name, sql, CAST(type AS BLOB), CAST(name AS BLOB), CAST(sql AS BLOB), NULL AS cid
  FROM main.sqlite_schema
  WHERE (type = 'table' AND name = ?1 COLLATE NOCASE)
     OR (tbl_name = ?2 COLLATE NOCASE
         AND type IN ('index', 'trigger')
         AND sql IS NOT NULL)
  UNION ALL
  SELECT 'column', name, NULL, CAST('column' AS BLOB), CAST(name AS BLOB), NULL, cid
  FROM pragma.pragma_table_xinfo(?1, 'main')
  WHERE hidden <> 1
)
ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 WHEN 'trigger' THEN 2 ELSE 3 END, cid, name`;

/** Bound host memory while comparing the pre/post rebuild violation multiset. */
export const COLUMN_DROP_FOREIGN_KEY_VIOLATION_LIMIT = 4096;
export const COLUMN_DROP_FOREIGN_KEY_VIOLATION_BYTES_LIMIT = 2 * 1024 * 1024;
export const COLUMN_DROP_FOREIGN_KEY_FIELD_BYTES_LIMIT = 64 * 1024;

const COLUMN_DROP_HISTORY_COLUMN_CHUNK_SIZE = 64;
// A { rowId, value } entry, plus its letter in the column's storageClasses.
const COLUMN_DROP_VALUE_ENTRY_STRUCTURAL_BYTES = 30;

const STORAGE_CLASS_CODES: Record<CellStorageClass, string> = {
  null: 'n', integer: 'i', real: 'r', text: 't', blob: 'b'
};
const STORAGE_CLASSES_BY_CODE = new Map(
  Object.entries(STORAGE_CLASS_CODES).map(([storageClass, code]) => [code, storageClass as CellStorageClass])
);

/**
 * A dropped column's cells as executeQuery can return them exactly: the
 * storage class, then INTEGER as decimal text (WebAssembly rounds int64 past
 * 2^53) and TEXT as its stored bytes. Undo restores each cell's class and
 * bytes from these, not the class its JS value would bind as.
 */
export function buildColumnDropValueProjection(column: string): string {
  const escaped = escapeIdentifier(column);
  return (
    `typeof(${escaped}), CASE typeof(${escaped}) WHEN 'text' THEN CAST(${escaped} AS BLOB) ` +
    `WHEN 'integer' THEN CAST(${escaped} AS TEXT) ELSE ${escaped} END`
  );
}

/**
 * One cell from buildColumnDropValueProjection: its class letter and the
 * value history keeps. TEXT stays as its stored bytes, which restore writes
 * back in any database encoding and which cost less undo memory than a string.
 */
export function readColumnDropValue(
  storageClass: unknown,
  raw: unknown,
  context: string
): { code: string; value: CellValue } {
  if (storageClass === 'text') {
    if (!(raw instanceof Uint8Array)) throw new Error(`SQLite returned invalid TEXT bytes for ${context}`);
    return { code: STORAGE_CLASS_CODES.text, value: raw };
  }
  let value = raw;
  if (storageClass === 'integer') {
    if (typeof raw !== 'string' || !/^-?\d+$/.test(raw)) {
      throw new Error(`SQLite returned an invalid integer text for ${context}`);
    }
    const exact = BigInt(raw);
    value = Number.isSafeInteger(Number(exact)) ? Number(exact) : exact;
  }
  const state = parseStoredCellState(storageClass, value, context);
  return { code: STORAGE_CLASS_CODES[state.storageClass], value: state.value };
}

/**
 * The record identity of a row read with buildColumnDropValueProjection per
 * primary-key column. An INTEGER key keeps every digit, and a TEXT key that
 * its decoded string cannot reproduce byte for byte is refused, as editable
 * WITHOUT ROWID identities are, so undo cannot write into another row.
 */
export function columnDropPrimaryKeyRecordId(
  identity: Extract<TableIdentity, { kind: 'primaryKey' }>,
  projected: readonly unknown[],
  textEncoding: CellTextEncoding,
  context: string
): RecordId {
  const values: unknown[] = [];
  const rawText: unknown[] = [];
  identity.columns.forEach((column, index) => {
    const storageClass = projected[index * 2];
    const raw = projected[index * 2 + 1];
    if (storageClass === 'text') {
      if (!(raw instanceof Uint8Array)) throw new Error(`SQLite returned invalid TEXT bytes for ${context}`);
      values.push(new TextDecoder(textEncoding, { ignoreBOM: true }).decode(raw));
      rawText.push(raw);
    } else {
      values.push(readColumnDropValue(storageClass, raw, `${context} key ${column.identifier}`).value);
      rawText.push(undefined);
    }
  });
  return encodeByteFaithfulPrimaryKeyRecordId(identity, [...values, ...rawText], textEncoding, context);
}

/**
 * Each captured cell's exact state, or undefined for history recorded before
 * storage classes were kept, whose values restore as given.
 */
export function columnDropValueStates(column: {
  name: string;
  data: readonly { value: CellValue }[];
  storageClasses?: string;
}): StoredCellState[] | undefined {
  const codes = column.storageClasses;
  if (codes === undefined) return undefined;
  if (typeof codes !== 'string' || codes.length !== column.data.length) {
    throw new Error(`Column-drop history for ${column.name} has inconsistent storage classes`);
  }
  return column.data.map((cell, index) => {
    const storageClass = STORAGE_CLASSES_BY_CODE.get(codes[index]);
    if (!storageClass) throw new Error(`Column-drop history for ${column.name} has an invalid storage class`);
    const rawTextBytes = storageClass === 'text' && cell.value instanceof Uint8Array ? cell.value : undefined;
    return parseStoredCellState(
      storageClass,
      rawTextBytes ? '' : cell.value,
      `dropped column ${column.name}`,
      { rawTextBytes }
    );
  });
}

export interface ColumnDropHistorySizeQuery {
  kind: 'values' | 'identity';
  sql: string;
  params: CellValue[];
}

export interface ColumnDropHistorySizePreflight {
  queries: ColumnDropHistorySizeQuery[];
  primaryKeyStaticIdentityBytes: number;
}

function columnDropValueBytes(column: string): string {
  const escaped = escapeIdentifier(column);
  return (
    `CASE typeof(${escaped}) ` +
    `WHEN 'text' THEN 2 * octet_length(${escaped}) ` +
    `WHEN 'blob' THEN octet_length(${escaped}) ` +
    `WHEN 'integer' THEN 8 WHEN 'real' THEN 8 ELSE 0 END`
  );
}

function primaryKeyDynamicIdentityBytes(column: string): string {
  const escaped = escapeIdentifier(column);
  // The static identity uses an empty TEXT member. These terms conservatively
  // reserve the extra URI-safe JS-string memory for the actual storage class.
  // A TEXT source byte can become three UTF-8 percent triplets after invalid
  // UTF-8 replacement, and every JS character costs two tracker bytes.
  return (
    `CASE typeof(${escaped}) ` +
    `WHEN 'text' THEN 18 * octet_length(${escaped}) ` +
    `WHEN 'blob' THEN 4 * octet_length(${escaped}) ` +
    `WHEN 'integer' THEN 46 WHEN 'real' THEN 48 ELSE 0 END`
  );
}

function aggregateColumnDropHistoryQuery(
  table: string,
  expressions: readonly string[],
  kind: ColumnDropHistorySizeQuery['kind']
): ColumnDropHistorySizeQuery {
  return {
    kind,
    sql:
      `SELECT COUNT(*), COALESCE(SUM(${expressions.join(' + ') || '0'}), 0) ` +
      `FROM ${escapeMainIdentifier(table)}`,
    params: []
  };
}

/** Build bounded-width metadata aggregates; no dropped value or PK value crosses RPC. */
export function buildColumnDropHistorySizePreflight(
  table: string,
  droppedColumns: readonly string[],
  identity: TableIdentity
): ColumnDropHistorySizePreflight {
  const queries: ColumnDropHistorySizeQuery[] = [];
  for (let offset = 0; offset < droppedColumns.length; offset += COLUMN_DROP_HISTORY_COLUMN_CHUNK_SIZE) {
    queries.push(aggregateColumnDropHistoryQuery(
      table,
      droppedColumns
        .slice(offset, offset + COLUMN_DROP_HISTORY_COLUMN_CHUNK_SIZE)
        .map(columnDropValueBytes),
      'values'
    ));
  }

  let primaryKeyStaticIdentityBytes = 0;
  if (identity.kind === 'rowid') {
    queries.push(aggregateColumnDropHistoryQuery(
      table,
      [
        'CASE WHEN rowid BETWEEN -9007199254740991 AND 9007199254740991 ' +
        'THEN 8 ELSE 40 END'
      ],
      'identity'
    ));
  } else {
    const emptyPrimaryKeyIdentity = encodePrimaryKeyRecordId(
      identity.columns,
      identity.columns.map(() => '')
    );
    if (typeof emptyPrimaryKeyIdentity !== 'string') {
      throw new Error('Primary-key identity encoder returned a non-string record ID');
    }
    primaryKeyStaticIdentityBytes = emptyPrimaryKeyIdentity.length * 2;
    for (let offset = 0; offset < identity.columns.length; offset += COLUMN_DROP_HISTORY_COLUMN_CHUNK_SIZE) {
      queries.push(aggregateColumnDropHistoryQuery(
        table,
        identity.columns
          .slice(offset, offset + COLUMN_DROP_HISTORY_COLUMN_CHUNK_SIZE)
          .map(column => primaryKeyDynamicIdentityBytes(column.identifier)),
        'identity'
      ));
    }
  }
  return { queries, primaryKeyStaticIdentityBytes };
}

function safeColumnDropAggregateInteger(value: unknown, label: string): number {
  const normalized = typeof value === 'bigint' ? Number(value) : value;
  if (!Number.isSafeInteger(normalized) || Number(normalized) < 0) {
    throw new Error(`SQLite returned an unsafe ${label} during column-drop undo preflight`);
  }
  return Number(normalized);
}

function checkedColumnDropTotal(values: readonly number[]): number | undefined {
  let total = 0;
  for (const value of values) {
    total += value;
    if (!Number.isSafeInteger(total)) return undefined;
  }
  return total;
}

/** Refuse before the full snapshot SELECT when retained positional undo cannot fit. */
export function assertColumnDropHistoryFitsUndoBudget(input: {
  table: string;
  droppedColumnCount: number;
  preflight: ColumnDropHistorySizePreflight;
  resultRows: readonly (readonly unknown[] | undefined)[];
  maxSnapshotBytes: number;
}): void {
  if (!Number.isSafeInteger(input.maxSnapshotBytes) || input.maxSnapshotBytes < 0) {
    throw new Error('Column-drop undo snapshot budget must be a non-negative safe integer');
  }
  if (input.resultRows.length !== input.preflight.queries.length) {
    throw new Error('SQLite returned incomplete column-drop undo preflight metadata');
  }

  let rowCount: number | undefined;
  let valueBytes = 0;
  let dynamicIdentityBytes = 0;
  let aggregateOverflow = false;
  input.resultRows.forEach((row, index) => {
    if (!row || row.length < 2) {
      throw new Error('SQLite omitted column-drop undo preflight metadata');
    }
    const queryRowCount = safeColumnDropAggregateInteger(row[0], 'row count');
    const bytes = safeColumnDropAggregateInteger(row[1], 'byte count');
    if (rowCount === undefined) rowCount = queryRowCount;
    else if (rowCount !== queryRowCount) {
      throw new Error('SQLite returned inconsistent row counts during column-drop undo preflight');
    }
    if (input.preflight.queries[index].kind === 'values') valueBytes += bytes;
    else dynamicIdentityBytes += bytes;
    if (!Number.isSafeInteger(valueBytes) || !Number.isSafeInteger(dynamicIdentityBytes)) {
      aggregateOverflow = true;
    }
  });

  const rows = rowCount ?? 0;
  const staticIdentityBytes = rows * input.preflight.primaryKeyStaticIdentityBytes;
  const identityBytes = checkedColumnDropTotal([
    staticIdentityBytes,
    dynamicIdentityBytes
  ]);
  const structuralBytes = rows
    * input.droppedColumnCount
    * COLUMN_DROP_VALUE_ENTRY_STRUCTURAL_BYTES;
  const repeatedIdentityBytes = identityBytes === undefined
    ? undefined
    : identityBytes * input.droppedColumnCount;
  const projectedBytes = repeatedIdentityBytes === undefined
    ? undefined
    : checkedColumnDropTotal([valueBytes, repeatedIdentityBytes, structuralBytes]);
  if (
    !Number.isSafeInteger(staticIdentityBytes)
    || !Number.isSafeInteger(structuralBytes)
    || !Number.isSafeInteger(repeatedIdentityBytes)
    || aggregateOverflow
    || projectedBytes === undefined
    || projectedBytes > input.maxSnapshotBytes
  ) {
    throw new Error(
      `Column-drop undo snapshot exceeds the ${input.maxSnapshotBytes}-byte memory budget; ` +
      'drop fewer columns or rows, or increase sqliteExplorer.maxUndoMemory.'
    );
  }
}

export type ColumnDropForeignKeyBaseline = ReadonlyMap<string, number>;

type NormalizedForeignKeyViolation = readonly [string, string | null, string, string];

function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xD800 && code <= 0xDBFF && index + 1 < value.length) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xDC00 && next <= 0xDFFF) {
        bytes += 4;
        index++;
      } else bytes += 3;
    } else bytes += 3;
  }
  return bytes;
}

function exactIntegerText(value: unknown): string | null | undefined {
  if (value === null) return null;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  if (typeof value === 'string' && /^-?(?:0|[1-9]\d*)$/.test(value)) return value;
  return undefined;
}

/** Normalize an actual PRAGMA row without lossy unsafe-integer conversion. */
export function normalizeColumnDropForeignKeyViolation(
  table: string,
  row: readonly unknown[]
): NormalizedForeignKeyViolation {
  const rowid = exactIntegerText(row[1]);
  const fkid = exactIntegerText(row[3]);
  if (
    row.length !== 4
    || typeof row[0] !== 'string'
    || rowid === undefined
    || typeof row[2] !== 'string'
    || fkid === undefined
    || fkid === null
  ) {
    throw new Error(`Invalid foreign-key check row while undoing column drop on ${table}`);
  }
  return [row[0], rowid, row[2], fkid];
}

/** Measure before retaining/serializing a tuple so the count cap is also byte-bounded. */
export function columnDropForeignKeyViolationBytes(
  table: string,
  row: readonly unknown[]
): number {
  const normalized = normalizeColumnDropForeignKeyViolation(table, row);
  const fields = normalized.filter((value): value is string => value !== null);
  const fieldBytes = fields.map(utf8ByteLength);
  if (fieldBytes.some(bytes => bytes > COLUMN_DROP_FOREIGN_KEY_FIELD_BYTES_LIMIT)) {
    throw new Error(
      `Cannot undo column drop on ${table}: a foreign-key violation field exceeds the safety bound`
    );
  }
  return fieldBytes.reduce((total, bytes) => total + bytes, 0) + 32;
}

function foreignKeyViolationKey(table: string, row: readonly unknown[]): string {
  return JSON.stringify(normalizeColumnDropForeignKeyViolation(table, row));
}

/** Capture an exact, bounded multiset before the rebuild mutates any schema. */
export function captureColumnDropForeignKeyBaseline(
  table: string,
  rows: readonly (readonly unknown[])[]
): ColumnDropForeignKeyBaseline {
  if (rows.length > COLUMN_DROP_FOREIGN_KEY_VIOLATION_LIMIT) {
    throw new Error(
      `Cannot undo column drop on ${table}: more than ` +
      `${COLUMN_DROP_FOREIGN_KEY_VIOLATION_LIMIT} pre-existing foreign-key violations ` +
      `cannot be compared within the safety bound`
    );
  }
  const counts = new Map<string, number>();
  let aggregateBytes = 0;
  for (const row of rows) {
    aggregateBytes += columnDropForeignKeyViolationBytes(table, row);
    if (aggregateBytes > COLUMN_DROP_FOREIGN_KEY_VIOLATION_BYTES_LIMIT) {
      throw new Error(
        `Cannot undo column drop on ${table}: pre-existing foreign-key violations ` +
        `exceed the byte safety bound`
      );
    }
    const key = foreignKeyViolationKey(table, row);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

/** Reject only tuples whose post-rebuild multiplicity exceeds the baseline. */
export function assertNoNewColumnDropForeignKeyViolations(
  table: string,
  baseline: ColumnDropForeignKeyBaseline,
  rows: readonly (readonly unknown[])[]
): void {
  if (rows.length > COLUMN_DROP_FOREIGN_KEY_VIOLATION_LIMIT) {
    throw new Error(`Foreign-key check found new violations while undoing column drop on ${table}`);
  }
  const remaining = new Map(baseline);
  let aggregateBytes = 0;
  for (const row of rows) {
    aggregateBytes += columnDropForeignKeyViolationBytes(table, row);
    if (aggregateBytes > COLUMN_DROP_FOREIGN_KEY_VIOLATION_BYTES_LIMIT) {
      throw new Error(`Foreign-key check found new violations while undoing column drop on ${table}`);
    }
    const key = foreignKeyViolationKey(table, row);
    const count = remaining.get(key) ?? 0;
    if (count === 0) {
      throw new Error(`Foreign-key check found new violations while undoing column drop on ${table}`);
    }
    if (count === 1) remaining.delete(key);
    else remaining.set(key, count - 1);
  }
}

export type ColumnDropStatementExecutor = (
  sql: string
) => void | Promise<void>;

/**
 * Run SQLite's schema-aware DROP COLUMN statements in dependency-first order.
 * The caller owns the surrounding savepoint because rollback APIs differ by
 * engine; keeping statement construction here prevents demo/desktop drift.
 */
export async function executeSchemaPreservingColumnDrop(
  table: string,
  columns: readonly string[],
  dropDependentIndexes: readonly string[] | undefined,
  execute: ColumnDropStatementExecutor
): Promise<void> {
  const escapedMainTable = `main.${escapeIdentifier(table)}`;
  for (const indexName of dropDependentIndexes ?? []) {
    await execute(`DROP INDEX IF EXISTS main.${escapeIdentifier(indexName)}`);
  }

  for (const column of columns) {
    await execute(
      `ALTER TABLE ${escapedMainTable} DROP COLUMN ${escapeIdentifier(column)}`
    );
  }
}

/** Map SQLite catalog rows into the serializable state kept in undo history. */
export function mapColumnDropTableState(
  table: string,
  columns: readonly string[],
  identity: TableIdentity,
  rows: readonly (readonly unknown[])[],
  generatedColumns: readonly string[] = [],
  dataVersion?: number
): ColumnDropTableState {
  if (dataVersion !== undefined && (!Number.isSafeInteger(dataVersion) || dataVersion < 0)) {
    throw new Error(`Unable to capture the data version for ${table}`);
  }
  // A name or definition as the file stores it, when the row carries its
  // bytes: undo rebuilds the table from this text and these names, so they
  // do not depend on how an engine decodes the text it returns.
  const stored = (row: readonly unknown[], index: 1 | 2): unknown => (
    row[3] instanceof Uint8Array && row[index + 3] instanceof Uint8Array
      ? storedText(row[index + 3], row[3] as Uint8Array, false)
      : row[index]
  );
  // The column names as stored: an engine reads a name that is not valid
  // UTF-8 with U+FFFD in place of its bytes, and undo has to name the column
  // it had. Both lists are in column order; every name that is valid text
  // must be the same in both, or no name is replaced.
  const storedNames = new Map<string, string>();
  const columnNames = rows.filter(row => row[0] === 'column').map(row => stored(row, 1));
  if (
    columnNames.length === columns.length
    && columnNames.every((name, index) => typeof name === 'string' && (name === columns[index] || hasStoredBytes(name)))
  ) {
    columnNames.forEach((name, index) => {
      if (name !== columns[index]) storedNames.set(columns[index], name as string);
    });
  }
  const storedName = (column: string) => storedNames.get(column) ?? column;
  columns = columns.map(storedName);
  generatedColumns = generatedColumns.map(storedName);
  if (identity.kind === 'primaryKey' && identity.columns.some(column => storedNames.has(column.identifier))) {
    identity = {
      ...identity,
      columns: identity.columns.map(column => ({ ...column, identifier: storedName(column.identifier) }))
    };
  }
  const tableRows = rows.filter(row => row[0] === 'table');
  const tableSql = tableRows.length === 1 ? stored(tableRows[0], 2) : undefined;
  if (
    tableRows.length !== 1
    || tableRows[0][1] !== table
    || typeof tableSql !== 'string'
  ) {
    throw new Error(`Unable to capture the table definition for ${table}`);
  }

  const schemaObjects = rows
    .filter(row => row[0] === 'index' || row[0] === 'trigger')
    .map(row => {
      const identifier = stored(row, 1);
      const sql = stored(row, 2);
      if (typeof identifier !== 'string' || typeof sql !== 'string') {
        throw new Error(`Unable to capture a schema object for ${table}`);
      }
      return {
        type: row[0] as 'index' | 'trigger',
        identifier,
        sql
      };
    });

  return {
    tableSql,
    columns: [...columns],
    ...(generatedColumns.length > 0
      ? { generatedColumns: [...generatedColumns] }
      : {}),
    ...(dataVersion !== undefined ? { dataVersion } : {}),
    identity,
    schemaObjects
  };
}

function sameIdentity(left: TableIdentity, right: TableIdentity): boolean {
  if (left.kind !== right.kind) return false;
  if (left.kind === 'rowid' || right.kind === 'rowid') return true;
  return left.columns.length === right.columns.length
    && left.columns.every((column, index) => {
      const other = right.columns[index];
      return column.identifier === other.identifier
        && column.declaredType === other.declaredType
        && column.position === other.position;
    });
}

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length
    && left.every((value, index) => value === right[index]);
}

function sameSchemaObjects(
  left: ColumnDropTableState['schemaObjects'],
  right: ColumnDropTableState['schemaObjects']
): boolean {
  return left.length === right.length
    && left.every((object, index) => {
      const other = right[index];
      return object.type === other.type
        && object.identifier === other.identifier
        && storedDefinition(object.sql) === storedDefinition(other.sql);
    });
}

/** Refuse a destructive history transition when its recorded schema is stale. */
export function assertTableSchemaStateCurrent(
  table: string,
  expected: ColumnDropTableState,
  current: ColumnDropTableState,
  action: string,
  changedWhen: string
): void {
  if (expected.dataVersion !== undefined && expected.dataVersion !== current.dataVersion) {
    throw new Error(
      `Cannot ${action} on ${table}: database content changed ${changedWhen}`
    );
  }
  if (
    storedDefinition(expected.tableSql) !== storedDefinition(current.tableSql)
    || !sameStrings(expected.columns, current.columns)
    || !sameStrings(expected.generatedColumns ?? [], current.generatedColumns ?? [])
    || !sameIdentity(expected.identity, current.identity)
    || !sameSchemaObjects(expected.schemaObjects, current.schemaObjects)
  ) {
    throw new Error(
      `Cannot ${action} on ${table}: the table schema changed ${changedWhen}`
    );
  }
}

/** Refuse to overwrite schema that no longer matches the recorded post-drop state. */
export function assertColumnDropTableStateCurrent(
  table: string,
  expected: ColumnDropTableState,
  current: ColumnDropTableState
): void {
  assertTableSchemaStateCurrent(
    table,
    expected,
    current,
    'undo column drop',
    'after the column was dropped'
  );
}

export interface ColumnDropRestorePlan {
  stageColumns: string[];
  dropCurrentSchemaObjects: string[];
  renameCurrentTable: string;
  createOriginalTable: string;
  copyRows: string;
  dropStagingTable: string;
  restoreSchemaObjects: string[];
}

function validateState(state: ColumnDropTableState, label: string): void {
  if (typeof state.tableSql !== 'string' || state.tableSql.trim() === '') {
    throw new Error(`Invalid ${label} column-drop table SQL`);
  }
  if (!Array.isArray(state.columns) || state.columns.length === 0) {
    throw new Error(`Invalid ${label} column-drop columns`);
  }
  if (state.dataVersion !== undefined
      && (!Number.isSafeInteger(state.dataVersion) || state.dataVersion < 0)) {
    throw new Error(`Invalid ${label} column-drop data version`);
  }
  const columnNames = new Set<string>();
  for (const column of state.columns) {
    if (typeof column !== 'string' || column === '' || columnNames.has(column)) {
      throw new Error(`Invalid ${label} column-drop column: ${String(column)}`);
    }
    columnNames.add(column);
  }
  const generatedNames = new Set<string>();
  for (const column of state.generatedColumns ?? []) {
    if (
      typeof column !== 'string'
      || !columnNames.has(column)
      || generatedNames.has(column)
    ) {
      throw new Error(`Invalid ${label} generated column: ${String(column)}`);
    }
    generatedNames.add(column);
  }
  if (!state.identity || (state.identity.kind !== 'rowid' && state.identity.kind !== 'primaryKey')) {
    throw new Error(`Invalid ${label} column-drop identity`);
  }
  if (state.statistics !== undefined && !(Array.isArray(state.statistics) && state.statistics.every(isStatisticsRow))) {
    throw new Error(`Invalid ${label} column-drop statistics`);
  }
  if (state.recomputeStatistics !== undefined && (state.recomputeStatistics !== true || state.statistics !== undefined)) {
    throw new Error(`Invalid ${label} column-drop statistics`);
  }
  if (state.identity.kind === 'primaryKey' && state.identity.columns.length === 0) {
    throw new Error(`Invalid ${label} column-drop primary key`);
  }
  const objectNames = new Set<string>();
  for (const object of state.schemaObjects) {
    const key = `${object.type}\0${object.identifier}`;
    if (
      (object.type !== 'index' && object.type !== 'trigger')
      || typeof object.identifier !== 'string'
      || object.identifier === ''
      || typeof object.sql !== 'string'
      || object.sql.trim() === ''
      || objectNames.has(key)
    ) {
      throw new Error(`Invalid ${label} column-drop schema object`);
    }
    objectNames.add(key);
  }
}

// A declared type SQLite reads back as itself when it is written bare: ASCII
// words separated by ASCII whitespace, then at most one size of one or two
// whole numbers. Other whitespace, a word that does not start with a letter
// and any other punctuation are written quoted.
const PLAIN_COLUMN_TYPE =
  /^[A-Za-z_]\w*(?:[ \t\n\f\r]+[A-Za-z_]\w*)*(?:[ \t\n\f\r]*\([ \t\n\f\r]*\d+[ \t\n\f\r]*(?:,[ \t\n\f\r]*\d+[ \t\n\f\r]*)?\))?$/;
// SQLite's keywords that are never part of a type name: a column definition
// ends its type before one, and the ones that start a column constraint would
// add that constraint. Every other keyword reads as a word of the type.
const NOT_A_TYPE_WORD =
  /\b(?:ADD|ALL|ALTER|AND|AS|AUTOINCREMENT|BETWEEN|CASE|CHECK|COLLATE|COMMIT|CONSTRAINT|CREATE|CROSS|DEFAULT|DEFERRABLE|DELETE|DISTINCT|DROP|ELSE|ESCAPE|EXCEPT|EXISTS|FOREIGN|FROM|FULL|GROUP|HAVING|IN|INDEX|INDEXED|INNER|INSERT|INTERSECT|INTO|IS|ISNULL|JOIN|LEFT|LIMIT|NATURAL|NOT|NOTHING|NOTNULL|NULL|ON|OR|ORDER|OUTER|PRIMARY|REFERENCES|RETURNING|RIGHT|SELECT|SET|TABLE|THEN|TO|TRANSACTION|UNION|UNIQUE|UPDATE|USING|VALUES|WHEN|WHERE)\b/i;

/**
 * The declared type of a column that undo adds back, as SQL. A plain type
 * name is written as recorded. Any other type is written as one quoted name,
 * which SQLite reads back as the same type: one it would read otherwise bare
 * (a keyword, other punctuation, a type of 16 bytes or more that ends in
 * "always", which SQLite shortens) and one the type check refuses.
 */
export function restoredColumnTypeSql(type: string): string {
  if (typeof type !== 'string' || type === '') validateSqlType(type);
  if (
    !PLAIN_COLUMN_TYPE.test(type)
    || NOT_A_TYPE_WORD.test(type)
    || (type.length >= 16 && /always$/i.test(type))
  ) {
    return escapeIdentifier(type);
  }
  validateSqlType(type);
  return type;
}

/** The table's rows of sqlite_schema, in one pass over it, as the bytes the file stores. */
export const COLUMN_DROP_TABLE_TEXT_SQL =
  "SELECT CAST(type AS BLOB), CAST(name AS BLOB), CAST(sql AS BLOB) FROM main.sqlite_schema WHERE (type = 'table' AND name = ? COLLATE NOCASE) OR (tbl_name = ? COLLATE NOCASE AND type IN ('index', 'trigger') AND sql IS NOT NULL)";

/**
 * Stored bytes as text in the database encoding, read from an ASCII sample
 * stored in it. UTF-8 keeps every byte (storedTextFromUtf8). UTF-16 text
 * that is not valid is undefined, or with `fatal` false has U+FFFD in place.
 */
function storedText(bytes: unknown, sample: Uint8Array, fatal = true): string | undefined {
  if (!(bytes instanceof Uint8Array)) return undefined;
  // The sample is ASCII, so a 0 byte shows UTF-16, first in big-endian order.
  if (sample[0] === 0 || sample[1] === 0) {
    const units = bytes;
    if (sample[0] === 0) bytes = units.map((_, i) => units[i ^ 1]);
    try {
      return new TextDecoder('utf-16le', { fatal, ignoreBOM: true }).decode(bytes as Uint8Array);
    } catch {
      return undefined;
    }
  }
  return storedTextFromUtf8(bytes as Uint8Array);
}

const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/**
 * UTF-8 bytes as a string that keeps every byte: valid UTF-8 as its
 * characters, and each other byte b, which is 0x80 or more, as the lone
 * surrogate U+DC00 + b. Valid UTF-8 never decodes to a surrogate, so the two
 * cannot be confused (storedTextBytes gives the bytes back).
 */
export function storedTextFromUtf8(bytes: Uint8Array): string {
  try {
    return strictUtf8.decode(bytes);
  } catch { /* some bytes are not UTF-8: decode them one by one below */ }
  let text = '';
  for (let at = 0; at < bytes.length;) {
    const lead = bytes[at];
    const length = lead < 0x80 ? 1 : lead >= 0xc2 && lead <= 0xdf ? 2 : lead >= 0xe0 && lead <= 0xef ? 3 : lead >= 0xf0 && lead <= 0xf4 ? 4 : 0;
    let point = length === 1 ? lead : lead & (0xff >> (length + 1));
    let valid = length > 0 && at + length <= bytes.length;
    for (let next = 1; valid && next < length; next++) {
      valid = (bytes[at + next] & 0xc0) === 0x80;
      point = (point << 6) | (bytes[at + next] & 0x3f);
    }
    // No overlong form, no surrogate, nothing past U+10FFFF.
    if (valid && length > 1) {
      valid = point >= [0, 0, 0x80, 0x800, 0x10000][length] && point <= 0x10ffff && (point < 0xd800 || point > 0xdfff);
    }
    if (valid) {
      text += String.fromCodePoint(point);
      at += length;
    } else {
      text += String.fromCharCode(0xdc00 + lead);
      at++;
    }
  }
  return text;
}

/** Whether a string from storedTextFromUtf8 holds a byte that is not UTF-8. */
export function hasStoredBytes(text: string): boolean {
  return /(?<![\uD800-\uDBFF])[\uDC80-\uDCFF]/.test(text);
}

/** The UTF-8 bytes a string from storedTextFromUtf8 was read from. */
export function storedTextBytes(text: string): Uint8Array {
  const bytes: number[] = [];
  for (let at = 0; at < text.length; at++) {
    const point = text.codePointAt(at)!;
    if (point > 0xffff) {
      bytes.push(0xf0 | (point >> 18), 0x80 | ((point >> 12) & 0x3f), 0x80 | ((point >> 6) & 0x3f), 0x80 | (point & 0x3f));
      at++;
    } else if (point >= 0xdc80 && point <= 0xdcff) {
      bytes.push(point - 0xdc00);
    } else if (point < 0x80) {
      bytes.push(point);
    } else if (point < 0x800) {
      bytes.push(0xc0 | (point >> 6), 0x80 | (point & 0x3f));
    } else {
      // A lone surrogate other than a kept byte is written as three bytes,
      // as both engines write it.
      bytes.push(0xe0 | (point >> 12), 0x80 | ((point >> 6) & 0x3f), 0x80 | (point & 0x3f));
    }
  }
  return Uint8Array.from(bytes);
}

/**
 * Refuse a column drop or its undo when the table's rows (COLUMN_DROP_TABLE_TEXT_SQL)
 * are not valid text in a UTF-16 file (UTF-8 keeps every byte, see
 * storedTextFromUtf8), or are not the table and the objects the state holds:
 * undo rebuilds the table from the state's text.
 */
export function assertColumnDropTableTextExact(
  table: string,
  state: ColumnDropTableState,
  rows: readonly (readonly unknown[])[],
  action: string
): void {
  const expected = new Map<string, string>(state.schemaObjects.map(object => [`${object.type}\0${object.identifier}`, object.sql]));
  expected.set(`table\0${table}`, state.tableSql);
  const exact = rows.length === expected.size && rows.every(([type, storedName, storedSql]) => {
    if (!(type instanceof Uint8Array)) return false;
    const name = storedText(storedName, type);
    const sql = storedText(storedSql, type);
    const key = `${storedText(type, type)}\0${name}`;
    const matches = name !== undefined && sql !== undefined && expected.get(key) === sql;
    expected.delete(key);
    return matches;
  });
  if (!exact) {
    throw new Error(`Cannot ${action} on ${table}: its schema cannot be read back exactly`);
  }
}

// SQLite's tokenizer, as far as the head and the end of a stored CREATE
// statement need it: spaces, comments (an unterminated one runs to the end),
// quoted names and strings.
const SQL_SPACE = /[\t\n\v\f\r ]/;
function skipTrivia(sql: string, at: number): number {
  for (;;) {
    if (SQL_SPACE.test(sql[at] ?? '')) at++;
    else if (sql.startsWith('--', at)) at = sql.indexOf('\n', at) < 0 ? sql.length : sql.indexOf('\n', at) + 1;
    else if (sql.startsWith('/*', at)) at = sql.indexOf('*/', at + 2) < 0 ? sql.length : sql.indexOf('*/', at + 2) + 2;
    else return at;
  }
}
function tokenEnd(sql: string, at: number): number {
  const close = ({ '"': '"', '`': '`', "'": "'", '[': ']' } as Record<string, string>)[sql[at]];
  if (close) {
    for (let index = at + 1; index < sql.length; index++) {
      if (sql[index] === close) {
        if (close === ']' || sql[index + 1] !== close) return index + 1;
        index++;
      }
    }
    return sql.length;
  }
  let end = at;
  while (end < sql.length && /[\w$\u0080-\uffff]/.test(sql[end])) end++;
  return end > at ? end : at + 1;
}

/**
 * A stored CREATE TABLE, INDEX or TRIGGER read as SQLite reads it, up to a
 * NUL: the prefix SQLite writes for it, where its unqualified name starts,
 * and where its last token other than a semicolon ends.
 */
function storedParts(sql: string): { text: string; kind: string; prefix: string; nameAt: number; end: number } | undefined {
  const text = sql.split('\0', 1)[0];
  const tokens: Array<{ at: number; word: string }> = [];
  let end = 0;
  for (let at = skipTrivia(text, 0); at < text.length; at = skipTrivia(text, at)) {
    const next = tokenEnd(text, at);
    if (tokens.length < 9) tokens.push({ at, word: text.slice(at, next).toUpperCase() });
    if (text[at] !== ';') end = next;
    at = next;
  }
  let index = tokens[0]?.word === 'CREATE' ? 1 : 0;
  if (index === 0) return undefined;
  if (tokens[index]?.word === 'TEMP' || tokens[index]?.word === 'TEMPORARY') index++;
  const unique = tokens[index]?.word === 'UNIQUE';
  if (unique) index++;
  const kind = tokens[index++]?.word ?? '';
  if (kind !== 'INDEX' && (unique || (kind !== 'TABLE' && kind !== 'TRIGGER'))) return undefined;
  if (tokens[index]?.word === 'IF') index += 3;
  if (tokens[index + 1]?.word === '.') index += 2;
  const name = tokens[index];
  if (!name || /^[(.;]$/.test(name.word)) return undefined;
  return { text, kind, prefix: `CREATE ${unique ? 'UNIQUE ' : ''}${kind} `, nameAt: name.at, end };
}

const utf8Length = (text: string) => new TextEncoder().encode(text).length;

/**
 * The definition SQLite would store for a stored CREATE statement: its
 * prefix, then the statement from the unqualified name to its last token.
 * Two texts with the same form define the same object. A table whose name
 * does not start 13 bytes in, where SQLite's own text puts it, keeps its
 * text: ALTER TABLE edits it at offsets that assume that place.
 */
function storedDefinition(sql: string): string {
  const parts = storedParts(sql);
  if (!parts || (parts.kind === 'TABLE' && utf8Length(parts.text.slice(0, parts.nameAt)) !== 13)) return sql;
  return parts.prefix + parts.text.slice(parts.nameAt, parts.end);
}

/**
 * Refuse a column drop on a table whose stored definition does not have its
 * name 13 bytes in: SQLite's ALTER TABLE edits the stored text at offsets
 * that assume it, and would change other bytes than it means to.
 */
export function assertColumnDropTableAlterable(table: string, tableSql: string): void {
  const parts = storedParts(tableSql);
  if (parts?.kind === 'TABLE' && utf8Length(parts.text.slice(0, parts.nameAt)) !== 13) {
    throw new Error(`Cannot delete columns on ${table}: its stored definition is not in the form SQLite writes`);
  }
}

/** Whether the database has a sqlite_stat1 table. */
export const STATISTICS_TABLE_SQL = "SELECT 1 FROM main.sqlite_schema WHERE type = 'table' AND name = 'sqlite_stat1'";

/**
 * The table's sqlite_stat1 rows, which undo's rebuild removes with the
 * table's indexes. Rows of ANALYZE's shape whose text fits `maxBytes` are
 * kept as they are; other rows are read by no one, and undo has ANALYZE
 * compute the table's statistics again ('recompute').
 */
export async function readColumnDropStatistics(
  ops: { executeQuery(sql: string, params?: CellValue[]): Promise<QueryResultSet[]> },
  table: string,
  maxBytes: number
): Promise<ColumnDropTableState['statistics'] | 'recompute'> {
  const present = await ops.executeQuery(STATISTICS_TABLE_SQL);
  if (!present[0]?.rows.length) return undefined;
  // Measured before any row is read: count, stored bytes, and rows of
  // another shape than ANALYZE writes.
  const [count, bytes, other] = (await ops.executeQuery(
    "SELECT count(*), coalesce(sum(octet_length(tbl) + coalesce(octet_length(idx), 0) + octet_length(stat)), 0), " +
    "coalesce(sum(typeof(tbl) <> 'text' OR typeof(idx) NOT IN ('text', 'null') OR typeof(stat) <> 'text'), 0) " +
    'FROM main.sqlite_stat1 WHERE tbl = ? COLLATE NOCASE',
    [table]
  ))[0]?.rows[0] ?? [0, 0, 0];
  if (Number(count) === 0) return undefined;
  // A JS string holds up to two bytes per stored byte.
  if (Number(other) !== 0 || !(Number(bytes) * 2 <= maxBytes)) return 'recompute';
  // An index name as the file stores it (storedText), as undo names the index.
  const rows = ((await ops.executeQuery(
    "SELECT tbl, idx, stat, CAST(idx AS BLOB), CAST('idx' AS BLOB) FROM main.sqlite_stat1 WHERE tbl = ? COLLATE NOCASE",
    [table]
  ))[0]?.rows ?? []).map(([tbl, idx, stat, bytes, sample]) => [
    tbl,
    bytes instanceof Uint8Array && sample instanceof Uint8Array ? storedText(bytes, sample, false) ?? idx : idx,
    stat
  ]);
  return rows.every(isStatisticsRow) ? rows as ColumnDropTableState['statistics'] : 'recompute';
}

function isStatisticsRow(row: unknown): boolean {
  return Array.isArray(row) && row.length === 3 && typeof row[0] === 'string'
    && (row[1] === null || typeof row[1] === 'string') && typeof row[2] === 'string';
}

/**
 * The first block of 128 private-use characters (U+E000 to U+F8FF) that no
 * name or definition in the schema uses: undo writes kept bytes as these.
 */
export const COLUMN_DROP_STORED_TEXT_BLOCK_SQL = `
WITH RECURSIVE block(base) AS (SELECT 57344 UNION ALL SELECT base + 128 FROM block WHERE base < 63616)
SELECT base FROM block WHERE NOT EXISTS (
  SELECT 1 FROM (SELECT name, sql FROM main.sqlite_schema UNION ALL SELECT name, sql FROM temp.sqlite_schema)
  WHERE coalesce(name, '') || ' ' || coalesce(sql, '') GLOB '*[' || char(base) || '-' || char(base + 127) || ']*'
) LIMIT 1`;

/** A string from storedTextFromUtf8 with each kept byte as a character from the block at `base`. */
function compilableStoredText(text: string, base: number): string {
  return text.replace(/(?<![\uD800-\uDBFF])[\uDC80-\uDCFF]/g, unit => String.fromCharCode(base + unit.charCodeAt(0) - 0xdc80));
}

/** A name or definition as a parameter: its bytes when it keeps any (bound through CAST(? AS TEXT)). */
function storedTextParam(text: string): CellValue {
  return hasStoredBytes(text) ? storedTextBytes(text) : text;
}

function compilableState(state: ColumnDropTableState, compilable: (text: string) => string): ColumnDropTableState {
  return {
    ...state,
    tableSql: compilable(state.tableSql),
    columns: state.columns.map(compilable),
    ...(state.generatedColumns ? { generatedColumns: state.generatedColumns.map(compilable) } : {}),
    identity: state.identity.kind === 'primaryKey'
      ? { ...state.identity, columns: state.identity.columns.map(column => ({ ...column, identifier: compilable(column.identifier) })) }
      : state.identity,
    schemaObjects: state.schemaObjects.map(object => ({
      ...object,
      identifier: compilable(object.identifier),
      sql: compilable(object.sql)
    }))
  };
}

function stateKeepsBytes(state: ColumnDropTableState): boolean {
  return [state.tableSql, ...state.columns, ...state.schemaObjects.flatMap(object => [object.identifier, object.sql])].some(hasStoredBytes);
}

/** Whether a column-drop undo needs columnDropStoredTextRestore. */
export function columnDropKeepsStoredText(
  deletedColumns: readonly { name: string }[],
  snapshot: ColumnDropSnapshot
): boolean {
  return stateKeepsBytes(snapshot.before) || stateKeepsBytes(snapshot.after) || deletedColumns.some(column => hasStoredBytes(column.name));
}

/**
 * How an undo restores a table whose schema text holds bytes that are not
 * UTF-8, which no SQL text an engine passes to SQLite can carry: the table's
 * rows of sqlite_schema are given the same text with those bytes as other
 * characters (`enter`, under PRAGMA writable_schema; the tokenizer reads
 * both as name characters), the restore runs on that text, and `leave`
 * writes the rows back as the file had them, from their bytes. The indexes
 * are then rebuilt and the generated columns computed again, from that text.
 */
export interface ColumnDropStoredTextRestore {
  snapshot: ColumnDropSnapshot;
  deletedColumns: Array<{ name: string; type: string }>;
  enter: Array<[string, CellValue[]]>;
  leave: Array<[string, CellValue[]]>;
}

/**
 * `block` is COLUMN_DROP_STORED_TEXT_BLOCK_SQL's answer, read before the undo,
 * so the characters the restore compiles name nothing else. A name that takes
 * one of them meanwhile makes the undo fail and change nothing.
 */
export function columnDropStoredTextRestore<C extends { name: string; type: string }>(
  table: string,
  deletedColumns: readonly C[],
  snapshot: ColumnDropSnapshot,
  block: unknown
): ColumnDropStoredTextRestore & { deletedColumns: C[] } {
  const base = Number(block);
  if (!Number.isSafeInteger(base) || base < 0xe000 || base > 0xf880 || base % 128 !== 0) {
    throw new Error(`Cannot undo column drop on ${table}: the schema uses every character the undo could write its text with`);
  }
  const compilable = (text: string) => compilableStoredText(text, base);
  const writable = 'PRAGMA writable_schema = ON';
  const reset = 'PRAGMA writable_schema = RESET';
  const tableRow = "type = 'table' AND name = ? COLLATE NOCASE";
  const enter: Array<[string, CellValue[]]> = [[writable, []]];
  if (hasStoredBytes(snapshot.after.tableSql)) {
    enter.push([`UPDATE main.sqlite_schema SET sql = ? WHERE ${tableRow}`, [compilable(snapshot.after.tableSql), table]]);
  }
  for (const object of snapshot.after.schemaObjects) {
    if (!hasStoredBytes(object.identifier) && !hasStoredBytes(object.sql)) continue;
    enter.push([
      'UPDATE main.sqlite_schema SET name = ?, sql = ? WHERE type = ? AND name = CAST(? AS TEXT)',
      [compilable(object.identifier), compilable(object.sql), object.type, storedTextParam(object.identifier)]
    ]);
  }
  enter.push([reset, []]);

  // STORED generated columns hold values computed from the restore's text;
  // an UPDATE of every row computes them again. The table's triggers are
  // out of the schema while it runs.
  const { before } = snapshot;
  const recompute = (before.generatedColumns?.length ?? 0) > 0 && hasStoredBytes(before.tableSql);
  const triggers = before.schemaObjects.filter(object => object.type === 'trigger');
  const leave: Array<[string, CellValue[]]> = [[writable, []]];
  if (recompute) {
    for (const trigger of triggers) {
      leave.push(["DELETE FROM main.sqlite_schema WHERE type = 'trigger' AND name = ?", [compilable(trigger.identifier)]]);
    }
  }
  if (hasStoredBytes(before.tableSql)) {
    leave.push([`UPDATE main.sqlite_schema SET sql = CAST(? AS TEXT) WHERE ${tableRow}`, [storedTextBytes(before.tableSql), table]]);
  }
  for (const object of before.schemaObjects) {
    if (recompute && object.type === 'trigger') continue;
    if (!hasStoredBytes(object.identifier) && !hasStoredBytes(object.sql)) continue;
    leave.push([
      'UPDATE main.sqlite_schema SET name = CAST(? AS TEXT), sql = CAST(? AS TEXT) WHERE type = ? AND name = ?',
      [storedTextParam(object.identifier), storedTextParam(object.sql), object.type, compilable(object.identifier)]
    ]);
  }
  leave.push([reset, []]);
  if (recompute) {
    const escapedTable = escapeMainIdentifier(table);
    if (before.identity.kind === 'rowid') {
      const taken = new Set(before.columns.map(column => column.toLowerCase()));
      const alias = ['rowid', '_rowid_', 'oid'].find(name => !taken.has(name));
      if (!alias) throw new Error(`Cannot undo column drop on ${table}: no name reaches its rowid`);
      leave.push([`UPDATE ${escapedTable} SET ${alias} = ${alias}`, []]);
    } else {
      // Every column by its place: the names are the file's own bytes again.
      const generated = new Set(before.generatedColumns);
      const places = before.columns.map((_, index) => `c${index}`);
      const stored = places.filter((_, index) => !generated.has(before.columns[index]));
      leave.push([
        `WITH s(${places.join(', ')}) AS (SELECT * FROM ${escapedTable}) INSERT OR REPLACE INTO ${escapedTable} SELECT ${stored.join(', ')} FROM s`,
        []
      ]);
    }
    leave.push([writable, []]);
    for (const trigger of triggers) {
      leave.push([
        `INSERT INTO main.sqlite_schema (type, name, tbl_name, rootpage, sql) SELECT 'trigger', CAST(? AS TEXT), name, 0, CAST(? AS TEXT) FROM main.sqlite_schema WHERE ${tableRow}`,
        [storedTextParam(trigger.identifier), storedTextParam(trigger.sql), table]
      ]);
    }
    leave.push([reset, []]);
  }
  leave.push([`REINDEX ${escapeMainIdentifier(table)}`, []]);
  return {
    snapshot: { ...snapshot, before: compilableState(snapshot.before, compilable), after: compilableState(snapshot.after, compilable) },
    deletedColumns: deletedColumns.map(column => ({ ...column, name: compilable(column.name) })),
    enter,
    leave
  };
}

/**
 * A stored definition as one statement to run: SQLite reads it up to a NUL,
 * and a stored text may end in its own semicolon (nothing may follow that
 * semicolon in a schema SQLite opens). SQLite stores the text it runs without
 * the semicolon, which storedDefinition reads as the same definition.
 */
function definitionToRun(sql: string): string {
  const text = sql.split('\0', 1)[0];
  return text.endsWith(';') ? text.slice(0, -1) : text;
}

/**
 * Statements that put a table's sqlite_stat1 rows back: the recorded rows, or
 * ANALYZE of the table where they were not recorded. A database whose
 * sqlite_stat1 table is gone by then (`statisticsTablePresent`, read with
 * STATISTICS_TABLE_SQL in the undo's transaction) gets none: its statistics
 * were removed after the drop.
 */
export function columnDropStatisticsRestore(
  table: string,
  state: ColumnDropTableState,
  statisticsTablePresent: boolean
): Array<[string, CellValue[]]> {
  if (!statisticsTablePresent) return [];
  if (state.recomputeStatistics) return [[`ANALYZE main.${escapeIdentifier(table)}`, []]];
  return state.statistics ? [
    ['DELETE FROM main.sqlite_stat1 WHERE tbl = ? COLLATE NOCASE', [table]],
    ...state.statistics.map((row): [string, CellValue[]] => [
      'INSERT INTO main.sqlite_stat1 (tbl, idx, stat) VALUES (?, CAST(? AS TEXT), ?)',
      [row[0], row[1] === null ? null : storedTextParam(row[1]), row[2]]
    ])
  ] : [];
}

/**
 * Build the shared DDL portion of positional column restoration.
 *
 * Restored values are staged by the engine before this plan runs. The table is
 * then rebuilt from SQLite's exact original CREATE statement, which restores
 * ordinal position and every captured table constraint without trying to parse
 * or synthesize DDL in JavaScript.
 */
export function buildColumnDropRestorePlan(
  table: string,
  stagingTable: string,
  deletedColumns: readonly { name: string; type: string }[],
  snapshot: ColumnDropSnapshot
): ColumnDropRestorePlan {
  validateState(snapshot.before, 'pre-drop');
  validateState(snapshot.after, 'post-drop');
  if (!sameIdentity(snapshot.before.identity, snapshot.after.identity)) {
    throw new Error(`Invalid column-drop identity transition for ${table}`);
  }
  if (!stagingTable || stagingTable.toLowerCase() === table.toLowerCase()) {
    throw new Error(`Invalid staging table for column-drop undo on ${table}`);
  }

  const deletedNames = new Set<string>();
  for (const column of deletedColumns) {
    if (!column || typeof column.name !== 'string' || column.name === '' || deletedNames.has(column.name)) {
      throw new Error(`Invalid deleted column history for ${table}`);
    }
    deletedNames.add(column.name);
  }
  const expectedAfterColumns = snapshot.before.columns.filter(column => !deletedNames.has(column));
  const expectedAfterGeneratedColumns = (snapshot.before.generatedColumns ?? [])
    .filter(column => !deletedNames.has(column));
  if (
    deletedNames.size === 0
    || !sameStrings(snapshot.after.columns, expectedAfterColumns)
    || !sameStrings(snapshot.after.generatedColumns ?? [], expectedAfterGeneratedColumns)
    || [...deletedNames].some(column => !snapshot.before.columns.includes(column))
  ) {
    throw new Error(`Invalid column-drop ordinal snapshot for ${table}`);
  }

  for (const currentObject of snapshot.after.schemaObjects) {
    if (!snapshot.before.schemaObjects.some(original => (
      original.type === currentObject.type
      && original.identifier === currentObject.identifier
      && original.sql === currentObject.sql
    ))) {
      throw new Error(`Invalid post-drop schema object snapshot for ${table}`);
    }
  }

  const escapedTable = `main.${escapeIdentifier(table)}`;
  const escapedStagingTable = `main.${escapeIdentifier(stagingTable)}`;
  const escapedRenameTarget = escapeIdentifier(stagingTable);
  const generatedColumns = new Set(snapshot.before.generatedColumns ?? []);
  const escapedColumns = snapshot.before.columns
    .filter(column => !generatedColumns.has(column))
    .map(escapeIdentifier);
  const copyColumns = snapshot.before.identity.kind === 'rowid'
    ? ['rowid', ...escapedColumns]
    : escapedColumns;

  return {
    stageColumns: deletedColumns.map(column => {
      const declaredType = column.type === '' ? '' : ` ${restoredColumnTypeSql(column.type)}`;
      return `ALTER TABLE ${escapedTable} ADD COLUMN ${escapeIdentifier(column.name)}${declaredType}`;
    }),
    dropCurrentSchemaObjects: snapshot.after.schemaObjects.map(object => (
      `DROP ${object.type.toUpperCase()} main.${escapeIdentifier(object.identifier)}`
    )),
    renameCurrentTable: `ALTER TABLE ${escapedTable} RENAME TO ${escapedRenameTarget}`,
    createOriginalTable: definitionToRun(snapshot.before.tableSql),
    copyRows:
      `INSERT OR ABORT INTO ${escapedTable} (${copyColumns.join(', ')}) ` +
      `SELECT ${copyColumns.join(', ')} FROM ${escapedStagingTable}`,
    dropStagingTable: `DROP TABLE ${escapedStagingTable}`,
    restoreSchemaObjects: snapshot.before.schemaObjects.map(object => (
      object.type === 'index'
        ? qualifyMainCreateIndexSql(definitionToRun(object.sql), object.identifier)
        : qualifyMainCreateTriggerSql(definitionToRun(object.sql), object.identifier)
    ))
  };
}
