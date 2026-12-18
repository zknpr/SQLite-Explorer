import './vscode_mock_setup';

import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as childProcess from 'node:child_process';
import * as path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { writeDatabaseSnapshotAtomically } from '../../src/atomicDatabaseWrite';
import { childSettings, writePagedWritableOverlayToFile } from '../../src/pagedWritableSave';
import { saveChild } from '../../src/saveChildHost';
import { unfinishedTransactionJournal, writeDatabase } from './helpers/rollback-journal';
import { bundled, withChildHook } from './helpers/save-child';
import { freshImage, noRuntime, posixOnly, runtime, standIn, tablesOf, withoutRuntime, withRuntime } from './helpers/save-lock';

/**
 * A save looks at the log and the journal beside its file by the file's path,
 * and the process that holds its lock (the bundled runtime, or a child of the
 * save's own) holds the file's folder. That process says what lies beside the
 * file in the folder it holds, and the save checks it with what it finds by
 * path: a log with frames, or a journal SQLite did not read under the lock,
 * refuses the save either way. Before the runtime's first read, the runtime
 * compares the journal (and the super-journal its record names) in the folder
 * it holds with what the save judged at their path, and refuses where they
 * differ. Each arm here renames the folder away and puts another one under its
 * name, as a folder renamed during the save is.
 */

const noChild = process.env.SQLITE_EXPLORER_TEST_SAVE_CHILD === '0' && 'no child is made in this run';

const routes = {
    // The bundled runtime holds the lock.
    runtime: <T>(run: () => Promise<T>): Promise<T> => withRuntime(run),
    // A child of the save's own holds it, where the runtime is not used.
    child: async <T>(run: () => Promise<T>, locked = true): Promise<T> => {
        const started = saveChild.started;
        const result = await withoutRuntime(run);
        if (locked) assert.ok(saveChild.started > started, 'made in a child');
        return result;
    }
};

const FOLDER_CHANGED = /The folder of '.*' changed during the save/;

/** The tables of `file`, read as SQLite reads them, recovering a journal beside it. */
function tablesRead(file: string): string {
    const db = new DatabaseSync(file);
    try {
        return (db.prepare("SELECT group_concat(name) AS names FROM sqlite_schema WHERE type = 'table'").get() as { names: string }).names;
    } finally {
        db.close();
    }
}

/** A folder for the database, another folder beside it with nothing in it, and the image a save writes. */
function layout(t: TestContext): { target: string; other: string; image: Buffer } {
    const directory = fs.realpathSync(fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'sqlite-explorer-held-')));
    t.after(() => fs.promises.rm(directory, { recursive: true, force: true }));
    fs.mkdirSync(path.join(directory, 'db'));
    fs.mkdirSync(path.join(directory, 'other'));
    return { target: path.join(directory, 'db', 't.db'), other: path.join(directory, 'other'), image: freshImage(directory) };
}

/** Runs `look` with the folder `folder` renamed away and `other` under its name. */
function elsewhere<T>(folder: string, other: string, look: () => T): T {
    const away = `${folder}.away`;
    fs.renameSync(folder, away);
    fs.renameSync(other, folder);
    try {
        return look();
    } finally {
        fs.renameSync(folder, other);
        fs.renameSync(away, folder);
    }
}

/** `fs` with each `statSync` of `name` made while the folder is elsewhere. */
function lookingElsewhere(name: string, other: string): typeof fs {
    const real = require('fs') as typeof fs;
    const files = Object.create(real) as typeof fs;
    files.statSync = ((...args: Parameters<typeof fs.statSync>) => String(args[0]) === name
        ? elsewhere(path.dirname(name), other, () => (real.statSync as (...a: unknown[]) => unknown)(...args))
        : (real.statSync as (...a: unknown[]) => unknown)(...args)) as typeof fs.statSync;
    return files;
}

