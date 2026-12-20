import './vscode_mock_setup';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import { describe, it } from 'node:test';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import * as vscode from 'vscode';
import { createNativeDatabaseConnection, NativeWorkerProcess } from '../../src/nativeWorker';
import { adoptRuntimeKnowledge, replacedBesideLine, runtimeWriteLock, sayReplaced } from '../../src/runtimeWriteLock';
import { unfinishedTransactionJournal, writeDatabase } from './helpers/rollback-journal';
import { freshImage, noRuntime, posixOnly, save, standIn, tablesOf, withoutRuntime, withRuntime, withScratch } from './helpers/save-lock';

const OWNER = 'S-1-5-21-1000-1000-1000-1001';
const line = (name: string) => `${name}\t${OWNER}`;

describe('files beside a database the runtime replaced', () => {
    it('are each said with their whole name and owner', () => {
        const said = replacedBesideLine(line(String.raw`C:\data\m.db-journal`));
        assert.ok(said?.includes(String.raw`'C:\data\m.db-journal'`), said);
        assert.ok(said?.includes(OWNER), said);
        assert.ok(replacedBesideLine('3 more files\t(not listed)')?.includes('3 more files'));
        assert.equal(replacedBesideLine('no owner'), undefined);
        assert.equal(replacedBesideLine('\tS-1-5-18'), undefined);
    });

    it('name an account by its id on macOS and Linux', () => {
        const said = replacedBesideLine('/d/m.db-journal\t4242');
        assert.ok(said?.includes("'/d/m.db-journal'"), said);
        assert.ok(said?.includes('the account with id 4242'), said);
    });

    it('say where a file moved aside was left when another took its name', () => {
        const said = replacedBesideLine('/d/m.db-journal\t(moved to /d/m.db-journal.sqlite-explorer-0123456789abcdef.replaced)');
        assert.ok(said?.includes("'/d/m.db-journal'"), said);
        assert.ok(said?.includes("'/d/m.db-journal.sqlite-explorer-0123456789abcdef.replaced'"), said);
        assert.ok(!said?.includes('removed'), said);
    });

    it('are said one line each, every time, and nothing else is', () => {
        const said: string[] = [];
        sayReplaced([line('/d/a.db-journal'), 7, line('/d/a.db-wal')], (message) => { said.push(message); });
        sayReplaced([line('/d/a.db-journal')], (message) => { said.push(message); });
        sayReplaced('not a list', (message) => { said.push(message); });
        sayReplaced(undefined, (message) => { said.push(message); });
        assert.equal(said.length, 3);
        assert.equal(said.filter((message) => message.includes('a.db-journal')).length, 2);
        // A say that fails does not fail the answer it came with.
        assert.doesNotThrow(() => sayReplaced([line('/d/b.db-journal')], () => { throw new Error('closed'); }));
    });

    it('reach the native worker host\'s output with each answer that names them', () => {
        const worker = new NativeWorkerProcess(path.resolve('tjs-not-started'), path.resolve('native-worker.js'));
        const said: string[] = [];
        worker.onReplaced = (message) => { said.push(message); };
        const answer = (message: unknown): void => (worker as unknown as { handleMessage(message: unknown): void }).handleMessage(message);
        answer({ id: 1, result: null });
        answer({ id: 2, result: null, replaced: [line('/d/m.db-journal')] });
        answer({ id: 3, error: 'failed', replaced: [line('/d/m.db-wal'), line('/d/m.db-shm')] });
        answer({ id: 4, result: null, replaced: [line('/d/m.db-journal')] });
        assert.deepEqual(said.map((message) => /'([^']+)'/.exec(message)?.[1]), ['/d/m.db-journal', '/d/m.db-wal', '/d/m.db-shm', '/d/m.db-journal']);
    });

    it('reach the output channel from a save\'s lock, for each save', { skip: noRuntime || posixOnly }, async () => {
        await withScratch(async (directory) => {
            const target = path.join(directory, 'replaced.db');
            const db = new DatabaseSync(target);
            db.exec('CREATE TABLE old (v)');
            db.close();
            // The bundled runtime, with a replaced file added to the answer that says it started.
            const added = JSON.stringify({ started: true, replaced: [line('/d/m.db-journal')] });
            const at = standIn(directory, [
                '"$REAL" "$@" | while IFS= read -r line; do',
                `  if [ "$line" = '{"started":true}' ]; then printf '%s\\n' '${added}'; else printf '%s\\n' "$line"; fi`,
                'done'
            ].join('\n'));
            const before = { binary: runtimeWriteLock.binary, log: runtimeWriteLock.log };
            const said: string[] = [];
            runtimeWriteLock.binary = at;
            runtimeWriteLock.log = (message) => { said.push(message); };
            adoptRuntimeKnowledge({ binary: at, answerWaitMs: 10_000, everStarted: true, cannotStart: false, silent: false });
            try {
                await save(target, freshImage(directory));
                await save(target, freshImage(directory));
            } finally {
                runtimeWriteLock.binary = before.binary;
                runtimeWriteLock.log = before.log;
            }
            assert.equal(tablesOf(target), 'fresh');
            assert.equal(said.filter((message) => message.includes("'/d/m.db-journal'") && message.includes(OWNER)).length, 2, said.join('\n'));
        });
    });

});

