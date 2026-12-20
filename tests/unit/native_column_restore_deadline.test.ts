import './vscode_mock_setup'; // Must be first

import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { after, before, describe, it } from 'node:test';
import * as vscode from 'vscode';

import { HostBridge } from '../../src/hostBridge';
import { InvocationTimeoutError } from '../../src/core/rpc';
import { createNativeDatabaseConnection, isNativeAvailable, NativeWorkerProcess } from '../../src/nativeWorker';
import type { DatabaseOperations, ModificationEntry } from '../../src/core/types';

/**
 * Undoing a column drop on the native engine writes each dropped cell back
 * with an UPDATE. The worker stops a request once its deadline has passed and
 * the statement it runs has taken another thousand steps; the restore has to
 * keep its statements in a form that lets that happen, and a single request
 * may hold only a bounded number of them. A request of many short statements
 * reaches no such check inside any one of them, so the worker also checks the
 * deadline between the statements of a batch.
 */

const ROWS = 200_000;

function bridgeFor(ops: DatabaseOperations) {
    const recorded: ModificationEntry[] = [];
    const document = {
        uri: vscode.Uri.file('/fixture/fixture.db'), isConnected: true, fileParts: { filename: 'fixture.db' },
        isReadOnlyMode: false, connectionGeneration: 1, databaseOperations: ops, undoMemoryLimitBytes: 256 * 1024 * 1024,
        recordExternalModification: (modification: ModificationEntry) => { recorded.push(modification); }
    };
    return { bridge: new HostBridge({ webviews: new Map(), context: {}, isReadOnly: false } as never, document as never), recorded };
}

type Call = NativeWorkerProcess['call'];
const originalCall = NativeWorkerProcess.prototype.call;
/** Each execBatch request of a restore: how many statements it carried. */
let restoreRequests: number[] = [];
/** The start of the statements whose execBatch request gets squeezeTo. */
let squeezePrefix = 'UPDATE OR ABORT';
/**
 * A worker deadline to give the restore's value writes, as if that little were
 * left. The transport gets two minutes, so only the worker's own deadline can
 * end such a request, whatever the machine's load.
 */
let squeezeTo: number | undefined;

before(() => {
    NativeWorkerProcess.prototype.call = function (this: NativeWorkerProcess, method, args = [], timeoutMs, signal, workerTimeoutMs) {
        const items = method === 'execBatch' && Array.isArray(args[0]) ? args[0] as Array<{ sql?: unknown }> : undefined;
        if (items?.some(item => typeof item.sql === 'string' && item.sql.startsWith('UPDATE OR ABORT'))) {
            restoreRequests.push(items.length);
        }
        if (squeezeTo !== undefined && items?.some(item => typeof item.sql === 'string' && item.sql.startsWith(squeezePrefix))) {
            return originalCall.call(this, method, args, 120_000, signal, squeezeTo) as never;
        }
        return originalCall.call(this, method, args, timeoutMs, signal, workerTimeoutMs) as never;
    } as Call;
});
after(() => { NativeWorkerProcess.prototype.call = originalCall; });

