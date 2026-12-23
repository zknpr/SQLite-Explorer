/**
 * Modification Tracker Module
 *
 * Tracks database modifications for undo/redo functionality.
 * Supports serialization for VS Code hot exit backup.
 */

import type { DeletedRow, LabeledModification } from './types';
import {
  decodeJsonSafeNumberString,
  encodeJsonSafeNonFiniteNumber,
  escapeJsonSafeNumberString
} from './json-safe-numbers';

// ============================================================================
// JSON Serialization Helpers for Non-JSON Cell Values
// ============================================================================

/**
 * JSON writes -0 as 0. A typeless column keeps REAL -0.0, and replay compares
 * stored states with Object.is, so the sign must survive the backup. A user
 * string with this text is written with an extra leading '~' by
 * escapeJsonSafeNumberString, so it can never equal the sentinel.
 */
const NEGATIVE_ZERO_SENTINEL = '~sqlite-explorer-negative-zero';

/**
 * JSON replacer function that handles Uint8Array and BigInt serialization.
 * Converts non-JSON cell values to marker objects that can be restored.
 *
 * IMPORTANT: Standard JSON.stringify corrupts Uint8Array by converting it
 * to an object like {"0": 1, "1": 2, ...} which loses the type information.
 * This replacer preserves the binary data as base64.
 */
function binaryReplacer(_key: string, value: unknown): unknown {
  if (Object.is(value, -0)) return NEGATIVE_ZERO_SENTINEL;
  if (typeof value === 'number' && !Number.isFinite(value)) {
    return encodeJsonSafeNonFiniteNumber(value);
  }
  if (typeof value === 'string') return escapeJsonSafeNumberString(value);
  if (typeof value === 'bigint') {
    return { __type: 'BigInt', text: value.toString() };
  }
  if (value instanceof Uint8Array) {
    // Convert to base64 with a type marker for restoration
    // Use Buffer in Node.js environment for efficiency
    const base64 = typeof Buffer !== 'undefined'
      ? Buffer.from(value).toString('base64')
      : btoa(String.fromCharCode(...value));
    return { __type: 'Uint8Array', data: base64 };
  }
  // A row's keys are column names, so a row can have the shape of a marker.
  // One with a __type column is written as the list of its columns, which no
  // row is: a row holds no arrays.
  if (value !== null && typeof value === 'object' && Object.prototype.hasOwnProperty.call(value, '__type')) {
    return { __type: 'Object', entries: Object.entries(value).filter(([, member]) => member !== undefined) };
  }
  return value;
}

/** A SQLite integer as BigInt.toString() writes it. */
const INTEGER_TEXT = /^(?:0|-?[1-9]\d{0,18})$/;

/**
 * JSON reviver function that restores the values binaryReplacer marked.
 * Backups of versions up to 1.9.2 hold every row as it is, so an object that
 * is no marker those versions wrote is left as a row.
 */
function binaryReviver(_key: string, value: unknown): unknown {
  // Before unescaping: '~~sqlite-explorer-negative-zero' is a user string.
  if (value === NEGATIVE_ZERO_SENTINEL) return -0;
  if (typeof value === 'string') return decodeJsonSafeNumberString(value);
  if (value && typeof value === 'object' && '__type' in value) {
    const typed = value as { __type: string; data?: unknown; text?: unknown; entries?: unknown };
    const keys = Object.keys(value);
    if (typed.__type === 'Object' && Array.isArray(typed.entries) && keys.length === 2) {
      return Object.fromEntries(typed.entries as Array<[string, unknown]>);
    }
    if (
      typed.__type === 'BigInt' &&
      typeof typed.text === 'string' &&
      INTEGER_TEXT.test(typed.text) &&
      keys.length === 2 &&
      keys.includes('__type') &&
      keys.includes('text')
    ) {
      return BigInt(typed.text);
    }
    if (
      typed.__type === 'Uint8Array' &&
      typeof typed.data === 'string' &&
      keys.length === 2 &&
      keys.includes('__type') &&
      keys.includes('data')
    ) {
      // Restore from base64
      if (typeof Buffer !== 'undefined') {
        return new Uint8Array(Buffer.from(typed.data as string, 'base64'));
      } else {
        const binary = atob(typed.data as string);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) {
          bytes[i] = binary.charCodeAt(i);
        }
        return bytes;
      }
    }
  }
  return value;
}

/**
 * Estimate memory size of a value in bytes.
 *
 * Counts primitive sizes and structural overhead.
 * Handles circular references by tracking seen objects.
 */
