import './vscode_mock_setup';

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as vscode from 'vscode';
import { createDatabaseEngine, WasmDatabaseEngine } from '../../src/core/sqlite-db';
import { EDIT_METHODS_WITHOUT_LIMIT, editLimitReached } from '../../src/core/edit-limit';
import { HostBridge } from '../../src/hostBridge';
import type { ModificationEntry } from '../../src/core/types';

// An edit the WebAssembly engine stops between two of its statements (at the
// moment the host stops waiting for it, or at its time limit) changes nothing:
// the host then records no history for it, and offers to run it again as one
// that changed nothing. Each edit method is stopped before each of its
// statements in turn, on a database of its own.

const FIXTURE = [
  // The undo of a column drop and a history replay turn foreign keys off for
  // a while, and must turn them on again.
  'PRAGMA foreign_keys = ON',
  'CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT, n INTEGER, extra BLOB)',
  'CREATE INDEX items_n ON items(n)',
  'CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID',
  'CREATE VIEW names AS SELECT id, name FROM items',
  "INSERT INTO items (id, name, n, extra) VALUES (1, 'a name twenty bytes!', 10, x'01'), (2, 'second', 20, x'02'), (3, 'third', 30, NULL)",
  "INSERT INTO kv VALUES ('a', 'one'), ('b', 'two')"
];

interface Spied { executeWithProgressHandler(...args: unknown[]): unknown }

async function fixture(): Promise<WasmDatabaseEngine> {
  const engine = (await createDatabaseEngine({ content: null, maxSize: 0, readOnlyMode: false, queryTimeout: 30_000 }))
    .operations as WasmDatabaseEngine;
  for (const sql of FIXTURE) await engine.executeQuery(sql);
  return engine;
}

/** Schema, rows and the connection's settings an edit may change for a while, compared as text. */
async function contents(engine: WasmDatabaseEngine): Promise<string> {
  const settings: unknown[] = [];
  for (const pragma of ['foreign_keys', 'legacy_alter_table', 'ignore_check_constraints', 'writable_schema', 'query_only', 'defer_foreign_keys', 'recursive_triggers']) {
    settings.push(`${pragma}=${(await engine.executeQuery(`PRAGMA ${pragma}`))[0]?.rows[0]?.[0]}`);
  }
  const text = (value: unknown) => JSON.stringify(value, (_key, item) => (
    item instanceof Uint8Array ? `x'${Buffer.from(item).toString('hex')}'` : typeof item === 'bigint' ? `${item}n` : item
  ));
  const schema = (await engine.executeQuery('SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name'))[0]?.rows ?? [];
  const lines = [settings.join(' '), text(schema)];
  for (const [type, name] of schema) {
    if (type !== 'table' || String(name).startsWith('sqlite_')) continue;
    const rows = (await engine.executeQuery(`SELECT * FROM "${String(name).replace(/"/g, '""')}"`))[0]?.rows ?? [];
    lines.push(`${name}: ${rows.map(row => text(row)).sort().join(' ')}`);
  }
  return lines.join('\n');
}

/** The history entries the host records for the edits `run` makes through its bridge. */
async function recorded(engine: WasmDatabaseEngine, run: (bridge: HostBridge) => Promise<unknown>): Promise<ModificationEntry[]> {
  const entries: ModificationEntry[] = [];
  const record = (entry: ModificationEntry) => { entries.push(entry); };
  const bridge = new HostBridge(
    { webviews: new Map(), context: {}, isReadOnly: false } as never,
    {
      uri: vscode.Uri.file('/workspace/stops.db'),
      databaseOperations: engine,
      connectionGeneration: 0,
      autoCommitEnabled: false,
      isReadOnlyMode: false,
      undoMemoryLimitBytes: 1 << 24,
      recordModification: record,
      recordExternalModification: record
    } as never
  );
  await run(bridge);
  assert.ok(entries.length > 0);
  return entries;
}