const save = (files: typeof fs, target: string, image: Buffer) => writeDatabaseSnapshotAtomically(
    files, undefined, target, async (candidate) => { await fs.promises.writeFile(candidate, image); }
);

/** A paged save of the database `base` as it is over the existing database at `target`. */
function pagedSave(files: typeof fs, base: string, target: string) {
    const stats = fs.statSync(base, { bigint: true });
    return writePagedWritableOverlayToFile(files, base, target, {
        chunkSize: 4096,
        logicalSize: Number(stats.size),
        baseLimit: Number(stats.size),
        dirtyBytes: 0,
        runs: [],
        baseIdentity: { dev: stats.dev, ino: stats.ino, size: stats.size, mtimeNs: stats.mtimeNs, mode: stats.mode }
    });
}

/** A database in WAL mode whose last transaction, which adds the row 'kept', is only in its log, as a program can leave it. */
function rowOnlyInLog(target: string): void {
    const db = new DatabaseSync(target);
    db.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (v); PRAGMA wal_checkpoint(TRUNCATE); PRAGMA wal_autocheckpoint = 0; INSERT INTO t VALUES ('kept')");
    const main = fs.readFileSync(target);
    const log = fs.readFileSync(`${target}-wal`);
    db.close();
    fs.writeFileSync(target, main);
    fs.writeFileSync(`${target}-wal`, log);
    fs.rmSync(`${target}-shm`, { force: true });
    assert.ok(fs.statSync(`${target}-wal`).size > 32, 'the log holds frames');
}

function keptRows(file: string): number {
    const db = new DatabaseSync(file);
    try {
        const has = db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name = 't'").get() as { n: number };
        return has.n ? (db.prepare("SELECT count(*) AS n FROM t WHERE v = 'kept'").get() as { n: number }).n : 0;
    } finally {
        db.close();
    }
}

/** Ends the journal beside `file` with a record naming `name` as its transaction's super-journal, as SQLite writes one. */
function nameSuperJournal(file: string, name: string): void {
    const bytes = Buffer.from(name, 'utf8');
    const record = Buffer.alloc(bytes.length + 20);
    record.writeUInt32BE(Math.floor(0x40000000 / 4096) + 1, 0);
    bytes.copy(record, 4);
    record.writeUInt32BE(bytes.length, bytes.length + 4);
    record.writeUInt32BE(bytes.reduce((sum, byte) => (sum + byte) >>> 0, 0), bytes.length + 8);
    Buffer.from([0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7]).copy(record, bytes.length + 12);
    fs.appendFileSync(`${file}-journal`, record);
}

/** A database with the journal of a transaction that did not finish beside it, which SQLite recovers. */
function withUnfinishedJournal(target: string): Buffer {
    writeDatabase(target);
    const journal = unfinishedTransactionJournal(target);
    fs.writeFileSync(`${target}-journal`, journal);
    return journal;
}

