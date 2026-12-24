import type { CellValue, ExactIntegerTextMap } from './types';
import { escapeIdentifier, escapeMainIdentifier } from './sql-utils';

const NUMERIC_SOURCE_ALIAS = '__sqlite_explorer_numeric_source';
const NUMERIC_VALUE_PREFIX = '__sqlite_explorer_numeric_value_';
const NUMERIC_TEXT_PREFIX = '__sqlite_explorer_numeric_text_';
const ROWID_COMPANION_ID = '__sqlite_explorer_numeric_rowid';
const ROWID_COMPANION_TEXT_PREFIX = '__sqlite_explorer_numeric_rowid_text_';
// Bundled SQLite engines use the default SQLITE_MAX_COLUMN value. Keep this
// structural limit explicit so generated metadata can never make an otherwise
// valid wide query fail with "too many columns in result set".
const SQLITE_MAX_RESULT_COLUMNS = 2000;
const ROWID_COMPANION_COLUMNS_PER_QUERY = 999;
export const SQLITE_MAX_VARIABLE_NUMBER = 32766;

/**
 * Authoritative main-schema capability check required before companion reads.
 * SQLite resolves each special rowid alias independently. These queries use
 * the literal `rowid`, so only a declared column with that name can shadow the
 * intrinsic identity; declared `oid` or `_rowid_` columns do not affect it. A
 * generated or hidden column shadows it as any other does, and only
 * table_xinfo lists those. A
 * true `rowid INTEGER PRIMARY KEY` aliases the intrinsic value and remains
 * authoritative. SQLite's inline `INTEGER PRIMARY KEY DESC` exception has a
 * PK-origin index and is therefore rejected with every other shadowing column.
 * The `pragma` schema prevents same-named user tables from shadowing the
 * metadata virtual tables themselves.
 * Binds the table name twice. The one row it returns holds the table's
 * pragma_table_list type: 'table', 'shadow' or 'virtual'.
 */
export const ROWID_TABLE_AUTHORITY_SQL =
  `SELECT "type" FROM pragma.pragma_table_list AS target ` +
  `WHERE "schema" = 'main' AND "name" = ? AND (` +
  `("type" IN ('table', 'shadow') AND "wr" = 0) OR "type" = 'virtual') ` +
  `AND (NOT EXISTS (SELECT 1 FROM pragma.pragma_table_xinfo(?, 'main') ` +
  `WHERE lower("name") = 'rowid') OR (` +
  `"type" = 'table' AND ` +
  `(SELECT count(*) FROM pragma.pragma_table_info(target."name", 'main') ` +
  `WHERE "pk" > 0) = 1 AND ` +
  `EXISTS (SELECT 1 FROM pragma.pragma_table_info(target."name", 'main') ` +
  `WHERE lower("name") = 'rowid' AND lower(trim("type")) = 'integer' AND "pk" = 1) AND ` +
  `NOT EXISTS (SELECT 1 FROM pragma.pragma_index_list(target."name", 'main') ` +
  `WHERE "origin" = 'pk'))) LIMIT 1`;

/**
 * Resolve SQLite's exact INTEGER PRIMARY KEY alias for one ordinary table.
 *
 * `PRAGMA table_xinfo` alone cannot distinguish the historical inline
 * `INTEGER PRIMARY KEY DESC` exception from a real rowid alias. SQLite creates
 * a PK-origin index only for that exception, so the absence of such an index
 * is the authoritative discriminator. Table-level `PRIMARY KEY(id DESC)` does
 * remain a rowid alias and correctly has no PK-origin index.
 *
 * Binds the main-schema table name once.
 */
export const ROWID_ALIAS_COLUMN_SQL =
  `SELECT info."name" FROM pragma.pragma_table_list AS target ` +
  `JOIN pragma.pragma_table_info(target."name", 'main') AS info ` +
  `WHERE target."schema" = 'main' AND target."name" = ? ` +
  `AND target."type" = 'table' AND target."wr" = 0 ` +
  `AND info."pk" = 1 AND lower(trim(info."type")) = 'integer' ` +
  `AND (SELECT count(*) FROM pragma.pragma_table_info(target."name", 'main') ` +
  `WHERE "pk" > 0) = 1 ` +
  `AND NOT EXISTS (SELECT 1 FROM pragma.pragma_index_list(target."name", 'main') ` +
  `WHERE "origin" = 'pk') LIMIT 2`;

