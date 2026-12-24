import './helpers/lock-runtime';
import assert from 'node:assert';
import childProcess, { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { othersCanRenameIn, writeDatabaseSnapshotAtomically } from '../../src/atomicDatabaseWrite';
import { othersMayWrite } from '../../src/folderAccess';
import { adoptRuntimeKnowledge, firstStartSettled, runtimeWriteLock, startRuntimeInBackground, stopRuntimeInBackground } from '../../src/runtimeWriteLock';
import { noRuntime, standIn, withRuntime } from './helpers/save-lock';
import { createDatabaseEngine } from '../../src/core/sqlite-db';
import { assertRenamersMayWrite, writePagedWritableOverlayToFile } from '../../src/pagedWritableSave';
import { fileCreationMask } from '../../src/pagedWritableSave';
import { nativeBinaryPathFor } from '../../src/nativeRuntime';
import { clearEntries, entriesForOther as sharedWith, handDownToOther as handDown, madeAsBefore, NO_REAL_ENTRIES, onDiskImage, onMadeBare, OTHER_ACCOUNT as other, shareWithOther as share } from './helpers/access-entries';
import { accessEntryTools, entriesUnknown, nfs4Lists, exportAllowsNotKept, readTwice, exportEntriesUnseen, linuxTools, folderHasOnlyItsMode, foldersOthersMayChange, handedDownEntries, handsDownAsItsFolder, keepAccessEntries, keepAccessEntriesQuietly, dropEntriesQuietly, macStoredListTools, plainEntriesOnly, type AccessEntryFile, type AccessEntryTools, letsInMoreThan, withoutEntries, handsDownMoreThan, volumeKinds, type VolumeKind, besideWriters, databaseLets, mayChangeFile, renamersOnTheWay } from '../../src/posixAccessEntries';

async function withScratchDirectory(run: (directory: string) => Promise<void>): Promise<void> {
  // Spelled as a save resolves it (fs.realpath.native): on Windows the temporary folder's path can differ in the case of its letters.
  const directory = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'sqlite-explorer-access-entries-')));
  try {
    await run(directory);
  } finally {
    clearEntries(directory);
    await fs.promises.rm(directory, { recursive: true, force: true });
  }
}

// What a save uses is put back after each test: the other test files in this process's place run in their own.
let before: AccessEntryTools | null | undefined;
beforeEach(() => { before = accessEntryTools.use; });
afterEach(() => { accessEntryTools.use = before; accessEntryTools.storedLists = undefined; });

