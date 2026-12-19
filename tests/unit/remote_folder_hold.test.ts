import './vscode_mock_setup';
import assert from 'node:assert/strict';
import { describe, it, mock } from 'node:test';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { leftoverSweeps, writeDatabaseSnapshotAtomically } from '../../src/atomicDatabaseWrite';
import { writePagedWritableOverlayToFile } from '../../src/pagedWritableSave';
import { adoptRuntimeKnowledge, knowledgeHere, remoteFolders, runtimeWriteLock, startRuntimeInBackground, stopRuntimeInBackground, type RemoteFoldersHeld } from '../../src/runtimeWriteLock';
import { binary, freshImage, noRuntime, posixOnly, save, standIn, tablesOf, withScratch } from './helpers/save-lock';

/** A database with one table, `name`. */
function databaseWith(file: string, name: string): void {
    const db = new DatabaseSync(file);
    db.exec(`CREATE TABLE ${name} (v); INSERT INTO ${name} VALUES (1)`);
    db.close();
}

/** `remoteFolders.hold` stood in for, noting when it holds and lets go, for the length of `run`. */
async function withHoldNoted(events: string[], run: () => Promise<void>): Promise<void> {
    const before = remoteFolders.hold;
    remoteFolders.hold = async (_fs, targetPath): Promise<RemoteFoldersHeld> => {
        events.push(`held ${path.basename(targetPath)}`);
        // What the save's file holds when the hold is let go.
        return { held: 3, missed: 0, release: () => { events.push(`released with ${tablesOf(targetPath)}`); } };
    };
    try {
        await run();
    } finally {
        remoteFolders.hold = before;
    }
}

/** The runtime at `at`, known to have started, with what it says noted in `said`, for the length of `run`. */
async function withStandIn(at: string, said: string[], run: () => Promise<void>): Promise<void> {
    const before = { binary: runtimeWriteLock.binary, log: runtimeWriteLock.log, waitMs: remoteFolders.waitMs };
    runtimeWriteLock.binary = at;
    runtimeWriteLock.log = (message) => { said.push(message); };
    adoptRuntimeKnowledge({ binary: at, answerWaitMs: 5_000, everStarted: true, cannotStart: false, silent: false });
    try {
        await run();
    } finally {
        runtimeWriteLock.binary = before.binary;
        runtimeWriteLock.log = before.log;
        remoteFolders.waitMs = before.waitMs;
    }
}

const share = String.raw`\\files\share\team\data\m.db`;
/** One line, empty, per start. */
const startsIn = (file: string): number => fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').length - 1 : 0;

async function untilExists(file: string): Promise<boolean> {
    for (let wait = 0; wait < 100 && !fs.existsSync(file); wait++) await new Promise((resolve) => setTimeout(resolve, 50));
    return fs.existsSync(file);
}

