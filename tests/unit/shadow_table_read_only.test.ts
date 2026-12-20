import './vscode_mock_setup'; // Must be first

import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, it, mock } from 'node:test';
import * as vscode from 'vscode';

import { createDatabaseEngine, WasmDatabaseEngine } from '../../src/core/sqlite-db';
import { createNativeDatabaseConnection, isNativeAvailable } from '../../src/nativeWorker';
import { HostBridge } from '../../src/hostBridge';
import { SQLiteFileSystemProvider } from '../../src/virtualFileSystem';
import { DocumentRegistry } from '../../src/documentRegistry';
import type { DatabaseOperations, ModificationEntry } from '../../src/core/types';

/**
 * A virtual table keeps its shadow tables' rows; a change made to them
 * directly leaves its index out of step with them. The grid, the cell editors
 * and the bridge leave them as they are and say why. The SQL editor still
 * changes them.
 */

const SCHEMA = `
    CREATE TABLE plain(id INTEGER PRIMARY KEY, a);
    INSERT INTO plain VALUES (1, 'before');
    CREATE TABLE wr(k TEXT PRIMARY KEY, v) WITHOUT ROWID;
    CREATE VIRTUAL TABLE search USING fts5(body);
    INSERT INTO search VALUES ('hello search');
    CREATE VIRTUAL TABLE boxes USING rtree(id, minx, maxx);
    INSERT INTO boxes VALUES (1, 0, 1);
    CREATE VIRTUAL TABLE notes USING fts4(body);
    INSERT INTO notes(docid, body) VALUES (1, 'hello notes');
    -- Ordinary tables with names a shadow table could have.
    CREATE TABLE plain_content(id INTEGER PRIMARY KEY, a);
    INSERT INTO plain_content VALUES (1, 'x');
    CREATE TABLE boxes_content(id INTEGER PRIMARY KEY, a);
    INSERT INTO boxes_content VALUES (1, 'y');
`;

const ORDINARY = ['plain', 'wr', 'plain_content', 'boxes_content', 'search', 'boxes', 'notes'];

/** The file every arm opens, written by the WebAssembly build, which has FTS4. */
async function image(extraSql = ''): Promise<Uint8Array> {
    const engine = (await createDatabaseEngine({ content: null, maxSize: 0, readOnlyMode: false })).operations as WasmDatabaseEngine;
    try {
        await engine.executeQuery(SCHEMA + extraSql);
        return await engine.serializeDatabase();
    } finally {
        engine.shutdown();
    }
}

/** The tables SQLite itself lists as shadow tables where every module is there. */
async function shadowTablesWithEveryModule(content: Uint8Array): Promise<string[]> {
    return withWasm(content, async ops => (
        (await ops.executeQuery(
            "SELECT name FROM pragma_table_list WHERE schema = 'main' AND type = 'shadow' ORDER BY name"
        ))[0].rows.map(row => String(row[0]))
    ));
}

async function withWasm<T>(content: Uint8Array, work: (ops: DatabaseOperations) => Promise<T>): Promise<T> {
    const engine = (await createDatabaseEngine({ content, maxSize: 0, readOnlyMode: false })).operations as WasmDatabaseEngine;
    try {
        return await work(engine);
    } finally {
        engine.shutdown();
    }
}

