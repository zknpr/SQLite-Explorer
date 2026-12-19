import './vscode_mock_setup'; // Must be first

import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import * as vscode from 'vscode';

import { createDatabaseEngine, WasmDatabaseEngine } from '../../src/core/sqlite-db';
import { createNativeDatabaseConnection, isNativeAvailable } from '../../src/nativeWorker';
import { HostBridge } from '../../src/hostBridge';
import { ModificationTracker } from '../../src/core/undo-history';
import { assertColumnDropTableTextExact, assertTableSchemaStateCurrent, mapColumnDropTableState, restoredColumnTypeSql, storedTextBytes } from '../../src/core/column-drop';
import { escapeIdentifier } from '../../src/core/sql-utils';
import type { DatabaseOperations, LabeledModification, ModificationEntry } from '../../src/core/types';

// Values whose JS form binds as another class, or decodes to other bytes:
// integral and negative-zero REALs, integers past int32 and 2^53, TEXT that
// is not plain UTF-8. Undoing a column drop must restore each exactly.
const LITERALS = [
    '5.0', '-0.0', '1.5', '7', '3000000000', '1730000000000', '9007199254740993', '-9223372036854775808',
    "CAST(X'FF61' AS TEXT)", "CAST(X'EFBBBF61' AS TEXT)", 'char(55296)', "'a' || char(0) || 'b'", "'12'",
    "X'00FF'", "''", "X''", 'NULL'
];

async function seed(ops: DatabaseOperations) {
    await ops.executeQuery('CREATE TABLE t (id INTEGER PRIMARY KEY, keep, n, b BLOB, r REAL)');
    for (const [index, literal] of LITERALS.entries()) {
        await ops.executeQuery(`INSERT INTO t VALUES (${index + 1}, 'k', ${literal}, ${literal}, ${literal})`);
    }
}

/** Storage class and stored bytes of every cell; -0.0 shows as its sign. */
async function contents(ops: DatabaseOperations): Promise<unknown[][]> {
    const cell = (column: string) => (
        `typeof(${column}) AS t_${column}, ` +
        `CASE typeof(${column}) WHEN 'real' THEN printf('%!.17g', ${column}) || CASE WHEN ${column} = 0 AND 1 / ${column} IS NULL ` +
        `AND CAST(${column} AS TEXT) LIKE '-%' THEN '-' ELSE '' END ELSE hex(CAST(${column} AS BLOB)) END AS v_${column}`
    );
    return (await ops.executeQuery(`SELECT id AS id, ${['keep', 'n', 'b', 'r'].map(cell).join(', ')} FROM t ORDER BY id`))[0].rows;
}

function bridgeFor(ops: DatabaseOperations, undoMemoryLimitBytes = 64 * 1024 * 1024) {
    const recorded: ModificationEntry[] = [];
    const document = {
        uri: vscode.Uri.file('/fixture/fixture.db'), isConnected: true, fileParts: { filename: 'fixture.db' },
        isReadOnlyMode: false, connectionGeneration: 1, databaseOperations: ops, undoMemoryLimitBytes,
        recordExternalModification: (modification: ModificationEntry) => { recorded.push(modification); }
    };
    return { bridge: new HostBridge({ webviews: new Map(), context: {}, isReadOnly: false } as never, document as never), recorded };
}

async function dropAndUndo(ops: DatabaseOperations) {
    await seed(ops);
    const before = await contents(ops);
    const { bridge, recorded } = bridgeFor(ops);
    await bridge.deleteColumns('t', ['n', 'b', 'r']);
    assert.equal(recorded.length, 1);
    await ops.undoModification(recorded[0]);
    assert.deepEqual(await contents(ops), before);
    await ops.redoModification(recorded[0]);
    await ops.undoModification(recorded[0]);
    assert.deepEqual(await contents(ops), before);
    return { before, modification: recorded[0] };
}

