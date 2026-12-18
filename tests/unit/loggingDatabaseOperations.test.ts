import './vscode_mock_setup';
import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert';
import * as vsc from 'vscode';
import { LoggingDatabaseOperations } from '../../src/loggingDatabaseOperations';
import type { DatabaseOperations, CellValue, QueryResultSet, ModificationEntry, CellUpdate, TableQueryOptions, TableCountOptions, SchemaSnapshot, ColumnMetadata, ColumnDefinition, CellReadTarget, CellMetadata, CellReadSession, CellReadChunk, ColumnDropTableState, RecordId, DeletedRow } from '../../src/core/types';

class MockDatabaseOperations implements DatabaseOperations {
    async executeReadQuery(): Promise<QueryResultSet> { return { headers: [], rows: [] }; }
    engineKind = Promise.resolve('wasm' as const);
    async executeQuery(sql: string, params?: CellValue[]): Promise<QueryResultSet[]> { return []; }
    async getCellMetadata(_target: CellReadTarget): Promise<CellMetadata> {
        return { storageClass: 'blob', byteLength: 4 };
    }
    async openCellReadSession(_target: CellReadTarget): Promise<CellReadSession> {
        return {
            sessionId: 'mock-session',
            metadata: { storageClass: 'blob', byteLength: 4 },
            expiresAt: Date.now() + 1000
        };
    }
    async readCellChunk(
        _sessionId: string,
        byteOffset: number,
        _maxBytes: number
    ): Promise<CellReadChunk> {
        return { byteOffset, bytes: new Uint8Array(), done: true };
    }
    async closeCellReadSession(_sessionId: string): Promise<void> {}
    async serializeDatabase(): Promise<Uint8Array> { return new Uint8Array(); }
    async applyModifications(mods: ModificationEntry[], signal?: AbortSignal): Promise<void> {}
    async undoModification(mod: ModificationEntry): Promise<void> {}
    async redoModification(mod: ModificationEntry): Promise<void> {}
    async flushChanges(signal?: AbortSignal): Promise<void> {}
    async discardModifications(mods: ModificationEntry[], signal?: AbortSignal): Promise<void> {}
    async updateCell(table: string, rowId: RecordId, column: string, value: CellValue, patch?: string): Promise<void> {}
    async replaceOversizedCell(): Promise<void> {}
    async insertRow(table: string, data: Record<string, CellValue>): Promise<number> { return 1; }
    async insertRowBatch(table: string, rows: Record<string, CellValue>[]): Promise<void> {}
    async deleteRows(table: string, rowIds: RecordId[]) { return []; }
    async deleteColumns(
        table: string,
        columns: string[],
        dropDependentIndexes?: string[]
    ): Promise<ColumnDropTableState> {
        return {
            tableSql: `CREATE TABLE ${table} (id INTEGER PRIMARY KEY)`,
            columns: ['id'],
            identity: { kind: 'rowid' },
            schemaObjects: []
        };
    }
    async findDependentIndexes(table: string, columns: string[]): Promise<string[]> { return []; }
    async createTable(
        table: string,
        columns: ColumnDefinition[]
    ): Promise<ColumnDropTableState> {
        return {
            tableSql: `CREATE TABLE ${table} (id INTEGER PRIMARY KEY)`,
            columns: ['id'],
            identity: { kind: 'rowid' },
            schemaObjects: []
        };
    }
    async getViewDefinition(view: string) { return { identifier: view, sql: `CREATE VIEW ${view} AS SELECT 1`, selectSql: 'SELECT 1', triggers: [] }; }
    async validateViewDefinition(view: string, selectSql: string): Promise<void> {}
    async previewViewDefinition(view: string, selectSql: string, limit?: number): Promise<QueryResultSet> { return { headers: [], rows: [] }; }
    async createView(view: string, selectSql: string) { return { identifier: view, sql: `CREATE VIEW ${view} AS SELECT 1`, selectSql: 'SELECT 1', triggers: [] }; }
    async editView(view: string, selectSql: string) {
        const definition = { identifier: view, sql: `CREATE VIEW ${view} AS SELECT 1`, selectSql: 'SELECT 1', triggers: [] };
        return { before: definition, after: definition };
    }
    async dropView(view: string) { return this.getViewDefinition(view); }
    async updateCellBatch(table: string, updates: CellUpdate[]) { return []; }
    async addColumn(
        table: string,
        column: string,
        type: string,
        defaultValue?: string
    ): Promise<ColumnDropTableState> {
        return {
            tableSql: `CREATE TABLE ${table} (id INTEGER PRIMARY KEY, ${column} ${type})`,
            columns: ['id', column],
            identity: { kind: 'rowid' },
            schemaObjects: []
        };
    }
    async fetchTableData(table: string, options: TableQueryOptions): Promise<QueryResultSet> { return { headers: [], rows: [] }; }
    async fetchTableCount(table: string, options: TableCountOptions) { return { count: 0, isExact: true }; }
    async fetchSchema(): Promise<SchemaSnapshot> { return { tables: [], views: [], indexes: [] }; }
    async getTableInfo(table: string): Promise<ColumnMetadata[]> { return []; }
    async getPragmas(): Promise<Record<string, CellValue>> { return {}; }
    async setPragma(pragma: string, value: CellValue): Promise<void> {}
    async ping(): Promise<boolean> { return true; }
    async writeToFile(path: string): Promise<void> {}
}

