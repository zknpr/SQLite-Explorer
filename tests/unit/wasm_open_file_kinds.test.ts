import './vscode_mock_setup';

import { after, before, describe, it, type TestContext } from 'node:test';
import assert from 'node:assert';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createDatabaseEngine, WasmDatabaseEngine } from '../../src/core/sqlite-db';
import type { DatabaseInitConfig, DatabaseInitResult } from '../../src/core/types';
import { unfinishedTransactionJournal, writeDatabase } from './helpers/rollback-journal';
import { startPipeWriter } from './helpers/pipe-writer';

const POSIX_ONLY = process.platform === 'win32' ? 'POSIX file kinds' : false;
const TIMEOUT = { timeout: 30_000 };

let directory = '';
before(() => { directory = fs.mkdtempSync(path.join(os.tmpdir(), 'wasm-open-kinds-')); });
after(() => { fs.rmSync(directory, { recursive: true, force: true }); });

const config = (filePath: string, extra: Partial<DatabaseInitConfig> = {}): DatabaseInitConfig =>
  ({ content: null, filePath, maxSize: 1024 * 1024, readOnlyMode: false, ...extra });
const largeFileConfig = (filePath: string): DatabaseInitConfig =>
  config(filePath, { maxSize: 0, pagedOpenThresholdBytes: 1, allowPagedFallback: true });

/** The open's error, or 'opened' once the engine it returned is shut down. */
async function outcomeOf(open: Promise<DatabaseInitResult>): Promise<Error | 'opened'> {
  try {
    (((await open).operations) as WasmDatabaseEngine | undefined)?.shutdown();
    return 'opened';
  } catch (error) {
    return error as Error;
  }
}

async function rowCount(result: DatabaseInitResult, sql: string): Promise<unknown> {
  return (await result.operations!.executeQuery(sql))[0].rows[0][0];
}

/**
 * The times of /dev/null move whenever any program writes to it, and the
 * open's generation check reports that as a change on disk; such an open is
 * tried again a little later.
 */