async function withNative(image: Uint8Array | undefined, work: (ops: DatabaseOperations) => Promise<void>) {
    fs.mkdirSync('.tmp', { recursive: true });
    const directory = fs.mkdtempSync(path.resolve('.tmp/column-drop-exact-'));
    const file = path.join(directory, 'fixture.db');
    if (image) fs.writeFileSync(file, image);
    else fs.closeSync(fs.openSync(file, 'w'));
    const native = await createNativeDatabaseConnection(vscode.Uri.file(process.cwd()));
    try {
        const { databaseOps } = await native.establishConnection(vscode.Uri.file(file), 'column-drop-exact', false);
        await work(databaseOps);
    } finally {
        native.workerMethods[Symbol.dispose]();
        fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
}

async function nativeOrSkip(context: { skip: (message: string) => void }): Promise<boolean> {
    if (await isNativeAvailable(process.cwd())) return true;
    if (process.env.FUZZ_EXPECT_TARGET) throw new Error(`Missing native runtime for ${process.env.FUZZ_EXPECT_TARGET}`);
    context.skip('Bundled native runtime unavailable');
    return false;
}

describe('column drop undo restores each cell exactly', () => {
    it('on WebAssembly', async () => {
        const engine = (await createDatabaseEngine({ content: null, maxSize: 0, readOnlyMode: false })).operations as WasmDatabaseEngine;
        try {
            await dropAndUndo(engine);
        } finally {
            engine.shutdown();
        }
    });

    it('on the native engine', async (context) => {
        if (!await nativeOrSkip(context)) return;
        await withNative(undefined, async ops => { await dropAndUndo(ops); });
    });

    // A column-drop entry is bound to its connection's data_version, so it
    // replays on the engine that recorded it; the hot-exit round trip must
    // keep the storage classes.
    it('after a hot-exit round trip of its history', async () => {
        const engine = (await createDatabaseEngine({ content: null, maxSize: 0, readOnlyMode: false })).operations as WasmDatabaseEngine;
        try {
            await seed(engine);
            const before = await contents(engine);
            const { bridge, recorded } = bridgeFor(engine);
            await bridge.deleteColumns('t', ['n', 'b', 'r']);
            const tracker = new ModificationTracker<LabeledModification>();
            tracker.record({ ...recorded[0], label: 'Delete Columns' } as LabeledModification);
            const restored = ModificationTracker.deserialize<LabeledModification>(tracker.serialize()).getUncommittedEntries()[0];
            assert.deepEqual(
                restored.deletedColumns?.map(column => column.storageClasses),
                recorded[0].deletedColumns?.map(column => column.storageClasses)
            );
            await engine.undoModification(restored);
            assert.deepEqual(await contents(engine), before);
        } finally {
            engine.shutdown();
        }
    });

    it('keeps restoring history recorded without storage classes as before', async () => {
        const engine = (await createDatabaseEngine({ content: null, maxSize: 0, readOnlyMode: false })).operations as WasmDatabaseEngine;
        try {
            await engine.executeQuery("CREATE TABLE t (id INTEGER PRIMARY KEY, keep, n); INSERT INTO t VALUES (1, 'k', 7), (2, 'k', 'text'), (3, 'k', NULL)");
            const { bridge, recorded } = bridgeFor(engine);
            await bridge.deleteColumns('t', ['n']);
            const legacy = {
                ...recorded[0],
                deletedColumns: recorded[0].deletedColumns!.map(({ storageClasses: _omitted, ...column }) => ({
                    ...column, data: column.data.map(cell => ({ ...cell, value: cell.value instanceof Uint8Array ? new TextDecoder().decode(cell.value) : cell.value }))
                }))
            };
            await engine.undoModification(legacy);
            assert.deepEqual(
                (await engine.executeQuery('SELECT id, typeof(n) AS t, n FROM t ORDER BY id'))[0].rows,
                [[1, 'integer', 7], [2, 'text', 'text'], [3, 'null', null]]
            );
        } finally {
            engine.shutdown();
        }
    });
});

/**
 * WITHOUT ROWID keys an engine's executeQuery cannot return exactly: int64
 * past 2^53 and TEXT with a byte order mark restore into their own rows, and
 * TEXT that no string reproduces refuses the drop before changing anything.
 */
async function assertPrimaryKeyIdentities(ops: DatabaseOperations) {
    await ops.executeQuery('CREATE TABLE ki (k INTEGER PRIMARY KEY, v) WITHOUT ROWID');
    await ops.executeQuery('INSERT INTO ki VALUES (9007199254740993, 1), (9007199254740992, 2), (-9223372036854775808, 3)');
    await ops.executeQuery('CREATE TABLE kt (k TEXT PRIMARY KEY, v) WITHOUT ROWID');
    await ops.executeQuery("INSERT INTO kt VALUES (CAST(X'EFBBBF61' AS TEXT), 1), ('a', 2), ('ünï', 3)");
    await ops.executeQuery('CREATE TABLE kx (k TEXT PRIMARY KEY, v) WITHOUT ROWID');
    await ops.executeQuery("INSERT INTO kx VALUES (CAST(X'FF61' AS TEXT), 1), ('a', 2)");
    const read = async (table: string) => (await ops.executeQuery(
        `SELECT hex(CAST(k AS BLOB)) AS k, typeof(v) AS t, v AS v FROM ${table} ORDER BY k`
    ))[0].rows;
    for (const table of ['ki', 'kt']) {
        const before = await read(table);
        const { bridge, recorded } = bridgeFor(ops);
        await bridge.deleteColumns(table, ['v']);
        await ops.undoModification(recorded[0]);
        assert.deepEqual(await read(table), before, table);
    }
    const before = await read('kx');
    const { bridge, recorded } = bridgeFor(ops);
    await assert.rejects(bridge.deleteColumns('kx', ['v']), /byte-faithful editable identity cannot be minted/);
    assert.equal(recorded.length, 0);
    assert.deepEqual(await read('kx'), before);
}

describe('column drop undo finds each WITHOUT ROWID row by its exact key', () => {
    it('on WebAssembly', async () => {
        const engine = (await createDatabaseEngine({ content: null, maxSize: 0, readOnlyMode: false })).operations as WasmDatabaseEngine;
        try {
            await assertPrimaryKeyIdentities(engine);
        } finally {
            engine.shutdown();
        }
    });

    it('on the native engine', async (context) => {
        if (!await nativeOrSkip(context)) return;
        await withNative(undefined, assertPrimaryKeyIdentities);
    });
});

// The same checks in a UTF-16LE database, where TEXT is captured as UTF-16
// bytes and keys decode as UTF-16. X'00D8' is a lone surrogate, which no
// string reproduces there.
async function inUtf16(ops: DatabaseOperations, work: (ops: DatabaseOperations) => Promise<unknown>) {
    await ops.executeQuery("PRAGMA encoding = 'UTF-16le'");
    assert.equal((await ops.executeQuery('PRAGMA encoding'))[0].rows[0][0], 'UTF-16le');
    await work(ops);
}

async function assertUtf16PrimaryKeyIdentities(ops: DatabaseOperations) {
    await ops.executeQuery('CREATE TABLE kt (k TEXT PRIMARY KEY, v) WITHOUT ROWID');
    await ops.executeQuery("INSERT INTO kt VALUES (char(65279) || 'a', 1), ('a', 2), ('ünï😀', 3)");
    await ops.executeQuery('CREATE TABLE kx (k TEXT PRIMARY KEY, v) WITHOUT ROWID');
    await ops.executeQuery("INSERT INTO kx VALUES (CAST(X'00D8' AS TEXT), 1), ('a', 2)");
    const read = async (table: string) => (await ops.executeQuery(
        `SELECT hex(CAST(k AS BLOB)) AS k, typeof(v) AS t, v AS v FROM ${table} ORDER BY k`
    ))[0].rows;
    const before = await read('kt');
    const { bridge, recorded } = bridgeFor(ops);
    await bridge.deleteColumns('kt', ['v']);
    await ops.undoModification(recorded[0]);
    assert.deepEqual(await read('kt'), before);
    const refused = await read('kx');
    const second = bridgeFor(ops);
    await assert.rejects(second.bridge.deleteColumns('kx', ['v']), /byte-faithful editable identity cannot be minted/);
    assert.deepEqual(await read('kx'), refused);
}

describe('column drop undo in a UTF-16 database', () => {
    it('on WebAssembly', async () => {
        for (const work of [dropAndUndo, assertUtf16PrimaryKeyIdentities]) {
            const engine = (await createDatabaseEngine({ content: null, maxSize: 0, readOnlyMode: false })).operations as WasmDatabaseEngine;
            try {
                await inUtf16(engine, work);
            } finally {
                engine.shutdown();
            }
        }
    });

    it('on the native engine', async (context) => {
        if (!await nativeOrSkip(context)) return;
        for (const work of [dropAndUndo, assertUtf16PrimaryKeyIdentities]) {
            await withNative(undefined, ops => inUtf16(ops, work));
        }
    });
});

/** Each column's declaration and the storage class and value of each cell. */
async function declaredState(ops: DatabaseOperations, table: string) {
    return [
        (await ops.executeQuery(
            `SELECT name AS name, type AS type, hex(type) AS h, "notnull" AS nn, dflt_value AS d, pk AS pk FROM pragma_table_xinfo('${table}') ORDER BY cid`
        ))[0].rows,
        (await ops.executeQuery(`SELECT count(*) AS c FROM pragma_foreign_key_list('${table}')`))[0].rows,
        (await ops.executeQuery(`SELECT id AS id, typeof(c) AS t, quote(c) AS v FROM ${table} ORDER BY id`))[0].rows
    ];
}

/** The same entry as history recorded it before schema snapshots and storage classes. */
function withoutSnapshot(entry: ModificationEntry): ModificationEntry {
    const { columnDropSnapshot: _snapshot, ...older } = entry;
    return {
        ...older,
        deletedColumns: older.deletedColumns!.map(({ storageClasses: _classes, ...column }) => ({
            ...column,
            data: column.data.map(cell => ({ ...cell, value: cell.value instanceof Uint8Array ? new TextDecoder().decode(cell.value) : cell.value }))
        }))
    };
}

async function dropAndUndoColumn(ops: DatabaseOperations, table: string, columns: string[], exactHistory: boolean) {
    const { bridge, recorded } = bridgeFor(ops);
    await bridge.deleteColumns(table, columns);
    assert.equal(recorded.length, 1, table);
    await ops.undoModification(exactHistory ? recorded[0] : withoutSnapshot(recorded[0]));
}

// Declared types that are not plain type names: written in quotes, with
// punctuation, a keyword, a size that is not whole numbers, whitespace around
// them or text outside ASCII. Undo adds each back as the same type.
const UNUSUAL_TYPES = [
    '"INTEGER NOT NULL"', '"NUMERIC DEFAULT TEXT"', '"TIMESTAMP UPDATED ALWAYS"', '"TEXT_1500_ALWAYS"', '"TEXT\u00a0150_ALWAYS"',
    '"XXXXXXXXXREALWAYS \uFEFF"', '"\u00a0\u00a0\u00a0\u00a0\u00a0 REALWAYS"',
    '"NUMERIC \uFEFFDEFAULT TEXT"', '"INTEGER \u000BNOT NULL"',
    'DECIMAL(10.2)', 'FLOAT(1.5)', 'INT(+5)', 'NUMERIC(10,-2)', "INT 'x'", '"VARCHAR(MAX)"',
    '"LONG-TEXT"', `"TEXT -- free text; 'any' /* see docs */ ?\nUTF-8"`,
    '"VARCHAR(10) UNSIGNED"', '"VARCHAR 255"', '"DATE IN UTC"', '"SET"', '"INTERVAL DAY TO SECOND"', '"CHAR(\u00a010)"',
    '"T""Q"', '" INT "', '"TÉXT"', '"2X"', '"\uFEFFINT"'
];

async function assertUnusualTypesRestore(ops: DatabaseOperations, exactHistory: boolean) {
    const differences: string[] = [];
    for (const [index, type] of UNUSUAL_TYPES.entries()) {
        const table = `q${index}`;
        await ops.executeQuery(`CREATE TABLE ${table} (id INTEGER PRIMARY KEY, keep, c ${type})`);
        await ops.executeQuery(`INSERT INTO ${table} VALUES (1, 'k', '007'), (2, 'k', NULL), (3, 'k', 3), (4, 'k', 'abc')`);
        const before = await declaredState(ops, table);
        try {
            await dropAndUndoColumn(ops, table, ['c'], exactHistory);
            const after = await declaredState(ops, table);
            if (JSON.stringify(after) !== JSON.stringify(before)) differences.push(`${type}: ${JSON.stringify(after)}`);
        } catch (error) {
            differences.push(`${type}: ${(error as Error).message}`);
        }
    }
    assert.deepEqual(differences, []);
}

async function tableContents(ops: DatabaseOperations, table: string) {
    return JSON.stringify([
        (await ops.executeQuery(`SELECT name AS name, type AS type, hex(name) AS h FROM pragma_table_xinfo('${table}') ORDER BY cid`))[0].rows,
        (await ops.executeQuery(`SELECT * FROM ${table} ORDER BY id`))[0].rows
    ]);
}

// Ordinary declared types: undo writes them into its SQL as they are.
const PLAIN_TYPES_TABLE =
    'CREATE TABLE p (id INTEGER PRIMARY KEY, keep, v VARCHAR(20), n INTEGER, d DECIMAL(10, 2), w UNSIGNED BIG INT, e X ALWAYS, f TEXT_ALWAYS, g TEXT_150_ALWAYS)';
const STRICT_TABLE = 'CREATE TABLE s (id INTEGER PRIMARY KEY, keep TEXT, n INTEGER, a ANY) STRICT';

async function assertPlainTypesRestore(ops: DatabaseOperations, exactHistory: boolean) {
    await ops.executeQuery(PLAIN_TYPES_TABLE);
    await ops.executeQuery("INSERT INTO p VALUES (1, 'k', '007', '7', '1.50', 2, '07', '07', '07'), (2, 'k', NULL, NULL, 3, 'x', 8, NULL, 9)");
    await ops.executeQuery(STRICT_TABLE);
    await ops.executeQuery("INSERT INTO s VALUES (1, 'k', 7, '007'), (2, 'k', NULL, 2.5)");
    const read = async (table: string, columns: readonly string[]) => [
        (await ops.executeQuery(
            `SELECT name AS name, type AS type, "notnull" AS nn, dflt_value AS d FROM pragma_table_xinfo('${table}') ORDER BY cid`
        ))[0].rows,
        (await ops.executeQuery(
            `SELECT id AS id, ${columns.map(column => `typeof(${column}) AS t_${column}, quote(${column}) AS v_${column}`).join(', ')} FROM ${table} ORDER BY id`
        ))[0].rows
    ];
    for (const [table, columns] of [['p', ['v', 'n', 'd', 'w', 'e', 'f', 'g']], ['s', ['n', 'a']]] as const) {
        const before = await read(table, columns);
        await dropAndUndoColumn(ops, table, [...columns], exactHistory);
        assert.deepEqual(await read(table, columns), before, table);
    }
    if (!exactHistory) {
        // Older history adds the columns back where the table ends.
        assert.deepEqual(
            (await ops.executeQuery("SELECT sql FROM sqlite_schema WHERE name IN ('p', 's') ORDER BY name"))[0].rows,
            [
                [
                    'CREATE TABLE p (id INTEGER PRIMARY KEY, keep, "v" VARCHAR(20), "n" INTEGER, "d" DECIMAL(10, 2), ' +
                    '"w" UNSIGNED BIG INT, "e" X ALWAYS, "f" TEXT_ALWAYS, "g" TEXT_150_ALWAYS)'
                ],
                ['CREATE TABLE s (id INTEGER PRIMARY KEY, keep TEXT, "n" INTEGER, "a" ANY) STRICT']
            ]
        );
        // A column without a declared type is added back without one.
        await ops.executeQuery("CREATE TABLE u (id INTEGER PRIMARY KEY, keep, c); INSERT INTO u VALUES (1, 'k', 1), (2, 'k', 'x')");
        const { bridge, recorded } = bridgeFor(ops);
        await bridge.deleteColumns('u', ['c']);
        await ops.undoModification(withoutSnapshot(recorded[0]));
        assert.deepEqual(
            (await ops.executeQuery("SELECT sql FROM sqlite_schema WHERE name = 'u'"))[0].rows,
            [['CREATE TABLE u (id INTEGER PRIMARY KEY, keep, "c")']]
        );
        assert.deepEqual(
            (await ops.executeQuery('SELECT id, typeof(c) AS t, c FROM u ORDER BY id'))[0].rows,
            [[1, 'integer', 1], [2, 'text', 'x']]
        );
    }
}

describe('column drop undo adds a column back with the declared type it had', () => {
    for (const exactHistory of [true, false]) {
        const history = exactHistory ? 'exact history' : 'history without a schema snapshot';

        it(`on WebAssembly, from ${history}`, async () => {
            const engine = (await createDatabaseEngine({ content: null, maxSize: 0, readOnlyMode: false })).operations as WasmDatabaseEngine;
            try {
                await assertUnusualTypesRestore(engine, exactHistory);
            } finally {
                engine.shutdown();
            }
        });

        it(`on the native engine, from ${history}`, async (context) => {
            if (!await nativeOrSkip(context)) return;
            await withNative(undefined, ops => assertUnusualTypesRestore(ops, exactHistory));
        });
    }
});

describe('column drop undo writes an ordinary declared type as it was', () => {
    for (const exactHistory of [true, false]) {
        const history = exactHistory ? 'exact history' : 'history without a schema snapshot';

        it(`on WebAssembly, from ${history}`, async () => {
            const engine = (await createDatabaseEngine({ content: null, maxSize: 0, readOnlyMode: false })).operations as WasmDatabaseEngine;
            const executeQuery = engine.executeQuery.bind(engine);
            const added: string[] = [];
            engine.executeQuery = (sql: string, params?: unknown[]) => {
                if (sql.includes('ADD COLUMN')) added.push(sql);
                return executeQuery(sql, params as never);
            };
            try {
                await assertPlainTypesRestore(engine, exactHistory);
                const end = exactHistory ? '' : ';';
                const expected = [
                    `ALTER TABLE main."p" ADD COLUMN "v" VARCHAR(20)${end}`,
                    `ALTER TABLE main."p" ADD COLUMN "n" INTEGER${end}`,
                    `ALTER TABLE main."p" ADD COLUMN "d" DECIMAL(10, 2)${end}`,
                    `ALTER TABLE main."p" ADD COLUMN "w" UNSIGNED BIG INT${end}`,
                    `ALTER TABLE main."p" ADD COLUMN "e" X ALWAYS${end}`,
                    `ALTER TABLE main."p" ADD COLUMN "f" TEXT_ALWAYS${end}`,
                    `ALTER TABLE main."p" ADD COLUMN "g" TEXT_150_ALWAYS${end}`,
                    `ALTER TABLE main."s" ADD COLUMN "n" INTEGER${end}`,
                    `ALTER TABLE main."s" ADD COLUMN "a" ANY${end}`,
                    ...(exactHistory ? [] : ['ALTER TABLE main."u" ADD COLUMN "c";'])
                ];
                // Older history adds one table's columns in one call.
                assert.deepEqual(added.flatMap(sql => sql.split('\n')), expected);
            } finally {
                engine.shutdown();
            }
        });

        it(`on the native engine, from ${history}`, async (context) => {
            if (!await nativeOrSkip(context)) return;
            await withNative(undefined, ops => assertPlainTypesRestore(ops, exactHistory));
        });
    }
});

// SQLite's keywords, each in the places a declared type can hold a word.
const SQLITE_KEYWORDS = (
    'ABORT ACTION ADD AFTER ALL ALTER ALWAYS ANALYZE AND AS ASC ATTACH AUTOINCREMENT BEFORE BEGIN BETWEEN BY CASCADE ' +
    'CASE CAST CHECK COLLATE COLUMN COMMIT CONFLICT CONSTRAINT CREATE CROSS CURRENT CURRENT_DATE CURRENT_TIME ' +
    'CURRENT_TIMESTAMP DATABASE DEFAULT DEFERRABLE DEFERRED DELETE DESC DETACH DISTINCT DO DROP EACH ELSE END ESCAPE ' +
    'EXCEPT EXCLUDE EXCLUSIVE EXISTS EXPLAIN FAIL FILTER FIRST FOLLOWING FOR FOREIGN FROM FULL GENERATED GLOB GROUP ' +
    'GROUPS HAVING IF IGNORE IMMEDIATE IN INDEX INDEXED INITIALLY INNER INSERT INSTEAD INTERSECT INTO IS ISNULL JOIN ' +
    'KEY LAST LEFT LIKE LIMIT MATCH MATERIALIZED NATURAL NO NOT NOTHING NOTNULL NULL NULLS OF OFFSET ON OR ORDER ' +
    'OTHERS OUTER OVER PARTITION PLAN PRAGMA PRECEDING PRIMARY QUERY RAISE RANGE RECURSIVE REFERENCES REGEXP REINDEX ' +
    'RELEASE RENAME REPLACE RESTRICT RETURNING RIGHT ROLLBACK ROW ROWS SAVEPOINT SELECT SET TABLE TEMP TEMPORARY THEN ' +
    'TIES TO TRANSACTION TRIGGER UNBOUNDED UNION UNIQUE UPDATE USING VACUUM VALUES VIEW VIRTUAL WHEN WHERE WINDOW WITH WITHOUT'
).split(' ');

// Whitespace other than a space: SQLite skips U+FEFF at the start of a token
// and U+000B after a space, and reads U+3000 as part of a word.
const SEPARATORS = [' \uFEFF', ' \u000B', '\u3000'];

async function assertKeywordTypesReadBack(ops: DatabaseOperations) {
    const declared = async (table: string) => JSON.stringify([
        (await ops.executeQuery(`SELECT type AS type, "notnull" AS nn, dflt_value AS d FROM pragma_table_xinfo('${table}') WHERE name = 'c'`))[0].rows,
        (await ops.executeQuery(`SELECT count(*) AS c FROM pragma_foreign_key_list('${table}')`))[0].rows
    ]);
    const differences: string[] = [];
    let index = 0;
    for (const keyword of SQLITE_KEYWORDS) {
        for (const written of [keyword, `X ${keyword}`, `X ${keyword} Y`, `X ${keyword}(5)`, ...SEPARATORS.flatMap(separator => [
            `X${separator}${keyword}`, `X${separator}${keyword}${separator}Y`, `X${separator}${keyword}(5)`
        ])]) {
            const original = `w${index++}`;
            const added = `w${index++}`;
            await ops.executeQuery(`CREATE TABLE ${original} (id, c ${escapeIdentifier(written)})`);
            const type = (await ops.executeQuery(`SELECT type AS type FROM pragma_table_xinfo('${original}') WHERE name = 'c'`))[0].rows[0][0] as string;
            await ops.executeQuery(`CREATE TABLE ${added} (id)`);
            try {
                await ops.executeQuery(`ALTER TABLE ${added} ADD COLUMN c ${restoredColumnTypeSql(type)}`);
                const [want, got] = [await declared(original), await declared(added)];
                if (got !== want) differences.push(`${written}: ${got}`);
            } catch (error) {
                differences.push(`${written}: ${(error as Error).message}`);
            }
        }
    }
    assert.deepEqual(differences, []);
}

describe('a declared type holding an SQLite keyword is added back as the same type', () => {
    it('on WebAssembly', async () => {
        const engine = (await createDatabaseEngine({ content: null, maxSize: 0, readOnlyMode: false })).operations as WasmDatabaseEngine;
        try {
            await assertKeywordTypesReadBack(engine);
        } finally {
            engine.shutdown();
        }
    });

    it('on the native engine', async (context) => {
        if (!await nativeOrSkip(context)) return;
        await withNative(undefined, assertKeywordTypesReadBack);
    });
});

// Schema text outside ASCII, with CRLF line breaks, quotes and backslashes in
// literals, a character outside the BMP and U+FFFD itself: drop and undo as before.
const TEXT_SCHEMA = [
    'CREATE TABLE "tëxt" (\r\n  id INTEGER PRIMARY KEY,\r\n  "naïve" TEXT DEFAULT \'a\\b"c\',\r\n' +
    '  "\u{1D11E}" TEXT CHECK ("\u{1D11E}" <> \'ü\'),\r\n  "\uFFFD" BLOB,\r\n  drop_me\r\n)',
    'CREATE INDEX "ïdx" ON "tëxt" ("naïve") WHERE "naïve" <> \'日本\'',
    'CREATE TRIGGER "trïg" AFTER UPDATE ON "tëxt" BEGIN SELECT \'ü \\ "q" \u{1F600}\'; END'
];

async function assertTextSchemaRestores(ops: DatabaseOperations) {
    for (const sql of TEXT_SCHEMA) await ops.executeQuery(sql);
    await ops.executeQuery(
        `INSERT INTO "tëxt" VALUES (1, 'ä', '\u{1D11E}', X'00FF', 'x'), (2, '\uFFFD', 'b', NULL, 2)`
    );
    const state = async () => JSON.stringify([
        (await ops.executeQuery('SELECT type AS type, name AS name, hex(sql) AS sql FROM sqlite_schema ORDER BY name'))[0].rows,
        await tableContents(ops, 'tëxt')
    ]);
    const before = await state();
    for (const column of ['drop_me', '\uFFFD', '\u{1D11E}']) {
        const { bridge, recorded } = bridgeFor(ops);
        await bridge.deleteColumns('tëxt', [column]);
        await ops.undoModification(recorded[0]);
        assert.equal(await state(), before, column);
    }
}

describe('column drop on a table whose definition holds text outside ASCII', () => {
    for (const utf16 of [false, true]) {
        const encoding = utf16 ? 'a UTF-16' : 'a UTF-8';
        const run = (ops: DatabaseOperations) => utf16 ? inUtf16(ops, assertTextSchemaRestores) : assertTextSchemaRestores(ops);

        it(`on WebAssembly, in ${encoding} database`, async () => {
            const engine = (await createDatabaseEngine({ content: null, maxSize: 0, readOnlyMode: false })).operations as WasmDatabaseEngine;
            try {
                await run(engine);
            } finally {
                engine.shutdown();
            }
        });

        it(`on the native engine, in ${encoding} database`, async (context) => {
            if (!await nativeOrSkip(context)) return;
            await withNative(undefined, run);
        });
    }
});

// Objects named like one of SQLite's table-valued functions, present at the
// drop or made between the drop and its undo.
const JSON_EACH_OBJECTS = [
    ['CREATE TABLE json_each (x)', 'DROP TABLE json_each'],
    ['CREATE VIEW json_each AS SELECT 1 AS x', 'DROP VIEW json_each'],
    ['CREATE TEMP VIEW json_each AS SELECT 1 AS x', 'DROP VIEW temp.json_each']
] as const;

async function assertDropBesideJsonEachObject(ops: DatabaseOperations) {
    await ops.executeQuery('CREATE TABLE sv (id INTEGER PRIMARY KEY, keep, c TEXT)');
    await ops.executeQuery("INSERT INTO sv VALUES (1, 'k', '007'), (2, 'k', NULL)");
    const before = await tableContents(ops, 'sv');
    const outcomes: string[] = [];
    for (const [create, remove] of JSON_EACH_OBJECTS) {
        for (const madeAfterDrop of [false, true]) {
            if (!madeAfterDrop) await ops.executeQuery(create);
            const { bridge, recorded } = bridgeFor(ops);
            try {
                await bridge.deleteColumns('sv', ['c']);
                if (madeAfterDrop) await ops.executeQuery(create);
                await ops.undoModification(recorded[0]);
            } catch (error) {
                outcomes.push(`${create}${madeAfterDrop ? ' after the drop' : ''}: ${(error as Error).message}`);
            }
            await ops.executeQuery(remove);
            if (await tableContents(ops, 'sv') !== before && recorded.length === 1) await ops.undoModification(recorded[0]);
            assert.equal(await tableContents(ops, 'sv'), before);
        }
    }
    assert.deepEqual(outcomes, []);
}

describe('column drop and its undo beside an object named json_each', () => {
    it('on WebAssembly', async () => {
        const engine = (await createDatabaseEngine({ content: null, maxSize: 0, readOnlyMode: false })).operations as WasmDatabaseEngine;
        try {
            await assertDropBesideJsonEachObject(engine);
        } finally {
            engine.shutdown();
        }
    });

    it('on the native engine', async (context) => {
        if (!await nativeOrSkip(context)) return;
        await withNative(undefined, assertDropBesideJsonEachObject);
    });
});

describe('the schema text check', () => {
    const sql = 'CREATE TABLE t (id)';
    const indexSql = 'CREATE INDEX "\uFEFFi" ON t (id)';
    const utf8 = (text: string) => new TextEncoder().encode(text);
    const utf16 = (text: string, bigEndian: boolean) => new Uint8Array(Buffer.from(text, 'utf16le').map((_, i, bytes) => bigEndian ? bytes[i ^ 1] : bytes[i]));
    const encodings = [utf8, (text: string) => utf16(text, false), (text: string) => utf16(text, true)];
    // State rows as an engine returns them: the text, and the stored bytes.
    // The name's text has lost its U+FEFF, as WebAssembly returns it.
    const stateRows = (encode: (text: string) => Uint8Array, indexName: Uint8Array = encode('\uFEFFi')) => [
        ['table', 't', sql, encode('table'), encode('t'), encode(sql)],
        ['index', 'i', indexSql, encode('index'), indexName, encode(indexSql)]
    ];
    const textRows = (rows: unknown[][]) => rows.map(row => row.slice(3));

    it('reads each name and definition as the file stores it, a leading U+FEFF included', () => {
        for (const encode of encodings) {
            const rows = stateRows(encode);
            const state = mapColumnDropTableState('t', ['id'], { kind: 'rowid' }, rows);
            assert.deepEqual(state.schemaObjects, [{ type: 'index', identifier: '\uFEFFi', sql: indexSql }]);
            assert.equal(state.tableSql, sql);
            assert.doesNotThrow(() => assertColumnDropTableTextExact('t', state, textRows(rows), 'check'));
        }
    });

    it('keeps UTF-8 text that is not valid byte for byte', () => {
        const rows = stateRows(utf8, new Uint8Array([0xef, 0xbb, 0xbf, 0xff]));
        const state = mapColumnDropTableState('t', ['id'], { kind: 'rowid' }, rows);
        assert.equal(state.schemaObjects[0].identifier, '\uFEFF\uDCFF');
        assert.deepEqual(storedTextBytes(state.schemaObjects[0].identifier), new Uint8Array([0xef, 0xbb, 0xbf, 0xff]));
        assert.doesNotThrow(() => assertColumnDropTableTextExact('t', state, textRows(rows), 'check'));
    });

    it('refuses UTF-16 text that is not valid, and rows that are not the state\'s', () => {
        const lone = (bigEndian: boolean) => bigEndian ? new Uint8Array([0xd8, 0, 0, 0x69]) : new Uint8Array([0, 0xd8, 0x69, 0]);
        const valid = stateRows(utf8);
        const state = mapColumnDropTableState('t', ['id'], { kind: 'rowid' }, valid);
        for (const [label, rows, checked] of [
            ['UTF-16LE', stateRows(text => utf16(text, false), lone(false)), undefined],
            ['UTF-16BE', stateRows(text => utf16(text, true), lone(true)), undefined],
            ['no rows', valid, []],
            ['a row too many', valid, [...textRows(valid), textRows(valid)[1]]],
            ['another definition', valid, [textRows(valid)[0], [utf8('index'), utf8('\uFEFFi'), utf8('CREATE INDEX "\uFEFFi" ON t (id DESC)')]]],
            ['another table', valid, [[utf8('table'), utf8('u'), utf8(sql)], textRows(valid)[1]]]
        ] as const) {
            // The state comes from the same rows as the check, as both come from one file.
            const rowState = checked ? state : mapColumnDropTableState('t', ['id'], { kind: 'rowid' }, rows as unknown[][]);
            assert.throws(
                () => assertColumnDropTableTextExact('t', rowState, (checked ?? textRows(rows as unknown[][])) as unknown[][], 'check'),
                /cannot be read back exactly/,
                label
            );
        }
    });
});

// Names that start with U+FEFF, which the WebAssembly engine drops from the
// text it returns: another column of the table, and its index and trigger.
const BYTE_ORDER_MARK_TABLES = [
    'CREATE TABLE bc (id INTEGER PRIMARY KEY, "\uFEFFw" TEXT, keep, drop_me)',
    'CREATE TABLE bo (id INTEGER PRIMARY KEY, w TEXT, keep, drop_me)',
    'CREATE INDEX "\uFEFFi" ON bo (w)',
    'CREATE TRIGGER "\uFEFFt" AFTER INSERT ON bo BEGIN SELECT 1; END'
];

async function assertByteOrderMarkNamesRestore(ops: DatabaseOperations) {
    for (const sql of BYTE_ORDER_MARK_TABLES) await ops.executeQuery(sql);
    for (const table of ['bc', 'bo']) {
        await ops.executeQuery(`INSERT INTO ${table} VALUES (1, 'a', 'k', 'x'), (2, NULL, 'k', 2)`);
    }
    const state = async (table: string) => JSON.stringify([
        (await ops.executeQuery(
            `SELECT type AS type, hex(name) AS name, hex(sql) AS sql FROM sqlite_schema WHERE tbl_name = '${table}' ORDER BY name`
        ))[0].rows,
        await tableContents(ops, table)
    ]);
    const outcomes: string[] = [];
    for (const table of ['bc', 'bo']) {
        const before = await state(table);
        for (const column of ['drop_me', 'keep']) {
            const { bridge, recorded } = bridgeFor(ops);
            try {
                await bridge.deleteColumns(table, [column]);
                await ops.undoModification(recorded[0]);
            } catch (error) {
                outcomes.push(`${table}.${column}: ${(error as Error).message}`);
            }
            if (await state(table) !== before) outcomes.push(`${table}.${column}: not restored`);
        }
    }
    assert.deepEqual(outcomes, []);
}

describe('column drop and undo beside names that start with U+FEFF', () => {
    it('on WebAssembly', async () => {
        const engine = (await createDatabaseEngine({ content: null, maxSize: 0, readOnlyMode: false })).operations as WasmDatabaseEngine;
        try {
            await assertByteOrderMarkNamesRestore(engine);
        } finally {
            engine.shutdown();
        }
    });

    it('on the native engine', async (context) => {
        if (!await nativeOrSkip(context)) return;
        await withNative(undefined, assertByteOrderMarkNamesRestore);
    });
});

// The table's own UPDATE triggers: one that records each update elsewhere,
// one that changes another column of the updated row.
const TRIGGER_TABLE = [
    'CREATE TABLE tg (id INTEGER PRIMARY KEY, keep, c)',
    'CREATE TABLE tg_log (n)',
    'CREATE TRIGGER tg_logged AFTER UPDATE ON tg BEGIN INSERT INTO tg_log VALUES (new.id); END',
    "CREATE TRIGGER tg_stamped AFTER UPDATE ON tg BEGIN UPDATE tg SET keep = 'stamped' WHERE id = new.id; END"
];

async function assertUndoLeavesTriggersAlone(ops: DatabaseOperations) {
    for (const sql of TRIGGER_TABLE) await ops.executeQuery(sql);
    await ops.executeQuery("INSERT INTO tg VALUES (1, 'k', 'one'), (2, 'k', 2), (3, 'k', NULL)");
    const rows = async () => (await ops.executeQuery('SELECT id, keep, typeof(c) AS t, c FROM tg ORDER BY id'))[0].rows;
    const log = async () => (await ops.executeQuery('SELECT count(*) AS n FROM tg_log'))[0].rows[0][0];
    const before = await rows();
    const { bridge, recorded } = bridgeFor(ops);
    await bridge.deleteColumns('tg', ['c']);
    await ops.undoModification(recorded[0]);
    // Undo puts the rows back as they were and runs none of the table's triggers.
    assert.deepEqual(await rows(), before);
    assert.equal(await log(), 0);
    // Control: the triggers are back and run on an ordinary update; the
    // stamping update runs the logging trigger as well.
    await ops.executeQuery("UPDATE tg SET c = 'uno' WHERE id = 1");
    assert.equal(await log(), 2);
    assert.deepEqual((await rows())[0], [1, 'stamped', 'text', 'uno']);
}

describe('column drop undo runs none of the table\'s triggers', () => {
    it('on WebAssembly', async () => {
        const engine = (await createDatabaseEngine({ content: null, maxSize: 0, readOnlyMode: false })).operations as WasmDatabaseEngine;
        try {
            await assertUndoLeavesTriggersAlone(engine);
        } finally {
            engine.shutdown();
        }
    });

    it('on the native engine', async (context) => {
        if (!await nativeOrSkip(context)) return;
        await withNative(undefined, assertUndoLeavesTriggersAlone);
    });
});

/** A database image written by SQLite itself, then given the stored definitions in `edits`. */
function craftImage(setup: string, edits: Array<[name: string, sql: string]> = []): Uint8Array {
    fs.mkdirSync('.tmp', { recursive: true });
    const directory = fs.mkdtempSync(path.resolve('.tmp/column-drop-image-'));
    const file = path.join(directory, 'image.db');
    try {
        // Defensive mode, on by default in later Node releases, refuses the edits of sqlite_schema below.
        const db = new DatabaseSync(file, { defensive: false });
        try {
            db.exec(setup);
            if (edits.length > 0) {
                db.exec('PRAGMA writable_schema = ON');
                for (const [name, sql] of edits) db.prepare('UPDATE sqlite_schema SET sql = ? WHERE name = ?').run(sql, name);
                db.exec('PRAGMA writable_schema = OFF');
            }
        } finally {
            db.close();
        }
        return new Uint8Array(fs.readFileSync(file));
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
}

async function onEachEngine(
    image: Uint8Array,
    context: { skip: (message: string) => void },
    engineName: 'WebAssembly' | 'native',
    work: (ops: DatabaseOperations) => Promise<void>
) {
    if (engineName === 'WebAssembly') {
        const engine = (await createDatabaseEngine({ content: image, maxSize: 0, readOnlyMode: false })).operations as WasmDatabaseEngine;
        try {
            await work(engine);
        } finally {
            engine.shutdown();
        }
        return;
    }
    if (!await nativeOrSkip(context)) return;
    await withNative(image, work);
}

const schemaAndRows = async (ops: DatabaseOperations, table: string) => ({
    schema: (await ops.executeQuery('SELECT type, name, hex(sql) FROM sqlite_schema ORDER BY type, name'))[0].rows,
    rows: (await ops.executeQuery(`SELECT *, typeof(keep) FROM ${escapeIdentifier(table)} ORDER BY rowid`))[0].rows
});

describe('column drop beside rows the table\'s own constraints refuse', () => {
    for (const engineName of ['WebAssembly', 'native'] as const) {
        it(`undoes a drop on a table holding rows its CHECK refuses, on ${engineName}`, async (context) => {
            const image = craftImage(
                'CREATE TABLE cv (id INTEGER PRIMARY KEY, keep CHECK (keep > 0), c); ' +
                'PRAGMA ignore_check_constraints = ON; INSERT INTO cv VALUES (1, -1, 2), (2, 5, 3)'
            );
            await onEachEngine(image, context, engineName, async ops => {
                const before = await schemaAndRows(ops, 'cv');
                const { bridge, recorded } = bridgeFor(ops);
                await bridge.deleteColumns('cv', ['c']);
                await ops.undoModification(recorded[0]);
                assert.deepEqual(await schemaAndRows(ops, 'cv'), before);
                // The constraint still applies afterwards, and the connection's
                // setting is the one it had.
                assert.deepEqual((await ops.executeQuery('PRAGMA ignore_check_constraints'))[0].rows, [[0]]);
                await assert.rejects(ops.executeQuery('INSERT INTO cv VALUES (3, -1, 4)'), /CHECK constraint failed/);
                await ops.executeQuery('PRAGMA ignore_check_constraints = ON');
                await ops.redoModification(recorded[0]);
                await ops.undoModification(recorded[0]);
                assert.deepEqual(await schemaAndRows(ops, 'cv'), before);
                assert.deepEqual((await ops.executeQuery('PRAGMA ignore_check_constraints'))[0].rows, [[1]]);
            });
        });

        it(`refuses a drop on a table whose NOT NULL column holds NULL, before changing it, on ${engineName}`, async (context) => {
            const image = craftImage(
                'CREATE TABLE nn (id INTEGER PRIMARY KEY, keep, c); INSERT INTO nn VALUES (1, NULL, 2); ' +
                'CREATE TABLE ok (id INTEGER PRIMARY KEY, keep, c); INSERT INTO ok VALUES (1, 1, 2)',
                [
                    ['nn', 'CREATE TABLE nn (id INTEGER PRIMARY KEY, keep NOT NULL, c)'],
                    ['ok', 'CREATE TABLE ok (id INTEGER PRIMARY KEY, keep NOT NULL, c)']
                ]
            );
            await onEachEngine(image, context, engineName, async ops => {
                const before = await schemaAndRows(ops, 'nn');
                const { bridge, recorded } = bridgeFor(ops);
                await assert.rejects(bridge.deleteColumns('nn', ['c']), /NOT NULL column holds NULL/);
                assert.equal(recorded.length, 0);
                assert.deepEqual(await schemaAndRows(ops, 'nn'), before);
                // The same definition without NULL drops and undoes.
                const control = await schemaAndRows(ops, 'ok');
                await bridge.deleteColumns('ok', ['c']);
                await ops.undoModification(recorded[0]);
                assert.deepEqual(await schemaAndRows(ops, 'ok'), control);
            });
        });
    }
});

describe('column drop on a table stored in another form than SQLite writes', () => {
    const table = "CREATE TABLE t (id INTEGER PRIMARY KEY, keep, c); CREATE TABLE log(x); INSERT INTO t VALUES (1, 'k', 2)";
    const trigger = 'CREATE TRIGGER tr AFTER INSERT ON t BEGIN INSERT INTO log VALUES (1); END';
    const cases: Array<{ name: string; setup?: string; table?: string; edits: Array<[string, string]>; stored: Record<string, string> }> = [
        {
            name: 'as SQLite writes it',
            setup: `${table}; ${trigger}`,
            edits: [],
            stored: { t: 'CREATE TABLE t (id INTEGER PRIMARY KEY, keep, c)', tr: trigger }
        },
        {
            name: 'in lower case',
            setup: `${table}; ${trigger}`,
            edits: [['t', 'create table t (id INTEGER PRIMARY KEY, keep, c)'], ['tr', 'create trigger tr AFTER INSERT ON t BEGIN INSERT INTO log VALUES (1); END']],
            stored: { t: 'CREATE TABLE t (id INTEGER PRIMARY KEY, keep, c)', tr: trigger }
        },
        {
            name: 'with text after a NUL',
            setup: table,
            edits: [['t', 'CREATE TABLE t (id INTEGER PRIMARY KEY, keep, c)\0junk']],
            stored: { t: 'CREATE TABLE t (id INTEGER PRIMARY KEY, keep, c)' }
        },
        {
            name: 'with an open comment after it',
            setup: table,
            edits: [['t', 'CREATE TABLE t (id INTEGER PRIMARY KEY, keep, c) /* open']],
            stored: { t: 'CREATE TABLE t (id INTEGER PRIMARY KEY, keep, c)' }
        },
        {
            name: 'with table options and an index, in lower case',
            setup: "CREATE TABLE w (id INTEGER PRIMARY KEY, keep ANY, c ANY) STRICT; CREATE INDEX wi ON w (keep); INSERT INTO w VALUES (1, 'k', 2)",
            table: 'w',
            edits: [['wi', 'create  index wi ON w (keep)  /* tail */'], ['w', 'create table w (id INTEGER PRIMARY KEY, keep ANY, c ANY)  strict /* t */']],
            stored: { w: 'CREATE TABLE w (id INTEGER PRIMARY KEY, keep ANY, c ANY)  strict /* t */', wi: 'CREATE INDEX wi ON w (keep)  /* tail */' }
        },
        {
            // SQLite reads a stored definition that ends in its semicolon.
            name: 'whose definitions end in a semicolon',
            setup: `${table}; ${trigger}`,
            edits: [['t', 'CREATE TABLE t (id INTEGER PRIMARY KEY, keep, c);'], ['tr', `${trigger};`]],
            stored: { t: 'CREATE TABLE t (id INTEGER PRIMARY KEY, keep, c)', tr: trigger }
        },
        {
            name: 'with an index whose definition ends in a semicolon after a comment',
            setup: "CREATE TABLE w (id INTEGER PRIMARY KEY, keep, c); CREATE INDEX wi ON w (keep); INSERT INTO w VALUES (1, 'k', 2)",
            table: 'w',
            edits: [['wi', 'CREATE INDEX wi ON w (keep) /* tail */;'], ['w', 'CREATE TABLE w (id INTEGER PRIMARY KEY, keep, c) -- note\n;']],
            stored: { w: 'CREATE TABLE w (id INTEGER PRIMARY KEY, keep, c)', wi: 'CREATE INDEX wi ON w (keep) /* tail */' }
        }
    ];
    for (const engineName of ['WebAssembly', 'native'] as const) {
        for (const testCase of cases) {
            it(`undoes and redoes a drop on a table ${testCase.name}, on ${engineName}`, async (context) => {
                const name = testCase.table ?? 't';
                await onEachEngine(craftImage(testCase.setup!, testCase.edits), context, engineName, async ops => {
                    const rows = async () => (await ops.executeQuery(`SELECT *, typeof(keep) FROM ${name} ORDER BY rowid`))[0].rows;
                    const stored = async () => Object.fromEntries((await ops.executeQuery(
                        "SELECT name, sql FROM sqlite_schema WHERE name IN ('t', 'tr', 'w', 'wi')"
                    ))[0].rows as Array<[string, string]>);
                    const before = await rows();
                    const { bridge, recorded } = bridgeFor(ops);
                    await bridge.deleteColumns(name, ['c']);
                    await ops.undoModification(recorded[0]);
                    assert.deepEqual(await rows(), before);
                    // SQLite stores each recreated definition in its own form.
                    assert.deepEqual(await stored(), testCase.stored);
                    await ops.redoModification(recorded[0]);
                    await ops.undoModification(recorded[0]);
                    assert.deepEqual(await rows(), before);
                    assert.deepEqual(await stored(), testCase.stored);
                });
            });
        }

        it(`refuses a drop, before changing it, on a table whose stored name is not where SQLite writes it, on ${engineName}`, async (context) => {
            const image = craftImage(table, [['t', 'CREATE TABLE IF NOT EXISTS t (id INTEGER PRIMARY KEY, keep, c)']]);
            await onEachEngine(image, context, engineName, async ops => {
                const before = await schemaAndRows(ops, 't');
                const { bridge, recorded } = bridgeFor(ops);
                await assert.rejects(bridge.deleteColumns('t', ['c']), /not in the form SQLite writes/);
                assert.equal(recorded.length, 0);
                assert.deepEqual(await schemaAndRows(ops, 't'), before);
            });
        });
    }
});

describe('recorded table state against the stored definition', () => {
    const state = (tableSql: string, index = 'CREATE INDEX i ON t (keep)') => ({
        tableSql,
        columns: ['id', 'keep'],
        identity: { kind: 'rowid' as const },
        schemaObjects: [{ type: 'index' as const, identifier: 'i', sql: index }]
    });
    const check = (expected: ReturnType<typeof state>, current: ReturnType<typeof state>) =>
        assertTableSchemaStateCurrent('t', expected as never, current as never, 'undo column drop', 'after the column was dropped');
    const recorded = state('CREATE TABLE t (id INTEGER PRIMARY KEY, keep)');

    it('takes a definition SQLite stores in its own form as the same', () => {
        for (const current of [
            state('create table t (id INTEGER PRIMARY KEY, keep)'),
            state('CREATE TABLE t (id INTEGER PRIMARY KEY, keep)\0anything'),
            state('CREATE TABLE t (id INTEGER PRIMARY KEY, keep) /* open'),
            state('CREATE TABLE t (id INTEGER PRIMARY KEY, keep);  -- note'),
            state('CREATE TABLE t (id INTEGER PRIMARY KEY, keep)', 'create index if not exists main.i ON t (keep)  /* tail */')
        ]) check(recorded, current);
    });

    it('refuses a definition that changed', () => {
        for (const current of [
            state('CREATE TABLE t (id INTEGER PRIMARY KEY, keep TEXT)'),
            state('CREATE TABLE t (id INTEGER PRIMARY KEY, Keep)'),
            state('CREATE TABLE t (id INTEGER PRIMARY KEY, keep) WITHOUT ROWID'),
            state('CREATE TABLE t (id INTEGER PRIMARY KEY, keep); CREATE TABLE u (x)'),
            // A table whose name is not where SQLite writes it keeps its text.
            state('CREATE TABLE IF NOT EXISTS t (id INTEGER PRIMARY KEY, keep)'),
            state('CREATE  TABLE t (id INTEGER PRIMARY KEY, keep)'),
            state('CREATE TABLE t (id INTEGER PRIMARY KEY, keep)', 'CREATE UNIQUE INDEX i ON t (keep)'),
            state('CREATE TABLE t (id INTEGER PRIMARY KEY, keep)', 'CREATE INDEX i ON t (keep DESC)')
        ]) assert.throws(() => check(recorded, current), /the table schema changed/, current.tableSql + ' / ' + current.schemaObjects[0].sql);
    });
});

describe('names and values that start with U+FEFF', () => {
    it('reads them as SQLite holds them on WebAssembly, in grid pages with and without packing', async () => {
        const engine = (await createDatabaseEngine({ content: null, maxSize: 0, readOnlyMode: false })).operations as WasmDatabaseEngine;
        try {
            const [result] = await engine.executeQuery('SELECT char(65279) || \'x\' AS "\uFEFFn", length(char(65279) || \'x\') AS n');
            assert.deepEqual(result.headers, ['\uFEFFn', 'n']);
            assert.deepEqual(result.rows, [['\uFEFFx', 2]]);
            await engine.executeQuery('CREATE TABLE b (id INTEGER PRIMARY KEY, v TEXT); INSERT INTO b VALUES (1, char(65279) || \'x\'), (2, \'y\')');
            for (const mode of ['wrapped', 'off'] as const) {
                engine.gridRowPackTransport = mode;
                const page = await engine.fetchTableData('b', { columns: ['rowid', 'id', 'v'], limit: 10, offset: 0 });
                assert.deepEqual(page.rows.map(row => row[row.length - 1]), ['\uFEFFx', 'y'], mode);
            }
        } finally {
            engine.shutdown();
        }
    });

    for (const engineName of ['WebAssembly', 'native'] as const) {
        it(`drops a column beside an index on a column whose name starts with U+FEFF, on ${engineName}`, async (context) => {
            const image = craftImage('CREATE TABLE ic (id INTEGER PRIMARY KEY, "\uFEFFw", keep, c); CREATE INDEX ic_i ON ic ("\uFEFFw"); INSERT INTO ic VALUES (1, 2, 3, 4)');
            await onEachEngine(image, context, engineName, async ops => {
                assert.deepEqual(await ops.findDependentIndexes!('ic', ['c']), []);
                // The index does depend on its own column.
                assert.deepEqual(await ops.findDependentIndexes!('ic', ['\uFEFFw']), ['ic_i']);
                const before = await schemaAndRows(ops, 'ic');
                const { bridge, recorded } = bridgeFor(ops);
                await bridge.deleteColumns('ic', ['c']);
                assert.equal(recorded.length, 1);
                assert.equal(recorded[0].droppedIndexes?.length ?? 0, 0);
                await ops.undoModification(recorded[0]);
                assert.deepEqual(await schemaAndRows(ops, 'ic'), before);
            });
        });

        it(`drops and undoes a column of a table whose name starts with U+FEFF, on ${engineName}`, async (context) => {
            const image = craftImage('CREATE TABLE "\uFEFFbt" (id INTEGER PRIMARY KEY, keep, c); INSERT INTO "\uFEFFbt" VALUES (1, 2, 3)');
            await onEachEngine(image, context, engineName, async ops => {
                const before = await schemaAndRows(ops, '\uFEFFbt');
                const { bridge, recorded } = bridgeFor(ops);
                await bridge.deleteColumns('\uFEFFbt', ['c']);
                assert.deepEqual((await ops.executeQuery('SELECT * FROM "\uFEFFbt"'))[0].rows, [[1, 2]]);
                await ops.undoModification(recorded[0]);
                assert.deepEqual(await schemaAndRows(ops, '\uFEFFbt'), before);
            });
        });
    }
});

describe('column drop on an analyzed table', () => {
    const setup = 'CREATE TABLE s (id INTEGER PRIMARY KEY, keep, c); CREATE INDEX si ON s (keep); ' +
        'CREATE TABLE w (k PRIMARY KEY, keep, c) WITHOUT ROWID; CREATE TABLE other (a); CREATE INDEX oi ON other (a); ' +
        'WITH RECURSIVE q(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM q WHERE i < 40) ' +
        'INSERT INTO s SELECT i, i % 7, i FROM q; INSERT INTO w SELECT id, keep, c FROM s; INSERT INTO other SELECT keep FROM s';
    const statistics = async (ops: DatabaseOperations) => (await ops.executeQuery('SELECT tbl, idx, stat FROM sqlite_stat1 ORDER BY tbl, idx'))[0].rows;
    const statisticsTables = async (ops: DatabaseOperations) =>
        (await ops.executeQuery("SELECT name FROM sqlite_schema WHERE name LIKE 'sqlite_stat%' ORDER BY name"))[0].rows;

    for (const engineName of ['WebAssembly', 'native'] as const) {
        for (const table of ['s', 'w']) {
            it(`puts the table's sqlite_stat1 rows back on undo, ${table === 's' ? 'rowid' : 'WITHOUT ROWID'}, on ${engineName}`, async (context) => {
                await onEachEngine(craftImage(`${setup}; ANALYZE`), context, engineName, async ops => {
                    // Both builds keep sqlite_stat1 only.
                    assert.deepEqual(await statisticsTables(ops), [['sqlite_stat1']]);
                    const before = await statistics(ops);
                    assert.ok(before.some(row => row[0] === table));
                    const contents = async () => [
                        (await ops.executeQuery('SELECT type, name, sql FROM sqlite_schema ORDER BY name'))[0].rows,
                        (await ops.executeQuery(`SELECT *, typeof(keep), typeof(c) FROM ${table} ORDER BY 1`))[0].rows
                    ];
                    const contentsBefore = await contents();
                    const { bridge, recorded } = bridgeFor(ops);
                    await bridge.deleteColumns(table, ['c']);
                    await ops.undoModification(recorded[0]);
                    assert.deepEqual(await statistics(ops), before);
                    assert.deepEqual(await contents(), contentsBefore);
                    await ops.redoModification(recorded[0]);
                    await ops.undoModification(recorded[0]);
                    assert.deepEqual(await statistics(ops), before);
                });
            });
        }

        it(`leaves a database without statistics without them after undo, on ${engineName}`, async (context) => {
            await onEachEngine(craftImage(setup), context, engineName, async ops => {
                const { bridge, recorded } = bridgeFor(ops);
                await bridge.deleteColumns('s', ['c']);
                await ops.undoModification(recorded[0]);
                assert.deepEqual(await statisticsTables(ops), []);
            });
        });

        it(`puts back every statistics row of a table, however many and however long, on ${engineName}`, async (context) => {
            const image = craftImage(`${setup}; ANALYZE; ` +
                'WITH RECURSIVE q(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM q WHERE i < 300) ' +
                "INSERT INTO sqlite_stat1 SELECT 's', 'kept' || i, '40 ' || i FROM q; " +
                "INSERT INTO sqlite_stat1 VALUES ('s', 'long', '40 1' || printf('%.70000c', ' '))");
            await onEachEngine(image, context, engineName, async ops => {
                const before = await statistics(ops);
                assert.equal(before.filter(row => row[0] === 's').length, 302);
                const { bridge, recorded } = bridgeFor(ops);
                await bridge.deleteColumns('s', ['c']);
                await ops.undoModification(recorded[0]);
                assert.deepEqual(await statistics(ops), before);
            });
        });

        it(`undoes a drop after the database's statistics were removed, on ${engineName}`, async (context) => {
            await onEachEngine(craftImage(`${setup}; ANALYZE`), context, engineName, async ops => {
                const contents = async () => (await ops.executeQuery('SELECT *, typeof(keep), typeof(c) FROM s ORDER BY 1'))[0].rows;
                const before = await contents();
                const { bridge, recorded } = bridgeFor(ops);
                await bridge.deleteColumns('s', ['c']);
                await ops.executeQuery('DROP TABLE sqlite_stat1');
                await ops.undoModification(recorded[0]);
                assert.deepEqual(await contents(), before);
                assert.deepEqual(await statisticsTables(ops), []);
            });
        });

        it(`computes a table's statistics again on undo when they are not kept, on ${engineName}`, async (context) => {
            const computed = await (async () => {
                let rows: unknown[][] = [];
                await onEachEngine(craftImage(`${setup}; ANALYZE`), context, engineName, async ops => { rows = await statistics(ops); });
                return rows;
            })();
            if (computed.length === 0) return;
            // Rows past the undo budget, and rows of other storage classes than
            // ANALYZE writes, are not recorded.
            for (const extra of [
                "INSERT INTO sqlite_stat1 VALUES ('s', 'long', '40 1' || printf('%.70000c', ' '))",
                "UPDATE sqlite_stat1 SET stat = 40 WHERE idx = 'si'"
            ]) {
                await onEachEngine(craftImage(`${setup}; ANALYZE; ${extra}`), context, engineName, async ops => {
                    const { bridge, recorded } = bridgeFor(ops, 64 * 1024);
                    await bridge.deleteColumns('s', ['c']);
                    await ops.undoModification(recorded[0]);
                    assert.deepEqual(await statistics(ops), computed, extra);
                });
            }
        });
    }

    it('keeps the rows through a hot-exit round trip of the history', async () => {
        const engine = (await createDatabaseEngine({ content: craftImage(`${setup}; ANALYZE`), maxSize: 0, readOnlyMode: false })).operations as WasmDatabaseEngine;
        try {
            const before = await statistics(engine);
            const { bridge, recorded } = bridgeFor(engine);
            await bridge.deleteColumns('s', ['c']);
            const tracker = new ModificationTracker<LabeledModification>();
            tracker.record({ ...recorded[0], label: 'Delete Columns' } as LabeledModification);
            const restored = ModificationTracker.deserialize<LabeledModification>(tracker.serialize()).getUncommittedEntries()[0];
            await engine.undoModification(restored);
            assert.deepEqual(await statistics(engine), before);
        } finally {
            engine.shutdown();
        }
    });
});