export function estimateUndoMemoryBytes(value: unknown): number {
  const seen = new Set<unknown>();
  const stack = [value];
  let size = 0;

  while (stack.length > 0) {
    const current = stack.pop();

    if (current === null || current === undefined) {
      continue;
    }

    if (typeof current === 'boolean') {
      size += 4;
    } else if (typeof current === 'number' || typeof current === 'bigint') {
      size += 8;
    } else if (typeof current === 'string') {
      size += current.length * 2;
    } else if (current instanceof Uint8Array) {
      size += current.byteLength;
    } else if (typeof current === 'object') {
      if (seen.has(current)) {
        continue;
      }
      seen.add(current);

      // Overhead for object/array
      size += 8;

      if (Array.isArray(current)) {
        for (const item of current) {
          stack.push(item);
        }
      } else {
        // Plain object
        for (const key in current) {
          if (Object.prototype.hasOwnProperty.call(current, key)) {
            size += key.length * 2;
            stack.push((current as Record<string, unknown>)[key]);
          }
        }
      }
    }
  }
  return size;
}

type StorageClassList = NonNullable<DeletedRow['storageClasses']>;

/**
 * One frozen copy of each distinct storage-class list, shared by the row
 * snapshots that carry it. A snapshot lists every column with its storage
 * class, nearly always the same list for every row of an import or deletion,
 * and the copies were most of its history: a 100,000-row import of five
 * columns was estimated at 53.6 MB, 32.2 MB of it these lists, and took
 * 162 MB of heap once it had crossed from a worker (30 MB shared).
 *
 * estimateUndoMemoryBytes counts an object once per call, so an entry whose
 * snapshots share a list is charged for it once. charge() returns what one
 * snapshot adds to that estimate of its entry: an admission that sums it
 * admits exactly what the tracker then counts. The lists are only read
 * afterwards (rowHistoryStates maps them); freezing them makes a write fail
 * instead of changing every row that shares the list.
 */
export class SharedStorageClassLists {
  private readonly lists = new Map<string, { list: StorageClassList; bytes: number }>();

  /** Point the snapshot at the shared list equal to its own; return its share of the entry estimate. */
  charge(snapshot: DeletedRow): number {
    const key = storageClassListKey(snapshot.storageClasses);
    if (key === undefined) return estimateUndoMemoryBytes(snapshot);
    const known = this.lists.get(key);
    if (known) {
      snapshot.storageClasses = known.list;
      return estimateUndoMemoryBytes(snapshot) - known.bytes;
    }
    const list = Object.freeze(snapshot.storageClasses!.map(
      ({ column, storageClass }) => Object.freeze({ column, storageClass })
    )) as StorageClassList;
    snapshot.storageClasses = list;
    this.lists.set(key, { list, bytes: estimateUndoMemoryBytes(list) });
    return estimateUndoMemoryBytes(snapshot);
  }
}

/** A key for a list of plain {column, storageClass} pairs; any other shape is left as it is. */
function storageClassListKey(list: unknown): string | undefined {
  if (!Array.isArray(list)) return undefined;
  const parts: string[] = [];
  for (const entry of list) {
    if (!entry || typeof entry !== 'object' || Object.getPrototypeOf(entry) !== Object.prototype) return undefined;
    const { column, storageClass } = entry as Record<string, unknown>;
    if (Object.keys(entry).length !== 2 || typeof column !== 'string' || typeof storageClass !== 'string') {
      return undefined;
    }
    parts.push(column, storageClass);
  }
  return JSON.stringify(parts);
}

/**
 * Share the lists of an entry's row snapshots before it is counted, live and
 * on restore alike: a hot-exit backup writes every copy out, and an entry
 * counted unshared after a restore could no longer fit the limit it was
 * admitted under.
 */
function shareRowStorageClasses(entry: unknown): void {
  if (!entry || typeof entry !== 'object') return;
  const lists = new SharedStorageClassLists();
  for (const snapshots of [(entry as LabeledModification).insertedRows, (entry as LabeledModification).deletedRows]) {
    if (!Array.isArray(snapshots)) continue;
    for (const snapshot of snapshots) {
      if (snapshot && typeof snapshot === 'object') lists.charge(snapshot);
    }
  }
}

/**
 * The distinct storage-class lists of a hot-exit backup, numbered in the
 * order first met. A backup that wrote a list per row held every copy the
 * tracker shares: 68 MB for an import counted at 32 MB.
 */
class StorageClassListTable {
  readonly lists: StorageClassList[] = [];
  private readonly byList = new Map<unknown, number>();
  private readonly byKey = new Map<string, number>();

  /** The list's number, or undefined for a list of any other shape, which stays inline. */
  indexOf(list: unknown): number | undefined {
    const known = this.byList.get(list);
    if (known !== undefined) return known;
    const key = storageClassListKey(list);
    if (key === undefined) return undefined;
    let index = this.byKey.get(key);
    if (index === undefined) {
      index = this.lists.length;
      this.lists.push(list as StorageClassList);
      this.byKey.set(key, index);
    }
    this.byList.set(list, index);
    return index;
  }
}

