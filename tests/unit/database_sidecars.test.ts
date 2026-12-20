import './vscode_mock_setup';

import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import * as vscode from 'vscode';
import { acquireSqliteWriteLock, assertJournalRecoverable, JOURNAL_RECOVERY_REFUSED, lockHere, OWNER_REASON, RENAMERS_REFUSED, SECOND_NAME_REASON, sidecarOwner, thisProcessRules, UNREAD_FOLDER_REASON } from '../../src/pagedWritableSave';
import { createNativeDatabaseConnection, NativeWorkerProcess } from '../../src/nativeWorker';
import { copyHere } from '../../src/atomicDatabaseWrite';
import { accountHasOwnGroup, groupMembership, hasOnlyItsMode, othersCanAddNamesIn, othersMayWrite } from '../../src/folderAccess';
import { accessEntryTools, listNotRead, mayChangeFile, volumeKinds } from '../../src/posixAccessEntries';
import { windowsBesideFileRefusals } from '../../src/windowsFolderAccess';
import { folderContents, unfinishedTransactionJournal, writeDatabase } from './helpers/rollback-journal';
import { binary, connectionElsewhere, freshImage, identity, noRuntime, posixOnly, runtime, save, saveInto, standIn, tablesOf, withoutRuntime, withRuntime, withScratch } from './helpers/save-lock';
import { withoutChild } from './helpers/save-child';

/**
 * SQLite takes the files beside a database (its rollback journal, its
 * write-ahead log and the log's index) as part of it. They are used only where
 * their owner could write the database itself, and not under a name that is
 * also another file's where other accounts can add files to the folder.
 * Another account's ownership is modelled through `sidecarOwner`: a test runs
 * as one account. The runtime library's VFS holds the rule on the files
 * SQLite opens; scripts without their check by name show it.
 */

const ANOTHER_ACCOUNT = 4242;
const refusedAsAnotherAccounts = /SQLite Explorer does not use '.*', which SQLite would take as part of the database: it belongs to another account, which the database's owner and permissions do not let change the database\. Ask the person who uses that account about it, or copy the database file alone/;
const refusedAsAnotherFilesName = /SQLite Explorer does not use '.*', which SQLite would take as part of the database: it is also the name of another file, in a folder where other accounts can add files\. Copy the database together with that file/;
const refusedAsUnchecked = /SQLite Explorer does not use '.*', which SQLite would take as part of the database: SQLite Explorer could not check it\. Try again, or copy the database file alone/;
const refusedAsUnsureFolder = /SQLite Explorer does not use '.*-wal', which SQLite would take as part of the database: it is also the name of another file, in a folder where SQLite Explorer could not make sure that no other account can add files\. Copy the database together with that file and open the copy\.$/;

/** Runs `run` with `folder` given `mode`, and gives it back 0o700. */
async function inFolderOfMode<T>(folder: string, mode: number, run: () => T | Promise<T>): Promise<T> {
    fs.chmodSync(folder, mode);
    try {
        return await run();
    } finally {
        fs.chmodSync(folder, 0o700);
    }
}

/**
 * Whether accounts other than this one can add files to a folder of `mode` this account owns, by the rule's own reading of
 * groups. Where the other side is the runtime library, ask with the bundled runtime set, as the editor sets it: a
 * folder's entries are then read through it where getfacl gives no answer, as the library reads them.
 */
const othersAddFilesAt = (folder: string, mode: number): boolean => (mode & 0o002) !== 0
    || ((mode & 0o020) !== 0 && !(accountHasOwnGroup(fs) && fs.statSync(folder).gid === process.geteuid!() && hasOnlyItsMode(folder)));

/** A copy of the script in natives/ at `at`, whose check by name before an open finds nothing, so that the library's VFS decides. */
function withoutCheckByName(script: string, at: string): string {
    const source = fs.readFileSync(path.join(process.cwd(), 'natives', script), 'utf8');
    const header = script === 'native-worker.js'
        ? 'function sidecarRefusal(sqliteName, shownPath = sqliteName) {'
        : 'async function sidecarRefusal(sqliteName, shownPath = sqliteName, rules) {';
    assert.equal(source.split(header).length, 2, `natives/${script} has its check by name`);
    fs.mkdirSync(path.dirname(at), { recursive: true });
    fs.writeFileSync(at, source.replace(header, `async function sidecarRefusal() { return null; }\n${header.replace('sidecarRefusal', 'checkByName')}`));
    return at;
}

/** Runs `run` with the files named in `owners` read as owned by those accounts. */
async function ownedBy<T>(owners: Record<string, number>, run: () => T | Promise<T>): Promise<T> {
    const before = sidecarOwner.of;
    sidecarOwner.of = (stats, name) => owners[name] ?? stats.uid;
    try {
        return await run();
    } finally {
        sidecarOwner.of = before;
    }
}

/**
 * What the rule for another account's file beside a database asked on the way to its decision: each program it
 * started, with its arguments, folder, exit, error and output, and each answer about an account's groups. A case
 * decided otherwise than expected names them, and which step decided, so that one that does not come back when run
 * again explains itself.
 */
function decisionTrail(t: TestContext): { clear(): void; told(database: string): string } {
    const steps: string[] = [];
    const programs: Array<{ name: string; args: readonly string[]; status: number | null; stdout: string }> = [];
    const original = childProcess.spawnSync;
    t.mock.method(childProcess, 'spawnSync', function (this: unknown, program: string, args: readonly string[], options: { cwd?: string } | undefined) {
        const started = performance.now();
        const result = (original as Function).call(this, program, args, options) as { status: number | null; signal: string | null; stdout: unknown; stderr: unknown; error?: Error };
        const code = (result.error as NodeJS.ErrnoException | undefined)?.code;
        const text = (value: unknown): string => JSON.stringify(String(value ?? '').slice(0, 600));
        programs.push({ name: path.basename(String(program)), args: args ?? [], status: result.status, stdout: String(result.stdout ?? '') });
        steps.push(`program ${program} ${JSON.stringify(args ?? [])} in ${options?.cwd ?? '(this folder)'}: exit ${result.status} signal ${result.signal}${code ? ` error ${code}` : ''} after ${(performance.now() - started).toFixed(1)} ms, out ${text(result.stdout)}, err ${text(result.stderr)}`);
        return result;
    } as typeof childProcess.spawnSync);
    const asked = (kind: 'has' | 'hasNamed'): void => {
        const ask = groupMembership[kind] as (...args: unknown[]) => boolean | undefined;
        t.mock.method(groupMembership, kind, function (this: unknown, ...args: unknown[]) {
            const answer = ask.apply(this, args);
            steps.push(`groupMembership.${kind}(${args.map(each => JSON.stringify(each)).join(', ')}) = ${answer}`);
            return answer;
        });
    };
    asked('has');
    asked('hasNamed');
    return {
        clear() {
            steps.length = 0;
            programs.length = 0;
        },
        told(database) {
            const stats = fs.statSync(database);
            const listings = programs.filter(each => each.name === 'ls');
            const read = listings.filter(each => each.status === 0).at(-1);
            const memberships = steps.filter(step => step.startsWith('groupMembership.'));
            const decided = accessEntryTools.use !== undefined ? `the programs were set by a test (${accessEntryTools.use === null ? 'none' : 'a stand-in'}), so the mode decided`
                : listings.length === 0 ? 'no listing was made: the database\'s real path could not be read, or the file at its path was not the database, so nothing was allowed'
                : read === undefined ? `the listing gave no answer (${listings.length} tries), so nothing was allowed`
                : !/^ \d+: /m.test(read.stdout) ? 'the listing answered with no entries, so the mode decided'
                : memberships.some(step => / = undefined$/.test(step)) ? 'whether the account is in a group an entry names got no answer, so that entry allowed nothing'
                : memberships.some(step => / = false$/.test(step)) ? 'the account was answered as not in a group an entry names, so that entry did not apply'
                : 'the entries were read and placed; none decided, so the mode did';
            return [`database: mode ${(stats.mode & 0o7777).toString(8)}, owner ${stats.uid}, group ${stats.gid}`, `decided: ${decided}`, ...steps].join('\n');
        }
    };
}

/** A write-ahead log with committed frames, made on a copy of `database`, which can be in either journal mode. */
function logWithFrames(database: string): Buffer {
    const copy = `${database}.copy`;
    fs.copyFileSync(database, copy);
    const writer = new DatabaseSync(copy);
    try {
        writer.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; UPDATE t SET v = 'from the log'");
        return fs.readFileSync(`${copy}-wal`);
    } finally {
        writer.close();
        for (const name of [copy, `${copy}-wal`, `${copy}-shm`]) fs.rmSync(name, { force: true });
    }
}

function walDatabase(database: string): void {
    writeDatabase(database);
    const db = new DatabaseSync(database);
    try {
        db.exec('PRAGMA journal_mode = WAL');
    } finally {
        db.close();
    }
}

const values = (database: string): string[] => {
    const db = new DatabaseSync(database, { readOnly: true });
    try {
        return (db.prepare('SELECT v FROM t ORDER BY rowid').all() as Array<{ v: string }>).map(row => row.v);
    } finally {
        db.close();
    }
};

/** Another file, whose first byte is zero, as a journal's is until it is synced. */
const anotherFile = (directory: string): string => {
    const file = path.join(directory, 'notes.bin');
    fs.writeFileSync(file, Buffer.concat([Buffer.alloc(1), Buffer.alloc(9999, 'n')]));
    return file;
};