describe('a save checks the log beside its file in the folder its lock holds', { skip: posixOnly || noRuntime }, () => {
    for (const [route, through] of Object.entries(routes)) {
        const skip = route === 'child' && noChild;
        it(`refuses to replace a file whose log has frames in its folder while its path leads to another folder (${route})`, { skip }, async (t) => {
            const { target, other, image } = layout(t);
            rowOnlyInLog(target);
            await through(() => assert.rejects(save(lookingElsewhere(`${target}-wal`, other), target, image), /uncheckpointed frames/));
            assert.equal(keptRows(target), 1);
        });

        it(`a paged save refuses to replace a file whose log has frames in its folder while its path leads to another folder (${route})`, { skip }, async (t) => {
            const { target, other } = layout(t);
            rowOnlyInLog(target);
            const base = path.join(path.dirname(path.dirname(target)), 'base.db');
            writeDatabase(base);
            await through(() => assert.rejects(pagedSave(lookingElsewhere(`${target}-wal`, other), base, target), /Save As target has a WAL with uncheckpointed frames/));
            assert.equal(keptRows(target), 1);
        });

        it(`a paged save that writes into its file on a Linux SMB volume refuses where the log has frames in its folder while its path leads to another folder (${route})`, { skip: skip || (process.platform !== 'linux' && 'Linux SMB') }, async (t) => {
            const { target, other } = layout(t);
            rowOnlyInLog(target);
            const base = path.join(path.dirname(path.dirname(target)), 'base.db');
            writeDatabase(base);
            // The folder on an SMB volume, by its statfs number, where a paged save writes into the file.
            const files = lookingElsewhere(`${target}-wal`, other);
            files.statfsSync = ((file: fs.PathLike, options?: fs.StatFsOptions) => {
                const stats = fs.statfsSync(file, options);
                return [path.dirname(target), target].includes(String(file)) ? { ...stats, type: options?.bigint ? 0xFF534D42n : 0xFF534D42 } : stats;
            }) as typeof fs.statfsSync;
            await through(() => assert.rejects(pagedSave(files, base, target), /Save As target has a WAL with uncheckpointed frames/));
            assert.equal(keptRows(target), 1);
        });

        it(`refuses to replace a file whose log has frames, looked at by path (${route})`, { skip }, async (t) => {
            const { target, image } = layout(t);
            rowOnlyInLog(target);
            // Refused before any lock is taken.
            await through(() => assert.rejects(save(fs, target, image), /uncheckpointed frames/), false);
            assert.equal(keptRows(target), 1);
        });

        it(`saves over a database in WAL mode with an empty log beside it (${route})`, { skip }, async (t) => {
            const { target, image } = layout(t);
            const db = new DatabaseSync(target);
            db.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (v); INSERT INTO t VALUES ('kept')");
            db.close();
            fs.writeFileSync(`${target}-wal`, '');
            await through(() => save(fs, target, image));
            assert.equal(tablesOf(target), 'fresh');
        });

        for (const mode of ['PERSIST', 'TRUNCATE']) {
            it(`saves over a database whose journal was left by journal mode ${mode} (${route})`, { skip }, async (t) => {
                const { target, image } = layout(t);
                const db = new DatabaseSync(target);
                db.exec(`PRAGMA journal_mode = ${mode}; CREATE TABLE t (v); INSERT INTO t VALUES ('kept')`);
                db.close();
                const left = fs.readFileSync(`${target}-journal`);
                assert.ok(mode === 'TRUNCATE' ? left.length === 0 : left.length > 0 && left[0] === 0, 'the journal is as that mode leaves it');
                await through(() => save(fs, target, image));
                assert.equal(tablesOf(target), 'fresh');
            });
        }
    }
});