/**
 * A copy of the entry for a backup in which each row snapshot names its list
 * by number. The live entry is left as it is. Versions before this format
 * cannot replay such a backup: they read a numbered list as legacy history.
 */
function indexRowStorageClasses(entry: unknown, table: StorageClassListTable): unknown {
  if (!entry || typeof entry !== 'object') return entry;
  let copy: Record<string, unknown> | undefined;
  for (const field of ['insertedRows', 'deletedRows'] as const) {
    const snapshots = (entry as LabeledModification)[field];
    if (!Array.isArray(snapshots)) continue;
    copy ??= { ...entry };
    copy[field] = snapshots.map(snapshot => {
      if (!snapshot || typeof snapshot !== 'object') return snapshot;
      const index = table.indexOf(snapshot.storageClasses);
      return index === undefined ? snapshot : { ...snapshot, storageClasses: index };
    });
  }
  return copy ?? entry;
}

/** A backup's list table, each list checked; a backup without one has its lists inline. */
function readStorageClassListTable(value: unknown): readonly StorageClassList[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some(list => storageClassListKey(list) === undefined)) {
    throw new Error('Hot-exit backup holds a malformed storage-class list');
  }
  return value as StorageClassList[];
}

/** Put back the lists an entry's snapshots name by number; a number the table lacks fails the restore. */
function resolveRowStorageClasses(entry: unknown, lists: readonly StorageClassList[]): void {
  if (!entry || typeof entry !== 'object') return;
  for (const snapshots of [(entry as LabeledModification).insertedRows, (entry as LabeledModification).deletedRows]) {
    if (!Array.isArray(snapshots)) continue;
    for (const snapshot of snapshots) {
      if (!snapshot || typeof snapshot !== 'object') continue;
      const index: unknown = snapshot.storageClasses;
      if (typeof index !== 'number') continue;
      const list = Number.isInteger(index) ? lists[index] : undefined;
      if (!list) throw new Error('Hot-exit backup names a storage-class list it does not hold');
      snapshot.storageClasses = list;
    }
  }
}

// ============================================================================
// Tracker State
// ============================================================================

/**
 * Internal state for tracking modification history.
 */
interface TrackerState<T> {
  /** All recorded modifications */
  timeline: T[];
  /** Modifications that were undone (for redo) */
  futureStack: T[];
  /** Index marking the saved state */
  checkpointIndex: number;
  /** Maximum entries to retain */
  maxEntries: number;
}

// ============================================================================
// Modification Tracker Implementation
// ============================================================================

/**
 * Where a document's file was when a backup was made, away from the
 * document's own path: `path`, in the folder `folder` (`dev:ino`).
 */
export interface BackupLocation {
  path: string;
  folder: string;
}

/**
 * Tracks database modifications with undo/redo support.
 *
 * The tracker maintains a timeline of modifications that can be
 * navigated backward (undo) and forward (redo). When a new modification
 * is added after undo operations, the redo history is discarded.
 *
 * @typeParam T - Modification entry type with label
 */
export class ModificationTracker<T extends LabeledModification = LabeledModification> {
  private timeline: T[] = [];
  private timelineSizes: number[] = [];
  /** Number of entries that were evicted from the front of the retained timeline. */
  private timelineOffset: number = 0;

  private futureStack: T[] = [];
  private futureStackSizes: number[] = [];
  /**
   * Saved entries that were undone and then removed from redo history by a new
   * branch edit. They are stored in database revert order so hot-exit restore
   * can move checkpoint bytes back to the common-prefix state before replaying
   * live forward edits.
   */
  private revertOnRestore: T[] = [];
  /**
   * Memory sizes for entries stored in revertOnRestore. These entries remain
   * counted in currentSize because they are still required for restore/revert
   * correctness even after they leave futureStack.
   */
  private revertOnRestoreSizes: number[] = [];

  private checkpointIndex: number = 0;
  private maxEntries: number;
  private maxMemory: number;
  private currentSize: number = 0;
  /** Further edits must wait for Save once an unsaved barrier segment reaches a limit. */
  private historyRecordingBlockedByBarrierLimit: boolean = false;
  /**
   * Keep every entry after the checkpoint, whatever the limits say. A
   * WebAssembly hot-exit backup holds only this history and restore replays it
   * onto the saved file, so an evicted unsaved entry is an edit the restore
   * loses. The native engine writes each edit to the file and replays nothing.
   */
  private pinUncommitted: boolean = false;
  /**
   * An entry after the checkpoint was evicted, so undoing every retained entry
   * no longer reaches the saved state. Only an unpinned (native) tracker
   * evicts such entries. Cleared when a checkpoint is set.
   */
  private uncommittedEntriesEvicted: boolean = false;
  /** The engine named by the backup this tracker was deserialized from. */
  private backupEngine: 'native' | 'wasm' | undefined;
  /** PRAGMA foreign_keys of the session a WebAssembly backup was written in. */
  private backupForeignKeysValue: 0 | 1 | undefined;
  /** Where the backup this tracker was deserialized from found its file, away from the document's own path. */
  private backupFoundAt: BackupLocation | undefined;
  /** The bytes of a backup deserialize() could not read (holdingUnreadBackup). */
  private unreadBackup: Uint8Array | undefined;
  /** Monotonic counter advanced whenever the undo/redo history changes. */
  private mutationRevision: number = 0;
  /** Monotonic counter advanced when older checkpoint positions may no longer name the same saved state. */
  private checkpointInvalidationRevision: number = 0;

