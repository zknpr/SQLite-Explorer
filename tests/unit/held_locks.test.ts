import './vscode_mock_setup';

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { copyHere, writeDatabaseSnapshotAtomically, writeInto } from '../../src/atomicDatabaseWrite';
import { createDatabaseEngine } from '../../src/core/sqlite-db';
import { assertSidecarsUsable, lockHere, recoveryPending, settledCopy, writePagedWritableOverlayToFile } from '../../src/pagedWritableSave';
import { accessEntryTools, keepAccessEntries, letsInMoreThan, type AccessEntryTools } from '../../src/posixAccessEntries';
import { takeRecoveredView } from '../../src/recoveredView';
import { childrenOfWorker } from '../../src/saveChildHost';
import { patiently, patientlyAwaiting } from '../../src/fileReplacementMetadata';
import { closeHandleHere, closeHere, endingWait, keptOpen, noteLockHeld, partEnded, partForThread } from '../../src/heldLocks';
import { unfinishedTransactionJournal, writeDatabase } from './helpers/rollback-journal';
import { withoutChild } from './helpers/save-child';
import { freshImage, lockedAtRename, save, tablesOf, withoutRuntime, withScratch } from './helpers/save-lock';

/**
 * A lock SQLite takes with fcntl belongs to the process, and closing any
 * descriptor of the file lets go of it, whichever thread opened that
 * descriptor. A save that takes its lock in this process keeps it while this
 * process reads the file elsewhere: in the thread that holds it and in
 * another thread.
 */

const POSIX_ONLY = process.platform === 'win32' ? 'a handle closed on Windows takes no other handle\'s lock with it' : false;

/** Whether another process can take the database's write lock now. */
const writableElsewhere = (database: string): boolean => {
  const asked = spawnSync(process.execPath, ['-e', 'const { DatabaseSync } = require("node:sqlite"); const db = new DatabaseSync(process.env.TARGET);'
    + ' try { db.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE"); db.exec("ROLLBACK"); process.stdout.write("free"); }'
    + ' catch { process.stdout.write("locked"); } finally { db.close(); }'], { env: { ...process.env, TARGET: database }, encoding: 'utf8' });
  assert.ok(asked.stdout === 'free' || asked.stdout === 'locked', asked.stderr);
  return asked.stdout === 'free';
};

/** Programs that read every list as empty, by descriptor. */
const emptyLists: AccessEntryTools = { readsByDescriptor: true, read: (files) => files.map(() => []), write: () => true };

const withTools = async <T>(run: () => Promise<T> | T): Promise<T> => {
  const before = accessEntryTools.use;
  accessEntryTools.use = emptyLists;
  try {
    return await run();
  } finally {
    accessEntryTools.use = before;
  }
};

