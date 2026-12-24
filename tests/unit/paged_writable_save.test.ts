import { withBundledRuntime } from './helpers/lock-runtime';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert';
import childProcess, { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import initSqlJs from '../../vendor/sql.js/sql-wasm.js';
import { acquireSqliteWriteLock, writePagedWritableOverlayToFile, fileCreationMask, newFileModeTools } from '../../src/pagedWritableSave';
import {
  createDatabaseEngine,
  WasmDatabaseEngine
} from '../../src/core/sqlite-db';
import type {
  WasmDatabaseInstance,
  WasmEngineModule
} from '../../src/core/engine/wasm/WasmDatabaseEngine';
import {
  MAX_PAGED_OVERLAY_RUN_BYTES,
  type PagedFileIdentity,
  type PagedWritableOverlaySnapshot,
  type RawPagedWritableOverlay
} from '../../src/core/paged-writable-overlay';
import { NO_FILE_SYMLINKS } from './helpers/symlinks';
import { withoutChild } from './helpers/save-child';
import { renumberedOnRename, seenEverywhere } from './helpers/renumbered-on-rename';
import { writeDatabase } from './helpers/rollback-journal';
import { clearEntries, entriesForOther, madeAsBefore, NO_REAL_ENTRIES, nothingReadsEntries, onDiskImage, onMadeBare, OTHER_ACCOUNT, shareWithOther } from './helpers/access-entries';
import { othersCanRenameIn } from '../../src/folderAccess';
import { helperProcess, stagedSnapshotAccess } from '../../src/insideDirectory';
import { helperAsInTheExtension } from './helpers/helper-process';
import { firstStepLocks, leftoverSweeps } from '../../src/atomicDatabaseWrite';
import { accessEntryTools, directoryReads, entriesUnknown, entryPrograms, macStoredListTools, volumeKinds, type AccessEntryFile } from '../../src/posixAccessEntries';
import { runtimeWriteLock } from '../../src/runtimeWriteLock';

// These tests are not about access-control entries, except the one that says so: no program is
// started for the others, so that what a save logs does not depend on which programs a machine has.
accessEntryTools.use = null;
// Where a test here turns the system's programs on, macOS uses `ls` and `chmod`, as where there is
// no Ruby: what they leave out is what these tests hold. One test below asks for the stored list.
accessEntryTools.storedLists = false;

// The tracked runtime; assets/sqlite3.wasm is a build output the native CI lane lacks.
const wasmBinary = new Uint8Array(
  fs.readFileSync(path.resolve(process.cwd(), 'vendor/sql.js/sql-wasm.wasm'))
).buffer;

let SqlJsModule: WasmEngineModule;
let fixtureDir: string;

/** Whether a file this process makes has a change time past its birth time as soon as it is made (macOS marks some processes' files). */
function filesMadeHereAreMarked(): boolean {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'made-here-'));
  try {
    const fd = fs.openSync(path.join(directory, 'made'), 'wx');
    try {
      const made = fs.fstatSync(fd, { bigint: true });
      return made.ctimeNs !== made.birthtimeNs;
    } finally {
      fs.closeSync(fd);
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

before(async () => {
  SqlJsModule = await (initSqlJs as any)({ wasmBinary }) as WasmEngineModule;
  const tmpRoot = path.join(process.cwd(), '.tmp');
  fs.mkdirSync(tmpRoot, { recursive: true });
  fixtureDir = fs.mkdtempSync(path.join(tmpRoot, 'paged-writable-save-'));
});

after(() => {
  if (fixtureDir) fs.rmSync(fixtureDir, { recursive: true, force: true });
});

/** A save's answer without the identity of the file it left, which the tests that need it read. */
function reopenOf(result: { requiresReopen: boolean }): { requiresReopen: boolean } {
  return { requiresReopen: result.requiresReopen };
}

function identityFromPath(filePath: string): PagedFileIdentity {
  const stats = fs.statSync(filePath, { bigint: true });
  return {
    dev: stats.dev,
    ino: stats.ino,
    size: stats.size,
    mtimeNs: stats.mtimeNs,
    mode: stats.mode
  };
}

function snapshotFor(
  basePath: string,
  options: Partial<PagedWritableOverlaySnapshot> = {}
): PagedWritableOverlaySnapshot {
  const chunkSize = options.chunkSize ?? 4;
  const data = options.runs?.[0]?.data ?? new Uint8Array([9, 8, 7, 6]).buffer;
  const runs = options.runs ?? [{ startChunkIndex: 0, data }];
  return {
    chunkSize,
    logicalSize: options.logicalSize ?? Number(identityFromPath(basePath).size),
    baseLimit: options.baseLimit ?? Number(identityFromPath(basePath).size),
    dirtyBytes: options.dirtyBytes ?? runs.reduce((sum, run) => sum + run.data.byteLength, 0),
    baseIdentity: options.baseIdentity ?? identityFromPath(basePath),
    runs
  };
}

function fakePagedInstance(
  expected: Uint8Array,
  rawOverlay: RawPagedWritableOverlay
): WasmDatabaseInstance {
  return {
    exec: () => [],
    prepare: () => { throw new Error('not used'); },
    iterateStatements: () => [],
    progress_handler: () => {},
    interrupt: () => {},
    getRowsModified: () => 0,
    export: () => expected.slice(),
    exportPagedWritableOverlay: () => rawOverlay,
    close: () => {}
  } as WasmDatabaseInstance;
}

/** Whether an open is the first one of `file`: a save opens its base before it looks at anything else by that name. */
function firstOpenOf(file: string): (opened: fs.PathLike) => boolean {
  let opens = 0;
  return opened => String(opened) === file && ++opens === 1;
}

function capabilityWithOpen(
  open: typeof fs.promises.open,
  overrides: Partial<typeof fs.promises> = {},
  syncOverrides: Partial<typeof fs> = {}
): typeof fs {
  const promises = Object.assign(Object.create(fs.promises), overrides, { open });
  return new Proxy(fs, {
    get(target, property) {
      if (property === 'promises') return promises;
      if (Object.prototype.hasOwnProperty.call(syncOverrides, property)) {
        return Reflect.get(syncOverrides, property, syncOverrides);
      }
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    }
  });
}

/**
 * The file system with the top bit set in every file ID. An NTFS file ID has
 * it once the file's record has been reused 32,768 times, and Node reports
 * the ID as a signed 64-bit integer, so such a file's `ino` is negative.
 */
function capabilityWithHighFileIds(): typeof fs {
  const high = <T>(stats: T): T => {
    if (typeof (stats as { ino?: unknown } | undefined)?.ino !== 'bigint') return stats;
    return new Proxy(stats as object, {
      get(target, property) {
        if (property === 'ino') return BigInt.asIntN(64, (target as { ino: bigint }).ino | (1n << 63n));
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      }
    }) as T;
  };
  const open = async (...args: Parameters<typeof fs.promises.open>) => {
    const handle = await fs.promises.open(...args);
    return new Proxy(handle, {
      get(target, property) {
        if (property === 'stat') return async (...statArgs: any[]) => high(await (target.stat as any)(...statArgs));
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      }
    });
  };
  return capabilityWithOpen(open as typeof fs.promises.open, {
    stat: (async (...args: any[]) => high(await (fs.promises.stat as any)(...args))) as typeof fs.promises.stat,
    lstat: (async (...args: any[]) => high(await (fs.promises.lstat as any)(...args))) as typeof fs.promises.lstat
  }, {
    statSync: ((...args: any[]) => high((fs.statSync as any)(...args))) as typeof fs.statSync,
    lstatSync: ((...args: any[]) => high((fs.lstatSync as any)(...args))) as typeof fs.lstatSync,
    fstatSync: ((...args: any[]) => high((fs.fstatSync as any)(...args))) as typeof fs.fstatSync
  });
}

function proxyHandleRead(
  handle: Awaited<ReturnType<typeof fs.promises.open>>,
  read: (...args: any[]) => Promise<any>
): Awaited<ReturnType<typeof fs.promises.open>> {
  return new Proxy(handle, {
    get(target, property) {
      if (property === 'read') return read;
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    }
  });
}

function bundledNativeBinary(): string | undefined {
  let directory: string | undefined;
  if (process.platform === 'darwin') {
    directory = process.arch === 'arm64' ? 'aarch64-macos' : 'x86_64-macos';
  } else if (process.platform === 'linux') {
    directory = process.arch === 'arm64' ? 'aarch64-linux-gnu' : 'x86_64-linux-gnu';
  } else if (process.platform === 'win32' && process.arch === 'x64') {
    directory = 'x86_64-windows';
  }
  if (!directory) return undefined;
  const binary = path.resolve(
    process.cwd(),
    'natives',
    directory,
    process.platform === 'win32' ? 'tjs.exe' : 'tjs'
  );
  return fs.existsSync(binary) ? binary : undefined;
}

/** A program written for one test: it records how it was started, and the folder at descriptor 3, and answers `stdout`. */
function fakeProgram(name: string, stdout: string, status = 0): { program: string; calls: () => Array<{ args: string[]; dev?: string; ino?: string }> } {
  const program = path.join(fixtureDir, name);
  const record = `${program}.calls`;
  fs.writeFileSync(program, [
    `#!${process.execPath}`,
    "const fs = require('fs');",
    'let held = {};',
    'try { const found = fs.fstatSync(3, { bigint: true }); held = { dev: String(found.dev), ino: String(found.ino) }; } catch {}',
    `fs.appendFileSync(${JSON.stringify(record)}, JSON.stringify({ args: process.argv.slice(2), ...held }) + '\\n');`,
    `process.stdout.write(${JSON.stringify(stdout)});`,
    `process.exitCode = ${status};`
  ].join('\n'), { mode: 0o755 });
  return {
    program,
    calls: () => fs.existsSync(record) ? fs.readFileSync(record, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : []
  };
}

/** File-mechanics fixtures below are intentionally not valid SQLite images. */
const acquireFixtureWriteLock = () => ({ release() {} });

/** The values a save's helper process is given on its input (`insideDirectory.ts`). */
const helperValues = (options: unknown): string[] => JSON.parse(String((options as { input?: unknown } | undefined)?.input ?? '[]')) as string[];

// Measured on Windows: chmod to 0o640 and to 0o600 both leave 0o666, and only
// a mode without the owner write bit changes anything (0o444).
const NO_POSIX_MODES = 'Windows has no owner, group and other modes: chmod there only sets or clears read-only';

describe('paged writable host save', () => {
  it('refuses insufficient adjacent-temp space before creating the temp file', async () => {
    const basePath = path.join(fixtureDir, 'free-space-base.db');
    const targetPath = path.join(fixtureDir, 'free-space-target.db');
    fs.writeFileSync(basePath, Buffer.alloc(64, 3));
    let temporaryCreates = 0;
    const open = async (...args: Parameters<typeof fs.promises.open>) => {
      if (args[1] === 'wx') temporaryCreates++;
      return fs.promises.open(...args);
    };
    const capability = capabilityWithOpen(open as typeof fs.promises.open, {
      statfs: (async () => ({
        type: 0n,
        bsize: 4096n,
        frsize: 4096n,
        blocks: 0n,
        bfree: 0n,
        bavail: 0n,
        files: 0n,
        ffree: 0n
      })) as unknown as typeof fs.promises.statfs
    });

    await assert.rejects(
      writePagedWritableOverlayToFile(
        capability,
        basePath,
        targetPath,
        snapshotFor(basePath)
      ),
      /atomic paged save needs approximately 4096 bytes.*only 0 bytes.*available/i
    );

    assert.strictEqual(temporaryCreates, 0);
    assert.strictEqual(fs.existsSync(targetPath), false);
  });

  it('says which file a rename left, as Windows numbers it on FAT and exFAT, and saves again over it', async () => {
    for (const volume of ['keeps numbers', 'renumbers a renamed file'] as const) {
      const basePath = path.join(fixtureDir, `renumbered-${volume === 'keeps numbers' ? 'kept' : 'moved'}.db`);
      fs.rmSync(basePath, { force: true });
      const made = new DatabaseSync(basePath);
      made.exec('PRAGMA page_size = 4096; CREATE TABLE t(x); INSERT INTO t VALUES (1);');
      made.close();
      const files = volume === 'keeps numbers' ? fs : renumberedOnRename();
      // Into the unused middle of page 2, which a lock does not read.
      const at = (4096 + 2000) / 4;
      // The file as the next open reads it, through the same volume.
      const opened = (): PagedFileIdentity => {
        const stats = files.statSync(basePath, { bigint: true });
        return { dev: stats.dev, ino: stats.ino, size: stats.size, mtimeNs: stats.mtimeNs, mode: stats.mode };
      };
      // The runtime and a save's child are other processes, which see the volume's own numbers
      // and not this model's: the lock is taken in this process, which sees the model also where
      // it reads the file through Node's fs rather than the fs given to the save.
      const binary = runtimeWriteLock.binary;
      if (files !== fs) runtimeWriteLock.binary = null;
      const here = <T>(run: () => Promise<T>): Promise<T> => (files === fs ? run() : withoutChild(() => seenEverywhere(files, run)));
      let first: Awaited<ReturnType<typeof writePagedWritableOverlayToFile>>;
      let there: fs.BigIntStats;
      let second: unknown;
      try {
        first = await here(() => writePagedWritableOverlayToFile(files, basePath, basePath, snapshotFor(basePath, {
          baseIdentity: opened(), runs: [{ startChunkIndex: at, data: new Uint8Array([9, 8, 7, 6]).buffer }]
        })));
        there = files.statSync(basePath, { bigint: true });
        second = await here(() => writePagedWritableOverlayToFile(files, basePath, basePath, snapshotFor(basePath, {
          baseIdentity: opened(), runs: [{ startChunkIndex: at, data: new Uint8Array([1, 2, 3, 4]).buffer }]
        }))).then(() => undefined, (error: unknown) => error);
      } finally {
        runtimeWriteLock.binary = binary;
      }
      assert.strictEqual(second, undefined, `${volume}: ${String(second)}`);
      assert.deepStrictEqual({ dev: first.installed?.dev, ino: first.installed?.ino }, { dev: there.dev, ino: there.ino }, volume);
      assert.deepStrictEqual([...fs.readFileSync(basePath).subarray(at * 4, at * 4 + 4)], [1, 2, 3, 4], volume);
    }
  });

  it('stream-assembles a real VACUUM shrink byte-identically to explicit serialization', async () => {
    const basePath = path.join(fixtureDir, 'vacuum-base.db');
    const targetPath = path.join(fixtureDir, 'vacuum-save-as.db');
    const db = new (SqlJsModule.Database as any)();
    db.run('CREATE TABLE items (id INTEGER PRIMARY KEY, payload BLOB)');
    const insert = db.prepare('INSERT INTO items VALUES (?, ?)');
    for (let index = 1; index <= 1200; index++) {
      insert.run([index, new Uint8Array(2048).fill(index & 0xff)]);
    }
    insert.free();
    const original = db.export();
    db.close();
    fs.writeFileSync(basePath, Buffer.from(original));
    fs.chmodSync(basePath, 0o640);

    const opened = await createDatabaseEngine({
      content: null,
      filePath: basePath,
      maxSize: 0,
      pagedOpenThresholdBytes: 4096,
      allowPagedFallback: true,
      readOnlyMode: false
    });
    assert.strictEqual(opened.storage, 'paged');
    const engine = opened.operations as WasmDatabaseEngine;
    try {
      await engine.executeQuery('DELETE FROM items WHERE id > 5');
      await engine.executeQuery('VACUUM');
      const expected = await engine.serializeDatabase();
      const snapshot = engine.exportPagedWritableOverlay();
      assert.ok(snapshot.logicalSize < original.byteLength, 'VACUUM fixture must shrink');
      assert.strictEqual(snapshot.logicalSize, expected.byteLength);

      // A new target under the common umask, which takes nothing from 0640.
      const previous = process.platform === 'win32' ? undefined : process.umask(0o022);
      let result: Awaited<ReturnType<typeof writePagedWritableOverlayToFile>>;
      try {
        result = await writePagedWritableOverlayToFile(
          fs,
          basePath,
          targetPath,
          snapshot
        );
      } finally {
        if (previous !== undefined) process.umask(previous);
      }

      assert.deepStrictEqual(reopenOf(result), { requiresReopen: false });
      assert.deepStrictEqual(fs.readFileSync(targetPath), Buffer.from(expected));
      assert.deepStrictEqual(fs.readFileSync(basePath), Buffer.from(original));
      if (process.platform !== 'win32') {
        assert.strictEqual(fs.statSync(targetPath).mode & 0o777, 0o640);
      }
    } finally {
      engine.shutdown();
    }
  });

  it('reproduces sparse growth and baseLimit bytes from serializeDatabase', async () => {
    const basePath = path.join(fixtureDir, 'growth-base.db');
    const targetPath = path.join(fixtureDir, 'growth-target.db');
    const base = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    fs.writeFileSync(basePath, base);
    const expected = new Uint8Array([
      20, 21, 22, 23,
      5, 6, 7, 8,
      9, 10, 11, 12,
      0, 0, 0, 0,
      30, 31, 32, 33,
      0, 0, 0, 0
    ]);
    const rawOverlay: RawPagedWritableOverlay = {
      chunkSize: 4,
      logicalSize: 24,
      baseLimit: 12,
      chunks: [
        { index: 0, data: new Uint8Array([20, 21, 22, 23]) },
        { index: 4, data: new Uint8Array([30, 31, 32, 33]) }
      ]
    };
    const engine = new WasmDatabaseEngine(
      fakePagedInstance(expected, rawOverlay),
      5000,
      false,
      undefined,
      {},
      {
        writable: true,
        fileSizeBytes: base.byteLength,
        exactCountMaxFileBytes: 0,
        baseIdentity: identityFromPath(basePath)
      }
    );
    try {
      const serialized = await engine.serializeDatabase();
      const snapshot = engine.exportPagedWritableOverlay();

      await writePagedWritableOverlayToFile(fs, basePath, targetPath, snapshot);

      assert.deepStrictEqual(fs.readFileSync(targetPath), Buffer.from(serialized));
      assert.deepStrictEqual(serialized, expected);
    } finally {
      engine.shutdown();
    }
  });

  it('rejects malformed host-wire snapshots before creating a replacement', async () => {
    const basePath = path.join(fixtureDir, 'validation-base.db');
    const targetPath = path.join(fixtureDir, 'validation-target.db');
    fs.writeFileSync(basePath, Buffer.alloc(16, 1));
    const valid = snapshotFor(basePath, { logicalSize: 16, baseLimit: 16 });
    const cases: Array<[string, unknown, RegExp]> = [
      ['non-bigint identity', {
        ...valid,
        baseIdentity: { ...valid.baseIdentity, ino: 2 }
      }, /baseIdentity\.ino.*bigint/i],
      ['zero chunk size', { ...valid, chunkSize: 0 }, /chunkSize.*positive safe integer/i],
      ['fractional logical size', { ...valid, logicalSize: 1.5 }, /logicalSize.*non-negative safe integer/i],
      ['base limit past original size', { ...valid, baseLimit: 17 }, /baseLimit.*original base size/i],
      ['empty run', {
        ...valid,
        runs: [{ startChunkIndex: 0, data: new ArrayBuffer(0) }],
        dirtyBytes: 0
      }, /run.*byteLength.*positive/i],
      ['misaligned run', {
        ...valid,
        runs: [{ startChunkIndex: 0, data: new ArrayBuffer(3) }],
        dirtyBytes: 3
      }, /multiple of chunkSize/i],
      ['oversized run', {
        ...valid,
        runs: [{
          startChunkIndex: 0,
          data: new ArrayBuffer(MAX_PAGED_OVERLAY_RUN_BYTES + 4)
        }],
        dirtyBytes: MAX_PAGED_OVERLAY_RUN_BYTES + 4
      }, /8 MiB/i],
      ['unsafe run start', {
        ...valid,
        runs: [{ startChunkIndex: Number.MAX_SAFE_INTEGER, data: new ArrayBuffer(4) }]
      }, /run.*start.*safe integer/i],
      ['overlapping runs', {
        ...valid,
        runs: [
          { startChunkIndex: 0, data: new ArrayBuffer(8) },
          { startChunkIndex: 1, data: new ArrayBuffer(4) }
        ],
        dirtyBytes: 12
      }, /sorted and non-overlapping/i],
      ['dirty byte mismatch', { ...valid, dirtyBytes: 5 }, /dirtyBytes.*sum/i]
    ];

    for (const [name, snapshot, expected] of cases) {
      await assert.rejects(
        writePagedWritableOverlayToFile(
          fs,
          basePath,
          targetPath,
          snapshot as PagedWritableOverlaySnapshot
        ),
        expected,
        name
      );
      assert.strictEqual(fs.existsSync(targetPath), false, name);
    }
  });

  it('fails on a short base read below baseLimit and removes its temp', async () => {
    const basePath = path.join(fixtureDir, 'short-read-base.db');
    const targetPath = path.join(fixtureDir, 'short-read-target.db');
    fs.writeFileSync(basePath, Buffer.alloc(32, 4));
    let readCalls = 0;
    const isBase = firstOpenOf(basePath);
    const open = async (...args: Parameters<typeof fs.promises.open>) => {
      const handle = await fs.promises.open(...args);
      if (!isBase(args[0])) return handle;
      const realRead = handle.read.bind(handle);
      return proxyHandleRead(handle, async (
        buffer: Uint8Array,
        offset: number,
        length: number,
        position: number
      ) => {
        readCalls++;
        if (readCalls > 1) return { bytesRead: 0, buffer };
        return realRead(buffer, offset, 1, position);
      });
    };

    await assert.rejects(
      writePagedWritableOverlayToFile(
        capabilityWithOpen(open as typeof fs.promises.open),
        basePath,
        targetPath,
        snapshotFor(basePath, { runs: [], dirtyBytes: 0 })
      ),
      /short read.*baseLimit/i
    );
    assert.ok(readCalls >= 2, 'the writer must loop a partial read before rejecting no progress');
    assert.strictEqual(fs.existsSync(targetPath), false);
    assert.ok(!fs.readdirSync(fixtureDir).some(name => name.includes('short-read-target.db.sqlite-explorer')));
  });

  it('cancels after one bounded reconstruction chunk and leaves the active base untouched', async () => {
    const basePath = path.join(fixtureDir, 'cancelled-active-base.db');
    const original = Buffer.alloc(3 * 1024 * 1024, 0x5a);
    fs.writeFileSync(basePath, original);
    const beforeInode = fs.statSync(basePath, { bigint: true }).ino;
    const controller = new AbortController();
    const cancellation = new Error('cancelled paged reconstruction');
    let sourceReadCalls = 0;
    let writeLockCalls = 0;
    const isBase = firstOpenOf(basePath);
    const open = async (...args: Parameters<typeof fs.promises.open>) => {
      const handle = await fs.promises.open(...args);
      if (!isBase(args[0])) return handle;
      const realRead = handle.read.bind(handle);
      return proxyHandleRead(handle, async (...readArgs: any[]) => {
        const result = await realRead(...readArgs);
        sourceReadCalls++;
        if (sourceReadCalls === 1) controller.abort(cancellation);
        return result;
      });
    };

    let caught: unknown;
    await writePagedWritableOverlayToFile(
      capabilityWithOpen(open as typeof fs.promises.open),
      basePath,
      basePath,
      snapshotFor(basePath, { runs: [], dirtyBytes: 0 }),
      undefined,
      () => {
        writeLockCalls++;
        return { release() {} };
      },
      controller.signal
    ).catch(error => { caught = error; });

    assert.strictEqual(caught, cancellation);
    assert.strictEqual(sourceReadCalls, 1, 'cancellation must stop before a second 1 MiB read');
    assert.strictEqual(writeLockCalls, 0, 'a cancelled reconstruction must not enter commit');
    assert.strictEqual(fs.statSync(basePath, { bigint: true }).ino, beforeInode);
    assert.deepStrictEqual(fs.readFileSync(basePath), original);
    assert.ok(!fs.readdirSync(fixtureDir).some(name => (
      name.includes('cancelled-active-base.db.sqlite-explorer')
    )));
  });

  it('saves a database whose file ID has its top bit set', async () => {
    const basePath = path.join(fixtureDir, 'high-file-id.db');
    fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
    const capability = capabilityWithHighFileIds();
    const stats = capability.statSync(basePath, { bigint: true });
    assert.ok(stats.ino < 0n);

    const result = await writePagedWritableOverlayToFile(
      capability,
      basePath,
      basePath,
      snapshotFor(basePath, {
        baseIdentity: { dev: stats.dev, ino: stats.ino, size: stats.size, mtimeNs: stats.mtimeNs, mode: stats.mode }
      }),
      undefined,
      acquireFixtureWriteLock
    );

    assert.deepStrictEqual(reopenOf(result), { requiresReopen: true });
    assert.deepStrictEqual(fs.readFileSync(basePath), Buffer.from([9, 8, 7, 6, 5, 6, 7, 8]));
  });

  it('replaces the active base atomically and requires reopen', async () => {
    const basePath = path.join(fixtureDir, 'active-base.db');
    fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
    const beforeIno = fs.statSync(basePath, { bigint: true }).ino;

    const result = await writePagedWritableOverlayToFile(
      fs,
      basePath,
      basePath,
      snapshotFor(basePath),
      undefined,
      acquireFixtureWriteLock
    );

    assert.deepStrictEqual(reopenOf(result), { requiresReopen: true });
    assert.notStrictEqual(fs.statSync(basePath, { bigint: true }).ino, beforeIno);
    assert.deepStrictEqual(fs.readFileSync(basePath), Buffer.from([9, 8, 7, 6, 5, 6, 7, 8]));
  });

  it('follows a target symlink to the active base and leaves the symlink in place', { skip: NO_FILE_SYMLINKS }, async () => {
    const basePath = path.join(fixtureDir, 'symlink-base.db');
    const targetPath = path.join(fixtureDir, 'symlink-target.db');
    fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
    fs.symlinkSync(basePath, targetPath);

    const result = await writePagedWritableOverlayToFile(
      fs,
      basePath,
      targetPath,
      snapshotFor(basePath),
      undefined,
      acquireFixtureWriteLock
    );

    assert.deepStrictEqual(reopenOf(result), { requiresReopen: true });
    assert.strictEqual(fs.lstatSync(targetPath).isSymbolicLink(), true);
    assert.deepStrictEqual(fs.readFileSync(basePath), Buffer.from([9, 8, 7, 6, 5, 6, 7, 8]));
  });

  it('replaces only a distinct hard-link target and does not require reopen', async () => {
    const basePath = path.join(fixtureDir, 'hard-link-base.db');
    const targetPath = path.join(fixtureDir, 'hard-link-target.db');
    const original = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    fs.writeFileSync(basePath, original);
    fs.linkSync(basePath, targetPath);

    const result = await writePagedWritableOverlayToFile(
      fs,
      basePath,
      targetPath,
      snapshotFor(basePath)
    );

    assert.deepStrictEqual(reopenOf(result), { requiresReopen: false });
    assert.deepStrictEqual(fs.readFileSync(basePath), Buffer.from(original));
    assert.deepStrictEqual(fs.readFileSync(targetPath), Buffer.from([9, 8, 7, 6, 5, 6, 7, 8]));
    assert.notStrictEqual(
      fs.statSync(basePath, { bigint: true }).ino,
      fs.statSync(targetPath, { bigint: true }).ino
    );
  });

  /**
   * `fs` whose copy reports when it is given its owner and its mode: `step` runs before and after
   * each of the two, with the copy's path and descriptor.
   */
  const watchingCopy = (step: (name: string, copyPath: string, fd: number) => void): typeof fs => new Proxy(fs, {
    get(real, key) {
      if (key !== 'promises') return Reflect.get(real, key);
      return new Proxy(real.promises, {
        get(promises, name) {
          if (name !== 'open') return Reflect.get(promises, name);
          return async (file: fs.PathLike, ...rest: unknown[]) => {
            const handle = await (promises.open as (...given: unknown[]) => Promise<fs.promises.FileHandle>)(file, ...rest);
            if (!/\.sqlite-explorer-[^/\\]*\.tmp$/.test(String(file))) return handle;
            return new Proxy(handle, {
              get(given, property) {
                const value = Reflect.get(given, property);
                if (typeof value !== 'function') return value;
                if (property !== 'chown' && property !== 'chmod') return value.bind(given);
                return async (...args: unknown[]) => {
                  step(`before ${property}`, String(file), given.fd);
                  const answer = await (value as (...all: unknown[]) => Promise<void>).apply(given, args);
                  step(`after ${property}`, String(file), given.fd);
                  return answer;
                };
              }
            });
          };
        }
      });
    }
  });

  it('gives its copy the old file\'s owner first, then its entries, then its mode', async (t) => {
    if (process.platform === 'win32') {
      t.skip('a copy is given no owner on Windows');
      return;
    }
    // The copy is in the destination's own folder: the order of its owner, its entries and its mode.
    const basePath = path.join(fixtureDir, 'order-base.db');
    fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), { mode: 0o640 });
    const events: string[] = [];
    const before = accessEntryTools.use;
    t.after(() => { accessEntryTools.use = before; });
    accessEntryTools.use = {
      readsByDescriptor: true,
      read: (files) => {
        events.push('entries');
        return files.map(() => ['user::rw-', 'group::r--', 'other::---']);
      },
      write: () => true
    };

    await writePagedWritableOverlayToFile(
      watchingCopy((name) => { if (name.startsWith('after')) events.push(name.slice('after '.length)); }),
      basePath, basePath, snapshotFor(basePath), undefined, acquireFixtureWriteLock
    );

    // On macOS whether the old file's list refuses its removal and what the folder hands down are read
    // before the copy is made, and the copy's entries are looked at once more before anything is written to it.
    assert.deepStrictEqual(events, [...(process.platform === 'darwin' ? ['entries', 'entries', 'entries'] : []), 'chown', 'entries', 'chmod']);
    assert.strictEqual(fs.statSync(basePath).mode & 0o777, 0o640);
  });

  it('keeps its copy within the permissions of the file it replaces at every step (Linux)', { skip: process.platform !== 'linux' ? 'a listing carries the mode on Linux only' : NO_REAL_ENTRIES }, async (t) => {
    const before = accessEntryTools.use;
    accessEntryTools.use = undefined;
    t.after(() => { accessEntryTools.use = before; });
    const uid = process.getuid!();
    const ownGroup = process.getgid!();
    // A folder that hands its group down makes the copy with a group the old file does not have.
    const secondGroup = process.getgroups!().find((group) => group !== ownGroup);
    if (secondGroup === undefined) t.diagnostic('this account has one group: the cases with a copy made for another group were not run');
    type Listed = { gid: number; entries: Map<string, number> };
    const rights = (text: string): number => (text[0] === 'r' ? 4 : 0) | (text[1] === 'w' ? 2 : 0) | (text[2] === 'x' ? 1 : 0);
    const listed = (file: string, gid: number): Listed => {
      // A path through this process's descriptors is another process's own under `self`.
      const reached = file.replace(/^\/proc\/self\//, `/proc/${process.pid}/`);
      const printed = spawnSync('/usr/bin/getfacl', ['-c', '-p', '-n', '-E', '--', reached], { encoding: 'utf8' });
      assert.strictEqual(printed.status, 0, printed.stderr);
      const entries = new Map<string, number>();
      for (const line of printed.stdout.split('\n')) {
        const [kind, who, granted] = line.split(':');
        if (granted !== undefined) entries.set(`${kind}:${who}`, rights(granted));
      }
      return { gid, entries };
    };
    /** What an account that is not the owner may do: one an entry names, a member of one group, or anyone else. */
    const allowed = (file: Listed, account: { user?: number; group?: number }): number => {
      const mask = file.entries.get('mask:') ?? 7;
      const named = account.user === undefined ? undefined : file.entries.get(`user:${account.user}`);
      if (named !== undefined) return named & mask;
      if (account.group !== undefined) {
        const classes = [file.gid === account.group ? file.entries.get('group:') : undefined, file.entries.get(`group:${account.group}`)]
          .filter((granted): granted is number => granted !== undefined);
        if (classes.length > 0) return classes.reduce((all, granted) => all | granted, 0) & mask;
      }
      return file.entries.get('other:') ?? 0;
    };
    const accounts = [{ user: 65534 }, { group: ownGroup }, ...(secondGroup === undefined ? [] : [{ group: secondGroup }]), {}];

    for (const own of [false, true]) {
      for (const handsDown of [false, true]) {
        for (const otherGroup of secondGroup === undefined ? [false] : [false, true]) {
          const about = `the old file ${own ? 'has an entry of its own' : 'has its mode only'}, the folder ${handsDown ? 'hands an entry down' : 'hands nothing down'}, the copy is made with ${otherGroup ? 'another group' : "the old file's group"}`;
          const folder = fs.mkdtempSync(path.join(fixtureDir, 'steps-'));
          const basePath = path.join(folder, 'base.db');
          fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
          if (otherGroup) {
            fs.chownSync(folder, uid, secondGroup!);
            fs.chmodSync(folder, 0o2770);
          }
          fs.chownSync(basePath, uid, ownGroup);
          fs.chmodSync(basePath, 0o640);
          // Checked: on a filesystem that keeps no entries these would be cases of a mode only.
          if (own) assert.strictEqual(spawnSync('/usr/bin/setfacl', ['-m', 'u:65534:r--', basePath]).status, 0, about);
          if (handsDown) assert.strictEqual(spawnSync('/usr/bin/setfacl', ['-d', '-m', 'u:65534:r-x', folder]).status, 0, about);
          const old = listed(basePath, ownGroup);
          assert.strictEqual(old.entries.has('user:65534'), own, about);
          const wider: string[] = [];
          const steps: string[] = [];

          await writePagedWritableOverlayToFile(watchingCopy((name, copyPath, fd) => {
            steps.push(name);
            const now = listed(copyPath, fs.fstatSync(fd).gid);
            for (const account of accounts) {
              const more = allowed(now, account) & ~allowed(old, account);
              if (more !== 0) wider.push(`${name}: ${JSON.stringify(account)} is allowed ${more} more than by the old file`);
            }
          }), basePath, basePath, snapshotFor(basePath), undefined, acquireFixtureWriteLock);

          assert.deepStrictEqual(steps, ['before chown', 'after chown', 'before chmod', 'after chmod'], about);
          assert.deepStrictEqual(wider, [], about);
          const now = listed(basePath, fs.statSync(basePath).gid);
          assert.deepStrictEqual([now.gid, [...now.entries]], [old.gid, [...old.entries]], about);
          assert.deepStrictEqual(fs.readFileSync(basePath), Buffer.from([9, 8, 7, 6, 5, 6, 7, 8]), about);
        }
      }
    }
  });

  it('replaces a file in a folder that hands down an entry refusing every account a file\'s removal (macOS)', { skip: process.platform !== 'darwin' && 'entries that refuse are a macOS kind' }, async (t) => {
    const before = accessEntryTools.use;
    accessEntryTools.use = undefined;
    t.after(() => { accessEntryTools.use = before; });
    // The file was there before the folder handed the entry down, so it has none. The copy is made
    // in that folder and has the entry: kept, it would stop the rename, for the copy's owner too.
    // That happened in the folder every account can write, where entries are not copied; in the
    // other one the old file's list, which is empty, always replaced the copy's.
    for (const [name, mode] of [['refusing-open', 0o777], ['refusing-mine', 0o755]] as const) {
      const folder = fs.mkdtempSync(path.join(fixtureDir, `${name}-`));
      t.after(() => { spawnSync('/bin/chmod', ['-R', '-N', folder]); });
      fs.chmodSync(folder, mode);
      const basePath = path.join(folder, 'base.db');
      fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), { mode: 0o644 });
      assert.strictEqual(spawnSync('/bin/chmod', ['+a', 'group:everyone deny delete,file_inherit', folder]).status, 0);
      const log: string[] = [];

      await writePagedWritableOverlayToFile(fs, basePath, basePath, snapshotFor(basePath), (_level, message) => { log.push(message); }, acquireFixtureWriteLock);

      assert.deepStrictEqual(fs.readFileSync(basePath), Buffer.from([9, 8, 7, 6, 5, 6, 7, 8]), name);
      assert.deepStrictEqual(fs.readdirSync(folder), ['base.db'], name);
      assert.deepStrictEqual(spawnSync('/bin/ls', ['-lde', basePath], { encoding: 'utf8' }).stdout.split('\n').slice(1).filter((line) => line !== ''), [], name);
      assert.deepStrictEqual(log.filter((message) => /access-control/i.test(message)), [], name);
    }
  });

  it('gives its copy the stored list of the file it replaces, in a folder every account can write (macOS)', { skip: process.platform !== 'darwin' && 'the stored list is read through descriptors on macOS only' }, async (t) => {
    const before = accessEntryTools.use;
    accessEntryTools.use = undefined;
    accessEntryTools.storedLists = undefined;
    t.after(() => { accessEntryTools.use = before; accessEntryTools.storedLists = false; });
    const folder = fs.mkdtempSync(path.join(fixtureDir, 'stored-list-'));
    t.after(() => { spawnSync('/bin/chmod', ['-R', '-N', folder]); });
    fs.chmodSync(folder, 0o777);
    const basePath = path.join(folder, 'base.db');
    fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), { mode: 0o644 });
    // An entry that is only to be handed down and a right without a word: `ls` shows neither on a file.
    assert.strictEqual(spawnSync('/bin/chmod', ['+a', 'user:daemon allow read,write,file_inherit,directory_inherit,only_inherit', basePath]).status, 0);
    assert.strictEqual(spawnSync('/bin/chmod', ['+a', 'user:nobody deny delete_child', basePath]).status, 0);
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
    const was = stored(basePath);
    assert.strictEqual(was.length, 2);
    const log: string[] = [];

    await writePagedWritableOverlayToFile(fs, basePath, basePath, snapshotFor(basePath), (_level, message) => { log.push(message); }, acquireFixtureWriteLock);

    assert.deepStrictEqual(fs.readFileSync(basePath), Buffer.from([9, 8, 7, 6, 5, 6, 7, 8]));
    assert.deepStrictEqual(fs.readdirSync(folder), ['base.db']);
    assert.deepStrictEqual(stored(basePath), was);
    assert.deepStrictEqual(log.filter((message) => /access-control/i.test(message)), []);
  });

  it('removes an entry its folder hands its copy whose rights are not printed (macOS)', { skip: process.platform !== 'darwin' && 'rights that are not printed are a macOS kind' }, async (t) => {
    const before = accessEntryTools.use;
    accessEntryTools.use = undefined;
    t.after(() => { accessEntryTools.use = before; });
    // The file was there before its folder handed anything down, so it has no entry. The copy is
    // made in that folder and is handed a right `ls` has no word for on a file. Such rights can be
    // ones the system goes by, so the copy must not keep an entry the old file did not have.
    for (const kind of ['allow', 'deny']) {
      const folder = fs.mkdtempSync(path.join(fixtureDir, `unprinted-${kind}-`));
      t.after(() => { spawnSync('/bin/chmod', ['-R', '-N', folder]); });
      const basePath = path.join(folder, 'base.db');
      fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), { mode: 0o600 });
      assert.strictEqual(spawnSync('/bin/chmod', ['+a', `user:nobody ${kind} delete_child,file_inherit`, folder]).status, 0);
      const listed = (file: string): string[] => spawnSync('/bin/ls', ['-lde', file], { encoding: 'utf8' }).stdout.split('\n').slice(1).filter((line) => line !== '')
        .map((line) => line.replace(/^ \d+: /, '').trimEnd());
      // What a file made there now is handed.
      const probe = path.join(folder, 'probe');
      fs.writeFileSync(probe, '');
      assert.deepStrictEqual(listed(probe), [`user:nobody inherited ${kind}`], kind);
      fs.rmSync(probe);
      const log: string[] = [];

      await writePagedWritableOverlayToFile(fs, basePath, basePath, snapshotFor(basePath), (_level, message) => { log.push(message); }, acquireFixtureWriteLock);

      assert.deepStrictEqual(fs.readFileSync(basePath), Buffer.from([9, 8, 7, 6, 5, 6, 7, 8]), kind);
      assert.deepStrictEqual(listed(basePath), [], kind);
      assert.deepStrictEqual(log.filter((message) => /access-control/i.test(message)), [], kind);
    }
  });

  /**
   * `fs` whose copy reports, at the first write to each file opened as one, the entries that file
   * has for the other account and where it is.
   */
  const firstWritesSeen = (seen: Array<{ copy: string; entries: string[] }>): typeof fs => new Proxy(fs, {
    get(real, key) {
      if (key !== 'promises') return Reflect.get(real, key);
      return new Proxy(real.promises, {
        get(promises, name) {
          if (name !== 'open') return Reflect.get(promises, name);
          return async (file: fs.PathLike, ...rest: unknown[]) => {
            const handle = await (promises.open as (...given: unknown[]) => Promise<fs.promises.FileHandle>)(file, ...rest);
            if (!/\.sqlite-explorer-[^/\\]*\.tmp$/.test(String(file))) return handle;
            let written = false;
            return new Proxy(handle, {
              get(given, property) {
                const value = Reflect.get(given, property);
                if (typeof value !== 'function') return value;
                if (property !== 'write') return value.bind(given);
                return async (...args: unknown[]) => {
                  if (!written) seen.push({ copy: String(file), entries: entriesForOther(String(file)) });
                  written = true;
                  return (value as (...all: unknown[]) => Promise<unknown>).apply(given, args);
                };
              }
            });
          };
        }
      });
    }
  });

  // A folder that hands down an entry the file it replaces does not have: the copy is made where
  // nothing is handed down. With an entry that lets the account read, the copy is made by name;
  // with one that lets it add files as well, by the helper process.
  for (const changes of [false, true]) {
    for (const stored of [true, false]) {
      const about = `${changes ? 'made by the helper process' : 'made by name'}, ${stored ? 'stored lists' : '\`ls\` and \`chmod\`'}`;
      it(`writes only into a copy that has no entry its folder hands down that the file it replaces does not have (macOS, ${about})`, { skip: process.platform !== 'darwin' && 'a mode does not hold such an entry back on macOS only' }, async (t) => {
        const before = accessEntryTools.use;
        accessEntryTools.use = undefined;
        accessEntryTools.storedLists = stored ? undefined : false;
        t.after(() => { accessEntryTools.use = before; accessEntryTools.storedLists = false; });
        const folder = fs.realpathSync(fs.mkdtempSync(path.join(fixtureDir, 'handed-')));
        t.after(() => { spawnSync('/bin/chmod', ['-R', '-N', folder]); });
        const basePath = path.join(folder, 'base.db');
        fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), { mode: 0o600 });
        // Put on the folder after the file was made there: the file has no entry.
        assert.strictEqual(spawnSync('/bin/chmod', ['+a', `user:${OTHER_ACCOUNT} allow ${changes ? 'read,write' : 'read'},file_inherit,directory_inherit`, folder]).status, 0);
        assert.deepStrictEqual(entriesForOther(basePath), []);
        assert.strictEqual(othersCanRenameIn(fs, folder) !== undefined, changes);
        const seen: Array<{ copy: string; entries: string[] }> = [];
        const log: string[] = [];

        await writePagedWritableOverlayToFile(firstWritesSeen(seen), basePath, basePath, snapshotFor(basePath), (_level, message) => { log.push(message); }, acquireFixtureWriteLock);

        assert.strictEqual(seen.length, 1);
        assert.deepStrictEqual(seen[0].entries, [], 'the copy has no entry for the account when the first byte is written');
        assert.notStrictEqual(path.dirname(seen[0].copy), folder);
        assert.strictEqual(path.dirname(path.dirname(seen[0].copy)), folder);
        assert.deepStrictEqual(fs.readFileSync(basePath), Buffer.from([9, 8, 7, 6, 5, 6, 7, 8]));
        assert.deepStrictEqual(entriesForOther(basePath), []);
        assert.deepStrictEqual(fs.readdirSync(folder), ['base.db']);
        assert.deepStrictEqual(log, []);
      });
    }
  }

  it('puts aside a copy whose folder also hands down an entry refusing its removal (macOS)', { skip: process.platform !== 'darwin' && 'entries that refuse are a macOS kind' }, async (t) => {
    const before = accessEntryTools.use;
    accessEntryTools.use = undefined;
    accessEntryTools.storedLists = undefined;
    t.after(() => { accessEntryTools.use = before; accessEntryTools.storedLists = false; });
    const folder = fs.realpathSync(fs.mkdtempSync(path.join(fixtureDir, 'handed-refusing-')));
    t.after(() => { spawnSync('/bin/chmod', ['-R', '-N', folder]); });
    const basePath = path.join(folder, 'base.db');
    fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), { mode: 0o600 });
    assert.strictEqual(spawnSync('/bin/chmod', ['+a', 'group:everyone deny delete,file_inherit', folder]).status, 0);
    assert.strictEqual(spawnSync('/bin/chmod', ['+a', `user:${OTHER_ACCOUNT} allow read,file_inherit,directory_inherit`, folder]).status, 0);
    const seen: Array<{ copy: string; entries: string[] }> = [];

    await writePagedWritableOverlayToFile(firstWritesSeen(seen), basePath, basePath, snapshotFor(basePath), undefined, acquireFixtureWriteLock);

    assert.deepStrictEqual(seen.map(({ copy, entries }) => [path.dirname(path.dirname(copy)), entries]), [[folder, [] as string[]]]);
    assert.deepStrictEqual(fs.readFileSync(basePath), Buffer.from([9, 8, 7, 6, 5, 6, 7, 8]));
    assert.deepStrictEqual(fs.readdirSync(folder), ['base.db']);
  });

  // The copy's stored list, and where it is, when its first byte is written.
  const firstListsSeen = (seen: Array<{ copy: string; entries: string[] | undefined }>): typeof fs => new Proxy(fs, {
    get(real, key) {
      if (key !== 'promises') return Reflect.get(real, key);
      return new Proxy(real.promises, {
        get(promises, name) {
          if (name !== 'open') return Reflect.get(promises, name);
          return async (file: fs.PathLike, ...rest: unknown[]) => {
            const handle = await (promises.open as (...given: unknown[]) => Promise<fs.promises.FileHandle>)(file, ...rest);
            if (!/\.sqlite-explorer-[^/\\]*\.tmp$/.test(String(file))) return handle;
            let written = false;
            return new Proxy(handle, {
              get(given, property) {
                const value = Reflect.get(given, property);
                if (typeof value !== 'function') return value;
                if (property !== 'write') return value.bind(given);
                return async (...args: unknown[]) => {
                  if (!written) seen.push({ copy: String(file), entries: macStoredListTools!.read([{ fd: given.fd, path: '' }])?.[0] });
                  written = true;
                  return (value as (...all: unknown[]) => Promise<unknown>).apply(given, args);
                };
              }
            });
          };
        }
      });
    }
  });
  const storedList = (file: string): string[] | undefined => {
    const fd = fs.openSync(file, 'r');
    try {
      return macStoredListTools!.read([{ fd, path: '' }])?.[0];
    } finally {
      fs.closeSync(fd);
    }
  };

  it('makes its copy where nothing is handed down when an entry for the file\'s group would name another group on the copy (macOS)', { skip: process.platform !== 'darwin' && 'stored lists are read on macOS' }, async (t) => {
    const before = accessEntryTools.use;
    accessEntryTools.use = undefined;
    accessEntryTools.storedLists = undefined;
    t.after(() => { accessEntryTools.use = before; accessEntryTools.storedLists = false; });
    // As stored: an entry for the file's group that allows read and write, handed to files and
    // folders, and the same entry as a file made in the folder has it.
    const toGroup = 'abcdefabcdefabcdefabcdef000000106100000006000000';
    const onFile = 'abcdefabcdefabcdefabcdef000000101100000006000000';
    for (const otherGroup of [false, true]) {
      const folder = fs.realpathSync(fs.mkdtempSync(path.join(fixtureDir, 'group-')));
      t.after(() => { spawnSync('/bin/chmod', ['-R', '-N', folder]); });
      fs.chownSync(folder, process.getuid!(), 20);
      const basePath = path.join(folder, 'base.db');
      fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), { mode: 0o600 });
      // The old file has the list a file made there has; the control keeps the folder's group, the
      // other arm has another group, as when the database's group was changed later.
      if (otherGroup) fs.chownSync(basePath, process.getuid!(), 12);
      for (const [file, entries] of [[folder, [toGroup]], [basePath, [onFile]]] as const) {
        const fd = fs.openSync(file, 'r');
        try {
          assert.strictEqual(macStoredListTools!.write(fd, [...entries]), true);
        } finally {
          fs.closeSync(fd);
        }
      }
      const seen: Array<{ copy: string; entries: string[] | undefined }> = [];
      const log: string[] = [];

      await writePagedWritableOverlayToFile(firstListsSeen(seen), basePath, basePath, snapshotFor(basePath), (_level, message) => { log.push(message); }, acquireFixtureWriteLock);

      const what = otherGroup ? 'another group' : 'the folder\'s group';
      assert.strictEqual(seen.length, 1, what);
      if (otherGroup) {
        assert.deepStrictEqual(seen[0].entries, [], what);
        assert.strictEqual(path.dirname(path.dirname(seen[0].copy)), folder, what);
      } else {
        assert.deepStrictEqual(seen[0].entries, [onFile], what);
        assert.strictEqual(path.dirname(seen[0].copy), folder, what);
      }
      assert.deepStrictEqual(fs.readFileSync(basePath), Buffer.from([9, 8, 7, 6, 5, 6, 7, 8]), what);
      assert.deepStrictEqual(storedList(basePath), [onFile], what);
      assert.strictEqual(fs.statSync(basePath).gid, otherGroup ? 12 : 20, what);
      assert.deepStrictEqual(fs.readdirSync(folder), ['base.db'], what);
      assert.deepStrictEqual(log, [], what);
    }
  });

  it('makes its copy in a directory of its own where another account may change the folder\'s list, and in the folder when it cannot make one (macOS)', { skip: process.platform !== 'darwin' && 'stored lists are read on macOS' }, async (t) => {
    const before = accessEntryTools.use;
    accessEntryTools.use = undefined;
    accessEntryTools.storedLists = undefined;
    t.after(() => { accessEntryTools.use = before; accessEntryTools.storedLists = false; });
    for (const [kind, entries] of [
      ['an entry that lets an account list it', [`user:${OTHER_ACCOUNT} allow list`]],
      ['an entry that lets an account change its list', [`user:${OTHER_ACCOUNT} allow writesecurity`]],
      ['such an entry, and no directory of its own', [`user:${OTHER_ACCOUNT} allow writesecurity`, `user:${os.userInfo().username} deny add_subdirectory`]]
    ] as const) {
      const folder = fs.realpathSync(fs.mkdtempSync(path.join(fixtureDir, 'changeable-')));
      t.after(() => { spawnSync('/bin/chmod', ['-R', '-N', folder]); });
      const basePath = path.join(folder, 'base.db');
      fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), { mode: 0o600 });
      for (const entry of entries) assert.strictEqual(spawnSync('/bin/chmod', ['+a', entry, folder]).status, 0);
      const seen: Array<{ copy: string; entries: string[] | undefined }> = [];
      const log: string[] = [];

      const saving = writePagedWritableOverlayToFile(firstListsSeen(seen), basePath, basePath, snapshotFor(basePath), (_level, message) => { log.push(message); }, acquireFixtureWriteLock);

      // Where it cannot make a directory of its own, the copy stays in the folder, as before.
      await saving;
      assert.strictEqual(seen.length, 1, kind);
      assert.deepStrictEqual(seen[0].entries, [], kind);
      if (kind === 'an entry that lets an account change its list') assert.strictEqual(path.dirname(path.dirname(seen[0].copy)), folder, kind);
      else assert.strictEqual(path.dirname(seen[0].copy), folder, kind);
      assert.deepStrictEqual(fs.readFileSync(basePath), Buffer.from([9, 8, 7, 6, 5, 6, 7, 8]), kind);
      assert.deepStrictEqual(storedList(basePath), [], kind);
      assert.deepStrictEqual(fs.readdirSync(folder), ['base.db'], kind);
      assert.deepStrictEqual(log, [], kind);
    }
  });

  it('writes nothing into a copy left in the folder whose list is not the one it was made with (macOS)', { skip: process.platform !== 'darwin' && 'stored lists are read on macOS' }, async (t) => {
    const before = accessEntryTools.use;
    accessEntryTools.use = undefined;
    accessEntryTools.storedLists = undefined;
    t.after(() => { accessEntryTools.use = before; accessEntryTools.storedLists = false; });
    // Where no program makes a copy with nothing the folder hands down: the first copy stays in the folder.
    madeAsBefore(t);
    for (const [kind, changed, handedDown] of [
      ['nothing changed', false, false],
      ['an entry handed down when it was made', false, true],
      ['its list changed as it was made', 'before the helper looked', false],
      ['an entry added to its list as it was made, and kept', 'kept before the helper looked', false],
      ['its list changed after it was made', 'when made', false],
      ['an entry handed down, its list changed after it was made', 'when made', true],
      ['an entry handed down, its list changed later', 'later', true]
    ] as const) {
      const folder = fs.realpathSync(fs.mkdtempSync(path.join(fixtureDir, 'changed-')));
      t.after(() => { spawnSync('/bin/chmod', ['-R', '-N', folder]); });
      const basePath = path.join(folder, 'base.db');
      fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), { mode: 0o600 });
      // Another account may change the folder's list, and this one cannot make a directory there: the copy stays in the folder.
      assert.strictEqual(spawnSync('/bin/chmod', ['+a', `user:${OTHER_ACCOUNT} allow writesecurity`, folder]).status, 0);
      assert.strictEqual(spawnSync('/bin/chmod', ['+a', `user:${os.userInfo().username} deny add_subdirectory`, folder]).status, 0);
      if (handedDown) assert.strictEqual(spawnSync('/bin/chmod', ['+a', `user:${OTHER_ACCOUNT} deny read,file_inherit`, folder]).status, 0);
      // Modelled with this account: an entry added to the copy's list and taken off again.
      const copies: string[] = [];
      const change = (copy: string): void => {
        // An entry that lets no one in more stays (`letsInMoreThan` would refuse one that does, before this rule).
        if (changed === 'kept before the helper looked') {
          assert.strictEqual(spawnSync('/bin/chmod', ['+a', `user:${OTHER_ACCOUNT} deny write`, copy]).status, 0);
          return;
        }
        assert.strictEqual(spawnSync('/bin/chmod', ['+a', `user:${OTHER_ACCOUNT} allow read`, copy]).status, 0);
        assert.strictEqual(spawnSync('/bin/chmod', ['-a', `user:${OTHER_ACCOUNT} allow read`, copy]).status, 0);
      };
      let looked = false;
      // The helper process's answer as for a file whose list changed as it was made.
      const spawn = childProcess.spawnSync;
      const spawns = t.mock.method(childProcess, 'spawnSync', ((command: string, args: string[], ...rest: unknown[]) => {
        const result = (spawn as (...given: unknown[]) => ReturnType<typeof childProcess.spawnSync>)(command, args, ...rest);
        const values = command === process.execPath ? helperValues(rest[0]) : [];
        const copy = /\.sqlite-explorer-[^/\\]*\.tmp$/.test(values[4] ?? '') ? path.join(values[0], values[4]) : undefined;
        if ((changed === 'before the helper looked' || changed === 'kept before the helper looked') && copy !== undefined && /^\d+:\d+:\d+$/.test(String(result.stdout))) {
          change(copy);
          result.stdout = String(result.stdout).replace(/\d+$/, String(fs.statSync(copy, { bigint: true }).ctimeNs));
        }
        return result;
      }) as typeof childProcess.spawnSync);
      const read = macStoredListTools!.read.bind(macStoredListTools);
      const reads = t.mock.method(macStoredListTools!, 'read', (listed: AccessEntryFile[]) => {
        if (changed === 'later' && !looked && listed.some((each) => copies.includes(each.path))) {
          looked = true;
          change(copies[0]);
        }
        return read(listed);
      });
      const files = new Proxy(fs, {
        get(real, key) {
          if (key !== 'promises') return Reflect.get(real, key);
          return new Proxy(real.promises, {
            get(promises, name) {
              if (name !== 'open') return Reflect.get(promises, name);
              return async (file: fs.PathLike, ...rest: unknown[]) => {
                const handle = await (promises.open as (...given: unknown[]) => Promise<fs.promises.FileHandle>)(file, ...rest);
                if (/\.sqlite-explorer-[^/\\]*\.tmp$/.test(String(file))) {
                  copies.push(String(file));
                  if (changed === 'when made') change(String(file));
                }
                return handle;
              };
            }
          });
        }
      });
      const log: string[] = [];

      const saving = writePagedWritableOverlayToFile(files, basePath, basePath, snapshotFor(basePath), (_level, message) => { log.push(message); }, acquireFixtureWriteLock);

      // Where this process's new files are marked as they are made, the copy's
      // change time does not tell when it was made, and the save goes by its
      // list: a copy whose list is the one its folder hands down is written.
      if (changed && !(changed === 'before the helper looked' && filesMadeHereAreMarked())) {
        await assert.rejects(saving, /could not make its copy without the access-control entries its folder hands down\. The file was not changed\./, kind);
        assert.deepStrictEqual(fs.readFileSync(basePath), Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]), kind);
      } else {
        await saving;
        assert.deepStrictEqual(fs.readFileSync(basePath), Buffer.from([9, 8, 7, 6, 5, 6, 7, 8]), kind);
        assert.deepStrictEqual(log, [], kind);
      }
      reads.mock.restore();
      spawns.mock.restore();
      assert.strictEqual(looked, changed === 'later', kind);
      assert.deepStrictEqual(copies.map((copy) => path.dirname(copy)), [folder], kind);
      assert.deepStrictEqual(fs.readdirSync(folder), ['base.db'], kind);
    }
  });

  it('does not write a copy left in the folder on a volume of another kind, and saves as before elsewhere there (macOS)', { skip: process.platform !== 'darwin' && 'stored lists are read on macOS' }, async (t) => {
    const before = accessEntryTools.use;
    accessEntryTools.use = undefined;
    accessEntryTools.storedLists = undefined;
    t.after(() => { accessEntryTools.use = before; accessEntryTools.storedLists = false; });
    const missing: string[] = [];
    for (const [kind, owners] of [['HFS+J', true], ['MS-DOS FAT32', undefined]] as const) {
      const made = await onDiskImage(kind, owners, async (root) => {
        // Where the copy is left in the folder: made with nothing the folder hands down, or, where no program makes it so, as before.
        for (const [leftInFolder, asBefore] of kind === 'HFS+J' ? [[false, false], [true, false], [true, true]] : [[false, false]]) {
          const what = `${kind}${leftInFolder ? `, a copy left in the folder${asBefore ? ', made as before' : ''}` : ''}`;
          const pinned = asBefore ? madeAsBefore(t) : undefined;
          const folder = fs.mkdtempSync(path.join(root, 'folder-'));
          const basePath = path.join(folder, 'base.db');
          fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), { mode: 0o600 });
          if (kind === 'HFS+J') {
            // Another account may change the folder's list; and, where the copy is left in the folder, this one cannot make a directory there.
            assert.strictEqual(spawnSync('/bin/chmod', ['+a', `user:${OTHER_ACCOUNT} allow writesecurity`, folder]).status, 0, what);
            if (leftInFolder) assert.strictEqual(spawnSync('/bin/chmod', ['+a', `user:${os.userInfo().username} deny add_subdirectory`, folder]).status, 0, what);
          }
          const log: string[] = [];

          const saving = writePagedWritableOverlayToFile(fs, basePath, basePath, snapshotFor(basePath), (_level, message) => { log.push(message); }, acquireFixtureWriteLock)
            .finally(() => pinned?.mock.restore());

          if (asBefore) {
            await assert.rejects(saving, /could not make its copy without the access-control entries its folder hands down\. The file was not changed\./, what);
            assert.deepStrictEqual(fs.readFileSync(basePath), Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]), what);
          } else {
            await saving;
            assert.deepStrictEqual(fs.readFileSync(basePath), Buffer.from([9, 8, 7, 6, 5, 6, 7, 8]), what);
            assert.deepStrictEqual(log, [], what);
          }
          // FAT keeps a file's extended attributes in a file of its own, '._' and its name
          // (macOS gives one to each file a marked process makes, this test's own included).
          assert.deepStrictEqual(fs.readdirSync(folder).filter((name) => name !== '._base.db'), ['base.db'], what);
        }
      });
      if (!made) missing.push(kind);
    }
    if (missing.length === 2) t.skip('hdiutil could not make or attach a disk image');
    else if (missing.length > 0) t.diagnostic(`hdiutil could not make or attach: ${missing.join(', ')}`);
  });

  it('does not write a copy left in the folder on a local HFS+ volume whatever other volumes are mounted at (macOS)', { skip: process.platform !== 'darwin' && 'stored lists are read on macOS' }, async (t) => {
    const before = accessEntryTools.use;
    accessEntryTools.use = undefined;
    accessEntryTools.storedLists = undefined;
    t.after(() => { accessEntryTools.use = before; accessEntryTools.storedLists = false; });
    // The kind of the volume as the first copy's own look reads it: where no program makes a copy with nothing the folder hands down.
    madeAsBefore(t);
    const made = await onDiskImage('HFS+J', true, async (root) => {
      const place = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-explorer-mounts-')));
      try {
        // Another volume mounted at a point whose name holds unusual characters, and so does a line
        // of its own in what `mount` prints.
        for (const [index, at] of ['x on <folder>', 'y\nz on <folder> (smbfs, nodev)\nw'].entries()) {
          const folder = fs.mkdtempSync(path.join(root, 'folder-'));
          const basePath = path.join(folder, 'base.db');
          fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), { mode: 0o600 });
          // Another account may change the folder's list, and this one cannot make a directory there: the copy stays in the folder.
          assert.strictEqual(spawnSync('/bin/chmod', ['+a', `user:${OTHER_ACCOUNT} allow writesecurity`, folder]).status, 0, at);
          assert.strictEqual(spawnSync('/bin/chmod', ['+a', `user:${os.userInfo().username} deny add_subdirectory`, folder]).status, 0, at);
          const real = fs.realpathSync.native(folder);
          const mounted = await onDiskImage('MS-DOS FAT32', undefined, async () => {
            assert.ok(execFileSync('/sbin/mount', { encoding: 'utf8' }).includes(` on ${real} (`), at);
            const log: string[] = [];

            const saving = writePagedWritableOverlayToFile(fs, basePath, basePath, snapshotFor(basePath), (_level, message) => { log.push(message); }, acquireFixtureWriteLock);

            await assert.rejects(saving, /could not make its copy without the access-control entries its folder hands down\. The file was not changed\./, at);
            assert.deepStrictEqual(fs.readFileSync(basePath), Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]), at);
            assert.deepStrictEqual(log, [], at);
            assert.deepStrictEqual(fs.readdirSync(folder), ['base.db'], at);
          }, path.join(place, String(index), at.replace('<folder>', real)));
          if (!mounted) t.diagnostic(`hdiutil could not attach at ${JSON.stringify(at)}`);
        }
      } finally {
        fs.rmSync(place, { recursive: true, force: true });
      }
    });
    if (!made) t.skip('hdiutil could not make or attach a disk image');
  });

  it('writes a copy left in the folder as before on volumes of a known kind other than local APFS and HFS+, and says so (macOS)', { skip: process.platform !== 'darwin' && 'stored lists are read on macOS' }, async (t) => {
    const before = accessEntryTools.use;
    const kindOf = volumeKinds.of;
    accessEntryTools.use = undefined;
    accessEntryTools.storedLists = undefined;
    t.after(() => { accessEntryTools.use = before; accessEntryTools.storedLists = false; volumeKinds.of = kindOf; });
    // Modelled, but for the first: the kind of volume the folder is on. On local APFS and HFS+ volumes the copy is
    // made again with nothing the folder hands down; where no program makes it so, it is left as made.
    for (const asBefore of [false, true]) for (const [named, kind] of [
      ['APFS', 'as it is'],
      ['a network volume', { kind: 'smbfs', local: false }],
      ['a local volume of another kind', { kind: 'msdos', local: true }],
      ['a volume of a kind not known', undefined],
      ['HFS+, as named', { kind: 'hfs', local: true }]
    ] as const) {
      const what = `${named}${asBefore ? ', made as before' : ''}`;
      const pinned = asBefore ? madeAsBefore(t) : undefined;
      volumeKinds.of = kind === 'as it is' ? kindOf : () => kind;
      const folder = fs.realpathSync(fs.mkdtempSync(path.join(fixtureDir, 'kind-')));
      t.after(() => { spawnSync('/bin/chmod', ['-R', '-N', folder]); });
      const basePath = path.join(folder, 'base.db');
      fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), { mode: 0o600 });
      // Another account may change the folder's list, and this one cannot make a directory there: the copy stays in the folder.
      assert.strictEqual(spawnSync('/bin/chmod', ['+a', `user:${OTHER_ACCOUNT} allow writesecurity`, folder]).status, 0, what);
      assert.strictEqual(spawnSync('/bin/chmod', ['+a', `user:${os.userInfo().username} deny add_subdirectory`, folder]).status, 0, what);
      const log: string[] = [];

      const saving = writePagedWritableOverlayToFile(fs, basePath, basePath, snapshotFor(basePath), (_level, message) => { log.push(message); }, acquireFixtureWriteLock)
        .finally(() => pinned?.mock.restore());

      if (kind !== 'as it is' && (kind === undefined || (kind.kind === 'hfs' && asBefore))) {
        await assert.rejects(saving, /could not make its copy without the access-control entries its folder hands down\. The file was not changed\./, what);
        assert.deepStrictEqual(fs.readFileSync(basePath), Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]), what);
      } else {
        await saving;
        assert.deepStrictEqual(fs.readFileSync(basePath), Buffer.from([9, 8, 7, 6, 5, 6, 7, 8]), what);
        if (kind === 'as it is' || kind?.kind === 'hfs') {
          assert.deepStrictEqual(log, [], what);
        } else {
          assert.strictEqual(log.length, 1, what);
          assert.ok(log[0].includes(`'${folder}'`), what);
        }
      }
      assert.deepStrictEqual(fs.readdirSync(folder), ['base.db'], what);
    }
  });

  it('makes a directory of its own with nothing its folder hands down, also at its first look at it (macOS)', { skip: process.platform !== 'darwin' && 'stored lists are read on macOS' }, async (t) => {
    const before = accessEntryTools.use;
    accessEntryTools.use = undefined;
    accessEntryTools.storedLists = undefined;
    t.after(() => { accessEntryTools.use = before; accessEntryTools.storedLists = false; });
    const folder = fs.realpathSync(fs.mkdtempSync(path.join(fixtureDir, 'own-bare-')));
    t.after(() => { spawnSync('/bin/chmod', ['-R', '-N', folder]); });
    const basePath = path.join(folder, 'base.db');
    fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), { mode: 0o600 });
    // The folder hands down an entry the file does not have, which lets another account change a new directory's
    // list and take it: the copy is made in a directory of the save's own.
    assert.strictEqual(spawnSync('/bin/chmod', ['+a', `user:${OTHER_ACCOUNT} allow read,list,search,writesecurity,chown,file_inherit,directory_inherit`, folder]).status, 0);
    // Its list as the save first opens it.
    const seen: string[][] = [];
    const files = new Proxy(fs, {
      get(real, key) {
        if (key !== 'openSync') return Reflect.get(real, key);
        return (file: fs.PathLike, ...rest: unknown[]) => {
          const fd = (real.openSync as (...given: unknown[]) => number)(file, ...rest);
          if (seen.length === 0 && path.dirname(String(file)) === folder && /^\.base\.db\.sqlite-explorer-[^.]+$/.test(path.basename(String(file)))) {
            seen.push(macStoredListTools!.read([{ fd, path: '' }])?.[0] ?? ['no answer']);
          }
          return fd;
        };
      }
    });

    await writePagedWritableOverlayToFile(files, basePath, basePath, snapshotFor(basePath), undefined, acquireFixtureWriteLock);

    assert.deepStrictEqual(seen, [[]]);
    assert.deepStrictEqual(fs.readFileSync(basePath), Buffer.from([9, 8, 7, 6, 5, 6, 7, 8]));
    assert.deepStrictEqual(entriesForOther(basePath), []);
    assert.deepStrictEqual(fs.readdirSync(folder), ['base.db']);
  });

  it('writes its snapshot only into a copy that had nothing its folder hands down from its first moment, where that folder does not let it make a directory of its own (macOS)', { skip: process.platform !== 'darwin' && 'stored lists are read on macOS' }, async (t) => {
    const before = accessEntryTools.use;
    accessEntryTools.use = undefined;
    accessEntryTools.storedLists = undefined;
    t.after(() => { accessEntryTools.use = before; accessEntryTools.storedLists = false; });
    const folder = fs.realpathSync(fs.mkdtempSync(path.join(fixtureDir, 'bare-copy-')));
    t.after(() => { spawnSync('/bin/chmod', ['-R', '-N', folder]); });
    const basePath = path.join(folder, 'base.db');
    fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), { mode: 0o600 });
    // Another account may change the folder's list, and this one cannot make a directory there.
    assert.strictEqual(spawnSync('/bin/chmod', ['+a', `user:${OTHER_ACCOUNT} allow writesecurity`, folder]).status, 0);
    assert.strictEqual(spawnSync('/bin/chmod', ['+a', `user:${os.userInfo().username} deny add_subdirectory`, folder]).status, 0);
    // Modelled with this account: for a while, the
    // folder hands down an entry that lets that account read, then taken off again.
    const spawn = childProcess.spawnSync;
    let handed = 0;
    t.mock.method(childProcess, 'spawnSync', ((command: string, args: string[], ...rest: unknown[]) => {
      const values = command === process.execPath ? helperValues(rest[0]) : [];
      const first = handed === 0 && /\.sqlite-explorer-[^/\\]*\.tmp$/.test(values[4] ?? '');
      if (first) {
        handed++;
        assert.strictEqual(spawnSync('/bin/chmod', ['+a', `user:${OTHER_ACCOUNT} allow read,file_inherit`, folder]).status, 0);
      }
      try {
        return (spawn as (...given: unknown[]) => ReturnType<typeof childProcess.spawnSync>)(command, args, ...rest);
      } finally {
        if (first) assert.strictEqual(spawnSync('/bin/chmod', ['-a', `user:${OTHER_ACCOUNT} allow read,file_inherit`, folder]).status, 0);
      }
    }) as typeof childProcess.spawnSync);
    // The list of each copy as the save opens it.
    const opened: Array<{ ino: bigint; entries: string[] }> = [];
    const files = new Proxy(fs, {
      get(real, key) {
        if (key !== 'promises') return Reflect.get(real, key);
        return new Proxy(real.promises, {
          get(promises, name) {
            if (name !== 'open') return Reflect.get(promises, name);
            return async (file: fs.PathLike, ...rest: unknown[]) => {
              const handle = await (promises.open as (...given: unknown[]) => Promise<fs.promises.FileHandle>)(file, ...rest);
              if (/\.sqlite-explorer-[^/\\]*\.tmp$/.test(String(file))) {
                opened.push({ ino: fs.fstatSync(handle.fd, { bigint: true }).ino, entries: macStoredListTools!.read([{ fd: handle.fd, path: '' }])?.[0] ?? ['no answer'] });
              }
              return handle;
            };
          }
        });
      }
    });
    const log: string[] = [];

    const failure = await writePagedWritableOverlayToFile(files, basePath, basePath, snapshotFor(basePath), (_level, message) => { log.push(message); }, acquireFixtureWriteLock)
      .then(() => undefined, (error: unknown) => error);

    assert.strictEqual(failure, undefined, String(failure));
    assert.strictEqual(handed, 1);
    // The file now under the name had no entry when the save opened it to write.
    const written = fs.statSync(basePath, { bigint: true }).ino;
    assert.deepStrictEqual(opened.filter((each) => each.ino === written).map((each) => each.entries), [[]]);
    assert.deepStrictEqual(fs.readFileSync(basePath), Buffer.from([9, 8, 7, 6, 5, 6, 7, 8]));
    assert.deepStrictEqual(entriesForOther(basePath), []);
    assert.deepStrictEqual(log, []);
    assert.deepStrictEqual(fs.readdirSync(folder), ['base.db']);
  });

  it('writes nothing into another file at the name of its copy, where its folder does not let it make a directory of its own (macOS)', { skip: process.platform !== 'darwin' && 'stored lists are read on macOS' }, async (t) => {
    const before = accessEntryTools.use;
    accessEntryTools.use = undefined;
    accessEntryTools.storedLists = undefined;
    t.after(() => { accessEntryTools.use = before; accessEntryTools.storedLists = false; });
    const folder = fs.realpathSync(fs.mkdtempSync(path.join(fixtureDir, 'bare-copy-other-')));
    t.after(() => { spawnSync('/bin/chmod', ['-R', '-N', folder]); });
    const basePath = path.join(folder, 'base.db');
    fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), { mode: 0o600 });
    const otherPath = path.join(folder, 'other.db');
    fs.writeFileSync(otherPath, 'other bytes', { mode: 0o600 });
    // Another account may change the folder's list, and this one cannot make a directory there.
    assert.strictEqual(spawnSync('/bin/chmod', ['+a', `user:${OTHER_ACCOUNT} allow writesecurity`, folder]).status, 0);
    assert.strictEqual(spawnSync('/bin/chmod', ['+a', `user:${os.userInfo().username} deny add_subdirectory`, folder]).status, 0);
    // Another name of another file of this account's under the copy's name.
    let swapped = 0;
    onMadeBare(t, (name, kind) => {
      if (kind !== 'file') return;
      fs.unlinkSync(path.join(folder, name));
      fs.linkSync(otherPath, path.join(folder, name));
      swapped++;
    });

    const failure = await writePagedWritableOverlayToFile(fs, basePath, basePath, snapshotFor(basePath), undefined, acquireFixtureWriteLock)
      .then(() => undefined, (error: unknown) => error);

    assert.strictEqual(swapped, 1);
    assert.match(String((failure as Error | undefined)?.message), /changed on disk/);
    assert.deepStrictEqual(fs.readFileSync(basePath), Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]));
    assert.strictEqual(fs.readFileSync(otherPath, 'utf8'), 'other bytes');
  });

  it('keeps a directory of its own beside the file owner-only (macOS)', { skip: process.platform !== 'darwin' && 'stored lists are read on macOS' }, async (t) => {
    const before = accessEntryTools.use;
    accessEntryTools.use = undefined;
    accessEntryTools.storedLists = undefined;
    t.after(() => { accessEntryTools.use = before; accessEntryTools.storedLists = false; });
    for (const widened of [false, true]) {
      const folder = fs.realpathSync(fs.mkdtempSync(path.join(fixtureDir, 'own-mode-')));
      t.after(() => { spawnSync('/bin/chmod', ['-R', '-N', folder]); });
      const basePath = path.join(folder, 'base.db');
      fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), { mode: 0o600 });
      // Another account may change the folder's list: the copy is made in a directory of the save's own.
      assert.strictEqual(spawnSync('/bin/chmod', ['+a', `user:${OTHER_ACCOUNT} allow writesecurity`, folder]).status, 0);
      // Modelled with this account: the directory's mode set to 0777 once it is made,
      // where no program makes it with nothing the folder hands down.
      const pinned = widened ? madeAsBefore(t) : undefined;
      const modes: number[] = [];
      const files = new Proxy(fs, {
        get(real, key) {
          if (key === 'mkdtempSync') {
            return (prefix: string) => {
              const made = real.mkdtempSync(prefix);
              if (widened && path.dirname(made) === folder) real.chmodSync(made, 0o777);
              return made;
            };
          }
          if (key !== 'promises') return Reflect.get(real, key);
          return new Proxy(real.promises, {
            get(promises, name) {
              if (name !== 'open') return Reflect.get(promises, name);
              return async (file: fs.PathLike, ...rest: unknown[]) => {
                const handle = await (promises.open as (...given: unknown[]) => Promise<fs.promises.FileHandle>)(file, ...rest);
                if (/\.sqlite-explorer-[^/\\]*\.tmp$/.test(String(file)) && path.dirname(String(file)) !== folder) {
                  modes.push(fs.statSync(path.dirname(String(file))).mode & 0o777);
                }
                return handle;
              };
            }
          });
        }
      });

      await writePagedWritableOverlayToFile(files, basePath, basePath, snapshotFor(basePath), undefined, acquireFixtureWriteLock);
      pinned?.mock.restore();

      const what = widened ? 'its mode set to 0777' : 'its mode as made';
      assert.deepStrictEqual(fs.readFileSync(basePath), Buffer.from([9, 8, 7, 6, 5, 6, 7, 8]), what);
      assert.deepStrictEqual(modes, [0o700], what);
      assert.deepStrictEqual(fs.readdirSync(folder), ['base.db'], what);
    }
  });

  it('saves with a copy made with nothing its folder hands down where that folder does not let it make a directory of its own, and says what it could not do where no program makes one (macOS)', { skip: process.platform !== 'darwin' && 'a mode does not hold such an entry back on macOS only' }, async (t) => {
    const before = accessEntryTools.use;
    accessEntryTools.use = undefined;
    accessEntryTools.storedLists = undefined;
    t.after(() => { accessEntryTools.use = before; accessEntryTools.storedLists = false; });
    for (const [handsDown, refusing, asBefore] of [[false, false, false], [true, false, false], [true, true, false], [true, false, true], [true, true, true]]) {
      const about = `${handsDown ? 'an entry handed down' : 'nothing handed down'}${refusing ? ', one that refuses removal' : ''}${asBefore ? ', made as before' : ''}`;
      const pinned = asBefore ? madeAsBefore(t) : undefined;
      const folder = fs.realpathSync(fs.mkdtempSync(path.join(fixtureDir, 'no-folders-')));
      t.after(() => { spawnSync('/bin/chmod', ['-R', '-N', folder]); });
      const basePath = path.join(folder, 'base.db');
      fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), { mode: 0o600 });
      assert.strictEqual(spawnSync('/bin/chmod', ['+a', `user:${os.userInfo().username} deny add_subdirectory`, folder]).status, 0);
      if (handsDown) assert.strictEqual(spawnSync('/bin/chmod', ['+a', `user:${OTHER_ACCOUNT} allow read,file_inherit,directory_inherit`, folder]).status, 0);
      // Also one that refuses the removal of what is made there: the copy is still removed.
      if (refusing) assert.strictEqual(spawnSync('/bin/chmod', ['+a', 'group:everyone deny delete,file_inherit', folder]).status, 0);
      const saving = writePagedWritableOverlayToFile(fs, basePath, basePath, snapshotFor(basePath), undefined, acquireFixtureWriteLock)
        .finally(() => pinned?.mock.restore());

      if (!handsDown) {
        // The control: nothing handed down, so no directory is needed, and the save goes through as before.
        await saving;
        assert.deepStrictEqual(fs.readFileSync(basePath), Buffer.from([9, 8, 7, 6, 5, 6, 7, 8]), about);
      } else if (!asBefore) {
        // The copy had nothing the folder hands down from its first moment: the new file has the old one's list, none.
        await saving;
        assert.deepStrictEqual(fs.readFileSync(basePath), Buffer.from([9, 8, 7, 6, 5, 6, 7, 8]), about);
        assert.deepStrictEqual(entriesForOther(basePath), [], about);
        assert.strictEqual(fs.statSync(basePath).mode & 0o777, 0o600, about);
      } else {
        await assert.rejects(saving, (error: Error & { cause?: { cause?: { code?: string } } }) => {
          assert.match(error.message, /could not make its copy without the access-control entries its folder hands down\. The file was not changed\./, about);
          assert.strictEqual(error.cause?.cause?.code, 'EACCES', about);
          return true;
        });
        assert.deepStrictEqual(fs.readFileSync(basePath), Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]), about);
      }
      assert.deepStrictEqual(fs.readdirSync(folder), ['base.db'], about);
    }
  });

  it('makes its copy again under a name of its own, where its directory holds something once its entries are taken off (macOS)', { skip: process.platform !== 'darwin' && 'the copy is looked at on macOS only' }, async (t) => {
    const before = accessEntryTools.use;
    t.after(() => { accessEntryTools.use = before; });
    let helpers = 0;
    const start = childProcess.spawnSync;
    t.mock.method(childProcess, 'spawnSync', ((...args: unknown[]) => {
      if (args[0] === process.execPath) helpers++;
      return (start as (...given: unknown[]) => unknown)(...args);
    }) as typeof childProcess.spawnSync);
    // Programs that read through descriptors count every folder as one another account may change, so the
    // copy is made by the helper process; ones that read by name, given no entry on the folders, by name.
    for (const byDescriptor of [false, true]) {
      for (const occupied of [false, true]) {
        const about = `${byDescriptor ? 'by the helper process' : 'by name'}, ${occupied ? 'a file in it' : 'nothing in it'}`;
        const folder = fs.realpathSync(fs.mkdtempSync(path.join(fixtureDir, 'handed-occupied-')));
        const basePath = path.join(folder, 'base.db');
        fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), { mode: 0o600 });
        // Modelled as in the test above, and with a file in the directory under the name of the copy put aside,
        // at one of two points in the save.
        let directoryEntries = ['user:nobody inherited allow list,add_file'];
        let firstCopy: string | undefined;
        const putThere = (directory: string): void => {
          if (occupied && firstCopy !== undefined && directoryEntries.length > 0 && !fs.existsSync(path.join(directory, firstCopy))) {
            fs.writeFileSync(path.join(directory, firstCopy), 'theirs', { flag: 'wx' });
          }
        };
        accessEntryTools.use = {
          readsByDescriptor: byDescriptor,
          read: (files) => files.map((file) => {
            if (file.path === basePath) return [];
            if (fs.statSync(file.path).isDirectory()) {
              // The folders on the way have none; the save's own directory has one until it is taken off.
              if (path.dirname(file.path) !== folder) return [];
              putThere(file.path);
              return [...directoryEntries];
            }
            if (path.dirname(file.path) !== folder) return [];
            firstCopy = path.basename(file.path);
            return ['user:nobody inherited allow read'];
          }),
          write: (fd, entries) => {
            if (fs.fstatSync(fd).isDirectory()) {
              const own = fs.readdirSync(folder).filter((name) => /^\.base\.db\.sqlite-explorer-[^.]+$/.test(name));
              if (own.length === 1) putThere(path.join(folder, own[0]));
              directoryEntries = [...entries];
            }
            return true;
          }
        };
        const log: string[] = [];
        helpers = 0;

        await writePagedWritableOverlayToFile(fs, basePath, basePath, snapshotFor(basePath), (_level, message) => { log.push(message); }, acquireFixtureWriteLock);

        assert.deepStrictEqual(fs.readFileSync(basePath), Buffer.from([9, 8, 7, 6, 5, 6, 7, 8]), about);
        assert.strictEqual(helpers > 0, byDescriptor, about);
        if (!occupied) {
          assert.deepStrictEqual(fs.readdirSync(folder), ['base.db'], about);
          assert.deepStrictEqual(log, [], about);
        } else {
          // What was put there is left as it is, and so is the directory that holds it.
          const left = fs.readdirSync(folder).filter((name) => name !== 'base.db');
          assert.strictEqual(left.length, 1, about);
          assert.deepStrictEqual(fs.readdirSync(path.join(folder, left[0])), [firstCopy], about);
          assert.strictEqual(fs.readFileSync(path.join(folder, left[0], firstCopy!), 'utf8'), 'theirs', about);
          assert.deepStrictEqual(log, ['Paged save replaced the database, but its temporary directory could not be removed:'], about);
        }
      }
    }
  });

  it('makes its copy in a directory of its own where the folder hands down an entry the file it replaces does not have, whatever the copy\'s list is when it is read, and also when it cannot be read (macOS)', { skip: process.platform !== 'darwin' && 'the copy is looked at on macOS only' }, async (t) => {
    const before = accessEntryTools.use;
    t.after(() => { accessEntryTools.use = before; });
    // As the stored list reads them: an entry the folder hands to files and folders, and the same
    // entry as a file made there has it.
    const onFolder = 'ffffeeeeddddccccbbbbaaaafffffffe6100000016000000';
    const onFile = 'ffffeeeeddddccccbbbbaaaafffffffe1100000016000000';
    // Handed to files only, refusing an account the right to read a list.
    const refusing = 'abcdefabcdefabcdefabcdef000001f52201000000080000';
    const cases = [
      // The copy's list is empty when it is read.
      { about: 'the copy reads empty', folderHands: [onFolder], copyHas: [] as string[], oldHas: [] as string[], own: true },
      // And the folder's as well, once the copy is there.
      { about: 'the copy, then the folder, read empty', folderHands: [onFolder], copyHas: [], oldHas: [], own: true, folderChanges: true },
      // The controls.
      { about: 'the folder hands nothing down', folderHands: [], copyHas: [], oldHas: [], own: false },
      { about: 'the file has what the folder hands down', folderHands: [onFolder], copyHas: [onFile], oldHas: [onFile], own: false },
      { about: 'the copy has an entry the file does not', folderHands: [onFolder], copyHas: [onFile], oldHas: [], own: true },
      { about: 'the file has what the folder hands down, the copy reads empty', folderHands: [onFolder], copyHas: [], oldHas: [onFile], own: false },
      // The copy's list gives no answer (undefined).
      { about: 'the copy cannot be read', folderHands: [onFolder], copyHas: undefined, oldHas: [], own: true },
      { about: 'the folder also hands down an entry refusing to show the copy\'s list', folderHands: [refusing, onFolder], copyHas: undefined, oldHas: [], own: true },
      // The controls, as before.
      { about: 'the copy cannot be read, the folder hands nothing down', folderHands: [], copyHas: undefined, oldHas: [], own: false },
      { about: 'the copy cannot be read, the folder hands down only an entry that refuses', folderHands: [refusing], copyHas: undefined, oldHas: [], own: false },
      { about: 'the copy cannot be read, the file has what the folder hands down', folderHands: [onFolder], copyHas: undefined, oldHas: [onFile], own: false },
      // The file's list is compared in order: one that refuses the account first is not the list a copy gets.
      { about: 'the file refuses the account first, then has what the folder hands down; the copy reads empty', folderHands: [onFolder], copyHas: [], oldHas: ['ffffeeeeddddccccbbbbaaaafffffffe0200000016000000', onFile], own: true },
      { about: 'the file was made there, a refusing entry among what it was handed', folderHands: [refusing, onFolder], copyHas: ['abcdefabcdefabcdefabcdef000001f51200000000080000', onFile], oldHas: ['abcdefabcdefabcdefabcdef000001f51200000000080000', onFile], own: false },
      { about: 'the file\'s list cannot be read', folderHands: [onFolder], copyHas: [onFile], oldHas: undefined, own: false }
    ] as Array<{ about: string; folderHands: string[]; copyHas: string[] | undefined; oldHas: string[] | undefined; own: boolean; folderChanges?: boolean }>;
    for (const { about, folderHands, copyHas, oldHas, own, folderChanges } of cases) {
      const folder = fs.realpathSync(fs.mkdtempSync(path.join(fixtureDir, 'handed-gone-')));
      const basePath = path.join(folder, 'base.db');
      fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), { mode: 0o600 });
      let directoryEntries = folderHands.length > 0 ? ['ffffeeeeddddccccbbbbaaaafffffffe7100000016000000'] : [];
      // What the save gives a copy, by its inode.
      const given = new Map<number, string[]>();
      // Every list asked for at once, or no answer.
      accessEntryTools.use = {
        readsByDescriptor: true,
        read: (files) => {
          const lists = files.map((file) => readOne(file.path));
          return lists.every((list) => list !== undefined) ? lists as string[][] : undefined;
        },
        write: (fd, entries) => {
          if (fs.fstatSync(fd).isDirectory()) directoryEntries = [...entries];
          else given.set(fs.fstatSync(fd).ino, [...entries]);
          return true;
        }
      };
      function readOne(file: string): string[] | undefined {
        if (file === basePath) return oldHas && [...oldHas];
        if (file === folder) return folderChanges && fs.readdirSync(folder).some((name) => name.endsWith('.tmp')) ? [] : [...folderHands];
        const stats = fs.statSync(file);
        if (stats.isDirectory()) return path.dirname(file) === folder ? [...directoryEntries] : [];
        const list = given.get(stats.ino) ?? (path.dirname(file) === folder ? copyHas : []);
        return list && [...list];
      }
      const seen: Array<{ copy: string; entries: string[] }> = [];

      await writePagedWritableOverlayToFile(firstWritesSeen(seen), basePath, basePath, snapshotFor(basePath), undefined, acquireFixtureWriteLock);

      assert.deepStrictEqual(fs.readFileSync(basePath), Buffer.from([9, 8, 7, 6, 5, 6, 7, 8]), about);
      assert.strictEqual(seen.length, 1, about);
      assert.strictEqual(path.dirname(seen[0].copy) !== folder, own, about);
      assert.deepStrictEqual(fs.readdirSync(folder), ['base.db'], about);
    }
  });

  it('makes its copy in a directory of its own where the folder hands down an entry the file it replaces does not have, also where the lists differ at a later look (macOS)', { skip: process.platform !== 'darwin' && 'a mode does not hold such an entry back on macOS only' }, async (t) => {
    const before = accessEntryTools.use;
    accessEntryTools.use = undefined;
    accessEntryTools.storedLists = undefined;
    t.after(() => { accessEntryTools.use = before; accessEntryTools.storedLists = false; });
    for (const handsDown of [true, false]) {
      for (const emptied of ['nothing', 'the copy', 'the copy and the folder'] as const) {
        const about = `${handsDown ? 'an entry handed down' : 'nothing handed down'}, lists emptied: ${emptied}`;
        const folder = fs.realpathSync(fs.mkdtempSync(path.join(fixtureDir, 'handed-taken-off-')));
        t.after(() => { spawnSync('/bin/chmod', ['-R', '-N', folder]); });
        const basePath = path.join(folder, 'base.db');
        fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), { mode: 0o600 });
        if (handsDown) assert.strictEqual(spawnSync('/bin/chmod', ['+a', `user:${OTHER_ACCOUNT} allow read,write,writesecurity,file_inherit,directory_inherit`, folder]).status, 0);
        // Once the copy in the folder is open, the lists named are emptied.
        const held: number[] = [];
        const files = new Proxy(fs, {
          get(real, key) {
            if (key !== 'promises') return Reflect.get(real, key);
            return new Proxy(real.promises, {
              get(promises, name) {
                if (name !== 'open') return Reflect.get(promises, name);
                return async (file: fs.PathLike, ...rest: unknown[]) => {
                  const handle = await (promises.open as (...given: unknown[]) => Promise<fs.promises.FileHandle>)(file, ...rest);
                  if (path.dirname(String(file)) === folder && /\.sqlite-explorer-[^/]*\.tmp$/.test(String(file))) {
                    held.push(fs.openSync(String(file), 'r'));
                    if (emptied !== 'nothing') assert.strictEqual(spawnSync('/bin/chmod', ['-N', String(file)]).status, 0, about);
                    if (emptied === 'the copy and the folder') assert.strictEqual(spawnSync('/bin/chmod', ['-N', folder]).status, 0, about);
                  }
                  return handle;
                };
              }
            });
          }
        });

        await writePagedWritableOverlayToFile(files, basePath, basePath, snapshotFor(basePath), undefined, acquireFixtureWriteLock);

        assert.deepStrictEqual(fs.readFileSync(basePath), Buffer.from([9, 8, 7, 6, 5, 6, 7, 8]), about);
        assert.strictEqual(held.length, 1, about);
        const read = Buffer.alloc(16);
        const bytes = fs.readSync(held[0], read, 0, 16, 0);
        fs.closeSync(held[0]);
        // The copy made in the folder holds the saved bytes only where the folder hands nothing down.
        assert.deepStrictEqual(read.subarray(0, bytes), handsDown ? Buffer.alloc(0) : Buffer.from([9, 8, 7, 6, 5, 6, 7, 8]), about);
        assert.deepStrictEqual(fs.readdirSync(folder), ['base.db'], about);
      }
    }
  });

  it('makes its copy in a directory of its own where the folder hands down an entry the file it replaces does not have and one that keeps this account from reading a new file\'s list (macOS)', { skip: process.platform !== 'darwin' && 'a mode does not hold such an entry back on macOS only' }, async (t) => {
    const before = accessEntryTools.use;
    accessEntryTools.use = undefined;
    accessEntryTools.storedLists = undefined;
    t.after(() => { accessEntryTools.use = before; accessEntryTools.storedLists = false; });
    for (const handsDown of [true, false]) {
      const about = handsDown ? 'both entries handed down' : 'nothing handed down';
      const folder = fs.realpathSync(fs.mkdtempSync(path.join(fixtureDir, 'handed-unread-')));
      t.after(() => { spawnSync('/bin/chmod', ['-R', '-N', folder]); });
      const basePath = path.join(folder, 'base.db');
      fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), { mode: 0o600 });
      if (handsDown) {
        assert.strictEqual(spawnSync('/bin/chmod', ['+a', `user:${OTHER_ACCOUNT} allow read,write,writesecurity,file_inherit,only_inherit`, folder]).status, 0);
        assert.strictEqual(spawnSync('/bin/chmod', ['+a', `user:${os.userInfo().username} deny readsecurity,file_inherit,only_inherit`, folder]).status, 0);
      }
      const held: number[] = [];
      const files = new Proxy(fs, {
        get(real, key) {
          if (key !== 'promises') return Reflect.get(real, key);
          return new Proxy(real.promises, {
            get(promises, name) {
              if (name !== 'open') return Reflect.get(promises, name);
              return async (file: fs.PathLike, ...rest: unknown[]) => {
                const handle = await (promises.open as (...given: unknown[]) => Promise<fs.promises.FileHandle>)(file, ...rest);
                if (path.dirname(String(file)) === folder && /\.sqlite-explorer-[^/]*\.tmp$/.test(String(file))) held.push(fs.openSync(String(file), 'r'));
                return handle;
              };
            }
          });
        }
      });

      await writePagedWritableOverlayToFile(files, basePath, basePath, snapshotFor(basePath), undefined, acquireFixtureWriteLock);

      assert.deepStrictEqual(fs.readFileSync(basePath), Buffer.from([9, 8, 7, 6, 5, 6, 7, 8]), about);
      assert.strictEqual(held.length, 1, about);
      const read = Buffer.alloc(16);
      const bytes = fs.readSync(held[0], read, 0, 16, 0);
      fs.closeSync(held[0]);
      // The copy made in the folder holds the saved bytes only where the folder hands nothing down.
      assert.deepStrictEqual(read.subarray(0, bytes), handsDown ? Buffer.alloc(0) : Buffer.from([9, 8, 7, 6, 5, 6, 7, 8]), about);
      assert.deepStrictEqual(fs.readdirSync(folder), ['base.db'], about);
    }
  });

  it('ends a save onto a WAL database whose log\'s name leads to a pipe, atomic and paged (POSIX)', { skip: process.platform === 'win32' && 'POSIX' }, () => {
    const folder = fs.realpathSync(fs.mkdtempSync(path.join(fixtureDir, 'wal-pipe-')));
    const src = (name: string) => JSON.stringify(path.resolve(__dirname, '..', '..', name));
    // In a child with a bound, which takes the lock and makes the copy as this process does (helpers/lock-runtime, helpers/save-child).
    const script = path.join(folder, 'save.ts');
    fs.writeFileSync(script, [
      `import ${src('tests/unit/helpers/lock-runtime')};`,
      `import ${src('tests/unit/helpers/save-child')};`,
      `import fs from 'node:fs';`,
      `import { execFileSync } from 'node:child_process';`,
      `import { DatabaseSync } from 'node:sqlite';`,
      `import { writeDatabaseSnapshotAtomically } from ${src('src/atomicDatabaseWrite')};`,
      `import { writePagedWritableOverlayToFile } from ${src('src/pagedWritableSave')};`,
      `const folder = ${JSON.stringify(folder)};`,
      `const make = (file: string) => { const d = new DatabaseSync(file); d.exec("PRAGMA journal_mode = WAL; CREATE TABLE t(v); INSERT INTO t VALUES (1)"); d.close(); fs.rmSync(file + '-wal', { force: true }); fs.rmSync(file + '-shm', { force: true }); execFileSync('mkfifo', [file + '-wal']); };`,
      `const image = folder + '/image.db'; { const d = new DatabaseSync(image); d.exec("CREATE TABLE fresh(v)"); d.close(); }`,
      `const outcome = (p: Promise<unknown>) => p.then(() => 'saved', (e: Error) => 'refused: ' + e.message);`,
      `(async () => {`,
      `  make(folder + '/atomic.db');`,
      `  console.log('atomic ' + await outcome(writeDatabaseSnapshotAtomically(fs, undefined, folder + '/atomic.db', async (t: string, mode: number) => { fs.writeFileSync(t, fs.readFileSync(image), { flag: 'wx', mode }); })));`,
      `  make(folder + '/paged.db');`,
      `  const base = folder + '/paged.db'; const s = fs.statSync(base, { bigint: true });`,
      `  const snapshot = { chunkSize: 4, logicalSize: Number(s.size), baseLimit: Number(s.size), dirtyBytes: 0, baseIdentity: { dev: s.dev, ino: s.ino, size: s.size, mtimeNs: s.mtimeNs, mode: s.mode }, runs: [] };`,
      `  console.log('paged ' + await outcome(writePagedWritableOverlayToFile(fs, base, base, snapshot as never)));`,
      `})();`
    ].join('\n'));
    const run = spawnSync(process.execPath, ['--import', 'tsx', script], { encoding: 'utf8', timeout: 60_000, env: process.env });
    assert.strictEqual(run.signal, null, `still waiting after 60 s: ${run.stdout}`);
    // Each ends, saved or with a message.
    assert.match(run.stdout, /^atomic (saved|refused: .+)$/m, run.stderr);
    assert.match(run.stdout, /^paged (saved|refused: .+)$/m, run.stderr);
  });

  it('looks at the database a copy writes into without waiting for what its name leads to (POSIX)', { skip: process.platform === 'win32' && 'POSIX' }, () => {
    const folder = fs.mkdtempSync(path.join(fixtureDir, 'pipe-'));
    const databasePath = path.join(folder, 'a.db');
    execFileSync('mkfifo', [databasePath]);
    // In a child with a bound: an open that waits for a writer would never return.
    const script = path.join(folder, 'hold.ts');
    fs.writeFileSync(script, `import { holdForCopy } from ${JSON.stringify(path.resolve(__dirname, '..', '..', 'src', 'pagedWritableSave'))};\nvoid holdForCopy(${JSON.stringify(databasePath)}).then(held => { held.letGo(); console.log('returned'); });\n`);
    const run = spawnSync(process.execPath, ['--import', 'tsx', script], { encoding: 'utf8', timeout: 20_000 });
    assert.strictEqual(run.signal, null, 'still waiting after 20 s');
    assert.match(run.stdout, /returned/, run.stderr);
    assert.deepStrictEqual(fs.readdirSync(folder).sort(), ['a.db', 'hold.ts']);
  });

  it('waits out the moment in which a Linux SMB client can still give the file it replaces a later time, and saves, and does not wait on NFS', { skip: process.platform !== 'linux' && 'the wait is for Linux SMB' }, async () => {
    const folder = fs.realpathSync(fs.mkdtempSync(path.join(fixtureDir, 'smb-')));
    const basePath = path.join(folder, 'base.db');
    const targetPath = path.join(folder, 'target.db');
    fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
    // The folder on an SMB volume, by its statfs number; the copy is begun a second and a half after the save first looked.
    let kind = 0xFF534D42;
    const files = new Proxy(fs, {
      get(real, key) {
        if (key === 'statfsSync') {
          return (file: fs.PathLike, options?: fs.StatFsOptions) => {
            const stats = real.statfsSync(file, options);
            return String(file) === folder ? { ...stats, type: options?.bigint ? BigInt(kind) : kind } : stats;
          };
        }
        if (key !== 'promises') return Reflect.get(real, key);
        return new Proxy(real.promises, {
          get(promises, name) {
            if (name !== 'open') return Reflect.get(promises, name);
            return async (file: fs.PathLike, ...rest: unknown[]) => {
              if (/\.sqlite-explorer-[^/]*\.tmp$/.test(String(file))) {
                await new Promise((resolve) => setTimeout(resolve, 1500));
                // Another program writes after the save first looked at the file.
                if (changeInPlace) fs.writeFileSync(targetPath, 'old bytez');
              }
              return (promises.open as (...given: unknown[]) => Promise<fs.promises.FileHandle>)(file, ...rest);
            };
          }
        });
      }
    });
    let changeInPlace = false;
    for (const change of [undefined, 'in place'] as const) {
      changeInPlace = change === 'in place';
      fs.writeFileSync(targetPath, 'old bytes');
      // The client closes its handle a second after the program that wrote did, and the server then gives the
      // file the time of that close.
      const written = Date.now();
      const closed = setTimeout(() => fs.utimesSync(targetPath, new Date(written), new Date(written + 1000)), 1000);
      const started = Date.now();
      const failure = await writePagedWritableOverlayToFile(files, basePath, targetPath, snapshotFor(basePath), undefined, acquireFixtureWriteLock)
        .then(() => undefined, (error: unknown) => error);
      clearTimeout(closed);
      if (change === undefined) {
        assert.strictEqual(failure, undefined, String(failure));
        assert.deepStrictEqual(fs.readFileSync(targetPath), Buffer.from([9, 8, 7, 6, 5, 6, 7, 8]));
        // It waited, and no longer than the two seconds.
        assert.ok(Date.now() - started >= 2000 + 1500 - 50, String(Date.now() - started));
      } else {
        // A change made after the wait is still one.
        assert.match(String((failure as Error)?.message), /changed on disk/);
        assert.strictEqual(fs.readFileSync(targetPath, 'utf8'), 'old bytez');
      }
    }
    changeInPlace = false;
    // On NFS, which gives a file no time of its own after the program that wrote it closed it, a save right
    // after a change does not wait.
    kind = 0x6969;
    fs.writeFileSync(targetPath, 'old bytes');
    const begun = Date.now();
    await writePagedWritableOverlayToFile(files, basePath, targetPath, snapshotFor(basePath), undefined, acquireFixtureWriteLock);
    assert.deepStrictEqual(fs.readFileSync(targetPath), Buffer.from([9, 8, 7, 6, 5, 6, 7, 8]));
    assert.ok(Date.now() - begun < 2000 + 1500 - 50, String(Date.now() - begun));
  });

  it('takes the times of its copy on a Linux SMB volume once they have settled after its close, and still refuses a copy whose times then differ', { skip: process.platform !== 'linux' && 'the wait is for Linux SMB' }, async () => {
    const folder = fs.realpathSync(fs.mkdtempSync(path.join(fixtureDir, 'smb-copy-')));
    const basePath = path.join(folder, 'base.db');
    fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
    // The folder on a volume of this kind, by its statfs number. On SMB the client closes the copy a second
    // after the save did, and the server then gives it the time of that close: here at once, a second ahead.
    let kind = 0xFF534D42;
    let changeAfterSettle = false;
    const copyName = /\.sqlite-explorer-[^/]*\.tmp$/;
    const files = new Proxy(fs, {
      get(real, key) {
        if (key === 'statfsSync') {
          return (file: fs.PathLike, options?: fs.StatFsOptions) => {
            const stats = real.statfsSync(file, options);
            // By the folder's path, or through a descriptor of it (/proc/self/fd).
            let at = String(file);
            try {
              at = real.realpathSync(at);
            } catch {
              // Looked at by the path given.
            }
            return at === folder ? { ...stats, type: options?.bigint ? BigInt(kind) : kind } : stats;
          };
        }
        if (key !== 'promises') return Reflect.get(real, key);
        return new Proxy(real.promises, {
          get(promises, name) {
            if (name !== 'open') return Reflect.get(promises, name);
            return async (file: fs.PathLike, flags?: fs.OpenMode, ...rest: unknown[]) => {
              const handle = await (promises.open as (...given: unknown[]) => Promise<fs.promises.FileHandle>)(file, flags, ...rest);
              if (!copyName.test(String(file))) return handle;
              const close = handle.close.bind(handle);
              const writing = typeof flags === 'string' && /[wa+]/.test(flags);
              return Object.assign(handle, {
                close: async () => {
                  await close();
                  if (writing && kind !== 0x6969) {
                    const closedAt = new Date(Date.now() + 1000);
                    fs.utimesSync(file, closedAt, closedAt);
                  } else if (!writing && changeAfterSettle) {
                    // Another program writes into the copy after its times have settled, keeping its size.
                    const at = fs.openSync(file, 'r+');
                    fs.writeSync(at, Buffer.from([7]), 0, 1, 1);
                    fs.closeSync(at);
                  }
                }
              });
            };
          }
        });
      }
    });
    const saveAs = (name: string) => writePagedWritableOverlayToFile(files, basePath, path.join(folder, name), snapshotFor(basePath), undefined, acquireFixtureWriteLock)
      .then(() => undefined, (error: unknown) => error as Error);
    // Its times change after its close: the save waits them out and saves.
    let started = Date.now();
    assert.strictEqual(await saveAs('smb.db'), undefined);
    assert.deepStrictEqual(fs.readFileSync(path.join(folder, 'smb.db')), Buffer.from([9, 8, 7, 6, 5, 6, 7, 8]));
    assert.ok(Date.now() - started >= 2000 - 50, String(Date.now() - started));
    // A change made after the wait is still one.
    changeAfterSettle = true;
    assert.match(String((await saveAs('changed.db'))?.message), /Temporary database changed before rename/);
    assert.strictEqual(fs.existsSync(path.join(folder, 'changed.db')), false);
    changeAfterSettle = false;
    // On NFS, which gives a file no time of its own after its close, the save does not wait.
    kind = 0x6969;
    started = Date.now();
    assert.strictEqual(await saveAs('nfs.db'), undefined);
    assert.deepStrictEqual(fs.readFileSync(path.join(folder, 'nfs.db')), Buffer.from([9, 8, 7, 6, 5, 6, 7, 8]));
    assert.ok(Date.now() - started < 2000 - 50, String(Date.now() - started));
  });

  it('writes a save onto a database on an SMB volume into the file, and renames as before on another volume whose entries it reads (Linux)', { skip: process.platform !== 'linux' && 'Linux SMB' }, async (t) => {
    const folder = fs.realpathSync(fs.mkdtempSync(path.join(fixtureDir, 'smb-into-')));
    const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
    const make = (file: string, table: string) => {
      fs.rmSync(file, { force: true });
      const db = new DatabaseSync(file);
      db.exec(`CREATE TABLE ${table} (v)`);
      db.close();
    };
    const tablesIn = (file: string) => {
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        return (db.prepare("SELECT group_concat(name) AS names FROM sqlite_schema").get() as { names: string }).names;
      } finally {
        db.close();
      }
    };
    // The folder on a volume of this kind, by its statfs number.
    let kind = 0;
    const files = new Proxy(fs, {
      get(real, key) {
        if (key !== 'statfsSync') return Reflect.get(real, key);
        return (file: fs.PathLike, options?: fs.StatFsOptions) => {
          const stats = real.statfsSync(file, options);
          return String(file) === folder ? { ...stats, type: options?.bigint ? BigInt(kind) : kind } : stats;
        };
      }
    });
    const basePath = path.join(folder, 'base.db');
    const targetPath = path.join(folder, 'target.db');
    for (const [volume, into] of [[0xFE534D42, true], [0xFF534D42, true], [0x6969, false]] as const) {
      kind = volume;
      make(basePath, 'fresh');
      make(targetPath, 'old');
      const before = fs.statSync(targetPath, { bigint: true });
      if (!into && entriesUnknown(fs, { path: targetPath, dev: before.dev, ino: before.ino })) {
        t.diagnostic('this system reads no entries here, so the control is written into the file too');
        continue;
      }
      const base = fs.statSync(basePath, { bigint: true });
      await writePagedWritableOverlayToFile(files, basePath, targetPath, {
        chunkSize: 4096, logicalSize: Number(base.size), baseLimit: Number(base.size), dirtyBytes: 0, runs: [],
        baseIdentity: { dev: base.dev, ino: base.ino, size: base.size, mtimeNs: base.mtimeNs, mode: base.mode }
      });
      assert.strictEqual(tablesIn(targetPath), 'fresh');
      // Written into, the file keeps its number; renamed onto, it is the copy's.
      assert.strictEqual(fs.statSync(targetPath, { bigint: true }).ino === before.ino, into, volume.toString(16));
    }
  });

  it('refuses, before it writes anything, a save over a database on an SMB volume that it cannot write into with its first step checked, and writes into one it can (Linux)', { skip: process.platform !== 'linux' && 'Linux SMB' }, async (t) => {
    const folder = fs.realpathSync(fs.mkdtempSync(path.join(fixtureDir, 'smb-refused-')));
    const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
    const make = (file: string, table: string) => {
      fs.rmSync(file, { force: true });
      const db = new DatabaseSync(file);
      db.exec(`CREATE TABLE ${table} (v)`);
      db.close();
    };
    const basePath = path.join(folder, 'base.db');
    const targetPath = path.join(folder, 'target.db');
    let readOnly = false;
    // The folder on an SMB volume; the target one this account may not write where `readOnly`.
    const files = new Proxy(fs, {
      get(real, key) {
        if (key === 'statfsSync') {
          return (file: fs.PathLike, options?: fs.StatFsOptions) => {
            const stats = real.statfsSync(file, options);
            return String(file) === folder ? { ...stats, type: options?.bigint ? BigInt(0xFE534D42) : 0xFE534D42 } : stats;
          };
        }
        if (key === 'accessSync') {
          return (file: fs.PathLike, mode?: number) => {
            if (readOnly && String(file) === targetPath && mode !== undefined && (mode & real.constants.W_OK) !== 0) {
              throw Object.assign(new Error(`EACCES: permission denied, access '${String(file)}'`), { code: 'EACCES' });
            }
            return real.accessSync(file, mode);
          };
        }
        return Reflect.get(real, key);
      }
    });
    const seen = firstStepLocks.seen;
    t.after(() => { firstStepLocks.seen = seen; });
    for (const arm of ['this account may not write it', 'the system shows no locks', 'it can be written into'] as const) {
      for (const onto of ['another database', 'itself'] as const) {
        readOnly = arm === 'this account may not write it';
        firstStepLocks.seen = arm === 'the system shows no locks' ? false : seen;
        make(basePath, 'fresh');
        make(targetPath, 'old');
        const from = onto === 'itself' ? targetPath : basePath;
        const before = fs.readFileSync(targetPath);
        const number = fs.statSync(targetPath, { bigint: true }).ino;
        const base = fs.statSync(from, { bigint: true });
        const saved = writePagedWritableOverlayToFile(files, from, targetPath, {
          chunkSize: 4096, logicalSize: Number(base.size), baseLimit: Number(base.size), dirtyBytes: 0, runs: [],
          baseIdentity: { dev: base.dev, ino: base.ino, size: base.size, mtimeNs: base.mtimeNs, mode: base.mode }
        });
        const about = `${arm}, onto ${onto}`;
        if (arm === 'it can be written into') {
          await saved;
          assert.strictEqual(fs.statSync(targetPath, { bigint: true }).ino, number, about);
        } else {
          await assert.rejects(saved, /cannot be saved over the existing file '.*target\.db' on this SMB share\. Use Save As to a new file\. The file was not changed\./, about);
          assert.deepStrictEqual(fs.readFileSync(targetPath), before, about);
          assert.strictEqual(fs.statSync(targetPath, { bigint: true }).ino, number, about);
        }
        assert.deepStrictEqual(fs.readdirSync(folder).sort(), ['base.db', 'target.db'], about);
      }
    }
  });

  it('returns from a save written into a database on an SMB volume once the server has given the file the time of the copy\'s close, and at once on another volume (Linux)', { skip: process.platform !== 'linux' && 'Linux SMB' }, async (t) => {
    const folder = fs.realpathSync(fs.mkdtempSync(path.join(fixtureDir, 'smb-settle-')));
    const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
    const make = (file: string, table: string) => {
      fs.rmSync(file, { force: true });
      const db = new DatabaseSync(file);
      db.exec(`CREATE TABLE ${table} (v)`);
      db.close();
    };
    let kind = 0;
    const files = new Proxy(fs, {
      get(real, key) {
        if (key !== 'statfsSync') return Reflect.get(real, key);
        return (file: fs.PathLike, options?: fs.StatFsOptions) => {
          const stats = real.statfsSync(file, options);
          return String(file) === folder ? { ...stats, type: options?.bigint ? BigInt(kind) : kind } : stats;
        };
      }
    });
    const basePath = path.join(folder, 'base.db');
    const targetPath = path.join(folder, 'target.db');
    for (const [volume, smb] of [[0xFE534D42, true], [0x6969, false]] as const) {
      kind = volume;
      make(basePath, 'fresh');
      make(targetPath, 'old');
      const before = fs.statSync(targetPath, { bigint: true });
      if (!smb && !entriesUnknown(fs, { path: targetPath, dev: before.dev, ino: before.ino })) {
        t.diagnostic('this system reads the entries here, so the control renames and is not written into');
        continue;
      }
      // The server: 400 ms after the copy changes the file, it gives the file the time of the copy's close, once.
      let stamped = false;
      let changedAt = 0;
      const server = setInterval(() => {
        const now = fs.statSync(targetPath, { bigint: true });
        if (!changedAt && now.mtimeNs !== before.mtimeNs) changedAt = Date.now();
        if (changedAt && !stamped && Date.now() - changedAt >= 400) {
          stamped = true;
          const later = new Date(Date.now() + 1000);
          fs.utimesSync(targetPath, later, later);
        }
      }, 10);
      try {
        const base = fs.statSync(basePath, { bigint: true });
        await writePagedWritableOverlayToFile(files, basePath, targetPath, {
          chunkSize: 4096, logicalSize: Number(base.size), baseLimit: Number(base.size), dirtyBytes: 0, runs: [],
          baseIdentity: { dev: base.dev, ino: base.ino, size: base.size, mtimeNs: base.mtimeNs, mode: base.mode }
        });
        const returned = Date.now();
        const atReturn = fs.statSync(targetPath, { bigint: true });
        assert.strictEqual(atReturn.ino, before.ino, 'written into');
        if (smb) {
          // What a reopen right after the save takes is what the next save reads.
          await new Promise(resolve => setTimeout(resolve, 2500));
          const later = fs.statSync(targetPath, { bigint: true });
          assert.ok(stamped);
          assert.deepStrictEqual([atReturn.mtimeNs, atReturn.ctimeNs], [later.mtimeNs, later.ctimeNs]);
        } else {
          // No wait after the copy: the server's time has not come yet.
          assert.strictEqual(stamped, false, `returned ${returned - changedAt} ms after the copy`);
        }
      } finally {
        clearInterval(server);
      }
    }
  });

  it('saves through a directory of its own whose handed-down entries keep this account from reading its list (macOS)', { skip: process.platform !== 'darwin' && 'a list this account may not read is kept on macOS only' }, async (t) => {
    const before = accessEntryTools.use;
    accessEntryTools.use = undefined;
    accessEntryTools.storedLists = undefined;
    t.after(() => { accessEntryTools.use = before; accessEntryTools.storedLists = false; });
    const me = os.userInfo().username;
    for (const denied of ['nothing', 'as it is made', 'once it is made'] as const) {
      const about = `its own directory denies this account its list: ${denied}`;
      const folder = fs.realpathSync(fs.mkdtempSync(path.join(fixtureDir, 'own-unread-')));
      t.after(() => { spawnSync('/bin/chmod', ['-R', '-N', folder]); });
      const basePath = path.join(folder, 'base.db');
      fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), { mode: 0o600 });
      // An account the folder hands a file's list and a directory's list to,
      // which can change the list of a directory made in it.
      assert.strictEqual(spawnSync('/bin/chmod', ['+a', `user:${OTHER_ACCOUNT} allow read,write,writesecurity,file_inherit,directory_inherit`, folder]).status, 0);
      if (denied === 'as it is made') assert.strictEqual(spawnSync('/bin/chmod', ['+a', `user:${me} deny readsecurity,directory_inherit,only_inherit`, folder]).status, 0);
      // During the save, the
      // entry is added to the directory.
      const files = new Proxy(fs, {
        get(real, key) {
          if (key !== 'promises') return Reflect.get(real, key);
          return new Proxy(real.promises, {
            get(promises, name) {
              if (name !== 'unlink' || denied !== 'once it is made') return Reflect.get(promises, name);
              return async (file: fs.PathLike) => {
                const own = fs.readdirSync(folder).filter(entry => /^\.base\.db\.sqlite-explorer-[^.]+$/.test(entry));
                assert.strictEqual(own.length, 1, about);
                assert.strictEqual(spawnSync('/bin/chmod', ['+a', `user:${me} deny readsecurity`, path.join(folder, own[0])]).status, 0, about);
                return promises.unlink(file);
              };
            }
          });
        }
      });

      // An entry added once it is made needs a right its folder hands it: where no program makes it with nothing handed down.
      const pinned = denied === 'once it is made' ? madeAsBefore(t) : undefined;
      await writePagedWritableOverlayToFile(files, basePath, basePath, snapshotFor(basePath), undefined, acquireFixtureWriteLock)
        .finally(() => pinned?.mock.restore());

      assert.deepStrictEqual(fs.readFileSync(basePath), Buffer.from([9, 8, 7, 6, 5, 6, 7, 8]), about);
      assert.deepStrictEqual(fs.readdirSync(folder), ['base.db'], about);
    }
  });

  it('saves through a directory of its own whose own entries keep this account from listing it, where the runtime reads it through its descriptor (macOS)', { skip: process.platform !== 'darwin' && 'such an entry is added on macOS only' }, async (t) => {
    const before = accessEntryTools.use;
    accessEntryTools.use = undefined;
    accessEntryTools.storedLists = undefined;
    t.after(() => { accessEntryTools.use = before; accessEntryTools.storedLists = false; });
    // Such an entry needs a right on the directory its folder hands down: where no program makes it with nothing handed down.
    madeAsBefore(t);
    const me = os.userInfo().username;
    for (const [denied, runtime] of [['list', true], ['list,search,readattr,readsecurity', true], ['list', false]] as const) {
      const about = `denied ${denied}, ${runtime ? 'with' : 'without'} the runtime`;
      const folder = fs.realpathSync(fs.mkdtempSync(path.join(fixtureDir, 'own-unlisted-')));
      t.after(() => { clearEntries(folder); });
      const basePath = path.join(folder, 'base.db');
      fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), { mode: 0o600 });
      // An account the folder hands a directory's list to, which adds the entry once the directory is made.
      assert.strictEqual(spawnSync('/bin/chmod', ['+a', `user:${OTHER_ACCOUNT} allow read,write,writesecurity,file_inherit,directory_inherit`, folder]).status, 0);
      const files = new Proxy(fs, {
        get(real, key) {
          if (key !== 'promises') return Reflect.get(real, key);
          return new Proxy(real.promises, {
            get(promises, name) {
              if (name !== 'unlink') return Reflect.get(promises, name);
              return async (file: fs.PathLike) => {
                const own = fs.readdirSync(folder).filter(entry => /^\.base\.db\.sqlite-explorer-[^.]+$/.test(entry));
                assert.strictEqual(own.length, 1, about);
                assert.strictEqual(spawnSync('/bin/chmod', ['+a', `user:${me} deny ${denied}`, path.join(folder, own[0])]).status, 0, about);
                return promises.unlink(file);
              };
            }
          });
        }
      });
      const binary = runtimeWriteLock.binary;
      if (runtime) withBundledRuntime(t);
      else runtimeWriteLock.binary = null;
      const answered = directoryReads.answered;

      const failure = await writePagedWritableOverlayToFile(files, basePath, basePath, snapshotFor(basePath), undefined, acquireFixtureWriteLock)
        .then(() => undefined, (error: unknown) => error);
      runtimeWriteLock.binary = binary;
      clearEntries(folder);

      if (runtime) {
        assert.strictEqual(failure, undefined, `${about}: ${String(failure)}`);
        assert.ok(directoryReads.answered > answered, about);
        assert.deepStrictEqual(fs.readFileSync(basePath), Buffer.from([9, 8, 7, 6, 5, 6, 7, 8]), about);
        assert.deepStrictEqual(fs.readdirSync(folder), ['base.db'], about);
      } else {
        // Without an answer through the descriptor, refused as before.
        assert.ok(failure instanceof Error, about);
        assert.strictEqual(directoryReads.answered, answered, about);
        assert.deepStrictEqual(fs.readFileSync(basePath), Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]), about);
      }
    }
  });

  it('removes, once it has saved, the copy a save stopped half way left beside the database a day before', async (t) => {
    (leftoverSweeps as typeof leftoverSweeps | undefined)?.swept.clear();
    // macOS: as when the program that reads entries has answered in this session.
    const programs = entryPrograms && { ...entryPrograms };
    if (entryPrograms) Object.assign(entryPrograms, { answered: 1, silent: 0 });
    t.after(() => { if (entryPrograms) Object.assign(entryPrograms, programs); });
    const folder = fs.realpathSync.native(fs.mkdtempSync(path.join(process.platform === 'win32' ? os.tmpdir() : fixtureDir, 'left-beside-')));
    t.after(() => { fs.rmSync(folder, { recursive: true, force: true }); });
    if (process.platform === 'win32') {
      // Only this account, SYSTEM and Administrators may change what is in it.
      const me = spawnSync('whoami', [], { encoding: 'utf8' }).stdout.trim();
      assert.strictEqual(spawnSync('icacls', [folder, '/inheritance:r', '/grant:r', `${me}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F']).status, 0);
    }
    const basePath = path.join(folder, 'base.db');
    fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), { mode: 0o600 });
    const old = path.join(folder, '.base.db.sqlite-explorer-0f0e0d0c-0b0a-4908-8706-050403020100.tmp');
    const fresh = path.join(folder, '.base.db.sqlite-explorer-0f0e0d0c-0b0a-4908-8706-050403020101.tmp');
    for (const at of [old, fresh]) fs.writeFileSync(at, 'a copy', { mode: 0o600 });
    const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000);
    fs.utimesSync(old, twoDaysAgo, twoDaysAgo);

    await writePagedWritableOverlayToFile(fs, basePath, basePath, snapshotFor(basePath), undefined, acquireFixtureWriteLock);
    await (leftoverSweeps as typeof leftoverSweeps | undefined)?.pending;

    assert.deepStrictEqual(fs.readFileSync(basePath), Buffer.from([9, 8, 7, 6, 5, 6, 7, 8]));
    assert.deepStrictEqual(fs.readdirSync(folder).sort(), ['base.db', path.basename(fresh)].sort());
  });

  it('removes its copy from the folder it was made in once that folder is renamed', { skip: process.platform === 'win32' && 'Windows does not rename a folder with a file open in it' }, async (t) => {
    // The programs that read the folder's entries, which choose a directory of its own.
    const before = accessEntryTools.use;
    const lists = accessEntryTools.storedLists;
    accessEntryTools.use = undefined;
    accessEntryTools.storedLists = undefined;
    t.after(() => { accessEntryTools.use = before; accessEntryTools.storedLists = lists; });
    const left: string[] = [];
    // Directories made with nothing their folder hands down, which mkdtemp does not make.
    let madeBare = 0;
    if (process.platform === 'darwin') onMadeBare(t, (_name, kind) => { if (kind === 'directory') madeBare++; });
    for (const parentMode of [0o755, 0o777]) {
      for (const ownDirectory of process.platform === 'darwin' ? [false, true] : [false]) {
        const about = `parent ${parentMode.toString(8)}${ownDirectory ? ', in a directory of its own' : ''}`;
        const parent = fs.realpathSync(fs.mkdtempSync(path.join(fixtureDir, 'renamed-')));
        t.after(() => { spawnSync('/bin/chmod', ['-R', '-N', parent]); });
        fs.chmodSync(parent, parentMode);
        const folder = path.join(parent, 'opened');
        const moved = path.join(parent, 'moved');
        fs.mkdirSync(folder, { mode: 0o755 });
        const basePath = path.join(folder, 'base.db');
        fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), { mode: 0o644 });
        // An account the folder hands a new file's list to, which the database's file does not have: the copy is
        // made again in a directory of its own.
        if (ownDirectory) assert.strictEqual(spawnSync('/bin/chmod', ['+a', `user:${OTHER_ACCOUNT} allow read,write,writesecurity,file_inherit,directory_inherit`, folder]).status, 0);
        let directories = -madeBare;
        const othersNames: string[] = [];
        const files = new Proxy(fs, {
          get(real, key) {
            if (key !== 'mkdtempSync') return Reflect.get(real, key);
            return (...given: unknown[]) => { directories++; return (real.mkdtempSync as (...all: unknown[]) => string)(...given); };
          }
        });
        // The folder renamed, and another put at its name, the database's file in it under its name.
        const renaming = () => {
          const other = path.join(parent, 'other');
          fs.mkdirSync(other);
          fs.linkSync(basePath, path.join(other, 'base.db'));
          // Entries of the names the save made, with a file of the copy's name in them.
          for (const name of fs.readdirSync(folder).filter(entry => entry.startsWith('.base.db.sqlite-explorer-'))) {
            othersNames.push(name);
            if (!fs.lstatSync(path.join(folder, name)).isDirectory()) fs.writeFileSync(path.join(other, name), 'another file');
            else {
              fs.mkdirSync(path.join(other, name));
              for (const inside of fs.readdirSync(path.join(folder, name))) fs.writeFileSync(path.join(other, name, inside), 'another file');
            }
          }
          fs.renameSync(folder, moved);
          fs.renameSync(other, folder);
          return { release() {} };
        };

        const failure = await writePagedWritableOverlayToFile(files, basePath, basePath, snapshotFor(basePath), undefined, renaming)
          .then(() => undefined, (error: unknown) => error);

        // Refused, with nothing of the save's left in either folder.
        assert.ok(failure instanceof Error, about);
        assert.strictEqual(directories + madeBare > 0, ownDirectory, about);
        assert.deepStrictEqual(fs.readFileSync(path.join(moved, 'base.db')), Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]), about);
        const found = [...fs.readdirSync(moved).map(name => `moved/${name}`), ...fs.readdirSync(folder).map(name => `opened/${name}`)];
        const expected = ['moved/base.db', 'opened/base.db', ...othersNames.map(name => `opened/${name}`)];
        const others = (at: string): string[] => fs.lstatSync(at).isDirectory() ? fs.readdirSync(at).flatMap(name => others(path.join(at, name))) : [fs.readFileSync(at, 'utf8')];
        const theirs = othersNames.flatMap(name => others(path.join(folder, name)));
        if (failure instanceof AggregateError || failure.cause instanceof AggregateError || found.sort().join() !== expected.sort().join() || theirs.some(text => text !== 'another file') || othersNames.length === 0) {
          left.push(`${about}: ${found.join(', ')}: ${String(failure)}`);
        }
      }
    }
    assert.deepStrictEqual(left, []);
  });

  it('refuses a directory of its own that holds something, reading it through its descriptor where its name leads to another directory (macOS)', { skip: process.platform !== 'darwin' && 'the copy is looked at on macOS only' }, async (t) => {
    const before = accessEntryTools.use;
    accessEntryTools.use = undefined;
    accessEntryTools.storedLists = undefined;
    t.after(() => { accessEntryTools.use = before; accessEntryTools.storedLists = false; });
    // A file put in it needs a right on the directory its folder hands down: where no program makes it with nothing handed down.
    madeAsBefore(t);
    withBundledRuntime(t);
    for (const something of [true, false]) {
      const about = something ? 'a file in it' : 'nothing in it';
      const folder = fs.realpathSync(fs.mkdtempSync(path.join(fixtureDir, 'own-stood-in-')));
      t.after(() => { spawnSync('/bin/chmod', ['-R', '-N', folder]); });
      const basePath = path.join(folder, 'base.db');
      fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), { mode: 0o600 });
      // Another account may write the folder and change the list of a directory made in it.
      assert.strictEqual(spawnSync('/bin/chmod', ['+a', `user:${OTHER_ACCOUNT} allow read,write,writesecurity,file_inherit,directory_inherit`, folder]).status, 0);
      const within = (made: string): boolean => path.dirname(made) === folder && /^\.base\.db\.sqlite-explorer-[^.]+$/.test(path.basename(made));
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
      const answered = directoryReads.answered;

      const failure = await writePagedWritableOverlayToFile(files, basePath, basePath, snapshotFor(basePath), undefined, acquireFixtureWriteLock)
        .then(() => undefined, (error: unknown) => error);

      // Read through the descriptor it holds, never by name, where another account can rename in its folder.
      assert.strictEqual(standIn, 0, about);
      assert.ok(directoryReads.answered > answered, about);
      if (something) {
        assert.match(String((failure as Error)?.message), /temporary directory was replaced/, about);
        assert.deepStrictEqual(fs.readFileSync(basePath), Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]), about);
      } else {
        assert.strictEqual(failure, undefined, `${about}: ${String(failure)}`);
        assert.deepStrictEqual(fs.readFileSync(basePath), Buffer.from([9, 8, 7, 6, 5, 6, 7, 8]), about);
        assert.deepStrictEqual(fs.readdirSync(folder), ['base.db'], about);
      }
    }
  });

  it('makes its copy in a directory of its own where the file it replaces refuses first an account its folder hands an entry to (macOS)', { skip: process.platform !== 'darwin' && 'a mode does not hold such an entry back on macOS only' }, async (t) => {
    const before = accessEntryTools.use;
    accessEntryTools.use = undefined;
    accessEntryTools.storedLists = undefined;
    t.after(() => { accessEntryTools.use = before; accessEntryTools.storedLists = false; });
    for (const file of ['refuses the account first', 'has what the folder hands down', 'has none of it'] as const) {
      const about = `the file ${file}`;
      const folder = fs.realpathSync(fs.mkdtempSync(path.join(fixtureDir, 'handed-refused-')));
      t.after(() => { spawnSync('/bin/chmod', ['-R', '-N', folder]); });
      const basePath = path.join(folder, 'base.db');
      const write = (): void => { fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), { mode: 0o600 }); };
      if (file === 'has none of it') write();
      assert.strictEqual(spawnSync('/bin/chmod', ['+a', `user:${OTHER_ACCOUNT} allow read,write,writesecurity,file_inherit,only_inherit`, folder]).status, 0);
      if (file !== 'has none of it') write();
      if (file === 'refuses the account first') assert.strictEqual(spawnSync('/bin/chmod', ['+a', `user:${OTHER_ACCOUNT} deny read,writesecurity`, basePath]).status, 0);
      // Once the copy in the folder is open, its list is emptied.
      const held: number[] = [];
      const files = new Proxy(fs, {
        get(real, key) {
          if (key !== 'promises') return Reflect.get(real, key);
          return new Proxy(real.promises, {
            get(promises, name) {
              if (name !== 'open') return Reflect.get(promises, name);
              return async (opened: fs.PathLike, ...rest: unknown[]) => {
                const handle = await (promises.open as (...given: unknown[]) => Promise<fs.promises.FileHandle>)(opened, ...rest);
                if (path.dirname(String(opened)) === folder && /\.sqlite-explorer-[^/]*\.tmp$/.test(String(opened))) {
                  held.push(fs.openSync(String(opened), 'r'));
                  assert.strictEqual(spawnSync('/bin/chmod', ['-N', String(opened)]).status, 0, about);
                }
                return handle;
              };
            }
          });
        }
      });

      await writePagedWritableOverlayToFile(files, basePath, basePath, snapshotFor(basePath), undefined, acquireFixtureWriteLock);

      assert.deepStrictEqual(fs.readFileSync(basePath), Buffer.from([9, 8, 7, 6, 5, 6, 7, 8]), about);
      assert.strictEqual(held.length, 1, about);
      const read = Buffer.alloc(16);
      const bytes = fs.readSync(held[0], read, 0, 16, 0);
      fs.closeSync(held[0]);
      // Written only where the file already lets in what the folder hands down, in the same order.
      assert.deepStrictEqual(read.subarray(0, bytes), file === 'has what the folder hands down' ? Buffer.from([9, 8, 7, 6, 5, 6, 7, 8]) : Buffer.alloc(0), about);
      assert.deepStrictEqual(fs.readdirSync(folder), ['base.db'], about);
    }
  });

  it('refuses another directory under the name of its own, with something in it or empty, and leaves that directory as it was (macOS)', { skip: process.platform !== 'darwin' && 'the copy is looked at on macOS only' }, async (t) => {
    const before = accessEntryTools.use;
    accessEntryTools.use = undefined;
    accessEntryTools.storedLists = undefined;
    t.after(() => { accessEntryTools.use = before; accessEntryTools.storedLists = false; });
    let onMade = (_name: string): void => {};
    onMadeBare(t, (name, kind) => { if (kind === 'directory') onMade(name); });
    // Also an empty directory of this account's with an entry of its own, which looks as the one made would.
    for (const [swapped, empty] of [[true, false], [true, true], [false, false]] as const) {
      const about = swapped ? `another directory under its name${empty ? ', empty' : ''}` : 'its own';
      const folder = fs.realpathSync(fs.mkdtempSync(path.join(fixtureDir, 'own-directory-')));
      t.after(() => { spawnSync('/bin/chmod', ['-R', '-N', folder]); });
      const basePath = path.join(folder, 'base.db');
      fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), { mode: 0o600 });
      // The folder hands down an entry the file does not have: the copy is made in a directory of the save's own.
      assert.strictEqual(spawnSync('/bin/chmod', ['+a', `user:${OTHER_ACCOUNT} allow read,file_inherit`, folder]).status, 0);
      // A directory with something in it and an entry of its own.
      const other = fs.mkdtempSync(path.join(folder, 'other-'));
      if (!empty) fs.writeFileSync(path.join(other, 'kept'), 'kept');
      assert.strictEqual(spawnSync('/bin/chmod', ['+a', `user:${OTHER_ACCOUNT} deny list,search`, other]).status, 0);
      const otherMode = fs.statSync(other).mode;
      // Another directory under the name of the save's directory, whichever way it is made.
      let made: string | undefined;
      const putThere = (name: string): void => {
        made = name;
        if (swapped) {
          fs.rmdirSync(name);
          fs.renameSync(other, name);
        }
      };
      onMade = (name) => putThere(path.join(folder, name));
      const files = new Proxy(fs, {
        get(real, key) {
          if (key !== 'mkdtempSync') return Reflect.get(real, key);
          return (prefix: string, ...rest: unknown[]) => {
            const name = (real.mkdtempSync as (...given: unknown[]) => string)(prefix, ...rest);
            if (path.dirname(name) === folder) putThere(name);
            return name;
          };
        }
      });

      const saving = writePagedWritableOverlayToFile(files, basePath, basePath, snapshotFor(basePath), undefined, acquireFixtureWriteLock);

      if (!swapped) {
        await saving;
        assert.deepStrictEqual(fs.readFileSync(basePath), Buffer.from([9, 8, 7, 6, 5, 6, 7, 8]), about);
        assert.deepStrictEqual(fs.readdirSync(folder).sort(), ['base.db', path.basename(other)].sort(), about);
        continue;
      }
      await assert.rejects(saving, /The save's temporary directory was replaced while it was in use/, about);
      assert.deepStrictEqual(fs.readFileSync(basePath), Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]), about);
      // What is under that name is left as it was: what is in it, its entry and its mode.
      assert.deepStrictEqual(fs.readdirSync(made!), empty ? [] : ['kept'], about);
      assert.deepStrictEqual(entriesForOther(made!), [`user:${OTHER_ACCOUNT} deny list,search`], about);
      assert.strictEqual(fs.statSync(made!).mode, otherMode, about);
    }
  });

  it('removes its own directory, found by its number, and leaves another directory under its name, or its own where it has another owner, at its removal (macOS)', { skip: process.platform !== 'darwin' && 'the copy is looked at on macOS only' }, async (t) => {
    const before = accessEntryTools.use;
    accessEntryTools.use = undefined;
    accessEntryTools.storedLists = undefined;
    t.after(() => { accessEntryTools.use = before; accessEntryTools.storedLists = false; });
    let onMade = (_name: string): void => {};
    onMadeBare(t, (name, kind) => { if (kind === 'directory') onMade(name); });
    for (const arm of ['other directory', 'other owner', 'same'] as const) {
      const swapped = arm === 'other directory';
      const otherOwner = arm === 'other owner';
      const about = arm;
      const folder = fs.realpathSync(fs.mkdtempSync(path.join(fixtureDir, 'own-directory-owner-')));
      t.after(() => { spawnSync('/bin/chmod', ['-R', '-N', folder]); });
      const basePath = path.join(folder, 'base.db');
      fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), { mode: 0o600 });
      assert.strictEqual(spawnSync('/bin/chmod', ['+a', `user:${OTHER_ACCOUNT} allow read,file_inherit`, folder]).status, 0);
      // Once the database is replaced, another directory is under the directory's name,
      // with a file in it, and the save's own directory moved away.
      let made: string | undefined;
      let moved = false;
      onMade = (name) => { made = path.join(folder, name); };
      const files = new Proxy(fs, {
        get(real, key) {
          if (key === 'mkdtempSync') {
            return (prefix: string, ...rest: unknown[]) => {
              const name = (real.mkdtempSync as (...given: unknown[]) => string)(prefix, ...rest);
              if (path.dirname(name) === folder) made = name;
              return name;
            };
          }
          if (key === 'lstatSync') {
            return (file: fs.PathLike, ...rest: unknown[]) => {
              if (swapped && !moved && made !== undefined && String(file) === made && real.readFileSync(basePath)[0] === 9) {
                moved = true;
                real.renameSync(made, `${made}-ours`);
                real.mkdirSync(made, { mode: 0o700 });
                real.writeFileSync(path.join(made, 'kept'), 'kept');
              }
              const stats = (real.lstatSync as (...given: unknown[]) => fs.BigIntStats)(file, ...rest);
              // Modelled: looked at by name or by its number, its owner reads as another account.
              if (!otherOwner || made === undefined || (String(file) !== made && !String(file).startsWith('/.vol/'))) return stats;
              return new Proxy(stats, {
                get: (found, name) => (name === 'uid' ? found.uid + 1n : typeof Reflect.get(found, name) === 'function' ? (Reflect.get(found, name) as (...given: unknown[]) => unknown).bind(found) : Reflect.get(found, name))
              });
            };
          }
          return Reflect.get(real, key);
        }
      });
      const log: string[] = [];

      await writePagedWritableOverlayToFile(files, basePath, basePath, snapshotFor(basePath), (_level, message) => { log.push(message); }, acquireFixtureWriteLock);

      assert.deepStrictEqual(fs.readFileSync(basePath), Buffer.from([9, 8, 7, 6, 5, 6, 7, 8]), about);
      assert.deepStrictEqual(log.slice(), otherOwner ? ['Paged save replaced the database, but its temporary directory could not be removed:'] : [], about);
      assert.strictEqual(moved, swapped, about);
      if (otherOwner) {
        assert.deepStrictEqual(fs.readdirSync(folder).sort(), ['base.db', path.basename(made!)].sort(), about);
      } else if (swapped) {
        assert.deepStrictEqual(fs.readdirSync(folder).sort(), ['base.db', path.basename(made!)].sort(), about);
        assert.deepStrictEqual(fs.readdirSync(made!), ['kept'], about);
      } else {
        assert.deepStrictEqual(fs.readdirSync(folder), ['base.db'], about);
      }
    }
  });

  it('makes its copy in the folder where the folder hands down nothing the file it replaces does not have, for a new file, and with the programs off (macOS)', { skip: process.platform !== 'darwin' && 'a mode does not hold such an entry back on macOS only' }, async (t) => {
    const before = accessEntryTools.use;
    t.after(() => { accessEntryTools.use = before; accessEntryTools.storedLists = false; });
    for (const changes of [false, true]) {
      for (const stored of [true, false]) {
        const about = `${changes ? 'made by the helper process' : 'made by name'}, ${stored ? 'stored lists' : '\`ls\` and \`chmod\`'}`;
        accessEntryTools.use = undefined;
        accessEntryTools.storedLists = stored ? undefined : false;
        const folder = fs.realpathSync(fs.mkdtempSync(path.join(fixtureDir, 'handed-as-before-')));
        t.after(() => { spawnSync('/bin/chmod', ['-R', '-N', folder]); });
        assert.strictEqual(spawnSync('/bin/chmod', ['+a', `user:${OTHER_ACCOUNT} allow ${changes ? 'read,write' : 'read'},file_inherit,directory_inherit`, folder]).status, 0);
        // Made after the entry: the file has what the folder hands down.
        const basePath = path.join(folder, 'base.db');
        fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), { mode: 0o600 });
        const handed = entriesForOther(basePath);
        assert.strictEqual(handed.length, 1, about);
        const seen: Array<{ copy: string; entries: string[] }> = [];
        const log: string[] = [];
        await writePagedWritableOverlayToFile(firstWritesSeen(seen), basePath, basePath, snapshotFor(basePath), (_level, message) => { log.push(message); }, acquireFixtureWriteLock);
        assert.deepStrictEqual(seen.map(({ copy, entries }) => [path.dirname(copy), entries]), [[folder, handed]], about);
        assert.deepStrictEqual(entriesForOther(basePath), handed, about);
        assert.deepStrictEqual(fs.readFileSync(basePath), Buffer.from([9, 8, 7, 6, 5, 6, 7, 8]), about);
        assert.deepStrictEqual(log.slice(), [], about);

        // A new file is made where its folder hands it what a new file there gets.
        const otherBase = path.join(fixtureDir, `handed-source-${changes}-${stored}.db`);
        fs.writeFileSync(otherBase, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), { mode: 0o600 });
        const fresh = path.join(folder, 'new.db');
        seen.length = 0;
        await writePagedWritableOverlayToFile(firstWritesSeen(seen), otherBase, fresh, snapshotFor(otherBase), (_level, message) => { log.push(message); }, acquireFixtureWriteLock);
        assert.deepStrictEqual(seen.map(({ copy, entries }) => [path.dirname(copy), entries]), [[folder, handed]], about);
        assert.deepStrictEqual(entriesForOther(fresh), handed, about);
        assert.deepStrictEqual(log.slice(), [], about);

        // The programs off: a file without the folder's entry, and its copy made in the folder.
        accessEntryTools.use = null;
        const own = path.join(folder, 'own.db');
        fs.writeFileSync(own, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), { mode: 0o600 });
        spawnSync('/bin/chmod', ['-N', own]);
        seen.length = 0;
        await writePagedWritableOverlayToFile(firstWritesSeen(seen), own, own, snapshotFor(own), undefined, acquireFixtureWriteLock);
        assert.deepStrictEqual(seen.map(({ copy, entries }) => [path.dirname(copy), entries]), [[folder, handed]], about);
        assert.deepStrictEqual(fs.readdirSync(folder).sort(), ['base.db', 'new.db', 'own.db'], about);
      }
    }
  });

  it('fails, and leaves the file and its folder as they were, when the entries its folder hands down cannot be taken off (macOS)', { skip: process.platform !== 'darwin' && 'the copy is looked at on macOS only' }, async (t) => {
    const before = accessEntryTools.use;
    t.after(() => { accessEntryTools.use = before; });
    /** `files` with every file opened in a directory the save made reported as another account's. */
    const ownedElsewhere = (files: typeof fs): typeof fs => new Proxy(files, {
      get(real, key) {
        if (key !== 'promises') return Reflect.get(real, key);
        return new Proxy(real.promises, {
          get(promises, name) {
            if (name !== 'open') return Reflect.get(promises, name);
            return async (file: fs.PathLike, ...rest: unknown[]) => {
              const handle = await (promises.open as (...given: unknown[]) => Promise<fs.promises.FileHandle>)(file, ...rest);
              if (!/\.sqlite-explorer-[^/\\]*[/\\]/.test(String(file))) return handle;
              return new Proxy(handle, {
                get(given, property) {
                  const value = Reflect.get(given, property);
                  if (property !== 'stat') return typeof value === 'function' ? value.bind(given) : value;
                  return async (...args: unknown[]) => {
                    const stats = await (value as (...all: unknown[]) => Promise<fs.BigIntStats>).apply(given, args);
                    return Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, { uid: stats.uid + 1n });
                  };
                }
              });
            };
          }
        });
      }
    });
    for (const outcome of ['taken off', 'not taken off', 'still handed down', 'made for another owner'] as const) {
      const folder = fs.realpathSync(fs.mkdtempSync(path.join(fixtureDir, 'handed-modelled-')));
      const basePath = path.join(folder, 'base.db');
      fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), { mode: 0o600 });
      // What the folder hands down, modelled: a file made in it has an entry that allows, a
      // directory made in it one until it is taken off, and a file made in that directory none,
      // or one when it is still handed down.
      let directoryEntries = ['user:nobody inherited allow list,search'];
      const written: string[] = [];
      accessEntryTools.use = {
        readsByDescriptor: true,
        read: (files) => files.map((file) => {
          if (file.path === basePath) return [];
          if (fs.statSync(file.path).isDirectory()) return [...directoryEntries];
          if (path.dirname(file.path) === folder) return ['user:nobody inherited allow read'];
          return outcome === 'still handed down' ? ['user:nobody inherited allow read'] : [];
        }),
        write: (fd, entries) => {
          written.push(`${fs.fstatSync(fd).isDirectory() ? 'directory' : 'file'}: ${entries.join(',')}`);
          if (outcome === 'not taken off') return false;
          if (fs.fstatSync(fd).isDirectory()) directoryEntries = [...entries];
          return true;
        }
      };
      const seen: Array<{ copy: string; entries: string[] }> = [];
      const saving = writePagedWritableOverlayToFile((outcome === 'made for another owner' ? ownedElsewhere : (files: typeof fs) => files)(firstWritesSeen(seen)), basePath, basePath, snapshotFor(basePath), undefined, acquireFixtureWriteLock);

      if (outcome === 'taken off') {
        await saving;
        assert.deepStrictEqual(fs.readFileSync(basePath), Buffer.from([9, 8, 7, 6, 5, 6, 7, 8]), outcome);
        assert.strictEqual(seen.length, 1, outcome);
        assert.strictEqual(path.dirname(path.dirname(seen[0].copy)), folder, outcome);
      } else {
        await assert.rejects(saving, outcome === 'made for another owner'
          ? /Save target changed on disk; retry the save\./
          : /could not make its copy without the access-control entries its folder hands down\. The file was not changed\./, outcome);
        assert.deepStrictEqual(fs.readFileSync(basePath), Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]), outcome);
        assert.deepStrictEqual(seen, [], outcome);
      }
      assert.ok(written.includes('directory: '), outcome);
      assert.deepStrictEqual(fs.readdirSync(folder), ['base.db'], outcome);
    }
  });

  // macOS reads the old file's entries by its name, so there it matters who else can rename on the
  // way to it: in a folder every account can write, entries that allow are not copied.
  for (const open of process.platform === 'darwin' ? [false, true] : [false]) {
    it(`keeps the access-control entries of the file it replaces${open ? ', and none that allow in a folder every account can write (macOS)' : ''}`, { skip: NO_REAL_ENTRIES }, async (t) => {
      const before = accessEntryTools.use;
      accessEntryTools.use = undefined;
      t.after(() => { accessEntryTools.use = before; });
      const folder = open ? fs.mkdtempSync(path.join(fixtureDir, 'open-entries-')) : fixtureDir;
      if (open) fs.chmodSync(folder, 0o777);
      const basePath = path.join(folder, 'shared-base.db');
      fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), { mode: 0o640 });
      shareWithOther(basePath);
      const own = entriesForOther(basePath);
      assert.strictEqual(own.length, 1);
      const beforeIno = fs.statSync(basePath, { bigint: true }).ino;
      const forgeable = process.platform === 'darwin' && othersCanRenameIn(fs, fs.realpathSync(folder)) !== undefined;
      if (open) assert.strictEqual(forgeable, true);
      const log: string[] = [];

      await writePagedWritableOverlayToFile(fs, basePath, basePath, snapshotFor(basePath), (_level, message) => { log.push(message); }, acquireFixtureWriteLock);

      assert.notStrictEqual(fs.statSync(basePath, { bigint: true }).ino, beforeIno, 'the file is replaced, as before');
      assert.deepStrictEqual(fs.readFileSync(basePath), Buffer.from([9, 8, 7, 6, 5, 6, 7, 8]));
      assert.deepStrictEqual(entriesForOther(basePath), forgeable ? [] : own);
      assert.deepStrictEqual(log.filter((message) => /access-control/i.test(message)), forgeable ? ["Access-control entries that let accounts in were not kept on the database's new file."] : []);

      // The control: the step turned off.
      if (entriesForOther(basePath).length === 0) shareWithOther(basePath);
      accessEntryTools.use = null;
      await writePagedWritableOverlayToFile(fs, basePath, basePath, snapshotFor(basePath), undefined, acquireFixtureWriteLock);
      assert.deepStrictEqual(entriesForOther(basePath), []);
    });
  }

  it('keeps no entry read by name that lets an account in where the folder is on a volume whose rights a server keeps (macOS)', {
    skip: (process.platform !== 'darwin' && 'entries are read by name on macOS only') || NO_REAL_ENTRIES
  }, async (t) => {
    const before = accessEntryTools.use;
    const kindOf = volumeKinds.of;
    accessEntryTools.use = undefined;
    t.after(() => { accessEntryTools.use = before; volumeKinds.of = kindOf; });
    const folder = fs.realpathSync(fs.mkdtempSync(path.join(fixtureDir, 'server-entries-')));
    const basePath = path.join(folder, 'shared-base.db');
    fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), { mode: 0o640 });
    shareWithOther(basePath);
    const own = entriesForOther(basePath);
    assert.strictEqual(own.length, 1);
    // Only the volume decides here: the folder rule finds no other account.
    assert.strictEqual(othersCanRenameIn(fs, folder), undefined);
    const system = BigInt(fs.statfsSync('/').type);
    // A volume of another kind (smbfs) that the system does not mark local, for the database's folder.
    const files = new Proxy(fs, {
      get(real, key) {
        if (key !== 'statfsSync') return Reflect.get(real, key);
        return (file: fs.PathLike, options?: fs.StatFsOptions) => {
          const stats = real.statfsSync(file, options);
          return String(file) === folder ? { ...stats, type: options?.bigint ? system + 1n : Number(system + 1n) } : stats;
        };
      }
    });
    volumeKinds.of = () => ({ kind: 'smbfs', local: false });
    const log: string[] = [];

    await writePagedWritableOverlayToFile(files, basePath, basePath, snapshotFor(basePath), (_level, message) => { log.push(message); }, acquireFixtureWriteLock);

    assert.deepStrictEqual(fs.readFileSync(basePath), Buffer.from([9, 8, 7, 6, 5, 6, 7, 8]));
    assert.deepStrictEqual(entriesForOther(basePath), []);
    assert.ok(log.includes("Access-control entries that let accounts in were not kept on the database's new file."), String(log));

    // The control: the same folder on the system's own volume keeps the entry.
    volumeKinds.of = kindOf;
    shareWithOther(basePath);
    await writePagedWritableOverlayToFile(fs, basePath, basePath, snapshotFor(basePath), undefined, acquireFixtureWriteLock);
    assert.deepStrictEqual(entriesForOther(basePath), own);
  });

  // The copy is made in the folder the save holds open: through that folder's descriptor on
  // Linux, and elsewhere by a helper process from inside it. Linux runs both.
  for (const throughDescriptor of process.platform === 'linux' ? [true, false] : process.platform === 'win32' ? [] : [false]) {
    const route = process.platform !== 'linux' ? '' : throughDescriptor ? ' (through a descriptor)' : ' (by a helper process)';
    /** A database in a folder of this account's own, inside one every account can write. */
    const inOpenFolder = (name: string): { open: string; inner: string; basePath: string } => {
      const open = fs.mkdtempSync(path.join(fixtureDir, `${name}-`));
      fs.chmodSync(open, 0o777);
      const inner = path.join(open, 'inner');
      fs.mkdirSync(inner, { mode: 0o755 });
      const basePath = path.join(inner, 'base.db');
      fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
      return { open, inner, basePath };
    };
    const madeByHelper = fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW ?? 0);
    /** The save's file calls, with `seen` told of each open that makes or takes the copy. */
    const watching = (seen: (file: string, flags: unknown) => void, afterFolderOpened?: () => void): typeof fs => new Proxy(fs, {
      get(real, key) {
        if (key !== 'promises') return Reflect.get(real, key);
        return new Proxy(real.promises, {
          get(promises, name) {
            if (name !== 'open') return Reflect.get(promises, name);
            return async (file: fs.PathLike, flags: unknown, ...rest: unknown[]) => {
              if (flags === 'wx' || flags === madeByHelper) seen(String(file), flags);
              const handle = await (promises.open as (...given: unknown[]) => Promise<fs.promises.FileHandle>)(file, flags, ...rest);
              if (flags === (fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0)) && path.basename(String(file)) === 'inner') afterFolderOpened?.();
              return handle;
            };
          }
        });
      }
    });

    /**
     * The save's promise-based calls to open, realpath, stat and lstat: `seen` is told of each, with
     * the call, its path and its second argument, before it is made.
     */
    const calling = (seen: (call: string, file: string, given: unknown) => void): typeof fs => new Proxy(fs, {
      get(real, key) {
        if (key !== 'promises') return Reflect.get(real, key);
        return new Proxy(real.promises, {
          get(promises, name) {
            const value = Reflect.get(promises, name);
            if (name !== 'open' && name !== 'realpath' && name !== 'stat' && name !== 'lstat') return value;
            return async (file: fs.PathLike, ...rest: unknown[]) => {
              seen(name, String(file), rest[0]);
              return (value as (...given: unknown[]) => Promise<unknown>)(file, ...rest);
            };
          }
        });
      }
    });
    /** Whether a call `calling` saw made or took the save's copy. */
    const makesCopy = (call: string, given: unknown): boolean => call === 'open' && (given === 'wx' || given === madeByHelper);
    const ROOT = process.getuid?.() === 0 && 'an account that may read every folder';

    it(`makes its copy in the folder it holds open, where another account can rename on the way to it${route}`, async (t) => {
      stagedSnapshotAccess.throughDescriptor = throughDescriptor;
      t.after(() => { stagedSnapshotAccess.throughDescriptor = true; });
      const { inner, basePath } = inOpenFolder('paged-open');
      const opened: Array<[string, unknown]> = [];
      let helpers = 0;
      const start = childProcess.spawnSync;
      t.mock.method(childProcess, 'spawnSync', ((...args: unknown[]) => {
        if (args[0] === process.execPath) helpers++;
        return (start as (...given: unknown[]) => unknown)(...args);
      }) as typeof childProcess.spawnSync);

      const result = await writePagedWritableOverlayToFile(watching((file, flags) => { opened.push([file, flags]); }), basePath, basePath, snapshotFor(basePath), undefined, acquireFixtureWriteLock);

      assert.deepStrictEqual(reopenOf(result), { requiresReopen: true });
      assert.deepStrictEqual(fs.readFileSync(basePath), Buffer.from([9, 8, 7, 6, 5, 6, 7, 8]));
      assert.deepStrictEqual(fs.readdirSync(inner), ['base.db']);
      assert.strictEqual(opened.length, 1);
      if (throughDescriptor) {
        assert.match(opened[0][0], /^\/proc\/self\/fd\/\d+\/\.base\.db\.sqlite-explorer-[-0-9a-f]+\.tmp$/);
        assert.strictEqual(opened[0][1], 'wx');
        assert.strictEqual(helpers, 0);
      } else {
        assert.strictEqual(fs.realpathSync(path.dirname(opened[0][0])), fs.realpathSync(inner));
        assert.strictEqual(opened[0][1], madeByHelper);
        // One makes the copy, one renames it.
        assert.strictEqual(helpers, 2);
      }

      // In a folder no other account can rename on the way to, it is made by name, as before.
      const own = path.join(fixtureDir, `own-${throughDescriptor}.db`);
      fs.writeFileSync(own, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
      opened.length = 0;
      helpers = 0;
      if (othersCanRenameIn(fs, fs.realpathSync(fixtureDir), process.platform, process.platform === 'darwin' ? undefined : false) === undefined) {
        await writePagedWritableOverlayToFile(watching((file, flags) => { opened.push([file, flags]); }), own, own, snapshotFor(own), undefined, acquireFixtureWriteLock);
        assert.deepStrictEqual(opened.map(([file, flags]) => [path.dirname(file) === fs.realpathSync(fixtureDir), flags]), [[true, 'wx']]);
        assert.strictEqual(helpers, 0);
      }
    });

    it(`makes its copy in the folder it holds open where the destination's volume keeps permissions the folder rule cannot read${route}`, async (t) => {
      stagedSnapshotAccess.throughDescriptor = throughDescriptor;
      const kindOf = volumeKinds.of;
      t.after(() => { stagedSnapshotAccess.throughDescriptor = true; volumeKinds.of = kindOf; });
      // A folder only this account can change, by its owner and mode.
      const folder = fs.mkdtempSync(path.join(fixtureDir, 'paged-kept-elsewhere-'));
      fs.chmodSync(folder, 0o755);
      const real = fs.realpathSync(folder);
      if (othersCanRenameIn(fs, real, process.platform, process.platform === 'darwin' ? undefined : false) !== undefined) return t.skip('this checkout is in a folder another account can rename in');
      let helpers = 0;
      const start = childProcess.spawnSync;
      t.mock.method(childProcess, 'spawnSync', ((...args: unknown[]) => {
        if (args[0] === process.execPath) helpers++;
        return (start as (...given: unknown[]) => unknown)(...args);
      }) as typeof childProcess.spawnSync);
      for (const volume of ['as it is', 'kept elsewhere'] as const) {
        const basePath = path.join(folder, `${volume === 'as it is' ? 'own' : 'kept'}.db`);
        fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
        const elsewhere = volume !== 'as it is';
        // As such a volume answers: NFS by its statfs number on Linux; on macOS a kind of its own that the system does not mark local.
        volumeKinds.of = () => (elsewhere ? { kind: 'nfs', local: false } : { kind: 'apfs', local: true });
        const opened: Array<[string, unknown]> = [];
        const watched = watching((file, flags) => { opened.push([file, flags]); });
        const files = new Proxy(watched, {
          get(given, key) {
            if (key !== 'statfsSync') return Reflect.get(given, key);
            return (file: fs.PathLike, options?: fs.StatFsOptions) => {
              const stats = fs.statfsSync(file, options);
              return elsewhere && String(file) === real ? { ...stats, type: 0x6969 } : stats;
            };
          }
        });
        helpers = 0;

        const result = await writePagedWritableOverlayToFile(files, basePath, basePath, snapshotFor(basePath), undefined, acquireFixtureWriteLock);

        assert.deepStrictEqual(reopenOf(result), { requiresReopen: true }, volume);
        assert.deepStrictEqual(fs.readFileSync(basePath), Buffer.from([9, 8, 7, 6, 5, 6, 7, 8]), volume);
        assert.strictEqual(opened.length, 1, volume);
        if (!elsewhere) {
          assert.deepStrictEqual([fs.realpathSync(path.dirname(opened[0][0])), opened[0][1]], [real, 'wx'], volume);
          assert.strictEqual(helpers, 0, volume);
        } else if (throughDescriptor) {
          assert.match(opened[0][0], /^\/proc\/self\/fd\/\d+\/\.kept\.db\.sqlite-explorer-[-0-9a-f]+\.tmp$/, volume);
          assert.strictEqual(helpers, 0, volume);
        } else {
          assert.strictEqual(fs.realpathSync(path.dirname(opened[0][0])), real, volume);
          assert.strictEqual(opened[0][1], madeByHelper, volume);
          // One makes the copy, one renames it.
          assert.strictEqual(helpers, 2, volume);
        }
      }
      assert.deepStrictEqual(fs.readdirSync(folder).sort(), ['kept.db', 'own.db']);
    });

    it(`makes its copy only in the folder it took hold of${route}`, async (t) => {
      stagedSnapshotAccess.throughDescriptor = throughDescriptor;
      t.after(() => { stagedSnapshotAccess.throughDescriptor = true; });
      const { open, inner, basePath } = inOpenFolder('paged-swapped');
      const away = path.join(open, 'inner-away');
      // Once the save has opened the database's folder: that folder moved away, and another under its name.
      const files = watching(() => undefined, () => {
        if (fs.existsSync(away)) return;
        fs.renameSync(inner, away);
        fs.mkdirSync(inner, { mode: 0o777 });
      });

      await assert.rejects(
        writePagedWritableOverlayToFile(files, basePath, basePath, snapshotFor(basePath), undefined, acquireFixtureWriteLock),
        // Whichever look meets the other folder first: the one for the copy, or the one at the database itself.
        /Save target changed on disk; retry the save\.|Database file changed on disk; reload the document\./
      );

      assert.deepStrictEqual(fs.readdirSync(inner), [], 'nothing of the save is in the folder put there');
      assert.deepStrictEqual(fs.readdirSync(away), ['base.db'], 'and nothing is left beside the database');
      assert.deepStrictEqual(fs.readFileSync(path.join(away, 'base.db')), Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]));
    });

    it(`writes into no other file than the one the helper process made${route}`, { skip: throughDescriptor && 'only where no path through a descriptor is to be had' }, async (t) => {
      stagedSnapshotAccess.throughDescriptor = throughDescriptor;
      t.after(() => { stagedSnapshotAccess.throughDescriptor = true; });
      const { open, inner, basePath } = inOpenFolder('paged-other-file');
      const away = path.join(open, 'inner-away');
      // Once the helper process has made the copy: the database's folder moved away, and another
      // under its name that holds a file of the copy's name, which this account may write.
      const start = childProcess.spawnSync;
      t.mock.method(childProcess, 'spawnSync', ((...args: unknown[]) => {
        const answer = (start as (...given: unknown[]) => unknown)(...args);
        if (args[0] === process.execPath) {
          const copy = fs.readdirSync(inner).find((name) => name.endsWith('.tmp'))!;
          fs.renameSync(inner, away);
          fs.mkdirSync(inner, { mode: 0o777 });
          fs.writeFileSync(path.join(inner, copy), 'theirs', { mode: 0o666 });
        }
        return answer;
      }) as typeof childProcess.spawnSync);

      await assert.rejects(
        writePagedWritableOverlayToFile(fs, basePath, basePath, snapshotFor(basePath), undefined, acquireFixtureWriteLock),
        /Save target changed on disk; retry the save\./
      );

      const theirs = fs.readdirSync(inner);
      assert.strictEqual(theirs.length, 1);
      assert.strictEqual(fs.readFileSync(path.join(inner, theirs[0]), 'utf8'), 'theirs', 'the other file is as it was');
      assert.deepStrictEqual(fs.readFileSync(path.join(away, 'base.db')), Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]));
    });

    it(`fails when the helper process cannot be run${route}`, { skip: throughDescriptor && 'only where no path through a descriptor is to be had' }, async (t) => {
      stagedSnapshotAccess.throughDescriptor = throughDescriptor;
      t.after(() => { stagedSnapshotAccess.throughDescriptor = true; });
      const { inner, basePath } = inOpenFolder('paged-no-helper');
      const start = childProcess.spawnSync;
      t.mock.method(childProcess, 'spawnSync', ((...args: unknown[]) => (args[0] === process.execPath
        ? { error: Object.assign(new Error('spawnSync ENOENT'), { code: 'ENOENT' }), status: null, stdout: '', stderr: '' }
        : (start as (...given: unknown[]) => unknown)(...args))) as typeof childProcess.spawnSync);
      const opened: string[] = [];

      await assert.rejects(
        writePagedWritableOverlayToFile(watching((file) => { opened.push(file); }), basePath, basePath, snapshotFor(basePath), undefined, acquireFixtureWriteLock),
        /The save could not make its file beside the destination: the helper process failed/
      );

      assert.deepStrictEqual(opened, []);
      assert.deepStrictEqual(fs.readdirSync(inner), ['base.db']);
      assert.deepStrictEqual(fs.readFileSync(basePath), Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]));
    });

    it(`replaces nothing once the folder under the destination's path is another than the one resolved${route}`, async (t) => {
      stagedSnapshotAccess.throughDescriptor = throughDescriptor;
      t.after(() => { stagedSnapshotAccess.throughDescriptor = true; });
      const { open, inner, basePath } = inOpenFolder('paged-other-folder');
      const away = path.join(open, 'inner-away');
      // The database's folder replaced by another during the save.
      const files = watching((file) => {
        if (fs.existsSync(away)) return;
        const copy = path.basename(file);
        fs.renameSync(inner, away);
        fs.mkdirSync(inner, { mode: 0o777 });
        fs.symlinkSync(path.join(away, 'base.db'), path.join(inner, 'base.db'));
        if (fs.existsSync(path.join(away, copy))) fs.linkSync(path.join(away, copy), path.join(inner, copy));
      });

      await assert.rejects(
        writePagedWritableOverlayToFile(files, basePath, basePath, snapshotFor(basePath), undefined, acquireFixtureWriteLock),
        /Save target changed on disk; retry the save\./
      );

      assert.deepStrictEqual(fs.readdirSync(inner), ['base.db'], 'nothing of the save is in the other folder');
      assert.strictEqual(fs.lstatSync(path.join(inner, 'base.db')).isSymbolicLink(), true);
      assert.deepStrictEqual(fs.readFileSync(path.join(away, 'base.db')), Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]));
    });

    it(`makes no copy in a folder other than the one a new destination's path led to${route}`, async (t) => {
      stagedSnapshotAccess.throughDescriptor = throughDescriptor;
      t.after(() => { stagedSnapshotAccess.throughDescriptor = true; });
      const basePath = path.join(fixtureDir, `new-name-elsewhere-${throughDescriptor}.db`);
      fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
      const { open, inner } = inOpenFolder('paged-new-name');
      const away = path.join(open, 'inner-away');
      const folder = fs.realpathSync(inner);
      const made: string[] = [];
      // The new name's folder replaced by another during the save.
      const files = calling((call, file, given) => {
        if (makesCopy(call, given)) made.push(file);
        if (call !== 'open' || given !== (fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0)) || file !== folder || fs.existsSync(away)) return;
        fs.renameSync(inner, away);
        fs.mkdirSync(inner, { mode: 0o777 });
      });

      await assert.rejects(
        writePagedWritableOverlayToFile(files, basePath, path.join(inner, 'new.db'), snapshotFor(basePath), undefined, acquireFixtureWriteLock),
        /Save target changed on disk; retry the save\./
      );

      assert.deepStrictEqual(made, [], 'no copy was made');
      assert.deepStrictEqual(fs.readdirSync(inner), []);
      assert.deepStrictEqual(fs.readdirSync(away), ['base.db']);
    });

    it(`makes no copy in a folder it cannot open other than the one the path led to${route}`, { skip: ROOT }, async (t) => {
      stagedSnapshotAccess.throughDescriptor = throughDescriptor;
      t.after(() => { stagedSnapshotAccess.throughDescriptor = true; });
      const { open, inner, basePath } = inOpenFolder('paged-closed-other');
      const away = path.join(open, 'inner-away');
      const folder = fs.realpathSync(inner);
      const made: string[] = [];
      // The database's folder replaced during the save by one it cannot open.
      const files = calling((call, file, given) => {
        if (makesCopy(call, given)) made.push(file);
        if (call !== 'open' || given !== (fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0)) || file !== folder || fs.existsSync(away)) return;
        fs.renameSync(inner, away);
        fs.mkdirSync(inner);
        fs.symlinkSync(path.join(away, 'base.db'), path.join(inner, 'base.db'));
        fs.chmodSync(inner, 0o333);
      });
      t.after(() => { fs.chmodSync(inner, 0o755); });

      await assert.rejects(
        writePagedWritableOverlayToFile(files, basePath, basePath, snapshotFor(basePath), undefined, acquireFixtureWriteLock),
        /Save target changed on disk; retry the save\./
      );

      fs.chmodSync(inner, 0o755);
      assert.deepStrictEqual(made, [], 'no copy was made');
      assert.deepStrictEqual(fs.readdirSync(inner), ['base.db']);
      assert.strictEqual(fs.lstatSync(path.join(inner, 'base.db')).isSymbolicLink(), true);
      assert.deepStrictEqual(fs.readFileSync(path.join(away, 'base.db')), Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]));
    });

    it(`saves into a folder it cannot open, where another account can rename on the way to it${route}`, { skip: ROOT }, async (t) => {
      stagedSnapshotAccess.throughDescriptor = throughDescriptor;
      t.after(() => { stagedSnapshotAccess.throughDescriptor = true; });
      const { inner, basePath } = inOpenFolder('paged-closed-own');
      const elsewhere = path.join(fixtureDir, `closed-own-elsewhere-${throughDescriptor}.db`);
      fs.writeFileSync(elsewhere, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
      // Entered and written, not read.
      fs.chmodSync(inner, 0o333);
      t.after(() => { fs.chmodSync(inner, 0o755); });
      const log: string[] = [];
      const logger = (_level: 'warn', message: string): void => { log.push(message); };

      const inPlace = await writePagedWritableOverlayToFile(fs, basePath, basePath, snapshotFor(basePath), logger, acquireFixtureWriteLock);
      const newName = await writePagedWritableOverlayToFile(fs, elsewhere, path.join(inner, 'new.db'), snapshotFor(elsewhere), logger, acquireFixtureWriteLock);

      fs.chmodSync(inner, 0o755);
      assert.deepStrictEqual(reopenOf(inPlace), { requiresReopen: true });
      assert.deepStrictEqual(reopenOf(newName), { requiresReopen: false });
      assert.deepStrictEqual(fs.readFileSync(basePath), Buffer.from([9, 8, 7, 6, 5, 6, 7, 8]));
      assert.deepStrictEqual(fs.readFileSync(path.join(inner, 'new.db')), Buffer.from([9, 8, 7, 6, 5, 6, 7, 8]));
      assert.deepStrictEqual(fs.readdirSync(inner).sort(), ['base.db', 'new.db']);
      // A folder that cannot be opened cannot be flushed, as before.
      assert.deepStrictEqual(log, Array(2).fill('Paged save replaced the database, but parent-directory durability is unsupported or unavailable:'));
    });

    it(`makes no copy in a folder that does not hold the destination's file${route}`, async (t) => {
      stagedSnapshotAccess.throughDescriptor = throughDescriptor;
      t.after(() => { stagedSnapshotAccess.throughDescriptor = true; });
      const { open, inner, basePath } = inOpenFolder('paged-entry-folder');
      const away = path.join(open, 'inner-away');
      const other = path.join(open, 'other');
      // A second folder.
      fs.mkdirSync(other, { mode: 0o777 });
      fs.symlinkSync(path.join(away, 'base.db'), path.join(other, 'base.db'));
      const database = fs.realpathSync(basePath);
      const put = (which: 'other' | 'own'): void => {
        if (which === 'other' && !fs.existsSync(away)) {
          fs.renameSync(inner, away);
          fs.renameSync(other, inner);
        } else if (which === 'own' && fs.existsSync(away)) {
          fs.renameSync(inner, other);
          fs.renameSync(away, inner);
        }
      };
      let stats = 0;
      const made: string[] = [];
      // The two folders exchanged during the save.
      const files = calling((call, file, given) => {
        if (makesCopy(call, given)) made.push(file);
        if (call === 'stat' && file === database && ++stats === 2) put('other');
        if (call === 'lstat' && file === database) put('own');
        if (call === 'open' && given === (fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0)) && file === path.dirname(database)) put('other');
      });

      await assert.rejects(
        writePagedWritableOverlayToFile(files, basePath, basePath, snapshotFor(basePath), undefined, acquireFixtureWriteLock),
        /Save target changed on disk; retry the save\./
      );

      assert.deepStrictEqual(made, [], 'no copy was made');
      assert.deepStrictEqual(fs.readdirSync(inner), ['base.db']);
      assert.strictEqual(fs.lstatSync(path.join(inner, 'base.db')).isSymbolicLink(), true);
      assert.deepStrictEqual(fs.readFileSync(path.join(away, 'base.db')), Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]));
    });

    for (const [holding, put] of [
      ['a link to a file in another folder', (folder: string, theirs: string): void => fs.symlinkSync(theirs, path.join(folder, 'base.db'))],
      ['a file of that name', (folder: string): void => fs.writeFileSync(path.join(folder, 'base.db'), 'theirs')],
      ['nothing of that name', (): void => undefined]
    ] as const) {
      it(`saves under the name it opened only onto the file it opened, not onto ${holding} in another folder at its path${route}`, async (t) => {
        stagedSnapshotAccess.throughDescriptor = throughDescriptor;
        t.after(() => { stagedSnapshotAccess.throughDescriptor = true; });
        const { open, inner, basePath } = inOpenFolder('paged-same-name');
        const away = path.join(open, 'inner-away');
        const theirs = path.join(open, 'theirs');
        fs.mkdirSync(theirs, { mode: 0o777 });
        fs.writeFileSync(path.join(theirs, 'their.db'), 'theirs');
        let realpaths = 0;
        const made: string[] = [];
        // The database's folder replaced by another during the save.
        const files = calling((call, file, given) => {
          if (makesCopy(call, given)) made.push(file);
          if (call !== 'realpath' || file !== basePath || ++realpaths !== 2) return;
          fs.renameSync(inner, away);
          fs.mkdirSync(inner, { mode: 0o777 });
          put(inner, path.join(theirs, 'their.db'));
        });
        const before = fs.readdirSync(theirs);

        await assert.rejects(
          writePagedWritableOverlayToFile(files, basePath, basePath, snapshotFor(basePath), undefined, acquireFixtureWriteLock),
          /Database file changed on disk; reload the document\./
        );

        assert.deepStrictEqual(made, [], 'no copy was made');
        assert.deepStrictEqual(fs.readdirSync(theirs), before);
        assert.strictEqual(fs.readFileSync(path.join(theirs, 'their.db'), 'utf8'), 'theirs');
        assert.deepStrictEqual(fs.readdirSync(inner), holding === 'nothing of that name' ? [] : ['base.db']);
        assert.deepStrictEqual(fs.readFileSync(path.join(away, 'base.db')), Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]));
      });
    }

    it(`looks at the destination in the folder it holds open right before it renames onto it${route}`, { skip: !throughDescriptor && 'only where a path through a descriptor is to be had' }, async (t) => {
      stagedSnapshotAccess.throughDescriptor = throughDescriptor;
      t.after(() => { stagedSnapshotAccess.throughDescriptor = true; });
      const elsewhere = path.join(fixtureDir, `held-look-elsewhere-${throughDescriptor}.db`);
      fs.writeFileSync(elsewhere, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
      const { open, inner } = inOpenFolder('paged-held-look');
      const away = path.join(open, 'inner-away');
      const target = path.join(fs.realpathSync(inner), 'new.db');
      // A file made under the new name, and the folder replaced by another, during the save.
      const files = new Proxy(fs, {
        get(real, key) {
          if (key !== 'lstatSync') return Reflect.get(real, key);
          return (file: fs.PathLike, ...rest: unknown[]) => {
            if (String(file) === target && !fs.existsSync(away)) {
              fs.writeFileSync(target, 'made by another program');
              fs.renameSync(inner, away);
              fs.mkdirSync(inner, { mode: 0o777 });
            }
            return (fs.lstatSync as (...given: unknown[]) => unknown)(file, ...rest);
          };
        }
      });

      await assert.rejects(
        writePagedWritableOverlayToFile(files, elsewhere, target, snapshotFor(elsewhere), undefined, acquireFixtureWriteLock),
        /Save target appeared on disk during save; retry the save\./
      );

      assert.strictEqual(fs.readFileSync(path.join(away, 'new.db'), 'utf8'), 'made by another program');
      assert.deepStrictEqual(fs.readdirSync(inner), []);
    });

    it(`names the destination by its path when its rename is refused${route}`, { skip: ROOT }, async (t) => {
      stagedSnapshotAccess.throughDescriptor = throughDescriptor;
      t.after(() => { stagedSnapshotAccess.throughDescriptor = true; });
      const { inner, basePath } = inOpenFolder('paged-refused-rename');
      // The folder read-only while the copy is renamed.
      const files = new Proxy(fs, {
        get(real, key) {
          if (key !== 'renameSync') return Reflect.get(real, key);
          return (from: fs.PathLike, to: fs.PathLike): void => {
            fs.chmodSync(inner, 0o555);
            try {
              fs.renameSync(from, to);
            } finally {
              fs.chmodSync(inner, 0o755);
            }
          };
        }
      });
      const start = childProcess.spawnSync;
      t.mock.method(childProcess, 'spawnSync', ((...args: unknown[]) => {
        const renaming = args[0] === process.execPath && String((args[1] as string[])[1]).includes('renameSync');
        if (renaming) fs.chmodSync(inner, 0o555);
        try {
          return (start as (...given: unknown[]) => unknown)(...args);
        } finally {
          if (renaming) fs.chmodSync(inner, 0o755);
        }
      }) as typeof childProcess.spawnSync);

      const log: string[] = [];

      await assert.rejects(
        writePagedWritableOverlayToFile(files, basePath, basePath, snapshotFor(basePath), (_level, message) => { log.push(message); }, acquireFixtureWriteLock),
        (error: Error) => {
          // Both ends named by their paths, as where the rename goes by name.
          const quoted = (text: string): string => text.replace(/[.*+?^$()|[\]{}\\]/g, '\\$&');
          const folder = fs.realpathSync(inner);
          const from = throughDescriptor ? '/proc/self/fd/\\d+' : quoted(folder);
          assert.match(error.message, new RegExp(
            `^Failed to save paged database '${quoted(basePath)}': EACCES: permission denied, rename '${from}/\\.base\\.db\\.sqlite-explorer-[-0-9a-f]+\\.tmp' -> '${quoted(path.join(folder, 'base.db'))}'$`
          ));
          return true;
        }
      );

      // Refused where it was tried, and not tried again another way.
      assert.deepStrictEqual(log, []);
      assert.deepStrictEqual(fs.readdirSync(inner), ['base.db']);
      assert.deepStrictEqual(fs.readFileSync(basePath), Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]));
    });

    it(`renames its copy onto the destination in the folder it holds open${route}`, async (t) => {
      stagedSnapshotAccess.throughDescriptor = throughDescriptor;
      t.after(() => { stagedSnapshotAccess.throughDescriptor = true; });
      const { open, inner, basePath } = inOpenFolder('paged-held-rename');
      const away = path.join(open, 'inner-away');
      const other = path.join(open, 'other');
      const folder = fs.realpathSync(inner);
      // A second folder.
      fs.mkdirSync(other, { mode: 0o777 });
      fs.symlinkSync(path.join(away, 'base.db'), path.join(other, 'base.db'));
      // The two folders exchanged as the copy is renamed.
      const files = new Proxy(fs, {
        get(real, key) {
          if (key !== 'renameSync') return Reflect.get(real, key);
          return (from: fs.PathLike, to: fs.PathLike): void => {
            const source = path.join(fs.realpathSync(path.dirname(String(from))), path.basename(String(from)));
            fs.renameSync(inner, away);
            fs.renameSync(other, inner);
            fs.renameSync(path.dirname(source) === folder ? path.join(away, path.basename(source)) : source, to);
          };
        }
      });
      const start = childProcess.spawnSync;
      t.mock.method(childProcess, 'spawnSync', ((...args: unknown[]) => {
        const given = args[1] as string[];
        if (args[0] === process.execPath && String(given[1]).includes('renameSync')) {
          const at = 'let r=null;try{fs.renameSync(';
          assert.ok(given[1].includes(at));
          const exchange = `fs.renameSync(${JSON.stringify(inner)},${JSON.stringify(away)});fs.renameSync(${JSON.stringify(other)},${JSON.stringify(inner)});`;
          args[1] = [given[0], given[1].replace(at, () => exchange + at), ...given.slice(2)];
        }
        return (start as (...all: unknown[]) => unknown)(...args);
      }) as typeof childProcess.spawnSync);

      const result = await writePagedWritableOverlayToFile(files, basePath, basePath, snapshotFor(basePath), undefined, acquireFixtureWriteLock);

      assert.deepStrictEqual(reopenOf(result), { requiresReopen: true });
      assert.deepStrictEqual(fs.readdirSync(away), ['base.db']);
      assert.deepStrictEqual(fs.readFileSync(path.join(away, 'base.db')), Buffer.from([9, 8, 7, 6, 5, 6, 7, 8]), 'the folder held has the saved database');
      assert.deepStrictEqual(fs.readdirSync(inner), ['base.db'], 'nothing of the save is in the other folder');
      assert.strictEqual(fs.lstatSync(path.join(inner, 'base.db')).isSymbolicLink(), true);
    });

    it(`puts its copy in place only in the folder it made it in${route}`, async (t) => {
      stagedSnapshotAccess.throughDescriptor = throughDescriptor;
      t.after(() => { stagedSnapshotAccess.throughDescriptor = true; });
      const { open, inner, basePath } = inOpenFolder('paged-named-copy');
      const away = path.join(open, 'inner-away');
      const other = path.join(open, 'other');
      fs.mkdirSync(other, { mode: 0o777 });
      fs.symlinkSync(path.join(away, 'base.db'), path.join(other, 'base.db'));
      // The two folders exchanged as the copy is renamed.
      const exchange = (copy: string): void => {
        if (fs.existsSync(away)) return;
        fs.writeFileSync(path.join(other, copy), 'theirs');
        fs.renameSync(inner, away);
        fs.renameSync(other, inner);
      };
      const files = new Proxy(fs, {
        get(real, key) {
          if (key !== 'renameSync') return Reflect.get(real, key);
          return (from: fs.PathLike, to: fs.PathLike): void => {
            exchange(path.basename(String(from)));
            fs.renameSync(from, to);
          };
        }
      });
      const start = childProcess.spawnSync;
      t.mock.method(childProcess, 'spawnSync', ((...args: unknown[]) => {
        const given = args[1] as string[];
        const values = helperValues(args[2]);
        if (args[0] === process.execPath && String(given[1]).includes('renameSync')) exchange(values[values.length - 5]);
        return (start as (...all: unknown[]) => unknown)(...args);
      }) as typeof childProcess.spawnSync);

      const saving = writePagedWritableOverlayToFile(files, basePath, basePath, snapshotFor(basePath), undefined, acquireFixtureWriteLock);

      if (throughDescriptor) {
        // Renamed through the descriptor, in the folder held.
        assert.deepStrictEqual(reopenOf(await saving), { requiresReopen: true });
        assert.deepStrictEqual(fs.readFileSync(path.join(away, 'base.db')), Buffer.from([9, 8, 7, 6, 5, 6, 7, 8]));
        assert.deepStrictEqual(fs.readdirSync(away), ['base.db']);
        const theirs = fs.readdirSync(inner).filter((name) => name !== 'base.db');
        assert.strictEqual(theirs.length, 1);
        assert.strictEqual(fs.readFileSync(path.join(inner, theirs[0]), 'utf8'), 'theirs');
      } else {
        // The helper process finds that its working folder is not the one the copy was made in.
        await assert.rejects(saving, /Save target changed on disk; retry the save\./);
        assert.deepStrictEqual(fs.readFileSync(path.join(away, 'base.db')), Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]));
      }
      assert.strictEqual(fs.lstatSync(path.join(inner, 'base.db')).isSymbolicLink(), true, 'the other folder\'s link is as it was');
    });

    it(`looks at an existing destination from the folder it holds open right before it renames onto it${route}`, async (t) => {
      stagedSnapshotAccess.throughDescriptor = throughDescriptor;
      t.after(() => { stagedSnapshotAccess.throughDescriptor = true; });
      const elsewhere = path.join(fixtureDir, `held-existing-elsewhere-${throughDescriptor}.db`);
      fs.writeFileSync(elsewhere, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
      const { inner } = inOpenFolder('paged-held-existing');
      const target = path.join(fs.realpathSync(inner), 'other.db');
      fs.writeFileSync(target, 'before');
      const recorded = fs.statSync(target, { bigint: true });
      let last = false;
      let replaced = false;
      // The file under the destination's name replaced by another before the rename.
      const files = new Proxy(fs, {
        get(real, key) {
          if (key === 'lstatSync') {
            return (file: fs.PathLike, ...rest: unknown[]) => {
              if (String(file).endsWith('.tmp')) last = true;
              return (fs.lstatSync as (...given: unknown[]) => unknown)(file, ...rest);
            };
          }
          if (key !== 'statSync') return Reflect.get(real, key);
          return (file: fs.PathLike, ...rest: unknown[]) => {
            if (String(file) !== target || !last) return (fs.statSync as (...given: unknown[]) => unknown)(file, ...rest);
            if (!replaced) {
              replaced = true;
              fs.writeFileSync(`${target}.other`, 'made by another program');
              fs.renameSync(`${target}.other`, target);
            }
            return recorded;
          };
        }
      });

      await assert.rejects(
        writePagedWritableOverlayToFile(files, elsewhere, target, snapshotFor(elsewhere), undefined, acquireFixtureWriteLock),
        /Save target changed on disk; retry the save\./
      );

      assert.strictEqual(replaced, true);
      assert.strictEqual(fs.readFileSync(target, 'utf8'), 'made by another program');
      assert.deepStrictEqual(fs.readdirSync(inner).sort(), ['base.db', 'other.db']);
    });

    /**
     * The real helper process, run as each arm of a test says: 'stopped' has it stopped by a
     * signal, 'cannot enter' has the folder fail
     * to be entered with an error of the filesystem's, 'past its time' has it run past a shorter
     * time than its own, and 'long name' calls \`during\` before it runs and \`after\` once it has
     * ended. Only the helper whose script holds \`marker\` is changed.
     */
    const runningHelper = (t: { mock: { method: (...given: never[]) => unknown } }, marker: string, arm: () => string, during = (): void => undefined, after = (): void => undefined): { started: number } => {
      // How often the helper changed here is started.
      const counted = { started: 0 };
      const start = childProcess.spawnSync;
      t.mock.method(childProcess as never, 'spawnSync' as never, ((...args: unknown[]) => {
        const given = [...(args[1] as string[])];
        const options = { ...(args[2] as object) };
        const changed = args[0] === process.execPath && String(given[1]).includes(marker);
        if (changed) counted.started++;
        if (changed && arm() === 'stopped') given[1] = "process.kill(process.pid,'SIGKILL');" + given[1];
        if (changed && arm() === 'cannot enter') {
          given[1] = "process.chdir=()=>{throw Object.assign(new Error('EIO: i/o error, chdir'),{code:'EIO'})};" + given[1];
        }
        if (changed && arm() === 'past its time') {
          given[1] = 'const t=Date.now();while(Date.now()-t<5000);' + given[1];
          Object.assign(options, { timeout: 300 });
        }
        if (changed && arm() === 'long name') during();
        try {
          return (start as (...all: unknown[]) => unknown)(args[0], given, options);
        } finally {
          if (changed && arm() === 'long name') after();
        }
      }) as never);
      return counted;
    };

    /** A helper process that started, and how its failure is said; none where the save finds its target changed after it. */
    const started = [
      ['cannot enter', 'EIO: i\\/o error, chdir'],
      ['past its time', 'spawnSync .* ETIMEDOUT'],
      ['stopped', 'it was stopped by SIGKILL'],
      ['long name', undefined]
    ] as const;
    /** What refuses the save after a helper of started: the one that makes the copy, or the one that puts it in place. */
    const refusalOf = (failure: string | undefined, makes: boolean): RegExp => (failure === undefined
      ? /Save target changed on disk; retry the save\./
      : new RegExp(`the helper process failed \\(${failure}\\)\\.${makes ? ' The file was not changed\\.' : ''} Retry the save\\.$`));

    for (const [arm, failure] of started) {
      it(`makes no copy by name in a folder it cannot open once the helper process has started (${arm})${route}`, { skip: ROOT }, async (t) => {
        stagedSnapshotAccess.throughDescriptor = throughDescriptor;
        t.after(() => { stagedSnapshotAccess.throughDescriptor = true; });
        const { open, inner, basePath } = inOpenFolder(`paged-started-${arm.replace(/ /g, '-')}`);
        const away = path.join(open, 'inner-away');
        const other = path.join(open, 'other');
        fs.mkdirSync(other, { mode: 0o777 });
        const helper = runningHelper(t, 'O_CREAT', () => arm, () => {
          fs.renameSync(inner, away);
          fs.symlinkSync('x'.repeat(300), inner);
        }, () => {
          fs.unlinkSync(inner);
          fs.renameSync(other, inner);
        });
        // Entered and written, not read.
        fs.chmodSync(inner, 0o333);
        t.after(() => {
          for (const folder of [inner, away]) if (fs.existsSync(folder)) fs.chmodSync(folder, 0o755);
        });
        const opened: Array<[string, unknown]> = [];
        const log: string[] = [];

        await assert.rejects(
          writePagedWritableOverlayToFile(watching((file, flags) => { opened.push([file, flags]); }), basePath, basePath, snapshotFor(basePath), (_level, message) => { log.push(message); }, acquireFixtureWriteLock),
          refusalOf(failure, true)
        );

        // A helper process that was made is not started again.
        assert.strictEqual(helper.started, 1);
        assert.deepStrictEqual(opened.filter(([, flags]) => flags === 'wx'), [], 'nothing is made by name');
        assert.deepStrictEqual(log, []);
        const own = fs.existsSync(away) ? away : inner;
        fs.chmodSync(own, 0o755);
        assert.deepStrictEqual(fs.readdirSync(own), ['base.db']);
        assert.deepStrictEqual(fs.readFileSync(path.join(own, 'base.db')), Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]));
        if (own === away) assert.deepStrictEqual(fs.readdirSync(inner), [], 'nothing is in the other folder');
      });
    }

    it(`says why it cannot make its copy in a folder it can neither open nor write, as by name${route}`, { skip: ROOT }, async (t) => {
      stagedSnapshotAccess.throughDescriptor = throughDescriptor;
      t.after(() => { stagedSnapshotAccess.throughDescriptor = true; });
      const { inner, basePath } = inOpenFolder('paged-closed-unwritable');
      const folder = fs.realpathSync(inner);
      // Entered only.
      fs.chmodSync(inner, 0o111);
      t.after(() => { fs.chmodSync(inner, 0o755); });
      const log: string[] = [];

      await assert.rejects(
        writePagedWritableOverlayToFile(fs, basePath, basePath, snapshotFor(basePath), (_level, message) => { log.push(message); }, acquireFixtureWriteLock),
        (error: Error) => {
          const quoted = (text: string): string => text.replace(/[.*+?^$()|[\]{}\\]/g, '\\$&');
          assert.match(error.message, new RegExp(
            `^Failed to save paged database '${quoted(basePath)}': EACCES: permission denied, open '${quoted(folder)}/\\.base\\.db\\.sqlite-explorer-[-0-9a-f]+\\.tmp'$`
          ));
          assert.strictEqual((error.cause as { code?: unknown }).code, 'EACCES');
          return true;
        }
      );

      assert.deepStrictEqual(log, []);
      fs.chmodSync(inner, 0o755);
      assert.deepStrictEqual(fs.readdirSync(inner), ['base.db']);
    });

    for (const [arm, failure] of started) {
      it(`does not put its copy in place by name once the helper process has started (${arm})${route}`, { skip: throughDescriptor && 'only where no path through a descriptor is to be had' }, async (t) => {
        stagedSnapshotAccess.throughDescriptor = throughDescriptor;
        t.after(() => { stagedSnapshotAccess.throughDescriptor = true; });
        const { open, inner, basePath } = inOpenFolder(`paged-rename-started-${arm.replace(/ /g, '-')}`);
        const away = path.join(open, 'inner-away');
        const helper = runningHelper(t, 'renameSync', () => arm, () => {
          fs.renameSync(inner, away);
          fs.symlinkSync('x'.repeat(300), inner);
        }, () => {
          fs.unlinkSync(inner);
          fs.renameSync(away, inner);
        });
        const log: string[] = [];

        await assert.rejects(
          writePagedWritableOverlayToFile(fs, basePath, basePath, snapshotFor(basePath), (_level, message) => { log.push(message); }, acquireFixtureWriteLock),
          refusalOf(failure, false)
        );

        // A helper process that was made is not started again.
        assert.strictEqual(helper.started, 1);
        assert.deepStrictEqual(log, []);
        assert.deepStrictEqual(fs.readdirSync(inner), ['base.db']);
        assert.deepStrictEqual(fs.readFileSync(basePath), Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]));
      });
    }

    it(`takes its copy as put in place where the helper process that renamed it ends without its answer${route}`, { skip: throughDescriptor && 'only where no path through a descriptor is to be had' }, async (t) => {
      stagedSnapshotAccess.throughDescriptor = throughDescriptor;
      t.after(() => { stagedSnapshotAccess.throughDescriptor = true; });
      const { inner, basePath } = inOpenFolder('paged-rename-ended');
      const start = childProcess.spawnSync;
      let ended = 0;
      t.mock.method(childProcess as never, 'spawnSync' as never, ((...args: unknown[]) => {
        const result = (start as (...all: unknown[]) => childProcess.SpawnSyncReturns<string>)(...args);
        if (args[0] !== process.execPath || !String((args[1] as string[])[1]).includes('renameSync')) return result;
        ended++;
        // As one stopped once it renamed, before it answered.
        return { ...result, status: null, signal: 'SIGKILL', stdout: '' };
      }) as never);

      await writePagedWritableOverlayToFile(fs, basePath, basePath, snapshotFor(basePath), undefined, acquireFixtureWriteLock);

      assert.strictEqual(ended, 1);
      assert.deepStrictEqual(fs.readFileSync(basePath), Buffer.from([9, 8, 7, 6, 5, 6, 7, 8]));
      assert.deepStrictEqual(fs.readdirSync(inner), ['base.db']);
    });

    it(`makes its copy by name where only the volume's kind sent it to a helper process that cannot be started, once it is asked again${route}`, { skip: throughDescriptor && 'only where no path through a descriptor is to be had' }, async (t) => {
      stagedSnapshotAccess.throughDescriptor = throughDescriptor;
      const kindOf = volumeKinds.of;
      t.after(() => { stagedSnapshotAccess.throughDescriptor = true; volumeKinds.of = kindOf; });
      // As such a volume answers: NFS by its statfs number on Linux; on macOS a kind of its own that the system does not mark local.
      volumeKinds.of = () => ({ kind: 'nfs', local: false });
      const notThere = { error: Object.assign(new Error('spawnSync ENOENT'), { code: 'ENOENT' }), status: null, stdout: '', stderr: '' };
      const forNow = { error: Object.assign(new Error('spawnSync EAGAIN'), { code: 'EAGAIN' }), status: null, stdout: '', stderr: '' };
      // [which helper, its answer, helper starts, the line it logs (none: the save fails), whether the save cannot open the folder]
      for (const [which, answer, starts, line, closed] of [
        ['makes', notThere, 1, 'Paged save could not run its helper process to make its copy:', false],
        // A folder the save cannot open, where its rule shows no other account can rename: by name too.
        ['makes', notThere, 1, 'Paged save could not run its helper process to make its copy:', true],
        // Asked again twice first, as in any folder.
        ['makes', forNow, 3, 'Paged save could not run its helper process to make its copy:', false],
        ['renames', forNow, 4, 'Paged save could not run its helper process to put its copy in place:', false],
        // One that was made and failed has looked at the folders: the save fails, as in any folder.
        ['makes', { pid: 1234, status: 4, stdout: '', stderr: 'EACCES: permission denied' }, 1, undefined, false]
      ] as const) {
        if (closed && ROOT) continue;
        const label = `${which}${closed ? ' (folder not opened)' : ''}: ${JSON.stringify(answer.stderr || answer.error?.message)}`;
        const folder = fs.mkdtempSync(path.join(fixtureDir, 'paged-kept-elsewhere-helper-'));
        fs.chmodSync(folder, 0o755);
        const real = fs.realpathSync(folder);
        if (othersCanRenameIn(fs, real, process.platform, process.platform === 'darwin' ? undefined : false) !== undefined) return t.skip('this checkout is in a folder another account can rename in');
        const basePath = path.join(folder, 'kept.db');
        fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
        const spawnSync = childProcess.spawnSync;
        let started = 0;
        t.mock.method(childProcess, 'spawnSync', ((...args: unknown[]) => {
          if (args[0] !== process.execPath) return (spawnSync as (...given: unknown[]) => unknown)(...args);
          started++;
          const renames = String((args[1] as unknown[])[1]).includes('renameSync');
          return (which === 'renames') === renames ? answer : (spawnSync as (...given: unknown[]) => unknown)(...args);
        }) as typeof childProcess.spawnSync);
        const files = new Proxy(fs, {
          get(given, key) {
            if (key !== 'statfsSync') return Reflect.get(given, key);
            return (file: fs.PathLike, options?: fs.StatFsOptions) => {
              const stats = fs.statfsSync(file, options);
              return String(file) === real ? { ...stats, type: 0x6969 } : stats;
            };
          }
        });
        const warned: string[] = [];
        // Entered and written, not read: its owner makes files in it, and the save cannot open it.
        if (closed) fs.chmodSync(folder, 0o300);
        // How often the save asked its lock whether it still holds the file.
        let asked = 0;
        const counted = () => ({ release() {}, stillHeld() { asked++; } });

        const result = await writePagedWritableOverlayToFile(files, basePath, basePath, snapshotFor(basePath), (_level, message) => { warned.push(String(message)); }, counted)
          .then((value) => value, (error: unknown) => error);
        t.mock.restoreAll();
        fs.chmodSync(folder, 0o755);

        assert.strictEqual(started, starts, label);
        // Before the rename helper's first start, before each start after a refused one, and before the rename by name.
        if (which === 'renames') assert.strictEqual(asked, 4, label);
        assert.deepStrictEqual(warned.filter((message) => /could not run its helper process/.test(message)), line ? [line] : [], `${label}: ${JSON.stringify(warned)}`);
        if (line) {
          assert.deepStrictEqual(reopenOf(result as { requiresReopen: boolean }), { requiresReopen: true }, label);
          assert.deepStrictEqual(fs.readFileSync(basePath), Buffer.from([9, 8, 7, 6, 5, 6, 7, 8]), label);
        } else {
          assert.match(String((result as Error).message), /the helper process failed/, label);
          assert.deepStrictEqual(fs.readFileSync(basePath), Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]), label);
        }
        assert.deepStrictEqual(fs.readdirSync(folder), ['kept.db'], label);
      }
    });

    it(`puts its copy in place only through the helper process, asked again where the system refuses to make it for now${route}`, { skip: throughDescriptor && 'only where no path through a descriptor is to be had' }, async (t) => {
      stagedSnapshotAccess.throughDescriptor = throughDescriptor;
      t.after(() => { stagedSnapshotAccess.throughDescriptor = true; });
      const { inner, basePath } = inOpenFolder('paged-no-rename-helper');
      let answers: unknown[] = [];
      let renames = 0;
      const start = childProcess.spawnSync;
      t.mock.method(childProcess, 'spawnSync', ((...args: unknown[]) => {
        if (args[0] !== process.execPath || !String((args[1] as string[])[1]).includes('renameSync')) return (start as (...given: unknown[]) => unknown)(...args);
        renames++;
        return answers.length > 0 ? answers.shift() : (start as (...given: unknown[]) => unknown)(...args);
      }) as typeof childProcess.spawnSync);
      const log: string[] = [];
      const logger = (_level: 'warn', message: string): void => { log.push(message); };
      const renamedByName = (): typeof fs => new Proxy(fs, {
        get(real, key) {
          if (key !== 'renameSync') return Reflect.get(real, key);
          return (...given: unknown[]) => { throw new Error(`renamed by name: ${given.join(' -> ')}`); };
        }
      });
      const refused = { error: Object.assign(new Error('spawnSync EAGAIN'), { code: 'EAGAIN' }), status: null, stdout: '', stderr: '' };

      // The helper process finds the folder or the destination other than the save resolved them.
      answers = [{ status: 5, stdout: '', stderr: '' }];
      await assert.rejects(
        writePagedWritableOverlayToFile(renamedByName(), basePath, basePath, snapshotFor(basePath), logger, acquireFixtureWriteLock),
        /Save target changed on disk; retry the save\./
      );
      assert.deepStrictEqual(fs.readFileSync(basePath), Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]));
      assert.deepStrictEqual(fs.readdirSync(inner), ['base.db']);
      assert.deepStrictEqual(log, []);

      // It cannot be made, each time it is asked: nothing is renamed by name, and the message says to retry.
      answers = [refused, refused, refused];
      renames = 0;
      await assert.rejects(
        writePagedWritableOverlayToFile(renamedByName(), basePath, basePath, snapshotFor(basePath), logger, acquireFixtureWriteLock),
        /Failed to save paged database '.*': The save could not put its file in place: the helper process failed \(spawnSync EAGAIN\)\. Retry the save\.$/
      );
      assert.strictEqual(renames, 3);
      assert.deepStrictEqual(fs.readFileSync(basePath), Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]));
      assert.deepStrictEqual(fs.readdirSync(inner), ['base.db']);
      assert.deepStrictEqual(log, []);

      // It is made and then fails with an error that would pass: it is not started again.
      answers = [{ ...refused, pid: 1234 }];
      renames = 0;
      await assert.rejects(
        writePagedWritableOverlayToFile(renamedByName(), basePath, basePath, snapshotFor(basePath), logger, acquireFixtureWriteLock),
        /The save could not put its file in place: the helper process failed \(spawnSync EAGAIN\)\. Retry the save\.$/
      );
      assert.strictEqual(renames, 1);
      assert.deepStrictEqual(fs.readFileSync(basePath), Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]));
      assert.deepStrictEqual(fs.readdirSync(inner), ['base.db']);
      assert.deepStrictEqual(log, []);

      // It can be made the second time it is asked: the save goes through it.
      answers = [refused];
      renames = 0;
      const result = await writePagedWritableOverlayToFile(renamedByName(), basePath, basePath, snapshotFor(basePath), logger, acquireFixtureWriteLock);

      assert.deepStrictEqual(reopenOf(result), { requiresReopen: true });
      assert.strictEqual(renames, 2);
      assert.deepStrictEqual(fs.readFileSync(basePath), Buffer.from([9, 8, 7, 6, 5, 6, 7, 8]));
      assert.deepStrictEqual(fs.readdirSync(inner), ['base.db']);
      assert.deepStrictEqual(log, []);
    });

    it(`waits for its helper processes without holding its thread${route}`, { skip: throughDescriptor && 'only where no path through a descriptor is to be had' }, async (t) => {
      stagedSnapshotAccess.throughDescriptor = throughDescriptor;
      t.after(() => { stagedSnapshotAccess.throughDescriptor = true; });
      const { inner, basePath } = inOpenFolder('paged-helper-thread');
      const start = helperAsInTheExtension(t);
      const scripts: string[] = [];
      helperProcess.start = (file, args, options) => {
        scripts.push(args[1]);
        // Each helper first waits 800 ms in its own process.
        return start(file, [args[0], `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 800);${args[1]}`], options);
      };
      let last = performance.now();
      let held = 0;
      const tick = setInterval(() => {
        const now = performance.now();
        held = Math.max(held, now - last);
        last = now;
      }, 5);
      let result: unknown;
      try {
        result = await writePagedWritableOverlayToFile(fs, basePath, basePath, snapshotFor(basePath), () => undefined, acquireFixtureWriteLock);
      } finally {
        clearInterval(tick);
      }

      assert.deepStrictEqual(reopenOf(result as { requiresReopen: boolean }), { requiresReopen: true });
      assert.deepStrictEqual(fs.readFileSync(basePath), Buffer.from([9, 8, 7, 6, 5, 6, 7, 8]));
      assert.deepStrictEqual(scripts.map((script) => script.includes('renameSync') ? 'renames' : script.includes('O_CREAT') ? 'makes' : 'other'), ['makes', 'renames']);
      assert.ok(held < 400, `the thread was held for ${Math.round(held)} ms`);
      assert.deepStrictEqual(fs.readdirSync(inner), ['base.db']);
    });

    it(`commits one of two saves of one file that overlap while the first one's helper renames, where no lock keeps them apart${route}`, { skip: throughDescriptor && 'only where no path through a descriptor is to be had' }, async (t) => {
      stagedSnapshotAccess.throughDescriptor = throughDescriptor;
      t.after(() => { stagedSnapshotAccess.throughDescriptor = true; });
      const { inner, basePath } = inOpenFolder('paged-helper-overlap');
      const snapshots = {
        first: snapshotFor(basePath),
        second: snapshotFor(basePath, { runs: [{ startChunkIndex: 0, data: new Uint8Array([4, 4, 4, 4]).buffer }] })
      };
      const settled: Record<string, number> = {};
      const save = (which: 'first' | 'second'): Promise<PromiseSettledResult<unknown>> =>
        writePagedWritableOverlayToFile(fs, basePath, basePath, snapshots[which], () => undefined, acquireFixtureWriteLock).then(
          (value) => { settled[which] = performance.now(); return { status: 'fulfilled', value } as const; },
          (reason: unknown) => { settled[which] = performance.now(); return { status: 'rejected', reason } as const; }
        );
      const start = helperAsInTheExtension(t);
      let second: Promise<PromiseSettledResult<unknown>> | undefined;
      helperProcess.start = (file, args, options) => {
        if (second !== undefined || !args[1].includes('renameSync')) return start(file, args, options);
        // The first save's rename helper first waits a second in its own process; the second save starts 100 ms into it.
        const running = start(file, [args[0], `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);${args[1]}`], options).then((result) => {
          settled.firstHelper = performance.now();
          return result;
        });
        second = new Promise((resolve) => setTimeout(resolve, 100)).then(() => save('second'));
        return running;
      };

      const first = await save('first');
      assert.ok(second !== undefined, 'the first save renamed through its helper');
      const outcomes = { first, second: await second };

      // The second save passed its gates and renamed while the first one's helper waited: that helper then
      // finds the destination is not the file the first save resolved, and renames nothing.
      assert.ok(settled.second < settled.firstHelper, 'the second save ran its course while the first one\'s helper ran');
      assert.strictEqual(outcomes.second.status, 'fulfilled', outcomes.second.status === 'rejected' ? String((outcomes.second.reason as Error).message) : '');
      assert.strictEqual(outcomes.first.status, 'rejected');
      assert.match(String(((outcomes.first as PromiseRejectedResult).reason as Error).message), /Save target changed on disk; retry the save\./);
      assert.deepStrictEqual(fs.readFileSync(basePath), Buffer.from([4, 4, 4, 4, 5, 6, 7, 8]));
      assert.deepStrictEqual(fs.readdirSync(inner), ['base.db']);
    });

    it(`makes its copy in a folder it cannot open only through the helper process, asked again where the system refuses to make it for now${route}`, { skip: ROOT }, async (t) => {
      stagedSnapshotAccess.throughDescriptor = throughDescriptor;
      t.after(() => { stagedSnapshotAccess.throughDescriptor = true; });
      const { inner, basePath } = inOpenFolder('paged-closed-no-helper');
      // Entered and written, not read.
      fs.chmodSync(inner, 0o333);
      t.after(() => { fs.chmodSync(inner, 0o755); });
      let answers: unknown[] = [];
      let helpers = 0;
      const start = childProcess.spawnSync;
      t.mock.method(childProcess, 'spawnSync', ((...args: unknown[]) => {
        if (args[0] !== process.execPath) return (start as (...given: unknown[]) => unknown)(...args);
        helpers++;
        return answers.length > 0 ? answers.shift() : (start as (...given: unknown[]) => unknown)(...args);
      }) as typeof childProcess.spawnSync);
      const opened: Array<[string, unknown]> = [];
      const log: string[] = [];
      const logger = (_level: 'warn', message: string): void => { log.push(message); };
      const missing = { error: Object.assign(new Error('spawnSync ENOENT'), { code: 'ENOENT' }), status: null, stdout: '', stderr: '' };
      const refused = { error: Object.assign(new Error('spawnSync EAGAIN'), { code: 'EAGAIN' }), status: null, stdout: '', stderr: '' };

      // Not there: refused at once, and nothing is made by name.
      answers = [missing];
      await assert.rejects(
        writePagedWritableOverlayToFile(watching((file, flags) => { opened.push([file, flags]); }), basePath, basePath, snapshotFor(basePath), logger, acquireFixtureWriteLock),
        /The save could not make its file beside the destination: the helper process failed \(spawnSync ENOENT\)\. The file was not changed\.$/
      );
      assert.strictEqual(helpers, 1);
      assert.deepStrictEqual(opened.filter(([, flags]) => flags === 'wx'), [], 'nothing is made by name');
      assert.deepStrictEqual(log, []);
      fs.chmodSync(inner, 0o755);
      assert.deepStrictEqual(fs.readdirSync(inner), ['base.db']);
      assert.deepStrictEqual(fs.readFileSync(basePath), Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]));
      fs.chmodSync(inner, 0o333);

      // Refused for now, then made: the save goes through the helper process.
      answers = [refused, refused];
      helpers = 0;
      const result = await writePagedWritableOverlayToFile(watching((file, flags) => { opened.push([file, flags]); }), basePath, basePath, snapshotFor(basePath), logger, acquireFixtureWriteLock);

      fs.chmodSync(inner, 0o755);
      assert.deepStrictEqual(reopenOf(result), { requiresReopen: true });
      // Made on the third time it was asked, then the one that renames.
      assert.strictEqual(helpers, 4);
      assert.deepStrictEqual(opened.filter(([, flags]) => flags === 'wx'), [], 'nothing is made by name');
      assert.deepStrictEqual(fs.readFileSync(basePath), Buffer.from([9, 8, 7, 6, 5, 6, 7, 8]));
      assert.deepStrictEqual(fs.readdirSync(inner), ['base.db']);
      assert.deepStrictEqual(log, ['Paged save replaced the database, but parent-directory durability is unsupported or unavailable:']);
    });

    it(`gives its helper processes their paths, names and identities on their input, never among their arguments${route}`, { skip: throughDescriptor && 'only where no path through a descriptor is to be had' }, async (t) => {
      stagedSnapshotAccess.throughDescriptor = throughDescriptor;
      t.after(() => { stagedSnapshotAccess.throughDescriptor = true; });
      const { inner, basePath } = inOpenFolder('paged-helper-input');
      const folder = fs.realpathSync(inner);
      const started: Array<{ args: string[]; values: string[] }> = [];
      const start = childProcess.spawnSync;
      t.mock.method(childProcess, 'spawnSync', ((...args: unknown[]) => {
        if (args[0] === process.execPath) started.push({ args: [...(args[1] as string[])], values: helperValues(args[2]) });
        return (start as (...given: unknown[]) => unknown)(...args);
      }) as typeof childProcess.spawnSync);

      const result = await writePagedWritableOverlayToFile(fs, basePath, basePath, snapshotFor(basePath), undefined, acquireFixtureWriteLock);

      assert.deepStrictEqual(reopenOf(result), { requiresReopen: true });
      assert.deepStrictEqual(fs.readFileSync(basePath), Buffer.from([9, 8, 7, 6, 5, 6, 7, 8]));
      // One that makes the copy, told the folder, its identity, the copy's name and the
      // database's; one that renames it.
      assert.strictEqual(started.length, 2);
      assert.strictEqual(started[0].values[0], folder);
      assert.match(started[0].values[4], /^\.base\.db\.sqlite-explorer-[-0-9a-f]+\.tmp$/);
      assert.strictEqual(started[0].values[6], 'base.db');
      assert.deepStrictEqual(started[1].values.slice(0, 5), started[0].values.slice(0, 5));
      for (const { args, values } of started) {
        // The script, and nothing of the save's.
        assert.deepStrictEqual(args.map((arg, index) => (index === 1 ? 'script' : arg)), ['-e', 'script']);
        for (const value of [...values.filter((each) => each.length >= 6), folder, 'base.db']) {
          assert.ok(!args[1].includes(value), `${value} is not among the arguments`);
        }
      }
    });

    it(`saves under a new name, and then onto it, in a folder another account can rename on the way to${route}`, async (t) => {
      stagedSnapshotAccess.throughDescriptor = throughDescriptor;
      t.after(() => { stagedSnapshotAccess.throughDescriptor = true; });
      const { inner } = inOpenFolder('paged-new-own');
      const elsewhere = path.join(fixtureDir, `new-own-elsewhere-${throughDescriptor}.db`);
      fs.writeFileSync(elsewhere, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
      const target = path.join(inner, 'new.db');

      const first = await writePagedWritableOverlayToFile(fs, elsewhere, target, snapshotFor(elsewhere), undefined, acquireFixtureWriteLock);
      const replaced = fs.statSync(target, { bigint: true }).ino;
      const second = await writePagedWritableOverlayToFile(fs, elsewhere, target, snapshotFor(elsewhere, { runs: [{ startChunkIndex: 1, data: new Uint8Array([4, 3, 2, 1]).buffer }] }), undefined, acquireFixtureWriteLock);

      assert.deepStrictEqual([first, second].map(reopenOf), [{ requiresReopen: false }, { requiresReopen: false }]);
      assert.notStrictEqual(fs.statSync(target, { bigint: true }).ino, replaced);
      assert.deepStrictEqual(fs.readFileSync(target), Buffer.from([1, 2, 3, 4, 4, 3, 2, 1]));
      assert.deepStrictEqual(fs.readdirSync(inner).sort(), ['base.db', 'new.db']);
      assert.deepStrictEqual(fs.readFileSync(elsewhere), Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]));
    });
  }

  it('looks at the destination\'s name without following it when it resolves the path', { skip: process.platform === 'win32' ? 'the folders are moved while the save holds a file in them' : NO_FILE_SYMLINKS }, async () => {
    const parent = fs.mkdtempSync(path.join(fixtureDir, 'resolved-name-'));
    const inner = path.join(parent, 'inner');
    const away = path.join(parent, 'inner-away');
    fs.mkdirSync(inner);
    const basePath = path.join(inner, 'base.db');
    fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
    const database = fs.realpathSync(basePath);
    let stats = 0;
    // The database's folder replaced by another during the save.
    const files = capabilityWithOpen(fs.promises.open, {
      stat: (async (file: fs.PathLike, ...rest: unknown[]) => {
        if (String(file) === database && ++stats === 2) {
          fs.renameSync(inner, away);
          fs.mkdirSync(inner);
          fs.symlinkSync(path.join(away, 'base.db'), path.join(inner, 'base.db'));
        }
        return (fs.promises.stat as (...given: unknown[]) => Promise<unknown>)(file, ...rest);
      }) as typeof fs.promises.stat
    });

    await assert.rejects(
      writePagedWritableOverlayToFile(files, basePath, basePath, snapshotFor(basePath), undefined, acquireFixtureWriteLock),
      /Save target changed on disk; retry the save\./
    );

    assert.deepStrictEqual(fs.readdirSync(inner), ['base.db'], 'nothing of the save is in the other folder');
    assert.strictEqual(fs.lstatSync(path.join(inner, 'base.db')).isSymbolicLink(), true);
    assert.deepStrictEqual(fs.readFileSync(path.join(away, 'base.db')), Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]));
  });

  it('preserves an existing distinct target mode for Save As', async (t) => {
    if (process.platform === 'win32') {
      t.skip(NO_POSIX_MODES);
      return;
    }
    const basePath = path.join(fixtureDir, 'mode-base.db');
    const targetPath = path.join(fixtureDir, 'mode-target.db');
    fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
    fs.chmodSync(basePath, 0o640);
    fs.writeFileSync(targetPath, Buffer.alloc(8, 2));
    fs.chmodSync(targetPath, 0o604);

    const result = await writePagedWritableOverlayToFile(
      fs,
      basePath,
      targetPath,
      snapshotFor(basePath)
    );

    assert.deepStrictEqual(reopenOf(result), { requiresReopen: false });
    assert.strictEqual(fs.statSync(targetPath).mode & 0o777, 0o604);
  });

  it('gives a new Save As target what the umask leaves of the base\'s mode', async (t) => {
    if (process.platform === 'win32') {
      t.skip(NO_POSIX_MODES);
      return;
    }
    // [base mode, umask, the new file's mode]
    const cases = [
      [0o660, 0o077, 0o600],
      [0o666, 0o022, 0o644],
      // Modes the umask takes nothing from.
      [0o644, 0o022, 0o644],
      [0o664, 0o002, 0o664],
      [0o660, 0o000, 0o660],
      // Never wider than the base.
      [0o600, 0o000, 0o600]
    ] as const;
    for (const [index, [baseMode, umask, expected]] of cases.entries()) {
      const basePath = path.join(fixtureDir, `umask-new-target-base-${index}.db`);
      const targetPath = path.join(fixtureDir, `umask-new-target-${index}.db`);
      fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
      fs.chmodSync(basePath, baseMode);
      const previous = process.umask(umask);
      let result: Awaited<ReturnType<typeof writePagedWritableOverlayToFile>>;
      try {
        result = await writePagedWritableOverlayToFile(fs, basePath, targetPath, snapshotFor(basePath));
      } finally {
        process.umask(previous);
      }
      const about = `base ${baseMode.toString(8)}, umask ${umask.toString(8)}`;
      assert.deepStrictEqual(reopenOf(result), { requiresReopen: false }, about);
      assert.deepStrictEqual(fs.readFileSync(targetPath), Buffer.from([9, 8, 7, 6, 5, 6, 7, 8]), about);
      assert.strictEqual(fs.statSync(targetPath).mode & 0o777, expected, about);
      assert.strictEqual(fs.statSync(basePath).mode & 0o777, baseMode, about);
    }
  });

  it('reads the umask for a new Save As target without setting it, and leaves nothing behind', async (t) => {
    if (process.platform === 'win32') {
      t.skip(NO_POSIX_MODES);
      return;
    }
    const basePath = path.join(fixtureDir, 'umask-read-base.db');
    const targetPath = path.join(fixtureDir, 'umask-read-target.db');
    fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
    fs.chmodSync(basePath, 0o660);
    const made: string[] = [];
    const capability = capabilityWithOpen(fs.promises.open, {}, {
      mkdtempSync: ((prefix: string, options?: fs.EncodingOption) => {
        const directory = fs.mkdtempSync(prefix, options) as string;
        made.push(directory);
        return directory;
      }) as typeof fs.mkdtempSync
    });
    const umask = process.umask.bind(process) as (...given: unknown[]) => number;
    let unread = 0;
    process.umask = ((...given: unknown[]) => {
      if (given.length === 0) unread++;
      return umask(...given);
    }) as typeof process.umask;
    const previous = process.umask(0o077);
    try {
      await writePagedWritableOverlayToFile(capability, basePath, targetPath, snapshotFor(basePath));
    } finally {
      process.umask(previous);
      process.umask = umask as typeof process.umask;
    }
    assert.strictEqual(unread, 0);
    assert.strictEqual(fs.statSync(targetPath).mode & 0o777, 0o600);
    // Linux answers from /proc and a shell elsewhere, before any directory is made.
    assert.deepStrictEqual(made, []);
  });

  it('asks a shell for the umask for a new Save As target where /proc does not say it, and gives the owner\'s read and write only, and says so, where nothing says it', async (t) => {
    if (process.platform === 'win32') {
      t.skip(NO_POSIX_MODES);
      return;
    }
    const refusal = Object.assign(new Error('synthetic EACCES'), { code: 'EACCES' });
    const unreadable = capabilityWithOpen(fs.promises.open, {}, {
      mkdtempSync: (() => { throw refusal; }) as typeof fs.mkdtempSync,
      readFileSync: ((file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
        if (file === '/proc/self/status') throw refusal;
        return (fs.readFileSync as (...given: unknown[]) => unknown)(file, ...rest);
      }) as typeof fs.readFileSync
    });
    const told = fakeProgram('umask-shell-told', '0027\n');
    const garbled = fakeProgram('umask-shell-garbled', 'umask: not here\n');
    const missing = path.join(fixtureDir, 'no-such-shell');
    const cases = [
      // The system's shell.
      { name: 'shell', capability: unreadable, expected: 0o644, warned: 0 },
      { name: 'shell-told', capability: unreadable, shell: told.program, expected: 0o640, warned: 0 },
      // Asked where /proc does not say it, before a file in the temporary folder is made.
      { name: 'readable-told', capability: fs, shell: told.program, expected: process.platform === 'linux' ? 0o644 : 0o640, warned: 0 },
      { name: 'unread', capability: unreadable, shell: missing, expected: 0o600, warned: 1 },
      { name: 'unread-garbled', capability: unreadable, shell: garbled.program, expected: 0o600, warned: 1 },
      // A logging sink that throws does not fail the save.
      { name: 'unread-sink', capability: unreadable, shell: missing, expected: 0o600, warned: 1, sinkThrows: true }
    ];
    for (const { name, capability, shell, expected, warned, sinkThrows } of cases) {
      const basePath = path.join(fixtureDir, `umask-asked-${name}-base.db`);
      const targetPath = path.join(fixtureDir, `umask-asked-${name}-target.db`);
      fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
      fs.chmodSync(basePath, 0o664);
      const warnings: Array<{ message: string; error: unknown }> = [];
      const given = shell === undefined ? undefined : newFileModeTools.shell;
      if (shell !== undefined) newFileModeTools.shell = shell;
      const previous = process.umask(0o022);
      try {
        const result = await writePagedWritableOverlayToFile(
          capability,
          basePath,
          targetPath,
          snapshotFor(basePath),
          (_level, message, error) => {
            warnings.push({ message, error });
            if (sinkThrows) throw new Error('synthetic sink failure');
          }
        );
        assert.deepStrictEqual(reopenOf(result), { requiresReopen: false }, name);
      } finally {
        process.umask(previous);
        if (given !== undefined) newFileModeTools.shell = given;
      }
      assert.strictEqual(fs.statSync(targetPath).mode & 0o777, expected, name);
      assert.strictEqual(warnings.length, warned, name);
      if (warned) {
        assert.match(warnings[0].message, /umask/, name);
        assert.strictEqual(warnings[0].error, refusal, name);
      }
    }
    assert.deepStrictEqual(told.calls().map((call) => call.args), process.platform === 'linux' ? [['-c', 'umask']] : [['-c', 'umask'], ['-c', 'umask']]);
  });

  it('asks a shell for the umask for a new Save As target where the temporary folder is missing', async (t) => {
    if (process.platform === 'win32') {
      t.skip(NO_POSIX_MODES);
      return;
    }
    const basePath = path.join(fixtureDir, 'umask-no-tmp-base.db');
    const targetPath = path.join(fixtureDir, 'umask-no-tmp-target.db');
    fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
    fs.chmodSync(basePath, 0o660);
    const warnings: string[] = [];
    const tmpdir = process.env.TMPDIR;
    process.env.TMPDIR = path.join(fixtureDir, 'no-such-tmp');
    const previous = process.umask(0o077);
    try {
      await writePagedWritableOverlayToFile(fs, basePath, targetPath, snapshotFor(basePath), (_level, message) => { warnings.push(message); });
    } finally {
      process.umask(previous);
      if (tmpdir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = tmpdir;
    }
    assert.strictEqual(fs.statSync(targetPath).mode & 0o777, 0o600);
    assert.deepStrictEqual(warnings, []);
  });

  it('gives a new Save As target what its folder hands down in place of the umask, as read through the folder it holds', async (t) => {
    if (process.platform === 'win32') {
      t.skip(NO_POSIX_MODES);
      return;
    }
    const cases = [
      { name: 'named', handed: 'user::rw-\nuser:1:rw-\ngroup::r--\nmask::rw-\nother::---\n\n', umask: 0o022, expected: 0o660 },
      { name: 'minimal', handed: 'user::rw-\ngroup::rw-\nother::r--\n\n', umask: 0o077, expected: 0o664 },
      // Nothing handed down, or nothing that can be read: the umask, as in any folder.
      { name: 'none', handed: '', umask: 0o022, expected: 0o644 },
      { name: 'names', handed: 'user::rw-\nuser:bin:rw-\ngroup::r--\nmask::rw-\nother::---\n\n', umask: 0o022, expected: 0o644 },
      { name: 'partial', handed: 'user::rw-\nmask::rw-\n\n', umask: 0o022, expected: 0o644 },
      { name: 'refused', handed: 'user::rw-\ngroup::rw-\nother::r--\n\n', status: 1, umask: 0o022, expected: 0o644 }
    ];
    const folder = fs.statSync(fixtureDir, { bigint: true });
    const programs = newFileModeTools.getfacl;
    try {
      for (const { name, handed, status, umask, expected } of cases) {
        const fake = fakeProgram(`getfacl-${name}`, handed, status);
        newFileModeTools.getfacl = [fake.program];
        const basePath = path.join(fixtureDir, `handed-mode-${name}-base.db`);
        const targetPath = path.join(fixtureDir, `handed-mode-${name}-target.db`);
        fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
        fs.chmodSync(basePath, 0o664);
        const previous = process.umask(umask);
        try {
          assert.deepStrictEqual(reopenOf(await writePagedWritableOverlayToFile(fs, basePath, targetPath, snapshotFor(basePath))), { requiresReopen: false }, name);
        } finally {
          process.umask(previous);
        }
        assert.strictEqual(fs.statSync(targetPath).mode & 0o777, expected, name);
        // Once, through the descriptor of the folder the save holds.
        assert.deepStrictEqual(fake.calls(), [{
          args: ['-d', '-c', '-p', '-n', '-E', '--', '/proc/self/fd/3'],
          dev: String(folder.dev),
          ino: String(folder.ino)
        }], name);
      }
      // A folder held that is not the one the destination's path led to: nothing is asked. Where no other
      // account can rename in the way to the destination the umask applies; where one can, the save refuses.
      {
        const fake = fakeProgram('getfacl-elsewhere', 'user::rw-\ngroup::rw-\nother::rw-\n\n');
        newFileModeTools.getfacl = [fake.program];
        const elsewhere = fs.mkdtempSync(path.join(fixtureDir, 'handed-elsewhere-'));
        const resolved = fs.realpathSync(fixtureDir);
        const capability = capabilityWithOpen((async (file: fs.PathLike, ...rest: unknown[]) => (
          (fs.promises.open as (...given: unknown[]) => Promise<fs.promises.FileHandle>)(String(file) === resolved && rest[0] === (fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0)) ? elsewhere : file, ...rest)
        )) as typeof fs.promises.open);
        const basePath = path.join(fixtureDir, 'handed-mode-elsewhere-base.db');
        const targetPath = path.join(fixtureDir, 'handed-mode-elsewhere-target.db');
        fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
        fs.chmodSync(basePath, 0o664);
        // As the save decides it: a checkout or a temporary folder can be writable by a group.
        const shared = othersCanRenameIn(fs, fixtureDir, process.platform, process.platform === 'darwin' ? undefined : false) !== undefined;
        const previous = process.umask(0o022);
        try {
          const saving = writePagedWritableOverlayToFile(capability, basePath, targetPath, snapshotFor(basePath));
          if (shared) await assert.rejects(saving, /Save target changed on disk/);
          else await saving;
        } finally {
          process.umask(previous);
        }
        if (!shared) assert.strictEqual(fs.statSync(targetPath).mode & 0o777, 0o644);
        assert.deepStrictEqual(fake.calls(), []);
      }
      // A destination that exists keeps its own mode, and nothing is asked.
      const fake = fakeProgram('getfacl-existing', 'user::rw-\ngroup::rw-\nother::rw-\n\n');
      newFileModeTools.getfacl = [fake.program];
      const basePath = path.join(fixtureDir, 'handed-mode-existing-base.db');
      const targetPath = path.join(fixtureDir, 'handed-mode-existing-target.db');
      fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
      fs.chmodSync(basePath, 0o664);
      fs.writeFileSync(targetPath, Buffer.alloc(8, 2));
      fs.chmodSync(targetPath, 0o604);
      await writePagedWritableOverlayToFile(fs, basePath, targetPath, snapshotFor(basePath));
      assert.strictEqual(fs.statSync(targetPath).mode & 0o777, 0o604);
      assert.deepStrictEqual(fake.calls(), []);
    } finally {
      newFileModeTools.getfacl = programs;
    }
  });

  it('gives a new Save As target the entries and mode a new file gets in its folder (Linux)', { skip: process.platform !== 'linux' ? 'folders hand down entries in place of the umask on Linux' : NO_REAL_ENTRIES }, async () => {
    const listing = (file: string): string => execFileSync('/usr/bin/getfacl', ['-c', '-p', '-n', '-E', '--', file], { encoding: 'utf8' });
    const folders = {
      minimal: 'u::rw-,g::rw-,o::r--',
      named: `u::rw-,u:${OTHER_ACCOUNT}:rw-,g::r--,m::rw-,o::---`,
      none: ''
    };
    for (const [kind, entries] of Object.entries(folders)) {
      const folder = path.join(fixtureDir, `handed-real-${kind}`);
      fs.mkdirSync(folder);
      if (entries) execFileSync('/usr/bin/setfacl', ['-d', '-m', entries, folder]);
      for (const [baseMode, umask] of [[0o664, 0o022], [0o660, 0o077], [0o640, 0o022]]) {
        const about = `${kind}: base ${baseMode.toString(8)}, umask ${umask.toString(8)}`;
        const basePath = path.join(fixtureDir, `handed-real-${kind}-${baseMode.toString(8)}-${umask.toString(8)}.db`);
        const targetPath = path.join(folder, `copy-${baseMode.toString(8)}-${umask.toString(8)}.db`);
        const plainPath = path.join(folder, `plain-${baseMode.toString(8)}-${umask.toString(8)}.db`);
        fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
        fs.chmodSync(basePath, baseMode);
        const previous = process.umask(umask);
        try {
          await writePagedWritableOverlayToFile(fs, basePath, targetPath, snapshotFor(basePath));
          // A file made there with the base's mode.
          fs.closeSync(fs.openSync(plainPath, 'wx', baseMode));
        } finally {
          process.umask(previous);
        }
        assert.strictEqual(fs.statSync(targetPath).mode & 0o777, fs.statSync(plainPath).mode & 0o777, about);
        assert.strictEqual(listing(targetPath), listing(plainPath), about);
      }
    }
  });

  it('reads the umask from /proc/self/status on Linux, from a shell or else a new file elsewhere, and not at all on Windows', () => {
    const made: string[] = [];
    const read: string[] = [];
    const modelled = (status: string | Error): typeof fs => capabilityWithOpen(fs.promises.open, {}, {
      readFileSync: ((file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
        if (file !== '/proc/self/status') return (fs.readFileSync as (...given: unknown[]) => unknown)(file, ...rest);
        read.push(file);
        if (status instanceof Error) throw status;
        return status;
      }) as typeof fs.readFileSync,
      mkdtempSync: ((prefix: string, options?: fs.EncodingOption) => {
        const directory = fs.mkdtempSync(prefix, options) as string;
        made.push(directory);
        return directory;
      }) as typeof fs.mkdtempSync
    });
    const status = (umask: string) => `Name:\tcode\nUmask:\t${umask}\nState:\tR (running)\n`;
    const previous = process.platform === 'win32' ? undefined : process.umask(0o027);
    try {
      assert.strictEqual(fileCreationMask(modelled(status('0077')), undefined, 'linux'), 0o077);
      assert.strictEqual(fileCreationMask(modelled(status('0002')), undefined, 'linux'), 0o002);
      assert.deepStrictEqual(made, []);
      if (process.platform !== 'win32') {
        // No such line (before Linux 4.7), or no /proc: a shell answers.
        assert.strictEqual(fileCreationMask(modelled('Name:\tcode\nState:\tR (running)\n'), undefined, 'linux'), 0o027);
        assert.strictEqual(fileCreationMask(modelled(Object.assign(new Error('synthetic ENOENT'), { code: 'ENOENT' })), undefined, 'linux'), 0o027);
        assert.strictEqual(fileCreationMask(modelled(status('0077')), undefined, 'darwin'), 0o027);
        assert.deepStrictEqual(made, []);
        // No shell either: the new file answers, and is removed with its directory.
        const shell = newFileModeTools.shell;
        newFileModeTools.shell = path.join(fixtureDir, 'no-such-shell');
        try {
          assert.strictEqual(fileCreationMask(modelled(status('0077')), undefined, process.platform), process.platform === 'linux' ? 0o077 : 0o027);
          assert.strictEqual(fileCreationMask(modelled('Name:\tcode\n'), undefined, process.platform), 0o027);
        } finally {
          newFileModeTools.shell = shell;
        }
        assert.strictEqual(made.length, process.platform === 'linux' ? 1 : 2);
        for (const directory of made) assert.ok(!fs.existsSync(directory), directory);
      }
      read.length = 0;
      made.length = 0;
      assert.strictEqual(fileCreationMask(modelled(status('0077')), undefined, 'win32'), 0);
      assert.deepStrictEqual([read, made], [[], []]);
    } finally {
      if (previous !== undefined) process.umask(previous);
    }
  });

  it('asks a shell for the umask before it makes a file in the temporary folder, and makes none in a temporary folder other accounts may rename in', (t) => {
    if (process.platform === 'win32') {
      t.skip(NO_POSIX_MODES);
      return;
    }
    // /proc gives no answer, and the file in the temporary folder reads as made with every bit,
    // as one on a volume that keeps no modes.
    const noProc = ((file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      if (file === '/proc/self/status') throw Object.assign(new Error('synthetic ENOENT'), { code: 'ENOENT' });
      return (fs.readFileSync as (...given: unknown[]) => unknown)(file, ...rest);
    }) as typeof fs.readFileSync;
    const made: string[] = [];
    const everyBit = capabilityWithOpen(fs.promises.open, {}, {
      readFileSync: noProc,
      mkdtempSync: ((prefix: string, options?: fs.EncodingOption) => {
        const directory = fs.mkdtempSync(prefix, options) as string;
        made.push(directory);
        return directory;
      }) as typeof fs.mkdtempSync,
      fstatSync: (() => ({ mode: 0o100777 })) as unknown as typeof fs.fstatSync
    });
    const plain = capabilityWithOpen(fs.promises.open, {}, { readFileSync: noProc });
    const warnings: Array<{ message: string; error: unknown }> = [];
    const logger = (_level: 'warn', message: string, error?: unknown): void => { warnings.push({ message, error }); };
    const own = fs.mkdtempSync(path.join(os.tmpdir(), 'umask-own-'));
    const open = fs.mkdtempSync(path.join(os.tmpdir(), 'umask-open-'));
    fs.chmodSync(open, 0o777);
    const shell = newFileModeTools.shell;
    const tmpdir = process.env.TMPDIR;
    const previous = process.umask(0o022);
    try {
      // The shell answers before any file is made.
      assert.strictEqual(fileCreationMask(everyBit, logger), 0o022);
      assert.strictEqual(made.length, 0);
      assert.strictEqual(warnings.length, 0);

      newFileModeTools.shell = path.join(fixtureDir, 'no-such-shell');
      // No shell, and a temporary folder only this account can rename in: its file answers.
      process.env.TMPDIR = own;
      assert.strictEqual(fileCreationMask(plain, logger), 0o022);
      assert.deepStrictEqual(fs.readdirSync(own), []);
      assert.strictEqual(warnings.length, 0);
      // No shell, and a temporary folder every account may rename in: no file is made there,
      // and the new file gets its owner's read and write only, with a line in the log.
      process.env.TMPDIR = open;
      assert.strictEqual(fileCreationMask(everyBit, logger), 0o177);
      assert.strictEqual(made.length, 0);
      assert.strictEqual(warnings.length, 1);
      assert.match(warnings[0].message, /^The umask could not be read, so the new file can be read and written by its owner only:$/);
      assert.match(String((warnings[0].error as Error).message), /^Other accounts may rename in '.*umask-open-[^/]*'\.$/);
    } finally {
      process.umask(previous);
      newFileModeTools.shell = shell;
      if (tmpdir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = tmpdir;
      fs.rmSync(own, { recursive: true, force: true });
      fs.rmSync(open, { recursive: true, force: true });
    }
  });

  it('keeps an existing Save As target its own mode whatever the umask', async (t) => {
    if (process.platform === 'win32') {
      t.skip(NO_POSIX_MODES);
      return;
    }
    const basePath = path.join(fixtureDir, 'umask-existing-base.db');
    const targetPath = path.join(fixtureDir, 'umask-existing-target.db');
    fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
    fs.chmodSync(basePath, 0o660);
    fs.writeFileSync(targetPath, Buffer.alloc(8, 2));
    fs.chmodSync(targetPath, 0o664);
    const previous = process.umask(0o077);
    try {
      const result = await writePagedWritableOverlayToFile(fs, basePath, targetPath, snapshotFor(basePath));
      assert.deepStrictEqual(reopenOf(result), { requiresReopen: false });
    } finally {
      process.umask(previous);
    }
    assert.strictEqual(fs.statSync(targetPath).mode & 0o777, 0o664);
  });

  it('keeps a new Save As target on a volume that keeps no modes only when its copy has the base\'s own mode', async (t) => {
    if (process.platform === 'win32') {
      t.skip(NO_POSIX_MODES);
      return;
    }
    /** A volume that gives every file `reported` and refuses each chmod `refuses` names. */
    const volume = (reported: number, refuses: (mode: number) => boolean, refusal: Error): typeof fs => capabilityWithOpen(
      (async (file: fs.PathLike, ...rest: unknown[]) => {
        const handle = await (fs.promises.open as (...given: unknown[]) => Promise<fs.promises.FileHandle>)(file, ...rest);
        if (!/\.sqlite-explorer-[^/\\]*\.tmp$/.test(String(file))) return handle;
        return new Proxy(handle, {
          get(target, property) {
            if (property === 'chmod') {
              return async (mode: number) => {
                if (refuses(mode)) throw refusal;
              };
            }
            if (property === 'stat') {
              return async (...args: unknown[]) => {
                const stats = await (target.stat as (...given: unknown[]) => Promise<fs.Stats | fs.BigIntStats>)(...args);
                // Only the permission bits: the device and file number stay the copy's own.
                if (typeof stats.mode === 'bigint') {
                  (stats as fs.BigIntStats).mode = (stats.mode & ~0o777n) | BigInt(reported);
                } else {
                  (stats as fs.Stats).mode = (stats.mode & ~0o777) | reported;
                }
                return stats;
              };
            }
            const value = Reflect.get(target, property, target);
            return typeof value === 'function' ? value.bind(target) : value;
          }
        });
      }) as typeof fs.promises.open
    );
    const always = () => true;
    const cases = [
      // Under umask 077 a 0660 base leaves 0600.
      { umask: 0o077, baseMode: 0o660, reported: 0o660, refuses: always, saved: true },
      { umask: 0o077, baseMode: 0o660, reported: 0o600, refuses: always, saved: false },
      { umask: 0o077, baseMode: 0o660, reported: 0o644, refuses: always, saved: false },
      { umask: 0o077, baseMode: 0o660, reported: 0o660, refuses: (mode: number) => mode !== 0o660, saved: true },
      // A umask that takes nothing from the base.
      { umask: 0o022, baseMode: 0o644, reported: 0o644, refuses: always, saved: true },
      { umask: 0o022, baseMode: 0o644, reported: 0o600, refuses: always, saved: false }
    ];
    for (const [index, { umask, baseMode, reported, refuses, saved }] of cases.entries()) {
      const basePath = path.join(fixtureDir, `fixed-mode-base-${index}.db`);
      const targetPath = path.join(fixtureDir, `fixed-mode-target-${index}.db`);
      fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
      fs.chmodSync(basePath, baseMode);
      const about = `case ${index}: base ${baseMode.toString(8)}, umask ${umask.toString(8)}, copy reporting ${reported.toString(8)}`;
      const refusal = Object.assign(new Error('synthetic chmod EPERM'), { code: 'EPERM' });
      const previous = process.umask(umask);
      try {
        const save = writePagedWritableOverlayToFile(
          volume(reported, refuses, refusal), basePath, targetPath, snapshotFor(basePath)
        );
        if (saved) {
          assert.deepStrictEqual(reopenOf(await save), { requiresReopen: false }, about);
          assert.deepStrictEqual(fs.readFileSync(targetPath), Buffer.from([9, 8, 7, 6, 5, 6, 7, 8]), about);
        } else {
          await assert.rejects(save, (error: Error) => error.cause === refusal, about);
          assert.ok(!fs.existsSync(targetPath), about);
        }
      } finally {
        process.umask(previous);
      }
      assert.ok(
        !fs.readdirSync(fixtureDir).some((name) => name.startsWith(`.${path.basename(targetPath)}.sqlite-explorer`)),
        `${about}: no copy is left`
      );
    }
  });

  it('restores the active base owner, group, and ordinary mode on the temp inode', async (t) => {
    if (process.platform === 'win32') {
      t.skip('POSIX ownership metadata is not meaningful on Windows');
      return;
    }

    const basePath = path.join(fixtureDir, 'active-owner-mode.db');
    fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
    fs.chmodSync(basePath, 0o644);
    const before = fs.statSync(basePath);
    const chownCalls: Array<[number, number]> = [];
    const open = async (...args: Parameters<typeof fs.promises.open>) => {
      const handle = await fs.promises.open(...args);
      if (args[1] !== 'wx') return handle;
      const realChown = handle.chown.bind(handle);
      return new Proxy(handle, {
        get(target, property) {
          if (property === 'chown') {
            return async (uid: number, gid: number) => {
              chownCalls.push([uid, gid]);
              await realChown(uid, gid);
            };
          }
          const value = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        }
      });
    };

    const result = await writePagedWritableOverlayToFile(
      capabilityWithOpen(open as typeof fs.promises.open),
      basePath,
      basePath,
      snapshotFor(basePath),
      undefined,
      acquireFixtureWriteLock
    );

    const after = fs.statSync(basePath);
    assert.deepStrictEqual(reopenOf(result), { requiresReopen: true });
    assert.deepStrictEqual(chownCalls, [[before.uid, before.gid]]);
    assert.strictEqual(after.uid, before.uid);
    assert.strictEqual(after.gid, before.gid);
    assert.strictEqual(after.mode & 0o777, 0o644);
  });

  it('continues after EPERM restoring ownership and emits one output-channel note', async (t) => {
    if (process.platform === 'win32') {
      t.skip('POSIX ownership metadata is not meaningful on Windows');
      return;
    }

    const basePath = path.join(fixtureDir, 'owner-eperm.db');
    fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
    fs.chmodSync(basePath, 0o644);
    const warnings: Array<{ message: string; error: unknown }> = [];
    let chownCalls = 0;
    const open = async (...args: Parameters<typeof fs.promises.open>) => {
      const handle = await fs.promises.open(...args);
      if (args[1] !== 'wx') return handle;
      return new Proxy(handle, {
        get(target, property) {
          if (property === 'chown') {
            return async () => {
              chownCalls++;
              throw Object.assign(new Error('synthetic foreign-owner EPERM'), { code: 'EPERM' });
            };
          }
          const value = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        }
      });
    };

    const result = await writePagedWritableOverlayToFile(
      capabilityWithOpen(open as typeof fs.promises.open),
      basePath,
      basePath,
      snapshotFor(basePath),
      (_level, message, error) => warnings.push({ message, error }),
      acquireFixtureWriteLock
    );

    assert.deepStrictEqual(reopenOf(result), { requiresReopen: true });
    assert.strictEqual(chownCalls, 1);
    assert.deepStrictEqual(
      fs.readFileSync(basePath),
      Buffer.from([9, 8, 7, 6, 5, 6, 7, 8])
    );
    assert.strictEqual(fs.statSync(basePath).mode & 0o777, 0o644);
    assert.strictEqual(warnings.length, 1);
    assert.match(warnings[0].message, /could not restore.*owner\/group/i);
    assert.match(warnings[0].message, /parent directory.*ACL/i);
    assert.match(String(warnings[0].error), /synthetic foreign-owner EPERM/i);
  });

  it('gives the group bits of the old mode only to the old file\'s group', async (t) => {
    if (process.platform === 'win32') {
      t.skip('POSIX ownership metadata is not meaningful on Windows');
      return;
    }
    // A group of this account's that a file made in the fixture folder does not get.
    const probe = path.join(fixtureDir, 'group-probe');
    fs.writeFileSync(probe, '');
    const madeGid = fs.statSync(probe).gid;
    fs.rmSync(probe);
    const otherGid = process.getgroups?.().find((gid) => gid !== madeGid);
    if (otherGid === undefined) {
      t.skip('this account is in one group only');
      return;
    }
    const before = accessEntryTools.use;
    t.after(() => { accessEntryTools.use = before; });
    /** Entries in the order `getfacl` prints them: by kind, then by id. */
    const asGetfaclPrints = (entries: readonly string[]): string[] => {
      const rank = (entry: string): [number, number] => {
        const [kind, id] = entry.split(':');
        return [['user', 'group', 'mask', 'other'].indexOf(kind) * 2 + (id === '' ? 0 : 1), id === '' ? 0 : Number(id)];
      };
      return [...entries].sort((left, right) => rank(left)[0] - rank(right)[0] || rank(left)[1] - rank(right)[1]);
    };
    // The old file's group, which the copy does not get where both are refused, keeps an entry of its own.
    const own = `group:${otherGid}:`;
    const withMask = ['user::rw-', 'user:1001:rw-', 'group::rw-', 'mask::rw-', 'other::---'];
    const forItsGroup = ['user::rw-', 'group::rw-', `group:${madeGid}:---`, 'mask::rw-', 'other::r--'];
    // A group neither file has.
    const thirdGid = Math.max(madeGid, otherGid) + 1;
    const forAThird = ['user::rw-', 'group::rw-', `group:${thirdGid}:---`, 'mask::rw-', 'other::r--'];
    const cases: Array<{ refuse: 'both' | 'owner' | 'none' | 'quota'; listing?: string[]; mode: number; gid: number; written?: string[][] }> = [
      { refuse: 'both', mode: 0o600, gid: madeGid },
      // The group alone refused for another reason than permission: as when it is refused.
      { refuse: 'quota', mode: 0o600, gid: madeGid },
      { refuse: 'owner', mode: 0o660, gid: otherGid },
      { refuse: 'none', mode: 0o660, gid: otherGid },
      // Entries with a mask: the owning group's own entry is cut, the mask and the entries it limits are kept.
      { refuse: 'both', listing: withMask, mode: 0o660, gid: madeGid, written: [['user::rw-', 'user:1001:rw-', 'group::---', `${own}rw-`, 'mask::rw-', 'other::---']] },
      { refuse: 'both', listing: ['user::rw-', 'group::rw-', 'other::---'], mode: 0o660, gid: madeGid, written: [['user::rw-', 'group::---', `${own}rw-`, 'mask::rw-', 'other::---']] },
      // The old group had less than others: an entry that refuses it, under a mask that is not empty, which the mode then has.
      { refuse: 'both', listing: ['user::rw-', 'group::---', 'other::r--'], mode: 0o640, gid: madeGid, written: [['user::rw-', 'group::---', `${own}---`, 'mask::r--', 'other::r--']] },
      // The old group had what others have, and no entry names a group: nothing is set, and the mode is cut.
      { refuse: 'both', listing: ['user::rw-', 'group::r--', 'other::r--'], mode: 0o600, gid: madeGid, written: [] },
      { refuse: 'none', listing: withMask, mode: 0o660, gid: otherGid, written: [withMask] },
      // An entry for the group the copy has: the owning group's own entry gets no more than it.
      { refuse: 'both', listing: forItsGroup, mode: 0o660, gid: madeGid, written: [asGetfaclPrints(['user::rw-', 'group::---', `group:${madeGid}:---`, `${own}rw-`, 'mask::rw-', 'other::r--'])] },
      { refuse: 'none', listing: forItsGroup, mode: 0o660, gid: otherGid, written: [forItsGroup] },
      // An entry for a third group does not cut the owning group's: members of the copy's group alone keep what others have.
      { refuse: 'both', listing: forAThird, mode: 0o660, gid: madeGid, written: [['user::rw-', 'group::r--', `${own}rw-`, `group:${thirdGid}:---`, 'mask::rw-', 'other::r--']] },
      { refuse: 'none', listing: forAThird, mode: 0o660, gid: otherGid, written: [forAThird] }
    ];
    for (const [index, given] of cases.entries()) {
      const about = `case ${index}: ${given.refuse} refused${given.listing ? `, ${given.listing.length} entries` : ''}`;
      const basePath = path.join(fixtureDir, `group-bits-${index}.db`);
      fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
      fs.chownSync(basePath, -1, otherGid);
      fs.chmodSync(basePath, 0o660);
      const written: string[][] = [];
      // What the programs print for a file just made: getfacl its base entries, macOS none (a printed
      // Linux entry would read there as one that lets an account in).
      let fresh = process.platform === 'darwin' ? [] : ['user::rw-', 'group::---', 'other::---'];
      accessEntryTools.use = !given.listing ? null : {
        readsByDescriptor: true,
        read: (files) => files.map((file) => (/\.sqlite-explorer-/.test(file.path) ? [...fresh] : [...given.listing!])),
        write: (_fd, entries) => { written.push([...entries]); fresh = asGetfaclPrints(entries); return true; }
      };
      const open = async (...args: Parameters<typeof fs.promises.open>) => {
        const handle = await fs.promises.open(...args);
        // The copy, however it was made.
        if (!/\.sqlite-explorer-[^/\\]*\.tmp$/.test(String(args[0]))) return handle;
        return new Proxy(handle, {
          get(target, property) {
            if (property === 'chown') {
              return async (uid: number, gid: number) => {
                if (given.refuse === 'quota' && uid === -1) {
                  throw Object.assign(new Error('EDQUOT: disk quota exceeded, fchown'), { code: 'EDQUOT' });
                }
                if (given.refuse !== 'none' && (given.refuse !== 'owner' || uid !== -1)) {
                  throw Object.assign(new Error('EPERM: operation not permitted, fchown'), { code: 'EPERM' });
                }
                await target.chown(uid, gid);
              };
            }
            const value = Reflect.get(target, property, target);
            return typeof value === 'function' ? value.bind(target) : value;
          }
        });
      };

      await writePagedWritableOverlayToFile(
        capabilityWithOpen(open as typeof fs.promises.open),
        basePath,
        basePath,
        snapshotFor(basePath),
        () => {},
        acquireFixtureWriteLock
      );

      const after = fs.statSync(basePath);
      assert.deepStrictEqual([after.mode & 0o777, after.gid], [given.mode, given.gid], about);
      if (given.written) assert.deepStrictEqual(written, given.written, about);
    }
  });

  it('says when a new file of another group gives other accounts less than the old mode did', async (t) => {
    if (process.platform === 'win32') {
      t.skip('POSIX ownership metadata is not meaningful on Windows');
      return;
    }
    const probe = path.join(fixtureDir, 'narrowed-probe');
    fs.writeFileSync(probe, '');
    const madeGid = fs.statSync(probe).gid;
    fs.rmSync(probe);
    const otherGid = process.getgroups?.().find((gid) => gid !== madeGid);
    if (otherGid === undefined) {
      t.skip('this account is in one group only');
      return;
    }
    const rights = (bits: number): string => `${bits & 4 ? 'r' : '-'}${bits & 2 ? 'w' : '-'}${bits & 1 ? 'x' : '-'}`;
    const before = accessEntryTools.use;
    const said: string[] = [];
    try {
      for (const mode of [0o604, 0o644]) {
        const basePath = path.join(fixtureDir, `narrowed-${mode.toString(8)}.db`);
        fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
        fs.chownSync(basePath, -1, otherGid);
        fs.chmodSync(basePath, mode);
        // Entries that are only the mode's, read and not set, on a new file that cannot have the old group.
        const plain = ['user::rw-', `group::${rights(mode >> 3)}`, `other::${rights(mode)}`];
        accessEntryTools.use = { readsByDescriptor: true, read: (files) => files.map(() => [...plain]), write: () => false };
        const open = async (...args: Parameters<typeof fs.promises.open>) => {
          const handle = await fs.promises.open(...args);
          if (!/\.sqlite-explorer-[^/\\]*\.tmp$/.test(String(args[0]))) return handle;
          return new Proxy(handle, {
            get(target, property) {
              if (property === 'chown') {
                return async () => { throw Object.assign(new Error('EPERM: operation not permitted, fchown'), { code: 'EPERM' }); };
              }
              const value = Reflect.get(target, property, target);
              return typeof value === 'function' ? value.bind(target) : value;
            }
          });
        };
        await writePagedWritableOverlayToFile(
          capabilityWithOpen(open as typeof fs.promises.open),
          basePath,
          basePath,
          snapshotFor(basePath),
          (level, message) => { said.push(`${level} ${message}`); },
          acquireFixtureWriteLock
        );
        // Others get no more than the old group had; control: a mode whose group had what others have.
        assert.strictEqual(fs.statSync(basePath).mode & 0o777, mode === 0o604 ? 0o600 : 0o644);
      }
    } finally {
      accessEntryTools.use = before;
    }
    assert.deepStrictEqual(said.flatMap((line) => line.match(/^warn .*mode (\d+) -> (\d+)/)?.slice(1).join(' -> ') ?? []), ['604 -> 600']);
  });

  it('preserves the active base mode observed when the save starts', async (t) => {
    if (process.platform === 'win32') {
      t.skip(NO_POSIX_MODES);
      return;
    }
    const basePath = path.join(fixtureDir, 'active-mode-before-save.db');
    fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
    fs.chmodSync(basePath, 0o644);
    const snapshot = snapshotFor(basePath);

    // Permission changes do not alter SQLite bytes, but a save must not undo a
    // tightening performed after the paged session opened.
    fs.chmodSync(basePath, 0o600);

    await writePagedWritableOverlayToFile(
      fs,
      basePath,
      basePath,
      snapshot,
      undefined,
      acquireFixtureWriteLock
    );

    assert.strictEqual(fs.statSync(basePath).mode & 0o777, 0o600);
  });

  it('aborts if the active base mode changes during assembly', async (t) => {
    if (process.platform === 'win32') {
      t.skip(NO_POSIX_MODES);
      return;
    }
    const basePath = path.join(fixtureDir, 'active-mode-during-save.db');
    fs.writeFileSync(basePath, Buffer.alloc(64, 3));
    fs.chmodSync(basePath, 0o640);
    const snapshot = snapshotFor(basePath, { runs: [], dirtyBytes: 0 });
    const original = fs.readFileSync(basePath);
    let modeChanged = false;
    let renameCalls = 0;
    const isBase = firstOpenOf(basePath);
    const open = async (...args: Parameters<typeof fs.promises.open>) => {
      const handle = await fs.promises.open(...args);
      if (!isBase(args[0])) return handle;
      const realRead = handle.read.bind(handle);
      return proxyHandleRead(handle, async (...readArgs: any[]) => {
        const result = await (realRead as any)(...readArgs);
        if (!modeChanged) {
          modeChanged = true;
          fs.chmodSync(basePath, 0o600);
        }
        return result;
      });
    };
    const capability = capabilityWithOpen(open as typeof fs.promises.open, {}, {
      renameSync: ((...args: Parameters<typeof fs.renameSync>) => {
        renameCalls++;
        return fs.renameSync(...args);
      }) as typeof fs.renameSync
    });

    await assert.rejects(
      writePagedWritableOverlayToFile(
        capability,
        basePath,
        basePath,
        snapshot,
        undefined,
        acquireFixtureWriteLock
      ),
      /save target changed on disk/i
    );

    assert.strictEqual(modeChanged, true);
    assert.strictEqual(renameCalls, 0);
    assert.deepStrictEqual(fs.readFileSync(basePath), original);
    assert.strictEqual(fs.statSync(basePath).mode & 0o777, 0o600);
    assert.ok(!fs.readdirSync(fixtureDir).some(name => name.includes('active-mode-during-save.db.sqlite-explorer')));
  });

  it('replaces a database without a warning', async () => {
    const basePath = path.join(fixtureDir, 'quiet-save-base.db');
    const targetPath = path.join(fixtureDir, 'quiet-save-target.db');
    fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
    const warnings: string[] = [];

    await writePagedWritableOverlayToFile(
      fs,
      basePath,
      targetPath,
      snapshotFor(basePath),
      (_level, message) => { warnings.push(message); }
    );

    assert.deepStrictEqual(warnings, []);
  });

  it('says what to do when the target cannot be replaced, and leaves it as it was', async () => {
    const basePath = path.join(fixtureDir, 'refused-save-base.db');
    const original = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    fs.writeFileSync(basePath, original);
    const refusal = Object.assign(new Error("EPERM: operation not permitted, rename 'copy' -> 'refused-save-base.db'"), { code: 'EPERM' });
    const refusing = capabilityWithOpen(fs.promises.open, {}, {
      renameSync: (() => { throw refusal; }) as typeof fs.renameSync
    });

    await assert.rejects(
      writePagedWritableOverlayToFile(refusing, basePath, basePath, snapshotFor(basePath), undefined, acquireFixtureWriteLock),
      (error: unknown) => {
        // Only Windows refuses to replace a file another program has open.
        const reported = (error as Error).cause as NodeJS.ErrnoException;
        if (process.platform === 'win32') {
          assert.match((error as Error).message, /another program has the file open/);
          assert.strictEqual(reported.cause, refusal);
          assert.strictEqual(reported.code, 'EPERM');
        } else {
          assert.strictEqual(reported, refusal);
        }
        return true;
      }
    );

    assert.deepStrictEqual(new Uint8Array(fs.readFileSync(basePath)), original);
    assert.ok(!fs.readdirSync(fixtureDir).some(name => name.includes('refused-save-base.db.sqlite-explorer')));
  });

  it('waits for a lock that is held for a moment, then replaces the database', async () => {
    const basePath = path.join(fixtureDir, 'momentary-lock-base.db');
    fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
    let attempts = 0;
    const busyOnce = () => {
      if (++attempts === 1) throw Object.assign(new Error('another connection holds a lock'), { momentary: true });
      return acquireFixtureWriteLock();
    };

    const result = await writePagedWritableOverlayToFile(fs, basePath, basePath, snapshotFor(basePath), undefined, busyOnce);

    assert.strictEqual(attempts, 2);
    assert.deepStrictEqual(reopenOf(result), { requiresReopen: true });
    assert.deepStrictEqual(fs.readFileSync(basePath), Buffer.from([9, 8, 7, 6, 5, 6, 7, 8]));
  });

  it('does not wait for a lock that fails for another reason', async () => {
    const basePath = path.join(fixtureDir, 'failed-lock-base.db');
    const original = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    fs.writeFileSync(basePath, original);
    let attempts = 0;
    const failing = () => {
      attempts++;
      throw new Error('this host has no SQLite write locking');
    };

    await assert.rejects(
      writePagedWritableOverlayToFile(fs, basePath, basePath, snapshotFor(basePath), undefined, failing)
    );

    assert.strictEqual(attempts, 1);
    assert.deepStrictEqual(new Uint8Array(fs.readFileSync(basePath)), original);
  });

  it('replaces the database once Windows stops refusing it', async () => {
    const basePath = path.join(fixtureDir, 'refused-twice-base.db');
    const original = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    fs.writeFileSync(basePath, original);
    const refusal = Object.assign(new Error("EPERM: operation not permitted, rename 'copy' -> 'refused-twice-base.db'"), { code: 'EPERM' });
    let attempts = 0;
    const refusingTwice = capabilityWithOpen(fs.promises.open, {}, {
      renameSync: ((from: fs.PathLike, to: fs.PathLike) => {
        if (++attempts <= 2) throw refusal;
        fs.renameSync(from, to);
      }) as typeof fs.renameSync
    });
    const save = writePagedWritableOverlayToFile(refusingTwice, basePath, basePath, snapshotFor(basePath), undefined, acquireFixtureWriteLock);

    if (process.platform === 'win32') {
      assert.deepStrictEqual(reopenOf(await save), { requiresReopen: true });
      assert.strictEqual(attempts, 3);
      assert.deepStrictEqual(fs.readFileSync(basePath), Buffer.from([9, 8, 7, 6, 5, 6, 7, 8]));
    } else {
      // Nothing but Windows refuses a rename for a moment, so nothing is tried again.
      await assert.rejects(save);
      assert.strictEqual(attempts, 1);
      assert.deepStrictEqual(new Uint8Array(fs.readFileSync(basePath)), original);
    }
    assert.ok(!fs.readdirSync(fixtureDir).some(name => name.includes('refused-twice-base.db.sqlite-explorer')));
  });

  it('fsyncs the replacement directory after the atomic rename', async () => {
    const basePath = path.join(fixtureDir, 'directory-sync-base.db');
    const targetPath = path.join(fixtureDir, 'directory-sync-target.db');
    fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
    let directorySyncCalls = 0;
    const open = async (...args: Parameters<typeof fs.promises.open>) => {
      const handle = await fs.promises.open(...args);
      if (String(args[0]) !== fixtureDir || args[1] !== (fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0))) return handle;
      const realSync = handle.sync.bind(handle);
      return new Proxy(handle, {
        get(target, property) {
          if (property === 'sync') {
            return async () => {
              directorySyncCalls++;
              await realSync();
            };
          }
          const value = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        }
      });
    };

    await writePagedWritableOverlayToFile(
      capabilityWithOpen(open as typeof fs.promises.open),
      basePath,
      targetPath,
      snapshotFor(basePath)
    );

    assert.strictEqual(directorySyncCalls, 1);
  });

  it('reports directory fsync failure as durability uncertainty after a successful rename', async () => {
    const basePath = path.join(fixtureDir, 'directory-sync-warning-base.db');
    const targetPath = path.join(fixtureDir, 'directory-sync-warning-target.db');
    fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
    const warnings: Array<{ message: string; error: unknown }> = [];
    const open = async (...args: Parameters<typeof fs.promises.open>) => {
      const handle = await fs.promises.open(...args);
      if (String(args[0]) !== fixtureDir || args[1] !== (fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0))) return handle;
      return new Proxy(handle, {
        get(target, property) {
          if (property === 'sync') {
            return async () => { throw new Error('synthetic directory fsync failure'); };
          }
          const value = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        }
      });
    };

    const result = await writePagedWritableOverlayToFile(
      capabilityWithOpen(open as typeof fs.promises.open),
      basePath,
      targetPath,
      snapshotFor(basePath),
      (_level, message, error) => warnings.push({ message, error })
    );

    assert.deepStrictEqual(reopenOf(result), { requiresReopen: false });
    assert.deepStrictEqual(
      fs.readFileSync(targetPath),
      Buffer.from([9, 8, 7, 6, 5, 6, 7, 8])
    );
    assert.strictEqual(warnings.length, 1);
    assert.match(warnings[0].message, /durability could not be confirmed/i);
    assert.match(String(warnings[0].error), /synthetic directory fsync failure/i);
  });

  it('aborts after a post-read base mutation, removes its temp, and never renames', async () => {
    const basePath = path.join(fixtureDir, 'toctou-base.db');
    const targetPath = path.join(fixtureDir, 'toctou-target.db');
    fs.writeFileSync(basePath, Buffer.alloc(64, 3));
    const snapshot = snapshotFor(basePath, { runs: [], dirtyBytes: 0 });
    let readObserved = false;
    let renameCalls = 0;
    const isBase = firstOpenOf(basePath);
    const open = async (...args: Parameters<typeof fs.promises.open>) => {
      const handle = await fs.promises.open(...args);
      if (!isBase(args[0])) return handle;
      const realRead = handle.read.bind(handle);
      return proxyHandleRead(handle, async (...readArgs: any[]) => {
        const result = await (realRead as any)(...readArgs);
        if (!readObserved) {
          readObserved = true;
          fs.writeFileSync(basePath, Buffer.alloc(64, 4));
          const future = new Date('2100-01-01T00:00:00.000Z');
          fs.utimesSync(basePath, future, future);
        }
        return result;
      });
    };
    const capability = capabilityWithOpen(open as typeof fs.promises.open, {}, {
      renameSync: ((...args: Parameters<typeof fs.renameSync>) => {
        renameCalls++;
        return fs.renameSync(...args);
      }) as typeof fs.renameSync
    });

    await assert.rejects(
      writePagedWritableOverlayToFile(capability, basePath, targetPath, snapshot),
      /file changed on disk; reload the document/i
    );

    assert.strictEqual(readObserved, true);
    assert.strictEqual(renameCalls, 0);
    assert.strictEqual(fs.existsSync(targetPath), false);
    assert.ok(!fs.readdirSync(fixtureDir).some(name => name.includes('toctou-target.db.sqlite-explorer')));
  });

  it('aborts when a frame-bearing WAL appears at the final replacement gate', async () => {
    const basePath = path.join(fixtureDir, 'late-wal-base.db');
    const targetPath = path.join(fixtureDir, 'late-wal-target.db');
    const walPath = `${basePath}-wal`;
    const original = Buffer.alloc(64, 3);
    fs.writeFileSync(basePath, original);
    const snapshot = snapshotFor(basePath, { runs: [], dirtyBytes: 0 });
    let walCreated = false;
    let renameCalls = 0;
    const capability = capabilityWithOpen(fs.promises.open, {}, {
      statSync: ((...args: Parameters<typeof fs.statSync>) => {
        const stats = (fs.statSync as any)(...args);
        if (!walCreated && String(args[0]) === basePath) {
          // Model the external writer winning the race after the main-file
          // identity check but before the synchronous rename.
          fs.writeFileSync(walPath, Buffer.alloc(33, 7));
          walCreated = true;
        }
        return stats;
      }) as typeof fs.statSync,
      renameSync: ((...args: Parameters<typeof fs.renameSync>) => {
        renameCalls++;
        return fs.renameSync(...args);
      }) as typeof fs.renameSync
    });

    await assert.rejects(
      writePagedWritableOverlayToFile(capability, basePath, targetPath, snapshot),
      /WAL.*uncheckpointed frames.*reload/i
    );

    assert.strictEqual(walCreated, true);
    assert.strictEqual(renameCalls, 0);
    assert.deepStrictEqual(fs.readFileSync(basePath), original);
    assert.strictEqual(fs.existsSync(targetPath), false);
    assert.strictEqual(fs.statSync(walPath).size, 33, 'the external WAL must never be deleted');
    assert.ok(!fs.readdirSync(fixtureDir).some(name => name.includes('late-wal-target.db.sqlite-explorer')));
  });

  it('refuses Save As over an open target with uncheckpointed WAL frames', async () => {
    const basePath = path.join(fixtureDir, 'target-wal-base.db');
    const targetPath = path.join(fixtureDir, 'target-wal-existing.db');
    const walPath = `${targetPath}-wal`;
    const shmPath = `${targetPath}-shm`;
    fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));

    const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
    const targetDatabase = new DatabaseSync(targetPath);
    try {
      targetDatabase.exec(
        'PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; ' +
        'CREATE TABLE original_target (value TEXT); ' +
        "INSERT INTO original_target VALUES ('keep me')"
      );
      assert.ok(fs.statSync(walPath).size > 32, 'the target fixture must have WAL frames');
      assert.ok(fs.statSync(shmPath).size > 0, 'the target fixture must have shared WAL state');
      const originalTarget = fs.readFileSync(targetPath);
      const originalWal = fs.readFileSync(walPath);
      let renameCalls = 0;
      const capability = capabilityWithOpen(fs.promises.open, {}, {
        renameSync: ((...args: Parameters<typeof fs.renameSync>) => {
          renameCalls++;
          return fs.renameSync(...args);
        }) as typeof fs.renameSync
      });

      await assert.rejects(
        writePagedWritableOverlayToFile(
          capability,
          basePath,
          targetPath,
          snapshotFor(basePath)
        ),
        /Save As target.*WAL.*uncheckpointed frames/i
      );

      assert.strictEqual(renameCalls, 0);
      assert.deepStrictEqual(fs.readFileSync(targetPath), originalTarget);
      assert.deepStrictEqual(fs.readFileSync(walPath), originalWal);
      assert.ok(fs.statSync(shmPath).size > 0, 'SQLite must retain control of its shared state');
      assert.ok(
        !fs.readdirSync(fixtureDir)
          .some(name => name.includes('target-wal-existing.db.sqlite-explorer'))
      );
    } finally {
      targetDatabase.close();
    }
  });

  it('rechecks the Save As target WAL after releasing a Windows-style target lock', async () => {
    const basePath = path.join(fixtureDir, 'target-windows-base.db');
    const targetPath = path.join(fixtureDir, 'target-windows-existing.db');
    const walPath = `${targetPath}-wal`;
    fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
    const targetDatabase = new (SqlJsModule.Database as any)();
    targetDatabase.run('CREATE TABLE target_table (id INTEGER PRIMARY KEY)');
    fs.writeFileSync(targetPath, Buffer.from(targetDatabase.export()));
    targetDatabase.close();

    let lockedPath: string | undefined;
    let renameCalls = 0;
    const capability = capabilityWithOpen(fs.promises.open, {}, {
      renameSync: ((...args: Parameters<typeof fs.renameSync>) => {
        renameCalls++;
        return fs.renameSync(...args);
      }) as typeof fs.renameSync
    });

    await assert.rejects(
      writePagedWritableOverlayToFile(
        capability,
        basePath,
        targetPath,
        snapshotFor(basePath),
        undefined,
        lockPath => {
          lockedPath = lockPath;
          return {
            releaseBeforeRename: true,
            release() {
              fs.writeFileSync(walPath, Buffer.alloc(33, 7));
            }
          };
        }
      ),
      /Save As target.*WAL.*uncheckpointed frames/i
    );

    assert.strictEqual(lockedPath, fs.realpathSync(targetPath));
    assert.strictEqual(renameCalls, 0);
    assert.strictEqual(fs.statSync(walPath).size, 33);
  });

  it('keeps the no-lock fast path for a nonexistent Save As target', async () => {
    const basePath = path.join(fixtureDir, 'new-target-base.db');
    const targetPath = path.join(fixtureDir, 'new-target.db');
    fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
    let lockCalls = 0;

    const result = await writePagedWritableOverlayToFile(
      fs,
      basePath,
      targetPath,
      snapshotFor(basePath),
      undefined,
      () => {
        lockCalls++;
        throw new Error('a new target must not acquire a SQLite lock');
      }
    );

    assert.deepStrictEqual(reopenOf(result), { requiresReopen: false });
    assert.strictEqual(lockCalls, 0);
  });

  it('goes by what an open descriptor says of the file it replaces, where a lookup by name shows older times until the file is opened', async () => {
    // As the save resolves it (Windows: long names, as the system spells them).
    const directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-explorer-paged-opened-')));
    try {
      const basePath = path.join(directory, 'base.db');
      const targetPath = path.join(directory, 'target.db');
      fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
      for (const change of [undefined, 'in place', 'another file'] as const) {
        fs.writeFileSync(targetPath, 'old database bytes');
        // A client of a file server (macOS on SMB) shows the times it gave a file it wrote until
        // something opens the file, and the server's after: here 18 ms earlier until then.
        let opened = false;
        let changed = false;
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
        // Windows: names compare without case, and a path may come in its extended form.
        const byName = (name: unknown): boolean => {
          const given = path.resolve(String(name).replace(/^\\\\\?\\/, ''));
          return process.platform === 'win32' ? given.toLowerCase() === targetPath.toLowerCase() : given === targetPath;
        };
        // Another program changes the file after the save first looked at it: once the copy is made.
        const changeOnce = (name: unknown): void => {
          if (changed || !String(name).endsWith('.tmp')) return;
          changed = true;
          if (change === 'in place') fs.writeFileSync(targetPath, 'old database bytez');
          if (change === 'another file') {
            fs.writeFileSync(`${targetPath}-other`, 'old database bytes');
            fs.renameSync(`${targetPath}-other`, targetPath);
          }
        };
        const promises = new Proxy(fs.promises, {
          get(real, key) {
            const value = Reflect.get(real, key);
            if (key === 'open') return async (name: fs.PathLike, ...rest: unknown[]) => {
              const handle = await (value as (...given: unknown[]) => Promise<unknown>).call(real, name, ...rest);
              if (byName(name)) opened = true;
              changeOnce(name);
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
              changeOnce(name);
              return descriptor;
            };
            if (key === 'statSync' || key === 'lstatSync') return (name: fs.PathLike, ...rest: unknown[]) => {
              const found = (value as (...given: unknown[]) => object).call(real, name, ...rest);
              return byName(name) ? older(found) : found;
            };
            return typeof value === 'function' ? value.bind(real) : value;
          }
        });
        const failure = await writePagedWritableOverlayToFile(files, basePath, targetPath, snapshotFor(basePath), undefined, acquireFixtureWriteLock)
          .then(() => undefined, (error: unknown) => error);

        assert.ok(opened, String(change));
        if (change === undefined) {
          assert.strictEqual(failure, undefined, String(failure));
          assert.deepStrictEqual(fs.readFileSync(targetPath), Buffer.from([9, 8, 7, 6, 5, 6, 7, 8]));
        } else {
          assert.ok(changed, change);
          assert.match(String((failure as Error)?.message), /Save target changed on disk; retry the save\./, change);
          assert.notDeepStrictEqual(fs.readFileSync(targetPath), Buffer.from([9, 8, 7, 6, 5, 6, 7, 8]), change);
        }
        assert.deepStrictEqual(fs.readdirSync(directory).sort(), ['base.db', 'target.db'], String(change));
      }
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  for (const put of [undefined, 'a file of another account\'s renamed onto its name'] as const) {
    it(put === undefined
      ? 'writes into its own file where nothing here reads the file\'s entries, which keeps its number (Linux)'
      : `writes nothing into ${put} as the copy into its own file opens it (Linux)`, { skip: process.platform !== 'linux' && 'the route is Linux\'s' }, async (t) => {
      nothingReadsEntries(t);
      const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
      const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-explorer-paged-into-')));
      t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
      const basePath = path.join(directory, 'base.db');
      const made = new DatabaseSync(basePath);
      try {
        made.exec("CREATE TABLE t(v); INSERT INTO t VALUES ('base marker')");
      } finally {
        made.close();
      }
      const before = fs.readFileSync(basePath);
      const id = fs.statSync(basePath, { bigint: true }).ino;
      // Unchanged content: the overlay holds the base's own first bytes.
      const snapshot = snapshotFor(basePath, { runs: [{ startChunkIndex: 0, data: new Uint8Array(before.subarray(0, 4)).buffer }] });
      const sqlite = require('node:sqlite') as { backup: (...args: unknown[]) => Promise<unknown> };
      const backup = sqlite.backup;
      t.after(() => { sqlite.backup = backup; });
      let putThere = false;
      if (put) {
        sqlite.backup = (...args: unknown[]) => {
          if (!putThere) {
            putThere = true;
            fs.renameSync(basePath, `${basePath}.moved`);
            fs.writeFileSync(basePath, '', { mode: 0o666 });
          }
          return backup(...args);
        };
      }
      // The copy made in this process, where the backup is seen (helpers/save-child).
      const saved = withoutChild(() => writePagedWritableOverlayToFile(fs, basePath, basePath, snapshot, undefined));
      if (put === undefined) {
        const result = await saved;
        assert.deepStrictEqual(reopenOf(result), { requiresReopen: true });
        assert.strictEqual(fs.statSync(basePath, { bigint: true }).ino, id);
        assert.strictEqual(result.installed?.ino, id);
        const reader = new DatabaseSync(basePath, { readOnly: true });
        try {
          assert.strictEqual(reader.prepare('SELECT v FROM t').get()?.v, 'base marker');
        } finally {
          reader.close();
        }
        assert.deepStrictEqual(fs.readdirSync(directory), ['base.db']);
      } else {
        const failure = await saved.then(() => undefined, (error: unknown) => error);
        assert.ok(putThere);
        // What is under the name first, then how the save ended.
        assert.strictEqual(fs.readFileSync(basePath).byteLength, 0);
        assert.match(String((failure as Error | undefined)?.message), /changed/);
        assert.ok(fs.readFileSync(`${basePath}.moved`).equals(before));
        assert.deepStrictEqual(fs.readdirSync(directory).sort(), ['base.db', 'base.db.moved']);
      }
    });
  }

  it('writes into its own file where that file\'s stored list refuses its removal, which keeps its number and its list; beside others who can rename, the refused copy is not left behind (macOS)', { skip: process.platform !== 'darwin' && 'stored lists are read on macOS' }, async (t) => {
    const before = accessEntryTools.use;
    accessEntryTools.use = undefined;
    accessEntryTools.storedLists = undefined;
    t.after(() => { accessEntryTools.use = before; accessEntryTools.storedLists = false; });
    const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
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
    for (const arm of ['refuses its removal', 'ordinary', 'refuses its removal, in a folder others can rename in'] as const) {
      const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-explorer-paged-refusing-')));
      t.after(() => {
        spawnSync('/bin/chmod', ['-R', '-N', directory]);
        fs.rmSync(directory, { recursive: true, force: true });
      });
      fs.chmodSync(directory, arm.endsWith('rename in') ? 0o777 : 0o700);
      const basePath = path.join(directory, 'base.db');
      const made = new DatabaseSync(basePath);
      try {
        made.exec("CREATE TABLE t(v); INSERT INTO t VALUES ('base marker')");
      } finally {
        made.close();
      }
      if (arm !== 'ordinary') assert.strictEqual(spawnSync('/bin/chmod', ['+a', 'everyone deny delete', basePath]).status, 0);
      assert.strictEqual(spawnSync('/bin/chmod', ['+a', 'user:nobody allow read', basePath]).status, 0);
      const was = stored(basePath);
      const content = fs.readFileSync(basePath);
      const id = fs.statSync(basePath, { bigint: true }).ino;
      // Unchanged content: the overlay holds the base's own first bytes.
      const snapshot = snapshotFor(basePath, { runs: [{ startChunkIndex: 0, data: new Uint8Array(content.subarray(0, 4)).buffer }] });
      const failure = await writePagedWritableOverlayToFile(fs, basePath, basePath, snapshot, undefined).then(() => undefined, (error: unknown) => error);
      if (arm.endsWith('rename in')) {
        // The rename is refused, as before, and the copy that took the file's list is removed.
        assert.match(String((failure as Error | undefined)?.message), /permission denied|not permitted|EACCES|EPERM/i, arm);
        assert.doesNotMatch(String((failure as Error).message), /cleanup also failed/, arm);
      } else {
        assert.strictEqual(failure, undefined, `${arm}: ${String(failure)}`);
        assert.strictEqual(fs.statSync(basePath, { bigint: true }).ino === id, arm === 'refuses its removal', arm);
      }
      const reader = new DatabaseSync(basePath, { readOnly: true });
      try {
        assert.strictEqual(reader.prepare('SELECT v FROM t').get()?.v, 'base marker', arm);
      } finally {
        reader.close();
      }
      assert.deepStrictEqual(stored(basePath), was, arm);
      assert.deepStrictEqual(fs.readdirSync(directory), ['base.db'], arm);
    }
  });

  it('locks and replaces a clean existing SQLite Save As target', async () => {
    const basePath = path.join(fixtureDir, 'clean-target-base.db');
    const targetPath = path.join(fixtureDir, 'clean-target-existing.db');
    const originalBase = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    fs.writeFileSync(basePath, originalBase);
    const targetDatabase = new (SqlJsModule.Database as any)();
    targetDatabase.run('CREATE TABLE old_target (id INTEGER PRIMARY KEY)');
    fs.writeFileSync(targetPath, Buffer.from(targetDatabase.export()));
    targetDatabase.close();
    let lockedPath: string | undefined;
    let releaseCalls = 0;

    const result = await writePagedWritableOverlayToFile(
      fs,
      basePath,
      targetPath,
      snapshotFor(basePath),
      undefined,
      databasePath => {
        lockedPath = databasePath;
        return { release: () => { releaseCalls++; } };
      }
    );

    assert.deepStrictEqual(reopenOf(result), { requiresReopen: false });
    assert.strictEqual(lockedPath, fs.realpathSync(targetPath));
    assert.strictEqual(releaseCalls, 1);
    assert.deepStrictEqual(fs.readFileSync(targetPath), Buffer.from([9, 8, 7, 6, 5, 6, 7, 8]));
  });

  it('takes its lock as before on a Save As target another program wrote into before it, and stops after it', async () => {
    const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
    const directory = fs.mkdtempSync(path.join(fixtureDir, 'journal-'));
    const basePath = path.join(directory, 'base.db');
    const targetPath = path.join(directory, 'target.db');
    writeDatabase(basePath);
    writeDatabase(targetPath);
    const wal = `${fs.realpathSync(targetPath)}-wal`;
    let wrote = false;
    let locks = 0;
    const capability = capabilityWithOpen(fs.promises.open, {}, {
      statSync: ((file: fs.PathLike, options?: fs.StatSyncOptions) => {
        if (!wrote && String(file) === wal) {
          wrote = true;
          const writer = new DatabaseSync(targetPath);
          try { writer.exec("INSERT INTO t VALUES ('four')"); } finally { writer.close(); }
        }
        return fs.statSync(file, options);
      }) as typeof fs.statSync
    });
    await assert.rejects(
      writePagedWritableOverlayToFile(capability, basePath, targetPath, snapshotFor(basePath), undefined, lockedPath => {
        locks++;
        return acquireSqliteWriteLock(lockedPath);
      }),
      /Save target changed on disk; retry the save\./
    );

    assert.strictEqual(wrote, true);
    assert.strictEqual(locks, 1);
    const reader = new DatabaseSync(targetPath, { readOnly: true });
    try {
      assert.strictEqual(reader.prepare('SELECT count(*) AS n FROM t').get()?.n, 4);
    } finally {
      reader.close();
    }
  });

  it('releases a Windows-style SQLite handle before rename and repeats the final gates', async () => {
    const basePath = path.join(fixtureDir, 'windows-sharing-base.db');
    fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
    let released = false;
    let postReleaseBaseChecks = 0;
    const events: string[] = [];
    const capability = capabilityWithOpen(fs.promises.open, {}, {
      statSync: ((...args: Parameters<typeof fs.statSync>) => {
        if (released && String(args[0]) === basePath) {
          postReleaseBaseChecks++;
          events.push('post-release-base-check');
        }
        return (fs.statSync as any)(...args);
      }) as typeof fs.statSync,
      renameSync: ((...args: Parameters<typeof fs.renameSync>) => {
        if (!released) {
          throw Object.assign(
            new Error('simulated Windows sharing violation: SQLite handle still open'),
            { code: 'EPERM' }
          );
        }
        assert.ok(postReleaseBaseChecks > 0, 'identity gates must rerun after releasing the lock');
        events.push('rename');
        return fs.renameSync(...args);
      }) as typeof fs.renameSync
    });

    await writePagedWritableOverlayToFile(
      capability,
      basePath,
      basePath,
      snapshotFor(basePath),
      undefined,
      () => ({
        releaseBeforeRename: true,
        release() {
          released = true;
          events.push('release');
        }
      })
    );

    assert.deepStrictEqual(events.slice(-2), ['post-release-base-check', 'rename']);
    assert.ok(events.indexOf('release') < events.indexOf('post-release-base-check'));
  });

  it('closes the copy source before replacement and rejects changes during its close', async () => {
    for (const mutateAtClose of [false, true]) {
      const basePath = path.join(fixtureDir, `source-close-${mutateAtClose}.db`);
      fs.writeFileSync(basePath, Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]));
      let sourceOpen = false;
      let renamed = false;
      const open = async (...args: Parameters<typeof fs.promises.open>) => {
        const handle = await fs.promises.open(...args);
        if (String(args[0]) !== basePath) return handle;
        sourceOpen = true;
        return new Proxy(handle, {
          get(target, property) {
            if (property === 'close') return async () => {
              await target.close();
              sourceOpen = false;
              if (mutateAtClose) fs.writeFileSync(basePath, Buffer.alloc(16, 7));
            };
            const value = Reflect.get(target, property, target);
            return typeof value === 'function' ? value.bind(target) : value;
          }
        });
      };
      const capability = capabilityWithOpen(open as typeof fs.promises.open, {}, {
        renameSync: ((...args: Parameters<typeof fs.renameSync>) => {
          assert.strictEqual(sourceOpen, false, 'Windows replacement cannot retain a read handle');
          renamed = true;
          return fs.renameSync(...args);
        }) as typeof fs.renameSync
      });
      const save = writePagedWritableOverlayToFile(
        capability, basePath, basePath, snapshotFor(basePath), undefined, acquireFixtureWriteLock
      );
      if (mutateAtClose) {
        await assert.rejects(save, /file changed on disk|save target changed on disk/i);
        assert.strictEqual(renamed, false);
        assert.deepStrictEqual(fs.readFileSync(basePath), Buffer.alloc(16, 7));
      } else {
        await save;
        assert.strictEqual(renamed, true);
        assert.deepStrictEqual(fs.readFileSync(basePath), Buffer.from([9, 8, 7, 6, 5, 6, 7, 8]));
      }
    }
  });

  it('rejects WAL frames that appear after releasing a Windows-style lock', async () => {
    const basePath = path.join(fixtureDir, 'windows-post-release-wal-base.db');
    const walPath = `${basePath}-wal`;
    fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
    let renameCalls = 0;
    const capability = capabilityWithOpen(fs.promises.open, {}, {
      renameSync: ((...args: Parameters<typeof fs.renameSync>) => {
        renameCalls++;
        return fs.renameSync(...args);
      }) as typeof fs.renameSync
    });

    await assert.rejects(
      writePagedWritableOverlayToFile(
        capability,
        basePath,
        basePath,
        snapshotFor(basePath),
        undefined,
        () => ({
          releaseBeforeRename: true,
          release() {
            fs.writeFileSync(walPath, Buffer.alloc(33, 7));
          }
        })
      ),
      /WAL.*uncheckpointed frames.*reload/i
    );

    assert.strictEqual(renameCalls, 0);
  });

  it('holds a cross-process SQLite write lock through rename on POSIX', async (t) => {
    if (process.platform === 'win32') {
      t.skip('Windows must close SQLite handles before rename; covered by unit simulation');
      return;
    }
    const binary = bundledNativeBinary();
    if (!binary) {
      t.skip('no bundled native SQLite runtime for this platform');
      return;
    }

    const basePath = path.join(fixtureDir, 'cross-process-lock-base.db');
    const db = new (SqlJsModule.Database as any)();
    db.run(
      'CREATE TABLE items (id INTEGER PRIMARY KEY, value TEXT); ' +
      "INSERT INTO items VALUES (1, 'original')"
    );
    fs.writeFileSync(basePath, Buffer.from(db.export()));
    db.close();

    const snapshot = snapshotFor(basePath, { runs: [], dirtyBytes: 0 });
    let externalWriter: ReturnType<typeof spawnSync> | undefined;
    const capability = capabilityWithOpen(fs.promises.open, {}, {
      renameSync: ((...args: Parameters<typeof fs.renameSync>) => {
        // This is the exact cross-process window under review: the external
        // connection switches the rollback database to WAL and commits after
        // every metadata/WAL check, immediately before the replacement.
        const script =
          "const sqlite = await import('tjs:sqlite');" +
          `const db = new sqlite.Database(${JSON.stringify(basePath)});` +
          "db.exec(\"PRAGMA busy_timeout=50; PRAGMA journal_mode=WAL; " +
          "UPDATE items SET value='external' WHERE id=1\");" +
          'db.close();';
        externalWriter = spawnSync(binary, ['eval', script], {
          encoding: 'utf8',
          timeout: 2_000
        });
        return fs.renameSync(...args);
      }) as typeof fs.renameSync
    });

    await writePagedWritableOverlayToFile(
      capability,
      basePath,
      basePath,
      snapshot
    );

    assert.ok(externalWriter, 'the external writer probe must run inside renameSync');
    assert.notStrictEqual(
      externalWriter.status,
      0,
      'BEGIN IMMEDIATE must keep the external WAL writer from committing in the final window'
    );
    const reopened = new (SqlJsModule.Database as any)(fs.readFileSync(basePath));
    try {
      assert.deepStrictEqual(
        reopened.exec('SELECT value FROM items WHERE id=1')[0].values,
        [['original']]
      );
    } finally {
      reopened.close();
    }
  });

  it('refuses an in-place temp chmod after close with the same inode and size', async () => {
    const basePath = path.join(fixtureDir, 'temp-swap-base.db');
    const targetPath = path.join(fixtureDir, 'temp-swap-target.db');
    fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
    let temporaryMutated = false;
    let renameCalls = 0;
    const capability = capabilityWithOpen(fs.promises.open, {}, {
      lstatSync: ((...args: Parameters<typeof fs.lstatSync>) => {
        const candidatePath = String(args[0]);
        if (!temporaryMutated && candidatePath.includes('temp-swap-target.db.sqlite-explorer') && candidatePath.endsWith('.tmp')) {
          temporaryMutated = true;
          const before = fs.lstatSync(candidatePath, { bigint: true });
          // A mode the file does not have yet. A chmod to its present mode
          // changes nothing some file systems record: a folder shared into a
          // container from macOS keeps the same ctime.
          fs.chmodSync(candidatePath, Number(before.mode & 0o777n) ^ 0o040);
          const after = fs.lstatSync(candidatePath, { bigint: true });
          assert.strictEqual(after.ino, before.ino);
          assert.strictEqual(after.size, before.size);
          assert.notStrictEqual(after.mode, before.mode);
        }
        return (fs.lstatSync as any)(...args);
      }) as typeof fs.lstatSync,
      renameSync: ((...args: Parameters<typeof fs.renameSync>) => {
        renameCalls++;
        return fs.renameSync(...args);
      }) as typeof fs.renameSync
    });

    await assert.rejects(
      writePagedWritableOverlayToFile(
        capability,
        basePath,
        targetPath,
        snapshotFor(basePath)
      ),
      /temporary database changed before rename/i
    );

    assert.strictEqual(temporaryMutated, true);
    assert.strictEqual(renameCalls, 0);
    assert.strictEqual(fs.existsSync(targetPath), false);
    assert.ok(!fs.readdirSync(fixtureDir).some(name => name.includes('temp-swap-target.db.sqlite-explorer')));
  });

  it('refuses an existing Save As target chmod after initial resolution', async (t) => {
    if (process.platform === 'win32') {
      t.skip(NO_POSIX_MODES);
      return;
    }
    const basePath = path.join(fixtureDir, 'target-chmod-base.db');
    const targetPath = path.join(fixtureDir, 'target-chmod-target.db');
    fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
    fs.writeFileSync(targetPath, Buffer.alloc(8, 0x55));
    fs.chmodSync(targetPath, 0o600);
    let targetMutated = false;
    let renameCalls = 0;
    const capability = capabilityWithOpen(fs.promises.open, {}, {
      statSync: ((...args: Parameters<typeof fs.statSync>) => {
        if (!targetMutated && String(args[0]) === fs.realpathSync(targetPath)) {
          targetMutated = true;
          fs.chmodSync(targetPath, 0o644);
        }
        return (fs.statSync as any)(...args);
      }) as typeof fs.statSync,
      renameSync: ((...args: Parameters<typeof fs.renameSync>) => {
        renameCalls++;
        return fs.renameSync(...args);
      }) as typeof fs.renameSync
    });

    await assert.rejects(
      writePagedWritableOverlayToFile(
        capability,
        basePath,
        targetPath,
        snapshotFor(basePath)
      ),
      /save target changed on disk/i
    );

    assert.strictEqual(targetMutated, true);
    assert.strictEqual(renameCalls, 0);
    assert.deepStrictEqual(fs.readFileSync(targetPath), Buffer.alloc(8, 0x55));
    assert.ok(!fs.readdirSync(fixtureDir).some(name => name.includes('target-chmod-target.db.sqlite-explorer')));
  });

  it('uses no promise-based filesystem operations after the temp closes', async () => {
    const basePath = path.join(fixtureDir, 'sync-commit-base.db');
    const targetPath = path.join(fixtureDir, 'sync-commit-target.db');
    fs.writeFileSync(basePath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
    let temporaryClosed = false;
    const open = async (...args: Parameters<typeof fs.promises.open>) => {
      const handle = await fs.promises.open(...args);
      if (args[1] !== 'wx') return handle;
      const realClose = handle.close.bind(handle);
      return new Proxy(handle, {
        get(target, property) {
          if (property === 'close') {
            return async () => {
              await realClose();
              temporaryClosed = true;
            };
          }
          const value = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        }
      });
    };
    const rejectAfterClose = <T extends (...args: any[]) => Promise<any>>(method: T): T => (
      (async (...args: Parameters<T>) => {
        if (temporaryClosed) {
          throw new Error('promise-based filesystem operation after temp close');
        }
        return method(...args);
      }) as T
    );
    const capability = capabilityWithOpen(open as typeof fs.promises.open, {
      stat: rejectAfterClose(fs.promises.stat),
      lstat: rejectAfterClose(fs.promises.lstat),
      realpath: rejectAfterClose(fs.promises.realpath),
      rename: rejectAfterClose(fs.promises.rename)
    });

    const result = await writePagedWritableOverlayToFile(
      capability,
      basePath,
      targetPath,
      snapshotFor(basePath)
    );

    assert.strictEqual(temporaryClosed, true);
    assert.deepStrictEqual(reopenOf(result), { requiresReopen: false });
    assert.deepStrictEqual(
      fs.readFileSync(targetPath),
      Buffer.from([9, 8, 7, 6, 5, 6, 7, 8])
    );
  });
});