/**
 * Extended table metadata and the rowid-alias bit from one SQLite snapshot.
 * Native files can receive external schema commits between RPCs, so callers
 * must not combine a separate table_xinfo read with ROWID_ALIAS_COLUMN_SQL.
 * Binds the main-schema relation name once.
 *
 * A WITHOUT ROWID key column also reports the collation its primary key
 * compares it with, which can differ from the column's own: rows are distinct
 * under the key's collation, so identities must compare and order with it.
 */
export const TABLE_XINFO_WITH_ROWID_ALIAS_SQL =
  `SELECT info."cid", info."name", info."type", info."notnull", ` +
  `info."dflt_value", info."pk", info."hidden", ` +
  `CASE WHEN target."type" = 'table' AND target."wr" = 0 ` +
  `AND info."pk" = 1 AND lower(trim(info."type")) = 'integer' ` +
  `AND (SELECT count(*) FROM pragma.pragma_table_info(target."name", 'main') ` +
  `WHERE "pk" > 0) = 1 ` +
  `AND NOT EXISTS (SELECT 1 FROM pragma.pragma_index_list(target."name", 'main') ` +
  `WHERE "origin" = 'pk') THEN 1 ELSE 0 END AS is_rowid_alias, ` +
  `CASE WHEN target."wr" = 1 AND info."pk" > 0 THEN (` +
  `SELECT key."coll" FROM pragma.pragma_index_list(target."name", 'main') AS pk_index ` +
  `JOIN pragma.pragma_index_xinfo(pk_index."name", 'main') AS key ` +
  `WHERE pk_index."origin" = 'pk' AND key."cid" = info."cid" AND key."key" = 1 LIMIT 1` +
  `) END AS primary_key_collation ` +
  `FROM pragma.pragma_table_list AS target ` +
  `JOIN pragma.pragma_table_xinfo(target."name", 'main') AS info ` +
  `WHERE target."schema" = 'main' AND target."name" = ? ORDER BY info."cid"`;

/** Validate and extract ROWID_ALIAS_COLUMN_SQL's optional singleton. */
export function parseRowIdAliasColumn(
  rows: readonly (readonly unknown[])[],
  table: string
): string | undefined {
  if (rows.length === 0) return undefined;
  if (rows.length !== 1 || rows[0].length < 1 || typeof rows[0][0] !== 'string') {
    throw new Error(`SQLite returned invalid rowid-alias metadata for ${table}`);
  }
  return rows[0][0];
}

/** SQLite folds ASCII identifier case but leaves non-ASCII bytes alone. */
export function foldSqliteIdentifier(identifier: string): string {
  // Row history folds every column of every row; most names have no capital.
  if (!/[A-Z]/.test(identifier)) return identifier;
  return identifier.replace(/[A-Z]/g, character => (
    String.fromCharCode(character.charCodeAt(0) + 0x20)
  ));
}

export function sqliteIdentifiersEqual(left: string, right: string): boolean {
  return foldSqliteIdentifier(left) === foldSqliteIdentifier(right);
}

/**
 * Both engines bind a whole JS number past int32 as a double (sql.js's rule,
 * and V8's serialization to txiki), so a column without INTEGER affinity keeps
 * it as REAL and a TEXT column as '….0'. As a BigInt it binds as INTEGER, as
 * SQLite stores the same literal. Edits and imports pass values through here.
 */
export function bindableIntegerValue(value: CellValue): CellValue {
  return typeof value === 'number' && Number.isSafeInteger(value) && value !== (value | 0)
    ? BigInt(value)
    : value;
}

export interface ExactNumericTextQuery {
  sql: string;
  transportColumns: string[];
  /** Present only when a second, SQLite-text companion exists per value. */
  valueColumnCount?: number;
  /**
   * Leading columns that have a companion, when fewer than valueColumnCount.
   * The companions follow all valueColumnCount columns.
   */
  realTextColumnCount?: number;
  /**
   * Instead of one companion per value, this many columns after the values
   * hold sqlite_explorer_real_texts() output: "index:text" joined by '|'.
   */
  packedRealTextColumnCount?: number;
}

