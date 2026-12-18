import './vscode_mock_setup';

import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import initSqlJs from '../../vendor/sql.js/sql-wasm.js';
import {
  createDatabaseEngine,
  createEngineFromModule,
  createWorkerEndpoint,
  WasmDatabaseEngine
} from '../../src/core/sqlite-db';
import type { WasmEngineModule } from '../../src/core/engine/wasm/WasmDatabaseEngine';
import type { DatabaseInitConfig, DatabaseInitResult } from '../../src/core/types';
import { HostBridge } from '../../src/hostBridge';
import { Transfer } from '../../src/core/rpc';
import { encodePrimaryKeyRecordId } from '../../src/core/row-identity';
import { writePagedWritableOverlayToFile } from '../../src/pagedWritableSave';
import { leftoverSweeps } from '../../src/atomicDatabaseWrite';

/**
 * Desktop WASM-fallback paged routing matrix at the engine layer
 * (createDatabaseEngine / createEngineFromModule / the worker endpoint),
 * against the REAL vendored sql.js fork and real files on disk:
 *
 *   below the paging threshold            -> buffer, editable, byte-identical
 *   above threshold + openPagedWritable   -> paged writable overlay
 *   above threshold + openPaged only      -> paged read-only snapshot
 *   above threshold + over cap           -> size rejection before paging
 *   above threshold + capabilities absent -> in-memory fallback
 *   above threshold + writable open throws -> read-only paged fallback
 *   above threshold + both opens throw    -> in-memory fallback
 *   above threshold + unsafe sibling journal -> terminal safety refusal
 *   above threshold + WAL-at-rest header  -> paged (no sibling = no frames)
 *   cap 0 or cap above file                -> still paged above the threshold
 *
 * plus fd lifecycle across successful opens, failed opens, and shutdown.
 */

const wasmBinary = new Uint8Array(
  fs.readFileSync(path.resolve(process.cwd(), 'assets/sqlite3.wasm'))
).buffer;

let SqlJsModule: WasmEngineModule;
let fixtureDir: string;
let dbPath: string;
let dbBytes: Uint8Array;
let walMarkedPath: string;
let framedWalDbPath: string;
let garbagePath: string;
let generationDbPath: string;
let nextGenerationBytes: Uint8Array;

/** Paging threshold placed below every fixture; finite-cap tests opt in. */
const TINY_GATE = 4096;

// On Linux a paged engine also holds the folder its file was read in open,
// to find that folder where it moves (`holdFolder` in folderAccess.ts).
const FOLDER_FDS = process.platform === 'linux' ? 1 : 0;

function openFdCount(): number | undefined {
  // /dev/fd lists this process's descriptors on both macOS and Linux.
  try {
    return fs.readdirSync('/dev/fd').length;
  } catch {
    return undefined;
  }
}

before(async () => {
  SqlJsModule = await (initSqlJs as any)({ wasmBinary }) as WasmEngineModule;
  const tmpRoot = path.join(process.cwd(), '.tmp');
  fs.mkdirSync(tmpRoot, { recursive: true });
  fixtureDir = fs.mkdtempSync(path.join(tmpRoot, 'paged-fallback-'));

  const db = new (SqlJsModule.Database as any)();
  db.run('CREATE TABLE fixtures (id INTEGER PRIMARY KEY, label TEXT)');
  const insert = db.prepare('INSERT INTO fixtures VALUES (?, ?)');
  for (let index = 1; index <= 2000; index++) {
    insert.run([index, `row-${index}`]);
  }
  insert.free();
  dbBytes = db.export();
  db.close();
  assert.ok(dbBytes.length > TINY_GATE * 4, 'fixture must be well over the tiny gate');

  dbPath = path.join(fixtureDir, 'plain.db');
  fs.writeFileSync(dbPath, Buffer.from(dbBytes));

  // WAL-at-rest: journal_mode=WAL bytes (18/19 == 0x02) with NO sibling
  // -wal — the shape a cleanly closed WAL database has on disk.
  const walMarked = new Uint8Array(dbBytes);
  walMarked[18] = 2;
  walMarked[19] = 2;
  walMarkedPath = path.join(fixtureDir, 'wal-at-rest.db');
  fs.writeFileSync(walMarkedPath, Buffer.from(walMarked));

  // Frame-bearing sibling: only the -wal SIZE matters to the recheck
  // (32-byte header + at least one frame's worth of bytes).
  framedWalDbPath = path.join(fixtureDir, 'framed.db');
  fs.writeFileSync(framedWalDbPath, Buffer.from(dbBytes));
  fs.writeFileSync(`${framedWalDbPath}-wal`, Buffer.alloc(12392, 7));

  garbagePath = path.join(fixtureDir, 'garbage.db');
  fs.writeFileSync(garbagePath, Buffer.alloc(TINY_GATE * 3, 0x41));

  // Keep the early and late rows in different cache regions. Rewriting this
  // same inode after the early read reproduces a single query assembled from
  // one cached old leaf and one newly-read committed leaf.
  const generationDb = new (SqlJsModule.Database as any)();
  generationDb.run(
    'CREATE TABLE generation_fixture (id INTEGER PRIMARY KEY, label TEXT, padding BLOB); ' +
    'WITH RECURSIVE seq(n) AS (' +
    'SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 12000' +
    ') INSERT INTO generation_fixture ' +
    "SELECT n, CASE n WHEN 1 THEN 'oldE' WHEN 12000 THEN 'oldL' ELSE 'same' END, " +
    'zeroblob(1024) FROM seq'
  );
  generationDbPath = path.join(fixtureDir, 'generation.db');
  fs.writeFileSync(generationDbPath, Buffer.from(generationDb.export()));
  generationDb.run(
    "UPDATE generation_fixture SET label = CASE id WHEN 1 THEN 'newE' ELSE 'newL' END " +
    'WHERE id IN (1, 12000)'
  );
  nextGenerationBytes = generationDb.export();
  generationDb.close();
});

