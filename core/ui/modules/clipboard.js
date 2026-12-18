/**
 * Clipboard Operations
 */
import { state } from './state.js';
import { backendApi } from './api.js';
import { updateStatus, updateToolbarButtons } from './ui.js';
import { reloadAfterOwnMutation } from './grid.js';
import { noteCellValuesChanged } from './count-cache.js';
import {
    getCellValue,
    getCellValueForDisplay,
    getCellMutationBlockReason,
    getExactIntegerText,
    getOrderedColumnIndices,
    getOrderedRowIndices,
    getOversizedCellMetadata,
    getPageSize,
    getRowDataOffset,
    remapDisplayedRowIdentity,
    resolveDisplayedCell,
    getTableMutationBlockReason
} from './data-utils.js';
import { validateRowId, escapeIdentifier, getErrorMessage } from './utils.js';
import { confirmLargeChange, LARGE_CHANGE_WARNING_THRESHOLD } from './large-change-guard.js';
import {
    createCsvTextInspection,
    inspectCsvTextChunk,
    scanCsvSeparatorLine
} from '../../../src/core/export-encoding.ts';

const TRUNCATED_COPY_NOTICE =
    'Copy blocked: selection contains truncated data. Use Open Full Content for one cell or Export for complete rows.';
let isClearingSelectedCellValues = false;

function cellSelectionSignature() {
    return state.selectedCells.map(cell => (
        `${typeof cell.rowId}:${String(cell.rowId)}\u0000${cell.colIdx}`
    )).join('\u0001');
}

// The shape of a copy: one cell, one line of fields, or several lines.
// encodeSpreadsheetText writes a field for each.
function spreadsheetLayout(lineCount, fieldCount) {
    if (lineCount > 1) return 'lines';
    return fieldCount > 1 ? 'line' : 'cell';
}