  /**
   * Create a new modification tracker.
   *
   * @param maxEntries - Maximum number of modifications to track
   * @param maxMemory - Maximum memory usage in bytes (default 50MB)
   */
  constructor(maxEntries: number = 100, maxMemory: number = 50 * 1024 * 1024) {
    this.maxEntries = maxEntries;
    this.maxMemory = maxMemory;
  }

  /** Memory ceiling used by producers that must preflight before allocation. */
  get memoryLimitBytes(): number {
    return this.maxMemory;
  }

  /** Fail before a backend mutation when retaining its forward replay would exceed the cap. */
  ensureCanRecord(): void {
    if (this.historyRecordingBlockedByBarrierLimit) {
      throw new Error(
        'Undo history reached its configured limit after a forward-only edit. '
        + 'Save the database before making more changes.'
      );
    }
    if (this.isHistoryRecordingBlockedByUncommittedLimit) {
      throw new Error(
        'Unsaved changes reached the undo history memory limit. '
        + 'Save the database before making more changes.'
      );
    }
  }

  /**
   * Choose whether entries after the checkpoint survive the retention limits.
   * The document sets this for the engine it opened; see pinUncommitted.
   */
  pinUncommittedEntries(pinned: boolean): void {
    this.pinUncommitted = pinned;
  }

  /**
   * True while pinned unsaved history holds maxMemory or more. The entry
   * limit does not apply to it: the entry that crosses the memory limit is
   * kept whole and the next one waits for a save, which lets saved entries be
   * evicted again. Redo entries are not counted, because the next edit
   * discards them.
   */
  get isHistoryRecordingBlockedByUncommittedLimit(): boolean {
    if (!this.pinUncommitted || this.historyRecordingBlockedByBarrierLimit) return false;
    let bytes = 0;
    for (let index = this.checkpointIndex; index < this.timelineSizes.length; index++) {
      bytes += this.timelineSizes[index];
    }
    for (const size of this.revertOnRestoreSizes) bytes += size;
    return bytes >= this.maxMemory;
  }

  /** True once the retained history can no longer take the database back to its checkpoint. */
  get hasEvictedUncommittedEntries(): boolean {
    return this.uncommittedEntriesEvicted;
  }

  /** True while another edit would make the replay-complete barrier segment unbounded. */
  get isHistoryRecordingBlockedByBarrierLimit(): boolean {
    return this.historyRecordingBlockedByBarrierLimit;
  }

  /**
   * Record that the undo/redo history changed.
   */
  private advanceMutationRevision(): void {
    this.mutationRevision++;
  }

  /**
   * Record that a previously captured checkpoint position may no longer be safe.
   *
   * Undo, rollback, and eviction remove or shift retained timeline entries. A
   * later save must not clamp an older absolute position onto the shortened
   * timeline because that can mark bytes as clean that are no longer the live
   * in-memory state.
   */
  private invalidateCapturedCheckpointPositions(): void {
    this.advanceMutationRevision();
    this.checkpointInvalidationRevision++;
  }

  /**
   * Record a new modification.
   *
   * Discards any future modifications (redo history) since
   * we're creating a new timeline branch.
   *
   * @param entry - Modification to record
   */
  record(entry: T): void {
    if (entry.undoPolicy === 'barrier') {
      this.recordBarrier(entry);
      return;
    }
    this.recordEntry(entry);
  }

