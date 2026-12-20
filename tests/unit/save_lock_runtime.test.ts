import './vscode_mock_setup';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { acquireSqliteWriteLock, writePagedWritableOverlayToFile } from '../../src/pagedWritableSave';
import { isMomentary } from '../../src/fileReplacementMetadata';
import { unfinishedTransactionJournal, writeDatabase } from './helpers/rollback-journal';
import { writeDatabaseSnapshotAtomically } from '../../src/atomicDatabaseWrite';
import { binary, freshImage, identity, lockedAtRename, noRuntime, posixOnly, readerElsewhere, relayingStandIn, runtime, save, saveInto, standIn, tablesOf, withoutRuntime, withRuntime, withScratch, writable } from './helpers/save-lock';

/**
 * A save onto an existing SQLite database takes SQLite's exclusive lock on it
 * first. Where the extension bundles its runtime, that lock is taken there,
 * by the runtime's SQLite, and only on the file the save resolved.
 */

describe('a save\'s SQLite lock taken by the bundled runtime', { skip: noRuntime }, () => {
    it('holds the file it was given until it is let go', async () => {
        await withScratch(async (directory) => {
            const target = path.join(directory, 'a.db');
            writeDatabase(target);
            await withRuntime(async () => {
                const lock = await acquireSqliteWriteLock(target, identity(target));
                assert.equal(writable(target), false);
                await lock.release();
                assert.equal(writable(target), true);
            });
        });
    });

    it('lets go of a file other than the one it was given before reading from it', async () => {
        await withScratch(async (directory) => {
            const given = path.join(directory, 'given.db');
            const other = path.join(directory, 'other.db');
            writeDatabase(given);
            writeDatabase(other);
            const journal = unfinishedTransactionJournal(other);
            fs.writeFileSync(`${other}-journal`, journal);
            await withRuntime(async () => {
                await assert.rejects(
                    Promise.resolve().then(() => acquireSqliteWriteLock(other, identity(given))),
                    /the name leads to another file/
                );
            });
            // Nothing was read from it: its journal is where it was, and the file is free.
            assert.deepEqual(fs.readFileSync(`${other}-journal`), journal);
            fs.rmSync(`${other}-journal`);
            assert.equal(writable(other), true);
        });
    });

    it('tries again while another connection holds the file, and says when it held it throughout', async (t) => {
        await withScratch(async (directory) => {
            const target = path.join(directory, 'a.db');
            writeDatabase(target);
            const reader = new DatabaseSync(target);
            reader.exec('BEGIN');
            reader.prepare('SELECT * FROM t').get();
            await withRuntime(async () => {
                const lock = Promise.resolve(acquireSqliteWriteLock(target, identity(target)));
                setTimeout(() => reader.exec('COMMIT'), 60);
                await (await lock).release();

                reader.exec('BEGIN');
                reader.prepare('SELECT * FROM t').get();
                try {
                    await assert.rejects(Promise.resolve(acquireSqliteWriteLock(target, identity(target))), (error: unknown) => {
                        assert.match((error as Error).message, /Cannot acquire the exclusive SQLite lock/);
                        assert.equal(isMomentary(error), true);
                        return true;
                    });
                } finally {
                    reader.close();
                }
            });
        });
    });

});

/** A paged save of `base` as it is over the existing database at `target`. */
function pagedSave(base: string, target: string, signal?: AbortSignal, logger?: (level: 'warn', message: string, error?: unknown) => void) {
    const stats = fs.statSync(base, { bigint: true });
    return writePagedWritableOverlayToFile(fs, base, target, {
        chunkSize: 4096,
        logicalSize: Number(stats.size),
        baseLimit: Number(stats.size),
        dirtyBytes: 0,
        runs: [],
        baseIdentity: { dev: stats.dev, ino: stats.ino, size: stats.size, mtimeNs: stats.mtimeNs, mode: stats.mode }
    }, logger, undefined, signal);
}

