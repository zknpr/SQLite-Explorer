import './vscode_mock_setup';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { copyHere, writeDatabaseSnapshotAtomically } from '../../src/atomicDatabaseWrite';
import { acquireSqliteWriteLock, writePagedWritableOverlayToFile, holdJournalForCopy } from '../../src/pagedWritableSave';
import { writeDatabase } from './helpers/rollback-journal';
import { freshImage, identity, noRuntime, posixOnly, root, save, saveInto, standIn, tablesOf, withRuntime, withScratch, withoutRuntime } from './helpers/save-lock';
import { withoutChild } from './helpers/save-child';
import { nothingReadsEntries } from './helpers/access-entries';
import { runtimeWriteLock } from '../../src/runtimeWriteLock';
import { TARGET_CHANGED } from '../../src/fileReplacementMetadata';
import { windowsFolderSecurity } from '../../src/windowsFolderAccess';
import { DatabaseSync, backup } from 'node:sqlite';

/**
 * The order of a save's looks at its target and the lock it takes on it:
 * what the save does with what each of them finds.
 */

/**
 * A rollback journal SQLite takes for hot, whose last bytes name \`name\` as
 * the file of a commit across several databases: the name, its length and
 * checksum, and the journal's magic number.
 */
function journalNaming(name: string): Buffer {
    const bytes = Buffer.from(name, 'utf8');
    const record = Buffer.alloc(16);
    record.writeUInt32BE(bytes.length, 0);
    record.writeUInt32BE(bytes.reduce((sum, byte) => (sum + byte) >>> 0, 0), 4);
    Buffer.from([0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7]).copy(record, 8);
    const start = Buffer.alloc(512);
    start[0] = 1;
    return Buffer.concat([start, bytes, record]);
}

/**
 * Has \`journal\` appear at its name during the save,
 * written by the stand-in as one of the save's opens of
 * that name answers.
 */
function appearingRightAfterTheLook(journal: string, bytes: Buffer): { restore(): void; appeared(): boolean } {
    const openSync = fs.openSync;
    let appeared = false;
    fs.openSync = ((file: fs.PathLike, ...rest: unknown[]) => {
        if (!appeared && String(file) === journal) {
            appeared = true;
            fs.writeFileSync(journal, bytes);
            throw Object.assign(new Error(`ENOENT: no such file or directory, open '${journal}'`), { code: 'ENOENT' });
        }
        return (openSync as (...args: unknown[]) => number)(file, ...rest);
    }) as typeof fs.openSync;
    return { restore: () => { fs.openSync = openSync; }, appeared: () => appeared };
}

describe('a save onto an existing database, with a journal beside it', { skip: noRuntime }, () => {
    it('leaves the other files as they were with any journal beside the target', async () => {
        await withScratch(async (directory) => {
            const target = path.join(directory, 'a.db');
            writeDatabase(target);
            const elsewhere = path.join(directory, 'elsewhere');
            fs.mkdirSync(elsewhere);
            const notes = path.join(elsewhere, 'notes.txt');
            fs.writeFileSync(notes, 'notes');
            const journal = `${target}-journal`;
            const timing = appearingRightAfterTheLook(journal, journalNaming(notes));
            let outcome = '';
            try {
                outcome = await withRuntime(() => save(target, freshImage(directory)).then(() => 'saved', (error: Error) => error.message));
            } finally {
                timing.restore();
            }
            assert.equal(timing.appeared(), true);
            // Judged before SQLite reads it, as at the save's first look.
            assert.match(outcome, /holds a transaction that SQLite Explorer does not recover/);
            assert.equal(fs.existsSync(journal), true, 'the journal is left as it appeared');
            assert.equal(fs.readFileSync(notes, 'utf8'), 'notes');
        });
    });

    it('leaves as they were a journal beside the target and the file it names, which lists the journal', async () => {
        await withScratch(async (directory) => {
            const target = path.join(directory, 'a.db');
            writeDatabase(target);
            const journal = `${target}-journal`;
            const listed = path.join(directory, 'a.db-mj0123459AB');
            fs.writeFileSync(listed, `${journal}\0`);
            const timing = appearingRightAfterTheLook(journal, journalNaming(listed));
            let outcome = '';
            try {
                outcome = await withRuntime(() => save(target, freshImage(directory)).then(() => 'saved', (error: Error) => error.message));
            } finally {
                timing.restore();
            }
            assert.equal(timing.appeared(), true);
            assert.match(outcome, /holds a transaction that SQLite Explorer does not recover/);
            assert.equal(fs.existsSync(journal), true);
            assert.equal(fs.existsSync(listed), true);
        });
    });

});

describe('a locked name that leads to something other than a regular file', { skip: noRuntime || posixOnly }, () => {
    it('is refused at once', async () => {
        await withScratch(async (directory) => {
            const given = path.join(directory, 'a.db');
            writeDatabase(given);
            const fifo = path.join(directory, 'b.db');
            childProcess.execFileSync('mkfifo', [fifo]);
            await withRuntime(async () => {
                await assert.rejects(Promise.resolve().then(() => acquireSqliteWriteLock(fifo, identity(given))), /Cannot acquire the exclusive SQLite lock/);
            });
        });
    });
});

/** Settles within `ms`, or fails the test; a FIFO's open that waits is let go after it. */
async function settlesWithin<T>(ms: number, promise: Promise<T>, fifo: string): Promise<PromiseSettledResult<T>> {
    let timer: NodeJS.Timeout | undefined;
    const outcome = await Promise.race([
        Promise.allSettled([promise]).then(([settled]) => settled),
        new Promise<'waiting'>(resolve => { timer = setTimeout(() => resolve('waiting'), ms); })
    ]);
    clearTimeout(timer);
    if (outcome === 'waiting') {
        // An open of the FIFO for reading waits for a writer: give it one.
        fs.closeSync(fs.openSync(fifo, fs.constants.O_RDWR));
        await Promise.allSettled([promise]);
        assert.fail(`The save was still waiting after ${ms} ms`);
    }
    return outcome;
}

