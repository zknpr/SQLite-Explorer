import './vscode_mock_setup';

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { closedToOthers, writeInto } from '../../src/atomicDatabaseWrite';
import { NativeWorkerProcess } from '../../src/nativeWorker';
import { besideListUnread, holdBesideNames } from '../../src/pagedWritableSave';
import { accessEntryTools, giveListBeside, linuxTools, listBesideDatabase, listForBeside, macStoredListTools } from '../../src/posixAccessEntries';
import { saveChild } from '../../src/saveChildHost';
import { withoutChild } from './helpers/save-child';
import { binary, noRuntime, posixOnly, runtime, withoutRuntime, withRuntime } from './helpers/save-lock';

/**
 * The journal, log and log index SQLite makes beside a database hold its
 * pages. Beside a database whose stored access list goes past its mode, the
 * runtime library makes each of them with that list before it gives them
 * the database's mode (open_beside in src/runtime/query-plan.c), for a native
 * edit and for a save's copy into the file alike; beside a database without
 * one they are made as SQLite makes them. A copy into the file made where
 * the runtime is not used, in a child of the save's own or in this process,
 * writes into the journal or log the save holds (holdBesideNames), which the
 * save gives the database's list. Each arm looks at whether the account
 * "nobody", which the database's list names, may read the file.
 */

const root = path.resolve(__dirname, '..', '..');
const darwin = process.platform === 'darwin';
const onPath = (program: string): boolean =>
    (process.env.PATH ?? '').split(path.delimiter).some(folder => folder && fs.existsSync(path.join(folder, program)));
const tools = darwin || (process.platform === 'linux' && onPath('getfacl') && onPath('setfacl'));
const skip = posixOnly || noRuntime || (!tools && 'needs getfacl and setfacl');
const library = binary ? path.join(path.dirname(binary), `query-plan.${darwin ? 'dylib' : 'so'}`) : '';
// Asked of the system only where the tests that use it run: Windows has no `id`, and no POSIX accounts.
const nobody = darwin ? -2 : process.platform === 'win32' ? -1 : Number(execFileSync('id', ['-u', 'nobody'], { encoding: 'utf8' }).trim());

function scratch(t: TestContext, under = os.tmpdir()): string {
    const directory = fs.realpathSync(fs.mkdtempSync(path.join(fs.realpathSync(under), 'sqlite-explorer-list-')));
    t.after(() => {
        // A list that refuses removal is taken off first.
        if (darwin) execFileSync('/bin/chmod', ['-R', '-N', directory], { stdio: 'pipe' });
        return fs.promises.rm(directory, { recursive: true, force: true });
    });
    return directory;
}

function makeDatabase(file: string, wal = false): void {
    const db = new DatabaseSync(file);
    db.exec(`${wal ? 'PRAGMA journal_mode = WAL;' : ''} CREATE TABLE t (v); INSERT INTO t VALUES (randomblob(10000))`);
    db.close();
    fs.chmodSync(file, 0o644);
}

/** Gives the file a list that refuses "nobody" reading it; false where its volume keeps none. */
function refuseNobody(file: string): boolean {
    try {
        if (darwin) execFileSync('/bin/chmod', ['+a', 'user:nobody deny read', file], { stdio: 'pipe' });
        else execFileSync('setfacl', ['-m', 'u:nobody:---', file], { stdio: 'pipe' });
        return true;
    } catch {
        return false;
    }
}

/** Whether a listing (ls -le on macOS, getfacl -cpn on Linux) of a file of that mode lets "nobody" read it. */
function letsNobodyRead(listing: string, mode: number): boolean {
    const lines = listing.split('\n').map(line => line.trim()).filter(Boolean);
    if (darwin) {
        // The first entry that names nobody or everyone and read decides; else the mode.
        for (const line of lines) {
            const entry = /^\d+: (user:nobody|group:everyone) (?:inherited )?(allow|deny) (.*)$/.exec(line);
            if (entry && entry[3].split(',').includes('read')) return entry[2] === 'allow';
        }
        return (mode & 0o004) !== 0;
    }
    const mask = lines.find(line => line.startsWith('mask::'));
    const own = lines.find(line => line.startsWith(`user:${nobody}:`));
    if (own) return own.split(':')[2].startsWith('r') && (!mask || mask.split(':')[2].startsWith('r'));
    const other = lines.find(line => line.startsWith('other::'));
    return other !== undefined && other.split(':')[2].startsWith('r');
}

/** The file's mode and whether "nobody" may read it, from its list as the system's program shows it. */
function stateOf(file: string): { mode: number; listed: boolean; nobodyReads: boolean } {
    const mode = fs.statSync(file).mode & 0o777;
    const listing = darwin
        ? execFileSync('/bin/ls', ['-led', file], { encoding: 'utf8' }).split('\n').slice(1).join('\n')
        : execFileSync('getfacl', ['-cpn', file], { encoding: 'utf8' });
    const listed = darwin ? listing.trim() !== '' : listing.split('\n').some(line => /^(user:\d|group:\d|mask::)/.test(line));
    return { mode, listed, nobodyReads: letsNobodyRead(listing, mode) };
}

async function openedWorker(t: TestContext, file: string): Promise<NativeWorkerProcess> {
    const worker = new NativeWorkerProcess(binary!, path.join(root, 'natives', 'native-worker.js'));
    await worker.start();
    t.after(() => worker.stop());
    const held = fs.statSync(path.dirname(file));
    await worker.call('open', [file, false, 0, library, `${held.dev}:${held.ino}`]);
    return worker;
}

/** Who makes a save's copy into the file, each checked to have made it. */
const routes = {
    // The bundled runtime (copyThroughRuntime).
    runtime: <T>(run: () => Promise<T>): Promise<T> => withRuntime(run),
    // A child of the save's own, where the runtime is not used (copyInChild).
    child: async <T>(run: () => Promise<T>): Promise<T> => {
        const started = saveChild.started;
        const result = await withoutRuntime(run);
        assert.ok(saveChild.started > started, 'made in a child');
        return result;
    },
    // This process, where no child is made either (copyHere).
    here: async <T>(run: () => Promise<T>): Promise<T> => {
        const started = saveChild.started;
        const result = await withoutRuntime(() => withoutChild(run));
        assert.equal(saveChild.started, started, 'made in this process');
        return result;
    }
};
const noChild = process.env.SQLITE_EXPLORER_TEST_SAVE_CHILD === '0' && 'no child is made in this run';

/**
 * Every state of the file \`name\` while it is written. A program that reads a
 * file by name can read its mode and then find no list once SQLite has
 * removed it, so a listing counts only where the file is still there after it.
 */
