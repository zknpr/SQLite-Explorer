import './vscode_mock_setup';

import { afterEach, describe, it, mock } from 'node:test';
import assert from 'node:assert';
import * as vscode from 'vscode';

import {
    buildExactNumericTextQuery,
    buildRowIdExactRealTextQueries,
    normalizeIntegerRowsForTransport
} from '../../src/core/integer-utils';
import { createDatabaseEngine, WasmDatabaseEngine } from '../../src/core/sqlite-db';
import type { DatabaseOperations, QueryResultSet, ViewDefinition } from '../../src/core/types';
import {
    MAX_WEBVIEW_AGGREGATE_PAYLOAD_BYTES,
    MAX_WEBVIEW_BINARY_VALUE_BYTES,
    measureWebviewTransportPayload,
    WEBVIEW_PAYLOAD_LIMIT_ERROR_CODE,
    WEBVIEW_TRANSPORT_SURFACES,
    WebviewPayloadLimitError
} from '../../src/core/webview-transport';
import {
    normalizeViewDefinitionError,
    normalizeViewSelectSql
} from '../../src/core/view-utils';
import { MAX_SCHEMA_DEPENDENCY_PROBES } from '../../src/core/schema-dependency';
import { HostBridge, toWebviewQueryResultSet } from '../../src/hostBridge';

async function createEngine(): Promise<DatabaseOperations> {
    const result = await createDatabaseEngine({
        content: null,
        maxSize: 0,
        readOnlyMode: false
    });
    return result.operations!;
}

async function readScalar(engine: DatabaseOperations, sql: string): Promise<unknown> {
    const result = await engine.executeQuery(sql);
    return result[0]?.rows[0]?.[0];
}

/** A preview body of `count` rows, each with an id and one `expression` value. */
function previewRows(count: number, expression: string): string {
    return `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${count}) ` +
        `SELECT i AS id, ${expression} AS value FROM n`;
}

/** The SQL a read-only preview of `body` reads, at the view editor's 50 rows. */
function previewSql(view: string, body: string): string {
    return `WITH "${view}" AS (${body}\n) SELECT * FROM "${view}" LIMIT 50`;
}

/**
 * Run `read` and count what sql.js statements copy out of the engine meanwhile:
 * TEXT and BLOB value bytes from get(), and column-name characters.
 */
async function countStatementCopies(
    engine: DatabaseOperations,
    read: () => Promise<QueryResultSet>
): Promise<{ result?: QueryResultSet; error?: unknown; valueBytes: number; nameCharacters: number }> {
    const instance = (engine as any).instance;
    const probe = instance.prepare('SELECT 1');
    const prototype = Object.getPrototypeOf(probe);
    probe.free();
    const get = prototype.get;
    const getColumnNames = prototype.getColumnNames;
    const counts = { valueBytes: 0, nameCharacters: 0 };
    prototype.get = function (this: unknown, ...args: unknown[]) {
        const row = get.apply(this, args);
        for (const value of row ?? []) {
            if (typeof value === 'string') counts.valueBytes += value.length;
            else if (value instanceof Uint8Array) counts.valueBytes += value.byteLength;
        }
        return row;
    };
    prototype.getColumnNames = function (this: unknown) {
        const names: string[] = getColumnNames.call(this);
        for (const name of names) counts.nameCharacters += name.length;
        return names;
    };
    try {
        return { result: await read(), ...counts };
    } catch (error) {
        return { error, ...counts };
    } finally {
        prototype.get = get;
        prototype.getColumnNames = getColumnNames;
    }
}

/**
 * Read a preview's SQL whole, as the engine's own read does when nothing
 * passes a limit, and return what the host's response guard says about it.
 */
function readPreviewThroughResponseGuard(
    engine: DatabaseOperations,
    sql: string
): { result: QueryResultSet; refusal?: WebviewPayloadLimitError } {
    const instance = (engine as any).instance;
    const source = instance.prepare(sql);
    const headers: string[] = source.getColumnNames();
    source.free();
    const transportQuery = buildExactNumericTextQuery(sql, headers.length);
    const statement = instance.prepare(transportQuery.sql);
    const sourceRows: unknown[][] = [];
    try {
        while (statement.step()) sourceRows.push(statement.get(null, { useBigInt: true }));
    } finally {
        statement.free();
    }
    const { rows, exactIntegerTexts } = normalizeIntegerRowsForTransport(
        sourceRows as never,
        transportQuery.valueColumnCount
    );
    const result: QueryResultSet = { headers, rows, columns: headers, values: rows, exactIntegerTexts };
    return { result, refusal: responseGuardRefusal(result) };
}

/** What the host's response guard says about a preview's result. */
function responseGuardRefusal(result: QueryResultSet): WebviewPayloadLimitError | undefined {
    try {
        measureWebviewTransportPayload({
            channel: 'rpc',
            content: { kind: 'response', messageId: 'rpc_1', success: true, data: toWebviewQueryResultSet(result) }
        }, { surface: WEBVIEW_TRANSPORT_SURFACES.hostResponse });
        return undefined;
    } catch (error) {
        if (!(error instanceof WebviewPayloadLimitError)) throw error;
        return error;
    }
}

/**
 * Run `read` and record the longest TEXT (in characters) and the largest BLOB
 * copied out of the engine meanwhile: by a TextDecoder, by a Uint8Array slice,
 * or as a value of the result.
 */
async function largestValueCopy(
    read: () => Promise<QueryResultSet>
): Promise<{ result?: QueryResultSet; error?: unknown; largest: number }> {
    const decoder = TextDecoder.prototype as any;
    const bytes = Uint8Array.prototype as any;
    const decode = decoder.decode;
    const ownSlice = Object.prototype.hasOwnProperty.call(bytes, 'slice');
    const slice = bytes.slice;
    let largest = 0;
    decoder.decode = function (this: TextDecoder, ...args: unknown[]) {
        const text: string = decode.apply(this, args);
        largest = Math.max(largest, text.length);
        return text;
    };
    bytes.slice = function (this: Uint8Array, ...args: unknown[]) {
        const copy: Uint8Array = slice.apply(this, args);
        largest = Math.max(largest, copy.byteLength);
        return copy;
    };
    try {
        const result = await read();
        for (const row of result.rows) {
            for (const value of row) {
                if (typeof value === 'string') largest = Math.max(largest, value.length);
                else if (value instanceof Uint8Array) largest = Math.max(largest, value.byteLength);
            }
        }
        return { result, largest };
    } catch (error) {
        return { error, largest };
    } finally {
        decoder.decode = decode;
        if (ownSlice) bytes.slice = slice;
        else delete bytes.slice;
    }
}

/** The refusal a preview read ends in: the engine's own, or the host's response guard's. */
function previewRefusal(
    read: { result?: QueryResultSet; error?: unknown },
    label: string
): WebviewPayloadLimitError {
    if (read.error !== undefined) {
        assert.ok(read.error instanceof WebviewPayloadLimitError, `${label}: ${String(read.error)}`);
        return read.error;
    }
    const refusal = responseGuardRefusal(read.result!);
    assert.ok(refusal, `${label}: the preview was not refused`);
    return refusal;
}

function assertResponseLimitRefusal(
    error: unknown,
    kind: 'aggregate-payload' | 'binary-value',
    label: string
): WebviewPayloadLimitError {
    assert.ok(error instanceof WebviewPayloadLimitError, `${label}: ${String(error)}`);
    assert.strictEqual(error.code, WEBVIEW_PAYLOAD_LIMIT_ERROR_CODE, label);
    assert.strictEqual(error.surface, WEBVIEW_TRANSPORT_SURFACES.hostResponse, label);
    assert.strictEqual(error.kind, kind, label);
    assert.strictEqual(
        error.limitBytes,
        kind === 'binary-value' ? MAX_WEBVIEW_BINARY_VALUE_BYTES : MAX_WEBVIEW_AGGREGATE_PAYLOAD_BYTES,
        label
    );
    assert.ok(error.actualBytes > error.limitBytes, label);
    return error;
}

/** A writable UTF-8 engine, the same file opened read-only, and a writable UTF-16 engine. */
async function createPreviewEngines(setupSql?: string): Promise<Array<[string, DatabaseOperations]>> {
    const writable = await createEngine();
    if (setupSql) await writable.executeQuery(setupSql);
    const content = await writable.serializeDatabase();
    const readOnly = (await createDatabaseEngine({ content, maxSize: 0, readOnlyMode: true })).operations!;
    const utf16 = await createEngine();
    await utf16.executeQuery("PRAGMA encoding = 'UTF-16le'");
    if (setupSql) await utf16.executeQuery(setupSql);
    return [['writable', writable], ['read-only', readOnly], ['UTF-16', utf16]];
}

function createViewDefinition(overrides: Partial<ViewDefinition> = {}): ViewDefinition {
    return {
        identifier: 'active_users',
        sql: 'CREATE VIEW "active_users" AS SELECT id, name FROM users',
        selectSql: 'SELECT id, name FROM users',
        triggers: [],
        ...overrides
    };
}

function createHostBridge(databaseOperations: Partial<DatabaseOperations>) {
    const recordExternalModification = mock.fn();
    const document = {
        uri: vscode.Uri.parse('file:///test.db'),
        documentKey: Promise.resolve('test-key'),
        databaseOperations,
        isReadOnlyMode: false,
        recordExternalModification
    };
    const provider = {
        webviews: new Map(),
        context: {},
        isReadOnly: false
    };

    return {
        bridge: new HostBridge(provider as never, document as never),
        recordExternalModification
    };
}

async function assertCommentBodyRoundTrip(body: string): Promise<void> {
    const engine = await createEngine();
    try {
        await engine.executeQuery('CREATE TABLE inventory (quantity INTEGER)');
        await engine.executeQuery('INSERT INTO inventory (quantity) VALUES (4), (9)');
        await engine.executeQuery(`CREATE VIEW inventory_rollup AS ${body}`);

        const before = await engine.getViewDefinition('inventory_rollup');
        assert.strictEqual(before.selectSql, body);

        await engine.validateViewDefinition('inventory_rollup', before.selectSql);
        const preview = await engine.previewViewDefinition('inventory_rollup', before.selectSql, 10);
        assert.deepStrictEqual(preview.headers, ['m']);
        assert.deepStrictEqual(preview.rows, [[9]]);

        const edit = await engine.editView('inventory_rollup', before.selectSql, true);
        assert.strictEqual(edit.after.selectSql, body);
        assert.strictEqual(await readScalar(engine, 'SELECT m FROM inventory_rollup'), 9);
    } finally {
        (engine as WasmDatabaseEngine).shutdown();
    }
}

