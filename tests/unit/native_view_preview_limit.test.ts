import './vscode_mock_setup'; // Must be first

import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, it } from 'node:test';
import * as vscode from 'vscode';

import { createDatabaseEngine, WasmDatabaseEngine } from '../../src/core/sqlite-db';
import type { DatabaseOperations, QueryResultSet } from '../../src/core/types';
import {
    MAX_WEBVIEW_AGGREGATE_PAYLOAD_BYTES,
    MAX_WEBVIEW_BINARY_VALUE_BYTES,
    measureWebviewTransportPayload,
    WEBVIEW_TRANSPORT_SURFACES,
    WebviewPayloadLimitError
} from '../../src/core/webview-transport';
import { toWebviewQueryResultSet } from '../../src/hostBridge';
import { buildNativePreviewQuery, createNativeDatabaseConnection, isNativeAvailable } from '../../src/nativeWorker';

// A native view preview reads its rows in the worker, whose response the host
// takes only up to 64 MiB: a larger one ends the worker and every request in
// it. The preview is refused as WebAssembly refuses it, and the worker stays.

/** A preview body of `count` rows, each with an id and one `expression` value. */
function previewRows(count: number, expression: string): string {
    return `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${count}) ` +
        `SELECT i AS id, ${expression} AS value FROM n`;
}

/** What the host's response guard says about a preview's result. */
function responseGuardRefusal(result: QueryResultSet): WebviewPayloadLimitError | undefined {
    try {
        measureWebviewTransportPayload({
            channel: 'rpc',
            content: { kind: 'response', messageId: 'rpc_1', success: true, data: toWebviewQueryResultSet(result) }
        }, { surface: WEBVIEW_TRANSPORT_SURFACES.hostResponse });
        return undefined;
    } catch (error) {
        if (!(error instanceof WebviewPayloadLimitError)) throw error;
        return error;
    }
}

type PreviewRead = { result?: QueryResultSet; error?: unknown };

async function readPreview(engine: DatabaseOperations, body: string, limit: number): Promise<PreviewRead> {
    try {
        return { result: await engine.previewViewDefinition('large_preview', body, limit, 'create') };
    } catch (error) {
        return { error };
    }
}

/** The refusal a preview read ends in: the engine's own, or the host's response guard's. */
function previewRefusal(read: PreviewRead, label: string): WebviewPayloadLimitError {
    if (read.error !== undefined) {
        assert.ok(read.error instanceof WebviewPayloadLimitError, `${label}: ${String(read.error)}`);
        return read.error;
    }
    const refusal = responseGuardRefusal(read.result!);
    assert.ok(refusal, `${label}: the preview was not refused`);
    return refusal;
}

/**
 * The same refusal as WebAssembly's: word for word for a value one response
 * cannot carry, and where the response as a whole is measured, within a few
 * bytes, since the other fields of the two engines' answers differ by a byte.
 */
function assertSameRefusal(native: PreviewRead, wasm: PreviewRead, label: string): WebviewPayloadLimitError {
    const refusal = previewRefusal(native, label);
    const expected = previewRefusal(wasm, `${label} (WebAssembly)`);
    assert.equal(refusal.kind, expected.kind, label);
    assert.equal(refusal.limitBytes, expected.limitBytes, label);
    assert.equal(native.error === undefined, wasm.error === undefined, `${label}: ${String(native.error ?? wasm.error)}`);
    if (refusal.kind === 'binary-value' || refusal.actualBytes === expected.actualBytes) {
        assert.equal(refusal.message, expected.message, label);
    } else {
        assert.ok(Math.abs(refusal.actualBytes - expected.actualBytes) <= 16, `${label}: ${refusal.actualBytes} ${expected.actualBytes}`);
    }
    return refusal;
}

/** Widths where the preview's own columns leave room for its sizes, REAL text, both or neither. */
const PREVIEW_WIDTHS = [999, 1000, 1001, 1998, 1999, 2000];

function widePreview(width: number): string {
    const value = (index: number) => ['0.1 + 0.2', '9007199254740993', 'zeroblob(10)', "'t'", 'NULL', '2.5'][index % 6];
    return `SELECT ${Array.from({ length: width }, (_, index) => `${value(index)} AS c${index}`).join(', ')}`;
}

interface Engines {
    label: string;
    native: DatabaseOperations;
    wasm: DatabaseOperations;
}

let skipReason: string | undefined;
let directory: string | undefined;
let opened = 0;

before(async () => {
    if (!await isNativeAvailable(process.cwd())) {
        if (process.env.FUZZ_EXPECT_TARGET) throw new Error(`Missing native runtime for ${process.env.FUZZ_EXPECT_TARGET}`);
        skipReason = 'Bundled native runtime unavailable';
        return;
    }
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'native-preview-limit-'));
});

