import './vscode_mock_setup';

import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, describe, it, type TestContext } from 'node:test';
import * as vscode from 'vscode';
import { createDatabaseEngine, type WasmDatabaseEngine } from '../../src/core/sqlite-db';
import { createNativeDatabaseConnection } from '../../src/nativeWorker';
import { acquireSqliteWriteLock, assertJournalNameUsable, assertJournalRecoverable, assertSidecarsUsable, lockHere, sidecarOwner } from '../../src/pagedWritableSave';
import { journalHoldsTransaction, takeRecoveredView } from '../../src/recoveredView';
import { journalNameRules, openJournalName } from '../../src/core/journal-name';
import { unfinishedTransactionJournal, writeDatabase } from './helpers/rollback-journal';
import { binary, freshImage, save, withoutRuntime } from './helpers/save-lock';
import { withoutChild } from './helpers/save-child';

/**
 * What this extension's own checks open at the name of a database's rollback
 * journal (`<database>-journal`), on each route that looks there: they open
 * only a regular file there, looked at first, never through a link and never
 * with an open that waits. Another account's journal is modelled through
 * `sidecarOwner`.
 */

const POSIX_ONLY = process.platform === 'win32' ? 'POSIX file kinds' : false;
const NO_NATIVE = binary !== null && fs.existsSync(binary) ? false : 'no bundled native runtime';
const ANOTHER_ACCOUNT = 4242;

let directory = '';
before(() => { directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'journal-name-opens-'))); });
after(() => { fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });

/** What a route ended in, with the database's folder left out. */
const outcomeOf = (database: string, run: () => Promise<string>): Promise<string> => run().then(
    outcome => outcome,
    (error: Error) => `refused: ${String(error?.message ?? error).split(path.dirname(database)).join('<folder>').slice(0, 160)}`
);

/** Each route that looks at the journal's name, run on the database at `database`. */
const routes: Array<{ name: string; skip?: string | false; run(database: string): Promise<string> }> = [
    {
        name: 'a WebAssembly open',
        async run(database) {
            const result = await createDatabaseEngine({ content: null, filePath: database, maxSize: 1 << 20, readOnlyMode: false });
            (result.operations as WasmDatabaseEngine).shutdown();
            return 'opened';
        }
    },
    {
        name: 'a read-only WebAssembly open',
        async run(database) {
            const result = await createDatabaseEngine({ content: null, filePath: database, maxSize: 1 << 20, readOnlyMode: true });
            (result.operations as WasmDatabaseEngine).shutdown();
            return 'opened';
        }
    },
    {
        name: 'a native open',
        skip: NO_NATIVE,
        async run(database) {
            const bundle = await createNativeDatabaseConnection(vscode.Uri.file(process.cwd()));
            try {
                await bundle.establishConnection(vscode.Uri.file(database), 'a.db');
                return 'opened';
            } finally {
                bundle.workerMethods[Symbol.dispose]();
            }
        }
    },
    {
        name: 'the checks before a save',
        async run(database) {
            assertJournalRecoverable(database, true);
            assertJournalNameUsable(database);
            return 'passed';
        }
    },
    {
        name: 'the checks before an open',
        async run(database) {
            assertJournalRecoverable(database);
            return 'passed';
        }
    },
    {
        name: 'the checks of another account\'s journal',
        async run(database) {
            const before = sidecarOwner.of;
            sidecarOwner.of = (stats, name) => (name === `${database}-journal` ? ANOTHER_ACCOUNT : stats.uid);
            try {
                assertSidecarsUsable(database);
                return 'passed';
            } finally {
                sidecarOwner.of = before;
            }
        }
    },
    {
        name: 'the look for a transaction in the journal',
        async run(database) {
            return `holds a transaction: ${journalHoldsTransaction(fs, database)}`;
        }
    },
    {
        name: 'the read-only view of a journal',
        async run(database) {
            const view = await takeRecoveredView(fs, database, assertSidecarsUsable, 0);
            view.remove();
            return `view, rolled back: ${view.rolledBack}`;
        }
    },
    {
        name: 'a save',
        async run(database) {
            await save(database, freshImage(path.dirname(database)));
            return 'saved';
        }
    }
];

/**
 * What each route ends in, the same with or without a look at the name
 * first: for a journal that holds a transaction ('a journal'), and for each
 * kind of thing that is not a regular file. A route or kind not listed is not
 * compared.
 */