// Run with SQLITE_EXPLORER_TEST_SUDO_ACCOUNT set to an account this one may
// run programs as (`sudo -n -u`; as root on Linux, `runuser -u`), which a
// database of this account's of mode 0644 does not let write it.
const otherAccount = process.env.SQLITE_EXPLORER_TEST_SUDO_ACCOUNT;
const asOther = (command: string[]): string => {
    const asRoot = process.platform === 'linux' && process.geteuid!() === 0;
    return childProcess.execFileSync(asRoot ? 'runuser' : '/usr/bin/sudo', asRoot ? ['-u', otherAccount!, '--', ...command] : ['-n', '-u', otherAccount!, ...command], { encoding: 'utf8' });
};

describe('files another account really left beside a database the native engine opens', { skip: posixOnly || noRuntime || (!otherAccount && 'set SQLITE_EXPLORER_TEST_SUDO_ACCOUNT') }, () => {
    const otherUid = () => Number(childProcess.execFileSync('/usr/bin/id', ['-u', otherAccount!], { encoding: 'utf8' }).trim());
    const values = (database: string): string[] => {
        const db = new DatabaseSync(database, { readOnly: true });
        try {
            return (db.prepare('SELECT v FROM t ORDER BY rowid').all() as Array<{ v: string }>).map(row => row.v);
        } finally {
            db.close();
        }
    };
    /** A folder the other account can make files in, with this account's database of mode 0644, opened by the native engine. */
    const beside = async (wal: boolean, arrange: (database: string, folder: string) => void, run: (database: string, open: (readOnly?: boolean) => Promise<{ databaseOps: { executeQuery(sql: string): Promise<unknown> } }>, said: string[], folder: string) => Promise<void>) => {
        const said: string[] = [];
        const bundle = await createNativeDatabaseConnection(vscode.Uri.file(process.cwd()), undefined, { appendLine: (message: string) => { said.push(message); } } as unknown as vscode.OutputChannel);
        const folder = fs.realpathSync(fs.mkdtempSync(path.join(process.platform === 'darwin' ? '/private/tmp' : os.tmpdir(), 'sqlite-explorer-beside-')));
        try {
            fs.chmodSync(folder, 0o777);
            const database = path.join(folder, 'a.db');
            writeDatabase(database);
            if (wal) {
                const db = new DatabaseSync(database);
                db.exec('PRAGMA journal_mode = WAL');
                db.close();
            }
            fs.chmodSync(database, 0o644);
            arrange(database, folder);
            await run(database, (readOnly = false) => bundle.establishConnection(vscode.Uri.file(database), 'a.db', readOnly) as never, said, folder);
        } finally {
            bundle.workerMethods[Symbol.dispose]();
            fs.rmSync(folder, { recursive: true, force: true });
        }
    };
    const theirs = (file: string) => assert.equal(fs.statSync(file).uid, otherUid(), file);
    /** A file of the other account's at `at`, copied from `bytes`. */
    const theirsAt = (at: string, folder: string, bytes: Buffer) => {
        const source = path.join(folder, 'source.bin');
        fs.writeFileSync(source, bytes, { mode: 0o644 });
        asOther(['/bin/cp', source, at]);
        fs.rmSync(source);
        theirs(at);
    };
    const replacedLine = (said: string[], name: string) => said.filter(message => message.includes(`'${name}'`) && message.includes(`the account with id ${otherUid()}`)).length;
    const thisUid = process.getuid!();
    const hashOf = (file: string) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    /** `bytes` written by the other account into `at`, a file of this account's that its mode lets that account write. */
    const writtenByOther = (at: string, folder: string, bytes: Buffer) => {
        const source = path.join(folder, 'source.bin');
        fs.writeFileSync(source, bytes, { mode: 0o644 });
        asOther(['/bin/sh', '-c', 'exec dd if="$1" of="$2" 2>/dev/null', 'sh', source, at]);
        fs.rmSync(source);
        assert.equal(fs.statSync(at).uid, thisUid, at);
        assert.deepEqual(fs.readFileSync(at), bytes);
    };
    /**
     * The journal SQLite leaves in PERSIST mode, cleared, beside a database
     * that had mode 0666 then: it has that mode. The database is then given
     * 0644, which lets no other account write it.
     */
    const persistedJournal = (database: string) => {
        fs.chmodSync(database, 0o666);
        const db = new DatabaseSync(database);
        // Two writes: SQLite writes no page, and makes no journal, for an UPDATE that leaves the row's bytes as they were.
        db.exec('PRAGMA journal_mode = PERSIST; UPDATE t SET v = upper(v); UPDATE t SET v = lower(v)');
        db.close();
        fs.chmodSync(database, 0o644);
        const stats = fs.statSync(`${database}-journal`);
        assert.deepEqual([stats.mode & 0o777, stats.uid, fs.readFileSync(`${database}-journal`)[0]], [0o666, thisUid, 0]);
    };
    /** The journal of an unfinished transaction on a copy of `database` whose values were made upper case: recovered into the database, it makes them upper case there. */
    const upperCaseJournal = (database: string, folder: string): Buffer => {
        const copy = path.join(folder, 'copy.db');
        fs.copyFileSync(database, copy);
        const db = new DatabaseSync(copy);
        db.exec('UPDATE t SET v = upper(v)');
        db.close();
        const journal = unfinishedTransactionJournal(copy);
        for (const name of [copy, `${copy}-journal`]) fs.rmSync(name, { force: true });
        return journal;
    };

    for (const [kind, bytes] of [['an empty journal', Buffer.alloc(0)], ['a journal whose first byte is 0', Buffer.alloc(512)]] as const) {
        it(`replaces ${kind} of the other account's at an edit, says so, and commits`, async () => {
            await beside(false, (database, folder) => theirsAt(`${database}-journal`, folder, bytes), async (database, open, said) => {
                const { databaseOps } = await open();
                await databaseOps.executeQuery("UPDATE t SET v = 'edited'");
                assert.deepEqual(values(database), ['edited', 'edited', 'edited']);
                assert.throws(() => fs.lstatSync(`${database}-journal`), { code: 'ENOENT' });
                assert.equal(replacedLine(said, `${database}-journal`), 1, said.join('\n'));
                assert.deepEqual(fs.readdirSync(path.dirname(database)).filter(name => name.includes('.replaced')), []);
            });
        });
    }

    it('replaces a second name of a file of the other account\'s at the journal\'s name, and leaves that file as it was', async () => {
        await beside(false, (database, folder) => {
            theirsAt(path.join(folder, 'theirs.bin'), folder, Buffer.alloc(64));
            asOther(['/bin/ln', path.join(folder, 'theirs.bin'), `${database}-journal`]);
        }, async (database, open, said, folder) => {
            const { databaseOps } = await open();
            await databaseOps.executeQuery("UPDATE t SET v = 'edited'");
            assert.deepEqual(values(database), ['edited', 'edited', 'edited']);
            assert.deepEqual(fs.readFileSync(path.join(folder, 'theirs.bin')), Buffer.alloc(64));
            assert.equal(fs.statSync(path.join(folder, 'theirs.bin')).nlink, 1);
            assert.equal(replacedLine(said, `${database}-journal`), 1, said.join('\n'));
        });
    });

    for (const [kind, bytes] of [['an empty log', Buffer.alloc(0)], ['a log whose header is not one', Buffer.alloc(4096, 0x78)]] as const) {
        it(`replaces ${kind} of the other account's at the open, and edits in WAL mode`, async () => {
            await beside(true, (database, folder) => theirsAt(`${database}-wal`, folder, bytes), async (database, open, said) => {
                const { databaseOps } = await open();
                await databaseOps.executeQuery("UPDATE t SET v = 'edited'");
                assert.deepEqual(values(database), ['edited', 'edited', 'edited']);
                assert.notEqual(fs.statSync(`${database}-wal`).uid, otherUid());
                assert.equal(replacedLine(said, `${database}-wal`), 1, said.join('\n'));
            });
        });
    }

    it('does not open beside a journal of the other account\'s that SQLite would recover, and leaves it and the database as they were', async () => {
        let journal: Buffer;
        await beside(false, (database, folder) => {
            journal = unfinishedTransactionJournal(database);
            theirsAt(`${database}-journal`, folder, journal);
        }, async (database, open, said) => {
            const before = fs.readFileSync(database);
            await assert.rejects(open(), /does not use '[^']*a\.db-journal', which SQLite would take as part of the database: it belongs to another account/);
            assert.deepEqual(fs.readFileSync(`${database}-journal`), journal);
            assert.deepEqual(fs.readFileSync(database), before);
            assert.equal(replacedLine(said, `${database}-journal`), 0);
        });
    });

    it('saves over a database beside an empty journal of the other account\'s where the runtime takes the lock, and refuses where the save takes it itself', async () => {
        await beside(false, (database, folder) => theirsAt(`${database}-journal`, folder, Buffer.alloc(0)), async (database, _open, _said, folder) => {
            await withoutRuntime(() => assert.rejects(save(database, freshImage(folder)), /does not use '[^']*a\.db-journal', which SQLite would take as part of the database: it belongs to another account/));
            assert.deepEqual(values(database), ['one', 'two', 'three']);
            await withRuntime(() => save(database, freshImage(folder)));
            assert.equal(tablesOf(database), 'fresh');
        });
    });

    it('does not open beside a journal of this account\'s that the other account may change and wrote a journal SQLite would recover into, and leaves it and the database as they were', async () => {
        let journal: Buffer;
        await beside(false, (database, folder) => {
            persistedJournal(database);
            journal = upperCaseJournal(database, folder);
            writtenByOther(`${database}-journal`, folder, journal);
        }, async (database, open) => {
            const before = hashOf(database);
            const outcome = await open().then(() => 'opened', (error: Error) => error.message);
            // Where it opened, SQLite has recovered from the journal and removed it.
            const read = outcome === 'opened' ? values(database) : [];
            assert.equal(hashOf(database), before, `the database is as it was: ${JSON.stringify({ outcome, read })}`);
            assert.match(outcome, /does not use '[^']*a\.db-journal', which SQLite would take as part of the database: it can be changed by accounts that cannot change the database/);
            assert.deepEqual(fs.readFileSync(`${database}-journal`), journal);
        });
    });

    it('recovers from the same journal of this account\'s where it has the database\'s mode, which the other account may not write', async () => {
        await beside(false, (database, folder) => {
            const journal = upperCaseJournal(database, folder);
            fs.writeFileSync(`${database}-journal`, journal, { mode: 0o644 });
            fs.chmodSync(`${database}-journal`, 0o644);
            assert.throws(() => asOther(['/bin/sh', '-c', 'exec 3>>"$1"', 'sh', `${database}-journal`]), 'the other account may not open it to write');
        }, async (database, open) => {
            await open();
            assert.deepEqual(values(database), ['ONE', 'TWO', 'THREE']);
        });
    });

    it('replaces a cleared journal of this account\'s that the other account may change at an edit, says so, and commits', async () => {
        await beside(false, (database) => persistedJournal(database), async (database, open, said) => {
            const { databaseOps } = await open();
            await databaseOps.executeQuery("UPDATE t SET v = 'edited'");
            assert.deepEqual(values(database), ['edited', 'edited', 'edited']);
            assert.equal(said.filter(message => message.includes(`'${database}-journal'`) && message.includes(`the account with id ${thisUid}`)).length, 1, said.join('\n'));
            assert.throws(() => fs.lstatSync(`${database}-journal`), { code: 'ENOENT' });
        });
    });

    it('does not open beside a log of this account\'s that the other account may change and wrote frames into, and leaves it and the database as they were', async () => {
        let log: Buffer;
        await beside(true, (database, folder) => {
            const copy = path.join(folder, 'copy.db');
            fs.copyFileSync(database, copy);
            const writer = new DatabaseSync(copy);
            writer.exec("PRAGMA wal_autocheckpoint = 0; UPDATE t SET v = 'from the log'");
            log = fs.readFileSync(`${copy}-wal`);
            writer.close();
            for (const name of [copy, `${copy}-wal`, `${copy}-shm`]) fs.rmSync(name, { force: true });
            // The log and log index a program of this account's leaves when it ends without closing the
            // database, which had mode 0666 then: they have that mode. The database is then given 0644.
            fs.chmodSync(database, 0o666);
            try {
                childProcess.execFileSync(process.execPath, ['-e', "const { DatabaseSync } = require('node:sqlite'); new DatabaseSync(process.argv[1]).exec('UPDATE t SET v = upper(v); UPDATE t SET v = lower(v)'); process.kill(process.pid, 'SIGKILL');", database], { stdio: 'ignore' });
            } catch {
                // Ended by its signal, as it was meant to.
            }
            fs.chmodSync(database, 0o644);
            assert.equal(fs.statSync(`${database}-wal`).mode & 0o777, 0o666);
            writtenByOther(`${database}-wal`, folder, log);
        }, async (database, open) => {
            const before = hashOf(database);
            let read: unknown;
            const outcome = await open().then(async ({ databaseOps }) => {
                read = await databaseOps.executeQuery('SELECT v FROM t');
                return 'opened';
            }, (error: Error) => error.message);
            assert.match(outcome, /does not use '[^']*a\.db-wal', which SQLite would take as part of the database: it can be changed by accounts that cannot change the database/, `read: ${JSON.stringify(read)}`);
            assert.equal(hashOf(database), before);
            assert.deepEqual(fs.readFileSync(`${database}-wal`), log);
        });
    });

    it('does not open beside a log of the other account\'s whose first frame passes its checks, and leaves it as it was', async () => {
        let log: Buffer;
        await beside(true, (database, folder) => {
            const copy = path.join(folder, 'copy.db');
            fs.copyFileSync(database, copy);
            const writer = new DatabaseSync(copy);
            writer.exec("PRAGMA wal_autocheckpoint = 0; UPDATE t SET v = 'from the log'");
            log = fs.readFileSync(`${copy}-wal`);
            writer.close();
            for (const name of [copy, `${copy}-wal`, `${copy}-shm`]) fs.rmSync(name, { force: true });
            theirsAt(`${database}-wal`, folder, log);
        }, async (database, open, said) => {
            await assert.rejects(open(), /does not use '[^']*a\.db-wal', which SQLite would take as part of the database: it belongs to another account/);
            assert.deepEqual(fs.readFileSync(`${database}-wal`), log);
            assert.equal(replacedLine(said, `${database}-wal`), 0);
        });
    });
});
