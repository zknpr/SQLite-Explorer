import './vscode_mock_setup';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { groupMembership } from '../../src/folderAccess';
import { lockHere } from '../../src/pagedWritableSave';
import { writeDatabase } from './helpers/rollback-journal';
import { posixOnly, withScratch } from './helpers/save-lock';

// Each row of these tables is one case: whether a lock taken in this process
// uses the journal beside the database, or refuses it. A table is compared
// whole, so a run shows every row that differs.

type Files = Record<string, string>;
const notThere = (file: string): never => { throw Object.assign(new Error(`ENOENT: no such file or directory, open '${file}'`), { code: 'ENOENT' }); };
// The modules mocked here, as the code under test requires them (an `import * as` binding is a copy).
const nodeFs = require('node:fs') as typeof fs;
const filesOnly = '/etc/nsswitch.conf';

/** Has this process read the account files from `files`, and anything else as it is. */
function readingAccountFiles(t: TestContext, files: Files): void {
    const read = nodeFs.readFileSync;
    const list = nodeFs.readdirSync;
    t.mock.method(nodeFs, 'readFileSync', ((file: fs.PathOrFileDescriptor, ...rest: unknown[]) =>
        typeof file === 'string' && file.startsWith('/etc/') ? (file in files ? files[file] : notThere(file)) : (read as (...given: unknown[]) => unknown)(file, ...rest)) as unknown as typeof fs.readFileSync);
    t.mock.method(nodeFs, 'readdirSync', ((folder: fs.PathLike, ...rest: unknown[]) =>
        typeof folder === 'string' && folder.includes('userdb') ? notThere(folder) : (list as (...given: unknown[]) => unknown)(folder, ...rest)) as unknown as typeof fs.readdirSync);
}

const nodeChild = require('node:child_process') as typeof childProcess;
const refusal = (name: string): string => `SQLite Explorer does not use '${name}', which SQLite would take as part of the database: it can be changed by accounts that cannot change the database. Give it the same permissions as the database and none inherited from its folder (or ask its owner to), or use Save As to a folder only you can change.`;

/** 'used' where a lock in this process takes the database beside its journal, 'refused' where that journal refuses it. */
async function outcome(database: string): Promise<string> {
    try {
        await lockHere(database).release();
        return 'used';
    } catch (error) {
        return (error as Error).message === refusal(`${database}-journal`) ? 'refused' : `failed: ${(error as Error).message}`;
    }
}

/** A journal of 512 zero bytes beside `database`, of mode `mode`, with no list. */
function journalBeside(database: string, mode: number): string {
    const name = `${database}-journal`;
    fs.rmSync(name, { force: true });
    fs.writeFileSync(name, Buffer.alloc(512));
    fs.chmodSync(name, mode);
    return name;
}