describe('a save target that is not a regular file', { skip: posixOnly }, () => {
    it('is refused as a Save As target at once', async () => {
        await withScratch(async (directory) => {
            const fifo = path.join(directory, 'a.db');
            childProcess.execFileSync('mkfifo', [fifo]);
            const outcome = await settlesWithin(3000, save(fifo, freshImage(directory)), fifo);
            assert.equal(outcome.status, 'rejected');
            assert.match(String((outcome as PromiseRejectedResult).reason?.message), /is not a regular file/);
        });
    });

    it('is not read when the resolved target\'s path leads to it', async () => {
        await withScratch(async (directory) => {
            const target = path.join(directory, 'a.db');
            writeDatabase(target);
            const fifo = path.join(directory, 'fifo');
            childProcess.execFileSync('mkfifo', [fifo]);
            let swapped = false;
            const swapping = { ...fs, promises: { ...fs.promises, stat: (async (file: fs.PathLike, options?: fs.StatOptions) => {
                const stats = await fs.promises.stat(file, options as fs.StatOptions & { bigint: true });
                if (!swapped && String(file) === target) {
                    swapped = true;
                    fs.renameSync(fifo, target);
                }
                return stats;
            }) as typeof fs.promises.stat } } as typeof fs;
            const saving = writeDatabaseSnapshotAtomically(swapping, undefined, target, async (candidate) => {
                await fs.promises.writeFile(candidate, freshImage(directory));
            });
            const outcome = await settlesWithin(3000, saving, target);
            assert.equal(swapped, true);
            assert.equal(outcome.status, 'rejected');
            assert.match(String((outcome as PromiseRejectedResult).reason?.message), /Database save target changed during the save; retry\./);
        });
    });

    it('is refused as a paged Save As target at once', async () => {
        await withScratch(async (directory) => {
            const base = path.join(directory, 'base.db');
            writeDatabase(base);
            const fifo = path.join(directory, 'b.db');
            childProcess.execFileSync('mkfifo', [fifo]);
            const stats = fs.statSync(base, { bigint: true });
            const saving = writePagedWritableOverlayToFile(fs, base, fifo, {
                chunkSize: 4096,
                logicalSize: Number(stats.size),
                baseLimit: Number(stats.size),
                dirtyBytes: 0,
                runs: [],
                baseIdentity: { dev: stats.dev, ino: stats.ino, size: stats.size, mtimeNs: stats.mtimeNs, mode: stats.mode }
            });
            const outcome = await settlesWithin(3000, saving, fifo);
            assert.equal(outcome.status, 'rejected');
            assert.match(String((outcome as PromiseRejectedResult).reason?.message), /is not a regular file/);
        });
    });

    it('is not read when the path of a paged Save As target leads to it', async () => {
        await withScratch(async (directory) => {
            const base = path.join(directory, 'base.db');
            const target = path.join(directory, 'b.db');
            writeDatabase(base);
            writeDatabase(target);
            const fifo = path.join(directory, 'fifo');
            childProcess.execFileSync('mkfifo', [fifo]);
            let swapped = false;
            const swapping = { ...fs, promises: { ...fs.promises, lstat: (async (file: fs.PathLike, options?: fs.StatOptions) => {
                const stats = await fs.promises.lstat(file, options as fs.StatOptions & { bigint: true });
                if (!swapped && String(file) === target) {
                    swapped = true;
                    fs.renameSync(fifo, target);
                }
                return stats;
            }) as typeof fs.promises.lstat } } as typeof fs;
            const stats = fs.statSync(base, { bigint: true });
            const saving = writePagedWritableOverlayToFile(swapping, base, target, {
                chunkSize: 4096,
                logicalSize: Number(stats.size),
                baseLimit: Number(stats.size),
                dirtyBytes: 0,
                runs: [],
                baseIdentity: { dev: stats.dev, ino: stats.ino, size: stats.size, mtimeNs: stats.mtimeNs, mode: stats.mode }
            });
            const outcome = await settlesWithin(3000, saving, target);
            assert.equal(swapped, true);
            assert.equal(outcome.status, 'rejected');
            assert.match(String((outcome as PromiseRejectedResult).reason?.message), /Save target changed on disk; retry the save\./);
        });
    });

    it('puts its copy in place without waiting on, or renaming, another account\'s file at the copy\'s name', async () => {
        await withScratch(async (directory) => {
            const copy = path.join(directory, 'copy.db');
            const target = path.join(directory, 'target.db');
            for (const atTheName of ['the copy', 'a FIFO', 'a link to the copy'] as const) {
                fs.rmSync(copy, { force: true });
                fs.rmSync(`${copy}-real`, { force: true });
                fs.writeFileSync(target, 'old');
                fs.writeFileSync(atTheName === 'a link to the copy' ? `${copy}-real` : copy, 'copy');
                const made = fs.statSync(atTheName === 'a link to the copy' ? `${copy}-real` : copy, { bigint: true });
                if (atTheName === 'a FIFO') {
                    // Moved aside, not removed, so that its number stays taken: ext4
                    // gives a file made right after a removal the number of the one removed.
                    fs.renameSync(copy, `${copy}-aside`);
                    childProcess.execFileSync('mkfifo', [copy]);
                }
                if (atTheName === 'a link to the copy') fs.symlinkSync(`${copy}-real`, copy);
                // The rename runs on the thread that calls it, so it runs in a child.
                const script = `try { const r = require(${JSON.stringify(path.join(root, 'src', 'fileReplacementMetadata.ts'))}).renameHoldingCopy(require('node:fs'), ${JSON.stringify(copy)}, ${JSON.stringify(target)}, { dev: ${made.dev}n, ino: ${made.ino}n }); console.log(r === undefined ? 'renamed, no number' : r.ino === ${made.ino}n ? 'renamed, its number' : 'renamed, another number'); } catch (error) { console.log(error.code ?? error.message); }`;
                const child = childProcess.spawn(process.execPath, ['--import', 'tsx', '--eval', script], { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] });
                let said = '';
                child.stdout!.on('data', (chunk: Buffer) => { said += chunk; });
                const exited = new Promise<number | null>(resolve => child.once('close', code => resolve(code)));
                let timer: NodeJS.Timeout | undefined;
                const outcome = await Promise.race([exited, new Promise<'waiting'>(resolve => { timer = setTimeout(() => resolve('waiting'), 10_000); })]);
                clearTimeout(timer);
                if (outcome === 'waiting') {
                    fs.closeSync(fs.openSync(copy, fs.constants.O_RDWR));
                    child.kill();
                    await exited;
                    assert.fail(`${atTheName}: the copy was still being opened after 10 s`);
                }
                if (atTheName === 'the copy') {
                    assert.equal(said.trim(), 'renamed, its number', atTheName);
                    assert.equal(fs.readFileSync(target, 'utf8'), 'copy', atTheName);
                } else {
                    assert.equal(said.trim(), 'ERR_SAVE_COPY_REPLACED', atTheName);
                    assert.equal(fs.readFileSync(target, 'utf8'), 'old', atTheName);
                }
            }
        });
    });

    it('is not opened read-only by SQLite to look at a journal beside it', async () => {
        await withScratch(async (directory) => {
            const fifo = path.join(directory, 'a.db');
            childProcess.execFileSync('mkfifo', [fifo]);
            fs.writeFileSync(`${fifo}-journal`, journalNaming(path.join(directory, 'notes.txt')));
            // The look runs on the thread that calls it, so it runs in a child.
            const script = `try { require(${JSON.stringify(path.join(root, 'src', 'pagedWritableSave.ts'))}).assertJournalRecoverable(${JSON.stringify(fifo)}); console.log('returned'); } catch (error) { console.log(error.code ?? error.message); }`;
            const child = childProcess.spawn(process.execPath, ['--import', 'tsx', '--eval', script], { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] });
            let said = '';
            child.stdout!.on('data', (chunk: Buffer) => { said += chunk; });
            const exited = new Promise<number | null>(resolve => child.once('close', code => resolve(code)));
            let timer: NodeJS.Timeout | undefined;
            const outcome = await Promise.race([exited, new Promise<'waiting'>(resolve => { timer = setTimeout(() => resolve('waiting'), 10_000); })]);
            clearTimeout(timer);
            if (outcome === 'waiting') {
                fs.closeSync(fs.openSync(fifo, fs.constants.O_RDWR));
                child.kill();
                await exited;
                assert.fail('The look at the journal was still waiting after 10 s');
            }
            // The record decides for a file SQLite is not asked about.
            assert.equal(said.trim(), 'ERR_JOURNAL_RECOVERY_REFUSED');
        });
    });
});


/**
 * Runs \`action\` the \`nth\` time a save opens \`journal\`,
 * and has that open find nothing there.
 */
function atLook(journal: string, nth: number, action: () => void): { restore(): void; happened(): boolean } {
    const openSync = fs.openSync;
    let looks = 0;
    fs.openSync = ((file: fs.PathLike, ...rest: unknown[]) => {
        if (String(file) === journal && ++looks === nth) {
            action();
            throw Object.assign(new Error(`ENOENT: no such file or directory, open '${journal}'`), { code: 'ENOENT' });
        }
        return (openSync as (...args: unknown[]) => number)(file, ...rest);
    }) as typeof fs.openSync;
    return { restore: () => { fs.openSync = openSync; }, happened: () => looks >= nth };
}

