import './helpers/lock-runtime';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, it } from 'node:test';

import { firstStepLocks, writeDatabaseSnapshotAtomically } from '../../src/atomicDatabaseWrite';
import { entriesUnknown } from '../../src/posixAccessEntries';
import { withoutRuntime } from './helpers/save-lock';
import { withoutChild } from './helpers/save-child';

const linux = process.platform === 'linux';
const scratch = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'smb-save-into-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

/** The file system, with the folder `folder` reported as on an SMB2 volume. */
function asSmbVolume(folder: string): typeof fs {
  const statfsSync = (where: fs.PathLike, options?: { bigint?: boolean }) => {
    const stats = fs.statfsSync(where, options as never) as unknown as Record<string, unknown>;
    if (path.resolve(String(where)) !== folder) return stats;
    return { ...stats, type: options?.bigint ? 0xFE534D42n : 0xFE534D42 };
  };
  return new Proxy(fs, {
    get(target, property) {
      if (property === 'statfsSync') return statfsSync;
      const value = Reflect.get(target, property, target);
      // Bound with what hangs off the function (`realpathSync.native`).
      return typeof value === 'function' ? Object.assign(value.bind(target), value) : value;
    }
  });
}

function database(filePath: string, table: string): void {
  const db = new DatabaseSync(filePath);
  db.exec(`CREATE TABLE ${table}(v); INSERT INTO ${table} VALUES ('${table}');`);
  db.close();
}

function tables(filePath: string): string[] {
  const db = new DatabaseSync(filePath, { readOnly: true });
  try {
    return (db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>).map(row => row.name);
  } finally {
    db.close();
  }
}

/** A snapshot of one page: no table, user_version 7. */
function onePageImage(): Uint8Array {
  const imagePath = path.join(fs.mkdtempSync(path.join(scratch, 'one-page-image-')), 'image.db');
  const empty = new DatabaseSync(imagePath);
  empty.exec('PRAGMA user_version = 7; VACUUM');
  empty.close();
  const image = new Uint8Array(fs.readFileSync(imagePath));
  assert.strictEqual(image.length, 4096, 'a snapshot of one page');
  return image;
}

function freshImage(): Uint8Array {
  const folder = fs.mkdtempSync(path.join(scratch, 'image-'));
  const imagePath = path.join(folder, 'image.db');
  database(imagePath, 'fresh');
  return new Uint8Array(fs.readFileSync(imagePath));
}

