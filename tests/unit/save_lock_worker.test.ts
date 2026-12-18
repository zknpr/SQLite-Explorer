import './vscode_mock_setup';
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Module from 'node:module';
import { Worker } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { mockVscode } from './mocks/vscode';
import { connectWorkerPort, type WorkerPort } from '../../src/core/rpc';
import { noRuntime, posixOnly, readerElsewhere, root, runtime, standIn, withRuntime, withoutRuntime } from './helpers/save-lock';
import { stagingFolders } from '../../src/atomicDatabaseWrite';

/**
 * A WebAssembly save is made in the worker thread, the built out/worker.cjs,
 * which has its own copy of the setting that names the bundled runtime. The
 * extension host passes it with each open, and the save takes SQLite's lock
 * through that runtime. The runtime here is a stand-in that leaves a mark each
 * time it starts and then runs the bundled one.
 */

const workerPath = path.join(root, 'out', 'worker.cjs');
const wasmPath = path.join(root, 'assets', 'sqlite3.wasm');
// The command that builds the worker; it writes out/worker.cjs also when it ends on a bundle size budget.
const rebuild = `run this to build it: cd '${root}' && node scripts/build.mjs`;
const unbuilt = fs.existsSync(workerPath) && fs.existsSync(wasmPath) ? false : `out/worker.cjs is not built; ${rebuild}`;

/** The newest TypeScript file under `directory`. */
function newestSource(directory: string): { file: string; mtimeMs: number } {
    let newest = { file: directory, mtimeMs: 0 };
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const full = path.join(directory, entry.name);
        const candidate = entry.isDirectory()
            ? newestSource(full)
            : entry.name.endsWith('.ts') ? { file: full, mtimeMs: fs.statSync(full).mtimeMs } : newest;
        if (candidate.mtimeMs > newest.mtimeMs) newest = candidate;
    }
    return newest;
}
// Every file under src/ counts, a superset of what the worker bundles: a
// worker older than any of them may not be the code under test.
const newest = newestSource(path.join(root, 'src'));
const stale = unbuilt === false && fs.statSync(workerPath).mtimeMs < newest.mtimeMs
    ? `out/worker.cjs is older than ${path.relative(root, newest.file)}; ${rebuild}`
    : false;
const WAIT_MS = 1500;
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

