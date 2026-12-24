import path from 'path';
import { crypto } from './platform/cryptoShim';

import { openForReadingSync } from './core/open-without-waiting';
import type { DatabaseWriteResult, SaveDestination } from './core/types';
import {
  assertExpectedTarget,
  isMomentary,
  isUnsupportedFolderFlush,
  patiently,
  patientlyAwaiting,
  refusedReplacement,
  renameHoldingCopy,
  replacementFileMetadataFromStats,
  restoreTemporaryMetadata,
  TARGET_CHANGED,
  type OwnershipPreservationFailure,
  type ReplacementFileMetadata
} from './fileReplacementMetadata';
import {
  acquireSqliteWriteLock,
  assertBesideAsHeld,
  assertJournalRecoverable,
  assertNothingBesideNewName,
  assertBesideNoBroader, assertRenamersMayWrite,
  assertSidecarsUsableHere,
  childSettings,
  openForReadingWithoutWaiting,
  fileCreationMask,
  handedDownMode,
  holdForCopy,
  holdJournalForCopy,
  refusedBeside,
  writableHere,
  type JournalSeen,
  type PagedSaveWriteLock
} from './pagedWritableSave';
import { assertFolderKept, givesFolderGroup, givesModesAsMade, hasOnlyItsMode, holdDestinationFolder, holdsJudgedFolder, onSystemKindOfVolume, othersCanAddNamesIn, othersCanRenameIn, rightsNotShownIn, type HeldDestination } from './folderAccess';
import { descriptorsReach, helperNotStarted, makeFileInside, removeFileInside, renameFromInside, stagedSnapshotAccess } from './insideDirectory';
import { clearedThroughDescriptor, dropRefusalQuietly, emptyThroughDescriptor, entriesUnknown, entryPrograms, givenWhatItsFolderGives, HANDED_DOWN, handsDownAsItsFolder, keepAccessEntries, letsInOnlyWhatItHandsDown, madeBareDirectory, nfs4Lists, refusesItsRemoval, volumeKinds, withoutEntries } from './posixAccessEntries';
import { nodeSqlite, ReplacedFileAccessList, type AccessListHost } from './windowsAccessList';
import { judgeWindowsFolder } from './windowsFolderAccess';
import { closeHandleHere, closeHere, endingThread, noteLockHeld, untilNoneEnding } from './heldLocks';
import { besideChanged, copyThroughRuntime, firstStartSettled, remoteFolders, type Beside } from './runtimeWriteLock';
import { childError, saveChild, startChild } from './saveChildHost';

type NodeFs = typeof import('node:fs');
type NodeFileHandle = Awaited<ReturnType<NodeFs['promises']['open']>>;
type CancellationCheck = Pick<AbortSignal, 'throwIfAborted'>;

export type AtomicDatabaseWriteLogger = (
  level: 'warn',
  message: string,
  error?: unknown
) => void;

interface FileFingerprint {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  mode: bigint;
  uid: bigint;
  gid: bigint;
}

/** The local file whose bytes back an in-memory WASM connection. */
export interface DatabaseFileGeneration {
  readonly sourcePath: string;
  readonly canonicalPath: string;
  /** Undefined after a committed save whose new generation could not be verified. */
  fingerprint: FileFingerprint | undefined;
  /** Hash of the opened or committed bytes, never of the unsaved memory image. */
  contentSha256?: string;
}

interface ExistingGeneration {
  exists: true;
  fingerprint: FileFingerprint;
}

interface MissingGeneration {
  exists: false;
}

interface ResolvedTarget {
  replacementPath: string;
  requiresReopen: boolean;
  requiresWriteLock: boolean;
  metadata?: ReplacementFileMetadata;
  generation: ExistingGeneration | MissingGeneration;
  /** The folder the destination is in, as it was when the path was resolved. */
  folder: { dev: bigint; ino: bigint; mode: bigint; gid: bigint; uid: bigint };
}

const SQLITE_HEADER = Buffer.from('SQLite format 3\0', 'binary');
const WAL_HEADER_BYTES = 32n;

function errorCode(error: unknown): string | undefined {
  return (error as { code?: string } | undefined)?.code;
}

function fingerprint(stats: {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  mode: bigint;
  uid: bigint;
  gid: bigint;
}): FileFingerprint {
  return {
    dev: stats.dev,
    ino: stats.ino,
    size: stats.size,
    mtimeNs: stats.mtimeNs,
    ctimeNs: stats.ctimeNs,
    mode: stats.mode,
    uid: stats.uid,
    gid: stats.gid
  };
}

function sameFingerprint(left: FileFingerprint, right: FileFingerprint, compareChangeTime = true): boolean {
  return left.dev === right.dev
    && left.ino === right.ino
    && left.size === right.size
    && left.mtimeNs === right.mtimeNs
    && (!compareChangeTime || left.ctimeNs === right.ctimeNs)
    && left.mode === right.mode
    && left.uid === right.uid
    && left.gid === right.gid;
}

function sourceChangedError(cause?: unknown): Error {
  return new Error(
    'The database file changed on disk since it was opened or last saved. '
    + 'Your unsaved changes remain available. Use Save As to recover them to a different file, '
    + 'or Reload Database to open the current file.',
    { cause }
  );
}

function contentHash(): import('node:crypto').Hash {
  if (import.meta.env?.VSCODE_BROWSER_EXT) {
    throw new Error('Local database file verification requires VS Code Desktop');
  }
  return (require('crypto') as typeof import('node:crypto')).createHash('sha256');
}

// What SQLite writes for itself into a file it copies a database into, and
// so what differs from the snapshot afterwards: the journal format (a target
// in WAL mode stays in it), the change counter, the schema cookie, and which
// library wrote the file at which change. Measured with snapshots of both
// engines (SQLite 3.54.1, and again with 3.55.0) copied by Node's SQLite 3.50.4.
const REWRITTEN_BY_COPY: ReadonlyArray<readonly [number, number]> = [[18, 20], [24, 28], [40, 44], [92, 100]];
// SQLite never writes the page that holds its lock bytes, so the copy leaves there whatever the file had.
const LOCK_BYTES_OFFSET = 0x40000000;

/**
 * The SHA-256 of the file behind `descriptor`, which must be and stay the
 * generation `expected`. With `copied`, also the hash of its content as
 * SQLite's copy keeps it: two database files with the same one hold the same
 * database, whichever of them SQLite wrote.
 */
function hashFileDescriptor(fs: NodeFs, descriptor: number, expected: FileFingerprint, copied?: { sha256?: string }): string {
  if (!sameFingerprint(expected, fingerprint(fs.fstatSync(descriptor, { bigint: true })))) {
    throw sourceChangedError();
  }
  const hash = contentHash();
  const kept = copied && contentHash();
  const chunk = Buffer.alloc(1024 * 1024);
  let remaining = expected.size;
  let offset = 0;
  let lockPageEnd = 0;
  while (remaining > 0n) {
    const length = Number(remaining < BigInt(chunk.length) ? remaining : BigInt(chunk.length));
    const count = fs.readSync(descriptor, chunk, 0, length, null);
    if (count === 0) throw sourceChangedError();
    hash.update(chunk.subarray(0, count));
    if (kept) {
      // The page size is at byte 16, where 1 stands for 65536.
      if (offset === 0) lockPageEnd = LOCK_BYTES_OFFSET + (chunk.readUInt16BE(16) === 1 ? 65536 : chunk.readUInt16BE(16));
      for (const [start, end] of [...(offset === 0 ? REWRITTEN_BY_COPY : []), [LOCK_BYTES_OFFSET, lockPageEnd]]) {
        chunk.fill(0, Math.min(Math.max(start - offset, 0), count), Math.min(Math.max(end - offset, 0), count));
      }
      kept.update(chunk.subarray(0, count));
    }
    offset += count;
    remaining -= BigInt(count);
  }
  if (!sameFingerprint(expected, fingerprint(fs.fstatSync(descriptor, { bigint: true })))) {
    throw sourceChangedError();
  }
  if (copied && kept) copied.sha256 = kept.digest('hex');
  return hash.digest('hex');
}

/** Pin the descriptor's generation, then verify its original pathname still names it. */
export function captureDatabaseFileGeneration(
  fs: NodeFs,
  sourcePath: string,
  stats: FileFingerprint,
  content: Uint8Array
): DatabaseFileGeneration {
  const generation: DatabaseFileGeneration = {
    sourcePath: path.resolve(sourcePath),
    // Match promises.realpath in destination resolution. On Windows the JS
    // resolver can retain drive-letter casing that the native resolver changes.
    canonicalPath: fs.realpathSync.native(sourcePath),
    fingerprint: fingerprint(stats)
  };
  // No hash fallback during open: the descriptor's pre-read fingerprint must
  // still match before the bytes can establish a trusted content baseline.
  assertDatabaseFileGenerationCurrent(fs, generation);
  generation.contentSha256 = contentHash().update(content).digest('hex');
  return generation;
}

/** Synchronous so the last check and rename share the same commit turn. */
export function assertDatabaseFileGenerationCurrent(fs: NodeFs, generation: DatabaseFileGeneration): void {
  if (!generation.fingerprint) throw sourceChangedError();
  try {
    const canonicalPath = fs.realpathSync.native(generation.sourcePath);
    const current = fingerprint(fs.statSync(canonicalPath, { bigint: true }));
    if (canonicalPath !== generation.canonicalPath) throw sourceChangedError();
    if (sameFingerprint(generation.fingerprint, current)) return;
    // Windows file dialogs can change ctime without changing the database.
    // Accept only a ctime-only difference whose bytes still match our baseline;
    // same-size edits with a restored mtime must continue to fail closed.
    if (!generation.contentSha256 || !sameFingerprint(generation.fingerprint, current, false)) {
      throw sourceChangedError();
    }
    const descriptor = openForReadingSync(fs, canonicalPath, undefined, true);
    try {
      if (hashFileDescriptor(fs, descriptor, current) !== generation.contentSha256
        || fs.realpathSync.native(generation.sourcePath) !== canonicalPath
        || !sameFingerprint(current, fingerprint(fs.statSync(canonicalPath, { bigint: true })))) {
        throw sourceChangedError();
      }
      generation.fingerprint = current;
    } finally {
      closeHere(fs, descriptor);
    }
  } catch (error) {
    throw sourceChangedError(error);
  }
}

/**
 * Whether the file resolved, `file`, starts with SQLite's header. It is read
 * through a descriptor whose open does not wait, and only when that
 * descriptor is on that file, a regular file.
 */
/**
 * Whether the file `filePath` names, which must still be `file`, starts
 * with SQLite's header, and what its open descriptor says of it. A save goes
 * by the latter: a client of a file server (macOS on SMB) can show the times
 * it gave a file it wrote until the file is opened, and the server's after.
 */
/** How long after a change a file on a Linux SMB volume can still be given a later time by its server. */
const SETTLE_MS = 2000;

/** Linux statfs numbers of SMB volumes (the client's for SMB1 and for SMB2 and later). */
const SMB_KINDS = new Set<bigint>([0xFF534D42n, 0xFE534D42n]);

/** Whether `folder` is on an SMB volume (Linux). False where that cannot be read. */
export function onLinuxSmb(fs: NodeFs, folder: string): boolean {
  try {
    return process.platform === 'linux' && SMB_KINDS.has(BigInt(fs.statfsSync(folder).type));
  } catch {
    return false;
  }
}

/**
 * Whether `folder` is on a FUSE volume (Linux), whose program resolves each
 * path by its name and can show its own numbers and times for a file. False
 * where that cannot be read.
 */
export function onLinuxFuse(fs: NodeFs, folder: string): boolean {
  try {
    return process.platform === 'linux' && BigInt(fs.statfsSync(folder).type) === 0x65735546n;
  } catch {
    return false;
  }
}

/** Pages besides the first that `samePagesSampled` compares. */
const PAGES_COMPARED = 8;

/**
 * Whether the file open at `found` holds what the file open at `ours` holds:
 * the same size, and the same bytes in the first page and in PAGES_COMPARED
 * other pages picked when it is asked (every page of a file of fewer than
 * twice as many). A file fails the comparison unless it holds the copy's
 * bytes in each page compared.
 */
function samePagesSampled(fs: NodeFs, ours: number, found: number): boolean {
  const mine = fs.fstatSync(ours, { bigint: true });
  const theirs = fs.fstatSync(found, { bigint: true });
  if (!theirs.isFile() || theirs.size !== mine.size) return false;
  const read = (fd: number, into: Buffer, at: number): number => {
    let done = 0;
    for (let count; done < into.length && (count = fs.readSync(fd, into, done, into.length - done, at + done)) > 0;) done += count;
    return done;
  };
  // SQLite's page size, from the copy's own header (1 stands for 65536).
  const header = Buffer.alloc(18);
  const given = read(ours, header, 0) === 18 ? header.readUInt16BE(16) : 0;
  const pageSize = given === 1 ? 65536 : given >= 512 ? given : 4096;
  const pages = Number((mine.size + BigInt(pageSize) - 1n) / BigInt(pageSize));
  const picked = new Set<number>([0]);
  if (pages < 2 * PAGES_COMPARED) {
    for (let page = 1; page < pages; page++) picked.add(page);
  } else {
    const { randomInt } = require('crypto') as typeof import('node:crypto');
    while (picked.size < PAGES_COMPARED + 1) picked.add(randomInt(1, pages));
  }
  const one = Buffer.alloc(pageSize);
  const other = Buffer.alloc(pageSize);
  for (const page of picked) {
    const length = read(ours, one, page * pageSize);
    if (read(found, other, page * pageSize) !== length || !one.subarray(0, length).equals(other.subarray(0, length))) return false;
  }
  return true;
}

/**
 * What `handle`, open to read a file in `folder`, says of the file once
 * the times its volume gives it have settled. The atomic and the paged save
 * compare with this.
 */
export async function settledStats(
  fs: NodeFs,
  handle: { sync(): Promise<void>; stat(options: { bigint: true }): Promise<import('fs').BigIntStats> },
  folder: string,
  signal?: CancellationCheck
): Promise<import('fs').BigIntStats> {
  // On a volume a server keeps, this client can still hold writes of its
  // own to the file and show its own times for them until they reach the
  // server (Linux SMB): sent now, they are in what the save compares with.
  const kept = process.platform === 'linux' ? !givesModesAsMade(fs, folder) : process.platform === 'darwin' && !onSystemKindOfVolume(fs, folder);
  const flush = async (): Promise<void> => {
    try {
      await handle.sync();
    } catch {
      // A volume that cannot flush through a descriptor opened to read: the save compares as before.
    }
  };
  if (kept) await flush();
  let opened = await handle.stat({ bigint: true });
  let smb = false;
  try {
    smb = process.platform === 'linux' && SMB_KINDS.has(BigInt(fs.statfsSync(folder).type));
  } catch {
    // Not known: no wait, as on other volumes.
  }
  if (smb) {
    // Linux SMB closes a file a program wrote a moment after the program
    // did (closetimeo, 1 s by default), and the server then gives it the
    // time of that close. A file changed in the last two seconds is looked
    // at again once they have passed. Only there: other volumes give a
    // file no time of their own after a close, and a save soon after
    // another does not wait.
    const changed = Number((opened.mtimeNs > opened.ctimeNs ? opened.mtimeNs : opened.ctimeNs) / 1_000_000n);
    const age = Date.now() - changed;
    if (age > -SETTLE_MS && age < SETTLE_MS) {
      await new Promise((resolve) => setTimeout(resolve, SETTLE_MS - Math.max(age, 0)));
      signal?.throwIfAborted();
      await flush();
      opened = await handle.stat({ bigint: true });
    }
  }
  return opened;
}

async function readHeader(
  fs: NodeFs,
  filePath: string,
  file: { dev: bigint; ino: bigint },
  signal?: CancellationCheck
): Promise<{ header: boolean; opened: import('fs').BigIntStats }> {
  const handle = await openForReadingWithoutWaiting(fs, filePath, signal);
  try {
    const opened = await settledStats(fs, handle, path.dirname(filePath), signal);
    if (!opened.isFile() || opened.dev !== file.dev || opened.ino !== file.ino) {
      throw new Error(TARGET_CHANGED);
    }
    const bytes = Buffer.alloc(SQLITE_HEADER.byteLength);
    const result = await handle.read(bytes, 0, bytes.byteLength, 0);
    return { header: result.bytesRead === SQLITE_HEADER.byteLength && bytes.equals(SQLITE_HEADER), opened };
  } finally {
    await closeHandleHere(fs, handle);
  }
}

async function resolveTarget(
  fs: NodeFs,
  sourcePath: string | undefined,
  targetPath: string,
  signal?: CancellationCheck
): Promise<ResolvedTarget> {
  const absoluteTarget = path.resolve(targetPath);

  const requiresReopen = async (replacementPath: string): Promise<boolean> => {
    if (!sourcePath) return false;
    const absoluteSource = path.resolve(sourcePath);
    if (absoluteSource === absoluteTarget) return true;
    try {
      return await fs.promises.realpath(absoluteSource) === replacementPath;
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error;
    }

    // An unlinked native source can remain usable through SQLite's open file
    // descriptor. Resolve its surviving parent only for same-path detection;
    // a missing source must not block recovery to an unrelated Save As target.
    try {
      const canonicalParent = await fs.promises.realpath(path.dirname(absoluteSource));
      return path.join(canonicalParent, path.basename(absoluteSource)) === replacementPath;
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return false;
      throw error;
    }
  };

  try {
    const replacementPath = await fs.promises.realpath(absoluteTarget);
    const stats = await fs.promises.stat(replacementPath, { bigint: true });
    // A save writes over a regular file only, and reads nothing else.
    if (!stats.isFile()) throw new Error(`Cannot save over '${targetPath}': it is not a regular file.`);
    const folder = await fs.promises.lstat(path.dirname(replacementPath), { bigint: true });
    const reopen = await requiresReopen(replacementPath);
    const { header, opened } = await readHeader(fs, replacementPath, stats, signal);
    return {
      folder,
      replacementPath,
      requiresReopen: reopen,
      requiresWriteLock: header,
      metadata: replacementFileMetadataFromStats(opened),
      generation: { exists: true, fingerprint: fingerprint(opened) }
    };
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error;
  }

  // realpath() also reports ENOENT for dangling links. Replacing that directory
  // entry would silently destroy the link instead of saving to its intended target.
  try {
    await fs.promises.lstat(absoluteTarget);
    throw new Error(`Cannot save through dangling symlink '${targetPath}'`);
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error;
  }

  const canonicalParent = await fs.promises.realpath(path.dirname(absoluteTarget));
  return {
    folder: await fs.promises.lstat(canonicalParent, { bigint: true }),
    replacementPath: path.join(canonicalParent, path.basename(absoluteTarget)),
    requiresReopen: await requiresReopen(
      path.join(canonicalParent, path.basename(absoluteTarget))
    ),
    requiresWriteLock: false,
    generation: { exists: false }
  };
}