class MockOutputChannel implements vsc.OutputChannel {
    name = 'Mock Output';
    lines: string[] = [];
    append(value: string): void {}
    appendLine(value: string): void {
        this.lines.push(value);
    }
    replace(value: string): void {}
    clear(): void { this.lines = []; }
    show(preserveFocus?: boolean): void;
    show(column?: any, preserveFocus?: boolean): void;
    show(_columnOrPreserveFocus?: any, _preserveFocus?: boolean): void {}
    hide(): void {}
    dispose(): void {}
}

describe('LoggingDatabaseOperations', () => {
    let mockDb: MockDatabaseOperations;
    let mockChannel: MockOutputChannel;
    let logger: LoggingDatabaseOperations;

    beforeEach(() => {
        mockDb = new MockDatabaseOperations();
        mockChannel = new MockOutputChannel();
        logger = new LoggingDatabaseOperations(mockDb, 'test.db', mockChannel);
    });

    // sanitizeValue still formats the values the wrapper logs on purpose, such
    // as a PRAGMA setting.
    describe('sanitizeValue', () => {
        it('should sanitize null', async () => {
            await logger.setPragma('p', null);
            assert.ok(mockChannel.lines[0].includes('PRAGMA p = null'));
        });

        it('should sanitize undefined', async () => {
            await logger.setPragma('p', undefined as any);
            assert.ok(mockChannel.lines[0].includes('PRAGMA p = undefined'));
        });

        it('should sanitize normal string', async () => {
            await logger.setPragma('p', 'hello');
            assert.ok(mockChannel.lines[0].includes('PRAGMA p = "hello"'));
        });

        it('should truncate long string (> 100 chars)', async () => {
            const longStr = 'a'.repeat(150);
            await logger.setPragma('p', longStr);
            // Since it's > 32 chars of 'a', it will be replaced by [REDACTED_HEX]
            assert.ok(mockChannel.lines[0].includes(`PRAGMA p = "[REDACTED_HEX]...[TRUNCATED]"`));
        });

        it('should truncate long non-hex string (> 100 chars)', async () => {
            const longStr = 'z'.repeat(150);
            await logger.setPragma('p', longStr);
            const expectedStr = 'z'.repeat(100);
            assert.ok(mockChannel.lines[0].includes(`PRAGMA p = "${expectedStr}...[TRUNCATED]"`));
        });

        it('should sanitize Uint8Array as BLOB', async () => {
            const blob = new Uint8Array([1, 2, 3]);
            await logger.setPragma('p', blob);
            assert.ok(mockChannel.lines[0].includes('PRAGMA p = [BLOB 3 bytes]'));
        });

        it('should sanitize object with buffer property as BLOB', async () => {
            const bufferObj = { buffer: new ArrayBuffer(4), byteLength: 4 };
            await logger.setPragma('p', bufferObj as any);
            assert.ok(mockChannel.lines[0].includes('PRAGMA p = [BLOB 4 bytes]'));
        });

        it('should sanitize standard objects to JSON', async () => {
            await logger.setPragma('p', { foo: 'bar' } as any);
            assert.ok(mockChannel.lines[0].includes('PRAGMA p = {"foo":"bar"}...'));
        });

        it('should fallback to [Object] for circular objects', async () => {
            const circular: any = {};
            circular.self = circular;
            await logger.setPragma('p', circular);
            assert.ok(mockChannel.lines[0].includes('PRAGMA p = [Object]'));
        });

        it('should fallback to [Object] when JSON.stringify throws', async () => {
            const thrower = {
                toJSON() { throw new Error('Stringify error'); }
            };
            await logger.setPragma('p', thrower as any);
            assert.ok(mockChannel.lines[0].includes('PRAGMA p = [Object]'));
        });

        it('should pass through numbers', async () => {
            await logger.setPragma('p', 123.45);
            assert.ok(mockChannel.lines[0].includes('PRAGMA p = 123.45'));
        });

        it('should pass through booleans', async () => {
            await logger.setPragma('p', true as any);
            await logger.setPragma('q', false as any);
            assert.ok(mockChannel.lines[0].includes('PRAGMA p = true'));
            assert.ok(mockChannel.lines[1].includes('PRAGMA q = false'));
        });
    });

    describe('bound value logging', () => {
        it('logs the number of bound values, not the values', async () => {
            await logger.executeQuery('SELECT * FROM t WHERE a = ? AND b = ?', ['plain-bound-secret', 'other-bound-secret']);
            await logger.executeQuery('SELECT * FROM t WHERE a = ?', ['plain-bound-secret']);
            await logger.executeQuery('SELECT 1', []);

            assert.match(mockChannel.lines[0], /SELECT \* FROM t WHERE a = \? AND b = \? -- 2 bound values$/);
            assert.match(mockChannel.lines[1], /SELECT \* FROM t WHERE a = \? -- 1 bound value$/);
            assert.match(mockChannel.lines[2], /SELECT 1$/);
            for (const line of mockChannel.lines) {
                assert.doesNotMatch(line, /bound-secret/);
            }
        });

        it('leaves column and global filter text out of page and count logging', async () => {
            const options = {
                columns: ['name', 'note'],
                filters: [{ column: 'name', value: 'plain-column-needle' }],
                globalFilter: 'plain-global-needle',
                limit: 10,
                offset: 0
            };

            await logger.fetchTableData('people', options);
            await logger.fetchTableCount('people', options);

            assert.strictEqual(mockChannel.lines.length, 2);
            for (const line of mockChannel.lines) {
                assert.match(line, /LIKE \? ESCAPE/);
                // One column filter plus the global filter over two columns.
                assert.match(line, / -- 3 bound values/);
                assert.doesNotMatch(line, /needle/);
            }
        });

        it('logs a new row with one placeholder per column', async () => {
            const data: Record<string, CellValue> = { name: 'plain-name-value', password: 'plain-insert-secret' };
            const delegated: Record<string, CellValue>[] = [];
            mockDb.insertRow = async (_table, actual) => {
                delegated.push(actual);
                return 1;
            };
            (mockDb as DatabaseOperations).insertRowWithHistory = async (_table, actual) => {
                delegated.push(actual);
                return {} as DeletedRow;
            };

            await logger.insertRow('users', data);
            await logger.insertRowWithHistory('users', data);

            assert.deepStrictEqual(delegated, [data, data], 'logging must not alter the inserted values');
            assert.strictEqual(mockChannel.lines.length, 2);
            for (const line of mockChannel.lines) {
                assert.match(line, /INSERT INTO "users" \("name", "password"\) VALUES \(\?, \?\)$/);
                assert.doesNotMatch(line, /plain-/);
            }
        });

        it('logs a cell update without its value or merge patch', async () => {
            await logger.updateCell('users', 7, 'password', 'plain-update-secret');
            await logger.updateCell('users', 7, 'profile', null, '{"token":"plain-patch-secret"}');

            assert.match(mockChannel.lines[0], /UPDATE "users" SET "password" = \? WHERE identity = 7$/);
            assert.match(mockChannel.lines[1], /SET "profile" = json_patch\("profile", \?\) WHERE identity = 7$/);
            for (const line of mockChannel.lines) {
                assert.doesNotMatch(line, /plain-(update|patch)-secret/);
            }
        });
    });

    describe('PII/Secret Masking', () => {
        it('should mask email addresses', async () => {
            await logger.executeQuery("SELECT 'user@example.com'");
            assert.ok(mockChannel.lines[0].includes('***@***.***'));
            assert.ok(!mockChannel.lines[0].includes('user@example.com'));
        });

        it('should mask phone numbers', async () => {
            await logger.executeQuery("SELECT '+1-234-567-8901'");
            assert.ok(mockChannel.lines[0].includes('***-***-****'));
            assert.ok(!mockChannel.lines[0].includes('+1-234-567-8901'));
        });

        it('should mask API keys', async () => {
            await logger.executeQuery("SELECT 'sk_live_abcdefghijklmnopqr'");
            assert.ok(mockChannel.lines[0].includes('sk_live_[REDACTED]'));
            assert.ok(!mockChannel.lines[0].includes('abcdefghijklmnopqr'));
        });

        it('should mask long hex strings', async () => {
            await logger.executeQuery("SELECT 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4'");
            assert.ok(mockChannel.lines[0].includes('[REDACTED_HEX]'));
        });

        it('should mask credit card numbers', async () => {
            await logger.executeQuery("SELECT '1234-5678-9012-3456'");
            assert.ok(mockChannel.lines[0].includes('****-****-****-****'));
        });

        it('should mask SSN patterns', async () => {
            await logger.executeQuery("SELECT '123-45-6789'");
            assert.ok(mockChannel.lines[0].includes('***-**-****'));
        });
    });

    describe('view definition logging', () => {
        it('logs a sanitized and masked CREATE VIEW definition', async () => {
            const selectSql = `SELECT 'user@example.com' AS email, '${'z'.repeat(120)}' AS padding`;

            await logger.createView('customer view', selectSql);

            const line = mockChannel.lines[0];
            assert.match(line, /CREATE VIEW "customer view" AS/);
            assert.ok(line.includes('***@***.***'));
            assert.ok(line.includes('...[TRUNCATED]'));
            assert.ok(!line.includes('user@example.com'));
            assert.ok(!line.includes('[definition]'));
        });

        it('logs a sanitized and masked replacement definition', async () => {
            const selectSql = `SELECT 'user@example.com' AS email, '${'z'.repeat(120)}' AS padding`;

            await logger.editView('customer view', selectSql, false);

            const line = mockChannel.lines[0];
            assert.match(line, /Replacing view "customer view" with/);
            assert.ok(line.includes('***@***.***'));
            assert.ok(line.includes('...[TRUNCATED]'));
            assert.ok(line.includes('(preserve triggers: false)'));
            assert.ok(!line.includes('user@example.com'));
        });
    });

    describe('row identity logging', () => {
        it('logs an oversized primary-key identity by its length only', async () => {
            const tail = 'TAIL-SENSITIVE-PRIMARY-KEY';
            const rowId = `pk:%5B%22customer-preview%22%2C%22${'x'.repeat(1024 * 1024)}${tail}%22%5D`;
            let delegatedRowId: RecordId | undefined;
            mockDb.updateCell = async (_table, actualRowId) => {
                delegatedRowId = actualRowId;
            };

            await logger.updateCell('accounts', rowId, 'value', 'after');

            assert.strictEqual(delegatedRowId, rowId, 'logging must not alter the backend identity');
            const line = mockChannel.lines[0];
            assert.ok(line.length < 512, `identity log grew to ${line.length} characters`);
            assert.match(line, new RegExp(`WHERE identity = \\[identity length=${rowId.length}\\]$`));
            assert.doesNotMatch(line, /customer-preview/);
            assert.doesNotMatch(line, /sha256=/);
            assert.doesNotMatch(line, new RegExp(tail));
        });

        it('logs a short primary-key identity by its length only', async () => {
            const rowId = `pk:${encodeURIComponent(JSON.stringify({ v: 1, c: [['email', 'someone@example.invalid']] }))}`;
            const delegated: RecordId[] = [];
            mockDb.updateCell = async (_table, actualRowId) => {
                delegated.push(actualRowId);
            };
            mockDb.deleteRows = async (_table, actualRowIds) => {
                delegated.push(...actualRowIds);
                return [];
            };

            await logger.updateCell('accounts', rowId, 'value', 'after');
            await logger.deleteRows('accounts', [rowId, 3]);

            assert.deepStrictEqual(delegated, [rowId, rowId, 3], 'logging must not alter the backend identities');
            assert.match(mockChannel.lines[0], new RegExp(`WHERE identity = \\[identity length=${rowId.length}\\]$`));
            assert.ok(
                mockChannel.lines[1].includes(`identity IN ([identity length=${rowId.length}], 3) -- 2 identities`),
                mockChannel.lines[1]
            );
            for (const line of mockChannel.lines) {
                assert.doesNotMatch(line, /someone|example|%40/);
            }
        });

        it('bounds delete logging across many oversized opaque identities', async () => {
            const rowIds = Array.from({ length: 24 }, (_, index) => (
                `pk:%5B%22row-${index}%22%2C%22${'z'.repeat(128 * 1024)}DELETE-TAIL-${index}%22%5D`
            ));
            let delegated: RecordId[] | undefined;
            mockDb.deleteRows = async (_table, actualRowIds) => {
                delegated = actualRowIds;
                return [];
            };

            await logger.deleteRows('accounts', rowIds);

            assert.strictEqual(delegated, rowIds);
            const line = mockChannel.lines[0];
            assert.ok(line.length < 2048, `delete log grew to ${line.length} characters`);
            assert.match(line, /24 identities/);
            assert.match(line, /showing 8/);
            assert.doesNotMatch(line, /DELETE-TAIL-/);
        });
    });

    describe('delegation', () => {
        it('invokes the wrapped implementation with its own receiver', async () => {
            // MockDatabaseOperations.dropView calls this.getViewDefinition, so
            // it throws if the delegate is called without the wrapped receiver.
            const result = await logger.dropView('customers');
            assert.strictEqual(result.identifier, 'customers');
        });

        it('forwards paged-save cancellation without cloning the signal', async () => {
            const signal = new AbortController().signal;
            let delegatedSignal: AbortSignal | undefined;
            mockDb.writeToFile = async (_path: string, received?: AbortSignal) => {
                delegatedSignal = received;
            };

            await logger.writeToFile('/test/paged.db', signal);

            assert.strictEqual(delegatedSignal, signal);
        });
    });
});