after(() => {
  if (fixtureDir) fs.rmSync(fixtureDir, { recursive: true, force: true });
});

// The descriptor counts below are the whole process's. After a save has
// returned, the extension looks in the background for what saves stopped half
// way left (sweepLeftoversLater) and holds a folder open while it lists it.
beforeEach(async () => {
  await leftoverSweeps.pending;
});

function overGateConfig(filePath: string, extra: Partial<DatabaseInitConfig> = {}): DatabaseInitConfig {
  return {
    content: null,
    filePath,
    maxSize: 0,
    pagedOpenThresholdBytes: TINY_GATE,
    readOnlyMode: false,
    allowPagedFallback: true,
    ...extra
  };
}

/**
 * Clone the real constructor without inheriting any static paged capability.
 * Individual helpers add back exactly the capability needed by that test.
 */
function maskPagedCapabilities(module: WasmEngineModule): WasmEngineModule {
  const Original = module.Database;
  const BufferOnly: any = function BufferOnlyDatabase(...args: unknown[]) {
    return Reflect.construct(Original, args as never[], BufferOnly);
  };
  BufferOnly.prototype = Original.prototype;
  return { ...module, Database: BufferOnly };
}

/** A stale intermediate build: read-only paging exists, writable paging does not. */
function maskOpenPagedWritable(module: WasmEngineModule): WasmEngineModule {
  const masked = maskPagedCapabilities(module);
  (masked.Database as any).openPaged = module.Database.openPaged;
  return masked;
}

/** Writable open fails, but the read-only capability remains usable. */
function throwingOpenPagedWritable(module: WasmEngineModule): WasmEngineModule {
  const masked = maskOpenPagedWritable(module);
  (masked.Database as any).openPagedWritable = () => {
    throw new Error('synthetic writable paged open failure');
  };
  return masked;
}

/** Both paged capabilities fail, forcing the in-memory fallback. */
function throwingPagedCapabilities(module: WasmEngineModule): WasmEngineModule {
  const masked = throwingOpenPagedWritable(module);
  (masked.Database as any).openPaged = () => {
    throw new Error('synthetic read-only paged open failure');
  };
  return masked;
}

const SIZE_ERROR_PATTERN = /file size \(\d+ bytes\) exceeds the maximum allowed size \(4096 bytes\)/;
const ROLLBACK_JOURNAL_MAGIC = Buffer.from([
  0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7
]);

function writeRecoveryBearingJournal(filePath: string): void {
  const encodedPageSize = (dbBytes[16] << 8) | dbBytes[17];
  const pageSize = encodedPageSize === 1 ? 65_536 : encodedPageSize;
  const sectorSize = 512;
  const journal = Buffer.alloc(sectorSize + 4 + pageSize + 4);
  ROLLBACK_JOURNAL_MAGIC.copy(journal, 0);
  journal.writeUInt32BE(1, 8); // one page record follows the padded header
  journal.writeUInt32BE(0x52052052, 12); // checksum nonce
  journal.writeUInt32BE(Math.ceil(dbBytes.byteLength / pageSize), 16);
  journal.writeUInt32BE(sectorSize, 20);
  journal.writeUInt32BE(pageSize, 24);
  journal.writeUInt32BE(1, sectorSize);
  Buffer.from(dbBytes.subarray(0, pageSize)).copy(journal, sectorSize + 4);
  fs.writeFileSync(`${filePath}-journal`, journal);
}