/**
 * Node hands mkdtemp's prefix to Windows as it is, where every other call
 * here gets a path past 260 characters in Windows' extended form from Node
 * itself. Without that form Windows does not find the directory to create the
 * new one in, and a save beside a long path failed with ENOENT. The prefix is
 * given in that form, and taken off the name that comes back.
 */
function withoutNamespace(directoryPath: string): string {
  if (directoryPath.startsWith('\\\\?\\UNC\\')) return `\\\\${directoryPath.slice(8)}`;
  return directoryPath.startsWith('\\\\?\\') ? directoryPath.slice(4) : directoryPath;
}

function assertTargetUnchanged(fs: NodeFs, target: ResolvedTarget): void {
  // The path was resolved once: the folder must be the one resolved, and
  // the name is not followed.
  let folder: { dev: bigint; ino: bigint } | undefined;
  let gone: unknown;
  try {
    folder = fs.lstatSync(path.dirname(target.replacementPath), { bigint: true });
  } catch (error) {
    gone = error;
  }
  if (!folder || folder.dev !== target.folder.dev || folder.ino !== target.folder.ino) {
    throw new Error(TARGET_CHANGED, { cause: gone });
  }
  if (!target.generation.exists) {
    try {
      fs.lstatSync(target.replacementPath);
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return;
      throw new Error('Cannot verify the database save target before replacement.', {
        cause: error
      });
    }
    throw new Error('Database save target appeared during the save; retry.');
  }

  let current: FileFingerprint | undefined;
  let cause: unknown;
  try {
    current = fingerprint(fs.lstatSync(target.replacementPath, { bigint: true }));
  } catch (error) {
    cause = error;
  }
  if (!current || !sameFingerprint(target.generation.fingerprint, current)) {
    throw new Error(TARGET_CHANGED, { cause });
  }
}

/**
 * Right before the lock is taken, the target's name, not followed, must
 * still be the file resolved. The rest is for the checks under the lock.
 */
const assertTargetIsResolvedFile = import.meta.env?.VSCODE_BROWSER_EXT ? (_fs: NodeFs, _target: ResolvedTarget): void => undefined : (fs: NodeFs, target: ResolvedTarget): void => {
  let file: { dev: bigint; ino: bigint } | undefined;
  let cause: unknown;
  try {
    file = fs.lstatSync(target.replacementPath, { bigint: true });
  } catch (error) {
    cause = error;
  }
  if (!file || !target.generation.exists
    || file.dev !== target.generation.fingerprint.dev || file.ino !== target.generation.fingerprint.ino) {
    throw new Error(TARGET_CHANGED, { cause });
  }
};

function assertNoWalFrames(fs: NodeFs, databasePath: string, beside?: Beside | null): void {
  const framesError = (): Error => new Error(
    'The database save target has a WAL with uncheckpointed frames. '
    + 'Close other writers or checkpoint that database before retrying.'
  );
  try {
    const size = fs.statSync(`${databasePath}-wal`, { bigint: true }).size;
    if (size > WAL_HEADER_BYTES) throw framesError();
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error;
  }
  // And as the process holding the save's lock found it in the folder it holds.
  assertBesideAsHeld(databasePath, beside, framesError);
}

function safeWarn(
  logger: AtomicDatabaseWriteLogger | undefined,
  message: string,
  error?: unknown
): void {
  try {
    if (logger) logger('warn', message, error);
    else console.warn(`[SQLite Explorer] ${message}`, error);
  } catch {
    // A diagnostic sink cannot turn a committed rename into a false save failure.
  }
}

function warnOwnership(
  logger: AtomicDatabaseWriteLogger | undefined,
  failure: OwnershipPreservationFailure
): void {
  safeWarn(
    logger,
    'Database saved, but the replacement could not retain the destination owner/group '
    + `(uid ${failure.uid}, gid ${failure.gid}).`,
    failure.error
  );
}

/**
 * Whether no account other than this one and root can rename on the way to
 * the folder `folder` (`othersCanRenameIn`), on a volume whose rights that
 * rule reads (`rightsNotShownIn`). Not known: no.
 */
export function closedToOthers(fs: NodeFs, folder: string): boolean {
  try {
    return othersCanRenameIn(fs, folder) === undefined && rightsNotShownIn(fs, folder) === undefined;
  } catch {
    return false;
  }
}

const WAITS_FOR_ANOTHER_PROGRAM_MS = [10, 20, 40, 80, 160, 320];
const copyIntoThroughRuntime = import.meta.env?.VSCODE_BROWSER_EXT ? undefined : copyThroughRuntime;

/**
 * Copy the snapshot's content into the existing file at `targetPath` through
 * SQLite's backup, inside one transaction on that file. The bundled runtime's
 * SQLite makes the copy where it can be started (`copyThroughRuntime`), on
 * the file `file` names; otherwise this process's does. The file stays the
 * same file, with its owner and its access list, where a rename would leave a
 * new one. A reader that arrives meanwhile is refused until the copy is
 * committed, and a writer that dies in the middle leaves a rollback journal:
 * SQLite restores the old content when it next opens the file, and the
 * WebAssembly engine refuses a file with such a journal beside it.
 *
 * Another connection that holds the file makes the backup fail at once, with
 * the message "not an error" and code 0 (measured in Node 24.12; nothing else
 * was seen to fail that way), and in the runtime with SQLITE_BUSY, read the
 * same way. Only that is tried again.
 *
 * SQLite opens the target by its name. `holdTarget` keeps that name on the
 * file from before `beforeEachAttempt`, which checks that it is the file the
 * save resolved, until the copy is done; `afterCopy` then throws when the
 * name leads to another file all the same.
 *
 * The copies this thread makes into one file are made one at a time.
 */
export async function writeInto(
  snapshotPath: string,
  targetPath: string,
  file: { dev: bigint; ino: bigint },
  holdTarget: () => () => void,
  beforeEachAttempt: () => void,
  afterCopy: () => void,
  firstStepChecked = false,
  recovered?: (left: import('fs').BigIntStats) => void,
  signal?: CancellationCheck
): Promise<void> {
  const key = `${file.dev}:${file.ino}`;
  const before = copiesInto.get(key) ?? Promise.resolve();
  let done!: () => void;
  const mine = before.then(() => new Promise<void>(resolve => { done = resolve; }));
  copiesInto.set(key, mine);
  await before;
  try {
    await copyInto(snapshotPath, targetPath, file, holdTarget, beforeEachAttempt, afterCopy, firstStepChecked, recovered, signal);
  } finally {
    done();
    if (copiesInto.get(key) === mine) copiesInto.delete(key);
  }
}

// The copies into a file that this thread is making, by the file (`writeInto`).
const copiesInto = new Map<string, Promise<void>>();

/** The size and last write of the file at `filePath`; undefined where it cannot be read. */
function sizeAndLastWrite(filePath: string): { size: bigint; mtimeNs: bigint } | undefined {
  try {
    const stats = (require('fs') as typeof import('fs')).statSync(filePath, { bigint: true });
    return { size: stats.size, mtimeNs: stats.mtimeNs };
  } catch {
    return undefined;
  }
}

async function copyInto(
  snapshotPath: string,
  targetPath: string,
  file: { dev: bigint; ino: bigint },
  holdTarget: () => () => void,
  beforeEachAttempt: () => void,
  afterCopy: () => void,
  firstStepChecked: boolean,
  recovered: ((left: import('fs').BigIntStats) => void) | undefined,
  signal?: CancellationCheck
): Promise<void> {
  // A failure says that the file was not changed only where its size and
  // its last write are as they were before the first attempt: SQLite plays
  // back a journal it finds beside the file at the copy's first read, and
  // the copy can fail after that.
  const before = sizeAndLastWrite(targetPath);
  const asItStands = (message: string): string => {
    const now = sizeAndLastWrite(targetPath);
    return before !== undefined && now !== undefined && before.size === now.size && before.mtimeNs === now.mtimeNs
      ? message
      : message.replace('The file was not changed.', 'The file may have been changed, by a journal beside it or by another program.');
  };
  const cannot = (why: unknown): string => asItStands(`Cannot write into '${targetPath}': ${String(why)}. The file was not changed.`);
  // Attempts that found the file made for the journal's name opened by another program (`holdJournalForCopy`).
  let journalsTaken = 0;
  for (let attempt = 0; ; attempt++) {
    let failure: { errcode?: unknown; message?: unknown; unsure?: boolean; endingThread?: true } | undefined;
    // Without the hold nothing is copied.
    let letGo: () => void;
    try {
      letGo = holdTarget();
    } catch (error) {
      throw new Error(cannot((error as Error).message), { cause: error });
    }
    try {
      beforeEachAttempt();
      // Off Windows the names of the journal and the log beside the file are
      // this save's own while it is copied into, by the runtime or here
      // (`holdForCopy`): SQLite writes the old pages, or the new ones, into
      // the file it finds under them. Taken under SQLite's lock, which is let
      // go before the copy takes it again; refused for a moment, tried again as
      // a refused copy is.
      let held: { letGo(): void; recovered?: import('fs').BigIntStats } | undefined;
      try {
        if (process.platform !== 'win32') held = await holdForCopy(targetPath, file);
        // Where that lock played back a journal beside the file, the checks go
        // by the file as it left it, as the copy's own open would have.
        if (held?.recovered) recovered?.(held.recovered);
      } catch (error) {
        // A file SQLite does not take for a database refuses that lock: refused as the copy into it is.
        const notADatabase = (Number(((error as Error).cause as { errcode?: unknown } | undefined)?.errcode) & 0xff) === 26;
        if (!notADatabase && !isMomentary(error)) throw error;
        failure = { errcode: notADatabase ? 26 : 0, message: (error as Error).message, ...(endingThread(error) ? { endingThread: true } : {}) };
      }
      let elsewhere = false;
      if (!failure) {
        try {
          // The same checks as at the lock, and again right before the runtime's first read.
          // Made here instead (copyHere), the copy checks the files beside the file again itself.
          assertJournalRecoverable(targetPath, true, false, undefined, copyIntoThroughRuntime !== undefined);
          // In its extended form on Windows: SQLite does not open a path past 260 characters as it is given.
          const copied = await copyIntoThroughRuntime?.(
            path.toNamespacedPath(targetPath), snapshotPath, file, TARGET_CHANGED,
            // Judged again right before the runtime's first read, which compares it with the files in the folder it holds.
            () => {
              const seen: JournalSeen = {};
              assertJournalRecoverable(targetPath, true, false, seen, true);
              return seen;
            }
          );
          if (copied) failure = { ...copied, errcode: (Number(copied.errcode) & 0xff) === 5 ? 0 : copied.errcode };
          else if (copied === undefined) {
            // Not copied by the runtime: copied in a child of the save's own
            // (POSIX, `copyInChild`), or here where none can be made, with
            // every check made again in the step that opens the file.
            beforeEachAttempt();
            // Windows, where no copy is made in a child: the journal's name is
            // this save's own from before copyHere's checks until the copy is
            // over (`holdJournalForCopy`), so that SQLite finds the file the
            // checks found there, held open until the copy's first step.
            let journalHeld: ReturnType<typeof holdJournalForCopy> | undefined;
            try {
              journalHeld = process.platform === 'win32' ? holdJournalForCopy(targetPath, copiesInSteps(snapshotPath, targetPath)) : undefined;
            } catch (error) {
              if (refusedBeside(error)) error.message = asItStands(error.message);
              throw error;
            }
            try {
              // Nothing is copied where the journal's file cannot be linked from the temporary folder.
              if (journalHeld?.refused) throw new Error(asItStands(journalHeld.refused));
              if (journalHeld?.taken) {
                // Another program opened the file made for the journal's name
                // as soon as it had that name: nothing is copied, and the
                // attempt is made again from its first check, once in a save.
                if (++journalsTaken > 1) throw new Error(TARGET_CHANGED);
                failure = { errcode: 0, message: TARGET_CHANGED, unsure: true };
              } else {
                const done = (await copyInChild(snapshotPath, targetPath, file, firstStepChecked))
                  ?? await copyHere(snapshotPath, targetPath, file, firstStepChecked, undefined, journalHeld?.release);
                failure = done.failure;
                elsewhere = done.elsewhere === true;
              }
            } finally {
              journalHeld?.letGo();
            }
          }
        } finally {
          held?.letGo();
        }
      }
      if (elsewhere) throw new Error(TARGET_CHANGED);
      if (!failure) {
        afterCopy();
        return;
      }
    } finally {
      letGo();
    }
    // A thread of this process being ended (heldLocks.ts): its end is waited
    // for outside these waits, for up to `endingWait.ms`, and the attempt
    // made again from its first check; a cancelled save stops at once. A
    // thread that has not ended by then refuses the copy as these waits do.
    if (endingThread(failure)) {
      if (await untilNoneEnding(signal)) {
        attempt--;
        continue;
      }
      attempt = WAITS_FOR_ANOTHER_PROGRAM_MS.length;
    }
    const code = Number(failure.errcode);
    if (code === 0 && attempt < WAITS_FOR_ANOTHER_PROGRAM_MS.length) {
      await new Promise(resolve => setTimeout(resolve, WAITS_FOR_ANOTHER_PROGRAM_MS[attempt]));
      continue;
    }
    if (failure.unsure) throw new Error(TARGET_CHANGED);
    if ((failure as { besideChanged?: true }).besideChanged) {
      const refusal = besideChanged(targetPath);
      refusal.message = asItStands(refusal.message);
      throw refusal;
    }
    throw new Error(
      code === 0
        ? asItStands(`Another program has '${targetPath}' open or locked: close the database there and save again. The file was not changed.`)
        : code === 26
          ? asItStands(`'${targetPath}' is not a SQLite database, and its permissions are its own, so it cannot be overwritten `
            + 'where it is. Save under another name. The file was not changed.')
          : cannot(failure.message)
            // SQLite gives this one code for a file it may not write and for a WAL file it cannot give another page size.
            + (code === 8 ? ' It is read-only, or a WAL file with another page size: save under another name.' : ''),
      { cause: failure }
    );
  }
}

// Node's own rate for a backup, in pages a step: a held copy of more pages goes at it (`copyHere`).
const HELD_COPY_RATE = 100;

/**
 * Whether `copyHere` copies the snapshot at `snapshotPath` into the file at
 * `targetPath` with the journal's name held open (`holdJournalForCopy`):
 * where the snapshot has two pages at least, by its size and the page size in
 * its header, and the target has bytes. Decided before the hold is made, so
 * that a copy that goes unheld is never held at any look.
 */
