import './vscode_mock_setup'; // Must be first

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { it, type TestContext } from 'node:test';
import * as vscode from 'vscode';

import type { DatabaseOperations } from '../../src/core/types';
import type { DatabaseDocument } from '../../src/databaseModel';
import { DocumentRegistry } from '../../src/documentRegistry';
import { nativeBinaryPathFor } from '../../src/nativeRuntime';
import { createNativeDatabaseConnection, nativeTemporaryFolder } from '../../src/nativeWorker';
import { exportTableCommand } from '../../src/tableExporter';

const MIB = 1024 * 1024;
const root = path.resolve(__dirname, '..', '..');
const binary = nativeBinaryPathFor(root);
const skip = binary === null || !fs.existsSync(binary) ? 'no bundled runtime here' : false;

/** Closes a test's engine, before the first of its folders goes: Windows removes no file that is open. */
const closing = new WeakMap<TestContext, () => void>();

function scratch(t: TestContext): string {
    const folder = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'export-spool-test-')));
    t.after(() => {
        closing.get(t)?.();
        fs.rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    });
    return folder;
}

/** The native engine, its temporary files in `temporary`, with views to export: two that never give a row, and one of 500 rows. */
async function exporting(t: TestContext, temporary: string, seenAs: (operations: DatabaseOperations) => DatabaseOperations = operations => operations) {
    const folder = scratch(t);
    const file = path.join(folder, 'source.db');
    const seed = new DatabaseSync(file);
    const count = 'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c)';
    seed.exec(`CREATE VIEW endless AS ${count} SELECT x FROM c WHERE x < 0;
        CREATE VIEW sorted AS ${count} SELECT x FROM c WHERE x < 0 ORDER BY x DESC;
        CREATE VIEW ends AS ${count} SELECT x FROM c LIMIT 500`);
    seed.close();
    const names = process.platform === 'win32' ? ['TMP', 'TEMP'] : ['TMPDIR'];
    const before = names.map(name => process.env[name]);
    for (const name of names) process.env[name] = temporary;
    let bundle: Awaited<ReturnType<typeof createNativeDatabaseConnection>>;
    try {
        bundle = await createNativeDatabaseConnection(vscode.Uri.file(root), undefined, undefined, 5000);
    } finally {
        names.forEach((name, index) => { if (before[index] === undefined) delete process.env[name]; else process.env[name] = before[index]; });
    }
    const uri = vscode.Uri.file(file);
    closing.set(t, () => {
        closing.delete(t);
        DocumentRegistry.delete('spool-export');
        bundle.workerMethods[Symbol.dispose]();
    });
    const { databaseOps } = await bundle.establishConnection(uri, 'source.db', false);
    DocumentRegistry.set('spool-export', { uri, databaseOperations: seenAs(databaseOps) } as unknown as DatabaseDocument);
    // The mock's own does not fill placeholders in.
    t.mock.method(vscode.l10n, 't', (message: string, ...args: unknown[]) => message.replace(/\{(\d)\}/g, (_all, index) => String(args[Number(index)])));
    t.mock.method(vscode.window, 'showWarningMessage', async () => 'Replace');
    t.mock.method(vscode.window, 'showErrorMessage', async () => undefined);
    t.mock.method(console, 'error', () => undefined);
    t.mock.method(console, 'warn', () => undefined);
    const target = path.join(folder, 'exported.csv');
    fs.writeFileSync(target, 'old');
    t.mock.method(vscode.window, 'showSaveDialog', async () => vscode.Uri.file(target));
    const exported = async (view: string) => {
        const result = await exportTableCommand({} as never, undefined, { table: view, uri: uri.toString() }, ['x'], undefined, undefined, { format: 'csv' });
        return { result, message: 'message' in result ? result.message : undefined, content: fs.readFileSync(target, 'utf8') };
    };
    return { folder, exported };
}

