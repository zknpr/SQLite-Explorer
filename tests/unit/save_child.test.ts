import './vscode_mock_setup';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { childrenOfWorker, saveChild } from '../../src/saveChildHost';
import { acquireSqliteWriteLock, applyChildSettings, childSettings, recoveryPending, thisProcessRules } from '../../src/pagedWritableSave';
import { runtimeWriteLock } from '../../src/runtimeWriteLock';
import { accessEntryTools } from '../../src/posixAccessEntries';
import { unfinishedTransactionJournal, writeDatabase } from './helpers/rollback-journal';
import { freshImage, identity, posixOnly, root, saveInto, tablesOf, withoutRuntime, withScratch } from './helpers/save-lock';
import { bundle, bundled, withChildHook, withoutChild } from './helpers/save-child';

// A save's SQLite work that the bundled runtime does not do is made in a
// child of the save's own (src/saveChildHost.ts, src/saveChild.ts). Windows
// makes it in the extension host.
const skip = posixOnly || (!saveChild.enabled && 'SQLITE_EXPLORER_TEST_SAVE_CHILD=0');

/** A database of `pages` pages or more, with one table, `t`, whose rows read `value`. */
function databaseOf(file: string, value: string, pages = 4): void {
    const db = new DatabaseSync(file);
    db.exec(`PRAGMA page_size = 4096; CREATE TABLE t (v); WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${pages * 3}) INSERT INTO t SELECT '${value}' || zeroblob(1200) FROM n`);
    db.close();
}

/** Whether a connection in another process can write `file` right now: one in this process goes by this process's own record of its locks. */
function writableElsewhere(file: string): boolean {
    const run = spawnSync(process.execPath, ['--no-warnings', '-e', [
        "const { DatabaseSync } = require('node:sqlite');",
        'const db = new DatabaseSync(process.argv[1]);',
        "try { db.exec('PRAGMA busy_timeout = 0; BEGIN IMMEDIATE; ROLLBACK'); process.stdout.write('yes'); } catch { process.stdout.write('no'); } finally { db.close(); }"
    ].join('\n'), file], { encoding: 'utf8', timeout: 20_000 });
    assert.match(run.stdout, /^(yes|no)$/, run.stderr);
    return run.stdout === 'yes';
}

const valuesOf = (file: string): string => {
    const db = new DatabaseSync(file);
    try {
        // The text before the first NUL of each value: rtrim takes char(0) for an empty set, and later Node releases return a TEXT whole.
        return (db.prepare("SELECT group_concat(DISTINCT substr(v, 1, instr(v, char(0)) - 1)) AS v FROM t").get() as { v: string }).v;
    } finally {
        db.close();
    }
};

