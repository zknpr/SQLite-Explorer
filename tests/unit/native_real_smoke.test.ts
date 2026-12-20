import './vscode_mock_setup'; // Must be first

import assert from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, it } from 'node:test';
import * as vscode from 'vscode';

import {
    createNativeDatabaseConnection,
    NativeWorkerProcess,
    nativeRequestsWrittenByV8
} from '../../src/nativeWorker';
import { cancelTokenToAbortSignal } from '../../src/core/cancellation-utils';
import { InvocationTimeoutError } from '../../src/core/rpc';
import {
    CellEditPolicyError,
    OversizedCellReplacementRequiredError
} from '../../src/core/cell-edit-policy';
import { decodePrimaryKeyRecordId, isReadOnlyPrimaryKeyRecordId } from '../../src/core/row-identity';
import { createDatabaseEngine } from '../../src/core/sqlite-db';
import { ROWID_TABLE_AUTHORITY_SQL } from '../../src/core/integer-utils';
import { WITHOUT_ROWID_TABLE_SQL } from '../../src/core/paged-count';
import { streamTableExport } from '../../src/tableExporter';
import { ModificationTracker } from '../../src/core/undo-history';
import {
    assertColumnDropHistoryFitsUndoBudget,
    buildColumnDropHistorySizePreflight
} from '../../src/core/column-drop';
import {
    reconcileRestoredDatabase,
    revertDatabaseToSaved
} from '../../src/core/restore-reconciler';
import type {
    CellValue,
    ColumnDropTableState,
    DatabaseOperations,
    LabeledModification,
    TableQueryOptions
} from '../../src/core/types';

// Every request to the native engine is written by the extension itself (`nativeRequestFormat.ts`).
after(() => { assert.strictEqual(nativeRequestsWrittenByV8.count, 0, 'no request was left to the editor\'s V8 to write'); });

const BUNDLED_TXIKI_SQLITE_VERSION = '3.55.0';
const DIVERGENT_REAL_TEXT_BY_NATIVE_SQLITE_VERSION: Record<string, string> = {
    '3.51.2': '9.6529377952985e+282',
    '3.54.1': '9.6529377952984946e+282',
    '3.55.0': '9.6529377952984946e+282'
};

const USER_VIEW_BODY = `SELECT
    o.id AS order_id,
    o.order_number,
    u.username,
    u.email,
    o.status,
    o.total_amount,
    COUNT(oi.id) AS item_count,
    o.created_at,
    MAX(oi.price) AS max_item_price
FROM orders o
JOIN users u ON o.user_id = u.id
LEFT JOIN order_items oi ON o.id = oi.order_id
GROUP BY o.id`;

const INITIAL_VIEW_BODY = USER_VIEW_BODY.replace(
    ',\n    MAX(oi.price) AS max_item_price',
    ''
);

function getBundledNativeBinary(repoRoot: string): string | undefined {
    let platformDir: string | undefined;
    if (process.platform === 'darwin') {
        platformDir = process.arch === 'arm64' ? 'aarch64-macos' : 'x86_64-macos';
    } else if (process.platform === 'linux') {
        platformDir = process.arch === 'arm64' ? 'aarch64-linux-gnu' : 'x86_64-linux-gnu';
    } else if (process.platform === 'win32' && process.arch === 'x64') {
        platformDir = 'x86_64-windows';
    }
    if (!platformDir) return undefined;

    const binary = path.join(
        repoRoot,
        'natives',
        platformDir,
        process.platform === 'win32' ? 'tjs.exe' : 'tjs'
    );
    return fs.existsSync(binary) ? binary : undefined;
}

/**
 * Build a file whose stored values do not follow the declared column types.
 * The native engine only opens it.
 */
async function writeRedeclaredDatabase(
    filePath: string,
    setupSql: string,
    redeclarations: readonly [table: string, createSql: string][]
): Promise<void> {
    const seed = (await createDatabaseEngine({ content: null, maxSize: 0, readOnlyMode: false })).operations!;
    await seed.executeQuery(setupSql);
    await seed.executeQuery('PRAGMA writable_schema = ON');
    for (const [table, createSql] of redeclarations) {
        await seed.executeQuery('UPDATE sqlite_schema SET sql = ? WHERE name = ?', [createSql, table]);
    }
    await seed.executeQuery('PRAGMA writable_schema = OFF');
    fs.writeFileSync(filePath, await seed.serializeDatabase());
}

async function captureNativeRowidTableState(
    engine: DatabaseOperations,
    table: string
): Promise<ColumnDropTableState> {
    const schema = await engine.executeQuery(
        "SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = ?",
        [table]
    );
    return {
        tableSql: schema[0].rows[0][0] as string,
        columns: (await engine.getTableInfo(table)).map(column => column.identifier),
        identity: { kind: 'rowid' },
        schemaObjects: []
    };
}

it('copies a native database through another name of its file by folder number, and only of its file', { skip: process.platform !== 'darwin' }, async (testContext) => {
    const repoRoot = path.resolve(__dirname, '../..');
    const binary = getBundledNativeBinary(repoRoot);
    if (!binary) {
        testContext.skip('bundled txiki binary is not available for this platform');
        return;
    }
    const workerScript = path.join(repoRoot, 'natives', 'native-worker.js');
    const library = path.join(path.dirname(binary), 'query-plan.dylib');
    const directory = fs.mkdtempSync(path.join(fs.realpathSync(require('node:os').tmpdir()), 'native-copy-source-'));
    const workers: NativeWorkerProcess[] = [];
    const writers: DatabaseSync[] = [];
    const names = (file: string) => {
        const reader = new DatabaseSync(file, { readOnly: true });
        try { return reader.prepare('SELECT name FROM items').all().map(row => row.name).join(','); } finally { reader.close(); }
    };
    const worker = async (file: string) => {
        const started = new NativeWorkerProcess(binary, workerScript);
        workers.push(started);
        await started.start();
        await started.call('open', [file, false, 0, library]);
        return started;
    };
    try {
        const folder = path.join(directory, 'folder');
        fs.mkdirSync(folder);
        const { dev, ino } = fs.statSync(folder);
        const byNumber = (name: string) => `/.vol/${dev}/${ino}/${name}`;
        // WAL frames another connection keeps from the file.
        const walFile = path.join(folder, 'wal.db');
        const walWriter = new DatabaseSync(walFile);
        writers.push(walWriter);
        walWriter.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE items(name); INSERT INTO items VALUES ('mine')");
        const other = path.join(folder, 'other.db');
        const otherDb = new DatabaseSync(other);
        otherDb.exec("CREATE TABLE items(name); INSERT INTO items VALUES ('theirs')");
        otherDb.close();
        const onWal = await worker(walFile);
        walWriter.exec("INSERT INTO items VALUES ('in-wal')");
        await onWal.call('vacuumInto', [path.join(directory, 'wal-copy.db'), 30000, byNumber('wal.db')]);
        assert.strictEqual(names(path.join(directory, 'wal-copy.db')), 'mine,in-wal');
        // Another file by number, and a source that is not by number, are refused.
        await assert.rejects(onWal.call('vacuumInto', [path.join(directory, 'other-copy.db'), 30000, byNumber('other.db')]), /changed while it was open/);
        assert.strictEqual(fs.existsSync(path.join(directory, 'other-copy.db')), false);
        await assert.rejects(onWal.call('vacuumInto', [path.join(directory, 'by-name-copy.db'), 30000, walFile]), /by folder number/);
        assert.strictEqual(fs.existsSync(path.join(directory, 'by-name-copy.db')), false);
        // A name by number that does not open: no copy.
        await assert.rejects(
            onWal.call('vacuumInto', [path.join(directory, 'missing-copy.db'), 30000, `/.vol/${dev}/${ino}/missing.db`]),
            /could not be read from the folder it was opened from/
        );
        assert.strictEqual(fs.existsSync(path.join(directory, 'missing-copy.db')), false);
        // Control: without a source, the copy is made from the file's name.
        await onWal.call('vacuumInto', [path.join(directory, 'named-copy.db'), 30000]);
        assert.strictEqual(names(path.join(directory, 'named-copy.db')), 'mine,in-wal');

        // Another connection holding the file exclusively: refused after the wait, then copied.
        const lockedFile = path.join(folder, 'locked.db');
        const lockWriter = new DatabaseSync(lockedFile);
        writers.push(lockWriter);
        lockWriter.exec("PRAGMA journal_mode = DELETE; CREATE TABLE items(name); INSERT INTO items VALUES ('mine')");
        const onLocked = await worker(lockedFile);
        lockWriter.exec("BEGIN EXCLUSIVE; INSERT INTO items VALUES ('pending')");
        await assert.rejects(onLocked.call('vacuumInto', [path.join(directory, 'locked-copy.db'), 30000, byNumber('locked.db')]), /database is locked/);
        lockWriter.exec('ROLLBACK');
        await onLocked.call('vacuumInto', [path.join(directory, 'locked-copy.db'), 30000, byNumber('locked.db')]);
        assert.strictEqual(names(path.join(directory, 'locked-copy.db')), 'mine');
    } finally {
        for (const started of workers) started.stop();
        for (const writer of writers) writer.close();
        fs.rmSync(directory, { recursive: true, force: true });
    }
});

