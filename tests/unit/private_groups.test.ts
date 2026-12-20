import './vscode_mock_setup';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { plainPrivateGroups, PRIVATE_GROUPS_MOST, privateGroupAccounts, privateGroupsForRuntime } from '../../src/folderAccess';
import { besideEntryGrants, besideLets } from '../../src/posixAccessEntries';
import { writeDatabase } from './helpers/rollback-journal';
import { identity, noRuntime, posixOnly, runtime, standIn, withRuntime, withScratch } from './helpers/save-lock';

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

/** An fs that answers the account files from `files`, and a user database whose records are `membership`. */
function systemOf(files: Files, membership: string[] = []): Pick<typeof fs, 'readFileSync' | 'readdirSync'> {
    return {
        readFileSync: ((file: string) => (file in files ? files[file] : notThere(file))) as unknown as typeof fs.readFileSync,
        readdirSync: ((folder: string) => (folder === '/run/userdb' && membership.length ? membership : notThere(folder))) as unknown as typeof fs.readdirSync
    };
}

describe('the accounts whose group is theirs alone', () => {
    const base: Files = {
        '/etc/passwd': 'alice:x:1001:1001::/home/alice:/bin/sh\nbob:x:1002:1002::/home/bob:/bin/sh\n',
        '/etc/group': 'alice:x:1001:\nbob:x:1002:\nteam:x:2001:alice,bob\n',
        [filesOnly]: 'passwd: files\ngroup: files\n'
    };
    it('are each account with a group of its id and name that no other account is in', () => {
        assert.deepEqual(privateGroupAccounts(systemOf(base), 'linux'), [1001, 1002]);
        // An account listed in its own group counts as alone in it.
        assert.deepEqual(privateGroupAccounts(systemOf({ ...base, '/etc/group': 'alice:x:1001:alice\nbob:x:1002:\n' }), 'linux'), [1001, 1002]);
    });
    it('leave out an id whose group has another member, has no group, has another name, or is another account\'s primary group', () => {
        assert.deepEqual(privateGroupAccounts(systemOf({ ...base, '/etc/group': 'alice:x:1001:bob\nbob:x:1002:\n' }), 'linux'), [1002], 'a second member');
        assert.deepEqual(privateGroupAccounts(systemOf({ ...base, '/etc/group': 'bob:x:1002:\n' }), 'linux'), [1002], 'no group of that number');
        assert.deepEqual(privateGroupAccounts(systemOf({ ...base, '/etc/group': 'devs:x:1001:\nbob:x:1002:\n' }), 'linux'), [1002], 'a group of that number with another name');
        assert.deepEqual(privateGroupAccounts(systemOf({ ...base, '/etc/group': 'alice:x:1001:\nalice:x:1001:carol\nbob:x:1002:\n' }), 'linux'), [1002], 'a second line of that number with a member');
        assert.deepEqual(privateGroupAccounts(systemOf({ ...base, '/etc/passwd': `${base['/etc/passwd']}carol:x:1003:1001::/:/bin/sh\n` }), 'linux'), [1002], 'another account\'s primary group');
    });
    it('are none where the account files do not say everything, and off Linux', () => {
        assert.deepEqual(privateGroupAccounts(systemOf({ ...base, [filesOnly]: 'passwd: files ldap\ngroup: files\n' }), 'linux'), [], 'another source of accounts');
        assert.deepEqual(privateGroupAccounts(systemOf({ ...base, [filesOnly]: 'passwd: files\ngroup: files sss\n' }), 'linux'), [], 'another source of groups');
        assert.deepEqual(privateGroupAccounts(systemOf(base, ['alice.membership']), 'linux'), [], 'the user database adds members');
        assert.deepEqual(privateGroupAccounts(systemOf({ ...base, '/etc/group': `${base['/etc/group']}+:::\n` }), 'linux'), [], 'a line that brings in another source');
        assert.deepEqual(privateGroupAccounts(systemOf({ [filesOnly]: base[filesOnly] }), 'linux'), [], 'files that cannot be read');
        assert.deepEqual(privateGroupAccounts(systemOf(base), 'darwin'), []);
    });
    it('reach the runtime as a plain array of whole numbers, and none past the most it takes, which is said once', (t) => {
        const said: string[] = [];
        t.mock.method(console, 'warn', (line: string) => { said.push(line); });
        for (const given of [[1001, 1002], new Set([1001, 1002]), new Uint32Array([1001, 1002])]) {
            const plain = plainPrivateGroups(given);
            assert.deepEqual(plain, [1001, 1002]);
            assert.ok(Array.isArray(plain) && !ArrayBuffer.isView(plain) && Object.getPrototypeOf(plain) === Array.prototype);
        }
        for (const given of [[1001, , 1002], [1.5], [-1], [2 ** 32], ['1001'], [1001n], new BigUint64Array([1n]), new DataView(new ArrayBuffer(4)), undefined, '1001', { 0: 1001, length: 1 }]) {
            assert.deepEqual(plainPrivateGroups(given), [], String(given));
        }
        const many = Array.from({ length: PRIVATE_GROUPS_MOST }, (_, index) => index);
        assert.equal(plainPrivateGroups(many).length, PRIVATE_GROUPS_MOST);
        assert.equal(said.length, 0);
        assert.deepEqual(plainPrivateGroups([...many, PRIVATE_GROUPS_MOST]), []);
        assert.deepEqual(plainPrivateGroups(new Set([...many, PRIVATE_GROUPS_MOST])), []);
        assert.equal(said.length, 1, 'said once');
        assert.match(said[0], /More than 4096 accounts have a group of their own/);
    });
});


