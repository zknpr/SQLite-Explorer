import './vscode_mock_setup';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as vscode from 'vscode';
import { createDatabaseEngine, WasmDatabaseEngine } from '../../src/core/sqlite-db';
import { HostBridge } from '../../src/hostBridge';
import { ModificationTracker } from '../../src/core/undo-history';
import { reconcileRestoredDatabase } from '../../src/core/restore-reconciler';
import type { DatabaseOperations, LabeledModification } from '../../src/core/types';

// A hot-exit restore on WebAssembly replays each unsaved edit with foreign
// keys as the edit was made: a backup records the session's setting, and each
// edit made with them off is marked. A backup without the setting was written
// when WebAssembly did not enforce them, and replays every edit with them off.

const SCHEMA = 'CREATE TABLE par (id INTEGER PRIMARY KEY, code TEXT UNIQUE); ' +
    'CREATE TABLE kid (id INTEGER PRIMARY KEY, code TEXT REFERENCES par(code) ON UPDATE CASCADE); ' +
    "INSERT INTO par VALUES (1, 'a'), (2, 'b'); INSERT INTO kid VALUES (10, 'a');";

async function engine(image?: Uint8Array): Promise<WasmDatabaseEngine> {
    return (await createDatabaseEngine({ content: image ?? null, maxSize: 0, readOnlyMode: false })).operations as WasmDatabaseEngine;
}

/** The session: edits through the host bridge, marked as the document marks them. */
function session(ops: DatabaseOperations) {
    const tracker = new ModificationTracker<LabeledModification>(100);
    let foreignKeysOff = false;
    const document = {
        uri: vscode.Uri.file('/fixture/fixture.db'), isConnected: true, fileParts: { filename: 'fixture.db' },
        isReadOnlyMode: false, connectionGeneration: 1, databaseOperations: ops, undoMemoryLimitBytes: 1 << 26,
        recordExternalModification: (modification: LabeledModification) => {
            if (foreignKeysOff) modification.foreignKeysOff = true;
            tracker.record(modification);
        },
        noteForeignKeys: (enforced: boolean) => { foreignKeysOff = !enforced; }
    };
    const bridge = new HostBridge({ webviews: new Map(), context: {}, isReadOnly: false } as never, document as never);
    return { bridge, tracker, sessionValue: () => (foreignKeysOff ? 0 : 1) as 0 | 1 };
}

async function rows(ops: DatabaseOperations, table: string) {
    return (await ops.executeQuery(`SELECT * FROM ${table} ORDER BY id`))[0]?.rows ?? [];
}

async function foreignKeys(ops: DatabaseOperations): Promise<number> {
    return Number((await ops.executeQuery('PRAGMA foreign_keys'))[0]?.rows[0]?.[0]);
}

/** Restore the backup onto the saved image, as the document does after a hot exit. */
async function restore(saved: Uint8Array, backup: Uint8Array) {
    const restored = await engine(saved);
    const tracker = ModificationTracker.deserialize<LabeledModification>(backup, 100);
    const left = await reconcileRestoredDatabase(restored, tracker, 'wasm');
    return { restored, left };
}

