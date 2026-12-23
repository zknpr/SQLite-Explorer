import childProcess from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { writeDatabaseSnapshotAtomically, type AtomicDatabaseWriteLogger } from '../../../src/atomicDatabaseWrite';
import type { AccessListHost } from '../../../src/windowsAccessList';

/** What the tests of a save's SQLite lock share. */

export const root = path.resolve(__dirname, '..', '..', '..');
export const runtime = (() => {
    try {
        return require('../../../src/runtimeWriteLock') as typeof import('../../../src/runtimeWriteLock');
    } catch {
        return undefined;
    }
})();
const platformDirectory = ({ darwin: { arm64: 'aarch64-macos', x64: 'x86_64-macos' }, linux: { arm64: 'aarch64-linux-gnu', x64: 'x86_64-linux-gnu' }, win32: { x64: 'x86_64-windows', arm64: 'x86_64-windows' } } as Record<string, Record<string, string>>)[process.platform]?.[process.arch];
export const binary = platformDirectory ? path.join(root, 'natives', platformDirectory, process.platform === 'win32' ? 'tjs.exe' : 'tjs') : null;
export const noRuntime = binary !== null && fs.existsSync(binary) ? false : 'no runtime is bundled for this platform';
export const posixOnly = process.platform === 'win32' ? 'POSIX only' : false;

/** The lock through the runtime at `at` (the bundled one by default) for the length of `run`. */
export async function withRuntime<T>(run: () => Promise<T>, at: string | null = binary): Promise<T> {
    const before = runtime?.runtimeWriteLock.binary ?? null;
    if (runtime) runtime.runtimeWriteLock.binary = at;
    try {
        return await run();
    } finally {
        if (runtime) runtime.runtimeWriteLock.binary = before;
    }
}

/** The lock taken in this process for the length of `run`, as where no runtime is bundled. */
export const withoutRuntime = <T>(run: () => Promise<T>): Promise<T> => withRuntime(run, null);

/**
 * A stand-in for the runtime at a path of its own under `directory`, with the
 * runtime's scripts and library beside it as the bundled ones are. It runs
 * `script` in a POSIX shell, with the bundled binary as $REAL, when it is
 * started for the lock's script. Started for the access lists' script (macOS),
 * it runs the bundled runtime, unless `everyScript`: then `script` too.
 */
export function standIn(directory: string, script: string, everyScript = false): string {
    const natives = path.join(directory, 'natives');
    const own = path.join(natives, 'stand-in');
    fs.mkdirSync(own, { recursive: true });
    for (const name of ['write-lock.js', 'access-entries.js', 'hold-folders.js'].filter(name => fs.existsSync(path.join(root, 'natives', name)))) {
        fs.symlinkSync(path.join(root, 'natives', name), path.join(natives, name));
    }
    for (const name of fs.readdirSync(path.dirname(binary!)).filter(name => name.startsWith('query-plan.'))) {
        fs.symlinkSync(path.join(path.dirname(binary!), name), path.join(own, name));
    }
    const file = path.join(own, 'tjs');
    // The runtime's first argument is `run`, its second the script.
    const listsOnTheRuntime = everyScript ? '' : 'case "$2" in */access-entries.js) exec "$REAL" "$@";; esac\n';
    // Each process notes itself, for `withScratch` to wait for.
    fs.writeFileSync(file, `#!/bin/sh\n[ -n "$SQLITE_EXPLORER_STAND_IN_WARMING" ] && exit 0\necho $$ >> '${path.join(natives, 'pids')}'\nREAL='${binary}'\n${listsOnTheRuntime}${script}\n`);
    fs.chmodSync(file, 0o755);
    // Run once here, doing nothing: macOS looks at a program it has not run
    // before when it is first run, which took from 40 ms to over half a second
    // on a loaded machine, more than a test's wait for an answer can spare.
    const warmed = childProcess.spawnSync(file, [], { env: { ...process.env, SQLITE_EXPLORER_STAND_IN_WARMING: '1' }, stdio: 'ignore' });
    if (warmed.status !== 0) throw new Error(`The stand-in at '${file}' did not run: ${warmed.error ?? `status ${warmed.status}`}`);
    return file;
}

/**
 * A stand-in that runs the bundled runtime and passes its answers on; with
 * `endsAfterLock`, it ends the runtime as soon as it has passed on that the
 * lock is held, and then ends itself. With 'after held', it ends the runtime
 * when the runtime says it still holds the lock, and passes that on once the
 * runtime has ended: the lock is gone by the time the save reads it. The
 * runtime then reads the save's input itself, which the stand-in does not
 * keep open, so that its input has no reader once it has ended, as a
 * runtime's has.
 */