async function openDevice<T>(attempt: () => Promise<T>): Promise<T> {
  for (let tries = 1; ; tries++) {
    try {
      return await attempt();
    } catch (error) {
      if (tries >= 20 || !/changed on disk/.test((error as Error).message)) throw error;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  }
}

/**
 * Counts the bytes the open takes from `filePath` through its handle, and runs
 * `afterSize` once the handle's size has been read.
 */
function countBytesTaken(t: TestContext, filePath: string, afterSize?: () => void): () => number {
  let taken = 0;
  const open = fs.promises.open;
  t.mock.method(fs.promises, 'open', async (...args: Parameters<typeof open>) => {
    const handle = await open.apply(fs.promises, args);
    if (String(args[0]) === filePath) {
      const stat = handle.stat.bind(handle);
      t.mock.method(handle, 'stat', async (...statArgs: Parameters<typeof stat>) => {
        const stats = await stat(...statArgs);
        afterSize?.();
        return stats;
      });
      const read = handle.read.bind(handle) as (...readArgs: unknown[]) => Promise<{ bytesRead: number }>;
      t.mock.method(handle, 'read', async (...readArgs: unknown[]) => {
        const result = await read(...readArgs);
        taken += result.bytesRead;
        return result;
      });
      const readFile = handle.readFile.bind(handle);
      t.mock.method(handle, 'readFile', async (...readArgs: Parameters<typeof readFile>) => {
        const bytes = await readFile(...readArgs);
        taken += bytes.length;
        return bytes;
      });
    }
    return handle;
  });
  return () => taken;
}

const wouldBlock = (): Error => Object.assign(new Error('EAGAIN: resource temporarily unavailable, open'), { code: 'EAGAIN' });

/** Puts the pipe at `pipePath` in the place of `target`, once. */
function swapInPipe(target: string, pipePath: string): () => void {
  let swapped = false;
  return () => {
    if (swapped) return;
    swapped = true;
    fs.renameSync(target, `${target}.aside`);
    fs.linkSync(pipePath, target);
  };
}

function writeLargeDatabase(filePath: string): void {
  const db = new DatabaseSync(filePath);
  try {
    db.exec("CREATE TABLE big (v TEXT); WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 4000) INSERT INTO big SELECT printf('%0100d', i) FROM n");
  } finally {
    db.close();
  }
}

describe('WebAssembly open of a database path by the kind of file it names', () => {
  it('reads a regular database file whole, as before', TIMEOUT, async (t) => {
    const file = path.join(directory, 'regular.sqlite');
    writeDatabase(file);
    const taken = countBytesTaken(t, file);
    const result = await createDatabaseEngine(config(file));
    try {
      assert.strictEqual(result.storage, 'memory');
      assert.strictEqual(await rowCount(result, 'SELECT count(*) FROM t'), 3);
      assert.strictEqual(taken(), fs.statSync(file).size);
    } finally {
      (result.operations as WasmDatabaseEngine).shutdown();
    }
  });

  it('reads no further than the size the opened file reported also where the file grows', TIMEOUT, async (t) => {
    const file = path.join(directory, 'grows.sqlite');
    writeDatabase(file);
    const reported = fs.statSync(file).size;
    const maxSize = 1024 * 1024;
    const taken = countBytesTaken(t, file, () => fs.truncateSync(file, maxSize * 4));
    const outcome = await outcomeOf(createDatabaseEngine(config(file, { maxSize })));
    assert.ok(outcome instanceof Error, 'the open must be refused');
    assert.match(outcome.message, /changed on disk/);
    assert.ok(taken() <= reported, `took ${taken()} bytes of a file reported at ${reported}`);
  });

  it('refuses a regular file past 2 GiB with the message readFile gives, as before', { ...TIMEOUT, skip: POSIX_ONLY }, async () => {
    const file = path.join(directory, 'past-2-gib.sqlite');
    fs.writeFileSync(file, '');
    fs.truncateSync(file, 3 * 2 ** 30);
    try {
      const outcome = await outcomeOf(createDatabaseEngine(config(file, { maxSize: 0 })));
      assert.ok(outcome instanceof Error, 'the open must be refused');
      assert.strictEqual(outcome.message, `Failed to open database file '${file}': File size (3221225472) is greater than 2 GiB`);
      assert.strictEqual(String((outcome as Error & { cause?: unknown }).cause), 'RangeError [ERR_FS_FILE_TOO_LARGE]: File size (3221225472) is greater than 2 GiB');
    } finally {
      fs.rmSync(file);
    }
  });

  it('opens a link to /dev/null as an empty database, as before', { ...TIMEOUT, skip: POSIX_ONLY }, async () => {
    const link = path.join(directory, 'null.sqlite');
    fs.symlinkSync('/dev/null', link);
    const result = await openDevice(() => createDatabaseEngine(config(link)));
    try {
      assert.strictEqual(result.storage, 'memory');
      assert.strictEqual(await rowCount(result, 'SELECT count(*) FROM sqlite_schema'), 0);
    } finally {
      (result.operations as WasmDatabaseEngine).shutdown();
    }
  });

  it('refuses a path that is not a regular file once it yields data, after reading at most one byte', { ...TIMEOUT, skip: POSIX_ONLY }, async (t) => {
    const link = path.join(directory, 'yields.sqlite');
    fs.symlinkSync('/dev/zero', link);
    const requested: number[] = [];
    let wholeReads = 0;
    const open = fs.promises.open;
    t.mock.method(fs.promises, 'open', async (...args: Parameters<typeof open>) => {
      const handle = await open.apply(fs.promises, args);
      if (String(args[0]) === link) {
        // Stands in for the device's reads.
        t.mock.method(handle, 'read', async (buffer: Uint8Array, offset: number, length: number) => {
          requested.push(length);
          buffer.fill(1, offset, offset + length);
          return { bytesRead: length, buffer };
        });
        t.mock.method(handle, 'readFile', async () => { wholeReads++; throw new Error('read to its end'); });
      }
      return handle;
    });
    const outcome = await outcomeOf(createDatabaseEngine(config(link)));
    assert.ok(outcome instanceof Error, 'the open must be refused');
    assert.match(outcome.message, /not a regular file/);
    assert.strictEqual(wholeReads, 0);
    assert.ok(requested.reduce((sum, length) => sum + length, 0) <= 1, `requested ${requested.join(', ')}`);
  });

  it('reads a regular file that reports no size only to one byte past the size limit', TIMEOUT, async (t) => {
    const file = path.join(directory, 'unsized.sqlite');
    fs.writeFileSync(file, '');
    const maxSize = 200_000;
    let requested = 0;
    let wholeReads = 0;
    const open = fs.promises.open;
    t.mock.method(fs.promises, 'open', async (...args: Parameters<typeof open>) => {
      const handle = await open.apply(fs.promises, args);
      if (String(args[0]) === file) {
        // Stands in for a regular file that reports no size and holds more than the limit.
        t.mock.method(handle, 'read', async (buffer: Uint8Array, offset: number, length: number) => {
          requested += length;
          buffer.fill(1, offset, offset + length);
          return { bytesRead: length, buffer };
        });
        t.mock.method(handle, 'readFile', async () => { wholeReads++; throw new Error('read to its end'); });
      }
      return handle;
    });
    const outcome = await outcomeOf(createDatabaseEngine(config(file, { maxSize })));
    assert.ok(outcome instanceof Error, 'the open must be refused');
    assert.match(outcome.message, /exceeds the maximum allowed size \(200000 bytes\)/);
    assert.strictEqual(wholeReads, 0);
    assert.strictEqual(requested, maxSize + 1);
  });

  it('opens a regular file that reports no size and holds a database within the limit, as before', TIMEOUT, async (t) => {
    const source = path.join(directory, 'image-source.sqlite');
    writeDatabase(source);
    const image = fs.readFileSync(source);
    const file = path.join(directory, 'unsized-image.sqlite');
    fs.writeFileSync(file, '');
    const open = fs.promises.open;
    t.mock.method(fs.promises, 'open', async (...args: Parameters<typeof open>) => {
      const handle = await open.apply(fs.promises, args);
      if (String(args[0]) === file) {
        // Stands in for a regular file that reports no size; its data comes in short reads.
        let served = 0;
        t.mock.method(handle, 'read', async (buffer: Uint8Array, offset: number, length: number) => {
          const bytesRead = Math.min(length, 1000, image.byteLength - served);
          buffer.set(image.subarray(served, served + bytesRead), offset);
          served += bytesRead;
          return { bytesRead, buffer };
        });
        t.mock.method(handle, 'readFile', async () => Buffer.from(image));
      }
      return handle;
    });
    const result = await createDatabaseEngine(config(file));
    try {
      assert.strictEqual(result.storage, 'memory');
      assert.strictEqual(await rowCount(result, 'SELECT count(*) FROM t'), 3);
    } finally {
      (result.operations as WasmDatabaseEngine).shutdown();
    }
  });

  it('refuses a pipe at the database path', { ...TIMEOUT, skip: POSIX_ONLY }, async () => {
    const pipe = path.join(directory, 'pipe.sqlite');
    execFileSync('mkfifo', [pipe]);
    const writer = startPipeWriter(pipe);
    let outcome: Error | 'opened';
    try {
      outcome = await outcomeOf(createDatabaseEngine(config(pipe)));
    } finally {
      await writer.stop();
    }
    assert.strictEqual(writer.opened(), false, 'the pipe was held open for reading');
    assert.ok(outcome instanceof Error, 'the open must be refused');
    assert.match(outcome.message, /not a regular file/);
  });

  it('refuses a pipe at the rollback journal path', { ...TIMEOUT, skip: POSIX_ONLY }, async () => {
    const file = path.join(directory, 'journal-pipe.sqlite');
    writeDatabase(file);
    execFileSync('mkfifo', [`${file}-journal`]);
    const writer = startPipeWriter(`${file}-journal`);
    let outcome: Error | 'opened';
    try {
      outcome = await outcomeOf(createDatabaseEngine(config(file)));
    } finally {
      await writer.stop();
    }
    assert.strictEqual(writer.opened(), false, 'the journal check held the pipe open for reading');
    assert.ok(outcome instanceof Error, 'the open must be refused');
    assert.match(outcome.message, /rollback journal.*not a regular file/);
  });

  it('opens a database beside a link to /dev/null at the rollback journal path, as before', { ...TIMEOUT, skip: POSIX_ONLY }, async () => {
    const file = path.join(directory, 'journal-null.sqlite');
    writeDatabase(file);
    fs.symlinkSync('/dev/null', `${file}-journal`);
    const result = await createDatabaseEngine(config(file));
    try {
      assert.strictEqual(result.storage, 'memory');
      assert.strictEqual(await rowCount(result, 'SELECT count(*) FROM t'), 3);
    } finally {
      (result.operations as WasmDatabaseEngine).shutdown();
    }
  });

  it('does not open what a link at the rollback journal path leads to, opening read-only only', { ...TIMEOUT, skip: POSIX_ONLY }, async (t) => {
    const file = path.join(directory, 'journal-link.sqlite');
    writeDatabase(file);
    const pipe = path.join(directory, 'journal-link-target');
    execFileSync('mkfifo', [pipe]);
    const opened: string[] = [];
    const openSync = fs.openSync;
    t.mock.method(fs, 'openSync', (...args: Parameters<typeof openSync>) => {
      opened.push(String(args[0]));
      return openSync.apply(fs, args);
    });
    // A pipe, and a device other than the null device.
    for (const leadsTo of [pipe, '/dev/zero']) {
      fs.rmSync(`${file}-journal`, { force: true });
      fs.symlinkSync(leadsTo, `${file}-journal`);
      opened.length = 0;
      const writable = await outcomeOf(createDatabaseEngine(config(file)));
      assert.deepStrictEqual(opened.filter(at => at === `${file}-journal` || at === leadsTo), [], `what the link leads to was opened: ${leadsTo}`);
      assert.ok(writable instanceof Error, 'a writable open must be refused');
      assert.match(writable.message, /rollback journal.*journal-link\.sqlite-journal.*not a regular file/);
      const readOnly = await createDatabaseEngine(config(file, { readOnlyMode: true }));
      try {
        assert.strictEqual(await rowCount(readOnly, 'SELECT count(*) FROM t'), 3);
        assert.strictEqual(readOnly.isReadOnly, true);
      } finally {
        (readOnly.operations as WasmDatabaseEngine).shutdown();
      }
      assert.deepStrictEqual(opened.filter(at => at === `${file}-journal` || at === leadsTo), [], `what the link leads to was opened: ${leadsTo}`);
    }
  });

  it('refuses a pipe at the rollback journal path of the file a link leads to', { ...TIMEOUT, skip: POSIX_ONLY }, async () => {
    fs.mkdirSync(path.join(directory, 'linked-pipe'));
    const target = path.join(directory, 'linked-pipe', 'real.sqlite');
    writeDatabase(target);
    execFileSync('mkfifo', [`${target}-journal`]);
    const link = path.join(directory, 'link-to-pipe-journal.sqlite');
    fs.symlinkSync(target, link);
    const writer = startPipeWriter(`${target}-journal`);
    let outcome: Error | 'opened';
    try {
      outcome = await outcomeOf(createDatabaseEngine(config(link)));
    } finally {
      await writer.stop();
    }
    assert.strictEqual(writer.opened(), false, 'the journal check held the pipe open for reading');
    assert.ok(outcome instanceof Error, 'the open must be refused');
    assert.match(outcome.message, /rollback journal.*real\.sqlite-journal.*not a regular file/);
  });

  it('refuses a rollback journal that may need recovery beside the file a link leads to', { ...TIMEOUT, skip: POSIX_ONLY }, async () => {
    fs.mkdirSync(path.join(directory, 'linked-hot'));
    const target = path.join(directory, 'linked-hot', 'real.sqlite');
    writeDatabase(target);
    fs.writeFileSync(`${target}-journal`, unfinishedTransactionJournal(target));
    const link = path.join(directory, 'link-to-hot-journal.sqlite');
    fs.symlinkSync(target, link);
    for (const open of [config(link), largeFileConfig(link)]) {
      const outcome = await outcomeOf(createDatabaseEngine(open));
      assert.ok(outcome instanceof Error, 'the open must be refused');
      assert.match(outcome.message, /rollback journal.*real\.sqlite-journal.*may require crash recovery/);
    }
  });

  it('opens a database whose path cannot be resolved, checking the journal beside the path as given', TIMEOUT, async (t) => {
    const file = path.join(directory, 'unresolved.sqlite');
    writeDatabase(file);
    const realpathSync = fs.realpathSync;
    t.mock.method(fs, 'realpathSync', (...args: Parameters<typeof realpathSync>) => {
      if (String(args[0]) === file) throw Object.assign(new Error('EIO: i/o error, lstat'), { code: 'EIO' });
      return realpathSync.apply(fs, args);
    });
    const result = await createDatabaseEngine(config(file));
    try {
      assert.strictEqual(await rowCount(result, 'SELECT count(*) FROM t'), 3);
    } finally {
      (result.operations as WasmDatabaseEngine).shutdown();
    }
    fs.writeFileSync(`${file}-journal`, unfinishedTransactionJournal(file));
    const outcome = await outcomeOf(createDatabaseEngine(config(file)));
    assert.ok(outcome instanceof Error, 'the journal beside the path as given is still checked');
    assert.match(outcome.message, /may require crash recovery/);
  });

  it('opens a database through a link, and through a link beside an empty journal, as before', { ...TIMEOUT, skip: POSIX_ONLY }, async () => {
    fs.mkdirSync(path.join(directory, 'linked-plain'));
    const target = path.join(directory, 'linked-plain', 'real.sqlite');
    writeDatabase(target);
    const link = path.join(directory, 'link-to-plain.sqlite');
    fs.symlinkSync(target, link);
    for (const journal of [undefined, Buffer.alloc(0)]) {
      if (journal) fs.writeFileSync(`${target}-journal`, journal);
      for (const open of [config(link), largeFileConfig(link)]) {
        const result = await createDatabaseEngine(open);
        try {
          assert.strictEqual(await rowCount(result, 'SELECT count(*) FROM t'), 3);
        } finally {
          (result.operations as WasmDatabaseEngine).shutdown();
        }
      }
    }
  });

  it('refuses a large-file open through a link when the -wal beside the file it leads to holds frames', { ...TIMEOUT, skip: POSIX_ONLY }, async () => {
    fs.mkdirSync(path.join(directory, 'linked-wal'));
    const target = path.join(directory, 'linked-wal', 'real.sqlite');
    writeDatabase(target);
    const link = path.join(directory, 'link-to-wal.sqlite');
    fs.symlinkSync(target, link);
    // Another program holds the file in WAL mode with commits not yet
    // written back into it.
    const writer = new DatabaseSync(target);
    try {
      writer.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; INSERT INTO t VALUES (4); INSERT INTO t VALUES (5)');
      assert.ok(fs.statSync(`${target}-wal`).size > 32, 'the -wal holds frames');
      const outcome = await outcomeOf(createDatabaseEngine(largeFileConfig(link)));
      assert.ok(outcome instanceof Error, 'the open must be refused');
      assert.match(outcome.message, /real\.sqlite-wal.*uncheckpointed frames/);
    } finally {
      writer.close();
    }
  });

  it('opens a read-only large-file view through a link the host opened read-only for the -wal beside the file it leads to', { ...TIMEOUT, skip: POSIX_ONLY }, async () => {
    fs.mkdirSync(path.join(directory, 'linked-wal-read-only'));
    const target = path.join(directory, 'linked-wal-read-only', 'real.sqlite');
    writeDatabase(target);
    const link = path.join(directory, 'link-to-wal-read-only.sqlite');
    fs.symlinkSync(target, link);
    const readOnlyView = (filePath: string) => ({ ...largeFileConfig(filePath), readOnlyMode: true, walFramesBesideTargetOnly: true });
    const writer = new DatabaseSync(target);
    try {
      writer.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; INSERT INTO t VALUES (4); INSERT INTO t VALUES (5)');
      assert.ok(fs.statSync(`${target}-wal`).size > 32, 'the -wal holds frames');
      const result = await createDatabaseEngine(readOnlyView(link));
      try {
        assert.strictEqual(result.storage, 'paged');
        assert.strictEqual(result.isReadOnly, true);
        // The rows written into the main file; the -wal's are not read.
        assert.strictEqual(await rowCount(result, 'SELECT count(*) FROM t'), 3);
      } finally {
        (result.operations as WasmDatabaseEngine).shutdown();
      }
      // Control: frames beside the path as given are refused as before.
      const outcome = await outcomeOf(createDatabaseEngine(readOnlyView(target)));
      assert.ok(outcome instanceof Error, 'the open must be refused');
      assert.match(outcome.message, /real\.sqlite-wal.*uncheckpointed frames/);
    } finally {
      writer.close();
    }
  });

  it('opens a large-file view through a link beside an empty or header-only -wal, as before', { ...TIMEOUT, skip: POSIX_ONLY }, async () => {
    fs.mkdirSync(path.join(directory, 'linked-quiet-wal'));
    const target = path.join(directory, 'linked-quiet-wal', 'real.sqlite');
    writeDatabase(target);
    const link = path.join(directory, 'link-to-quiet-wal.sqlite');
    fs.symlinkSync(target, link);
    for (const wal of [Buffer.alloc(0), Buffer.alloc(32)]) {
      fs.writeFileSync(`${target}-wal`, wal);
      const result = await createDatabaseEngine(largeFileConfig(link));
      try {
        assert.strictEqual(await rowCount(result, 'SELECT count(*) FROM t'), 3);
      } finally {
        (result.operations as WasmDatabaseEngine).shutdown();
      }
    }
  });

  it('checks the -wal beside a path as given when the path cannot be resolved', TIMEOUT, async (t) => {
    const file = path.join(directory, 'unresolved-wal.sqlite');
    writeDatabase(file);
    fs.writeFileSync(`${file}-wal`, Buffer.alloc(4096 + 56));
    const realpathSync = fs.realpathSync;
    t.mock.method(fs, 'realpathSync', (...args: Parameters<typeof realpathSync>) => {
      if (String(args[0]) === file) throw Object.assign(new Error('EIO: i/o error, lstat'), { code: 'EIO' });
      return realpathSync.apply(fs, args);
    });
    const outcome = await outcomeOf(createDatabaseEngine(largeFileConfig(file)));
    assert.ok(outcome instanceof Error, 'the open must be refused');
    assert.match(outcome.message, /unresolved-wal\.sqlite-wal.*uncheckpointed frames/);
  });

  // An empty folder reports a size below a journal header only on macOS.
  it('opens a database beside an empty folder at the rollback journal path, as before', { ...TIMEOUT, skip: process.platform !== 'darwin' }, async () => {
    const file = path.join(directory, 'journal-folder.sqlite');
    writeDatabase(file);
    fs.mkdirSync(`${file}-journal`);
    const result = await createDatabaseEngine(config(file));
    try {
      assert.strictEqual(result.storage, 'memory');
      assert.strictEqual(await rowCount(result, 'SELECT count(*) FROM t'), 3);
    } finally {
      (result.operations as WasmDatabaseEngine).shutdown();
    }
  });

  it('does not open a large-file view of a path that is no longer a regular file', { ...TIMEOUT, skip: POSIX_ONLY }, async (t) => {
    const regular = path.join(directory, 'routed.sqlite');
    writeDatabase(regular);
    const link = path.join(directory, 'replaced.sqlite');
    fs.symlinkSync('/dev/zero', link);
    const stat = fs.promises.stat;
    // stat of the link reports the regular file.
    t.mock.method(fs.promises, 'stat', (...args: Parameters<typeof stat>) =>
      stat.apply(fs.promises, String(args[0]) === link ? [regular] : args));
    const outcome = await outcomeOf(createDatabaseEngine(largeFileConfig(link)));
    assert.ok(outcome instanceof Error, 'the open must be refused, not shown as a large-file view');
    assert.match(outcome.message, /not a regular file/);
  });

  it('refuses a pipe met by the large-file open', { ...TIMEOUT, skip: POSIX_ONLY }, async (t) => {
    const regular = path.join(directory, 'routed-pipe.sqlite');
    writeDatabase(regular);
    const pipe = path.join(directory, 'large-pipe.sqlite');
    execFileSync('mkfifo', [pipe]);
    const stat = fs.promises.stat;
    t.mock.method(fs.promises, 'stat', (...args: Parameters<typeof stat>) =>
      stat.apply(fs.promises, String(args[0]) === pipe ? [regular] : args));
    const writer = startPipeWriter(pipe);
    let outcome: Error | 'opened';
    try {
      outcome = await outcomeOf(createDatabaseEngine(largeFileConfig(pipe)));
    } finally {
      await writer.stop();
    }
    assert.strictEqual(writer.opened(), false, 'the pipe was held open for reading');
    assert.ok(outcome instanceof Error, 'the open must be refused');
    assert.match(outcome.message, /not a regular file/);
  });

  it('fails a read when a large-file view opens its file again and finds a pipe', { ...TIMEOUT, skip: POSIX_ONLY }, async () => {
    const file = path.join(directory, 'reopened.sqlite');
    writeLargeDatabase(file);
    const result = await createDatabaseEngine(largeFileConfig(file));
    const engine = result.operations as WasmDatabaseEngine;
    let writer: ReturnType<typeof startPipeWriter> | undefined;
    let outcome: unknown;
    try {
      assert.strictEqual(result.storage, 'paged');
      assert.strictEqual(result.isReadOnly, false);
      // A save takes the overlay and lets the file go; the next read opens it again.
      engine.exportPagedWritableOverlay();
      fs.renameSync(file, `${file}.moved`);
      execFileSync('mkfifo', [file]);
      writer = startPipeWriter(file);
      outcome = await engine.executeQuery('SELECT count(*), sum(length(v)) FROM big').then(() => 'read', error => error);
    } finally {
      await writer?.stop();
      engine.shutdown();
    }
    assert.strictEqual(writer!.opened(), false, 'the read held the pipe open');
    assert.ok(outcome instanceof Error, 'the read must fail');
    assert.match(outcome.message, /changed on disk/);
  });
});

describe('WebAssembly open when an open that does not wait is refused', () => {
  it('opens a regular file once an open refused for waiting succeeds, as before', TIMEOUT, async (t) => {
    const file = path.join(directory, 'leased.sqlite');
    writeDatabase(file);
    let refused = 0;
    const open = fs.promises.open;
    t.mock.method(fs.promises, 'open', async (...args: Parameters<typeof open>) => {
      if (String(args[0]) === file && typeof args[1] === 'number' && refused < 3) {
        refused++;
        throw wouldBlock();
      }
      return open.apply(fs.promises, args);
    });
    const result = await createDatabaseEngine(config(file));
    try {
      assert.strictEqual(await rowCount(result, 'SELECT count(*) FROM t'), 3);
      assert.ok(refused > 0);
    } finally {
      (result.operations as WasmDatabaseEngine).shutdown();
    }
  });

  it('still refuses a rollback journal that may need recovery', TIMEOUT, async (t) => {
    const file = path.join(directory, 'leased-journal.sqlite');
    writeDatabase(file);
    fs.writeFileSync(`${file}-journal`, unfinishedTransactionJournal(file));
    let refused = 0;
    const openSync = fs.openSync;
    t.mock.method(fs, 'openSync', (...args: Parameters<typeof openSync>) => {
      if (String(args[0]) === `${file}-journal` && typeof args[1] === 'number' && refused < 3) {
        refused++;
        throw wouldBlock();
      }
      return openSync.apply(fs, args);
    });
    const outcome = await outcomeOf(createDatabaseEngine(config(file)));
    assert.ok(outcome instanceof Error, 'the open must be refused');
    assert.match(outcome.message, /rollback journal.*may require crash recovery/);
    assert.ok(refused > 0);
  });

  it('does not retry an open refused for waiting when the path is not a regular file', { ...TIMEOUT, skip: POSIX_ONLY }, async (t) => {
    const link = path.join(directory, 'leased-null.sqlite');
    fs.symlinkSync('/dev/null', link);
    const open = fs.promises.open;
    t.mock.method(fs.promises, 'open', async (...args: Parameters<typeof open>) => {
      if (String(args[0]) === link && typeof args[1] === 'number') throw wouldBlock();
      return open.apply(fs.promises, args);
    });
    const outcome = await outcomeOf(createDatabaseEngine(config(link)));
    assert.ok(outcome instanceof Error, 'the open must be refused');
    assert.match(outcome.message, /EAGAIN/);
  });

  it('refuses the path where a retry after an open refused for waiting finds a pipe', { ...TIMEOUT, skip: POSIX_ONLY }, async (t) => {
    const file = path.join(directory, 'leased-moved.sqlite');
    writeDatabase(file);
    const pipe = `${file}.pipe`;
    execFileSync('mkfifo', [pipe]);
    let refused = false;
    const swap = swapInPipe(file, pipe);
    const open = fs.promises.open;
    t.mock.method(fs.promises, 'open', async (...args: Parameters<typeof open>) => {
      if (String(args[0]) === file) {
        if (!refused && typeof args[1] === 'number') {
          refused = true;
          throw wouldBlock();
        }
        if (refused) swap();
      }
      return open.apply(fs.promises, args);
    });
    const stat = fs.promises.stat as (...args: unknown[]) => Promise<unknown>;
    t.mock.method(fs.promises, 'stat', async (...args: unknown[]) => {
      const stats = await stat.apply(fs.promises, args);
      if (refused && String(args[0]) === file) swap();
      return stats;
    });
    const writer = startPipeWriter(pipe);
    let outcome: Error | 'opened';
    try {
      outcome = await outcomeOf(createDatabaseEngine(config(file)));
    } finally {
      await writer.stop();
    }
    assert.strictEqual(writer.opened(), false, 'the pipe was held open for reading');
    assert.ok(outcome instanceof Error, 'the open must be refused');
    assert.match(outcome.message, /not a regular file/);
  });

  it('refuses the journal path where a retry after an open refused for waiting finds a pipe there', { ...TIMEOUT, skip: POSIX_ONLY }, async (t) => {
    const file = path.join(directory, 'leased-journal-moved.sqlite');
    writeDatabase(file);
    const journal = `${file}-journal`;
    fs.writeFileSync(journal, '');
    const pipe = `${file}.pipe`;
    execFileSync('mkfifo', [pipe]);
    let refused = false;
    const swap = swapInPipe(journal, pipe);
    const openSync = fs.openSync;
    t.mock.method(fs, 'openSync', (...args: Parameters<typeof openSync>) => {
      if (String(args[0]) === journal) {
        if (!refused && typeof args[1] === 'number') {
          refused = true;
          throw wouldBlock();
        }
        if (refused) swap();
      }
      return openSync.apply(fs, args);
    });
    const statSync = fs.statSync as (...args: unknown[]) => unknown;
    t.mock.method(fs, 'statSync', (...args: unknown[]) => {
      const stats = statSync.apply(fs, args);
      if (refused && String(args[0]) === journal) swap();
      return stats;
    });
    const writer = startPipeWriter(pipe);
    let outcome: Error | 'opened';
    try {
      outcome = await outcomeOf(createDatabaseEngine(config(file)));
    } finally {
      await writer.stop();
    }
    assert.strictEqual(writer.opened(), false, 'the journal check held the pipe open for reading');
    assert.ok(outcome instanceof Error, 'the open must be refused');
    assert.match(outcome.message, /rollback journal.*not a regular file/);
  });

  it('gives the rollback journal and the file one deadline between them', TIMEOUT, async (t) => {
    const file = path.join(directory, 'leased-both.sqlite');
    writeDatabase(file);
    fs.writeFileSync(`${file}-journal`, '');
    // A whole number of milliseconds, so the 10-second steps add exactly.
    const start = Math.floor(performance.now());
    let now = start;
    let journalRefusals = 0;
    let fileTries = 0;
    t.mock.method(performance, 'now', () => now);
    const openSync = fs.openSync;
    t.mock.method(fs, 'openSync', (...args: Parameters<typeof openSync>) => {
      if (String(args[0]) === `${file}-journal` && typeof args[1] === 'number' && journalRefusals < 4) {
        journalRefusals++;
        now += 10_000;
        throw wouldBlock();
      }
      return openSync.apply(fs, args);
    });
    const open = fs.promises.open;
    t.mock.method(fs.promises, 'open', async (...args: Parameters<typeof open>) => {
      if (String(args[0]) === file && typeof args[1] === 'number') {
        fileTries++;
        now += 10_000;
        throw wouldBlock();
      }
      return open.apply(fs.promises, args);
    });
    const outcome = await outcomeOf(createDatabaseEngine(config(file)));
    assert.ok(outcome instanceof Error, 'the open must be refused');
    assert.match(outcome.message, /another program holds the file/);
    // 40 seconds went to the journal; the file's first refusal reaches the
    // deadline, well before the host's 60 seconds for the whole open.
    assert.deepStrictEqual([journalRefusals, fileTries, now - start], [4, 1, 50_000]);
  });

  it('stops trying an open refused for waiting before the host stops waiting for the open, and says another program holds the file', TIMEOUT, async (t) => {
    const file = path.join(directory, 'leased-long.sqlite');
    writeDatabase(file);
    let now = performance.now();
    let tries = 0;
    t.mock.method(performance, 'now', () => now);
    const open = fs.promises.open;
    t.mock.method(fs.promises, 'open', async (...args: Parameters<typeof open>) => {
      if (String(args[0]) === file && typeof args[1] === 'number') {
        tries++;
        now += 26_000;
        throw wouldBlock();
      }
      return open.apply(fs.promises, args);
    });
    const outcome = await outcomeOf(createDatabaseEngine(config(file)));
    assert.ok(outcome instanceof Error, 'the open must be refused');
    // The host gives the open 60 seconds; the second try, 52 seconds in, is the last.
    assert.strictEqual(tries, 2);
    assert.match(outcome.message, /another program holds the file .*try again once that program has closed it/);
    const held = (outcome as Error & { cause?: Error & { cause?: { code?: string } } }).cause;
    assert.strictEqual(held?.cause?.code, 'EAGAIN');
  });
});

/** The SQLite builds a save's lock or the native engine opens a database with, run beside `file`. */
function sqliteBuilds(): Array<{ name: string; run(file: string): { status: number | null; output: string } }> {
  const run = (command: string, args: string[]) => {
    const result = spawnSync(command, args, { encoding: 'utf8', timeout: 10_000 });
    return { status: result.status, output: `${result.stdout}${result.stderr}` };
  };
  const builds = [{
    name: `node:sqlite ${process.version}`,
    run: (file: string) => run(process.execPath, ['--no-warnings', '-e', `
      const { DatabaseSync } = require('node:sqlite');
      try {
        const db = new DatabaseSync(process.argv[1]);
        db.exec('BEGIN EXCLUSIVE');
        db.exec('ROLLBACK');
        db.close();
        console.log('locked');
      } catch (error) { console.log('refused', error.errcode); }`, file])
  }];
  const platform = process.platform === 'darwin' ? 'macos' : process.platform === 'linux' ? 'linux-gnu' : undefined;
  const binary = platform && path.resolve(__dirname, '../../natives', `${process.arch === 'arm64' ? 'aarch64' : 'x86_64'}-${platform}`, 'tjs');
  if (binary && fs.existsSync(binary)) {
    builds.push({
      name: 'bundled runtime',
      run: (file: string) => {
        const script = `${file}.mjs`;
        fs.writeFileSync(script, `import { Database } from 'tjs:sqlite';
          try {
            const db = new Database(${JSON.stringify(file)});
            db.exec('BEGIN EXCLUSIVE');
            db.exec('ROLLBACK');
            db.close();
            console.log('locked');
          } catch (error) { console.log('refused', String(error.message)); }`);
        return run(binary, ['run', script]);
      }
    });
  }
  return builds;
}

describe('SQLite beside a link at the rollback journal path', () => {
  // SQLite opens the rollback journal without following a link (O_NOFOLLOW).
  // The second arm checks that the probe sees an open of the path itself.
  it('does not open what a link at the rollback journal path leads to', { ...TIMEOUT, skip: POSIX_ONLY }, async () => {
    for (const build of sqliteBuilds()) {
      for (const shape of ['link', 'pipe'] as const) {
        const file = path.join(directory, `journal-${shape}-${build.name.replace(/\W+/g, '-')}.sqlite`);
        writeDatabase(file);
        const pipe = shape === 'link' ? `${file}.elsewhere` : `${file}-journal`;
        execFileSync('mkfifo', [pipe]);
        if (shape === 'link') fs.symlinkSync(pipe, `${file}-journal`);
        const writer = startPipeWriter(pipe);
        let result: { status: number | null; output: string };
        try {
          result = build.run(file);
        } finally {
          await writer.stop();
        }
        assert.strictEqual(result.status, 0, `${build.name}, ${shape}: ${result.output}`);
        assert.match(result.output, /refused/, `${build.name}, ${shape}`);
        assert.strictEqual(writer.opened(), shape === 'pipe', `${build.name}, ${shape}`);
      }
    }
  });
});
