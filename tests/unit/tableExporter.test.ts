
import './vscode_mock_setup'; // Must be first
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert';
import * as fsPromises from 'node:fs/promises';
import * as path from 'node:path';
import * as fsSync from 'node:fs';
import * as os from 'node:os';
import * as childProcess from 'node:child_process';
import {
    exportToJson,
    exportToCsv,
    exportToSql,
    exportTableCommand,
    exportTableToLocalFileForTests,
    CappedWorkspaceSink,
    EXPORT_CELL_CHUNK_BYTES,
    getFormatHelper,
    streamTableExport
} from '../../src/tableExporter';
import { CellValue, DatabaseOperations, ExportOptions, RecordId } from '../../src/core/types';
import { mockVscode } from './mocks/vscode';
import { DocumentRegistry } from '../../src/documentRegistry';
import { createDatabaseEngine, WasmDatabaseEngine } from '../../src/core/sqlite-db';
import {
    createCsvTextInspection,
    guardExcelFieldText,
    inspectCsvTextChunk,
    unguardExcelFieldText
} from '../../src/core/export-encoding';
import { serializeOperations } from '../../src/core/operation-serializer';
import { parseImport, type ImportData } from '../../src/core/bulk-import';
import { NO_FILE_SYMLINKS } from './helpers/symlinks';
import { accessEntryTools, nfs4Lists } from '../../src/posixAccessEntries';

async function collectStreamingExport(
    operations: DatabaseOperations,
    table: string,
    columns: string[],
    options: ExportOptions,
    cancellation?: Parameters<typeof streamTableExport>[5]
): Promise<{ content: string; chunks: string[]; rowCount: number }> {
    const chunks: string[] = [];
    const rowCount = await streamTableExport(
        operations,
        table,
        columns,
        options,
        {
            write: async (chunk: string) => {
                chunks.push(chunk);
            }
        },
        cancellation
    );
    return { content: chunks.join(''), chunks, rowCount };
}

function parseCsvRecords(csv: string): string[][] {
    const records: string[][] = [];
    let record: string[] = [];
    let field = '';
    let quoted = false;

    const finishRecord = (): void => {
        record.push(field);
        records.push(record);
        record = [];
        field = '';
    };

    for (let index = 0; index < csv.length; index++) {
        const character = csv[index];
        if (quoted) {
            if (character === '"') {
                if (csv[index + 1] === '"') {
                    field += '"';
                    index++;
                } else {
                    quoted = false;
                }
            } else {
                field += character;
            }
            continue;
        }

        if (character === '"') {
            assert.strictEqual(field, '', 'CSV quote started after unquoted content');
            quoted = true;
        } else if (character === ',') {
            record.push(field);
            field = '';
        } else if (character === '\r' || character === '\n') {
            if (character === '\r' && csv[index + 1] === '\n') index++;
            finishRecord();
        } else {
            field += character;
        }
    }

    assert.strictEqual(quoted, false, 'CSV record ended inside a quoted field');
    if (field || record.length > 0 || csv.length === 0) finishRecord();
    return records;
}

function firstNonIgnorableCsvCodePoint(text: string): string | undefined {
    for (const codePoint of text) {
        if (!/^(?:\p{White_Space}|\p{Cc}|\p{Cf})$/u.test(codePoint)) {
            return codePoint;
        }
    }
    return undefined;
}

describe('CSV text inspection', () => {
    it('keeps an ignorable cross-chunk prefix open for every formula operator', () => {
        const prefixChunks = [' ', '\t', '\r', '\n', '\0', '\uFEFF', '\u200B', '\u2003'];

        for (const operator of ['=', '+', '-', '@', '\uFF1D', '\uFF0B', '\uFF0D', '\uFF20']) {
            const inspection = createCsvTextInspection();
            for (const chunk of prefixChunks) {
                inspectCsvTextChunk(inspection, chunk);
                assert.strictEqual(inspection.dangerousPrefix, false, operator);
                assert.strictEqual(inspection.prefixOpen, true, operator);
            }

            inspectCsvTextChunk(inspection, `${operator}1`);
            assert.deepStrictEqual(
                inspection,
                { dangerousPrefix: true, prefixOpen: false, needsQuotes: true },
                operator
            );
        }
    });

    it('continues detecting RFC quote triggers after prefix inspection closes', () => {
        for (const chunk of [',', '"', '\r', '\n']) {
            const inspection = createCsvTextInspection();
            inspectCsvTextChunk(inspection, 'ordinary');
            assert.deepStrictEqual(
                inspection,
                { dangerousPrefix: false, prefixOpen: false, needsQuotes: false }
            );

            inspectCsvTextChunk(inspection, chunk);
            assert.deepStrictEqual(
                inspection,
                { dangerousPrefix: false, prefixOpen: false, needsQuotes: true },
                JSON.stringify(chunk)
            );
        }
    });
});

describe('streamTableExport golden parity', () => {
    it('emits headers for empty CSV/Excel results and preserves JSON/SQL empty shapes', async () => {
        const database = await createDatabaseEngine({
            content: null,
            maxSize: 0,
            readOnlyMode: false
        });
        const operations = database.operations!;
        await operations.executeQuery('CREATE TABLE stage_e_empty (id INTEGER, name TEXT)');

        try {
            const csv = await collectStreamingExport(
                operations,
                'stage_e_empty',
                ['id', 'name'],
                { format: 'csv' }
            );
            const excel = await collectStreamingExport(
                operations,
                'stage_e_empty',
                ['id', 'name'],
                { format: 'excel' }
            );
            const json = await collectStreamingExport(
                operations,
                'stage_e_empty',
                ['id', 'name'],
                { format: 'json' }
            );
            const sql = await collectStreamingExport(
                operations,
                'stage_e_empty',
                ['id', 'name'],
                { format: 'sql' }
            );

            assert.deepStrictEqual(
                [csv.content, excel.content, json.content, sql.content],
                ['id,name', '\uFEFFid,name', '[]', '']
            );
            assert.deepStrictEqual(
                [csv.rowCount, excel.rowCount, json.rowCount, sql.rowCount],
                [0, 0, 0, 0]
            );
        } finally {
            (operations as WasmDatabaseEngine).shutdown();
        }
    });

    it('exports exact signed int64 bytes through CSV, Excel, JSON, and SQL', async () => {
        const database = await createDatabaseEngine({
            content: null,
            maxSize: 0,
            readOnlyMode: false
        });
        const operations = database.operations!;
        await operations.executeQuery(
            'CREATE TABLE stage_e_int64 (value); ' +
            'INSERT INTO stage_e_int64 VALUES ' +
            '(9007199254740993), (9223372036854775807), (-9223372036854775808)'
        );
        const decimalLines =
            '9007199254740993\n' +
            '9223372036854775807\n' +
            '-9223372036854775808';

        try {
            const csv = await collectStreamingExport(
                operations,
                'stage_e_int64',
                ['value'],
                { format: 'csv' }
            );
            assert.strictEqual(csv.content, `value\n${decimalLines}`);

            const excel = await collectStreamingExport(
                operations,
                'stage_e_int64',
                ['value'],
                { format: 'excel' }
            );
            assert.strictEqual(excel.content, `\uFEFFvalue\n${decimalLines}`);

            const json = await collectStreamingExport(
                operations,
                'stage_e_int64',
                ['value'],
                { format: 'json' }
            );
            assert.strictEqual(
                json.content,
                '[\n' +
                '  {\n    "value": 9007199254740993\n  },\n' +
                '  {\n    "value": 9223372036854775807\n  },\n' +
                '  {\n    "value": -9223372036854775808\n  }\n' +
                ']'
            );

            const sql = await collectStreamingExport(
                operations,
                'stage_e_int64',
                ['value'],
                { format: 'sql' }
            );
            assert.strictEqual(
                sql.content,
                'INSERT INTO "stage_e_int64" ("value") VALUES (9007199254740993);\n' +
                'INSERT INTO "stage_e_int64" ("value") VALUES (9223372036854775807);\n' +
                'INSERT INTO "stage_e_int64" ("value") VALUES (-9223372036854775808);'
            );

            await operations.executeQuery('CREATE TABLE stage_e_int64_copy (value)');
            await operations.executeQuery(
                sql.content.replaceAll('"stage_e_int64"', '"stage_e_int64_copy"')
            );
            const restored = await operations.executeQuery(
                'SELECT typeof(value), CAST(value AS TEXT) FROM stage_e_int64_copy ORDER BY rowid'
            );
            assert.deepStrictEqual(restored[0].rows, [
                ['integer', '9007199254740993'],
                ['integer', '9223372036854775807'],
                ['integer', '-9223372036854775808']
            ]);
        } finally {
            (operations as WasmDatabaseEngine).shutdown();
        }
    });

    it('neutralizes bounded CSV and Excel TEXT formulas and headers without changing numeric negatives', async () => {
        const database = await createDatabaseEngine({
            content: null,
            maxSize: 0,
            readOnlyMode: false
        });
        const operations = database.operations!;
        await operations.executeQuery(
            'CREATE TABLE stage_csv_formula (' +
            '"=header" TEXT, integer_value INTEGER, real_value REAL' +
            ')'
        );
        await operations.executeQuery(
            'INSERT INTO stage_csv_formula VALUES (?, ?, ?)',
            ['\uFEFF@SUM(A1:A2)', -42, -1.25]
        );

        try {
            const csv = await collectStreamingExport(
                operations,
                'stage_csv_formula',
                ['=header', 'integer_value', 'real_value'],
                { format: 'csv' }
            );
            const excel = await collectStreamingExport(
                operations,
                'stage_csv_formula',
                ['=header', 'integer_value', 'real_value'],
                { format: 'excel' }
            );
            const expected =
                '"\'=header",integer_value,real_value\n' +
                '"\'\uFEFF@SUM(A1:A2)",-42,-1.25';

            assert.strictEqual(csv.content, expected);
            assert.strictEqual(excel.content, '\uFEFF' + expected);
            const parsed = parseCsvRecords(csv.content);
            assert.strictEqual(firstNonIgnorableCsvCodePoint(parsed[0][0]), "'");
            assert.strictEqual(firstNonIgnorableCsvCodePoint(parsed[1][0]), "'");
            assert.deepStrictEqual(parsed[1].slice(1), ['-42', '-1.25']);
        } finally {
            (operations as WasmDatabaseEngine).shutdown();
        }
    });

    for (const testCase of [
        {
            format: 'csv' as const,
            expected: 'value\n[SQLite TEXT bytes; encoding=utf-8; base64=gA==]'
        },
        {
            format: 'excel' as const,
            expected: '\uFEFFvalue\n[SQLite TEXT bytes; encoding=utf-8; base64=gA==]'
        },
        {
            format: 'json' as const,
            expected:
                '[\n' +
                '  {\n' +
                '    "value": {"$sqliteExplorerTextBytes":{"encoding":"utf-8","base64":"gA=="}}\n' +
                '  }\n' +
                ']'
        },
        {
            format: 'sql' as const,
            expected: 'INSERT INTO "stage_e_invalid_text" ("value") VALUES (CAST(X\'80\' AS TEXT));'
        }
    ]) {
        it(`exports unrepresentable TEXT bytes faithfully in ${testCase.format.toUpperCase()}`, async () => {
            const database = await createDatabaseEngine({
                content: null,
                maxSize: 0,
                readOnlyMode: false
            });
            const operations = database.operations!;
            await operations.executeQuery(
                'CREATE TABLE stage_e_invalid_text (value TEXT); ' +
                "INSERT INTO stage_e_invalid_text VALUES (CAST(X'80' AS TEXT))"
            );

            try {
                const exported = await collectStreamingExport(
                    operations,
                    'stage_e_invalid_text',
                    ['value'],
                    { format: testCase.format }
                );
                assert.strictEqual(exported.content, testCase.expected);

                if (testCase.format === 'sql') {
                    await operations.executeQuery(
                        'CREATE TABLE stage_e_invalid_text_copy (value TEXT)'
                    );
                    await operations.executeQuery(
                        exported.content.replace(
                            '"stage_e_invalid_text"',
                            '"stage_e_invalid_text_copy"'
                        )
                    );
                    const restored = await operations.executeQuery(
                        'SELECT typeof(value), hex(CAST(value AS BLOB)) ' +
                        'FROM stage_e_invalid_text_copy'
                    );
                    assert.deepStrictEqual(restored[0].rows, [['text', '80']]);
                }
            } finally {
                (operations as WasmDatabaseEngine).shutdown();
            }
        });
    }

    it('preserves bounded CSV, JSON, and SQL bytes including options and NUL text', async () => {
        const database = await createDatabaseEngine({
            content: null,
            maxSize: 0,
            readOnlyMode: false
        });
        const operations = database.operations!;
        await operations.executeQuery(
            'CREATE TABLE stage_e_golden (' +
            'id INTEGER, name TEXT, note TEXT, payload BLOB, nul TEXT, nullable)'
        );
        await operations.executeQuery(
            'INSERT INTO stage_e_golden VALUES (?, ?, ?, ?, CAST(? AS TEXT), ?), ' +
            '(?, ?, ?, ?, ?, ?)',
            [
                1,
                'Alice',
                'comma, "quote"\nline',
                new Uint8Array([0, 1, 2, 253, 254, 255]),
                new TextEncoder().encode('before\0after'),
                null,
                2,
                "O'Reilly 😀",
                'plain',
                new Uint8Array(),
                'ok',
                3.5
            ]
        );
        const columns = ['id', 'name', 'note', 'payload', 'nul', 'nullable'];
        const boundedRows: CellValue[][] = [
            [
                1,
                'Alice',
                'comma, "quote"\nline',
                new Uint8Array([0, 1, 2, 253, 254, 255]),
                'before\0after',
                null
            ],
            [2, "O'Reilly 😀", 'plain', new Uint8Array(), 'ok', 3.5]
        ];

        try {
            const csv = await collectStreamingExport(
                operations,
                'stage_e_golden',
                columns,
                { format: 'csv', header: true }
            );
            assert.strictEqual(csv.rowCount, 2);
            assert.strictEqual(csv.content, exportToCsv(columns, boundedRows, true));
            assert.strictEqual(
                csv.content,
                'id,name,note,payload,nul,nullable\n' +
                '1,Alice,"comma, ""quote""\nline",[BLOB],before\0after,\n' +
                "2,O'Reilly 😀,plain,[BLOB],ok,3.5"
            );

            const csvWithoutHeader = await collectStreamingExport(
                operations,
                'stage_e_golden',
                columns,
                { format: 'csv', header: false }
            );
            assert.strictEqual(
                csvWithoutHeader.content,
                exportToCsv(columns, boundedRows, false)
            );
            assert.strictEqual(
                csvWithoutHeader.content,
                '1,Alice,"comma, ""quote""\nline",[BLOB],before\0after,\n' +
                "2,O'Reilly 😀,plain,[BLOB],ok,3.5"
            );

            const json = await collectStreamingExport(
                operations,
                'stage_e_golden',
                columns,
                { format: 'json' }
            );
            assert.strictEqual(json.content, exportToJson(columns, boundedRows));
            assert.strictEqual(
                json.content,
                '[\n' +
                '  {\n' +
                '    "id": 1,\n' +
                '    "name": "Alice",\n' +
                '    "note": "comma, \\"quote\\"\\nline",\n' +
                '    "payload": "AAEC/f7/",\n' +
                '    "nul": "before\\u0000after",\n' +
                '    "nullable": null\n' +
                '  },\n' +
                '  {\n' +
                '    "id": 2,\n' +
                '    "name": "O\'Reilly 😀",\n' +
                '    "note": "plain",\n' +
                '    "payload": "",\n' +
                '    "nul": "ok",\n' +
                '    "nullable": 3.5\n' +
                '  }\n' +
                ']'
            );

            const sql = await collectStreamingExport(
                operations,
                'stage_e_golden',
                columns,
                { format: 'sql', includeTableName: true }
            );
            assert.strictEqual(
                sql.content,
                exportToSql('stage_e_golden', columns, boundedRows, true)
            );
            assert.strictEqual(
                sql.content,
                'INSERT INTO "stage_e_golden" ("id", "name", "note", "payload", "nul", "nullable") ' +
                'VALUES (1, \'Alice\', \'comma, "quote"\nline\', X\'000102fdfeff\', ' +
                '(\'before\' || char(0) || \'after\'), NULL);\n' +
                'INSERT INTO "stage_e_golden" ("id", "name", "note", "payload", "nul", "nullable") ' +
                'VALUES (2, \'O\'\'Reilly 😀\', \'plain\', X\'\', \'ok\', 3.5);'
            );

            const sqlWithoutTableName = await collectStreamingExport(
                operations,
                'stage_e_golden',
                ['id'],
                { format: 'sql', includeTableName: false }
            );
            assert.strictEqual(
                sqlWithoutTableName.content,
                exportToSql('stage_e_golden', ['id'], [[1], [2]], false)
            );
            assert.strictEqual(
                sqlWithoutTableName.content,
                'INSERT INTO table_name ("id") VALUES (1);\n' +
                'INSERT INTO table_name ("id") VALUES (2);'
            );
        } finally {
            (operations as WasmDatabaseEngine).shutdown();
        }
    });

    it('round-trips desktop SQL and JSON exports across BLOB, embedded NUL text, and int64 cells', async () => {
        const database = await createDatabaseEngine({
            content: null,
            maxSize: 0,
            readOnlyMode: false
        });
        const operations = database.operations!;
        await operations.executeQuery(
            'CREATE TABLE desktop_roundtrip (payload BLOB, nul_text TEXT, exact_int INTEGER)'
        );
        await operations.executeQuery(
            'INSERT INTO desktop_roundtrip VALUES (?, CAST(? AS TEXT), 9007199254740993)',
            [new Uint8Array([0, 1, 2, 253, 254, 255]), new TextEncoder().encode('before\0after')]
        );

        const assertRestored = async (table: string) => {
            const restored = await operations.executeQuery(
                `SELECT hex(payload), hex(CAST(nul_text AS BLOB)), typeof(exact_int), ` +
                `CAST(exact_int AS TEXT) FROM "${table}"`
            );
            assert.deepStrictEqual(restored[0].rows, [[
                '000102FDFEFF',
                '6265666F7265006166746572',
                'integer',
                '9007199254740993'
            ]]);
        };

        try {
            const sql = await collectStreamingExport(
                operations,
                'desktop_roundtrip',
                ['payload', 'nul_text', 'exact_int'],
                { format: 'sql' }
            );
            await operations.executeQuery(
                'CREATE TABLE desktop_sql_copy (payload BLOB, nul_text TEXT, exact_int INTEGER)'
            );
            await operations.executeQuery(
                sql.content.replaceAll('"desktop_roundtrip"', '"desktop_sql_copy"')
            );
            await assertRestored('desktop_sql_copy');

            const json = await collectStreamingExport(
                operations,
                'desktop_roundtrip',
                ['payload', 'nul_text', 'exact_int'],
                { format: 'json' }
            );
            assert.match(json.content, /"exact_int": 9007199254740993/);
            const [row] = JSON.parse(json.content);
            await operations.executeQuery(
                'CREATE TABLE desktop_json_copy (payload BLOB, nul_text TEXT, exact_int INTEGER)'
            );
            await operations.executeQuery(
                'INSERT INTO desktop_json_copy VALUES ' +
                '(?, CAST(? AS TEXT), json_extract(?, \'$[0].exact_int\'))',
                [
                    new Uint8Array(Buffer.from(row.payload, 'base64')),
                    new TextEncoder().encode(row.nul_text),
                    json.content
                ]
            );
            await assertRestored('desktop_json_copy');
        } finally {
            (operations as WasmDatabaseEngine).shutdown();
        }
    });

    it('exports prototype-spelled column names as ordinary JSON properties', async () => {
        const database = await createDatabaseEngine({
            content: null,
            maxSize: 0,
            readOnlyMode: false
        });
        const operations = database.operations!;
        await operations.executeQuery(
            'CREATE TABLE stage_e_json_keys (' +
            '"__proto__" TEXT, "constructor" TEXT, "prototype" TEXT, "1" TEXT, normal TEXT)'
        );
        await operations.executeQuery(
            'INSERT INTO stage_e_json_keys VALUES (?, ?, ?, ?, ?)',
            ['proto-value', 'constructor-value', 'prototype-value', 'integer-key', 'normal-value']
        );
        const columns = ['normal', '__proto__', 'constructor', 'prototype', '1', 'normal'];

        try {
            const exported = await collectStreamingExport(
                operations,
                'stage_e_json_keys',
                columns,
                { format: 'json' }
            );
            const [row] = JSON.parse(exported.content);
            assert.deepStrictEqual(Object.keys(row), [
                '1',
                'normal',
                '__proto__',
                'constructor',
                'prototype'
            ]);
            assert.strictEqual(
                Object.prototype.propertyIsEnumerable.call(row, '__proto__'),
                true
            );
            assert.deepStrictEqual(row, JSON.parse(
                '{"1":"integer-key","normal":"normal-value","__proto__":"proto-value",' +
                '"constructor":"constructor-value","prototype":"prototype-value"}'
            ));
            assert.strictEqual(
                exported.content,
                exportToJson(
                    columns,
                    [[
                        'normal-value',
                        'proto-value',
                        'constructor-value',
                        'prototype-value',
                        'integer-key',
                        'normal-value'
                    ]]
                )
            );
        } finally {
            (operations as WasmDatabaseEngine).shutdown();
        }
    });
});

