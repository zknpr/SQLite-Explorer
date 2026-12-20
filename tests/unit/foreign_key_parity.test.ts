import './vscode_mock_setup';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import { createDatabaseEngine, WasmDatabaseEngine } from '../../src/core/sqlite-db';
import { createNativeDatabaseConnection, isNativeAvailable } from '../../src/nativeWorker';
import { HostBridge } from '../../src/hostBridge';
import { importRowsAtomically } from '../../src/core/bulk-import';
import type { DatabaseOperations, ModificationEntry, RecordId } from '../../src/core/types';

// Both engines enforce foreign keys from the open and give the same answer to
// every edit: one that breaks a key fails and changes nothing, a delete is
// kept only where no foreign-key action changed another row, and no refusal
// leaves a transaction open.

const SCHEMA = `
CREATE TABLE p (id INTEGER PRIMARY KEY, code TEXT UNIQUE, note TEXT);
CREATE TABLE cascade_child (id INTEGER PRIMARY KEY, code TEXT REFERENCES p(code) ON DELETE CASCADE ON UPDATE CASCADE, extra TEXT);
CREATE TABLE null_child (id INTEGER PRIMARY KEY, code TEXT REFERENCES p(code) ON DELETE SET NULL ON UPDATE SET NULL);
CREATE TABLE restrict_child (id INTEGER PRIMARY KEY, code TEXT REFERENCES p(code) ON DELETE RESTRICT ON UPDATE RESTRICT);
CREATE TABLE deferred_child (id INTEGER PRIMARY KEY, code TEXT REFERENCES p(code) DEFERRABLE INITIALLY DEFERRED);
INSERT INTO p VALUES (1, 'c', 'n1'), (2, 'n', 'n2'), (3, 'r', 'n3'), (4, 'd', 'n4'), (5, 'free', 'n5');
INSERT INTO cascade_child VALUES (10, 'c', 'x');
INSERT INTO null_child VALUES (20, 'n');
INSERT INTO restrict_child VALUES (30, 'r');
INSERT INTO deferred_child VALUES (40, 'd');
`;
const KEY_FAILED = /FOREIGN KEY constraint failed/;
const ACTION_REFUSED = /has dependent rows that a foreign-key action would delete or change\. Delete those rows first, or turn off Foreign Keys in Settings/;
const UPDATE_REFUSED = /has dependent rows that a foreign-key action would change\. Change those rows first, or turn off Foreign Keys in Settings/;

type Backend = 'wasm' | 'native';
interface Fixture {
    ops: DatabaseOperations;
    bridge: HostBridge;
    recorded: ModificationEntry[];
}

