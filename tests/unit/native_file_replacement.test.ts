import './vscode_mock_setup';

import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { it, mock, type TestContext } from 'node:test';
import * as vscode from 'vscode';
import { createNativeDatabaseConnection, NativeWorkerProcess } from '../../src/nativeWorker';
import { runReadSnapshot } from '../../src/core/operation-serializer';
import { importRowsAtomically } from '../../src/core/bulk-import';
import type { DatabaseOperations } from '../../src/core/types';
import { createDeferred } from './helpers/deferred';
import { DatabaseSync } from 'node:sqlite';

const reloadRequired = /database file.*(?:replaced|moved|deleted|changed|unavailable).*Reload Database/i;

async function fixture(t: TestContext) {
    const platformDirectory = process.platform === 'darwin'
        ? process.arch === 'arm64' ? 'aarch64-macos' : 'x86_64-macos'
        : process.platform === 'linux'
            ? process.arch === 'arm64' ? 'aarch64-linux-gnu' : 'x86_64-linux-gnu'
            : 'x86_64-windows';
    const binary = path.join(process.cwd(), 'natives', platformDirectory, process.platform === 'win32' ? 'tjs.exe' : 'tjs');
    if (!fs.existsSync(binary)) {
        t.skip('Bundled native runtime is unavailable on this platform');
        return;
    }
    const temporaryRoot = path.join(process.cwd(), '.tmp');
    fs.mkdirSync(temporaryRoot, { recursive: true });
    const directory = fs.mkdtempSync(path.join(temporaryRoot, 'native-replacement-'));
    const source = path.join(directory, 'source.sqlite');
    const replacement = path.join(directory, 'replacement.sqlite');
    const seed = new NativeWorkerProcess(binary, path.join(process.cwd(), 'natives/native-worker.js'));
    await seed.start();
    try {
        for (const [file, value] of [[source, 'original'], [replacement, 'replacement']]) {
            fs.writeFileSync(file, new Uint8Array());
            await seed.call('open', [file, false]);
            await seed.call('exec', [
                'CREATE TABLE entries (id INTEGER PRIMARY KEY, value TEXT);'
                + `INSERT INTO entries VALUES (1, '${value}');`
                + 'CREATE VIEW entry_view AS SELECT value FROM entries;'
            ]);
            await seed.call('close');
        }
    } finally {
        seed.stop();
    }
    const bundle = await createNativeDatabaseConnection(vscode.Uri.file(process.cwd()));
    t.after(() => {
        bundle.workerMethods[Symbol.dispose]();
        fs.rmSync(directory, { recursive: true, force: true });
    });
    const open = (file = source, readOnly = false) => bundle.establishConnection(vscode.Uri.file(file), 'source.sqlite', readOnly);
    return { directory, source, replacement, bundle, open };
}

/** Windows may enforce the invariant itself by refusing to replace an open file. */
async function replaceOpenFile(t: TestContext, source: string, replacement: string, operations: DatabaseOperations): Promise<boolean> {
    const sourceBytes = fs.readFileSync(source);
    const replacementBytes = fs.readFileSync(replacement);
    try {
        fs.renameSync(replacement, source);
        return true;
    } catch (error) {
        if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
        assert.deepEqual(fs.readFileSync(source), sourceBytes);
        assert.deepEqual(fs.readFileSync(replacement), replacementBytes);
        assert.deepEqual((await operations.executeQuery('SELECT value FROM entries'))[0].rows, [['original']]);
        t.diagnostic('The OS refused atomic replacement of the open native file; both files and the original connection remain intact.');
        return false;
    }
}

it('refuses native reads and view edits after atomic replacement without touching the replacement', async t => {
    const f = await fixture(t); if (!f) return;
    const { databaseOps: operations } = await f.open();
    const view = await operations.getViewDefinition('entry_view');
    const originalIdentity = fs.statSync(f.source, { bigint: true });
    if (!await replaceOpenFile(t, f.source, f.replacement, operations)) return;
    assert.notEqual(fs.statSync(f.source, { bigint: true }).ino, originalIdentity.ino);
    const replacementBytes = fs.readFileSync(f.source);

    await assert.rejects(operations.executeQuery('SELECT value FROM entries'), reloadRequired);
    await assert.rejects(operations.editView('entry_view', 'SELECT upper(value) AS value FROM entries', true, view.sql, view.triggers), reloadRequired);
    await assert.rejects(operations.serializeDatabase(), reloadRequired);
    await assert.rejects(f.bundle.workerMethods.exportDatabase(), reloadRequired);
    assert.deepEqual(fs.readFileSync(f.source), replacementBytes);
});