describe('a lock the runtime takes', { skip: posixOnly || noRuntime }, () => {
    it('is asked with the accounts whose group is theirs alone on Linux, as a plain array of numbers, and without them elsewhere', async () => {
        await withScratch(async (directory) => {
            const database = path.join(directory, 'a.db');
            writeDatabase(database);
            const requests = path.join(directory, 'requests');
            const stub = standIn(path.join(directory, 'runtime'), `tee -a '${requests}' | "$REAL" "$@"`);
            const lock = await withRuntime(() => runtime!.lockThroughRuntime(database, identity(database), 'changed'), stub);
            await (lock as { release?: () => unknown } | undefined)?.release?.();
            const asked = fs.readFileSync(requests, 'utf8').split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line) as Record<string, unknown>).find(each => 'library' in each);
            assert.ok(asked, 'the lock was asked for');
            if (process.platform === 'linux') {
                assert.ok(Array.isArray(asked.privateGroups));
                assert.deepEqual(asked.privateGroups, privateGroupsForRuntime(fs));
            } else {
                assert.equal('privateGroups' in asked, false);
            }
        });
    });
});

describe('the entries of a file beside a database without a list, by the rights ls prints (macOS)', () => {
    it('stay the entry, whoever they name, where ls prints no right, a word it does not print for a file, or a right to change the list or the owner', () => {
        for (const entry of [
            'user:nobody allow', 'user:nobody inherited allow', 'user:nobody allow limit_inherit', 'user:nobody allow frobnicate', 'user:nobody allow synchronize',
            'user:nobody allow write,frobnicate', 'user:nobody allow write,writesecurity', 'user:nobody allow chown',
            'group:staff allow write,delete_child', 'group:staff allow write,add_file', 'group:everyone allow writesecurity'
        ]) {
            const [granted] = besideEntryGrants([entry]);
            assert.ok(granted && 'entry' in granted && granted.beyond === true, entry);
        }
    });
    it('name the file\'s owner, this account and root as an account whatever rights they print', { skip: process.platform !== 'darwin' ? 'macOS' : false }, () => {
        const me = process.geteuid!();
        const myName = require('node:os').userInfo().username as string;
        assert.deepEqual(besideEntryGrants(['user:daemon allow write,chown'], 1), [{ uid: 1 }], 'the file\'s owner');
        assert.deepEqual(besideEntryGrants(['user:daemon inherited allow'], 1), [{ uid: 1 }], 'the file\'s owner, no right printed');
        assert.deepEqual(besideEntryGrants([`user:${myName} allow write,writesecurity`]), [{ uid: me }], 'this account');
        assert.deepEqual(besideEntryGrants(['user:root allow write,frobnicate']), [{ uid: 0 }], 'root');
        assert.deepEqual(besideEntryGrants(['user:root allow read']), [], 'root, reading only');
        // Another account than the file's owner.
        assert.deepEqual(besideEntryGrants(['user:daemon allow write,chown'], 2), [{ entry: 'user:daemon', beyond: true }]);
    });
    it('let in, where they stay the entry, only beside a database every account may write', { skip: process.platform !== 'darwin' ? 'macOS' : false }, async () => {
        await withScratch(async (directory) => {
            const database = path.join(directory, 'a.db');
            writeDatabase(database);
            const entries = ['user:daemon allow', 'user:daemon allow frobnicate', 'user:daemon allow write,frobnicate', 'group:staff allow write,writesecurity'];
            for (const [mode, admitted] of [[0o664, false], [0o666, true]] as const) {
                fs.chmodSync(database, mode);
                const lets = besideLets(database, fs.statSync(database), 'darwin');
                for (const entry of entries) {
                    const [who] = besideEntryGrants([entry]);
                    assert.equal(lets(who, process.geteuid!(), process.getegid!()), admitted, `${entry}, mode ${mode.toString(8)}`);
                }
            }
        });
    });
    // An account's name is placed by /usr/bin/id (macAccountOf), which Linux has as macOS has.
    it('name an account where they hold only rights that change the file', { skip: fs.existsSync('/usr/bin/id') ? false : 'no /usr/bin/id' }, () => {
        const [account] = besideEntryGrants(['user:root allow write,append']);
        assert.deepEqual(account, { uid: 0 });
    });
    it('name a group or every account where they hold only rights that change the file, and nothing where they hold none', () => {
        assert.deepEqual(besideEntryGrants(['group:staff allow write,append,delete,writeattr,writeextattr']), [{ entry: 'group:staff' }]);
        assert.deepEqual(besideEntryGrants(['group:everyone allow append']), [{ everyone: true }]);
        assert.deepEqual(besideEntryGrants(['user:nobody allow read,readattr,readextattr,readsecurity,execute', 'user:nobody deny write', 'user:nobody allow write,only_inherit']), []);
    });
});