export function relayingStandIn(directory: string, endsAfterLock: boolean | 'after held'): string {
    const relay = path.join(directory, 'relay.js');
    fs.writeFileSync(relay, `
const { spawn } = require('child_process');
const [real, ...args] = process.argv.slice(2);
const inputOwn = ${endsAfterLock === 'after held'};
const runtime = spawn(real, args, { stdio: [inputOwn ? 0 : 'pipe', 'pipe', 'ignore'] });
if (inputOwn) {
    // Its own descriptor of that input let go, and the number kept taken.
    const files = require('fs');
    files.closeSync(0);
    files.openSync('/dev/null', 'r');
} else {
    process.stdin.pipe(runtime.stdin);
    runtime.stdin.on('error', () => {});
}
let seen = '';
runtime.stdout.on('data', chunk => {
    seen += chunk;
    const locked = seen.includes('"locked":true');
    if (${endsAfterLock === 'after held'} && seen.includes('"held":true')) {
        runtime.on('exit', () => process.stdout.write(chunk));
        runtime.kill('SIGKILL');
        return;
    }
    process.stdout.write(chunk, () => { if (locked && ${endsAfterLock === true}) runtime.kill('SIGKILL'); });
});
// Once what was passed on is written.
runtime.on('close', () => process.stdout.write('', () => process.exit(0)));
`);
    return standIn(directory, `exec '${process.execPath}' '${relay}' "$REAL" "$@"`);
}

/**
 * Asks another process, right before each rename onto `target` this
 * process makes, whether it could take SQLite's lock on the file there; the
 * answers, in order, until `stop` is called.
 */