describe('the access-control entries of a file that a save replaces, with the programs modelled', () => {
  /** Programs that answer from, and write to, a table of entries by path. */
  const model = (
    entries: Record<string, string[] | undefined>,
    options: { byDescriptor: boolean; refuse?: (entries: readonly string[]) => boolean; pathOf?: (fd: number) => string; printed?: (entries: readonly string[]) => string[] }
  ): AccessEntryTools & { written: string[][]; reads: string[][] } => {
    const written: string[][] = [];
    const reads: string[][] = [];
    return {
      written,
      reads,
      readsByDescriptor: options.byDescriptor,
      read(files) {
        reads.push(files.map((file) => file.path));
        const answer = files.map((file) => entries[file.path]);
        return answer.every((list) => list !== undefined) ? (answer as string[][]).map((list) => [...list]) : undefined;
      },
      write(fd, given) {
        written.push([...given]);
        if (options.refuse?.(given)) return false;
        entries[options.pathOf?.(fd) ?? 'snapshot'] = options.printed ? options.printed(given) : [...given];
        return true;
      }
    };
  };
  /** A target and a snapshot as real files, so that the target can be opened and compared. */
  const files = async (directory: string): Promise<{ target: { path: string; dev: bigint; ino: bigint }; snapshot: AccessEntryFile; close: () => void }> => {
    const targetPath = path.join(directory, 'database.db');
    const snapshotPath = path.join(directory, 'snapshot.db');
    await fs.promises.writeFile(targetPath, 'old');
    await fs.promises.writeFile(snapshotPath, 'new');
    const fd = fs.openSync(snapshotPath, 'r+');
    const stats = fs.statSync(targetPath, { bigint: true });
    return { target: { path: targetPath, dev: stats.dev, ino: stats.ino }, snapshot: { fd, path: 'snapshot' }, close: () => fs.closeSync(fd) };
  };
  const keep = (
    tools: AccessEntryTools,
    given: { target: { path: string; dev: bigint; ino: bigint }; snapshot: AccessEntryFile },
    forged = false
  ): string[] => {
    accessEntryTools.use = tools;
    const log: string[] = [];
    keepAccessEntries(fs, given.target, given.snapshot, () => forged, (message) => { log.push(message); });
    return log;
  };
  const unseen = 'The access-control entries of the database could not be looked at, so its new file has what its folder gives.';
  const notKept = "Access-control entries that let accounts in were not kept on the database's new file.";
  const lost = notKept;
  const refusalLost = "An access-control entry that refuses was not kept on the database's new file: this Mac's programs cannot write its id or its rights back.";

  for (const byDescriptor of [true, false]) {
    const how = byDescriptor ? 'read through descriptors' : 'read by name';

    it(`sets nothing when the new file has what the old one has (${how})`, async () => {
      await withScratchDirectory(async (directory) => {
        const given = await files(directory);
        const tools = model({ [given.target.path]: ['a', 'b'], snapshot: ['a', 'b'] }, { byDescriptor });
        assert.deepStrictEqual(keep(tools, given, true), []);
        assert.deepStrictEqual(tools.written, []);
        // One look at both.
        assert.deepStrictEqual(tools.reads, [[given.target.path, 'snapshot']]);
        given.close();
      });
    });

    it(`removes what the folder handed the new file when the old one has none (${how})`, async () => {
      await withScratchDirectory(async (directory) => {
        const given = await files(directory);
        const entries: Record<string, string[]> = { [given.target.path]: [], snapshot: ['everyone allow read'] };
        const tools = model(entries, { byDescriptor });
        // Removing is done wherever the old file's entries were read from: it can only narrow.
        assert.deepStrictEqual(keep(tools, given, true), []);
        assert.deepStrictEqual(tools.written, [[]]);
        assert.deepStrictEqual(entries.snapshot, []);
        given.close();
      });
    });

    it(`says so, and saves, when there is no answer about the entries (${how})`, async () => {
      await withScratchDirectory(async (directory) => {
        const given = await files(directory);
        const tools = model({ [given.target.path]: undefined, snapshot: [] }, { byDescriptor });
        assert.deepStrictEqual(keep(tools, given), [unseen]);
        assert.deepStrictEqual(tools.written, []);
        given.close();
      });
    });

    it(`fails the save when the new file does not end up with what was asked (${how})`, async () => {
      await withScratchDirectory(async (directory) => {
        const given = await files(directory);
        for (const refuse of [() => true, undefined]) {
          const entries: Record<string, string[]> = { [given.target.path]: [], snapshot: ['everyone allow read'] };
          const tools = model(entries, { byDescriptor, refuse });
          // Accepted by the program, and not there afterwards: what is read back decides.
          if (!refuse) tools.write = (_fd, wanted) => { tools.written.push([...wanted]); return true; };
          assert.throws(() => keep(tools, given), /could not be given the access-control entries of the one it replaces/);
        }
        given.close();
      });
    });
  }

  it('gives a save whose old file\'s entries are read and cannot be set the mode an export takes, which lets in no account an entry kept out', async () => {
    const before = accessEntryTools.use;
    // Accounts and groups other than this process's own: a CI runner's account can be 1001, and it is in group 4.
    const mine = [process.getuid?.() ?? -1, process.getgid?.() ?? -1, ...(process.getgroups?.() ?? [])];
    const other = (id: number): number => { let free = id; while (mine.includes(free)) free += 1000; return free; };
    const [first, second, third, group, secondGroup] = [other(1001), other(1002), other(1003), other(4), other(2001)];
    try {
      await withScratchDirectory(async (directory) => {
        const given = await files(directory);
        const listed = () => ({ [given.target.path]: ['user::rw-', `user:${first}:---`, 'group::r--', 'mask::r--', 'other::r--'], snapshot: ['user::rw-', 'group::r--', 'other::r--'] });
        // Linux's rule: an account in a group that an entry names gets what that entry gives.
        accessEntryTools.use = { ...model(listed(), { byDescriptor: true, refuse: () => true }), anyGroupAllows: true };
        const log: string[] = [];
        const left = keepAccessEntries(fs, given.target, given.snapshot, () => false, (message) => { log.push(message); });
        assert.ok(typeof left === 'object' && left !== null, String(left));
        // That account had nothing; other accounts, which it is among, get no more than that.
        assert.strictEqual(left.other, 0);
        assert.ok(left.group === 0 || left.group === 4, String(left.group));
        assert.deepStrictEqual(log, []);
        // An entry only the new file has (its folder's) is held to what the old file gave everyone, by the mask.
        accessEntryTools.use = { ...model({ [given.target.path]: ['user::rw-', 'group::r--', 'other::---'], snapshot: ['user::rw-', `user:${second}:rwx`, 'group::r--', 'mask::rwx', 'other::---'] }, { byDescriptor: true, refuse: () => true }), anyGroupAllows: true };
        const quiet: string[] = [];
        assert.strictEqual(keepAccessEntries(fs, given.target, given.snapshot, () => false, (message) => { quiet.push(message); }), 0);
        assert.deepStrictEqual(quiet, []);
        // The folder's entry names an account the old file refused, or one that may be in a group the old file refused:
        // the mask lets none of the new file's entries give more than the least the old file gave.
        for (const [old, made] of [
          [['user::rw-', `user:${first}:---`, 'group::r--', 'mask::r--', 'other::r--'], ['user::rw-', `user:${first}:rwx`, 'group::r--', 'mask::rwx', 'other::r--']],
          [['user::rw-', 'group::r--', `group:${group}:---`, 'mask::r--', 'other::r--'], ['user::rw-', `user:${third}:rw-`, 'group::r--', 'mask::rw-', 'other::r--']],
          [['user::rw-', 'group::r--', 'other::r--'], ['user::rw-', `group:${secondGroup}:rw-`, 'group::r--', 'mask::rw-', 'other::r--']]
        ]) {
          accessEntryTools.use = { ...model({ [given.target.path]: old, snapshot: made }, { byDescriptor: true, refuse: () => true }), anyGroupAllows: true };
          const answer = keepAccessEntries(fs, given.target, given.snapshot, () => false, () => {});
          const groupBits = typeof answer === 'number' ? answer : answer?.group;
          assert.ok(groupBits !== undefined && (groupBits & ~[...old.filter((entry) => /^(user:\d|group:|other:)/.test(entry))].reduce((least, entry) => least & ((entry.at(-3) === 'r' ? 4 : 0) | (entry.at(-2) === 'w' ? 2 : 0) | (entry.at(-1) === 'x' ? 1 : 0)), 7)) === 0, JSON.stringify({ old, made, answer }));
        }
        // The control: programs without Linux's rule fail the save, as before.
        accessEntryTools.use = model(listed(), { byDescriptor: true, refuse: () => true });
        assert.throws(() => keepAccessEntries(fs, given.target, given.snapshot, () => false, () => {}), /could not be given the access-control entries of the one it replaces/);
        given.close();
      });
    } finally {
      accessEntryTools.use = before;
    }
  });

  it('takes a list a file server stores in its own form where it lets no account do more than the old file\'s, and only on such a volume', async () => {
    const kindOf = volumeKinds.of;
    // A stored entry: its id, its kind (1 allows, 2 refuses) and its rights, as the stored-list programs print it.
    const stored = (id: string, kind: 1 | 2, rights: number): string => id.padStart(32, '0') + kind.toString(16).padStart(2, '0') + '000000'
      + [rights & 0xff, (rights >>> 8) & 0xff, (rights >>> 16) & 0xff, rights >>> 24].map((byte) => byte.toString(16).padStart(2, '0')).join('');
    const [allowA, allowB, refuseC] = [stored('a1', 1, 0x2), stored('b2', 1, 0x6), stored('c3', 2, 0x2)];
    try {
      await withScratchDirectory(async (directory) => {
        const given = await files(directory);
        for (const [back, local, taken] of [
          // Refusals first, an allow left out, rights narrowed.
          [[refuseC, allowA], false, true],
          [[refuseC, allowA, stored('b2', 1, 0x2)], false, true],
          // The control: the same on a volume the system marks local fails the save, as before.
          [[refuseC, allowA], true, false],
          // More: an allow not asked for, wider rights, a refusal left out, an allow before a refusal.
          [[refuseC, allowA, allowB, stored('d4', 1, 0x2)], false, false],
          [[refuseC, allowA, stored('b2', 1, 0xe)], false, false],
          [[allowA, allowB], false, false],
          [[allowA, refuseC, allowB], false, false]
        ] as const) {
          const entries: Record<string, string[]> = { [given.target.path]: [allowA, allowB, refuseC], snapshot: [] };
          accessEntryTools.use = model(entries, { byDescriptor: true, printed: () => [...back] });
          volumeKinds.of = () => ({ kind: local ? 'apfs' : 'smbfs', local });
          const log: string[] = [];
          const what = JSON.stringify({ back, local });
          if (taken) {
            keepAccessEntries(fs, given.target, given.snapshot, () => false, (message) => { log.push(message); });
            assert.deepStrictEqual(log, ["The database's new file keeps its access-control entries as its file server stores them, which let no account do more than the old file's."], what);
          } else {
            assert.throws(() => keepAccessEntries(fs, given.target, given.snapshot, () => false, (message) => { log.push(message); }), /could not be given the access-control entries of the one it replaces/, what);
          }
        }
        given.close();
      });
    } finally {
      volumeKinds.of = kindOf;
    }
  });

  it('gives the new file the old one\'s entries, in their order, when both are reached through descriptors', async () => {
    await withScratchDirectory(async (directory) => {
      const given = await files(directory);
      const entries: Record<string, string[]> = { [given.target.path]: ['user::rw-', 'user:1001:r--', 'group::---', 'mask::r--', 'other::---'], snapshot: ['user::rw-', 'group::---', 'other::---'] };
      const tools = model(entries, { byDescriptor: true });
      // A descriptor is the file, whatever `readCanBeForged` answers.
      assert.deepStrictEqual(keep(tools, given, true), []);
      assert.deepStrictEqual(tools.written, [entries[given.target.path]]);
      assert.deepStrictEqual(entries.snapshot, entries[given.target.path]);
      given.close();
    });
  });

  it('sets nothing where neither file has more than its mode stands for, whatever the modes are (Linux listing)', async () => {
    await withScratchDirectory(async (directory) => {
      const given = await files(directory);
      // Before the new file has the old one's mode, the three entries a mode stands for differ.
      const entries: Record<string, string[]> = { [given.target.path]: ['user::rw-', 'group::r--', 'other::---'], snapshot: ['user::rw-', 'group::---', 'other::---'] };
      const tools = model(entries, { byDescriptor: true });
      assert.deepStrictEqual(keep(tools, given), []);
      assert.deepStrictEqual(tools.written, []);
      // An entry the folder handed the new file is beyond its mode: the old file's whole listing is set.
      entries.snapshot = ['user::rw-', 'user:1001:r-x', 'group::---', 'mask::---', 'other::---'];
      assert.deepStrictEqual(keep(tools, given), []);
      assert.deepStrictEqual(tools.written, [entries[given.target.path]]);
      given.close();
    });
  });

  /** Entries in the order `getfacl` prints them: by kind, then by id. */
  const asGetfaclPrints = (entries: readonly string[]): string[] => {
    if (!entries.every((entry) => /^(user|group|mask|other):[0-9]*:[r-][w-][x-]$/.test(entry))) return [...entries];
    const rank = (entry: string): [number, bigint] => {
      const [kind, id] = entry.split(':');
      return [['user', 'group', 'mask', 'other'].indexOf(kind) * 2 + (id === '' ? 0 : 1), id === '' ? 0n : BigInt(id)];
    };
    return [...entries].sort((left, right) => {
      const [kindLeft, idLeft] = rank(left);
      const [kindRight, idRight] = rank(right);
      return kindLeft - kindRight || (idLeft < idRight ? -1 : idLeft > idRight ? 1 : 0);
    });
  };
  /** Files and folders as a test gives them: text (a folder's names one a line), `undefined` for one that is not there, `null` for one that cannot be read. */
  type Answers = Record<string, string | null | undefined>;
  const answer = (at: string, text: string | null | undefined): string => {
    if (typeof text === 'string') return text;
    const code = text === null ? 'EACCES' : 'ENOENT';
    throw Object.assign(new Error(`${code}: ${at}`), { code });
  };
  /** The names in a folder: for systemd's user-database folders those `answers` gives, or none there. */
  const userDatabaseFolders = ['/etc/userdb', '/run/userdb', '/run/host/userdb', '/usr/local/lib/userdb', '/usr/lib/userdb'];
  const folderNames = (answers: Answers): typeof fs.readdirSync => ((folder: string, ...rest: unknown[]) => {
    if (folder in answers) return answer(folder, answers[folder]).split('\n').filter((name) => name !== '');
    if (userDatabaseFolders.includes(folder)) answer(folder, undefined);
    return (fs.readdirSync as (...args: unknown[]) => unknown)(folder, ...rest);
  }) as typeof fs.readdirSync;
  /** The new file as one made by another account than the old one's owner (unless `owner` is false), with another group (unless `group` is false). */
  const madeByAnother = (snapshotFd: number, owner = true, group = true): typeof fs => ({
    ...fs,
    fstatSync: ((fd: number) => {
      const stats = fs.fstatSync(fd, { bigint: true });
      return fd === snapshotFd ? { ...stats, gid: group ? stats.gid + 1n : stats.gid, uid: owner ? stats.uid + 1n : stats.uid } : stats;
    }) as unknown as typeof fs.fstatSync
  } as typeof fs);

  it('gives the owning group\'s entry no more than others have on a new file of another group, and the old group and owner entries of their own (Linux listing)', async () => {
    await withScratchDirectory(async (directory) => {
      const given = await files(directory);
      const target = given.target.path;
      const { uid: oldUid, gid: oldGid } = fs.statSync(target, { bigint: true });
      const anotherGroup = madeByAnother(given.snapshot.fd);
      const keepIn = (
        files: typeof fs,
        entries: Record<string, string[]>,
        refuse?: (entries: readonly string[]) => boolean
      ): { written: string[][]; mask: unknown; log: string[] } => {
        const tools = model(entries, { byDescriptor: true, printed: asGetfaclPrints, refuse });
        accessEntryTools.use = tools;
        const log: string[] = [];
        const mask = keepAccessEntries(files, given.target, given.snapshot, () => false, (message) => { log.push(message); });
        return { written: tools.written, mask, log };
      };
      // Ids no runner has for its own.
      const named = `user:${oldUid + 7n}:`;
      const third = oldGid + 2n;
      const owner = `user:${oldUid}:`;
      const own = `group:${oldGid}:`;
      const plain = ['user::rw-', 'group::---', 'other::---'];
      const cases: Array<[string, string[], string[], string[][], number | undefined]> = [
        ['an entry of the old file\'s own',
          ['user::rw-', `${named}rw-`, 'group::rw-', 'mask::rw-', 'other::r--'], plain,
          [asGetfaclPrints(['user::rw-', `${owner}rw-`, `${named}rw-`, 'group::r--', `${own}rw-`, 'mask::rw-', 'other::r--'])], 6],
        ['the new file has that listing already',
          ['user::rw-', `${named}rw-`, 'group::rw-', 'mask::rw-', 'other::---'],
          asGetfaclPrints(['user::rw-', `${owner}rw-`, `${named}rw-`, 'group::---', `${own}rw-`, 'mask::rw-', 'other::---']),
          [], 6],
        ['an entry the folder handed the new file',
          ['user::rw-', 'group::rw-', 'other::---'],
          ['user::rw-', `${named}r-x`, 'group::r-x', 'mask::r-x', 'other::---'],
          [['user::rw-', `${owner}rw-`, 'group::---', `${own}rw-`, 'mask::rw-', 'other::---']], 6],
        ['no entry beyond either mode', ['user::rw-', 'group::rw-', 'other::---'], plain,
          [['user::rw-', `${owner}rw-`, 'group::---', `${own}rw-`, 'mask::rw-', 'other::---']], 6],
        ['the old group had less than others', ['user::rw-', 'group::---', 'other::r--'], plain,
          [['user::rw-', `${owner}rw-`, 'group::---', `${own}---`, 'mask::rw-', 'other::r--']], 6],
        // Entries that all allow nothing still need a mask that is not empty, or none of them applies.
        ['only others had anything', ['user::---', 'group::---', 'other::r--'], plain,
          [['user::---', `${owner}---`, 'group::---', `${own}---`, 'mask::r--', 'other::r--']], 4],
        ['an entry for the old group already', ['user::rw-', 'group::r--', `${own}-w-`, 'mask::rw-', 'other::---'], plain,
          [['user::rw-', `${owner}rw-`, 'group::---', `${own}rw-`, 'mask::rw-', 'other::---']], 6],
        ['entries of the old owner and group from an earlier save',
          ['user::rw-', `${owner}r--`, 'group::rw-', `${own}-w-`, 'mask::rw-', 'other::---'], plain,
          [['user::rw-', `${owner}rw-`, 'group::---', `${own}rw-`, 'mask::rw-', 'other::---']], 6],
        ['entries for other groups',
          ['user::rw-', 'group::r--', `group:${third}:---`, `group:${third + 1n}:rw-`, 'mask::rw-', 'other::r--'], plain,
          [['user::rw-', `${owner}rw-`, 'group::r--', `${own}r--`, `group:${third}:---`, `group:${third + 1n}:rw-`, 'mask::rw-', 'other::r--']], 6],
        // What the old mask left each entry is what the entry allows under the mask the owner's entry needs.
        ['a mask that limited the entries',
          ['user::rw-', `${named}rwx`, 'group::rw-', 'mask::r--', 'other::---'], plain,
          [asGetfaclPrints(['user::rw-', `${owner}rw-`, `${named}r--`, 'group::---', `${own}r--`, 'mask::rw-', 'other::---'])], 6],
        // An empty mask: the old file went by its mode, so its other entries are not woken.
        ['an empty mask',
          ['user::rw-', `${named}rw-`, 'group::r--', `group:${third}:---`, 'mask::---', 'other::r--'], plain,
          [['user::rw-', `${owner}rw-`, 'group::---', `${own}---`, 'mask::rw-', 'other::r--']], 6],
        // Control: the old group had what others have, and no entry names a group: nothing is set.
        ['the old group had what others have', ['user::rw-', 'group::r--', 'other::r--'], ['user::rw-', 'group::r--', 'other::r--'], [], undefined]
      ];
      for (const [about, old, fresh, written, mask] of cases) {
        assert.deepStrictEqual(keepIn(anotherGroup, { [target]: old, snapshot: fresh }), { written, mask, log: [] }, about);
      }
      // The old owner made the new file: no entry for him.
      assert.deepStrictEqual(
        keepIn(madeByAnother(given.snapshot.fd, false), { [target]: ['user::rw-', 'group::rw-', 'other::---'], snapshot: plain }),
        { written: [['user::rw-', 'group::---', `${own}rw-`, 'mask::rw-', 'other::---']], mask: 6, log: [] }
      );
      // A program that does not take the entries: what was set without them, and nothing said.
      const takesNoEntryForIt = (entries: readonly string[]): boolean => entries.some((entry) => entry.startsWith(own));
      assert.deepStrictEqual(
        keepIn(anotherGroup, { [target]: ['user::rw-', 'group::rw-', 'other::---'], snapshot: plain }, takesNoEntryForIt),
        { written: [['user::rw-', `${owner}rw-`, 'group::---', `${own}rw-`, 'mask::rw-', 'other::---']], mask: undefined, log: [] }
      );
      assert.deepStrictEqual(
        keepIn(anotherGroup, { [target]: ['user::rw-', `${named}rw-`, 'group::rw-', 'mask::rw-', 'other::r--'], snapshot: plain }, takesNoEntryForIt),
        {
          written: [
            asGetfaclPrints(['user::rw-', `${owner}rw-`, `${named}rw-`, 'group::r--', `${own}rw-`, 'mask::rw-', 'other::r--']),
            ['user::rw-', `${named}rw-`, 'group::r--', 'mask::rw-', 'other::r--']
          ],
          mask: 6,
          log: []
        }
      );
      // With the old file's group, its listing as it is.
      const old = ['user::rw-', `${named}rw-`, 'group::rw-', 'mask::rw-', 'other::r--'];
      assert.deepStrictEqual(keepIn(fs, { [target]: old, snapshot: plain }), { written: [old], mask: 6, log: [] });
      assert.deepStrictEqual(keepIn(fs, { [target]: ['user::rw-', 'group::rw-', 'other::---'], snapshot: plain }), { written: [], mask: undefined, log: [] });
      // A stored list (macOS) names no owning group, and these programs name no ids: as it is.
      const stored = ['flags:00000001', '0'.repeat(48)];
      assert.deepStrictEqual(keepIn(anotherGroup, { [target]: stored, snapshot: [] }), { written: [stored], mask: undefined, log: [] });
      given.close();
    });
  });

  it('gives the old owner an entry of his own on a new file of the old group where an entry for a group gives less than others (Linux listing)', async () => {
    await withScratchDirectory(async (directory) => {
      const given = await files(directory);
      const target = given.target.path;
      const { uid: oldUid } = fs.statSync(target, { bigint: true });
      const sameGroup = madeByAnother(given.snapshot.fd, true, false);
      const keepIn = (files: typeof fs, old: string[]): { written: string[][]; mask: unknown; log: string[] } => {
        const tools = model({ [target]: old, snapshot: ['user::rw-', 'group::---', 'other::---'] }, { byDescriptor: true, printed: asGetfaclPrints });
        accessEntryTools.use = tools;
        const log: string[] = [];
        const mask = keepAccessEntries(files, given.target, given.snapshot, () => false, (message) => { log.push(message); });
        return { written: tools.written, mask, log };
      };
      const owner = `user:${oldUid}:`;
      const third = `group:${fs.statSync(target).gid + 2}:`;
      const cases: Array<[string, string[], string[][], number | undefined]> = [
        ['the old group had less than others', ['user::rw-', 'group::---', 'other::r--'],
          [['user::rw-', `${owner}rw-`, 'group::---', 'mask::rw-', 'other::r--']], 6],
        ['another group had less than others', ['user::rw-', 'group::rw-', `${third}---`, 'mask::rw-', 'other::r--'],
          [asGetfaclPrints(['user::rw-', `${owner}rw-`, 'group::rw-', `${third}---`, 'mask::rw-', 'other::r--'])], 6],
        ['his entry from an earlier save', ['user::rw-', `${owner}r--`, 'group::---', 'mask::r--', 'other::r--'],
          [['user::rw-', `${owner}rw-`, 'group::---', 'mask::rw-', 'other::r--']], 6],
        // Controls: every group has what others have, or more; he still owns it.
        ['the old group had what others have', ['user::rw-', 'group::r--', 'other::r--'], [], undefined],
        ['the old group had more than others', ['user::rw-', 'group::rw-', 'other::---'], [], undefined]
      ];
      for (const [about, old, written, mask] of cases) {
        assert.deepStrictEqual(keepIn(sameGroup, old), { written, mask, log: [] }, about);
      }
      const shared = ['user::rw-', `user:${oldUid + 7n}:rw-`, 'group::rw-', 'mask::rw-', 'other::r--'];
      assert.deepStrictEqual(keepIn(sameGroup, shared), { written: [shared], mask: 6, log: [] }, 'an entry that gives more');
      assert.deepStrictEqual(keepIn(fs, ['user::rw-', 'group::---', 'other::r--']), { written: [], mask: undefined, log: [] }, 'the same owner');
      given.close();
    });
  });

  it('gives the owning group\'s entry no more than the old file\'s entry for the new file\'s group (Linux listing)', async () => {
    await withScratchDirectory(async (directory) => {
      const given = await files(directory);
      const target = given.target.path;
      const { uid: oldUid, gid: oldGid } = fs.statSync(target, { bigint: true });
      const newGid = oldGid + 1n;
      const anotherGroup = madeByAnother(given.snapshot.fd);
      const keepIn = (files: typeof fs, old: string[]): string[][] => {
        const tools = model({ [target]: old, snapshot: ['user::rw-', 'group::---', 'other::---'] }, { byDescriptor: true, printed: asGetfaclPrints });
        accessEntryTools.use = tools;
        const log: string[] = [];
        assert.strictEqual(keepAccessEntries(files, given.target, given.snapshot, () => false, (message) => { log.push(message); }), 6);
        assert.deepStrictEqual(log, []);
        return tools.written;
      };
      const listing = (group: string, named: string, other: string, entries: string[] = []): string[] =>
        asGetfaclPrints(['user::rw-', `group::${group}`, ...named.split(' '), ...entries, 'mask::rw-', `other::${other}`]);
      const third = newGid + 1n;
      const ours = [`user:${oldUid}:rw-`, `group:${oldGid}:rw-`];
      const cases: Array<[string, string, string, string]> = [
        ['the new group\'s, narrower than other::', `group:${newGid}:---`, 'r--', '---'],
        ['the new group\'s, between the two', `group:${newGid}:r--`, 'rw-', 'r--'],
        ['the new group\'s, wider than other::', `group:${newGid}:rw-`, 'r--', 'r--'],
        // Another group's entry does not cut the owning group's: members of the new group alone keep what others have.
        ['another group\'s, narrower than other::', `group:${third}:---`, 'r--', 'r--'],
        ['another group\'s, between the two', `group:${third}:r--`, 'rw-', 'rw-'],
        ['two groups\' entries', `group:${third}:r-- group:${third + 1n}:-w-`, 'rw-', 'rw-'],
        ['another group\'s, wider than other::', `group:${third}:rw-`, 'r--', 'r--'],
        ['a user\'s only', `user:${oldUid + 7n}:---`, 'r--', 'r--']
      ];
      for (const [about, named, other, group] of cases) {
        assert.deepStrictEqual(keepIn(anotherGroup, listing('rw-', named, other)), [listing(group, named, other, ours)], about);
      }
      // With the old file's group, its listing as it is.
      for (const named of [`group:${newGid}:---`, `group:${third}:---`]) {
        const old = listing('rw-', named, 'r--');
        assert.deepStrictEqual(keepIn(fs, old), [old], named);
      }
      given.close();
    });
  });

  it('gives the old file\'s owner and group entries of their own on a new file of another group (stored list)', { skip: process.platform === 'win32' && 'Windows has no owner, group and other modes: chmod there only sets or clears read-only' }, async () => {
    await withScratchDirectory(async (directory) => {
      const given = await files(directory);
      const target = given.target.path;
      const { uid: oldUid, gid: oldGid } = fs.statSync(target, { bigint: true });
      const group = 'ab'.repeat(16);
      const user = 'cd'.repeat(16);
      const keepIn = (files: typeof fs, mode: number, old: string[], answer: { group: string; user: string } | null = { group, user }) => {
        fs.chmodSync(target, mode);
        const lookups: Array<[bigint, bigint]> = [];
        const tools = Object.assign(model({ [target]: old, snapshot: [] }, { byDescriptor: true }), {
          ids: (gid: bigint, uid: bigint) => { lookups.push([gid, uid]); return answer ?? undefined; }
        });
        accessEntryTools.use = tools;
        const log: string[] = [];
        const mask = keepAccessEntries(files, given.target, given.snapshot, () => false, (message) => { log.push(message); });
        return { written: tools.written, mask, lookups, log };
      };
      // As `chmod` stores them: kind 1 allows and 2 refuses; a mode's read is read and readextattr (0x202), its
      // write is write, append, writeattr and writeextattr (0x524), and its execute is execute (0x8).
      const allows = (id: string, rights: string): string => `${id}01000000${rights}`;
      const refuses = (id: string, rights: string): string => `${id}02000000${rights}`;
      // The owner's entries first: what his bits gave him, and none of what the group and other bits give that his do not.
      const ownerReadWrite = [allows(user, '26070000')];
      const its = '0'.repeat(48);
      const anotherGroup = madeByAnother(given.snapshot.fd);
      const cases: Array<[string, number, string[], string[][]]> = [
        ['read and write', 0o660, [], [[...ownerReadWrite, allows(group, '26070000')]]],
        ['less than others', 0o604, [], [[...ownerReadWrite, refuses(group, '02020000')]]],
        ['some of each', 0o642, [], [[...ownerReadWrite, refuses(group, '24050000'), allows(group, '02020000')]]],
        ['execute', 0o710, [], [[allows(user, '2e070000'), allows(group, '08000000')]]],
        ['the owner had less than the group', 0o460, [], [[refuses(user, '24050000'), allows(user, '02020000'), allows(group, '26070000')]]],
        ['after the old file\'s own entries', 0o660, ['flags:00000001', its], [['flags:00000001', its, ...ownerReadWrite, allows(group, '26070000')]]],
        // Entries the list holds already are not added again.
        ['entries from an earlier save', 0o660, [its, ...ownerReadWrite, allows(group, '26070000')], [[its, ...ownerReadWrite, allows(group, '26070000')]]],
        ['others had something', 0o664, [], [[...ownerReadWrite, allows(group, '26070000')]]]
      ];
      // The group bits answered are what the old mode gives others, which the new file's group then gets.
      for (const [about, mode, old, written] of cases) {
        assert.deepStrictEqual(keepIn(anotherGroup, mode, old), { written, mask: (mode >> 3) & mode & 7, lookups: [[oldGid, oldUid]], log: [] }, about);
      }
      // The old owner made the new file: no entries for him.
      assert.deepStrictEqual(keepIn(madeByAnother(given.snapshot.fd, false), 0o660, []), { written: [[allows(group, '26070000')]], mask: 0, lookups: [[oldGid, oldUid]], log: [] });
      // The old file's group, another owner: his entries where the group had less than others, and no group bits answered.
      const sameGroup = madeByAnother(given.snapshot.fd, true, false);
      assert.deepStrictEqual(keepIn(sameGroup, 0o604, []), { written: [ownerReadWrite], mask: undefined, lookups: [[oldGid, oldUid]], log: [] });
      assert.deepStrictEqual(keepIn(sameGroup, 0o406, []), { written: [[refuses(user, '24050000'), allows(user, '02020000')]], mask: undefined, lookups: [[oldGid, oldUid]], log: [] });
      for (const mode of [0o660, 0o644, 0o640]) {
        assert.deepStrictEqual(keepIn(sameGroup, mode, []), { written: [], mask: undefined, lookups: [], log: [] }, mode.toString(8));
      }
      // Controls: the old group had what others have; no ids; the old file's group.
      assert.deepStrictEqual(keepIn(anotherGroup, 0o644, []), { written: [], mask: undefined, lookups: [], log: [] });
      assert.deepStrictEqual(keepIn(anotherGroup, 0o660, [], null), { written: [], mask: undefined, lookups: [[oldGid, oldUid]], log: [] });
      assert.deepStrictEqual(keepIn(fs, 0o660, []), { written: [], mask: undefined, lookups: [], log: [] });
      given.close();
    });
  });

  it('lets the well-known entries of a stored list for the file\'s owner and group name the old ones only where the new file has another owner or group (stored list)', { skip: process.platform === 'win32' && 'Windows has no owner, group and other modes: chmod there only sets or clears read-only' }, async () => {
    await withScratchDirectory(async (directory) => {
      const given = await files(directory);
      const target = given.target.path;
      const { uid: oldUid, gid: oldGid } = fs.statSync(target, { bigint: true });
      const group = 'ab'.repeat(16);
      const user = 'cd'.repeat(16);
      // As stored: the well-known "file's owner" and "file's group", each allowed to read.
      const fileOwner = `${'abcdef'.repeat(4)}0000000a0100000002020000`;
      const fileGroup = `${'abcdef'.repeat(4)}000000100100000002020000`;
      const keepIn = (files: typeof fs, answer: { group: string; user: string } | null) => {
        // A mode for which no entries of their own are added: what is written is the old list.
        fs.chmodSync(target, 0o644);
        const lookups: Array<[bigint, bigint]> = [];
        const tools = Object.assign(model({ [target]: [fileOwner, fileGroup], snapshot: [] }, { byDescriptor: true }), {
          ids: (gid: bigint, uid: bigint) => { lookups.push([gid, uid]); return answer ?? undefined; }
        });
        accessEntryTools.use = tools;
        const log: string[] = [];
        keepAccessEntries(files, given.target, given.snapshot, () => false, (message) => { log.push(message); });
        return { written: tools.written, lookups, log };
      };
      const named = (id: string, entry: string): string => id + entry.slice(32);
      const sameGroup = madeByAnother(given.snapshot.fd, true, false);
      // Another owner, the old group: the owner's entry names the old owner, the group's stays.
      assert.deepStrictEqual(keepIn(sameGroup, { group, user }), { written: [[named(user, fileOwner), fileGroup]], lookups: [[oldGid, oldUid]], log: [] }, 'another owner');
      // Without ids the owner's entry that allows is left out; the group's still names the group the file has.
      assert.deepStrictEqual(keepIn(sameGroup, null), { written: [[fileGroup]], lookups: [[oldGid, oldUid]], log: [] }, 'another owner, no ids');
      // Controls: another owner and group, both named; the old owner and group, neither.
      assert.deepStrictEqual(keepIn(madeByAnother(given.snapshot.fd), { group, user }), { written: [[named(user, fileOwner), named(group, fileGroup)]], lookups: [[oldGid, oldUid]], log: [] }, 'another owner and group');
      assert.deepStrictEqual(keepIn(madeByAnother(given.snapshot.fd, false), null), { written: [[fileOwner]], lookups: [[oldGid, oldUid]], log: [] }, 'another group, no ids');
      assert.deepStrictEqual(keepIn(fs, { group, user }), { written: [[fileOwner, fileGroup]], lookups: [], log: [] }, 'the old owner and group');
      given.close();
    });
  });

  it('takes away the entries it gave an export\'s file, owner-only first, only from that very file', { skip: process.platform === 'win32' && 'Windows has no owner, group and other modes: chmod there only sets or clears read-only' }, async () => {
    await withScratchDirectory(async (directory) => {
      const given = await files(directory);
      const made = path.join(directory, 'made.json');
      await fs.promises.writeFile(made, 'new');
      fs.chmodSync(made, 0o644);
      const { dev, ino } = fs.statSync(made, { bigint: true });
      const modes: number[] = [];
      const tools = Object.assign(model({}, { byDescriptor: true }), {});
      const write = tools.write;
      tools.write = (fd, entries) => { modes.push(fs.fstatSync(fd).mode & 0o777); return write(fd, entries); };
      accessEntryTools.use = tools;
      assert.strictEqual(dropEntriesQuietly(fs, made, { dev, ino }), true);
      assert.deepStrictEqual([tools.written, modes], [[[]], [0o600]]);
      // Another file under that name, or none: nothing is done.
      assert.strictEqual(dropEntriesQuietly(fs, made, { dev, ino: ino + 1n }), false);
      assert.strictEqual(dropEntriesQuietly(fs, path.join(directory, 'gone.json'), { dev, ino }), false);
      assert.deepStrictEqual(tools.written, [[]]);
      // Programs that read by name set through the descriptor all the same (macOS `chmod -N`); none: nothing is done.
      const byName = model({}, { byDescriptor: false });
      accessEntryTools.use = byName;
      assert.strictEqual(dropEntriesQuietly(fs, made, { dev, ino }), true);
      assert.deepStrictEqual(byName.written, [[]]);
      accessEntryTools.use = null;
      assert.strictEqual(dropEntriesQuietly(fs, made, { dev, ino }), false);
      given.close();
    });
  });

  it('gives an export the entries of the file it replaces, and says nothing and fails nothing where it cannot', async () => {
    await withScratchDirectory(async (directory) => {
      const given = await files(directory);
      const target = given.target.path;
      const plain = ['user::rw-', 'group::---', 'other::---'];
      const shared = ['user::rw-', `user:${fs.statSync(target).uid + 7}:rw-`, 'group::---', 'mask::rw-', 'other::---'];
      const quietly = (tools: AccessEntryTools | null, files: typeof fs = fs): unknown => {
        accessEntryTools.use = tools;
        return keepAccessEntriesQuietly(files, given.target, given.snapshot);
      };
      // Copied, with the mask it leaves.
      let tools = model({ [target]: shared, snapshot: plain }, { byDescriptor: true });
      assert.strictEqual(quietly(tools), 6);
      assert.deepStrictEqual([tools.written, tools.reads.length], [[shared], 2]);
      // Nothing beyond either mode: one look, nothing set.
      tools = model({ [target]: ['user::rw-', 'group::r--', 'other::r--'], snapshot: plain }, { byDescriptor: true });
      assert.strictEqual(quietly(tools), undefined);
      assert.deepStrictEqual([tools.written, tools.reads.length], [[], 1]);
      // No answer, a program that does not take them, a list read by name, no programs: nothing more, and no failure.
      tools = model({ snapshot: plain }, { byDescriptor: true });
      assert.strictEqual(quietly(tools), null);
      assert.deepStrictEqual([tools.written, tools.reads.length], [[], 1]);
      // Not taken: the group bits are what the old group's own entry gives, not the mask.
      tools = model({ [target]: shared, snapshot: plain }, { byDescriptor: true, refuse: () => true });
      assert.strictEqual(quietly(tools), 0);
      assert.deepStrictEqual(tools.written, [shared]);
      const sharedRead = shared.map((entry) => (entry === 'group::---' ? 'group::r--' : entry));
      tools = model({ [target]: sharedRead, snapshot: plain }, { byDescriptor: true, refuse: () => true });
      assert.strictEqual(quietly(tools), 4);
      // Read by name: only the entries that refuse are kept, as for any read by name.
      tools = model({ [target]: ['group:everyone deny read', 'user:nobody allow read'], snapshot: [] }, { byDescriptor: false });
      assert.strictEqual(quietly(tools), undefined);
      assert.deepStrictEqual([tools.written, tools.reads.length], [[['group:everyone deny read']], 2]);
      assert.strictEqual(quietly(null), null);
      given.close();
    });
  });

  it('gives other accounts no more than the entries that refused them gave, where an export cannot set them (Linux listing)', async () => {
    await withScratchDirectory(async (directory) => {
      const given = await files(directory);
      const ids = fs.statSync(given.target.path).uid + 7;
      const plain = ['user::rw-', 'group::---', 'other::---'];
      const quietly = (listing: string[], files: typeof fs = fs): unknown => {
        accessEntryTools.use = model({ [given.target.path]: listing, snapshot: plain }, { byDescriptor: true, refuse: () => true });
        return keepAccessEntriesQuietly(files, given.target, given.snapshot);
      };
      // An entry for an account, and one for a group, that refuse what others get. These programs do not say
      // which class an account falls in, so the account's entry cuts the group as well.
      assert.deepStrictEqual(quietly(['user::rw-', `user:${ids}:---`, 'group::r--', `group:${ids}:---`, 'mask::r--', 'other::r--']), { group: 0, other: 0 });
      assert.deepStrictEqual(quietly(['user::rw-', 'group::r--', `group:${ids}:---`, 'mask::r--', 'other::r--']), { group: 4, other: 0 });
      // What an entry gave is what the mask left it.
      assert.deepStrictEqual(quietly(['user::rw-', `user:${ids}:rw-`, 'group::r--', 'mask::r--', 'other::rw-']), { group: 4, other: 4 });
      // A new file of another group: the old group's own entry counts as well.
      assert.deepStrictEqual(quietly(['user::rw-', `user:${ids}:rw-`, 'group::---', 'mask::rw-', 'other::r--'], madeByAnother(given.snapshot.fd, false)), { other: 0 });
      // Controls: an empty mask puts none of them in force, and entries that give others' rights or more cut nothing.
      assert.strictEqual(quietly(['user::rw-', `user:${ids}:---`, 'group::---', 'mask::---', 'other::r--']), 0);
      assert.strictEqual(quietly(['user::rw-', `user:${ids}:r--`, 'group::r--', 'mask::r--', 'other::r--']), 4);
      given.close();
    });
  });

  it('gives the group no more than an entry gave an account the system\'s files show in it, and others no more than one gave an account they show outside it, where an export cannot set them (Linux listing)', async () => {
    await withScratchDirectory(async (directory) => {
      const given = await files(directory);
      const { uid, gid } = fs.statSync(given.target.path);
      const [primary, listed, outside] = [uid + 7, uid + 8, uid + 9];
      // One account has the file's group as its own, one is listed in it, one is in neither.
      const system: Answers = {
        '/etc/passwd': `a:x:${primary}:${gid}::/:/bin/sh\nb:x:${listed}:${gid + 1}::/:/bin/sh\nc:x:${outside}:${gid + 1}::/:/bin/sh\n`,
        '/etc/group': `g:x:${gid}:b\nh:x:${gid + 1}:\n`,
        '/etc/nsswitch.conf': 'passwd: files\ngroup: files\n'
      };
      const quietly = (listing: string[], answers = system, refuse = true, anyGroupAllows = true, base: typeof fs = fs): unknown => {
        accessEntryTools.use = { ...model({ [given.target.path]: listing, snapshot: ['user::rw-', 'group::---', 'other::---'] }, { byDescriptor: true, refuse: () => refuse }), anyGroupAllows };
        const reading = { ...base, readFileSync: ((file: string, ...rest: unknown[]) => (file in answers ? answer(file, answers[file]) : (fs.readFileSync as (...args: unknown[]) => unknown)(file, ...rest))) as typeof fs.readFileSync, readdirSync: folderNames(answers) } as typeof fs;
        return keepAccessEntriesQuietly(reading, given.target, given.snapshot);
      };
      const refusing = (account: number, others = 'r--'): string[] => ['user::rw-', `user:${account}:---`, 'group::r--', 'mask::r--', `other::${others}`];
      // In the group, as its own or as a member: the group bits are cut, and others keep theirs.
      assert.strictEqual(quietly(refusing(primary)), 0);
      assert.strictEqual(quietly(refusing(listed)), 0);
      assert.strictEqual(quietly(refusing(primary, '---')), 0);
      // Where the files cannot tell: both.
      assert.deepStrictEqual(quietly(refusing(uid + 10)), { group: 0, other: 0 });
      assert.deepStrictEqual(quietly(refusing(primary), { ...system, '/etc/nsswitch.conf': 'passwd: files ldap\ngroup: files ldap\n' }), { group: 0, other: 0 });
      assert.deepStrictEqual(quietly(refusing(outside), { ...system, '/run/userdb': 'c:g.membership' }), { group: 0, other: 0 });
      assert.deepStrictEqual(quietly(refusing(outside), { ...system, '/run/userdb': null }), { group: 0, other: 0 }, 'a user-database folder that cannot be read');
      // Control: a user-database folder with no membership record.
      assert.deepStrictEqual(quietly(refusing(outside), { ...system, '/run/userdb': 'c.user\ng.group' }), { group: 4, other: 0 });
      // Two names for one id, one in the group and one not: a process has the groups of the name it started under.
      const twoNames = { ...system, '/etc/passwd': `${system['/etc/passwd']}d:x:${primary}:${gid + 1}::/:/bin/sh\n` };
      assert.deepStrictEqual(quietly(refusing(primary), twoNames), { group: 0, other: 0 });
      assert.strictEqual(quietly(refusing(primary), { ...twoNames, '/etc/group': `g:x:${gid}:b,d\nh:x:${gid + 1}:\n` }), 0, 'both names in the group');
      // Ids as the C library reads them: it takes blanks before a number, and passes over a line with any after it.
      assert.deepStrictEqual(quietly(refusing(outside), { ...system, '/etc/group': `${system['/etc/group']}gz:x:${gid} :c\n` }), { group: 4, other: 0 });
      assert.strictEqual(quietly(refusing(outside), { ...system, '/etc/group': `${system['/etc/group']}gz:x: ${gid}:c\n` }), 0);
      assert.deepStrictEqual(quietly(refusing(outside), { ...system, '/etc/passwd': `a:x:${primary}:${gid}::/:/bin/sh\nc:x:${outside}:${gid + 1} ::/:/bin/sh\n` }), { group: 0, other: 0 }, 'an account on a line the C library passes over');
      // A database's line as the C library reads it: its name, then blanks or colons, then its sources.
      assert.deepStrictEqual(quietly(refusing(outside), { ...system, '/etc/nsswitch.conf': 'passwd: files\ngroup files ldap\n' }), { group: 0, other: 0 });
      assert.deepStrictEqual(quietly(refusing(outside), { ...system, '/etc/nsswitch.conf': 'passwd: files\ngroup:: files ldap\r\n' }), { group: 0, other: 0 });
      // Where /etc has no list of sources, the vendor's in /usr/etc; with neither, the files.
      assert.deepStrictEqual(quietly(refusing(outside), { ...system, '/etc/nsswitch.conf': undefined, '/usr/etc/nsswitch.conf': 'group: files ldap\n' }), { group: 0, other: 0 });
      assert.deepStrictEqual(quietly(refusing(outside), { ...system, '/etc/nsswitch.conf': undefined, '/usr/etc/nsswitch.conf': undefined }), { group: 4, other: 0 });
      // Controls: outside the group, others only; and entries that are set cut nothing.
      assert.deepStrictEqual(quietly(refusing(outside)), { group: 4, other: 0 });
      assert.strictEqual(quietly(refusing(outside, '---')), 4);
      assert.strictEqual(quietly(refusing(primary), system, false), 4);
      // Programs whose rules are not those the files go by: both.
      assert.deepStrictEqual(quietly(refusing(outside), system, true, false), { group: 0, other: 0 });
      // A new file of another group: the old group's bits do not reach an account there, so one in that group is cut
      // as one outside it.
      assert.deepStrictEqual(quietly(refusing(primary), system, true, true, madeByAnother(given.snapshot.fd, false)), { other: 0 });
      given.close();
    });
  });

  it('opens the old file with the flags its programs name, and the Linux programs name one that does not read it', async () => {
    assert.deepStrictEqual([linuxTools?.opens, linuxTools?.anyGroupAllows], [0o10000000, true]);
    await withScratchDirectory(async (directory) => {
      const given = await files(directory);
      const flags: number[] = [];
      const recording = {
        ...fs,
        openSync: ((file: fs.PathLike, opened: number, ...rest: unknown[]) => {
          if (file === given.target.path) flags.push(opened);
          return (fs.openSync as (...args: unknown[]) => number)(file, opened & ~0o10000000, ...rest);
        }) as typeof fs.openSync
      } as typeof fs;
      const listing = ['user::rw-', 'group::r--', 'other::r--'];
      for (const opens of [0o10000000, undefined]) {
        accessEntryTools.use = { ...model({ [given.target.path]: listing, snapshot: listing }, { byDescriptor: true }), opens };
        keepAccessEntries(recording, given.target, given.snapshot, () => false, () => {});
      }
      const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
      assert.deepStrictEqual(flags, [0o10000000 | O_NOFOLLOW | O_NONBLOCK, O_RDONLY | O_NOFOLLOW | O_NONBLOCK]);
      given.close();
    });
  });

  it('gives a new file of another group a group only this account is in, where an entry refuses what the owning group would get and the system\'s files show such a group', async () => {
    await withScratchDirectory(async (directory) => {
      const given = await files(directory);
      const me = fs.fstatSync(given.snapshot.fd, { bigint: true }).uid;
      const [oldGroup, third] = [me + 1000n, me + 2000n];
      const refusing = ['user::rw-', 'group::rw-', `group:${third}:---`, 'mask::rw-', 'other::r--'];
      const passwd = `me:x:${me}:${me}::/home/me:/bin/sh\nother:x:${me + 1n}:${oldGroup}::/home/other:/bin/sh\n`;
      const ownGroup = { '/etc/passwd': passwd, '/etc/group': `me:x:${me}:\nold:x:${oldGroup}:other\n`, '/etc/nsswitch.conf': 'passwd: files\ngroup: files systemd\n' };
      /** The calls that gave the new file a group, with the system's files as given. */
      const switched = (system: Record<string, string>, listing = refusing, anyGroupAllows = true): Array<[number, number, number]> => {
        const chowned: Array<[number, number, number]> = [];
        const files = {
          ...fs,
          readFileSync: ((file: string, ...rest: unknown[]) => (file in system ? system[file] : (fs.readFileSync as (...args: unknown[]) => unknown)(file, ...rest))) as typeof fs.readFileSync,
          readdirSync: folderNames(system),
          // The old file has another group; the new file has its own until it is given this account's.
          fstatSync: ((fd: number) => {
            const stats = fs.fstatSync(fd, { bigint: true });
            if (fd !== given.snapshot.fd) return { ...stats, gid: oldGroup };
            return chowned.length > 0 ? { ...stats, gid: me } : stats;
          }) as unknown as typeof fs.fstatSync,
          fchownSync: ((fd: number, uid: number, gid: number) => { chowned.push([fd, uid, gid]); }) as typeof fs.fchownSync
        } as typeof fs;
        accessEntryTools.use = { ...model({ [given.target.path]: [...listing], snapshot: ['user::rw-', 'group::r--', 'other::r--'] }, { byDescriptor: true }), anyGroupAllows };
        keepAccessEntries(files, given.target, given.snapshot, () => false, () => {});
        return chowned;
      };
      assert.deepStrictEqual(switched(ownGroup), [[given.snapshot.fd, -1, Number(me)]]);
      // Not where the group has another member, is another account's primary group, is not there, or accounts come from elsewhere as well.
      assert.deepStrictEqual(switched({ ...ownGroup, '/etc/group': `me:x:${me}:friend\n` }), [], 'a second member');
      assert.deepStrictEqual(switched({ ...ownGroup, '/etc/passwd': `${passwd}friend:x:${me + 2n}:${me}::/home/friend:/bin/sh\n` }), [], 'a primary group');
      assert.deepStrictEqual(switched({ ...ownGroup, '/etc/group': `old:x:${oldGroup}:\n` }), [], 'no such group');
      assert.deepStrictEqual(switched({ ...ownGroup, '/etc/nsswitch.conf': 'group: files ldap\n' }), [], 'a directory service');
      assert.deepStrictEqual(switched({ ...ownGroup, '/etc/userdb': 'friend:me.membership' }), [], 'a user-database membership');
      assert.deepStrictEqual(switched({ ...ownGroup, '/etc/userdb': 'friend.user' }), [[given.snapshot.fd, -1, Number(me)]], 'a user-database folder without one');
      // Controls: no entry refuses what the owning group gets, or the programs' accounts do not get what any group allows.
      assert.deepStrictEqual(switched(ownGroup, ['user::rw-', 'group::rw-', `group:${third}:rw-`, 'mask::rw-', 'other::r--']), [], 'no refusing entry');
      assert.deepStrictEqual(switched(ownGroup, refusing, false), [], 'other programs');
      given.close();
    });
  });

  it('says once that an export could not look at the entries of the file it replaces', async (t) => {
    await withScratchDirectory(async (directory) => {
      const given = await files(directory);
      const said: string[] = [];
      t.mock.method(console, 'warn', (...words: unknown[]) => { said.push(words.map(String).join(' ')); });
      exportEntriesUnseen.said = false;
      try {
        accessEntryTools.use = null;
        keepAccessEntriesQuietly(fs, given.target, given.snapshot);
        assert.deepStrictEqual(said, [], 'no programs used');
        accessEntryTools.use = model({ snapshot: ['user::rw-', 'group::---', 'other::---'] }, { byDescriptor: true });
        keepAccessEntriesQuietly(fs, given.target, given.snapshot);
        keepAccessEntriesQuietly(fs, given.target, given.snapshot);
        assert.strictEqual(said.length, 1);
        assert.match(said[0], /could not look at the access-control entries of the file it replaced/);
        // An answer says nothing.
        exportEntriesUnseen.said = false;
        said.length = 0;
        accessEntryTools.use = model({ [given.target.path]: ['user::rw-', 'group::---', 'other::---'], snapshot: ['user::rw-', 'group::---', 'other::---'] }, { byDescriptor: true });
        keepAccessEntriesQuietly(fs, given.target, given.snapshot);
        assert.deepStrictEqual(said, []);
      } finally {
        given.close();
      }
    });
  });


  it('refuses when the file under the target\'s name is not the one the save resolved, and says so when it cannot be opened', async () => {
    await withScratchDirectory(async (directory) => {
      const given = await files(directory);
      const tools = model({ [given.target.path]: ['a'], snapshot: [] }, { byDescriptor: true });
      assert.throws(() => keep(tools, { ...given, target: { ...given.target, ino: given.target.ino + 1n } }), /Database save target changed during the save/);
      assert.deepStrictEqual(tools.reads, []);
      // A file this account may replace and not read: nothing is known about it.
      const log = keep(tools, { ...given, target: { ...given.target, path: path.join(directory, 'missing.db') } });
      assert.deepStrictEqual(log, [unseen]);
      assert.deepStrictEqual(tools.written, []);
      given.close();
    });
  });

  it('copies entries read by name only where `readCanBeForged` answers no', async () => {
    await withScratchDirectory(async (directory) => {
      const given = await files(directory);
      const own = ['user:colleague allow read,write'];
      const entries: Record<string, string[]> = { [given.target.path]: own, snapshot: [] };
      let tools = model(entries, { byDescriptor: false });
      assert.deepStrictEqual(keep(tools, given, false), []);
      assert.deepStrictEqual(tools.written, [own]);

      // What the name answered may be another file's list, put there by whoever can rename in the
      // folder: it is not given to the new file. That file ends with no entries, and the log says so.
      entries.snapshot = ['group:everyone allow read'];
      entries[given.target.path] = ['user:someone-else allow read,write'];
      tools = model(entries, { byDescriptor: false });
      assert.deepStrictEqual(keep(tools, given, true), [lost]);
      assert.deepStrictEqual(tools.written, [[]]);
      assert.deepStrictEqual(entries.snapshot, []);
      given.close();
    });
  });

  it('keeps the old file\'s entries that refuse, and none that only the new file has, where entries are not copied', async () => {
    await withScratchDirectory(async (directory) => {
      const given = await files(directory);
      // Both files have an entry that refuses one account. The old file also refuses a second
      // one, and lets a third in.
      const entries: Record<string, string[]> = {
        [given.target.path]: ['user:colleague allow read', 'user:intern deny read', 'user:guest deny read,write'],
        snapshot: ['user:intern deny read', 'group:everyone allow read']
      };
      const tools = model(entries, { byDescriptor: false });
      assert.deepStrictEqual(keep(tools, given, true), [notKept]);
      assert.deepStrictEqual(tools.written, [['user:intern deny read', 'user:guest deny read,write']]);
      assert.deepStrictEqual(entries.snapshot, ['user:intern deny read', 'user:guest deny read,write']);

      // An entry only the new file has was handed down by its folder and is not the old file's.
      // Kept, it would refuse what the old file allowed: here the file's removal, to everyone, which
      // stops the save's own rename. Nothing of the old file is lost, so nothing is said.
      entries[given.target.path] = [];
      entries.snapshot = ['group:everyone deny delete', 'group:everyone allow read'];
      const again = model(entries, { byDescriptor: false });
      assert.deepStrictEqual(keep(again, given, true), []);
      assert.deepStrictEqual(again.written, [[]]);
      given.close();
    });
  });

  it('saves without the entries that allow when the program does not take them back, and fails when it does not take one that refuses', async () => {
    await withScratchDirectory(async (directory) => {
      const given = await files(directory);
      const old = ['user:colleague allow read', 'user:intern deny read'];
      const entries: Record<string, string[]> = { [given.target.path]: old, snapshot: ['group:everyone allow read'] };
      let tools = model(entries, { byDescriptor: false, refuse: (wanted) => wanted.includes('user:colleague allow read') });
      assert.deepStrictEqual(keep(tools, given, false), [lost]);
      assert.deepStrictEqual(tools.written, [old, ['user:intern deny read']]);
      assert.deepStrictEqual(entries.snapshot, ['user:intern deny read']);

      // Without an entry that refuses, the new file would allow what the old one did not.
      for (const forged of [true, false]) {
        entries[given.target.path] = ['user:intern deny read'];
        entries.snapshot = [];
        tools = model(entries, { byDescriptor: false, refuse: (wanted) => wanted.length > 0 });
        assert.throws(() => keep(tools, given, forged), /could not be given the access-control entries/, String(forged));
        // Asked once: the list that refuses is the whole list.
        assert.deepStrictEqual(tools.written, [['user:intern deny read']], String(forged));
        assert.deepStrictEqual(entries.snapshot, [], String(forged));
      }
      given.close();
    });
  });

  it('leaves out an entry for an id the system cannot name, and says so', async () => {
    await withScratchDirectory(async (directory) => {
      const given = await files(directory);
      // Measured on macOS: an account that no longer exists is listed as a bare id, and the program
      // that sets entries answers "Unable to translate" to the list that holds it.
      const refuse = (wanted: readonly string[]): boolean => wanted.some((entry) => !/^(user|group):/.test(entry));
      let entries: Record<string, string[]> = { [given.target.path]: ['ABCDEFAB-0000-0000-0000-000000000001 allow read'], snapshot: ['group:everyone allow read'] };
      let tools = model(entries, { byDescriptor: false, refuse });
      assert.deepStrictEqual(keep(tools, given, false), [lost]);
      assert.deepStrictEqual(tools.written, [[]]);
      assert.deepStrictEqual(entries.snapshot, []);

      // One that refuses: the rest of the list is kept as it would be without it, and the log says what is gone.
      const gone = 'ABCDEFAB-CDEF-ABCD-EFAB-CDEF0000007B deny read';
      const rest = ['user:intern deny read', 'user:colleague allow read'];
      for (const forged of [true, false]) {
        entries = { [given.target.path]: [gone, ...rest], snapshot: [] };
        tools = model(entries, { byDescriptor: false, refuse });
        assert.deepStrictEqual(keep(tools, given, forged), forged ? [lost, refusalLost] : [refusalLost], String(forged));
        assert.deepStrictEqual(tools.written, [forged ? ['user:intern deny read'] : rest], String(forged));
        assert.deepStrictEqual(entries.snapshot, forged ? ['user:intern deny read'] : rest, String(forged));
      }
      given.close();
    });
  });

  it('leaves out an entry whose rights are not printed, removes one only the new file has, and says what is gone', async () => {
    await withScratchDirectory(async (directory) => {
      const given = await files(directory);
      // Measured on macOS: `ls` prints no right for rights it has no word for. They can be idle (what
      // a file is handed from a folder's `delete_child`) or the generic ones, which the system goes
      // by. The program that sets entries does not take such a line, so it is never given one.
      const refuse = (wanted: readonly string[]): boolean => wanted.some((entry) => / (allow|deny)$/.test(entry));
      const run = (old: string[], fresh: string[], forged: boolean): { log: string[]; written: string[][]; snapshot: string[] } => {
        const entries: Record<string, string[]> = { [given.target.path]: old, snapshot: fresh };
        const tools = model(entries, { byDescriptor: false, refuse });
        const log = keep(tools, given, forged);
        return { log, written: tools.written, snapshot: entries.snapshot };
      };
      for (const forged of [true, false]) {
        // Only the new file has one, from its folder: it could let an account in, so it is removed.
        assert.deepStrictEqual(run([], ['user:colleague inherited allow'], forged), { log: [], written: [[]], snapshot: [] }, String(forged));
        // Both were handed the same one: nothing is set, and it stays.
        assert.deepStrictEqual(run(['user:intern inherited deny'], ['user:intern inherited deny'], forged),
          { log: [], written: [], snapshot: ['user:intern inherited deny'] }, String(forged));
        // One of the old file's own is not the one the folder hands down, though both print alike but for that word.
        assert.deepStrictEqual(run(['user:intern deny'], ['user:intern inherited deny'], forged), { log: [refusalLost], written: [[]], snapshot: [] }, String(forged));
        // One that lets an account in is gone the same way, under the words for those.
        assert.deepStrictEqual(run(['user:colleague allow'], [], forged), { log: [lost], written: [[]], snapshot: [] }, String(forged));
      }
      // Beside entries that can be written: those are kept as without it, and the log says what is gone.
      const rest = ['user:intern deny read', 'user:colleague allow read'];
      assert.deepStrictEqual(run(['user:guest deny', ...rest], [], false), { log: [refusalLost], written: [rest], snapshot: rest });
      assert.deepStrictEqual(run(['user:guest deny', ...rest], [], true),
        { log: [lost, refusalLost], written: [['user:intern deny read']], snapshot: ['user:intern deny read'] });
      // A word about handing down is not a right, and a name can end in either word.
      assert.deepStrictEqual(run(['user:guest deny file_inherit,directory_inherit', ...rest], [], false), { log: [refusalLost], written: [rest], snapshot: rest });
      assert.deepStrictEqual(run(['group:those we deny allow read'], [], false),
        { log: [], written: [['group:those we deny allow read']], snapshot: ['group:those we deny allow read'] });
      given.close();
    });
  });

  it('counts a folder that an entry lets an account change, and not one whose entries refuse or only let read', () => {
    const folders: Record<string, string[] | undefined> = {
      '/plain': [],
      // As macOS itself puts on home folders.
      '/home': ['group:everyone deny delete'],
      '/readable': ['user:colleague allow list,search,readattr,readextattr,readsecurity,file_inherit,directory_inherit'],
      '/shared': ['group:everyone deny delete', 'user:colleague allow list,add_file,search,delete_child'],
      '/owned': ['user:colleague allow writesecurity'],
      '/handed': ['user:colleague allow chown'],
      '/removable': ['user:colleague allow delete'],
      '/unread': ['something this does not read'],
      // A name can hold the word itself: the rights are what follows the last one.
      '/named': ['user:mr allow list allow add_file'],
      '/named-harmless': ['user:allow add_file deny add_file,delete_child'],
      // Rights `ls` does not print can be the generic ones, which let an account write in the folder.
      '/generic': ['user:colleague allow'],
      '/generic-handed-down': ['user:colleague allow file_inherit,directory_inherit'],
      '/generic-refused': ['user:colleague deny', 'user:colleague deny file_inherit'],
      // Entries that are only handed down: they reach what is made in the folder, not the folder itself.
      '/only-handed-down': ['user:colleague allow add_file,delete_child,file_inherit,directory_inherit,only_inherit'],
      '/only-handed-down-unread': ['user:colleague allow file_inherit,directory_inherit,only_inherit']
    };
    accessEntryTools.use = model(folders, { byDescriptor: false });
    assert.deepStrictEqual(foldersOthersMayChange(Object.keys(folders)), ['/shared', '/owned', '/handed', '/removable', '/unread', '/named', '/generic', '/generic-handed-down', '/only-handed-down', '/only-handed-down-unread']);
    // What a folder lets others do to itself, as the runtime library reads it: an entry only handed down does not count.
    assert.deepStrictEqual(foldersOthersMayChange(Object.keys(folders), true), ['/shared', '/owned', '/handed', '/removable', '/unread', '/named', '/generic', '/generic-handed-down']);
    assert.deepStrictEqual(foldersOthersMayChange([]), []);
    // No answer about one of them is no answer.
    folders['/gone'] = undefined;
    assert.strictEqual(foldersOthersMayChange(['/plain', '/gone']), undefined);
    // Where entries are read through descriptors, folders are not asked about this way.
    accessEntryTools.use = model(folders, { byDescriptor: true });
    assert.strictEqual(foldersOthersMayChange(['/plain']), undefined);
  });

  it('takes only the three entries a mode stands for as "nothing but its mode"', () => {
    assert.strictEqual(plainEntriesOnly('user::rwx\ngroup::rwx\nother::r-x\n\n'), true);
    assert.strictEqual(plainEntriesOnly('user::rwx\nuser:1001:rwx\ngroup::r-x\nmask::rwx\nother::r-x\n\n'), false, 'an entry for another account');
    assert.strictEqual(plainEntriesOnly('user::rwx\ngroup::rwx\nother::r-x\ndefault:user::rwx\ndefault:group::r-x\ndefault:other::r-x\n'), false, 'entries for new files');
    // A program that ends well and prints nothing has not said "three plain entries".
    assert.strictEqual(plainEntriesOnly(''), false);
    assert.strictEqual(plainEntriesOnly('user::rwx\ngroup::rwx\n'), false);
    assert.strictEqual(plainEntriesOnly('# file: x\nuser::rwx\ngroup::rwx\nother::r-x\n'), false, 'text this does not read');
    assert.strictEqual(plainEntriesOnly('user::rwx\ngroup::rwx\t#effective:r-x\nother::r-x\n'), false);
    // No such folder, or no program to ask: not "nothing more".
    assert.strictEqual(folderHasOnlyItsMode(path.join(os.tmpdir(), 'sqlite-explorer-no-such-folder')), false);
  });

  it('reads what each directory hands down from what getfacl printed for them', () => {
    const plain = 'user::rwx\ngroup::r-x\nother::r-x\n\n';
    const handing = 'user::rwx\nuser:65534:r-x\ngroup::---\nmask::---\nother::---\ndefault:user::rwx\ndefault:user:65534:r-x\ndefault:group::---\ndefault:mask::r-x\ndefault:other::---\n\n';
    assert.deepStrictEqual(handedDownEntries(handing + plain, 2), [['default:user::rwx', 'default:user:65534:r-x', 'default:group::---', 'default:mask::r-x', 'default:other::---'], []]);
    assert.deepStrictEqual(handedDownEntries(plain + plain, 2), [[], []]);
    // One block for each directory, or no answer.
    assert.strictEqual(handedDownEntries(plain, 2), undefined);
    assert.strictEqual(handedDownEntries('', 1), undefined);
    // Text this does not read.
    assert.strictEqual(handedDownEntries('# file: x\nuser::rwx\ngroup::r-x\nother::r-x\n\n', 1), undefined);
    assert.strictEqual(handedDownEntries('user::rwx\ngroup::r-x\t#effective:r--\nother::r-x\n\n', 1), undefined);
    assert.strictEqual(handedDownEntries('default:user::rwx\ndefault:group::r-x\ndefault:other::r-x\n\n', 1), undefined, 'no entries of its own');
  });

  it('answers whether a directory hands down what its folder does only where the programs are used', async () => {
    await withScratchDirectory(async (directory) => {
      const mine = fs.openSync(directory, 'r');
      try {
        accessEntryTools.use = null;
        assert.strictEqual(handsDownAsItsFolder(mine, mine), null);
        const answering = (lists: string[][] | undefined): AccessEntryTools => ({ readsByDescriptor: true, read: () => undefined, write: () => false, handedDown: () => lists });
        accessEntryTools.use = { readsByDescriptor: true, read: () => undefined, write: () => false };
        assert.strictEqual(handsDownAsItsFolder(mine, mine), null, 'programs that cannot tell');
        accessEntryTools.use = answering([['default:user::rwx'], ['default:user::rwx']]);
        assert.strictEqual(handsDownAsItsFolder(mine, mine), true);
        accessEntryTools.use = answering([['default:user::rwx', 'default:user:65534:r-x'], ['default:user::rwx']]);
        assert.strictEqual(handsDownAsItsFolder(mine, mine), false);
        accessEntryTools.use = answering([['default:user::rwx'], ['default:user::r-x']]);
        assert.strictEqual(handsDownAsItsFolder(mine, mine), false);
        accessEntryTools.use = answering(undefined);
        assert.strictEqual(handsDownAsItsFolder(mine, mine), undefined);
        assert.strictEqual(handsDownAsItsFolder(mine, undefined), undefined, 'no folder to compare with');
      } finally {
        fs.closeSync(mine);
      }
    });
  });

  it('tells whether a file just made lets an account in that the file it replaces does not, from what the programs read', async () => {
    await withScratchDirectory(async (directory) => {
      const given = await files(directory);
      try {
        const allows = 'user:nobody inherited allow read';
        const refuses = 'group:everyone inherited deny delete';
        // As the stored list is read: an entry that allows, one that refuses, a list's own flags.
        const storedAllows = 'ffffeeeeddddccccbbbbaaaafffffffe1100000006000000';
        const storedRefuses = 'abcdefabcdefabcdefabcdef0000000c1200000010000000';
        for (const byDescriptor of [true, false]) {
          const ask = (old: string[] | undefined, fresh: string[] | undefined): boolean | undefined => {
            accessEntryTools.use = model({ [given.target.path]: old, snapshot: fresh }, { byDescriptor });
            return letsInMoreThan(fs, given.target, given.snapshot);
          };
          assert.strictEqual(ask([], [allows]), true);
          assert.strictEqual(ask([], [storedAllows]), true);
          assert.strictEqual(ask([], ['user:nobody inherited allow']), true, 'rights that are not printed');
          assert.strictEqual(ask([], ['not an entry this reads']), true);
          assert.strictEqual(ask([], [refuses]), false);
          assert.strictEqual(ask([], [storedRefuses, 'flags:00000001']), false);
          assert.strictEqual(ask([], []), false);
          assert.strictEqual(ask([allows], [allows]), false, 'the same list');
          assert.strictEqual(ask([storedAllows, storedRefuses], [storedAllows, storedRefuses]), false);
          assert.strictEqual(ask([storedRefuses, storedAllows], [storedAllows, storedRefuses]), true, 'the same entries in another order');
          assert.strictEqual(ask([refuses], [allows]), true);
          assert.strictEqual(ask([], undefined), undefined, 'no answer');
        }
        // Through descriptors the old file's list counts only where it is the file resolved.
        accessEntryTools.use = model({ [given.target.path]: [allows], snapshot: [allows] }, { byDescriptor: true });
        assert.strictEqual(letsInMoreThan(fs, { ...given.target, ino: given.target.ino + 1n }, given.snapshot), true);
        assert.strictEqual(letsInMoreThan(fs, given.target, given.snapshot), false);
        accessEntryTools.use = null;
        assert.strictEqual(letsInMoreThan(fs, given.target, given.snapshot), undefined, 'no programs');
      } finally {
        given.close();
      }
    });
  });

  it('tells from stored lists read through descriptors whether a file made in a folder gets a list that lets an account in and is not the replaced file\'s', { skip: process.platform === 'win32' && 'a save asks this on macOS only, and it reads POSIX accounts' }, async () => {
    await withScratchDirectory(async (directory) => {
      const given = await files(directory);
      try {
        // As the stored list reads them: handed to files and folders, to folders only, the folder's own, one
        // handed down that refuses, and the first as a file made there has it.
        const toFiles = 'ffffeeeeddddccccbbbbaaaafffffffe6100000016000000';
        const toFolders = 'ffffeeeeddddccccbbbbaaaa000000014100000002000000';
        const own = 'ffffeeeeddddccccbbbbaaaafffffffe010000000a000000';
        const refusing = 'ffffeeeeddddccccbbbbaaaafffffffe6200000000080000';
        const onFile = 'ffffeeeeddddccccbbbbaaaafffffffe1100000016000000';
        const folder = { fd: given.snapshot.fd, path: 'folder' };
        let tools = model({}, { byDescriptor: true });
        const ask = (folderHas: string[] | undefined, old: string[] | undefined, byDescriptor = true): boolean | 'changeable' | undefined => {
          tools = model({ folder: folderHas, [given.target.path]: old }, { byDescriptor });
          accessEntryTools.use = tools;
          return handsDownMoreThan(fs, folder, given.target);
        };
        assert.strictEqual(ask(['flags:00000000', own, toFolders, toFiles], []), true, 'handed to files, the old file has none');
        assert.deepStrictEqual(tools.reads, [['folder', given.target.path]]);
        assert.strictEqual(ask([own, toFolders], []), false, 'the folder\'s own, and one handed to folders only');
        assert.strictEqual(ask([], []), false, 'nothing handed down');
        assert.strictEqual(ask([refusing], []), false, 'one that refuses');
        assert.strictEqual(ask([toFiles], [onFile]), false, 'the old file has it');
        assert.strictEqual(ask([toFiles], [onFile.slice(0, 40) + '02000000']), true, 'the old file has it with other rights');
        // The lists are compared in order, as a file made there would have it.
        const refusesFirst = 'ffffeeeeddddccccbbbbaaaafffffffe0200000016000000';
        assert.strictEqual(ask([toFiles], [refusesFirst, onFile]), true, 'the old file refuses the account first');
        assert.strictEqual(ask([refusing, toFiles], ['ffffeeeeddddccccbbbbaaaafffffffe1200000000080000', onFile]), false, 'the old file has both, as a file made there');
        assert.strictEqual(ask([refusing, toFiles], [onFile, 'ffffeeeeddddccccbbbbaaaafffffffe1200000000080000']), true, 'the old file has both, in another order');
        assert.strictEqual(ask([toFiles], [onFile.slice(0, 32) + '01' + onFile.slice(34)]), true, 'the old file has it, not as inherited');
        assert.strictEqual(ask([toFiles], ['flags:00000001', onFile]), true, 'the old file\'s list has flags of its own');
        assert.strictEqual(ask([toFiles], undefined), undefined, 'the old file\'s list gives no answer');
        assert.strictEqual(ask(undefined, []), undefined, 'the folder\'s list gives no answer');
        assert.strictEqual(ask(['user:nobody allow list,file_inherit'], []), undefined, 'not the stored list');
        assert.strictEqual(ask([toFiles], [], false), undefined, 'read by name');
        accessEntryTools.use = null;
        assert.strictEqual(handsDownMoreThan(fs, folder, given.target), undefined, 'no programs');
        // Another file under the old file's name: its list does not count, and is not read.
        tools = model({ folder: [toFiles], [given.target.path]: [onFile] }, { byDescriptor: true });
        accessEntryTools.use = tools;
        assert.strictEqual(handsDownMoreThan(fs, folder, { ...given.target, ino: given.target.ino + 1n }), true, 'not the file resolved');
        assert.deepStrictEqual(tools.reads, [['folder']]);
      } finally {
        given.close();
      }
    });
  });

  it('takes every entry off a file through its descriptor and reads back none, and answers false when it cannot', async () => {
    await withScratchDirectory(async (directory) => {
      const given = await files(directory);
      try {
        for (const byDescriptor of [true, false]) {
          const entries: Record<string, string[] | undefined> = { snapshot: ['user:nobody inherited allow list,search'] };
          const tools = model(entries, { byDescriptor });
          accessEntryTools.use = tools;
          assert.strictEqual(withoutEntries(given.snapshot), true);
          assert.deepStrictEqual([tools.written, entries.snapshot], [[[]], []]);
          // None to take off: nothing is written.
          assert.strictEqual(withoutEntries(given.snapshot), true);
          assert.strictEqual(tools.written.length, 1);
          const refused = model({ snapshot: ['user:nobody inherited allow list'] }, { byDescriptor, refuse: () => true });
          accessEntryTools.use = refused;
          assert.strictEqual(withoutEntries(given.snapshot), false);
          accessEntryTools.use = model({ snapshot: undefined }, { byDescriptor });
          assert.strictEqual(withoutEntries(given.snapshot), false, 'no answer');
        }
        accessEntryTools.use = null;
        assert.strictEqual(withoutEntries(given.snapshot), false, 'no programs');
      } finally {
        given.close();
      }
    });
  });

  it('does nothing where no programs are used', async () => {
    await withScratchDirectory(async (directory) => {
      const given = await files(directory);
      accessEntryTools.use = null;
      keepAccessEntries(fs, { ...given.target, ino: given.target.ino + 1n }, given.snapshot, () => { throw new Error('not asked'); }, () => { throw new Error('nothing to say'); });
      assert.deepStrictEqual(foldersOthersMayChange([directory]), []);
      given.close();
    });
  });
});