describe('the destination\'s folder of a paged save on Windows', { skip: process.platform === 'win32' ? false : 'Windows only' }, () => {
  it('stays where the path resolved it while the copy is made, and is let go afterwards', async () => {
    const parent = fs.mkdtempSync(path.join(fixtureDir, 'held-'));
    const folder = path.join(parent, 'folder');
    fs.mkdirSync(folder);
    const basePath = path.join(parent, 'held-base.db');
    const targetPath = path.join(folder, 'held-target.db');
    fs.writeFileSync(basePath, Buffer.alloc(64, 3));
    let exchange: string | undefined;
    const open = async (...args: Parameters<typeof fs.promises.open>) => {
      if (args[1] === 'wx' && exchange === undefined) {
        // Another program exchanges the folder for one of its own before the copy is made.
        try {
          fs.renameSync(folder, path.join(parent, 'away'));
          fs.mkdirSync(folder);
          exchange = 'exchanged';
        } catch (error) {
          exchange = (error as NodeJS.ErrnoException).code ?? String(error);
        }
      }
      return fs.promises.open(...args);
    };
    await writePagedWritableOverlayToFile(
      capabilityWithOpen(open as typeof fs.promises.open),
      basePath,
      targetPath,
      snapshotFor(basePath),
      undefined,
      acquireFixtureWriteLock
    );
    assert.ok(exchange);
    assert.notStrictEqual(exchange, 'exchanged');
    assert.deepStrictEqual(fs.readdirSync(folder), ['held-target.db']);
    fs.renameSync(folder, path.join(parent, 'after'));
  });

  it('holds the folder of the file a destination that is a link leads to, and saves into that file', { skip: NO_FILE_SYMLINKS }, async () => {
    const parent = fs.mkdtempSync(path.join(fixtureDir, 'held-'));
    const folder = path.join(parent, 'folder'), links = path.join(parent, 'links');
    fs.mkdirSync(folder);
    fs.mkdirSync(links);
    const basePath = path.join(parent, 'held-base.db');
    const real = path.join(folder, 'real.db'), link = path.join(links, 'link.db'), control = path.join(parent, 'control.db');
    fs.writeFileSync(basePath, Buffer.alloc(64, 3));
    fs.writeFileSync(real, 'not a database');
    fs.symlinkSync(real, link, 'file');
    // Control: the same save into a file of its own name.
    await writePagedWritableOverlayToFile(fs, basePath, control, snapshotFor(basePath), undefined, acquireFixtureWriteLock);
    let exchange: string | undefined;
    const open = async (...args: Parameters<typeof fs.promises.open>) => {
      if (args[1] === 'wx' && exchange === undefined) {
        try {
          fs.renameSync(folder, path.join(parent, 'away'));
          fs.mkdirSync(folder);
          exchange = 'exchanged';
        } catch (error) {
          exchange = (error as NodeJS.ErrnoException).code ?? String(error);
        }
      }
      return fs.promises.open(...args);
    };
    await writePagedWritableOverlayToFile(
      capabilityWithOpen(open as typeof fs.promises.open),
      basePath,
      link,
      snapshotFor(basePath),
      undefined,
      acquireFixtureWriteLock
    );
    assert.ok(exchange);
    assert.notStrictEqual(exchange, 'exchanged');
    assert.deepStrictEqual(fs.readFileSync(real), fs.readFileSync(control));
    assert.strictEqual(fs.lstatSync(link).isSymbolicLink(), true);
    assert.deepStrictEqual(fs.readdirSync(folder), ['real.db']);
    assert.deepStrictEqual(fs.readdirSync(links), ['link.db']);
  });
});