  /** Add an entry using the shared branching, retention, and checkpoint rules. */
  private recordEntry(entry: T): void {
    this.ensureCanRecord();
    this.advanceMutationRevision();

    // Calculate size of new entry
    shareRowStorageClasses(entry);
    const entrySize = estimateUndoMemoryBytes(entry);

    const savedUndoneCount = this.checkpointIndex - this.timeline.length;
    if (savedUndoneCount > 0) {
      const start = Math.max(0, this.futureStack.length - savedUndoneCount);
      this.revertOnRestore.push(...this.futureStack.slice(start));
      this.revertOnRestoreSizes.push(...this.futureStackSizes.slice(start));

      // Captured entries remain necessary for restore, so leave their memory in
      // currentSize and trim futureStack down to only redo entries that the new
      // branch truly discards.
      this.futureStack = this.futureStack.slice(0, start);
      this.futureStackSizes = this.futureStackSizes.slice(0, start);
      this.checkpointIndex = this.timeline.length;

      // Intentionally do NOT invalidate captured save positions here. Any
      // in-flight save that predates this undo+branch was already invalidated by
      // stepBack() (line ~285); a save that started *after* the undo is writing
      // exactly this common-prefix state, so it must be allowed to commit its
      // checkpoint — createCheckpointAt() then clears revertOnRestore to match
      // the bytes now on disk. Invalidating here would make save() skip that
      // checkpoint and leave revertOnRestore describing the pre-save state,
      // desyncing File>Revert and hot-exit restore from the saved file
      // (Codex P2, #434).
    }

    // Subtract size of redo history that we are about to discard
    const redoSize = this.futureStackSizes.reduce((a, b) => a + b, 0);
    this.currentSize -= redoSize;

    // Discard redo history
    this.futureStack = [];
    this.futureStackSizes = [];

    // Add new entry
    this.timeline.push(entry);
    this.timelineSizes.push(entrySize);
    this.currentSize += entrySize;

    this.enforceRetentionLimits();
  }

  /** Apply ordinary eviction, or saturate an unsaved replay-complete barrier segment. */
  private enforceRetentionLimits(): void {
    // Remove oldest entries until within both limits. An unsaved barrier and
    // every entry after it are one indivisible forward-replay segment: dropping
    // only part would make hot-exit restore silently lose database changes.
    while (
      (this.timeline.length > 0) &&
      (this.timeline.length > this.maxEntries || this.currentSize > this.maxMemory)
    ) {
      // Preserve the existing guarantee that even an individually oversized
      // edit remains available as the sole undo entry.
      if (this.timeline.length === 1) {
        break;
      }

      // History replay is ordered: retaining a barrier while evicting entries
      // after it would create a non-contiguous replay and silently lose later
      // edits. Once an unsaved barrier reaches the front, pin the complete
      // uncommitted segment until a save establishes a new checkpoint.
      if (this.checkpointIndex === 0 && this.hasUncommittedHistoryBarrier) {
        break;
      }

      // The oldest retained entry is unsaved and this tracker's restore
      // replays unsaved entries: keep it. Entries before the checkpoint are
      // evicted first, so this is reached only once none are left.
      if (this.checkpointIndex === 0 && this.pinUncommitted) {
        break;
      }

      if (this.checkpointIndex === 0) this.uncommittedEntriesEvicted = true;
      const removedEntrySize = this.timelineSizes.shift();
      this.timeline.shift();

      if (removedEntrySize !== undefined) {
        this.currentSize -= removedEntrySize;
      }

      this.checkpointIndex = Math.max(0, this.checkpointIndex - 1);
      this.timelineOffset++;
      this.invalidateCapturedCheckpointPositions();
    }

    // At equality the *next* entry would cross the cap. Stop before that entry's
    // backend write; the threshold-crossing entry itself remains fully retained.
    this.historyRecordingBlockedByBarrierLimit =
      this.checkpointIndex === 0
      && this.hasUncommittedHistoryBarrier
      && (
        this.timeline.length >= this.maxEntries
        || this.currentSize >= this.maxMemory
      );
  }

  /**
   * Insert a bounded, forward-replayable barrier into the current timeline.
   * Earlier entries remain available to hot-exit/revert reconciliation but are
   * no longer reachable through Undo. Recording the barrier also applies the
   * normal branch rule, so stale redo entries are discarded.
   */
  recordBarrier(entry: T): void {
    if (entry.undoPolicy !== 'barrier') {
      throw new Error('A history barrier entry must declare undoPolicy="barrier"');
    }
    this.recordEntry(entry);
  }

  /**
   * Step backward in timeline (undo).
   *
   * @returns The modification that was undone, or undefined if at beginning
   */
  stepBack(): T | undefined {
    if (this.timeline.at(-1)?.undoPolicy === 'barrier') return undefined;
    const entry = this.timeline.pop();
    const size = this.timelineSizes.pop();

    if (entry) {
      this.futureStack.push(entry);
      this.futureStackSizes.push(size || 0);
      // currentSize doesn't change as entry just moves from timeline to futureStack
      this.invalidateCapturedCheckpointPositions();
    }
    return entry;
  }

  /**
   * Step forward in timeline (redo).
   *
   * @returns The modification to reapply, or undefined if at end
   */
  stepForward(): T | undefined {
    const entry = this.futureStack.pop();
    const size = this.futureStackSizes.pop();

    if (entry) {
      this.timeline.push(entry);
      this.timelineSizes.push(size || 0);
      // currentSize doesn't change as entry just moves from futureStack to timeline
      this.advanceMutationRevision();
    }
    return entry;
  }