describe('files beside a database, as the extension host checks them', { skip: posixOnly }, () => {
    it('refuses a rollback journal of an account that cannot write the database, and changes nothing', async () => {
        await withScratch(async (directory) => {
            const database = path.join(directory, 'a.db');
            writeDatabase(database);
            fs.writeFileSync(`${database}-journal`, unfinishedTransactionJournal(database));
            const before = folderContents(directory);
            await ownedBy({ [`${database}-journal`]: ANOTHER_ACCOUNT }, () => {
                for (const beforeSave of [false, true]) {
                    assert.throws(() => assertJournalRecoverable(database, beforeSave), (error: NodeJS.ErrnoException) => {
                        assert.match(error.message, refusedAsAnotherAccounts);
                        assert.equal(error.code, JOURNAL_RECOVERY_REFUSED);
                        return true;
                    });
                }
            });
            assert.deepEqual(folderContents(directory), before);
        });
    });

    it('refuses an empty rollback journal of such an account', async () => {
        await withScratch(async (directory) => {
            const database = path.join(directory, 'a.db');
            writeDatabase(database);
            fs.writeFileSync(`${database}-journal`, '');
            await ownedBy({ [`${database}-journal`]: ANOTHER_ACCOUNT }, () => {
                assert.throws(() => assertJournalRecoverable(database), refusedAsAnotherAccounts);
            });
        });
    });

    for (const mode of ['rollback', 'WAL'] as const) {
        it(`refuses a write-ahead log and a log index of such an account beside a ${mode} database`, async () => {
            await withScratch(async (directory) => {
                const database = path.join(directory, 'a.db');
                (mode === 'WAL' ? walDatabase : writeDatabase)(database);
                fs.writeFileSync(`${database}-wal`, logWithFrames(database));
                await ownedBy({ [`${database}-wal`]: ANOTHER_ACCOUNT }, () => {
                    assert.throws(() => assertJournalRecoverable(database, true), refusedAsAnotherAccounts);
                });
                fs.rmSync(`${database}-wal`);
                fs.writeFileSync(`${database}-shm`, Buffer.alloc(32768));
                await ownedBy({ [`${database}-shm`]: ANOTHER_ACCOUNT }, () => {
                    assert.throws(() => assertJournalRecoverable(database, true), refusedAsAnotherAccounts);
                });
            });
        });
    }

    for (const mode of [0o777, 0o1777, 0o775, 0o755]) {
        it(`refuses a name beside the database that is also another file's only where other accounts can add files to its folder (${mode.toString(8)})`, async () => {
            await withScratch(async (directory) => {
                const database = path.join(directory, 'a.db');
                writeDatabase(database);
                const other = anotherFile(directory);
                const otherBytes = fs.readFileSync(other);
                const refused = othersAddFilesAt(directory, mode);
                await inFolderOfMode(directory, mode, () => {
                    for (const suffix of ['-journal', '-wal', '-shm']) {
                        fs.linkSync(other, database + suffix);
                        if (refused) assert.throws(() => assertJournalRecoverable(database, true), refusedAsAnotherFilesName);
                        else assert.doesNotThrow(() => assertJournalRecoverable(database, true));
                        fs.rmSync(database + suffix);
                    }
                });
                assert.deepEqual(fs.readFileSync(other), otherBytes);
                // A folder of the mode the tests start from lets nobody else in.
                if (mode === 0o755) assert.equal(refused, false);
                if (mode === 0o777 || mode === 0o1777) assert.equal(refused, true);
            });
        });
    }

    it('refuses another account\'s file beside the database as such even where it has a second name', async () => {
        await withScratch(async (directory) => {
            const database = path.join(directory, 'a.db');
            writeDatabase(database);
            fs.linkSync(anotherFile(directory), `${database}-wal`);
            await ownedBy({ [`${database}-wal`]: ANOTHER_ACCOUNT }, async () => {
                for (const mode of [0o700, 0o777]) {
                    await inFolderOfMode(directory, mode, () => assert.throws(() => assertJournalRecoverable(database, true), refusedAsAnotherAccounts));
                }
            });
        });
    });

    it('words a refusal as natives/native-worker.js and natives/write-lock.js do', () => {
        for (const script of ['native-worker.js', 'write-lock.js']) {
            const source = fs.readFileSync(path.join(process.cwd(), 'natives', script), 'utf8');
            const said = (name: string) => Function(`"use strict"; return ${source.match(new RegExp(`^const ${name} = ('.*');$`, 'm'))?.[1]};`)();
            assert.equal(said('OWNER_REASON'), OWNER_REASON, script);
            assert.equal(said('SECOND_NAME_REASON'), SECOND_NAME_REASON, script);
            assert.doesNotMatch(source.match(/^const [A-Z_]+_REASON = .*$/gm)!.join('\n'), /\b[Rr]emove\b/);
        }
        assert.doesNotMatch(`${OWNER_REASON} ${SECOND_NAME_REASON}`, /\b[Rr]emove\b/);
    });

    it('uses another account\'s files beside a database whose list lets that account write it, each right decided by the first entry that names it or a group it is in, and only then (macOS)', { skip: process.platform === 'darwin' ? false : 'macOS lists' }, async (t: TestContext) => {
        const trail = decisionTrail(t);
        await withScratch(async (directory) => {
            const database = path.join(directory, 'a.db');
            writeDatabase(database);
            fs.writeFileSync(`${database}-wal`, '');
            // nobody is in everyone, and not in staff.
            const nobody = Number(childProcess.execFileSync('/usr/bin/id', ['-u', 'nobody'], { encoding: 'utf8' }));
            const me = childProcess.execFileSync('/usr/bin/id', ['-un'], { encoding: 'utf8' }).trim();
            await ownedBy({ [`${database}-wal`]: nobody }, () => {
                for (const [entries, mode, used] of [
                    [['everyone allow write'], 0o644, true], [['everyone allow append'], 0o644, true], [['user:nobody allow write'], 0o644, true],
                    [[`user:${me} allow write`], 0o644, false], [['group:staff allow write'], 0o644, false],
                    [['everyone deny write'], 0o644, false], [['everyone allow read'], 0o644, false],
                    // In the order given: the first entry that names the account and a right decides it.
                    [['user:nobody deny write', 'everyone allow write'], 0o644, false],
                    [['everyone allow write', 'user:nobody deny write'], 0o644, true],
                    [['user:nobody deny write', 'everyone allow append'], 0o644, true],
                    // A right the list refuses is not given by the mode either.
                    [['user:nobody deny write'], 0o666, false], [['user:nobody deny append'], 0o666, false],
                    [['user:nobody deny read'], 0o666, true], [[`user:${me} deny write`], 0o666, true]
                ] as const) {
                    fs.chmodSync(database, mode);
                    entries.forEach((entry, at) => childProcess.execFileSync('/bin/chmod', [`+a#`, String(at), entry, database]));
                    const label = `${entries.join(', ')} (${mode.toString(8)})`;
                    try {
                        trail.clear();
                        let refusal: unknown;
                        try {
                            assertJournalRecoverable(database, true);
                        } catch (error) {
                            refusal = error;
                        }
                        if (used && refusal !== undefined) assert.fail(`${label}: refused: ${(refusal as Error).message}\n${trail.told(database)}`);
                        if (!used) {
                            assert.ok(refusal !== undefined, `${label}: used\n${trail.told(database)}`);
                            assert.match((refusal as Error).message, refusedAsAnotherAccounts, label);
                        }
                    } finally {
                        childProcess.execFileSync('/bin/chmod', ['-N', database]);
                    }
                }
            });
        });
    });

    it('refuses a name that is also another file\'s in a folder an entry of whose list lets others add files (macOS)', { skip: process.platform === 'darwin' ? false : 'macOS lists' }, async () => {
        await withScratch(async (directory) => {
            const database = path.join(directory, 'a.db');
            writeDatabase(database);
            fs.linkSync(anotherFile(directory), `${database}-journal`);
            assert.doesNotThrow(() => assertJournalRecoverable(database, true));
            for (const [entry, refused] of [
                ['everyone allow add_file', true], ['everyone allow delete_child', true], ['everyone deny add_file', false], ['everyone allow read', false],
                ['everyone allow add_file,delete_child,file_inherit,directory_inherit,only_inherit', false]
            ] as const) {
                childProcess.execFileSync('/bin/chmod', ['+a', entry, directory]);
                try {
                    if (refused) assert.throws(() => assertJournalRecoverable(database, true), refusedAsAnotherFilesName, entry);
                    else assert.doesNotThrow(() => assertJournalRecoverable(database, true), entry);
                } finally {
                    childProcess.execFileSync('/bin/chmod', ['-N', directory]);
                }
            }
        });
    });

    it('has the runtime library read an access list as the extension host does (macOS)', { skip: process.platform !== 'darwin' ? 'macOS lists' : noRuntime }, async () => {
        await withScratch(async (directory) => {
            const folder = path.join(directory, 'db');
            fs.mkdirSync(folder, { mode: 0o700 });
            const database = path.join(folder, 'a.db');
            writeDatabase(database);
            const library = path.join(path.dirname(binary!), fs.readdirSync(path.dirname(binary!)).find(name => name.startsWith('query-plan.'))!);
            const script = path.join(directory, 'rules.js');
            fs.writeFileSync(script, [
                "import * as sqlite from 'tjs:sqlite';",
                "const reader = new sqlite.Database(':memory:');",
                `reader.loadExtension(${JSON.stringify(library)}, 'sqlite3_sqliteexplorerfile_init');`,
                `console.log(JSON.stringify(reader.prepare('SELECT sqlite_explorer_beside_rules(?1) AS rules, sqlite_explorer_owner_may(?1, 1) AS may').all(${JSON.stringify(database)})[0]));`
            ].join('\n'));
            const answers = () => JSON.parse(childProcess.execFileSync(binary!, ['run', script], { encoding: 'utf8' }).trim()) as { rules: number; may: number };
            const rules = () => Number(answers().rules);
            assert.equal(rules(), 0);
            // Entries on the folder: whether others can add files to it (1).
            for (const [entry, adds] of [
                ['everyone allow add_file', true], ['everyone allow add_subdirectory', true], ['everyone allow delete_child', true],
                ['everyone allow writesecurity', true], ['everyone deny add_file', false], ['everyone allow read', false], ['everyone allow list', false]
            ] as const) {
                childProcess.execFileSync('/bin/chmod', ['+a', entry, folder]);
                try {
                    assert.equal(rules() & 1, adds ? 1 : 0, entry);
                    assert.equal(othersCanAddNamesIn(fs, folder), adds, entry);
                } finally {
                    childProcess.execFileSync('/bin/chmod', ['-N', folder]);
                }
            }
            // One that only hands itself down does not let anyone add files to the folder itself, for the library and the extension host alike.
            childProcess.execFileSync('/bin/chmod', ['+a', 'everyone allow add_file,file_inherit,directory_inherit,only_inherit', folder]);
            try {
                assert.equal(rules() & 1, 0);
                assert.equal(othersCanAddNamesIn(fs, folder), false);
            } finally {
                childProcess.execFileSync('/bin/chmod', ['-N', folder]);
            }
            // Entries on the database: whether another account (daemon) may change it, as the library answers for the owner of a
            // file beside it (sqlite_explorer_owner_may); the folder's rule never reads the database. Append alone is the host's only.
            for (const [entry, changes, may] of [
                ['everyone allow write', true, 1], ['everyone allow append', true, undefined], ['everyone allow writesecurity', true, 1], ['everyone allow chown', true, 1],
                ['everyone deny write', false, 0], ['everyone allow read', false, 0], ['everyone allow readattr', false, 0]
            ] as const) {
                childProcess.execFileSync('/bin/chmod', ['+a', entry, database]);
                try {
                    const answered = answers();
                    assert.equal(answered.rules & 2, 0, entry);
                    if (may !== undefined) assert.equal(answered.may, may, entry);
                    assert.equal(othersMayWrite(fs.statSync(database).mode, database), changes, entry);
                } finally {
                    childProcess.execFileSync('/bin/chmod', ['-N', database]);
                }
            }
        });
    });

    it('counts an NFSv4 access list that lets another principal change the folder as the runtime reads it, and only such a list (Linux)', async (t) => {
        await withScratch(async (directory) => {
            const folder = path.join(directory, 'db');
            fs.mkdirSync(folder, { mode: 0o755 });
            fs.chmodSync(folder, 0o755);
            const me = BigInt(process.geteuid!());
            // The folder as it is, on a volume of the kind given (NFS: 0x6969, ext4: 0xEF53), its group read as `gid` where given.
            const onVolume = (type: number, gid?: bigint) => ({
                ...fs,
                statfsSync: () => ({ type }),
                statSync: (at: string, options: { bigint: true }) => Object.assign(fs.statSync(at, options), gid === undefined ? {} : { gid })
            }) as unknown as typeof fs;
            const before = volumeKinds.nfs4Changes;
            t.after(() => { volumeKinds.nfs4Changes = before; });
            let answer: ReturnType<typeof volumeKinds.nfs4Changes>;
            let asked = 0;
            volumeKinds.nfs4Changes = (fd) => {
                assert.ok(fd >= 0);
                asked++;
                return answer;
            };
            for (const [given, counted] of [['others', true], ['none', false], [undefined, false]] as const) {
                answer = given;
                assert.strictEqual(othersCanAddNamesIn(onVolume(0x6969), folder, 'linux'), counted, String(given));
            }
            // Its group's entry counts as its group's write does: for a group that is not this account's own.
            answer = 'group';
            assert.strictEqual(othersCanAddNamesIn(onVolume(0x6969, me + 1n), folder, 'linux'), true);
            assert.strictEqual(asked, 4);
            // Not asked on one of the kernel's own local filesystems, nor on macOS.
            answer = 'others';
            assert.strictEqual(othersCanAddNamesIn(onVolume(0xEF53), folder, 'linux'), false);
            if (process.platform === 'darwin') assert.strictEqual(othersCanAddNamesIn(onVolume(0x6969), folder, 'darwin'), false);
            assert.strictEqual(asked, 4);
            // Mode 775 with this account's own private group and nothing past its mode: the group's write does not
            // count, the list is asked, and its group's entry does not count either, another principal's does.
            fs.chmodSync(folder, 0o775);
            const files: Record<string, string> = {
                '/etc/passwd': `me:x:${me}:${me}::/home/me:/bin/sh\n`,
                '/etc/group': `me:x:${me}:\n`,
                '/etc/nsswitch.conf': 'passwd: files\ngroup: files\n'
            };
            const ownGroup = {
                ...onVolume(0x6969, me),
                readFileSync: (file: string, ...rest: unknown[]) => file in files
                    ? files[file]
                    : (fs.readFileSync as (...given: unknown[]) => unknown)(file, ...rest),
                readdirSync: () => { throw Object.assign(new Error('not there'), { code: 'ENOENT' }); }
            } as unknown as typeof fs;
            for (const [given, counted] of [['group', false], ['others', true], ['none', false]] as const) {
                answer = given;
                assert.strictEqual(othersCanAddNamesIn(ownGroup, folder, 'linux', () => true), counted, `own group, ${given}`);
            }
            assert.strictEqual(asked, 7);
            // Control: with entries past its mode the group's write counts, and the list is not asked.
            answer = 'none';
            assert.strictEqual(othersCanAddNamesIn(ownGroup, folder, 'linux', () => false), true);
            assert.strictEqual(asked, 7);
        });
    });

    it('counts a folder whose NFSv4 access list the system does not give, or that cannot be looked at or opened (Linux)', async (t) => {
        await withScratch(async (directory) => {
            const folder = path.join(directory, 'db');
            fs.mkdirSync(folder, { mode: 0o755 });
            fs.chmodSync(folder, 0o755);
            const failing = (code: string) => () => { throw Object.assign(new Error(code), { code }); };
            // The folder as it is, on an NFS volume (0x6969), with the calls given replaced.
            const onNfs = (replaced: Partial<Record<'statfsSync' | 'openSync', () => never>> = {}) =>
                ({ ...fs, statfsSync: () => ({ type: 0x6969 }), ...replaced }) as unknown as typeof fs;
            const before = volumeKinds.nfs4Changes;
            t.after(() => { volumeKinds.nfs4Changes = before; });
            let answer: ReturnType<typeof volumeKinds.nfs4Changes>;
            let asked = 0;
            volumeKinds.nfs4Changes = () => { asked++; return answer; };
            answer = 'unreadable';
            assert.strictEqual(othersCanAddNamesIn(onNfs(), folder, 'linux'), true, 'a list the system did not give');
            assert.strictEqual(asked, 1);
            // Controls.
            for (const given of ['none', undefined] as const) {
                answer = given;
                assert.strictEqual(othersCanAddNamesIn(onNfs(), folder, 'linux'), false, String(given));
            }
            assert.strictEqual(asked, 3);
            answer = 'none';
            assert.strictEqual(othersCanAddNamesIn(onNfs({ statfsSync: failing('EIO') }), folder, 'linux'), true, 'its volume cannot be looked at');
            assert.strictEqual(othersCanAddNamesIn(onNfs({ openSync: failing('EACCES') }), folder, 'linux'), true, 'it cannot be opened');
            assert.strictEqual(asked, 3);
        });
    });

    it('counts a folder whose NFSv4 access list the runtime gave no answer about only where asked to (Linux)', async (t) => {
        await withScratch(async (directory) => {
            const folder = path.join(directory, 'db');
            fs.mkdirSync(folder, { mode: 0o755 });
            fs.chmodSync(folder, 0o755);
            const onVolume = (type: number) => ({ ...fs, statfsSync: () => ({ type }) }) as unknown as typeof fs;
            const before = volumeKinds.nfs4Changes;
            t.after(() => { volumeKinds.nfs4Changes = before; });
            let answer: ReturnType<typeof volumeKinds.nfs4Changes>;
            let asked = 0;
            volumeKinds.nfs4Changes = () => { asked++; return answer; };
            for (const [given, counted] of [[undefined, true], ['none', false], ['others', true]] as const) {
                answer = given;
                assert.strictEqual(othersCanAddNamesIn(onVolume(0x6969), folder, 'linux', hasOnlyItsMode, true), counted, String(given));
            }
            assert.strictEqual(asked, 3);
            // Not asked on one of the kernel's own local filesystems.
            answer = undefined;
            assert.strictEqual(othersCanAddNamesIn(onVolume(0xEF53), folder, 'linux', hasOnlyItsMode, true), false);
            assert.strictEqual(asked, 3);
        });
    });

    it('uses the files of this account, of the database\'s owner and of root as before', async () => {
        await withScratch(async (directory) => {
            const database = path.join(directory, 'a.db');
            writeDatabase(database);
            const journal = unfinishedTransactionJournal(database);
            for (const owners of [{}, { [database]: ANOTHER_ACCOUNT, [`${database}-journal`]: ANOTHER_ACCOUNT }, { [`${database}-journal`]: 0 }]) {
                fs.writeFileSync(`${database}-journal`, journal);
                fs.writeFileSync(`${database}-wal`, '');
                await ownedBy({ ...owners, ...(owners[`${database}-journal`] === undefined ? {} : { [`${database}-wal`]: owners[`${database}-journal`] }) }, () => {
                    assert.doesNotThrow(() => assertJournalRecoverable(database, true));
                });
            }
        });
    });

    for (const mode of [0o666, 0o646]) {
        it(`uses another account's files beside a database whose mode (${mode.toString(8)}) lets every account write it`, async () => {
            await withScratch(async (directory) => {
                const database = path.join(directory, 'a.db');
                writeDatabase(database);
                fs.chmodSync(database, mode);
                fs.writeFileSync(`${database}-journal`, unfinishedTransactionJournal(database));
                fs.writeFileSync(`${database}-wal`, '');
                await ownedBy({ [`${database}-journal`]: ANOTHER_ACCOUNT, [`${database}-wal`]: ANOTHER_ACCOUNT }, () => {
                    assert.doesNotThrow(() => assertJournalRecoverable(database, true));
                });
            });
        });
    }

    it('uses another account\'s files beside a database whose mode (664) lets its group write it only where that account is in the group', async () => {
        await withScratch(async (directory) => {
            const database = path.join(directory, 'a.db');
            writeDatabase(database);
            fs.chmodSync(database, 0o664);
            fs.writeFileSync(`${database}-journal`, unfinishedTransactionJournal(database));
            fs.writeFileSync(`${database}-wal`, '');
            const owners = { [`${database}-journal`]: ANOTHER_ACCOUNT, [`${database}-wal`]: ANOTHER_ACCOUNT };
            // No account the system knows has that id, so it is in no group.
            await ownedBy(owners, () => {
                assert.throws(() => assertJournalRecoverable(database, true), refusedAsAnotherAccounts);
            });
            const asked: Array<[number, number]> = [];
            const has = groupMembership.has;
            groupMembership.has = (uid, gid) => { asked.push([uid, gid]); return true; };
            try {
                await ownedBy(owners, () => {
                    assert.doesNotThrow(() => assertJournalRecoverable(database, true));
                });
            } finally {
                groupMembership.has = has;
            }
            assert.deepEqual(asked, [[ANOTHER_ACCOUNT, fs.statSync(database).gid], [ANOTHER_ACCOUNT, fs.statSync(database).gid]]);
        });
    });

    it('takes the group bits of a database with an access list beyond its mode as its mask, and uses another account\'s file only where an entry for it or a group it is in lets it write (Linux)', { skip: process.platform !== 'linux' ? 'Linux lists' : !fs.existsSync('/usr/bin/setfacl') && !fs.existsSync('/bin/setfacl') ? 'no setfacl' : false }, async () => {
        await withScratch(async (directory) => {
            const database = path.join(directory, 'a.db');
            fs.writeFileSync(`${database}-wal`, '');
            const has = groupMembership.has;
            let inGroups = true;
            groupMembership.has = () => inGroups;
            try {
                await ownedBy({ [`${database}-wal`]: ANOTHER_ACCOUNT }, () => {
                    // The account is in every group, or in none.
                    for (const [entries, used, member = true] of [
                        [[], true],
                        [['g::r--', `u:${ANOTHER_ACCOUNT + 1}:rw-`], false],
                        [['g::r--', `u:${ANOTHER_ACCOUNT}:rw-`], true],
                        [['g::r--', `g:${ANOTHER_ACCOUNT}:rw-`], true],
                        [['g::rw-', `u:${ANOTHER_ACCOUNT + 1}:r--`], true],
                        [['g::rw-', `u:${ANOTHER_ACCOUNT}:rw-`, 'm::r--'], false],
                        // The account's own entry decides alone.
                        [['g::rw-', `u:${ANOTHER_ACCOUNT}:r--`], false],
                        [[`u:${ANOTHER_ACCOUNT}:r--`, 'o::rw-'], false, false],
                        // Then its groups, before everyone.
                        [['g::r--', 'o::rw-'], false],
                        [['g::r--', `g:${ANOTHER_ACCOUNT}:r--`, 'o::rw-'], false],
                        [['o::rw-'], true, false],
                        [['g::rw-', 'o::r--'], false, false]
                    ] as const) {
                        inGroups = member;
                        fs.rmSync(database, { force: true });
                        writeDatabase(database);
                        fs.chmodSync(database, 0o664);
                        if (entries.length > 0) childProcess.execFileSync('setfacl', ['-m', entries.join(','), database]);
                        const label = entries.join(',') || 'no list';
                        if (used) assert.doesNotThrow(() => assertJournalRecoverable(database, true), label);
                        else assert.throws(() => assertJournalRecoverable(database, true), refusedAsAnotherAccounts, label);
                    }
                });
            } finally {
                groupMembership.has = has;
            }
        });
    });

    it('uses another account\'s file beside a database, where whether that account is in a group gets no answer, only where every class it may be in lets it write', { skip: process.platform === 'win32' ? 'POSIX' : false }, async (t: TestContext) => {
        await withScratch(async (directory) => {
            const database = path.join(directory, 'a.db');
            fs.writeFileSync(`${database}-wal`, '');
            const has = groupMembership.has, hasNamed = groupMembership.hasNamed, use = accessEntryTools.use, said = listNotRead.said;
            groupMembership.has = () => undefined;
            groupMembership.hasNamed = () => undefined;
            listNotRead.said = true;
            const lists = process.platform === 'linux' && (fs.existsSync('/usr/bin/setfacl') || fs.existsSync('/bin/setfacl'));
            t.diagnostic(`databases with entries for a group: ${lists ? 'checked' : 'not checked (no setfacl)'}`);
            try {
                for (const [mode, entries, used] of [
                    [0o666, [], true],
                    [0o664, [], false],
                    [0o646, [], false],
                    [0o660, [], false],
                    ...(lists ? [
                        // A group an entry names may be the account's as well.
                        [0o666, [`g:${ANOTHER_ACCOUNT}:rw-`], true],
                        [0o666, [`g:${ANOTHER_ACCOUNT}:r--`], false],
                        // Its write counts within the mask.
                        [0o666, [`g:${ANOTHER_ACCOUNT}:rw-`, 'm::r--'], false]
                    ] as const : [])
                ] as const) {
                    fs.rmSync(database, { force: true });
                    writeDatabase(database);
                    fs.chmodSync(database, mode);
                    if (entries.length > 0) childProcess.execFileSync('setfacl', ['-m', entries.join(','), database]);
                    const label = `${mode.toString(8)} ${entries.join(',') || 'no list'}`;
                    await ownedBy({ [`${database}-wal`]: ANOTHER_ACCOUNT }, () => {
                        if (used) assert.doesNotThrow(() => assertJournalRecoverable(database, true), label);
                        else assert.throws(() => assertJournalRecoverable(database, true), refusedAsAnotherAccounts, label);
                    });
                    if (entries.length > 0) continue;
                    // The same by the mode alone, where nothing reads the list.
                    accessEntryTools.use = null;
                    try {
                        assert.equal(mayChangeFile(database, fs.statSync(database), ANOTHER_ACCOUNT, 'linux'), used, `${label}, mode alone`);
                    } finally {
                        accessEntryTools.use = use;
                    }
                }
            } finally {
                groupMembership.has = has;
                groupMembership.hasNamed = hasNamed;
                listNotRead.said = said;
            }
        });
    });

    it('decides by the mode, its group before everyone, and says so once, where nothing can read whether the database has an access list (Linux)', { skip: process.platform === 'win32' ? 'POSIX' : false }, async (t: TestContext) => {
        await withScratch(async (directory) => {
            const database = path.join(directory, 'a.db');
            writeDatabase(database);
            const warned = t.mock.method(console, 'warn', () => {});
            const has = groupMembership.has, use = accessEntryTools.use, said = listNotRead.said;
            let inGroup = true;
            groupMembership.has = () => inGroup;
            accessEntryTools.use = null;
            listNotRead.said = false;
            try {
                // The mode judged is the database's own: another file's at its path allows nothing.
                const other = path.join(directory, 'other.db');
                writeDatabase(other);
                fs.chmodSync(other, 0o666);
                fs.chmodSync(database, 0o600);
                assert.equal(mayChangeFile(database, fs.statSync(other), ANOTHER_ACCOUNT, 'linux'), false, 'stats of another file');
                for (const [mode, member, may] of [[0o664, true, true], [0o664, false, false], [0o646, true, false], [0o646, false, true], [0o660, true, true]] as const) {
                    fs.chmodSync(database, mode);
                    inGroup = member;
                    assert.equal(mayChangeFile(database, fs.statSync(database), ANOTHER_ACCOUNT, 'linux'), may, `${mode.toString(8)}, ${member ? 'in' : 'not in'} its group`);
                }
            } finally {
                groupMembership.has = has;
                accessEntryTools.use = use;
                listNotRead.said = said;
            }
            assert.deepEqual(warned.mock.calls.map(call => call.arguments[0]), ['[SQLite Explorer] Whether another account may change a database was read from its mode alone: no program here could read its access-control entries.']);
        });
    });

    it('refuses another account\'s journal that is not empty where only the database\'s mode lets that account write it, because nothing read its access list, and uses it where its list was read (Linux)', { skip: process.platform !== 'linux' ? 'Linux' : !fs.existsSync('/usr/bin/getfacl') && !fs.existsSync('/bin/getfacl') ? 'no getfacl' : false }, async (t: TestContext) => {
        await withScratch(async (directory) => {
            const database = path.join(directory, 'a.db');
            writeDatabase(database);
            fs.chmodSync(database, 0o666);
            const journal = `${database}-journal`;
            const log = `${database}-wal`;
            t.mock.method(console, 'warn', () => {});
            const use = accessEntryTools.use, said = listNotRead.said;
            const judged = (programs: boolean): (() => void) => () => {
                accessEntryTools.use = programs ? undefined : null;
                try {
                    assertJournalRecoverable(database, true);
                } finally {
                    accessEntryTools.use = use;
                    listNotRead.said = said;
                }
            };
            await ownedBy({ [journal]: ANOTHER_ACCOUNT, [log]: ANOTHER_ACCOUNT }, () => {
                const before = fs.readFileSync(database);
                fs.writeFileSync(journal, unfinishedTransactionJournal(database));
                assert.throws(judged(false), (error: NodeJS.ErrnoException) => {
                    assert.equal(error.code, JOURNAL_RECOVERY_REFUSED);
                    assert.equal(error.message.split(': ')[0], `SQLite Explorer does not use '${journal}', which SQLite would take as part of the database`);
                    assert.match(error.message, /no program here could read the database's access-control entries/);
                    return true;
                }, 'a journal that holds pages, the list not read');
                assert.deepEqual(fs.readFileSync(database), before, 'the database is as it was');
                assert.ok(fs.existsSync(journal), 'the journal is left where it is');
                // The list read: the mode is all it has, and lets that account write the database.
                assert.doesNotThrow(judged(true), 'the list read');
                // Empty, it holds nothing SQLite would play back.
                fs.writeFileSync(journal, '');
                assert.doesNotThrow(judged(false), 'an empty journal');
                fs.rmSync(journal);
                // A log is judged as before.
                fs.writeFileSync(log, logWithFrames(database));
                assert.doesNotThrow(judged(false), 'a log');
                fs.rmSync(log);
            });
        });
    });

    it('lets the mode\'s class for another account decide alone: its group, where it is in it, before everyone', { skip: process.platform === 'win32' ? 'POSIX' : false }, async () => {
        await withScratch(async (directory) => {
            const database = path.join(directory, 'a.db');
            writeDatabase(database);
            fs.writeFileSync(`${database}-wal`, '');
            const has = groupMembership.has;
            let inGroup = true;
            groupMembership.has = () => inGroup;
            try {
                await ownedBy({ [`${database}-wal`]: ANOTHER_ACCOUNT }, () => {
                    for (const [mode, member, used] of [[0o646, true, false], [0o646, false, true], [0o664, true, true], [0o666, true, true]] as const) {
                        fs.chmodSync(database, mode);
                        inGroup = member;
                        const label = `${mode.toString(8)}, ${member ? 'in' : 'not in'} its group`;
                        if (used) assert.doesNotThrow(() => assertJournalRecoverable(database, true), label);
                        else assert.throws(() => assertJournalRecoverable(database, true), refusedAsAnotherAccounts, label);
                    }
                });
            } finally {
                groupMembership.has = has;
            }
        });
    });

    /**
     * Has the first `times` starts of each program `fail` names answer as `fail` says (no
     * answer, a start the system refused, or a listing whose names were not looked up), and
     * `always` every start whose arguments include its text.
     */
    function withFlakyPrograms(t: TestContext, fail: Record<string, { times: number; as: 'status' | 'EAGAIN' | 'numbers' | 'unread' | 'not a member' }>, always: string[] = []): void {
        const original = childProcess.spawnSync;
        const seen = new Map<string, number>();
        t.mock.method(childProcess, 'spawnSync', function (this: unknown, program: string, args: readonly string[], options: object) {
            const name = path.basename(String(program));
            const count = (seen.get(name) ?? 0) + 1;
            seen.set(name, count);
            const failing = fail[name] && count <= fail[name].times ? fail[name].as : always.some(text => (args ?? []).includes(text)) ? 'status' : undefined;
            if (failing === 'status') return { pid: 0, output: [], stdout: '', stderr: '', status: 7, signal: null };
            if (failing === 'EAGAIN') return { pid: 0, output: [], stdout: '', stderr: '', status: null, signal: null, error: Object.assign(new Error('spawnSync EAGAIN'), { code: 'EAGAIN' }) };
            // Ended well, with words that are no answer to the question.
            if (failing === 'unread') return { pid: 0, output: [], stdout: 'There was an unknown error.\n', stderr: '', status: 0, signal: null };
            // As dsmemberutil answers about an account the directory does not place, for every group.
            if (failing === 'not a member') return { pid: 0, output: [], stdout: 'user is not a member of the group\n', stderr: '', status: 0, signal: null };
            const result = (original as Function).call(this, program, args, options);
            // As `ls` prints a name it could not look up: its number.
            if (failing === 'numbers') return { ...result, stdout: String(result.stdout).replace('group:everyone', 'group:12') };
            return result;
        } as typeof childProcess.spawnSync);
    }

    it('uses another account\'s file beside a database whose list lets it write it, where the program that reads the list or the account\'s groups gives no answer at first (macOS)', { skip: process.platform === 'darwin' ? false : 'macOS lists' }, async (t: TestContext) => {
        await withScratch(async (directory) => {
            const database = path.join(directory, 'a.db');
            writeDatabase(database);
            fs.chmodSync(database, 0o644);
            childProcess.execFileSync('/bin/chmod', ['+a', 'everyone allow write', database]);
            fs.writeFileSync(`${database}-wal`, '');
            const nobody = Number(childProcess.execFileSync('/usr/bin/id', ['-u', 'nobody'], { encoding: 'utf8' }));
            for (const [label, fail] of [
                ['the membership program fails once', { dsmemberutil: { times: 1, as: 'status' } }],
                ['the membership program is not started once', { dsmemberutil: { times: 1, as: 'EAGAIN' } }],
                ['the membership program ends well once with what is no answer', { dsmemberutil: { times: 1, as: 'unread' } }],
                ['the listing fails once', { ls: { times: 1, as: 'status' } }],
                ['the listing is not started once', { ls: { times: 1, as: 'EAGAIN' } }],
                ['the listing gives a group by its number once', { ls: { times: 1, as: 'numbers' } }],
                ['the listing gives a group by its number every time', { ls: { times: 99, as: 'numbers' } }]
            ] as const) {
                await t.test(label, async (st) => {
                    withFlakyPrograms(st, fail);
                    await ownedBy({ [`${database}-wal`]: nobody }, () => {
                        assert.doesNotThrow(() => assertJournalRecoverable(database, true), label);
                    });
                });
            }
        });
    });

    it('counts every account in the group everyone, as the kernel does, whatever the membership program answers about it (macOS)', { skip: process.platform === 'darwin' ? false : 'macOS lists' }, async (t: TestContext) => {
        await withScratch(async (directory) => {
            const database = path.join(directory, 'a.db');
            writeDatabase(database);
            fs.chmodSync(database, 0o644);
            fs.writeFileSync(`${database}-wal`, '');
            const nobody = Number(childProcess.execFileSync('/usr/bin/id', ['-u', 'nobody'], { encoding: 'utf8' }));
            withFlakyPrograms(t, { dsmemberutil: { times: 99, as: 'not a member' } });
            // A group an entry names by its name is still asked about.
            for (const [entry, used] of [['everyone allow write', true], ['group:staff allow write', false]] as const) {
                childProcess.execFileSync('/bin/chmod', ['+a', entry, database]);
                try {
                    await ownedBy({ [`${database}-wal`]: nobody }, () => {
                        if (used) assert.doesNotThrow(() => assertJournalRecoverable(database, true), entry);
                        else assert.throws(() => assertJournalRecoverable(database, true), refusedAsAnotherAccounts, entry);
                    });
                } finally {
                    childProcess.execFileSync('/bin/chmod', ['-N', database]);
                }
            }
        });
    });

    it('refuses another account\'s file beside a database whose list may refuse it, where whether the account is in the group an entry names gets no answer (macOS)', { skip: process.platform === 'darwin' ? false : 'macOS lists' }, async (t: TestContext) => {
        await withScratch(async (directory) => {
            const database = path.join(directory, 'a.db');
            writeDatabase(database);
            fs.chmodSync(database, 0o644);
            childProcess.execFileSync('/bin/chmod', ['+a#', '0', 'group:staff deny write', database]);
            childProcess.execFileSync('/bin/chmod', ['+a#', '1', 'everyone allow write', database]);
            fs.writeFileSync(`${database}-wal`, '');
            const nobody = Number(childProcess.execFileSync('/usr/bin/id', ['-u', 'nobody'], { encoding: 'utf8' }));
            // Control: answered, nobody is not in staff, and everyone may write.
            await ownedBy({ [`${database}-wal`]: nobody }, () => {
                assert.doesNotThrow(() => assertJournalRecoverable(database, true));
            });
            withFlakyPrograms(t, {}, ['staff']);
            await ownedBy({ [`${database}-wal`]: nobody }, () => {
                assert.throws(() => assertJournalRecoverable(database, true), refusedAsAnotherAccounts);
            });
        });
    });

    it('takes an account the system answers it does not know as in no group, and no answer as no answer (Linux rule)', { skip: process.platform === 'win32' ? 'POSIX' : false }, async (t: TestContext) => {
        await withScratch(async (directory) => {
            const database = path.join(directory, 'a.db');
            writeDatabase(database);
            fs.chmodSync(database, 0o646);
            const use = accessEntryTools.use, said = listNotRead.said;
            accessEntryTools.use = null;
            listNotRead.said = true;
            try {
                // No account has that id: it is in no group, so everyone's write lets it in.
                assert.equal(groupMembership.has(ANOTHER_ACCOUNT, fs.statSync(database).gid, 'linux'), false);
                assert.equal(mayChangeFile(database, fs.statSync(database), ANOTHER_ACCOUNT, 'linux'), true);
                // A program that ends well with what is not a list of group numbers gives no answer either.
                withFlakyPrograms(t, { id: { times: 99, as: 'unread' } });
                assert.equal(groupMembership.has(ANOTHER_ACCOUNT, fs.statSync(database).gid, 'linux'), undefined);
                assert.equal(mayChangeFile(database, fs.statSync(database), ANOTHER_ACCOUNT, 'linux'), false);
                // One mock of a method at a time: restoring two puts the first back.
                t.mock.restoreAll();
                // A program the system did not start gives no answer: it may be in the group, which may not write.
                withFlakyPrograms(t, { id: { times: 99, as: 'EAGAIN' } });
                assert.equal(groupMembership.has(ANOTHER_ACCOUNT, fs.statSync(database).gid, 'linux'), undefined);
                assert.equal(mayChangeFile(database, fs.statSync(database), ANOTHER_ACCOUNT, 'linux'), false);
            } finally {
                accessEntryTools.use = use;
                listNotRead.said = said;
            }
        });
    });

    it('reads the access list only of the file whose stats it is given, wherever its path leads', { skip: process.platform === 'darwin' ? false : process.platform !== 'linux' ? 'POSIX lists' : !fs.existsSync('/usr/bin/setfacl') && !fs.existsSync('/bin/setfacl') ? 'no setfacl' : false }, async () => {
        await withScratch(async (directory) => {
            const listed = path.join(directory, 'listed.db'), other = path.join(directory, 'other.db'), link = path.join(directory, 'link.db');
            writeDatabase(listed);
            writeDatabase(other);
            const mac = process.platform === 'darwin';
            const account = mac ? Number(childProcess.execFileSync('/usr/bin/id', ['-u', 'nobody'], { encoding: 'utf8' })) : ANOTHER_ACCOUNT;
            for (const file of [listed, other]) fs.chmodSync(file, mac ? 0o644 : 0o664);
            if (mac) childProcess.execFileSync('/bin/chmod', ['+a', 'user:nobody allow write', listed]);
            else childProcess.execFileSync('setfacl', ['-m', `u:${account}:rw-`, listed]);
            fs.symlinkSync(listed, link);
            const has = groupMembership.has;
            groupMembership.has = () => false;
            try {
                assert.equal(mayChangeFile(listed, fs.statSync(other), account), false);
                assert.equal(mayChangeFile(listed, fs.statSync(listed), account), true);
                assert.equal(mayChangeFile(link, fs.statSync(listed), account), true);
            } finally {
                groupMembership.has = has;
                if (mac) childProcess.execFileSync('/bin/chmod', ['-N', listed]);
            }
        });
    });

    it('reads whether an account is in a group as the system answers it', () => {
        assert.equal(groupMembership.has(process.geteuid!(), process.getegid!()), true);
        assert.equal(groupMembership.has(ANOTHER_ACCOUNT, process.getegid!()), false);
        if (process.platform === 'darwin') {
            assert.equal(groupMembership.hasNamed(process.geteuid!(), 'everyone'), true);
            assert.equal(groupMembership.hasNamed(ANOTHER_ACCOUNT, 'staff'), false);
            // A group the system cannot find, which a list would have named a moment before, gives no answer.
            assert.equal(groupMembership.hasNamed(process.geteuid!(), 'no group of that name'), undefined);
        }
    });

    // Run with SQLITE_EXPLORER_TEST_SUDO_ACCOUNT set to an account this one may
    // run programs as with `sudo -n -u`, which is in this account's primary
    // group and not in another group of this account's (macOS).
    const sudoAccount = process.env.SQLITE_EXPLORER_TEST_SUDO_ACCOUNT;
    it('uses or refuses a journal another account really wrote, by its groups and by the database\'s list (macOS)', { skip: process.platform !== 'darwin' ? 'macOS' : !sudoAccount ? 'set SQLITE_EXPLORER_TEST_SUDO_ACCOUNT' : false }, async () => {
        const groupsOf = (account?: string) => childProcess.execFileSync('/usr/bin/id', ['-G', ...(account ? [account] : [])], { encoding: 'utf8' }).trim().split(/\s+/).map(Number);
        const theirs = groupsOf(sudoAccount), mine = groupsOf();
        const shared = process.getegid!(), notTheirs = mine.find(gid => !theirs.includes(gid));
        assert.ok(theirs.includes(shared) && notTheirs !== undefined, 'an account in this one\'s primary group and not in another of its groups');
        const nameOf = (gid: number) => childProcess.execFileSync('/usr/bin/dscl', ['.', '-search', '/Groups', 'PrimaryGroupID', String(gid)], { encoding: 'utf8' }).split(/\s+/)[0];
        // A folder that account can make files in, outside this account's own.
        const folder = fs.mkdtempSync('/private/tmp/sqlite-explorer-other-account-');
        try {
            fs.chmodSync(folder, 0o1777);
            const arm = (name: string, gid: number, mode: number, entry?: string | string[]) => {
                const database = path.join(folder, name, 'a.db');
                fs.mkdirSync(path.dirname(database), { mode: 0o1777 });
                fs.chmodSync(path.dirname(database), 0o1777);
                writeDatabase(database);
                const journal = unfinishedTransactionJournal(database);
                fs.chownSync(database, process.geteuid!(), gid);
                fs.chmodSync(database, mode);
                [entry ?? []].flat().forEach((each, at) => childProcess.execFileSync('/bin/chmod', ['+a#', String(at), each, database]));
                const source = path.join(folder, `${name}.journal`);
                fs.writeFileSync(source, journal, { mode: 0o644 });
                childProcess.execFileSync('/usr/bin/sudo', ['-n', '-u', sudoAccount!, '/bin/cp', source, `${database}-journal`]);
                assert.notEqual(fs.statSync(`${database}-journal`).uid, process.geteuid!());
                try {
                    assertJournalRecoverable(database, true);
                    return 'used';
                } catch (error) {
                    assert.match((error as Error).message, refusedAsAnotherAccounts);
                    return 'refused';
                }
            };
            assert.deepEqual({
                groupMember: arm('member', shared, 0o664),
                groupNotMember: arm('not-member', notTheirs!, 0o664),
                everyone: arm('everyone', notTheirs!, 0o666),
                noWrite: arm('no-write', notTheirs!, 0o644),
                listNamesIt: arm('list-it', notTheirs!, 0o644, `user:${sudoAccount} allow write`),
                listNamesAnother: arm('list-another', notTheirs!, 0o644, 'user:nobody allow write'),
                listGroupItIsIn: arm('list-group-in', notTheirs!, 0o644, `group:${nameOf(shared)} allow write`),
                listGroupItIsNotIn: arm('list-group-not-in', notTheirs!, 0o644, `group:${nameOf(notTheirs!)} allow write`),
                listRefusesItFirst: arm('list-refuses-first', shared, 0o664, [`user:${sudoAccount} deny write`, `group:${nameOf(shared)} allow write`]),
                groupBeforeEveryone: arm('group-before-everyone', shared, 0o646)
            }, {
                groupMember: 'used', groupNotMember: 'refused', everyone: 'used', noWrite: 'refused',
                listNamesIt: 'used', listNamesAnother: 'refused', listGroupItIsIn: 'used', listGroupItIsNotIn: 'refused',
                listRefusesItFirst: 'refused', groupBeforeEveryone: 'refused'
            });
        } finally {
            fs.rmSync(folder, { recursive: true, force: true });
        }
    });

    it('uses another account\'s journal while its connection is still writing it', async () => {
        await withScratch(async (directory) => {
            const database = path.join(directory, 'a.db');
            writeDatabase(database);
            const writer = await connectionElsewhere(database, "PRAGMA synchronous = OFF; BEGIN; UPDATE t SET v = v || v");
            try {
                assert.notEqual(fs.readFileSync(`${database}-journal`)[0], 0);
                await ownedBy({ [`${database}-journal`]: ANOTHER_ACCOUNT }, () => {
                    assert.doesNotThrow(() => assertJournalRecoverable(database));
                });
            } finally {
                await writer.letGo();
            }
        });
    });
});

/** The refusals' words of a script in natives/, as it defines them. */
function scriptWords(script: string): Record<string, unknown> {
    const source = fs.readFileSync(path.join(process.cwd(), 'natives', script), 'utf8');
    const lines = source.match(/^const (?:[A-Z_]+_REASON|besideMessage) = .*;$/gm) ?? [];
    const names = lines.map(line => line.match(/^const (\w+)/)![1]);
    return Function(`"use strict"; ${lines.join('\n')} return { ${names.join(', ')} };`)();
}

/** A function of a script in natives/, with the names it uses given. */
function nativeScriptFunction(script: string, name: string, uses: Record<string, unknown>): (...args: unknown[]) => Promise<unknown> {
    const source = fs.readFileSync(path.join(process.cwd(), 'natives', script), 'utf8')
        .match(new RegExp(`^(?:async )?function ${name}\\([^)]*\\) \\{[\\s\\S]*?^\\}`, 'm'))?.[0];
    assert.ok(source, `natives/${script} has no function ${name}`);
    return Function(...Object.keys(uses), `"use strict"; return (${source});`)(...Object.values(uses));
}

describe('the kinds of file beside a database natives/native-worker.js leaves to the runtime library\'s VFS', () => {
    it('are the kinds the library names, none without the library, and none on Windows', () => {
        const judged = (judgedBeside: string[], openedFileReader: unknown, unchecked = false) => (suffix: string) =>
            (nativeScriptFunction('native-worker.js', 'besideJudgedByLibrary', { SIDECARS_UNCHECKED: unchecked, openedFileReader, judgedBeside }) as unknown as (suffix: string) => boolean)(suffix);
        const reader = {};
        assert.deepEqual(['-journal', '-wal', '-shm'].map(judged(['-journal', '-wal'], reader)), [true, true, false]);
        assert.deepEqual(['-journal', '-wal', '-shm'].map(judged(['-journal', '-wal', '-shm'], reader)), [true, true, true]);
        assert.deepEqual(['-journal', '-wal', '-shm'].map(judged([], reader)), [false, false, false]);
        assert.deepEqual(['-journal', '-wal', '-shm'].map(judged(['-journal', '-wal', '-shm'], false)), [false, false, false]);
        assert.deepEqual(['-journal', '-wal', '-shm'].map(judged(['-journal', '-wal', '-shm'], reader, true)), [false, false, false]);
    });

    it('are read from the library\'s answer, which names them without their dash', () => {
        const kinds = (answer: () => unknown) => (nativeScriptFunction('native-worker.js', 'judgedKinds', {}) as unknown as (answer: () => unknown) => string[])(answer);
        assert.deepEqual(kinds(() => 'journal,wal'), ['-journal', '-wal']);
        assert.deepEqual(kinds(() => 'journal,wal,shm'), ['-journal', '-wal', '-shm']);
        assert.deepEqual(kinds(() => 'journal,wal,shm,main'), ['-journal', '-wal', '-shm']);
        assert.deepEqual(kinds(() => null), []);
        assert.deepEqual(kinds(() => { throw new Error('no such function: sqlite_explorer_beside_judges'); }), []);
    });
});

for (const script of ['native-worker.js', 'write-lock.js']) {
    describe(`files beside a database, as natives/${script} checks them`, () => {
        const database = '/data/a.db';
        const words = scriptWords(script);
        const refusal = (files: Record<string, { uid: number; nlink?: number; mode?: number }>, options: {
            databaseUid?: number; databaseMode?: number; own?: number | 'unknown'; exePath?: string; beingWritten?: boolean;
            // What sqlite_explorer_beside_rules answers: 1 others can add files to the folder.
            rules?: number;
            // Whether the file's owner may change the database (ownerMayChange); null: no answer.
            ownerMay?: boolean | null;
            // The kinds the runtime library's VFS judges (besideJudgedByLibrary, judgedByLibrary).
            judged?: string[];
        } = {}) => {
            const missing = Object.assign(new Error('no such file'), { code: 'ENOENT' });
            const tjs = {
                exePath: options.exePath ?? '/opt/natives/tjs',
                system: { get userInfo() { if (options.own === 'unknown') throw missing; return { userId: options.own ?? 501 }; } },
                stat: async (name: string) => {
                    assert.equal(name, database);
                    return { uid: options.databaseUid ?? 501, mode: options.databaseMode ?? 0o100644 };
                },
                lstat: async (name: string) => {
                    const file = files[name];
                    if (!file) throw missing;
                    return { uid: file.uid, nlink: file.nlink ?? 1, mode: file.mode ?? 0o100644 };
                }
            };
            const journalBeingWritten = async () => options.beingWritten ?? false;
            const readBesideRules = async () => options.rules ?? 0;
            const ownerMayChange = async () => (options.ownerMay === undefined ? false : options.ownerMay);
            const check = nativeScriptFunction(script, 'sidecarRefusal', script === 'native-worker.js'
                ? { tjs, journalBeingWritten, readBesideRules, ownerMayChange, ...words, SIDECAR_SUFFIXES: ['-journal', '-wal', '-shm'], SIDECARS_UNCHECKED: /\.exe$/i.test(tjs.exePath), ownAccount: undefined, besideJudgedByLibrary: (suffix: string) => (options.judged ?? []).includes(suffix) }
                : { tjs, journalBeingWritten, readBesideRules, ownerMayChange, ...words });
            return (script === 'native-worker.js' ? check(database) : check(database, database, options.judged === undefined ? undefined : { vfsJudges: options.judged })) as Promise<string | null>;
        };

        it('refuses a journal, log or log index of an account that cannot write the database', async () => {
            for (const suffix of ['-journal', '-wal', '-shm']) {
                assert.match(String(await refusal({ [database + suffix]: { uid: ANOTHER_ACCOUNT } })), refusedAsAnotherAccounts);
            }
        });

        it('leaves each kind of file beside a database that the runtime library\'s VFS judges to it, and checks the others', async () => {
            const all = ['-journal', '-wal', '-shm'];
            for (const suffix of all) {
                assert.equal(await refusal({ [database + suffix]: { uid: ANOTHER_ACCOUNT } }, { judged: all }), null);
                assert.equal(await refusal({ [database + suffix]: { uid: 501, nlink: 2 } }, { judged: all, rules: 1 }), null);
                assert.match(String(await refusal({ [database + suffix]: { uid: ANOTHER_ACCOUNT } }, { judged: [] })), refusedAsAnotherAccounts);
            }
            // A VFS that does not judge the log index (its open not given to it): that one is checked here.
            const notIndex = ['-journal', '-wal'];
            assert.equal(await refusal({ [`${database}-journal`]: { uid: ANOTHER_ACCOUNT }, [`${database}-wal`]: { uid: ANOTHER_ACCOUNT } }, { judged: notIndex }), null);
            assert.match(String(await refusal({ [`${database}-shm`]: { uid: ANOTHER_ACCOUNT } }, { judged: notIndex })), refusedAsAnotherAccounts);
            assert.match(String(await refusal({ [`${database}-shm`]: { uid: 501, nlink: 2 } }, { judged: notIndex, rules: 1 })), refusedAsAnotherFilesName);
        });

        it('refuses a name that is also another file\'s only where other accounts can add files to the folder', async () => {
            assert.match(String(await refusal({ [`${database}-wal`]: { uid: 501, nlink: 2 } }, { rules: 1 })), refusedAsAnotherFilesName);
            assert.match(String(await refusal({ [`${database}-wal`]: { uid: 501, nlink: 2 } }, { rules: 3 })), refusedAsAnotherFilesName);
            assert.equal(await refusal({ [`${database}-wal`]: { uid: 501, nlink: 2 } }, { rules: 0 }), null);
            assert.equal(await refusal({ [`${database}-wal`]: { uid: 501, nlink: 2 } }, { rules: 2 }), null);
        });

        it('refuses another account\'s file as such where it also has a second name', async () => {
            assert.match(String(await refusal({ [`${database}-journal`]: { uid: ANOTHER_ACCOUNT, nlink: 2 } }, { rules: 1 })), refusedAsAnotherAccounts);
        });

        it('uses another account\'s file beside a database only where that account may change it, whoever else may', async () => {
            assert.equal(await refusal({ [`${database}-wal`]: { uid: ANOTHER_ACCOUNT } }, { ownerMay: true }), null);
            assert.match(String(await refusal({ [`${database}-wal`]: { uid: ANOTHER_ACCOUNT } }, { rules: 2 })), refusedAsAnotherAccounts);
            // Without the runtime library's answer no other account's file is used, and the refusal says it could not be checked.
            assert.match(String(await refusal({ [`${database}-journal`]: { uid: ANOTHER_ACCOUNT } }, { ownerMay: null, databaseMode: 0o100666 })), refusedAsUnchecked);
            assert.equal(await refusal({ [`${database}-journal`]: { uid: ANOTHER_ACCOUNT } }, { ownerMay: null, beingWritten: true }), null);
            for (const databaseMode of [0o100664, 0o100646, 0o100666]) {
                assert.match(String(await refusal({ [`${database}-wal`]: { uid: ANOTHER_ACCOUNT } }, { databaseMode })), refusedAsAnotherAccounts);
            }
        });

        it('uses the files of this account, of the database\'s owner and of root', async () => {
            assert.equal(await refusal({ [`${database}-journal`]: { uid: 501 }, [`${database}-wal`]: { uid: 0 } }), null);
            assert.equal(await refusal({ [`${database}-shm`]: { uid: 777 } }, { databaseUid: 777 }), null);
            assert.equal(await refusal({}), null);
        });

        it('asks the runtime library whether an account may change the database, and has no answer without it', async () => {
            const asked: unknown[][] = [];
            const may = (answer: unknown, uid = ANOTHER_ACCOUNT) => {
                const library = (name: string, account: number) => {
                    asked.push([name, account]);
                    if (answer instanceof Error) throw answer;
                    return answer;
                };
                const ownerMayChange = script === 'native-worker.js'
                    ? nativeScriptFunction(script, 'ownerMayChange', {
                        openedFileReader: answer === undefined ? false : {},
                        executeQuery: (_reader: unknown, sql: string, params: [string, number]) => {
                            assert.match(sql, /sqlite_explorer_owner_may\(\?, CAST\(\? AS INTEGER\)\)/);
                            return { values: [[library(params[0], params[1])]] };
                        }
                    })
                    : nativeScriptFunction(script, 'ownerMayChange', {});
                return script === 'native-worker.js'
                    ? ownerMayChange(database, uid)
                    : ownerMayChange(database, uid, answer === undefined ? undefined : library);
            };
            assert.equal(await may(1), true);
            assert.equal(await may(0), false);
            assert.deepEqual(asked, [[database, ANOTHER_ACCOUNT], [database, ANOTHER_ACCOUNT]]);
            for (const answer of [undefined, new Error('no answer'), null, 2]) assert.equal(await may(answer), null);
        });

        it('uses another account\'s journal while its connection is still writing it', async () => {
            assert.equal(await refusal({ [`${database}-journal`]: { uid: ANOTHER_ACCOUNT } }, { beingWritten: true }), null);
            assert.match(String(await refusal({ [`${database}-wal`]: { uid: ANOTHER_ACCOUNT } }, { beingWritten: true })), refusedAsAnotherAccounts);
        });

        it('leaves out what it cannot tell: links (SQLite refuses them itself), owners where its own account cannot be read, and Windows', async () => {
            assert.equal(await refusal({ [`${database}-journal`]: { uid: ANOTHER_ACCOUNT, mode: 0o120777 } }), null);
            assert.equal(await refusal({ [`${database}-journal`]: { uid: ANOTHER_ACCOUNT } }, { own: 'unknown' }), null);
            assert.match(String(await refusal({ [`${database}-journal`]: { uid: 501, nlink: 2 } }, { own: 'unknown', rules: 1 })), refusedAsAnotherFilesName);
            assert.equal(await refusal({ [`${database}-wal`]: { uid: ANOTHER_ACCOUNT, nlink: 2 } }, { exePath: 'C:\\natives\\tjs.exe', rules: 1 }), null);
        });

        it('reads a journal as being written only where the runtime library finds the file looked at, starting with its header, and SQLite does not need to recover it', async () => {
            const seen = { dev: 7, ino: 42 };
            const startsAsJournal = nativeScriptFunction(script, 'startsAsJournal', {});
            const beingWritten = (look: unknown, readError?: number) => {
                const Database = function () {
                    return { exec: () => { if (readError !== undefined) throw Object.assign(new Error('refused'), { errno: readError }); }, close: () => {} };
                };
                const lookUp = (name: string) => {
                    assert.equal(name, `${database}-journal`);
                    if (look instanceof Error) throw look;
                    return look;
                };
                return script === 'native-worker.js'
                    ? nativeScriptFunction(script, 'journalBeingWritten', {
                        Database,
                        startsAsJournal,
                        openedFileReader: look === undefined ? false : {},
                        executeQuery: (_reader: unknown, sql: string, params: string[]) => {
                            assert.match(sql, /sqlite_explorer_peek\(\?, 0, 1\)/);
                            return { values: [[lookUp(params[0])]] };
                        }
                    })(database, `${database}-journal`, seen)
                    : nativeScriptFunction(script, 'journalBeingWritten', { Database, startsAsJournal })(
                        database, `${database}-journal`, seen, look === undefined ? undefined : Object.assign(() => undefined, { look: lookUp }));
            };
            assert.equal(await beingWritten('file 7:42 512 d9'), true);
            assert.equal(await beingWritten('file 7:42 512 d9', 5), true);
            assert.equal(await beingWritten('file 7:42 512 d9', 8), false);
            assert.equal(await beingWritten('file 7:42 512 d9', 776), false);
            assert.equal(await beingWritten('file 7:42 512 00'), false);
            assert.equal(await beingWritten('file 7:42 0 '), false);
            // Another file than the one its look by name found, a link, a pipe or a folder there, nothing, or no answer.
            for (const look of ['file 7:43 512 d9', 'file 8:42 512 d9', 'other', 'none', 'unknown', null, new Error('no such function')]) {
                assert.equal(await beingWritten(look), false, String(look));
            }
            // Without the runtime library.
            assert.equal(await beingWritten(undefined), false);
        });
    });
}

/**
 * The scripts' own reading of a journal another connection may be writing,
 * run by the bundled runtime with its library loaded on a connection to no
 * file, in `directory`, then `body`; its JSON line, or why there is none.
 */
function journalLookInRuntime(script: string, directory: string, body: string): { answer?: Record<string, unknown>; failed?: string } {
    const source = fs.readFileSync(path.join(process.cwd(), 'natives', script), 'utf8');
    const named = (name: string) => source.match(new RegExp(`^(?:async )?function ${name}\\([^)]*\\) \\{[\\s\\S]*?^\\}`, 'm'))?.[0] ?? '';
    // A script without the library's answers reads a journal without them.
    const answers = script === 'write-lock.js' ? source.match(/^const besideAnswers = [\s\S]*?;\n(?=\n)/m)?.[0] ?? 'const besideAnswers = () => undefined;' : '';
    // And whether its library is the one judge of the files beside a database, which besideAnswers asks.
    const judged = script === 'write-lock.js' ? named('judgedByLibrary') : named('judgedKinds');
    const library = fs.readdirSync(path.dirname(binary!)).find(name => name.startsWith('query-plan.'));
    assert.ok(library, 'no runtime library is bundled');
    const file = path.join(directory, 'look.js');
    fs.writeFileSync(file, [
        "import { Database } from 'tjs:sqlite';",
        named('journalBeingWritten'),
        named('startsAsJournal'),
        answers,
        judged,
        'const reader = new Database(\':memory:\');',
        `reader.loadExtension(${JSON.stringify(path.join(path.dirname(binary!), library!))}, 'sqlite3_sqliteexplorerfile_init');`,
        'const openedFileReader = reader;',
        'const executeQuery = (db, sql, params) => ({ values: db.prepare(sql).all(...params).map(row => Object.values(row)) });',
        script === 'native-worker.js'
            ? "const check = seen => journalBeingWritten('a.db', 'a.db-journal', seen);"
            : "const check = seen => journalBeingWritten('a.db', 'a.db-journal', seen, besideAnswers(reader));",
        `tjs.chdir(${JSON.stringify(directory)});`,
        body
    ].join('\n'));
    try {
        const out = childProcess.execFileSync(binary!, ['run', file], { encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe'] });
        return { answer: JSON.parse(out.trim().split('\n').pop()!) };
    } catch (error) {
        return { failed: String((error as Error).message).slice(0, 300) };
    }
}

/**
 * The refusal of a file beside the database, as natives/${script} words it, met by a statement on 'a.db' in
 * `directory` that the bundled runtime runs with its library loaded; its JSON line, or why there is none.
 */
function refusalInRuntime(script: string, directory: string, body: string): { answer?: Record<string, unknown>; failed?: string } {
    const source = fs.readFileSync(path.join(process.cwd(), 'natives', script), 'utf8');
    // One line of parameters, which may hold parentheses of their own.
    const named = (name: string) => source.match(new RegExp(`^(?:async )?function ${name}\\(.*\\) \\{$[\\s\\S]*?^\\}`, 'm'))?.[0] ?? '';
    const constants = source.match(/^const (?:[A-Z_]+_REASON|besideMessage) = .*$/gm) ?? [];
    const library = fs.readdirSync(path.dirname(binary!)).find(name => name.startsWith('query-plan.'));
    assert.ok(library, 'no runtime library is bundled');
    const file = path.join(directory, 'refused.js');
    fs.writeFileSync(file, [
        "import { Database } from 'tjs:sqlite';",
        ...constants,
        script === 'write-lock.js' ? named('besideFailure') : [named('forEachWrappedError'), named('refusedBesideMessage')].join('\n'),
        "const reader = new Database(':memory:');",
        `reader.loadExtension(${JSON.stringify(path.join(path.dirname(binary!), library!))}, 'sqlite3_sqliteexplorerfile_init');`,
        'const openedFileReader = reader;',
        "const executeQuery = (db, sql, params) => ({ values: db.prepare(sql).all(...params).map(row => Object.values(row)) });",
        script === 'write-lock.js'
            ? 'const worded = error => besideFailure(error, reader);'
            : 'const worded = error => ({ error: refusedBesideMessage(error) });',
        `tjs.chdir(${JSON.stringify(directory)});`,
        body
    ].join('\n'));
    try {
        const out = childProcess.execFileSync(binary!, ['run', file], { encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe'] });
        return { answer: JSON.parse(out.trim().split('\n').pop()!) };
    } catch (error) {
        return { failed: String((error as Error).message).slice(0, 300) };
    }
}

describe('a file beside the database that the process already has open, as the scripts in natives/ word its refusal in the bundled runtime', { skip: noRuntime || posixOnly }, () => {
    for (const script of ['native-worker.js', 'write-lock.js']) {
        it(`words the refusal of a database at its own journal's name (${script})`, () => {
            const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'held-name-')));
            try {
                const database = path.join(directory, 'a.db');
                writeDatabase(database);
                const run = () => refusalInRuntime(script, directory, [
                    "const db = new Database('a.db');",
                    'let refused = null;',
                    "try { db.exec('UPDATE t SET v = v + 1'); } catch (error) { refused = worded(error) ?? { error: null }; }",
                    'db.close();',
                    'console.log(JSON.stringify({ refused }));'
                ].join('\n'));
                // Without a second name there, the edit is made.
                assert.deepEqual(run(), { answer: { refused: null } });
                fs.linkSync(database, `${database}-journal`);
                const said = run();
                const source = fs.readFileSync(path.join(process.cwd(), 'natives', script), 'utf8');
                const reason = Function(`"use strict"; return ${source.match(/^const HELD_FILE_REASON = ('.*');$/m)?.[1]};`)() as string;
                assert.equal((said.answer?.refused as { error?: string } | undefined)?.error,
                    `SQLite Explorer does not use '${database}-journal', which SQLite would take as part of the database: ${reason}`, JSON.stringify(said));
                if (script === 'write-lock.js') assert.equal((said.answer?.refused as { sidecar?: boolean }).sidecar, true);
            } finally {
                fs.rmSync(directory, { recursive: true, force: true });
            }
        });
    }
});

describe('a journal another connection is writing, as the scripts in natives/ read it in the bundled runtime', { skip: noRuntime || posixOnly }, () => {
    const inFolder = (run: (directory: string, database: string) => void) => {
        const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'journal-look-')));
        try {
            const database = path.join(directory, 'a.db');
            writeDatabase(database);
            run(directory, database);
        } finally {
            fs.rmSync(directory, { recursive: true, force: true });
        }
    };
    for (const script of ['native-worker.js', 'write-lock.js']) {
        it(`leaves to the bundled library's VFS each kind of file beside a database it says it judges, and only those (${script})`, () => {
            inFolder(directory => {
                const kinds = journalLookInRuntime(script, directory, script === 'native-worker.js'
                    ? "console.log(JSON.stringify({ kinds: judgedKinds(() => executeQuery(reader, 'SELECT sqlite_explorer_beside_judges()', []).values[0]?.[0]) }));"
                    : 'console.log(JSON.stringify({ kinds: besideAnswers(reader).vfsJudges }));');
                // The bundled library's VFS gives SQLite the open of a log index too.
                assert.deepEqual(kinds, { answer: { kinds: ['-journal', '-wal', '-shm'] } });
            });
        });

        it(`reads a journal this runtime is writing as one, and not where the look by name saw another file (${script})`, () => {
            inFolder(directory => {
                const written = journalLookInRuntime(script, directory, [
                    "const writer = new Database('a.db');",
                    "writer.exec('PRAGMA synchronous = OFF; BEGIN IMMEDIATE; UPDATE t SET v = v + 1');",
                    "const seen = await tjs.lstat('a.db-journal');",
                    'const written = await check(seen);',
                    'const elsewhere = await check({ dev: seen.dev, ino: seen.ino + 1 });',
                    "writer.exec('ROLLBACK');",
                    'writer.close();',
                    'console.log(JSON.stringify({ written, elsewhere }));'
                ].join('\n'));
                assert.deepEqual(written, { answer: { written: true, elsewhere: false } });
            });
        });

        it(`never waits at a journal's name or follows a link there, and does not read a pipe there as a journal (${script})`, () => {
            inFolder((directory, database) => {
                // A regular file looked at by name, then a pipe there, or a link to one.
                const journal = `${database}-journal`;
                const pipe = path.join(directory, 'pipe');
                childProcess.execFileSync('mkfifo', [pipe]);
                for (const swapped of ['a link to a pipe', 'a pipe']) {
                    fs.writeFileSync(journal, Buffer.from([0xd9, 0xd5, 0x05, 0xf9]));
                    const seen = fs.lstatSync(journal);
                    fs.rmSync(journal);
                    if (swapped === 'a pipe') fs.renameSync(pipe, journal);
                    else fs.symlinkSync(pipe, journal);
                    const looked = journalLookInRuntime(script, directory, [
                        'const started = Date.now();',
                        `const read = await check({ dev: ${seen.dev}, ino: ${seen.ino} });`,
                        'console.log(JSON.stringify({ read, waited: Date.now() - started > 2000 }));'
                    ].join('\n'));
                    assert.deepEqual(looked, { answer: { read: false, waited: false } }, swapped);
                    if (swapped === 'a pipe') fs.renameSync(journal, pipe);
                    else fs.rmSync(journal);
                }
            });
        });
    }
});