describe('CSV exports import back with every row', () => {
    it('writes a record of one empty field as "" instead of a blank line', async () => {
        const database = await createDatabaseEngine({ content: null, maxSize: 0, readOnlyMode: false });
        const operations = database.operations!;
        try {
            await operations.executeQuery(
                'CREATE TABLE single (a); CREATE TABLE lone (a); CREATE TABLE pair (a, b); CREATE TABLE unnamed (""); ' +
                "INSERT INTO single VALUES (NULL), ('x'), (''), ('y'), (NULL); INSERT INTO lone VALUES (NULL); " +
                "INSERT INTO pair VALUES ('x', 'y'), (NULL, ''); INSERT INTO unnamed VALUES ('x')"
            );
            const csv = async (table: string, columns: string[], options: ExportOptions) => (
                await collectStreamingExport(operations, table, columns, options)
            ).content;

            const single = await csv('single', ['a'], { format: 'csv', header: true });
            assert.deepStrictEqual(
                parseImport(single, 'csv').rows,
                [{ a: '' }, { a: 'x' }, { a: '' }, { a: 'y' }, { a: '' }]
            );
            assert.strictEqual(single, 'a\n""\nx\n""\ny\n""');
            assert.strictEqual(single, exportToCsv(['a'], [[null], ['x'], [''], ['y'], [null]], true));
            assert.strictEqual(await csv('single', ['a'], { format: 'csv', header: false }), '""\nx\n""\ny\n""');
            assert.strictEqual(await csv('single', ['a'], { format: 'excel', header: true }), `﻿${single}`);
            assert.deepStrictEqual(
                parseImport(await csv('lone', ['a'], { format: 'csv', header: true }), 'csv').rows,
                [{ a: '' }]
            );

            // Two empty fields are already a comma, and stay unquoted.
            const pair = await csv('pair', ['a', 'b'], { format: 'csv', header: true });
            assert.strictEqual(pair, 'a,b\nx,y\n,');
            assert.strictEqual(parseImport(pair, 'csv').rows.length, 2);

            // A header of one empty column name follows the same rule.
            const unnamed = await csv('unnamed', [''], { format: 'csv', header: true });
            assert.strictEqual(unnamed, '""\nx');
            assert.strictEqual(unnamed, exportToCsv([''], [['x']], true));
        } finally {
            (operations as WasmDatabaseEngine).shutdown();
        }
    });
});

