import type { CellStorageClass, CellTextEncoding, CellValue } from './types';
import { cellValueToSql } from './sql-utils';

export interface ExportEncodingCell {
  storageClass: CellStorageClass;
  value: CellValue;
  /** Raw database-encoding bytes when a TEXT value cannot be decoded. */
  unrepresentableTextBytes?: Uint8Array;
  textEncoding?: CellTextEncoding;
}

export type UnrepresentableTextExportFormat = 'csv' | 'json' | 'sql';

export interface CsvTextInspection {
  dangerousPrefix: boolean;
  prefixOpen: boolean;
  needsQuotes: boolean;
}

const CSV_FORMULA_START = new Set(['=', '+', '-', '@', '＝', '＋', '－', '＠']);
const CSV_IGNORABLE_PREFIX = /^(?:\p{White_Space}|\p{Cc}|\p{Cf})$/u;

export function createCsvTextInspection(): CsvTextInspection {
  return { dangerousPrefix: false, prefixOpen: true, needsQuotes: false };
}

export function inspectCsvTextChunk(state: CsvTextInspection, text: string): void {
  if (text.includes(',') || text.includes('"') || text.includes('\n') || text.includes('\r')) {
    state.needsQuotes = true;
  }
  if (!state.prefixOpen) return;

  for (const codePoint of text) {
    if (CSV_FORMULA_START.has(codePoint)) {
      state.dangerousPrefix = true;
      state.needsQuotes = true;
      state.prefixOpen = false;
      return;
    }
    if (!CSV_IGNORABLE_PREFIX.test(codePoint)) {
      state.prefixOpen = false;
      return;
    }
  }
}

/**
 * When a CSV file's first record is one field whose value reads as a
 * separator line (CSV_SEPARATOR_LINE, or exactly `sep=` and one character),
 * the field gets the apostrophe the formula guard writes. A comma after `=`
 * is left alone. `kept` holds the first 256 code units of the value without
 * its spaces.
 */
export interface CsvSeparatorLineScan {
  kept: string;
}

const CSV_IGNORABLE = '[\\s\\p{Cc}\\p{Cf}]*';
const CSV_SEPARATOR_LINE = new RegExp(
  `^[\\s\\p{Cc}\\p{Cf}"]*${['[sS]', '[eE]', '[pP]', '='].join(CSV_IGNORABLE)}[^,]${CSV_IGNORABLE}$`,
  'u'
);

/** Scan the next chunk of the value; true while the value so far reads as a separator line. */
export function scanCsvSeparatorLine(state: CsvSeparatorLineScan, text: string): boolean {
  if (state.kept.length < 256) state.kept = (state.kept + text.replace(/ /g, '')).slice(0, 256);
  return CSV_SEPARATOR_LINE.test(state.kept);
}

/**
 * Inside the first record, a line after a line break that is exactly `sep=`
 * and one character other than a comma gets an apostrophe before it. The
 * guard reads the record as written. `carry` holds the last line break of the
 * previous chunk and what follows it while that is at most six code units.
 */
export interface CsvInnerLineGuard {
  carry: string;
}

/** Guard the next chunk of a first record as written; `end` after its last chunk. */
export function guardCsvInnerLines(state: CsvInnerLineGuard, text: string, end: boolean): string {
  const all = state.carry + text;
  const last = end ? all.length : Math.max(all.lastIndexOf('\n'), all.lastIndexOf('\r'));
  state.carry = last >= 0 && all.length - last <= 6 ? all.slice(last) : '';
  // The held line break stays in this chunk too, so that a line before it can
  // match; the end of the text is then only the end of the record.
  const guarded = all.slice(0, all.length - state.carry.length + (state.carry ? 1 : 0))
    .replace(/([\r\n])(sep=[^,\r\n](?=[\r\n]|$))/gi, "$1'$2");
  return state.carry ? guarded.slice(0, -1) : guarded;
}

/** The field of a CSV file's first record when that record has one field, encoded as any field. */
export function encodeCsvFirstField(encoded: string): string {
  const value = encoded.startsWith('"') ? encoded.slice(1, -1).replace(/""/g, '"') : encoded;
  return scanCsvSeparatorLine({ kept: '' }, value) || /^\uFEFF?sep=[^,]$/i.test(value)
    ? `"'${value.replace(/"/g, '""')}"`
    : encoded;
}

/** A CSV file's first record, joined from its encoded fields. */
export function encodeCsvFirstRecord(fields: string[]): string {
  const record = (fields.length === 1 ? [encodeCsvFirstField(fields[0])] : fields).join(',');
  return guardCsvInnerLines({ carry: '' }, record, true);
}

