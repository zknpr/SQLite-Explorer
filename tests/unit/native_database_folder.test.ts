import './vscode_mock_setup';

import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { it, type TestContext } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import * as vscode from 'vscode';
import { createNativeDatabaseConnection, NativeWorkerProcess, nativeRequestsWrittenByV8 } from '../../src/nativeWorker';
import { encodeNativeRequest } from '../../src/nativeRequestFormat';
import { privateGroupsForRuntime } from '../../src/folderAccess';
import { writePagedWritableOverlayToFile } from '../../src/pagedWritableSave';
import { binary, freshImage, noRuntime, posixOnly, save, tablesOf, withRuntime } from './helpers/save-lock';

/**
 * The native worker and the save-lock runtime open a database by its bare
 * name from inside its folder, held as their working folder, and the runtime
 * library's VFS opens a name in that folder's path by its bare name: SQLite
 * then finds the files it keeps beside the database (journal, log, log index)
 * in the folder the database was opened in, whatever folder its path leads
 * to later.
 */

const root = path.resolve(__dirname, '..', '..');
const library = binary ? path.join(path.dirname(binary), fs.readdirSync(path.dirname(binary)).find(name => name.startsWith('query-plan.')) ?? 'none') : '';
const skip = posixOnly || noRuntime;

/** A database at `file` holding one row, 'own value', with 4096-byte pages. */
function makeDatabase(file: string): void {
    const db = new DatabaseSync(file);
    db.exec("PRAGMA page_size = 4096; CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO items VALUES (1, 'own value')");
    db.close();
    fs.chmodSync(file, 0o600);
}

/**
 * The journal of an unfinished transaction of another database whose row
 * reads 'other value', with 4096-byte pages: a database whose row reads that
 * after an open shows which journal SQLite recovered.
 */
function otherDatabasesJournal(directory: string): Buffer {
    const file = path.join(directory, 'other.db');
    const db = new DatabaseSync(file);
    db.exec("PRAGMA page_size = 4096; CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO items VALUES (1, 'other value')");
    db.exec("PRAGMA synchronous = OFF; BEGIN; UPDATE items SET name = 'x'; CREATE TABLE pad (a)");
    const journal = fs.readFileSync(`${file}-journal`);
    db.exec('ROLLBACK');
    db.close();
    fs.rmSync(file);
    return journal;
}

const valueIn = (file: string): string => {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
        return (db.prepare('SELECT name FROM items WHERE id = 1').get() as { name: string }).name;
    } finally {
        db.close();
    }
};

/**
 * A folder holding the database 'items.db', and a way to put another folder
 * at its path: the other folder holds another name of the
 * same file and, when given, `beside` as its journal (another name of that
 * file, or a copy of it). The database's own folder then stays at `moved`.
 */
function scene(t: TestContext) {
    const directory = fs.realpathSync(fs.mkdtempSync(path.join(fs.realpathSync(require('node:os').tmpdir()), 'sqlite-explorer-folder-')));
    t.after(() => fs.promises.rm(directory, { recursive: true, force: true }));
    const folder = path.join(directory, 'opened');
    fs.mkdirSync(folder);
    const file = path.join(folder, 'items.db');
    makeDatabase(file);
    const moved = path.join(directory, 'moved');
    const putAnotherFolder = (beside?: string, sameFile = true) => {
        const other = path.join(directory, 'other');
        fs.mkdirSync(other);
        fs.linkSync(file, path.join(other, 'items.db'));
        if (beside) (sameFile ? fs.linkSync : fs.copyFileSync)(beside, path.join(other, 'items.db-journal'));
        fs.renameSync(folder, moved);
        fs.renameSync(other, folder);
    };
    return { directory, folder, file, moved, putAnotherFolder, ownFile: path.join(moved, 'items.db') };
}

async function nativeConnection(t: TestContext, file: string) {
    const bundle = await createNativeDatabaseConnection(vscode.Uri.file(root));
    t.after(() => bundle.workerMethods[Symbol.dispose]());
    return (await bundle.establishConnection(vscode.Uri.file(file), 'items.db', false)).databaseOps;
}