describe('the group of a file beside a database (Linux)', { skip: process.platform !== 'linux' ? 'Linux' : false }, () => {
    it('is admitted only where it is the file\'s own group, has its owner\'s id, is that owner\'s alone, and that owner may change the database', async (t) => {
        await withScratch(async (directory) => {
            const me = process.getuid!();
            const database = path.join(directory, 'a.db');
            writeDatabase(database);
            fs.chmodSync(database, 0o664);
            const stats = fs.statSync(database);
            const [other, friend] = [me + 7, me + 8];
            const files: Files = {
                '/etc/passwd': `other:x:${other}:${other}::/:/bin/sh\nfriend:x:${friend}:${friend}::/:/bin/sh\n`,
                '/etc/group': `other:x:${other}:\nfriend:x:${friend}:\ndb:x:${stats.gid}:other\n`,
                [filesOnly]: 'passwd: files\ngroup: files\n'
            };
            readingAccountFiles(t, files);
            // That account is in the database's group, which may write it.
            assert.equal(besideLets(database, stats, 'linux')({ gid: other }, other, other), true);
            assert.equal(besideLets(database, stats, 'linux')({ gid: other }, friend, other), false, 'its group has another id than its owner');
            assert.equal(besideLets(database, stats, 'linux')({ gid: other }, other, friend), false, 'an entry naming the group on a file of another group');
            assert.equal(besideLets(database, stats, 'linux')({ gid: friend }, friend, friend), false, 'its owner may not change the database');
            fs.chmodSync(database, 0o644);
            assert.equal(besideLets(database, fs.statSync(database), 'linux')({ gid: other }, other, other), false, 'the database\'s group may not write it');
        });
    });
});
