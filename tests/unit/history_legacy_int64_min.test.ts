import './vscode_mock_setup'; // Must be first

import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, it } from 'node:test';
import * as vscode from 'vscode';

import { createDatabaseEngine, WasmDatabaseEngine } from '../../src/core/sqlite-db';
import { createNativeDatabaseConnection, isNativeAvailable } from '../../src/nativeWorker';
import { encodePrimaryKeyRecordId } from '../../src/core/row-identity';
import type { DatabaseOperations } from '../../src/core/types';

// From SQLite 3.55 a column of INTEGER or NUMERIC affinity stores a REAL
// -2^63 as INTEGER -2^63, whenever its row is written. Earlier versions kept
// the REAL, so a file they wrote can hold it, and history read from that file
// meets the INTEGER once anything writes the row. Columns of other affinities
// keep the REAL, and their history stays exact.

const REAL_MIN = '-9223372036854775808.0';
const REAL_TEXT = '-9.2233720368547758e+18';
const INTEGER_TEXT = '-9223372036854775808';

const directories: string[] = [];
after(() => {
    for (const directory of directories) fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function scratch(): string {
    fs.mkdirSync('.tmp', { recursive: true });
    const directory = fs.mkdtempSync(path.resolve('.tmp/history-legacy-int64-min-'));
    directories.push(directory);
    return directory;
}

/**
 * The file an older SQLite wrote: the REAL is stored in columns without a
 * declared type, which keep it in every version, and the stored definitions
 * then give those columns their types, as the file would have had them.
 */
function legacyImage(): Uint8Array {
    const file = path.join(scratch(), 'legacy.db');
    // Defensive mode, on by default in later Node releases, refuses the edits of sqlite_schema below.
    const db = new DatabaseSync(file, { defensive: false });
    try {
        const legacyRows = [1, 2, 3, 4, 5, 6, 7, 8, 9].map(id => `(${id}, ${REAL_MIN}, ${REAL_MIN}, 'u${id}')`);
        db.exec(`
            CREATE TABLE t (id INTEGER PRIMARY KEY, i, n, u);
            INSERT INTO t VALUES ${legacyRows.join(', ')};
            CREATE TABLE k (a TEXT PRIMARY KEY, i, u) WITHOUT ROWID;
            INSERT INTO k VALUES ('p', ${REAL_MIN}, 'x'), ('q', ${REAL_MIN}, 'y'), ('r', ${REAL_MIN}, 'z');
            CREATE TABLE c (id INTEGER PRIMARY KEY, x, b, r);
            INSERT INTO c VALUES (1, ${REAL_MIN}, ${REAL_MIN}, ${REAL_MIN}), (2, ${REAL_MIN}, ${REAL_MIN}, ${REAL_MIN}),
                (3, ${REAL_MIN}, ${REAL_MIN}, ${REAL_MIN}), (4, ${REAL_MIN}, ${REAL_MIN}, ${REAL_MIN});
            CREATE TABLE s (id INTEGER PRIMARY KEY, x ANY) STRICT;
            INSERT INTO s VALUES (1, ${REAL_MIN});
        `);
        db.exec('PRAGMA writable_schema = ON');
        const define = db.prepare('UPDATE sqlite_schema SET sql = ? WHERE name = ?');
        define.run('CREATE TABLE t (id INTEGER PRIMARY KEY, i INTEGER, n NUMERIC, u)', 't');
        define.run('CREATE TABLE k (a TEXT PRIMARY KEY, i INTEGER, u) WITHOUT ROWID', 'k');
        define.run('CREATE TABLE c (id INTEGER PRIMARY KEY, x, b BLOB, r REAL)', 'c');
        db.exec('PRAGMA writable_schema = OFF');
    } finally {
        db.close();
    }
    return new Uint8Array(fs.readFileSync(file));
}

type Row = unknown[];

async function rows(ops: DatabaseOperations, sql: string): Promise<Row[]> {
    return (await ops.executeQuery(sql))[0]?.rows ?? [];
}

const readT = (ops: DatabaseOperations) => rows(ops, 'SELECT id, typeof(i), quote(i), typeof(n), quote(n), u FROM t ORDER BY id');
const readK = (ops: DatabaseOperations) => rows(ops, 'SELECT a, typeof(i), quote(i), u FROM k ORDER BY a');
const readC = (ops: DatabaseOperations) => rows(ops, 'SELECT id, typeof(x), quote(x), typeof(b), quote(b), typeof(r), quote(r) FROM c ORDER BY id');
const readS = (ops: DatabaseOperations) => rows(ops, 'SELECT id, typeof(x), quote(x) FROM s ORDER BY id');

const legacyT = (id: number): Row => [id, 'real', REAL_TEXT, 'real', REAL_TEXT, `u${id}`];
const writtenT = (id: number, u = `u${id}`): Row => [id, 'integer', INTEGER_TEXT, 'integer', INTEGER_TEXT, u];
const kId = (a: string) => encodePrimaryKeyRecordId([{ identifier: 'a', declaredType: 'TEXT', position: 1 }], [a]);
const tRow = async (ops: DatabaseOperations, id: number) => (await readT(ops)).find(row => row[0] === id);

async function assertLegacy(ops: DatabaseOperations): Promise<void> {
    assert.deepEqual(await readT(ops), [1, 2, 3, 4, 5, 6, 7, 8, 9].map(legacyT), 'the file holds the REAL');
    assert.deepEqual(await readK(ops), [['p', 'real', REAL_TEXT, 'x'], ['q', 'real', REAL_TEXT, 'y'], ['r', 'real', REAL_TEXT, 'z']]);
}

function cellEdit(targetTable: string, affectedCells: Awaited<ReturnType<NonNullable<DatabaseOperations['updateCellBatch']>>>) {
    return { modificationType: 'cell_update' as const, targetTable, description: 'Edit', affectedCells };
}

async function assertCellEdits(ops: DatabaseOperations): Promise<void> {
    await assertLegacy(ops);

    // One cell of one row.
    const one = cellEdit('t', await ops.updateCellBatch!('t', [{ rowId: 1, column: 'i', value: 5 }]));
    assert.deepEqual(await tRow(ops, 1), [1, 'integer', '5', 'integer', INTEGER_TEXT, 'u1']);
    await ops.undoModification(one);
    assert.deepEqual(await tRow(ops, 1), writtenT(1), 'undo of a one-cell edit');
    await ops.redoModification(one);
    assert.deepEqual(await tRow(ops, 1), [1, 'integer', '5', 'integer', INTEGER_TEXT, 'u1']);
    await ops.undoModification(one);
    assert.deepEqual(await tRow(ops, 1), writtenT(1), 'second undo of a one-cell edit');

    // Two rows in one entry.
    const two = cellEdit('t', await ops.updateCellBatch!('t', [
        { rowId: 2, column: 'n', value: 6 }, { rowId: 3, column: 'n', value: 6 }
    ]));
    await ops.undoModification(two);
    assert.deepEqual([await tRow(ops, 2), await tRow(ops, 3)], [writtenT(2), writtenT(3)], 'undo of a two-row edit');
    await ops.redoModification(two);
    assert.deepEqual((await tRow(ops, 3))?.slice(3, 5), ['integer', '6']);
    await ops.undoModification(two);
    assert.deepEqual([await tRow(ops, 2), await tRow(ops, 3)], [writtenT(2), writtenT(3)], 'second undo of a two-row edit');

    // The cell and another cell of its row in one entry.
    const pair = cellEdit('t', await ops.updateCellBatch!('t', [
        { rowId: 4, column: 'i', value: 7 }, { rowId: 4, column: 'u', value: 'w' }
    ]));
    await ops.undoModification(pair);
    assert.deepEqual(await tRow(ops, 4), writtenT(4), 'undo of an edit of the cell and its neighbour');
    await ops.redoModification(pair);
    await ops.undoModification(pair);
    assert.deepEqual(await tRow(ops, 4), writtenT(4));

    // Only another cell of the row: the write stores the INTEGER, and the row
    // comes back with it.
    const neighbour = cellEdit('t', await ops.updateCellBatch!('t', [{ rowId: 5, column: 'u', value: 'w' }]));
    assert.deepEqual(await tRow(ops, 5), writtenT(5, 'w'));
    await ops.undoModification(neighbour);
    assert.deepEqual(await tRow(ops, 5), writtenT(5), 'undo of an edit of another cell');
    await ops.redoModification(neighbour);
    await ops.undoModification(neighbour);
    assert.deepEqual(await tRow(ops, 5), writtenT(5));

    // Two rows of a WITHOUT ROWID table in one entry.
    const keyed = cellEdit('k', await ops.updateCellBatch!('k', [
        { rowId: kId('p'), column: 'i', value: 5 }, { rowId: kId('q'), column: 'i', value: 5 }
    ]));
    await ops.undoModification(keyed);
    assert.deepEqual(await readK(ops), [['p', 'integer', INTEGER_TEXT, 'x'], ['q', 'integer', INTEGER_TEXT, 'y'], ['r', 'real', REAL_TEXT, 'z']]);
    await ops.redoModification(keyed);
    await ops.undoModification(keyed);
    assert.deepEqual((await readK(ops)).slice(0, 2), [['p', 'integer', INTEGER_TEXT, 'x'], ['q', 'integer', INTEGER_TEXT, 'y']]);

    // Another value in the column is still a change made outside history.
    await ops.executeQuery('UPDATE t SET i = -9223372036854775807 WHERE id = 1');
    await assert.rejects(ops.redoModification(one), /Cell changed outside SQLite Explorer history/);
    assert.deepEqual((await tRow(ops, 1))?.slice(1, 3), ['integer', '-9223372036854775807']);
}

async function assertRowDeletes(ops: DatabaseOperations): Promise<void> {
    await assertLegacy(ops);
    const deletedRows = await ops.deleteRows('t', [6, 7]);
    const deletion = { modificationType: 'row_delete' as const, targetTable: 't', description: 'Delete', deletedRows };
    await ops.undoModification(deletion);
    assert.deepEqual([await tRow(ops, 6), await tRow(ops, 7)], [writtenT(6), writtenT(7)], 'undo of the delete');
    await ops.redoModification(deletion);
    assert.equal(await tRow(ops, 6), undefined, 'redo of the delete');
    assert.equal(await tRow(ops, 7), undefined);
    await ops.undoModification(deletion);
    assert.deepEqual([await tRow(ops, 6), await tRow(ops, 7)], [writtenT(6), writtenT(7)], 'second undo of the delete');

    // An edit of another cell of a restored row, undone, and the delete redone.
    const neighbour = cellEdit('t', await ops.updateCellBatch!('t', [{ rowId: 6, column: 'u', value: 'w' }]));
    await ops.undoModification(neighbour);
    await ops.redoModification(deletion);
    assert.equal(await tRow(ops, 6), undefined);
    await ops.undoModification(deletion);
    assert.deepEqual(await tRow(ops, 6), writtenT(6));

    const keyedRows = await ops.deleteRows('k', [kId('r')]);
    const keyed = { modificationType: 'row_delete' as const, targetTable: 'k', description: 'Delete', deletedRows: keyedRows };
    await ops.undoModification(keyed);
    assert.deepEqual((await readK(ops)).at(-1), ['r', 'integer', INTEGER_TEXT, 'z']);
    await ops.redoModification(keyed);
    assert.equal((await readK(ops)).length, 2);
    await ops.undoModification(keyed);
    assert.deepEqual((await readK(ops)).at(-1), ['r', 'integer', INTEGER_TEXT, 'z']);

    // Another value in the column is still a change made outside history.
    await ops.executeQuery('UPDATE t SET n = -9223372036854775807 WHERE id = 7');
    await assert.rejects(ops.redoModification(deletion), /Row changed outside SQLite Explorer history/);
    assert.deepEqual((await tRow(ops, 7))?.slice(3, 5), ['integer', '-9223372036854775807']);
}

/** Columns without INTEGER or NUMERIC affinity keep the REAL, and history tells it from the INTEGER. */
async function assertOtherColumnsExact(ops: DatabaseOperations): Promise<void> {
    const real = ['real', REAL_TEXT];
    assert.deepEqual(await readC(ops), [1, 2, 3, 4].map(id => [id, ...real, ...real, ...real]));
    assert.deepEqual(await readS(ops), [[1, ...real]]);

    for (const [table, column, read] of [['c', 'x', readC], ['c', 'b', readC], ['c', 'r', readC], ['s', 'x', readS]] as const) {
        const before = (await read(ops))[0];
        const edit = cellEdit(table, await ops.updateCellBatch!(table, [{ rowId: 1, column, value: 5 }]));
        await ops.undoModification(edit);
        assert.deepEqual((await read(ops))[0], before, `undo of an edit of ${table}.${column}`);
        if (column === 'r') continue; // REAL affinity cannot hold the INTEGER.
        await ops.executeQuery(`UPDATE ${table} SET ${column} = ${INTEGER_TEXT} WHERE id = 1`);
        await assert.rejects(ops.redoModification(edit), /Cell changed outside SQLite Explorer history/, `${table}.${column}`);
    }

    // Two rows in one entry.
    const two = cellEdit('c', await ops.updateCellBatch!('c', [
        { rowId: 3, column: 'x', value: 5 }, { rowId: 4, column: 'x', value: 5 }
    ]));
    await ops.undoModification(two);
    assert.deepEqual((await readC(ops)).slice(2), [3, 4].map(id => [id, ...real, ...real, ...real]));
    await ops.executeQuery(`UPDATE c SET x = ${INTEGER_TEXT} WHERE id = 4`);
    await assert.rejects(ops.redoModification(two), /Cell changed outside SQLite Explorer history/);
    assert.deepEqual((await readC(ops))[2], [3, ...real, ...real, ...real]);

    const deletedRows = await ops.deleteRows('c', [2]);
    const deletion = { modificationType: 'row_delete' as const, targetTable: 'c', description: 'Delete', deletedRows };
    await ops.undoModification(deletion);
    assert.deepEqual((await readC(ops))[1], [2, ...real, ...real, ...real]);
    await ops.executeQuery(`UPDATE c SET x = ${INTEGER_TEXT} WHERE id = 2`);
    await assert.rejects(ops.redoModification(deletion), /Row changed outside SQLite Explorer history/);
    assert.deepEqual((await readC(ops))[1], [2, 'integer', INTEGER_TEXT, ...real, ...real]);
}

const SCENARIOS = [
    ['restores an edited cell as INTEGER', assertCellEdits],
    ['restores a deleted row as INTEGER', assertRowDeletes],
    ['keeps the REAL exact in columns of other affinities', assertOtherColumnsExact]
] as const;

describe('history of a REAL -2^63 that an older SQLite stored in an INTEGER or NUMERIC column', () => {
    for (const [name, scenario] of SCENARIOS) {
        it(`${name} on WebAssembly`, async () => {
            const engine = (await createDatabaseEngine({ content: legacyImage(), maxSize: 0, readOnlyMode: false })).operations as WasmDatabaseEngine;
            try {
                await scenario(engine);
            } finally {
                engine.shutdown();
            }
        });

        it(`${name} on the paged WebAssembly engine`, async () => {
            const file = path.join(scratch(), 'paged.db');
            fs.writeFileSync(file, legacyImage());
            const opened = await createDatabaseEngine({
                content: null, filePath: file, maxSize: 0, pagedOpenThresholdBytes: 1024, allowPagedFallback: true, readOnlyMode: false
            });
            assert.equal(opened.storage, 'paged');
            try {
                await scenario(opened.operations as WasmDatabaseEngine);
            } finally {
                (opened.operations as WasmDatabaseEngine).shutdown();
            }
        });

        it(`${name} through the bundled native worker`, async (context) => {
            if (!await isNativeAvailable(process.cwd())) {
                if (process.env.FUZZ_EXPECT_TARGET) throw new Error(`Missing native runtime for ${process.env.FUZZ_EXPECT_TARGET}`);
                return context.skip('Bundled native runtime unavailable');
            }
            const file = path.join(scratch(), 'native.db');
            fs.writeFileSync(file, legacyImage());
            const native = await createNativeDatabaseConnection(vscode.Uri.file(process.cwd()));
            try {
                const { databaseOps } = await native.establishConnection(vscode.Uri.file(file), 'native.db', false);
                await scenario(databaseOps);
            } finally {
                native.workerMethods[Symbol.dispose]();
            }
        });
    }
});