/** `prepare`: before the lock is taken; `run`: while it is held, answering what ends it once it is let go. */
/** Once what this thread kept is closed: a lock can be noted again (a save tries again, `patiently`). */
const closesDone = async (): Promise<void> => {
  for (let tries = 0; ; tries++) {
    try {
      noteLockHeld(undefined).release();
      return;
    } catch (error) {
      if (tries > 100 || (error as { momentary?: boolean }).momentary !== true) throw error;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  }
};

type Route = { name: string; prepare?(database: string, directory: string): void; run(database: string, directory: string): Promise<void | (() => Promise<void>)> };

const fileOf = (file: string) => { const found = fs.statSync(file, { bigint: true }); return { path: file, dev: found.dev, ino: found.ino }; };

const withSnapshot = async (directory: string, run: (snapshot: { fd: number; path: string }) => void): Promise<void> => {
  const at = path.join(directory, 'snapshot.db');
  fs.writeFileSync(at, '');
  const fd = fs.openSync(at, 'r');
  try {
    run({ fd, path: at });
  } finally {
    fs.closeSync(fd);
  }
};

const sameThread: Route[] = [
  {
    name: 'compares the access entries of a copy with the file\'s',
    run: (database, directory) => withTools(() => withSnapshot(directory, (snapshot) => { letsInMoreThan(fs, fileOf(database), snapshot); }))
  },
  {
    name: 'gives a copy the file\'s access entries',
    run: (database, directory) => withTools(() => withSnapshot(directory, (snapshot) => { keepAccessEntries(fs, fileOf(database), snapshot, () => false, () => {}); }))
  },
  {
    name: 'opens the file on the WebAssembly engine',
    async run(database) {
      const opened = await createDatabaseEngine({ content: null, filePath: database, maxSize: 0, readOnlyMode: true, pagedOpenThresholdBytes: 2 ** 30 } as Parameters<typeof createDatabaseEngine>[0]);
      await (opened.operations as unknown as { shutdown(): unknown }).shutdown();
    }
  },
  {
    name: 'opens the file page by page on the WebAssembly engine and closes it',
    async run(database) {
      const opened = await createDatabaseEngine({ content: null, filePath: database, maxSize: 0, readOnlyMode: true, pagedOpenThresholdBytes: 1, allowPagedFallback: true } as Parameters<typeof createDatabaseEngine>[0]);
      assert.equal(opened.storage, 'paged');
      await (opened.operations as unknown as { shutdown(): unknown }).shutdown();
    }
  },
  {
    name: 'copies the file for a view of it with its journal applied',
    prepare(database, directory) {
      const other = path.join(directory, 'other.db');
      fs.copyFileSync(database, other);
      fs.writeFileSync(path.join(directory, 'journal'), unfinishedTransactionJournal(other));
    },
    async run(database, directory) {
      fs.renameSync(path.join(directory, 'journal'), `${database}-journal`);
      try {
        const view = await takeRecoveredView(fs, database, assertSidecarsUsable, 0);
        (view as { dispose?(): void }).dispose?.();
      } finally {
        fs.rmSync(`${database}-journal`, { force: true });
      }
    }
  }
];

/**
 * Runs a route in a thread made as the extension makes its worker threads,
 * with what it hands them, and ends it, as the extension does, once no
 * thread keeps a descriptor open.
 */
const inAnotherThread = (route: 'entries' | 'engine' | 'paged'): Route['run'] => async (database, directory) => {
  const children = childrenOfWorker();
  const worker = new Worker(path.join(__dirname, 'helpers', 'held-locks-worker.ts'), { workerData: children.workerData });
  const end = async (): Promise<void> => {
    await children.settled();
    await worker.terminate();
    children.ended();
  };
  try {
    const snapshot = path.join(directory, 'snapshot.db');
    fs.writeFileSync(snapshot, '');
    const answer = await new Promise<{ done?: true; error?: string }>((resolve, reject) => {
      worker.once('message', resolve);
      worker.once('error', reject);
      worker.postMessage({ route, database, snapshot });
    });
    assert.equal(answer.error, undefined, answer.error);
  } catch (error) {
    await end();
    throw error;
  }
  // Ended meanwhile, as the extension ends a worker thread: only once no thread keeps a descriptor open.
  const ending = end();
  await new Promise(resolve => setTimeout(resolve, 100));
  return () => ending;
};

const otherThread: Route[] = [
  { name: 'compares the access entries of a copy with the file\'s in another thread', run: inAnotherThread('entries') },
  { name: 'opens the file on the WebAssembly engine in another thread', run: inAnotherThread('engine') },
  { name: 'opens the file page by page on the WebAssembly engine in another thread and closes it', run: inAnotherThread('paged') }
];

describe('a lock a save holds in this process', { skip: POSIX_ONLY }, () => {
  for (const route of [...sameThread, ...otherThread]) {
    it(`is kept while this process ${route.name}, and let go with the save's`, async () => {
      const directory = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'sqlite-explorer-held-'));
      try {
        const database = path.join(directory, 'database.db');
        writeDatabase(database);
        route.prepare?.(database, directory);
        const lock = lockHere(database);
        let after: void | (() => Promise<void>) = undefined;
        try {
          assert.equal(writableElsewhere(database), false, 'the lock is held to begin with');
          after = await route.run(database, directory);
          assert.equal(writableElsewhere(database), false, 'the lock is still held');
        } finally {
          lock.release();
          await after?.();
          await closesDone();
        }
        // Control: once the save lets it go, another process can take it, and what was kept open is closed.
        assert.equal(writableElsewhere(database), true, 'the lock was let go with the save\'s');
      } finally {
        fs.rmSync(directory, { recursive: true, force: true });
      }
    });
  }

  it('is not taken while a descriptor is being closed in this process, and is once it is closed', async () => {
    const directory = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'sqlite-explorer-held-'));
    try {
      const database = path.join(directory, 'database.db');
      writeDatabase(database);
      const found = fs.statSync(database, { bigint: true });
      const handle = await fs.promises.open(database, 'r');
      const closing = closeHandleHere(fs, handle);
      // A lock taken now could be let go by that close: the save is told to try again in a moment.
      assert.throws(() => noteLockHeld({ dev: found.dev, ino: found.ino }), (error: { momentary?: boolean }) => error.momentary === true);
      await closing;
      const noted = noteLockHeld({ dev: found.dev, ino: found.ino });
      noted.release();
      // Any file's: which file a descriptor is of is looked at once its close has begun.
      const other = path.join(directory, 'other');
      fs.writeFileSync(other, '');
      const otherClosing = closeHandleHere(fs, await fs.promises.open(other, 'r'));
      assert.throws(() => noteLockHeld({ dev: found.dev, ino: found.ino }), (error: { momentary?: boolean }) => error.momentary === true);
      await otherClosing;
      noteLockHeld({ dev: found.dev, ino: found.ino }).release();
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe('a worker thread that is ended at any moment', { skip: POSIX_ONLY }, () => {
  /** A thread made as the extension makes its worker threads, that runs `route` on `database`. */
  const started = async (route: 'lock' | 'keep' | 'churn' | 'entries', database: string) => {
    const children = childrenOfWorker();
    const worker = new Worker(path.join(__dirname, 'helpers', 'held-locks-worker.ts'), { workerData: children.workerData });
    const answer = await new Promise<{ done?: true; error?: string }>((resolve, reject) => {
      worker.once('message', resolve);
      worker.once('error', reject);
      const snapshot = `${database}.snapshot`;
      fs.writeFileSync(snapshot, '');
      worker.postMessage({ route, database, snapshot });
    });
    assert.equal(answer.error, undefined, answer.error);
    return { children, worker };
  };
  /** Ended at once, whatever it keeps, as the system ends it; then what the thread that made it does once it has ended. */
  const endedNow = async ({ children, worker }: Awaited<ReturnType<typeof started>>): Promise<void> => {
    await worker.terminate();
    children.ended();
  };
  const inScratch = async (run: (database: string) => Promise<void>): Promise<void> => {
    const directory = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'sqlite-explorer-held-'));
    try {
      const database = path.join(directory, 'database.db');
      writeDatabase(database);
      await run(database);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  };

  it('leaves no lock of its own noted once it has ended, and its lock is let go', async () => {
    await inScratch(async (database) => {
      const thread = await started('lock', database);
      assert.equal(writableElsewhere(database), false, 'its lock is held');
      await endedNow(thread);
      // A descriptor of the file closed here is closed, not kept for a lock no thread holds.
      closeHere(fs, fs.openSync(database, 'r'));
      assert.equal(keptOpen(), 0);
      assert.equal(writableElsewhere(database), true);
      noteLockHeld(fileOf(database)).release();
    });
  });

  it('leaves no close of its own under way once it has ended', async () => {
    await inScratch(async (database) => {
      for (let round = 0; round < 20; round++) {
        const thread = await started('churn', database);
        await new Promise(resolve => setTimeout(resolve, round % 5));
        await endedNow(thread);
        // Neither refused for a close the thread did not finish, nor waiting on it.
        noteLockHeld(fileOf(database)).release();
        closeHere(fs, fs.openSync(database, 'r'));
      }
    });
  });

  it('leaves another thread nothing to wait for once it has ended, though it was ended keeping a descriptor', async () => {
    await inScratch(async (database) => {
      const lock = lockHere(database);
      let thread: Awaited<ReturnType<typeof started>> | undefined;
      try {
        thread = await started('keep', database);
        // Control: a thread is not to be ended while another thread holds a lock.
        assert.equal(thread.children.endsNow(), false);
        await endedNow(thread);
      } finally {
        lock.release();
      }
      const next = await started('entries', database);
      try {
        assert.equal(next.children.endsNow(), true);
      } finally {
        await endedNow(next);
      }
    });
  });
});

describe('a save that takes its lock and makes its copy in this process', { skip: POSIX_ONLY }, () => {
  const pagedSave = (base: string, target: string) => {
    const stats = fs.statSync(base, { bigint: true });
    return writePagedWritableOverlayToFile(fs, base, target, {
      chunkSize: 4096,
      logicalSize: Number(stats.size),
      baseLimit: Number(stats.size),
      dirtyBytes: 0,
      runs: [],
      baseIdentity: { dev: stats.dev, ino: stats.ino, size: stats.size, mtimeNs: stats.mtimeNs, mode: stats.mode }
    });
  };

  for (const kind of ['atomic', 'paged'] as const) {
    it(`renames ${kind === 'paged' ? 'a paged save' : 'a save'} under its lock, which nothing the save read meanwhile let go`, async () => {
      await withScratch(async (directory) => {
        const target = path.join(directory, 'a.db');
        writeDatabase(target);
        const base = path.join(directory, 'base.db');
        if (kind === 'paged') fs.writeFileSync(base, freshImage(directory));
        const asked = lockedAtRename(target);
        try {
          await withoutRuntime(() => withoutChild(() => kind === 'paged' ? pagedSave(base, target) : save(target, freshImage(directory))));
        } finally {
          asked.stop();
        }
        assert.deepEqual(asked.answers, ['locked']);
        assert.equal(writableElsewhere(target), true);
      });
    });
  }

  it('keeps the lock of its copy into the file while this process reads the file between the copy\'s steps', async () => {
    await withScratch(async (directory) => {
      const target = path.join(directory, 'a.db');
      writeDatabase(target);
      // More pages than one step of the copy takes.
      const snapshot = path.join(directory, 'snapshot.db');
      const made = new DatabaseSync(snapshot);
      made.exec('CREATE TABLE t(x BLOB); WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 400) INSERT INTO t SELECT randomblob(4000) FROM n;');
      made.close();
      const found = fs.statSync(target, { bigint: true });
      const free: boolean[] = [];
      const done = await copyHere(snapshot, target, { dev: found.dev, ino: found.ino }, false, () => {
        closeHere(fs, fs.openSync(target, 'r'));
        free.push(writableElsewhere(target));
      });
      assert.equal(done.failure, undefined, JSON.stringify(done.failure));
      assert.ok(free.length > 1, String(free.length));
      assert.deepEqual(free, free.map(() => false));
      assert.equal(writableElsewhere(target), true);
      assert.equal(keptOpen(), 0);
    });
  });
});

describe('the reads of a save beside its lock in this process', { skip: POSIX_ONLY }, () => {
  it('keep it while the copy\'s name, which leads to the database, is compared with the copy', async () => {
    await withScratch(async (directory) => {
      const database = path.join(directory, 'a.db');
      writeDatabase(database);
      const copy = path.join(directory, 'copy.db');
      fs.linkSync(database, copy);
      const lock = lockHere(database);
      try {
        await assert.rejects(settledCopy(fs, copy, { dev: 0n, ino: 0n, size: 0n, mode: 0, uid: 0, gid: 0 } as never), /changed before rename/);
        assert.equal(writableElsewhere(database), false, 'the lock is still held');
      } finally {
        lock.release();
      }
      await closesDone();
      assert.equal(writableElsewhere(database), true);
    });
  });

  it('keep it while SQLite in this process asks whether a journal needs recovering', async () => {
    await withScratch(async (directory) => {
      const database = path.join(directory, 'a.db');
      writeDatabase(database);
      const lock = lockHere(database);
      try {
        await withoutChild(() => recoveryPending(database));
        assert.equal(writableElsewhere(database), false, 'the lock is still held');
      } finally {
        lock.release();
      }
      assert.equal(writableElsewhere(database), true);
    });
  });
});

describe('a worker thread being ended', { skip: POSIX_ONLY }, () => {
  it('has no lock taken in this process until it has ended', async () => {
    await withScratch(async (directory) => {
      const database = path.join(directory, 'a.db');
      writeDatabase(database);
      const found = fs.statSync(database, { bigint: true });
      const children = childrenOfWorker();
      const worker = new Worker(path.join(__dirname, 'helpers', 'held-locks-worker.ts'), { workerData: children.workerData });
      try {
        assert.equal(children.endsNow(), true);
        assert.throws(() => noteLockHeld({ dev: found.dev, ino: found.ino }), (error: { momentary?: boolean }) => error.momentary === true);
      } finally {
        await worker.terminate();
        children.ended();
      }
      noteLockHeld({ dev: found.dev, ino: found.ino }).release();
    });
  });
});

describe('a lock taken beside another thread that closes descriptors without pause', { skip: POSIX_ONLY }, () => {
  it('is taken each time, once that thread\'s close under way has ended', async () => {
    await withScratch(async (directory) => {
      const database = path.join(directory, 'a.db');
      const other = path.join(directory, 'other.db');
      writeDatabase(database);
      writeDatabase(other);
      const found = fs.statSync(database, { bigint: true });
      const children = childrenOfWorker();
      const worker = new Worker(path.join(__dirname, 'helpers', 'held-locks-worker.ts'), { workerData: children.workerData });
      let refused = 0;
      let notTaken = 0;
      const take = () => noteLockHeld({ dev: found.dev, ino: found.ino }).release();
      try {
        await new Promise((resolve, reject) => {
          worker.once('message', resolve);
          worker.once('error', reject);
          worker.postMessage({ route: 'churn', database: other, snapshot: '' });
        });
        for (let tries = 0; tries < 2000; tries++) {
          try {
            take();
          } catch (error) {
            if ((error as { momentary?: boolean }).momentary !== true) throw error;
            refused++;
            // A thread that closes without pause can keep a close under way through all 50 looks of a
            // loaded machine; a save then tries the lock again (`patiently`).
            try {
              await patiently(take);
            } catch (again) {
              if ((again as { momentary?: boolean }).momentary !== true) throw again;
              notTaken++;
            }
          }
        }
      } finally {
        await worker.terminate();
        children.ended();
      }
      assert.equal(notTaken, 0);
      // A close in another thread is waited for, not refused at once, which would refuse many of these.
      assert.ok(refused <= 100, `${refused} of 2,000 refused at the first try`);
    });
  });
});

describe('a worker thread ended beside another thread\'s lock', { skip: POSIX_ONLY }, () => {
  it('is not ended while another thread holds a lock, whatever it opens after the look, and that lock survives its end', async () => {
    await withScratch(async (directory) => {
      const database = path.join(directory, 'a.db');
      writeDatabase(database);
      const lock = lockHere(database);
      const children = childrenOfWorker();
      const worker = new Worker(path.join(__dirname, 'helpers', 'held-locks-worker.ts'), { workerData: children.workerData });
      const ask = (route: string): Promise<{ done?: true; error?: string }> => new Promise((resolve, reject) => {
        worker.once('message', resolve);
        worker.once('error', reject);
        worker.postMessage({ route, database, snapshot: '' });
      });
      let ended = false;
      try {
        // It holds nothing of the file when it is looked at.
        ended = children.endsNow();
        if (ended) {
          // Still running: it opens the file, and is then ended.
          assert.equal((await ask('open')).error, undefined);
          await worker.terminate();
          children.ended();
        }
        assert.equal(writableElsewhere(database), false, 'the lock of another thread survives');
        assert.equal(ended, false);
      } finally {
        lock.release();
        if (!ended) {
          await worker.terminate();
          children.ended();
        }
      }
    });
  });
});

describe('a lock taken while a worker thread of this process is being ended', { skip: POSIX_ONLY }, () => {
  const helper = path.join(__dirname, 'helpers', 'held-locks-worker.ts');
  const ask = (worker: Worker, message: { route: string; database?: string; seconds?: number }): Promise<{ done?: true; error?: string }> => new Promise((resolve, reject) => {
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.postMessage({ database: '', snapshot: '', ...message });
  });
  /**
   * A worker thread asked to end, as the extension asks one that no other
   * thread's lock holds up (workerFactory.ts), while it waits on a program it
   * runs: a call its end cannot cut short. `ended`: the milliseconds from the
   * ask to its end.
   */
  const endedWhileWaiting = async (seconds: number): Promise<{ ended: Promise<number> }> => {
    const children = childrenOfWorker();
    const worker = new Worker(helper, { workerData: children.workerData });
    assert.equal((await ask(worker, { route: 'wait', seconds })).error, undefined);
    // In that program by now.
    await new Promise(resolve => setTimeout(resolve, 50));
    const asked = performance.now();
    const ended = new Promise<number>(resolve => worker.once('exit', () => {
      children.ended();
      resolve(performance.now() - asked);
    }));
    assert.equal(children.endsNow(), true);
    void worker.terminate();
    stillEnding.push(ended);
    return { ended };
  };
  // Every such thread has ended before the next test, whatever this one found.
  const stillEnding: Promise<number>[] = [];
  afterEach(async () => {
    await Promise.all(stillEnding.splice(0));
  });
  const atomicSave = (target: string, image: Buffer, signal?: AbortSignal) =>
    writeDatabaseSnapshotAtomically(fs, undefined, target, async (candidate) => { await fs.promises.writeFile(candidate, image); }, signal);
  const pagedSave = (base: string, target: string, signal?: AbortSignal) => {
    const stats = fs.statSync(base, { bigint: true });
    return writePagedWritableOverlayToFile(fs, base, target, {
      chunkSize: 4096, logicalSize: Number(stats.size), baseLimit: Number(stats.size), dirtyBytes: 0, runs: [],
      baseIdentity: { dev: stats.dev, ino: stats.ino, size: stats.size, mtimeNs: stats.mtimeNs, mode: stats.mode }
    }, undefined, undefined, signal);
  };
  const madeIn = (directory: string, kind: 'atomic' | 'paged', signal?: AbortSignal) => {
    const target = path.join(directory, 'a.db');
    const base = path.join(directory, 'base.db');
    return () => withoutRuntime(() => withoutChild(() => kind === 'paged' ? pagedSave(base, target, signal) : atomicSave(target, freshImage(directory), signal)));
  };
  const scratchFor = (directory: string) => {
    writeDatabase(path.join(directory, 'a.db'));
    fs.writeFileSync(path.join(directory, 'base.db'), freshImage(directory));
    return path.join(directory, 'a.db');
  };

  for (const kind of ['atomic', 'paged'] as const) {
    it(`waits for that end, past the waits of a refused lock, and then makes ${kind === 'paged' ? 'a paged save' : 'a save'}`, async () => {
      await withScratch(async (directory) => {
        const target = scratchFor(directory);
        const { ended } = await endedWhileWaiting(2);
        let endedAt = Infinity;
        void ended.then(() => { endedAt = performance.now(); });
        await madeIn(directory, kind)();
        const savedAt = performance.now();
        // Control: its end took longer than a refused lock is tried again (630 ms).
        const took = await ended;
        assert.ok(took > 1000, `its end took ${took} ms`);
        assert.ok(endedAt <= savedAt, 'made once the thread had ended');
        assert.match(tablesOf(target), /fresh/);
      });
    });

    it(`stops ${kind === 'paged' ? 'a paged save' : 'a save'} that is cancelled while it waits, at once, and writes nothing`, async () => {
      await withScratch(async (directory) => {
        const target = scratchFor(directory);
        const before = fs.readFileSync(target);
        const names = fs.readdirSync(directory).sort();
        const { ended } = await endedWhileWaiting(3);
        const controller = new AbortController();
        const saving = madeIn(directory, kind, controller.signal)();
        await new Promise(resolve => setTimeout(resolve, 400));
        const cancelled = performance.now();
        controller.abort();
        await assert.rejects(saving, (error: unknown) => error === controller.signal.reason);
        const took = performance.now() - cancelled;
        // Not at the thread's end, 2.6 s later.
        assert.ok(took < 1000, `stopped ${took} ms after it was cancelled`);
        assert.deepEqual(fs.readFileSync(target), before);
        assert.deepEqual(fs.readdirSync(directory).sort(), names);
        assert.ok(await ended > 1000);
      });
    });
  }

  /** With a wait of 1 s for a thread being ended, beside one that ends after 3 s. */
  const withShortWait = async (run: () => Promise<void>): Promise<void> => {
    const before = endingWait.ms;
    endingWait.ms = 1000;
    try {
      await run();
    } finally {
      endingWait.ms = before;
    }
  };

  it('waits for that end, a while only, and then refuses a copy into the file as a refused copy is refused, once', async () => {
    await withShortWait(() => withScratch(async (directory) => {
      const target = path.join(directory, 'a.db');
      writeDatabase(target);
      const bytes = fs.readFileSync(target);
      const snapshot = path.join(directory, 'snapshot.db');
      fs.writeFileSync(snapshot, freshImage(directory));
      const found = fs.statSync(target, { bigint: true });
      const { ended } = await endedWhileWaiting(3);
      const started = performance.now();
      await assert.rejects(
        withoutRuntime(() => withoutChild(() => writeInto(snapshot, target, { dev: found.dev, ino: found.ino }, () => () => undefined, () => undefined, () => undefined))),
        /Another program has .* open or locked/
      );
      const took = performance.now() - started;
      assert.ok(took >= 1000 && took < 2500, `refused after ${took} ms`);
      assert.deepEqual(fs.readFileSync(target), bytes);
      await ended;
    }));
  });

  it('has patientlyAwaiting wait for that end a while only, and then refuse', async () => {
    await withShortWait(async () => {
      const { ended } = await endedWhileWaiting(3);
      const started = performance.now();
      await assert.rejects(async () => await patientlyAwaiting(async () => {
        noteLockHeld(undefined).release();
        return 'taken';
      }), /A descriptor of a database is being closed in this process/);
      const took = performance.now() - started;
      assert.ok(took >= 1000 && took < 2500, `refused after ${took} ms`);
      await ended;
    });
  });

  it('waits for that end, a while only: a thread that has not ended by then refuses the save as a refused lock does', async () => {
    assert.equal(endingWait.ms, 10_000);
    const before = endingWait.ms;
    endingWait.ms = 1000;
    try {
      await withScratch(async (directory) => {
        const target = scratchFor(directory);
        const bytes = fs.readFileSync(target);
        const { ended } = await endedWhileWaiting(3);
        const started = performance.now();
        await assert.rejects(madeIn(directory, 'atomic')(), /A descriptor of a database is being closed in this process/);
        const took = performance.now() - started;
        assert.ok(took >= 1000 && took < 2500, `refused after ${took} ms`);
        assert.deepEqual(fs.readFileSync(target), bytes);
        await ended;
      });
    } finally {
      endingWait.ms = before;
    }
  });

  for (const journal of [false, true]) {
    it(`waits for that end and then copies into the file${journal ? ', whose journal its lock plays back first' : ''}`, async () => {
      await withScratch(async (directory) => {
        const target = path.join(directory, 'a.db');
        writeDatabase(target);
        if (journal) {
          const other = path.join(directory, 'other.db');
          fs.copyFileSync(target, other);
          fs.writeFileSync(`${target}-journal`, unfinishedTransactionJournal(other));
        }
        const snapshot = path.join(directory, 'snapshot.db');
        fs.writeFileSync(snapshot, freshImage(directory));
        const found = fs.statSync(target, { bigint: true });
        const { ended } = await endedWhileWaiting(2);
        await withoutRuntime(() => withoutChild(() => writeInto(snapshot, target, { dev: found.dev, ino: found.ino }, () => () => undefined, () => undefined, () => undefined)));
        assert.ok(await ended > 1000);
        assert.match(tablesOf(target), /fresh/);
      });
    });
  }

  for (const [name, retried] of [
    ['patiently', (step: () => string) => patiently(step)],
    ['patientlyAwaiting', (step: () => string) => patientlyAwaiting(async () => step())]
  ] as const) {
    it(`has ${name} wait for that end outside its waits`, async () => {
      const { ended } = await endedWhileWaiting(2);
      assert.equal(await retried(() => {
        noteLockHeld(undefined).release();
        return 'taken';
      }), 'taken');
      assert.ok(await ended > 1000);
    });
  }

  it('lets a save be made while a worker thread waits to end for another thread\'s long save, whose lock it keeps', async () => {
    await withScratch(async (directory) => {
      const held = path.join(directory, 'held.db');
      const opened = path.join(directory, 'opened.db');
      writeDatabase(held);
      writeDatabase(opened);
      const target = scratchFor(directory);
      // The long save: its lock held in one worker thread.
      const savingChildren = childrenOfWorker();
      const saving = new Worker(helper, { workerData: savingChildren.workerData });
      // A document open in another, which is then closed.
      const closedChildren = childrenOfWorker();
      const closed = new Worker(helper, { workerData: closedChildren.workerData });
      let closedEnded = false;
      const closedExit = new Promise<void>(resolve => closed.once('exit', () => {
        closedChildren.ended();
        closedEnded = true;
        resolve();
      }));
      try {
        assert.equal((await ask(saving, { route: 'hold', database: held })).error, undefined);
        assert.equal((await ask(closed, { route: 'open', database: opened })).error, undefined);
        // Closed as the extension closes a document's worker thread (workerFactory.ts).
        assert.equal(closedChildren.endsNow(), false);
        void closedChildren.settled().then(() => closed.terminate());
        await new Promise(resolve => setTimeout(resolve, 100));
        for (const kind of ['atomic', 'paged'] as const) await madeIn(directory, kind)();
        assert.match(tablesOf(target), /fresh/);
        assert.equal(closedEnded, false, 'the closed thread waits for the long save');
        assert.equal(writableElsewhere(held), false, 'the long save keeps its lock');
        assert.equal((await ask(saving, { route: 'let go', database: held })).error, undefined);
        await Promise.race([closedExit, new Promise((_, reject) => setTimeout(() => reject(new Error('the closed thread did not end once the lock was let go')), 10_000))]);
      } finally {
        await saving.terminate();
        savingChildren.ended();
        if (!closedEnded) await closed.terminate();
      }
    });
  });

  it('lets a thread that holds a lock take another, again and again, while a worker thread waits for the first to be let go', async () => {
    await withScratch(async (directory) => {
      const first = path.join(directory, 'first.db');
      const second = path.join(directory, 'second.db');
      const opened = path.join(directory, 'opened.db');
      for (const file of [first, second, opened]) writeDatabase(file);
      const lock = lockHere(first);
      const closedChildren = childrenOfWorker();
      const closed = new Worker(helper, { workerData: closedChildren.workerData });
      let closedEnded = false;
      const closedExit = new Promise<void>(resolve => closed.once('exit', () => {
        closedChildren.ended();
        closedEnded = true;
        resolve();
      }));
      let taken = 0;
      let attempts = 0;
      try {
        assert.equal((await ask(closed, { route: 'open', database: opened })).error, undefined);
        assert.equal(closedChildren.endsNow(), false);
        void closedChildren.settled().then(() => closed.terminate());
        // For longer than the closed thread takes between two looks (20 ms) at whether it may end, and more than
        // ten times: how long one take lasts is the machine's, and the closed thread adds nothing to it.
        const until = performance.now() + 500;
        while (performance.now() < until || taken <= 10) {
          const again = await Promise.race([
            patiently(() => {
              attempts++;
              return lockHere(second);
            }),
            new Promise<never>((_, reject) => setTimeout(() => reject(new Error('the second lock waits for the closed thread, which waits for the first')), 10_000))
          ]);
          await again.release();
          taken++;
        }
        assert.equal(closedEnded, false);
        // Each at its first attempt: none was refused for a moment, as one that met the closed thread's mark or one
        // of its closes would be. Nothing else in this process opens the second database or locks it.
        assert.equal(attempts, taken, 'a take was refused for a moment while the closed thread waited');
      } finally {
        await lock.release();
      }
      await Promise.race([closedExit, new Promise((_, reject) => setTimeout(() => reject(new Error('the closed thread did not end once the lock was let go')), 10_000))]);
    });
  });
});

describe('a lock this process holds while a thread of it ends without being asked', { skip: POSIX_ONLY }, () => {
  const thread = async (route: 'keep' | 'entries', database: string) => {
    const children = childrenOfWorker();
    const worker = new Worker(path.join(__dirname, 'helpers', 'held-locks-worker.ts'), { workerData: children.workerData });
    const answer = await new Promise<{ done?: true; error?: string }>((resolve, reject) => {
      worker.once('message', resolve);
      worker.once('error', reject);
      const snapshot = `${database}.snapshot`;
      fs.writeFileSync(snapshot, '');
      worker.postMessage({ route, database, snapshot });
    });
    assert.equal(answer.error, undefined, answer.error);
    return { children, worker };
  };

  it('is taken for lost, so that a save stops before its rename, and one taken after it is not', async () => {
    await withScratch(async (directory) => {
      const database = path.join(directory, 'a.db');
      writeDatabase(database);
      const lock = lockHere(database);
      try {
        // It keeps a descriptor of the file, and ends by itself: what it closes as it ends lets the lock go.
        const { children, worker } = await thread('keep', database);
        await worker.terminate();
        children.ended();
        assert.equal(writableElsewhere(database), true, 'the lock was let go');
        assert.throws(() => lock.stillHeld!(), /Save target changed on disk; retry the save/);
        await assert.rejects(lock.confirm!(), /Save target changed on disk; retry the save/);
      } finally {
        lock.release();
      }
      // Control: a lock taken after that end, and one held while a thread asked to end ends.
      const after = lockHere(database);
      try {
        after.stillHeld!();
        await after.confirm!();
      } finally {
        after.release();
      }
      const { children, worker } = await thread('entries', database);
      assert.equal(children.endsNow(), true);
      await worker.terminate();
      children.ended();
      const last = lockHere(database);
      try {
        last.stillHeld!();
      } finally {
        last.release();
      }
    });
  });

  for (const kind of ['atomic', 'paged'] as const) {
    it(`fails ${kind === 'paged' ? 'a paged save' : 'a save'} before its rename, and leaves the file as it was`, async (t) => {
      await withScratch(async (directory) => {
        const target = path.join(directory, 'a.db');
        writeDatabase(target);
        const before = fs.readFileSync(target);
        const base = path.join(directory, 'base.db');
        if (kind === 'paged') fs.writeFileSync(base, freshImage(directory));
        // Right after the save's lock is taken, a thread of this process ends without being asked.
        let ended = false;
        const exec = DatabaseSync.prototype.exec;
        t.mock.method(DatabaseSync.prototype, 'exec', function (this: DatabaseSync, sql: string) {
          const result = exec.call(this, sql);
          if (!ended && /BEGIN EXCLUSIVE/.test(sql)) {
            ended = true;
            partEnded(partForThread());
          }
          return result;
        });
        const pagedSave = () => {
          const stats = fs.statSync(base, { bigint: true });
          return writePagedWritableOverlayToFile(fs, base, target, {
            chunkSize: 4096, logicalSize: Number(stats.size), baseLimit: Number(stats.size), dirtyBytes: 0, runs: [],
            baseIdentity: { dev: stats.dev, ino: stats.ino, size: stats.size, mtimeNs: stats.mtimeNs, mode: stats.mode }
          });
        };
        await assert.rejects(
          withoutRuntime(() => withoutChild(() => kind === 'paged' ? pagedSave() : save(target, freshImage(directory)))),
          /Save target changed on disk; retry the save/
        );
        assert.ok(ended);
        assert.deepEqual(fs.readFileSync(target), before);
      });
    });
  }

  it('has its copy into the file tried again', async () => {
    await withScratch(async (directory) => {
      const target = path.join(directory, 'a.db');
      writeDatabase(target);
      const snapshot = path.join(directory, 'snapshot.db');
      const made = new DatabaseSync(snapshot);
      made.exec('CREATE TABLE t(x BLOB); WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 400) INSERT INTO t SELECT randomblob(4000) FROM n;');
      made.close();
      const found = fs.statSync(target, { bigint: true });
      let ended = false;
      const done = await copyHere(snapshot, target, { dev: found.dev, ino: found.ino }, false, () => {
        if (ended) return;
        ended = true;
        partEnded(partForThread());
      });
      assert.ok(ended);
      assert.equal(done.failure?.unsure, true, JSON.stringify(done));
    });
  });
});
