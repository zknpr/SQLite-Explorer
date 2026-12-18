import './vscode_mock_setup'; // Must be first

import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import * as vscode from 'vscode';

import { createDatabaseEngine, WasmDatabaseEngine } from '../../src/core/sqlite-db';
import { createNativeDatabaseConnection, isNativeAvailable } from '../../src/nativeWorker';
import { streamTableExport } from '../../src/tableExportStreaming';
import type { DatabaseOperations, ExportOptions } from '../../src/core/types';

// A SQL export replayed into a fresh table with the same schema must give back
// every cell's storage class and bytes: integral and infinite REALs, int64
// extremes, and TEXT that is not plain in the database's encoding.
const LITERALS = [
    '0', '-1', '2147483648', '9007199254740993', '-9223372036854775808', '9223372036854775807',
    '0.5', '1.0/3', '1e300', '-1e-300', '0.1+0.2', '5.0', '100.0', '1e16', '-0.0', '1e308*10', '-1e308*10',
    "''", "'a'", "'ünï'", "'😀'", "'it''s'", "'a' || char(0) || 'b'", "char(55296) || 'x'",
    "CAST(X'FF61' AS TEXT)", "CAST(X'EFBBBF61' AS TEXT)", "'a' || char(13) || char(10) || 'b'",
    "X''", "X'00FF'", 'zeroblob(3)', 'NULL',
    // Past SQLite's expression depth limit of 1000 as one || chain: 600 NULs
    // alone, 600 between letters, and NULs beside U+E000 and the letters a, b.
    "replace(hex(zeroblob(600)), '00', char(0))", "replace(hex(zeroblob(600)), '00', 'a' || char(0))",
    "replace(hex(zeroblob(300)), '00', char(57344) || char(0) || char(57344) || 'b' || char(57344) || 'a' || char(57344))"
];
const COLUMNS = ['n', 'i', 'r', 's', 'b'];
const TABLE_SQL = 'CREATE TABLE t (id INTEGER PRIMARY KEY, n, i INTEGER, r REAL, s TEXT, b BLOB)';

async function cells(ops: DatabaseOperations) {
    const projection = ['id', ...COLUMNS].map(column => (
        `typeof(${column}) AS t_${column}, CASE typeof(${column}) WHEN 'real' THEN printf('%!.17g', ${column}) ` +
        `ELSE hex(CAST(${column} AS BLOB)) END AS v_${column}, ${column} AS raw_${column}`
    )).join(', ');
    // printf writes -0.0 as 0.0; the value as read keeps its sign.
    return (await ops.executeQuery(`SELECT ${projection} FROM t ORDER BY id`))[0].rows
        .map(row => row.map((value, index) => index % 3 === 2 ? Object.is(value, -0) : value));
}

async function assertRoundTrip(ops: DatabaseOperations, encoding: 'UTF-8' | 'UTF-16le') {
    await ops.executeQuery(`PRAGMA encoding = '${encoding}'`);
    await ops.executeQuery(TABLE_SQL);
    for (const [index, literal] of LITERALS.entries()) {
        await ops.executeQuery(`INSERT INTO t VALUES (${index + 1}, ${COLUMNS.map(() => literal).join(', ')})`);
    }
    const chunks: Buffer[] = [];
    const sink = {
        write: async (chunk: string) => { chunks.push(Buffer.from(chunk, 'utf8')); },
        writeBytes: async (bytes: Uint8Array) => { chunks.push(Buffer.from(bytes)); }
    };
    await streamTableExport(ops, 't', ['id', ...COLUMNS], { format: 'sql', includeTableName: true, header: true } as ExportOptions, sink);
    const fresh = (await createDatabaseEngine({ content: null, maxSize: 0, readOnlyMode: false })).operations as WasmDatabaseEngine;
    try {
        await fresh.executeQuery(`PRAGMA encoding = '${encoding}'`);
        await fresh.executeQuery(TABLE_SQL);
        await fresh.executeQuery(Buffer.concat(chunks).toString('utf8'));
        assert.deepEqual(await cells(fresh), await cells(ops), encoding);
    } finally {
        fresh.shutdown();
    }
}

// SQLite refuses an INSERT that names a generated column, so a SQL export
// leaves VIRTUAL and STORED columns out, as sqlite3's .dump does. CSV and JSON
// still carry every selected column.
const GENERATED_TABLE_SQL = 'CREATE TABLE g (a INTEGER, d INTEGER GENERATED ALWAYS AS (a * 2) VIRTUAL, ' +
    "s TEXT GENERATED ALWAYS AS ('s' || a) STORED, b TEXT)";

async function exportText(ops: DatabaseOperations, table: string, columns: string[], options: Partial<ExportOptions>) {
    const chunks: string[] = [];
    await streamTableExport(ops, table, columns, options as ExportOptions, { write: async (chunk: string) => { chunks.push(chunk); } });
    return chunks.join('');
}