const mac = process.platform === 'darwin';

describe('the access-control entries of a file that a save replaces, with the system\'s own programs', { skip: NO_REAL_ENTRIES }, () => {
  // On macOS these run `ls` and `chmod`, the programs used where the stored list gives no answer;
  // the suite after this one holds the route through the stored list.
  beforeEach(() => { accessEntryTools.use = undefined; accessEntryTools.storedLists = false; });

  const save = async (targetPath: string, log: string[] = []): Promise<void> => {
    await writeDatabaseSnapshotAtomically(fs, undefined, targetPath, async (candidate, mode) => {
      await fs.promises.writeFile(candidate, 'new database bytes', { flag: 'wx', mode });
    }, undefined, (_level, message) => { log.push(message); });
  };
  const identity = (file: string): bigint => fs.statSync(file, { bigint: true }).ino;
  /** macOS: a file's entries as `ls` prints them, with the word that says an entry was handed down. */
  const listed = (file: string): string[] => execFileSync('/bin/ls', ['-lde', file], { encoding: 'utf8' }).split('\n').slice(1).filter((line) => line !== '')
    .map((line) => line.replace(/^ \d+: /, '').trimEnd());
  const notKept = "Access-control entries that let accounts in were not kept on the database's new file.";
  const refusalLost = "An access-control entry that refuses was not kept on the database's new file: this Mac's programs cannot write its id or its rights back.";

  it('gives the new file no entry from its folder when the old file has none', async () => {
    await withScratchDirectory(async (directory) => {
      const folder = path.join(directory, 'team');
      await fs.promises.mkdir(folder, { mode: 0o755 });
      const targetPath = path.join(folder, 'database.db');
      // Made before the folder handed anything down, as a file moved into such a folder is.
      await fs.promises.writeFile(targetPath, 'old database bytes', { mode: mac ? 0o600 : 0o640 });
      handDown(folder);
      assert.deepStrictEqual(sharedWith(targetPath), []);
      const was = identity(targetPath);
      const log: string[] = [];

      await save(targetPath, log);

      assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes');
      assert.notStrictEqual(identity(targetPath), was, 'the file is replaced, as before');
      assert.deepStrictEqual(sharedWith(targetPath), [], 'and gains no entry');
      assert.deepStrictEqual(log, []);

      // The control: the step turned off.
      accessEntryTools.use = null;
      await save(targetPath);
      assert.strictEqual(sharedWith(targetPath).length, 1);
    });
  });

  it('keeps an entry of the file\'s own, where entries read by name are copied', async () => {
    await withScratchDirectory(async (directory) => {
      const targetPath = path.join(directory, 'database.db');
      await fs.promises.writeFile(targetPath, 'old database bytes', { mode: 0o640 });
      share(targetPath);
      const own = sharedWith(targetPath);
      assert.strictEqual(own.length, 1);
      const was = identity(targetPath);
      // macOS reads the old file's entries by name, so there it matters who else can rename on the way to it.
      const forgeable = mac && othersCanRenameIn(fs, directory) !== undefined;
      const log: string[] = [];

      await save(targetPath, log);

      assert.notStrictEqual(identity(targetPath), was);
      assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes');
      if (forgeable) {
        assert.deepStrictEqual(sharedWith(targetPath), []);
        assert.deepStrictEqual(log, ["Access-control entries that let accounts in were not kept on the database's new file."]);
      } else {
        assert.deepStrictEqual(sharedWith(targetPath), own);
        assert.deepStrictEqual(log, []);
        // A second save finds them alike and sets nothing.
        await save(targetPath, log);
        assert.deepStrictEqual(sharedWith(targetPath), own);
      }

      // The control: the step turned off.
      share(targetPath);
      if (sharedWith(targetPath).length === 0) share(targetPath);
      accessEntryTools.use = null;
      await save(targetPath);
      assert.deepStrictEqual(sharedWith(targetPath), []);
    });
  });

  it('replaces a file that has just what its folder hands down, and changes nothing', async () => {
    await withScratchDirectory(async (directory) => {
      const folder = path.join(directory, 'team');
      await fs.promises.mkdir(folder, { mode: 0o755 });
      handDown(folder);
      const targetPath = path.join(folder, 'database.db');
      await fs.promises.writeFile(targetPath, 'old database bytes', { mode: 0o640 });
      const handed = sharedWith(targetPath);
      assert.strictEqual(handed.length, 1);
      const log: string[] = [];

      await save(targetPath, log);

      assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes');
      assert.deepStrictEqual(sharedWith(targetPath), handed);
      assert.deepStrictEqual(log, []);
    });
  });

  it('writes nothing into a directory under its own directory\'s name that hands down an entry its folder does not (Linux)', {
    skip: mac && 'what a directory hands down is read through descriptors on Linux only'
  }, async () => {
    await withScratchDirectory(async (directory) => {
      const folder = path.join(directory, 'open');
      await fs.promises.mkdir(folder);
      await fs.promises.chmod(folder, 0o777);
      const targetPath = path.join(folder, 'new.db');
      const swapping = (spare: string): { files: typeof fs; put: () => boolean } => {
        let put = false;
        const files = new Proxy(fs, {
          get(real, key) {
            if (key !== 'mkdtempSync') return Reflect.get(real, key);
            return (prefix: string) => {
              const made = real.mkdtempSync(prefix);
              if (path.dirname(made) === folder) {
                fs.renameSync(made, `${made}-ours`);
                fs.renameSync(spare, made);
                put = true;
              }
              return made;
            };
          }
        });
        return { files, put: () => put };
      };
      const saveWith = async (files: typeof fs, log: string[]): Promise<{ failure: unknown; written: number }> => {
        let written = 0;
        const failure = await writeDatabaseSnapshotAtomically(files, undefined, targetPath, async (candidate, mode) => {
          written++;
          await fs.promises.writeFile(candidate, 'new database bytes', { flag: 'wx', mode });
        }, undefined, (_level, message) => { log.push(message); }).then(() => undefined, (error: unknown) => error);
        return { failure, written };
      };
      // A directory that hands down an entry the folder does not.
      const spare = path.join(directory, 'spare');
      await fs.promises.mkdir(spare, { mode: 0o700 });
      handDown(spare);
      const log: string[] = [];
      const swapped = swapping(spare);

      const { failure, written } = await saveWith(swapped.files, log);

      assert.strictEqual(swapped.put(), true);
      assert.match(String((failure as Error)?.message), /temporary directory was replaced/);
      assert.strictEqual(written, 0, 'the engine is given no path into it');
      assert.strictEqual(fs.existsSync(targetPath), false);
      assert.deepStrictEqual(log, []);

      // The control: the same save into a folder that hands that entry down itself, with a directory
      // that was made in it put under the name. The new file has what a file made there gets.
      for (const left of await fs.promises.readdir(folder)) await fs.promises.rm(path.join(folder, left), { recursive: true, force: true });
      handDown(folder);
      const there = path.join(folder, 'there');
      await fs.promises.mkdir(there, { mode: 0o700 });
      const madeThere = path.join(folder, 'made-there.db');
      await fs.promises.writeFile(madeThere, '', { mode: 0o666 });
      const same = swapping(there);

      const control = await saveWith(same.files, log);

      assert.strictEqual(same.put(), true);
      assert.strictEqual(control.failure, undefined);
      assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes');
      assert.strictEqual(sharedWith(targetPath).length, 1);
      assert.deepStrictEqual(sharedWith(targetPath), sharedWith(madeThere));
      assert.strictEqual(fs.statSync(targetPath).mode & 0o777, fs.statSync(madeThere).mode & 0o777);
      assert.deepStrictEqual(log, []);
    });
  });

  it('keeps no entry read by name that lets an account in where the folder is on a volume whose rights a server keeps (macOS)', { skip: !mac && 'entries are read by name on macOS only' }, async () => {
    await withScratchDirectory(async (directory) => {
      const targetPath = path.join(directory, 'database.db');
      await fs.promises.writeFile(targetPath, 'old database bytes', { mode: 0o640 });
      share(targetPath);
      const own = sharedWith(targetPath);
      assert.strictEqual(own.length, 1);
      // Only the rule's own reading of these folders, so that the volume decides.
      assert.strictEqual(othersCanRenameIn(fs, directory), undefined);
      const system = BigInt(fs.statfsSync('/').type);
      // A volume of another kind (smbfs) that the system does not mark local, for the destination's folder.
      const files = new Proxy(fs, {
        get(realFs, key) {
          if (key !== 'statfsSync') return Reflect.get(realFs, key);
          return (file: fs.PathLike, options?: fs.StatFsOptions) => {
            const stats = realFs.statfsSync(file, options);
            return String(file) === directory ? { ...stats, type: Number(system + 1n) } : stats;
          };
        }
      });
      const kindOf = volumeKinds.of;
      volumeKinds.of = () => ({ kind: 'smbfs', local: false });
      const log: string[] = [];
      try {
        await writeDatabaseSnapshotAtomically(files, undefined, targetPath, async (candidate, mode) => {
          await fs.promises.writeFile(candidate, 'new database bytes', { flag: 'wx', mode });
        }, undefined, (_level, message) => { log.push(message); });
      } finally {
        volumeKinds.of = kindOf;
      }
      assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes');
      assert.deepStrictEqual(sharedWith(targetPath), []);
      assert.ok(log.includes("Access-control entries that let accounts in were not kept on the database's new file."), String(log));

      // The control: the same folder on the system's own volume keeps the entry.
      share(targetPath);
      await writeDatabaseSnapshotAtomically(fs, undefined, targetPath, async (candidate, mode) => {
        await fs.promises.writeFile(candidate, 'newer database bytes', { flag: 'wx', mode });
      }, undefined, () => {});
      assert.deepStrictEqual(sharedWith(targetPath), own);
    });
  });

  it('keeps an entry that refuses an account when it cannot keep the ones that allow (macOS)', { skip: !mac && 'entries that refuse are a macOS kind' }, async () => {
    await withScratchDirectory(async (directory) => {
      // In a folder everyone may write, the file refuses one account and lets another read, both by entries of its own.
      const folder = path.join(directory, 'open');
      await fs.promises.mkdir(folder);
      await fs.promises.chmod(folder, 0o777);
      const targetPath = path.join(folder, 'database.db');
      await fs.promises.writeFile(targetPath, 'old database bytes', { mode: 0o644 });
      const own = (): void => {
        execFileSync('/bin/chmod', ['+a', 'user:daemon allow read', targetPath]);
        execFileSync('/bin/chmod', ['+a', `user:${other} deny read`, targetPath]);
      };
      own();
      const listed = (): string[] => execFileSync('/bin/ls', ['-lde', targetPath], { encoding: 'utf8' }).split('\n').slice(1).filter((line) => line !== '')
        .map((line) => line.replace(/^ \d+: /, '').replace(' inherited ', ' '));
      assert.deepStrictEqual(listed().sort(), [`user:${other} deny read`, 'user:daemon allow read'].sort());
      const log: string[] = [];

      await save(targetPath, log);

      assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes');
      // The refusal is kept.
      assert.deepStrictEqual(listed(), [`user:${other} deny read`]);
      assert.deepStrictEqual(log, ["Access-control entries that let accounts in were not kept on the database's new file."]);

      // The control: the step turned off.
      execFileSync('/bin/chmod', ['-N', targetPath]);
      own();
      accessEntryTools.use = null;
      await save(targetPath);
      assert.deepStrictEqual(listed(), []);
    });
  });

  it('replaces a file in a folder that hands down an entry refusing every account a file\'s removal (macOS)', { skip: !mac && 'entries that refuse are a macOS kind' }, async () => {
    await withScratchDirectory(async (directory) => {
      // The file was there before the folder handed the entry down, so it has none. A new file with
      // that entry cannot be renamed, by its owner either: kept on the snapshot, it stops the save.
      // That happened in the folder every account can write, where entries are not copied; in the
      // other one the old file's list, which is empty, always replaced the snapshot's.
      for (const [name, mode] of [['open', 0o777], ['mine', 0o755]] as const) {
        const folder = path.join(directory, name);
        await fs.promises.mkdir(folder);
        await fs.promises.chmod(folder, mode);
        const targetPath = path.join(folder, 'database.db');
        await fs.promises.writeFile(targetPath, 'old database bytes', { mode: 0o644 });
        execFileSync('/bin/chmod', ['+a', 'group:everyone deny delete,file_inherit,directory_inherit', folder]);
        const log: string[] = [];

        await save(targetPath, log);

        assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes', name);
        assert.deepStrictEqual(execFileSync('/bin/ls', ['-lde', targetPath], { encoding: 'utf8' }).split('\n').slice(1).filter((line) => line !== ''), [], name);
        assert.deepStrictEqual(log.filter((message) => /access-control/i.test(message)), [], name);
      }
    });
  });

  it('keeps a file\'s own entry beside one whose rights are not printed, and says that one is gone (macOS)', { skip: !mac && 'rights that are not printed are a macOS kind' }, async () => {
    await withScratchDirectory(async (directory) => {
      // A folder that refuses an account the removal of what is in it hands each file an entry whose
      // right is a folder's: `ls` prints none for it on a file. The program that sets entries does
      // not take such an entry ("No permissions specified"), so the file's own is set without it.
      const folder = path.join(directory, 'team');
      await fs.promises.mkdir(folder, { mode: 0o755 });
      execFileSync('/bin/chmod', ['+a', `user:${other} deny delete_child,file_inherit,directory_inherit`, folder]);
      const targetPath = path.join(folder, 'database.db');
      await fs.promises.writeFile(targetPath, 'old database bytes', { mode: 0o600 });
      execFileSync('/bin/chmod', ['+a', 'user:daemon allow read', targetPath]);
      assert.deepStrictEqual(listed(targetPath), ['user:daemon allow read', `user:${other} inherited deny`]);
      const log: string[] = [];

      await save(targetPath, log);

      assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes');
      assert.deepStrictEqual(listed(targetPath), ['user:daemon allow read']);
      assert.deepStrictEqual(log, [refusalLost]);
      // The next save has nothing more to say.
      await save(targetPath, log);
      assert.deepStrictEqual(listed(targetPath), ['user:daemon allow read']);
      assert.deepStrictEqual(log, [refusalLost]);

      // The control: the step turned off.
      accessEntryTools.use = null;
      await save(targetPath);
      assert.deepStrictEqual(listed(targetPath).filter((entry) => entry.includes('daemon')), []);
    });
  });

  it('removes an entry its folder hands down whose rights are not printed (macOS)', { skip: !mac && 'rights that are not printed are a macOS kind' }, async () => {
    await withScratchDirectory(async (directory) => {
      // The file was there before its folder handed anything down, so it has no entry. What the
      // folder hands a new file prints without a right, which can be a right the system goes by.
      const folder = path.join(directory, 'team');
      await fs.promises.mkdir(folder, { mode: 0o755 });
      const targetPath = path.join(folder, 'database.db');
      await fs.promises.writeFile(targetPath, 'old database bytes', { mode: 0o600 });
      execFileSync('/bin/chmod', ['+a', `user:${other} allow delete_child,file_inherit,directory_inherit`, folder]);
      assert.deepStrictEqual(listed(targetPath), []);
      const log: string[] = [];

      await save(targetPath, log);

      assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes');
      assert.deepStrictEqual(listed(targetPath), [], 'and gains no entry');
      assert.deepStrictEqual(log, []);

      // The control: the step turned off.
      accessEntryTools.use = null;
      await save(targetPath);
      assert.deepStrictEqual(listed(targetPath), [`user:${other} inherited allow`]);
    });
  });

  it('says so when an entry of the file\'s own that refuses cannot be written back (macOS)', { skip: !mac && 'rights that are not printed are a macOS kind' }, async () => {
    await withScratchDirectory(async (directory) => {
      const targetPath = path.join(directory, 'database.db');
      await fs.promises.writeFile(targetPath, 'old database bytes', { mode: 0o644 });
      // Stored with a right `ls` has no word for on a file, as the generic rights are.
      execFileSync('/bin/chmod', ['+a', `user:${other} deny delete_child`, targetPath]);
      execFileSync('/bin/chmod', ['+a', 'user:daemon allow read', targetPath]);
      assert.deepStrictEqual(listed(targetPath), [`user:${other} deny`, 'user:daemon allow read']);
      // Entries read by name are copied only where `othersCanRenameIn` finds no folder.
      const forgeable = othersCanRenameIn(fs, directory) !== undefined;
      const log: string[] = [];

      await save(targetPath, log);

      assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes');
      assert.deepStrictEqual(listed(targetPath), forgeable ? [] : ['user:daemon allow read']);
      assert.deepStrictEqual(log, forgeable ? [notKept, refusalLost] : [refusalLost]);

      // A folder can hand down an entry that prints the same but for the word "inherited". The
      // file's own is not that one, so the new file does not pass for having it.
      const folder = path.join(directory, 'team');
      await fs.promises.mkdir(folder, { mode: 0o755 });
      const inFolder = path.join(folder, 'database.db');
      await fs.promises.writeFile(inFolder, 'old database bytes', { mode: 0o644 });
      execFileSync('/bin/chmod', ['+a', `user:${other} deny delete_child`, inFolder]);
      execFileSync('/bin/chmod', ['+a', `user:${other} deny delete_child,file_inherit,directory_inherit`, folder]);
      assert.deepStrictEqual(listed(inFolder), [`user:${other} deny`]);
      log.length = 0;

      await save(inFolder, log);

      assert.deepStrictEqual(listed(inFolder), []);
      assert.deepStrictEqual(log, [refusalLost]);
    });
  });

  it('asks the program again when it does not find the descriptor it was handed (macOS)', { skip: !mac && 'entries are set through /dev/fd on macOS only' }, async (t) => {
    await withScratchDirectory(async (directory) => {
      // Measured on macOS 27.2 while other processes make and remove files: `chmod` answers that
      // `/dev/fd/3` is not there, although it was handed that descriptor, and finds it when asked again.
      let refuse = 0;
      const asked: string[] = [];
      const spawnSync = childProcess.spawnSync;
      t.mock.method(childProcess, 'spawnSync', ((...args: unknown[]) => {
        if (args[0] === '/bin/chmod') {
          asked.push((args[1] as string[])[0]);
          if (refuse > 0) {
            refuse--;
            return { pid: 0, output: [null, '', ''], stdout: '', stderr: '', status: 1, signal: null };
          }
        }
        return (spawnSync as (...given: unknown[]) => unknown)(...args);
      }) as typeof childProcess.spawnSync);

      // An entry to remove: the folder's, from a file that had none.
      const folder = path.join(directory, 'team');
      await fs.promises.mkdir(folder, { mode: 0o755 });
      const targetPath = path.join(folder, 'database.db');
      await fs.promises.writeFile(targetPath, 'old database bytes', { mode: 0o600 });
      handDown(folder);
      const log: string[] = [];
      // One refusal here, so that two tries are left for the system itself, which refuses now and then.
      refuse = 1;
      await save(targetPath, log);
      assert.deepStrictEqual(sharedWith(targetPath), []);
      assert.deepStrictEqual(log, []);
      assert.deepStrictEqual(asked.slice(0, 2), ['-N', '-N']);
      assert.ok(asked.length <= 3, String(asked));

      // An entry to set: the file's own, where entries are copied.
      const ownPath = path.join(directory, 'database.db');
      await fs.promises.writeFile(ownPath, 'old database bytes', { mode: 0o640 });
      share(ownPath);
      if (othersCanRenameIn(fs, directory) === undefined) {
        asked.length = 0;
        refuse = 1;
        await save(ownPath, log);
        assert.deepStrictEqual(sharedWith(ownPath), [`user:${other} allow read`]);
        assert.deepStrictEqual(log, []);
        assert.deepStrictEqual(asked.slice(0, 2), ['-E', '-E']);
        assert.ok(asked.length <= 3, String(asked));
      }

      // Refused every time, the save fails as it does for a list the program does not take, after three tries.
      asked.length = 0;
      refuse = Infinity;
      await assert.rejects(save(targetPath, log), /could not be given the access-control entries/);
      assert.deepStrictEqual(asked, ['-N', '-N', '-N']);
      assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes', 'the file is the one the first save left');
      refuse = 0;
    });
  });

  it('takes an entry the folder handed down and the same entry put on the file for the same (macOS)', { skip: !mac && 'where an entry came from is listed on macOS only' }, async (t) => {
    await withScratchDirectory(async (directory) => {
      const folder = path.join(directory, 'team');
      await fs.promises.mkdir(folder, { mode: 0o755 });
      const targetPath = path.join(folder, 'database.db');
      // The file was there before the folder handed anything down, and was given by hand what the folder now gives.
      await fs.promises.writeFile(targetPath, 'old database bytes', { mode: 0o600 });
      share(targetPath);
      // Exactly the right the file has by hand: on a folder it reads "list", on what is made in it "read".
      execFileSync('/bin/chmod', ['+a', `user:${other} allow read,file_inherit,directory_inherit`, folder]);
      assert.deepStrictEqual(execFileSync('/bin/ls', ['-lde', targetPath], { encoding: 'utf8' }).split('\n').slice(1, 2), [` 0: user:${other} allow read`]);
      const started: string[] = [];
      const start = childProcess.spawnSync;
      t.mock.method(childProcess, 'spawnSync', ((...args: unknown[]) => {
        started.push(String(args[0]));
        return (start as (...given: unknown[]) => unknown)(...args);
      }) as typeof childProcess.spawnSync);

      await save(targetPath);

      // One look at both files, which lets the same account do the same: nothing is set.
      assert.deepStrictEqual(started.filter((program) => program === '/bin/chmod'), []);
      assert.deepStrictEqual(sharedWith(targetPath), [`user:${other} allow read`]);
    });
  });

  it('does not take a line of a file\'s name for an entry (macOS)', { skip: !mac && 'entries are read from a listing that prints names on macOS only' }, async () => {
    await withScratchDirectory(async (directory) => {
      // A name whose second line reads like an entry that lets everyone read the file, in a folder
      // that hands an entry down: the new file then differs from the old one, and is given the old one's.
      const folder = path.join(directory, 'team');
      await fs.promises.mkdir(folder, { mode: 0o755 });
      const targetPath = path.join(folder, 'database\n 0: group:everyone allow read');
      await fs.promises.writeFile(targetPath, 'old database bytes', { mode: 0o600 });
      handDown(folder);
      const listed = (file: string): string[] => execFileSync('/bin/ls', ['-ldeq', file], { encoding: 'utf8' }).split('\n').slice(1).filter((line) => line !== '');
      assert.deepStrictEqual(listed(targetPath), []);
      const log: string[] = [];

      await save(targetPath, log);

      assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes');
      assert.deepStrictEqual(listed(targetPath), [], 'the new file has no entry, as the old one had none');
      assert.deepStrictEqual(log, []);
    });
  });

  it('counts a folder that carries entries as one another account may rename in (macOS)', { skip: !mac && 'entries leave the mode as it is on macOS only' }, async () => {
    await withScratchDirectory(async (directory) => {
      const folder = path.join(directory, 'shared');
      await fs.promises.mkdir(folder, { mode: 0o755 });
      const above = othersCanRenameIn(fs, folder);
      execFileSync('/bin/chmod', ['+a', `user:${other} allow add_file,delete_child,list,search`, folder]);
      assert.strictEqual(fs.statSync(folder).mode & 0o777, 0o755);
      // By its owner and mode alone it is this account's own.
      assert.strictEqual(othersCanRenameIn(fs, folder, process.platform, false), othersCanRenameIn(fs, directory, process.platform, false));
      assert.strictEqual(othersCanRenameIn(fs, folder), above ?? folder);
      assert.strictEqual(foldersOthersMayChange([directory, folder])?.includes(folder), true);
      // An entry that refuses, as on every home folder, and one that only lets read: nobody can rename by them.
      const home = path.join(directory, 'home');
      await fs.promises.mkdir(home, { mode: 0o755 });
      execFileSync('/bin/chmod', ['+a', 'group:everyone deny delete', home]);
      execFileSync('/bin/chmod', ['+a', `user:${other} allow list,search,readattr,file_inherit,directory_inherit`, home]);
      assert.strictEqual(foldersOthersMayChange([home])?.length, 0);
      assert.strictEqual(othersCanRenameIn(fs, home), above);
    });
  });
});