function watch(name: string): () => Promise<Array<{ size: number; mode: number; nobodyReads: boolean }>> {
    const watcher = spawn('/bin/sh', ['-c', darwin
        ? 'while :; do o=$(ls -led "$1" 2>/dev/null) && [ -e "$1" ] && printf "%s\\n" "$o"; done'
        // Only a list read between two looks at the file that agree: getfacl reads a list and a mode in two
        // calls, and a read across the moment the list is set gives the new mode with no list.
        : 'while :; do s=$(stat -c "%s %a %i" "$1" 2>/dev/null) && l=$(getfacl -cpn "$1" 2>/dev/null) && [ "$(stat -c "%s %a %i" "$1" 2>/dev/null)" = "$s" ] && printf "== %s\\n%s\\n" "$s" "$l"; done',
    'sh', name], { stdio: ['ignore', 'pipe', 'ignore'] });
    let seen = '';
    watcher.stdout.on('data', (chunk: Buffer) => { if (seen.length < 4_000_000) seen += chunk.toString(); });
    return async () => {
        watcher.kill();
        await new Promise(resolve => watcher.once('close', resolve));
        const states: Array<{ size: number; mode: number; nobodyReads: boolean }> = [];
        if (darwin) {
            for (const block of seen.split(/\n(?=[-l])/)) {
                const head = /^[-l]([rwxsStT-]{9})[@+]?\s+\d+\s+\S+\s+\S+\s+(\d+)/.exec(block);
                if (!head) continue;
                const mode = [...head[1]].reduce((bits, c, i) => bits | (c !== '-' ? 1 << (8 - i) : 0), 0);
                states.push({ size: Number(head[2]), mode, nobodyReads: letsNobodyRead(block.split('\n').slice(1).join('\n'), mode) });
            }
        } else {
            for (const block of seen.split('== ').slice(1)) {
                const [head, ...rest] = block.split('\n');
                const [size, mode] = head.split(' ');
                states.push({ size: Number(size), mode: parseInt(mode, 8), nobodyReads: letsNobodyRead(rest.join('\n'), parseInt(mode, 8)) });
            }
        }
        return states;
    };
}

/** A database of 40 MB, its values filled with `byte` and the six after it. */
function makeLarge(file: string, byte: number, wal = false): void {
    const db = new DatabaseSync(file);
    db.exec(`${wal ? 'PRAGMA journal_mode = WAL;' : ''} CREATE TABLE t (v); BEGIN`);
    const insert = db.prepare('INSERT INTO t VALUES (?)');
    for (let i = 0; i < 400; i++) insert.run(Buffer.alloc(100_000, byte + (i % 7)));
    db.exec('COMMIT');
    db.close();
}

/**
 * A save's copy of 40 MB into a database whose list refuses "nobody" and into
 * one without a list, made by \`route\`, in rollback-journal or WAL mode; the
 * journal, or the log, as the copy writes it.
 */
async function copyWatched(t: TestContext, route: keyof typeof routes, wal: boolean): Promise<void> {
    const directory = scratch(t);
    const make = (file: string, byte: number): void => makeLarge(file, byte, wal);
    for (const listed of [true, false]) {
        const target = path.join(directory, `${listed ? 'listed' : 'plain'}.db`);
        make(target, 0x61);
        fs.chmodSync(target, 0o644);
        if (listed && !refuseNobody(target)) return t.skip('this volume keeps no access lists');
        const snapshot = path.join(fs.mkdtempSync(path.join(directory, 'snapshot-')), 'snapshot.db');
        make(snapshot, 0x6e);
        const { dev, ino } = fs.statSync(target, { bigint: true });
        const stop = watch(target + (wal ? '-wal' : '-journal'));
        let states: Array<{ size: number; mode: number; nobodyReads: boolean }>;
        try {
            await routes[route](() => writeInto(snapshot, target, { dev, ino }, () => () => undefined, () => undefined, () => undefined));
        } finally {
            states = await stop();
        }
        const written = states.filter(state => state.size > 0);
        assert.ok(written.length > 0, 'seen while the copy wrote it');
        if (listed) assert.deepEqual(states.filter(state => state.nobodyReads), [], 'no state of it lets nobody read it');
        else assert.ok(written.every(state => state.nobodyReads && state.mode === 0o644), 'beside a database without a list: as SQLite makes it');
        const copied = new DatabaseSync(target, { readOnly: true });
        try {
            assert.equal(copied.prepare('SELECT count(*) AS n FROM t WHERE substr(v, 1, 1) = x\'6e\'').get()!.n, 58, 'the snapshot copied');
        } finally {
            copied.close();
        }
    }
}

describe('the list a file beside a database is given on macOS', () => {
    // Entries as the stored-list programs print them: whom (16 bytes), flags, rights (little-endian).
    const everyone = 'abcdefabcdefabcdefabcdef0000000c';
    const entry = (flags: number, rights: number): string => everyone + [flags, rights].map(word => word.toString(16).padStart(8, '0').match(/../g)!.reverse().join('')).join('');
    it('takes removal off each entry that refuses it, generic rights given as the rights they hold, and leaves out an entry left with nothing', () => {
        assert.deepEqual(listBesideDatabase([
            'flags:00000000',
            entry(2, 0x10),
            entry(2, 0x12),
            entry(2, 1 << 23),
            entry(2, 1 << 21),
            entry(1, 0x16),
            entry(2, (1 << 23) | (1 << 1))
        ]), [
            'flags:00000000',
            entry(2, 0x02),
            entry(2, 0x1574 & ~0x10),
            entry(2, (0xa82 | 0x1574 | 0x8) & ~0x10),
            entry(1, 0x16),
            entry(2, (0x1574 & ~0x10) | (1 << 1))
        ]);
    });
});