describe('a save whose lock the runtime no longer holds when it renames', { skip: noRuntime || posixOnly }, () => {
    it('takes the lock again in the extension host, and saves', async () => {
        await withScratch(async (directory) => {
            const target = path.join(directory, 'a.db');
            writeDatabase(target);
            const said: string[] = [];
            await withRuntime(
                () => save(target, freshImage(directory), (_level, message) => { said.push(message); }),
                relayingStandIn(directory, true)
            );
            assert.equal(tablesOf(target), 'fresh');
            assert.ok(said.some(message => /no longer held the save's lock/.test(message)), said.join(' | '));
            assert.deepEqual(fs.readdirSync(directory).filter(name => name.startsWith('a.db')), ['a.db']);
        });
    });

    it('takes the lock again in the extension host as a paged save, and saves', async () => {
        await withScratch(async (directory) => {
            const base = path.join(directory, 'base.db');
            const target = path.join(directory, 'b.db');
            fs.writeFileSync(base, freshImage(directory));
            writeDatabase(target);
            await withRuntime(() => pagedSave(base, target), relayingStandIn(directory, true));
            assert.deepEqual(fs.readFileSync(target), fs.readFileSync(base));
        });
    });

    it('takes the lock again in the extension host before it writes into its target, and saves', async () => {
        await withScratch(async (directory) => {
            const target = path.join(directory, 'a.db');
            writeDatabase(target);
            await withRuntime(() => saveInto(target, freshImage(directory)), relayingStandIn(directory, true));
            assert.equal(tablesOf(target), 'fresh');
        });
    });

    for (const kind of ['atomic', 'paged'] as const) {
        it(`renames ${kind === 'paged' ? 'a paged save ' : ''}under a lock where the runtime ends right after it says it still holds the lock`, async () => {
            await withScratch(async (directory) => {
                const target = path.join(fs.realpathSync(directory), 'a.db');
                writeDatabase(target);
                const base = path.join(directory, 'base.db');
                if (kind === 'paged') fs.writeFileSync(base, freshImage(directory));
                const said: string[] = [];
                const asked = lockedAtRename(target);
                try {
                    await withRuntime(
                        () => kind === 'paged'
                            ? pagedSave(base, target, undefined, (_level, message) => { said.push(message); })
                            : save(target, freshImage(directory), (_level, message) => { said.push(message); }),
                        relayingStandIn(directory, 'after held')
                    );
                } finally {
                    asked.stop();
                }
                // Another process could not take the file as it was renamed onto.
                assert.deepEqual(asked.answers, ['locked']);
                if (kind === 'paged') assert.deepEqual(fs.readFileSync(target), fs.readFileSync(base));
                else assert.equal(tablesOf(target), 'fresh');
                // Taken again here once the runtime had said it held it.
                assert.ok(said.some(message => /no longer held the save's lock/.test(message)), said.join(' | '));
            });
        });
    }

    for (const kind of ['atomic', 'paged'] as const) {
        it(`is refused${kind === 'paged' ? ' as a paged save' : ''}, and leaves the file as it was, where the runtime ends right after it says it holds the lock and another connection holds a lock on the file then`, async (t) => {
            await withScratch(async (directory) => {
                const target = path.join(fs.realpathSync(directory), 'a.db');
                writeDatabase(target);
                const before = fs.readFileSync(target);
                const base = path.join(directory, 'base.db');
                if (kind === 'paged') fs.writeFileSync(base, freshImage(directory));
                // As this process's SQLite goes to take the lock, another connection holds RESERVED.
                let other: DatabaseSync | undefined;
                const exec = DatabaseSync.prototype.exec;
                t.mock.method(DatabaseSync.prototype, 'exec', function (this: DatabaseSync, sql: string) {
                    if (other === undefined && /BEGIN EXCLUSIVE/.test(sql)) {
                        other = new DatabaseSync(target);
                        exec.call(other, 'BEGIN IMMEDIATE');
                    }
                    return exec.call(this, sql);
                });
                try {
                    await assert.rejects(withRuntime(
                        () => kind === 'paged' ? pagedSave(base, target) : save(target, freshImage(directory)),
                        relayingStandIn(directory, 'after held')
                    ), /Cannot acquire the exclusive SQLite lock/);
                } finally {
                    other?.close();
                }
                assert.ok(other, 'no connection took a lock');
                assert.deepEqual(fs.readFileSync(target), before);
            });
        });
    }

    it('renames under the runtime\'s own lock, taking none in the extension host, where the runtime holds it', async () => {
        await withScratch(async (directory) => {
            const target = path.join(fs.realpathSync(directory), 'a.db');
            writeDatabase(target);
            const said: string[] = [];
            const asked = lockedAtRename(target);
            try {
                await withRuntime(() => save(target, freshImage(directory), (_level, message) => { said.push(message); }), relayingStandIn(directory, false));
            } finally {
                asked.stop();
            }
            assert.deepEqual(asked.answers, ['locked']);
            assert.equal(tablesOf(target), 'fresh');
            assert.deepEqual(said, []);
        });
    });

    it('is refused, and leaves the file as it was, where another connection has taken the file once the runtime let it go', async () => {
        await withScratch(async (directory) => {
            const target = path.join(directory, 'a.db');
            writeDatabase(target);
            const before = fs.readFileSync(target);
            const readerPid = path.join(directory, 'reader-pid');
            // Ends the runtime once it has the lock, and passes that on only once another process reads the file.
            const relay = path.join(directory, 'relay-then-reader.js');
            fs.writeFileSync(relay, `
const { spawn } = require('child_process');
const fs = require('fs');
const [real, target, pidFile, ...args] = process.argv.slice(2);
const runtime = spawn(real, args, { stdio: ['pipe', 'pipe', 'ignore'] });
process.stdin.pipe(runtime.stdin);
runtime.stdin.on('error', () => {});
let seen = '';
let locked = false;
runtime.stdout.on('data', chunk => {
    seen += chunk;
    if (locked) return;
    if (!seen.includes('"locked":true')) return process.stdout.write(chunk);
    locked = true;
    // Kept running until the answer is passed on.
    setInterval(() => {}, 1000);
    runtime.once('close', () => {
        const reader = spawn(process.execPath, ['-e', "const { DatabaseSync } = require('node:sqlite'); const c = new DatabaseSync(process.argv[1], { readOnly: true }); c.exec('BEGIN'); c.prepare('SELECT count(*) FROM sqlite_schema').get(); process.stdout.write('held\\\\n'); setTimeout(() => {}, 20000);", target], { stdio: ['ignore', 'pipe', 'ignore'] });
        fs.writeFileSync(pidFile, String(reader.pid));
        reader.stdout.once('data', () => process.stdout.write(chunk, () => process.exit(0)));
    });
    runtime.kill('SIGKILL');
});
`);
            try {
                await withRuntime(
                    () => assert.rejects(save(target, freshImage(directory)), /Cannot acquire the exclusive SQLite lock/),
                    standIn(directory, `exec '${process.execPath}' '${relay}' "$REAL" '${target}' '${readerPid}' "$@"`)
                );
            } finally {
                if (fs.existsSync(readerPid)) process.kill(Number(fs.readFileSync(readerPid, 'utf8')), 'SIGKILL');
            }
            assert.ok(fs.existsSync(readerPid));
            assert.deepEqual(fs.readFileSync(target), before);
            assert.deepEqual(fs.readdirSync(directory).filter(name => name.startsWith('a.db')), ['a.db']);
        });
    });

    it('goes through, as either save, while the runtime holds the lock to the end', async () => {
        await withScratch(async (directory) => {
            const target = path.join(directory, 'a.db');
            const base = path.join(directory, 'base.db');
            const other = path.join(directory, 'b.db');
            writeDatabase(target);
            writeDatabase(base);
            writeDatabase(other);
            const relaying = relayingStandIn(directory, false);
            await withRuntime(async () => {
                await save(target, freshImage(directory));
                await pagedSave(base, other);
            }, relaying);
            assert.equal(tablesOf(target), 'fresh');
            assert.deepEqual(fs.readFileSync(other), fs.readFileSync(base));
        });
    });
});

/** A stand-in that counts its starts, one for each attempt at the lock, and runs the bundled runtime. */
function counting(directory: string): { at: string; starts(): number } {
    const starts = path.join(directory, 'starts');
    return {
        at: standIn(directory, `echo >> '${starts}'\nexec "$REAL" "$@"`),
        starts: () => fs.existsSync(starts) ? fs.readFileSync(starts, 'utf8').length : 0
    };
}

describe('a save onto an existing database through the runtime\'s lock', { skip: noRuntime }, () => {
    // Beside another program that keeps the file, a save's attempts at the
    // lock run their whole schedule (630 ms of waits) and end refused, which
    // the first save shows. A cancelled save stops before its next attempt and
    // ends as cancelled. A stand-in counts the attempts where one can run (not
    // on Windows); there the AbortError alone tells the two apart, since the
    // schedule ends in a refusal.
    for (const kind of ['atomic', 'paged'] as const) {
        it(`stops trying for the lock once it is cancelled (${kind} save)`, async (t) => {
            await withScratch(async (directory) => {
                const base = path.join(directory, 'base.db');
                const target = path.join(directory, 'a.db');
                writeDatabase(base);
                writeDatabase(target);
                const before = fs.readFileSync(target);
                const image = freshImage(directory);
                const counter = posixOnly ? undefined : counting(directory);
                const attempt = (signal?: AbortSignal) => withRuntime(() => kind === 'atomic'
                    ? writeDatabaseSnapshotAtomically(fs, undefined, target, async (candidate) => {
                        await fs.promises.writeFile(candidate, image);
                    }, signal)
                    : pagedSave(base, target, signal), counter?.at ?? binary).then(() => undefined, (error: unknown) => error as Error);
                // Another program that keeps the file: the lock is refused for as long as the save tries.
                const reader = await readerElsewhere(target);
                try {
                    const whole = await attempt();
                    assert.match(String(whole), /Cannot acquire the exclusive SQLite lock/);
                    const every = counter?.starts() ?? 0;
                    const cancel = new AbortController();
                    // Cancelled once its first attempt has started, where that can be seen; after 60 ms elsewhere.
                    const cancelled = counter
                        ? setInterval(() => { if (counter.starts() > every) cancel.abort(); }, 5)
                        : setTimeout(() => cancel.abort(), 60);
                    try {
                        const failure = await attempt(cancel.signal);
                        assert.equal(failure?.name, 'AbortError', String(failure));
                    } finally {
                        clearInterval(cancelled);
                        clearTimeout(cancelled);
                    }
                    if (counter) {
                        const made = counter.starts() - every;
                        t.diagnostic(`cancelled after ${made} of ${every} attempts`);
                        assert.ok(made >= 1 && made < every, `${made} of ${every} attempts`);
                    }
                } finally {
                    await reader.letGo();
                }
                assert.deepEqual(fs.readFileSync(target), before);
            });
        });
    }

    it('recovers an unfinished transaction\'s journal: the first save stops there, the next one goes through', async () => {
        await withScratch(async (directory) => {
            const target = path.join(directory, 'a.db');
            writeDatabase(target);
            fs.writeFileSync(`${target}-journal`, unfinishedTransactionJournal(target));
            const image = freshImage(directory);
            await withRuntime(async () => {
                await assert.rejects(save(target, image), /Database save target changed during the save; retry\./);
                assert.equal(fs.existsSync(`${target}-journal`), false);
                await save(target, image);
            });
            assert.equal(tablesOf(target), 'fresh');
            assert.deepEqual(fs.readdirSync(directory).sort(), ['a.db']);
        });
    });

    it('saves onto an existing database as before', async () => {
        await withScratch(async (directory) => {
            const target = path.join(directory, 'a.db');
            writeDatabase(target);
            await withRuntime(() => save(target, freshImage(directory)));
            assert.equal(tablesOf(target), 'fresh');
            assert.equal(writable(target), true);
        });
    });
});


/** The version number of the runtime's SQLite, as SQLite writes it into a file it changes. */
function runtimeSqliteVersion(directory: string): number {
    const script = path.join(directory, 'version.js');
    fs.writeFileSync(script, "import { Database } from 'tjs:sqlite'; console.log(new Database(':memory:').prepare('SELECT sqlite_version() AS v').all()[0].v);");
    const [major, minor, patch] = childProcess.execFileSync(binary!, ['run', script], { encoding: 'utf8' }).trim().split('.').map(Number);
    fs.rmSync(script);
    return major * 1_000_000 + minor * 1_000 + patch;
}

/** The version number of the SQLite that last changed \`file\` (header bytes 96 to 99). */
const writtenBy = (file: string): number => fs.readFileSync(file).readUInt32BE(96);

describe('a copy into an existing database made by the bundled runtime', { skip: noRuntime }, () => {
    const copy = (target: string, snapshot: string, file = identity(target)) =>
        runtime!.copyThroughRuntime(target, snapshot, file, file.changed);

    it('copies the database into the file, which stays the same file', async () => {
        await withScratch(async (directory) => {
            const target = path.join(directory, 'a.db');
            const snapshot = path.join(directory, 'snapshot.db');
            writeDatabase(target);
            fs.writeFileSync(snapshot, freshImage(directory));
            const before = fs.statSync(target, { bigint: true });
            await withRuntime(async () => assert.equal(await copy(target, snapshot), null));
            assert.equal(tablesOf(target), 'fresh');
            assert.equal(fs.statSync(target, { bigint: true }).ino, before.ino);
            assert.equal(writtenBy(target), runtimeSqliteVersion(directory));
            assert.equal(writable(target), true);
        });
    });

    it('lets go of a file other than the one it was given before reading from it', async () => {
        await withScratch(async (directory) => {
            const given = path.join(directory, 'given.db');
            const other = path.join(directory, 'other.db');
            const snapshot = path.join(directory, 'snapshot.db');
            writeDatabase(given);
            writeDatabase(other);
            fs.writeFileSync(snapshot, freshImage(directory));
            const journal = unfinishedTransactionJournal(other);
            fs.writeFileSync(`${other}-journal`, journal);
            await withRuntime(() => assert.rejects(copy(other, snapshot, identity(given)), /the name leads to another file/));
            assert.deepEqual(fs.readFileSync(`${other}-journal`), journal);
            fs.rmSync(`${other}-journal`);
            assert.notEqual(tablesOf(other), 'fresh');
        });
    });

    it('gives SQLite\'s answer when another connection holds the file, and when there is no file', async () => {
        await withScratch(async (directory) => {
            const target = path.join(directory, 'a.db');
            const snapshot = path.join(directory, 'snapshot.db');
            writeDatabase(target);
            fs.writeFileSync(snapshot, freshImage(directory));
            const reader = new DatabaseSync(target);
            reader.exec('BEGIN');
            reader.prepare('SELECT * FROM t').get();
            try {
                await withRuntime(async () => {
                    const held = await copy(target, snapshot);
                    assert.equal(Number(held?.errcode) & 0xff, 5, JSON.stringify(held));
                });
            } finally {
                reader.close();
            }
            const missing = path.join(directory, 'missing.db');
            await withRuntime(async () => {
                const failed = await copy(missing, snapshot, identity(target));
                assert.equal(failed?.errcode, 14, JSON.stringify(failed));
            });
            assert.equal(fs.existsSync(missing), false);
        });
    });

    it('keeps its lock on the file while it writes into it: another connection can neither take the file nor write to it', { skip: posixOnly }, async () => {
        await withScratch(async (directory) => {
            const target = path.join(directory, 'a.db');
            const snapshot = path.join(directory, 'snapshot.db');
            const journal = `${target}-journal`;
            writeDatabase(target);
            // Some 48 MiB of pages: a copy long enough to be stopped half way.
            const image = new DatabaseSync(snapshot);
            image.exec('PRAGMA page_size = 4096; CREATE TABLE fresh (v); WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 12000) INSERT INTO fresh SELECT zeroblob(4000) FROM n');
            image.close();
            const passing = standIn(directory, 'exec "$REAL" "$@"');
            const alive = (pid: number): boolean => {
                try {
                    process.kill(pid, 0);
                    return true;
                } catch {
                    return false;
                }
            };
            const outcome = await withRuntime(async () => {
                const copying = copy(target, snapshot);
                // Stopped once SQLite has made the journal, in the copy's one transaction.
                const until = Date.now() + 20_000;
                while (!fs.existsSync(journal) && Date.now() < until) await new Promise(resolve => setImmediate(resolve));
                const pids = fs.readFileSync(path.join(directory, 'natives', 'pids'), 'utf8').split('\n').filter(Boolean).map(Number).filter(alive);
                for (const pid of pids) process.kill(pid, 'SIGSTOP');
                const other = { copying: fs.existsSync(journal), began: false, wrote: false };
                try {
                    const db = new DatabaseSync(target);
                    try {
                        try {
                            db.exec('BEGIN IMMEDIATE');
                            other.began = true;
                            db.exec('ROLLBACK');
                        } catch {
                            // Refused: the copy holds the file.
                        }
                        try {
                            db.exec('CREATE TABLE other_writer (v)');
                            other.wrote = true;
                        } catch {
                            // Refused.
                        }
                    } finally {
                        db.close();
                    }
                } finally {
                    for (const pid of pids) process.kill(pid, 'SIGCONT');
                }
                return { other, copied: await copying.catch((error: Error) => error.message) };
            }, passing);
            assert.deepEqual(outcome.other, { copying: true, began: false, wrote: false });
            assert.equal(outcome.copied, null);
            assert.equal(tablesOf(target), 'fresh');
            const check = new DatabaseSync(target, { readOnly: true });
            try {
                assert.equal((check.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check, 'ok');
                assert.equal((check.prepare('SELECT count(*) AS n FROM fresh').get() as { n: number }).n, 12000);
            } finally {
                check.close();
            }
        });
    });

    // A stand-in that passes everything on to the runtime except the save's
    // word to copy, which it holds back: for `steadyMs`, while it changes the
    // file's times every 200 ms as a copy onto a slow volume changes the file,
    // or for good, changing nothing, given 'stalls'.
    const holdingCopy = (directory: string, target: string, steadyMs: number | 'stalls'): string => {
        const relay = path.join(directory, 'holds-copy.js');
        fs.writeFileSync(relay, `
const { spawn } = require('child_process');
const fs = require('fs');
const [steady, target, real, ...args] = process.argv.slice(2);
const runtime = spawn(real, args, { stdio: ['pipe', 'inherit', 'ignore'] });
runtime.stdin.on('error', () => {});
runtime.on('close', () => process.exit(0));
let text = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
    text += chunk;
    for (let end; (end = text.indexOf('\\n')) !== -1; text = text.slice(end + 1)) {
        const line = text.slice(0, end + 1);
        if (line !== 'copy\\n') {
            runtime.stdin.write(line);
            continue;
        }
        if (steady === 'stalls') continue;
        const until = Date.now() + Number(steady);
        const timer = setInterval(() => {
            const now = new Date();
            fs.utimesSync(target, now, now);
            if (Date.now() < until) return;
            clearInterval(timer);
            runtime.stdin.end(line);
        }, 200);
    }
});
`);
        return standIn(directory, `exec '${process.execPath}' '${relay}' '${steadyMs}' '${target}' "$REAL" "$@"`);
    };

    /** `run` with the copy's quiet bound at `ms`. */
    const quietFor = async <T>(ms: number, run: () => Promise<T>): Promise<T> => {
        const before = runtime!.runtimeWriteLock.quietMs;
        runtime!.runtimeWriteLock.quietMs = ms;
        try {
            return await run();
        } finally {
            runtime!.runtimeWriteLock.quietMs = before;
        }
    };

    it('ends a copy that changes nothing for its quiet bound, and leaves the file as it was', { skip: posixOnly }, async () => {
        await withScratch(async (directory) => {
            const target = path.join(directory, 'a.db');
            const snapshot = path.join(directory, 'snapshot.db');
            writeDatabase(target);
            fs.writeFileSync(snapshot, freshImage(directory));
            const before = fs.readFileSync(target);
            const stalls = holdingCopy(directory, target, 'stalls');
            const outcome = await quietFor(2_000, () => withRuntime(async () => {
                const settled = copy(target, snapshot).then(() => 'copied', (error: Error) => error);
                const first = await Promise.race([settled, new Promise<string>(resolve => setTimeout(resolve, 8_000, 'still waiting'))]);
                if (first === 'still waiting') {
                    // Ended here, so that the folder can be removed.
                    for (const pid of fs.readFileSync(path.join(directory, 'natives', 'pids'), 'utf8').split('\n').filter(Boolean)) {
                        try {
                            process.kill(Number(pid), 'SIGKILL');
                        } catch {
                            // Ended already.
                        }
                    }
                    await settled;
                }
                return first;
            }, stalls));
            assert.match(outcome instanceof Error ? outcome.message : String(outcome), /the copy into it made no progress for 2 s and was ended/);
            assert.deepEqual(fs.readFileSync(target), before);
        });
    });

    it('lets a copy that keeps changing the file run past its quiet bound', { skip: posixOnly }, async () => {
        await withScratch(async (directory) => {
            const target = path.join(directory, 'a.db');
            const snapshot = path.join(directory, 'snapshot.db');
            writeDatabase(target);
            fs.writeFileSync(snapshot, freshImage(directory));
            const steady = holdingCopy(directory, target, 5_000);
            await quietFor(2_000, () => withRuntime(async () => assert.equal(await copy(target, snapshot), null), steady));
            assert.equal(tablesOf(target), 'fresh');
        });
    });
});

describe('a save that writes into its target', { skip: noRuntime }, () => {
    it('copies with the runtime\'s SQLite, and with this process\'s where the runtime is not used', async () => {
        await withScratch(async (directory) => {
            const target = path.join(directory, 'a.db');
            writeDatabase(target);
            const before = fs.statSync(target, { bigint: true });
            await withRuntime(() => saveInto(target, freshImage(directory)));
            assert.equal(tablesOf(target), 'fresh');
            assert.equal(fs.statSync(target, { bigint: true }).ino, before.ino);
            assert.equal(writtenBy(target), runtimeSqliteVersion(directory));

            // The control: this process's SQLite, where it is another version.
            const own = new DatabaseSync(':memory:');
            const [major, minor, patch] = (own.prepare('SELECT sqlite_version() AS v').get() as { v: string }).v.split('.').map(Number);
            own.close();
            writeDatabase(target);
            await withoutRuntime(() => saveInto(target, freshImage(directory)));
            assert.equal(writtenBy(target), major * 1_000_000 + minor * 1_000 + patch);
        });
    });
});

/** Linux, with python3 to hold a lease the way a file server does for its client. */
const leaseSkip = process.platform !== 'linux' ? 'Linux leases'
    : childProcess.spawnSync('python3', ['-c', ''], { stdio: 'ignore' }).status !== 0 ? 'no python3' : false;

describe('a save\'s lock beside a journal another program holds a lease on', { skip: leaseSkip }, () => {
    // Holds a write lease on `file` until the kernel asks for it back, and
    // lets it go `ms` later, as a file server does once its client has.
    const leaseHeld = async (directory: string, file: string, ms: number, kind: 'write' | 'read' = 'write'): Promise<childProcess.ChildProcess> => {
        const script = path.join(directory, 'hold-lease.py');
        const ready = path.join(directory, 'lease-held');
        fs.writeFileSync(script, [
            'import fcntl, os, signal, sys, time',
            'path, delay, ready = sys.argv[1], float(sys.argv[2]), sys.argv[3]',
            'F_SETLEASE, F_WRLCK, F_UNLCK = 1024, 1, 2',
            'asked = []',
            'signal.signal(signal.SIGIO, lambda *_: asked.append(1))',
            'fd = os.open(path, os.O_RDONLY)',
            `fcntl.fcntl(fd, F_SETLEASE, ${kind === 'write' ? 'F_WRLCK' : 0})`,
            'open(ready, "w").close()',
            'while not asked:',
            '    time.sleep(0.01)',
            'time.sleep(delay)',
            'fcntl.fcntl(fd, F_SETLEASE, F_UNLCK)',
            'os.close(fd)',
            ''
        ].join('\n'));
        const holder = childProcess.spawn('python3', [script, file, String(ms / 1000), ready], { stdio: 'ignore' });
        for (let waited = 0; !fs.existsSync(ready); waited += 20) {
            if (waited > 5_000 || holder.exitCode !== null) throw new Error('The lease was not taken.');
            await new Promise(resolve => setTimeout(resolve, 20));
        }
        return holder;
    };
    const ended = (holder: childProcess.ChildProcess): Promise<number | null> =>
        holder.exitCode !== null ? Promise.resolve(holder.exitCode) : new Promise(resolve => holder.once('exit', resolve));

    it('waits, without an open that waits, until the program lets the journal go, and then takes the lock', async () => {
        await withScratch(async (directory) => {
            const target = path.join(directory, 'a.db');
            writeDatabase(target);
            fs.writeFileSync(`${target}-journal`, '');
            const holder = await leaseHeld(directory, `${target}-journal`, 2_000);
            try {
                const started = Date.now();
                const lock = await acquireSqliteWriteLock(target, identity(target));
                const waited = Date.now() - started;
                try {
                    assert.equal(writable(target), false);
                } finally {
                    await lock.release();
                }
                assert.ok(waited >= 1_500, `took the lock after ${waited} ms, before the lease was let go`);
                assert.equal(await ended(holder), 0);
            } finally {
                holder.kill('SIGKILL');
            }
        });
    });

    it('saves onto a database whose journal another program holds a lease on, once it has let it go', async () => {
        await withScratch(async (directory) => {
            const target = path.join(directory, 'a.db');
            writeDatabase(target);
            fs.writeFileSync(`${target}-journal`, '');
            const holder = await leaseHeld(directory, `${target}-journal`, 2_000);
            try {
                await save(target, freshImage(directory));
                assert.equal(tablesOf(target), 'fresh');
                assert.equal(await ended(holder), 0);
            } finally {
                holder.kill('SIGKILL');
            }
        });
    });

    it('waits for a lease for reading on the journal, which a copy opens to write, to be let go before the lock', async () => {
        await withScratch(async (directory) => {
            const target = path.join(directory, 'a.db');
            writeDatabase(target);
            fs.writeFileSync(`${target}-journal`, '');
            const holder = await leaseHeld(directory, `${target}-journal`, 3_000, 'read');
            try {
                const lock = await acquireSqliteWriteLock(target, identity(target));
                // Let go before the lock was taken: the holder has ended by then.
                const letGo = holder.exitCode !== null;
                await lock.release();
                assert.equal(letGo, true);
                assert.equal(await ended(holder), 0);
            } finally {
                holder.kill('SIGKILL');
            }
        });
    });

    for (const kind of ['write', 'read'] as const) {
        it(`takes the lock once a program that holds a lease for ${kind === 'write' ? 'writing' : 'reading'} on the database itself lets it go`, { skip: noRuntime }, async () => {
            await withScratch(async (directory) => {
                const target = path.join(directory, 'a.db');
                writeDatabase(target);
                const warned: string[] = [];
                const holder = await leaseHeld(directory, target, 2_000, kind);
                try {
                    await withRuntime(async () => {
                        const lock = await acquireSqliteWriteLock(target, { ...identity(target), warn: (message: string) => { warned.push(message); } });
                        try {
                            assert.equal(writable(target), false);
                        } finally {
                            await lock.release();
                        }
                    });
                    assert.equal(await ended(holder), 0);
                    assert.deepEqual(warned, []);
                } finally {
                    holder.kill('SIGKILL');
                }
            });
        });
    }

    it('still refuses a journal\'s name that leads to a pipe, at once', async () => {
        await withScratch(async (directory) => {
            const target = path.join(directory, 'a.db');
            writeDatabase(target);
            childProcess.execFileSync('mkfifo', [`${target}-journal`]);
            const started = Date.now();
            await assert.rejects(
                Promise.resolve().then(() => acquireSqliteWriteLock(target, identity(target))),
                /leads to something other than a regular file/
            );
            assert.ok(Date.now() - started < 1_500);
        });
    });
});