function copiesInSteps(snapshotPath: string, targetPath: string): boolean {
  const fs = require('fs') as typeof import('fs');
  let fd: number | undefined;
  try {
    if (fs.lstatSync(targetPath).size === 0) return false;
    fd = fs.openSync(snapshotPath, 'r');
    const header = Buffer.alloc(18);
    if (fs.readSync(fd, header, 0, 18, 0) !== 18) return false;
    const pageSize = header.readUInt16BE(16) === 1 ? 65536 : header.readUInt16BE(16);
    return pageSize >= 512 && Math.floor(fs.fstatSync(fd).size / pageSize) >= 2;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * The copy of the database at `snapshotPath` into the file at `targetPath`
 * with this process's SQLite, after the checks of the files beside it, as
 * `copyInto` makes it where the runtime does not: in a save's child
 * (src/saveChild.ts), or in this process where no child can be made. `step`
 * runs after each step of SQLite's backup.
 *
 * `releaseJournal` lets go of the journal's name held open for the copy
 * (`holdJournalForCopy`, Windows). It is called once a step has written into
 * the file: SQLite then has the journal open itself, without sharing its
 * removal, until it removes it as the copy ends, which it could not do while
 * the name is held. Node calls the backup's progress between steps only, so
 * the copy then goes in two steps at least: at Node's rate of 100 pages where
 * the snapshot has more, otherwise all its pages but one at once. A snapshot
 * of one page, or an empty target, beside which SQLite's first read removes
 * the journal, is copied with the name let go first.
 */
export async function copyHere(
  snapshotPath: string,
  targetPath: string,
  file: { dev: bigint; ino: bigint },
  firstStepChecked: boolean,
  step?: () => void,
  releaseJournal?: () => void
): Promise<{ failure?: { errcode?: unknown; message?: unknown; unsure?: boolean; endingThread?: true }; elsewhere?: boolean }> {
  const sqlite = nodeSqlite() as typeof import('node:sqlite') & {
    backup(
      source: import('node:sqlite').DatabaseSync,
      path: string,
      options?: { rate?: number; progress?: (state: { totalPages: number; remainingPages: number }) => void }
    ): Promise<number>;
  };
  // The names beside the file are held for the copy with the database's list, not with entries that keep others from removing them.
  assertRenamersMayWrite(targetPath, false);
  // Before the last looks at the journal, which stay right before SQLite's open.
  assertBesideNoBroader(targetPath);
  assertJournalRecoverable(targetPath, true);
  assertSidecarsUsableHere(targetPath);
  // Read-write: a snapshot marked as a WAL database cannot be opened read-only.
  const snapshot = new sqlite.DatabaseSync(snapshotPath);
  let landed: ReturnType<typeof firstStepLanded> | undefined;
  let noted: ReturnType<typeof noteLockHeld> | undefined;
  try {
    // Right before SQLite opens the name: still the file resolved.
    let found: import('fs').BigIntStats | undefined;
    try {
      found = require('fs').lstatSync(targetPath, { bigint: true });
    } catch {
      // Gone: another file by now.
    }
    if (found?.dev !== file.dev || found?.ino !== file.ino) return { elsewhere: true };
    // Where it is asked (Linux), the copy goes a page at a time and
    // stops after its first page unless that page went to the file
    // resolved (`firstStepLanded`): SQLite opens the target by its
    // name.
    // Up to then the page copied is in
    // SQLite's cache only, and the old one in the journal held here.
    // Such a snapshot has two pages or more (`withSecondPage`), so
    // that step never ends the copy.
    const opened = firstStepChecked ? openFiles() : undefined;
    let rate: number | undefined = opened ? 1 : undefined;
    if (releaseJournal) {
      const pages = Number((snapshot.prepare('PRAGMA page_count').get() as { page_count?: unknown } | undefined)?.page_count);
      if (pages >= 2 && (found?.size ?? 0n) > 0n) {
        rate ??= pages > HELD_COPY_RATE ? HELD_COPY_RATE : pages - 1;
      } else {
        releaseJournal();
        releaseJournal = undefined;
      }
    }
    // The copy's lock is this process's (heldLocks.ts): noted from before SQLite takes it until it is let go.
    noted = noteLockHeld(file);
    await sqlite.backup(snapshot, path.toNamespacedPath(targetPath), {
      ...(rate !== undefined ? { rate } : {}),
      progress: (state) => {
        // Once a step has written into the file: fewer of its pages remain than there are.
        if (releaseJournal && Number(state?.remainingPages) < Number(state?.totalPages)) {
          const release = releaseJournal;
          releaseJournal = undefined;
          release();
        }
        step?.();
        if (!opened || landed) return;
        landed = firstStepLanded(opened, file, targetPath);
        if (landed !== 'here') throw new Error(TARGET_CHANGED);
      }
    });
    // A thread of this process that ended without being asked may have let the copy's lock go (heldLocks.ts): tried again.
    if (noted?.lost()) return { failure: { errcode: 0, message: TARGET_CHANGED, unsure: true } };
    return {};
  } catch (error) {
    // Another file under the name: refused. Not seen to be the file
    // resolved: tried again, as a refused copy is, and refused as
    // changed when it never is.
    if (landed === 'elsewhere') return { elsewhere: true };
    if (landed === 'unsure') return { failure: { errcode: 0, message: TARGET_CHANGED, unsure: true } };
    const { errcode, message } = (error ?? {}) as { errcode?: unknown; message?: unknown };
    // A close under way in this process: tried again, as a busy copy is;
    // a thread of it being ended is waited for (`copyInto`).
    return { failure: { errcode: isMomentary(error) ? 0 : errcode, message, ...(endingThread(error) ? { endingThread: true } : {}) } };
  } finally {
    try {
      snapshot.close();
    } finally {
      noted?.release();
    }
  }
}

/**
 * `copyHere` in a child of the save's own (saveChildHost.ts, POSIX): SQLite
 * opens the file and the journal beside it by name, and an open of a pipe
 * there waits for a writer. A child that makes no step within
 * `answerWaitMs` is ended. It has written nothing then, or left a journal
 * that SQLite plays back at the file's next open, as after any copy that
 * stopped. Undefined where no child can be made.
 */
async function copyInChild(
  snapshotPath: string,
  targetPath: string,
  file: { dev: bigint; ino: bigint },
  firstStepChecked: boolean
): Promise<{ failure?: { errcode?: unknown; message?: unknown; unsure?: boolean }; elsewhere?: boolean } | undefined> {
  const child = await startChild();
  if (!child) return undefined;
  child.send(JSON.stringify({
    copy: { snapshot: snapshotPath, target: targetPath, dev: String(file.dev), ino: String(file.ino), firstStepChecked },
    settings: childSettings()
  }) + '\n');
  // A copy that stopped part way has left the pages it replaced in the
  // journal beside the file, which SQLite plays back before the file is read.
  const stopped = (why: string, cause?: unknown): Error => new Error(
    `Cannot write into '${targetPath}': ${why}. Where it had written into the file, the journal beside it holds what it replaced, `
    + 'which SQLite puts back before the file is next read.',
    cause === undefined ? undefined : { cause }
  );
  let answer: Awaited<ReturnType<typeof child.next>>;
  try {
    answer = await child.next([targetPath, `${targetPath}-journal`, `${targetPath}-wal`]);
  } catch (error) {
    throw stopped(`the copy into it made no progress for ${Math.round(saveChild.quietMs / 1000)} s and was ended`, error);
  } finally {
    void child.end();
  }
  if (answer?.copied) return answer.copied;
  if (answer === undefined || answer.unreadable) throw stopped('the process that copied into it ended');
  throw childError(answer);
}

/**
 * Linux: the files this process has open, by descriptor, each as its device
 * and number (`/proc/self/fd`).
 */
function openFiles(): Map<string, string> {
  const fs = require('fs') as typeof import('fs');
  const found = new Map<string, string>();
  for (const descriptor of fs.readdirSync('/proc/self/fd')) {
    try {
      const stats = fs.statSync(`/proc/self/fd/${descriptor}`, { bigint: true });
      found.set(descriptor, `${stats.dev}:${stats.ino}`);
    } catch {
      // Closed since it was listed.
    }
  }
  return found;
}

/**
 * A database of one page, which has no table, is copied into its target in
 * the first step of the copy, before that step is looked at (`writeInto`).
 * Such a snapshot at `snapshotPath`, in a directory of the save's own, is
 * given a second page, a free one: a table is made and dropped again. It
 * holds the same database. Refused where SQLite gives the page back at once
 * (`auto_vacuum` full).
 */
export function withSecondPage(snapshotPath: string): void {
  const database = new (nodeSqlite().DatabaseSync)(snapshotPath);
  try {
    const pages = (): number => Number(database.prepare('PRAGMA page_count').get()?.page_count);
    if (pages() !== 1) return;
    const name = `"page ${crypto.randomUUID()}"`;
    database.exec(`BEGIN IMMEDIATE; CREATE TABLE ${name}(x); DROP TABLE ${name}; COMMIT`);
    // A snapshot in WAL mode has the page in its log until then.
    database.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    if (pages() < 2) {
      throw new Error('A database with no table that gives back free pages at once (auto_vacuum full) is not written into a file here. The file was not changed.');
    }
  } finally {
    database.close();
  }
}

// The bytes of a database file SQLite locks: from its pending byte, 512 of them.
const SQLITE_LOCK_BYTES = { first: 0x40000000, last: 0x40000000 + 511 };

/** Linux: whether this process holds a lock in SQLite's bytes of the file `descriptor` is on. */
function holdsSqliteLock(descriptor: string): boolean {
  const fs = require('fs') as typeof import('fs');
  let info: string;
  try {
    info = fs.readFileSync(`/proc/self/fdinfo/${descriptor}`, 'utf8');
  } catch {
    return false;
  }
  // "lock:\t1: POSIX  ADVISORY  WRITE <pid> <dev>:<ino> <start> <end>": the
  // locks this process holds on that file; a waiter's line has "->" in it.
  for (const line of info.split('\n')) {
    const lock = /^lock:\s+\d+:\s+(?:POSIX|OFDLCK)\s+\S+\s+(?:READ|WRITE)\s+\S+\s+\S+\s+(\d+)\s+(\d+|EOF)\s*$/.exec(line);
    if (!lock) continue;
    const start = Number(lock[1]);
    const end = lock[2] === 'EOF' ? Infinity : Number(lock[2]);
    if (start <= SQLITE_LOCK_BYTES.last && end >= SQLITE_LOCK_BYTES.first) return true;
  }
  return false;
}

/**
 * Linux: where the first step of a copy into `file`, at `filePath`, went.
 * After it the copy's connection holds a lock in SQLite's bytes of the file
 * it opened, through a descriptor this process did not have in `before`;
 * every descriptor of this process on that file shows the lock. Of the
 * descriptors opened since `before`:
 * - 'elsewhere': one that names `filePath` is on another file;
 * - 'unsure': one on another file holds such a lock, or none on `file` that
 *   names `filePath` holds one;
 * - 'here' otherwise.
 * Other code of this process opens files meanwhile, `file` among them: a
 * descriptor of its on `file` does not make the step land there.
 */
function firstStepLanded(before: Map<string, string>, file: { dev: bigint; ino: bigint }, filePath: string): 'here' | 'elsewhere' | 'unsure' {
  const fs = require('fs') as typeof import('fs');
  const wanted = `${file.dev}:${file.ino}`;
  let here = false;
  let unsure = false;
  for (const [descriptor, now] of openFiles()) {
    if (before.get(descriptor) === now) continue;
    let name: string | undefined;
    try {
      name = fs.readlinkSync(`/proc/self/fd/${descriptor}`);
    } catch {
      // Closed since it was listed.
    }
    const locked = holdsSqliteLock(descriptor);
    if (now !== wanted) {
      if (name === filePath) return 'elsewhere';
      if (locked) unsure = true;
    } else if (name === filePath && locked) {
      here = true;
    }
  }
  return here && !unsure ? 'here' : 'unsure';
}

/** What `firstStepCheckable` saw on this thread (`seen`), once it has looked. */
export const firstStepLocks: { seen?: boolean } = {};

/**
 * Linux: whether this system shows the locks a process holds on a file it
 * has open (`/proc/self/fdinfo`, Linux 4.1 on), which the check of a copy's
 * first step goes by (`firstStepLanded`). Seen once per thread on a database
 * of its own in a directory made for it in the temporary folder.
 */
export function firstStepCheckable(): boolean {
  if (firstStepLocks.seen !== undefined) return firstStepLocks.seen;
  const fs = require('fs') as typeof import('fs');
  let seen = false;
  let own: string | undefined;
  try {
    own = fs.mkdtempSync(path.join((require('os') as typeof import('os')).tmpdir(), 'sqlite-explorer-locks-'));
    const before = openFiles();
    const database = new (nodeSqlite().DatabaseSync)(path.join(own, 'probe.db'));
    try {
      database.exec('BEGIN IMMEDIATE');
      const made = fs.statSync(path.join(own, 'probe.db'), { bigint: true });
      seen = firstStepLanded(before, made, path.join(fs.realpathSync(own), 'probe.db')) === 'here';
      database.exec('COMMIT');
    } finally {
      database.close();
    }
  } catch {
    seen = false;
  } finally {
    if (own) {
      try {
        fs.rmSync(own, { recursive: true, force: true });
      } catch {
        // A directory of this thread's own in the temporary folder.
      }
    }
  }
  firstStepLocks.seen = seen;
  return seen;
}

export { hasOnlyItsMode, othersCanRenameIn, stagedSnapshotAccess };

/**
 * A folder of this account's own, besides its temporary folder and the
 * session's runtime folder ($XDG_RUNTIME_DIR), that a save may stage its
 * snapshot in where those cannot take it: the extension's storage, set at
 * activation.
 */
export const stagingFolders: { storage?: string } = {};

/**
 * Whether a directory found under the name `mkdtemp` has just given one was
 * made before that: its change time is more than a second after its birth
 * time. A directory is born with both alike, and a rename that gives an older
 * one the name sets its change time and keeps its birth time. Never where the
 * filesystem keeps no birth time (0, or later than the change time), and not
 * on Windows.
 */
export const madeBefore = (found: { birthtimeNs: bigint; ctimeNs: bigint }): boolean =>
  process.platform !== 'win32' && found.birthtimeNs > 0n && found.ctimeNs - found.birthtimeNs > 1_000_000_000n;

/**
 * A path that reaches the directory `made` (its device and number) without
 * the names on the way to it, which can lead elsewhere once a folder was
 * renamed: on Linux through `held`, a descriptor of it, and on macOS by its
 * number (/.vol, on volumes that resolve one). Undefined where there is none,
 * or where it leads to another directory.
 */
export function reachedWithoutNames(fs: NodeFs, made: { dev: bigint; ino: bigint; uid?: bigint }, held?: number): string | undefined {
  const at = process.platform === 'darwin' ? `/.vol/${made.dev}/${made.ino}` : process.platform === 'linux' && held !== undefined ? `/proc/self/fd/${held}` : undefined;
  try {
    const found = at === undefined ? undefined : fs.statSync(at, { bigint: true });
    return found?.isDirectory() && found.dev === made.dev && found.ino === made.ino && (made.uid === undefined || found.uid === made.uid) ? at : undefined;
  } catch {
    return undefined;
  }
}

/** Whether something is at `at`, not following a link there. */
function isThere(fs: NodeFs, at: string): boolean {
  try {
    fs.lstatSync(at);
    return true;
  } catch {
    return false;
  }
}

/**
 * Refuses, with `replaced`, a directory a save made at `made` and holds open
 * at `fd` where something is in it. With `throughFirst` (on Linux, and where
 * another account may rename in its folder) it is read through that
 * descriptor first.
 * Otherwise it is
 * read by name, its name checked to lead still to `held` (what the save first
 * saw through the descriptor), and through the descriptor where that is
 * refused: an entry on it can keep this account from
 * listing it or looking at it by name.
 */
export function assertHeldEmpty(fs: NodeFs, made: string, fd: number, held: { dev: bigint; ino: bigint; uid: bigint }, throughFirst: boolean, replaced: (cause?: unknown) => Error): void {
  let empty = throughFirst ? emptyThroughDescriptor(fs, fd) : undefined;
  if (empty === undefined) {
    try {
      const listing = fs.opendirSync(made);
      try {
        empty = listing.readSync() === null;
      } finally {
        listing.closeSync();
      }
      const again = fs.openSync(made, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
      try {
        const now = fs.fstatSync(again, { bigint: true });
        if (now.dev !== held.dev || now.ino !== held.ino || now.uid !== held.uid) empty = false;
      } finally {
        fs.closeSync(again);
      }
    } catch (error) {
      empty = errorCode(error) === 'EACCES' && !throughFirst ? emptyThroughDescriptor(fs, fd) : undefined;
      // No longer a directory this account can list, and the descriptor gives no answer: not the one made.
      if (empty === undefined && ['ENOTDIR', 'ENOENT', 'EACCES', 'ELOOP'].includes(errorCode(error) ?? '')) throw replaced(error);
      if (empty === undefined) throw error;
    }
  }
  if (!empty) throw replaced();
}

// The directories the saves of this thread have made to stage in and still have.
const heldStages = new Set<string>();

/**
 * Whether the process `pid` runs, this one included: a directory or copy
 * whose name carries it is one a save there (in any of its threads) can
 * still be writing, however long ago it last changed.
 */
export function stillRuns(pid: string | undefined): boolean {
  if (pid === undefined) return false;
  if (Number(pid) === process.pid) return true;
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch (error) {
    return errorCode(error) === 'EPERM';
  }
}

/**
 * Removes from `place`, a folder saves stage their snapshots in (the
 * temporary folder, the session's runtime folder, the extension's storage),
 * the directories saves made there and left (a save stopped half way), once
 * nothing in one has changed for a day: only this account's, never one a
 * save of this thread still has, nor one a process that still runs made
 * (its number is in the name; a name without one is judged by its age).
 */
function removeOldStages(fs: NodeFs, place: string, logger?: AtomicDatabaseWriteLogger): void {
  let names: string[] = [];
  try {
    names = fs.readdirSync(place);
  } catch (error) {
    safeWarn(logger, `Directories of unfinished saves may remain in '${place}'.`, error);
  }
  for (const name of names) {
    const at = path.join(place, name);
    try {
      const made = /^sqlite-explorer-save-(?:(\d+)-)?[A-Za-z0-9]{6}$/.exec(name);
      if (!made || heldStages.has(at) || stillRuns(made[1])) continue;
      const found = fs.lstatSync(at);
      if (!found.isDirectory() || found.uid !== process.getuid?.()) continue;
      const changed = Math.max(found.mtimeMs, ...fs.readdirSync(at).map(entry => fs.lstatSync(path.join(at, entry)).mtimeMs));
      if (Date.now() - changed > 86_400_000) fs.rmSync(at, { recursive: true, force: true });
    } catch (error) {
      // Gone already: another window removed it.
      if (errorCode(error) !== 'ENOENT') safeWarn(logger, `The directory of an unfinished save remains: ${at}`, error);
    }
  }
}

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
/**
 * A file a save makes beside its destination: its copy (`.tmp`), or an empty
 * one that shows what a new file gets (`.mode`, `.new`) or holds the folder
 * on Windows (`.hld`).
 */
const BESIDE_FILE = new RegExp(`^\\.(.+)\\.sqlite-explorer-${UUID}\\.(tmp|mode|new|hld)$`);
/** A directory a save makes beside its destination for its copy. */
const BESIDE_DIRECTORY = /^\.(.+)\.sqlite-explorer-[A-Za-z0-9]{6}$/;
/** The directories a save makes in the temporary folder, and the files each holds. */
const TEMPORARY_SHAPES: Array<[RegExp, readonly string[]]> = [
  [/^sqlite-explorer-mode-[A-Za-z0-9]{6}$/, ['mode']],
  [/^sqlite-explorer-name-[A-Za-z0-9]{6}$/, ['held']],
  [/^sqlite-explorer-locks-[A-Za-z0-9]{6}$/, ['probe.db', 'probe.db-journal', 'probe.db-wal', 'probe.db-shm']],
  [/^sqlite-explorer-[A-Za-z0-9]{6}$/, ['made']]
];

/**
 * What saves stopped half way (a process ended) left beside their
 * destinations and in the temporary folder is looked for once per folder in
 * a session, after a save has succeeded and returned (`sweepLeftoversLater`).
 * A listing stops after `mostEntries` names or `mostMs`. `pending` is the
 * sweep under way, for tests.
 */
export const leftoverSweeps: { swept: Set<string>; temporary: boolean; mostEntries: number; mostMs: number; pending?: Promise<void> } = {
  swept: new Set(),
  temporary: false,
  mostEntries: 20_000,
  mostMs: 2_000
};

/**
 * After a save into `target` has succeeded and returned: removes, once per
 * folder in this session, what saves stopped half way left beside it and,
 * once, in the temporary folder. The folder is listed first, without
 * blocking, and only where it holds something of a save's shapes are its
 * rights looked at.
 * - Beside the destination, on a volume whose rights this system shows:
 *   only where no other account can add names to the folder or rename on
 *   the way to it; files and directories of the shapes a save makes, this
 *   account's, a day older than the destination as just written.
 * - Beside the destination, on a volume whose rights a server or program
 *   keeps (`rightsNotShownIn`), where owners tell nothing: files of those
 *   shapes only, whoever's, a day older than a file made there for the
 *   comparison; never a directory.
 * - On Windows: files of those shapes only, where no account other than this
 *   one and the trusted ones may change names in the folder or take it away
 *   (`judgeWindowsFolder`), with the folder held (`holdDestinationFolder`).
 * - In the temporary folder (macOS, Linux): the directories a save makes
 *   there, where no other account can add names to it.
 * Always opened without following a link, a file only where it has no other
 * name, a directory only where all it holds are such files of the names a
 * save gives them, and otherwise left whole. Removed through a descriptor of
 * the folder (Linux), by number (macOS) or from inside it (macOS, a volume
 * without numbers), never by a path's names except on Windows, where the
 * folder is held. On macOS, where reading a folder's rights starts a
 * program, only once one has answered in this session and none has failed
 * to. Best effort: the save's result does not depend on it, and what was
 * not done is logged once.
 */
export function sweepLeftoversLater(fs: NodeFs, target: { replacementPath: string; folder: { dev: bigint; ino: bigint } }, logger?: AtomicDatabaseWriteLogger): void {
  if (import.meta.env?.VSCODE_BROWSER_EXT || !['linux', 'darwin', 'win32'].includes(process.platform)) return;
  const key = `${target.folder.dev}:${target.folder.ino}`;
  const temporary = !leftoverSweeps.temporary && process.platform !== 'win32';
  if (leftoverSweeps.swept.has(key) && !temporary) return;
  leftoverSweeps.swept.add(key);
  leftoverSweeps.temporary = true;
  const after = leftoverSweeps.pending ?? Promise.resolve();
  leftoverSweeps.pending = after.then(() => new Promise<void>((resolve) => setImmediate(resolve))).then(async () => {
    const failures: string[] = [];
    const quietly = (error: unknown): void => {
      // A folder or destination gone since has nothing left to look for.
      if (errorCode(error) !== 'ENOENT') failures.push(String(error));
    };
    await sweepBeside(fs, target, failures).catch(quietly);
    if (temporary) await sweepTemporary(fs, failures).catch(quietly);
    if (failures.length > 0) safeWarn(logger, `What saves stopped half way left was not all removed: ${failures.join('; ')}`);
  });
}

/** macOS: whether the program that reads a folder's rights has answered in this session and none has failed to. */
function rightsReadable(): boolean {
  return process.platform !== 'darwin' || (entryPrograms.answered > 0 && entryPrograms.silent === 0);
}

/** A descriptor of the folder at `at` to list it through; none where this account may not read it, which has nothing to look for. */
function folderToList(fs: NodeFs, at: string): number | undefined {
  try {
    return fs.openSync(at, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  } catch (error) {
    if (['EACCES', 'EPERM'].includes(errorCode(error) ?? '')) return undefined;
    throw error;
  }
}

/** The names in the folder at `at` that `wanted` takes, read without blocking; at most `mostEntries` names, for at most `mostMs`. */
async function listedIn(fs: NodeFs, at: string, shown: string, wanted: (name: string) => boolean, failures: string[]): Promise<string[]> {
  const names: string[] = [];
  let directory: import('fs').Dir;
  try {
    directory = await fs.promises.opendir(at);
  } catch (error) {
    // A folder this account may not list has nothing to look for.
    if (['EACCES', 'EPERM'].includes(errorCode(error) ?? '')) return names;
    throw error;
  }
  const until = Date.now() + leftoverSweeps.mostMs;
  let seen = 0;
  for await (const entry of directory) {
    if (wanted(entry.name)) names.push(entry.name);
    if (++seen >= leftoverSweeps.mostEntries || Date.now() > until) {
      failures.push(`only the first ${seen} names in '${shown}' were looked at`);
      break;
    }
  }
  return names;
}

type FileShape = { empty: boolean };
const besideFile = (name: string): FileShape | undefined => {
  const file = BESIDE_FILE.exec(name);
  return file ? { empty: file[2] !== 'tmp' } : undefined;
};

async function sweepBeside(fs: NodeFs, target: { replacementPath: string; folder: { dev: bigint; ino: bigint } }, failures: string[]): Promise<void> {
  const folderPath = path.dirname(target.replacementPath);
  const old = (stats: { mtimeMs: bigint }, now: number): boolean => now - Number(stats.mtimeMs) > 86_400_000;
  if (process.platform === 'win32') {
    // Listed first: only a folder that holds something of a save's shapes is
    // held, by a file made in it, and listed again under that hold.
    const seen = await listedIn(fs, folderPath, folderPath, (name) => besideFile(name) !== undefined, failures);
    if (seen.length === 0) return;
    // On a network share the file made there holds nothing (remoteFolders).
    const remote = await remoteFolders.hold(fs, target.replacementPath);
    const hold = holdDestinationFolder(fs, target.replacementPath, () => new Error(TARGET_CHANGED));
    if (hold === undefined) {
      remote?.release();
      return;
    }
    try {
      hold.assertHeldIn(target.replacementPath);
      // The hold has a save's shapes too: it is never taken for something a
      // save left, by its name or by the file it is, whatever the times say.
      const names = await listedIn(fs, folderPath, folderPath, (name) => name !== hold.name && besideFile(name) !== undefined, failures);
      if (names.length === 0) return;
      const judged = judgeWindowsFolder(fs, folderPath);
      if (judged.changeable !== undefined || judged.keepsNoLists) return;
      const now = Number(fs.lstatSync(target.replacementPath, { bigint: true }).mtimeMs);
      const isHold = (found: { dev: bigint; ino: bigint }): boolean => found.dev === hold.identity.dev && found.ino === hold.identity.ino;
      for (const name of names) await removeLeftFile(fs, path.join(folderPath, name), besideFile(name)!, (found) => !isHold(found) && old(found, now), undefined, failures);
    } finally {
      hold.release();
      remote?.release();
    }
    return;
  }
  // Linux: through a descriptor of the folder. macOS: by its number, or, on a volume without numbers, listed by name and removed from inside it.
  let held: number | undefined;
  try {
    let base: string | undefined;
    let inside: { dev: bigint; ino: bigint; uid: bigint } | undefined;
    if (process.platform === 'linux') {
      if (!descriptorsReach(fs)) return;
      held = folderToList(fs, folderPath);
      if (held === undefined) return;
      base = reachedWithoutNames(fs, target.folder, held);
    } else {
      base = reachedWithoutNames(fs, target.folder);
      if (base === undefined) {
        const now = fs.lstatSync(folderPath, { bigint: true });
        if (!now.isDirectory() || now.dev !== target.folder.dev || now.ino !== target.folder.ino) return;
        base = folderPath;
        inside = now;
      }
    }
    if (base === undefined) return;
    const names = await listedIn(fs, base, folderPath, (name) => besideFile(name) !== undefined || BESIDE_DIRECTORY.test(name), failures);
    if (names.length === 0 || !rightsReadable()) return;
    if (rightsNotShownIn(fs, folderPath) !== undefined) {
      // Owners tell nothing here: files only, whoever's, against the time of a file made here now.
      const files = names.filter((name) => besideFile(name) !== undefined);
      if (files.length === 0) return;
      const probe = `.${path.basename(target.replacementPath)}.sqlite-explorer-${crypto.randomUUID()}.mode`;
      const made = fs.openSync(`${base}/${probe}`, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
      let now: number;
      try {
        now = Number(fs.fstatSync(made, { bigint: true }).mtimeMs);
      } finally {
        fs.closeSync(made);
        fs.unlinkSync(`${base}/${probe}`);
      }
      for (const name of files) await removeLeftFile(fs, `${base}/${name}`, besideFile(name)!, (found) => old(found, now), inside && { folder: folderPath, made: inside }, failures);
      return;
    }
    if (inside !== undefined || othersCanAddNamesIn(fs, folderPath) || othersCanRenameIn(fs, folderPath) !== undefined) return;
    const now = Number(fs.lstatSync(target.replacementPath, { bigint: true }).mtimeMs);
    const me = BigInt(process.geteuid!());
    for (const name of names) {
      const file = besideFile(name);
      if (file) await removeLeftFile(fs, `${base}/${name}`, file, (found) => found.uid === me && old(found, now), undefined, failures);
      else {
        const database = BESIDE_DIRECTORY.exec(name)![1];
        const own = [database, `${database}-journal`, `${database}-wal`, `${database}-shm`, '.mode'];
        await removeLeftDirectory(fs, base, name, folderPath, (entry) => own.includes(entry) || BESIDE_FILE.exec(entry)?.[1] === database, (found) => found.uid === me && old(found, now), failures);
      }
    }
  } finally {
    if (held !== undefined) fs.closeSync(held);
  }
}

async function sweepTemporary(fs: NodeFs, failures: string[]): Promise<void> {
  const folder = fs.realpathSync.native((require('os') as typeof import('os')).tmpdir());
  if (process.platform === 'linux' && !descriptorsReach(fs)) return;
  let held: number | undefined;
  try {
    if (process.platform === 'linux' && (held = folderToList(fs, folder)) === undefined) return;
    const at = reachedWithoutNames(fs, fs.statSync(folder, { bigint: true }), held);
    if (at === undefined) return;
    const names = await listedIn(fs, at, folder, (name) => TEMPORARY_SHAPES.some(([named]) => named.test(name)), failures);
    if (names.length === 0 || !rightsReadable() || othersCanAddNamesIn(fs, folder) || rightsNotShownIn(fs, folder) !== undefined) return;
    const me = BigInt(process.geteuid!());
    const now = Date.now();
    for (const name of names) {
      const holds = TEMPORARY_SHAPES.find(([named]) => named.test(name))![1];
      await removeLeftDirectory(fs, at, name, folder, (entry) => holds.includes(entry), (found) => found.uid === me && now - Number(found.mtimeMs) > 86_400_000, failures);
    }
  } finally {
    if (held !== undefined) fs.closeSync(held);
  }
}

/**
 * Removes the file at `at` where it is a regular file of `shape` with no
 * other name, opened without following a link, that `taken` takes, and the
 * name still leads to it; from inside its folder where `inside` is given.
 */
async function removeLeftFile(
  fs: NodeFs,
  at: string,
  shape: FileShape,
  taken: (found: import('fs').BigIntStats) => boolean,
  inside: { folder: string; made: { dev: bigint; ino: bigint; uid: bigint } } | undefined,
  failures: string[]
): Promise<void> {
  let opened: number | undefined;
  try {
    opened = fs.openSync(at, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    const found = fs.fstatSync(opened, { bigint: true });
    closeHere(fs, opened);
    opened = undefined;
    if (!found.isFile() || found.nlink !== 1n || (shape.empty && found.size !== 0n) || !taken(found)) return;
    // The name still leads to the file judged, and that file has no other name.
    const again = fs.lstatSync(at, { bigint: true });
    if (!again.isFile() || again.dev !== found.dev || again.ino !== found.ino || again.nlink !== 1n) return;
    if (inside !== undefined) {
      await removeFileInside(inside.folder, inside.made, path.basename(at));
      return;
    }
    if (process.platform === 'darwin') dropRefusalQuietly(fs, at, found);
    fs.unlinkSync(at);
  } catch (error) {
    if (!['ENOENT', 'ELOOP', 'ENOTDIR'].includes(errorCode(error) ?? '')) failures.push(`'${at}': ${(error as Error).message}`);
  } finally {
    if (opened !== undefined) closeHere(fs, opened);
  }
}

/**
 * Removes the directory `name` in the folder reached at `base` (a
 * descriptor's path on Linux, a number's on macOS) where `taken` takes it
 * and all it holds are regular files with no other name that `holds` names
 * and `taken` takes; one that holds anything else is left whole and said.
 */
async function removeLeftDirectory(
  fs: NodeFs,
  base: string,
  name: string,
  shown: string,
  holds: (entry: string) => boolean,
  taken: (found: import('fs').BigIntStats) => boolean,
  failures: string[]
): Promise<void> {
  const at = `${base}/${name}`;
  let opened: number | undefined;
  try {
    opened = fs.openSync(at, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK | fs.constants.O_DIRECTORY);
    const found = fs.fstatSync(opened, { bigint: true });
    if (!found.isDirectory() || !taken(found)) return;
    const inside = process.platform === 'linux' ? `/proc/self/fd/${opened}` : `/.vol/${found.dev}/${found.ino}`;
    const entries = await fs.promises.readdir(inside);
    const files = entries.map((entry) => ({ entry, stats: holds(entry) ? fs.lstatSync(`${inside}/${entry}`, { bigint: true }) : undefined }));
    if (files.some(({ stats }) => stats === undefined || !stats.isFile() || stats.nlink !== 1n)) {
      failures.push(`'${path.join(shown, name)}' holds what a save does not make there, and is left whole`);
      return;
    }
    if (files.some(({ stats }) => !taken(stats!))) return;
    for (const { entry, stats } of files) {
      const again = fs.lstatSync(`${inside}/${entry}`, { bigint: true });
      if (again.dev !== stats!.dev || again.ino !== stats!.ino || again.nlink !== 1n) throw new Error(`'${entry}' changed while it was looked at`);
      if (process.platform === 'darwin') dropRefusalQuietly(fs, `${inside}/${entry}`, stats!);
      fs.unlinkSync(`${inside}/${entry}`);
    }
    if (process.platform === 'darwin') fs.rmdirSync(inside);
    else {
      const now = fs.lstatSync(at, { bigint: true });
      if (now.dev === found.dev && now.ino === found.ino) fs.rmdirSync(at);
    }
  } catch (error) {
    if (!['ENOENT', 'ELOOP', 'ENOTDIR'].includes(errorCode(error) ?? '')) failures.push(`'${path.join(shown, name)}': ${(error as Error).message}`);
  } finally {
    if (opened !== undefined) fs.closeSync(opened);
  }
}

/**
 * An engine in another process that makes the file its snapshot is written
 * into itself, through a descriptor of the directory made for it, and keeps
 * that file until `release` (native: makeOutput and releaseOutput in
 * natives/native-worker.js). `make` answers the file's device and number as
 * this process's stat gives them, or 'changed' where the directory is not the
 * one made or the name is taken.
 */
export interface EngineOutput {
  make(directory: string, made: { dev: bigint; ino: bigint; uid: bigint }, name: string, mode: number, shared?: boolean): Promise<{ dev: bigint; ino: bigint } | 'changed'>;
  release(file: string): Promise<void>;
  /** Whether `make` takes `shared`: a directory other files are in, the destination's own folder. */
  shared?: boolean;
}

/**
 * Ask the engine to create a complete snapshot, then install it: by one rename
 * over the resolved destination, or, for a file on Windows that would lose its
 * access list that way, by copying it into that file (`writeInto`). A snapshot
 * that is renamed is written beside the destination, on POSIX in a private
 * directory. The destination is generation-checked immediately before commit;
 * existing SQLite targets are writer-locked so their main file and WAL cannot
 * be replaced over live writes.
 *
 * `installed` identifies the file now at the destination, as this save
 * verified it: the snapshot it renamed, or the file it wrote into.
 *
 * `stage` is for an engine whose snapshot is created by another program, by
 * name and with a mode of that program's choosing (native VACUUM INTO). An
 * engine called without it must write in this process: on Linux the path it
 * is given can go through one of this process's descriptors. On POSIX,
 * where `othersCanRenameIn` answers for the destination's folder, such a
 * snapshot is written in this account's temporary folder and then copied
 * into a file this save creates beside the destination, owner-only and
 * never in place of anything: only that file's descriptor is written to,
 * and not before that very file was found, under its name, in the
 * directory made here.
 *
 * With `engineOutput` such an engine makes its file itself, through a
 * descriptor of the private directory beside the destination, and writes it
 * through that file's own descriptor; nothing is staged, and nothing of the
 * snapshot is written by name. Where it would have been staged, the file is
 * owner-only until it is complete, and is put in place through the private
 * directory's descriptor or from inside it, as a staged copy is.
 */
export async function writeDatabaseSnapshotAtomically(
  fs: NodeFs,
  sourcePath: string | undefined,
  targetPath: string,
  writeTemporary: (temporaryPath: string, mode: number) => Promise<void>,
  signal?: CancellationCheck,
  logger?: AtomicDatabaseWriteLogger,
  openedSource?: DatabaseFileGeneration,
  accessListHost?: AccessListHost,
  stage = false,
  expected?: SaveDestination,
  image?: Uint8Array,
  engineOutput?: EngineOutput
): Promise<DatabaseWriteResult & { installed: { dev: bigint; ino: bigint } }> {
  signal?.throwIfAborted();
  // Its access lists go through the runtime once its first start has answered.
  if (!import.meta.env?.VSCODE_BROWSER_EXT) await firstStartSettled();
  // Windows: the destination's folder, and every folder above it, stay where
  // the path resolves them until the save is over (holdDestinationFolder);
  // on a network share through the runtime (remoteFolders).
  const remote = await remoteFolders.hold(fs, targetPath);
  try {
    const held = holdDestinationFolder(fs, targetPath, () => new Error(TARGET_CHANGED));
    try {
      return await writeSnapshotInHeldFolder(
        fs, sourcePath, targetPath, writeTemporary, signal, logger, openedSource, accessListHost, stage, expected, held, image, engineOutput
      );
    } finally {
      held?.release();
    }
  } finally {
    remote?.release();
  }
}

async function writeSnapshotInHeldFolder(
  fs: NodeFs,
  sourcePath: string | undefined,
  targetPath: string,
  writeTemporary: (temporaryPath: string, mode: number) => Promise<void>,
  signal: CancellationCheck | undefined,
  logger: AtomicDatabaseWriteLogger | undefined,
  openedSource: DatabaseFileGeneration | undefined,
  accessListHost: AccessListHost | undefined,
  stage: boolean,
  expected: SaveDestination | undefined,
  held: HeldDestination | undefined,
  image: Uint8Array | undefined,
  engineOutput: EngineOutput | undefined
): Promise<DatabaseWriteResult & { installed: { dev: bigint; ino: bigint } }> {
  const target = await resolveTarget(fs, sourcePath, targetPath, signal);
  held?.assertHeldIn(target.replacementPath);
  assertExpectedTarget(target, expected);
  if (expected && !expected.path) {
    const judged = assertFolderKept(fs, path.dirname(targetPath), expected.folder, path.basename(targetPath), line => logger?.('warn', line));
    // The folder judged is the one the save holds to.
    if (process.platform !== 'win32' && !holdsJudgedFolder(fs, targetPath, judged, target.folder)) throw new Error(TARGET_CHANGED);
  }
  signal?.throwIfAborted();
  const replacingOpenedSource = openedSource && (
    target.requiresReopen || target.replacementPath === openedSource.canonicalPath
  );
  const assertOpenedSourceCurrent = () => {
    if (!replacingOpenedSource || !openedSource) return;
    if (target.replacementPath !== openedSource.canonicalPath) throw sourceChangedError();
    assertDatabaseFileGenerationCurrent(fs, openedSource);
  };
  assertOpenedSourceCurrent();

  const temporaryBase = path.join(
    path.dirname(target.replacementPath),
    `.${path.basename(target.replacementPath)}.sqlite-explorer-`
  );
  // Windows gives a new file the access list of the directory around it. A
  // file that has another list is not replaced. The empty file that shows
  // what a new one gets has a name no other program can know beforehand.
  const accessList = ReplacedFileAccessList.read(
    target.generation.exists ? target.replacementPath : undefined,
    fs,
    `${temporaryBase}${crypto.randomUUID()}.new`,
    () => assertTargetUnchanged(fs, target),
    accessListHost
  );
  if (accessList.unknown !== undefined) {
    safeWarn(logger, 'Could not compare the database\'s permissions with a new file\'s, so it is written where it is.', accessList.unknown);
  }
  // Linux: where nothing here reads the entries of the file this one
  // replaces (`entriesUnknown`), the group bits of its mode can be the mask
  // of entries that give accounts less than a new file with that mode would.
  // Where this account may write the file, the snapshot is copied into it,
  // which keeps them, and the copy is checked at its first step (`writeInto`):
  // what lets other accounts rename in its folder cannot be read there either.
  // The same on an SMB volume (`onLinuxSmb`), where a rename onto a file this
  // client has open can leave no file under the name once it is closed, and
  // where the file's rights are the server's. The same on an NFSv4 mount where
  // a new file could not be given the list the server keeps for the old one,
  // or its owner and group (`nfs4Lists`). Only a database, or an empty file,
  // which SQLite takes for one.
  const intoUnknown = !import.meta.env?.VSCODE_BROWSER_EXT && process.platform === 'linux' && target.generation.exists
    && (target.requiresWriteLock || target.generation.fingerprint.size === 0n)
    && (onLinuxSmb(fs, path.dirname(target.replacementPath))
      || entriesUnknown(fs, { path: target.replacementPath, dev: target.generation.fingerprint.dev, ino: target.generation.fingerprint.ino })
      || nfs4Lists.writeInto(fs, { path: target.replacementPath, dev: target.generation.fingerprint.dev, ino: target.generation.fingerprint.ino }))
    && writableHere(fs, target.replacementPath) && firstStepCheckable();
  // macOS: a database whose list refuses its removal to some account cannot
  // be replaced by a rename (`refusesItsRemoval`). Where this account may
  // write it and no other account can rename on the way to it, the snapshot
  // is copied into it, which keeps its number and its whole list.
  const intoRefusingRemoval = !import.meta.env?.VSCODE_BROWSER_EXT && process.platform === 'darwin' && target.generation.exists
    && (target.requiresWriteLock || target.generation.fingerprint.size === 0n)
    && refusesItsRemoval(fs, { path: target.replacementPath, dev: target.generation.fingerprint.dev, ino: target.generation.fingerprint.ino })
    && writableHere(fs, target.replacementPath) && closedToOthers(fs, path.dirname(target.replacementPath));
  // On an SMB volume such a file is never renamed onto. Where it cannot be
  // copied into with its first step checked (this account may not write it,
  // or the system shows no locks), the save is refused before anything is
  // written.
  if (!intoUnknown && !import.meta.env?.VSCODE_BROWSER_EXT && target.generation.exists
    && (target.requiresWriteLock || target.generation.fingerprint.size === 0n)
    && onLinuxSmb(fs, path.dirname(target.replacementPath))) {
    throw new Error(
      `The database cannot be saved over the existing file '${target.replacementPath}' on this SMB share. `
      + 'Use Save As to a new file. The file was not changed.'
    );
  }
  // A target that keeps a list of its own is not replaced: the snapshot is
  // copied into it, so it is written in the account's temporary folder.
  const inPlace = accessList.keepsOwnList || intoUnknown || intoRefusingRemoval;
  type Made = { dev: bigint; ino: bigint; uid: bigint; mode: bigint; gid: bigint };
  let privateDirectory: string | undefined;
  // Whether the private directory's entries were taken off (macOS).
  let ownCleared: boolean | undefined;
  // The mode a new file gets once it has its entries, where it is made owner-only for that (macOS).
  let widen: number | undefined;
  let madeDirectory: Made | undefined;
  // Whether another account can rename on the way to the destination, once
  // that has been looked at with the platform's whole rule (below).
  let othersKnown = false;
  let othersCanRename = false;
  // A folder on the way on a volume whose rights a server or a program keeps, where that was looked at with the rule above.
  let rightsUnseenIn: string | undefined;
  // Written beside its destination on such a volume because the temporary folder could not take it (logged).
  let besideOnUnseenVolume = false;
  // Whether only such a volume, and no folder rule, gave the save its route.
  let unseenOnly = false;
  let stageDirectory: string | undefined;
  let madeStage: Made | undefined;
  // An engine in this process that handed its image over: where its
  // snapshot would be staged, the copy beside the destination is written
  // from that image instead, so no folder has to take a copy first.
  let fromImage = false;
  // An engine in another process that makes its own file through the
  // private directory's descriptor (`engineOutput`): where its snapshot
  // would be staged, it is made beside the destination instead.
  let besideByEngine = false;
  // Linux SMB, where the server resolves every path by its name: the snapshot
  // is made in the destination's own folder, under a name of its own and never
  // in place of anything, and written through its descriptor, which the
  // server keeps on that file wherever it is renamed.
  let inFolder = false;
  // The same on a FUSE volume, whose program can show this save's numbers for
  // another file: there the copy is compared by
  // its bytes once it is in place (`samePagesSampled`).
  let inFolderFuse = false;
  // The file made there, as this process's stat gives it.
  let inFolderFile: { dev: bigint; ino: bigint } | undefined;
  let engineMakes = false;
  // The file it made, as this process's stat gives it.
  let engineFile: { dev: bigint; ino: bigint } | undefined;
  // The snapshot, once it is complete and before it is given the entries of the file it replaces.
  let snapshotMade: { dev: bigint; ino: bigint } | undefined;
  let temporaryPath = `${temporaryBase}${crypto.randomUUID()}.tmp`;
  // Once the save has returned: what saves stopped half way left (`sweepLeftoversLater`).
  let sweepAfter: (() => void) | undefined;
  const replaced = (directoryPath: string | undefined, cause?: unknown): Error =>
    Object.assign(new Error(`The save's temporary directory was replaced while it was in use: ${directoryPath}`, { cause }), { notThere: true });
  // On such a volume: whether the file the server has under `name` is `file`,
  // told by an open of the name, which the server answers. Its client can go
  // on showing its own file under a name the server gives another file,
  // and then refuses the open.
  const holdsUnder = (name: string, file: { dev: bigint; ino: bigint } | undefined): boolean => {
    if (file === undefined) return false;
    let fd: number;
    try {
      fd = fs.openSync(name, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    } catch {
      return false;
    }
    try {
      const found = fs.fstatSync(fd, { bigint: true });
      return found.isFile() && found.dev === file.dev && found.ino === file.ino;
    } catch {
      return false;
    } finally {
      fs.closeSync(fd);
    }
  };
  // Whether the copy's name cannot be opened while this save holds the copy
  // open, though it still shows the copy: a volume that opens a file being
  // written for no one else.
  const unopenedWhileOpen = (file: { dev: bigint; ino: bigint } | undefined): boolean => {
    if (file === undefined) return false;
    try {
      fs.closeSync(fs.openSync(temporaryPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK));
      return false;
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') return false;
    }
    try {
      const shown = fs.lstatSync(temporaryPath, { bigint: true });
      return shown.isFile() && shown.dev === file.dev && shown.ino === file.ino;
    } catch {
      return false;
    }
  };
  const movedInFolder = (cause?: unknown): Error => unopenedWhileOpen(inFolderFile ?? snapshotMade)
    ? new Error(`The volume that holds '${path.dirname(target.replacementPath)}' does not open the save's copy again while the save writes it, so the save cannot check the copy and did not complete. Save the database in another folder.`, { cause })
    : Object.assign(
      new Error(`The save's copy in '${path.dirname(target.replacementPath)}' was renamed or replaced while it was in use.`, { cause }),
      { notThere: true }
    );
  // Where the save's copy is no longer under the name it was made with, and
  // no name it has can be told.
  const mayRemain = (): void => safeWarn(logger, `A copy of the database may remain in '${path.dirname(target.replacementPath)}' under another name.`);
  const lost = (cause?: unknown): Error => (inFolder ? movedInFolder(cause) : replaced(privateDirectory, cause));
  // On such a volume: a new file's path through the destination's folder as
  // held, where /proc leads to the folder its path resolved to, else its name.
  const throughFolder = (name: string): string => {
    const held = folderHeld();
    try {
      const through = held === undefined ? undefined : fs.statSync(`/proc/self/fd/${held}`, { bigint: true });
      if (through !== undefined && through.dev === target.folder.dev && through.ino === target.folder.ino) return `/proc/self/fd/${held}/${path.basename(name)}`;
    } catch {
      // No /proc here.
    }
    return name;
  };
  // On such a volume, for a new file: the mode a file made in the destination's
  // folder with `mode` gets there, seen on an empty one made there under a name
  // of its own, which is removed where the server still has it under that name.
  const modeMadeInFolder = (mode: number): number | undefined => {
    const probe = `${temporaryBase}${crypto.randomUUID()}.mode`;
    let fd: number;
    try {
      fd = fs.openSync(throughFolder(probe), fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, mode);
    } catch {
      return undefined;
    }
    let made: { dev: bigint; ino: bigint; mode: bigint };
    try {
      made = fs.fstatSync(fd, { bigint: true });
    } finally {
      fs.closeSync(fd);
    }
    if (holdsUnder(probe, made)) fs.unlinkSync(probe);
    return Number(made.mode & 0o777n);
  };
  // On SMB: the file the server has under `name` is `file`. On FUSE, whose
  // program can show this save's numbers for another file: it holds what the
  // copy holds.
  // Where the host holds no descriptor of the copy (an engine's file it has
  // not opened yet), by its number as on SMB.
  const placedUnder = (name: string, file = snapshotMade): boolean => {
    if (!inFolderFuse || temporary === undefined) return file !== undefined && holdsUnder(name, file);
    // Read past the kernel's cache of the file: the name now leads to the
    // copy's own cached pages and size whatever the program behind the mount
    // has under it. Where the volume refuses that, as it is.
    const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
    const compared = (extra: number): boolean => {
      const fd = fs.openSync(name, flags | extra);
      try {
        return samePagesSampled(fs, temporary!.fd, fd);
      } finally {
        fs.closeSync(fd);
      }
    };
    try {
      return compared(fs.constants.O_DIRECT ?? 0);
    } catch (error) {
      // Refused at the open, or at a read of this size or place.
      if (errorCode(error) !== 'EINVAL') return false;
    }
    try {
      return compared(0);
    } catch {
      return false;
    }
  };
  // What a failed cleanup left: its path, or, where that path no longer leads
  // to it (the folder at it is not the one it was made in), where it was made,
  // and not that path as where it is.
  const leftBehind = (left: string | undefined, cleanupError: unknown): string => {
    const error = cleanupError as { notThere?: unknown; code?: unknown; path?: unknown } | undefined;
    return left !== undefined && (error?.notThere === true || (error?.code === 'ENOENT' && error.path === left))
      ? `the copy '${path.basename(left)}' that the save made in '${path.dirname(left)}' is no longer at that path`
      : String(left);
  };
  // A directory is made and looked at in one step, with no pause between.
  // What is found must be what was just made: a directory with nothing in
  // it, and not a link.
  const assertEmpty = (made: string): void => {
    // One entry is enough to know.
    let entry: unknown;
    try {
      const listing = fs.opendirSync(made);
      try {
        entry = listing.readSync();
      } finally {
        listing.closeSync();
      }
    } catch (error) {
      // No longer a directory this account can list: not the one just made.
      if (['ENOTDIR', 'ENOENT', 'EACCES', 'ELOOP'].includes(errorCode(error) ?? '')) throw replaced(made, error);
      throw error;
    }
    if (entry) throw replaced(made);
  };
  // With `hold` (macOS and Linux), opened as well right after it is made,
  // without following a link, and held from then on: entries on it
  // keep this account from neither the descriptor
  // nor what is read through it.
  // Through its descriptor first on Linux, where /proc reads it at no cost,
  // and elsewhere where another account can rename in its folder.
  const throughFirst = (): boolean => process.platform === 'linux' || othersCanRename || rightsUnseenIn !== undefined;
  // macOS, the directory beside the destination: made through the folder
  // held, as mkdtemp names it, with nothing that folder hands down
  // (`madeBare`), so that no entry the folder hands down is on it at any
  // moment. Undefined where the folder
  // held is not the destination's as resolved, or no program answers; the
  // directory is then made by mkdtemp. `bare`: its list, read through it,
  // has no entry.
  const madeWithNothingHandedDown = (prefix: string): { path: string; dev: bigint; ino: bigint; uid: bigint; bare: boolean } | undefined => {
    let folder: number;
    try {
      folder = fs.openSync(path.dirname(prefix), fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    } catch {
      return undefined;
    }
    try {
      const held = fs.fstatSync(folder, { bigint: true });
      if (held.dev !== target.folder.dev || held.ino !== target.folder.ino) return undefined;
      // Refused: mkdtemp is refused as before.
      const answer = madeBareDirectory(folder, path.basename(prefix));
      return typeof answer === 'object' ? { ...answer, path: path.join(path.dirname(prefix), answer.name) } : undefined;
    } finally {
      fs.closeSync(folder);
    }
  };
  const make = (prefix: string, hold = false): [string, Made, number?, boolean?] => {
    const bare = hold && !import.meta.env?.VSCODE_BROWSER_EXT && process.platform === 'darwin' ? madeWithNothingHandedDown(prefix) : undefined;
    const made = bare ? bare.path : withoutNamespace(fs.mkdtempSync(path.toNamespacedPath(prefix)));
    const found = fs.lstatSync(made, { bigint: true });
    // Not followed when it is a link by now; where it was made with nothing
    // handed down, the very directory that was made.
    if (!found.isDirectory() || madeBefore(found)
      || (bare && (BigInt.asUintN(64, found.dev) !== bare.dev || found.ino !== bare.ino || found.uid !== bare.uid))) throw replaced(made);
    if (!hold) {
      assertEmpty(made);
      return [made, found];
    }
    let own: number;
    try {
      own = fs.openSync(made, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    } catch (error) {
      if (['ELOOP', 'ENOTDIR', 'ENOENT', 'EACCES'].includes(errorCode(error) ?? '')) throw replaced(made, error);
      throw error;
    }
    try {
      const opened = fs.fstatSync(own, { bigint: true });
      // The directory looked at: its owner is compared at each later look.
      if (opened.dev !== found.dev || opened.ino !== found.ino) throw replaced(made);
      assertHeldEmpty(fs, made, own, opened, throughFirst(), cause => replaced(made, cause));
      return [made, found, own, bare?.bare];
    } catch (error) {
      fs.closeSync(own);
      throw error;
    }
  };
  // mkdtemp creates the directory 0700 under a name that did not exist, in
  // the destination's own directory: the same filesystem, so the rename
  // below stays atomic. On POSIX no other user can open the snapshot inside
  // it, whatever mode its writer gives the file, before the rename.
  const makeBesideTarget = (): void => {
    let own: number | undefined;
    let bare: boolean | undefined;
    [privateDirectory, madeDirectory, own, bare] = make(temporaryBase, !import.meta.env?.VSCODE_BROWSER_EXT && process.platform !== 'win32');
    temporaryPath = path.join(privateDirectory, path.basename(target.replacementPath));
    // macOS, on every volume that keeps lists: the entries its folder hands
    // it are taken off through its descriptor before anything is made in it,
    // so what is made in it gets none. Then it is looked at once more: still
    // this account's, and empty.
    if (own === undefined) return;
    try {
      if (process.platform !== 'darwin') return;
      // Made with nothing handed down and read back with no entry: nothing to
      // take off. Otherwise as before.
      const cleared = bare === true ? true : clearedThroughDescriptor({ fd: own, path: privateDirectory });
      // With no entry on it, no other account can make it its own after this.
      const now = fs.fstatSync(own, { bigint: true });
      if (now.uid !== madeDirectory.uid) throw replaced(privateDirectory);
      // Owner-only again, where its mode was set to another before: a volume
      // that shows a mode as entries (NFSv4) changes it with the list.
      if ((now.mode & 0o777n) !== 0o700n) fs.fchmodSync(own, 0o700);
      if (cleared === false) {
        // Refused for on local APFS and HFS+ volumes, and where the kind of
        // the volume, read through the directory's own descriptor, is not
        // known. Elsewhere (a network volume) a list the save cannot take off
        // its own directory is saved with as on a volume that keeps none, and
        // said.
        const folder = path.dirname(target.replacementPath);
        const kind = volumeKinds.of(own);
        if (kind && (!kind.local || (kind.kind !== 'apfs' && kind.kind !== 'hfs'))) {
          // A server that keeps what the directory hands down, where no entry
          // left lets an account into the directory itself: the copy made in
          // it gets the list of the file it replaces (`keepAccessEntries`),
          // or a new file's, as on a volume that keeps none.
          if (!letsInOnlyWhatItHandsDown({ fd: own, path: privateDirectory })) {
            safeWarn(logger, `The access-control entries of the save's own directory in '${folder}' could not be taken off; it is saved as on a volume that keeps none.`);
          }
          return;
        }
        // Nothing was made in it yet: removed where it is still the one made.
        try {
          const now = fs.lstatSync(privateDirectory, { bigint: true });
          if (!now.isDirectory() || now.dev !== madeDirectory.dev || now.ino !== madeDirectory.ino || now.uid !== madeDirectory.uid) throw replaced(privateDirectory);
          fs.rmdirSync(privateDirectory);
        } catch (cleanupError) {
          throw new AggregateError([new Error(HANDED_DOWN), cleanupError], `Database save failed and temporary cleanup also failed: ${leftBehind(privateDirectory, cleanupError)}`);
        }
        privateDirectory = madeDirectory = undefined;
        throw new Error(HANDED_DOWN);
      }
      const directory = privateDirectory;
      if (cleared) assertHeldEmpty(fs, directory, own, madeDirectory, throughFirst(), cause => replaced(directory, cause));
      ownCleared = cleared;
    } finally {
      fs.closeSync(own);
    }
  };
  // This account's temporary folder as it really is: a link is followed
  // first, so that the folders looked at are the ones the files go through.
  const ownTemporary = (): string => {
    const given = (require('os') as typeof import('os')).tmpdir();
    try {
      return path.join(fs.realpathSync.native(given), `sqlite-explorer-save-${process.pid}-`);
    } catch (error) {
      throw new Error(`The temporary folder '${given}' cannot be used: ${(error as Error).message}`, { cause: error });
    }
  };
  if (inPlace) {
    [privateDirectory, madeDirectory] = make(ownTemporary());
    // A short name of its own: the target's could make this path too long for SQLite.
    temporaryPath = path.join(privateDirectory, 'snapshot.db');
  } else if (accessList.needsPrivateDirectory) {
    const folder = path.dirname(target.replacementPath);
    // An engine in another process is staged wherever another account can
    // rename. One in this process is handed a path through a descriptor
    // where there is one (below, at no cost), and is staged as well where
    // there is none.
    let openToOthers: string | undefined;
    // Whether the route is chosen here: an engine in this process that can be handed a path through a descriptor is routed below.
    const chosenHere = stage || !descriptorsReach(fs);
    if (stage) {
      openToOthers = othersCanRenameIn(fs, folder);
      othersKnown = true;
    } else if (chosenHere) {
      try {
        // macOS: with its look at the folders' entries. Elsewhere by owners and modes, every group counted.
        openToOthers = othersCanRenameIn(fs, folder, process.platform, process.platform === 'darwin' ? undefined : false);
      } catch {
        // Not known, so not trusted.
        openToOthers = folder;
      }
      othersKnown = process.platform === 'darwin';
    }
    othersCanRename = openToOthers !== undefined;
    // A folder on a volume that keeps rights the rule above cannot read is
    // staged as well, where the temporary folder can take the snapshot.
    let unseen: string | undefined;
    if (openToOthers === undefined && chosenHere) {
      try {
        unseen = rightsNotShownIn(fs, folder);
      } catch {
        // Not known, so not trusted.
        unseen = folder;
      }
      rightsUnseenIn = unseen;
    }
    inFolderFuse = !import.meta.env?.VSCODE_BROWSER_EXT && !onLinuxSmb(fs, folder) && onLinuxFuse(fs, folder);
    inFolder = inFolderFuse || (!import.meta.env?.VSCODE_BROWSER_EXT && onLinuxSmb(fs, folder));
    fromImage = image !== undefined && !stage && (inFolder || openToOthers !== undefined || unseen !== undefined);
    besideByEngine = engineOutput !== undefined && stage
      && (inFolder ? engineOutput.shared === true : openToOthers !== undefined || unseen !== undefined);
    // Room for the largest of the files it is made from or replaces, where they are known.
    const size = (file: string | undefined): bigint => {
      try {
        return file === undefined ? 0n : fs.statSync(file, { bigint: true }).size;
      } catch {
        return 0n;
      }
    };
    // The account's temporary folder, then folders of its own that other
    // accounts cannot fill: the session's runtime folder and the extension's
    // storage. The first in which no other account can rename, on a volume
    // whose rights the rule reads, with room for the snapshot, takes it. What
    // kept each from it is given back.
    const stageInOwnPlace = (): string[] => {
      const needed = [size(sourcePath) + size(sourcePath && `${sourcePath}-wal`), target.generation.exists ? size(target.replacementPath) : 0n]
        .reduce((most, each) => (each > most ? each : most));
      const reasons: string[] = [];
      for (const given of [undefined, ...[process.env.XDG_RUNTIME_DIR, stagingFolders.storage].filter((folder): folder is string => !!folder && path.isAbsolute(folder))]) {
        if (stageDirectory !== undefined) break;
        const storage = given !== undefined && given === stagingFolders.storage;
        let prefix: string;
        try {
          // The storage is made where it is not there yet; the runtime folder is the system's.
          if (storage) fs.mkdirSync(given!, { recursive: true, mode: 0o700 });
          prefix = given === undefined ? ownTemporary() : path.join(fs.realpathSync.native(given), `sqlite-explorer-save-${process.pid}-`);
          const place = path.dirname(prefix);
          const open = othersCanRenameIn(fs, place) ?? rightsNotShownIn(fs, place);
          if (open !== undefined) throw new Error(`Other accounts may be able to rename what is in '${open}'.`);
          // Before its room is counted, and only in a folder no other account can add names to.
          if (!othersCanAddNamesIn(fs, place)) removeOldStages(fs, place, logger);
          const free = fs.statfsSync(place, { bigint: true });
          if (free.bavail * free.bsize < needed) throw new Error(`'${place}' has room for ${free.bavail * free.bsize} bytes, and the copy can take ${needed}.`);
        } catch (error) {
          reasons.push(String(error));
          continue;
        }
        try {
          [stageDirectory, madeStage] = make(prefix);
        } catch (error) {
          // A directory that is not the one just made is no reason to write elsewhere.
          if (errorCode(error) === undefined) throw error;
          reasons.push(String(error));
        }
      }
      return reasons;
    };
    if (inFolder && !fromImage && !besideByEngine) {
      // Staged in a folder of this account's, then copied into the file made
      // in the destination's folder. Where none can take it, as on any other
      // volume whose rights are not shown.
      unseenOnly = openToOthers === undefined;
      const reasons = stageInOwnPlace();
      if (stageDirectory === undefined) {
        // As below: the account's own temporary folder as its owners and modes show it.
        const prefix = ownTemporary();
        if (othersCanRenameIn(fs, path.dirname(prefix)) === undefined) [stageDirectory, madeStage] = make(prefix);
      }
      if (stageDirectory === undefined) {
        safeWarn(logger, `The volume that holds '${folder}' keeps permissions the save cannot read, and no folder of this account's can take the save's copy, so it is made beside the destination (${reasons.join('; ')}).`);
        inFolder = false;
        besideOnUnseenVolume = true;
        makeBesideTarget();
      }
    } else if (openToOthers === undefined && unseen !== undefined && !fromImage && !besideByEngine) {
      unseenOnly = true;
      const reasons = stageInOwnPlace();
      // Where none can, the snapshot is written beside its destination, as on
      // any other volume, and the log says why.
      if (stageDirectory === undefined) {
        safeWarn(logger, `The volume that holds '${unseen}' keeps permissions the save cannot read, and no folder of this account's can take the save's copy, so it is made beside the destination (${reasons.join('; ')}).`);
        besideOnUnseenVolume = true;
        makeBesideTarget();
      }
    } else if (fromImage) {
      unseenOnly = openToOthers === undefined;
    } else if (besideByEngine) {
      unseenOnly = openToOthers === undefined;
      if (!inFolder) makeBesideTarget();
    } else if (openToOthers !== undefined) {
      // As above; where none of those folders can take it, the account's own
      // temporary folder as its owners and modes show it, and no other place
      // when that cannot be used.
      stageInOwnPlace();
      const prefix = ownTemporary();
      const open = stageDirectory === undefined ? othersCanRenameIn(fs, path.dirname(prefix)) : undefined;
      if (open !== undefined) {
        // "May": a folder whose access-control entries could not be read counts, too.
        throw new Error(`Other accounts may be able to rename what is in '${openToOthers}', which the destination is in or under, `
          + `and in '${open}', which the temporary folder '${path.dirname(prefix)}' is or is under, so the save cannot keep the `
          + 'database from them. Set TMPDIR to a folder that no other account can write, under folders none can write. '
          + 'On Linux a folder only its own group can write is told from a shared one by getfacl, which must be installed for that.');
      }
      if (stageDirectory === undefined) [stageDirectory, madeStage] = make(prefix);
    } else {
      makeBesideTarget();
    }
    engineMakes = engineOutput !== undefined && stage && (privateDirectory !== undefined || (inFolder && besideByEngine)) && stageDirectory === undefined;
  }
  // Everything below reaches the snapshot through the private directory's
  // name, so it must still be the directory made above.
  const assertStill = (directoryPath: string | undefined, made: Made | undefined): void => {
    if (directoryPath === undefined || made === undefined) return;
    const now = fs.lstatSync(directoryPath, { bigint: true });
    // Its owner as well: a filesystem can give a removed directory's number
    // to the next one made.
    if (!now.isDirectory() || now.dev !== made.dev || now.ino !== made.ino || now.uid !== made.uid) {
      throw replaced(directoryPath);
    }
  };
  const assertPrivateDirectory = (): void => assertStill(privateDirectory, madeDirectory);
  // Where the private directory's name no longer leads to it (a folder on the
  // way was renamed), the same directory reached without that name, with what
  // removes from inside it: on macOS by its number (/.vol, on volumes that
  // resolve one) and the helper process, on Linux opened through the
  // destination's folder the save holds and looked at through that
  // descriptor. Undefined where the name leads to it; the name's own failure
  // where it is not found either way.
  // `remove` answers whether the file was in the directory made.
  const movedDirectory = (): { remove(name: string): Promise<boolean>; rmdir(): void; close(): void } | undefined => {
    try {
      assertPrivateDirectory();
      return undefined;
    } catch (error) {
      const made = madeDirectory!;
      if (process.platform === 'darwin') {
        const at = reachedWithoutNames(fs, made);
        if (at === undefined) throw error;
        return {
          remove: async (name) => {
            const there = isThere(fs, `${at}/${name}`);
            if (snapshotMade !== undefined) dropRefusalQuietly(fs, `${at}/${name}`, snapshotMade);
            if (!await removeFileInside(at, made, name)) throw error;
            return there;
          },
          rmdir: () => fs.rmdirSync(at),
          close: () => undefined
        };
      }
      const folder = reachedWithoutNames(fs, target.folder, directory?.fd);
      if (folder === undefined) throw error;
      const named = `${folder}/${path.basename(privateDirectory!)}`;
      let fd: number;
      try {
        fd = fs.openSync(named, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
      } catch {
        throw error;
      }
      const opened = fs.fstatSync(fd, { bigint: true });
      if (opened.dev !== made.dev || opened.ino !== made.ino || opened.uid !== made.uid) {
        fs.closeSync(fd);
        throw error;
      }
      return {
        remove: async (name) => {
          const there = isThere(fs, `/proc/self/fd/${fd}/${name}`);
          fs.rmSync(`/proc/self/fd/${fd}/${name}`, { force: true });
          return there;
        },
        // Only an empty directory, and only where its name still leads to the one held.
        rmdir: () => {
          assertStill(named, made);
          fs.rmdirSync(named);
        },
        close: () => fs.closeSync(fd)
      };
    }
  };
  // The private directory and a file this save made in it have the same
  // owner: each filesystem reports both owners its own way, but the same way.
  const assertOwned = (file: { uid: bigint }): void => {
    if (!inPlace && madeDirectory !== undefined && madeDirectory.uid !== file.uid) throw replaced(privateDirectory);
  };
  // Before a snapshot gets a mode wider than owner-only: it is where the
  // destination is, in the directory made here, under its name.
  const assertSnapshotInPlace = (snapshot: { dev: bigint; ino: bigint }): void => {
    assertTargetUnchanged(fs, target);
    // In the destination's folder, under its name, as the server has it.
    if (inFolder) {
      if (!holdsUnder(temporaryPath, snapshot)) throw movedInFolder();
      return;
    }
    assertPrivateDirectory();
    if (privateDirectory === undefined || inPlace) return;
    let there: { dev: bigint; ino: bigint };
    try {
      there = fs.lstatSync(temporaryPath, { bigint: true });
    } catch (error) {
      // Made, and not there: it was made somewhere else.
      throw replaced(privateDirectory, error);
    }
    if (there.dev !== snapshot.dev || there.ino !== snapshot.ino) throw replaced(privateDirectory);
  };
  // Linux, where another account can rename in the destination's folder:
  // the snapshot's file is made and looked at through a descriptor of the
  // private directory. The descriptor is the directory made above, by
  // device, number and owner, or the save stops. Whether such paths work
  // here is decided before the file is made, from the descriptor's own
  // entry, which answers the same once the directory is removed: after that
  // a create that fails fails the save, and nothing is tried by name
  // instead. Where they do not work, the file is made by a helper process
  // from inside the directory (`makeFileInside`), and renamed onto the
  // destination by one from there as well (`renameFromInside`).
  let heldDirectory: number | undefined;
  // Whether `temporaryPath` goes through that descriptor. Until it does, it
  // is a path by name, and what is under a name is not this save's to remove.
  let throughDescriptor = false;
  // How the snapshot's file came to be, for the cleanup after a failure: made
  // by the helper process, which another one removes from inside the
  // directory (`removeFileInside`), or by the engine, at the path it was
  // handed. A file made neither way is not looked for.
  let madeInside = false;
  let handedToEngine = false;
  const reachThroughDescriptor = (): boolean => {
    if (process.platform !== 'linux' || !stagedSnapshotAccess.throughDescriptor) return false;
    if (privateDirectory === undefined || madeDirectory === undefined) return false;
    try {
      heldDirectory = fs.openSync(privateDirectory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    } catch (error) {
      // A link, or nothing, where the directory was.
      if (['ELOOP', 'ENOTDIR', 'ENOENT', 'EACCES'].includes(errorCode(error) ?? '')) throw replaced(privateDirectory, error);
      throw error;
    }
    const opened = fs.fstatSync(heldDirectory, { bigint: true });
    if (opened.dev !== madeDirectory.dev || opened.ino !== madeDirectory.ino || opened.uid !== madeDirectory.uid) {
      throw replaced(privateDirectory);
    }
    const through = `/proc/self/fd/${heldDirectory}`;
    let entry: { dev: bigint; ino: bigint } | undefined;
    try {
      entry = fs.statSync(through, { bigint: true });
    } catch {
      // No /proc here.
    }
    // No /proc here: the caller goes another way.
    if (entry === undefined || entry.dev !== opened.dev || entry.ino !== opened.ino) return false;
    // In the folder the destination's path resolved to, before anything is
    // made in it.
    const parent = fs.lstatSync(`${through}/..`, { bigint: true });
    if (parent.dev !== target.folder.dev || parent.ino !== target.folder.ino) throw replaced(privateDirectory);
    temporaryPath = path.join(through, path.basename(temporaryPath));
    throughDescriptor = true;
    return true;
  };
  // Whether the filesystem keeps a mode it is given, told by the empty file
  // open at `fd`: one that derives modes (FAT, a share mounted with fixed
  // modes) gives every directory the same, whoever made it. A file it does
  // not take the mode for is given back the one it had. The mode tried lets
  // no other account read or write: the file can be the snapshot's own copy.
  const keepsModes = import.meta.env?.VSCODE_BROWSER_EXT ? (_fd: number, _was: bigint): boolean => false : (fd: number, was: bigint): boolean => {
    try {
      fs.fchmodSync(fd, 0o601);
    } catch {
      return false;
    }
    const now = fs.fstatSync(fd, { bigint: true }).mode;
    const kept = (now & 0o777n) === 0o601n;
    // Given back either way: the file can be the snapshot's own copy.
    if (now !== was) {
      try {
        fs.fchmodSync(fd, Number(was & 0o7777n));
      } catch (error) {
        // What the filesystem gives it, as for any file it makes; one that took a mode takes its own back.
        if (kept) throw error;
      }
    }
    return kept;
  };
  // Linux, through the private directory's descriptor: whether a directory
  // made 0700 in it comes out a directory of `owner` with the group and
  // other bits `bits`, as on a filesystem that gives new directories bits
  // of its own. Never on the kernel's own filesystems, which give none.
  // Without such a path nothing is made: false where the folder's filesystem
  // gives a new directory nothing of its own (the kernel's on Linux, the
  // system volume's kind on macOS), undefined elsewhere.
  // Set once a directory made inside the private directory has been looked at.
  let probedInside = false;
  const newDirectoryGets = import.meta.env?.VSCODE_BROWSER_EXT ? (_bits: bigint, _owner: bigint): boolean | undefined => undefined : (bits: bigint, owner: bigint): boolean | undefined => {
    if (!throughDescriptor) {
      const folder = path.dirname(target.replacementPath);
      return (process.platform === 'darwin' ? onSystemKindOfVolume(fs, folder, target.folder.dev) : givesModesAsMade(fs, folder, target.folder.dev)) ? false : undefined;
    }
    if (givesModesAsMade(fs, path.dirname(temporaryPath))) return false;
    const inside = `${temporaryPath}.d`;
    try {
      fs.mkdirSync(inside, 0o700);
    } catch {
      return false;
    }
    let gets = false;
    try {
      const found = fs.lstatSync(inside, { bigint: true });
      probedInside = true;
      gets = found.isDirectory() && found.uid === owner && (found.mode & 0o077n) === bits;
    } finally {
      try {
        fs.rmdirSync(inside);
      } catch (error) {
        // A refusal follows anyway; otherwise the save stops here.
        if (gets) throw error;
      }
    }
    return gets;
  };
  // Whether the entries the private directory hands down were compared with
  // its folder's and found alike (`takeOffBits`).
  let handedDownAlike = false;
  // Linux, through the private directory's descriptor, where a directory made
  // inside it came out without the group and other bits the private directory
  // has: those bits are taken off, provided the directory hands down what its
  // folder does, and that afterwards it is still the directory made here, with
  // its set-group-ID bit as it was, no group or other bit, and nothing in it
  // but the file open at `made`, under the snapshot's name. False where any of
  // that does not hold.
  const takeOffBits = import.meta.env?.VSCODE_BROWSER_EXT ? (_made: number): boolean => false : (made: number): boolean => {
    if (heldDirectory === undefined || madeDirectory === undefined || privateDirectory === undefined || !probedInside) return false;
    if (handsDownAsItsFolder(heldDirectory, folderHeld()) !== true) return false;
    handedDownAlike = true;
    const isMade = (stats: { dev: bigint; ino: bigint; uid: bigint }): boolean =>
      stats.dev === madeDirectory!.dev && stats.ino === madeDirectory!.ino && stats.uid === madeDirectory!.uid;
    const before = fs.fstatSync(heldDirectory, { bigint: true });
    if (!isMade(before)) throw replaced(privateDirectory);
    try {
      fs.fchmodSync(heldDirectory, Number(before.mode & 0o7700n));
    } catch {
      return false;
    }
    const after = fs.fstatSync(heldDirectory, { bigint: true });
    if (!isMade(after)) throw replaced(privateDirectory);
    if ((after.mode & 0o077n) !== 0n || (after.mode & 0o2000n) !== (madeDirectory.mode & 0o2000n)) return false;
    const file = fs.fstatSync(made, { bigint: true });
    let named: { dev: bigint; ino: bigint };
    try {
      named = fs.lstatSync(temporaryPath, { bigint: true });
    } catch {
      return false;
    }
    if (file.nlink !== 1n || named.dev !== file.dev || named.ino !== file.ino) return false;
    const names = fs.readdirSync(path.dirname(temporaryPath));
    return names.length === 1 && names[0] === path.basename(temporaryPath);
  };
  // Where another account can rename on the way to the destination, before
  // the snapshot holds anything: no other account may enter the private
  // directory, and it gives what is made in it what the destination's folder
  // gives a file made there. Its owner, its group and whether this filesystem
  // keeps the modes it is given are told by a file made in it (`made`, a
  // descriptor). An engine in this process has made none yet: where the
  // directory does not answer as one made here, an empty one is made and
  // removed through the descriptor.
  const assertGivesAsItsFolder = import.meta.env?.VSCODE_BROWSER_EXT ? (_made?: number): void => undefined : (made?: number): void => {
    if (madeDirectory === undefined) return;
    // One made here has no group or other bit where modes are kept.
    const othersIn = (madeDirectory.mode & 0o077n) !== 0n;
    // A set-group-ID directory gives what is made in it its own group: only
    // the folder's, and only where the folder gives it as well.
    const setGroup = 0o2000n;
    const mine = (madeDirectory.mode & setGroup) !== 0n;
    const its = (target.folder.mode & setGroup) !== 0n;
    if ((mine && !its) || ((mine || its) && madeDirectory.gid !== target.folder.gid)) throw replaced(privateDirectory);
    // Where a new directory always takes its folder's group, one with another
    // group was not made here.
    if (!mine && madeDirectory.gid !== target.folder.gid && givesFolderGroup(fs, path.dirname(target.replacementPath), target.folder.dev)) {
      throw replaced(privateDirectory);
    }
    let probe: number | undefined;
    if (made === undefined && (othersIn || madeDirectory.uid !== BigInt(process.geteuid!()) || (its && !mine))) {
      try {
        probe = made = fs.openSync(temporaryPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
      } catch (error) {
        // Through a descriptor only a directory removed since has no room for a new name.
        if (errorCode(error) === 'ENOENT') throw replaced(privateDirectory, error);
        throw error;
      }
    }
    try {
      if (made !== undefined) {
        const file = fs.fstatSync(made, { bigint: true });
        assertOwned(file);
        // In a set-group-ID folder, what is made in it has the folder's group.
        if (its && file.gid !== target.folder.gid) throw replaced(privateDirectory);
        // Where modes are kept, the directory's bits must be the ones a new
        // directory gets there, or, where a directory made inside it was
        // looked at and the file made in it has none, be taken off.
        if (othersIn && keepsModes(made, file.mode) && newDirectoryGets(madeDirectory.mode & 0o077n, file.uid) === false) {
          if ((file.mode & 0o077n) !== 0n || !takeOffBits(made)) throw replaced(privateDirectory);
        }
      }
    } finally {
      if (probe !== undefined) {
        fs.closeSync(probe);
        // Empty, under the snapshot's own name: the engine makes its file there afresh.
        fs.unlinkSync(temporaryPath);
      }
    }
    // The entries it hands down, read with the folder's through both
    // descriptors (Linux, which holds the directory's already).
    // On macOS its entries were taken off and looked at when it was made.
    if (heldDirectory === undefined) return;
    const opened = fs.fstatSync(heldDirectory, { bigint: true });
    if (opened.dev !== madeDirectory.dev || opened.ino !== madeDirectory.ino || opened.uid !== madeDirectory.uid) throw replaced(privateDirectory);
    const alike = handedDownAlike || handsDownAsItsFolder(heldDirectory, folderHeld());
    if (alike === false) throw replaced(privateDirectory);
    if (alike === undefined) safeWarn(logger, 'The access-control entries the save\'s temporary directory hands down could not be compared with its folder\'s.');
  };
  const removeStage = (): void => {
    if (stageDirectory === undefined) return;
    assertStill(stageDirectory, madeStage);
    fs.rmSync(stageDirectory, { recursive: true, force: true });
  };
  let temporary: NodeFileHandle | undefined;
  let directory: NodeFileHandle | undefined;
  // Linux: the destination's folder held by a descriptor that only names it,
  // where this account may not read it, for what it hands down.
  let named: number | undefined;
  // The destination's folder as held open, when it is the one the
  // destination's path resolved to; undefined where it could not be opened.
  const folderHeld = (): number | undefined => {
    const fd = directory?.fd ?? named;
    if (fd === undefined) return undefined;
    const held = fs.fstatSync(fd, { bigint: true });
    if (held.dev !== target.folder.dev || held.ino !== target.folder.ino) throw new Error(TARGET_CHANGED);
    return fd;
  };
  let ownershipFailure: OwnershipPreservationFailure | undefined;
  let renamed = false;
  // The copy's number once the rename by name has put it in place, as a
  // descriptor held across the rename shows it (`renameHoldingCopy`).
  let arrived: { dev: bigint; ino: bigint } | undefined;
  try {
    // Held from here, so that the finally below lets it go.
    if (stageDirectory !== undefined) heldStages.add(stageDirectory);
    // Opened before the engine writes and kept until the end: for the flush
    // after the rename, and because FAT gives a folder a new number once
    // nothing holds it in memory (measured on Linux: 101, then 104 after a
    // cache drop), which the target check would take for another folder.
    try {
      directory = await fs.promises.open(path.dirname(target.replacementPath), fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0));
    } catch {
      // Directory fsync is a post-rename durability enhancement. Unsupported
      // platforms are reported after commit rather than misreported as failure.
      try {
        if (process.platform === 'linux') named = fs.openSync(path.dirname(target.replacementPath), 0o10000000 | fs.constants.O_DIRECTORY);
      } catch {
        // Not held at all: nothing it hands down is read.
      }
    }
    // The engine creates the snapshot at this new path: native VACUUM INTO
    // with SQLite's default file mode, WASM with `mode`. An existing target's
    // bytes stay owner-only until its own mode is restored below, and a new
    // target gets the umask default the renamed file would have had anyway.
    if (engineMakes) {
      // The engine (native) makes its file itself, through a descriptor of
      // the private directory, and writes it through the file's own: the
      // path it is handed is the private directory's by name, which it maps
      // to what it keeps (sqlite_explorer_output_make).
      const named = temporaryPath;
      // Owner-only until it is complete where it would have been staged, and
      // where its directory's entries were taken off (macOS); elsewhere with
      // the mode SQLite makes its own file with.
      const mode = besideByEngine || ownCleared ? 0o600 : 0o644;
      const mask = fileCreationMask(fs, (_level, message, error) => safeWarn(logger, message, error));
      handedToEngine = true;
      // On an SMB or FUSE volume in the destination's own folder, the one its path resolved to.
      const made = inFolder
        ? await engineOutput!.make(path.dirname(target.replacementPath), target.folder, path.basename(named), mode, true)
        : await engineOutput!.make(privateDirectory!, madeDirectory!, path.basename(named), mode);
      let released = false;
      // macOS: the file, open here while the engine writes it. exFAT and FAT
      // give an empty file another number at its first write.
      let held: number | undefined;
      let written: import('node:fs').BigIntStats | undefined;
      try {
        if (made === 'changed') throw inFolder ? new Error(TARGET_CHANGED) : replaced(privateDirectory);
        engineFile = made;
        if (inFolder) inFolderFile = made;
        // By name, before a byte is written: the directory under the name is
        // the one made here, and the file under the name in it is the one the
        // engine made.
        assertPrivateDirectory();
        let there: { dev: bigint; ino: bigint; uid: bigint };
        try {
          there = fs.lstatSync(named, { bigint: true });
        } catch (error) {
          throw lost(error);
        }
        if (there.dev !== made.dev || there.ino !== made.ino || (inFolder && !holdsUnder(named, made))) throw lost();
        assertOwned(there);
        if (process.platform === 'darwin' && !inFolder) {
          try {
            held = fs.openSync(named, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
          } catch (error) {
            throw lost(error);
          }
          const opened = fs.fstatSync(held, { bigint: true });
          if (opened.dev !== made.dev || opened.ino !== made.ino) throw lost();
        }
        if (!target.metadata && ownCleared) widen = 0o644 & ~mask;
        await writeTemporary(named, 0o600);
        released = true;
        await engineOutput!.release(named);
        if (held !== undefined) engineFile = written = fs.fstatSync(held, { bigint: true });
      } finally {
        if (held !== undefined) closeHere(fs, held);
        if (!released) {
          try {
            await engineOutput!.release(named);
          } catch (error) {
            safeWarn(logger, 'The native engine could not let go of the save\'s copy.', error);
          }
        }
      }
      assertPrivateDirectory();
      signal?.throwIfAborted();
      // Where it would have been staged: from here on through the private
      // directory's descriptor, or from inside it, as a staged copy is.
      if (besideByEngine) {
        assertTargetUnchanged(fs, target);
        if (!inFolder && !reachThroughDescriptor()) madeInside = true;
      }
      try {
        temporary = await fs.promises.open(temporaryPath, fs.constants.O_RDWR | fs.constants.O_NOFOLLOW);
      } catch (error) {
        throw lost(error);
      }
      const created = await temporary.stat({ bigint: true });
      // macOS 15, FAT32: a file shows the number it had while it was empty,
      // one below zero, until nothing has it open. Its size and times tell it
      // then; its last close can move the time of its last change on. Only on
      // such a volume, which keeps no permissions.
      const renumbered = written !== undefined && written.ino < 0n && created.ino > 0n && created.isFile()
        && created.size === written.size && created.mtimeNs >= written.mtimeNs && created.birthtimeNs === written.birthtimeNs
        && volumeKinds.of(temporary.fd)?.kind === 'msdos';
      // A check only: the file under the name is the very file the engine made.
      if (created.dev !== engineFile!.dev || (created.ino !== engineFile!.ino && !renumbered)) throw lost();
      if (besideByEngine) {
        assertSnapshotInPlace(created);
        assertOwned(created);
        // Linux, a new file: what a file the engine made in the folder would
        // have got, as for a staged copy.
        let given = 0o644 & ~mask;
        if (process.platform === 'linux' && !target.metadata) {
          const held = folderHeld();
          const asMade = held !== undefined && givesModesAsMade(fs, `/proc/self/fd/${held}`);
          if (asMade) {
            given = handedDownMode(fs, target, held, BigInt(given | (0o644 & mask))) ?? given;
          } else if (throughDescriptor) {
            const probe = path.join(path.dirname(temporaryPath), '.mode');
            const opened = fs.openSync(probe, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW, 0o644);
            try {
              given = Number(fs.fstatSync(opened).mode & 0o777);
            } finally {
              fs.closeSync(opened);
              fs.unlinkSync(probe);
            }
          } else if (inFolder) {
            given = modeMadeInFolder(0o644) ?? given;
          }
        }
        assertGivesAsItsFolder(temporary.fd);
        if (!target.metadata && ownCleared) {
          widen = given;
        } else if (!target.metadata) {
          // Wider than owner-only only where it was meant to go.
          assertSnapshotInPlace(created);
          try {
            await temporary.chmod(given);
          } catch (error) {
            // A filesystem that keeps no modes (FAT) has given the file the one it can have.
            safeWarn(logger, 'The new database keeps the mode its filesystem gave it.', error);
          }
        }
      }
    } else if (stageDirectory === undefined && !fromImage) {
      // An engine in this process (`stage` is false) can be given a path
      // through this process's descriptor, so its snapshot is made in the
      // directory itself too. When the folders cannot be looked at, that
      // route is the one that needs no answer.
      if (!stage && !inPlace && privateDirectory !== undefined && process.platform === 'linux') {
        let open = true;
        try {
          // Every group counts here: this route costs nothing, so none needs to be told apart. So does
          // a volume whose rights the rule cannot read, unless the save was already routed beside its
          // destination for it.
          const folder = path.dirname(target.replacementPath);
          open = othersCanRenameIn(fs, folder, process.platform, false) !== undefined
            || (!besideOnUnseenVolume && rightsNotShownIn(fs, folder) !== undefined);
        } catch {
          // Taken as open to others.
        }
        // Chosen above because such paths work here: without one the engine would make its file by name.
        if (open && !reachThroughDescriptor()) throw new Error('The save could not reach its temporary directory through a descriptor.');
        if (throughDescriptor) assertGivesAsItsFolder();
      }
      try {
        handedToEngine = true;
        // Where its directory's entries were taken off (macOS), what another
        // program writes there by name is made here first, owner-only and
        // empty, for it to write into; it and an engine in this process write
        // a new file owner-only too, which gets its mode once it has its
        // entries.
        if (stage && ownCleared) fs.closeSync(fs.openSync(temporaryPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600));
        if (!target.metadata && ownCleared) widen = (stage ? 0o644 : 0o666) & ~fileCreationMask(fs, (_level, message, error) => safeWarn(logger, message, error));
        await writeTemporary(temporaryPath, target.metadata || ownCleared ? 0o600 : 0o666);
      } catch (error) {
        if (throughDescriptor && errorCode(error) === 'ENOENT') throw replaced(privateDirectory, error);
        throw error;
      }
      assertPrivateDirectory();
      signal?.throwIfAborted();
      temporary = await fs.promises.open(temporaryPath, 'r+');
    } else {
      const stagedPath = stageDirectory === undefined ? undefined : path.join(stageDirectory, 'snapshot.db');
      if (stagedPath !== undefined) try {
        await writeTemporary(stagedPath, target.metadata ? 0o600 : 0o666);
      } catch (error) {
        // Where it was writing, which is not the destination's folder: a
        // full temporary folder stops a save into another one. A cancelled
        // save is told by its error, which is passed on as it is.
        let cancelled = false;
        try {
          signal?.throwIfAborted();
        } catch {
          cancelled = true;
        }
        if (cancelled || !(error instanceof Error)) throw error;
        // A new error: the engine may keep its own and throw it again.
        const told = new Error(`${error.message} (the snapshot is written in '${stageDirectory}' first)`, { cause: error });
        told.name = error.name;
        throw Object.assign(told, error);
      }
      signal?.throwIfAborted();
      const staged = stagedPath === undefined ? undefined : await fs.promises.open(stagedPath, 'r');
      try {
        // From the image: the mode the engine's own file would have been made with.
        const made = staged ? (await staged.stat()).mode & 0o777
          : target.metadata ? 0o600 : 0o666 & ~fileCreationMask(fs, (_level, message, error) => safeWarn(logger, message, error));
        // Linux, a new file in a folder that hands down entries, on the
        // kernel's own filesystems, where the umask then does not apply: what
        // the umask took from the engine's file (SQLite makes it 0644, this process 0666) comes
        // back, within what the folder hands down. Elsewhere a FUSE program or
        // a server may apply the umask, and the file keeps the mode it has.
        const held = folderHeld();
        const asMade = held !== undefined && givesModesAsMade(fs, `/proc/self/fd/${held}`);
        let given = process.platform === 'linux' && !target.metadata && asMade
          ? handedDownMode(fs, target, held, BigInt(made | (stage ? 0o644 : 0o666) & fileCreationMask(fs, (_level, message, error) => safeWarn(logger, message, error)))) ?? made
          : made;
        // The engine took its time: the destination's folder is still the one resolved.
        assertTargetUnchanged(fs, target);
        if (!inFolder) makeBesideTarget();
        if (process.platform === 'linux' && !target.metadata && !asMade && inFolder) {
          // Linux, a new file on such a volume: what one the engine made in the
          // destination's folder would have got there.
          given = modeMadeInFolder(stage ? 0o644 : 0o666) ?? given;
        } else if (process.platform === 'linux' && !target.metadata && !asMade && reachThroughDescriptor()) {
          // Linux, a new file on a volume where a server or a program decides
          // what a new file gets (NFS, SMB, FUSE): what one the engine made in
          // the folder would have got, seen on a file made as the engine makes
          // its own in the private directory, which has from the folder what a
          // file there has. The copy stays owner-only until it is complete.
          const probe = path.join(path.dirname(temporaryPath), '.mode');
          const opened = fs.openSync(probe, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW, stage ? 0o644 : 0o666);
          try {
            given = Number(fs.fstatSync(opened).mode & 0o777);
          } finally {
            fs.closeSync(opened);
            fs.unlinkSync(probe);
          }
        }
        // Created here, owner-only, and never in place of something else.
        if (inFolder) {
          // In the destination's folder, through the folder held where it can be.
          temporary = await fs.promises.open(throughFolder(temporaryPath), fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
          const opened = await temporary.stat({ bigint: true });
          inFolderFile = { dev: opened.dev, ino: opened.ino };
        } else if (reachThroughDescriptor()) {
          try {
            temporary = await fs.promises.open(temporaryPath, 'wx+', 0o600);
          } catch (error) {
            // Through a descriptor only a directory removed since has no room for a new name.
            if (errorCode(error) === 'ENOENT') throw replaced(privateDirectory, error);
            throw error;
          }
        } else {
          // No path through a descriptor here: a helper process makes the
          // file from inside the directory. The file opened by name is this
          // save's only if it is that very file.
          let inside: Awaited<ReturnType<typeof makeFileInside>> | 'by name';
          try {
            inside = await makeFileInside(privateDirectory!, madeDirectory!, path.basename(temporaryPath), undefined, target.folder);
          } catch (error) {
            // Where only the volume's kind chose this route, a helper that
            // could not be started leaves the file to be made by name, as on
            // any other volume.
            if (!unseenOnly || !helperNotStarted(error)) throw error;
            safeWarn(logger, 'The save could not run its helper process, so its copy is made beside the destination by name.', error);
            inside = 'by name';
          }
          if (inside === 'by name') {
            temporary = await fs.promises.open(temporaryPath, 'wx+', 0o600);
          } else {
            if (inside === undefined) throw replaced(privateDirectory);
            madeInside = true;
            try {
              temporary = await fs.promises.open(temporaryPath, fs.constants.O_RDWR | fs.constants.O_NOFOLLOW);
            } catch (error) {
              // Not under the name: the name leads elsewhere by now.
              throw replaced(privateDirectory, error);
            }
            const opened = await temporary.stat({ bigint: true });
            if (opened.dev !== inside.dev || opened.ino !== inside.ino) throw replaced(privateDirectory);
          }
        }
        const created = await temporary.stat({ bigint: true });
        // Before it holds anything, in one step: the directory under the name
        // is the one made above, and the file under the name in it is this
        // very file.
        assertSnapshotInPlace(created);
        assertOwned(created);
        assertGivesAsItsFolder(temporary.fd);
        const chunk = Buffer.alloc(1024 * 1024);
        const read = staged ? async (at: number) => (await staged.read(chunk, 0, chunk.length, at)).bytesRead : async (at: number) => {
          const part = image!.subarray(at, at + chunk.length);
          chunk.set(part);
          return part.length;
        };
        for (let at = 0, count; (count = await read(at)) > 0; at += count) {
          // A write can take fewer bytes than it was given, and say so without failing.
          for (let done = 0; done < count;) {
            signal?.throwIfAborted();
            const wrote = (await temporary.write(chunk, done, count - done, at + done)).bytesWritten;
            if (wrote === 0) throw new Error('The snapshot could not be copied beside its destination');
            done += wrote;
          }
        }
        if (!target.metadata && ownCleared) {
          widen = given;
        } else if (!target.metadata) {
          // Wider than owner-only only where it was meant to go.
          assertSnapshotInPlace(created);
          try {
            await temporary.chmod(given);
          } catch (error) {
            // A filesystem that keeps no modes (FAT) has given the file the one it can have.
            safeWarn(logger, 'The new database keeps the mode its filesystem gave it.', error);
          }
        }
      } finally {
        await staged?.close();
      }
    }
    const temporaryStats = await temporary.stat({ bigint: true });
    snapshotMade = { dev: temporaryStats.dev, ino: temporaryStats.ino };
    if (!temporaryStats.isFile() || temporaryStats.size === 0n) {
      throw new Error('Database engine produced an invalid empty snapshot');
    }
    assertOwned(temporaryStats);
    // Copied into the target, which keeps what it has: the snapshot keeps the
    // owner and mode it was made with, so that it can be read and written.
    if (intoUnknown) withSecondPage(temporaryPath);
    else if (target.metadata) {
      // The destination's own mode can be wider than owner-only: not before
      // the snapshot is known to be where the destination is.
      assertSnapshotInPlace(temporaryStats);
      // What a mode does not carry: the access-control entries of the file
      // this one replaces (`posixAccessEntries.ts`). Before the snapshot's
      // change time is remembered below, since setting them moves it. Between
      // its owner and its mode, as for the paged save's copy: so that the mode
      // can have the group bits the entries decide, and on macOS so that it is
      // not wider than owner-only before it has them.
      const generation = target.generation;
      const snapshotFile = { fd: temporary.fd, path: temporaryPath };
      ownershipFailure = await restoreTemporaryMetadata(temporary, target.metadata, !inPlace && generation.exists ? () => keepAccessEntries(
        fs,
        { path: target.replacementPath, dev: generation.fingerprint.dev, ino: generation.fingerprint.ino },
        snapshotFile,
        () => {
          // Looked at once for the route, where it was: each look starts a program on macOS. A volume
          // whose rights a server keeps counts as a folder others may change: its owners and modes do not say.
          if (othersKnown) return othersCanRename || rightsUnseenIn !== undefined;
          try {
            return othersCanRenameIn(fs, path.dirname(target.replacementPath)) !== undefined || rightsNotShownIn(fs, path.dirname(target.replacementPath)) !== undefined;
          } catch {
            // Not known, so not trusted.
            return true;
          }
        },
        (message, error) => safeWarn(logger, message, error)
      ) : undefined, (message) => safeWarn(logger, message));
    } else if (!import.meta.env?.VSCODE_BROWSER_EXT && ownCleared) {
      // A new file made where its entries were taken off (macOS): the list a
      // file made in the destination's folder gets, read through the folder
      // held, the one the path resolved to.
      const notGiven = 'The new database could not be given the access-control entries of its folder.';
      const folderPath = path.dirname(target.replacementPath);
      // Held with O_SEARCH where this account may not read it: its list is read all the same.
      let searched: number | undefined;
      let given: boolean | null | undefined;
      try {
        let held = folderHeld();
        if (held === undefined) {
          try {
            searched = fs.openSync(folderPath, 0x40100000);
          } catch {
            // Not held: nothing it hands down is read.
          }
          if (searched !== undefined) {
            const now = fs.fstatSync(searched, { bigint: true });
            if (now.dev !== target.folder.dev || now.ino !== target.folder.ino) throw new Error(TARGET_CHANGED);
            held = searched;
          }
        }
        given = held === undefined ? undefined : givenWhatItsFolderGives({ fd: held, path: folderPath }, { fd: temporary.fd, path: temporaryPath }, () => !closedToOthers(fs, folderPath));
      } finally {
        if (searched !== undefined) fs.closeSync(searched);
      }
      if (given === false) {
        // Its list lacks an entry of the folder's that refuses: it gets none,
        // and only its owner may use it, so no account that entry refuses
        // gets in.
        if (!withoutEntries({ fd: temporary.fd, path: temporaryPath })) throw new Error(notGiven);
        assertSnapshotInPlace(temporaryStats);
        await temporary.chmod(0o600);
        safeWarn(logger, `${notGiven} Only its owner may use it.`);
      } else if (!given) {
        safeWarn(logger, notGiven);
      }
      if (widen !== undefined && given !== false) {
        assertSnapshotInPlace(temporaryStats);
        await temporary.chmod(widen);
      }
    }
    await temporary.sync();
    const expectedTemporary = fingerprint(await temporary.stat({ bigint: true }));
    // For a copy into the target, what the snapshot holds is compared with what the target holds afterwards.
    const snapshotContent: { sha256?: string } = {};
    const committedContentSha256 = replacingOpenedSource
      ? hashFileDescriptor(fs, temporary.fd, expectedTemporary, inPlace ? snapshotContent : undefined)
      : undefined;
    // On an SMB or FUSE volume it stays open until it is in place: the files
    // the server has under its names then are compared with it.
    if (!inFolder) {
      await temporary.close();
      temporary = undefined;
    }
    signal?.throwIfAborted();

    let writeLock: PagedSaveWriteLock | undefined;
    let primaryError: unknown;
    try {
      if (target.requiresWriteLock) {
        // Preserve the actionable hot-WAL diagnosis. The same check is repeated
        // after locking because this preliminary read is not a commit gate.
        assertNoWalFrames(fs, target.replacementPath);
        // The file the lock is taken on is the one resolved (an existing
        // destination: the only kind with SQLite's header).
        const resolved = target.generation.exists ? target.generation.fingerprint : undefined;
        writeLock = await patiently(() => {
          signal?.throwIfAborted();
          assertTargetIsResolvedFile(fs, target);
          return acquireSqliteWriteLock(target.replacementPath, resolved && {
            dev: resolved.dev,
            ino: resolved.ino,
            folder: target.folder,
            changed: TARGET_CHANGED,
            warn: (message, error) => safeWarn(logger, message, error),
            signal,
            beforeEachAttempt: () => {
              signal?.throwIfAborted();
              assertTargetIsResolvedFile(fs, target);
            }
          });
        }, undefined, signal);
      }
      const assertReady = (): void => {
        assertPrivateDirectory();
        assertTargetUnchanged(fs, target);
        if (target.requiresWriteLock) assertNoWalFrames(fs, target.replacementPath, writeLock?.beside?.());
        // Written into, an empty file is opened by SQLite, which removes what is beside one that has no pages.
        else if (!inPlace) assertNothingBesideNewName(fs, target.replacementPath);
        const currentTemporary = fingerprint(
          fs.lstatSync(temporaryPath, { bigint: true })
        );
        if (!sameFingerprint(expectedTemporary, currentTemporary)) {
          throw new Error('Temporary database snapshot changed before rename');
        }
        if (inFolder && !holdsUnder(temporaryPath, snapshotMade)) throw movedInFolder();
      };

      if (writeLock && (writeLock.releaseBeforeRename || inPlace)) {
        // Windows cannot rename over SQLite's open handle, and the copy into
        // an existing file takes this lock for itself: check under the lock,
        // let it go, and check again with the commit below.
        await writeLock.confirm?.();
        assertReady();
        const lock = writeLock;
        writeLock = undefined;
        await lock.release();
      }

      // Every check runs again with each attempt, right before its rename.
      // Only Windows refuses a rename for a moment, and there the lock is
      // gone by now; any program that could change the file between two
      // attempts has it open, which is what refuses the rename.
      const beforeCommit = (): void => {
        assertReady();
        // Where the runtime holds the lock through the rename, it still does.
        writeLock?.stillHeld?.();
        signal?.throwIfAborted();
        // A destination fingerprint captured only when Save starts would accept
        // an external replacement made since the in-memory image was opened.
        // Keep distinct Save As targets available even when the source is stale.
        assertOpenedSourceCurrent();
      };
      if (inPlace) {
        // A file that keeps a list of its own exists; no file has device and number -1.
        const resolved = target.generation.exists ? target.generation.fingerprint : { dev: -1n, ino: -1n };
        await writeInto(temporaryPath, target.replacementPath, resolved, accessList.holdTarget, beforeCommit, () => {
          const written = fs.statSync(target.replacementPath, { bigint: true });
          if (!target.generation.exists
            || written.dev !== target.generation.fingerprint.dev
            || written.ino !== target.generation.fingerprint.ino) {
            throw new Error(`'${target.replacementPath}' was replaced while it was written into.`);
          }
        }, intoUnknown, (left) => {
          if (target.generation.exists && left.dev === target.generation.fingerprint.dev && left.ino === target.generation.fingerprint.ino) {
            target.generation = { exists: true, fingerprint: fingerprint(left) };
          }
        }, signal);
        // Linux SMB: the server can still give the file the time of the copy's
        // close (`settledStats`). Looked at once that has passed, so that this
        // save and the document's next one find the file as it stays.
        if (onLinuxSmb(fs, path.dirname(target.replacementPath))) await new Promise(resolve => setTimeout(resolve, SETTLE_MS));
      } else {
        // Where the snapshot is reached from inside its directory, so is the
        // destination: by a name in the folder that directory was made in.
        // A refused rename names the destination by its path, as by name.
        const fromDirectory = `../${path.basename(target.replacementPath)}`;
        const named = (error: unknown, onto: string): unknown => {
          if (error instanceof Error) {
            error.message = error.message.replace(`-> '${onto}'`, () => `-> '${target.replacementPath}'`);
            if ((error as { dest?: unknown }).dest === onto) Object.assign(error, { dest: target.replacementPath });
          }
          return error;
        };
        // The lock is still held right before the checks and the rename.
        await writeLock?.confirm?.();
        const commit = patientlyAwaiting(() => {
          beforeCommit();
          if (madeInside) {
            // Renamed from inside the directory made above, by a name relative
            // to it, once the helper has made the checks on the snapshot and
            // the destination again from there. The helper is started right
            // after the checks above, in this step, and waited for without
            // holding this thread.
            return (async () => {
              let outcome: Awaited<ReturnType<typeof renameFromInside>>;
              try {
                outcome = await renameFromInside(
                  privateDirectory!,
                  madeDirectory!,
                  path.basename(temporaryPath),
                  expectedTemporary,
                  fromDirectory,
                  target.folder,
                  target.generation.exists ? target.generation.fingerprint : undefined,
                  beforeCommit
                );
              } catch (error) {
                // As where it made the file: by name, where only the volume's kind chose this route.
                if (!unseenOnly || !helperNotStarted(error)) throw named(error, fromDirectory);
                safeWarn(logger, 'The save could not run its helper process, so its copy is put in place by name.', error);
                beforeCommit();
                try {
                  fs.renameSync(temporaryPath, target.replacementPath);
                } catch (renameError) {
                  throw refusedReplacement(renameError, target.replacementPath);
                }
                return;
              }
              if (outcome === 'not made here') throw replaced(privateDirectory);
              if (outcome === 'destination changed') throw new Error(TARGET_CHANGED);
            })();
          }
          // Put together by hand: a join would cancel the directory against its `..`.
          const onto = throughDescriptor ? `${path.dirname(temporaryPath)}/${fromDirectory}` : target.replacementPath;
          if (throughDescriptor) {
            // The folder the directory is in is still the one the path resolved to.
            const folder = fs.lstatSync(path.dirname(onto), { bigint: true });
            if (folder.dev !== target.folder.dev || folder.ino !== target.folder.ino) throw new Error(TARGET_CHANGED);
          }
          try {
            arrived = renameHoldingCopy(fs, temporaryPath, onto, expectedTemporary);
          } catch (error) {
            throw refusedReplacement(named(error, onto), target.replacementPath);
          }
        }, undefined, signal);
        if (commit) await commit;
      }
      renamed = true;
      // As before the rename: the server has this save's copy under the
      // destination's name (on FUSE, its bytes, through its still-open descriptor).
      if (inFolder && !placedUnder(target.replacementPath)) {
        mayRemain();
        throw new Error(`The save could not confirm that '${target.replacementPath}' is the database it wrote, so it did not complete.`);
      }
      if (replacingOpenedSource && openedSource) {
        // Never adopt an unrelated replacement that races our committed rename.
        // Rename can change ctime, so accept its new value only after every
        // other field still identifies the private snapshot we just installed.
        openedSource.fingerprint = undefined;
        openedSource.contentSha256 = undefined;
        try {
          let committed = fingerprint(fs.statSync(target.replacementPath, { bigint: true }));
          if (fs.realpathSync.native(openedSource.sourcePath) !== target.replacementPath) throw sourceChangedError();
          if (inPlace) {
            // The same file with new content, written by SQLite. It is this
            // save's only while it holds what the snapshot held: a write by
            // another program since the copy is not adopted, and with another
            // connection on a WAL database the content is still in the log.
            if (!target.generation.exists
              || committed.dev !== target.generation.fingerprint.dev
              || committed.ino !== target.generation.fingerprint.ino) throw sourceChangedError();
            assertNoWalFrames(fs, target.replacementPath);
            const written = openForReadingSync(fs, target.replacementPath, undefined, true);
            try {
              const writtenContent: { sha256?: string } = {};
              const sha256 = hashFileDescriptor(fs, written, committed, writtenContent);
              if (writtenContent.sha256 !== snapshotContent.sha256) throw sourceChangedError();
              openedSource.contentSha256 = sha256;
            } finally {
              closeHere(fs, written);
            }
          } else {
            // Looked at through a descriptor: a client of a file server (macOS on SMB) can show the times
            // it gave the copy until an open brings the server's. The same file, whose bytes are the ones
            // written, is this save's, with the times its descriptor shows.
            // Its number is the one the rename left it with, where that was seen.
            const landed = arrived ? { ...expectedTemporary, dev: arrived.dev, ino: arrived.ino } : expectedTemporary;
            const written = openForReadingSync(fs, target.replacementPath, undefined, true);
            try {
              const opened = fingerprint(fs.fstatSync(written, { bigint: true }));
              if (!sameFingerprint(landed, opened, false) && (
                opened.dev !== landed.dev || opened.ino !== landed.ino
                || opened.size !== landed.size || opened.mode !== landed.mode
                || opened.uid !== landed.uid || opened.gid !== landed.gid
                || committedContentSha256 === undefined
                || hashFileDescriptor(fs, written, opened) !== committedContentSha256)) throw sourceChangedError();
              committed = opened;
            } finally {
              closeHere(fs, written);
            }
            openedSource.contentSha256 = committedContentSha256;
          }
          openedSource.fingerprint = committed;
        } catch (error) {
          safeWarn(logger,
            'Database saved, but its new file generation could not be verified. '
            + 'Use Save As to preserve later edits, or Reload Database before saving again.', error);
        }
      }
    } catch (error) {
      primaryError = error;
      throw error;
    } finally {
      if (writeLock) {
        try {
          await writeLock.release();
        } catch (error) {
          if (renamed) {
            safeWarn(logger, 'Database saved, but releasing its SQLite write lock failed.', error);
          } else if (primaryError === undefined) {
            throw error;
          }
        }
      }
    }

    if (ownershipFailure) warnOwnership(logger, ownershipFailure);
    const remains = (directoryPath: string | undefined, error: unknown): void =>
      safeWarn(logger, `Database saved, but its temporary directory remains: ${directoryPath}`, error);
    try {
      removeStage();
    } catch (error) {
      remains(stageDirectory, error);
    }
    if (privateDirectory !== undefined) {
      try {
        // In the account's temporary folder the snapshot is still there, with
        // whatever SQLite put beside it while reading it.
        if (inPlace) await fs.promises.rm(privateDirectory, { recursive: true, force: true });
        else {
          // Where a folder on the way was renamed since, reached without its name.
          const moved = movedDirectory();
          if (moved === undefined) fs.rmdirSync(privateDirectory);
          else {
            try {
              moved.rmdir();
            } finally {
              moved.close();
            }
          }
        }
      } catch (error) {
        remains(privateDirectory, error);
      }
    }
    if (directory) {
      try {
        await directory.sync();
      } catch (error) {
        if (!isUnsupportedFolderFlush(error)) {
          safeWarn(logger, 'Database saved, but parent-directory durability could not be confirmed.', error);
        }
      }
    } else {
      safeWarn(logger, 'Database saved, but parent-directory durability is unavailable.');
    }
    const installed = inPlace && target.generation.exists ? target.generation.fingerprint : arrived ?? expectedTemporary;
    sweepAfter = () => sweepLeftoversLater(fs, target, logger);
    return { requiresReopen: target.requiresReopen, installed: { dev: installed.dev, ino: installed.ino } };
  } catch (error) {
    if (!renamed) {
      // On SMB or FUSE: whether the copy's name still leads to the copy, read
      // while the copy is still open (FUSE compares through its descriptor).
      const stillOurs = inFolder && inFolderFile !== undefined && placedUnder(temporaryPath, inFolderFile);
      const unopened = inFolder && !stillOurs && unopenedWhileOpen(inFolderFile);
      try {
        // Windows keeps a deleted file's name until its last handle closes,
        // and that name would keep the directory from being removed.
        try {
          await temporary?.close();
        } catch (closeError) {
          // The cleanup below is tried all the same.
          safeWarn(logger, 'Failed to close temporary database snapshot.', closeError);
        }
        temporary = undefined;
        // Never through a name that is no longer the directory made above,
        // and never recursively beside the destination. What is left then
        // stays for the user to look at.
        // Checked before anything is removed, for the same reason. The
        // directory of a copy is in this account's own temporary folder.
        try {
          // A snapshot given the entries of the file it was to replace can
          // refuse its own removal (macOS): they are taken off it first,
          // through a descriptor of it, where its name still leads to it.
          if (snapshotMade !== undefined && !inPlace) dropRefusalQuietly(fs, temporaryPath, snapshotMade);
          // Through the descriptor the snapshot is removed from the directory
          // made here.
          if (throughDescriptor) fs.rmSync(temporaryPath, { force: true });
          if (inPlace && privateDirectory !== undefined) {
            assertPrivateDirectory();
            fs.rmSync(privateDirectory, { recursive: true, force: true });
          } else {
            const moved = movedDirectory();
            if (moved === undefined) {
              // A file the helper process made is removed from inside the
              // directory made here, and so is one an engine made itself where
              // it would have been staged. By name only the path any other
              // engine was handed: in a folder only this account can rename
              // in, or on a volume whose rights could not be read.
              if (inFolder) {
                // Removed by its name only where the server still has this save's copy under it.
                if (inFolderFile !== undefined) {
                  // Where the volume opens it only once it is closed: by its number now.
                  if (stillOurs || (unopened && holdsUnder(temporaryPath, inFolderFile))) fs.unlinkSync(temporaryPath);
                  else mayRemain();
                }
              } else if (madeInside || (handedToEngine && besideByEngine)) {
                if (!await removeFileInside(privateDirectory!, madeDirectory!, path.basename(temporaryPath))) throw replaced(privateDirectory);
              } else if (handedToEngine) {
                fs.rmSync(temporaryPath, { force: true });
              }
              if (privateDirectory !== undefined) fs.rmdirSync(privateDirectory);
            } else {
              // Its folder was renamed: removed from inside the directory made, reached without its name.
              let there = false;
              try {
                if (madeInside || handedToEngine) there = await moved.remove(path.basename(temporaryPath));
                moved.rmdir();
              } finally {
                moved.close();
              }
              // The engine was handed the path by name: what it wrote may be where that name led.
              if (handedToEngine && !there && isThere(fs, temporaryPath)) {
                throw new Error(`The save's snapshot may remain at '${temporaryPath}', which is not in the directory it made.`);
              }
            }
          }
        } finally {
          removeStage();
        }
      } catch (cleanupError) {
        throw new AggregateError(
          [error, cleanupError],
          `Database save failed and temporary cleanup also failed: ${leftBehind(privateDirectory ?? temporaryPath, cleanupError)}`
        );
      }
    }
    throw error;
  } finally {
    if (stageDirectory !== undefined) heldStages.delete(stageDirectory);
    try {
      await temporary?.close();
    } catch (error) {
      if (!renamed) safeWarn(logger, 'Failed to close temporary database snapshot.', error);
    }
    try {
      await directory?.close();
    } catch (error) {
      if (renamed) safeWarn(logger, 'Database saved, but closing its directory handle failed.', error);
    }
    try {
      if (named !== undefined) fs.closeSync(named);
    } catch {
      // It only named the folder.
    }
    if (heldDirectory !== undefined) {
      try {
        fs.closeSync(heldDirectory);
      } catch (error) {
        safeWarn(logger, 'Failed to close the descriptor of the save\'s temporary directory.', error);
      }
    }
    sweepAfter?.();
  }
}