describe('Excel-format text cells', () => {
    // A value, then what the Excel format writes for it. The CSV format writes
    // every value as it did: quoted where it holds a comma, quote or line break.
    const J = '\u200C';
    const GUARDED: Array<[string, string]> = [
        ['1;-2;3', `1;${J}-2;3`],
        ['Notes:\n- one\n- two', `"Notes:\n${J}- one\n${J}- two"`],
        ['color:red;-webkit-box', `color:red;${J}-webkit-box`],
        ['Total\t+4', `Total\t${J}+4`],
        ['a; \u200B=b', `a; \u200B${J}=b`],
        ['x\r\n@y', `"x\r\n${J}@y"`],
        ['p;"=q', `"p;""${J}=q"`],
        ['q;\uFF0Br', `q;${J}\uFF0Br`],
        ['r;;\t-s', `r;;\t${J}-s`],
        ['\n-t', `"'\n${J}-t"`],
        // A value's own U+200C there is kept: one more is written before it.
        [`s;${J}-u`, `s;${J}${J}-u`]
    ];
    const UNCHANGED = ['a;b', 'a-b', 'x\ny', 'x;\n1', 'k\t a', 'm; n-o', 'u@v;w', '-z'];
    const startsAsFormula = (value: string): boolean =>
        /^[\s\p{Cc}\p{Cf}]*[=+\-@\uFF1D\uFF0B\uFF0D\uFF20]/u.test(value);
    const plain = (value: string): string => {
        // A field that starts as a formula gets the apostrophe and quotes.
        const start = startsAsFormula(value);
        const text = start ? `'${value}` : value;
        return start || /[,"\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
    };

    async function exportBoth(
        create: string,
        rows: CellValue[][],
        columns: string[],
        header = true
    ): Promise<{ csv: string; excel: string }> {
        const database = await createDatabaseEngine({ content: null, maxSize: 0, readOnlyMode: false });
        const operations = database.operations!;
        try {
            await operations.executeQuery(create);
            for (const row of rows) {
                await operations.executeQuery(
                    `INSERT INTO t VALUES (${row.map(() => '?').join(', ')})`,
                    row
                );
            }
            return {
                csv: (await collectStreamingExport(operations, 't', columns, { format: 'csv', header })).content,
                excel: (await collectStreamingExport(operations, 't', columns, { format: 'excel', header })).content
            };
        } finally {
            (operations as WasmDatabaseEngine).shutdown();
        }
    }

    const VALUES = [...GUARDED.map(([value]) => value), ...UNCHANGED];
    const ROWS: CellValue[][] = VALUES.map((value, index) => [index + 1, value]);
    const COLUMNS = ['n', 'a;-b'];
    const CREATE = 'CREATE TABLE t (n INTEGER, "a;-b" TEXT)';

    it('writes a zero-width character into some text inside an Excel-format field', async () => {
        const exported = await exportBoth(CREATE, ROWS, COLUMNS);
        const excel = [
            `n,a;${J}-b`,
            ...GUARDED.map(([, encoded], index) => `${index + 1},${encoded}`),
            ...UNCHANGED.map((value, index) => `${GUARDED.length + index + 1},${plain(value)}`)
        ].join('\n');
        assert.strictEqual(exported.excel, `\uFEFF${excel}`);
        assert.strictEqual(exportToCsv(COLUMNS, ROWS, true, true), excel);
        assert.strictEqual(getFormatHelper('excel', 't', true, true).exportMemory(COLUMNS, ROWS), `\uFEFF${excel}`);

        // Read back as CSV, the Excel format differs from the CSV format only by
        // that character.
        const strip = (records: string[][]) => records.map(record => record.map(value => value.replace(/\u200C/g, '')));
        assert.deepStrictEqual(strip(parseCsvRecords(excel)), strip(parseCsvRecords(exported.csv)));
    });

    it('writes the CSV format as before', async () => {
        const exported = await exportBoth(CREATE, ROWS, COLUMNS);
        const csv = ['n,a;-b', ...VALUES.map((value, index) => `${index + 1},${plain(value)}`)].join('\n');
        assert.strictEqual(exported.csv, csv);
        assert.strictEqual(exportToCsv(COLUMNS, ROWS), csv);
        assert.strictEqual(getFormatHelper('csv', 't', true, true).exportMemory(COLUMNS, ROWS), csv);
        // Values the Excel format leaves alone are written alike in both formats.
        const unchanged = ROWS.slice(GUARDED.length);
        assert.strictEqual(exportToCsv(COLUMNS, unchanged, false, true), exportToCsv(COLUMNS, unchanged, false));
    });

    it('writes that character across a chunk seam of a large value', async () => {
        const lead = 'x'.repeat(EXPORT_CELL_CHUNK_BYTES - 1);
        const values = [
            [`${lead};-5`, `${lead};${J}-5`],
            [`${lead.slice(1)}; \t =6`, `${lead.slice(1)}; \t ${J}=6`],
            [`${lead};a-5`, `${lead};a-5`]
        ];
        const exported = await exportBoth(
            'CREATE TABLE t (n INTEGER, v TEXT)',
            values.map(([value], index) => [index, value]),
            ['n', 'v']
        );
        assert.strictEqual(
            exported.csv,
            ['n,v', ...values.map(([value], index) => `${index},${value}`)].join('\n')
        );
        assert.strictEqual(
            exported.excel,
            '\uFEFF' + ['n,v', ...values.map(([, encoded], index) => `${index},${encoded}`)].join('\n')
        );
    });

    it('reads a field in chunks as it reads it whole', () => {
        const alphabet = [';', '\t', '\r', '\n', ' ', '"', '=', '+', '-', '@', '\uFF1D', 'a', '1', '\u200B', '\u{E0020}', '\u{1F600}', "'", ',', J];
        const formula = new Set(['=', '+', '-', '@', '\uFF1D', '\uFF0B', '\uFF0D', '\uFF20']);
        const reference = (text: string): string => {
            let out = '';
            let open = false;
            for (const codePoint of text) {
                if (open && formula.has(codePoint)) out += J;
                if (/[;\t\r\n]/.test(codePoint)) open = true;
                else if (!/^[\s\p{Cc}\p{Cf}"]$/u.test(codePoint)) open = false;
                out += codePoint;
            }
            return out;
        };
        let seed = 0x2f6b1d3;
        const next = (limit: number): number => {
            seed = Math.imul(seed ^ (seed >>> 15), 0x2c1b3c6d) + 0x9e3779b9 | 0;
            seed ^= seed >>> 12;
            return (seed >>> 0) % limit;
        };
        const seen = new Set<string>();
        for (let round = 0; round < 20000; round++) {
            const codePoints = Array.from({ length: 1 + next(12) }, () => alphabet[next(alphabet.length)]);
            const text = codePoints.join('');
            seen.add(text);
            const whole = guardExcelFieldText({ open: false }, text);
            assert.strictEqual(whole, reference(text), JSON.stringify(text));
            assert.strictEqual(unguardExcelFieldText(whole), text, JSON.stringify(text));
            const state = { open: false };
            let chunked = '';
            for (let start = 0; start < codePoints.length;) {
                const end = start + 1 + next(codePoints.length - start);
                chunked += guardExcelFieldText(state, codePoints.slice(start, end).join(''));
                start = end;
            }
            chunked += guardExcelFieldText(state, '');
            assert.strictEqual(chunked, whole, JSON.stringify(text));
        }
        assert.ok(seen.size > 15000, `only ${seen.size} distinct values`);
    });

    // Records, and how the Excel format writes them; the CSV format writes
    // every field unquoted unless it needs quotes.
    const RECORDS: Array<[CellValue[], string]> = [
        [[-1, 'kg', 0], '-1,"kg",0'],
        [[-2, '5', 1], '-2,"5",1'],
        [[-3.5, 'x y', 2], '-3.5,"x y",2'],
        [[-4, 'a,b', 3], '-4,"a,b",3'],
        [[-5, '', 4], '-5,,4'],
        [[-6, null, 5], '-6,,5'],
        [[-7, 8, 6], '-7,8,6'],
        [[-1, -5, 'kg'], '-1,-5,"kg"'],
        [[-2, 'x', 'y'], '-2,"x","y"'],
        [[1, -5, 'kg'], '1,-5,kg'],
        [[9, 'kg', 7], '9,kg,7'],
        [['-10', 'kg', 8], `"'-10",kg,8`]
    ];
    const plainField = (value: CellValue) => value === null ? '' : typeof value === 'string' ? plain(value) : String(value);

    it('writes the text fields of some Excel-format records quoted, which CSV readers read as before', async () => {
        const rows = RECORDS.map(([values]) => values);
        const exported = await exportBoth('CREATE TABLE t (a, b, c)', rows, ['a', 'b', 'c'], false);
        assert.strictEqual(exported.excel, '\uFEFF' + RECORDS.map(([, line]) => line).join('\n'));
        assert.strictEqual(exported.csv, rows.map(row => row.map(plainField).join(',')).join('\n'));
        assert.deepStrictEqual(parseCsvRecords(exported.excel.slice(1)), parseCsvRecords(exported.csv));
        assert.strictEqual(exportToCsv(['a', 'b', 'c'], rows, false, true), exported.excel.slice(1));
        assert.strictEqual(exportToCsv(['a', 'b', 'c'], rows, false), exported.csv);

        // Large text fields, read in chunks.
        const large = 'x'.repeat(EXPORT_CELL_CHUNK_BYTES + 1);
        const streamed = await exportBoth(
            'CREATE TABLE t (a, b, c)',
            [[-1, large, large], [1, large, large]],
            ['a', 'b', 'c'],
            false
        );
        assert.strictEqual(streamed.excel, `\uFEFF-1,"${large}","${large}"\n1,${large},${large}`);
        assert.strictEqual(streamed.csv, `-1,${large},${large}\n1,${large},${large}`);
    });

    it('reads an Excel-format export back as the values exported', async () => {
        // Values that hold U+200C of their own, where the Excel format writes
        // one and where it writes none.
        const kept = ['a\u200Cb', 'x;a\u200C-b', '\u200C;-y', 'x;\u200Cy', `p;-${J}`, `s;${J}-u`, `r;${J}${J}=v`];
        const values = [...GUARDED.map(([value]) => value), ...UNCHANGED, ...kept];
        const rows: CellValue[][] = values.map((value, index) => [index + 1, value]);
        const exported = await exportBoth(CREATE, rows, COLUMNS);
        const imported = parseImport(exported.excel, 'csv');
        assert.deepStrictEqual(imported.columns, COLUMNS);
        // Values without U+200C read back alike from both formats.
        const withoutJoiner = (data: ImportData) => data.rows.filter((_, index) => !values[index].includes(J));
        assert.deepStrictEqual(withoutJoiner(imported), withoutJoiner(parseImport(exported.csv, 'csv')));
        // A field that starts as a formula keeps the apostrophe it was written with.
        assert.deepStrictEqual(
            imported.rows.map(row => row['a;-b']),
            values.map(value => startsAsFormula(value) ? `'${value}` : value)
        );
        // The U+200C the Excel format writes is read back as no character, in a
        // file that starts with the byte order mark only the Excel format writes.
        assert.deepStrictEqual(parseImport(`\ufeffv\ns;${J}-u`, 'csv').rows, [{ v: 's;-u' }]);
        assert.deepStrictEqual(parseImport(`v\ns;${J}-u`, 'csv').rows, [{ v: `s;${J}-u` }]);
    });
});

describe('streamTableExport wide and selected-row batching', () => {
    it('keeps cell order when a streamed cell sits between inline cells', async () => {
        const database = await createDatabaseEngine({ content: null, maxSize: 0, readOnlyMode: false });
        const operations = database.operations!;
        const big = 'L'.repeat(70 * 1024);
        await operations.executeQuery('CREATE TABLE mixed_cells (a TEXT, big TEXT, b INTEGER, payload BLOB)');
        await operations.executeQuery(
            "INSERT INTO mixed_cells VALUES ('x,y', ?, 5, x'0102'), ('plain', 'short', 6, zeroblob(70000))",
            [big]
        );
        const columns = ['a', 'big', 'b', 'payload'];
        const zeros = 'A'.repeat(Math.floor(70000 / 3) * 4) + 'AA==';
        const csv = await collectStreamingExport(operations, 'mixed_cells', columns, { format: 'csv', header: true } as ExportOptions);
        assert.strictEqual(csv.content, `a,big,b,payload\n"x,y",${big},5,[BLOB]\nplain,short,6,[BLOB]`);
        const json = await collectStreamingExport(operations, 'mixed_cells', columns, { format: 'json' } as ExportOptions);
        assert.strictEqual(json.content,
            `[\n  {\n    "a": "x,y",\n    "big": "${big}",\n    "b": 5,\n    "payload": "AQI="\n  },` +
            `\n  {\n    "a": "plain",\n    "big": "short",\n    "b": 6,\n    "payload": "${zeros}"\n  }\n]`);
        const sql = await collectStreamingExport(operations, 'mixed_cells', columns, { format: 'sql', includeTableName: true } as ExportOptions);
        assert.strictEqual(sql.content,
            `INSERT INTO "mixed_cells" ("a", "big", "b", "payload") VALUES ('x,y', '${big}', 5, X'0102');\n` +
            `INSERT INTO "mixed_cells" ("a", "big", "b", "payload") VALUES ('plain', 'short', 6, X'${'00'.repeat(70000)}');`);
    });

    it('bounds packed inline bytes before a stable export query reaches the host', async () => {
        const database = await createDatabaseEngine({
            content: null,
            maxSize: 0,
            readOnlyMode: false
        });
        const operations = database.operations!;
        const inlineValue = 'x'.repeat(64 * 1024);
        await operations.executeQuery(
            'CREATE TABLE stage_e_bounded_projection (payload TEXT)'
        );
        await operations.executeQuery(
            'WITH RECURSIVE rows(value) AS (' +
            'VALUES(1) UNION ALL SELECT value + 1 FROM rows WHERE value < 128' +
            ') INSERT INTO stage_e_bounded_projection SELECT ? FROM rows',
            [inlineValue]
        );
        let largestPackedResultBytes = 0;
        const recordingOperations = new Proxy(operations, {
            get(target, property, receiver) {
                if (property === 'executeQuery') {
                    return async (...args: Parameters<DatabaseOperations['executeQuery']>) => {
                        const result = await target.executeQuery(...args);
                        if (String(args[0]).includes('__export_cell_')) {
                            const resultBytes = (result[0]?.rows ?? []).reduce<number>(
                                (rowTotal, row) => rowTotal + row.reduce<number>(
                                    (cellTotal, value) => cellTotal + (
                                        typeof value === 'string'
                                            ? Buffer.byteLength(value)
                                            : value instanceof Uint8Array
                                                ? value.byteLength
                                                : 8
                                    ),
                                    0
                                ),
                                0
                            );
                            largestPackedResultBytes = Math.max(
                                largestPackedResultBytes,
                                resultBytes
                            );
                        }
                        return result;
                    };
                }
                const value = Reflect.get(target, property, receiver);
                return typeof value === 'function' ? value.bind(target) : value;
            }
        });

        try {
            const rowCount = await streamTableExport(
                recordingOperations,
                'stage_e_bounded_projection',
                ['payload'],
                { format: 'csv', header: false },
                { write: async () => {} }
            );

            assert.strictEqual(rowCount, 128);
            assert.ok(largestPackedResultBytes > 0, 'no packed export query was observed');
            assert.ok(
                largestPackedResultBytes <= 16 * 1024 * 1024,
                `one packed export result retained ${largestPackedResultBytes} inline bytes`
            );
        } finally {
            (operations as WasmDatabaseEngine).shutdown();
        }
    });

    it('bounds selected primary-key groups by packed envelope overhead', async () => {
        const database = await createDatabaseEngine({
            content: null,
            maxSize: 0,
            readOnlyMode: false
        });
        const operations = database.operations!;
        const columns = [
            'id',
            ...Array.from({ length: 1999 }, (_, index) => `c${index}`)
        ];
        await operations.executeQuery(
            'CREATE TABLE stage_e_selected_envelope_bound (' +
            columns.map((column, index) => (
                `"${column}"${index === 0 ? ' INTEGER PRIMARY KEY' : ''}`
            )).join(', ') +
            ') WITHOUT ROWID'
        );
        await operations.executeQuery(
            'WITH RECURSIVE rows(value) AS (' +
            'VALUES(1) UNION ALL SELECT value + 1 FROM rows WHERE value < 132' +
            ') INSERT INTO stage_e_selected_envelope_bound (id) SELECT value FROM rows'
        );
        const identityPage = await operations.fetchTableData(
            'stage_e_selected_envelope_bound',
            {
                columns: ['rowid'],
                orderBy: 'rowid',
                orderDir: 'ASC',
                limit: 132,
                offset: 0,
                maxInlineCellBytes: 1024,
                maxPageResponseBytes: 16 * 1024 * 1024
            }
        );
        let largestModeledPackedResult = 0;
        const recordingOperations = new Proxy(operations, {
            get(target, property, receiver) {
                if (property === 'executeQuery') {
                    return async (...args: Parameters<DatabaseOperations['executeQuery']>) => {
                        if (String(args[0]).includes('__export_cell_')) {
                            const projectedRows = args[1]?.length ?? 0;
                            largestModeledPackedResult = Math.max(
                                largestModeledPackedResult,
                                projectedRows * columns.length * 64
                            );
                        }
                        return target.executeQuery(...args);
                    };
                }
                const value = Reflect.get(target, property, receiver);
                return typeof value === 'function' ? value.bind(target) : value;
            }
        });

        try {
            const rowCount = await streamTableExport(
                recordingOperations,
                'stage_e_selected_envelope_bound',
                columns,
                {
                    format: 'csv',
                    header: false,
                    rowIds: identityPage.rows.map(row => row[0] as RecordId)
                },
                { write: async () => {} }
            );

            assert.strictEqual(rowCount, 132);
            assert.ok(largestModeledPackedResult > 0, 'no packed export query was observed');
            assert.ok(
                largestModeledPackedResult <= 16 * 1024 * 1024,
                `one selected projection modeled ${largestModeledPackedResult} packed bytes`
            );
        } finally {
            (operations as WasmDatabaseEngine).shutdown();
        }
    });

    it('exports a 2000-column table and view without exceeding SQLite result width', async () => {
        const database = await createDatabaseEngine({
            content: null,
            maxSize: 0,
            readOnlyMode: false
        });
        const operations = database.operations!;
        const columns = Array.from({ length: 2000 }, (_, index) => `c${index}`);
        await operations.executeQuery(
            `CREATE TABLE stage_e_wide_projection (` +
            columns.map(column => `"${column}"`).join(', ') +
            ')'
        );
        await operations.executeQuery(
            'INSERT INTO stage_e_wide_projection ("c0", "c1999") VALUES (?, ?)',
            ['first', 'last']
        );
        await operations.executeQuery(
            'CREATE VIEW stage_e_wide_projection_view AS ' +
            'SELECT * FROM stage_e_wide_projection'
        );
        const expectedRow = Array.from({ length: columns.length }, (_, index) => (
            index === 0 ? 'first' : index === columns.length - 1 ? 'last' : ''
        )).join(',');
        const expected = `${columns.join(',')}\n${expectedRow}`;
        const spoolOperations = new Proxy(operations, {
            get(target, property, receiver) {
                if (
                    property === 'openQueryReadSession'
                    || property === 'readQueryRows'
                    || property === 'closeQueryReadSession'
                ) {
                    return undefined;
                }
                const value = Reflect.get(target, property, receiver);
                return typeof value === 'function' ? value.bind(target) : value;
            }
        });

        try {
            for (const [source, sourceOperations] of [
                ['stage_e_wide_projection', operations],
                ['stage_e_wide_projection_view', operations],
                ['stage_e_wide_projection_view', spoolOperations]
            ] as const) {
                const exported = await collectStreamingExport(
                    sourceOperations,
                    source,
                    columns,
                    { format: 'csv' }
                );
                assert.strictEqual(exported.rowCount, 1);
                assert.strictEqual(exported.content, expected);
            }
        } finally {
            (operations as WasmDatabaseEngine).shutdown();
        }
    });

    it('batches 5000 selected WITHOUT ROWID identities while preserving selection order', async () => {
        const database = await createDatabaseEngine({
            content: null,
            maxSize: 0,
            readOnlyMode: false
        });
        const operations = database.operations!;
        await operations.executeQuery(
            'CREATE TABLE stage_e_selected_pk (id INTEGER PRIMARY KEY, payload TEXT) WITHOUT ROWID; ' +
            'WITH RECURSIVE rows(id) AS (' +
            'VALUES(0) UNION ALL SELECT id + 1 FROM rows WHERE id < 4999' +
            ') INSERT INTO stage_e_selected_pk ' +
            "SELECT id, printf('value-%04d', id) FROM rows"
        );
        const identityPage = await operations.fetchTableData('stage_e_selected_pk', {
            columns: ['rowid'],
            orderBy: 'rowid',
            orderDir: 'ASC',
            limit: 5000,
            offset: 0,
            maxInlineCellBytes: 1024,
            maxPageResponseBytes: 16 * 1024 * 1024
        });
        const selectedRowIds = identityPage.rows.map(row => row[0] as RecordId).reverse();
        selectedRowIds.push(selectedRowIds[0]);
        let selectedProjectionQueries = 0;
        const recordingOperations = new Proxy(operations, {
            get(target, property, receiver) {
                if (property === 'executeQuery') {
                    return async (...args: Parameters<DatabaseOperations['executeQuery']>) => {
                        if (String(args[0]).includes('stage_e_selected_pk')) {
                            selectedProjectionQueries++;
                        }
                        return target.executeQuery(...args);
                    };
                }
                const value = Reflect.get(target, property, receiver);
                return typeof value === 'function' ? value.bind(target) : value;
            }
        });

        try {
            const exported = await collectStreamingExport(
                recordingOperations,
                'stage_e_selected_pk',
                ['id', 'payload'],
                { format: 'csv', rowIds: selectedRowIds }
            );
            const lines = exported.content.split('\n');
            assert.strictEqual(exported.rowCount, 5000);
            assert.strictEqual(lines.length, 5001);
            assert.strictEqual(lines[0], 'id,payload');
            assert.strictEqual(lines[1], '4999,value-4999');
            assert.strictEqual(lines.at(-1), '0,value-0000');
            assert.ok(
                selectedProjectionQueries <= 10,
                `selected export used ${selectedProjectionQueries} table queries`
            );
        } finally {
            (operations as WasmDatabaseEngine).shutdown();
        }
    });
});

describe('streamTableExport cell boundaries', () => {
    const readonlyPrimaryKeyExportTable = 'stage_e_readonly_pk_stream';
    const oversizedReadonlyRowText =
        'readonly-payload|' + 'x'.repeat(EXPORT_CELL_CHUNK_BYTES + 17);
    const bindableReadonlyExportRows = Array.from({ length: 128 }, (_, index) => ({
        label: `bindable-${String(index).padStart(3, '0')}`,
        payload: `selected-safe-${String(index).padStart(3, '0')}`
    }));
    const allReadonlyExportRows = [
        ...bindableReadonlyExportRows,
        { label: 'readonly', payload: oversizedReadonlyRowText }
    ];

    async function createReadonlyPrimaryKeyExportFixture(
        operations: DatabaseOperations
    ): Promise<RecordId> {
        const oversizedPrimaryKey = 'readonly-key|' + 'k'.repeat(256 * 1024);
        await operations.executeQuery(
            `CREATE TABLE ${readonlyPrimaryKeyExportTable} (` +
            'key TEXT PRIMARY KEY, label TEXT, payload TEXT' +
            ') WITHOUT ROWID'
        );
        await operations.executeQuery(
            `WITH RECURSIVE rows(id) AS (` +
            'VALUES(0) UNION ALL SELECT id + 1 FROM rows WHERE id < 127' +
            `) INSERT INTO ${readonlyPrimaryKeyExportTable} ` +
            "SELECT printf('key-%03d', id), printf('bindable-%03d', id), " +
            "printf('selected-safe-%03d', id) FROM rows"
        );
        await operations.executeQuery(
            `INSERT INTO ${readonlyPrimaryKeyExportTable} VALUES (?, ?, ?)`,
            [oversizedPrimaryKey, 'readonly', oversizedReadonlyRowText]
        );

        const page = await operations.fetchTableData(readonlyPrimaryKeyExportTable, {
            columns: ['rowid', 'label'],
            orderBy: 'rowid',
            orderDir: 'ASC',
            limit: 256,
            offset: 0,
            keyset: { mode: 'first' },
            maxInlineCellBytes: 1024 * 1024,
            maxPageResponseBytes: 16 * 1024 * 1024
        });
        const bindableRow = page.rows.find(row => row[1] === 'bindable-000');
        const readonlyRow = page.rows.find(row => row[1] === 'readonly');
        assert.ok(bindableRow && readonlyRow);
        assert.match(String(bindableRow[0]), /^pk:/);
        assert.match(String(readonlyRow[0]), /^readonly-pk:/);
        return bindableRow[0] as RecordId;
    }

    for (const testCase of [
        {
            format: 'csv' as const,
            expected:
                'label,payload\n' +
                allReadonlyExportRows.map(row => `${row.label},${row.payload}`).join('\n')
        },
        {
            format: 'excel' as const,
            expected:
                '\uFEFFlabel,payload\n' +
                allReadonlyExportRows.map(row => `${row.label},${row.payload}`).join('\n')
        },
        {
            format: 'json' as const,
            expected: JSON.stringify(allReadonlyExportRows, null, 2)
        },
        {
            format: 'sql' as const,
            expected: allReadonlyExportRows.map(row => (
                `INSERT INTO "${readonlyPrimaryKeyExportTable}" ("label", "payload") ` +
                `VALUES ('${row.label}', '${row.payload}');`
            )).join('\n')
        }
    ]) {
        it(
            `streams a readonly WITHOUT ROWID row's oversized TEXT byte-faithfully in ` +
            testCase.format.toUpperCase(),
            async () => {
                const database = await createDatabaseEngine({
                    content: null,
                    maxSize: 0,
                    readOnlyMode: false
                });
                const operations = database.operations!;

                try {
                    await createReadonlyPrimaryKeyExportFixture(operations);
                    const exported = await collectStreamingExport(
                        operations,
                        readonlyPrimaryKeyExportTable,
                        ['label', 'payload'],
                        { format: testCase.format }
                    );

                    assert.strictEqual(exported.rowCount, 129);
                    assert.strictEqual(exported.content, testCase.expected);
                } finally {
                    (operations as WasmDatabaseEngine).shutdown();
                }
            }
        );
    }

    it('exports another selected row from a readonly WITHOUT ROWID table', async () => {
        const database = await createDatabaseEngine({
            content: null,
            maxSize: 0,
            readOnlyMode: false
        });
        const operations = database.operations!;

        try {
            const bindableRowId = await createReadonlyPrimaryKeyExportFixture(operations);
            const exported = await collectStreamingExport(
                operations,
                readonlyPrimaryKeyExportTable,
                ['label', 'payload'],
                { format: 'json', rowIds: [bindableRowId] }
            );

            assert.strictEqual(exported.rowCount, 1);
            assert.strictEqual(
                exported.content,
                JSON.stringify([
                    { label: 'bindable-000', payload: 'selected-safe-000' }
                ], null, 2)
            );
        } finally {
            (operations as WasmDatabaseEngine).shutdown();
        }
    });

    it('streams late-invalid TEXT bytes through lossless envelopes without leaking a decoded prefix', async () => {
        const database = await createDatabaseEngine({
            content: null,
            maxSize: 0,
            readOnlyMode: false
        });
        const operations = database.operations!;
        const rawText = new Uint8Array(EXPORT_CELL_CHUNK_BYTES + 1);
        rawText.fill(0x61);
        rawText[rawText.length - 1] = 0x80;
        const base64 = Buffer.from(rawText).toString('base64');
        const hex = Buffer.from(rawText).toString('hex');
        const tagged = `[SQLite TEXT bytes; encoding=utf-8; base64=${base64}]`;
        await operations.executeQuery('CREATE TABLE stage_e_late_invalid_text (value TEXT)');
        await operations.executeQuery(
            'INSERT INTO stage_e_late_invalid_text VALUES (CAST(? AS TEXT))',
            [rawText]
        );

        try {
            const csv = await collectStreamingExport(
                operations,
                'stage_e_late_invalid_text',
                ['value'],
                { format: 'csv' }
            );
            const excel = await collectStreamingExport(
                operations,
                'stage_e_late_invalid_text',
                ['value'],
                { format: 'excel' }
            );
            const json = await collectStreamingExport(
                operations,
                'stage_e_late_invalid_text',
                ['value'],
                { format: 'json' }
            );
            const sql = await collectStreamingExport(
                operations,
                'stage_e_late_invalid_text',
                ['value'],
                { format: 'sql' }
            );

            assert.strictEqual(csv.content, `value\n${tagged}`);
            assert.strictEqual(excel.content, `\uFEFFvalue\n${tagged}`);
            assert.strictEqual(
                json.content,
                '[\n' +
                '  {\n' +
                `    "value": {"$sqliteExplorerTextBytes":{"encoding":"utf-8","base64":"${base64}"}}\n` +
                '  }\n' +
                ']'
            );
            assert.strictEqual(
                sql.content,
                `INSERT INTO "stage_e_late_invalid_text" ("value") VALUES (CAST(X'${hex}' AS TEXT));`
            );
            for (const exported of [csv, excel, json, sql]) {
                assert.ok(
                    exported.chunks.every(chunk => !chunk.includes('a'.repeat(1024))),
                    'the valid first source chunk must not be emitted before decode preflight finishes'
                );
            }
        } finally {
            (operations as WasmDatabaseEngine).shutdown();
        }
    });

    it('keeps JSON base64 and escaped UTF-8 text correct across cell chunk seams', async () => {
        const database = await createDatabaseEngine({
            content: null,
            maxSize: 0,
            readOnlyMode: false
        });
        const operations = database.operations!;
        const blob = new Uint8Array(EXPORT_CELL_CHUNK_BYTES + 5);
        for (let index = 0; index < blob.length; index++) blob[index] = index % 251;
        // The first byte of the emoji lands at the end of one source window, so
        // both the TextDecoder carry and the incremental JSON escaper are live.
        const text = 'a'.repeat(EXPORT_CELL_CHUNK_BYTES - 1) + '😀"\\\nend';
        await operations.executeQuery('CREATE TABLE stage_e_json (payload BLOB, text_value TEXT)');
        await operations.executeQuery('INSERT INTO stage_e_json VALUES (?, ?)', [blob, text]);

        try {
            const exported = await collectStreamingExport(
                operations,
                'stage_e_json',
                ['payload', 'text_value'],
                { format: 'json' }
            );
            assert.strictEqual(
                exported.content,
                JSON.stringify([{
                    payload: Buffer.from(blob).toString('base64'),
                    text_value: text
                }], null, 2)
            );
            assert.ok(
                exported.chunks.every(chunk => chunk.length <= 1024 * 1024),
                'no individual JSON emission may grow to a cell-sized string'
            );
        } finally {
            (operations as WasmDatabaseEngine).shutdown();
        }
    });

    it('keeps SQL BLOB hex and NUL-to-UTF-8-hex output correct across chunk seams', async () => {
        const database = await createDatabaseEngine({
            content: null,
            maxSize: 0,
            readOnlyMode: false
        });
        const operations = database.operations!;
        const blob = new Uint8Array(EXPORT_CELL_CHUNK_BYTES + 7);
        for (let index = 0; index < blob.length; index++) blob[index] = (index * 17) % 256;
        const text = 'z'.repeat(EXPORT_CELL_CHUNK_BYTES - 1) + '\0😀tail';
        await operations.executeQuery('CREATE TABLE stage_e_sql (payload BLOB, text_value TEXT)');
        await operations.executeQuery(
            'INSERT INTO stage_e_sql VALUES (?, CAST(? AS TEXT))',
            [blob, new TextEncoder().encode(text)]
        );

        try {
            const exported = await collectStreamingExport(
                operations,
                'stage_e_sql',
                ['payload', 'text_value'],
                { format: 'sql' }
            );
            assert.strictEqual(
                exported.content,
                exportToSql('stage_e_sql', ['payload', 'text_value'], [[blob, text]])
            );
            assert.ok(
                exported.chunks.every(chunk => chunk.length <= 1024 * 1024),
                'no individual SQL hex emission may grow to a cell-sized string'
            );
        } finally {
            (operations as WasmDatabaseEngine).shutdown();
        }
    });

    it('neutralizes a CSV formula after a large-TEXT chunk seam without adding a read pass', async () => {
        const database = await createDatabaseEngine({
            content: null,
            maxSize: 0,
            readOnlyMode: false
        });
        const operations = database.operations!;
        const text = '\t'.repeat(EXPORT_CELL_CHUNK_BYTES) + '+1';
        await operations.executeQuery(
            'CREATE TABLE stage_csv_stream_formula ("@value" TEXT)'
        );
        await operations.executeQuery(
            'INSERT INTO stage_csv_stream_formula VALUES (?)',
            [text]
        );

        let openedSessions = 0;
        let chunkReads = 0;
        const observedOperations = new Proxy(operations, {
            get(target, property, receiver) {
                if (property === 'openCellReadSession') {
                    return async (...args: Parameters<DatabaseOperations['openCellReadSession']>) => {
                        openedSessions++;
                        return target.openCellReadSession(...args);
                    };
                }
                if (property === 'readCellChunk') {
                    return async (...args: Parameters<DatabaseOperations['readCellChunk']>) => {
                        chunkReads++;
                        return target.readCellChunk(...args);
                    };
                }
                const value = Reflect.get(target, property, receiver);
                return typeof value === 'function' ? value.bind(target) : value;
            }
        });

        try {
            const exported = await collectStreamingExport(
                observedOperations,
                'stage_csv_stream_formula',
                ['@value'],
                { format: 'csv' }
            );

            const parsed = parseCsvRecords(exported.content);
            assert.deepStrictEqual(parsed[0], ["'@value"]);
            assert.ok(
                parsed[1][0] === "'" + text,
                'the streamed field must preserve every source code point after the apostrophe'
            );
            assert.strictEqual(openedSessions, 1);
            assert.strictEqual(
                chunkReads,
                4,
                'two source chunks must use only the existing inspection and write passes'
            );
            assert.ok(
                exported.chunks.every(chunk => chunk.length <= EXPORT_CELL_CHUNK_BYTES),
                'streamed CSV must not emit a second whole-cell buffer'
            );
        } finally {
            (operations as WasmDatabaseEngine).shutdown();
        }
    });

    it('exports CSV BLOB placeholders without returning or opening BLOB content', async () => {
        const database = await createDatabaseEngine({
            content: null,
            maxSize: 0,
            readOnlyMode: false
        });
        const operations = database.operations!;
        const blob = new Uint8Array(EXPORT_CELL_CHUNK_BYTES * 2);
        blob.fill(0x42);
        await operations.executeQuery('CREATE TABLE stage_e_csv (id INTEGER, payload BLOB)');
        await operations.executeQuery('INSERT INTO stage_e_csv VALUES (?, ?)', [1, blob]);
        await operations.executeQuery(
            'CREATE VIEW stage_e_csv_view AS SELECT id, payload FROM stage_e_csv'
        );

        const guardedOperations = new Proxy(operations, {
            get(target, property, receiver) {
                if (property === 'executeQuery') {
                    return async (...args: Parameters<DatabaseOperations['executeQuery']>) => {
                        const result = await target.executeQuery(...args);
                        for (const resultSet of result) {
                            for (const row of resultSet.rows) {
                                assert.ok(
                                    row.every(value => !(value instanceof Uint8Array)),
                                    'CSV row enumeration returned BLOB bytes'
                                );
                            }
                        }
                        return result;
                    };
                }
                if (property === 'openCellReadSession') {
                    return async (cellTarget: Parameters<DatabaseOperations['openCellReadSession']>[0]) => {
                        assert.notStrictEqual(
                            cellTarget.column,
                            'payload',
                            'CSV opened a BLOB content session'
                        );
                        return target.openCellReadSession(cellTarget);
                    };
                }
                const value = Reflect.get(target, property, receiver);
                return typeof value === 'function' ? value.bind(target) : value;
            }
        });

        try {
            const exported = await collectStreamingExport(
                guardedOperations,
                'stage_e_csv',
                ['id', 'payload'],
                { format: 'csv' }
            );
            assert.strictEqual(exported.content, 'id,payload\n1,[BLOB]');

            const viewExported = await collectStreamingExport(
                guardedOperations,
                'stage_e_csv_view',
                ['id', 'payload'],
                { format: 'csv' }
            );
            assert.strictEqual(viewExported.content, 'id,payload\n1,[BLOB]');
        } finally {
            (operations as WasmDatabaseEngine).shutdown();
        }
    });

    it('exports small BLOBs of rowid and primary-key tables without a read session per cell', async () => {
        const database = await createDatabaseEngine({
            content: null,
            maxSize: 0,
            readOnlyMode: false
        });
        const operations = database.operations!;
        await operations.executeQuery('CREATE TABLE blob_rows (id INTEGER PRIMARY KEY, digest BLOB, body BLOB)');
        await operations.executeQuery('CREATE TABLE blob_keys (k TEXT PRIMARY KEY, digest BLOB) WITHOUT ROWID');
        await operations.executeQuery("INSERT INTO blob_rows VALUES (1, X'00FF10', zeroblob(200000)), (2, X'', NULL), (3, X'CAFE', X'01')");
        await operations.executeQuery("INSERT INTO blob_keys VALUES ('a', X'00FF10'), ('b', X'')");
        const sessions: string[] = [];
        const counting = new Proxy(operations, {
            get(target, property, receiver) {
                if (property === 'openCellReadSession') {
                    return async (cellTarget: Parameters<DatabaseOperations['openCellReadSession']>[0]) => {
                        sessions.push(`${cellTarget.table}.${cellTarget.column}`);
                        return target.openCellReadSession(cellTarget);
                    };
                }
                const value = Reflect.get(target, property, receiver);
                return typeof value === 'function' ? value.bind(target) : value;
            }
        });

        try {
            const sql = await collectStreamingExport(counting, 'blob_rows', ['id', 'digest', 'body'], { format: 'sql' });
            assert.ok(sql.content.includes("VALUES (1, X'00ff10', X'0000"), sql.content.slice(0, 200));
            assert.ok(sql.content.includes("VALUES (2, X'', NULL);"));
            assert.ok(sql.content.includes("VALUES (3, X'cafe', X'01');"));
            // Only the 200,000-byte value is past a batch's per-cell share.
            assert.deepStrictEqual(sessions, ['blob_rows.body']);

            sessions.length = 0;
            const json = await collectStreamingExport(counting, 'blob_rows', ['id', 'digest'], { format: 'json' });
            assert.deepStrictEqual(
                JSON.parse(json.content).map((row: { digest: string }) => row.digest),
                ['AP8Q', '', 'yv4=']
            );
            const keyed = await collectStreamingExport(counting, 'blob_keys', ['k', 'digest'], { format: 'sql' });
            assert.ok(keyed.content.includes("VALUES ('a', X'00ff10');"));
            assert.ok(keyed.content.includes("VALUES ('b', X'');"));
            assert.deepStrictEqual(sessions, []);
        } finally {
            (operations as WasmDatabaseEngine).shutdown();
        }
    });

    it('awaits each sink emission before producing the next chunk', async () => {
        const database = await createDatabaseEngine({
            content: null,
            maxSize: 0,
            readOnlyMode: false
        });
        const operations = database.operations!;
        await operations.executeQuery('CREATE TABLE stage_e_backpressure (value TEXT)');
        await operations.executeQuery("INSERT INTO stage_e_backpressure VALUES ('one'), ('two')");
        let writeInFlight = false;
        const chunks: string[] = [];

        try {
            const rowCount = await streamTableExport(
                operations,
                'stage_e_backpressure',
                ['value'],
                { format: 'json' },
                {
                    write: async chunk => {
                        assert.strictEqual(writeInFlight, false, 'sink writes overlapped');
                        writeInFlight = true;
                        await new Promise(resolve => setImmediate(resolve));
                        chunks.push(chunk);
                        writeInFlight = false;
                    }
                }
            );
            assert.strictEqual(rowCount, 2);
            assert.strictEqual(chunks.join(''), JSON.stringify([{ value: 'one' }, { value: 'two' }], null, 2));
        } finally {
            (operations as WasmDatabaseEngine).shutdown();
        }
    });

    it('evaluates a volatile ordered view once for the whole streamed export', async () => {
        const database = await createDatabaseEngine({
            content: null,
            maxSize: 0,
            readOnlyMode: false
        });
        const operations = database.operations!;
        await operations.executeQuery(
            'CREATE TABLE stage_e_volatile_source (id INTEGER PRIMARY KEY); ' +
            'INSERT INTO stage_e_volatile_source VALUES (1), (2), (3)'
        );
        let invocations = 0;
        const sqlJs = (operations as unknown as {
            instance: { create_function(name: string, callback: (id: number) => number): void };
        }).instance;
        sqlJs.create_function('__stage_e_volatile_order', (id: number) => {
            const evaluation = Math.floor(invocations++ / 3);
            return (id + evaluation) % 3;
        });
        await operations.executeQuery(
            'CREATE VIEW stage_e_volatile_view AS ' +
            'SELECT id FROM stage_e_volatile_source ' +
            'ORDER BY __stage_e_volatile_order(id)'
        );
        let openedQuerySessions = 0;
        let closedQuerySessions = 0;
        const queryReadLimits: number[] = [];
        const queryReadByteLimits: Array<number | undefined> = [];
        const recordingOperations = new Proxy(operations, {
            get(target, property, receiver) {
                if (property === 'openQueryReadSession') {
                    return async (sql: string) => {
                        openedQuerySessions++;
                        return target.openQueryReadSession!(sql);
                    };
                }
                if (property === 'readQueryRows') {
                    return async (sessionId: string, maxRows: number, maxBytes?: number) => {
                        queryReadLimits.push(maxRows);
                        queryReadByteLimits.push(maxBytes);
                        return target.readQueryRows!(sessionId, maxRows, maxBytes);
                    };
                }
                if (property === 'closeQueryReadSession') {
                    return async (sessionId: string) => {
                        closedQuerySessions++;
                        return target.closeQueryReadSession!(sessionId);
                    };
                }
                const value = Reflect.get(target, property, receiver);
                return typeof value === 'function' ? value.bind(target) : value;
            }
        });

        try {
            const exported = await collectStreamingExport(
                recordingOperations,
                'stage_e_volatile_view',
                ['id'],
                { format: 'csv' }
            );
            assert.strictEqual(exported.content, 'id\n3\n1\n2');
            assert.strictEqual(exported.rowCount, 3);
            assert.strictEqual(invocations, 3, 'the view must have one SQLite evaluation pass');
            assert.strictEqual(openedQuerySessions, 1);
            assert.strictEqual(closedQuerySessions, 1);
            // Rows are read in batches; a byte limit bounds each one because a
            // view's row can hold a megabyte per column.
            assert.ok(queryReadLimits.length >= 1);
            assert.ok(queryReadLimits.every(limit => limit === 128));
            assert.ok(queryReadByteLimits.every(limit => limit === 16 * 1024 * 1024));

            invocations = 0;
            const spoolFallbackOperations = new Proxy(operations, {
                get(target, property, receiver) {
                    if (
                        property === 'openQueryReadSession'
                        || property === 'readQueryRows'
                        || property === 'closeQueryReadSession'
                    ) {
                        return undefined;
                    }
                    const value = Reflect.get(target, property, receiver);
                    return typeof value === 'function' ? value.bind(target) : value;
                }
            });
            const fallbackExport = await collectStreamingExport(
                spoolFallbackOperations,
                'stage_e_volatile_view',
                ['id'],
                { format: 'csv' }
            );
            assert.strictEqual(fallbackExport.content, 'id\n3\n1\n2');
            assert.strictEqual(fallbackExport.rowCount, 3);
            assert.strictEqual(invocations, 3, 'the spool fallback must also evaluate the view once');
        } finally {
            (operations as WasmDatabaseEngine).shutdown();
        }
    });

    it('reads a view export spool in batches bounded by bytes, not one row per query', async () => {
        const database = await createDatabaseEngine({
            content: null,
            maxSize: 0,
            readOnlyMode: false
        });
        const operations = database.operations!;
        await operations.executeQuery('CREATE TABLE spool_rows (id INTEGER PRIMARY KEY, label TEXT, body TEXT, digest BLOB)');
        await operations.executeQuery(
            'WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 300) ' +
            "INSERT INTO spool_rows SELECT i, 'row ' || i, NULL, randomblob(i % 9) FROM n"
        );
        // Twenty rows of 900,000 bytes each pack to 1.8 MB apiece: more than
        // one 16 MiB batch, so the size query has to split them.
        await operations.executeQuery(
            "UPDATE spool_rows SET body = hex(zeroblob(450000)) WHERE id BETWEEN 140 AND 159"
        );
        await operations.executeQuery('CREATE VIEW spool_view AS SELECT * FROM spool_rows');
        const spoolReads: string[] = [];
        const spoolOperations = new Proxy(operations, {
            get(target, property, receiver) {
                if (
                    property === 'openQueryReadSession'
                    || property === 'readQueryRows'
                    || property === 'closeQueryReadSession'
                ) {
                    return undefined;
                }
                if (property === 'executeQuery') {
                    return async (...args: Parameters<DatabaseOperations['executeQuery']>) => {
                        if (/^SELECT CAST\(rowid AS TEXT\)/.test(args[0])) spoolReads.push(args[0]);
                        return target.executeQuery(...args);
                    };
                }
                const value = Reflect.get(target, property, receiver);
                return typeof value === 'function' ? value.bind(target) : value;
            }
        });

        try {
            const columns = ['id', 'label', 'body', 'digest'];
            for (const format of ['json', 'sql', 'csv'] as const) {
                spoolReads.length = 0;
                const viaSessions = await collectStreamingExport(operations, 'spool_view', columns, { format });
                const viaSpool = await collectStreamingExport(spoolOperations, 'spool_view', columns, { format });
                assert.strictEqual(viaSpool.rowCount, 300);
                assert.strictEqual(viaSpool.content, viaSessions.content, format);
                const sizeQueries = spoolReads.filter(sql => sql.includes('"__export_row_bytes" FROM'));
                const rowQueries = spoolReads.filter(sql => sql.includes('AND rowid <= ?'));
                assert.strictEqual(sizeQueries.length + rowQueries.length, spoolReads.length, 'no single-row reads');
                // 300 rows in runs of at most 128, with the large rows split further.
                assert.ok(rowQueries.length >= 5 && rowQueries.length <= 12, `row queries: ${rowQueries.length}`);
                assert.strictEqual(sizeQueries.length, rowQueries.length + 1);
            }
        } finally {
            (operations as WasmDatabaseEngine).shutdown();
        }
    });

    it('aborts an in-flight spool inside the engine, cleans it, and releases the serializer', async () => {
        const database = await createDatabaseEngine({
            content: null,
            maxSize: 0,
            readOnlyMode: false
        });
        const operations = database.operations!;
        await operations.executeQuery('CREATE TABLE cancelled_spool_source (value TEXT)');
        await operations.executeQuery("INSERT INTO cancelled_spool_source VALUES ('one')");
        await operations.executeQuery(
            'CREATE VIEW cancelled_spool_view AS SELECT value FROM cancelled_spool_source'
        );

        let resolveSpoolStarted!: () => void;
        const spoolStarted = new Promise<void>(resolve => { resolveSpoolStarted = resolve; });
        let cancelListener: (() => void) | undefined;
        let cancelled = false;
        let engineAbortObserved = false;
        let dropAttempts = 0;
        const cancellation = {
            get isCancellationRequested() { return cancelled; },
            onCancellationRequested(listener: () => void) {
                cancelListener = listener;
                return { dispose() { if (cancelListener === listener) cancelListener = undefined; } };
            }
        };
        const spoolOperations = new Proxy(operations, {
            get(target, property, receiver) {
                if (
                    property === 'openQueryReadSession'
                    || property === 'readQueryRows'
                    || property === 'closeQueryReadSession'
                ) {
                    return undefined;
                }
                if (property === 'executeQuery') {
                    return async (...args: Parameters<DatabaseOperations['executeQuery']>) => {
                        const sql = String(args[0]);
                        if (/^CREATE TEMP TABLE "__sqlite_explorer_export_/i.test(sql)) {
                            await target.executeQuery(sql, args[1]);
                            resolveSpoolStarted();
                            const signal = args[2];
                            if (!signal) throw new Error('spool query did not receive an AbortSignal');
                            await new Promise<void>((_resolve, reject) => {
                                signal.addEventListener('abort', () => {
                                    engineAbortObserved = true;
                                    reject(signal.reason ?? new Error('aborted'));
                                }, { once: true });
                            });
                        }
                        if (/^DROP TABLE IF EXISTS temp\."__sqlite_explorer_export_/i.test(sql)) {
                            dropAttempts++;
                        }
                        return target.executeQuery(...args);
                    };
                }
                const value = Reflect.get(target, property, receiver);
                return typeof value === 'function' ? value.bind(target) : value;
            }
        });
        const serialized = serializeOperations(spoolOperations);
        const exported = collectStreamingExport(
            serialized,
            'cancelled_spool_view',
            ['value'],
            { format: 'csv' },
            cancellation
        );

        try {
            await spoolStarted;
            const queuedMutation = serialized.executeQuery(
                "INSERT INTO cancelled_spool_source VALUES ('after-cancel')"
            );
            cancelled = true;
            cancelListener?.();

            await assert.rejects(exported, /Export cancelled/);
            await queuedMutation;
            assert.strictEqual(engineAbortObserved, true);
            assert.strictEqual(dropAttempts, 1);
            assert.deepStrictEqual(
                (await operations.executeQuery(
                    "SELECT name FROM sqlite_temp_schema WHERE name LIKE '__sqlite_explorer_export_%'"
                ))[0].rows,
                []
            );
            assert.deepStrictEqual(
                (await operations.executeQuery(
                    'SELECT value FROM cancelled_spool_source ORDER BY rowid'
                ))[0].rows,
                [['one'], ['after-cancel']]
            );
        } finally {
            await exported.catch(() => {});
            (operations as WasmDatabaseEngine).shutdown();
        }
    });

    it('refuses selected-row export when the source has no stable row identity', async () => {
        const database = await createDatabaseEngine({
            content: null,
            maxSize: 0,
            readOnlyMode: false
        });
        const operations = database.operations!;
        await operations.executeQuery('CREATE TABLE stage_e_view_source (value TEXT)');
        await operations.executeQuery("INSERT INTO stage_e_view_source VALUES ('one')");
        await operations.executeQuery(
            'CREATE VIEW stage_e_unstable_view AS SELECT value FROM stage_e_view_source'
        );

        try {
            await assert.rejects(
                collectStreamingExport(
                    operations,
                    'stage_e_unstable_view',
                    ['value'],
                    { format: 'json', rowIds: [1] }
                ),
                /has no stable row identity/
            );
        } finally {
            (operations as WasmDatabaseEngine).shutdown();
        }
    });

    it('chunks a selected rowid export above the SQLite bind limit without gaps or duplicates', async () => {
        const database = await createDatabaseEngine({
            content: null,
            maxSize: 0,
            readOnlyMode: false
        });
        const operations = database.operations!;
        const selectedRowIds: RecordId[] = Array.from(
            { length: 32_768 },
            (_, index) => 32_768 - index
        );
        // Preserve the prior IN-predicate behavior for repeated aliases while
        // forcing the duplicate to straddle the chunk boundary.
        selectedRowIds.push('1');
        await operations.executeQuery(
            'CREATE TABLE stage_e_wide_rowid_selection (value INTEGER); ' +
            'WITH RECURSIVE ids(value) AS (' +
            'VALUES(1) UNION ALL SELECT value + 1 FROM ids WHERE value < 32768' +
            ') INSERT INTO stage_e_wide_rowid_selection SELECT value FROM ids'
        );

        try {
            const exported = await collectStreamingExport(
                operations,
                'stage_e_wide_rowid_selection',
                ['value'],
                { format: 'csv', rowIds: selectedRowIds }
            );
            const values = exported.content.split('\n').slice(1);
            assert.strictEqual(exported.rowCount, 32_768);
            assert.strictEqual(values.length, 32_768);
            assert.strictEqual(new Set(values).size, 32_768);
            for (let index = 0; index < values.length; index++) {
                assert.strictEqual(values[index], String(index + 1));
            }
        } finally {
            (operations as WasmDatabaseEngine).shutdown();
        }
    });

    it('exports every declared-rowid row across duplicate 128-row batch boundaries', async () => {
        const database = await createDatabaseEngine({
            content: null,
            maxSize: 0,
            readOnlyMode: false
        });
        const operations = database.operations!;
        await operations.executeQuery(
            'CREATE TABLE stage_e_declared_rowid (rowid INTEGER, value TEXT); ' +
            'WITH RECURSIVE rows(id) AS (' +
            'VALUES(1) UNION ALL SELECT id + 1 FROM rows WHERE id < 200' +
            ') INSERT INTO stage_e_declared_rowid ' +
            "SELECT 7, printf('row-%d', id) FROM rows"
        );

        try {
            const exported = await collectStreamingExport(
                operations,
                'stage_e_declared_rowid',
                ['rowid', 'value'],
                { format: 'csv' }
            );
            const rows = exported.content.split('\n').slice(1);
            assert.strictEqual(exported.rowCount, 200);
            assert.strictEqual(rows.length, 200);
            assert.strictEqual(new Set(rows).size, 200);
            assert.deepStrictEqual(
                [...rows].sort(),
                Array.from({ length: 200 }, (_, index) => `7,row-${index + 1}`).sort()
            );
        } finally {
            (operations as WasmDatabaseEngine).shutdown();
        }
    });

    it('does not zip a selected WITHOUT ROWID identity to values from a later snapshot', async () => {
        const database = await createDatabaseEngine({
            content: null,
            maxSize: 0,
            readOnlyMode: false
        });
        const operations = database.operations!;
        await operations.executeQuery(
            'CREATE TABLE stage_e_pk_race (' +
            'id TEXT PRIMARY KEY, value TEXT' +
            ') WITHOUT ROWID; ' +
            "INSERT INTO stage_e_pk_race VALUES ('a', 'selected'), ('b', 'other')"
        );
        const identityPage = await operations.fetchTableData('stage_e_pk_race', {
            columns: ['rowid', 'value'],
            orderBy: 'rowid',
            limit: 10,
            offset: 0
        });
        const selectedId = identityPage.rows[0][0];
        assert.ok(typeof selectedId === 'string' || typeof selectedId === 'number');
        let mutationInjected = false;
        const racingOperations = new Proxy(operations, {
            get(target, property, receiver) {
                if (property === 'executeQuery') {
                    return async (...args: Parameters<DatabaseOperations['executeQuery']>) => {
                        const sql = String(args[0]);
                        if (
                            !mutationInjected &&
                            sql.includes('FROM main."stage_e_pk_race"')
                        ) {
                            mutationInjected = true;
                            await target.executeQuery(
                                "DELETE FROM stage_e_pk_race WHERE id = 'a'; " +
                                "INSERT INTO stage_e_pk_race VALUES ('c', 'unselected replacement')"
                            );
                        }
                        return target.executeQuery(...args);
                    };
                }
                const value = Reflect.get(target, property, receiver);
                return typeof value === 'function' ? value.bind(target) : value;
            }
        });

        try {
            const exported = await collectStreamingExport(
                racingOperations,
                'stage_e_pk_race',
                ['value'],
                { format: 'csv', rowIds: [selectedId] }
            );
            assert.strictEqual(mutationInjected, true);
            assert.strictEqual(exported.content, 'value');
            assert.doesNotMatch(exported.content, /other|unselected replacement/);
        } finally {
            (operations as WasmDatabaseEngine).shutdown();
        }
    });

    it('exports a selected unsafe INTEGER stored in a typeless primary key', async () => {
        const database = await createDatabaseEngine({
            content: null,
            maxSize: 0,
            readOnlyMode: false
        });
        const operations = database.operations!;
        await operations.executeQuery(
            'CREATE TABLE stage_e_typeless_pk (' +
            'id PRIMARY KEY, value TEXT' +
            ') WITHOUT ROWID; ' +
            "INSERT INTO stage_e_typeless_pk VALUES (9007199254740993, 'selected')"
        );
        const page = await operations.fetchTableData('stage_e_typeless_pk', {
            columns: ['rowid', 'id', 'value'],
            limit: 10,
            offset: 0
        });

        try {
            const exported = await collectStreamingExport(
                operations,
                'stage_e_typeless_pk',
                ['id', 'value'],
                { format: 'csv', rowIds: [page.rows[0][0] as string] }
            );
            assert.strictEqual(
                exported.content,
                'id,value\n9007199254740993,selected'
            );
            assert.strictEqual(exported.rowCount, 1);
        } finally {
            (operations as WasmDatabaseEngine).shutdown();
        }
    });

    it('exports only the selected INTEGER key beside its numeric-looking TEXT twin', async () => {
        const database = await createDatabaseEngine({
            content: null,
            maxSize: 0,
            readOnlyMode: false
        });
        const operations = database.operations!;
        await operations.executeQuery(
            'CREATE TABLE stage_e_typeless_twins (' +
            'id PRIMARY KEY, value TEXT' +
            ') WITHOUT ROWID; ' +
            "INSERT INTO stage_e_typeless_twins VALUES (1, 'integer'), ('1', 'text'), (2, 'other')"
        );
        const page = await operations.fetchTableData('stage_e_typeless_twins', {
            columns: ['rowid', 'id', 'value'],
            limit: 10,
            offset: 0
        });
        const identityOf = (label: string) => page.rows.find(row => row[2] === label)![0] as string;

        try {
            for (const [rowIds, expected] of [
                [[identityOf('integer')], 'id,value\n1,integer'],
                [[identityOf('text')], 'id,value\n1,text'],
                [[identityOf('other'), identityOf('integer')], 'id,value\n2,other\n1,integer'],
                [[identityOf('text'), identityOf('integer')], 'id,value\n1,text\n1,integer']
            ] as const) {
                const exported = await collectStreamingExport(
                    operations,
                    'stage_e_typeless_twins',
                    ['id', 'value'],
                    { format: 'csv', rowIds: [...rowIds] }
                );
                assert.strictEqual(exported.content, expected);
            }
        } finally {
            (operations as WasmDatabaseEngine).shutdown();
        }
    });

    it('keeps full WITHOUT ROWID export rows coherent across an equal-length ordering shift', async () => {
        const database = await createDatabaseEngine({
            content: null,
            maxSize: 0,
            readOnlyMode: false
        });
        const operations = database.operations!;
        const payloadFor = (id: number) => `row-${id}|`.padEnd(64 * 1024 + 1, 'x');
        const initialIds = Array.from({ length: 129 }, (_, index) => index + 2);
        await operations.executeQuery(
            'CREATE TABLE stage_e_pk_full_race (' +
            'id INTEGER PRIMARY KEY, payload TEXT, tag TEXT' +
            ') WITHOUT ROWID'
        );
        await operations.executeQuery(
            `INSERT INTO stage_e_pk_full_race VALUES ${initialIds.map(() => '(?, ?, ?)').join(', ')}`,
            initialIds.flatMap(id => [id, payloadFor(id), `row-${id}`])
        );

        let mutationInjected = false;
        let mutation: Promise<unknown> | undefined;
        let serialized!: DatabaseOperations;
        const racingOperations = new Proxy(operations, {
            get(target, property, receiver) {
                if (property === 'fetchTableData') {
                    return async (...args: Parameters<DatabaseOperations['fetchTableData']>) => {
                        const page = await target.fetchTableData(...args);
                        if (!mutationInjected && args[0] === 'stage_e_pk_full_race') {
                            mutationInjected = true;
                            // Keep 129 rows and every streamed TEXT length unchanged,
                            // but shift the first 128-row page by one key. Queue
                            // through the public facade so the export-wide
                            // snapshot lease keeps this external edit outside.
                            mutation = serialized.executeQuery(
                                'DELETE FROM stage_e_pk_full_race WHERE id = 130'
                            ).then(() => serialized.executeQuery(
                                'INSERT INTO stage_e_pk_full_race VALUES (?, ?, ?)',
                                [1, payloadFor(1), 'row-1']
                            ));
                        }
                        return page;
                    };
                }
                const value = Reflect.get(target, property, receiver);
                return typeof value === 'function' ? value.bind(target) : value;
            }
        });
        serialized = serializeOperations(racingOperations);

        try {
            const exported = await collectStreamingExport(
                serialized,
                'stage_e_pk_full_race',
                ['payload', 'tag'],
                { format: 'csv' }
            );
            assert.strictEqual(mutationInjected, true);
            const rows = exported.content.split('\n').slice(1);
            assert.strictEqual(rows.length, 129);
            for (const row of rows) {
                const separator = row.lastIndexOf(',');
                const payload = row.slice(0, separator);
                const tag = row.slice(separator + 1);
                const payloadId = /^row-(\d+)\|/.exec(payload)?.[1];
                assert.strictEqual(
                    tag,
                    `row-${payloadId}`,
                    'one exported row combined a streamed identity value with another row\'s inline value'
                );
            }
            await mutation;
        } finally {
            (operations as WasmDatabaseEngine).shutdown();
        }
    });

    it('seeks across 128-row WITHOUT ROWID export boundaries without skips or duplicates', async () => {
        const database = await createDatabaseEngine({
            content: null,
            maxSize: 0,
            readOnlyMode: false
        });
        const operations = database.operations!;
        await operations.executeQuery(
            'CREATE TABLE stage_e_pk_seek (' +
            'tenant TEXT, bucket INTEGER, sequence INTEGER, value TEXT, ' +
            'PRIMARY KEY (tenant, bucket, sequence)' +
            ') WITHOUT ROWID; ' +
            'WITH RECURSIVE rows(id) AS (' +
            'VALUES(1) UNION ALL SELECT id + 1 FROM rows WHERE id < 257' +
            ') INSERT INTO stage_e_pk_seek ' +
            "SELECT printf('tenant-%d', id % 5), id % 7, id, printf('row-%d', id) FROM rows"
        );
        const fetches: Parameters<DatabaseOperations['fetchTableData']>[1][] = [];
        const recordingOperations = new Proxy(operations, {
            get(target, property, receiver) {
                if (property === 'fetchTableData') {
                    return async (...args: Parameters<DatabaseOperations['fetchTableData']>) => {
                        if (args[0] === 'stage_e_pk_seek') fetches.push(args[1]);
                        return target.fetchTableData(...args);
                    };
                }
                const value = Reflect.get(target, property, receiver);
                return typeof value === 'function' ? value.bind(target) : value;
            }
        });

        try {
            const exported = await collectStreamingExport(
                recordingOperations,
                'stage_e_pk_seek',
                ['value'],
                { format: 'csv' }
            );
            const values = exported.content.split('\n').slice(1);
            assert.strictEqual(exported.rowCount, 257);
            assert.strictEqual(values.length, 257);
            assert.strictEqual(new Set(values).size, 257);
            assert.deepStrictEqual(
                [...values].sort(),
                Array.from({ length: 257 }, (_, index) => `row-${index + 1}`).sort()
            );

            assert.strictEqual(fetches.length, 3);
            assert.deepStrictEqual(fetches[0].keyset, { mode: 'first' });
            assert.strictEqual(fetches[1].keyset?.mode, 'after');
            assert.strictEqual(fetches[2].keyset?.mode, 'after');
            assert.ok(fetches[1].keyset?.anchor);
            assert.ok(fetches[2].keyset?.anchor);
        } finally {
            (operations as WasmDatabaseEngine).shutdown();
        }
    });

    it('keeps an oversized cell bound to the row-query snapshot across a same-length replacement', async () => {
        const database = await createDatabaseEngine({
            content: null,
            maxSize: 0,
            readOnlyMode: false
        });
        const operations = database.operations!;
        const oldPayload = 'old|'.padEnd(64 * 1024 + 1, 'a');
        const newPayload = 'new|'.padEnd(oldPayload.length, 'b');
        await operations.executeQuery(
            'CREATE TABLE stage_e_cell_snapshot (id INTEGER PRIMARY KEY, payload TEXT, tag TEXT)'
        );
        await operations.executeQuery(
            'INSERT INTO stage_e_cell_snapshot VALUES (1, ?, ?)',
            [oldPayload, 'old-row']
        );

        let mutationQueued = false;
        let mutation: Promise<unknown> | undefined;
        let serialized!: DatabaseOperations;
        const racingOperations = new Proxy(operations, {
            get(target, property, receiver) {
                if (property === 'executeQuery') {
                    return async (...args: Parameters<DatabaseOperations['executeQuery']>) => {
                        const result = await target.executeQuery(...args);
                        const sql = String(args[0]);
                        if (
                            !mutationQueued &&
                            sql.includes('FROM main."stage_e_cell_snapshot"')
                        ) {
                            mutationQueued = true;
                            // Queue through the public facade while the projection is
                            // returning. Without an export-wide lease this write wins
                            // the race to openCellReadSession and produces a hybrid row.
                            mutation = serialized.executeQuery(
                                'UPDATE stage_e_cell_snapshot SET payload = ?, tag = ? WHERE id = 1',
                                [newPayload, 'new-row']
                            );
                        }
                        return result;
                    };
                }
                const value = Reflect.get(target, property, receiver);
                return typeof value === 'function' ? value.bind(target) : value;
            }
        });
        serialized = serializeOperations(racingOperations);

        try {
            const exported = await collectStreamingExport(
                serialized,
                'stage_e_cell_snapshot',
                ['payload', 'tag'],
                { format: 'csv' }
            );
            assert.strictEqual(mutationQueued, true);
            assert.strictEqual(exported.content, `payload,tag\n${oldPayload},old-row`);
            await mutation;
        } finally {
            (operations as WasmDatabaseEngine).shutdown();
        }
    });
});

describe('exportTableCommand atomic streaming', () => {
    beforeEach(() => {
        mock.method(mockVscode.window, 'showWarningMessage', async () => 'Replace');
    });
    afterEach(() => mock.restoreAll());

    it('requires replacement approval and retains the generation captured before that prompt', async () => {
        const database = await createDatabaseEngine({ content: null, maxSize: 0, readOnlyMode: false });
        const operations = database.operations!;
        await operations.executeQuery("CREATE TABLE prompt_export(value TEXT); INSERT INTO prompt_export VALUES('new')");
        const root = path.join(process.cwd(), '.tmp/unit-export-confirmation');
        await fsPromises.mkdir(root, { recursive: true });
        const scratch = await fsPromises.mkdtemp(path.join(root, 'run-'));
        const destination = path.join(scratch, 'existing.csv');
        const uri = mockVscode.Uri.file(path.join(scratch, 'source.db'));
        DocumentRegistry.set('prompt-export', { uri, databaseOperations: operations } as any);
        mock.method(mockVscode.window, 'showSaveDialog', async () => mockVscode.Uri.file(destination));
        const warning = mock.method(mockVscode.window, 'showWarningMessage', async (): Promise<string | undefined> => undefined);
        const run = () => exportTableCommand({} as any, undefined,
            { table: 'prompt_export', uri: uri.toString() }, ['value'], undefined, undefined, { format: 'csv' });
        try {
            await fsPromises.writeFile(destination, 'original');
            assert.deepStrictEqual(await run(), { success: false, cancelled: true });
            assert.strictEqual(await fsPromises.readFile(destination, 'utf8'), 'original');
            warning.mock.mockImplementation(async () => {
                await fsPromises.writeFile(destination, 'changed while confirming');
                return 'Replace';
            });
            const conflict = await run();
            assert.strictEqual(conflict.success, false);
            assert.match('message' in conflict ? conflict.message : '', /destination changed/);
            assert.strictEqual(await fsPromises.readFile(destination, 'utf8'), 'changed while confirming');
            warning.mock.mockImplementation(async () => 'Replace');
            assert.strictEqual((await run()).success, true);
            assert.strictEqual(await fsPromises.readFile(destination, 'utf8'), 'value\nnew');
            assert.deepStrictEqual(await fsPromises.readdir(scratch), ['existing.csv']);
        } finally {
            DocumentRegistry.delete('prompt-export');
            (operations as WasmDatabaseEngine).shutdown();
            await fsPromises.rm(scratch, { recursive: true, force: true });
        }
    });

    it('coalesces tiny workspace emissions before the final buffer copy', async () => {
        const sink = new CappedWorkspaceSink();
        for (let index = 0; index < 100_000; index++) {
            await sink.write('x');
        }

        const originalSet = Uint8Array.prototype.set;
        let finalCopyCount = 0;
        let output: Uint8Array;
        try {
            Uint8Array.prototype.set = function (...args: Parameters<Uint8Array['set']>): void {
                finalCopyCount++;
                originalSet.apply(this, args);
            };
            output = sink.finish();
        } finally {
            Uint8Array.prototype.set = originalSet;
        }

        assert.strictEqual(output!.byteLength, 100_000);
        assert.strictEqual(new TextDecoder().decode(output!), 'x'.repeat(100_000));
        assert.ok(
            finalCopyCount <= 2,
            `final workspace buffer required ${finalCopyCount} retained-chunk copies`
        );
    });

    it('coalesces local short-row emissions into bounded byte-identical writes', async () => {
        const database = await createDatabaseEngine({
            content: null,
            maxSize: 0,
            readOnlyMode: false
        });
        const operations = database.operations!;
        await operations.executeQuery('CREATE TABLE local_short_rows (value TEXT)');
        await operations.executeQuery(
            'WITH RECURSIVE seq(n) AS (' +
            'SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 40000' +
            ") INSERT INTO local_short_rows SELECT 'x' FROM seq"
        );

        const scratch = await fsPromises.mkdtemp(path.join(process.cwd(), '.stage-e-export-test-'));
        const destinationPath = path.join(scratch, 'short-rows.csv');
        const nodeFs = require('node:fs') as any;
        const originalCreateWriteStream = nodeFs.createWriteStream;
        let writeCalls = 0;
        try {
            nodeFs.createWriteStream = (...args: any[]) => {
                const stream = originalCreateWriteStream(...args);
                const originalWrite = stream.write;
                stream.write = function (...writeArgs: any[]) {
                    writeCalls++;
                    return originalWrite.apply(this, writeArgs);
                };
                return stream;
            };

            const rowCount = await exportTableToLocalFileForTests(
                { databaseOperations: operations } as any,
                destinationPath,
                'local_short_rows',
                ['value'],
                { format: 'csv', header: false }
            );

            assert.strictEqual(rowCount, 40000);
            assert.strictEqual(
                await fsPromises.readFile(destinationPath, 'utf8'),
                'x' + '\nx'.repeat(39999)
            );
            assert.ok(
                writeCalls <= 2,
                `local export issued ${writeCalls} underlying writes for 79,999 output bytes`
            );
        } finally {
            nodeFs.createWriteStream = originalCreateWriteStream;
            (operations as WasmDatabaseEngine).shutdown();
            await fsPromises.rm(scratch, { recursive: true, force: true });
        }
    });

    it('writes a sibling temp and renames it only after the stream has finished', async () => {
        const database = await createDatabaseEngine({
            content: null,
            maxSize: 0,
            readOnlyMode: false
        });
        const operations = database.operations!;
        await operations.executeQuery('CREATE TABLE stage_e_atomic (payload BLOB)');
        await operations.executeQuery(
            'INSERT INTO stage_e_atomic VALUES (?)',
            [new Uint8Array([1, 2, 3, 4])]
        );

        const scratch = await fsPromises.mkdtemp(path.join(process.cwd(), '.stage-e-export-test-'));
        const finalPath = path.join(scratch, 'atomic.json');
        const documentUri = mockVscode.Uri.parse('vscode-sqlite://stage-e-atomic.db');
        const originalShowSaveDialog = mockVscode.window.showSaveDialog;
        const nodeFs = require('node:fs') as typeof import('node:fs');
        const originalRename = nodeFs.promises.rename;
        let observedRename: { from: string; to: string } | undefined;
        DocumentRegistry.set('stage-e-atomic', {
            uri: documentUri,
            databaseOperations: operations
        } as any);

        try {
            mockVscode.window.showSaveDialog = async (): Promise<any> => mockVscode.Uri.file(finalPath);
            nodeFs.promises.rename = async (from, to) => {
                observedRename = { from: String(from), to: String(to) };
                return originalRename(from, to);
            };

            await exportTableCommand(
                {} as any,
                undefined,
                { table: 'stage_e_atomic', uri: documentUri.toString() },
                ['payload'],
                undefined,
                undefined,
                { format: 'json' }
            );

            assert.ok(observedRename, 'the completed temp file was not renamed');
            assert.strictEqual(observedRename.to, finalPath);
            assert.strictEqual(path.dirname(observedRename.from), scratch);
            assert.notStrictEqual(observedRename.from, finalPath);
            assert.strictEqual(
                await fsPromises.readFile(finalPath, 'utf8'),
                JSON.stringify([{ payload: 'AQIDBA==' }], null, 2)
            );
            assert.deepStrictEqual(await fsPromises.readdir(scratch), ['atomic.json']);
        } finally {
            nodeFs.promises.rename = originalRename;
            mockVscode.window.showSaveDialog = originalShowSaveDialog;
            DocumentRegistry.delete('stage-e-atomic');
            (operations as WasmDatabaseEngine).shutdown();
            await fsPromises.rm(scratch, { recursive: true, force: true });
        }
    });

    it('returns the completed export without waiting for notification dismissal', async () => {
        const database = await createDatabaseEngine({
            content: null,
            maxSize: 0,
            readOnlyMode: false
        });
        const operations = database.operations!;
        await operations.executeQuery(
            "CREATE TABLE notification_export (value TEXT); " +
            "INSERT INTO notification_export VALUES ('done')"
        );

        const scratch = await fsPromises.mkdtemp(path.join(process.cwd(), '.stage-e-export-test-'));
        const finalPath = path.join(scratch, 'notification.json');
        const documentUri = mockVscode.Uri.parse('vscode-sqlite://notification-export.db');
        const originalShowSaveDialog = mockVscode.window.showSaveDialog;
        const originalShowInformationMessage = mockVscode.window.showInformationMessage;
        let notificationMessage: unknown;
        let notificationShown!: () => void;
        const notificationStarted = new Promise<void>(resolve => { notificationShown = resolve; });
        let dismissNotification!: () => void;
        const notificationDismissed = new Promise<void>(resolve => {
            dismissNotification = resolve;
        });
        let exportPromise: Promise<unknown> | undefined;
        DocumentRegistry.set('notification-export', {
            uri: documentUri,
            databaseOperations: operations
        } as any);

        try {
            mockVscode.window.showSaveDialog = async (): Promise<any> => mockVscode.Uri.file(finalPath);
            mockVscode.window.showInformationMessage = (...args: unknown[]): any => {
                notificationMessage = args[0];
                notificationShown();
                return notificationDismissed;
            };

            exportPromise = exportTableCommand(
                {} as any,
                undefined,
                { table: 'notification_export', uri: documentUri.toString() },
                ['value'],
                undefined,
                undefined,
                { format: 'json' }
            );
            await notificationStarted;
            assert.strictEqual(
                notificationMessage,
                `Exported 1 row to ${finalPath}`
            );

            const settled = await Promise.race([
                exportPromise.then(result => ({ kind: 'resolved' as const, result })),
                new Promise<{ kind: 'timeout' }>(resolve => {
                    setTimeout(() => resolve({ kind: 'timeout' }), 50);
                })
            ]);
            assert.notStrictEqual(
                settled.kind,
                'timeout',
                'completed export RPC remained blocked on notification dismissal'
            );
            if (settled.kind === 'resolved') {
                assert.deepStrictEqual(settled.result, {
                    success: true,
                    rowCount: 1,
                    destination: finalPath
                });
            }
        } finally {
            dismissNotification();
            await exportPromise?.catch(() => {});
            mockVscode.window.showInformationMessage = originalShowInformationMessage;
            mockVscode.window.showSaveDialog = originalShowSaveDialog;
            DocumentRegistry.delete('notification-export');
            (operations as WasmDatabaseEngine).shutdown();
            await fsPromises.rm(scratch, { recursive: true, force: true });
        }
    });

    it('refuses to overwrite a local destination changed while the export was streaming', async () => {
        const database = await createDatabaseEngine({
            content: null,
            maxSize: 0,
            readOnlyMode: false
        });
        const operations = database.operations!;
        await operations.executeQuery(
            "CREATE TABLE export_conflict (value TEXT); INSERT INTO export_conflict VALUES ('exported')"
        );
        const scratch = await fsPromises.mkdtemp(path.join(process.cwd(), '.stage-e-export-test-'));
        const destinationPath = path.join(scratch, 'conflict.csv');
        await fsPromises.writeFile(destinationPath, 'original');
        const nodeFs = require('node:fs') as typeof import('node:fs');
        const originalCreateWriteStream = nodeFs.createWriteStream;
        let externalWriteDone = false;
        try {
            nodeFs.createWriteStream = ((...args: any[]) => {
                const stream = (originalCreateWriteStream as any)(...args);
                const originalWrite = stream.write;
                stream.write = function (this: any, ...writeArgs: any[]) {
                    if (!externalWriteDone) {
                        externalWriteDone = true;
                        nodeFs.writeFileSync(destinationPath, 'external-writer');
                    }
                    return originalWrite.apply(this, writeArgs as any);
                } as typeof stream.write;
                return stream;
            }) as typeof nodeFs.createWriteStream;

            await assert.rejects(
                () => exportTableToLocalFileForTests(
                    { databaseOperations: operations } as any,
                    destinationPath,
                    'export_conflict',
                    ['value'],
                    { format: 'csv', header: true }
                ),
                /destination changed during the export/i
            );
            assert.strictEqual(await fsPromises.readFile(destinationPath, 'utf8'), 'external-writer');
            assert.deepStrictEqual(await fsPromises.readdir(scratch), ['conflict.csv']);
        } finally {
            nodeFs.createWriteStream = originalCreateWriteStream;
            (operations as WasmDatabaseEngine).shutdown();
            await fsPromises.rm(scratch, { recursive: true, force: true });
        }
    });

    it('preserves 0644 mode when replacing an existing destination', async (t) => {
        if (process.platform === 'win32') {
            t.skip('POSIX permission bits are not available on Windows');
            return;
        }

        const database = await createDatabaseEngine({
            content: null,
            maxSize: 0,
            readOnlyMode: false
        });
        const operations = database.operations!;
        await operations.executeQuery(
            "CREATE TABLE mode_export (value TEXT); INSERT INTO mode_export VALUES ('new-content')"
        );
        const scratch = await fsPromises.mkdtemp(path.join(process.cwd(), '.stage-e-export-test-'));
        const destinationPath = path.join(scratch, 'existing.json');
        await fsPromises.writeFile(destinationPath, 'old-content');
        await fsPromises.chmod(destinationPath, 0o644);

        try {
            const rowCount = await exportTableToLocalFileForTests(
                { databaseOperations: operations } as any,
                destinationPath,
                'mode_export',
                ['value'],
                { format: 'json' }
            );

            assert.strictEqual(rowCount, 1);
            assert.strictEqual((await fsPromises.stat(destinationPath)).mode & 0o777, 0o644);
        } finally {
            (operations as WasmDatabaseEngine).shutdown();
            await fsPromises.rm(scratch, { recursive: true, force: true });
        }
    });

    it('gives an export over a file its owner alone access where the NFSv4 access list of that file was not given, and says so each time', async (t) => {
        if (process.platform === 'win32') {
            t.skip('POSIX permission bits are not available on Windows');
            return;
        }
        const said: string[] = [];
        t.mock.method(console, 'warn', (...words: unknown[]) => { said.push(words.map(String).join(' ')); });
        const copied = nfs4Lists.copied;
        const database = await createDatabaseEngine({ content: null, maxSize: 0, readOnlyMode: false });
        const operations = database.operations!;
        await operations.executeQuery("CREATE TABLE mode_export (value TEXT); INSERT INTO mode_export VALUES ('new-content')");
        const scratch = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'sqlite-explorer-nfs4-export-'));
        const destinationPath = path.join(scratch, 'existing.json');
        try {
            const modes: Record<string, number> = {};
            for (const answer of ['none', 'refused', undefined, 'copied'] as const) {
                await fsPromises.writeFile(destinationPath, 'old-content');
                await fsPromises.chmod(destinationPath, 0o640);
                nfs4Lists.copied = () => answer;
                assert.strictEqual(await exportTableToLocalFileForTests({ databaseOperations: operations } as any, destinationPath, 'mode_export', ['value'], { format: 'json' }), 1);
                modes[String(answer)] = (await fsPromises.stat(destinationPath)).mode & 0o777;
            }
            assert.deepStrictEqual(modes, { none: 0o640, refused: 0o600, undefined: 0o600, copied: 0o640 });
            assert.strictEqual(said.filter((line) => /NFSv4 access list/.test(line)).length, 2);
        } finally {
            nfs4Lists.copied = copied;
            (operations as WasmDatabaseEngine).shutdown();
            await fsPromises.rm(scratch, { recursive: true, force: true });
        }
    });

    it('gives the group bits of the old mode only to the group they were for', async (t) => {
        if (process.platform === 'win32') {
            t.skip('POSIX permission bits are not available on Windows');
            return;
        }

        const database = await createDatabaseEngine({
            content: null,
            maxSize: 0,
            readOnlyMode: false
        });
        const operations = database.operations!;
        await operations.executeQuery(
            "CREATE TABLE group_export (value TEXT); INSERT INTO group_export VALUES ('new-content')"
        );
        const scratch = await fsPromises.mkdtemp(path.join(process.cwd(), '.stage-e-export-test-'));
        const nodeFs = require('node:fs') as any;
        const originalFchown = nodeFs.fchown;
        const before = accessEntryTools.use;
        try {
            await fsPromises.writeFile(path.join(scratch, 'probe'), '');
            const madeGid = (await fsPromises.stat(path.join(scratch, 'probe'))).gid;
            const otherGid = process.getgroups?.().find((gid) => gid !== madeGid);
            const exportOver = async (
                given: { refuse: 'both' | 'owner' | 'none'; gid: number; listing?: string[]; made?: string[]; takes?: boolean; unread?: boolean; mode?: number }
            ): Promise<{ mode: number; gid: number; written: string[][]; reads?: number }> => {
                const destinationPath = path.join(scratch, 'existing.json');
                await fsPromises.writeFile(destinationPath, 'old-content');
                await fsPromises.chown(destinationPath, -1, given.gid);
                await fsPromises.chmod(destinationPath, given.mode ?? 0o660);
                const written: string[][] = [];
                let reads = 0;
                let made = given.made ?? ['user::rw-', 'group::---', 'other::---'];
                accessEntryTools.use = given.listing === undefined ? null : {
                    readsByDescriptor: true,
                    // macOS: the new file is made with nothing its folder hands down.
                    bare: (_folder, name) => {
                        const file = path.join(scratch, name);
                        fsSync.writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
                        const { dev, ino, uid } = fsSync.statSync(file, { bigint: true });
                        return { dev, ino, uid, bare: true };
                    },
                    // The destination by its name, and the new file.
                    read: (files) => {
                        reads++;
                        return given.unread ? undefined : files.map((file) => [...(file.path === destinationPath ? given.listing! : made)]);
                    },
                    write: (_fd, entries) => {
                        written.push([...entries]);
                        if (given.takes === false) return false;
                        made = [...entries];
                        return true;
                    }
                };
                nodeFs.fchown = (fd: number, uid: number, gid: number, callback: (error: Error | null) => void) => {
                    if (given.refuse === 'both' || (given.refuse === 'owner' && uid !== -1)) {
                        process.nextTick(callback, Object.assign(new Error('EPERM: operation not permitted, fchown'), { code: 'EPERM' }));
                        return;
                    }
                    originalFchown.call(nodeFs, fd, uid, gid, callback);
                };
                const rowCount = await exportTableToLocalFileForTests(
                    { databaseOperations: operations } as any,
                    destinationPath,
                    'group_export',
                    ['value'],
                    { format: 'json' }
                );
                assert.strictEqual(rowCount, 1);
                const after = await fsPromises.stat(destinationPath);
                return { mode: after.mode & 0o777, gid: after.gid, written, ...(given.listing === undefined ? {} : { reads }) };
            };

            // The destination's group as a new file there gets it: the old mode, whatever is refused.
            assert.deepStrictEqual(await exportOver({ refuse: 'both', gid: madeGid }), { mode: 0o660, gid: madeGid, written: [] });
            assert.deepStrictEqual(await exportOver({ refuse: 'none', gid: madeGid }), { mode: 0o660, gid: madeGid, written: [] });
            // Entries beyond the mode: the new file gets them, those that refuse among them, and the old mode.
            const ids = process.getuid!() + 7;
            const shared = (group: string) => ['user::rw-', `user:${ids}:rw-`, `group::${group}`, 'mask::rw-', 'other::---'];
            for (const group of ['---', 'r--', 'rw-']) {
                assert.deepStrictEqual(await exportOver({ refuse: 'none', gid: madeGid, listing: shared(group) }), { mode: 0o660, gid: madeGid, written: [shared(group)], reads: 2 }, group);
            }
            const refusing = ['user::rw-', 'group::rw-', `group:${ids}:---`, 'mask::rw-', 'other::r--'];
            assert.deepStrictEqual(await exportOver({ refuse: 'none', gid: madeGid, listing: refusing }), { mode: 0o660, gid: madeGid, written: [refusing], reads: 2 });
            // Nothing beyond either mode: one look, nothing set.
            assert.deepStrictEqual(await exportOver({ refuse: 'none', gid: madeGid, listing: ['user::rw-', 'group::rw-', 'other::---'] }), { mode: 0o660, gid: madeGid, written: [], reads: 1 });
            // What the folder hands the new file is replaced by the old file's entries, or kept where it is the same.
            const handed = ['user::rw-', `user:${ids}:rwx`, 'group::r-x', 'mask::rw-', 'other::---'];
            assert.deepStrictEqual(await exportOver({ refuse: 'none', gid: madeGid, listing: shared('---'), made: handed }), { mode: 0o660, gid: madeGid, written: [shared('---')], reads: 2 });
            assert.deepStrictEqual(await exportOver({ refuse: 'none', gid: madeGid, listing: handed, made: handed }), { mode: 0o660, gid: madeGid, written: [], reads: 1 });
            // Entries that cannot be read, or that the program does not take.
            assert.deepStrictEqual(await exportOver({ refuse: 'none', gid: madeGid, listing: shared('---'), unread: true }), { mode: 0o660, gid: madeGid, written: [], reads: 1 });
            // Not taken: the group bits are what the old group's own entry gives, not the mask a mode alone would give it.
            assert.deepStrictEqual(await exportOver({ refuse: 'none', gid: madeGid, listing: shared('---'), takes: false }), { mode: 0o600, gid: madeGid, written: [shared('---')], reads: 1 });
            assert.deepStrictEqual(await exportOver({ refuse: 'none', gid: madeGid, listing: shared('r--'), takes: false }), { mode: 0o640, gid: madeGid, written: [shared('r--')], reads: 1 });
            // Entries for ids that refuse other accounts, not taken: those get no more than the entries gave, and the log says so.
            // Nothing here says whether the account is in the file's group, so the group gets no more either.
            const said: string[] = [];
            t.mock.method(console, 'warn', (...words: unknown[]) => { said.push(words.map(String).join(' ')); });
            const refusingIds = ['user::rw-', `user:${ids}:---`, 'group::rw-', 'mask::rw-', 'other::r--'];
            assert.deepStrictEqual(await exportOver({ refuse: 'none', gid: madeGid, mode: 0o664, listing: refusingIds, takes: false }), { mode: 0o600, gid: madeGid, written: [refusingIds], reads: 1 });
            assert.deepStrictEqual(said.filter((words) => /mode 664 -> 600/.test(words)).length, 1, String(said));
            const givingIds = ['user::rw-', `user:${ids}:rw-`, 'group::rw-', 'mask::rw-', 'other::r--'];
            assert.deepStrictEqual(await exportOver({ refuse: 'none', gid: madeGid, mode: 0o664, listing: givingIds, takes: false }), { mode: 0o664, gid: madeGid, written: [givingIds], reads: 1 });
            assert.deepStrictEqual(said.filter((words) => /mode 664/.test(words)).length, 1, String(said));
            t.mock.restoreAll();
            if (otherGid === undefined) {
                t.diagnostic('this account is in one group only: a destination of another group is not tried');
                return;
            }
            // Another group: kept where it can be given, and otherwise its bits are cut to the other bits.
            assert.deepStrictEqual(await exportOver({ refuse: 'none', gid: otherGid }), { mode: 0o660, gid: otherGid, written: [] });
            assert.deepStrictEqual(await exportOver({ refuse: 'owner', gid: otherGid }), { mode: 0o660, gid: otherGid, written: [] });
            assert.deepStrictEqual(await exportOver({ refuse: 'both', gid: otherGid }), { mode: 0o600, gid: madeGid, written: [] });
            // Neither kept, with entries that can be set: the old group gets an entry of its own, and the group bits are their mask.
            const own = `group:${otherGid}:`;
            assert.deepStrictEqual(
                await exportOver({ refuse: 'both', gid: otherGid, listing: ['user::rw-', 'group::rw-', 'other::---'] }),
                { mode: 0o660, gid: madeGid, written: [['user::rw-', 'group::---', `${own}rw-`, 'mask::rw-', 'other::---']], reads: 2 }
            );
            assert.deepStrictEqual(
                await exportOver({ refuse: 'both', gid: otherGid, listing: ['user::rw-', 'group::---', 'other::r--'] }),
                { mode: 0o640, gid: madeGid, written: [['user::rw-', 'group::---', `${own}---`, 'mask::r--', 'other::r--']], reads: 2 }
            );
            assert.deepStrictEqual(
                await exportOver({ refuse: 'both', gid: otherGid, listing: ['user::rw-', 'group::rw-', 'other::---'], takes: false }),
                { mode: 0o600, gid: madeGid, written: [['user::rw-', 'group::---', `${own}rw-`, 'mask::rw-', 'other::---']], reads: 1 }
            );
        } finally {
            nodeFs.fchown = originalFchown;
            accessEntryTools.use = before;
            (operations as WasmDatabaseEngine).shutdown();
            await fsPromises.rm(scratch, { recursive: true, force: true });
        }
    });

    it('goes on as a save does where its file keeps the old mode and its owner and group cannot be kept', async (t) => {
        if (process.platform === 'win32') {
            t.skip('POSIX permission bits are not available on Windows');
            return;
        }
        const database = await createDatabaseEngine({ content: null, maxSize: 0, readOnlyMode: false });
        const operations = database.operations!;
        await operations.executeQuery("CREATE TABLE kept_mode_export (value TEXT); INSERT INTO kept_mode_export VALUES ('new-content')");
        const scratch = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'sqlite-explorer-kept-mode-'));
        const nodeFs = require('node:fs') as any;
        const originals = { fchown: nodeFs.fchown, fchmod: nodeFs.fchmod, fstat: nodeFs.fstat };
        const before = accessEntryTools.use;
        try {
            const destinationPath = path.join(scratch, 'existing.json');
            const exportOver = async (reported: { mode: number; gid: 'old' | 'other' }): Promise<string> => {
                await fsPromises.writeFile(destinationPath, 'old-content');
                await fsPromises.chmod(destinationPath, 0o660);
                const oldGid = (await fsPromises.stat(destinationPath)).gid;
                accessEntryTools.use = null;
                // As a filesystem that keeps no modes and is not this account's: owner, group and mode are refused, and every file reports the same.
                const refused = (call: string) => Object.assign(new Error(`EPERM: operation not permitted, ${call}`), { code: 'EPERM' });
                nodeFs.fchown = (_fd: number, _uid: number, _gid: number, callback: (error: Error | null) => void) => process.nextTick(callback, refused('fchown'));
                nodeFs.fchmod = (_fd: number, _mode: number, callback: (error: Error | null) => void) => process.nextTick(callback, refused('fchmod'));
                nodeFs.fstat = (fd: number, ...rest: unknown[]) => {
                    const callback = rest.pop() as (error: Error | null, stats?: unknown) => void;
                    originals.fstat.call(nodeFs, fd, (error: Error | null, stats: any) => {
                        if (error) return callback(error);
                        callback(null, Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, { mode: 0o100000 | reported.mode, gid: reported.gid === 'old' ? oldGid : oldGid + 1 }));
                    });
                };
                try {
                    await exportTableToLocalFileForTests({ databaseOperations: operations } as any, destinationPath, 'kept_mode_export', ['value'], { format: 'json' });
                    return 'exported';
                } catch (error) {
                    return String((error as Error).message);
                } finally {
                    Object.assign(nodeFs, originals);
                }
            };
            // Another group with the old mode goes on, as the old group with the mode asked does; another mode does not.
            assert.strictEqual(await exportOver({ mode: 0o660, gid: 'other' }), 'exported');
            assert.strictEqual(await exportOver({ mode: 0o660, gid: 'old' }), 'exported');
            assert.match(await exportOver({ mode: 0o640, gid: 'other' }), /fchmod/);
            assert.match(await exportOver({ mode: 0o600, gid: 'old' }), /fchmod/);
        } finally {
            Object.assign(nodeFs, originals);
            accessEntryTools.use = before;
            (operations as WasmDatabaseEngine).shutdown();
            await fsPromises.rm(scratch, { recursive: true, force: true });
        }
    });

    it('keeps the old group and owner of a destination this account cannot read where it cannot keep its owner and group (Linux kernel)', async (t) => {
        const programs = ['/usr/bin/setpriv', '/usr/bin/getfacl', '/usr/bin/setfacl'];
        if (process.platform !== 'linux' || process.getuid!() !== 0 || !programs.every((program) => fsSync.existsSync(program))) {
            t.skip('Linux, as root, with setpriv, getfacl and setfacl: the kernel is asked as other accounts');
            return;
        }
        const database = await createDatabaseEngine({ content: null, maxSize: 0, readOnlyMode: false });
        const operations = database.operations!;
        await operations.executeQuery("CREATE TABLE unread_export (value TEXT); INSERT INTO unread_export VALUES ('new-content')");
        const scratch = await fsPromises.mkdtemp('/tmp/sqlite-explorer-export-kernel-');
        await fsPromises.chmod(scratch, 0o755);
        const nodeFs = require('node:fs') as any;
        const originalFchown = nodeFs.fchown;
        const originalOpenSync = nodeFs.openSync;
        const before = accessEntryTools.use;
        // Ids no account here has: the old owner, his group, a member of it, and an account in neither.
        const [owner, group, member, outsider] = [52100, 53100, 52102, 52107];
        const can = (file: string, uid: number, gid: number): string => {
            const opens = (redirect: string): boolean => childProcess.spawnSync('/usr/bin/setpriv', [
                `--reuid=${uid}`, `--regid=${gid}`, '--clear-groups', '--', '/bin/sh', '-c', `exec 3${redirect}"$1"`, 'sh', file
            ]).status === 0;
            return `${opens('<') ? 'r' : '-'}${opens('>>') ? 'w' : '-'}`;
        };
        const asked = (file: string) => ({ owner: can(file, owner, group), member: can(file, member, group), outsider: can(file, outsider, 53107) });
        try {
            const destinationPath = path.join(scratch, 'existing.json');
            for (const mode of [0o602, 0o620]) {
                await fsPromises.writeFile(destinationPath, 'old-content');
                await fsPromises.chown(destinationPath, owner, group);
                await fsPromises.chmod(destinationPath, mode);
                const old = asked(destinationPath);
                // As for an account that is neither its owner nor in its group: no owner or group, and no reading of the destination.
                nodeFs.fchown = (_fd: number, _uid: number, _gid: number, callback: (error: Error | null) => void) => {
                    process.nextTick(callback, Object.assign(new Error('EPERM: operation not permitted, fchown'), { code: 'EPERM' }));
                };
                nodeFs.openSync = (file: unknown, flags: unknown, ...rest: unknown[]) => {
                    const readsIt = typeof flags === 'number' && (flags & nodeFs.constants.O_NOFOLLOW) !== 0 && (flags & 0o10000000) === 0;
                    if (String(file) === destinationPath && readsIt) throw Object.assign(new Error(`EACCES: permission denied, open '${destinationPath}'`), { code: 'EACCES' });
                    return originalOpenSync.call(nodeFs, file, flags, ...rest);
                };
                accessEntryTools.use = undefined;
                try {
                    await exportTableToLocalFileForTests({ databaseOperations: operations } as any, destinationPath, 'unread_export', ['value'], { format: 'json' });
                } finally {
                    nodeFs.fchown = originalFchown;
                    nodeFs.openSync = originalOpenSync;
                    accessEntryTools.use = null;
                }
                assert.deepStrictEqual(JSON.parse(await fsPromises.readFile(destinationPath, 'utf8')), [{ value: 'new-content' }]);
                assert.deepStrictEqual(asked(destinationPath), old, mode.toString(8));
            }
        } finally {
            nodeFs.fchown = originalFchown;
            nodeFs.openSync = originalOpenSync;
            accessEntryTools.use = before;
            (operations as WasmDatabaseEngine).shutdown();
            await fsPromises.rm(scratch, { recursive: true, force: true });
        }
    });

    it('keeps the destination\'s stored entries on macOS, and fails as before, leaving nothing, where its entries refuse the replacement', async (t) => {
        if (process.platform !== 'darwin' || !fsSync.existsSync('/usr/bin/ruby')) {
            t.skip('macOS with the system Ruby');
            return;
        }
        const database = await createDatabaseEngine({ content: null, maxSize: 0, readOnlyMode: false });
        const operations = database.operations!;
        await operations.executeQuery("CREATE TABLE listed_export (value TEXT); INSERT INTO listed_export VALUES ('new-content')");
        const scratch = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'listed-export-test-'));
        const before = accessEntryTools.use;
        const shown = (file: string): string[] => childProcess.execFileSync('/bin/ls', ['-le', file], { encoding: 'utf8' })
            .split('\n').flatMap((line) => /^ \d+: (.+)$/.exec(line)?.[1] ?? []);
        try {
            accessEntryTools.use = undefined;
            const destinationPath = path.join(scratch, 'existing.json');
            const exportOver = async (entry: string) => {
                await fsPromises.rm(destinationPath, { force: true }).catch(() => undefined);
                await fsPromises.writeFile(destinationPath, 'old-content');
                childProcess.execFileSync('/bin/chmod', ['+a', entry, destinationPath]);
                return exportTableToLocalFileForTests({ databaseOperations: operations } as any, destinationPath, 'listed_export', ['value'], { format: 'json' });
            };
            assert.strictEqual(await exportOver('user:nobody allow read,write'), 1);
            assert.deepStrictEqual(shown(destinationPath), ['user:nobody allow read,write']);
            childProcess.execFileSync('/bin/chmod', ['-N', destinationPath]);
            // The replacement is refused, as it was without the entries; the export's own file is removed.
            await assert.rejects(exportOver('everyone deny delete'), (error: NodeJS.ErrnoException) => error.code === 'EACCES' && /rename/.test(error.message));
            assert.deepStrictEqual(await fsPromises.readdir(scratch), ['existing.json']);
            assert.strictEqual(await fsPromises.readFile(destinationPath, 'utf8'), 'old-content');
        } finally {
            accessEntryTools.use = before;
            childProcess.execFileSync('/bin/chmod', ['-R', '-N', scratch]);
            (operations as WasmDatabaseEngine).shutdown();
            await fsPromises.rm(scratch, { recursive: true, force: true });
        }
    });

    it('uses the process umask for a new destination', async (t) => {
        if (process.platform === 'win32') {
            t.skip('POSIX permission bits are not available on Windows');
            return;
        }

        const database = await createDatabaseEngine({
            content: null,
            maxSize: 0,
            readOnlyMode: false
        });
        const operations = database.operations!;
        await operations.executeQuery(
            "CREATE TABLE umask_export (value TEXT); INSERT INTO umask_export VALUES ('new-content')"
        );
        const scratch = await fsPromises.mkdtemp(path.join(process.cwd(), '.stage-e-export-test-'));
        const destinationPath = path.join(scratch, 'new.json');
        const previousUmask = process.umask(0o027);

        try {
            const rowCount = await exportTableToLocalFileForTests(
                { databaseOperations: operations } as any,
                destinationPath,
                'umask_export',
                ['value'],
                { format: 'json' }
            );

            assert.strictEqual(rowCount, 1);
            assert.strictEqual((await fsPromises.stat(destinationPath)).mode & 0o777, 0o640);
        } finally {
            process.umask(previousUmask);
            (operations as WasmDatabaseEngine).shutdown();
            await fsPromises.rm(scratch, { recursive: true, force: true });
        }
    });

    it('writes through an existing destination symlink without replacing the link or target mode', { skip: NO_FILE_SYMLINKS }, async () => {
        const database = await createDatabaseEngine({
            content: null,
            maxSize: 0,
            readOnlyMode: false
        });
        const operations = database.operations!;
        await operations.executeQuery(
            "CREATE TABLE symlink_export (value TEXT); INSERT INTO symlink_export VALUES ('new-content')"
        );
        const scratch = await fsPromises.mkdtemp(path.join(process.cwd(), '.stage-e-export-test-'));
        const targetPath = path.join(scratch, 'target.json');
        const linkPath = path.join(scratch, 'destination.json');
        await fsPromises.writeFile(targetPath, 'old-content');
        await fsPromises.chmod(targetPath, 0o644);
        await fsPromises.symlink(targetPath, linkPath);

        try {
            const rowCount = await exportTableToLocalFileForTests(
                { databaseOperations: operations } as any,
                linkPath,
                'symlink_export',
                ['value'],
                { format: 'json' }
            );

            assert.strictEqual(rowCount, 1);
            assert.strictEqual((await fsPromises.lstat(linkPath)).isSymbolicLink(), true);
            assert.strictEqual(
                await fsPromises.readFile(targetPath, 'utf8'),
                JSON.stringify([{ value: 'new-content' }], null, 2)
            );
            if (process.platform !== 'win32') {
                assert.strictEqual((await fsPromises.stat(targetPath)).mode & 0o777, 0o644);
            }
        } finally {
            (operations as WasmDatabaseEngine).shutdown();
            await fsPromises.rm(scratch, { recursive: true, force: true });
        }
    });

    it('cancels between oversized-cell chunks and removes every partial file', async () => {
        const database = await createDatabaseEngine({
            content: null,
            maxSize: 0,
            readOnlyMode: false
        });
        const operations = database.operations!;
        const blob = new Uint8Array(EXPORT_CELL_CHUNK_BYTES * 3);
        blob.fill(0x5a);
        await operations.executeQuery('CREATE TABLE stage_e_cancel (payload BLOB)');
        await operations.executeQuery('INSERT INTO stage_e_cancel VALUES (?)', [blob]);

        let cancelled = false;
        const cancellableOperations = new Proxy(operations, {
            get(target, property, receiver) {
                if (property === 'readCellChunk') {
                    return async (...args: Parameters<DatabaseOperations['readCellChunk']>) => {
                        const chunk = await target.readCellChunk(...args);
                        cancelled = true;
                        return chunk;
                    };
                }
                const value = Reflect.get(target, property, receiver);
                return typeof value === 'function' ? value.bind(target) : value;
            }
        });
        const scratch = await fsPromises.mkdtemp(path.join(process.cwd(), '.stage-e-export-test-'));
        const finalPath = path.join(scratch, 'cancelled.json');
        const documentUri = mockVscode.Uri.parse('vscode-sqlite://stage-e-cancel.db');
        const originalShowSaveDialog = mockVscode.window.showSaveDialog;
        const originalWithProgress = mockVscode.window.withProgress;
        DocumentRegistry.set('stage-e-cancel', {
            uri: documentUri,
            databaseOperations: cancellableOperations
        } as any);

        try {
            mockVscode.window.showSaveDialog = async (): Promise<any> => mockVscode.Uri.file(finalPath);
            mockVscode.window.withProgress = async (_options: unknown, task: Function): Promise<any> => task(
                { report: () => {} },
                {
                    get isCancellationRequested() { return cancelled; },
                    onCancellationRequested: () => ({ dispose: () => {} })
                }
            );

            await exportTableCommand(
                {} as any,
                undefined,
                { table: 'stage_e_cancel', uri: documentUri.toString() },
                ['payload'],
                undefined,
                undefined,
                { format: 'json' }
            );

            assert.strictEqual(cancelled, true, 'the oversized cell never reached the chunk loop');
            await assert.rejects(fsPromises.stat(finalPath), (error: any) => error?.code === 'ENOENT');
            assert.deepStrictEqual(await fsPromises.readdir(scratch), []);
        } finally {
            mockVscode.window.showSaveDialog = originalShowSaveDialog;
            mockVscode.window.withProgress = originalWithProgress;
            DocumentRegistry.delete('stage-e-cancel');
            (operations as WasmDatabaseEngine).shutdown();
            await fsPromises.rm(scratch, { recursive: true, force: true });
        }
    });

    it('uses a capped sibling-temp workspace.fs write for non-local destinations', async () => {
        const database = await createDatabaseEngine({
            content: null,
            maxSize: 0,
            readOnlyMode: false
        });
        const operations = database.operations!;
        await operations.executeQuery('CREATE TABLE stage_e_remote (value TEXT)');
        await operations.executeQuery("INSERT INTO stage_e_remote VALUES ('remote')");
        const documentUri = mockVscode.Uri.parse('vscode-sqlite://stage-e-remote.db');
        const destination = {
            ...mockVscode.Uri.file('/remote/export.json'),
            scheme: 'vscode-remote',
            toString: () => 'vscode-remote:///remote/export.json'
        };
        const originalShowSaveDialog = mockVscode.window.showSaveDialog;
        const originalStat = mockVscode.workspace.fs.stat;
        const originalWriteFile = mockVscode.workspace.fs.writeFile;
        const originalRename = mockVscode.workspace.fs.rename;
        const originalDelete = mockVscode.workspace.fs.delete;
        let tempUri: any;
        let written: Uint8Array = new Uint8Array();
        let renamed: { from: any; to: any } | undefined;
        DocumentRegistry.set('stage-e-remote', {
            uri: documentUri,
            databaseOperations: operations
        } as any);

        try {
            mockVscode.window.showSaveDialog = async (): Promise<any> => destination;
            // Nothing is there yet.
            mockVscode.workspace.fs.stat = async () => {
                throw Object.assign(new Error('FileNotFound'), { code: 'FileNotFound' });
            };
            mockVscode.workspace.fs.writeFile = async (uri: any, bytes: Uint8Array) => {
                tempUri = uri;
                written = bytes;
            };
            mockVscode.workspace.fs.rename = async (from: any, to: any) => {
                renamed = { from, to };
            };
            mockVscode.workspace.fs.delete = async () => {
                throw new Error('successful non-local export must not delete its completed temp');
            };

            await exportTableCommand(
                {} as any,
                undefined,
                { table: 'stage_e_remote', uri: documentUri.toString() },
                ['value'],
                undefined,
                undefined,
                { format: 'json' }
            );

            assert.ok(tempUri, 'workspace.fs did not receive a sibling temp write');
            assert.notStrictEqual(tempUri.toString(), destination.toString());
            assert.strictEqual(new TextDecoder().decode(written), JSON.stringify([{ value: 'remote' }], null, 2));
            assert.ok(renamed, 'workspace.fs temp was not renamed');
            assert.strictEqual(renamed.from, tempUri);
            assert.strictEqual(renamed.to, destination);
        } finally {
            mockVscode.window.showSaveDialog = originalShowSaveDialog;
            mockVscode.workspace.fs.stat = originalStat;
            mockVscode.workspace.fs.writeFile = originalWriteFile;
            mockVscode.workspace.fs.rename = originalRename;
            mockVscode.workspace.fs.delete = originalDelete;
            DocumentRegistry.delete('stage-e-remote');
            (operations as WasmDatabaseEngine).shutdown();
        }
    });

    it('preserves a non-local destination changed before the staged export is published', async () => {
        const database = await createDatabaseEngine({
            content: null,
            maxSize: 0,
            readOnlyMode: false
        });
        const operations = database.operations!;
        await operations.executeQuery(
            "CREATE TABLE remote_conflict (value TEXT); INSERT INTO remote_conflict VALUES ('exported')"
        );
        const documentUri = mockVscode.Uri.parse('vscode-sqlite://remote-conflict.db');
        const destination = {
            ...mockVscode.Uri.file('/remote/conflict.csv'),
            scheme: 'vscode-remote',
            toString: () => 'vscode-remote:///remote/conflict.csv'
        };
        const originalShowSaveDialog = mockVscode.window.showSaveDialog;
        const originalShowErrorMessage = mockVscode.window.showErrorMessage;
        const originalFs = mockVscode.workspace.fs;
        let destinationBytes = new TextEncoder().encode('original');
        let destinationMtime = 1;
        let renamed = false;
        let temporaryUri: any;
        const deleted: any[] = [];
        let shownError = '';
        DocumentRegistry.set('remote-conflict', {
            uri: documentUri,
            databaseOperations: operations
        } as any);

        try {
            mockVscode.window.showSaveDialog = async (): Promise<any> => destination;
            mockVscode.window.showErrorMessage = async (message: string): Promise<any> => {
                shownError = message;
            };
            Object.defineProperty(mockVscode.workspace, 'fs', {
                value: {
                    ...originalFs,
                    stat: async (uri: any) => {
                        assert.strictEqual(uri.toString(), destination.toString());
                        return {
                            type: mockVscode.FileType.File,
                            ctime: 1,
                            mtime: destinationMtime,
                            size: destinationBytes.byteLength,
                            permissions: undefined
                        };
                    },
                    readFile: async (uri: any) => {
                        assert.strictEqual(uri.toString(), destination.toString());
                        return destinationBytes.slice();
                    },
                    writeFile: async (uri: any) => {
                        temporaryUri = uri;
                        destinationBytes = new TextEncoder().encode('external-writer');
                        destinationMtime = 2;
                    },
                    rename: async () => { renamed = true; },
                    delete: async (uri: any) => { deleted.push(uri); }
                },
                writable: true,
                configurable: true
            });

            const result = await exportTableCommand(
                {} as any,
                undefined,
                { table: 'remote_conflict', uri: documentUri.toString() },
                ['value'],
                undefined,
                undefined,
                { format: 'csv' }
            );
            assert.deepStrictEqual(result, {
                success: false,
                message: 'Export destination changed during the export; retry'
            });
            assert.strictEqual(shownError, 'Export failed: Export destination changed during the export; retry');
            assert.strictEqual(renamed, false);
            assert.strictEqual(new TextDecoder().decode(destinationBytes), 'external-writer');
            assert.ok(temporaryUri);
            assert.deepStrictEqual(deleted, [temporaryUri]);
        } finally {
            mockVscode.window.showSaveDialog = originalShowSaveDialog;
            mockVscode.window.showErrorMessage = originalShowErrorMessage;
            Object.defineProperty(mockVscode.workspace, 'fs', {
                value: originalFs,
                writable: true,
                configurable: true
            });
            DocumentRegistry.delete('remote-conflict');
            (operations as WasmDatabaseEngine).shutdown();
        }
    });

    it('refuses output above the precise non-local memory cap before workspace.fs writes', async () => {
        const database = await createDatabaseEngine({
            content: null,
            maxSize: 0,
            readOnlyMode: false
        });
        const operations = database.operations!;
        // Base64 expands this source beyond the 16 MiB UTF-8 output cap.
        const blob = new Uint8Array(12 * 1024 * 1024 + 3);
        blob.fill(0x41);
        await operations.executeQuery('CREATE TABLE stage_e_remote_cap (payload BLOB)');
        await operations.executeQuery('INSERT INTO stage_e_remote_cap VALUES (?)', [blob]);
        const documentUri = mockVscode.Uri.parse('vscode-sqlite://stage-e-remote-cap.db');
        const destination = {
            ...mockVscode.Uri.file('/remote/export.json'),
            scheme: 'vscode-remote',
            toString: () => 'vscode-remote:///remote/export.json'
        };
        const originalShowSaveDialog = mockVscode.window.showSaveDialog;
        const originalShowErrorMessage = mockVscode.window.showErrorMessage;
        const originalWriteFile = mockVscode.workspace.fs.writeFile;
        const originalConsoleError = console.error;
        let writeCalled = false;
        let errorMessage = '';
        DocumentRegistry.set('stage-e-remote-cap', {
            uri: documentUri,
            databaseOperations: operations
        } as any);

        try {
            mockVscode.window.showSaveDialog = async (): Promise<any> => destination;
            mockVscode.workspace.fs.writeFile = async () => {
                writeCalled = true;
            };
            mockVscode.window.showErrorMessage = async (message: string): Promise<any> => {
                errorMessage = message;
            };
            console.error = () => {};

            await exportTableCommand(
                {} as any,
                undefined,
                { table: 'stage_e_remote_cap', uri: documentUri.toString() },
                ['payload'],
                undefined,
                undefined,
                { format: 'json' }
            );

            assert.strictEqual(writeCalled, false);
            assert.match(errorMessage, /16 MiB \(16,777,216 bytes\)/);
            assert.match(errorMessage, /workspace\.fs has no streaming write API/);
        } finally {
            mockVscode.window.showSaveDialog = originalShowSaveDialog;
            mockVscode.window.showErrorMessage = originalShowErrorMessage;
            mockVscode.workspace.fs.writeFile = originalWriteFile;
            console.error = originalConsoleError;
            DocumentRegistry.delete('stage-e-remote-cap');
            (operations as WasmDatabaseEngine).shutdown();
        }
    });
});

