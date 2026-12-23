import './vscode_mock_setup';
import assert from 'node:assert/strict';
import { describe, it, mock } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import * as vscode from 'vscode';
import { writeDatabaseSnapshotAtomically } from '../../src/atomicDatabaseWrite';
import { assertNothingBesideNewDestination, captureWorkspaceFileGeneration, replaceWorkspaceFile } from '../../src/atomicWorkspaceWrite';
import { writePagedWritableOverlayToFile } from '../../src/pagedWritableSave';
import { unfinishedTransactionJournal, writeDatabase } from './helpers/rollback-journal';
import { freshImage, posixOnly, save, tablesOf, withScratch } from './helpers/save-lock';

/**
 * Save As to a name with no database under it, where a journal or a log is
 * already beside that name: SQLite takes such a file as part of whatever
 * database has the name.
 */

/** The log of a database in WAL mode while a connection has it open, with one table, `logged`. */
function logWithFrames(directory: string): Buffer {
    const file = path.join(directory, 'logged.db');
    const db = new DatabaseSync(file);
    try {
        db.exec('PRAGMA journal_mode = WAL; CREATE TABLE logged (v); INSERT INTO logged VALUES (1)');
        return fs.readFileSync(`${file}-wal`);
    } finally {
        db.close();
        fs.rmSync(file);
    }
}

function journalOf(directory: string): Buffer {
    const file = path.join(directory, 'other.db');
    writeDatabase(file);
    const journal = unfinishedTransactionJournal(file);
    fs.rmSync(file);
    assert.notEqual(journal[0], 0);
    return journal;
}

/** This machine's files, as a workspace's file system serves them; the URI of the one at `target`. */
function served(target: string): vscode.Uri {
    const uri = (at: string): vscode.Uri => ({
        scheme: 'vscode-vfs', authority: '', path: at, fsPath: at, query: '', fragment: '',
        with: (change: { path?: string }) => uri(change.path ?? at),
        toString: () => `vscode-vfs://${at}`
    }) as unknown as vscode.Uri;
    const reported = <T>(answer: () => T) => async (): Promise<T> => {
        try {
            return answer();
        } catch (error) {
            throw (error as NodeJS.ErrnoException).code === 'ENOENT' ? Object.assign(new Error('not there'), { code: 'FileNotFound' }) : error;
        }
    };
    const { fs: files } = vscode.workspace;
    // As VS Code's own disk provider: a link is typed with what it leads to, and alone where that is not there.
    mock.method(files, 'stat', (at: vscode.Uri) => reported(() => {
        const entry = fs.lstatSync(at.path);
        const link = entry.isSymbolicLink() ? vscode.FileType.SymbolicLink : 0;
        const found = link && fs.existsSync(at.path) ? fs.statSync(at.path) : entry;
        return { type: link | (found.isFile() ? vscode.FileType.File : 0), ctime: found.ctimeMs, mtime: found.mtimeMs, size: found.size };
    })());
    mock.method(files, 'readFile', (at: vscode.Uri) => reported(() => new Uint8Array(fs.readFileSync(at.path)))());
    mock.method(files, 'writeFile', (at: vscode.Uri, bytes: Uint8Array) => reported(() => fs.writeFileSync(at.path, bytes))());
    mock.method(files, 'rename', (from: vscode.Uri, to: vscode.Uri) => reported(() => fs.renameSync(from.path, to.path))());
    mock.method(files, 'delete', (at: vscode.Uri) => reported(() => fs.unlinkSync(at.path))());
    return uri(target);
}

const WAYS: Record<string, (directory: string, target: string) => Promise<unknown>> = {
    'a save of the whole database': (directory, target) => save(target, freshImage(directory)),
    'a paged save': (directory, target) => {
        const base = path.join(directory, 'base.db');
        fs.writeFileSync(base, freshImage(directory));
        const { dev, ino, size, mtimeNs, mode } = fs.statSync(base, { bigint: true });
        return writePagedWritableOverlayToFile(fs, base, target, {
            chunkSize: 4096, logicalSize: Number(size), baseLimit: Number(size), dirtyBytes: 0, runs: [],
            baseIdentity: { dev, ino, size, mtimeNs, mode }
        });
    },
    // The paths of a workspace's file system have forward slashes alone.
    ...(process.platform === 'win32' ? {} : {
        "a save through a workspace's file system": async (directory: string, target: string) => {
            const image = freshImage(directory);
            const uri = served(target);
            try {
                const generation = await captureWorkspaceFileGeneration(uri);
                await assertNothingBesideNewDestination(uri, generation);
                await replaceWorkspaceFile(uri, image, generation);
            } finally {
                mock.restoreAll();
            }
        }
    })
};