it('reads the folder the database was opened in while another folder is at its path', { skip }, async (t) => {
    const s = scene(t);
    const journal = path.join(s.directory, 'journal');
    fs.writeFileSync(journal, otherDatabasesJournal(s.directory));
    const operations = await nativeConnection(t, s.file);
    s.putAnotherFolder(journal, false);
    assert.deepEqual((await operations.executeQuery('SELECT name FROM items WHERE id = 1'))[0].rows, [['own value']]);
    assert.equal(valueIn(s.ownFile), 'own value');
    assert.deepEqual(fs.readFileSync(journal), fs.readFileSync(path.join(s.folder, 'items.db-journal')));
});

it('keeps an edit\'s journal in the folder the database was opened in while another folder is at its path', { skip }, async (t) => {
    const s = scene(t);
    const kept = path.join(s.directory, 'kept');
    fs.writeFileSync(kept, '');
    const operations = await nativeConnection(t, s.file);
    s.putAnotherFolder(kept);
    await operations.executeQuery("UPDATE items SET name = 'edited' WHERE id = 1");
    assert.equal(fs.statSync(kept).size, 0);
    assert.equal(valueIn(s.ownFile), 'edited');
    assert.deepEqual(fs.readdirSync(s.moved), ['items.db']);
});

it('reads and keeps the log of a database in write-ahead mode in the folder it was opened in while another folder is at its path', { skip }, async (t) => {
    const s = scene(t);
    const db = new DatabaseSync(s.file);
    db.exec('PRAGMA journal_mode = WAL');
    db.close();
    const operations = await nativeConnection(t, s.file);
    await operations.executeQuery("UPDATE items SET name = 'edited' WHERE id = 1");
    // The database's own log with 'theirs' where it holds 'edited': read in
    // its place, the row would read 'theirs'.
    const own = fs.readFileSync(`${s.file}-wal`);
    const other = Buffer.from(own);
    for (let at = other.indexOf('edited'); at >= 0; at = other.indexOf('edited', at + 1)) other.write('theirs', at);
    assert.notDeepEqual(other, own);
    s.putAnotherFolder();
    const atPath = path.join(s.folder, 'items.db-wal');
    fs.writeFileSync(atPath, other);
    const session = await operations.openCellReadSession!({ table: 'items', column: 'name', rowId: 1 });
    try {
        assert.equal(Buffer.from((await operations.readCellChunk!(session.sessionId, 0, 64)).bytes).toString(), 'edited');
    } finally {
        await operations.closeCellReadSession!(session.sessionId);
    }
    await operations.executeQuery("UPDATE items SET name = 'second' WHERE id = 1");
    assert.deepEqual(fs.readFileSync(atPath), other);
    assert.deepEqual(fs.readdirSync(s.folder).sort(), ['items.db', 'items.db-wal']);
    assert.deepEqual(fs.readdirSync(s.moved).sort(), ['items.db', 'items.db-shm', 'items.db-wal']);
    assert.deepEqual((await operations.executeQuery('SELECT name FROM items WHERE id = 1'))[0].rows, [['second']]);
});

for (const moved of [false, true]) {
    it(`recovers a journal beside the database in the folder it was opened in, as SQLite does${moved ? ', while another folder is at its path' : ''}`, { skip }, async (t) => {
        const s = scene(t);
        const operations = await nativeConnection(t, s.file);
        if (moved) s.putAnotherFolder();
        fs.writeFileSync(path.join(moved ? s.moved : s.folder, 'items.db-journal'), otherDatabasesJournal(s.directory));
        assert.deepEqual((await operations.executeQuery('SELECT name FROM items WHERE id = 1'))[0].rows, [['other value']]);
        assert.equal(valueIn(path.join(moved ? s.moved : s.folder, 'items.db')), 'other value');
    });
}