  /**
   * Check if there are uncommitted modifications.
   *
   * @returns True if timeline differs from checkpoint
   */
  hasUncommittedChanges(): boolean {
    return this.unreadBackup !== undefined || this.timeline.length !== this.checkpointIndex || this.revertOnRestore.length > 0;
  }

  /**
   * Mark current position as checkpoint (saved state).
   */
  async createCheckpoint(): Promise<void> {
    this.checkpointIndex = this.timeline.length;
    this.uncommittedEntriesEvicted = false;
    this.currentSize -= this.revertOnRestoreSizes.reduce((a, b) => a + b, 0);
    this.revertOnRestore = [];
    this.revertOnRestoreSizes = [];
    this.enforceRetentionLimits();
  }

  /**
   * Make the current database image a new clean baseline with no undo history.
   *
   * Reload replaces the database independently of the retained entries. Keeping
   * any timeline or redo entry would let an old custom-editor callback apply to
   * the replacement database. Advancing the invalidation revision also prevents
   * an in-flight persistence checkpoint from naming a position in this reset
   * timeline.
   */
  resetToCleanState(): void {
    this.timeline = [];
    this.timelineSizes = [];
    this.timelineOffset = 0;
    this.futureStack = [];
    this.futureStackSizes = [];
    this.revertOnRestore = [];
    this.revertOnRestoreSizes = [];
    this.checkpointIndex = 0;
    this.currentSize = 0;
    this.historyRecordingBlockedByBarrierLimit = false;
    this.uncommittedEntriesEvicted = false;
    this.unreadBackup = undefined;
    this.invalidateCapturedCheckpointPositions();
  }

  /**
   * Return the absolute timeline position after the latest retained entry.
   *
   * This position is stable across later front-eviction because it includes the
   * count of entries already removed from the retained timeline.
   */
  getCurrentPosition(): number {
    return this.timelineOffset + this.timeline.length;
  }

  /**
   * Return the current history mutation revision.
   *
   * The value is only meaningful for equality comparisons against a previously
   * captured value from the same tracker instance.
   */
  getMutationRevision(): number {
    return this.mutationRevision;
  }

  /**
   * Return the current checkpoint invalidation revision.
   *
   * The value changes when undo, rollback, or retention eviction can make a
   * previously captured absolute checkpoint position unsafe to commit.
   */
  getCheckpointInvalidationRevision(): number {
    return this.checkpointInvalidationRevision;
  }

  /**
   * Mark a previously captured absolute timeline position as the saved state.
   *
   * The position is translated back into the retained timeline, clamped when
   * old entries were evicted or when callers provide a future position.
   */
  createCheckpointAt(position: number): void {
    const relativePosition = position - this.timelineOffset;
    this.checkpointIndex = Math.max(0, Math.min(this.timeline.length, relativePosition));
    this.uncommittedEntriesEvicted = false;
    this.currentSize -= this.revertOnRestoreSizes.reduce((a, b) => a + b, 0);
    this.revertOnRestore = [];
    this.revertOnRestoreSizes = [];
    this.enforceRetentionLimits();
  }

  /**
   * Get all modifications since last checkpoint.
   *
   * @returns Array of uncommitted modifications
   */
  getUncommittedEntries(): T[] {
    return this.timeline.slice(this.checkpointIndex);
  }

  /**
   * Get saved checkpoint entries that were undone after the last save.
   *
   * A hot-exit restore opens WASM bytes at the checkpoint state. When the live
   * timeline is behind that checkpoint, the restored database must undo the
   * saved entries that are now stored on the redo stack. The returned entries
   * are ordered exactly as they must be reverted to replay the user's undo
   * sequence against checkpoint bytes.
   *
   * @returns Saved-then-undone entries in database revert order
   */
  getEntriesUndoneSinceCheckpoint(): T[] {
    const delta = this.checkpointIndex - this.timeline.length;
    if (delta <= 0) {
      return [];
    }
    // Clamp defensively: a corrupted or hand-edited backup could make delta exceed
    // futureStack.length, where a negative slice start would silently drop entries.
    return this.futureStack.slice(Math.max(0, this.futureStack.length - delta));
  }

  /**
   * Get all saved checkpoint entries that restore/revert must undo first.
   *
   * The returned sequence is ordered newest-first for database undo. It combines
   * entries already captured from abandoned branches with entries that are still
   * available on the redo stack in the base undo-saved case.
   *
   * @returns Saved entries in database revert order
   */
  getCheckpointRevertSequence(): T[] {
    return [...this.revertOnRestore, ...this.getEntriesUndoneSinceCheckpoint()];
  }