/**
 * Read one row's packed REAL text columns into column index -> SQLite text.
 * Indices must be canonical, in range and strictly increasing.
 */
export function parsePackedRealTexts(
  packedColumns: readonly unknown[],
  valueColumnCount: number,
  rowIndex: number
): Map<number, string> | undefined {
  let texts: Map<number, string> | undefined;
  let previous = -1;
  for (const packed of packedColumns) {
    if (packed === null || packed === undefined) continue;
    if (typeof packed !== 'string' || packed === '') {
      throw new Error(`Packed REAL text at row ${rowIndex} is not text`);
    }
    for (const entry of packed.split('|')) {
      const separator = entry.indexOf(':');
      const indexText = entry.slice(0, separator);
      const columnIndex = Number(indexText);
      if (
        separator < 1
        || separator === entry.length - 1
        || !/^(?:0|[1-9][0-9]*)$/.test(indexText)
        || columnIndex >= valueColumnCount
        || columnIndex <= previous
      ) {
        throw new Error(`Packed REAL text at row ${rowIndex} has an invalid entry`);
      }
      previous = columnIndex;
      (texts ??= new Map()).set(columnIndex, entry.slice(separator + 1));
    }
  }
  return texts;
}

export interface RowIdExactRealTextQuery {
  sql: string;
  params: CellValue[];
  transportColumns: string[];
  /** Positions in the original values row corresponding to the text columns. */
  columnIndices: number[];
}

export interface RowIdExactRealTextResult {
  query: RowIdExactRealTextQuery;
  rows: readonly (readonly unknown[])[];
}

/** True when a fetched SQLite int64 cannot be represented by a JS number. */
export function hasUnsafeBigIntAtColumn(
  rows: readonly (readonly unknown[])[],
  columnIndex: number
): boolean {
  const maxSafe = BigInt(Number.MAX_SAFE_INTEGER);
  const minSafe = BigInt(Number.MIN_SAFE_INTEGER);
  return rows.some(row => {
    const value = row[columnIndex];
    return typeof value === 'bigint' && (value > maxSafe || value < minSafe);
  });
}

/**
 * Project each result value beside SQLite-generated text for every REAL.
 * normalizeIntegerRowsForTransport keeps the sidecar sparse by retaining only
 * representations that differ from the JavaScript value crossing the RPC.
 * Explicit CTE column aliases preserve duplicate result names and keep the
 * metadata positionally tied to the exact row/value it describes.
 */
export function buildExactNumericTextQuery(
  sourceSql: string,
  columnCount: number
): ExactNumericTextQuery {
  if (!Number.isInteger(columnCount) || columnCount < 1) {
    throw new Error(`Exact numeric text projection requires a positive column count, got ${columnCount}`);
  }

  const valueColumns = Array.from(
    { length: columnCount },
    (_, index) => `${NUMERIC_VALUE_PREFIX}${index}`
  );
  const textColumns = Array.from(
    { length: columnCount },
    (_, index) => `${NUMERIC_TEXT_PREFIX}${index}`
  );
  const quotedSource = escapeIdentifier(NUMERIC_SOURCE_ALIAS);
  const quotedValues = valueColumns.map(escapeIdentifier);
  const includeRealTextSidecar = columnCount * 2 <= SQLITE_MAX_RESULT_COLUMNS;
  const exactTextExpressions = quotedValues.map((valueColumn, index) => (
    `CASE WHEN typeof(${valueColumn}) = 'real' ` +
    `THEN CAST(${valueColumn} AS TEXT) END AS ${escapeIdentifier(textColumns[index])}`
  ));

  const projectedColumns = includeRealTextSidecar
    ? [...quotedValues, ...exactTextExpressions]
    : quotedValues;
  const transportColumns = includeRealTextSidecar
    ? [...valueColumns, ...textColumns]
    : valueColumns;

  const result: ExactNumericTextQuery = {
    // OFFSET is a documented query-flattening barrier across older CTE-capable
    // SQLite 3.x releases. The resulting coroutine evaluates each source row
    // once before typeof/comparison/cast reference it in the outer query.
    sql:
      `WITH ${quotedSource} (${quotedValues.join(', ')}) AS (\n` +
      `SELECT * FROM (\n${sourceSql}\n) LIMIT -1 OFFSET 0\n)\n` +
      `SELECT ${projectedColumns.join(', ')} FROM ${quotedSource}`,
    transportColumns
  };
  if (includeRealTextSidecar) result.valueColumnCount = columnCount;
  // Unsafe INTEGERs still cross through value columns as BigInt and are
  // normalized exactly. Ultra-wide arbitrary results omit only divergent REAL
  // text because evaluating a volatile source twice would be incorrect;
  // rowid-keyed table callers restore it with bounded companion reads below.
  return result;
}