/** How many times \`run\` has a save open \`journal\`. */
async function looksAt(journal: string, run: () => Promise<unknown>): Promise<number> {
    const openSync = fs.openSync;
    let looks = 0;
    fs.openSync = ((file: fs.PathLike, ...rest: unknown[]) => {
        if (String(file) === journal) looks++;
        return (openSync as (...args: unknown[]) => number)(file, ...rest);
    }) as typeof fs.openSync;
    try {
        await run();
    } finally {
        fs.openSync = openSync;
    }
    return looks;
}

describe('a save that writes into its target, at its last look before the copy', { skip: noRuntime }, () => {
    it('leaves the other files as they were with any journal beside the target it writes into', async () => {
        await withScratch(async (directory) => {
            const target = path.join(directory, 'a.db');
            const journal = `${target}-journal`;
            writeDatabase(target);
            const elsewhere = path.join(directory, 'elsewhere');
            fs.mkdirSync(elsewhere);
            const notes = path.join(elsewhere, 'notes.txt');
            fs.writeFileSync(notes, 'notes');
            await withRuntime(async () => {
                const looks = await looksAt(journal, () => saveInto(target, freshImage(directory)));
                const timing = atLook(journal, looks, () => fs.writeFileSync(journal, journalNaming(notes)));
                let outcome = '';
                try {
                    outcome = await saveInto(target, freshImage(directory)).then(() => 'saved', (error: Error) => error.message);
                } finally {
                    timing.restore();
                }
                assert.equal(timing.happened(), true);
                assert.match(outcome, /holds a transaction that SQLite Explorer does not recover/);
            });
            assert.equal(fs.existsSync(journal), true, 'the journal is left as it appeared');
            assert.equal(fs.readFileSync(notes, 'utf8'), 'notes');
        });
    });

    it('does not write into a file other than the target it resolved', async () => {
        await withScratch(async (directory) => {
            const target = path.join(directory, 'a.db');
            const other = path.join(directory, 'other.db');
            const journal = `${target}-journal`;
            writeDatabase(target);
            writeDatabase(other);
            const before = fs.readFileSync(other);
            let refused: string | undefined;
            await withRuntime(async () => {
                const looks = await looksAt(journal, () => saveInto(target, freshImage(directory)));
                const timing = atLook(journal, looks, () => {
                    try {
                        fs.renameSync(other, target);
                    } catch (error) {
                        refused = (error as NodeJS.ErrnoException).code;
                    }
                });
                try {
                    // Windows does not rename a file onto one that is open: the save holds its target.
                    if (process.platform === 'win32') await saveInto(target, freshImage(directory));
                    else await assert.rejects(saveInto(target, freshImage(directory)));
                } finally {
                    timing.restore();
                }
                assert.equal(timing.happened(), true);
            });
            if (process.platform === 'win32') {
                assert.equal(refused, 'EPERM');
                assert.deepEqual(fs.readFileSync(other), before, 'the other file is as it was');
                return;
            }
            assert.equal(refused, undefined);
            assert.deepEqual(fs.readFileSync(target), before, 'the file under the name is as it was');
        });
    });
});


describe('a save made in the extension host once the runtime has not started', { skip: noRuntime || posixOnly }, () => {
    /** The target, a file elsewhere, and a journal naming that file, kept aside. */
    function setUp(directory: string) {
        const target = path.join(directory, 'a.db');
        writeDatabase(target);
        const elsewhere = path.join(directory, 'elsewhere');
        fs.mkdirSync(elsewhere);
        const notes = path.join(elsewhere, 'notes.txt');
        fs.writeFileSync(notes, 'notes');
        const notesAside = path.join(directory, 'aside');
        fs.writeFileSync(notesAside, journalNaming(notes));
        return { target, notes, notesAside, journal: `${target}-journal` };
    }

    it('leaves the other files as they were with any journal beside the target, where the runtime was tried for the lock', async () => {
        await withScratch(async (directory) => {
            const { target, notes, notesAside, journal } = setUp(directory);
            const silent = standIn(directory, `cp '${notesAside}' '${journal}'\nexit 1`);
            await withRuntime(() => assert.rejects(save(target, freshImage(directory)), /does not recover/), silent);
            assert.equal(fs.readFileSync(notes, 'utf8'), 'notes');
            assert.equal(fs.existsSync(journal), true);
        });
    });

    it('leaves the other files as they were with any journal beside the target, where the runtime was tried for the copy', async () => {
        await withScratch(async (directory) => {
            const { target, notes, notesAside, journal } = setUp(directory);
            const once = path.join(directory, 'once');
            // The lock through the runtime; then, for the copy, a runtime that does not start.
            const lockOnly = standIn(directory, `if [ -e '${once}' ]; then cp '${notesAside}' '${journal}'; exit 1; fi\ntouch '${once}'\nexec "$REAL" "$@"`);
            await withRuntime(() => assert.rejects(saveInto(target, freshImage(directory)), /does not recover/), lockOnly);
            assert.equal(fs.existsSync(once), true);
            assert.equal(fs.readFileSync(notes, 'utf8'), 'notes');
            assert.equal(fs.existsSync(journal), true);
        });
    });
});

describe('a save whose journal name leads to something other than a regular file', { skip: posixOnly }, () => {
    it('is refused at once where the runtime takes the lock, and the file is left as it was', { skip: noRuntime }, async () => {
        await withScratch(async (directory) => {
            const target = path.join(directory, 'a.db');
            writeDatabase(target);
            const before = fs.readFileSync(target);
            const journal = `${target}-journal`;
            childProcess.execFileSync('mkfifo', [journal]);
            const outcome = await settlesWithin(3000, withRuntime(() => save(target, freshImage(directory))), journal);
            assert.equal(outcome.status, 'rejected');
            assert.match(String((outcome as PromiseRejectedResult).reason?.message), /leads to something other than a regular file/);
            assert.deepEqual(fs.readFileSync(target), before);
        });
    });

    it('is refused, naming the journal, where a link is at its name, and what the link leads to is not opened', { skip: noRuntime }, async () => {
        await withScratch(async (directory) => {
            const target = path.join(directory, 'a.db');
            writeDatabase(target);
            const before = fs.readFileSync(target);
            const journal = `${target}-journal`;
            const pipe = path.join(directory, 'elsewhere-pipe');
            childProcess.execFileSync('mkfifo', [pipe]);
            const plain = path.join(directory, 'elsewhere-file');
            fs.writeFileSync(plain, '');
            const opened: string[] = [];
            const openSync = fs.openSync;
            const spy = (...args: Parameters<typeof openSync>) => { opened.push(String(args[0])); return openSync.apply(fs, args); };
            for (const leadsTo of [pipe, plain]) {
                fs.rmSync(journal, { force: true });
                fs.symlinkSync(leadsTo, journal);
                opened.length = 0;
                (fs as { openSync: typeof openSync }).openSync = spy as typeof openSync;
                let outcome: PromiseSettledResult<unknown>;
                try {
                    outcome = await settlesWithin(3000, withRuntime(() => save(target, freshImage(directory))), pipe);
                } finally {
                    (fs as { openSync: typeof openSync }).openSync = openSync;
                }
                assert.deepEqual(opened.filter(at => at === journal || at === leadsTo), [], 'what the link leads to was opened');
                assert.equal(outcome.status, 'rejected');
                assert.match(String((outcome as PromiseRejectedResult).reason?.message), /a\.db-journal', leads to something other than a regular file/);
                assert.deepEqual(fs.readFileSync(target), before);
            }
        });
    });

    it('is refused at once where the runtime\'s look at the name disagrees with the first look', { skip: noRuntime }, async () => {
        await withScratch(async (directory) => {
            const target = path.join(directory, 'a.db');
            writeDatabase(target);
            const before = fs.readFileSync(target);
            const journal = `${target}-journal`;
            const timing = atLook(journal, 1, () => childProcess.execFileSync('mkfifo', [journal]));
            let outcome: PromiseSettledResult<unknown>;
            try {
                outcome = await settlesWithin(3000, withRuntime(() => save(target, freshImage(directory))), journal);
            } finally {
                timing.restore();
            }
            assert.equal(timing.happened(), true);
            assert.equal(outcome.status, 'rejected');
            assert.match(String((outcome as PromiseRejectedResult).reason?.message), /leads to something other than a regular file/);
            assert.deepEqual(fs.readFileSync(target), before);
        });
    });

    it('is refused at once where the extension host takes the lock', async () => {
        await withScratch(async (directory) => {
            const target = path.join(directory, 'a.db');
            writeDatabase(target);
            const journal = `${target}-journal`;
            childProcess.execFileSync('mkfifo', [journal]);
            // The extension host's lock runs on the thread that takes it, so it runs in a child.
            const script = `try { require(${JSON.stringify(path.join(root, 'src', 'runtimeWriteLock.ts'))}).runtimeWriteLock.binary = null; const lock = require(${JSON.stringify(path.join(root, 'src', 'pagedWritableSave.ts'))}).acquireSqliteWriteLock(${JSON.stringify(target)}); lock.release(); console.log('locked'); } catch (error) { console.log(error.message); }`;
            const child = childProcess.spawn(process.execPath, ['--import', 'tsx', '--eval', script], { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] });
            let said = '';
            child.stdout!.on('data', (chunk: Buffer) => { said += chunk; });
            const exited = new Promise<number | null>(resolve => child.once('close', code => resolve(code)));
            let timer: NodeJS.Timeout | undefined;
            const outcome = await Promise.race([exited, new Promise<'waiting'>(resolve => { timer = setTimeout(() => resolve('waiting'), 10_000); })]);
            clearTimeout(timer);
            if (outcome === 'waiting') {
                fs.closeSync(fs.openSync(journal, fs.constants.O_RDWR));
                child.kill();
                await exited;
                assert.fail('The lock was still waiting after 10 s');
            }
            assert.match(said, /leads to something other than a regular file/);
        });
    });
});