  /**
   * Rollback to the last checkpoint.
   * Moves uncommitted modifications to redo stack.
   */
  rollbackToCheckpoint(): void {
    const savedUndoneCount = Math.max(0, this.checkpointIndex - this.timeline.length);
    const savedUndoneStart = Math.max(0, this.futureStack.length - savedUndoneCount);
    const savedUndone = this.futureStack.slice(savedUndoneStart);
    const savedUndoneSizes = this.futureStackSizes.slice(savedUndoneStart);
    let changed = false;

    if (savedUndone.length > 0) {
      // Entries below the checkpoint that are currently undone already exist on
      // futureStack. Rolling back to saved consumes them because they become part
      // of the active saved timeline again.
      this.futureStack = this.futureStack.slice(0, savedUndoneStart);
      this.futureStackSizes = this.futureStackSizes.slice(0, savedUndoneStart);
      changed = true;
    }

    const uncommittedCount = this.timeline.length - this.checkpointIndex;
    if (uncommittedCount > 0) {
      const uncommitted = this.timeline.splice(this.checkpointIndex);
      const uncommittedSizes = this.timelineSizes.splice(this.checkpointIndex);

      this.futureStack.push(...uncommitted.reverse());
      this.futureStackSizes.push(...uncommittedSizes.reverse());
      changed = true;
    }

    const restoreSequence = [...this.revertOnRestore, ...savedUndone];
    if (restoreSequence.length > 0) {
      // Saved-undone entries are stored newest-first for undo. Rolling back to
      // the saved checkpoint needs them in original application order.
      const restoreSizes = [...this.revertOnRestoreSizes, ...savedUndoneSizes];
      const restored = restoreSequence.reverse();
      const restoredSizes = restoreSizes.reverse();
      this.timeline.push(...restored);
      this.timelineSizes.push(...restoredSizes);
      this.checkpointIndex = this.timeline.length;
      this.revertOnRestore = [];
      this.revertOnRestoreSizes = [];
      changed = true;
    }

    if (changed) {
      this.invalidateCapturedCheckpointPositions();
    }
    this.historyRecordingBlockedByBarrierLimit = false;
  }

  /**
   * Serialize tracker state for backup.
   * Uses a custom JSON replacer for Uint8Array and BigInt cell values.
   *
   * @param engineKind - The engine the history was made on, which a hot-exit
   *   restore must reopen (its entries are in the file only on native)
   * @param location - Where the document's file was found, when its folder
   *   had moved away from the document's own path
   * @param foreignKeys - PRAGMA foreign_keys of a WebAssembly session; its
   *   presence also says that each entry made with foreign keys off is marked
   *   (foreignKeysOff), so a restore replays every entry as it was made
   * @returns Binary representation of state
   */
  serialize(engineKind?: 'native' | 'wasm', location?: BackupLocation, foreignKeys?: 0 | 1): Uint8Array {
    if (this.unreadBackup) return this.unreadBackup;
    const table = new StorageClassListTable();
    const indexed = (entries: readonly T[]) => entries.map(entry => indexRowStorageClasses(entry, table));
    const payload = {
      timeline: indexed(this.timeline),
      checkpointIndex: this.checkpointIndex,
      futureStack: indexed(this.futureStack),
      revertOnRestore: indexed(this.revertOnRestore),
      uncommittedEntriesEvicted: this.uncommittedEntriesEvicted,
      ...(engineKind === undefined ? {} : { engineKind }),
      ...(foreignKeys === undefined ? {} : { foreignKeys }),
      ...(location === undefined ? {} : { location: { path: location.path, folder: location.folder } }),
      ...(table.lists.length === 0 ? {} : { storageClassLists: table.lists })
    };
    // Preserve every non-JSON SQLite value used by undo and hot-exit replay.
    const jsonStr = JSON.stringify(payload, binaryReplacer);
    return new TextEncoder().encode(jsonStr);
  }