describe('exportToJson', () => {
    it('should export basic types correctly', () => {
        const columns = ['id', 'name', 'value', 'nullable'];
        const rows: CellValue[][] = [
            [1, 'test', 12.34, null],
            [2, 'another', 0, 'not null']
        ];

        const json = exportToJson(columns, rows);
        const parsed = JSON.parse(json);

        assert.deepStrictEqual(parsed, [
            { id: 1, name: 'test', value: 12.34, nullable: null },
            { id: 2, name: 'another', value: 0, nullable: 'not null' }
        ]);
    });

    it('should convert Uint8Array to base64', () => {
        const columns = ['id', 'data'];
        const buffer = new Uint8Array([1, 2, 3]);
        const rows: CellValue[][] = [
            [1, buffer]
        ];

        const json = exportToJson(columns, rows);
        const parsed = JSON.parse(json);

        assert.deepStrictEqual(parsed, [
            { id: 1, data: 'AQID' } // AQID is base64 for [1, 2, 3]
        ]);
    });

    it('preserves own enumerable prototype-spelled column names', () => {
        const json = exportToJson(
            ['__proto__', 'constructor', 'prototype'],
            [['proto-value', 'constructor-value', 'prototype-value']]
        );

        assert.strictEqual(
            json,
            '[\n  {\n    "__proto__": "proto-value",\n' +
            '    "constructor": "constructor-value",\n' +
            '    "prototype": "prototype-value"\n  }\n]'
        );
        const [row] = JSON.parse(json);
        assert.strictEqual(Object.prototype.propertyIsEnumerable.call(row, '__proto__'), true);
        assert.deepStrictEqual(Object.keys(row), ['__proto__', 'constructor', 'prototype']);
    });

    it('should handle empty rows', () => {
        const columns = ['id', 'name'];
        const rows: CellValue[][] = [];

        const json = exportToJson(columns, rows);
        const parsed = JSON.parse(json);

        assert.deepStrictEqual(parsed, []);
    });

    it('should handle empty columns (though unlikely in practice)', () => {
        const columns: string[] = [];
        const rows: CellValue[][] = [[], []];

        const json = exportToJson(columns, rows);
        const parsed = JSON.parse(json);

        assert.deepStrictEqual(parsed, [{}, {}]);
    });
});