async function nativeFixture(t: TestContext) {
    if (noRuntime) {
        t.skip(String(noRuntime));
        return undefined;
    }
    const temporaryRoot = path.join(process.cwd(), '.tmp');
    fs.mkdirSync(temporaryRoot, { recursive: true });
    const directory = fs.realpathSync(fs.mkdtempSync(path.join(temporaryRoot, 'sidecars-')));
    const bundle = await createNativeDatabaseConnection(vscode.Uri.file(process.cwd()));
    t.after(() => {
        bundle.workerMethods[Symbol.dispose]();
        fs.rmSync(directory, { recursive: true, force: true });
    });
    const open = (file: string, readOnly = false) => bundle.establishConnection(vscode.Uri.file(file), path.basename(file), readOnly);
    return { directory, open };
}

describe('files beside a database the native engine opens', { skip: posixOnly }, () => {
    it('leaves the files beside a database to the native worker before an open, read-write or read-only: the worker judges the file at the name', async (t) => {
        const f = await nativeFixture(t);
        if (!f) return;
        const database = path.join(f.directory, 'a.db');
        writeDatabase(database);
        fs.writeFileSync(`${database}-wal`, logWithFrames(database));
        // Another account's as the extension host would read it; this account's as the worker reads it.
        await ownedBy({ [`${database}-wal`]: ANOTHER_ACCOUNT }, async () => {
            for (const readOnly of [false, true]) {
                const { databaseOps } = await f.open(database, readOnly);
                assert.deepEqual((await databaseOps.executeQuery('SELECT DISTINCT v FROM t'))[0].rows, [['from the log']]);
            }
        });
    });

    it('opens a database beside a log of this account and reads it as SQLite does', async (t) => {
        const f = await nativeFixture(t);
        if (!f) return;
        const database = path.join(f.directory, 'a.db');
        writeDatabase(database);
        fs.writeFileSync(`${database}-wal`, logWithFrames(database));
        const { databaseOps } = await f.open(database);
        assert.deepEqual((await databaseOps.executeQuery('SELECT DISTINCT v FROM t'))[0].rows, [['from the log']]);
    });

    it('replaces a name beside the open database that is also another file\'s where other accounts can add files to the folder, and leaves that file as it was', async (t) => {
        const f = await nativeFixture(t);
        if (!f) return;
        const database = path.join(f.directory, 'a.db');
        writeDatabase(database);
        const other = anotherFile(f.directory);
        const otherBytes = fs.readFileSync(other);
        const { databaseOps } = await f.open(database);
        await databaseOps.executeQuery("UPDATE t SET v = 'edited before'");
        fs.linkSync(other, `${database}-journal`);
        await inFolderOfMode(f.directory, 0o777, () => databaseOps.executeQuery("UPDATE t SET v = 'edited after'"));
        assert.deepEqual(values(database), ['edited after', 'edited after', 'edited after']);
        // Only the name was taken: the other file keeps its bytes, under its own name alone.
        assert.deepEqual(fs.readFileSync(other), otherBytes);
        assert.equal(fs.statSync(other).nlink, 1);
        assert.deepEqual(fs.readdirSync(f.directory).filter(name => name.includes('.replaced')), []);
    });

    it('uses a name beside the open database that is also another file\'s in a folder only this account can add files to', async (t) => {
        const f = await nativeFixture(t);
        if (!f) return;
        const database = path.join(f.directory, 'a.db');
        writeDatabase(database);
        const { databaseOps } = await f.open(database);
        fs.linkSync(anotherFile(f.directory), `${database}-journal`);
        await inFolderOfMode(f.directory, 0o700, () => databaseOps.executeQuery("UPDATE t SET v = 'edited'"));
        assert.deepEqual(values(database), ['edited', 'edited', 'edited']);
    });

    it('uses a name beside the open database that is also another file\'s in a folder of mode 775 where its group is this account\'s own, and replaces it otherwise', async (t) => {
        const f = await nativeFixture(t);
        if (!f) return;
        const database = path.join(f.directory, 'a.db');
        writeDatabase(database);
        const { databaseOps } = await f.open(database);
        const other = anotherFile(f.directory);
        const otherBytes = fs.readFileSync(other);
        fs.linkSync(other, `${database}-journal`);
        await inFolderOfMode(f.directory, 0o775, async () => {
            await databaseOps.executeQuery("UPDATE t SET v = 'edited'");
            assert.deepEqual(values(database), ['edited', 'edited', 'edited']);
            // Where others can add files there the name was replaced and the other file kept its bytes;
            // otherwise SQLite wrote its journal into it through that name, as it would.
            assert.equal(fs.readFileSync(other).equals(otherBytes), await withRuntime(async () => othersAddFilesAt(f.directory, 0o775)));
        });
    });

    it('replaces a link at the journal\'s name beside the open database, and leaves where it leads as it was', async (t) => {
        const f = await nativeFixture(t);
        if (!f) return;
        const database = path.join(f.directory, 'a.db');
        writeDatabase(database);
        const other = anotherFile(f.directory);
        const otherBytes = fs.readFileSync(other);
        const nothing = path.join(f.directory, 'nothing-there');
        const { databaseOps } = await f.open(database);
        for (const [at, leadsTo] of [other, nothing].entries()) {
            fs.symlinkSync(leadsTo, `${database}-journal`);
            await databaseOps.executeQuery(`UPDATE t SET v = 'edited ${at}'`);
            assert.deepEqual(values(database), [`edited ${at}`, `edited ${at}`, `edited ${at}`]);
            assert.throws(() => fs.lstatSync(`${database}-journal`), { code: 'ENOENT' });
        }
        assert.deepEqual(fs.readFileSync(other), otherBytes);
        assert.equal(fs.existsSync(nothing), false);
    });
});