describe('a save\'s child', { skip }, () => {
    it('holds a save\'s lock in its own process, which this process\'s closing a descriptor of the file does not let go (control: the lock held here)', async () => {
        await withScratch(async (directory) => {
            const database = path.join(directory, 'a.db');
            writeDatabase(database);
            for (const where of ['child', 'here'] as const) {
                const started = saveChild.started;
                const take = () => withoutRuntime(async () => acquireSqliteWriteLock(database, identity(database)));
                const lock = await (where === 'child' ? take() : withoutChild(take));
                try {
                    assert.equal(saveChild.started - started, where === 'child' ? 1 : 0, where);
                    assert.equal(writableElsewhere(database), false, where);
                    // A descriptor of the file opened and closed by this process, as the save's own checks do.
                    fs.closeSync(fs.openSync(database, 'r'));
                    // POSIX lets go of every lock a process holds on a file when it closes any descriptor of it.
                    assert.equal(writableElsewhere(database), where === 'here', where);
                } finally {
                    await lock.release();
                }
                assert.equal(writableElsewhere(database), true, where);
            }
        });
    });

    it('asks a child that took the lock again, in the step that renames, whether it still holds it, and takes it in this process where it has ended', async () => {
        await withScratch(async (directory) => {
            const database = path.join(directory, 'a.db');
            writeDatabase(database);
            const counter = path.join(directory, 'children');
            // The first child ends as soon as it holds the lock; the second a moment later, after the save confirmed it.
            const hook = [
                `const fs = require('node:fs'); const n = (fs.existsSync(${JSON.stringify(counter)}) ? Number(fs.readFileSync(${JSON.stringify(counter)}, 'utf8')) : 0) + 1;`,
                `fs.writeFileSync(${JSON.stringify(counter)}, String(n));`,
                `const write = process.stdout.write.bind(process.stdout);`,
                `(process.stdout as { write: unknown }).write = (chunk: unknown, ...rest: unknown[]) => { const done = (write as (...a: unknown[]) => boolean)(chunk, ...rest);`,
                `  if (String(chunk).includes('"locked":true')) setTimeout(() => process.kill(process.pid, 'SIGKILL'), n === 1 ? 0 : 300); return done; };`
            ].join('\n');
            await withChildHook(hook, () => withoutRuntime(async () => {
                const lock = await acquireSqliteWriteLock(database, identity(database));
                let confirmed: boolean | undefined;
                let atRename: boolean | undefined;
                try {
                    await new Promise(resolve => setTimeout(resolve, 100));
                    // The first child has ended: the lock is taken again, in a second child.
                    await lock.confirm?.();
                    confirmed = !writableElsewhere(database);
                    await new Promise(resolve => setTimeout(resolve, 600));
                    // The second child has ended too, by the step that renames.
                    lock.stillHeld?.();
                    atRename = !writableElsewhere(database);
                } finally {
                    // A child that has ended has nothing to let go; the lock taken here is let go.
                    await Promise.resolve(lock.release()).catch(() => undefined);
                }
                assert.equal(fs.readFileSync(counter, 'utf8'), '2');
                assert.equal(confirmed, true, 'held after the second child took it');
                assert.equal(atRename, true, 'held in the step that renames');
                assert.equal(writableElsewhere(database), true);
            }));
        });
    });

    it('is ended once the worker thread that made it has ended, also while its SQLite waits in an open, by the thread that made that worker', { skip: posixOnly }, async () => {
        for (const ends of [true, false]) {
            await withScratch(async (directory) => {
                const database = path.join(directory, 'a.db');
                writeDatabase(database);
                const pipe = path.join(directory, 'pipe');
                execFileSync('mkfifo', [pipe]);
                // Its id, put under this name whole.
                const mark = path.join(directory, 'child');
                // The child waits in an open, as SQLite's of a pipe at a journal's name does, once asked for the lock.
                const child = bundled([
                    `const fs = require('node:fs'); const real = fs.lstatSync; let once = false;`,
                    `fs.lstatSync = (...args: Parameters<typeof real>) => { if (!once && String(args[0]) === ${JSON.stringify(database)}) { once = true; fs.writeFileSync(${JSON.stringify(mark + '.part')}, String(process.pid)); fs.renameSync(${JSON.stringify(mark + '.part')}, ${JSON.stringify(mark)}); fs.openSync(${JSON.stringify(pipe)}, 'r'); } return real(...args); };`
                ].join('\n'));
                // A worker thread that saves as the extension's does (src/databaseWorker.ts), with no runtime.
                const at = (file: string) => JSON.stringify(path.join(root, file));
                const worker = bundle([
                    `import { workerData } from 'node:worker_threads';`,
                    `import { noteChildrenIn, saveChild } from ${at('src/saveChildHost')};`,
                    `import { acquireSqliteWriteLock } from ${at('src/pagedWritableSave')};`,
                    `import { runtimeWriteLock } from ${at('src/runtimeWriteLock')};`,
                    `noteChildrenIn(workerData);`,
                    `saveChild.command = () => ({ file: process.execPath, args: [workerData.child] });`,
                    `runtimeWriteLock.binary = null;`,
                    `void acquireSqliteWriteLock(workerData.database, workerData.file).catch(() => undefined);`
                ].join('\n'), 'worker.cjs');
                const children = childrenOfWorker();
                const { Worker } = require('node:worker_threads') as typeof import('node:worker_threads');
                const thread = new Worker(worker, { workerData: { ...children.workerData, child, database, file: identity(database) } });
                if (ends) thread.once('exit', children.ended);
                let pid = 0;
                try {
                    const deadline = Date.now() + 15_000;
                    while (!fs.existsSync(mark) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
                    pid = Number(fs.readFileSync(mark, 'utf8'));
                    assert.ok(pid > 0);
                    await thread.terminate();
                    await new Promise(resolve => setTimeout(resolve, 1000));
                    // Ended: gone, or left for this process to collect. Not ended: still waiting in the open.
                    const state = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim();
                    if (ends) assert.match(state, /^(Z.*)?$/, `state ${state}`);
                    else assert.match(state, /^S/, `state ${state}`);
                } finally {
                    await thread.terminate();
                    if (pid > 0) {
                        try {
                            process.kill(pid, 'SIGKILL');
                        } catch {
                            // Ended.
                        }
                    }
                    // The open waits for a writer; one that does not wait lets it return.
                    try {
                        fs.closeSync(fs.openSync(pipe, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK));
                    } catch {
                        // No reader left.
                    }
                }
            });
        }
    });

    it('answers that the name leads to another file where its open finds one', async () => {
        await withScratch(async (directory) => {
            const database = path.join(directory, 'a.db');
            writeDatabase(database);
            const { file, args } = saveChild.command!();
            const { dev, ino } = fs.statSync(database, { bigint: true });
            const ask = (number: bigint) => spawnSync(file, args, {
                input: JSON.stringify({ lock: database, dev: String(dev), ino: String(number), settings: childSettings() }) + '\n',
                encoding: 'utf8', timeout: 20_000
            }).stdout;
            assert.match(ask(ino + 1n), /^\{"started":true\}\n\{"changed":true\}\n/);
            assert.match(ask(ino), /^\{"started":true\}\n\{"locked":true,"beside":null\}\n/);
            assert.equal(writableElsewhere(database), true);
        });
    });

    it('asks whether a journal needs recovering, and gives no answer, within its bound, where the child\'s open finds a pipe at the journal\'s name', async () => {
        await withScratch(async (directory) => {
            const database = path.join(directory, 'a.db');
            writeDatabase(database);
            const journal = unfinishedTransactionJournal(database);
            fs.writeFileSync(`${database}-journal`, journal);
            const probed = saveChild.probed;
            assert.equal(recoveryPending(database), true);
            fs.writeFileSync(`${database}-journal`, Buffer.alloc(journal.length));
            assert.equal(recoveryPending(database), false);
            assert.equal(saveChild.probed - probed, 2);
            // A pipe put at the name as the child starts: its open would wait for a writer.
            fs.writeFileSync(`${database}-journal`, journal);
            const own = saveChild.command!();
            const before = saveChild.command;
            saveChild.command = () => ({
                file: '/bin/sh',
                args: ['-c', 'rm -f "$1" && mkfifo "$1" && shift && exec "$@"', 'sh', `${database}-journal`, own.file, ...own.args]
            });
            const started = performance.now();
            try {
                assert.equal(recoveryPending(database), undefined);
            } finally {
                saveChild.command = before;
            }
            const took = performance.now() - started;
            assert.ok(took < saveChild.probeWaitMs + 2000, `${Math.round(took)} ms`);
            assert.equal(fs.lstatSync(`${database}-journal`).isFIFO(), true);
            assert.equal(saveChild.probed - probed, 2);
        });
    });

    it('holds the journal\'s name for itself while it copies into a file beside a journal SQLite plays back, as this process does', async () => {
        await withScratch(async (directory) => {
            const target = path.join(directory, 'a.db');
            // A file of zeros beside the journal of a transaction SQLite plays back into it, as in windows_access_list.test.ts.
            const made = path.join(directory, 'made.db');
            const writer = new DatabaseSync(made);
            let journal: Buffer;
            try {
                writer.exec('PRAGMA synchronous = OFF; BEGIN; CREATE TABLE t (v)');
                journal = fs.readFileSync(`${made}-journal`);
            } finally {
                writer.close();
            }
            fs.rmSync(made);
            fs.writeFileSync(target, Buffer.alloc(4096));
            fs.writeFileSync(`${target}-journal`, journal);
            const seen = path.join(directory, 'seen.json');
            // What is at the journal's name as the copy's SQLite opens the file, in the child.
            const hook = [
                `const fs = require('node:fs'); const sqlite = require('node:sqlite'); const real = sqlite.backup;`,
                `sqlite.backup = (...args: unknown[]) => { if (!fs.existsSync(${JSON.stringify(seen)})) { const s = fs.lstatSync(${JSON.stringify(target + '-journal')}, { bigint: true }); `,
                `fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ file: s.isFile(), size: String(s.size), uid: String(s.uid) })); } return real(...args); };`
            ].join('\n');
            const started = saveChild.started;
            await withChildHook(hook, () => withoutRuntime(() => saveInto(target, freshImage(directory))));
            assert.equal(tablesOf(target), 'fresh');
            assert.ok(saveChild.started - started >= 1);
            assert.deepEqual(JSON.parse(fs.readFileSync(seen, 'utf8')), { file: true, size: '0', uid: String(process.geteuid!()) });
        });
    });

    it('leaves the journal of a copy whose process ended part way, from which SQLite puts the file back (control: without the journal it does not)', async () => {
        await withScratch(async (directory) => {
            for (const withJournal of [true, false]) {
                const target = path.join(directory, `${withJournal}.db`);
                databaseOf(target, 'old', 1500);
                const snapshot = path.join(directory, 'image.db');
                fs.rmSync(snapshot, { force: true });
                databaseOf(snapshot, 'new', 1500);
                // Ended once half of the pages are copied, past SQLite's cache: some are in the file.
                const hook = [
                    `const sqlite = require('node:sqlite'); const real = sqlite.backup;`,
                    `sqlite.backup = (source: unknown, at: string, options: { progress?: (p: { totalPages: number; remainingPages: number }) => void } = {}) => real(source, at, {`,
                    `  ...options, rate: 50, progress: (p: { totalPages: number; remainingPages: number }) => { options.progress?.(p); if (p.remainingPages * 2 < p.totalPages) process.kill(process.pid, 'SIGKILL'); }`,
                    `});`
                ].join('\n');
                await assert.rejects(
                    withChildHook(hook, () => withoutRuntime(() => saveInto(target, fs.readFileSync(snapshot)))),
                    /the process that copied into it ended\. Where it had written into the file, the journal beside it holds what it replaced/
                );
                assert.ok(fs.statSync(`${target}-journal`).size > 0);
                if (!withJournal) fs.rmSync(`${target}-journal`);
                assert.equal(valuesOf(target) === 'old', withJournal, String(withJournal));
            }
        });
    });

    it('carries what this process knows of the runtime and the switches its checks go by', () => {
        const before = { binary: runtimeWriteLock.binary, use: accessEntryTools.use, storedLists: accessEntryTools.storedLists, platform: thisProcessRules.platform };
        try {
            runtimeWriteLock.binary = path.join(root, 'natives', 'none', 'tjs');
            accessEntryTools.use = null;
            accessEntryTools.storedLists = false;
            thisProcessRules.platform = 'linux';
            const settings = JSON.parse(JSON.stringify(childSettings()));
            runtimeWriteLock.binary = null;
            accessEntryTools.use = undefined;
            accessEntryTools.storedLists = undefined;
            thisProcessRules.platform = 'darwin';
            applyChildSettings(settings);
            assert.equal(runtimeWriteLock.binary, path.join(root, 'natives', 'none', 'tjs'));
            assert.equal(accessEntryTools.use, null);
            assert.equal(accessEntryTools.storedLists, false);
            assert.equal(thisProcessRules.platform, 'linux');
        } finally {
            runtimeWriteLock.binary = before.binary;
            Object.assign(accessEntryTools, { use: before.use, storedLists: before.storedLists });
            thisProcessRules.platform = before.platform;
        }
    });

    // The bundle the build makes (scripts/build.mjs), as save_lock_worker.test.ts runs the built worker.
    it('is built beside the extension, and answers', (t) => {
        const built = path.join(root, 'out', 'save-child.cjs');
        if (!fs.existsSync(built)) {
            if (process.env.CI) assert.fail('out/save-child.cjs is not built: run node scripts/build.mjs');
            return t.skip('out/save-child.cjs is not built (node scripts/build.mjs)');
        }
        const age = fs.statSync(built).mtimeMs;
        const newer = fs.readdirSync(path.join(root, 'src'), { recursive: true, withFileTypes: true })
            .filter(entry => entry.isFile() && fs.statSync(path.join(entry.parentPath, entry.name)).mtimeMs > age)
            .map(entry => entry.name);
        assert.deepEqual(newer, [], 'out/save-child.cjs is older than these files: run node scripts/build.mjs');
        const directory = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'save-child-built-'));
        try {
            const database = path.join(directory, 'a.db');
            writeDatabase(database);
            const { dev, ino } = fs.statSync(database, { bigint: true });
            const run = spawnSync(process.execPath, [built], {
                input: [
                    JSON.stringify({ recovery: database, settings: childSettings() }),
                    JSON.stringify({ lock: database, dev: String(dev), ino: String(ino), settings: childSettings() }),
                    'held', 'release', ''
                ].join('\n'),
                encoding: 'utf8', timeout: 20_000, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
            });
            assert.equal(run.stdout, '{"started":true}\n{"pending":false}\n{"locked":true,"beside":null}\n{"held":true,"beside":null}\n{"released":true}\n', run.stderr);
        } finally {
            fs.rmSync(directory, { recursive: true, force: true });
        }
    });
});