async function withBackend(backend: Backend, setup: string, action: (fixture: Fixture) => Promise<void>) {
    const wasm = (await createDatabaseEngine({ content: null, maxSize: 0, readOnlyMode: false })).operations as WasmDatabaseEngine;
    let native: Awaited<ReturnType<typeof createNativeDatabaseConnection>> | undefined;
    let directory: string | undefined;
    try {
        await wasm.executeQuery(setup);
        let ops: DatabaseOperations = wasm;
        if (backend === 'native') {
            fs.mkdirSync('.tmp', { recursive: true });
            directory = fs.mkdtempSync(path.resolve('.tmp/foreign-keys-'));
            const file = path.join(directory, 'fixture.db');
            fs.writeFileSync(file, await wasm.serializeDatabase());
            native = await createNativeDatabaseConnection(vscode.Uri.file(process.cwd()));
            ops = (await native.establishConnection(vscode.Uri.file(file), 'foreign-keys', false)).databaseOps;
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

async function contents(ops: DatabaseOperations): Promise<Record<string, unknown[][]>> {
    const tables = (await ops.executeQuery(
        "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite%' ORDER BY name"
    ))[0]?.rows.map(row => String(row[0])) ?? [];
    const result: Record<string, unknown[][]> = {};
    for (const table of tables) {
        result[table] = (await ops.executeQuery(`SELECT * FROM "${table}" ORDER BY 1`))[0]?.rows ?? [];
    }
    return result;
}

async function foreignKeys(ops: DatabaseOperations): Promise<number> {
    return Number((await ops.executeQuery('PRAGMA foreign_keys'))[0]?.rows[0]?.[0]);
}

/** A refused edit must not leave its transaction open: BEGIN fails inside one. */
async function assertNoOpenTransaction(ops: DatabaseOperations) {
    await ops.executeQuery('BEGIN');
    await ops.executeQuery('ROLLBACK');
}

async function assertRefusedAndUnchanged(ops: DatabaseOperations, edit: () => Promise<unknown>, message: RegExp) {
    const before = await contents(ops);
    await assert.rejects(edit(), message);
    assert.deepEqual(await contents(ops), before);
    await assertNoOpenTransaction(ops);
}

/** Deletes the rows through the bridge, then undoes, redoes and undoes the entry; each step must give the contents exactly. */
async function assertKeptExactly(ops: DatabaseOperations, bridge: HostBridge, recorded: ModificationEntry[], table: string, rowIds: RecordId[]) {
    const before = await contents(ops);
    const count = recorded.length;
    await bridge.deleteRows(table, rowIds);
    assert.equal(recorded.length, count + 1);
    const entry = recorded[count];
    const deleted = await contents(ops);
    await ops.undoModification(entry);
    assert.deepEqual(await contents(ops), before);
    await ops.redoModification(entry);
    assert.deepEqual(await contents(ops), deleted);
    await ops.undoModification(entry);
    assert.deepEqual(await contents(ops), before);
    await assertNoOpenTransaction(ops);
    return deleted;
}

/** Undoes, redoes and undoes the entry; each step must give the contents exactly. */
async function assertHistoryExact(ops: DatabaseOperations, entry: ModificationEntry, before: unknown, after: unknown) {
    await ops.undoModification(entry);
    assert.deepEqual(await contents(ops), before);
    await ops.redoModification(entry);
    assert.deepEqual(await contents(ops), after);
    await ops.undoModification(entry);
    assert.deepEqual(await contents(ops), before);
    await assertNoOpenTransaction(ops);
}

async function nativeOrSkip(backend: Backend, context: { skip: (message: string) => void }): Promise<boolean> {
    if (backend === 'wasm' || await isNativeAvailable(process.cwd())) return true;
    context.skip('Bundled native runtime unavailable');
    return false;
}

/** A parent and a child whose key takes the given ON DELETE action. Row 1 has a child, row 2 none. */
function actionSchema(action: string, withoutRowId = false) {
    return `
CREATE TABLE par (id INTEGER PRIMARY KEY, v TEXT)${withoutRowId ? ' WITHOUT ROWID' : ''};
CREATE TABLE kid (id INTEGER PRIMARY KEY, pid INTEGER DEFAULT 9 REFERENCES par(id) ON DELETE ${action});
INSERT INTO par VALUES (1, 'parent'), (2, 'childless'), (9, 'default');
INSERT INTO kid VALUES (10, 1);
`;
}

/**
 * A parent and a child whose key takes the given ON UPDATE action. Row 1 has a
 * child, rows 2 and 3 none; row 3's code is the child's default.
 */
function childKeySchema(action: string, withoutRowId = false) {
    return `
CREATE TABLE par (id INTEGER PRIMARY KEY, code TEXT UNIQUE)${withoutRowId ? ' WITHOUT ROWID' : ''};
CREATE TABLE kid (id INTEGER PRIMARY KEY, code TEXT DEFAULT 'z' REFERENCES par(code) ON UPDATE ${action});
INSERT INTO par VALUES (1, 'a'), (2, 'b'), (3, 'z');
INSERT INTO kid VALUES (10, 'a');
`;
}

/** A parent and a child whose key takes the given ON UPDATE action. Row 1 has a child. */
function updateSchema(action: string) {
    return `
CREATE TABLE par (id INTEGER PRIMARY KEY, code TEXT UNIQUE);
CREATE TABLE kid (id INTEGER PRIMARY KEY, code TEXT REFERENCES par(code) ON UPDATE ${action});
INSERT INTO par VALUES (1, 'a'), (2, 'b');
INSERT INTO kid VALUES (10, 'a');
`;
}

/** The record identity the grid holds for each row of a table, by its first column. */
async function identities(ops: DatabaseOperations, table: string): Promise<Map<unknown, RecordId>> {
    const page = await ops.fetchTableData(table, { columns: ['rowid', 'id'], limit: 100, offset: 0 });
    return new Map(page.rows.map(row => [Number(row[1]), row[0] as RecordId]));
}

const ACTIONS: Array<[string, RegExp]> = [
    ['CASCADE', ACTION_REFUSED],
    ['SET NULL', ACTION_REFUSED],
    ['SET DEFAULT', ACTION_REFUSED],
    ['RESTRICT', KEY_FAILED],
    ['NO ACTION', KEY_FAILED]
];

for (const backend of ['wasm', 'native'] as const) {
    describe(`foreign keys on ${backend}`, () => {
        it('are enforced from the open', async (context) => {
            if (!await nativeOrSkip(backend, context)) return;
            await withBackend(backend, SCHEMA, async ({ ops }) => {
                assert.equal(await foreignKeys(ops), 1);
                const options = ((await ops.executeQuery('PRAGMA compile_options'))[0]?.rows ?? []).map(row => row[0]);
                assert.ok(options.includes('DEFAULT_FOREIGN_KEYS'), String(options));
            });
        });

        it('an inserted row whose key has no parent fails and changes nothing', async (context) => {
            if (!await nativeOrSkip(backend, context)) return;
            await withBackend(backend, SCHEMA, async ({ ops, bridge }) => {
                await assertRefusedAndUnchanged(ops, () => bridge.insertRow('restrict_child', { id: 31, code: 'missing' }), KEY_FAILED);
                await assertRefusedAndUnchanged(ops, () => bridge.insertRow('cascade_child', { id: 11, code: 'missing' }), KEY_FAILED);
                await assertRefusedAndUnchanged(ops, () => bridge.insertRow('deferred_child', { id: 41, code: 'missing' }), KEY_FAILED);
                // A row whose parent exists, and a NULL key, are kept (control).
                await bridge.insertRow('restrict_child', { id: 32, code: 'r' });
                await bridge.insertRow('deferred_child', { id: 42, code: null });
                assert.deepEqual((await contents(ops)).restrict_child, [[30, 'r'], [32, 'r']]);
            });
        });

        it('a child key edited to a missing parent fails and changes nothing', async (context) => {
            if (!await nativeOrSkip(backend, context)) return;
            await withBackend(backend, SCHEMA, async ({ ops, bridge }) => {
                await assertRefusedAndUnchanged(ops, () => bridge.updateCell('restrict_child', 30, 'code', 'missing'), KEY_FAILED);
                await assertRefusedAndUnchanged(ops, () => bridge.updateCell('deferred_child', 40, 'code', 'missing'), KEY_FAILED);
                await assertRefusedAndUnchanged(ops, () => ops.updateCellBatch('null_child', [
                    { rowId: 20, column: 'code', value: 'missing' }
                ]), KEY_FAILED);
                await bridge.updateCell('restrict_child', 30, 'code', 'c');
                assert.deepEqual((await contents(ops)).restrict_child, [[30, 'c']]);
            });
        });

        it('an import with a row whose key has no parent fails as a whole', async (context) => {
            if (!await nativeOrSkip(backend, context)) return;
            await withBackend(backend, SCHEMA, async ({ ops }) => {
                for (const table of ['restrict_child', 'deferred_child']) {
                    await assertRefusedAndUnchanged(ops, () => importRowsAtomically(
                        ops, table, [{ id: 50, code: 'r' }, { id: 51, code: 'missing' }], 1 << 20
                    ), KEY_FAILED);
                }
                await importRowsAtomically(ops, 'restrict_child', [{ id: 50, code: 'r' }, { id: 51, code: 'c' }], 1 << 20);
                assert.deepEqual((await contents(ops)).restrict_child, [[30, 'r'], [50, 'r'], [51, 'c']]);
            });
        });

        it('a parent key edit cascades to its children, and undo and redo carry them', async (context) => {
            if (!await nativeOrSkip(backend, context)) return;
            await withBackend(backend, updateSchema('CASCADE'), async ({ ops, bridge, recorded }) => {
                const before = await contents(ops);
                await bridge.updateCell('par', 1, 'code', 'a2');
                assert.deepEqual((await contents(ops)).kid, [[10, 'a2']]);
                await ops.undoModification(recorded[0]);
                assert.deepEqual(await contents(ops), before);
                await ops.redoModification(recorded[0]);
                assert.deepEqual((await contents(ops)).kid, [[10, 'a2']]);
            });
        });

        for (const [action, refusal] of [
            ['SET NULL', UPDATE_REFUSED],
            ['RESTRICT', KEY_FAILED],
            ['NO ACTION DEFERRABLE INITIALLY DEFERRED', KEY_FAILED]
        ] as Array<[string, RegExp]>) {
            it(`a parent key edit under ON UPDATE ${action} with a dependent row fails and changes nothing`, async (context) => {
                if (!await nativeOrSkip(backend, context)) return;
                await withBackend(backend, updateSchema(action), async ({ ops, bridge }) => {
                    await assertRefusedAndUnchanged(ops, () => bridge.updateCell('par', 1, 'code', 'a2'), refusal);
                });
            });
        }

        for (const withoutRowId of [false, true]) {
            for (const action of ['SET NULL', 'SET DEFAULT']) {
                const shape = withoutRowId ? 'WITHOUT ROWID parent' : 'rowid parent';
                it(`ON UPDATE ${action}, ${shape}: a key edit of rows without dependent rows is kept, and undo and redo give the contents exactly`, async (context) => {
                    if (!await nativeOrSkip(backend, context)) return;
                    await withBackend(backend, childKeySchema(action, withoutRowId), async ({ ops, bridge, recorded }) => {
                        const ids = await identities(ops, 'par');
                        const before = await contents(ops);
                        await bridge.updateCell('par', ids.get(2)!, 'code', 'b2');
                        const edited = await contents(ops);
                        assert.deepEqual(edited, { ...before, par: [[1, 'a'], [2, 'b2'], [3, 'z']] });
                        await assertHistoryExact(ops, recorded[recorded.length - 1], before, edited);
                        await bridge.updateCellBatch('par', [
                            { rowId: ids.get(2)!, column: 'code', value: 'b3' },
                            { rowId: ids.get(3)!, column: 'code', value: 'z3' }
                        ], 'edit');
                        const batch = await contents(ops);
                        assert.deepEqual(batch, { ...before, par: [[1, 'a'], [2, 'b3'], [3, 'z3']] });
                        await assertHistoryExact(ops, recorded[recorded.length - 1], before, batch);
                    });
                });

                it(`ON UPDATE ${action}, ${shape}: a key edit of a row with a dependent row, alone or with a childless one, is refused as a whole`, async (context) => {
                    if (!await nativeOrSkip(backend, context)) return;
                    await withBackend(backend, childKeySchema(action, withoutRowId), async ({ ops, bridge }) => {
                        const ids = await identities(ops, 'par');
                        await assertRefusedAndUnchanged(ops, () => bridge.updateCell('par', ids.get(1)!, 'code', 'a2'), UPDATE_REFUSED);
                        // A cell editor tab writes through the engine's own single-cell edit.
                        await assertRefusedAndUnchanged(ops, () => ops.updateCell('par', ids.get(1)!, 'code', 'a2'), UPDATE_REFUSED);
                        await assertRefusedAndUnchanged(ops, () => bridge.updateCellBatch('par', [
                            { rowId: ids.get(2)!, column: 'code', value: 'b2' },
                            { rowId: ids.get(1)!, column: 'code', value: 'a2' }
                        ], 'edit'), UPDATE_REFUSED);
                    });
                });

                it(`ON UPDATE ${action}, ${shape}: an undo that would change a dependent row added since is refused and changes nothing`, async (context) => {
                    if (!await nativeOrSkip(backend, context)) return;
                    await withBackend(backend, childKeySchema(action, withoutRowId), async ({ ops, bridge, recorded }) => {
                        const ids = await identities(ops, 'par');
                        const before = await contents(ops);
                        await bridge.updateCell('par', ids.get(2)!, 'code', 'b2');
                        const single = recorded[recorded.length - 1];
                        await ops.executeQuery("INSERT INTO kid VALUES (11, 'b2')");
                        await assertRefusedAndUnchanged(ops, () => ops.undoModification(single), UPDATE_REFUSED);
                        // Without the dependent row the same undo goes through.
                        await ops.executeQuery('DELETE FROM kid WHERE id = 11');
                        await ops.undoModification(single);
                        assert.deepEqual(await contents(ops), before);

                        await bridge.updateCellBatch('par', [
                            { rowId: ids.get(2)!, column: 'code', value: 'b5' },
                            { rowId: ids.get(3)!, column: 'code', value: 'z3' }
                        ], 'edit');
                        const batch = recorded[recorded.length - 1];
                        await ops.executeQuery("INSERT INTO kid VALUES (12, 'z3')");
                        await assertRefusedAndUnchanged(ops, () => ops.undoModification(batch), UPDATE_REFUSED);
                        await ops.executeQuery('DELETE FROM kid WHERE id = 12');
                        await ops.undoModification(batch);
                        assert.deepEqual(await contents(ops), before);
                    });
                });
            }

            it(`ON UPDATE CASCADE beside SET NULL, ${withoutRowId ? 'WITHOUT ROWID parent' : 'rowid parent'}: a key edit is refused even where no row depends on it`, async (context) => {
                if (!await nativeOrSkip(backend, context)) return;
                const setup = `
CREATE TABLE par (id INTEGER PRIMARY KEY, code TEXT UNIQUE)${withoutRowId ? ' WITHOUT ROWID' : ''};
CREATE TABLE nulled (id INTEGER PRIMARY KEY, code TEXT REFERENCES par(code) ON UPDATE SET NULL);
CREATE TABLE moved (id INTEGER PRIMARY KEY, code TEXT REFERENCES par(code) ON UPDATE CASCADE);
INSERT INTO par VALUES (1, 'a'), (2, 'b');
`;
                await withBackend(backend, setup, async ({ ops, bridge }) => {
                    const ids = await identities(ops, 'par');
                    await assertRefusedAndUnchanged(ops, () => bridge.updateCell('par', ids.get(2)!, 'code', 'b2'), /mutating foreign-key UPDATE action/);
                });
            });
        }

        for (const withoutRowId of [false, true]) {
            for (const action of ['SET NULL', 'SET DEFAULT']) {
                const shape = withoutRowId ? 'WITHOUT ROWID parent' : 'rowid parent';
                it(`ON UPDATE ${action}, ${shape}: a primary key edit is kept without dependent rows and refused with one`, async (context) => {
                    if (!await nativeOrSkip(backend, context)) return;
                    const setup = `
CREATE TABLE par (id INTEGER PRIMARY KEY, v TEXT)${withoutRowId ? ' WITHOUT ROWID' : ''};
CREATE TABLE kid (id INTEGER PRIMARY KEY, pid INTEGER DEFAULT 9 REFERENCES par(id) ON UPDATE ${action});
INSERT INTO par VALUES (1, 'parent'), (2, 'childless'), (3, 'childless'), (9, 'default');
INSERT INTO kid VALUES (10, 1);
`;
                    await withBackend(backend, setup, async ({ ops, bridge, recorded }) => {
                        const ids = await identities(ops, 'par');
                        const before = await contents(ops);
                        await bridge.updateCell('par', ids.get(2)!, 'id', 20);
                        const edited = await contents(ops);
                        assert.deepEqual(edited, { ...before, par: [[1, 'parent'], [3, 'childless'], [9, 'default'], [20, 'childless']] });
                        await assertHistoryExact(ops, recorded[recorded.length - 1], before, edited);
                        await bridge.updateCellBatch('par', [
                            { rowId: ids.get(2)!, column: 'id', value: 21 },
                            { rowId: ids.get(3)!, column: 'id', value: 31 }
                        ], 'edit');
                        const batch = await contents(ops);
                        assert.deepEqual(batch, { ...before, par: [[1, 'parent'], [9, 'default'], [21, 'childless'], [31, 'childless']] });
                        await assertHistoryExact(ops, recorded[recorded.length - 1], before, batch);
                        await assertRefusedAndUnchanged(ops, () => bridge.updateCell('par', ids.get(1)!, 'id', 11), UPDATE_REFUSED);
                        await assertRefusedAndUnchanged(ops, () => bridge.updateCellBatch('par', [
                            { rowId: ids.get(2)!, column: 'id', value: 22 },
                            { rowId: ids.get(1)!, column: 'id', value: 11 }
                        ], 'edit'), UPDATE_REFUSED);
                    });
                });
            }
        }

        it('ON UPDATE SET NULL: an oversized key replaced in a row without dependent rows is kept, and refused in one with', async (context) => {
            if (!await nativeOrSkip(backend, context)) return;
            const setup = `
CREATE TABLE par (id INTEGER PRIMARY KEY, code TEXT UNIQUE);
CREATE TABLE kid (id INTEGER PRIMARY KEY, code TEXT REFERENCES par(code) ON UPDATE SET NULL);
INSERT INTO par VALUES (1, replace(hex(zeroblob(1000)), '00', 'aa')), (2, replace(hex(zeroblob(1000)), '00', 'bb'));
INSERT INTO kid SELECT 10, code FROM par WHERE id = 1;
`;
            await withBackend(backend, setup, async ({ ops }) => {
                const expected = { storageClass: 'text' as const, byteLength: 2000 };
                await assertRefusedAndUnchanged(ops, () => ops.replaceOversizedCell!('par', 1, 'code', 'a2', expected, 1024), UPDATE_REFUSED);
                const before = await contents(ops);
                await ops.replaceOversizedCell!('par', 2, 'code', 'b2', expected, 1024);
                assert.deepEqual(await contents(ops), { ...before, par: [before.par[0], [2, 'b2']] });
                await assertNoOpenTransaction(ops);
            });
        });

        it('a batch whose key edit moves another row of the batch by ON UPDATE SET DEFAULT is refused as a whole', async (context) => {
            if (!await nativeOrSkip(backend, context)) return;
            const setup = `
CREATE TABLE r (id INTEGER PRIMARY KEY DEFAULT 3 REFERENCES r(k) ON UPDATE SET DEFAULT, k UNIQUE, note TEXT);
INSERT INTO r VALUES (1, 2, 'a'), (2, 1, 'b');
`;
            await withBackend(backend, setup, async ({ ops, bridge }) => {
                await assertRefusedAndUnchanged(ops, () => bridge.updateCellBatch('r', [
                    { rowId: 1, column: 'k', value: 3 },
                    { rowId: 2, column: 'note', value: 'b2' }
                ], 'edit'), UPDATE_REFUSED);
                await assertRefusedAndUnchanged(ops, () => bridge.updateCell('r', 1, 'k', 3), UPDATE_REFUSED);
            });
        });

        it('a row delete that breaks a deferred key fails and changes nothing', async (context) => {
            if (!await nativeOrSkip(backend, context)) return;
            await withBackend(backend, actionSchema('NO ACTION DEFERRABLE INITIALLY DEFERRED'), async ({ ops, bridge }) => {
                await assertRefusedAndUnchanged(ops, () => bridge.deleteRows('par', [1]), KEY_FAILED);
                await bridge.deleteRows('par', [2]);
                assert.deepEqual((await contents(ops)).par, [[1, 'parent'], [9, 'default']]);
            });
        });

        for (const withoutRowId of [false, true]) {
            for (const [action, refusal] of ACTIONS) {
                const shape = withoutRowId ? 'WITHOUT ROWID parent' : 'rowid parent';
                it(`ON DELETE ${action}, ${shape}: a childless row is deleted and undo and redo restore it exactly`, async (context) => {
                    if (!await nativeOrSkip(backend, context)) return;
                    await withBackend(backend, actionSchema(action, withoutRowId), async ({ ops, bridge, recorded }) => {
                        const ids = await identities(ops, 'par');
                        const before = await contents(ops);
                        await bridge.deleteRows('par', [ids.get(2)!]);
                        const deleted = await contents(ops);
                        assert.deepEqual(deleted.par, [[1, 'parent'], [9, 'default']]);
                        assert.deepEqual(deleted.kid, before.kid);
                        await ops.undoModification(recorded[0]);
                        assert.deepEqual(await contents(ops), before);
                        await ops.redoModification(recorded[0]);
                        assert.deepEqual(await contents(ops), deleted);
                        await ops.undoModification(recorded[0]);
                        assert.deepEqual(await contents(ops), before);
                    });
                });

                it(`ON DELETE ${action}, ${shape}: a row with a dependent row, alone or with a childless one, is refused as a whole`, async (context) => {
                    if (!await nativeOrSkip(backend, context)) return;
                    await withBackend(backend, actionSchema(action, withoutRowId), async ({ ops, bridge }) => {
                        const ids = await identities(ops, 'par');
                        await assertRefusedAndUnchanged(ops, () => bridge.deleteRows('par', [ids.get(1)!]), refusal);
                        await assertRefusedAndUnchanged(ops, () => bridge.deleteRows('par', [ids.get(2)!, ids.get(1)!]), refusal);
                    });
                });
            }
        }

        it('a two-level chain of CASCADE keys refuses any row whose delete reaches another row', async (context) => {
            if (!await nativeOrSkip(backend, context)) return;
            const chain = `
CREATE TABLE g (id INTEGER PRIMARY KEY);
CREATE TABLE m (id INTEGER PRIMARY KEY, gid INTEGER REFERENCES g(id) ON DELETE CASCADE);
CREATE TABLE c (id INTEGER PRIMARY KEY, mid INTEGER REFERENCES m(id) ON DELETE CASCADE);
INSERT INTO g VALUES (1), (2), (3);
INSERT INTO m VALUES (10, 1), (20, 2);
INSERT INTO c VALUES (100, 10);
`;
            await withBackend(backend, chain, async ({ ops, bridge }) => {
                await assertRefusedAndUnchanged(ops, () => bridge.deleteRows('g', [1]), ACTION_REFUSED);
                await assertRefusedAndUnchanged(ops, () => bridge.deleteRows('g', [2]), ACTION_REFUSED);
                await assertRefusedAndUnchanged(ops, () => bridge.deleteRows('m', [10]), ACTION_REFUSED);
                await bridge.deleteRows('g', [3]);
                await bridge.deleteRows('m', [20]);
                const after = await contents(ops);
                assert.deepEqual([after.g, after.m, after.c], [[[1], [2]], [[10, 1]], [[100, 10]]]);
            });
        });

it('ON DELETE SET DEFAULT on a WITHOUT ROWID key: a requested row the action moves out of its key refuses the delete', async (context) => {
            if (!await nativeOrSkip(backend, context)) return;
            const setup = `
CREATE TABLE w (id INTEGER NOT NULL UNIQUE, p INTEGER NOT NULL DEFAULT 0 REFERENCES w(id) ON DELETE SET DEFAULT, v TEXT, PRIMARY KEY (id, p)) WITHOUT ROWID;
INSERT INTO w VALUES (0, 0, 'root'), (1, 0, 'a'), (2, 1, 'b');
`;
            await withBackend(backend, setup, async ({ ops, bridge, recorded }) => {
                const ids = await identities(ops, 'w');
                await assertRefusedAndUnchanged(ops, () => bridge.deleteRows('w', [ids.get(1)!, ids.get(2)!]), ACTION_REFUSED);
                const deleted = await assertKeptExactly(ops, bridge, recorded, 'w', [ids.get(2)!]);
                assert.deepEqual(deleted.w, [[0, 0, 'root'], [1, 0, 'a']]);
            });
        });

        it('ON DELETE SET DEFAULT on an INTEGER PRIMARY KEY: a requested row the action moves to another rowid refuses the delete', async (context) => {
            if (!await nativeOrSkip(backend, context)) return;
            const setup = `
CREATE TABLE r (id INTEGER PRIMARY KEY DEFAULT 50 REFERENCES r(k) ON DELETE SET DEFAULT, k INTEGER UNIQUE, v TEXT);
INSERT INTO r VALUES (50, 60, 'a'), (60, 50, 'b'), (70, 70, 'free');
`;
            await withBackend(backend, setup, async ({ ops, bridge, recorded }) => {
                const ids = await identities(ops, 'r');
                await assertRefusedAndUnchanged(ops, () => bridge.deleteRows('r', [ids.get(50)!, ids.get(60)!]), ACTION_REFUSED);
                const deleted = await assertKeptExactly(ops, bridge, recorded, 'r', [ids.get(70)!]);
                assert.deepEqual(deleted.r, [[50, 60, 'a'], [60, 50, 'b']]);
            });
        });

        // A table whose rows reference each other: the parent comes first, or the child does.
        const SELF_PARENT_FIRST: Array<[string, RegExp | undefined]> = [
            ['CASCADE', ACTION_REFUSED],
            ['SET NULL', ACTION_REFUSED],
            ['RESTRICT', KEY_FAILED],
            ['NO ACTION', undefined]
        ];
        for (const [action, refusal] of SELF_PARENT_FIRST) {
            it(`ON DELETE ${action} within one table: a requested parent and child are ${refusal ? 'refused' : 'deleted'} whichever comes first, and every kept delete undoes and redoes exactly`, async (context) => {
                if (!await nativeOrSkip(backend, context)) return;
                const setup = `
CREATE TABLE s (id INTEGER PRIMARY KEY, parent INTEGER REFERENCES s(id) ON DELETE ${action}, v TEXT);
INSERT INTO s VALUES (1, NULL, 'root'), (2, 1, 'leaf'), (3, 4, 'leaf first'), (4, NULL, 'root last');
`;
                await withBackend(backend, setup, async ({ ops, bridge, recorded }) => {
                    const ids = await identities(ops, 's');
                    if (refusal) {
                        await assertRefusedAndUnchanged(ops, () => bridge.deleteRows('s', [ids.get(1)!, ids.get(2)!]), refusal);
                    } else {
                        const deleted = await assertKeptExactly(ops, bridge, recorded, 's', [ids.get(1)!, ids.get(2)!]);
                        assert.deepEqual(deleted.s, [[3, 4, 'leaf first'], [4, null, 'root last']]);
                    }
                    const childFirst = await assertKeptExactly(ops, bridge, recorded, 's', [ids.get(3)!, ids.get(4)!]);
                    assert.deepEqual(childFirst.s, [[1, null, 'root'], [2, 1, 'leaf']]);
                    const leaf = await assertKeptExactly(ops, bridge, recorded, 's', [ids.get(2)!]);
                    assert.deepEqual(leaf.s, [[1, null, 'root'], [3, 4, 'leaf first'], [4, null, 'root last']]);
                });
            });
        }

        it('a history step inside an outer transaction leaves its keys to that transaction\'s end, where a broken key is refused', async (context) => {
            if (!await nativeOrSkip(backend, context)) return;
            const setup = `
CREATE TABLE par (id INTEGER PRIMARY KEY);
CREATE TABLE kid (id INTEGER PRIMARY KEY, pid INTEGER REFERENCES par(id));
INSERT INTO par VALUES (1), (2);
INSERT INTO kid VALUES (10, 1);
`;
            await withBackend(backend, setup, async ({ ops, bridge, recorded }) => {
                const ids = await identities(ops, 'kid');
                await bridge.deleteRows('kid', [ids.get(10)!]);
                // The parent goes outside history, so undoing the delete breaks the key.
                await ops.executeQuery('DELETE FROM par WHERE id = 1');
                const before = await contents(ops);
                await assertRefusedAndUnchanged(ops, () => ops.undoModification(recorded[0]), KEY_FAILED);
                await ops.executeQuery('SAVEPOINT outer_edit');
                await ops.undoModification(recorded[0]);
                await assert.rejects(ops.executeQuery('RELEASE outer_edit'), KEY_FAILED);
                await ops.executeQuery('ROLLBACK TO outer_edit');
                await ops.executeQuery('RELEASE outer_edit');
                assert.deepEqual(await contents(ops), before);
                await assertNoOpenTransaction(ops);
            });
        });

        it('a parent with a DELETE trigger of its own is refused before any row goes', async (context) => {
            if (!await nativeOrSkip(backend, context)) return;
            const setup = actionSchema('CASCADE') + 'CREATE TABLE audit (id INTEGER); ' +
                'CREATE TRIGGER par_deleted AFTER DELETE ON par BEGIN INSERT INTO audit VALUES (OLD.id); END;';
            await withBackend(backend, setup, async ({ ops, bridge }) => {
                await assertRefusedAndUnchanged(ops, () => bridge.deleteRows('par', [2]), /DELETE trigger/);
            });
        });

        it('undoing an insert into a parent table removes the row while nothing depends on it', async (context) => {
            if (!await nativeOrSkip(backend, context)) return;
            await withBackend(backend, actionSchema('CASCADE'), async ({ ops, bridge, recorded }) => {
                const before = await contents(ops);
                await bridge.insertRow('par', { id: 5, v: 'new' });
                await bridge.insertRow('par', { id: 6, v: 'new' });
                await ops.undoModification(recorded[1]);
                // A dependent row written outside history keeps the other one.
                await ops.executeQuery('INSERT INTO kid VALUES (50, 5)');
                const withDependent = await contents(ops);
                await assert.rejects(ops.undoModification(recorded[0]), ACTION_REFUSED);
                assert.deepEqual(await contents(ops), withDependent);
                await assertNoOpenTransaction(ops);
                await ops.executeQuery('DELETE FROM kid WHERE id = 50');
                await ops.undoModification(recorded[0]);
                assert.deepEqual(await contents(ops), before);
            });
        });

        it('a column dropped from a parent or a child table comes back on undo with every row', async (context) => {
            if (!await nativeOrSkip(backend, context)) return;
            await withBackend(backend, SCHEMA, async ({ ops, bridge, recorded }) => {
                const before = await contents(ops);
                for (const [table, column] of [['p', 'note'], ['cascade_child', 'extra']]) {
                    await bridge.deleteColumns(table, [column]);
                    const entry = recorded[recorded.length - 1];
                    await ops.undoModification(entry);
                    assert.deepEqual(await contents(ops), before);
                    await ops.redoModification(entry);
                    await ops.undoModification(entry);
                    assert.deepEqual(await contents(ops), before);
                    assert.equal(await foreignKeys(ops), 1);
                }
                // The keys still hold after the rebuilds.
                await assertRefusedAndUnchanged(ops, () => bridge.insertRow('cascade_child', { id: 12, code: 'missing' }), KEY_FAILED);
                await assertRefusedAndUnchanged(ops, () => bridge.deleteRows('p', [1]), ACTION_REFUSED);
            });
        });

        it('a column drop reverted by history replay keeps every child row', async (context) => {
            if (!await nativeOrSkip(backend, context)) return;
            await withBackend(backend, SCHEMA, async ({ ops, bridge, recorded }) => {
                const before = await contents(ops);
                await bridge.deleteColumns('p', ['note']);
                await ops.revertModifications!([recorded[0]], []);
                assert.deepEqual(await contents(ops), before);
                assert.equal(await foreignKeys(ops), 1);
            });
        });

        it('a child key column dropped and undone comes back with its key', async (context) => {
            if (!await nativeOrSkip(backend, context)) return;
            await withBackend(backend, SCHEMA, async ({ ops, bridge, recorded }) => {
                const before = await contents(ops);
                await bridge.deleteColumns('restrict_child', ['code']);
                await ops.undoModification(recorded[0]);
                assert.deepEqual(await contents(ops), before);
                await assertRefusedAndUnchanged(ops, () => bridge.insertRow('restrict_child', { id: 31, code: 'missing' }), KEY_FAILED);
                await assertRefusedAndUnchanged(ops, () => bridge.deleteRows('p', [3]), KEY_FAILED);
            });
        });

        for (const [shape, setup, table, column] of [
            ['with CASCADE children only', actionSchema('CASCADE'), 'par', 'v'],
            ['with children of every action', SCHEMA, 'p', 'note']
        ]) {
            it(`a column-drop undo that cannot turn foreign keys off stops before it rebuilds the table, parent ${shape}`, async (context) => {
                if (!await nativeOrSkip(backend, context)) return;
                await withBackend(backend, setup, async ({ ops, bridge, recorded }) => {
                    await bridge.deleteColumns(table, [column]);
                    const dropped = await contents(ops);
                    // PRAGMA foreign_keys does nothing inside a transaction.
                    for (const undo of [
                        () => ops.undoModification(recorded[0]),
                        () => ops.revertModifications!([recorded[0]], [])
                    ]) {
                        await ops.executeQuery('SAVEPOINT outer_edit');
                        await assert.rejects(undo(), /Unable to set PRAGMA foreign_keys/);
                        assert.deepEqual(await contents(ops), dropped);
                        await ops.executeQuery('ROLLBACK TO outer_edit');
                        await ops.executeQuery('RELEASE outer_edit');
                    }
                    assert.deepEqual(await contents(ops), dropped);
                    assert.equal(await foreignKeys(ops), 1);
                });
            });
        }
    });
}