/**
 * The worker with its check by name taken out (`withoutCheckByName`), so
 * that the runtime library's VFS alone decides about a file beside the
 * database.
 */
async function workerWithoutCheckByName(t: TestContext) {
    if (noRuntime) {
        t.skip(String(noRuntime));
        return undefined;
    }
    const temporaryRoot = path.join(process.cwd(), '.tmp');
    fs.mkdirSync(temporaryRoot, { recursive: true });
    const scripts = fs.realpathSync(fs.mkdtempSync(path.join(temporaryRoot, 'scripts-')));
    const directory = fs.realpathSync(fs.mkdtempSync(path.join(temporaryRoot, 'sidecars-')));
    const worker = new NativeWorkerProcess(binary!, withoutCheckByName('native-worker.js', path.join(scripts, 'native-worker.js')));
    await worker.start();
    t.after(() => {
        worker.stop();
        fs.rmSync(scripts, { recursive: true, force: true });
        fs.rmSync(directory, { recursive: true, force: true });
    });
    const library = path.join(path.dirname(binary!), fs.readdirSync(path.dirname(binary!)).find(name => name.startsWith('query-plan.'))!);
    const open = async (file: string) => {
        const held = fs.statSync(path.dirname(file));
        await worker.call('open', [file, false, 0, library, `${held.dev}:${held.ino}`]);
    };
    return { worker, directory, open };
}

