import './vscode_mock_setup'; // Must be first

import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { after, describe, it } from 'node:test';

import { createEngineFromModule, pendingHeapMove, releasingGrownHeap, WasmDatabaseEngine } from '../../src/core/sqlite-db';
import { SQLJS_SETTINGS } from '../../src/core/sqljs-functions';
import { registerWasmPackHeap, wasmHeapRelease, type WasmEngineModule, type WasmPackHeap } from '../../src/core/engine/wasm/WasmDatabaseEngine';
// @ts-ignore: a build script without type declarations
import { freshSqlJsGlue } from '../../scripts/lib/fresh-sqljs.mjs';

const GLUE = path.resolve(__dirname, '../../vendor/sql.js/sql-wasm.js');
const WASM = new Uint8Array(fs.readFileSync(path.resolve(__dirname, '../../vendor/sql.js/sql-wasm.wasm')));

/** The glue as the bundles have it (scripts/build.mjs), evaluated from the repository's own file. */
function bundledInit(): (config: object) => Promise<WasmEngineModule> {
    const holder = { exports: {} as unknown };
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    new Function('module', 'exports', 'require', '__dirname', freshSqlJsGlue(fs.readFileSync(GLUE, 'utf8')))(
        holder, holder.exports, require, path.dirname(GLUE)
    );
    return holder.exports as (config: object) => Promise<WasmEngineModule>;
}
const init = bundledInit();

/** A module of its own, as the bundles load one for each call. */
async function newModule(): Promise<WasmEngineModule> {
    const module = await init({ ...SQLJS_SETTINGS, wasmBinary: WASM });
    registerWasmPackHeap(module.Database, { module: module as unknown as WasmPackHeap['module'] });
    return module;
}

const MiB = 1024 * 1024;
const threshold = wasmHeapRelease.bytes;
// Small enough for a test to pass it with one 32 MB value made twice.
wasmHeapRelease.bytes = 64 * MiB;
after(() => { wasmHeapRelease.bytes = threshold; });

const GROW = "SELECT length(replace(hex(zeroblob(16000000)), '0', 'x')) AS n";

let loads = 0;
const countedModule = () => { loads++; return newModule(); };

async function open(logs: string[] = []) {
    const opened = await createEngineFromModule(await newModule(), { content: undefined, queryTimeout: 30000 } as never);
    const engine = opened.operations as WasmDatabaseEngine;
    const ops = releasingGrownHeap(engine, countedModule, (level, ...args) => logs.push(args.map(String).join(' ')));
    await ops.executeQuery('CREATE TABLE p (id INTEGER PRIMARY KEY, v TEXT)');
    await ops.executeQuery('CREATE TABLE c (id INTEGER PRIMARY KEY, p INTEGER REFERENCES p(id), w BLOB)');
    await ops.executeQuery("INSERT INTO p VALUES (1, 'one'), (2, 'two')");
    await ops.executeQuery("INSERT INTO c VALUES (1, 1, x'00ff'), (2, 2, NULL)");
    await ops.setPragma('foreign_keys', 1);
    await ops.setPragma('cache_size', -4096);
    return { engine, ops, logs };
}

/** The move the call before started, once it ended. */
const moved = (ops: WasmDatabaseEngine) => (ops as unknown as Record<symbol, Promise<void>>)[pendingHeapMove];

async function contents(ops: WasmDatabaseEngine) {
    return [
        (await ops.executeQuery('SELECT * FROM p ORDER BY id'))[0]?.rows,
        (await ops.executeQuery('SELECT id, p, hex(w) FROM c ORDER BY id'))[0]?.rows,
        (await ops.executeQuery('PRAGMA foreign_keys'))[0]?.rows,
        (await ops.executeQuery('PRAGMA cache_size'))[0]?.rows
    ];
}