describe('the folders on the way to a save on a network share', () => {
    it('are held before an atomic save makes its copy, and let go after its rename', async () => {
        await withScratch(async (directory) => {
            const target = path.join(directory, 'held.db');
            databaseWith(target, 'old');
            const events: string[] = [];
            await withHoldNoted(events, async () => {
                await writeDatabaseSnapshotAtomically(fs, undefined, target, async (candidate) => {
                    events.push('copy made');
                    await fs.promises.writeFile(candidate, freshImage(directory));
                });
            });
            assert.deepEqual(events, ['held held.db', 'copy made', 'released with fresh']);
        });
    });

    it('are let go when an atomic save fails', async () => {
        await withScratch(async (directory) => {
            const target = path.join(directory, 'failed.db');
            databaseWith(target, 'old');
            const events: string[] = [];
            await withHoldNoted(events, async () => {
                await assert.rejects(writeDatabaseSnapshotAtomically(fs, undefined, target, async () => { throw new Error('no copy'); }), /no copy/);
            });
            assert.deepEqual(events, ['held failed.db', 'released with old']);
        });
    });

    it('are held before a paged save writes, and let go after it is in place', async () => {
        await withScratch(async (directory) => {
            const base = path.join(directory, 'base.db');
            const target = path.join(directory, 'paged.db');
            databaseWith(base, 'paged');
            databaseWith(target, 'old');
            const stats = fs.statSync(base, { bigint: true });
            const events: string[] = [];
            const files = Object.create(fs) as typeof fs;
            files.openSync = ((...args: Parameters<typeof fs.openSync>) => {
                if (String(args[0]) !== target && String(args[0]) !== base && !events.includes('copy opened')) events.push('copy opened');
                return fs.openSync(...args);
            }) as typeof fs.openSync;
            await withHoldNoted(events, async () => {
                await writePagedWritableOverlayToFile(files, base, target, {
                    chunkSize: 4096, logicalSize: Number(stats.size), baseLimit: Number(stats.size), dirtyBytes: 0, runs: [],
                    baseIdentity: { dev: stats.dev, ino: stats.ino, size: stats.size, mtimeNs: stats.mtimeNs, mode: stats.mode }
                });
            });
            assert.equal(events[0], 'held paged.db');
            assert.equal(events.at(-1), 'released with paged');
        });
    });

    it('are held on Windows only, and for a file on a share only', { skip: noRuntime }, async () => {
        // The bundled runtime, with each start of it counted: a stand-in is a
        // POSIX shell script, which Windows does not run.
        const said: string[] = [];
        let starts = 0;
        let byHolds: { starts: number; said: string[] } | undefined;
        const spawn = childProcess.spawn;
        const counted = mock.method(childProcess, 'spawn', ((command: string, ...rest: unknown[]) => {
            if (command === binary) starts++;
            return (spawn as (...args: unknown[]) => unknown)(command, ...rest);
        }) as typeof childProcess.spawn);
        try {
            await withStandIn(binary!, said, async () => {
                assert.equal(await remoteFolders.hold(fs, share, 'linux'), undefined);
                assert.equal(await remoteFolders.hold(fs, share, 'darwin'), undefined);
                assert.equal(await remoteFolders.hold(fs, String.raw`C:\Users\me\m.db`, 'win32'), undefined);
                assert.equal(await remoteFolders.hold(fs, String.raw`\\?\C:\Users\me\m.db`, 'win32'), undefined);
                assert.equal(await remoteFolders.hold(fs, String.raw`\\.\pipe\m.db`, 'win32'), undefined);
                byHolds = { starts, said: [...said] };
                // Control: a start of the runtime is counted.
                adoptRuntimeKnowledge({ binary: binary!, answerWaitMs: 5_000, everStarted: false, cannotStart: false, silent: false });
                startRuntimeInBackground();
                stopRuntimeInBackground();
            });
        } finally {
            counted.mock.restore();
        }
        assert.equal(byHolds?.starts, 0, 'no runtime was started');
        assert.deepEqual(byHolds?.said, []);
        assert.equal(starts, 1, 'a start of the runtime is counted');
    });

    it('are held for as long as the hold is kept, with the path and library sent', { skip: posixOnly }, async () => {
        await withScratch(async (directory) => {
            const request = path.join(directory, 'request.json');
            const released = path.join(directory, 'released');
            const said: string[] = [];
            const at = standIn(directory, [
                `printf '{"started":true}\\n'`,
                `IFS= read -r line; printf '%s\\n' "$line" > '${request}'`,
                `printf '{"held":5,"missed":0}\\n'`,
                'cat > /dev/null',
                `touch '${released}'`
            ].join('\n'), true);
            await withStandIn(at, said, async () => {
                const held = await remoteFolders.hold(fs, share, 'win32');
                assert.ok(held);
                assert.equal(held.held, 5);
                assert.equal(held.missed, 0);
                const sent = JSON.parse(fs.readFileSync(request, 'utf8')) as { path: string; library: string };
                assert.equal(sent.path, share);
                assert.equal(path.dirname(sent.library), path.dirname(at));
                assert.ok(!fs.existsSync(released), 'held until let go');
                held.release();
                assert.ok(await untilExists(released), 'let go once its input ends');
            });
            assert.deepEqual(said, []);
        });
    });

    it('says once that some folders could not be held, and the save goes on', { skip: posixOnly }, async () => {
        await withScratch(async (directory) => {
            const said: string[] = [];
            const at = standIn(directory, `printf '{"started":true}\\n'\nIFS= read -r line\nprintf '{"held":2,"missed":1}\\n'\ncat > /dev/null`, true);
            await withStandIn(at, said, async () => {
                for (let save = 0; save < 2; save++) {
                    const held = await remoteFolders.hold(fs, share, 'win32');
                    assert.equal(held?.missed, 1);
                    held?.release();
                }
            });
            assert.equal(said.length, 1);
            assert.match(said[0], /could not be held/);
        });
    });

    it('wait for a silent runtime once, after which no save waits for it', { skip: posixOnly }, async () => {
        await withScratch(async (directory) => {
            const starts = path.join(directory, 'starts');
            const said: string[] = [];
            const at = standIn(directory, `echo >> '${starts}'\nexec sleep 30`, true);
            await withStandIn(at, said, async () => {
                remoteFolders.waitMs = 300;
                const first = Date.now();
                assert.equal(await remoteFolders.hold(fs, share, 'win32'), undefined);
                assert.ok(Date.now() - first >= 250, 'the first save waited');
                assert.equal(knowledgeHere()?.silent, true, 'the runtime is silent for the lock too');
                const second = Date.now();
                assert.equal(await remoteFolders.hold(fs, share, 'win32'), undefined);
                assert.ok(Date.now() - second < 250, `the next save did not wait (${Date.now() - second} ms)`);
            });
            // The second save started the runtime again in the background only, as a lock does, never its own hold.
            assert.ok(startsIn(starts) <= 2, `${startsIn(starts)} starts`);
            assert.equal(said.filter((line) => /did not start in time/.test(line)).length, 1);
        });
    });

    it('are not asked again in the session after a hold that started and did not answer', { skip: posixOnly }, async () => {
        await withScratch(async (directory) => {
            const starts = path.join(directory, 'starts');
            const said: string[] = [];
            const at = standIn(directory, `echo >> '${starts}'\nprintf '{"started":true}\\n'\nexec sleep 30`, true);
            await withStandIn(at, said, async () => {
                remoteFolders.waitMs = 300;
                assert.equal(await remoteFolders.hold(fs, share, 'win32'), undefined);
                assert.equal(knowledgeHere()?.holdsFail, true);
                assert.equal(knowledgeHere()?.silent, false, 'the lock still goes through the runtime');
                const second = Date.now();
                assert.equal(await remoteFolders.hold(fs, share, 'win32'), undefined);
                assert.ok(Date.now() - second < 250, 'the next save did not wait');
            });
            assert.equal(startsIn(starts), 1);
            assert.equal(said.length, 1);
            assert.match(said[0], /not held during its saves/);
        });
    });

    it('take the answer of the bundled runtime whose library has no hold here as a hold not made', { skip: noRuntime || posixOnly }, async () => {
        await withScratch(async (directory) => {
            const starts = path.join(directory, 'starts');
            const said: string[] = [];
            const at = standIn(directory, `echo >> '${starts}'\nexec "$REAL" "$@"`, true);
            await withStandIn(at, said, async () => {
                assert.equal(await remoteFolders.hold(fs, share, 'win32'), undefined);
                assert.equal(await remoteFolders.hold(fs, share, 'win32'), undefined);
            });
            assert.equal(startsIn(starts), 1, 'one start of the runtime');
            assert.equal(said.length, 1);
            assert.match(said[0], /no such function: sqlite_explorer_hold_folders/);
        });
    });
});