describe('files beside a database the runtime library\'s VFS opens', { skip: posixOnly }, () => {
    for (const mode of [0o777, 0o700]) {
        it(`${mode === 0o777 ? 'replaces' : 'uses'} a journal under another file's name by the runtime library alone, in a folder of mode ${mode.toString(8)}`, async (t) => {
            const w = await workerWithoutCheckByName(t);
            if (!w) return;
            const said: string[] = [];
            w.worker.onReplaced = message => { said.push(message); };
            const database = path.join(w.directory, 'a.db');
            writeDatabase(database);
            const other = anotherFile(w.directory);
            const otherBytes = fs.readFileSync(other);
            await w.open(database);
            fs.linkSync(other, `${database}-journal`);
            await inFolderOfMode(w.directory, mode, async () => {
                await w.worker.call('query', ["UPDATE t SET v = 'edited'"]);
                assert.deepEqual(values(database), ['edited', 'edited', 'edited']);
                // Replaced, and said, only where other accounts can add files there; used as SQLite would otherwise.
                if (mode === 0o777) assert.deepEqual(fs.readFileSync(other), otherBytes);
                assert.equal(said.filter(message => message.includes('a.db-journal')).length, mode === 0o777 ? 1 : 0, said.join('\n'));
            });
        });

        it(`${mode === 0o777 ? 'replaces' : 'uses'} a log index under another file's name by the runtime library alone, in a folder of mode ${mode.toString(8)}`, async (t) => {
            const w = await workerWithoutCheckByName(t);
            if (!w) return;
            const said: string[] = [];
            w.worker.onReplaced = message => { said.push(message); };
            const database = path.join(w.directory, 'a.db');
            walDatabase(database);
            const other = anotherFile(w.directory);
            const otherBytes = fs.readFileSync(other);
            fs.linkSync(other, `${database}-shm`);
            await inFolderOfMode(w.directory, mode, async () => {
                await w.open(database);
                await w.worker.call('query', ['SELECT count(*) FROM t']);
                if (mode === 0o777) assert.deepEqual(fs.readFileSync(other), otherBytes);
                assert.equal(fs.statSync(other).nlink, mode === 0o777 ? 1 : 2);
                assert.equal(said.filter(message => message.includes('a.db-shm')).length, mode === 0o777 ? 1 : 0, said.join('\n'));
            });
        });
    }
});

