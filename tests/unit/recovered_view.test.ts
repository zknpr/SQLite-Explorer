import './vscode_mock_setup';

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { assertSidecarsUsable } from '../../src/pagedWritableSave';
import { takeRecoveredView, type RecoveredView } from '../../src/recoveredView';
import { unfinishedTransactionJournal, writeDatabase } from './helpers/rollback-journal';

const JOURNAL_MAGIC = Buffer.from([0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7]);
const BEFORE = 'one,two,three', AFTER = 'oneone,twotwo,threethree';

/** The two ways a C compiler's `char` adds up a name, and a sum that is neither. */
const sums = {
  signed: (name: Buffer) => name.reduce((sum, byte) => (sum + (byte > 127 ? byte - 256 : byte)) >>> 0, 0),
  unsigned: (name: Buffer) => name.reduce((sum, byte) => (sum + byte) >>> 0, 0),
  wrong: (name: Buffer) => (name.reduce((sum, byte) => (sum + byte) >>> 0, 0) + 1) >>> 0
};

/** The record of a super-journal's name that ends a journal, laid out as SQLite writes one. */
function recordOf(name: Buffer, sum: keyof typeof sums): Buffer {
  const record = Buffer.alloc(name.length + 20);
  record.writeUInt32BE(0x40000000 / 4096 + 1, 0);
  name.copy(record, 4);
  record.writeUInt32BE(name.length, name.length + 4);
  record.writeUInt32BE(sums[sum](name), name.length + 8);
  JOURNAL_MAGIC.copy(record, name.length + 12);
  return record;
}

