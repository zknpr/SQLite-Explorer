import './vscode_mock_setup';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { assertDatabaseFileGenerationCurrent, captureDatabaseFileGeneration, writeDatabaseSnapshotAtomically } from '../../src/atomicDatabaseWrite';
import { writePagedWritableOverlayToFile } from '../../src/pagedWritableSave';
import { writeDatabase } from './helpers/rollback-journal';
import { freshImage, keepsOwnList, posixOnly, tablesOf, withScratch } from './helpers/save-lock';

/**
 * The opens a save makes of the database by its name: none waits for what is
 * at the name, and none reads anything but the file the save knows.
 */

/** Whether an open of `file` with these flags would wait: a pipe that nothing writes into, opened to read. */
function wouldWait(file: fs.PathLike, flags: unknown): boolean {
    const waits = typeof flags !== 'number' || (flags & (fs.constants.O_NONBLOCK | fs.constants.O_DIRECTORY)) === 0;
    return waits && (fs.lstatSync(file, { throwIfNoEntry: false })?.isFIFO() ?? false);
}

/**
 * `fs` that calls `after` with the path of each look by `statSync`, once it
 * was answered, and in which an open that would wait is counted and fails.
 */
function watching(after: (file: string) => void): { files: typeof fs; waited(): number } {
    let waited = 0;
    const refuse = (file: fs.PathLike): never => {
        waited++;
        throw new Error(`this open of '${String(file)}' would wait`);
    };
    const files = {
        ...fs,
        statSync: ((file: fs.PathLike, options?: fs.StatSyncOptions) => {
            try {
                return fs.statSync(file, options);
            } finally {
                after(String(file));
            }
        }) as typeof fs.statSync,
        openSync: ((file: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) =>
            wouldWait(file, flags) ? refuse(file) : fs.openSync(file, flags, mode)) as typeof fs.openSync,
        promises: {
            ...fs.promises,
            open: (async (file: fs.PathLike, flags?: string | number, mode?: fs.Mode) =>
                wouldWait(file, flags) ? refuse(file) : fs.promises.open(file, flags, mode)) as typeof fs.promises.open
        }
    } as typeof fs;
    return { files, waited: () => waited };
}

/** A paged save's changes to `base`: none. */
const snapshotOf = (base: string) => {
    const { dev, ino, size, mtimeNs, mode } = fs.statSync(base, { bigint: true });
    return {
        chunkSize: 4096, logicalSize: Number(size), baseLimit: Number(size), dirtyBytes: 0, runs: [],
        baseIdentity: { dev, ino, size, mtimeNs, mode }
    };
};

/** `fs` in which a pipe has the name of `folder` while a save opens that name, once. */
function pipeAsFolder(folder: string, pipe: string): { files: typeof fs; opened(): boolean; waited(): number } {
    const { files, waited } = watching(() => undefined);
    const { open } = files.promises;
    let opened = false;
    files.promises.open = (async (file: fs.PathLike, flags?: string | number, mode?: fs.Mode) => {
        if (opened || String(file) !== folder) return open(file, flags, mode);
        opened = true;
        fs.renameSync(folder, `${folder}.aside`);
        fs.renameSync(pipe, folder);
        try {
            return await open(file, flags, mode);
        } finally {
            fs.rmSync(folder);
            fs.renameSync(`${folder}.aside`, folder);
        }
    }) as typeof fs.promises.open;
    return { files, opened: () => opened, waited };
}

const generationOf = (file: string) =>
    captureDatabaseFileGeneration(fs, file, fs.statSync(file, { bigint: true }), fs.readFileSync(file));

describe('a save that looks at the database it has just written', { skip: posixOnly }, () => {
    for (const way of ['put in place', 'written into'] as const) {
        const save = (target: string, image: Buffer, files: typeof fs, opened: ReturnType<typeof generationOf>, warnings: string[]) =>
            writeDatabaseSnapshotAtomically(files, target, target, async (candidate) => { await fs.promises.writeFile(candidate, image); },
                undefined, (_level, message) => { warnings.push(message); }, opened, way === 'written into' ? keepsOwnList(target) : undefined);

        it(`knows it for the next save (a file ${way})`, async () => {
            await withScratch(async (directory) => {
                const target = path.join(directory, 'a.db');
                writeDatabase(target);
                const opened = generationOf(target);
                const warnings: string[] = [];
                await save(target, freshImage(directory), fs, opened, warnings);
                assert.equal(tablesOf(target), 'fresh');
                assert.equal(opened.fingerprint?.ino, fs.statSync(target, { bigint: true }).ino);
                assert.deepEqual(warnings.filter(message => /could not be verified/.test(message)), []);
            });
        });

        it(`does not wait for a pipe at its name, and says that it could not look (a file ${way})`, async () => {
            await withScratch(async (directory) => {
                const target = path.join(directory, 'a.db');
                writeDatabase(target);
                const pipe = path.join(directory, 'pipe');
                execFileSync('mkfifo', [pipe]);
                const opened = generationOf(target);
                let swapped = false;
                // The generation is taken off when the save starts to look at what it wrote.
                const { files, waited } = watching((file) => {
                    if (swapped || opened.fingerprint !== undefined || file !== (way === 'written into' ? `${target}-wal` : target)) return;
                    swapped = true;
                    fs.renameSync(pipe, target);
                });
                const warnings: string[] = [];
                await save(target, freshImage(directory), files, opened, warnings);
                assert.equal(swapped, true);
                assert.equal(waited(), 0);
                assert.equal(warnings.filter(message => /could not be verified/.test(message)).length, 1);
                assert.equal(opened.fingerprint, undefined);
            });
        });
    }
});

