import './vscode_mock_setup';

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createDatabaseEngine, WasmDatabaseEngine } from '../../src/core/sqlite-db';

// Every statement the engine prepares and steps over a table runs inside a
// deadline span: a cell read under queryTimeout with writes refused, an
// edit's own statements under the fixed limit native gives a write. The
// statements executeQuery runs are not prepared through prepare(), and they
// run under its own span, so only the directly stepped ones are recorded.

const QUERY_TIMEOUT_MS = 20_000;
const EDIT_TIMEOUT_MS = 30_000;
const LONG_BODY = 'a body longer than the limit';
const EDIT_LIMIT_BYTES = 8;
const BUDGET_BYTES = 1 << 20;

interface RecordedStep {
  sql: string;
  /** The span's timeout, or undefined when no handler was registered. */
  deadline: number | undefined;
  queryOnly: number;
}

interface SpiedStatement {
  step(...args: unknown[]): unknown;
}

interface SpiedEngine {
  instance: {
    prepare(sql: string, ...rest: unknown[]): SpiedStatement;
    progress_handler(nOps?: number | null, callback?: (() => unknown) | null): void;
    exec(sql: string): Array<{ values: unknown[][] }>;
  };
  executeWithProgressHandler(operation: unknown, cancellation?: unknown, limit?: number | { timeoutMs: number }): unknown;
}

const engines: WasmDatabaseEngine[] = [];

async function createEngine(queryTimeout = QUERY_TIMEOUT_MS): Promise<{ engine: WasmDatabaseEngine; steps: RecordedStep[] }> {
  const engine = (await createDatabaseEngine({
    content: null,
    maxSize: 0,
    readOnlyMode: false,
    queryTimeout
  })).operations as WasmDatabaseEngine;
  engines.push(engine);
  await engine.executeQuery('CREATE TABLE notes (title TEXT, body TEXT)');
  await engine.executeQuery('CREATE VIRTUAL TABLE notes_fts USING fts4(title, body)');
  for (const table of ['notes', 'notes_fts']) {
    await engine.executeQuery(
      `INSERT INTO ${table} (rowid, title, body) VALUES (1, 'first', '{"n":1}'), (2, 'second', ?)`,
      [LONG_BODY]
    );
  }
  await engine.executeQuery('CREATE TABLE keyed (k TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID');

  const spied = engine as unknown as SpiedEngine;
  const { instance } = spied;
  const steps: RecordedStep[] = [];
  let registered = false;
  const spans: number[] = [];
  const progressHandler = instance.progress_handler.bind(instance);
  instance.progress_handler = (nOps, callback) => {
    registered = typeof callback === 'function';
    progressHandler(nOps, callback);
  };
  const executeWithProgressHandler = spied.executeWithProgressHandler;
  spied.executeWithProgressHandler = function (
    this: SpiedEngine,
    operation: unknown,
    cancellation?: unknown,
    limit?: number | { timeoutMs: number }
  ): unknown {
    spans.push(typeof limit === 'object' ? limit.timeoutMs : limit ?? QUERY_TIMEOUT_MS);
    try {
      return executeWithProgressHandler.call(this, operation, cancellation, limit);
    } finally {
      spans.pop();
    }
  };
  const prepare = instance.prepare.bind(instance);
  instance.prepare = (sql, ...rest) => {
    const statement = prepare(sql, ...rest);
    const step = statement.step.bind(statement);
    // run() and get() step through this property as well.
    statement.step = (...args: unknown[]) => {
      steps.push({
        sql,
        deadline: registered ? spans[spans.length - 1] : undefined,
        queryOnly: Number(instance.exec('PRAGMA query_only')[0]?.values[0]?.[0])
      });
      return step(...args);
    };
    return statement;
  };
  return { engine, steps };
}

function isCellRead(sql: string): boolean {
  return sql.includes(' IS NULL THEN 0 ELSE length(CAST(') || sql.startsWith('SELECT substr(CAST(');
}

