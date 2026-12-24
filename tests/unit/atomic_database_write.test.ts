import { withBundledRuntime } from './helpers/lock-runtime';
import assert from 'node:assert';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, afterEach, beforeEach, describe, it } from 'node:test';

import { captureDatabaseFileGeneration, hasOnlyItsMode, leftoverSweeps, othersCanRenameIn, stagedSnapshotAccess, stagingFolders, writeDatabaseSnapshotAtomically, writeInto } from '../../src/atomicDatabaseWrite';
import { isMomentary, patiently, refusedReplacement, restoreTemporaryMetadata, type TemporaryMetadataHandle } from '../../src/fileReplacementMetadata';
import { acquireSqliteWriteLock, newFileModeTools } from '../../src/pagedWritableSave';
import { runtimeWriteLock } from '../../src/runtimeWriteLock';
import { connectionElsewhere, readerElsewhere } from './helpers/save-lock';
import { accessEntryTools, directoryReads, entryPrograms, macStoredListTools, volumeKinds, type AccessEntryTools } from '../../src/posixAccessEntries';
import { NO_FILE_SYMLINKS } from './helpers/symlinks';
import { madeAsBefore, nothingReadsEntries } from './helpers/access-entries';
import { renumberedOnRename } from './helpers/renumbered-on-rename';
import { helperProcess } from '../../src/insideDirectory';
import { helperAsInTheExtension } from './helpers/helper-process';
import { bundle } from './helpers/save-child';
import { knowledgeHere as runtimeKnown } from '../../src/runtimeWriteLock';
import { rightsNotShownIn } from '../../src/folderAccess';
import { saveChild } from '../../src/saveChildHost';

// These tests are not about access-control entries (posix_access_entries.test.ts is): no program is
// started for them, so that what a save logs does not depend on which programs a machine has.
accessEntryTools.use = null;

/** The flags a save opens its file beside the destination with, once a helper process has made it. */
const MADE_BY_HELPER = fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW ?? 0);
/** Whether an open is the save's own of the file it copies a staged snapshot into. */
const isCopyOpen = (flags: unknown): boolean => flags === 'wx+' || flags === MADE_BY_HELPER;

// On Windows a snapshot gets a directory of its own only when its target's
// access list is not its folder's (windows_access_list.test.ts). Every other
// snapshot is written beside its target there.
const ownDirectory = { skip: process.platform === 'win32' && 'this snapshot is written beside its target on Windows' };
/** The folder a snapshot's path lies in: one directory up on Windows, two where it has a private directory. */
const folderOf = (snapshotPath: string): string =>
  process.platform === 'win32' ? path.dirname(snapshotPath) : path.dirname(path.dirname(snapshotPath));

/** A save's answer: whether its engine must reopen, and which file is now at the target. */
function assertInstalled(result: unknown, targetPath: string, requiresReopen: boolean): void {
  const now = fs.statSync(targetPath, { bigint: true });
  assert.deepStrictEqual(result, { requiresReopen, installed: { dev: now.dev, ino: now.ino } });
}

/**
 * As withScratchDirectory, but in `parent` itself: for a test that asks the kernel as other accounts, which
 * must reach the file whatever TMPDIR a hook of this file has pointed at a folder of its own.
 */
async function withDirectoryIn(parent: string, run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await fs.promises.mkdtemp(path.join(parent, 'sqlite-explorer-atomic-write-'));
  try {
    await run(directory);
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true });
  }
}

async function withScratchDirectory(
  run: (directory: string) => Promise<void>
): Promise<void> {
  const directory = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), 'sqlite-explorer-atomic-write-')
  );
  try {
    await run(directory);
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true });
  }
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await fs.promises.lstat(filePath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

async function assertNoAtomicTemporaryFiles(directory: string): Promise<void> {
  // What a save looks for after it has returned has run by now (sweepLeftoversLater).
  await leftoverSweeps.pending;
  const entries = await fs.promises.readdir(directory);
  assert.deepStrictEqual(
    entries.filter((entry) => entry.includes('.sqlite-explorer-')),
    []
  );
}

describe('writeDatabaseSnapshotAtomically', () => {
  // These tests follow the snapshot by the name of its private directory. On Linux a folder that
  // other accounts can rename in (any folder made here under a umask of 0) sends a save through a
  // descriptor instead: the tests further down that are about that route ask for it themselves.
  beforeEach(() => { stagedSnapshotAccess.throughDescriptor = false; });
  after(() => { stagedSnapshotAccess.throughDescriptor = true; });
  it('refuses to replace a clean WAL target while another connection retains it', async (t) => {
    if (process.platform === 'win32') {
      t.skip('POSIX pathname replacement is the corruption path under review');
      return;
    }

    await withScratchDirectory(async (directory) => {
      const targetPath = path.join(directory, 'database.db');
      const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
      // In another process, as another program is (`connectionElsewhere`).
      const peer = await connectionElsewhere(
        targetPath,
        'PRAGMA journal_mode=WAL; '
        + 'CREATE TABLE original (value TEXT); '
        + "INSERT INTO original VALUES ('keep me'); "
        + 'PRAGMA wal_checkpoint(TRUNCATE);',
        { query: 'SELECT value FROM original' }
      );
      let kept: string | undefined;
      try {
        assert.strictEqual(
          fs.statSync(`${targetPath}-wal`).size,
          0,
          'the peer must retain a clean WAL with no frames for the replacement gate to detect'
        );

        await assert.rejects(
          writeDatabaseSnapshotAtomically(
            fs,
            undefined,
            targetPath,
            async (temporaryPath) => {
              const replacement = new DatabaseSync(temporaryPath);
              try {
                replacement.exec('CREATE TABLE replacement (value TEXT)');
              } finally {
                replacement.close();
              }
            }
          ),
          /exclusive SQLite lock.*close other connections/i
        );
      } finally {
        kept = await peer.letGo();
      }
      assert.deepStrictEqual(JSON.parse(kept), [{ value: 'keep me' }]);

      const reopened = new DatabaseSync(targetPath, { readOnly: true });
      try {
        assert.deepStrictEqual(
          reopened.prepare('SELECT value FROM original').all().map(row => ({ ...row })),
          [{ value: 'keep me' }]
        );
        assert.throws(
          () => reopened.prepare('SELECT * FROM replacement').all(),
          /no such table: replacement/i
        );
      } finally {
        reopened.close();
      }
      await assertNoAtomicTemporaryFiles(directory);
    });
  });

  it('preserves an existing target and removes the temporary file when the producer fails', async () => {
    await withScratchDirectory(async (directory) => {
      const targetPath = path.join(directory, 'database.db');
      const originalBytes = Buffer.from('existing database bytes');
      let temporaryPath: string | undefined;
      await fs.promises.writeFile(targetPath, originalBytes);

      await assert.rejects(
        writeDatabaseSnapshotAtomically(
          fs,
          undefined,
          targetPath,
          async (candidatePath) => {
            temporaryPath = candidatePath;
            await fs.promises.writeFile(candidatePath, 'incomplete snapshot');
            throw new Error('producer failed');
          }
        ),
        /producer failed/
      );

      assert.deepStrictEqual(await fs.promises.readFile(targetPath), originalBytes);
      assert.ok(temporaryPath, 'the producer should receive a temporary path');
      assert.strictEqual(await pathExists(temporaryPath), false);
      await assertNoAtomicTemporaryFiles(directory);
    });
  });

  it('removes the private directory after a failure with the snapshot still open', async () => {
    await withScratchDirectory(async (directory) => {
      const targetPath = path.join(directory, 'database.db');
      await fs.promises.writeFile(targetPath, 'existing database bytes');
      await assert.rejects(
        writeDatabaseSnapshotAtomically(fs, undefined, targetPath, async (candidatePath) => {
          await fs.promises.writeFile(candidatePath, '');
        }),
        /invalid empty snapshot/
      );
      await assertNoAtomicTemporaryFiles(directory);
    });
  });

  it('removes only the snapshot from its private directory when a save fails', ownDirectory, async () => {
    await withScratchDirectory(async (directory) => {
      const targetPath = path.join(directory, 'database.db');
      let privateDirectory: string | undefined;
      await fs.promises.writeFile(targetPath, 'existing database bytes');
      const failure = await writeDatabaseSnapshotAtomically(
        fs,
        undefined,
        targetPath,
        async (candidatePath) => {
          privateDirectory = path.dirname(candidatePath);
          await fs.promises.writeFile(candidatePath, 'incomplete snapshot');
          await fs.promises.writeFile(path.join(privateDirectory, 'not-the-snapshot'), 'keep');
          throw new Error('producer failed');
        }
      ).then(() => undefined, (error: unknown) => error);
      assert.ok(failure instanceof AggregateError, 'the cleanup failure must be reported');
      assert.match((failure.errors[0] as Error).message, /producer failed/);
      assert.ok(privateDirectory);
      assert.deepStrictEqual(await fs.promises.readdir(privateDirectory), ['not-the-snapshot']);
      assert.deepStrictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'existing database bytes');
    });
  });

  // The private directory is moved away while the snapshot is written, and
  // a link is put at its name.
  for (const [label, alreadyThere] of [
    ['a file of the snapshot\'s name in the directory the link points to', true],
    ['an empty directory the link points to', false]
  ] as const) {
    it(`removes only what it made when its private directory is not the one it made: ${label}`, { skip: NO_FILE_SYMLINKS || ownDirectory.skip }, async () => {
      await withScratchDirectory(async (directory) => {
        const shared = path.join(directory, 'shared');
        const elsewhere = path.join(directory, 'elsewhere');
        await fs.promises.mkdir(shared, { mode: 0o755 });
        await fs.promises.mkdir(elsewhere, { mode: 0o755 });
        const targetPath = path.join(shared, 'database.db');
        await fs.promises.writeFile(targetPath, 'old database bytes');
        if (alreadyThere) await fs.promises.writeFile(path.join(elsewhere, 'database.db'), 'another file');
        let moved = '';

        const failure = await writeDatabaseSnapshotAtomically(fs, undefined, targetPath, async (candidatePath) => {
          const privateDirectory = path.dirname(candidatePath);
          moved = `${privateDirectory}-moved`;
          await fs.promises.rename(privateDirectory, moved);
          await fs.promises.symlink(elsewhere, privateDirectory);
          // As the WebAssembly engine writes its snapshot.
          await fs.promises.writeFile(candidatePath, 'new database bytes', { flag: 'wx', mode: 0o600 });
        }).then(() => undefined, (error: unknown) => error);

        if (process.platform === 'darwin') {
          // The directory it made, found by its number wherever it is now, is removed: nothing of the save's was in it.
          // The write's own failure where a file had the snapshot's name behind the link.
          assert.ok(failure instanceof AggregateError, String(failure));
          assert.match(String((failure.errors[0] as Error).message), alreadyThere ? /EEXIST/ : /temporary directory was replaced/);
          // What the engine was handed by name may be where the name led, and the save says so.
          assert.match(String((failure.errors[1] as Error).message), /snapshot may remain at '.*database\.db', which is not in the directory it made/);
          await assert.rejects(fs.promises.lstat(moved), { code: 'ENOENT' });
        } else {
          // Under another name in the folder the save holds, it is not looked for.
          assert.ok(failure instanceof AggregateError, String(failure));
          assert.match(String((failure.errors[1] as Error).message), /temporary directory was replaced/);
          assert.strictEqual((await fs.promises.lstat(moved)).isDirectory(), true);
        }
        assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'old database bytes');
        // What is behind the link is left as it was found, or as the write left it.
        assert.strictEqual(
          await fs.promises.readFile(path.join(elsewhere, 'database.db'), 'utf8'),
          alreadyThere ? 'another file' : 'new database bytes'
        );
      });
    });
  }

  // The destination's folder is renamed once the snapshot is written, and another folder is put at its name.
  for (const stage of [false, true]) {
    it(`removes its snapshot from the folder it was made in once that folder is renamed${stage ? ', for an engine in another process' : ''}`, ownDirectory, async () => {
      await withScratchDirectory(async (directory) => {
        const opened = path.join(directory, 'opened');
        const moved = path.join(directory, 'moved');
        await fs.promises.mkdir(opened, { mode: 0o755 });
        const targetPath = path.join(opened, 'database.db');
        await fs.promises.writeFile(targetPath, 'old database bytes');
        let theirs = '';

        const failure = await writeDatabaseSnapshotAtomically(fs, undefined, targetPath, async (candidatePath) => {
          // As the WebAssembly engine writes its snapshot.
          await fs.promises.writeFile(candidatePath, 'new database bytes', { flag: 'wx', mode: 0o600 });
          const own = (await fs.promises.readdir(opened)).find((name) => name.startsWith('.database.db.sqlite-explorer-'));
          await fs.promises.rename(opened, moved);
          await fs.promises.mkdir(opened, { mode: 0o755 });
          // In the folder now at its name, a directory and a file of the names the save made, where it made its directory by now.
          if (own === undefined) return;
          theirs = path.join(opened, own);
          await fs.promises.mkdir(theirs, { mode: 0o700 });
          await fs.promises.writeFile(path.join(theirs, 'database.db'), 'another file');
        }, undefined, undefined, undefined, undefined, stage).then(() => undefined, (error: unknown) => error);

        // Refused, with nothing of the save's left anywhere, and what is in the other folder left as it is.
        assert.ok(failure instanceof Error && !(failure instanceof AggregateError), String(failure));
        assert.deepStrictEqual(await fs.promises.readdir(moved), ['database.db']);
        assert.strictEqual(await fs.promises.readFile(path.join(moved, 'database.db'), 'utf8'), 'old database bytes');
        assert.notStrictEqual(theirs, '');
        assert.deepStrictEqual(await fs.promises.readdir(opened), [path.basename(theirs)]);
        assert.deepStrictEqual(await fs.promises.readdir(theirs), ['database.db']);
        assert.strictEqual(await fs.promises.readFile(path.join(theirs, 'database.db'), 'utf8'), 'another file');
      });
    });
  }

  // As above, and that directory renamed and a link to
  // another folder put at its name.
  // The destination's folder is renamed right after the snapshot is put in place in it, and another folder is put at its name.
  for (const otherOwner of [false, true]) {
    it(`${otherOwner ? 'leaves its emptied private directory where it is when, found by its number, it has another owner' : 'removes its emptied private directory from the folder it saved in'} once that folder is renamed`, { skip: ownDirectory.skip || (otherOwner && process.platform !== 'darwin' && 'found by its number on macOS only') }, async () => {
      await withScratchDirectory(async (directory) => {
        const opened = path.join(directory, 'opened');
        const moved = path.join(directory, 'moved');
        await fs.promises.mkdir(opened, { mode: 0o755 });
        const targetPath = path.join(opened, 'database.db');
        await fs.promises.writeFile(targetPath, 'old database bytes');
        let renamed = 0;
        const files = new Proxy(fs, {
          get(real, key) {
            // Modelled: looked at by its number, the directory reads as another account's.
            if (key === 'statSync' && otherOwner) {
              return (file: fs.PathLike, ...rest: unknown[]) => {
                const stats = (real.statSync as (...given: unknown[]) => fs.BigIntStats)(file, ...rest);
                if (!String(file).startsWith('/.vol/')) return stats;
                return new Proxy(stats, {
                  get: (found, name) => (name === 'uid' ? found.uid + 1n : typeof Reflect.get(found, name) === 'function' ? (Reflect.get(found, name) as (...given: unknown[]) => unknown).bind(found) : Reflect.get(found, name))
                });
              };
            }
            if (key !== 'renameSync') return Reflect.get(real, key);
            return (from: fs.PathLike, to: fs.PathLike) => {
              real.renameSync(from, to);
              if (renamed++ > 0 || path.basename(String(to)) !== 'database.db') return;
              real.renameSync(opened, moved);
              real.mkdirSync(opened, { mode: 0o755 });
            };
          }
        });
        const log: string[] = [];

        await writeDatabaseSnapshotAtomically(files, undefined, targetPath, async (candidatePath) => {
          await fs.promises.writeFile(candidatePath, 'new database bytes', { flag: 'wx', mode: 0o600 });
        }, undefined, (_level, message) => { log.push(message); });

        assert.strictEqual(renamed, 1);
        const left = await fs.promises.readdir(moved);
        assert.strictEqual(await fs.promises.readFile(path.join(moved, 'database.db'), 'utf8'), 'new database bytes');
        assert.deepStrictEqual(await fs.promises.readdir(opened), []);
        const remains = log.filter((line) => /temporary directory remains/.test(line));
        if (otherOwner) {
          assert.strictEqual(left.length, 2, left.join());
          assert.strictEqual(remains.length, 1);
        } else {
          assert.deepStrictEqual(left, ['database.db']);
          assert.deepStrictEqual(remains, []);
        }
      });
    });
  }

  it('removes nothing through a link at its private directory\'s name once its folder is renamed', ownDirectory, async () => {
    await withScratchDirectory(async (directory) => {
      const opened = path.join(directory, 'opened');
      const moved = path.join(directory, 'moved');
      const elsewhere = path.join(directory, 'elsewhere');
      await fs.promises.mkdir(opened, { mode: 0o755 });
      await fs.promises.mkdir(elsewhere, { mode: 0o755 });
      await fs.promises.writeFile(path.join(elsewhere, 'database.db'), 'another file');
      const targetPath = path.join(opened, 'database.db');
      await fs.promises.writeFile(targetPath, 'old database bytes');
      let own = '';
      let swapped = 0;
      const swap = (file: fs.PathLike): void => {
        const given = String(file);
        if (swapped > 0 || own === '' || !(given.startsWith('/proc/self/fd/') || given.startsWith('/.vol/')) || !given.endsWith(own) && !given.startsWith('/.vol/')) return;
        swapped++;
        fs.renameSync(path.join(moved, own), path.join(moved, `${own}-renamed`));
        fs.symlinkSync(elsewhere, path.join(moved, own));
      };
      const files = new Proxy(fs, {
        get(real, key) {
          if (key !== 'openSync' && key !== 'lstatSync' && key !== 'statSync') return Reflect.get(real, key);
          return (file: fs.PathLike, ...rest: unknown[]) => {
            const result = (real[key] as (...given: unknown[]) => unknown)(file, ...rest);
            swap(file);
            return result;
          };
        }
      });

      const failure = await writeDatabaseSnapshotAtomically(files, undefined, targetPath, async (candidatePath) => {
        await fs.promises.writeFile(candidatePath, 'new database bytes', { flag: 'wx', mode: 0o600 });
        own = (await fs.promises.readdir(opened)).find((name) => name.startsWith('.database.db.sqlite-explorer-')) ?? '';
        await fs.promises.rename(opened, moved);
        await fs.promises.mkdir(opened, { mode: 0o755 });
      }).then(() => undefined, (error: unknown) => error);

      assert.ok(failure instanceof Error, String(failure));
      assert.strictEqual(swapped, 1);
      // What the link leads to is left as it was.
      assert.deepStrictEqual(await fs.promises.readdir(elsewhere), ['database.db']);
      assert.strictEqual(await fs.promises.readFile(path.join(elsewhere, 'database.db'), 'utf8'), 'another file');
      // The save's own snapshot is removed; its directory, under another name now, is removed or named.
      const renamed = path.join(moved, `${own}-renamed`);
      const left = fs.existsSync(renamed) ? await fs.promises.readdir(renamed) : [];
      assert.deepStrictEqual(left, []);
      if (fs.existsSync(renamed)) assert.ok(failure instanceof AggregateError, String(failure));
      assert.strictEqual(await fs.promises.readFile(path.join(moved, 'database.db'), 'utf8'), 'old database bytes');
    });
  });

  it('saves onto a file on a filesystem that keeps no modes, and fails when a mode the file could have is refused', ownDirectory, async () => {
    await withScratchDirectory(async (directory) => {
      const targetPath = path.join(directory, 'database.db');
      await fs.promises.writeFile(targetPath, 'old database bytes', { mode: 0o600 });
      for (const sameMode of [true, false]) {
        // As FAT mounted for another account answers: every file has the owner and mode its mount was
        // given, the new one like the one it replaces, and nobody but that owner may change a mode.
        const files = new Proxy(fs, {
          get(real, key) {
            if (key !== 'promises') return Reflect.get(real, key);
            return new Proxy(real.promises, {
              get(promises, name) {
                if (name !== 'open') return Reflect.get(promises, name);
                return async (file: fs.PathLike, flags: unknown, ...rest: unknown[]) => {
                  const handle = await (promises.open as (...given: unknown[]) => Promise<fs.promises.FileHandle>)(file, flags, ...rest);
                  if (flags !== 'r+') return handle;
                  return new Proxy(handle, {
                    get(given, property) {
                      if (property === 'chmod') return async () => { throw Object.assign(new Error('EPERM: operation not permitted, fchmod'), { code: 'EPERM' }); };
                      if (property === 'stat' && !sameMode) {
                        // A filesystem that does keep modes, on which the change was refused all the same.
                        return async (...args: unknown[]) => {
                          const stats = await (given.stat as (...all: unknown[]) => Promise<fs.Stats | fs.BigIntStats>)(...args);
                          return new Proxy(stats, {
                            get(found, field) {
                              if (field === 'mode') return typeof found.mode === 'bigint' ? found.mode | 0o044n : found.mode | 0o044;
                              const value = Reflect.get(found, field);
                              return typeof value === 'function' ? value.bind(found) : value;
                            }
                          });
                        };
                      }
                      const value = Reflect.get(given, property);
                      return typeof value === 'function' ? value.bind(given) : value;
                    }
                  });
                };
              }
            });
          }
        });
        const save = writeDatabaseSnapshotAtomically(files, undefined, targetPath, async (candidate, mode) => {
          await fs.promises.writeFile(candidate, 'new database bytes', { flag: 'wx', mode });
        });

        if (sameMode) {
          await save;
          assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes');
          await fs.promises.writeFile(targetPath, 'old database bytes');
        } else {
          await assert.rejects(save, /EPERM: operation not permitted, fchmod/);
          assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'old database bytes');
        }
        await assertNoAtomicTemporaryFiles(directory);
      }
    });
  });

  it('goes on only with the private directory it made itself', ownDirectory, async () => {
    await withScratchDirectory(async (directory) => {
      const targetPath = path.join(directory, 'database.db');
      await fs.promises.writeFile(targetPath, 'old database bytes');
      const swapped: string[] = [];
      // The directory's name is given to another one as soon as the directory
      // exists: after the call that made it returns, whichever of the two forms was used.
      const swap = (made: string): void => {
        fs.renameSync(made, `${made}-ours`);
        fs.mkdirSync(made, { mode: 0o777 });
        swapped.push(made);
      };
      const files = new Proxy(fs, {
        get(real, key) {
          if (key === 'mkdtempSync') {
            return (prefix: string) => {
              const made = real.mkdtempSync(prefix);
              queueMicrotask(() => swap(made));
              return made;
            };
          }
          if (key !== 'promises') return Reflect.get(real, key);
          return new Proxy(real.promises, {
            get(promises, name) {
              if (name !== 'mkdtemp') return Reflect.get(promises, name);
              return async (prefix: string) => {
                const made = await promises.mkdtemp(prefix);
                swap(made);
                return made;
              };
            }
          });
        }
      });
      let writtenIn: fs.BigIntStats | undefined;

      const failure = await writeDatabaseSnapshotAtomically(files, undefined, targetPath, async (candidatePath) => {
        writtenIn = fs.lstatSync(path.dirname(candidatePath), { bigint: true });
        // As the native engine's VACUUM INTO writes its snapshot: with SQLite's default mode.
        await fs.promises.writeFile(candidatePath, 'new database bytes', { flag: 'wx', mode: 0o644 });
      }).then(() => undefined, (error: unknown) => error);

      assert.strictEqual(swapped.length, 1);
      // The save saw that the directory under the name was no longer the one it made, and stopped.
      assert.ok(failure instanceof AggregateError, String(failure));
      if (process.platform === 'darwin') {
        // Its own directory, found by its number where it was moved, is removed,
        // and the snapshot written where the name led is said to remain there.
        assert.match(String((failure.errors[1] as Error).message), /snapshot may remain at '.*database\.db', which is not in the directory it made/);
        assert.strictEqual(fs.existsSync(`${swapped[0]}-ours`), false);
      } else {
        assert.match(String((failure.errors[1] as Error).message), /temporary directory was replaced/);
      }
      // What is under the name is left as it is.
      assert.deepStrictEqual(await fs.promises.readdir(swapped[0]), ['database.db']);
      assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'old database bytes');
      assert.notStrictEqual(writtenIn, undefined);
    });
  });

  it('saves through a private directory whose own entries keep this account from listing it or looking at it by name, where the runtime reads it through its descriptor (macOS)', { skip: process.platform !== 'darwin' && 'such an entry is added on macOS only' }, async (t) => {
    const { use, storedLists } = accessEntryTools;
    accessEntryTools.use = undefined;
    accessEntryTools.storedLists = undefined;
    t.after(() => { accessEntryTools.use = use; accessEntryTools.storedLists = storedLists; });
    // Such an entry needs a right on the directory its folder hands down: where no program makes it with nothing handed down.
    madeAsBefore(t);
    const me = os.userInfo().username;
    for (const runtime of [true, false]) {
      await withScratchDirectory(async (directory) => {
        const binary = runtimeWriteLock.binary;
        if (runtime) withBundledRuntime(t);
        else runtimeWriteLock.binary = null;
        const targetPath = path.join(directory, 'database.db');
        await fs.promises.writeFile(targetPath, 'old database bytes');
        const answered = directoryReads.answered;
        // The entry added to the directory.
        let denied = 0;
        const files = new Proxy(fs, {
          get(real, key) {
            if (key !== 'opendirSync') return Reflect.get(real, key);
            return (file: fs.PathLike, ...rest: unknown[]) => {
              if (denied === 0 && path.dirname(String(file)) === fs.realpathSync(directory) && String(file).includes('.sqlite-explorer-')) {
                denied++;
                assert.strictEqual(childProcess.spawnSync('/bin/chmod', ['+a', `user:${me} deny list,search,readattr,readsecurity`, String(file)]).status, 0);
              }
              return (real.opendirSync as (...given: unknown[]) => unknown)(file, ...rest);
            };
          }
        });

        const failure = await writeDatabaseSnapshotAtomically(files, undefined, targetPath, async (candidatePath, mode) => {
          await fs.promises.writeFile(candidatePath, 'new database bytes', { flag: 'wx', mode });
        }).then(() => undefined, (error: unknown) => error);
        runtimeWriteLock.binary = binary;
        // What it left can be removed.
        childProcess.spawnSync('/bin/chmod', ['-R', '-N', directory]);

        assert.strictEqual(denied, 1, `runtime ${runtime}`);
        if (runtime) {
          assert.strictEqual(failure, undefined, String(failure));
          assert.ok(directoryReads.answered > answered, 'read through its descriptor');
          assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes');
          assert.deepStrictEqual(await fs.promises.readdir(directory), ['database.db']);
        } else {
          // Without an answer through the descriptor, refused as before.
          assert.match(String((failure as Error)?.message), /temporary directory was replaced/);
          assert.strictEqual(directoryReads.answered, answered);
          assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'old database bytes');
        }
      });
    }
  });

  it('makes its private directory with nothing its folder hands down, also at its first look at it (macOS)', { skip: process.platform !== 'darwin' && 'stored lists are kept on macOS' }, async (t) => {
    const { use, storedLists } = accessEntryTools;
    accessEntryTools.use = undefined;
    accessEntryTools.storedLists = undefined;
    t.after(() => { accessEntryTools.use = use; accessEntryTools.storedLists = storedLists; });
    await withScratchDirectory(async (directory) => {
      const folder = fs.realpathSync(directory);
      const targetPath = path.join(folder, 'database.db');
      await fs.promises.writeFile(targetPath, 'old database bytes', { mode: 0o600 });
      // A folder that hands another account the right to change a new directory's list and to take it.
      assert.strictEqual(childProcess.spawnSync('/bin/chmod', ['+a', 'user:nobody allow list,search,writesecurity,chown,directory_inherit', folder]).status, 0);
      // Its list as the save first looks at it.
      const seen: string[][] = [];
      const files = new Proxy(fs, {
        get(real, key) {
          if (key !== 'lstatSync') return Reflect.get(real, key);
          return (file: fs.PathLike, ...rest: unknown[]) => {
            if (seen.length === 0 && path.dirname(String(file)) === folder && /^\.database\.db\.sqlite-explorer-[^.]+$/.test(path.basename(String(file)))) {
              const fd = real.openSync(String(file), real.constants.O_RDONLY | real.constants.O_DIRECTORY | real.constants.O_NOFOLLOW);
              try {
                seen.push(macStoredListTools!.read([{ fd, path: '' }])?.[0] ?? ['no answer']);
              } finally {
                real.closeSync(fd);
              }
            }
            return (real.lstatSync as (...given: unknown[]) => unknown)(file, ...rest);
          };
        }
      });

      const failure = await writeDatabaseSnapshotAtomically(files, undefined, targetPath, async (candidatePath, mode) => {
        await fs.promises.writeFile(candidatePath, 'new database bytes', { flag: 'wx', mode });
      }).then(() => undefined, (error: unknown) => error);
      childProcess.spawnSync('/bin/chmod', ['-R', '-N', folder]);

      assert.strictEqual(failure, undefined, String(failure));
      assert.deepStrictEqual(seen, [[]]);
      assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes');
      assert.deepStrictEqual(await fs.promises.readdir(folder), ['database.db']);
    });
  });

  it('goes on only with a private directory its own call made, and not with an older one under its name', ownDirectory, async () => {
    await withScratchDirectory(async (directory) => {
      const targetPath = path.join(directory, 'database.db');
      // A directory of this account's own, made a while before the save.
      const older = path.join(directory, 'older');
      fs.mkdirSync(older, { mode: 0o700 });
      await new Promise((resolve) => setTimeout(resolve, 1200));
      for (const swapIn of [false, true]) {
        await fs.promises.writeFile(targetPath, 'old database bytes');
        let swapped = false;
        // Then given the name of the directory the save made.
        const files = new Proxy(fs, {
          get(real, key) {
            if (key !== 'mkdtempSync') return Reflect.get(real, key);
            return (prefix: string) => {
              const made = real.mkdtempSync(prefix);
              if (swapIn && !swapped && path.basename(prefix).includes('.sqlite-explorer-')) {
                real.renameSync(made, `${made}-ours`);
                real.renameSync(older, made);
                swapped = true;
              }
              return made;
            };
          }
        });
        let writtenIn: string | undefined;
        const failure = await writeDatabaseSnapshotAtomically(files, undefined, targetPath, async (candidatePath, mode) => {
          writtenIn = path.dirname(candidatePath);
          await fs.promises.writeFile(candidatePath, 'new database bytes', { flag: 'wx', mode });
        }).then(() => undefined, (error: unknown) => error);

        if (!swapIn) {
          assert.strictEqual(failure, undefined, String(failure));
          assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes');
          continue;
        }
        assert.ok(swapped);
        assert.match(String((failure as Error)?.message), /temporary directory was replaced/);
        assert.strictEqual(writtenIn, undefined, 'nothing was written in the older directory');
        assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'old database bytes');
        // What is under the name is left for the user, as it was.
        const left = (await fs.promises.readdir(directory)).filter((entry) => entry.includes('.sqlite-explorer-') && !entry.endsWith('-ours'));
        assert.strictEqual(left.length, 1);
        assert.deepStrictEqual(await fs.promises.readdir(path.join(directory, left[0])), []);
      }
    });
  });

  it('goes by what an open descriptor says of the file it replaces, where a lookup by name shows older times until the file is opened', async () => {
    await withScratchDirectory(async (directory) => {
      const targetPath = path.join(fs.realpathSync.native(directory), 'database.db');
      for (const change of [undefined, 'in place', 'another file'] as const) {
        await fs.promises.writeFile(targetPath, 'old database bytes');
        // A client of a file server (macOS on SMB) shows the times it gave a file it wrote until
        // something opens the file, and the server's after: here 18 ms earlier until then.
        let opened = false;
        const older = <T extends object>(found: T): T => {
          if (opened) return found;
          const shifted = Object.create(Object.getPrototypeOf(found)) as Record<string, unknown>;
          Object.assign(shifted, found);
          if (typeof shifted.mtimeNs === 'bigint') {
            shifted.mtimeNs = (shifted.mtimeNs as bigint) - 18_000_000n;
            shifted.ctimeNs = (shifted.ctimeNs as bigint) - 18_000_000n;
          }
          return shifted as T;
        };
        const byName = (name: unknown): boolean => path.resolve(String(name)) === targetPath;
        const promises = new Proxy(fs.promises, {
          get(real, key) {
            const value = Reflect.get(real, key);
            if (key === 'open') return async (name: fs.PathLike, ...rest: unknown[]) => {
              const handle = await (value as (...given: unknown[]) => Promise<unknown>).call(real, name, ...rest);
              if (byName(name)) opened = true;
              return handle;
            };
            if (key === 'stat' || key === 'lstat') return async (name: fs.PathLike, ...rest: unknown[]) => {
              const found = await (value as (...given: unknown[]) => Promise<object>).call(real, name, ...rest);
              return byName(name) ? older(found) : found;
            };
            return typeof value === 'function' ? value.bind(real) : value;
          }
        });
        const files = new Proxy(fs, {
          get(real, key) {
            if (key === 'promises') return promises;
            const value = Reflect.get(real, key);
            if (key === 'openSync') return (name: fs.PathLike, ...rest: unknown[]) => {
              const descriptor = (value as (...given: unknown[]) => number).call(real, name, ...rest);
              if (byName(name)) opened = true;
              return descriptor;
            };
            if (key === 'statSync' || key === 'lstatSync') return (name: fs.PathLike, ...rest: unknown[]) => {
              const found = (value as (...given: unknown[]) => object).call(real, name, ...rest);
              return byName(name) ? older(found) : found;
            };
            return typeof value === 'function' ? value.bind(real) : value;
          }
        });
        const failure = await writeDatabaseSnapshotAtomically(files, undefined, targetPath, async (candidatePath, mode) => {
          await fs.promises.writeFile(candidatePath, 'new database bytes', { flag: 'wx', mode });
          // Another program changes the file after the save first looked at it.
          if (change === 'in place') await fs.promises.writeFile(targetPath, 'old database bytez');
          if (change === 'another file') {
            await fs.promises.writeFile(`${targetPath}-other`, 'old database bytes');
            await fs.promises.rename(`${targetPath}-other`, targetPath);
          }
        }).then(() => undefined, (error: unknown) => error);

        assert.ok(opened, String(change));
        if (change === undefined) {
          assert.strictEqual(failure, undefined, String(failure));
          assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes');
        } else {
          assert.match(String((failure as Error)?.message), /target changed during the save/, change);
          assert.notStrictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes', change);
        }
      }
    });
  });

  it('keeps the generation it installed where a file server gives the new file times of its own, and saves again', async () => {
    await withScratchDirectory(async (directory) => {
      const targetPath = path.join(fs.realpathSync.native(directory), 'database.db');
      // A client of a file server (macOS on SMB): the server gives the file it is handed its own times, which a
      // lookup by name shows at once, or only once something opens the file (as after an in-place write).
      for (const seen of ['at once', 'once opened'] as const) {
        for (const between of [undefined, 'in place', 'another file'] as const) {
          const what = `${seen}, ${between ?? 'nothing'} between the saves`;
          await fs.promises.writeFile(targetPath, 'old database bytes');
          const descriptor = fs.openSync(targetPath, 'r');
          const generation = captureDatabaseFileGeneration(fs, targetPath, fs.fstatSync(descriptor, { bigint: true }), fs.readFileSync(descriptor));
          fs.closeSync(descriptor);
          let shown: fs.BigIntStats | undefined;
          let renamed = 0;
          const byName = (name: unknown): boolean => path.resolve(String(name)) === targetPath;
          const arrived = (to: unknown): void => {
            if (!byName(to)) return;
            renamed++;
            const given = fs.statSync(targetPath, { bigint: true });
            if (seen === 'once opened') shown = given;
            const later = new Date(Number(given.mtimeNs / 1_000_000n) + 1000);
            fs.utimesSync(targetPath, later, later);
          };
          const asShown = <T extends object>(name: unknown, found: T): T => {
            if (!byName(name) || shown === undefined || typeof (found as { mtimeNs?: unknown }).mtimeNs !== 'bigint') return found;
            return Object.assign(Object.create(Object.getPrototypeOf(found)) as object, found, { mtimeNs: shown.mtimeNs, ctimeNs: shown.ctimeNs }) as T;
          };
          const promises = new Proxy(fs.promises, {
            get(real, key) {
              const value = Reflect.get(real, key);
              if (key === 'open') return async (name: fs.PathLike, ...rest: unknown[]) => {
                const handle = await (value as (...given: unknown[]) => Promise<unknown>).call(real, name, ...rest);
                if (byName(name)) shown = undefined;
                return handle;
              };
              if (key === 'rename') return async (from: fs.PathLike, to: fs.PathLike) => {
                await real.rename(from, to);
                arrived(to);
              };
              if (key === 'stat' || key === 'lstat') return async (name: fs.PathLike, ...rest: unknown[]) => asShown(name, await (value as (...given: unknown[]) => Promise<object>).call(real, name, ...rest));
              return value;
            }
          });
          const files = new Proxy(fs, {
            get(real, key) {
              if (key === 'promises') return promises;
              const value = Reflect.get(real, key);
              if (key === 'openSync') return (name: fs.PathLike, ...rest: unknown[]) => {
                const opened = (value as (...given: unknown[]) => number).call(real, name, ...rest);
                if (byName(name)) shown = undefined;
                return opened;
              };
              if (key === 'renameSync') return (from: fs.PathLike, to: fs.PathLike) => {
                real.renameSync(from, to);
                arrived(to);
              };
              if (key === 'statSync' || key === 'lstatSync') return (name: fs.PathLike, ...rest: unknown[]) => asShown(name, (value as (...given: unknown[]) => object).call(real, name, ...rest));
              return value;
            }
          });
          const log: string[] = [];
          const save = (bytes: string) => writeDatabaseSnapshotAtomically(files, targetPath, targetPath, async (candidatePath, mode) => {
            await fs.promises.writeFile(candidatePath, bytes, { flag: 'wx', mode });
          }, undefined, (_level, message) => { log.push(message); }, generation).then(() => undefined, (error: unknown) => error);

          assert.strictEqual(await save('first save'), undefined, what);
          assert.ok(renamed > 0, what);
          assert.deepStrictEqual(log, [], what);
          // Another program changes the file between the two saves.
          if (between === 'in place') await fs.promises.writeFile(targetPath, 'first savf');
          if (between === 'another file') {
            await fs.promises.writeFile(`${targetPath}-other`, 'first save');
            await fs.promises.rename(`${targetPath}-other`, targetPath);
          }
          const second = await save('second save');
          if (between === undefined) {
            assert.strictEqual(second, undefined, `${what}: ${String(second)}`);
            assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'second save', what);
          } else {
            assert.match(String((second as Error)?.message), /changed on disk since it was opened or last saved/, what);
            assert.notStrictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'second save', what);
          }
        }
      }
    });
  });

  it('keeps the number a rename gives the new file, as Windows does on FAT and exFAT, and saves again', async () => {
    await withScratchDirectory(async (directory) => {
      const targetPath = path.join(fs.realpathSync.native(directory), 'database.db');
      for (const volume of ['keeps numbers', 'renumbers a renamed file'] as const) {
        await fs.promises.writeFile(targetPath, 'old database bytes');
        const descriptor = fs.openSync(targetPath, 'r');
        const generation = captureDatabaseFileGeneration(fs, targetPath, fs.fstatSync(descriptor, { bigint: true }), fs.readFileSync(descriptor));
        fs.closeSync(descriptor);
        const files = volume === 'keeps numbers' ? fs : renumberedOnRename();
        const log: string[] = [];
        const save = (bytes: string) => writeDatabaseSnapshotAtomically(files, targetPath, targetPath, async (candidatePath, mode) => {
          await fs.promises.writeFile(candidatePath, bytes, { flag: 'wx', mode });
        }, undefined, (_level, message) => { log.push(message); }, generation);

        const first = await save('first save');
        const there = files.statSync(targetPath, { bigint: true });
        const second = await save('second save').then(() => undefined, (error: unknown) => error);
        assert.strictEqual(second, undefined, `${volume}: ${String(second)}`);
        assert.deepStrictEqual(log, [], volume);
        assert.deepStrictEqual(first.installed, { dev: there.dev, ino: there.ino }, volume);
        assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'second save', volume);
      }
    });
  });

  it('takes no file for its own that has another number at the name than the one the rename left, where a rename renumbers files', async () => {
    await withScratchDirectory(async (directory) => {
      const targetPath = path.join(fs.realpathSync.native(directory), 'database.db');
      await fs.promises.writeFile(targetPath, 'old database bytes');
      const descriptor = fs.openSync(targetPath, 'r');
      const generation = captureDatabaseFileGeneration(fs, targetPath, fs.fstatSync(descriptor, { bigint: true }), fs.readFileSync(descriptor));
      fs.closeSync(descriptor);
      // The name shows another number than the descriptor held across the rename: another file there.
      const files = renumberedOnRename({ elsewhere: true });
      const log: string[] = [];
      const save = (bytes: string) => writeDatabaseSnapshotAtomically(files, targetPath, targetPath, async (candidatePath, mode) => {
        await fs.promises.writeFile(candidatePath, bytes, { flag: 'wx', mode });
      }, undefined, (_level, message) => { log.push(message); }, generation);

      const first = await save('first save');
      const there = files.statSync(targetPath, { bigint: true });
      assert.notStrictEqual(first.installed.ino, there.ino);
      assert.match(log.join('\n'), /its new file generation could not be verified/);
      await assert.rejects(save('second save'), /changed on disk since it was opened or last saved/);
      assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'first save');
    });
  });

  it('waits out the moment in which a Linux SMB client can still give a file it changed a later time, and saves, and does not wait on NFS', {
    skip: process.platform !== 'linux' && 'the wait is for Linux SMB'
  }, async () => {
    await withScratchDirectory(async (directory) => {
      const folder = fs.realpathSync(directory);
      const targetPath = path.join(folder, 'database.db');
      // The folder on an SMB volume, by its statfs number.
      let kind = 0xFF534D42;
      const files = new Proxy(fs, {
        get(real, key) {
          if (key !== 'statfsSync') return Reflect.get(real, key);
          return (file: fs.PathLike, options?: fs.StatFsOptions) => {
            const stats = real.statfsSync(file, options);
            return String(file) === folder ? { ...stats, type: options?.bigint ? BigInt(kind) : kind } : stats;
          };
        }
      });
      for (const change of [undefined, 'in place'] as const) {
        await fs.promises.writeFile(targetPath, 'old database bytes');
        // The client closes its handle a second after the program that wrote did, and the server then gives the
        // file the time of that close.
        const written = Date.now();
        const closed = setTimeout(() => fs.utimesSync(targetPath, new Date(written), new Date(written + 1000)), 1000);
        const started = Date.now();
        const failure = await writeDatabaseSnapshotAtomically(files, undefined, targetPath, async (candidatePath, mode) => {
          await fs.promises.writeFile(candidatePath, 'new database bytes', { flag: 'wx', mode });
          await new Promise((resolve) => setTimeout(resolve, 1500));
          // Another program writes after the save first looked at the file.
          if (change === 'in place') await fs.promises.writeFile(targetPath, 'old database bytez');
        }).then(() => undefined, (error: unknown) => error);
        clearTimeout(closed);
        if (change === undefined) {
          assert.strictEqual(failure, undefined, String(failure));
          assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes');
          // It waited, and no longer than the two seconds.
          assert.ok(Date.now() - started >= 2000 + 1500 - 50, String(Date.now() - started));
        } else {
          assert.match(String((failure as Error)?.message), /target changed during the save/);
          assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'old database bytez');
        }
      }
      // On NFS, which gives a file no time of its own after the program that wrote it closed it, a
      // save right after a change does not wait.
      kind = 0x6969;
      await fs.promises.writeFile(targetPath, 'old database bytes');
      const begun = Date.now();
      await writeDatabaseSnapshotAtomically(files, undefined, targetPath, async (candidatePath, mode) => {
        await fs.promises.writeFile(candidatePath, 'newer database bytes', { flag: 'wx', mode });
        await new Promise((resolve) => setTimeout(resolve, 1500));
      });
      assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'newer database bytes');
      assert.ok(Date.now() - begun < 2000 + 1500 - 50, String(Date.now() - begun));
    });
  });

  it('stops waiting for another program\'s lock when the save is cancelled', async () => {
    await withScratchDirectory(async (directory) => {
      const targetPath = path.join(directory, 'database.db');
      const made = new DatabaseSync(targetPath);
      made.exec('CREATE TABLE old(x)');
      made.close();
      // A reader that stays: the save's lock is refused for as long as it tries.
      const reader = await readerElsewhere(targetPath);
      const cancel = new AbortController();
      // The save looks for a WAL beside its target right before it first asks for the lock: the
      // cancel comes a moment after that, whatever the machine took to get there.
      let cancelledAt = 0;
      const files = new Proxy(fs, {
        get(real, key) {
          const value = Reflect.get(real, key);
          if (typeof value !== 'function') return value;
          return (...args: unknown[]) => {
            if (cancelledAt === 0 && String(args[0]).endsWith('database.db-wal')) {
              cancelledAt = -1;
              setTimeout(() => { cancelledAt = performance.now(); cancel.abort(); }, 60);
            }
            return (value as (...given: unknown[]) => unknown).apply(real, args);
          };
        }
      });
      try {
        const failure = await writeDatabaseSnapshotAtomically(files, undefined, targetPath, async (candidatePath) => {
          const fresh = new DatabaseSync(candidatePath);
          fresh.exec('CREATE TABLE fresh(x)');
          fresh.close();
        }, cancel.signal).then(() => undefined, (error: unknown) => error);

        // Not the refusal of the lock, which is what the save reports when it has waited to the end.
        assert.strictEqual((failure as Error)?.name, 'AbortError', String(failure));
        assert.ok(cancelledAt > 0, 'the save was cancelled while it waited for the lock');
        // All its waits together are 630 ms: it left at the first attempt after the cancel.
        assert.ok(performance.now() - cancelledAt < 450, `it went on waiting for ${performance.now() - cancelledAt} ms after the cancel`);
      } finally {
        await reader.letGo();
      }
      assert.deepStrictEqual((await fs.promises.readdir(directory)).filter((entry) => entry.includes('.sqlite-explorer-')), []);
    });
  });

  it('checks its private directory and cleans up after a failure without a pause between the two', ownDirectory, async () => {
    await withScratchDirectory(async (directory) => {
      const targetPath = path.join(directory, 'database.db');
      await fs.promises.writeFile(targetPath, 'old database bytes');
      // A removal that waits its turn would leave time, after the check, for the name to be given
      // to something else. So none of the removals after a failure may be one that waits.
      const waited: string[] = [];
      const files = new Proxy(fs, {
        get(real, key) {
          if (key !== 'promises') return Reflect.get(real, key);
          return new Proxy(real.promises, {
            get(promises, name) {
              if (name !== 'rm' && name !== 'rmdir' && name !== 'unlink') return Reflect.get(promises, name);
              return async (...args: unknown[]) => {
                waited.push(String(name));
                return (Reflect.get(promises, name) as (...given: unknown[]) => Promise<void>)(...args);
              };
            }
          });
        }
      });

      await assert.rejects(writeDatabaseSnapshotAtomically(files, undefined, targetPath, async (candidatePath) => {
        await fs.promises.writeFile(candidatePath, 'half a snapshot', { flag: 'wx', mode: 0o600 });
        throw new Error('the engine failed');
      }), /the engine failed/);

      assert.deepStrictEqual(waited, []);
      assert.deepStrictEqual((await fs.promises.readdir(directory)).filter((entry) => entry.includes('.sqlite-explorer-')), []);
      assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'old database bytes');
    });
  });

  // An engine whose snapshot is created by another program, by name and with that program's mode
  // (native VACUUM INTO), asks for it to be staged where another account can rename in the
  // destination's folder.
  // Linux reaches a staged snapshot through a descriptor of its directory, every other platform by
  // that directory's name. Linux runs both, so that the route the others take is held there too.
  for (const throughDescriptor of process.platform === 'linux' ? [true, false] : [false]) describe(`a snapshot another program writes, for a folder other accounts can rename in${process.platform !== 'linux' ? '' : throughDescriptor ? ' (reached through a descriptor)' : ' (reached by name)'}`, ownDirectory, () => {
    beforeEach(() => { stagedSnapshotAccess.throughDescriptor = throughDescriptor; });
    /** The private directory a save has made beside `name` in `folder`, by its name. */
    const privateDirectoryOf = (folder: string, name: string): string =>
      path.join(folder, fs.readdirSync(folder).find((entry) => entry.startsWith(`.${name}.sqlite-explorer-`))!);
    // A temporary folder of this test's own, so that what a save leaves there can be told from what
    // other test files, which run beside this one, are doing in the shared one.
    let realTemporary: string | undefined;
    let ownTemporary = '';
    // The session's runtime folder, which a save may also stage in: none, unless a test names one.
    let realRuntimeFolder: string | undefined;
    beforeEach(() => {
      realTemporary = process.env.TMPDIR;
      realRuntimeFolder = process.env.XDG_RUNTIME_DIR;
      delete process.env.XDG_RUNTIME_DIR;
      ownTemporary = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-explorer-staged-test-')));
      process.env.TMPDIR = ownTemporary;
    });
    afterEach(() => {
      if (realTemporary === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = realTemporary;
      if (realRuntimeFolder === undefined) delete process.env.XDG_RUNTIME_DIR;
      else process.env.XDG_RUNTIME_DIR = realRuntimeFolder;
      fs.rmSync(ownTemporary, { recursive: true, force: true });
    });

    const staged = async (
      targetPath: string,
      options: { files?: typeof fs; stage?: boolean; write?: (candidatePath: string) => Promise<void>; signal?: AbortSignal; log?: string[]; image?: Uint8Array } = {}
    ): Promise<{ result: unknown; candidatePath: string }> => {
      let candidatePath = '';
      const result = await writeDatabaseSnapshotAtomically(options.files ?? fs, undefined, targetPath, async (given) => {
        candidatePath = given;
        if (options.write) await options.write(given);
        // As VACUUM INTO creates its file: readable by everyone the umask lets.
        else await fs.promises.writeFile(given, 'new database bytes', { flag: 'wx', mode: 0o644 });
      }, options.signal, (_level, message) => { options.log?.push(message); }, undefined, undefined, options.stage ?? true, undefined, options.image);
      return { result, candidatePath };
    };
    /** A folder every account may write, in a scratch folder only this one can reach. */
    const shared = async (directory: string, mode = 0o777): Promise<string> => {
      const folder = path.join(directory, 'shared');
      await fs.promises.mkdir(folder);
      await fs.promises.chmod(folder, mode);
      return folder;
    };
    const underTemporaryFolder = (candidatePath: string): boolean => path.dirname(path.dirname(candidatePath)) === ownTemporary;
    /** The file calls as they answer where `folder` has the group of an account that is alone in it, or shares it with `members`. */
    const ownGroup = (folder: string, members = ''): typeof fs => {
      const uid = process.geteuid!();
      return new Proxy(fs, {
        get(real, key) {
          if (key === 'statSync') {
            return (file: fs.PathLike, ...rest: unknown[]) => {
              const stats = (real.statSync as (...given: unknown[]) => fs.BigIntStats)(file, ...rest);
              if (String(file) !== fs.realpathSync(folder)) return stats;
              return new Proxy(stats, {
                get(given, name) {
                  if (name === 'gid') return BigInt(uid);
                  const value = Reflect.get(given, name);
                  return typeof value === 'function' ? value.bind(given) : value;
                }
              });
            };
          }
          if (key === 'readFileSync') {
            return (file: fs.PathLike, ...rest: unknown[]) => (String(file) === '/etc/passwd' ? `me:x:${uid}:${uid}::/:/bin/sh\n`
              : String(file) === '/etc/group' ? `me:x:${uid}:${members}\n`
                : (real.readFileSync as (...given: unknown[]) => unknown)(file, ...rest));
          }
          return Reflect.get(real, key);
        }
      });
    };
    const stagesLeft = (): string[] => fs.readdirSync(ownTemporary).filter((entry) => entry.startsWith('sqlite-explorer-save-'));
    const failureOf = (failure: unknown): string =>
      String(failure instanceof AggregateError ? (failure.errors[0] as Error).message : (failure as Error)?.message);
    /**
     * Runs `around` for the one step that makes the save's file beside the destination: the open
     * through a descriptor on Linux, the helper process elsewhere. `around` gets the step to run.
     */
    const aroundMaking = (t: { mock: { method: (...given: never[]) => unknown } }, around: <T>(make: () => T) => T): typeof fs => {
      const spawnSync = childProcess.spawnSync;
      (t.mock.method as (...given: unknown[]) => unknown)(childProcess, 'spawnSync', (...args: unknown[]) => {
        const run = (): unknown => (spawnSync as (...given: unknown[]) => unknown)(...args);
        return args[0] === process.execPath ? around(run) : run();
      });
      return withCall('promises', (real) => new Proxy(real.promises, {
        get(promises, name) {
          if (name !== 'open') return Reflect.get(promises, name);
          return (file: fs.PathLike, flags: unknown, ...rest: unknown[]) => {
            const open = (): Promise<fs.promises.FileHandle> => (promises.open as (...given: unknown[]) => Promise<fs.promises.FileHandle>)(file, flags, ...rest);
            return flags === 'wx+' ? around(open) : open();
          };
        }
      }));
    };
    /**
     * Runs `around` for the one step that renames the save's file onto the destination: the rename
     * through a descriptor on Linux, the helper process that renames it elsewhere. `around` gets the step to run.
     */
    const aroundRenaming = (t: { mock: { method: (...given: never[]) => unknown } }, around: <T>(rename: () => T) => T): typeof fs => {
      const spawnSync = childProcess.spawnSync;
      (t.mock.method as (...given: unknown[]) => unknown)(childProcess, 'spawnSync', (...args: unknown[]) => {
        const run = (): unknown => (spawnSync as (...given: unknown[]) => unknown)(...args);
        const renaming = args[0] === process.execPath && String((args[1] as unknown[])[1]).includes('renameSync');
        return renaming ? around(run) : run();
      });
      return withCall('renameSync', (real) => (from: fs.PathLike, to: fs.PathLike) => around(() => real.renameSync(from, to)));
    };
    /** Makes `name` lead to `elsewhere` while `step` runs, and to the directory again afterwards. */
    const ledElsewhere = (folder: string, name: string, elsewhere: string) => <T>(step: () => T): T => {
      const made = privateDirectoryOf(folder, name);
      fs.renameSync(made, `${made}-ours`);
      fs.symlinkSync(elsewhere, made);
      const back = (): void => {
        fs.unlinkSync(made);
        fs.renameSync(`${made}-ours`, made);
      };
      let answer: T;
      try {
        answer = step();
      } catch (error) {
        back();
        throw error;
      }
      if (answer instanceof Promise) return answer.finally(back) as T;
      back();
      return answer;
    };
    /** The save's file calls, with one of them replaced. */
    const withCall = (name: string, replacement: (real: typeof fs) => unknown): typeof fs =>
      new Proxy(fs, { get: (real, key) => (key === name ? replacement(real) : Reflect.get(real, key)) });
    /** The save's file calls, with the handle it creates beside the destination changed by `wrap`. */
    const withCopyHandle = (wrap: (handle: fs.promises.FileHandle) => Partial<fs.promises.FileHandle>): typeof fs =>
      withCall('promises', (real) => new Proxy(real.promises, {
        get(promises, name) {
          if (name !== 'open') return Reflect.get(promises, name);
          return async (file: fs.PathLike, flags: unknown, ...rest: unknown[]) => {
            const handle = await (promises.open as (...given: unknown[]) => Promise<fs.promises.FileHandle>)(file, flags, ...rest);
            if (!isCopyOpen(flags)) return handle;
            const changed = wrap(handle);
            return new Proxy(handle, {
              get(given, property) {
                if (property in changed) return Reflect.get(changed, property);
                const value = Reflect.get(given, property);
                return typeof value === 'function' ? value.bind(given) : value;
              }
            });
          };
        }
      }));

    it('is written in the temporary folder and copied beside its destination only when complete', async () => {
      await withScratchDirectory(async (directory) => {
        const folder = await shared(directory);
        const targetPath = path.join(folder, 'database.db');
        await fs.promises.writeFile(targetPath, 'old database bytes', { mode: 0o600 });
        const content = Buffer.alloc(3 * 1024 * 1024 + 17, 0x61);

        const { result, candidatePath } = await staged(targetPath, { write: (given) => fs.promises.writeFile(given, content, { flag: 'wx', mode: 0o644 }) });

        assert.strictEqual(underTemporaryFolder(candidatePath), true, candidatePath);
        assertInstalled(result, targetPath, false);
        assert.ok((await fs.promises.readFile(targetPath)).equals(content));
        // The destination's own mode, not the one the other program gave its file.
        assert.strictEqual((await fs.promises.stat(targetPath)).mode & 0o777, 0o600);
        assert.deepStrictEqual(await fs.promises.readdir(folder), ['database.db']);
        assert.deepStrictEqual(stagesLeft(), []);
      });
    });

    it('gives a new destination the mode the other program gave its file, and its folder\'s group', async () => {
      await withScratchDirectory(async (directory) => {
        // A group this account is in that is not the one its new files get: a folder of a team.
        const team = process.getgroups!().find((group) => group !== process.getegid!());
        // Set-group-ID: on Linux that is what hands a folder's group to what is made in it.
        const folder = await shared(directory, 0o2777);
        if (team !== undefined) await fs.promises.chown(folder, -1, team);
        const targetPath = path.join(folder, 'new.db');

        const { candidatePath } = await staged(targetPath, {
          write: async (given) => {
            await fs.promises.writeFile(given, 'new database bytes', { flag: 'wx' });
            await fs.promises.chmod(given, 0o640);
          }
        });

        assert.strictEqual(underTemporaryFolder(candidatePath), true);
        const saved = await fs.promises.stat(targetPath);
        assert.strictEqual(saved.mode & 0o777, 0o640);
        // As a file made in that folder: not the group of the temporary folder it was first written in.
        assert.strictEqual(saved.gid, (await fs.promises.stat(folder)).gid);
        assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes');
      });
    });

    it('saves a new file on a filesystem that will not take the mode the other program gave it', async () => {
      await withScratchDirectory(async (directory) => {
        const targetPath = path.join(await shared(directory), 'new.db');
        // As FAT answers a mode it cannot keep: the file is this account's, and the change is refused.
        let refused = 0;
        const files = withCopyHandle(() => ({
          chmod: async () => {
            refused++;
            throw Object.assign(new Error('EPERM: operation not permitted, fchmod'), { code: 'EPERM' });
          }
        }));

        const log: string[] = [];

        await staged(targetPath, { files, log });

        assert.strictEqual(refused, 1);
        assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes');
        assert.deepStrictEqual(log.filter((message) => /mode/.test(message)), ['The new database keeps the mode its filesystem gave it.']);
      });
    });

    for (const [label, prepare, expected] of [
      ['a folder only this account can write', async (directory: string) => directory, false],
      ['a folder everyone can write that is sticky', async (directory: string) => shared(directory, 0o1777), false],
      ['a folder of its own inside one everyone can write', async (directory: string) => {
        const inner = path.join(await shared(directory), 'mine');
        await fs.promises.mkdir(inner, { mode: 0o700 });
        return inner;
      }, true]
    ] as const) {
      it(`${expected ? 'is' : 'is not'} staged for ${label}`, async () => {
        await withScratchDirectory(async (directory) => {
          const targetPath = path.join(await prepare(directory), 'database.db');
          await fs.promises.writeFile(targetPath, 'old database bytes');

          const { candidatePath } = await staged(targetPath);

          assert.strictEqual(underTemporaryFolder(candidatePath), expected, candidatePath);
          assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes');
        });
      });
    }

    it('hands an engine that writes its own snapshot a path through the descriptor, and stages it where there is none', async () => {
      await withScratchDirectory(async (directory) => {
        const targetPath = path.join(await shared(directory), 'database.db');
        await fs.promises.writeFile(targetPath, 'old database bytes');

        const { candidatePath } = await staged(targetPath, { stage: false });

        // Beside its destination through a descriptor of the directory made there, which costs nothing.
        // Where no such path is to be had its own create would go by name, so it writes in the
        // temporary folder like an engine in another process.
        assert.strictEqual(underTemporaryFolder(candidatePath), !throughDescriptor);
        if (throughDescriptor) assert.match(candidatePath, /^\/proc\/self\/fd\/\d+\/database\.db$/);
        assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes');
        assert.deepStrictEqual(await fs.promises.readdir(path.dirname(targetPath)), ['database.db']);
      });
    });

    it('goes by name for an engine that writes its own snapshot in a folder no other account can rename in', async () => {
      await withScratchDirectory(async (directory) => {
        const targetPath = path.join(directory, 'database.db');
        await fs.promises.writeFile(targetPath, 'old database bytes');

        const { candidatePath } = await staged(targetPath, { stage: false });

        assert.strictEqual(fs.realpathSync(folderOf(candidatePath)), fs.realpathSync(directory));
        assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes');
      });
    });

    it('goes through the descriptor for such an engine when the folders above cannot be looked at, and says the directory was replaced when it is gone', {
      skip: !throughDescriptor && 'only Linux has the route through a descriptor'
    }, async () => {
      await withScratchDirectory(async (directory) => {
        // A folder of this account's own: by what can be seen of it, the route would be by name.
        const targetPath = path.join(directory, 'database.db');
        await fs.promises.writeFile(targetPath, 'old database bytes');
        const resolved = fs.realpathSync(directory);
        const files = withCall('statSync', (real) => (file: fs.PathLike, ...rest: unknown[]) => {
          if (String(file) === resolved) throw Object.assign(new Error('EACCES: permission denied, stat'), { code: 'EACCES' });
          return (real.statSync as (...given: unknown[]) => unknown)(file, ...rest);
        });

        const { candidatePath } = await staged(targetPath, { files, stage: false });

        assert.match(candidatePath, /^\/proc\/self\/fd\/\d+\/database\.db$/);
        assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes');

        // Removed by whoever can rename in the folder around it, before the engine makes its file.
        const folder = await shared(directory);
        const inShared = path.join(folder, 'database.db');
        const failure = await staged(inShared, {
          stage: false,
          write: async (given) => {
            fs.rmdirSync(privateDirectoryOf(folder, 'database.db'));
            await fs.promises.writeFile(given, 'new database bytes', { flag: 'wx' });
          }
        }).then(() => undefined, (error: unknown) => error);
        assert.match(failureOf(failure), /temporary directory was replaced/);
        assert.deepStrictEqual(await fs.promises.readdir(folder), []);
      });
    });

    it('sends an engine in this process through the descriptor in a folder only its own group can write as well', {
      skip: !throughDescriptor && 'only Linux has the route through a descriptor'
    }, async () => {
      await withScratchDirectory(async (directory) => {
        const folder = path.join(directory, 'project');
        await fs.promises.mkdir(folder);
        await fs.promises.chmod(folder, 0o775);
        const targetPath = path.join(folder, 'database.db');
        await fs.promises.writeFile(targetPath, 'old database bytes');

        // Every group counts for it: that route costs nothing, and asking about a group costs a program start.
        const { candidatePath } = await staged(targetPath, { files: ownGroup(folder), stage: false });

        assert.match(candidatePath, /^\/proc\/self\/fd\/\d+\/database\.db$/);
        assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes');
        // An engine in another process is not staged there, which is what the rule for a group of one's own is for.
        if (fs.existsSync('/usr/bin/getfacl')) {
          const other = await staged(targetPath, { files: ownGroup(folder) });
          assert.strictEqual(fs.realpathSync(folderOf(other.candidatePath)), fs.realpathSync(folder));
        }
      });
    });

    // The engine in this process makes its snapshot's file itself, by the path it is given.
    for (const existing of [true, false]) {
      it(`has an engine that writes its own snapshot make it in the directory itself (${existing ? 'existing' : 'new'} destination)`, {
        skip: NO_FILE_SYMLINKS || ownDirectory.skip || (!throughDescriptor && 'without a path through a descriptor such an engine writes in the temporary folder')
      }, async () => {
        await withScratchDirectory(async (directory) => {
          const folder = await shared(directory);
          const elsewhere = path.join(directory, 'elsewhere');
          await fs.promises.mkdir(elsewhere, { mode: 0o777 });
          const targetPath = path.join(folder, 'database.db');
          if (existing) await fs.promises.writeFile(targetPath, 'old database bytes', { mode: 0o600 });

          const failure = await staged(targetPath, {
            stage: false,
            write: async (given) => {
              const made = privateDirectoryOf(folder, 'database.db');
              fs.renameSync(made, `${made}-ours`);
              fs.symlinkSync(elsewhere, made);
              try {
                await fs.promises.writeFile(given, 'new database bytes', { flag: 'wx', mode: 0o640 });
              } finally {
                fs.unlinkSync(made);
                fs.renameSync(`${made}-ours`, made);
              }
            }
          }).then(() => undefined, (error: unknown) => error);

          assert.deepStrictEqual(await fs.promises.readdir(elsewhere), []);
          assert.strictEqual(failure, undefined);
          assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes');
          assert.deepStrictEqual(await fs.promises.readdir(folder), ['database.db']);
        });
      });
    }

    it('copies every byte when a write takes fewer than it was given', async () => {
      await withScratchDirectory(async (directory) => {
        const targetPath = path.join(await shared(directory), 'database.db');
        await fs.promises.writeFile(targetPath, 'old database bytes', { mode: 0o644 });
        const content = Buffer.from(Array.from({ length: 2 * 1024 * 1024 + 4099 }, (_, index) => index % 251));
        // As a disk that fills, or a file size limit, answers: part of the bytes, and no error.
        let short = 0;
        const modes: number[] = [];
        const files = withCopyHandle((handle) => ({
          write: (async (buffer: Buffer, offset: number, length: number, position: number) => {
            short++;
            modes.push((await handle.stat()).mode & 0o777);
            return handle.write(buffer, offset, Math.max(1, Math.floor(length / 2)), position);
          }) as fs.promises.FileHandle['write']
        }));

        await staged(targetPath, { files, write: (given) => fs.promises.writeFile(given, content, { flag: 'wx', mode: 0o644 }) });

        assert.ok(short > 3);
        assert.ok((await fs.promises.readFile(targetPath)).equals(content), 'the saved file is the snapshot, whole');
        // Only its owner could read it while it was written, whatever the destination's mode is.
        assert.deepStrictEqual([...new Set(modes)], [0o600]);
      });
    });

    it('stops copying when the save is cancelled, and leaves nothing', async () => {
      await withScratchDirectory(async (directory) => {
        const folder = await shared(directory);
        const targetPath = path.join(folder, 'database.db');
        await fs.promises.writeFile(targetPath, 'old database bytes');
        const cancel = new AbortController();
        let writes = 0;
        const files = withCopyHandle((handle) => ({
          write: (async (...args: unknown[]) => {
            writes++;
            cancel.abort();
            return (handle.write as (...given: unknown[]) => Promise<unknown>)(...args);
          }) as fs.promises.FileHandle['write']
        }));

        const failure = await staged(targetPath, {
          files, signal: cancel.signal,
          write: (given) => fs.promises.writeFile(given, Buffer.alloc(3 * 1024 * 1024, 0x62), { flag: 'wx', mode: 0o644 })
        }).then(() => undefined, (error: unknown) => error);

        assert.strictEqual((failure as Error)?.name, 'AbortError', String(failure));
        assert.strictEqual(writes, 1);
        assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'old database bytes');
        assert.deepStrictEqual(await fs.promises.readdir(folder), ['database.db']);
        assert.deepStrictEqual(stagesLeft(), []);
      });
    });

    // The private directory's name is given to something else at each of these moments: before
    // the save has looked at what it made, between its two looks (what it is, what it holds), and
    // right after them, when the save's next call on that name is the one that makes its file there.
    for (const moment of ['before the save has looked at its private directory', 'between its two looks', 'right after it has looked'] as const) {
      const swapping = (t: { mock: { method: (...given: never[]) => unknown } }, folder: string, swap: (made: string) => void): typeof fs => {
        const within = (made: string): boolean => path.dirname(made) === fs.realpathSync(folder) && made.includes('.sqlite-explorer-');
        if (moment === 'before the save has looked at its private directory') {
          return withCall('mkdtempSync', (real) => (prefix: string) => {
            const made = real.mkdtempSync(prefix);
            if (within(made)) swap(made);
            return made;
          });
        }
        let swapped = false;
        const once = (made: string): void => {
          if (swapped || !within(made)) return;
          swapped = true;
          swap(made);
        };
        if (moment === 'right after it has looked') {
          // Where other accounts can rename in its folder, the directory is read through its descriptor: by the bundled runtime here.
          const spawnSync = childProcess.spawnSync;
          (t.mock.method as (...given: unknown[]) => unknown)(childProcess, 'spawnSync', (...args: unknown[]) => {
            const answer = (spawnSync as (...given: unknown[]) => unknown)(...args);
            const name = (args[1] as unknown[] | undefined)?.at(-1) === 'empty' ? fs.readdirSync(folder).find((entry) => entry.includes('.sqlite-explorer-') && !entry.endsWith('-ours')) : undefined;
            if (name !== undefined) once(path.join(fs.realpathSync(folder), name));
            return answer;
          });
        }
        const call = moment === 'between its two looks' ? 'lstatSync' : 'opendirSync';
        return withCall(call, (real) => (file: fs.PathLike, ...rest: unknown[]) => {
          const answer = (Reflect.get(real, call) as (...given: unknown[]) => unknown).call(real, file, ...rest);
          // Linux reads it through its descriptor by /proc/self/fd.
          once(String(file).startsWith('/proc/self/fd/') ? fs.readlinkSync(String(file)) : String(file));
          return answer;
        });
      };

      it(`writes only into the directory it made (another directory at its name, ${moment})`, { skip: NO_FILE_SYMLINKS || ownDirectory.skip }, async (t) => {
        await withScratchDirectory(async (directory) => {
          const folder = await shared(directory);
          const elsewhere = path.join(directory, 'elsewhere');
          await fs.promises.mkdir(elsewhere, { mode: 0o777 });
          const targetPath = path.join(folder, 'database.db');
          // A destination everyone may read: its mode must not reach a file that went astray.
          await fs.promises.writeFile(targetPath, 'old database bytes', { mode: 0o644 });
          let listed = 0;
          let opened = 0;
          const swapped = swapping(t, folder, (made) => {
            fs.renameSync(made, `${made}-ours`);
            fs.symlinkSync(elsewhere, made);
          });
          const files = new Proxy(swapped, {
            get: (given, key) => {
              // In the destination's folder: the folders a save stages in are looked through for what saves left there.
              if (key === 'readdirSync') return (...args: unknown[]) => { if ([fs.realpathSync(folder), folder, elsewhere, '/proc/self/fd/'].some((under) => String(args[0]).startsWith(under))) listed++; return (fs.readdirSync as (...all: unknown[]) => unknown)(...args); };
              if (key !== 'opendirSync') return Reflect.get(given, key);
              return (...args: unknown[]) => {
                // Beside the destination: the directory in the temporary folder is opened too.
                if (path.dirname(String(args[0])) === fs.realpathSync(folder)) opened++;
                return (Reflect.get(given, key) as (...all: unknown[]) => unknown)(...args);
              };
            }
          });

          const failure = await staged(targetPath, { files }).then(() => undefined, (error: unknown) => error);

          assert.match(failureOf(failure), /temporary directory was replaced/);
          assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'old database bytes');
          assert.strictEqual(listed, 0, 'what is under the name is never listed whole');
          // A link seen to be one is not followed.
          if (moment === 'before the save has looked at its private directory') assert.strictEqual(opened, 0);
          // At most an empty file only its owner can read went through the name, never the content,
          // and not even that when the link was there before the save first looked.
          if (moment === 'before the save has looked at its private directory') assert.deepStrictEqual(await fs.promises.readdir(elsewhere), []);
          for (const stray of await fs.promises.readdir(elsewhere)) {
            const found = await fs.promises.stat(path.join(elsewhere, stray));
            assert.deepStrictEqual([found.size, found.mode & 0o777], [0, 0o600], stray);
          }
          assert.deepStrictEqual(stagesLeft(), []);
        });
      });

      it(`replaces only its own destination (another directory at the directory's name, ${moment})`, { skip: NO_FILE_SYMLINKS || ownDirectory.skip }, async (t) => {
        await withScratchDirectory(async (directory) => {
          const folder = await shared(directory);
          const elsewhere = path.join(directory, 'elsewhere');
          await fs.promises.mkdir(elsewhere);
          await fs.promises.writeFile(path.join(elsewhere, 'database.db'), 'another file of this account');
          const targetPath = path.join(folder, 'database.db');
          await fs.promises.writeFile(targetPath, 'old database bytes');
          const files = swapping(t, folder, (made) => {
            fs.renameSync(made, `${made}-ours`);
            fs.symlinkSync(elsewhere, made);
          });

          await assert.rejects(staged(targetPath, { files }));

          assert.strictEqual(await fs.promises.readFile(path.join(elsewhere, 'database.db'), 'utf8'), 'another file of this account');
          assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'old database bytes');
          assert.deepStrictEqual(stagesLeft(), []);
        });
      });

      it(`leaves another directory of this account's as it was (another directory at the directory's name, ${moment})`, async (t) => {
        await withScratchDirectory(async (directory) => {
          const folder = await shared(directory);
          const backup = path.join(folder, 'backup');
          await fs.promises.mkdir(backup);
          await fs.promises.writeFile(path.join(backup, 'database.db'), 'another file of this account');
          const targetPath = path.join(folder, 'database.db');
          await fs.promises.writeFile(targetPath, 'old database bytes');
          let moved = '';
          const files = swapping(t, folder, (made) => {
            fs.renameSync(made, `${made}-ours`);
            fs.renameSync(backup, made);
            moved = made;
          });

          await assert.rejects(staged(targetPath, { files }));

          // Neither written among nor cleaned up: the directory and its file are there, under the name they were given.
          assert.strictEqual(await fs.promises.readFile(path.join(moved, 'database.db'), 'utf8'), 'another file of this account');
          assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'old database bytes');
          assert.deepStrictEqual(stagesLeft(), []);
        });
      });
    }

    it('copies only into the file it made (the name changed while the file was made)', { skip: NO_FILE_SYMLINKS || ownDirectory.skip }, async (t) => {
      for (const behind of ['nothing', 'a file of the same name'] as const) {
        await withScratchDirectory(async (directory) => {
          const folder = await shared(directory);
          const elsewhere = path.join(directory, 'elsewhere');
          await fs.promises.mkdir(elsewhere, { mode: 0o777 });
          if (behind !== 'nothing') await fs.promises.writeFile(path.join(elsewhere, 'new.db'), 'another file of this account');
          const targetPath = path.join(folder, 'new.db');
          // Two changes of name: a link under the private directory's name for the one step
          // that makes the file, and the directory back under its name before the save looks again.
          const files = aroundMaking(t, ledElsewhere(folder, 'new.db', elsewhere));

          const failure = await staged(targetPath, { files }).then(() => undefined, (error: unknown) => error);
          t.mock.restoreAll();

          // Nothing of the save is where the name led, and what was there is as it was.
          assert.deepStrictEqual(await fs.promises.readdir(elsewhere), behind === 'nothing' ? [] : ['new.db']);
          if (behind !== 'nothing') assert.strictEqual(await fs.promises.readFile(path.join(elsewhere, 'new.db'), 'utf8'), 'another file of this account');
          assert.deepStrictEqual(stagesLeft(), []);
          if (throughDescriptor) {
            // Made in the directory itself, whatever its name led to: the save is done.
            assert.strictEqual(failure, undefined, behind);
            assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes');
            assert.deepStrictEqual(await fs.promises.readdir(folder), ['new.db']);
          } else {
            // The helper process found itself in another directory than the one made, and made nothing.
            assert.match(failureOf(failure), /temporary directory was replaced/, behind);
            assert.strictEqual(fs.existsSync(targetPath), false);
          }
        });
      }
    });

    it('does not go on with a directory that has another owner at a later look', async () => {
      await withScratchDirectory(async (directory) => {
        const folder = await shared(directory);
        const targetPath = path.join(folder, 'database.db');
        await fs.promises.writeFile(targetPath, 'old database bytes');
        // A filesystem can give a removed directory's number to the next one made under the name:
        // here the directory has that number and another owner from the second look on.
        let looks = 0;
        let written = 0;
        const owner = withCall('lstatSync', (real) => (file: fs.PathLike, options?: fs.StatSyncOptions) => {
          const stats = real.lstatSync(file, options) as fs.BigIntStats;
          if (!String(file).endsWith(path.join('shared', path.basename(String(file)))) || !path.basename(String(file)).startsWith('.database.db.sqlite-explorer-')) return stats;
          if (++looks === 1) return stats;
          return new Proxy(stats, {
            get(given, name) {
              if (name === 'uid') return given.uid + 1n;
              const value = Reflect.get(given, name);
              return typeof value === 'function' ? value.bind(given) : value;
            }
          });
        });
        const counting = withCopyHandle((handle) => ({
          write: (async (...args: unknown[]) => {
            written++;
            return (handle.write as (...given: unknown[]) => Promise<unknown>)(...args);
          }) as fs.promises.FileHandle['write']
        }));
        const files = new Proxy(owner, { get: (given, key) => (key === 'promises' ? counting.promises : Reflect.get(given, key)) });

        const failure = await staged(targetPath, { files }).then(() => undefined, (error: unknown) => error);

        assert.ok(looks >= 2);
        assert.match(failureOf(failure), /temporary directory was replaced/);
        assert.strictEqual(written, 0);
        assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'old database bytes');
      });
    });

    // Another folder is put under the destination's path while the engine writes, with a link in it
    // that leads to the real file.
    for (const existing of [true, false]) {
      it(`refuses when the destination's folder is another one by the time the engine has written (${existing ? 'existing' : 'new'} destination)`, { skip: NO_FILE_SYMLINKS || ownDirectory.skip }, async () => {
        await withScratchDirectory(async (directory) => {
          const open = await shared(directory);
          const mine = path.join(open, 'mine');
          await fs.promises.mkdir(mine, { mode: 0o700 });
          const targetPath = path.join(mine, 'database.db');
          if (existing) await fs.promises.writeFile(targetPath, 'old database bytes', { mode: 0o644 });
          const away = path.join(open, 'mine-away');
          let madeThere = 0;
          const files = withCall('mkdtempSync', (real) => (prefix: string) => {
            if (fs.existsSync(away) && path.dirname(prefix).endsWith(`${path.sep}mine`)) madeThere++;
            return real.mkdtempSync(prefix);
          });

          const failure = await staged(targetPath, {
            files,
            write: async (given) => {
              await fs.promises.writeFile(given, 'new database bytes', { flag: 'wx', mode: 0o644 });
              fs.renameSync(mine, away);
              fs.mkdirSync(mine, { mode: 0o777 });
              if (existing) fs.symlinkSync(path.join(away, 'database.db'), path.join(mine, 'database.db'));
            }
          }).then(() => undefined, (error: unknown) => error);

          assert.match(failureOf(failure), /Database save target changed during the save/);
          assert.strictEqual(madeThere, 0, 'not even a directory was made in the folder put there');
          // Nothing of the save is in the folder put there, and the real file is as it was.
          assert.deepStrictEqual(await fs.promises.readdir(mine), existing ? ['database.db'] : []);
          if (existing) {
            assert.strictEqual((await fs.promises.lstat(path.join(mine, 'database.db'))).isSymbolicLink(), true);
            assert.strictEqual(await fs.promises.readFile(path.join(away, 'database.db'), 'utf8'), 'old database bytes');
          }
          assert.deepStrictEqual(stagesLeft(), []);
        });
      });
    }

    it('reports a cancel during the engine\'s write as that cancel', async () => {
      await withScratchDirectory(async (directory) => {
        const targetPath = path.join(await shared(directory), 'database.db');
        await fs.promises.writeFile(targetPath, 'old database bytes');
        // The reason a signal gives by default, whose text cannot be changed, and one given to it, whose text can.
        for (const reason of [undefined, new Error('Canceled')]) {
          const cancel = new AbortController();

          const failure = await staged(targetPath, {
            signal: cancel.signal,
            // As the native engine rejects a cancelled call: with the signal's own reason.
            write: async () => { cancel.abort(reason); throw cancel.signal.reason; }
          }).then(() => undefined, (error: unknown) => error);

          assert.strictEqual(failure, cancel.signal.reason);
          assert.strictEqual((failure as Error).message.includes('snapshot is written in'), false);
          assert.deepStrictEqual(stagesLeft(), []);
        }
      });
    });

    it('writes no content into a directory of another owner', async () => {
      await withScratchDirectory(async (directory) => {
        const folder = await shared(directory);
        const targetPath = path.join(folder, 'new.db');
        // Every look at the directory is answered as for one with another owner.
        let looked = false;
        let written = 0;
        const owner = withCall('lstatSync', (real) => (file: fs.PathLike, options?: fs.StatSyncOptions) => {
          const stats = real.lstatSync(file, options) as fs.BigIntStats;
          if (!String(file).includes('.new.db.sqlite-explorer-') || path.dirname(String(file)) !== fs.realpathSync(folder)) return stats;
          looked = true;
          return new Proxy(stats, {
            get(given, name) {
              if (name === 'uid') return given.uid + 1n;
              const value = Reflect.get(given, name);
              return typeof value === 'function' ? value.bind(given) : value;
            }
          });
        });
        let made = 0;
        const counting = withCopyHandle((handle) => {
          made++;
          return {
            write: (async (...args: unknown[]) => {
              written++;
              return (handle.write as (...given: unknown[]) => Promise<unknown>)(...args);
            }) as fs.promises.FileHandle['write']
          };
        });
        const files = new Proxy(owner, { get: (given, key) => (key === 'promises' ? counting.promises : Reflect.get(given, key)) });

        const failure = await staged(targetPath, { files }).then(() => undefined, (error: unknown) => error);

        assert.strictEqual(looked, true);
        assert.match(failureOf(failure), /temporary directory was replaced/);
        // Refused before any file was made: the descriptor is compared with the directory first, and
        // the helper process compares the directory it finds itself in.
        assert.strictEqual(made, 0);
        assert.strictEqual(written, 0);
        assert.strictEqual(fs.existsSync(targetPath), false);
        assert.deepStrictEqual(stagesLeft(), []);
      });
    });

    /** The save's file calls, with `spare` under the private directory's name in `folder`. */
    const withSpareDirectory = (folder: string, spare: string): { files: typeof fs; put: () => boolean } => {
      let put = false;
      const files = withCall('mkdtempSync', (real) => (prefix: string) => {
        const made = real.mkdtempSync(prefix);
        if (path.dirname(made) === fs.realpathSync(folder)) {
          fs.renameSync(made, `${made}-ours`);
          fs.renameSync(spare, made);
          put = true;
        }
        return made;
      });
      return { files, put: () => put };
    };

    for (const stage of [true, false]) {
      it(`writes nothing into a private directory that others can enter or that gives another group than its folder (${stage ? 'staged' : 'an engine in this process'})`, ownDirectory, async () => {
        const team = process.getgroups!().find((group) => group !== process.getegid!());
        const kinds = ['not put', 'not put, in a set-group-ID folder', 'others can write it', 'others can enter it', 'its group can enter it', 'it gives its own group',
          'it gives no group of its own, in a set-group-ID folder', 'neither'] as const;
        for (const kind of kinds) {
          const inSetGroupFolder = kind.endsWith('in a set-group-ID folder');
          // Linux gives a file the folder's group only through its directory; macOS always takes the directory's.
          const refused = ['others can write it', 'others can enter it', 'its group can enter it', 'it gives its own group'].includes(kind)
            || (kind === 'it gives no group of its own, in a set-group-ID folder' && process.platform === 'linux' && team !== undefined);
          for (const mask of kind === 'not put' ? [0o022, 0o027, 0o077] : [process.umask()]) {
            const umask = process.umask(mask);
            try {
              await withScratchDirectory(async (directory) => {
                const folder = await shared(directory, inSetGroupFolder ? 0o2777 : 0o777);
                if (inSetGroupFolder && team !== undefined) await fs.promises.chown(folder, -1, team);
                const targetPath = path.join(folder, 'new.db');
                const spare = path.join(directory, 'spare');
                await fs.promises.mkdir(spare);
                if (inSetGroupFolder && team !== undefined) await fs.promises.chown(spare, -1, team);
                const modes: Partial<Record<(typeof kinds)[number], number>> = { 'others can write it': 0o777, 'others can enter it': 0o755, 'its group can enter it': 0o750, 'it gives its own group': 0o2700 };
                await fs.promises.chmod(spare, modes[kind] ?? 0o700);
                const { files: swapped, put } = withSpareDirectory(folder, spare);
                let engine = 0;
                let copied = 0;
                const counting = withCopyHandle((handle) => ({
                  write: (async (...args: unknown[]) => {
                    copied++;
                    return (handle.write as (...given: unknown[]) => Promise<unknown>)(...args);
                  }) as fs.promises.FileHandle['write']
                }));
                const putting = kind.startsWith('not put') ? fs : swapped;
                const files = new Proxy(putting, { get: (given, key) => (key === 'promises' ? counting.promises : Reflect.get(given, key)) });
                const log: string[] = [];

                const failure = await staged(targetPath, {
                  files,
                  stage,
                  log,
                  write: async (given) => {
                    engine++;
                    await fs.promises.writeFile(given, 'new database bytes', { flag: 'wx', mode: 0o644 });
                  }
                }).then(() => undefined, (error: unknown) => error);

                assert.strictEqual(put(), !kind.startsWith('not put'), kind);
                if (refused) {
                  assert.match(failureOf(failure), /temporary directory was replaced/, kind);
                  assert.strictEqual(fs.existsSync(targetPath), false, kind);
                  assert.strictEqual(copied, 0, kind);
                  // An engine in this process is given no path into it.
                  if (!stage && throughDescriptor) assert.strictEqual(engine, 0, kind);
                } else {
                  // One that gives what is made in it no more than its folder does is used.
                  assert.strictEqual(failure, undefined, kind);
                  assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes');
                  const saved = await fs.promises.stat(targetPath);
                  assert.strictEqual(saved.mode & 0o777, 0o644 & ~mask, kind);
                  // The group a file made in the folder itself gets.
                  const madeThere = path.join(folder, 'made-there');
                  await fs.promises.writeFile(madeThere, '');
                  assert.strictEqual(saved.gid, (await fs.promises.stat(madeThere)).gid, kind);
                  await fs.promises.rm(madeThere);
                  assert.deepStrictEqual(log, [], kind);
                  assert.deepStrictEqual((await fs.promises.readdir(folder)).filter((entry) => !entry.endsWith('-ours')), ['new.db'], kind);
                }
                assert.deepStrictEqual(stagesLeft(), []);
              });
            } finally {
              process.umask(umask);
            }
          }
        }
      });
    }

    it('gives an engine in this process no path into a directory of another owner', {
      skip: !throughDescriptor && 'only Linux has the route through a descriptor'
    }, async () => {
      await withScratchDirectory(async (directory) => {
        const folder = await shared(directory);
        const targetPath = path.join(folder, 'new.db');
        const given: string[][] = [];
        const save = (files: typeof fs) => staged(targetPath, {
          files,
          stage: false,
          write: async (candidatePath) => {
            given.push(fs.readdirSync(path.dirname(candidatePath)));
            await fs.promises.writeFile(candidatePath, 'new database bytes', { flag: 'wx' });
          }
        }).then(() => undefined, (error: unknown) => error);
        const another = <T extends fs.BigIntStats>(stats: T): T => new Proxy(stats, {
          get(stat, name) {
            if (name === 'uid') return stat.uid + 1n;
            const value = Reflect.get(stat, name);
            return typeof value === 'function' ? value.bind(stat) : value;
          }
        });
        const isPrivateDirectory = (file: fs.PathLike): boolean =>
          path.basename(String(file)).startsWith('.new.db.sqlite-explorer-') && path.dirname(String(file)) === fs.realpathSync(folder);
        /**
         * The directory, under its name and through its descriptor, answers with another owner. With
         * `everything`, so does every file made in it, however it is looked at.
         */
        const owners = (everything: boolean): typeof fs => {
          const promises = new Proxy(fs.promises, {
            get(real, key) {
              if (key !== 'open' || !everything) return Reflect.get(real, key);
              return async (...args: unknown[]) => {
                const handle = await (real.open as (...given: unknown[]) => Promise<fs.promises.FileHandle>)(...args);
                return new Proxy(handle, {
                  get(opened, property) {
                    if (property === 'stat') return async (options?: fs.StatOptions) => another(await opened.stat({ ...options, bigint: true }));
                    const value = Reflect.get(opened, property);
                    return typeof value === 'function' ? value.bind(opened) : value;
                  }
                });
              };
            }
          });
          return new Proxy(fs, {
            get(real, key) {
              if (key === 'promises') return promises;
              if (key === 'lstatSync') {
                return (file: fs.PathLike, options?: fs.StatSyncOptions) => {
                  const stats = real.lstatSync(file, options) as fs.BigIntStats;
                  return isPrivateDirectory(file) || (everything && String(file).startsWith('/proc/self/fd/')) ? another(stats) : stats;
                };
              }
              if (key === 'fstatSync') {
                return (descriptor: number, options?: fs.StatOptions) => {
                  const stats = real.fstatSync(descriptor, options) as fs.BigIntStats;
                  return stats.isDirectory() || everything ? another(stats) : stats;
                };
              }
              return Reflect.get(real, key);
            }
          });
        };

        const failure = await save(owners(false));

        assert.match(failureOf(failure), /temporary directory was replaced/);
        assert.deepStrictEqual(given, []);
        assert.strictEqual(fs.existsSync(targetPath), false);
        assert.deepStrictEqual(await fs.promises.readdir(folder), []);

        // A filesystem that reports owners its own way, the same for the directory and every file
        // made in it: the engine finds the directory empty, and the save is done.
        assert.strictEqual(await save(owners(true)), undefined);
        assert.deepStrictEqual(given, [[]]);
        assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes');
        assert.deepStrictEqual(await fs.promises.readdir(folder), ['new.db']);
      });
    });

    it('saves where the filesystem gives every directory and file a mode of its own', ownDirectory, async () => {
      for (const stage of [true, false]) {
        await withScratchDirectory(async (directory) => {
          const folder = await shared(directory);
          const targetPath = path.join(folder, 'new.db');
          // As FAT mounted with no mask answers: everyone may write every directory and every file,
          // whatever each was made with, and a change of a file's mode is let pass and not kept.
          const derived = <T extends fs.BigIntStats>(stats: T): T => new Proxy(stats, {
            get(stat, name) {
              if (name === 'mode') return (stat.mode & ~0o7777n) | 0o777n;
              const value = Reflect.get(stat, name);
              return typeof value === 'function' ? value.bind(stat) : value;
            }
          });
          let changes = 0;
          const files = new Proxy(fs, {
            get(real, key) {
              if (key === 'lstatSync') {
                return (file: fs.PathLike, options?: fs.StatSyncOptions) => {
                  const stats = real.lstatSync(file, options) as fs.BigIntStats;
                  const made = path.basename(String(file)).startsWith('.new.db.sqlite-explorer-') && path.dirname(String(file)) === fs.realpathSync(folder);
                  return made && options?.bigint ? derived(stats) : stats;
                };
              }
              if (key === 'fstatSync') {
                return (descriptor: number, options?: fs.StatOptions) => {
                  const stats = real.fstatSync(descriptor, options) as fs.BigIntStats;
                  return options?.bigint && stats.isFile() ? derived(stats) : stats;
                };
              }
              if (key === 'fchmodSync') return () => { changes++; };
              return Reflect.get(real, key);
            }
          });
          const log: string[] = [];

          await staged(targetPath, { files, stage, log });

          assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes', String(stage));
          assert.deepStrictEqual(log, []);
          assert.deepStrictEqual(await fs.promises.readdir(folder), ['new.db']);
          // What the other program gave its file, for a new destination.
          if (stage) assert.strictEqual((await fs.promises.stat(targetPath)).mode & 0o777, 0o644 & ~process.umask());
        });
      }
    });
    it('saves where the filesystem gives what is made in a folder group bits of its own and keeps a mode it is given', ownDirectory, async () => {
      // As bindfs answers with --create-with-perms: a directory made 0700 comes out with the bits it gives
      // directories (`directory`, and `inside` for one made in the private directory), a file made 0600 with those
      // it gives files (`file`), and a mode given later is kept. bindfs is a FUSE filesystem; it is modelled here as an NFS volume, whose server decides as well, because on FUSE the copy is made in the folder itself (save_copy_in_folder.test.ts).
      // Where a directory can be made inside (Linux, through the directory's descriptor) and does not get the
      // directory's bits, those bits are taken off where the file made there has none. On a filesystem known to give
      // new directories nothing of its own, a directory with bits is refused.
      type Variant = {
        name: string; directory: bigint; inside?: bigint; file: bigint; probe?: true; another?: true; kernel?: true; refused?: true;
        // Taken off before the first byte.
        takenOff?: true;
        // What the directory shows once a mode is given to it, where not that mode; whether it keeps its set-group-ID bit.
        afterChmod?: bigint; losesSetGroup?: true; setGroup?: true;
        // What the entries it hands down answer: alike (default), not alike, no answer.
        handedDown?: 'differs' | 'none';
        // A file of another account's in it.
        anotherFile?: true;
      };
      const variants: Variant[] = [
        { name: 'g+rD', directory: 0o050n, file: 0o040n },
        { name: 'g+rwD', directory: 0o070n, file: 0o060n },
        { name: 'gd+rx', directory: 0o050n, file: 0n },
        { name: 'gd+rwx', directory: 0o070n, file: 0n },
        { name: 'od+rx', directory: 0o005n, file: 0n },
        // A directory made inside does not get the directory's bits, or answers as another account's: taken off.
        { name: 'nothing given, a directory with bits', directory: 0o055n, inside: 0n, file: 0n, probe: true, takenOff: true },
        { name: 'gd+rwx, made inside as another owner', directory: 0o070n, file: 0n, probe: true, another: true, takenOff: true },
        { name: 'nothing given, a set-group-ID directory with bits', directory: 0o055n, inside: 0n, file: 0n, probe: true, setGroup: true, takenOff: true },
        // Refused: the filesystem is one that gives a new directory nothing of its own (Linux: one of the kernel's,
        // here tmpfs; macOS: the system volume's kind); the file made in it has bits too; the bits stay; the
        // set-group-ID bit goes; what it hands down is not its folder's, or not known; something else is in it.
        { name: 'gd+rx, on a filesystem that gives new directories nothing', directory: 0o050n, file: 0n, kernel: true, refused: true },
        { name: 'g+rD, a directory with more bits than it gives', directory: 0o055n, inside: 0o050n, file: 0o040n, probe: true, refused: true },
        { name: 'nothing given, a directory with bits it keeps', directory: 0o055n, inside: 0n, file: 0n, probe: true, afterChmod: 0o055n, refused: true },
        { name: 'nothing given, a set-group-ID directory that loses the bit', directory: 0o055n, inside: 0n, file: 0n, probe: true, setGroup: true, losesSetGroup: true, refused: true },
        { name: 'nothing given, a directory with bits that hands down other entries', directory: 0o055n, inside: 0n, file: 0n, probe: true, handedDown: 'differs', refused: true },
        { name: 'nothing given, a directory with bits whose entries are not known', directory: 0o055n, inside: 0n, file: 0n, probe: true, handedDown: 'none', refused: true },
        { name: 'nothing given, a directory with bits and another file in it', directory: 0o055n, inside: 0n, file: 0n, probe: true, anotherFile: true, refused: true }
      ];
      const tools = accessEntryTools.use;
      try {
        for (const variant of variants) {
          const { name, directory: directoryBits, inside: insideBits = directoryBits, file: fileBits, probe, another: anotherOwner, kernel, refused } = variant;
          if (probe && !throughDescriptor) continue;
          // What the private directory hands down, compared with its folder's (Linux).
          if (process.platform === 'linux') accessEntryTools.use = {
            readsByDescriptor: true,
            read: () => undefined,
            write: () => false,
            handedDown: (fds) => (variant.handedDown === 'none' ? undefined : fds.map((_, at) => (variant.handedDown === 'differs' && at === 0 ? ['default:user:4242:rwx'] : [])))
          };
          for (const stage of [true, false]) {
            await withScratchDirectory(async (directory) => {
              const folder = await shared(directory, variant.setGroup ? 0o2777 : 0o777);
              const targetPath = path.join(folder, 'new.db');
              const adding = <T extends fs.BigIntStats>(stats: T, bits: bigint, owner = stats.uid, without = 0n): T => new Proxy(stats, {
                get(stat, key) {
                  if (key === 'mode') return (stat.mode | bits) & ~without;
                  if (key === 'uid') return owner;
                  const value = Reflect.get(stat, key);
                  return typeof value === 'function' ? value.bind(stat) : value;
                }
              });
              const isPrivate = (stats: fs.BigIntStats): boolean => stats.isDirectory() && (stats.mode & 0o777n) === 0o700n;
              // The private directory once a mode was given to it, and the mode the staged copy had then.
              let chmodded = false;
              let copyModeAtChmod: number | undefined;
              // The mode the staged copy has when the snapshot's first bytes reach it, and the private directory's then.
              let copyMode: number | undefined;
              let directoryModeAtFirstBytes: bigint | undefined;
              const copying = withCopyHandle((handle) => ({
                write: (async (...args: unknown[]) => {
                  if (copyMode === undefined) {
                    copyMode = (await handle.stat()).mode & 0o777;
                    directoryModeAtFirstBytes = files.lstatSync(path.join(folder, fs.readdirSync(folder).find((entry) => entry.startsWith('.new.db.sqlite-explorer-'))!), { bigint: true }).mode;
                  }
                  return (handle.write as (...given: unknown[]) => Promise<unknown>)(...args);
                }) as fs.promises.FileHandle['write']
              }));
              const files: typeof fs = new Proxy(copying, {
                get(real, key) {
                  if (key === 'lstatSync') {
                    return (file: fs.PathLike, options?: fs.StatSyncOptions) => {
                      const stats = real.lstatSync(file, options) as fs.BigIntStats;
                      const made = path.basename(String(file)).startsWith('.new.db.sqlite-explorer-') && path.dirname(String(file)) === fs.realpathSync(folder);
                      // A directory made inside it, as made.
                      const inside = stats.isDirectory() && (stats.mode & 0o777n) === 0o700n && path.basename(path.dirname(String(file))) !== path.basename(folder);
                      if (inside && options?.bigint) return adding(stats, insideBits, anotherOwner ? stats.uid + 1n : stats.uid);
                      if (made && options?.bigint) return chmodded ? adding(stats, variant.afterChmod ?? 0n, stats.uid, variant.losesSetGroup ? 0o2000n : 0n) : adding(stats, directoryBits);
                      return stats;
                    };
                  }
                  if (key === 'statfsSync') {
                    return (file: fs.PathLike, options?: fs.StatFsOptions) => {
                      const stats = real.statfsSync(file, options);
                      // macOS asks about '/' as well, which stays as it is.
                      if (String(file) === '/' || (kernel && process.platform === 'darwin')) return stats;
                      return { ...stats, type: kernel ? 0x01021994 : 0x6969 };
                    };
                  }
                  if (key === 'fstatSync') {
                    return (descriptor: number, options?: fs.StatOptions) => {
                      const stats = real.fstatSync(descriptor, options) as fs.BigIntStats;
                      // Linux reads the private directory through its descriptor as well.
                      if (options?.bigint && process.platform === 'linux' && isPrivate(stats)) {
                        return chmodded ? adding(stats, variant.afterChmod ?? 0n, stats.uid, variant.losesSetGroup ? 0o2000n : 0n) : adding(stats, directoryBits);
                      }
                      // Only as made: a mode given afterwards is the one read back.
                      return options?.bigint && stats.isFile() && (stats.mode & 0o777n) === 0o600n && fileBits !== 0n ? adding(stats, fileBits) : stats;
                    };
                  }
                  if (key === 'fchmodSync') {
                    return (descriptor: number, mode: number) => {
                      const stats = real.fstatSync(descriptor, { bigint: true });
                      if (process.platform === 'linux' && isPrivate(stats)) {
                        // Another account's file in it.
                        if (variant.anotherFile) fs.writeFileSync(path.join(fs.readlinkSync(`/proc/self/fd/${descriptor}`), 'other.db'), '');
                        assert.strictEqual(mode & 0o077, 0, name);
                        chmodded = true;
                        copyModeAtChmod = copyMode;
                      }
                      return real.fchmodSync(descriptor, mode);
                    };
                  }
                  return Reflect.get(real, key);
                }
              });
              const log: string[] = [];
              // An engine in this process writes its snapshot at the path it is given; the directory's mode then.
              let directoryModeAtEngine: bigint | undefined;
              const write = async (candidatePath: string): Promise<void> => {
                if (!stage && candidatePath.startsWith('/proc/self/fd/')) directoryModeAtEngine = files.fstatSync(Number(candidatePath.split('/')[4]), { bigint: true }).mode;
                await fs.promises.writeFile(candidatePath, 'new database bytes', { flag: 'wx', mode: 0o644 });
              };

              const failure = await staged(targetPath, { files, stage, log, write }).then(() => undefined, (error: unknown) => error);

              const label = `${name} ${stage ? 'staged' : 'in this process'}`;
              if (refused) {
                assert.match(failureOf(failure), /temporary directory was replaced/, label);
                assert.strictEqual(fs.existsSync(targetPath), false, label);
              } else {
                assert.strictEqual(failure, undefined, label);
                assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes', label);
                assert.deepStrictEqual(log, [], label);
                assert.deepStrictEqual(await fs.promises.readdir(folder), ['new.db'], label);
                // While it fills, no wider than the filesystem made it.
                if (stage) assert.strictEqual(copyMode! & ~(0o600 | Number(fileBits)), 0, `${label} ${copyMode?.toString(8)}`);
                assert.strictEqual(chmodded, variant.takenOff === true, label);
                if (variant.takenOff) {
                  // Owner-only before the snapshot's first byte, with the set-group-ID bit it had.
                  if (stage) {
                    assert.strictEqual(copyModeAtChmod, undefined, label);
                    assert.strictEqual(directoryModeAtFirstBytes! & 0o2077n, variant.setGroup && process.platform === 'linux' ? 0o2000n : 0n, label);
                  } else {
                    assert.strictEqual(directoryModeAtEngine! & 0o2077n, variant.setGroup && process.platform === 'linux' ? 0o2000n : 0n, label);
                  }
                }
              }
              assert.deepStrictEqual(stagesLeft(), [], label);
            });
          }
        }
      } finally {
        accessEntryTools.use = tools;
      }
    });

    it('gives the file it fills beside the destination no group or other read or write bits while it fills', ownDirectory, async () => {
      // As bindfs answers with --create-with-perms=od+rx: a directory made 0700 comes out with other r-x, a file made
      // 0600 as made, and a mode given later is kept. The file is opened whenever a mode given to it allows group or
      // other access, and, as a control, at its first bytes whatever its mode.
      for (const stage of [true, false]) {
        for (const existing of [false, true]) {
          for (const reader of stage ? ['where the mode lets it', 'at the first bytes'] as const : ['where the mode lets it'] as const) {
            await withScratchDirectory(async (directory) => {
              const folder = await shared(directory);
              const targetPath = path.join(folder, 'new.db');
              if (existing) await fs.promises.writeFile(targetPath, 'old database bytes', { mode: 0o600 });
              const opened: number[] = [];
              /** Opens the file open at `descriptor` by its name in the save's private directory. */
              const open = (descriptor: number): void => {
                const { dev, ino } = fs.fstatSync(descriptor);
                for (const entry of fs.readdirSync(folder).filter((name) => name.startsWith('.new.db.sqlite-explorer-'))) {
                  for (const name of fs.readdirSync(path.join(folder, entry))) {
                    const found = fs.lstatSync(path.join(folder, entry, name));
                    if (found.isFile() && found.dev === dev && found.ino === ino) opened.push(fs.openSync(path.join(folder, entry, name), 'r'));
                  }
                }
              };
              const others = <T extends fs.BigIntStats>(stats: T): T => new Proxy(stats, {
                get(stat, key) {
                  if (key === 'mode') return stat.mode | 0o005n;
                  const value = Reflect.get(stat, key);
                  return typeof value === 'function' ? value.bind(stat) : value;
                }
              });
              const copying = withCopyHandle((handle) => ({
                write: (async (...args: unknown[]) => {
                  if (reader === 'at the first bytes' && opened.length === 0) open(handle.fd);
                  return (handle.write as (...given: unknown[]) => Promise<unknown>)(...args);
                }) as fs.promises.FileHandle['write']
              }));
              const files = new Proxy(copying, {
                get(real, key) {
                  if (key === 'lstatSync') {
                    return (file: fs.PathLike, options?: fs.StatSyncOptions) => {
                      const stats = real.lstatSync(file, options) as fs.BigIntStats;
                      const made = path.basename(String(file)).startsWith('.new.db.sqlite-explorer-') && path.dirname(String(file)) === fs.realpathSync(folder);
                      // A directory made inside it, as made.
                      const inside = stats.isDirectory() && (stats.mode & 0o777n) === 0o700n && path.basename(path.dirname(String(file))) !== path.basename(folder);
                      return (made || inside) && options?.bigint ? others(stats) : stats;
                    };
                  }
                  if (key === 'statfsSync') {
                    return (file: fs.PathLike, options?: fs.StatFsOptions) => {
                      const stats = real.statfsSync(file, options);
                      // NFS: a FUSE volume has its copy made in the folder itself (save_copy_in_folder.test.ts).
                      return String(file) === '/' ? stats : { ...stats, type: 0x6969 };
                    };
                  }
                  if (key === 'fchmodSync') {
                    return (descriptor: number, mode: number) => {
                      real.fchmodSync(descriptor, mode);
                      if (reader === 'where the mode lets it' && (mode & 0o066) !== 0) open(descriptor);
                    };
                  }
                  return Reflect.get(real, key);
                }
              });
              const what = `${stage ? 'staged' : 'an engine in this process'}, ${existing ? 'existing' : 'new'}, ${reader}`;

              const failure = await staged(targetPath, { files, stage }).then(() => undefined, (error: unknown) => error);

              const read = opened.map((descriptor) => {
                try {
                  return fs.readFileSync(descriptor, 'utf8');
                } finally {
                  fs.closeSync(descriptor);
                }
              });
              assert.strictEqual(failure, undefined, what);
              assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes', what);
              if (reader === 'at the first bytes') assert.deepStrictEqual(read, ['new database bytes'], what);
              else assert.ok(read.every((text) => text === ''), `${what}: ${JSON.stringify(read)}`);
              assert.deepStrictEqual(stagesLeft(), []);
            });
          }
        }
      }
    });

    for (const stage of [true, false]) {
      it(`writes nothing into a private directory with another group than its folder's, where a new directory takes its folder's (${stage ? 'staged' : 'an engine in this process'})`, ownDirectory, async (t) => {
        // Linux takes a folder's group for a new directory on mounts with grpid, modelled here by what
        // /proc/self/mountinfo says; macOS's own volumes always do.
        for (const modelled of process.platform === 'linux' ? [false, true] : [false]) {
          for (const kind of ['not put', 'put, with the folder\'s group', 'put, with another group'] as const) {
            let noSecondGroup = false;
            await withScratchDirectory(async (directory) => {
              const folder = await shared(directory);
              const folderStats = await fs.promises.stat(folder, { bigint: true });
              const another = process.getgroups!().find((group) => BigInt(group) !== folderStats.gid);
              if (another === undefined) {
                noSecondGroup = true;
                return;
              }
              const targetPath = path.join(folder, 'new.db');
              const spare = path.join(directory, 'spare');
              await fs.promises.mkdir(spare, 0o700);
              await fs.promises.chown(spare, -1, kind === 'put, with another group' ? another : Number(folderStats.gid));
              const { files: swapped, put } = withSpareDirectory(folder, spare);
              const putting = kind === 'not put' ? fs : swapped;
              const dev = folderStats.dev;
              const device = `${((dev >> 8n) & 0xfffn) | ((dev >> 32n) & ~0xfffn)}:${(dev & 0xffn) | ((dev >> 12n) & ~0xffn)}`;
              const files = !modelled ? putting : new Proxy(putting, {
                get(given, key) {
                  if (key !== 'readFileSync') return Reflect.get(given, key);
                  return (file: fs.PathOrFileDescriptor, options?: unknown) => (file === '/proc/self/mountinfo'
                    ? `${fs.readFileSync(file, 'utf8')}9999 1 ${device} / ${folder} rw,relatime - ext4 /dev/modelled rw,grpid\n`
                    : (given.readFileSync as (...args: unknown[]) => unknown)(file, options));
                }
              });
              let engine = 0;
              const log: string[] = [];

              const failure = await staged(targetPath, {
                files,
                stage,
                log,
                write: async (given) => {
                  engine++;
                  await fs.promises.writeFile(given, 'new database bytes', { flag: 'wx', mode: 0o644 });
                }
              }).then(() => undefined, (error: unknown) => error);

              const label = `${kind}${modelled ? ', grpid' : ''}`;
              assert.strictEqual(put(), kind !== 'not put', label);
              if (kind === 'put, with another group' && (modelled || process.platform === 'darwin')) {
                assert.match(failureOf(failure), /temporary directory was replaced/, label);
                assert.strictEqual(fs.existsSync(targetPath), false, label);
                if (!stage && throughDescriptor) assert.strictEqual(engine, 0, label);
              } else {
                // Where the folder's group is not handed down, the directory's group gives nothing.
                assert.strictEqual(failure, undefined, label);
                assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes', label);
                const madeThere = path.join(folder, 'made-there');
                await fs.promises.writeFile(madeThere, '');
                assert.strictEqual((await fs.promises.stat(targetPath)).gid, (await fs.promises.stat(madeThere)).gid, label);
                await fs.promises.rm(madeThere);
                assert.deepStrictEqual(log, [], label);
              }
              assert.deepStrictEqual(stagesLeft(), []);
            });
            if (noSecondGroup) return t.skip('no second group for this account');
          }
        }
      });
    }

    it('compares what its directory hands down with what the destination\'s folder does before the snapshot holds anything', {
      skip: (!throughDescriptor && 'only Linux reaches the directory through a descriptor') || (process.geteuid?.() === 0 && 'root opens a folder this account may not read, so the save flushes it')
    }, async () => {
      const unread = /The access-control entries the save's temporary directory hands down could not be compared with its folder's/;
      try {
        // A folder this account may write in and not read: held by a descriptor that only names it.
        for (const [stage, folderMode] of [[true, 0o777], [false, 0o777], [true, 0o333], [false, 0o333]] as const) {
          for (const [answer, outcome] of [
            [[['default:user::rwx', 'default:user:65534:r-x', 'default:group::---', 'default:mask::r-x', 'default:other::---'], []], 'refused'],
            [[['default:user::rwx', 'default:group::r-x', 'default:other::r-x'], ['default:user::rwx', 'default:group::r-x', 'default:other::---']], 'refused'],
            [[['default:user::rwx', 'default:user:65534:r-x', 'default:group::r-x', 'default:mask::r-x', 'default:other::r-x'], ['default:user::rwx', 'default:user:65534:r-x', 'default:group::r-x', 'default:mask::r-x', 'default:other::r-x']], 'saved'],
            [[[], []], 'saved'],
            [undefined, 'saved, and said so'],
            ['no programs', 'saved']
          ] as const) {
            await withScratchDirectory(async (directory) => {
              const folder = await shared(directory, folderMode);
              const targetPath = path.join(folder, 'new.db');
              const asked: number[][] = [];
              accessEntryTools.use = answer === 'no programs' ? null : {
                readsByDescriptor: true,
                read: () => undefined,
                write: () => false,
                handedDown: (descriptors) => {
                  asked.push([...descriptors]);
                  return answer === undefined ? undefined : answer.map((entries) => [...entries]);
                }
              };
              let engine = 0;
              let copied = 0;
              const files = withCopyHandle((handle) => ({
                write: (async (...args: unknown[]) => {
                  copied++;
                  return (handle.write as (...given: unknown[]) => Promise<unknown>)(...args);
                }) as fs.promises.FileHandle['write']
              }));
              const log: string[] = [];

              const failure = await staged(targetPath, {
                files,
                stage,
                log,
                write: async (given) => {
                  engine++;
                  await fs.promises.writeFile(given, 'new database bytes', { flag: 'wx', mode: 0o644 });
                }
              }).then(() => undefined, (error: unknown) => error);

              const what = `${outcome} (${stage ? 'staged' : 'an engine in this process'}, ${folderMode.toString(8)})`;
              await fs.promises.chmod(folder, 0o777);
              // Asked once, with the directory and the destination's folder.
              assert.strictEqual(asked.length, answer === 'no programs' ? 0 : 1, what);
              if (asked.length) assert.strictEqual(asked[0].length, 2, what);
              if (outcome === 'refused') {
                assert.match(failureOf(failure), /temporary directory was replaced/, what);
                assert.strictEqual(fs.existsSync(targetPath), false, what);
                assert.strictEqual(copied, 0, what);
                assert.strictEqual(engine, stage ? 1 : 0, what);
                assert.deepStrictEqual(await fs.promises.readdir(folder), [], what);
              } else {
                assert.strictEqual(failure, undefined, what);
                assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes', what);
                assert.strictEqual((await fs.promises.stat(targetPath)).mode & 0o777, 0o644 & ~process.umask(), what);
                assert.deepStrictEqual(log.filter((message) => unread.test(message)).length, outcome === 'saved, and said so' ? 1 : 0, what);
                // A folder it cannot read cannot be flushed either, as before.
                assert.deepStrictEqual(log.filter((message) => !unread.test(message)), folderMode === 0o333 ? ['Database saved, but parent-directory durability is unavailable.'] : [], what);
                assert.deepStrictEqual(await fs.promises.readdir(folder), ['new.db'], what);
              }
              assert.deepStrictEqual(stagesLeft(), []);
            });
          }
        }
      } finally {
        accessEntryTools.use = null;
      }
    });

    it('gives a new file whose snapshot was written elsewhere the mode and entries a file the engine made in its folder gets', {
      skip: (process.platform !== 'linux' && 'Linux only') || (!['/usr/bin/setfacl', '/bin/setfacl'].some((at) => fs.existsSync(at)) && 'no setfacl here')
    }, async (t) => {
      const umask = process.umask(0o077);
      const getfacl = newFileModeTools.getfacl;
      t.after(() => { process.umask(umask); newFileModeTools.getfacl = getfacl; });
      const entries = (file: string): string => childProcess.execFileSync('getfacl', ['-c', '-p', '-n', '-E', '--', file], { encoding: 'utf8' });
      // What the folder hands down, and whether getfacl is there to read it (the bundled runtime reads it otherwise),
      // in a folder other accounts can rename in and in one of this account's on a volume that keeps rights of its own:
      // both stage the snapshot in the temporary folder.
      for (const kind of ['shared', 'kept elsewhere', 'a FUSE program decides'] as const) for (const [handed, reader] of [[undefined, 'getfacl'], ['u::rwx,u:65534:r-x,g::r-x,m::r-x,o::r-x', 'getfacl'], ['u::rwx,u:65534:r-x,g::r-x,m::r-x,o::r-x', 'the runtime']] as const) {
        // SQLITE_EXPLORER_TEST_LOCK_RUNTIME=0 leaves no runtime to read with (helpers/lock-runtime.ts).
        if (reader === 'the runtime' && runtimeWriteLock.binary === null) continue;
        await withScratchDirectory(async (directory) => {
          const folder = kind === 'shared' ? await shared(directory) : path.join(directory, 'folder');
          if (kind !== 'shared') await fs.promises.mkdir(folder, { mode: 0o755 });
          if (handed) childProcess.execFileSync('setfacl', ['-d', '-m', handed, folder]);
          newFileModeTools.getfacl = reader === 'getfacl' ? getfacl : ['/nonexistent/getfacl'];
          const targetPath = path.join(folder, 'new.db');
          const real = fs.realpathSync(folder);
          // NFS or FUSE, by its statfs number, for the folder however it is reached.
          const held = (file: fs.PathLike) => String(file) === real || (fs.existsSync(String(file)) && fs.realpathSync(String(file)) === real);
          const files = kind === 'shared' ? fs : new Proxy(fs, {
            get(realFs, key) {
              if (key !== 'statfsSync') return Reflect.get(realFs, key);
              return (file: fs.PathLike, options?: fs.StatFsOptions) => {
                const stats = realFs.statfsSync(file, options);
                const type = kind === 'kept elsewhere' ? 0x6969 : 0x65735546;
                return held(file) ? { ...stats, type: options?.bigint ? BigInt(type) : type } : stats;
              };
            }
          });
          const log: string[] = [];

          const { candidatePath } = await staged(targetPath, { files, stage: true, log });

          newFileModeTools.getfacl = getfacl;
          const madeThere = path.join(folder, 'made-there');
          await fs.promises.writeFile(madeThere, '', { flag: 'wx', mode: 0o644 });
          const what = `${kind}, ${handed ? 'handed down' : 'nothing handed down'}, read by ${reader}`;
          assert.strictEqual(underTemporaryFolder(candidatePath), true, `${what}: ${candidatePath}`);
          assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes', what);
          if (kind === 'kept elsewhere' && !throughDescriptor) {
            // Where a server or a program behind the mount may apply the umask, and no file can be made in the
            // private directory through a descriptor to see what it gives: never wider than the snapshot was made.
            // On FUSE the copy is made in the folder itself, where what a file made there gets is seen.
            assert.strictEqual(fs.statSync(targetPath).mode & 0o777, 0o600, what);
          } else {
            // Where it is the kernel's, or what a file made in the private directory got shows what the server gives.
            assert.strictEqual(fs.statSync(targetPath).mode & 0o777, fs.statSync(madeThere).mode & 0o777, what);
            assert.strictEqual(fs.statSync(targetPath).mode & 0o777, handed ? 0o644 : 0o600, what);
            assert.strictEqual(entries(targetPath).replace(/made-there|new\.db/g, ''), entries(madeThere).replace(/made-there|new\.db/g, ''), what);
          }
          assert.deepStrictEqual(log, [], what);
        });
      }
    });

    it('compares with no folder but the one the destination\'s path resolved to', {
      skip: !throughDescriptor && 'only Linux reaches the directory through a descriptor'
    }, async () => {
      try {
        for (const stage of [true, false]) {
          await withScratchDirectory(async (directory) => {
            const folder = await shared(directory);
            const targetPath = path.join(folder, 'new.db');
            const elsewhere = path.join(directory, 'elsewhere');
            await fs.promises.mkdir(elsewhere);
            let asked = 0;
            accessEntryTools.use = { readsByDescriptor: true, read: () => undefined, write: () => false, handedDown: () => { asked++; return [[], []]; } };
            // The folder the save holds open is another one than its path resolved to.
            const files = withCall('promises', (real) => new Proxy(real.promises, {
              get(promises, name) {
                if (name !== 'open') return Reflect.get(promises, name);
                return (file: fs.PathLike, ...rest: unknown[]) => (promises.open as (...given: unknown[]) => Promise<fs.promises.FileHandle>)(
                  String(file) === fs.realpathSync(folder) ? elsewhere : file, ...rest);
              }
            }));
            let engine = 0;

            const failure = await staged(targetPath, {
              files,
              stage,
              write: async (given) => {
                engine++;
                await fs.promises.writeFile(given, 'new database bytes', { flag: 'wx', mode: 0o644 });
              }
            }).then(() => undefined, (error: unknown) => error);

            assert.match(failureOf(failure), /Database save target changed during the save/);
            assert.strictEqual(asked, 0);
            assert.strictEqual(engine, stage ? 1 : 0);
            assert.strictEqual(fs.existsSync(targetPath), false);
            assert.deepStrictEqual(await fs.promises.readdir(folder), []);
            assert.deepStrictEqual(stagesLeft(), []);
          });
        }
      } finally {
        accessEntryTools.use = null;
      }
    });

    it('says so where the umask of a new file cannot be read, and gives it the owner\'s read and write only (macOS)', {
      skip: process.platform !== 'darwin' && 'the new file gets its mode after its entries on macOS'
    }, async () => {
      const shell = newFileModeTools.shell;
      try {
        for (const [arm, program] of [['read', shell], ['not read', '/nonexistent/sh']] as const) {
          for (const stage of [true, false]) {
            await withScratchDirectory(async (directory) => {
              const folder = await shared(directory, 0o755);
              const targetPath = path.join(folder, 'new.db');
              // The system's own programs, which take the entries off the save's own directory.
              accessEntryTools.use = undefined;
              newFileModeTools.shell = program;
              // No file is made in the temporary folder to read the umask from either.
              const files = withCall('mkdtempSync', (real) => (prefix: string, ...rest: unknown[]) => {
                if (path.basename(prefix).startsWith('sqlite-explorer-mode-')) throw Object.assign(new Error('EROFS: read-only file system'), { code: 'EROFS' });
                return (real.mkdtempSync as (...given: unknown[]) => string)(prefix, ...rest);
              });
              const log: string[] = [];

              // Into the empty file made for it where the directory's entries were taken off.
              await staged(targetPath, { files, stage, log, write: (given) => fs.promises.writeFile(given, 'new database bytes') });

              const what = `${arm} (${stage ? 'staged' : 'an engine in this process'})`;
              assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes', what);
              assert.strictEqual((await fs.promises.stat(targetPath)).mode & 0o777, arm === 'read' ? (stage ? 0o644 : 0o666) & ~process.umask() : 0o600, what);
              assert.deepStrictEqual(log, arm === 'read' ? [] : ['The umask could not be read, so the new file can be read and written by its owner only:'], what);
              assert.deepStrictEqual(stagesLeft(), []);
            });
          }
        }
      } finally {
        newFileModeTools.shell = shell;
        accessEntryTools.use = null;
      }
    });

    it('refuses when other accounts can rename in the temporary folder as well, also behind a link', { skip: NO_FILE_SYMLINKS || ownDirectory.skip }, async () => {
      await withScratchDirectory(async (directory) => {
        const folder = await shared(directory);
        const targetPath = path.join(folder, 'database.db');
        await fs.promises.writeFile(targetPath, 'old database bytes');
        // A folder of this account's own, inside one everyone can rename in.
        const open = path.join(directory, 'open');
        await fs.promises.mkdir(open);
        await fs.promises.chmod(open, 0o777);
        const inner = path.join(open, 'inner');
        await fs.promises.mkdir(inner, { mode: 0o700 });
        const link = path.join(directory, 'temporary-link');
        await fs.promises.symlink(inner, link);
        for (const temporary of [inner, link]) {
          let wrote = false;
          process.env.TMPDIR = temporary;
          await assert.rejects(
            staged(targetPath, { write: async () => { wrote = true; } }),
            /Other accounts may be able to rename what is in '.*shared', which the destination is in or under, and in '.*open', which the temporary folder '.*inner' is or is under, so the save cannot keep the database from them\. Set TMPDIR to a folder that no other account can write, under folders none can write\. On Linux a folder only its own group can write is told from a shared one by getfacl, which must be installed for that\./,
            temporary
          );
          assert.strictEqual(wrote, false);
        }
        assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'old database bytes');
        assert.deepStrictEqual(await fs.promises.readdir(inner), []);
      });
    });

    it('stages in a folder of this account\'s own that other accounts cannot fill where the temporary folder is open to others or on a volume that keeps rights elsewhere', async (t) => {
      t.after(() => { stagingFolders.storage = undefined; });
      for (const shape of ['the temporary folder on such a volume, the runtime folder with room', 'the temporary folder open to others, the storage with room',
        'the temporary folder on such a volume, no folder of its own'] as const) {
        await withScratchDirectory(async (directory) => {
          delete process.env.XDG_RUNTIME_DIR;
          stagingFolders.storage = undefined;
          const folder = await shared(directory);
          const targetPath = path.join(folder, 'database.db');
          await fs.promises.writeFile(targetPath, 'old database bytes', { mode: 0o600 });
          // Beside the temporary folder, not in it: a folder under it is on its volume.
          const own = fs.realpathSync(fs.mkdtempSync(path.join(path.dirname(ownTemporary), 'sqlite-explorer-own-')));
          t.after(() => fs.rmSync(own, { recursive: true, force: true }));
          if (shape.includes('runtime folder')) process.env.XDG_RUNTIME_DIR = own;
          if (shape.includes('storage')) stagingFolders.storage = path.join(own, 'storage', 'save-copies');
          let temporary = ownTemporary;
          if (shape.includes('open to others')) {
            temporary = path.join(directory, 'open-temporary');
            await fs.promises.mkdir(temporary);
            await fs.promises.chmod(temporary, 0o777);
            process.env.TMPDIR = temporary;
          }
          const files = new Proxy(fs, {
            get(realFs, key) {
              if (key !== 'statfsSync') return Reflect.get(realFs, key);
              return (file: fs.PathLike, options?: fs.StatFsOptions) => {
                const stats = realFs.statfsSync(file, options);
                // NFS by its statfs number on Linux; on macOS a kind the system does not mark local.
                return shape.includes('on such a volume') && String(file) === ownTemporary ? { ...stats, type: 0x6969 } : stats;
              };
            }
          });
          const kindOf = volumeKinds.of;
          volumeKinds.of = () => ({ kind: 'nfs', local: false });
          try {
            const { candidatePath } = await staged(targetPath, { files });
            const place = path.dirname(path.dirname(candidatePath));
            if (shape.endsWith('no folder of its own')) assert.strictEqual(place, ownTemporary, shape);
            else assert.strictEqual(fs.realpathSync(place), fs.realpathSync(shape.includes('storage') ? stagingFolders.storage! : own), shape);
          } finally {
            volumeKinds.of = kindOf;
          }
          assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes', shape);
          assert.deepStrictEqual(await fs.promises.readdir(folder), ['database.db'], shape);
          process.env.TMPDIR = ownTemporary;
        });
      }
    });

    it('names the temporary folder when it cannot be used, and when it has no room', async () => {
      await withScratchDirectory(async (directory) => {
        const folder = await shared(directory);
        const targetPath = path.join(folder, 'database.db');
        await fs.promises.writeFile(targetPath, 'old database bytes');

        process.env.TMPDIR = path.join(directory, 'missing');
        await assert.rejects(staged(targetPath), /The temporary folder '.*missing' cannot be used: ENOENT/);

        process.env.TMPDIR = ownTemporary;
        // A quota answers "disk I/O error", not "full": whatever the engine reports, the folder is named.
        for (const text of ['database or disk is full', 'disk I/O error']) {
          await assert.rejects(
            staged(targetPath, { write: async () => { throw new Error(text); } }),
            new RegExp(`^Error: ${text} \\(the snapshot is written in '.*sqlite-explorer-save-.*' first\\)$`)
          );
        }
        // The engine's own error is left as it was: an engine may keep one and throw it again.
        const kept = Object.assign(new Error('the file changed on disk'), { code: 'KEPT' });
        for (let again = 0; again < 2; again++) {
          const failure = await staged(targetPath, { write: async () => { throw kept; } }).then(() => undefined, (error: unknown) => error) as Error & { code?: string };
          assert.match(failure.message, /^the file changed on disk \(the snapshot is written in '[^']*' first\)$/);
          assert.strictEqual(failure.cause, kept);
          assert.strictEqual(failure.code, 'KEPT');
          assert.strictEqual(kept.message, 'the file changed on disk');
        }
        assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'old database bytes');
        assert.deepStrictEqual(await fs.promises.readdir(folder), ['database.db']);
        assert.deepStrictEqual(stagesLeft(), []);
      });
    });

    for (const stage of [true, false]) {
      it(`stages its snapshot where the destination's volume keeps permissions the folder rule cannot read, and writes it beside the destination where the temporary folder cannot take it (${stage ? 'staged' : 'an engine in this process'})`, async (t) => {
        const kindOf = volumeKinds.of;
        t.after(() => { volumeKinds.of = kindOf; });
        // An engine in this process on Linux is handed a path through a descriptor, which needs no temporary folder.
        const throughDirectory = !stage && throughDescriptor;
        const runtimeFolder = process.env.XDG_RUNTIME_DIR;
        t.after(() => { stagingFolders.storage = undefined; if (runtimeFolder === undefined) delete process.env.XDG_RUNTIME_DIR; else process.env.XDG_RUNTIME_DIR = runtimeFolder; });
        for (const volume of ['as it is', 'kept elsewhere', 'kept elsewhere, the temporary folder open to others', 'kept elsewhere, the temporary folder full',
          'kept elsewhere, the temporary folder full, the runtime folder with room', 'kept elsewhere, the temporary folder open to others, the storage with room',
          'kept elsewhere, the temporary folder full, the runtime folder and the storage open to others'] as const) {
          await withScratchDirectory(async (directory) => {
            // Folders of this account's own besides the temporary folder: none, unless the arm names them.
            delete process.env.XDG_RUNTIME_DIR;
            stagingFolders.storage = undefined;
            const own = path.join(directory, 'own');
            if (volume.includes('runtime folder')) {
              await fs.promises.mkdir(own, { mode: 0o700 });
              process.env.XDG_RUNTIME_DIR = own;
            }
            if (volume.includes('storage')) stagingFolders.storage = path.join(own, 'storage', 'save-copies');
            if (volume.endsWith('open to others')) {
              await fs.promises.mkdir(path.join(own, 'storage', 'save-copies'), { recursive: true });
              await fs.promises.chmod(own, 0o777);
            }
            // A folder only this account can change, by its owner and mode.
            const folder = path.join(directory, 'private');
            await fs.promises.mkdir(folder);
            await fs.promises.chmod(folder, 0o755);
            const real = fs.realpathSync(folder);
            const targetPath = path.join(folder, 'database.db');
            await fs.promises.writeFile(targetPath, 'old database bytes', { mode: 0o600 });
            if (volume.includes('temporary folder open to others')) {
              const open = path.join(directory, 'open-temporary');
              await fs.promises.mkdir(open);
              await fs.promises.chmod(open, 0o777);
              process.env.TMPDIR = open;
            }
            const elsewhere = volume !== 'as it is';
            let asked = 0;
            // As such a volume answers: NFS by its statfs number on Linux; on macOS a kind of its own that the system does not mark local.
            volumeKinds.of = () => { asked++; return elsewhere ? { kind: 'nfs', local: false } : { kind: 'apfs', local: true }; };
            const files = new Proxy(fs, {
              get(realFs, key) {
                if (key !== 'statfsSync') return Reflect.get(realFs, key);
                return (file: fs.PathLike, options?: fs.StatFsOptions) => {
                  const stats = realFs.statfsSync(file, options);
                  if (elsewhere && String(file) === real) return { ...stats, type: 0x6969 };
                  if (volume.includes('full') && String(file) === fs.realpathSync(os.tmpdir())) return { ...stats, bavail: options?.bigint ? 0n : 0 };
                  return stats;
                };
              }
            });
            const log: string[] = [];

            const { candidatePath } = await staged(targetPath, { files, stage, log });

            assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes', volume);
            assert.deepStrictEqual(await fs.promises.readdir(folder), ['database.db'], volume);
            assert.deepStrictEqual(stagesLeft(), [], volume);
            const beside = log.filter((message) => /keeps permissions the save cannot read/.test(message));
            if (volume === 'as it is') {
              assert.strictEqual(fs.realpathSync(path.dirname(path.dirname(candidatePath))), real, `${volume}: ${candidatePath}`);
              assert.deepStrictEqual(beside, [], volume);
              // A volume of the system's own kind is not asked about.
              if (process.platform === 'darwin') assert.strictEqual(asked, 0, volume);
            } else if (throughDirectory) {
              assert.match(candidatePath, /^\/proc\/self\/fd\/\d+\//, volume);
              assert.deepStrictEqual(beside, [], volume);
            } else if (volume === 'kept elsewhere') {
              assert.strictEqual(underTemporaryFolder(candidatePath), true, `${volume}: ${candidatePath}`);
              assert.deepStrictEqual(beside, [], volume);
            } else if (volume.endsWith('with room')) {
              // Staged in the folder of this account's own that the arm names, and nothing said.
              const place = volume.endsWith('the storage with room') ? path.join(own, 'storage', 'save-copies') : own;
              assert.strictEqual(fs.realpathSync(path.dirname(path.dirname(candidatePath))), fs.realpathSync(place), `${volume}: ${candidatePath}`);
              assert.deepStrictEqual(beside, [], volume);
              assert.deepStrictEqual(await fs.promises.readdir(place), [], volume);
            } else {
              assert.strictEqual(fs.realpathSync(path.dirname(path.dirname(candidatePath))), real, `${volume}: ${candidatePath}`);
              assert.strictEqual(beside.length, 1, `${volume}: ${JSON.stringify(log)}`);
            }
            process.env.TMPDIR = ownTemporary;
          });
        }
      });
    }

    it('copies the image an engine in this process hands over where its snapshot would be staged, and has nothing written by name, whatever folder could take a copy', { skip: throughDescriptor && 'an engine in this process is handed a path through a descriptor there' }, async (t) => {
      const kindOf = volumeKinds.of;
      const runtimeFolder = process.env.XDG_RUNTIME_DIR;
      t.after(() => { volumeKinds.of = kindOf; stagingFolders.storage = undefined; if (runtimeFolder === undefined) delete process.env.XDG_RUNTIME_DIR; else process.env.XDG_RUNTIME_DIR = runtimeFolder; });
      const image = Buffer.concat([Buffer.from('new database bytes '), Buffer.alloc(3 * 1024 * 1024 + 17, 0x41)]);
      for (const shape of ['a volume that keeps rights elsewhere, no folder of this account\'s with room', 'a volume that keeps rights elsewhere, the temporary folder with room',
        'a folder other accounts can rename in, the temporary folder open to others', 'a folder other accounts can rename in, a new database'] as const) {
        await withScratchDirectory(async (directory) => {
          delete process.env.XDG_RUNTIME_DIR;
          stagingFolders.storage = undefined;
          const keptElsewhere = shape.startsWith('a volume');
          const folder = keptElsewhere ? path.join(directory, 'private') : await shared(directory);
          if (keptElsewhere) {
            await fs.promises.mkdir(folder);
            await fs.promises.chmod(folder, 0o755);
          }
          const real = fs.realpathSync(folder);
          const targetPath = path.join(folder, 'database.db');
          const isNew = shape.endsWith('a new database');
          if (!isNew) await fs.promises.writeFile(targetPath, 'old database bytes', { mode: 0o600 });
          if (shape.endsWith('open to others')) {
            const open = path.join(directory, 'open-temporary');
            await fs.promises.mkdir(open);
            await fs.promises.chmod(open, 0o777);
            process.env.TMPDIR = open;
          }
          volumeKinds.of = () => (keptElsewhere ? { kind: 'nfs', local: false } : { kind: 'apfs', local: true });
          const files = new Proxy(fs, {
            get(realFs, key) {
              if (key !== 'statfsSync') return Reflect.get(realFs, key);
              return (file: fs.PathLike, options?: fs.StatFsOptions) => {
                const stats = realFs.statfsSync(file, options);
                if (keptElsewhere && String(file) === real) return { ...stats, type: 0x6969 };
                if (shape.endsWith('no folder of this account\'s with room') && String(file) === fs.realpathSync(os.tmpdir())) return { ...stats, bavail: options?.bigint ? 0n : 0 };
                return stats;
              };
            }
          });
          const log: string[] = [];

          const { candidatePath } = await staged(targetPath, { files, stage: false, log, image });

          // The engine was never asked to write: no file of the snapshot was made by name anywhere.
          assert.strictEqual(candidatePath, '', shape);
          assert.deepStrictEqual(await fs.promises.readFile(targetPath), image, shape);
          assert.deepStrictEqual(await fs.promises.readdir(folder), ['database.db'], shape);
          assert.deepStrictEqual(stagesLeft(), [], shape);
          assert.deepStrictEqual(log.filter((message) => /beside the destination|cannot keep the database/.test(message)), [], shape);
          // A new database gets the mode the engine's own file would have had.
          if (isNew) assert.strictEqual((await fs.promises.stat(targetPath)).mode & 0o777, 0o666 & ~process.umask(), shape);
          process.env.TMPDIR = ownTemporary;
        });
      }
    });

    it('removes what a save stopped half way left in the extension\'s storage once it has not changed for a day, before a save stages its snapshot there, and never what a save still has', async (t) => {
      const kindOf = volumeKinds.of;
      const runtimeFolder = process.env.XDG_RUNTIME_DIR;
      t.after(() => { volumeKinds.of = kindOf; stagingFolders.storage = undefined; if (runtimeFolder === undefined) delete process.env.XDG_RUNTIME_DIR; else process.env.XDG_RUNTIME_DIR = runtimeFolder; });
      delete process.env.XDG_RUNTIME_DIR;
      // A volume that keeps rights elsewhere, as the test above has it, and a temporary folder that is full: the storage takes the snapshot.
      volumeKinds.of = () => ({ kind: 'nfs', local: false });
      await withScratchDirectory(async (directory) => {
        const storage = path.join(directory, 'own', 'storage', 'save-copies');
        await fs.promises.mkdir(storage, { recursive: true, mode: 0o700 });
        stagingFolders.storage = storage;
        const now = new Date();
        const twoDaysAgo = new Date(now.getTime() - 2 * 86_400_000);
        /** A directory as a save leaves it: its snapshot last changed at `snapshot`, the directory itself at `itself`. */
        const leftover = async (name: string, snapshot: Date, itself = snapshot): Promise<void> => {
          const at = path.join(storage, name);
          await fs.promises.mkdir(at, { mode: 0o700 });
          await fs.promises.writeFile(path.join(at, 'snapshot.db'), 'left');
          await fs.promises.utimes(path.join(at, 'snapshot.db'), snapshot, snapshot);
          await fs.promises.utimes(at, itself, itself);
        };
        await leftover('sqlite-explorer-save-oldOne', twoDaysAgo);
        await leftover('sqlite-explorer-save-fresh1', now);
        // An old directory whose snapshot is still being written.
        await leftover('sqlite-explorer-save-oldDir', now, twoDaysAgo);
        // Not a name a save gives its directory.
        await leftover('sqlite-explorer-save-by-hand', twoDaysAgo);
        // A link under such a name, to an old directory elsewhere: not followed.
        const elsewhere = path.join(directory, 'elsewhere');
        await fs.promises.mkdir(elsewhere);
        await fs.promises.writeFile(path.join(elsewhere, 'kept'), 'kept');
        await fs.promises.utimes(path.join(elsewhere, 'kept'), twoDaysAgo, twoDaysAgo);
        await fs.promises.utimes(elsewhere, twoDaysAgo, twoDaysAgo);
        await fs.promises.symlink(elsewhere, path.join(storage, 'sqlite-explorer-save-linked'));
        await fs.promises.lutimes(path.join(storage, 'sqlite-explorer-save-linked'), twoDaysAgo, twoDaysAgo);

        const folder = path.join(directory, 'private');
        await fs.promises.mkdir(folder);
        await fs.promises.chmod(folder, 0o755);
        const real = fs.realpathSync(folder);
        const files = new Proxy(fs, {
          get(realFs, key) {
            if (key !== 'statfsSync') return Reflect.get(realFs, key);
            return (file: fs.PathLike, options?: fs.StatFsOptions) => {
              const stats = realFs.statfsSync(file, options);
              if (String(file) === real) return { ...stats, type: 0x6969 };
              if (String(file) === fs.realpathSync(os.tmpdir())) return { ...stats, bavail: options?.bigint ? 0n : 0 };
              return stats;
            };
          }
        });
        const first = path.join(folder, 'first.db');
        const second = path.join(folder, 'second.db');
        for (const file of [first, second]) await fs.promises.writeFile(file, 'old database bytes', { mode: 0o600 });
        const log: string[] = [];
        let firstStage = '';
        let duringFirst: string[] = [];
        // The second save runs while the first has its snapshot written, in a directory that by then looks two days old.
        const { candidatePath } = await staged(first, {
          files,
          log,
          write: async (given) => {
            await fs.promises.writeFile(given, 'new database bytes', { flag: 'wx', mode: 0o644 });
            firstStage = path.dirname(given);
            await fs.promises.utimes(given, twoDaysAgo, twoDaysAgo);
            await fs.promises.utimes(firstStage, twoDaysAgo, twoDaysAgo);
            await staged(second, { files, log });
            duringFirst = fs.readdirSync(storage).sort();
          }
        });

        assert.strictEqual(fs.realpathSync(path.dirname(firstStage)), fs.realpathSync(storage), candidatePath);
        for (const file of [first, second]) assert.strictEqual(await fs.promises.readFile(file, 'utf8'), 'new database bytes', file);
        const left = ['sqlite-explorer-save-by-hand', 'sqlite-explorer-save-fresh1', 'sqlite-explorer-save-linked', 'sqlite-explorer-save-oldDir'];
        assert.deepStrictEqual(duringFirst, [...left, path.basename(firstStage)].sort());
        assert.deepStrictEqual(fs.readdirSync(storage).sort(), left);
        assert.deepStrictEqual(fs.readdirSync(elsewhere), ['kept']);
        assert.deepStrictEqual(log, []);
      });
    });

    it('removes what saves stopped half way left in the temporary and the runtime folders once it is a day old, and never what a process that still runs made', async (t) => {
      const kindOf = volumeKinds.of;
      t.after(() => { volumeKinds.of = kindOf; });
      volumeKinds.of = () => ({ kind: 'nfs', local: false });
      await withScratchDirectory(async (directory) => {
        // This test's own temporary folder, and a runtime folder, which the hooks above put back.
        const temporary = ownTemporary;
        const runtime = path.join(directory, 'runtime');
        await fs.promises.mkdir(runtime, { mode: 0o700 });
        process.env.XDG_RUNTIME_DIR = runtime;
        const now = new Date();
        const twoDaysAgo = new Date(now.getTime() - 2 * 86_400_000);
        // A process that has ended, and one that runs.
        const ended = childProcess.spawnSync(process.execPath, ['-e', '0']).pid;
        const runs = process.ppid;
        const leftover = async (place: string, name: string, when: Date): Promise<void> => {
          const at = path.join(place, name);
          await fs.promises.mkdir(at, { mode: 0o700 });
          await fs.promises.writeFile(path.join(at, 'snapshot.db'), 'left');
          await fs.promises.utimes(path.join(at, 'snapshot.db'), when, when);
          await fs.promises.utimes(at, when, when);
        };
        for (const place of [temporary, runtime]) {
          await leftover(place, 'sqlite-explorer-save-oldOne', twoDaysAgo);
          await leftover(place, `sqlite-explorer-save-${ended}-endedA`, twoDaysAgo);
          await leftover(place, `sqlite-explorer-save-${ended}-fresh1`, now);
          await leftover(place, `sqlite-explorer-save-${runs}-paused`, twoDaysAgo);
          await leftover(place, `sqlite-explorer-save-${process.pid}-mine01`, twoDaysAgo);
        }
        const folder = path.join(directory, 'private');
        await fs.promises.mkdir(folder);
        await fs.promises.chmod(folder, 0o755);
        const real = fs.realpathSync(folder);
        // The destination's volume keeps rights elsewhere, and the temporary folder is full: the runtime folder takes the snapshot.
        const files = new Proxy(fs, {
          get(realFs, key) {
            if (key !== 'statfsSync') return Reflect.get(realFs, key);
            return (file: fs.PathLike, options?: fs.StatFsOptions) => {
              const stats = realFs.statfsSync(file, options);
              if (String(file) === real) return { ...stats, type: 0x6969 };
              if (String(file) === fs.realpathSync(temporary)) return { ...stats, bavail: options?.bigint ? 0n : 0 };
              return stats;
            };
          }
        });
        const target = path.join(folder, 'first.db');
        await fs.promises.writeFile(target, 'old database bytes', { mode: 0o600 });
        const log: string[] = [];

        const { candidatePath } = await staged(target, { files, log });

        assert.strictEqual(fs.realpathSync(path.dirname(path.dirname(candidatePath))), fs.realpathSync(runtime), candidatePath);
        assert.strictEqual(await fs.promises.readFile(target, 'utf8'), 'new database bytes');
        const left = [`sqlite-explorer-save-${ended}-fresh1`, `sqlite-explorer-save-${process.pid}-mine01`, `sqlite-explorer-save-${runs}-paused`].sort();
        for (const place of [temporary, runtime]) assert.deepStrictEqual(fs.readdirSync(place).filter((name) => name.startsWith('sqlite-explorer-save-')).sort(), left, place);
        assert.deepStrictEqual(log, []);
      });
    });

    it('leaves what is in a temporary folder other accounts can add names to, whatever its name and age', async (t) => {
      const kindOf = volumeKinds.of;
      t.after(() => { volumeKinds.of = kindOf; });
      volumeKinds.of = () => ({ kind: 'nfs', local: false });
      await withScratchDirectory(async (directory) => {
        // A temporary folder every account may add names to, as /tmp; the hooks above put TMPDIR back.
        const shared = path.join(directory, 'shared');
        await fs.promises.mkdir(shared);
        await fs.promises.chmod(shared, 0o1777);
        process.env.TMPDIR = shared;
        const runtime = path.join(directory, 'runtime');
        await fs.promises.mkdir(runtime, { mode: 0o700 });
        process.env.XDG_RUNTIME_DIR = runtime;
        const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000);
        const ended = childProcess.spawnSync(process.execPath, ['-e', '0']).pid;
        // A directory of this account's, with one of its own in it, under the names a save gives its stage.
        const moved = async (name: string): Promise<void> => {
          const at = path.join(shared, name);
          await fs.promises.mkdir(path.join(at, 'inside'), { recursive: true, mode: 0o755 });
          await fs.promises.writeFile(path.join(at, 'inside', 'notes.txt'), 'notes');
          for (const each of [path.join(at, 'inside', 'notes.txt'), path.join(at, 'inside'), at]) await fs.promises.utimes(each, twoDaysAgo, twoDaysAgo);
        };
        await moved('sqlite-explorer-save-oldOne');
        await moved(`sqlite-explorer-save-${ended}-endedA`);
        const folder = path.join(directory, 'private');
        await fs.promises.mkdir(folder);
        await fs.promises.chmod(folder, 0o755);
        const real = fs.realpathSync(folder);
        const files = new Proxy(fs, {
          get(realFs, key) {
            if (key !== 'statfsSync') return Reflect.get(realFs, key);
            return (file: fs.PathLike, options?: fs.StatFsOptions) => {
              const stats = realFs.statfsSync(file, options);
              return String(file) === real ? { ...stats, type: 0x6969 } : stats;
            };
          }
        });
        const target = path.join(folder, 'first.db');
        await fs.promises.writeFile(target, 'old database bytes', { mode: 0o600 });

        await staged(target, { files });

        assert.strictEqual(await fs.promises.readFile(target, 'utf8'), 'new database bytes');
        for (const name of ['sqlite-explorer-save-oldOne', `sqlite-explorer-save-${ended}-endedA`]) {
          assert.strictEqual(await fs.promises.readFile(path.join(shared, name, 'inside', 'notes.txt'), 'utf8'), 'notes', name);
        }
      });
    });

    it('says which directory remains when the one in the temporary folder cannot be removed after a save', async () => {
      await withScratchDirectory(async (directory) => {
        const folder = await shared(directory);
        const targetPath = path.join(folder, 'database.db');
        await fs.promises.writeFile(targetPath, 'old database bytes');
        const busy = Object.assign(new Error('EBUSY: resource busy or locked, rm'), { code: 'EBUSY' });
        const files = withCall('rmSync', (real) => (file: fs.PathLike, options?: fs.RmOptions) => {
          if (path.dirname(String(file)) === ownTemporary) throw busy;
          return real.rmSync(file, options);
        });
        const log: string[] = [];

        await staged(targetPath, { files, log });

        assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes');
        const left = stagesLeft();
        assert.strictEqual(left.length, 1);
        assert.deepStrictEqual(log.filter((message) => /remains/.test(message)), [`Database saved, but its temporary directory remains: ${path.join(ownTemporary, left[0])}`]);
        // The other one, beside the destination, is removed all the same.
        assert.deepStrictEqual(await fs.promises.readdir(folder), ['database.db']);
      });
    });

    it('makes its file through a descriptor of its directory on Linux, and has a helper process make it elsewhere', async (t) => {
      await withScratchDirectory(async (directory) => {
        const folder = await shared(directory);
        const targetPath = path.join(folder, 'new.db');
        const opened: Array<[string, unknown]> = [];
        const helpers: string[][] = [];
        const argumentsGiven: string[][] = [];
        const spawnSync = childProcess.spawnSync;
        t.mock.method(childProcess, 'spawnSync', ((...args: unknown[]) => {
          if (args[0] === process.execPath) {
            // What each is given on its input (`insideDirectory.ts`).
            helpers.push(JSON.parse(String((args[2] as { input?: unknown }).input)) as string[]);
            argumentsGiven.push([...(args[1] as string[])]);
          }
          return (spawnSync as (...given: unknown[]) => unknown)(...args);
        }) as typeof childProcess.spawnSync);
        const files = withCall('promises', (real) => new Proxy(real.promises, {
          get(promises, name) {
            if (name !== 'open') return Reflect.get(promises, name);
            return async (file: fs.PathLike, flags: unknown, ...rest: unknown[]) => {
              if (isCopyOpen(flags)) opened.push([String(file), flags]);
              return (promises.open as (...given: unknown[]) => Promise<fs.promises.FileHandle>)(file, flags, ...rest);
            };
          }
        }));

        await staged(targetPath, { files });

        assert.strictEqual(opened.length, 1);
        if (throughDescriptor) {
          assert.match(opened[0][0], /^\/proc\/self\/fd\/\d+\/new\.db$/);
          assert.strictEqual(opened[0][1], 'wx+');
          assert.deepStrictEqual(helpers, []);
        } else {
          // One helper process, told the directory, what it must be (device, number, owner), the
          // file's name and the folder it must be in. The save then opens what is under that name,
          // without making or following anything.
          assert.strictEqual(helpers.length, 2);
          assert.strictEqual(fs.realpathSync(path.dirname(helpers[0][0])), fs.realpathSync(folder));
          assert.match(helpers[0].slice(1, 4).join(' '), /^-?\d+ -?\d+ \d+$/);
          assert.strictEqual(helpers[0][4], 'new.db');
          const held = fs.lstatSync(path.dirname(targetPath), { bigint: true });
          assert.deepStrictEqual(helpers[0].slice(5), ['..', `${held.dev}:${held.ino}`]);
          assert.strictEqual(opened[0][0], path.join(helpers[0][0], 'new.db'));
          assert.strictEqual(opened[0][1], MADE_BY_HELPER);
          // And one that renames it, told the same, the file's identity, the destination by its
          // name from inside the directory, its folder, and that nothing is under the destination's name.
          assert.deepStrictEqual(helpers[1].slice(0, 5), helpers[0].slice(0, 5));
          assert.match(helpers[1][5], /^(-?\d+:){7}-?\d+$/);
          assert.strictEqual(helpers[1][6], '../new.db');
          assert.match(helpers[1][7], /^-?\d+:-?\d+$/);
          assert.strictEqual(helpers[1][8], '-');
          // Among their arguments only the script: nothing of the save's.
          for (const [index, given] of argumentsGiven.entries()) {
            assert.deepStrictEqual(given.map((arg, at) => (at === 1 ? 'script' : arg)), ['-e', 'script']);
            for (const value of helpers[index].filter((each) => each.length >= 6)) assert.ok(!given[1].includes(value), value);
          }
        }
        assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes');
        assert.strictEqual((await fs.promises.stat(targetPath)).mode & 0o777, 0o644);
        assert.deepStrictEqual(await fs.promises.readdir(folder), ['new.db']);
        assert.deepStrictEqual(stagesLeft(), []);
      });
    });

    it('fails the save, and makes nothing by name, when the helper process cannot be run', { skip: throughDescriptor && 'only where no path through a descriptor is to be had' }, async (t) => {
      await withScratchDirectory(async (directory) => {
        const folder = await shared(directory);
        const targetPath = path.join(folder, 'database.db');
        await fs.promises.writeFile(targetPath, 'old database bytes');
        const spawnSync = childProcess.spawnSync;
        for (const [how, answer] of [
          ['is not there', { error: Object.assign(new Error('spawnSync ENOENT'), { code: 'ENOENT' }), status: null, stdout: '', stderr: '' }],
          ['ends badly', { status: 4, stdout: '', stderr: 'EEXIST: file already exists' }],
          ['answers what is not a file\'s identity', { status: 0, stdout: 'made', stderr: '' }],
          // Made, so not asked again, whatever its error says.
          ['is made and then refused for now', { error: Object.assign(new Error('spawnSync EAGAIN'), { code: 'EAGAIN' }), pid: 1234, status: null, stdout: '', stderr: '' }]
        ] as const) {
          let asked = 0;
          t.mock.method(childProcess, 'spawnSync', ((...args: unknown[]) =>
            (args[0] === process.execPath ? (asked++, answer) : (spawnSync as (...given: unknown[]) => unknown)(...args))) as typeof childProcess.spawnSync);
          let opened = 0;
          const files = withCopyHandle(() => { opened++; return {}; });

          // A program that is not there would be refused again: no retry is offered for it.
          await assert.rejects(staged(targetPath, { files }), how === 'is not there'
            ? /The save could not make its file beside the destination: the helper process failed \(spawnSync ENOENT\)\. The file was not changed\.$/
            : /The save could not make its file beside the destination: the helper process failed \(.+\)\. The file was not changed\. Retry the save\.$/, how);
          t.mock.restoreAll();

          // Not one the system refused to make for now: not asked again.
          assert.strictEqual(asked, 1, how);
          assert.strictEqual(opened, 0, how);
          assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'old database bytes');
          assert.deepStrictEqual(await fs.promises.readdir(folder), ['database.db'], how);
          assert.deepStrictEqual(stagesLeft(), []);
        }
      });
    });

    it('says once a save when what its directory hands down cannot be compared, on a volume whose permissions a server keeps', { skip: !throughDescriptor && 'only Linux reaches the directory through a descriptor' }, async (t) => {
      const tools = accessEntryTools.use;
      t.after(() => { accessEntryTools.use = tools; });
      for (const answer of ['none', 'alike'] as const) {
        for (const stage of [true, false]) {
          await withScratchDirectory(async (directory) => {
            const folder = path.join(directory, 'private');
            await fs.promises.mkdir(folder);
            await fs.promises.chmod(folder, 0o755);
            const real = fs.realpathSync(folder);
            const targetPath = path.join(folder, 'new.db');
            let asked = 0;
            accessEntryTools.use = {
              readsByDescriptor: true,
              read: () => undefined,
              write: () => false,
              handedDown: (fds) => { asked++; return answer === 'none' ? undefined : fds.map(() => []); }
            };
            // NFS, by its statfs number.
            const files = new Proxy(fs, {
              get(realFs, key) {
                if (key !== 'statfsSync') return Reflect.get(realFs, key);
                return (file: fs.PathLike, options?: fs.StatFsOptions) => {
                  const stats = realFs.statfsSync(file, options);
                  return String(file) === real ? { ...stats, type: 0x6969 } : stats;
                };
              }
            });
            const log: string[] = [];

            const { candidatePath } = await staged(targetPath, { files, stage, log });

            const label = `${answer} ${stage ? 'staged' : 'in this process'}`;
            assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes', label);
            if (!stage) assert.match(candidatePath, /^\/proc\/self\/fd\/\d+\//, label);
            assert.strictEqual(asked, 1, label);
            assert.deepStrictEqual(log, answer === 'none' ? ['The access-control entries the save\'s temporary directory hands down could not be compared with its folder\'s.'] : [], label);
            assert.deepStrictEqual(await fs.promises.readdir(folder), ['new.db'], label);
          });
        }
      }
    });

    it('makes and puts its copy in place by name where only the volume\'s kind sent it to a helper process that cannot be started', { skip: throughDescriptor && 'only where no path through a descriptor is to be had' }, async (t) => {
      const kindOf = volumeKinds.of;
      t.after(() => { volumeKinds.of = kindOf; });
      // As such a volume answers: NFS by its statfs number on Linux; on macOS a kind of its own that the system does not mark local.
      volumeKinds.of = () => ({ kind: 'nfs', local: false });
      const spawnSync = childProcess.spawnSync;
      // [which helper, its answer, whether the save succeeds, helper starts]
      for (const [which, answer, saves, starts] of [
        ['makes the file', { error: Object.assign(new Error('spawnSync ENOENT'), { code: 'ENOENT' }), status: null, stdout: '', stderr: '' }, true, 1],
        // Asked again twice first, as in any folder: one start that makes the file, three that rename it.
        ['renames it', { error: Object.assign(new Error('spawnSync EAGAIN'), { code: 'EAGAIN' }), status: null, stdout: '', stderr: '' }, true, 4],
        // One that started and failed has looked at the folders: the save fails, as in any folder.
        ['makes the file, and fails once started', { pid: 1234, status: 4, stdout: '', stderr: 'EEXIST: file already exists' }, false, 1]
      ] as const) {
        await withScratchDirectory(async (directory) => {
          // A folder only this account can change, by its owner and mode.
          const folder = path.join(directory, 'private');
          await fs.promises.mkdir(folder);
          await fs.promises.chmod(folder, 0o755);
          const real = fs.realpathSync(folder);
          const targetPath = path.join(folder, 'database.db');
          await fs.promises.writeFile(targetPath, 'old database bytes', { mode: 0o600 });
          const files = new Proxy(fs, {
            get(realFs, key) {
              if (key !== 'statfsSync') return Reflect.get(realFs, key);
              return (file: fs.PathLike, options?: fs.StatFsOptions) => {
                const stats = realFs.statfsSync(file, options);
                return String(file) === real ? { ...stats, type: 0x6969 } : stats;
              };
            }
          });
          let started = 0;
          t.mock.method(childProcess, 'spawnSync', ((...args: unknown[]) => {
            if (args[0] !== process.execPath) return (spawnSync as (...given: unknown[]) => unknown)(...args);
            started++;
            const renames = String((args[1] as unknown[])[1]).includes('renameSync');
            return which.startsWith('makes') !== renames ? answer : (spawnSync as (...given: unknown[]) => unknown)(...args);
          }) as typeof childProcess.spawnSync);
          const log: string[] = [];

          const failure = await staged(targetPath, { files, log }).then(() => undefined, (error: unknown) => error);
          t.mock.restoreAll();

          if (saves) {
            assert.strictEqual(failure, undefined, which);
            assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes', which);
            assert.deepStrictEqual(log.filter((message) => /could not run its helper process/.test(message)).length, 1, `${which}: ${JSON.stringify(log)}`);
          } else {
            assert.match(failureOf(failure), /the helper process failed/, which);
            assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'old database bytes', which);
          }
          assert.strictEqual(started, starts, which);
          assert.deepStrictEqual(await fs.promises.readdir(folder), ['database.db'], which);
          assert.deepStrictEqual(stagesLeft(), [], which);
        });
      }
    });

    it('fails the save, and renames nothing by name, when the helper process that renames cannot be run', { skip: throughDescriptor && 'only where no path through a descriptor is to be had' }, async (t) => {
      await withScratchDirectory(async (directory) => {
        const folder = await shared(directory);
        const targetPath = path.join(folder, 'database.db');
        await fs.promises.writeFile(targetPath, 'old database bytes');
        const spawnSync = childProcess.spawnSync;
        for (const [how, answer] of [
          ['is not there', { error: Object.assign(new Error('spawnSync ENOENT'), { code: 'ENOENT' }), status: null, stdout: '', stderr: '' }],
          ['ends badly', { status: 4, stdout: '', stderr: 'EACCES: permission denied' }],
          ['gives no answer', { status: 0, stdout: '', stderr: '' }],
          ['is made and then refused for now', { error: Object.assign(new Error('spawnSync EAGAIN'), { code: 'EAGAIN' }), pid: 1234, status: null, stdout: '', stderr: '' }]
        ] as const) {
          // Only the one that renames: the one that makes the file runs.
          let asked = 0;
          t.mock.method(childProcess, 'spawnSync', ((...args: unknown[]) =>
            (args[0] === process.execPath && String((args[1] as unknown[])[1]).includes('renameSync')
              ? (asked++, answer)
              : (spawnSync as (...given: unknown[]) => unknown)(...args))) as typeof childProcess.spawnSync);
          let renamed = 0;
          const files = withCall('renameSync', (real) => (from: fs.PathLike, to: fs.PathLike) => {
            renamed++;
            return real.renameSync(from, to);
          });

          await assert.rejects(staged(targetPath, { files }), how === 'is not there'
            ? /The save could not put its file in place: the helper process failed \(spawnSync ENOENT\)\.$/
            : /The save could not put its file in place: the helper process failed \(.+\)\. Retry the save\.$/, how);
          t.mock.restoreAll();

          assert.strictEqual(asked, 1, how);
          assert.strictEqual(renamed, 0, how);
          assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'old database bytes');
          assert.deepStrictEqual(await fs.promises.readdir(folder), ['database.db'], how);
          assert.deepStrictEqual(stagesLeft(), []);
        }
      });
    });

    it('asks a helper process again where the system refuses to make it for now, and fails the save when it still refuses', { skip: throughDescriptor && 'only where no path through a descriptor is to be had' }, async (t) => {
      await withScratchDirectory(async (directory) => {
        const folder = await shared(directory);
        const targetPath = path.join(folder, 'database.db');
        const spawnSync = childProcess.spawnSync;
        const refusedWith = (code: string): unknown => ({ error: Object.assign(new Error(`spawnSync ${code}`), { code }), status: null, stdout: '', stderr: '' });
        const cases = [
          // [the helper, by a word of its script; what the system refuses it with, in turn; the message when it still does]
          ['makes', 'O_CREAT', ['EAGAIN'], undefined],
          ['makes', 'O_CREAT', ['EAGAIN', 'EAGAIN', 'EAGAIN'], /^The save could not make its file beside the destination: the helper process failed \(spawnSync EAGAIN\)\. The file was not changed\. Retry the save\.$/],
          ['renames', 'renameSync', ['EAGAIN'], undefined],
          ['renames', 'renameSync', ['EAGAIN', 'EAGAIN', 'EAGAIN'], /^The save could not put its file in place: the helper process failed \(spawnSync EAGAIN\)\. Retry the save\.$/],
          // A rule's refusal at every start would be met again: no retry is offered.
          ['makes', 'O_CREAT', ['EPERM', 'EPERM', 'EPERM'], /^The save could not make its file beside the destination: the helper process failed \(spawnSync EPERM\)\. The file was not changed\.$/],
          ['renames', 'renameSync', ['EPERM', 'EPERM', 'EPERM'], /^The save could not put its file in place: the helper process failed \(spawnSync EPERM\)\.$/],
          // Not at every start: it is offered.
          ['renames', 'renameSync', ['EAGAIN', 'EPERM', 'EPERM'], /^The save could not put its file in place: the helper process failed \(spawnSync EPERM\)\. Retry the save\.$/],
          ['makes', 'O_CREAT', ['EPERM'], undefined]
        ] as const;
        for (const [which, word, codes, refusal] of cases) {
          const refusals = codes.length;
          const how = `${which}, refused with ${codes.join(', ')}`;
          await fs.promises.writeFile(targetPath, 'old database bytes');
          const left = [...codes];
          let asked = 0;
          t.mock.method(childProcess, 'spawnSync', ((...args: unknown[]) => {
            if (args[0] !== process.execPath || !String((args[1] as unknown[])[1]).includes(word)) return (spawnSync as (...given: unknown[]) => unknown)(...args);
            asked++;
            const code = left.shift();
            return code !== undefined ? refusedWith(code) : (spawnSync as (...given: unknown[]) => unknown)(...args);
          }) as typeof childProcess.spawnSync);

          if (refusal) {
            await assert.rejects(staged(targetPath), (failure: unknown) => { assert.match(failureOf(failure), refusal, how); return true; });
          } else {
            await staged(targetPath);
          }
          t.mock.restoreAll();

          // Asked once, and again after each of two waits at most.
          assert.strictEqual(asked, Math.min(refusals + 1, 3), how);
          assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), refusal ? 'old database bytes' : 'new database bytes', how);
          assert.deepStrictEqual(await fs.promises.readdir(folder), ['database.db'], how);
          assert.deepStrictEqual(stagesLeft(), [], how);
        }
      });
    });

    /** A helper's script that first waits `ms` in its own process. */
    const slowed = (script: string, ms: number): string => `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${ms});${script}`;
    /** A helper's script that first waits in its own process until `marker` exists, for `ms` at most. */
    const slowedUntil = (script: string, marker: string, ms: number): string =>
      `{const f=require('fs'),e=Date.now()+${ms};while(!f.existsSync(${JSON.stringify(marker)})&&Date.now()<e)Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,5);}${script}`;
    /** The longest this thread went without running a 5 ms timer while `run` ran. */
    const longestHold = async (run: () => Promise<unknown>): Promise<number> => {
      let last = performance.now();
      let longest = 0;
      const tick = setInterval(() => {
        const now = performance.now();
        longest = Math.max(longest, now - last);
        last = now;
      }, 5);
      try {
        await run();
      } finally {
        clearInterval(tick);
      }
      return longest;
    };
    /** The bytes of a database with one table, `table`. */
    const imageOf = (directory: string, table: string): Buffer => {
      const at = path.join(directory, `${table}.image`);
      const db = new DatabaseSync(at);
      db.exec(`CREATE TABLE ${table}(v); INSERT INTO ${table} VALUES (1)`);
      db.close();
      const bytes = fs.readFileSync(at);
      fs.rmSync(at);
      return bytes;
    };

    it('waits for its helper processes without holding its thread', { skip: throughDescriptor && 'only where no path through a descriptor is to be had' }, async (t) => {
      await withScratchDirectory(async (directory) => {
        const folder = await shared(directory);
        const targetPath = path.join(folder, 'database.db');
        await fs.promises.writeFile(targetPath, 'old database bytes');
        const start = helperAsInTheExtension(t);
        const scripts: string[] = [];
        helperProcess.start = (file, args, options) => {
          scripts.push(args[1]);
          return start(file, [args[0], slowed(args[1], 800)], options);
        };

        const held = await longestHold(() => staged(targetPath));

        assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes');
        assert.deepStrictEqual(scripts.map((script) => script.includes('renameSync') ? 'renames' : script.includes('O_CREAT') ? 'makes' : 'other'), ['makes', 'renames']);
        assert.ok(held < 400, `the thread was held for ${Math.round(held)} ms`);
        assert.deepStrictEqual(await fs.promises.readdir(folder), ['database.db']);
        assert.deepStrictEqual(stagesLeft(), []);
      });
    });

    it('commits one of two saves of one file that overlap while the first one\'s helper renames, and leaves the file whole', { skip: throughDescriptor && 'only where no path through a descriptor is to be had' }, async (t) => {
      await withScratchDirectory(async (directory) => {
        const folder = await shared(directory);
        const targetPath = path.join(folder, 'database.db');
        await fs.promises.writeFile(targetPath, imageOf(directory, 'old'));
        // Every account may write it: where the lock is taken in this process, a folder others can
        // rename in refuses it otherwise (`assertRenamersMayWrite`).
        await fs.promises.chmod(targetPath, 0o666);
        const images = { first: imageOf(directory, 'first'), second: imageOf(directory, 'second') };
        const ended: string[] = [];
        const save = (which: 'first' | 'second'): Promise<PromiseSettledResult<unknown>> => staged(targetPath, {
          write: async (given) => { await fs.promises.writeFile(given, images[which], { flag: 'wx', mode: 0o644 }); }
        }).then(
          (value) => { ended.push(which); return { status: 'fulfilled', value } as const; },
          (reason: unknown) => { ended.push(which); return { status: 'rejected', reason } as const; }
        );
        const start = helperAsInTheExtension(t);
        let second: Promise<PromiseSettledResult<unknown>> | undefined;
        let secondSettled = Infinity;
        let firstHelperEnded = -Infinity;
        const settledMark = path.join(directory, 'second-settled');
        helperProcess.start = (file, args, options) => {
          if (second !== undefined || !args[1].includes('renameSync')) return start(file, args, options);
          // The first save's rename helper waits until the second save has settled, for 10 s at most, however
          // long that save takes; the second save starts 100 ms into it.
          const running = start(file, [args[0], slowedUntil(args[1], settledMark, 10_000)], options).then((result) => {
            firstHelperEnded = performance.now();
            return result;
          });
          second = new Promise((resolve) => setTimeout(resolve, 100)).then(() => save('second')).then((outcome) => {
            secondSettled = performance.now();
            fs.writeFileSync(settledMark, '');
            return outcome;
          });
          return running;
        };

        const first = await save('first');
        assert.ok(second !== undefined, 'the first save renamed through its helper');
        const outcomes = { first, second: await second };
        // The second save ran its course while the first one's helper ran: the helper waited for it, and this
        // thread was free to run it.
        assert.ok(secondSettled < firstHelperEnded, `the second save settled ${Math.round(secondSettled - firstHelperEnded)} ms after the first one's helper ended`);

        const committed = (['first', 'second'] as const).filter((which) => outcomes[which].status === 'fulfilled');
        const said = (['first', 'second'] as const).map((which) => {
          const outcome = outcomes[which];
          return `${which}: ${outcome.status === 'fulfilled' ? 'saved' : failureOf(outcome.reason)}`;
        }).join('; ');
        t.diagnostic(said);
        assert.ok(committed.length > 0, said);
        // The first save holds its lock through its rename, so the second one, all of which ran before that
        // rename, is refused by the lock.
        assert.deepStrictEqual(committed, ['first'], said);
        assert.match(failureOf((outcomes.second as PromiseRejectedResult).reason), /exclusive SQLite lock/, said);
        for (const which of ['first', 'second'] as const) {
          const outcome = outcomes[which];
          if (outcome.status === 'rejected') assert.match(failureOf(outcome.reason), /lock|changed|retry/i, said);
        }
        // A whole database: the snapshot of the save that committed last.
        const db = new DatabaseSync(targetPath, { readOnly: true });
        const check = db.prepare('PRAGMA integrity_check').get() as { integrity_check: string };
        const tables = (db.prepare("SELECT group_concat(name) AS names FROM sqlite_schema WHERE type = 'table'").get() as { names: string }).names;
        db.close();
        assert.strictEqual(check.integrity_check, 'ok');
        assert.strictEqual(tables, ended.filter((which) => committed.includes(which as 'first' | 'second')).at(-1));
        assert.deepStrictEqual(fs.readdirSync(folder).filter((name) => name !== 'database.db'), []);
        assert.deepStrictEqual(stagesLeft(), []);
      });
    });

    it('answers a helper process the system does not make as not made, also for want of descriptors, and goes on', { skip: (throughDescriptor && 'only where no path through a descriptor is to be had') || (process.platform === 'win32' && 'no helper process on Windows') }, async () => {
      await withScratchDirectory(async (directory) => {
        // Run in a process of its own, whose descriptors can be used up.
        const program = bundle(`
          import fs from 'fs';
          import { helperProcess, makeFileInside } from ${JSON.stringify(path.resolve(__dirname, '..', '..', 'src', 'insideDirectory'))};
          const how = process.argv[2];
          const start = helperProcess.start;
          let starts = 0;
          const held: number[] = [];
          // A program open for writing, which Linux refuses to run at once, in the call that starts it.
          const busy = process.argv[3] + '/busy-program';
          if (how === 'ETXTBSY') {
            fs.copyFileSync('/bin/true', busy);
            fs.chmodSync(busy, 0o755);
            held.push(fs.openSync(busy, 'r+'));
          }
          helperProcess.start = (file, args, options) => {
            starts++;
            return start(how === 'ENOENT' ? '/nonexistent/sqlite-explorer-helper' : how === 'ETXTBSY' ? busy : file, args, options);
          };
          if (how === 'EMFILE') {
            try { for (;;) held.push(fs.openSync('/dev/null', 'r')); } catch { /* all used */ }
          }
          makeFileInside(process.argv[3], { dev: 0n, ino: 0n, uid: 0n }, 'file').then(
            () => 'made',
            (error: Error & { notMade?: boolean }) => ({ message: error.message, notMade: error.notMade === true })
          ).then((answer) => {
            for (const fd of held) fs.closeSync(fd);
            fs.writeSync(1, JSON.stringify({ answer, starts }));
          });
        `, 'helper-start.cjs');
        for (const [how, starts, message] of [
          // Refused for now: asked again after each of two waits, and a retry is offered.
          ['EMFILE', 3, /^The save could not make its file beside the destination: the helper process failed \(spawn \S+ EMFILE\)\. The file was not changed\. Retry the save\.$/],
          // Not there: not asked again, and no retry is offered.
          ['ENOENT', 1, /^The save could not make its file beside the destination: the helper process failed \(spawn \/nonexistent\/sqlite-explorer-helper ENOENT\)\. The file was not changed\.$/],
          // Refused for now in the call itself (Linux).
          ...(process.platform === 'linux' ? [['ETXTBSY', 3, /^The save could not make its file beside the destination: the helper process failed \(spawn ETXTBSY\)\. The file was not changed\. Retry the save\.$/] as const] : [])
        ] as const) {
          const ran = childProcess.spawnSync('/bin/sh', ['-c', 'ulimit -n 64; exec "$0" "$@"', process.execPath, program, how, directory], { encoding: 'utf8' });
          assert.strictEqual(ran.status, 0, `${how}: ${ran.stderr}`);
          const told = JSON.parse(ran.stdout) as { answer: { message: string; notMade: boolean }; starts: number };
          assert.match(told.answer.message, message, how);
          assert.strictEqual(told.answer.notMade, true, how);
          assert.strictEqual(told.starts, starts, how);
        }
      });
    });

    it('writes into no other file than the one the helper process made, though every look by name finds that other', {
      skip: (throughDescriptor && 'only where no path through a descriptor is to be had') || NO_FILE_SYMLINKS
    }, async () => {
      await withScratchDirectory(async (directory) => {
        const folder = await shared(directory);
        const elsewhere = path.join(directory, 'elsewhere');
        await fs.promises.mkdir(elsewhere, { mode: 0o777 });
        // Another file of the same name, which this account may write.
        await fs.promises.writeFile(path.join(elsewhere, 'database.db'), 'theirs', { mode: 0o666 });
        const targetPath = path.join(folder, 'database.db');
        await fs.promises.writeFile(targetPath, 'old database bytes');
        // The helper process makes the file in the directory, undisturbed. From then on the name
        // leads elsewhere for the save's open of the file and for each look at it, and to the
        // directory itself whenever the directory is looked at.
        const led = ledElsewhere(folder, 'database.db', elsewhere);
        const files = new Proxy(fs, {
          get(real, key) {
            if (key === 'lstatSync') {
              return (file: fs.PathLike, ...rest: unknown[]) => {
                const look = (): unknown => (real.lstatSync as (...all: unknown[]) => unknown)(file, ...rest);
                const byName = path.basename(String(file)) === 'database.db' && path.basename(path.dirname(String(file))).startsWith('.database.db.sqlite-explorer-');
                return byName ? led(look) : look();
              };
            }
            if (key !== 'promises') return Reflect.get(real, key);
            return new Proxy(real.promises, {
              get(promises, name) {
                if (name !== 'open') return Reflect.get(promises, name);
                return (file: fs.PathLike, flags: unknown, ...rest: unknown[]) => {
                  const open = (): Promise<fs.promises.FileHandle> => (promises.open as (...all: unknown[]) => Promise<fs.promises.FileHandle>)(file, flags, ...rest);
                  return flags === MADE_BY_HELPER ? led(open) : open();
                };
              }
            });
          }
        });

        const failure = await staged(targetPath, { files }).then(() => undefined, (error: unknown) => error);

        assert.match(failureOf(failure), /temporary directory was replaced/);
        assert.strictEqual(await fs.promises.readFile(path.join(elsewhere, 'database.db'), 'utf8'), 'theirs');
        assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'old database bytes');
      });
    });

    it('takes for its own only the very file the helper process made', { skip: (throughDescriptor && 'only where no path through a descriptor is to be had') || NO_FILE_SYMLINKS }, async (t) => {
      await withScratchDirectory(async (directory) => {
        const folder = await shared(directory);
        const elsewhere = path.join(directory, 'elsewhere');
        await fs.promises.mkdir(elsewhere, { mode: 0o777 });
        // Another file of the same name, which this account may write.
        await fs.promises.writeFile(path.join(elsewhere, 'database.db'), 'theirs', { mode: 0o666 });
        const targetPath = path.join(folder, 'database.db');
        await fs.promises.writeFile(targetPath, 'old database bytes');
        // The helper process makes the file in the directory. Then the name leads elsewhere for the
        // save's own open, which finds that other file under it.
        const spawnSync = childProcess.spawnSync;
        t.mock.method(childProcess, 'spawnSync', ((...args: unknown[]) => {
          const answer = (spawnSync as (...given: unknown[]) => unknown)(...args);
          if (args[0] === process.execPath) {
            const made = privateDirectoryOf(folder, 'database.db');
            fs.renameSync(made, `${made}-ours`);
            fs.symlinkSync(elsewhere, made);
          }
          return answer;
        }) as typeof childProcess.spawnSync);
        let written = 0;
        const files = withCopyHandle((handle) => ({
          write: (async (...args: unknown[]) => {
            written++;
            return (handle.write as (...given: unknown[]) => Promise<unknown>)(...args);
          }) as fs.promises.FileHandle['write']
        }));

        const failure = await staged(targetPath, { files }).then(() => undefined, (error: unknown) => error);

        assert.match(failureOf(failure), /temporary directory was replaced/);
        assert.strictEqual(written, 0);
        assert.strictEqual(await fs.promises.readFile(path.join(elsewhere, 'database.db'), 'utf8'), 'theirs');
        assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'old database bytes');
      });
    });

    // The name leading to another folder for the step that makes the file, for the save's
    // open of it and for each look at that file, and to the directory itself whenever the directory
    // is looked at.
    it('puts content only in the directory it made (its name changed while the file was made and at each look)', {
      skip: NO_FILE_SYMLINKS || ownDirectory.skip
    }, async (t) => {
      await withScratchDirectory(async (directory) => {
        const folder = await shared(directory);
        const elsewhere = path.join(directory, 'elsewhere');
        await fs.promises.mkdir(elsewhere, { mode: 0o777 });
        const targetPath = path.join(folder, 'new.db');
        const led = ledElsewhere(folder, 'new.db', elsewhere);
        const making = aroundMaking(t, led);
        const files = new Proxy(making, {
          get(given, key) {
            if (key === 'lstatSync') {
              return (file: fs.PathLike, ...rest: unknown[]) => {
                const look = (): unknown => (fs.lstatSync as (...all: unknown[]) => unknown)(file, ...rest);
                // A look at the file by the directory's name, not a look at the directory.
                const byName = path.basename(String(file)) === 'new.db' && path.basename(path.dirname(String(file))).startsWith('.new.db.sqlite-explorer-');
                return byName ? led(look) : look();
              };
            }
            if (key !== 'promises') return Reflect.get(given, key);
            return new Proxy(given.promises, {
              get(promises, name) {
                if (name !== 'open') return Reflect.get(promises, name);
                return (file: fs.PathLike, flags: unknown, ...rest: unknown[]) => {
                  const open = (): Promise<fs.promises.FileHandle> => (promises.open as (...all: unknown[]) => Promise<fs.promises.FileHandle>)(file, flags, ...rest);
                  // The save's open of the file a helper process made.
                  return flags === MADE_BY_HELPER ? led(open) : open();
                };
              }
            });
          }
        });

        const failure = await staged(targetPath, { files }).then(() => undefined, (error: unknown) => error);

        // Whatever became of the save, nothing of the database is where the name led.
        assert.deepStrictEqual(await fs.promises.readdir(elsewhere), []);
        if (throughDescriptor) {
          assert.strictEqual(failure, undefined);
          assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes');
        } else {
          assert.match(failureOf(failure), /temporary directory was replaced/);
          assert.strictEqual(fs.existsSync(targetPath), false);
        }
      });
    });

    it('makes nothing by name when its directory is removed before the file is made', {
      skip: (!throughDescriptor && 'only the route through a descriptor has another one it could fall back to') || NO_FILE_SYMLINKS
    }, async () => {
      await withScratchDirectory(async (directory) => {
        const folder = await shared(directory);
        const elsewhere = path.join(directory, 'elsewhere');
        await fs.promises.mkdir(elsewhere, { mode: 0o777 });
        const targetPath = path.join(folder, 'new.db');
        // An empty directory can be removed by whoever can rename in the folder around it.
        let removed = false;
        const attempts: string[] = [];
        const files = withCall('promises', (real) => new Proxy(real.promises, {
          get(promises, name) {
            if (name !== 'open') return Reflect.get(promises, name);
            return async (file: fs.PathLike, flags: unknown, ...rest: unknown[]) => {
              if (flags === 'wx+') attempts.push(String(file));
              if (flags === 'wx+' && !removed) {
                removed = true;
                const made = privateDirectoryOf(folder, 'new.db');
                fs.rmdirSync(made);
                fs.symlinkSync(elsewhere, made);
              }
              return (promises.open as (...given: unknown[]) => Promise<fs.promises.FileHandle>)(file, flags, ...rest);
            };
          }
        }));

        const failure = await staged(targetPath, { files }).then(() => undefined, (error: unknown) => error);

        assert.match(failureOf(failure), /temporary directory was replaced/);
        // One attempt, through the descriptor: the name was not tried after it.
        assert.deepStrictEqual(attempts.map((attempt) => attempt.startsWith('/proc/self/fd/')), [true]);
        assert.deepStrictEqual(await fs.promises.readdir(elsewhere), []);
        assert.strictEqual(fs.existsSync(targetPath), false);
        assert.deepStrictEqual(stagesLeft(), []);
      });
    });

    it('leaves no descriptor open, however the save ends', { skip: !throughDescriptor && 'only the route through a descriptor holds one' }, async () => {
      await withScratchDirectory(async (directory) => {
        const folder = await shared(directory);
        const targetPath = path.join(folder, 'database.db');
        await fs.promises.writeFile(targetPath, 'old database bytes');
        const open = (): number => fs.readdirSync('/proc/self/fd').length;
        await staged(targetPath);
        const before = open();

        await staged(targetPath);
        assert.strictEqual(open(), before, 'after a save');

        // The directory is another owner's by the time its descriptor is compared with it.
        const owner = withCall('lstatSync', (real) => (file: fs.PathLike, options?: fs.StatSyncOptions) => {
          const stats = real.lstatSync(file, options) as fs.BigIntStats;
          if (!String(file).includes('.database.db.sqlite-explorer-') || path.dirname(String(file)) !== fs.realpathSync(folder)) return stats;
          return new Proxy(stats, {
            get(given, name) {
              if (name === 'uid') return given.uid + 1n;
              const value = Reflect.get(given, name);
              return typeof value === 'function' ? value.bind(given) : value;
            }
          });
        });
        await assert.rejects(staged(targetPath, { files: owner }), /temporary directory was replaced/);
        assert.strictEqual(open(), before, 'after a refusal');

        const cancel = new AbortController();
        const cancelling = withCopyHandle((handle) => ({
          write: (async (...args: unknown[]) => {
            cancel.abort();
            return (handle.write as (...given: unknown[]) => Promise<unknown>)(...args);
          }) as fs.promises.FileHandle['write']
        }));
        await assert.rejects(staged(targetPath, { files: cancelling, signal: cancel.signal }), { name: 'AbortError' });
        assert.strictEqual(open(), before, 'after a cancel');

        await assert.rejects(staged(targetPath, { write: async () => { throw new Error('disk I/O error'); } }), /disk I\/O error/);
        assert.strictEqual(open(), before, 'after an engine failure');

        // An engine in this process, done and failed.
        await staged(targetPath, { stage: false });
        assert.strictEqual(open(), before, 'after a save by an engine in this process');
        await assert.rejects(staged(targetPath, { stage: false, write: async () => { throw new Error('disk I/O error'); } }), /disk I\/O error/);
        assert.strictEqual(open(), before, 'after that engine failed');
        assert.deepStrictEqual(await fs.promises.readdir(folder), ['database.db']);
      });
    });

    it('has a helper process make the file where /proc does not lead to the descriptor', { skip: !throughDescriptor && 'only the route through a descriptor needs /proc' }, async (t) => {
      await withScratchDirectory(async (directory) => {
        const folder = await shared(directory);
        const targetPath = path.join(folder, 'new.db');
        let helpers = 0;
        const spawnSync = childProcess.spawnSync;
        t.mock.method(childProcess, 'spawnSync', ((...args: unknown[]) => {
          if (args[0] === process.execPath) helpers++;
          return (spawnSync as (...given: unknown[]) => unknown)(...args);
        }) as typeof childProcess.spawnSync);
        // No /proc at all, and one whose entry for a descriptor is not what the descriptor is open on.
        for (const how of ['missing', 'another file'] as const) {
          const files = withCall('statSync', (real) => (file: fs.PathLike, ...rest: unknown[]) => {
            if (!String(file).startsWith('/proc/')) return (real.statSync as (...given: unknown[]) => unknown)(file, ...rest);
            if (how === 'missing') throw Object.assign(new Error('ENOENT: no such file or directory, stat'), { code: 'ENOENT' });
            const stats = (real.statSync as (...given: unknown[]) => fs.BigIntStats)(file, ...rest);
            return new Proxy(stats, {
              get(given, name) {
                if (name === 'dev') return given.dev + 1n;
                const value = Reflect.get(given, name);
                return typeof value === 'function' ? value.bind(given) : value;
              }
            });
          });
          const log: string[] = [];
          helpers = 0;

          // An engine in another process, and one in this process: without such a path both are staged.
          for (const stage of [true, false]) {
            const { candidatePath } = await staged(targetPath, { files, log, stage });
            assert.strictEqual(underTemporaryFolder(candidatePath), true, `${how}, ${stage}`);
            assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes');
            await fs.promises.rm(targetPath);
          }
          // For each save, one to make the file and one to rename it.
          assert.strictEqual(helpers, 4, how);
          assert.deepStrictEqual(log, []);
          assert.deepStrictEqual(await fs.promises.readdir(folder), []);
        }
      });
    });

    it('opens the destination\'s folder before the engine writes, and keeps it open until the rename', async (t) => {
      await withScratchDirectory(async (directory) => {
        const folder = await shared(directory);
        const targetPath = path.join(folder, 'database.db');
        await fs.promises.writeFile(targetPath, 'old database bytes');
        const resolved = fs.realpathSync(folder);
        // In the order they happen: the folder opened, the engine's write, the rename, the folder closed.
        const events: string[] = [];
        const renaming = aroundRenaming(t, (rename) => {
          events.push('rename');
          return rename();
        });
        const files = new Proxy(renaming, {
          get(real, key) {
            if (key !== 'promises') return Reflect.get(real, key);
            return new Proxy(real.promises, {
              get(promises, name) {
                if (name !== 'open') return Reflect.get(promises, name);
                return async (file: fs.PathLike, flags: unknown, ...rest: unknown[]) => {
                  const handle = await (promises.open as (...given: unknown[]) => Promise<fs.promises.FileHandle>)(file, flags, ...rest);
                  if (String(file) !== resolved) return handle;
                  events.push('folder opened');
                  return new Proxy(handle, {
                    get(given, property) {
                      if (property === 'close') return async () => { events.push('folder closed'); return given.close(); };
                      const value = Reflect.get(given, property);
                      return typeof value === 'function' ? value.bind(given) : value;
                    }
                  });
                };
              }
            });
          }
        });

        await staged(targetPath, { files, write: async (given) => { events.push('engine writes'); await fs.promises.writeFile(given, 'new database bytes', { flag: 'wx', mode: 0o644 }); } });

        assert.deepStrictEqual(events, ['folder opened', 'engine writes', 'rename', 'folder closed']);
      });
    });

    it(`${throughDescriptor || process.platform === 'darwin' ? 'removes its snapshot from the directory it made' : 'removes nothing'} when that directory's name leads elsewhere at a failed save's cleanup`, { skip: NO_FILE_SYMLINKS || ownDirectory.skip }, async () => {
      await withScratchDirectory(async (directory) => {
        const folder = await shared(directory);
        const elsewhere = path.join(directory, 'elsewhere');
        await fs.promises.mkdir(elsewhere, { mode: 0o777 });
        const targetPath = path.join(folder, 'database.db');
        await fs.promises.writeFile(targetPath, 'old database bytes');
        const cancel = new AbortController();
        let moved = '';
        const files = withCopyHandle((handle) => ({
          write: (async (...args: unknown[]) => {
            const made = privateDirectoryOf(folder, 'database.db');
            moved = `${made}-ours`;
            fs.renameSync(made, moved);
            fs.symlinkSync(elsewhere, made);
            cancel.abort();
            return (handle.write as (...given: unknown[]) => Promise<unknown>)(...args);
          }) as fs.promises.FileHandle['write']
        }));

        const failure = await staged(targetPath, { files, signal: cancel.signal }).then(() => undefined, (error: unknown) => error);

        if (process.platform === 'darwin') {
          // Found by its number where it was moved, the directory is removed with the snapshot in it.
          assert.doesNotMatch(String((failure as Error)?.message), /temporary cleanup also failed/);
          assert.strictEqual(fs.existsSync(moved), false);
        } else {
          assert.match(String((failure as Error)?.message), /temporary cleanup also failed/);
          // By name the owner-only snapshot stays in the directory that was moved away.
          assert.deepStrictEqual(await fs.promises.readdir(moved), throughDescriptor ? [] : ['database.db']);
        }
        assert.deepStrictEqual(await fs.promises.readdir(elsewhere), []);
        assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'old database bytes');
        assert.deepStrictEqual(stagesLeft(), []);
      });
    });

    for (const made of [true, false]) {
      it(`cleans up a failed save only inside the directory it made (${made ? 'file made' : 'no file made'})`, { skip: NO_FILE_SYMLINKS || ownDirectory.skip }, async (t) => {
        for (const led of [false, true]) {
          await withScratchDirectory(async (directory) => {
            const folder = await shared(directory);
            const elsewhere = path.join(directory, 'elsewhere');
            await fs.promises.mkdir(elsewhere, { mode: 0o777 });
            await fs.promises.writeFile(path.join(elsewhere, 'database.db'), 'theirs', { mode: 0o666 });
            const targetPath = path.join(folder, 'database.db');
            await fs.promises.writeFile(targetPath, 'old database bytes');
            let failed = false;
            let moved = '';
            const failing = made
              ? withCopyHandle(() => ({ sync: async (): Promise<void> => { failed = true; throw new Error('sync failed'); } }))
              : aroundMaking(t, (): never => { failed = true; throw new Error('not made'); });
            const files = new Proxy(failing, {
              get(given, key) {
                if (key !== 'lstatSync') return Reflect.get(given, key);
                return (file: fs.PathLike, ...rest: unknown[]) => {
                  const stats = (fs.lstatSync as (...all: unknown[]) => unknown)(file, ...rest);
                  if (led && failed && !moved && path.basename(String(file)).startsWith('.database.db.sqlite-explorer-')) {
                    moved = `${String(file)}-ours`;
                    fs.renameSync(String(file), moved);
                    fs.symlinkSync(elsewhere, String(file));
                  }
                  return stats;
                };
              }
            });

            const failure = await staged(targetPath, { files }).then(() => undefined, (error: unknown) => error);
            t.mock.restoreAll();

            assert.match(failureOf(failure), made ? /sync failed/ : /not made/, `led: ${led}`);
            assert.strictEqual(await fs.promises.readFile(path.join(elsewhere, 'database.db'), 'utf8'), 'theirs', `led: ${led}`);
            assert.deepStrictEqual(await fs.promises.readdir(elsewhere), ['database.db']);
            assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'old database bytes');
            assert.deepStrictEqual(stagesLeft(), []);
            if (led) {
              assert.ok(moved, 'the directory must have been moved');
              assert.match(String((failure as Error)?.message), /temporary cleanup also failed/);
              // A snapshot made by name stays in the directory, for the user to look at; through the descriptor it is removed.
              assert.deepStrictEqual(await fs.promises.readdir(moved), made && !throughDescriptor ? ['database.db'] : []);
            } else {
              // Without the change of name the cleanup removes the snapshot and its directory.
              assert.ok(!(failure instanceof AggregateError), String((failure as Error)?.message));
              assert.deepStrictEqual(await fs.promises.readdir(folder), ['database.db']);
            }
          });
        }
      });
    }

    for (const existing of [true, false]) {
      it(`gives its snapshot no wider mode once the destination's folder is another one (${existing ? 'existing' : 'new'} destination)`, async () => {
        await withScratchDirectory(async (directory) => {
          const open = await shared(directory);
          const mine = path.join(open, 'mine');
          await fs.promises.mkdir(mine, { mode: 0o700 });
          const targetPath = path.join(mine, 'database.db');
          if (existing) await fs.promises.writeFile(targetPath, 'old database bytes', { mode: 0o644 });
          const away = path.join(open, 'mine-away');
          // While the content is copied: the folder moved away, and another put under its path.
          const widened: string[] = [];
          let swapped = false;
          const files = withCopyHandle((handle) => ({
            write: (async (...args: unknown[]) => {
              if (!swapped) {
                swapped = true;
                fs.renameSync(mine, away);
                fs.mkdirSync(mine, { mode: 0o777 });
              }
              return (handle.write as (...given: unknown[]) => Promise<unknown>)(...args);
            }) as fs.promises.FileHandle['write'],
            chmod: (async (mode: number) => {
              widened.push(`chmod ${mode.toString(8)}`);
              return handle.chmod(mode);
            }) as fs.promises.FileHandle['chmod'],
            chown: (async (uid: number, gid: number) => {
              widened.push('chown');
              return handle.chown(uid, gid);
            }) as fs.promises.FileHandle['chown']
          }));

          const failure = await staged(targetPath, { files }).then(() => undefined, (error: unknown) => error);

          assert.match(failureOf(failure), /Database save target changed during the save/);
          assert.deepStrictEqual(widened, []);
          assert.deepStrictEqual(await fs.promises.readdir(mine), []);
          assert.deepStrictEqual(stagesLeft(), []);
        });
      });
    }

    it('passes on an ordinary failure to look into its new directory as it is', async (t) => {
      await withScratchDirectory(async (directory) => {
        const folder = await shared(directory);
        const targetPath = path.join(folder, 'database.db');
        await fs.promises.writeFile(targetPath, 'old database bytes');
        // A process out of descriptors: nothing was put under the name. Its read through the directory's
        // descriptor fails too, through /proc/self/fd (Linux) or for want of a process for the bundled runtime.
        const emfile = (): Error => Object.assign(new Error('EMFILE: too many open files, opendir'), { code: 'EMFILE' });
        const spawnSync = childProcess.spawnSync;
        (t.mock.method as (...given: unknown[]) => unknown)(childProcess, 'spawnSync', (...args: unknown[]) =>
          ((args[1] as unknown[] | undefined)?.at(-1) === 'empty'
            ? { pid: 0, output: [], stdout: '', stderr: '', status: null, signal: null, error: Object.assign(new Error('spawnSync EMFILE'), { code: 'EMFILE' }) }
            : (spawnSync as (...given: unknown[]) => unknown)(...args)));
        const files = withCall('opendirSync', (real) => (file: fs.PathLike, ...rest: unknown[]) => {
          if (path.dirname(String(file)) === fs.realpathSync(folder) || String(file).startsWith('/proc/self/fd/')) throw emfile();
          return (real.opendirSync as (...given: unknown[]) => unknown)(file, ...rest);
        });

        const failure = await staged(targetPath, { files }).then(() => undefined, (error: unknown) => error);

        assert.match(failureOf(failure), /^EMFILE/);
        assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'old database bytes');
        assert.deepStrictEqual(stagesLeft(), []);
      });
    });

    it('refuses a private directory that holds something, reading it through its descriptor where its name leads to another directory', async (t) => {
      withBundledRuntime(t);
      // Staged for an engine in another process, and made for one in this process (on Linux reached through /proc).
      for (const [something, stage] of [[true, true], [false, true], [true, false], [false, false]]) {
        await withScratchDirectory(async (directory) => {
          const folder = await shared(directory);
          const within = (made: string): boolean => path.dirname(made) === fs.realpathSync(folder) && made.includes('.sqlite-explorer-');
          const targetPath = path.join(folder, 'database.db');
          await fs.promises.writeFile(targetPath, 'old database bytes');
          const answered = directoryReads.answered;
          // A file in it, and for a while an empty directory under its name,
          // with the directory back under that name after.
          let standIn = 0;
          const files = new Proxy(fs, {
            get(real, key) {
              if (key === 'mkdtempSync') {
                return (prefix: string, ...rest: unknown[]) => {
                  const made = (real.mkdtempSync as (...given: unknown[]) => string)(prefix, ...rest);
                  if (something && within(made)) fs.writeFileSync(path.join(made, 'theirs'), '');
                  return made;
                };
              }
              if (key !== 'opendirSync') return Reflect.get(real, key);
              return (file: fs.PathLike, ...rest: unknown[]) => {
                if (standIn > 0 || !within(String(file))) return (real.opendirSync as (...given: unknown[]) => unknown)(file, ...rest);
                standIn++;
                fs.renameSync(file, `${String(file)}-ours`);
                fs.mkdirSync(file, { mode: 0o700 });
                const listing = real.opendirSync(file);
                return {
                  readSync: () => listing.readSync(),
                  closeSync: () => {
                    listing.closeSync();
                    fs.rmdirSync(file);
                    fs.renameSync(`${String(file)}-ours`, file);
                  }
                };
              };
            }
          });

          const failure = await staged(targetPath, { files, stage }).then(() => undefined, (error: unknown) => error);

          // Read through the descriptor it holds, never by name, where another account can rename in its folder.
          assert.strictEqual(standIn, 0, `stage ${stage}`);
          assert.ok(directoryReads.answered > answered);
          if (something) {
            assert.match(failureOf(failure), /temporary directory was replaced/);
            assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'old database bytes');
          } else {
            assert.strictEqual(failure, undefined, String(failure));
            assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes');
          }
          assert.deepStrictEqual(stagesLeft(), []);
        });
      }
    });

    it('copies nothing when another file is under its snapshot\'s name', async () => {
      await withScratchDirectory(async (directory) => {
        const folder = await shared(directory);
        const targetPath = path.join(folder, 'new.db');
        let written = 0;
        const other = withCall('lstatSync', (real) => (file: fs.PathLike, options?: fs.StatSyncOptions) => {
          const stats = real.lstatSync(file, options) as fs.BigIntStats;
          // The snapshot under its name in the private directory, not the destination of the same name.
          if (path.basename(String(file)) !== 'new.db' || path.dirname(String(file)) === fs.realpathSync(folder)) return stats;
          return new Proxy(stats, {
            get(given, name) {
              if (name === 'ino') return given.ino + 1n;
              const value = Reflect.get(given, name);
              return typeof value === 'function' ? value.bind(given) : value;
            }
          });
        });
        const counting = withCopyHandle((handle) => ({
          write: (async (...args: unknown[]) => {
            written++;
            return (handle.write as (...given: unknown[]) => Promise<unknown>)(...args);
          }) as fs.promises.FileHandle['write']
        }));
        const files = new Proxy(other, { get: (given, key) => (key === 'promises' ? counting.promises : Reflect.get(given, key)) });

        const failure = await staged(targetPath, { files }).then(() => undefined, (error: unknown) => error);

        assert.match(failureOf(failure), /temporary directory was replaced/);
        assert.strictEqual(written, 0);
        assert.strictEqual(fs.existsSync(targetPath), false);
        assert.deepStrictEqual(stagesLeft(), []);
      });
    });

    it('leaves alone a directory under its private directory\'s name that is not the one it made', async (t) => {
      await withScratchDirectory(async (directory) => {
        const folder = await shared(directory);
        const targetPath = path.join(folder, 'database.db');
        await fs.promises.writeFile(targetPath, 'old database bytes');
        let put = '';
        const files = aroundRenaming(t, (rename) => {
          const done = rename();
          if (put !== '') return done;
          // The emptied directory moved away, and another empty one put under its name.
          put = privateDirectoryOf(folder, 'database.db');
          fs.renameSync(put, `${put}-ours`);
          fs.mkdirSync(put);
          return done;
        });
        const log: string[] = [];

        await staged(targetPath, { files, log });

        assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes');
        assert.strictEqual(fs.statSync(put).isDirectory(), true, 'the directory put there is not removed');
        const remains = log.filter((message) => /remains/.test(message));
        if (process.platform === 'darwin') {
          // Found by its number, the emptied directory is removed where it was moved.
          assert.deepStrictEqual(remains, []);
          assert.strictEqual(fs.existsSync(`${put}-ours`), false);
        } else {
          assert.strictEqual(remains.length, 1);
          assert.ok(remains[0].startsWith('Database saved, but its temporary directory remains: ') && remains[0].endsWith(path.basename(put)), remains[0]);
        }
      });
    });

    it('renames only the file it made, from the directory it made', { skip: NO_FILE_SYMLINKS || ownDirectory.skip }, async (t) => {
      await withScratchDirectory(async (directory) => {
        const folder = await shared(directory);
        // Another directory, with a file of the destination's name in it.
        const elsewhere = path.join(directory, 'elsewhere');
        await fs.promises.mkdir(elsewhere, { mode: 0o700 });
        const other = path.join(elsewhere, 'database.db');
        await fs.promises.writeFile(other, 'another file of this account', { mode: 0o600 });
        const before = fs.statSync(other, { bigint: true });
        const targetPath = path.join(folder, 'database.db');
        await fs.promises.writeFile(targetPath, 'old database bytes');
        const files = aroundRenaming(t, ledElsewhere(folder, 'database.db', elsewhere));

        const failure = await staged(targetPath, { files }).then(() => undefined, (error: unknown) => error);

        // What is where the name led stays there, as it was.
        assert.deepStrictEqual(await fs.promises.readdir(elsewhere), ['database.db']);
        const now = fs.statSync(other, { bigint: true });
        assert.deepStrictEqual([now.dev, now.ino], [before.dev, before.ino]);
        assert.strictEqual(await fs.promises.readFile(other, 'utf8'), 'another file of this account');
        if (throughDescriptor) {
          // Renamed out of the directory itself, whatever its name led to: the save is done.
          assert.strictEqual(failure, undefined);
          assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes');
        } else {
          // The helper process found itself in another directory than the one made, and renamed nothing.
          assert.match(failureOf(failure), /temporary directory was replaced/);
          assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'old database bytes');
        }
        assert.deepStrictEqual(await fs.promises.readdir(folder), ['database.db']);
        assert.deepStrictEqual(stagesLeft(), []);
      });
    });

    it('looks at its destination again from inside its directory, right before the rename', {
      skip: throughDescriptor && 'only where no path through a descriptor is to be had'
    }, async (t) => {
      for (const existing of [true, false]) {
        await withScratchDirectory(async (directory) => {
          const folder = await shared(directory);
          const targetPath = path.join(folder, 'database.db');
          if (existing) await fs.promises.writeFile(targetPath, 'old database bytes');
          // Written by another program right before the rename.
          const files = aroundRenaming(t, (rename) => {
            fs.writeFileSync(targetPath, 'bytes of another program');
            return rename();
          });

          const failure = await staged(targetPath, { files }).then(() => undefined, (error: unknown) => error);
          t.mock.restoreAll();

          assert.match(failureOf(failure), /Database save target changed during the save/, String(existing));
          assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'bytes of another program');
          assert.deepStrictEqual(await fs.promises.readdir(folder), ['database.db']);
          assert.deepStrictEqual(stagesLeft(), []);
        });
      }
    });

    /** A destination in a folder of this account's own, inside one every account can write. */
    const inSharedFolder = async (directory: string, existing: boolean): Promise<{ open: string; inner: string; targetPath: string }> => {
      const open = await shared(directory);
      const inner = path.join(open, 'inner');
      await fs.promises.mkdir(inner, { mode: 0o755 });
      const targetPath = path.join(fs.realpathSync(inner), 'database.db');
      if (existing) await fs.promises.writeFile(targetPath, 'old database bytes', { mode: 0o600 });
      return { open, inner, targetPath };
    };

    it('saves into a folder of its own inside one every account can write', async () => {
      for (const existing of [true, false]) for (const stage of [true, false]) {
        await withScratchDirectory(async (directory) => {
          const { inner, targetPath } = await inSharedFolder(directory, existing);
          const log: string[] = [];

          const { result } = await staged(targetPath, { stage, log });

          const about = `${existing ? 'existing' : 'new'} destination, ${stage ? 'written by another program' : 'written by an engine in this process'}`;
          assertInstalled(result, targetPath, false);
          assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes', about);
          assert.strictEqual((await fs.promises.stat(targetPath)).mode & 0o777, existing ? 0o600 : 0o644, about);
          assert.deepStrictEqual(await fs.promises.readdir(inner), ['database.db'], about);
          assert.deepStrictEqual(log, [], about);
          assert.deepStrictEqual(stagesLeft(), [], about);
        });
      }
    });

    for (const existing of [true, false]) for (const stage of [true, false]) {
      it(`renames its snapshot into the folder it made its directory in (${existing ? 'existing' : 'new'} destination, ${stage ? 'written by another program' : 'written by an engine in this process'})`, async (t) => {
        await withScratchDirectory(async (directory) => {
          const { open, inner, targetPath } = await inSharedFolder(directory, existing);
          const away = path.join(open, 'inner-away');
          const other = path.join(open, 'other');
          await fs.promises.mkdir(other, { mode: 0o777 });
          // The destination's folder and another one exchanged at the rename.
          const exchange = `fs.renameSync(${JSON.stringify(inner)},${JSON.stringify(away)});fs.renameSync(${JSON.stringify(other)},${JSON.stringify(inner)});`;
          const spawnSync = childProcess.spawnSync;
          t.mock.method(childProcess, 'spawnSync', ((...args: unknown[]) => {
            const given = args[1] as string[];
            if (args[0] === process.execPath && String(given[1]).includes('renameSync')) {
              const at = 'let r=null;try{fs.renameSync(';
              assert.ok(given[1].includes(at));
              args[1] = [given[0], given[1].replace(at, () => exchange + at), ...given.slice(2)];
            }
            return (spawnSync as (...all: unknown[]) => unknown)(...args);
          }) as typeof childProcess.spawnSync);
          const files = withCall('renameSync', (real) => (from: fs.PathLike, to: fs.PathLike) => {
            real.renameSync(inner, away);
            real.renameSync(other, inner);
            real.renameSync(from, to);
          });

          await staged(targetPath, { files, stage });

          assert.strictEqual(await fs.promises.readFile(path.join(away, 'database.db'), 'utf8'), 'new database bytes', 'the folder it was made in has the saved database');
          assert.deepStrictEqual(await fs.promises.readdir(inner), [], 'nothing of the save is in the other folder');
          assert.deepStrictEqual(stagesLeft(), []);
        });
      });
    }

    /**
     * A destination in a folder of this account's own inside one every account can write, and file calls
     * that exchange that folder with another one. The opens that make or take the save's file beside the
     * destination are counted in `copies`.
     */
    const withExchangedFolder = async (directory: string) => {
      const { open, inner, targetPath } = await inSharedFolder(directory, false);
      const away = path.join(open, 'inner-away');
      const other = path.join(open, 'other');
      await fs.promises.mkdir(other, { mode: 0o777 });
      const folder = path.dirname(targetPath);
      const prefix = path.join(folder, '.database.db.sqlite-explorer-');
      // Which folder is under the destination folder's name: its own, or the other one.
      let under = 'own' as 'own' | 'other';
      const put = (which: 'own' | 'other'): void => {
        if (under === which) return;
        if (which === 'other') {
          fs.renameSync(inner, away);
          fs.renameSync(other, inner);
        } else {
          fs.renameSync(inner, other);
          fs.renameSync(away, inner);
        }
        under = which;
      };
      const copies: string[] = [];
      const files = new Proxy(fs, {
        get(real, key) {
          if (key === 'promises') {
            return new Proxy(real.promises, {
              get(promises, name) {
                if (name !== 'open') return Reflect.get(promises, name);
                return (file: fs.PathLike, flags: unknown, ...rest: unknown[]) => {
                  if (isCopyOpen(flags)) copies.push(String(file));
                  return (promises.open as (...given: unknown[]) => Promise<fs.promises.FileHandle>)(file, flags, ...rest);
                };
              }
            });
          }
          if (key !== 'mkdtempSync' && key !== 'lstatSync' && key !== 'openSync') return Reflect.get(real, key);
          return (file: fs.PathLike, ...rest: unknown[]) => {
            if (String(file).startsWith(prefix)) put('other');
            else if (String(file) === folder) put('own');
            return (Reflect.get(real, key) as (...given: unknown[]) => unknown)(file, ...rest);
          };
        }
      });
      return {
        targetPath,
        files,
        copies,
        /** Where the folder of the destination's own, and the other one, are now. */
        where: () => (under === 'own' ? { own: inner, other } : { own: away, other: inner })
      };
    };

    it('renames its snapshot only into the folder the destination\'s path resolved to', async () => {
      for (const stage of [true, false]) {
        await withScratchDirectory(async (directory) => {
          const { targetPath, files, where } = await withExchangedFolder(directory);

          const failure = await staged(targetPath, { files, stage }).then(() => undefined, (error: unknown) => error);

          const about = stage ? 'written by another program' : 'written by an engine in this process';
          assert.deepStrictEqual(fs.readdirSync(where().other).filter((name) => !name.startsWith('.database.db.sqlite-explorer-')), [], about);
          if (failure !== undefined) assert.match(failureOf(failure), /Database save target changed during the save|temporary directory was replaced/, about);
          else assert.strictEqual(fs.readFileSync(path.join(where().own, 'database.db'), 'utf8'), 'new database bytes', about);
        });
      }
    });

    it('renames its snapshot only while its directory is in the destination\'s folder', async (t) => {
      for (const stage of [true, false]) {
        await withScratchDirectory(async (directory) => {
          const { open, inner, targetPath } = await inSharedFolder(directory, false);
          const away = path.join(open, 'inner-away');
          const other = path.join(open, 'other');
          await fs.promises.mkdir(other, { mode: 0o777 });
          const folder = path.dirname(targetPath);
          const prefix = path.join(folder, '.database.db.sqlite-explorer-');
          // The save's directory is moved into the other folder.
          let moved = false;
          let under = 'own' as 'own' | 'other';
          const put = (which: 'own' | 'other'): void => {
            if (under === which) return;
            if (which === 'other') {
              fs.renameSync(inner, away);
              fs.renameSync(other, inner);
            } else {
              fs.renameSync(inner, other);
              fs.renameSync(away, inner);
            }
            under = which;
          };
          const files = new Proxy(fs, {
            get(real, key) {
              if (key !== 'lstatSync' && key !== 'statSync' && key !== 'openSync') return Reflect.get(real, key);
              return (file: fs.PathLike, ...rest: unknown[]) => {
                if (!moved && String(file) === folder) {
                  const made = real.readdirSync(inner).find((name) => name.startsWith('.database.db.sqlite-explorer-'));
                  if (made !== undefined && real.readdirSync(path.join(inner, made)).length > 0) {
                    real.renameSync(path.join(inner, made), path.join(other, made));
                    moved = true;
                  }
                }
                if (moved && String(file).startsWith(prefix)) put('other');
                else if (String(file) === folder) put('own');
                return (Reflect.get(real, key) as (...given: unknown[]) => unknown)(file, ...rest);
              };
            }
          });
          const spawnSync = childProcess.spawnSync;
          t.mock.method(childProcess, 'spawnSync', ((...args: unknown[]) => {
            if (moved && args[0] === process.execPath && String((args[1] as string[])[1]).includes('renameSync')) put('other');
            return (spawnSync as (...all: unknown[]) => unknown)(...args);
          }) as typeof childProcess.spawnSync);

          const failure = await staged(targetPath, { files, stage }).then(() => undefined, (error: unknown) => error);

          const about = stage ? 'written by another program' : 'written by an engine in this process';
          assert.ok(moved, about);
          assert.deepStrictEqual(fs.readdirSync(under === 'other' ? inner : other).filter((name) => !name.startsWith('.database.db.sqlite-explorer-')), [], about);
          assert.match(failureOf(failure), /Database save target changed during the save/, about);
          t.mock.restoreAll();
        });
      }
    });

    it('writes nothing beside its destination in a directory that is not in the destination\'s folder', async () => {
      for (const stage of [true, false]) {
        await withScratchDirectory(async (directory) => {
          const { targetPath, files, copies, where } = await withExchangedFolder(directory);
          const handed: string[] = [];

          const failure = await staged(targetPath, {
            files,
            stage,
            write: async (given) => {
              handed.push(given);
              await fs.promises.writeFile(given, 'new database bytes', { flag: 'wx', mode: 0o644 });
            }
          }).then(() => undefined, (error: unknown) => error);

          const about = stage ? 'written by another program' : 'written by an engine in this process';
          assert.deepStrictEqual(copies, [], `no file beside the destination was made or taken to be written (${about})`);
          assert.deepStrictEqual(handed.filter((given) => !underTemporaryFolder(given)), [], `the engine was given no path beside the destination (${about})`);
          assert.deepStrictEqual(fs.readdirSync(where().other).filter((name) => !name.startsWith('.database.db.sqlite-explorer-')), [], about);
          assert.match(failureOf(failure), /temporary directory was replaced/, about);
        });
      }
    });

    it('names the destination by its path when its rename is refused', { skip: process.getuid?.() === 0 && 'an account that may write in every folder' }, async (t) => {
      await withScratchDirectory(async (directory) => {
        const { inner, targetPath } = await inSharedFolder(directory, true);
        // The folder read-only while the snapshot is renamed.
        const files = aroundRenaming(t, (rename) => {
          fs.chmodSync(inner, 0o555);
          try {
            return rename();
          } finally {
            fs.chmodSync(inner, 0o755);
          }
        });

        const failure = await staged(targetPath, { files }).then(() => undefined, (error: unknown) => error);

        // As where the rename goes by name: the snapshot as it was reached, the destination by its path.
        const quoted = (text: string): string => text.replace(/[.*+?^$()|[\]{}\\]/g, '\\$&');
        assert.match(failureOf(failure), new RegExp(
          `^EACCES: permission denied, rename '${throughDescriptor ? '/proc/self/fd/\\d+/' : ''}database\\.db' -> '${quoted(targetPath)}'$`
        ));
        assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'old database bytes');
        assert.deepStrictEqual(await fs.promises.readdir(inner), ['database.db']);
        assert.deepStrictEqual(stagesLeft(), []);
      });
    });

    it('says so when its snapshot cannot be closed after a failure, and cleans up all the same', async () => {
      await withScratchDirectory(async (directory) => {
        const folder = await shared(directory);
        const targetPath = path.join(folder, 'database.db');
        await fs.promises.writeFile(targetPath, 'old database bytes');
        let closes = 0;
        const files = withCopyHandle((handle) => ({
          write: (async () => { throw new Error('the disk went away'); }) as unknown as fs.promises.FileHandle['write'],
          close: (async () => {
            await handle.close();
            if (closes++ === 0) throw new Error('close failed');
          }) as fs.promises.FileHandle['close']
        }));
        const log: string[] = [];

        const failure = await staged(targetPath, { files, log }).then(() => undefined, (error: unknown) => error);

        assert.strictEqual((failure as Error)?.message, 'the disk went away');
        assert.deepStrictEqual(log.filter((message) => /close/.test(message)), ['Failed to close temporary database snapshot.']);
        assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'old database bytes');
        assert.deepStrictEqual(await fs.promises.readdir(folder), ['database.db']);
        assert.deepStrictEqual(stagesLeft(), []);
      });
    });

    it('refuses when the folder under the destination\'s path is on another device, or cannot be looked at, at a later look', async () => {
      for (const change of ['another device', 'no access'] as const) {
        await withScratchDirectory(async (directory) => {
          const folder = await shared(directory);
          const targetPath = path.join(folder, 'database.db');
          await fs.promises.writeFile(targetPath, 'old database bytes');
          const resolved = fs.realpathSync(folder);
          const files = withCall('lstatSync', (real) => (file: fs.PathLike, options?: fs.StatSyncOptions) => {
            if (String(file) !== resolved) return real.lstatSync(file, options);
            if (change === 'no access') throw Object.assign(new Error('EACCES: permission denied, lstat'), { code: 'EACCES' });
            const stats = real.lstatSync(file, options) as fs.BigIntStats;
            return new Proxy(stats, {
              get(given, name) {
                if (name === 'dev') return given.dev + 1n;
                const value = Reflect.get(given, name);
                return typeof value === 'function' ? value.bind(given) : value;
              }
            });
          });

          const failure = await staged(targetPath, { files }).then(() => undefined, (error: unknown) => error);

          assert.match(failureOf(failure), /Database save target changed during the save/, change);
          const first = failure instanceof AggregateError ? failure.errors[0] as Error : failure as Error;
          // Why the folder could not be looked at is kept, for whoever reads the log.
          assert.strictEqual((first.cause as NodeJS.ErrnoException | undefined)?.code, change === 'no access' ? 'EACCES' : undefined);
          assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'old database bytes');
          assert.deepStrictEqual(await fs.promises.readdir(folder), ['database.db']);
          assert.deepStrictEqual(stagesLeft(), []);
        });
      }
    });

    it('takes a temporary folder that only this account\'s own group can write, and not one another account\'s group can', {
      skip: (process.platform !== 'linux' && 'the rule for a group of one\'s own is for Linux') || (!fs.existsSync('/usr/bin/getfacl') && 'needs getfacl')
    }, async () => {
      await withScratchDirectory(async (directory) => {
        const folder = await shared(directory);
        const targetPath = path.join(folder, 'database.db');
        await fs.promises.writeFile(targetPath, 'old database bytes');
        const inner = path.join(directory, 'group-writable');
        await fs.promises.mkdir(inner);
        await fs.promises.chmod(inner, 0o775);
        process.env.TMPDIR = inner;
        const { candidatePath } = await staged(targetPath, { files: ownGroup(inner) });

        assert.strictEqual(path.dirname(path.dirname(candidatePath)), fs.realpathSync(inner));
        assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes');
        await assert.rejects(
          staged(targetPath, { files: ownGroup(inner, 'someone') }),
          /Other accounts may be able to rename what is in '.*shared', which the destination is in or under, and in '.*group-writable'/
        );
        assert.deepStrictEqual(await fs.promises.readdir(inner), []);
      });
    });
  });

  it('atomically replaces an existing target with the produced snapshot', async () => {
    await withScratchDirectory(async (directory) => {
      const targetPath = path.join(directory, 'database.db');
      const replacementBytes = Buffer.from('replacement database bytes');
      let temporaryPath: string | undefined;
      await fs.promises.writeFile(targetPath, 'old database bytes');

      const result = await writeDatabaseSnapshotAtomically(
        fs,
        undefined,
        targetPath,
        async (candidatePath) => {
          temporaryPath = candidatePath;
          await fs.promises.writeFile(candidatePath, replacementBytes);
        }
      );

      assertInstalled(result, targetPath, false);
      assert.deepStrictEqual(await fs.promises.readFile(targetPath), replacementBytes);
      assert.ok(temporaryPath, 'the producer should receive a temporary path');
      assert.strictEqual(await pathExists(temporaryPath), false);
      await assertNoAtomicTemporaryFiles(directory);
    });
  });

  it('replaces a target on a path past 260 characters', async () => {
    await withScratchDirectory(async (directory) => {
      let deep = directory;
      while (deep.length < 300) deep = path.join(deep, 'd'.repeat(40));
      await fs.promises.mkdir(deep, { recursive: true, mode: 0o755 });
      const targetPath = path.join(deep, 'database.db');
      // A real database, so that the save takes SQLite's lock on it first. In
      // its extended form: SQLite does not open so long a path on Windows as given.
      const existing = new DatabaseSync(path.toNamespacedPath(targetPath));
      try { existing.exec('CREATE TABLE old(x)'); } finally { existing.close(); }
      let temporaryPath = '';

      const result = await writeDatabaseSnapshotAtomically(
        fs,
        undefined,
        targetPath,
        async (candidatePath) => {
          temporaryPath = candidatePath;
          await fs.promises.writeFile(candidatePath, 'replacement database bytes');
        }
      );

      assertInstalled(result, targetPath, false);
      assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'replacement database bytes');
      // The snapshot's path is an ordinary one, as the engines are given elsewhere.
      assert.strictEqual(folderOf(temporaryPath), await fs.promises.realpath(deep));
      assert.deepStrictEqual(await fs.promises.readdir(deep), ['database.db']);
    });
  });

  it('rewords only the refusal Windows gives for a target it will not replace', () => {
    const target = 'C:\\data\\app.db';
    for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
      const refusal = Object.assign(new Error(`${code}: operation not permitted, rename`), { code });
      const reworded = refusedReplacement(refusal, target, 'win32') as NodeJS.ErrnoException;
      assert.match(reworded.message, /refused to replace 'C:\\data\\app\.db'.*another program has the file open.*was not changed/s);
      assert.strictEqual(reworded.cause, refusal);
      assert.strictEqual(reworded.code, code);
      // The program may let go in a moment; the unworded error says nothing of the kind.
      assert.strictEqual(isMomentary(reworded), true);
      assert.strictEqual(isMomentary(refusal), false);
      assert.strictEqual(refusedReplacement(refusal, target, 'linux'), refusal);
      assert.strictEqual(refusedReplacement(refusal, target, 'darwin'), refusal);
    }
    const missing = Object.assign(new Error('ENOENT: no such file or directory, rename'), { code: 'ENOENT' });
    assert.strictEqual(refusedReplacement(missing, target, 'win32'), missing);
  });

  it('gives a mode\'s group bits only to the group they were given with', { skip: process.platform === 'win32' && 'a new file is given no owner on Windows' }, async () => {
    const refused = (call: string): Error => Object.assign(new Error(`EPERM: operation not permitted, ${call}`), { code: 'EPERM' });
    /** A new file of group `gid` that takes or refuses its owner, its group alone and its mode as each case says. */
    const handle = (given: { gid: number; owner?: boolean; group?: boolean; retry?: Error; groupOnly?: boolean; fixedMode?: number }): TemporaryMetadataHandle & { calls: string[] } => {
      const calls: string[] = [];
      const file: TemporaryMetadataHandle & { calls: string[] } = {
        calls,
        chown: async (uid: number, gid: number) => {
          calls.push(`chown ${uid} ${gid}`);
          if (uid === -1 && given.retry) throw given.retry;
          if (!(uid === -1 ? given.group : given.owner)) throw refused('fchown');
        },
        chmod: async (mode: number) => {
          calls.push(`chmod ${mode.toString(8)}`);
          // As a filesystem that keeps no modes: every file has the one given here.
          if (given.fixedMode !== undefined) throw refused('fchmod');
        }
      };
      // As the exporter's handle, which tells the group and nothing else.
      if (given.groupOnly) Object.assign(file, { group: async () => given.gid });
      else file.stat = async () => ({ mode: given.fixedMode ?? 0o600, gid: given.gid });
      return file;
    };
    const old = (mode: number) => ({ mode, ownership: { uid: 4001, gid: 4002 } });

    // Owner and group taken: the old mode as it is.
    let file = handle({ gid: 4003, owner: true });
    assert.strictEqual(await restoreTemporaryMetadata(file, old(0o664)), undefined);
    assert.deepStrictEqual(file.calls, ['chown 4001 4002', 'chmod 664']);

    // The owner refused, and the new file has the old group already: the old mode as it is.
    for (const groupOnly of [false, true]) {
      file = handle({ gid: 4002, groupOnly });
      assert.notStrictEqual(await restoreTemporaryMetadata(file, old(0o660)), undefined);
      assert.deepStrictEqual(file.calls, ['chown 4001 4002', 'chmod 660']);
    }

    // The owner refused and the group alone taken: the old mode as it is, and the owner reported.
    file = handle({ gid: 4003, group: true });
    const failure = await restoreTemporaryMetadata(file, old(0o664));
    assert.deepStrictEqual([failure?.uid, failure?.gid], [4001, 4002]);
    assert.match(String(failure?.error), /fchown/);
    assert.deepStrictEqual(file.calls, ['chown 4001 4002', 'chown -1 4002', 'chmod 664']);

    // Neither taken: the group the new file has gets what others get.
    for (const [mode, narrowed] of [[0o660, 0o600], [0o640, 0o600], [0o664, 0o644], [0o675, 0o655], [0o604, 0o604], [0o777, 0o777]]) {
      for (const groupOnly of [false, true]) {
        file = handle({ gid: 4003, groupOnly });
        assert.notStrictEqual(await restoreTemporaryMetadata(file, old(mode)), undefined);
        assert.deepStrictEqual(file.calls, ['chown 4001 4002', 'chown -1 4002', `chmod ${narrowed.toString(8)}`], `${mode.toString(8)}, group only ${groupOnly}`);
      }
    }

    // Neither taken, and the entries set between owner and mode have a mask: the mode's group bits are that mask.
    file = handle({ gid: 4003 });
    await restoreTemporaryMetadata(file, old(0o660), () => 6);
    assert.deepStrictEqual(file.calls, ['chown 4001 4002', 'chown -1 4002', 'chmod 660']);
    file = handle({ gid: 4003 });
    await restoreTemporaryMetadata(file, old(0o604), () => 4);
    assert.deepStrictEqual(file.calls, ['chown 4001 4002', 'chown -1 4002', 'chmod 644']);
    file = handle({ gid: 4003 });
    await restoreTemporaryMetadata(file, old(0o660), () => undefined);
    assert.deepStrictEqual(file.calls, ['chown 4001 4002', 'chown -1 4002', 'chmod 600']);
    // Neither taken, and the entries were read but none was set for the old group: others get no more than it had.
    for (const [mode, narrowed] of [[0o604, 0o600], [0o602, 0o600], [0o646, 0o644], [0o664, 0o644], [0o675, 0o655]]) {
      file = handle({ gid: 4003 });
      await restoreTemporaryMetadata(file, old(mode), () => undefined);
      assert.deepStrictEqual(file.calls, ['chown 4001 4002', 'chown -1 4002', `chmod ${narrowed.toString(8)}`], mode.toString(8));
    }
    // No program could read them: as before.
    file = handle({ gid: 4003 });
    await restoreTemporaryMetadata(file, old(0o604), () => null);
    assert.deepStrictEqual(file.calls, ['chown 4001 4002', 'chown -1 4002', 'chmod 604']);
    // The group kept: nothing narrowed.
    file = handle({ gid: 4002 });
    await restoreTemporaryMetadata(file, old(0o604), () => undefined);
    assert.deepStrictEqual(file.calls, ['chown 4001 4002', 'chmod 604']);
    // The group kept: the group bits are the entries' mask too (the old owner's entry can widen it), and without one the old mode.
    file = handle({ gid: 4002 });
    await restoreTemporaryMetadata(file, old(0o604), () => 6);
    assert.deepStrictEqual(file.calls, ['chown 4001 4002', 'chmod 664']);
    file = handle({ gid: 4002 });
    await restoreTemporaryMetadata(file, old(0o604), () => undefined);
    assert.deepStrictEqual(file.calls, ['chown 4001 4002', 'chmod 604']);

    // Entries that refused other accounts were not set: others, and a group that is not the old one, get no more than those gave, and the log says so.
    const warned: string[] = [];
    const warn = (message: string): void => { warned.push(message); };
    file = handle({ gid: 4002, owner: true });
    await restoreTemporaryMetadata(file, old(0o664), () => ({ group: 6, other: 0 }), warn);
    assert.deepStrictEqual(file.calls, ['chown 4001 4002', 'chmod 660']);
    file = handle({ gid: 4003 });
    await restoreTemporaryMetadata(file, old(0o666), () => ({ other: 4 }), warn);
    assert.deepStrictEqual(file.calls, ['chown 4001 4002', 'chown -1 4002', 'chmod 644']);
    // Others cut to what the old group had: said as well.
    file = handle({ gid: 4003 });
    await restoreTemporaryMetadata(file, old(0o604), () => undefined, warn);
    assert.deepStrictEqual(file.calls, ['chown 4001 4002', 'chown -1 4002', 'chmod 600']);
    // The group kept and its bits cut: said as well.
    file = handle({ gid: 4002, owner: true });
    await restoreTemporaryMetadata(file, old(0o640), () => 0, warn);
    assert.deepStrictEqual(file.calls, ['chown 4001 4002', 'chmod 600']);
    await restoreTemporaryMetadata(handle({ gid: 4002, owner: true }), old(0o664), () => ({ group: 4, other: 4 }), warn);
    assert.deepStrictEqual(warned.map((message) => message.match(/mode (\d+) -> (\d+)/)?.slice(1).join(' -> ')), ['664 -> 660', '666 -> 644', '604 -> 600', '640 -> 600', '664 -> 644']);
    // Nothing said where other accounts keep what they had.
    warned.length = 0;
    await restoreTemporaryMetadata(handle({ gid: 4002, owner: true }), old(0o664), () => ({ group: 6, other: 4 }), warn);
    await restoreTemporaryMetadata(handle({ gid: 4002, owner: true }), old(0o604), () => 6, warn);
    await restoreTemporaryMetadata(handle({ gid: 4003 }), old(0o604), () => null, warn);
    await restoreTemporaryMetadata(handle({ gid: 4003 }), old(0o664), () => 6, warn);
    assert.deepStrictEqual(warned, []);

    // A filesystem that keeps no modes: the old mode goes through, with the old group or another; any other mode does not.
    await restoreTemporaryMetadata(handle({ gid: 4002, fixedMode: 0o660 }), old(0o660));
    const kept = await restoreTemporaryMetadata(handle({ gid: 4003, fixedMode: 0o660 }), old(0o660));
    assert.match(String(kept?.error), /fchown/);
    await assert.rejects(restoreTemporaryMetadata(handle({ gid: 4003, fixedMode: 0o640 }), old(0o660)), /fchmod/);
    await assert.rejects(restoreTemporaryMetadata(handle({ gid: 4002, fixedMode: 0o600 }), old(0o660)), /fchmod/);

    // Any other answer to the group alone is a group not kept, and the first refusal is the one reported.
    for (const code of ['EDQUOT', 'EIO']) {
      const retry = Object.assign(new Error(`${code}: fchown`), { code });
      file = handle({ gid: 4003, retry });
      const reported = await restoreTemporaryMetadata(file, old(0o660));
      assert.match(String(reported?.error), /EPERM/, code);
      assert.deepStrictEqual(file.calls, ['chown 4001 4002', 'chown -1 4002', 'chmod 600'], code);
      file = handle({ gid: 4003, retry });
      await restoreTemporaryMetadata(file, old(0o660), () => 6);
      assert.deepStrictEqual(file.calls, ['chown 4001 4002', 'chown -1 4002', 'chmod 660'], code);
    }

    // A group that cannot be looked at is asked for alone.
    for (const group of [true, false]) {
      file = handle({ gid: 4003, group: true });
      const unreadable = async (): Promise<never> => { throw Object.assign(new Error('EIO: fstat'), { code: 'EIO' }); };
      if (group) Object.assign(file, { group: unreadable });
      else file.stat = unreadable;
      await restoreTemporaryMetadata(file, old(0o664));
      assert.deepStrictEqual(file.calls, ['chown 4001 4002', 'chown -1 4002', 'chmod 664'], `group() ${group}`);
    }
  });

  it('gives a new file of another group its owner, then the old file\'s entries, then its mode', ownDirectory, async (t) => {
    await withScratchDirectory(async (directory) => {
      // A group of this account's that a file made in the scratch folder does not get.
      await fs.promises.writeFile(path.join(directory, 'probe'), '');
      const madeGid = (await fs.promises.stat(path.join(directory, 'probe'))).gid;
      await fs.promises.rm(path.join(directory, 'probe'));
      const otherGid = process.getgroups?.().find((gid) => gid !== madeGid);
      if (otherGid === undefined) {
        t.skip('this account is in one group only');
        return;
      }
      const uid = process.getuid!();
      const withMask = ['user::rw-', 'user:1001:rw-', 'group::rw-', 'mask::rw-', 'other::---'];
      t.after(() => { accessEntryTools.use = null; });
      for (const refused of [true, false]) {
        const targetPath = path.join(directory, 'database.db');
        await fs.promises.writeFile(targetPath, 'old database bytes');
        fs.chownSync(targetPath, -1, otherGid);
        fs.chmodSync(targetPath, 0o660);
        const steps: string[] = [];
        let fresh = ['user::rw-', 'group::---', 'other::---'];
        const listings: AccessEntryTools = {
          readsByDescriptor: true,
          // The old file and the new one together, or the new one alone.
          read: (files) => (files.length === 2 ? [[...withMask], [...fresh]] : [[...fresh]]),
          write: (_fd, entries) => {
            steps.push(`entries ${entries.join(',')}`);
            // As `getfacl` prints them: by kind, then by id.
            const rank = (entry: string): number => ['user:', 'group:', 'mask:', 'other:'].findIndex((kind) => entry.startsWith(kind)) * 2
              + (/^[a-z]+::/.test(entry) ? 0 : 1);
            fresh = [...entries].sort((left, right) => rank(left) - rank(right) || Number(left.split(':')[1] || 0) - Number(right.split(':')[1] || 0));
            return true;
          }
        };
        // Such programs would answer for the folders too (none on macOS), so they are used from the owner on.
        accessEntryTools.use = null;
        const files = new Proxy(fs, {
          get(real, key) {
            if (key !== 'promises') return Reflect.get(real, key);
            return new Proxy(real.promises, {
              get(promises, name) {
                if (name !== 'open') return Reflect.get(promises, name);
                return async (file: fs.PathLike, flags: unknown, ...rest: unknown[]) => {
                  const handle = await (promises.open as (...given: unknown[]) => Promise<fs.promises.FileHandle>)(file, flags, ...rest);
                  if (flags !== 'r+' && !isCopyOpen(flags)) return handle;
                  return new Proxy(handle, {
                    get(given, property) {
                      if (property === 'chown') {
                        return async (owner: number, group: number) => {
                          steps.push(`chown ${owner} ${group}`);
                          accessEntryTools.use = listings;
                          if (refused) throw Object.assign(new Error('EPERM: operation not permitted, fchown'), { code: 'EPERM' });
                          await given.chown(owner, group);
                        };
                      }
                      if (property === 'chmod') {
                        return async (mode: number) => {
                          steps.push(`chmod ${mode.toString(8)}`);
                          await given.chmod(mode);
                        };
                      }
                      const value = Reflect.get(given, property);
                      return typeof value === 'function' ? value.bind(given) : value;
                    }
                  });
                };
              }
            });
          }
        });

        await writeDatabaseSnapshotAtomically(files, undefined, targetPath, async (candidate, mode) => {
          await fs.promises.writeFile(candidate, 'new database bytes', { flag: 'wx', mode });
        }, undefined, () => {});

        assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes');
        // The mode's group bits are the entries' mask.
        assert.deepStrictEqual(steps, refused
          ? [`chown ${uid} ${otherGid}`, `chown -1 ${otherGid}`, `entries user::rw-,user:1001:rw-,group::---,group:${otherGid}:rw-,mask::rw-,other::---`, 'chmod 660']
          : [`chown ${uid} ${otherGid}`, `entries ${withMask.join(',')}`, 'chmod 660']);
        assert.strictEqual((await fs.promises.stat(targetPath)).gid, refused ? madeGid : otherGid);
      }
    });
  });

  it('says when a new file of another group gives other accounts less than the old mode did', ownDirectory, async (t) => {
    await withScratchDirectory(async (directory) => {
      // A group of this account's that a file made in the scratch folder does not get.
      await fs.promises.writeFile(path.join(directory, 'probe'), '');
      const madeGid = (await fs.promises.stat(path.join(directory, 'probe'))).gid;
      await fs.promises.rm(path.join(directory, 'probe'));
      const otherGid = process.getgroups?.().find((gid) => gid !== madeGid);
      if (otherGid === undefined) {
        t.skip('this account is in one group only');
        return;
      }
      t.after(() => { accessEntryTools.use = null; });
      const rights = (bits: number): string => `${bits & 4 ? 'r' : '-'}${bits & 2 ? 'w' : '-'}${bits & 1 ? 'x' : '-'}`;
      const said: string[] = [];
      for (const mode of [0o604, 0o644]) {
        const targetPath = path.join(directory, 'database.db');
        await fs.promises.writeFile(targetPath, 'old database bytes');
        fs.chownSync(targetPath, -1, otherGid);
        fs.chmodSync(targetPath, mode);
        // Entries that are only the mode's, read and not set, on a new file that cannot have the old group.
        const plain = ['user::rw-', `group::${rights(mode >> 3)}`, `other::${rights(mode)}`];
        const readsOnly: AccessEntryTools = { readsByDescriptor: true, read: (files) => files.map(() => [...plain]), write: () => false };
        // Such programs would answer for the folders too, so they are used from the owner on.
        accessEntryTools.use = null;
        const files = new Proxy(fs, {
          get(real, key) {
            if (key !== 'promises') return Reflect.get(real, key);
            return new Proxy(real.promises, {
              get(promises, name) {
                if (name !== 'open') return Reflect.get(promises, name);
                return async (file: fs.PathLike, flags: unknown, ...rest: unknown[]) => {
                  const handle = await (promises.open as (...given: unknown[]) => Promise<fs.promises.FileHandle>)(file, flags, ...rest);
                  if (flags !== 'r+' && !isCopyOpen(flags)) return handle;
                  return new Proxy(handle, {
                    get(given, property) {
                      if (property === 'chown') {
                        return async () => {
                          accessEntryTools.use = readsOnly;
                          throw Object.assign(new Error('EPERM: operation not permitted, fchown'), { code: 'EPERM' });
                        };
                      }
                      const value = Reflect.get(given, property);
                      return typeof value === 'function' ? value.bind(given) : value;
                    }
                  });
                };
              }
            });
          }
        });
        await writeDatabaseSnapshotAtomically(files, undefined, targetPath, async (candidate, made) => {
          await fs.promises.writeFile(candidate, 'new database bytes', { flag: 'wx', mode: made });
        }, undefined, (level, message) => { said.push(`${level} ${message}`); });
        // Others get no more than the old group had; control: a mode whose group had what others have.
        assert.strictEqual((await fs.promises.stat(targetPath)).mode & 0o777, mode === 0o604 ? 0o600 : 0o644);
      }
      assert.deepStrictEqual(said.flatMap((line) => line.match(/^warn .*mode (\d+) -> (\d+)/)?.slice(1).join(' -> ') ?? []), ['604 -> 600']);
    });
  });

  it('gives the old file\'s group entries of its own where a new file has another group (macOS stored list)', async (t) => {
    if (process.platform !== 'darwin' || !fs.existsSync('/usr/bin/ruby')) {
      t.skip('macOS with the system Ruby');
      return;
    }
    await withScratchDirectory(async (directory) => {
      // A group of this account's that a file made in the scratch folder does not get.
      await fs.promises.writeFile(path.join(directory, 'probe'), '');
      const madeGid = (await fs.promises.stat(path.join(directory, 'probe'))).gid;
      await fs.promises.rm(path.join(directory, 'probe'));
      const otherGid = process.getgroups?.().find((gid) => gid !== madeGid && gid !== 12);
      if (otherGid === undefined) {
        t.skip('this account is in one group only');
        return;
      }
      const storedList = (file: string): string[] | undefined => {
        const fd = fs.openSync(file, 'r');
        try {
          return macStoredListTools!.read([{ fd, path: '' }])?.[0];
        } finally {
          fs.closeSync(fd);
        }
      };
      // What `chmod` stores for one entry: of that group's, the rights of a mode's read, and of its read and write.
      const control = path.join(directory, 'control');
      await fs.promises.writeFile(control, '');
      fs.chownSync(control, -1, otherGid);
      const groupName = childProcess.execFileSync('/usr/bin/stat', ['-f', '%Sg', control], { encoding: 'utf8' }).trim();
      const stored = (entry: string): string => {
        // Opened first: an entry that refuses read would refuse this account the opening.
        const fd = fs.openSync(control, 'r');
        try {
          childProcess.execFileSync('/bin/chmod', ['+a', entry, control]);
          const [[only, ...more]] = macStoredListTools!.read([{ fd, path: '' }])!;
          childProcess.execFileSync('/bin/chmod', ['-N', control]);
          assert.deepStrictEqual(more, []);
          return only;
        } finally {
          fs.closeSync(fd);
        }
      };
      const refusesRead = stored(`group:${groupName} deny read,readextattr`);
      assert.match(refusesRead, /^[0-9a-f]{32}0200000002020000$/);
      const allowsReadWrite = stored(`group:${groupName} allow read,readextattr,write,append,writeattr,writeextattr`);
      const refusesNobody = stored('user:nobody deny write');
      // The ids a save looks up for an old file's group and owner are the ones `chmod` stores for them.
      const ownName = childProcess.execFileSync('/usr/bin/id', ['-un'], { encoding: 'utf8' }).trim();
      const refusesSelf = stored(`user:${ownName} deny write`);
      assert.deepStrictEqual(macStoredListTools!.ids!(BigInt(otherGid), BigInt(process.getuid!())), { group: refusesRead.slice(0, 32), user: refusesSelf.slice(0, 32) });

      const save = async (mode: number, refused: boolean, entry?: boolean): Promise<{ gid: number; mode: number; list: string[] | undefined; shown: string[] }> => {
        const targetPath = path.join(directory, 'database.db');
        await fs.promises.rm(targetPath, { force: true });
        await fs.promises.writeFile(targetPath, 'old database bytes');
        fs.chownSync(targetPath, -1, otherGid);
        fs.chmodSync(targetPath, mode);
        if (entry) childProcess.execFileSync('/bin/chmod', ['+a', 'user:nobody deny write', targetPath]);
        const files = new Proxy(fs, {
          get(real, key) {
            if (key !== 'promises') return Reflect.get(real, key);
            return new Proxy(real.promises, {
              get(promises, name) {
                if (name !== 'open') return Reflect.get(promises, name);
                return async (file: fs.PathLike, flags: unknown, ...rest: unknown[]) => {
                  const handle = await (promises.open as (...given: unknown[]) => Promise<fs.promises.FileHandle>)(file, flags, ...rest);
                  if (flags !== 'r+' && !isCopyOpen(flags)) return handle;
                  return new Proxy(handle, {
                    get(given, property) {
                      if (property === 'chown' && refused) {
                        return async () => { throw Object.assign(new Error('EPERM: operation not permitted, fchown'), { code: 'EPERM' }); };
                      }
                      const value = Reflect.get(given, property);
                      return typeof value === 'function' ? value.bind(given) : value;
                    }
                  });
                };
              }
            });
          }
        });
        await writeDatabaseSnapshotAtomically(files, undefined, targetPath, async (candidate, given) => {
          await fs.promises.writeFile(candidate, 'new database bytes', { flag: 'wx', mode: given });
        }, undefined, () => {});
        const after = fs.statSync(targetPath);
        // `ls` shows the entries of a file this account may not open.
        const shown = childProcess.execFileSync('/bin/ls', ['-le', targetPath], { encoding: 'utf8' })
          .split('\n').flatMap((line) => /^ \d+: (.+)$/.exec(line)?.[1] ?? []);
        let list: string[] | undefined;
        try {
          list = storedList(targetPath);
        } catch {
          list = undefined;
        }
        return { gid: after.gid, mode: after.mode & 0o777, list, shown };
      };

      // This platform's own programs.
      accessEntryTools.use = undefined;
      t.after(() => { accessEntryTools.use = null; });
      const allowsShown = `group:${groupName} allow read,write,append,writeattr,readextattr,writeextattr`;
      assert.deepStrictEqual(await save(0o660, true), { gid: madeGid, mode: 0o600, list: [allowsReadWrite], shown: [allowsShown] });
      assert.deepStrictEqual(await save(0o660, true, true), { gid: madeGid, mode: 0o600, list: [refusesNobody, allowsReadWrite], shown: ['user:nobody deny write', allowsShown] });
      // Less than others: refused to the old group, whose members this account is one of, so it cannot open the file.
      assert.deepStrictEqual(await save(0o604, true), { gid: madeGid, mode: 0o604, list: undefined, shown: [`group:${groupName} deny read,readextattr`] });
      assert.throws(() => fs.readFileSync(path.join(directory, 'database.db')), { code: 'EACCES' });
      childProcess.execFileSync('/bin/chmod', ['-N', path.join(directory, 'database.db')]);
      assert.strictEqual(fs.readFileSync(path.join(directory, 'database.db'), 'utf8'), 'new database bytes');
      // Controls: what others have; the old file's group kept.
      assert.deepStrictEqual(await save(0o644, true), { gid: madeGid, mode: 0o644, list: [], shown: [] });
      assert.deepStrictEqual(await save(0o660, false), { gid: otherGid, mode: 0o660, list: [], shown: [] });
    });
  });

  it('leaves the old file\'s group no more than the old file gave it, and its owner what he had, on a new file of another owner and group (Linux kernel)', async (t) => {
    const programs = ['/usr/bin/setpriv', '/usr/bin/getfacl', '/usr/bin/setfacl'];
    if (process.platform !== 'linux' || process.getuid!() !== 0 || !programs.every((program) => fs.existsSync(program))) {
      t.skip('Linux, as root, with setpriv, getfacl and setfacl: the kernel is asked as other accounts');
      return;
    }
    await withDirectoryIn('/tmp', async (directory) => {
      fs.chmodSync(directory, 0o755);
      // Ids no account here has: the old owner and group, a member of that group, and an account in neither.
      const [owner, group, member, outsider] = [52100, 53100, 52102, 52107];
      const can = (file: string, uid: number, gid: number): string => {
        const opens = (redirect: string): boolean => childProcess.spawnSync('/usr/bin/setpriv', [
          `--reuid=${uid}`, `--regid=${gid}`, '--clear-groups', '--', '/bin/sh', '-c', `exec 3${redirect}"$1"`, 'sh', file
        ]).status === 0;
        return `${opens('<') ? 'r' : '-'}${opens('>>') ? 'w' : '-'}`;
      };
      const asked = (file: string) => ({ owner: can(file, owner, group), member: can(file, member, group), outsider: can(file, outsider, 53107) });
      // Control: the kernel looks at the entries only when the mode's group bits allow something.
      const control = path.join(directory, 'control');
      fs.writeFileSync(control, '');
      for (const [mask, member] of [['---', 'r-'], ['r--', '--']]) {
        childProcess.execFileSync('/usr/bin/setfacl', ['--set', `u::rw-,g::---,g:${group}:---,m::${mask},o::r--`, control]);
        assert.strictEqual(can(control, 52102, group), member, `mask ${mask}`);
      }
      const save = async (mode: number) => {
        const targetPath = path.join(directory, 'database.db');
        await fs.promises.rm(targetPath, { force: true });
        await fs.promises.writeFile(targetPath, 'old database bytes');
        fs.chownSync(targetPath, owner, group);
        fs.chmodSync(targetPath, mode);
        const before = asked(targetPath);
        const files = new Proxy(fs, {
          get(real, key) {
            if (key !== 'promises') return Reflect.get(real, key);
            return new Proxy(real.promises, {
              get(promises, name) {
                if (name !== 'open') return Reflect.get(promises, name);
                return async (file: fs.PathLike, flags: unknown, ...rest: unknown[]) => {
                  const handle = await (promises.open as (...given: unknown[]) => Promise<fs.promises.FileHandle>)(file, flags, ...rest);
                  if (flags !== 'r+' && !isCopyOpen(flags)) return handle;
                  return new Proxy(handle, {
                    get(given, property) {
                      // As for an account that is not root: neither the old owner nor the old group.
                      if (property === 'chown') return async () => { throw Object.assign(new Error('EPERM: operation not permitted, fchown'), { code: 'EPERM' }); };
                      const value = Reflect.get(given, property);
                      return typeof value === 'function' ? value.bind(given) : value;
                    }
                  });
                };
              }
            });
          }
        });
        accessEntryTools.use = undefined;
        try {
          await writeDatabaseSnapshotAtomically(files, undefined, targetPath, async (candidate, given) => {
            await fs.promises.writeFile(candidate, 'new database bytes', { flag: 'wx', mode: given });
          }, undefined, () => {});
        } finally {
          accessEntryTools.use = null;
        }
        assert.strictEqual(fs.statSync(targetPath).uid, 0);
        return { before, after: asked(targetPath) };
      };
      for (const mode of [0o604, 0o606, 0o640, 0o460]) {
        const { before, after } = await save(mode);
        assert.deepStrictEqual(after, before, mode.toString(8));
      }
    });
  });

  it('keeps each account\'s access when a group only this account is in owns the new file, the old owner keeps his where the group is kept, and others get no more than the old group where no entry is set (Linux kernel)', async (t) => {
    const programs = ['/usr/bin/setpriv', '/usr/bin/getfacl', '/usr/bin/setfacl'];
    if (process.platform !== 'linux' || process.getuid!() !== 0 || !programs.every((program) => fs.existsSync(program))) {
      t.skip('Linux, as root, with setpriv, getfacl and setfacl: the kernel is asked as other accounts');
      return;
    }
    await withDirectoryIn('/tmp', async (directory) => {
      fs.chmodSync(directory, 0o755);
      // Ids no account here has: the old owner and his group, a group the old file refuses, the group a folder hands down.
      const [owner, group, refused, handed] = [52100, 53100, 53103, 53101];
      const accounts: Record<string, [number, number[]]> = {
        owner: [owner, [group]], member: [52102, [group]], refusedAndHanded: [52103, [refused, handed]],
        handedOnly: [52104, [handed]], refusedOnly: [52105, [refused]], outsider: [52107, [53107]]
      };
      const can = (file: string, uid: number, groups: number[]): string => {
        const opens = (redirect: string): boolean => childProcess.spawnSync('/usr/bin/setpriv', [
          `--reuid=${uid}`, `--regid=${groups[0]}`, `--groups=${groups.join(',')}`, '--', '/bin/sh', '-c', `exec 3${redirect}"$1"`, 'sh', file
        ]).status === 0;
        return `${opens('<') ? 'r' : '-'}${opens('>>') ? 'w' : '-'}`;
      };
      const asked = (file: string) => Object.fromEntries(Object.entries(accounts).map(([name, [uid, groups]]) => [name, can(file, uid, groups)]));
      // Reads the entries as `getfacl` does and sets none, as where `setfacl` is missing or the filesystem keeps no entries.
      const readsOnly: AccessEntryTools = {
        readsByDescriptor: true,
        read: (listed) => {
          const result = childProcess.spawnSync('/usr/bin/getfacl', ['-c', '-p', '-n', '-E', '--', ...listed.map((_, index) => `/proc/self/fd/${index + 3}`)], {
            stdio: ['ignore', 'pipe', 'ignore', ...listed.map((each) => each.fd)], encoding: 'utf8'
          });
          return result.status === 0 ? result.stdout.split('\n\n').map((block) => block.split('\n').filter((line) => line !== '')).filter((block) => block.length > 0) : undefined;
        },
        write: () => false
      };
      const save = async (folder: string, mode: number, given: { groupAlone: boolean; entries?: string; tools?: AccessEntryTools | null }) => {
        const targetPath = path.join(folder, 'database.db');
        await fs.promises.rm(targetPath, { force: true });
        await fs.promises.writeFile(targetPath, 'old database bytes');
        fs.chownSync(targetPath, owner, group);
        fs.chmodSync(targetPath, mode);
        if (given.entries) childProcess.execFileSync('/usr/bin/setfacl', ['--set', given.entries, targetPath]);
        const before = asked(targetPath);
        const files = new Proxy(fs, {
          get(real, key) {
            if (key !== 'promises') return Reflect.get(real, key);
            return new Proxy(real.promises, {
              get(promises, name) {
                if (name !== 'open') return Reflect.get(promises, name);
                return async (file: fs.PathLike, flags: unknown, ...rest: unknown[]) => {
                  const handle = await (promises.open as (...given: unknown[]) => Promise<fs.promises.FileHandle>)(file, flags, ...rest);
                  if (flags !== 'r+' && !isCopyOpen(flags)) return handle;
                  return new Proxy(handle, {
                    get(opened, property) {
                      // As for an account that is not root: not the old owner, and the old group only where it is in it.
                      if (property === 'chown') {
                        return async (uid: number, gid: number) => {
                          if (uid !== -1 || !given.groupAlone) throw Object.assign(new Error('EPERM: operation not permitted, fchown'), { code: 'EPERM' });
                          await opened.chown(uid, gid);
                        };
                      }
                      const value = Reflect.get(opened, property);
                      return typeof value === 'function' ? value.bind(opened) : value;
                    }
                  });
                };
              }
            });
          }
        });
        accessEntryTools.use = given.tools;
        try {
          await writeDatabaseSnapshotAtomically(files, undefined, targetPath, async (candidate, made) => {
            await fs.promises.writeFile(candidate, 'new database bytes', { flag: 'wx', mode: made });
          }, undefined, () => {});
        } finally {
          accessEntryTools.use = null;
        }
        return { before, after: asked(targetPath), gid: fs.statSync(targetPath).gid, mode: fs.statSync(targetPath).mode & 0o777 };
      };
      // Every case is run before any is compared, so that each one that differs shows.
      const found: Record<string, unknown> = {};
      const wanted: Record<string, unknown> = {};
      // The old group kept: the old owner, in it, keeps what he had where the group had less than others.
      for (const mode of [0o604, 0o606]) {
        const { before, after, gid } = await save(directory, mode, { groupAlone: true });
        found[`kept ${mode.toString(8)}`] = { gid, after };
        wanted[`kept ${mode.toString(8)}`] = { gid: group, after: before };
      }
      // Control: the group had what others have, or more: no entry for him, so he has what his group has.
      for (const [mode, owns] of [[0o644, 'r-'], [0o640, 'r-'], [0o660, 'rw']] as const) {
        const { before, after } = await save(directory, mode, { groupAlone: true });
        found[`kept ${mode.toString(8)}`] = after;
        wanted[`kept ${mode.toString(8)}`] = { ...before, owner: owns };
      }
      // A folder that hands its group down to new files: the old file refuses a group whose members can be in that one too.
      const team = path.join(directory, 'team');
      fs.mkdirSync(team);
      fs.chownSync(team, 0, handed);
      fs.chmodSync(team, 0o2775);
      const refusing = `u::rw-,g::rw-,g:${refused}:---,m::rw-,o::r--`;
      const refusedGroup = await save(team, 0o664, { groupAlone: false, entries: refusing });
      // The group only this account is in.
      found['a group the old file refuses'] = { gid: refusedGroup.gid, after: refusedGroup.after };
      wanted['a group the old file refuses'] = { gid: 0, after: refusedGroup.before };
      // Control: where no entry refuses anything, the new file keeps the group its folder hands down.
      const plainGroup = await save(team, 0o664, { groupAlone: false });
      found['no entry refuses'] = { gid: plainGroup.gid, after: plainGroup.after };
      wanted['no entry refuses'] = { gid: handed, after: plainGroup.before };
      // Entries read and none set: others get no more than the old group had, so it gains nothing.
      const unset = await save(directory, 0o604, { groupAlone: false, tools: readsOnly });
      found['entries read, none set'] = { mode: unset.mode, member: unset.after.member, outsider: unset.after.outsider };
      wanted['entries read, none set'] = { mode: 0o600, member: '--', outsider: '--' };
      // Control: no program reads them: as before.
      const unread = await save(directory, 0o604, { groupAlone: false, tools: null });
      found['no programs'] = { mode: unread.mode, member: unread.after.member, outsider: unread.after.outsider };
      wanted['no programs'] = { mode: 0o604, member: 'r-', outsider: 'r-' };
      assert.deepStrictEqual(found, wanted);
    });
  });

  it('says what to do when the target cannot be replaced, and leaves it as it was', async () => {
    await withScratchDirectory(async (directory) => {
      const targetPath = path.join(directory, 'database.db');
      await fs.promises.writeFile(targetPath, 'old database bytes');
      const refusal = Object.assign(new Error("EPERM: operation not permitted, rename 'copy' -> 'database.db'"), { code: 'EPERM' });
      const refusing = { ...fs, renameSync: (() => { throw refusal; }) as typeof fs.renameSync } as typeof fs;

      await assert.rejects(
        writeDatabaseSnapshotAtomically(refusing, undefined, targetPath, async (candidatePath) => {
          await fs.promises.writeFile(candidatePath, 'replacement database bytes');
        }),
        (error: unknown) => {
          // Only Windows refuses to replace a file another program has open.
          if (process.platform === 'win32') {
            assert.match((error as Error).message, /another program has the file open/);
            assert.strictEqual((error as Error).cause, refusal);
            assert.strictEqual((error as NodeJS.ErrnoException).code, 'EPERM');
          } else {
            assert.strictEqual(error, refusal);
          }
          return true;
        }
      );

      assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'old database bytes');
      assert.deepStrictEqual(await fs.promises.readdir(directory), ['database.db']);
    });
  });

  describe('a step another program refuses for a moment', () => {
    const refusedForNow = () => Object.assign(new Error('refused for now'), { momentary: true });

    it('runs once, and returns no promise, when nothing refuses it', () => {
      let waits = 0;
      assert.strictEqual(patiently(() => 7, async () => { waits++; }), 7);
      assert.strictEqual(waits, 0);
    });

    it('runs again after each wait and returns what the step then gives', async () => {
      const waited: number[] = [];
      let calls = 0;
      const result = patiently(() => {
        if (++calls < 3) throw refusedForNow();
        return 'done';
      }, async (milliseconds) => { waited.push(milliseconds); });

      assert.ok(result instanceof Promise);
      assert.strictEqual(await result, 'done');
      assert.deepStrictEqual(waited, [10, 20]);
    });

    it('reports the last refusal once the waits are used up', async () => {
      const waited: number[] = [];
      const refusals: Error[] = [];
      await assert.rejects(
        Promise.resolve(patiently(() => {
          refusals.push(refusedForNow());
          throw refusals.at(-1);
        }, async (milliseconds) => { waited.push(milliseconds); })),
        (error: unknown) => error === refusals.at(-1)
      );

      // 630 ms in all, against 75 ms for the longest refusal that was measured.
      assert.deepStrictEqual(waited, [10, 20, 40, 80, 160, 320]);
      assert.strictEqual(refusals.length, 7);
    });

    it('passes any other failure on at once, from the first run and from a later one', async () => {
      const changed = new Error('the target changed');
      let waits = 0;
      assert.throws(
        () => patiently(() => { throw changed; }, async () => { waits++; }),
        (error: unknown) => error === changed
      );
      assert.strictEqual(waits, 0);

      let calls = 0;
      await assert.rejects(
        Promise.resolve(patiently(() => {
          if (++calls === 1) throw refusedForNow();
          throw changed;
        }, async () => { waits++; })),
        (error: unknown) => error === changed
      );
      assert.strictEqual(waits, 1);
      assert.strictEqual(calls, 2);
    });
  });

  it('replaces the target once Windows stops refusing it', async () => {
    await withScratchDirectory(async (directory) => {
      const targetPath = path.join(directory, 'database.db');
      await fs.promises.writeFile(targetPath, 'old database bytes');
      const refusal = Object.assign(new Error("EPERM: operation not permitted, rename 'copy' -> 'database.db'"), { code: 'EPERM' });
      let attempts = 0;
      const refusingTwice = { ...fs, renameSync: ((from: fs.PathLike, to: fs.PathLike) => {
        if (++attempts <= 2) throw refusal;
        fs.renameSync(from, to);
      }) as typeof fs.renameSync } as typeof fs;
      const save = writeDatabaseSnapshotAtomically(refusingTwice, undefined, targetPath, async (candidatePath) => {
        await fs.promises.writeFile(candidatePath, 'replacement database bytes');
      });

      if (process.platform === 'win32') {
        await save;
        assert.strictEqual(attempts, 3);
        assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'replacement database bytes');
      } else {
        // Nothing but Windows refuses a rename for a moment, so nothing is tried again.
        await assert.rejects(save, (error: unknown) => error === refusal);
        assert.strictEqual(attempts, 1);
        assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'old database bytes');
      }
      assert.deepStrictEqual(await fs.promises.readdir(directory), ['database.db']);
    });
  });

  it('checks the target again before it tries the rename again', async () => {
    await withScratchDirectory(async (directory) => {
      const targetPath = path.join(directory, 'database.db');
      await fs.promises.writeFile(targetPath, 'old database bytes');
      const refusal = Object.assign(new Error("EPERM: operation not permitted, rename 'copy' -> 'database.db'"), { code: 'EPERM' });
      let attempts = 0;
      // The program that had the file open wrote to it before it let go.
      const changedWhileRefusing = { ...fs, renameSync: (() => {
        attempts++;
        fs.writeFileSync(targetPath, 'bytes another program wrote meanwhile');
        throw refusal;
      }) as typeof fs.renameSync } as typeof fs;

      await assert.rejects(
        writeDatabaseSnapshotAtomically(changedWhileRefusing, undefined, targetPath, async (candidatePath) => {
          await fs.promises.writeFile(candidatePath, 'replacement database bytes');
        }),
        (error: unknown) => {
          if (process.platform === 'win32') {
            assert.doesNotMatch((error as Error).message, /refused to replace/);
            assert.notStrictEqual(error, refusal);
          } else {
            assert.strictEqual(error, refusal);
          }
          return true;
        }
      );

      assert.strictEqual(attempts, 1);
      assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'bytes another program wrote meanwhile');
      assert.deepStrictEqual(await fs.promises.readdir(directory), ['database.db']);
    });
  });

  it('says that a lock another connection holds may be gone in a moment', async () => {
    await withScratchDirectory(async (directory) => {
      const databasePath = path.join(directory, 'database.db');
      const seed = new DatabaseSync(databasePath);
      seed.exec('CREATE TABLE t (v); INSERT INTO t VALUES (1)');
      seed.close();
      const reader = new DatabaseSync(databasePath);
      reader.exec('BEGIN');
      reader.prepare('SELECT v FROM t').get();
      try {
        assert.throws(() => acquireSqliteWriteLock(databasePath), (error: unknown) => {
          assert.match((error as Error).message, /Cannot acquire the exclusive SQLite lock/);
          assert.strictEqual(isMomentary(error), true);
          return true;
        });
      } finally {
        reader.close();
      }
      acquireSqliteWriteLock(databasePath).release();

      // A file SQLite cannot open at all will not open in a moment either. Where this process takes the
      // lock, a file that cannot be looked at is refused before it is opened (`assertRenamersMayWrite`).
      assert.throws(() => acquireSqliteWriteLock(path.join(directory, 'missing', 'database.db')), (error: unknown) => {
        assert.match((error as Error).message, /Cannot acquire the exclusive SQLite lock|^SQLite Explorer could not look at '/);
        assert.strictEqual(isMomentary(error), false);
        return true;
      });
    });
  });

  it('waits for a reader to let go of the database, then saves', async (t) => {
    await withScratchDirectory(async (directory) => {
      const targetPath = path.join(directory, 'database.db');
      const seed = new DatabaseSync(targetPath);
      seed.exec('CREATE TABLE t (v); INSERT INTO t VALUES (1)');
      seed.close();
      const image = await fs.promises.readFile(targetPath);
      const reader = await readerElsewhere(targetPath);

      // Only the waits between attempts use this timer. While it stands still
      // a save that does not settle is a save that is waiting for the lock.
      t.mock.timers.enable({ apis: ['setTimeout'] });
      let settled = false;
      const save = writeDatabaseSnapshotAtomically(fs, undefined, targetPath, async (candidatePath) => {
        await fs.promises.writeFile(candidatePath, image);
      }).finally(() => { settled = true; });
      save.catch(() => undefined);
      try {
        const started = performance.now();
        while (!settled && performance.now() - started < 1500) {
          await new Promise<void>((resolve) => {
            const interval = setInterval(() => { clearInterval(interval); resolve(); }, 20);
          });
        }
        assert.strictEqual(settled, false, 'the save waits while the reader holds its lock');
      } finally {
        await reader.letGo();
      }
      t.mock.timers.tick(10);
      await save;
      t.mock.timers.reset();

      assert.deepStrictEqual(await fs.promises.readFile(targetPath), image);
      assert.deepStrictEqual(await fs.promises.readdir(directory), ['database.db']);
    });
  });

  const onlyWindows = { skip: process.platform === 'win32' ? false : 'only Windows refuses to replace a file a program has open' };

  it('saves once a program that had the file open lets go of it', onlyWindows, async () => {
    await withScratchDirectory(async (directory) => {
      const targetPath = path.join(directory, 'database.db');
      await fs.promises.writeFile(targetPath, 'old database bytes');
      let held: number | undefined = fs.openSync(targetPath, 'r');
      let refusals = 0;
      // Lets go only after Windows has refused the rename once.
      const lettingGoWhenRefused = { ...fs, renameSync: ((from: fs.PathLike, to: fs.PathLike) => {
        try {
          fs.renameSync(from, to);
        } catch (error) {
          refusals++;
          if (held !== undefined) fs.closeSync(held);
          held = undefined;
          throw error;
        }
      }) as typeof fs.renameSync } as typeof fs;
      try {
        await writeDatabaseSnapshotAtomically(lettingGoWhenRefused, undefined, targetPath, async (candidatePath) => {
          await fs.promises.writeFile(candidatePath, 'replacement database bytes');
        });
      } finally {
        if (held !== undefined) fs.closeSync(held);
      }

      assert.strictEqual(refusals, 1);
      assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'replacement database bytes');
      assert.deepStrictEqual(await fs.promises.readdir(directory), ['database.db']);
    });
  });

  it('gives up after its waits when the program keeps the file open', onlyWindows, async () => {
    await withScratchDirectory(async (directory) => {
      const targetPath = path.join(directory, 'database.db');
      await fs.promises.writeFile(targetPath, 'old database bytes');
      const held = fs.openSync(targetPath, 'r');
      let attempts = 0;
      const counting = { ...fs, renameSync: ((from: fs.PathLike, to: fs.PathLike) => {
        attempts++;
        fs.renameSync(from, to);
      }) as typeof fs.renameSync } as typeof fs;
      const started = performance.now();
      try {
        await assert.rejects(
          writeDatabaseSnapshotAtomically(counting, undefined, targetPath, async (candidatePath) => {
            await fs.promises.writeFile(candidatePath, 'replacement database bytes');
          }),
          /another program has the file open/
        );
      } finally {
        fs.closeSync(held);
      }
      const elapsed = performance.now() - started;

      assert.strictEqual(attempts, 7);
      assert.ok(elapsed >= 600 && elapsed < 10_000, `${elapsed.toFixed(0)} ms`);
      assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'old database bytes');
      assert.deepStrictEqual(await fs.promises.readdir(directory), ['database.db']);
    });
  });

  it('replaces a target without a warning', async () => {
    await withScratchDirectory(async (directory) => {
      const targetPath = path.join(directory, 'database.db');
      await fs.promises.writeFile(targetPath, 'old database bytes');
      const warnings: string[] = [];

      await writeDatabaseSnapshotAtomically(
        fs,
        undefined,
        targetPath,
        async (candidatePath) => {
          await fs.promises.writeFile(candidatePath, 'replacement database bytes');
        },
        undefined,
        (_level, message) => { warnings.push(message); }
      );

      assert.deepStrictEqual(warnings, []);
    });
  });

  it('reports a failed folder flush, but not the refusal Windows gives for every folder', async () => {
    for (const code of ['EIO', 'EPERM']) {
      await withScratchDirectory(async (directory) => {
        const targetPath = path.join(directory, 'database.db');
        await fs.promises.writeFile(targetPath, 'old database bytes');
        const folder = await fs.promises.realpath(directory);
        const failure = Object.assign(new Error(`${code}: fsync`), { code });
        const open = async (...args: Parameters<typeof fs.promises.open>) => {
          const handle = await fs.promises.open(...args);
          if (String(args[0]) !== folder || args[1] !== (fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0))) return handle;
          return new Proxy(handle, {
            get(target, property) {
              if (property === 'sync') return async () => { throw failure; };
              const value = Reflect.get(target, property, target);
              return typeof value === 'function' ? value.bind(target) : value;
            }
          });
        };
        const warnings: Array<{ message: string; error: unknown }> = [];

        const result = await writeDatabaseSnapshotAtomically(
          { ...fs, promises: { ...fs.promises, open } } as typeof fs,
          undefined,
          targetPath,
          async (candidatePath) => {
            await fs.promises.writeFile(candidatePath, 'replacement database bytes');
          },
          undefined,
          (_level, message, error) => { warnings.push({ message, error }); }
        );

        assertInstalled(result, targetPath, false);
        // Windows cannot flush a folder and answers EPERM for each one, so
        // there that code says nothing about this save.
        if (code === 'EPERM' && process.platform === 'win32') {
          assert.deepStrictEqual(warnings, []);
        } else {
          assert.strictEqual(warnings.length, 1, code);
          assert.match(warnings[0].message, /durability could not be confirmed/i);
          assert.strictEqual(warnings[0].error, failure);
        }
      });
    }
  });

  it('reports a save as done when its emptied private directory cannot be removed', ownDirectory, async () => {
    await withScratchDirectory(async (directory) => {
      const targetPath = path.join(directory, 'database.db');
      const replacementBytes = Buffer.from('replacement database bytes');
      await fs.promises.writeFile(targetPath, 'old database bytes');
      // Another process can hold the directory after the rename, as a scanner does on Windows.
      const busy = Object.assign(new Error('EBUSY: resource busy or locked, rmdir'), { code: 'EBUSY' });
      const heldFs = { ...fs, rmdirSync: () => { throw busy; } } as typeof fs;
      const warnings: Array<{ message: string; error: unknown }> = [];

      const result = await writeDatabaseSnapshotAtomically(
        heldFs,
        undefined,
        targetPath,
        async (candidatePath) => {
          await fs.promises.writeFile(candidatePath, replacementBytes);
        },
        undefined,
        (_level, message, error) => { warnings.push({ message, error }); }
      );

      assertInstalled(result, targetPath, false);
      assert.deepStrictEqual(await fs.promises.readFile(targetPath), replacementBytes);
      const remaining = warnings.filter(({ message }) => /temporary directory remains/.test(message));
      assert.strictEqual(remaining.length, 1);
      assert.strictEqual(remaining[0].error, busy);
      const left = (await fs.promises.readdir(directory)).filter((entry) => entry.includes('.sqlite-explorer-'));
      assert.strictEqual(left.length, 1);
      assert.deepStrictEqual(await fs.promises.readdir(path.join(directory, left[0])), []);
    });
  });

  it('replaces the resolved target without replacing a symlink', { skip: NO_FILE_SYMLINKS }, async () => {
    await withScratchDirectory(async (directory) => {
      const targetPath = path.join(directory, 'database.db');
      const linkPath = path.join(directory, 'database-link.db');
      const replacementBytes = Buffer.from('replacement through symlink');
      let temporaryPath: string | undefined;
      await fs.promises.writeFile(targetPath, 'old database bytes');
      await fs.promises.symlink(path.basename(targetPath), linkPath);

      const result = await writeDatabaseSnapshotAtomically(
        fs,
        undefined,
        linkPath,
        async (candidatePath) => {
          temporaryPath = candidatePath;
          await fs.promises.writeFile(candidatePath, replacementBytes);
        }
      );

      assertInstalled(result, targetPath, false);
      assert.strictEqual((await fs.promises.lstat(linkPath)).isSymbolicLink(), true);
      assert.strictEqual(await fs.promises.readlink(linkPath), path.basename(targetPath));
      assert.deepStrictEqual(await fs.promises.readFile(targetPath), replacementBytes);
      assert.deepStrictEqual(await fs.promises.readFile(linkPath), replacementBytes);
      assert.ok(temporaryPath, 'the producer should receive a temporary path');
      // The snapshot sits beside the resolved target, on its filesystem, so
      // the rename stays atomic.
      assert.strictEqual(folderOf(temporaryPath), await fs.promises.realpath(directory));
      assert.strictEqual(await pathExists(temporaryPath), false);
      await assertNoAtomicTemporaryFiles(directory);
    });
  });

  it('refuses a dangling symlink without invoking the producer', { skip: NO_FILE_SYMLINKS }, async () => {
    await withScratchDirectory(async (directory) => {
      const linkPath = path.join(directory, 'dangling.db');
      const missingTarget = 'missing.db';
      let producerCalled = false;
      await fs.promises.symlink(missingTarget, linkPath);

      await assert.rejects(
        writeDatabaseSnapshotAtomically(
          fs,
          undefined,
          linkPath,
          async () => {
            producerCalled = true;
          }
        ),
        /cannot save through dangling symlink/i
      );

      assert.strictEqual(producerCalled, false);
      assert.strictEqual((await fs.promises.lstat(linkPath)).isSymbolicLink(), true);
      assert.strictEqual(await fs.promises.readlink(linkPath), missingTarget);
      await assertNoAtomicTemporaryFiles(directory);
    });
  });

  it('refuses a target generation change without clobbering the newer bytes', async () => {
    await withScratchDirectory(async (directory) => {
      const targetPath = path.join(directory, 'database.db');
      const newerBytes = Buffer.from('newer target generation with a different byte length');
      let temporaryPath: string | undefined;
      await fs.promises.writeFile(targetPath, 'old bytes');

      await assert.rejects(
        writeDatabaseSnapshotAtomically(
          fs,
          undefined,
          targetPath,
          async (candidatePath) => {
            temporaryPath = candidatePath;
            await fs.promises.writeFile(candidatePath, 'stale produced snapshot');
            await fs.promises.writeFile(targetPath, newerBytes);
          }
        ),
        /database save target changed during the save; retry/i
      );

      assert.deepStrictEqual(await fs.promises.readFile(targetPath), newerBytes);
      assert.ok(temporaryPath, 'the producer should receive a temporary path');
      assert.strictEqual(await pathExists(temporaryPath), false);
      await assertNoAtomicTemporaryFiles(directory);
    });
  });

  it('honors cancellation after validation and before the atomic rename', async () => {
    await withScratchDirectory(async (directory) => {
      const targetPath = path.join(directory, 'database.db');
      const originalBytes = Buffer.from('old database bytes');
      const replacementBytes = Buffer.from('replacement database bytes');
      const cancellation = new AbortController();
      const reason = new Error('cancelled at the commit boundary');
      await fs.promises.writeFile(targetPath, originalBytes);

      const hookedFs = Object.create(fs) as typeof fs;
      Object.defineProperty(hookedFs, 'lstatSync', {
        value(candidatePath: fs.PathLike, options?: unknown) {
          const result = (fs.lstatSync as (...args: unknown[]) => fs.Stats)(
            candidatePath,
            options
          );
          if (String(candidatePath).includes('.sqlite-explorer-')) {
            cancellation.abort(reason);
          }
          return result;
        }
      });

      await assert.rejects(
        writeDatabaseSnapshotAtomically(
          hookedFs,
          undefined,
          targetPath,
          async (temporaryPath) => {
            await fs.promises.writeFile(temporaryPath, replacementBytes);
          },
          cancellation.signal
        ),
        reason
      );

      assert.deepStrictEqual(await fs.promises.readFile(targetPath), originalBytes);
      await assertNoAtomicTemporaryFiles(directory);
    });
  });

  it('reports requiresReopen when the active source resolves to the target', { skip: NO_FILE_SYMLINKS }, async () => {
    await withScratchDirectory(async (directory) => {
      const targetPath = path.join(directory, 'database.db');
      const sourceLinkPath = path.join(directory, 'active-database.db');
      const replacementBytes = Buffer.from('replacement of active source');
      await fs.promises.writeFile(targetPath, 'old active database bytes');
      await fs.promises.symlink(path.basename(targetPath), sourceLinkPath);

      const result = await writeDatabaseSnapshotAtomically(
        fs,
        sourceLinkPath,
        targetPath,
        async (temporaryPath) => {
          await fs.promises.writeFile(temporaryPath, replacementBytes);
        }
      );

      assertInstalled(result, targetPath, true);
      assert.strictEqual((await fs.promises.lstat(sourceLinkPath)).isSymbolicLink(), true);
      assert.deepStrictEqual(await fs.promises.readFile(sourceLinkPath), replacementBytes);
      await assertNoAtomicTemporaryFiles(directory);
    });
  });

  it('creates a missing target from the produced snapshot', async () => {
    await withScratchDirectory(async (directory) => {
      const targetPath = path.join(directory, 'new-database.db');
      const snapshotBytes = Buffer.from('new database snapshot');
      let temporaryPath: string | undefined;

      const result = await writeDatabaseSnapshotAtomically(
        fs,
        undefined,
        targetPath,
        async (candidatePath) => {
          temporaryPath = candidatePath;
          await fs.promises.writeFile(candidatePath, snapshotBytes);
        }
      );

      assertInstalled(result, targetPath, false);
      assert.deepStrictEqual(await fs.promises.readFile(targetPath), snapshotBytes);
      assert.ok(temporaryPath, 'the producer should receive a temporary path');
      assert.strictEqual(await pathExists(temporaryPath), false);
      await assertNoAtomicTemporaryFiles(directory);
    });
  });

  it('saves to a distinct target after the active source pathname disappears', async () => {
    await withScratchDirectory(async (directory) => {
      const sourcePath = path.join(directory, 'unlinked-source.db');
      const targetPath = path.join(directory, 'recovered-copy.db');
      const snapshotBytes = Buffer.from('recoverable open database snapshot');
      await fs.promises.writeFile(sourcePath, 'former source pathname');
      await fs.promises.unlink(sourcePath);

      const result = await writeDatabaseSnapshotAtomically(
        fs,
        sourcePath,
        targetPath,
        async (temporaryPath) => {
          await fs.promises.writeFile(temporaryPath, snapshotBytes);
        }
      );

      assertInstalled(result, targetPath, false);
      assert.deepStrictEqual(await fs.promises.readFile(targetPath), snapshotBytes);
      assert.strictEqual(await pathExists(sourcePath), false);
      await assertNoAtomicTemporaryFiles(directory);
    });
  });

});

describe('folders in which another account can rename', {
  skip: (process.platform === 'win32' && 'owners and modes as POSIX has them') || (process.geteuid?.() === 0 && 'root is no other account\'s other')
}, () => {
  const me = BigInt(process.geteuid?.() ?? 0);
  const someone = me + 1n;
  type Folder = { uid?: bigint; gid?: bigint; mode: number };
  const accounts = (more = ''): string => `root:x:0:0:root:/root:/bin/sh\nme:x:${me}:${me}::/home/me:/bin/sh\n${more}`;
  const groups = (members = '', more = ''): string => `root:x:0:\nme:x:${me}:${members}\n${more}`;
  let reads: string[] = [];
  /** A system of folders by path, with this account as their owner and group unless said otherwise, its two account files, and the names in the folders of systemd's user database (none there unless given). */
  const system = (folders: Record<string, Folder>, passwd: string | undefined, group: string | undefined, sources?: string | null, userdb: Record<string, string[]> = {}): typeof fs => ({
    readdirSync: (at: string) => {
      if (at in userdb) return userdb[at];
      throw Object.assign(new Error(`ENOENT: no such file or directory, scandir '${at}'`), { code: 'ENOENT' });
    },
    statSync: (at: string) => {
      const folder = folders[at] ?? { uid: 0n, gid: 0n, mode: 0o755 };
      return { uid: folder.uid ?? me, gid: folder.gid ?? me, mode: BigInt(0o040000 | folder.mode) };
    },
    readFileSync: (file: string) => {
      reads.push(file);
      const text = file === '/etc/passwd' ? passwd : file === '/etc/group' ? group : file === '/etc/nsswitch.conf' ? sources ?? undefined : undefined;
      // The file that names the sources of accounts: not there unless given, and unreadable when given as null.
      if (file === '/etc/nsswitch.conf' && sources === null) throw Object.assign(new Error('EACCES: permission denied, open'), { code: 'EACCES' });
      if (text === undefined) throw Object.assign(new Error(`ENOENT: no such file or directory, open '${file}'`), { code: 'ENOENT' });
      return text;
    }
  }) as unknown as typeof fs;
  const work = '/home/me/work';
  let asked: string[] = [];
  const open = (
    folders: Record<string, Folder>,
    files: { passwd?: string | null; group?: string | null; sources?: string | null; userdb?: Record<string, string[]>; platform?: string; onlyItsMode?: false | ((folder: string) => boolean) } = {}
  ): string | undefined => {
    reads = [];
    asked = [];
    const onlyItsMode = files.onlyItsMode ?? (() => true);
    return othersCanRenameIn(
      system(folders, files.passwd === null ? undefined : files.passwd ?? accounts(), files.group === null ? undefined : files.group ?? groups(), files.sources, files.userdb),
      work,
      files.platform ?? 'linux',
      onlyItsMode === false ? false : (folder) => { asked.push(folder); return onlyItsMode(folder); }
    );
  };
  it('finds none where only owners write, and names the first folder, from the destination up, where another account can', () => {
    assert.strictEqual(open({ [work]: { mode: 0o755 }, '/home/me': { mode: 0o700 } }), undefined);
    assert.strictEqual(open({ [work]: { mode: 0o777 } }), work);
    assert.strictEqual(open({ [work]: { mode: 0o755 }, '/home/me': { mode: 0o777 } }), '/home/me');
    assert.strictEqual(open({ [work]: { mode: 0o755 }, '/home/me': { mode: 0o755 }, '/home': { uid: someone, mode: 0o755 } }), '/home');
    // Root's folders are not another account's, and a sticky folder lets nobody rename what is not theirs.
    assert.strictEqual(open({ [work]: { mode: 0o755 }, '/home/me': { uid: 0n, gid: 0n, mode: 0o755 } }), undefined);
    assert.strictEqual(open({ [work]: { mode: 0o1777 } }), undefined);
    assert.strictEqual(open({ [work]: { gid: someone, mode: 0o1775 } }), undefined);
  });

  it('names the first folder, from the destination up, on a volume whose permissions it cannot read in full', (t) => {
    const kindOf = volumeKinds.of;
    t.after(() => { volumeKinds.of = kindOf; });
    /** Folders by path with their volume's statfs number and device; any other is on the system's volume. */
    const volumes = (types: Record<string, number>, devices: Record<string, number> = {}, fallback = 26): typeof fs => ({
      statfsSync: (at: string) => ({ type: types[at] ?? fallback }),
      statSync: (at: string) => ({ dev: BigInt(devices[at] ?? 1) }),
      openSync: (at: string) => { opened.push(at); return 99; },
      closeSync: () => undefined,
      constants: fs.constants
    }) as unknown as typeof fs;
    let opened: string[] = [];
    const NFS = 0x6969;
    // Linux: by the filesystem's number alone, for the folder and every folder above it.
    for (const type of [NFS, 0x517B, 0xFF534D42, 0xFE534D42, 0x5346414F, 0x6B414653, 0x73757245, 0x01021997, 0x47504653, 0x65735546]) {
      assert.strictEqual(rightsNotShownIn(volumes({ [work]: type }), work, 'linux'), work, type.toString(16));
    }
    assert.strictEqual(rightsNotShownIn(volumes({ '/home': NFS }), work, 'linux'), '/home');
    // ext4 and tmpfs show their rights in modes and entries, and are not asked about an NFSv4 list.
    const nfs4 = volumeKinds.nfs4;
    t.after(() => { volumeKinds.nfs4 = nfs4; });
    let lists = 0;
    volumeKinds.nfs4 = (fds) => { lists++; return fds.map(() => true); };
    for (const type of [0xEF53, 0x01021994]) assert.strictEqual(rightsNotShownIn(volumes({ [work]: type, '/home': type }, {}, type), work, 'linux'), undefined);
    assert.strictEqual(lists, 0);
    // Another kind (ZFS): counted where the folder has an NFSv4 access list, through a descriptor that only names it.
    for (const [given, expected] of [[true, work], [false, undefined], [undefined, undefined]] as const) {
      volumeKinds.nfs4 = (fds) => { assert.deepStrictEqual(fds, [99]); return [given]; };
      opened = [];
      assert.strictEqual(rightsNotShownIn(volumes({ [work]: 0x2FC12FC1 }, {}, 0xEF53), work, 'linux'), expected, String(given));
      assert.deepStrictEqual(opened, [work], String(given));
    }
    // Every folder on the way on such a kind, the folder itself or one above it on ext4 or not, in one start: the first, from the folder up, that has a list.
    for (const [types, answers, expected] of [
      [{ [work]: 0xEF53, '/home/me': 0x2FC12FC1, '/home': 0x2FC12FC1 }, [false, true], '/home'],
      [{ [work]: 0x2FC12FC1, '/home/me': 0xEF53, '/home': 0x2FC12FC1 }, [false, true], '/home'],
      [{ [work]: 0x2FC12FC1, '/home/me': 0x2FC12FC1, '/home': 0xEF53 }, [true, true], work],
      [{ [work]: 0xEF53, '/home/me': 0x2FC12FC1, '/home': 0xEF53 }, [undefined], undefined]
    ] as const) {
      const starts: number[][] = [];
      volumeKinds.nfs4 = (fds) => { starts.push(fds); return [...answers]; };
      opened = [];
      assert.strictEqual(rightsNotShownIn(volumes(types, {}, 0xEF53), work, 'linux'), expected, JSON.stringify(types));
      assert.deepStrictEqual(starts, [opened.map(() => 99)], JSON.stringify(types));
      assert.deepStrictEqual(opened, Object.entries(types).filter(([, type]) => type !== 0xEF53).map(([at]) => at), JSON.stringify(types));
    }
    assert.strictEqual(rightsNotShownIn(volumes({ [work]: NFS }), work, 'win32'), undefined);
    // macOS: a volume of the system's own kind is not asked about; another is asked once, through a descriptor of a folder on it.
    let answer: { kind: string; local: boolean } | undefined;
    volumeKinds.of = (fd) => { assert.strictEqual(fd, 99); return answer; };
    for (const [given, expected] of [[{ kind: 'smbfs', local: false }, work], [{ kind: 'msdos', local: true }, undefined], [undefined, work]] as const) {
      answer = given;
      opened = [];
      assert.strictEqual(rightsNotShownIn(volumes({ [work]: 24, '/home/me': 24 }, { [work]: 7, '/home/me': 7 }), work, 'darwin'), expected, JSON.stringify(given));
      // Once for the volume, which holds both folders.
      assert.deepStrictEqual(opened, [work], JSON.stringify(given));
    }
    opened = [];
    assert.strictEqual(rightsNotShownIn(volumes({}), work, 'darwin'), undefined);
    assert.deepStrictEqual(opened, []);
  });

  it('does not count a group that is this account\'s alone by the system\'s files, on Linux', () => {
    const folders = { [work]: { mode: 0o775 }, '/home/me': { mode: 0o770 } };
    assert.strictEqual(open(folders), undefined);
    // Listed as a member of its own group as well, as some systems write it.
    assert.strictEqual(open(folders, { group: groups('me') }), undefined);
    // Each file is read once, however many folders have that group.
    assert.deepStrictEqual(reads, ['/etc/passwd', '/etc/group', '/etc/nsswitch.conf', '/usr/etc/nsswitch.conf']);
    // Sources the local files answer for, with what is to be done with an answer in brackets.
    assert.strictEqual(open(folders, { sources: '# where accounts come from\npasswd:  files systemd\ngroup: files [NOTFOUND=return] systemd # and groups\nhosts: files dns\n' }), undefined);
    assert.strictEqual(open(folders, { sources: 'passwd: compat\ngroup: compat mymachines\n' }), undefined);
    // A folder of systemd's user database that adds no one to a group.
    assert.strictEqual(open(folders, { userdb: { '/etc/userdb': ['me.user', 'me.group'] } }), undefined);
    // What everyone may write is not the group's to answer for.
    assert.strictEqual(open({ [work]: { mode: 0o777 } }), work);
    // Only where new folders get that group by default: other platforms keep the plain rule.
    assert.strictEqual(open(folders, { platform: 'darwin' }), work);
  });

  it('counts a group that anyone else is in, or that the files do not show to be this account\'s alone', () => {
    const folders = { [work]: { mode: 0o775 } };
    assert.strictEqual(open(folders, { group: groups('someone') }), work, 'another member');
    assert.strictEqual(open(folders, { group: groups('me,someone') }), work, 'another member beside this account');
    assert.strictEqual(open(folders, { passwd: accounts(`someone:x:${someone}:${me}::/home/someone:/bin/sh\n`) }), work, 'another account\'s primary group');
    assert.strictEqual(open(folders, { group: 'root:x:0:\n' }), work, 'a group the files do not list');
    assert.strictEqual(open(folders, { passwd: 'root:x:0:0:root:/root:/bin/sh\n' }), work, 'an account the files do not list');
    assert.strictEqual(open(folders, { passwd: null }), work, 'no account file');
    assert.strictEqual(open(folders, { group: null }), work, 'no group file');
    // A group with another id is another group, also when nobody is listed in it.
    assert.strictEqual(open({ [work]: { gid: someone, mode: 0o775 } }, { group: groups('', `team:x:${someone}:\n`) }), work, 'another group');
    // The files as the C library reads them: an id is a number however it is written, a line that
    // begins with # is a comment, and a line that brings in another source means they do not say all.
    assert.strictEqual(open(folders, { passwd: accounts(`someone:x:${someone}:0${me}::/home/someone:/bin/sh\n`) }), work, 'a primary group written with a leading zero');
    assert.strictEqual(open(folders, { group: `root:x:0:\n#me:x:${me}:\n` }), work, 'a group that is only in a comment');
    assert.strictEqual(open(folders, { group: groups('', `team:x:+${me}:someone\n`) }), work, 'a second line for the group, its id written with a sign');
    assert.strictEqual(open(folders, { passwd: accounts(`someone:x:${someone}: ${me}::/home/someone:/bin/sh\n`) }), work, 'a primary group written after a space');
    assert.strictEqual(open(folders, { group: groups('', '-someone:::\n') }), work, 'a line that leaves an account of another source out');
    assert.strictEqual(open(folders, { group: groups('', '  +:::\n') }), work, 'such a line after spaces');
    assert.strictEqual(open(folders, { group: groups('', '+:::\n') }), work, 'another source of groups');
    assert.strictEqual(open(folders, { passwd: accounts('+::::::\n') }), work, 'another source of accounts');
    assert.strictEqual(open(folders, { group: `  me:x:${me}:\n# a comment\n\nroot:x:0:\n` }), undefined, 'blank lines, comments and leading spaces');
    assert.strictEqual(open(folders, { userdb: { '/usr/lib/userdb': ['someone:me.membership'] } }), work, 'a membership record of systemd\'s user database');
    // A system that asks a directory service too: the files do not show everyone who is in a group.
    assert.strictEqual(open(folders, { sources: 'passwd: files sss\ngroup: files\n' }), work, 'accounts from a directory service');
    assert.strictEqual(open(folders, { sources: 'passwd: files\ngroup: files ldap\n' }), work, 'groups from a directory service');
    assert.strictEqual(open(folders, { sources: 'passwd: files altfiles\ngroup: files\n' }), work, 'a second set of files');
    assert.strictEqual(open(folders, { sources: 'passwd: files\ngroup: files\ninitgroups: files sss\n' }), work, 'further groups from a directory service');
    assert.strictEqual(open(folders, { sources: null }), work, 'sources that cannot be read');
  });

  it('counts a group-writable folder that has access-control entries beyond its mode, whoever its group is', () => {
    // With such entries the group bits are their mask: a folder shared with one account by an entry reads 775 too.
    const folders = { [work]: { mode: 0o775 }, '/home/me': { mode: 0o775 } };
    assert.strictEqual(open(folders, { onlyItsMode: () => false }), work);
    assert.deepStrictEqual(asked, [work]);
    assert.strictEqual(open(folders, { onlyItsMode: (folder) => folder === work }), '/home/me');
    assert.deepStrictEqual(asked, [work, '/home/me']);
    // Asked only where the rest of the rule would let the folder pass: the answer costs a program start.
    assert.strictEqual(open({ [work]: { gid: someone, mode: 0o775 } }), work);
    assert.strictEqual(open({ [work]: { mode: 0o777 } }), work);
    assert.strictEqual(open({ [work]: { mode: 0o755 } }), undefined);
    assert.strictEqual(open(folders, { platform: 'darwin' }), work);
    assert.deepStrictEqual(asked, []);
    // macOS: entries leave a folder's mode as it is, so every folder on the way is asked about, nearest first.
    const plain = { [work]: { mode: 0o755 }, '/home/me': { mode: 0o700 } };
    assert.strictEqual(open(plain, { platform: 'darwin' }), undefined);
    assert.deepStrictEqual(asked, [work, '/home/me', '/home', '/']);
    assert.strictEqual(open(plain, { platform: 'darwin', onlyItsMode: (folder) => folder !== '/home/me' }), '/home/me');
    assert.deepStrictEqual(asked, [work, '/home/me']);
    assert.strictEqual(open(plain, { platform: 'darwin', onlyItsMode: false }), undefined);
    // A caller that wants every group counted asks nothing, and reads no file.
    assert.strictEqual(open(folders, { onlyItsMode: false }), work);
    assert.deepStrictEqual(reads, []);
  });

  it('takes a folder it gets no answer about for one with more than its mode', () => {
    // With the system's own programs, which the other tests here do not start.
    accessEntryTools.use = undefined;
    try {
      // No such folder, or on Linux no program to ask: either way, not "nothing more".
      assert.strictEqual(hasOnlyItsMode(path.join(os.tmpdir(), 'sqlite-explorer-no-such-folder')), false);
    } finally {
      accessEntryTools.use = null;
    }
  });

  const tools = ['/usr/bin/getfacl', '/usr/bin/setfacl'].every((tool) => fs.existsSync(tool));
  it('sees a real access-control entry on a real folder, and none where there is none', {
    skip: (process.platform !== 'linux' && 'the rule for a group of one\'s own is for Linux') || (!tools && 'needs getfacl and setfacl')
  }, async () => {
    await withScratchDirectory(async (directory) => {
      const folder = path.join(directory, 'project');
      await fs.promises.mkdir(folder);
      await fs.promises.chmod(folder, 0o775);
      const uid = process.geteuid!();
      // The real folder, with the account files of an account that is alone in its own group.
      const files = new Proxy(fs, {
        get(real, key) {
          if (key === 'statSync') {
            return (file: fs.PathLike, ...rest: unknown[]) => {
              const stats = (real.statSync as (...given: unknown[]) => fs.BigIntStats)(file, ...rest);
              if (String(file) !== folder) return stats;
              return new Proxy(stats, {
                get(given, name) {
                  if (name === 'gid') return BigInt(uid);
                  const value = Reflect.get(given, name);
                  return typeof value === 'function' ? value.bind(given) : value;
                }
              });
            };
          }
          if (key === 'readFileSync') {
            return (file: fs.PathLike) => (String(file) === '/etc/passwd' ? `me:x:${uid}:${uid}::/:/bin/sh\n` : `me:x:${uid}:\n`);
          }
          return Reflect.get(real, key);
        }
      });
      const { execFileSync } = await import('node:child_process');

      assert.strictEqual(othersCanRenameIn(files, folder, 'linux'), undefined);
      // Shared with one other account by an entry. Its mode stays 775: the group bits are now the entries' mask.
      await fs.promises.chmod(folder, 0o755);
      execFileSync('/usr/bin/setfacl', ['-m', 'u:65534:rwx', folder]);
      assert.strictEqual(fs.statSync(folder).mode & 0o777, 0o775);
      assert.strictEqual(othersCanRenameIn(files, folder, 'linux'), folder);
      // An entry that only new files inherit is more than a mode as well.
      execFileSync('/usr/bin/setfacl', ['-b', folder]);
      await fs.promises.chmod(folder, 0o775);
      assert.strictEqual(othersCanRenameIn(files, folder, 'linux'), undefined);
      execFileSync('/usr/bin/setfacl', ['-d', '-m', 'u:65534:r-x', folder]);
      assert.strictEqual(othersCanRenameIn(files, folder, 'linux'), folder);
    });
  });
});

describe('the destination\'s folder of a save on Windows', { skip: process.platform === 'win32' ? false : 'Windows only' }, () => {
  it('stays where the path resolved it while the copy is written, for a new and an existing destination, and is let go afterwards', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-explorer-held-')));
    try {
      const folder = path.join(root, 'folder');
      fs.mkdirSync(folder);
      const imagePath = path.join(root, 'image.db');
      const seed = new DatabaseSync(imagePath);
      seed.exec("CREATE TABLE t (v); INSERT INTO t VALUES ('saved')");
      seed.close();
      const image = fs.readFileSync(imagePath);
      for (const name of ['new.db', 'existing.db']) {
        const target = path.join(folder, name);
        if (name === 'existing.db') fs.writeFileSync(target, 'not a database');
        let exchange: string | undefined;
        await writeDatabaseSnapshotAtomically(fs, undefined, target, async (snapshotPath) => {
          // Another program exchanges the folder for one of its own.
          try {
            fs.renameSync(folder, path.join(root, `away-${name}`));
            fs.mkdirSync(folder);
            exchange = 'exchanged';
          } catch (error) {
            exchange = (error as NodeJS.ErrnoException).code ?? String(error);
          }
          fs.writeFileSync(snapshotPath, image);
        });
        assert.notStrictEqual(exchange, 'exchanged');
        assert.deepStrictEqual(fs.readFileSync(target), image);
      }
      assert.deepStrictEqual(fs.readdirSync(folder).sort(), ['existing.db', 'new.db']);
      fs.renameSync(folder, path.join(root, 'after'));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('holds the folder of the file a destination that is a link leads to, and saves into that file', { skip: NO_FILE_SYMLINKS }, async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-explorer-held-')));
    try {
      const folder = path.join(root, 'folder'), links = path.join(root, 'links');
      fs.mkdirSync(folder);
      fs.mkdirSync(links);
      const real = path.join(folder, 'real.db'), link = path.join(links, 'link.db');
      fs.writeFileSync(real, 'not a database');
      fs.symlinkSync(real, link, 'file');
      const imagePath = path.join(root, 'image.db');
      const seed = new DatabaseSync(imagePath);
      seed.exec("CREATE TABLE t (v); INSERT INTO t VALUES ('saved')");
      seed.close();
      const image = fs.readFileSync(imagePath);
      let exchange: string | undefined;
      await writeDatabaseSnapshotAtomically(fs, undefined, link, async (snapshotPath) => {
        try {
          fs.renameSync(folder, path.join(root, 'away'));
          fs.mkdirSync(folder);
          exchange = 'exchanged';
        } catch (error) {
          exchange = (error as NodeJS.ErrnoException).code ?? String(error);
        }
        fs.writeFileSync(snapshotPath, image);
      });
      assert.notStrictEqual(exchange, 'exchanged');
      assert.deepStrictEqual(fs.readFileSync(real), image);
      assert.strictEqual(fs.lstatSync(link).isSymbolicLink(), true);
      assert.deepStrictEqual(fs.readdirSync(folder), ['real.db']);
      assert.deepStrictEqual(fs.readdirSync(links), ['link.db']);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('a copy into a file whose entries nothing here reads (Linux)', { skip: process.platform !== 'linux' && 'the route is Linux\'s' }, () => {
  // These tests watch the copy through this process's `node:sqlite`: the copy is made here, not in a child
  // (helpers/save-child). The child's copy, which the same queue and checks surround, is in save_child.test.ts.
  let childBefore = saveChild.enabled;
  beforeEach(() => { childBefore = saveChild.enabled; saveChild.enabled = false; });
  afterEach(() => { saveChild.enabled = childBefore; });
  /** A database's bytes with `marker` in it: with a table, or of one page, with no table. */
  const imageOf = (directory: string, marker: string, pages: 'many' | 'one'): Buffer => {
    const file = path.join(directory, `image-${pages}.db`);
    const made = new DatabaseSync(file);
    try {
      if (pages === 'one') made.exec(`PRAGMA user_version = 7; CREATE VIEW marker AS SELECT '${marker}'`);
      else made.exec(`CREATE TABLE t(v); INSERT INTO t VALUES ('${marker}')`);
      assert.strictEqual(Number(made.prepare('PRAGMA page_count').get()?.page_count) === 1, pages === 'one');
    } finally {
      made.close();
    }
    const bytes = fs.readFileSync(file);
    fs.rmSync(file);
    return bytes;
  };
  const database = (file: string, value: string): void => {
    const made = new DatabaseSync(file);
    try {
      made.exec(`CREATE TABLE old(v); INSERT INTO old VALUES ('${value}')`);
    } finally {
      made.close();
    }
  };
  /** Runs `put` once, right before this process's SQLite opens the file a copy goes into. */
  const putBeforeTheCopyOpens = (t: { after(fn: () => void): void }, put: () => void): { put: boolean } => {
    const sqlite = require('node:sqlite') as { backup: (...args: unknown[]) => Promise<unknown> };
    const real = sqlite.backup;
    const state = { put: false };
    sqlite.backup = (...args: unknown[]) => {
      if (!state.put) {
        state.put = true;
        put();
      }
      return real(...args);
    };
    t.after(() => { sqlite.backup = real; });
    return state;
  };

  it('has the runtime take the lock and make the copy where it can, with the names beside the file held', async (t) => {
    if (!runtimeKnown()) {
      t.skip('no runtime is used for the saves here (SQLITE_EXPLORER_TEST_LOCK_RUNTIME=0, or none is bundled)');
      return;
    }
    nothingReadsEntries(t, 'locks and copies');
    const spawn = childProcess.spawn;
    const scripts: string[] = [];
    t.mock.method(childProcess, 'spawn', (...args: Parameters<typeof childProcess.spawn>) => {
      scripts.push(path.basename(String((args[1] as string[] | undefined)?.[1] ?? '')));
      return spawn.apply(childProcess, args);
    });
    await withScratchDirectory(async (directory) => {
      const targetPath = path.join(fs.realpathSync.native(directory), 'database.db');
      database(targetPath, 'old');
      const id = fs.statSync(targetPath, { bigint: true }).ino;
      const image = imageOf(directory, 'snapshot marker', 'many');
      await writeDatabaseSnapshotAtomically(fs, undefined, targetPath, async (temporaryPath, mode) => {
        await fs.promises.writeFile(temporaryPath, image, { flag: 'wx', mode });
      });
      assert.strictEqual(fs.statSync(targetPath, { bigint: true }).ino, id);
      // Its lock, then its copy.
      assert.deepStrictEqual(scripts.filter(script => script === 'write-lock.js'), ['write-lock.js', 'write-lock.js']);
      const saved = new DatabaseSync(targetPath, { readOnly: true });
      try {
        assert.deepStrictEqual(saved.prepare("SELECT name FROM sqlite_schema").all().map(row => row.name), ['t']);
      } finally {
        saved.close();
      }
      assert.deepStrictEqual(fs.readdirSync(directory), ['database.db']);
    });
  });

  for (const pages of ['many', 'one'] as const) {
    it(`writes a snapshot ${pages === 'one' ? 'of one page ' : ''}into the file it resolved, which keeps its number`, async (t) => {
      nothingReadsEntries(t);
      await withScratchDirectory(async (directory) => {
        const targetPath = path.join(fs.realpathSync.native(directory), 'database.db');
        database(targetPath, 'old');
        const id = fs.statSync(targetPath, { bigint: true }).ino;
        const image = imageOf(directory, 'snapshot marker', pages);
        await writeDatabaseSnapshotAtomically(fs, undefined, targetPath, async (temporaryPath, mode) => {
          await fs.promises.writeFile(temporaryPath, image, { flag: 'wx', mode });
        });
        assert.strictEqual(fs.statSync(targetPath, { bigint: true }).ino, id);
        const saved = new DatabaseSync(targetPath, { readOnly: true });
        try {
          assert.deepStrictEqual(
            saved.prepare("SELECT name FROM sqlite_schema ORDER BY name").all().map(row => row.name),
            [pages === 'one' ? 'marker' : 't']
          );
          assert.strictEqual(saved.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
        } finally {
          saved.close();
        }
        assert.deepStrictEqual(fs.readdirSync(directory), ['database.db']);
      });
    });

    for (const [what, put] of [
      ['a file of another account\'s at its name', (targetPath: string) => {
        fs.renameSync(targetPath, `${targetPath}.moved`);
        fs.writeFileSync(targetPath, '', { mode: 0o666 });
      }],
      ['a link to another database of this account\'s at its name', (targetPath: string) => {
        fs.renameSync(targetPath, `${targetPath}.moved`);
        fs.symlinkSync(path.join(path.dirname(targetPath), 'other.db'), targetPath);
      }]
    ] as const) {
      it(`writes nothing of a snapshot${pages === 'one' ? ' of one page' : ''} into ${what}, which the copy finds at the name`, async (t) => {
        nothingReadsEntries(t);
        await withScratchDirectory(async (directory) => {
          const real = fs.realpathSync(directory);
          const targetPath = path.join(real, 'database.db');
          database(targetPath, 'old');
          database(path.join(real, 'other.db'), 'other');
          const before = { moved: fs.readFileSync(targetPath), other: fs.readFileSync(path.join(real, 'other.db')) };
          const image = imageOf(directory, 'snapshot marker', pages);
          const state = putBeforeTheCopyOpens(t, () => put(targetPath));
          const failure = await writeDatabaseSnapshotAtomically(fs, undefined, targetPath, async (temporaryPath, mode) => {
            await fs.promises.writeFile(temporaryPath, image, { flag: 'wx', mode });
          }).then(() => undefined, (error: unknown) => error);
          assert.ok(state.put);
          // What is under the name first, then how the save ended.
          const at = fs.readFileSync(targetPath);
          assert.ok(!at.includes('snapshot marker'), 'the snapshot was written under the name');
          assert.match(String((failure as Error | undefined)?.message), /target changed during the save/);
          if (what.startsWith('a file')) assert.strictEqual(at.byteLength, 0);
          assert.ok(fs.readFileSync(`${targetPath}.moved`).equals(before.moved));
          assert.ok(fs.readFileSync(path.join(real, 'other.db')).equals(before.other));
          assert.deepStrictEqual(fs.readdirSync(directory).filter(name => /-(journal|wal|shm)$/.test(name)), []);
        });
      });
    }
  }

  /**
   * Runs `open` once right before this process's SQLite opens the file a copy goes into, and `check` once
   * right before the copy's first step is looked at.
   */
  const aroundTheCopy = (t: { after(fn: () => void): void }, open: () => void, check?: () => void): { open: boolean; check: boolean } => {
    const sqlite = require('node:sqlite') as { backup: (...args: unknown[]) => Promise<unknown> };
    const real = sqlite.backup;
    const state = { open: false, check: false };
    sqlite.backup = (...args: unknown[]) => {
      const [source, to, options] = args as [unknown, unknown, { progress?: () => void } | undefined];
      if (state.open) return real(source, to, options);
      state.open = true;
      open();
      return real(source, to, options && {
        ...options,
        progress: () => {
          if (check && !state.check) {
            state.check = true;
            check();
          }
          options.progress?.();
        }
      });
    };
    t.after(() => { sqlite.backup = real; });
    return state;
  };

  for (const back of [false, true]) {
    it(`writes nothing into another file under its name${back ? ', also one moved away again,' : ''} while another part of this process opens the file resolved`, async (t) => {
      nothingReadsEntries(t);
      await withScratchDirectory(async (directory) => {
        const real = fs.realpathSync(directory);
        const targetPath = path.join(real, 'database.db');
        database(targetPath, 'old');
        const id = fs.statSync(targetPath, { bigint: true }).ino;
        const image = imageOf(directory, 'snapshot marker', 'many');
        const readers: Array<InstanceType<typeof DatabaseSync>> = [];
        t.after(() => readers.forEach(reader => reader.close()));
        // Another extension of the same process reads the database the save resolved, in a transaction.
        const readFrom = (file: string): void => {
          const reader = new DatabaseSync(file, { readOnly: true });
          readers.push(reader);
          reader.exec('BEGIN');
          reader.prepare('SELECT count(*) FROM sqlite_schema').get();
        };
        const elsewhere = path.join(real, 'elsewhere');
        const state = aroundTheCopy(t, () => {
          fs.renameSync(targetPath, `${targetPath}.moved`);
          fs.writeFileSync(targetPath, '', { mode: 0o666 });
          readFrom(`${targetPath}.moved`);
        }, back ? () => {
          fs.renameSync(targetPath, elsewhere);
          fs.renameSync(`${targetPath}.moved`, targetPath);
          readFrom(targetPath);
        } : undefined);
        const failure = await writeDatabaseSnapshotAtomically(fs, undefined, targetPath, async (temporaryPath, mode) => {
          await fs.promises.writeFile(temporaryPath, image, { flag: 'wx', mode });
        }).then(() => undefined, (error: unknown) => error);
        assert.ok(state.open && state.check === back);
        // The file that had the name when the copy opened it, first.
        assert.strictEqual(fs.readFileSync(back ? elsewhere : targetPath).byteLength, 0);
        assert.match(String((failure as Error | undefined)?.message), /target changed during the save/);
        // The file resolved, under the name again or not, as it was.
        const resolved = back ? targetPath : `${targetPath}.moved`;
        assert.strictEqual(fs.statSync(resolved, { bigint: true }).ino, id);
        assert.ok(!fs.readFileSync(resolved).includes('snapshot marker'));
      });
    });
  }

  it('saves while another part of this process opens other files and databases as the copy opens its file', async (t) => {
    nothingReadsEntries(t);
    await withScratchDirectory(async (directory) => {
      const real = fs.realpathSync(directory);
      const targetPath = path.join(real, 'database.db');
      database(targetPath, 'old');
      database(path.join(real, 'other.db'), 'other');
      const id = fs.statSync(targetPath, { bigint: true }).ino;
      const image = imageOf(directory, 'snapshot marker', 'many');
      const kept: number[] = [];
      let other: InstanceType<typeof DatabaseSync> | undefined;
      t.after(() => {
        kept.forEach(descriptor => fs.closeSync(descriptor));
        other?.close();
      });
      const state = aroundTheCopy(t, () => {
        for (let index = 0; index < 8; index++) {
          fs.writeFileSync(path.join(real, `busy-${index}`), 'busy');
          kept.push(fs.openSync(path.join(real, `busy-${index}`), 'r'));
        }
        // A database of another extension's, in a write transaction while the copy's first step is made.
        other = new DatabaseSync(path.join(real, 'other.db'));
        other.exec('BEGIN IMMEDIATE');
      });
      await writeDatabaseSnapshotAtomically(fs, undefined, targetPath, async (temporaryPath, mode) => {
        await fs.promises.writeFile(temporaryPath, image, { flag: 'wx', mode });
      });
      other!.exec('COMMIT');
      assert.ok(state.open);
      assert.strictEqual(fs.statSync(targetPath, { bigint: true }).ino, id);
      assert.ok(fs.readFileSync(targetPath).includes('snapshot marker'));
    });
  });

  it('makes the copies of one thread into one file one at a time', async (t) => {
    nothingReadsEntries(t);
    await withScratchDirectory(async (directory) => {
      const real = fs.realpathSync(directory);
      const targetPath = path.join(real, 'database.db');
      database(targetPath, 'old');
      const resolved = fs.statSync(targetPath, { bigint: true });
      const snapshots = ['a', 'b'].map(name => {
        const snapshotPath = path.join(real, `snapshot-${name}.db`);
        fs.writeFileSync(snapshotPath, imageOf(directory, `snapshot ${name}`, 'many'));
        return snapshotPath;
      });
      const sqlite = require('node:sqlite') as { backup: (...args: unknown[]) => Promise<unknown> };
      const realBackup = sqlite.backup;
      const spans: Array<[string, string]> = [];
      let running = 0;
      let together = false;
      sqlite.backup = async (...args: unknown[]) => {
        running++;
        if (running > 1) together = true;
        spans.push(['start', String(args[1])]);
        try {
          // The copy goes on past a turn of the event loop, where the other one could start.
          await new Promise(resolve => setTimeout(resolve, 20));
          return await realBackup(...args);
        } finally {
          running--;
          spans.push(['end', String(args[1])]);
        }
      };
      t.after(() => { sqlite.backup = realBackup; });
      await Promise.all(snapshots.map(snapshotPath => writeInto(snapshotPath, targetPath, resolved, () => () => undefined, () => undefined, () => undefined)));
      assert.ok(!together, JSON.stringify(spans));
      assert.strictEqual(spans.length, 4);
    });
  });

  // As root, which makes the files of three accounts: the save runs as the database's owner (1000), and the
  // journal is put there by another account (1001) of the database's group, which its entries deny.
  for (const by of ['here', 'the runtime'] as const) {
  it(`copies through a journal of its own where an empty one of another account's is beside the file (copied ${by})`, { skip: process.geteuid?.() !== 0 && 'run as root, which makes other accounts\' files' }, async (t) => {
    if (by === 'the runtime' && !runtimeKnown()) {
      t.skip('no runtime is used for the saves here');
      return;
    }
    nothingReadsEntries(t, by === 'here' ? 'none' : 'locks and copies');
    const [owner, other, group] = [1000, 1001, 2001];
    // In /tmp, which the database's owner reaches whatever TMPDIR a hook of this file has pointed at a folder of its own.
    const directory = fs.mkdtempSync(path.join('/tmp', 'sqlite-explorer-into-journal-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    // The group may add names to the folder.
    fs.chownSync(directory, owner, group);
    fs.chmodSync(directory, 0o770);
    const targetPath = path.join(directory, 'database.db');
    database(targetPath, 'old pages');
    fs.chownSync(targetPath, owner, group);
    fs.chmodSync(targetPath, 0o660);
    // Its group may not use it; one other account may, which leaves the group bits of its mode (the entries' mask) as they were.
    childProcess.execFileSync('/usr/bin/setfacl', ['-m', 'g::---,u:65534:rw-', targetPath]);
    const journal = `${targetPath}-journal`;
    fs.writeFileSync(journal, '', { mode: 0o666 });
    fs.chownSync(journal, other, other);
    // What is written into that file, read through a descriptor kept on it.
    const kept = fs.openSync(journal, 'r');
    const image = imageOf(directory, 'snapshot marker', 'many');
    fs.chownSync(directory, owner, group);
    process.seteuid!(owner);
    try {
      await writeDatabaseSnapshotAtomically(fs, undefined, targetPath, async (temporaryPath, mode) => {
        await fs.promises.writeFile(temporaryPath, image, { flag: 'wx', mode });
      });
    } finally {
      process.seteuid!(0);
    }
    try {
      assert.strictEqual(fs.fstatSync(kept).size, 0, 'the old pages were written into the other account\'s file');
      assert.ok(!fs.existsSync(journal) || fs.statSync(journal).uid !== other);
    } finally {
      fs.closeSync(kept);
    }
    const saved = new DatabaseSync(targetPath, { readOnly: true });
    try {
      assert.deepStrictEqual(saved.prepare("SELECT name FROM sqlite_schema").all().map(row => row.name), ['t']);
    } finally {
      saved.close();
    }
  });
  }
});

describe('what saves stopped half way left beside a database and in the temporary folder', () => {
  const posix = { skip: process.platform === 'win32' && 'macOS and Linux' };
  const windows = { skip: process.platform !== 'win32' && 'Windows' };
  const twoDaysAgo = (): Date => new Date(Date.now() - 2 * 86_400_000);
  const uuid = (n: number): string => `0f0e0d0c-0b0a-4908-8706-0504030201${String(n).padStart(2, '0')}`;
  const aged = async (at: string, when = twoDaysAgo()): Promise<void> => { await fs.promises.utimes(at, when, when); };
  const fileAt = async (at: string, content: string, old = true): Promise<void> => {
    await fs.promises.writeFile(at, content, { mode: 0o600 });
    if (old) await aged(at);
  };
  const directoryAt = async (at: string, files: Record<string, string>, old = true): Promise<void> => {
    await fs.promises.mkdir(at, { mode: 0o700 });
    for (const [name, content] of Object.entries(files)) await fileAt(path.join(at, name), content, old);
    if (old) await aged(at);
  };
  let savedTemporary: string | undefined;
  let savedPrograms = { ...entryPrograms };
  beforeEach(() => {
    savedTemporary = process.env.TMPDIR;
    leftoverSweeps.swept.clear();
    leftoverSweeps.temporary = false;
    // macOS: as when the program that reads entries has answered in this session.
    savedPrograms = { ...entryPrograms };
    Object.assign(entryPrograms, { answered: 1, silent: 0 });
  });
  afterEach(() => {
    if (savedTemporary === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = savedTemporary;
    Object.assign(entryPrograms, savedPrograms);
  });
  const save = async (targetPath: string, log: string[], files: typeof fs = fs): Promise<void> => {
    await writeDatabaseSnapshotAtomically(files, undefined, targetPath, async (candidatePath) => {
      await fs.promises.writeFile(candidatePath, 'new database bytes', { flag: 'wx', mode: 0o600 });
    }, undefined, (_level, message) => { log.push(message); });
    await leftoverSweeps.pending;
  };

  for (const temporaryShared of [false, true]) {
    it(`removes, once per folder, what is of a save's shapes and a day older than the save, and leaves the rest whole${temporaryShared ? ', and nothing in a temporary folder others can add names to' : ''}`, posix, async () => {
      await withScratchDirectory(async (directory) => {
        const folder = path.join(directory, 'folder');
        await fs.promises.mkdir(folder, { mode: 0o755 });
        const temporary = path.join(directory, 'temporary');
        await fs.promises.mkdir(temporary, { mode: 0o700 });
        if (temporaryShared) await fs.promises.chmod(temporary, 0o1777);
        process.env.TMPDIR = temporary;
        const elsewhere = path.join(directory, 'elsewhere');
        await fs.promises.mkdir(elsewhere, { mode: 0o755 });
        await fileAt(path.join(elsewhere, 'notes.txt'), 'notes');
        await directoryAt(path.join(elsewhere, 'kept'), { 'database.db': 'theirs' });
        const targetPath = path.join(folder, 'database.db');
        await fs.promises.writeFile(targetPath, 'old database bytes');
        // Beside the database.
        await fileAt(path.join(folder, `.database.db.sqlite-explorer-${uuid(1)}.tmp`), 'a copy');
        await fileAt(path.join(folder, `.database.db.sqlite-explorer-${uuid(2)}.tmp`), 'a copy', false);
        await fileAt(path.join(folder, `.database.db.sqlite-explorer-${uuid(3)}.mode`), '');
        await fileAt(path.join(folder, `.database.db.sqlite-explorer-${uuid(4)}.mode`), 'not empty');
        await fileAt(path.join(folder, `.other.db.sqlite-explorer-${uuid(5)}.new`), '');
        await fs.promises.symlink(path.join(elsewhere, 'notes.txt'), path.join(folder, `.database.db.sqlite-explorer-${uuid(6)}.tmp`));
        await directoryAt(path.join(folder, '.database.db.sqlite-explorer-abcdef'), { 'database.db': 'a copy', 'database.db-journal': '' });
        await directoryAt(path.join(folder, '.database.db.sqlite-explorer-ghijkl'), { 'database.db': 'a copy', 'notes.txt': 'notes' });
        await directoryAt(path.join(folder, '.database.db.sqlite-explorer-mnopqr'), { 'database.db': 'a copy' }, false);
        await directoryAt(path.join(folder, '.database.db.sqlite-explorer-stuvwx'), { [`.database.db.sqlite-explorer-${uuid(7)}.tmp`]: 'a copy', '.mode': '' });
        await fs.promises.symlink(path.join(elsewhere, 'kept'), path.join(folder, '.database.db.sqlite-explorer-linked'));
        await fileAt(path.join(folder, 'notes.txt'), 'notes');
        // In the temporary folder.
        await directoryAt(path.join(temporary, 'sqlite-explorer-mode-aaaaaa'), { mode: '' });
        await directoryAt(path.join(temporary, 'sqlite-explorer-locks-bbbbbb'), { 'probe.db': 'probe', 'probe.db-journal': '' });
        await directoryAt(path.join(temporary, 'sqlite-explorer-name-cccccc'), { held: '', other: 'other' });
        await directoryAt(path.join(temporary, 'sqlite-explorer-dddddd'), { made: '' }, false);
        await directoryAt(path.join(temporary, 'sqlite-explorer-eeeeee'), { made: '' });
        const log: string[] = [];

        await save(targetPath, log);

        assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes');
        assert.deepStrictEqual((await fs.promises.readdir(folder)).sort(), [
          `.database.db.sqlite-explorer-${uuid(2)}.tmp`,
          `.database.db.sqlite-explorer-${uuid(4)}.mode`,
          `.database.db.sqlite-explorer-${uuid(6)}.tmp`,
          '.database.db.sqlite-explorer-ghijkl',
          '.database.db.sqlite-explorer-linked',
          '.database.db.sqlite-explorer-mnopqr',
          'database.db',
          'notes.txt'
        ].sort());
        assert.deepStrictEqual((await fs.promises.readdir(path.join(folder, '.database.db.sqlite-explorer-ghijkl'))).sort(), ['database.db', 'notes.txt']);
        assert.strictEqual(await fs.promises.readFile(path.join(elsewhere, 'notes.txt'), 'utf8'), 'notes');
        assert.strictEqual(await fs.promises.readFile(path.join(elsewhere, 'kept', 'database.db'), 'utf8'), 'theirs');
        assert.deepStrictEqual((await fs.promises.readdir(temporary)).sort(), temporaryShared
          ? ['sqlite-explorer-dddddd', 'sqlite-explorer-eeeeee', 'sqlite-explorer-locks-bbbbbb', 'sqlite-explorer-mode-aaaaaa', 'sqlite-explorer-name-cccccc']
          : ['sqlite-explorer-dddddd', 'sqlite-explorer-name-cccccc']);
        const said = log.filter((line) => /stopped half way/.test(line));
        assert.strictEqual(said.length, 1, log.join(' | '));
        assert.match(said[0], /sqlite-explorer-ghijkl' holds what a save does not make there, and is left whole/);
        assert.strictEqual(/sqlite-explorer-name-cccccc/.test(said[0]), !temporaryShared, said[0]);

        // Once per folder in a session: what is left there later stays until the next session.
        await fileAt(path.join(folder, `.database.db.sqlite-explorer-${uuid(8)}.tmp`), 'a copy');
        await directoryAt(path.join(temporary, 'sqlite-explorer-mode-ffffff'), { mode: '' });
        await save(targetPath, log);
        assert.strictEqual(fs.existsSync(path.join(folder, `.database.db.sqlite-explorer-${uuid(8)}.tmp`)), true);
        assert.strictEqual(fs.existsSync(path.join(temporary, 'sqlite-explorer-mode-ffffff')), true);
      });
    });
  }

  it('looks for nothing in another folder at the destination folder\'s path once the save is done', posix, async () => {
    await withScratchDirectory(async (directory) => {
      const folder = path.join(directory, 'folder');
      const moved = path.join(directory, 'moved');
      await fs.promises.mkdir(folder, { mode: 0o755 });
      process.env.TMPDIR = directory;
      const targetPath = path.join(folder, 'database.db');
      await fs.promises.writeFile(targetPath, 'old database bytes');
      const left = `.database.db.sqlite-explorer-${uuid(1)}.tmp`;
      await fileAt(path.join(folder, left), 'a copy');
      const resolved = fs.realpathSync(targetPath);
      let saved = false;
      let swapped = false;
      // Once the save is done, the folder is moved
      // and another put at its path, with a database and a file of the leftover's name.
      const files = new Proxy(fs, {
        get(real, key) {
          if (key !== 'lstatSync') return Reflect.get(real, key);
          return (file: fs.PathLike, ...rest: unknown[]) => {
            if (saved && !swapped && String(file) === resolved) {
              swapped = true;
              real.renameSync(folder, moved);
              real.mkdirSync(folder, { mode: 0o755 });
              real.writeFileSync(targetPath, 'another database');
              real.writeFileSync(path.join(folder, left), 'another file');
              real.utimesSync(path.join(folder, left), twoDaysAgo(), twoDaysAgo());
            }
            return (real.lstatSync as (...given: unknown[]) => unknown)(file, ...rest);
          };
        }
      });
      const log: string[] = [];
      await writeDatabaseSnapshotAtomically(files, undefined, targetPath, async (candidatePath) => {
        await fs.promises.writeFile(candidatePath, 'new database bytes', { flag: 'wx', mode: 0o600 });
      }, undefined, (_level, message) => { log.push(message); });
      saved = true;
      await leftoverSweeps.pending;
      assert.strictEqual(swapped, true);
      assert.strictEqual(await fs.promises.readFile(path.join(folder, left), 'utf8'), 'another file');
      assert.strictEqual(await fs.promises.readFile(path.join(moved, 'database.db'), 'utf8'), 'new database bytes');
      assert.deepStrictEqual(log.filter((line) => /stopped half way/.test(line)), []);
    });
  });
  it('leaves a file of a leftover\'s name that has another name too, and what that file has', posix, async (t) => {
    const before = accessEntryTools.use;
    accessEntryTools.use = undefined;
    accessEntryTools.storedLists = undefined;
    t.after(() => { accessEntryTools.use = before; accessEntryTools.storedLists = false; });
    await withScratchDirectory(async (directory) => {
      const folder = path.join(directory, 'folder');
      await fs.promises.mkdir(folder, { mode: 0o755 });
      process.env.TMPDIR = directory;
      const targetPath = path.join(folder, 'database.db');
      await fs.promises.writeFile(targetPath, 'old database bytes');
      // A file of this account's that refuses its removal (macOS), with a second name of a leftover's shape beside the database.
      const kept = path.join(directory, 'kept.db');
      await fileAt(kept, 'kept');
      if (process.platform === 'darwin') assert.strictEqual(childProcess.spawnSync('/bin/chmod', ['+a', 'everyone deny delete', kept]).status, 0);
      const entriesOf = (file: string): string => process.platform === 'darwin' ? childProcess.execFileSync('/bin/ls', ['-le', file], { encoding: 'utf8' }).split('\n').slice(1).join('\n') : '';
      const entries = entriesOf(kept);
      const linked = path.join(folder, `.database.db.sqlite-explorer-${uuid(9)}.tmp`);
      await fs.promises.link(kept, linked);
      // And inside a directory of a leftover's shape.
      await directoryAt(path.join(folder, '.database.db.sqlite-explorer-linked'), {});
      await fs.promises.link(kept, path.join(folder, '.database.db.sqlite-explorer-linked', 'database.db'));
      await aged(path.join(folder, '.database.db.sqlite-explorer-linked'));
      await aged(kept);
      const log: string[] = [];
      let entriesAfter = '';

      try {
        await save(targetPath, log);
      } finally {
        entriesAfter = entriesOf(kept);
        if (process.platform === 'darwin') childProcess.spawnSync('/bin/chmod', ['-N', kept]);
      }

      if (process.platform === 'darwin') assert.match(entries, /deny delete/);
      assert.strictEqual(entriesAfter, entries, 'the file keeps its entries');
      assert.strictEqual(fs.statSync(kept).mode & 0o777, 0o600);
      assert.strictEqual(fs.existsSync(linked), true);
      assert.strictEqual(fs.existsSync(path.join(folder, '.database.db.sqlite-explorer-linked', 'database.db')), true);
      assert.strictEqual(await fs.promises.readFile(kept, 'utf8'), 'kept');
      assert.match(log.filter((line) => /stopped half way/.test(line)).join(' | '), /sqlite-explorer-linked' holds what a save does not make there, and is left whole/);
    });
  });

  for (const shared of ['adds names', 'renames on the way', 'rights kept elsewhere'] as const) {
    it(`${shared === 'rights kept elsewhere' ? 'removes only files of a save\'s shapes beside a database on a volume whose rights a server keeps' : `looks for nothing beside a database in a folder where another account ${shared === 'adds names' ? 'can add names' : 'can rename on the way to it'}`}`, posix, async (t) => {
      await withScratchDirectory(async (directory) => {
        const parent = path.join(directory, 'parent');
        await fs.promises.mkdir(parent, { mode: 0o755 });
        const folder = path.join(parent, 'folder');
        await fs.promises.mkdir(folder, { mode: 0o755 });
        // Every account may add names to the folder (sticky, as /tmp), or rename what is in its parent,
        // or the folder is on a volume whose rights a server keeps (modelled).
        if (shared === 'adds names') await fs.promises.chmod(folder, 0o1777);
        else if (shared === 'renames on the way') await fs.promises.chmod(parent, 0o777);
        const real = fs.realpathSync(folder);
        let files: typeof fs = fs;
        if (shared === 'rights kept elsewhere') {
          const kindOf = volumeKinds.of;
          t.after(() => { volumeKinds.of = kindOf; });
          volumeKinds.of = () => ({ kind: 'nfs', local: false });
          files = new Proxy(fs, {
            get(realFs, key) {
              if (key !== 'statfsSync') return Reflect.get(realFs, key);
              return (file: fs.PathLike, options?: fs.StatFsOptions) => {
                const stats = realFs.statfsSync(file, options);
                return String(file) === real ? { ...stats, type: 0x6969 } : stats;
              };
            }
          });
        }
        process.env.TMPDIR = directory;
        const targetPath = path.join(folder, 'database.db');
        await fs.promises.writeFile(targetPath, 'old database bytes');
        const left = path.join(folder, `.database.db.sqlite-explorer-${uuid(1)}.tmp`);
        await fileAt(left, 'a copy');
        await directoryAt(path.join(folder, '.database.db.sqlite-explorer-abcdef'), { 'database.db': 'a copy' });
        const log: string[] = [];

        await save(targetPath, log, files);

        assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes');
        // Where a server keeps the rights, a file of a save's shape goes whoever's it is, and a directory stays.
        assert.deepStrictEqual((await fs.promises.readdir(folder)).sort(), [...(shared === 'rights kept elsewhere' ? [] : [path.basename(left)]), '.database.db.sqlite-explorer-abcdef', 'database.db'].sort());
        assert.deepStrictEqual(log.filter((line) => /stopped half way/.test(line)), []);
        await fs.promises.chmod(parent, 0o755);
      });
    });
  }
  for (const programs of ['never answered', 'once gave no answer'] as const) {
    it(`looks at nothing on macOS where the program that reads entries ${programs} in this session`, { skip: process.platform !== 'darwin' && 'macOS' }, async () => {
      await withScratchDirectory(async (directory) => {
        const folder = path.join(directory, 'folder');
        await fs.promises.mkdir(folder, { mode: 0o755 });
        process.env.TMPDIR = directory;
        Object.assign(entryPrograms, programs === 'never answered' ? { answered: 0, silent: 0 } : { answered: 3, silent: 1 });
        const targetPath = path.join(folder, 'database.db');
        await fs.promises.writeFile(targetPath, 'old database bytes');
        const left = path.join(folder, `.database.db.sqlite-explorer-${uuid(1)}.tmp`);
        await fileAt(left, 'a copy');
        await save(targetPath, []);
        assert.strictEqual(fs.existsSync(left), true);
      });
    });
  }

  it('looks at a folder\'s rights only where it holds something of a save\'s shapes', posix, async () => {
    await withScratchDirectory(async (directory) => {
      const folder = path.join(directory, 'folder');
      await fs.promises.mkdir(folder, { mode: 0o755 });
      process.env.TMPDIR = directory;
      const targetPath = path.join(folder, 'database.db');
      await fs.promises.writeFile(targetPath, 'old database bytes');
      const real = fs.realpathSync(folder);
      let saved = false;
      const looks: string[] = [];
      // What the looks at rights read: the folder's volume and its owner and mode.
      const files = new Proxy(fs, {
        get(realFs, key) {
          if (key !== 'statfsSync' && key !== 'statSync') return Reflect.get(realFs, key);
          return (file: fs.PathLike, ...rest: unknown[]) => {
            if (saved && String(file) === real) looks.push(String(key));
            return (Reflect.get(realFs, key) as (...given: unknown[]) => unknown)(file, ...rest);
          };
        }
      });
      for (const leftover of [false, true]) {
        looks.length = 0;
        leftoverSweeps.swept.clear();
        if (leftover) await fileAt(path.join(folder, `.database.db.sqlite-explorer-${uuid(1)}.tmp`), 'a copy');
        saved = false;
        await writeDatabaseSnapshotAtomically(files, undefined, targetPath, async (candidatePath) => {
          await fs.promises.writeFile(candidatePath, 'new database bytes', { flag: 'wx', mode: 0o600 });
        });
        saved = true;
        await leftoverSweeps.pending;
        assert.strictEqual(looks.length > 0, leftover, looks.join());
      }
      assert.deepStrictEqual(await fs.promises.readdir(folder), ['database.db']);
    });
  });

  it('looks at no more names than it is given, and says so', posix, async () => {
    await withScratchDirectory(async (directory) => {
      const folder = path.join(directory, 'folder');
      await fs.promises.mkdir(folder, { mode: 0o755 });
      process.env.TMPDIR = directory;
      const targetPath = path.join(folder, 'database.db');
      await fs.promises.writeFile(targetPath, 'old database bytes');
      for (let i = 0; i < 10; i++) await fs.promises.writeFile(path.join(folder, `other-${i}`), '');
      const most = leftoverSweeps.mostEntries;
      leftoverSweeps.mostEntries = 4;
      const log: string[] = [];
      try {
        await save(targetPath, log);
      } finally {
        leftoverSweeps.mostEntries = most;
      }
      assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes');
      assert.match(log.filter((line) => /stopped half way/.test(line)).join(' | '), /only the first 4 names in '.*folder' were looked at/);
    });
  });

});

describe('what saves stopped half way left beside a database on Windows', { skip: process.platform !== 'win32' && 'Windows' }, () => {
  const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000);
  const left = (folder: string, n: number, kind = 'tmp'): string => path.join(folder, `.database.db.sqlite-explorer-0f0e0d0c-0b0a-4908-8706-0504030201${String(n).padStart(2, '0')}.${kind}`);
  // A folder whose list lets only this account, SYSTEM and Administrators in, or one that also lets Users add files.
  const windowsFolder = async (directory: string, shared: boolean): Promise<string> => {
    const folder = path.join(directory, shared ? 'shared' : 'private');
    await fs.promises.mkdir(folder);
    const me = childProcess.execFileSync('whoami', [], { encoding: 'utf8' }).trim();
    const grants = [`${me}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F', ...(shared ? ['*S-1-5-32-545:(OI)(CI)(RX,AD,WD)'] : [])];
    childProcess.execFileSync('icacls', [folder, '/inheritance:r', '/grant:r', ...grants], { encoding: 'utf8' });
    return folder;
  };
  for (const shared of [false, true]) {
    it(`${shared ? 'leaves' : 'removes'} the copy a paged save stopped half way left beside a database a day before${shared ? ', in a folder other accounts may add files to' : ''} (Windows)`, async () => {
      await withScratchDirectory(async (directory) => {
        const folder = await windowsFolder(fs.realpathSync.native(directory), shared);
        const targetPath = path.join(folder, 'database.db');
        await fs.promises.writeFile(targetPath, 'old database bytes');
        const old = [left(folder, 1), left(folder, 3, 'hld')];
        const fresh = left(folder, 2);
        for (const at of [...old, fresh]) await fs.promises.writeFile(at, at.endsWith('.tmp') ? 'a copy' : '');
        for (const at of old) await fs.promises.utimes(at, twoDaysAgo, twoDaysAgo);
        const log: string[] = [];

        await writeDatabaseSnapshotAtomically(fs, undefined, targetPath, async (candidatePath) => {
          await fs.promises.writeFile(candidatePath, 'new database bytes', { flag: 'wx' });
        }, undefined, (_level, message) => { log.push(message); });
        // Where saves look for what saves stopped half way left: once that look is over.
        await (leftoverSweeps as typeof leftoverSweeps | undefined)?.pending;

        assert.strictEqual(await fs.promises.readFile(targetPath, 'utf8'), 'new database bytes');
        assert.deepStrictEqual((await fs.promises.readdir(folder)).sort(), (shared ? [...old, fresh] : [fresh]).map((at) => path.basename(at)).concat('database.db').sort());
        assert.deepStrictEqual(log.filter((line) => /stopped half way/.test(line)), []);
      });
    });
  }

  it('holds the folder after a save only where something of a save\'s shapes is there (Windows)', async () => {
    await withScratchDirectory(async (directory) => {
      const folder = await windowsFolder(fs.realpathSync.native(directory), false);
      const targetPath = path.join(folder, 'database.db');
      await fs.promises.writeFile(targetPath, 'old database bytes');
      // The files made under a hold's name once the save has returned, and every other open of such a name then.
      let returned = false;
      const holds: string[] = [];
      const opened: string[] = [];
      const files = new Proxy(fs, {
        get(real, key) {
          if (key !== 'openSync') return Reflect.get(real, key);
          return (at: fs.PathLike, ...rest: unknown[]) => {
            if (returned && String(at).endsWith('.hld')) (rest[0] === 'wx' ? holds : opened).push(path.basename(String(at)));
            return (real.openSync as (...given: unknown[]) => number)(at, ...rest);
          };
        }
      });
      const saved = async (): Promise<void> => {
        returned = false;
        leftoverSweeps.swept.clear();
        await writeDatabaseSnapshotAtomically(files, undefined, targetPath, async (candidatePath) => {
          await fs.promises.writeFile(candidatePath, 'new database bytes', { flag: 'wx' });
        });
        returned = true;
        await (leftoverSweeps as typeof leftoverSweeps | undefined)?.pending;
      };

      // Nothing of a save's shapes there: nothing is made in the folder after the save.
      await saved();
      assert.deepStrictEqual(holds, []);
      assert.deepStrictEqual(await fs.promises.readdir(folder), ['database.db']);

      // A copy a save stopped half way left a day before: the folder is held while it is removed.
      await fs.promises.writeFile(left(folder, 1), 'a copy');
      await fs.promises.utimes(left(folder, 1), twoDaysAgo, twoDaysAgo);
      await saved();
      assert.strictEqual(holds.length, 1);
      // Its own hold is not looked at as something a save left.
      assert.deepStrictEqual(opened, []);
      assert.deepStrictEqual(await fs.promises.readdir(folder), ['database.db']);
    });
  });

  it('never removes the file that holds the folder while it looks, whatever the database\'s time (Windows)', async () => {
    await withScratchDirectory(async (directory) => {
      const folder = await windowsFolder(fs.realpathSync.native(directory), false);
      const targetPath = path.join(folder, 'database.db');
      await fs.promises.writeFile(targetPath, 'old database bytes');
      await fs.promises.writeFile(left(folder, 1), 'a copy');
      await fs.promises.utimes(left(folder, 1), twoDaysAgo, twoDaysAgo);
      // What the look removes by name once the save has returned.
      let returned = false;
      const removed: string[] = [];
      const files = new Proxy(fs, {
        get(real, key) {
          if (key !== 'unlinkSync') return Reflect.get(real, key);
          return (at: fs.PathLike) => {
            if (returned) removed.push(path.basename(String(at)));
            return real.unlinkSync(at);
          };
        }
      });
      leftoverSweeps.swept.clear();
      await writeDatabaseSnapshotAtomically(files, undefined, targetPath, async (candidatePath) => {
        await fs.promises.writeFile(candidatePath, 'new database bytes', { flag: 'wx' });
      });
      returned = true;
      // Between the save and the look, the database's time is set two days ahead: the hold, made now, is then older than a day.
      const ahead = new Date(Date.now() + 2 * 86_400_000);
      fs.utimesSync(targetPath, ahead, ahead);
      await (leftoverSweeps as typeof leftoverSweeps | undefined)?.pending;

      assert.deepStrictEqual(removed, [path.basename(left(folder, 1))]);
      assert.deepStrictEqual(await fs.promises.readdir(folder), ['database.db']);
    });
  });
});
