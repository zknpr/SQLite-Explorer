import './vscode_mock_setup';

import assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { it } from 'node:test';
import { createDatabaseEngine, WasmDatabaseEngine } from '../../src/core/sqlite-db';

// A count of a whole table (COUNT(*) without a WHERE) on WebAssembly, under
// the engine's deadline: SQLite counts it page by page, and the WebAssembly
// build calls the progress handler through which the deadline ends a
// statement every 1,000 pages there too (scripts/lib/sqlite-math-patch.mjs).
it('ends a count of a whole table at its deadline on WebAssembly, and counts it whole before', async (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'wasm-count-deadline-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const file = path.join(directory, 'count.sqlite');
    // Small pages: about 16,000 of them, so the handler is due many times
    // while the statement itself runs a few instructions.
    const seed = new DatabaseSync(file);
    seed.exec(`PRAGMA page_size = 512; CREATE TABLE c(id INTEGER PRIMARY KEY, v BLOB);
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 200000) INSERT INTO c SELECT i, zeroblob(16) FROM n;`);
    seed.close();
    const engine = (await createDatabaseEngine({ content: fs.readFileSync(file), maxSize: 0, readOnlyMode: false, queryTimeout: 1000 })).operations as WasmDatabaseEngine;
    t.after(() => engine.shutdown());

    // Control: the whole count.
    assert.strictEqual((await engine.fetchTableCount('c', {})).count, 200000);

    // Each reading of the clock moves it on by 100 ms: the deadline passes
    // after about ten readings, whatever this machine's speed.
    const realNow = Date.now;
    let clock = realNow();
    Date.now = () => (clock += 100);
    try {
        await assert.rejects(engine.fetchTableCount('c', {}), /timed out after 1000ms/);
    } finally {
        Date.now = realNow;
    }
    // And the connection counts again after it.
    assert.strictEqual((await engine.fetchTableCount('c', {})).count, 200000);
});