/** Take the recorded steps over `table` and clear the record. */
function takeSteps(steps: RecordedStep[], table: string): RecordedStep[] {
  const reference = `main."${table}"`;
  const taken = steps.filter(step => step.sql.includes(reference));
  steps.length = 0;
  return taken;
}

function assertSpans(
  steps: readonly RecordedStep[],
  label: string,
  expectedPrefixes: readonly string[],
  otherDeadline: number = EDIT_TIMEOUT_MS
): void {
  // Control: the statements this case is about were stepped at all.
  for (const prefix of expectedPrefixes) {
    assert.ok(
      steps.some(step => step.sql.startsWith(prefix)),
      `${label}: no recorded step starting with ${prefix}`
    );
  }
  assert.deepEqual(
    steps.filter(step => step.deadline === undefined).map(step => step.sql),
    [],
    `${label}: statements stepped outside a deadline span`
  );
  for (const step of steps) {
    if (isCellRead(step.sql)) {
      assert.equal(step.deadline, QUERY_TIMEOUT_MS, `${label}: ${step.sql}`);
      assert.equal(step.queryOnly, 1, `${label}: ${step.sql} stepped with writes allowed`);
    } else {
      assert.equal(step.deadline, otherDeadline, `${label}: ${step.sql}`);
    }
  }
}

async function cellText(engine: WasmDatabaseEngine, table: string, rowId: number, column: string): Promise<unknown> {
  return (await engine.executeQuery(`SELECT ${column} FROM ${table} WHERE rowid = ?`, [rowId]))[0].rows[0]?.[0];
}

async function assertConnectionUsable(engine: WasmDatabaseEngine): Promise<void> {
  // No handler is left registered, no savepoint left open and writes are allowed.
  assert.equal(Number((await engine.executeQuery('PRAGMA query_only'))[0].rows[0][0]), 0);
  await engine.executeQuery('BEGIN');
  await engine.executeQuery('COMMIT');
}