describe('the stored list of a file that a save replaces, copied through descriptors (macOS)', { skip: !mac && 'the stored list is read through descriptors on macOS only' }, () => {
  beforeEach(() => { accessEntryTools.use = undefined; accessEntryTools.storedLists = undefined; });

  it('takes the entries off a directory under its own directory\'s name before anything is made in it, and gives a new file what its folder gives', async (t) => {
    const told = (failure: unknown): string => [failure, ...((failure as AggregateError | undefined)?.errors ?? [])].map((error) => String((error as Error | undefined)?.message)).join(' / ');
    // Right after a program made the directory with nothing its folder hands down.
    let onMade = (_name: string): void => {};
    const making = onMadeBare(t, (name, kind) => { if (kind === 'directory') onMade(name); });
    for (const stage of [true, false]) {
      for (const kind of ['not put', 'not put, its folder hands one down', 'not put, its folder hands down several', 'put, with none', 'put, with one its folder does not hand down', 'put, with one for files only',
        'put, with one more than its folder hands down', 'put, with one another folder handed down'] as const) {
        // A directory put under its name is taken for its own only where no program makes it with nothing its folder hands down.
        for (const asBefore of kind.startsWith('not put') ? [false] : [true, false]) await withScratchDirectory(async (directory) => {
          // A folder every account may write: a save there checks its private directory before the snapshot holds anything.
          const folder = path.join(directory, 'open');
          await fs.promises.mkdir(folder);
          await fs.promises.chmod(folder, 0o777);
          if (kind === 'not put, its folder hands one down' || kind.startsWith('put, with one more') || kind.startsWith('put, with one another')) {
            execFileSync('/bin/chmod', ['+a', 'nobody allow read,file_inherit,directory_inherit', folder]);
          }
          if (kind === 'not put, its folder hands down several') {
            // Each kind of entry: one that refuses, one it keeps to itself, one handed to the next level only, one
            // that applies only below it, one for files only.
            for (const given of ['user:nobody deny delete,directory_inherit', 'user:nobody allow read', 'group:staff allow list,add_file,directory_inherit,limit_inherit',
              'user:nobody allow read,file_inherit,directory_inherit,only_inherit', 'group:staff allow read,file_inherit']) {
              execFileSync('/bin/chmod', ['+a', given, folder]);
            }
          }
          const spare = path.join(directory, 'spare');
          if (kind === 'put, with one another folder handed down') {
            const other = path.join(directory, 'other');
            await fs.promises.mkdir(other);
            execFileSync('/bin/chmod', ['+a', 'group:everyone allow read,file_inherit,directory_inherit', other]);
            await fs.promises.mkdir(path.join(other, 'spare'), 0o700);
            await fs.promises.rename(path.join(other, 'spare'), spare);
          } else {
            await fs.promises.mkdir(spare, 0o700);
          }
          if (kind === 'put, with one its folder does not hand down') execFileSync('/bin/chmod', ['+a', 'nobody allow read,file_inherit,directory_inherit', spare]);
          // Handed to files and not to directories: not what a directory made in the folder has either.
          if (kind === 'put, with one for files only') execFileSync('/bin/chmod', ['+a', 'nobody allow read,file_inherit', spare]);
          // What the folder hands a new directory, and one more.
          if (kind === 'put, with one more than its folder hands down') {
            execFileSync('/bin/chmod', ['+ai', 'user:nobody allow read,file_inherit,directory_inherit', spare]);
            execFileSync('/bin/chmod', ['+a', 'group:everyone allow read,file_inherit,directory_inherit', spare]);
          }
          let put = false;
          let putAt: string | undefined;
          making.asBefore = asBefore;
          onMade = (name) => {
            const made = path.join(fs.realpathSync(folder), name);
            if (kind.startsWith('not put')) return;
            fs.renameSync(made, `${made}-ours`);
            fs.renameSync(spare, made);
            put = true;
            putAt = made;
          };
          // What the snapshot's file and the directory it is in let in when that file is opened to be written.
          const opened: string[][] = [];
          const lettingIn = (fd: number): string[] => (macStoredListTools!.read([{ fd, path: '' }])?.[0] ?? ['no answer'])
            .filter((entry) => entry === 'no answer' || (parseInt(entry.slice(32, 34), 16) & 0x0f) !== 2);
          const files = new Proxy(fs, {
            get(real, key) {
              if (key === 'promises') {
                return new Proxy(real.promises, {
                  get(promises, name) {
                    if (name !== 'open') return Reflect.get(promises, name);
                    return async (file: fs.PathLike, ...rest: unknown[]) => {
                      const handle = await (promises.open as (...given: unknown[]) => Promise<fs.promises.FileHandle>)(file, ...rest);
                      if (path.basename(String(file)) === 'new.db' && path.dirname(String(file)) !== fs.realpathSync(folder)) {
                        const around = fs.openSync(path.dirname(String(file)), 'r');
                        try {
                          opened.push([...lettingIn(handle.fd), ...lettingIn(around)]);
                        } finally {
                          fs.closeSync(around);
                        }
                      }
                      return handle;
                    };
                  }
                });
              }
              if (key !== 'mkdtempSync') return Reflect.get(real, key);
              return (prefix: string) => {
                const made = real.mkdtempSync(prefix);
                if (!kind.startsWith('not put') && path.dirname(made) === fs.realpathSync(folder)) {
                  real.renameSync(made, `${made}-ours`);
                  real.renameSync(spare, made);
                  put = true;
                }
                return made;
              };
            }
          });
          const targetPath = path.join(folder, 'new.db');
          const log: string[] = [];

          const failure = await writeDatabaseSnapshotAtomically(files, undefined, targetPath, async (candidate, mode) => {
            await fs.promises.writeFile(candidate, 'new database bytes', { flag: 'wx', mode });
          }, undefined, (_level, message) => { log.push(message); }, undefined, undefined, stage).then(() => undefined, (error: unknown) => error);
          making.asBefore = false;

          const what = `${kind} (${stage ? 'staged' : 'an engine in this process'}${asBefore ? ', made as before' : ''})`;
          assert.strictEqual(put, !kind.startsWith('not put'), what);
          if (put && !asBefore) {
            // Not the directory the program made: refused, and what is under its name is left as it was.
            assert.match(told(failure), /temporary directory was replaced/, what);
            assert.strictEqual(fs.existsSync(targetPath), false, what);
            assert.deepStrictEqual(fs.readdirSync(putAt!), [], what);
            return;
          }
          assert.strictEqual(told(failure), 'undefined', what);
          assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes', what);
          assert.deepStrictEqual(log, [], what);
          // Opened to be written once, in a directory without an entry that lets an account in, and with none itself.
          assert.deepStrictEqual(opened, [[]], what);
          // The new file has what a file made in the folder has.
          const probe = path.join(folder, 'probe');
          await fs.promises.writeFile(probe, '');
          const list = (file: string): string[] | undefined => {
            const fd = fs.openSync(file, 'r');
            try {
              return macStoredListTools!.read([{ fd, path: '' }])?.[0];
            } finally {
              fs.closeSync(fd);
            }
          };
          assert.deepStrictEqual(list(targetPath), list(probe), what);
        });
      }
    }
  });

  const save = async (targetPath: string, log: string[] = []): Promise<void> => {
    await writeDatabaseSnapshotAtomically(fs, undefined, targetPath, async (candidate, mode) => {
      await fs.promises.writeFile(candidate, 'new database bytes', { flag: 'wx', mode });
    }, undefined, (_level, message) => { log.push(message); });
  };
  /** A file's entries as they are stored: the id, the kind and flags, and the rights of each. */
  const stored = (file: string): string[] => {
    const fd = fs.openSync(file, 'r');
    try {
      const read = macStoredListTools!.read([{ fd, path: file }]);
      assert.ok(read, 'the stored list is read');
      return read[0];
    } finally {
      fs.closeSync(fd);
    }
  };
  const identity = (file: string): bigint => fs.statSync(file, { bigint: true }).ino;

  it('gives the new file the stored entries as they are: one that is only handed down, and a right without a word', async () => {
    await withScratchDirectory(async (directory) => {
      const targetPath = path.join(directory, 'database.db');
      const make = async (): Promise<string[]> => {
        await fs.promises.rm(targetPath, { force: true });
        await fs.promises.writeFile(targetPath, 'old database bytes', { mode: 0o640 });
        // An entry that is only to be handed down, and a right `ls` has no word for.
        execFileSync('/bin/chmod', ['+a', `user:${other} allow read,write,file_inherit,directory_inherit,only_inherit`, targetPath]);
        execFileSync('/bin/chmod', ['+a', `user:${other} deny delete_child`, targetPath]);
        return stored(targetPath);
      };
      const before = await make();
      assert.strictEqual(before.length, 2);
      const was = identity(targetPath);
      const log: string[] = [];

      await save(targetPath, log);

      assert.notStrictEqual(identity(targetPath), was, 'the file is replaced');
      assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes');
      assert.deepStrictEqual(stored(targetPath), before);
      assert.deepStrictEqual(log, []);
      // A second save finds them alike.
      await save(targetPath, log);
      assert.deepStrictEqual(stored(targetPath), before);
      assert.deepStrictEqual(log, []);

      // The control: the route by `ls` and `chmod`.
      assert.deepStrictEqual(await make(), before);
      accessEntryTools.storedLists = false;
      await save(targetPath);
      assert.notDeepStrictEqual(stored(targetPath), before);
    });
  });

  it('copies entries that allow and entries that refuse in a folder every account can write', async () => {
    await withScratchDirectory(async (directory) => {
      // The old file is opened and compared with the one the save resolved, so no name is trusted.
      const folder = path.join(directory, 'open');
      await fs.promises.mkdir(folder);
      await fs.promises.chmod(folder, 0o777);
      const targetPath = path.join(folder, 'database.db');
      await fs.promises.writeFile(targetPath, 'old database bytes', { mode: 0o644 });
      execFileSync('/bin/chmod', ['+a', 'user:daemon allow read', targetPath]);
      execFileSync('/bin/chmod', ['+a', `user:${other} deny read`, targetPath]);
      const before = stored(targetPath);
      assert.strictEqual(before.length, 2);
      const log: string[] = [];

      await save(targetPath, log);

      assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes');
      assert.deepStrictEqual(stored(targetPath), before);
      assert.deepStrictEqual(log.filter((message) => /access-control/i.test(message)), []);
    });
  });

  it('removes what the folder hands the new file when the old one has none', async () => {
    await withScratchDirectory(async (directory) => {
      const folder = path.join(directory, 'team');
      await fs.promises.mkdir(folder, { mode: 0o755 });
      const targetPath = path.join(folder, 'database.db');
      await fs.promises.writeFile(targetPath, 'old database bytes', { mode: 0o600 });
      handDown(folder);
      assert.deepStrictEqual(stored(targetPath), []);
      const log: string[] = [];

      await save(targetPath, log);

      assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes');
      assert.deepStrictEqual(stored(targetPath), []);
      assert.deepStrictEqual(log, []);

      // The control: the step turned off.
      accessEntryTools.use = null;
      await save(targetPath);
      assert.strictEqual(stored(targetPath).length, 1);
    });
  });

  it('keeps an entry for an id the system cannot name', async () => {
    await withScratchDirectory(async (directory) => {
      const targetPath = path.join(directory, 'database.db');
      await fs.promises.writeFile(targetPath, 'old database bytes', { mode: 0o644 });
      // As a deleted account leaves: an id no account has, refused reading (kind 2, right 2).
      const orphan = 'abcdefab0000000000000000000000070200000002000000';
      const fd = fs.openSync(targetPath, 'r+');
      try {
        assert.strictEqual(macStoredListTools!.write(fd, [orphan]), true);
      } finally {
        fs.closeSync(fd);
      }
      assert.deepStrictEqual(stored(targetPath), [orphan]);
      const log: string[] = [];

      await save(targetPath, log);

      assert.deepStrictEqual(stored(targetPath), [orphan]);
      assert.deepStrictEqual(log, []);
    });
  });

  it('carries the flags a list has of its own', async () => {
    await withScratchDirectory(async (directory) => {
      const targetPath = path.join(directory, 'database.db');
      await fs.promises.writeFile(targetPath, 'old database bytes', { mode: 0o644 });
      // A list can say of itself that it takes nothing its folder hands down: no entry holds that.
      const list = ['flags:00020000', 'ffffeeeeddddccccbbbbaaaafffffffe0100000002000000'];
      const fd = fs.openSync(targetPath, 'r+');
      try {
        assert.strictEqual(macStoredListTools!.write(fd, list), true);
      } finally {
        fs.closeSync(fd);
      }
      assert.deepStrictEqual(stored(targetPath), list);
      const log: string[] = [];

      await save(targetPath, log);

      assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes');
      assert.deepStrictEqual(stored(targetPath), list);
      assert.deepStrictEqual(log, []);
    });
  });

  it('goes by `ls` and `chmod` when the stored list gives no answer, as where there is no Ruby', async (t) => {
    await withScratchDirectory(async (directory) => {
      const targetPath = path.join(directory, 'database.db');
      await fs.promises.writeFile(targetPath, 'old database bytes', { mode: 0o640 });
      share(targetPath);
      const own = sharedWith(targetPath);
      assert.strictEqual(own.length, 1);
      const asked: string[] = [];
      const spawnSync = childProcess.spawnSync;
      t.mock.method(childProcess, 'spawnSync', ((...args: unknown[]) => {
        asked.push(String(args[0]));
        if (args[0] === '/usr/bin/ruby') {
          return { pid: 0, output: [], stdout: '', stderr: '', status: null, signal: null, error: Object.assign(new Error('spawnSync /usr/bin/ruby ENOENT'), { code: 'ENOENT' }) };
        }
        return (spawnSync as (...given: unknown[]) => unknown)(...args);
      }) as typeof childProcess.spawnSync);
      // And no runtime bundled (the universal package): no program reads the stored list.
      const was = runtimeWriteLock.binary;
      t.after(() => { runtimeWriteLock.binary = was; });
      runtimeWriteLock.binary = null;
      const forgeable = othersCanRenameIn(fs, directory) !== undefined;
      const log: string[] = [];

      await save(targetPath, log);

      assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes');
      assert.deepStrictEqual(sharedWith(targetPath), forgeable ? [] : own);
      // Asked to make the save's own directory, then for its entries and for the database, then the other programs for the rest of this save.
      assert.strictEqual(asked.filter((program) => program === '/usr/bin/ruby').length, 3);
      assert.ok(asked.includes('/bin/chmod') || forgeable, String(asked));
      // The save says that it did not go by the stored list, once.
      assert.strictEqual(log.filter((message) => message.includes('could not be read as they are stored')).length, 1, String(log));
    });
  });

  it('keeps for an export the entries that refuse of a destination this account cannot open, read by name', async () => {
    await withScratchDirectory(async (directory) => {
      const destination = path.join(directory, 'destination');
      fs.writeFileSync(destination, 'old');
      execFileSync('/bin/chmod', ['+a', 'group:everyone deny write', destination]);
      fs.chmodSync(destination, 0o000);
      const made = path.join(directory, 'made');
      const fd = fs.openSync(made, 'wx', 0o600);
      try {
        accessEntryTools.use = undefined;
        const opened = fs.statSync(destination, { bigint: true });
        assert.throws(() => fs.closeSync(fs.openSync(destination, 'r')), { code: 'EACCES' });
        // Read, so not the answer of a file whose entries were not looked at.
        assert.strictEqual(keepAccessEntriesQuietly(fs, { path: destination, dev: opened.dev, ino: opened.ino }, { fd, path: made }), undefined);
        assert.match(execFileSync('/bin/ls', ['-le', made], { encoding: 'utf8' }), /0: group:everyone deny write/);
      } finally {
        fs.closeSync(fd);
        fs.chmodSync(destination, 0o600);
      }
    });
  });

  it('keeps for an export the entries that let accounts in of a destination this account cannot open, read by its name in one look with its device and number', async (t) => {
    await withScratchDirectory(async (directory) => {
      const destination = path.join(directory, 'destination');
      fs.writeFileSync(destination, 'old');
      execFileSync('/bin/chmod', ['+a', 'user:nobody allow read', destination]);
      fs.chmodSync(destination, 0o000);
      const made = path.join(directory, 'made');
      const fd = fs.openSync(made, 'wx', 0o600);
      const warned: string[] = [];
      t.mock.method(console, 'warn', (message: unknown) => { warned.push(String(message)); });
      exportAllowsNotKept.said = false;
      const was = runtimeWriteLock.binary;
      // The bundled runtime reads the list by name, whichever way the test's saves take their lock.
      runtimeWriteLock.binary = nativeBinaryPathFor(process.cwd());
      try {
        accessEntryTools.use = undefined;
        const opened = fs.statSync(destination, { bigint: true });
        assert.throws(() => fs.closeSync(fs.openSync(destination, 'r')), { code: 'EACCES' });
        assert.strictEqual(keepAccessEntriesQuietly(fs, { path: destination, dev: opened.dev, ino: opened.ino }, { fd, path: made }), undefined);
        assert.match(execFileSync('/bin/ls', ['-le', made], { encoding: 'utf8' }), /\n 0: user:nobody allow read\n/);
        assert.strictEqual(warned.length, 0, String(warned));
        clearEntries(made);
        // Another file at the name than the one the save resolved: nothing is taken from it.
        const other = path.join(directory, 'other');
        fs.writeFileSync(other, 'other');
        execFileSync('/bin/chmod', ['+a', 'user:nobody allow write', other]);
        fs.chmodSync(other, 0o000);
        assert.strictEqual(keepAccessEntriesQuietly(fs, { path: other, dev: opened.dev, ino: opened.ino }, { fd, path: made }), undefined);
        assert.doesNotMatch(execFileSync('/bin/ls', ['-le', made], { encoding: 'utf8' }), /\n 0: /);
        fs.chmodSync(other, 0o600);
        // Control, without the bundled runtime: read by name with `ls`, the entry that lets an account in is left out, and the log says so once.
        runtimeWriteLock.binary = null;
        keepAccessEntriesQuietly(fs, { path: destination, dev: opened.dev, ino: opened.ino }, { fd, path: made });
        keepAccessEntriesQuietly(fs, { path: destination, dev: opened.dev, ino: opened.ino }, { fd, path: made });
        assert.doesNotMatch(execFileSync('/bin/ls', ['-le', made], { encoding: 'utf8' }), /allow/);
        assert.strictEqual(warned.filter((message) => message.includes('could not be read as they are stored')).length, 1, String(warned));
      } finally {
        runtimeWriteLock.binary = was;
        fs.closeSync(fd);
        fs.chmodSync(destination, 0o600);
      }
    });
  });

  it('gives the old group of a destination this account cannot open an entry of its own on an export of another group, so that the mode is not cut', async (t) => {
    await withScratchDirectory(async (directory) => {
      const made = path.join(directory, 'made');
      const fd = fs.openSync(made, 'wx', 0o600);
      const madeGid = fs.fstatSync(fd).gid;
      const otherGid = process.getgroups?.().find((gid) => gid !== madeGid);
      if (otherGid === undefined) {
        fs.closeSync(fd);
        t.skip('this account is in one group only');
        return;
      }
      const destination = path.join(directory, 'destination');
      fs.writeFileSync(destination, 'old');
      fs.chownSync(destination, -1, otherGid);
      // Others may read it; its group and its owner, this account, may not.
      fs.chmodSync(destination, 0o004);
      try {
        accessEntryTools.use = undefined;
        assert.throws(() => fs.closeSync(fs.openSync(destination, 'r')), { code: 'EACCES' });
        const opened = fs.statSync(destination, { bigint: true });
        // The group bits a mode then has: what the old group had of what others get.
        assert.strictEqual(keepAccessEntriesQuietly(fs, { path: destination, dev: opened.dev, ino: opened.ino }, { fd, path: made }), 0);
        assert.match(execFileSync('/bin/ls', ['-le', made], { encoding: 'utf8' }), /\n 0: group:\S+ deny read(,readextattr)?\n/);
        clearEntries(made);
        // The name now leads to a file other than the one opened: nothing is built from it.
        const swapped = path.join(directory, 'moved');
        fs.writeFileSync(swapped, 'other');
        fs.chownSync(swapped, -1, otherGid);
        fs.chmodSync(swapped, 0o064);
        assert.strictEqual(keepAccessEntriesQuietly(fs, { path: swapped, dev: opened.dev, ino: opened.ino }, { fd, path: made }), undefined);
        assert.doesNotMatch(execFileSync('/bin/ls', ['-le', made], { encoding: 'utf8' }), /\n 0: /);
        // Control: a destination of the new file's group gets no such entry.
        fs.chownSync(destination, -1, madeGid);
        const ownGroup = fs.statSync(destination, { bigint: true });
        assert.strictEqual(keepAccessEntriesQuietly(fs, { path: destination, dev: ownGroup.dev, ino: ownGroup.ino }, { fd, path: made }), undefined);
        assert.doesNotMatch(execFileSync('/bin/ls', ['-le', made], { encoding: 'utf8' }), /deny/);
      } finally {
        fs.closeSync(fd);
        fs.chmodSync(destination, 0o600);
      }
    });
  });

  it('gives the old group an entry of its own on a new file of another group where the stored list of the old file gives no answer and its entries are read by name', async (t) => {
    await withScratchDirectory(async (directory) => {
      const made = path.join(directory, 'made');
      const fd = fs.openSync(made, 'wx', 0o600);
      const madeGid = fs.fstatSync(fd).gid;
      const otherGid = process.getgroups?.().find((gid) => gid !== madeGid);
      if (otherGid === undefined) {
        fs.closeSync(fd);
        t.skip('this account is in one group only');
        return;
      }
      const target = path.join(directory, 'database.db');
      fs.writeFileSync(target, 'old');
      fs.chownSync(target, -1, otherGid);
      // Others may read it; its group and its owner, this account, may not, so the stored-list programs give no
      // answer. (A save itself stops earlier on such a file, where it reads the file's first bytes.)
      fs.chmodSync(target, 0o004);
      const log: string[] = [];
      const keep = (): ReturnType<typeof keepAccessEntries> => {
        const opened = fs.statSync(target, { bigint: true });
        return keepAccessEntries(fs, { path: target, dev: opened.dev, ino: opened.ino }, { fd, path: made }, () => false, (message) => { log.push(message); });
      };
      try {
        accessEntryTools.use = undefined;
        assert.throws(() => fs.closeSync(fs.openSync(target, 'r')), { code: 'EACCES' });
        // The group bits a mode then has: what the old group had of what others get.
        assert.strictEqual(keep(), 0);
        assert.match(execFileSync('/bin/ls', ['-le', made], { encoding: 'utf8' }), /\n 0: group:\S+ deny read(,readextattr)?\n/);
        // Control: a file of the new file's group gets no such entry.
        clearEntries(made);
        fs.chownSync(target, -1, madeGid);
        assert.strictEqual(keep(), undefined);
        assert.doesNotMatch(execFileSync('/bin/ls', ['-le', made], { encoding: 'utf8' }), /deny/);
      } finally {
        fs.closeSync(fd);
        fs.chmodSync(target, 0o600);
      }
    });
  });

  it('reads what `chmod` set as the bytes the system stores, and sets bytes that `ls` then lists', async () => {
    await withScratchDirectory(async (directory) => {
      const file = path.join(directory, 'database.db');
      await fs.promises.writeFile(file, 'bytes');
      // "everyone" has one id on every Mac. Kind 2 refuses and kind 1 allows; right 8 is execute and right 2 is read.
      const refusesExecute = 'abcdefabcdefabcdefabcdef0000000c0200000008000000';
      const allowsRead = 'abcdefabcdefabcdefabcdef0000000c0100000002000000';
      execFileSync('/bin/chmod', ['+a', 'everyone allow read', file]);
      execFileSync('/bin/chmod', ['+a', 'everyone deny execute', file]);
      assert.deepStrictEqual(stored(file), [refusesExecute, allowsRead]);

      execFileSync('/bin/chmod', ['-N', file]);
      assert.deepStrictEqual(stored(file), []);
      const fd = fs.openSync(file, 'r+');
      try {
        assert.strictEqual(macStoredListTools!.write(fd, [refusesExecute, allowsRead]), true);
      } finally {
        fs.closeSync(fd);
      }
      const listed = execFileSync('/bin/ls', ['-le', file], { encoding: 'utf8' }).split('\n').slice(1).map((line) => line.trim()).filter((line) => line !== '');
      assert.deepStrictEqual(listed, ['0: group:everyone deny execute', '1: group:everyone allow read']);
    });
  });

  it('gives no answer about a list the system does not let it read', async (t) => {
    if (process.getuid?.() === 0) {
      t.skip('the system lets root read any list');
      return;
    }
    await withScratchDirectory(async (directory) => {
      const file = path.join(directory, 'database.db');
      await fs.promises.writeFile(file, 'bytes');
      const fd = fs.openSync(file, 'r+');
      try {
        assert.deepStrictEqual(macStoredListTools!.read([{ fd, path: file }]), [[]]);
        // A save does not get this far: with this entry its own look at the file fails first.
        execFileSync('/bin/chmod', ['+a', `user:${os.userInfo().username} deny readsecurity`, file]);
        try {
          assert.strictEqual(macStoredListTools!.read([{ fd, path: file }]), undefined, 'refused is not "no list"');
        } finally {
          // Through the descriptor: by its name the file cannot be looked at now, also not to remove it.
          assert.strictEqual(macStoredListTools!.write(fd, []), true);
        }
        assert.deepStrictEqual(macStoredListTools!.read([{ fd, path: file }]), [[]]);
      } finally {
        fs.closeSync(fd);
      }
    });
  });

  it('fails the save when the stored list is read and cannot be set, and does not go on to `ls` and `chmod`', async (t) => {
    await withScratchDirectory(async (directory) => {
      const targetPath = path.join(directory, 'database.db');
      await fs.promises.writeFile(targetPath, 'old database bytes', { mode: 0o640 });
      share(targetPath);
      const before = stored(targetPath);
      assert.strictEqual(before.length, 1);
      const asked: string[] = [];
      const spawnSync = childProcess.spawnSync;
      t.mock.method(childProcess, 'spawnSync', ((...args: unknown[]) => {
        asked.push(String(args[0]));
        return (spawnSync as (...given: unknown[]) => unknown)(...args);
      }) as typeof childProcess.spawnSync);
      const refused = t.mock.method(macStoredListTools!, 'write', () => false);

      await assert.rejects(save(targetPath), /could not be given the access-control entries/);

      assert.strictEqual(refused.mock.callCount(), 1);
      assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'old database bytes');
      assert.deepStrictEqual(stored(targetPath), before);
      assert.ok(!asked.includes('/bin/chmod'), String(asked));
      assert.deepStrictEqual(await fs.promises.readdir(directory), ['database.db']);
    });
  });

  // The bundled runtime of this platform, as the editor starts it.
  const runtime = nativeBinaryPathFor(path.resolve(__dirname, '..', '..'));
  /** The system Ruby, as where it gives no answer, while `asked` records each program started. */
  const withoutRuby = (t: { mock: { method: typeof import('node:test').mock.method } }, asked: string[] = []): string[] => {
    const spawnSync = childProcess.spawnSync;
    t.mock.method(childProcess, 'spawnSync', ((...args: unknown[]) => {
      asked.push(String(args[0]));
      if (args[0] === '/usr/bin/ruby') {
        return { pid: 0, output: [], stdout: '', stderr: '', status: null, signal: null, error: Object.assign(new Error('spawnSync /usr/bin/ruby ENOENT'), { code: 'ENOENT' }) };
      }
      return (spawnSync as (...given: unknown[]) => unknown)(...args);
    }) as typeof childProcess.spawnSync);
    return asked;
  };
  const list = (file: string): string[] | undefined => {
    const fd = fs.openSync(file, 'r');
    try {
      return macStoredListTools!.read([{ fd, path: '' }])?.[0];
    } finally {
      fs.closeSync(fd);
    }
  };
  // As stored: an entry for nobody that allows read and write and is only handed down, and one that refuses
  // nobody execute and a generic write. `ls` shows neither as it is stored.
  /**
   * The engine of a save: in this process it makes its file with the mode it is given; another program
   * (`stage`) writes into an empty file under the name, or makes one with its own mode, as SQLite does.
   */
  const engine = (stage: boolean) => async (candidate: string, mode: number): Promise<void> => {
    const there = stage && fs.existsSync(candidate) && fs.statSync(candidate).size === 0;
    await fs.promises.writeFile(candidate, 'new database bytes', there ? { flag: 'r+' } : { flag: 'wx', mode: stage ? 0o644 : mode });
  };
  const handedOnly = 'ffffeeeeddddccccbbbbaaaafffffffe6101000006000000';
  const refusesGeneric = 'ffffeeeeddddccccbbbbaaaafffffffe0200000008008000';

  it('copies the stored list through the bundled runtime where the system Ruby gives no answer', { skip: (runtime === null || !fs.existsSync(runtime)) && 'no bundled runtime here' }, async (t) => {
    const was = runtimeWriteLock.binary;
    t.after(() => { runtimeWriteLock.binary = was; });
    for (const ruby of [true, false]) {
      await withScratchDirectory(async (directory) => {
        const targetPath = path.join(directory, 'database.db');
        await fs.promises.writeFile(targetPath, 'old database bytes', { mode: 0o640 });
        runtimeWriteLock.binary = null;
        const fd = fs.openSync(targetPath, 'r');
        try {
          assert.strictEqual(macStoredListTools!.write(fd, [handedOnly, refusesGeneric]), true);
        } finally {
          fs.closeSync(fd);
        }
        // The control: the system Ruby, and no runtime. Otherwise the runtime, and no Ruby.
        const asked: string[] = [];
        if (!ruby) {
          runtimeWriteLock.binary = runtime;
          withoutRuby(t, asked);
        }
        const log: string[] = [];

        await save(targetPath, log);

        const what = ruby ? 'the system Ruby' : 'the bundled runtime';
        assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes', what);
        assert.deepStrictEqual(list(targetPath), [handedOnly, refusesGeneric], what);
        assert.deepStrictEqual(log, [], what);
        if (!ruby) assert.ok(asked.includes(runtime!), String(asked));
        t.mock.restoreAll();
      });
    }
  });

  it('waits for the session\'s first start of the runtime, and copies the stored list through it, where the system Ruby gives no answer', { skip: (runtime === null || !fs.existsSync(runtime)) && 'no bundled runtime here' }, async (t) => {
    const was = runtimeWriteLock.binary;
    const standing = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-explorer-first-start-'));
    t.after(() => {
      stopRuntimeInBackground();
      runtimeWriteLock.binary = was;
      fs.rmSync(standing, { recursive: true, force: true });
    });
    await withScratchDirectory(async (directory) => {
      const targetPath = path.join(directory, 'database.db');
      await fs.promises.writeFile(targetPath, 'old database bytes', { mode: 0o640 });
      runtimeWriteLock.binary = null;
      const fd = fs.openSync(targetPath, 'r');
      try {
        assert.strictEqual(macStoredListTools!.write(fd, [handedOnly, refusesGeneric]), true);
      } finally {
        fs.closeSync(fd);
      }
      // The session's first start, in the background, says it started a moment after the save begins.
      runtimeWriteLock.binary = standIn(standing, 'sleep 0.5\nexec "$REAL" "$@"');
      startRuntimeInBackground();
      const asked = withoutRuby(t);
      const log: string[] = [];

      await save(targetPath, log);
      // Read once the start has answered, whatever the save did.
      await firstStartSettled();

      assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes');
      assert.ok(asked.includes(runtimeWriteLock.binary), String(asked));
      assert.deepStrictEqual(list(targetPath), [handedOnly, refusesGeneric]);
      assert.deepStrictEqual(log, []);
    });
  });

  it('reads and sets through the bundled runtime the bytes the system Ruby reads and sets', { skip: (runtime === null || !fs.existsSync(runtime)) && 'no bundled runtime here' }, async (t) => {
    const was = runtimeWriteLock.binary;
    t.after(() => { runtimeWriteLock.binary = was; });
    await withScratchDirectory(async (directory) => {
      const shapes: Record<string, string[]> = {
        none: [],
        'one that allows': ['user:nobody allow read'],
        'one that refuses removal': ['group:everyone deny delete'],
        'handed down only': ['user:daemon allow read,write,file_inherit,directory_inherit,only_inherit'],
        two: ['user:nobody deny write', 'group:staff allow read,readextattr']
      };
      const files: Array<[string, number]> = [];
      for (const [name, entries] of Object.entries(shapes)) {
        const file = path.join(directory, name.replace(/[^a-z]/g, '-'));
        await fs.promises.writeFile(file, '');
        for (const entry of entries) execFileSync('/bin/chmod', ['+a', entry, file]);
        files.push([name, fs.openSync(file, 'r+')]);
      }
      const folder = path.join(directory, 'folder');
      await fs.promises.mkdir(folder);
      execFileSync('/bin/chmod', ['+a', 'user:nobody allow list,search,file_inherit,directory_inherit', folder]);
      files.push(['a folder', fs.openSync(folder, 'r')]);
      try {
        const both = (ask: () => unknown): [unknown, unknown] => {
          runtimeWriteLock.binary = null;
          const byRuby = ask();
          runtimeWriteLock.binary = runtime;
          withoutRuby(t);
          const byRuntime = ask();
          t.mock.restoreAll();
          return [byRuby, byRuntime];
        };
        for (const [name, fd] of files) {
          const [byRuby, byRuntime] = both(() => macStoredListTools!.read([{ fd, path: '' }]));
          assert.notStrictEqual(byRuby, undefined, name);
          assert.deepStrictEqual(byRuntime, byRuby, name);
        }
        // Several descriptors in one start.
        const all = files.map(([, fd]) => ({ fd, path: '' }));
        const [allByRuby, allByRuntime] = both(() => macStoredListTools!.read(all));
        assert.deepStrictEqual(allByRuntime, allByRuby);
        // Set through the runtime, read through Ruby: what was set, the list's own flags and entries Ruby read included.
        const [, fresh] = files[0];
        for (const given of [[handedOnly, refusesGeneric], ['flags:00000001', handedOnly], []]) {
          runtimeWriteLock.binary = runtime;
          withoutRuby(t);
          assert.strictEqual(macStoredListTools!.write(fresh, given), true, String(given));
          t.mock.restoreAll();
          runtimeWriteLock.binary = null;
          assert.deepStrictEqual(macStoredListTools!.read([{ fd: fresh, path: '' }]), [given], String(given));
        }
        // Words that are no entry are not taken.
        runtimeWriteLock.binary = runtime;
        withoutRuby(t);
        assert.strictEqual(macStoredListTools!.write(fresh, ['user:nobody allow read']), false);
        t.mock.restoreAll();
        // The ids of a group and an account.
        const [idsByRuby, idsByRuntime] = both(() => macStoredListTools!.ids!(BigInt(process.getgid!()), BigInt(process.getuid!())));
        assert.notStrictEqual(idsByRuby, undefined);
        assert.deepStrictEqual(idsByRuntime, idsByRuby);
        // A list the system does not let it read is no answer, not "no list".
        if (process.getuid?.() !== 0) {
          execFileSync('/bin/chmod', ['+a', `user:${os.userInfo().username} deny readsecurity`, path.join(directory, 'none')]);
          const [, refused] = files.find(([name]) => name === 'none')!;
          const [refusedByRuby, refusedByRuntime] = both(() => macStoredListTools!.read([{ fd: refused, path: '' }]));
          assert.strictEqual(refusedByRuby, undefined);
          assert.strictEqual(refusedByRuntime, undefined);
          runtimeWriteLock.binary = null;
          assert.strictEqual(macStoredListTools!.write(refused, []), true);
        }
      } finally {
        for (const [, fd] of files) fs.closeSync(fd);
      }
    });
  });

  // Where a save writes its snapshot, and what lets an account in there when it is opened to be written.
  const watched = (folder: string, seen: string[][], base: typeof fs = fs): typeof fs => new Proxy(base, {
    get(real, key) {
      if (key !== 'promises') return Reflect.get(real, key);
      return new Proxy(real.promises, {
        get(promises, name) {
          if (name !== 'open') return Reflect.get(promises, name);
          return async (file: fs.PathLike, ...rest: unknown[]) => {
            const handle = await (promises.open as (...given: unknown[]) => Promise<fs.promises.FileHandle>)(file, ...rest);
            if (path.dirname(path.dirname(String(file))) === folder) seen.push([...lettingIn(String(file)), ...lettingIn(path.dirname(String(file)))]);
            return handle;
          };
        }
      });
    }
  });
  const lettingIn = (file: string): string[] => (list(file) ?? ['no answer']).filter((entry) => entry === 'no answer' || (parseInt(entry.slice(32, 34), 16) & 0x0f) !== 2);

  it('writes its snapshot where no entry its folder hands down lets an account in, and gives it the old file\'s list', async () => {
    for (const [route, stage, open] of [['an engine in this process', false, false], ['another program', true, false], ['another program, a folder open to all', true, true], ['an engine in this process, a folder open to all', false, true]] as const) {
      for (const handed of ['nothing', 'an entry for files and folders that allows', 'one that refuses as well']) {
        await withScratchDirectory(async (directory) => {
          const folder = path.join(directory, 'folder');
          await fs.promises.mkdir(folder);
          if (open) await fs.promises.chmod(folder, 0o777);
          const targetPath = path.join(folder, 'database.db');
          await fs.promises.writeFile(targetPath, 'old database bytes', { mode: 0o600 });
          // Put on the folder after the file was made there: the file has none of them.
          if (handed !== 'nothing') execFileSync('/bin/chmod', ['+a', 'user:nobody allow read,execute,file_inherit,directory_inherit', folder]);
          if (handed === 'one that refuses as well') execFileSync('/bin/chmod', ['+a', 'group:everyone deny delete,file_inherit,directory_inherit', folder]);
          const seen: string[][] = [];
          const log: string[] = [];

          await writeDatabaseSnapshotAtomically(watched(folder, seen), undefined, targetPath, async (candidate, mode) => {
            await engine(stage)(candidate, mode);
            if (!open) seen.push([...lettingIn(candidate), ...lettingIn(path.dirname(candidate))]);
          }, undefined, (_level, message) => { log.push(message); }, undefined, undefined, stage);

          const what = `${handed} (${route})`;
          assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes', what);
          assert.ok(seen.length > 0, what);
          assert.deepStrictEqual(seen.filter((entries) => entries.length > 0), [], what);
          assert.deepStrictEqual(list(targetPath), [], what);
          assert.deepStrictEqual(log, [], what);
          assert.deepStrictEqual(await fs.promises.readdir(folder), ['database.db'], what);
        });
      }
    }
  });

  it('writes nothing into its directory when it holds a file once its entries are taken off', async (t) => {
    for (const put of [false, true]) {
      await withScratchDirectory(async (directory) => {
        const folder = path.join(directory, 'folder');
        await fs.promises.mkdir(folder);
        const targetPath = path.join(folder, 'database.db');
        await fs.promises.writeFile(targetPath, 'old database bytes', { mode: 0o600 });
        execFileSync('/bin/chmod', ['+a', 'user:nobody allow read,execute,add_file,file_inherit,directory_inherit,only_inherit', folder]);
        // Modelled with this account: a file under the snapshot's name in the directory,
        // read by name or, where other accounts may rename in its folder, through its descriptor by the bundled runtime.
        let theirs: string | undefined;
        if (put) {
          const spawnSync = childProcess.spawnSync;
          t.mock.method(childProcess, 'spawnSync', ((...args: unknown[]) => {
            const answer = (spawnSync as (...given: unknown[]) => unknown)(...args);
            const made = (args[1] as unknown[] | undefined)?.at(-1) === 'empty' ? fs.readdirSync(folder).find((entry) => entry.startsWith('.database.db.sqlite-explorer-')) : undefined;
            if (theirs === undefined && made !== undefined) {
              theirs = path.join(folder, made, 'database.db');
              fs.writeFileSync(theirs, '', { mode: 0o666 });
            }
            return answer;
          }) as typeof childProcess.spawnSync);
        }
        const files = new Proxy(fs, {
          get(real, key) {
            if (key !== 'opendirSync' || !put) return Reflect.get(real, key);
            return (made: string, ...rest: unknown[]) => {
              const listing = (real.opendirSync as (...given: unknown[]) => fs.Dir)(made, ...rest);
              return new Proxy(listing, {
                get(given, property) {
                  const value = Reflect.get(given, property);
                  if (property !== 'closeSync') return typeof value === 'function' ? value.bind(given) : value;
                  return () => {
                    given.closeSync();
                    if (theirs === undefined && path.dirname(made) === folder) {
                      theirs = path.join(made, 'database.db');
                      real.writeFileSync(theirs, '', { mode: 0o666 });
                    }
                  };
                }
              });
            };
          }
        });
        const engine: string[] = [];
        // The engine writes into an empty file under that name, or makes one.
        const failure = await writeDatabaseSnapshotAtomically(files, undefined, targetPath, async (candidate) => {
          engine.push(candidate);
          const there = fs.existsSync(candidate) && fs.statSync(candidate).size === 0;
          await fs.promises.writeFile(candidate, 'new database bytes', { flag: there ? 'r+' : 'wx', mode: 0o644 });
        }, undefined, () => {}, undefined, undefined, true).then(() => undefined, (error: unknown) => error);

        if (!put) {
          assert.strictEqual(failure, undefined);
          assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes');
        } else {
          // The directory holds what was put there, so it is not removed either, and the save says so.
          assert.match(String((failure as Error | undefined)?.message), /temporary cleanup also failed/);
          assert.match(String((failure as AggregateError).errors[0]?.message), /temporary directory was replaced/);
          // Nothing was written in the save's own directory.
          assert.deepStrictEqual(engine.filter((candidate) => path.dirname(candidate) === path.dirname(theirs!)), []);
          assert.strictEqual(await fs.promises.readFile(theirs!, 'utf8'), '');
          assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'old database bytes');
          await fs.promises.rm(path.dirname(theirs!), { recursive: true });
        }
        assert.deepStrictEqual(await fs.promises.readdir(folder), ['database.db']);
      });
    }
  });

  it('gives a new file the list a file made in its folder gets, an entry for files only included', async () => {
    for (const [route, stage, open] of [['an engine in this process', false, false], ['another program', true, false], ['another program, a folder open to all', true, true]] as const) {
      for (const handed of ['nothing', 'for files and folders', 'for what is made in it only', 'for files only', 'two, one for files only']) {
        await withScratchDirectory(async (directory) => {
          const folder = path.join(directory, 'folder');
          await fs.promises.mkdir(folder);
          if (open) await fs.promises.chmod(folder, 0o777);
          const entries = {
            nothing: [],
            'for files and folders': ['user:nobody deny read,file_inherit,directory_inherit'],
            'for what is made in it only': ['user:nobody allow read,file_inherit,directory_inherit,only_inherit'],
            'for files only': ['user:nobody deny read,file_inherit'],
            'two, one for files only': ['user:nobody deny read,file_inherit', 'group:everyone allow read,file_inherit,directory_inherit']
          }[handed]!;
          for (const entry of entries) execFileSync('/bin/chmod', ['+a', entry, folder]);
          const targetPath = path.join(folder, 'new.db');
          const log: string[] = [];

          await writeDatabaseSnapshotAtomically(fs, undefined, targetPath, engine(stage), undefined, (_level, message) => { log.push(message); }, undefined, undefined, stage);

          const probe = path.join(folder, 'probe');
          await fs.promises.writeFile(probe, '');
          const what = `${handed} (${route})`;
          assert.deepStrictEqual(list(targetPath), list(probe), what);
          assert.strictEqual(list(targetPath)!.length, entries.length, what);
          assert.deepStrictEqual(log, [], what);
        });
      }
    }
  });

  it('gives a new file what its folder hands down where this account may not read the folder', async () => {
    for (const mode of [0o300, 0o700]) {
      await withScratchDirectory(async (directory) => {
        const folder = path.join(directory, 'folder');
        await fs.promises.mkdir(folder);
        execFileSync('/bin/chmod', ['+a', 'user:nobody deny write,file_inherit', folder]);
        const targetPath = path.join(folder, 'new.db');
        const log: string[] = [];
        await fs.promises.chmod(folder, mode);
        try {
          await writeDatabaseSnapshotAtomically(fs, undefined, targetPath, engine(false), undefined, (_level, message) => { log.push(message); });
          const probe = path.join(folder, 'probe');
          await fs.promises.writeFile(probe, '');
          const what = mode.toString(8);
          assert.deepStrictEqual(list(targetPath), list(probe), what);
          assert.strictEqual(list(targetPath)!.length, 1, what);
          assert.deepStrictEqual(log.filter(message => /access-control/.test(message)), [], what);
        } finally {
          await fs.promises.chmod(folder, 0o700);
        }
      });
    }
  });

  it('saves as before when no program answers for its own directory, refuses when the system refuses it, and says so when a new file cannot be given its folder\'s list', async (t) => {
    // The answers about its own directory's entries once they are taken off: where no program makes it with nothing its folder hands down.
    madeAsBefore(t);
    for (const [unanswered, open] of [['no program', false], ['no program', true], ['no list kept', false], ['refused', false], ['refused', true], ['a new file and its folder', false], ['a new file and its folder', true]] as const) {
      await withScratchDirectory(async (directory) => {
        const folder = path.join(directory, 'folder');
        await fs.promises.mkdir(folder);
        // Also in a folder every account can write, where the directory is looked at again later.
        if (open) await fs.promises.chmod(folder, 0o777);
        const fresh = unanswered === 'a new file and its folder';
        const targetPath = path.join(folder, fresh ? 'new.db' : 'database.db');
        if (!fresh) await fs.promises.writeFile(targetPath, 'old database bytes', { mode: 0o600 });
        execFileSync('/bin/chmod', ['+a', 'user:nobody allow read,execute,file_inherit,directory_inherit', folder]);
        execFileSync('/bin/chmod', ['+a', 'user:nobody deny write,file_inherit', folder]);
        // Modelled: the program for its own directory gives no answer, or answers that the system refused it,
        // once; or the stored list gives no answer for a folder and a file together. The rest is the system's.
        let unread = 0;
        const clear = macStoredListTools!.clear!.bind(macStoredListTools);
        const clears = t.mock.method(macStoredListTools as Required<AccessEntryTools>, 'clear', (fd: number) => (!fresh && unread++ === 0 ? ({ refused: false, 'no list kept': null } as Record<string, false | null>)[unanswered] : clear(fd)));
        const read = macStoredListTools!.read.bind(macStoredListTools);
        const reads = t.mock.method(macStoredListTools!, 'read', (files: AccessEntryFile[]) => (fresh && files.length === 2 && unread++ === 0 ? undefined : read(files)));
        const log: string[] = [];

        // Every directory the save makes, which none outlives.
        const made: string[] = [];
        const files = new Proxy(fs, {
          get(real, key) {
            if (key !== 'mkdtempSync') return Reflect.get(real, key);
            return (prefix: string) => {
              const directoryMade = real.mkdtempSync(prefix);
              made.push(directoryMade);
              return directoryMade;
            };
          }
        });
        const saving = writeDatabaseSnapshotAtomically(files, undefined, targetPath, engine(true), undefined, (_level, message) => { log.push(message); }, undefined, undefined, true);

        const what = `${unanswered}${open ? ', a folder open to all' : ''}`;
        if (unanswered === 'refused') {
          await assert.rejects(saving, /could not make its copy without the access-control entries its folder hands down/, what);
          assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'old database bytes', what);
        } else {
          await saving;
          assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes', what);
          // Not taken off, and not looked at again. A new file is given what its folder
          // hands to files, read by `ls` from inside the folder, the entry that refuses included; where another
          // account may change the folder, only the entry that refuses, and the log says so.
          assert.deepStrictEqual(log, fresh && open ? ['The new database could not be given the access-control entries of its folder.'] : [], what);
          if (fresh) {
            // As a file made in the folder has them, without the word that says they were handed down.
            const shown = (file: string): string[] => execFileSync('/bin/ls', ['-le', file], { encoding: 'utf8' }).split('\n')
              .flatMap(line => /^ \d+: (.+)$/.exec(line)?.[1].replace(' inherited ', ' ') ?? []);
            const probe = path.join(directory, 'probe');
            await fs.promises.writeFile(path.join(folder, 'probe'), '');
            fs.renameSync(path.join(folder, 'probe'), probe);
            assert.deepStrictEqual(shown(targetPath), open ? shown(probe).filter(entry => / deny /.test(entry)) : shown(probe), what);
            assert.ok(shown(targetPath).includes('user:nobody deny write'), what);
          }
        }
        assert.ok(unread >= 1, what);
        clears.mock.restore();
        reads.mock.restore();
        assert.deepStrictEqual(await fs.promises.readdir(folder), [path.basename(targetPath)], what);
        assert.ok(made.length > 0, what);
        assert.deepStrictEqual(made.filter((directoryMade) => fs.existsSync(directoryMade)), [], what);
      });
    }
  });

  it('makes its snapshot in no folder with an entry stored as letting an account change it, whatever `ls` prints', async () => {
    const nobody = 'ffffeeeeddddccccbbbbaaaafffffffe';
    // Each allows listing. The control allows no more; the others also a generic write, every right, or that write only for what is made there.
    for (const [stored, beside] of [['0100000002000000', true], ['0100000002008000', false], ['0100000002002000', false], ['6101000002008000', false]] as const) {
      for (const stage of [false, true]) {
        await withScratchDirectory(async (directory) => {
          const folder = path.join(directory, 'folder');
          await fs.promises.mkdir(folder);
          const targetPath = path.join(folder, 'database.db');
          await fs.promises.writeFile(targetPath, 'old database bytes', { mode: 0o600 });
          const held = fs.openSync(folder, 'r');
          try {
            assert.strictEqual(macStoredListTools!.write(held, [nobody + stored]), true);
          } finally {
            fs.closeSync(held);
          }
          const candidates: string[] = [];
          const log: string[] = [];

          await writeDatabaseSnapshotAtomically(fs, undefined, targetPath, async (candidate, mode) => {
            candidates.push(candidate);
            await engine(stage)(candidate, mode);
          }, undefined, (_level, message) => { log.push(message); }, undefined, undefined, stage);

          const what = `${stored}${stage ? ', another program' : ''}`;
          assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes', what);
          assert.deepStrictEqual(candidates.map((candidate) => candidate.startsWith(`${folder}/`)), [beside], what);
          assert.deepStrictEqual(lettingIn(targetPath), [], what);
          assert.deepStrictEqual(log, [], what);
          assert.deepStrictEqual(await fs.promises.readdir(folder), ['database.db'], what);
        });
      }
    }
  });

  it('takes the entries off its own directory before it reads them, also one that refuses this account their reading', async (t) => {
    // Entries added once it is made need a right its folder hands it: where no program makes it with nothing handed down.
    madeAsBefore(t);
    // As stored: an entry for nobody that allows reading, searching and a generic read, only for what is
    // made in the folder, which it lets no account change; and the same entry as a directory made there gets it.
    const handedGeneric = 'ffffeeeeddddccccbbbbaaaafffffffe610100000a000001';
    const inherited = 'ffffeeeeddddccccbbbbaaaafffffffe710000000a000001';
    for (const [refusal, stage] of [[undefined, false], [undefined, true], ['taken back', false], ['taken back', true], ['kept', false], ['mode', false], ['mode', true]] as const) {
      await withScratchDirectory(async (directory) => {
        const folder = path.join(directory, 'folder');
        await fs.promises.mkdir(folder);
        const targetPath = path.join(folder, 'database.db');
        await fs.promises.writeFile(targetPath, 'old database bytes', { mode: 0o600 });
        const held = fs.openSync(folder, 'r');
        try {
          assert.strictEqual(macStoredListTools!.write(held, [handedGeneric]), true);
        } finally {
          fs.closeSync(held);
        }
        // Modelled with this account: an entry that refuses this account the reading of the directory's list,
        // added during the save, and later the folder's entry set back on it where
        // its list still refuses that; or its mode set to 0777.
        let made: string | undefined;
        let takenBack: boolean | undefined;
        const opened = new Map<number, string>();
        const takeBack = (): void => {
          if (refusal !== 'taken back' || made === undefined || takenBack !== undefined) return;
          const fd = fs.openSync(made, 'r');
          try {
            takenBack = macStoredListTools!.read([{ fd, path: '' }]) === undefined;
            if (takenBack) assert.strictEqual(macStoredListTools!.write(fd, [inherited]), true);
          } finally {
            fs.closeSync(fd);
          }
        };
        const files = new Proxy(fs, {
          get(real, key) {
            if (key === 'openSync') {
              return (file: fs.PathLike, ...rest: unknown[]) => {
                const fd = (real.openSync as (...given: unknown[]) => number)(file, ...rest);
                // Once, after the save first opens it: with its entries taken off, no other account can change them.
                if (refusal && made === undefined && opened.size === 0 && path.dirname(String(file)) === folder && path.basename(String(file)).startsWith('.database.db.')) opened.set(fd, String(file));
                return fd;
              };
            }
            if (key === 'fstatSync') {
              return (fd: number, ...rest: unknown[]) => {
                const stats = (real.fstatSync as (...given: unknown[]) => fs.Stats)(fd, ...rest);
                const directoryMade = opened.get(fd);
                if (directoryMade !== undefined) {
                  opened.delete(fd);
                  made = directoryMade;
                  if (refusal === 'mode') real.chmodSync(made, 0o777);
                  else execFileSync('/bin/chmod', ['+a#', '0', `user:${os.userInfo().username} deny readsecurity`, made]);
                }
                return stats;
              };
            }
            return Reflect.get(real, key);
          }
        });
        const seen: string[][] = [];
        const modes: number[] = [];
        const log: string[] = [];

        await writeDatabaseSnapshotAtomically(watched(folder, seen, files), undefined, targetPath, async (candidate, mode) => {
          takeBack();
          await engine(stage)(candidate, mode);
          seen.push([...lettingIn(candidate), ...lettingIn(path.dirname(candidate))]);
          modes.push(fs.statSync(path.dirname(candidate)).mode & 0o777);
        }, undefined, (_level, message) => { log.push(message); }, undefined, undefined, stage);

        const what = `${refusal ?? 'nothing in it'}${stage ? ', another program' : ''}`;
        assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes', what);
        assert.strictEqual(made !== undefined, refusal !== undefined, what);
        assert.ok(seen.length > 0, what);
        assert.deepStrictEqual(seen.filter((entries) => entries.length > 0), [], what);
        assert.deepStrictEqual(modes.filter((mode) => mode !== 0o700), [], what);
        // Its list had been changed before the snapshot was written.
        assert.strictEqual(takenBack, refusal === 'taken back' ? false : undefined, what);
        assert.deepStrictEqual(log, [], what);
        assert.deepStrictEqual(await fs.promises.readdir(folder), ['database.db'], what);
      });
    }
  });

  it('answers that the system refused it where a program could not take the entries off a file, whether or not it has a list', async (t) => {
    const before = runtimeWriteLock.binary;
    t.after(() => { runtimeWriteLock.binary = before; });
    // The runtime's script answers so with a library that tells a volume that keeps no lists apart (natives/access-entries.js ships with it).
    const library = runtime ? path.join(path.dirname(runtime), 'query-plan.dylib') : '';
    const libraryTells = !!runtime && fs.existsSync(library) && fs.readFileSync(library).includes('This volume keeps no access lists.');
    if (runtime && fs.existsSync(runtime) && !libraryTells) t.diagnostic('the bundled runtime library does not tell a volume that keeps no lists apart yet: Ruby only');
    await withScratchDirectory(async (directory) => {
      // The system's Ruby, and the bundled runtime where this checkout has one.
      for (const binary of [null, ...(runtime && fs.existsSync(runtime) && libraryTells ? [runtime] : [])]) {
        runtimeWriteLock.binary = binary;
        const what = binary ? 'the bundled runtime' : 'Ruby';
        // Files of this account's, with an entry and without, that may not be changed (immutable), and one that may.
        const files = ['listed', 'unlisted', 'own'].map((name) => path.join(directory, `${name}-${binary ? 'runtime' : 'ruby'}`));
        for (const file of files) {
          await fs.promises.writeFile(file, '');
          if (!file.includes('unlisted')) execFileSync('/bin/chmod', ['+a', 'user:nobody allow read', file]);
        }
        execFileSync('/usr/bin/chflags', ['uchg', files[0], files[1]]);
        const fds = files.map((file) => fs.openSync(file, 'r'));
        try {
          assert.strictEqual(macStoredListTools!.clear!(fds[0]), false, what);
          assert.strictEqual(macStoredListTools!.clear!(fds[1]), false, what);
          assert.deepStrictEqual(macStoredListTools!.clear!(fds[2]), [], what);
          assert.deepStrictEqual(list(files[2]), [], what);
          assert.strictEqual(list(files[0])!.length, 1, what);
        } finally {
          for (const fd of fds) fs.closeSync(fd);
          execFileSync('/usr/bin/chflags', ['nouchg', files[0], files[1]]);
        }
      }
    });
  });

  it('gives a snapshot its entries before its mode lets more than its owner in, and makes a new file owner-only until then', async () => {
    const mask = fileCreationMask(fs);
    for (const [kind, stage, open] of [
      ['an old file that lets others read and refuses nobody', false, false],
      ['an old file that lets others read and refuses nobody', true, false],
      ['an old file that lets others read', false, false],
      ['a new file', false, false],
      ['a new file', true, false],
      ['a new file', true, true]
    ] as const) {
      await withScratchDirectory(async (directory) => {
        const folder = path.join(directory, 'folder');
        await fs.promises.mkdir(folder);
        if (open) await fs.promises.chmod(folder, 0o777);
        const fresh = kind === 'a new file';
        const targetPath = path.join(folder, fresh ? 'new.db' : 'database.db');
        if (!fresh) {
          await fs.promises.writeFile(targetPath, 'old database bytes', { mode: 0o644 });
          await fs.promises.chmod(targetPath, 0o644);
          if (kind.endsWith('refuses nobody')) execFileSync('/bin/chmod', ['+a', 'user:nobody deny read', targetPath]);
        } else {
          execFileSync('/bin/chmod', ['+a', 'user:nobody deny read,file_inherit', folder]);
        }
        const before = fresh ? undefined : list(targetPath);
        // Each change of the snapshot's mode, with the list it has at that moment; and its mode while it is written.
        const modes: Array<[number, string[] | undefined]> = [];
        let written: number | undefined;
        const files = new Proxy(fs, {
          get(real, key) {
            if (key !== 'promises') return Reflect.get(real, key);
            return new Proxy(real.promises, {
              get(promises, name) {
                if (name !== 'open') return Reflect.get(promises, name);
                return async (file: fs.PathLike, ...rest: unknown[]) => {
                  const handle = await (promises.open as (...given: unknown[]) => Promise<fs.promises.FileHandle>)(file, ...rest);
                  if (path.basename(String(file)) !== path.basename(targetPath)) return handle;
                  return new Proxy(handle, {
                    get(given, property) {
                      const value = Reflect.get(given, property);
                      if (property !== 'chmod') return typeof value === 'function' ? value.bind(given) : value;
                      return async (mode: number) => {
                        modes.push([mode, macStoredListTools!.read([{ fd: given.fd, path: '' }])?.[0]]);
                        return given.chmod(mode);
                      };
                    }
                  });
                };
              }
            });
          }
        });
        const log: string[] = [];

        await writeDatabaseSnapshotAtomically(files, undefined, targetPath, async (candidate, mode) => {
          await engine(stage)(candidate, mode);
          written = fs.statSync(candidate).mode & 0o777;
        }, undefined, (_level, message) => { log.push(message); }, undefined, undefined, stage);

        const what = `${kind}${stage ? ', another program' : ''}${open ? ', a folder open to all' : ''}`;
        assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes', what);
        const final = list(targetPath);
        // Owner-only while it is written, where it is written in its own directory.
        if (!open) assert.strictEqual(written! & 0o077, 0, what);
        // Every mode that lets more than its owner in is given once it has its final list.
        const wider = modes.filter(([mode]) => (mode & 0o077) !== 0);
        assert.ok(wider.length > 0, what);
        assert.deepStrictEqual(wider.map(([, entries]) => entries), wider.map(() => final), what);
        assert.strictEqual(fs.statSync(targetPath).mode & 0o777, fresh ? (open ? 0o644 & ~mask : (stage ? 0o644 : 0o666) & ~mask) : 0o644, what);
        if (!fresh) assert.deepStrictEqual(final, before, what);
        else assert.strictEqual(final!.length, 1, what);
        assert.deepStrictEqual(log, [], what);
      });
    }
  });

  it('does not let the well-known entry for a file\'s group name another group where the old group cannot be given back', async (t) => {
    // Two groups of this account's: the folder's, which a file made there gets, and the old file's.
    const made = 20;
    const old = process.getgroups?.().find((gid) => gid !== made && gid !== 12);
    if (old === undefined || !process.getgroups?.().includes(made)) {
      t.skip('this account is not in two groups to use');
      return;
    }
    // As stored on the old file: the well-known "file's group" allowed to read.
    const fileGroup = 'abcdefabcdefabcdefabcdef000000100100000002000000';
    const oldIds = macStoredListTools!.ids!(BigInt(old), BigInt(process.getuid!()));
    assert.ok(oldIds);
    for (const [refused, known] of [[false, true], [true, true], [true, false]] as const) {
      await withScratchDirectory(async (directory) => {
        const folder = path.join(directory, 'folder');
        await fs.promises.mkdir(folder);
        fs.chownSync(folder, process.getuid!(), made);
        const targetPath = path.join(folder, 'database.db');
        await fs.promises.writeFile(targetPath, 'old database bytes', { mode: 0o600 });
        fs.chownSync(targetPath, process.getuid!(), old);
        const fd = fs.openSync(targetPath, 'r');
        try {
          assert.strictEqual(macStoredListTools!.write(fd, [fileGroup]), true);
        } finally {
          fs.closeSync(fd);
        }
        // Modelled: the old group cannot be given to the new file, as for an account not in it.
        const files = new Proxy(fs, {
          get(real, key) {
            if (key !== 'promises') return Reflect.get(real, key);
            return new Proxy(real.promises, {
              get(promises, name) {
                if (name !== 'open') return Reflect.get(promises, name);
                return async (file: fs.PathLike, ...rest: unknown[]) => {
                  const handle = await (promises.open as (...given: unknown[]) => Promise<fs.promises.FileHandle>)(file, ...rest);
                  if (!refused || path.basename(String(file)) !== 'database.db' || path.dirname(String(file)) === folder) return handle;
                  return new Proxy(handle, {
                    get(given, property) {
                      const value = Reflect.get(given, property);
                      if (property !== 'chown') return typeof value === 'function' ? value.bind(given) : value;
                      return async () => { throw Object.assign(new Error('EPERM: operation not permitted, fchown'), { code: 'EPERM' }); };
                    }
                  });
                };
              }
            });
          }
        });
        const log: string[] = [];
        // Modelled: no program says by which ids entries name the old group.
        const ids = macStoredListTools!.ids!.bind(macStoredListTools);
        const asked = t.mock.method(macStoredListTools as Required<AccessEntryTools>, 'ids', (gid: bigint, uid: bigint) => (known ? ids(gid, uid) : undefined));

        await writeDatabaseSnapshotAtomically(files, undefined, targetPath, engine(false), undefined, (_level, message) => { log.push(message); });

        asked.mock.restore();
        const what = !refused ? 'the old group given back' : known ? 'the old group refused' : 'the old group refused, no ids';
        assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes', what);
        assert.strictEqual(fs.statSync(targetPath).gid, refused ? made : old, what);
        assert.deepStrictEqual(list(targetPath), !refused ? [fileGroup] : known ? [oldIds!.group + fileGroup.slice(32)] : [], what);
      });
    }
  });

  it('gives a new file only its owner where the list it is given lacks an entry that refuses, and says so when it differs otherwise', async (t) => {
    for (const back of ['as given', 'another right', 'no refusal']) {
      await withScratchDirectory(async (directory) => {
        const folder = path.join(directory, 'folder');
        await fs.promises.mkdir(folder);
        execFileSync('/bin/chmod', ['+a', 'user:nobody deny read,file_inherit', folder]);
        execFileSync('/bin/chmod', ['+a', 'group:everyone allow read,file_inherit,directory_inherit', folder]);
        const targetPath = path.join(folder, 'new.db');
        // Modelled: the list read back after it was set, as a system that changes entries as it stores them.
        const read = macStoredListTools!.read.bind(macStoredListTools);
        const write = macStoredListTools!.write.bind(macStoredListTools);
        let given = false;
        t.mock.method(macStoredListTools!, 'write', (fd: number, entries: readonly string[]) => {
          given = fs.fstatSync(fd).isFile();
          return write(fd, entries);
        });
        t.mock.method(macStoredListTools!, 'read', (files: AccessEntryFile[]) => {
          const lists = read(files);
          if (!given || back === 'as given' || files.length !== 1 || !lists) return lists;
          return [back === 'another right'
            ? lists[0].map((entry) => (parseInt(entry.slice(32, 34), 16) & 0x0f) === 1 ? entry.slice(0, 40) + '06000000' : entry)
            : lists[0].filter((entry) => (parseInt(entry.slice(32, 34), 16) & 0x0f) !== 2)];
        });
        const log: string[] = [];

        const saving = writeDatabaseSnapshotAtomically(fs, undefined, targetPath, engine(false), undefined, (_level, message) => { log.push(message); });

        if (back === 'no refusal') {
          await saving;
          assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes', back);
          // No entry, and no right for its group or anyone else.
          const opened = fs.openSync(targetPath, 'r');
          try {
            assert.deepStrictEqual(read([{ fd: opened, path: '' }])?.[0], [], back);
          } finally {
            fs.closeSync(opened);
          }
          assert.strictEqual(fs.statSync(targetPath).mode & 0o077, 0, back);
          assert.deepStrictEqual(log, ['The new database could not be given the access-control entries of its folder. Only its owner may use it.'], back);
        } else {
          await saving;
          assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes', back);
          assert.deepStrictEqual(log, back === 'as given' ? [] : ['The new database could not be given the access-control entries of its folder.'], back);
        }
        t.mock.restoreAll();
      });
    }
  });

  it('keeps a save\'s copy free of its folder\'s entries on every volume that keeps lists, and saves as before on those that keep none', async (t) => {
    // As stored: an entry for nobody that allows reading, searching and a generic read, only for what is made in the
    // folder, which it lets no account change; and one that refuses nobody reading, for files made in it.
    const handedGeneric = 'ffffeeeeddddccccbbbbaaaafffffffe610100000a000001';
    const refusesFiles = 'ffffeeeeddddccccbbbbaaaafffffffe2200000002000000';
    const missing: string[] = [];
    for (const [kind, owners, keepsLists] of [['HFS+J', true, true], ['HFS+J', false, true], ['MS-DOS FAT32', undefined, false], ['ExFAT', undefined, false]] as const) {
      const made = await onDiskImage(kind, owners, async (root) => {
        for (const [fresh, stage] of [[false, false], [false, true], [true, false], [true, true]] as const) {
          const what = `${kind}${owners === undefined ? '' : owners ? ', owners kept' : ', owners ignored'}, ${fresh ? 'a new file' : 'an old file'}${stage ? ', another program' : ''}`;
          const folder = fs.mkdtempSync(path.join(root, 'folder-'));
          const targetPath = path.join(folder, 'database.db');
          if (!fresh) await fs.promises.writeFile(targetPath, 'old database bytes', { mode: 0o600 });
          if (keepsLists) {
            const held = fs.openSync(folder, 'r');
            try {
              assert.strictEqual(macStoredListTools!.write(held, fresh ? [refusesFiles] : [handedGeneric]), true, what);
            } finally {
              fs.closeSync(held);
            }
          }
          // What a file made directly in the folder gets.
          const probe = path.join(folder, 'probe');
          await fs.promises.writeFile(probe, '');
          const madeThere = list(probe);
          await fs.promises.rm(probe);
          const seen: string[][] = [];
          const modes: number[] = [];
          const log: string[] = [];

          await writeDatabaseSnapshotAtomically(fs, undefined, targetPath, async (candidate, mode) => {
            await engine(stage)(candidate, mode);
            seen.push([...lettingIn(candidate), ...lettingIn(path.dirname(candidate))]);
            modes.push(fs.statSync(candidate).mode & 0o777);
          }, undefined, (_level, message) => { log.push(message); }, undefined, undefined, stage);

          assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes', what);
          assert.deepStrictEqual(log, [], what);
          // On a volume that keeps no extended attributes (FAT), macOS keeps those of the file it writes in
          // an AppleDouble file beside it, which it gives every file this process makes (com.apple.provenance).
          assert.deepStrictEqual(fs.readdirSync(folder).filter((name) => name !== '._database.db'), ['database.db'], what);
          if (keepsLists) {
            assert.ok(seen.length > 0, what);
            assert.deepStrictEqual(seen.filter((entries) => entries.length > 0), [], what);
            assert.deepStrictEqual(modes.filter((mode) => (mode & 0o077) !== 0), [], what);
            assert.deepStrictEqual(list(targetPath), fresh ? madeThere : [], what);
          }
        }
      });
      if (!made) missing.push(kind);
    }
    if (missing.length === 4) t.skip('hdiutil could not make or attach a disk image');
    else if (missing.length > 0) t.diagnostic(`hdiutil could not make or attach: ${missing.join(', ')}`);
  });


  it('reads the kind of a volume, and whether it is local, through a descriptor of a file or folder on it, with either program', async (t) => {
    const runtime = nativeBinaryPathFor(path.resolve(__dirname, '..', '..'));
    const was = runtimeWriteLock.binary;
    t.after(() => { runtimeWriteLock.binary = was; });
    const realSpawn = childProcess.spawnSync;
    // Each program alone: the runtime's script where Ruby does not start, and Ruby where there is no runtime.
    const readers: [string, string | null][] = [['Ruby', null]];
    if (runtime && fs.existsSync(runtime)) readers.push(['the runtime', runtime]);
    else t.diagnostic('no bundled runtime: Ruby only');
    const kindOf = (place: string, binary: string | null, ruby: boolean): VolumeKind | undefined => {
      runtimeWriteLock.binary = binary;
      const spawned = t.mock.method(childProcess, 'spawnSync', ((program: string, ...rest: unknown[]) => (program === '/usr/bin/ruby' && !ruby
        ? { error: new Error('not started'), status: null, signal: null, stdout: '', stderr: '', output: [], pid: 0 }
        : (realSpawn as (...given: unknown[]) => unknown)(program, ...rest))) as typeof childProcess.spawnSync);
      const held = fs.openSync(place, 'r');
      try {
        return volumeKinds.of(held);
      } finally {
        fs.closeSync(held);
        spawned.mock.restore();
      }
    };
    const reads = (place: string, expected: VolumeKind, what: string): void => {
      for (const [name, binary] of readers) assert.deepStrictEqual(kindOf(place, binary, binary === null), expected, `${what}, ${name}`);
    };
    await withScratchDirectory(async (directory) => {
      const file = path.join(directory, 'file');
      await fs.promises.writeFile(file, '');
      reads(directory, { kind: 'apfs', local: true }, 'APFS, a folder');
      reads(file, { kind: 'apfs', local: true }, 'APFS, a file');
      // Neither program answers.
      assert.strictEqual(kindOf(directory, null, false), undefined);
    });
    // The automounter's own mount, which the system does not mark local, where `mount` lists one there.
    const home = '/System/Volumes/Data/home';
    if (execFileSync('/sbin/mount', { encoding: 'utf8' }).split('\n').some((line) => line.includes(` on ${home} (autofs, `))) reads(home, { kind: 'autofs', local: false }, 'the automounter');
    else t.diagnostic('no automounter mount to read');
    const missing: string[] = [];
    for (const [kind, owners, name] of [['HFS+J', true, 'hfs'], ['MS-DOS FAT32', undefined, 'msdos'], ['ExFAT', undefined, 'exfat']] as const) {
      const made = await onDiskImage(kind, owners, async (root) => {
        const folder = path.join(root, 'shared');
        await fs.promises.mkdir(folder);
        await fs.promises.writeFile(path.join(folder, 'file'), '');
        reads(root, { kind: name, local: true }, kind);
        reads(folder, { kind: name, local: true }, `${kind}, a folder`);
        reads(path.join(folder, 'file'), { kind: name, local: true }, `${kind}, a file`);
        if (kind !== 'HFS+J') return;
        // Another volume mounted at a point whose name holds unusual characters, and so does a
        // line of its own in what `mount` prints: the folder is still read as on its own volume.
        const real = fs.realpathSync.native(folder);
        const place = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-explorer-mounts-')));
        try {
          for (const at of [`${place}/x on ${real}`, `${place}/y\nz on ${real} (smbfs, nodev)\nw`]) {
            const mounted = await onDiskImage('MS-DOS FAT32', undefined, async (other) => {
              assert.ok(execFileSync('/sbin/mount', { encoding: 'utf8' }).includes(` on ${real} (`), `mount lists ${JSON.stringify(at)}`);
              reads(other, { kind: 'msdos', local: true }, 'the other volume');
              reads(folder, { kind: 'hfs', local: true }, `HFS+J, a folder, beside ${JSON.stringify(at)}`);
              reads(path.join(folder, 'file'), { kind: 'hfs', local: true }, `HFS+J, a file, beside ${JSON.stringify(at)}`);
            }, at);
            if (!mounted) t.diagnostic(`hdiutil could not attach at ${JSON.stringify(at)}`);
          }
        } finally {
          fs.rmSync(place, { recursive: true, force: true });
        }
      });
      if (!made) missing.push(kind);
    }
    if (missing.length > 0) t.diagnostic(`hdiutil could not make or attach: ${missing.join(', ')}`);
  });

  it('answers a list the system refuses to take off apart from a volume that keeps none, with either program', async (t) => {
    if (process.getuid?.() === 0) return t.skip('root may change the list of any file');
    const runtime = nativeBinaryPathFor(path.resolve(__dirname, '..', '..'));
    const was = runtimeWriteLock.binary;
    t.after(() => { runtimeWriteLock.binary = was; });
    const realSpawn = childProcess.spawnSync;
    const readers: [string, string | null][] = [['Ruby', null]];
    if (runtime && fs.existsSync(runtime)) readers.push(['the runtime', runtime]);
    else t.diagnostic('no bundled runtime: Ruby only');
    // The runtime's library says which refusal it met from the build that tells them apart on.
    const libraryTells = typeof runtime === 'string' && fs.existsSync(path.join(path.dirname(runtime), 'query-plan.dylib'))
      && fs.readFileSync(path.join(path.dirname(runtime), 'query-plan.dylib')).includes('This volume keeps no access lists.');
    const clearOf = (place: string, binary: string | null): string[] | false | null | undefined => {
      runtimeWriteLock.binary = binary;
      const spawned = t.mock.method(childProcess, 'spawnSync', ((program: string, ...rest: unknown[]) => (program === '/usr/bin/ruby' && binary !== null
        ? { error: new Error('not started'), status: null, signal: null, stdout: '', stderr: '', output: [], pid: 0 }
        : (realSpawn as (...given: unknown[]) => unknown)(program, ...rest))) as typeof childProcess.spawnSync);
      const held = fs.openSync(place, 'r');
      try {
        return macStoredListTools!.clear!(held);
      } finally {
        fs.closeSync(held);
        spawned.mock.restore();
      }
    };
    // The runtime's script tells the two apart with a library that does (natives/access-entries.js ships with it).
    const tells = readers.filter(([, binary]) => binary === null || libraryTells);
    if (tells.length < readers.length) t.diagnostic('the bundled runtime library does not tell a volume that keeps no lists apart yet: Ruby only');
    for (const [name, binary] of tells) {
      // Another account's file this account may read: the system refuses the change, and it is not a volume that keeps none.
      assert.strictEqual(clearOf('/etc/hosts', binary), false, `another account's file, ${name}`);
    }
    await withScratchDirectory(async (directory) => {
      for (const [name, binary] of readers) assert.deepStrictEqual(clearOf(directory, binary), [], `APFS, this account's folder, ${name}`);
    });
    const made = await onDiskImage('MS-DOS FAT32', undefined, async (root) => {
      const folder = path.join(root, 'own');
      await fs.promises.mkdir(folder);
      for (const [name, binary] of tells) assert.strictEqual(clearOf(folder, binary), null, `FAT, ${name}`);
    });
    if (!made) t.diagnostic('hdiutil could not make or attach a FAT disk image');
  });

  it('refuses a list it cannot take off its own directory on local APFS and HFS+ volumes and where the kind is not known, and says so on others', async (t) => {
    // A list on its own directory to take off: where no program makes it with nothing its folder hands down.
    madeAsBefore(t);
    const kindOf = volumeKinds.of;
    t.after(() => { volumeKinds.of = kindOf; });
    // Modelled: the program cannot take the entries off the save's own directory; and, but for the first
    // and the last, the kind of volume it is on.
    const clears = t.mock.method(macStoredListTools as Required<AccessEntryTools>, 'clear', () => false);
    const save = async (root: string, kind: VolumeKind | undefined | 'as it is', fresh: boolean, what: string): Promise<void> => {
      volumeKinds.of = kind === 'as it is' ? kindOf : () => kind;
      const folder = fs.mkdtempSync(path.join(root, 'folder-'));
      const targetPath = path.join(folder, 'database.db');
      if (!fresh) await fs.promises.writeFile(targetPath, 'old database bytes', { mode: 0o600 });
      const log: string[] = [];
      const calls = clears.mock.callCount();

      const saving = writeDatabaseSnapshotAtomically(fs, undefined, targetPath, engine(false), undefined, (_level, message) => { log.push(message); });

      if (kind === 'as it is' || kind === undefined || (kind.local && ['apfs', 'hfs'].includes(kind.kind))) {
        await assert.rejects(saving, /could not make its copy without the access-control entries its folder hands down/, what);
        assert.strictEqual(fs.existsSync(targetPath) && await fs.promises.readFile(targetPath, 'utf8'), fresh ? false : 'old database bytes', what);
      } else {
        await saving;
        assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes', what);
        assert.strictEqual(log.length, 1, what);
        assert.ok(log[0].includes(`'${folder}'`), what);
      }
      assert.strictEqual(clears.mock.callCount(), calls + 1, what);
      assert.deepStrictEqual(fs.readdirSync(folder), fresh && log.length === 0 ? [] : ['database.db'], what);
    };
    await withScratchDirectory(async (directory) => {
      await save(directory, 'as it is', false, 'APFS');
      await save(directory, { kind: 'smbfs', local: false }, false, 'a network volume');
      await save(directory, { kind: 'nfs', local: false }, true, 'a network volume, a new file');
      await save(directory, { kind: 'msdos', local: true }, false, 'a local volume of another kind');
      await save(directory, undefined, false, 'a volume of a kind not known');
      await save(directory, { kind: 'hfs', local: true }, false, 'HFS+, as named');
    });
    // HFS+ as the system names it.
    const made = await onDiskImage('HFS+J', true, (root) => save(root, 'as it is', false, 'HFS+'));
    if (!made) t.diagnostic('hdiutil could not make or attach an HFS+ disk image');
  });

  it('looks again that its own directory is still this account\'s once its entries are taken off', async (t) => {
    // Entries to take off its own directory: where no program makes it with nothing its folder hands down.
    madeAsBefore(t);
    for (const [changed, stage, noList] of [[false, false, false], [true, false, false], [true, true, false], [true, false, true]] as const) {
      await withScratchDirectory(async (directory) => {
        // Modelled: the program refuses the removal and reads no list, as for a directory of another owner with none.
        const clears = noList ? t.mock.method(macStoredListTools as Required<AccessEntryTools>, 'clear', () => null) : undefined;
        const folder = path.join(directory, 'folder');
        await fs.promises.mkdir(folder);
        const targetPath = path.join(folder, 'database.db');
        await fs.promises.writeFile(targetPath, 'old database bytes', { mode: 0o600 });
        // Modelled: another owner, as the directory's descriptor reads it.
        const looks = new Map<number, number>();
        const files = new Proxy(fs, {
          get(real, key) {
            if (key === 'openSync') {
              return (file: fs.PathLike, ...rest: unknown[]) => {
                const fd = (real.openSync as (...given: unknown[]) => number)(file, ...rest);
                if (path.dirname(String(file)) === folder && path.basename(String(file)).startsWith('.database.db.')) looks.set(fd, 0);
                return fd;
              };
            }
            if (key === 'fstatSync') {
              return (fd: number, ...rest: unknown[]) => {
                const stats = (real.fstatSync as (...given: unknown[]) => fs.BigIntStats)(fd, ...rest);
                const seen = looks.get(fd);
                if (seen === undefined) return stats;
                looks.set(fd, seen + 1);
                if (changed && seen >= 1) stats.uid += 1n;
                return stats;
              };
            }
            return Reflect.get(real, key);
          }
        });
        const written: string[] = [];

        const saving = writeDatabaseSnapshotAtomically(files, undefined, targetPath, async (candidate, mode) => {
          written.push(candidate);
          await engine(stage)(candidate, mode);
        }, undefined, () => {}, undefined, undefined, stage);

        const what = `${changed ? 'another owner' : 'its own owner'}${stage ? ', another program' : ''}${noList ? ', no list read' : ''}`;
        if (changed) {
          await assert.rejects(saving, /temporary directory was replaced while it was in use/, what);
          if (clears) assert.strictEqual(clears.mock.callCount(), 1, what);
          // Before any byte of the snapshot is written beside the file.
          assert.deepStrictEqual(written.filter((candidate) => path.dirname(path.dirname(candidate)) === folder), [], what);
          assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'old database bytes', what);
        } else {
          await saving;
          assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes', what);
        }
        assert.ok(looks.size > 0, what);
        clears?.mock.restore();
      });
    }
  });
});


