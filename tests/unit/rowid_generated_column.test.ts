import './vscode_mock_setup'; // Must be first

import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import * as vscode from 'vscode';

import { createDatabaseEngine, WasmDatabaseEngine } from '../../src/core/sqlite-db';
import { ROWID_TABLE_AUTHORITY_SQL } from '../../src/core/integer-utils';
import { isReadOnlyPrimaryKeyRecordId } from '../../src/core/row-identity';
import { HostBridge } from '../../src/hostBridge';
import { createNativeDatabaseConnection, isNativeAvailable, NativeWorkerProcess } from '../../src/nativeWorker';
import type { DatabaseOperations, ModificationEntry, RecordId } from '../../src/core/types';

/**
 * The name `rowid` in SQL means a declared column of that name before SQLite's
 * own row identity, whatever kind of column it is. Rows of such a table are
 * read-only on both engines, and an edit of one row changes one row.
 */

const SCHEMA = `
CREATE TABLE virtual_rowid (id INTEGER PRIMARY KEY, v TEXT, "rowid" INTEGER GENERATED ALWAYS AS (1) VIRTUAL);
CREATE TABLE stored_rowid (id INTEGER PRIMARY KEY, v TEXT, "RowID" INTEGER GENERATED ALWAYS AS (1) STORED);
CREATE TABLE own_rowid ("rowid" INTEGER PRIMARY KEY, v TEXT, twice INTEGER GENERATED ALWAYS AS (rowid * 2) VIRTUAL);
CREATE TABLE plain (id INTEGER PRIMARY KEY, v TEXT, twice INTEGER GENERATED ALWAYS AS (id * 2) VIRTUAL);
CREATE VIRTUAL TABLE words USING fts5(v);
INSERT INTO virtual_rowid (id, v) VALUES (1, 'a'), (2, 'b'), (3, 'c');
INSERT INTO stored_rowid (id, v) VALUES (1, 'a'), (2, 'b'), (3, 'c');
INSERT INTO own_rowid (rowid, v) VALUES (1, 'a'), (2, 'b'), (3, 'c');
INSERT INTO plain (id, v) VALUES (1, 'a'), (2, 'b'), (3, 'c');
INSERT INTO words (rowid, v) VALUES (1, 'a'), (2, 'b'), (3, 'c');`;
const SHADOWED = ['virtual_rowid', 'stored_rowid'];
const EDITABLE = ['own_rowid', 'plain', 'words'];
const UNTOUCHED = [['a'], ['b'], ['c']];

type Backend = 'wasm' | 'native';
interface Fixture { ops: DatabaseOperations; bridge: HostBridge; recorded: ModificationEntry[] }