describe('a copy into its target made in this process', () => {
    /** The target, and beside it a super-journal of SQLite's own name that lists its journal: SQLite removes it once it has recovered from a journal that names it. */
    function setUp(directory: string) {
        const target = path.join(directory, 'a.db');
        const journal = `${target}-journal`;
        writeDatabase(target);
        const listed = `${target}-mj0123459AB`;
        fs.writeFileSync(listed, `${journal}\0${path.toNamespacedPath(journal)}\0`);
        return { target, journal, listed };
    }

    /** Saves `image` into `target` in this process, with `step` run by the hook atLook sets. */
    async function saveWith(directory: string, target: string, journal: string, step: () => void, image = () => freshImage(directory)): Promise<string> {
        return withoutChild(() => withoutRuntime(async () => {
            const looks = await looksAt(journal, () => saveInto(target, image()));
            const timing = atLook(journal, looks, step);
            try {
                return await saveInto(target, image()).then(() => 'saved', (error: Error) => error.message);
            } finally {
                timing.restore();
                assert.equal(timing.happened(), true);
            }
        }));
    }

    /** What `run` did: 'ok', or the code it failed with. */
    function outcomeOf(run: () => void): string {
        try {
            run();
            return 'ok';
        } catch (error) {
            return (error as NodeJS.ErrnoException).code ?? String(error);
        }
    }

    it('says the file may have been changed where a copy that failed left it changed, and that it was not where it did not', async () => {
        await withScratch(async (directory) => {
            const sqlite = require('node:sqlite') as { backup: typeof backup };
            const original = sqlite.backup;
            const outcomes: Record<string, string> = {};
            // A last write every filesystem keeps to the nanosecond.
            const WHOLE_SECOND = 1_700_000_000;
            for (const change of ['size', 'last write', 'none'] as const) {
                const own = path.join(directory, change.replace(' ', '-'));
                fs.mkdirSync(own);
                const { target } = setUp(own);
                fs.utimesSync(target, WHOLE_SECOND, WHOLE_SECOND);
                // As a copy whose SQLite wrote into the file and then failed: here, pages written by playing back a journal beside it.
                sqlite.backup = (async (_source: unknown, into: string) => {
                    if (change === 'size') {
                        // Only the size: its last write put back to the whole second it was given.
                        fs.truncateSync(into, 4096);
                        fs.utimesSync(into, WHOLE_SECOND, WHOLE_SECOND);
                    }
                    if (change === 'last write') {
                        const fd = fs.openSync(into, 'r+');
                        try {
                            fs.writeSync(fd, Buffer.from([0]), 0, 1, 100);
                        } finally {
                            fs.closeSync(fd);
                        }
                        // A time no clock tick can leave equal to the one before.
                        const later = new Date(fs.statSync(into).mtimeMs + 5_000);
                        fs.utimesSync(into, later, later);
                    }
                    throw Object.assign(new Error('disk I/O error'), { code: 'ERR_SQLITE_ERROR', errcode: 10, errstr: 'disk I/O error' });
                }) as typeof backup;
                try {
                    outcomes[change] = await withoutChild(() => withoutRuntime(() => saveInto(target, freshImage(own)))).then(() => 'saved', (error: Error) => error.message);
                } finally {
                    sqlite.backup = original;
                }
            }
            for (const change of ['size', 'last write']) {
                assert.match(outcomes[change]!, /disk I\/O error\. The file may have been changed/, change);
                assert.doesNotMatch(outcomes[change]!, /was not changed/, change);
            }
            // Control: the same failure with nothing written.
            assert.match(outcomes.none!, /disk I\/O error\. The file was not changed\./);
        });
    });

    it('holds the journal\'s name from before its last look until it is over', async () => {
        await withScratch(async (directory) => {
            const { target, journal, listed } = setUp(directory);
            let made = '';
            const outcome = await saveWith(directory, target, journal, () => {
                made = outcomeOf(() => fs.writeFileSync(journal, journalNaming(listed), { flag: 'wx' }));
            });
            assert.equal(made, 'EEXIST', 'the name is the save\'s own');
            assert.equal(outcome, 'saved');
            assert.equal(fs.existsSync(listed), true, 'no journal was recovered from');
            assert.equal(fs.existsSync(journal), false, 'the name is let go');
            assert.equal(tablesOf(target), 'fresh');
        });
    });

    it('keeps the file at the journal\'s name from being removed or renamed, by this account too (Windows)', { skip: process.platform !== 'win32' }, async () => {
        await withScratch(async (directory) => {
            const { target, journal, listed } = setUp(directory);
            const tried: string[] = [];
            const outcome = await saveWith(directory, target, journal, () => {
                const other = path.join(directory, 'other');
                fs.writeFileSync(other, journalNaming(listed));
                tried.push(outcomeOf(() => fs.rmSync(journal)));
                tried.push(outcomeOf(() => fs.renameSync(journal, `${journal}.aside`)));
                tried.push(outcomeOf(() => fs.renameSync(other, journal)));
                tried.push(outcomeOf(() => fs.writeFileSync(journal, journalNaming(listed), { flag: 'wx' })));
            });
            assert.notEqual(tried[0], 'ok', `not removed: ${tried.join(', ')}`);
            assert.notEqual(tried[1], 'ok', `not renamed: ${tried.join(', ')}`);
            assert.notEqual(tried[2], 'ok', `no other file renamed onto it: ${tried.join(', ')}`);
            assert.equal(tried[3], 'EEXIST');
            assert.equal(outcome, 'saved');
            assert.equal(fs.existsSync(listed), true, 'no journal was recovered from');
            assert.equal(fs.existsSync(journal), false, 'the name is let go');
            assert.equal(tablesOf(target), 'fresh');
        });
    });

    it('copies nothing beside a file another program holds open at the journal\'s name, until that program lets go (Windows)', { skip: process.platform !== 'win32' }, async () => {
        // `again`: it opens each such file; `once`: the first only, and lets
        // go once the save moves on; `kept`: the first only, and keeps it
        // from being removed from then on.
        for (const how of ['again', 'once', 'kept'] as const) {
            const keeps = how !== 'once';
            await withScratch(async (directory) => {
                const { target, journal, listed } = setUp(directory);
                let atName = '';
                let grabs = 0;
                let grabFailed = '';
                const said: string[] = [];
                const log = runtimeWriteLock.log;
                runtimeWriteLock.log = (line: string) => { said.push(line); };
                const outcome = await withoutChild(() => withoutRuntime(async () => {
                    const after = await looksInCopy(journal, () => saveInto(target, freshImage(directory)));
                    assert.ok(after >= 1, `the copy looks at the name after it is held: ${after}`);
                    const openSync = fs.openSync;
                    const linkSync = fs.linkSync;
                    const grabbed: (() => void)[] = [];
                    const letGo = (): void => {
                        for (const close of grabbed.splice(0)) close();
                    };
                    // Kept from being removed, as a handle that shares its removal with no one keeps a file, and open to the save's looks.
                    let kept: DatabaseSync | undefined;
                    const keepFromRemoval = (): void => {
                        kept = new DatabaseSync(path.toNamespacedPath(journal), { readOnly: true });
                    };
                    let swapped = false;
                    let looks = -1;
                    // Another program opens the file, sharing nothing, once
                    // it is at the journal's name, and the
                    // save's hold cannot open it. One keeps every such file;
                    // the other lets go of the first once the save moves on.
                    fs.linkSync = ((existing: fs.PathLike, newPath: fs.PathLike) => {
                        linkSync(existing, newPath);
                        if (String(newPath) !== journal) return;
                        looks = 0;
                        if (how !== 'again' && atName !== '') return;
                        atName = 'not yet';
                        // Sharing nothing: libuv's UV_FS_O_EXLOCK on Windows, which Node does not name.
                        const exclusive = 0x10000000;
                        let fd: number | undefined;
                        for (let tries = 0; fd === undefined; tries++) {
                            try {
                                fd = openSync(journal, fs.constants.O_RDONLY | exclusive);
                            } catch (error) {
                                // Another program of the system's may have the new file open for a moment.
                                if (tries === 200) {
                                    grabFailed = String((error as NodeJS.ErrnoException).code);
                                    return;
                                }
                                Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
                            }
                        }
                        grabs++;
                        grabbed.push(() => fs.closeSync(fd!));
                        if (how === 'once') setImmediate(letGo);
                    }) as typeof fs.linkSync;
                    // It keeps out SQLite's opens only, as a handle opened for
                    // the file's removal alone does: the save's own looks find
                    // the file. It then puts
                    // a journal that names `listed` at the journal's name.
                    fs.openSync = ((file: fs.PathLike, ...rest: unknown[]) => {
                        if (String(file) === journal) {
                            letGo();
                            if (how === 'kept' && !swapped && atName === 'not yet') {
                                swapped = true;
                                keepFromRemoval();
                            }
                            if (how !== 'kept' && looks >= 0 && inCopyHere() && ++looks === after) {
                                atName = outcomeOf(() => {
                                    fs.rmSync(journal, { force: true });
                                    fs.writeFileSync(journal, journalNaming(listed), { flag: 'wx' });
                                });
                                throw Object.assign(new Error(`ENOENT: no such file or directory, open '${journal}'`), { code: 'ENOENT' });
                            }
                        }
                        return (openSync as (...args: unknown[]) => number)(file, ...rest);
                    }) as typeof fs.openSync;
                    try {
                        return await saveInto(target, imageOf(directory, 'second')).then(() => 'saved', (error: Error) => error.message);
                    } finally {
                        fs.openSync = openSync;
                        fs.linkSync = linkSync;
                        letGo();
                        kept?.close();
                        runtimeWriteLock.log = log;
                    }
                }));
                const facts = `${how}: at the name ${atName}, opened by the other program ${grabs} times${grabFailed ? `, failed ${grabFailed}` : ''}, said: ${said.map(line => line.slice(0, 40)).join(' / ')}`;
                assert.equal(grabFailed, '', facts);
                assert.equal(fs.existsSync(listed), true, `no journal was recovered from (${facts})`);
                if (keeps) {
                    assert.equal(outcome, TARGET_CHANGED, facts);
                    assert.equal(atName, 'not yet', `the copy never looked again (${facts})`);
                    assert.equal(tablesOf(target), 'fresh', 'nothing was copied');
                    assert.ok(!fs.existsSync(journal) || fs.statSync(journal).size === 0, 'what is left at the name is empty');
                } else {
                    assert.equal(outcome, 'saved');
                    assert.notEqual(atName, 'ok', 'the file at the name was held');
                    assert.equal(tablesOf(target), 'second');
                    assert.equal(fs.existsSync(journal), false, 'the name is let go');
                }
            });
        }
    });

    // The same name, however the save spells it (case, the extended prefix, the folder's own path).
    const sameName = (a: string, b: string): boolean => {
        const plain = (name: string): string => name.replace(/^\\\\\?\\/, '');
        if (path.basename(plain(a)).toLowerCase() !== path.basename(plain(b)).toLowerCase()) return false;
        try {
            return fs.realpathSync.native(path.dirname(plain(a))).toLowerCase() === fs.realpathSync.native(path.dirname(plain(b))).toLowerCase();
        } catch {
            return false;
        }
    };

    it('refuses a copy whose journal\'s file cannot be linked from the temporary folder before it copies anything, and points to Save As (Windows)', { skip: process.platform !== 'win32' }, async () => {
        await withScratch(async (directory) => {
            const outcomes: Record<string, { said: string; same: boolean; logged: string[] }> = {};
            for (const linkRefused of [true, false]) {
                const own = path.join(directory, linkRefused ? 'refused' : 'linked');
                fs.mkdirSync(own);
                const { target, journal } = setUp(own);
                const before = fs.readFileSync(target);
                const linkSync = fs.linkSync;
                const logged: string[] = [];
                const log = runtimeWriteLock.log;
                runtimeWriteLock.log = (line: string) => { logged.push(line); };
                // As where the temporary folder is on another drive: the link to the journal's name is refused.
                if (linkRefused) {
                    fs.linkSync = ((existing: fs.PathLike, made: fs.PathLike) => {
                        if (sameName(String(made), journal)) throw Object.assign(new Error(`EXDEV: cross-device link not permitted, link '${String(existing)}' -> '${journal}'`), { code: 'EXDEV' });
                        return linkSync(existing, made);
                    }) as typeof fs.linkSync;
                }
                try {
                    const said = await withoutChild(() => withoutRuntime(() => saveInto(target, freshImage(own)))).then(() => 'saved', (error: Error) => error.message);
                    outcomes[linkRefused ? 'refused' : 'linked'] = { said, same: before.equals(fs.readFileSync(target)), logged };
                } finally {
                    fs.linkSync = linkSync;
                    runtimeWriteLock.log = log;
                }
            }
            assert.match(outcomes.refused!.said, /keeps permissions of its own/);
            assert.match(outcomes.refused!.said, /Use Save As to save the database to another location\. The file was not changed\./);
            assert.equal(outcomes.refused!.same, true);
            assert.equal(outcomes.refused!.logged.some(line => /was refused/.test(line)), true);
            // Control: the link made, the copy goes on.
            assert.equal(outcomes.linked!.said, 'saved');
            assert.equal(outcomes.linked!.same, false);
        });
    });

    it('takes away a file at the journal\'s name that holds nothing to recover, and holds the name, before a copy or a lock (Windows)', { skip: process.platform !== 'win32' }, async () => {
        await withScratch(async (directory) => {
            const found: Record<string, { placed: bigint; atOpen: bigint | undefined; said: string }> = {};
            for (const [label, bytes, route] of [
                ['empty, copy', Buffer.alloc(0), 'copy'],
                ['cleared, copy', Buffer.alloc(512), 'copy'],
                ['empty, lock', Buffer.alloc(0), 'lock'],
                ['cleared, lock', Buffer.alloc(512), 'lock']
            ] as const) {
                const own = path.join(directory, label.replace(/[ ,]+/g, '-'));
                fs.mkdirSync(own);
                const { target, journal } = setUp(own);
                fs.writeFileSync(journal, bytes);
                const placed = fs.statSync(journal, { bigint: true }).ino;
                let atOpen: bigint | undefined;
                const look = (): void => {
                    try {
                        atOpen ??= fs.lstatSync(journal, { bigint: true }).ino;
                    } catch {
                        atOpen ??= -1n;
                    }
                };
                const sqlite = require('node:sqlite') as { backup: typeof backup; DatabaseSync: typeof DatabaseSync };
                const { backup: originalBackup, DatabaseSync: OriginalDatabaseSync } = sqlite;
                // Right before SQLite opens the file: the copy's backup, or the lock's open of the file.
                if (route === 'copy') sqlite.backup = ((...args: Parameters<typeof backup>) => { look(); return originalBackup(...args); }) as typeof backup;
                else {
                    sqlite.DatabaseSync = function (this: unknown, ...args: ConstructorParameters<typeof DatabaseSync>) {
                        if (args[1] === undefined && String(args[0]).endsWith(path.basename(target))) look();
                        return new OriginalDatabaseSync(...args);
                    } as unknown as typeof DatabaseSync;
                }
                try {
                    const said = await withoutChild(() => withoutRuntime(() => (route === 'copy' ? saveInto(target, freshImage(own)) : save(target, freshImage(own))))).then(() => 'saved', (error: Error) => error.message);
                    found[label] = { placed, atOpen, said };
                } finally {
                    sqlite.backup = originalBackup;
                    sqlite.DatabaseSync = OriginalDatabaseSync;
                }
            }
            for (const [label, { placed, atOpen, said }] of Object.entries(found)) {
                assert.equal(said, 'saved', label);
                assert.notEqual(atOpen, undefined, label);
                assert.notEqual(atOpen, placed, label);
            }
        });
    });

    it('refuses a copy beside a file at the journal\'s name that holds nothing and cannot be removed, where an account that may not change the database may write it (Windows)', { skip: process.platform !== 'win32' }, async () => {
        await withScratch(async (directory) => {
            const ME = 'S-1-5-21-1-1-1-1000', OTHER = 'S-1-5-21-9-9-9-1001';
            const said: Record<string, string> = {};
            for (const owner of [OTHER, ME]) {
                const own = path.join(directory, owner === ME ? 'mine' : 'other');
                fs.mkdirSync(own);
                const { target, journal } = setUp(own);
                const before = fs.readFileSync(target);
                fs.writeFileSync(journal, '');
                // Another program keeps it open without sharing its removal, as SQLite does.
                let keeper: DatabaseSync | undefined = new DatabaseSync(path.toNamespacedPath(journal), { readOnly: true });
                const reader = windowsFolderSecurity.reader;
                windowsFolderSecurity.reader = {
                    read: (paths) => ({
                        account: ME,
                        lists: paths.map(at => (at.endsWith('-journal')
                            ? `O:${owner}G:${owner}D:AI(A;ID;FA;;;${owner})`
                            : `O:${ME}G:${ME}D:PAI(A;;FA;;;${ME})(A;;FA;;;SY)(A;;FA;;;BA)`))
                    })
                };
                const sqlite = require('node:sqlite') as { backup: typeof backup };
                const originalBackup = sqlite.backup;
                // That program lets go once the copy starts, so that SQLite can remove the journal at its end.
                sqlite.backup = ((...args: Parameters<typeof backup>) => { keeper?.close(); keeper = undefined; return originalBackup(...args); }) as typeof backup;
                try {
                    said[owner === ME ? 'mine' : 'other'] = await withoutChild(() => withoutRuntime(() => saveInto(target, freshImage(own)))).then(() => 'saved', (error: Error) => error.message);
                } finally {
                    sqlite.backup = originalBackup;
                    windowsFolderSecurity.reader = reader;
                    keeper?.close();
                }
                if (owner === OTHER) assert.equal(before.equals(fs.readFileSync(target)), true);
            }
            assert.match(said.other!, /does not write into .* an account that may not change the database may write into it\..*use Save As to save the database to another location/s);
            // Control: written only by accounts that may change the database, it is left, and the copy goes on.
            assert.equal(said.mine, 'saved');
        });
    });

    it('takes a journal\'s name that another save has freed as free, without asking who may write the file', async () => {
        await withScratch(async (directory) => {
            const ME = 'S-1-5-21-1-1-1-1000', OTHER = 'S-1-5-21-9-9-9-1001';
            const target = path.join(directory, 'freed.db');
            new DatabaseSync(target).close();
            const journal = `${target}-journal`;
            const reader = windowsFolderSecurity.reader;
            const unlinkSync = fs.unlinkSync;
            let reads = 0;
            windowsFolderSecurity.reader = {
                read: (paths) => {
                    reads++;
                    return { account: ME, lists: paths.map(at => (at.endsWith('-journal') ? `O:${OTHER}G:${OTHER}D:AI(A;ID;FA;;;${OTHER})` : `O:${ME}G:${ME}D:PAI(A;;FA;;;${ME})`)) };
                }
            };
            const outcome = (removedFirst: boolean): string => {
                fs.writeFileSync(journal, '');
                fs.unlinkSync = ((at: fs.PathLike) => {
                    if (!sameName(String(at), journal)) return unlinkSync(at);
                    // Another save removes it first.
                    if (removedFirst) {
                        unlinkSync(at);
                        throw Object.assign(new Error(`ENOENT: no such file or directory, unlink '${String(at)}'`), { code: 'ENOENT' });
                    }
                    throw Object.assign(new Error(`EBUSY: resource busy or locked, unlink '${String(at)}'`), { code: 'EBUSY' });
                }) as typeof fs.unlinkSync;
                try {
                    const held = holdJournalForCopy(target, false);
                    held.letGo();
                    return held.refused ? 'refused' : 'held';
                } catch (error) {
                    return (error as Error).message;
                } finally {
                    fs.unlinkSync = unlinkSync;
                    fs.rmSync(journal, { force: true });
                }
            };
            try {
                // Freed by another save: no refusal over it, and no program asked.
                assert.doesNotMatch(outcome(true), /does not write into/);
                assert.equal(reads, 0);
                // Control: one that stays and cannot be removed is judged by who may write it.
                assert.match(outcome(false), /does not write into .* may write into it\./s);
                assert.equal(reads, 1);
            } finally {
                windowsFolderSecurity.reader = reader;
            }
        });
    });

    it('holds the journal\'s name for a copy in place of a file there that holds nothing to recover, and leaves or refuses one that cannot be removed by who may write it (Windows)', { skip: process.platform !== 'win32' }, async () => {
        await withScratch(async (directory) => {
            const ME = 'S-1-5-21-1-1-1-1000', OTHER = 'S-1-5-21-9-9-9-1001';
            const target = path.join(directory, 'held.db');
            new DatabaseSync(target).close();
            const journal = `${target}-journal`;
            const ino = (): bigint | undefined => { try { return fs.lstatSync(journal, { bigint: true }).ino; } catch { return undefined; } };
            // Removable, empty and cleared: the name then leads to the file held, which is gone again once let go.
            for (const bytes of [Buffer.alloc(0), Buffer.alloc(512)]) {
                fs.writeFileSync(journal, bytes);
                const placed = ino();
                const held = holdJournalForCopy(target, false);
                try {
                    assert.equal(held.refused, undefined);
                    assert.notEqual(ino(), undefined);
                    assert.notEqual(ino(), placed);
                    assert.equal(fs.statSync(journal).size, 0);
                } finally {
                    held.letGo();
                }
                assert.equal(ino(), undefined);
            }
            // Control: a journal that holds something is left to the checks, as it is.
            fs.writeFileSync(journal, Buffer.from([0xd9, 0xd5, 0x05, 0xf9]));
            const hot = ino();
            const left = holdJournalForCopy(target, false);
            left.letGo();
            assert.equal(ino(), hot);
            fs.rmSync(journal);
            // Kept open by another program: refused where an account that may not change the database may write it, left otherwise.
            const reader = windowsFolderSecurity.reader;
            const outcomes: Record<string, string> = {};
            for (const owner of [OTHER, ME]) {
                fs.writeFileSync(journal, '');
                const kept = ino();
                const keeper = new DatabaseSync(path.toNamespacedPath(journal), { readOnly: true });
                windowsFolderSecurity.reader = {
                    read: (paths) => ({
                        account: ME,
                        lists: paths.map(at => (at.endsWith('-journal')
                            ? `O:${owner}G:${owner}D:AI(A;ID;FA;;;${owner})`
                            : `O:${ME}G:${ME}D:PAI(A;;FA;;;${ME})(A;;FA;;;SY)(A;;FA;;;BA)`))
                    })
                };
                try {
                    const held = holdJournalForCopy(target, false);
                    held.letGo();
                    outcomes[owner === ME ? 'mine' : 'other'] = held.refused ?? (ino() === kept ? 'left' : 'replaced');
                } catch (error) {
                    outcomes[owner === ME ? 'mine' : 'other'] = (error as Error).message;
                } finally {
                    windowsFolderSecurity.reader = reader;
                    keeper.close();
                    fs.rmSync(journal, { force: true });
                }
            }
            assert.match(outcomes.other!, /does not write into .* may write into it\./s);
            assert.equal(outcomes.mine, 'left');
            // Where the file cannot be linked from the temporary folder: refused, nothing made at the name.
            const linkSync = fs.linkSync;
            fs.linkSync = ((existing: fs.PathLike, made: fs.PathLike) => {
                if (sameName(String(made), journal)) throw Object.assign(new Error('EXDEV: cross-device link not permitted'), { code: 'EXDEV' });
                return linkSync(existing, made);
            }) as typeof fs.linkSync;
            try {
                const held = holdJournalForCopy(target, false);
                held.letGo();
                assert.match(held.refused ?? '', /keeps permissions of its own/);
                assert.equal(ino(), undefined);
            } finally {
                fs.linkSync = linkSync;
            }
        });
    });

    it('recovers from a journal found at the name of the file it held', async () => {
        // Control: this account may remove its own file where it is not held
        // open (on Windows, for a snapshot of one page). What it then puts
        // there reaches SQLite.
        await withScratch(async (directory) => {
            const { target, journal, listed } = setUp(directory);
            const onePage = process.platform === 'win32';
            const outcome = await saveWith(directory, target, journal, () => {
                // Nothing is there where the name is not held.
                fs.rmSync(journal, { force: true });
                fs.writeFileSync(journal, journalNaming(listed), { flag: 'wx' });
            }, onePage ? () => onePageImage(directory) : undefined);
            assert.equal(outcome, 'saved');
            assert.equal(fs.existsSync(listed), false, 'the journal was recovered from');
            if (onePage) assert.equal(userVersionOf(target), 7);
            else assert.equal(tablesOf(target), 'fresh');
        });
    });
});