describe('desktop paged fallback routing (engine layer)', () => {
  it('keeps under-gate files on the editable buffer path, byte-for-byte', async () => {
    const result = await createDatabaseEngine({
      content: null,
      filePath: dbPath,
      maxSize: dbBytes.length + 1024,
      readOnlyMode: false,
      allowPagedFallback: true
    });
    assert.strictEqual(result.storage, 'memory');
    assert.strictEqual(result.isReadOnly, false);
    const engine = result.operations!;
    try {
      // Unmodified buffer opens serialize back the identical bytes.
      const exported = await engine.serializeDatabase();
      assert.deepStrictEqual(Buffer.from(exported), Buffer.from(dbBytes));
      // And stay editable.
      await engine.updateCell('fixtures', 1, 'label', 'edited');
      const row = await engine.executeQuery('SELECT label FROM fixtures WHERE id = 1');
      assert.strictEqual(row[0].rows[0][0], 'edited');
    } finally {
      (engine as WasmDatabaseEngine).shutdown();
    }
  });

  it('uses maxSize only as a refusal gate below the paging threshold', async () => {
    await assert.rejects(
      createDatabaseEngine({
        content: null,
        filePath: dbPath,
        maxSize: TINY_GATE,
        pagedOpenThresholdBytes: dbBytes.length + 1024,
        readOnlyMode: false,
        allowPagedFallback: true
      }),
      SIZE_ERROR_PATTERN
    );
  });

  it('rejects a file above both the paging threshold and finite maxSize before opening paged', async () => {
    const masked = maskPagedCapabilities(SqlJsModule);
    let pagedOpenCalls = 0;
    const refuseToOpen = () => {
      pagedOpenCalls += 1;
      throw new Error('paged open must not be attempted above the configured cap');
    };
    (masked.Database as any).openPagedWritable = refuseToOpen;
    (masked.Database as any).openPaged = refuseToOpen;

    await assert.rejects(
      createEngineFromModule(masked, overGateConfig(dbPath, { maxSize: TINY_GATE })),
      SIZE_ERROR_PATTERN
    );
    assert.strictEqual(
      pagedOpenCalls,
      0,
      'maxSize is a refusal gate, not a backend-specific materialization limit'
    );
  });

  it('pages a file above the threshold when maxSize is above the file size', async () => {
    const result = await createDatabaseEngine(overGateConfig(dbPath, {
      maxSize: dbBytes.length + 1024
    }));
    assert.strictEqual(result.storage, 'paged');
    assert.strictEqual(result.isReadOnly, false);
    (result.operations as WasmDatabaseEngine).shutdown();
  });

  it('edits and exports an above-threshold file through the real openPagedWritable without touching its base', async () => {
    const testPath = path.join(fixtureDir, 'writable-round-trip.db');
    fs.writeFileSync(testPath, Buffer.from(dbBytes));
    const baseBefore = fs.readFileSync(testPath);
    const result = await createDatabaseEngine(overGateConfig(testPath));
    assert.strictEqual(result.storage, 'paged');
    assert.strictEqual(result.isReadOnly, false);
    const engine = result.operations!;
    try {
      await engine.updateCell('fixtures', 1, 'label', 'updated');
      await engine.insertRow('fixtures', { id: 2001, label: 'inserted' });
      await engine.deleteRows('fixtures', [2]);

      assert.deepStrictEqual(
        fs.readFileSync(testPath),
        baseBefore,
        'overlay edits must not modify the base file'
      );

      const bridge = new HostBridge(
        { webviews: new Map(), context: {} } as any,
        { databaseOperations: engine } as any
      );
      const exported = await bridge.exportDb('writable-round-trip.db');
      assert.deepStrictEqual(
        fs.readFileSync(testPath),
        baseBefore,
        'merged export must leave the base file frozen'
      );
      const reopened = new (SqlJsModule.Database as any)(exported);
      try {
        const changed = reopened.exec(
          'SELECT id, label FROM fixtures WHERE id IN (1, 2, 2001) ORDER BY id'
        );
        assert.deepStrictEqual(changed[0].values, [[1, 'updated'], [2001, 'inserted']]);
        assert.deepStrictEqual(reopened.exec('PRAGMA integrity_check')[0].values, [['ok']]);
      } finally {
        reopened.close();
      }
    } finally {
      (engine as WasmDatabaseEngine).shutdown();
    }
  });

  it('does not warn solely because a full-image export has a very large base', async () => {
    const warnings: string[] = [];
    const instance = new (SqlJsModule.Database as any)();
    const engine = new WasmDatabaseEngine(
      instance,
      5000,
      false,
      (level, ...args) => {
        if (level === 'warn') warnings.push(args.map(String).join(' '));
      },
      {},
      {
        writable: true,
        fileSizeBytes: 1024 * 1024 * 1024,
        exactCountMaxFileBytes: 0,
        baseIdentity: {
          dev: 1n,
          ino: 2n,
          size: 1024n * 1024n * 1024n,
          mtimeNs: 3n,
          mode: 0o600n
        }
      }
    );
    try {
      await engine.serializeDatabase();
      await engine.serializeDatabase();
      assert.deepStrictEqual(warnings, []);
    } finally {
      engine.shutdown();
    }
  });

  it('refuses direct writable-paged persistence instead of materializing a merged image', async () => {
    const testPath = path.join(fixtureDir, 'direct-save-refused.db');
    fs.writeFileSync(testPath, Buffer.from(dbBytes));
    const baseBefore = fs.readFileSync(testPath);
    const result = await createDatabaseEngine(overGateConfig(testPath));
    const engine = result.operations!;
    try {
      await engine.updateCell('fixtures', 1, 'label', 'must-stay-overlay-only');
      await assert.rejects(
        engine.writeToFile(testPath),
        /internal.*writable page-on-demand.*desktop host.*stream/i
      );
      assert.deepStrictEqual(fs.readFileSync(testPath), baseBefore);
    } finally {
      (engine as WasmDatabaseEngine).shutdown();
    }
  });

  it('surfaces a clean retryable error when a writable paged export starts mid-transaction', async () => {
    const testPath = path.join(fixtureDir, 'mid-transaction.db');
    fs.writeFileSync(testPath, Buffer.from(dbBytes));
    const result = await createDatabaseEngine(overGateConfig(testPath));
    const engine = result.operations!;
    try {
      await engine.executeQuery('BEGIN');
      await assert.rejects(
        engine.serializeDatabase(),
        /cannot save.*transaction.*retry after the edit completes/i
      );
      await assert.rejects(
        engine.writeToFile(testPath),
        /internal.*writable page-on-demand.*desktop host.*stream/i
      );
      assert.deepStrictEqual(fs.readFileSync(testPath), Buffer.from(dbBytes));
      await engine.executeQuery('ROLLBACK');
    } finally {
      (engine as WasmDatabaseEngine).shutdown();
    }
  });

  it('falls back to read-only openPaged when openPagedWritable is absent', async () => {
    const result = await createEngineFromModule(
      maskOpenPagedWritable(SqlJsModule),
      overGateConfig(dbPath)
    );
    assert.strictEqual(result.storage, 'paged');
    assert.strictEqual(result.isReadOnly, true);
    const engine = result.operations!;
    try {
      await assert.rejects(
        engine.updateCell('fixtures', 1, 'label', 'nope'),
        /read.?only/i
      );
      await assert.rejects(engine.setPragma('cache_size', 123), /read.?only/i);
      await assert.rejects(
        engine.serializeDatabase(),
        /read-only page-on-demand snapshot[\s\S]*writable page-on-demand support/
      );
    } finally {
      (engine as WasmDatabaseEngine).shutdown();
    }
  });

  it('uses read-only paging when the caller explicitly requests read-only mode', async () => {
    const result = await createDatabaseEngine(overGateConfig(dbPath, {
      maxSize: 0,
      readOnlyMode: true
    }));
    assert.strictEqual(result.storage, 'paged');
    assert.strictEqual(result.isReadOnly, true);
    try {
      await assert.rejects(
        result.operations!.serializeDatabase(),
        /read-only page-on-demand snapshot/
      );
    } finally {
      (result.operations as WasmDatabaseEngine).shutdown();
    }
  });

  it('rejects an above-threshold over-cap file before checking whether paged capabilities exist', async () => {
    const masked = maskPagedCapabilities(SqlJsModule);
    await assert.rejects(
      createEngineFromModule(masked, overGateConfig(dbPath, { maxSize: TINY_GATE })),
      (error: Error) => {
        assert.match(error.message, /Failed to open database file/);
        assert.match(error.message, SIZE_ERROR_PATTERN);
        return true;
      }
    );
  });

  it('rejects an above-threshold over-cap file even when paging is disabled', async () => {
    await assert.rejects(
      createDatabaseEngine(overGateConfig(dbPath, {
        maxSize: TINY_GATE,
        allowPagedFallback: false
      })),
      SIZE_ERROR_PATTERN
    );
    await assert.rejects(
      createDatabaseEngine(overGateConfig(dbPath, {
        maxSize: TINY_GATE,
        allowPagedFallback: undefined
      })),
      SIZE_ERROR_PATTERN
    );
  });

  it('falls back to read-only paging when the writable paged open throws', async () => {
    const result = await createEngineFromModule(
      throwingOpenPagedWritable(SqlJsModule),
      overGateConfig(dbPath)
    );
    assert.strictEqual(result.storage, 'paged');
    assert.strictEqual(result.isReadOnly, true);
    (result.operations as WasmDatabaseEngine).shutdown();
  });

  it('falls back to an editable in-memory open when both paged capabilities throw', async () => {
    const throwing = throwingPagedCapabilities(SqlJsModule);
    const before = openFdCount();
    const result = await createEngineFromModule(throwing, overGateConfig(dbPath));
    assert.strictEqual(result.storage, 'memory');
    assert.strictEqual(result.isReadOnly, false);
    (result.operations as WasmDatabaseEngine).shutdown();
    if (before !== undefined) {
      assert.strictEqual(openFdCount(), before, 'failed paged open must not leak its fd');
    }
  });

  it('refuses a paged snapshot when a frame-bearing sibling -wal exists', async () => {
    const before = openFdCount();
    await assert.rejects(
      createDatabaseEngine(overGateConfig(framedWalDbPath)),
      (error: Error) => {
        assert.match(error.message, /holds uncheckpointed frames/);
        return true;
      }
    );
    if (before !== undefined) {
      assert.strictEqual(openFdCount(), before);
    }
  });

  it('abandons a paged open when a frame-bearing -wal appears during openPaged', async () => {
    const originalStatSync = fs.statSync;
    let walStatCalls = 0;
    let instanceCloseCalls = 0;
    const fakeModule = maskPagedCapabilities(SqlJsModule);
    (fakeModule.Database as any).openPaged = () => ({
      exec: () => [],
      close: () => { instanceCloseCalls += 1; },
      export: () => new Uint8Array(0),
      interrupt: () => {},
      iterateStatements: () => [],
      prepare: () => { throw new Error('prepare must not run during initialization'); },
      progress_handler: () => {}
    });

    (fs as any).statSync = (candidate: fs.PathLike, ...args: unknown[]) => {
      if (String(candidate) === `${dbPath}-wal`) {
        walStatCalls += 1;
        if (walStatCalls === 1) {
          throw Object.assign(new Error('ENOENT: no -wal file'), { code: 'ENOENT' });
        }
        return { size: 33 };
      }
      return (originalStatSync as any)(candidate, ...args);
    };

    let opened: DatabaseInitResult | undefined;
    let rejected: Error | undefined;
    try {
      try {
        opened = await createEngineFromModule(fakeModule, overGateConfig(dbPath));
      } catch (error) {
        rejected = error as Error;
      }
    } finally {
      (fs as any).statSync = originalStatSync;
      (opened?.operations as WasmDatabaseEngine | undefined)?.shutdown();
    }

    assert.strictEqual(opened, undefined, 'the raced WAL must prevent a paged result');
    assert.ok(rejected);
    assert.match(rejected.message, /holds uncheckpointed frames/);
    assert.strictEqual(walStatCalls, 2, 'the sibling WAL must be checked again after openPaged');
    assert.strictEqual(instanceCloseCalls, 1, 'the rejected paged instance must be closed');
  });

  it('refuses a recovery-bearing rollback journal before invoking a paged capability', async () => {
    const testPath = path.join(fixtureDir, 'hot-journal-before-open.db');
    fs.writeFileSync(testPath, Buffer.from(dbBytes));
    writeRecoveryBearingJournal(testPath);
    const fakeModule = maskPagedCapabilities(SqlJsModule);
    let pagedOpenCalls = 0;
    const unexpectedPagedOpen = () => {
      pagedOpenCalls += 1;
      throw new Error('paged open must not run while rollback recovery may be required');
    };
    (fakeModule.Database as any).openPagedWritable = unexpectedPagedOpen;
    (fakeModule.Database as any).openPaged = unexpectedPagedOpen;

    await assert.rejects(
      createEngineFromModule(fakeModule, overGateConfig(testPath, { maxSize: 0 })),
      /rollback journal.*may require crash recovery.*cannot safely recover/i
    );
    assert.strictEqual(pagedOpenCalls, 0);
  });

  it('does not route a recovery-bearing rollback journal into the raw in-memory fallback', async () => {
    const testPath = path.join(fixtureDir, 'hot-journal-buffer.db');
    fs.writeFileSync(testPath, Buffer.from(dbBytes));
    writeRecoveryBearingJournal(testPath);

    await assert.rejects(
      createDatabaseEngine(overGateConfig(testPath, {
        maxSize: 0,
        pagedOpenThresholdBytes: dbBytes.length + 1024
      })),
      /rollback journal.*may require crash recovery.*cannot safely recover/i
    );
  });

  it('allows cold rollback-journal leftovers without a recovery-bearing header', async () => {
    for (const [name, journal] of [
      ['empty', Buffer.alloc(0)],
      ['header-only', Buffer.concat([ROLLBACK_JOURNAL_MAGIC, Buffer.alloc(504)])],
      ['zero-header', Buffer.alloc(513)],
      ['invalid-nonzero-header', Buffer.alloc(513, 0x41)]
    ] as const) {
      const testPath = path.join(fixtureDir, `cold-journal-${name}.db`);
      fs.writeFileSync(testPath, Buffer.from(dbBytes));
      fs.writeFileSync(`${testPath}-journal`, journal);
      const result = await createDatabaseEngine(overGateConfig(testPath, { maxSize: 0 }));
      assert.strictEqual(result.storage, 'paged');
      (result.operations as WasmDatabaseEngine).shutdown();
    }
  });

  it('abandons and closes a paged open when a recovery-bearing journal appears during initialization', async () => {
    const testPath = path.join(fixtureDir, 'hot-journal-race.db');
    fs.writeFileSync(testPath, Buffer.from(dbBytes));
    const fakeModule = maskPagedCapabilities(SqlJsModule);
    let instanceCloseCalls = 0;
    (fakeModule.Database as any).openPaged = () => {
      writeRecoveryBearingJournal(testPath);
      return {
        exec: () => [],
        close: () => { instanceCloseCalls += 1; },
        export: () => new Uint8Array(0),
        interrupt: () => {},
        iterateStatements: () => [],
        prepare: () => { throw new Error('prepare must not run during initialization'); },
        progress_handler: () => {}
      };
    };

    await assert.rejects(
      createEngineFromModule(fakeModule, overGateConfig(testPath, {
        maxSize: 0,
        readOnlyMode: true
      })),
      /rollback journal.*may require crash recovery.*cannot safely recover/i
    );
    assert.strictEqual(instanceCloseCalls, 1, 'the unsafe paged instance must be closed');
  });

  it('pages WAL-at-rest headers when no sibling -wal exists', async () => {
    // The engine refuses raw WAL-marked headers through the read-only VFS
    // (SQLITE_CANTOPEN); the hostIo presents them as rollback-journal, so
    // this open must succeed and read correct rows.
    const result = await createDatabaseEngine(overGateConfig(walMarkedPath));
    assert.strictEqual(result.storage, 'paged');
    assert.strictEqual(result.isReadOnly, true);
    const engine = result.operations!;
    try {
      const rows = await engine.executeQuery(
        'SELECT count(*), min(label), max(label) FROM fixtures'
      );
      assert.deepStrictEqual(rows[0].rows[0], [2000, 'row-1', 'row-999']);
      const integrity = await engine.executeQuery('PRAGMA integrity_check');
      assert.deepStrictEqual(integrity[0].rows[0], ['ok']);
    } finally {
      (engine as WasmDatabaseEngine).shutdown();
    }
  });

  it('pages a file above the threshold when maxSize is unlimited (0)', async () => {
    const result = await createDatabaseEngine(overGateConfig(dbPath, { maxSize: 0 }));
    assert.strictEqual(result.storage, 'paged');
    assert.strictEqual(result.isReadOnly, false);
    const engine = result.operations!;
    try {
      await engine.updateCell('fixtures', 1, 'label', 'still-editable');
    } finally {
      (engine as WasmDatabaseEngine).shutdown();
    }
  });

  it('holds its file, and on Linux its folder, open for the engine lifetime and releases them on shutdown', async (t) => {
    const before = openFdCount();
    if (before === undefined) {
      t.skip('/dev/fd unavailable');
      return;
    }
    const result = await createDatabaseEngine(overGateConfig(dbPath));
    assert.strictEqual(result.storage, 'paged');
    assert.strictEqual(openFdCount(), before + 1 + FOLDER_FDS, 'paged open must hold its fd');
    // Shutdown is idempotent and must close the fd exactly once.
    (result.operations as WasmDatabaseEngine).shutdown();
    assert.strictEqual(openFdCount(), before, 'shutdown must release the fd');
    (result.operations as WasmDatabaseEngine).shutdown();
    assert.strictEqual(openFdCount(), before);
  });

  it('releases the frozen base for replacement without discarding edits after a failed save', async () => {
    const basePath = path.join(fixtureDir, 'save-retry.db');
    fs.writeFileSync(basePath, Buffer.from(dbBytes));
    const before = openFdCount();
    const opened = await createDatabaseEngine(overGateConfig(basePath));
    const engine = opened.operations as WasmDatabaseEngine;
    try {
      await engine.updateCell('fixtures', 1, 'label', 'retained edit');
      const snapshot = engine.exportPagedWritableOverlay();
      if (before !== undefined) {
        assert.strictEqual(openFdCount(), before + FOLDER_FDS, 'overlay extraction must release its base handle');
      }
      const injected = Object.assign(new Error('injected replacement failure'), { code: 'EPERM' });
      const refusingFs = new Proxy(fs, {
        get(target, property) {
          if (property === 'renameSync') return () => { throw injected; };
          return Reflect.get(target, property);
        }
      });
      await assert.rejects(
        writePagedWritableOverlayToFile(refusingFs, basePath, basePath, snapshot),
        (error: unknown) => {
          // On Windows the save rewords this code, so look for the failure
          // itself among the causes and not for its text in the message.
          for (let cause: unknown = error; cause; cause = (cause as Error).cause) {
            if (cause === injected) return true;
          }
          return false;
        }
      );
      assert.deepStrictEqual(fs.readFileSync(basePath), Buffer.from(dbBytes));
      const rows = await engine.executeQuery(
        'SELECT label FROM fixtures WHERE id IN (1, 2000) ORDER BY id'
      );
      assert.deepStrictEqual(rows[0].rows, [['retained edit'], ['row-2000']]);
      const retried = await writePagedWritableOverlayToFile(
        fs, basePath, basePath, engine.exportPagedWritableOverlay()
      );
      assert.strictEqual(retried.requiresReopen, true);
      const persisted = new (SqlJsModule.Database as any)(fs.readFileSync(basePath));
      try {
        assert.deepStrictEqual(persisted.exec('SELECT label FROM fixtures WHERE id = 1')[0].values,
          [['retained edit']]);
      } finally {
        persisted.close();
      }
    } finally {
      engine.shutdown();
    }
  });

  it('opens garbage above-threshold bytes paged and fails queries honestly', async () => {
    // sql.js defers validation to the first statement on the buffer path
    // too; paged garbage behaves the same way instead of regressing to a
    // less accurate error.
    const result = await createDatabaseEngine(overGateConfig(garbagePath));
    assert.strictEqual(result.storage, 'paged');
    const engine = result.operations!;
    try {
      await assert.rejects(
        engine.executeQuery('SELECT count(*) FROM sqlite_schema'),
        /not a database/
      );
    } finally {
      (engine as WasmDatabaseEngine).shutdown();
    }
  });

  it('fails loudly when an uncached read observes a changed file generation', async () => {
    const result = await createDatabaseEngine(overGateConfig(generationDbPath));
    assert.strictEqual(result.storage, 'paged');
    const engine = result.operations!;
    try {
      const early = await engine.executeQuery(
        'SELECT label FROM generation_fixture WHERE id = 1'
      );
      assert.strictEqual(early[0].rows[0][0], 'oldE');

      fs.writeFileSync(generationDbPath, Buffer.from(nextGenerationBytes));
      const future = new Date('2100-01-01T00:00:00.000Z');
      fs.utimesSync(generationDbPath, future, future);

      await assert.rejects(
        engine.executeQuery(
          'SELECT label FROM generation_fixture WHERE id IN (1, 12000) ORDER BY id'
        ),
        /file changed on disk; reload the document/i
      );
    } finally {
      (engine as WasmDatabaseEngine).shutdown();
    }
  });
});