async function assertGeneratedColumnsLeftOut(ops: DatabaseOperations, backend: 'wasm' | 'native') {
    await ops.executeQuery(GENERATED_TABLE_SQL);
    await ops.executeQuery("INSERT INTO g (a, b) VALUES (1, 'x'), (2, NULL)");
    const contents = async (db: DatabaseOperations) => (await db.executeQuery('SELECT a, d, s, b FROM g ORDER BY rowid'))[0].rows;
    const source = [[1, 2, 's1', 'x'], [2, 4, 's2', null]];
    assert.deepEqual(await contents(ops), source);
    // 'D' checks SQLite's case-insensitive names. [] is the SELECT * fallback.
    const selections: Array<[string[], unknown[][]]> = [
        [[], source],
        [['a', 'd', 's', 'b'], source],
        [['a', 'D'], [[1, 2, 's1', null], [2, 4, 's2', null]]]
    ];
    for (const [columns, expected] of selections) {
        const sql = await exportText(ops, 'g', columns, { format: 'sql', includeTableName: true });
        const fresh = (await createDatabaseEngine({ content: null, maxSize: 0, readOnlyMode: false })).operations as WasmDatabaseEngine;
        try {
            await fresh.executeQuery(GENERATED_TABLE_SQL);
            await fresh.executeQuery(sql);
            assert.deepEqual(await contents(fresh), expected, JSON.stringify(columns));
        } finally {
            fresh.shutdown();
        }
    }
    const all = ['a', 'd', 's', 'b'];
    assert.equal(await exportText(ops, 'g', all, { format: 'csv', header: true }), 'a,d,s,b\n1,2,s1,x\n2,4,s2,');
    assert.deepEqual(JSON.parse(await exportText(ops, 'g', all, { format: 'json' })), [
        { a: 1, d: 2, s: 's1', b: 'x' }, { a: 2, d: 4, s: 's2', b: null }
    ]);
    await assert.rejects(exportText(ops, 'g', ['d', 's'], { format: 'sql' }), /generated/);
}