const lines: string[] = [];
/** What the workers the extension host makes are given, where a test sets it; otherwise what a worker inherits. */
let workerOptions: object | undefined;
const originalRequire = Module.prototype.require;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
(Module.prototype as any).require = function (this: unknown, id: string) {
    if (id === './main') return { GlobalOutputChannel: { appendLine: (line: string) => lines.push(line) } };
    if (id === './platform/threadPool') {
        const threadPool = originalRequire.call(this, id) as typeof import('../../src/platform/threadPool');
        const RealWorker = threadPool.Worker as unknown as new (file: string, options?: object) => object;
        return {
            ...threadPool,
            Worker: class extends RealWorker {
                constructor(_file: string, options?: object) { super(workerPath, { ...options, ...workerOptions }); }
            }
        };
    }
    return originalRequire.call(this, id);
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
const factory = require('../../src/workerFactory') as typeof import('../../src/workerFactory');
Module.prototype.require = originalRequire;

function fileUri(fsPath: string): import('vscode').Uri {
    return {
        scheme: 'file', authority: '', path: fsPath, query: '', fragment: '', fsPath,
        with({ path: nextPath }: { path: string }) { return fileUri(nextPath); },
        toString: () => `file://${fsPath}`
    } as unknown as import('vscode').Uri;
}

// Skipped where no worker is built, except in CI, where the build comes first.
describe('a WebAssembly save in the worker thread', { skip: noRuntime || posixOnly || (process.env.CI ? false : unbuilt) }, () => {
    const originalFs = mockVscode.workspace.fs;
    let directory: string;

    before(() => {
        directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'save-lock-worker-')));
        Object.defineProperty(mockVscode.workspace, 'fs', {
            value: {
                ...originalFs,
                stat: async (uri: { fsPath: string }) => {
                    const stats = await fs.promises.stat(uri.fsPath);
                    return { type: stats.isFile() ? 1 : 2, ctime: stats.ctimeMs, mtime: stats.mtimeMs, size: stats.size };
                },
                readFile: async (uri: { fsPath: string }) => new Uint8Array(await fs.promises.readFile(path.resolve(uri.fsPath)))
            },
            writable: true,
            configurable: true
        });
        factory.setDesktopTestDatabaseBackend('wasm');
    });

    after(() => {
        factory.setDesktopTestDatabaseBackend(undefined);
        Object.defineProperty(mockVscode.workspace, 'fs', { value: originalFs, writable: true, configurable: true });
        fs.rmSync(directory, { recursive: true, force: true });
    });

    /** A database of one row, and a stand-in for the runtime beside it. */
    function fixture(name: string): { file: string; mark: string; runtimeAt: string } {
        const folder = path.join(directory, name);
        fs.mkdirSync(folder);
        const file = path.join(folder, 'items.db');
        const db = new DatabaseSync(file);
        db.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO items VALUES (1, 'before')");
        db.close();
        const mark = path.join(folder, 'started');
        return { file, mark, runtimeAt: standIn(folder, `printf x >> '${mark}'\nexec "$REAL" "$@"`) };
    }
    const nameIn = (file: string): unknown => {
        const db = new DatabaseSync(file, { readOnly: true });
        try {
            return (db.prepare('SELECT name FROM items').get() as { name: unknown }).name;
        } finally {
            db.close();
        }
    };
    const starts = (mark: string): number => fs.existsSync(mark) ? fs.readFileSync(mark, 'utf8').length : 0;

    async function saveThroughHost(file: string): Promise<void> {
        const bundle = await factory.createDatabaseConnection(fileUri(root));
        try {
            const connection = await bundle.establishConnection(fileUri(file), 'items.db', false, false);
            assert.equal(await connection.databaseOps.engineKind, 'wasm');
            assert.notEqual(connection.isReadOnly, true);
            await connection.databaseOps.executeQuery("UPDATE items SET name = 'after' WHERE id = 1");
            await connection.databaseOps.writeToFile(file);
        } finally {
            bundle.workerMethods[Symbol.dispose]();
        }
    }

    it('is tested against a built worker no older than the sources it may bundle', () => {
        assert.equal(unbuilt, false);
        assert.equal(stale, false);
    });

    it('takes the lock through the runtime the extension host has when it opens the file', async () => {
        const { file, mark, runtimeAt } = fixture('host-runtime');
        lines.length = 0;
        await withRuntime(() => saveThroughHost(file), runtimeAt);
        assert.equal(nameIn(file), 'after');
        // One start when the document opens, in the background, and one for the save.
        assert.equal(starts(mark), 2);
        assert.deepEqual(lines.filter(line => /bundled runtime/.test(line)), []);
    });

    it('takes it in its own process when the extension host has no runtime', async () => {
        const { file, mark } = fixture('host-none');
        await withoutRuntime(() => saveThroughHost(file));
        assert.equal(nameIn(file), 'after');
        assert.equal(starts(mark), 0);
    });

    it('the worker takes the lock through the runtime given with the open, and in its own process without one', async () => {
        for (const given of [true, false]) {
            const { file, mark, runtimeAt } = fixture(given ? 'given' : 'not-given');
            const worker = new Worker(workerPath);
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const proxy = connectWorkerPort<any>(worker as unknown as WorkerPort, ['initializeDatabase', 'runQuery', 'writeToFile'], undefined, 30_000);
            try {
                await proxy.initializeDatabase('items.db', {
                    content: null, filePath: file, maxSize: 0, readOnlyMode: false, queryTimeout: 2000,
                    wasmBinary: new Uint8Array(fs.readFileSync(wasmPath)),
                    ...(given ? { writeLockRuntime: runtimeAt } : {})
                });
                await proxy.runQuery("UPDATE items SET name = 'after' WHERE id = 1");
                await proxy.writeToFile(file);
            } finally {
                await worker.terminate();
            }
            assert.equal(nameIn(file), 'after', given ? 'given' : 'not given');
            assert.equal(starts(mark), given ? 1 : 0, given ? 'given' : 'not given');
        }
    });

    /**
     * Loaded first in a worker: the folder named in its environment as on a
     * volume that keeps rights elsewhere (NFS by its statfs number, and on
     * macOS of a kind no program names), its temporary folder full, and on
     * Linux no path to a file through a descriptor.
     */
    const KEPT_ELSEWHERE = `const fs = require('fs');
const childProcess = require('child_process');
const folder = process.env.SQLITE_EXPLORER_TEST_KEPT_ELSEWHERE;
const temporary = fs.realpathSync.native(require('os').tmpdir());
const statfsSync = fs.statfsSync;
fs.statfsSync = (file, options) => {
  const stats = statfsSync(file, options);
  if (String(file) === folder) return { ...stats, type: options?.bigint ? 0x6969n : 0x6969 };
  if (String(file) === temporary) return { ...stats, bavail: options?.bigint ? 0n : 0 };
  return stats;
};
const openSync = fs.openSync;
fs.openSync = (file, ...rest) => {
  if (file === '/') throw Object.assign(new Error("EACCES: permission denied, open '/'"), { code: 'EACCES' });
  return openSync(file, ...rest);
};
const spawnSync = childProcess.spawnSync;
childProcess.spawnSync = (file, args, ...rest) => Array.isArray(args) && args.includes('kind')
  ? { pid: 0, output: [], stdout: '', stderr: '', status: null, signal: null, error: Object.assign(new Error('spawnSync ENOENT'), { code: 'ENOENT' }) }
  : spawnSync(file, args, ...rest);
`;

    it('writes the new file from the engine\'s image, and stages nothing, where the temporary folder cannot take a snapshot, whether the extension host names its storage or not', async (t) => {
        const folder = path.join(directory, 'storage');
        fs.mkdirSync(folder);
        const preload = path.join(folder, 'kept-elsewhere.cjs');
        fs.writeFileSync(preload, KEPT_ELSEWHERE);
        t.after(() => { workerOptions = undefined; stagingFolders.storage = undefined; });
        // Not named first, then named, in the same place.
        const storage = path.join(folder, 'global-storage', 'save-copies');
        for (const named of [false, true]) {
            const file = database(named ? 'storage-named' : 'storage-not-named');
            const env: Record<string, string | undefined> = { ...process.env, SQLITE_EXPLORER_TEST_KEPT_ELSEWHERE: path.dirname(file) };
            delete env.XDG_RUNTIME_DIR;
            workerOptions = { execArgv: ['--require', preload], env };
            stagingFolders.storage = named ? storage : undefined;
            lines.length = 0;
            await withoutRuntime(() => saveThroughHost(file));
            assert.equal(nameIn(file), 'after', named ? 'named' : 'not named');
            // No copy is written by name beside the destination, and none in the storage.
            assert.deepEqual(lines.filter(line => /keeps permissions the save cannot read/.test(line)), [], JSON.stringify(lines));
            assert.equal(fs.existsSync(storage), false);
            assert.deepEqual(fs.readdirSync(path.dirname(file)).filter(name => name !== path.basename(file)), []);
        }
    });

    /** A database of one row, in a folder of its own. */
    function database(name: string): string {
        const folder = path.join(directory, name);
        fs.mkdirSync(folder);
        const file = path.join(folder, 'items.db');
        const db = new DatabaseSync(file);
        db.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO items VALUES (1, 'before')");
        db.close();
        return file;
    }

    async function opened(file: string): Promise<{ save(): Promise<number>; close(): void }> {
        const bundle = await factory.createDatabaseConnection(fileUri(root));
        let connection: Awaited<ReturnType<typeof bundle.establishConnection>>;
        try {
            connection = await bundle.establishConnection(fileUri(file), 'items.db', false, false);
            assert.equal(await connection.databaseOps.engineKind, 'wasm');
        } catch (error) {
            // A worker left running would keep this test's process alive.
            bundle.workerMethods[Symbol.dispose]();
            throw error;
        }
        return {
            save: async () => {
                await connection.databaseOps.executeQuery("UPDATE items SET name = 'after' WHERE id = 1");
                const started = performance.now();
                await connection.databaseOps.writeToFile(file);
                return performance.now() - started;
            },
            close: () => bundle.workerMethods[Symbol.dispose]()
        };
    }

    /** The extension host's runtime at `at`, with its waits set to `WAIT_MS`, for the length of `run`. */
    async function withHostRuntime<T>(at: string, run: () => Promise<T>): Promise<T> {
        const lock = runtime!.runtimeWriteLock;
        const answerWait = lock.answerWaitMs;
        lock.answerWaitMs = WAIT_MS;
        try {
            return await withRuntime(run, at);
        } finally {
            lock.answerWaitMs = answerWait;
        }
    }

    it('starts the runtime when the first WebAssembly document opens, and waits for one that says nothing at most once in a session', async () => {
        const folder = path.join(directory, 'silent-session');
        fs.mkdirSync(folder);
        const mark = path.join(folder, 'started');
        const silent = standIn(folder, `printf x >> '${mark}'\nexec sleep 30`);
        const files = [database('silent-a'), database('silent-b')];
        const took = await withHostRuntime(silent, async () => {
            const documents: Awaited<ReturnType<typeof opened>>[] = [];
            try {
                for (const file of files) documents.push(await opened(file));
                // Started once, in the background, for the two opens, before any save.
                const deadline = performance.now() + 5000;
                while (starts(mark) === 0 && performance.now() < deadline) await sleep(20);
                assert.equal(starts(mark), 1);
                return [await documents[0].save(), await documents[1].save()];
            } finally {
                for (const document of documents) document.close();
            }
        });
        for (const file of files) assert.equal(nameIn(file), 'after');
        // The first waits for what is left of the start at the open; the other does not wait.
        assert.ok(took[0] < WAIT_MS + 1000, `${took[0]} ms`);
        assert.ok(took[1] < WAIT_MS / 2, `${took[1]} ms`);
    });

    // The engine chosen as in the editor (no backend forced), and the native engine forced.
    for (const backend of [undefined, 'native'] as const) {
        it(`starts no runtime for a document the native engine opens (${backend ? 'native engine forced' : 'engine chosen as in the editor'})`, async () => {
            const folder = path.join(directory, `native-open-${backend ?? 'chosen'}`);
            fs.mkdirSync(folder);
            const mark = path.join(folder, 'started');
            const counted = standIn(folder, `printf x >> '${mark}'\nexec "$REAL" "$@"`);
            const file = database(`native-open-${backend ?? 'chosen'}-db`);
            factory.setDesktopTestDatabaseBackend(backend);
            try {
                await withHostRuntime(counted, async () => {
                    const bundle = await factory.createDatabaseConnection(fileUri(root));
                    try {
                        const connection = await bundle.establishConnection(fileUri(file), 'items.db', false, false);
                        assert.equal(await connection.databaseOps.engineKind, 'native');
                        await sleep(500);
                    } finally {
                        bundle.workerMethods[Symbol.dispose]();
                    }
                });
            } finally {
                factory.setDesktopTestDatabaseBackend('wasm');
            }
            assert.equal(starts(mark), 0);
        });
    }

    it('does not give back, after a save that failed, what the extension host gave it', async () => {
        const folder = path.join(directory, 'given-back');
        fs.mkdirSync(folder);
        const answers = path.join(folder, 'answers');
        const pids = path.join(folder, 'pids');
        // Says nothing until told to answer.
        const later = standIn(folder, `echo $$ >> '${pids}'\nif [ ! -e '${answers}' ]; then exec sleep 30; fi\nexec "$REAL" "$@"`);
        const file = database('given-back-db');
        const started = (): number[] => fs.existsSync(pids) ? fs.readFileSync(pids, 'utf8').trim().split('\n').map(Number) : [];
        try {
            await withHostRuntime(later, async () => {
                const document = await opened(file);
                try {
                    // The start at the open says nothing: the runtime is silent.
                    const deadline = performance.now() + 10_000;
                    while (!runtime!.knowledgeHere()?.silent && performance.now() < deadline) await sleep(20);
                    assert.equal(runtime!.knowledgeHere()?.silent, true);
                    fs.writeFileSync(answers, '');
                    // The save is given "silent" and starts the runtime in the background, which answers while the
                    // save, made in the extension host beside another program, is refused.
                    const reader = await readerElsewhere(file);
                    try {
                        await assert.rejects(document.save(), /Cannot acquire the exclusive SQLite lock/);
                    } finally {
                        await reader.letGo();
                    }
                    await sleep(200);
                    assert.equal(runtime!.knowledgeHere()?.silent, false);
                    assert.equal(runtime!.knowledgeHere()?.everStarted, true);
                } finally {
                    document.close();
                }
            });
        } finally {
            for (const pid of started()) {
                try {
                    process.kill(pid, 'SIGKILL');
                } catch {
                    // Ended.
                }
            }
        }
    });

    /** The save's children (out/save-child.cjs) this process has running. */
    function saveChildren(): number[] {
        const listed = execFileSync('ps', ['-A', '-o', 'pid=,ppid=,command='], { encoding: 'utf8' });
        return listed.split('\n').map(line => line.trim().split(/\s+/)).filter(([, ppid, ...command]) => Number(ppid) === process.pid && command.join(' ').includes('save-child.cjs')).map(([pid]) => Number(pid));
    }

    it('ends the children a save made in the worker thread when the worker is ended during the save', { skip: posixOnly }, async () => {
        const file = database('ended-during-save');
        // Another program keeps the file, so the save's child is still asked for the lock when the worker is ended.
        const reader = await readerElsewhere(file);
        let children: number[] = [];
        try {
            await withoutRuntime(async () => {
                const document = await opened(file);
                try {
                    void document.save().catch(() => undefined);
                    const deadline = performance.now() + 5000;
                    while ((children = saveChildren()).length === 0 && performance.now() < deadline) await sleep(10);
                    assert.notEqual(children.length, 0, 'a child for the save\'s lock');
                } finally {
                    document.close();
                }
            });
            const deadline = performance.now() + 2000;
            while (saveChildren().some(pid => children.includes(pid)) && performance.now() < deadline) await sleep(20);
            assert.deepEqual(saveChildren().filter(pid => children.includes(pid)), []);
        } finally {
            for (const pid of children) {
                try {
                    process.kill(pid, 'SIGKILL');
                } catch {
                    // Ended.
                }
            }
            await reader.letGo();
        }
    });

    it('ends a child of the worker\'s save that waits in an open when the document is closed, through what the extension host gives the worker', { skip: posixOnly }, async () => {
        const file = database('ended-while-waiting');
        const folder = path.dirname(file);
        const pipe = path.join(folder, 'pipe');
        execFileSync('mkfifo', [pipe]);
        const mark = path.join(folder, 'child');
        // Loaded into the save's child (NODE_OPTIONS, which it inherits): it waits in an open of a
        // pipe when it looks at the database, as SQLite's open of a pipe at a journal's name does.
        const hook = path.join(folder, 'hook.cjs');
        fs.writeFileSync(hook, [
            // Only in the child: a worker thread given this environment may load it too.
            "if (process.argv.some(arg => arg.endsWith('save-child.cjs'))) {",
            "const fs = require('node:fs'); const real = fs.lstatSync; let once = false;",
            `fs.lstatSync = function (p, ...rest) { if (!once && String(p).endsWith(${JSON.stringify(path.join(path.basename(folder), 'items.db'))})) { once = true;`,
            `  fs.writeFileSync(${JSON.stringify(mark + '.part')}, String(process.pid)); fs.renameSync(${JSON.stringify(mark + '.part')}, ${JSON.stringify(mark)}); fs.openSync(${JSON.stringify(pipe)}, 'r'); }`,
            '  return real.call(this, p, ...rest); };',
            '}'
        ].join('\n'));
        workerOptions = { env: { ...process.env, NODE_OPTIONS: `--require ${hook}` } };
        let pid = 0;
        try {
            await withoutRuntime(async () => {
                const document = await opened(file);
                try {
                    void document.save().catch(() => undefined);
                    const deadline = performance.now() + 10_000;
                    while (!fs.existsSync(mark) && performance.now() < deadline) await sleep(20);
                    pid = Number(fs.readFileSync(mark, 'utf8'));
                    assert.ok(pid > 0);
                } finally {
                    document.close();
                }
            });
            await sleep(1000);
            // Ended: gone, or left for this process to collect. Not ended: still waiting in the open.
            const state = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim();
            assert.match(state, /^(Z.*)?$/, `state ${state}`);
        } finally {
            workerOptions = undefined;
            if (pid > 0) {
                try {
                    process.kill(pid, 'SIGKILL');
                } catch {
                    // Ended.
                }
            }
            try {
                fs.closeSync(fs.openSync(pipe, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK));
            } catch {
                // No reader left.
            }
        }
    });

    // A runtime that answered when the document opened and says nothing later: the save
    // that waits for it learns that, whether it then saves or is refused, and
    // the extension host takes it back, so no later save waits again.
    for (const outcome of ['saved', 'refused'] as const) {
        it(`passes back what a save learned of the runtime when the save is ${outcome}`, async () => {
            const folder = path.join(directory, `silent-later-${outcome}`);
            fs.mkdirSync(folder);
            const answered = path.join(folder, 'answered');
            const pids = path.join(folder, 'pids');
            // Answers the first time it is started, and says nothing after that.
            const later = standIn(folder, `echo $$ >> '${pids}'\nif [ -e '${answered}' ]; then exec sleep 30; fi\n: > '${answered}'\nexec "$REAL" "$@"`);
            const file = database(`silent-later-${outcome}-db`);
            const started = (): number[] => fs.existsSync(pids) ? fs.readFileSync(pids, 'utf8').trim().split('\n').map(Number) : [];
            try {
                const took = await withHostRuntime(later, async () => {
                    // The open starts the runtime, which answers that once.
                    const document = await opened(file);
                    try {
                        const deadline = performance.now() + 10_000;
                        while (!runtime!.knowledgeHere()?.everStarted && performance.now() < deadline) await sleep(20);
                        assert.equal(runtime!.knowledgeHere()?.everStarted, true);
                        if (outcome === 'saved') {
                            const first = await document.save();
                            assert.ok(first >= WAIT_MS, `${first} ms`);
                        } else {
                            // Another program keeps the file: the save waits for the runtime, then is refused in the extension host.
                            const reader = await readerElsewhere(file);
                            try {
                                await assert.rejects(document.save(), /Cannot acquire the exclusive SQLite lock/);
                            } finally {
                                await reader.letGo();
                            }
                        }
                        return await document.save();
                    } finally {
                        document.close();
                    }
                });
                assert.equal(nameIn(file), 'after');
                assert.ok(took < WAIT_MS / 2, `${took} ms`);
            } finally {
                await sleep(WAIT_MS);
                for (const pid of started()) {
                    try {
                        process.kill(pid, 'SIGKILL');
                    } catch {
                        // Ended.
                    }
                }
            }
        });
    }

    // macOS: a save reads and sets stored access lists with another script of
    // the runtime (natives/access-entries.js), before it takes its lock.
    it('learns from the access lists of a save that the runtime says nothing, and passes that back', { skip: process.platform === 'darwin' ? false : 'macOS only' }, async () => {
        const folder = path.join(directory, 'silent-lists');
        fs.mkdirSync(folder);
        const answered = path.join(folder, 'answered');
        const log = path.join(folder, 'starts');
        // Answers the first time it is started, and says nothing after that, for every script.
        const later = standIn(folder, `echo "$$ $2" >> '${log}'\nif [ -e '${answered}' ]; then exec sleep 30; fi\n: > '${answered}'\nexec "$REAL" "$@"`, true);
        const started = (): string[][] => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(line => line.split(' ')) : [];
        const file = database('silent-lists-db');
        try {
            const took = await withHostRuntime(later, async () => {
                // The open starts the runtime, which answers that once.
                const document = await opened(file);
                try {
                    const deadline = performance.now() + 10_000;
                    while (!runtime!.knowledgeHere()?.everStarted && performance.now() < deadline) await sleep(20);
                    assert.equal(runtime!.knowledgeHere()?.everStarted, true);
                    return [await document.save(), await document.save()];
                } finally {
                    document.close();
                }
            });
            assert.equal(nameIn(file), 'after');
            // The first save's first start for its lists says nothing: one wait; no later save waits.
            assert.ok(took[0] >= WAIT_MS && took[0] < 2 * WAIT_MS, `${took[0]} ms`);
            assert.ok(took[1] < WAIT_MS / 2, `${took[1]} ms`);
            assert.equal(started().filter(([, script]) => path.basename(script) === 'access-entries.js').length, 1, JSON.stringify(started()));
        } finally {
            await sleep(WAIT_MS);
            for (const [pid] of started()) {
                try {
                    process.kill(Number(pid), 'SIGKILL');
                } catch {
                    // Ended.
                }
            }
        }
    });

    // Linux: where getfacl gives no answer, what the directory a save makes
    // hands down is read with another script of the runtime
    // (natives/access-entries.js), in the worker thread too.
    it('compares what its directory hands down through the runtime where getfacl gives no answer', { skip: process.platform === 'linux' ? false : 'Linux only' }, async () => {
        const noGetfacl = !['/usr/bin/getfacl', '/bin/getfacl'].some(program => fs.existsSync(program));
        for (const lists of noGetfacl ? ['answered', 'not answered'] as const : ['answered'] as const) {
            const folder = path.join(directory, `handed-down-${lists.replace(' ', '-')}`);
            fs.mkdirSync(folder);
            const log = path.join(folder, 'starts');
            // Notes each start; the control ends the lists' script before it says it started.
            const noting = standIn(folder, `echo "$$ $2" >> '${log}'\n${lists === 'answered' ? '' : 'case "$2" in */access-entries.js) exit 1;; esac\n'}exec "$REAL" "$@"`, true);
            const started = (): string[][] => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(line => line.split(' ')) : [];
            const file = database(`handed-down-db-${lists.replace(' ', '-')}`);
            // A folder other accounts can rename in: the save makes its file in a directory of its own there.
            fs.chmodSync(path.dirname(file), 0o777);
            const at = lines.length;
            await withHostRuntime(noting, async () => {
                const document = await opened(file);
                try {
                    const deadline = performance.now() + 10_000;
                    while (!runtime!.knowledgeHere()?.everStarted && performance.now() < deadline) await sleep(20);
                    await document.save();
                } finally {
                    document.close();
                }
            });
            assert.equal(nameIn(file), 'after', lists);
            const said = lines.slice(at).filter(line => /hands down could not be compared/.test(line));
            assert.equal(said.length, lists === 'answered' ? 0 : 1, `${lists}: ${JSON.stringify(lines.slice(at))}`);
            if (noGetfacl) assert.ok(started().some(([, script]) => path.basename(script) === 'access-entries.js'), `${lists}: ${JSON.stringify(started())}`);
        }
    });

    it('leaves no runtime it started running once the document is closed', async () => {
        const folder = path.join(directory, 'closed');
        fs.mkdirSync(folder);
        const pids = path.join(folder, 'pids');
        const silent = standIn(folder, `echo $$ >> '${pids}'\nexec sleep 30`);
        const file = database('closed-db');
        const started = (): number[] => fs.existsSync(pids) ? fs.readFileSync(pids, 'utf8').trim().split('\n').map(Number) : [];
        const running = (pid: number): boolean => {
            try {
                process.kill(pid, 0);
                return true;
            } catch {
                return false;
            }
        };
        try {
            await withHostRuntime(silent, async () => {
                const document = await opened(file);
                try {
                    // The second save comes while the runtime is silent, which starts it in the background again.
                    await document.save();
                    await document.save();
                } finally {
                    document.close();
                }
            });
            assert.equal(nameIn(file), 'after');
            await sleep(WAIT_MS + 1000);
            assert.ok(started().length >= 1);
            assert.deepEqual(started().filter(running), []);
        } finally {
            for (const pid of started().filter(running)) process.kill(pid, 'SIGKILL');
        }
    });
});