  /**
   * Restore tracker from serialized state.
   * Uses a custom JSON reviver to restore Uint8Array and BigInt cell values.
   *
   * @param data - Previously serialized state
   * @param maxEntries - Maximum capacity
   * @param maxMemory - Maximum memory usage in bytes
   * @returns Restored tracker
   */
  static deserialize<T extends LabeledModification>(
    data: Uint8Array,
    maxEntries: number = 100,
    maxMemory?: number
  ): ModificationTracker<T> {
    const jsonStr = new TextDecoder().decode(data);
    // Restore marker values before rebuilding tracker memory accounting.
    const payload = JSON.parse(jsonStr, binaryReviver);

    const tracker = new ModificationTracker<T>(maxEntries, maxMemory);
    tracker.timeline = payload.timeline || [];
    tracker.checkpointIndex = payload.checkpointIndex || 0;
    tracker.futureStack = payload.futureStack || [];
    tracker.revertOnRestore = payload.revertOnRestore || [];
    tracker.uncommittedEntriesEvicted = payload.uncommittedEntriesEvicted === true;
    tracker.backupEngine = payload.engineKind === 'native' || payload.engineKind === 'wasm'
      ? payload.engineKind
      : undefined;
    tracker.backupForeignKeysValue = payload.foreignKeys === 0 || payload.foreignKeys === 1
      ? payload.foreignKeys
      : undefined;
    const location = payload.location as Partial<BackupLocation> | undefined;
    tracker.backupFoundAt = typeof location?.path === 'string' && typeof location.folder === 'string'
      ? { path: location.path, folder: location.folder }
      : undefined;

    // Recalculate sizes for active timeline entries, redo entries, and captured
    // branch-revert entries so restored trackers enforce the same memory
    // accounting as live trackers.
    const storageClassLists = readStorageClassListTable(payload.storageClassLists);
    for (const entry of [...tracker.timeline, ...tracker.futureStack, ...tracker.revertOnRestore]) {
      resolveRowStorageClasses(entry, storageClassLists);
      shareRowStorageClasses(entry);
    }
    tracker.timelineSizes = tracker.timeline.map(estimateUndoMemoryBytes);
    tracker.futureStackSizes = tracker.futureStack.map(estimateUndoMemoryBytes);
    tracker.revertOnRestoreSizes = tracker.revertOnRestore.map(estimateUndoMemoryBytes);
    tracker.currentSize =
      tracker.timelineSizes.reduce((a, b) => a + b, 0) +
      tracker.futureStackSizes.reduce((a, b) => a + b, 0) +
      tracker.revertOnRestoreSizes.reduce((a, b) => a + b, 0);
    tracker.historyRecordingBlockedByBarrierLimit =
      tracker.checkpointIndex === 0
      && tracker.hasUncommittedHistoryBarrier
      && (
        tracker.timeline.length >= tracker.maxEntries
        || tracker.currentSize >= tracker.maxMemory
      );

    return tracker;
  }

  /**
   * A tracker for a backup deserialize() could not read. It has no entries, but
   * counts as unsaved changes, and serialize() gives the backup back as it was.
   */
  static holdingUnreadBackup<T extends LabeledModification>(
    data: Uint8Array,
    maxEntries: number = 100,
    maxMemory?: number
  ): ModificationTracker<T> {
    const tracker = new ModificationTracker<T>(maxEntries, maxMemory);
    tracker.unreadBackup = data;
    return tracker;
  }

  /** The engine a deserialized backup was written on; undefined before backups named it. */
  get backupEngineKind(): 'native' | 'wasm' | undefined {
    return this.backupEngine;
  }

  /**
   * PRAGMA foreign_keys of the session a deserialized WebAssembly backup was
   * written in; undefined for a backup from before entries were marked, whose
   * edits were all made with foreign keys off.
   */
  get backupForeignKeys(): 0 | 1 | undefined {
    return this.backupForeignKeysValue;
  }

  /** Where a deserialized backup found its file, when that was away from the document's own path. */
  get backupLocation(): BackupLocation | undefined {
    return this.backupFoundAt;
  }

  /**
   * Get total number of modifications in timeline.
   */
  get entryCount(): number {
    return this.timeline.length;
  }

  /**
   * Check if undo is available.
   */
  get canStepBack(): boolean {
    return this.timeline.length > 0 && this.timeline.at(-1)?.undoPolicy !== 'barrier';
  }

  /** True when an undo attempt is stopped by the forward-only sentinel. */
  get isUndoBlockedByBarrier(): boolean {
    return this.timeline.at(-1)?.undoPolicy === 'barrier';
  }

  /** The forward-only entry currently stopping Undo, when present. */
  get undoBlockingEntry(): T | undefined {
    const entry = this.timeline.at(-1);
    return entry?.undoPolicy === 'barrier' ? entry : undefined;
  }

  /** True while File Revert would have to cross a prior value we did not retain. */
  get hasUncommittedHistoryBarrier(): boolean {
    return this.timeline
      .slice(this.checkpointIndex)
      .some(entry => entry.undoPolicy === 'barrier');
  }

  /** Unsaved forward-only entries that File Revert would need to cross. */
  getUncommittedHistoryBarriers(): T[] {
    return this.timeline
      .slice(this.checkpointIndex)
      .filter(entry => entry.undoPolicy === 'barrier');
  }

  /**
   * True once an edit was recorded after the saved state had been undone:
   * neither Undo nor Redo leads back to it, so the document stays unsaved
   * until it is saved or reverted.
   */
  get savedStateBeyondHistory(): boolean {
    return this.revertOnRestore.length > 0;
  }

  /**
   * Check if redo is available.
   */
  get canStepForward(): boolean {
    return this.futureStack.length > 0;
  }
}

// ============================================================================
// Compatibility Aliases
// ============================================================================