/** Whether the copy made in this process (`copyHere`) is looking. */
const inCopyHere = (): boolean => (new Error().stack ?? '').includes('copyHere');

/** How many times the copy made in this process opens `journal` in `run`. */
async function looksInCopy(journal: string, run: () => Promise<unknown>): Promise<number> {
    const openSync = fs.openSync;
    let looks = 0;
    fs.openSync = ((file: fs.PathLike, ...rest: unknown[]) => {
        if (String(file) === journal && inCopyHere()) looks++;
        return (openSync as (...args: unknown[]) => number)(file, ...rest);
    }) as typeof fs.openSync;
    try {
        await run();
    } finally {
        fs.openSync = openSync;
    }
    return looks;
}

/** The image of a database with one table, `table`. */
function imageOf(directory: string, table: string): Buffer {
    const made = path.join(directory, `${table}-image.db`);
    const db = new DatabaseSync(made);
    db.exec(`CREATE TABLE ${table} (v); INSERT INTO ${table} VALUES (1)`);
    db.close();
    const image = fs.readFileSync(made);
    fs.rmSync(made);
    return image;
}

/** An image of one page: no table, user_version 7. */
function onePageImage(directory: string): Buffer {
    const made = path.join(directory, 'one-page-image.db');
    const db = new DatabaseSync(made);
    db.exec('PRAGMA user_version = 7');
    db.close();
    const image = fs.readFileSync(made);
    fs.rmSync(made);
    assert.equal(image.length, image.readUInt16BE(16) === 1 ? 65536 : image.readUInt16BE(16), 'one page');
    return image;
}

