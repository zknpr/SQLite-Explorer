import './vscode_mock_setup';

import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { it, type TestContext } from 'node:test';
import * as vscode from 'vscode';
import { createNativeDatabaseConnection, NativeWorkerProcess } from '../../src/nativeWorker';
import { onDiskImage } from './helpers/access-entries';

// A native save's copy beside its destination: the directory made for it
// replaced by another at its path, with the real runtime and library
// (natives/).
const MARKER = 'snapshot-marker-6f1d';

async function fixture(t: TestContext) {
    const platformDirectory = process.platform === 'darwin'
        ? process.arch === 'arm64' ? 'aarch64-macos' : 'x86_64-macos'
        : process.platform === 'linux'
            ? process.arch === 'arm64' ? 'aarch64-linux-gnu' : 'x86_64-linux-gnu'
            : 'x86_64-windows';
    const binary = path.join(process.cwd(), 'natives', platformDirectory, process.platform === 'win32' ? 'tjs.exe' : 'tjs');
    if (process.platform === 'win32' || !fs.existsSync(binary)) {
        t.skip('Bundled native runtime for POSIX is unavailable on this platform');
        return;
    }
    // Under the temporary folder, so that the route a save takes does not
    // depend on the checkout's folders.
    const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'native-save-output-')));
    const source = path.join(directory, 'source.sqlite');
    const out = path.join(directory, 'out');
    fs.mkdirSync(out, 0o700);
    const seed = new NativeWorkerProcess(binary, path.join(process.cwd(), 'natives/native-worker.js'));
    await seed.start();
    try {
        fs.writeFileSync(source, new Uint8Array());
        await seed.call('open', [source, false]);
        await seed.call('exec', [`CREATE TABLE entries (id INTEGER PRIMARY KEY, value TEXT); INSERT INTO entries VALUES (1, '${MARKER}');`]);
        await seed.call('close');
    } finally {
        seed.stop();
    }
    const bundle = await createNativeDatabaseConnection(vscode.Uri.file(process.cwd()));
    t.after(() => {
        bundle.workerMethods[Symbol.dispose]();
        fs.rmSync(directory, { recursive: true, force: true });
    });
    const { databaseOps } = await bundle.establishConnection(vscode.Uri.file(source), 'source.sqlite', false);
    return { directory, out, operations: databaseOps };
}

/** Every file under `folder` whose bytes hold the marker. */
function holdingMarker(folder: string): string[] {
    const found: string[] = [];
    for (const entry of fs.readdirSync(folder, { withFileTypes: true, recursive: true })) {
        const file = path.join(entry.parentPath, entry.name);
        if (entry.isFile() && fs.readFileSync(file).includes(MARKER)) found.push(file);
    }
    return found;
}

/** Runs `replace` with the snapshot's path right before the worker is asked to write it. */
function beforeSnapshot(t: TestContext, replace: (snapshotPath: string) => void): void {
    const original = NativeWorkerProcess.prototype.call;
    t.mock.method(NativeWorkerProcess.prototype, 'call', function (this: NativeWorkerProcess, method: string, ...rest: unknown[]) {
        if (method === 'vacuumInto') replace((rest[0] as unknown[])[0] as string);
        return (original as (...args: unknown[]) => unknown).call(this, method, ...rest);
    });
}

it('writes nothing of a native save into a directory other than the one made for its copy', async t => {
    const f = await fixture(t); if (!f) return;
    const target = path.join(f.out, 'saved.sqlite');
    let taken: string | undefined;
    beforeSnapshot(t, snapshotPath => {
        const made = path.dirname(snapshotPath);
        taken = made;
        fs.renameSync(made, `${made}-moved`);
        fs.mkdirSync(made, 0o700);
    });
    await assert.rejects(f.operations.writeToFile(target));
    assert.ok(taken, 'the worker was asked for a snapshot');
    assert.deepEqual(holdingMarker(taken!), [], 'nothing of the database in the other directory at the path');
    assert.equal(fs.existsSync(target), false);
});