it('stops a native view export before its temporary copy takes the last free space, and exports again after it', { skip, timeout: 60_000 }, async t => {
    const temporary = scratch(t);
    const { folder, exported } = await exporting(t, temporary);
    const real = fs.promises.statfs;
    // The volume of the temporary folder has 8 MiB less at each look; the destination's is another one.
    let free = Infinity;
    t.mock.method(fs.promises, 'statfs', async (at: string) => {
        if (path.resolve(at) !== temporary || free === Infinity) return real(at);
        const said = { bsize: MIB, bavail: Math.max(0, free) };
        free -= 8;
        return said;
    });
    for (const view of ['endless', 'sorted']) {
        free = 200;
        const { message, content } = await exported(view);
        assert.equal(message, `The export was stopped before its temporary copy filled the volume that holds '${temporary}'. The destination was not changed. Free some space there and export again.`, view);
        // A tenth of 200 MiB was to be left: seen at 16, the 24th look.
        assert.equal(free, 8, view);
        assert.equal(content, 'old', view);
        assert.deepEqual(fs.readdirSync(folder).sort(), ['exported.csv', 'source.db'], view);
    }
    // On the same connection, one that ends, on a volume with room.
    free = Infinity;
    const { result, content } = await exported('ends');
    assert.equal(result.success, true, JSON.stringify(result));
    assert.equal(content.split('\n').length, 501);
});

it('says why a native view export was stopped also where its temporary copy cannot be removed', { skip, timeout: 60_000 }, async t => {
    const temporary = scratch(t);
    // The export's own view of the connection, where the temporary copy is not dropped.
    const undropped = (operations: DatabaseOperations): DatabaseOperations => ({
        ...operations,
        executeQuery: async (...given) => {
            if (/^DROP TABLE IF EXISTS temp\./.test(given[0])) throw new Error('disk I/O error');
            return operations.executeQuery(...given);
        }
    });
    const { exported } = await exporting(t, temporary, operations => ({ ...operations, runReadSnapshot: run => operations.runReadSnapshot!(own => run(undropped(own))) }));
    const real = fs.promises.statfs;
    let looks = 0;
    t.mock.method(fs.promises, 'statfs', async (at: string) => (path.resolve(at) === temporary ? { bsize: MIB, bavail: looks++ === 0 ? 200 : 1 } : real(at)));
    const { message, content } = await exported('endless');
    assert.match(message ?? '', /could not be removed: The export was stopped before its temporary copy filled the volume that holds '/);
    assert.equal(content, 'old');
});

it('exports a view on the native engine whatever the temporary volume says of its room', { skip, timeout: 60_000 }, async t => {
    const temporary = scratch(t);
    const { exported } = await exporting(t, temporary);
    const real = fs.promises.statfs;
    let answer: () => unknown = () => { throw new Error('ENOSYS'); };
    t.mock.method(fs.promises, 'statfs', async (at: string) => (path.resolve(at) === temporary ? answer() : real(at)));
    for (const [label, model] of [
        ['no answer', answer],
        ['no room said', () => ({ bsize: 4096, bavail: 0 })],
        ['little room', () => ({ bsize: 4096, bavail: 16 })]
    ] as const) {
        answer = model;
        const { result, content } = await exported('ends');
        assert.equal(result.success, true, `${label}: ${JSON.stringify(result)}`);
        assert.equal(content.split('\n').length, 501, label);
    }
});

it('names the folder the native engine makes its temporary files in', t => {
    const folder = scratch(t);
    const notFolder = path.join(folder, 'file');
    fs.writeFileSync(notFolder, '');
    if (process.platform !== 'win32') {
        // Where TMPDIR leads to none, the next of SQLite's own list.
        const next = ['/var/tmp', '/usr/tmp', '/tmp'].find(each => fs.existsSync(each));
        assert.equal(nativeTemporaryFolder({ TMPDIR: folder }, 'linux'), folder);
        for (const given of [undefined, '', path.join(folder, 'missing'), notFolder]) assert.equal(nativeTemporaryFolder({ TMPDIR: given }, 'linux'), next, String(given));
        if (process.getuid!() !== 0) {
            const closed = path.join(folder, 'closed');
            fs.mkdirSync(closed, { mode: 0o500 });
            assert.equal(nativeTemporaryFolder({ TMPDIR: closed }, 'linux'), next);
        }
        assert.equal(nativeTemporaryFolder({ TMPDIR: 'relative' }, 'linux'), undefined);
    }
    // Windows: TMP, then TEMP.
    assert.equal(nativeTemporaryFolder({ TMP: folder, TEMP: root }, 'win32'), folder);
    assert.equal(nativeTemporaryFolder({ TMP: '', TEMP: root }, 'win32'), root);
    assert.equal(nativeTemporaryFolder({}, 'win32'), undefined);
});