const SEPARATOR_OR_QUOTE = /[",;:|\\/ ]/;

function quoteSpreadsheetField(field) {
    return `"${field.replace(/"/g, '""')}"`;
}

function quoteSpreadsheetSeparators(field) {
    return SEPARATOR_OR_QUOTE.test(field) ? quoteSpreadsheetField(field) : field;
}

/**
 * One text field (a TEXT value or a column name) as Copy for Spreadsheet
 * writes it for a copy of the given layout. Tabs and line breaks become
 * spaces. A field whose first significant character starts a formula gets
 * the apostrophe the CSV export gives it, from the export's own check.
 * - One cell: nothing else.
 * - One line: a field whose first significant character is a double quote
 *   is quoted whole with its quotes doubled. Significant means after what the
 *   formula check skips.
 * - Several lines: every field holding a double quote or one of , ; : | \ /
 *   and space is quoted.
 */
export function encodeSpreadsheetText(text, layout = 'line') {
    const field = text.replace(/\r\n|[\t\r\n]/g, ' ');
    const inspection = createCsvTextInspection();
    inspectCsvTextChunk(inspection, field);
    const guarded = inspection.dangerousPrefix ? `'${field}` : field;
    if (layout === 'lines') return quoteSpreadsheetSeparators(guarded);
    if (layout === 'cell' || inspection.dangerousPrefix) return guarded;
    const quoteAt = field.indexOf('"');
    if (quoteAt >= 0) {
        // The check's prefix stays open across the characters it skips.
        const lead = createCsvTextInspection();
        inspectCsvTextChunk(lead, field.slice(0, quoteAt));
        if (lead.prefixOpen) return quoteSpreadsheetField(field);
    }
    return field;
}

/**
 * A cell as Copy for Spreadsheet writes it. Only TEXT is encoded: a number,
 * and SQLite's exact text for one, keep their sign as the CSV export keeps it.
 */
function spreadsheetCellText(row, rowIdx, colIdx, fallbackValue, layout) {
    const exactText = row ? getExactIntegerText(rowIdx, colIdx) : undefined;
    const value = row ? exactText ?? getCellValue(row, colIdx) : fallbackValue;
    if (value === null || value === undefined) return '';
    if (value instanceof Uint8Array) return '[BLOB]';
    if (typeof value === 'string' && exactText === undefined) return encodeSpreadsheetText(value, layout);
    return layout === 'lines' ? quoteSpreadsheetSeparators(String(value)) : String(value);
}

/**
 * The lines of a copy for a spreadsheet. A copy of several lines whose first
 * non-empty line is one field that reads as "sep=" and a character, or as
 * scanCsvSeparatorLine reads it, gets the apostrophe encodeCsvFirstField
 * gives such a CSV field.
 */
function joinSpreadsheetLines(lines, layout) {
    const first = layout === 'lines' ? lines.findIndex(line => line !== '') : -1;
    if (first < 0 || lines[first].includes('\t')) return lines.join('\n');
    const field = lines[first];
    const value = field.startsWith('"') ? field.slice(1, -1).replace(/""/g, '"') : field;
    // Compared without NUL.
    const read = value.replace(/\0/g, '');
    if (!/^\uFEFF?sep=.$/isu.test(read) && !scanCsvSeparatorLine({ kept: '' }, read)) return lines.join('\n');
    return lines.map((line, index) => index === first ? quoteSpreadsheetField(`'${value}`) : line).join('\n');
}

/** A copy that starts with U+FFFE gets an apostrophe in front. */
function guardSpreadsheetStart(text) {
    return text.startsWith('\uFFFE') ? `'${text}` : text;
}

// Ctrl/Cmd+C of several cells or of rows writes tab-separated lines, which a
// spreadsheet reads back as one cell per field. encodeCopiedText writes a text
// field (a TEXT value or a column name) of such a copy:
// - A field whose first character, after white space and control and format
//   characters, is = or ＝ gets an apostrophe in front, as the CSV export gives
//   one, so that it is read as text.
// - A field that holds a tab or a line break, or starts with a double quote
//   (after those same characters) or with U+FFFE, is written in double quotes
//   with its quotes doubled and every line break as LF.
// - In a copy of several lines, a field is written in double quotes as well
//   when it holds an odd number of double quotes, or when an = or ＝ in it
//   follows one of , ; : | \ / with only white space, control and format
//   characters and double quotes between. So is a field where such an = follows
//   a space, unless only spaces come between the last space and the = and the
//   characters after the = up to the next space are all = ＝ < > ! ~.
// - In a copy of several lines that holds a field written in double quotes
//   with an = or ＝ in it, a field with an inner double quote that its own text
//   does not close (hasUnclosedInnerQuote) is written in double quotes too.
// A copy of one cell is the value as stored.
const COPY_FORMULA_START = /^[\p{White_Space}\p{Cc}\p{Cf}]*[=＝]/u;
const COPY_QUOTED_FIELD = /[\t\r\n]|^\uFFFE|^[\p{White_Space}\p{Cc}\p{Cf}]*"/u;
const COPY_DETECTED_SEPARATOR = /[,;:|\\/]/;
const COPY_BETWEEN_SEPARATOR_AND_EQUALS = /[\p{White_Space}\p{Cc}\p{Cf}"]/u;
const COPY_OPERATOR_CHARACTERS = /^[=＝<>!~]*$/;

function hasSeparatorBeforeEquals(text) {
    for (let index = text.search(/[=＝]/); index >= 0 && index < text.length; index++) {
        if (text[index] !== '=' && text[index] !== '＝') continue;
        let start = index;
        while (start > 0 && COPY_BETWEEN_SEPARATOR_AND_EQUALS.test(text[start - 1])) start--;
        if (start > 0 && COPY_DETECTED_SEPARATOR.test(text[start - 1])) return true;
        const between = text.slice(start, index);
        const space = between.lastIndexOf(' ');
        if (space < 0) continue;
        if (space < between.length - 1) return true;
        const end = text.indexOf(' ', index + 1);
        if (!COPY_OPERATOR_CHARACTERS.test(text.slice(index + 1, end < 0 ? text.length : end))) return true;
    }
    return false;
}

function hasOddQuoteCount(text) {
    let count = 0;
    for (let index = text.indexOf('"'); index >= 0; index = text.indexOf('"', index + 1)) count++;
    return count % 2 === 1;
}

/**
 * Whether a double quote in the field could open a quoted part that its own
 * text does not close: a double quote after one of , ; : | \ / or after a
 * space, with only spaces and NUL between, when no later lone double quote
 * closes it. A lone double quote closes it when that same character, or spaces
 * and then the end of the field, come after it; after a space, so does a space.
 * Two double quotes in a row are skipped together.
 */
function hasUnclosedInnerQuote(field) {
    const text = field.replace(/\0/g, '');
    for (let open = text.indexOf('"'); open >= 0; open = text.indexOf('"', open + 1)) {
        let before = open;
        while (before > 0 && text[before - 1] === ' ') before--;
        if (before === 0) continue;
        const ends = COPY_DETECTED_SEPARATOR.test(text[before - 1]) ? [text[before - 1]] : [];
        if (before < open) ends.push(' ');
        if (ends.some(end => !closesInnerQuote(text, open, end))) return true;
    }
    return false;
}

function closesInnerQuote(text, open, end) {
    for (let index = open + 1; index < text.length; index++) {
        if (text[index] !== '"') continue;
        if (text[index + 1] === '"') {
            index++;
            continue;
        }
        let after = index + 1;
        if (end === ' ' && text[after] === ' ') return true;
        while (text[after] === ' ') after++;
        if (after === text.length || text[after] === end) return true;
    }
    return false;
}

function encodeCopiedText(text, severalLines, innerQuotes = false) {
    const field = COPY_FORMULA_START.test(text) ? `'${text}` : text;
    if (!COPY_QUOTED_FIELD.test(text) && !(severalLines && (
        hasOddQuoteCount(text)
        || hasSeparatorBeforeEquals(text)
        || (innerQuotes && hasUnclosedInnerQuote(text))
    ))) {
        return field;
    }
    return `"${field.replace(/\r\n?/g, '\n').replace(/"/g, '""')}"`;
}

/** A cell of a copy of several cells or rows, as encodeCopiedText writes it. */
function copiedCellText(value, severalLines, innerQuotes) {
    if (value === null || value === undefined) return '';
    if (value instanceof Uint8Array) return '[BLOB]';
    return typeof value === 'string' ? encodeCopiedText(value, severalLines, innerQuotes) : String(value);
}

/**
 * The tab-separated lines of a copy of several cells or rows, from the values
 * of each line. When a field written in double quotes holds an = or ＝, a field
 * with an inner double quote that its own text does not close
 * (hasUnclosedInnerQuote) is written in double quotes as well.
 */
function copiedLines(valueRows, severalLines) {
    const fields = valueRows.map(values => values.map(value => copiedCellText(value, severalLines, false)));
    const quotedEquals = severalLines && fields.some(line => line.some(field => (
        field.startsWith('"') && /[=＝]/.test(field)
    )));
    if (!quotedEquals) return fields.map(line => line.join('\t'));
    return valueRows.map(values => values.map(value => copiedCellText(value, true, true)).join('\t'));
}

/**
 * The lines of a copy of several lines. A line that is `sep=` and one
 * character, or that in double quotes, gets an apostrophe in front, inside the
 * double quote when it starts with one. That applies to the first line that is
 * not empty, and to each next line while the lines before end inside double
 * quotes. NUL, and one U+FEFF at the start of the copy, are left out of the
 * comparison.
 */
function joinCopiedLines(lines) {
    const text = lines.join('\n');
    if (lines.length < 2 && !text.includes('\n')) return text;
    const physical = text.split('\n');
    let insideQuotes = false;
    for (let index = 0; index < physical.length; index++) {
        const line = index === 0 ? physical[0].replace(/^\uFEFF/, '') : physical[index];
        const read = line.replace(/\0/g, '');
        if (read === '') continue;
        if (/^sep=[\s\S]$/i.test(read)) physical[index] = `'${physical[index]}`;
        else if (/^"sep=[\s\S]"$/i.test(read)) physical[index] = physical[index].replace('"', '"\'');
        for (const character of read) {
            if (character === '"') insideQuotes = !insideQuotes;
        }
        if (!insideQuotes) break;
    }
    return physical.join('\n');
}

function refuseTruncatedCellSelection() {
    if (state.selectedCells.some(cell => getOversizedCellMetadata(cell.rowIdx, cell.colIdx))) {
        updateStatus(TRUNCATED_COPY_NOTICE);
        return true;
    }
    return false;
}

function refuseTruncatedRowSelection() {
    for (let rowIdx = 0; rowIdx < state.gridData.length; rowIdx++) {
        const row = state.gridData[rowIdx];
        const rowId = state.selectedTableType === 'table'
            ? row[0]
            : state.currentPageIndex * getPageSize() + rowIdx;
        if (!state.selectedRowIds.has(rowId)) continue;
        if (state.tableColumns.some((_column, colIdx) => (
            getOversizedCellMetadata(rowIdx, colIdx)
        ))) {
            updateStatus(TRUNCATED_COPY_NOTICE);
            return true;
        }
    }
    return false;
}

export async function copyCellsToClipboard({ forSpreadsheet = false } = {}) {
    if (state.selectedCells.length === 0) return;
    if (refuseTruncatedCellSelection()) return;

    try {
        let clipboardText;

        if (state.selectedCells.length === 1) {
            const cell = state.selectedCells[0];
            const row = state.gridData[cell.rowIdx];
            const value = row
                ? getCellValueForDisplay(row, cell.rowIdx, cell.colIdx)
                : cell.value;
            if (forSpreadsheet) {
                clipboardText = spreadsheetCellText(row, cell.rowIdx, cell.colIdx, cell.value, 'cell');
            } else if (value === null || value === undefined) {
                clipboardText = '';
            } else if (value instanceof Uint8Array) {
                clipboardText = '[BLOB]';
            } else {
                clipboardText = String(value);
            }
        } else {
            // Organize into grid
            const selectedRows = new Set(state.selectedCells.map(c => c.rowIdx));
            const selectedColumns = new Set(state.selectedCells.map(c => c.colIdx));
            const rows = getOrderedRowIndices().filter(index => selectedRows.has(index));
            const cols = getOrderedColumnIndices().filter(index => selectedColumns.has(index));

            const cellMap = new Map();
            for (const cell of state.selectedCells) {
                const row = state.gridData[cell.rowIdx];
                cellMap.set(
                    `${cell.rowIdx},${cell.colIdx}`,
                    row ? getCellValueForDisplay(row, cell.rowIdx, cell.colIdx) : cell.value
                );
            }

            const layout = forSpreadsheet ? spreadsheetLayout(rows.length, cols.length) : undefined;
            // One row of values without line breaks is one line; anything else is several.
            const severalLines = rows.length > 1 || [...cellMap.values()].some(value => (
                typeof value === 'string' && /[\r\n]/.test(value)
            ));
            const lines = [];
            const valueRows = [];
            for (const rowIdx of rows) {
                const rowValues = [];
                for (const colIdx of cols) {
                    const key = `${rowIdx},${colIdx}`;
                    if (forSpreadsheet) {
                        rowValues.push(cellMap.has(key)
                            ? spreadsheetCellText(state.gridData[rowIdx], rowIdx, colIdx, cellMap.get(key), layout)
                            : '');
                        continue;
                    }
                    rowValues.push(cellMap.has(key) ? cellMap.get(key) : '');
                }
                if (forSpreadsheet) lines.push(rowValues.join('\t'));
                else valueRows.push(rowValues);
            }
            clipboardText = forSpreadsheet
                ? joinSpreadsheetLines(lines, layout)
                : joinCopiedLines(copiedLines(valueRows, severalLines));
        }
        if (forSpreadsheet) clipboardText = guardSpreadsheetStart(clipboardText);

        await navigator.clipboard.writeText(clipboardText);
        updateStatus(`Copied ${state.selectedCells.length} cell${state.selectedCells.length > 1 ? 's' : ''}`);

    } catch (err) {
        console.error('Copy failed:', err);
        updateStatus('Copy failed: ' + getErrorMessage(err));
    }
}

export async function copySelectedRowsToClipboard({ forSpreadsheet = false } = {}) {
    if (state.selectedRowIds.size === 0) return;
    if (refuseTruncatedRowSelection()) return;

    try {
        // Collect rows
        const dataRows = [];
        const spreadsheetRows = [];
        for (const i of getOrderedRowIndices()) {
            // Derive row ID to check against the selection set.
            // For tables, the row ID is always at index 0.
            // For views (which lack rowid), use the calculated pagination index.
            const row = state.gridData[i];
            let rowId;
            if (state.selectedTableType === 'table') {
                rowId = row[0];
            } else {
                rowId = state.currentPageIndex * getPageSize() + i;
            }

            if (state.selectedRowIds.has(rowId)) {
                if (forSpreadsheet) {
                    spreadsheetRows.push(i);
                    continue;
                }
                // The values of the row; copiedLines writes them below.
                dataRows.push(getOrderedColumnIndices().map(colIdx => getCellValueForDisplay(row, i, colIdx)));
            }
        }

        let clipboardText;
        if (forSpreadsheet) {
            // The layout is known once the rows are: the header line and each row.
            const columns = getOrderedColumnIndices();
            const layout = spreadsheetLayout(1 + spreadsheetRows.length, columns.length);
            for (const i of spreadsheetRows) {
                dataRows.push(columns
                    .map(colIdx => spreadsheetCellText(state.gridData[i], i, colIdx, undefined, layout))
                    .join('\t'));
            }
            const headers = columns
                .map(colIdx => encodeSpreadsheetText(String(state.tableColumns[colIdx].name), layout))
                .join('\t');
            clipboardText = guardSpreadsheetStart(joinSpreadsheetLines([headers, ...dataRows], layout));
        } else {
            // A row copy is always the header line and at least one row.
            const names = getOrderedColumnIndices().map(colIdx => String(state.tableColumns[colIdx].name));
            clipboardText = joinCopiedLines(copiedLines([names, ...dataRows], true));
        }

        await navigator.clipboard.writeText(clipboardText);
        updateStatus(`Copied ${dataRows.length} row${dataRows.length > 1 ? 's' : ''} to clipboard`);

    } catch (err) {
        console.error('Copy failed:', err);
        updateStatus('Copy failed: ' + getErrorMessage(err));
    }
}

/** Copy for Spreadsheet: the selection Ctrl/Cmd+C copies, cells before rows. */
export async function copySelectionForSpreadsheet() {
    if (state.selectedCells.length > 0) {
        await copyCellsToClipboard({ forSpreadsheet: true });
    } else if (state.selectedRowIds.size > 0) {
        await copySelectedRowsToClipboard({ forSpreadsheet: true });
    } else {
        updateStatus('Select cells or rows to copy');
    }
}

export async function clearSelectedCellValues() {
    if (isClearingSelectedCellValues || state.selectedCells.length === 0) return;
    const tableBlockReason = getTableMutationBlockReason();
    if (tableBlockReason) {
        updateStatus(tableBlockReason);
        return;
    }
    for (const cell of state.selectedCells) {
        const mutationBlockReason = getCellMutationBlockReason(cell.rowIdx, cell.colIdx);
        if (mutationBlockReason) {
            updateStatus(mutationBlockReason);
            return;
        }
    }

    const updates = [];
    for (const cell of state.selectedCells) {
        const column = state.tableColumns[cell.colIdx];
        if (!column) continue;

        const isNotNull = column.notnull === 1;
        const newValue = isNotNull ? '' : null;

        updates.push({
            rowId: cell.rowId,
            column: column.name,
            value: newValue,
            originalValue: cell.value,
            rowIdx: cell.rowIdx,
            colIdx: cell.colIdx
        });
    }

    const label = `Clear ${updates.length} cell${updates.length > 1 ? 's' : ''}`;
    const targetTable = state.selectedTable;
    const targetSelectionSignature = cellSelectionSignature();
    isClearingSelectedCellValues = true;
    try {
        if (updates.length > LARGE_CHANGE_WARNING_THRESHOLD && !(await confirmLargeChange(updates.length, 'cells'))) return;
        updateStatus('Clearing cells...');
        const contentGenerationBeforeClear = state.contentGeneration;
        const outcomes = await backendApi.updateCellBatch(targetTable, updates, label);
        // Cleared values may leave an active filter's match set, so the
        // table's cached filtered counts are no longer trustworthy.
        noteCellValuesChanged(targetTable);
        const stillOnTargetTable = state.selectedTable === targetTable;
        for (const outcome of stillOnTargetTable ? outcomes ?? [] : []) {
            const currentCell = resolveDisplayedCell(
                targetTable,
                outcome.rowId,
                outcome.columnName
            ) ?? (outcome.newRowId !== undefined
                ? resolveDisplayedCell(
                    targetTable,
                    outcome.newRowId,
                    outcome.columnName
                )
                : null);
            remapDisplayedRowIdentity(
                targetTable,
                outcome.rowId,
                outcome.newRowId,
                currentCell
            );
        }

        // Resolve the live cell by identity: a sort or reload may have moved
        // both indices while the mutation was pending.
        for (const update of stillOnTargetTable ? updates : []) {
            const currentCell = resolveDisplayedCell(targetTable, update.rowId, update.column);
            if (!currentCell) continue;
            state.gridData[currentCell.rowIdx][currentCell.colIdx + getRowDataOffset()] = update.value;
        }

        if (stillOnTargetTable && cellSelectionSignature() === targetSelectionSignature) {
            state.selectedCells = [];
            state.lastSelectedCell = null;
            state.selectedColumns.clear();
        }

        if (stillOnTargetTable) {
            await reloadAfterOwnMutation(
                contentGenerationBeforeClear,
                () => state.selectedTable === targetTable
            );
            updateToolbarButtons();
            updateStatus(`${label} - Ctrl+S to save`);
        }

    } catch (err) {
        console.error('Clear cells failed:', err);
        if (state.selectedTable === targetTable) updateStatus(`Clear failed: ${getErrorMessage(err)}`);
    } finally {
        isClearingSelectedCellValues = false;
    }
}