describe('the folder a save writes into', { skip: posixOnly }, () => {
    for (const way of ['a whole image', 'a paged save'] as const) {
        it(`is not waited for where its name leads to a pipe (${way})`, { timeout: 20_000 }, async () => {
            await withScratch(async (scratch) => {
                const directory = path.join(fs.realpathSync.native(scratch), 'folder');
                fs.mkdirSync(directory);
                const [base, target, pipe] = [path.join(scratch, 'base.db'), path.join(directory, 'copy.db'), path.join(scratch, 'pipe')];
                writeDatabase(base);
                execFileSync('mkfifo', [pipe]);
                const { files, opened, waited } = pipeAsFolder(directory, pipe);
                if (way === 'a whole image') {
                    await writeDatabaseSnapshotAtomically(files, target, target, async (candidate) => { await fs.promises.copyFile(base, candidate); });
                } else await writePagedWritableOverlayToFile(files, base, target, snapshotOf(base));
                assert.equal(opened(), true);
                assert.equal(waited(), 0);
                assert.deepEqual(fs.readFileSync(target), fs.readFileSync(base));
            });
        });
    }
});

describe('a database looked at again since it was opened', { skip: posixOnly }, () => {
    // Its change time moved and nothing else did, so its contents decide.
    const touched = (directory: string) => {
        const file = path.join(directory, 'a.db');
        writeDatabase(file);
        const opened = generationOf(file);
        fs.renameSync(file, `${file}.aside`);
        fs.renameSync(`${file}.aside`, file);
        assert.notEqual(fs.statSync(file, { bigint: true }).ctimeNs, opened.fingerprint?.ctimeNs);
        return { file, opened };
    };

    it('is the same file while its contents are', async () => {
        await withScratch(async (directory) => {
            const { file, opened } = touched(directory);
            assertDatabaseFileGenerationCurrent(fs, opened);
            assert.equal(opened.fingerprint?.ctimeNs, fs.statSync(file, { bigint: true }).ctimeNs);
        });
    });

    it('has changed, without a wait, where its name leads to a pipe', async () => {
        await withScratch(async (directory) => {
            const { file, opened } = touched(directory);
            const pipe = path.join(directory, 'pipe');
            execFileSync('mkfifo', [pipe]);
            let swapped = false;
            const { files, waited } = watching((looked) => {
                if (swapped || looked !== file) return;
                swapped = true;
                fs.renameSync(pipe, file);
            });
            assert.throws(() => assertDatabaseFileGenerationCurrent(files, opened), /changed on disk since it was opened/);
            assert.equal(swapped, true);
            assert.equal(waited(), 0);
        });
    });
});

describe('the base of a paged save', { skip: posixOnly }, () => {
    it('is read under its name', async () => {
        await withScratch(async (directory) => {
            const [base, target] = [path.join(directory, 'base.db'), path.join(directory, 'copy.db')];
            writeDatabase(base);
            await writePagedWritableOverlayToFile(fs, base, target, snapshotOf(base));
            assert.deepEqual(fs.readFileSync(target), fs.readFileSync(base));
        });
    });

    it('is not waited for where its name leads to a pipe: the save says that the file changed', async () => {
        await withScratch(async (directory) => {
            const [base, target] = [path.join(directory, 'base.db'), path.join(directory, 'copy.db')];
            writeDatabase(base);
            const snapshot = snapshotOf(base);
            fs.rmSync(base);
            execFileSync('mkfifo', [base]);
            const { files, waited } = watching(() => undefined);
            const error = await writePagedWritableOverlayToFile(files, base, target, snapshot)
                .then(() => undefined, (reason: Error) => reason);
            assert.equal(waited(), 0);
            assert.match(String(error?.message), /Database file changed on disk/);
            assert.deepEqual(fs.readdirSync(directory), ['base.db']);
        });
    });
});