/**
 * Build exact-REAL companion reads for an already-fetched rowid-keyed page.
 * Each query stays below both SQLite's 2,000-column result limit and the
 * bundled engines' 32,766-variable limit. This is safe to do after the main
 * query because table rowids identify the exact page rows and database
 * operations on a connection are serialized; arbitrary view/preview sources
 * deliberately retain the values-only degradation rather than being evaluated
 * twice.
 *
 * The leading-column check below is only a cheap structural precondition.
 * Callers must first prove ROWID_TABLE_AUTHORITY_SQL returned a row for the
 * target; a view or WITHOUT ROWID table can legally expose a column named
 * rowid without providing stable hidden-rowid identity.
 */
export function buildRowIdExactRealTextQueries(
  table: string,
  columns: readonly string[],
  rowIds: readonly (CellValue | bigint)[]
): RowIdExactRealTextQuery[] {
  if (columns.length < 2 || columns[0].toLowerCase() !== 'rowid' || rowIds.length === 0) {
    return [];
  }

  const dataColumns = columns.slice(1);
  const queries: RowIdExactRealTextQuery[] = [];
  for (
    let columnOffset = 0;
    columnOffset < dataColumns.length;
    columnOffset += ROWID_COMPANION_COLUMNS_PER_QUERY
  ) {
    const columnChunk = dataColumns.slice(
      columnOffset,
      columnOffset + ROWID_COMPANION_COLUMNS_PER_QUERY
    );
    const columnIndices = columnChunk.map((_, index) => columnOffset + index + 1);
    const textColumns = columnIndices.map(
      columnIndex => `${ROWID_COMPANION_TEXT_PREFIX}${columnIndex}`
    );
    const textExpressions = columnChunk.map((column, index) => {
      const quotedColumn = escapeIdentifier(column);
      return (
        `CASE WHEN typeof(${quotedColumn}) = 'real' ` +
        `THEN CAST(${quotedColumn} AS TEXT) END AS ${escapeIdentifier(textColumns[index])}`
      );
    });

    for (
      let rowOffset = 0;
      rowOffset < rowIds.length;
      rowOffset += SQLITE_MAX_VARIABLE_NUMBER
    ) {
      const rowIdChunk = rowIds.slice(rowOffset, rowOffset + SQLITE_MAX_VARIABLE_NUMBER);
      const params = rowIdChunk.map(rowId => (
        typeof rowId === 'bigint' ? rowId.toString() : rowId
      ));
      queries.push({
        sql:
          `SELECT rowid AS ${escapeIdentifier(ROWID_COMPANION_ID)}, ` +
          `${textExpressions.join(', ')} FROM ${escapeMainIdentifier(table)} ` +
          `WHERE rowid IN (${rowIdChunk.map(() => '?').join(', ')})`,
        params,
        transportColumns: [ROWID_COMPANION_ID, ...textColumns],
        columnIndices
      });
    }
  }
  return queries;
}

