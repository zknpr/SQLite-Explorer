import './vscode_mock_setup'; // Must be first

import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, it, mock } from 'node:test';
import * as vscode from 'vscode';

import { createDatabaseEngine, WasmDatabaseEngine } from '../../src/core/sqlite-db';
import { createNativeDatabaseConnection, isNativeAvailable, NativeWorkerProcess } from '../../src/nativeWorker';
import { HostBridge } from '../../src/hostBridge';
import { ModificationTracker } from '../../src/core/undo-history';
import { columnDropKeepsStoredText, storedTextBytes, storedTextFromUtf8 } from '../../src/core/column-drop';
import type { DatabaseOperations, LabeledModification, ModificationEntry } from '../../src/core/types';

// Tables whose schema text holds bytes that are not UTF-8: Latin-1 names and
// literals, and the three bytes of a lone surrogate. Dropping a column and
// undoing it must leave every byte of the schema and every cell as it was.
const L = (text: string) => Buffer.from(text, 'latin1');
const SURROGATE = Buffer.from([0xed, 0xa0, 0x80]);

interface Shape {
    label: string;
    /** Each object's definition as the file stores it, and the name it has. */
    objects: Array<{ name: Buffer; sql: Buffer }>;
    rows: string[];
}

const SHAPES: Shape[] = [
    {
        label: 'a Latin-1 column name, default and comment',
        objects: [{ name: L('t'), sql: L("CREATE TABLE t (id INTEGER PRIMARY KEY, nom TEXT DEFAULT 'caf\xE9', cat\xE9gorie TEXT /* r\xE9sum\xE9 */, c TEXT, d)") }],
        rows: ["INSERT INTO t VALUES (1, 'a', 'b', 'x', 1.5)", "INSERT INTO t VALUES (2, 'c', NULL, CAST(X'FF' AS TEXT), X'00')"]
    },
    {
        label: 'Latin-1 in an index name and an expression index, a partial index and their statistics',
        objects: [
            { name: L('t'), sql: L('CREATE TABLE t (id INTEGER PRIMARY KEY, a TEXT, c)') },
            { name: L('ix\xE9'), sql: L("CREATE INDEX \"ix\xE9\" ON t (('z\xE9' || a))") },
            { name: L('j'), sql: L("CREATE INDEX j ON t (a) WHERE a <> 'n\xE9'") }
        ],
        rows: ["INSERT INTO t VALUES (1, 'a', 'x')", "INSERT INTO t VALUES (2, 'b', 'y')", 'ANALYZE']
    },
    {
        label: 'a trigger and a view that name a Latin-1 column',
        objects: [
            { name: L('t'), sql: L('CREATE TABLE t (id INTEGER PRIMARY KEY, "n\xE9" TEXT, c)') },
            { name: L('log'), sql: L('CREATE TABLE log (m)') },
            { name: L('v'), sql: L('CREATE VIEW v AS SELECT "n\xE9" FROM t') },
            { name: L('tr\xE9'), sql: L('CREATE TRIGGER "tr\xE9" AFTER UPDATE OF "n\xE9" ON t BEGIN INSERT INTO log VALUES (new."n\xE9"); END') }
        ],
        rows: ["INSERT INTO t VALUES (1, 'a', 'x')", "INSERT INTO t VALUES (2, 'b', 'y')"]
    },
    {
        label: 'STORED and VIRTUAL columns computed from a Latin-1 literal, beside a trigger',
        objects: [
            { name: L('t'), sql: L("CREATE TABLE t (id INTEGER PRIMARY KEY, a TEXT, c, g TEXT GENERATED ALWAYS AS ('pr\xE9' || a) STORED, v TEXT AS ('v\xE9' || a))") },
            { name: L('log'), sql: L('CREATE TABLE log (m)') },
            { name: L('tr'), sql: L('CREATE TRIGGER tr AFTER UPDATE ON t BEGIN INSERT INTO log VALUES (1); END') },
            { name: L('ig'), sql: L('CREATE INDEX ig ON t (g)') }
        ],
        rows: ["INSERT INTO t VALUES (1, 'a', 'x')", "INSERT INTO t VALUES (2, 'b', 'y')"]
    },
    {
        label: 'a WITHOUT ROWID table with a STORED column computed from a Latin-1 literal',
        objects: [{ name: L('t'), sql: L("CREATE TABLE t (k TEXT PRIMARY KEY, c, g TEXT AS ('s\xE9' || k) STORED) WITHOUT ROWID") }],
        rows: ["INSERT INTO t VALUES ('a', 'x')", "INSERT INTO t VALUES ('b', 'y')"]
    },
    {
        label: 'a column name holding the bytes of a lone surrogate',
        objects: [{ name: L('t'), sql: Buffer.concat([L('CREATE TABLE t (id INTEGER PRIMARY KEY, "a'), SURROGATE, L('" TEXT, c)')]) }],
        rows: ["INSERT INTO t VALUES (1, 'a', 'x')", "INSERT INTO t VALUES (2, 'b', 'y')"]
    }
];

