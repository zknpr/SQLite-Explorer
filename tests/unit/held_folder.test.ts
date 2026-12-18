import './vscode_mock_setup';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { holdFolder } from '../../src/folderAccess';

/** `dev:ino` of what a path leads to. */
function identity(at: string): string {
  const stats = fs.statSync(at, { bigint: true });
  return `${stats.dev}:${stats.ino}`;
}

describe('a folder held by its identity', { skip: process.platform === 'win32' }, () => {
  let directory: string;
  beforeEach(() => {
    // Under the temporary folder: the walk up a macOS volume lists each folder on the way.
    directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'held-folder-')));
  });
  afterEach(() => {
    for (const at of fs.readdirSync(directory)) fs.chmodSync(path.join(directory, at), 0o755);
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it('is found where it is moved, with what is in it, and not at its old path', async () => {
    const folder = path.join(directory, 'project');
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, 'items.db'), 'first');
    const held = holdFolder(fs, folder, identity(folder));
    assert.ok(held);
    try {
      assert.equal(await held.whereNow(), folder);
      fs.renameSync(folder, path.join(directory, 'moved'));
      // Another folder at its path, with a file of the same name.
      fs.mkdirSync(folder);
      fs.writeFileSync(path.join(folder, 'items.db'), 'second');
      assert.equal(await held.whereNow(), path.join(directory, 'moved'));
      const entry = held.entry('items.db');
      assert.equal(entry?.isFile, true);
      assert.equal(`${entry?.dev}:${entry?.ino}`, identity(path.join(directory, 'moved', 'items.db')));
      assert.equal(fs.readFileSync(held.inside('items.db')!, 'utf8'), 'first');
      assert.equal(held.entry('missing.db'), undefined);
      // Moved on into a folder below.
      fs.mkdirSync(path.join(directory, 'below'));
      fs.renameSync(path.join(directory, 'moved'), path.join(directory, 'below', 'project'));
      assert.equal(await held.whereNow(), path.join(directory, 'below', 'project'));
    } finally {
      held.close();
    }
  });

  it('has no place once it is removed', async () => {
    const folder = path.join(directory, 'project');
    fs.mkdirSync(folder);
    const held = holdFolder(fs, folder, identity(folder));
    assert.ok(held);
    try {
      fs.rmdirSync(folder);
      // Another at its path is not it.
      fs.mkdirSync(folder);
      assert.equal(await held.whereNow(), undefined);
      assert.equal(held.entry('items.db'), undefined);
    } finally {
      held.close();
    }
  });

  it('is not held when the folder at the path is another one', () => {
    const folder = path.join(directory, 'project');
    fs.mkdirSync(folder);
    fs.mkdirSync(path.join(directory, 'other'));
    assert.equal(holdFolder(fs, folder, identity(path.join(directory, 'other'))), undefined);
  });

  it('is not found through a folder on the way that cannot be listed (macOS), and is through its descriptor (Linux)', async () => {
    const folder = path.join(directory, 'project');
    fs.mkdirSync(folder);
    const held = holdFolder(fs, folder, identity(folder));
    assert.ok(held);
    try {
      const closed = path.join(directory, 'closed');
      fs.mkdirSync(closed);
      fs.renameSync(folder, path.join(closed, 'project'));
      fs.chmodSync(closed, 0o311);
      assert.equal(await held.whereNow(), process.platform === 'darwin' ? undefined : path.join(closed, 'project'));
    } finally {
      held.close();
    }
  });

  it('reaches nothing once closed (Linux)', { skip: process.platform !== 'linux' }, () => {
    const folder = path.join(directory, 'project');
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, 'items.db'), 'first');
    const held = holdFolder(fs, folder, identity(folder));
    assert.ok(held);
    held.close();
    assert.equal(held.inside('items.db'), undefined);
    assert.equal(held.entry('items.db'), undefined);
  });
});