describe('a batch of compiled probes beside a file the runtime library\'s VFS refuses', { skip: posixOnly }, () => {
    for (const mode of [0o777, 0o700]) {
        it(`compiles where a journal has another file's name, in a folder of mode ${mode.toString(8)}: a probe opens no journal to write`, async (t) => {
            const w = await workerWithoutCheckByName(t);
            if (!w) return;
            const database = path.join(w.directory, 'a.db');
            writeDatabase(database);
            fs.linkSync(anotherFile(w.directory), `${database}-journal`);
            await inFolderOfMode(w.directory, mode, async () => {
                // The open reads nothing of the file: the probes read its schema first.
                await w.open(database);
                const probes = w.worker.call<{ errors: (string | null)[] }>('compileBatch', [['EXPLAIN SELECT * FROM t', 'EXPLAIN SELECT 1']]);
                assert.deepEqual((await probes).errors, [null, null]);
            });
        });
    }
});

describe('files beside a database a save locks or writes into', { skip: posixOnly }, () => {
    for (const lockedBy of ['the bundled runtime', 'the extension host'] as const) {
        it(`refuses to lock a WAL database beside a log under another file's name, through ${lockedBy}, and changes nothing`, async (t) => {
            if (lockedBy === 'the bundled runtime' && noRuntime) return t.skip(String(noRuntime));
            await withScratch(async (directory) => {
                // The scratch folder as on one of the kernel's own local filesystems (ext4), wherever the temporary folder is.
                const nodeFs = (await import('node:fs')).default;
                const statfs = nodeFs.statfsSync as (...given: unknown[]) => { type: number | bigint };
                t.mock.method(nodeFs, 'statfsSync', (at: string, ...rest: unknown[]) => {
                    const real = statfs(at, ...rest);
                    return String(at).startsWith(directory) ? { ...real, type: typeof real.type === 'bigint' ? 0xEF53n : 0xEF53 } : real;
                });
                const database = path.join(directory, 'a.db');
                walDatabase(database);
                const frames = path.join(directory, 'frames.bin');
                fs.writeFileSync(frames, logWithFrames(database));
                fs.linkSync(frames, `${database}-wal`);
                const before = folderContents(directory);
                // Taken directly, the runtime's own check is the one that refuses.
                const lock = (): Promise<unknown> => lockedBy === 'the bundled runtime'
                    ? withRuntime(() => runtime!.lockThroughRuntime(database, identity(database), 'changed'))
                    : withoutRuntime(async () => acquireSqliteWriteLock(database, identity(database)));
                await inFolderOfMode(directory, 0o777, () => assert.rejects(lock(), (error: Error) => {
                    assert.match(`${error.message} ${(error.cause as Error)?.message}`, refusedAsAnotherFilesName);
                    return true;
                }));
                assert.deepEqual(folderContents(directory), before);
                // Where only this account can add files the log is used, as SQLite would.
                const held = await inFolderOfMode(directory, 0o700, lock);
                await (held as { release?: () => unknown } | undefined)?.release?.();
                assert.ok(held);
            });
        });
    }

    it('locks a WAL database beside a log under another file\'s name in the extension host only where the runtime answered about the folder\'s NFSv4 access list, and through the bundled runtime either way (Linux)', async (t) => {
        await withScratch(async (directory) => {
            // Each case in a folder of its own that only this account can change, on an NFS volume (0x6969), with Linux's rules.
            const nodeFs = (await import('node:fs')).default;
            const statfs = nodeFs.statfsSync;
            t.mock.method(nodeFs, 'statfsSync', (at: string, ...rest: unknown[]) =>
                String(at).startsWith(directory) ? { type: 0x6969 } : (statfs as (...given: unknown[]) => unknown)(at, ...rest));
            const platform = thisProcessRules.platform;
            const nfs4Changes = volumeKinds.nfs4Changes;
            t.after(() => {
                thisProcessRules.platform = platform;
                volumeKinds.nfs4Changes = nfs4Changes;
            });
            thisProcessRules.platform = 'linux';
            let made = 0;
            const beside = () => {
                const folder = path.join(directory, String(made++));
                fs.mkdirSync(folder);
                fs.chmodSync(folder, 0o700);
                const database = path.join(folder, 'a.db');
                walDatabase(database);
                const frames = path.join(folder, 'frames.bin');
                fs.writeFileSync(frames, logWithFrames(database));
                fs.linkSync(frames, `${database}-wal`);
                return { folder, database, frames };
            };
            // This process's own SQLite, under the volume and rules put in place here, which a child of the save's does not see (helpers/save-child).
            const inHost = (database: string) => withoutChild(() => withoutRuntime(async () => acquireSqliteWriteLock(database, identity(database))));
            const held = async (lock: Promise<unknown>) => {
                const taken = await lock;
                await (taken as { release?: () => unknown } | undefined)?.release?.();
                assert.ok(taken);
            };
            // Without the runtime there is no answer.
            const first = beside();
            const unchanged = folderContents(first.folder);
            await assert.rejects(inHost(first.database), (error: Error) => {
                assert.match(error.message, refusedAsUnsureFolder);
                return true;
            });
            assert.deepEqual(folderContents(first.folder), unchanged);
            // Controls: an answer that lets no one else in, and the same log under one name.
            volumeKinds.nfs4Changes = () => 'none';
            await held(inHost(beside().database));
            volumeKinds.nfs4Changes = nfs4Changes;
            const single = beside();
            fs.unlinkSync(single.frames);
            await held(inHost(single.database));
            // Through the bundled runtime, no answer is not counted here: its library reads the list itself.
            if (noRuntime) return t.diagnostic(String(noRuntime));
            volumeKinds.nfs4Changes = () => undefined;
            const throughRuntime = beside();
            await withRuntime(async () => {
                const lock = await acquireSqliteWriteLock(throughRuntime.database, identity(throughRuntime.database));
                try {
                    assert.ok(lock);
                    await lock.confirm?.();
                    // Nor where the save asks again in the step that renames: the runtime's answer stands.
                    assert.doesNotThrow(() => lock.stillHeld?.());
                } finally {
                    await lock.release();
                }
            });
        });
    });

    it('locks a WAL database beside a log under another file\'s name in a folder of mode 775 through the bundled runtime only where its group is this account\'s own', async (t) => {
        if (noRuntime) return t.skip(String(noRuntime));
        await withScratch(async (directory) => {
            const database = path.join(directory, 'a.db');
            walDatabase(database);
            const frames = path.join(directory, 'frames.bin');
            fs.writeFileSync(frames, logWithFrames(database));
            fs.linkSync(frames, `${database}-wal`);
            const lock = () => withRuntime(() => runtime!.lockThroughRuntime(database, identity(database), 'changed'));
            await inFolderOfMode(directory, 0o775, async () => {
                if (await withRuntime(async () => othersAddFilesAt(directory, 0o775))) {
                    await assert.rejects(lock(), (error: Error) => refusedAsAnotherFilesName.test(`${error.message} ${(error.cause as Error)?.message}`));
                } else {
                    const held = await lock();
                    await (held as { release?: () => unknown } | undefined)?.release?.();
                    assert.ok(held);
                }
            });
        });
    });

    it('refuses a save over a database beside another account\'s journal where it takes the lock itself, and changes nothing', async () => {
        await withScratch(async (directory) => {
            const database = path.join(directory, 'a.db');
            writeDatabase(database);
            fs.writeFileSync(`${database}-journal`, '');
            const before = folderContents(directory);
            await ownedBy({ [`${database}-journal`]: ANOTHER_ACCOUNT }, async () => {
                await withoutRuntime(() => assert.rejects(save(database, freshImage(directory)), refusedAsAnotherAccounts));
            });
            assert.deepEqual(folderContents(directory), before);
        });
    });

    it('leaves the files beside a database to the runtime where the runtime takes the lock: it judges the file at the name', async (t) => {
        if (noRuntime) return t.skip(String(noRuntime));
        await withScratch(async (directory) => {
            const database = path.join(directory, 'a.db');
            writeDatabase(database);
            fs.writeFileSync(`${database}-journal`, '');
            // Another account's as the extension host would read it; this account's as the runtime reads it.
            await ownedBy({ [`${database}-journal`]: ANOTHER_ACCOUNT }, async () => {
                await withRuntime(() => save(database, freshImage(directory)));
            });
            assert.equal(tablesOf(database), 'fresh');
        });
    });

    it('has the runtime replace a name that is also another file\'s beside a database it copies into, and leave that file as it was', async (t) => {
        if (noRuntime) return t.skip(String(noRuntime));
        await withScratch(async (directory) => {
            const database = path.join(directory, 'a.db');
            writeDatabase(database);
            const snapshot = path.join(directory, 'snapshot.db');
            fs.writeFileSync(snapshot, freshImage(directory));
            const other = anotherFile(directory);
            const otherBytes = fs.readFileSync(other);
            fs.linkSync(other, `${database}-journal`);
            await inFolderOfMode(directory, 0o777, () => withRuntime(() => runtime!.copyThroughRuntime(database, snapshot, identity(database), 'changed')));
            assert.equal(tablesOf(database), 'fresh');
            assert.deepEqual(fs.readFileSync(other), otherBytes);
            assert.equal(fs.statSync(other).nlink, 1);
        });
    });

    for (const step of ['lock', 'copy'] as const) {
        it(`has the runtime library alone refuse a ${step} beside a log under another file's name where other accounts can add files`, async (t) => {
            if (noRuntime) return t.skip(String(noRuntime));
            await withScratch(async (directory) => {
                const database = path.join(directory, 'db', 'a.db');
                fs.mkdirSync(path.dirname(database));
                walDatabase(database);
                const snapshot = path.join(directory, 'snapshot.db');
                fs.writeFileSync(snapshot, freshImage(directory));
                const frames = path.join(directory, 'frames.bin');
                fs.writeFileSync(frames, logWithFrames(database));
                const framesBytes = fs.readFileSync(frames);
                fs.linkSync(frames, `${database}-wal`);
                const stub = standIn(path.join(directory, 'runtime'), 'exec "$REAL" "$@"');
                const script = path.join(directory, 'runtime', 'natives', 'write-lock.js');
                fs.unlinkSync(script);
                withoutCheckByName('write-lock.js', script);
                const run = () => withRuntime<unknown>(async () => step === 'lock'
                    ? await runtime!.lockThroughRuntime(database, identity(database), 'changed')
                    : await runtime!.copyThroughRuntime(database, snapshot, identity(database), 'changed'), stub);
                // Refused as the extension host's own check refuses: a rejection with its code.
                const refused = await inFolderOfMode(path.dirname(database), 0o777, () => run().then(
                    answer => ({ answer }),
                    (error: NodeJS.ErrnoException) => ({ error })
                ));
                const error = (refused as { error?: NodeJS.ErrnoException }).error;
                assert.equal(error?.code, JOURNAL_RECOVERY_REFUSED, String(error?.stack ?? JSON.stringify(refused)));
                assert.match(error!.message, refusedAsAnotherFilesName);
                assert.deepEqual(fs.readFileSync(frames), framesBytes);
                // The control: where only this account can add files, the runtime goes on.
                const done = await inFolderOfMode(path.dirname(database), 0o700, run);
                if (step === 'lock') await (done as { release?: () => unknown } | undefined)?.release?.();
                else assert.equal(done, null);
            });
        });
    }

    it('says when a file SQLite kept beside the database during a copy into it had its folder\'s permissions, or the database\'s mode without its list', async (t) => {
        if (noRuntime) return t.skip(String(noRuntime));
        await withScratch(async (directory) => {
            const database = path.join(directory, 'a.db');
            writeDatabase(database);
            const stats = fs.statSync(database, { bigint: true });
            const said: string[] = [];
            const before = runtime!.runtimeWriteLock.log;
            runtime!.runtimeWriteLock.log = message => said.push(message);
            try {
                for (const folderList of [false, true]) {
                    const answer = JSON.stringify({ copied: true, ...(folderList ? { folderList } : {}) });
                    const stub = standIn(path.join(directory, String(folderList)), [
                        "printf '%s\\n' '{\"started\":true}'",
                        'read request',
                        `printf '%s\\n' '{"opened":"${BigInt.asUintN(64, stats.dev)}:${stats.ino}"}'`,
                        'read copy',
                        `printf '%s\\n' '${answer}'`
                    ].join('\n'));
                    const copied = await withRuntime(() => runtime!.copyThroughRuntime(database, database, identity(database), 'changed'), stub);
                    assert.equal(copied, null);
                    assert.equal(said.length, folderList ? 1 : 0);
                }
            } finally {
                runtime!.runtimeWriteLock.log = before;
            }
            assert.match(said[0], process.platform === 'win32'
                ? /had its folder's permissions, not the database's/
                : /had the database's mode but not its access list/);
        });
    });
});

/*
 * Windows: neither the extension host nor the scripts read who owns a file,
 * so the runtime library's VFS alone holds the rule (register_beside_vfs in
 * src/runtime/query-plan.c), on the file SQLite opens. Another account is
 * LOCAL SERVICE here: giving a file that owner takes the privilege to restore
 * files, which an elevated account or SYSTEM has; elsewhere these tests skip.
 */
const windowsOnly = process.platform === 'win32' ? false : 'Windows only';
const ANOTHER_ACCOUNTS_SID = '*S-1-5-19';
const USERS_SID = '*S-1-5-32-545';

/** icacls by its path, without a shell: whether it did what it was asked. */
function icacls(...args: string[]): boolean {
    const program = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'icacls.exe');
    return childProcess.spawnSync(program, args, { windowsHide: true }).status === 0;
}

/** This process's account, as icacls takes it. */
function ownSid(): string {
    const answer = childProcess.spawnSync('whoami', ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true }).stdout;
    const sid = /"(S-1-[0-9-]+)"/.exec(answer)?.[1];
    assert.ok(sid, 'whoami gives this account\'s SID');
    return `*${sid}`;
}

/** Only this account, SYSTEM and Administrators may write `database`; with `users`, Users too. */
function databaseList(database: string, users = false): void {
    assert.ok(icacls(database, '/inheritance:r', '/grant:r', `${ownSid()}:F`, '*S-1-5-18:F', '*S-1-5-32-544:F',
        ...(users ? [`${USERS_SID}:M`] : [`${USERS_SID}:RX`])));
}