describe('WebAssembly heap after a statement that grew it', () => {
    it('moves the connection to a new module once the heap passed the bound, and keeps rows and settings', async () => {
        const { engine, ops } = await open();
        const before = await contents(ops);
        const module = engine.instanceClass();
        const small = engine.heapBytes()!;
        await ops.executeQuery(GROW);
        // The module is loaded once the call ends, and the move made between calls.
        await moved(ops);
        const after = await contents(ops);
        assert.deepEqual(after, before);
        assert.notEqual(engine.instanceClass(), module);
        assert.ok(engine.heapBytes()! <= wasmHeapRelease.bytes, `heap ${engine.heapBytes()} after the move`);
        assert.ok(engine.heapBytes()! <= small * 2);
        // The new instance has the functions the engine defines on a connection.
        assert.deepEqual((await ops.executeQuery('SELECT median(id), stdev(id) FROM c'))[0].rows, [[1.5, Math.SQRT1_2]]);
        // It keeps foreign-key enforcement and takes writes.
        await assert.rejects(() => ops.executeQuery('INSERT INTO c VALUES (3, 9, NULL)'), /FOREIGN KEY/);
        await ops.executeQuery("UPDATE p SET v = 'uno' WHERE id = 1");
        const image = await ops.serializeDatabase();
        const check = new (await newModule()).Database(image);
        assert.deepEqual(check.exec('SELECT v FROM p ORDER BY id')[0].values, [['uno'], ['two']]);
        check.close();
        ops.shutdown();
    });

    it('answers each call as the engine does while a module is loaded for the move', async () => {
        const { engine, ops } = await open();
        const module = engine.instanceClass();
        await ops.executeQuery(GROW);
        // A synchronous read stays synchronous, on the instance the connection is on.
        const read = (ops as unknown as { executeSingleQuery(sql: string, params: undefined, limit: number): unknown })
            .executeSingleQuery('SELECT v FROM p ORDER BY id', undefined, 10);
        assert.ok(!(read instanceof Promise), 'a synchronous read answered with a promise');
        assert.deepEqual((read as { rows: unknown[] }).rows, [['one'], ['two']]);
        await moved(ops);
        assert.notEqual(engine.instanceClass(), module);
        ops.shutdown();
    });

    it('makes no move once the connection was shut down while its module loaded', async () => {
        const { engine, ops, logs } = await open();
        const module = engine.instanceClass();
        await ops.executeQuery(GROW);
        ops.shutdown();
        await moved(ops);
        assert.equal(engine.instanceClass(), module);
        assert.deepEqual(logs.filter(line => /kept/.test(line)), []);
    });

    it('keeps the module while the heap is under the bound (control)', async () => {
        const { engine, ops } = await open();
        const module = engine.instanceClass();
        await ops.executeQuery('SELECT p.v, count(*) FROM p JOIN c ON c.p = p.id GROUP BY p.v ORDER BY 1');
        await contents(ops);
        assert.equal(engine.instanceClass(), module);
        ops.shutdown();
    });

    it('keeps the module, and says why, while the connection holds what an image cannot carry', async () => {
        const { engine, ops, logs } = await open();
        const module = engine.instanceClass();
        await ops.executeQuery('CREATE TEMP TABLE t (x)');
        const loadsBefore = loads;
        await ops.executeQuery(GROW);
        await contents(ops);
        assert.equal(engine.instanceClass(), module);
        // No module is loaded while the connection must stay.
        assert.equal(loads, loadsBefore);
        assert.ok(logs.some(line => /kept for now: the connection has TEMP objects/.test(line)), logs.join('\n'));
        await ops.executeQuery('DROP TABLE temp.t');
        await ops.executeQuery('SELECT 1');
        await moved(ops);
        await contents(ops);
        assert.notEqual(engine.instanceClass(), module);
        ops.shutdown();
    });

    it('gives a module of its own for each call of the bundled glue, where the glue itself keeps its first', async () => {
        const [one, two] = [await init({ wasmBinary: WASM }), await init({ wasmBinary: WASM })];
        assert.notEqual(one, two);
        assert.notEqual((one as unknown as WasmPackHeap['module']).HEAPU8.buffer, (two as unknown as WasmPackHeap['module']).HEAPU8.buffer);
        // Control: the glue as vendored gives the same module again.
        const plain = { exports: {} as unknown };
        // eslint-disable-next-line @typescript-eslint/no-implied-eval
        new Function('module', 'exports', 'require', '__dirname', fs.readFileSync(GLUE, 'utf8'))(plain, plain.exports, require, path.dirname(GLUE));
        const plainInit = plain.exports as (config: object) => Promise<unknown>;
        assert.equal(await plainInit({ wasmBinary: WASM }), await plainInit({ wasmBinary: WASM }));
    });

    it('moves a read-only connection and keeps it refusing writes', async () => {
        const builder = new (await newModule()).Database();
        builder.exec("CREATE TABLE p (id INTEGER PRIMARY KEY, v TEXT); INSERT INTO p VALUES (1, 'one')");
        const image = builder.export();
        builder.close();
        const opened = await createEngineFromModule(await newModule(), { content: image, queryTimeout: 30000, readOnlyMode: true } as never);
        const engine = opened.operations as WasmDatabaseEngine;
        const ops = releasingGrownHeap(engine, newModule);
        const module = engine.instanceClass();
        await ops.executeQuery(GROW);
        await moved(ops);
        assert.deepEqual((await ops.executeQuery('SELECT v FROM p'))[0]?.rows, [['one']]);
        assert.notEqual(engine.instanceClass(), module);
        await assert.rejects(() => ops.executeQuery("INSERT INTO p VALUES (2, 'two')"), /readonly|read-only|query_only|attempt to write/i);
        ops.shutdown();
    });

    it('stays while another database is attached', async () => {
        const { engine } = await open();
        const module = await newModule();
        await engine.executeQuery("ATTACH ':memory:' AS other");
        assert.equal(engine.releaseGrownHeap(image => new module.Database(image)), 'another database is attached');
        await engine.executeQuery('DETACH other');
        assert.equal(engine.releaseGrownHeap(image => new module.Database(image)), undefined);
        engine.shutdown();
    });

    it('stays in an open transaction', async () => {
        const { engine } = await open();
        const module = await newModule();
        await engine.executeQuery('BEGIN');
        assert.equal(engine.releaseGrownHeap(image => new module.Database(image)), 'a transaction is open');
        await engine.executeQuery('ROLLBACK');
        assert.equal(engine.releaseGrownHeap(image => new module.Database(image)), undefined);
        assert.equal(engine.instanceClass(), module.Database);
        engine.shutdown();
    });
});
