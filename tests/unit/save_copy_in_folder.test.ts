import './helpers/lock-runtime';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, it } from 'node:test';

import { writeDatabaseSnapshotAtomically, type EngineOutput } from '../../src/atomicDatabaseWrite';

// A save on a Linux SMB or FUSE volume makes its copy in the destination's own
// folder, under a name of its own, and writes it through its descriptor; it
// makes no directory there. Before and after the rename it opens the names
// and compares what it finds with the copy it holds open.

const linux = process.platform === 'linux';
const scratch = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'save-copy-in-folder-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

const KINDS = [['SMB', 0xFE534D42], ['FUSE', 0x65735546]] as const;
const COPY_NAME = /^\.db\.sqlite\.sqlite-explorer-[0-9a-f-]+\.tmp$/;

interface Hooks {
  /** Directories made in the folder. */
  made: string[];
  /** Called with the copy's path once it is written, at its first look by name after that. */
  onWrittenLook?: (copy: string) => void;
  /** Called with the copy's path right before it is renamed onto the destination. */
  onPlace?: (copy: string) => void;
}

/** The file system, with `folder` reported as on a volume of the kind `type`. */
function onVolume(folder: string, type: number, hooks: Hooks): typeof fs {
  const statfsSync = (where: fs.PathLike, options?: { bigint?: boolean }) => {
    const stats = fs.statfsSync(where, options as never) as unknown as Record<string, unknown>;
    if (path.resolve(String(where)) !== folder) return stats;
    return { ...stats, type: options?.bigint ? BigInt(type) : type };
  };
  const inFolder = (where: fs.PathLike): boolean => path.dirname(path.resolve(String(where))) === folder;
  const mkdtempSync = (prefix: string, options?: unknown) => {
    const made = fs.mkdtempSync(prefix, options as never) as string;
    if (inFolder(made)) hooks.made.push(made);
    return made;
  };
  const mkdirSync = (where: fs.PathLike, options?: unknown) => {
    if (inFolder(where)) hooks.made.push(String(where));
    return fs.mkdirSync(where, options as never);
  };
  let looked = false;
  const lstatSync = (where: fs.PathLike, options?: unknown) => {
    const found = fs.lstatSync(where, options as never);
    if (!looked && hooks.onWrittenLook && inFolder(where) && COPY_NAME.test(path.basename(String(where))) && found && Number(found.size) > 0) {
      looked = true;
      hooks.onWrittenLook(String(where));
    }
    return found;
  };
  const renameSync = (from: fs.PathLike, to: fs.PathLike) => {
    if (hooks.onPlace && COPY_NAME.test(path.basename(String(from))) && inFolder(from)) hooks.onPlace(String(from));
    return fs.renameSync(from, to);
  };
  const replaced: Record<string, unknown> = { statfsSync, mkdtempSync, mkdirSync, lstatSync, renameSync };
  return new Proxy(fs, {
    get(target, property) {
      if (typeof property === 'string' && property in replaced) return replaced[property];
      const value = Reflect.get(target, property, target);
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

/** A database of many pages, so that a sampled compare picks among them. */
function freshImage(): Uint8Array {
  const imagePath = path.join(fs.mkdtempSync(path.join(scratch, 'image-')), 'image.db');
  const db = new DatabaseSync(imagePath);
  db.exec("CREATE TABLE fresh(v); INSERT INTO fresh VALUES ('fresh');"
    + 'CREATE TABLE pad(b); WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 60) INSERT INTO pad SELECT randomblob(3000) FROM n;');
  db.close();
  return new Uint8Array(fs.readFileSync(imagePath));
}

type Shape = 'image' | 'staged' | 'engine';
const SHAPES: Shape[] = ['image', 'staged', 'engine'];

/** A save of `image` onto `target` in the shape asked for; the engine's calls go to `made`. */
function save(fsx: typeof fs, target: string, image: Uint8Array, shape: Shape, logged: string[], engineMade: string[] = []): Promise<unknown> {
  const logger = (_level: string, message: string) => { logged.push(message); };
  if (shape === 'image') {
    return writeDatabaseSnapshotAtomically(fsx, undefined, target, async () => {
      throw new Error('the image is written by the save itself');
    }, undefined, logger, undefined, undefined, false, undefined, image);
  }
  const engineOutput: EngineOutput | undefined = shape === 'engine' ? {
    shared: true,
    async make(directory, _made, name, mode, shared) {
      engineMade.push(`${directory}|${name}|${shared === true}`);
      const file = path.join(directory, name);
      fs.closeSync(fs.openSync(file, fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, mode));
      const stats = fs.statSync(file, { bigint: true });
      return { dev: stats.dev, ino: stats.ino };
    },
    async release() {}
  } : undefined;
  return writeDatabaseSnapshotAtomically(fsx, undefined, target, async (temporaryPath, mode) => {
    // As VACUUM INTO writes the file it was given, or makes it where it is staged.
    fs.writeFileSync(temporaryPath, image, { flag: shape === 'engine' ? 'r+' : 'wx', mode });
  }, undefined, logger, undefined, undefined, true, undefined, undefined, engineOutput);
}

describe('a save on a Linux SMB or FUSE volume makes its copy in the destination folder', { skip: !linux && 'Linux only' }, () => {
  for (const [kind, type] of KINDS) {
    for (const shape of SHAPES) {
      for (const existing of [false, true]) {
        it(`${kind}, ${shape}, ${existing ? 'onto a file that is not a database' : 'a new file'}: saved, with no directory of its own in the folder`, async () => {
          const folder = fs.mkdtempSync(path.join(scratch, 'folder-'));
          const target = path.join(folder, 'db.sqlite');
          if (existing) fs.writeFileSync(target, 'not a database');
          const hooks: Hooks = { made: [] };
          const engineMade: string[] = [];
          const logged: string[] = [];
          await save(onVolume(folder, type, hooks), target, freshImage(), shape, logged, engineMade);
          assert.deepStrictEqual(tables(target), ['fresh', 'pad']);
          assert.deepStrictEqual(hooks.made, [], 'no directory made in the folder');
          assert.deepStrictEqual(fs.readdirSync(folder), ['db.sqlite']);
          if (shape === 'engine') {
            assert.strictEqual(engineMade.length, 1);
            const [directory, name, shared] = engineMade[0].split('|');
            assert.strictEqual(directory, folder);
            assert.match(name, COPY_NAME);
            assert.strictEqual(shared, 'true', 'made as a file in a folder of other files');
          }
          assert.deepStrictEqual(logged.filter(line => /may remain/.test(line)), []);
        });
      }
    }

    for (const shape of ['image', 'engine'] as Shape[]) {
      it(`${kind}, ${shape}: another file at the copy's name at the rename is not put in place`, async () => {
        const folder = fs.mkdtempSync(path.join(scratch, 'before-'));
        const target = path.join(folder, 'db.sqlite');
        let moved = '';
        const othersBytes = Buffer.from('another program\'s file');
        const hooks: Hooks = {
          made: [],
          onWrittenLook: (copy) => {
            moved = `${copy}.away`;
            fs.renameSync(copy, moved);
            fs.writeFileSync(copy, othersBytes);
          }
        };
        const logged: string[] = [];
        await assert.rejects(save(onVolume(folder, type, hooks), target, freshImage(), shape, logged), /renamed or replaced while it was in use/);
        assert.ok(moved, 'the copy was looked at by name once it was written');
        assert.ok(!fs.existsSync(target), 'nothing at the destination');
        // The file under the copy's name is not this save's: it is left as it is, and the copy where it was moved.
        assert.deepStrictEqual(fs.readFileSync(moved.slice(0, -'.away'.length)), othersBytes);
        assert.deepStrictEqual(tables(moved), ['fresh', 'pad']);
        assert.ok(logged.some(line => /may remain in '.*' under another name/.test(line)), logged.join('\n'));
      });

      it(`${kind}, ${shape}: another file at the destination after the rename is not taken for the copy`, async () => {
        const folder = fs.mkdtempSync(path.join(scratch, 'at-rename-'));
        const target = path.join(folder, 'db.sqlite');
        let moved = '';
        const othersBytes = Buffer.alloc(4096 * 8, 7);
        const hooks: Hooks = {
          made: [],
          onPlace: (copy) => {
            moved = `${copy}.away`;
            fs.renameSync(copy, moved);
            fs.writeFileSync(copy, othersBytes);
          }
        };
        const logged: string[] = [];
        await assert.rejects(save(onVolume(folder, type, hooks), target, freshImage(), shape, logged), /could not confirm that '.*' is the database it wrote/);
        assert.deepStrictEqual(fs.readFileSync(target), othersBytes, 'the other file is where the rename put it, as it was');
        assert.deepStrictEqual(tables(moved), ['fresh', 'pad']);
        assert.ok(logged.some(line => /may remain in '.*' under another name/.test(line)), logged.join('\n'));
      });
    }
  }

  it('on FUSE a file holding the copy\'s bytes is taken for it; on SMB only the copy itself', async () => {
    for (const [kind, type] of KINDS) {
      const folder = fs.mkdtempSync(path.join(scratch, 'same-bytes-'));
      const target = path.join(folder, 'db.sqlite');
      const hooks: Hooks = {
        made: [],
        onPlace: (copy) => {
          const bytes = fs.readFileSync(copy);
          fs.renameSync(copy, `${copy}.away`);
          fs.writeFileSync(copy, bytes);
        }
      };
      const saved = save(onVolume(folder, type, hooks), target, freshImage(), 'image', []);
      if (kind === 'FUSE') {
        await saved;
        assert.deepStrictEqual(tables(target), ['fresh', 'pad']);
      } else {
        await assert.rejects(saved, /could not confirm/);
      }
    }
  });

  it('a save that fails before its copy holds a byte leaves nothing in the folder', async () => {
    for (const [kind, type] of KINDS) {
      const folder = fs.mkdtempSync(path.join(scratch, 'failed-'));
      const target = path.join(folder, 'db.sqlite');
      const logged: string[] = [];
      const engineOutput: EngineOutput = {
        shared: true,
        async make(directory, _made, name, mode) {
          const file = path.join(directory, name);
          fs.closeSync(fs.openSync(file, fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, mode));
          const stats = fs.statSync(file, { bigint: true });
          return { dev: stats.dev, ino: stats.ino };
        },
        async release() {}
      };
      await assert.rejects(writeDatabaseSnapshotAtomically(onVolume(folder, type, { made: [] }), undefined, target, async () => {
        throw new Error('the engine failed');
      }, undefined, (_level: string, message: string) => { logged.push(message); }, undefined, undefined, true, undefined, undefined, engineOutput), /the engine failed/);
      assert.deepStrictEqual(fs.readdirSync(folder), [], kind);
      assert.deepStrictEqual(logged.filter(line => /may remain/.test(line)), [], kind);
    }
  });

  it('an engine that cannot make its file in a folder of other files has its copy staged, then copied into the folder', async () => {
    for (const [, type] of KINDS) {
      const folder = fs.mkdtempSync(path.join(scratch, 'not-shared-'));
      const target = path.join(folder, 'db.sqlite');
      const hooks: Hooks = { made: [] };
      const image = freshImage();
      const handed: string[] = [];
      const engineOutput: EngineOutput = {
        async make() {
          throw new Error('not asked');
        },
        async release() {}
      };
      await writeDatabaseSnapshotAtomically(onVolume(folder, type, hooks), undefined, target, async (temporaryPath, mode) => {
        handed.push(temporaryPath);
        fs.writeFileSync(temporaryPath, image, { flag: 'wx', mode });
      }, undefined, undefined, undefined, undefined, true, undefined, undefined, engineOutput);
      assert.deepStrictEqual(tables(target), ['fresh', 'pad']);
      assert.deepStrictEqual(hooks.made, []);
      assert.strictEqual(handed.length, 1);
      assert.notStrictEqual(path.dirname(path.dirname(handed[0])), folder, 'staged outside the folder');
    }
  });
});