it('reports Reload Database when Edit View is the first operation after native file replacement', async t => {
    const f = await fixture(t); if (!f) return;
    const { databaseOps: operations } = await f.open();
    const view = await operations.getViewDefinition('entry_view');
    if (!await replaceOpenFile(t, f.source, f.replacement, operations)) return;
    const replacementBytes = fs.readFileSync(f.source);
    await assert.rejects(
        operations.editView('entry_view', 'SELECT upper(value) AS value FROM entries', true, view.sql, view.triggers),
        reloadRequired
    );
    assert.deepEqual(fs.readFileSync(f.source), replacementBytes);
});

for (const boundary of ['open', 'query'] as const) {
    it(`refuses native results when replacement occurs during ${boundary}`, async t => {
        const f = await fixture(t); if (!f) return;
        const opened = boundary === 'query' ? await f.open() : undefined;
        const replacementBytes = fs.readFileSync(f.replacement);
        const originalCall = NativeWorkerProcess.prototype.call;
        let replaced = false, osRefused = false;
        const hook = mock.method(NativeWorkerProcess.prototype, 'call', async function (this: NativeWorkerProcess, ...args: Parameters<typeof originalCall>) {
            const result = await originalCall.apply(this, args);
            if (args[0] === boundary && !replaced && !osRefused) {
                try { fs.renameSync(f.replacement, f.source); replaced = true; }
                catch (error) {
                    if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
                    osRefused = true;
                }
            }
            return result;
        });
        t.after(() => hook.mock.restore());
        const request = opened
            ? opened.databaseOps.executeQuery('SELECT value FROM entries')
            : f.open();
        const outcome = await Promise.resolve(request).then(value => ({ value }), error => ({ error }));
        hook.mock.restore();
        if (osRefused) {
            assert.ok('value' in outcome);
            assert.deepEqual(fs.readFileSync(f.replacement), replacementBytes);
            const operations = opened?.databaseOps ?? (outcome.value as Awaited<ReturnType<typeof f.open>>).databaseOps;
            assert.deepEqual((await operations.executeQuery('SELECT value FROM entries'))[0].rows, [['original']]);
            t.diagnostic(`The OS refused replacement during native ${boundary}; the original connection remains valid.`);
        } else {
            assert.equal(replaced, true);
            assert.ok('error' in outcome, 'native results from the retired inode must not escape their post-operation check');
            assert.match(String(outcome.error), reloadRequired);
            assert.deepEqual(fs.readFileSync(f.source), replacementBytes);
        }
    });
}

it('refuses native access after the open file is renamed away without recreating its path', async t => {
    const f = await fixture(t); if (!f) return;
    const { databaseOps: operations } = await f.open();
    const moved = path.join(f.directory, 'moved.sqlite');
    try { fs.renameSync(f.source, moved); }
    catch (error) {
        if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
        assert.deepEqual((await operations.executeQuery('SELECT value FROM entries'))[0].rows, [['original']]);
        t.diagnostic('The OS refused to rename the open native database.');
        return;
    }
    const movedBytes = fs.readFileSync(moved);
    await assert.rejects(operations.executeQuery('UPDATE entries SET value = ? WHERE id = 1', ['lost write']), reloadRequired);
    assert.equal(fs.existsSync(f.source), false);
    assert.deepEqual(fs.readFileSync(moved), movedBytes);
});