it('runs no VACUUM INTO from the SQL workspace or a view definition, a TEMP schema included', async (testContext) => {
    // SQLite 3.55 copies the TEMP database for VACUUM temp INTO, where 3.54
    // wrote an empty file. No path that takes the user's SQL may run either.
    const repoRoot = path.resolve(__dirname, '../..');
    const binary = getBundledNativeBinary(repoRoot);
    if (!binary) {
        testContext.skip('bundled txiki binary is not available for this platform');
        return;
    }
    const directory = fs.mkdtempSync(path.join(fs.realpathSync(require('node:os').tmpdir()), 'native-vacuum-temp-'));
    const file = path.join(directory, 'source.db');
    fs.closeSync(fs.openSync(file, 'w'));
    const bundle = await createNativeDatabaseConnection(vscode.Uri.file(repoRoot));
    const worker = new NativeWorkerProcess(binary, path.join(repoRoot, 'natives', 'native-worker.js'));
    try {
        const ops = (await bundle.establishConnection(vscode.Uri.file(file), 'source.db', false)).databaseOps;
        await ops.executeQuery("CREATE TABLE m (x); CREATE TEMP TABLE tt (y); INSERT INTO tt VALUES ('temp row')");
        const target = (name: string) => path.join(directory, name).replaceAll("'", "''");
        const statements = [
            `VACUUM temp INTO '${target('a.db')}'`, `VACUUM "temp" INTO '${target('b.db')}'`,
            `vacuum /* c */ TEMP /* d */ into '${target('c.db')}'`, `VACUUM main INTO '${target('d.db')}'`,
            `VACUUM INTO '${target('e.db')}'`
        ];
        for (const sql of statements) {
            await assert.rejects(ops.executeReadQuery!(sql, []), /syntax error/, sql);
            await assert.rejects(ops.executeReadQuery!(sql, [], true), /syntax error/, `EXPLAIN ${sql}`);
            await assert.rejects(ops.executeQuery(sql), /refused a statement that would ATTACH, DETACH or VACUUM INTO/, sql);
            const view = `SELECT 1; ${sql}`;
            await assert.rejects(ops.previewViewDefinition!('v', view, 10, 'create'), /Exactly one SQL statement/);
            await assert.rejects(ops.validateViewDefinition!('v', view, 'create'), /Exactly one SQL statement/);
            await assert.rejects(ops.createView!('v', view), /Exactly one SQL statement/);
        }
        assert.deepStrictEqual(fs.readdirSync(directory).filter(name => !name.startsWith('source.db')), []);
        // Control: the folder takes a copy the host itself asks for.
        await worker.start();
        await worker.call('open', [file, false, 0]);
        await worker.call('vacuumInto', [path.join(directory, 'host-copy.db'), 30000]);
        assert.ok(fs.existsSync(path.join(directory, 'host-copy.db')));
    } finally {
        worker.stop();
        bundle.workerMethods[Symbol.dispose]();
        fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
});

it('copies the triggers of a database through its read-only second connection', async (testContext) => {
    // SQLite 3.55 skips the triggers when a read-only connection reads the
    // schema. VACUUM INTO copies them as rows of sqlite_schema, so a copy made
    // through that connection (native Save As) still has them.
    const repoRoot = path.resolve(__dirname, '../..');
    const binary = getBundledNativeBinary(repoRoot);
    if (!binary) {
        testContext.skip('bundled txiki binary is not available for this platform');
        return;
    }
    const directory = fs.mkdtempSync(path.join(fs.realpathSync(require('node:os').tmpdir()), 'native-copy-triggers-'));
    const worker = new NativeWorkerProcess(binary, path.join(repoRoot, 'natives', 'native-worker.js'));
    try {
        const source = path.join(directory, 'source.db');
        const writer = new DatabaseSync(source);
        writer.exec(
            'CREATE TABLE t (a); CREATE TABLE log (m); CREATE VIEW v AS SELECT a FROM t; ' +
            "CREATE TRIGGER t_log AFTER INSERT ON t BEGIN INSERT INTO log VALUES ('row ' || new.a); END; " +
            'CREATE TRIGGER v_insert INSTEAD OF INSERT ON v BEGIN INSERT INTO t VALUES (new.a * 10); END;'
        );
        writer.close();
        await worker.start();
        await worker.call('open', [source, false, 0]);
        const copy = path.join(directory, 'copy.db');
        await worker.call('vacuumInto', [copy, 30000]);
        const reader = new DatabaseSync(copy);
        try {
            assert.deepStrictEqual(
                reader.prepare("SELECT name FROM sqlite_schema WHERE type = 'trigger' ORDER BY name").all().map(row => row.name),
                ['t_log', 'v_insert']
            );
            reader.exec('INSERT INTO v VALUES (2)');
            assert.deepStrictEqual(reader.prepare('SELECT m FROM log').all().map(row => row.m), ['row 20']);
        } finally {
            reader.close();
        }
    } finally {
        worker.stop();
        fs.rmSync(directory, { recursive: true, force: true });
    }
});

it('passes the native view smoke lane through the bundled txiki worker', async (testContext) => {
    const repoRoot = process.cwd();
    const binary = getBundledNativeBinary(repoRoot);
    const workerScript = path.join(repoRoot, 'natives', 'native-worker.js');
    if (!binary || !fs.existsSync(workerScript)) {
        const reason = `no bundled txiki worker for ${process.platform}-${process.arch}`;
        console.log(`[native smoke] SKIP: ${reason}`);
        testContext.skip(reason);
        return;
    }

    const workspaceTmp = path.join(repoRoot, '.tmp');
    fs.mkdirSync(workspaceTmp, { recursive: true });
    const testDir = fs.mkdtempSync(path.join(workspaceTmp, 'native-smoke-'));
    const databasePath = path.join(testDir, 'native-smoke.sqlite');
    fs.closeSync(fs.openSync(databasePath, 'w'));

    const previousHome = process.env.HOME;
    const previousTmpDir = process.env.TMPDIR;
    process.env.HOME = testDir;
    process.env.TMPDIR = testDir;

    let rawWorker: NativeWorkerProcess | undefined;
    let bundle: Awaited<ReturnType<typeof createNativeDatabaseConnection>> | undefined;
    try {
        const activeRawWorker = new NativeWorkerProcess(binary, workerScript);
        rawWorker = activeRawWorker;
        await activeRawWorker.start();
        await activeRawWorker.call('open', [databasePath, false]);

        await testContext.test('pins the bundled txiki SQLite version', async () => {
            const result = await activeRawWorker.call<{ values: unknown[][] }>('query', [
                'SELECT sqlite_version() AS version'
            ]);
            const version = String(result.values[0]?.[0] ?? '');
            console.log(`[native smoke] SQLite version: ${version}`);
            assert.strictEqual(version, BUNDLED_TXIKI_SQLITE_VERSION);
        });

        await testContext.test('loads the packaged bounded plan reader through the native dispatcher', async () => {
            const suffix = process.platform === 'darwin' ? 'dylib' : process.platform === 'win32' ? 'dll' : 'so';
            const library = path.join(path.dirname(binary), `query-plan.${suffix}`);
            const result = await activeRawWorker.call<string>('workspaceQueryPlan', [
                'SELECT sqlite_explorer_query_plan(?) AS plan', ['SELECT 42 AS value'], library, 1000
            ]);
            const rows = JSON.parse(result);
            assert.strictEqual(rows.length, 1);
            assert.strictEqual(rows[0][3], 'SCAN CONSTANT ROW');
        });

        await testContext.test('honors an explicit read-only native worker open', async () => {
            await activeRawWorker.call('open', [databasePath, true]);
            await assert.rejects(
                activeRawWorker.call('run', ['CREATE TABLE forbidden_read_only_write (value INTEGER)']),
                /readonly|read-only/i
            );
            await activeRawWorker.call('open', [databasePath, false]);
        });

        await testContext.test('retains the boundary on multiline SQL and rejects a statement tail', async () => {
            const body = `SELECT
    1 AS first_value,
    MAX(2) AS second_value`;
            const createSql = `CREATE VIEW "boundary_multiline" AS ${body}`;
            const boundary = '/*sqlite_explorer_boundary_native_smoke*/';
            await activeRawWorker.call('runSingle', [
                `${createSql}\n${boundary}`,
                createSql,
                undefined,
                boundary
            ]);

            const stored = await activeRawWorker.call<{ values: unknown[][] }>('query', [
                "SELECT sql FROM sqlite_schema WHERE type = 'view' AND name = 'boundary_multiline'"
            ]);
            assert.strictEqual(stored.values[0][0], createSql);

            const mismatchSql = 'CREATE VIEW "boundary_mismatch" AS SELECT MAX';
            const validatedMismatchSql = 'CREATE VIEW "boundary_mismatch" AS SELECT MAX(2) AS value';
            const mismatchBoundary = '/*sqlite_explorer_boundary_native_mismatch*/';
            await assert.rejects(
                activeRawWorker.call('runSingle', [
                    `${validatedMismatchSql}\n${mismatchBoundary}`,
                    mismatchSql,
                    undefined,
                    mismatchBoundary
                ]),
                /Single-statement SQL payload mismatch/
            );
            const mismatchView = await activeRawWorker.call<{ values: unknown[][] }>('query', [
                "SELECT name FROM sqlite_schema WHERE type = 'view' AND name = 'boundary_mismatch'"
            ]);
            assert.deepStrictEqual(mismatchView.values, []);

            await activeRawWorker.call('run', ['CREATE TABLE boundary_guard (id INTEGER)']);
            const tailedSql = 'DROP TABLE boundary_guard; SELECT 1';
            const tailBoundary = '/*sqlite_explorer_boundary_native_tail*/';
            await assert.rejects(
                activeRawWorker.call('runSingle', [
                    `${tailedSql}\n${tailBoundary}`,
                    tailedSql,
                    undefined,
                    tailBoundary
                ]),
                /Exactly one SQL statement is required/
            );
            const guard = await activeRawWorker.call<{ values: unknown[][] }>('query', [
                "SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'boundary_guard'"
            ]);
            assert.deepStrictEqual(guard.values, [['boundary_guard']]);
        });

        await testContext.test('keeps native value and companion reads on one WAL snapshot', async () => {
            await activeRawWorker.call('query', ['PRAGMA journal_mode = WAL']);
            await activeRawWorker.call('run', [
                'CREATE TABLE native_numeric_snapshot (value REAL)'
            ]);
            await activeRawWorker.call('run', [
                'INSERT INTO native_numeric_snapshot(value) VALUES (1.25)'
            ]);

            const externalWriter = new NativeWorkerProcess(binary, workerScript);
            await externalWriter.start();
            try {
                await externalWriter.call('open', [databasePath, false]);
                await activeRawWorker.call('run', ['SAVEPOINT native_numeric_snapshot_read']);
                try {
                    const source = await activeRawWorker.call<{ values: unknown[][] }>(
                        'queryNumeric',
                        [
                            'SELECT rowid, value FROM native_numeric_snapshot',
                            [],
                            ['rowid', 'value'],
                            undefined
                        ]
                    );
                    await externalWriter.call('run', [
                        'UPDATE native_numeric_snapshot SET value = 2.5 WHERE rowid = 1'
                    ]);
                    const companionBatch = await activeRawWorker.call<{
                        results: Array<{ values: unknown[][] }>;
                    }>('queryBatch', [[{
                        sql: 'SELECT rowid, CAST(value AS TEXT) FROM native_numeric_snapshot WHERE rowid = 1',
                        params: []
                    }]]);

                    assert.strictEqual(source.values[0][1], 1.25);
                    assert.strictEqual(companionBatch.results[0].values[0][1], '1.25');
                    await activeRawWorker.call('run', ['RELEASE native_numeric_snapshot_read']);
                } catch (error) {
                    await activeRawWorker.call('run', [
                        'ROLLBACK TO native_numeric_snapshot_read'
                    ]);
                    await activeRawWorker.call('run', ['RELEASE native_numeric_snapshot_read']);
                    throw error;
                }

                const latest = await activeRawWorker.call<{ values: unknown[][] }>('query', [
                    'SELECT value FROM native_numeric_snapshot'
                ]);
                assert.strictEqual(latest.values[0][0], 2.5);
            } finally {
                externalWriter.stop();
            }
        });

        const runawayQuery =
            'WITH RECURSIVE runaway(value) AS (' +
            'SELECT 1 UNION ALL SELECT value + 1 FROM runaway' +
            ') SELECT max(value) AS value FROM runaway';
        const boundedArgs = (sql: string, timeoutMs: number) => {
            const boundary = '/*sqlite_explorer_boundary_native_interrupt_smoke*/';
            return [
                `${sql}\n${boundary}`,
                sql,
                boundary,
                ['value'],
                undefined,
                10,
                timeoutMs
            ];
        };

        await testContext.test('interrupts a runaway bounded query at its worker deadline', async () => {
            const timeoutMs = 100;
            const startedAt = Date.now();
            await assert.rejects(
                activeRawWorker.call(
                    'queryBounded',
                    boundedArgs(runawayQuery, timeoutMs),
                    timeoutMs + 2000
                ),
                (error: unknown) => {
                    assert.ok(error instanceof Error);
                    assert.strictEqual(
                        error.message,
                        `[queryBounded] Query execution timed out after ${timeoutMs}ms`
                    );
                    assert.strictEqual(error instanceof InvocationTimeoutError, false);
                    return true;
                }
            );
            assert.ok(
                Date.now() - startedAt < 1500,
                'the worker deadline must interrupt SQLite before the transport margin expires'
            );
        });

        await testContext.test('interrupts a runaway bounded query from a host cancellation token', async () => {
            let cancel: (() => void) | undefined;
            const token = {
                isCancellationRequested: false,
                onCancellationRequested(callback: () => void) {
                    cancel = callback;
                    return { dispose() {} };
                }
            } as vscode.CancellationToken;
            const signal = cancelTokenToAbortSignal(token);
            const startedAt = Date.now();
            const query = activeRawWorker.call(
                'queryBounded',
                boundedArgs(runawayQuery, 5000),
                7000,
                signal
            );
            const cancelTimer = setTimeout(() => cancel?.(), 100);
            try {
                await assert.rejects(query, (error: unknown) => {
                    assert.ok(error instanceof Error);
                    assert.strictEqual(error.name, 'AbortError');
                    return true;
                });
            } finally {
                clearTimeout(cancelTimer);
            }
            assert.ok(
                Date.now() - startedAt < 1500,
                'host cancellation must stop SQLite before the operation deadline'
            );
        });

        await testContext.test('interrupts and cleans a native view-export spool', async () => {
            const spool = '__sqlite_explorer_export_0123456789abcdef0123456789abcdef';
            const spoolArgs = (sql: string, timeoutMs: number, params?: unknown[]) => {
                const boundary = '/*sqlite_explorer_boundary_native_export_spool_smoke*/';
                return [`${sql}\n${boundary}`, sql, boundary, params, timeoutMs];
            };
            const runawaySpool =
                `CREATE TEMP TABLE "${spool}" AS SELECT value FROM (` +
                'WITH RECURSIVE runaway(value) AS (' +
                'SELECT 1 UNION ALL SELECT value + 1 FROM runaway WHERE value < 100000000' +
                ') SELECT value FROM runaway)';
            const controller = new AbortController();
            const cancellation = new DOMException('Cancelled native export spool', 'AbortError');
            const startedAt = Date.now();
            const create = activeRawWorker.call(
                'queryExportSpool',
                spoolArgs(runawaySpool, 5000),
                7000,
                controller.signal
            );
            const cancelTimer = setTimeout(() => controller.abort(cancellation), 100);
            try {
                await assert.rejects(create, error => error === cancellation);
            } finally {
                clearTimeout(cancelTimer);
                const drop = `DROP TABLE IF EXISTS temp."${spool}"`;
                await activeRawWorker.call(
                    'queryExportSpool',
                    spoolArgs(drop, 1000),
                    3000
                );
            }
            assert.ok(
                Date.now() - startedAt < 1500,
                'host cancellation must interrupt the spool inside SQLite'
            );

            const finiteCreate = `CREATE TEMP TABLE "${spool}" AS SELECT 'healthy' AS value`;
            await activeRawWorker.call(
                'queryExportSpool',
                spoolArgs(finiteCreate, 1000),
                3000
            );
            const read =
                `SELECT CAST(rowid AS TEXT), * FROM "${spool}" ` +
                'WHERE rowid > ? ORDER BY rowid LIMIT 1';
            const healthy = await activeRawWorker.call<{ values: unknown[][] }>(
                'queryExportSpool',
                spoolArgs(read, 1000, [0]),
                3000
            );
            assert.strictEqual(healthy.values[0]?.[1], 'healthy');
            const finalDrop = `DROP TABLE IF EXISTS temp."${spool}"`;
            await activeRawWorker.call(
                'queryExportSpool',
                spoolArgs(finalDrop, 1000),
                3000
            );
        });

        await testContext.test('keeps the worker and edit connection healthy after interruptions', async () => {
            const health = await activeRawWorker.call<{ values: unknown[][] }>('query', [
                'SELECT 6 * 7 AS value'
            ]);
            assert.deepStrictEqual(health.values, [[42]]);

            await activeRawWorker.call('run', [
                'CREATE TABLE native_interrupt_health (id INTEGER PRIMARY KEY, value TEXT)'
            ]);
            await activeRawWorker.call('run', [
                "INSERT INTO native_interrupt_health(value) VALUES ('before')"
            ]);
            await activeRawWorker.call('run', [
                "UPDATE native_interrupt_health SET value = 'after' WHERE id = 1"
            ]);
            const edited = await activeRawWorker.call<{ values: unknown[][] }>('query', [
                'SELECT id, value FROM native_interrupt_health'
            ]);
            assert.deepStrictEqual(edited.values, [[1, 'after']]);
        });

        await testContext.test('keeps bounded reads on the sync savepoint snapshot', async () => {
            await activeRawWorker.call('run', [
                'CREATE TABLE native_bounded_snapshot (value INTEGER)'
            ]);
            await activeRawWorker.call('run', [
                'INSERT INTO native_bounded_snapshot VALUES (1)'
            ]);
            await activeRawWorker.call('run', ['SAVEPOINT native_bounded_snapshot_read']);
            try {
                await activeRawWorker.call('run', [
                    'INSERT INTO native_bounded_snapshot VALUES (2)'
                ]);
                const sql = 'SELECT count(*) AS value FROM native_bounded_snapshot';
                const result = await activeRawWorker.call<{ values: unknown[][] }>(
                    'queryBounded',
                    boundedArgs(sql, 1000),
                    3000
                );
                assert.deepStrictEqual(
                    result.values,
                    [[2]],
                    'a second connection would miss the uncommitted row'
                );
            } finally {
                await activeRawWorker.call('run', [
                    'ROLLBACK TO native_bounded_snapshot_read'
                ]);
                await activeRawWorker.call('run', ['RELEASE native_bounded_snapshot_read']);
            }
        });

        await testContext.test('leaves an already query_only connection query_only after a console read', async () => {
            const boundary = '/*sqlite_explorer_boundary_native_query_only*/';
            await activeRawWorker.call('run', ['PRAGMA query_only = ON']);
            try {
                const result = await activeRawWorker.call<{ values: unknown[][] }>(
                    'workspaceQuery',
                    ['SELECT 7 AS value', boundary, [], ['value'], 1000]
                );
                assert.deepStrictEqual(result.values, [[7]]);
                const state = await activeRawWorker.call<{ values: unknown[][] }>('query', ['PRAGMA query_only']);
                assert.deepStrictEqual(state.values, [[1]]);
            } finally {
                await activeRawWorker.call('run', ['PRAGMA query_only = OFF']);
            }
        });
        activeRawWorker.stop();
        rawWorker = undefined;

        bundle = await createNativeDatabaseConnection(vscode.Uri.file(repoRoot));
        const readOnlyDatabasePath = path.join(testDir, 'native-smoke-read-only.sqlite');
        fs.copyFileSync(databasePath, readOnlyDatabasePath);
        fs.chmodSync(readOnlyDatabasePath, 0o444);
        await testContext.test('detects an OS-read-only native database before exposing edit controls', async () => {
            const readOnlyConnection = await bundle!.establishConnection(
                vscode.Uri.file(readOnlyDatabasePath),
                'native-smoke-read-only.sqlite'
            );
            assert.strictEqual(readOnlyConnection.isReadOnly, true);
            const result = await readOnlyConnection.databaseOps.executeQuery('PRAGMA integrity_check');
            assert.strictEqual(result[0]?.rows[0]?.[0], 'ok');
        });
        fs.chmodSync(readOnlyDatabasePath, 0o644);
        const connection = await bundle.establishConnection(
            vscode.Uri.file(databasePath),
            'native-smoke.sqlite'
        );
        const engine = connection.databaseOps;

        await testContext.test('refuses SQL-level ATTACH through the native host operations', async () => {
            // The read-only copy is an existing database the bound path does
            // not cover; before the guard this attached it and read through it.
            await assert.rejects(
                engine.executeQuery(`SELECT 1; ATTACH '${readOnlyDatabasePath.replaceAll("'", "''")}' AS smoke_attached`),
                /ERR_NATIVE_SQL_ATTACH_BLOCKED/
            );
            const schemas = await engine.executeQuery('PRAGMA database_list');
            assert.deepStrictEqual(
                schemas[0].rows.map(row => row[1]).filter(name => name !== 'main' && name !== 'temp'),
                []
            );
            assert.deepStrictEqual((await engine.executeQuery('SELECT 1 AS ok'))[0].rows, [[1]]);
        });

        await testContext.test('refuses the PRAGMAs that set a file path, in both forms, before they reach the file system', async () => {
            // The runtime's authorizer refuses them at compile time; the worker
            // reports that with its coded refusal. Nothing the extension sends
            // uses them, so even the internal path must not run them.
            const pathDirectory = fs.mkdtempSync(path.join(testDir, 'path-pragmas-'));
            const target = path.join(pathDirectory, 'chosen');
            const quoted = `'${target.replaceAll("'", "''")}'`;
            for (const pragma of ['temp_store_directory', 'data_store_directory', 'lock_proxy_file']) {
                for (const sql of [`PRAGMA ${pragma} = ${quoted}`, `PRAGMA ${pragma}`, `PRAGMA main.${pragma}`, `EXPLAIN PRAGMA ${pragma} = ${quoted}`]) {
                    await assert.rejects(engine.executeQuery(sql), /set a file path through a PRAGMA\. \(ERR_NATIVE_SQL_ATTACH_BLOCKED\)/, sql);
                }
            }
            // A write takes the lock a proxy file would have moved.
            await engine.executeQuery('CREATE TEMP TABLE path_pragma_probe (a)');
            await engine.executeQuery('INSERT INTO path_pragma_probe VALUES (1)');
            assert.deepStrictEqual(fs.readdirSync(pathDirectory), []);
            assert.ok(!fs.readdirSync(testDir).some(name => name.endsWith('-conch')), 'a lock proxy file appeared');
            assert.deepStrictEqual((await engine.executeQuery('SELECT 1 AS ok'))[0].rows, [[1]]);
        });

        await testContext.test('serializes through an isolated native snapshot', async () => {
            const snapshot = await engine.serializeDatabase();
            assert.strictEqual(
                Buffer.from(snapshot.subarray(0, 16)).toString('binary'),
                'SQLite format 3\0'
            );
        });

        await testContext.test('marks native rows read-only when a declared rowid shadows identity', async () => {
            await engine.executeQuery(
                'CREATE TABLE native_shadowed_grid_identity ("rowid" INTEGER, value TEXT); ' +
                "INSERT INTO native_shadowed_grid_identity(rowid, value) VALUES (7, 'first'), (7, 'second')"
            );

            const page = await engine.fetchTableData('native_shadowed_grid_identity', {
                columns: ['rowid', 'rowid', 'value'],
                limit: 10,
                offset: 0
            });

            assert.ok(page.rows.every(row => isReadOnlyPrimaryKeyRecordId(row[0])));
            assert.deepStrictEqual(page.rows.map(row => row.slice(1)), [
                [7, 'first'],
                [7, 'second']
            ]);
            assert.match(page.readOnlyRowReasons?.[0] ?? '', /read-only.*declared.*rowid/i);
            assert.match(page.readOnlyRowReasons?.[1] ?? '', /read-only.*declared.*rowid/i);
        });

        await testContext.test('loads a maximum-width native table whose declared rowid shadows identity', async () => {
            const dataColumns = Array.from({ length: 1999 }, (_, index) => `c${index}`);
            await engine.executeQuery(
                `CREATE TABLE native_shadowed_wide ("rowid" TEXT, ` +
                `${dataColumns.map(name => `"${name}"`).join(', ')}); ` +
                "INSERT INTO native_shadowed_wide(rowid, c0) VALUES ('declared', 'visible')"
            );

            const page = await engine.fetchTableData('native_shadowed_wide', {
                columns: ['rowid', 'rowid', ...dataColumns],
                limit: 1,
                offset: 0
            });

            assert.strictEqual(page.rows.length, 1);
            assert.ok(isReadOnlyPrimaryKeyRecordId(page.rows[0][0]));
            assert.strictEqual(page.rows[0][1], 'declared');
            assert.strictEqual(page.rows[0][2], 'visible');
        });

        await testContext.test('keeps a native declared INTEGER PRIMARY KEY rowid alias editable', async () => {
            await engine.executeQuery(
                'CREATE TABLE native_intrinsic_rowid_alias ("rowid" INTEGER PRIMARY KEY, value TEXT); ' +
                "INSERT INTO native_intrinsic_rowid_alias(rowid, value) VALUES (7, 'before')"
            );

            const page = await engine.fetchTableData('native_intrinsic_rowid_alias', {
                columns: ['rowid', 'rowid', 'value'],
                limit: 10,
                offset: 0
            });
            assert.strictEqual(page.rows[0][0], 7);
            assert.strictEqual(isReadOnlyPrimaryKeyRecordId(page.rows[0][0]), false);

            await engine.updateCell('native_intrinsic_rowid_alias', 7, 'value', 'after');
            assert.deepStrictEqual(
                (await engine.executeQuery(
                    'SELECT rowid, value FROM native_intrinsic_rowid_alias'
                ))[0].rows,
                [[7, 'after']]
            );
        });

        await testContext.test('tracks native INTEGER PRIMARY KEY rowid changes through history', async () => {
            await engine.executeQuery(
                'CREATE TABLE native_remapped_rowid_history (' +
                'id INTEGER PRIMARY KEY, ' +
                'doubled INTEGER GENERATED ALWAYS AS (id * 2) STORED, ' +
                'note TEXT, payload TEXT); ' +
                "INSERT INTO native_remapped_rowid_history(id, note, payload) " +
                "VALUES (3, 'before', '{\"n\":9007199254740993}')"
            );

            const [singleCell] = await engine.updateCellBatch(
                'native_remapped_rowid_history',
                [{ rowId: 3, column: 'id', value: 34 }]
            );
            const remapped = singleCell.newRowId ?? singleCell.rowId;
            assert.strictEqual(remapped, 34);
            const singleModification = {
                label: 'Update id',
                description: 'Update native_remapped_rowid_history.id',
                modificationType: 'cell_update' as const,
                targetTable: 'native_remapped_rowid_history',
                targetRowId: 3,
                newTargetRowId: remapped,
                targetColumn: 'id',
                priorValue: singleCell.priorValue,
                newValue: singleCell.newValue,
                operation: singleCell.operation,
                priorState: singleCell.priorState,
                postState: singleCell.postState
            };
            await engine.undoModification(singleModification);
            assert.deepStrictEqual(
                (await engine.executeQuery(
                    'SELECT id, doubled, note, payload FROM native_remapped_rowid_history'
                ))[0].rows,
                [[3, 6, 'before', '{"n":9007199254740993}']]
            );
            await engine.redoModification(singleModification);
            assert.deepStrictEqual(
                (await engine.executeQuery(
                    'SELECT id, doubled, note, payload FROM native_remapped_rowid_history'
                ))[0].rows,
                [[34, 68, 'before', '{"n":9007199254740993}']]
            );
            await engine.undoModification(singleModification);

            const affectedCells = await engine.updateCellBatch(
                'native_remapped_rowid_history',
                [
                    { rowId: 3, column: 'id', value: 44 },
                    { rowId: 3, column: 'note', value: 'after' },
                    {
                        rowId: 3,
                        column: 'payload',
                        value: '{"added":true}',
                        operation: 'json_patch'
                    }
                ]
            );
            assert.deepStrictEqual(affectedCells.map(cell => cell.newRowId), [44, 44, 44]);
            const batchModification = {
                label: 'Update row',
                description: 'Update native remapped row',
                modificationType: 'cell_update' as const,
                targetTable: 'native_remapped_rowid_history',
                affectedCells
            };
            await engine.undoModification(batchModification);
            assert.deepStrictEqual(
                (await engine.executeQuery(
                    'SELECT id, doubled, note, payload FROM native_remapped_rowid_history'
                ))[0].rows,
                [[3, 6, 'before', '{"n":9007199254740993}']]
            );
            await engine.redoModification(batchModification);
            assert.deepStrictEqual(
                (await engine.executeQuery(
                    'SELECT id, doubled, note, payload FROM native_remapped_rowid_history'
                ))[0].rows,
                [[44, 88, 'after', '{"n":9007199254740993,"added":true}']]
            );
        });

        await testContext.test('canonicalizes a native exact int64 alias edit from rowid zero', async () => {
            await engine.executeQuery(
                'CREATE TABLE native_coerced_rowid_alias (id INTEGER PRIMARY KEY, value TEXT); ' +
                "INSERT INTO native_coerced_rowid_alias(id, value) VALUES (0, 'kept')"
            );
            const newRowId = await engine.updateCell(
                'native_coerced_rowid_alias',
                0,
                'id',
                '09223372036854775807'
            );
            assert.strictEqual(newRowId, '9223372036854775807');
            assert.deepStrictEqual(
                (await engine.executeQuery(
                    'SELECT CAST(id AS TEXT), value FROM native_coerced_rowid_alias'
                ))[0].rows,
                [['9223372036854775807', 'kept']]
            );
        });

        await testContext.test('rolls back a native alias edit with a substituting trigger', async () => {
            await engine.executeQuery(
                'CREATE TABLE native_triggered_rowid_alias ' +
                '(id INTEGER PRIMARY KEY, value TEXT); ' +
                "INSERT INTO native_triggered_rowid_alias VALUES (5, 'target'), (8, 'decoy'); " +
                'CREATE TRIGGER native_substitute_rowid_alias ' +
                'AFTER UPDATE OF id ON native_triggered_rowid_alias BEGIN ' +
                'UPDATE native_triggered_rowid_alias SET id = 107 WHERE rowid = NEW.rowid; ' +
                'UPDATE native_triggered_rowid_alias SET id = NEW.id WHERE rowid = 8; ' +
                'END'
            );
            await assert.rejects(
                engine.updateCell('native_triggered_rowid_alias', 5, 'id', '0007'),
                /rowid identity.*UPDATE trigger|UPDATE trigger.*rowid identity/i
            );
            assert.deepStrictEqual(
                (await engine.executeQuery(
                    'SELECT id, value FROM native_triggered_rowid_alias ORDER BY id'
                ))[0].rows,
                [[5, 'target'], [8, 'decoy']]
            );
        });

        await testContext.test('rolls back a native non-alias edit with a substituting trigger', async () => {
            await engine.executeQuery(
                'CREATE TABLE native_triggered_non_alias ' +
                '(id INTEGER PRIMARY KEY, note TEXT); ' +
                "INSERT INTO native_triggered_non_alias VALUES (5, 'target'), (8, 'decoy'); " +
                'CREATE TRIGGER native_substitute_non_alias ' +
                'AFTER UPDATE OF note ON native_triggered_non_alias BEGIN ' +
                'UPDATE native_triggered_non_alias SET id = 105 WHERE rowid = NEW.rowid; ' +
                'UPDATE native_triggered_non_alias SET id = NEW.id WHERE rowid = 8; ' +
                'END'
            );
            await assert.rejects(
                engine.updateCell('native_triggered_non_alias', 5, 'note', 'changed'),
                /UPDATE trigger.*target table.*rowid identity/i
            );
            assert.deepStrictEqual(
                (await engine.executeQuery(
                    'SELECT id, note FROM native_triggered_non_alias ORDER BY id'
                ))[0].rows,
                [[5, 'target'], [8, 'decoy']]
            );
        });

        await testContext.test('rejects a descendant native trigger that can substitute the rowid', async () => {
            await engine.executeQuery(
                'CREATE TABLE native_nested_trigger_target ' +
                '(id INTEGER PRIMARY KEY, note TEXT); ' +
                "INSERT INTO native_nested_trigger_target VALUES (5, 'target'), (8, 'decoy'); " +
                'CREATE VIEW native_nested_trigger_hop AS ' +
                'SELECT id, note FROM native_nested_trigger_target; ' +
                'CREATE TRIGGER native_nested_trigger_writer ' +
                'INSTEAD OF INSERT ON native_nested_trigger_hop BEGIN ' +
                'UPDATE native_nested_trigger_target SET id = 105 WHERE id = NEW.id; ' +
                'UPDATE native_nested_trigger_target SET id = NEW.id WHERE id = 8; ' +
                'END; ' +
                'CREATE TRIGGER native_nested_trigger_entry ' +
                'AFTER UPDATE OF note ON native_nested_trigger_target BEGIN ' +
                'INSERT INTO native_nested_trigger_hop VALUES (NEW.id, NEW.note); ' +
                'END'
            );
            await assert.rejects(
                engine.updateCell('native_nested_trigger_target', 5, 'note', 'changed'),
                /UPDATE trigger.*target table.*rowid identity/i
            );
            assert.deepStrictEqual(
                (await engine.executeQuery(
                    'SELECT id, note FROM native_nested_trigger_target ORDER BY id'
                ))[0].rows,
                [[5, 'target'], [8, 'decoy']]
            );
        });

        await testContext.test('rejects a native trigger side effect that cannot be undone', async () => {
            await engine.executeQuery(
                'CREATE TABLE native_harmless_audit_target ' +
                '(id INTEGER PRIMARY KEY, note TEXT); ' +
                'CREATE TABLE native_harmless_audit_events (target_id INTEGER, note TEXT); ' +
                "INSERT INTO native_harmless_audit_target VALUES (5, 'before'); " +
                'CREATE TRIGGER native_record_harmless_audit ' +
                'AFTER UPDATE OF id ON native_harmless_audit_target BEGIN ' +
                'INSERT INTO native_harmless_audit_events VALUES (NEW.id, NEW.note); ' +
                'END'
            );
            await assert.rejects(
                engine.updateCell(
                    'native_harmless_audit_target',
                    5,
                    'id',
                    6
                ),
                /UPDATE trigger.*undo history/i
            );
            assert.deepStrictEqual(
                (await engine.executeQuery(
                    'SELECT id, note, (SELECT count(*) FROM native_harmless_audit_events) ' +
                    'FROM native_harmless_audit_target'
                ))[0].rows,
                [[5, 'before', 0]]
            );
        });

        await testContext.test('rejects native INSERT/DELETE side effects outside undo history', async () => {
            await engine.executeQuery(
                'PRAGMA foreign_keys = ON; ' +
                'CREATE TABLE native_insert_history_target (id INTEGER PRIMARY KEY); ' +
                'CREATE TABLE native_insert_history_audit (id INTEGER); ' +
                'CREATE TRIGGER native_insert_history_trigger ' +
                'AFTER INSERT ON native_insert_history_target BEGIN ' +
                'INSERT INTO native_insert_history_audit VALUES (NEW.id); END; ' +
                'CREATE TABLE native_delete_history_target (id INTEGER PRIMARY KEY); ' +
                'INSERT INTO native_delete_history_target VALUES (1); ' +
                'CREATE TRIGGER native_delete_history_trigger ' +
                'BEFORE DELETE ON native_delete_history_target BEGIN ' +
                'SELECT RAISE(IGNORE); END; ' +
                'CREATE TABLE native_delete_parent (id INTEGER PRIMARY KEY); ' +
                'CREATE TABLE native_delete_child (' +
                'parent_id INTEGER REFERENCES native_delete_parent(id) ON DELETE CASCADE); ' +
                'INSERT INTO native_delete_parent VALUES (1); ' +
                'INSERT INTO native_delete_child VALUES (1)'
            );

            await assert.rejects(
                engine.insertRow('native_insert_history_target', { id: 1 }),
                /INSERT trigger.*undo history/i
            );
            await assert.rejects(
                engine.deleteRows('native_delete_history_target', [1]),
                /DELETE trigger.*undo history/i
            );
            await assert.rejects(
                engine.deleteRows('native_delete_parent', [1]),
                /has dependent rows that a foreign-key action would delete or change/
            );
            assert.deepStrictEqual(
                (await engine.executeQuery(
                    'SELECT ' +
                    '(SELECT count(*) FROM native_insert_history_target), ' +
                    '(SELECT count(*) FROM native_insert_history_audit), ' +
                    '(SELECT count(*) FROM native_delete_history_target), ' +
                    '(SELECT count(*) FROM native_delete_parent), ' +
                    '(SELECT count(*) FROM native_delete_child)'
                ))[0].rows,
                [[0, 0, 1, 1, 1]]
            );
        });

        await testContext.test('guards irreversible native UPDATE foreign-key actions', async () => {
            for (const sql of [
                'PRAGMA foreign_keys = ON',
                'CREATE TABLE native_update_set_null_parent (id INTEGER PRIMARY KEY)',
                'CREATE TABLE native_update_set_null_child (' +
                    'parent_id INTEGER REFERENCES native_update_set_null_parent(id) ' +
                    'ON UPDATE SET NULL)',
                'INSERT INTO native_update_set_null_parent VALUES (1)',
                'INSERT INTO native_update_set_null_child VALUES (1)',
                'CREATE TABLE native_update_set_default_parent (id INTEGER PRIMARY KEY)',
                'CREATE TABLE native_update_set_default_child (' +
                    'parent_id INTEGER DEFAULT 99 ' +
                    'REFERENCES native_update_set_default_parent(id) ON UPDATE SET DEFAULT)',
                'INSERT INTO native_update_set_default_parent VALUES (1), (99)',
                'INSERT INTO native_update_set_default_child VALUES (1)',
                'CREATE TABLE native_update_cascade_parent (id INTEGER PRIMARY KEY)',
                'CREATE TABLE native_update_cascade_child (' +
                    'parent_id INTEGER REFERENCES native_update_cascade_parent(id) ' +
                    'ON UPDATE CASCADE)',
                'INSERT INTO native_update_cascade_parent VALUES (1)',
                'INSERT INTO native_update_cascade_child VALUES (1)'
            ]) {
                await engine.executeQuery(sql);
            }

            await assert.rejects(
                engine.updateCell('native_update_set_null_parent', 1, 'id', 2),
                /has dependent rows that a foreign-key action would change/
            );
            await assert.rejects(
                engine.updateCell('native_update_set_default_parent', 1, 'id', 2),
                /has dependent rows that a foreign-key action would change/
            );
            assert.deepStrictEqual(
                (await engine.executeQuery(
                    'SELECT ' +
                    '(SELECT parent_id FROM native_update_set_null_child), ' +
                    '(SELECT parent_id FROM native_update_set_default_child)'
                ))[0].rows,
                [[1, 1]]
            );

            const [cascadeCell] = await engine.updateCellBatch(
                'native_update_cascade_parent',
                [{ rowId: 1, column: 'id', value: 2 }]
            );
            assert.strictEqual(cascadeCell.newRowId, 2);
            const modification = {
                modificationType: 'cell_update' as const,
                description: 'Update native cascading parent key',
                targetTable: 'native_update_cascade_parent',
                affectedCells: [cascadeCell]
            };
            await engine.undoModification(modification);
            assert.deepStrictEqual(
                (await engine.executeQuery(
                    'SELECT p.id, c.parent_id FROM native_update_cascade_parent p ' +
                    'JOIN native_update_cascade_child c'
                ))[0].rows,
                [[1, 1]]
            );
            await engine.redoModification(modification);
            assert.deepStrictEqual(
                (await engine.executeQuery(
                    'SELECT p.id, c.parent_id FROM native_update_cascade_parent p ' +
                    'JOIN native_update_cascade_child c'
                ))[0].rows,
                [[2, 2]]
            );
        });

        await testContext.test('guards native batch and oversized edits against rowid substitution', async () => {
            await engine.executeQuery(
                'CREATE TABLE native_triggered_batch_substitution ' +
                '(id INTEGER PRIMARY KEY, note TEXT); ' +
                "INSERT INTO native_triggered_batch_substitution VALUES " +
                "(5, 'target'), (8, 'decoy'); " +
                'CREATE TRIGGER native_substitute_batch_rowid ' +
                'AFTER UPDATE OF note ON native_triggered_batch_substitution BEGIN ' +
                'UPDATE native_triggered_batch_substitution SET id = 105 ' +
                'WHERE rowid = NEW.rowid; ' +
                'UPDATE native_triggered_batch_substitution SET id = NEW.id WHERE rowid = 8; ' +
                'END'
            );
            await assert.rejects(
                engine.updateCellBatch('native_triggered_batch_substitution', [{
                    rowId: 5,
                    column: 'note',
                    value: 'changed'
                }]),
                /UPDATE trigger.*target table.*rowid identity/i
            );
            assert.deepStrictEqual(
                (await engine.executeQuery(
                    'SELECT id, note FROM native_triggered_batch_substitution ORDER BY id'
                ))[0].rows,
                [[5, 'target'], [8, 'decoy']]
            );

            const original = 'x'.repeat(32);
            await engine.executeQuery(
                'CREATE TABLE native_triggered_replacement_substitution ' +
                '(id INTEGER PRIMARY KEY, note TEXT); ' +
                `INSERT INTO native_triggered_replacement_substitution VALUES ` +
                `(5, '${original}'), (8, 'decoy'); ` +
                'CREATE TRIGGER native_substitute_replacement_rowid ' +
                'AFTER UPDATE OF note ON native_triggered_replacement_substitution BEGIN ' +
                'UPDATE native_triggered_replacement_substitution SET id = 105 ' +
                'WHERE rowid = NEW.rowid; ' +
                'UPDATE native_triggered_replacement_substitution SET id = NEW.id ' +
                'WHERE rowid = 8; END'
            );
            await assert.rejects(
                engine.replaceOversizedCell(
                    'native_triggered_replacement_substitution',
                    5,
                    'note',
                    'new',
                    { storageClass: 'text', byteLength: 32 },
                    8
                ),
                /UPDATE trigger.*target table.*rowid identity/i
            );
            assert.deepStrictEqual(
                (await engine.executeQuery(
                    'SELECT id, note FROM native_triggered_replacement_substitution ORDER BY id'
                ))[0].rows,
                [[5, original], [8, 'decoy']]
            );
        });

        await testContext.test('marks only native SQLite rowid aliases in table metadata', async () => {
            await engine.executeQuery(
                'CREATE TABLE native_metadata_rowid_alias (id INTEGER PRIMARY KEY, value TEXT); ' +
                'CREATE TABLE native_metadata_desc_pk (id INTEGER PRIMARY KEY DESC, value TEXT); ' +
                'CREATE TABLE native_metadata_table_desc ' +
                '(id INTEGER, value TEXT, PRIMARY KEY(id DESC)); ' +
                'CREATE TABLE native_metadata_named_rowid ' +
                '("rowid" INTEGER PRIMARY KEY, value TEXT); ' +
                'CREATE TABLE native_metadata_named_rowid_desc ' +
                '("rowid" INTEGER PRIMARY KEY DESC, value TEXT)'
            );
            const alias = await engine.getTableInfo('native_metadata_rowid_alias');
            const descending = await engine.getTableInfo('native_metadata_desc_pk');
            const tableDescending = await engine.getTableInfo('native_metadata_table_desc');
            const namedRowid = await engine.getTableInfo('native_metadata_named_rowid');
            const namedRowidDescending = await engine.getTableInfo(
                'native_metadata_named_rowid_desc'
            );
            assert.strictEqual(
                alias.find(column => column.identifier === 'id')?.isRowidAlias,
                true
            );
            assert.strictEqual(
                descending.find(column => column.identifier === 'id')?.isRowidAlias,
                false
            );
            assert.strictEqual(
                tableDescending.find(column => column.identifier === 'id')?.isRowidAlias,
                true
            );
            assert.strictEqual(
                namedRowid.find(column => column.identifier === 'rowid')?.isRowidAlias,
                true
            );
            assert.strictEqual(
                namedRowidDescending.find(
                    column => column.identifier === 'rowid'
                )?.isRowidAlias,
                false
            );
        });

        await testContext.test('rejects a unique declared native rowid as a cell identity', async () => {
            await engine.executeQuery(
                'CREATE TABLE native_unique_shadowed_cell_identity ' +
                '("rowid" INTEGER UNIQUE, value TEXT); ' +
                "INSERT INTO native_unique_shadowed_cell_identity(rowid, value) " +
                "VALUES (7, 'preserved')"
            );

            await assert.rejects(
                engine.updateCell(
                    'native_unique_shadowed_cell_identity',
                    7,
                    'value',
                    'single'
                ),
                /read-only.*declared.*rowid.*identity/i
            );
            await assert.rejects(
                engine.updateCellBatch('native_unique_shadowed_cell_identity', [{
                    rowId: 7,
                    column: 'value',
                    value: 'batch'
                }]),
                /read-only.*declared.*rowid.*identity/i
            );
            assert.deepStrictEqual(
                (await engine.executeQuery(
                    'SELECT rowid, value FROM native_unique_shadowed_cell_identity'
                ))[0].rows,
                [[7, 'preserved']]
            );
        });

        await testContext.test('rejects a native edit whose declared rowid shadows intrinsic identity', async () => {
            await engine.executeQuery(
                'CREATE TABLE native_shadowed_edit_identity ("rowid" INTEGER, value TEXT); ' +
                "INSERT INTO native_shadowed_edit_identity(rowid, value) VALUES (7, 'first'), (7, 'second')"
            );

            await assert.rejects(
                engine.updateCell(
                    'native_shadowed_edit_identity',
                    7,
                    'value',
                    'changed'
                ),
                /read-only.*declared.*rowid.*identity/i
            );

            assert.deepStrictEqual(
                (await engine.executeQuery(
                    'SELECT _rowid_ AS intrinsic_id, rowid AS declared_id, value ' +
                    'FROM native_shadowed_edit_identity ORDER BY _rowid_'
                ))[0].rows,
                [[1, 7, 'first'], [2, 7, 'second']]
            );
        });

        await testContext.test('rolls back a rejected native oversized-cell replacement whose declared rowid matches multiple rows', async () => {
            const original = 'x'.repeat(32);
            await engine.executeQuery(
                'CREATE TABLE native_shadowed_oversized_identity ("rowid" INTEGER, value TEXT); ' +
                'INSERT INTO native_shadowed_oversized_identity(rowid, value) VALUES ' +
                `(7, '${original}'), (7, '${original}')`
            );

            await assert.rejects(
                engine.replaceOversizedCell(
                    'native_shadowed_oversized_identity',
                    7,
                    'value',
                    'new',
                    { storageClass: 'text', byteLength: 32 },
                    8
                ),
                /read-only.*declared.*rowid/i
            );

            assert.deepStrictEqual(
                (await engine.executeQuery(
                    'SELECT _rowid_ AS intrinsic_id, rowid AS declared_id, value ' +
                    'FROM native_shadowed_oversized_identity ORDER BY _rowid_'
                ))[0].rows,
                [[1, 7, original], [2, 7, original]]
            );
        });

        await testContext.test('finds only real native index dependencies before dropping a column', async () => {
            await engine.executeQuery(
                'CREATE TABLE native_index_dependencies (' +
                'keep TEXT, removed TEXT, note TEXT); ' +
                'CREATE UNIQUE INDEX idx_native_unrelated ON native_index_dependencies(' +
                'keep /* , removed) */) WHERE note <> \'(removed)\'; ' +
                'CREATE INDEX idx_native_removed_collate ON native_index_dependencies(' +
                '"removed" COLLATE NOCASE); ' +
                'CREATE INDEX idx_native_removed_partial ON native_index_dependencies(' +
                'keep) WHERE removed IS NOT NULL; ' +
                'CREATE INDEX idx_native_removed_constant_partial ON native_index_dependencies(' +
                'note) WHERE removed IS NOT NULL AND 0; ' +
                "INSERT INTO native_index_dependencies VALUES ('same', 'value', 'active')"
            );

            const dependent = (
                await engine.findDependentIndexes('native_index_dependencies', ['removed'])
            ).sort();
            assert.deepStrictEqual(dependent, [
                'idx_native_removed_collate',
                'idx_native_removed_constant_partial',
                'idx_native_removed_partial'
            ]);

            await engine.deleteColumns(
                'native_index_dependencies',
                ['removed'],
                dependent
            );
            const remaining = await engine.executeQuery(
                "SELECT name FROM sqlite_schema WHERE type = 'index' " +
                "AND tbl_name = 'native_index_dependencies' ORDER BY name"
            );
            assert.deepStrictEqual(remaining[0].rows, [['idx_native_unrelated']]);
            await assert.rejects(
                engine.executeQuery(
                    "INSERT INTO native_index_dependencies(keep, note) VALUES ('same', 'active')"
                ),
                /constraint failed/
            );
        });

        await testContext.test('honors requested NOT NULL on a native TEXT PRIMARY KEY', async () => {
            await engine.createTable('native_text_primary_key', [
                { name: 'key', type: 'TEXT', primaryKey: true, notNull: true },
                { name: 'value', type: 'TEXT', primaryKey: false, notNull: false }
            ]);

            const info = await engine.executeQuery(
                'PRAGMA table_info("native_text_primary_key")'
            );
            assert.strictEqual(info[0].rows[0][3], 1);
            await assert.rejects(
                engine.insertRow('native_text_primary_key', { key: null, value: 'invalid' }),
                /constraint failed/
            );
        });

        await testContext.test('reports SQLite\'s message for failed native statements', async () => {
            // The runtime reported only the generic text of each code, such as
            // "SQL logic error" and "constraint failed".
            await assert.rejects(
                engine.executeQuery('SELECT * FROM native_missing_table'),
                /no such table: native_missing_table/
            );
            await assert.rejects(
                engine.insertRow('native_text_primary_key', { key: null, value: 'invalid' }),
                /NOT NULL constraint failed: native_text_primary_key\.key/
            );
            // Fails while stepping on the thread-pool connection.
            await assert.rejects(
                engine.executeReadQuery('SELECT abs(-9223372036854775807 - 1) AS value'),
                /integer overflow/
            );
        });

        await testContext.test('builds selected native primary-key columns as one NOT NULL composite key', async () => {
            await engine.createTable('native_composite_primary_key', [
                { name: 'tenant', type: 'TEXT', primaryKey: true, notNull: true },
                { name: 'sequence', type: 'INTEGER', primaryKey: true, notNull: true },
                { name: 'value', type: 'TEXT', primaryKey: false, notNull: false }
            ]);

            const info = await engine.executeQuery(
                'PRAGMA table_info("native_composite_primary_key")'
            );
            assert.deepStrictEqual(
                info[0].rows.map(row => [row[1], row[3], row[5]]),
                [
                    ['tenant', 1, 1],
                    ['sequence', 1, 2],
                    ['value', 0, 0]
                ]
            );
            await assert.rejects(
                engine.insertRow('native_composite_primary_key', {
                    tenant: 'north',
                    sequence: null,
                    value: 'invalid'
                }),
                /constraint failed/
            );
        });

        await testContext.test('keeps native INTEGER PRIMARY KEY auto-rowid assignment with NOT NULL', async () => {
            await engine.createTable('native_integer_primary_key', [
                { name: 'id', type: 'INTEGER', primaryKey: true, notNull: true },
                { name: 'value', type: 'TEXT', primaryKey: false, notNull: false }
            ]);

            await engine.insertRow('native_integer_primary_key', {
                id: null,
                value: 'auto'
            });
            const rows = await engine.executeQuery(
                'SELECT id, value FROM "native_integer_primary_key"'
            );
            assert.deepStrictEqual(rows[0].rows, [[1, 'auto']]);
        });

        await testContext.test('rejects direct applyModifications replay on the native backend', async () => {
            await assert.rejects(
                engine.applyModifications([]),
                /applyModifications is not supported on the native backend; history replay uses redoModification/
            );
        });

        await testContext.test('runs column-drop metadata preflight on native SQLite', async () => {
            await engine.executeQuery(
                'CREATE TABLE native_column_drop_preflight (' +
                'tenant TEXT, sequence BLOB, payload TEXT, ' +
                'PRIMARY KEY (tenant, sequence)) WITHOUT ROWID; ' +
                "INSERT INTO native_column_drop_preflight VALUES " +
                "('north', X'0102', char(0) || 'quoted\"'), ('south', X'0304', 'plain')"
            );
            const preflight = buildColumnDropHistorySizePreflight(
                'native_column_drop_preflight',
                ['payload'],
                {
                    kind: 'primaryKey',
                    columns: [
                        { identifier: 'tenant', declaredType: 'TEXT', position: 1 },
                        { identifier: 'sequence', declaredType: 'BLOB', position: 2 }
                    ]
                }
            );
            const resultRows: Array<readonly unknown[] | undefined> = [];
            for (const query of preflight.queries) {
                const result = await engine.executeQuery(query.sql, query.params);
                resultRows.push(result[0]?.rows[0]);
            }

            assert.ok(resultRows.every(row => row?.[0] === 2));
            assert.doesNotThrow(() => assertColumnDropHistoryFitsUndoBudget({
                table: 'native_column_drop_preflight',
                droppedColumnCount: 1,
                preflight,
                resultRows,
                maxSnapshotBytes: 1024 * 1024
            }));
        });

        await testContext.test('rolls back the whole native File Revert when an earlier edit conflicts', async () => {
            const table = 'native_atomic_file_revert';
            await engine.executeQuery(
                `CREATE TABLE ${table} (id INTEGER PRIMARY KEY, value TEXT); ` +
                `INSERT INTO ${table} VALUES (1, 'before')`
            );
            const [cell] = await engine.updateCellBatch(table, [{
                rowId: 1,
                column: 'value',
                value: 'tracked'
            }]);
            const insertedRow = await engine.insertRowWithHistory!(
                table,
                { id: 2, value: 'inserted' }
            );
            await engine.executeQuery(`UPDATE ${table} SET value = 'external' WHERE id = 1`);

            await assert.rejects(
                engine.revertModifications!([
                    {
                        description: 'Tracked native cell update',
                        modificationType: 'cell_update',
                        targetTable: table,
                        targetRowId: 1,
                        targetColumn: 'value',
                        priorValue: cell.priorValue,
                        newValue: cell.newValue,
                        priorState: cell.priorState,
                        postState: cell.postState,
                        operation: cell.operation
                    },
                    {
                        description: 'Tracked native row insert',
                        modificationType: 'row_insert',
                        targetTable: table,
                        targetRowId: insertedRow.rowId,
                        rowData: insertedRow.row,
                        insertedRow
                    }
                ], []),
                /changed outside SQLite Explorer history/i
            );
            assert.deepStrictEqual(
                (await engine.executeQuery(`SELECT id, value FROM ${table} ORDER BY id`))[0].rows,
                [[1, 'external'], [2, 'inserted']]
            );
        });

        await testContext.test('replays native malformed TEXT history from exact database bytes', async () => {
            const table = 'native_malformed_text_history';
            await engine.executeQuery(
                `CREATE TABLE ${table} (` +
                "id INTEGER PRIMARY KEY, value TEXT DEFAULT (CAST(X'80' AS TEXT)))"
            );
            const insertedRow = await engine.insertRowWithHistory!(table, { id: 1 });
            const insertion = {
                modificationType: 'row_insert' as const,
                targetTable: table,
                targetRowId: insertedRow.rowId,
                description: 'Insert native malformed TEXT',
                rowData: insertedRow.row,
                insertedRow
            };

            await engine.undoModification(insertion);
            await engine.redoModification(insertion);
            assert.deepStrictEqual(
                (await engine.executeQuery(
                    `SELECT typeof(value), hex(CAST(value AS BLOB)) FROM ${table}`
                ))[0].rows,
                [['text', '80']]
            );

            const deletedRows = await engine.deleteRows(table, [1]);
            await engine.undoModification({
                modificationType: 'row_delete',
                targetTable: table,
                description: 'Delete native malformed TEXT',
                deletedRows
            });
            assert.deepStrictEqual(
                (await engine.executeQuery(
                    `SELECT typeof(value), hex(CAST(value AS BLOB)) FROM ${table}`
                ))[0].rows,
                [['text', '80']]
            );
        });

        await testContext.test('batches native import history through the bundled worker and keeps undo/redo guards', async () => {
            const table = 'native_batched_import_history';
            await engine.executeQuery(
                `CREATE TABLE ${table} (id INTEGER PRIMARY KEY, value TEXT DEFAULT 'default', ` +
                'payload BLOB, malformed TEXT DEFAULT (CAST(X\'80\' AS TEXT)))'
            );
            // More rows than one queryBatch group, mixed column shapes, and
            // values that must survive the batch transport byte for byte.
            const rows = Array.from({ length: 1100 }, (_, index): Record<string, CellValue> => (
                index % 3 === 0 ? { id: index + 1 }
                    : index % 3 === 1 ? { id: index + 1, value: `v${index}\u0000tail` }
                        : { id: index + 1, payload: new Uint8Array([index & 0xff, 0, 0xff]) }
            ));
            const insertedRows = await engine.insertRowsWithHistory!(table, rows, undefined, 64 * 1024 * 1024);
            assert.strictEqual(insertedRows.length, rows.length);
            const insertion = {
                modificationType: 'row_insert' as const,
                targetTable: table,
                description: 'Batched native import',
                insertedRows
            };
            const state = async () => (await engine.executeQuery(
                `SELECT count(*), sum(octet_length(value)), sum(length(payload)), ` +
                `min(hex(CAST(malformed AS BLOB))), max(hex(CAST(malformed AS BLOB))), ` +
                `sum(value = 'v1' || char(0) || 'tail'), sum(payload = X'0500FF') FROM ${table}`
            ))[0].rows;
            const valueBytes = rows.reduce((sum, row) => sum + Buffer.byteLength(String(row.value ?? 'default')), 0);
            const payloads = rows.map(row => row.payload).filter((payload): payload is Uint8Array => payload instanceof Uint8Array);
            const payloadBytes = payloads.reduce((sum, payload) => sum + payload.byteLength, 0);
            const fiveRows = payloads.filter(payload => payload[0] === 5).length;
            const imported = [[1100, valueBytes, payloadBytes, '80', '80', 1, fiveRows]];
            assert.deepStrictEqual(await state(), imported);

            await engine.undoModification(insertion);
            assert.deepStrictEqual((await state())[0][0], 0);
            await engine.redoModification(insertion);
            assert.deepStrictEqual(await state(), imported);
            assert.deepStrictEqual(insertedRows[5].row.payload, new Uint8Array([5, 0, 0xff]));

            // An external change to any one row must still refuse the whole undo.
            await engine.executeQuery(`UPDATE ${table} SET value = 'external' WHERE id = 1000`);
            await assert.rejects(engine.undoModification(insertion), /changed outside SQLite Explorer history/i);
            assert.deepStrictEqual((await state())[0][0], 1100);
            await engine.executeQuery(`DELETE FROM ${table} WHERE id <> 1000`);
            await assert.rejects(engine.redoModification(insertion), /changed outside SQLite Explorer history/i);
            assert.deepStrictEqual((await state())[0][0], 1);
        });

        await testContext.test('replays native malformed UTF-16LE TEXT without transcoding', async () => {
            const utf16Path = path.join(testDir, 'native-malformed-utf16.sqlite');
            fs.closeSync(fs.openSync(utf16Path, 'w'));
            let utf16Bundle:
                | Awaited<ReturnType<typeof createNativeDatabaseConnection>>
                | undefined;
            try {
                utf16Bundle = await createNativeDatabaseConnection(vscode.Uri.file(repoRoot));
                const utf16Connection = await utf16Bundle.establishConnection(
                    vscode.Uri.file(utf16Path),
                    'native-malformed-utf16.sqlite'
                );
                const utf16Engine = utf16Connection.databaseOps;
                await utf16Engine.executeQuery(
                    'PRAGMA encoding = "UTF-16le"; ' +
                    'CREATE TABLE malformed_utf16_history (' +
                    "id INTEGER PRIMARY KEY, value TEXT DEFAULT (CAST(X'00D8' AS TEXT)), " +
                    "note TEXT DEFAULT 'snowman ☃')"
                );
                assert.strictEqual(
                    (await utf16Engine.executeQuery('PRAGMA encoding'))[0].rows[0][0],
                    'UTF-16le'
                );
                const insertedRow = await utf16Engine.insertRowWithHistory!(
                    'malformed_utf16_history',
                    { id: 1 }
                );
                const insertion = {
                    modificationType: 'row_insert' as const,
                    targetTable: 'malformed_utf16_history',
                    targetRowId: insertedRow.rowId,
                    description: 'Insert native malformed UTF-16LE TEXT',
                    rowData: insertedRow.row,
                    insertedRow
                };

                await utf16Engine.undoModification(insertion);
                await utf16Engine.redoModification(insertion);
                assert.deepStrictEqual(
                    (await utf16Engine.executeQuery(
                        'SELECT typeof(value), hex(CAST(value AS BLOB)), note ' +
                        'FROM malformed_utf16_history'
                    ))[0].rows,
                    [['text', '00D8', 'snowman ☃']]
                );

                const deletedRows = await utf16Engine.deleteRows('malformed_utf16_history', [1]);
                await utf16Engine.undoModification({
                    modificationType: 'row_delete',
                    targetTable: 'malformed_utf16_history',
                    description: 'Delete native malformed UTF-16LE TEXT',
                    deletedRows
                });
                assert.deepStrictEqual(
                    (await utf16Engine.executeQuery(
                        'SELECT typeof(value), hex(CAST(value AS BLOB)), note ' +
                        'FROM malformed_utf16_history'
                    ))[0].rows,
                    [['text', '00D8', 'snowman ☃']]
                );
            } finally {
                utf16Bundle?.workerMethods[Symbol.dispose]();
            }
        });

        await testContext.test('steps native console reads under query_only and restores the connection', async () => {
            // The console read steps under query_only (read_refuses_writes.test.ts).
            const consolePath = path.join(testDir, 'native-console-read.sqlite');
            fs.closeSync(fs.openSync(consolePath, 'w'));
            const image = () => Buffer.concat([consolePath, `${consolePath}-wal`].map(file => (
                fs.existsSync(file) ? fs.readFileSync(file) : Buffer.alloc(0)
            )));
            let consoleBundle:
                | Awaited<ReturnType<typeof createNativeDatabaseConnection>>
                | undefined;
            try {
                const activeBundle = await createNativeDatabaseConnection(
                    vscode.Uri.file(repoRoot), undefined, undefined, 1000
                );
                consoleBundle = activeBundle;
                // A fresh open forgets this connection's analysis state, which
                // DROP TABLE sqlite_stat1 alone does not.
                const reopen = async () => (await activeBundle.establishConnection(
                    vscode.Uri.file(consolePath),
                    'native-console-read.sqlite'
                )).databaseOps;
                let consoleEngine = await reopen();
                const scalar = async (sql: string) => (await consoleEngine.executeQuery(sql))[0].rows[0][0];
                const longRead = 'WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<1000000000) SELECT sum(x) FROM n';
                await consoleEngine.executeQuery('CREATE TABLE analyzed (id INTEGER PRIMARY KEY, label TEXT)');
                await consoleEngine.executeQuery('CREATE INDEX analyzed_label ON analyzed(label)');
                await consoleEngine.executeQuery(
                    'WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x < 200) ' +
                    "INSERT INTO analyzed(label) SELECT 'label' || (x % 7) FROM n"
                );
                const spellings = [
                    'SELECT * FROM pragma_optimize(0x10002)',
                    'SELECT * FROM "pragma_optimize"(0x10002)',
                    'SELECT * FROM [pragma_optimize](0x10002)',
                    'SELECT * FROM `pragma_optimize`(0x10002)',
                    'SELECT * FROM main.pragma_optimize(0x10002)',
                    'SELECT * FROM "MAIN"."Pragma_Optimize"(0x10002)',
                    'SELECT * FROM PrAgMa_OpTiMiZe',
                    'WITH t AS MATERIALIZED (SELECT * FROM pragma_optimize(0x10002)) SELECT count(*) AS n FROM t',
                    'SELECT (SELECT count(*) FROM pragma_optimize(0x10002)) AS n'
                ];
                if (await scalar("SELECT count(*) FROM pragma_module_list WHERE name = 'fts4'") === 1) {
                    await consoleEngine.executeQuery('CREATE VIRTUAL TABLE docs USING fts4(body)');
                    // One segment per statement, so optimize() has segments to merge.
                    for (const body of ['one', 'two', 'three']) {
                        await consoleEngine.executeQuery('INSERT INTO docs VALUES (?)', [body]);
                    }
                    spellings.push('SELECT optimize(docs) AS merged FROM docs LIMIT 1');
                }
                const outcomes = [];
                for (const sql of spellings) {
                    consoleEngine = await reopen();
                    const before = image();
                    const error = await consoleEngine.executeReadQuery(sql).then(
                        () => '',
                        (e: unknown) => e instanceof Error ? e.message : String(e)
                    );
                    const changed = !before.equals(image());
                    const stat1 = await scalar("SELECT count(*) FROM sqlite_schema WHERE name = 'sqlite_stat1'");
                    // Judge every spelling against an unanalyzed database.
                    if (stat1) await consoleEngine.executeQuery('DROP TABLE sqlite_stat1');
                    outcomes.push({ sql, refused: /readonly database/.test(error), stat1, changed });
                }
                assert.deepStrictEqual(
                    outcomes,
                    spellings.map(sql => ({ sql, refused: true, stat1: 0, changed: false }))
                );
                assert.strictEqual(await scalar('PRAGMA query_only'), 0);

                const beforePlan = image();
                assert.ok((await consoleEngine.executeReadQuery(spellings[0], [], true)).rows.length);
                assert.ok(beforePlan.equals(image()), 'Explain compiles the statement without stepping it');

                // The guarded handle is the one stepping the statement, and
                // TEMP objects, CTEs and reading table-valued pragmas still work.
                assert.deepStrictEqual((await consoleEngine.executeReadQuery('SELECT query_only FROM pragma_query_only')).rows, [[1]]);
                await consoleEngine.executeQuery('CREATE TEMP TABLE session_note (note TEXT)');
                await consoleEngine.executeQuery("INSERT INTO session_note VALUES ('temporary')");
                assert.deepStrictEqual((await consoleEngine.executeReadQuery('SELECT note FROM temp.session_note')).rows, [['temporary']]);
                assert.deepStrictEqual(
                    (await consoleEngine.executeReadQuery("SELECT name FROM pragma_table_info('analyzed') ORDER BY cid")).rows,
                    [['id'], ['label']]
                );
                assert.deepStrictEqual(
                    (await consoleEngine.executeReadQuery("WITH c AS (SELECT id FROM analyzed WHERE label = 'label3') SELECT count(*) AS n FROM c")).rows,
                    [[29]]
                );

                // The previous state returns after a failing step, a host
                // cancellation and a worker deadline.
                await assert.rejects(consoleEngine.executeReadQuery('SELECT abs(-9223372036854775807 - 1) AS value'), /integer overflow/);
                assert.strictEqual(await scalar('PRAGMA query_only'), 0);
                const controller = new AbortController();
                const cancel = setTimeout(() => controller.abort(), 100);
                try {
                    await assert.rejects(consoleEngine.executeReadQuery(longRead, [], false, controller.signal));
                    assert.strictEqual(controller.signal.aborted, true);
                } finally { clearTimeout(cancel); }
                assert.strictEqual(await scalar('PRAGMA query_only'), 0);
                await assert.rejects(consoleEngine.executeReadQuery(longRead), /timed out/i);
                assert.strictEqual(await scalar('PRAGMA query_only'), 0);

                // The savepoint was released: a later write reaches the file.
                const beforeWrite = image();
                await consoleEngine.executeQuery("INSERT INTO analyzed(label) VALUES ('written after the console')");
                assert.ok(!beforeWrite.equals(image()));
                assert.strictEqual(await scalar("SELECT count(*) FROM analyzed WHERE label = 'written after the console'"), 1);

                // A read-only open keeps working and returns to its previous state.
                fs.chmodSync(consolePath, 0o444);
                const readOnlyConnection = await activeBundle.establishConnection(
                    vscode.Uri.file(consolePath),
                    'native-console-read.sqlite'
                );
                assert.strictEqual(readOnlyConnection.isReadOnly, true);
                consoleEngine = readOnlyConnection.databaseOps;
                assert.deepStrictEqual((await consoleEngine.executeReadQuery('SELECT count(*) AS n FROM analyzed')).rows, [[201]]);
                await assert.rejects(consoleEngine.executeReadQuery(spellings[0]), /readonly database/);
                assert.strictEqual(await scalar('PRAGMA query_only'), 0);
                assert.strictEqual(await scalar("SELECT count(*) FROM sqlite_schema WHERE name = 'sqlite_stat1'"), 0);
            } finally {
                consoleBundle?.workerMethods[Symbol.dispose]();
                fs.chmodSync(consolePath, 0o644);
            }
        });

        await testContext.test('guards native row history against a second WAL writer', async () => {
            const table = 'native_row_history_wal';
            await engine.executeQuery('PRAGMA journal_mode = WAL');
            await engine.executeQuery(
                `CREATE TABLE ${table} (id INTEGER PRIMARY KEY, value TEXT)`
            );
            const insertedRow = await engine.insertRowWithHistory!(
                table,
                { id: 1, value: 'tracked' }
            );
            await engine.insertRow(table, { id: 2, value: 'delete-me' });

            const writer = new NativeWorkerProcess(binary, workerScript);
            await writer.start();
            try {
                await writer.call('open', [databasePath, false]);
                await writer.call('run', [
                    `UPDATE ${table} SET value = 'external' WHERE id = 1`
                ]);
                await assert.rejects(
                    engine.undoModification({
                        modificationType: 'row_insert',
                        targetTable: table,
                        targetRowId: insertedRow.rowId,
                        description: 'Insert tracked row',
                        rowData: insertedRow.row,
                        insertedRow
                    }),
                    /Row changed outside SQLite Explorer history/i
                );

                const deletedRows = await engine.deleteRows(table, [2]);
                await writer.call('run', [
                    `INSERT INTO ${table} VALUES (2, 'replacement')`
                ]);
                await assert.rejects(
                    engine.undoModification({
                        modificationType: 'row_delete',
                        targetTable: table,
                        description: 'Delete tracked row',
                        affectedRowIds: [2],
                        deletedRows
                    }),
                    /Row changed outside SQLite Explorer history/i
                );
                assert.deepStrictEqual(
                    (await engine.executeQuery(
                        `SELECT id, value FROM ${table} ORDER BY id`
                    ))[0].rows,
                    [[1, 'external'], [2, 'replacement']]
                );
            } finally {
                writer.stop();
            }
        });

        await testContext.test(
            'round-trips native hot-exit history and reverts to the saved checkpoint across modification types',
            async () => {
                const historyPath = path.join(testDir, 'native-history-round-trip.sqlite');
                fs.closeSync(fs.openSync(historyPath, 'w'));
                let historyBundle:
                    | Awaited<ReturnType<typeof createNativeDatabaseConnection>>
                    | undefined;

                const table = 'native_history_round_trip';
                const view = 'native_history_round_trip_view';
                const baselineJson = '{"base":1,"drop":2}';
                const patch = '{"base":9,"added":3}';
                const assertBaselineState = async (ops: typeof engine) => {
                    const rows = await ops.executeQuery(
                        `SELECT rowid, value, json_value FROM ${table} ORDER BY rowid`
                    );
                    assert.deepStrictEqual(rows[0].rows, [
                        [1, 'kept', baselineJson],
                        [2, 'delete-me', '{"row":2}']
                    ]);
                    const columns = await ops.executeQuery(`PRAGMA table_info(${table})`);
                    assert.deepStrictEqual(
                        columns[0].rows.map(row => row[1]),
                        ['value', 'json_value']
                    );
                    const views = await ops.executeQuery(
                        `SELECT name FROM sqlite_schema WHERE type = 'view' AND name = '${view}'`
                    );
                    assert.deepStrictEqual(views[0].rows, []);
                };
                const assertSavedState = async (ops: typeof engine) => {
                    const rows = await ops.executeQuery(
                        `SELECT rowid, value, json_value, history_extra FROM ${table} ORDER BY rowid`
                    );
                    assert.strictEqual(rows[0].rows.length, 2);
                    assert.deepStrictEqual(rows[0].rows[0].slice(0, 2), [1, 'edited']);
                    assert.deepStrictEqual(
                        JSON.parse(rows[0].rows[0][2] as string),
                        { base: 9, drop: 2, added: 3 }
                    );
                    assert.strictEqual(rows[0].rows[0][3], 'history-default');
                    assert.deepStrictEqual(rows[0].rows[1], [
                        3,
                        'inserted',
                        '{}',
                        'history-default'
                    ]);
                    const viewRows = await ops.executeQuery(
                        `SELECT rowid, value FROM ${view} ORDER BY rowid`
                    );
                    assert.deepStrictEqual(viewRows[0].rows, [
                        [1, 'edited'],
                        [3, 'inserted']
                    ]);
                };

                try {
                    historyBundle = await createNativeDatabaseConnection(vscode.Uri.file(repoRoot));
                    let historyConnection = await historyBundle.establishConnection(
                        vscode.Uri.file(historyPath),
                        'native-history-round-trip.sqlite'
                    );
                    let historyEngine = historyConnection.databaseOps;
                    await historyEngine.executeQuery(
                        `CREATE TABLE ${table} (value TEXT, json_value TEXT); ` +
                        `INSERT INTO ${table}(rowid, value, json_value) VALUES ` +
                        `(1, 'kept', '${baselineJson}'), ` +
                        `(2, 'delete-me', '{"row":2}')`
                    );

                    const tracker = new ModificationTracker<LabeledModification>();
                    const modifications: LabeledModification[] = [];
                    const record = (entry: LabeledModification) => {
                        modifications.push(entry);
                        tracker.record(entry);
                    };

                    const [setCell] = await historyEngine.updateCellBatch(table, [{
                        rowId: 1,
                        column: 'value',
                        value: 'edited'
                    }]);
                    record({
                        label: 'Set native cell',
                        description: 'Set native cell',
                        modificationType: 'cell_update',
                        targetTable: table,
                        targetRowId: 1,
                        targetColumn: 'value',
                        priorValue: setCell.priorValue,
                        newValue: setCell.newValue,
                        operation: setCell.operation,
                        priorState: setCell.priorState,
                        postState: setCell.postState
                    });

                    const [jsonCell] = await historyEngine.updateCellBatch(table, [{
                        rowId: 1,
                        column: 'json_value',
                        value: patch,
                        operation: 'json_patch'
                    }]);
                    record({
                        label: 'Patch native JSON cell',
                        description: 'Patch native JSON cell',
                        modificationType: 'cell_update',
                        targetTable: table,
                        targetRowId: 1,
                        targetColumn: 'json_value',
                        priorValue: jsonCell.priorValue,
                        newValue: jsonCell.newValue,
                        operation: jsonCell.operation,
                        priorState: jsonCell.priorState,
                        postState: jsonCell.postState
                    });

                    const insertedRow = await historyEngine.insertRowWithHistory!(table, {
                        value: 'inserted',
                        json_value: '{}'
                    });
                    assert.strictEqual(insertedRow.rowId, 3);
                    record({
                        label: 'Insert native row',
                        description: 'Insert native row',
                        modificationType: 'row_insert',
                        targetTable: table,
                        targetRowId: insertedRow.rowId,
                        rowData: insertedRow.row,
                        insertedRow
                    });

                    const deletedRows = await historyEngine.deleteRows(table, [2]);
                    assert.ok(deletedRows);
                    record({
                        label: 'Delete native row',
                        description: 'Delete native row',
                        modificationType: 'row_delete',
                        targetTable: table,
                        affectedRowIds: [2],
                        deletedRows
                    });

                    const columnAddBeforeSnapshot = {
                        tableSql: `CREATE TABLE ${table} (value TEXT, json_value TEXT)`,
                        columns: ['value', 'json_value'],
                        identity: { kind: 'rowid' as const },
                        schemaObjects: []
                    };
                    const columnAddSnapshot = await historyEngine.addColumn(
                        table,
                        'history_extra',
                        'TEXT',
                        'history-default',
                        columnAddBeforeSnapshot
                    );
                    record({
                        label: 'Add native column',
                        description: 'Add native column',
                        modificationType: 'column_add',
                        targetTable: table,
                        targetColumn: 'history_extra',
                        columnDef: { type: 'TEXT', defaultValue: 'history-default' },
                        columnAddBeforeSnapshot,
                        columnAddSnapshot
                    });

                    const viewDefinition = await historyEngine.createView(
                        view,
                        `SELECT rowid, value FROM ${table}`
                    );
                    record({
                        label: 'Create native view',
                        description: 'Create native view',
                        modificationType: 'view_create',
                        targetTable: view,
                        viewDefAfter: viewDefinition
                    });

                    await assertSavedState(historyEngine);
                    await tracker.createCheckpoint();
                    for (let index = modifications.length - 1; index >= 0; index--) {
                        const entry = tracker.stepBack();
                        assert.strictEqual(entry, modifications[index]);
                        await historyEngine.undoModification(entry!);
                    }
                    await assertBaselineState(historyEngine);

                    const backup = tracker.serialize();
                    historyBundle.workerMethods[Symbol.dispose]();
                    historyBundle = undefined;

                    historyBundle = await createNativeDatabaseConnection(vscode.Uri.file(repoRoot));
                    historyConnection = await historyBundle.establishConnection(
                        vscode.Uri.file(historyPath),
                        'native-history-round-trip.sqlite'
                    );
                    historyEngine = historyConnection.databaseOps;
                    const restoredTracker = ModificationTracker.deserialize<LabeledModification>(backup);

                    await reconcileRestoredDatabase(
                        historyEngine,
                        restoredTracker,
                        'native'
                    );
                    await assertBaselineState(historyEngine);
                    assert.strictEqual(restoredTracker.canStepForward, true);

                    await revertDatabaseToSaved(historyEngine, restoredTracker);
                    await assertSavedState(historyEngine);
                    assert.strictEqual(restoredTracker.hasUncommittedChanges(), false);
                } finally {
                    historyBundle?.workerMethods[Symbol.dispose]();
                }
            }
        );

        await engine.executeQuery(
            'CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT, email TEXT)'
        );
        await engine.executeQuery(
            'CREATE TABLE orders (id INTEGER PRIMARY KEY, order_number TEXT, user_id INTEGER, status TEXT, total_amount REAL, created_at TEXT)'
        );
        await engine.executeQuery(
            'CREATE TABLE order_items (id INTEGER PRIMARY KEY, order_id INTEGER, price REAL)'
        );

        await testContext.test('carries exact unsafe INTEGER text through native table fetches', async () => {
            await engine.executeQuery(
                'CREATE TABLE native_unsafe_integers (value); ' +
                'INSERT INTO native_unsafe_integers(value) VALUES ' +
                '(9007199254740993), (9223372036854775807), (-9223372036854775808)'
            );
            const result = await engine.fetchTableData('native_unsafe_integers', {
                columns: ['value'],
                globalFilterColumns: ['value'],
                globalFilter: '993',
                limit: 10,
                offset: 0
            });

            assert.strictEqual(result.rows[0][0], 9007199254740992);
            assert.strictEqual(result.exactIntegerTexts?.[0]?.[0], '9007199254740993');

            const collect = async (format: 'csv' | 'excel' | 'json' | 'sql') => {
                const chunks: string[] = [];
                await streamTableExport(
                    engine,
                    'native_unsafe_integers',
                    ['value'],
                    { format },
                    { write: async chunk => { chunks.push(chunk); } }
                );
                return chunks.join('');
            };
            const decimalLines =
                '9007199254740993\n' +
                '9223372036854775807\n' +
                '-9223372036854775808';
            assert.strictEqual(await collect('csv'), `value\n${decimalLines}`);
            assert.strictEqual(await collect('excel'), `\uFEFFvalue\n${decimalLines}`);
            assert.strictEqual(
                await collect('json'),
                '[\n' +
                '  {\n    "value": 9007199254740993\n  },\n' +
                '  {\n    "value": 9223372036854775807\n  },\n' +
                '  {\n    "value": -9223372036854775808\n  }\n' +
                ']'
            );
            const sql = await collect('sql');
            assert.strictEqual(
                sql,
                'INSERT INTO "native_unsafe_integers" ("value") VALUES (9007199254740993);\n' +
                'INSERT INTO "native_unsafe_integers" ("value") VALUES (9223372036854775807);\n' +
                'INSERT INTO "native_unsafe_integers" ("value") VALUES (-9223372036854775808);'
            );
            await engine.executeQuery('CREATE TABLE native_unsafe_integer_copy (value)');
            await engine.executeQuery(
                sql.replaceAll('"native_unsafe_integers"', '"native_unsafe_integer_copy"')
            );
            const restored = await engine.executeQuery(
                'SELECT typeof(value), CAST(value AS TEXT) ' +
                'FROM native_unsafe_integer_copy ORDER BY rowid'
            );
            assert.deepStrictEqual(restored[0].rows, [
                ['integer', '9007199254740993'],
                ['integer', '9223372036854775807'],
                ['integer', '-9223372036854775808']
            ]);
        });

        await testContext.test('matches WASM/demo bounded TEXT and BLOB grid previews', async () => {
            await engine.executeQuery(
                'CREATE TABLE native_contained_cells (text_value TEXT, blob_value BLOB); ' +
                "INSERT INTO native_contained_cells VALUES ('😀😀😀', x'000102030405060708090a0b'); " +
                "INSERT INTO native_contained_cells VALUES ('ok', x'0102')"
            );
            const page = await engine.fetchTableData('native_contained_cells', {
                columns: ['rowid', 'text_value', 'blob_value'],
                orderBy: 'rowid',
                limit: 2,
                offset: 0,
                maxInlineCellBytes: 8,
                maxPageResponseBytes: 64
            });

            assert.deepStrictEqual(page.rows[0], [
                1,
                '😀😀',
                Uint8Array.from([0, 1, 2, 3, 4, 5, 6, 7])
            ]);
            assert.deepStrictEqual(page.rows[1], [2, 'ok', Uint8Array.from([1, 2])]);
            assert.deepStrictEqual(page.oversizedCells, {
                0: {
                    1: { storageClass: 'text', byteLength: 12 },
                    2: { storageClass: 'blob', byteLength: 12 }
                }
            });

            const small = await engine.fetchTableData('native_contained_cells', {
                columns: ['rowid', 'text_value', 'blob_value'],
                filters: [{ column: 'text_value', value: 'ok' }],
                limit: 1,
                offset: 0,
                maxInlineCellBytes: 8,
                maxPageResponseBytes: 64
            });
            assert.deepStrictEqual(small.rows, [[2, 'ok', Uint8Array.from([1, 2])]]);
            assert.strictEqual(small.oversizedCells, undefined);
        });

        await testContext.test('clips aggregate BLOB previews before native worker transport', async () => {
            await engine.executeQuery(
                'CREATE TABLE native_predecode_page_bound (a BLOB, b BLOB, c BLOB, d BLOB); ' +
                'INSERT INTO native_predecode_page_bound VALUES ' +
                '(zeroblob(300), zeroblob(300), zeroblob(300), zeroblob(300)), ' +
                '(zeroblob(300), zeroblob(300), zeroblob(300), zeroblob(300)), ' +
                '(zeroblob(300), zeroblob(300), zeroblob(300), zeroblob(300)), ' +
                '(zeroblob(300), zeroblob(300), zeroblob(300), zeroblob(300))'
            );
            const page = await engine.fetchTableData('native_predecode_page_bound', {
                columns: ['rowid', 'a', 'b', 'c', 'd'],
                orderBy: 'rowid',
                limit: 4,
                offset: 0,
                maxInlineCellBytes: 1024 * 1024,
                maxPageResponseBytes: 80
            });

            assert.strictEqual(page.rows.length, 4);
            for (let rowIndex = 0; rowIndex < page.rows.length; rowIndex++) {
                for (let columnIndex = 1; columnIndex < 5; columnIndex++) {
                    const value = page.rows[rowIndex][columnIndex];
                    assert.ok(value instanceof Uint8Array);
                    assert.strictEqual(value.byteLength, 4);
                    assert.deepStrictEqual(page.oversizedCells?.[rowIndex]?.[columnIndex], {
                        storageClass: 'blob',
                        byteLength: 300
                    });
                }
            }
        });

        await testContext.test('guards and replaces an oversized native cell without a prior payload read', async () => {
            await engine.executeQuery(
                'CREATE TABLE native_stage_d (payload BLOB); ' +
                'INSERT INTO native_stage_d(payload) VALUES (zeroblob(2048))'
            );

            await assert.rejects(
                engine.updateCell(
                    'native_stage_d',
                    1,
                    'payload',
                    new Uint8Array(1025),
                    undefined,
                    1024
                ),
                (error: unknown) => {
                    assert.ok(error instanceof CellEditPolicyError);
                    assert.strictEqual(error.actualBytes, 1025);
                    assert.strictEqual(error.limitBytes, 1024);
                    return true;
                }
            );
            await assert.rejects(
                engine.updateCell(
                    'native_stage_d',
                    1,
                    'payload',
                    Uint8Array.from([1, 2, 3]),
                    undefined,
                    1024
                ),
                (error: unknown) => {
                    assert.ok(error instanceof OversizedCellReplacementRequiredError);
                    assert.strictEqual(error.storageClass, 'blob');
                    assert.strictEqual(error.actualBytes, 2048);
                    return true;
                }
            );

            await engine.replaceOversizedCell(
                'native_stage_d',
                1,
                'payload',
                Uint8Array.from([1, 2, 3]),
                { storageClass: 'blob', byteLength: 2048 },
                1024
            );
            const result = await engine.executeQuery(
                'SELECT typeof(payload), length(payload), hex(payload) FROM native_stage_d'
            );
            assert.deepStrictEqual(result[0].rows, [['blob', 3, '010203']]);
        });

        await testContext.test('keeps chunked cell reads on a dedicated native snapshot', async () => {
            await engine.executeQuery('PRAGMA journal_mode = WAL');
            await engine.executeQuery(
                'CREATE TABLE native_cell_read_sessions (blob_value BLOB, text_value TEXT); ' +
                "INSERT INTO native_cell_read_sessions VALUES (x'4141414142424242', 'A😀Bé𝄞Z')"
            );

            const blobSession = await engine.openCellReadSession({
                table: 'native_cell_read_sessions',
                rowId: 1,
                column: 'blob_value'
            });
            assert.deepStrictEqual(blobSession.metadata, {
                storageClass: 'blob',
                byteLength: 8
            });
            const first = await engine.readCellChunk(blobSession.sessionId, 0, 4);
            assert.deepStrictEqual(first.bytes, Uint8Array.from([65, 65, 65, 65]));

            await engine.updateCell(
                'native_cell_read_sessions',
                1,
                'blob_value',
                Uint8Array.from([67, 67, 67, 67, 68, 68, 68, 68])
            );
            const second = await engine.readCellChunk(blobSession.sessionId, 4, 4);
            assert.deepStrictEqual(second.bytes, Uint8Array.from([66, 66, 66, 66]));
            await engine.closeCellReadSession(blobSession.sessionId);

            const textSession = await engine.openCellReadSession({
                table: 'native_cell_read_sessions',
                rowId: 1,
                column: 'text_value'
            });
            const expectedText = new TextEncoder().encode('A😀Bé𝄞Z');
            assert.deepStrictEqual(textSession.metadata, {
                storageClass: 'text',
                byteLength: expectedText.byteLength,
                textEncoding: 'utf-8'
            });
            const assembled: number[] = [];
            for (let offset = 0; offset < expectedText.byteLength; offset += 2) {
                const chunk = await engine.readCellChunk(textSession.sessionId, offset, 2);
                assembled.push(...chunk.bytes);
            }
            assert.deepStrictEqual(Uint8Array.from(assembled), expectedText);
            await engine.closeCellReadSession(textSession.sessionId);
        });

        await testContext.test('binds native oversized export cells to the row-query snapshot', async () => {
            const oldPayload = 'old|'.padEnd(64 * 1024 + 1, 'a');
            const newPayload = 'new|'.padEnd(oldPayload.length, 'b');
            await engine.executeQuery('PRAGMA journal_mode = WAL');
            await engine.executeQuery(
                'CREATE TABLE native_export_cell_snapshot (' +
                'id INTEGER PRIMARY KEY, payload TEXT, tag TEXT)'
            );
            await engine.executeQuery(
                'INSERT INTO native_export_cell_snapshot VALUES (1, ?, ?)',
                [oldPayload, 'old-row']
            );

            const writer = new NativeWorkerProcess(binary, workerScript);
            await writer.start();
            await writer.call('open', [databasePath, false]);
            let mutationInjected = false;
            const wrapSnapshotOperations = (snapshotOperations: DatabaseOperations) => (
                new Proxy(snapshotOperations, {
                    get(target, property, receiver) {
                        if (property === 'executeQuery') {
                            return async (...args: Parameters<DatabaseOperations['executeQuery']>) => {
                                const result = await target.executeQuery(...args);
                                const sql = String(args[0]);
                                if (
                                    !mutationInjected
                                    && sql.includes('FROM main."native_export_cell_snapshot"')
                                ) {
                                    mutationInjected = true;
                                    await writer.call('run', [
                                        'UPDATE native_export_cell_snapshot ' +
                                        'SET payload = ?, tag = ? WHERE id = 1',
                                        [newPayload, 'new-row']
                                    ]);
                                }
                                return result;
                            };
                        }
                        const value = Reflect.get(target, property, receiver);
                        return typeof value === 'function' ? value.bind(target) : value;
                    }
                })
            );
            const racingOperations = new Proxy(engine, {
                get(target, property, receiver) {
                    if (property === 'runReadSnapshot') {
                        return <T>(
                            operation: (snapshotOperations: DatabaseOperations) => Promise<T>
                        ) => target.runReadSnapshot!(snapshotOperations => (
                            operation(wrapSnapshotOperations(snapshotOperations))
                        ));
                    }
                    const value = Reflect.get(target, property, receiver);
                    return typeof value === 'function' ? value.bind(target) : value;
                }
            });
            const chunks: string[] = [];

            try {
                await streamTableExport(
                    racingOperations,
                    'native_export_cell_snapshot',
                    ['payload', 'tag'],
                    { format: 'csv' },
                    { write: async chunk => { chunks.push(chunk); } }
                );
                assert.strictEqual(mutationInjected, true);
                assert.strictEqual(chunks.join(''), `payload,tag\n${oldPayload},old-row`);
                assert.deepStrictEqual(
                    (await engine.executeQuery(
                        'SELECT substr(payload, 1, 4), tag FROM native_export_cell_snapshot'
                    ))[0].rows,
                    [['new|', 'new-row']],
                    'the external WAL commit must remain visible after the export snapshot closes'
                );
            } finally {
                writer.stop();
            }
        });

        await testContext.test('marks an oversized native WITHOUT ROWID primary key read-only', async () => {
            await engine.executeQuery(
                'CREATE TABLE native_oversized_identity ' +
                '(key TEXT PRIMARY KEY, value TEXT) WITHOUT ROWID; ' +
                "INSERT INTO native_oversized_identity VALUES ('abcdefghijklmnopqrstuvwxyz012345', 'visible')"
            );
            const page = await engine.fetchTableData('native_oversized_identity', {
                columns: ['rowid', 'key', 'value'],
                limit: 1,
                offset: 0,
                maxInlineCellBytes: 8,
                maxPageResponseBytes: 64
            });
            const identity = page.rows[0][0] as string;

            assert.match(identity, /^readonly-pk:/);
            assert.deepStrictEqual(page.oversizedCells, {
                0: { 1: { storageClass: 'text', byteLength: 32 } }
            });
            assert.match(
                page.readOnlyRowReasons?.[0] ?? '',
                /WITHOUT ROWID primary-key column "key".*32 bytes.*identity was not transported/
            );
            await assert.rejects(
                engine.updateCell('native_oversized_identity', identity, 'value', 'changed'),
                /WITHOUT ROWID primary-key column "key".*32 bytes.*identity was not transported/
            );
        });

        await testContext.test('orders a declared native rowid column as data across keyset pages', async () => {
            await engine.executeQuery(
                'CREATE TABLE native_declared_rowid_order (' +
                'pk INTEGER PRIMARY KEY, rowid TEXT NOT NULL, value TEXT' +
                ') WITHOUT ROWID; ' +
                "INSERT INTO native_declared_rowid_order VALUES " +
                "(1, 'zulu', 'one'), (2, 'alpha', 'two'), (3, 'alpha', 'three')"
            );
            const options: TableQueryOptions = {
                columns: ['rowid', 'pk', 'rowid', 'value'],
                orderBy: 'rowid',
                orderDir: 'ASC',
                limit: 2,
                offset: 0
            };

            const offsetPage = await engine.fetchTableData('native_declared_rowid_order', options);
            assert.deepStrictEqual(
                offsetPage.rows.map(row => [row[1], row[2]]),
                [[2, 'alpha'], [3, 'alpha']]
            );
            const first = await engine.fetchTableData('native_declared_rowid_order', {
                ...options,
                keyset: { mode: 'first' }
            });
            assert.deepStrictEqual(
                first.rows.map(row => [row[1], row[2]]),
                [[2, 'alpha'], [3, 'alpha']]
            );
            assert.ok(first.keysetAnchors?.last);
            const second = await engine.fetchTableData('native_declared_rowid_order', {
                ...options,
                offset: 2,
                keyset: { mode: 'after', anchor: first.keysetAnchors.last }
            });
            assert.deepStrictEqual(
                second.rows.map(row => [row[1], row[2]]),
                [[1, 'zulu']]
            );
        });

        await testContext.test('round-trips signed infinite native REAL identities', async () => {
            await engine.executeQuery(
                'CREATE TABLE native_infinite_real_identity (' +
                'key REAL PRIMARY KEY, value TEXT' +
                ') WITHOUT ROWID; ' +
                "INSERT INTO native_infinite_real_identity VALUES " +
                "(-1e999, 'negative'), (1e999, 'positive')"
            );
            const options: TableQueryOptions = {
                columns: ['rowid', 'key', 'value'],
                orderBy: 'key',
                orderDir: 'ASC',
                limit: 1,
                offset: 0
            };

            const first = await engine.fetchTableData('native_infinite_real_identity', {
                ...options,
                keyset: { mode: 'first' }
            });
            assert.strictEqual(first.rows[0][1], Number.NEGATIVE_INFINITY);
            assert.ok(first.keysetAnchors?.last);
            const second = await engine.fetchTableData('native_infinite_real_identity', {
                ...options,
                offset: 1,
                keyset: { mode: 'after', anchor: first.keysetAnchors.last }
            });
            assert.strictEqual(second.rows[0][1], Number.POSITIVE_INFINITY);
            await engine.updateCell(
                'native_infinite_real_identity',
                second.rows[0][0] as string,
                'value',
                'edited'
            );
            assert.deepStrictEqual(
                (await engine.executeQuery(
                    'SELECT value FROM native_infinite_real_identity WHERE key = 1e999'
                ))[0].rows,
                [['edited']]
            );
            assert.deepStrictEqual(
                (await engine.executeQuery('SELECT typeof(0.0/0.0), 0.0/0.0 IS NULL'))[0].rows,
                [['null', 1]]
            );
            await assert.rejects(
                engine.executeQuery(
                    "INSERT INTO native_infinite_real_identity VALUES (0.0/0.0, 'nan')"
                ),
                /constraint failed/i
            );
        });

        await testContext.test('keeps malformed native UTF-8 TEXT identities viewable but read-only', async () => {
            await engine.executeQuery(
                'CREATE TABLE native_malformed_text_identity (' +
                'key TEXT PRIMARY KEY, value TEXT' +
                ') WITHOUT ROWID; ' +
                "INSERT INTO native_malformed_text_identity VALUES " +
                "(CAST(X'80' AS TEXT), 'malformed'), " +
                "(CAST(X'EFBFBD' AS TEXT), 'replacement-character')"
            );
            const page = await engine.fetchTableData('native_malformed_text_identity', {
                columns: ['rowid', 'key', 'value'],
                limit: 10,
                offset: 0,
                keyset: { mode: 'first' }
            });
            const malformedIndex = page.rows.findIndex(row => row[2] === 'malformed');
            const validIndex = page.rows.findIndex(row => row[2] === 'replacement-character');
            assert.notStrictEqual(malformedIndex, -1);
            assert.notStrictEqual(validIndex, -1);
            const malformedIdentity = page.rows[malformedIndex][0] as string;
            const validIdentity = page.rows[validIndex][0] as string;

            assert.match(malformedIdentity, /^readonly-pk:/);
            assert.match(validIdentity, /^pk:/);
            assert.notStrictEqual(malformedIdentity, validIdentity);
            assert.match(page.readOnlyRowReasons?.[malformedIndex] ?? '', /not valid UTF-8/i);
            if (malformedIndex === 0) assert.strictEqual(page.keysetAnchors?.first, undefined);
            if (malformedIndex === page.rows.length - 1) {
                assert.strictEqual(page.keysetAnchors?.last, undefined);
            }

            await assert.rejects(
                engine.updateCell(
                    'native_malformed_text_identity',
                    malformedIdentity,
                    'value',
                    'bad-edit'
                ),
                /not valid UTF-8/i
            );
            await engine.updateCell(
                'native_malformed_text_identity',
                validIdentity,
                'value',
                'valid-edit'
            );
            assert.deepStrictEqual(
                (await engine.executeQuery(
                    'SELECT hex(CAST(key AS BLOB)), value ' +
                    'FROM native_malformed_text_identity ORDER BY 1'
                ))[0].rows,
                [['80', 'malformed'], ['EFBFBD', 'valid-edit']]
            );
        });

        await testContext.test('keeps native NUL TEXT whole, shows it as bytes, and keeps NUL keys read-only', async () => {
            await engine.executeQuery(
                'CREATE TABLE native_nul_text (id INTEGER PRIMARY KEY, value TEXT); ' +
                "INSERT INTO native_nul_text VALUES (1, CAST(X'610062' AS TEXT)), (2, 'plain')"
            );
            // Bound writes keep NUL and lone surrogates byte for byte; the
            // WASM engine stores the same bytes (raw_text_transport.test.ts).
            await engine.executeQuery(
                'INSERT INTO native_nul_text VALUES (?, ?), (?, ?)',
                [3, 'c\0d', 4, 'x\uD800']
            );
            assert.deepStrictEqual(
                (await engine.executeQuery(
                    'SELECT hex(CAST(value AS BLOB)) FROM native_nul_text ORDER BY id'
                ))[0].rows,
                [['610062'], ['706C61696E'], ['630064'], ['78EDA080']]
            );
            // The sync read now returns NUL TEXT whole, so only the
            // containment rule keeps it out of the grid as a string.
            const page = await engine.fetchTableData('native_nul_text', {
                columns: ['rowid', 'id', 'value'],
                limit: 10,
                offset: 0
            });
            assert.deepStrictEqual(page.rows[0][2], new Uint8Array([0x61, 0x00, 0x62]));
            assert.strictEqual(page.rows[1][2], 'plain');
            assert.deepStrictEqual(page.rows[2][2], new Uint8Array([0x63, 0x00, 0x64]));

            await engine.executeQuery(
                'CREATE TABLE native_nul_text_identity (key TEXT PRIMARY KEY, value TEXT) WITHOUT ROWID; ' +
                "INSERT INTO native_nul_text_identity VALUES (CAST(X'610062' AS TEXT), 'nul'), ('plain', 'plain')"
            );
            const keyed = await engine.fetchTableData('native_nul_text_identity', {
                columns: ['rowid', 'key', 'value'],
                limit: 10,
                offset: 0
            });
            const nulIndex = keyed.rows.findIndex(row => row[2] === 'nul');
            assert.notStrictEqual(nulIndex, -1);
            assert.match(String(keyed.rows[nulIndex][0]), /^readonly-pk:/);
            assert.match(keyed.readOnlyRowReasons?.[nulIndex] ?? '', /NUL character/);
            assert.doesNotMatch(keyed.readOnlyRowReasons?.[nulIndex] ?? '', /inline limit/);
            await assert.rejects(
                engine.insertRow('native_nul_text_identity', { key: 'b\0c', value: 'must-rollback' }),
                /NUL character/
            );
            assert.deepStrictEqual(
                (await engine.executeQuery(
                    'SELECT hex(CAST(key AS BLOB)) FROM native_nul_text_identity ORDER BY 1'
                ))[0].rows,
                [['610062'], ['706C61696E']]
            );
        });

        await testContext.test('retains raw prefixes for malformed native table and view TEXT', async () => {
            await engine.executeQuery(
                'CREATE TABLE native_malformed_text_value (value TEXT); ' +
                "INSERT INTO native_malformed_text_value VALUES " +
                "(CAST(X'80' AS TEXT)), (CAST(X'EFBFBD' AS TEXT)); " +
                'CREATE VIEW native_malformed_text_view AS ' +
                'SELECT value FROM native_malformed_text_value WHERE rowid = 1'
            );
            const page = await engine.fetchTableData('native_malformed_text_value', {
                columns: ['rowid', 'value'],
                orderBy: 'rowid',
                orderDir: 'ASC',
                limit: 10,
                offset: 0
            });

            assert.deepStrictEqual(page.rows, [[1, Uint8Array.of(0x80)], [2, '�']]);
            assert.deepStrictEqual(page.oversizedCells, {
                0: { 1: { storageClass: 'text', byteLength: 1 } }
            });

            const viewPage = await engine.fetchTableData('native_malformed_text_view', {
                columns: ['value'],
                limit: 1,
                offset: 0
            });
            assert.deepStrictEqual(viewPage.rows, [[Uint8Array.of(0x80)]]);
            assert.deepStrictEqual(viewPage.oversizedCells, {
                0: { 0: { storageClass: 'text', byteLength: 1 } }
            });
        });

        await testContext.test('suppresses native keyset anchors for malformed ordinary TEXT sort keys', async () => {
            await engine.executeQuery(
                'CREATE TABLE native_malformed_text_sort (' +
                'id INTEGER PRIMARY KEY, sort_value TEXT NOT NULL' +
                ') WITHOUT ROWID; ' +
                "INSERT INTO native_malformed_text_sort VALUES " +
                "(1, CAST(X'80' AS TEXT)), " +
                "(2, CAST(X'C0' AS TEXT)), " +
                "(3, CAST(X'EFBFBD' AS TEXT))"
            );
            const options: TableQueryOptions = {
                columns: ['rowid', 'id', 'sort_value'],
                orderBy: 'sort_value',
                orderDir: 'ASC',
                limit: 1,
                offset: 0
            };
            const first = await engine.fetchTableData('native_malformed_text_sort', {
                ...options,
                keyset: { mode: 'first' }
            });
            assert.strictEqual(first.rows[0][1], 1);
            assert.strictEqual(first.keysetAnchors, undefined);
            const second = await engine.fetchTableData('native_malformed_text_sort', {
                ...options,
                offset: 1
            });
            assert.strictEqual(second.rows[0][1], 2);
            assert.strictEqual(second.keysetAnchors, undefined);
        });

        await testContext.test('rolls back a native insert whose generated TEXT key is not byte-faithful', async () => {
            await engine.executeQuery(
                'CREATE TABLE native_generated_malformed_identity (' +
                "key TEXT PRIMARY KEY DEFAULT (CAST(X'80' AS TEXT)), value TEXT" +
                ') WITHOUT ROWID; ' +
                "INSERT INTO native_generated_malformed_identity(key, value) " +
                "VALUES (CAST(X'EFBFBD' AS TEXT), 'existing-valid')"
            );

            await assert.rejects(
                engine.insertRow(
                    'native_generated_malformed_identity',
                    { value: 'must-rollback' }
                ),
                /byte-faithful editable identity cannot be minted/i
            );
            assert.deepStrictEqual(
                (await engine.executeQuery(
                    'SELECT hex(CAST(key AS BLOB)), value ' +
                    'FROM native_generated_malformed_identity'
                ))[0].rows,
                [['EFBFBD', 'existing-valid']]
            );
        });

        await testContext.test('keeps adjacent unsafe native rowids distinct and editable', async () => {
            await engine.executeQuery(
                'CREATE TABLE native_unsafe_rowids (value TEXT); ' +
                "INSERT INTO native_unsafe_rowids(rowid, value) VALUES " +
                "(11, 'safe'), (9007199254740992, 'lower'), (9007199254740993, 'higher')"
            );
            const result = await engine.fetchTableData('native_unsafe_rowids', {
                columns: ['rowid', 'value'],
                orderBy: 'rowid',
                limit: 10,
                offset: 0
            });

            assert.strictEqual(result.rows[0][0], 11);
            assert.deepStrictEqual(
                result.rows.slice(1).map(row => row[0]),
                ['9007199254740992', '9007199254740993']
            );
            await engine.updateCell(
                'native_unsafe_rowids',
                result.rows[2][0] as string,
                'value',
                'edited'
            );
            const values = await engine.executeQuery(
                'SELECT CAST(rowid AS TEXT), value FROM native_unsafe_rowids ' +
                'WHERE rowid >= 9007199254740992 ORDER BY rowid'
            );
            assert.deepStrictEqual(values[0].rows, [
                ['9007199254740992', 'lower'],
                ['9007199254740993', 'edited']
            ]);
        });

        await testContext.test('returns an exact unsafe native auto-rowid and undoes only it', async () => {
            await engine.executeQuery(
                'CREATE TABLE native_unsafe_auto_rowid (value TEXT); ' +
                "INSERT INTO native_unsafe_auto_rowid(rowid, value) VALUES " +
                "(9007199254740991, 'lower'), (9007199254740992, 'upper')"
            );

            const insertedRow = await engine.insertRowWithHistory!(
                'native_unsafe_auto_rowid',
                { value: 'inserted' }
            );
            assert.strictEqual(insertedRow.rowId, '9007199254740993');

            await engine.undoModification({
                description: 'Undo unsafe native auto-rowid insert',
                modificationType: 'row_insert',
                targetTable: 'native_unsafe_auto_rowid',
                targetRowId: insertedRow.rowId,
                rowData: insertedRow.row,
                insertedRow
            });
            assert.deepStrictEqual(
                (await engine.executeQuery(
                    'SELECT CAST(rowid AS TEXT), value ' +
                    'FROM native_unsafe_auto_rowid ORDER BY rowid'
                ))[0].rows,
                [
                    ['9007199254740991', 'lower'],
                    ['9007199254740992', 'upper']
                ]
            );
        });

        await testContext.test('pages native tables by keyset without OFFSET', async () => {
            await engine.executeQuery(
                'CREATE TABLE native_keyset_pages (value TEXT); ' +
                'WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 23) ' +
                "INSERT INTO native_keyset_pages(value) SELECT 'row-' || n FROM seq"
            );
            const options = (pageIndex: number, keyset?: TableQueryOptions['keyset']) => ({
                columns: ['rowid', 'value'],
                globalFilterColumns: ['value'],
                limit: 5,
                offset: pageIndex * 5,
                ...(keyset ? { keyset } : {})
            });
            const offsetPages = [];
            for (let index = 0; index < 5; index++) {
                offsetPages.push(
                    await engine.fetchTableData('native_keyset_pages', options(index))
                );
            }
            assert.strictEqual(offsetPages[4].rows.length, 3, 'short remainder page expected');

            // Forward: 'first' then an after-chain; each page must byte-match
            // the OFFSET page and carry anchors minted across the native IPC.
            let page = await engine.fetchTableData(
                'native_keyset_pages',
                options(0, { mode: 'first' })
            );
            assert.deepStrictEqual(page.rows, offsetPages[0].rows);
            for (let index = 1; index < 5; index++) {
                assert.ok(page.keysetAnchors?.last, `missing anchor for page ${index - 1}`);
                page = await engine.fetchTableData(
                    'native_keyset_pages',
                    options(index, { mode: 'after', anchor: page.keysetAnchors.last })
                );
                assert.deepStrictEqual(page.rows, offsetPages[index].rows);
            }

            // Reversed executions: 'last' returns the same short remainder
            // page as OFFSET; 'before' walks back; refetch reproduces itself.
            page = await engine.fetchTableData(
                'native_keyset_pages',
                options(4, { mode: 'last', lastPageRowCount: 3 })
            );
            assert.deepStrictEqual(page.rows, offsetPages[4].rows);
            assert.ok(page.keysetAnchors?.first);
            const prev = await engine.fetchTableData(
                'native_keyset_pages',
                options(3, { mode: 'before', anchor: page.keysetAnchors.first })
            );
            assert.deepStrictEqual(prev.rows, offsetPages[3].rows);
            assert.ok(prev.keysetAnchors?.first);
            const refetch = await engine.fetchTableData(
                'native_keyset_pages',
                options(3, { mode: 'atOrAfter', anchor: prev.keysetAnchors.first })
            );
            assert.deepStrictEqual(refetch.rows, offsetPages[3].rows);

            // Anchors carry unsafe int64 rowids exactly through the native IPC.
            await engine.executeQuery(
                'CREATE TABLE native_keyset_bigint (value TEXT); ' +
                'INSERT INTO native_keyset_bigint(rowid, value) VALUES ' +
                "(11, 'safe'), (9007199254740992, 'lower'), (9007199254740993, 'higher')"
            );
            const bigFirst = await engine.fetchTableData('native_keyset_bigint', {
                columns: ['rowid', 'value'],
                limit: 2,
                offset: 0,
                keyset: { mode: 'first' }
            });
            assert.deepStrictEqual(
                bigFirst.rows.map(row => row[0]),
                [11, '9007199254740992']
            );
            assert.ok(bigFirst.keysetAnchors?.last);
            const bigNext = await engine.fetchTableData('native_keyset_bigint', {
                columns: ['rowid', 'value'],
                limit: 2,
                offset: 2,
                keyset: { mode: 'after', anchor: bigFirst.keysetAnchors.last }
            });
            assert.deepStrictEqual(bigNext.rows, [['9007199254740993', 'higher']]);

            // WITHOUT ROWID composite keys page through pk: identities.
            await engine.executeQuery(
                'CREATE TABLE native_keyset_wr (tenant TEXT, seq INTEGER, v TEXT, ' +
                'PRIMARY KEY (tenant, seq)) WITHOUT ROWID; ' +
                'WITH RECURSIVE s(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM s WHERE n < 9) ' +
                "INSERT INTO native_keyset_wr " +
                "SELECT CASE WHEN n % 2 THEN 'a' ELSE 'b' END, n, 'v' || n FROM s"
            );
            const wrOptions = (pageIndex: number, keyset?: TableQueryOptions['keyset']) => ({
                columns: ['rowid', 'tenant', 'seq', 'v'],
                limit: 4,
                offset: pageIndex * 4,
                ...(keyset ? { keyset } : {})
            });
            const wrOffset = [];
            for (let index = 0; index < 3; index++) {
                wrOffset.push(await engine.fetchTableData('native_keyset_wr', wrOptions(index)));
            }
            let wrPage = await engine.fetchTableData(
                'native_keyset_wr',
                wrOptions(0, { mode: 'first' })
            );
            assert.match(String(wrPage.rows[0][0]), /^pk:/);
            assert.deepStrictEqual(wrPage.rows, wrOffset[0].rows);
            for (let index = 1; index < 3; index++) {
                assert.ok(wrPage.keysetAnchors?.last);
                wrPage = await engine.fetchTableData(
                    'native_keyset_wr',
                    wrOptions(index, { mode: 'after', anchor: wrPage.keysetAnchors.last })
                );
                assert.deepStrictEqual(wrPage.rows, wrOffset[index].rows);
            }

            // A stale anchor (minted under a sort) falls back to the exact
            // OFFSET page for the request; hostile tokens are rejected loudly.
            const sorted = await engine.fetchTableData('native_keyset_pages', {
                ...options(0, { mode: 'first' }),
                orderBy: 'value'
            });
            assert.ok(sorted.keysetAnchors?.last);
            const fallback = await engine.fetchTableData(
                'native_keyset_pages',
                options(2, { mode: 'after', anchor: sorted.keysetAnchors.last })
            );
            assert.deepStrictEqual(fallback.rows, offsetPages[2].rows);
            await assert.rejects(
                engine.fetchTableData(
                    'native_keyset_pages',
                    options(1, { mode: 'after', anchor: 'ksa:garbage' })
                ),
                /keyset anchor/i
            );

            // Mixed session under duplicate DESC sort values: an OFFSET page's
            // anchors must seek in exactly the order the OFFSET page was
            // produced in — the fallback ORDER BY carries the identity
            // tiebreak through the native worker (which resolves plan, page,
            // and anchors under one snapshot savepoint).
            await engine.executeQuery(
                'CREATE TABLE native_keyset_ties (s TEXT, v TEXT); ' +
                'WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 12) ' +
                "INSERT INTO native_keyset_ties(s, v) SELECT 'dup-' || (n % 2), 'v' || n FROM seq"
            );
            const tieOptions = (pageIndex: number, keyset?: TableQueryOptions['keyset']) => ({
                columns: ['rowid', 's', 'v'],
                orderBy: 's',
                orderDir: 'DESC' as const,
                limit: 4,
                offset: pageIndex * 4,
                ...(keyset ? { keyset } : {})
            });
            const tieOffset = [];
            for (let index = 0; index < 3; index++) {
                tieOffset.push(
                    await engine.fetchTableData('native_keyset_ties', tieOptions(index))
                );
            }
            assert.ok(tieOffset[1].keysetAnchors?.last);
            const tieNext = await engine.fetchTableData(
                'native_keyset_ties',
                tieOptions(2, { mode: 'after', anchor: tieOffset[1].keysetAnchors.last })
            );
            assert.deepStrictEqual(tieNext.rows, tieOffset[2].rows);

            // NONE-affinity sort column: int64 anchor values beyond 2^53
            // travel as decimal strings across the native IPC and must seek
            // exactly through +CAST(? AS INTEGER) in both directions.
            await engine.executeQuery(
                'CREATE TABLE native_keyset_none_affinity (x, v TEXT); ' +
                'INSERT INTO native_keyset_none_affinity(x, v) VALUES ' +
                "(9007199254740992, 'a'), (9007199254740993, 'b'), " +
                "(9007199254740995, 'c'), (2, 'small')"
            );
            const noneOptions = (pageIndex: number, keyset?: TableQueryOptions['keyset']) => ({
                columns: ['rowid', 'x', 'v'],
                orderBy: 'x',
                orderDir: 'ASC' as const,
                limit: 2,
                offset: pageIndex * 2,
                ...(keyset ? { keyset } : {})
            });
            const nonePage0 = await engine.fetchTableData(
                'native_keyset_none_affinity',
                noneOptions(0)
            );
            const nonePage1 = await engine.fetchTableData(
                'native_keyset_none_affinity',
                noneOptions(1)
            );
            assert.ok(nonePage0.keysetAnchors?.last);
            const noneNext = await engine.fetchTableData(
                'native_keyset_none_affinity',
                noneOptions(1, { mode: 'after', anchor: nonePage0.keysetAnchors.last })
            );
            assert.deepStrictEqual(noneNext.rows, nonePage1.rows);
            assert.ok(nonePage1.keysetAnchors?.first);
            const nonePrev = await engine.fetchTableData(
                'native_keyset_none_affinity',
                noneOptions(0, { mode: 'before', anchor: nonePage1.keysetAnchors.first })
            );
            assert.deepStrictEqual(nonePrev.rows, nonePage0.rows);
        });

        await testContext.test('keeps native int64 INTEGER keys apart from numeric-looking TEXT', async () => {
            // Native rows carry an INTEGER past 2^53 as a BigInt, so its seek
            // anchor and row identity bind through an INTEGER cast. In a
            // typeless column TEXT '9007199254740994' is not that number:
            // ORDER BY puts every TEXT after every INTEGER, and TEXT
            // '9007199254740993' is a different key from INTEGER 9007199254740993.
            await engine.executeQuery(
                'CREATE TABLE native_keyset_mixed (x, v TEXT); ' +
                'INSERT INTO native_keyset_mixed(x, v) VALUES ' +
                "(9007199254740993, 'i3'), ('9007199254740994', 't4'), (9007199254740995, 'i5'), " +
                "('9007199254740996', 't6'), (9007199254740997, 'i7'), ('9007199254740998', 't8'), " +
                "(9007199254740999, 'i9'), ('1', 't1'); " +
                'CREATE TABLE native_twin_keys (k PRIMARY KEY, v TEXT) WITHOUT ROWID; ' +
                'INSERT INTO native_twin_keys VALUES ' +
                "(9007199254740993, 'integer'), ('9007199254740993', 'text')"
            );
            for (const orderDir of ['ASC', 'DESC'] as const) {
                const options = (pageIndex: number, keyset: TableQueryOptions['keyset']) => ({
                    columns: ['rowid', 'x', 'v'],
                    orderBy: 'x',
                    orderDir,
                    limit: 3,
                    offset: pageIndex * 3,
                    keyset
                });
                const labels = (pages: Awaited<ReturnType<typeof engine.fetchTableData>>[]) =>
                    pages.flatMap(page => page.rows.map(row => row[2]));
                const oracle = (await engine.executeQuery(
                    `SELECT v FROM native_keyset_mixed ORDER BY x ${orderDir}, rowid ${orderDir}`
                ))[0].rows.map(row => row[0]);

                const forward = [
                    await engine.fetchTableData('native_keyset_mixed', options(0, { mode: 'first' }))
                ];
                for (let index = 1; index < 3; index++) {
                    const anchor = forward[index - 1].keysetAnchors?.last;
                    assert.ok(anchor, `${orderDir}: missing last anchor on page ${index - 1}`);
                    forward.push(await engine.fetchTableData(
                        'native_keyset_mixed',
                        options(index, { mode: 'after', anchor })
                    ));
                }
                assert.deepStrictEqual(labels(forward), oracle, `${orderDir}: Next walk`);

                const backward = [await engine.fetchTableData(
                    'native_keyset_mixed',
                    options(2, { mode: 'last', lastPageRowCount: 2 })
                )];
                for (let index = 1; index >= 0; index--) {
                    const anchor = backward[0].keysetAnchors?.first;
                    assert.ok(anchor, `${orderDir}: missing first anchor on page ${index + 1}`);
                    backward.unshift(await engine.fetchTableData(
                        'native_keyset_mixed',
                        options(index, { mode: 'before', anchor })
                    ));
                }
                assert.deepStrictEqual(labels(backward), oracle, `${orderDir}: Prev walk`);
            }

            const twinPage = await engine.fetchTableData('native_twin_keys', {
                columns: ['rowid', 'k', 'v'],
                limit: 10,
                offset: 0
            });
            const integerTwin = twinPage.rows.find(row => row[2] === 'integer')?.[0] as string;
            // The identity must carry the INTEGER class, which is what makes
            // its binds take the cast.
            assert.match(decodeURIComponent(integerTwin), /\["integer","9007199254740993"\]/);
            assert.deepStrictEqual(
                await engine.getCellMetadata({ table: 'native_twin_keys', rowId: integerTwin, column: 'v' }),
                { storageClass: 'text', byteLength: 7, textEncoding: 'utf-8' }
            );
            await engine.updateCell('native_twin_keys', integerTwin, 'v', 'integer-edited');
            const chunks: string[] = [];
            await streamTableExport(
                engine,
                'native_twin_keys',
                ['v'],
                { format: 'csv', rowIds: [integerTwin] },
                { write: async chunk => { chunks.push(chunk); } }
            );
            assert.strictEqual(chunks.join(''), 'v\ninteger-edited');
            assert.deepStrictEqual(
                (await engine.executeQuery(
                    'SELECT typeof(k), CAST(k AS TEXT), v FROM native_twin_keys ORDER BY k'
                ))[0].rows,
                [['integer', '9007199254740993', 'integer-edited'], ['text', '9007199254740993', 'text']]
            );
        });

        await testContext.test('keeps native multi-row INTEGER identities off a TEXT twin in a column later declared TEXT', async () => {
            // Native carries an INTEGER past 2^53 as an INTEGER-class identity.
            // In a column declared TEXT each identity must name only its own row.
            const craftedPath = path.join(testDir, 'native-redeclared-int64.sqlite');
            await writeRedeclaredDatabase(
                craftedPath,
                'CREATE TABLE crafted (k PRIMARY KEY, v TEXT) WITHOUT ROWID; ' +
                "INSERT INTO crafted VALUES (9007199254740993, 'integer'), ('9007199254740993', 'text'), ('2', 'other'); " +
                'CREATE TABLE crafted_pair (a, b, v TEXT, PRIMARY KEY (a, b)) WITHOUT ROWID; ' +
                'INSERT INTO crafted_pair VALUES ' +
                "(9007199254740993, 'x', 'integer'), ('9007199254740993', 'x', 'text'), ('2', 'x', 'other')",
                [
                    ['crafted', 'CREATE TABLE crafted (k TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID'],
                    ['crafted_pair', 'CREATE TABLE crafted_pair (a TEXT, b, v TEXT, PRIMARY KEY (a, b)) WITHOUT ROWID']
                ]
            );
            let craftedBundle:
                | Awaited<ReturnType<typeof createNativeDatabaseConnection>>
                | undefined;
            try {
                craftedBundle = await createNativeDatabaseConnection(vscode.Uri.file(repoRoot));
                const crafted = (await craftedBundle.establishConnection(
                    vscode.Uri.file(craftedPath),
                    'native-redeclared-int64.sqlite'
                )).databaseOps;
                for (const [table, columns] of [['crafted', ['k', 'v']], ['crafted_pair', ['a', 'b', 'v']]] as const) {
                    const stored = async () => (await crafted.executeQuery(
                        `SELECT typeof(${columns[0]}), v FROM ${table} ORDER BY v`
                    ))[0].rows;
                    const before = await stored();
                    assert.deepStrictEqual(before, [['integer', 'integer'], ['text', 'other'], ['text', 'text']]);
                    const page = await crafted.fetchTableData(table, {
                        columns: ['rowid', ...columns],
                        limit: 10,
                        offset: 0
                    });
                    const identityOf = (label: string) => page.rows.find(row => row[columns.length] === label)![0] as string;
                    const integerKey = identityOf('integer');
                    assert.match(decodeURIComponent(integerKey), /\["integer","9007199254740993"\]/);
                    const chunks: string[] = [];
                    await streamTableExport(
                        crafted,
                        table,
                        ['v'],
                        { format: 'csv', rowIds: [integerKey] },
                        { write: async chunk => { chunks.push(chunk); } }
                    );
                    assert.strictEqual(chunks.join(''), 'v');
                    await assert.rejects(() => crafted.deleteRows(table, [integerKey]));
                    await assert.rejects(() => crafted.deleteRows(table, [integerKey, identityOf('other')]));
                    assert.deepStrictEqual(await stored(), before);
                }
            } finally {
                craftedBundle?.workerMethods[Symbol.dispose]();
            }
        });

        await testContext.test('keeps native number identities off a TEXT twin in a column later declared TEXT', async () => {
            // Native reports an INTEGER up to 2^53 as a number, so its identity
            // has the REAL class and binds as a number. In a column declared
            // TEXT each identity must name only its own row.
            const craftedPath = path.join(testDir, 'native-redeclared-number.sqlite');
            await writeRedeclaredDatabase(
                craftedPath,
                'CREATE TABLE crafted (k PRIMARY KEY, v TEXT) WITHOUT ROWID; ' +
                "INSERT INTO crafted VALUES (1, 'integer'), ('1', 'text'), ('2', 'other'); " +
                'CREATE TABLE crafted_pair (a, b, v TEXT, PRIMARY KEY (a, b)) WITHOUT ROWID; ' +
                "INSERT INTO crafted_pair VALUES (1, 5, 'integer'), ('1', 5, 'text'), ('2', 5, 'other'); " +
                "CREATE TABLE text_key (k TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID; INSERT INTO text_key VALUES ('x', 'row')",
                [
                    ['crafted', 'CREATE TABLE crafted (k TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID'],
                    ['crafted_pair', 'CREATE TABLE crafted_pair (a TEXT, b, v TEXT, PRIMARY KEY (a, b)) WITHOUT ROWID']
                ]
            );
            let craftedBundle:
                | Awaited<ReturnType<typeof createNativeDatabaseConnection>>
                | undefined;
            try {
                craftedBundle = await createNativeDatabaseConnection(vscode.Uri.file(repoRoot));
                const crafted = (await craftedBundle.establishConnection(
                    vscode.Uri.file(craftedPath),
                    'native-redeclared-number.sqlite'
                )).databaseOps;
                for (const [table, columns] of [['crafted', ['k', 'v']], ['crafted_pair', ['a', 'b', 'v']]] as const) {
                    const stored = async () => (await crafted.executeQuery(
                        `SELECT typeof(${columns[0]}), v FROM ${table} ORDER BY v`
                    ))[0].rows;
                    const before = await stored();
                    assert.deepStrictEqual(before, [['integer', 'integer'], ['text', 'other'], ['text', 'text']]);
                    const page = await crafted.fetchTableData(table, {
                        columns: ['rowid', ...columns],
                        limit: 10,
                        offset: 0
                    });
                    const identityOf = (label: string) => page.rows.find(row => row[columns.length] === label)![0] as string;
                    const integerKey = identityOf('integer');
                    assert.match(decodeURIComponent(integerKey), new RegExp(`\\["${columns[0]}",\\["real",1\\]\\]`));
                    await assert.rejects(() => crafted.getCellMetadata({ table, rowId: integerKey, column: 'v' }));
                    await assert.rejects(() => crafted.updateCell(table, integerKey, 'v', 'edited'));
                    await assert.rejects(() => crafted.updateCellBatch(table, [
                        { rowId: integerKey, column: 'v', value: 'edited' }
                    ]));
                    await assert.rejects(() => crafted.deleteRows(table, [integerKey]));
                    await assert.rejects(() => crafted.deleteRows(table, [integerKey, identityOf('other')]));
                    const chunks: string[] = [];
                    await streamTableExport(
                        crafted,
                        table,
                        ['v'],
                        { format: 'csv', rowIds: [integerKey] },
                        { write: async chunk => { chunks.push(chunk); } }
                    );
                    assert.strictEqual(chunks.join(''), 'v');
                    assert.deepStrictEqual(await stored(), before);
                }

                // The identity re-read after a key edit carries the class of
                // the value written, which the column's affinity changed.
                const textKeyPage = await crafted.fetchTableData('text_key', {
                    columns: ['rowid', 'k', 'v'],
                    limit: 10,
                    offset: 0
                });
                const edited = await crafted.updateCell('text_key', textKeyPage.rows[0][0] as string, 'k', 5);
                assert.match(decodeURIComponent(String(edited)), /\["text","5"\]/);
                assert.deepStrictEqual(
                    (await crafted.executeQuery('SELECT typeof(k), k, v FROM text_key'))[0].rows,
                    [['text', '5', 'row']]
                );
            } finally {
                craftedBundle?.workerMethods[Symbol.dispose]();
            }
        });

        await testContext.test('keeps native TEXT identities off a numeric twin and refuses a delete that does not match one row per identity', async () => {
            // A TEXT identity binds as text, which a column declared INTEGER
            // compares as a number; and a key declared COLLATE NOCASE over rows
            // stored under BINARY holds 'A' and 'a'. Each identity must match
            // exactly one row, its own.
            const craftedPath = path.join(testDir, 'native-redeclared-text.sqlite');
            await writeRedeclaredDatabase(
                craftedPath,
                'CREATE TABLE crafted_int (k PRIMARY KEY, v TEXT) WITHOUT ROWID; ' +
                "INSERT INTO crafted_int VALUES (1, 'number'), ('1', 'text'), (2, 'other'); " +
                'CREATE TABLE crafted_pair (a, b, v TEXT, PRIMARY KEY (a, b)) WITHOUT ROWID; ' +
                "INSERT INTO crafted_pair VALUES (1, 'x', 'number'), ('1', 'x', 'text'), (2, 'x', 'other'); " +
                'CREATE TABLE folded (a TEXT, v TEXT, PRIMARY KEY (a)) WITHOUT ROWID; ' +
                "INSERT INTO folded VALUES ('A', 'upper'), ('a', 'lower'), ('c', 'other')",
                [
                    ['crafted_int', 'CREATE TABLE crafted_int (k INTEGER PRIMARY KEY, v TEXT) WITHOUT ROWID'],
                    ['crafted_pair', 'CREATE TABLE crafted_pair (a INTEGER, b, v TEXT, PRIMARY KEY (a, b)) WITHOUT ROWID'],
                    ['folded', 'CREATE TABLE folded (a TEXT, v TEXT, PRIMARY KEY (a COLLATE NOCASE)) WITHOUT ROWID']
                ]
            );
            let craftedBundle:
                | Awaited<ReturnType<typeof createNativeDatabaseConnection>>
                | undefined;
            try {
                craftedBundle = await createNativeDatabaseConnection(vscode.Uri.file(repoRoot));
                const crafted = (await craftedBundle.establishConnection(
                    vscode.Uri.file(craftedPath),
                    'native-redeclared-text.sqlite'
                )).databaseOps;
                for (const [table, columns] of [['crafted_int', ['k', 'v']], ['crafted_pair', ['a', 'b', 'v']]] as const) {
                    const stored = async () => (await crafted.executeQuery(
                        `SELECT typeof(${columns[0]}), v FROM ${table} ORDER BY v`
                    ))[0].rows;
                    const before = await stored();
                    assert.deepStrictEqual(before, [['integer', 'number'], ['integer', 'other'], ['text', 'text']]);
                    const page = await crafted.fetchTableData(table, {
                        columns: ['rowid', ...columns],
                        limit: 10,
                        offset: 0
                    });
                    const textKey = page.rows.find(row => row[columns.length] === 'text')![0] as string;
                    assert.match(decodeURIComponent(textKey), /\["text","1"\]/);
                    await assert.rejects(() => crafted.updateCell(table, textKey, 'v', 'edited'));
                    await assert.rejects(() => crafted.updateCellBatch(table, [
                        { rowId: textKey, column: 'v', value: 'edited' }
                    ]));
                    await assert.rejects(() => crafted.getCellMetadata({ table, rowId: textKey, column: 'v' }));
                    await assert.rejects(() => crafted.deleteRows(table, [textKey]));
                    const chunks: string[] = [];
                    await streamTableExport(
                        crafted,
                        table,
                        ['v'],
                        { format: 'csv', rowIds: [textKey] },
                        { write: async chunk => { chunks.push(chunk); } }
                    );
                    assert.strictEqual(chunks.join(''), 'v');
                    assert.deepStrictEqual(await stored(), before);
                }

                const folded = async () => (await crafted.executeQuery('SELECT a, v FROM folded ORDER BY v'))[0].rows;
                const foldedBefore = await folded();
                const page = await crafted.fetchTableData('folded', { columns: ['rowid', 'a', 'v'], limit: 10, offset: 0 });
                const lower = page.rows.find(row => row[2] === 'lower')![0] as string;
                const missing = lower.replace(encodeURIComponent('["text","a"]'), encodeURIComponent('["integer","5"]'));
                assert.notStrictEqual(missing, lower);
                await assert.rejects(() => crafted.deleteRows('folded', [lower, missing]));
                assert.deepStrictEqual(await folded(), foldedBefore);
                await assert.rejects(() => crafted.deleteRows('folded', [lower]));
                assert.deepStrictEqual(await folded(), foldedBefore);
            } finally {
                craftedBundle?.workerMethods[Symbol.dispose]();
            }
        });

        await testContext.test('edits, exports, deletes and restores native TEXT keys under the TEXT storage check', async () => {
            await engine.executeQuery(
                "CREATE TABLE native_text_keys (k TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID; " +
                "INSERT INTO native_text_keys VALUES ('1', 'text'), ('b', 'other'); " +
                'CREATE TABLE native_typeless_text_keys (k PRIMARY KEY, v TEXT) WITHOUT ROWID; ' +
                "INSERT INTO native_typeless_text_keys VALUES ('1', 'text'), (1, 'integer'), ('b', 'other')"
            );
            for (const table of ['native_text_keys', 'native_typeless_text_keys']) {
                const rows = async () => (await engine.executeQuery(
                    `SELECT typeof(k), CAST(k AS TEXT), v FROM ${table} ORDER BY v`
                ))[0].rows;
                const before = await rows();
                const page = await engine.fetchTableData(table, { columns: ['rowid', 'k', 'v'], limit: 10, offset: 0 });
                const textKey = page.rows.find(row => row[2] === 'text')![0] as string;
                assert.match(decodeURIComponent(textKey), /\["text","1"\]/);
                assert.deepStrictEqual(
                    await engine.getCellMetadata({ table, rowId: textKey, column: 'v' }),
                    { storageClass: 'text', byteLength: 4, textEncoding: 'utf-8' }
                );
                const chunks: string[] = [];
                await streamTableExport(
                    engine,
                    table,
                    ['v'],
                    { format: 'csv', rowIds: [textKey] },
                    { write: async chunk => { chunks.push(chunk); } }
                );
                assert.strictEqual(chunks.join(''), 'v\ntext');
                const affectedCells = await engine.updateCellBatch(table, [
                    { rowId: textKey, column: 'v', value: 'text-edited' }
                ]);
                assert.ok((await rows()).some(row => row[2] === 'text-edited'));
                await engine.undoModification({
                    description: 'Undo the native TEXT key edit',
                    modificationType: 'cell_update',
                    targetTable: table,
                    affectedCells
                });
                assert.deepStrictEqual(await rows(), before);
                const deletedRows = await engine.deleteRows(table, [textKey]);
                assert.strictEqual(deletedRows.length, 1);
                assert.deepStrictEqual(await rows(), before.filter(row => row[2] !== 'text'));
                await engine.undoModification({
                    description: 'Restore the native TEXT key row',
                    modificationType: 'row_delete',
                    targetTable: table,
                    deletedRows
                });
                assert.deepStrictEqual(await rows(), before);
            }
        });

        await testContext.test('addresses and pages a native key whose collation is stricter than its column', async () => {
            // 'A' and 'a' are distinct keys under the key's BINARY collation and
            // equal under the column's NOCASE. Each identity must name one row,
            // and a page turn must show both.
            await engine.executeQuery(
                'CREATE TABLE native_cased (a TEXT COLLATE NOCASE, g INTEGER, v TEXT, PRIMARY KEY (a COLLATE BINARY)) WITHOUT ROWID; ' +
                "INSERT INTO native_cased VALUES ('A', 1, 'A'), ('a', 1, 'a'), ('B', 2, 'B'), ('b', 1, 'b'), " +
                "('c', 2, 'c'), ('C', 2, 'C'), ('d', 1, 'd')"
            );
            const stored = async () => (await engine.executeQuery(
                'SELECT v FROM native_cased ORDER BY a COLLATE BINARY'
            ))[0].rows.map(row => row[0]);
            const before = await stored();

            for (const [sort, oracleOrder] of [
                [{}, 'a COLLATE BINARY ASC'],
                [{ orderBy: 'a', orderDir: 'DESC' as const }, 'a COLLATE BINARY DESC'],
                [{ orderBy: 'g', orderDir: 'ASC' as const }, 'g ASC, a COLLATE BINARY ASC']
            ] as const) {
                const oracle = (await engine.executeQuery(
                    `SELECT v FROM native_cased ORDER BY ${oracleOrder}`
                ))[0].rows.map(row => row[0]);
                const options = (page: number, keyset?: TableQueryOptions['keyset']) => ({
                    columns: ['rowid', 'a', 'g', 'v'],
                    ...sort,
                    limit: 1,
                    offset: page,
                    ...(keyset ? { keyset } : {})
                });
                const forward: unknown[] = [];
                let anchor: string | undefined;
                for (let page = 0; page < oracle.length; page++) {
                    const result = await engine.fetchTableData('native_cased', options(
                        page,
                        page === 0 ? { mode: 'first' } : { mode: 'after', anchor: anchor! }
                    ));
                    forward.push(...result.rows.map(row => row[3]));
                    anchor = result.keysetAnchors?.last;
                    assert.ok(anchor, `${oracleOrder}: anchor on page ${page}`);
                }
                assert.deepStrictEqual(forward, oracle, `${oracleOrder}: Next walk`);
                const backward: unknown[] = [];
                for (let page = oracle.length - 1; page >= 0; page--) {
                    const result = await engine.fetchTableData('native_cased', options(
                        page,
                        page === oracle.length - 1
                            ? { mode: 'last', lastPageRowCount: 1 }
                            : { mode: 'before', anchor: anchor! }
                    ));
                    backward.unshift(...result.rows.map(row => row[3]));
                    anchor = result.keysetAnchors?.first;
                }
                assert.deepStrictEqual(backward, oracle, `${oracleOrder}: Prev walk`);
                const offsetPages: unknown[] = [];
                for (let page = 0; page < oracle.length; page++) {
                    offsetPages.push(...(await engine.fetchTableData('native_cased', options(page))).rows.map(row => row[3]));
                }
                assert.deepStrictEqual(offsetPages, oracle, `${oracleOrder}: OFFSET pages`);
            }

            const page = await engine.fetchTableData('native_cased', {
                columns: ['rowid', 'a', 'g', 'v'],
                limit: 10,
                offset: 0
            });
            const lower = page.rows.find(row => row[3] === 'a')![0] as string;
            const missing = lower.replace(encodeURIComponent('["text","a"]'), encodeURIComponent('["text","zz"]'));
            assert.notStrictEqual(missing, lower);
            await assert.rejects(() => engine.deleteRows('native_cased', [lower, missing]));
            assert.deepStrictEqual(await stored(), before);
            assert.deepStrictEqual(
                await engine.getCellMetadata({ table: 'native_cased', rowId: lower, column: 'v' }),
                { storageClass: 'text', byteLength: 1, textEncoding: 'utf-8' }
            );
            const chunks: string[] = [];
            await streamTableExport(
                engine,
                'native_cased',
                ['v'],
                { format: 'csv', rowIds: [lower] },
                { write: async chunk => { chunks.push(chunk); } }
            );
            assert.strictEqual(chunks.join(''), 'v\na');
            await engine.updateCell('native_cased', lower, 'v', 'a-edited');
            await engine.updateCellBatch('native_cased', [{ rowId: lower, column: 'g', value: 9 }]);
            assert.deepStrictEqual(
                (await engine.executeQuery("SELECT a, g, v FROM native_cased WHERE a IN ('A', 'a') ORDER BY a COLLATE BINARY"))[0].rows,
                [['A', 1, 'A'], ['a', 9, 'a-edited']]
            );
            assert.strictEqual((await engine.deleteRows('native_cased', [lower])).length, 1);
            assert.deepStrictEqual(await stored(), before.filter(value => value !== 'a'));
        });

        await testContext.test('edits and replays a WITHOUT ROWID primary-key identity', async () => {
            await engine.executeQuery(
                'CREATE TABLE native_without_rowid (' +
                'tenant TEXT, sequence INTEGER, value TEXT, ' +
                'PRIMARY KEY (tenant, sequence)' +
                ') WITHOUT ROWID; ' +
                "INSERT INTO native_without_rowid VALUES " +
                "('north', 9007199254740993, 'before')"
            );
            const page = await engine.fetchTableData('native_without_rowid', {
                columns: ['rowid', 'tenant', 'sequence', 'value'],
                limit: 10,
                offset: 0
            });
            const oldIdentity = page.rows[0][0] as string;
            assert.match(oldIdentity, /^pk:/);

            const affectedCells = await engine.updateCellBatch('native_without_rowid', [
                { rowId: oldIdentity, column: 'tenant', value: 'south' },
                { rowId: oldIdentity, column: 'value', value: 'after' }
            ]);
            assert.ok(affectedCells[0].newRowId);
            const modification = {
                description: 'Native WITHOUT ROWID edit',
                modificationType: 'cell_update' as const,
                targetTable: 'native_without_rowid',
                affectedCells
            };
            assert.deepStrictEqual(
                (await engine.executeQuery(
                    'SELECT tenant, CAST(sequence AS TEXT), value FROM native_without_rowid'
                ))[0].rows,
                [['south', '9007199254740993', 'after']]
            );

            await engine.undoModification(modification);
            assert.deepStrictEqual(
                (await engine.executeQuery(
                    'SELECT tenant, CAST(sequence AS TEXT), value FROM native_without_rowid'
                ))[0].rows,
                [['north', '9007199254740993', 'before']]
            );
            await engine.redoModification(modification);
            assert.deepStrictEqual(
                (await engine.executeQuery(
                    'SELECT tenant, CAST(sequence AS TEXT), value FROM native_without_rowid'
                ))[0].rows,
                [['south', '9007199254740993', 'after']]
            );
        });

        await testContext.test('undoes dependent native composite-key changes in reverse transition order', async () => {
            await engine.executeQuery(
                'CREATE TABLE native_dependent_identity (' +
                'tenant INTEGER, sequence INTEGER, value TEXT, ' +
                'PRIMARY KEY (tenant, sequence)' +
                ') WITHOUT ROWID; ' +
                "INSERT INTO native_dependent_identity VALUES (1, 1, 'first'), (1, 2, 'second')"
            );
            const page = await engine.fetchTableData('native_dependent_identity', {
                columns: ['rowid', 'tenant', 'sequence', 'value'],
                orderBy: 'sequence',
                limit: 10,
                offset: 0
            });
            const affectedCells = await engine.updateCellBatch('native_dependent_identity', [
                { rowId: page.rows[0][0] as string, column: 'tenant', value: 2 },
                { rowId: page.rows[1][0] as string, column: 'sequence', value: 1 }
            ]);

            await engine.undoModification({
                description: 'Undo dependent native composite identities',
                modificationType: 'cell_update',
                targetTable: 'native_dependent_identity',
                affectedCells
            });

            assert.deepStrictEqual(
                (await engine.executeQuery(
                    'SELECT tenant, sequence, value FROM native_dependent_identity ORDER BY sequence'
                ))[0].rows,
                [[1, 1, 'first'], [1, 2, 'second']]
            );
        });

        await testContext.test('fails clearly when a native UPDATE trigger rewrites the primary key', async () => {
            await engine.executeQuery(
                'CREATE TABLE native_trigger_rekey_identity (' +
                'tenant TEXT, sequence INTEGER, value TEXT, PRIMARY KEY (tenant, sequence)' +
                ') WITHOUT ROWID; ' +
                "INSERT INTO native_trigger_rekey_identity VALUES ('north', 1, 'before'); " +
                'CREATE TRIGGER native_trigger_rekey_identity_after ' +
                'AFTER UPDATE OF value ON native_trigger_rekey_identity BEGIN ' +
                'UPDATE native_trigger_rekey_identity SET sequence = sequence + 1 ' +
                'WHERE tenant = NEW.tenant AND sequence = NEW.sequence; END'
            );
            const page = await engine.fetchTableData('native_trigger_rekey_identity', {
                columns: ['rowid', 'tenant', 'sequence', 'value'],
                limit: 1,
                offset: 0
            });

            await assert.rejects(
                engine.updateCell(
                    'native_trigger_rekey_identity',
                    page.rows[0][0] as string,
                    'value',
                    'after'
                ),
                    /UPDATE trigger changed or removed.*primary-key identity.*target table.*rolled back/is
            );
            await assert.rejects(
                engine.replaceOversizedCell(
                    'native_trigger_rekey_identity',
                    page.rows[0][0] as string,
                    'value',
                    'after',
                    { storageClass: 'text', byteLength: 6 },
                    5
                ),
                /UPDATE trigger changed or removed.*primary-key identity.*target table.*rolled back/is
            );
            assert.deepStrictEqual(
                (await engine.executeQuery(
                    'SELECT tenant, sequence, value FROM native_trigger_rekey_identity'
                ))[0].rows,
                [['north', 1, 'before']]
            );
        });

        await testContext.test('restores a deleted native WITHOUT ROWID row without generated columns', async () => {
            await engine.executeQuery(
                'CREATE TABLE native_generated_pk_row (' +
                'id INTEGER PRIMARY KEY, base INTEGER, ' +
                'stored_value INTEGER GENERATED ALWAYS AS (base * 2) STORED, ' +
                'virtual_value INTEGER GENERATED ALWAYS AS (base * 3) VIRTUAL' +
                ') WITHOUT ROWID; ' +
                'INSERT INTO native_generated_pk_row (id, base) VALUES (7, 5)'
            );
            const page = await engine.fetchTableData('native_generated_pk_row', {
                columns: ['rowid', 'id', 'base', 'stored_value', 'virtual_value'],
                limit: 10,
                offset: 0
            });
            const deletedRows = await engine.deleteRows(
                'native_generated_pk_row',
                [page.rows[0][0] as string]
            );
            assert.ok(deletedRows);

            await engine.undoModification({
                description: 'Restore generated native PK row',
                modificationType: 'row_delete',
                targetTable: 'native_generated_pk_row',
                deletedRows
            });

            assert.deepStrictEqual(
                (await engine.executeQuery(
                    'SELECT id, base, stored_value, virtual_value FROM native_generated_pk_row'
                ))[0].rows,
                [[7, 5, 10, 15]]
            );
        });

        await testContext.test('includes generated columns in an implicit native projection', async () => {
            await engine.executeQuery(
                'CREATE TABLE native_generated_projection (' +
                'base INTEGER, ' +
                'stored_value INTEGER GENERATED ALWAYS AS (base * 2) STORED, ' +
                'virtual_value INTEGER GENERATED ALWAYS AS (base * 3) VIRTUAL' +
                '); ' +
                'INSERT INTO native_generated_projection (base) VALUES (5)'
            );

            const page = await engine.fetchTableData('native_generated_projection', {
                columns: ['*'],
                limit: 10,
                offset: 0
            });

            assert.deepStrictEqual(
                page.headers,
                ['base', 'stored_value', 'virtual_value']
            );
            assert.deepStrictEqual(page.rows, [[5, 10, 15]]);
        });

        await testContext.test('restores a deleted native rowid row without generated columns', async () => {
            await engine.executeQuery(
                'CREATE TABLE native_generated_rowid_row (' +
                'base INTEGER, ' +
                'stored_value INTEGER GENERATED ALWAYS AS (base * 2) STORED, ' +
                'virtual_value INTEGER GENERATED ALWAYS AS (base * 3) VIRTUAL' +
                '); ' +
                'INSERT INTO native_generated_rowid_row (rowid, base) VALUES (9, 5)'
            );
            const deletedRows = await engine.deleteRows('native_generated_rowid_row', [9]);
            assert.ok(deletedRows);

            await engine.undoModification({
                description: 'Restore generated native rowid row',
                modificationType: 'row_delete',
                targetTable: 'native_generated_rowid_row',
                deletedRows
            });

            assert.deepStrictEqual(
                (await engine.executeQuery(
                    'SELECT rowid, base, stored_value, virtual_value FROM native_generated_rowid_row'
                ))[0].rows,
                [[9, 5, 10, 15]]
            );
        });

        await testContext.test('restores a deleted native row to its deterministic grid position', async () => {
            await engine.executeQuery(
                'CREATE TABLE native_row_ordinal (id INTEGER PRIMARY KEY, value TEXT); ' +
                "INSERT INTO native_row_ordinal VALUES (1, 'first'), (2, 'middle'), (3, 'last')"
            );
            const before = await engine.fetchTableData('native_row_ordinal', {
                columns: ['rowid', 'id', 'value'],
                orderBy: 'id',
                limit: 10,
                offset: 0
            });
            const deletedRows = await engine.deleteRows('native_row_ordinal', [2]);
            assert.ok(deletedRows);

            await engine.undoModification({
                description: 'Restore middle native row',
                modificationType: 'row_delete',
                targetTable: 'native_row_ordinal',
                deletedRows
            });

            const after = await engine.fetchTableData('native_row_ordinal', {
                columns: ['rowid', 'id', 'value'],
                orderBy: 'id',
                limit: 10,
                offset: 0
            });
            assert.deepStrictEqual(after.rows, before.rows);
            assert.deepStrictEqual(after.rows.map(row => row[0]), [1, 2, 3]);
        });

        await testContext.test('restores a dropped native middle column with exact schema and dependents', async () => {
            const createTableSql =
                "CREATE TABLE native_column_restore_parent (id INTEGER PRIMARY KEY, removed TEXT NOT NULL DEFAULT 'fallback' CHECK(length(removed) > 0), tail TEXT)";
            const createRemovedIndexSql =
                'CREATE INDEX idx_native_column_restore_removed ON native_column_restore_parent(removed)';
            const createTailIndexSql =
                'CREATE INDEX idx_native_column_restore_tail ON native_column_restore_parent(tail)';
            const createTriggerSql =
                'CREATE TRIGGER trg_native_column_restore_tail AFTER UPDATE OF tail ' +
                'ON native_column_restore_parent BEGIN ' +
                'INSERT INTO native_column_restore_audit(value) VALUES (NEW.tail); END';
            await engine.executeQuery('PRAGMA foreign_keys = ON');
            await engine.executeQuery('CREATE TABLE native_column_restore_audit (value TEXT)');
            await engine.executeQuery(createTableSql);
            await engine.executeQuery(createRemovedIndexSql);
            await engine.executeQuery(createTailIndexSql);
            await engine.executeQuery(createTriggerSql);
            await engine.executeQuery(
                'CREATE VIEW native_column_restore_view AS ' +
                'SELECT id, tail FROM native_column_restore_parent'
            );
            await engine.executeQuery(
                'CREATE TABLE native_column_restore_child (' +
                'id INTEGER PRIMARY KEY, parent_id INTEGER ' +
                'REFERENCES native_column_restore_parent(id))'
            );
            await engine.executeQuery(
                "INSERT INTO native_column_restore_parent(rowid, id, removed, tail) VALUES " +
                "(7, 7, 'seven', 'tail-7'), (11, 11, 'eleven', 'tail-11')"
            );
            await engine.executeQuery('INSERT INTO native_column_restore_child VALUES (1, 7)');

            const removedData = (await engine.executeQuery(
                'SELECT rowid, removed FROM native_column_restore_parent ORDER BY rowid'
            ))[0].rows.map(row => ({ rowId: row[0] as number, value: row[1] }));
            await engine.deleteColumns(
                'native_column_restore_parent',
                ['removed'],
                ['idx_native_column_restore_removed']
            );
            const afterTableSql = (await engine.executeQuery(
                "SELECT sql FROM sqlite_schema WHERE type = 'table' " +
                "AND name = 'native_column_restore_parent'"
            ))[0].rows[0][0] as string;

            await engine.undoModification({
                description: 'Restore constrained native middle column',
                modificationType: 'column_drop',
                targetTable: 'native_column_restore_parent',
                deletedColumns: [{ name: 'removed', type: 'TEXT', data: removedData }],
                droppedIndexes: ['idx_native_column_restore_removed'],
                columnDropSnapshot: {
                    before: {
                        tableSql: createTableSql,
                        columns: ['id', 'removed', 'tail'],
                        identity: { kind: 'rowid' },
                        schemaObjects: [
                            {
                                type: 'index',
                                identifier: 'idx_native_column_restore_removed',
                                sql: createRemovedIndexSql
                            },
                            {
                                type: 'index',
                                identifier: 'idx_native_column_restore_tail',
                                sql: createTailIndexSql
                            },
                            {
                                type: 'trigger',
                                identifier: 'trg_native_column_restore_tail',
                                sql: createTriggerSql
                            }
                        ]
                    },
                    after: {
                        tableSql: afterTableSql,
                        columns: ['id', 'tail'],
                        identity: { kind: 'rowid' },
                        schemaObjects: [
                            {
                                type: 'index',
                                identifier: 'idx_native_column_restore_tail',
                                sql: createTailIndexSql
                            },
                            {
                                type: 'trigger',
                                identifier: 'trg_native_column_restore_tail',
                                sql: createTriggerSql
                            }
                        ]
                    }
                }
            } as any);

            const tableInfo = (await engine.executeQuery(
                'PRAGMA table_info(native_column_restore_parent)'
            ))[0].rows;
            assert.deepStrictEqual(
                tableInfo.map(column => [column[0], column[1], column[2], column[3], column[4]]),
                [
                    [0, 'id', 'INTEGER', 0, null],
                    [1, 'removed', 'TEXT', 1, "'fallback'"],
                    [2, 'tail', 'TEXT', 0, null]
                ]
            );
            assert.deepStrictEqual(
                (await engine.executeQuery(
                    'SELECT rowid AS grid_rowid, id, removed, tail ' +
                    'FROM native_column_restore_parent ORDER BY rowid'
                ))[0].rows,
                [[7, 7, 'seven', 'tail-7'], [11, 11, 'eleven', 'tail-11']]
            );
            assert.deepStrictEqual(
                (await engine.executeQuery(
                    "SELECT type, name, sql FROM sqlite_schema " +
                    "WHERE tbl_name = 'native_column_restore_parent' " +
                    "AND type IN ('index', 'trigger') AND sql IS NOT NULL " +
                    'ORDER BY type, name'
                ))[0].rows,
                [
                    ['index', 'idx_native_column_restore_removed', createRemovedIndexSql],
                    ['index', 'idx_native_column_restore_tail', createTailIndexSql],
                    ['trigger', 'trg_native_column_restore_tail', createTriggerSql]
                ]
            );
            assert.deepStrictEqual(
                (await engine.executeQuery(
                    'SELECT id, tail FROM native_column_restore_view ORDER BY id'
                ))[0].rows,
                [[7, 'tail-7'], [11, 'tail-11']]
            );
            assert.deepStrictEqual(
                (await engine.executeQuery('PRAGMA foreign_key_check'))[0]?.rows ?? [],
                []
            );
            assert.strictEqual(
                (await engine.executeQuery('PRAGMA foreign_keys'))[0].rows[0][0],
                1
            );
            await engine.executeQuery(
                "UPDATE native_column_restore_parent SET tail = 'changed' WHERE id = 7"
            );
            assert.deepStrictEqual(
                (await engine.executeQuery('SELECT value FROM native_column_restore_audit'))[0].rows,
                [['changed']]
            );
        });

        await testContext.test('preserves a native AUTOINCREMENT high-water mark across positional undo', async () => {
            const createTableSql =
                'CREATE TABLE native_column_restore_sequence (' +
                'id INTEGER PRIMARY KEY AUTOINCREMENT, removed TEXT, tail TEXT)';
            await engine.executeQuery(createTableSql);
            await engine.executeQuery(
                "INSERT INTO native_column_restore_sequence(id, removed, tail) VALUES " +
                "(1, 'one', 'tail-1'), (100, 'retired', 'tail-100')"
            );
            await engine.executeQuery('DELETE FROM native_column_restore_sequence WHERE id = 100');
            const removedData = (await engine.executeQuery(
                'SELECT rowid AS grid_rowid, removed FROM native_column_restore_sequence'
            ))[0].rows.map(row => ({ rowId: row[0] as number, value: row[1] }));

            await engine.deleteColumns('native_column_restore_sequence', ['removed']);
            const afterTableSql = (await engine.executeQuery(
                "SELECT sql FROM sqlite_schema WHERE type = 'table' " +
                "AND name = 'native_column_restore_sequence'"
            ))[0].rows[0][0] as string;
            await engine.undoModification({
                modificationType: 'column_drop',
                targetTable: 'native_column_restore_sequence',
                description: 'Restore native AUTOINCREMENT middle column',
                deletedColumns: [{ name: 'removed', type: 'TEXT', data: removedData }],
                columnDropSnapshot: {
                    before: {
                        tableSql: createTableSql,
                        columns: ['id', 'removed', 'tail'],
                        identity: { kind: 'rowid' },
                        schemaObjects: []
                    },
                    after: {
                        tableSql: afterTableSql,
                        columns: ['id', 'tail'],
                        identity: { kind: 'rowid' },
                        schemaObjects: []
                    }
                }
            } as any);

            assert.strictEqual(
                (await engine.executeQuery(
                    "SELECT seq FROM sqlite_sequence WHERE name = 'native_column_restore_sequence'"
                ))[0].rows[0][0],
                100
            );
            await engine.executeQuery(
                "INSERT INTO native_column_restore_sequence(removed, tail) " +
                "VALUES ('next', 'tail-next')"
            );
            assert.strictEqual(
                (await engine.executeQuery(
                    "SELECT id FROM native_column_restore_sequence WHERE tail = 'tail-next'"
                ))[0].rows[0][0],
                101
            );
        });

        await testContext.test('allows native positional undo with a pre-existing FK violation', async () => {
            await engine.executeQuery('PRAGMA foreign_keys = OFF');
            try {
                await engine.executeQuery(
                    'CREATE TABLE native_preexisting_fk_parent (id INTEGER PRIMARY KEY)'
                );
                await engine.executeQuery(
                    'CREATE TABLE native_preexisting_fk_child (' +
                    'id INTEGER PRIMARY KEY, parent_id INTEGER ' +
                    'REFERENCES native_preexisting_fk_parent(id)) WITHOUT ROWID'
                );
                await engine.executeQuery(
                    'INSERT INTO native_preexisting_fk_child VALUES (1, 999), (2, 999)'
                );
                await engine.executeQuery('PRAGMA foreign_keys = ON');
                assert.deepStrictEqual(
                    (await engine.executeQuery('PRAGMA foreign_key_check'))[0].rows,
                    [
                        ['native_preexisting_fk_child', null, 'native_preexisting_fk_parent', 0],
                        ['native_preexisting_fk_child', null, 'native_preexisting_fk_parent', 0]
                    ]
                );

                const createTableSql =
                    'CREATE TABLE native_fk_baseline_restore (' +
                    'id INTEGER PRIMARY KEY, removed TEXT, tail TEXT)';
                await engine.executeQuery(createTableSql);
                await engine.executeQuery(
                    "INSERT INTO native_fk_baseline_restore(rowid, id, removed, tail) " +
                    "VALUES (7, 7, 'saved', 'tail')"
                );
                const removedData = (await engine.executeQuery(
                    'SELECT rowid AS grid_rowid, removed FROM native_fk_baseline_restore'
                ))[0].rows.map(row => ({ rowId: row[0], value: row[1] }));
                await engine.deleteColumns('native_fk_baseline_restore', ['removed']);
                const afterTableSql = (await engine.executeQuery(
                    "SELECT sql FROM sqlite_schema WHERE type = 'table' " +
                    "AND name = 'native_fk_baseline_restore'"
                ))[0].rows[0][0] as string;

                await engine.undoModification({
                    modificationType: 'column_drop',
                    targetTable: 'native_fk_baseline_restore',
                    description: 'Restore with unrelated pre-existing FK violation',
                    deletedColumns: [{ name: 'removed', type: 'TEXT', data: removedData }],
                    columnDropSnapshot: {
                        before: {
                            tableSql: createTableSql,
                            columns: ['id', 'removed', 'tail'],
                            identity: { kind: 'rowid' },
                            schemaObjects: []
                        },
                        after: {
                            tableSql: afterTableSql,
                            columns: ['id', 'tail'],
                            identity: { kind: 'rowid' },
                            schemaObjects: []
                        }
                    }
                } as any);

                assert.deepStrictEqual(
                    (await engine.executeQuery(
                        'SELECT rowid AS grid_rowid, id, removed, tail ' +
                        'FROM native_fk_baseline_restore'
                    ))[0].rows,
                    [[7, 7, 'saved', 'tail']]
                );
                assert.deepStrictEqual(
                    (await engine.executeQuery('PRAGMA foreign_key_check'))[0].rows,
                    [
                        ['native_preexisting_fk_child', null, 'native_preexisting_fk_parent', 0],
                        ['native_preexisting_fk_child', null, 'native_preexisting_fk_parent', 0]
                    ]
                );
            } finally {
                await engine.executeQuery('PRAGMA foreign_keys = OFF');
                await engine.executeQuery('DROP TABLE IF EXISTS native_preexisting_fk_child');
                await engine.executeQuery('DROP TABLE IF EXISTS native_preexisting_fk_parent');
                await engine.executeQuery('PRAGMA foreign_keys = ON');
            }
        });

        await testContext.test('uses the non-shadowable native FK check for positional undo', async () => {
            await engine.executeQuery(
                'CREATE TABLE native_rebuild_fk_parent (id INTEGER PRIMARY KEY)'
            );
            await engine.executeQuery('INSERT INTO native_rebuild_fk_parent VALUES (1)');
            const createTableSql =
                'CREATE TABLE native_rebuild_fk_target (' +
                'id INTEGER PRIMARY KEY, removed INTEGER ' +
                'REFERENCES native_rebuild_fk_parent(id), tail TEXT)';
            await engine.executeQuery(createTableSql);
            await engine.executeQuery(
                "INSERT INTO native_rebuild_fk_target(rowid, id, removed, tail) " +
                "VALUES (7, 7, 1, 'tail')"
            );
            await engine.deleteColumns('native_rebuild_fk_target', ['removed']);
            const afterTableSql = (await engine.executeQuery(
                "SELECT sql FROM sqlite_schema WHERE type = 'table' " +
                "AND name = 'native_rebuild_fk_target'"
            ))[0].rows[0][0] as string;
            await engine.executeQuery(
                'CREATE TABLE pragma_foreign_key_check (' +
                '"table" TEXT, rowid INTEGER, parent TEXT, fkid INTEGER)'
            );
            try {
                await assert.rejects(
                    engine.undoModification({
                        modificationType: 'column_drop',
                        targetTable: 'native_rebuild_fk_target',
                        description: 'Reject a shadowed native FK check',
                        deletedColumns: [{
                            name: 'removed',
                            type: 'INTEGER',
                            data: [{ rowId: 7, value: 999 }]
                        }],
                        columnDropSnapshot: {
                            before: {
                                tableSql: createTableSql,
                                columns: ['id', 'removed', 'tail'],
                                identity: { kind: 'rowid' },
                                schemaObjects: []
                            },
                            after: {
                                tableSql: afterTableSql,
                                columns: ['id', 'tail'],
                                identity: { kind: 'rowid' },
                                schemaObjects: []
                            }
                        }
                    } as any),
                    /new violations/i
                );
                assert.deepStrictEqual(
                    (await engine.executeQuery(
                        'PRAGMA table_info(native_rebuild_fk_target)'
                    ))[0].rows.map(column => column[1]),
                    ['id', 'tail']
                );
                assert.deepStrictEqual(
                    (await engine.executeQuery('PRAGMA foreign_key_check'))[0]?.rows ?? [],
                    []
                );
            } finally {
                await engine.executeQuery('DROP TABLE pragma_foreign_key_check');
            }
        });

        await testContext.test('rolls back a stale native guarded column restore', async () => {
            const createTableSql =
                'CREATE TABLE native_guarded_column_restore (' +
                'id INTEGER PRIMARY KEY, removed TEXT, tail TEXT)';
            await engine.executeQuery(createTableSql);
            await engine.executeQuery(
                "INSERT INTO native_guarded_column_restore(rowid, id, removed, tail) " +
                "VALUES (5, 5, 'value', 'tail')"
            );
            await engine.deleteColumns('native_guarded_column_restore', ['removed']);

            await assert.rejects(
                engine.undoModification({
                    description: 'Reject stale native column history',
                    modificationType: 'column_drop',
                    targetTable: 'native_guarded_column_restore',
                    deletedColumns: [{
                        name: 'removed',
                        type: 'TEXT',
                        data: [{ rowId: 5, value: 'value' }]
                    }],
                    columnDropSnapshot: {
                        before: {
                            tableSql: createTableSql,
                            columns: ['id', 'removed', 'tail'],
                            identity: { kind: 'rowid' },
                            schemaObjects: []
                        },
                        after: {
                            tableSql:
                                'CREATE TABLE native_guarded_column_restore (id INTEGER PRIMARY KEY)',
                            columns: ['id', 'tail'],
                            identity: { kind: 'rowid' },
                            schemaObjects: []
                        }
                    }
                } as any),
                /schema changed/i
            );

            assert.deepStrictEqual(
                (await engine.executeQuery(
                    'PRAGMA table_info(native_guarded_column_restore)'
                ))[0].rows.map(column => column[1]),
                ['id', 'tail']
            );
            assert.deepStrictEqual(
                (await engine.executeQuery(
                    'SELECT rowid AS grid_rowid, id, tail FROM native_guarded_column_restore'
                ))[0].rows,
                [[5, 5, 'tail']]
            );
        });

        await testContext.test('rejects stale native table-create undo without deleting replacement data', async () => {
            const table = 'native_guarded_table_create';
            const columns = [
                { name: 'id', type: 'INTEGER', primaryKey: true, notNull: false },
                { name: 'value', type: 'TEXT', primaryKey: false, notNull: false }
            ];
            const tableCreateSnapshot = await engine.createTable(table, columns);

            await engine.executeQuery(`DROP TABLE ${table}`);
            await engine.executeQuery(
                `CREATE TABLE ${table} (id INTEGER PRIMARY KEY, replacement BLOB)`
            );
            await engine.executeQuery(
                `INSERT INTO ${table}(id, replacement) VALUES (1, X'CAFE')`
            );

            await assert.rejects(
                engine.undoModification({
                    description: 'Undo stale native table creation',
                    modificationType: 'table_create',
                    targetTable: table,
                    tableDef: { columns },
                    tableCreateSnapshot
                } as any),
                /schema changed/i
            );
            assert.deepStrictEqual(
                (await engine.executeQuery(
                    `SELECT id, typeof(replacement), hex(replacement) FROM ${table}`
                ))[0].rows,
                [[1, 'blob', 'CAFE']]
            );

            await engine.executeQuery(`DROP TABLE ${table}`);
            await engine.executeQuery(tableCreateSnapshot.tableSql);
            await engine.executeQuery(`INSERT INTO ${table}(id, value) VALUES (2, 'kept')`);
            await assert.rejects(
                engine.undoModification({
                    description: 'Undo non-empty native table creation',
                    modificationType: 'table_create',
                    targetTable: table,
                    tableDef: { columns },
                    tableCreateSnapshot
                } as any),
                /contains data/i
            );
            assert.deepStrictEqual(
                (await engine.executeQuery(`SELECT id, value FROM ${table}`))[0].rows,
                [[2, 'kept']]
            );
        });

        await testContext.test('rejects stale native column-add undo without deleting replacement data', async () => {
            const table = 'native_guarded_column_add';
            await engine.executeQuery(`CREATE TABLE ${table} (id INTEGER PRIMARY KEY)`);
            await engine.executeQuery(`INSERT INTO ${table}(id) VALUES (1)`);
            const columnAddSnapshot = await engine.addColumn(table, 'added', 'TEXT');

            await engine.executeQuery(`ALTER TABLE ${table} DROP COLUMN added`);
            await engine.executeQuery(`ALTER TABLE ${table} ADD COLUMN added BLOB`);
            await engine.executeQuery(`UPDATE ${table} SET added = X'BEEF' WHERE id = 1`);

            await assert.rejects(
                engine.undoModification({
                    description: 'Undo stale native column addition',
                    modificationType: 'column_add',
                    targetTable: table,
                    targetColumn: 'added',
                    columnDef: { type: 'TEXT' },
                    columnAddSnapshot
                } as any),
                /schema changed/i
            );
            assert.deepStrictEqual(
                (await engine.executeQuery(
                    `SELECT typeof(added), hex(added) FROM ${table} WHERE id = 1`
                ))[0].rows,
                [['blob', 'BEEF']]
            );
        });

        await testContext.test('rejects stale native column-drop redo without deleting replacement data', async () => {
            const table = 'native_guarded_column_drop_redo';
            await engine.executeQuery(
                `CREATE TABLE ${table} (id INTEGER PRIMARY KEY, removed TEXT, tail TEXT)`
            );
            await engine.executeQuery(
                `INSERT INTO ${table}(id, removed, tail) VALUES (1, 'original', 'tail')`
            );
            const before = await captureNativeRowidTableState(engine, table);
            const after = await engine.deleteColumns(table, ['removed']);
            const modification = {
                description: 'Redo guarded native column deletion',
                modificationType: 'column_drop',
                targetTable: table,
                deletedColumns: [{
                    name: 'removed',
                    type: 'TEXT',
                    data: [{ rowId: 1, value: 'original' }]
                }],
                columnDropSnapshot: { before, after }
            } as any;
            await engine.undoModification(modification);

            await engine.executeQuery(`ALTER TABLE ${table} DROP COLUMN removed`);
            await engine.executeQuery(`ALTER TABLE ${table} ADD COLUMN removed BLOB`);
            await engine.executeQuery(`UPDATE ${table} SET removed = X'FACE' WHERE id = 1`);

            await assert.rejects(engine.redoModification(modification), /schema changed/i);
            assert.deepStrictEqual(
                (await engine.executeQuery(
                    `SELECT typeof(removed), hex(removed), tail FROM ${table} WHERE id = 1`
                ))[0].rows,
                [['blob', 'FACE', 'tail']]
            );
        });

        await testContext.test('preserves an unsafe native INTEGER prior when undoing a typeless cell', async () => {
            await engine.executeQuery(
                'CREATE TABLE native_typeless_undo (' +
                'id INTEGER PRIMARY KEY, value' +
                ') WITHOUT ROWID; ' +
                'INSERT INTO native_typeless_undo VALUES (1, 9007199254740993)'
            );
            const page = await engine.fetchTableData('native_typeless_undo', {
                columns: ['rowid', 'id', 'value'],
                limit: 10,
                offset: 0
            });
            const affectedCells = await engine.updateCellBatch('native_typeless_undo', [{
                rowId: page.rows[0][0] as string,
                column: 'value',
                value: 'changed'
            }]);
            assert.strictEqual(typeof affectedCells[0].priorValue, 'bigint');

            await engine.undoModification({
                description: 'Restore unsafe native typeless INTEGER',
                modificationType: 'cell_update',
                targetTable: 'native_typeless_undo',
                affectedCells
            });

            assert.deepStrictEqual(
                (await engine.executeQuery(
                    'SELECT typeof(value), CAST(value AS TEXT) FROM native_typeless_undo'
                ))[0].rows,
                [['integer', '9007199254740993']]
            );
        });

        await testContext.test('guards native set and JSON cell history against untracked writes', async () => {
            await engine.executeQuery(
                'CREATE TABLE native_cell_history_cas (value TEXT, payload TEXT); ' +
                "INSERT INTO native_cell_history_cas VALUES " +
                "('before', '{\"status\":\"draft\",\"owner\":\"ada\"}')"
            );

            const setCells = await engine.updateCellBatch('native_cell_history_cas', [{
                rowId: 1,
                column: 'value',
                value: 'after'
            }]);
            assert.deepStrictEqual(setCells[0].priorState, {
                storageClass: 'text',
                value: 'before'
            });
            assert.deepStrictEqual(setCells[0].postState, {
                storageClass: 'text',
                value: 'after'
            });
            const setModification = {
                description: 'Guard native set history',
                modificationType: 'cell_update' as const,
                targetTable: 'native_cell_history_cas',
                affectedCells: setCells
            };
            await engine.executeQuery(
                "UPDATE native_cell_history_cas SET value = 'external' WHERE rowid = 1"
            );
            await assert.rejects(
                engine.undoModification(setModification),
                /changed outside SQLite Explorer history/i
            );
            assert.strictEqual(
                (await engine.executeQuery(
                    'SELECT value FROM native_cell_history_cas WHERE rowid = 1'
                ))[0].rows[0][0],
                'external'
            );

            const jsonCells = await engine.updateCellBatch('native_cell_history_cas', [{
                rowId: 1,
                column: 'payload',
                value: '{"status":"published"}',
                operation: 'json_patch'
            }]);
            const jsonModification = {
                description: 'Guard native JSON history',
                modificationType: 'cell_update' as const,
                targetTable: 'native_cell_history_cas',
                affectedCells: jsonCells
            };
            await engine.executeQuery(
                "UPDATE native_cell_history_cas SET payload = " +
                "json_set(payload, '$.reviewer', 'grace') WHERE rowid = 1"
            );
            await engine.undoModification(jsonModification);
            assert.deepStrictEqual(
                JSON.parse((await engine.executeQuery(
                    'SELECT payload FROM native_cell_history_cas WHERE rowid = 1'
                ))[0].rows[0][0] as string),
                { status: 'draft', owner: 'ada', reviewer: 'grace' }
            );
            await engine.redoModification(jsonModification);
            assert.deepStrictEqual(
                JSON.parse((await engine.executeQuery(
                    'SELECT payload FROM native_cell_history_cas WHERE rowid = 1'
                ))[0].rows[0][0] as string),
                { status: 'published', owner: 'ada', reviewer: 'grace' }
            );
            await engine.executeQuery(
                "UPDATE native_cell_history_cas SET payload = " +
                "json_set(payload, '$.status', 'external') WHERE rowid = 1"
            );
            await assert.rejects(
                engine.undoModification(jsonModification),
                /changed outside SQLite Explorer history/i
            );
            assert.strictEqual(
                JSON.parse((await engine.executeQuery(
                    'SELECT payload FROM native_cell_history_cas WHERE rowid = 1'
                ))[0].rows[0][0] as string).status,
                'external'
            );
        });

        await testContext.test('preserves an unsafe native INTEGER when restoring a deleted typeless row', async () => {
            await engine.executeQuery(
                'CREATE TABLE native_typeless_restore (value); ' +
                'INSERT INTO native_typeless_restore (rowid, value) VALUES (11, 9007199254740993)'
            );
            const deletedRows = await engine.deleteRows('native_typeless_restore', [11]);
            assert.ok(deletedRows);
            assert.strictEqual(typeof deletedRows[0].row.value, 'bigint');

            await engine.undoModification({
                description: 'Restore deleted unsafe native typeless INTEGER',
                modificationType: 'row_delete',
                targetTable: 'native_typeless_restore',
                deletedRows
            });

            assert.deepStrictEqual(
                (await engine.executeQuery(
                    'SELECT rowid, typeof(value), CAST(value AS TEXT) FROM native_typeless_restore'
                ))[0].rows,
                [[11, 'integer', '9007199254740993']]
            );
        });

        await testContext.test('enumerates and loads native tables that shadow PRAGMA virtual-table names', async () => {
            await engine.executeQuery(
                'CREATE TABLE native_pragma_shadow_target (' +
                'id INTEGER PRIMARY KEY, value TEXT); ' +
                "INSERT INTO native_pragma_shadow_target VALUES (1, 'before'); " +
                'CREATE TABLE pragma_table_info (dummy TEXT)'
            );

            const infoShadowSchema = await engine.fetchSchema();
            assert.ok(
                infoShadowSchema.tables.some(
                    table => table.identifier === 'native_pragma_shadow_target'
                )
            );

            await engine.executeQuery(
                'CREATE TABLE pragma_table_list (dummy TEXT); ' +
                'CREATE TABLE pragma_table_xinfo (dummy TEXT)'
            );
            const fullyShadowedSchema = await engine.fetchSchema();
            const identifiers = new Set(
                fullyShadowedSchema.tables.map(table => table.identifier)
            );
            for (const table of [
                'native_pragma_shadow_target',
                'pragma_table_info',
                'pragma_table_list',
                'pragma_table_xinfo'
            ]) {
                assert.ok(identifiers.has(table), `schema omitted ${table}`);
            }

            const page = await engine.fetchTableData('native_pragma_shadow_target', {
                columns: ['rowid', 'id', 'value'],
                limit: 10,
                offset: 0
            });
            assert.deepStrictEqual(page.rows, [[1, 1, 'before']]);

            await engine.insertRow('native_pragma_shadow_target', { value: 'after' });
            assert.deepStrictEqual(
                (await engine.executeQuery(
                    'SELECT id, value FROM native_pragma_shadow_target ORDER BY id'
                ))[0].rows,
                [[1, 'before'], [2, 'after']]
            );

            // The SQL console names a query's columns from table_info of a
            // TEMP view, which must be SQLite's own table here as well.
            assert.deepStrictEqual(
                (await engine.executeReadQuery(
                    'SELECT id, value FROM native_pragma_shadow_target ORDER BY id'
                )).rows,
                [[1, 'before'], [2, 'after']]
            );
        });

        await testContext.test('loads and edits a native FTS5 virtual table through rowid identity', async (ftsContext) => {
            try {
                await engine.executeQuery(
                    'CREATE VIRTUAL TABLE native_fts_identity USING fts5(body)'
                );
            } catch (error) {
                if (/no such module:\s*fts5/i.test(String(error))) {
                    ftsContext.skip('bundled native SQLite does not include FTS5');
                    return;
                }
                throw error;
            }

            await engine.executeQuery(
                "INSERT INTO native_fts_identity(rowid, body) VALUES (7, 'before')"
            );
            const schema = await engine.fetchSchema();
            assert.deepStrictEqual(
                schema.tables.find(table => table.identifier === 'native_fts_identity')?.identity,
                { kind: 'rowid' }
            );

            const page = await engine.fetchTableData('native_fts_identity', {
                columns: ['rowid', 'body'],
                limit: 10,
                offset: 0
            });
            assert.strictEqual(page.rows[0][0], 7);
            await engine.updateCell('native_fts_identity', page.rows[0][0] as number, 'body', 'after');
            assert.deepStrictEqual(
                (await engine.executeQuery(
                    'SELECT rowid, body FROM native_fts_identity'
                ))[0].rows,
                [[7, 'after']]
            );

            const shadowPage = await engine.fetchTableData('native_fts_identity_content', {
                columns: ['rowid', 'c0'],
                limit: 10,
                offset: 0
            });
            await engine.updateCell(
                'native_fts_identity_content',
                shadowPage.rows[0][0] as number,
                'c0',
                'shadow-after'
            );
            assert.strictEqual(
                (await engine.executeQuery(
                    'SELECT c0 FROM native_fts_identity_content'
                ))[0].rows[0][0],
                'shadow-after'
            );
        });

        await testContext.test('opens WITHOUT ROWID FTS5 shadow tables with primary-key pagination', async () => {
            await engine.executeQuery('CREATE VIRTUAL TABLE native_fts_shadow USING fts5(body)');
            // Separate commits give the index multiple segments to paginate.
            for (const body of ['alpha', 'beta', 'gamma']) {
                await engine.executeQuery('INSERT INTO native_fts_shadow(body) VALUES (?)', [body]);
            }

            for (const fixture of [
                { table: 'native_fts_shadow_idx', columns: ['segid', 'term', 'pgno'], keys: ['segid', 'term'] },
                { table: 'native_fts_shadow_config', columns: ['k', 'v'], keys: ['k'] }
            ]) {
                const options: TableQueryOptions = {
                    columns: ['rowid', ...fixture.columns],
                    orderBy: 'rowid',
                    orderDir: 'ASC',
                    limit: 1,
                    offset: 0
                };
                const first = await engine.fetchTableData(fixture.table, {
                    ...options,
                    keyset: { mode: 'first' }
                });
                assert.strictEqual(first.rows.length, 1);
                assert.deepStrictEqual(
                    decodePrimaryKeyRecordId(first.rows[0][0] as string).columns,
                    fixture.keys
                );

                const schema = await engine.fetchSchema();
                const identity = schema.tables.find(table => table.identifier === fixture.table)?.identity;
                assert.strictEqual(identity?.kind, 'primaryKey');
                assert.deepStrictEqual(
                    identity?.kind === 'primaryKey' ? identity.columns.map(column => column.identifier) : [],
                    fixture.keys
                );
                assert.deepStrictEqual(
                    (await engine.executeQuery(ROWID_TABLE_AUTHORITY_SQL, [fixture.table, fixture.table]))[0].rows,
                    []
                );
                assert.deepStrictEqual(
                    (await engine.executeQuery(WITHOUT_ROWID_TABLE_SQL, [fixture.table]))[0].rows,
                    [[1]]
                );

                const expected = (await engine.executeQuery(
                    `SELECT * FROM ${fixture.table} ORDER BY ${fixture.keys.join(', ')}`
                ))[0].rows;
                assert.deepStrictEqual(await engine.fetchTableCount(fixture.table, {}), {
                    count: expected.length,
                    isExact: true
                });
                assert.deepStrictEqual(first.rows[0].slice(1), expected[0]);
                let page = first;
                for (let offset = 1; offset < expected.length; offset++) {
                    assert.ok(page.keysetAnchors?.last);
                    page = await engine.fetchTableData(fixture.table, {
                        ...options,
                        offset,
                        keyset: { mode: 'after', anchor: page.keysetAnchors.last }
                    });
                    assert.deepStrictEqual(page.rows.map(row => row.slice(1)), [expected[offset]]);
                }
                const offsetPage = await engine.fetchTableData(fixture.table, { ...options, limit: 10 });
                assert.deepStrictEqual(offsetPage.rows.map(row => row.slice(1)), expected);
            }
        });

        await testContext.test('surfaces native generated columns as read-only metadata', async () => {
            await engine.executeQuery(
                'CREATE TABLE native_generated_metadata (' +
                'base INTEGER, ' +
                'virtual_value INTEGER GENERATED ALWAYS AS (base * 2) VIRTUAL, ' +
                'stored_value INTEGER GENERATED ALWAYS AS (base * 3) STORED)'
            );
            const info = await engine.getTableInfo('native_generated_metadata');
            assert.deepStrictEqual(
                info.map(column => [column.identifier, column.isGenerated]),
                [
                    ['base', false],
                    ['virtual_value', true],
                    ['stored_value', true]
                ]
            );
        });

        await testContext.test('carries exact unsafe INTEGER text through native view previews', async () => {
            const preview = await engine.previewViewDefinition(
                'native_unsafe_integer_preview',
                'SELECT 9007199254740993 AS value',
                10,
                'create'
            );

            assert.strictEqual(preview.rows[0][0], 9007199254740992);
            assert.strictEqual(preview.exactIntegerTexts?.[0]?.[0], '9007199254740993');
        });

        await testContext.test('carries integral REAL storage text through native data and previews', async () => {
            await engine.executeQuery(
                'CREATE TABLE native_integral_reals (value); ' +
                'INSERT INTO native_integral_reals(value) VALUES (CAST(1 AS REAL))'
            );
            const result = await engine.fetchTableData('native_integral_reals', {
                columns: ['value'],
                globalFilterColumns: ['value'],
                globalFilter: '.',
                limit: 10,
                offset: 0
            });
            assert.strictEqual(result.rows[0][0], 1);
            assert.strictEqual(result.exactIntegerTexts?.[0]?.[0], '1.0');

            const preview = await engine.previewViewDefinition(
                'native_integral_real_preview',
                'SELECT CAST(1 AS REAL) AS value',
                10,
                'create'
            );
            assert.strictEqual(preview.rows[0][0], 1);
            assert.strictEqual(preview.exactIntegerTexts?.[0]?.[0], '1.0');
        });

        await testContext.test('carries authoritative SQLite text for divergent native REALs', async () => {
            // SQLite REAL-to-text rendering is version-sensitive; the assertion
            // below is paired with the bundled version pinned at the lane start.
            const expectedText = DIVERGENT_REAL_TEXT_BY_NATIVE_SQLITE_VERSION[
                BUNDLED_TXIKI_SQLITE_VERSION
            ];
            assert.ok(expectedText, 'record the REAL rendering when the bundled SQLite version changes');
            const preview = await engine.previewViewDefinition(
                'native_divergent_real_preview',
                'SELECT 9.652937795298495e282 AS value',
                10,
                'create'
            );

            assert.strictEqual(preview.rows[0][0], 9.652937795298495e282);
            assert.strictEqual(
                preview.exactIntegerTexts?.[0]?.[0],
                expectedText
            );
        });

        await testContext.test('degrades exact REAL companions without failing a 1001-column native preview', async () => {
            const expressions = Array.from({ length: 1001 }, (_, index) => {
                if (index === 0) return '9007199254740993 AS c0';
                if (index === 1) return 'CAST(1 AS REAL) AS c1';
                return `0 AS c${index}`;
            });
            const preview = await engine.previewViewDefinition(
                'native_wide_numeric_preview',
                `SELECT ${expressions.join(', ')}`,
                1,
                'create'
            );

            assert.strictEqual(preview.headers.length, 1001);
            assert.strictEqual(preview.rows[0].length, 1001);
            assert.strictEqual(preview.rows[0][0], 9007199254740992);
            assert.strictEqual(preview.exactIntegerTexts?.[0]?.[0], '9007199254740993');
            assert.strictEqual(preview.exactIntegerTexts?.[0]?.[1], undefined);
        });

        await testContext.test('restores divergent REAL text for a 1001-column rowid-keyed native table', async () => {
            const columnNames = Array.from({ length: 1000 }, (_, index) => `c${index}`);
            await engine.executeQuery(
                `CREATE TABLE native_wide_real_rows (${columnNames.map(name => `"${name}"`).join(', ')}); ` +
                'INSERT INTO native_wide_real_rows(c0) VALUES (9.652937795298495e282)'
            );
            const result = await engine.fetchTableData('native_wide_real_rows', {
                columns: ['rowid', ...columnNames],
                globalFilterColumns: columnNames,
                limit: 1,
                offset: 0
            });

            assert.strictEqual(result.rows[0].length, 1001);
            assert.strictEqual(typeof result.exactIntegerTexts?.[0]?.[1], 'string');
            assert.notStrictEqual(
                result.exactIntegerTexts?.[0]?.[1],
                String(result.rows[0][1])
            );
        });

        await testContext.test('loads native table pages at both maximum-width boundaries', async () => {
            for (const declaredColumnCount of [1999, 2000]) {
                for (const withoutRowId of [false, true]) {
                    const columns = Array.from(
                        { length: declaredColumnCount },
                        (_, index) => `c${index}`
                    );
                    const table = `native_containment_width_${declaredColumnCount}_${withoutRowId ? 'pk' : 'rowid'}`;
                    const definitions = columns.map((column, index) => (
                        withoutRowId && index === 0
                            ? `"${column}" INTEGER PRIMARY KEY`
                            : `"${column}" TEXT`
                    ));
                    await engine.executeQuery(
                        `CREATE TABLE "${table}" (${definitions.join(', ')})` +
                        `${withoutRowId ? ' WITHOUT ROWID' : ''}; ` +
                        `INSERT INTO "${table}" ("c0", "c${declaredColumnCount - 1}") ` +
                        `VALUES (1, 'last')`
                    );

                    const page = await engine.fetchTableData(table, {
                        columns: ['rowid', ...columns],
                        globalFilterColumns: columns,
                        limit: 1,
                        offset: 0
                    });

                    assert.strictEqual(page.headers.length, declaredColumnCount + 1);
                    assert.strictEqual(page.rows[0].length, declaredColumnCount + 1);
                    assert.strictEqual(page.rows[0][1], withoutRowId ? 1 : '1');
                    assert.strictEqual(page.rows[0][declaredColumnCount], 'last');
                    assert.match(
                        String(page.rows[0][0]),
                        withoutRowId ? /^(?:pk|readonly-pk):/ : /^1$/
                    );
                }
            }
        });

        await testContext.test('nests native batch writes inside a host savepoint', async () => {
            await engine.executeQuery(
                "CREATE TABLE native_nested_batch (value TEXT); " +
                "INSERT INTO native_nested_batch(value) VALUES ('before')"
            );
            await engine.executeQuery('SAVEPOINT native_smoke_outer_batch');
            try {
                await engine.updateCellBatch('native_nested_batch', [{
                    rowId: 1,
                    column: 'value',
                    value: 'after'
                }]);
                await engine.executeQuery('RELEASE SAVEPOINT native_smoke_outer_batch');
            } catch (error) {
                await engine.executeQuery('ROLLBACK TO SAVEPOINT native_smoke_outer_batch');
                await engine.executeQuery('RELEASE SAVEPOINT native_smoke_outer_batch');
                throw error;
            }
            assert.deepStrictEqual(
                (await engine.executeQuery('SELECT value FROM native_nested_batch'))[0].rows,
                [['after']]
            );
        });

        await testContext.test('derives native numeric sidecars from one random evaluation', async () => {
            const preview = await engine.previewViewDefinition(
                'native_random_numeric_preview',
                'WITH RECURSIVE sequence(n) AS (' +
                'SELECT 1 UNION ALL SELECT n + 1 FROM sequence WHERE n < 24' +
                ') SELECT CAST(random() % 1000000 AS REAL) AS value FROM sequence',
                24,
                'create'
            );

            assert.strictEqual(preview.rows.length, 24);
            for (let rowIndex = 0; rowIndex < preview.rows.length; rowIndex++) {
                const exactText = preview.exactIntegerTexts?.[rowIndex]?.[0];
                assert.strictEqual(typeof exactText, 'string', `missing sidecar for row ${rowIndex}`);
                assert.strictEqual(Number(exactText), preview.rows[rowIndex][0]);
            }
        });

        await testContext.test('validates preserved trigger columns against native view edits', async () => {
            await engine.executeQuery(
                "CREATE TABLE native_trigger_column_source (a TEXT, b TEXT); " +
                "INSERT INTO native_trigger_column_source VALUES ('old-a', 'old-b'); " +
                'CREATE TABLE native_trigger_column_log (value TEXT); ' +
                'CREATE VIEW native_trigger_column_view AS ' +
                'SELECT a FROM native_trigger_column_source; ' +
                'CREATE TRIGGER native_trigger_column_update ' +
                'INSTEAD OF UPDATE ON native_trigger_column_view ' +
                "BEGIN INSERT INTO native_trigger_column_log VALUES (NEW.\"a\" || ':' || OLD.[a]); END"
            );

            await assert.rejects(
                engine.editView(
                    'native_trigger_column_view',
                    'SELECT b FROM native_trigger_column_source',
                    true
                ),
                error => {
                    const message = error instanceof Error ? error.message : String(error);
                    assert.match(message, /native_trigger_column_update/i);
                    assert.match(message, /missing view column/i);
                    assert.match(message, /\ba\b/i);
                    return true;
                }
            );
            assert.strictEqual(
                (await engine.getViewDefinition('native_trigger_column_view')).selectSql,
                'SELECT a FROM native_trigger_column_source'
            );
            await engine.executeQuery("UPDATE native_trigger_column_view SET a = 'new-a'");
            assert.strictEqual(
                (await engine.executeQuery('SELECT value FROM native_trigger_column_log'))[0]
                    .rows[0][0],
                'new-a:old-a'
            );

            await engine.executeQuery(
                "CREATE TABLE native_matching_trigger_source (a TEXT, b TEXT); " +
                "INSERT INTO native_matching_trigger_source VALUES ('old-a', 'old-b'); " +
                'CREATE TABLE native_matching_trigger_log (value TEXT); ' +
                'CREATE VIEW native_matching_trigger_view AS ' +
                'SELECT a FROM native_matching_trigger_source; ' +
                'CREATE TRIGGER native_matching_trigger_update ' +
                'INSTEAD OF UPDATE OF b ON native_matching_trigger_view ' +
                'BEGIN INSERT INTO native_matching_trigger_log VALUES (' +
                "NEW.[b] || ':' || OLD.\"b\" || ':NEW.a' /* OLD.a */); END"
            );
            await engine.editView(
                'native_matching_trigger_view',
                'SELECT b FROM native_matching_trigger_source',
                true
            );
            await engine.executeQuery("UPDATE native_matching_trigger_view SET b = 'new-b'");
            assert.strictEqual(
                (await engine.executeQuery('SELECT value FROM native_matching_trigger_log'))[0]
                    .rows[0][0],
                'new-b:old-b:NEW.a'
            );
        });

        await testContext.test('validates and previews with a legal disposable view name', async () => {
            await engine.validateViewDefinition('preview_candidate', USER_VIEW_BODY, 'create');
            const preview = await engine.previewViewDefinition(
                'preview_candidate',
                USER_VIEW_BODY,
                10,
                'create'
            );
            assert.deepStrictEqual(preview.headers, [
                'order_id',
                'order_number',
                'username',
                'email',
                'status',
                'total_amount',
                'item_count',
                'created_at',
                'max_item_price'
            ]);
            assert.deepStrictEqual(preview.rows, []);
        });

        await testContext.test('preserves legal native schema identifiers and rejects unusable names', async () => {
            const table = ' ui "table" 🚀 ';
            const firstColumn = ' id "column" 🧩 ';
            const addedColumn = ' added "column" ✨ ';
            const view = ' ui "view" 🚀 ';
            const column = {
                name: firstColumn,
                type: 'TEXT',
                primaryKey: false,
                notNull: false
            };

            await engine.createTable(table, [column]);
            await engine.addColumn(table, addedColumn, 'TEXT');
            assert.deepStrictEqual(
                (await engine.getTableInfo(table)).map(metadata => metadata.identifier),
                [firstColumn, addedColumn]
            );

            await engine.validateViewDefinition(view, 'SELECT 7 AS value', 'create');
            const preview = await engine.previewViewDefinition(
                view,
                'SELECT 7 AS value',
                10,
                'create'
            );
            assert.deepStrictEqual(preview.rows, [[7]]);
            const definition = await engine.createView(view, 'SELECT 7 AS value');
            assert.strictEqual(definition.identifier, view);

            await assert.rejects(
                engine.createTable('', [column]),
                /Table name is required/
            );
            await assert.rejects(
                engine.createTable('valid native table', [{ ...column, name: 'bad\0column' }]),
                /Column name cannot contain NUL/
            );
            await assert.rejects(
                engine.createTable('native duplicate column table', [
                    { ...column, name: 'value' },
                    { ...column, name: 'VALUE' }
                ]),
                /Column "VALUE" is defined more than once/
            );
            await assert.rejects(
                engine.addColumn(table, '', 'TEXT'),
                /Column name is required/
            );
            await assert.rejects(
                engine.addColumn(table, firstColumn, 'TEXT'),
                /already exists in table/
            );
            await assert.rejects(
                engine.validateViewDefinition('bad\0view', 'SELECT 1', 'create'),
                /View name cannot contain NUL/
            );
            await assert.rejects(
                engine.previewViewDefinition('', 'SELECT 1', 10, 'create'),
                /View name is required/
            );
            await assert.rejects(
                engine.createView('bad\0view', 'SELECT 1'),
                /View name cannot contain NUL/
            );
        });

        await testContext.test('enforces create and edit intent against the installed schema', async () => {
            await assert.rejects(
                engine.validateViewDefinition(
                    'missing_native_intent_target',
                    'SELECT 2 AS value',
                    'edit'
                ),
                /view no longer exists/i
            );
            await assert.rejects(
                engine.previewViewDefinition(
                    'missing_native_intent_target',
                    'SELECT 2 AS value',
                    10,
                    'edit'
                ),
                /view no longer exists/i
            );

            await engine.createView('native_intent_target', 'SELECT 1 AS value');

            await assert.rejects(
                engine.validateViewDefinition(
                    'native_intent_target',
                    'SELECT 2 AS value',
                    'create'
                ),
                /view already exists/i
            );
            await assert.rejects(
                engine.previewViewDefinition(
                    'native_intent_target',
                    'SELECT 2 AS value',
                    10,
                    'create'
                ),
                /view already exists/i
            );

            await engine.validateViewDefinition(
                'native_intent_target',
                'SELECT 2 AS value',
                'edit'
            );
            const preview = await engine.previewViewDefinition(
                'native_intent_target',
                'SELECT 2 AS value',
                10,
                'edit'
            );
            assert.deepStrictEqual(preview.headers, ['value']);
            assert.deepStrictEqual(preview.rows, [[2]]);
            assert.deepStrictEqual(
                (await engine.executeQuery('SELECT value FROM native_intent_target'))[0].rows,
                [[1]]
            );
        });

        await testContext.test('previews 100 duplicate-alias rows positionally in one native query', async () => {
            const body = `WITH RECURSIVE sequence(value) AS (
    SELECT 1
    UNION ALL
    SELECT value + 1 FROM sequence WHERE value < 100
)
SELECT value AS x, value * 10 AS x FROM sequence`;

            await engine.validateViewDefinition('duplicate_alias_preview', body, 'create');
            const preview = await engine.previewViewDefinition(
                'duplicate_alias_preview',
                body,
                100,
                'create'
            );

            assert.deepStrictEqual(preview.headers, ['x', 'x:1']);
            assert.strictEqual(preview.rows.length, 100);
            assert.deepStrictEqual(preview.rows[0], [1, 10]);
            assert.deepStrictEqual(preview.rows[99], [100, 1000]);
        });

        await testContext.test('previews through an existing explicit column list', async () => {
            await engine.executeQuery(
                'CREATE VIEW preview_columns (public_id, public_name) AS ' +
                "SELECT 1 AS internal_id, 'before' AS internal_name"
            );

            const preview = await engine.previewViewDefinition(
                'preview_columns',
                "SELECT 2 AS replacement_id, 'after' AS replacement_name",
                10
            );

            assert.deepStrictEqual(preview.headers, ['public_id', 'public_name']);
            assert.deepStrictEqual(preview.rows, [[2, 'after']]);
        });

        await testContext.test('previews an edit in the target-name context', async () => {
            await engine.createView('native_self_shadowed_view', 'SELECT 7 AS value');

            await assert.rejects(
                engine.previewViewDefinition(
                    'native_self_shadowed_view',
                    'SELECT value FROM main.native_self_shadowed_view',
                    10
                ),
                /circular/i
            );
            assert.deepStrictEqual(
                (await engine.executeQuery('SELECT value FROM native_self_shadowed_view'))[0].rows,
                [[7]]
            );
        });

        await testContext.test('edits and drops main views without touching a TEMP shadow', async () => {
            await engine.createView(
                'native_shadowed_view',
                "SELECT 'main-before' AS value"
            );
            await engine.executeQuery(
                "CREATE TEMP VIEW native_shadowed_view AS SELECT 'temp-value' AS value"
            );

            await engine.editView(
                'native_shadowed_view',
                "SELECT 'main-after' AS value",
                true
            );
            assert.deepStrictEqual(
                (await engine.executeQuery('SELECT value FROM main.native_shadowed_view'))[0].rows,
                [['main-after']]
            );
            assert.deepStrictEqual(
                (await engine.executeQuery('SELECT value FROM temp.native_shadowed_view'))[0].rows,
                [['temp-value']]
            );

            await engine.dropView('native_shadowed_view');
            assert.deepStrictEqual(
                (await engine.executeQuery(
                    "SELECT count(*) FROM sqlite_schema WHERE type = 'view' AND name = 'native_shadowed_view'"
                ))[0].rows,
                [[0]]
            );
            assert.deepStrictEqual(
                (await engine.executeQuery('SELECT value FROM temp.native_shadowed_view'))[0].rows,
                [['temp-value']]
            );
        });

        await testContext.test('compiles created, edited, and restored main views through broken TEMP shadows', async () => {
            await engine.executeQuery(
                'CREATE TEMP VIEW native_create_compile_shadow AS ' +
                'SELECT value FROM missing_native_create_source'
            );
            await engine.createView(
                'native_create_compile_shadow',
                "SELECT 'main-created' AS value"
            );
            assert.deepStrictEqual(
                (await engine.executeQuery(
                    'SELECT value FROM main.native_create_compile_shadow'
                ))[0].rows,
                [['main-created']]
            );

            await engine.createView(
                'native_edit_compile_shadow',
                "SELECT 'main-before' AS value"
            );
            await engine.executeQuery(
                'CREATE TEMP VIEW native_edit_compile_shadow AS ' +
                'SELECT value FROM missing_native_edit_source'
            );
            await engine.editView(
                'native_edit_compile_shadow',
                "SELECT 'main-after' AS value",
                true
            );
            assert.deepStrictEqual(
                (await engine.executeQuery(
                    'SELECT value FROM main.native_edit_compile_shadow'
                ))[0].rows,
                [['main-after']]
            );

            await engine.createView(
                'native_restore_compile_shadow',
                "SELECT 'main-before' AS value"
            );
            const edit = await engine.editView(
                'native_restore_compile_shadow',
                "SELECT 'main-after' AS value",
                true
            );
            await engine.executeQuery(
                'CREATE TEMP VIEW native_restore_compile_shadow AS ' +
                'SELECT value FROM missing_native_restore_source'
            );
            await engine.undoModification({
                description: 'Edit native_restore_compile_shadow',
                modificationType: 'view_edit',
                targetTable: 'native_restore_compile_shadow',
                viewDefBefore: edit.before,
                viewDefAfter: edit.after
            });
            assert.deepStrictEqual(
                (await engine.executeQuery(
                    'SELECT value FROM main.native_restore_compile_shadow'
                ))[0].rows,
                [['main-before']]
            );
        });

        await testContext.test('validates and previews main through a same-named TEMP shadow', async () => {
            await engine.createView(
                'native_dry_run_shadow',
                "SELECT 'main-before' AS value"
            );
            await engine.executeQuery(
                "CREATE TEMP VIEW native_dry_run_shadow AS SELECT 'temp-value' AS value"
            );

            await engine.validateViewDefinition(
                'native_dry_run_shadow',
                "SELECT 'candidate' AS value",
                'edit'
            );
            const preview = await engine.previewViewDefinition(
                'native_dry_run_shadow',
                "SELECT 'candidate' AS value",
                10,
                'edit'
            );

            assert.deepStrictEqual(preview.headers, ['value']);
            assert.deepStrictEqual(preview.rows, [['candidate']]);
            assert.deepStrictEqual(
                (await engine.executeQuery('SELECT value FROM main.native_dry_run_shadow'))[0].rows,
                [['main-before']]
            );
            assert.deepStrictEqual(
                (await engine.executeQuery('SELECT value FROM temp.native_dry_run_shadow'))[0].rows,
                [['temp-value']]
            );
        });

        await testContext.test('round-trips the incident multiline view SQL exactly', async () => {
            await engine.createView('order_summary', INITIAL_VIEW_BODY);
            const initial = await engine.getViewDefinition('order_summary');
            assert.strictEqual(initial.selectSql, INITIAL_VIEW_BODY);

            const editedBody = initial.selectSql.replace(
                '    o.created_at',
                '    o.created_at,\n    MAX(oi.price) AS max_item_price'
            );
            assert.strictEqual(editedBody, USER_VIEW_BODY);
            await engine.editView('order_summary', `${editedBody}\n`, true);

            const after = await engine.getViewDefinition('order_summary');
            assert.strictEqual(after.selectSql, USER_VIEW_BODY);
            const stored = await engine.executeQuery(
                "SELECT sql FROM sqlite_schema WHERE type = 'view' AND name = 'order_summary'"
            );
            assert.strictEqual(
                stored[0].rows[0][0],
                `CREATE VIEW "order_summary" AS ${USER_VIEW_BODY}`
            );
        });

        await testContext.test('shows stored view text with LF and CRLF line endings exactly as stored', async () => {
            const body = 'SELECT amount FROM ledger -- note\r\nWHERE amount > 5';
            const shapes = "SELECT 'a\rb' AS \"c\rd\", amount /* e\rf */\rFROM ledger";
            await engine.executeQuery('CREATE TABLE ledger (amount INTEGER); INSERT INTO ledger VALUES (4), (9)');
            try {
                await engine.executeQuery(`CREATE VIEW totals_crlf (amount -- note\r\n) AS ${body}`);
                await engine.executeQuery(`CREATE VIEW shapes AS ${shapes}`);
                for (const [view, viewBody] of [
                    ['cr_notes', 'SELECT amount FROM ledger -- first\r-- second\r  -- third'],
                    ['cr_blank', 'SELECT amount FROM ledger -- note\r\r\nWHERE amount > 5']
                ]) {
                    await engine.executeQuery(`CREATE VIEW ${view} AS ${viewBody}`);
                    assert.strictEqual((await engine.getViewDefinition(view)).selectSql, viewBody);
                }
                const control = await engine.getViewDefinition('totals_crlf');
                assert.strictEqual(control.columnListSql, '(amount -- note\r\n)');
                assert.strictEqual(control.selectSql, body);
                assert.strictEqual((await engine.getViewDefinition('shapes')).selectSql, shapes);
                const edit = await engine.editView('totals_crlf', control.selectSql, true);
                assert.strictEqual(edit.after.selectSql, body);
                assert.deepStrictEqual(
                    (await engine.executeQuery('SELECT amount FROM totals_crlf'))[0].rows,
                    [[9]]
                );
            } finally {
                await engine.executeQuery(
                    'DROP VIEW IF EXISTS totals_crlf; DROP VIEW IF EXISTS shapes; ' +
                    'DROP VIEW IF EXISTS cr_notes; DROP VIEW IF EXISTS cr_blank; DROP TABLE ledger'
                );
            }
        });

        await testContext.test('atomically rejects a stale expected view definition', async () => {
            await engine.createView('native_shared_view', 'SELECT 1 AS value');
            const stale = await engine.getViewDefinition('native_shared_view');
            await engine.executeQuery('DROP VIEW native_shared_view');
            await engine.executeQuery(
                'CREATE VIEW native_shared_view AS SELECT 2 AS value'
            );

            await assert.rejects(
                engine.editView(
                    'native_shared_view',
                    'SELECT 3 AS value',
                    true,
                    stale.sql
                ),
                /changed outside this editor/i
            );
            const current = await engine.getViewDefinition('native_shared_view');
            assert.strictEqual(current.selectSql, 'SELECT 2 AS value');
            assert.deepStrictEqual(
                (await engine.executeQuery('SELECT value FROM native_shared_view'))[0].rows,
                [[2]]
            );
        });

        await testContext.test('atomically rejects a stale native trigger snapshot', async () => {
            await engine.createView('native_trigger_cas_view', 'SELECT 1 AS value');
            await engine.executeQuery(
                'CREATE TRIGGER native_trigger_cas_first ' +
                'INSTEAD OF INSERT ON native_trigger_cas_view BEGIN SELECT 1; END'
            );
            const stale = await engine.getViewDefinition('native_trigger_cas_view');
            await engine.executeQuery(
                'CREATE TRIGGER native_trigger_cas_second ' +
                'INSTEAD OF UPDATE ON native_trigger_cas_view BEGIN SELECT 2; END'
            );

            await assert.rejects(
                engine.editView(
                    'native_trigger_cas_view',
                    'SELECT 2 AS value',
                    false,
                    stale.sql,
                    stale.triggers
                ),
                /changed outside this editor/i
            );
            const current = await engine.getViewDefinition('native_trigger_cas_view');
            assert.strictEqual(current.selectSql, 'SELECT 1 AS value');
            assert.deepStrictEqual(
                current.triggers.map(trigger => trigger.identifier),
                ['native_trigger_cas_first', 'native_trigger_cas_second']
            );
        });

        await testContext.test('rejects stale native view-history undo and redo replay', async () => {
            await engine.createView('native_history_cas', 'SELECT 1 AS value');
            const edit = await engine.editView(
                'native_history_cas',
                'SELECT 2 AS value',
                true
            );
            const modification = {
                description: 'Edit native_history_cas',
                modificationType: 'view_edit' as const,
                targetTable: 'native_history_cas',
                viewDefBefore: edit.before,
                viewDefAfter: edit.after
            };

            await engine.executeQuery(
                'CREATE TRIGGER native_history_undo_external ' +
                'INSTEAD OF INSERT ON native_history_cas BEGIN SELECT 1; END'
            );
            await assert.rejects(
                engine.undoModification(modification),
                /changed outside this editor/i
            );
            let current = await engine.getViewDefinition('native_history_cas');
            assert.strictEqual(current.selectSql, 'SELECT 2 AS value');
            assert.deepStrictEqual(
                current.triggers.map(trigger => trigger.identifier),
                ['native_history_undo_external']
            );

            await engine.executeQuery('DROP TRIGGER native_history_undo_external');
            await engine.undoModification(modification);
            await engine.executeQuery(
                'CREATE TRIGGER native_history_redo_external ' +
                'INSTEAD OF UPDATE ON native_history_cas BEGIN SELECT 2; END'
            );
            await assert.rejects(
                engine.redoModification(modification),
                /changed outside this editor/i
            );
            current = await engine.getViewDefinition('native_history_cas');
            assert.strictEqual(current.selectSql, 'SELECT 1 AS value');
            assert.deepStrictEqual(
                current.triggers.map(trigger => trigger.identifier),
                ['native_history_redo_external']
            );
        });

        await testContext.test('rejects a native drop whose confirmed triggers became stale', async () => {
            await engine.createView('native_drop_cas', 'SELECT 1 AS value');
            await engine.executeQuery(
                'CREATE TRIGGER native_drop_first ' +
                'INSTEAD OF INSERT ON native_drop_cas BEGIN SELECT 1; END'
            );
            const confirmed = await engine.getViewDefinition('native_drop_cas');
            await engine.executeQuery(
                'CREATE TRIGGER native_drop_second ' +
                'INSTEAD OF UPDATE ON native_drop_cas BEGIN SELECT 2; END'
            );

            await assert.rejects(
                engine.dropView(
                    'native_drop_cas',
                    confirmed.sql,
                    confirmed.triggers
                ),
                /changed outside this editor/i
            );
            const current = await engine.getViewDefinition('native_drop_cas');
            assert.deepStrictEqual(
                current.triggers.map(trigger => trigger.identifier),
                ['native_drop_first', 'native_drop_second']
            );
        });

        await testContext.test('preserves TEMP view triggers through native edit and history replay', async () => {
            await engine.executeQuery('CREATE TABLE native_temp_trigger_rows (value INTEGER)');
            await engine.executeQuery('CREATE TABLE native_temp_trigger_log (value INTEGER)');
            await engine.executeQuery(
                'CREATE VIEW native_temp_trigger_view AS SELECT value FROM native_temp_trigger_rows'
            );
            await engine.executeQuery(
                'CREATE TEMP TRIGGER native_temp_trigger_insert ' +
                'INSTEAD OF INSERT ON NATIVE_TEMP_TRIGGER_VIEW ' +
                'BEGIN INSERT INTO native_temp_trigger_log VALUES (NEW.value); END'
            );

            const before = await engine.getViewDefinition('native_temp_trigger_view');
            assert.strictEqual(before.triggers.length, 1);
            assert.strictEqual(before.triggers[0].temporary, true);

            const edit = await engine.editView(
                'native_temp_trigger_view',
                'SELECT value * 2 AS value FROM native_temp_trigger_rows',
                true
            );
            const modification = {
                description: 'Edit native_temp_trigger_view',
                modificationType: 'view_edit' as const,
                targetTable: 'native_temp_trigger_view',
                viewDefBefore: edit.before,
                viewDefAfter: edit.after
            };

            const assertTemporaryTriggerWorks = async (value: number) => {
                const tempTrigger = await engine.executeQuery(
                    "SELECT count(*) FROM sqlite_temp_schema " +
                    "WHERE type = 'trigger' AND name = 'native_temp_trigger_insert'"
                );
                const mainTrigger = await engine.executeQuery(
                    "SELECT count(*) FROM sqlite_schema " +
                    "WHERE type = 'trigger' AND name = 'native_temp_trigger_insert'"
                );
                assert.strictEqual(tempTrigger[0].rows[0][0], 1);
                assert.strictEqual(mainTrigger[0].rows[0][0], 0);
                await engine.executeQuery(`INSERT INTO native_temp_trigger_view VALUES (${value})`);
                const logged = await engine.executeQuery(
                    'SELECT value FROM native_temp_trigger_log ORDER BY rowid DESC LIMIT 1'
                );
                assert.strictEqual(logged[0].rows[0][0], value);
            };

            assert.strictEqual(edit.after.triggers[0].temporary, true);
            await assertTemporaryTriggerWorks(21);
            await engine.undoModification(modification);
            await assertTemporaryTriggerWorks(22);
            await engine.redoModification(modification);
            await assertTemporaryTriggerWorks(23);
        });

        await testContext.test('rejects a shadowed unqualified native TEMP trigger before editing main', async () => {
            await engine.executeQuery('CREATE TABLE native_shadow_trigger_main_rows (value INTEGER)');
            await engine.executeQuery('INSERT INTO native_shadow_trigger_main_rows VALUES (3)');
            await engine.executeQuery(
                'CREATE VIEW native_shadow_trigger_view AS ' +
                'SELECT value FROM native_shadow_trigger_main_rows'
            );
            await engine.executeQuery('CREATE TEMP TABLE native_shadow_trigger_temp_rows (value INTEGER)');
            await engine.executeQuery('INSERT INTO native_shadow_trigger_temp_rows VALUES (7)');
            await engine.executeQuery(
                'CREATE TEMP VIEW native_shadow_trigger_view AS ' +
                'SELECT value FROM native_shadow_trigger_temp_rows'
            );
            await engine.executeQuery('CREATE TEMP TABLE native_shadow_trigger_log (value INTEGER)');
            await engine.executeQuery(
                'CREATE TEMP TRIGGER native_shadow_trigger_insert ' +
                'INSTEAD OF INSERT ON native_shadow_trigger_view ' +
                'BEGIN INSERT INTO native_shadow_trigger_log VALUES (NEW.value); END'
            );

            const browsed = await engine.getViewDefinition('native_shadow_trigger_view');
            assert.deepStrictEqual(browsed.triggers, []);
            assert.deepStrictEqual(
                browsed.ambiguousTemporaryTriggerNames,
                ['native_shadow_trigger_insert']
            );
            await assert.rejects(
                engine.editView(
                    'native_shadow_trigger_view',
                    'SELECT value * 2 AS value FROM native_shadow_trigger_main_rows',
                    true
                ),
                /native_shadow_trigger_insert.*TEMP trigger.*schema-qualified target/is
            );
            const mainRows = await engine.executeQuery(
                'SELECT value FROM main.native_shadow_trigger_view'
            );
            const tempRows = await engine.executeQuery(
                'SELECT value FROM temp.native_shadow_trigger_view'
            );
            assert.strictEqual(mainRows[0].rows[0][0], 3);
            assert.strictEqual(tempRows[0].rows[0][0], 7);
            await engine.executeQuery('INSERT INTO native_shadow_trigger_view VALUES (11)');
            const logged = await engine.executeQuery(
                'SELECT value FROM native_shadow_trigger_log'
            );
            assert.strictEqual(logged[0].rows[0][0], 11);
        });

        await testContext.test('proves and preserves a native main-bound unqualified TEMP trigger', async () => {
            await engine.executeQuery('CREATE TABLE native_ambiguous_main_rows (value INTEGER)');
            await engine.executeQuery('INSERT INTO native_ambiguous_main_rows VALUES (3)');
            await engine.executeQuery('CREATE TABLE native_ambiguous_main_log (value INTEGER)');
            await engine.executeQuery(
                'CREATE VIEW native_ambiguous_trigger_view AS ' +
                'SELECT value FROM native_ambiguous_main_rows'
            );
            await engine.executeQuery(
                'CREATE TEMP TRIGGER native_ambiguous_main_insert ' +
                'INSTEAD OF INSERT ON native_ambiguous_trigger_view ' +
                'BEGIN INSERT INTO native_ambiguous_main_log VALUES (NEW.value); END'
            );
            await engine.executeQuery('CREATE TEMP TABLE native_ambiguous_temp_rows (value INTEGER)');
            await engine.executeQuery('INSERT INTO native_ambiguous_temp_rows VALUES (7)');
            await engine.executeQuery(
                'CREATE TEMP VIEW native_ambiguous_trigger_view AS ' +
                'SELECT value FROM native_ambiguous_temp_rows'
            );

            const browsed = await engine.getViewDefinition('native_ambiguous_trigger_view');
            assert.strictEqual(
                browsed.selectSql,
                'SELECT value FROM native_ambiguous_main_rows'
            );
            assert.deepStrictEqual(
                browsed.triggers.map(trigger => trigger.identifier),
                ['native_ambiguous_main_insert']
            );
            assert.strictEqual(browsed.ambiguousTemporaryTriggerNames, undefined);

            const edit = await engine.editView(
                'native_ambiguous_trigger_view',
                'SELECT value * 2 AS value FROM native_ambiguous_main_rows',
                true
            );
            assert.deepStrictEqual(
                edit.after.triggers.map(trigger => trigger.identifier),
                ['native_ambiguous_main_insert']
            );

            const mainRows = await engine.executeQuery(
                'SELECT value FROM main.native_ambiguous_trigger_view'
            );
            const tempRows = await engine.executeQuery(
                'SELECT value FROM temp.native_ambiguous_trigger_view'
            );
            assert.strictEqual(mainRows[0].rows[0][0], 6);
            assert.strictEqual(tempRows[0].rows[0][0], 7);
            await engine.executeQuery(
                'INSERT INTO main.native_ambiguous_trigger_view VALUES (19)'
            );
            const logged = await engine.executeQuery(
                'SELECT value FROM native_ambiguous_main_log'
            );
            assert.strictEqual(logged[0].rows[0][0], 19);
        });

        await testContext.test('keeps native non-ASCII-distinct trigger names separate', async () => {
            await engine.executeQuery(
                'CREATE TABLE native_unicode_trigger_rows (value INTEGER); ' +
                'CREATE TABLE native_unicode_trigger_log (source TEXT, value INTEGER); ' +
                'CREATE VIEW native_unicode_trigger_view AS ' +
                'SELECT value FROM native_unicode_trigger_rows; ' +
                'CREATE TRIGGER "Ä" INSTEAD OF INSERT ON native_unicode_trigger_view ' +
                "BEGIN INSERT INTO native_unicode_trigger_log VALUES ('main', NEW.value); END; " +
                'CREATE TEMP TRIGGER "ä" INSTEAD OF INSERT ON native_unicode_trigger_view ' +
                "BEGIN INSERT INTO native_unicode_trigger_log VALUES ('temp', NEW.value); END"
            );

            const browsed = await engine.getViewDefinition('native_unicode_trigger_view');
            assert.deepStrictEqual(
                browsed.triggers.map(trigger => [
                    trigger.identifier,
                    trigger.temporary === true
                ]),
                [['Ä', false], ['ä', true]]
            );
            assert.strictEqual(browsed.ambiguousTemporaryTriggerNames, undefined);

            const edit = await engine.editView(
                'native_unicode_trigger_view',
                'SELECT value * 2 AS value FROM native_unicode_trigger_rows',
                true
            );
            assert.deepStrictEqual(
                edit.after.triggers.map(trigger => [
                    trigger.identifier,
                    trigger.temporary === true
                ]),
                [['Ä', false], ['ä', true]]
            );
            await engine.executeQuery(
                'INSERT INTO main.native_unicode_trigger_view VALUES (13)'
            );
            assert.deepStrictEqual(
                (await engine.executeQuery(
                    'SELECT source, value FROM native_unicode_trigger_log ORDER BY source'
                ))[0].rows,
                [['main', 13], ['temp', 13]]
            );
        });

        await testContext.test('cannot bind a native TEMP trigger to an attached schema', async () => {
            // Native connections refuse every ATTACH, including ':memory:'
            // (which opens no file), so a TEMP trigger historically bound to an
            // attached schema cannot exist here. The rebind refusal for that
            // state stays covered on WASM in view_operations.test.ts and
            // web_demo_worker.test.ts, whose in-memory VFS has no path to escape.
            await assert.rejects(
                engine.executeQuery("ATTACH DATABASE ':memory:' AS native_aux_history"),
                /ERR_NATIVE_SQL_ATTACH_BLOCKED/
            );
            const schemas = await engine.executeQuery('PRAGMA database_list');
            assert.deepStrictEqual(
                schemas[0].rows.map(row => row[1]).filter(name => name !== 'main' && name !== 'temp'),
                []
            );
        });

        await testContext.test('preserves a bracket-qualified main TEMP trigger through a temp shadow', async () => {
            await engine.executeQuery('CREATE TABLE native_qualified_main_rows (value INTEGER)');
            await engine.executeQuery('INSERT INTO native_qualified_main_rows VALUES (3)');
            await engine.executeQuery(
                'CREATE VIEW native_qualified_trigger_view AS ' +
                'SELECT value FROM native_qualified_main_rows'
            );
            await engine.executeQuery('CREATE TEMP TABLE native_qualified_temp_rows (value INTEGER)');
            await engine.executeQuery('INSERT INTO native_qualified_temp_rows VALUES (7)');
            await engine.executeQuery(
                'CREATE TEMP VIEW native_qualified_trigger_view AS ' +
                'SELECT value FROM native_qualified_temp_rows'
            );
            await engine.executeQuery(
                'CREATE TEMP TABLE native_qualified_trigger_log (target TEXT, value INTEGER)'
            );
            await engine.executeQuery(
                'CREATE TEMP TRIGGER native_qualified_main_insert ' +
                'INSTEAD OF INSERT ON [main].[native_qualified_trigger_view] ' +
                "BEGIN INSERT INTO native_qualified_trigger_log VALUES ('main', NEW.value); END"
            );
            await engine.executeQuery(
                'CREATE TEMP TRIGGER native_qualified_temp_insert ' +
                'INSTEAD OF INSERT ON temp.native_qualified_trigger_view ' +
                "BEGIN INSERT INTO native_qualified_trigger_log VALUES ('temp', NEW.value); END"
            );

            const edit = await engine.editView(
                'native_qualified_trigger_view',
                'SELECT value * 2 AS value FROM native_qualified_main_rows',
                true
            );

            assert.deepStrictEqual(
                edit.before.triggers.map(trigger => trigger.identifier),
                ['native_qualified_main_insert']
            );
            assert.deepStrictEqual(
                edit.after.triggers.map(trigger => trigger.identifier),
                ['native_qualified_main_insert']
            );
            const tempRows = await engine.executeQuery(
                'SELECT value FROM temp.native_qualified_trigger_view'
            );
            assert.strictEqual(tempRows[0].rows[0][0], 7);
            await engine.executeQuery('INSERT INTO main.native_qualified_trigger_view VALUES (13)');
            await engine.executeQuery('INSERT INTO temp.native_qualified_trigger_view VALUES (17)');
            const logRows = await engine.executeQuery(
                'SELECT target, value FROM native_qualified_trigger_log ORDER BY rowid'
            );
            assert.deepStrictEqual(logRows[0].rows, [['main', 13], ['temp', 17]]);
        });

        await testContext.test('rejects native view changes that break reverse view and trigger dependencies', async () => {
            await engine.executeQuery(
                'CREATE TABLE native_dependency_rows (id INTEGER, label TEXT); ' +
                "INSERT INTO native_dependency_rows VALUES (41, 'kept'); " +
                'CREATE VIEW native_dependency_source AS ' +
                'SELECT id, label FROM native_dependency_rows; ' +
                'CREATE VIEW native_dependency_consumer AS ' +
                'SELECT id FROM native_dependency_source'
            );

            for (const operation of [
                () => engine.validateViewDefinition(
                    'native_dependency_source',
                    'SELECT label FROM native_dependency_rows'
                ),
                () => engine.previewViewDefinition(
                    'native_dependency_source',
                    'SELECT label FROM native_dependency_rows',
                    10
                ),
                () => engine.editView(
                    'native_dependency_source',
                    'SELECT label FROM native_dependency_rows'
                ),
                () => engine.dropView('native_dependency_source')
            ]) {
                await assert.rejects(
                    operation(),
                    /would break existing view.*native_dependency_consumer/is
                );
            }
            assert.strictEqual(
                (await engine.executeQuery('SELECT id FROM native_dependency_consumer'))[0].rows[0][0],
                41
            );

            await engine.executeQuery(
                'CREATE VIEW native_reverse_trigger_source AS ' +
                'SELECT id, label FROM native_dependency_rows; ' +
                'CREATE TABLE native_reverse_trigger_events (event_id INTEGER); ' +
                'CREATE TABLE native_reverse_trigger_log (seen_id INTEGER); ' +
                'CREATE TRIGGER native_reverse_trigger_probe ' +
                'AFTER INSERT ON native_reverse_trigger_events BEGIN ' +
                'INSERT INTO native_reverse_trigger_log ' +
                'SELECT id FROM native_reverse_trigger_source; END'
            );

            await assert.rejects(
                engine.editView(
                    'native_reverse_trigger_source',
                    'SELECT label FROM native_dependency_rows'
                ),
                /would break existing trigger.*native_reverse_trigger_probe/is
            );
            await assert.rejects(
                engine.validateViewDefinition(
                    'native_reverse_trigger_source',
                    'SELECT label FROM native_dependency_rows'
                ),
                /would break existing trigger.*native_reverse_trigger_probe/is
            );
            await assert.rejects(
                engine.previewViewDefinition(
                    'native_reverse_trigger_source',
                    'SELECT label FROM native_dependency_rows',
                    10
                ),
                /would break existing trigger.*native_reverse_trigger_probe/is
            );
            await assert.rejects(
                engine.dropView('native_reverse_trigger_source'),
                /would break existing trigger.*native_reverse_trigger_probe/is
            );
            await engine.executeQuery('INSERT INTO native_reverse_trigger_events VALUES (1)');
            assert.strictEqual(
                (await engine.executeQuery(
                    'SELECT seen_id FROM native_reverse_trigger_log'
                ))[0].rows[0][0],
                41
            );
        });

        await testContext.test('rejects native column additions that activate broken UPDATE OF triggers', async () => {
            await engine.executeQuery(
                'CREATE TABLE native_dormant_rows (id INTEGER, label TEXT); ' +
                'CREATE VIEW native_dormant_source AS ' +
                'SELECT id, label FROM native_dormant_rows; ' +
                'CREATE TABLE native_dormant_events (event_id INTEGER); ' +
                'CREATE TABLE native_dormant_log (value TEXT); ' +
                'CREATE TRIGGER native_dormant_update AFTER UPDATE OF activated ' +
                'ON native_dormant_events BEGIN ' +
                'INSERT INTO native_dormant_log SELECT label FROM native_dormant_source; END'
            );

            await engine.editView(
                'native_dormant_source',
                'SELECT id FROM native_dormant_rows'
            );
            await assert.rejects(
                engine.addColumn('native_dormant_events', 'activated', 'INTEGER'),
                /would break existing trigger.*native_dormant_update/is
            );
            assert.deepStrictEqual(
                (await engine.getTableInfo('native_dormant_events'))
                    .map(column => column.identifier),
                ['event_id']
            );
        });

        await testContext.test('rejects native undo and redo that break newer dependent views', async () => {
            const undoBefore = await engine.createView(
                'native_history_dependency_undo',
                'SELECT id FROM native_dependency_rows'
            );
            const undoEdit = await engine.editView(
                'native_history_dependency_undo',
                'SELECT id, label FROM native_dependency_rows'
            );
            const undoModification = {
                description: 'Edit native_history_dependency_undo',
                modificationType: 'view_edit' as const,
                targetTable: 'native_history_dependency_undo',
                viewDefBefore: undoBefore,
                viewDefAfter: undoEdit.after
            };
            await engine.executeQuery(
                'CREATE VIEW native_history_dependency_undo_consumer AS ' +
                'SELECT label FROM native_history_dependency_undo'
            );
            await assert.rejects(
                engine.undoModification(undoModification),
                /would break existing view.*native_history_dependency_undo_consumer/is
            );

            const redoBefore = await engine.createView(
                'native_history_dependency_redo',
                'SELECT id, label FROM native_dependency_rows'
            );
            const redoEdit = await engine.editView(
                'native_history_dependency_redo',
                'SELECT id FROM native_dependency_rows'
            );
            const redoModification = {
                description: 'Edit native_history_dependency_redo',
                modificationType: 'view_edit' as const,
                targetTable: 'native_history_dependency_redo',
                viewDefBefore: redoBefore,
                viewDefAfter: redoEdit.after
            };
            await engine.undoModification(redoModification);
            await engine.executeQuery(
                'CREATE VIEW native_history_dependency_redo_consumer AS ' +
                'SELECT label FROM native_history_dependency_redo'
            );
            await assert.rejects(
                engine.redoModification(redoModification),
                /would break existing view.*native_history_dependency_redo_consumer/is
            );
            assert.strictEqual(
                (await engine.executeQuery(
                    'SELECT label FROM native_history_dependency_redo_consumer'
                ))[0].rows[0][0],
                'kept'
            );
        });
    } finally {
        rawWorker?.stop();
        bundle?.workerMethods[Symbol.dispose]();
        if (previousHome === undefined) delete process.env.HOME;
        else process.env.HOME = previousHome;
        if (previousTmpDir === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = previousTmpDir;
        fs.rmSync(testDir, { recursive: true, force: true });
    }
});