// The copy in a bounded process of its own: one made in this process would keep it from ending.
describe('a copy into a file whose journal\'s name leads to a pipe', { skip }, () => {
    it('ends, refused, once the child makes no progress for its wait, and writes nothing into the file', () => {
        const directory = fs.realpathSync(fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'save-child-pipe-')));
        try {
            const script = path.join(directory, 'copy.ts');
            fs.writeFileSync(script, pipeCopyScript(directory, true));
            const run = spawnSync(process.execPath, ['--import', 'tsx', script], { encoding: 'utf8', timeout: 60_000 });
            assert.equal(run.signal, null, `still waiting after 60 s: ${run.stdout}`);
            assert.match(run.stdout, /^refused: Cannot write into '.*': the copy into it made no progress for 3 s and was ended\./m, run.stderr);
            assert.match(run.stdout, /^target: unchanged$/m);
        } finally {
            fs.rmSync(directory, { recursive: true, force: true });
        }
    });
});

/**
 * A script that copies a fresh database into `directory`/a.db with the
 * extension host's own copy (the runtime is not used), the journal's name
 * beside it given to a pipe right before SQLite's backup begins: in the
 * script's own process, and, `throughChild`, in the save's child too.
 */
export function pipeCopyScript(directory: string, throughChild: boolean): string {
    const at = (name: string) => JSON.stringify(path.join(root, name));
    const target = path.join(directory, 'a.db');
    const hook = [
        `const { execFileSync } = require('node:child_process'); const fs = require('node:fs'); const sqlite = require('node:sqlite'); const real = sqlite.backup;`,
        `sqlite.backup = (...args: unknown[]) => { fs.rmSync(${JSON.stringify(target + '-journal')}, { force: true }); execFileSync('mkfifo', [${JSON.stringify(target + '-journal')}]); return real(...args); };`
    ].join('\n');
    return [
        `import fs from 'node:fs';`,
        `import { DatabaseSync } from 'node:sqlite';`,
        `import { runtimeWriteLock } from ${at('src/runtimeWriteLock')};`,
        `import { writeInto } from ${at('src/atomicDatabaseWrite')};`,
        `runtimeWriteLock.binary = null;`,
        `const target = ${JSON.stringify(target)}; const image = ${JSON.stringify(path.join(directory, 'image.db'))};`,
        `const make = (file: string, table: string) => { const d = new DatabaseSync(file); d.exec(\`CREATE TABLE \${table} (v); INSERT INTO \${table} VALUES (zeroblob(9000))\`); d.close(); };`,
        `make(target, 'old'); make(image, 'fresh');`,
        `const hook = ${JSON.stringify(hook)};`,
        // In this process, where the copy is made here.
        `new Function('require', hook.replace(/: unknown\\[\\]/g, ''))(require);`,
        `(async () => {`,
        `  const { dev, ino } = fs.statSync(target, { bigint: true }); const before = fs.readFileSync(target);`,
        `  let copy = () => writeInto(image, target, { dev, ino }, () => () => undefined, () => undefined, () => undefined);`,
        ...(throughChild ? [
            `  const { saveChild } = require(${at('src/saveChildHost')}); saveChild.quietMs = 3000;`,
            `  const { withChildHook } = require(${at('tests/unit/helpers/save-child')});`,
            `  const direct = copy; copy = () => withChildHook(hook, direct);`
        ] : []),
        `  const said = await copy().then(() => 'saved', (error: Error) => 'refused: ' + error.message);`,
        `  console.log(said);`,
        // Its bytes: SQLite's open of it would wait at the pipe, which is still there.
        `  console.log('target: ' + (fs.readFileSync(target).equals(before) ? 'unchanged' : 'changed'));`,
        `  process.exit(0);`,
        `})();`
    ].join('\n');
}