describe("a save's child checks the journal beside its file in the folder it holds", { skip: posixOnly || noChild }, () => {
    /** The child's SQLite takes its lock while the folder is elsewhere. */
    const lockElsewhere = (folder: string, other: string): string => [
        "import * as hookFs from 'node:fs';",
        "const sqlite = require('node:sqlite');",
        'const exec = sqlite.DatabaseSync.prototype.exec;',
        'let once = false;',
        'sqlite.DatabaseSync.prototype.exec = function (sql: string) {',
        "    if (once || !String(sql).includes('BEGIN EXCLUSIVE')) return exec.call(this, sql);",
        '    once = true;',
        `    hookFs.renameSync(${JSON.stringify(folder)}, ${JSON.stringify(`${folder}.away`)});`,
        `    hookFs.renameSync(${JSON.stringify(other)}, ${JSON.stringify(folder)});`,
        '    try {',
        '        return exec.call(this, sql);',
        '    } finally {',
        `        hookFs.renameSync(${JSON.stringify(folder)}, ${JSON.stringify(other)});`,
        `        hookFs.renameSync(${JSON.stringify(`${folder}.away`)}, ${JSON.stringify(folder)});`,
        '    }',
        '};'
    ].join('\n');

    it('refuses to replace a file beside which a journal lies that its SQLite did not read under the lock', async (t) => {
        const { target, other, image } = layout(t);
        const journal = withUnfinishedJournal(target);
        await withChildHook(lockElsewhere(path.dirname(target), other), () => withoutRuntime(
            () => assert.rejects(save(fs, target, image), FOLDER_CHANGED)
        ));
        assert.deepEqual(fs.readFileSync(`${target}-journal`), journal);
        assert.equal(tablesRead(target), 't');
    });

    it('recovers a journal beside the file under the lock, which changes the file, and saves the next time', async (t) => {
        const { target, image } = layout(t);
        withUnfinishedJournal(target);
        // The recovery changes the file, which the save then finds changed; the next save goes through.
        await withChildHook('', () => withoutRuntime(() => assert.rejects(save(fs, target, image), /Database save target changed during the save/)));
        const left = fs.existsSync(`${target}-journal`) ? fs.readFileSync(`${target}-journal`) : Buffer.alloc(0);
        assert.ok(left.length === 0 || left[0] === 0, 'the journal was recovered');
        await withChildHook('', () => withoutRuntime(() => save(fs, target, image)));
        assert.equal(tablesOf(target), 'fresh');
    });
});

describe('the runtime compares the journal beside the file with the one the save judged', { skip: posixOnly || noRuntime }, () => {
    /** Each open of `name` in this process made while the folder is elsewhere. */
    function openedElsewhere(t: TestContext, name: string, other: string): { stop(): void } {
        const real = require('fs') as typeof fs;
        const open = real.openSync;
        const opening = t.mock.method(real, 'openSync', (...args: Parameters<typeof fs.openSync>) => String(args[0]) === name
            ? elsewhere(path.dirname(name), other, () => open(...args))
            : open(...args));
        return { stop: () => opening.mock.restore() };
    }

    it('refuses where a journal whose record names a missing super-journal is in the folder it holds and none is at its path', async (t) => {
        const { target, other, image } = layout(t);
        withUnfinishedJournal(target);
        nameSuperJournal(target, `${target}-mjA1B2C3901`);
        const journal = fs.readFileSync(`${target}-journal`);
        const opening = openedElsewhere(t, `${target}-journal`, other);
        await withRuntime(() => assert.rejects(save(fs, target, image), FOLDER_CHANGED));
        opening.stop();
        assert.deepEqual(fs.readFileSync(`${target}-journal`), journal);
    });

    it('refuses where the super-journal a journal names is in the folder it holds and not at its path', async (t) => {
        const { target, other, image } = layout(t);
        withUnfinishedJournal(target);
        const named = `${target}-mjA1B2C3901`;
        nameSuperJournal(target, named);
        fs.writeFileSync(named, '');
        const real = require('fs') as typeof fs;
        const looks = (['statSync', 'lstatSync'] as const).map(method => {
            const look = real[method] as (...args: unknown[]) => unknown;
            return t.mock.method(real, method, (...args: unknown[]) => String(args[0]) === named
                ? elsewhere(path.dirname(named), other, () => look(...args))
                : look(...args));
        });
        await withRuntime(() => assert.rejects(save(fs, target, image), FOLDER_CHANGED));
        for (const look of looks) look.mock.restore();
        assert.ok(fs.existsSync(named), 'the super-journal is still there');
        assert.equal(tablesRead(target), 't');
    });

    it('refuses where that super-journal is at its path too, as a transaction it does not recover', async (t) => {
        const { target, image } = layout(t);
        withUnfinishedJournal(target);
        const named = `${target}-mjA1B2C3901`;
        nameSuperJournal(target, named);
        fs.writeFileSync(named, '');
        await withRuntime(() => assert.rejects(save(fs, target, image), /holds a transaction that SQLite Explorer does not recover/));
        assert.ok(fs.existsSync(named), 'the super-journal is still there');
    });

    it('saves where that journal is at its path too', async (t) => {
        const { target, image } = layout(t);
        withUnfinishedJournal(target);
        nameSuperJournal(target, `${target}-mjA1B2C3901`);
        await withRuntime(() => save(fs, target, image));
        assert.equal(tablesOf(target), 'fresh');
    });

    it('recovers a journal beside the file under the lock, which changes the file, and saves the next time', async (t) => {
        const { target, image } = layout(t);
        withUnfinishedJournal(target);
        // The recovery changes the file, which the save then finds changed; the next save goes through.
        await withRuntime(() => assert.rejects(save(fs, target, image), /Database save target changed during the save/));
        const left = fs.existsSync(`${target}-journal`) ? fs.readFileSync(`${target}-journal`) : Buffer.alloc(0);
        assert.ok(left.length === 0 || left[0] === 0, 'the journal was recovered');
        await withRuntime(() => save(fs, target, image));
        assert.equal(tablesOf(target), 'fresh');
    });
});