describe('exportToCsv', () => {
    it('should export with header by default', () => {
        const columns = ['id', 'name'];
        const rows: CellValue[][] = [[1, 'Alice'], [2, 'Bob']];

        const csv = exportToCsv(columns, rows);
        assert.strictEqual(csv, 'id,name\n1,Alice\n2,Bob');
    });

    it('should omit header when includeHeader is false', () => {
        const columns = ['id', 'name'];
        const rows: CellValue[][] = [[1, 'Alice']];

        const csv = exportToCsv(columns, rows, false);
        assert.strictEqual(csv, '1,Alice');
    });

    it('should escape values containing commas, quotes, and newlines', () => {
        const columns = ['text'];
        const rows: CellValue[][] = [
            ['hello, world'],
            ['say "hi"'],
            ['line1\nline2']
        ];

        const csv = exportToCsv(columns, rows);
        const lines = csv.split('\n');
        assert.strictEqual(lines[0], 'text');
        assert.strictEqual(lines[1], '"hello, world"');
        assert.strictEqual(lines[2], '"say ""hi"""');
    });

    it('should handle null and Uint8Array values', () => {
        const columns = ['val', 'blob'];
        const rows: CellValue[][] = [[null, new Uint8Array([1, 2, 3])]];

        const csv = exportToCsv(columns, rows);
        assert.strictEqual(csv, 'val,blob\n,[BLOB]');
    });

    it('neutralizes every supported formula operator after Unicode ignorable prefixes', () => {
        const cases = [
            { value: '=1+1', encoded: '"\'=1+1"' },
            { value: '+1', encoded: '"\'+1"' },
            { value: '-1', encoded: '"\'-1"' },
            { value: '@SUM(A1:A2)', encoded: '"\'@SUM(A1:A2)"' },
            { value: '\uFF1D1', encoded: '"\'\uFF1D1"' },
            { value: '\uFF0B1', encoded: '"\'\uFF0B1"' },
            { value: '\uFF0D1', encoded: '"\'\uFF0D1"' },
            { value: '\uFF201', encoded: '"\'\uFF201"' },
            { value: ' =1', encoded: '"\' =1"' },
            { value: '\t=1', encoded: '"\'\t=1"' },
            { value: '\r=1', encoded: '"\'\r=1"' },
            { value: '\n=1', encoded: '"\'\n=1"' },
            { value: '\0=1', encoded: '"\'\0=1"' },
            { value: '\uFEFF=1', encoded: '"\'\uFEFF=1"' },
            { value: '\u200B=1', encoded: '"\'\u200B=1"' },
            { value: '\u2003=1', encoded: '"\'\u2003=1"' },
            {
                value: ' \t\r\n\0\uFEFF\u200B=1',
                encoded: '"\' \t\r\n\0\uFEFF\u200B=1"'
            }
        ];

        for (const testCase of cases) {
            const encoded = exportToCsv([], [[testCase.value]], false);
            assert.strictEqual(encoded, testCase.encoded, JSON.stringify(testCase.value));
            const parsed = parseCsvRecords(encoded);
            assert.deepStrictEqual(parsed, [["'" + testCase.value]]);
            assert.strictEqual(firstNonIgnorableCsvCodePoint(parsed[0][0]), "'");
        }
    });

    it('neutralizes headers and only JavaScript strings while retaining RFC quoting', () => {
        const allIgnorable = ' \t\0\uFEFF\u200B';
        const csv = exportToCsv(
            ['\uFEFF@SUM(A1:A2)', 'ordinary'],
            [
                [-42, -1.25],
                [-9223372036854775808n, '-text'],
                ['normal,"quoted"\r\nnext', allIgnorable]
            ]
        );

        assert.strictEqual(
            csv,
            '"\'\uFEFF@SUM(A1:A2)",ordinary\n' +
            '-42,-1.25\n' +
            '-9223372036854775808,"\'-text"\n' +
            '"normal,""quoted""\r\nnext",' + allIgnorable
        );
        assert.deepStrictEqual(parseCsvRecords(csv), [
            ["'\uFEFF@SUM(A1:A2)", 'ordinary'],
            ['-42', '-1.25'],
            ['-9223372036854775808', "'-text"],
            ['normal,"quoted"\r\nnext', allIgnorable]
        ]);
        assert.strictEqual(exportToCsv([], [['']], false), '""');
        assert.strictEqual(exportToCsv([], [['\r']], false), '"\r"');
        assert.strictEqual(exportToCsv([], [["'=1"]], false), "'=1");
    });

    it('combines formula neutralization with comma, quote, CR, and LF escaping', () => {
        const dangerous = '\uFEFF=SUM("A1,A2")\r\n+1';
        const csv = exportToCsv([], [[dangerous]], false);

        assert.strictEqual(csv, '"\'\uFEFF=SUM(""A1,A2"")\r\n+1"');
        assert.deepStrictEqual(parseCsvRecords(csv), [["'" + dangerous]]);
    });
});