describe('view operations', () => {
    afterEach(() => {
        mock.restoreAll();
    });

    it('creates a view from a compiled SELECT body', async () => {
        const engine = await createEngine();
        try {
            await engine.executeQuery('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, active INTEGER)');
            await engine.executeQuery("INSERT INTO users (name, active) VALUES ('Ada', 1), ('Grace', 0)");

            const definition = await engine.createView(
                'active users',
                'SELECT id, name FROM users WHERE active = 1'
            );

            assert.strictEqual(definition.identifier, 'active users');
            assert.strictEqual(definition.selectSql, 'SELECT id, name FROM users WHERE active = 1');
            assert.deepStrictEqual(definition.triggers, []);
            assert.strictEqual(await readScalar(engine, 'SELECT name FROM "active users"'), 'Ada');
        } finally {
            (engine as WasmDatabaseEngine).shutdown();
        }
    });

    it('preserves legal view identifiers and rejects unusable names at every create probe', async () => {
        const engine = await createEngine();
        const view = ' ui "view" 🚀 ';
        try {
            await engine.validateViewDefinition(view, 'SELECT 7 AS value', 'create');
            const preview = await engine.previewViewDefinition(
                view,
                'SELECT 7 AS value',
                10,
                'create'
            );
            assert.deepStrictEqual(preview.rows, [[7]]);

            const definition = await engine.createView(view, 'SELECT 7 AS value');
            assert.strictEqual(definition.identifier, view);
            assert.strictEqual(await readScalar(engine, `SELECT value FROM main." ui ""view"" 🚀 "`), 7);
            assert.strictEqual(
                await readScalar(
                    engine,
                    "SELECT name FROM sqlite_schema WHERE type = 'view' AND name = " +
                    "' ui \"view\" 🚀 '"
                ),
                view
            );

            await assert.rejects(
                engine.createView(' UI "VIEW" 🚀 ', 'SELECT 8 AS value'),
                /already exists/i
            );
            await engine.createView('Ä View', 'SELECT 1 AS value');
            await engine.createView('ä View', 'SELECT 2 AS value');

            await assert.rejects(
                engine.validateViewDefinition('', 'SELECT 1', 'create'),
                /View name is required/
            );
            await assert.rejects(
                engine.previewViewDefinition('bad\0view', 'SELECT 1', 10, 'create'),
                /View name cannot contain NUL/
            );
            await assert.rejects(
                engine.createView('bad\0view', 'SELECT 1'),
                /View name cannot contain NUL/
            );
        } finally {
            (engine as WasmDatabaseEngine).shutdown();
        }
    });

    it('enforces create and edit intent against the installed schema', async () => {
        const engine = await createEngine();
        try {
            await assert.rejects(
                () => engine.validateViewDefinition(
                    'missing_intent_target',
                    'SELECT 2 AS value',
                    'edit'
                ),
                /view no longer exists/i
            );
            await assert.rejects(
                () => engine.previewViewDefinition(
                    'missing_intent_target',
                    'SELECT 2 AS value',
                    10,
                    'edit'
                ),
                /view no longer exists/i
            );

            await engine.createView('intent_target', 'SELECT 1 AS value');

            await assert.rejects(
                () => engine.validateViewDefinition(
                    'intent_target',
                    'SELECT 2 AS value',
                    'create'
                ),
                /view already exists/i
            );
            await assert.rejects(
                () => engine.previewViewDefinition(
                    'intent_target',
                    'SELECT 2 AS value',
                    10,
                    'create'
                ),
                /view already exists/i
            );

            await engine.validateViewDefinition('intent_target', 'SELECT 2 AS value', 'edit');
            const preview = await engine.previewViewDefinition(
                'intent_target',
                'SELECT 2 AS value',
                10,
                'edit'
            );
            assert.deepStrictEqual(preview.headers, ['value']);
            assert.deepStrictEqual(preview.rows, [[2]]);
            assert.strictEqual(
                (await engine.getViewDefinition('intent_target')).selectSql,
                'SELECT 1 AS value'
            );
        } finally {
            (engine as WasmDatabaseEngine).shutdown();
        }
    });

    it('edits a view and recreates its INSTEAD OF triggers', async () => {
        const engine = await createEngine();
        try {
            await engine.executeQuery('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT)');
            await engine.createView('user_names', 'SELECT id, name FROM users');
            await engine.executeQuery(`
                CREATE TRIGGER "insert user name"
                INSTEAD OF INSERT ON "USER_NAMES"
                BEGIN
                    INSERT INTO users (id, name) VALUES (NEW.id, NEW.name);
                END
            `);

            assert.strictEqual(await readScalar(
                engine,
                "SELECT tbl_name FROM sqlite_schema WHERE name = 'insert user name'"
            ), 'USER_NAMES');

            const result = await engine.editView(
                'user_names',
                'SELECT id, name, upper(name) AS display_name FROM users',
                true
            );

            assert.strictEqual(result.before.triggers.length, 1);
            assert.strictEqual(result.after.triggers.length, 1);
            assert.strictEqual(result.after.triggers[0].identifier, 'insert user name');

            await engine.executeQuery("INSERT INTO user_names (id, name) VALUES (7, 'Ada')");
            assert.strictEqual(await readScalar(engine, 'SELECT name FROM users WHERE id = 7'), 'Ada');
            assert.strictEqual(await readScalar(engine, 'SELECT display_name FROM user_names WHERE id = 7'), 'ADA');
        } finally {
            (engine as WasmDatabaseEngine).shutdown();
        }
    });

    it('preserves TEMP view triggers through edit, undo, and redo', async () => {
        const engine = await createEngine();
        try {
            await engine.executeQuery('CREATE TABLE temp_trigger_rows (value INTEGER)');
            await engine.executeQuery('CREATE TABLE temp_trigger_log (value INTEGER)');
            await engine.executeQuery(
                'CREATE VIEW temp_trigger_view AS SELECT value FROM temp_trigger_rows'
            );
            await engine.executeQuery(`
                CREATE TEMP TRIGGER temp_trigger_view_insert
                INSTEAD OF INSERT ON TEMP_TRIGGER_VIEW
                BEGIN
                    INSERT INTO temp_trigger_log (value) VALUES (NEW.value);
                END
            `);

            const before = await engine.getViewDefinition('temp_trigger_view');
            assert.strictEqual(before.triggers.length, 1);
            assert.strictEqual(before.triggers[0].identifier, 'temp_trigger_view_insert');
            assert.strictEqual(before.triggers[0].temporary, true);

            const edit = await engine.editView(
                'temp_trigger_view',
                'SELECT value * 2 AS value FROM temp_trigger_rows',
                true
            );
            const modification = {
                description: 'Edit temp_trigger_view',
                modificationType: 'view_edit' as const,
                targetTable: 'temp_trigger_view',
                viewDefBefore: edit.before,
                viewDefAfter: edit.after
            };

            const assertTemporaryTriggerWorks = async (value: number) => {
                assert.strictEqual(await readScalar(
                    engine,
                    "SELECT count(*) FROM sqlite_temp_schema " +
                    "WHERE type = 'trigger' AND name = 'temp_trigger_view_insert'"
                ), 1);
                assert.strictEqual(await readScalar(
                    engine,
                    "SELECT count(*) FROM sqlite_schema " +
                    "WHERE type = 'trigger' AND name = 'temp_trigger_view_insert'"
                ), 0);
                await engine.executeQuery(`INSERT INTO temp_trigger_view VALUES (${value})`);
                assert.strictEqual(await readScalar(
                    engine,
                    'SELECT value FROM temp_trigger_log ORDER BY rowid DESC LIMIT 1'
                ), value);
            };

            assert.strictEqual(edit.after.triggers[0].temporary, true);
            await assertTemporaryTriggerWorks(11);

            await engine.undoModification(modification);
            assert.strictEqual(
                (await engine.getViewDefinition('temp_trigger_view')).triggers[0].temporary,
                true
            );
            await assertTemporaryTriggerWorks(12);

            await engine.redoModification(modification);
            assert.strictEqual(
                (await engine.getViewDefinition('temp_trigger_view')).triggers[0].temporary,
                true
            );
            await assertTemporaryTriggerWorks(13);
        } finally {
            (engine as WasmDatabaseEngine).shutdown();
        }
    });

    it('rejects a shadowed unqualified TEMP trigger before editing the main view', async () => {
        const engine = await createEngine();
        try {
            await engine.executeQuery('CREATE TABLE shadow_trigger_main_rows (value INTEGER)');
            await engine.executeQuery('INSERT INTO shadow_trigger_main_rows VALUES (3)');
            await engine.executeQuery(
                'CREATE VIEW shadow_trigger_view AS SELECT value FROM shadow_trigger_main_rows'
            );
            await engine.executeQuery('CREATE TEMP TABLE shadow_trigger_temp_rows (value INTEGER)');
            await engine.executeQuery('INSERT INTO shadow_trigger_temp_rows VALUES (7)');
            await engine.executeQuery(
                'CREATE TEMP VIEW shadow_trigger_view AS SELECT value FROM shadow_trigger_temp_rows'
            );
            await engine.executeQuery('CREATE TEMP TABLE shadow_trigger_log (value INTEGER)');
            await engine.executeQuery(
                'CREATE TEMP TRIGGER shadow_trigger_insert ' +
                'INSTEAD OF INSERT ON shadow_trigger_view ' +
                'BEGIN INSERT INTO shadow_trigger_log VALUES (NEW.value); END'
            );

            const browsed = await engine.getViewDefinition('shadow_trigger_view');
            assert.deepStrictEqual(browsed.triggers, []);
            assert.deepStrictEqual(
                browsed.ambiguousTemporaryTriggerNames,
                ['shadow_trigger_insert']
            );
            await assert.rejects(
                () => engine.editView(
                    'shadow_trigger_view',
                    'SELECT value * 2 AS value FROM shadow_trigger_main_rows',
                    true
                ),
                /shadow_trigger_insert.*TEMP trigger.*schema-qualified target/is
            );
            assert.strictEqual(
                await readScalar(engine, 'SELECT value FROM main.shadow_trigger_view'),
                3
            );
            assert.strictEqual(
                await readScalar(engine, 'SELECT value FROM temp.shadow_trigger_view'),
                7
            );
            assert.strictEqual(await readScalar(
                engine,
                "SELECT count(*) FROM sqlite_temp_schema " +
                "WHERE type = 'trigger' AND name = 'shadow_trigger_insert'"
            ), 1);
            await engine.executeQuery('INSERT INTO shadow_trigger_view VALUES (11)');
            assert.strictEqual(
                await readScalar(engine, 'SELECT value FROM shadow_trigger_log'),
                11
            );
        } finally {
            (engine as WasmDatabaseEngine).shutdown();
        }
    });

    it('proves and preserves a main-bound unqualified TEMP trigger through a later shadow', async () => {
        const engine = await createEngine();
        try {
            await engine.executeQuery('CREATE TABLE ambiguous_main_rows (value INTEGER)');
            await engine.executeQuery('INSERT INTO ambiguous_main_rows VALUES (3)');
            await engine.executeQuery('CREATE TABLE ambiguous_main_log (value INTEGER)');
            await engine.executeQuery(
                'CREATE VIEW ambiguous_trigger_view AS SELECT value FROM ambiguous_main_rows'
            );
            await engine.executeQuery(
                'CREATE TEMP TRIGGER ambiguous_main_insert ' +
                'INSTEAD OF INSERT ON ambiguous_trigger_view ' +
                'BEGIN INSERT INTO ambiguous_main_log VALUES (NEW.value); END'
            );
            await engine.executeQuery('CREATE TEMP TABLE ambiguous_temp_rows (value INTEGER)');
            await engine.executeQuery('INSERT INTO ambiguous_temp_rows VALUES (7)');
            await engine.executeQuery(
                'CREATE TEMP VIEW ambiguous_trigger_view AS SELECT value FROM ambiguous_temp_rows'
            );

            const browsed = await engine.getViewDefinition('ambiguous_trigger_view');
            assert.strictEqual(browsed.selectSql, 'SELECT value FROM ambiguous_main_rows');
            assert.deepStrictEqual(
                browsed.triggers.map(trigger => trigger.identifier),
                ['ambiguous_main_insert']
            );
            assert.strictEqual(browsed.ambiguousTemporaryTriggerNames, undefined);

            const edit = await engine.editView(
                'ambiguous_trigger_view',
                'SELECT value * 2 AS value FROM ambiguous_main_rows',
                true
            );
            assert.deepStrictEqual(
                edit.after.triggers.map(trigger => trigger.identifier),
                ['ambiguous_main_insert']
            );

            assert.strictEqual(
                await readScalar(engine, 'SELECT value FROM main.ambiguous_trigger_view'),
                6
            );
            assert.strictEqual(
                await readScalar(engine, 'SELECT value FROM temp.ambiguous_trigger_view'),
                7
            );
            assert.strictEqual(await readScalar(
                engine,
                "SELECT count(*) FROM sqlite_temp_schema " +
                "WHERE type = 'trigger' AND name = 'ambiguous_main_insert'"
            ), 1);
            await engine.executeQuery('INSERT INTO main.ambiguous_trigger_view VALUES (19)');
            assert.strictEqual(
                await readScalar(engine, 'SELECT value FROM ambiguous_main_log'),
                19
            );
        } finally {
            (engine as WasmDatabaseEngine).shutdown();
        }
    });

    it('keeps non-ASCII-distinct persistent and TEMP trigger names separate', async () => {
        const engine = await createEngine();
        try {
            await engine.executeQuery(
                'CREATE TABLE unicode_trigger_rows (value INTEGER); ' +
                'CREATE TABLE unicode_trigger_log (source TEXT, value INTEGER); ' +
                'CREATE VIEW unicode_trigger_view AS SELECT value FROM unicode_trigger_rows; ' +
                'CREATE TRIGGER "Ä" INSTEAD OF INSERT ON unicode_trigger_view ' +
                "BEGIN INSERT INTO unicode_trigger_log VALUES ('main', NEW.value); END; " +
                'CREATE TEMP TRIGGER "ä" INSTEAD OF INSERT ON unicode_trigger_view ' +
                "BEGIN INSERT INTO unicode_trigger_log VALUES ('temp', NEW.value); END"
            );

            const browsed = await engine.getViewDefinition('unicode_trigger_view');
            assert.deepStrictEqual(
                browsed.triggers.map(trigger => [
                    trigger.identifier,
                    trigger.temporary === true
                ]),
                [['Ä', false], ['ä', true]]
            );
            assert.strictEqual(browsed.ambiguousTemporaryTriggerNames, undefined);

            const edit = await engine.editView(
                'unicode_trigger_view',
                'SELECT value * 2 AS value FROM unicode_trigger_rows',
                true
            );
            assert.deepStrictEqual(
                edit.after.triggers.map(trigger => [
                    trigger.identifier,
                    trigger.temporary === true
                ]),
                [['Ä', false], ['ä', true]]
            );
            await engine.executeQuery('INSERT INTO main.unicode_trigger_view VALUES (13)');
            assert.deepStrictEqual(
                (await engine.executeQuery(
                    'SELECT source, value FROM unicode_trigger_log ORDER BY source'
                ))[0].rows,
                [['main', 13], ['temp', 13]]
            );
        } finally {
            (engine as WasmDatabaseEngine).shutdown();
        }
    });

    it('preserves a main-qualified TEMP trigger through a same-named TEMP view shadow', async () => {
        const engine = await createEngine();
        try {
            await engine.executeQuery('CREATE TABLE qualified_trigger_main_rows (value INTEGER)');
            await engine.executeQuery('INSERT INTO qualified_trigger_main_rows VALUES (3)');
            await engine.executeQuery(
                'CREATE VIEW qualified_trigger_view AS SELECT value FROM qualified_trigger_main_rows'
            );
            await engine.executeQuery('CREATE TEMP TABLE qualified_trigger_temp_rows (value INTEGER)');
            await engine.executeQuery('INSERT INTO qualified_trigger_temp_rows VALUES (7)');
            await engine.executeQuery(
                'CREATE TEMP VIEW qualified_trigger_view AS ' +
                'SELECT value FROM qualified_trigger_temp_rows'
            );
            await engine.executeQuery(
                'CREATE TEMP TABLE qualified_trigger_log (target TEXT, value INTEGER)'
            );
            await engine.executeQuery(
                'CREATE TEMP TRIGGER qualified_main_insert ' +
                'INSTEAD OF INSERT /* event comment */ ON /* target */ ' +
                'main /* qualifier */ . /* object */ qualified_trigger_view ' +
                "BEGIN INSERT INTO qualified_trigger_log VALUES ('main', NEW.value); END"
            );
            await engine.executeQuery(
                'CREATE TEMP TRIGGER qualified_temp_insert ' +
                'INSTEAD OF INSERT ON temp.qualified_trigger_view ' +
                "BEGIN INSERT INTO qualified_trigger_log VALUES ('temp', NEW.value); END"
            );

            const edit = await engine.editView(
                'qualified_trigger_view',
                'SELECT value * 2 AS value FROM qualified_trigger_main_rows',
                true
            );

            assert.deepStrictEqual(
                edit.before.triggers.map(trigger => trigger.identifier),
                ['qualified_main_insert']
            );
            assert.deepStrictEqual(
                edit.after.triggers.map(trigger => trigger.identifier),
                ['qualified_main_insert']
            );
            assert.strictEqual(
                await readScalar(engine, 'SELECT value FROM temp.qualified_trigger_view'),
                7
            );
            await engine.executeQuery('INSERT INTO main.qualified_trigger_view VALUES (13)');
            await engine.executeQuery('INSERT INTO temp.qualified_trigger_view VALUES (17)');
            assert.strictEqual(await readScalar(
                engine,
                "SELECT value FROM qualified_trigger_log WHERE target = 'main'"
            ), 13);
            assert.strictEqual(await readScalar(
                engine,
                "SELECT value FROM qualified_trigger_log WHERE target = 'temp'"
            ), 17);
        } finally {
            (engine as WasmDatabaseEngine).shutdown();
        }
    });

    it('rejects a preserved trigger whose NEW or OLD column is absent from the edited view', async () => {
        const engine = await createEngine();
        try {
            await engine.executeQuery(
                "CREATE TABLE trigger_column_source (a TEXT, b TEXT); " +
                "INSERT INTO trigger_column_source VALUES ('old-a', 'old-b'); " +
                'CREATE TABLE trigger_column_log (value TEXT); ' +
                'CREATE VIEW trigger_column_view AS SELECT a FROM trigger_column_source; ' +
                'CREATE TRIGGER trigger_column_update INSTEAD OF UPDATE ON trigger_column_view ' +
                "BEGIN INSERT INTO trigger_column_log VALUES (NEW.\"a\" || ':' || OLD.[a]); END"
            );

            await assert.rejects(
                () => engine.editView(
                    'trigger_column_view',
                    'SELECT b FROM trigger_column_source',
                    true
                ),
                error => {
                    const message = error instanceof Error ? error.message : String(error);
                    assert.match(message, /trigger_column_update/i);
                    assert.match(message, /missing view column/i);
                    assert.match(message, /\ba\b/i);
                    return true;
                }
            );

            assert.strictEqual(
                (await engine.getViewDefinition('trigger_column_view')).selectSql,
                'SELECT a FROM trigger_column_source'
            );
            await engine.executeQuery("UPDATE trigger_column_view SET a = 'new-a'");
            assert.strictEqual(
                await readScalar(engine, 'SELECT value FROM trigger_column_log'),
                'new-a:old-a'
            );
        } finally {
            (engine as WasmDatabaseEngine).shutdown();
        }
    });

    it('preserves intrinsic NEW and OLD rowid aliases across a view edit', async () => {
        const engine = await createEngine();
        try {
            await engine.executeQuery(
                'CREATE TABLE intrinsic_rowid_source (value TEXT); ' +
                "INSERT INTO intrinsic_rowid_source VALUES ('before'); " +
                'CREATE TABLE intrinsic_rowid_log (value TEXT); ' +
                'CREATE VIEW intrinsic_rowid_view AS SELECT value FROM intrinsic_rowid_source; ' +
                'CREATE TRIGGER intrinsic_rowid_update INSTEAD OF UPDATE ON intrinsic_rowid_view ' +
                'BEGIN INSERT INTO intrinsic_rowid_log VALUES (' +
                "NEW.rowid || ':' || OLD._rowid_ || ':' || OLD.oid); END"
            );

            const edit = await engine.editView(
                'intrinsic_rowid_view',
                'SELECT value || value AS value FROM intrinsic_rowid_source',
                true
            );
            assert.deepStrictEqual(
                edit.after.triggers.map(trigger => trigger.identifier),
                ['intrinsic_rowid_update']
            );

            await engine.executeQuery('DROP VIEW main.intrinsic_rowid_view');
            await engine.executeQuery(
                'CREATE VIEW intrinsic_rowid_view AS SELECT value AS rowid FROM intrinsic_rowid_source; ' +
                'CREATE TRIGGER projected_rowid_update INSTEAD OF UPDATE ON intrinsic_rowid_view ' +
                'BEGIN INSERT INTO intrinsic_rowid_log VALUES (NEW.rowid); END'
            );
            const projectedRowidEdit = await engine.editView(
                'intrinsic_rowid_view',
                'SELECT value || value AS rowid FROM intrinsic_rowid_source',
                true
            );
            assert.deepStrictEqual(
                projectedRowidEdit.after.triggers.map(trigger => trigger.identifier),
                ['projected_rowid_update']
            );
        } finally {
            (engine as WasmDatabaseEngine).shutdown();
        }
    });

    it('preserves accepted UPDATE OF rowid aliases and their NEW pseudo-row references', async () => {
        const engine = await createEngine();
        try {
            await engine.executeQuery(
                'CREATE TABLE update_of_rowid_source (value TEXT); ' +
                "INSERT INTO update_of_rowid_source VALUES ('before'); " +
                'CREATE VIEW update_of_rowid_view AS SELECT value FROM update_of_rowid_source; ' +
                'CREATE TRIGGER update_of_rowid_trigger ' +
                'INSTEAD OF UPDATE OF rowid ON update_of_rowid_view ' +
                'BEGIN SELECT NEW.rowid; END; ' +
                'CREATE TRIGGER update_of_underscore_rowid_trigger ' +
                'INSTEAD OF UPDATE OF _rowid_ ON update_of_rowid_view ' +
                'BEGIN SELECT 1; END; ' +
                'CREATE TRIGGER update_of_oid_trigger ' +
                'INSTEAD OF UPDATE OF oid ON update_of_rowid_view ' +
                'BEGIN SELECT 1; END'
            );

            const edit = await engine.editView(
                'update_of_rowid_view',
                'SELECT value || value AS value FROM update_of_rowid_source',
                true
            );
            assert.deepStrictEqual(
                edit.after.triggers.map(trigger => trigger.identifier).sort(),
                [
                    'update_of_oid_trigger',
                    'update_of_rowid_trigger',
                    'update_of_underscore_rowid_trigger'
                ]
            );

            assert.strictEqual(
                await readScalar(
                    engine,
                    "SELECT COUNT(*) FROM sqlite_schema WHERE type = 'trigger' " +
                    "AND name LIKE 'update_of_%_trigger'"
                ),
                3
            );
        } finally {
            (engine as WasmDatabaseEngine).shutdown();
        }
    });

    it('preserves a trigger when quoted NEW and OLD references match the renamed column', async () => {
        const engine = await createEngine();
        try {
            await engine.executeQuery(
                "CREATE TABLE matching_trigger_source (a TEXT, b TEXT); " +
                "INSERT INTO matching_trigger_source VALUES ('old-a', 'old-b'); " +
                'CREATE TABLE matching_trigger_log (value TEXT); ' +
                'CREATE VIEW matching_trigger_view AS SELECT a FROM matching_trigger_source; ' +
                'CREATE TRIGGER matching_trigger_update INSTEAD OF UPDATE OF b ON matching_trigger_view ' +
                'BEGIN INSERT INTO matching_trigger_log VALUES (' +
                "NEW.[b] || ':' || OLD.\"b\" || ':NEW.a' /* OLD.a */); END"
            );

            await engine.editView(
                'matching_trigger_view',
                'SELECT b FROM matching_trigger_source',
                true
            );
            await engine.executeQuery("UPDATE matching_trigger_view SET b = 'new-b'");

            assert.strictEqual(
                await readScalar(engine, 'SELECT value FROM matching_trigger_log'),
                'new-b:old-b:NEW.a'
            );
        } finally {
            (engine as WasmDatabaseEngine).shutdown();
        }
    });

    it('does not mistake trigger-body aliases named NEW or OLD for pseudo-rows', async () => {
        const engine = await createEngine();
        try {
            await engine.executeQuery(
                "CREATE TABLE trigger_alias_source (a TEXT, b TEXT); " +
                "INSERT INTO trigger_alias_source VALUES ('old-a', 'old-b'); " +
                'CREATE TABLE trigger_alias_log (value TEXT); ' +
                'CREATE VIEW trigger_alias_view AS SELECT a FROM trigger_alias_source; ' +
                'CREATE TRIGGER trigger_alias_update INSTEAD OF UPDATE ON trigger_alias_view ' +
                'BEGIN ' +
                "INSERT INTO trigger_alias_log SELECT \"new\".x FROM (SELECT 'as-alias' AS x) AS \"new\"; " +
                "INSERT INTO trigger_alias_log SELECT old.x FROM (SELECT 'bare-alias' AS x) old; " +
                'END'
            );

            await engine.editView(
                'trigger_alias_view',
                'SELECT b FROM trigger_alias_source',
                true
            );
            await engine.executeQuery("UPDATE trigger_alias_view SET b = 'new-b'");

            const values = await engine.executeQuery(
                'SELECT value FROM trigger_alias_log ORDER BY rowid'
            );
            assert.deepStrictEqual(values[0].rows, [['as-alias'], ['bare-alias']]);
        } finally {
            (engine as WasmDatabaseEngine).shutdown();
        }
    });

    it('rejects a preserved trigger whose UPDATE OF header names a removed column', async () => {
        const engine = await createEngine();
        try {
            await engine.executeQuery(
                "CREATE TABLE trigger_header_source (a TEXT, b TEXT); " +
                "INSERT INTO trigger_header_source VALUES ('old-a', 'old-b'); " +
                'CREATE TABLE trigger_header_log (value TEXT); ' +
                'CREATE VIEW trigger_header_view AS SELECT a FROM trigger_header_source; ' +
                'CREATE TRIGGER trigger_header_update ' +
                'INSTEAD OF UPDATE OF a ON trigger_header_view ' +
                "BEGIN INSERT INTO trigger_header_log VALUES ('fired'); END"
            );

            await assert.rejects(
                () => engine.editView(
                    'trigger_header_view',
                    'SELECT b FROM trigger_header_source',
                    true
                ),
                /trigger_header_update.*missing view column.*\ba\b/i
            );

            assert.strictEqual(
                (await engine.getViewDefinition('trigger_header_view')).selectSql,
                'SELECT a FROM trigger_header_source'
            );
            await engine.executeQuery("UPDATE trigger_header_view SET a = 'new-a'");
            assert.strictEqual(
                await readScalar(engine, 'SELECT value FROM trigger_header_log'),
                'fired'
            );
        } finally {
            (engine as WasmDatabaseEngine).shutdown();
        }
    });

    it('does not attribute an attached-schema TEMP trigger to a same-named main view', async () => {
        const engine = await createEngine();
        try {
            await engine.executeQuery('CREATE TABLE attached_main_rows (value INTEGER)');
            await engine.executeQuery('INSERT INTO attached_main_rows VALUES (3)');
            await engine.executeQuery(
                'CREATE VIEW attached_trigger_view AS SELECT value FROM attached_main_rows'
            );
            await engine.executeQuery("ATTACH DATABASE ':memory:' AS aux");
            await engine.executeQuery('CREATE TABLE aux.attached_aux_rows (value INTEGER)');
            await engine.executeQuery('INSERT INTO aux.attached_aux_rows VALUES (7)');
            await engine.executeQuery(
                'CREATE VIEW aux.attached_trigger_view AS SELECT value FROM attached_aux_rows'
            );
            await engine.executeQuery(
                'CREATE TEMP TABLE attached_trigger_log (target TEXT, value INTEGER)'
            );
            await engine.executeQuery(
                'CREATE TEMP TRIGGER attached_aux_insert ' +
                'INSTEAD OF INSERT ON aux.attached_trigger_view ' +
                "BEGIN INSERT INTO attached_trigger_log VALUES ('aux', NEW.value); END"
            );

            const edit = await engine.editView(
                'attached_trigger_view',
                'SELECT value * 2 AS value FROM attached_main_rows',
                true
            );

            assert.deepStrictEqual(edit.before.triggers, []);
            assert.deepStrictEqual(edit.after.triggers, []);
            assert.strictEqual(
                await readScalar(engine, 'SELECT value FROM main.attached_trigger_view'),
                6
            );
            assert.strictEqual(
                await readScalar(engine, 'SELECT value FROM aux.attached_trigger_view'),
                7
            );
            await engine.executeQuery('INSERT INTO aux.attached_trigger_view VALUES (19)');
            assert.strictEqual(
                await readScalar(engine, 'SELECT value FROM attached_trigger_log'),
                19
            );
        } finally {
            (engine as WasmDatabaseEngine).shutdown();
        }
    });

    it('refuses to rebind an unqualified TEMP trigger that was historically attached elsewhere', async () => {
        const engine = await createEngine();
        try {
            await engine.executeQuery("ATTACH DATABASE ':memory:' AS aux");
            await engine.executeQuery('CREATE TABLE aux.historical_aux_rows (value INTEGER)');
            await engine.executeQuery(
                'CREATE VIEW aux.historical_trigger_view AS SELECT value FROM historical_aux_rows'
            );
            await engine.executeQuery(
                'CREATE TEMP TABLE historical_trigger_log (target TEXT, value INTEGER)'
            );
            // At creation time no main object has this name, so SQLite binds
            // the unqualified target to aux. temp.sqlite_schema does not retain
            // that provenance after a same-named main view appears later.
            await engine.executeQuery(
                'CREATE TEMP TRIGGER historical_aux_insert ' +
                'INSTEAD OF INSERT ON historical_trigger_view ' +
                "BEGIN INSERT INTO historical_trigger_log VALUES ('aux', NEW.value); END"
            );
            await engine.executeQuery('CREATE TABLE historical_main_rows (value INTEGER)');
            await engine.executeQuery(
                'CREATE VIEW historical_trigger_view AS SELECT value FROM historical_main_rows'
            );

            const browsed = await engine.getViewDefinition('historical_trigger_view');
            assert.deepStrictEqual(browsed.triggers, []);
            assert.deepStrictEqual(
                browsed.ambiguousTemporaryTriggerNames,
                ['historical_aux_insert']
            );
            await assert.rejects(
                () => engine.editView(
                    'historical_trigger_view',
                    'SELECT value * 2 AS value FROM historical_main_rows',
                    true
                ),
                /historical_aux_insert.*TEMP trigger.*schema-qualified target/is
            );

            await assert.rejects(
                () => engine.executeQuery('INSERT INTO main.historical_trigger_view VALUES (11)'),
                /cannot modify.*view/i
            );
            await engine.executeQuery('INSERT INTO aux.historical_trigger_view VALUES (13)');
            assert.strictEqual(
                await readScalar(engine, 'SELECT value FROM historical_trigger_log'),
                13
            );
        } finally {
            (engine as WasmDatabaseEngine).shutdown();
        }
    });

    it('preserves an explicit view column list when replacing its SELECT body', async () => {
        const engine = await createEngine();
        try {
            await engine.executeQuery('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT)');
            await engine.executeQuery(
                'CREATE VIEW user_names (user_id, display_name) AS SELECT id, name FROM users'
            );
            await engine.executeQuery(`
                CREATE TRIGGER user_names_insert
                INSTEAD OF INSERT ON user_names
                BEGIN
                    INSERT INTO users (id, name) VALUES (NEW.user_id, NEW.display_name);
                END
            `);

            await engine.editView(
                'user_names',
                'SELECT id, upper(name) FROM users',
                true
            );

            const columns = await engine.executeQuery('PRAGMA table_info("user_names")');
            assert.deepStrictEqual(columns[0].rows.map(row => row[1]), ['user_id', 'display_name']);

            await engine.executeQuery("INSERT INTO user_names (user_id, display_name) VALUES (11, 'ADA')");
            assert.strictEqual(await readScalar(engine, 'SELECT name FROM users WHERE id = 11'), 'ADA');
        } finally {
            (engine as WasmDatabaseEngine).shutdown();
        }
    });

    it('previews an edited view through its preserved explicit column list', async () => {
        const engine = await createEngine();
        try {
            await engine.executeQuery(
                'CREATE VIEW preview_columns (public_id, public_name) AS ' +
                'SELECT 1 AS internal_id, \'before\' AS internal_name'
            );

            const preview = await engine.previewViewDefinition(
                'preview_columns',
                "SELECT 2 AS replacement_id, 'after' AS replacement_name",
                10
            );

            assert.deepStrictEqual(preview.headers, ['public_id', 'public_name']);
            assert.deepStrictEqual(preview.rows, [[2, 'after']]);
        } finally {
            (engine as WasmDatabaseEngine).shutdown();
        }
    });

    it('edits the main view without replacing a same-named TEMP view', async () => {
        const engine = await createEngine();
        try {
            await engine.createView('shadowed_view', "SELECT 'main-before' AS value");
            await engine.executeQuery(
                "CREATE TEMP VIEW shadowed_view AS SELECT 'temp-value' AS value"
            );

            await engine.editView(
                'shadowed_view',
                "SELECT 'main-after' AS value",
                true
            );

            assert.strictEqual(
                await readScalar(engine, 'SELECT value FROM main.shadowed_view'),
                'main-after'
            );
            assert.strictEqual(
                await readScalar(engine, 'SELECT value FROM temp.shadowed_view'),
                'temp-value'
            );
        } finally {
            (engine as WasmDatabaseEngine).shutdown();
        }
    });

    it('compiles created, edited, and restored main views through broken TEMP shadows', async () => {
        const engine = await createEngine();
        try {
            await engine.executeQuery(
                'CREATE TEMP VIEW create_compile_shadow AS ' +
                'SELECT value FROM missing_temp_create_source'
            );
            await engine.createView(
                'create_compile_shadow',
                "SELECT 'main-created' AS value"
            );
            assert.strictEqual(
                await readScalar(engine, 'SELECT value FROM main.create_compile_shadow'),
                'main-created'
            );

            await engine.createView(
                'edit_compile_shadow',
                "SELECT 'main-before' AS value"
            );
            await engine.executeQuery(
                'CREATE TEMP VIEW edit_compile_shadow AS ' +
                'SELECT value FROM missing_temp_edit_source'
            );
            await engine.editView(
                'edit_compile_shadow',
                "SELECT 'main-after' AS value",
                true
            );
            assert.strictEqual(
                await readScalar(engine, 'SELECT value FROM main.edit_compile_shadow'),
                'main-after'
            );

            await engine.createView(
                'restore_compile_shadow',
                "SELECT 'main-before' AS value"
            );
            const edit = await engine.editView(
                'restore_compile_shadow',
                "SELECT 'main-after' AS value",
                true
            );
            await engine.executeQuery(
                'CREATE TEMP VIEW restore_compile_shadow AS ' +
                'SELECT value FROM missing_temp_restore_source'
            );
            await engine.undoModification({
                description: 'Edit restore_compile_shadow',
                modificationType: 'view_edit',
                targetTable: 'restore_compile_shadow',
                viewDefBefore: edit.before,
                viewDefAfter: edit.after
            });
            assert.strictEqual(
                await readScalar(engine, 'SELECT value FROM main.restore_compile_shadow'),
                'main-before'
            );
        } finally {
            (engine as WasmDatabaseEngine).shutdown();
        }
    });

    it('saves the same main-bound view definition that validation accepts', async () => {
        const engine = await createEngine();
        try {
            await engine.executeQuery(
                'CREATE TABLE main.view_source_shadow (value TEXT); ' +
                "INSERT INTO main.view_source_shadow VALUES ('main'); " +
                'CREATE TEMP TABLE view_source_shadow (other TEXT)'
            );
            const body = 'SELECT value FROM view_source_shadow';

            await engine.validateViewDefinition(
                'validated_source_binding',
                body,
                'create'
            );
            await engine.createView('validated_source_binding', body);
            assert.strictEqual(
                await readScalar(engine, 'SELECT value FROM main.validated_source_binding'),
                'main'
            );

            await engine.createView('edited_source_binding', "SELECT 'before' AS value");
            await engine.validateViewDefinition(
                'edited_source_binding',
                body,
                'edit'
            );
            await engine.editView('edited_source_binding', body, true);
            assert.strictEqual(
                await readScalar(engine, 'SELECT value FROM main.edited_source_binding'),
                'main'
            );
        } finally {
            (engine as WasmDatabaseEngine).shutdown();
        }
    });

    it('validates and previews the main view through a same-named TEMP shadow', async () => {
        const engine = await createEngine();
        try {
            await engine.createView('dry_run_shadow', "SELECT 'main-before' AS value");
            await engine.executeQuery(
                "CREATE TEMP VIEW dry_run_shadow AS SELECT 'temp-value' AS value"
            );

            await engine.validateViewDefinition(
                'dry_run_shadow',
                "SELECT 'candidate' AS value",
                'edit'
            );
            const preview = await engine.previewViewDefinition(
                'dry_run_shadow',
                "SELECT 'candidate' AS value",
                10,
                'edit'
            );

            assert.deepStrictEqual(preview.headers, ['value']);
            assert.deepStrictEqual(preview.rows, [['candidate']]);
            assert.strictEqual(
                await readScalar(engine, 'SELECT value FROM main.dry_run_shadow'),
                'main-before'
            );
            assert.strictEqual(
                await readScalar(engine, 'SELECT value FROM temp.dry_run_shadow'),
                'temp-value'
            );
        } finally {
            (engine as WasmDatabaseEngine).shutdown();
        }
    });

    it('drops the main view without deleting a same-named TEMP view', async () => {
        const engine = await createEngine();
        try {
            await engine.createView('shadowed_view', "SELECT 'main-value' AS value");
            await engine.executeQuery(
                "CREATE TEMP VIEW shadowed_view AS SELECT 'temp-value' AS value"
            );

            const dropped = await engine.dropView('shadowed_view');

            assert.strictEqual(dropped.selectSql, "SELECT 'main-value' AS value");
            assert.strictEqual(await readScalar(
                engine,
                "SELECT count(*) FROM sqlite_schema WHERE type = 'view' AND name = 'shadowed_view'"
            ), 0);
            assert.strictEqual(await readScalar(
                engine,
                "SELECT count(*) FROM sqlite_temp_schema WHERE type = 'view' AND name = 'shadowed_view'"
            ), 1);
            assert.strictEqual(
                await readScalar(engine, 'SELECT value FROM temp.shadowed_view'),
                'temp-value'
            );
        } finally {
            (engine as WasmDatabaseEngine).shutdown();
        }
    });

    it('round-trips a verbatim explicit column list with duplicate names', async () => {
        const engine = await createEngine();
        try {
            await engine.executeQuery('CREATE VIEW duplicate_names (a, a) AS SELECT 1, 2');

            const edit = await engine.editView(
                'duplicate_names',
                'SELECT 3, 4',
                true
            );
            const editedSql = await readScalar(
                engine,
                "SELECT sql FROM sqlite_schema WHERE type = 'view' AND name = 'duplicate_names'"
            );
            assert.match(String(editedSql), /\(a, a\)/);
            assert.doesNotMatch(String(editedSql), /a:1/);
            assert.deepStrictEqual(
                (await engine.executeQuery('SELECT * FROM duplicate_names'))[0].rows,
                [[3, 4]]
            );

            await engine.undoModification({
                description: 'Edit duplicate_names',
                modificationType: 'view_edit',
                targetTable: 'duplicate_names',
                viewDefBefore: edit.before,
                viewDefAfter: edit.after
            });
            const restoredSql = await readScalar(
                engine,
                "SELECT sql FROM sqlite_schema WHERE type = 'view' AND name = 'duplicate_names'"
            );
            assert.match(String(restoredSql), /\(a, a\)/);
            assert.doesNotMatch(String(restoredSql), /a:1/);
        } finally {
            (engine as WasmDatabaseEngine).shutdown();
        }
    });

    it('recreates same-event triggers in schema order', async () => {
        const engine = await createEngine();
        try {
            await engine.executeQuery('CREATE TABLE trigger_log (label TEXT)');
            await engine.executeQuery('CREATE VIEW trigger_order AS SELECT 1 AS value');
            await engine.executeQuery(`
                CREATE TRIGGER z_created_first
                INSTEAD OF INSERT ON trigger_order
                BEGIN INSERT INTO trigger_log VALUES ('z'); END
            `);
            await engine.executeQuery(`
                CREATE TRIGGER a_created_second
                INSTEAD OF INSERT ON trigger_order
                BEGIN INSERT INTO trigger_log VALUES ('a'); END
            `);

            const before = await engine.getViewDefinition('trigger_order');
            assert.deepStrictEqual(
                before.triggers.map(trigger => trigger.identifier),
                ['z_created_first', 'a_created_second']
            );

            await engine.executeQuery('INSERT INTO trigger_order VALUES (1)');
            const originalOrder = (await engine.executeQuery('SELECT label FROM trigger_log ORDER BY rowid'))[0].rows;
            assert.deepStrictEqual(originalOrder, [['a'], ['z']]);
            await engine.executeQuery('DELETE FROM trigger_log');

            await engine.editView('trigger_order', 'SELECT 2 AS value', true);
            await engine.executeQuery('INSERT INTO trigger_order VALUES (2)');
            const recreatedOrder = (await engine.executeQuery('SELECT label FROM trigger_log ORDER BY rowid'))[0].rows;
            assert.deepStrictEqual(recreatedOrder, originalOrder);
        } finally {
            (engine as WasmDatabaseEngine).shutdown();
        }
    });

    it('validates, previews, and edits a view body ending in a line comment', async () => {
        await assertCommentBodyRoundTrip(
            'SELECT MAX(quantity) AS m FROM inventory -- rollup of stock'
        );
    });

    it('validates, previews, and edits a view body ending in a block comment', async () => {
        await assertCommentBodyRoundTrip(
            'SELECT MAX(quantity) AS m FROM inventory /* rollup of stock */'
        );
    });

    it('locates a stored column list and body by line comments that end at a line feed', async () => {
        const engine = await createEngine();
        try {
            await engine.executeQuery(
                'CREATE TABLE ledger (amount INTEGER); CREATE TABLE archive (amount INTEGER); ' +
                'INSERT INTO ledger VALUES (4); INSERT INTO archive VALUES (9)'
            );
            await engine.executeQuery(
                'CREATE VIEW totals (amount --\r(\n) AS SELECT amount FROM ledger'
            );
            assert.deepStrictEqual((await engine.executeQuery('SELECT amount FROM totals'))[0].rows, [[4]]);

            const totals = await engine.getViewDefinition('totals');
            assert.strictEqual(totals.columnListSql, '(amount --\r(\n)');
            assert.strictEqual(totals.selectSql, 'SELECT amount FROM ledger');

            const preview = await engine.previewViewDefinition('totals', 'SELECT amount * 10 FROM archive', 10);
            assert.deepStrictEqual(preview.headers, ['amount']);
            assert.deepStrictEqual(preview.rows, [[90]]);
            const readOnly = (await createDatabaseEngine({
                content: await engine.serializeDatabase(),
                maxSize: 0,
                readOnlyMode: true
            })).operations!;
            try {
                const readOnlyPreview = await readOnly.previewViewDefinition(
                    'totals',
                    'SELECT amount * 10 FROM archive',
                    10
                );
                assert.deepStrictEqual(readOnlyPreview.headers, ['amount']);
                assert.deepStrictEqual(readOnlyPreview.rows, [[90]]);
            } finally {
                (readOnly as WasmDatabaseEngine).shutdown();
            }

            await engine.editView('totals', 'SELECT amount * 10 FROM archive', true);
            assert.deepStrictEqual((await engine.executeQuery('SELECT amount FROM totals'))[0].rows, [[90]]);
        } finally {
            (engine as WasmDatabaseEngine).shutdown();
        }
    });

    it('shows a carriage return inside a stored line comment as a space', async () => {
        const engine = await createEngine();
        try {
            await engine.executeQuery('CREATE TABLE ledger (amount INTEGER); INSERT INTO ledger VALUES (4)');
            await engine.executeQuery('CREATE VIEW noted AS SELECT amount FROM ledger --\rWHERE amount > 5');
            assert.deepStrictEqual((await engine.executeQuery('SELECT amount FROM noted'))[0].rows, [[4]]);

            // Inside a line comment a carriage return is shown as a space.
            const noted = await engine.getViewDefinition('noted');
            assert.strictEqual(noted.selectSql, 'SELECT amount FROM ledger -- WHERE amount > 5');
            const edit = await engine.editView('noted', noted.selectSql, true);
            assert.strictEqual(edit.after.selectSql, noted.selectSql);
            assert.deepStrictEqual((await engine.executeQuery('SELECT amount FROM noted'))[0].rows, [[4]]);

            // A carriage return that starts another line comment is kept.
            await engine.executeQuery(
                'CREATE VIEW noted_lines AS SELECT amount FROM ledger -- first\r-- second\rWHERE amount > 5'
            );
            assert.deepStrictEqual((await engine.executeQuery('SELECT amount FROM noted_lines'))[0].rows, [[4]]);
            assert.strictEqual(
                (await engine.getViewDefinition('noted_lines')).selectSql,
                'SELECT amount FROM ledger -- first\r-- second WHERE amount > 5'
            );

            // A block comment after such a carriage return is still part of the
            // line comment, and is shown on the line comment's line.
            for (const [view, body, shown] of [
                [
                    'noted_block',
                    'SELECT amount FROM ledger\r-- note\r/* end */\rWHERE amount > 5',
                    'SELECT amount FROM ledger\r-- note /* end */ WHERE amount > 5'
                ],
                [
                    'noted_open_block',
                    'SELECT amount FROM ledger -- note\r/* end\rWHERE amount > 5',
                    'SELECT amount FROM ledger -- note /* end WHERE amount > 5'
                ]
            ]) {
                await engine.executeQuery(`CREATE VIEW ${view} AS ${body}`);
                assert.deepStrictEqual((await engine.executeQuery(`SELECT amount FROM ${view}`))[0].rows, [[4]]);
                assert.strictEqual((await engine.getViewDefinition(view)).selectSql, shown);
            }
        } finally {
            (engine as WasmDatabaseEngine).shutdown();
        }
    });

    it('shows each carriage return of a run inside a stored line comment as a space', async () => {
        const engine = await createEngine();
        try {
            await engine.executeQuery('CREATE TABLE ledger (amount INTEGER); INSERT INTO ledger VALUES (4), (9)');
            for (const [view, body, shown] of [
                [
                    'noted_twice',
                    'SELECT amount FROM ledger --x\r\rWHERE amount > 5',
                    'SELECT amount FROM ledger --x  WHERE amount > 5'
                ],
                [
                    'noted_spaced',
                    'SELECT amount FROM ledger --x\r \rWHERE amount > 5',
                    'SELECT amount FROM ledger --x   WHERE amount > 5'
                ],
                [
                    'noted_after_lines',
                    'SELECT amount FROM ledger -- first\r\r-- second\r\rWHERE amount > 5',
                    'SELECT amount FROM ledger -- first\r\r-- second  WHERE amount > 5'
                ]
            ]) {
                await engine.executeQuery(`CREATE VIEW ${view} AS ${body}`);
                assert.deepStrictEqual(
                    (await engine.executeQuery(`SELECT amount FROM ${view} ORDER BY amount`))[0].rows,
                    [[4], [9]]
                );
                const definition = await engine.getViewDefinition(view);
                assert.strictEqual(definition.selectSql, shown);
                assert.strictEqual(normalizeViewSelectSql(shown), shown);
                const edit = await engine.editView(view, definition.selectSql, true);
                assert.strictEqual(edit.after.selectSql, shown);
            }
        } finally {
            (engine as WasmDatabaseEngine).shutdown();
        }
    });

    it('shows stored view text with LF and CRLF line endings exactly as stored', async () => {
        const engine = await createEngine();
        try {
            await engine.executeQuery('CREATE TABLE ledger (amount INTEGER); INSERT INTO ledger VALUES (4), (9)');
            for (const [view, lineEnd] of [['totals_lf', '\n'], ['totals_crlf', '\r\n']]) {
                const body = `SELECT amount FROM ledger -- note${lineEnd}WHERE amount > 5`;
                await engine.executeQuery(`CREATE VIEW ${view} (amount -- note${lineEnd}) AS ${body}`);
                const definition = await engine.getViewDefinition(view);
                assert.strictEqual(definition.columnListSql, `(amount -- note${lineEnd})`);
                assert.strictEqual(definition.selectSql, body);
                const edit = await engine.editView(view, definition.selectSql, true);
                assert.strictEqual(edit.after.selectSql, body);
                assert.deepStrictEqual((await engine.executeQuery(`SELECT amount FROM ${view}`))[0].rows, [[9]]);
            }
            // A carriage return outside a line comment, and a NUL made by SQL, stay as stored.
            for (const [view, body] of [
                ['shapes', "SELECT 'a\rb' AS \"c\rd\", amount /* e\rf */\rFROM ledger"],
                ['tagged', 'SELECT amount || char(0) AS tagged FROM ledger']
            ]) {
                await engine.executeQuery(`CREATE VIEW ${view} AS ${body}`);
                assert.strictEqual((await engine.getViewDefinition(view)).selectSql, body);
            }
        } finally {
            (engine as WasmDatabaseEngine).shutdown();
        }
    });

    it('keeps carriage returns in a stored line comment that start blank or comment lines', async () => {
        const engine = await createEngine();
        try {
            await engine.executeQuery('CREATE TABLE ledger (amount INTEGER); INSERT INTO ledger VALUES (4), (9)');
            for (const [view, body] of [
                ['cr_notes', 'SELECT amount FROM ledger -- first\r-- second\r  -- third'],
                ['cr_blank', 'SELECT amount FROM ledger -- note\r\r\nWHERE amount > 5'],
                ['cr_blank_notes', 'SELECT amount FROM ledger -- first\r\r-- second\r \r-- third']
            ]) {
                await engine.executeQuery(`CREATE VIEW ${view} AS ${body}`);
                const definition = await engine.getViewDefinition(view);
                assert.strictEqual(definition.selectSql, body);
                assert.strictEqual(normalizeViewSelectSql(body), body);
                const edit = await engine.editView(view, definition.selectSql, true);
                assert.strictEqual(edit.after.selectSql, body);
            }
            assert.deepStrictEqual(
                (await engine.executeQuery('SELECT amount FROM cr_notes ORDER BY amount'))[0].rows,
                [[4], [9]]
            );
            assert.deepStrictEqual((await engine.executeQuery('SELECT amount FROM cr_blank'))[0].rows, [[9]]);
        } finally {
            (engine as WasmDatabaseEngine).shutdown();
        }
    });

    it('normalizes a nonspecific logic error only for a target self-reference', () => {
        const engineError = new Error('[querySingle] SQL logic error');
        const normalized = normalizeViewDefinitionError(
            engineError,
            'self_shadowed_view',
            'SELECT value FROM main."self_shadowed_view"'
        );

        assert.ok(normalized instanceof Error);
        assert.match(normalized.message, /circular/i);
    });

    it('does not relabel an unrelated nonspecific logic error as circular', () => {
        const engineError = new Error('[querySingle] SQL logic error');
        assert.strictEqual(
            normalizeViewDefinitionError(
                engineError,
                'self_shadowed_view',
                'SELECT missing_function(value) FROM unrelated_table'
            ),
            engineError
        );
    });

    it('does not treat a target-named CTE as a view self-reference', () => {
        const engineError = new Error('[querySingle] SQL logic error');
        assert.strictEqual(
            normalizeViewDefinitionError(
                engineError,
                'self_shadowed_view',
                'WITH self_shadowed_view AS (SELECT 1 AS value) ' +
                'SELECT value FROM self_shadowed_view'
            ),
            engineError
        );
    });

    it('preserves a specific engine error even when the definition is self-referential', () => {
        const engineError = new Error('no such column: missing_value');
        assert.strictEqual(
            normalizeViewDefinitionError(
                engineError,
                'self_shadowed_view',
                'SELECT missing_value FROM main.self_shadowed_view'
            ),
            engineError
        );
    });

    for (const [commentKind, draft, normalized] of [
        [
            'line',
            'SELECT MAX(quantity) AS m FROM inventory; -- rollup of stock',
            'SELECT MAX(quantity) AS m FROM inventory -- rollup of stock'
        ],
        [
            'block',
            'SELECT MAX(quantity) AS m FROM inventory; /* rollup of stock */',
            'SELECT MAX(quantity) AS m FROM inventory /* rollup of stock */'
        ]
    ] as const) {
        it(`strips a terminator before a trailing ${commentKind} comment`, async () => {
            assert.strictEqual(normalizeViewSelectSql(draft), normalized);

            const engine = await createEngine();
            try {
                await engine.executeQuery('CREATE TABLE inventory (quantity INTEGER)');
                await engine.executeQuery('INSERT INTO inventory VALUES (4), (9)');
                const created = await engine.createView('commented_rollup', draft);
                assert.strictEqual(created.selectSql, normalized);

                await engine.validateViewDefinition('commented_rollup', draft);
                const preview = await engine.previewViewDefinition('commented_rollup', draft, 10);
                assert.deepStrictEqual(preview.headers, ['m']);
                assert.deepStrictEqual(preview.rows, [[9]]);

                const edit = await engine.editView('commented_rollup', draft, true);
                assert.strictEqual(edit.after.selectSql, normalized);
            } finally {
                (engine as WasmDatabaseEngine).shutdown();
            }
        });
    }

    it('rejects a trailing statement before creating any view', async () => {
        const engine = await createEngine();
        try {
            await engine.executeQuery('CREATE TABLE sentinel (id INTEGER)');

            await assert.rejects(
                () => engine.createView('unsafe_body', 'SELECT 1; DROP TABLE sentinel'),
                /Exactly one SQL statement is required|syntax error/
            );

            assert.strictEqual(await readScalar(
                engine,
                "SELECT count(*) FROM sqlite_schema WHERE type = 'view' AND name = 'unsafe_body'"
            ), 0);
            assert.strictEqual(await readScalar(
                engine,
                "SELECT count(*) FROM sqlite_schema WHERE type = 'table' AND name = 'sentinel'"
            ), 1);
        } finally {
            (engine as WasmDatabaseEngine).shutdown();
        }
    });

    it('rolls back a failed replacement with the original view and triggers intact', async () => {
        const engine = await createEngine();
        try {
            await engine.executeQuery('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT)');
            await engine.createView('user_names', 'SELECT id, name FROM users');
            await engine.executeQuery(`
                CREATE TRIGGER user_names_insert
                INSTEAD OF INSERT ON user_names
                BEGIN
                    INSERT INTO users (id, name) VALUES (NEW.id, NEW.name);
                END
            `);

            await assert.rejects(
                () => engine.editView('user_names', 'SELECT id, missing_column FROM users', true),
                /missing_column/
            );

            const definition = await engine.getViewDefinition('user_names');
            assert.strictEqual(definition.selectSql, 'SELECT id, name FROM users');
            assert.strictEqual(definition.triggers.length, 1);

            await engine.executeQuery("INSERT INTO user_names (id, name) VALUES (9, 'Grace')");
            assert.strictEqual(await readScalar(engine, 'SELECT name FROM users WHERE id = 9'), 'Grace');
        } finally {
            (engine as WasmDatabaseEngine).shutdown();
        }
    });

    it('rejects a stale view replacement snapshot without overwriting the newer definition', async () => {
        const engine = await createEngine();
        try {
            await engine.executeQuery('CREATE VIEW shared_view AS SELECT 1 AS value');
            const stale = await engine.getViewDefinition('shared_view');
            await engine.executeQuery('DROP VIEW shared_view');
            await engine.executeQuery('CREATE VIEW shared_view AS SELECT 2 AS value');

            await assert.rejects(
                () => engine.editView(
                    'shared_view',
                    'SELECT 3 AS value',
                    true,
                    stale.sql
                ),
                /changed outside this editor/i
            );

            const current = await engine.getViewDefinition('shared_view');
            assert.strictEqual(current.selectSql, 'SELECT 2 AS value');
            assert.deepStrictEqual(
                (await engine.executeQuery('SELECT value FROM shared_view'))[0].rows,
                [[2]]
            );
        } finally {
            (engine as WasmDatabaseEngine).shutdown();
        }
    });

    it('rejects a stale trigger snapshot atomically before discarding any trigger', async () => {
        const engine = await createEngine();
        try {
            await engine.executeQuery('CREATE VIEW trigger_cas_view AS SELECT 1 AS value');
            await engine.executeQuery(
                'CREATE TRIGGER trigger_cas_first INSTEAD OF INSERT ON trigger_cas_view ' +
                'BEGIN SELECT 1; END'
            );
            const stale = await engine.getViewDefinition('trigger_cas_view');
            await engine.executeQuery(
                'CREATE TRIGGER trigger_cas_second INSTEAD OF UPDATE ON trigger_cas_view ' +
                'BEGIN SELECT 2; END'
            );

            await assert.rejects(
                () => engine.editView(
                    'trigger_cas_view',
                    'SELECT 2 AS value',
                    false,
                    stale.sql,
                    stale.triggers
                ),
                /changed outside this editor/i
            );

            const current = await engine.getViewDefinition('trigger_cas_view');
            assert.strictEqual(current.selectSql, 'SELECT 1 AS value');
            assert.deepStrictEqual(
                current.triggers.map(trigger => trigger.identifier),
                ['trigger_cas_first', 'trigger_cas_second']
            );
        } finally {
            (engine as WasmDatabaseEngine).shutdown();
        }
    });

    it('validates with SQLite and previews without changing the schema', async () => {
        const engine = await createEngine();
        try {
            await engine.executeQuery('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT)');
            await engine.executeQuery("INSERT INTO users (name) VALUES ('Ada'), ('Grace')");

            await assert.rejects(
                () => engine.validateViewDefinition(
                    'preview_only',
                    'SELECT missing_column FROM users',
                    'create'
                ),
                /missing_column/
            );
            await assert.rejects(
                () => engine.validateViewDefinition('preview_only', 'DELETE FROM users', 'create'),
                /syntax error/
            );

            const preview = await engine.previewViewDefinition(
                'preview_only',
                'SELECT id, upper(name) AS display_name FROM users ORDER BY id',
                1,
                'create'
            );
            assert.deepStrictEqual(preview.headers, ['id', 'display_name']);
            assert.deepStrictEqual(preview.rows, [[1, 'ADA']]);

            const schema = await engine.fetchSchema();
            assert.strictEqual(schema.views.some(view => view.identifier === 'preview_only'), false);
        } finally {
            (engine as WasmDatabaseEngine).shutdown();
        }
    });

    it('carries exact unsafe INTEGER text through WASM view previews', async () => {
        const engine = await createEngine();
        try {
            const preview = await engine.previewViewDefinition(
                'unsafe_integer_preview',
                'SELECT 9007199254740993 AS value',
                10,
                'create'
            );

            assert.strictEqual(preview.rows[0][0], 9007199254740992);
            assert.strictEqual(preview.exactIntegerTexts?.[0]?.[0], '9007199254740993');
        } finally {
            (engine as WasmDatabaseEngine).shutdown();
        }
    });

    it('keeps adjacent unsafe WASM table rowids distinct and edits by exact identity', async () => {
        const engine = await createEngine();
        try {
            await engine.executeQuery(
                'CREATE TABLE unsafe_rowids (value TEXT); ' +
                "INSERT INTO unsafe_rowids(rowid, value) VALUES " +
                "(42, 'safe'), " +
                "(9007199254740992, 'lower'), " +
                "(9007199254740993, 'higher')"
            );
            const result = await engine.fetchTableData('unsafe_rowids', {
                columns: ['rowid', 'value'],
                orderBy: 'rowid',
                limit: 10,
                offset: 0
            });

            assert.strictEqual(result.rows[0][0], 42);
            assert.deepStrictEqual(
                result.rows.slice(1).map(row => row[0]),
                ['9007199254740992', '9007199254740993']
            );

            const [updated] = await engine.updateCellBatch('unsafe_rowids', [{
                rowId: result.rows[2][0] as string,
                column: 'value',
                value: 'edited'
            }]);
            const values = await engine.executeQuery(
                'SELECT CAST(rowid AS TEXT), value FROM unsafe_rowids ' +
                'WHERE rowid >= 9007199254740992 ORDER BY rowid'
            );
            assert.deepStrictEqual(values[0].rows, [
                ['9007199254740992', 'lower'],
                ['9007199254740993', 'edited']
            ]);

            const modification = {
                description: 'Edit exact rowid',
                modificationType: 'cell_update' as const,
                targetTable: 'unsafe_rowids',
                targetRowId: '9007199254740993',
                targetColumn: 'value',
                priorValue: 'higher',
                newValue: 'edited',
                priorState: updated.priorState,
                postState: updated.postState,
                operation: updated.operation
            };
            await engine.undoModification(modification);
            assert.strictEqual(
                await readScalar(
                    engine,
                    "SELECT value FROM unsafe_rowids WHERE rowid = '9007199254740993'"
                ),
                'higher'
            );
            await engine.redoModification(modification);
            assert.strictEqual(
                await readScalar(
                    engine,
                    "SELECT value FROM unsafe_rowids WHERE rowid = '9007199254740993'"
                ),
                'edited'
            );
            await engine.deleteRows('unsafe_rowids', ['9007199254740993']);
            const survivors = await engine.executeQuery(
                'SELECT CAST(rowid AS TEXT), value FROM unsafe_rowids ' +
                'WHERE rowid >= 9007199254740992 ORDER BY rowid'
            );
            assert.deepStrictEqual(survivors[0].rows, [['9007199254740992', 'lower']]);
        } finally {
            (engine as WasmDatabaseEngine).shutdown();
        }
    });

    it('carries integral REAL storage text through WASM view previews', async () => {
        const engine = await createEngine();
        try {
            const preview = await engine.previewViewDefinition(
                'integral_real_preview',
                'SELECT CAST(1 AS REAL) AS value',
                10,
                'create'
            );

            assert.strictEqual(preview.rows[0][0], 1);
            assert.strictEqual(preview.exactIntegerTexts?.[0]?.[0], '1.0');
        } finally {
            (engine as WasmDatabaseEngine).shutdown();
        }
    });

    it('carries authoritative SQLite text for divergent non-integral REAL previews', async () => {
        const engine = await createEngine();
        try {
            const preview = await engine.previewViewDefinition(
                'divergent_real_preview',
                'SELECT 9.652937795298495e282 AS value',
                10,
                'create'
            );

            assert.strictEqual(preview.rows[0][0], 9.652937795298495e282);
            const sqliteText = preview.exactIntegerTexts?.[0]?.[0];
            assert.strictEqual(typeof sqliteText, 'string');
            assert.notStrictEqual(sqliteText, String(preview.rows[0][0]));
        } finally {
            (engine as WasmDatabaseEngine).shutdown();
        }
    });

    it('refuses a WASM view preview past the response limit with the response guard\'s error, reading at most one row past the limit', async () => {
        // 40 rows of 1,000,000-byte values pass the host's 32 MiB response limit.
        const bodies: Array<[string, string, number]> = [
            ['blob', previewRows(40, 'zeroblob(1000000)'), 1_000_000],
            ['text', previewRows(40, "replace(hex(zeroblob(500000)), '0', 'x')"), 1_000_000],
            ['blob past the binary value limit',
                previewRows(30, 'CASE WHEN i = 30 THEN zeroblob(17000000) ELSE zeroblob(1000000) END'), 17_000_000]
        ];
        for (const [engineLabel, engine] of await createPreviewEngines()) {
            try {
                for (const [valueLabel, body, largestRow] of bodies) {
                    const label = `${engineLabel}, ${valueLabel}`;
                    const view = 'large_preview';
                    const read = await countStatementCopies(
                        engine,
                        () => engine.previewViewDefinition(view, body, 50, 'create')
                    );
                    const refusal = previewRefusal(read, label);
                    const unmeasured = readPreviewThroughResponseGuard(engine, previewSql(view, body));
                    assert.ok(unmeasured.refusal, label);
                    assert.strictEqual(refusal.message, unmeasured.refusal.message, label);
                    assert.ok(
                        read.valueBytes <= MAX_WEBVIEW_AGGREGATE_PAYLOAD_BYTES + largestRow,
                        `${label}: ${read.valueBytes}`
                    );
                }
            } finally {
                (engine as WasmDatabaseEngine).shutdown();
            }
        }
    });

    it('refuses a WASM view preview past the response limit in a build without the heap export', async () => {
        // Without the heap export the values are counted as each row is
        // copied, so at most one row more than the limit is read.
        const engine = await createEngine();
        try {
            (engine as any).packHeap = () => undefined;
            const body = previewRows(40, 'zeroblob(1000000)');
            const read = await countStatementCopies(
                engine,
                () => engine.previewViewDefinition('large_preview', body, 50, 'create')
            );
            const refusal = previewRefusal(read, 'without the heap export');
            const unmeasured = readPreviewThroughResponseGuard(engine, previewSql('large_preview', body));
            assert.strictEqual(refusal.message, unmeasured.refusal?.message);
            assert.ok(read.valueBytes > MAX_WEBVIEW_AGGREGATE_PAYLOAD_BYTES, String(read.valueBytes));
            assert.ok(read.valueBytes <= MAX_WEBVIEW_AGGREGATE_PAYLOAD_BYTES + 1_000_000, String(read.valueBytes));
        } finally {
            (engine as WasmDatabaseEngine).shutdown();
        }
    });

    it('refuses a WASM view preview with a BLOB past the binary value limit with the response guard\'s error', async () => {
        const cases = [40_000_000, MAX_WEBVIEW_BINARY_VALUE_BYTES + 1];
        for (const [label, engine] of await createPreviewEngines()) {
            try {
                for (const blobBytes of cases) {
                    const body = `SELECT 1 AS id, zeroblob(${blobBytes}) AS value`;
                    const read = await countStatementCopies(
                        engine,
                        () => engine.previewViewDefinition('binary_preview', body, 50, 'create')
                    );
                    const refusal = previewRefusal(read, label);
                    assertResponseLimitRefusal(refusal, 'binary-value', label);
                    assert.strictEqual(refusal.actualBytes, blobBytes, label);
                    assert.ok(read.valueBytes < blobBytes + 1024, `${label}: ${read.valueBytes}`);
                    const unmeasured = readPreviewThroughResponseGuard(engine, previewSql('binary_preview', body));
                    assert.strictEqual(refusal.message, unmeasured.refusal?.message, label);
                }
            } finally {
                (engine as WasmDatabaseEngine).shutdown();
            }
        }
    });

    it('does not read a WASM view preview value that one response cannot carry', async () => {
        const cases: Array<[string, string, number, 'aggregate-payload' | 'binary-value']> = [
            ['TEXT one byte past the aggregate limit',
                `SELECT 1 AS id, replace(hex(zeroblob(${MAX_WEBVIEW_AGGREGATE_PAYLOAD_BYTES / 2})), '0', 'x') || 'y' AS value`,
                MAX_WEBVIEW_AGGREGATE_PAYLOAD_BYTES + 1, 'aggregate-payload'],
            ['TEXT of 40,000,000 bytes',
                "SELECT 1 AS id, replace(hex(zeroblob(20000000)), '0', 'x') AS value", 40_000_000, 'aggregate-payload'],
            ['BLOB of 40,000,000 bytes', 'SELECT 1 AS id, zeroblob(40000000) AS value', 40_000_000, 'binary-value'],
            // Past the binary value limit and within the aggregate limit.
            ['BLOB of 20,000,000 bytes', 'SELECT 1 AS id, zeroblob(20000000) AS value', 20_000_000, 'binary-value']
        ];
        for (const [engineLabel, engine] of await createPreviewEngines()) {
            try {
                for (const [valueLabel, body, valueBytes, kind] of cases) {
                    const label = `${engineLabel}, ${valueLabel}`;
                    const read = await largestValueCopy(
                        () => engine.previewViewDefinition('large_value', body, 50, 'create')
                    );
                    const refusal = assertResponseLimitRefusal(read.error, kind, label);
                    assert.ok(read.largest < 1 << 16, `${label}: ${read.largest}`);
                    const unmeasured = readPreviewThroughResponseGuard(engine, previewSql('large_value', body));
                    assert.strictEqual(unmeasured.refusal?.kind, kind, label);
                    if (kind === 'binary-value') {
                        assert.strictEqual(refusal.message, unmeasured.refusal?.message, label);
                    } else {
                        // The preview's own count: at least the value, at most
                        // what the guard counts for the whole response.
                        assert.ok(refusal.actualBytes >= valueBytes, `${label}: ${refusal.actualBytes}`);
                        assert.ok(refusal.actualBytes <= unmeasured.refusal!.actualBytes, `${label}: ${refusal.actualBytes}`);
                    }
                }

                // Values before it already pass the guard's limit (each '"'
                // takes two bytes in the response): the guard refuses within
                // them, with the message it gives the whole preview.
                const body = previewRows(
                    20,
                    "CASE WHEN i = 20 THEN replace(hex(zeroblob(20000000)), '0', 'x') " +
                    "ELSE replace(hex(zeroblob(500000)), '0', '\"') END"
                );
                const read = await largestValueCopy(
                    () => engine.previewViewDefinition('large_value', body, 50, 'create')
                );
                const refusal = previewRefusal(read, `${engineLabel}, values before it`);
                const unmeasured = readPreviewThroughResponseGuard(engine, previewSql('large_value', body));
                assert.strictEqual(refusal.message, unmeasured.refusal?.message, engineLabel);
                assert.ok(read.largest <= 1_000_000, `${engineLabel}: ${read.largest}`);
            } finally {
                (engine as WasmDatabaseEngine).shutdown();
            }
        }
    });

    it('checks only the values read of a WASM view preview row whose value is left unread', async () => {
        // The values before the unread one come 100 bytes short of the
        // response limit; the 101 columns after it would pass it as NULLs.
        const trailing = Array.from({ length: 100 }, (_, index) => `0 AS c${index}`);
        const headers = ['a', 'b', ...trailing.map((_, index) => `c${index}`)];
        const empty = measureWebviewTransportPayload(
            { headers, rows: [['']] },
            { surface: WEBVIEW_TRANSPORT_SURFACES.hostResponse, maxAggregateBytes: Number.MAX_SAFE_INTEGER }
        ).bytes;
        const length = MAX_WEBVIEW_AGGREGATE_PAYLOAD_BYTES - empty - 100;
        const body = `SELECT substr(replace(hex(zeroblob(${MAX_WEBVIEW_AGGREGATE_PAYLOAD_BYTES / 2})), '0', 'x'), 1, ${length}) AS a, ` +
            `replace(hex(zeroblob(20000000)), '0', 'x') AS b, ${trailing.join(', ')}`;
        for (const [label, engine] of await createPreviewEngines()) {
            try {
                const read = await countStatementCopies(
                    engine,
                    () => engine.previewViewDefinition('partly_read', body, 50, 'create')
                );
                const refusal = assertResponseLimitRefusal(read.error, 'aggregate-payload', label);
                assert.ok(refusal.actualBytes >= length + 40_000_000, `${label}: ${refusal.actualBytes}`);
            } finally {
                (engine as WasmDatabaseEngine).shutdown();
            }
        }
    });

    it('reads a WASM view preview value that one response can carry as before', async () => {
        // A TEXT of exactly the aggregate limit passes the limit with the
        // column names, and the guard refuses the response it is read into.
        const body = `SELECT 1 AS id, replace(hex(zeroblob(${MAX_WEBVIEW_AGGREGATE_PAYLOAD_BYTES / 2})), '0', 'x') AS value`;
        for (const [label, engine] of await createPreviewEngines()) {
            try {
                const read = await largestValueCopy(
                    () => engine.previewViewDefinition('limit_value', body, 50, 'create')
                );
                const refusal = previewRefusal(read, label);
                const unmeasured = readPreviewThroughResponseGuard(engine, previewSql('limit_value', body));
                assert.strictEqual(refusal.message, unmeasured.refusal?.message, label);
                assert.deepStrictEqual(read.result?.rows, unmeasured.result.rows, label);
            } finally {
                (engine as WasmDatabaseEngine).shutdown();
            }
        }
    });

    it('reports an error in a later row of a WASM view preview past the response limit', async () => {
        const body = previewRows(40, 'CASE WHEN i = 40 THEN abs(-9223372036854775808) ELSE zeroblob(1000000) END');
        for (const [label, engine] of await createPreviewEngines()) {
            try {
                const read = await countStatementCopies(
                    engine,
                    () => engine.previewViewDefinition('later_error_preview', body, 50, 'create')
                );
                assert.match(String(read.error), /integer overflow/, label);
                assert.ok(read.valueBytes <= MAX_WEBVIEW_AGGREGATE_PAYLOAD_BYTES + 1_000_000, `${label}: ${read.valueBytes}`);
                assert.throws(
                    () => readPreviewThroughResponseGuard(engine, previewSql('later_error_preview', body)),
                    /integer overflow/,
                    label
                );
            } finally {
                (engine as WasmDatabaseEngine).shutdown();
            }
        }
    });

    it('stops a WASM view preview read at its row limit', async () => {
        const setup = 'CREATE TABLE numbers (i INTEGER); ' +
            'WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 500) INSERT INTO numbers SELECT i FROM n';
        for (const [label, engine] of await createPreviewEngines(setup)) {
            try {
                const readPreview = (sql: string): QueryResultSet =>
                    (engine as any).executeSingleQuery(sql, undefined, 10);
                assert.throws(
                    () => readPreview('SELECT i, i * 2 AS twice FROM numbers'),
                    /more than its 10 rows/,
                    label
                );

                // A read that keeps to its limit, as every preview's SQL does.
                const limited = 'SELECT i, i * 2 AS twice FROM numbers LIMIT 10';
                assert.deepStrictEqual(
                    readPreview(limited),
                    readPreviewThroughResponseGuard(engine, limited).result,
                    label
                );
                for (const limit of [10, 600]) {
                    const view = `numbers_${limit}`;
                    const preview = await engine.previewViewDefinition(view, 'SELECT i FROM numbers', limit, 'create');
                    assert.strictEqual(preview.rows.length, Math.min(limit, 100), label);
                    const unmeasured = readPreviewThroughResponseGuard(
                        engine,
                        `WITH "${view}" AS (SELECT i FROM numbers\n) SELECT * FROM "${view}" LIMIT ${Math.min(limit, 100)}`
                    );
                    assert.deepStrictEqual(preview, unmeasured.result, label);
                }
            } finally {
                (engine as WasmDatabaseEngine).shutdown();
            }
        }
    });

    it('returns WASM view previews within the response limit as it read them before', async () => {
        const name = 'c'.repeat(1 << 20);
        const setup =
            `CREATE TABLE long_name ("${name}" INTEGER); INSERT INTO long_name VALUES (1); ` +
            'CREATE TABLE short_names (a INTEGER, b TEXT); INSERT INTO short_names VALUES (1, \'one\')';
        const cases: Array<[string, string]> = [
            ['mixed', "SELECT 7 AS i, 2.5 AS r, CAST(1 AS REAL) AS ir, 9007199254740993 AS big, " +
                "'h\u00e9llo \u4e16\u754c' AS t, X'00FF10' AS b, NULL AS n, 'a' || char(0) || 'b' AS z, " +
                "CAST(X'EFBBBF41' AS TEXT) AS mark"],
            ['text near the limit', previewRows(30, "replace(hex(zeroblob(500000)), '0', 'x')")],
            ['blobs', previewRows(20, 'zeroblob(1000000)')],
            ['blob at the binary value limit', `SELECT zeroblob(${MAX_WEBVIEW_BINARY_VALUE_BYTES}) AS value`],
            ['repeated columns', 'SELECT *, * FROM short_names'],
            ['long column name', 'SELECT * FROM long_name']
        ];
        for (const [engineLabel, engine] of await createPreviewEngines(setup)) {
            try {
                for (const [caseLabel, body] of cases) {
                    const label = `${engineLabel}, ${caseLabel}`;
                    const view = 'ordinary_preview';
                    const preview = await engine.previewViewDefinition(view, body, 50, 'create');
                    const unmeasured = readPreviewThroughResponseGuard(engine, previewSql(view, body));
                    assert.strictEqual(unmeasured.refusal, undefined, label);
                    assert.deepStrictEqual(preview, unmeasured.result, label);
                }
            } finally {
                (engine as WasmDatabaseEngine).shutdown();
            }
        }
    });

    it('keeps exact numeric projection within SQLite column limits and degrades wide previews', async () => {
        const fitting = buildExactNumericTextQuery('SELECT 1', 1000);
        assert.strictEqual(fitting.valueColumnCount, 1000);
        assert.strictEqual(fitting.transportColumns.length, 2000);

        const wide = buildExactNumericTextQuery('SELECT 1', 1001);
        assert.strictEqual(wide.valueColumnCount, undefined);
        assert.strictEqual(wide.transportColumns.length, 1001);
        assert.doesNotMatch(wide.sql, /__sqlite_explorer_numeric_text_/);

        const fittingExpressions = Array.from({ length: 1000 }, (_, index) => (
            index === 0 ? '9.652937795298495e282 AS c0' : `0 AS c${index}`
        ));
        const expressions = Array.from({ length: 1001 }, (_, index) => {
            if (index === 0) return '9007199254740993 AS c0';
            if (index === 1) return 'CAST(1 AS REAL) AS c1';
            return `0 AS c${index}`;
        });
        const engine = await createEngine();
        try {
            const fittingPreview = await engine.previewViewDefinition(
                'fitting_numeric_preview',
                `SELECT ${fittingExpressions.join(', ')}`,
                1,
                'create'
            );
            assert.strictEqual(fittingPreview.headers.length, 1000);
            const fittingExactText = fittingPreview.exactIntegerTexts?.[0]?.[0];
            assert.strictEqual(typeof fittingExactText, 'string');
            assert.notStrictEqual(
                fittingExactText,
                String(fittingPreview.rows[0][0]),
                'the 2,000-column boundary must retain SQLite REAL text'
            );

            const preview = await engine.previewViewDefinition(
                'wide_numeric_preview',
                `SELECT ${expressions.join(', ')}`,
                1,
                'create'
            );
            assert.strictEqual(preview.headers.length, 1001);
            assert.strictEqual(preview.rows[0].length, 1001);
            assert.strictEqual(preview.rows[0][0], 9007199254740992);
            assert.strictEqual(preview.exactIntegerTexts?.[0]?.[0], '9007199254740993');
            assert.strictEqual(
                preview.exactIntegerTexts?.[0]?.[1],
                undefined,
                'ultra-wide results deliberately omit divergent REAL text companions'
            );
        } finally {
            (engine as WasmDatabaseEngine).shutdown();
        }
    });

    it('chunks wide rowid companion queries at SQLite column and variable limits', () => {
        const columnsAtBoundary = [
            'rowid',
            ...Array.from({ length: 999 }, (_, index) => `c${index}`)
        ];
        const oneColumnChunk = buildRowIdExactRealTextQueries(
            'wide_rows',
            columnsAtBoundary,
            [1]
        );
        assert.strictEqual(oneColumnChunk.length, 1);
        assert.strictEqual(oneColumnChunk[0].columnIndices.length, 999);
        assert.strictEqual(oneColumnChunk[0].transportColumns.length, 1000);

        const twoColumnChunks = buildRowIdExactRealTextQueries(
            'wide_rows',
            [...columnsAtBoundary, 'c999'],
            [1]
        );
        assert.deepStrictEqual(
            twoColumnChunks.map(query => query.columnIndices.length),
            [999, 1]
        );

        assert.strictEqual(
            buildRowIdExactRealTextQueries(
                'wide_rows',
                ['rowid', 'value'],
                Array.from({ length: 32766 }, (_, index) => index + 1)
            ).length,
            1
        );
        const twoRowChunks = buildRowIdExactRealTextQueries(
            'wide_rows',
            ['rowid', 'value'],
            Array.from({ length: 32767 }, (_, index) => index + 1)
        );
        assert.strictEqual(twoRowChunks.length, 2);
        assert.deepStrictEqual(twoRowChunks.map(query => query.params.length), [32766, 1]);
    });

    it('restores divergent REAL text for a 1001-column rowid-keyed WASM table result', async () => {
        const columnNames = Array.from({ length: 1000 }, (_, index) => `c${index}`);
        const engine = await createEngine();
        try {
            await engine.executeQuery(
                `CREATE TABLE wide_real_rows (${columnNames.map(name => `"${name}"`).join(', ')}); ` +
                'INSERT INTO wide_real_rows(c0) VALUES (9.652937795298495e282)'
            );
            const result = await engine.fetchTableData('wide_real_rows', {
                columns: ['rowid', ...columnNames],
                limit: 1,
                offset: 0
            });

            assert.strictEqual(result.rows[0].length, 1001);
            const exactText = result.exactIntegerTexts?.[0]?.[1];
            assert.strictEqual(typeof exactText, 'string');
            assert.notStrictEqual(exactText, String(result.rows[0][1]));
        } finally {
            (engine as WasmDatabaseEngine).shutdown();
        }
    });

    it('does not issue rowid companions for a wide view whose first column is named rowid', async () => {
        const dataColumnNames = Array.from({ length: 1000 }, (_, index) => `c${index}`);
        const viewExpressions = [
            '1 AS rowid',
            '9.652937795298495e282 AS c0',
            ...dataColumnNames.slice(1).map(name => `0 AS "${name}"`)
        ];
        const engine = await createEngine();
        const instance = (engine as any).instance;
        const originalPrepare = instance.prepare;
        const preparedSql: string[] = [];
        instance.prepare = function (sql: string, ...args: unknown[]) {
            preparedSql.push(sql);
            return originalPrepare.call(this, sql, ...args);
        };
        try {
            await engine.executeQuery(
                `CREATE VIEW wide_named_rowid_view AS SELECT ${viewExpressions.join(', ')}`
            );
            preparedSql.length = 0;
            const result = await engine.fetchTableData('wide_named_rowid_view', {
                columns: ['rowid', ...dataColumnNames],
                limit: 1,
                offset: 0
            });

            assert.strictEqual(result.rows[0].length, 1001);
            // The runtime's packed REAL text column fits where one sidecar
            // column per value would exceed SQLite's result width.
            assert.strictEqual(result.exactIntegerTexts?.[0]?.[1], '9.6529377952984946e+282');
            assert.strictEqual(
                preparedSql.filter(sql => sql.includes('__sqlite_explorer_numeric_rowid')).length,
                0,
                'a view result must never trigger a rowid companion read'
            );
        } finally {
            instance.prepare = originalPrepare;
            (engine as WasmDatabaseEngine).shutdown();
        }
    });

    it('loads a wide view with a null first column without rowid companions', async () => {
        const dataColumnNames = Array.from({ length: 1000 }, (_, index) => `c${index}`);
        const viewExpressions = [
            'NULL AS first_value',
            ...dataColumnNames.map(name => `0 AS "${name}"`)
        ];
        const engine = await createEngine();
        try {
            await engine.executeQuery(
                `CREATE VIEW wide_null_first_view AS SELECT ${viewExpressions.join(', ')}`
            );
            const result = await engine.fetchTableData('wide_null_first_view', {
                columns: ['first_value', ...dataColumnNames],
                limit: 1,
                offset: 0
            });

            assert.strictEqual(result.rows[0].length, 1001);
            assert.strictEqual(result.rows[0][0], null);
            assert.strictEqual(result.exactIntegerTexts, undefined);
        } finally {
            (engine as WasmDatabaseEngine).shutdown();
        }
    });

    it('does not issue rowid companions for a wide WITHOUT ROWID table', async () => {
        const dataColumnNames = Array.from({ length: 1000 }, (_, index) => `c${index}`);
        const engine = await createEngine();
        const instance = (engine as any).instance;
        const originalPrepare = instance.prepare;
        const preparedSql: string[] = [];
        instance.prepare = function (sql: string, ...args: unknown[]) {
            preparedSql.push(sql);
            return originalPrepare.call(this, sql, ...args);
        };
        try {
            await engine.executeQuery(
                'CREATE TABLE wide_without_rowid (' +
                '"rowid" INTEGER PRIMARY KEY, ' +
                dataColumnNames.map(name => `"${name}"`).join(', ') +
                ') WITHOUT ROWID; ' +
                'INSERT INTO wide_without_rowid(rowid, c0) VALUES ' +
                '(1, 9.652937795298495e282)'
            );
            preparedSql.length = 0;
            const result = await engine.fetchTableData('wide_without_rowid', {
                columns: ['rowid', ...dataColumnNames],
                limit: 1,
                offset: 0
            });

            assert.strictEqual(result.rows[0].length, 1001);
            // The runtime's packed REAL text column fits where one sidecar
            // column per value would exceed SQLite's result width.
            assert.strictEqual(result.exactIntegerTexts?.[0]?.[1], '9.6529377952984946e+282');
            assert.strictEqual(
                preparedSql.filter(sql => sql.includes('__sqlite_explorer_numeric_rowid')).length,
                0,
                'a WITHOUT ROWID table must never trigger a rowid companion read'
            );
        } finally {
            instance.prepare = originalPrepare;
            (engine as WasmDatabaseEngine).shutdown();
        }
    });

    it('rejects null exact-numeric sidecar rows with the protocol validation error', () => {
        assert.throws(
            () => normalizeIntegerRowsForTransport(
                [[1]],
                undefined,
                { 0: null } as any
            ),
            /Invalid exact numeric text row index: 0/
        );
    });

    it('derives WASM numeric sidecars from one evaluation of random expressions', async () => {
        const engine = await createEngine();
        try {
            const preview = await engine.previewViewDefinition(
                'random_numeric_preview',
                'WITH RECURSIVE sequence(n) AS (' +
                'SELECT 1 UNION ALL SELECT n + 1 FROM sequence WHERE n < 24' +
                ') SELECT CAST(random() % 1000000 AS REAL) AS value FROM sequence',
                24,
                'create'
            );

            assert.strictEqual(preview.rows.length, 24);
            for (let rowIndex = 0; rowIndex < preview.rows.length; rowIndex++) {
                const exactText = preview.exactIntegerTexts?.[rowIndex]?.[0];
                assert.strictEqual(typeof exactText, 'string', `missing sidecar for row ${rowIndex}`);
                assert.strictEqual(Number(exactText), preview.rows[rowIndex][0]);
            }
        } finally {
            (engine as WasmDatabaseEngine).shutdown();
        }
    });

    it('uses a pre-3.35-compatible flattening barrier for exact numeric text', async () => {
        const transportQuery = buildExactNumericTextQuery(
            'WITH RECURSIVE sequence(n) AS (' +
            'SELECT 1 UNION ALL SELECT n + 1 FROM sequence WHERE n < 64' +
            ') SELECT CAST(random() % 1000000 AS REAL) AS value FROM sequence',
            1
        );

        assert.doesNotMatch(transportQuery.sql, /\bMATERIALIZED\b/i);
        assert.match(transportQuery.sql, /\bLIMIT -1 OFFSET 0\b/i);

        const engine = await createEngine();
        try {
            const [result] = await engine.executeQuery(transportQuery.sql);
            assert.strictEqual(result.rows.length, 64);
            for (const [value, exactText] of result.rows) {
                assert.strictEqual(typeof value, 'number');
                assert.strictEqual(typeof exactText, 'string');
                assert.strictEqual(Number(exactText), value);
            }
        } finally {
            (engine as WasmDatabaseEngine).shutdown();
        }
    });

    it('previews an edit in the target-name context instead of resolving the old view', async () => {
        const engine = await createEngine();
        try {
            await engine.createView('self_shadowed_view', 'SELECT 7 AS value');

            await assert.rejects(
                () => engine.previewViewDefinition(
                    'self_shadowed_view',
                    'SELECT value FROM main.self_shadowed_view',
                    10
                ),
                /circular/i
            );

            assert.strictEqual(
                (await engine.getViewDefinition('self_shadowed_view')).selectSql,
                'SELECT 7 AS value'
            );
            assert.deepStrictEqual(
                (await engine.executeQuery('SELECT value FROM self_shadowed_view'))[0].rows,
                [[7]]
            );
        } finally {
            (engine as WasmDatabaseEngine).shutdown();
        }
    });

    it('validates the disposable CREATE VIEW construct, including view-only restrictions', async () => {
        const engine = await createEngine();
        try {
            await engine.executeQuery('CREATE VIEW validation_target (a, b) AS SELECT 1, 2');
            const originalSql = await readScalar(
                engine,
                "SELECT sql FROM sqlite_schema WHERE type = 'view' AND name = 'validation_target'"
            );

            await assert.rejects(
                () => engine.validateViewDefinition(
                    'new_parameter_view',
                    'SELECT ? AS value',
                    'create'
                ),
                /parameters are not allowed in views/
            );
            await assert.rejects(
                () => engine.validateViewDefinition('validation_target', 'SELECT 1'),
                /expected 2 columns/
            );

            assert.strictEqual(await readScalar(
                engine,
                "SELECT count(*) FROM sqlite_schema WHERE type = 'view' AND name = 'new_parameter_view'"
            ), 0);
            assert.strictEqual(await readScalar(
                engine,
                "SELECT sql FROM sqlite_schema WHERE type = 'view' AND name = 'validation_target'"
            ), originalSql);
            assert.deepStrictEqual(
                (await engine.executeQuery('SELECT * FROM validation_target'))[0].rows,
                [[1, 2]]
            );
        } finally {
            (engine as WasmDatabaseEngine).shutdown();
        }
    });

    it('does not run disposable validation DDL in WASM read-only mode', async () => {
        const writable = await createEngine();
        await writable.executeQuery(
            'CREATE TABLE read_only_rows (value TEXT); ' +
            "INSERT INTO read_only_rows VALUES ('original')"
        );
        await writable.createView('read_only_existing', 'SELECT value FROM read_only_rows');
        const content = await writable.serializeDatabase();
        (writable as WasmDatabaseEngine).shutdown();

        const result = await createDatabaseEngine({
            content,
            maxSize: 0,
            readOnlyMode: true
        });
        const engine = result.operations!;
        try {
            await assert.rejects(
                () => engine.validateViewDefinition(
                    'read_only_view',
                    'SELECT 1 AS value',
                    'create'
                ),
                /View validation is unavailable because the database is read-only/
            );

            const preview = await engine.previewViewDefinition(
                'read_only_view',
                'SELECT 1 AS value',
                10,
                'create'
            );
            assert.deepStrictEqual(preview.headers, ['value']);
            assert.deepStrictEqual(preview.rows, [[1]]);

            await assert.rejects(
                () => engine.createView('read_only_new', 'SELECT 2 AS value'),
                /View creation is unavailable because the database is read-only/
            );
            await assert.rejects(
                () => engine.editView('read_only_existing', "SELECT 'changed' AS value"),
                /View editing is unavailable because the database is read-only/
            );
            await assert.rejects(
                () => engine.dropView('read_only_existing'),
                /View deletion is unavailable because the database is read-only/
            );
            await assert.rejects(
                () => engine.executeQuery('DROP VIEW main.read_only_existing'),
                /readonly/i
            );

            assert.strictEqual(
                await readScalar(
                    engine,
                    "SELECT count(*) FROM sqlite_schema WHERE type = 'view' AND name = 'read_only_new'"
                ),
                0
            );
            assert.strictEqual(
                await readScalar(engine, 'SELECT value FROM read_only_existing'),
                'original'
            );
        } finally {
            (engine as WasmDatabaseEngine).shutdown();
        }
    });

    it('does not execute a trailing statement smuggled through the preview wrapper', async () => {
        const engine = await createEngine();
        try {
            await engine.executeQuery('CREATE TABLE preview_sentinel (id INTEGER)');

            await assert.rejects(() => engine.previewViewDefinition(
                'unsafe_preview',
                'SELECT 1) LIMIT 1; DROP TABLE preview_sentinel; --',
                10,
                'create'
            ));

            assert.strictEqual(await readScalar(
                engine,
                "SELECT count(*) FROM sqlite_schema WHERE type = 'table' AND name = 'preview_sentinel'"
            ), 1);
        } finally {
            (engine as WasmDatabaseEngine).shutdown();
        }
    });

    it('drops a view even when its stored SQL cannot be extracted for editing', async () => {
        const engine = await createEngine();
        try {
            await engine.executeQuery('CREATE VIEW opaque_view AS SELECT 1 AS value');
            await engine.executeQuery('PRAGMA writable_schema = ON');
            await engine.executeQuery(
                "UPDATE sqlite_schema SET sql = 'opaque stored view text' " +
                "WHERE type = 'view' AND name = 'opaque_view'"
            );
            await engine.executeQuery('PRAGMA writable_schema = OFF');

            const dropped = await engine.dropView('opaque_view');

            assert.strictEqual(dropped.sql, 'opaque stored view text');
            assert.strictEqual(dropped.selectSql, '');
            assert.strictEqual(await readScalar(
                engine,
                "SELECT count(*) FROM sqlite_schema WHERE type = 'view' AND name = 'opaque_view'"
            ), 0);
        } finally {
            (engine as WasmDatabaseEngine).shutdown();
        }
    });

    it('captures the WASM drop snapshot inside the drop savepoint', async () => {
        const engine = await createEngine();
        const target = engine as any;
        const order: string[] = [];
        const executeQuery = target.executeQuery.bind(target);
        const readViewDefinition = target.readViewDefinition.bind(target);
        const runSingleStatement = target.runSingleStatement.bind(target);
        try {
            await engine.createView('drop_order_view', 'SELECT 1 AS value');

            mock.method(target, 'executeQuery', async (sql: string, ...args: unknown[]) => {
                if (/^SAVEPOINT "sp_drop_view_/.test(sql)) order.push('savepoint');
                if (/^RELEASE "sp_drop_view_/.test(sql)) order.push('release');
                return executeQuery(sql, ...args);
            });
            mock.method(target, 'readViewDefinition', async (...args: unknown[]) => {
                order.push('snapshot');
                return readViewDefinition(...args);
            });
            mock.method(target, 'runSingleStatement', (sql: string) => {
                if (sql === 'DROP VIEW main."drop_order_view"') order.push('drop');
                return runSingleStatement(sql);
            });

            const dropped = await engine.dropView('drop_order_view');

            assert.strictEqual(dropped.selectSql, 'SELECT 1 AS value');
            assert.deepStrictEqual(order, ['savepoint', 'snapshot', 'drop', 'release']);
        } finally {
            (engine as WasmDatabaseEngine).shutdown();
        }
    });

    it('restores a raw view definition without requiring an extracted SELECT body', async () => {
        const engine = await createEngine();
        try {
            await engine.executeQuery('CREATE VIEW raw_restore AS SELECT 7 AS value');
            const definition = await engine.dropView('raw_restore');
            definition.selectSql = '';

            await engine.undoModification({
                description: 'Restore raw view',
                modificationType: 'view_drop',
                targetTable: 'raw_restore',
                viewDefBefore: definition
            });

            assert.strictEqual(await readScalar(engine, 'SELECT value FROM raw_restore'), 7);
        } finally {
            (engine as WasmDatabaseEngine).shutdown();
        }
    });

    it('fails closed when WASM view undo lacks its definition', async () => {
        const engine = await createEngine();
        const warning = mock.method(console, 'warn', () => {});
        try {
            await assert.rejects(
                engine.undoModification({
                    description: 'Legacy view edit',
                    modificationType: 'view_edit',
                    targetTable: 'legacy_view'
                }),
                /Cannot undo view_edit: missing view definition/
            );
            assert.strictEqual(warning.mock.callCount(), 0);
        } finally {
            (engine as WasmDatabaseEngine).shutdown();
        }
    });

    it('undoes and redoes a tracked view edit with its exact trigger state', async () => {
        const engine = await createEngine();
        try {
            await engine.executeQuery('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT)');
            await engine.createView('user_names', 'SELECT id, name FROM users');
            await engine.executeQuery(`
                CREATE TRIGGER user_names_insert
                INSTEAD OF INSERT ON user_names
                BEGIN
                    INSERT INTO users (id, name) VALUES (NEW.id, NEW.name);
                END
            `);
            const edit = await engine.editView(
                'user_names',
                'SELECT id, name, length(name) AS name_length FROM users',
                true
            );
            const modification = {
                label: 'Edit View',
                description: 'Edit view user_names',
                modificationType: 'view_edit' as const,
                targetTable: 'user_names',
                viewDefBefore: edit.before,
                viewDefAfter: edit.after
            };

            await engine.undoModification(modification);
            assert.strictEqual((await engine.getViewDefinition('user_names')).selectSql, 'SELECT id, name FROM users');
            assert.strictEqual((await engine.getViewDefinition('user_names')).triggers.length, 1);

            await engine.redoModification(modification);
            assert.strictEqual(
                (await engine.getViewDefinition('user_names')).selectSql,
                'SELECT id, name, length(name) AS name_length FROM users'
            );
            assert.strictEqual((await engine.getViewDefinition('user_names')).triggers.length, 1);
        } finally {
            (engine as WasmDatabaseEngine).shutdown();
        }
    });

    it('rejects view-edit undo and redo when only the installed trigger state changed', async () => {
        const engine = await createEngine();
        try {
            await engine.createView('history_trigger_cas', 'SELECT 1 AS value');
            const edit = await engine.editView(
                'history_trigger_cas',
                'SELECT 2 AS value',
                true
            );
            const modification = {
                description: 'Edit history_trigger_cas',
                modificationType: 'view_edit' as const,
                targetTable: 'history_trigger_cas',
                viewDefBefore: edit.before,
                viewDefAfter: edit.after
            };

            await engine.executeQuery(
                'CREATE TRIGGER history_undo_external ' +
                'INSTEAD OF INSERT ON history_trigger_cas BEGIN SELECT 1; END'
            );
            await assert.rejects(
                engine.undoModification(modification),
                /changed outside this editor/i
            );
            let current = await engine.getViewDefinition('history_trigger_cas');
            assert.strictEqual(current.selectSql, 'SELECT 2 AS value');
            assert.deepStrictEqual(
                current.triggers.map(trigger => trigger.identifier),
                ['history_undo_external']
            );

            await engine.executeQuery('DROP TRIGGER history_undo_external');
            await engine.undoModification(modification);
            await engine.executeQuery(
                'CREATE TRIGGER history_redo_external ' +
                'INSTEAD OF UPDATE ON history_trigger_cas BEGIN SELECT 2; END'
            );
            await assert.rejects(
                engine.redoModification(modification),
                /changed outside this editor/i
            );
            current = await engine.getViewDefinition('history_trigger_cas');
            assert.strictEqual(current.selectSql, 'SELECT 1 AS value');
            assert.deepStrictEqual(
                current.triggers.map(trigger => trigger.identifier),
                ['history_redo_external']
            );
        } finally {
            (engine as WasmDatabaseEngine).shutdown();
        }
    });

    it('rejects view create/drop history replay when the expected absent state changed', async () => {
        const engine = await createEngine();
        try {
            const created = await engine.createView('history_create_cas', 'SELECT 1 AS value');
            const createModification = {
                description: 'Create history_create_cas',
                modificationType: 'view_create' as const,
                targetTable: 'history_create_cas',
                viewDefAfter: created
            };
            await engine.executeQuery(
                'DROP VIEW main.history_create_cas; ' +
                'CREATE VIEW history_create_cas AS SELECT 9 AS value'
            );
            await assert.rejects(
                engine.undoModification(createModification),
                /changed outside this editor/i
            );
            assert.strictEqual(await readScalar(engine, 'SELECT value FROM history_create_cas'), 9);

            await engine.createView('history_drop_cas', 'SELECT 3 AS value');
            const dropped = await engine.dropView('history_drop_cas');
            const dropModification = {
                description: 'Drop history_drop_cas',
                modificationType: 'view_drop' as const,
                targetTable: 'history_drop_cas',
                viewDefBefore: dropped
            };
            await engine.executeQuery('CREATE VIEW history_drop_cas AS SELECT 8 AS value');
            await assert.rejects(
                engine.undoModification(dropModification),
                /changed outside this editor/i
            );
            assert.strictEqual(await readScalar(engine, 'SELECT value FROM history_drop_cas'), 8);
        } finally {
            (engine as WasmDatabaseEngine).shutdown();
        }
    });

    it('rejects a drop whose confirmed trigger snapshot became stale', async () => {
        const engine = await createEngine();
        try {
            await engine.createView('drop_trigger_cas', 'SELECT 1 AS value');
            await engine.executeQuery(
                'CREATE TRIGGER drop_trigger_first ' +
                'INSTEAD OF INSERT ON drop_trigger_cas BEGIN SELECT 1; END'
            );
            const confirmed = await engine.getViewDefinition('drop_trigger_cas');
            await engine.executeQuery(
                'CREATE TRIGGER drop_trigger_second ' +
                'INSTEAD OF UPDATE ON drop_trigger_cas BEGIN SELECT 2; END'
            );

            await assert.rejects(
                engine.dropView(
                    'drop_trigger_cas',
                    confirmed.sql,
                    confirmed.triggers
                ),
                /changed outside this editor/i
            );
            const current = await engine.getViewDefinition('drop_trigger_cas');
            assert.deepStrictEqual(
                current.triggers.map(trigger => trigger.identifier),
                ['drop_trigger_first', 'drop_trigger_second']
            );
        } finally {
            (engine as WasmDatabaseEngine).shutdown();
        }
    });

    it('requires an explicit warning confirmation before an edit can discard triggers', async () => {
        const before = createViewDefinition({
            triggers: [{
                identifier: 'active_users_insert',
                sql: 'CREATE TRIGGER active_users_insert INSTEAD OF INSERT ON active_users BEGIN SELECT 1; END'
            }]
        });
        const editView = mock.fn(async () => ({ before, after: { ...before, triggers: [] } }));
        const getViewDefinition = mock.fn(async () => before);
        const { bridge, recordExternalModification } = createHostBridge({ editView, getViewDefinition });
        mock.method(vscode.l10n, 't', (message: string, ...args: unknown[]) => {
            let localized = message;
            args.forEach((arg, index) => {
                localized = localized.replace(`{${index}}`, String(arg));
            });
            return `localized:${localized}`;
        });
        const warning = mock.method(
            vscode.window,
            'showWarningMessage',
            async (...args: any[]) => args[3]
        );

        const result = await bridge.editView('active_users', 'SELECT id, name FROM users', false);

        assert.deepStrictEqual(result, { cancelled: true });
        assert.strictEqual(warning.mock.callCount(), 1);
        assert.deepStrictEqual(warning.mock.calls[0].arguments, [
            'localized:Editing view "active_users" without preserving triggers will permanently drop: active_users_insert',
            { modal: true },
            { title: 'localized:Edit and Drop Triggers', value: true },
            { title: 'localized:Cancel', value: false, isCloseAffordance: true }
        ]);
        assert.strictEqual(editView.mock.callCount(), 0);
        assert.strictEqual(recordExternalModification.mock.callCount(), 0);
    });

    it('forwards the expected stored definition through the host edit bridge', async () => {
        const before = createViewDefinition();
        const after = createViewDefinition({
            sql: 'CREATE VIEW "active_users" AS SELECT id FROM users',
            selectSql: 'SELECT id FROM users'
        });
        const editView = mock.fn(async () => ({ before, after }));
        const { bridge, recordExternalModification } = createHostBridge({ editView });

        const result = await bridge.editView(
            'active_users',
            after.selectSql,
            true,
            before.sql,
            before.triggers
        );

        assert.deepStrictEqual(editView.mock.calls[0].arguments, [
            'active_users',
            after.selectSql,
            true,
            before.sql,
            before.triggers
        ]);
        assert.deepStrictEqual(result, { before, after });
        assert.strictEqual(recordExternalModification.mock.callCount(), 1);
    });

    it('atomically guards the trigger snapshot accepted by the discard confirmation', async () => {
        const before = createViewDefinition({
            triggers: [{
                identifier: 'active_users_insert',
                sql: 'CREATE TRIGGER active_users_insert INSTEAD OF INSERT ON active_users BEGIN SELECT 1; END'
            }]
        });
        const after = { ...before, triggers: [] };
        const editView = mock.fn(async () => ({ before, after }));
        const getViewDefinition = mock.fn(async () => before);
        const { bridge } = createHostBridge({ editView, getViewDefinition });
        mock.method(vscode.window, 'showWarningMessage', async () => ({
            title: 'Edit and Drop Triggers',
            value: true
        }));

        await bridge.editView('active_users', 'SELECT id FROM users', false, before.sql);

        assert.deepStrictEqual(editView.mock.calls[0].arguments, [
            'active_users',
            'SELECT id FROM users',
            false,
            before.sql,
            before.triggers
        ]);
    });

    it('guards the exact current triggers named by the discard confirmation', async () => {
        const stale = createViewDefinition({
            triggers: [{
                identifier: 'active_users_insert',
                sql: 'CREATE TRIGGER active_users_insert INSTEAD OF INSERT ON active_users BEGIN SELECT 1; END'
            }]
        });
        const current = createViewDefinition({
            triggers: [
                ...stale.triggers,
                {
                    identifier: 'active_users_update',
                    sql: 'CREATE TRIGGER active_users_update INSTEAD OF UPDATE ON active_users BEGIN SELECT 2; END'
                }
            ]
        });
        const editView = mock.fn(async (..._args: unknown[]) => ({
            before: current,
            after: { ...current, triggers: [] }
        }));
        const getViewDefinition = mock.fn(async () => current);
        const { bridge } = createHostBridge({ editView, getViewDefinition });
        mock.method(vscode.window, 'showWarningMessage', async () => ({
            title: 'Edit and Drop Triggers',
            value: true
        }));

        await bridge.editView(
            'active_users',
            'SELECT id FROM users',
            false,
            stale.sql,
            stale.triggers
        );

        assert.deepStrictEqual(editView.mock.calls[0].arguments[4], current.triggers);
    });

    it('drops a view only after modal confirmation and records the reversible definition', async () => {
        const before = createViewDefinition({
            triggers: [
                {
                    identifier: 'active_users_insert',
                    sql: 'CREATE TRIGGER active_users_insert INSTEAD OF INSERT ON active_users BEGIN SELECT 1; END'
                },
                {
                    identifier: 'active_users_update',
                    sql: 'CREATE TRIGGER active_users_update INSTEAD OF UPDATE ON active_users BEGIN SELECT 1; END'
                }
            ]
        });
        const getViewDefinition = mock.fn(async () => before);
        const dropView = mock.fn(async () => before);
        const { bridge, recordExternalModification } = createHostBridge({
            getViewDefinition,
            dropView
        });
        mock.method(vscode.l10n, 't', (message: string, ...args: unknown[]) => {
            let localized = message;
            args.forEach((arg, index) => {
                localized = localized.replace(`{${index}}`, String(arg));
            });
            return `localized:${localized}`;
        });
        const warning = mock.method(
            vscode.window,
            'showWarningMessage',
            async (...args: any[]) => args[2]
        );

        const result = await bridge.dropView('active_users');

        assert.strictEqual(result, undefined);
        assert.strictEqual(warning.mock.callCount(), 1);
        assert.deepStrictEqual(warning.mock.calls[0].arguments, [
            'localized:Drop view "active_users"? This will permanently drop its INSTEAD OF triggers: active_users_insert, active_users_update',
            { modal: true },
            { title: 'localized:Drop View', value: true },
            { title: 'localized:Cancel', value: false, isCloseAffordance: true }
        ]);
        assert.strictEqual(getViewDefinition.mock.callCount(), 1);
        assert.deepStrictEqual(getViewDefinition.mock.calls[0].arguments, ['active_users']);
        assert.strictEqual(dropView.mock.callCount(), 1);
        assert.deepStrictEqual(dropView.mock.calls[0].arguments, [
            'active_users',
            before.sql,
            before.triggers
        ]);
        assert.deepStrictEqual(recordExternalModification.mock.calls[0].arguments[0], {
            label: 'Drop View',
            description: 'Drop view active_users',
            modificationType: 'view_drop',
            targetTable: 'active_users',
            viewDefBefore: before
        });
    });

    it('does not drop a view when confirmation is dismissed', async () => {
        const before = createViewDefinition();
        const getViewDefinition = mock.fn(async () => before);
        const dropView = mock.fn(async () => before);
        const { bridge, recordExternalModification } = createHostBridge({
            getViewDefinition,
            dropView
        });
        mock.method(vscode.window, 'showWarningMessage', async () => undefined);

        const result = await bridge.dropView('active_users');

        assert.deepStrictEqual(result, { cancelled: true });
        assert.strictEqual(getViewDefinition.mock.callCount(), 1);
        assert.strictEqual(dropView.mock.callCount(), 0);
        assert.strictEqual(recordExternalModification.mock.callCount(), 0);
    });

    it('re-confirms a drop when the view trigger snapshot changes during the dialog', async () => {
        const first = createViewDefinition({
            triggers: [{
                identifier: 'active_users_insert',
                sql: 'CREATE TRIGGER active_users_insert INSTEAD OF INSERT ON active_users BEGIN SELECT 1; END'
            }]
        });
        const latest = createViewDefinition({
            sql: 'CREATE VIEW "active_users" AS SELECT id, name, active FROM users',
            selectSql: 'SELECT id, name, active FROM users',
            triggers: [
                ...first.triggers,
                {
                    identifier: 'active_users_update',
                    sql: 'CREATE TRIGGER active_users_update INSTEAD OF UPDATE ON active_users BEGIN SELECT 2; END'
                }
            ]
        });
        let definitionReads = 0;
        const getViewDefinition = mock.fn(async () => (
            definitionReads++ === 0 ? first : latest
        ));
        let dropAttempts = 0;
        const dropView = mock.fn(async () => {
            if (dropAttempts++ === 0) {
                throw new Error(
                    'The view changed outside this editor. Reload before saving; the view was not modified.'
                );
            }
            return latest;
        });
        const { bridge, recordExternalModification } = createHostBridge({
            getViewDefinition,
            dropView
        });
        mock.method(vscode.l10n, 't', (message: string, ...args: unknown[]) => {
            let localized = message;
            args.forEach((arg, index) => {
                localized = localized.replace(`{${index}}`, String(arg));
            });
            return localized;
        });
        const warning = mock.method(
            vscode.window,
            'showWarningMessage',
            async (...args: any[]) => args[2]
        );

        await bridge.dropView('active_users');

        assert.strictEqual(warning.mock.callCount(), 2);
        assert.match(String(warning.mock.calls[0].arguments[0]), /active_users_insert/);
        assert.doesNotMatch(String(warning.mock.calls[0].arguments[0]), /active_users_update/);
        assert.match(String(warning.mock.calls[1].arguments[0]), /active_users_insert/);
        assert.match(String(warning.mock.calls[1].arguments[0]), /active_users_update/);
        assert.deepStrictEqual(dropView.mock.calls.map(call => call.arguments), [
            ['active_users', first.sql, first.triggers],
            ['active_users', latest.sql, latest.triggers]
        ]);
        assert.strictEqual(recordExternalModification.mock.callCount(), 1);
        assert.strictEqual(
            recordExternalModification.mock.calls[0].arguments[0].viewDefBefore,
            latest
        );
    });

    it('rejects every writable view transition that would break a valid dependent view', async () => {
        const engine = await createEngine();
        try {
            await engine.executeQuery(
                'CREATE TABLE dependency_source_rows (id INTEGER, label TEXT); ' +
                'INSERT INTO dependency_source_rows VALUES (1, \'kept\'); ' +
                'CREATE VIEW dependency_source AS ' +
                'SELECT id, label FROM dependency_source_rows; ' +
                'CREATE VIEW dependency_consumer AS SELECT id FROM dependency_source'
            );

            const assertOriginalSchema = async () => {
                assert.strictEqual(
                    (await engine.getViewDefinition('dependency_source')).selectSql,
                    'SELECT id, label FROM dependency_source_rows'
                );
                assert.strictEqual(
                    await readScalar(engine, 'SELECT id FROM dependency_consumer'),
                    1
                );
            };

            await assert.rejects(
                engine.validateViewDefinition(
                    'dependency_source',
                    'SELECT label FROM dependency_source_rows'
                ),
                /would break existing view.*dependency_consumer/is
            );
            await assertOriginalSchema();

            await assert.rejects(
                engine.previewViewDefinition(
                    'dependency_source',
                    'SELECT label FROM dependency_source_rows',
                    10
                ),
                /would break existing view.*dependency_consumer/is
            );
            await assertOriginalSchema();

            await assert.rejects(
                engine.editView(
                    'dependency_source',
                    'SELECT label FROM dependency_source_rows'
                ),
                /would break existing view.*dependency_consumer/is
            );
            await assertOriginalSchema();

            await assert.rejects(
                engine.dropView('dependency_source'),
                /would break existing view.*dependency_consumer/is
            );
            await assertOriginalSchema();
        } finally {
            (engine as WasmDatabaseEngine).shutdown();
        }
    });

    it('rejects creating a main view that would shadow and break a TEMP dependency', async () => {
        const engine = await createEngine();
        try {
            await engine.executeQuery(
                "ATTACH ':memory:' AS aux; " +
                'CREATE TABLE aux.created_view_shadow (value TEXT); ' +
                "INSERT INTO aux.created_view_shadow VALUES ('aux'); " +
                'CREATE TEMP VIEW created_view_shadow_consumer AS ' +
                'SELECT value FROM created_view_shadow'
            );

            await assert.rejects(
                engine.createView('created_view_shadow', "SELECT 'main' AS other"),
                /would break existing view.*created_view_shadow_consumer/is
            );
            assert.strictEqual(
                await readScalar(engine, 'SELECT value FROM temp.created_view_shadow_consumer'),
                'aux'
            );
            assert.deepStrictEqual(
                (await engine.executeQuery(
                    "SELECT name FROM main.sqlite_schema WHERE type = 'view' " +
                    "AND name = 'created_view_shadow'"
                ))[0].rows,
                []
            );
        } finally {
            (engine as WasmDatabaseEngine).shutdown();
        }
    });

    it('rejects a view transition that would break a valid reverse trigger body', async () => {
        const engine = await createEngine();
        try {
            await engine.executeQuery(
                'CREATE TABLE reverse_trigger_rows (id INTEGER, label TEXT); ' +
                'INSERT INTO reverse_trigger_rows VALUES (7, \'kept\'); ' +
                'CREATE VIEW reverse_insert_source AS ' +
                'SELECT id, label FROM reverse_trigger_rows; ' +
                'CREATE VIEW reverse_update_source AS ' +
                'SELECT id, label FROM reverse_trigger_rows; ' +
                'CREATE VIEW reverse_delete_source AS ' +
                'SELECT id, label FROM reverse_trigger_rows; ' +
                'CREATE TABLE reverse_insert_events (event_id INTEGER); ' +
                'CREATE TABLE reverse_update_events (event_id INTEGER); ' +
                'INSERT INTO reverse_update_events VALUES (1); ' +
                'CREATE TABLE reverse_delete_events (event_id INTEGER); ' +
                'INSERT INTO reverse_delete_events VALUES (1); ' +
                'CREATE TABLE reverse_trigger_log (seen_id INTEGER); ' +
                'CREATE TRIGGER reverse_insert_probe AFTER INSERT ON reverse_insert_events ' +
                'BEGIN INSERT INTO reverse_trigger_log SELECT id FROM reverse_insert_source; END; ' +
                'CREATE TRIGGER reverse_update_probe AFTER UPDATE OF event_id ON reverse_update_events ' +
                'BEGIN INSERT INTO reverse_trigger_log SELECT id FROM reverse_update_source; END; ' +
                'CREATE TRIGGER reverse_delete_probe AFTER DELETE ON reverse_delete_events ' +
                'BEGIN INSERT INTO reverse_trigger_log SELECT id FROM reverse_delete_source; END'
            );

            for (const [source, trigger] of [
                ['reverse_insert_source', 'reverse_insert_probe'],
                ['reverse_update_source', 'reverse_update_probe'],
                ['reverse_delete_source', 'reverse_delete_probe']
            ] as const) {
                await assert.rejects(
                    engine.editView(source, 'SELECT label FROM reverse_trigger_rows'),
                    new RegExp(`would break existing trigger.*${trigger}`, 'is')
                );
            }
            await assert.rejects(
                engine.validateViewDefinition(
                    'reverse_insert_source',
                    'SELECT label FROM reverse_trigger_rows'
                ),
                /would break existing trigger.*reverse_insert_probe/is
            );
            await assert.rejects(
                engine.previewViewDefinition(
                    'reverse_insert_source',
                    'SELECT label FROM reverse_trigger_rows',
                    10
                ),
                /would break existing trigger.*reverse_insert_probe/is
            );
            await assert.rejects(
                engine.dropView('reverse_insert_source'),
                /would break existing trigger.*reverse_insert_probe/is
            );

            await engine.executeQuery(
                'INSERT INTO reverse_insert_events VALUES (1); ' +
                'UPDATE reverse_update_events SET event_id = 2; ' +
                'DELETE FROM reverse_delete_events'
            );
            assert.strictEqual(
                await readScalar(engine, 'SELECT count(*) FROM reverse_trigger_log WHERE seen_id = 7'),
                3
            );
        } finally {
            (engine as WasmDatabaseEngine).shutdown();
        }
    });

    it('keeps dependency probes distinct when trigger identity tuples contain colons', async () => {
        const engine = await createEngine();
        try {
            await engine.executeQuery(
                'CREATE TABLE dependency_key_rows (id INTEGER, label TEXT); ' +
                "INSERT INTO dependency_key_rows VALUES (7, 'kept'); " +
                'CREATE VIEW dependency_key_source AS ' +
                'SELECT id, label FROM dependency_key_rows; ' +
                'CREATE TABLE "b:main:c" (event_id INTEGER); ' +
                'CREATE TABLE c (event_id INTEGER); ' +
                'CREATE TABLE dependency_key_log (value TEXT); ' +
                'CREATE TRIGGER a AFTER INSERT ON "b:main:c" BEGIN ' +
                'INSERT INTO dependency_key_log SELECT label FROM dependency_key_source; END; ' +
                'CREATE TRIGGER "a:main:b" AFTER INSERT ON c BEGIN ' +
                "INSERT INTO dependency_key_log VALUES ('safe'); END"
            );

            await assert.rejects(
                engine.editView(
                    'dependency_key_source',
                    'SELECT id FROM dependency_key_rows'
                ),
                /would break existing trigger.*main\.a/is
            );
            assert.strictEqual(
                (await engine.getViewDefinition('dependency_key_source')).selectSql,
                'SELECT id, label FROM dependency_key_rows'
            );
        } finally {
            (engine as WasmDatabaseEngine).shutdown();
        }
    });

    it('rejects adding a column that activates a newly broken UPDATE OF trigger', async () => {
        const engine = await createEngine();
        try {
            await engine.executeQuery(
                'CREATE TABLE dormant_trigger_rows (id INTEGER, label TEXT); ' +
                'CREATE VIEW dormant_trigger_source AS ' +
                'SELECT id, label FROM dormant_trigger_rows; ' +
                'CREATE TABLE dormant_trigger_events (event_id INTEGER); ' +
                'CREATE TABLE dormant_trigger_log (value TEXT); ' +
                'CREATE TRIGGER dormant_update AFTER UPDATE OF activated ' +
                'ON dormant_trigger_events BEGIN ' +
                'INSERT INTO dormant_trigger_log SELECT label FROM dormant_trigger_source; END'
            );

            await engine.editView(
                'dormant_trigger_source',
                'SELECT id FROM dormant_trigger_rows'
            );
            await assert.rejects(
                engine.addColumn('dormant_trigger_events', 'activated', 'INTEGER'),
                /would break existing trigger.*dormant_update/is
            );
            assert.deepStrictEqual(
                (await engine.getTableInfo('dormant_trigger_events'))
                    .map(column => column.identifier),
                ['event_id']
            );
            assert.strictEqual(
                (await engine.getViewDefinition('dormant_trigger_source')).selectSql,
                'SELECT id FROM dormant_trigger_rows'
            );
        } finally {
            (engine as WasmDatabaseEngine).shutdown();
        }
    });

    it('rejects a view edit that activates a newly broken UPDATE OF trigger', async () => {
        const engine = await createEngine();
        try {
            await engine.executeQuery(
                'CREATE TABLE dormant_view_rows (id INTEGER, label TEXT); ' +
                'CREATE VIEW dormant_view_source AS ' +
                'SELECT id, label FROM dormant_view_rows; ' +
                'CREATE TABLE dormant_view_event_rows (event_id INTEGER); ' +
                'CREATE VIEW dormant_view_events AS ' +
                'SELECT event_id FROM dormant_view_event_rows; ' +
                'CREATE TABLE dormant_view_log (value TEXT); ' +
                'CREATE TRIGGER dormant_view_update INSTEAD OF UPDATE OF activated ' +
                'ON dormant_view_events BEGIN ' +
                'INSERT INTO dormant_view_log SELECT label FROM dormant_view_source; END'
            );

            await engine.editView(
                'dormant_view_source',
                'SELECT id FROM dormant_view_rows'
            );
            await assert.rejects(
                engine.editView(
                    'dormant_view_events',
                    'SELECT event_id, event_id AS activated FROM dormant_view_event_rows'
                ),
                /would break existing trigger.*dormant_view_update/is
            );
            assert.strictEqual(
                (await engine.getViewDefinition('dormant_view_events')).selectSql,
                'SELECT event_id FROM dormant_view_event_rows'
            );
        } finally {
            (engine as WasmDatabaseEngine).shutdown();
        }
    });

    it('guards both undo and redo view history against newer reverse dependencies', async () => {
        const engine = await createEngine();
        try {
            await engine.executeQuery(
                'CREATE TABLE history_dependency_rows (id INTEGER, label TEXT); ' +
                'INSERT INTO history_dependency_rows VALUES (1, \'kept\')'
            );

            const undoBefore = await engine.createView(
                'history_undo_source',
                'SELECT id FROM history_dependency_rows'
            );
            const undoEdit = await engine.editView(
                'history_undo_source',
                'SELECT id, label FROM history_dependency_rows'
            );
            const undoModification = {
                description: 'Edit history_undo_source',
                modificationType: 'view_edit' as const,
                targetTable: 'history_undo_source',
                viewDefBefore: undoBefore,
                viewDefAfter: undoEdit.after
            };
            await engine.executeQuery(
                'CREATE VIEW history_undo_consumer AS SELECT label FROM history_undo_source'
            );
            await assert.rejects(
                engine.undoModification(undoModification),
                /would break existing view.*history_undo_consumer/is
            );
            assert.strictEqual(
                await readScalar(engine, 'SELECT label FROM history_undo_consumer'),
                'kept'
            );

            const redoBefore = await engine.createView(
                'history_redo_source',
                'SELECT id, label FROM history_dependency_rows'
            );
            const redoEdit = await engine.editView(
                'history_redo_source',
                'SELECT id FROM history_dependency_rows'
            );
            const redoModification = {
                description: 'Edit history_redo_source',
                modificationType: 'view_edit' as const,
                targetTable: 'history_redo_source',
                viewDefBefore: redoBefore,
                viewDefAfter: redoEdit.after
            };
            await engine.undoModification(redoModification);
            await engine.executeQuery(
                'CREATE VIEW history_redo_consumer AS SELECT label FROM history_redo_source'
            );
            await assert.rejects(
                engine.redoModification(redoModification),
                /would break existing view.*history_redo_consumer/is
            );
            assert.strictEqual(
                await readScalar(engine, 'SELECT label FROM history_redo_consumer'),
                'kept'
            );
        } finally {
            (engine as WasmDatabaseEngine).shutdown();
        }
    });

    it('allows a safe view edit when an unrelated schema object was already broken', async () => {
        const engine = await createEngine();
        try {
            await engine.executeQuery(
                'CREATE VIEW already_broken_view AS SELECT missing FROM missing_table; ' +
                'CREATE TABLE already_broken_trigger_events (id INTEGER); ' +
                'CREATE TRIGGER already_broken_trigger ' +
                'AFTER INSERT ON already_broken_trigger_events BEGIN ' +
                'INSERT INTO missing_trigger_sink VALUES (NEW.id); END; ' +
                'CREATE TABLE unaffected_source_rows (id INTEGER); ' +
                'INSERT INTO unaffected_source_rows VALUES (3); ' +
                'CREATE VIEW unaffected_source AS SELECT id FROM unaffected_source_rows'
            );

            await engine.validateViewDefinition(
                'unaffected_source',
                'SELECT id, id + 1 AS next_id FROM unaffected_source_rows'
            );
            const edit = await engine.editView(
                'unaffected_source',
                'SELECT id, id + 1 AS next_id FROM unaffected_source_rows'
            );

            assert.strictEqual(edit.after.selectSql, 'SELECT id, id + 1 AS next_id FROM unaffected_source_rows');
            assert.strictEqual(
                await readScalar(engine, 'SELECT next_id FROM unaffected_source'),
                4
            );
            await assert.rejects(
                engine.executeQuery('SELECT * FROM already_broken_view'),
                /no such table|no such column/i
            );
        } finally {
            (engine as WasmDatabaseEngine).shutdown();
        }
    });

    it('fails closed before replacing a view when the schema probe bound is exceeded', async () => {
        const engine = await createEngine();
        try {
            const fillerViews = Array.from(
                { length: MAX_SCHEMA_DEPENDENCY_PROBES },
                (_, index) => `CREATE VIEW bounded_filler_${index} AS SELECT ${index} AS value`
            );
            await engine.executeQuery(
                'CREATE VIEW bounded_dependency_source AS SELECT 1 AS value; ' +
                fillerViews.join('; ')
            );

            await assert.rejects(
                engine.validateViewDefinition(
                    'bounded_dependency_source',
                    'SELECT 2 AS value'
                ),
                /fail-closed limit is 1024/i
            );
            assert.strictEqual(
                await readScalar(engine, 'SELECT value FROM bounded_dependency_source'),
                1
            );
        } finally {
            (engine as WasmDatabaseEngine).shutdown();
        }
    });
});
