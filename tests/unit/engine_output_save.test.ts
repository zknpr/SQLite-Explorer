import './helpers/lock-runtime';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, it } from 'node:test';
import { writeDatabaseSnapshotAtomically, type EngineOutput } from '../../src/atomicDatabaseWrite';

// A save whose engine runs in another process and makes its own file through
// a descriptor of the directory made for it (`engineOutput`, native:
// makeOutput). Modelled here in this process: the engine makes the file by
// name in the directory it was told of, once that is the directory made.

let realTemporary: string | undefined;
let realRuntimeFolder: string | undefined;
let ownTemporary = '';
let scratch = '';
beforeEach(() => {
  realTemporary = process.env.TMPDIR;
  realRuntimeFolder = process.env.XDG_RUNTIME_DIR;
  delete process.env.XDG_RUNTIME_DIR;
  scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'engine-output-')));
  // A temporary folder of this test's own: what a save stages there is seen.
  ownTemporary = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'engine-output-staged-')));
  process.env.TMPDIR = ownTemporary;
});
afterEach(() => {
  if (realTemporary === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = realTemporary;
  if (realRuntimeFolder === undefined) delete process.env.XDG_RUNTIME_DIR;
  else process.env.XDG_RUNTIME_DIR = realRuntimeFolder;
  fs.rmSync(ownTemporary, { recursive: true, force: true });
  fs.rmSync(scratch, { recursive: true, force: true });
});

function engine(answer?: 'changed' | 'another file') {
  const made: { file: string; mode: number }[] = [];
  const released: string[] = [];
  const output: EngineOutput = {
    async make(directory, identity, name, mode) {
      const held = fs.lstatSync(directory, { bigint: true });
      if (answer === 'changed' || !held.isDirectory() || held.dev !== identity.dev || held.ino !== identity.ino || held.uid !== identity.uid) return 'changed';
      const file = path.join(directory, name);
      fs.closeSync(fs.openSync(file, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW, mode));
      made.push({ file, mode });
      const stats = fs.lstatSync(answer === 'another file' ? directory : file, { bigint: true });
      return { dev: stats.dev, ino: stats.ino };
    },
    async release(file) {
      released.push(file);
    }
  };
  return { output, made, released };
}

async function save(targetPath: string, output?: EngineOutput): Promise<{ written: string[] }> {
  const written: string[] = [];
  await writeDatabaseSnapshotAtomically(fs, undefined, targetPath, async (given) => {
    written.push(given);
    // As VACUUM INTO: into the file the engine made, or a new one where it made none.
    if (output) fs.writeFileSync(given, 'new database bytes', { flag: 'r+' });
    else fs.writeFileSync(given, 'new database bytes', { flag: 'wx', mode: 0o644 });
  }, undefined, undefined, undefined, undefined, true, undefined, undefined, output);
  return { written };
}

const stagesLeft = (): string[] => fs.readdirSync(ownTemporary);
// A save on Windows makes no directory of its own beside its destination, and
// the native worker's open there carries no `outputs`: no engine is handed a
// file to make.
const noEngineOutput = process.platform === 'win32' && 'Windows: a save hands no engine a file to make';
const beside = (given: string, folder: string): boolean => path.dirname(path.dirname(given)) === folder;

it('makes an engine\'s copy beside its destination, never in the temporary folder, where others can rename in its folder', { skip: noEngineOutput }, async () => {
  const folder = path.join(scratch, 'shared');
  fs.mkdirSync(folder);
  fs.chmodSync(folder, 0o777);
  const targetPath = path.join(folder, 'new.db');
  // Without an engine that makes its own file: written in the temporary folder first.
  const staged = await save(path.join(folder, 'staged.db'));
  assert.strictEqual(beside(staged.written[0], folder), false);
  fs.rmSync(path.join(folder, 'staged.db'));

  const { output, made, released } = engine();
  const { written } = await save(targetPath, output);
  assert.strictEqual(beside(written[0], folder), true);
  assert.deepStrictEqual(made.map(each => each.file), written);
  // Owner-only until it is complete.
  assert.strictEqual(made[0].mode, 0o600);
  assert.deepStrictEqual(released, written);
  assert.deepStrictEqual(stagesLeft(), []);
  assert.strictEqual(fs.readFileSync(targetPath, 'utf8'), 'new database bytes');
  assert.deepStrictEqual(fs.readdirSync(folder), ['new.db']);
  const mask = process.umask();
  assert.strictEqual(fs.statSync(targetPath).mode & 0o777, 0o644 & ~mask);
});

it('makes an engine\'s copy with the mode SQLite gives its own file in a folder only this account can change', { skip: noEngineOutput }, async () => {
  const folder = path.join(scratch, 'own');
  fs.mkdirSync(folder, 0o700);
  const targetPath = path.join(folder, 'new.db');
  const { output, made, released } = engine();
  const { written } = await save(targetPath, output);
  assert.strictEqual(beside(written[0], folder), true);
  assert.strictEqual(made.length, 1);
  // macOS takes the entries off the directory made and makes the file owner-only for that.
  assert.strictEqual(made[0].mode, process.platform === 'darwin' ? 0o600 : 0o644);
  assert.deepStrictEqual(released, written);
  const mask = process.umask();
  assert.strictEqual(fs.statSync(targetPath).mode & 0o777, 0o644 & ~mask);
  assert.deepStrictEqual(fs.readdirSync(folder), ['new.db']);
});

for (const answer of ['changed', 'another file'] as const) {
  it(`writes nothing where the engine ${answer === 'changed' ? 'finds another directory than the one made' : 'made a file that is not the one under the name'}`, { skip: noEngineOutput }, async () => {
    const folder = path.join(scratch, 'own');
    fs.mkdirSync(folder, 0o700);
    const targetPath = path.join(folder, 'new.db');
    const { output, released } = engine(answer);
    const written: string[] = [];
    await assert.rejects(writeDatabaseSnapshotAtomically(fs, undefined, targetPath, async (given) => {
      written.push(given);
    }, undefined, undefined, undefined, undefined, true, undefined, undefined, output), /temporary directory was replaced/);
    assert.deepStrictEqual(written, []);
    // What it keeps is let go all the same.
    assert.strictEqual(released.length, 1);
    assert.strictEqual(fs.existsSync(targetPath), false);
  });
}

it('removes the engine\'s copy after a failure where others can rename in its folder', { skip: noEngineOutput }, async () => {
  const folder = path.join(scratch, 'shared');
  fs.mkdirSync(folder);
  fs.chmodSync(folder, 0o777);
  const { output, made } = engine();
  await assert.rejects(writeDatabaseSnapshotAtomically(fs, undefined, path.join(folder, 'new.db'), async (given) => {
    fs.writeFileSync(given, 'half of it', { flag: 'r+' });
    throw new Error('the engine failed');
  }, undefined, undefined, undefined, undefined, true, undefined, undefined, output), /^Error: the engine failed$/);
  assert.strictEqual(made.length, 1);
  assert.strictEqual(beside(made[0].file, folder), true);
  assert.deepStrictEqual(fs.readdirSync(folder), []);
});

it('removes only from the directory it made when an engine\'s copy fails', { skip: noEngineOutput }, async () => {
  const folder = path.join(scratch, 'shared');
  fs.mkdirSync(folder);
  fs.chmodSync(folder, 0o777);
  // Another folder of this account's, with a file of the destination's name.
  const data = path.join(scratch, 'data');
  fs.mkdirSync(data);
  const other = path.join(data, 'new.db');
  fs.writeFileSync(other, 'another database');
  const { output } = engine();
  let directory: string | undefined;
  let exchanged = false;
  const exchanging = { ...fs, lstatSync: ((file: fs.PathLike, options?: fs.StatSyncOptions) => {
    const found = fs.lstatSync(file, options);
    if (directory !== undefined && !exchanged && String(file) === directory) {
      exchanged = true;
      fs.renameSync(directory, path.join(folder, 'moved'));
      fs.symlinkSync(data, directory);
    }
    return found;
  }) as typeof fs.lstatSync } as typeof fs;
  await assert.rejects(writeDatabaseSnapshotAtomically(exchanging, undefined, path.join(folder, 'new.db'), async (given) => {
    directory = path.dirname(given);
    throw new Error('the engine failed');
  }, undefined, undefined, undefined, undefined, true, undefined, undefined, output), /the engine failed|temporary cleanup also failed/);
  assert.strictEqual(exchanged, true);
  assert.strictEqual(fs.readFileSync(other, 'utf8'), 'another database');
});