describe('what a directory hands down, read through the bundled runtime where getfacl gives no answer (Linux)', {
  skip: (process.platform !== 'linux' && 'Linux only') || NO_REAL_ENTRIES
}, () => {
  const runtime = nativeBinaryPathFor(path.resolve(__dirname, '..', '..'));
  /** getfacl, as where it is not there (`ENOENT`) or ends without an answer, while `asked` records each program started. */
  const withoutGetfacl = (t: { mock: { method: typeof import('node:test').mock.method } }, how: 'not there' | 'no answer', asked: string[] = []): string[] => {
    const spawnSync = childProcess.spawnSync;
    t.mock.method(childProcess, 'spawnSync', ((...args: unknown[]) => {
      asked.push(String(args[0]));
      if (/\/getfacl$/.test(String(args[0]))) {
        return how === 'not there'
          ? { pid: 0, output: [], stdout: '', stderr: '', status: null, signal: null, error: Object.assign(new Error('spawnSync getfacl ENOENT'), { code: 'ENOENT' }) }
          : { pid: 0, output: [], stdout: '', stderr: 'getfacl: failed', status: 1, signal: null };
      }
      return (spawnSync as (...given: unknown[]) => unknown)(...args);
    }) as typeof childProcess.spawnSync);
    return asked;
  };

  it('reads the entries getfacl reads, and none where there are none', { skip: (runtime === null || !fs.existsSync(runtime)) && 'no bundled runtime here' }, async (t) => {
    const was = runtimeWriteLock.binary;
    const tools = accessEntryTools.use;
    t.after(() => { runtimeWriteLock.binary = was; accessEntryTools.use = tools; });
    accessEntryTools.use = undefined;
    const directory = fs.realpathSync(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'sqlite-explorer-handed-down-')));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const shapes: Record<string, string | undefined> = {
      none: undefined,
      'its own three': 'u::rwx,g::r-x,o::---',
      'named ones': 'u:1001:rwx,g:2001:r-x,m::rwx'
    };
    const fds: Array<[string, number]> = [];
    for (const [name, entries] of Object.entries(shapes)) {
      const folder = path.join(directory, name.replace(/[^a-z]/g, '-'));
      await fs.promises.mkdir(folder);
      if (entries) execFileSync('setfacl', ['-d', '-m', entries, folder]);
      fds.push([name, fs.openSync(folder, 'r')]);
    }
    // A directory made in a folder that hands entries down hands down the same.
    const inner = path.join(directory, 'named-ones', 'inner');
    await fs.promises.mkdir(inner);
    fds.push(['made in the folder with named ones', fs.openSync(inner, 'r')]);
    try {
      runtimeWriteLock.binary = runtime;
      const byGetfacl = linuxTools!.handedDown!(fds.map(([, fd]) => fd));
      assert.notStrictEqual(byGetfacl, undefined);
      assert.deepStrictEqual(byGetfacl![0], []);
      assert.ok(byGetfacl![2].includes('default:user:1001:rwx'), String(byGetfacl![2]));
      for (const how of ['not there', 'no answer'] as const) {
        const asked = withoutGetfacl(t, how);
        const byRuntime = linuxTools!.handedDown!(fds.map(([, fd]) => fd));
        t.mock.restoreAll();
        assert.deepStrictEqual(byRuntime, byGetfacl, how);
        assert.ok(asked.includes(runtime!), `${how}: ${asked}`);
        // And so the comparison a save makes answers without getfacl.
        withoutGetfacl(t, how);
        assert.strictEqual(handsDownAsItsFolder(fds[0][1], fds[0][1]), true, how);
        assert.strictEqual(handsDownAsItsFolder(fds[2][1], fds[0][1]), false, how);
        assert.strictEqual(handsDownAsItsFolder(fds[3][1], fds[2][1]), true, how);
        t.mock.restoreAll();
      }
      // The control: no runtime, and no getfacl: no answer.
      runtimeWriteLock.binary = null;
      withoutGetfacl(t, 'not there');
      assert.strictEqual(linuxTools!.handedDown!(fds.map(([, fd]) => fd)), undefined);
      t.mock.restoreAll();
      // Programs turned off: nothing is started.
      runtimeWriteLock.binary = runtime;
      accessEntryTools.use = null;
      const asked = withoutGetfacl(t, 'not there');
      assert.strictEqual(handsDownAsItsFolder(fds[0][1], fds[0][1]), null);
      assert.deepStrictEqual(asked, []);
      t.mock.restoreAll();
    } finally {
      for (const [, fd] of fds) fs.closeSync(fd);
    }
  });

  it('says a file\'s entries cannot be told only where no getfacl, no runtime and no GNU ls can tell them', async (t) => {
    const was = runtimeWriteLock.binary;
    const tools = accessEntryTools.use;
    t.after(() => { runtimeWriteLock.binary = was; accessEntryTools.use = tools; });
    accessEntryTools.use = undefined;
    const directory = fs.realpathSync(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'sqlite-explorer-entries-unknown-')));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const file = path.join(directory, 'database.db');
    await fs.promises.writeFile(file, 'old database bytes', { mode: 0o640 });
    execFileSync('setfacl', ['-m', 'g::---,u:65534:rw-', file]);
    const stats = fs.statSync(file, { bigint: true });
    const target = { path: file, dev: stats.dev, ino: stats.ino };
    /** The programs as a host has them: getfacl there or not, an ls of GNU or of BusyBox, or none. */
    const host = (shape: { getfacl: boolean; ls: 'gnu' | 'busybox' | 'none' }): string[] => {
      const asked: string[] = [];
      const spawnSync = childProcess.spawnSync;
      t.mock.method(childProcess, 'spawnSync', ((...args: unknown[]) => {
        const program = String(args[0]);
        asked.push(program);
        const notThere = { pid: 0, output: [], stdout: '', stderr: '', status: null, signal: null, error: Object.assign(new Error(`spawnSync ${program} ENOENT`), { code: 'ENOENT' }) };
        if (/\/getfacl$/.test(program) && !shape.getfacl) return notThere;
        if (/\/ls$/.test(program)) {
          if (shape.ls === 'none') return notThere;
          // BusyBox's ls knows no --version and prints no mark after the mode.
          if (shape.ls === 'busybox') return { pid: 0, output: [], stdout: '', stderr: 'ls: unrecognized option: version', status: 1, signal: null };
        }
        return (spawnSync as (...given: unknown[]) => unknown)(...args);
      }) as typeof childProcess.spawnSync);
      return asked;
    };
    // As the save tells GNU's ls: the first ls there, by the first line of its version.
    const hostLsIsGnu = (): boolean => {
      for (const program of ['/usr/bin/ls', '/bin/ls']) {
        const version = childProcess.spawnSync(program, ['--version'], { encoding: 'utf8' });
        if ((version.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') continue;
        return version.status === 0 && /^ls \(GNU coreutils\)/.test(version.stdout ?? '');
      }
      return false;
    };
    const cases: Array<[string, { getfacl: boolean; ls: 'gnu' | 'busybox' | 'none' }, boolean, boolean]> = [
      // An Alpine host: BusyBox, no acl package, no runtime for musl.
      ['busybox ls, no getfacl, no runtime', { getfacl: false, ls: 'busybox' }, false, true],
      ['no ls, no getfacl, no runtime', { getfacl: false, ls: 'none' }, false, true],
      // Any reader present: the host's ls, where it is GNU's (a CI runner's need not be).
      ['the host\'s ls, no getfacl, no runtime', { getfacl: false, ls: 'gnu' }, false, !hostLsIsGnu()],
      ['getfacl, busybox ls, no runtime', { getfacl: true, ls: 'busybox' }, false, false],
      ...(runtime !== null && fs.existsSync(runtime) ? [['the runtime, busybox ls, no getfacl', { getfacl: false, ls: 'busybox' }, true, false] as [string, { getfacl: boolean; ls: 'gnu' | 'busybox' | 'none' }, boolean, boolean]] : [])
    ];
    for (const [what, shape, withRuntime, expected] of cases) {
      runtimeWriteLock.binary = withRuntime ? runtime : null;
      host(shape);
      assert.strictEqual(entriesUnknown(fs, target), expected, what);
      // Not the file the save resolved: the save's own checks go by that.
      assert.strictEqual(entriesUnknown(fs, { ...target, ino: target.ino + 1n }), false, what);
      t.mock.restoreAll();
    }
    // Programs turned off: nothing is said, and nothing is started.
    runtimeWriteLock.binary = null;
    accessEntryTools.use = null;
    const asked = host({ getfacl: false, ls: 'busybox' });
    assert.strictEqual(entriesUnknown(fs, target), false);
    assert.deepStrictEqual(asked, []);
    t.mock.restoreAll();
  });

  it('makes the new file give no account but its owner more where nothing reads the old file\'s entries and GNU ls marks it as having some', {
    skip: !/GNU coreutils/.test(childProcess.spawnSync('/bin/ls', ['--version'], { encoding: 'utf8' }).stdout ?? '') && 'GNU ls marks entries'
  }, async (t) => {
    const was = runtimeWriteLock.binary;
    const tools = accessEntryTools.use;
    t.after(() => { runtimeWriteLock.binary = was; accessEntryTools.use = tools; });
    accessEntryTools.use = undefined;
    // No runtime and no getfacl: nothing reads the entries.
    runtimeWriteLock.binary = null;
    const directory = fs.realpathSync(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'sqlite-explorer-unread-entries-')));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const marked = path.join(directory, 'marked.db');
    const plain = path.join(directory, 'plain.db');
    for (const file of [marked, plain]) await fs.promises.writeFile(file, 'old database bytes', { mode: 0o640 });
    await fs.promises.chmod(marked, 0o640);
    await fs.promises.chmod(plain, 0o640);
    // The owning group refused, and an account let in: the mode's group bits are the mask.
    execFileSync('setfacl', ['-m', 'g::---,u:65534:rw-', marked]);
    assert.strictEqual(fs.statSync(marked).mode & 0o777, 0o660);
    withoutGetfacl(t, 'not there');
    const saved: Record<string, string[]> = {};
    for (const file of [marked, plain]) {
      saved[file] = [];
      await writeDatabaseSnapshotAtomically(fs, undefined, file, async (candidate, mode) => {
        await fs.promises.writeFile(candidate, 'new database bytes', { flag: 'wx', mode });
      }, undefined, (_level, message) => { saved[file].push(message); });
    }
    t.mock.restoreAll();
    assert.strictEqual(fs.statSync(marked).mode & 0o777, 0o600);
    assert.ok(saved[marked].some((message) => /could not be read, so its new file gives no account but its owner/.test(message)), String(saved[marked]));
    // The control: a file with no entries keeps its mode, as before.
    assert.strictEqual(fs.statSync(plain).mode & 0o777, 0o640);
    assert.ok(saved[plain].includes('The access-control entries of the database could not be looked at, so its new file has what its folder gives.'), String(saved[plain]));
    assert.ok(!saved[plain].some((message) => /could not be read, so its new file gives no account/.test(message)), String(saved[plain]));
  });

  it('reads a file\'s own entries as getfacl reads them where getfacl gives no answer, through a descriptor that only names the file too', { skip: (runtime === null || !fs.existsSync(runtime)) && 'no bundled runtime here' }, async (t) => {
    const was = runtimeWriteLock.binary;
    const tools = accessEntryTools.use;
    t.after(() => { runtimeWriteLock.binary = was; accessEntryTools.use = tools; });
    accessEntryTools.use = undefined;
    const directory = fs.realpathSync(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'sqlite-explorer-own-entries-')));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const shapes: Record<string, [number, string | undefined]> = {
      'its mode only': [0o640, undefined],
      'a named account and a mask': [0o640, 'u:1001:rw-,g:2001:---,m::rw-'],
      'one this account may not read': [0o200, 'g:2001:r--']
    };
    const fds: number[] = [];
    for (const [name, [mode, entries]] of Object.entries(shapes)) {
      const file = path.join(directory, name.replace(/[^a-z]/g, '-'));
      await fs.promises.writeFile(file, 'x');
      if (entries) execFileSync('setfacl', ['-m', entries, file]);
      await fs.promises.chmod(file, mode);
      // As a save opens the file it replaces: a descriptor that only names it.
      fds.push(fs.openSync(file, 0o10000000));
    }
    try {
      runtimeWriteLock.binary = runtime;
      const byGetfacl = linuxTools!.read(fds.map((fd) => ({ fd, path: '' })));
      assert.notStrictEqual(byGetfacl, undefined);
      assert.ok(byGetfacl![1].includes('user:1001:rw-'), String(byGetfacl![1]));
      for (const how of ['not there', 'no answer'] as const) {
        const asked = withoutGetfacl(t, how);
        const byRuntime = linuxTools!.read(fds.map((fd) => ({ fd, path: '' })));
        t.mock.restoreAll();
        assert.deepStrictEqual(byRuntime, byGetfacl, how);
        assert.ok(asked.includes(runtime!), `${how}: ${asked}`);
      }
      // The control: no runtime, and no getfacl: no answer, as before.
      runtimeWriteLock.binary = null;
      withoutGetfacl(t, 'not there');
      assert.strictEqual(linuxTools!.read(fds.map((fd) => ({ fd, path: '' }))), undefined);
      t.mock.restoreAll();
    } finally {
      for (const fd of fds) fs.closeSync(fd);
    }
  });

  it('reads a list of more than 1,024 entries whole, and through a descriptor that only names the folder', {
    skip: ((runtime === null || !fs.existsSync(runtime)) && 'no bundled runtime here') || (!fs.existsSync('/dev/shm') && 'no tmpfs at /dev/shm')
  }, async (t) => {
    const was = runtimeWriteLock.binary;
    const tools = accessEntryTools.use;
    t.after(() => { runtimeWriteLock.binary = was; accessEntryTools.use = tools; });
    accessEntryTools.use = undefined;
    runtimeWriteLock.binary = runtime;
    // tmpfs keeps a list that long; a 4 KiB block of ext4 does not.
    const directory = fs.realpathSync(await fs.promises.mkdtemp('/dev/shm/sqlite-explorer-long-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const folder = path.join(directory, 'long');
    await fs.promises.mkdir(folder);
    childProcess.execFileSync('setfacl', ['-d', '-M', '-', folder], { input: Array.from({ length: 1100 }, (_, i) => `u:${20000 + i}:r-x`).join('\n') + '\n' });
    const readable = fs.openSync(folder, 'r');
    const named = fs.openSync(folder, 0o10000000 | fs.constants.O_DIRECTORY);
    try {
      const byGetfacl = linuxTools!.handedDown!([readable]);
      assert.strictEqual(byGetfacl?.[0].filter(entry => /^default:user:2\d{4}:r-x$/.test(entry)).length, 1100);
      // getfacl through the descriptor that only names the folder.
      assert.deepStrictEqual(linuxTools!.handedDown!([named]), byGetfacl);
      for (const how of ['not there', 'no answer'] as const) {
        withoutGetfacl(t, how);
        assert.deepStrictEqual(linuxTools!.handedDown!([readable, named]), [byGetfacl![0], byGetfacl![0]], how);
        t.mock.restoreAll();
      }
    } finally {
      fs.closeSync(readable);
      fs.closeSync(named);
    }
  });
  it('tells a folder with nothing past its mode from one with entries as getfacl does, through the runtime where getfacl gives no answer', { skip: (runtime === null || !fs.existsSync(runtime)) && 'no bundled runtime here' }, async (t) => {
    const was = runtimeWriteLock.binary;
    t.after(() => { runtimeWriteLock.binary = was; });
    const directory = fs.realpathSync(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'sqlite-explorer-own-entries-')));
    const shapes: Record<string, string[] | undefined> = {
      'nothing past its mode': undefined,
      'an entry of its own': ['-m', 'u:1001:rwx'],
      'an entry it hands down': ['-d', '-m', 'u:1001:rwx']
    };
    const folders: string[] = [];
    for (const [name, args] of Object.entries(shapes)) {
      const folder = path.join(directory, name.replace(/[^a-z]/g, '-'));
      await fs.promises.mkdir(folder);
      fs.chmodSync(folder, 0o775);
      if (args) execFileSync('setfacl', [...args, folder]);
      folders.push(folder);
    }
    // One this account may enter and not list.
    fs.chmodSync(folders[0], 0o371);
    t.after(() => {
      fs.chmodSync(folders[0], 0o775);
      fs.rmSync(directory, { recursive: true, force: true });
    });
    runtimeWriteLock.binary = runtime;
    const byGetfacl = folders.map(folder => folderHasOnlyItsMode(folder));
    assert.deepStrictEqual(byGetfacl, [true, false, false]);
    for (const how of ['not there', 'no answer'] as const) {
      const asked = withoutGetfacl(t, how);
      const byRuntime = folders.map(folder => folderHasOnlyItsMode(folder));
      t.mock.restoreAll();
      assert.deepStrictEqual(byRuntime, byGetfacl, how);
      assert.ok(asked.includes(runtime!), how);
    }
    // Without an answer from either: more than its mode.
    runtimeWriteLock.binary = null;
    withoutGetfacl(t, 'not there');
    const unanswered = folderHasOnlyItsMode(folders[0]);
    t.mock.restoreAll();
    assert.strictEqual(unanswered, false);
  });
  it('reads a folder without an NFSv4 access list as one whose list lets no one else change it, through the runtime', { skip: (runtime === null || !fs.existsSync(runtime)) && 'no bundled runtime here' }, async (t) => {
    const was = runtimeWriteLock.binary;
    t.after(() => { runtimeWriteLock.binary = was; });
    const directory = fs.realpathSync(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'sqlite-explorer-nfs4-')));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const held = fs.openSync(directory, 0o10000000 | fs.constants.O_DIRECTORY);
    try {
      runtimeWriteLock.binary = runtime;
      assert.deepStrictEqual(volumeKinds.nfs4([held]), [false]);
      assert.strictEqual(volumeKinds.nfs4Changes(held), 'none');
      runtimeWriteLock.binary = null;
      assert.strictEqual(volumeKinds.nfs4Changes(held), undefined);
    } finally {
      fs.closeSync(held);
    }
  });
  const compiler = childProcess.spawnSync('cc', ['--version']).status === 0;
  it('reads an NFSv4 access list the system does not give as one it did not give, through the runtime', {
    skip: ((runtime === null || !fs.existsSync(runtime)) && 'no bundled runtime here') || (!compiler && 'no C compiler here')
  }, async (t) => {
    const was = runtimeWriteLock.binary;
    t.after(() => { runtimeWriteLock.binary = was; });
    const directory = fs.realpathSync(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'sqlite-explorer-nfs4-refused-')));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    // Loaded into the runtime before the C library: the system's calls fail for an NFSv4 list.
    const shim = path.join(directory, 'refuse.so');
    fs.writeFileSync(path.join(directory, 'refuse.c'), [
      '#define _GNU_SOURCE',
      '#include <dlfcn.h>',
      '#include <errno.h>',
      '#include <string.h>',
      '#include <sys/types.h>',
      'static int refused(const char *name) { return strncmp(name, "system.nfs4_acl", 15) == 0; }',
      'ssize_t fgetxattr(int fd, const char *name, void *value, size_t size) {',
      '  if (refused(name)) { errno = EIO; return -1; }',
      '  return ((ssize_t (*)(int, const char *, void *, size_t)) dlsym(RTLD_NEXT, "fgetxattr"))(fd, name, value, size);',
      '}',
      'ssize_t getxattr(const char *path, const char *name, void *value, size_t size) {',
      '  if (refused(name)) { errno = EIO; return -1; }',
      '  return ((ssize_t (*)(const char *, const char *, void *, size_t)) dlsym(RTLD_NEXT, "getxattr"))(path, name, value, size);',
      '}'
    ].join('\n'));
    execFileSync('cc', ['-shared', '-fPIC', '-o', shim, path.join(directory, 'refuse.c'), '-ldl']);
    const spawnSync = childProcess.spawnSync;
    t.mock.method(childProcess, 'spawnSync', ((program: string, args: string[], options: { env?: NodeJS.ProcessEnv }) =>
      (spawnSync as (...given: unknown[]) => unknown)(program, args, program === runtime ? { ...options, env: { ...options.env, LD_PRELOAD: shim } } : options)
    ) as unknown as typeof childProcess.spawnSync);
    const held = fs.openSync(directory, 0o10000000 | fs.constants.O_DIRECTORY);
    try {
      runtimeWriteLock.binary = runtime;
      assert.strictEqual(volumeKinds.nfs4Changes(held), 'unreadable');
      t.mock.restoreAll();
      // Control: the same folder, the system's calls as they are.
      assert.strictEqual(volumeKinds.nfs4Changes(held), 'none');
    } finally {
      fs.closeSync(held);
    }
  });
});