export function lockedAtRename(target: string): { answers: Array<'locked' | 'free'>; stop(): void } {
    const answers: Array<'locked' | 'free'> = [];
    const rename = fs.renameSync;
    const spawnSync = childProcess.spawnSync;
    const ask = 'const { DatabaseSync } = require("node:sqlite"); const db = new DatabaseSync(process.env.TARGET);'
        + ' try { db.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE"); db.exec("ROLLBACK"); process.stdout.write("free"); }'
        + ' catch { process.stdout.write("locked"); } finally { db.close(); }';
    const askNow = (): void => {
        const asked = spawnSync(process.execPath, ['-e', ask], { env: { ...process.env, TARGET: target }, encoding: 'utf8' });
        answers.push(asked.stdout === 'locked' ? 'locked' : 'free');
    };
    (fs as { renameSync: typeof fs.renameSync }).renameSync = (from: fs.PathLike, to: fs.PathLike) => {
        if (path.resolve(String(to)) === target) askNow();
        return rename(from, to);
    };
    // A rename made by the save's helper process, from inside a directory.
    (childProcess as { spawnSync: unknown }).spawnSync = (command: string, args?: readonly string[], options?: childProcess.SpawnSyncOptions) => {
        if (command === process.execPath && args?.[0] === '-e' && /renameSync\(/.test(args[1] ?? '')
            && typeof options?.input === 'string' && options.input.includes(path.basename(target))) {
            askNow();
        }
        return spawnSync(command, args ?? [], options ?? {});
    };
    return {
        answers,
        stop: () => {
            (fs as { renameSync: typeof fs.renameSync }).renameSync = rename;
            (childProcess as { spawnSync: unknown }).spawnSync = spawnSync;
        }
    };
}

export async function withScratch(run: (directory: string) => Promise<void>): Promise<void> {
    // Spelled as a save resolves it (fs.promises.realpath): on Windows the long
    // names and the letter case the volume keeps, which the temporary folder's
    // path need not have (C:\WINDOWS\TEMP, an 8.3 name in a profile's path).
    const directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-explorer-save-lock-')));
    try {
        await run(directory);
    } finally {
        // A start of the runtime still running in the background is ended, and every process of a stand-in
        // made in the folder, which can still write into it, has ended before the folder is removed.
        runtime?.stopRuntimeInBackground();
        await standInsEnded(directory);
        // What else ends only just after the test (a runtime that is letting its lock go) is waited for here.
        fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
}

/**
 * Waits, for five seconds at most, until no process a stand-in under `directory` noted is running. A
 * process is only looked at, never signalled: its number may since have been given to another.
 */
async function standInsEnded(directory: string): Promise<void> {
    const noted = path.join(directory, 'natives', 'pids');
    if (!fs.existsSync(noted)) return;
    const running = (pid: number): boolean => {
        try {
            process.kill(pid, 0);
            return true;
        } catch (error) {
            return (error as NodeJS.ErrnoException).code === 'EPERM';
        }
    };
    const end = performance.now() + 5000;
    for (;;) {
        const pids = fs.readFileSync(noted, 'utf8').split('\n').filter(Boolean).map(Number);
        const left = pids.filter(running);
        if (left.length === 0) return;
        if (performance.now() >= end) {
            // Not a failure of the test that made them: said, so that a process nothing ends is seen.
            process.stderr.write(`stand-in processes still running after 5 s under ${directory}: ${left.join(', ')}\n`);
            return;
        }
        await new Promise(resolve => setTimeout(resolve, 20));
    }
}

export const identity = (file: string) => {
    const stats = fs.statSync(file, { bigint: true });
    return { dev: stats.dev, ino: stats.ino, changed: 'the name leads to another file' };
};

/**
 * A connection in another process, as another program's is: it runs `sql` on
 * `file` and holds what that leaves it holding until it is let go, when it
 * answers `query`, if given, as JSON before it closes. A connection in this
 * process would lose its lock on POSIX as soon as this process closed any
 * descriptor of the file, which a save does, and a save that takes its lock
 * in another process would then not see it.
 */
export async function connectionElsewhere(
    file: string,
    sql: string,
    options: { readOnly?: boolean; query?: string } = {}
): Promise<{ letGo(): Promise<string> }> {
    const child = childProcess.spawn(process.execPath, ['--no-warnings', '-e', [
        "const { DatabaseSync } = require('node:sqlite');",
        'const [file, sql, readOnly, query] = process.argv.slice(1);',
        "const connection = new DatabaseSync(file, { readOnly: readOnly === 'yes' });",
        'connection.exec(sql);',
        "process.stdout.write('held\\n');",
        "process.stdin.once('data', () => {",
        "    const answer = query ? JSON.stringify(connection.prepare(query).all()) : '';",
        "    if (connection.isTransaction) connection.exec('COMMIT');",
        '    connection.close();',
        '    process.stdout.write(answer, () => process.exit(0));',
        '});'
    ].join('\n'), path.toNamespacedPath(file), sql, options.readOnly ? 'yes' : 'no', options.query ?? ''], { stdio: ['pipe', 'pipe', 'inherit'] });
    let said = '';
    const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
    await new Promise<void>((resolve, reject) => {
        child.stdout!.on('data', (chunk: Buffer) => {
            said += chunk;
            if (said.startsWith('held\n')) resolve();
        });
        void exited.then(() => reject(new Error('the connection ended before it held the file')));
    });
    return { letGo: async () => { child.stdin!.end('go\n'); await exited; return said.slice('held\n'.length); } };
}

/** A reader in another process that holds a read transaction on `file` until it is let go. */
export const readerElsewhere = (file: string) =>
    connectionElsewhere(file, 'BEGIN; SELECT count(*) FROM sqlite_schema;', { readOnly: true });

/** Whether another connection can write \`file\` right now. */
export function writable(file: string): boolean {
    const other = new DatabaseSync(file);
    try {
        other.exec('PRAGMA busy_timeout = 0; BEGIN IMMEDIATE; ROLLBACK');
        return true;
    } catch {
        return false;
    } finally {
        other.close();
    }
}

export const save = (target: string, image: Buffer, logger?: AtomicDatabaseWriteLogger) => writeDatabaseSnapshotAtomically(fs, undefined, target, async (candidate) => {
    await fs.promises.writeFile(candidate, image);
}, undefined, logger);

/** The image of a database with one table, `fresh`. */
export function freshImage(directory: string): Buffer {
    const made = path.join(directory, 'fresh-image.db');
    const db = new DatabaseSync(made);
    db.exec('CREATE TABLE fresh (v); INSERT INTO fresh VALUES (1)');
    db.close();
    const image = fs.readFileSync(made);
    fs.rmSync(made);
    return image;
}

export function tablesOf(file: string): string {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
        return (db.prepare("SELECT group_concat(name) AS names FROM sqlite_schema WHERE type = 'table'").get() as { names: string }).names;
    } finally {
        db.close();
    }
}


/**
 * Windows as a save sees it, where \`target\` keeps an access list of its own
 * (see windows_access_list.test.ts): the save writes into it.
 */
export function keepsOwnList(target: string): AccessListHost {
    let saved = '';
    return {
        platform: 'win32',
        run(_program, args) {
            const list = args[0] === target ? 'D:PAI(A;;FA;;;BA)(A;;FA;;;SY)' : 'D:AI(A;ID;FA;;;BA)(A;ID;0x1200a9;;;BU)';
            saved = `${path.win32.basename(args[0])}\r\n${list}\r\n`;
            return { status: 0 };
        },
        withScratchFile: use => use('scratch-list'),
        readSavedList: () => saved,
        hold: () => () => undefined
    };
}

/** A WebAssembly-style save of \`image\` into the existing file at \`target\`, where it is. */
export const saveInto = (target: string, image: Buffer, files: typeof fs = fs) => writeDatabaseSnapshotAtomically(
    files, undefined, target, async (candidate) => { await fs.promises.writeFile(candidate, image); },
    undefined, undefined, undefined, keepsOwnList(target)
);