describe('exportToSql', () => {
    it('should generate INSERT statements with escaped identifiers', () => {
        const columns = ['id', 'name'];
        const rows: CellValue[][] = [[1, 'Alice']];

        const sql = exportToSql('users', columns, rows);
        assert.ok(sql.includes('INSERT INTO'));
        assert.ok(sql.includes('"users"'));
        assert.ok(sql.includes('"id"'));
        assert.ok(sql.includes('"name"'));
    });

    it('should use placeholder table name when includeTableName is false', () => {
        const columns = ['id'];
        const rows: CellValue[][] = [[1]];

        const sql = exportToSql('users', columns, rows, false);
        assert.ok(sql.includes('table_name'));
        assert.ok(!sql.includes('"users"'));
    });

    it('should handle empty rows', () => {
        const columns = ['id'];
        const rows: CellValue[][] = [];

        const sql = exportToSql('t', columns, rows);
        assert.strictEqual(sql, '');
    });
});

describe('exportTableCommand compatibility and failures', () => {
    it('fails closed when an explicit database URI no longer identifies an open document', async () => {
        const otherUri = mockVscode.Uri.parse('vscode-sqlite://other-open.db');
        const originalShowErrorMessage = mockVscode.window.showErrorMessage;
        const originalShowSaveDialog = mockVscode.window.showSaveDialog;
        let errorMessage = '';
        let saveDialogCalls = 0;
        mockVscode.window.showErrorMessage = async (message: string): Promise<any> => {
            errorMessage = message;
        };
        mockVscode.window.showSaveDialog = async (): Promise<any> => {
            saveDialogCalls++;
            return undefined;
        };
        DocumentRegistry.set('other-open', {
            uri: otherUri,
            databaseOperations: {}
        } as any);

        try {
            const result = await exportTableCommand(
                {} as any,
                undefined,
                { table: 'items', uri: 'vscode-sqlite://closed.db' },
                ['value'],
                undefined,
                undefined,
                { format: 'csv' }
            );
            assert.deepStrictEqual(result, {
                success: false,
                message: 'The requested database is no longer open'
            });
            assert.strictEqual(errorMessage, 'The requested database is no longer open');
            assert.strictEqual(saveDialogCalls, 0);
        } finally {
            mockVscode.window.showErrorMessage = originalShowErrorMessage;
            mockVscode.window.showSaveDialog = originalShowSaveDialog;
            DocumentRegistry.delete('other-open');
        }
    });

    it('returns an explicit cancellation result when the destination dialog is dismissed', async () => {
        const documentUri = mockVscode.Uri.parse('vscode-sqlite://cancel-export.db');
        const originalShowSaveDialog = mockVscode.window.showSaveDialog;
        mockVscode.window.showSaveDialog = async (): Promise<any> => undefined;
        DocumentRegistry.set('cancel-export', {
            uri: documentUri,
            databaseOperations: {}
        } as any);

        try {
            const result = await exportTableCommand(
                {} as any,
                undefined,
                { table: 'items', uri: documentUri.toString() },
                ['value'],
                undefined,
                undefined,
                { format: 'csv' }
            );
            assert.deepStrictEqual(result, { success: false, cancelled: true });
        } finally {
            mockVscode.window.showSaveDialog = originalShowSaveDialog;
            DocumentRegistry.delete('cancel-export');
        }
    });

    it('proposes a single file name beside the database whatever the table is called', async () => {
        const documentUri = mockVscode.Uri.file('/workspace/folder/proposed-name.db');
        const originalShowSaveDialog = mockVscode.window.showSaveDialog;
        const proposed: string[] = [];
        mockVscode.window.showSaveDialog = async (options: any): Promise<any> => {
            proposed.push(options.defaultUri.path);
            return undefined;
        };
        DocumentRegistry.set('proposed-name', {
            uri: documentUri,
            databaseOperations: {}
        } as any);

        const cases: Array<[table: string, format: string, leaf: string]> = [
            ['items', 'csv', 'items.csv'],
            ['../../some/dir/name', 'csv', '.._.._some_dir_name.csv'],
            ['a\\b', 'json', 'a_b.json'],
            ['..', 'sql', '...sql'],
            ['.', 'csv', '..csv'],
            ['line\nbreak\u0000nul\u007f', 'csv', 'line_break_nul_.csv']
        ];
        try {
            for (const [table, format, leaf] of cases) {
                const result = await exportTableCommand(
                    {} as any,
                    undefined,
                    { table, uri: documentUri.toString() },
                    ['value'],
                    undefined,
                    undefined,
                    { format }
                );
                assert.deepStrictEqual(result, { success: false, cancelled: true });
                // The mock joinPath does not normalise, so the whole path is
                // compared: the only `..` is the one that names the folder.
                assert.strictEqual(proposed.pop(), `${documentUri.fsPath}/../${leaf}`, table);
            }
        } finally {
            mockVscode.window.showSaveDialog = originalShowSaveDialog;
            DocumentRegistry.delete('proposed-name');
        }
    });

    it('exports the minimum signed-int64 rowid in the first keyset batch', async () => {
        const database = await createDatabaseEngine({
            content: null,
            maxSize: 0,
            readOnlyMode: false
        });
        const operations = database.operations!;
        await operations.executeQuery('CREATE TABLE export_min_rowid (value TEXT)');
        await operations.executeQuery(
            'INSERT INTO export_min_rowid(rowid, value) VALUES (?, ?)',
            ['-9223372036854775808', 'minimum']
        );

        const scratch = await fsPromises.mkdtemp(path.join(process.cwd(), '.stage-e-export-test-'));
        const finalPath = path.join(scratch, 'export-min.csv');
        const uri = mockVscode.Uri.file(finalPath);
        const originalShowSaveDialog = mockVscode.window.showSaveDialog;
        mockVscode.window.showSaveDialog = async (): Promise<any> => uri;

        DocumentRegistry.set('export-min', {
            uri: mockVscode.Uri.parse('vscode-sqlite://export-min.db'),
            databaseOperations: operations
        } as any);

        try {
            await exportTableCommand(
                {} as any,
                undefined,
                { table: 'export_min_rowid', uri: 'vscode-sqlite://export-min.db' },
                ['value'],
                undefined,
                undefined,
                { format: 'csv' }
            );

            assert.strictEqual(await fsPromises.readFile(finalPath, 'utf8'), 'value\nminimum');
        } finally {
            mockVscode.window.showSaveDialog = originalShowSaveDialog;
            DocumentRegistry.delete('export-min');
            (operations as WasmDatabaseEngine).shutdown();
            await fsPromises.rm(scratch, { recursive: true, force: true });
        }
    });

    it('exports only selected WITHOUT ROWID identities', async () => {
        const database = await createDatabaseEngine({
            content: null,
            maxSize: 0,
            readOnlyMode: false
        });
        const operations = database.operations!;
        await operations.executeQuery(
            'CREATE TABLE export_pk (tenant TEXT, id INTEGER, value TEXT, PRIMARY KEY (tenant, id)) WITHOUT ROWID'
        );
        await operations.executeQuery(
            'INSERT INTO export_pk VALUES (?, ?, ?), (?, ?, ?)',
            ['one', '9007199254740993', 'selected', 'two', '9007199254740994', 'excluded']
        );
        const fetched = await operations.fetchTableData('export_pk', {
            columns: ['rowid', 'tenant', 'id', 'value'],
            orderBy: 'rowid'
        });
        const selectedId = fetched.rows.find(row => row[1] === 'one')![0] as string;

        const scratch = await fsPromises.mkdtemp(path.join(process.cwd(), '.stage-e-export-test-'));
        const finalPath = path.join(scratch, 'export-pk.csv');
        const uri = mockVscode.Uri.file(finalPath);
        const originalShowSaveDialog = mockVscode.window.showSaveDialog;
        mockVscode.window.showSaveDialog = async (): Promise<any> => uri;
        DocumentRegistry.set('export-pk', {
            uri: mockVscode.Uri.parse('vscode-sqlite://export-pk.db'),
            databaseOperations: operations
        } as any);

        try {
            await exportTableCommand(
                {} as any,
                undefined,
                { table: 'export_pk', uri: 'vscode-sqlite://export-pk.db' },
                ['tenant', 'id', 'value'],
                undefined,
                undefined,
                { format: 'csv', rowIds: [selectedId] }
            );

            const exported = await fsPromises.readFile(finalPath, 'utf8');
            assert.match(exported, /selected/);
            assert.doesNotMatch(exported, /excluded/);
        } finally {
            mockVscode.window.showSaveDialog = originalShowSaveDialog;
            DocumentRegistry.delete('export-pk');
            (operations as WasmDatabaseEngine).shutdown();
            await fsPromises.rm(scratch, { recursive: true, force: true });
        }
    });

    it('does not fall back to whole-memory workspace.fs after a local stream-open failure', async () => {
        const docUri = mockVscode.Uri.parse('vscode-sqlite://test.db');
        const uri = mockVscode.Uri.file(path.join(process.cwd(), 'stage-e-open-failure.csv'));
        const originalShowSaveDialog = mockVscode.window.showSaveDialog;
        const originalShowErrorMessage = mockVscode.window.showErrorMessage;
        const originalWriteFile = mockVscode.workspace.fs.writeFile;
        let fileWritten = false;
        mockVscode.workspace.fs.writeFile = async () => {
            fileWritten = true;
        };
        let errorMessage = '';
        mockVscode.window.showSaveDialog = async (): Promise<any> => uri;
        mockVscode.window.showErrorMessage = async (message: string): Promise<any> => {
            errorMessage = message;
        };
        const doc = {
            uri: docUri,
            databaseOperations: {}
        };
        DocumentRegistry.set('test', doc as any);

        const fs = require('fs');
        const originalCreateWriteStream = fs.createWriteStream;
        const originalConsoleError = console.error;
        try {
            fs.createWriteStream = () => {
                throw new Error('Simulated stream failure');
            };
            console.error = () => {};

            await exportTableCommand(
                {} as any,
                undefined,
                { table: 'test_table', uri: 'vscode-sqlite://test.db' },
                ['id', 'name'],
                undefined,
                undefined,
                { format: 'csv' }
            );

            assert.strictEqual(fileWritten, false, 'local failures must not trigger an accumulating fallback');
            assert.strictEqual(errorMessage, 'Export failed: Simulated stream failure');
        } finally {
            fs.createWriteStream = originalCreateWriteStream;
            console.error = originalConsoleError;
            mockVscode.window.showSaveDialog = originalShowSaveDialog;
            mockVscode.window.showErrorMessage = originalShowErrorMessage;
            mockVscode.workspace.fs.writeFile = originalWriteFile;
            DocumentRegistry.delete('test');
        }
    });

    it('should catch unsupported format error', async () => {
        const docUri = mockVscode.Uri.parse('vscode-sqlite://test.db');

        let errorMessageShown = '';
        const originalShowErrorMessage = mockVscode.window.showErrorMessage;
        (mockVscode.window as any).showErrorMessage = async (msg: string) => {
            errorMessageShown = msg;
        };

        const doc = {
            uri: docUri,
            databaseOperations: {}
        };
        DocumentRegistry.set('test', doc as any);

        try {
            await exportTableCommand(
                {} as any,
                undefined,
                { table: 'test_table', uri: 'vscode-sqlite://test.db' },
                ['id', 'name'],
                undefined,
                undefined,
                { format: 'invalid_format' }
            );

            assert.strictEqual(errorMessageShown, 'Unsupported export format: invalid_format');
        } finally {
            mockVscode.window.showErrorMessage = originalShowErrorMessage;
            DocumentRegistry.delete('test');
        }
    });

    it('should catch and show error when export fails', async () => {
        const docUri = mockVscode.Uri.parse('vscode-sqlite://test.db');
        const scratch = await fsPromises.mkdtemp(path.join(process.cwd(), '.stage-e-export-test-'));
        const finalPath = path.join(scratch, 'export.csv');
        const uri = mockVscode.Uri.file(finalPath);

        let errorMessageShown = '';
        const originalShowErrorMessage = mockVscode.window.showErrorMessage;
        (mockVscode.window as any).showErrorMessage = async (msg: string) => {
            errorMessageShown = msg;
        };

        const originalShowSaveDialog = mockVscode.window.showSaveDialog;
        mockVscode.window.showSaveDialog = async (): Promise<any> => uri;

        let fileWritten = false;
        const originalWriteFile = mockVscode.workspace.fs.writeFile;
        mockVscode.workspace.fs.writeFile = async () => {
            fileWritten = true;
        };

        const originalConsoleError = console.error;
        let consoleErrorCalled = false;
        console.error = () => { consoleErrorCalled = true; };

        const dbOperations = {
            executeQuery: async (sql: string) => {
                throw new Error('Simulated query failure for testing');
            }
        };

        const doc = {
            uri: docUri,
            databaseOperations: dbOperations
        };
        DocumentRegistry.set('test', doc as any);

        try {
            const result = await exportTableCommand(
                {} as any,
                undefined,
                { table: 'test_table', uri: 'vscode-sqlite://test.db' },
                ['id', 'name'],
                undefined,
                undefined,
                { format: 'csv' }
            );

            assert.strictEqual(fileWritten, false, 'Should not have written file');
            assert.strictEqual(errorMessageShown, 'Export failed: Simulated query failure for testing');
            assert.strictEqual(consoleErrorCalled, true, 'console.error should have been called');
            assert.deepStrictEqual(result, {
                success: false,
                message: 'Simulated query failure for testing'
            });
            await assert.rejects(fsPromises.stat(finalPath), (error: any) => error?.code === 'ENOENT');
            assert.deepStrictEqual(await fsPromises.readdir(scratch), []);
        } finally {
            mockVscode.window.showErrorMessage = originalShowErrorMessage;
            mockVscode.window.showSaveDialog = originalShowSaveDialog;
            mockVscode.workspace.fs.writeFile = originalWriteFile;
            console.error = originalConsoleError;
            DocumentRegistry.delete('test');
            await fsPromises.rm(scratch, { recursive: true, force: true });
        }
    });
});