describe('a file\'s own entries, set through the bundled runtime where setfacl gives no answer (Linux)', {
  skip: (process.platform !== 'linux' && 'Linux only') || NO_REAL_ENTRIES
}, () => {
  const runtime = nativeBinaryPathFor(path.resolve(__dirname, '..', '..'));
  const library = runtime ? path.join(path.dirname(runtime), 'query-plan.so') : undefined;
  // The bundled library sets entries on Linux once it has the call; until then these say so and check nothing.
  const libraryTells = library !== undefined && fs.existsSync(library) && fs.readFileSync(library).includes('sqlite_explorer_set_entries');
  const printed = (file: string): string => execFileSync('getfacl', ['-c', '-p', '-n', '-E', file], { encoding: 'utf8' });
  /** setfacl, as where it is not there (`ENOENT`) or ends without an answer, while `asked` records each program started. */
  const withoutSetfacl = (t: { mock: { method: typeof import('node:test').mock.method } }, how: 'not there' | 'no answer'): string[] => {
    const asked: string[] = [];
    const spawnSync = childProcess.spawnSync;
    t.mock.method(childProcess, 'spawnSync', ((...args: unknown[]) => {
      asked.push(String(args[0]));
      if (/\/setfacl$/.test(String(args[0]))) {
        return how === 'not there'
          ? { pid: 0, output: [], stdout: '', stderr: '', status: null, signal: null, error: Object.assign(new Error('spawnSync setfacl ENOENT'), { code: 'ENOENT' }) }
          : { pid: 0, output: [], stdout: '', stderr: 'setfacl: failed', status: 1, signal: null };
      }
      return (spawnSync as (...given: unknown[]) => unknown)(...args);
    }) as typeof childProcess.spawnSync);
    return asked;
  };
  const scratch = async (t: { after: (done: () => void) => void }): Promise<string> => {
    const was = runtimeWriteLock.binary;
    const tools = accessEntryTools.use;
    t.after(() => { runtimeWriteLock.binary = was; accessEntryTools.use = tools; });
    accessEntryTools.use = undefined;
    runtimeWriteLock.binary = runtime;
    const directory = fs.realpathSync(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'sqlite-explorer-set-entries-')));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    return directory;
  };

  it('sets the entries setfacl sets, in any order and with the mask it makes, where setfacl is not there or gives no answer', async (t) => {
    if (!libraryTells) {
      t.diagnostic(`the bundled library has no call that sets entries on Linux yet (${library})`);
      return;
    }
    const directory = await scratch(t);
    const shapes = [
      ['user::rw-', 'user:65534:r--', 'group::r--', 'group:65533:rw-', 'mask::rw-', 'other::---'],
      // Named entries without a mask: setfacl makes one of what the group's entry and the named ones allow.
      ['user::rw-', 'user:65534:---', 'group::r-x', 'other::r--'],
      // Out of the kernel's order.
      ['other::r--', 'group:65533:r--', 'user:65534:rw-', 'group::r--', 'user::rw-', 'user:65532:r--'],
      // Its mode alone.
      ['user::rw-', 'group::r--', 'other::---']
    ];
    for (const how of ['not there', 'no answer'] as const) {
      for (const [index, entries] of shapes.entries()) {
        const what = `${how}: ${entries.join(',')}`;
        const control = path.join(directory, `control-${how.replace(' ', '-')}-${index}`);
        const made = path.join(directory, `made-${how.replace(' ', '-')}-${index}`);
        fs.writeFileSync(control, '', { mode: 0o600 });
        fs.writeFileSync(made, '', { mode: 0o600 });
        // The control: setfacl itself.
        execFileSync('setfacl', ['--set-file=-', control], { input: `${entries.join('\n')}\n` });
        const asked = withoutSetfacl(t, how);
        const fd = fs.openSync(made, 'r+');
        let set: boolean;
        try {
          set = linuxTools!.write(fd, entries);
        } finally {
          fs.closeSync(fd);
          t.mock.restoreAll();
        }
        assert.strictEqual(set, true, what);
        assert.ok(asked.includes(runtime!), `${what}: ${asked}`);
        assert.strictEqual(printed(made), printed(control), what);
        assert.strictEqual(fs.statSync(made).mode & 0o777, fs.statSync(control).mode & 0o777, what);
      }
    }
    // Entries setfacl refuses too (an account named twice): not set, and the file keeps its own.
    const refused = path.join(directory, 'refused');
    fs.writeFileSync(refused, '', { mode: 0o640 });
    execFileSync('setfacl', ['-m', 'u:65534:r--', refused]);
    const before = printed(refused);
    withoutSetfacl(t, 'not there');
    const fd = fs.openSync(refused, 'r+');
    try {
      assert.strictEqual(linuxTools!.write(fd, ['user::rw-', 'user:65534:r--', 'user:65534:rw-', 'group::r--', 'mask::rw-', 'other::---']), false);
      // The control: no runtime and no setfacl, as before.
      runtimeWriteLock.binary = null;
      assert.strictEqual(linuxTools!.write(fd, ['user::rw-', 'group::r--', 'other::---']), false);
    } finally {
      fs.closeSync(fd);
      t.mock.restoreAll();
    }
    assert.strictEqual(printed(refused), before);
  });