const asBefore: Record<string, Record<string, RegExp>> = {
    'a WebAssembly open': {
        'a journal': /may require crash recovery/,
        'a pipe': /it is not a regular file/,
        'a link whose text is /dev/null': /^opened$/,
        'the null device': /^opened$/,
        'another device': /it is not a regular file/
    },
    'a read-only WebAssembly open': {
        'a journal': /may require crash recovery/,
        'a pipe': /^opened$/,
        'a link whose text is /dev/null': /^opened$/,
        'the null device': /^opened$/,
        'another device': /^opened$/
    },
    'a native open': {
        'a journal': /^opened$/,
        'a pipe': /is a pipe, not a regular file/,
        'a link whose text is /dev/null': /^opened$/,
        'the null device': /^opened$/,
        'another device': /is a device, not a regular file/
    },
    'the checks before a save': {
        'a journal': /^passed$/,
        '': /leads to something other than a regular file/
    },
    'the checks before an open': { '': /^passed$/ },
    'the checks of another account\'s journal': {
        'a journal': /belongs to another account/,
        '': /^passed$/
    },
    'the look for a transaction in the journal': {
        'a journal': /holds a transaction: true/,
        '': /holds a transaction: false/
    },
    'the read-only view of a journal': {
        'a journal': /view, rolled back: true/,
        '': /^refused: /
    },
    'a save': { '': /leads to something other than a regular file/ }
};

/** What each route ends in where a link is at the name when it is opened: as for a link found there. */
const asALink: Record<string, RegExp> = {
    'a WebAssembly open': /it is not a regular file/,
    'a read-only WebAssembly open': /^opened$/,
    'a native open': /is a symbolic link, not a regular file/,
    'the checks before a save': /leads to something other than a regular file/,
    'the checks before an open': /^passed$/,
    'the checks of another account\'s journal': /belongs to another account/,
    'the look for a transaction in the journal': /holds a transaction: false/,
    'the read-only view of a journal': /^refused: /,
    'a save': /leads to something other than a regular file/
};

/**
 * What each route ends in where the database itself is at the name under a
 * second name: judged without an open, so that no descriptor of the database
 * this process opens is closed while it may hold the database's lock.
 */
const asSecondName: Record<string, RegExp> = {
    'a WebAssembly open': /it is the database itself under another name/,
    'a read-only WebAssembly open': /^opened$/,
    'a native open': /is the database itself under another name/,
    'the checks before a save': /is the database itself under another name/,
    'the checks before an open': /^passed$/,
    'the checks of another account\'s journal': /belongs to another account/,
    'the look for a transaction in the journal': /holds a transaction: false/,
    'the read-only view of a journal': /^refused: /,
    'a save': /is the database itself under another name/
};

const expected = (route: string, kind: string): RegExp | undefined => kind === 'a second name of the database'
    ? asSecondName[route]
    : asBefore[route]?.[kind] ?? (kind === 'a journal' ? undefined : asBefore[route]?.['']);

/** Every open of `name` through fs.openSync, with its flags, while `run` runs. */
async function opensOf(t: TestContext, name: string, run: () => Promise<string>): Promise<{ outcome: string; opens: Array<number | string> }> {
    const opens: Array<number | string> = [];
    const openSync = fs.openSync;
    const spy = t.mock.method(fs, 'openSync', (...args: Parameters<typeof openSync>) => {
        if (String(args[0]) === name) opens.push(typeof args[1] === 'number' ? args[1] : String(args[1] ?? 'r'));
        return openSync.apply(fs, args);
    });
    try {
        return { outcome: await run(), opens };
    } finally {
        spy.mock.restore();
    }
}

const followsNoLink = (flags: number | string): boolean => typeof flags === 'number' && (flags & fs.constants.O_NOFOLLOW) !== 0 && (flags & fs.constants.O_NONBLOCK) !== 0;

/**
 * A process whose open of the pipe at `pipe` for writing waits until some
 * process opens it for reading, however briefly; `opened()` says whether one did.
 */
async function waitingWriter(pipe: string): Promise<{ opened(): boolean; stop(): void }> {
    const marker = `${pipe}.opened`;
    const child = spawn('/bin/sh', ['-c', 'exec 3>"$1" && : > "$2"', 'sh', pipe, marker], { stdio: 'ignore' });
    await new Promise(resolve => setTimeout(resolve, 150));
    return {
        opened: () => fs.existsSync(marker),
        stop() {
            child.kill('SIGKILL');
            fs.rmSync(marker, { force: true });
        }
    };
}