function userVersionOf(file: string): number {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
        return Number((db.prepare('PRAGMA user_version').get() as { user_version: unknown }).user_version);
    } finally {
        db.close();
    }
}

/**
 * The hot journal of another database, as SQLite leaves it when a
 * transaction stops: 1024-byte pages. With `markedForLog`, the page 1 it
 * puts back marks the file for a write-ahead log, which a copy of 4096-byte
 * pages then cannot write into.
 */
function journalOfAnother(directory: string, markedForLog: boolean): Buffer {
    const other = path.join(directory, 'other.db');
    const db = new DatabaseSync(other);
    try {
        db.exec("PRAGMA page_size = 1024; CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO items VALUES (1, 'other value')");
        db.exec("PRAGMA synchronous = OFF; BEGIN; UPDATE items SET name = 'x'; CREATE TABLE pad2 (a)");
        const journal = Buffer.from(fs.readFileSync(`${other}-journal`));
        db.exec('ROLLBACK');
        if (markedForLog) {
            const sector = journal.readUInt32BE(20), page = journal.readUInt32BE(24);
            for (let at = sector; at + 8 + page <= journal.length; at += page + 8) {
                // The file format's write and read versions of page 1: 2, a write-ahead log.
                if (journal.readUInt32BE(at) === 1) journal[at + 4 + 18] = journal[at + 4 + 19] = 2;
            }
        }
        return journal;
    } finally {
        db.close();
        fs.rmSync(other, { force: true });
    }
}