describe('the read-only view of a database whose journal holds a transaction', () => {
  let folder: string;
  let database: string;
  let views: RecoveredView[];

  /** The main file holds the transaction's rows; the journal beside it holds the pages before them, then `record`. */
  function interrupted(record: Buffer = Buffer.alloc(0)): void {
    writeDatabase(database);
    const journal = unfinishedTransactionJournal(database);
    const writer = new DatabaseSync(database);
    writer.exec('UPDATE t SET v = v || v');
    writer.close();
    fs.writeFileSync(`${database}-journal`, Buffer.concat([journal, record]));
  }

  async function view(limit = 0): Promise<RecoveredView> {
    const made = await takeRecoveredView(fs, database, assertSidecarsUsable, limit);
    views.push(made);
    return made;
  }

  /** The names of the files copied from now on, and those read whole. */
  function filesTaken(): { copied: string[]; readWhole: string[] } {
    const taken = { copied: [] as string[], readWhole: [] as string[] };
    const { readFileSync } = fs, open = fs.promises.open;
    mock.method(fs, 'readFileSync', (...given: Parameters<typeof readFileSync>) => {
      taken.readWhole.push(path.basename(String(given[0])));
      return readFileSync(...given);
    });
    mock.method(fs.promises, 'open', (...given: Parameters<typeof open>) => {
      taken.copied.push(path.basename(String(given[0])));
      return open(...given);
    });
    return taken;
  }

  function write(file: string, at: number, bytes: Buffer): void {
    const fd = fs.openSync(file, 'r+');
    try {
      fs.writeSync(fd, bytes, 0, bytes.length, at);
    } finally {
      fs.closeSync(fd);
    }
  }

  function rowsOf(file: string): string {
    const reader = new DatabaseSync(file, { readOnly: true });
    try {
      return (reader.prepare('SELECT v FROM t ORDER BY rowid').all() as { v: string }[]).map(row => row.v).join();
    } finally {
      reader.close();
    }
  }

  beforeEach(() => {
    folder = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'recovered-view-')));
    database = path.join(folder, 'main.db');
    fs.mkdirSync(path.join(folder, 'other'));
    views = [];
  });
  afterEach(() => {
    mock.restoreAll();
    for (const made of views) made.remove();
    fs.rmSync(folder, { recursive: true, force: true });
  });

  it('shows the database as it was before a transaction of its own', async () => {
    interrupted();
    const made = await view();
    assert.equal(rowsOf(made.path), BEFORE);
    assert.deepEqual([made.rolledBack, made.record, made.elsewhere], [true, false, undefined]);
  });

  for (const [what, limitOf] of [
    ['no size limit', () => 0],
    ['a size limit its journal and it pass together', (size: number) => size]
  ] as const) {
    it(`rolls back a database with ${what}, reading only the end of the journal`, async () => {
      interrupted(recordOf(Buffer.from(path.join(folder, 'other', 'main.db-mj0A1B2C9F1')), 'unsigned'));
      const taken = filesTaken();
      const made = await view(limitOf(fs.statSync(database).size));
      assert.deepEqual(taken, { copied: ['database.db', 'database.db-journal'], readWhole: [] });
      assert.equal(rowsOf(made.path), BEFORE);
      assert.equal(made.rolledBack, true);
    });
  }

  for (const damaged of [false, true]) {
    it(`shows the main file alone, ${damaged ? 'damaged' : 'whole'}, and copies no journal longer than one of its size has`, async () => {
      interrupted();
      // A page type SQLite does not know, in the table's page.
      if (damaged) write(database, 4096, Buffer.from([0xff]));
      const longer = recordOf(Buffer.from(path.join(folder, 'other', 'main.db-mj0A1B2C9F1')), 'unsigned');
      write(`${database}-journal`, 300 * 2 ** 20, longer);
      const taken = filesTaken();
      const made = await view();
      assert.deepEqual(taken.copied, ['database.db']);
      assert.deepEqual([made.rolledBack, made.mainFile, made.overLimit], [false, damaged ? 'damaged' : 'ok', undefined]);
      assert.match(made.refused ?? '', /is 300\.00 MB long, more than SQLite writes for a database of 0\.01 MB$/);
      if (!damaged) assert.equal(rowsOf(made.path), AFTER);
    });
  }

  it('copies nothing of a database past the size limit', async () => {
    interrupted();
    const taken = filesTaken();
    await assert.rejects(view(fs.statSync(database).size - 1), { name: 'DatabaseFileSizeLimitError' });
    assert.deepEqual(taken.copied, []);
  });

  // A name of ASCII alone adds up the same both ways.
  for (const [what, name, after] of [['ASCII', 'main.db', ''], ['UTF-8', 'é.db', ''], ['no text', 'main.db', '\0\xff']] as const) {
    for (const sum of ['signed', 'unsigned', 'wrong'] as const) {
      for (const there of [true, false]) {
        it(`rolls back, and leaves alone a name in another folder that is ${there ? '' : 'not '}there, for a record of ${what} with ${sum === 'wrong' ? 'a wrong sum' : `the ${sum} sum`}`, async () => {
          const named = path.join(folder, 'other', `${name}-mj0A1B2C9F1`);
          if (there) fs.writeFileSync(named, 'kept');
          interrupted(recordOf(Buffer.concat([Buffer.from(named), Buffer.from(after, 'latin1')]), sum));
          const before = [fs.readFileSync(database), fs.readFileSync(`${database}-journal`)];
          const made = await view();
          assert.equal(rowsOf(made.path), BEFORE);
          assert.equal(made.rolledBack, true);
          assert.equal(made.record, sum !== 'wrong');
          assert.equal(made.elsewhere, sum === 'wrong' ? undefined : what === 'no text' ? '' : named);
          assert.equal(fs.existsSync(named), there);
          assert.deepEqual([fs.readFileSync(database), fs.readFileSync(`${database}-journal`)], before);
        });
      }
    }
  }

  for (const sum of ['signed', 'unsigned'] as const) {
    it(`shows the main file for a transaction completed under a name in its own folder that is not ASCII (${sum} sum)`, async () => {
      interrupted(recordOf(Buffer.from(path.join(folder, 'é.db-mj0A1B2C9F1')), sum));
      const made = await view();
      assert.equal(rowsOf(made.path), AFTER);
      assert.deepEqual([made.rolledBack, made.record, made.elsewhere], [false, true, undefined]);
    });
  }
});