/** A fresh database, `a.db` in a folder of its own named after `label`, with a journal that holds a transaction. */
function fixture(label: string): string {
    const folder = path.join(directory, label.replace(/[^a-z0-9]+/gi, '-'));
    // A folder only this account can change, whatever the umask: in one other accounts can add names to, a second name
    // is refused for that before any other rule (database_sidecars.test.ts holds that rule).
    fs.mkdirSync(folder, { mode: 0o700 });
    const database = path.join(folder, 'a.db');
    writeDatabase(database);
    fs.writeFileSync(`${database}-journal`, unfinishedTransactionJournal(database));
    return database;
}

describe('the name of a rollback journal', { skip: POSIX_ONLY }, () => {
    for (const route of routes) {
        it(`is opened by ${route.name} only without following a link and without waiting`, { skip: route.skip }, async (t) => {
            const database = fixture(`flags ${route.name}`);
            const { outcome, opens } = await opensOf(t, `${database}-journal`, () => outcomeOf(database, () => route.run(database)));
            t.diagnostic(`outcome: ${outcome}; opens: ${opens.length}`);
            assert.deepEqual(opens.filter(flags => !followsNoLink(flags)), [], 'an open that may follow a link or wait');
            const as = expected(route.name, 'a journal');
            if (as) assert.match(outcome, as);
        });

        it(`does not follow a link to a pipe at it on ${route.name}`, { skip: route.skip }, async (t) => {
            const database = fixture(`linked ${route.name}`);
            const journal = `${database}-journal`;
            const pipe = path.join(path.dirname(database), 'elsewhere');
            execFileSync('mkfifo', [pipe]);
            const writer = await waitingWriter(pipe);
            const lstatSync = fs.lstatSync;
            let swapped = false;
            t.mock.method(fs, 'lstatSync', ((...args: Parameters<typeof lstatSync>) => {
                const stats = lstatSync.apply(fs, args);
                if (!swapped && String(args[0]) === journal && stats?.isFile()) {
                    swapped = true;
                    fs.renameSync(journal, `${journal}.was`);
                    fs.symlinkSync(pipe, journal);
                }
                return stats;
            }) as typeof lstatSync);
            let outcome: string;
            try {
                outcome = await outcomeOf(database, () => route.run(database));
                await new Promise(resolve => setTimeout(resolve, 100));
            } finally {
                t.mock.restoreAll();
            }
            const opened = writer.opened();
            writer.stop();
            t.diagnostic(`outcome: ${outcome}; looked at: ${swapped}`);
            assert.equal(opened, false, 'the pipe the link leads to was opened');
            assert.equal(swapped, true, 'the name was looked at');
            assert.match(outcome, asALink[route.name]);
        });

        it(`opens nothing that is not a regular file at it on ${route.name}`, { skip: route.skip }, async (t) => {
            const kinds: Array<[string, (journal: string) => void]> = [
                ['a pipe', journal => execFileSync('mkfifo', [journal])],
                ['a link whose text is /dev/null', journal => fs.symlinkSync('/dev/null', journal)],
                ['a second name of the database', journal => fs.linkSync(journal.slice(0, -'-journal'.length), journal)],
                ...(process.platform === 'linux' && process.getuid?.() === 0 ? [
                    ['the null device', (journal: string) => execFileSync('mknod', ['-m', '666', journal, 'c', '1', '3'])],
                    ['another device', (journal: string) => execFileSync('mknod', ['-m', '666', journal, 'c', '1', '5'])]
                ] as Array<[string, (journal: string) => void]> : [])
            ];
            const problems: string[] = [];
            for (const [kind, make] of kinds) {
                const database = fixture(`kind ${kind} ${route.name}`);
                const journal = `${database}-journal`;
                fs.rmSync(journal);
                make(journal);
                const writer = kind === 'a pipe' ? await waitingWriter(journal) : undefined;
                const { outcome, opens } = await opensOf(t, journal, () => outcomeOf(database, () => route.run(database)));
                await new Promise(resolve => setTimeout(resolve, writer ? 100 : 0));
                const opened = writer?.opened() ?? false;
                writer?.stop();
                t.diagnostic(`${kind}: outcome: ${outcome}; opens: ${opens.length}`);
                if (opens.length > 0) problems.push(`${kind} was opened`);
                if (opened) problems.push(`${kind} was opened, by this process or another`);
                const as = expected(route.name, kind);
                if (as && !as.test(outcome)) problems.push(`${kind}: ${outcome}`);
            }
            assert.deepEqual(problems, []);
        });
    }
});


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