describe('saves onto an existing database on a Linux SMB volume', { skip: !linux && 'Linux only' }, () => {
  it('copies the snapshot into the database instead of renaming a copy onto it', async () => {
    for (const smb of [true, false]) {
      const folder = fs.mkdtempSync(path.join(scratch, smb ? 'smb-' : 'local-'));
      const target = path.join(folder, 'db.sqlite');
      database(target, 'old');
      const before = fs.statSync(target, { bigint: true });
      // Where nothing reads the entries of a file on this machine, a local database is written into as well.
      const into = smb || entriesUnknown(fs, { path: target, dev: before.dev, ino: before.ino });
      const image = freshImage();
      await writeDatabaseSnapshotAtomically(smb ? asSmbVolume(folder) : fs, undefined, target, async (temporaryPath, mode) => {
        fs.writeFileSync(temporaryPath, image, { flag: 'wx', mode });
      });
      const after = fs.statSync(target, { bigint: true });
      assert.deepStrictEqual(tables(target), ['fresh']);
      // The control: elsewhere a copy is renamed onto the database.
      assert.strictEqual(after.ino === before.ino, into, into ? 'written into the same file' : 'replaced by a rename');
      assert.deepStrictEqual(fs.readdirSync(folder), ['db.sqlite']);
    }
  });
  it('stops a copy whose name leads to another file before the copy writes a page', async () => {
    for (const [swap, onePage] of [[true, false], [true, true], [false, false], [false, true]]) {
      const folder = fs.mkdtempSync(path.join(scratch, swap ? 'moved-' : 'kept-'));
      const target = path.join(folder, 'db.sqlite');
      const other = path.join(folder, 'other.sqlite');
      database(target, 'old');
      database(other, 'other');
      const otherBytes = fs.readFileSync(other);
      // A snapshot of one page has a first step too.
      const image = onePage ? onePageImage() : freshImage();
      // Another file is given the target's name.
      const sqlite = require('node:sqlite') as { backup: (...args: unknown[]) => Promise<number> };
      const backup = sqlite.backup;
      sqlite.backup = function (this: unknown, ...args: unknown[]) {
        if (swap) {
          fs.renameSync(target, `${target}.away`);
          fs.renameSync(other, target);
        }
        return backup.apply(this, args);
      };
      try {
        // The extension host's copy, whose first step this test watches; the runtime's copy checks the file it opened before it reads.
        // Made in this process, where the backup is seen (helpers/save-child); a child runs the same steps.
        const save = withoutRuntime(() => withoutChild(() => writeDatabaseSnapshotAtomically(asSmbVolume(folder), undefined, target, async (temporaryPath, mode) => {
          fs.writeFileSync(temporaryPath, image, { flag: 'wx', mode });
        })));
        if (swap) {
          await assert.rejects(save, /changed during the save/);
          // The file under the name is the other one, as it was.
          assert.deepStrictEqual(fs.readFileSync(target), otherBytes);
          assert.deepStrictEqual(tables(`${target}.away`), ['old']);
        } else {
          await save;
          assert.deepStrictEqual(tables(target), onePage ? [] : ['fresh']);
        }
      } finally {
        sqlite.backup = backup;
      }
    }
  });

  it('copies a snapshot of one page into the database', async () => {
    const folder = fs.mkdtempSync(path.join(scratch, 'one-page-'));
    const target = path.join(folder, 'db.sqlite');
    database(target, 'old');
    const image = onePageImage();
    const before = fs.statSync(target, { bigint: true });
    await writeDatabaseSnapshotAtomically(asSmbVolume(folder), undefined, target, async (temporaryPath, mode) => {
      fs.writeFileSync(temporaryPath, image, { flag: 'wx', mode });
    });
    assert.strictEqual(fs.statSync(target, { bigint: true }).ino, before.ino);
    assert.deepStrictEqual(tables(target), []);
    const db = new DatabaseSync(target, { readOnly: true });
    try {
      assert.strictEqual((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 7);
    } finally {
      db.close();
    }
  });
});

describe('refuses to save over a database on a Linux SMB volume that it cannot copy into', { skip: !linux && 'Linux only' }, () => {
  const refused = /The database cannot be saved over the existing file '.*' on this SMB share\. Use Save As to a new file\. The file was not changed\.$/;
  // root may write a file whatever its mode.
  const kinds = ['no locks shown', 'empty file, no locks shown', ...(process.getuid?.() === 0 ? [] : ['not writable'])] as const;
  for (const kind of kinds) {
    it(`leaves the file as it was: ${kind}`, async () => {
      const folder = fs.mkdtempSync(path.join(scratch, 'refused-'));
      const target = path.join(folder, 'db.sqlite');
      if (kind.startsWith('empty')) fs.writeFileSync(target, '');
      else database(target, 'old');
      if (kind === 'not writable') fs.chmodSync(target, 0o444);
      const before = fs.statSync(target, { bigint: true });
      const bytes = fs.readFileSync(target);
      const seen = firstStepLocks.seen;
      if (kind !== 'not writable') firstStepLocks.seen = false;
      try {
        const image = freshImage();
        await assert.rejects(writeDatabaseSnapshotAtomically(asSmbVolume(folder), undefined, target, async (temporaryPath, mode) => {
          fs.writeFileSync(temporaryPath, image, { flag: 'wx', mode });
        }), refused);
      } finally {
        firstStepLocks.seen = seen;
      }
      const after = fs.statSync(target, { bigint: true });
      assert.strictEqual(after.ino, before.ino);
      assert.deepStrictEqual(fs.readFileSync(target), bytes);
      assert.deepStrictEqual(fs.readdirSync(folder), ['db.sqlite']);
    });
  }
  it('saves to a new file there, and into a database it can copy into', async () => {
    const folder = fs.mkdtempSync(path.join(scratch, 'saved-'));
    const fresh = path.join(folder, 'new.sqlite');
    const seen = firstStepLocks.seen;
    firstStepLocks.seen = false;
    try {
      const image = freshImage();
      await writeDatabaseSnapshotAtomically(asSmbVolume(folder), undefined, fresh, async (temporaryPath, mode) => {
        fs.writeFileSync(temporaryPath, image, { flag: 'wx', mode });
      });
    } finally {
      firstStepLocks.seen = seen;
    }
    assert.deepStrictEqual(tables(fresh), ['fresh']);
    const target = path.join(folder, 'db.sqlite');
    database(target, 'old');
    const before = fs.statSync(target, { bigint: true });
    const image = freshImage();
    await writeDatabaseSnapshotAtomically(asSmbVolume(folder), undefined, target, async (temporaryPath, mode) => {
      fs.writeFileSync(temporaryPath, image, { flag: 'wx', mode });
    });
    assert.deepStrictEqual(tables(target), ['fresh']);
    assert.strictEqual(fs.statSync(target, { bigint: true }).ino, before.ino, 'written into the same file');
  });
});