const updates = [{ rowId: 1, column: 'name', value: 'changed' }, { rowId: 2, column: 'n', value: 21 }];
const cellEdit = (bridge: HostBridge) => bridge.updateCellBatch('items', updates, 'Edit');
const rowDelete = (bridge: HostBridge) => bridge.deleteRows('items', [1, 2]);
const columnDrop = (bridge: HostBridge) => bridge.deleteColumns('items', ['extra']);
const historyKinds = { 'a cell edit': cellEdit, 'a row delete': rowDelete, 'a column drop': columnDrop };

interface Case {
  method: string;
  /** Run before the edit, and not stopped. */
  prepare?(engine: WasmDatabaseEngine): Promise<ModificationEntry[]>;
  edit(engine: WasmDatabaseEngine, entries: ModificationEntry[]): Promise<unknown>;
}

const cases: Array<[string, Case]> = [
  ['updateCell', { method: 'updateCell', edit: engine => engine.updateCell('items', 1, 'name', 'changed') }],
  ['replaceOversizedCell', { method: 'replaceOversizedCell', edit: engine => engine.replaceOversizedCell('items', 1, 'name', 'short', { storageClass: 'text', byteLength: 20 }, 8) }],
  ['updateCellBatch', { method: 'updateCellBatch', edit: engine => engine.updateCellBatch('items', updates) }],
  ['insertRow', { method: 'insertRow', edit: engine => engine.insertRow('items', { name: 'new', n: 40 }) }],
  ['insertRowWithHistory', { method: 'insertRowWithHistory', edit: engine => engine.insertRowWithHistory('items', { name: 'new', n: 40 }) }],
  ['insertRowsWithHistory', { method: 'insertRowsWithHistory', edit: engine => engine.insertRowsWithHistory('items', [{ name: 'new', n: 40 }, { name: 'newer', n: 50 }]) }],
  ['insertRowBatch', { method: 'insertRowBatch', edit: engine => engine.insertRowBatch('items', [{ name: 'new', n: 40 }, { name: 'newer', n: 50 }]) }],
  ['deleteRows', { method: 'deleteRows', edit: engine => engine.deleteRows('items', [1, 2]) }],
  ['deleteColumns', { method: 'deleteColumns', edit: engine => engine.deleteColumns('items', ['extra']) }],
  ['deleteColumns with an index', { method: 'deleteColumns', edit: engine => engine.deleteColumns('items', ['n'], ['items_n']) }],
  ['addColumn', { method: 'addColumn', edit: engine => engine.addColumn('items', 'added', 'TEXT', "'x'") }],
  ['createTable', { method: 'createTable', edit: engine => engine.createTable('fresh', [{ name: 'a', type: 'TEXT', primaryKey: true, notNull: false }, { name: 'b', type: 'INTEGER', primaryKey: false, notNull: true, defaultValue: '0' }]) }],
  ['createView', { method: 'createView', edit: engine => engine.createView('more', 'SELECT n FROM items') }],
  ['editView', { method: 'editView', edit: engine => engine.editView('names', 'SELECT id FROM items') }],
  ['dropView', { method: 'dropView', edit: engine => engine.dropView('names') }]
];
for (const [kind, make] of Object.entries(historyKinds)) {
  cases.push([`undoModification of ${kind}`, {
    method: 'undoModification',
    prepare: engine => recorded(engine, make),
    edit: (engine, entries) => engine.undoModification(entries[0])
  }]);
  cases.push([`redoModification of ${kind}`, {
    method: 'redoModification',
    prepare: async engine => {
      const entries = await recorded(engine, make);
      await engine.undoModification(entries[0]);
      return entries;
    },
    edit: (engine, entries) => engine.redoModification(entries[0])
  }]);
  cases.push([`applyModifications of ${kind}`, {
    method: 'applyModifications',
    // The entries of the same edit made on another copy of the database, as a
    // hot-exit backup holds them.
    prepare: async () => {
      const other = await fixture();
      try {
        return await recorded(other, make);
      } finally {
        other.shutdown();
      }
    },
    edit: (engine, entries) => engine.applyModifications(entries)
  }]);
  cases.push([`discardModifications of ${kind}`, {
    method: 'discardModifications',
    prepare: engine => recorded(engine, make),
    edit: (engine, entries) => engine.discardModifications(entries)
  }]);
}