/** Each object made with its own text in place, then the rows. */
async function build(ops: DatabaseOperations, shape: Shape): Promise<void> {
    const plain = (bytes: Buffer) => Buffer.from(bytes.map(byte => byte >= 0x80 ? 0x71 : byte)).toString('latin1');
    for (const object of shape.objects) await ops.executeQuery(plain(object.sql));
    await ops.executeQuery('PRAGMA writable_schema = ON');
    for (const object of shape.objects) {
        await ops.executeQuery(
            'UPDATE main.sqlite_schema SET name = CAST(? AS TEXT), sql = CAST(? AS TEXT) WHERE name = ?',
            [new Uint8Array(object.name), new Uint8Array(object.sql), plain(object.name)]
        );
    }
    await ops.executeQuery('PRAGMA writable_schema = RESET');
    for (const sql of shape.rows) await ops.executeQuery(sql);
}

/** The schema's bytes (root pages aside), every cell of t by its place, and the file's checks. */
async function snapshot(ops: DatabaseOperations): Promise<unknown> {
    const query = async (sql: string) => (await ops.executeQuery(sql))[0]?.rows ?? [];
    const width = Number((await query("SELECT count(*) FROM pragma_table_xinfo('t', 'main') WHERE hidden <> 1"))[0][0]);
    const places = Array.from({ length: width }, (_, index) => `c${index}`);
    const cells = await query(
        `WITH s(${places.join(', ')}) AS (SELECT * FROM main.t) SELECT ${places.map(place => `typeof(${place}) || ':' || hex(${place})`).join(', ')} FROM s`
    );
    const statistics = (await query("SELECT 1 FROM main.sqlite_schema WHERE name = 'sqlite_stat1'")).length
        ? await query('SELECT hex(tbl), hex(idx), stat FROM main.sqlite_stat1 ORDER BY 1, 2')
        : [];
    return {
        schema: await query('SELECT type, hex(name), hex(tbl_name), hex(sql) FROM main.sqlite_schema ORDER BY type, hex(name)'),
        cells: cells.map(row => row.join('|')).sort(),
        statistics,
        integrity: await query('PRAGMA integrity_check'),
        log: (await query("SELECT 1 FROM main.sqlite_schema WHERE name = 'log'")).length ? await query('SELECT count(*) FROM log') : []
    };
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

async function dropAndUndo(ops: DatabaseOperations, shape: Shape): Promise<ModificationEntry> {
    await build(ops, shape);
    const before = await snapshot(ops);
    const { bridge, recorded } = bridgeFor(ops);
    await bridge.deleteColumns('t', ['c']);
    assert.equal(recorded.length, 1, shape.label);
    const dropped = await snapshot(ops);
    assert.notDeepEqual(dropped, before, shape.label);
    await ops.undoModification(recorded[0]);
    assert.deepEqual(await snapshot(ops), before, shape.label);
    await ops.redoModification(recorded[0]);
    assert.deepEqual(await snapshot(ops), dropped, shape.label);
    await ops.undoModification(recorded[0]);
    assert.deepEqual(await snapshot(ops), before, shape.label);
    return recorded[0];
}

async function withWasm(work: (ops: DatabaseOperations) => Promise<void>) {
    const engine = (await createDatabaseEngine({ content: null, maxSize: 0, readOnlyMode: false })).operations as WasmDatabaseEngine;
    try {
        await work(engine);
    } finally {
        engine.shutdown();
    }
}

async function withNative(work: (ops: DatabaseOperations) => Promise<void>) {
    fs.mkdirSync('.tmp', { recursive: true });
    const directory = fs.mkdtempSync(path.resolve('.tmp/column-drop-stored-text-'));
    const file = path.join(directory, 'fixture.db');
    fs.closeSync(fs.openSync(file, 'w'));
    const native = await createNativeDatabaseConnection(vscode.Uri.file(process.cwd()));
    try {
        const { databaseOps } = await native.establishConnection(vscode.Uri.file(file), 'column-drop-stored-text', false);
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

const ENGINES = [
    ['WebAssembly', async (_context: unknown, work: (ops: DatabaseOperations) => Promise<void>) => withWasm(work)],
    ['the native engine', async (context: { skip: (message: string) => void }, work: (ops: DatabaseOperations) => Promise<void>) => {
        if (await nativeOrSkip(context)) await withNative(work);
    }]
] as const;

describe('column drop on a table whose schema text is not UTF-8', () => {
    for (const [engine, run] of ENGINES) {
        for (const shape of SHAPES) {
            it(`drops and undoes exactly on ${engine}: ${shape.label}`, async (context) => {
                await run(context, async ops => { await dropAndUndo(ops, shape); });
            });
        }

        it(`undoes beside names that use the characters the undo would write first, on ${engine}`, async (context) => {
            // The undo writes such a byte as a private-use character no name
            // in the schema uses; here another table's index takes the first.
            const shape: Shape = {
                label: 'an index name that uses the first private-use characters',
                objects: [
                    { name: L('t'), sql: L('CREATE TABLE t (id INTEGER PRIMARY KEY, a, c)') },
                    { name: L('i\xE9'), sql: L('CREATE INDEX "i\xE9" ON t (a)') },
                    { name: L('u'), sql: L('CREATE TABLE u (b)') },
                    { name: Buffer.from('i\uE069'), sql: Buffer.from('CREATE INDEX "i\uE069" ON u (b)') }
                ],
                rows: ["INSERT INTO t VALUES (1, 'a', 'x')", "INSERT INTO u VALUES (2)"]
            };
            await run(context, async ops => { await dropAndUndo(ops, shape); });
        });

        it(`leaves the file as it was when the schema uses every character the undo could write, on ${engine}`, async (context) => {
            const every = Array.from({ length: 50 }, (_, block) => String.fromCharCode(0xe000 + block * 128)).join('');
            const shape: Shape = {
                label: 'a comment holding a character of every private-use block',
                objects: [
                    { name: L('t'), sql: L('CREATE TABLE t (id INTEGER PRIMARY KEY, "a\xE9", c)') },
                    { name: L('u'), sql: Buffer.from(`CREATE TABLE u (b) /* ${every} */`) }
                ],
                rows: ["INSERT INTO t VALUES (1, 'a', 'x')"]
            };
            await run(context, async ops => {
                await build(ops, shape);
                const { bridge, recorded } = bridgeFor(ops);
                await bridge.deleteColumns('t', ['c']);
                const dropped = await snapshot(ops);
                await assert.rejects(() => ops.undoModification(recorded[0]), /uses every character the undo could write/);
                assert.deepEqual(await snapshot(ops), dropped);
                await ops.executeQuery('INSERT INTO main.t (id) VALUES (3)');
                assert.deepEqual((await ops.executeQuery('PRAGMA integrity_check'))[0].rows, [['ok']]);
            });
        });

        it(`reads the schema as the file has it after an undo stopped part way, on ${engine}`, async (context) => {
            // The first statement after the table's text was rewritten fails
            // once SQLite has read the schema for it.
            const failing = (sql: unknown) => typeof sql === 'string' && sql.includes(' ADD COLUMN ');
            const wasmQuery = WasmDatabaseEngine.prototype.executeQuery;
            const nativeCall = NativeWorkerProcess.prototype.call;
            let failed = 0;
            WasmDatabaseEngine.prototype.executeQuery = function (this: WasmDatabaseEngine, ...args: Parameters<typeof wasmQuery>) {
                if (failing(args[0]) && failed++ === 0) {
                    return wasmQuery.call(this, 'SELECT 1 FROM main.t LIMIT 0').then(() => Promise.reject(new Error('stopped')));
                }
                return wasmQuery.apply(this, args);
            } as typeof wasmQuery;
            NativeWorkerProcess.prototype.call = function (this: NativeWorkerProcess, ...args: Parameters<typeof nativeCall>) {
                if (args[0] === 'run' && failing(args[1]?.[0]) && failed++ === 0) {
                    return nativeCall.call(this, 'run', ['SELECT 1 FROM main.t LIMIT 0']).then(() => Promise.reject(new Error('stopped')));
                }
                return nativeCall.apply(this, args);
            } as typeof nativeCall;
            try {
                await run(context, async ops => {
                    await build(ops, SHAPES[1]);
                    const before = await snapshot(ops);
                    const indexNames = async () => (await ops.executeQuery("SELECT hex(name) FROM pragma_index_list('t') ORDER BY 1"))[0].rows;
                    const namesBefore = await indexNames();
                    const { bridge, recorded } = bridgeFor(ops);
                    await bridge.deleteColumns('t', ['c']);
                    const dropped = await snapshot(ops);
                    await assert.rejects(() => ops.undoModification(recorded[0]), /stopped/);
                    assert.equal(failed, 1);
                    assert.deepEqual(await snapshot(ops), dropped);
                    assert.deepEqual(await indexNames(), namesBefore);
                    await ops.undoModification(recorded[0]);
                    assert.deepEqual(await snapshot(ops), before);
                });
            } finally {
                WasmDatabaseEngine.prototype.executeQuery = wasmQuery;
                NativeWorkerProcess.prototype.call = nativeCall;
            }
        });

        it(`refuses a drop whose undo a NOT NULL column holding NULL would refuse, on ${engine}`, async (context) => {
            const shape: Shape = {
                label: 'a NOT NULL column named in Latin-1',
                objects: [{ name: L('t'), sql: L('CREATE TABLE t (id INTEGER PRIMARY KEY, "r\xE9" TEXT, c)') }],
                rows: ["INSERT INTO t VALUES (1, NULL, 'x')"]
            };
            await run(context, async ops => {
                await build(ops, shape);
                await ops.executeQuery('PRAGMA writable_schema = ON');
                await ops.executeQuery(
                    "UPDATE main.sqlite_schema SET sql = CAST(? AS TEXT) WHERE name = 't'",
                    [new Uint8Array(L('CREATE TABLE t (id INTEGER PRIMARY KEY, "r\xE9" TEXT NOT NULL, c)'))]
                );
                await ops.executeQuery('PRAGMA writable_schema = RESET');
                const before = await snapshot(ops);
                const { bridge, recorded } = bridgeFor(ops);
                await assert.rejects(() => bridge.deleteColumns('t', ['c']), /a NOT NULL column holds NULL/);
                assert.equal(recorded.length, 0);
                assert.deepEqual(await snapshot(ops), before);
            });
        });

        for (const [label, indexName, refused] of [
            ['whose name is not UTF-8', L('ix\xE9'), true],
            ['whose name is ASCII (control)', L('ixe'), false]
        ] as const) {
            it(`drops a column with an index ${label} only when SQL can name the index, on ${engine}`, async (context) => {
                const shape: Shape = {
                    label: `an index ${label} on the dropped column`,
                    objects: [
                        { name: L('t'), sql: L('CREATE TABLE t (id INTEGER PRIMARY KEY, a, c)') },
                        { name: indexName, sql: Buffer.concat([L('CREATE INDEX "'), indexName, L('" ON t (c)')]) }
                    ],
                    rows: ["INSERT INTO t VALUES (1, 'a', 'x')"]
                };
                const confirm = mock.method(vscode.window, 'showWarningMessage', async () => ({ value: true }));
                try {
                    await run(context, async ops => {
                        await build(ops, shape);
                        const before = await snapshot(ops);
                        const { bridge, recorded } = bridgeFor(ops);
                        if (refused) {
                            await assert.rejects(() => bridge.deleteColumns('t', ['c']), /the name of index .* is not valid UTF-8/);
                            // Refused before the confirmation is shown.
                            assert.equal(confirm.mock.callCount(), 0);
                            assert.equal(recorded.length, 0);
                            assert.deepEqual(await snapshot(ops), before);
                            return;
                        }
                        await bridge.deleteColumns('t', ['c']);
                        assert.equal(recorded.length, 1);
                        assert.notDeepEqual(await snapshot(ops), before);
                        await ops.undoModification(recorded[0]);
                        assert.deepEqual(await snapshot(ops), before);
                    });
                } finally {
                    confirm.mock.restore();
                }
            });
        }

        it(`refuses with a worded message to drop a column whose own name is not UTF-8, on ${engine}`, async (context) => {
            const shape: Shape = {
                label: 'a dropped column named in Latin-1',
                objects: [{ name: L('t'), sql: L('CREATE TABLE t (id INTEGER PRIMARY KEY, a, "c\xE9")') }],
                rows: ["INSERT INTO t VALUES (1, 'a', 'x')"]
            };
            await run(context, async ops => {
                await build(ops, shape);
                const before = await snapshot(ops);
                const { bridge, recorded } = bridgeFor(ops);
                const name = (await ops.getTableInfo('t'))[2].identifier;
                await assert.rejects(() => bridge.deleteColumns('t', [name]), /the name of column .* is not valid UTF-8/);
                assert.equal(recorded.length, 0);
                assert.deepEqual(await snapshot(ops), before);
            });
        });

        it(`refuses a drop that could not find its rows again, on ${engine}`, async (context) => {
            const shape: Shape = {
                label: 'a key column named in Latin-1',
                objects: [{ name: L('t'), sql: L('CREATE TABLE t (k\xE9 TEXT, k2 INTEGER, c, PRIMARY KEY (k\xE9, k2)) WITHOUT ROWID') }],
                rows: ["INSERT INTO t VALUES ('a', 1, 'x')"]
            };
            await run(context, async ops => {
                await build(ops, shape);
                const before = await snapshot(ops);
                const { bridge, recorded } = bridgeFor(ops);
                await assert.rejects(() => bridge.deleteColumns('t', ['c']), /the name of a key column is not valid UTF-8/);
                assert.equal(recorded.length, 0);
                assert.deepEqual(await snapshot(ops), before);
            });
        });
    }

    it('undoes after a hot-exit round trip of its history', async () => {
        await withWasm(async ops => {
            const shape = SHAPES[2];
            await build(ops, shape);
            const before = await snapshot(ops);
            const { bridge, recorded } = bridgeFor(ops);
            await bridge.deleteColumns('t', ['c']);
            const tracker = new ModificationTracker<LabeledModification>();
            tracker.record({ ...recorded[0], label: 'Delete Columns' } as LabeledModification);
            const restored = ModificationTracker.deserialize<LabeledModification>(tracker.serialize()).getUncommittedEntries()[0];
            await ops.undoModification(restored);
            assert.deepEqual(await snapshot(ops), before);
        });
    });
});

describe('schema text kept byte for byte', () => {
    it('reads any bytes as text that gives the same bytes back', () => {
        let seed = 7;
        const next = () => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) >>> 16;
        const alphabet = [0x41, 0x7f, 0x80, 0xbf, 0xc2, 0xdf, 0xe0, 0xed, 0xa0, 0xef, 0xf0, 0xf4, 0xf5, 0xff, 0x9f, 0x8f];
        for (let round = 0; round < 20000; round++) {
            const bytes = Uint8Array.from({ length: next() % 12 }, () => alphabet[next() % alphabet.length]);
            assert.deepEqual(storedTextBytes(storedTextFromUtf8(bytes)), bytes, Buffer.from(bytes).toString('hex'));
        }
        const valid = new TextEncoder().encode('caf\u00e9 \u{1F600} \uFEFF');
        assert.equal(storedTextFromUtf8(valid), 'caf\u00e9 \u{1F600} \uFEFF');
    });

    it('restores an ordinary table as before', () => {
        const state = { tableSql: 'CREATE TABLE t (id, c)', columns: ['id', 'c'], identity: { kind: 'rowid' as const }, schemaObjects: [] };
        assert.equal(columnDropKeepsStoredText([{ name: 'c' }], { before: state, after: { ...state, tableSql: 'CREATE TABLE t (id)', columns: ['id'] } }), false);
    });
});