describe('foreign keys in a hot-exit replay on WebAssembly', () => {
    it('a backup that records no setting replays an edit that breaks a key', async () => {
        const live = await engine();
        await live.executeQuery(SCHEMA);
        const saved = await live.serializeDatabase();
        const { bridge, tracker } = session(live);
        await live.executeQuery('PRAGMA foreign_keys = OFF');
        await bridge.insertRow('kid', { id: 11, code: 'missing' });
        await bridge.updateCell('kid', 10, 'code', 'gone');
        // As the versions before the setting was recorded wrote it.
        const backup = tracker.serialize('wasm');
        assert.equal(JSON.parse(new TextDecoder().decode(backup)).foreignKeys, undefined);
        const { restored, left } = await restore(saved, backup);
        try {
            assert.deepEqual(await rows(restored, 'kid'), [[10, 'gone'], [11, 'missing']]);
            assert.equal(left, true);
            assert.equal(await foreignKeys(restored), 1);
        } finally {
            live.shutdown();
            restored.shutdown();
        }
    });

    it('foreign keys off, an edit that breaks a key, on again: the replay keeps the edit and ends enforcing', async () => {
        const live = await engine();
        await live.executeQuery(SCHEMA);
        const saved = await live.serializeDatabase();
        const { bridge, tracker, sessionValue } = session(live);
        await bridge.setPragma('foreign_keys', 0);
        await bridge.insertRow('kid', { id: 11, code: 'missing' });
        await bridge.setPragma('foreign_keys', 1);
        await bridge.insertRow('kid', { id: 12, code: 'b' });
        const { restored, left } = await restore(saved, tracker.serialize('wasm', undefined, sessionValue()));
        try {
            assert.deepEqual(await rows(restored, 'kid'), await rows(live, 'kid'));
            assert.equal(left, true);
            assert.equal(await foreignKeys(restored), 1);
        } finally {
            live.shutdown();
            restored.shutdown();
        }
    });

    it('a cascade made with foreign keys on, then foreign keys off: the replay makes the cascade and ends off', async () => {
        const live = await engine();
        await live.executeQuery(SCHEMA);
        const saved = await live.serializeDatabase();
        const { bridge, tracker, sessionValue } = session(live);
        await bridge.updateCell('par', 1, 'code', 'a2');
        await bridge.setPragma('foreign_keys', 0);
        await bridge.insertRow('kid', { id: 11, code: 'missing' });
        assert.deepEqual(await rows(live, 'kid'), [[10, 'a2'], [11, 'missing']]);
        const { restored, left } = await restore(saved, tracker.serialize('wasm', undefined, sessionValue()));
        try {
            assert.deepEqual(await rows(restored, 'par'), await rows(live, 'par'));
            assert.deepEqual(await rows(restored, 'kid'), await rows(live, 'kid'));
            assert.equal(left, false);
            assert.equal(await foreignKeys(restored), 0);
        } finally {
            live.shutdown();
            restored.shutdown();
        }
    });

    it('a saved cascade undone before the hot exit is undone with its own setting', async () => {
        const live = await engine();
        await live.executeQuery(SCHEMA);
        const { bridge, tracker, sessionValue } = session(live);
        await bridge.updateCell('par', 1, 'code', 'a2');
        const saved = await live.serializeDatabase();
        await tracker.createCheckpoint();
        await live.undoModification(tracker.stepBack()!);
        await bridge.setPragma('foreign_keys', 0);
        assert.deepEqual(await rows(live, 'kid'), [[10, 'a']]);
        const { restored } = await restore(saved, tracker.serialize('wasm', undefined, sessionValue()));
        try {
            assert.deepEqual(await rows(restored, 'par'), await rows(live, 'par'));
            assert.deepEqual(await rows(restored, 'kid'), [[10, 'a']]);
            assert.equal(await foreignKeys(restored), 0);
        } finally {
            live.shutdown();
            restored.shutdown();
        }
    });

    it('a saved edit made with foreign keys off and undone before the hot exit is undone with them off', async () => {
        const live = await engine();
        await live.executeQuery(SCHEMA);
        const { bridge, tracker, sessionValue } = session(live);
        await bridge.setPragma('foreign_keys', 0);
        await bridge.insertRow('kid', { id: 11, code: 'missing' });
        await bridge.updateCell('kid', 11, 'code', 'b');
        const saved = await live.serializeDatabase();
        await tracker.createCheckpoint();
        await live.undoModification(tracker.stepBack()!);
        await bridge.setPragma('foreign_keys', 1);
        const { restored, left } = await restore(saved, tracker.serialize('wasm', undefined, sessionValue()));
        try {
            assert.deepEqual(await rows(restored, 'kid'), [[10, 'a'], [11, 'missing']]);
            assert.equal(left, true);
        } finally {
            live.shutdown();
            restored.shutdown();
        }
    });
});

describe('foreign keys on a WebAssembly connection', () => {
    it('are on for a connection opened from a file image, and a setting of the session survives a save', async () => {
        const first = await engine();
        await first.executeQuery(SCHEMA);
        const image = await first.serializeDatabase();
        const second = await engine(image);
        try {
            assert.equal(await foreignKeys(first), 1);
            assert.equal(await foreignKeys(second), 1);
            await second.setPragma('foreign_keys', 0);
            await second.serializeDatabase();
            assert.equal(await foreignKeys(second), 0);
        } finally {
            first.shutdown();
            second.shutdown();
        }
    });
});