/** Merge positionally named companion rows into the sparse exact-text map. */
export function collectRowIdExactRealTexts(
  sourceRows: readonly (readonly unknown[])[],
  companionResults: readonly RowIdExactRealTextResult[]
): ExactIntegerTextMap | undefined {
  // No companion query means the caller deliberately selected values-only
  // degradation (for example, a wide view or WITHOUT ROWID table). Do not
  // interpret that source's first projected value as a rowid in this case.
  if (companionResults.length === 0) return undefined;

  const sourceRowById = new Map<string, number>();
  sourceRows.forEach((row, rowIndex) => {
    const rowId = row[0];
    if (!['bigint', 'number', 'string'].includes(typeof rowId)) {
      throw new Error(`Invalid rowid identity at source row ${rowIndex}`);
    }
    const rowIdKey = String(rowId);
    // Intrinsic rowids are unique. A duplicate means the leading column is
    // table data, and a last-write-wins map would attribute companion text to
    // the wrong row.
    if (sourceRowById.has(rowIdKey)) {
      throw new Error(`Duplicate rowid identity at source row ${rowIndex}`);
    }
    sourceRowById.set(rowIdKey, rowIndex);
  });

  let exactTexts: ExactIntegerTextMap | undefined;
  for (const { query, rows } of companionResults) {
    for (const companionRow of rows) {
      if (companionRow.length < query.columnIndices.length + 1) {
        throw new Error('Rowid exact REAL companion result is missing columns');
      }
      const rowIndex = sourceRowById.get(String(companionRow[0]));
      if (rowIndex === undefined) {
        throw new Error(`Rowid exact REAL companion returned an unexpected row: ${String(companionRow[0])}`);
      }
      query.columnIndices.forEach((columnIndex, companionIndex) => {
        const exactText = companionRow[companionIndex + 1];
        if (exactText === null || exactText === undefined) return;
        if (typeof exactText !== 'string') {
          throw new Error(
            `Rowid exact REAL text at row ${rowIndex}, column ${columnIndex} is not text`
          );
        }
        const value = sourceRows[rowIndex]?.[columnIndex];
        if (value === undefined) {
          throw new Error(
            `Rowid exact REAL text is outside row ${rowIndex}, column ${columnIndex}`
          );
        }
        if (exactText !== String(value)) {
          exactTexts ??= {};
          exactTexts[rowIndex] ??= {};
          exactTexts[rowIndex][columnIndex] = exactText;
        }
      });
    }
  }
  return exactTexts;
}

/**
 * Keep the existing number-based grid contract while retaining exact SQLite
 * numeric text where transport would otherwise lose meaning: unsafe int64
 * BigInts and REALs whose SQLite text differs from JavaScript's String(value).
 * The protocol field retains its legacy exactIntegerTexts name, but the sparse
 * string sidecar now covers both cases and remains JSON/RPC-safe.
 *
 * decodedExactTexts is CellPackDecoder.exactTexts for these rows: its texts
 * were compared with these REAL values while the pack was decoded, so the map
 * is taken over as the sidecar, without checking each text again.
 */