it('saves a native copy beside its destination with the mode SQLite gives a new file', async t => {
    const f = await fixture(t); if (!f) return;
    const target = path.join(f.out, 'saved.sqlite');
    await f.operations.writeToFile(target);
    assert.deepEqual(holdingMarker(f.out), [target]);
    const mask = process.umask();
    assert.equal(fs.statSync(target).mode & 0o777, 0o644 & ~mask);
    // Nothing left beside it.
    assert.deepEqual(fs.readdirSync(f.out), ['saved.sqlite']);
});

/**
 * Has a file that is open keep showing the number it had while it was empty, and a time of its last change that
 * its last close moves on, as macOS 15 does on FAT32.
 */
function keepNumbersWhileOpen(t: TestContext): void {
    const shown = new Map<number, bigint>();
    const { fstatSync, closeSync } = fs;
    t.mock.method(fs, 'fstatSync', (fd: number, options?: fs.StatSyncOptions) => {
        const stats = fstatSync(fd, options) as fs.Stats | fs.BigIntStats;
        if (typeof stats.ino !== 'bigint') return stats;
        if (stats.ino < 0n) shown.set(fd, stats.ino);
        const number = shown.get(fd);
        return number === undefined ? stats : Object.assign(stats, { ino: number, mtimeNs: (stats as fs.BigIntStats).mtimeNs - 2_000_000_000n });
    });
    t.mock.method(fs, 'closeSync', (fd: number) => {
        shown.delete(fd);
        closeSync(fd);
    });
}

it('takes a file of another number for its copy on no volume that keeps permissions', { skip: process.platform !== 'darwin' && 'macOS volumes' }, async t => {
    const f = await fixture(t); if (!f) return;
    let copy: bigint | undefined;
    beforeSnapshot(t, snapshotPath => { copy = fs.lstatSync(snapshotPath, { bigint: true }).ino; });
    const { fstatSync } = fs;
    let shown = false;
    t.mock.method(fs, 'fstatSync', (fd: number, options?: fs.StatSyncOptions) => {
        const stats = fstatSync(fd, options) as fs.Stats | fs.BigIntStats;
        if (shown || typeof stats.ino !== 'bigint' || stats.ino !== copy || !stats.size) return stats;
        shown = true;
        return Object.assign(stats, { ino: -stats.ino });
    });
    const target = path.join(f.out, 'saved.sqlite');
    await assert.rejects(f.operations.writeToFile(target), /was replaced while it was in use/);
    assert.ok(shown, 'the copy was looked at once it was written');
    assert.deepEqual(fs.readdirSync(f.out), []);
});

// These volumes give a file another number once something is written to it.
for (const [kind, whileOpen] of [['ExFAT', false], ['MS-DOS FAT32', false], ['MS-DOS FAT32', true]] as const) {
    it(`saves a native copy to a new file and over a file on ${kind}${whileOpen ? ', where a file keeps its number while it is open' : ''}`, { skip: process.platform !== 'darwin' && 'macOS volumes' }, async t => {
        const f = await fixture(t); if (!f) return;
        if (whileOpen) keepNumbersWhileOpen(t);
        // Beside what the system itself keeps there for a file's attributes.
        const names = (folder: string): string[] => fs.readdirSync(folder).filter(name => !name.startsWith('._'));
        const made = await onDiskImage(kind, undefined, async root => {
            const out = path.join(root, 'out');
            fs.mkdirSync(out);
            const target = path.join(out, 'saved.sqlite');
            await f.operations.writeToFile(target);
            assert.deepEqual(holdingMarker(out), [target]);
            await f.operations.writeToFile(target);
            assert.deepEqual(holdingMarker(out), [target]);
            assert.deepEqual(names(out), ['saved.sqlite']);

            // Another file under the copy's name is still told from it.
            const other = path.join(out, 'other.sqlite');
            beforeSnapshot(t, snapshotPath => {
                fs.renameSync(snapshotPath, path.join(root, 'moved.sqlite'));
                fs.writeFileSync(snapshotPath, 'another file');
            });
            await assert.rejects(f.operations.writeToFile(other), /was replaced while it was in use/);
            assert.equal(fs.existsSync(other), false);
        });
        if (!made) t.skip('hdiutil could not make or attach a disk image');
    });
}
