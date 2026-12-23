import './vscode_mock_setup'; // Must be first

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it, type TestContext } from 'node:test';
import * as vscode from 'vscode';

import { createDatabaseEngine, type WasmDatabaseEngine } from '../../src/core/sqlite-db';
import type { DatabaseDocument } from '../../src/databaseModel';
import { DocumentRegistry } from '../../src/documentRegistry';
import { exportTableCommand, writeQueryResultFile } from '../../src/tableExporter';
import { ReplacedFileAccessList } from '../../src/windowsAccessList';

const MIB = 1024 * 1024;

function scratch(t: TestContext): string {
    const folder = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'export-space-test-')));
    t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
    return folder;
}

/** Has `folder` be on a volume with `room` bytes for what is in it. */
function volumeOf(t: TestContext, folder: string, room: number): void {
    const real = fs.promises.statfs;
    t.mock.method(fs.promises, 'statfs', async (at: string) => {
        if (path.resolve(at) !== folder) return real(at);
        const used = fs.readdirSync(folder).reduce((sum, name) => sum + fs.statSync(path.join(folder, name)).size, 0);
        return { bsize: 512, bavail: Math.floor((room - used) / 512) };
    });
}

/** A view that never ends, exported to `target`; cancelled at `cancelAt`, or once `most` bytes are written. */
async function exportEndlessView(t: TestContext, target: string, most: number, cancelAt: (messages: string[]) => boolean = () => false) {
    const opened = await createDatabaseEngine({ content: null, maxSize: 0, readOnlyMode: false });
    const operations = opened.operations!;
    await operations.executeQuery('CREATE VIEW endless AS WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT x, hex(zeroblob(5000)) AS filler FROM c');
    const uri = vscode.Uri.file(path.join(path.dirname(target), 'source.db'));
    DocumentRegistry.set('endless-export', { uri, databaseOperations: operations } as unknown as DatabaseDocument);
    t.after(() => {
        DocumentRegistry.delete('endless-export');
        (operations as WasmDatabaseEngine).shutdown();
    });
    const messages: string[] = [];
    const state = { written: 0, left: undefined as string[] | undefined };
    const listeners: Array<() => void> = [];
    const token = {
        isCancellationRequested: false,
        onCancellationRequested: (listener: () => void) => { listeners.push(listener); return { dispose() {} }; }
    };
    const cancel = () => { token.isCancellationRequested = true; for (const listener of listeners) listener(); };
    t.mock.method(vscode.window, 'withProgress', async (_options: unknown, task: Function) => task({
        report: (value: { message: string }) => {
            messages.push(value.message);
            if (cancelAt(messages)) cancel();
        }
    }, token));
    // The mock's own does not fill placeholders in.
    t.mock.method(vscode.l10n, 't', (message: string, ...args: unknown[]) => message.replace(/\{(\d)\}/g, (_all, index) => String(args[Number(index)])));
    t.mock.method(vscode.window, 'showSaveDialog', async () => vscode.Uri.file(target));
    t.mock.method(vscode.window, 'showWarningMessage', async () => 'Replace');
    t.mock.method(vscode.window, 'showErrorMessage', async () => undefined);
    t.mock.method(console, 'error', () => undefined);
    const real = fs.createWriteStream;
    t.mock.method(fs, 'createWriteStream', (...args: Parameters<typeof real>) => {
        const stream = real(...args);
        const write = stream.write;
        stream.write = function (this: typeof stream, ...given: unknown[]) {
            state.written += (given[0] as Buffer).byteLength;
            if (state.written > most) cancel();
            return (write as (...all: unknown[]) => boolean).apply(this, given);
        } as typeof stream.write;
        return stream;
    });
    const result = await exportTableCommand({} as never, undefined, { table: 'endless', uri: uri.toString() }, ['x', 'filler'], undefined, undefined, { format: 'csv' });
    return { result, messages, written: state.written };
}

it('stops an export that never ends before it takes the last free space of its volume', async t => {
    const folder = scratch(t);
    const target = path.join(folder, 'endless.csv');
    fs.writeFileSync(target, 'old');
    volumeOf(t, folder, 4 * MIB);
    const { result, written } = await exportEndlessView(t, target, 4 * MIB);
    assert.equal(result.success, false);
    assert.match('message' in result ? result.message : JSON.stringify(result), /^The export was stopped before it filled the volume that holds '.*export-space-test-/);
    assert.ok(written > 3 * MIB && written <= 3.6 * MIB + 3, String(written));
    assert.deepEqual(fs.readdirSync(folder), ['endless.csv']);
    assert.equal(fs.readFileSync(target, 'utf8'), 'old');
});

it('says how many rows and bytes an export has written, and stops it when it is cancelled', async t => {
    const folder = scratch(t);
    const { result, messages } = await exportEndlessView(t, path.join(folder, 'endless.csv'), 256 * MIB, said => said.length === 2);
    assert.deepEqual(result, { success: false, cancelled: true });
    assert.equal(messages.length, 2);
    const [first, second] = messages.map(message => {
        const read = /^(\d[^ ]*) rows, (\d[^ ]*) MiB written$/.exec(message);
        assert.ok(read, message);
        return Number(read[1].replace(/\D/g, ''));
    });
    assert.ok(first > 0 && second > first, messages.join(' | '));
    assert.deepEqual(fs.readdirSync(folder), []);
});

it('exports what fits, whatever the volume says of its room', async t => {
    const text = 'x'.repeat(3 * MIB);
    for (const [label, model] of [
        ['a small volume', (each: TestContext, folder: string) => volumeOf(each, folder, 4 * MIB)],
        ['no answer', (each: TestContext) => { each.mock.method(fs.promises, 'statfs', async () => { throw new Error('ENOSYS'); }); }],
        ['no room said', (each: TestContext) => { each.mock.method(fs.promises, 'statfs', async () => ({ bsize: 4096, bavail: 0 })); }]
    ] as Array<[string, (each: TestContext, folder: string) => void]>) {
        await t.test(label, async each => {
            const folder = scratch(each);
            model(each, folder);
            await writeQueryResultFile(vscode.Uri.file(path.join(folder, 'fits.csv')), text);
            assert.equal(fs.readFileSync(path.join(folder, 'fits.csv'), 'utf8'), text);
        });
    }
});

it('does not begin to write into a file without room for what it grows by', async t => {
    const folder = scratch(t);
    const target = path.join(folder, 'report.csv');
    fs.writeFileSync(target, 'old');
    t.mock.method(vscode.window, 'showWarningMessage', async () => 'Replace');
    t.mock.method(ReplacedFileAccessList, 'read', () => ({ keepsOwnList: true, needsPrivateDirectory: false, holdTarget: () => () => undefined }));
    volumeOf(t, folder, MIB);
    await assert.rejects(writeQueryResultFile(vscode.Uri.file(target), 'x'.repeat(MIB)), /stopped before it filled the volume/);
    assert.equal(fs.readFileSync(target, 'utf8'), 'old');
    await writeQueryResultFile(vscode.Uri.file(target), 'x'.repeat(MIB / 2));
    assert.equal(fs.statSync(target).size, MIB / 2);
});