async function withEngine(backend: 'wasm' | 'native', context: { skip(message: string): void }, run: (ops: DatabaseOperations) => Promise<void>) {
    if (backend === 'wasm') {
        const engine = (await createDatabaseEngine({ content: null, maxSize: 0, readOnlyMode: false })).operations as WasmDatabaseEngine;
        try {
            await run(engine);
        } finally {
            engine.shutdown();
        }
        return;
    }
    if (!await isNativeAvailable(process.cwd())) {
        if (process.env.FUZZ_EXPECT_TARGET) throw new Error(`Missing native runtime for ${process.env.FUZZ_EXPECT_TARGET}`);
        return context.skip('Bundled native runtime unavailable');
    }
    fs.mkdirSync('.tmp', { recursive: true });
    const directory = fs.mkdtempSync(path.resolve('.tmp/sql-export-roundtrip-'));
    const file = path.join(directory, 'export.db');
    fs.closeSync(fs.openSync(file, 'w'));
    const native = await createNativeDatabaseConnection(vscode.Uri.file(process.cwd()));
    try {
        const { databaseOps } = await native.establishConnection(vscode.Uri.file(file), 'sql-export-roundtrip', false);
        await run(databaseOps);
    } finally {
        native.workerMethods[Symbol.dispose]();
        fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
}

describe('SQL exports replay to the same cells', () => {
    for (const encoding of ['UTF-8', 'UTF-16le'] as const) {
        it(`from WebAssembly in ${encoding}`, context => withEngine('wasm', context, ops => assertRoundTrip(ops, encoding)));
        it(`from the native engine in ${encoding}`, context => withEngine('native', context, ops => assertRoundTrip(ops, encoding)));
    }
});

describe('SQL exports leave generated columns out', () => {
    it('from WebAssembly', context => withEngine('wasm', context, ops => assertGeneratedColumnsLeftOut(ops, 'wasm')));
    it('from the native engine', context => withEngine('native', context, ops => assertGeneratedColumnsLeftOut(ops, 'native')));
});

// SQLite writes a REAL -0.0 as 0.0. An untyped column and a view hold -0.0 on
// any SQLite version. A REAL column keeps one only when another program wrote
// it (SQLite 3.55 does), so this one is declared REAL after its INSERT.
const ZERO_SCHEMA = [
    'CREATE TABLE z (id INTEGER PRIMARY KEY, n, r)',
    'INSERT INTO z VALUES (1, -0.0, -0.0), (2, 0.0, 0.0), (3, -1.5, 2.5)',
    'PRAGMA writable_schema = ON',
    "UPDATE sqlite_schema SET sql = 'CREATE TABLE z (id INTEGER PRIMARY KEY, n, r REAL)' WHERE name = 'z'",
    'PRAGMA writable_schema = RESET',
    'CREATE TABLE zw (k TEXT PRIMARY KEY, n) WITHOUT ROWID',
    "INSERT INTO zw VALUES ('a', -0.0), ('b', 0.0)",
    'CREATE VIEW zv AS SELECT id, n, n * 2.0 AS twice, -0.0 AS c FROM z'
];
const ZERO_READS: Record<string, string> = {
    z: 'SELECT id, typeof(n), n, typeof(r), r FROM z ORDER BY id',
    zw: 'SELECT k, typeof(n), n FROM zw ORDER BY k',
    zv: 'SELECT id, typeof(n), n, typeof(twice), twice, typeof(c), c FROM zv ORDER BY id'
};

async function assertZeroSignKept(ops: DatabaseOperations) {
    for (const sql of ZERO_SCHEMA) await ops.executeQuery(sql);
    assert.deepEqual((await ops.executeQuery("SELECT type FROM pragma_table_info('z') WHERE name = 'r'"))[0].rows, [['REAL']]);
    // assert/strict compares numbers with Object.is, so 0 and -0 differ.
    const source: Record<string, unknown[][]> = {};
    for (const [name, sql] of Object.entries(ZERO_READS)) source[name] = (await ops.executeQuery(sql))[0].rows;
    assert.deepEqual(source.z, [[1, 'real', -0, 'real', -0], [2, 'real', 0, 'real', 0], [3, 'real', -1.5, 'real', 2.5]]);

    const sql = {
        z: await exportText(ops, 'z', ['id', 'n', 'r'], { format: 'sql', includeTableName: true }),
        zw: await exportText(ops, 'zw', ['k', 'n'], { format: 'sql', includeTableName: true }),
        zv: await exportText(ops, 'zv', ['id', 'n', 'twice', 'c'], { format: 'sql', includeTableName: true })
    };
    assert.equal(sql.z,
        'INSERT INTO "z" ("id", "n", "r") VALUES (1, -0.0, -0.0);\n' +
        'INSERT INTO "z" ("id", "n", "r") VALUES (2, 0.0, 0.0);\n' +
        'INSERT INTO "z" ("id", "n", "r") VALUES (3, -1.5, 2.5);');
    assert.equal(sql.zw,
        `INSERT INTO "zw" ("k", "n") VALUES ('a', -0.0);\n` +
        `INSERT INTO "zw" ("k", "n") VALUES ('b', 0.0);`);
    assert.equal(sql.zv,
        'INSERT INTO "zv" ("id", "n", "twice", "c") VALUES (1, -0.0, -0.0, -0.0);\n' +
        'INSERT INTO "zv" ("id", "n", "twice", "c") VALUES (2, 0.0, 0.0, -0.0);\n' +
        'INSERT INTO "zv" ("id", "n", "twice", "c") VALUES (3, -1.5, -3.0, -0.0);');

    const fresh = (await createDatabaseEngine({ content: null, maxSize: 0, readOnlyMode: false })).operations as WasmDatabaseEngine;
    try {
        await fresh.executeQuery('CREATE TABLE z (id INTEGER PRIMARY KEY, n, r REAL)');
        await fresh.executeQuery('CREATE TABLE zw (k TEXT PRIMARY KEY, n) WITHOUT ROWID');
        await fresh.executeQuery('CREATE TABLE zv (id, n, twice, c)');
        for (const text of Object.values(sql)) await fresh.executeQuery(text);
        const replayed: Record<string, unknown[][]> = {};
        for (const [name, read] of Object.entries(ZERO_READS)) replayed[name] = (await fresh.executeQuery(read))[0].rows;
        assert.deepEqual(replayed.zw, source.zw);
        assert.deepEqual(replayed.zv, source.zv);
        // A REAL column stores what an INSERT of -0.0 gives it: 0.0 up to
        // SQLite 3.54, -0.0 from 3.55.
        await fresh.executeQuery('INSERT INTO z (id, r) VALUES (4, -0.0)');
        const [direct] = (await fresh.executeQuery('SELECT typeof(r), r FROM z WHERE id = 4'))[0].rows;
        assert.deepEqual(replayed.z, [[1, 'real', -0, ...direct], ...source.z.slice(1)]);
    } finally {
        fresh.shutdown();
    }

    // CSV and JSON write both zeros as 0, as JavaScript writes -0.
    assert.equal(await exportText(ops, 'zv', ['id', 'n', 'twice', 'c'], { format: 'csv', header: true }),
        'id,n,twice,c\n1,0,0,0\n2,0,0,0\n3,-1.5,-3,0');
    assert.equal(await exportText(ops, 'zv', ['id', 'n', 'twice', 'c'], { format: 'json' }), JSON.stringify([
        { id: 1, n: 0, twice: 0, c: 0 }, { id: 2, n: 0, twice: 0, c: 0 }, { id: 3, n: -1.5, twice: -3, c: 0 }
    ], null, 2));
}

// Every other REAL, a positive zero among them, keeps the literal it had.
const REAL_LITERALS: Array<[string, string]> = [
    ['0.0', '0.0'], ['1.5', '1.5'], ['-2.5', '-2.5'], ['5.0', '5.0'], ['-100.0', '-100.0'],
    ['1e16', '10000000000000000.0'], ['1e300', '1e+300'], ['-1e-300', '-1e-300'],
    ['0.1+0.2', '0.30000000000000004'], ['1.0/3', '0.3333333333333333'], ['4.9e-324', '5e-324'],
    ['-4.9e-324', '-5e-324'], ['1e308*10', '1e999'], ['-1e308*10', '-1e999'],
    ['9007199254740993.0', '9007199254740992.0'], ['123456789.125', '123456789.125']
];

async function assertRealLiteralsUnchanged(ops: DatabaseOperations) {
    await ops.executeQuery('CREATE TABLE c (id INTEGER PRIMARY KEY, v)');
    for (const [index, [literal]] of REAL_LITERALS.entries()) {
        await ops.executeQuery(`INSERT INTO c VALUES (${index + 1}, ${literal})`);
    }
    assert.equal(
        await exportText(ops, 'c', ['id', 'v'], { format: 'sql', includeTableName: true }),
        REAL_LITERALS.map(([, text], index) => `INSERT INTO "c" ("id", "v") VALUES (${index + 1}, ${text});`).join('\n')
    );
}

describe('SQL exports write the sign of a REAL zero', () => {
    it('from WebAssembly', context => withEngine('wasm', context, assertZeroSignKept));
    it('from the native engine', context => withEngine('native', context, assertZeroSignKept));
    it('and other REALs as before from WebAssembly', context => withEngine('wasm', context, assertRealLiteralsUnchanged));
    it('and other REALs as before from the native engine', context => withEngine('native', context, assertRealLiteralsUnchanged));
});

// An empty column list exports the columns SELECT * names. The native engine
// takes a result's column names from its first row, so SELECT * ... LIMIT 0
// alone names none there.
const ALL_COLUMNS_SCHEMA = [
    'CREATE TABLE r (id INTEGER PRIMARY KEY, a TEXT, g TEXT GENERATED ALWAYS AS (upper(a)))',
    "INSERT INTO r (id, a) VALUES (1, 'x'), (2, NULL)",
    'CREATE TABLE p (k TEXT PRIMARY KEY, v) WITHOUT ROWID',
    "INSERT INTO p VALUES ('a', 1)",
    'CREATE TABLE e (id INTEGER PRIMARY KEY, a TEXT)',
    'CREATE VIEW vw AS SELECT id, a FROM r',
    // SELECT * leaves out FTS5's hidden table-name and rank columns, and
    // names a view's repeated column a:1.
    'CREATE VIRTUAL TABLE f USING fts5(title, body)',
    "INSERT INTO f VALUES ('t', 'b')",
    'CREATE VIEW twice AS SELECT a, a FROM r'
];

async function exportsWithoutColumnList(ops: DatabaseOperations): Promise<Record<string, string>> {
    for (const sql of ALL_COLUMNS_SCHEMA) await ops.executeQuery(sql);
    const outputs: Record<string, string> = {};
    for (const source of ['r', 'p', 'e', 'vw', 'f', 'twice']) {
        for (const format of ['csv', 'json', 'sql']) {
            outputs[`${source} ${format}`] = await exportText(ops, source, [], { format, header: true, includeTableName: true });
        }
    }
    return outputs;
}

describe('Exports without a column list', () => {
    it('write every column alike from both engines', async context => {
        let wasm: Record<string, string> | undefined;
        let native: Record<string, string> | undefined;
        await withEngine('wasm', context, async ops => { wasm = await exportsWithoutColumnList(ops); });
        await withEngine('native', context, async ops => { native = await exportsWithoutColumnList(ops); });
        assert.equal(wasm?.['r csv'], 'id,a,g\n1,x,X\n2,,');
        assert.equal(wasm?.['e csv'], 'id,a');
        assert.equal(wasm?.['f csv'], 'title,body\nt,b');
        assert.equal(wasm?.['twice csv'], 'a,a:1\nx,x\n,');
        assert.equal(wasm?.['vw sql'], 'INSERT INTO "vw" ("id", "a") VALUES (1, \'x\');\nINSERT INTO "vw" ("id", "a") VALUES (2, NULL);');
        if (native) assert.deepEqual(native, wasm);
    });
});