describe('the files SQLite makes beside a database get the database\'s list', { skip }, () => {
    it('gives a native edit\'s journal the list before its mode, and leaves one beside a database without a list as SQLite makes it', async (t) => {
        const directory = scratch(t);
        for (const listed of [true, false]) {
            const file = path.join(directory, `${listed ? 'listed' : 'plain'}.db`);
            makeDatabase(file);
            if (listed && !refuseNobody(file)) return t.skip('this volume keeps no access lists');
            assert.equal(stateOf(file).nobodyReads, !listed);
            const worker = await openedWorker(t, file);
            await worker.call('exec', ['BEGIN; UPDATE t SET v = randomblob(20000)']);
            const journal = stateOf(`${file}-journal`);
            assert.equal(journal.mode, 0o644, 'the database\'s mode');
            assert.equal(journal.listed, listed, 'the database\'s list, or none');
            assert.equal(journal.nobodyReads, !listed, 'read by whom the database lets read it');
            await worker.call('exec', ['COMMIT']);
            await worker.call('close', []);
        }
    });

    it('gives a native connection\'s log and log index the list', async (t) => {
        const file = path.join(scratch(t), 'log.db');
        makeDatabase(file, true);
        if (!refuseNobody(file)) return t.skip('this volume keeps no access lists');
        const worker = await openedWorker(t, file);
        await worker.call('exec', ['BEGIN; UPDATE t SET v = randomblob(20000)']);
        for (const suffix of ['-wal', '-shm']) {
            const state = stateOf(file + suffix);
            assert.deepEqual(state, { mode: 0o644, listed: true, nobodyReads: false }, suffix);
        }
        await worker.call('exec', ['COMMIT']);
    });

    it('gives the journal of a save\'s copy into the file the list, whatever it held before', (t) => copyWatched(t, 'runtime', false));

    it('gives the journal of a copy made in a child of the save\'s own the list', { skip: noChild }, (t) => copyWatched(t, 'child', false));

    it('gives the journal of a copy made in this process the list', (t) => copyWatched(t, 'here', false));

    it('gives the log of a save\'s copy into a database in WAL mode the list', (t) => copyWatched(t, 'runtime', true));

    it('gives the log of a copy into a database in WAL mode made in a child of the save\'s own the list', { skip: noChild }, (t) => copyWatched(t, 'child', true));

    it('gives the log of a copy into a database in WAL mode made in this process the list', (t) => copyWatched(t, 'here', true));

    it('lets no account into a native edit\'s journal, log or log index that the database does not let in, beside a database without a list in a folder that hands an entry down', async (t) => {
        const directory = scratch(t);
        // The folder hands "nobody" read; the database, without a list, lets it read nothing.
        if (darwin) execFileSync('/bin/chmod', ['+a', 'user:nobody allow read,file_inherit', directory]);
        else execFileSync('setfacl', ['-d', '-m', `u:${nobody}:r--`, directory]);
        const mode = darwin ? 0o600 : 0o640;
        for (const wal of [false, true]) {
            const file = path.join(directory, `${wal ? 'log' : 'journal'}.db`);
            const made = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-explorer-made-')), 'made.db');
            makeDatabase(made, wal);
            fs.renameSync(made, file);
            fs.rmdirSync(path.dirname(made));
            fs.chmodSync(file, mode);
            assert.deepEqual(stateOf(file), { mode, listed: false, nobodyReads: false }, 'the database lets nobody read nothing');
            const worker = await openedWorker(t, file);
            await worker.call('exec', ['BEGIN; UPDATE t SET v = randomblob(20000)']);
            for (const suffix of wal ? ['-wal', '-shm'] : ['-journal']) {
                assert.deepEqual(stateOf(file + suffix), { mode, listed: false, nobodyReads: false }, suffix);
            }
            await worker.call('exec', ['COMMIT']);
            await worker.call('close', []);
        }
    });

    // Run with SQLITE_EXPLORER_TEST_SUDO_ACCOUNT set to an account this one may
    // run programs as (`sudo -n -u`; as root, `runuser -u`), which is in no
    // group of this account's.
    const sudoAccount = process.env.SQLITE_EXPLORER_TEST_SUDO_ACCOUNT;
    it('leaves another account that its folder hands read unable to open a native edit\'s journal, log or log index beside a database without a list, as that account', { skip: !sudoAccount && 'set SQLITE_EXPLORER_TEST_SUDO_ACCOUNT' }, async (t) => {
        const base = fs.mkdtempSync(path.join(darwin ? '/private/tmp' : os.tmpdir(), 'sqlite-explorer-handed-'));
        t.after(() => fs.promises.rm(base, { recursive: true, force: true }));
        fs.chmodSync(base, 0o755);
        const folder = path.join(base, 'f');
        fs.mkdirSync(folder, { mode: 0o700 });
        fs.chmodSync(folder, 0o700);
        if (darwin) {
            execFileSync('/bin/chmod', ['+a', `user:${sudoAccount} allow search`, folder]);
            execFileSync('/bin/chmod', ['+a', `user:${sudoAccount} allow read,file_inherit,only_inherit`, folder]);
        } else {
            execFileSync('setfacl', ['-m', `u:${sudoAccount}:--x`, folder]);
            execFileSync('setfacl', ['-d', '-m', `u:${sudoAccount}:r--`, folder]);
        }
        // Control: a file made in the folder, with what it hands down, which that account reads.
        const handed = path.join(folder, 'handed');
        fs.closeSync(fs.openSync(handed, 'wx', darwin ? 0o600 : 0o640));
        const reader = 'my ($secs, @names) = @ARGV; my $end = time + $secs; my %c; while (time < $end) { for my $n (@names) { if (open(my $f, "<", $n)) { $c{$n}++; close $f; } } } print join("\\n", map { "$_=$c{$_}" } sort keys %c), "\\n";';
        const asAccount = (args: string[]) => (process.getuid?.() === 0 ? ['/usr/sbin/runuser', '-u', sudoAccount!, '--', ...args] : ['/usr/bin/sudo', '-n', '-u', sudoAccount!, ...args]);
        for (const wal of [false, true]) {
            const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-explorer-made-'));
            const made = path.join(staging, 'a.db');
            makeDatabase(made, wal);
            const file = path.join(folder, `${wal ? 'log' : 'journal'}.db`);
            fs.renameSync(made, file);
            fs.rmSync(staging, { recursive: true, force: true });
            fs.chmodSync(file, darwin ? 0o600 : 0o640);
            const names = [file, handed, ...(wal ? [`${file}-wal`, `${file}-shm`] : [`${file}-journal`])];
            const [program, ...args] = asAccount(['/usr/bin/perl', '-e', reader, '4', ...names]);
            const child = spawn(program, args, { stdio: ['ignore', 'pipe', 'pipe'] });
            let out = '';
            child.stdout.on('data', (chunk: Buffer) => { out += chunk.toString(); });
            const ended = new Promise(resolve => child.once('close', resolve));
            const worker = await openedWorker(t, file);
            const end = Date.now() + 3000;
            let edits = 0;
            while (Date.now() < end) {
                await worker.call('exec', ['UPDATE t SET v = randomblob(20000)']);
                edits++;
            }
            await worker.call('close', []);
            await ended;
            const opened = Object.fromEntries(out.trim().split('\n').filter(Boolean).map(line => [line.slice(0, line.lastIndexOf('=')), Number(line.slice(line.lastIndexOf('=') + 1))]));
            assert.ok(edits > 10, 'edited while that account read');
            assert.ok((opened[handed] ?? 0) > 0, `that account opens what the folder hands down: ${out}`);
            assert.deepEqual(names.filter(name => name !== handed && opened[name]), [], `that account opens none of the database's files: ${out}`);
        }
    });

    it('leaves another account that its folder hands write unable to write a native edit\'s journal or log, or a journal a save holds, beside a database it may not write, as that account', { skip: !sudoAccount && 'set SQLITE_EXPLORER_TEST_SUDO_ACCOUNT' }, async (t) => {
        const base = fs.mkdtempSync(path.join(darwin ? '/private/tmp' : os.tmpdir(), 'sqlite-explorer-handed-'));
        t.after(() => fs.promises.rm(base, { recursive: true, force: true }));
        fs.chmodSync(base, 0o755);
        const folder = path.join(base, 'f');
        fs.mkdirSync(folder, { mode: 0o700 });
        fs.chmodSync(folder, 0o700);
        if (darwin) {
            execFileSync('/bin/chmod', ['+a', `user:${sudoAccount} allow search`, folder]);
            execFileSync('/bin/chmod', ['+a', `user:${sudoAccount} allow read,write,append,file_inherit,only_inherit`, folder]);
        } else {
            execFileSync('setfacl', ['-m', `u:${sudoAccount}:--x`, folder]);
            execFileSync('setfacl', ['-d', '-m', `u:${sudoAccount}:rw-`, folder]);
        }
        // The database's mode lets that account write nothing; on Linux it gives the group write, so that a mask lets a named entry write.
        const mode = darwin ? 0o600 : 0o660;
        const asAccount = (args: string[]) => (process.getuid?.() === 0 ? ['/usr/sbin/runuser', '-u', sudoAccount!, '--', ...args] : ['/usr/bin/sudo', '-n', '-u', sudoAccount!, ...args]);
        // As that account: open the file to read and write; where it opens, write `marker` into it, and stop.
        const writer = 'my ($path, $marker, $secs) = @ARGV; my $end = time + $secs; my ($opened, $refused) = (0, 0); while (time < $end) { if (open(my $f, "+<", $path)) { $opened++; binmode $f; my $head; sysseek($f, 0, 0); if ($marker ne "" && sysread($f, $head, 28) == 28) { my ($magic, $nrec, $init, $dbsize, $sector, $page) = unpack("a8 N N N N N", $head); if ($magic ne "\\0" x 8 && $page && $sector) { my $size = -s $f; for (my $at = $sector; $at + $page + 8 <= $size; $at += $page + 8) { my $rec; sysseek($f, $at, 0); last unless sysread($f, $rec, $page + 8) == $page + 8; next if unpack("N", substr($rec, 0, 4)) <= 1; my $data = substr($rec, 4, $page); substr($data, $page - length($marker), length($marker)) = $marker; my $sum = $init; for (my $i = $page - 200; $i > 0; $i -= 200) { $sum = ($sum + ord(substr($data, $i, 1))) & 0xffffffff; } sysseek($f, $at + 4, 0); syswrite($f, $data . pack("N", $sum)); print "opened=$opened refused=$refused written=1\\n"; exit 0; } } } close $f; } elsif ($!{EACCES} || $!{EPERM}) { $refused++; } } print "opened=$opened refused=$refused written=0\\n";';
        const asWriter = (target: string, marker: string, seconds: number) => {
            const [program, ...args] = asAccount(['/usr/bin/perl', '-e', writer, target, marker, String(seconds)]);
            const child = spawn(program, args, { stdio: ['ignore', 'pipe', 'pipe'] });
            let out = '';
            child.stdout.on('data', (chunk: Buffer) => { out += chunk.toString(); });
            return new Promise<{ opened: number; refused: number; written: number }>(resolve => child.once('close', () => {
                const got = Object.fromEntries([...out.matchAll(/(\w+)=(\d+)/g)].map(match => [match[1], Number(match[2])]));
                resolve({ opened: got.opened ?? -1, refused: got.refused ?? -1, written: got.written ?? -1 });
            }));
        };
        const hashOf = (file: string) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
        const moveIn = (name: string, wal: boolean, rows: number) => {
            const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-explorer-made-'));
            const made = path.join(staging, 'a.db');
            const db = new DatabaseSync(made);
            db.exec(`${wal ? 'PRAGMA journal_mode = WAL;' : ''} CREATE TABLE t (v); BEGIN`);
            const insert = db.prepare('INSERT INTO t VALUES (?)');
            for (let i = 0; i < rows; i++) insert.run(Buffer.alloc(20_000, 0x61));
            db.exec('COMMIT');
            db.close();
            const file = path.join(folder, name);
            fs.renameSync(made, file);
            fs.rmSync(staging, { recursive: true, force: true });
            fs.chmodSync(file, mode);
            return file;
        };
        // Control: a file made in the folder, with what it hands down, which that account writes; the database, which it may not.
        const handed = path.join(folder, 'handed');
        fs.closeSync(fs.openSync(handed, 'wx', mode));
        assert.ok((await asWriter(handed, '', 1)).opened > 0, 'that account writes what the folder hands down');
        const recorded: Record<string, string> = {};

        // A native edit whose pages spill into the database during its transaction, then rolled back:
        // SQLite plays the journal back into the database.
        const journalled = moveIn('journal.db', false, 200);
        assert.equal((await asWriter(journalled, '', 1)).opened, 0, 'that account may not write the database');
        recorded.journalBefore = hashOf(journalled);
        const marker = `SQLX-${createHash('sha256').update(base).digest('hex').slice(0, 19)}`;
        let worker = await openedWorker(t, journalled);
        await worker.call('exec', ['PRAGMA cache_size = 10']);
        await worker.call('exec', ['BEGIN; UPDATE t SET v = randomblob(20000)']);
        const wrote = await asWriter(`${journalled}-journal`, marker, 2);
        await worker.call('exec', ['ROLLBACK']);
        await worker.call('close', []);
        recorded.journalAfter = hashOf(journalled);
        const reached = fs.readFileSync(journalled).includes(marker);

        // A native edit's log.
        const logged = moveIn('log.db', true, 20);
        recorded.logBefore = hashOf(logged);
        worker = await openedWorker(t, logged);
        await worker.call('exec', ['BEGIN; UPDATE t SET v = randomblob(20000)']);
        const wroteLog = await asWriter(`${logged}-wal`, '', 1);
        await worker.call('exec', ['ROLLBACK']);
        await worker.call('close', []);
        recorded.logAfter = hashOf(logged);

        // The journal a save holds for its copy into the database, while the copy writes it.
        const held: Record<string, { opened: number; refused: number; written: number }> = {};
        for (const route of ['runtime', 'child', 'here'] as const) {
            if (route === 'child' && noChild) continue;
            const target = moveIn(`${route}.db`, false, 400);
            const snapshot = path.join(fs.mkdtempSync(path.join(base, 'snapshot-')), 'snapshot.db');
            makeLarge(snapshot, 0x6e);
            const { dev, ino } = fs.statSync(target, { bigint: true });
            const probing = asWriter(`${target}-journal`, '', 3);
            await routes[route](() => writeInto(snapshot, target, { dev, ino }, () => () => undefined, () => undefined, () => undefined));
            held[route] = await probing;
        }
        t.diagnostic(JSON.stringify({ wrote, reached, wroteLog, held, recorded }));
        assert.equal(wrote.opened, 0, `that account opens a native edit's journal to write: ${JSON.stringify(wrote)}`);
        assert.ok(wrote.refused > 0, 'that account tried');
        assert.ok(!reached && recorded.journalAfter === recorded.journalBefore, 'the database is as it was before the edit that was rolled back');
        assert.equal(wroteLog.opened, 0, `that account opens a native edit's log to write: ${JSON.stringify(wroteLog)}`);
        assert.equal(recorded.logAfter, recorded.logBefore, 'the database in WAL mode is as it was');
        for (const [route, seen] of Object.entries(held)) assert.equal(seen.opened, 0, `${route}: that account opens the journal a save holds to write: ${JSON.stringify(seen)}`);
    });

    it('holds the names for a copy beside a database without a list with nothing its folder hands down', async (t) => {
        const directory = scratch(t);
        if (darwin) execFileSync('/bin/chmod', ['+a', 'user:nobody allow read,file_inherit', directory]);
        else execFileSync('setfacl', ['-d', '-m', `u:${nobody}:r--`, directory]);
        const mode = darwin ? 0o600 : 0o640;
        for (const route of ['runtime', 'child', 'here'] as const) {
            if (route === 'child' && noChild) continue;
            const target = path.join(directory, `${route}.db`);
            const made = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-explorer-made-')), 'made.db');
            makeLarge(made, 0x61);
            fs.renameSync(made, target);
            fs.rmdirSync(path.dirname(made));
            fs.chmodSync(target, mode);
            assert.deepEqual(stateOf(target), { mode, listed: false, nobodyReads: false }, 'the database lets nobody read nothing');
            const snapshot = path.join(fs.mkdtempSync(path.join(directory, 'snapshot-')), 'snapshot.db');
            makeLarge(snapshot, 0x6e);
            const { dev, ino } = fs.statSync(target, { bigint: true });
            const stop = watch(`${target}-journal`);
            let states: Array<{ size: number; mode: number; nobodyReads: boolean }>;
            try {
                await routes[route](() => writeInto(snapshot, target, { dev, ino }, () => () => undefined, () => undefined, () => undefined));
            } finally {
                states = await stop();
            }
            assert.ok(states.some(state => state.size > 0), `${route}: seen while the copy wrote it`);
            assert.deepEqual(states.filter(state => state.nobodyReads), [], `${route}: no state of it lets nobody read it`);
        }
    });

    it('gives a file held beside a database its list with nothing for its group class and others first, then the mode the list stands for (Linux)', { skip: process.platform !== 'linux' && 'Linux' }, (t) => {
        const file = path.join(scratch(t), 'held');
        const fd = fs.openSync(file, fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
        const steps: string[] = [];
        // The module object the save's code reads (require('fs')).
        const modules = require('fs') as typeof fs;
        const before = { use: accessEntryTools.use, fchmodSync: modules.fchmodSync };
        accessEntryTools.use = { ...linuxTools!, write: (at, entries) => { steps.push(`list ${entries.join(',')}`); return linuxTools!.write(at, entries); } };
        modules.fchmodSync = (at, mode) => { steps.push(`mode ${Number(mode).toString(8)}`); before.fchmodSync(at, mode); };
        try {
            assert.equal(giveListBeside(fd, ['user::rw-', `user:${nobody}:---`, 'group::r--', 'mask::r--', 'other::r--']), true);
        } finally {
            accessEntryTools.use = before.use;
            modules.fchmodSync = before.fchmodSync;
            fs.closeSync(fd);
        }
        assert.deepEqual(steps, [`list user::rw-,user:${nobody}:---,group::r--,mask::---,other::---`, 'mode 644']);
        assert.deepEqual(stateOf(file), { mode: 0o644, listed: true, nobodyReads: false });
    });

    it('holds the names beside a database with nothing its folder hands down, in the group a file made there gets', { skip: !darwin && 'macOS' }, (t) => {
        const directory = scratch(t);
        const file = path.join(directory, 'held.db');
        makeDatabase(file);
        execFileSync('/bin/chmod', ['+a', 'user:nobody allow read,file_inherit', directory]);
        // A group of this account's other than the one a file made in its temporary folder gets.
        const temporaryGroup = fs.statSync(fs.realpathSync(os.tmpdir())).gid;
        const group = process.getgroups!().find(each => each !== temporaryGroup);
        if (group === undefined) return t.skip('this account is in one group');
        fs.chownSync(directory, -1, group);
        assert.equal(closedToOthers(fs, directory), true, 'a folder a save writes into');
        const listed = (name: string): string => execFileSync('/bin/ls', ['-led', name], { encoding: 'utf8' }).split('\n').slice(1).join('\n').trim();
        // What a file made in the folder gets.
        const made = path.join(directory, 'made');
        fs.writeFileSync(made, '', { mode: 0o600 });
        assert.match(listed(made), /user:nobody inherited allow read/);
        assert.equal(fs.statSync(made).gid, group);
        const held = holdBesideNames(file, fs.statSync(file, { bigint: true }));
        try {
            for (const suffix of ['-journal', '-wal']) {
                const name = file + suffix;
                assert.equal(listed(name), '', `${suffix}: nothing handed down`);
                const { gid, nlink, mode, size, uid } = fs.lstatSync(name);
                assert.deepEqual({ gid, nlink, mode: mode & 0o777, size, uid }, { gid: group, nlink: 1, mode: 0o600, size: 0, uid: process.geteuid!() }, suffix);
            }
        } finally {
            held.letGo();
        }
        assert.deepEqual(['-journal', '-wal'].filter(suffix => fs.existsSync(file + suffix)), [], 'removed when let go');
    });

    it('holds them with nothing handed down in the temporary folder\'s group where this account may not give the folder\'s and the database\'s mode gives its group nothing', { skip: !darwin && 'macOS' }, (t) => {
        const directory = scratch(t);
        execFileSync('/bin/chmod', ['+a', 'user:nobody allow read,file_inherit', directory]);
        const temporaryGroup = fs.statSync(fs.realpathSync(os.tmpdir())).gid;
        const group = process.getgroups!().find(each => each !== temporaryGroup);
        if (group === undefined) return t.skip('this account is in one group');
        fs.chownSync(directory, -1, group);
        const listed = (name: string): string => execFileSync('/bin/ls', ['-led', name], { encoding: 'utf8' }).split('\n').slice(1).join('\n').trim();
        // As where the folder's group is not one of this account's.
        // The module object the save's code reads (require('fs')).
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const modules = require('fs') as typeof fs;
        const fchownSync = modules.fchownSync;
        const refused = Object.assign(new Error('EPERM: operation not permitted, fchown'), { code: 'EPERM' });
        t.mock.method(modules, 'fchownSync', (...args: Parameters<typeof fchownSync>) => { if (args[2] === group) throw refused; return fchownSync(...args); });
        for (const [mode, linked] of [[0o600, true], [0o640, false]] as const) {
            const file = path.join(directory, `mode-${mode.toString(8)}.db`);
            makeDatabase(file);
            execFileSync('/bin/chmod', ['-N', file]);
            fs.chmodSync(file, mode);
            const held = holdBesideNames(file, fs.statSync(file, { bigint: true }));
            try {
                const name = `${file}-journal`;
                const { gid, nlink } = fs.lstatSync(name);
                if (linked) {
                    assert.equal(listed(name), '', 'nothing handed down');
                    assert.deepEqual({ gid, nlink }, { gid: temporaryGroup, nlink: 1 }, 'the temporary folder\'s group');
                } else {
                    // Made in its folder, as before: what the folder hands down and its group.
                    assert.match(listed(name), /user:nobody inherited allow read/);
                    assert.equal(gid, group, 'the folder\'s group');
                }
            } finally {
                held.letGo();
            }
        }
    });

    it('holds a name with a file made in its folder where the file linked would keep a second name', { skip: !darwin && 'macOS' }, (t) => {
        const directory = scratch(t);
        const file = path.join(directory, 'second.db');
        makeDatabase(file);
        execFileSync('/bin/chmod', ['+a', 'user:nobody allow read,file_inherit', directory]);
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const modules = require('fs') as typeof fs;
        const rmSync = modules.rmSync;
        const kept: string[] = [];
        // The directory of this account's own left in place, with the file's first name in it.
        t.mock.method(modules, 'rmSync', (...args: Parameters<typeof rmSync>) => {
            if (path.basename(String(args[0])).startsWith('sqlite-explorer-name-')) kept.push(String(args[0]));
            else rmSync(...args);
        });
        let held: ReturnType<typeof holdBesideNames> | undefined;
        try {
            held = holdBesideNames(file, fs.statSync(file, { bigint: true }));
            const name = `${file}-journal`;
            assert.equal(fs.lstatSync(name).nlink, 1, 'one name');
            assert.match(execFileSync('/bin/ls', ['-led', name], { encoding: 'utf8' }), /user:nobody inherited allow read/, 'made in its folder');
            assert.ok(kept.length > 0, 'the link was tried');
        } finally {
            held?.letGo();
            t.mock.restoreAll();
            for (const each of kept) fs.rmSync(each, { recursive: true, force: true });
        }
    });

    it('holds the names beside a database for a lock alone with nothing its folder hands down', { skip: !darwin && 'macOS' }, (t) => {
        const directory = scratch(t);
        const file = path.join(directory, 'locked.db');
        makeDatabase(file);
        // The folder hands down to another account the right to write into a file made in it.
        execFileSync('/bin/chmod', ['+a', 'user:nobody allow write,append,file_inherit', directory]);
        const listed = (name: string): string => execFileSync('/bin/ls', ['-led', name], { encoding: 'utf8' }).split('\n').slice(1).join('\n').trim();
        const made = path.join(directory, 'made');
        fs.writeFileSync(made, '', { mode: 0o600 });
        assert.match(listed(made), /user:nobody inherited allow write,append/, 'what a file made in the folder gets');
        const held = holdBesideNames(file);
        try {
            for (const suffix of ['-journal', '-wal']) {
                const name = file + suffix;
                // Nothing handed down: only the entries that let this account alone remove it.
                assert.deepEqual(listed(name).split('\n').map(line => line.trim()), [`0: user:${os.userInfo().username} allow delete`, '1: group:everyone deny delete'], `${suffix}: nothing handed down`);
                const { nlink, mode, size, uid } = fs.lstatSync(name);
                assert.deepEqual({ nlink, mode: mode & 0o777, size, uid }, { nlink: 1, mode: 0o600, size: 0, uid: process.geteuid!() }, suffix);
            }
            assert.deepEqual([...held.guarded].sort(), [`${file}-journal`, `${file}-wal`], 'no other account may remove or rename them');
        } finally {
            held.letGo();
        }
        assert.deepEqual(['-journal', '-wal'].filter(suffix => fs.existsSync(file + suffix)), [], 'removed when let go');
    });

    it('holds the names for a lock alone without those entries where the programs are turned off, and counts them as names the folder decides about', { skip: !darwin && 'macOS' }, (t) => {
        const directory = scratch(t);
        const file = path.join(directory, 'unguarded.db');
        makeDatabase(file);
        const listed = (name: string): string => execFileSync('/bin/ls', ['-led', name], { encoding: 'utf8' }).split('\n').slice(1).join('\n').trim();
        const before = accessEntryTools.use;
        accessEntryTools.use = null;
        try {
            const held = holdBesideNames(file);
            try {
                for (const suffix of ['-journal', '-wal']) assert.equal(listed(file + suffix), '', `${suffix}: no entry`);
                assert.deepEqual([...held.guarded], [], 'the folder decides about them');
            } finally {
                held.letGo();
            }
        } finally {
            accessEntryTools.use = before;
        }
        assert.deepEqual(['-journal', '-wal'].filter(suffix => fs.existsSync(file + suffix)), [], 'removed when let go');
    });

    it('holds a name for a lock alone that an account its folder lets remove and add files can neither rename away nor replace, as that account', { skip: (!darwin && 'macOS') || (!sudoAccount && 'set SQLITE_EXPLORER_TEST_SUDO_ACCOUNT') }, (t) => {
        const asAccount = (script: string, ...args: string[]): string =>
            execFileSync('/usr/bin/sudo', ['-n', '-u', sudoAccount!, '/usr/bin/perl', '-e', script, ...args], { encoding: 'utf8', cwd: '/' });
        const moved = 'print rename($ARGV[0], "$ARGV[0].moved") ? "moved" : "refused"';
        const replaced = 'open(my $o, ">", "$ARGV[0].other") or die "$!"; close $o; my $r = rename("$ARGV[0].other", $ARGV[0]); unlink "$ARGV[0].other"; print $r ? "replaced" : "refused"';
        // A folder whose entry lets that account add and remove files, and a
        // group-writable folder that is not sticky, of a group it is in.
        for (const folder of ['entry', 'group'] as const) {
            // Under /private/tmp, which that account can enter: this
            // account's own temporary folder lets no other account in.
            const directory = scratch(t, '/private/tmp');
            const file = path.join(directory, 'kept.db');
            makeDatabase(file);
            if (folder === 'entry') {
                execFileSync('/bin/chmod', ['755', directory]);
                execFileSync('/bin/chmod', ['+a', `user:${sudoAccount} allow add_file,delete_child`, directory]);
            } else {
                execFileSync('/usr/bin/chgrp', ['staff', directory]);
                execFileSync('/bin/chmod', ['775', directory]);
            }
            // Files of this account's own without those entries: that account renames them away and onto.
            const plain = path.join(directory, 'plain');
            const other = path.join(directory, 'other');
            fs.writeFileSync(plain, '', { mode: 0o600 });
            fs.writeFileSync(other, '', { mode: 0o600 });
            try {
                assert.equal(asAccount(moved, plain), 'moved', `${folder}: the folder lets that account rename`);
                assert.equal(asAccount(replaced, other), 'replaced', `${folder}: the folder lets that account rename onto a name`);
                const held = holdBesideNames(file);
                try {
                    for (const suffix of ['-journal', '-wal']) {
                        const name = file + suffix;
                        assert.equal(asAccount(moved, name), 'refused', `${folder}${suffix}: not renamed away`);
                        assert.equal(asAccount(replaced, name), 'refused', `${folder}${suffix}: not replaced`);
                        assert.equal(fs.lstatSync(name).uid, process.geteuid!(), `${folder}${suffix}: still this account's`);
                        assert.ok(held.guarded.has(name), `${folder}${suffix}: held with the entries`);
                    }
                } finally {
                    held.letGo();
                }
                assert.deepEqual(['-journal', '-wal'].filter(suffix => fs.existsSync(file + suffix)), [], `${folder}: removed when let go`);
            } finally {
                // That account's files go before the scratch folder's lists are taken off.
                for (const name of fs.readdirSync(directory)) {
                    const at = path.join(directory, name);
                    if (fs.lstatSync(at).uid !== process.geteuid!()) fs.rmSync(at, { force: true });
                }
            }
        }
    });

    it('holds them for a lock alone with nothing handed down where they cannot be linked, and in the folder, as before, where no program makes them so', { skip: !darwin && 'macOS' }, async (t) => {
        const directory = scratch(t);
        execFileSync('/bin/chmod', ['+a', 'user:nobody allow write,append,file_inherit', directory]);
        const listed = (name: string): string => execFileSync('/bin/ls', ['-led', name], { encoding: 'utf8' }).split('\n').slice(1).join('\n').trim();
        // As where the temporary folder is on another volume than the database.
        // The module object the save's code reads (require('fs')).
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const modules = require('fs') as typeof fs;
        const mkdtempSync = modules.mkdtempSync;
        const tried: string[] = [];
        t.mock.method(modules, 'mkdtempSync', (...args: Parameters<typeof mkdtempSync>) => {
            if (!path.basename(String(args[0])).startsWith('sqlite-explorer-name-')) return mkdtempSync(...args);
            tried.push(String(args[0]));
            throw Object.assign(new Error('EXDEV: cross-device link not permitted'), { code: 'EXDEV' });
        });
        for (const programs of [true, false]) {
            const file = path.join(directory, `${programs ? 'bare' : 'folder'}.db`);
            makeDatabase(file);
            const before = accessEntryTools.use;
            if (!programs) accessEntryTools.use = null;
            try {
                const held = await withRuntime(async () => holdBesideNames(file));
                try {
                    for (const suffix of ['-journal', '-wal']) {
                        const name = file + suffix;
                        if (programs) assert.equal(listed(name), '', `${suffix}: nothing handed down`);
                        else assert.match(listed(name), /user:nobody inherited allow write,append/, `${suffix}: made in its folder`);
                        const { nlink, mode, size, uid } = fs.lstatSync(name);
                        assert.deepEqual({ nlink, mode: mode & 0o777, size, uid }, { nlink: 1, mode: 0o600, size: 0, uid: process.geteuid!() }, suffix);
                    }
                    // Not made by a link: the entries are not set, and the folder decides about them.
                    assert.deepEqual([...held.guarded], [], 'the folder decides about them');
                } finally {
                    held.letGo();
                }
            } finally {
                accessEntryTools.use = before;
            }
            assert.deepEqual(['-journal', '-wal'].filter(suffix => fs.existsSync(file + suffix)), [], 'removed when let go');
        }
        assert.ok(tried.length >= 4, 'the link was tried for each name');
    });

    it('leaves the files beside a database whose list refuses its removal to be removed as SQLite removes them', { skip: !darwin && 'removal is not a right of a POSIX list' }, async (t) => {
        const directory = scratch(t);
        const file = path.join(directory, 'kept.db');
        makeDatabase(file);
        if (!refuseNobody(file)) return t.skip('this volume keeps no access lists');
        execFileSync('/bin/chmod', ['+a#', '0', 'everyone deny delete', file]);
        const worker = await openedWorker(t, file);
        for (let edit = 0; edit < 2; edit++) {
            await worker.call('exec', ['BEGIN; UPDATE t SET v = randomblob(20000)']);
            const listing = execFileSync('/bin/ls', ['-le', `${file}-journal`], { encoding: 'utf8' });
            await worker.call('exec', ['COMMIT']);
            assert.equal(fs.existsSync(`${file}-journal`), false, 'the journal removed at the commit');
            assert.match(listing, /user:nobody deny read/, 'the database\'s list');
            assert.doesNotMatch(listing, /deny delete/, 'without refusing removal');
        }
        await worker.call('close', []);

        // A save's copy into such a file.
        const target = path.join(directory, 'target.db');
        makeDatabase(target);
        if (!refuseNobody(target)) return t.skip('this volume keeps no access lists');
        execFileSync('/bin/chmod', ['+a#', '0', 'everyone deny delete', target]);
        const snapshot = path.join(fs.mkdtempSync(path.join(directory, 'snapshot-')), 'snapshot.db');
        makeDatabase(snapshot);
        const second = new DatabaseSync(snapshot);
        second.exec('INSERT INTO t VALUES (randomblob(3))');
        second.close();
        const { dev, ino } = fs.statSync(target, { bigint: true });
        await withRuntime(() => writeInto(snapshot, target, { dev, ino }, () => () => undefined, () => undefined, () => undefined));
        assert.equal(fs.existsSync(`${target}-journal`), false, 'the copy\'s journal removed');
        const copied = new DatabaseSync(target, { readOnly: true });
        try {
            assert.deepEqual(copied.prepare('SELECT length(v) AS n FROM t').all().map(row => row.n), [10000, 3]);
        } finally {
            copied.close();
        }
    });

    it('leaves the journal of a copy made where the runtime is not used to be removed, beside a database whose list refuses its removal', { skip: !darwin && 'removal is not a right of a POSIX list' }, async (t) => {
        const directory = scratch(t);
        const tools = macStoredListTools!;
        const ids = tools.ids?.(BigInt(process.getegid!()), BigInt(process.geteuid!()));
        if (!ids) return t.skip('no program reads stored lists here');
        const word = (value: number): string => value.toString(16).padStart(8, '0').match(/../g)!.reverse().join('');
        const everyone = 'abcdefabcdefabcdefabcdef0000000c';
        // This account: read, write, append and the attributes; then a refusal that holds removal for everyone.
        const own = ids.user + word(1) + word(0x1f86);
        const lists: Record<string, string[]> = {
            'refuses removal': ['flags:00000000', everyone + word(2) + word(0x10)],
            'refuses every right': ['flags:00000000', own, everyone + word(2) + word(1 << 21)],
            'refuses writing': ['flags:00000000', own, everyone + word(2) + word(1 << 23)]
        };
        for (const route of noChild ? ['here'] as const : ['child', 'here'] as const) {
            for (const [kind, list] of Object.entries(lists)) {
                const target = path.join(directory, `${route}-${kind.replace(/ /g, '-')}.db`);
                makeDatabase(target);
                const fd = fs.openSync(target, 'r');
                try {
                    assert.ok(tools.write(fd, list), 'the list set');
                } finally {
                    fs.closeSync(fd);
                }
                const snapshot = path.join(fs.mkdtempSync(path.join(directory, 'snapshot-')), 'snapshot.db');
                makeDatabase(snapshot);
                const second = new DatabaseSync(snapshot);
                second.exec('INSERT INTO t VALUES (randomblob(3))');
                second.close();
                const { dev, ino } = fs.statSync(target, { bigint: true });
                await routes[route](() => writeInto(snapshot, target, { dev, ino }, () => () => undefined, () => undefined, () => undefined));
                assert.equal(fs.existsSync(`${target}-journal`), false, `${route}, ${kind}: the journal removed`);
                const copied = new DatabaseSync(target, { readOnly: true });
                try {
                    assert.deepEqual(copied.prepare('SELECT length(v) AS n FROM t').all().map(row => row.n), [10000, 3], `${route}, ${kind}`);
                } finally {
                    copied.close();
                }
            }
        }
    });

    it('reads no list for the files beside a database where the file at the database\'s name is not the database', (t) => {
        const directory = scratch(t);
        const file = path.join(directory, 'named.db');
        makeDatabase(file);
        if (!refuseNobody(file)) return t.skip('this volume keeps no access lists');
        const { dev, ino } = fs.statSync(file, { bigint: true });
        assert.equal(listForBeside(fs, { path: file, dev, ino: ino + 1n }), undefined, 'another file');
        const list = listForBeside(fs, { path: file, dev, ino });
        assert.ok(Array.isArray(list), 'the database\'s list');
        const held = path.join(directory, 'held');
        const fd = fs.openSync(held, 'wx', 0o600);
        try {
            assert.equal(giveListBeside(fd, list!), true);
            assert.equal(stateOf(held).listed, true);
        } finally {
            fs.closeSync(fd);
        }
        // A database whose list goes no further than its mode.
        const plain = path.join(directory, 'plain.db');
        makeDatabase(plain);
        assert.equal(listForBeside(fs, { path: plain, ...fs.statSync(plain, { bigint: true }) }), null);
    });

    it('holds the names for a copy in the folder, with what it hands down, where the database\'s list is not set on them, and says so', async (t) => {
        const directory = scratch(t);
        // The folder hands down an entry that refuses nobody reading.
        if (darwin) execFileSync('/bin/chmod', ['+a', 'user:nobody deny read,file_inherit', directory]);
        else execFileSync('setfacl', ['-d', '-m', `u:${nobody}:---`, directory]);
        const target = path.join(directory, 'target.db');
        makeLarge(target, 0x61);
        fs.chmodSync(target, 0o644);
        assert.equal(stateOf(target).nobodyReads, false, 'the database has what the folder hands down');
        const snapshot = path.join(fs.mkdtempSync(path.join(directory, 'snapshot-')), 'snapshot.db');
        makeLarge(snapshot, 0x6e);
        const said: string[] = [];
        const before = { use: accessEntryTools.use, log: runtime!.runtimeWriteLock.log };
        // The list is read, and not set on a file.
        const tools = (darwin ? macStoredListTools : linuxTools)!;
        accessEntryTools.use = { ...tools, write: () => false };
        runtime!.runtimeWriteLock.log = message => { said.push(message); };
        const stop = watch(`${target}-journal`);
        let states: Array<{ size: number; mode: number; nobodyReads: boolean }>;
        try {
            const { dev, ino } = fs.statSync(target, { bigint: true });
            await routes.here(() => writeInto(snapshot, target, { dev, ino }, () => () => undefined, () => undefined, () => undefined));
        } finally {
            states = await stop();
            accessEntryTools.use = before.use;
            runtime!.runtimeWriteLock.log = before.log;
        }
        assert.ok(states.some(state => state.size > 0), 'seen while the copy wrote it');
        assert.deepEqual(states.filter(state => state.nobodyReads), [], 'what the folder hands down holds');
        assert.ok(said.some(message => message.includes('not the database\'s access list')), 'said');
    });

    it('holds the names for a copy in the folder where the programs are turned off, and says so once', async (t) => {
        const directory = scratch(t);
        if (darwin) execFileSync('/bin/chmod', ['+a', 'user:nobody deny read,file_inherit', directory]);
        else execFileSync('setfacl', ['-d', '-m', `u:${nobody}:---`, directory]);
        const file = path.join(directory, 'off.db');
        makeDatabase(file);
        const said: string[] = [];
        const before = { use: accessEntryTools.use, log: runtime!.runtimeWriteLock.log, said: besideListUnread.said };
        accessEntryTools.use = null;
        runtime!.runtimeWriteLock.log = message => { said.push(message); };
        besideListUnread.said = false;
        try {
            for (let hold = 0; hold < 2; hold++) {
                const held = holdBesideNames(file, fs.statSync(file, { bigint: true }));
                try {
                    assert.equal(letsNobodyRead(darwin
                        ? execFileSync('/bin/ls', ['-led', `${file}-journal`], { encoding: 'utf8' }).split('\n').slice(1).join('\n')
                        : execFileSync('getfacl', ['-cpn', `${file}-journal`], { encoding: 'utf8' }), 0o644), false, 'what the folder hands down');
                } finally {
                    held.letGo();
                }
            }
        } finally {
            accessEntryTools.use = before.use;
            runtime!.runtimeWriteLock.log = before.log;
            besideListUnread.said = before.said;
        }
        assert.equal(said.filter(message => message.includes('could not be read')).length, 1, 'said once');
    });

    it('passes the name of a file made without the database\'s list to the host once per answer', () => {
        const worker = new NativeWorkerProcess(binary!, path.join(root, 'natives', 'native-worker.js'));
        const named: string[] = [];
        worker.onListMissed = name => { named.push(name); };
        const answer = (message: unknown): void => (worker as unknown as { handleMessage(message: unknown): void }).handleMessage(message);
        answer({ id: 7, result: null });
        answer({ id: 8, result: null, listMissed: '/folder/d.db-journal' });
        answer({ id: 9, error: 'failed', listMissed: '/folder/d.db-wal' });
        assert.deepEqual(named, ['/folder/d.db-journal', '/folder/d.db-wal']);
    });

    it('passes what a file made without the database\'s group or with what its folder hands down has instead to the host once per answer', () => {
        const worker = new NativeWorkerProcess(binary!, path.join(root, 'natives', 'native-worker.js'));
        const said: string[] = [];
        worker.onRightsMissed = text => { said.push(text); };
        const answer = (message: unknown): void => (worker as unknown as { handleMessage(message: unknown): void }).handleMessage(message);
        answer({ id: 7, result: null });
        answer({ id: 8, result: null, rightsMissed: '/folder/d.db-journal\tgives its group nothing: it could not be given the database\'s group' });
        answer({ id: 9, error: 'failed', rightsMissed: 'no tab' });
        assert.deepEqual(said, ['/folder/d.db-journal\tgives its group nothing: it could not be given the database\'s group']);
    });
});