/** A rollback journal SQLite recovers onto `database`: it holds the pages of a copy whose rows read 'from the journal'. */
function journalWithOtherPages(database: string): Buffer {
    const copy = `${database}.copy`;
    fs.copyFileSync(database, copy);
    const writer = new DatabaseSync(copy);
    try {
        writer.exec("UPDATE t SET v = 'from the journal'");
    } finally {
        writer.close();
    }
    try {
        return unfinishedTransactionJournal(copy);
    } finally {
        for (const name of [copy, `${copy}-journal`]) fs.rmSync(name, { force: true });
    }
}

/** The rows of `database` read from its bytes alone, as SQLite would without the files beside it. */
function rowsInFile(database: string): string[] {
    const copy = path.join(path.dirname(database), `rows-${path.basename(database)}`);
    fs.copyFileSync(database, copy);
    try {
        return values(copy);
    } finally {
        fs.rmSync(copy, { force: true });
    }
}

/** The entries of a file's list as icacls shows them, without its path. */
function entriesOf(file: string): string[] {
    const program = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'icacls.exe');
    const shown = childProcess.spawnSync(program, [file], { encoding: 'utf8', windowsHide: true }).stdout;
    return shown.slice(shown.indexOf(file) + file.length).split(/\r?\n/).map(line => line.trim()).filter(line => /:\(/.test(line)).sort();
}

/** An extension folder whose runtime has its scripts and no library beside it, as where the library could not be loaded. */
function extensionWithoutLibrary(directory: string): { extension: string; tjs: string } {
    const natives = path.join(directory, 'extension', 'natives');
    const tjs = path.join(natives, path.basename(path.dirname(binary!)), path.basename(binary!));
    fs.mkdirSync(path.dirname(tjs), { recursive: true });
    for (const script of ['native-worker.js', 'write-lock.js']) fs.copyFileSync(path.join(path.dirname(path.dirname(binary!)), script), path.join(natives, script));
    fs.copyFileSync(binary!, tjs);
    return { extension: path.dirname(natives), tjs };
}

describe('files beside a database on Windows, as the runtime library checks them', { skip: windowsOnly }, () => {
    for (const [suffix, made, recovered] of [
        ['-wal', logWithFrames, 'from the log'],
        ['-journal', journalWithOtherPages, 'from the journal']
    ] as const) {
        it(`uses a ${suffix} of this account, refuses one of an account the database's list does not let write it, and uses it where the list lets Users write`, async (t) => {
            const f = await nativeFixture(t);
            if (!f) return;
            for (const arm of ['own', 'another', 'listed'] as const) {
                const database = path.join(f.directory, `${arm}${suffix}.db`);
                if (suffix === '-wal') walDatabase(database);
                else writeDatabase(database);
                fs.writeFileSync(`${database}${suffix}`, made(database));
                databaseList(database, arm === 'listed');
                // The file beside it gets the database's list, as the engine makes it, not what the folder hands down.
                databaseList(`${database}${suffix}`, arm === 'listed');
                if (arm !== 'own' && !icacls(`${database}${suffix}`, '/setowner', ANOTHER_ACCOUNTS_SID)) {
                    return t.skip('icacls could not give a file another owner: that takes the privilege to restore files');
                }
                // The extension host's own lock and copy judge it by what a session of LOCAL SERVICE carries alone, without
                // Authz: they refuse it beside a database whose list lets it in only through Users, which the runtime library uses.
                assert.deepEqual(windowsBesideFileRefusals(database, [{ path: `${database}${suffix}`, secondName: false }]),
                    arm === 'own' ? [] : [{ path: `${database}${suffix}`, reason: 'owner' }], `${arm}: as the extension host judges it`);
                if (arm === 'another') {
                    // This arm's files only: opening it closes the database the arm before opened.
                    const ownFiles = (): Record<string, Buffer> => Object.fromEntries(Object.entries(folderContents(f.directory))
                        .filter(([name]) => name.startsWith(path.basename(database))));
                    const before = ownFiles();
                    // Read-only, a journal that needs recovering fails each read as SQLite fails it; a log is refused.
                    for (const readOnly of suffix === '-wal' ? [false, true] : [false]) {
                        await assert.rejects(async () => f.open(database, readOnly), (error: Error) => {
                            assert.match(error.message, refusedAsAnotherAccounts);
                            assert.equal((error.cause as NodeJS.ErrnoException)?.code, JOURNAL_RECOVERY_REFUSED);
                            return true;
                        });
                    }
                    assert.deepEqual(ownFiles(), before);
                    assert.deepEqual(rowsInFile(database), ['one', 'two', 'three']);
                } else {
                    const { databaseOps } = await f.open(database);
                    assert.deepEqual((await databaseOps.executeQuery('SELECT DISTINCT v FROM t'))[0].rows, [[recovered]]);
                }
            }
        });
    }

    it('replaces a log index of an account the database\'s list does not let write it, beside a log of this account, and reads the log', async (t) => {
        const f = await nativeFixture(t);
        if (!f) return;
        for (const arm of ['own', 'another'] as const) {
            const database = path.join(f.directory, `${arm}-shm.db`);
            walDatabase(database);
            fs.writeFileSync(`${database}-wal`, logWithFrames(database));
            fs.writeFileSync(`${database}-shm`, Buffer.alloc(32768));
            databaseList(database);
            // The files beside it get the database's list, as the engine makes them, not what the folder hands down.
            for (const suffix of ['-wal', '-shm']) databaseList(`${database}${suffix}`);
            if (arm === 'another' && !icacls(`${database}-shm`, '/setowner', ANOTHER_ACCOUNTS_SID)) {
                return t.skip('icacls could not give a file another owner: that takes the privilege to restore files');
            }
            const placed = fs.statSync(`${database}-shm`, { bigint: true }).ino;
            const { databaseOps } = await f.open(database);
            assert.deepEqual((await databaseOps.executeQuery('SELECT DISTINCT v FROM t'))[0].rows, [['from the log']], arm);
            // A log index holds nothing to recover: another account's is replaced by a file of this account's, this account's own is used.
            assert.equal(fs.statSync(`${database}-shm`, { bigint: true }).ino === placed, arm === 'own', arm);
        }
    });

    it('replaces a link at a name beside the database that holds nothing to recover, and leaves the file it leads to as it was', async (t) => {
        const f = await nativeFixture(t);
        if (!f) return;
        const database = path.join(f.directory, 'a.db');
        writeDatabase(database);
        const { databaseOps } = await f.open(database);
        const other = anotherFile(f.directory);
        const before = fs.readFileSync(other);
        try {
            fs.symlinkSync(other, `${database}-journal`, 'file');
        } catch (error) {
            return t.skip(`no symbolic link could be made: ${(error as Error).message}`);
        }
        // The link is opened as itself, never followed: it holds nothing, so it is replaced and the edit goes on.
        await databaseOps.executeQuery("UPDATE t SET v = 'edited'");
        assert.deepEqual(values(database), ['edited', 'edited', 'edited']);
        assert.throws(() => fs.lstatSync(`${database}-journal`), { code: 'ENOENT' });
        assert.deepEqual(fs.readFileSync(other), before);
        assert.deepEqual(fs.readdirSync(f.directory).sort(), ['a.db', 'notes.bin']);
    });

    it('opens no database natively without the runtime library, and leaves another account\'s journal beside it as it was', async (t) => {
        if (noRuntime) return t.skip(String(noRuntime));
        await withScratch(async (directory) => {
            const { extension } = extensionWithoutLibrary(directory);
            const database = path.join(directory, 'a.db');
            writeDatabase(database);
            fs.writeFileSync(`${database}-journal`, journalWithOtherPages(database));
            databaseList(database);
            if (!icacls(`${database}-journal`, '/setowner', ANOTHER_ACCOUNTS_SID)) {
                return t.skip('icacls could not give a file another owner: that takes the privilege to restore files');
            }
            const journal = fs.readFileSync(`${database}-journal`);
            const bundle = await createNativeDatabaseConnection(vscode.Uri.file(extension));
            try {
                await assert.rejects(async () => bundle.establishConnection(vscode.Uri.file(database), 'a.db', false), (error: Error) =>
                    /opens no database on Windows without its runtime library/.test(`${error.message} ${(error.cause as Error | undefined)?.message}`));
            } finally {
                bundle.workerMethods[Symbol.dispose]();
            }
            assert.deepEqual(rowsInFile(database), ['one', 'two', 'three']);
            assert.deepEqual(fs.readFileSync(`${database}-journal`), journal);
        });
    });

    it('gives the log and log index of a WAL database the native engine edits the database\'s own list, not its folder\'s', async (t) => {
        const f = await nativeFixture(t);
        if (!f) return;
        const folder = path.join(f.directory, 'handing-down');
        fs.mkdirSync(folder);
        // The folder hands Users read; the database's own list lets only this account, SYSTEM and Administrators in.
        assert.ok(icacls(folder, '/grant', `${USERS_SID}:(OI)(CI)R`));
        const database = path.join(folder, 'a.db');
        walDatabase(database);
        assert.ok(icacls(database, '/inheritance:r', '/grant:r', `${ownSid()}:F`, '*S-1-5-18:F', '*S-1-5-32-544:F'));
        const { databaseOps } = await f.open(database);
        await databaseOps.executeQuery("UPDATE t SET v = 'edited'");
        for (const suffix of ['-wal', '-shm']) {
            assert.deepEqual(entriesOf(`${database}${suffix}`), entriesOf(database), suffix);
        }
    });

    for (const step of ['lock', 'copy'] as const) {
        it(`leaves a ${step} to the extension host where the runtime library could not be loaded, and changes nothing`, async (t) => {
            if (noRuntime) return t.skip(String(noRuntime));
            await withScratch(async (directory) => {
                const { tjs } = extensionWithoutLibrary(directory);
                const database = path.join(directory, 'a.db');
                writeDatabase(database);
                const snapshot = path.join(directory, 'snapshot.db');
                fs.writeFileSync(snapshot, freshImage(directory));
                fs.writeFileSync(`${database}-journal`, journalWithOtherPages(database));
                databaseList(database);
                if (!icacls(`${database}-journal`, '/setowner', ANOTHER_ACCOUNTS_SID)) {
                    return t.skip('icacls could not give a file another owner: that takes the privilege to restore files');
                }
                const journal = fs.readFileSync(`${database}-journal`);
                const answer = await withRuntime(async () => {
                    if (step === 'copy') return runtime!.copyThroughRuntime(database, snapshot, identity(database), 'changed');
                    const held = await runtime!.lockThroughRuntime(database, identity(database), 'changed');
                    await (held as { release?: () => unknown } | undefined)?.release?.();
                    return held;
                }, tjs);
                assert.equal(answer, undefined);
                assert.deepEqual(rowsInFile(database), ['one', 'two', 'three']);
                assert.deepEqual(fs.readFileSync(`${database}-journal`), journal);
            });
        });
    }

    for (const step of ['lock', 'copy'] as const) {
        it(`has the runtime refuse a ${step} beside a journal of an account the database's list does not let write it, and change nothing`, async (t) => {
            if (noRuntime) return t.skip(String(noRuntime));
            await withScratch(async (directory) => {
                const database = path.join(directory, 'a.db');
                writeDatabase(database);
                const snapshot = path.join(directory, 'snapshot.db');
                fs.writeFileSync(snapshot, freshImage(directory));
                fs.writeFileSync(`${database}-journal`, journalWithOtherPages(database));
                databaseList(database);
                if (!icacls(`${database}-journal`, '/setowner', ANOTHER_ACCOUNTS_SID)) {
                    return t.skip('icacls could not give a file another owner: that takes the privilege to restore files');
                }
                const before = folderContents(directory);
                const run = () => withRuntime(async () => {
                    if (step === 'copy') return runtime!.copyThroughRuntime(database, snapshot, identity(database), 'changed');
                    const held = await runtime!.lockThroughRuntime(database, identity(database), 'changed');
                    await (held as { release?: () => unknown } | undefined)?.release?.();
                    return held;
                });
                await assert.rejects(run(), (error: NodeJS.ErrnoException) =>
                    refusedAsAnotherAccounts.test(`${error.message} ${(error.cause as Error)?.message}`) && error.code === JOURNAL_RECOVERY_REFUSED);
                assert.deepEqual(folderContents(directory), before);
                assert.deepEqual(rowsInFile(database), ['one', 'two', 'three']);
            });
        });
    }
    for (const mode of ['rollback', 'wal'] as const) {
        it(`has the runtime copy into a ${mode} database whose own list does not let this account remove a file, in a folder that does not either, with that list on the files beside it`, async (t) => {
            if (noRuntime) return t.skip(String(noRuntime));
            await withScratch(async (directory) => {
                const folder = path.join(directory, 'kept');
                fs.mkdirSync(folder);
                const database = path.join(folder, 'a.db');
                if (mode === 'wal') walDatabase(database);
                else writeDatabase(database);
                const snapshot = path.join(directory, 'snapshot.db');
                fs.writeFileSync(snapshot, freshImage(directory));
                const own = ownSid();
                // The file lets this account read and write it, the folder lets it add files: neither lets it remove one.
                assert.ok(icacls(database, '/inheritance:r', '/grant:r', `${own}:(R,W)`));
                assert.ok(icacls(folder, '/inheritance:r', '/grant:r', `${own}:(RX,WD,AD,WEA,WA)`));
                const said: string[] = [];
                const before = runtime!.runtimeWriteLock.log;
                runtime!.runtimeWriteLock.log = message => said.push(message);
                try {
                    const copied = await withRuntime(() => runtime!.copyThroughRuntime(database, snapshot, identity(database), 'changed'));
                    assert.equal(copied, null);
                    assert.deepEqual(said, []);
                    assert.deepEqual(fs.readdirSync(folder), ['a.db']);
                    assert.equal(tablesOf(database), 'fresh');
                } finally {
                    runtime!.runtimeWriteLock.log = before;
                    icacls(folder, '/grant', `${own}:(OI)(CI)F`);
                    icacls(database, '/grant', `${own}:F`);
                }
            });
        });
    }
});

describe('the folders on the way to a database whose lock the extension host takes', { skip: posixOnly }, () => {
    const refusal = (folder: string): string => `Accounts that can rename files in ${folder} cannot write this database. Give them write access to the database, or use Save As to a folder only you can change.`;
    // A group this account is in that is not its own alone, as a team folder's.
    const teamGroup = process.platform === 'darwin' ? process.getegid?.() : process.getgroups?.().find(gid => gid !== process.getegid?.() && gid !== 0);
    /** The extension host's lock, let go at once; with `programs` false nothing reads access entries, as where no program answers. */
    const locked = async (database: string, programs = false): Promise<void> => {
        const use = accessEntryTools.use, said = listNotRead.said;
        if (!programs) accessEntryTools.use = null;
        try {
            await lockHere(database).release();
        } finally {
            accessEntryTools.use = use;
            listNotRead.said = said;
        }
    };
    const folderOf = (directory: string, name: string, mode: number, gid?: number): string => {
        const folder = path.join(directory, name);
        fs.mkdirSync(folder);
        if (gid !== undefined) fs.chownSync(folder, -1, gid);
        fs.chmodSync(folder, mode);
        return folder;
    };
    const databaseIn = (folder: string, mode: number, gid?: number): string => {
        const database = path.join(folder, 'a.db');
        writeDatabase(database);
        if (gid !== undefined) fs.chownSync(database, -1, gid);
        fs.chmodSync(database, mode);
        return database;
    };

    it('refuses the lock where an account that can rename files in the database\'s folder may not write the database, and changes nothing', async (t) => {
        await withScratch(async (directory) => {
            t.mock.method(console, 'warn', () => {});
            const folder = folderOf(directory, 'open', 0o777);
            const database = databaseIn(folder, 0o644);
            const before = fs.readFileSync(database);
            await assert.rejects(locked(database), (error: Error) => {
                assert.equal(error.message, refusal(folder));
                return true;
            });
            assert.deepEqual(fs.readFileSync(database), before, 'the database is as it was');
            assert.deepEqual(fs.readdirSync(folder), ['a.db'], 'nothing is left beside it');
            // Every account may write the database.
            fs.chmodSync(database, 0o666);
            await locked(database);
        });
    });

    it('refuses it where such an account can rename a folder above the database\'s', async (t) => {
        await withScratch(async (directory) => {
            t.mock.method(console, 'warn', () => {});
            const open = folderOf(directory, 'open', 0o777);
            const database = databaseIn(folderOf(open, 'mine', 0o755), 0o644);
            await assert.rejects(locked(database), (error: Error) => {
                assert.equal(error.message, refusal(open));
                return true;
            });
        });
    });

    it('takes the lock in a team folder whose database its group may write, with nothing reading access entries, and refuses it where only the database\'s owner may write it', { skip: teamGroup === undefined ? 'no group of others this account is in' : false }, async (t) => {
        await withScratch(async (directory) => {
            t.mock.method(console, 'warn', () => {});
            const folder = folderOf(directory, 'team', 0o2775, teamGroup);
            const database = databaseIn(folder, 0o664, teamGroup);
            await locked(database);
            fs.chmodSync(database, 0o644);
            await assert.rejects(locked(database), (error: Error) => {
                assert.equal(error.message, refusal(folder));
                return true;
            });
        });
    });

    it('takes the lock in a folder of this account\'s own and in a sticky folder others may add files to', async (t) => {
        await withScratch(async (directory) => {
            t.mock.method(console, 'warn', () => {});
            await locked(databaseIn(folderOf(directory, 'own', 0o755), 0o644));
            await locked(databaseIn(folderOf(directory, 'sticky', 0o1777), 0o644));
        });
    });

    it('takes the lock where the names beside the database are held with entries that let no other account remove them, and refuses it where they are not (macOS)', { skip: process.platform !== 'darwin' ? 'macOS' : false }, async (t) => {
        await withScratch(async (directory) => {
            t.mock.method(console, 'warn', () => {});
            const folder = folderOf(directory, 'open', 0o777);
            const database = databaseIn(folder, 0o644);
            await locked(database, true);
            await assert.rejects(locked(database), (error: Error) => {
                assert.equal(error.message, refusal(folder));
                return true;
            });
        });
    });
});