async function withNative(work: (ops: DatabaseOperations) => Promise<void>) {
    fs.mkdirSync('.tmp', { recursive: true });
    const directory = fs.mkdtempSync(path.resolve('.tmp/native-restore-deadline-'));
    const file = path.join(directory, 'fixture.db');
    fs.closeSync(fs.openSync(file, 'w'));
    const native = await createNativeDatabaseConnection(vscode.Uri.file(process.cwd()));
    try {
        const { databaseOps } = await native.establishConnection(vscode.Uri.file(file), 'native-restore-deadline', false);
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

const digest = async (ops: DatabaseOperations, columns: string) => (await ops.executeQuery(
    `SELECT count(*), sum(length(CAST(x AS BLOB))), group_concat(DISTINCT t) FROM (SELECT ${columns} AS x, typeof(${columns}) AS t FROM t)`
))[0].rows;

describe('native column-drop undo under its deadline', () => {
    // Values of four storage classes in turn: each needs another statement.
    const seed = async (ops: DatabaseOperations) => {
        await ops.executeQuery(
            'CREATE TABLE t (id INTEGER PRIMARY KEY, keep, c);'
            + `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${ROWS}) `
            + "INSERT INTO t SELECT i, 'k', CASE i % 4 WHEN 0 THEN i WHEN 1 THEN 'a' || i WHEN 2 THEN i + 0.5 ELSE CAST(i AS BLOB) END FROM n"
        );
    };

    it('lets the worker stop the value writes once the deadline has passed, and keeps the worker and the history', async (context) => {
        if (!await nativeOrSkip(context)) return;
        await withNative(async ops => {
            await seed(ops);
            const original = await digest(ops, 'c');
            const { bridge, recorded } = bridgeFor(ops);
            await bridge.deleteColumns('t', ['c']);
            assert.equal(recorded.length, 1);

            squeezeTo = 5;
            let failure: unknown;
            try {
                await ops.undoModification(recorded[0]);
            } catch (error) {
                failure = error;
            } finally {
                squeezeTo = undefined;
            }
            // The worker answered with its own deadline; the host did not have
            // to stop it. A deadline that stops a write inside a statement makes
            // SQLite roll the whole transaction back, which the worker reports
            // as an interrupted batch.
            assert.ok(failure instanceof Error, 'the restore was stopped');
            assert.ok(!(failure instanceof InvocationTimeoutError), String(failure));
            assert.match(String((failure as Error).message), /timed out|interrupted/);
            assert.deepEqual(
                (await ops.executeQuery("SELECT group_concat(name) FROM pragma_table_info('t')"))[0].rows,
                [['id,keep']]
            );
            // The same entry undoes once time is left.
            await ops.undoModification(recorded[0]);
            assert.deepEqual(await digest(ops, 'c'), original);
        });
    });

    it('restores many statement shapes, a bounded number per request', async (context) => {
        if (!await nativeOrSkip(context)) return;
        await withNative(async ops => {
            // Seven key columns, each an INTEGER or a TEXT: 128 identity shapes.
            const key = ['k1', 'k2', 'k3', 'k4', 'k5', 'k6', 'k7'];
            await ops.executeQuery(
                `CREATE TABLE t (${key.join(', ')}, c, PRIMARY KEY (${key.join(', ')})) WITHOUT ROWID;`
                + 'WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 255) INSERT INTO t SELECT '
                + key.map((_, bit) => `CASE WHEN (i >> ${bit}) & 1 THEN 'x' || (i >> 7) ELSE i >> 7 END`).join(', ')
                + ', i FROM n'
            );
            const original = (await ops.executeQuery(`SELECT ${key.map(k => `typeof(${k}), ${k}`).join(', ')}, c FROM t ORDER BY c`))[0].rows;
            const { bridge, recorded } = bridgeFor(ops);
            await bridge.deleteColumns('t', ['c']);
            restoreRequests = [];
            await ops.undoModification(recorded[0]);
            assert.ok(restoreRequests.length > 1, `requests: ${restoreRequests.join(', ')}`);
            assert.ok(restoreRequests.every(count => count <= 64), `requests: ${restoreRequests.join(', ')}`);
            assert.deepEqual(
                (await ops.executeQuery(`SELECT ${key.map(k => `typeof(${k}), ${k}`).join(', ')}, c FROM t ORDER BY c`))[0].rows,
                original
            );
        });
    });

    it('undoes an ordinary column drop as before', async (context) => {
        if (!await nativeOrSkip(context)) return;
        await withNative(async ops => {
            await seed(ops);
            const original = (await ops.executeQuery('SELECT id, typeof(c), hex(CAST(c AS BLOB)) FROM t ORDER BY id'))[0].rows;
            const { bridge, recorded } = bridgeFor(ops);
            await bridge.deleteColumns('t', ['c']);
            await ops.undoModification(recorded[0]);
            assert.deepEqual((await ops.executeQuery('SELECT id, typeof(c), hex(CAST(c AS BLOB)) FROM t ORDER BY id'))[0].rows, original);
            await ops.redoModification(recorded[0]);
            await ops.undoModification(recorded[0]);
            assert.deepEqual((await ops.executeQuery('SELECT id, typeof(c), hex(CAST(c AS BLOB)) FROM t ORDER BY id'))[0].rows, original);
        });
    });
});

describe('native batch requests under their deadline', () => {
    // One statement per row, each of a few dozen steps: no statement reaches
    // the thousandth step at which SQLite checks the deadline.
    const ROWS_INSERTED = 20_000;
    const rows = Array.from({ length: ROWS_INSERTED }, (_, index) => ({ id: index + 1, c: `v${index}` }));
    const count = async (ops: DatabaseOperations) => (await ops.executeQuery('SELECT count(*) FROM t'))[0].rows[0][0];

    it('stops a batch of many short statements once the deadline has passed and keeps none of it', async (context) => {
        if (!await nativeOrSkip(context)) return;
        await withNative(async ops => {
            await ops.executeQuery('CREATE TABLE t (id INTEGER PRIMARY KEY, c)');
            squeezeTo = 5;
            squeezePrefix = 'INSERT OR ABORT';
            let failure: unknown;
            try {
                await ops.insertRowBatch('t', rows);
            } catch (error) {
                failure = error;
            } finally {
                squeezeTo = undefined;
                squeezePrefix = 'UPDATE OR ABORT';
            }
            assert.ok(failure instanceof Error, 'the batch was stopped');
            assert.ok(!(failure instanceof InvocationTimeoutError), String(failure));
            assert.match(String((failure as Error).message), /timed out/);
            assert.equal(await count(ops), 0);
            // The worker takes the next request as before.
            await ops.insertRowBatch('t', rows);
            assert.equal(await count(ops), ROWS_INSERTED);
        });
    });

    it('stops a batch that runs one statement for many rows through SQLite\'s own check', async (context) => {
        if (!await nativeOrSkip(context)) return;
        await withNative(async ops => {
            await ops.executeQuery('CREATE TABLE t (id INTEGER PRIMARY KEY, c)');
            await ops.insertRowBatch('t', rows);
            squeezeTo = 5;
            let failure: unknown;
            try {
                await ops.updateCellBatch('t', rows.map(row => ({ rowId: row.id, column: 'c', value: 'z' })));
            } catch (error) {
                failure = error;
            } finally {
                squeezeTo = undefined;
            }
            assert.ok(failure instanceof Error, 'the batch was stopped');
            assert.ok(!(failure instanceof InvocationTimeoutError), String(failure));
            // A deadline that stops a write inside a statement makes SQLite roll
            // the whole transaction back, which the worker reports as an
            // interrupted batch.
            assert.match(String((failure as Error).message), /timed out|interrupted/);
            assert.equal((await ops.executeQuery("SELECT count(*) FROM t WHERE c = 'z'"))[0].rows[0][0], 0);
        });
    });
});