/**
 * The routes that look at the journal's name and do not read the database
 * file itself, which they could do while a save in this process holds its
 * lock on the file. A route that reads the database (a WebAssembly open, the
 * read-only view) is not among them.
 */
const lockRoutes = routes.filter(route => ['a native open', 'the checks before a save', 'the checks before an open', 'the checks of another account\'s journal', 'the look for a transaction in the journal'].includes(route.name)).concat([{
    name: 'the lock of another save in this process',
    async run(database) {
        const found = fs.statSync(database, { bigint: true });
        // As the extension host takes it where neither the runtime nor a save's child can: on Linux it first asks whether another program holds a lease beside the file.
        const lock = await withoutRuntime(() => withoutChild(async () => await acquireSqliteWriteLock(database, { dev: found.dev, ino: found.ino, changed: 'changed' })));
        await lock.release();
        return 'locked';
    }
}]);

describe('a second name of the database at the name of its journal', { skip: POSIX_ONLY }, () => {
    for (const route of lockRoutes) {
        it(`keeps this process's lock on the database where ${route.name} meets a second name of it`, { skip: route.skip }, async (t) => {
            const arms: Array<[string, (database: string) => void]> = [
                ['nothing at the name', () => {}],
                ['a second name of the database', database => fs.linkSync(database, `${database}-journal`)],
                ['a second name of its log index', database => {
                    fs.writeFileSync(`${database}-shm`, Buffer.alloc(32768));
                    fs.linkSync(`${database}-shm`, `${database}-journal`);
                }],
                // The database itself under that name, by a second name.
                ['a second name of the database once the name was looked at', database => fs.writeFileSync(`${database}-journal`, Buffer.alloc(4096, 1))]
            ];
            const seen: string[] = [];
            for (const [arm, make] of arms) {
                const database = fixture(`second name ${arm} ${route.name}`);
                const journal = `${database}-journal`;
                fs.rmSync(journal);
                // This process's own lock, as a save takes it where neither the runtime nor a save's child can.
                const lock = lockHere(database);
                let swapped = false;
                try {
                    assert.equal(writableElsewhere(database), false, `${arm}: the lock is held to begin with`);
                    make(database);
                    if (arm.endsWith('once the name was looked at')) {
                        const lstatSync = fs.lstatSync;
                        t.mock.method(fs, 'lstatSync', ((...args: Parameters<typeof lstatSync>) => {
                            const stats = lstatSync.apply(fs, args);
                            if (!swapped && String(args[0]) === journal && (args[1] as { bigint?: boolean } | undefined)?.bigint === true && stats?.isFile()) {
                                swapped = true;
                                fs.rmSync(journal);
                                fs.linkSync(database, journal);
                            }
                            return stats;
                        }) as typeof lstatSync);
                    }
                    let outcome: string;
                    try {
                        outcome = await outcomeOf(database, () => route.run(database));
                    } finally {
                        t.mock.restoreAll();
                    }
                    seen.push(`${arm}: ${outcome}; ${swapped ? 'second name at the open; ' : ''}writable elsewhere: ${writableElsewhere(database)}`);
                } finally {
                    lock.release();
                }
            }
            t.diagnostic(seen.join('\n'));
            assert.deepEqual(seen.filter(line => line.endsWith('writable elsewhere: true')), [], 'the lock this process held was let go');
            assert.ok(seen.some(line => line.includes('second name at the open')), 'the name was a second name at the open');
        });
    }
});


