import './vscode_mock_setup';
import assert from 'node:assert/strict';
import { describe, it, type TestContext } from 'node:test';
import fs from 'node:fs';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { acquireSqliteWriteLock, assertSidecarsUsableHere, writePagedWritableOverlayToFile, type PagedSaveWriteLockAcquirer } from '../../src/pagedWritableSave';
import { captureDatabaseFileGeneration, writeDatabaseSnapshotAtomically } from '../../src/atomicDatabaseWrite';
import { isMomentary } from '../../src/fileReplacementMetadata';
import { writeDatabase } from './helpers/rollback-journal';
import { freshImage, identity, noRuntime, posixOnly, readerElsewhere, root, runtime, save, standIn, tablesOf, withoutRuntime, withRuntime, withScratch, writable } from './helpers/save-lock';
import { entriesForOther, shareWithOther } from './helpers/access-entries';
import { withoutChild } from './helpers/save-child';
import { accessEntryTools } from '../../src/posixAccessEntries';
import { powerShellEnvironment } from '../../src/windowsFolderAccess';

// Linux reads a file's entries with getfacl alone, and a save says so when it is not there: what these
// saves log must not depend on that. macOS reads them through the runtime, which the last describe covers.
if (process.platform === 'linux') accessEntryTools.use = null;

// What is known of a runtime that could not be started is remembered for its
// path for the rest of the process: each test gives its own.
describe('a save\'s lock where the runtime cannot be started', () => {
    it('is taken in the extension host, which says so once', async () => {
        const lock = runtime;
        if (!lock) return assert.fail('the runtime lock is not there');
        await withScratch(async (directory) => {
            const target = path.join(directory, 'a.db');
            writeDatabase(target);
            const said: string[] = [];
            await withRuntime(async () => {
                for (let attempt = 0; attempt < 2; attempt++) {
                    const lock = await acquireSqliteWriteLock(target, { ...identity(target), warn: message => said.push(message) });
                    assert.equal(writable(target), false);
                    await lock.release();
                }
            }, path.join(directory, 'natives', 'none', 'tjs'));
            assert.equal(said.length, 1);
            assert.match(said[0], /could not be started/);
            assert.equal(writable(target), true);
        });
    });

    it('is tried again from the first save on while another connection holds the file', async () => {
        await withScratch(async (directory) => {
            const target = path.join(directory, 'a.db');
            writeDatabase(target);
            const reader = new DatabaseSync(target);
            reader.exec('BEGIN');
            reader.prepare('SELECT * FROM t').get();
            setTimeout(() => reader.exec('COMMIT'), 150);
            try {
                await withRuntime(async () => {
                    const lock = await acquireSqliteWriteLock(target, identity(target));
                    assert.equal(writable(target), false);
                    await lock.release();
                }, path.join(directory, 'natives', 'none', 'tjs'));
            } finally {
                reader.close();
            }
            assert.equal(writable(target), true);
        });
    });

    it('is refused, as for a moment, once another connection has held the file throughout', async () => {
        await withScratch(async (directory) => {
            const target = path.join(directory, 'a.db');
            writeDatabase(target);
            const reader = new DatabaseSync(target);
            reader.exec('BEGIN');
            reader.prepare('SELECT * FROM t').get();
            try {
                await withRuntime(() => assert.rejects(Promise.resolve().then(() => acquireSqliteWriteLock(target, identity(target))), (error: unknown) => {
                    assert.match((error as Error).message, /Cannot acquire the exclusive SQLite lock/);
                    assert.equal(isMomentary(error), true);
                    return true;
                }), path.join(directory, 'natives', 'none', 'tjs'));
            } finally {
                reader.close();
            }
        });
    });
});

/** Long enough for a stand-in to start on a busy machine. */
const WAIT_MS = 1000;
// The wait where a test needs the stand-in's answer heard: a start that a loaded machine makes slow is not
// taken for a silent one. Where a test needs silence, its stand-in never answers.
const ANSWERS_MS = 10 * WAIT_MS;

/** Saves `target` with the runtime at `at`, which has `waitMs` for each answer, and what the save logged. */
async function savedWith(at: string, target: string, image: Buffer, waitMs: number): Promise<{ said: string[]; ms: number }> {
    const said: string[] = [];
    const answerWait = runtime!.runtimeWriteLock.answerWaitMs;
    runtime!.runtimeWriteLock.answerWaitMs = waitMs;
    const started = performance.now();
    try {
        await withRuntime(() => writeDatabaseLogged(target, image, said), at);
    } finally {
        runtime!.runtimeWriteLock.answerWaitMs = answerWait;
    }
    return { said, ms: performance.now() - started };
}

const writeDatabaseLogged = (target: string, image: Buffer, said: string[]) =>
    save(target, image, (_level, message) => { said.push(message); });