it('starts a runtime that says nothing once for a file\'s entries, and passes it over after that', async (t) => {
    const directory = await scratch(t);
    const starts = path.join(directory, 'starts');
    const silent = standIn(directory, `echo >> '${starts}'\nexec sleep 30`, true);
    const wait = runtimeWriteLock.answerWaitMs;
    t.after(() => { runtimeWriteLock.answerWaitMs = wait; });
    runtimeWriteLock.answerWaitMs = 300;
    runtimeWriteLock.binary = silent;
    const file = path.join(directory, 'file');
    fs.writeFileSync(file, '', { mode: 0o600 });
    const fd = fs.openSync(file, 'r+');
    const entries = ['user::rw-', 'user:65534:r--', 'group::r--', 'mask::r--', 'other::---'];
    try {
      for (const how of ['no answer', 'not there'] as const) {
        withoutSetfacl(t, how);
        assert.strictEqual(linuxTools!.write(fd, entries), false, how);
        t.mock.restoreAll();
      }
    } finally {
      fs.closeSync(fd);
      t.mock.restoreAll();
    }
    // Started for the first, passed over for the second: one line for each start.
    assert.strictEqual(fs.readFileSync(starts, 'utf8').split('\n').length - 1, 1);
    assert.strictEqual(printed(file).includes('user:65534'), false);
  });

  it('gives a new file the entries setfacl would, for a save and an export, and on a new file of another group, where setfacl is not there', async (t) => {
    if (!libraryTells) {
      t.diagnostic(`the bundled library has no call that sets entries on Linux yet (${library})`);
      return;
    }
    const directory = await scratch(t);
    const me = BigInt(process.getgid!());
    const otherGroup = me + 64000n;
    let count = 0;
    /** What the new file has after the call, with setfacl as given and the runtime as given. */
    const kept = (how: 'setfacl' | 'runtime' | 'neither', call: 'save' | 'export', oldEntries: string, moved: boolean): { left: unknown; printed: string } => {
      count += 1;
      const old = path.join(directory, `old-${count}`);
      fs.writeFileSync(old, 'old database bytes', { mode: 0o640 });
      execFileSync('setfacl', ['-m', oldEntries, old]);
      const stats = fs.statSync(old, { bigint: true });
      const target = { path: old, dev: stats.dev, ino: stats.ino };
      const fresh = path.join(directory, `fresh-${count}`);
      fs.writeFileSync(fresh, 'new database bytes', { mode: 0o600 });
      const fd = fs.openSync(fresh, 'r+');
      // The old file of another group: as the save reads it.
      const files = !moved ? fs : {
        ...fs,
        fstatSync: ((given: number, ...rest: unknown[]) => {
          const read = (fs.fstatSync as (...args: unknown[]) => fs.BigIntStats)(given, ...rest);
          return given === fd ? read : { ...read, gid: typeof read.gid === 'bigint' ? otherGroup : Number(otherGroup) };
        }) as unknown as typeof fs.fstatSync
      } as typeof fs;
      runtimeWriteLock.binary = how === 'runtime' ? runtime : null;
      if (how !== 'setfacl') withoutSetfacl(t, 'not there');
      let left: unknown;
      try {
        left = call === 'save'
          ? keepAccessEntries(files, target, { fd, path: fresh }, () => false, () => {})
          : keepAccessEntriesQuietly(files, target, { fd, path: fresh });
      } catch (error) {
        left = String(error);
      } finally {
        fs.closeSync(fd);
        t.mock.restoreAll();
      }
      return { left, printed: printed(fresh) };
    };
    for (const call of ['save', 'export'] as const) {
      for (const [oldEntries, moved] of [['u:65534:---,g:65533:r--', false], ['u:65534:r--', false], ['g:65533:---', true], ['u:65534:rw-', true]] as const) {
        const what = `${call} ${oldEntries}${moved ? ' (another group)' : ''}`;
        const bySetfacl = kept('setfacl', call, oldEntries, moved);
        const byRuntime = kept('runtime', call, oldEntries, moved);
        assert.deepStrictEqual(byRuntime, bySetfacl, what);
        // The control: neither the runtime nor setfacl, as before: not what setfacl gives.
        assert.notDeepStrictEqual(kept('neither', call, oldEntries, moved), bySetfacl, what);
      }
    }
  });
});

describe('the programs that read entries, given no folder\'s path', () => {
  type Start = { program: string; args: string[]; cwd?: string };
  /** What `call` gives, and every program started while it ran: its name, its arguments and the folder it was started in. */
  const recorded = <T>(t: import('node:test').TestContext, call: () => T): { value: T; starts: Start[] } => {
    const starts: Start[] = [];
    const spawnSync = childProcess.spawnSync;
    t.mock.method(childProcess, 'spawnSync', ((program: string, args: string[], options: { cwd?: string }) => {
      starts.push({ program, args: [...args], cwd: options?.cwd });
      return (spawnSync as (...given: unknown[]) => unknown)(program, args, options);
    }) as unknown as typeof childProcess.spawnSync);
    try {
      return { value: call(), starts };
    } finally {
      t.mock.restoreAll();
    }
  };
  /** Whether a program was given a path, or a name of the scratch directory's. */
  const givenAPath = (starts: readonly Start[], directory: string): boolean =>
    starts.some(start => start.args.some(arg => arg.startsWith('/') || arg.includes(path.basename(directory))));
  const upFrom = (at: string): string[] => (path.dirname(at) === at ? [at] : [at, ...upFrom(path.dirname(at))]);

  it('reads the entries of the folders on the way to a file from inside them (macOS)', { skip: process.platform === 'darwin' ? false : 'macOS lists' }, async (t) => {
    await withScratchDirectory(async (directory) => {
      const shared = path.join(directory, 'shared');
      const deep = path.join(shared, 'project');
      fs.mkdirSync(deep, { recursive: true });
      accessEntryTools.use = undefined;
      // The scratch directory as it is, and by a path through a link (the temporary folder's on macOS: /var).
      const throughLink = path.join(os.tmpdir(), path.relative(fs.realpathSync(os.tmpdir()), deep));
      assert.notStrictEqual(throughLink, deep);
      for (const entry of ['everyone allow add_file', 'everyone allow delete_child']) {
        execFileSync('/bin/chmod', ['+a', entry, shared]);
        try {
          for (const start of [deep, throughLink]) {
            const chain = upFrom(start);
            const { value, starts } = recorded(t, () => foldersOthersMayChange(chain));
            assert.deepStrictEqual(value, [chain[1]], entry);
            assert.ok(starts.length > 0 && starts.length <= 2, JSON.stringify(starts));
            assert.ok(!givenAPath(starts, directory), JSON.stringify(starts));
          }
        } finally {
          execFileSync('/bin/chmod', ['-N', shared]);
        }
      }
      // Control: no folder on the way lets another account change it.
      for (const start of [deep, throughLink]) {
        const { value, starts } = recorded(t, () => foldersOthersMayChange(upFrom(start)));
        assert.deepStrictEqual(value, []);
        assert.ok(!givenAPath(starts, directory), JSON.stringify(starts));
      }
      // One folder alone, and a folder that is not on the way to the first.
      execFileSync('/bin/chmod', ['+a', 'everyone allow add_file', shared]);
      const elsewhere = path.join(directory, 'elsewhere');
      fs.mkdirSync(elsewhere);
      const { value, starts } = recorded(t, () => foldersOthersMayChange([deep, elsewhere, shared]));
      assert.deepStrictEqual(value, [shared]);
      assert.ok(!givenAPath(starts, directory), JSON.stringify(starts));
      // A link among them is read as itself, as by its path: it has no entries of its own.
      fs.symlinkSync(shared, path.join(directory, 'link'));
      assert.deepStrictEqual(foldersOthersMayChange([path.join(directory, 'link')]), []);
      assert.deepStrictEqual(foldersOthersMayChange([path.join(directory, 'link', 'project'), path.join(directory, 'link')]), []);
    });
  });

  for (const by of ['the bundled runtime', 'the system Ruby'] as const) {
    const runtime = nativeBinaryPathFor(path.resolve(__dirname, '..', '..'));
    const skip = process.platform !== 'darwin' ? 'macOS lists' : by === 'the bundled runtime' && (runtime === null || !fs.existsSync(runtime)) ? 'no bundled runtime here' : false;
    it(`counts a folder whose stored entry holds a generic right beside those \`ls\` prints, read by ${by} (macOS)`, { skip }, async (t) => {
      const was = runtimeWriteLock.binary;
      t.after(() => { runtimeWriteLock.binary = was; });
      runtimeWriteLock.binary = by === 'the bundled runtime' ? runtime : null;
      accessEntryTools.use = undefined;
      const nobody = 'ffffeeeeddddccccbbbbaaaafffffffe';
      await withScratchDirectory(async (directory) => {
        const made = (name: string, stored: string): string => {
          const folder = path.join(directory, name);
          fs.mkdirSync(folder, { mode: 0o755 });
          const fd = fs.openSync(folder, 'r');
          try {
            assert.strictEqual(macStoredListTools!.write(fd, [stored]), true);
          } finally {
            fs.closeSync(fd);
          }
          // Printed as listing the folder and no more.
          assert.match(execFileSync('/bin/ls', ['-lde', folder], { encoding: 'utf8' }), /\n 0: user:nobody allow list(,file_inherit,directory_inherit,only_inherit)?\n$/);
          return folder;
        };
        const above = othersCanRenameIn(fs, directory);
        // Allows (1) listing (0x2), and with it writing (1 << 23) or every right (1 << 21).
        const write = made('write', `${nobody}0100000002008000`);
        const all = made('all', `${nobody}0100000002002000`);
        // The control: listing alone.
        const lists = made('lists', `${nobody}0100000002000000`);
        // Only handed down.
        const handed = made('handed', `${nobody}6101000002008000`);
        const folders = [write, lists, all, handed];
        assert.deepStrictEqual(foldersOthersMayChange(folders), [write, all, handed]);
        assert.deepStrictEqual(foldersOthersMayChange(folders, true), [write, all]);
        assert.strictEqual(othersCanRenameIn(fs, write), above ?? write);
        assert.strictEqual(othersCanRenameIn(fs, lists), above);

        // More folders than one start takes.
        const many = Array.from({ length: 10 }, (_none, index) => made(`lists-${index}`, `${nobody}0100000002000000`));
        const asked = recorded(t, () => foldersOthersMayChange([...many, all]));
        assert.deepStrictEqual(asked.value, [all]);
        const reader = by === 'the bundled runtime' ? runtime : '/usr/bin/ruby';
        assert.deepStrictEqual(asked.starts.map(start => start.program).filter(program => program !== '/bin/ls'), [reader, reader]);

        // Folders with no entry that allows anything: `ls` alone is started.
        const plain = path.join(directory, 'plain');
        fs.mkdirSync(plain);
        execFileSync('/bin/chmod', ['+a', 'everyone deny delete', plain]);
        const { value, starts } = recorded(t, () => foldersOthersMayChange([plain]));
        assert.deepStrictEqual([value, starts.map(start => start.program)], [[], ['/bin/ls']]);
      });
    });
  }

  for (const by of ['the bundled runtime', 'the system Ruby'] as const) {
    const runtime = nativeBinaryPathFor(path.resolve(__dirname, '..', '..'));
    const skip = process.platform !== 'darwin' ? 'macOS lists' : by === 'the bundled runtime' && (runtime === null || !fs.existsSync(runtime)) ? 'no bundled runtime here' : false;
    const nobody = 'ffffeeeeddddccccbbbbaaaafffffffe';
    const everyone = 'abcdefabcdefabcdefabcdef0000000c';
    const uid = 4294967294;
    const setUp = (t: import('node:test').TestContext): void => {
      const was = runtimeWriteLock.binary;
      t.after(() => { runtimeWriteLock.binary = was; });
      runtimeWriteLock.binary = by === 'the bundled runtime' ? runtime : null;
      accessEntryTools.use = undefined;
    };
    const give = (file: string, stored: string[]): string => {
      const fd = fs.openSync(file, 'r');
      try {
        assert.strictEqual(macStoredListTools!.write(fd, stored), true);
      } finally {
        fs.closeSync(fd);
      }
      return file;
    };

    it(`names the account of a stored entry whose generic right lets it rename on the way to a database, read by ${by} (macOS)`, { skip }, async (t) => {
      setUp(t);
      await withScratchDirectory(async (directory) => {
        const holding = (name: string, stored: string[]): { folder: string; database: string } => {
          const folder = path.join(directory, name);
          fs.mkdirSync(folder, { mode: 0o755 });
          const database = path.join(folder, 'database.db');
          fs.writeFileSync(database, '', { mode: 0o600 });
          return { folder: give(folder, stored), database };
        };
        const named = ({ folder, database }: { folder: string; database: string }) => [...new Set(renamersOnTheWay(database, false).filter(each => each.folder === folder).map(each => JSON.stringify(each.who)))];
        const account = JSON.stringify({ uid });
        // Allows (1) listing (0x2), and with it writing (1 << 23) or every right (1 << 21).
        const write = holding('write', [`${nobody}0100000002008000`]);
        assert.deepStrictEqual(named(write), [account]);
        assert.deepStrictEqual(named(holding('all', [`${nobody}0100000002002000`])), [account]);
        // Among others: everyone refused removal, an id no account has and everyone allowed listing.
        const several = [`${everyone}0200000010000000`, `${'11111111222233334444555566667777'}0100000002000000`, `${nobody}0100000002008000`, `${everyone}0100000002000000`];
        assert.deepStrictEqual(named(holding('several', several)), [account]);
        // The controls: a write only handed down, and a refusal; listing alone is below.
        assert.deepStrictEqual(named(holding('handed', [`${nobody}6101000002008000`])), []);
        const refuses = holding('refuses', [`${nobody}0200000002008000`]);
        const { value, starts } = recorded(t, () => named(refuses));
        assert.deepStrictEqual([value, [...new Set(starts.map(start => start.program))]], [[], ['/bin/ls']]);

        // On the name itself: a journal it may remove.
        const beside = holding('beside', []);
        fs.writeFileSync(`${beside.database}-journal`, '', { mode: 0o600 });
        assert.deepStrictEqual(named(beside), []);
        give(`${beside.database}-journal`, [`${nobody}0100000002008000`]);
        assert.deepStrictEqual(named(beside), [account]);

        // Refused where that account may not write the database, and not where it may.
        assert.throws(() => assertRenamersMayWrite(write.database, false), /^Error: Accounts that can rename files in .* cannot write this database\. /);
        give(write.database, [`${nobody}0100000002008000`]);
        assertRenamersMayWrite(write.database, false);
        const lists = holding('lists', [`${nobody}0100000002000000`]);
        assert.deepStrictEqual(named(lists), []);
        assertRenamersMayWrite(lists.database, false);

        // A list that changed between the two readings gives no answer: it counts for every account.
        const stored = macStoredListTools!.read.bind(macStoredListTools);
        const changed = t.mock.method(macStoredListTools!, 'read', (files: AccessEntryFile[]) => stored(files)?.map(list => [...list, ...list]));
        assert.deepStrictEqual(named(write), [JSON.stringify({ everyone: true })]);
        changed.mock.restore();
        // Where nothing reads the stored list, what `ls` prints decides.
        accessEntryTools.storedLists = false;
        assert.deepStrictEqual(named(write), []);
      });
    });

    it(`takes a generic right in a file's stored list as the rights it stands for, read by ${by} (macOS)`, { skip }, async (t) => {
      setUp(t);
      await withScratchDirectory(async (directory) => {
        // Of nobody: may it change the file, by the account and by the entry; and may everyone.
        for (const [about, mode, stored, account, entry, all] of [
          ['allows reading', 0o644, `${nobody}0100000002000000`, false, false, false],
          ['allows reading and a generic write', 0o644, `${nobody}0100000002008000`, true, true, false],
          ['allows reading and every right', 0o644, `${nobody}0100000002002000`, true, true, false],
          ['refuses running', 0o666, `${nobody}0200000008000000`, true, false, true],
          ['refuses running and a generic write', 0o666, `${nobody}0200000008008000`, false, false, false],
          ['refuses everyone running and a generic write', 0o666, `${everyone}0200000008008000`, false, false, false]
        ] as const) {
          const file = path.join(directory, `${about}.db`);
          fs.writeFileSync(file, '');
          fs.chmodSync(file, mode);
          give(file, [stored]);
          const stats = fs.statSync(file);
          assert.strictEqual(mayChangeFile(file, stats, uid), account, about);
          assert.strictEqual(othersMayWrite(0o600, file), entry, about);
          const lets = databaseLets(file, stats);
          assert.deepStrictEqual([lets({ uid }), lets({ everyone: true })], [account, all], about);
        }
        // Beside a database without a list, one that lets an account change the journal's own list.
        const database = path.join(directory, 'plain.db');
        fs.writeFileSync(database, '', { mode: 0o600 });
        const journal = `${database}-journal`;
        fs.writeFileSync(journal, '', { mode: 0o600 });
        const writers = () => besideWriters(journal, fs.lstatSync(journal, { bigint: true }), database, fs.statSync(database));
        give(journal, [`${nobody}0100000002000000`]);
        assert.deepStrictEqual(writers(), []);
        give(journal, [`${nobody}0100000002008000`]);
        assert.deepStrictEqual(writers(), [{ entry: 'user:nobody', beyond: true }]);
      });
    });
  }

  it('has no answer about the folders on the way to a file when a folder `ls` read is not the one its path leads to (macOS)', { skip: process.platform === 'darwin' ? false : 'macOS lists' }, async (t) => {
    await withScratchDirectory(async (directory) => {
      accessEntryTools.use = undefined;
      for (const arm of ['moved', 'moved and put back', 'not moved'] as const) {
        const shared = path.join(directory, `shared-${arm.replace(/ /g, '-')}`);
        const deep = path.join(shared, 'between', 'project');
        const elsewhere = path.join(directory, `elsewhere-${arm.replace(/ /g, '-')}`);
        fs.mkdirSync(deep, { recursive: true });
        fs.mkdirSync(elsewhere);
        execFileSync('/bin/chmod', ['+a', 'everyone allow add_file', shared]);
        const chain = upFrom(deep);
        assert.strictEqual(chain[2], shared);
        // The folder between the first folder and `shared` is moved into another folder: `..` then leads there.
        const spawnSync = childProcess.spawnSync;
        t.mock.method(childProcess, 'spawnSync', ((program: string, args: string[], options: { cwd?: string }) => {
          if (arm === 'not moved' || program !== '/bin/ls' || options?.cwd !== deep) return (spawnSync as (...given: unknown[]) => unknown)(program, args, options);
          fs.renameSync(path.join(shared, 'between'), path.join(elsewhere, 'between'));
          try {
            return (spawnSync as (...given: unknown[]) => unknown)(program, args, { ...options, cwd: path.join(elsewhere, 'between', 'project') });
          } finally {
            if (arm === 'moved and put back') fs.renameSync(path.join(elsewhere, 'between'), path.join(shared, 'between'));
          }
        }) as unknown as typeof childProcess.spawnSync);
        try {
          assert.deepStrictEqual(foldersOthersMayChange(chain), arm === 'not moved' ? [shared] : undefined, arm);
        } finally {
          t.mock.restoreAll();
          execFileSync('/bin/chmod', ['-N', shared]);
        }
      }
    });
  });

  it('takes a folder it cannot start a program in for no answer, and a program that cannot be started for none there is (macOS)', { skip: process.platform === 'darwin' ? false : 'macOS lists' }, async (t) => {
    await withScratchDirectory(async (directory) => {
      accessEntryTools.use = undefined;
      for (const gone of [true, false]) {
        const folder = path.join(directory, `folder-${gone}`);
        fs.mkdirSync(folder);
        // Each start fails as the system fails one with no such program; in one arm the folder it was to start in is gone by then.
        t.mock.method(childProcess, 'spawnSync', ((_program: string, _args: string[], options: { cwd?: string }) => {
          if (gone && options?.cwd) fs.rmSync(options.cwd, { recursive: true, force: true });
          return { pid: 0, output: [], stdout: '', stderr: '', status: null, signal: null, error: Object.assign(new Error('spawnSync /bin/ls ENOENT'), { code: 'ENOENT' }) };
        }) as unknown as typeof childProcess.spawnSync);
        try {
          assert.strictEqual(readTwice(() => foldersOthersMayChange([folder])), gone ? undefined : 'not run');
        } finally {
          t.mock.restoreAll();
        }
      }
    });
  });

  it('reads a folder reached by its device and number (macOS)', { skip: process.platform === 'darwin' ? false : 'macOS lists' }, async () => {
    await withScratchDirectory(async (directory) => {
      accessEntryTools.use = undefined;
      const folder = path.join(directory, 'opened');
      fs.mkdirSync(folder);
      const stats = fs.statSync(folder, { bigint: true });
      const reach = `/.vol/${stats.dev}/${stats.ino}`;
      assert.deepStrictEqual(foldersOthersMayChange([reach]), []);
      execFileSync('/bin/chmod', ['+a', 'everyone allow add_file', folder]);
      assert.deepStrictEqual(foldersOthersMayChange([reach]), [reach]);
    });
  });

  it('reads a file\'s entries from inside its folder (macOS)', { skip: process.platform === 'darwin' ? false : 'macOS lists' }, async (t) => {
    await withScratchDirectory(async (directory) => {
      const database = path.join(directory, 'a.db');
      fs.writeFileSync(database, '');
      accessEntryTools.use = undefined;
      execFileSync('/bin/chmod', ['+a', 'everyone allow write', database]);
      const shared = recorded(t, () => othersMayWrite(0o644, database));
      assert.strictEqual(shared.value, true);
      assert.ok(!givenAPath(shared.starts, directory), JSON.stringify(shared.starts));
      assert.deepStrictEqual(shared.starts.map(start => start.args.at(-1)), ['./a.db']);
      // Control: an entry that does not let anyone change it.
      execFileSync('/bin/chmod', ['-N', database]);
      execFileSync('/bin/chmod', ['+a', 'everyone allow read', database]);
      assert.strictEqual(othersMayWrite(0o644, database), false);
    });
  });

  it('reads a folder\'s entries through a descriptor of it (Linux)', { skip: process.platform === 'linux' && fs.existsSync('/usr/bin/setfacl') && (fs.existsSync('/usr/bin/getfacl') || fs.existsSync('/bin/getfacl')) ? false : 'Linux with getfacl and setfacl' }, async (t) => {
    await withScratchDirectory(async (directory) => {
      const folder = path.join(directory, 'plain');
      fs.mkdirSync(folder, { mode: 0o755 });
      fs.chmodSync(folder, 0o755);
      const plain = recorded(t, () => folderHasOnlyItsMode(folder));
      assert.strictEqual(plain.value, true);
      assert.ok(plain.starts.length > 0 && !givenAPath(plain.starts.map(start => ({ ...start, args: start.args.filter(arg => arg !== '/proc/self/fd/3') })), directory), JSON.stringify(plain.starts));
      // Control: an entry for another account.
      execFileSync('setfacl', ['-m', 'u:65534:rwx', folder]);
      const more = recorded(t, () => folderHasOnlyItsMode(folder));
      assert.strictEqual(more.value, false);
      assert.ok(!givenAPath(more.starts.map(start => ({ ...start, args: start.args.filter(arg => arg !== '/proc/self/fd/3') })), directory), JSON.stringify(more.starts));
    });
  });
});

describe('a database whose stored list refuses its removal (macOS)', () => {
  const stored = (file: string): string[] => {
    const fd = fs.openSync(file, 'r');
    try {
      const read = macStoredListTools!.read([{ fd, path: file }]);
      assert.ok(read, 'the stored list is read');
      return read[0];
    } finally {
      fs.closeSync(fd);
    }
  };
  const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
  const made = (file: string, value: string): void => {
    const database = new DatabaseSync(file);
    try {
      database.exec(`CREATE TABLE IF NOT EXISTS t(v); DELETE FROM t; INSERT INTO t VALUES ('${value}')`);
    } finally {
      database.close();
    }
  };
  const held = (file: string): unknown => {
    const database = new DatabaseSync(file, { readOnly: true });
    try {
      return database.prepare('SELECT v FROM t').get()?.v;
    } finally {
      database.close();
    }
  };

  it('is saved by writing into it, which keeps its number and its whole list; beside others who can rename, the refused copy is not left behind', { skip: process.platform === 'darwin' && macStoredListTools ? false : 'macOS stored lists' }, async () => {
    accessEntryTools.use = undefined;
    for (const arm of ['refuses its removal', 'ordinary', 'refuses its removal, in a folder others can rename in'] as const) {
      await withScratchDirectory(async (directory) => {
        const folder = path.join(directory, 'folder');
        fs.mkdirSync(folder, { mode: 0o700 });
        if (arm.endsWith('rename in')) fs.chmodSync(folder, 0o777);
        const target = path.join(folder, 'database.db');
        made(target, 'old');
        try {
          if (arm !== 'ordinary') execFileSync('/bin/chmod', ['+a', 'everyone deny delete', target]);
          execFileSync('/bin/chmod', ['+a', 'user:nobody allow read', target]);
          const was = stored(target);
          const number = fs.statSync(target, { bigint: true }).ino;
          const failure = await writeDatabaseSnapshotAtomically(fs, undefined, target, async (candidate) => { made(candidate, 'new'); }, undefined, () => {})
            .then(() => undefined, (error: unknown) => error);
          if (arm.endsWith('rename in')) {
            // The rename is refused, as before, and the copy that took the file's list is removed.
            assert.match(String((failure as Error | undefined)?.message), /permission denied|not permitted|EACCES|EPERM/i, arm);
            assert.doesNotMatch(String((failure as Error).message), /cleanup also failed/, arm);
            assert.strictEqual(held(target), 'old', arm);
          } else {
            assert.strictEqual(failure, undefined, `${arm}: ${String(failure)}`);
            assert.strictEqual(held(target), 'new', arm);
            // Written into where its list refuses its removal; renamed onto otherwise.
            assert.strictEqual(fs.statSync(target, { bigint: true }).ino === number, arm === 'refuses its removal', arm);
          }
          assert.deepStrictEqual(stored(target), was, arm);
          assert.deepStrictEqual(fs.readdirSync(folder), ['database.db'], arm);
        } finally {
          execFileSync('/bin/chmod', ['-R', '-N', folder]);
        }
      });
    }
  });
});

describe('a volume that shows each file\'s mode as entries (macOS)', { skip: process.platform !== 'darwin' || !macStoredListTools ? 'macOS stored lists' : noRuntime }, () => {
  // As a Linux NFSv4 server (knfsd) shows a mode through the acl mount option of macOS's client, read as
  // stored lists (measured): the well-known file's owner, file's group and everyone, each allowed what the
  // mode gives it, with the attribute rights any mode gives. By the file's whole mode, in octal.
  const entry = (who: string, rights: string, flags = '01000000'): string => `abcdefabcdefabcdefabcdef${who}${flags}${rights}`;
  const [owner, group, everyone] = ['0000000a', '00000010', '0000000c'];
  const shown: Record<string, string[]> = {
    100600: [entry(owner, 'a6199001'), entry(group, '80081000'), entry(everyone, '80081000')],
    100640: [entry(owner, 'a6199001'), entry(group, '82081001'), entry(everyone, '80081000')],
    100644: [entry(owner, 'a6199001'), entry(group, '82081001'), entry(everyone, '82081001')],
    100000: [entry(owner, '80191000'), entry(group, '80081000'), entry(everyone, '80081000')],
    40700: [entry(owner, 'ee19d001'), entry(group, '80081000'), entry(everyone, '80081000')],
    40755: [entry(owner, 'ee19d001'), entry(group, '8a085001'), entry(everyone, '8a085001')],
    40000: [entry(owner, '80191000'), entry(group, '80081000'), entry(everyone, '80081000')]
  };
  /**
   * A stand-in for the runtime whose stored-list script answers as such a volume: each file's list by its
   * mode, or the one `lists` holds for its number; a clear gives the file mode 0, as the server takes an
   * empty list. A write of any entry, and a mode it has no list for, are noted in `log` and not answered.
   */
  const volume = (directory: string): { at: string; log: string; lists: string } => {
    const log = path.join(directory, 'model.log');
    const lists = path.join(directory, 'lists.json');
    const script = path.join(directory, 'model.js');
    fs.writeFileSync(log, '');
    fs.writeFileSync(script, `
const fs = require('fs');
const shown = ${JSON.stringify(shown)};
const [command, count] = process.argv.slice(5);
fs.appendFileSync(${JSON.stringify(log)}, command + '\\n');
const listOf = (fd) => {
  const stats = fs.fstatSync(fd);
  const own = fs.existsSync(${JSON.stringify(lists)}) ? JSON.parse(fs.readFileSync(${JSON.stringify(lists)}, 'utf8'))[String(stats.ino)] : undefined;
  const list = own ?? shown[stats.mode.toString(8)];
  if (!list) fs.appendFileSync(${JSON.stringify(log)}, 'unknown mode ' + stats.mode.toString(8) + '\\n');
  return list;
};
const print = (fds) => {
  const read = fds.map(listOf);
  if (read.some((list) => !list)) process.exit(1);
  process.stdout.write('started\\n' + read.map((list) => (list.length ? list.join(' ') : '-')).join('\\n') + '\\n');
};
if (command === 'read') print(Array.from({ length: Number(count) }, (_, index) => index + 3));
else if (command === 'clear') { fs.fchmodSync(3, 0); print([3]); }
else if (command === 'write') {
  const given = fs.readFileSync(0, 'utf8').split('\\n').filter(Boolean);
  if (given.length > 0) { fs.appendFileSync(${JSON.stringify(log)}, 'write ' + given.join(' ') + '\\n'); process.exit(1); }
  fs.fchmodSync(3, 0);
  process.stdout.write('started\\n');
} else process.exit(1);
`);
    const at = standIn(directory, `case "$2" in */access-entries.js) case "$4" in read|clear|write) exec '${process.execPath}' '${script}' "$@";; esac;; esac\nexec "$REAL" "$@"`, true);
    return { at, log, lists };
  };
  const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');

  it('saves a database there in both saves, with its mode, as on a volume that keeps no list', async () => {
    accessEntryTools.use = undefined;
    for (const save of ['atomic', 'paged'] as const) {
      for (const mode of [0o600, 0o640, 0o644]) {
        const arm = `${save} ${mode.toString(8)}`;
        await withScratchDirectory(async (directory) => {
          const model = volume(directory);
          const folder = path.join(directory, 'folder');
          fs.mkdirSync(folder, { mode: 0o755 });
          fs.chmodSync(folder, 0o755);
          const target = path.join(folder, 'database.db');
          const database = new DatabaseSync(target);
          database.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, payload BLOB)');
          const insert = database.prepare('INSERT INTO items VALUES (?, ?)');
          for (let index = 1; index <= 40; index++) insert.run(index, new Uint8Array(2048).fill(index));
          database.close();
          fs.chmodSync(target, mode);
          const said: string[] = [];
          const logger = (_level: string, message: string): void => { said.push(message); };
          const failure = await withRuntime(async () => {
            if (save === 'atomic') {
              const replacement = path.join(directory, 'replacement.db');
              const written = new DatabaseSync(replacement);
              written.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, payload BLOB); INSERT INTO items VALUES (3, zeroblob(10))');
              written.close();
              const bytes = fs.readFileSync(replacement);
              await writeDatabaseSnapshotAtomically(fs, undefined, target, async (candidate) => { fs.writeFileSync(candidate, bytes, { flag: 'wx', mode: 0o600 }); }, undefined, logger);
              return;
            }
            const opened = await createDatabaseEngine({ content: null, filePath: target, maxSize: 0, pagedOpenThresholdBytes: 4096, allowPagedFallback: true, readOnlyMode: false } as Parameters<typeof createDatabaseEngine>[0]);
            assert.strictEqual(opened.storage, 'paged', arm);
            const engine = opened.operations as unknown as { executeQuery(sql: string): Promise<unknown>; exportPagedWritableOverlay(): Parameters<typeof writePagedWritableOverlayToFile>[3]; close?(): Promise<void> };
            try {
              await engine.executeQuery('UPDATE items SET payload = zeroblob(10) WHERE id = 3');
              await writePagedWritableOverlayToFile(fs, target, target, engine.exportPagedWritableOverlay(), logger);
            } finally {
              await engine.close?.();
            }
          }, model.at).then(() => undefined, (error: unknown) => error);
          assert.strictEqual(failure, undefined, `${arm}: ${String(failure)}`);
          const check = new DatabaseSync(target, { readOnly: true });
          try {
            assert.deepStrictEqual({ ...check.prepare('SELECT length(payload) AS n FROM items WHERE id = 3').get() }, { n: 10 }, arm);
          } finally {
            check.close();
          }
          assert.strictEqual(fs.statSync(target).mode & 0o777, mode, arm);
          assert.deepStrictEqual(fs.readdirSync(folder), ['database.db'], arm);
          assert.deepStrictEqual(said, [], arm);
          // Every list it was asked for was one such a volume shows, and no entry was written.
          assert.doesNotMatch(fs.readFileSync(model.log, 'utf8'), /^(unknown mode|write) /m, arm);
        });
      }
    }
  });

  it('reads such a list as no list, and keeps every other list whole', async () => {
    const named = 'ffffeeeeddddccccbbbbaaaa000010e1';
    const cases: Array<{ about: string; mode: number; list: string[]; none: boolean }> = [
      { about: 'a file of mode 0640 as shown', mode: 0o640, list: shown[100640], none: true },
      { about: 'a file of mode 0660 as shown', mode: 0o660, list: [entry(owner, 'a6199001'), entry(group, 'a6081001'), entry(everyone, '80081000')], none: true },
      { about: 'a refusal, as a mode 0604 is shown', mode: 0o604, list: [entry(owner, 'a6199001'), entry(group, '80081000'), entry(group, '02000000', '02000000'), entry(everyone, '82081001')], none: false },
      { about: 'an entry that names an account', mode: 0o640, list: [...shown[100640].slice(0, 1), `${named}0100000082081001`, ...shown[100640].slice(1)], none: false },
      // The id of the account numbered 16 ends as the file's group's does.
      { about: 'an entry that names an account whose id ends as a well-known one', mode: 0o640, list: [...shown[100640].slice(0, 1), 'ffffeeeeddddccccbbbbaaaa000000100100000082081001', ...shown[100640].slice(2)], none: false },
      { about: 'an entry with a flag', mode: 0o640, list: [entry(owner, 'a6199001', '11000000'), ...shown[100640].slice(1)], none: false },
      { about: 'a right past its class', mode: 0o640, list: [...shown[100640].slice(0, 2), entry(everyone, '82081001')], none: false },
      { about: 'a right everyone has that the file\'s group has not', mode: 0o604, list: [entry(owner, 'a6199001'), entry(group, '80081000'), entry(everyone, '82081001')], none: false },
      { about: 'generic write for the file\'s group', mode: 0o660, list: [entry(owner, 'a6199001'), entry(group, 'a6089001'), entry(everyone, '80081000')], none: false },
      // What `chmod +a` makes, within the mode or not: no entry has the rights any mode gives.
      { about: 'everyone allowed to read, as chmod sets it', mode: 0o644, list: [entry(everyone, '02000000')], none: false },
      { about: 'each class allowed what its mode gives, as chmod sets it', mode: 0o644, list: [entry(owner, '26000000'), entry(group, '02000000'), entry(everyone, '02000000')], none: false },
      { about: 'the three in another order', mode: 0o640, list: [shown[100640][1], shown[100640][0], shown[100640][2]], none: false },
      { about: 'one of the three left out', mode: 0o640, list: shown[100640].slice(0, 2), none: false }
    ];
    await withScratchDirectory(async (directory) => {
      const model = volume(directory);
      const file = path.join(directory, 'database.db');
      fs.writeFileSync(file, 'bytes');
      const fd = fs.openSync(file, 'r');
      try {
        for (const { about, mode, list, none } of cases) {
          fs.fchmodSync(fd, mode);
          fs.writeFileSync(model.lists, JSON.stringify({ [String(fs.fstatSync(fd).ino)]: list }));
          const read = await withRuntime(async () => macStoredListTools!.read([{ fd, path: file }]), model.at);
          assert.deepStrictEqual(read, [none ? [] : list], about);
        }
      } finally {
        fs.closeSync(fd);
      }
    });
  });
});