describe('a journal beside a database without a list, by the entries of its list (macOS)', { skip: process.platform !== 'darwin' ? 'macOS' : false }, () => {
    it('is used where an entry names the database\'s group that may write it, or an account it admits, or the file\'s owner, this account or root; and refused where an entry lets its list or owner be changed, or ls prints no right or a word it does not print for a file', async (t) => {
        await withScratch(async (directory) => {
            t.mock.method(console, 'warn', () => {});
            const me = os.userInfo().username;
            const group = childProcess.execFileSync('/usr/bin/id', ['-gn'], { encoding: 'utf8' }).trim();
            const other = group === 'wheel' ? 'admin' : 'wheel';
            const egid = process.getegid!();
            const state: { member: boolean; gidUnknown: boolean; ls?: (line: string) => string } = { member: true, gidUnknown: false };
            // daemon (1), which every Mac has: its membership in the database's group is given here.
            const has = groupMembership.has.bind(groupMembership);
            t.mock.method(groupMembership, 'has', (uid: number, gid: number) => (uid === 1 ? gid === egid && state.member : has(uid, gid)));
            const named = (groupMembership as { gidNamed?: (name: string) => number | undefined }).gidNamed;
            if (typeof named === 'function') t.mock.method(groupMembership as { gidNamed: (name: string) => number | undefined }, 'gidNamed', (name: string) => (state.gidUnknown ? undefined : named.call(groupMembership, name)));
            // What ls prints of the entry for daemon, where a row changes it.
            const spawnSync = nodeChild.spawnSync;
            t.mock.method(nodeChild, 'spawnSync', ((file: string, ...rest: unknown[]) => {
                const result = (spawnSync as (...given: unknown[]) => ReturnType<typeof childProcess.spawnSync>)(file, ...rest);
                if (file !== '/bin/ls' || !state.ls || typeof result.stdout !== 'string') return result;
                return { ...result, stdout: result.stdout.split('\n').map(line => (/ user:daemon /.test(line) ? state.ls!(line) : line)).join('\n') };
            }) as typeof childProcess.spawnSync);
            const database = path.join(directory, 'a.db');
            writeDatabase(database);
            fs.chownSync(database, -1, egid);
            const rows: Array<{ label: string; expected: 'used' | 'refused'; mode: number; entries: string[]; member?: boolean; gidUnknown?: boolean; listed?: boolean; ls?: (line: string) => string }> = [
                { label: 'its group, the database 0664', expected: 'used', mode: 0o664, entries: [`group:${group} allow write,append`] },
                { label: 'its group, the database 0644', expected: 'refused', mode: 0o644, entries: [`group:${group} allow write,append`] },
                { label: 'another group', expected: 'refused', mode: 0o664, entries: [`group:${other} allow write,append`] },
                { label: 'its group, beside a database with a list', expected: 'refused', mode: 0o664, entries: [`group:${group} allow write,append`], listed: true },
                { label: 'its group, which the membership API does not place', expected: 'refused', mode: 0o664, entries: [`group:${group} allow write,append`], gidUnknown: true },
                { label: 'an account in its group', expected: 'used', mode: 0o664, entries: ['user:daemon allow write,append'] },
                { label: 'an account not in its group', expected: 'refused', mode: 0o664, entries: ['user:daemon allow write,append'], member: false },
                { label: 'an account in its group, the database 0644', expected: 'refused', mode: 0o644, entries: ['user:daemon allow write,append'] },
                { label: 'no right printed (delete_child), the database 0664', expected: 'refused', mode: 0o664, entries: ['user:daemon allow delete_child'] },
                { label: 'no right printed (delete_child), the database 0666', expected: 'used', mode: 0o666, entries: ['user:daemon allow delete_child'] },
                { label: 'writesecurity, the database 0664', expected: 'refused', mode: 0o664, entries: ['user:daemon allow write,writesecurity'] },
                { label: 'writesecurity, the database 0666', expected: 'used', mode: 0o666, entries: ['user:daemon allow write,writesecurity'] },
                { label: 'chown, the database 0664', expected: 'refused', mode: 0o664, entries: ['user:daemon allow write,chown'] },
                { label: 'chown, the database 0666', expected: 'used', mode: 0o666, entries: ['user:daemon allow write,chown'] },
                { label: 'a word ls does not print, beside write, the database 0664', expected: 'refused', mode: 0o664, entries: ['user:daemon allow write'], ls: line => line.replace(/allow write$/, 'allow write,frobnicate') },
                { label: 'a word ls does not print, beside write, the database 0666', expected: 'used', mode: 0o666, entries: ['user:daemon allow write'], ls: line => line.replace(/allow write$/, 'allow write,frobnicate') },
                { label: 'a word ls does not print, alone, the database 0664', expected: 'refused', mode: 0o664, entries: ['user:daemon allow write'], ls: line => line.replace(/allow write$/, 'allow frobnicate') },
                { label: 'the file\'s owner, with writesecurity, the database 0644', expected: 'used', mode: 0o644, entries: [`user:${me} allow write,writesecurity`] },
                { label: 'the file\'s owner, no right printed, the database 0644', expected: 'used', mode: 0o644, entries: [`user:${me} allow delete_child`] },
                { label: 'root, with chown, the database 0644', expected: 'used', mode: 0o644, entries: ['user:root allow write,chown'] }
            ];
            const actual: Record<string, string> = {};
            const expected: Record<string, string> = {};
            for (const row of rows) {
                Object.assign(state, { member: row.member ?? true, gidUnknown: row.gidUnknown ?? false, ls: row.ls });
                childProcess.execFileSync('/bin/chmod', ['-N', database]);
                if (row.listed) childProcess.execFileSync('/bin/chmod', ['+a', 'user:daemon allow read', database]);
                fs.chmodSync(database, row.mode);
                const name = journalBeside(database, 0o644);
                for (const entry of row.entries) childProcess.execFileSync('/bin/chmod', ['+a', entry, name]);
                actual[row.label] = await outcome(database);
                expected[row.label] = row.expected;
            }
            assert.deepEqual(actual, expected);
        });
    });
});