describe('a look beside the file that waits for nothing', { skip: posixOnly || noRuntime }, () => {
    // Takes turns putting a cleared journal and a pipe under the journal's name, until it is ended.
    const TAKING_TURNS = [
        "const fs = require('fs');",
        'const [journal, cleared, pipe, one, two] = process.argv.slice(1);',
        'for (;;) {',
        '    try { fs.linkSync(cleared, one); fs.renameSync(one, journal); } catch {}',
        '    try { fs.linkSync(pipe, two); fs.renameSync(two, journal); } catch {}',
        '}'
    ].join('\n');
    const late = (line: string): boolean => line.includes('did not answer its save in time');

    /** `fs` in this process looks at `instead` wherever it is asked to look at `name`. */
    function lookingAt(t: TestContext, name: string, instead: string): void {
        const real = require('fs') as typeof fs;
        for (const method of ['lstatSync', 'statSync', 'openSync', 'existsSync'] as const) {
            const original = real[method] as (...args: unknown[]) => unknown;
            t.mock.method(real, method, (...args: unknown[]) => original(String(args[0]) === name ? instead : args[0], ...args.slice(1)));
        }
    }

    it('answers every save and lets the lock go whether a pipe or a cleared journal is at the journal\'s name in the folder it holds (runtime)', async (t) => {
        const { target, other, image } = layout(t);
        writeDatabase(target);
        // The save looks at a cleared journal by path; in the folder the lock holds, that journal and a pipe take turns at the name.
        const cleared = path.join(other, 'cleared');
        const pipe = path.join(other, 'pipe');
        fs.writeFileSync(cleared, Buffer.alloc(512));
        fs.linkSync(cleared, path.join(other, 'journal'));
        childProcess.execFileSync('mkfifo', [pipe]);
        const turns = childProcess.spawn(process.execPath, ['-e', TAKING_TURNS, `${target}-journal`, cleared, pipe, path.join(other, 'one'), path.join(other, 'two')], { stdio: 'ignore' });
        const ended = new Promise(resolve => turns.once('exit', resolve));
        t.after(async () => { turns.kill('SIGKILL'); await ended; });
        const lines: string[] = [];
        const outcomes = new Map<string, number>();
        const log = runtime!.runtimeWriteLock.log;
        runtime!.runtimeWriteLock.log = line => lines.push(line);
        lookingAt(t, `${target}-journal`, path.join(other, 'journal'));
        try {
            await withRuntime(async () => {
                const knew = runtime!.knowledgeHere();
                try {
                    for (let attempt = 0; attempt < 24 && !lines.some(late); attempt++) {
                        const outcome = await save(fs, target, image).then(() => 'saved', (error: Error) => error.message.replace(/'[^']*'/g, "'…'"));
                        outcomes.set(outcome, (outcomes.get(outcome) ?? 0) + 1);
                    }
                } finally {
                    if (knew) runtime!.adoptRuntimeKnowledge(knew);
                }
            });
        } finally {
            t.mock.restoreAll();
            runtime!.runtimeWriteLock.log = log;
            turns.kill('SIGKILL');
            await ended;
        }
        t.diagnostic(JSON.stringify([...outcomes]));
        assert.deepEqual(lines.filter(late), [], JSON.stringify([...outcomes]));
        // Nothing holds the file's lock. (This process's SQLite would wait on the pipe.)
        fs.rmSync(`${target}-journal`, { force: true });
        const db = new DatabaseSync(target);
        db.exec('BEGIN EXCLUSIVE; ROLLBACK');
        db.close();
    });

    it("says a pipe its open finds at the journal's name is not a regular file (child)", { skip: noChild }, (t) => {
        const { target, other } = layout(t);
        writeDatabase(target);
        fs.writeFileSync(`${target}-journal`, Buffer.alloc(512));
        const pipe = path.join(other, 'pipe');
        childProcess.execFileSync('mkfifo', [pipe]);
        // Armed once SQLite holds the lock, so that the child's checks by path come first.
        const hook = [
            "const hookFs = require('fs');",
            "const sqlite = require('node:sqlite');",
            'const exec = sqlite.DatabaseSync.prototype.exec;',
            'let armed = false;',
            'sqlite.DatabaseSync.prototype.exec = function (sql: string) {',
            '    const result = exec.call(this, sql);',
            "    if (String(sql).includes('BEGIN EXCLUSIVE')) armed = true;",
            '    return result;',
            '};',
            'const openFile = hookFs.openSync;',
            'let once = false;',
            'hookFs.openSync = function (name: unknown, ...rest: unknown[]) {',
            "    if (armed && !once && String(name).endsWith('-journal')) {",
            '        once = true;',
            `        hookFs.renameSync(${JSON.stringify(pipe)}, ${JSON.stringify(`${target}-journal`)});`,
            '    }',
            '    return (openFile as (...args: unknown[]) => number)(name, ...rest);',
            '};'
        ].join('\n');
        const { dev, ino } = fs.statSync(target, { bigint: true });
        const folder = fs.statSync(path.dirname(target), { bigint: true });
        const run = childProcess.spawnSync(process.execPath, [bundled(hook)], {
            input: [JSON.stringify({ lock: target, dev: String(dev), ino: String(ino), folder: `${folder.dev}:${folder.ino}`, settings: childSettings() }), 'release', ''].join('\n'),
            encoding: 'utf8', timeout: 20_000
        });
        const locked = run.stdout.split('\n').map(line => { try { return JSON.parse(line) as { locked?: boolean; beside?: unknown }; } catch { return undefined; } }).find(answer => answer?.locked);
        assert.deepEqual(locked?.beside, { wal: 'none', journal: 'other' }, run.stdout + run.stderr);
        assert.ok(fs.lstatSync(`${target}-journal`).isFIFO(), 'the pipe is where the child looked');
    });
});

describe('a lock whose process does not say what lies beside the file', { skip: posixOnly || noRuntime }, () => {
    // Line by line, so that each answer passes as soon as it is written.
    const filtered = (t: TestContext, expression: string): string => {
        const { target } = layout(t);
        return standIn(path.dirname(path.dirname(target)), `"$REAL" "$@" | while IFS= read -r line; do printf '%s\\n' "$line" | sed -E '${expression}'; done`);
    };
    const logged = async <T>(run: () => Promise<T>): Promise<{ result: T; lines: string[] }> => {
        const lines: string[] = [];
        const before = runtime!.runtimeWriteLock.log;
        const said = runtime!.besideNotSaid.said;
        runtime!.besideNotSaid.said = false;
        runtime!.runtimeWriteLock.log = line => lines.push(line);
        try {
            return { result: await run(), lines };
        } finally {
            runtime!.runtimeWriteLock.log = before;
            runtime!.besideNotSaid.said = said;
        }
    };

    for (const [kind, program] of [
        ['gives none', String.raw`s/,"beside":(null|\{[^}]*\})//g`],
        ['gives one of another shape', String.raw`s/"beside":\{[^}]*\}/"beside":{"wal":"many"}/g`]
    ]) {
        it(`saves by the looks by path, says so once, and refuses a log with frames there (${kind})`, async (t) => {
            const at = filtered(t, program);
            const first = layout(t);
            const second = layout(t);
            writeDatabase(first.target);
            writeDatabase(second.target);
            const { lines } = await logged(() => withRuntime(async () => {
                await save(fs, first.target, first.image);
                await save(fs, second.target, second.image);
            }, at));
            assert.equal(tablesOf(first.target), 'fresh');
            assert.equal(tablesOf(second.target), 'fresh');
            assert.deepEqual(lines.filter(line => line.includes('did not say what lies beside')).length, 1, lines.join('\n'));
            const third = layout(t);
            rowOnlyInLog(third.target);
            await logged(() => withRuntime(() => assert.rejects(save(fs, third.target, third.image), /uncheckpointed frames/), at));
            assert.equal(keptRows(third.target), 1);
        });
    }
});

describe('what a lock says lies beside its file', () => {
    // Read lazily: these are the shapes the save goes by.
    const lock = () => require('../../src/runtimeWriteLock') as typeof import('../../src/runtimeWriteLock');
    const paged = () => require('../../src/pagedWritableSave') as typeof import('../../src/pagedWritableSave');

    it('is read only in its own shape, null where no folder is held, and missing otherwise', () => {
        const { besideFrom } = lock();
        assert.deepEqual(besideFrom({ beside: { wal: 0, journal: 'none' } }), { wal: 0, journal: 'none' });
        assert.deepEqual(besideFrom({ beside: { wal: 'none', journal: 'hot' } }), { wal: 'none', journal: 'hot' });
        assert.equal(besideFrom({ beside: null }), null);
        for (const beside of [undefined, {}, { wal: -1, journal: 'none' }, { wal: 1.5, journal: 'none' }, { wal: '32', journal: 'none' },
            { wal: 0 }, { wal: 0, journal: 'warm' }, { journal: 'none' }, 'none', 0, [0, 'none']]) {
            assert.equal(besideFrom({ beside }), undefined, JSON.stringify(beside));
        }
        assert.equal(besideFrom(undefined), undefined);
    });

    it('refuses frames, a journal not read under the lock, a journal name that is not a file, and what could not be looked at', () => {
        const { assertBesideAsHeld } = paged();
        const frames = () => new Error('frames');
        for (const beside of [undefined, null, { wal: 'none', journal: 'none' }, { wal: 0, journal: 'clear' }, { wal: 32, journal: 'none' }] as const) {
            assert.doesNotThrow(() => assertBesideAsHeld('/d/t.db', beside, frames), JSON.stringify(beside));
        }
        assert.throws(() => assertBesideAsHeld('/d/t.db', { wal: 33, journal: 'none' }, frames), /^Error: frames$/);
        assert.throws(() => assertBesideAsHeld('/d/t.db', { wal: 'none', journal: 'hot' }, frames), (error: Error & { momentary?: boolean }) =>
            /changed during the save/.test(error.message) && error.momentary === true);
        assert.throws(() => assertBesideAsHeld('/d/t.db', { wal: 'none', journal: 'other' }, frames), /leads to something other than a regular file/);
        assert.throws(() => assertBesideAsHeld('/d/t.db', { wal: 'unknown', journal: 'none' }, frames), /Cannot verify/);
        assert.throws(() => assertBesideAsHeld('/d/t.db', { wal: 'none', journal: 'unknown' }, frames), /Cannot verify/);
    });
});