/**
 * A folder of a real share by its UNC name (`\\\\server\\share\\folder`), for the
 * tests that hold its folders through the bundled runtime; Windows only.
 */
const shareFolder = process.env.SQLITE_EXPLORER_TEST_SHARE_DIR;
const onRealShare = process.platform !== 'win32' ? 'Windows only'
    : !shareFolder ? 'SQLITE_EXPLORER_TEST_SHARE_DIR names no share folder'
    : noRuntime;

/** Whether the folder at `from` can be renamed to `to` now (renamed back where it could). */
function renames(from: string, to: string): boolean {
    try {
        fs.renameSync(from, to);
    } catch {
        return false;
    }
    fs.renameSync(to, from);
    return true;
}

describe('the folders on the way to a file on a real share', () => {
    it('are held by the bundled runtime until the hold is let go, and a save there goes through it', { skip: onRealShare }, async () => {
        const top = path.join(shareFolder!, `hold-${process.pid}-${Date.now()}`);
        const inner = path.join(top, 'inner');
        const target = path.join(inner, 'm.db');
        fs.mkdirSync(inner, { recursive: true });
        const before = { binary: runtimeWriteLock.binary, log: runtimeWriteLock.log };
        const said: string[] = [];
        runtimeWriteLock.binary = binary;
        runtimeWriteLock.log = (message) => { said.push(message); };
        adoptRuntimeKnowledge({ binary: binary!, answerWaitMs: 20_000, everStarted: true, cannotStart: false, silent: false });
        let failure: unknown;
        try {
            databaseWith(target, 'old');
            // Control: with nothing held and nothing open, the folders can be renamed through the share.
            assert.ok(renames(inner, `${inner}-moved`), 'the inner folder renames while nothing holds it');
            const held = await remoteFolders.hold(fs, target, 'win32');
            assert.ok(held, said.join('\n'));
            assert.equal(held.missed, 0, said.join('\n'));
            assert.ok(held.held >= 2, `held ${held.held}`);
            try {
                assert.equal(renames(inner, `${inner}-moved`), false, 'the inner folder is held');
                assert.equal(renames(top, `${top}-moved`), false, 'the folder above it is held');
            } finally {
                held.release();
            }
            let free = false;
            for (let wait = 0; wait < 100 && !free; wait++) {
                free = renames(inner, `${inner}-moved`);
                if (!free) await new Promise((resolve) => setTimeout(resolve, 50));
            }
            assert.ok(free, 'the folders are let go once the hold is');
            // A save onto the file on the share, through the runtime's lock and hold.
            await save(target, freshImage(top));
            assert.equal(tablesOf(target), 'fresh');
            assert.deepEqual(said, []);
        } catch (error) {
            failure = error;
        }
        // The sweep a save starts holds the folders on a share too: the folder
        // is removed once it and any start of the runtime have ended. A
        // failure of the test is reported before one of the removal.
        await leftoverSweeps.pending;
        stopRuntimeInBackground();
        runtimeWriteLock.binary = before.binary;
        runtimeWriteLock.log = before.log;
        try {
            await fs.promises.rm(top, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
        } catch (error) {
            if (failure === undefined) throw error;
        }
        if (failure !== undefined) throw failure;
    });
});