// Linux: a group this account is in other than the one of its own id, for the database.
const team = process.platform === 'linux' ? process.getgroups!().find(gid => gid !== process.getuid!() && gid !== 0) : undefined;
const ownId = process.platform === 'linux' && process.getgroups!().includes(process.getuid!());

describe('a journal beside a database of another group, by its own group (Linux)', { skip: process.platform !== 'linux' ? 'Linux' : !ownId || team === undefined ? 'this account is not in a group of its own id and another group' : false }, () => {
    it('is used where its group has its owner\'s id and is that owner\'s alone by the account files, and refused where those files do not say so', async (t) => {
        await withScratch(async (directory) => {
            t.mock.method(console, 'warn', () => {});
            const me = process.getuid!();
            const database = path.join(directory, 'a.db');
            writeDatabase(database);
            fs.chownSync(database, -1, team!);
            fs.chmodSync(database, 0o664);
            const files: Files = {
                '/etc/passwd': `me:x:${me}:${me}::/:/bin/sh\n`,
                '/etc/group': `me:x:${me}:\nteam:x:${team}:me\n`,
                [filesOnly]: 'passwd: files\ngroup: files\n'
            };
            // Ids clear of this account's and the team's.
            const many = Array.from({ length: 4096 }, (_, index) => Math.max(me, team!) + 100 + index);
            const rows: Array<{ label: string; expected: 'used' | 'refused'; files: Files; group?: number }> = [
                { label: 'its owner\'s own group', expected: 'used', files },
                { label: 'a second member', expected: 'refused', files: { ...files, '/etc/group': `me:x:${me}:friend\nteam:x:${team}:me\n` } },
                { label: 'another name', expected: 'refused', files: { ...files, '/etc/group': `mine:x:${me}:\nteam:x:${team}:me\n` } },
                { label: 'another account\'s primary group', expected: 'refused', files: { ...files, '/etc/passwd': `${files['/etc/passwd']}friend:x:${me + 1}:${me}::/:/bin/sh\n` } },
                { label: 'no account of that id', expected: 'refused', files: { ...files, '/etc/passwd': `friend:x:${me + 1}:${me + 1}::/:/bin/sh\n` } },
                { label: 'another source of groups', expected: 'refused', files: { ...files, [filesOnly]: 'passwd: files\ngroup: files ldap\n' } },
                { label: 'more groups of their own than the runtime takes', expected: 'refused', files: { ...files, '/etc/passwd': files['/etc/passwd'] + many.map(id => `a${id}:x:${id}:${id}::/:/bin/sh\n`).join(''), '/etc/group': files['/etc/group'] + many.map(id => `a${id}:x:${id}:\n`).join('') } },
                { label: 'the database\'s own group (control)', expected: 'used', files, group: team }
            ];
            const actual: Record<string, string> = {};
            const expected: Record<string, string> = {};
            for (const row of rows) {
                t.mock.restoreAll();
                t.mock.method(console, 'warn', () => {});
                readingAccountFiles(t, row.files);
                const name = journalBeside(database, 0o664);
                fs.chownSync(name, -1, row.group ?? me);
                actual[row.label] = await outcome(database);
                expected[row.label] = row.expected;
            }
            t.mock.restoreAll();
            assert.deepEqual(actual, expected);
        });
    });
});
