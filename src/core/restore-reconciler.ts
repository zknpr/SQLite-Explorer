import type { DatabaseOperations, LabeledModification } from './types';
import type { ModificationTracker } from './undo-history';

/**
 * Bring a freshly opened database to the live timeline state after hot-exit restore.
 *
 * WASM restore opens the database bytes from the saved checkpoint, so the database
 * must either replay entries that were recorded after that checkpoint or revert
 * entries that were saved and then undone before shutdown. Native SQLite writes
 * edits and undos directly to the on-disk file, so the opened database is already
 * at the live state and only the tracker needs to retain redo state.
 *
 * @param databaseOps - Database operation facade for the restored database
 * @param tracker - Deserialized hot-exit modification tracker
 * @param engineKind - Active database engine type
 * @param signal - Optional cancellation signal checked between revert/replay steps
 * @returns Whether the connection enforces foreign keys after a WebAssembly
 *   replay; undefined where nothing was replayed
 */
export async function reconcileRestoredDatabase(
  databaseOps: DatabaseOperations,
  tracker: ModificationTracker<LabeledModification>,
  engineKind: 'wasm' | 'native',
  signal?: AbortSignal
): Promise<boolean | undefined> {
  if (engineKind === 'native') {
    return undefined;
  }

  const revertSeq = tracker.getCheckpointRevertSequence();
  const forward = tracker.getUncommittedEntries();
  if (revertSeq.length === 0 && forward.length === 0) {
    return undefined;
  }

  // Revert saved-then-undone entries first to move the restored bytes back to
  // the common-prefix state, then replay the live entries from that boundary.
  //
  // Each engine operation is individually atomic (it opens its own
  // transaction). We deliberately do NOT wrap the sequence in an outer
  // SAVEPOINT: row/column undos (`undoRowDelete` -> `insertRowBatch`,
  // `undoColumnDrop`) issue their own `BEGIN TRANSACTION`, which SQLite rejects
  // while an outer transaction is open — wrapping them would break restoring
  // deleted rows/columns entirely. A mid-sequence failure instead propagates to
  // the caller (`DatabaseDocument.create`), which opens the document read-only
  // and re-restores from the unchanged backup on the next open.
  //
  // Each entry runs with foreign keys as it was made: off where it is marked,
  // and for every entry of a backup that records no session setting. The
  // setting changes only between the engine's transactions, where SQLite
  // applies it. The session then goes on with the setting it had, or, after
  // an older backup, with the one the connection opened with.
  const recorded = tracker.backupForeignKeys;
  const madeWith = (entry: LabeledModification): boolean => recorded !== undefined && entry.foreignKeysOff !== true;
  const opened = await readForeignKeysEnforced(databaseOps);
  let current = opened;
  const use = async (enforced: boolean): Promise<void> => {
    if (enforced === current) return;
    await databaseOps.executeQuery(`PRAGMA foreign_keys = ${enforced ? 'ON' : 'OFF'}`);
    if (await readForeignKeysEnforced(databaseOps) !== enforced) {
      throw new Error('Unable to set PRAGMA foreign_keys for history replay');
    }
    current = enforced;
  };
  for (const entry of revertSeq) {
    signal?.throwIfAborted();
    await use(madeWith(entry));
    await databaseOps.undoModification(entry);
  }
  for (let start = 0; start < forward.length;) {
    const enforced = madeWith(forward[start]);
    let end = start + 1;
    while (end < forward.length && madeWith(forward[end]) === enforced) end++;
    signal?.throwIfAborted();
    await use(enforced);
    await databaseOps.applyModifications(forward.slice(start, end), signal);
    start = end;
  }
  await use(recorded === undefined ? opened : recorded === 1);
  return current;
}

/** Whether the connection enforces foreign keys (PRAGMA foreign_keys). */
export async function readForeignKeysEnforced(databaseOps: DatabaseOperations): Promise<boolean> {
  const value = Number((await databaseOps.executeQuery('PRAGMA foreign_keys'))[0]?.rows[0]?.[0]);
  if (value !== 0 && value !== 1) throw new Error('SQLite returned an invalid foreign_keys value');
  return value === 1;
}

/**
 * Bring the live database and tracker back to the last saved checkpoint state.
 *
 * Forward entries are undone from the live timeline, then saved-undone entries
 * are re-applied in original application order. The tracker is rolled back only
 * after the database mutations succeed so a failed revert does not desynchronize
 * the in-memory history from the live database.
 *
 * @param databaseOps - Database operation facade for the open database
 * @param tracker - Modification tracker for the open document
 * @param signal - Optional cancellation signal used by replay/discard helpers
 */
export async function revertDatabaseToSaved(
  databaseOps: DatabaseOperations,
  tracker: ModificationTracker<LabeledModification>,
  signal?: AbortSignal
): Promise<void> {
  const forward = tracker.getUncommittedEntries();
  const redo = [...tracker.getCheckpointRevertSequence()].reverse();

  if (forward.length === 0 && redo.length === 0) {
    tracker.rollbackToCheckpoint();
    return;
  }

  if (databaseOps.revertModifications) {
    await databaseOps.revertModifications(forward, redo, signal);
    tracker.rollbackToCheckpoint();
    return;
  }

  // Discard live edits first, then re-apply the saved entries the user had
  // undone so the final database matches the checkpoint.
  //
  // Re-apply via `redoModification`, NOT `applyModifications`: native history
  // replay is implemented per entry in `redoModification`, while its unsupported
  // batch API throws so a future miswire cannot silently mark the wrong database
  // state clean. As in restore, the sequence is per-operation atomic rather than
  // wrapped in a SAVEPOINT (row/column undos open their own transaction).
  if (forward.length > 0) {
    await databaseOps.discardModifications(forward, signal);
  }
  for (const entry of redo) {
    signal?.throwIfAborted();
    await databaseOps.redoModification(entry);
  }

  // Roll the tracker back to the checkpoint only after the database mutations
  // succeed, so a failed revert does not desynchronize history from the data.
  tracker.rollbackToCheckpoint();
}