async function withBackend(backend: Backend, action: (fixture: Fixture) => Promise<void>) {
    const wasm = (await createDatabaseEngine({ content: null, maxSize: 0, readOnlyMode: false })).operations as WasmDatabaseEngine;
    let native: Awaited<ReturnType<typeof createNativeDatabaseConnection>> | undefined;
    let directory: string | undefined;
    try {
        await wasm.executeQuery(SCHEMA);
        let ops: DatabaseOperations = wasm;
        if (backend === 'native') {
            fs.mkdirSync('.tmp', { recursive: true });
            directory = fs.mkdtempSync(path.resolve('.tmp/rowid-generated-'));
            const file = path.join(directory, 'fixture.db');
            fs.writeFileSync(file, await wasm.serializeDatabase());
            native = await createNativeDatabaseConnection(vscode.Uri.file(process.cwd()));
            ops = (await native.establishConnection(vscode.Uri.file(file), 'rowid-generated', false)).databaseOps;
        }
        const recorded: ModificationEntry[] = [];
        const document = {
            uri: vscode.Uri.file('/fixture/fixture.db'), isConnected: true, fileParts: { filename: 'fixture.db' },
            isReadOnlyMode: false, connectionGeneration: 1, databaseOperations: ops, undoMemoryLimitBytes: 64 * 1024 * 1024,
            recordExternalModification: (modification: ModificationEntry) => { recorded.push(modification); }
        };
        const bridge = new HostBridge({ webviews: new Map(), context: {}, isReadOnly: false } as never, document as never);
        await action({ ops, bridge, recorded });
    } finally {
        native?.workerMethods[Symbol.dispose]();
        wasm.shutdown();
        if (directory) fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
}

const values = async (ops: DatabaseOperations, table: string) =>
    (await ops.executeQuery(`SELECT v FROM "${table}" ORDER BY v`))[0].rows;

/** Answers the authority query as it would for a table whose schema another program changes right after it. */
function answerAuthority(backend: Backend, ops: DatabaseOperations, mock: { method: (...args: never[]) => unknown }) {
    const target = backend === 'wasm' ? ops : NativeWorkerProcess.prototype;
    const name = backend === 'wasm' ? 'executeQuery' : 'call';
    const original = (target as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>)[name];
    (mock.method as (...args: unknown[]) => unknown)(target, name, function (this: unknown, ...args: unknown[]) {
        const sql = backend === 'wasm' ? args[0] : (args[1] as unknown[] | undefined)?.[0];
        if (sql === ROWID_TABLE_AUTHORITY_SQL) {
            return Promise.resolve(backend === 'wasm' ? [{ headers: ['type'], rows: [['table']] }] : { columns: ['type'], values: [['table']] });
        }
        return original.apply(this, args);
    });
}

for (const backend of ['wasm', 'native'] as const) {
    describe(`a generated column named rowid (${backend})`, () => {
        const run = (name: string, action: (fixture: Fixture, mock: never) => Promise<void>) => it(name, async context => {
            if (backend === 'native' && !await isNativeAvailable(process.cwd())) return context.skip('Bundled native runtime unavailable');
            await withBackend(backend, fixture => action(fixture, context.mock as never));
        });

        run('makes the rows read-only, and refuses an edit without changing a row', async ({ ops, bridge, recorded }) => {
            for (const table of SHADOWED) {
                const page = await ops.fetchTableData(table, { columns: ['rowid', 'id', 'v'], limit: 10, offset: 0 });
                assert.deepEqual(page.rows.map(row => isReadOnlyPrimaryKeyRecordId(row[0] as RecordId)), [true, true, true], table);
                assert.deepEqual(page.rows.map(row => row.slice(1)), [[1, 'a'], [2, 'b'], [3, 'c']]);
                await assert.rejects(bridge.updateCell(table, 1, 'v', 'edited'), /declared.*rowid.*identity/i, table);
                await assert.rejects(ops.updateCellBatch(table, [{ rowId: 1, column: 'v', value: 'edited' }]), /declared.*rowid.*identity/i, table);
                await assert.rejects(ops.deleteRows(table, [1]), /declared.*rowid.*identity/i, table);
                assert.deepEqual(await values(ops, table), UNTOUCHED, table);
            }
            assert.equal(recorded.length, 0);
        });

        run('leaves other tables editable, and an edit changes its own row only', async ({ ops, bridge, recorded }) => {
            for (const table of EDITABLE) {
                await bridge.updateCell(table, 2, 'v', 'edited');
                assert.deepEqual(await values(ops, table), [['a'], ['c'], ['edited']], table);
                await ops.undoModification(recorded.at(-1)!);
                assert.deepEqual(await values(ops, table), UNTOUCHED, table);
                await ops.updateCellBatch(table, [
                    { rowId: 1, column: 'v', value: 'x' }, { rowId: 3, column: 'v', value: 'z' }
                ]);
                assert.deepEqual(await values(ops, table), [['b'], ['x'], ['z']], table);
            }
        });

        run('keeps no edit whose UPDATE changes more than its one row', async ({ ops, bridge, recorded }, mock) => {
            answerAuthority(backend, ops, mock);
            for (const table of SHADOWED) {
                await assert.rejects(bridge.updateCell(table, 1, 'v', 'edited'), /changed 3 rows, not one|expected 1 changed row/, table);
                await assert.rejects(ops.updateCellBatch(table, [{ rowId: 1, column: 'v', value: 'edited' }]), /changed 3 rows, not one|expected 1 changed row/, table);
                assert.deepEqual(await values(ops, table), UNTOUCHED, table);
            }
            assert.equal(recorded.length, 0);
            // The rolled-back edits left no transaction open.
            await ops.executeQuery('BEGIN');
            await ops.executeQuery('ROLLBACK');
        });
    });
}