after(() => {
    if (directory) fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** A native and a WebAssembly engine for a UTF-8 and a UTF-16 database, each test its own. */
async function withEngines(run: (engines: Engines[]) => Promise<void>): Promise<void> {
    const disposers: Array<() => void> = [];
    try {
        const engines: Engines[] = [];
        for (const encoding of ['UTF-8', 'UTF-16le']) {
            const wasm = (await createDatabaseEngine({ content: null, maxSize: 0, readOnlyMode: false })).operations!;
            disposers.push(() => (wasm as WasmDatabaseEngine).shutdown());
            await wasm.executeQuery(`PRAGMA encoding = '${encoding}'`);
            await wasm.executeQuery('CREATE TABLE anchor (a)');
            const file = path.join(directory!, `${encoding}-${++opened}.db`);
            fs.writeFileSync(file, await wasm.serializeDatabase());
            const connection = await createNativeDatabaseConnection(vscode.Uri.file(process.cwd()));
            disposers.push(() => connection.workerMethods[Symbol.dispose]());
            const native = (await connection.establishConnection(vscode.Uri.file(file), `preview-${opened}`, false)).databaseOps;
            engines.push({ label: encoding, native, wasm });
        }
        await run(engines);
    } finally {
        for (const dispose of disposers) {
            try { dispose(); } catch { /* already ended */ }
        }
    }
}

/** The native engine still answers after a preview. */
async function assertWorkerAnswers(engine: DatabaseOperations, label: string): Promise<void> {
    const result = await engine.executeQuery('SELECT 41 + 1 AS answer');
    assert.equal(Number(result[0]?.rows[0]?.[0]), 42, label);
}

describe('a native view preview past the response limits', () => {
    it('is refused, and the worker stays, where its rows pass what one response from the worker carries', async (t) => {
        if (skipReason) return t.skip(skipReason);
        await withEngines(async (engines) => {
            // 100 rows of 1,000,000 bytes, and one TEXT of 70,000,000 bytes:
            // each passes the worker's 64 MiB response.
            const bodies: Array<[string, string]> = [
                ['100 BLOBs of 1,000,000 bytes', previewRows(100, 'zeroblob(1000000)')],
                ['100 TEXTs of 1,000,000 bytes', previewRows(100, "replace(hex(zeroblob(500000)), '0', 'x')")],
                ['a TEXT of 70,000,000 bytes', "SELECT 1 AS id, replace(hex(zeroblob(35000000)), '0', 'x') AS value"],
                // Two TEXTs that each fit and together reach the aggregate
                // limit, of characters the worker's response carries in two
                // bytes each: 67,108,856 bytes there, past its 64 MiB.
                ['two TEXTs of two-byte characters that reach the aggregate limit together',
                    `SELECT 1 AS id, replace(hex(zeroblob(${(MAX_WEBVIEW_AGGREGATE_PAYLOAD_BYTES - 8) / 4})), '0', '\u0100') AS a, ` +
                    `replace(hex(zeroblob(${MAX_WEBVIEW_AGGREGATE_PAYLOAD_BYTES / 4})), '0', '\u0100') AS b`]
            ];
            for (const { label: encoding, native, wasm } of engines) {
                for (const [valueLabel, body] of bodies) {
                    const label = `${encoding}, ${valueLabel}`;
                    const read = await readPreview(native, body, 100);
                    // WebAssembly leaves the two-byte TEXTs to the host's guard,
                    // whose estimate counts them otherwise; both refuse the whole.
                    const refusal = encoding === 'UTF-8' && !valueLabel.startsWith('two TEXTs')
                        ? assertSameRefusal(read, await readPreview(wasm, body, 100), label)
                        : previewRefusal(read, label);
                    if (valueLabel.startsWith('two TEXTs')) {
                        assert.equal(refusal.kind, previewRefusal(await readPreview(wasm, body, 100), `${label} (WebAssembly)`).kind, label);
                    }
                    assert.ok(refusal.actualBytes > refusal.limitBytes, `${label}: ${refusal.actualBytes}`);
                    await assertWorkerAnswers(native, label);
                }
                // Rows that differ each time the view is read.
                const label = `${encoding}, rows that change between reads`;
                const refusal = previewRefusal(await readPreview(native, previewRows(
                    100,
                    'CASE WHEN random() % 2 = 0 THEN zeroblob(16000000) ELSE zeroblob(1) END'
                ), 100), label);
                assert.ok(refusal.actualBytes > refusal.limitBytes, `${label}: ${refusal.actualBytes}`);
                await assertWorkerAnswers(native, label);
            }
        });
    });

    it('is refused with the same error as on WebAssembly', async (t) => {
        if (skipReason) return t.skip(skipReason);
        await withEngines(async (engines) => {
            const cases: Array<[string, string]> = [
                ['40 BLOBs of 1,000,000 bytes', previewRows(40, 'zeroblob(1000000)')],
                ['a BLOB past the binary value limit after 29 of 1,000,000 bytes',
                    previewRows(30, 'CASE WHEN i = 30 THEN zeroblob(17000000) ELSE zeroblob(1000000) END')],
                ['a BLOB of 40,000,000 bytes', 'SELECT 1 AS id, zeroblob(40000000) AS value'],
                ['a BLOB one byte past the binary value limit',
                    `SELECT 1 AS id, zeroblob(${MAX_WEBVIEW_BINARY_VALUE_BYTES + 1}) AS value`],
                ['a TEXT one byte past the aggregate limit',
                    `SELECT 1 AS id, replace(hex(zeroblob(${MAX_WEBVIEW_AGGREGATE_PAYLOAD_BYTES / 2})), '0', 'x') || 'y' AS value`],
                ['a TEXT of 40,000,000 bytes', "SELECT 1 AS id, replace(hex(zeroblob(20000000)), '0', 'x') AS value"],
                ['values that pass the limit before a TEXT of 40,000,000 bytes', previewRows(
                    20,
                    "CASE WHEN i = 20 THEN replace(hex(zeroblob(20000000)), '0', 'x') " +
                    "ELSE replace(hex(zeroblob(500000)), '0', '\"') END"
                )]
            ];
            for (const { label: encoding, native, wasm } of engines) {
                for (const [valueLabel, body] of cases) {
                    const label = `${encoding}, ${valueLabel}`;
                    const read = await readPreview(native, body, 50);
                    const expected = await readPreview(wasm, body, 50);
                    if (encoding === 'UTF-8') {
                        assertSameRefusal(read, expected, label);
                    } else {
                        // A UTF-16 database's TEXT is listed at its stored size.
                        const refusal = previewRefusal(read, label);
                        assert.equal(refusal.kind, previewRefusal(expected, `${label} (WebAssembly)`).kind, label);
                        assert.ok(refusal.actualBytes > refusal.limitBytes, `${label}: ${refusal.actualBytes}`);
                    }
                    await assertWorkerAnswers(native, label);
                }
            }
        });
    });

    it('returns a TEXT of exactly the aggregate limit as WebAssembly does, for the guard to refuse', async (t) => {
        if (skipReason) return t.skip(skipReason);
        await withEngines(async (engines) => {
            const body = `SELECT 1 AS id, replace(hex(zeroblob(${MAX_WEBVIEW_AGGREGATE_PAYLOAD_BYTES / 2})), '0', 'x') AS value`;
            const { native, wasm } = engines[0];
            const read = await readPreview(native, body, 50);
            const expected = await readPreview(wasm, body, 50);
            assert.equal(read.error, undefined, String(read.error));
            assert.deepEqual(read.result!.rows, expected.result!.rows);
            assertSameRefusal(read, expected, 'exactly the limit');
            await assertWorkerAnswers(native, 'exactly the limit');
        });
    });

    it('reports an error in a later row', async (t) => {
        if (skipReason) return t.skip(skipReason);
        await withEngines(async (engines) => {
            const body = previewRows(40, 'CASE WHEN i = 40 THEN abs(-9223372036854775808) ELSE zeroblob(1000000) END');
            for (const { label, native } of engines) {
                const read = await readPreview(native, body, 50);
                assert.match(String(read.error), /integer overflow/, label);
                await assertWorkerAnswers(native, label);
            }
        });
    });

    it('reads a view of any width as WebAssembly does', async (t) => {
        if (skipReason) return t.skip(skipReason);
        await withEngines(async (engines) => {
            const { native, wasm } = engines[0];
            for (const width of PREVIEW_WIDTHS) {
                const body = widePreview(width);
                const label = `${width} columns`;
                const read = await readPreview(native, body, 50);
                const expected = await readPreview(wasm, body, 50);
                assert.equal(read.error, undefined, `${label}: ${String(read.error)}`);
                assert.deepEqual(read.result!.headers, expected.result!.headers, label);
                assert.deepEqual(read.result!.rows, expected.result!.rows, label);
                assert.deepEqual(read.result!.exactIntegerTexts ?? {}, expected.result!.exactIntegerTexts ?? {}, label);
            }
        });
    });

    it('is refused at any width as on WebAssembly', async (t) => {
        if (skipReason) return t.skip(skipReason);
        await withEngines(async (engines) => {
            const { native, wasm } = engines[0];
            for (const width of PREVIEW_WIDTHS) {
                const body = widePreview(width).replace('zeroblob(10) AS c2', `zeroblob(${MAX_WEBVIEW_BINARY_VALUE_BYTES + 1}) AS c2`);
                const label = `${width} columns`;
                assertSameRefusal(await readPreview(native, body, 50), await readPreview(wasm, body, 50), label);
                await assertWorkerAnswers(native, label);
            }
        });
    });

    it('returns previews within the limits as WebAssembly does', async (t) => {
        if (skipReason) return t.skip(skipReason);
        await withEngines(async (engines) => {
            const bodies = [
                "SELECT 7 AS i, 2.5 AS r, CAST(1 AS REAL) AS ir, 9007199254740993 AS big, 0.1 + 0.2 AS sum, " +
                    "'h\u00e9llo \u4e16\u754c \ud83d\ude00' AS t, X'00FF10' AS b, NULL AS n, '' AS e, X'' AS eb",
                previewRows(100, "CASE i % 4 WHEN 0 THEN i * 1.5 WHEN 1 THEN printf('%0*d', i * 1000, i) " +
                    'WHEN 2 THEN zeroblob(i * 100) ELSE NULL END'),
                'SELECT 1 AS a, 2 AS a, 3 AS "a:1"',
                previewRows(30, "replace(hex(zeroblob(500000)), '0', 'x')")
            ];
            for (const { label, native, wasm } of engines) {
                for (const body of bodies) {
                    for (const limit of [1, 50, 100]) {
                        const read = await readPreview(native, body, limit);
                        const expected = await readPreview(wasm, body, limit);
                        assert.equal(read.error, undefined, `${label}: ${String(read.error)}`);
                        assert.deepEqual(read.result!.headers, expected.result!.headers, label);
                        assert.deepEqual(read.result!.rows, expected.result!.rows, label);
                        assert.deepEqual(read.result!.exactIntegerTexts ?? {}, expected.result!.exactIntegerTexts ?? {}, label);
                    }
                }
            }
        });
    });
});

describe('the statements a native view preview reads', () => {
    const run = (sql: string, limit: number, encoding = 'UTF-8') => {
        const db = new DatabaseSync(':memory:');
        try {
            db.exec(`PRAGMA encoding = '${encoding}'`);
            return db.prepare(`${sql}\nLIMIT ${limit}`).all();
        } finally {
            db.close();
        }
    };

    it('stop the values read once the rows read take more than twice the limit', () => {
        const rows = previewRows(100, 'zeroblob(1000000)');
        const { values, sizes } = buildNativePreviewQuery(rows, 2, false);
        assert.throws(() => run(values.sql, 100), /integer overflow/);
        const read = run(values.sql, 60);
        assert.equal(read.length, 60);
        assert.equal(read.every(row => row.__sqlite_explorer_preview_value_1 instanceof Uint8Array), true);
        assert.equal(read[0].__sqlite_explorer_preview_value_2, '0,-1000000');
        assert.equal(run(sizes.sql, 100).length, 100);
        // A UTF-16 database's TEXT limits are twice as large; its rows read on.
        const wide = buildNativePreviewQuery(rows, 2, true);
        assert.equal(run(wide.values.sql, 100, 'UTF-16le').length, 100);
    });

    it('stop the values read at a row larger than twice the limit', () => {
        const { values } = buildNativePreviewQuery(
            `SELECT 1 AS id, zeroblob(${2 * MAX_WEBVIEW_AGGREGATE_PAYLOAD_BYTES + 1}) AS value`, 2, false);
        assert.throws(() => run(values.sql, 1), /integer overflow/);
    });

    it('leave out a value no response carries, and list its size', () => {
        const { values } = buildNativePreviewQuery(
            `SELECT 1 AS id, zeroblob(${MAX_WEBVIEW_BINARY_VALUE_BYTES + 1}) AS value, ` +
            `replace(hex(zeroblob(${MAX_WEBVIEW_AGGREGATE_PAYLOAD_BYTES / 2})), '0', 'x') || 'y' AS text`, 3, false);
        const [row] = run(values.sql, 1);
        assert.equal(row.__sqlite_explorer_preview_value_1, null);
        assert.equal(row.__sqlite_explorer_preview_value_2, null);
        assert.equal(
            row.__sqlite_explorer_preview_value_3,
            `0,-${MAX_WEBVIEW_BINARY_VALUE_BYTES + 1},${MAX_WEBVIEW_AGGREGATE_PAYLOAD_BYTES + 1}`
        );
    });
});