for (const [way, saveAs] of Object.entries(WAYS)) {
    describe(`${way} to a new name with a file already beside it`, () => {
        for (const [what, suffix, bytes] of [
            ['a journal of an unfinished transaction', '-journal', journalOf],
            ['a log that holds frames', '-wal', logWithFrames]
        ] as const) {
            for (const existing of [undefined, 'an empty file'] as const) {
                it(`is refused for ${what}, which stays${existing ? `, where ${existing} has the name` : ''}`, async () => {
                    await withScratch(async (directory) => {
                        const target = path.join(directory, 'copy.db');
                        const beside = target + suffix;
                        const left = bytes(directory);
                        fs.writeFileSync(beside, left);
                        if (existing) fs.writeFileSync(target, '');
                        const error = await saveAs(directory, target).then(() => undefined, (reason: Error) => reason);
                        if (existing && !error) {
                            // Written into, where nothing here reads its access entries (Linux).
                            assert.equal(tablesOf(target), 'fresh');
                            return;
                        }
                        assert.ok(error, 'the save must be refused');
                        assert.ok(error.message.includes(beside), error.message);
                        assert.match(error.message, /Save As to another name/);
                        assert.deepEqual(fs.readFileSync(beside), left);
                        assert.equal(existing ? fs.statSync(target).size : fs.existsSync(target), existing ? 0 : false);
                    });
                });
            }
        }

        it('is refused where the journal cannot be read, or its name leads to something other than a file', { skip: posixOnly || (process.getuid?.() === 0 && 'root reads every file') }, async () => {
            await withScratch(async (directory) => {
                const target = path.join(directory, 'copy.db');
                const journal = `${target}-journal`;
                fs.writeFileSync(journal, journalOf(directory), { mode: 0o000 });
                await assert.rejects(saveAs(directory, target), /Save As to another name/);
                fs.rmSync(journal);
                fs.symlinkSync(path.join(directory, 'elsewhere'), journal);
                await assert.rejects(saveAs(directory, target), /Save As to another name/);
                assert.equal(fs.existsSync(target), false);
            });
        });

        it('is made where what is beside it holds nothing', async () => {
            const journal = (directory: string) => journalOf(directory).fill(0, 0, 28);
            for (const [name, files] of Object.entries<Record<string, (directory: string) => Buffer>>({
                'nothing': {},
                'empty files': { '-journal': () => Buffer.alloc(0), '-wal': () => Buffer.alloc(0) },
                'a cleared journal': { '-journal': journal },
                'a log of its header alone': { '-wal': directory => logWithFrames(directory).subarray(0, 32) }
            })) {
                await withScratch(async (directory) => {
                    const target = path.join(directory, 'copy.db');
                    for (const [suffix, bytes] of Object.entries(files)) fs.writeFileSync(target + suffix, bytes(directory));
                    await saveAs(directory, target);
                    assert.equal(tablesOf(target), 'fresh', name);
                });
            }
        });
    });
}

describe('a save over the opened database, an empty file', () => {
    /** Saves an image with one table, `fresh`, over the opened `file`. */
    const saveOver = (directory: string, file: string) => writeDatabaseSnapshotAtomically(fs, file, file, async (candidate) => {
        await fs.promises.writeFile(candidate, freshImage(directory));
    });

    for (const [what, suffix, bytes] of [
        ['a journal of an unfinished transaction', '-journal', journalOf],
        ['a log that holds frames', '-wal', logWithFrames]
    ] as const) {
        it(`is refused where ${what} appeared beside it, which stays`, async () => {
            await withScratch(async (directory) => {
                const file = path.join(directory, 'opened.db');
                const left = bytes(directory);
                fs.writeFileSync(file, '');
                fs.writeFileSync(file + suffix, left);
                const error = await saveOver(directory, file).then(() => undefined, (reason: Error) => reason);
                if (!error && process.platform === 'linux') {
                    // Written into, where nothing here reads its access entries.
                    assert.equal(tablesOf(file), 'fresh');
                    return;
                }
                assert.ok(error?.message.includes(file + suffix), error?.message ?? 'the save must be refused');
                assert.deepEqual(fs.readFileSync(file + suffix), left);
                assert.equal(fs.statSync(file).size, 0);
            });
        });
    }

    it('is made where nothing is beside it', async () => {
        await withScratch(async (directory) => {
            const file = path.join(directory, 'opened.db');
            fs.writeFileSync(file, '');
            await saveOver(directory, file);
            assert.equal(tablesOf(file), 'fresh');
        });
    });
});