/**
 * Excel format: where text inside a field matches the expression in
 * guardExcelFieldText, a ZERO WIDTH NON-JOINER (U+200C), which displays as
 * nothing, is written before its formula character, also where the text has
 * one there already: reading back removes one (unguardExcelFieldText), so
 * every text reads back as it was. `open` carries a match across chunks.
 */
export interface ExcelFieldTextGuard {
  open: boolean;
}

// Each match starts at one of the four characters and runs to the end of its
// ignorable run, then takes one more character: every run is read once.
const EXCEL_FIELD_RUN = /[;\t\r\n][;\s\p{Cc}\p{Cf}"]*([^;\s\p{Cc}\p{Cf}"]|$)/gu;

/** Guard the next chunk of one Excel-format field's text, before quoting. */
export function guardExcelFieldText(state: ExcelFieldTextGuard, text: string): string {
  const lead = state.open ? '\n' : '';
  state.open = false;
  const guarded = (lead + text).replace(EXCEL_FIELD_RUN, (run, next: string) => {
    if (!next) {
      state.open = true;
      return run;
    }
    return CSV_FORMULA_START.has(next) ? `${run.slice(0, -1)}\u200C${next}` : run;
  });
  return guarded.slice(lead.length);
}

/**
 * One whole field's text read back from CSV, without the U+200C that
 * guardExcelFieldText writes: one directly before a character it guards.
 */
export function unguardExcelFieldText(text: string): string {
  if (!text.includes('\u200C')) return text;
  return text.replace(EXCEL_FIELD_RUN, (run, next: string) =>
    CSV_FORMULA_START.has(next) && run.slice(0, -1).endsWith('\u200C') ? run.slice(0, -2) + next : run);
}

/**
 * Excel format: when a record's first field is a negative number, its text
 * fields are written quoted. CSV readers read the same values.
 */
export function quotesExcelTextField(first: ExportEncodingCell, cell: ExportEncodingCell): boolean {
  return (first.storageClass === 'integer' || first.storageClass === 'real') &&
    String(first.value).startsWith('-') &&
    cell.storageClass === 'text' &&
    cell.unrepresentableTextBytes === undefined;
}

/** An encoded CSV field in quotes; an empty one stays empty. */
export function quotedCsvField(encoded: string): string {
  return encoded === '' || encoded.startsWith('"') ? encoded : `"${encoded}"`;
}

/** Encode one Unicode string at the direct-open CSV boundary; `excel` for the Excel format. */
export function encodeCsvExportText(text: string, excel?: boolean): string {
  const inspection = createCsvTextInspection();
  inspectCsvTextChunk(inspection, text);
  const body = excel === true ? guardExcelFieldText({ open: false }, text) : text;
  const protectedText = inspection.dangerousPrefix ? `'${body}` : body;
  return inspection.needsQuotes
    ? `"${protectedText.replace(/"/g, '""')}"`
    : protectedText;
}

/**
 * Invalid TEXT cannot be emitted as a Unicode string without replacing bytes.
 * SQL uses SQLite's byte-preserving CAST(X'...' AS TEXT). JSON uses a typed
 * object so it cannot be confused with an ordinary string. CSV (and Excel's
 * CSV-compatible output) uses the same encoding/base64 metadata in a tagged
 * scalar, the only representation available in an untyped cell format.
 */
export function getUnrepresentableTextExportEnvelope(
  format: UnrepresentableTextExportFormat,
  encoding: CellTextEncoding
): { prefix: string; suffix: string; byteEncoding: 'base64' | 'hex' } {
  if (format === 'sql') {
    return { prefix: "CAST(X'", suffix: "' AS TEXT)", byteEncoding: 'hex' };
  }
  if (format === 'json') {
    return {
      prefix: `{"$sqliteExplorerTextBytes":{"encoding":${JSON.stringify(encoding)},"base64":"`,
      suffix: '"}}',
      byteEncoding: 'base64'
    };
  }
  return {
    prefix: `[SQLite TEXT bytes; encoding=${encoding}; base64=`,
    suffix: ']',
    byteEncoding: 'base64'
  };
}