async function withNative<T>(content: Uint8Array, work: (ops: DatabaseOperations) => Promise<T>): Promise<T> {
    fs.mkdirSync('.tmp', { recursive: true });
    const directory = fs.mkdtempSync(path.resolve('.tmp/shadow-tables-'));
    const file = path.join(directory, 'fixture.db');
    fs.writeFileSync(file, content);
    const native = await createNativeDatabaseConnection(vscode.Uri.file(process.cwd()));
    try {
        const { databaseOps } = await native.establishConnection(vscode.Uri.file(file), 'shadow-tables', false);
        return await work(databaseOps);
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

const ENGINES: Array<[string, typeof withWasm, boolean]> = [
    ['WebAssembly', withWasm, false],
    ['native', withNative, true]
];

async function readOnlyReasons(ops: DatabaseOperations): Promise<Map<string, string>> {
    const schema = await ops.fetchSchema();
    return new Map(schema.tables.flatMap(table => (
        table.readOnlyReason === undefined ? [] : [[table.identifier, table.readOnlyReason] as [string, string]]
    )));
}

function bridgeFor(ops: DatabaseOperations) {
    const recorded: ModificationEntry[] = [];
    const document = {
        uri: vscode.Uri.file('/fixture/fixture.db'), isConnected: true, fileParts: { filename: 'fixture.db' },
        isReadOnlyMode: false, connectionGeneration: 1, databaseOperations: ops, undoMemoryLimitBytes: 64 * 1024 * 1024,
        recordExternalModification: (modification: ModificationEntry) => { recorded.push(modification); }
    };
    return { bridge: new HostBridge({ webviews: new Map(), context: {}, isReadOnly: false } as never, document as never), recorded };
}

async function cells(ops: DatabaseOperations, table: string): Promise<unknown[][]> {
    return (await ops.executeQuery(`SELECT * FROM "${table}" ORDER BY rowid`))[0]?.rows ?? [];
}

describe('shadow tables in the schema', () => {
    for (const [engineName, withEngine, native] of ENGINES) {
        it(`carry the virtual table's reason on ${engineName}, as SQLite names them where every module is there`, async context => {
            if (native && !(await nativeOrSkip(context))) return;
            const content = await image();
            const expected = await shadowTablesWithEveryModule(content);
            for (const table of ['search_content', 'search_data', 'boxes_node', 'notes_content', 'notes_segdir']) {
                assert.ok(expected.includes(table), `${table} is a shadow table`);
            }
            const reasons = await withEngine(content, readOnlyReasons);
            assert.deepEqual([...reasons.keys()].sort(), expected);
            for (const [table, reason] of reasons) {
                const owner = table.slice(0, table.lastIndexOf('_'));
                assert.equal(reason, `${table} is kept by the virtual table ${owner}. Change ${owner} instead.`);
            }
            for (const table of ORDINARY) assert.equal(reasons.has(table), false, table);
        });
    }

    it('marks every table named like an FTS3/FTS4 shadow table on native when the module check cannot answer', async context => {
        if (!(await nativeOrSkip(context))) return;
        // A virtual table named longer than the module check reads leaves it without an answer.
        const long = 'n'.repeat(1100);
        const content = await image(`CREATE VIRTUAL TABLE ${long} USING fts4(body);`);
        const reasons = await withNative(content, readOnlyReasons);
        for (const table of [`${long}_content`, 'notes_content', 'boxes_content']) {
            assert.ok(reasons.has(table), table);
        }
        for (const table of ['plain', 'plain_content', 'wr']) assert.equal(reasons.has(table), false, table);
    });
});

describe('the bridge leaves shadow tables as they are', () => {
    for (const [engineName, withEngine, native] of ENGINES) {
        for (const [table, column] of [['search_content', 'c0'], ['notes_content', 'c0body']] as const) {
            it(`refuses each grid change to ${table} on ${engineName}, and the SQL editor still changes it`, async context => {
                if (native && !(await nativeOrSkip(context))) return;
                await withEngine(await image(), async ops => {
                    const { bridge, recorded } = bridgeFor(ops);
                    const before = await cells(ops, table);
                    const owner = table.slice(0, table.lastIndexOf('_'));
                    const reason = (error: Error) => error.message === `${table} is kept by the virtual table ${owner}. Change ${owner} instead.`;
                    await assert.rejects(bridge.updateCell(table, 1, column, 'grid'), reason);
                    await assert.rejects(bridge.insertRow(table, { [column]: 'grid' }), reason);
                    await assert.rejects(bridge.deleteRows(table, [1]), reason);
                    await assert.rejects(bridge.updateCellBatch(table, [{ rowId: 1, column, value: 'grid' }], 'Batch'), reason);
                    await assert.rejects(bridge.addColumn(table, 'extra', 'TEXT'), reason);
                    await assert.rejects(bridge.deleteColumns(table, [column]), reason);
                    assert.equal(recorded.length, 0);
                    assert.deepEqual(await cells(ops, table), before);

                    await ops.executeQuery(`UPDATE "${table}" SET "${column}" = 'console' WHERE rowid = 1`);
                    assert.deepEqual((await ops.executeQuery(`SELECT "${column}" FROM "${table}" WHERE rowid = 1`))[0].rows, [['console']]);
                });
            });
        }

        it(`changes ordinary tables, also one named like a shadow table, on ${engineName}`, async context => {
            if (native && !(await nativeOrSkip(context))) return;
            await withEngine(await image(), async ops => {
                const { bridge, recorded } = bridgeFor(ops);
                await bridge.updateCell('plain', 1, 'a', 'after');
                await bridge.updateCell('boxes_content', 1, 'a', 'after');
                await bridge.updateCell('plain_content', 1, 'a', 'after');
                assert.equal(recorded.length, 3);
                for (const table of ['plain', 'boxes_content', 'plain_content']) {
                    assert.deepEqual(await cells(ops, table), [[1, 'after']], table);
                }
            });
        });
    }
});

describe('cell editors of shadow tables', () => {
    afterEach(() => {
        DocumentRegistry.clear();
        mock.restoreAll();
    });

    for (const [engineName, withEngine, native] of ENGINES) {
        it(`open read-only and refuse a write on ${engineName}; an ordinary table's stay writable`, async context => {
            if (native && !(await nativeOrSkip(context))) return;
            await withEngine(await image(), async ops => {
                const key = `shadow-cells-${engineName}`;
                const recorded: unknown[] = [];
                DocumentRegistry.set(key, {
                    databaseOperations: ops,
                    connectionGeneration: 0,
                    isReadOnlyMode: false,
                    recordExternalModification: (modification: unknown) => { recorded.push(modification); },
                    onDidChangeContent: () => ({ dispose() {} }),
                    onDidDispose: () => ({ dispose() {} })
                } as never);
                const provider = new SQLiteFileSystemProvider();
                const uri = (table: string, column: string) => vscode.Uri.from({
                    scheme: 'sqlite-explorer', path: `/${key}/${table}/-/1/${column}.txt`
                });

                const noPermissions = mock.method(vscode.FileSystemError, 'NoPermissions');
                for (const [table, column, owner] of [['search_content', 'c0', 'search'], ['notes_content', 'c0body', 'notes']]) {
                    const reason = `${table} is kept by the virtual table ${owner}. Change ${owner} instead.`;
                    assert.equal((await provider.stat(uri(table, column))).permissions, vscode.FilePermission.Readonly, table);
                    await assert.rejects(
                        provider.writeFile(uri(table, column), new TextEncoder().encode('tab'), { create: false, overwrite: true }),
                        (error: Error) => error.message === reason
                    );
                    assert.ok(noPermissions.mock.calls.some(call => call.arguments[0] === reason), table);
                }
                assert.equal(recorded.length, 0);

                assert.equal((await provider.stat(uri('plain', 'a'))).permissions, undefined);
                await provider.writeFile(uri('plain', 'a'), new TextEncoder().encode('tab'), { create: false, overwrite: true });
                assert.equal(recorded.length, 1);
                assert.deepEqual(await cells(ops, 'plain'), [[1, 'tab']]);
            });
        });
    }
});