describe('a WebAssembly edit stopped between its statements changes nothing', () => {
  it('covers every edit method the host can run without a limit', () => {
    assert.deepEqual(new Set(cases.map(([, entry]) => entry.method)), EDIT_METHODS_WITHOUT_LIMIT);
  });

  for (const stop of ['the host\'s moment', 'a Cancel'] as const)
  for (const [name, entry] of cases) {
    it(`${name}, stopped by ${stop}`, async () => {
      // Its statements, run to the end.
      const whole = await fixture();
      let statements = 0;
      let after: string;
      try {
        const entries = (await entry.prepare?.(whole)) ?? [];
        const spied = whole as unknown as Spied;
        const step = spied.executeWithProgressHandler;
        spied.executeWithProgressHandler = function (this: unknown, ...args: unknown[]) {
          statements++;
          return step.apply(this, args);
        };
        try {
          await whole.withinHostWait(Date.now() + 60_000, 60_000, () => entry.edit(whole, entries));
        } finally {
          delete (spied as { executeWithProgressHandler?: unknown }).executeWithProgressHandler;
        }
        after = await contents(whole);
      } finally {
        whole.shutdown();
      }
      assert.ok(statements > 0);

      const outcomes: string[] = [];
      const realNow = Date.now;
      for (let stopAt = 0; stopAt < statements; stopAt++) {
        const engine = await fixture();
        try {
          const entries = (await entry.prepare?.(engine)) ?? [];
          const before = await contents(engine);
          const spied = engine as unknown as Spied;
          const step = spied.executeWithProgressHandler;
          let ran = 0;
          const cancellation = new Int32Array(new SharedArrayBuffer(4));
          // The host's moment passes, or the user cancels, once `stopAt`
          // statements have run.
          const pass = stop === 'a Cancel'
            ? () => { Atomics.store(cancellation, 0, 1); }
            : () => { Date.now = () => realNow() + 120_000; };
          spied.executeWithProgressHandler = function (this: unknown, ...args: unknown[]) {
            try {
              return step.apply(this, args);
            } finally {
              if (++ran === stopAt) pass();
            }
          };
          let outcome: string;
          try {
            const at = realNow() + 60_000;
            if (stopAt === 0) pass();
            const running = stop === 'a Cancel'
              ? engine.withEditLimitLifted(cancellation, () => entry.edit(engine, entries))
              : engine.withinHostWait(at, 60_000, () => entry.edit(engine, entries));
            await running.then(
              () => { outcome = 'completed'; },
              (error: unknown) => {
                // The clock passes the edit's own time limit too where it is
                // the earlier one; either is a stop at a limit.
                const stopped = stop === 'a Cancel'
                  ? /Query execution cancelled/.test(String((error as Error).message))
                  : editLimitReached(error) !== undefined;
                outcome = stopped ? 'stopped' : `failed: ${(error as Error).message}`;
              }
            );
          } finally {
            Date.now = realNow;
            delete (spied as { executeWithProgressHandler?: unknown }).executeWithProgressHandler;
          }
          const now = await contents(engine);
          const state = now === before ? 'unchanged' : now === after ? 'all of it' : 'part of it';
          // Nothing of it is left open.
          await engine.executeQuery('BEGIN');
          await engine.executeQuery('ROLLBACK');
          outcomes.push(`${stopAt}: ${outcome!} ${state}`);
        } finally {
          engine.shutdown();
        }
      }
      const wrong = outcomes.filter(line => !/: (stopped unchanged|completed all of it)$/.test(line));
      assert.deepEqual(wrong, [], outcomes.join('\n'));
      assert.ok(outcomes.some(line => line.endsWith('stopped unchanged')), outcomes.join('\n'));
    });
  }
});