/** The working folder of the process `pid`. */
function workingFolderOf(pid: number): string {
    if (process.platform === 'linux') return fs.realpathSync(`/proc/${pid}/cwd`);
    const listed = childProcess.execFileSync('/usr/sbin/lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], { encoding: 'utf8' });
    return listed.split('\n').find(line => line.startsWith('n'))!.slice(1);
}

/** Runs `before` right before the host sends the worker `method`, once; the methods sent are counted. */
function beforeTheWorkerIsSent(t: TestContext, method: string, before: () => void): { sent: string[] } {
    const call = NativeWorkerProcess.prototype.call;
    const sent: string[] = [];
    let done = false;
    NativeWorkerProcess.prototype.call = function (this: NativeWorkerProcess, name: string, ...rest: unknown[]) {
        sent.push(name);
        if (name === method && !done) {
            done = true;
            before();
        }
        return (call as (...args: unknown[]) => unknown).call(this, name, ...rest);
    } as typeof call;
    t.after(() => { NativeWorkerProcess.prototype.call = call; });
    return { sent };
}

it('refuses the open in the worker where the folder at the path is no longer the one the host checked', { skip }, async (t) => {
    const s = scene(t);
    beforeTheWorkerIsSent(t, 'open', () => s.putAnotherFolder());
    await assert.rejects(nativeConnection(t, s.file), /in a folder that changed while it was being opened; nothing was opened/);
});

it('sends the worker no open where the host\'s looks at the path find different folders', { skip }, async (t) => {
    const s = scene(t);
    const files = require('node:fs') as typeof fs;
    const openSync = files.openSync;
    let moved = false;
    // Runs while the host looks at the files beside the database.
    files.openSync = function (this: unknown, name: fs.PathLike, ...rest: unknown[]) {
        if (!moved && name === `${s.file}-journal`) {
            moved = true;
            s.putAnotherFolder();
        }
        return (openSync as (...args: unknown[]) => number).call(this, name, ...rest);
    } as typeof openSync;
    t.after(() => { files.openSync = openSync; });
    const { sent } = beforeTheWorkerIsSent(t, 'open', () => undefined);
    await assert.rejects(nativeConnection(t, s.file));
    assert.equal(moved, true);
    assert.equal(sent.includes('open'), false);
});

it('opens the database where its folder is the one the host checked', { skip }, async (t) => {
    const s = scene(t);
    const { sent } = beforeTheWorkerIsSent(t, 'open', () => undefined);
    const operations = await nativeConnection(t, s.file);
    assert.equal(sent.filter(name => name === 'open').length, 1);
    assert.deepEqual((await operations.executeQuery('SELECT name FROM items WHERE id = 1'))[0].rows, [['own value']]);
});

it('gives the worker at the open the accounts whose group is theirs alone, as a plain array of numbers this extension writes itself', { skip }, async (t) => {
    const s = scene(t);
    const call = NativeWorkerProcess.prototype.call;
    let given: unknown[] | undefined;
    NativeWorkerProcess.prototype.call = function (this: NativeWorkerProcess, name: string, ...rest: unknown[]) {
        if (name === 'open') given = rest[0] as unknown[];
        return (call as (...args: unknown[]) => unknown).call(this, name, ...rest);
    } as typeof call;
    t.after(() => { NativeWorkerProcess.prototype.call = call; });
    const leftToV8 = nativeRequestsWrittenByV8.count;
    await nativeConnection(t, s.file);
    assert.ok(given);
    const groups = given[6];
    assert.ok(Array.isArray(groups) && Object.getPrototypeOf(groups) === Array.prototype, String(groups));
    assert.deepEqual(groups, privateGroupsForRuntime(fs));
    if (process.platform !== 'linux') assert.deepEqual(groups, []);
    assert.notEqual(encodeNativeRequest({ id: 1, method: 'open', args: given, timeoutMs: 30000 }), undefined);
    assert.equal(nativeRequestsWrittenByV8.count, leftToV8, 'no request was left to V8');
});

it('refuses at the open a journal under another file\'s name where other accounts can add files to the folder, with or without the runtime library', { skip }, async (t) => {
    const s = scene(t);
    const worker = new NativeWorkerProcess(binary!, path.join(root, 'natives', 'native-worker.js'));
    await worker.start();
    t.after(() => worker.stop());
    const other = path.join(s.folder, 'notes.bin');
    fs.writeFileSync(other, 'n'.repeat(100));
    fs.linkSync(other, `${s.file}-journal`);
    const held = fs.statSync(s.folder);
    fs.chmodSync(s.folder, 0o777);
    try {
        for (const withLibrary of [library, undefined]) {
            await assert.rejects(worker.call('open', [s.file, false, 0, withLibrary, `${held.dev}:${held.ino}`]), /it is also the name of another file, in a folder where other accounts can add files/);
        }
    } finally {
        fs.chmodSync(s.folder, 0o700);
    }
    assert.equal(fs.readFileSync(other, 'utf8'), 'n'.repeat(100));
    await worker.call('open', [s.file, false, 0, library, `${held.dev}:${held.ino}`]);
});

it('leaves the database\'s folder when it closes the database or opens one in memory', { skip }, async (t) => {
    const s = scene(t);
    const worker = new NativeWorkerProcess(binary!, path.join(root, 'natives', 'native-worker.js'));
    await worker.start();
    t.after(() => worker.stop());
    const pid = (worker as unknown as { process: { pid: number } }).process.pid;
    const before = workingFolderOf(pid);
    assert.notEqual(before, s.folder);
    const held = fs.statSync(s.folder);
    for (const leaving of ['close', 'openMemory']) {
        await worker.call('open', [s.file, false, 0, library, `${held.dev}:${held.ino}`]);
        assert.equal(workingFolderOf(pid), s.folder);
        await worker.call(leaving, []);
        assert.equal(workingFolderOf(pid), before, leaving);
    }
});

it('opens nothing where the folder at the path is not the one the host checked', { skip }, async (t) => {
    const s = scene(t);
    const worker = new NativeWorkerProcess(binary!, path.join(root, 'natives', 'native-worker.js'));
    await worker.start();
    t.after(() => worker.stop());
    const held = fs.statSync(s.folder);
    await assert.rejects(worker.call('open', [s.file, false, 0, library, `${held.dev}:${held.ino + 1}`]), /in a folder that changed while it was being opened; nothing was opened/);
    await assert.rejects(worker.call('query', ['SELECT 1']), /not open/i);
    const opened = await worker.call<{ folder?: string }>('open', [s.file, false, 0, library, `${held.dev}:${held.ino}`]);
    assert.equal(opened?.folder, `${held.dev}:${held.ino}`);
});

/** Runs natives/write-lock.js with `request`; `between` runs after its open, before `step`. */
async function lockRuntime(request: object, step: 'lock' | 'copy', between: () => void) {
    const child = childProcess.spawn(binary!, ['run', path.join(root, 'natives', 'write-lock.js')], { stdio: ['pipe', 'pipe', 'inherit'] });
    const answers: Array<Record<string, unknown>> = [];
    let pending = '';
    const ended = new Promise<void>(resolve => child.on('close', () => resolve()));
    child.stdout.on('data', (chunk: Buffer) => {
        pending += chunk;
        for (let end; (end = pending.indexOf('\n')) !== -1;) {
            const answer = JSON.parse(pending.slice(0, end));
            pending = pending.slice(end + 1);
            answers.push(answer);
            if (answer.started) child.stdin.write(JSON.stringify({ library, ...request }) + '\n');
            else if ('opened' in answer) { between(); child.stdin.write(step + '\n'); }
            else if (answer.locked) child.stdin.write('release\n');
            else child.stdin.end();
        }
    });
    await ended;
    return answers;
}

it('has the save lock read the folder the database was opened in while another folder is at its path', { skip }, async (t) => {
    const s = scene(t);
    const journal = path.join(s.directory, 'journal');
    fs.writeFileSync(journal, otherDatabasesJournal(s.directory));
    const answers = await lockRuntime({ path: s.file }, 'lock', () => s.putAnotherFolder(journal));
    assert.ok(answers.some(answer => answer.locked), JSON.stringify(answers));
    assert.equal(valueIn(s.ownFile), 'own value');
});

it('has the runtime keep a copy\'s journal in the folder the database was opened in while another folder is at its path', { skip }, async (t) => {
    const s = scene(t);
    const kept = path.join(s.directory, 'kept');
    fs.writeFileSync(kept, '');
    const source = path.join(s.directory, 'source.db');
    makeDatabase(source);
    const db = new DatabaseSync(source);
    db.exec("UPDATE items SET name = 'copied'");
    db.close();
    const answers = await lockRuntime({ path: s.file, copy: source }, 'copy', () => s.putAnotherFolder(kept));
    assert.ok(answers.some(answer => answer.copied), JSON.stringify(answers));
    assert.equal(fs.statSync(kept).size, 0);
    assert.equal(valueIn(s.ownFile), 'copied');
});

it('has the save lock refuse a folder that is not the one the save expected', { skip }, async (t) => {
    const s = scene(t);
    const held = fs.statSync(s.folder);
    const refused = await lockRuntime({ path: s.file, folder: `${held.dev}:${held.ino + 1}` }, 'lock', () => {});
    assert.match(String(refused.at(-1)?.error), /no longer the one the save expected/);
    const answers = await lockRuntime({ path: s.file, folder: `${held.dev}:${held.ino}` }, 'lock', () => {});
    assert.equal(answers.find(answer => 'opened' in answer)?.folder, `${held.dev}:${held.ino}`);
    assert.ok(answers.some(answer => answer.locked));
});

/** An error's message and those of its causes. */
const messagesOf = (error: unknown): string => {
    const all: string[] = [];
    for (let at = error as { message?: unknown; cause?: unknown; errors?: unknown[] } | undefined, depth = 0; at && depth < 8; at = at.cause as typeof at, depth++) {
        all.push(String(at.message ?? at));
        for (const inner of at.errors ?? []) all.push(messagesOf(inner));
    }
    return all.join('\n');
};

/** Runs `run` once, right before the runtime is started for a save's lock. */
function rightBeforeTheLock(run: () => void): () => void {
    const spawn = childProcess.spawn;
    let done = false;
    childProcess.spawn = ((command: string, args: readonly string[], ...rest: unknown[]) => {
        if (!done && args?.some(arg => String(arg).endsWith('write-lock.js'))) {
            done = true;
            run();
        }
        return (spawn as (...all: unknown[]) => childProcess.ChildProcess)(command, args, ...rest);
    }) as typeof childProcess.spawn;
    return () => { childProcess.spawn = spawn; };
}

/** A paged Save As of the database at `base` onto the existing file at `target`. */
function pagedSaveAs(base: string, target: string): Promise<unknown> {
    const stats = fs.statSync(base, { bigint: true });
    return writePagedWritableOverlayToFile(fs, base, target, {
        chunkSize: 4096,
        logicalSize: Number(stats.size),
        baseLimit: Number(stats.size),
        dirtyBytes: 0,
        runs: [],
        baseIdentity: { dev: stats.dev, ino: stats.ino, size: stats.size, mtimeNs: stats.mtimeNs, mode: stats.mode }
    });
}

for (const kind of ['save', 'paged Save As'] as const) {
    for (const replaced of [true, false]) {
        const name = replaced
            ? `refuses a ${kind} through the runtime's lock, and leaves the file as it was, where another folder is put at its path before the lock`
            : `makes a ${kind} through the runtime's lock in the folder the save resolved`;
        it(name, { skip }, async (t) => {
            const s = scene(t);
            const journal = path.join(s.directory, 'journal');
            fs.writeFileSync(journal, otherDatabasesJournal(s.directory));
            const base = path.join(s.directory, 'base.db');
            fs.writeFileSync(base, freshImage(s.directory));
            const restore = rightBeforeTheLock(() => { if (replaced) s.putAnotherFolder(journal, false); });
            let outcome: unknown;
            try {
                outcome = await withRuntime(() => (kind === 'save' ? save(s.file, fs.readFileSync(base)) : pagedSaveAs(base, s.file)))
                    .then(() => 'saved', (error: unknown) => error);
            } finally {
                restore();
            }
            if (replaced) {
                assert.equal(valueIn(s.ownFile), 'own value');
                assert.deepEqual(fs.readFileSync(path.join(s.folder, 'items.db-journal')), fs.readFileSync(journal));
                assert.match(messagesOf(outcome), /changed/i);
                if (kind === 'save') {
                    // The save's copy is removed from the folder it was made in, which has moved, and nothing is removed by a path that leads elsewhere.
                    const said = messagesOf(outcome);
                    assert.ok(!said.includes('cleanup also failed'), said);
                    assert.deepEqual(fs.readdirSync(s.moved).filter(name => name.startsWith('.items.db.')), []);
                }
            } else {
                assert.equal(outcome, 'saved', String((outcome as Error)?.stack ?? outcome));
                assert.equal(tablesOf(s.file), 'fresh');
            }
        });
    }
}