describe('WebAssembly statements over a table step inside a deadline span', () => {
  for (const table of ['notes', 'notes_fts']) {
    describe(table, () => {
      it('reads a cell under the query deadline with writes refused', async () => {
        const { engine, steps } = await createEngine();
        assert.deepEqual(await engine.getCellMetadata({ table, rowId: 2, column: 'body' }), {
          storageClass: 'text',
          byteLength: LONG_BODY.length,
          textEncoding: 'utf-8'
        });
        const session = await engine.openCellReadSession({ table, rowId: 2, column: 'body' });
        assert.equal(session.metadata.byteLength, LONG_BODY.length);
        const chunk = await engine.readCellChunk(session.sessionId, 2, 4);
        assert.equal(new TextDecoder().decode(chunk.bytes), 'body');
        assert.equal(chunk.done, false);
        await engine.closeCellReadSession(session.sessionId);
        assertSpans(takeSteps(steps, table), 'cell read', ['SELECT typeof(', 'SELECT substr(CAST(']);
        await assertConnectionUsable(engine);
      });

      it('resolves the row after a single-cell edit under the edit deadline', async () => {
        const { engine, steps } = await createEngine();
        assert.equal(String(await engine.updateCell(table, 1, 'title', 'renamed')), '1');
        assert.equal(await cellText(engine, table, 1, 'title'), 'renamed');
        assertSpans(takeSteps(steps, table), 'updateCell', ['SELECT CAST(rowid AS TEXT)']);

        await assert.rejects(
          engine.updateCell(table, 2, 'body', 'short', undefined, EDIT_LIMIT_BYTES),
          { name: 'OversizedCellReplacementRequiredError' }
        );
        assert.equal(await cellText(engine, table, 2, 'body'), LONG_BODY);
        assertSpans(takeSteps(steps, table), 'refused updateCell', ['SELECT typeof(']);

        const rowId = await engine.replaceOversizedCell(
          table,
          2,
          'body',
          'short',
          { storageClass: 'text', byteLength: LONG_BODY.length },
          EDIT_LIMIT_BYTES
        );
        assert.equal(String(rowId), '2');
        assert.equal(await cellText(engine, table, 2, 'body'), 'short');
        assertSpans(takeSteps(steps, table), 'replaceOversizedCell', ['SELECT CAST(rowid AS TEXT)']);
        await assertConnectionUsable(engine);
      });

      for (const hasJsonPatch of [true, false]) {
        it(`reads, updates and re-reads a batch edit under the edit deadline (json_patch ${hasJsonPatch ? 'in SQL' : 'in JavaScript'})`, async () => {
          const { engine, steps } = await createEngine();
          if (!hasJsonPatch) Object.defineProperty(engine, 'hasJsonPatch', { value: false });
          const results = await engine.updateCellBatch(table, [
            { rowId: 1, column: 'title', value: 'one' },
            { rowId: 2, column: 'title', value: 'two' },
            { rowId: 1, column: 'body', value: '{"m":2}', operation: 'json_patch' }
          ], 1024, BUDGET_BYTES);
          assert.deepEqual(
            results.map(result => [String(result.rowId), result.columnName, result.priorValue, result.postState.value]),
            [
              ['1', 'title', 'first', 'one'],
              ['2', 'title', 'second', 'two'],
              ['1', 'body', '{"n":1}', '{"n":1,"m":2}']
            ]
          );
          assertSpans(
            takeSteps(steps, table),
            'updateCellBatch',
            hasJsonPatch
              ? ['SELECT CAST(rowid AS TEXT)', 'UPDATE OR ABORT']
              : ['SELECT CAST(rowid AS TEXT)', 'UPDATE OR ABORT', 'SELECT "body"']
          );
          await assertConnectionUsable(engine);
        });
      }

      it('checks and captures an inserted row under the edit deadline', async () => {
        const { engine, steps } = await createEngine();
        assert.equal(String(await engine.insertRow(table, { title: 'third', body: 'x' })), '3');
        assertSpans(takeSteps(steps, table), 'insertRow', ['SELECT 1 FROM']);
        const inserted = await engine.insertRowWithHistory(table, { title: 'fourth', body: 'y' }, undefined, BUDGET_BYTES);
        assert.equal(String(inserted.rowId), '4');
        assert.deepEqual([inserted.row.title, inserted.row.body], ['fourth', 'y']);
        assertSpans(takeSteps(steps, table), 'insertRowWithHistory', ['SELECT 1 FROM', 'SELECT COUNT(*)', 'SELECT typeof(']);
        await assertConnectionUsable(engine);
      });

      it('reads the rows a delete removes under the edit deadline', async () => {
        const { engine, steps } = await createEngine();
        const deleted = await engine.deleteRows(table, [1]);
        assert.deepEqual(deleted.map(row => [String(row.rowId), row.row.title, row.row.body]), [['1', 'first', '{"n":1}']]);
        assertSpans(takeSteps(steps, table), 'deleteRows', ['SELECT CAST(rowid AS TEXT)']);
        const budgeted = await engine.deleteRows(table, [2], BUDGET_BYTES);
        assert.deepEqual(budgeted.map(row => [String(row.rowId), row.row.title, row.row.body]), [['2', 'second', LONG_BODY]]);
        assertSpans(takeSteps(steps, table), 'budgeted deleteRows', ['SELECT COUNT(*)', 'SELECT CAST(rowid AS TEXT)']);
        await assertConnectionUsable(engine);
      });
    });
  }

  it('reads the rows of a wide-table delete under the edit deadline', async () => {
    const { engine, steps } = await createEngine();
    const columns = Array.from({ length: 1000 }, (_, index) => `c${index}`);
    await engine.executeQuery(`CREATE TABLE wide (${columns.join(', ')})`);
    await engine.executeQuery(`INSERT INTO wide (rowid, c0, c999) VALUES (1, 'left', 'right')`);
    steps.length = 0;
    const deleted = await engine.deleteRows('wide', [1], BUDGET_BYTES);
    assert.equal(deleted.length, 1);
    assert.equal(deleted[0].row.c0, 'left');
    assert.equal(deleted[0].row.c999, 'right');
    assertSpans(takeSteps(steps, 'wide'), 'wide deleteRows', ['SELECT COUNT(*)', 'SELECT CAST(rowid AS TEXT)']);
    await assertConnectionUsable(engine);
  });

  it('keeps the query deadline of row-history work that already had one', async () => {
    const { engine, steps } = await createEngine();
    const snapshots = await engine.insertRowsWithHistory(
      'notes',
      [{ title: 'a', body: 'b' }, { title: 'c', body: 'd' }],
      undefined,
      BUDGET_BYTES
    );
    assert.deepEqual(snapshots.map(snapshot => String(snapshot.rowId)), ['3', '4']);
    assertSpans(takeSteps(steps, 'notes'), 'insertRowsWithHistory', ['INSERT', 'SELECT COUNT(*)', 'SELECT typeof('], QUERY_TIMEOUT_MS);

    const key = await engine.insertRow('keyed', { k: 'a', v: 'x' });
    steps.length = 0;
    const results = await engine.updateCellBatch('keyed', [{ rowId: key!, column: 'v', value: 'y' }], 1024, BUDGET_BYTES);
    assert.deepEqual(results.map(result => [result.priorValue, result.postState.value]), [['x', 'y']]);
    assertSpans(takeSteps(steps, 'keyed'), 'primary-key updateCellBatch', ['SELECT', 'UPDATE OR ABORT'], QUERY_TIMEOUT_MS);
    await assertConnectionUsable(engine);
  });

  for (const withSnapshot of [true, false]) {
    it(`restores a dropped column ${withSnapshot ? 'from its schema snapshot' : 'from older history'} under the edit deadline`, async () => {
      const { engine, steps } = await createEngine();
      await engine.executeQuery('CREATE TABLE dropped (id INTEGER PRIMARY KEY, removed TEXT, kept TEXT)');
      await engine.executeQuery('CREATE INDEX dropped_kept ON dropped (kept)');
      await engine.executeQuery("INSERT INTO dropped VALUES (1, 'one', 'a'), (2, 'two', 'b')");
      const data = (await engine.executeQuery('SELECT rowid, removed FROM dropped ORDER BY rowid'))[0].rows
        .map(row => ({ rowId: row[0] as number, value: row[1] }));
      const before = await (engine as unknown as {
        readColumnDropTableState(table: string): Promise<unknown>;
      }).readColumnDropTableState('dropped');
      const after = await engine.deleteColumns('dropped', ['removed']);
      steps.length = 0;
      await engine.undoModification({
        modificationType: 'column_drop',
        targetTable: 'dropped',
        description: 'Drop column',
        deletedColumns: [{ name: 'removed', type: 'TEXT', data }],
        ...(withSnapshot ? { columnDropSnapshot: { before, after } } : {})
      } as Parameters<WasmDatabaseEngine['undoModification']>[0]);
      assert.deepEqual(
        (await engine.executeQuery('SELECT id, removed, kept FROM dropped ORDER BY id'))[0].rows,
        [[1, 'one', 'a'], [2, 'two', 'b']]
      );
      // The undo's own statements that read or write rows: the restored
      // values, the index rebuild and the foreign-key check. Creating the
      // empty table reads nothing.
      const restoring = steps.filter(step => (
        step.sql.startsWith('UPDATE OR ABORT main."dropped"')
        || step.sql.startsWith('CREATE INDEX')
        || step.sql === 'PRAGMA foreign_key_check'
      ));
      assertSpans(
        restoring,
        'column-drop undo',
        withSnapshot ? ['UPDATE OR ABORT', 'CREATE INDEX', 'PRAGMA foreign_key_check'] : ['UPDATE OR ABORT']
      );
      await assertConnectionUsable(engine);
    });
  }

  it('gives edit statements a longer queryTimeout', async () => {
    const queryTimeout = 45_000;
    const { engine, steps } = await createEngine(queryTimeout);
    await engine.updateCellBatch('notes', [{ rowId: 1, column: 'title', value: 'one' }], 1024, BUDGET_BYTES);
    assert.equal(await cellText(engine, 'notes', 1, 'title'), 'one');
    assertSpans(takeSteps(steps, 'notes'), 'updateCellBatch', ['SELECT CAST(rowid AS TEXT)', 'UPDATE OR ABORT'], queryTimeout);
    await assertConnectionUsable(engine);
  });

  // The clock moves a second with each restored row: one deadline over the
  // whole restore ends it, where a deadline per row would let every row run.
  for (const clockMoves of [false, true]) {
    it(`${clockMoves ? 'stops' : 'completes'} a dropped column's restore ${clockMoves ? 'once all its rows pass' : 'within'} one edit deadline`, async () => {
      const engine = (await createDatabaseEngine({
        content: null,
        maxSize: 0,
        readOnlyMode: false,
        queryTimeout: QUERY_TIMEOUT_MS
      })).operations as WasmDatabaseEngine;
      engines.push(engine);
      await engine.executeQuery('CREATE TABLE restored (id INTEGER PRIMARY KEY, removed TEXT, kept TEXT)');
      await engine.executeQuery(
        "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2000) INSERT INTO restored SELECT i, 'r' || i, 'k' || i FROM n"
      );
      const read = async () => (await engine.executeQuery('SELECT * FROM restored ORDER BY id'))[0];
      const original = await read();
      const data = original.rows.map(row => ({ rowId: row[0] as number, value: row[1] }));
      const before = await (engine as unknown as {
        readColumnDropTableState(table: string): Promise<unknown>;
      }).readColumnDropTableState('restored');
      const after = await engine.deleteColumns('restored', ['removed']);
      const dropped = await read();
      const pragmas = async () => (await engine.executeQuery('PRAGMA foreign_keys; PRAGMA legacy_alter_table')).map(result => result.rows[0][0]);
      const pragmasBefore = await pragmas();

      const { instance } = engine as unknown as SpiedEngine;
      const prepare = instance.prepare.bind(instance);
      const realNow = Date.now;
      let offset = 0;
      instance.prepare = (sql, ...rest) => {
        const statement = prepare(sql, ...rest) as SpiedStatement & { run(...args: unknown[]): unknown };
        if (clockMoves && sql.startsWith('UPDATE OR ABORT main."restored"')) {
          const run = statement.run.bind(statement);
          statement.run = (...args: unknown[]) => {
            offset += 1000;
            return run(...args);
          };
        }
        return statement;
      };
      Date.now = () => realNow() + offset;
      const undo = engine.undoModification({
        modificationType: 'column_drop',
        targetTable: 'restored',
        description: 'Drop column',
        deletedColumns: [{ name: 'removed', type: 'TEXT', data }],
        columnDropSnapshot: { before, after }
      } as Parameters<WasmDatabaseEngine['undoModification']>[0]);
      try {
        if (clockMoves) {
          await assert.rejects(undo, /timed out after 30000ms/);
        } else {
          await undo;
        }
      } finally {
        Date.now = realNow;
        instance.prepare = prepare;
      }
      if (clockMoves) {
        // Each row took a second, far under the limit; the limit held for the restore as a whole.
        assert.ok(offset >= 30_000 && offset < 2000 * 1000, String(offset));
        assert.deepEqual(await read(), dropped);
        assert.deepEqual(
          (await engine.executeQuery("SELECT name FROM sqlite_schema WHERE name LIKE '__sqlite_explorer_column_restore_%'"))[0].rows,
          []
        );
      } else {
        assert.deepEqual(await read(), original);
      }
      assert.deepEqual(await pragmas(), pragmasBefore);
      await assertConnectionUsable(engine);
    });
  }

  // Three columns of four storage classes give each row one of 64 statement
  // shapes, more than the restore keeps prepared.
  for (const clockMoves of [false, true]) {
    it(`${clockMoves ? 'stops' : 'completes'} a restore of many statement shapes ${clockMoves ? 'once its rows pass' : 'within'} one edit deadline`, async () => {
      const engine = (await createDatabaseEngine({
        content: null,
        maxSize: 0,
        readOnlyMode: false,
        queryTimeout: QUERY_TIMEOUT_MS
      })).operations as WasmDatabaseEngine;
      engines.push(engine);
      const classes = ['null', 'real', 'text', 'blob'] as const;
      const codes = { null: 'n', real: 'r', text: 't', blob: 'b' } as const;
      const valueOf = (storageClass: typeof classes[number], i: number): unknown => (
        storageClass === 'null' ? null
          : storageClass === 'real' ? i + 0.5
            : storageClass === 'text' ? `v${i}`
              : new Uint8Array([i & 255, 7])
      );
      const classOf = (column: number, i: number) => classes[Math.floor(i / 4 ** column) % 4];
      await engine.executeQuery('CREATE TABLE restored (id INTEGER PRIMARY KEY, a, b, c, kept TEXT)');
      for (let i = 1; i <= 2000; i++) {
        await engine.executeQuery('INSERT INTO restored VALUES (?, ?, ?, ?, ?)', [
          i, valueOf(classOf(0, i), i), valueOf(classOf(1, i), i), valueOf(classOf(2, i), i), `k${i}`
        ] as never);
      }
      const read = async () => (await engine.executeQuery(
        'SELECT id, typeof(a), quote(a), typeof(b), quote(b), typeof(c), quote(c), kept FROM restored ORDER BY id'
      ))[0];
      const original = await read();
      const deletedColumns = ['a', 'b', 'c'].map((name, column) => {
        const data: Array<{ rowId: number; value: unknown }> = [];
        let storageClasses = '';
        for (let i = 1; i <= 2000; i++) {
          data.push({ rowId: i, value: valueOf(classOf(column, i), i) });
          storageClasses += codes[classOf(column, i)];
        }
        return { name, type: '', data, storageClasses };
      });
      const before = await (engine as unknown as {
        readColumnDropTableState(table: string): Promise<unknown>;
      }).readColumnDropTableState('restored');
      const after = await engine.deleteColumns('restored', ['a', 'b', 'c']);
      const dropped = (await engine.executeQuery('SELECT * FROM restored ORDER BY id'))[0];

      const { instance } = engine as unknown as SpiedEngine;
      const prepare = instance.prepare.bind(instance);
      const realNow = Date.now;
      let offset = 0;
      let shapes = 0;
      instance.prepare = (sql, ...rest) => {
        const statement = prepare(sql, ...rest) as SpiedStatement & { run(...args: unknown[]): unknown };
        if (sql.startsWith('UPDATE OR ABORT main."restored"')) {
          shapes++;
          const run = statement.run.bind(statement);
          statement.run = (...args: unknown[]) => {
            if (clockMoves) offset += 1000;
            return run(...args);
          };
        }
        return statement;
      };
      Date.now = () => realNow() + offset;
      const undo = engine.undoModification({
        modificationType: 'column_drop',
        targetTable: 'restored',
        description: 'Drop columns',
        deletedColumns,
        columnDropSnapshot: { before, after }
      } as Parameters<WasmDatabaseEngine['undoModification']>[0]);
      try {
        if (clockMoves) {
          await assert.rejects(undo, /timed out after 30000ms/);
        } else {
          await undo;
        }
      } finally {
        Date.now = realNow;
        instance.prepare = prepare;
      }
      if (clockMoves) {
        assert.ok(offset >= 30_000 && offset < 2000 * 1000, String(offset));
        assert.deepEqual((await engine.executeQuery('SELECT * FROM restored ORDER BY id'))[0], dropped);
        assert.deepEqual(
          (await engine.executeQuery("SELECT name FROM sqlite_schema WHERE name LIKE '__sqlite_explorer_column_restore_%'"))[0].rows,
          []
        );
      } else {
        // More statements were prepared than the restore keeps.
        assert.ok(shapes > 64, String(shapes));
        assert.deepEqual(await read(), original);
      }
      await assertConnectionUsable(engine);
    });
  }

  // The row restore and the index rebuild each take 20 s of a 30 s limit:
  // the limit holds for the restore as a whole, not for each phase.
  for (const clockMoves of [false, true]) {
    it(`${clockMoves ? 'stops' : 'completes'} a restore whose phases ${clockMoves ? 'together pass' : 'stay within'} one edit deadline`, async () => {
      const engine = (await createDatabaseEngine({
        content: null,
        maxSize: 0,
        readOnlyMode: false,
        queryTimeout: QUERY_TIMEOUT_MS
      })).operations as WasmDatabaseEngine;
      engines.push(engine);
      await engine.executeQuery("CREATE TABLE phased (id INTEGER PRIMARY KEY, removed TEXT, kept TEXT); CREATE INDEX phased_kept ON phased (kept); INSERT INTO phased VALUES (1, 'r', 'k')");
      const read = async () => (await engine.executeQuery("SELECT * FROM phased ORDER BY id; SELECT name, sql FROM sqlite_schema ORDER BY name"));
      const original = await read();
      const before = await (engine as unknown as {
        readColumnDropTableState(table: string): Promise<unknown>;
      }).readColumnDropTableState('phased');
      const after = await engine.deleteColumns('phased', ['removed']);
      const dropped = await read();

      const { instance } = engine as unknown as SpiedEngine;
      const prepare = instance.prepare.bind(instance);
      const realNow = Date.now;
      let offset = 0;
      instance.prepare = (sql, ...rest) => {
        const statement = prepare(sql, ...rest) as SpiedStatement & { run(...args: unknown[]): unknown };
        if (clockMoves && (sql.startsWith('UPDATE OR ABORT main."phased"') || sql.startsWith('CREATE INDEX'))) {
          const run = statement.run.bind(statement);
          statement.run = (...args: unknown[]) => {
            offset += 20_000;
            return run(...args);
          };
        }
        return statement;
      };
      Date.now = () => realNow() + offset;
      const undo = engine.undoModification({
        modificationType: 'column_drop',
        targetTable: 'phased',
        description: 'Drop column',
        deletedColumns: [{ name: 'removed', type: 'TEXT', data: [{ rowId: 1, value: 'r' }] }],
        columnDropSnapshot: { before, after }
      } as Parameters<WasmDatabaseEngine['undoModification']>[0]);
      try {
        if (clockMoves) {
          await assert.rejects(undo, /timed out after 30000ms/);
        } else {
          await undo;
        }
      } finally {
        Date.now = realNow;
        instance.prepare = prepare;
      }
      assert.deepEqual(await read(), clockMoves ? dropped : original);
      await assertConnectionUsable(engine);
    });
  }

  // An edit's call is stopped between its statements by the user's Cancel (an
  // edit run without a time limit) or by the moment the host stops waiting for
  // it. Its rollback runs after that, and must not be stopped by either.
  for (const stop of ['a Cancel', 'the host\'s wait'] as const) {
    it(`rolls back a delete stopped between its statements by ${stop}, and leaves nothing open`, async () => {
      const { engine } = await createEngine();
      const cancellation = new Int32Array(new SharedArrayBuffer(4));
      const realNow = Date.now;
      const executeQuery = engine.executeQuery.bind(engine);
      // Right after the delete's savepoint is open.
      (engine as unknown as { executeQuery: typeof executeQuery }).executeQuery = async (sql, ...rest) => {
        const result = await executeQuery(sql, ...rest);
        if (/^SAVEPOINT "?sp_delete_/.test(sql)) {
          if (stop === 'a Cancel') Atomics.store(cancellation, 0, 1);
          else Date.now = () => realNow() + 120_000;
        }
        return result;
      };
      try {
        const deleting = stop === 'a Cancel'
          ? engine.withEditLimitLifted(cancellation, () => engine.deleteRows('notes', [1, 2]))
          : engine.withinHostWait(realNow() + 60_000, 60_000, () => engine.deleteRows('notes', [1, 2]));
        await assert.rejects(deleting, stop === 'a Cancel' ? /cancelled/ : /Query execution timed out after 60000ms/);
      } finally {
        Date.now = realNow;
        delete (engine as unknown as { executeQuery?: unknown }).executeQuery;
      }
      assert.equal(Number((await engine.executeQuery('SELECT count(*) FROM notes'))[0].rows[0][0]), 2);
      await assertConnectionUsable(engine);
    });
  }

  it('shuts the engines down', () => {
    while (engines.length > 0) engines.pop()!.shutdown();
  });
});