describe('a copy into its target that fails once a journal beside it was played back', { skip: posixOnly }, () => {
    it('says that the file may have been changed, and a copy after an ordinary journal is saved', async (t) => {
        nothingReadsEntries(t);
        await withScratch(async (directory) => {
            const outcomes: Record<string, { said: string; tables: string; row: unknown }> = {};
            for (const markedForLog of [true, false]) {
                const own = path.join(directory, markedForLog ? 'marked' : 'ordinary');
                fs.mkdirSync(own);
                const target = path.join(own, 'a.db');
                const journal = `${target}-journal`;
                const db = new DatabaseSync(target);
                db.exec("PRAGMA page_size = 4096; CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO items VALUES (1, 'own value')");
                db.exec("CREATE TABLE pad (v); WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 40) INSERT INTO pad SELECT randomblob(2048) FROM n");
                db.close();
                const bytes = journalOfAnother(own, markedForLog);
                const sqlite = require('node:sqlite') as { backup: typeof backup };
                const original = sqlite.backup;
                // At SQLite's open of the file.
                sqlite.backup = ((...args: Parameters<typeof backup>) => {
                    sqlite.backup = original;
                    fs.rmSync(journal, { force: true });
                    const fd = fs.openSync(journal, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o666);
                    try {
                        fs.writeSync(fd, bytes);
                    } finally {
                        fs.closeSync(fd);
                    }
                    return original(...args);
                }) as typeof backup;
                try {
                    const said = await withoutChild(() => withoutRuntime(() => saveInto(target, freshImage(own)))).then(() => 'saved', (error: Error) => error.message);
                    // Read from a copy: a file marked for a log is not read where it is without one.
                    const view = path.join(own, 'view.db');
                    fs.copyFileSync(target, view);
                    const after = new DatabaseSync(view);
                    try {
                        const tables = (after.prepare("SELECT group_concat(name) AS names FROM sqlite_schema WHERE type = 'table'").get() as { names: string }).names;
                        outcomes[markedForLog ? 'marked' : 'ordinary'] = {
                            said,
                            tables,
                            row: tables.split(',').includes('items') ? (after.prepare('SELECT name FROM items WHERE id = 1').get() as { name: string } | undefined)?.name : undefined
                        };
                    } finally {
                        after.close();
                    }
                } finally {
                    sqlite.backup = original;
                }
            }
            // Played back, then refused: the file is the other database's now.
            assert.equal(outcomes.marked!.row, 'other value');
            assert.doesNotMatch(outcomes.marked!.tables, /\bpad\b/);
            assert.match(outcomes.marked!.said, /The file may have been changed/);
            assert.doesNotMatch(outcomes.marked!.said, /was not changed/);
            // Control: played back, then copied over.
            assert.equal(outcomes.ordinary!.said, 'saved');
            assert.equal(outcomes.ordinary!.tables, 'fresh');
        });
    });
});