describe('getFormatHelper', () => {
    it('should return correct helper for csv format', () => {
        const helper = getFormatHelper('csv', 'test_table', true, true);
        assert.strictEqual(helper.extension, 'csv');

        let called = false;
        helper.streamStart({ write: () => called = true });
        assert.strictEqual(called, false, 'streamStart should be a no-op');

        called = false;
        helper.streamEnd({ write: () => called = true });
        assert.strictEqual(called, false, 'streamEnd should be a no-op');

        let written = '';
        helper.streamWriteBatch({ write: (data: string) => written += data }, ['col1'], [[1]], true);
        assert.ok(written.includes('col1'), 'First batch should include header');
        assert.ok(written.includes('1'), 'First batch should include data');

        written = '';
        helper.streamWriteBatch({ write: (data: string) => written += data }, ['col1'], [[2]], false);
        assert.strictEqual(written.startsWith('\n'), true, 'Subsequent batches should start with newline');
        assert.ok(!written.includes('col1'), 'Subsequent batches should not include header');

        const memExport = helper.exportMemory(['col1'], [[1]]);
        assert.ok(memExport.includes('col1'));
        assert.ok(memExport.includes('1'));
    });

    it('should return correct helper for excel format', () => {
        const helper = getFormatHelper('excel', 'test_table', true, true);
        assert.strictEqual(helper.extension, 'csv');

        let written = '';
        helper.streamStart({ write: (data: string) => written = data });
        assert.strictEqual(written, '\uFEFF', 'streamStart should write BOM');

        let called = false;
        helper.streamEnd({ write: () => called = true });
        assert.strictEqual(called, false, 'streamEnd should be a no-op');

        const memExport = helper.exportMemory(['col1'], [[1]]);
        assert.ok(memExport.startsWith('\uFEFF'), 'exportMemory should start with BOM');
        assert.ok(memExport.includes('col1'));
        assert.ok(memExport.includes('1'));
    });

    it('should return correct helper for json format', () => {
        const helper = getFormatHelper('json', 'test_table', true, true);
        assert.strictEqual(helper.extension, 'json');

        let written = '';
        helper.streamStart({ write: (data: string) => written = data });
        assert.strictEqual(written, '[', 'streamStart should write array start');

        written = '';
        helper.streamEnd({ write: (data: string) => written = data });
        assert.strictEqual(written, ']', 'streamEnd should write array end');

        written = '';
        helper.streamWriteBatch({ write: (data: string) => written += data }, ['col1'], [[1]], true);
        assert.ok(written.includes('"col1": 1'), 'First batch should write formatted object');
        assert.ok(!written.startsWith('['), 'First batch should not start with [');
        assert.ok(!written.endsWith(']'), 'First batch should not end with ]');

        written = '';
        helper.streamWriteBatch({ write: (data: string) => written += data }, ['col1'], [[2]], false);
        assert.strictEqual(written.startsWith(','), true, 'Subsequent batches should prepend comma');
        assert.ok(written.includes('"col1": 2'), 'Subsequent batches should write formatted object');

        const memExport = helper.exportMemory(['col1'], [[1]]);
        assert.strictEqual(memExport, '[\n  {\n    "col1": 1\n  }\n]', 'exportMemory should write full JSON array');
    });

    it('should return correct helper for sql format', () => {
        const helper = getFormatHelper('sql', 'test_table', true, true);
        assert.strictEqual(helper.extension, 'sql');

        let called = false;
        helper.streamStart({ write: () => called = true });
        assert.strictEqual(called, false, 'streamStart should be a no-op');

        called = false;
        helper.streamEnd({ write: () => called = true });
        assert.strictEqual(called, false, 'streamEnd should be a no-op');

        let written = '';
        helper.streamWriteBatch({ write: (data: string) => written += data }, ['col1'], [[1]], true);
        assert.ok(written.includes('INSERT INTO "test_table"'), 'First batch should contain INSERT statement');

        written = '';
        helper.streamWriteBatch({ write: (data: string) => written += data }, ['col1'], [[2]], false);
        assert.strictEqual(written.startsWith('\n'), true, 'Subsequent batches should start with newline');
        assert.ok(written.includes('INSERT INTO "test_table"'), 'Subsequent batches should contain INSERT statement');

        const memExport = helper.exportMemory(['col1'], [[1]]);
        assert.ok(memExport.includes('INSERT INTO "test_table"'), 'exportMemory should contain INSERT statement');
    });

    it('should throw error for unknown format', () => {
        assert.throws(() => {
            getFormatHelper('unknown_format', 'test_table', true, true);
        }, /Unsupported export format: unknown_format/);
    });

    it('should throw error for undefined format', () => {
        assert.throws(() => {
            getFormatHelper('', 'test_table', true, true);
        }, /Unsupported export format: undefined/);
    });
});