it('refuses a retargeted symlink even when its original native file remains writable', async t => {
    const f = await fixture(t); if (!f) return;
    const alias = path.join(f.directory, 'alias.sqlite');
    try { fs.symlinkSync(f.source, alias); }
    catch (error) {
        if (process.platform !== 'win32' || (error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
        t.diagnostic('The OS refused file symlink creation without privilege.');
        return;
    }
    const { databaseOps: operations } = await f.open(alias);
    const sourceBytes = fs.readFileSync(f.source), replacementBytes = fs.readFileSync(f.replacement);
    fs.unlinkSync(alias);
    fs.symlinkSync(f.replacement, alias);
    await assert.rejects(operations.executeQuery('UPDATE entries SET value = ? WHERE id = 1', ['lost write']), reloadRequired);
    assert.deepEqual(fs.readFileSync(f.source), sourceBytes);
    assert.deepEqual(fs.readFileSync(f.replacement), replacementBytes);
});

it('checks native snapshot callbacks again after a replacement between reads', async t => {
    const f = await fixture(t); if (!f) return;
    const { databaseOps: operations } = await f.open();
    let replaced = false;
    const snapshot = runReadSnapshot(operations, async transaction => {
        assert.deepEqual((await transaction.executeQuery('SELECT value FROM entries'))[0].rows, [['original']]);
        replaced = await replaceOpenFile(t, f.source, f.replacement, transaction);
        return transaction.executeQuery('SELECT value FROM entries');
    });
    const outcome = await snapshot.then(value => ({ value }), error => ({ error }));
    if (replaced) {
        assert.ok('error' in outcome);
        assert.match(String(outcome.error), reloadRequired);
    } else {
        assert.ok('value' in outcome);
        assert.deepEqual(outcome.value[0].rows, [['original']]);
    }
});

it('checks native operations after queue admission when replacement happens behind a snapshot', async t => {
    const f = await fixture(t); if (!f) return;
    const { databaseOps: operations } = await f.open();
    const started = createDeferred<void>(), resume = createDeferred<void>();
    t.after(() => resume.resolve());
    const snapshot = runReadSnapshot(operations, async transaction => {
        assert.deepEqual((await transaction.executeQuery('SELECT value FROM entries'))[0].rows, [['original']]);
        started.resolve();
        await resume.promise;
    });
    const settledSnapshot = snapshot.then(() => undefined, error => error);
    await started.promise;
    const queued = operations.executeQuery('SELECT value FROM entries');
    const settledQueued = queued.then(value => ({ value }), error => ({ error }));
    let replaced = false;
    const replacementBytes = fs.readFileSync(f.replacement);
    try { fs.renameSync(f.replacement, f.source); replaced = true; }
    catch (error) {
        if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
        assert.deepEqual(fs.readFileSync(f.replacement), replacementBytes);
        t.diagnostic('The OS refused atomic replacement while a native snapshot was open.');
    } finally { resume.resolve(); }
    const [snapshotError, result] = await Promise.all([settledSnapshot, settledQueued]);
    if (replaced) {
        assert.match(String(snapshotError), reloadRequired);
        assert.ok('error' in result);
        assert.match(String(result.error), reloadRequired);
    } else {
        assert.equal(snapshotError, undefined);
        assert.ok('value' in result);
        assert.deepEqual(result.value[0].rows, [['original']]);
    }
});

it('refuses native atomic save when the source is replaced after save admission', async t => {
    const f = await fixture(t); if (!f) return;
    const { databaseOps: operations } = await f.open();
    const replacementBytes = fs.readFileSync(f.replacement);
    const originalStat = fs.promises.stat;
    let replaced = false, osRefused = false;
    const statHook = mock.method(fs.promises, 'stat', async (...args: Parameters<typeof fs.promises.stat>) => {
        if (String(args[0]) === `${f.source}-wal` && !replaced && !osRefused) {
            try { fs.renameSync(f.replacement, f.source); replaced = true; }
            catch (error) {
                if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
                osRefused = true;
            }
        }
        return originalStat(...args);
    });
    t.after(() => statHook.mock.restore());
    const outcome = await operations.writeToFile(f.source).then(value => ({ value }), error => ({ error }));
    if (osRefused) {
        assert.ok('value' in outcome);
        assert.deepEqual(fs.readFileSync(f.replacement), replacementBytes);
        assert.deepEqual((await operations.executeQuery('SELECT value FROM entries'))[0].rows, [['original']]);
        t.diagnostic('The OS refused replacement during native save; the source remains authoritative.');
    } else {
        assert.equal(replaced, true);
        assert.ok('error' in outcome, 'a save must not adopt and overwrite a file that replaced its native source');
        assert.match(String(outcome.error), reloadRequired);
        assert.deepEqual(fs.readFileSync(f.source), replacementBytes);
    }
});

it('refuses previously opened native cell sessions and imports after replacement', async t => {
    const f = await fixture(t); if (!f) return;
    const { databaseOps: operations } = await f.open();
    const session = await operations.openCellReadSession!({ table: 'entries', column: 'value', rowId: 1 });
    if (!await replaceOpenFile(t, f.source, f.replacement, operations)) return;
    const replacementBytes = fs.readFileSync(f.source);
    await assert.rejects(operations.readCellChunk!(session.sessionId, 0, 64), reloadRequired);
    await assert.rejects(importRowsAtomically(operations, 'entries', [{ value: 'lost import' }], 1024 * 1024), reloadRequired);
    assert.deepEqual(fs.readFileSync(f.source), replacementBytes);
});

it('keeps same-inode native DML and owned atomic save reopening usable', async t => {
    const f = await fixture(t); if (!f) return;
    const { databaseOps: operations } = await f.open();
    const initialIdentity = fs.statSync(f.source, { bigint: true });
    await operations.executeQuery('UPDATE entries SET value = ? WHERE id = 1', ['edited']);
    assert.equal(fs.statSync(f.source, { bigint: true }).ino, initialIdentity.ino);
    assert.deepEqual((await operations.executeQuery('SELECT value FROM entries'))[0].rows, [['edited']]);
    await operations.writeToFile(f.source);
    await operations.executeQuery('UPDATE entries SET value = ? WHERE id = 1', ['after save']);
    assert.deepEqual((await operations.executeQuery('SELECT value FROM entries'))[0].rows, [['after save']]);
});

it('accepts an external SQLite write that changes size and timestamps without replacing the file', async t => {
    const f = await fixture(t); if (!f) return;
    const { databaseOps: operations } = await f.open();
    const before = fs.statSync(f.source, { bigint: true });
    const writer = new DatabaseSync(f.source);
    try { writer.prepare('UPDATE entries SET value = ? WHERE id = 1').run('external '.repeat(100_000)); }
    finally { writer.close(); }
    const after = fs.statSync(f.source, { bigint: true });
    assert.equal(after.ino, before.ino);
    assert.ok(after.size > before.size);
    assert.deepEqual((await operations.executeQuery('SELECT length(value) FROM entries'))[0].rows, [[900_000]]);
    await operations.executeQuery('UPDATE entries SET value = ? WHERE id = 1', ['still usable']);
    assert.deepEqual((await operations.executeQuery('SELECT value FROM entries'))[0].rows, [['still usable']]);
});

it('keeps an explicitly read-only native connection read-only with identity checks', async t => {
    const f = await fixture(t); if (!f) return;
    const { databaseOps: operations, isReadOnly } = await f.open(f.source, true);
    assert.equal(isReadOnly, true);
    const sourceBytes = fs.readFileSync(f.source);
    assert.deepEqual((await operations.executeQuery('SELECT value FROM entries'))[0].rows, [['original']]);
    await assert.rejects(operations.executeQuery('UPDATE entries SET value = ? WHERE id = 1', ['forbidden']), /readonly|read-only/i);
    assert.deepEqual(fs.readFileSync(f.source), sourceBytes);
});

type Redirect = 'file link' | 'renamed file' | 'folder link';

/** The database's name in a folder of its own, and a file of the same name in another folder. */
function sameNameElsewhere(f: { directory: string; source: string; replacement: string }) {
    const name = path.join(f.directory, 'shared', 'source.sqlite');
    const elsewhere = path.join(f.directory, 'elsewhere', 'source.sqlite');
    for (const [from, to] of [[f.source, name], [f.replacement, elsewhere]]) {
        fs.mkdirSync(path.dirname(to));
        fs.copyFileSync(from, to);
    }
    return { name, elsewhere };
}

/** Point `name` at `elsewhere` and return the function that puts both back. */
function redirectName(name: string, elsewhere: string, form: Redirect): () => void {
    const entry = form === 'folder link' ? path.dirname(name) : name;
    const other = form === 'folder link' ? path.dirname(elsewhere) : elsewhere;
    const aside = `${entry}-aside`;
    fs.renameSync(entry, aside);
    try {
        if (form === 'renamed file') fs.renameSync(other, entry);
        else fs.symlinkSync(other, entry, form === 'folder link' ? 'junction' : 'file');
    } catch (error) {
        fs.renameSync(aside, entry);
        throw error;
    }
    return () => {
        if (form === 'renamed file') fs.renameSync(entry, other);
        else fs.unlinkSync(entry);
        fs.renameSync(aside, entry);
    };
}

/** redirectName around the first worker request `method`. */
function redirectDuring(t: TestContext, method: string, name: string, elsewhere: string, form: Redirect | null) {
    const originalCall = NativeWorkerProcess.prototype.call;
    const state = { redirected: false, osRefused: false, done: false };
    const hook = mock.method(NativeWorkerProcess.prototype, 'call', async function (this: NativeWorkerProcess, ...args: Parameters<typeof originalCall>) {
        if (args[0] !== method || state.done) return originalCall.apply(this, args);
        state.done = true;
        let restore = () => {};
        if (form) {
            try { restore = redirectName(name, elsewhere, form); state.redirected = true; }
            catch (error) {
                if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
                state.osRefused = true;
            }
        }
        try { return await originalCall.apply(this, args); }
        finally { restore(); }
    });
    t.after(() => hook.mock.restore());
    return { state, hook };
}

function storedValue(bytes: Uint8Array, directory: string): unknown {
    const copy = path.join(directory, 'snapshot-copy.sqlite');
    fs.writeFileSync(copy, bytes);
    const reader = new DatabaseSync(copy, { readOnly: true });
    try { return reader.prepare('SELECT value FROM entries').get()?.value; }
    finally { reader.close(); }
}

/**
 * Off Windows the worker opens further connections by the database's bare
 * name from inside the folder it opened the database in, so another folder
 * at the path leaves them on the opened file.
 */
const opensInHeldFolder = (form: Redirect | null) => form === 'folder link' && process.platform !== 'win32';

const renameUndoBlocked = (form: Redirect | null) => process.platform === 'win32' && form === 'renamed file'
    && 'Windows refuses to rename a file another process has open';

for (const form of ['file link', 'renamed file', 'folder link', null] as const) {
    const label = form ?? 'name left in place';
    it(`opens a native database only on the file its name was admitted as (${label})`, { skip: renameUndoBlocked(form) }, async t => {
        const f = await fixture(t); if (!f) return;
        const { name, elsewhere } = sameNameElsewhere(f);
        const nameBytes = fs.readFileSync(name), elsewhereBytes = fs.readFileSync(elsewhere);
        const { state, hook } = redirectDuring(t, 'open', name, elsewhere, form);
        const outcome = await Promise.resolve(f.open(name)).then(value => ({ value }), error => ({ error }));
        hook.mock.restore();
        assert.equal(state.done, true);
        if (state.osRefused) {
            t.diagnostic(`The OS refused the ${form} without privilege.`);
            return;
        }
        assert.deepEqual(fs.readFileSync(name), nameBytes);
        assert.deepEqual(fs.readFileSync(elsewhere), elsewhereBytes);
        if (form) {
            assert.ok('error' in outcome, 'the open must not be admitted');
            assert.match(String(outcome.error), reloadRequired);
        } else {
            assert.ok('value' in outcome, String((outcome as { error?: unknown }).error));
            assert.deepEqual((await outcome.value.databaseOps.executeQuery('SELECT value FROM entries'))[0].rows, [['original']]);
        }
    });

    it(`keeps the native second connection on the opened file (${label})`, { skip: renameUndoBlocked(form) }, async t => {
        const f = await fixture(t); if (!f) return;
        const { name, elsewhere } = sameNameElsewhere(f);
        const { databaseOps: operations } = await f.open(name);
        const { state, hook } = redirectDuring(t, 'setJournalMode', name, elsewhere, form);
        await operations.setPragma('journal_mode', 'delete');
        hook.mock.restore();
        if (state.osRefused) {
            t.diagnostic(`The OS refused the ${form} while the database was open.`);
            return;
        }
        assert.equal(state.redirected, form !== null);
        const snapshot = await f.bundle.workerMethods.exportDatabase().then(value => ({ value }), error => ({ error }));
        if (form && !opensInHeldFolder(form)) {
            assert.ok('error' in snapshot, `the snapshot must be refused: ${'value' in snapshot ? storedValue(snapshot.value, f.directory) : ''}`);
            assert.match(String(snapshot.error), /snapshots are unavailable/);
        } else {
            assert.ok('value' in snapshot, String((snapshot as { error?: unknown }).error));
            assert.equal(storedValue(snapshot.value, f.directory), 'original');
        }
        assert.deepEqual((await operations.executeQuery('SELECT value FROM entries'))[0].rows, [['original']]);
    });

    it(`opens native cell read sessions only on the opened file (${label})`, { skip: renameUndoBlocked(form) }, async t => {
        const f = await fixture(t); if (!f) return;
        const { name, elsewhere } = sameNameElsewhere(f);
        const { databaseOps: operations } = await f.open(name);
        const { state, hook } = redirectDuring(t, 'openCellReadSession', name, elsewhere, form);
        const session = await operations.openCellReadSession({ table: 'entries', column: 'value', rowId: 1 })
            .then(value => ({ value }), error => ({ error }));
        hook.mock.restore();
        if (state.osRefused) {
            t.diagnostic(`The OS refused the ${form} while the database was open.`);
            return;
        }
        if (form && !opensInHeldFolder(form)) {
            assert.ok('error' in session, 'the cell read session must be refused');
            assert.match(String(session.error), /database file changed/);
        } else {
            assert.ok('value' in session, String((session as { error?: unknown }).error));
            const chunk = await operations.readCellChunk(session.value.sessionId, 0, 64);
            assert.equal(Buffer.from(chunk.bytes).toString(), 'original');
            await operations.closeCellReadSession(session.value.sessionId);
        }
        assert.deepEqual((await operations.executeQuery('SELECT value FROM entries'))[0].rows, [['original']]);
    });
}

/** The bundled runtime's binary and library for this platform. */
function bundledNative() {
    const directory = process.platform === 'darwin'
        ? process.arch === 'arm64' ? 'aarch64-macos' : 'x86_64-macos'
        : process.platform === 'linux'
            ? process.arch === 'arm64' ? 'aarch64-linux-gnu' : 'x86_64-linux-gnu'
            : 'x86_64-windows';
    const natives = path.join(process.cwd(), 'natives', directory);
    return {
        binary: path.join(natives, process.platform === 'win32' ? 'tjs.exe' : 'tjs'),
        library: path.join(natives, `query-plan.${process.platform === 'darwin' ? 'dylib' : process.platform === 'win32' ? 'dll' : 'so'}`)
    };
}

it('reports the device and inode of the file a native connection opened, through a link too', async t => {
    const f = await fixture(t); if (!f) return;
    const { binary, library } = bundledNative();
    const { name, elsewhere } = sameNameElsewhere(f);
    const link = path.join(f.directory, 'link.sqlite');
    let linked = true;
    try { fs.symlinkSync(elsewhere, link); }
    catch (error) {
        if (process.platform !== 'win32' || (error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
        linked = false;
        t.diagnostic('The OS refused file symlink creation without privilege.');
    }
    const workers: NativeWorkerProcess[] = [];
    const startWorker = async () => {
        const worker = new NativeWorkerProcess(binary, path.join(process.cwd(), 'natives/native-worker.js'));
        workers.push(worker);
        await worker.start();
        return worker;
    };
    const identity = (file: string) => {
        const stats = fs.statSync(file, { bigint: true });
        return `${BigInt.asUintN(64, stats.dev)}:${BigInt.asUintN(64, stats.ino)}`;
    };
    try {
        const worker = await startWorker();
        const opens: [string, string][] = [[name, name], ...(linked ? [[link, elsewhere] as [string, string]] : [])];
        for (const [opened, file] of opens) {
            if (process.platform === 'win32' && opened === link) {
                // Windows: the runtime opens a database only by its own path, never through a link.
                await assert.rejects(worker.call('open', [opened, true, 0, library]), reloadRequired);
                continue;
            }
            const result = await worker.call<{ file?: unknown }>('open', [opened, true, 0, library]);
            assert.equal(result.file, identity(file));
        }
        // Control: a worker without its runtime library reports no file; on Windows it opens nothing.
        const missing = path.join(f.directory, 'missing-library');
        if (process.platform === 'win32') {
            await assert.rejects((await startWorker()).call('open', [name, true, 0, missing]), /opens no database on Windows without its runtime library/);
        } else {
            const unchecked = await (await startWorker()).call<Record<string, unknown>>('open', [name, true, 0, missing]);
            assert.equal(unchecked.success, true);
            assert.equal('file' in unchecked, false);
        }
    } finally {
        // Before the fixture removes its folder, which Windows refuses while a worker has a file in it open.
        for (const worker of workers) worker.stop();
    }
});