describe('desktop paged fallback through the worker endpoint', () => {
  it('orders a deferred WITHOUT ROWID mutation before overlay extraction', async () => {
    const basePath = path.join(fixtureDir, 'endpoint-mutation-barrier.db');
    const targetPath = path.join(fixtureDir, 'endpoint-mutation-barrier-saved.db');
    const seed = new (SqlJsModule.Database as any)();
    seed.run(
      'CREATE TABLE keyed (key TEXT PRIMARY KEY, value TEXT, padding BLOB) WITHOUT ROWID; ' +
      "INSERT INTO keyed VALUES ('alpha', 'before', zeroblob(32768))"
    );
    fs.writeFileSync(basePath, Buffer.from(seed.export()));
    seed.close();

    const endpoint = createWorkerEndpoint();
    try {
      const opened = await endpoint.initializeDatabase(
        'endpoint-mutation-barrier.db',
        overGateConfig(basePath, { wasmBinary: new Uint8Array(wasmBinary) })
      );
      assert.strictEqual(opened.storage, 'paged');
      const rowId = encodePrimaryKeyRecordId(
        [{ identifier: 'key', declaredType: 'TEXT', position: 1 }],
        ['alpha']
      );

      // Do not await the mutation before asking for the snapshot. RPC messages
      // can overlap at an async yield unless the writable-paged endpoint owns a
      // real FIFO barrier.
      const mutation = endpoint.updateCell('keyed', rowId, 'value', 'after');
      const transferred = endpoint.exportPagedWritableOverlay();
      await mutation;
      const snapshot = (await transferred).value;

      await writePagedWritableOverlayToFile(fs, basePath, targetPath, snapshot);
      const reopened = new (SqlJsModule.Database as any)(fs.readFileSync(targetPath));
      try {
        assert.deepStrictEqual(reopened.exec('SELECT value FROM keyed')[0].values, [['after']]);
      } finally {
        reopened.close();
      }
    } finally {
      endpoint.dispose();
    }
  });

  it('returns overlay run buffers in a top-level Transfer wrapper', async () => {
    const testPath = path.join(fixtureDir, 'endpoint-overlay-transfer.db');
    fs.writeFileSync(testPath, Buffer.from(dbBytes));
    const endpoint = createWorkerEndpoint();
    try {
      const config = overGateConfig(testPath, { wasmBinary: new Uint8Array(wasmBinary) });
      await endpoint.initializeDatabase('endpoint-overlay.db', config);
      await endpoint.updateCell('fixtures', 1, 'label', 'overlay-transfer');

      const transferred = await endpoint.exportPagedWritableOverlay();

      assert.ok(transferred instanceof Transfer);
      assert.ok(transferred.value.dirtyBytes > 0);
      assert.deepStrictEqual(
        transferred.transferables,
        transferred.value.runs.map(run => run.data)
      );
    } finally {
      endpoint.dispose();
    }
  });

  it('refuses direct writable-paged persistence through the endpoint', async () => {
    const testPath = path.join(fixtureDir, 'endpoint-direct-save-refused.db');
    fs.writeFileSync(testPath, Buffer.from(dbBytes));
    const endpoint = createWorkerEndpoint();
    try {
      const opened = await endpoint.initializeDatabase(
        'endpoint-save.db',
        overGateConfig(testPath, { wasmBinary: new Uint8Array(wasmBinary) })
      );
      assert.strictEqual(opened.storage, 'paged');
      assert.strictEqual(opened.isReadOnly, false);

      await endpoint.updateCell('fixtures', 1, 'label', 'worker-round-trip');
      await assert.rejects(
        endpoint.writeToFile(testPath),
        /internal.*writable page-on-demand.*desktop host.*stream/i
      );
      assert.deepStrictEqual(fs.readFileSync(testPath), Buffer.from(dbBytes));
    } finally {
      endpoint.dispose();
    }
  });

  it('reports writable paged storage, exports edits, and releases the fd on dispose', async () => {
    const endpoint = createWorkerEndpoint();
    const before = openFdCount();
    const initResult: DatabaseInitResult = await endpoint.initializeDatabase(
      'big.db',
      overGateConfig(dbPath, { wasmBinary: new Uint8Array(wasmBinary) })
    );
    assert.strictEqual(initResult.isReadOnly, false);
    assert.strictEqual(initResult.storage, 'paged');
    if (before !== undefined) {
      assert.strictEqual(openFdCount(), before + 1 + FOLDER_FDS);
    }

    const data = await endpoint.fetchTableData('fixtures', {
      columns: ['id', 'label'],
      limit: 1,
      offset: 0
    });
    assert.strictEqual(data.rows.length, 1);
    await endpoint.updateCell('fixtures', 1, 'label', 'endpoint-edit');
    const exported = await endpoint.exportDatabase();
    const reopened = new (SqlJsModule.Database as any)(exported);
    try {
      assert.deepStrictEqual(
        reopened.exec('SELECT label FROM fixtures WHERE id = 1')[0].values,
        [['endpoint-edit']]
      );
    } finally {
      reopened.close();
    }

    endpoint.dispose();
    if (before !== undefined) {
      assert.strictEqual(openFdCount(), before, 'endpoint dispose must release the fd');
    }
  });

  it('serializes concurrent paged initialization without leaking superseded fds', async (t) => {
    const before = openFdCount();
    if (before === undefined) {
      t.skip('/dev/fd unavailable');
      return;
    }

    const endpoint = createWorkerEndpoint();
    try {
      const results = await Promise.all(Array.from({ length: 5 }, (_, index) => (
        endpoint.initializeDatabase(
          `concurrent-${index}.db`,
          overGateConfig(dbPath, { wasmBinary: new Uint8Array(wasmBinary) })
        )
      )));
      assert.ok(results.every(result => result.storage === 'paged'));
      assert.strictEqual(
        openFdCount(),
        before + 1 + FOLDER_FDS,
        'only the final serialized engine may retain a descriptor'
      );
    } finally {
      endpoint.dispose();
    }
    assert.strictEqual(openFdCount(), before, 'dispose must release the final descriptor');
  });
});