export function normalizeIntegerRowsForTransport(
  sourceRows: readonly (readonly unknown[])[],
  valueColumnCount?: number,
  transportedExactTexts?: ExactIntegerTextMap,
  exactIntegerIdentityColumn?: number,
  realTextColumnCount = valueColumnCount,
  packedRealTextColumnCount?: number,
  decodedExactTexts?: ExactIntegerTextMap
): { rows: CellValue[][]; exactIntegerTexts?: ExactIntegerTextMap } {
  if (packedRealTextColumnCount !== undefined) {
    if (valueColumnCount === undefined || !Number.isInteger(packedRealTextColumnCount) || packedRealTextColumnCount < 1) {
      throw new Error(`Invalid packed REAL text column count: ${packedRealTextColumnCount}`);
    }
    realTextColumnCount = 0;
  } else if (
    valueColumnCount !== undefined
    && (!Number.isInteger(realTextColumnCount) || realTextColumnCount! < 1
      || realTextColumnCount! > valueColumnCount)
  ) {
    throw new Error(`Invalid exact numeric text column count: ${realTextColumnCount}`);
  }
  const sidecarColumnCount = packedRealTextColumnCount ?? realTextColumnCount ?? 0;
  let exactIntegerTexts: ExactIntegerTextMap | undefined = decodedExactTexts;
  const setExactText = (rowIndex: number, columnIndex: number, text: string) => {
    exactIntegerTexts ??= {};
    exactIntegerTexts[rowIndex] ??= {};
    exactIntegerTexts[rowIndex][columnIndex] = text;
  };

  const rows = sourceRows.map((sourceRow, rowIndex) => {
    const logicalColumnCount = valueColumnCount ?? sourceRow.length;
    if (valueColumnCount !== undefined && sourceRow.length < valueColumnCount + sidecarColumnCount) {
      throw new Error(
        `Exact numeric text row ${rowIndex} has ${sourceRow.length} values; ` +
        `expected at least ${valueColumnCount + sidecarColumnCount}`
      );
    }
    const packedTexts = packedRealTextColumnCount !== undefined
      ? parsePackedRealTexts(
          sourceRow.slice(valueColumnCount, valueColumnCount! + packedRealTextColumnCount),
          valueColumnCount!,
          rowIndex
        )
      : undefined;

    // A loop, not slice().map(): this runs for every cell of every page.
    // Rows are built by push so they stay packed arrays, which structured
    // clone (worker to host) copies densely; map() also returned packed rows.
    const normalizedRow: CellValue[] = [];
    for (let columnIndex = 0; columnIndex < logicalColumnCount; columnIndex++) {
      // map() left a hole where the source row has one.
      if (!(columnIndex in sourceRow)) {
        normalizedRow.length = columnIndex + 1;
        continue;
      }
      const value = sourceRow[columnIndex];
      let normalizedValue = value as CellValue | bigint;
      if (typeof value === 'bigint') {
        const numericValue = Number(value);
        if (!Number.isSafeInteger(numericValue)) {
          const exactText = value.toString();
          if (columnIndex === exactIntegerIdentityColumn) {
            // RecordId already accepts strings. Keeping an unsafe rowid exact in
            // the value slot makes every downstream selection/mutation/history
            // path use the same lossless identity without a parallel lookup.
            normalizedValue = exactText;
          } else {
            setExactText(rowIndex, columnIndex, exactText);
            normalizedValue = numericValue;
          }
        } else {
          normalizedValue = numericValue;
        }
      }

      if (valueColumnCount !== undefined && (packedTexts || columnIndex < realTextColumnCount!)) {
        const exactRealText = packedTexts
          ? packedTexts.get(columnIndex)
          : sourceRow[valueColumnCount + columnIndex];
        if (exactRealText !== null && exactRealText !== undefined) {
          if (typeof exactRealText !== 'string') {
            throw new Error(
              `Exact numeric text at row ${rowIndex}, column ${columnIndex} is not text`
            );
          }
          if (exactRealText !== String(normalizedValue)) {
            setExactText(rowIndex, columnIndex, exactRealText);
          }
        }
      }
      normalizedRow.push(normalizedValue as CellValue);
    }
    return normalizedRow;
  });

  if (transportedExactTexts) {
    for (const [rowIndexText, exactRow] of Object.entries(transportedExactTexts)) {
      const rowIndex = Number(rowIndexText);
      if (
        !Number.isInteger(rowIndex) ||
        rowIndex < 0 ||
        exactRow === null ||
        typeof exactRow !== 'object'
      ) {
        throw new Error(`Invalid exact numeric text row index: ${rowIndexText}`);
      }
      for (const [columnIndexText, exactText] of Object.entries(exactRow)) {
        const columnIndex = Number(columnIndexText);
        if (!Number.isInteger(columnIndex) || columnIndex < 0 || typeof exactText !== 'string') {
          throw new Error(
            `Invalid exact numeric text entry at row ${rowIndexText}, column ${columnIndexText}`
          );
        }
        const value = rows[rowIndex]?.[columnIndex];
        if (value === undefined) {
          throw new Error(
            `Exact numeric text entry is outside row ${rowIndexText}, column ${columnIndexText}`
          );
        }
        if (exactText !== String(value)) {
          setExactText(rowIndex, columnIndex, exactText);
        }
      }
    }
  }

  return exactIntegerTexts ? { rows, exactIntegerTexts } : { rows };
}