/** Waits until `ready()`, for at most `ms`. */
async function until(ready: () => boolean, ms = 5 * WAIT_MS): Promise<void> {
    const end = performance.now() + ms;
    while (!ready() && performance.now() < end) await new Promise(resolve => setTimeout(resolve, 20));
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** A start of the runtime under test: the script it runs, whether a save made it, and whether its process has ended. */
type RuntimeStart = { by: 'save' | 'background'; script: string; closed: boolean };

/**
 * Each start of the runtime at `at` for the rest of the test `t`, in order, as this process makes it
 * (`spawn`, and `spawnSync` for the access lists' script). A start made in the background
 * (`startInBackground`, `checkLockInBackground`, `checkListsInBackground`) is waited for by no save;
 * one a save made for itself is, until it answers or its wait is over. Which of the two a save took
 * is read from these, not from how long it took. `instead`, where given, is asked first for each start
 * of `at` by `spawn`: what it returns is handed back as the process, and is not a start; what it throws is
 * thrown. (A second mock of `spawn` in the same test would be left in place when the test's mocks are
 * restored.)
 */
function runtimeStarts(t: TestContext, at: string, instead?: (args: Parameters<typeof childProcess.spawn>) => childProcess.ChildProcess | undefined) {
    const starts: RuntimeStart[] = [];
    const scriptOf = (args: unknown): string => path.basename(String((args as string[] | undefined)?.[1] ?? ''));
    const madeBy = (): RuntimeStart['by'] => {
        const limit = Error.stackTraceLimit;
        Error.stackTraceLimit = 64;
        const stack = String(new Error().stack);
        Error.stackTraceLimit = limit;
        return /\b(startInBackground|checkLockInBackground|checkListsInBackground)\b/.test(stack) ? 'background' : 'save';
    };
    const spawn = childProcess.spawn;
    t.mock.method(childProcess, 'spawn', (...args: Parameters<typeof childProcess.spawn>) => {
        if (args[0] !== at) return spawn.apply(childProcess, args);
        const handed = instead?.(args);
        if (handed) return handed;
        const start: RuntimeStart = { by: madeBy(), script: scriptOf(args[1]), closed: false };
        starts.push(start);
        const child = spawn.apply(childProcess, args);
        // Before the runtime's own listener, which ends the start, in the same turn.
        child.once('close', () => { start.closed = true; });
        return child;
    });
    const spawnSync = childProcess.spawnSync;
    t.mock.method(childProcess, 'spawnSync', (...args: Parameters<typeof childProcess.spawnSync>) => {
        if (args[0] === at) starts.push({ by: 'save', script: scriptOf(args[1]), closed: true });
        return spawnSync.apply(childProcess, args as never);
    });
    return {
        /** Every start so far, or those of `script`. */
        all: (script?: string): RuntimeStart[] => starts.filter(start => script === undefined || start.script === script),
        /** The scripts of the starts a save made for itself while `run` ran, with `run`'s result; only those of `script` where given. */
        async during<T extends object>(run: () => Promise<T>, script?: string): Promise<T & { own: string[] }> {
            const from = starts.length;
            const value = await run();
            const own = starts.slice(from).filter(start => start.by === 'save' && (script === undefined || start.script === script));
            return { ...value, own: own.map(start => start.script) };
        }
    };
}

describe('a save\'s lock where the runtime does not start in time', { skip: noRuntime || posixOnly }, () => {
    it('is taken in the extension host from then on without a wait, while the runtime is started in the background, one start at a time', async (t) => {
        await withScratch(async (directory) => {
            const target = path.join(directory, 'a.db');
            writeDatabase(target);
            const starts = path.join(directory, 'starts');
            const silent = standIn(directory, `echo >> '${starts}'\nexec sleep 30`);
            const startsSoFar = () => fs.existsSync(starts) ? fs.readFileSync(starts, 'utf8').length : 0;
            const made = runtimeStarts(t, silent);

            // One wait, for a start of its own.
            const first = await made.during(() => savedWith(silent, target, freshImage(directory), WAIT_MS), 'write-lock.js');
            assert.equal(tablesOf(target), 'fresh');
            assert.equal(startsSoFar(), 1);
            assert.deepEqual(first.own, ['write-lock.js']);
            assert.ok(first.ms >= WAIT_MS, `${first.ms} ms`);
            assert.ok(first.said.some(message => /did not start in time/.test(message)), first.said.join(' | '));

            // The next save starts nothing of its own, so waits for nothing, and starts the runtime once in the
            // background, which has three waits to answer here, so that the save after it comes within them.
            writeDatabase(target);
            const second = await made.during(() => savedWith(silent, target, freshImage(directory), 3 * WAIT_MS), 'write-lock.js');
            assert.equal(tablesOf(target), 'fresh');
            assert.deepEqual(second.own, []);
            assert.deepEqual(second.said, []);
            assert.deepEqual(made.all('write-lock.js').map(start => start.by), ['save', 'background']);
            await until(() => startsSoFar() === 2);
            assert.equal(startsSoFar(), 2);

            // While that start runs, no other.
            assert.equal(made.all('write-lock.js')[1].closed, false);
            writeDatabase(target);
            const third = await made.during(() => savedWith(silent, target, freshImage(directory), WAIT_MS), 'write-lock.js');
            assert.equal(tablesOf(target), 'fresh');
            assert.deepEqual(third.own, []);
            assert.equal(made.all('write-lock.js').length, 2);

            // Once it has been ended unanswered: still no wait, and another start in the background.
            await until(() => made.all('write-lock.js')[1].closed, 6 * WAIT_MS);
            assert.equal(made.all('write-lock.js')[1].closed, true);
            writeDatabase(target);
            const fourth = await made.during(() => savedWith(silent, target, freshImage(directory), WAIT_MS), 'write-lock.js');
            assert.equal(tablesOf(target), 'fresh');
            assert.deepEqual(fourth.own, []);
            assert.deepEqual(made.all('write-lock.js').map(start => start.by), ['save', 'background', 'background']);
            await until(() => startsSoFar() === 3);
            assert.equal(startsSoFar(), 3);
        });
    });

    it('is taken through the runtime again once its start in the background has said it started', async (t) => {
        await withScratch(async (directory) => {
            const target = path.join(directory, 'a.db');
            writeDatabase(target);
            const starts = path.join(directory, 'starts');
            const ends = path.join(directory, 'ends');
            const once = path.join(directory, 'once');
            // Silent the first time; the bundled runtime after that, with a mark once it has ended.
            const slowOnce = standIn(directory, `echo >> '${starts}'\nif [ ! -e '${once}' ]; then touch '${once}'; exec sleep 30; fi\n"$REAL" "$@"\necho >> '${ends}'`);
            const count = (file: string) => fs.existsSync(file) ? fs.readFileSync(file, 'utf8').length : 0;
            const made = runtimeStarts(t, slowOnce);

            await savedWith(slowOnce, target, freshImage(directory), WAIT_MS);
            assert.equal(count(starts), 1);

            writeDatabase(target);
            // Its start in the background answers, within its wait.
            const second = await made.during(() => savedWith(slowOnce, target, freshImage(directory), ANSWERS_MS), 'write-lock.js');
            assert.deepEqual(second.own, []);
            // The start in the background said it started, and ended without opening anything.
            await until(() => count(ends) === 1);
            assert.equal(count(starts), 2);
            assert.equal(count(ends), 1);

            writeDatabase(target);
            const third = await savedWith(slowOnce, target, freshImage(directory), ANSWERS_MS);
            assert.equal(tablesOf(target), 'fresh');
            assert.deepEqual(third.said, []);
            await until(() => count(ends) === 2);
            assert.equal(count(starts), 3);
            assert.equal(count(ends), 2);
        });
    });

    it('is taken in the extension host without a wait, and the runtime started in the background, when a runtime that started before ends without a word', async (t) => {
        await withScratch(async (directory) => {
            const target = path.join(directory, 'a.db');
            writeDatabase(target);
            const starts = path.join(directory, 'starts');
            const once = path.join(directory, 'once');
            // Starts as the bundled runtime the first time, and ends without a word after that.
            const startsOnce = standIn(directory, `echo >> '${starts}'\nif [ -e '${once}' ]; then exit 1; fi\ntouch '${once}'\nexec "$REAL" "$@"`);
            const startsSoFar = () => fs.readFileSync(starts, 'utf8').length;
            const made = runtimeStarts(t, startsOnce);

            await savedWith(startsOnce, target, freshImage(directory), ANSWERS_MS);
            assert.equal(startsSoFar(), 1);

            writeDatabase(target);
            const ended = await savedWith(startsOnce, target, freshImage(directory), WAIT_MS);
            assert.equal(tablesOf(target), 'fresh');
            assert.equal(startsSoFar(), 2);
            assert.ok(ended.said.some(message => /ended before it started/.test(message)), ended.said.join(' | '));

            writeDatabase(target);
            const third = await savedWith(startsOnce, target, freshImage(directory), WAIT_MS);
            assert.equal(tablesOf(target), 'fresh');
            assert.deepEqual(third.said, []);
            await until(() => startsSoFar() === 3);
            assert.equal(startsSoFar(), 3);

            // That start ended without a word too: the next save starts it again, without a wait.
            await until(() => made.all('write-lock.js')[2]?.closed === true);
            assert.deepEqual(made.all('write-lock.js').map(start => start.by), ['save', 'save', 'background']);
            assert.equal(made.all('write-lock.js')[2].closed, true);
            writeDatabase(target);
            const fourth = await made.during(() => savedWith(startsOnce, target, freshImage(directory), WAIT_MS), 'write-lock.js');
            assert.equal(tablesOf(target), 'fresh');
            assert.deepEqual(fourth.own, []);
            await until(() => startsSoFar() === 4);
            assert.equal(startsSoFar(), 4);
        });
    });

});

describe('a save\'s lock where the runtime said it started and then did not see the lock through', { skip: noRuntime || posixOnly }, () => {
    /** A stand-in that notes each start and runs `then`, or the bundled runtime once `healthy` is there. */
    function startsThen(directory: string, then: string) {
        const starts = path.join(directory, 'starts');
        const healthy = path.join(directory, 'healthy');
        return {
            at: standIn(directory, `echo >> '${starts}'\nif [ -e '${healthy}' ]; then exec "$REAL" "$@"; fi\n${then}`),
            starts: () => fs.existsSync(starts) ? fs.readFileSync(starts, 'utf8').length : 0,
            heal: () => fs.writeFileSync(healthy, '')
        };
    }

    it('is taken in the extension host after one wait, and by the saves after it without one, until a whole lock of the runtime\'s is seen through in the background', async (t) => {
        await withScratch(async (directory) => {
            const target = path.join(directory, 'a.db');
            writeDatabase(target);
            const stand = startsThen(directory, `printf '{"started":true}\\n'\nexec sleep 30`);
            const made = runtimeStarts(t, stand.at);
            const said: string[] = [];
            await withStartsInBackground(stand.at, WAIT_MS, said, async () => {
                // One wait, for a start of its own.
                const first = await made.during(() => writeDatabaseLoggedTimed(target, freshImage(directory)), 'write-lock.js');
                assert.equal(tablesOf(target), 'fresh');
                assert.deepEqual(first.own, ['write-lock.js']);
                assert.ok(first.ms >= WAIT_MS, `${first.ms} ms`);
                assert.ok(first.said.some(message => /started and then did not answer this save in time/.test(message)), first.said.join(' | '));
                assert.equal(stand.starts(), 1);
                assert.equal(runtime!.knowledgeHere()?.lockFails, true);
                assert.equal(runtime!.knowledgeHere()?.silent, false);

                // No wait; one lock of the runtime's is tried in the background, which it does not see through.
                writeDatabase(target);
                const second = await made.during(() => writeDatabaseLoggedTimed(target, freshImage(directory)), 'write-lock.js');
                assert.equal(tablesOf(target), 'fresh');
                assert.deepEqual(second.own, []);
                assert.deepEqual(second.said, []);
                assert.deepEqual(made.all('write-lock.js').map(start => start.by), ['save', 'background']);
                await until(() => made.all('write-lock.js')[1].closed, 4 * WAIT_MS);
                assert.equal(made.all('write-lock.js')[1].closed, true);
                assert.equal(stand.starts(), 2);
                assert.equal(runtime!.knowledgeHere()?.lockFails, true);

                // Once the runtime sees a lock through in the background, saves go through it again.
                runtime!.runtimeWriteLock.answerWaitMs = ANSWERS_MS;
                stand.heal();
                writeDatabase(target);
                const third = await made.during(() => writeDatabaseLoggedTimed(target, freshImage(directory)), 'write-lock.js');
                assert.deepEqual(third.own, []);
                await until(() => runtime!.knowledgeHere()?.lockFails === false);
                assert.equal(runtime!.knowledgeHere()?.lockFails, false);
                const before = stand.starts();
                writeDatabase(target);
                const fourth = await writeDatabaseLoggedTimed(target, freshImage(directory));
                assert.equal(tablesOf(target), 'fresh');
                assert.equal(stand.starts(), before + 1);
                assert.deepEqual(fourth.said, []);
            });
            assert.deepEqual(said, ['The bundled runtime started and then did not answer its save in time; saves take SQLite\'s lock outside it until it does.']);
            assert.deepEqual(fs.readdirSync(directory).filter(name => name.startsWith('a.db')), ['a.db']);
        });
    });

    for (const arm of ['ends', 'answers what cannot be read'] as const) {
        it(`is taken through another process of the runtime where one ${arm} after it said it started, and in the extension host where the next does too`, async () => {
            await withScratch(async (directory) => {
                const target = path.join(directory, 'a.db');
                writeDatabase(target);
                const once = path.join(directory, 'once');
                const failing = arm === 'ends' ? `printf '{"started":true}\\n'\nexit 0` : `printf '{"started":true}\\nnot an answer\\n'\nexec sleep 30`;
                // The first start fails; the second is the bundled runtime.
                const flaky = startsThen(directory, `if [ ! -e '${once}' ]; then : > '${once}'; ${failing.replace(/\n/g, '; ')}; fi\nexec "$REAL" "$@"`);
                const said: string[] = [];
                await withStartsInBackground(flaky.at, WAIT_MS, said, async () => {
                    const saved = await writeDatabaseLoggedTimed(target, freshImage(directory));
                    assert.equal(tablesOf(target), 'fresh');
                    assert.equal(flaky.starts(), 2);
                    assert.deepEqual(saved.said, []);
                    assert.equal(runtime!.knowledgeHere()?.lockFails, false);
                });
                assert.deepEqual(said, []);
            });
            await withScratch(async (directory) => {
                const target = path.join(directory, 'a.db');
                writeDatabase(target);
                const failing = arm === 'ends' ? `printf '{"started":true}\\n'\nexit 0` : `printf '{"started":true}\\nnot an answer\\n'\nexec sleep 30`;
                const always = startsThen(directory, failing);
                const said: string[] = [];
                await withStartsInBackground(always.at, WAIT_MS, said, async () => {
                    const saved = await writeDatabaseLoggedTimed(target, freshImage(directory));
                    assert.equal(tablesOf(target), 'fresh');
                    assert.equal(always.starts(), 2);
                    assert.ok(saved.said.some(message => /started and then did not answer this save in time/.test(message)), saved.said.join(' | '));
                    assert.equal(runtime!.knowledgeHere()?.lockFails, true);
                });
            });
        });
    }

    it('is taken again in the extension host where the runtime gives no answer when asked whether it still holds it', async () => {
        await withScratch(async (directory) => {
            const target = path.join(directory, 'a.db');
            writeDatabase(target);
            // Answers the open and the lock without taking it, then nothing.
            const stand = startsThen(directory, `printf '{"started":true}\\n{"recorded":false}\\n{"locked":true}\\n'\nexec sleep 30`);
            const said: string[] = [];
            await withStartsInBackground(stand.at, WAIT_MS, said, async () => {
                const saved = await writeDatabaseLoggedTimed(target, freshImage(directory));
                assert.equal(tablesOf(target), 'fresh');
                assert.ok(saved.said.some(message => /no longer held the save's lock/.test(message)), saved.said.join(' | '));
                assert.equal(runtime!.knowledgeHere()?.lockFails, true);
            });
        });
    });

    it('is refused where the runtime answers that it cannot take the lock, as before', async () => {
        await withScratch(async (directory) => {
            const target = path.join(directory, 'a.db');
            writeDatabase(target);
            const before = fs.readFileSync(target);
            const stand = startsThen(directory, `printf '{"started":true}\\n{"recorded":false}\\n{"locked":false,"error":"disk I/O error","errno":10}\\n'\nexit 0`);
            const said: string[] = [];
            await withStartsInBackground(stand.at, ANSWERS_MS, said, async () => {
                await assert.rejects(writeDatabaseLoggedTimed(target, freshImage(directory)), (error: Error) => {
                    assert.match(error.message, /Cannot acquire the exclusive SQLite lock/);
                    assert.match(String(error.cause), /disk I\/O error/);
                    return true;
                });
                assert.notEqual(runtime!.knowledgeHere()?.lockFails, true);
            });
            assert.deepEqual(fs.readFileSync(target), before);
            assert.equal(stand.starts(), 1);
        });
    });
});

/** With the runtime at `at`, its waits set to `waitMs` and what a start in the background says kept in `said`, for the length of `run`. */
async function withStartsInBackground<T>(at: string, waitMs: number, said: string[], run: () => Promise<T>): Promise<T> {
    const lock = runtime!.runtimeWriteLock;
    const [answerWait, log] = [lock.answerWaitMs, lock.log];
    lock.answerWaitMs = waitMs;
    lock.log = message => { said.push(message); };
    try {
        return await withRuntime(run, at);
    } finally {
        lock.answerWaitMs = answerWait;
        lock.log = log;
    }
}

// The extension host makes this start when its first WebAssembly worker is made (save_lock_worker.test.ts).
describe('the runtime\'s first start, in the background before any save', { skip: noRuntime || posixOnly }, () => {
    it('is waited for by a save made while it is pending, instead of a start of the save\'s own, and a silent runtime costs no later save a wait', async (t) => {
        await withScratch(async (directory) => {
            const target = path.join(directory, 'a.db');
            writeDatabase(target);
            const starts = path.join(directory, 'starts');
            const silent = standIn(directory, `echo >> '${starts}'\nexec sleep 30`);
            const startsSoFar = () => fs.existsSync(starts) ? fs.readFileSync(starts, 'utf8').length : 0;
            const made = runtimeStarts(t, silent);
            const said: string[] = [];
            const saves: { said: string[]; own: string[]; heardBefore: number }[] = [];
            const save = async () => {
                const log: string[] = [];
                const { own } = await made.during(() => writeDatabaseLogged(target, freshImage(directory), log).then(() => ({})), 'write-lock.js');
                // What the start in the background had found by the time the save ended.
                saves.push({ said: log, own, heardBefore: said.length });
                assert.equal(tablesOf(target), 'fresh');
                writeDatabase(target);
            };
            await withStartsInBackground(silent, 2 * WAIT_MS, said, async () => {
                runtime!.startRuntimeInBackground();
                // Once the start has said it was started, and before its wait is over.
                await until(() => startsSoFar() === 1);
                assert.deepEqual(said, []);
                assert.equal(made.all('write-lock.js')[0].closed, false);
                // It waits for that start, and ends once that start is found silent; it starts nothing of its own.
                await save();
                assert.deepEqual(saves[0].own, []);
                assert.equal(saves[0].heardBefore, 1);
                // Starts nothing of its own either, so waits for nothing.
                await save();
                assert.deepEqual(saves[1].own, []);
            });
            // The first start, then one in the background after it said nothing; none for a save.
            await until(() => startsSoFar() === 2);
            assert.equal(startsSoFar(), 2);
            assert.deepEqual(made.all('write-lock.js').map(start => start.by), ['background', 'background']);
            assert.deepEqual(said, ['The bundled runtime did not start in time; saves take SQLite\'s lock outside it until it does.']);
            assert.deepEqual(saves.flatMap(save => save.said), []);
        });
    });

    it('lets the next save go through the runtime once it has said it started', async () => {
        await withScratch(async (directory) => {
            const target = path.join(directory, 'a.db');
            writeDatabase(target);
            const starts = path.join(directory, 'starts');
            const answering = standIn(directory, `echo >> '${starts}'\nexec "$REAL" "$@"`);
            const said: string[] = [];
            await withStartsInBackground(answering, ANSWERS_MS, said, async () => {
                runtime!.startRuntimeInBackground();
                await save(target, freshImage(directory));
            });
            assert.equal(tablesOf(target), 'fresh');
            // The first start and the save's own.
            assert.equal(fs.readFileSync(starts, 'utf8').length, 2);
            assert.deepEqual(said, []);
        });
    });

    it('says once that a runtime that cannot be started is not used, and no save says it again', async () => {
        await withScratch(async (directory) => {
            const target = path.join(directory, 'a.db');
            writeDatabase(target);
            const missing = path.join(directory, 'natives', 'missing', 'tjs');
            const said: string[] = [];
            const saved = await withStartsInBackground(missing, WAIT_MS, said, async () => {
                runtime!.startRuntimeInBackground();
                await sleep(200);
                return writeDatabaseLoggedTimed(target, freshImage(directory));
            });
            assert.equal(tablesOf(target), 'fresh');
            assert.deepEqual(said, ['The bundled runtime could not be started; saves take SQLite\'s lock and make their copies outside it.']);
            assert.deepEqual(saved.said, []);
        });
    });

    it('teaches nothing when it is ended before it answers, at deactivation', async () => {
        await withScratch(async (directory) => {
            const target = path.join(directory, 'a.db');
            writeDatabase(target);
            const starts = path.join(directory, 'starts');
            const startsSoFar = () => fs.existsSync(starts) ? fs.readFileSync(starts, 'utf8').split('\n').filter(Boolean).length : 0;
            // Answers a second after it starts.
            const slow = standIn(directory, `echo $$ >> '${starts}'\nsleep 1\nexec "$REAL" "$@"`);
            const running = (pid: number): boolean => {
                try {
                    process.kill(pid, 0);
                    return true;
                } catch {
                    return false;
                }
            };
            const said: string[] = [];
            const saved = await withStartsInBackground(slow, 3 * WAIT_MS, said, async () => {
                runtime!.startRuntimeInBackground();
                await until(() => startsSoFar() === 1);
                runtime!.stopRuntimeInBackground();
                // The start is ended, not left to run.
                const first = Number(fs.readFileSync(starts, 'utf8').trim());
                await until(() => !running(first));
                assert.equal(running(first), false);
                return writeDatabaseLoggedTimed(target, freshImage(directory));
            });
            assert.equal(tablesOf(target), 'fresh');
            // The save started the runtime itself and went through it: the ended start left it neither silent nor unable to start.
            assert.equal(startsSoFar(), 2);
            assert.deepEqual(said, []);
            assert.deepEqual(saved.said, []);
        });
    });
});


describe('a runtime whose process the system does not make', { skip: noRuntime || posixOnly }, () => {
    const NOT_FOR_NOW = 'The bundled runtime could not be started for now; saves take SQLite\'s lock outside it until it can.';
    const RETRY_MS = 1500;

    /** The runtime's wait before it is tried again set to `RETRY_MS`, for the length of `run`. */
    async function withRetryAfter<T>(run: () => Promise<T>): Promise<T> {
        const lock = runtime!.runtimeWriteLock;
        const retryAfter = lock.retryAfterMs;
        lock.retryAfterMs = RETRY_MS;
        try {
            return await run();
        } finally {
            lock.retryAfterMs = retryAfter;
        }
    }

    // Node throws some spawn errors at once and reports others on a process
    // that has no pipes. Refused for now: no save waits, and once the wait is
    // over the next save starts the runtime in the background; once it has
    // answered, the save after that goes through it.
    for (const how of ['refused at once', 'made without pipes'] as const) {
        it(`passes it over without a wait and tries it again in the background after a while (${how})`, async (t) => {
            await withScratch(async (directory) => {
                const target = path.join(directory, 'a.db');
                writeDatabase(target);
                const starts = path.join(directory, 'starts');
                const startsSoFar = () => fs.existsSync(starts) ? fs.readFileSync(starts, 'utf8').length : 0;
                const go = path.join(directory, 'go');
                // Answers only once the test lets it, so that the save made meanwhile ends while it is pending.
                const counted = standIn(directory, `printf x >> '${starts}'\nwhile [ ! -e '${go}' ]; do sleep 0.02; done\nexec "$REAL" "$@"`);
                const said: string[] = [];
                // The first start is refused; the starts after it are made.
                let spawns = 0;
                const made = runtimeStarts(t, counted, (args) => {
                    if (spawns++ > 0) return undefined;
                    if (how === 'refused at once') throw Object.assign(new Error('spawn EPERM'), { code: 'EPERM', syscall: 'spawn' });
                    const refused = Object.assign(new EventEmitter(), { stdin: null, stdout: null, stderr: null, kill: () => true });
                    process.nextTick(() => refused.emit('error', Object.assign(new Error('spawn EMFILE'), { code: 'EMFILE', syscall: `spawn ${args[0]}` })));
                    return refused as unknown as childProcess.ChildProcess;
                });
                // Its answer has ten waits here: it comes when the test lets it, not when its wait is over.
                const saves = await withRetryAfter(() => withStartsInBackground(counted, 10 * WAIT_MS, said, async () => {
                    assert.doesNotThrow(() => runtime!.startRuntimeInBackground());
                    await until(() => runtime!.knowledgeHere()?.retryAfter !== undefined);
                    // Within the wait: in the extension host, and nothing is started.
                    const retryAt = runtime!.knowledgeHere()?.retryAfter;
                    assert.ok(retryAt !== undefined);
                    const within = await made.during(() => writeDatabaseLoggedTimed(target, freshImage(directory)));
                    if (Date.now() < retryAt) assert.equal(made.all().length, 0);
                    else t.diagnostic('the save within the wait ended after it');
                    await sleep(Math.max(0, retryAt - Date.now()) + 100);
                    // After it: in the extension host still, and the runtime is started in the background, once.
                    const after = await made.during(() => writeDatabaseLoggedTimed(target, freshImage(directory)));
                    assert.deepEqual(made.all('write-lock.js').map(start => start.by), ['background']);
                    assert.equal(made.all('write-lock.js')[0].closed, false);
                    fs.writeFileSync(go, '');
                    await until(() => runtime!.knowledgeHere()?.everStarted === true);
                    assert.equal(startsSoFar(), 1);
                    // Then through the runtime.
                    const through = await made.during(() => writeDatabaseLoggedTimed(target, freshImage(directory)), 'write-lock.js');
                    assert.equal(startsSoFar(), 2);
                    return [within, after, through];
                }));
                assert.equal(tablesOf(target), 'fresh');
                // Nothing of its own for a save while the runtime is passed over, so no wait; the lock's start once it is not.
                assert.deepEqual(saves.map(save => save.own), [[], [], ['write-lock.js']]);
                for (const save of saves) assert.deepEqual(save.said, []);
                assert.deepEqual(said, [NOT_FOR_NOW]);
            });
        });
    }

    it('is not tried again when its process was made and ended without a word', async (t) => {
        await withScratch(async (directory) => {
            const target = path.join(directory, 'a.db');
            writeDatabase(target);
            const starts = path.join(directory, 'starts');
            const startsSoFar = () => fs.existsSync(starts) ? fs.readFileSync(starts, 'utf8').length : 0;
            const ending = standIn(directory, `printf x >> '${starts}'\nexit 1`);
            const made = runtimeStarts(t, ending);
            const said: string[] = [];
            const saved = await withRetryAfter(() => withStartsInBackground(ending, WAIT_MS, said, async () => {
                runtime!.startRuntimeInBackground();
                await until(() => runtime!.knowledgeHere()?.cannotStart === true);
                await sleep(RETRY_MS + 100);
                return made.during(() => writeDatabaseLoggedTimed(target, freshImage(directory)));
            }));
            assert.equal(tablesOf(target), 'fresh');
            // Nothing started for the save, and nothing in the background after the first start.
            assert.deepEqual(saved.own, []);
            assert.deepEqual(made.all().map(start => start.by), ['background']);
            assert.equal(startsSoFar(), 1);
            assert.deepEqual(said, ['The bundled runtime could not be started; saves take SQLite\'s lock and make their copies outside it.']);
        });
    });

    it('takes back from a save in a worker only what is worse than what is known', async () => {
        const at = path.join(root, 'natives', 'not-started', 'tjs');
        await withRuntime(async () => {
            const knowledge = { binary: at, answerWaitMs: WAIT_MS, everStarted: false, silent: false };
            const now = Date.now();
            runtime!.learnRuntime({ ...knowledge, cannotStart: true, retryAfter: now + 2000 });
            assert.equal(runtime!.knowledgeHere()?.retryAfter, now + 2000);
            runtime!.learnRuntime({ ...knowledge, cannotStart: true, retryAfter: now + 1000 });
            assert.equal(runtime!.knowledgeHere()?.retryAfter, now + 2000);
            runtime!.learnRuntime({ ...knowledge, cannotStart: false });
            assert.equal(runtime!.knowledgeHere()?.cannotStart, true);
            // Cannot start in this session: what is refused for now does not undo it.
            runtime!.learnRuntime({ ...knowledge, cannotStart: true });
            runtime!.learnRuntime({ ...knowledge, cannotStart: true, retryAfter: now + 3000 });
            assert.equal(runtime!.knowledgeHere()?.cannotStart, true);
            assert.equal(runtime!.knowledgeHere()?.retryAfter, undefined);
        }, at);
    });
});

async function writeDatabaseLoggedTimed(target: string, image: Buffer): Promise<{ said: string[]; ms: number }> {
    const said: string[] = [];
    const started = performance.now();
    await writeDatabaseLogged(target, image, said);
    return { said, ms: performance.now() - started };
}

describe('a paged save that takes the lock in the extension host', { skip: posixOnly }, () => {
    /** A paged save of `base` with nothing changed, onto `target`, taking its lock with `acquireWriteLock`. */
    function pagedSave(base: string, target: string, acquireWriteLock: PagedSaveWriteLockAcquirer, signal?: AbortSignal) {
        const stats = fs.statSync(base, { bigint: true });
        return writePagedWritableOverlayToFile(fs, base, target, {
            chunkSize: 4096,
            logicalSize: Number(stats.size),
            baseLimit: Number(stats.size),
            dirtyBytes: 0,
            runs: [],
            baseIdentity: { dev: stats.dev, ino: stats.ino, size: stats.size, mtimeNs: stats.mtimeNs, mode: stats.mode }
        }, undefined, acquireWriteLock, signal);
    }

    // Each refused attempt in this process is tried again after a short wait,
    // up to the seven attempts the first save shows; a cancelled save stops
    // before its next attempt and ends as cancelled. The two lock steps: a save
    // onto the file it was read from, and one onto another existing database.
    for (const onto of ['itself', 'another database'] as const) {
        it(`stops trying for the lock once it is cancelled (onto ${onto})`, async (t) => {
            await withScratch(async (directory) => {
                const base = path.join(directory, 'base.db');
                const target = onto === 'itself' ? base : path.join(directory, 'a.db');
                writeDatabase(base);
                if (target !== base) writeDatabase(target);
                const before = fs.readFileSync(target);
                // An attempt is a call of the acquirer where this process takes the lock, and a check
                // before each attempt where a child of the save's takes it (saveChildHost.ts).
                let calls = 0;
                let checks = 0;
                let attempts = 0;
                const counted: PagedSaveWriteLockAcquirer = (databasePath, lockedFile) => {
                    attempts = Math.max(++calls, checks);
                    return acquireSqliteWriteLock(databasePath, lockedFile && {
                        ...lockedFile,
                        beforeEachAttempt: () => {
                            lockedFile.beforeEachAttempt?.();
                            attempts = Math.max(calls, ++checks);
                        }
                    });
                };
                const attempt = (signal?: AbortSignal) => withoutRuntime(() => pagedSave(base, target, counted, signal))
                    .then(() => undefined, (error: unknown) => error as Error);
                // Another program that keeps the file: the lock is refused for as long as the save tries.
                const reader = await readerElsewhere(target);
                try {
                    const whole = await attempt();
                    assert.match(String(whole), /Cannot acquire the exclusive SQLite lock/);
                    const every = attempts;
                    attempts = calls = checks = 0;
                    const cancel = new AbortController();
                    // Cancelled once its first attempt has been made.
                    const cancelled = setInterval(() => { if (attempts > 0) cancel.abort(); }, 5);
                    const started = performance.now();
                    let failure: Error | undefined;
                    try {
                        failure = await attempt(cancel.signal);
                    } finally {
                        clearInterval(cancelled);
                    }
                    t.diagnostic(`cancelled after ${attempts} of ${every} attempts, in ${Math.round(performance.now() - started)} ms`);
                    assert.equal(failure?.name, 'AbortError', String(failure));
                    assert.ok(attempts >= 1 && attempts < every, `${attempts} of ${every} attempts`);
                } finally {
                    await reader.letGo();
                }
                assert.deepEqual(fs.readFileSync(target), before);
            });
        });
    }
});

// macOS: a save reads and sets stored access lists with another script of the
// runtime (natives/access-entries.js), before it takes its lock. Each start of
// it follows what is known of the runtime, as the lock's does.
describe('the access lists of a save, read through the runtime', { skip: noRuntime || (process.platform === 'darwin' ? false : 'macOS only') }, () => {
    const LATE = 'The bundled runtime did not start in time; saves take SQLite\'s lock outside it until it does.';

    /** A stand-in that notes its process and script each time it starts, then runs `then`, for every script. */
    function noting(directory: string, then: string) {
        const log = path.join(directory, 'starts');
        const at = standIn(directory, `echo "$$ $2" >> '${log}'\n${then}`, true);
        const started = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : []).map(line => {
            const [pid, script] = line.split(' ');
            return { pid: Number(pid), script: path.basename(script ?? '') };
        });
        return { at, started, lists: () => started().filter(start => start.script === 'access-entries.js').length };
    }
    const endAll = (pids: number[]): void => {
        for (const pid of pids) {
            try {
                process.kill(pid, 'SIGKILL');
            } catch {
                // Ended.
            }
        }
    };

    it('costs a save one wait at most where the runtime says nothing, and no later save any', async (t) => {
        await withScratch(async (directory) => {
            const target = path.join(directory, 'a.db');
            writeDatabase(target);
            shareWithOther(target);
            const shared = entriesForOther(target);
            assert.equal(shared.length, 1);
            const silent = noting(directory, 'exec sleep 30');
            const made = runtimeStarts(t, silent.at);
            const said: string[] = [];
            try {
                const saves = await withStartsInBackground(silent.at, WAIT_MS, said, async () => {
                    const first = await made.during(() => writeDatabaseLoggedTimed(target, freshImage(directory)));
                    const second = await made.during(() => writeDatabaseLoggedTimed(target, freshImage(directory)));
                    // What the lock started in the background meanwhile ends unanswered.
                    await until(() => made.all('write-lock.js')[0]?.closed === true, 4 * WAIT_MS);
                    assert.deepEqual(made.all('write-lock.js').map(start => [start.by, start.closed]), [['background', true]]);
                    return [first, second];
                });
                assert.equal(tablesOf(target), 'fresh');
                // Another program read and set the lists: the new file keeps the old one's entry.
                assert.deepEqual(entriesForOther(target), shared);
                // The first waits once, for the lists' start it made; the second starts nothing, so waits for nothing.
                assert.ok(saves[0].ms >= WAIT_MS, `${saves[0].ms} ms`);
                assert.deepEqual(saves.map(save => save.own), [['access-entries.js'], []]);
                // The first save's first start for the lists, and none once it had said nothing.
                assert.equal(silent.lists(), 1, JSON.stringify(silent.started()));
                assert.deepEqual(said, [LATE]);
                assert.deepEqual(saves.flatMap(save => save.said), []);
            } finally {
                endAll(silent.started().map(start => start.pid));
            }
        });
    });

    it('goes on without the runtime, for its lists as for its lock, where the runtime says it started and then nothing, and the next save waits for neither', async (t) => {
        await withScratch(async (directory) => {
            const target = path.join(directory, 'a.db');
            writeDatabase(target);
            shareWithOther(target);
            const shared = entriesForOther(target);
            const stand = noting(directory, `case "$2" in */access-entries.js) echo started;; *) printf '{"started":true}\\n';; esac\nexec sleep 30`);
            const made = runtimeStarts(t, stand.at);
            const said: string[] = [];
            try {
                await withStartsInBackground(stand.at, WAIT_MS, said, async () => {
                    await writeDatabaseLoggedTimed(target, freshImage(directory));
                    assert.equal(tablesOf(target), 'fresh');
                    // The system's programs read and set the lists instead: the new file keeps the old one's entry.
                    assert.deepEqual(entriesForOther(target), shared);
                    // Each of the runtime's scripts is passed over for itself, and the runtime is not silent.
                    assert.equal(runtime!.knowledgeHere()?.silent, false);
                    assert.equal(runtime!.knowledgeHere()?.lockFails, true);
                    assert.equal(runtime!.knowledgeHere()?.listsFail, true);
                    const second = await made.during(() => writeDatabaseLoggedTimed(target, freshImage(directory)));
                    assert.equal(tablesOf(target), 'fresh');
                    assert.deepEqual(entriesForOther(target), shared);
                    assert.deepEqual(second.own, []);
                });
                assert.ok(stand.lists() >= 1, JSON.stringify(stand.started()));
            } finally {
                endAll(stand.started().map(start => start.pid));
            }
        });
    });

    // The lock's script is started as each arm's rule says; the lists' script never, except through a first
    // start the save waited for.
    for (const arm of ['cannot be started', 'refused a process for now', 'silent', 'making its first start'] as const) {
        it(arm === 'making its first start'
            ? 'waits for the runtime\'s first start, and reads a save\'s access lists through it'
            : `starts nothing for a save's access lists while the runtime ${arm === 'silent' ? 'says nothing' : arm}`, async (t) => {
            await withScratch(async (directory) => {
                const target = path.join(directory, 'a.db');
                writeDatabase(target);
                const once = path.join(directory, 'once');
                const stand = noting(directory, arm === 'cannot be started'
                    ? 'exit 1'
                    : `if [ ! -e '${once}' ]; then : > '${once}'; ${arm === 'making its first start' ? 'sleep 1; ' : ''}fi\nexec "$REAL" "$@"`);
                const made = runtimeStarts(t, stand.at);
                const said: string[] = [];
                try {
                    // The first start answers after a second, within its wait.
                    const saved = await withStartsInBackground(stand.at, arm === 'making its first start' ? 3 * WAIT_MS : WAIT_MS, said, async () => {
                        const knowledge = { binary: stand.at, answerWaitMs: WAIT_MS, everStarted: false, cannotStart: false, silent: false };
                        if (arm === 'cannot be started') {
                            runtime!.startRuntimeInBackground();
                            await until(() => runtime!.knowledgeHere()?.cannotStart === true);
                        } else if (arm === 'refused a process for now') {
                            runtime!.adoptRuntimeKnowledge({ ...knowledge, cannotStart: true, retryAfter: Date.now() + 60_000 });
                        } else if (arm === 'silent') {
                            runtime!.adoptRuntimeKnowledge({ ...knowledge, silent: true });
                        } else {
                            runtime!.startRuntimeInBackground();
                            await until(() => stand.started().length === 1);
                        }
                        return made.during(() => writeDatabaseLoggedTimed(target, freshImage(directory)));
                    });
                    assert.equal(tablesOf(target), 'fresh');
                    if (arm === 'making its first start') {
                        // A save made during the first start waits for what is left of it, and then goes through
                        // the runtime that answered, for its lock and for its lists.
                        assert.deepEqual(saved.own.filter(script => script === 'write-lock.js'), ['write-lock.js']);
                        if (process.platform === 'darwin') assert.ok(stand.lists() > 0, JSON.stringify(stand.started()));
                        assert.equal(saved.own.filter(script => script === 'access-entries.js').length, stand.lists());
                    } else {
                        assert.equal(stand.lists(), 0, JSON.stringify(stand.started()));
                        assert.deepEqual(saved.own, []);
                    }
                } finally {
                    endAll(stand.started().map(start => start.pid));
                }
            });
        });
    }
});

/** The rollback journal of a transaction on another database (page size 4096), which SQLite plays back: its first pages read 'other value'. */
function otherDatabasesJournal(directory: string): string {
    const file = path.join(directory, 'other.db');
    const db = new DatabaseSync(file);
    db.exec("PRAGMA page_size = 4096; CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO items VALUES (1, 'other value')");
    db.exec("PRAGMA synchronous = OFF; BEGIN; UPDATE items SET name = 'x'; CREATE TABLE pad (a)");
    // Read and written, not copied: Windows refuses a copy of a file SQLite holds open for writing.
    fs.writeFileSync(path.join(directory, 'other-journal'), fs.readFileSync(`${file}-journal`));
    db.exec('ROLLBACK');
    db.close();
    fs.rmSync(file);
    return path.join(directory, 'other-journal');
}

/** The write-ahead log of another database (page size 4096), whose pages read 'other value'. */
function otherDatabasesLog(directory: string): string {
    const file = path.join(directory, 'other.db');
    const db = new DatabaseSync(file);
    db.exec("PRAGMA page_size = 4096; PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO items VALUES (1, 'other value')");
    fs.writeFileSync(path.join(directory, 'other-wal'), fs.readFileSync(`${file}-wal`));
    db.close();
    fs.rmSync(file, { force: true });
    return path.join(directory, 'other-wal');
}

/** What the first row of `items` reads in the file open at `fd`, read whole from its start, without what is beside it. */
function valueThrough(fd: number, directory: string): string {
    const size = fs.fstatSync(fd).size;
    const bytes = Buffer.alloc(size);
    for (let at = 0; at < size;) at += fs.readSync(fd, bytes, at, size - at, at);
    const copy = path.join(directory, 'read-back.db');
    fs.writeFileSync(copy, bytes);
    const db = new DatabaseSync(copy, { readOnly: true });
    try {
        return (db.prepare('SELECT name FROM items WHERE id = 1').get() as { name: string }).name;
    } finally {
        db.close();
        fs.rmSync(copy);
    }
}

/**
 * Runs `run` with SQLite's read-write opens of `file` in this process
 * preceded, once, by `put`, which runs in this process
 * before that open.
 */
async function withPutAtOpen<T>(file: string, put: () => void, run: () => Promise<T>): Promise<T> {
    const sqlite = require('node:sqlite') as { DatabaseSync: typeof DatabaseSync };
    const Real = sqlite.DatabaseSync;
    let done = false;
    sqlite.DatabaseSync = class extends Real {
        constructor(...args: ConstructorParameters<typeof DatabaseSync>) {
            if (!done && args[0] === file && !(args[1] as { readOnly?: boolean } | undefined)?.readOnly) {
                done = true;
                put();
            }
            super(...args);
        }
    };
    try {
        return await run();
    } finally {
        sqlite.DatabaseSync = Real;
    }
}

describe('a save\'s lock taken in the extension host', () => {
    it('holds the names beside a database not in WAL mode against every other handle while SQLite opens it (Windows)', { skip: process.platform !== 'win32' && 'Windows only' }, async () => {
        await withScratch(async (directory) => {
            const target = path.join(directory, 'a.db');
            writeDatabase(target);
            const tried: string[] = [];
            await withPutAtOpen(target, () => {
                for (const suffix of ['-journal', '-wal']) {
                    const name = target + suffix;
                    for (const [what, act] of [
                        ['open', () => fs.closeSync(fs.openSync(name, 'r'))],
                        ['rename', () => fs.renameSync(name, path.join(directory, `moved${suffix}`))],
                        ['remove', () => fs.unlinkSync(name)]
                    ] as const) {
                        try {
                            act();
                            tried.push(`${what} ${suffix}: done`);
                        } catch (error) {
                            tried.push(`${what} ${suffix}: ${(error as NodeJS.ErrnoException).code}`);
                        }
                    }
                }
            }, () => withoutRuntime(() => save(target, freshImage(directory))));
            assert.equal(tablesOf(target), 'fresh');
            assert.ok(tried.length === 6 && tried.every(line => !line.endsWith(': done')), tried.join(' | '));
            assert.deepEqual(fs.readdirSync(directory).filter(name => name.startsWith('a.db')), ['a.db']);
        });
    });

    it('makes the log beside a database in WAL mode with this account\'s own access list, not its folder\'s, while SQLite opens it (Windows)', { skip: process.platform !== 'win32' && 'Windows only' }, async () => {
        await withScratch(async (directory) => {
            // What is made in the folder lets every user (BUILTIN\\Users) read it.
            const users = 'S-1-5-32-545';
            childProcess.execFileSync('icacls', [directory, '/grant', `*${users}:(OI)(CI)R`], { stdio: 'ignore' });
            const target = path.join(directory, 'a.db');
            writeDatabase(target);
            const db = new DatabaseSync(target);
            db.exec('PRAGMA journal_mode = WAL');
            db.close();
            const accounts = (file: string): string[] => childProcess.execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
                `(Get-Acl -LiteralPath '${file.replace(/'/g, "''")}').Access | ForEach-Object { $_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value }`
            ], { encoding: 'utf8', env: powerShellEnvironment() }).split(/\r?\n/).filter(Boolean);
            let atOpen: string[] | undefined;
            await withPutAtOpen(target, () => {
                atOpen = accounts(`${target}-wal`);
            }, () => withoutRuntime(() => save(target, freshImage(directory))));
            assert.equal(tablesOf(target), 'fresh');
            // The control: the database has the folder's entry.
            assert.ok(accounts(target).includes(users));
            assert.ok(atOpen !== undefined && !atOpen.includes(users), JSON.stringify(atOpen));
        });
    });

    for (const suffix of ['-journal', '-wal'] as const) {
        for (const mode of ['delete', 'wal'] as const) {
            it(`keeps a ${suffix === '-journal' ? 'rollback journal' : 'write-ahead log'} that another database left beside the file under a free name out of the file SQLite opens (journal mode ${mode})`, async () => {
                await withScratch(async (directory) => {
                    const elsewhere = path.join(directory, 'elsewhere');
                    fs.mkdirSync(elsewhere);
                    const target = path.join(directory, 'items.db');
                    const db = new DatabaseSync(target);
                    db.exec(`PRAGMA page_size = 4096; PRAGMA journal_mode = ${mode}; CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO items VALUES (1, 'own value')`);
                    db.close();
                    const theirs = suffix === '-journal' ? otherDatabasesJournal(elsewhere) : otherDatabasesLog(elsewhere);
                    // Under a name nothing has yet, never in place of a file.
                    let put = '';
                    // The old file, read after the save: through a descriptor kept on it, or on Windows, which
                    // refuses to replace a file another handle has open, through a second name made for it.
                    const oldName = path.join(elsewhere, 'old-items.db');
                    if (process.platform === 'win32') fs.linkSync(target, oldName);
                    const old = process.platform === 'win32' ? undefined : fs.openSync(target, 'r');
                    try {
                        await withPutAtOpen(target, () => {
                            try {
                                fs.linkSync(theirs, target + suffix);
                                put = 'put';
                            } catch (error) {
                                put = String((error as NodeJS.ErrnoException).code);
                            }
                        // SQLite's open in this process: the name is put at it (helpers/save-child).
                        }, () => withoutChild(() => withoutRuntime(() => save(target, freshImage(directory)))));
                        assert.equal(put, 'EEXIST');
                        assert.equal(tablesOf(target), 'fresh');
                        const through = old ?? fs.openSync(oldName, 'r');
                        try {
                            assert.equal(valueThrough(through, elsewhere), 'own value');
                        } finally {
                            if (old === undefined) fs.closeSync(through);
                        }
                    } finally {
                        if (old !== undefined) fs.closeSync(old);
                    }
                    assert.deepEqual(fs.readdirSync(directory).sort(), ['elsewhere', 'items.db']);
                });
            });
        }
    }

    // Closing any descriptor of a file ends every lock the process holds on it (POSIX).
    it('closes no descriptor of the file it saves onto while its own SQLite holds the lock on that file', { skip: posixOnly }, async (t) => {
        const held = new Set<object>();
        const exec = DatabaseSync.prototype.exec;
        const close = DatabaseSync.prototype.close;
        t.mock.method(DatabaseSync.prototype, 'exec', function (this: DatabaseSync, sql: string) {
            const result = exec.call(this, sql);
            if (/BEGIN EXCLUSIVE/.test(sql)) held.add(this);
            if (/^\s*ROLLBACK/.test(sql)) held.delete(this);
            return result;
        });
        t.mock.method(DatabaseSync.prototype, 'close', function (this: DatabaseSync) {
            held.delete(this);
            return close.call(this);
        });
        let locked: string | undefined;
        const closedUnderLock: string[] = [];
        // Closes of other files while the lock was held: the audit saw the lock.
        let closedOthers = 0;
        const look = (fd: number, how: string): void => {
            if (held.size === 0 || locked === undefined) return;
            closedOthers++;
            try {
                const { dev, ino } = fs.fstatSync(fd, { bigint: true });
                if (`${dev}:${ino}` === locked) {
                    closedOthers--;
                    closedUnderLock.push(how);
                }
            } catch {
                // Not open.
            }
        };
        const closeSync = fs.closeSync;
        t.mock.method(fs, 'closeSync', (fd: number) => { look(fd, 'closeSync'); return closeSync(fd); });
        // A file handle's close is its own, made with it.
        const open = fs.promises.open;
        t.mock.method(fs.promises, 'open', async (...args: Parameters<typeof fs.promises.open>) => {
            const handle = await open(...args);
            const close = handle.close;
            Object.assign(handle, { close: () => { look(handle.fd, 'FileHandle.close'); return close.call(handle); } });
            return handle;
        });
        await withScratch(async (directory) => {
            const real = fs.realpathSync(directory);
            const target = path.join(real, 'a.db');
            const base = path.join(real, 'base.db');
            const pagedOnto = (from: string, onto: string) => {
                const stats = fs.statSync(from, { bigint: true });
                return writePagedWritableOverlayToFile(fs, from, onto, {
                    chunkSize: 4096, logicalSize: Number(stats.size), baseLimit: Number(stats.size), dirtyBytes: 0, runs: [],
                    baseIdentity: { dev: stats.dev, ino: stats.ino, size: stats.size, mtimeNs: stats.mtimeNs, mode: stats.mode }
                });
            };
            for (const [what, run] of [
                ['a save of a document onto its own file', () => {
                    writeDatabase(target);
                    const generation = captureDatabaseFileGeneration(fs, target, fs.statSync(target, { bigint: true }), fs.readFileSync(target));
                    return writeDatabaseSnapshotAtomically(fs, target, target, async (candidate) => {
                        await fs.promises.writeFile(candidate, freshImage(directory));
                    }, undefined, undefined, generation);
                }],
                ['a paged save onto another database', () => {
                    writeDatabase(target);
                    fs.writeFileSync(base, freshImage(directory));
                    return pagedOnto(base, target);
                }],
                ['a paged save onto its own file', () => {
                    fs.writeFileSync(target, freshImage(directory));
                    return pagedOnto(target, target);
                }]
            ] as const) {
                const before = closedUnderLock.length;
                // The lock held by this process's own SQLite, as where no child of the save's can be made (helpers/save-child).
                await withoutChild(() => withoutRuntime(async () => {
                    const saving = run();
                    const { dev, ino } = fs.statSync(target, { bigint: true });
                    locked = `${dev}:${ino}`;
                    await saving;
                }));
                assert.equal(tablesOf(target), 'fresh', what);
                assert.deepEqual(closedUnderLock.slice(before), [], what);
            }
            assert.ok(closedOthers > 0, 'no close was seen while the lock was held');
        });
    });

    it('leaves a journal that is there before it as it was, and on Windows takes one that holds nothing to recover away where it can', async () => {
        await withScratch(async (directory) => {
            const windows = process.platform === 'win32';
            for (const [arm, bytes, kept] of [
                ['empty', Buffer.alloc(0), false],
                // Its first byte 0: nothing SQLite would recover, whatever follows.
                ['cleared', Buffer.concat([Buffer.alloc(1), Buffer.alloc(511, 'n')]), false],
                // Another program keeps it open without sharing its removal, as SQLite does: it cannot be taken away.
                ['held open', Buffer.concat([Buffer.alloc(1), Buffer.alloc(511, 'n')]), true]
            ] as const) {
                const folder = path.join(directory, arm.replace(' ', '-'));
                fs.mkdirSync(folder);
                const target = path.join(folder, 'a.db');
                const journal = `${target}-journal`;
                writeDatabase(target);
                fs.writeFileSync(journal, bytes);
                const before = fs.statSync(journal, { bigint: true }).ino;
                const keeper = kept ? new DatabaseSync(path.toNamespacedPath(journal), { readOnly: true }) : undefined;
                try {
                    await withoutRuntime(() => save(target, freshImage(folder)));
                } finally {
                    keeper?.close();
                }
                assert.equal(tablesOf(target), 'fresh', arm);
                if (windows && !kept) {
                    // Windows: taken away before SQLite opens the file (`freeJournalName`).
                    assert.deepEqual(fs.readdirSync(folder).sort(), ['a.db'], arm);
                } else {
                    assert.equal(fs.statSync(journal, { bigint: true }).ino, before, arm);
                    assert.deepEqual(fs.readFileSync(journal), bytes, arm);
                    assert.deepEqual(fs.readdirSync(folder).sort(), ['a.db', 'a.db-journal'], arm);
                }
            }
        });
    });

    it('takes away a log index, or a log too short for one frame, that the rule beside the database refuses, and leaves one another connection has open, or a longer log, refused (Windows)', { skip: process.platform !== 'win32' && 'Windows' }, async () => {
        await withScratch(async (directory) => {
            const icacls = (...args: string[]): void => {
                const done = childProcess.spawnSync('icacls', args, { encoding: 'utf8' });
                assert.equal(done.status, 0, `${done.stdout}${done.stderr}`);
            };
            const outcomes: Record<string, { said: string; there: boolean; fresh: boolean; logged: string[] }> = {};
            for (const [arm, suffix, bytes, held] of [
                ['log index', '-shm', 32768, false],
                ['log index another connection has open', '-shm', 32768, true],
                ['log header', '-wal', 32, false]
            ] as const) {
                const folder = path.join(directory, arm.replace(/ /g, '-'));
                fs.mkdirSync(folder);
                const target = path.join(folder, 'a.db');
                const made = new DatabaseSync(target);
                made.exec("PRAGMA page_size = 4096; PRAGMA journal_mode = WAL; CREATE TABLE t (v); INSERT INTO t VALUES ('own')");
                made.close();
                fs.writeFileSync(target + suffix, Buffer.alloc(bytes));
                // Everyone may change it, whatever its folder hands down; the database's list does not let Everyone.
                icacls(target + suffix, '/grant', '*S-1-1-0:(M)');
                const reader = held ? new DatabaseSync(target, { readOnly: true }) : undefined;
                reader?.prepare('SELECT count(*) FROM t').get();
                const logged: string[] = [];
                const log = runtime!.runtimeWriteLock.log;
                runtime!.runtimeWriteLock.log = (line: string) => { logged.push(line); };
                try {
                    const said = await withoutRuntime(() => save(target, freshImage(folder))).then(() => 'saved', (error: Error) => error.message);
                    outcomes[arm] = { said, there: fs.existsSync(target + suffix), fresh: tablesOf(target) === 'fresh', logged };
                } finally {
                    runtime!.runtimeWriteLock.log = log;
                    reader?.close();
                }
            }
            for (const arm of ['log index', 'log header'] as const) {
                const { said, fresh, logged } = outcomes[arm]!;
                assert.equal(said, 'saved', arm);
                assert.equal(fresh, true, arm);
                assert.equal(logged.filter(line => /removed '.*a\.db-(shm|wal)', a file that accounts that may not change the database could change/.test(line)).length, 1, arm);
            }
            // Control: one another connection keeps open stays refused, and nothing is written.
            const { said, there, fresh, logged } = outcomes['log index another connection has open']!;
            assert.match(said, /can be changed by accounts that cannot change the database/);
            assert.equal(there, true);
            assert.equal(fresh, false);
            assert.deepEqual(logged.filter(line => /removed '/.test(line)), []);

            // A log is too short for a frame below 32 + 24 bytes and the page size, the smaller of the database's (4096) and
            // the one its header names; a save refuses a longer one for its frames first, so the check is asked alone.
            const header = (pageSize: number): Buffer => {
                const bytes = Buffer.alloc(32);
                bytes.writeUInt32BE(0x377f0682, 0);
                bytes.writeUInt32BE(3007000, 4);
                bytes.writeUInt32BE(pageSize, 8);
                return bytes;
            };
            for (const [arm, named, bytes, removed] of [
                ['a byte short of a frame', undefined, 32 + 24 + 4096 - 1, true],
                ['a frame', undefined, 32 + 24 + 4096, false],
                ['a byte short of a frame its header names', 512, 32 + 24 + 512 - 1, true],
                ['a frame its header names', 512, 32 + 24 + 512, false],
                ['a frame of the database beside a header that names a larger page', 65536, 32 + 24 + 4096, false]
            ] as const) {
                const folder = path.join(directory, `alone-${arm.replace(/ /g, '-')}`);
                fs.mkdirSync(folder);
                const target = path.join(folder, 'a.db');
                const made = new DatabaseSync(target);
                made.exec("PRAGMA page_size = 4096; PRAGMA journal_mode = WAL; CREATE TABLE t (v); INSERT INTO t VALUES ('own')");
                made.close();
                const log = Buffer.alloc(bytes);
                if (named !== undefined) header(named).copy(log);
                fs.writeFileSync(target + '-wal', log);
                icacls(target + '-wal', '/grant', '*S-1-1-0:(M)');
                if (removed) {
                    assertSidecarsUsableHere(target);
                    assert.equal(fs.existsSync(target + '-wal'), false, arm);
                } else {
                    assert.throws(() => assertSidecarsUsableHere(target), /can be changed by accounts that cannot change the database/, arm);
                    assert.deepEqual(fs.readFileSync(target + '-wal'), log, arm);
                }
            }
        });
    });

    it('leaves nothing of its own beside the file when another connection holds it', async () => {
        await withScratch(async (directory) => {
            const target = path.join(directory, 'a.db');
            writeDatabase(target);
            const reader = await readerElsewhere(target);
            try {
                assert.throws(() => acquireSqliteWriteLock(target), (error: unknown) => {
                    assert.match((error as Error).message, /Cannot acquire the exclusive SQLite lock/);
                    return true;
                });
                assert.deepEqual(fs.readdirSync(directory), ['a.db']);
            } finally {
                await reader.letGo();
            }
        });
    });
});