describe('node:sqlite\'s backup into an existing file, as a held copy makes it', () => {
    /** A database of about `pages` pages with a table named `table`. */
    function databaseOf(file: string, table: string, pages: number): number {
        const db = new DatabaseSync(file);
        try {
            db.exec(`CREATE TABLE ${table} (v BLOB)`);
            const insert = db.prepare(`INSERT INTO ${table} VALUES (randomblob(3000))`);
            db.exec('BEGIN');
            for (let i = 0; i < pages - 2; i++) insert.run();
            db.exec('COMMIT');
            return Number((db.prepare('PRAGMA page_count').get() as { page_count: unknown }).page_count);
        } finally {
            db.close();
        }
    }

    /** The tables another connection reads in `file`, or 'busy'. */
    function tablesSeen(file: string): string {
        try {
            return tablesOf(file);
        } catch (error) {
            if (/locked|busy/i.test(String((error as Error).message))) return 'busy';
            throw error;
        }
    }

    for (const [name, pages, rate] of [['in two steps', 12, undefined], ['at 100 pages a step', 260, 100]] as const) {
        it(`calls its progress between steps, while the write and the journal of the first are open, ${name}`, async () => {
            await withScratch(async (directory) => {
                const source = path.join(directory, 'source.db');
                const target = path.join(directory, 'target.db');
                const journal = `${target}-journal`;
                const sourcePages = databaseOf(source, 'copied', pages);
                databaseOf(target, 'old', 4);
                const seen: { remaining: number; total: number; journal: number; tables: string; removal?: string }[] = [];
                const snapshot = new DatabaseSync(source);
                try {
                    await backup(snapshot, target, {
                        rate: rate ?? sourcePages - 1,
                        progress: ({ totalPages, remainingPages }: { totalPages: number; remainingPages: number }) => {
                            seen.push({
                                remaining: remainingPages,
                                total: totalPages,
                                journal: fs.existsSync(journal) ? fs.statSync(journal).size : -1,
                                tables: tablesSeen(target),
                                // SQLite's own handle of the journal shares its removal with no one.
                                ...(process.platform === 'win32' ? { removal: (() => { try { fs.rmSync(journal); return 'ok'; } catch (error) { return String((error as NodeJS.ErrnoException).code); } })() } : {})
                            });
                        }
                    } as Parameters<typeof backup>[2]);
                } finally {
                    snapshot.close();
                }
                assert.equal(seen.length, rate === undefined ? 1 : Math.ceil(sourcePages / rate) - 1, 'called between steps only');
                for (const call of seen) {
                    assert.ok(call.remaining > 0 && call.remaining < call.total, `after a step that wrote: ${JSON.stringify(call)}`);
                    assert.ok(call.journal > 0, `the journal of the write is there, not yet removed: ${JSON.stringify(call)}`);
                    assert.ok(call.tables === 'old' || call.tables === 'busy', `nothing committed yet: ${JSON.stringify(call)}`);
                    if (process.platform === 'win32') assert.notEqual(call.removal, 'ok', 'the journal is held open');
                }
                assert.equal(fs.existsSync(journal), false, 'removed as the copy ended');
                assert.equal(tablesOf(target), 'copied');
            });
        });
    }
});

describe('a copy made in this process with the journal\'s name held open', () => {
    /** A database of `pages` pages at least, with a table named `table`. */
    function databaseOf(file: string, table: string, rows: number): void {
        const db = new DatabaseSync(file);
        try {
            db.exec(`CREATE TABLE ${table} (v BLOB)`);
            const insert = db.prepare(`INSERT INTO ${table} VALUES (randomblob(3000))`);
            db.exec('BEGIN');
            for (let i = 0; i < rows; i++) insert.run();
            db.exec('COMMIT');
        } finally {
            db.close();
        }
    }

    const cases: { name: string; snapshot: (file: string) => void; target: (file: string) => void; held: boolean }[] = [
        { name: 'two pages', snapshot: file => databaseOf(file, 'copied', 0), target: file => databaseOf(file, 'old', 3), held: true },
        { name: 'more than 200 pages', snapshot: file => databaseOf(file, 'copied', 240), target: file => databaseOf(file, 'old', 3), held: true },
        { name: 'one page', snapshot: file => { const db = new DatabaseSync(file); db.exec('PRAGMA user_version = 7'); db.close(); }, target: file => databaseOf(file, 'old', 3), held: false },
        { name: 'a target of no bytes', snapshot: file => databaseOf(file, 'copied', 0), target: file => fs.writeFileSync(file, ''), held: false }
    ];
    for (const { name, snapshot, target: makeTarget, held } of cases) {
        it(`lets the name go ${held ? 'once a step has written into the file' : 'before it copies'}: ${name}`, async () => {
            await withScratch(async (directory) => {
                const source = path.join(directory, 'snapshot.db');
                const target = path.join(directory, 'target.db');
                const journal = `${target}-journal`;
                snapshot(source);
                makeTarget(target);
                const stats = fs.lstatSync(target, { bigint: true });
                const calls: { journal: number }[] = [];
                const done = await copyHere(source, target, { dev: stats.dev, ino: stats.ino }, false, undefined, () => {
                    calls.push({ journal: fs.existsSync(journal) ? fs.statSync(journal).size : -1 });
                });
                assert.deepEqual(done, {});
                assert.equal(calls.length, 1, 'let go once');
                if (held) assert.ok(calls[0].journal > 0, 'SQLite has the journal of a write open');
                else assert.equal(calls[0].journal, -1, 'before anything is written');
                assert.equal(fs.existsSync(journal), false);
                const db = new DatabaseSync(target, { readOnly: true });
                try {
                    assert.equal(Number((db.prepare('PRAGMA page_count').get() as { page_count: unknown }).page_count), Number(fs.statSync(source).size) / 4096);
                } finally {
                    db.close();
                }
            });
        });
    }
});