describe('the folders on the way to a database a copy made in the extension host writes into', { skip: posixOnly }, () => {
    it('refuses the copy where an account that can rename files in the database\'s folder may not write the database, and changes nothing', async (t) => {
        await withScratch(async (directory) => {
            t.mock.method(console, 'warn', () => {});
            const folder = path.join(directory, 'open');
            fs.mkdirSync(folder);
            fs.chmodSync(folder, 0o777);
            const target = path.join(folder, 'a.db');
            writeDatabase(target);
            fs.chmodSync(target, 0o644);
            const snapshot = path.join(directory, 'snapshot.db');
            const made = new DatabaseSync(snapshot);
            made.exec('CREATE TABLE fresh (v); INSERT INTO fresh VALUES (1)');
            made.close();
            const before = fs.readFileSync(target);
            const at = (): { dev: bigint; ino: bigint } => fs.lstatSync(target, { bigint: true });
            await assert.rejects(copyHere(snapshot, target, at(), false), (error: Error) => {
                assert.equal(error.message, `Accounts that can rename files in ${folder} cannot write this database. Give them write access to the database, or use Save As to a folder only you can change.`);
                return true;
            });
            assert.deepEqual(fs.readFileSync(target), before, 'the database is as it was');
            // Every account may write the database: copied.
            fs.chmodSync(target, 0o666);
            assert.deepEqual(await copyHere(snapshot, target, at(), false), {});
            assert.equal(tablesOf(target), 'fresh');
        });
    });
});

describe('a look at the database that fails while the extension host judges a lock', { skip: posixOnly }, () => {
    // The module object the save's code reads (require('fs')).
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const modules = require('fs') as typeof fs;
    /** The first `statSync` of `at` made inside `within` fails. */
    const failsOnce = (t: TestContext, at: string, within: string): (() => boolean) => {
        const statSync = modules.statSync;
        let failed = false;
        t.mock.method(modules, 'statSync', function (this: unknown, ...args: Parameters<typeof statSync>) {
            if (!failed && String(args[0]) === at && (new Error().stack ?? '').includes(within)) {
                failed = true;
                throw Object.assign(new Error(`ENOENT: no such file or directory, stat '${at}'`), { code: 'ENOENT' });
            }
            return (statSync as (...given: unknown[]) => unknown).apply(this, args);
        } as typeof statSync);
        return () => failed;
    };
    const teamGroup = process.platform === 'darwin' ? process.getegid?.() : process.getgroups?.().find(gid => gid !== process.getegid?.() && gid !== 0);

    it('refuses the lock where the database cannot be looked at, in a folder a group can rename in', { skip: teamGroup === undefined ? 'no group of others this account is in' : false }, async (t) => {
        await withScratch(async (directory) => {
            t.mock.method(console, 'warn', () => {});
            const folder = path.join(directory, 'team');
            fs.mkdirSync(folder);
            fs.chownSync(folder, -1, teamGroup!);
            fs.chmodSync(folder, 0o2775);
            const database = path.join(folder, 'a.db');
            writeDatabase(database);
            fs.chownSync(database, -1, teamGroup!);
            fs.chmodSync(database, 0o644);
            const use = accessEntryTools.use;
            accessEntryTools.use = null;
            try {
                // Control: the group may rename there and may not write the database.
                assert.throws(() => lockHere(database), /^Error: Accounts that can rename files in /);
                const failed = failsOnce(t, database, 'assertRenamersMayWrite');
                let lock: Awaited<ReturnType<typeof lockHere>> | undefined;
                try {
                    assert.throws(() => {
                        lock = lockHere(database);
                    }, (error: NodeJS.ErrnoException) => {
                        assert.equal(error.code, RENAMERS_REFUSED);
                        assert.equal(error.message, `SQLite Explorer could not look at '${database}' to make sure that every account that can rename files on the way to it may write it. Try the save again, or use Save As to a folder only you can change.`);
                        return true;
                    });
                } finally {
                    await lock?.release();
                }
                assert.ok(failed(), 'the look failed');
            } finally {
                accessEntryTools.use = use;
            }
        });
    });

    it('refuses another account\'s journal beside a database that cannot be looked at, and judges nothing where there is no file beside it', async (t) => {
        await withScratch(async (directory) => {
            const database = path.join(directory, 'a.db');
            writeDatabase(database);
            fs.chmodSync(database, 0o644);
            const journal = `${database}-journal`;
            fs.writeFileSync(journal, unfinishedTransactionJournal(database));
            const before = fs.readFileSync(database);
            await ownedBy({ [journal]: ANOTHER_ACCOUNT }, () => {
                // Control: refused where the database is looked at.
                assert.throws(() => assertJournalRecoverable(database, true), refusedAsAnotherAccounts);
                const failed = failsOnce(t, database, 'assertSidecarsUsable');
                assert.throws(() => assertJournalRecoverable(database, true), (error: NodeJS.ErrnoException) => {
                    assert.equal(error.code, JOURNAL_RECOVERY_REFUSED);
                    assert.equal(error.message, `SQLite Explorer does not use '${journal}', which SQLite would take as part of the database: the database could not be looked at to make sure that the file's owner may change it. Try again.`);
                    return true;
                });
                assert.ok(failed(), 'the look failed');
            });
            assert.deepEqual(fs.readFileSync(database), before);
            // A database that is not there, with nothing beside it: nothing to judge, as before.
            assert.doesNotThrow(() => assertJournalRecoverable(path.join(directory, 'missing.db'), true));
        });
    });

    it('counts every account as one that can rename in a folder whose access list could not be read, where the programs that read lists answer otherwise', async (t) => {
        await withScratch(async (directory) => {
            t.mock.method(console, 'warn', () => {});
            const folder = path.join(directory, 'own');
            fs.mkdirSync(folder);
            fs.chmodSync(folder, 0o755);
            const database = path.join(folder, 'a.db');
            writeDatabase(database);
            fs.chmodSync(database, 0o644);
            // Control: taken.
            await lockHere(database).release();
            // The folder's list is not read: a look at it fails.
            const [method, within] = process.platform === 'darwin' ? ['lstatSync', 'listedByLs'] as const : ['openSync', 'linuxListsOf'] as const;
            const real = modules[method] as (...given: unknown[]) => unknown;
            t.mock.method(modules, method, function (this: unknown, ...args: unknown[]) {
                if (String(args[0]) === folder && (new Error().stack ?? '').includes(within)) {
                    throw Object.assign(new Error(`ENOENT: no such file or directory, '${folder}'`), { code: 'ENOENT' });
                }
                return real.apply(this, args);
            } as never);
            let lock: Awaited<ReturnType<typeof lockHere>> | undefined;
            try {
                assert.throws(() => {
                    lock = lockHere(database);
                }, (error: NodeJS.ErrnoException) => {
                    assert.equal(error.code, RENAMERS_REFUSED);
                    assert.match(error.message, /^Accounts that can rename files in \/.* cannot write this database\./);
                    return true;
                });
            } finally {
                await lock?.release();
            }
        });
    });
});

describe('the files beside a database whose lock the extension host takes, by whom they let write them', { skip: posixOnly }, () => {
    const refusal = (name: string): string => `SQLite Explorer does not use '${name}', which SQLite would take as part of the database: it can be changed by accounts that cannot change the database. Give it the same permissions as the database and none inherited from its folder (or ask its owner to), or use Save As to a folder only you can change.`;
    const locked = async (database: string): Promise<void> => {
        await lockHere(database).release();
    };

    it('refuses the lock beside a journal or a log of this account\'s that every account may write and the database does not let them, whether or not it holds anything, and changes nothing', async (t) => {
        await withScratch(async (directory) => {
            t.mock.method(console, 'warn', () => {});
            const database = path.join(directory, 'a.db');
            writeDatabase(database);
            fs.chmodSync(database, 0o644);
            const before = fs.readFileSync(database);
            const cases: Array<[string, Buffer]> = [
                ['-journal', Buffer.alloc(512)],
                ['-journal', unfinishedTransactionJournal(database)],
                ['-wal', Buffer.alloc(0)]
            ];
            for (const [suffix, bytes] of cases) {
                const name = database + suffix;
                fs.writeFileSync(name, bytes);
                fs.chmodSync(name, 0o666);
                await assert.rejects(locked(database), (error: NodeJS.ErrnoException) => {
                    assert.equal(error.message, refusal(name));
                    assert.equal(error.code, JOURNAL_RECOVERY_REFUSED);
                    return true;
                }, `${suffix}, ${bytes.length} bytes`);
                assert.deepEqual(fs.readFileSync(database), before, 'the database is as it was');
                assert.deepEqual(fs.readFileSync(name), bytes, 'the file is left as it was');
                fs.rmSync(name);
            }
            // Control: no wider than the database, it is used as before.
            for (const [suffix, bytes] of [cases[0], cases[2]]) {
                const name = database + suffix;
                fs.writeFileSync(name, bytes);
                fs.chmodSync(name, 0o644);
                await locked(database);
                fs.rmSync(name, { force: true });
            }
            // Every account may write the database too.
            fs.chmodSync(database, 0o666);
            fs.writeFileSync(`${database}-journal`, cases[0][1]);
            fs.chmodSync(`${database}-journal`, 0o666);
            await locked(database);
        });
    });

    it('refuses it beside a journal of this account\'s that an entry lets another account write (macOS)', { skip: process.platform !== 'darwin' ? 'macOS' : false }, async (t) => {
        await withScratch(async (directory) => {
            t.mock.method(console, 'warn', () => {});
            const database = path.join(directory, 'a.db');
            writeDatabase(database);
            const name = `${database}-journal`;
            fs.writeFileSync(name, Buffer.alloc(512), { mode: 0o600 });
            fs.chmodSync(name, 0o600);
            childProcess.execFileSync('/bin/chmod', ['+a', 'user:nobody allow write,append', name]);
            await assert.rejects(locked(database), (error: Error) => {
                assert.equal(error.message, refusal(name));
                return true;
            });
            // Control: without the entry.
            childProcess.execFileSync('/bin/chmod', ['-N', name]);
            await locked(database);
        });
    });

    it('refuses it beside a journal of this account\'s that an entry lets another account write (Linux)', { skip: process.platform !== 'linux' ? 'Linux' : !fs.existsSync('/usr/bin/setfacl') && !fs.existsSync('/bin/setfacl') ? 'no setfacl' : false }, async (t) => {
        await withScratch(async (directory) => {
            t.mock.method(console, 'warn', () => {});
            const database = path.join(directory, 'a.db');
            writeDatabase(database);
            fs.chmodSync(database, 0o644);
            const name = `${database}-journal`;
            fs.writeFileSync(name, Buffer.alloc(512));
            fs.chmodSync(name, 0o644);
            childProcess.execFileSync('setfacl', ['-m', 'u:65534:rw-', name]);
            await assert.rejects(locked(database), (error: Error) => {
                assert.equal(error.message, refusal(name));
                return true;
            });
            // Control: the same entry on the database too.
            childProcess.execFileSync('setfacl', ['-m', 'u:65534:rw-', database]);
            await locked(database);
        });
    });

    it('refuses the copy beside a journal of this account\'s that every account may write and the database does not let them, and changes nothing', async (t) => {
        await withScratch(async (directory) => {
            t.mock.method(console, 'warn', () => {});
            const target = path.join(directory, 'a.db');
            writeDatabase(target);
            fs.chmodSync(target, 0o644);
            const snapshot = path.join(directory, 'snapshot.db');
            const made = new DatabaseSync(snapshot);
            made.exec('CREATE TABLE fresh (v); INSERT INTO fresh VALUES (1)');
            made.close();
            const name = `${target}-journal`;
            const bytes = unfinishedTransactionJournal(target);
            fs.writeFileSync(name, bytes);
            fs.chmodSync(name, 0o666);
            const before = fs.readFileSync(target);
            const at = (): { dev: bigint; ino: bigint } => fs.lstatSync(target, { bigint: true });
            await assert.rejects(copyHere(snapshot, target, at(), false), (error: NodeJS.ErrnoException) => {
                assert.equal(error.message, refusal(name));
                assert.equal(error.code, JOURNAL_RECOVERY_REFUSED);
                return true;
            });
            assert.deepEqual(fs.readFileSync(target), before, 'the database is as it was');
            assert.deepEqual(fs.readFileSync(name), bytes, 'the journal is as it was');
            // Control: no wider than the database, it is used as before.
            fs.chmodSync(name, 0o644);
            assert.deepEqual(await copyHere(snapshot, target, at(), false), {});
            assert.equal(tablesOf(target), 'fresh');
        });
    });

    it('refuses the lock and the copy beside a log index of this account\'s that every account may write and the database does not let them, beside a WAL database', async (t) => {
        await withScratch(async (directory) => {
            t.mock.method(console, 'warn', () => {});
            const database = path.join(directory, 'w.db');
            const made = new DatabaseSync(database);
            made.exec('PRAGMA journal_mode = WAL; CREATE TABLE t (v); INSERT INTO t VALUES (1)');
            made.close();
            fs.chmodSync(database, 0o644);
            const name = `${database}-shm`;
            const bytes = Buffer.alloc(32768);
            fs.writeFileSync(name, bytes);
            fs.chmodSync(name, 0o666);
            const before = fs.readFileSync(database);
            await assert.rejects(locked(database), (error: NodeJS.ErrnoException) => {
                assert.equal(error.message, refusal(name));
                assert.equal(error.code, JOURNAL_RECOVERY_REFUSED);
                return true;
            });
            const snapshot = path.join(directory, 'snapshot.db');
            const copied = new DatabaseSync(snapshot);
            copied.exec('CREATE TABLE fresh (v); INSERT INTO fresh VALUES (1)');
            copied.close();
            const at = (): { dev: bigint; ino: bigint } => fs.lstatSync(database, { bigint: true });
            await assert.rejects(copyHere(snapshot, database, at(), false), (error: NodeJS.ErrnoException) => {
                assert.equal(error.message, refusal(name));
                return true;
            });
            assert.deepEqual(fs.readFileSync(database), before, 'the database is as it was');
            assert.deepEqual(fs.readFileSync(name), bytes, 'the log index is as it was');
            // Control: no wider than the database, it is used as before.
            fs.chmodSync(name, 0o644);
            await locked(database);
            // Every account may write the database too.
            fs.chmodSync(database, 0o666);
            fs.chmodSync(name, 0o666);
            await locked(database);
        });
    });

    it('counts a journal whose access list could not be read as one every account may write, where the programs that read lists answer otherwise', async (t) => {
        await withScratch(async (directory) => {
            t.mock.method(console, 'warn', () => {});
            const database = path.join(directory, 'a.db');
            writeDatabase(database);
            fs.chmodSync(database, 0o644);
            const name = `${database}-journal`;
            fs.writeFileSync(name, Buffer.alloc(512));
            fs.chmodSync(name, 0o644);
            // Control: taken.
            await locked(database);
            // eslint-disable-next-line @typescript-eslint/no-require-imports
            const modules = require('fs') as typeof fs;
            const [method, within] = process.platform === 'darwin' ? ['lstatSync', 'listedByLs'] as const : ['openSync', 'linuxListsOf'] as const;
            const real = modules[method] as (...given: unknown[]) => unknown;
            t.mock.method(modules, method, function (this: unknown, ...args: unknown[]) {
                const stack = new Error().stack ?? '';
                // Only where the file's writers are read: the same look on the way to the database counts its folder already.
                if (String(args[0]) === name && stack.includes(within) && stack.includes('besideWriters')) {
                    throw Object.assign(new Error(`ENOENT: no such file or directory, '${name}'`), { code: 'ENOENT' });
                }
                return real.apply(this, args);
            } as never);
            await assert.rejects(locked(database), (error: Error) => {
                assert.equal(error.message, refusal(name));
                return true;
            });
        });
    });
});