describe('the file opened at the name of a journal on Windows, which follows a link there', () => {
    /** The checks as on Windows, on this platform's files: a second file at the name stands for a link Windows would follow. */
    const asOnWindows = <T>(run: () => T): T => {
        const before = journalNameRules.platform;
        journalNameRules.platform = 'win32';
        try {
            return run();
        } finally {
            journalNameRules.platform = before;
        }
    };
    const identityOf = (fd: number): string => { const found = fs.fstatSync(fd, { bigint: true }); return `${found.dev}:${found.ino}`; };
    const lookedAt = (name: string): string => { const found = fs.lstatSync(name, { bigint: true }); return `${found.dev}:${found.ino}`; };
    const open = (name: string) => () => fs.openSync(name, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOFOLLOW ?? 0));

    it('goes on only with the file its last look found', (t) => {
        const folder = fs.mkdtempSync(path.join(directory, 'windows-'));
        const journal = path.join(folder, 'a.db-journal');
        const other = path.join(folder, 'elsewhere');
        const outcomes: string[] = [];
        for (const arm of ['nothing put there', 'a file put there once', 'a file put there after the first look at nothing'] as const) {
            fs.rmSync(journal, { force: true });
            if (arm !== 'a file put there after the first look at nothing') fs.writeFileSync(journal, 'looked at');
            const lstatSync = fs.lstatSync;
            let looks = 0;
            t.mock.method(fs, 'lstatSync', ((...args: Parameters<typeof lstatSync>) => {
                const isLook = String(args[0]) === journal && (args[1] as { bigint?: boolean } | undefined)?.bigint === true;
                let stats: ReturnType<typeof lstatSync> | undefined;
                let failure: unknown;
                try {
                    stats = lstatSync.apply(fs, args);
                } catch (error) {
                    failure = error;
                }
                if (isLook && ++looks === 1 && arm !== 'nothing put there') {
                    fs.writeFileSync(other, 'put there');
                    fs.renameSync(other, journal);
                }
                if (failure !== undefined) throw failure;
                return stats!;
            }) as typeof lstatSync);
            let opened: { fd?: number; kind?: string; error?: unknown };
            try {
                opened = asOnWindows(() => openJournalName(fs, journal, open(journal)));
            } finally {
                t.mock.restoreAll();
            }
            assert.ok(opened.fd !== undefined, `${arm}: ${String(opened.kind ?? opened.error)}`);
            try {
                assert.equal(identityOf(opened.fd!), lookedAt(journal), `${arm}: the file opened is the one at the name now`);
                outcomes.push(`${arm}: ${fs.readFileSync(opened.fd!, 'utf8')} after ${looks} looks`);
            } finally {
                fs.closeSync(opened.fd!);
            }
        }
        assert.deepEqual(outcomes, [
            'nothing put there: looked at after 1 looks',
            'a file put there once: put there after 2 looks',
            'a file put there after the first look at nothing: put there after 2 looks'
        ]);
    });

    it('takes a name whose file differs from the look at every open for a link, after three looks, and keeps none of them open', (t) => {
        const folder = fs.mkdtempSync(path.join(directory, 'windows-'));
        const database = path.join(folder, 'a.db');
        writeDatabase(database);
        const journal = `${database}-journal`;
        fs.writeFileSync(journal, 'looked at');
        const lstatSync = fs.lstatSync;
        let looks = 0;
        t.mock.method(fs, 'lstatSync', ((...args: Parameters<typeof lstatSync>) => {
            const stats = lstatSync.apply(fs, args);
            if (String(args[0]) === journal && (args[1] as { bigint?: boolean } | undefined)?.bigint === true) {
                looks++;
                // Another file under the name each time.
                const other = path.join(folder, `elsewhere-${looks}`);
                fs.writeFileSync(other, `put there ${looks}`);
                fs.renameSync(other, journal);
            }
            return stats;
        }) as typeof lstatSync);
        const closed: number[] = [];
        const closeSync = fs.closeSync;
        t.mock.method(fs, 'closeSync', ((fd: number) => { closed.push(fd); return closeSync.call(fs, fd); }) as typeof closeSync);
        let opened: { fd?: number; kind?: string };
        let closedByTheOpen: number;
        let save: string;
        try {
            opened = asOnWindows(() => openJournalName(fs, journal, open(journal)));
            closedByTheOpen = closed.length;
            save = asOnWindows(() => { try { assertJournalNameUsable(database); return 'passed'; } catch (error) { return String((error as Error).message); } });
        } finally {
            t.mock.restoreAll();
        }
        assert.deepEqual(opened, { kind: 'a symbolic link' });
        assert.equal(looks >= 3, true);
        assert.equal(closedByTheOpen!, 3, 'each file opened was closed');
        assert.match(save, /leads to something other than a regular file/);
    });
});