describe('a folder on a network volume whose server keeps what a directory hands down (macOS)', { skip: process.platform !== 'darwin' ? 'macOS stored lists' : false }, () => {
  // The other account's id, as an NFSv4 server shows a Linux account numbered 4321 (measured), with stored lists.
  const other = 'ffffeeeeddddccccbbbbaaaa000010e1';
  const handsDown = `${other}61010000ee085001`;
  const letsRead = `${other}0100000082081001`;
  const inDirectory = `${other}0100000080081000`;
  const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
  /**
   * Programs that answer as such a server does after a client with the acl mount option took a list off: the
   * folder hands an entry for another account down to what is made in it; a directory made there keeps that entry
   * when its list is taken off, which gives it mode 0, and a file made in that directory gets an entry that lets
   * that account read. `keeps`: an entry that applies to the directory itself is kept too. A list written is the
   * file's from then on; writing none gives a file mode 0, as the server does.
   */
  // The three entries such a server shows for a mode, as onlyItsMode reads them.
  const forMode = (mode: number, directory: boolean): string[] => {
    const owner = (mode >> 6) & 7;
    const group = (mode >> 3) & 7 & owner;
    const everyone = mode & 7 & group;
    const given = (bits: number, isOwner: boolean): number => 0x100880 | (isOwner ? 0x1100 : 0) | (bits & 4 ? 0x1000002 : 0)
      | (bits & 2 ? 0x24 | (directory ? 0x40 : 0) | (isOwner ? 0x800000 : 0) : 0) | (bits & 1 ? 0x400008 : 0);
    const hex = (rights: number): string => (rights >>> 0).toString(16).padStart(8, '0').match(/../g)!.reverse().join('');
    return ([['0000000a', owner, true], ['00000010', group, false], ['0000000c', everyone, false]] as const)
      .map(([id, bits, isOwner]) => `${'abcdef'.repeat(4)}${id}01000000${hex(given(bits, isOwner))}`);
  };
  // An entry that lets the other account read and enter a directory, applying to it.
  const letsEnter = `${other}010000008a085001`;
  /**
   * `shows`: what the save's own directory shows besides its list, read as it is at that moment: an entry
   * that lets the other account in once its mode is owner-only, or the three entries of its mode.
   */
  const server = (folder: string, keeps: boolean, shows?: 'an entry once owner-only' | 'its mode'): AccessEntryTools & { lists: Map<string, string[]>; isDirectory(fd: number): boolean } => {
    const lists = new Map<string, string[]>();
    const where = (stats: fs.BigIntStats): 'folder' | 'directory' | 'in directory' | 'in folder' | 'elsewhere' => {
      const at = fs.lstatSync(folder, { bigint: true });
      if (stats.dev === at.dev && stats.ino === at.ino) return 'folder';
      for (const name of fs.readdirSync(folder)) {
        const found = fs.lstatSync(path.join(folder, name), { bigint: true });
        if (found.ino === stats.ino) return found.isDirectory() ? 'directory' : 'in folder';
        if (found.isDirectory()) {
          for (const inner of fs.readdirSync(path.join(folder, name))) {
            if (fs.lstatSync(path.join(folder, name, inner), { bigint: true }).ino === stats.ino) return 'in directory';
          }
        }
      }
      return 'elsewhere';
    };
    const listOf = (fd: number): string[] => {
      const stats = fs.fstatSync(fd, { bigint: true });
      const key = String(stats.ino);
      if (!lists.has(key)) {
        const place = where(stats);
        lists.set(key, place === 'folder' ? [handsDown] : place === 'directory' ? [inDirectory, handsDown] : place === 'in directory' || place === 'in folder' ? [letsRead] : []);
      }
      return [...lists.get(key)!];
    };
    const shown = (fd: number): string[] => {
      const stats = fs.fstatSync(fd, { bigint: true });
      if (!shows || where(stats) !== 'directory') return [];
      const mode = Number(stats.mode & 0o777n);
      return shows === 'its mode' ? forMode(mode, true) : mode === 0o700 ? [letsEnter] : [];
    };
    return {
      lists,
      isDirectory: (fd) => where(fs.fstatSync(fd, { bigint: true })) === 'directory',
      // A directory or file made with nothing handed down gets what the folder hands down all the same: the
      // server keeps it (modelled as a plain make; not measured).
      bare: (_fd, name, kind) => {
        const at = path.join(folder, name);
        if (kind === 'directory') fs.mkdirSync(at, { mode: 0o700 });
        else fs.closeSync(fs.openSync(at, 'wx', 0o600));
        const fd = fs.openSync(at, 'r');
        try {
          const stats = fs.fstatSync(fd, { bigint: true });
          return { dev: BigInt.asUintN(64, stats.dev), ino: stats.ino, uid: stats.uid, bare: [...shown(fd), ...listOf(fd)].length === 0 };
        } finally {
          fs.closeSync(fd);
        }
      },
      readsByDescriptor: true,
      read: (files) => files.map((file) => [...shown(file.fd), ...listOf(file.fd)]),
      clear: (fd) => {
        const left = listOf(fd).filter((entry) => entry === handsDown || (keeps && entry === inDirectory));
        lists.set(String(fs.fstatSync(fd, { bigint: true }).ino), left);
        fs.fchmodSync(fd, 0);
        return left;
      },
      write: (fd, entries) => {
        lists.set(String(fs.fstatSync(fd, { bigint: true }).ino), [...entries]);
        if (entries.length === 0) fs.fchmodSync(fd, 0);
        return true;
      }
    };
  };
  let kinds: typeof volumeKinds.of;
  beforeEach(() => { kinds = volumeKinds.of; volumeKinds.of = () => ({ kind: 'nfs', local: false }); });
  afterEach(() => { volumeKinds.of = kinds; });

  const saveIn = async (
    save: 'atomic' | 'paged',
    directory: string,
    { keeps = false, targetList = [], shows, files = () => fs, mode: targetMode = 0o640 }: {
      keeps?: boolean;
      targetList?: string[];
      shows?: 'an entry once owner-only' | 'its mode';
      files?: (tools: ReturnType<typeof server>, target: string) => typeof fs;
      mode?: number;
    } = {}
  ) => {
    const folder = path.join(directory, 'folder');
    fs.mkdirSync(folder, { mode: 0o755 });
    const target = path.join(folder, 'database.db');
    const database = new DatabaseSync(target);
    database.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, payload BLOB)');
    const insert = database.prepare('INSERT INTO items VALUES (?, ?)');
    for (let index = 1; index <= 40; index++) insert.run(index, new Uint8Array(2048).fill(index));
    database.close();
    fs.chmodSync(target, targetMode);
    const tools = server(folder, keeps, shows);
    tools.lists.set(String(fs.statSync(target, { bigint: true }).ino), targetList);
    const through = files(tools, target);
    // The stored lists only: folders are still read with `ls`, as on such a mount.
    accessEntryTools.use = undefined;
    const stored = macStoredListTools!;
    const own = { read: stored.read, clear: stored.clear, write: stored.write, bare: stored.bare };
    Object.assign(stored, { read: tools.read, clear: tools.clear, write: tools.write, bare: tools.bare });
    const said: string[] = [];
    const logger = (_level: string, message: string): void => { said.push(message); };
    const failure = await (async () => {
      if (save === 'atomic') {
        const replacement = path.join(directory, 'replacement.db');
        const written = new DatabaseSync(replacement);
        written.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, payload BLOB); INSERT INTO items VALUES (3, zeroblob(10))');
        written.close();
        const bytes = fs.readFileSync(replacement);
        await writeDatabaseSnapshotAtomically(through, undefined, target, async (candidate) => { fs.writeFileSync(candidate, bytes, { flag: 'wx', mode: 0o600 }); }, undefined, logger);
        return;
      }
      const opened = await createDatabaseEngine({ content: null, filePath: target, maxSize: 0, pagedOpenThresholdBytes: 4096, allowPagedFallback: true, readOnlyMode: false } as Parameters<typeof createDatabaseEngine>[0]);
      assert.strictEqual(opened.storage, 'paged');
      const engine = opened.operations as unknown as { executeQuery(sql: string): Promise<unknown>; exportPagedWritableOverlay(): Parameters<typeof writePagedWritableOverlayToFile>[3]; close?(): Promise<void> };
      try {
        await engine.executeQuery('UPDATE items SET payload = zeroblob(10) WHERE id = 3');
        await writePagedWritableOverlayToFile(through, target, target, engine.exportPagedWritableOverlay(), logger);
      } finally {
        await engine.close?.();
      }
    })().then(() => undefined, (error: unknown) => error as Error).finally(() => { Object.assign(stored, own); });
    const now = fs.statSync(target, { bigint: true });
    return { failure, said, folder, list: tools.lists.get(String(now.ino)), mode: Number(now.mode & 0o777n), left: fs.readdirSync(folder).filter((name) => name !== 'database.db') };
  };

  it('gives the copy the list of the file it replaces in place of what the folder hands down, in both saves', async () => {
    for (const save of ['atomic', 'paged'] as const) {
      for (const targetHasIt of [false, true]) {
        const arm = `${save}, ${targetHasIt ? 'a file the folder gave the entry' : 'a file without the entry'}`;
        await withScratchDirectory(async (directory) => {
          const { failure, said, list, mode, left } = await saveIn(save, directory, { targetList: targetHasIt ? [letsRead] : [] });
          assert.strictEqual(failure, undefined, `${arm}: ${String(failure)}`);
          // The new file has the old one's list and mode: the other account reads it only where it did before.
          assert.deepStrictEqual(list, targetHasIt ? [letsRead] : [], arm);
          assert.strictEqual(mode, 0o640, arm);
          assert.deepStrictEqual(left, [], arm);
          assert.deepStrictEqual(said, [], arm);
        });
      }
    }
  });

  it('does not save through a directory whose kept entry lets the other account into it', async () => {
    for (const save of ['atomic', 'paged'] as const) {
      await withScratchDirectory(async (directory) => {
        const { failure, said, list, left } = await saveIn(save, directory, { keeps: true });
        if (save === 'paged') {
          assert.match(String(failure?.message), /hands down/, save);
          assert.deepStrictEqual(list, [], save);
        } else {
          // As before: saved as on a volume that keeps no list, and said.
          assert.strictEqual(failure, undefined, `${save}: ${String(failure)}`);
          assert.ok(said.some((line) => /could not be taken off/.test(line)), save);
        }
        assert.deepStrictEqual(left, [], save);
      });
    }
  });

  it('reads its own directory once it is owner-only, and goes on only where what applies to it lets no other account in', async () => {
    // Made wider than owner-only, as a server may: the directory's mode then lets its group in.
    const wider = (tools: ReturnType<typeof server>): typeof fs => new Proxy(fs, {
      get(real, key) {
        if (key !== 'fchmodSync') return Reflect.get(real, key);
        return (fd: number, mode: fs.Mode) => real.fchmodSync(fd, mode === 0o700 && tools.isDirectory(fd) ? 0o750 : mode);
      }
    });
    for (const [what, shows, files] of [
      ['an entry for the other account once owner-only', 'an entry once owner-only', undefined],
      ['a mode wider than owner-only', 'its mode', wider]
    ] as const) {
      for (const save of ['atomic', 'paged'] as const) {
        const arm = `${save}, ${what}`;
        await withScratchDirectory(async (directory) => {
          const { failure, said, list, mode, left } = await saveIn(save, directory, { shows, files });
          if (save === 'paged') {
            assert.match(String(failure?.message), /hands down/, arm);
            assert.deepStrictEqual([list, mode], [[], 0o640], arm);
          } else {
            // As before on a network volume: saved, and said.
            assert.strictEqual(failure, undefined, `${arm}: ${String(failure)}`);
            assert.ok(said.some((line) => /could not be taken off/.test(line)), arm);
          }
          assert.deepStrictEqual(left, [], arm);
        });
      }
    }
    // Control: the three entries of its mode, owner-only, as the server measured shows them.
    for (const save of ['atomic', 'paged'] as const) {
      await withScratchDirectory(async (directory) => {
        const { failure, said, list, mode, left } = await saveIn(save, directory, { shows: 'its mode' });
        assert.strictEqual(failure, undefined, `${save}: ${String(failure)}`);
        assert.deepStrictEqual([list, mode, left, said], [[], 0o640, [], []], save);
      });
    }
  });

  it('names the old owner, or leaves out what its entry allowed, where the new file has another owner', async () => {
    // A group-writable database of another account, whose list has the server's entries for its owner and
    // group. Modelled: the database's descriptor reads another owner, so the copy, this account's, has another.
    const theirs = (_tools: ReturnType<typeof server>, target: string): typeof fs => {
      const { dev, ino } = fs.statSync(target, { bigint: true });
      const owned = <T extends { dev: unknown; ino: unknown; uid: unknown }>(stats: T): T => {
        if (!stats || BigInt(stats.dev as number) !== dev || BigInt(stats.ino as number) !== ino) return stats;
        const another = Object.assign(Object.create(Object.getPrototypeOf(stats)), stats);
        another.uid = typeof stats.uid === 'bigint' ? stats.uid + 1n : (stats.uid as number) + 1;
        return another;
      };
      return new Proxy(fs, {
        get(real, key) {
          if (key !== 'fstatSync') return Reflect.get(real, key);
          return (...given: unknown[]) => owned((Reflect.get(real, key) as (...args: unknown[]) => fs.Stats)(...given));
        }
      });
    };
    const fileOwner = `${'abcdef'.repeat(4)}0000000a`;
    const [owner, group, everyone] = forMode(0o660, false);
    for (const save of ['atomic', 'paged'] as const) {
      for (const another of [true, false]) {
        const arm = `${save}, ${another ? 'another owner' : 'this account\'s'}`;
        await withScratchDirectory(async (directory) => {
          const targetList = [owner, letsRead, group, everyone];
          const { failure, list, left } = await saveIn(save, directory, { targetList, mode: 0o660, files: another ? theirs : undefined });
          assert.strictEqual(failure, undefined, `${arm}: ${String(failure)}`);
          if (another) {
            assert.ok(list && !list.some((entry) => entry.startsWith(fileOwner)), `${arm}: ${list}`);
            assert.ok(list.includes(letsRead) && list.includes(group), `${arm}: ${list}`);
          } else {
            assert.deepStrictEqual(list, targetList, arm);
          }
          assert.deepStrictEqual(left, [], arm);
        });
      }
    }
  });
});

describe('the NFSv4 access list a server keeps for a file a save replaces', () => {
  const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
  const kept = { writeInto: nfs4Lists.writeInto, copied: nfs4Lists.copied };
  afterEach(() => { nfs4Lists.writeInto = kept.writeInto; nfs4Lists.copied = kept.copied; });
  const NOT_GIVEN = /could not be given the access-control entries of the one it replaces\. The file was not changed\./;
  const UNSET = "The database's NFSv4 access list could not be given to its new file, which gives no account but its owner access.";

  /** A database of 40 pages or so, so that it opens paged. */
  const made = (directory: string): string => {
    const target = path.join(directory, 'database.db');
    const database = new DatabaseSync(target);
    database.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, payload BLOB)');
    const insert = database.prepare('INSERT INTO items VALUES (?, ?)');
    for (let index = 1; index <= 40; index++) insert.run(index, new Uint8Array(2048).fill(index));
    database.close();
    fs.chmodSync(target, 0o640);
    return target;
  };
  const payload = (target: string): number => {
    const check = new DatabaseSync(target, { readOnly: true });
    try {
      return Number((check.prepare('SELECT length(payload) AS n FROM items WHERE id = 3').get() as { n: number }).n);
    } finally {
      check.close();
    }
  };
  const save = async (kind: 'atomic' | 'paged', target: string, said: string[]): Promise<unknown> => {
    const logger = (_level: string, message: string): void => { said.push(message); };
    return withRuntime(async () => {
      if (kind === 'atomic') {
        const replacement = path.join(path.dirname(target), 'replacement.db');
        fs.copyFileSync(target, replacement);
        const written = new DatabaseSync(replacement);
        written.exec('UPDATE items SET payload = zeroblob(10) WHERE id = 3');
        written.close();
        const bytes = fs.readFileSync(replacement);
        fs.rmSync(replacement);
        await writeDatabaseSnapshotAtomically(fs, undefined, target, async (candidate) => { fs.writeFileSync(candidate, bytes, { flag: 'wx', mode: 0o600 }); }, undefined, logger);
        return;
      }
      const opened = await createDatabaseEngine({ content: null, filePath: target, maxSize: 0, pagedOpenThresholdBytes: 4096, allowPagedFallback: true, readOnlyMode: false } as Parameters<typeof createDatabaseEngine>[0]);
      assert.strictEqual(opened.storage, 'paged');
      const engine = opened.operations as unknown as { executeQuery(sql: string): Promise<unknown>; exportPagedWritableOverlay(): Parameters<typeof writePagedWritableOverlayToFile>[3]; close?(): Promise<void> };
      try {
        await engine.executeQuery('UPDATE items SET payload = zeroblob(10) WHERE id = 3');
        await writePagedWritableOverlayToFile(fs, target, target, engine.exportPagedWritableOverlay(), logger);
      } finally {
        await engine.close?.();
      }
    }).then(() => undefined, (error: unknown) => error);
  };

  for (const kind of ['atomic', 'paged'] as const) {
    it(`fails a ${kind} save, and leaves the file as it was, where the new file does not keep the list of the one it replaces`, async () => {
      await withScratchDirectory(async (directory) => {
        const target = made(directory);
        const before = { bytes: fs.readFileSync(target), ino: fs.statSync(target, { bigint: true }).ino };
        const asked: string[] = [];
        nfs4Lists.copied = (_fs, replaced, fresh) => {
          asked.push(replaced.path);
          assert.notStrictEqual(fresh.path, target);
          return 'refused';
        };
        const failure = await save(kind, target, []);
        assert.match(String((failure as Error)?.message), NOT_GIVEN, kind);
        assert.deepStrictEqual(asked, [target], kind);
        assert.ok(fs.readFileSync(target).equals(before.bytes), kind);
        assert.strictEqual(fs.statSync(target, { bigint: true }).ino, before.ino, kind);
        assert.deepStrictEqual(fs.readdirSync(directory), ['database.db'], kind);
      });
    });

    it(`saves where the new file keeps the list (${kind}), and where the runtime gives no answer gives its owner alone access and says so each time`, { skip: process.platform === 'win32' && 'Windows keeps no mode bits: chmod only sets or clears read-only' }, async () => {
      await withScratchDirectory(async (directory) => {
        const target = made(directory);
        nfs4Lists.copied = () => 'copied';
        const said: string[] = [];
        assert.strictEqual(await save(kind, target, said), undefined, kind);
        assert.strictEqual(payload(target), 10, kind);
        assert.strictEqual(fs.statSync(target).mode & 0o777, 0o640, kind);
        assert.ok(!said.includes(UNSET), kind);
        nfs4Lists.copied = () => undefined;
        for (let round = 0; round < 2; round++) {
          fs.chmodSync(target, 0o640);
          assert.strictEqual(await save(kind, target, said), undefined, kind);
          assert.strictEqual(payload(target), 10, kind);
          assert.strictEqual(fs.statSync(target).mode & 0o777, 0o600, kind);
        }
        assert.strictEqual(said.filter((line) => line === UNSET).length, 2, kind);
      });
    });
  }

  it('says on each save that the list was not given, over saves of both kinds', async () => {
    await withScratchDirectory(async (directory) => {
      const target = made(directory);
      nfs4Lists.copied = () => undefined;
      const said: string[] = [];
      for (const kind of ['atomic', 'paged', 'atomic'] as const) assert.strictEqual(await save(kind, target, said), undefined, kind);
      assert.strictEqual(said.filter((line) => line === UNSET).length, 3);
    });
  });

  it('lets an export go on where the new file does not keep the list', async () => {
    await withScratchDirectory(async (directory) => {
      const target = made(directory);
      const fresh = path.join(directory, 'fresh.db');
      fs.writeFileSync(fresh, 'x', { mode: 0o600 });
      const fd = fs.openSync(fresh, 'r');
      try {
        const opened = fs.statSync(target, { bigint: true });
        for (const answer of ['refused', undefined] as const) {
          let asked = 0;
          nfs4Lists.copied = () => { asked++; return answer; };
          keepAccessEntriesQuietly(fs, { path: target, dev: opened.dev, ino: opened.ino }, { fd, path: fresh });
          assert.strictEqual(asked, 1, String(answer));
        }
        nfs4Lists.copied = () => { throw new Error('changed'); };
        keepAccessEntriesQuietly(fs, { path: target, dev: opened.dev, ino: opened.ino }, { fd, path: fresh });
      } finally {
        fs.closeSync(fd);
      }
    });
  });

  it('gives nothing off an NFSv4 mount, and starts nothing', { skip: process.platform === 'win32' && 'the stand-in that counts the runtime\'s starts is a POSIX shell script' }, async () => {
    await withScratchDirectory(async (directory) => {
      const target = made(directory);
      const fresh = path.join(directory, 'fresh.db');
      fs.writeFileSync(fresh, 'x', { mode: 0o600 });
      const fd = fs.openSync(fresh, 'r');
      const starts = path.join(directory, 'starts');
      try {
        const opened = fs.statSync(target, { bigint: true });
        const counted = standIn(directory, `echo >> '${starts}'\nexit 1`, true);
        await withRuntime(async () => {
          assert.strictEqual(nfs4Lists.copied(fs, { path: target, dev: opened.dev, ino: opened.ino }, { fd, path: fresh }), 'none');
          assert.strictEqual(nfs4Lists.writeInto(fs, { path: target, dev: opened.dev, ino: opened.ino }), false);
        }, counted);
        assert.ok(!fs.existsSync(starts));
      } finally {
        fs.closeSync(fd);
      }
    });
  });

  const linux = process.platform === 'linux';
  it('reads the mount from the descriptor and answers as the runtime does (Linux)', { skip: !linux && 'Linux' }, async () => {
    await withScratchDirectory(async (directory) => {
      const target = made(directory);
      const fresh = path.join(directory, 'fresh.db');
      fs.writeFileSync(fresh, 'x', { mode: 0o600 });
      const fd = fs.openSync(fresh, 'r');
      try {
        const opened = fs.statSync(target, { bigint: true });
        const at = { path: target, dev: opened.dev, ino: opened.ino };
        // The mount of every descriptor read as an NFSv4 one.
        const mounted = String(fs.readFileSync('/proc/self/mountinfo', 'utf8')).replace(/ - \S+ /g, ' - nfs4 ');
        const asNfs4 = { ...fs, readFileSync: ((file: string, options?: unknown) => file === '/proc/self/mountinfo' ? mounted : fs.readFileSync(file, options as BufferEncoding)) as typeof fs.readFileSync };
        const seen = path.join(directory, 'seen');
        for (const [script, answer] of [
          [`printf 'started\\ncopied\\n'`, 'copied'],
          [`printf 'started\\nnone\\n'`, 'none'],
          [`printf 'started\\n'; exit 3`, 'refused'],
          [`printf 'started\\n'; exit 1`, undefined],
          [`printf 'started\\nmore\\n'`, undefined]
        ] as const) {
          const runtime = standIn(fs.mkdtempSync(path.join(directory, 'r-')), `echo "$4" "$(readlink /proc/self/fd/3)" "$(readlink /proc/self/fd/4)" > '${seen}'\n${script}`, true);
          const got = await withRuntime(async () => nfs4Lists.copied(asNfs4, at, { fd, path: fresh }), runtime);
          assert.strictEqual(got, answer, script);
          assert.strictEqual(fs.readFileSync(seen, 'utf8').trim(), `nfs4copy ${target} ${fresh}`, script);
          // Where the runtime is not bundled, or passed over, the route writes into the file.
          assert.strictEqual(await withRuntime(async () => nfs4Lists.writeInto(asNfs4, at), null), true);
          assert.strictEqual(await withRuntime(async () => nfs4Lists.writeInto(asNfs4, started(runtime) ?? at), runtime), false);
        }
        // A file of another owner, or of a group this account is not in, is written into whatever the runtime.
        const owner = (uid: bigint, gid: bigint) => ({ ...asNfs4, fstatSync: ((descriptor: number, options?: fs.StatOptions) => {
          const stats = fs.fstatSync(descriptor, { bigint: true });
          return Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, { uid, gid });
        }) as typeof fs.fstatSync });
        const mine = fs.statSync(target, { bigint: true });
        const strange = BigInt(Math.max(...process.getgroups!(), process.getegid!()) + 4242);
        const runtime = standIn(fs.mkdtempSync(path.join(directory, 'r-')), `printf 'started\\ncopied\\n'`, true);
        for (const [uid, gid, into] of [[mine.uid, mine.gid, false], [mine.uid + 1n, mine.gid, true], [mine.uid, strange, true]] as const) {
          assert.strictEqual(await withRuntime(async () => nfs4Lists.writeInto(owner(uid, gid), started(runtime) ?? at), runtime), into, `${uid} ${gid}`);
        }
        // Another file at the path: refused as a changed target.
        assert.throws(() => nfs4Lists.copied(asNfs4, { ...at, ino: at.ino + 1n }, { fd, path: fresh }), /changed/i);
      } finally {
        fs.closeSync(fd);
      }
    });
  });

  /** Marks the runtime at `binary` as one that has started in this session; undefined. */
  const started = (binary: string): undefined => {
    adoptRuntimeKnowledge({ binary, answerWaitMs: runtimeWriteLock.answerWaitMs, everStarted: true, cannotStart: false, silent: false });
    return undefined;
  };

  /** A file of this account's at `target`, on what reads as an NFSv4 mount, with the owner and group `owner` gives it. */
  const onNfs4Mount = (target: string, owner?: { uid: bigint; gid: bigint }) => {
    const mounted = String(fs.readFileSync('/proc/self/mountinfo', 'utf8')).replace(/ - \S+ /g, ' - nfs4 ');
    const opened = fs.statSync(target, { bigint: true });
    return {
      at: { path: target, dev: opened.dev, ino: opened.ino },
      fs: {
        ...fs,
        readFileSync: ((file: string, options?: unknown) => file === '/proc/self/mountinfo' ? mounted : fs.readFileSync(file, options as BufferEncoding)) as typeof fs.readFileSync,
        fstatSync: ((descriptor: number) => {
          const stats = fs.fstatSync(descriptor, { bigint: true });
          return owner ? Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, owner) : stats;
        }) as typeof fs.fstatSync
      }
    };
  };

  it('writes into the file on an NFSv4 mount where the runtime has not started in this session (Linux)', { skip: !linux && 'Linux' }, async () => {
    await withScratchDirectory(async (directory) => {
      const { fs: asNfs4, at } = onNfs4Mount(made(directory));
      const runtime = standIn(fs.mkdtempSync(path.join(directory, 'r-')), `printf 'started\\ncopied\\n'`, true);
      assert.strictEqual(await withRuntime(async () => nfs4Lists.writeInto(asNfs4, at), runtime), true);
      // Once it has started: the list is given to a new file.
      assert.strictEqual(await withRuntime(async () => nfs4Lists.writeInto(asNfs4, started(runtime) ?? at), runtime), false);
    });
  });

  it("counts no file on an NFSv4 mount as root's own (Linux)", { skip: !linux && 'Linux' }, async () => {
    await withScratchDirectory(async (directory) => {
      const runtime = standIn(fs.mkdtempSync(path.join(directory, 'r-')), `printf 'started\\ncopied\\n'`, true);
      const ids = { geteuid: process.geteuid, getegid: process.getegid, getgroups: process.getgroups };
      for (const root of [true, false]) {
        const account = root ? 0 : 4321;
        const { fs: asNfs4, at } = onNfs4Mount(made(directory), { uid: BigInt(account), gid: BigInt(account) });
        Object.assign(process, { geteuid: () => account, getegid: () => account, getgroups: () => [account] });
        try {
          // Root: written into. Another account that owns the file and is in its group: a new file gets the list.
          assert.strictEqual(await withRuntime(async () => nfs4Lists.writeInto(asNfs4, started(runtime) ?? at), runtime), root, `root ${root}`);
        } finally {
          Object.assign(process, ids);
        }
        fs.rmSync(at.path);
      }
    });
  });

  it('answers through the bundled runtime for a file without an NFSv4 list (Linux)', { skip: (!linux && 'Linux') || noRuntime }, async () => {
    await withScratchDirectory(async (directory) => {
      const { fs: asNfs4, at } = onNfs4Mount(made(directory));
      const fresh = path.join(directory, 'fresh.db');
      fs.writeFileSync(fresh, 'x', { mode: 0o600 });
      const fd = fs.openSync(fresh, 'r+');
      try {
        // The bundled script, its library and the system's calls: a volume of the kernel's own keeps no NFSv4 list.
        assert.strictEqual(await withRuntime(async () => nfs4Lists.copied(asNfs4, at, { fd, path: fresh })), 'none');
      } finally {
        fs.closeSync(fd);
      }
    });
  });

  for (const kind of ['atomic', 'paged'] as const) {
    it(`writes a ${kind} save into the file where the list cannot be given to a new one (Linux)`, { skip: !linux && 'Linux' }, async () => {
      await withScratchDirectory(async (directory) => {
        accessEntryTools.use = null;
        for (const into of [true, false]) {
          const target = made(directory);
          const ino = fs.statSync(target, { bigint: true }).ino;
          nfs4Lists.writeInto = () => into;
          nfs4Lists.copied = () => 'none';
          assert.strictEqual(await save(kind, target, []), undefined, `${kind} ${into}`);
          assert.strictEqual(payload(target), 10, `${kind} ${into}`);
          // Written into: the same file. Otherwise a new one took its place.
          assert.strictEqual(fs.statSync(target, { bigint: true }).ino === ino, into, `${kind} ${into}`);
          fs.rmSync(target);
        }
      });
    });
  }
});