const BASE64_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** Browser-safe Base64 for bounded cells; large desktop cells stay streamed. */
export function encodeExportBytesAsBase64(bytes: Uint8Array): string {
  let encoded = '';
  let offset = 0;
  for (; offset + 2 < bytes.length; offset += 3) {
    const value = (bytes[offset] << 16) | (bytes[offset + 1] << 8) | bytes[offset + 2];
    encoded +=
      BASE64_ALPHABET[(value >>> 18) & 63] +
      BASE64_ALPHABET[(value >>> 12) & 63] +
      BASE64_ALPHABET[(value >>> 6) & 63] +
      BASE64_ALPHABET[value & 63];
  }

  const remaining = bytes.length - offset;
  if (remaining === 1) {
    const value = bytes[offset] << 16;
    encoded +=
      BASE64_ALPHABET[(value >>> 18) & 63] +
      BASE64_ALPHABET[(value >>> 12) & 63] +
      '==';
  } else if (remaining === 2) {
    const value = (bytes[offset] << 16) | (bytes[offset + 1] << 8);
    encoded +=
      BASE64_ALPHABET[(value >>> 18) & 63] +
      BASE64_ALPHABET[(value >>> 12) & 63] +
      BASE64_ALPHABET[(value >>> 6) & 63] +
      '=';
  }
  return encoded;
}

function canonicalIntegerText(value: CellValue): string {
  const text = typeof value === 'bigint'
    ? value.toString()
    : typeof value === 'string'
      ? value
      : undefined;
  if (text === undefined) {
    throw new Error('SQLite returned invalid exact INTEGER text for export');
  }
  try {
    if (BigInt(text).toString() !== text) throw new Error();
  } catch {
    throw new Error('SQLite returned non-canonical INTEGER text for export');
  }
  return text;
}

function requireBlob(value: CellValue): Uint8Array {
  if (!(value instanceof Uint8Array)) {
    throw new Error('SQLite returned invalid BLOB data for export');
  }
  return value;
}

function encodeUnrepresentableText(
  cell: ExportEncodingCell,
  format: UnrepresentableTextExportFormat
): string | undefined {
  const bytes = cell.unrepresentableTextBytes;
  if (bytes === undefined) return undefined;
  if (cell.storageClass !== 'text' || !(bytes instanceof Uint8Array) || !cell.textEncoding) {
    throw new Error('SQLite returned invalid unrepresentable TEXT export metadata');
  }
  const envelope = getUnrepresentableTextExportEnvelope(format, cell.textEncoding);
  const encoded = envelope.byteEncoding === 'hex'
    ? Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
    : encodeExportBytesAsBase64(bytes);
  return envelope.prefix + encoded + envelope.suffix;
}

/** Encode one complete, bounded cell with the shared CSV policy; `excel` for the Excel format. */
export function encodeCsvExportCell(cell: ExportEncodingCell, excel?: boolean): string {
  const unrepresentableText = encodeUnrepresentableText(cell, 'csv');
  if (unrepresentableText !== undefined) return unrepresentableText;
  if (cell.storageClass === 'null') return '';
  if (cell.storageClass === 'blob') return '[BLOB]';
  if (cell.storageClass === 'integer') return canonicalIntegerText(cell.value);
  if (cell.storageClass === 'text') return encodeCsvExportText(String(cell.value), excel);
  return String(cell.value);
}

/** Return the complete JSON token for one bounded export cell. */
export function encodeJsonExportCell(cell: ExportEncodingCell): string {
  const unrepresentableText = encodeUnrepresentableText(cell, 'json');
  if (unrepresentableText !== undefined) return unrepresentableText;
  if (cell.storageClass === 'integer') return canonicalIntegerText(cell.value);
  if (cell.storageClass === 'blob') {
    return JSON.stringify(encodeExportBytesAsBase64(requireBlob(cell.value)));
  }
  return JSON.stringify(cell.value) ?? 'null';
}

/** Return the complete SQLite literal for one bounded export cell. */
export function encodeSqlExportCell(cell: ExportEncodingCell): string {
  const unrepresentableText = encodeUnrepresentableText(cell, 'sql');
  if (unrepresentableText !== undefined) return unrepresentableText;
  if (cell.storageClass === 'integer') return canonicalIntegerText(cell.value);
  if (cell.storageClass === 'real') return realSqlLiteral(cell.value);
  return cellValueToSql(cell.value);
}

/**
 * A literal SQLite reads back as the same REAL. A whole value keeps a decimal
 * point, or `5` would come back INTEGER in a column without REAL affinity,
 * and infinities are written as SQLite's .dump writes them.
 */
function realSqlLiteral(value: CellValue): string {
  if (typeof value !== 'number' || Number.isNaN(value)) {
    throw new Error('A REAL export cell must hold a number');
  }
  if (value === Number.POSITIVE_INFINITY) return '1e999';
  if (value === Number.NEGATIVE_INFINITY) return '-1e999';
  if (Object.is(value, -0)) return '-0.0';
  const text = String(value);
  return /[.eE]/.test(text) ? text : `${text}.0`;
}
