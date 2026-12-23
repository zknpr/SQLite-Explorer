import path from 'path';
import { keptIfSecondName, lookAtJournalName, openJournalName } from './core/journal-name';
import { crypto } from './platform/cryptoShim';
import type { DatabaseWriteResult, SaveDestination } from './core/types';
import {
  MAX_PAGED_OVERLAY_RUN_BYTES,
  type PagedFileIdentity,
  type PagedWritableOverlaySnapshot
} from './core/paged-writable-overlay';
import { WAL_HEADER_SIZE_BYTES } from './core/paged-open';
import { assertFolderKept, hasOnlyItsMode, holdDestinationFolder, holdsJudgedFolder, keepsNoPermissions, othersCanAddNamesIn, othersCanRenameIn, rightsNotShownIn, type HeldDestination } from './folderAccess';
import { descriptorsReach, helperNotStarted, makeFileInside, renameFromInside } from './insideDirectory';
import { HANDED_DOWN, accessEntryTools,
  clearedThroughDescriptor, besideLets, besideWriters, databaseLets, type Principal, dropRefusalQuietly, mayChangeFile, entriesUnknown, principalName, renamersOnTheWay, giveListBeside, givenListOf, handedDownOnRuntime, letsInOnlyWhatItHandsDown, hasWhatItsFolderGives, handsDownMoreThan, keepAccessEntries, letsInMoreThan, listForBeside, madeBare, madeBareDirectory, nfs4Lists, refuseRemovalToOthers, refusesItsRemoval, takeHandedDownOff, volumeKinds, withoutEntries } from './posixAccessEntries';
import { assertHeldEmpty, closedToOthers, reachedWithoutNames, firstStepCheckable, onLinuxSmb, settledStats, sweepLeftoversLater, withSecondPage, writeInto } from './atomicDatabaseWrite';
import { ReplacedFileAccessList, type AccessListHost } from './windowsAccessList';
import { LOCK_REFUSED_MESSAGE, besideChanged, besideFrom, firstStartSettled, lockThroughRuntime, noteBesideNotSaid, remoteFolders, runtimeLockAvailable, runtimeLockLost, type Beside, type RuntimeWriteLock } from './runtimeWriteLock';
import {
  assertExpectedTarget,
  isUnsupportedFolderFlush,
  ordinaryPermissionMode,
  patiently,
  patientlyAwaiting,
  refusedReplacement,
  renameHoldingCopy,
  replacementFileMetadataFromStats,
  restoreTemporaryMetadata,
  MOMENTARY_WAITS_MS,
  type OwnershipPreservationFailure,
  type ReplacementFileMetadata
} from './fileReplacementMetadata';
import { windowsBesideFileRefusals, windowsBesideFileWriters } from './windowsFolderAccess';
import { childError, childLost, recoveryPendingInChild, saveChild, startChild, type ChildAnswer } from './saveChildHost';
import { adoptRuntimeKnowledge, knowledgeHere, runtimeWriteLock } from './runtimeWriteLock';
import { closeHandleHere, closeHere, noteLockHeld } from './heldLocks';

type NodeFs = typeof import('fs');
type NodeFileHandle = Awaited<ReturnType<NodeFs['promises']['open']>>;
type PagedSaveLogger = (level: 'warn', message: string, error?: unknown) => void;

export interface PagedSaveWriteLock {
  /** Close the SQLite database handle before replacing its pathname. */
  releaseBeforeRename?: boolean;
  /** Where another process holds the lock: resolves once it says it still does, refused otherwise. */
  confirm?(): Promise<void>;
  /**
   * Where another process holds the lock, POSIX: run in the step that
   * renames, right before the rename. Takes the lock in the extension host
   * where that process no longer holds it.
   */
  stillHeld?(): void;
  /**
   * Where another process holds the lock: what it last said lies beside the
   * file in the folder it holds (`besideFrom` in runtimeWriteLock.ts),
   * checked with the names by path (`assertBesideAsHeld`).
   */
  beside?(): Beside | null | undefined;
  release(): void | Promise<void>;
}

/**
 * The file a lock is to be taken on, as the save resolved it, the message a
 * save gives when the name leads to another file, and where a note goes.
 */
export interface LockedFile {
  dev: bigint;
  ino: bigint;
  /** The folder the save resolved the file in: the runtime does not open the file in another (not on Windows). */
  folder?: { dev: bigint; ino: bigint };
  changed: string;
  warn?: (message: string, error?: unknown) => void;
  /** The caller's own checks, made again before each attempt at the lock. */
  beforeEachAttempt?: () => void;
  /** The save's cancellation, which ends a wait between attempts at once. */
  signal?: Pick<AbortSignal, 'throwIfAborted'>;
}

export type PagedSaveWriteLockAcquirer = (databasePath: string, file?: LockedFile) => PagedSaveWriteLock | Promise<PagedSaveWriteLock>;

/** One reusable host buffer bounds every copy from the frozen base. */
const BASE_COPY_BUFFER_BYTES = 1024 * 1024;
const SAVE_TARGET_CHANGED = 'Save target changed on disk; retry the save.';
export const PAGED_FILE_CHANGED_MESSAGE = 'Database file changed on disk; reload the document.';

interface ExistingTarget {
  exists: true;
  fingerprint: HostFileFingerprint;
}

interface MissingTarget {
  exists: false;
}

type TargetGeneration = ExistingTarget | MissingTarget;

interface ReplacementTarget extends ReplacementFileMetadata {
  replacementPath: string;
  /** The folder `replacementPath` is in, as it was when that path was resolved. */
  folder: { dev: bigint; ino: bigint; uid: bigint };
  requiresReopen: boolean;
  /** Existing ordinary SQLite targets need SQLite's writer lock before replacement. */
  requiresTargetWriteLock: boolean;
  generation: TargetGeneration;
}

/** Host-only identity for paths participating in the atomic replacement. */
interface HostFileFingerprint {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  mode: bigint;
  uid: bigint;
  gid: bigint;
}

/** Whether an open that does not wait was refused because it would have (a lease, on Linux). */
function refusedForWaiting(error: unknown): boolean {
  const code = errorCode(error);
  return code === 'EAGAIN' || code === 'EWOULDBLOCK';
}

function errorCode(error: unknown): string | undefined {
  return (error as { code?: string } | undefined)?.code;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function identityFromStats(stats: {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  mode: bigint;
}): PagedFileIdentity {
  return {
    dev: stats.dev,
    ino: stats.ino,
    size: stats.size,
    mtimeNs: stats.mtimeNs,
    mode: stats.mode
  };
}

function fingerprintFromStats(stats: {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  mode: bigint;
  uid: bigint;
  gid: bigint;
}): HostFileFingerprint {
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

async function handleIdentity(handle: NodeFileHandle): Promise<PagedFileIdentity> {
  return identityFromStats(await handle.stat({ bigint: true }));
}

async function pathIdentity(fs: NodeFs, filePath: string): Promise<PagedFileIdentity> {
  return identityFromStats(await fs.promises.stat(filePath, { bigint: true }));
}

async function pathFingerprint(fs: NodeFs, filePath: string): Promise<HostFileFingerprint> {
  return fingerprintFromStats(await fs.promises.stat(filePath, { bigint: true }));
}

function sameBaseGeneration(expected: PagedFileIdentity, actual: PagedFileIdentity): boolean {
  // Permission changes do not change the frozen SQLite generation. `mode` is
  // carried only so the replacement can restore the intended permissions.
  return expected.dev === actual.dev
    && expected.ino === actual.ino
    && expected.size === actual.size
    && expected.mtimeNs === actual.mtimeNs;
}

function sameHostFingerprint(
  expected: HostFileFingerprint,
  actual: HostFileFingerprint
): boolean {
  return expected.dev === actual.dev
    && expected.ino === actual.ino
    && expected.size === actual.size
    && expected.mtimeNs === actual.mtimeNs
    && expected.ctimeNs === actual.ctimeNs
    && expected.mode === actual.mode
    && expected.uid === actual.uid
    && expected.gid === actual.gid;
}

function sameInode(expected: PagedFileIdentity, actual: PagedFileIdentity): boolean {
  return expected.dev === actual.dev && expected.ino === actual.ino;
}

const SQLITE_DATABASE_HEADER = new Uint8Array([
  0x53, 0x51, 0x4c, 0x69, 0x74, 0x65, 0x20, 0x66,
  0x6f, 0x72, 0x6d, 0x61, 0x74, 0x20, 0x33, 0x00
]);

/**
 * How long an open that does not wait is tried again while Linux refuses it
 * for another program's lease: past the kernel's default lease-break time
 * (45 s), after which that lease is gone.
 */
const OPEN_RETRY_LIMIT_MS = 50_000;

/**
 * Opens `filePath` for reading with an open(2) that does not wait (O_NONBLOCK,
 * POSIX only). While the open of a regular file is refused for waiting, it is
 * tried again every few milliseconds, never with an open that waits, until
 * the save is cancelled.
 */
export async function openForReadingWithoutWaiting(
  fs: NodeFs,
  filePath: string,
  signal?: { throwIfAborted(): void }
): Promise<import('fs/promises').FileHandle> {
  const since = performance.now();
  for (;;) {
    try {
      return await fs.promises.open(filePath, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
    } catch (error) {
      if (!refusedForWaiting(error) || !(await fs.promises.stat(filePath)).isFile()) throw error;
      signal?.throwIfAborted();
      if (performance.now() - since >= OPEN_RETRY_LIMIT_MS) {
        throw Object.assign(new Error(
          `Another program holds '${filePath}' and has not let it be opened in time: save again once that program has closed it.`,
          { cause: error }
        ), { code: errorCode(error) });
      }
    }
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

/** Distinguish SQLite targets from arbitrary files that Save As may overwrite. */
/**
 * Whether the file resolved, `file`, starts with SQLite's header, and what
 * its open descriptor says of it. It is read through a descriptor whose open
 * does not wait, and only when that descriptor is on that file, a regular
 * file. A save goes by the descriptor: a client of a file server (macOS on
 * SMB) can show the times it gave a file it wrote until the file is opened,
 * and the server's after.
 */
async function readDatabaseHeader(
  fs: NodeFs,
  filePath: string,
  file: { dev: bigint; ino: bigint },
  signal?: AbortSignal
): Promise<{ header: boolean; opened: import('fs').BigIntStats }> {
  const handle = await openForReadingWithoutWaiting(fs, filePath, signal);
  try {
    // As the atomic save reads it: once the times its volume gives it have settled.
    const opened = await settledStats(fs, handle, path.dirname(filePath), signal);
    if (!opened.isFile() || opened.dev !== file.dev || opened.ino !== file.ino) {
      throw new Error(SAVE_TARGET_CHANGED);
    }
    const header = new Uint8Array(SQLITE_DATABASE_HEADER.byteLength);
    const { bytesRead } = await handle.read(header, 0, header.byteLength, 0);
    return {
      header: bytesRead === header.byteLength && header.every((byte, index) => byte === SQLITE_DATABASE_HEADER[index]),
      opened
    };
  } finally {
    await closeHandleHere(fs, handle);
  }
}

function assertNonNegativeSafeInteger(value: unknown, name: string): asserts value is number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new Error(
      `Malformed paged writable snapshot: ${name} must be a non-negative safe integer`
    );
  }
}

function validateBaseIdentity(identity: unknown): asserts identity is PagedFileIdentity {
  if (typeof identity !== 'object' || identity === null) {
    throw new Error('Malformed paged writable snapshot: baseIdentity must be an object');
  }
  const candidate = identity as Partial<PagedFileIdentity>;
  for (const name of ['dev', 'ino', 'size', 'mtimeNs', 'mode'] as const) {
    if (typeof candidate[name] !== 'bigint') {
      throw new Error(
        `Malformed paged writable snapshot: baseIdentity.${name} must be a bigint`
      );
    }
  }
  // dev and ino are identifiers and are only compared for equality. Node
  // reports them as signed 64-bit integers, and an NTFS file ID has its top
  // bit set once the file's record has been reused 32,768 times, so a real
  // file's ino can be negative. Refusing those failed every save of such a file.
  if (candidate.size! < 0n || candidate.mode! < 0n) {
    throw new Error(
      'Malformed paged writable snapshot: baseIdentity size and mode must be non-negative'
    );
  }
}

/** Revalidate worker-provided data before opening a temp or touching a target. */
function validateSnapshot(snapshot: unknown): asserts snapshot is PagedWritableOverlaySnapshot {
  if (typeof snapshot !== 'object' || snapshot === null) {
    throw new Error('Malformed paged writable snapshot: expected an object');
  }
  const candidate = snapshot as Partial<PagedWritableOverlaySnapshot>;
  assertNonNegativeSafeInteger(candidate.chunkSize, 'chunkSize');
  if (candidate.chunkSize === 0) {
    throw new Error(
      'Malformed paged writable snapshot: chunkSize must be a positive safe integer'
    );
  }
  assertNonNegativeSafeInteger(candidate.logicalSize, 'logicalSize');
  assertNonNegativeSafeInteger(candidate.baseLimit, 'baseLimit');
  assertNonNegativeSafeInteger(candidate.dirtyBytes, 'dirtyBytes');
  validateBaseIdentity(candidate.baseIdentity);
  if (BigInt(candidate.baseLimit) > candidate.baseIdentity.size) {
    throw new Error(
      'Malformed paged writable snapshot: baseLimit exceeds the original base size'
    );
  }
  if (!Array.isArray(candidate.runs)) {
    throw new Error('Malformed paged writable snapshot: runs must be an array');
  }

  let previousEnd = 0;
  let computedDirtyBytes = 0;
  for (const [position, run] of candidate.runs.entries()) {
    if (typeof run !== 'object' || run === null) {
      throw new Error(`Malformed paged writable snapshot: runs[${position}] must be an object`);
    }
    assertNonNegativeSafeInteger(run.startChunkIndex, `runs[${position}] start`);
    if (!(run.data instanceof ArrayBuffer)) {
      throw new Error(
        `Malformed paged writable snapshot: runs[${position}].data must be an ArrayBuffer`
      );
    }
    const runLength = run.data.byteLength;
    if (runLength === 0) {
      throw new Error(
        `Malformed paged writable snapshot: run ${position} byteLength must be positive`
      );
    }
    if (runLength % candidate.chunkSize !== 0) {
      throw new Error(
        `Malformed paged writable snapshot: run ${position} byteLength must be an exact multiple of chunkSize`
      );
    }
    if (runLength > MAX_PAGED_OVERLAY_RUN_BYTES) {
      throw new Error(
        `Malformed paged writable snapshot: run ${position} exceeds the 8 MiB cap`
      );
    }
    const runStart = run.startChunkIndex * candidate.chunkSize;
    if (!Number.isSafeInteger(runStart)) {
      throw new Error(
        `Malformed paged writable snapshot: run ${position} start exceeds safe integer range`
      );
    }
    if (runStart > Number.MAX_SAFE_INTEGER - runLength) {
      throw new Error(
        `Malformed paged writable snapshot: run ${position} end exceeds safe integer range`
      );
    }
    const runEnd = runStart + runLength;
    if (position > 0 && runStart < previousEnd) {
      throw new Error(
        'Malformed paged writable snapshot: runs must be sorted and non-overlapping'
      );
    }
    previousEnd = runEnd;
    computedDirtyBytes += runLength;
    if (!Number.isSafeInteger(computedDirtyBytes)) {
      throw new Error(
        'Malformed paged writable snapshot: summed dirty bytes exceed safe integer range'
      );
    }
  }
  if (computedDirtyBytes !== candidate.dirtyBytes) {
    throw new Error(
      'Malformed paged writable snapshot: dirtyBytes must equal the sum of run byte lengths'
    );
  }
}

interface AllocationInterval {
  start: bigint;
  end: bigint;
}

function alignAllocationInterval(
  start: bigint,
  end: bigint,
  blockSize: bigint
): AllocationInterval | undefined {
  if (end <= start) return undefined;
  return {
    start: (start / blockSize) * blockSize,
    end: ((end + blockSize - 1n) / blockSize) * blockSize
  };
}

/**
 * The base prefix is written densely even when its source was sparse. Above
 * baseLimit, only dirty runs allocate blocks; untouched growth remains holes.
 */
function estimateTemporaryAllocationBytes(
  snapshot: PagedWritableOverlaySnapshot,
  blockSize: bigint
): bigint {
  if (blockSize <= 0n) throw new Error('Filesystem reported an invalid allocation block size');
  const logicalSize = BigInt(snapshot.logicalSize);
  const baseLimit = BigInt(Math.min(snapshot.logicalSize, snapshot.baseLimit));
  const intervals: AllocationInterval[] = [];
  const base = alignAllocationInterval(0n, baseLimit, blockSize);
  if (base) intervals.push(base);

  for (const run of snapshot.runs) {
    const start = BigInt(run.startChunkIndex) * BigInt(snapshot.chunkSize);
    const end = start + BigInt(run.data.byteLength);
    const dirty = alignAllocationInterval(
      start > baseLimit ? start : baseLimit,
      end < logicalSize ? end : logicalSize,
      blockSize
    );
    if (dirty) intervals.push(dirty);
  }

  intervals.sort((left, right) => left.start < right.start ? -1 : left.start > right.start ? 1 : 0);
  let allocated = 0n;
  let current: AllocationInterval | undefined;
  for (const interval of intervals) {
    if (!current) {
      current = { ...interval };
    } else if (interval.start <= current.end) {
      if (interval.end > current.end) current.end = interval.end;
    } else {
      allocated += current.end - current.start;
      current = { ...interval };
    }
  }
  if (current) allocated += current.end - current.start;
  return allocated;
}

async function assertAdjacentTemporarySpace(
  fs: NodeFs,
  replacementPath: string,
  snapshot: PagedWritableOverlaySnapshot
): Promise<void> {
  const directory = path.dirname(replacementPath);
  let stats: Awaited<ReturnType<NodeFs['promises']['statfs']>>;
  try {
    stats = await fs.promises.statfs(directory, { bigint: true });
  } catch (error) {
    throw new Error(
      `Cannot verify free space for the atomic paged save in '${directory}'.`,
      { cause: error }
    );
  }
  const blockSize = BigInt(stats.bsize);
  const availableBlocks = BigInt(stats.bavail);
  if (blockSize <= 0n || availableBlocks < 0n) {
    throw new Error(`Filesystem reported invalid free-space metadata for '${directory}'.`);
  }
  const requiredBytes = estimateTemporaryAllocationBytes(snapshot, blockSize);
  const availableBytes = blockSize * availableBlocks;
  if (requiredBytes > availableBytes) {
    throw new Error(
      `Atomic paged save needs approximately ${requiredBytes} bytes of adjacent temporary `
      + `space, but only ${availableBytes} bytes are available in '${directory}'.`
    );
  }
}

async function assertBaseGeneration(
  fs: NodeFs,
  source: NodeFileHandle,
  activeBasePath: string,
  expected: PagedFileIdentity
): Promise<void> {
  let descriptor: PagedFileIdentity;
  let activePath: PagedFileIdentity;
  try {
    [descriptor, activePath] = await Promise.all([
      handleIdentity(source),
      pathIdentity(fs, activeBasePath)
    ]);
  } catch (error) {
    throw new Error(PAGED_FILE_CHANGED_MESSAGE, { cause: error });
  }
  if (!sameBaseGeneration(expected, descriptor) || !sameBaseGeneration(expected, activePath)) {
    throw new Error(PAGED_FILE_CHANGED_MESSAGE);
  }
}

/**
 * The programs a new file's mode can need: Linux `getfacl`, for what a
 * folder hands down (`handedDownMode`), and a shell, for the umask where
 * nothing else says it. None in the web build.
 */
export const newFileModeTools: { getfacl: string[]; shell: string } = import.meta.env?.VSCODE_BROWSER_EXT
  ? { getfacl: [], shell: '' }
  : { getfacl: process.platform === 'linux' ? ['/usr/bin/getfacl', '/bin/getfacl'] : [], shell: '/bin/sh' };

/**
 * What this process's umask takes from a new file, read without setting it:
 * `process.umask()` with no argument writes the mask. Linux reports it in
 * /proc/self/status; elsewhere, or without that line, a shell started from
 * here, which has this process's umask, says it; where none can be started,
 * a file made in a fresh directory of this account's temporary folder shows
 * it, in a temporary folder no other account can rename in. Where none
 * answers, everything but the owner's read and write.
 */
export const fileCreationMask: (fs: NodeFs, logger?: PagedSaveLogger, platform?: string) => number = import.meta.env?.VSCODE_BROWSER_EXT
  ? () => 0
  : (fs, logger, platform = process.platform) => {
      if (platform === 'win32') return 0;
      try {
        const line = platform === 'linux' && /^Umask:[\t ]*([0-7]{1,4})$/m.exec(fs.readFileSync('/proc/self/status', 'utf8'));
        if (line) return parseInt(line[1], 8) & 0o777;
      } catch {
        // Not there: the shell below answers.
      }
      try {
        const said = /^([0-7]{3,4})\n?$/.exec((require('child_process') as typeof import('child_process')).execFileSync(
          newFileModeTools.shell,
          ['-c', 'umask'],
          { encoding: 'utf8', env: { PATH: '/usr/bin:/bin' }, stdio: ['ignore', 'pipe', 'ignore'], timeout: 5_000 }
        ));
        if (said) return parseInt(said[1], 8) & 0o777;
      } catch {
        // The file below answers.
      }
      let why: unknown;
      try {
        const temporaryFolder = (require('os') as typeof import('os')).tmpdir();
        // macOS: with its look at the folders' entries. Elsewhere by owners and modes, every group counted.
        const shared = othersCanRenameIn(fs, temporaryFolder, platform, platform === 'darwin' ? undefined : false);
        if (shared !== undefined) throw new Error(`Other accounts may rename in '${shared}'.`);
        const directory = fs.mkdtempSync(path.join(temporaryFolder, 'sqlite-explorer-mode-'));
        const made = path.join(directory, 'mode');
        try {
          const descriptor = fs.openSync(made, 'wx', 0o777);
          try {
            return ~fs.fstatSync(descriptor).mode & 0o777;
          } finally {
            try {
              fs.closeSync(descriptor);
            } finally {
              fs.unlinkSync(made);
            }
          }
        } finally {
          fs.rmdirSync(directory);
        }
      } catch (error) {
        why = error;
      }
      try {
        logger?.('warn', 'The umask could not be read, so the new file can be read and written by its owner only:', why);
      } catch {
        // A logging sink must not fail a save.
      }
      return 0o177;
    };

/**
 * Linux, a new file: the mode a file made with the base's mode gets in a
 * folder that hands down access-control entries, which the umask does not
 * apply to. That is the base's mode limited by the entries handed down for
 * the owner, the mask (or else the group) and others, as `getfacl -d`
 * lists them through the descriptor of the folder held, which must be the
 * folder the destination's path led to, or, where there is no `getfacl`, as
 * the bundled runtime reads them. Undefined where the folder hands down
 * none, or no answer can be read: the umask then applies.
 */
export const handedDownMode: (fs: NodeFs, target: { generation: { exists: boolean }; folder: { dev: bigint; ino: bigint } }, folder: number | undefined, base: bigint) => number | undefined = import.meta.env?.VSCODE_BROWSER_EXT
  ? () => undefined
  : (fs, target, folder, base) => {
      if (target.generation.exists || folder === undefined || newFileModeTools.getfacl.length === 0) return undefined;
      const held = fs.fstatSync(folder, { bigint: true });
      if (held.dev !== target.folder.dev || held.ino !== target.folder.ino) return undefined;
      const { spawnSync } = require('child_process') as typeof import('child_process');
      let lines: string[] | undefined;
      for (const program of newFileModeTools.getfacl) {
        // -d: the entries handed down; -c, -p, -n and -E as `posixAccessEntries.ts` reads entries.
        const result = spawnSync(program, ['-d', '-c', '-p', '-n', '-E', '--', '/proc/self/fd/3'], {
          stdio: ['ignore', 'pipe', 'ignore', folder],
          encoding: 'utf8',
          timeout: 5_000,
          env: { LC_ALL: 'C', PATH: '/usr/bin:/bin' }
        });
        // The next place is tried only when the program is not at this one.
        if ((result.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') continue;
        if (result.error || result.status !== 0) return undefined;
        lines = result.stdout.split('\n');
        break;
      }
      lines ??= handedDownOnRuntime([folder])?.[0]?.map(entry => entry.slice(8));
      const bits = new Map<string, number>();
      for (const line of lines ?? []) {
        if (line === '') continue;
        const entry = /^(user|group|mask|other):([0-9]*):([r-])([w-])([x-])$/.exec(line);
        if (!entry) return undefined;
        if (entry[2] === '') bits.set(entry[1], (entry[3] === 'r' ? 4 : 0) | (entry[4] === 'w' ? 2 : 0) | (entry[5] === 'x' ? 1 : 0));
      }
      const [owner, group, other] = [bits.get('user'), bits.get('mask') ?? bits.get('group'), bits.get('other')];
      if (owner === undefined || group === undefined || other === undefined) return undefined;
      return ordinaryPermissionMode(base) & ((owner << 6) | (group << 3) | other);
    };

async function resolveReplacementTarget(
  fs: NodeFs,
  activeBasePath: string,
  targetPath: string,
  baseIdentity: PagedFileIdentity,
  logger?: PagedSaveLogger,
  signal?: AbortSignal
): Promise<ReplacementTarget> {
  const absoluteTargetPath = path.resolve(targetPath);
  let canonicalTargetPath: string;
  let targetFingerprint: HostFileFingerprint;
  try {
    canonicalTargetPath = await fs.promises.realpath(absoluteTargetPath);
    targetFingerprint = await pathFingerprint(fs, canonicalTargetPath);
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error;

    // A dangling symlink is not a new path: following it could write outside
    // the directory where the private temp was created. Refuse that ambiguity.
    try {
      await fs.promises.lstat(absoluteTargetPath);
      throw new Error(`Cannot save through dangling symlink '${targetPath}'`);
    } catch (lstatError) {
      if (errorCode(lstatError) !== 'ENOENT') throw lstatError;
    }

    const canonicalParent = await fs.promises.realpath(path.dirname(absoluteTargetPath));
    const own = ordinaryPermissionMode(baseIdentity.mode);
    return {
      replacementPath: path.join(canonicalParent, path.basename(absoluteTargetPath)),
      folder: await fs.promises.lstat(canonicalParent, { bigint: true }),
      requiresReopen: false,
      requiresTargetWriteLock: false,
      // What the umask leaves of the base's mode. A copy whose chmod is
      // refused is kept only with the base's own mode.
      mode: own & ~fileCreationMask(fs, logger),
      modeIfRefused: own,
      generation: { exists: false }
    };
  }

  // A save writes over a regular file only, and reads nothing else.
  if ((targetFingerprint.mode & 0o170000n) !== 0o100000n) {
    throw new Error(`Cannot save over '${targetPath}': it is not a regular file.`);
  }

  // The folder the file is in, then its name there, not followed: that name
  // is the file found.
  let folder: { dev: bigint; ino: bigint; uid: bigint };
  let entry: { dev: bigint; ino: bigint };
  try {
    folder = await fs.promises.lstat(path.dirname(canonicalTargetPath), { bigint: true });
    entry = await fs.promises.lstat(canonicalTargetPath, { bigint: true });
  } catch (error) {
    throw new Error(SAVE_TARGET_CHANGED, { cause: error });
  }
  if (entry.dev !== targetFingerprint.dev || entry.ino !== targetFingerprint.ino) {
    throw new Error(SAVE_TARGET_CHANGED);
  }

  const targetNamesActiveBase = canonicalTargetPath === activeBasePath;
  const { header, opened } = await readDatabaseHeader(fs, canonicalTargetPath, targetFingerprint, signal);
  const found = fingerprintFromStats(opened);

  // A distinct hard link deliberately keeps its own pathname: replacing that
  // directory entry leaves the descriptor-backed active base frozen.
  const requiresReopen = targetNamesActiveBase;
  const replacementPath = targetNamesActiveBase
    ? activeBasePath
    : canonicalTargetPath;
  return {
    replacementPath,
    folder,
    requiresReopen,
    requiresTargetWriteLock: !targetNamesActiveBase && header,
    // Existing permissions are live host metadata, not part of the frozen
    // SQLite byte generation. Preserve what is present when this save starts
    // (including a chmod performed after open) and verify it again at commit.
    ...replacementFileMetadataFromStats(found),
    generation: { exists: true, fingerprint: found }
  };
}

/**
 * `held` is the destination's name in the folder the save holds open, as a
 * path through that folder's descriptor, where the copy is renamed that way:
 * the entry there is looked at too, not followed.
 */
function assertTargetGenerationSync(
  fs: NodeFs,
  target: ReplacementTarget,
  held?: string
): void {
  // The path was resolved once: the folder under it must be the one resolved.
  let folder: { dev: bigint; ino: bigint } | undefined;
  let gone: unknown;
  try {
    folder = fs.lstatSync(path.dirname(target.replacementPath), { bigint: true });
  } catch (error) {
    gone = error;
  }
  if (!folder || folder.dev !== target.folder.dev || folder.ino !== target.folder.ino) {
    throw new Error(SAVE_TARGET_CHANGED, { cause: gone });
  }
  if (target.generation.exists) {
    let current: HostFileFingerprint;
    let entry: HostFileFingerprint | undefined;
    try {
      current = fingerprintFromStats(fs.statSync(target.replacementPath, { bigint: true }));
      if (held !== undefined) entry = fingerprintFromStats(fs.lstatSync(held, { bigint: true }));
    } catch (error) {
      throw new Error(SAVE_TARGET_CHANGED, { cause: error });
    }
    if (
      !sameHostFingerprint(target.generation.fingerprint, current)
      || (entry !== undefined && !sameHostFingerprint(target.generation.fingerprint, entry))
    ) {
      throw new Error(SAVE_TARGET_CHANGED);
    }
    return;
  }

  for (const name of held === undefined ? [target.replacementPath] : [target.replacementPath, held]) {
    try {
      fs.lstatSync(name);
    } catch (error) {
      if (errorCode(error) === 'ENOENT') continue;
      throw new Error('Cannot verify the Save As target before replacement.', { cause: error });
    }
    throw new Error('Save target appeared on disk during save; retry the save.');
  }
}

/**
 * The file at `filePath`, written into, as the next save will read it: on a
 * Linux SMB volume the server gives it the time of the copy's close a moment
 * after that close, and the document is reopened, and takes the file's
 * times, once that has happened (`settledStats`, read through a descriptor
 * that follows no link and does not wait). Elsewhere, and where that
 * descriptor cannot be had, as it is now.
 */
async function settledTarget(
  fs: NodeFs,
  filePath: string,
  logger: PagedSaveLogger | undefined
): Promise<import('fs').BigIntStats> {
  if (!onLinuxSmb(fs, path.dirname(filePath))) return fs.statSync(filePath, { bigint: true });
  let handle: NodeFileHandle;
  try {
    handle = await fs.promises.open(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  } catch (error) {
    warnAfterSuccessfulRename(logger, 'Paged save wrote into the database, but could not open it again to wait for the time its server gives it:', error);
    return fs.statSync(filePath, { bigint: true });
  }
  try {
    // Not cancelled: the save has written the file.
    return await settledStats(fs, handle, path.dirname(filePath));
  } finally {
    await closeHandleHere(fs, handle);
  }
}

/**
 * The fingerprint of the closed copy at `temporaryPath` once the times its
 * volume gives it have settled (`settledStats`), read through a descriptor of
 * its own that follows no link and does not wait. Everything but its times
 * must still be `written`.
 */
export async function settledCopy(
  fs: NodeFs,
  temporaryPath: string,
  written: HostFileFingerprint,
  signal?: AbortSignal
): Promise<HostFileFingerprint> {
  const changed = (cause?: unknown): Error => new Error('Temporary database changed before rename.', cause === undefined ? undefined : { cause });
  let handle: NodeFileHandle;
  try {
    handle = await fs.promises.open(temporaryPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  } catch (error) {
    throw changed(error);
  }
  try {
    const same = (stats: import('fs').BigIntStats): boolean => {
      const now = fingerprintFromStats(stats);
      return now.dev === written.dev && now.ino === written.ino && now.size === written.size
        && now.mode === written.mode && now.uid === written.uid && now.gid === written.gid;
    };
    if (!same(await handle.stat({ bigint: true }))) throw changed();
    const settled = await settledStats(fs, handle, path.dirname(temporaryPath), signal);
    if (!same(settled)) throw changed();
    return fingerprintFromStats(settled);
  } finally {
    // Opened by the copy's name, which can lead to the database (heldLocks.ts).
    await closeHandleHere(fs, handle);
  }
}

function assertTemporaryGenerationSync(
  fs: NodeFs,
  temporaryPath: string,
  expected: HostFileFingerprint
): void {
  let current: HostFileFingerprint;
  try {
    current = fingerprintFromStats(fs.lstatSync(temporaryPath, { bigint: true }));
  } catch (error) {
    throw new Error('Temporary database changed before rename.', { cause: error });
  }
  if (!sameHostFingerprint(expected, current)) {
    throw new Error('Temporary database changed before rename.');
  }
}

/**
 * The paged-open path already rejects a frame-bearing sibling WAL before and
 * after opening the frozen base. Recheck at the commit boundary as well: WAL
 * frames live outside the main file, so a late external commit must block the
 * rename even when the main-file metadata gate cannot observe it.
 */
function assertNoSiblingWalFramesSync(
  fs: NodeFs,
  databasePath: string,
  targetKind: 'active' | 'saveAsTarget' = 'active',
  beside?: Beside | null
): void {
  const framesError = (): Error => new Error(targetKind === 'saveAsTarget'
    ? 'The Save As target has a WAL with uncheckpointed frames. Close other connections or '
      + 'checkpoint the target database before retrying; its WAL and SHM files remain under '
      + "SQLite's control."
    : 'A sibling WAL acquired uncheckpointed frames during save; reload the document before retrying.');
  const walPath = `${databasePath}-wal`;
  let walSize: bigint;
  try {
    walSize = fs.statSync(walPath, { bigint: true }).size;
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return assertBesideAsHeld(databasePath, beside, framesError);
    const message = targetKind === 'saveAsTarget'
      ? 'Cannot verify the Save As target WAL state before replacing it; retry the save.'
      : 'Cannot verify sibling WAL state before replacing the database; reload the document.';
    throw new Error(message, { cause: error });
  }
  if (walSize > BigInt(WAL_HEADER_SIZE_BYTES)) throw framesError();
  // And as the process holding the lock found it in the folder it holds.
  assertBesideAsHeld(databasePath, beside, framesError);
}

/**
 * What the process that holds a save's lock found beside the file in the
 * folder it holds (`beside`), checked as the names are by path: a log with
 * frames refuses as `framesError` says, and a journal's name that leads to
 * something other than a regular file as `refuseJournalName` does. Under
 * that lock SQLite's first read has played back, cleared or removed a journal
 * it found, so a journal there whose first byte is not 0 is one it did not
 * read: refused for a moment. Nothing is checked where nothing was said.
 */
export function assertBesideAsHeld(databasePath: string, beside: Beside | null | undefined, framesError: () => Error): void {
  if (!beside) return;
  if (beside.wal === 'unknown' || beside.journal === 'unknown') {
    throw new Error(`Cannot verify the files beside '${databasePath}' in the folder its lock holds; retry the save.`);
  }
  if (typeof beside.wal === 'number' && beside.wal > WAL_HEADER_SIZE_BYTES) throw framesError();
  if (beside.journal === 'other') refuseJournalName(databasePath, { special: true });
  if (beside.journal === 'hot') throw besideChanged(databasePath);
}

/** A file as a look by path found it, for the runtime to compare (`asJudged` in natives/write-lock.js). */
type FileSeen = 'absent' | { id: string; size: number; bytes: [number, string][] };

/**
 * What a look by path judged at the journal's name beside a database, and at
 * the name of the super-journal a record in it names in the same folder.
 */
export interface JournalSeen {
  journal?: FileSeen;
  superJournal?: { name: string; seen: FileSeen };
}

/** What `lstat` finds at `filePath`, without its bytes; undefined where it cannot tell. */
function seenAt(fs: typeof import('fs'), filePath: string): FileSeen | undefined {
  try {
    const stats = fs.lstatSync(filePath, { bigint: true });
    return stats.isFile() ? { id: `${stats.dev}:${stats.ino}`, size: Number(stats.size), bytes: [] } : undefined;
  } catch (error) {
    return errorCode(error) === 'ENOENT' ? 'absent' : undefined;
  }
}

/**
 * A path as `node:sqlite` takes it. On Windows SQLite does not open a path
 * past 260 characters as it is given ("unable to open database file"), and
 * it adds up to eight characters for its journal. Such a path goes in its
 * extended form, `\\?\C:\...`, which SQLite opens; shorter ones and every
 * path on other platforms go as they are.
 */
export const pathForSqlite = (filePath: string): string =>
  filePath.length < 240 ? filePath : path.toNamespacedPath(filePath);

/** The first eight bytes of a journal header and the last eight of a super-journal record. */
const JOURNAL_MAGIC = [0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7];
/** A super-journal record ends in the name's length and checksum (four bytes each) and the magic. */
const SUPER_JOURNAL_RECORD_TAIL_BYTES = 16;
/** A read-only connection refused a read because a journal needs recovering. */
const SQLITE_READONLY_ROLLBACK = 776;
/** The longest super-journal name read back; a longer one is never taken for one that is gone. */
const SUPER_JOURNAL_NAME_MAX_BYTES = 4096;
/** How SQLite ends a super-journal's name: '-mj', six hex digits, '9' and two hex digits. */
const SUPER_JOURNAL_NAME_END = /-mj[0-9A-F]{6}9[0-9A-F]{2}$/i;

/** Code of the error `assertJournalRecoverable` throws. */
export const JOURNAL_RECOVERY_REFUSED = 'ERR_JOURNAL_RECOVERY_REFUSED';

/**
 * The record that names a super-journal at the end of the rollback journal
 * beside `databasePath`, when the journal could be hot (its first byte is not
 * zero): its last 16 bytes are a length that fits in the file, a checksum and
 * the magic. The checksum and SQLite's limit on the name's length are not
 * checked. `name` is the name, when it is short enough to read and is UTF-8
 * that reads back the same. A journal that cannot be opened or read has no
 * record SQLite could read either.
 */
function superJournalRecordBeside(databasePath: string, seen?: JournalSeen): { name?: string; special?: true; kind?: string; held?: unknown } | undefined {
  const fs = require('fs') as typeof import('fs');
  const journal = `${databasePath}-journal`;
  // A link, a pipe, a socket or a device (the null device too) is not opened
  // (`lookAtJournalName`): SQLite does not follow a link there, and the others
  // hold no journal. Nor is the database or its log index under a second name.
  // O_NONBLOCK, O_NOFOLLOW: POSIX only. A link at the name is not
  // followed, nor kept on Windows (`openJournalName`).
  const opened = openJournalName(fs, journal, () => fs.openSync(journal, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOFOLLOW ?? 0)));
  if (opened.error !== undefined) {
    // Linux refuses it while another program holds a lease, which only a regular file takes.
    if (refusedForWaiting(opened.error)) return { held: opened.error };
    if (errorCode(opened.error) === 'ELOOP') return { special: true };
    if (seen) seen.journal = errorCode(opened.error) === 'ENOENT' ? 'absent' : seenAt(fs, journal);
    return undefined;
  }
  if (opened.fd === undefined) return { special: true, kind: opened.kind };
  const fd = opened.fd;
  try {
    const stats = fs.fstatSync(fd);
    if (!stats.isFile()) return { special: true };
    // The bytes judged, as read.
    const bytes: [number, string][] = [];
    if (seen) {
      const held = fs.fstatSync(fd, { bigint: true });
      seen.journal = { id: `${held.dev}:${held.ino}`, size: Number(held.size), bytes };
    }
    if (stats.size <= SUPER_JOURNAL_RECORD_TAIL_BYTES) return undefined;
    const first = Buffer.alloc(1);
    const tail = Buffer.alloc(SUPER_JOURNAL_RECORD_TAIL_BYTES);
    if (fs.readSync(fd, first, 0, 1, 0) !== 1) return undefined;
    bytes.push([0, first.toString('hex')]);
    if (first[0] === 0) return undefined;
    if (fs.readSync(fd, tail, 0, tail.byteLength, stats.size - tail.byteLength) !== tail.byteLength) return undefined;
    bytes.push([stats.size - tail.byteLength, tail.toString('hex')]);
    const nameLength = tail.readUInt32BE(0);
    if (
      nameLength === 0
      || nameLength > stats.size - tail.byteLength
      || !JOURNAL_MAGIC.every((byte, index) => tail[8 + index] === byte)
    ) {
      return undefined;
    }
    if (nameLength > SUPER_JOURNAL_NAME_MAX_BYTES) return {};
    const named = Buffer.alloc(nameLength);
    if (fs.readSync(fd, named, 0, nameLength, stats.size - tail.byteLength - nameLength) !== nameLength) return {};
    bytes.push([stats.size - tail.byteLength - nameLength, named.toString('hex')]);
    const name = named.toString('utf8');
    return Buffer.from(name, 'utf8').equals(named) ? { name } : {};
  } catch {
    return undefined;
  } finally {
    fs.closeSync(fd);
  }
}

/** Whether `filePath` leads to a regular file, looked at through an open that does not wait. */
function isRegularFileNow(filePath: string): boolean {
  const fs = require('fs') as typeof import('fs');
  let fd: number;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
  } catch {
    return false;
  }
  try {
    return fs.fstatSync(fd).isFile();
  } catch {
    return false;
  } finally {
    closeHere(fs, fd);
  }
}

/**
 * Whether `name`, read from the journal beside `databasePath`, is a
 * super-journal that a commit in the database's own folder could have made and
 * that is not there. No other folder is looked in.
 */
function namesMissingSuperJournal(databasePath: string, name: string, seen?: JournalSeen): boolean {
  if (path.dirname(name) !== path.dirname(databasePath) || !SUPER_JOURNAL_NAME_END.test(name)) return false;
  const fs = require('fs') as typeof import('fs');
  const found = seen && seenAt(fs, name);
  if (seen && found !== undefined) seen.superJournal = { name: path.basename(name), seen: found };
  try {
    fs.statSync(name);
    return false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR';
  }
}

/**
 * Whether SQLite itself finds a journal beside `databasePath` that needs
 * recovering: a read on a read-only connection fails with
 * SQLITE_READONLY_ROLLBACK and recovers nothing. Undefined where SQLite
 * cannot be asked or the file is not a regular file.
 */
export function recoveryPending(databasePath: string): boolean | undefined {
  // POSIX: asked of a child of the save's own, which is ended at its bound
  // (`recoveryPendingInChild`): SQLite opens the journal by its name, and a
  // pipe there would make it wait. No answer is none.
  if (saveChild.enabled && !saveChild.inChild) return recoveryPendingInChild(databasePath, childSettings()) ?? undefined;
  let DatabaseSync: typeof import('node:sqlite').DatabaseSync;
  try {
    ({ DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite'));
  } catch {
    return undefined;
  }
  if (!isRegularFileNow(databasePath)) return undefined;
  let database: import('node:sqlite').DatabaseSync | undefined;
  try {
    database = new DatabaseSync(pathForSqlite(databasePath), { readOnly: true });
    database.prepare('PRAGMA schema_version').get();
    return false;
  } catch (error) {
    return (error as { errcode?: unknown } | null)?.errcode === SQLITE_READONLY_ROLLBACK;
  } finally {
    database?.close();
  }
}

// As natives/native-worker.js and natives/write-lock.js word them. A copy
// leaves out a file of another account, and takes along this account's.
export const OWNER_REASON = 'it belongs to another account, which the database\'s owner and permissions do not let change the database. Ask the person who uses that account about it, or copy the database file alone into a folder of your own and open the copy.';
export const SECOND_NAME_REASON = 'it is also the name of another file, in a folder where other accounts can add files. Copy the database together with that file into a folder of your own and open the copy.';
export const DATABASE_UNSEEN_REASON = 'the database could not be looked at to make sure that the file\'s owner may change it. Try again.';
export const LIST_UNREAD_REASON = 'it belongs to another account, and no program here could read the database\'s access-control entries to make sure that account may change the database. Install getfacl (the acl package), ask the person who uses that account about the file, or use Save As to a folder only you can change.';

/** The owner of a database or of a file beside it, as `assertSidecarsUsable` reads it. Tests replace `of`. */
export const sidecarOwner = { of: (stats: import('fs').Stats, _name: string): number => stats.uid };

/**
 * SQLite takes the files it keeps beside a database (its rollback journal,
 * write-ahead log and that log's index) as part of the database: it plays a
 * journal back into it, reads a log's pages as its pages and copies them in,
 * and writes the database's pages into whichever file is at those names. So
 * such a file is used only when its owner could write the database itself:
 * this account, the database's owner or root, or an account the database
 * lets write it: through its mode, for everyone or for a group the account is
 * in, through its access list, by the account's name or a group it is in
 * (`mayChangeFile`). A
 * journal that another connection is still writing (SQLite does not find it
 * needs recovering, and it has begun with its header) is used too. A name
 * that is also another file's is not used where other accounts can add names
 * to the database's folder; in a folder only this account and root control
 * (backups made by hard links) it is. Windows has no owner to read here: there
 * the runtime library's VFS holds the rule (register_beside_vfs in
 * src/runtime/query-plan.c), and the worker meets it when it opens the file.
 * natives/native-worker.js and natives/write-lock.js keep the same rule, and
 * the runtime library's VFS holds it on the file SQLite opens.
 * No refusal has the file removed: a journal or a log can hold the only copy
 * of what was last written.
 */
export const assertSidecarsUsable = import.meta.env?.VSCODE_BROWSER_EXT ? (_databasePath: string, _judgedByRuntime?: boolean): void => {} : (databasePath: string, judgedByRuntime = false): void => {
  // Where the bundled runtime's library opens them it is the one judge of
  // these files (folder_open in src/runtime/query-plan.c), and it replaces
  // one it refuses that holds nothing SQLite would recover; the runtime's own
  // check refuses as here where its library cannot.
  if (process.platform === 'win32' || judgedByRuntime) return;
  const fs = require('fs') as typeof import('fs');
  let database: import('fs').Stats | undefined;
  try {
    database = fs.statSync(databasePath);
  } catch {
    // Not looked at: a database that is not there has nothing to play back
    // into, but a look that fails does not show that it is gone, so
    // a file beside it of an account other than this one and root
    // is then refused.
  }
  for (const suffix of ['-journal', '-wal', '-shm']) {
    const name = databasePath + suffix;
    let stats: import('fs').Stats;
    try {
      stats = fs.lstatSync(name);
    } catch {
      continue;
    }
    if (!stats.isFile()) continue;
    const owner = sidecarOwner.of(stats, name);
    if (!database) {
      if (owner === process.geteuid?.() || owner === 0) continue;
      throw Object.assign(new Error(
        `SQLite Explorer does not use '${name}', which SQLite would take as part of the database: ${DATABASE_UNSEEN_REASON}`
      ), { code: JOURNAL_RECOVERY_REFUSED });
    }
    const how: { byModeAlone?: boolean } = {};
    const own = owner === process.geteuid?.() || owner === sidecarOwner.of(database, databasePath) || owner === 0;
    // A journal another connection is still writing: asked once, and only where it decides.
    let written: boolean | undefined;
    const beingWritten = (): boolean => (written ??= suffix === '-journal' && startsWithHeader(name) && recoveryPending(databasePath) === false);
    const ownerMay = own || mayChangeFile(databasePath, database, owner, process.platform, how) || beingWritten();
    // Linux, where nothing read the database's access list: another account's
    // journal that is not empty is used only where something other than the
    // mode says that account may write the database (a journal its connection
    // is still writing). The mode's group bits are the list's mask where there
    // is a list, which can refuse an account the mode lets in. Not a log: one
    // that another account's connection keeps open beside a WAL database is
    // the ordinary case in a shared folder.
    let reason: string | undefined;
    if (!ownerMay) reason = OWNER_REASON;
    else if (!own && how.byModeAlone === true && suffix === '-journal' && stats.size > 0 && !beingWritten()) {
      reason = LIST_UNREAD_REASON;
      console.warn(`[SQLite Explorer] '${name}' belongs to account ${owner}, which only the database's mode lets change the database: no program here could read the database's access-control entries, which may refuse that account. It was not used.`);
    }
    else if (stats.nlink > 1 && othersCanAddNamesIn(fs, path.dirname(databasePath))) reason = SECOND_NAME_REASON;
    else continue;
    throw Object.assign(new Error(
      `SQLite Explorer does not use '${name}', which SQLite would take as part of the database: ${reason}`
    ), { code: JOURNAL_RECOVERY_REFUSED });
  }
};

/** The code of a refusal by `assertRenamersMayWrite`. */
export const RENAMERS_REFUSED = 'ERR_FOLDER_RENAMERS_REFUSED';

/**
 * macOS and Linux, where this process's own SQLite takes a save's lock or
 * makes its copy into the file (`lockHere`, `copyHere`), which find the
 * journal and the log beside the file by its path: refused where an account
 * that may rename or remove a name on the way to the database
 * (`renamersOnTheWay`) may not write the database (`databaseLets`), both
 * judged by the same readers (modes, the sticky bit, entries where they are
 * read). SQLite finds the journal and the log through those folders, at
 * the names beside the database, and takes them as part of the database
 * file. With `besideGuarded` the names beside the database are held with
 * entries no other account can remove (`refuseRemovalToOthers`), and the
 * database's own folder is not asked about them. The output channel names
 * each such account or group and why. The reasons are in
 * personal/save-hardening.md.
 */
export const assertRenamersMayWrite = import.meta.env?.VSCODE_BROWSER_EXT ? (_databasePath: string, _besideGuarded: boolean): void => {} : (databasePath: string, besideGuarded: boolean): void => {
  if (process.platform === 'win32') return;
  let database: import('fs').Stats;
  try {
    database = (require('fs') as typeof import('fs')).statSync(databasePath);
  } catch (error) {
    // Where this look fails, the save
    // is refused.
    throw Object.assign(new Error(
      `SQLite Explorer could not look at '${databasePath}' to make sure that every account that can rename files on the way to it may write it. Try the save again, or use Save As to a folder only you can change.`
    ), { code: RENAMERS_REFUSED, cause: error });
  }
  const renamers = renamersOnTheWay(databasePath, besideGuarded);
  if (renamers.length === 0) return;
  const lets = databaseLets(databasePath, database);
  // A folder on a volume that keeps no permissions: every account that
  // reaches it may write the database too. Asked once for each volume, and
  // only here, where it would refuse: on macOS the question starts a program.
  const keepsNone = new Map<string, boolean>();
  const onVolumeThatKeeps = (folder: string): boolean => {
    const fs = require('fs') as typeof import('fs');
    try {
      const stats = fs.statSync(folder, { bigint: true });
      const volume = String(stats.dev);
      if (!keepsNone.has(volume)) keepsNone.set(volume, keepsNoPermissions(fs, folder, stats));
      return !keepsNone.get(volume);
    } catch {
      return true;
    }
  };
  const refused = renamers.filter(each => !lets(each.who) && onVolumeThatKeeps(each.folder));
  if (refused.length === 0) return;
  for (const each of refused) {
    console.warn(`[SQLite Explorer] A save of '${databasePath}' was refused: ${principalName(each.who)} can rename files in ${each.folder} (${each.why}), and the database's owner and permissions do not let it write the database.`);
  }
  throw Object.assign(new Error(
    `Accounts that can rename files in ${refused[0].folder} cannot write this database. Give them write access to the database, or use Save As to a folder only you can change.`
  ), { code: RENAMERS_REFUSED });
};

export const UNREAD_FOLDER_REASON = 'it is also the name of another file, in a folder where SQLite Explorer could not make sure that no other account can add files. Copy the database together with that file and open the copy.';

/** The platform whose rules `assertSecondNamesUsableInThisProcess` holds. Tests replace it. */
export const thisProcessRules: { platform: string } = { platform: import.meta.env?.VSCODE_BROWSER_EXT ? '' : process.platform };

/**
 * Before this process's own SQLite opens `databasePath` for a save's lock,
 * in the same step and after `assertJournalRecoverable`: on Linux a file
 * beside it that has another name too is not used where the folder counts
 * as one other accounts can add files to, or the bundled runtime gave no
 * answer about the folder's NFSv4 access list (`othersCanAddNamesIn` with
 * `unansweredCounts`). Where the runtime takes the lock, its library reads
 * that list on the file SQLite opens, and this is not asked.
 */
export const assertSecondNamesUsableInThisProcess = import.meta.env?.VSCODE_BROWSER_EXT
  ? (_databasePath: string): void => {}
  : (databasePath: string, platform: string = thisProcessRules.platform): void => {
      if (platform !== 'linux') return;
      const fs = require('fs') as typeof import('fs');
      for (const suffix of ['-journal', '-wal', '-shm']) {
        const name = databasePath + suffix;
        let stats: import('fs').Stats;
        try {
          stats = fs.lstatSync(name);
        } catch {
          continue;
        }
        if (!stats.isFile() || stats.nlink <= 1 || !othersCanAddNamesIn(fs, path.dirname(databasePath), platform, hasOnlyItsMode, true)) continue;
        throw Object.assign(new Error(
          `SQLite Explorer does not use '${name}', which SQLite would take as part of the database: ${UNREAD_FOLDER_REASON}`
        ), { code: JOURNAL_RECOVERY_REFUSED });
      }
    };
/** What `assertSidecarsUsableHere` last read on Windows, for each database, while the files it read stay as they were. */
const besideJudged = new Map<string, { key: string; at: number; refusals: ReturnType<typeof windowsBesideFileRefusals> }>();
/** How long a judgement is kept: a save tries its lock again for up to 630 ms (`patiently`). */
const BESIDE_JUDGED_MS = 10_000;

/**
 * Windows: the rule of `assertSidecarsUsable`, for this process's own SQLite
 * (the extension host's lock and copy), which has no runtime library to hold
 * it. A journal, log or log index beside the database that is not empty is
 * used only where its owner, and every account its list lets change it, may
 * change the database (`windowsBesideFileRefusals`, the runtime library's
 * rule). Its owner and list are read by a program, only when there is such
 * a file, and what it read is kept while the files stay as they were. An empty file holds nothing SQLite would
 * read. A name that leads to a link, which SQLite would follow, is not used.
 * A log index, or a log too short to hold one frame, that the rule refuses
 * for its owner, its writers or a second name holds nothing to recover: it is
 * removed by name instead (`takenAwayBeside`), as the runtime library
 * replaces it, and SQLite makes one in its place. One that cannot be removed
 * (another program has it open, as SQLite keeps it) stays refused.
 */
export const assertSidecarsUsableHere = import.meta.env?.VSCODE_BROWSER_EXT ? (_databasePath: string): void => {} : (databasePath: string): void => {
  if (process.platform !== 'win32') return;
  const fs = require('fs') as typeof import('fs');
  let database: import('fs').BigIntStats;
  try {
    database = fs.statSync(databasePath, { bigint: true });
  } catch {
    return;
  }
  const refuse = (name: string, reason: string): Error => Object.assign(new Error(
    `SQLite Explorer does not use '${name}', which SQLite would take as part of the database: ${reason}`
  ), { code: JOURNAL_RECOVERY_REFUSED });
  const beside: { path: string; secondName: boolean }[] = [];
  const seen = new Map<string, import('fs').BigIntStats>();
  const key = [`${database.dev}:${database.ino}`];
  for (const suffix of ['-journal', '-wal', '-shm']) {
    const name = databasePath + suffix;
    let stats: import('fs').BigIntStats;
    try {
      stats = fs.lstatSync(name, { bigint: true });
    } catch {
      continue;
    }
    if (stats.isSymbolicLink()) throw refuse(name, LINK_REASON);
    if (!stats.isFile() || stats.size === 0n) continue;
    beside.push({ path: name, secondName: stats.nlink > 1n });
    seen.set(name, stats);
    key.push(`${suffix} ${stats.dev}:${stats.ino} ${stats.size} ${stats.mtimeNs} ${stats.nlink}`);
  }
  if (beside.length === 0) return;
  const known = besideJudged.get(databasePath);
  let refusals: ReturnType<typeof windowsBesideFileRefusals>;
  if (known && known.key === key.join('|') && Date.now() - known.at < BESIDE_JUDGED_MS) refusals = known.refusals;
  else {
    refusals = windowsBesideFileRefusals(databasePath, beside);
    besideJudged.set(databasePath, { key: key.join('|'), at: Date.now(), refusals });
  }
  // Each time, judged or kept: a file another program let go of meanwhile is removed now.
  const left = refusals.filter(refused => !takenAwayBeside(fs, databasePath, refused, seen.get(refused.path)));
  // What is beside the database changed: judged again next time.
  if (left.length !== refusals.length) besideJudged.delete(databasePath);
  const refused = left[0];
  if (refused) {
    throw refuse(refused.path, refused.reason === 'owner' ? OWNER_REASON
      : refused.reason === 'writers' ? WRITERS_REASON
      : refused.reason === 'second name' ? SECOND_NAME_REASON : UNREAD_OWNER_REASON);
  }
};

/** SQLite's log: a header of 32 bytes, then frames of a header of 24 bytes and a page each. */
const WAL_FRAME_HEADER_BYTES = 24;

/**
 * Windows: whether the log at `name`, as `stats` found it, is too short to
 * hold one whole frame of the database at `databasePath`, by its page size
 * and, where the log has a header that names one, by the smaller of the two
 * (SQLite reads frames of the size its header names). False where either
 * cannot be read.
 */
function holdsNoFrame(fs: typeof import('fs'), databasePath: string, name: string, stats: import('fs').BigIntStats): boolean {
  const readAt = (at: string, bytes: number, offset: number, same?: import('fs').BigIntStats): Buffer | undefined => {
    let fd: number | undefined;
    try {
      fd = fs.openSync(at, fs.constants.O_RDONLY);
      if (same) {
        const opened = fs.fstatSync(fd, { bigint: true });
        if (opened.dev !== same.dev || opened.ino !== same.ino) return undefined;
      }
      const read = Buffer.alloc(bytes);
      return fs.readSync(fd, read, 0, bytes, offset) === bytes ? read : undefined;
    } catch {
      return undefined;
    } finally {
      if (fd !== undefined) {
        if (same) fs.closeSync(fd);
        else closeHere(fs, fd);
      }
    }
  };
  const header = readAt(databasePath, 2, 16);
  if (!header) return false;
  let pageSize = header.readUInt16BE(0) === 1 ? 65536 : header.readUInt16BE(0);
  if (pageSize < 512 || (pageSize & (pageSize - 1)) !== 0) return false;
  if (stats.size >= BigInt(WAL_HEADER_SIZE_BYTES)) {
    const named = readAt(name, 4, 8, stats)?.readUInt32BE(0);
    if (named === undefined) return false;
    if (named >= 512 && named <= 65536 && (named & (named - 1)) === 0 && named < pageSize) pageSize = named;
  }
  return stats.size < BigInt(WAL_HEADER_SIZE_BYTES + WAL_FRAME_HEADER_BYTES + pageSize);
}

/**
 * Windows: whether the file `refused` names, beside `databasePath` and
 * refused by the rule of `assertSidecarsUsableHere` for its owner, its
 * writers or a second name, is gone from that name: a log index, or a log
 * that holds no whole frame (`holdsNoFrame`), still the file `stats` found,
 * is removed by name, which the output channel says. SQLite opens both
 * without sharing their removal, so one a connection still has open is not
 * removed, and stays refused.
 */
function takenAwayBeside(fs: typeof import('fs'), databasePath: string, refused: ReturnType<typeof windowsBesideFileRefusals>[number], stats: import('fs').BigIntStats | undefined): boolean {
  if (refused.reason === 'unread' || !stats) return false;
  const suffix = refused.path.slice(databasePath.length);
  if (suffix !== '-shm' && !(suffix === '-wal' && holdsNoFrame(fs, databasePath, refused.path, stats))) return false;
  try {
    const now = fs.lstatSync(refused.path, { bigint: true });
    if (now.dev !== stats.dev || now.ino !== stats.ino || now.size !== stats.size || now.mtimeNs !== stats.mtimeNs) return false;
    fs.unlinkSync(refused.path);
  } catch (error) {
    // Removed meanwhile: nothing at the name. Kept open by another program, or not this account's to remove: refused.
    return (error as NodeJS.ErrnoException)?.code === 'ENOENT';
  }
  const why = refused.reason === 'owner' ? 'of an account that may not change the database'
    : refused.reason === 'writers' ? 'that accounts that may not change the database could change'
    : 'that had another name in a folder where others can add files';
  runtimeWriteLock.log?.(`SQLite Explorer removed '${refused.path}', a file ${why} that SQLite would have taken as part of the database beside it and that held nothing to recover; SQLite makes one of its own in its place.`);
  return true;
}

export const LINK_REASON = 'it is a link, which SQLite would follow to another file. Remove the link, or copy the database file alone into a folder of your own and open the copy.';
export const UNREAD_OWNER_REASON = 'its owner, or the database\'s permissions, could not be read (PowerShell\'s Get-Acl gave no answer). Copy the database file alone into a folder of your own and open the copy.';
export const WRITERS_REASON = 'it can be changed by accounts that cannot change the database. Give it the same permissions as the database and none inherited from its folder (or ask its owner to), then open the database again.';

/**
 * The first byte of the file at `name`; undefined where it has none or cannot
 * be read. Only a regular file there is opened, never through a link
 * (O_NOFOLLOW), and without waiting.
 */
function firstByteOf(name: string): number | undefined {
  const fs = require('fs') as typeof import('fs');
  let fd: number | undefined;
  try {
    // Never the database or its log index under a second name, nor on Windows a file other than the one looked at (`openJournalName`).
    fd = openJournalName(fs, name, () => fs.openSync(name, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOFOLLOW ?? 0))).fd;
    if (fd === undefined) return undefined;
    if (!fs.fstatSync(fd).isFile()) return undefined;
    const first = Buffer.alloc(1);
    return fs.readSync(fd, first, 0, 1, 0) === 1 ? first[0] : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** Whether the file at `name` starts with a byte other than zero (`firstByteOf`). */
const startsWithHeader = (name: string): boolean => (firstByteOf(name) ?? 0) !== 0;

/**
 * Before a save's copy is renamed to a name that has no database under it:
 * SQLite takes a journal or a log beside that name as part of whatever
 * database has the name, so one that holds something refuses the save. By
 * SQLite's own rules an empty file, a journal that starts with a zero byte
 * and a log no longer than its header hold nothing, and stay. What is not a
 * regular file, or cannot be looked at, refuses as well. Nothing is removed.
 */
export function assertNothingBesideNewName(fs: Pick<NodeFs, 'lstatSync'>, databasePath: string): void {
  for (const [suffix, nothing] of [['-journal', 0], ['-wal', WAL_HEADER_SIZE_BYTES]] as const) {
    const name = databasePath + suffix;
    let cause: unknown;
    try {
      const found = fs.lstatSync(name);
      if (found.isFile() && (found.size <= nothing || (suffix === '-journal' && firstByteOf(name) === 0))) continue;
    } catch (error) {
      if (errorCode(error) === 'ENOENT') continue;
      cause = error;
    }
    throw besideNewName(databasePath, name, cause);
  }
}

/** The refusal of a save to the new name `databasePath` for the file `name` beside it, here and through a workspace's file system. */
export function besideNewName(databasePath: string, name: string, cause: unknown): Error {
  return new Error(
    `The database was not saved as '${databasePath}': '${name}' is already there, and SQLite would take it as part of the new file. `
    + 'Move it away if no other database needs it, or use Save As to another name.',
    { cause }
  );
}

/**
 * Refuse to let SQLite open `databasePath` read-write when the rollback
 * journal beside it is hot and names a super-journal. SQLite itself decides
 * whether the journal is hot: a read on a read-only connection fails with
 * SQLITE_READONLY_ROLLBACK when it is. A journal whose super-journal is
 * missing from the database's folder, and any other journal, is left to
 * SQLite.
 *
 * Before a save (`beforeSave`), the journal's name must also be free or lead
 * to a regular file that can be opened without waiting; otherwise the save is
 * refused, for a moment (`momentary`) while another program holds the file.
 * `journalHeld`: the save holds the journal's name itself, as an empty file.
 */
export function assertJournalRecoverable(databasePath: string, beforeSave = false, journalHeld = false, seen?: JournalSeen, judgedByRuntime = false): void {
  assertSidecarsUsable(databasePath, judgedByRuntime);
  // The journal's name holds an empty file of this save's own (`holdBesideNames`): no record to read.
  if (journalHeld) return;
  const record = superJournalRecordBeside(databasePath, seen);
  if (record?.special || record?.held) {
    if (beforeSave) refuseJournalName(databasePath, record);
    return;
  }
  if (!record || (record.name !== undefined && namesMissingSuperJournal(databasePath, record.name, seen))) return;
  // Without SQLite to ask, or for anything but a regular file, the record decides.
  if (!(recoveryPending(databasePath) ?? true)) return;
  // The open shows such a database read-only from a copy instead (recoveredView.ts).
  throw Object.assign(new Error(
    `The rollback journal '${databasePath}-journal' holds a transaction that SQLite Explorer does not recover. `
    + 'Open the database with the program that wrote it first.'
  ), { code: JOURNAL_RECOVERY_REFUSED, superJournalRecord: databasePath });
}

/**
 * The part of `assertJournalRecoverable(databasePath, true)` that is about
 * the journal's name, for a save whose SQLite is the bundled runtime's.
 */
export function assertJournalNameUsable(databasePath: string): void {
  assertSidecarsUsable(databasePath);
  const record = superJournalRecordBeside(databasePath);
  if (record?.special || record?.held) refuseJournalName(databasePath, record);
}

function refuseJournalName(databasePath: string, record: { special?: true; kind?: string; held?: unknown }): never {
  const journal = `${databasePath}-journal`;
  if (record.special) {
    throw new Error(
      `Cannot save '${databasePath}': the name of its rollback journal, '${journal}', `
      + (record.kind?.endsWith('under another name') ? `is ${record.kind}. ` : 'leads to something other than a regular file. ')
      + 'The file was not changed.'
    );
  }
  throw Object.assign(new Error(
    `Another program holds '${journal}' and has not let it be opened: close the database there and save again.`,
    { cause: record.held }
  ), { momentary: true });
}

/**
 * Hold SQLite's own exclusive lock through the final identity/WAL gate and, where
 * the platform permits renaming an open database, through the rename itself.
 *
 * Synchronous host code only excludes another extension-host task. A different
 * process can still switch a rollback database to WAL and commit after the last
 * stat unless SQLite itself excludes every connection. In particular, a clean
 * WAL has no frames to detect, but each attached WAL peer retains a shared lock
 * on the main file. EXCLUSIVE locking mode plus BEGIN EXCLUSIVE must displace
 * that lock, so replacement fails closed while any WAL peer can retain the old
 * inode and later write through the shared WAL pathname.
 *
 * Given the file the save resolved, the lock is taken by the bundled runtime
 * where one is registered (`lockThroughRuntime`): its SQLite, not the
 * editor's, makes the connection's first read, and only on that file. It
 * resolves to the lock then. Otherwise, and where the runtime cannot be
 * started, this process's SQLite takes it, with the names beside the file
 * held while it does (`holdBesideNames`).
 */
export function acquireSqliteWriteLock(databasePath: string): PagedSaveWriteLock;
export function acquireSqliteWriteLock(databasePath: string, file?: LockedFile): PagedSaveWriteLock | Promise<PagedSaveWriteLock>;
export function acquireSqliteWriteLock(databasePath: string, file?: LockedFile): PagedSaveWriteLock | Promise<PagedSaveWriteLock> {
  if (!file || !lockThroughRuntimeOn) return lockHere(databasePath);
  const now = (): PagedSaveWriteLock | Promise<PagedSaveWriteLock> => {
    // Taken here instead (lockAwayOn), the lock checks the files beside the file again itself.
    const throughRuntime = runtimeLockAvailable();
    assertJournalRecoverable(databasePath, true, false, undefined, throughRuntime);
    return throughRuntime ? lockThroughRuntimeOn(databasePath, file) : lockAwayOn(databasePath, file);
  };
  return leasedForTheLock(databasePath) ? untilLetGo(databasePath, file).then(async () => await patiently(now, undefined, file.signal)) : now();
}

/**
 * Linux: whether another program holds a lease on the journal or the log
 * beside the database at `databasePath`, as a file server does for its
 * client (Samba's oplocks, NFS delegations): an open of the regular file
 * there that does not wait is refused for waiting. Read-write where this
 * account may, as the lock and the copy open them, so that a lease held for
 * reading counts too. Not the database itself nor the log index: this
 * process's SQLite keeps its locks on them, and closing a descriptor of the
 * file lets those go; so neither is opened under the name of the journal or
 * the log either (`lookAtJournalName`), and a descriptor that turns out to
 * be one is kept open (`keptIfSecondName`). The runtime's own open of the
 * database waits for a lease on it, off this thread.
 */
function leasedForTheLock(databasePath: string): boolean {
  if (process.platform !== 'linux') return false;
  const fs = require('fs') as typeof import('fs');
  return [`${databasePath}-journal`, `${databasePath}-wal`].some(name => {
    try {
      if (!fs.lstatSync(name).isFile()) return false;
    } catch {
      return false;
    }
    // The database or its log index under a second name holds no lease of another program's to wait for.
    if (!lookAtJournalName(fs, name).opens) return false;
    for (const access of [fs.constants.O_RDWR, fs.constants.O_RDONLY]) {
      try {
        // Not through a link at the name.
        const fd = fs.openSync(name, access | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW);
        if (keptIfSecondName(fs, fd, name) === undefined) fs.closeSync(fd);
        return false;
      } catch (error) {
        if (refusedForWaiting(error)) return true;
        if (!['EACCES', 'EPERM', 'EROFS'].includes(errorCode(error) ?? '')) return false;
      }
    }
    return false;
  });
}

/**
 * Waits while another program's lease keeps the journal or the log beside
 * the database at `databasePath` from being opened, never with an open that waits:
 * each refused open asks that program to let go, and once the kernel's
 * lease-break time has passed the lease is gone (`OPEN_RETRY_LIMIT_MS`).
 * The checks before each attempt at the lock run on each look, so a
 * cancelled save stops. Past the limit, the lock goes ahead as before.
 */
async function untilLetGo(databasePath: string, file: LockedFile): Promise<void> {
  const since = performance.now();
  for (;;) {
    file.beforeEachAttempt?.();
    if (!leasedForTheLock(databasePath) || performance.now() - since >= OPEN_RETRY_LIMIT_MS) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

/** Whether this account may write the file `filePath` names. */
export function writableHere(fs: NodeFs, filePath: string): boolean {
  try {
    fs.accessSync(filePath, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * The names SQLite looks for beside `databasePath` and takes as part of the
 * database when it opens it, its rollback journal and its write-ahead log,
 * held for the extension host's own lock: each name that is free is made an
 * empty file of this account's before what is at those names is checked and
 * SQLite opens the file by name. An empty journal is not played back and an
 * empty log has no pages. A name that is taken, or cannot be made here, is
 * left to the checks. `letGo` removes each file made here that is still under
 * its name and still empty, once SQLite holds its lock or has failed to take
 * it; `journal` says whether the journal's name was held where no other
 * program can take it back (Windows).
 *
 * POSIX: owner-only, not followed. In a folder where other accounts may add
 * names but not remove or replace this account's files (a sticky folder), no
 * other file can take those names while they are held. For a copy into the
 * database (`forCopy`, its device and number) they get the database's list
 * (`listForBeside`) before SQLite opens them; on macOS, where that list was
 * read, each is made in a directory of this account's own and given its name
 * by a link (`linkedFromOwnFolder`), and made in its folder where the list
 * then is not set or the link cannot be made. For a lock alone on macOS each
 * is made by a link too, and where the link cannot be made, in its folder
 * with nothing that folder hands down (`madeBare`); it gets no list, since
 * SQLite neither writes into it nor gives it a mode, and it is removed once
 * SQLite holds the lock. Where neither can be made it is made in its folder.
 *
 * Windows: SQLite takes a file of no length at those names for no file
 * (`winAccess`) and does not open it, so the journal, and the log beside a
 * database that is not in WAL mode, are held open shared with no one: no
 * other program, whatever its rights, can open, rename or remove them while
 * they are held. Beside a database in WAL mode SQLite opens the log, which no
 * handle of this process may then hold: it is made in a directory of this
 * account's own in its temporary folder, whose access list it takes, and
 * given its name beside the database by a hard link (`linkedFromOwnFolder`),
 * so that no other account may open, rename or remove it; SQLite then shares
 * it without delete. `assertKept` says whether that name still leads to it
 * once SQLite has the file open. Where the temporary folder is on another
 * volume, the log is held as Node shares a file until SQLite has it open.
 */
export const holdBesideNames = import.meta.env?.VSCODE_BROWSER_EXT ? (_databasePath: string, _forCopy?: { dev: bigint; ino: bigint }) => ({ letGo: (): void => {}, assertKept: (): void => {}, journal: false, guarded: new Set<string>() }) : (databasePath: string, forCopy?: { dev: bigint; ino: bigint }): { letGo(): void; assertKept(): void; journal: boolean; guarded: ReadonlySet<string> } => {
  const fs = require('fs') as typeof import('fs');
  const windows = process.platform === 'win32';
  const made: Array<{ name: string; fd: number | undefined; dev: bigint; ino: bigint; linked: boolean; guarded?: boolean }> = [];
  // POSIX, for a copy into the database, device and number `forCopy`: the
  // list the files held are to get, read before they are made.
  const list = !windows && forCopy ? listForBeside(fs, { path: databasePath, ...forCopy }) : undefined;
  if (!windows && forCopy && list === undefined && !besideListUnread.said) {
    besideListUnread.said = true;
    runtimeWriteLock.log?.(`A file SQLite kept beside '${databasePath}' while the save wrote into it had what its folder hands down and the database's mode: the database's access list could not be read.`);
  }
  // macOS, where that list was read, and for a lock alone: made in a
  // directory of this account's own and given its name by a link, so that
  // nothing the folder hands down applies to it. Whether its group decides
  // who may read it once SQLite gives it the database's mode (the group's
  // bits of that mode); for a lock alone it never does.
  const linking = process.platform === 'darwin' && (forCopy === undefined || list !== undefined);
  let groupMatters = forCopy !== undefined;
  if (linking && forCopy) {
    try {
      groupMatters = (fs.lstatSync(databasePath).mode & 0o070) !== 0;
    } catch {
      // Taken to decide.
    }
  }
  const make = (suffix: string, link: boolean): void => {
    const name = databasePath + suffix;
    let fd: number;
    try {
      const shared = windows && suffix === '-wal' && inWalMode(fs, databasePath);
      if (shared || link) {
        // For a lock alone (macOS), given before its name the entries that
        // let no other account remove or rename it (`refuseRemovalToOthers`).
        const linked = linkedFromOwnFolder(fs, name, link, groupMatters, link && !forCopy);
        if (linked) {
          made.push({ name, ...linked, linked: link });
          return;
        }
      }
      // macOS, a lock alone, where the link could not be made (the temporary
      // folder on another volume): made in its folder with nothing that
      // folder hands down. A name taken there, or refused, is left to the
      // checks; where no program answers it is made as before.
      if (link && !forCopy) {
        const bare = heldBare(fs, name);
        if (bare === 'left') return;
        if (bare) {
          made.push({ name, ...bare, linked: false });
          return;
        }
      }
      const flags = fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL
        | (windows ? (shared ? 0 : SHARED_WITH_NO_ONE) : fs.constants.O_NOFOLLOW);
      try {
        fd = fs.openSync(name, flags, 0o600);
      } catch (error) {
        // Windows: a journal at the name that holds nothing to recover is taken away and the name held (`freeJournalName`).
        if (!windows || suffix !== '-journal' || (error as NodeJS.ErrnoException)?.code !== 'EEXIST') throw error;
        if (freeJournalName(fs, databasePath, name) === 'left') throw error;
        try {
          fd = fs.openSync(name, flags, 0o600);
        } catch (again) {
          // Another file is at the name: tried again as a refused lock is, then refused.
          throw Object.assign(new Error(SAVE_TARGET_CHANGED, { cause: again }), { besideRefused: true as const, momentary: true });
        }
      }
    } catch (error) {
      // A refusal over the file at the journal's name stops the lock; anything else leaves the name to the checks.
      if (refusedBeside(error)) throw error;
      return;
    }
    try {
      const { dev, ino } = fs.fstatSync(fd, { bigint: true });
      made.push({ name, fd, dev, ino, linked: false });
    } catch {
      fs.closeSync(fd);
    }
  };
  const letGoOf = ({ name, fd, dev, ino }: (typeof made)[number]): void => {
    // Windows: this process's own handle, shared with no one, would refuse the removal.
    if (windows && fd !== undefined) fs.closeSync(fd);
    try {
      const now = fs.lstatSync(name, { bigint: true });
      if (now.dev === dev && now.ino === ino && now.size === 0n) fs.unlinkSync(name);
    } catch {
      // Gone already, or SQLite has the log open (Windows): SQLite removes that one when it closes it.
    } finally {
      if (!windows && fd !== undefined) fs.closeSync(fd);
    }
  };
  for (const suffix of ['-journal', '-wal']) make(suffix, linking);
  // Linux, beside a database whose list goes no further than its mode: what
  // the folder's default entries gave the files held is taken off, since the
  // mask SQLite's mode then gives them would let in the accounts those
  // entries name.
  if (process.platform === 'linux' && list === null) {
    const held = made.flatMap(each => (each.fd === undefined ? [] : [{ fd: each.fd, path: each.name }]));
    if (!takeHandedDownOff(held) && !besideHandedDownKept.said) {
      besideHandedDownKept.said = true;
      runtimeWriteLock.log?.(`A file SQLite kept beside '${databasePath}' while the save wrote into it kept what its folder hands down: it could not be taken off.`);
    }
  }
  // The database's list on each file held, through its descriptor, before
  // SQLite opens it. Where it is not set, a file made by a link is made again
  // in its folder, which gives it what the folder hands down, and the log
  // says so.
  if (list) {
    const refused = made.filter(each => each.fd !== undefined && !giveListBeside(each.fd, list));
    for (const each of refused) {
      if (!each.linked) continue;
      letGoOf(each);
      made.splice(made.indexOf(each), 1);
      make(each.name.slice(databasePath.length), false);
    }
    if (refused.length > 0) {
      runtimeWriteLock.log?.(`A file SQLite kept beside '${databasePath}' while the save wrote into it had what its folder hands down and the database's mode, not the database's access list.`);
    }
  }
  const letGo = (): void => {
    for (const each of made) letGoOf(each);
  };
  // Windows: the log made by a link, which SQLite shares without delete once it has it open, so
  // that what the name leads to then is what SQLite opened.
  const assertKept = (): void => {
    for (const { name, fd, dev, ino } of made) {
      if (fd !== undefined) continue;
      let now: import('fs').BigIntStats | undefined;
      try {
        now = fs.lstatSync(name, { bigint: true });
      } catch {
        // Gone: not the file made.
      }
      if (now?.dev !== dev || now?.ino !== ino) {
        throw new Error(`The write-ahead log beside '${databasePath}' was replaced as SQLite opened it. The file was not changed.`);
      }
    }
  };
  // Only where no other program can take the name back: elsewhere the journal is read as before.
  // `guarded`: the names held whose file no other account may remove or rename (macOS, a lock alone).
  return { letGo, assertKept, journal: windows && made.some(({ name }) => name.endsWith('-journal')), guarded: new Set(made.filter(each => each.guarded).map(each => each.name)) };
};

/** Whether the log has said that the list of a database a save wrote into could not be read for the files beside it. */
export const besideListUnread = { said: false };

/**
 * macOS: `name` made an empty file of this account's in its folder with
 * nothing that folder hands down (`madeBare`), opened by its name and kept
 * only where it is the very file made, with no other name and no entry; its
 * descriptor, device and number. 'left' where the name is taken or the
 * system refuses this account the name there, or where what the name then
 * leads to is not that file; undefined where no program answers or the
 * folder cannot be opened, and where the file made was given an entry all the
 * same, which is then removed.
 */
function heldBare(fs: NodeFs, name: string): { fd: number; dev: bigint; ino: bigint } | 'left' | undefined {
  let folder: number;
  try {
    folder = fs.openSync(path.dirname(name), fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  } catch {
    return undefined;
  }
  let answer: ReturnType<typeof madeBare>;
  try {
    answer = madeBare(folder, path.basename(name), 'file');
  } finally {
    fs.closeSync(folder);
  }
  if (answer === 'exists' || answer === 'refused') return 'left';
  if (answer === undefined) return undefined;
  let fd: number | undefined;
  try {
    fd = fs.openSync(name, fs.constants.O_RDWR | fs.constants.O_NOFOLLOW);
    const opened = fs.fstatSync(fd, { bigint: true });
    if (BigInt.asUintN(64, opened.dev) === answer.dev && opened.ino === answer.ino && opened.uid === answer.uid && opened.nlink === 1n && opened.size === 0n) {
      if (answer.bare) return { fd, dev: opened.dev, ino: opened.ino };
      // Given an entry all the same: removed while it is still the empty file made.
      fs.unlinkSync(name);
      fs.closeSync(fd);
      return undefined;
    }
  } catch {
    // Not the file made: left as it is.
  }
  if (fd !== undefined) fs.closeSync(fd);
  return 'left';
}

/** Whether the log has said that what a folder hands down could not be taken off a file held beside a database (Linux). */
export const besideHandedDownKept = { said: false };

/**
 * An empty file made in a fresh directory of this account's own in its
 * temporary folder, then given `name` by a hard link and left with that name
 * only; its device and number, and with `keep` its descriptor, kept open.
 * On Windows it takes that folder's access list. With `keep` (macOS) it has
 * nothing the folder of `name` hands down, and the group a file made in that
 * folder gets; where this account may not give it that group, the temporary
 * folder's, unless `groupMatters`. Undefined where the temporary folder is on another volume than
 * `name`'s folder, where `name` is taken, or where a step fails. The
 * directory of this account's own is removed in every case.
 */
function linkedFromOwnFolder(fs: NodeFs, name: string, keep = false, groupMatters = true, refuseRemoval = false): { fd: number | undefined; dev: bigint; ino: bigint; guarded: boolean } | undefined {
  const temporaryFolder = (require('os') as typeof import('os')).tmpdir();
  let own: string;
  let folder: import('fs').BigIntStats;
  try {
    folder = fs.statSync(path.dirname(name), { bigint: true });
    if (fs.statSync(temporaryFolder, { bigint: true }).dev !== folder.dev) return undefined;
    own = fs.mkdtempSync(path.join(temporaryFolder, 'sqlite-explorer-name-'));
  } catch {
    return undefined;
  }
  const first = path.join(own, 'held');
  let guarded = false;
  let fd: number | undefined;
  let made: import('fs').BigIntStats | undefined;
  const closeHeld = (): void => {
    try {
      if (fd !== undefined) fs.closeSync(fd);
    } catch {
      // Only held.
    }
    fd = undefined;
  };
  try {
    fd = fs.openSync(first, fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
    try {
      made = fs.fstatSync(fd, { bigint: true });
      if (keep && made.gid !== folder.gid) {
        try {
          fs.fchownSync(fd, -1, Number(folder.gid));
        } catch (error) {
          if (groupMatters) throw error;
        }
      }
      // Set here, in this account's own directory, before the file has a
      // name in the database's folder: from then on no other account may
      // remove it, rename it away or rename another file onto its name. Where
      // they cannot be set (the programs turned off, or refused three times)
      // the name is held as before and `guarded` says it is not.
      if (refuseRemoval) guarded = refuseRemovalToOthers(fd, first);
    } finally {
      if (!keep) closeHeld();
    }
    fs.linkSync(first, name);
  } catch {
    closeHeld();
    return undefined;
  } finally {
    try {
      fs.rmSync(own, { recursive: true, force: true });
    } catch {
      // A directory of this account's own in its temporary folder, with at most an empty file.
    }
  }
  // With `keep`: the name given is the file's only one once that directory is removed.
  if (fd !== undefined) {
    let names = 0n;
    try {
      names = fs.fstatSync(fd, { bigint: true }).nlink;
    } catch {
      // Not known: taken for more than one.
    }
    if (names !== 1n) {
      try {
        const now = fs.lstatSync(name, { bigint: true });
        if (now.dev === made!.dev && now.ino === made!.ino) fs.unlinkSync(name);
      } catch {
        // Gone already.
      }
      closeHeld();
      return undefined;
    }
  }
  return { fd, dev: made!.dev, ino: made!.ino, guarded };
}

/**
 * Windows: the name of the journal beside `databasePath` held for a copy into
 * the file made in the extension host (`copyHere`), from before its checks
 * until `letGo`. SQLite then finds this empty file there at its first read
 * and recovers from nothing, and writes the copy's journal into it and
 * removes it at the end. Made in a directory of this account's own in its
 * temporary folder and given the name by a hard link (`linkedFromOwnFolder`),
 * so that it has that folder's list, which lets no other account write into
 * it. A file at the name that holds nothing to recover is taken away first
 * (`freeJournalName`); one that holds something is left to the checks, and
 * nothing is held. Where the file cannot be linked from the temporary folder
 * (that folder on another volume, or the link refused), nothing is copied:
 * `refused` says why, and the output channel too.
 *
 * The file is also held open through SQLite, which opens a file without
 * sharing its removal, as Node's own open cannot (`hold` in
 * windowsAccessList.ts holds a target the same way), until `release`: no
 * one, whatever their rights in the folder, can remove it or rename it, nor
 * put another file in its place. SQLite's own handle of the journal does not
 * share its removal either, so the copy releases it once a step has written
 * into the file (`copyHere`): SQLite cannot remove the journal at the end
 * of the copy while it is held. `release` is undefined where nothing is held
 * open, and nothing is where `holdOpen` is false: a copy of one step, or into
 * a file of no bytes, which SQLite's first read would remove the journal
 * beside.
 *
 * Where its open fails, or where the name leads to a file
 * other than the one made, that attempt is
 * given nothing to copy beside (`taken`),
 * and the attempt is made again from its first check, as a refused copy is,
 * once in a save (`copyInto`). The file is removed where it can be; where
 * it cannot, it is kept in `takenJournals`, and an attempt that finds the
 * name still leading to it is refused in the same way.
 */
export const holdJournalForCopy = import.meta.env?.VSCODE_BROWSER_EXT
  ? (_databasePath: string, _holdOpen?: boolean): { letGo(): void; release?: () => void; taken?: true; refused?: string } => ({ letGo: (): void => {} })
  : (databasePath: string, holdOpen = true): { letGo(): void; release?: () => void; taken?: true; refused?: string } => {
    const fs = require('fs') as typeof import('fs');
    const name = `${databasePath}-journal`;
    const earlier = takenJournals.get(name);
    if (earlier) {
      if (keptAtName(fs, name, earlier)) return { taken: true, letGo: (): void => {} };
      takenJournals.delete(name);
    }
    let made: { dev: bigint; ino: bigint } | undefined = linkedFromOwnFolder(fs, name);
    if (!made) {
      // A file there that holds something is left to the checks; one that holds nothing is taken away first.
      if (freeJournalName(fs, databasePath, name) === 'left') return { letGo: (): void => {} };
      made = linkedFromOwnFolder(fs, name);
      if (!made) {
        let there = false;
        try {
          fs.lstatSync(name);
          there = true;
        } catch {
          // Still free: the link cannot be made.
        }
        // Another file at the name: as a file opened elsewhere (`taken`).
        if (there) return { taken: true, letGo: (): void => {} };
        try {
          runtimeWriteLock.log?.(`A save into '${databasePath}' was refused: the file SQLite writes beside a database during such a save is made in this account's temporary folder, with that folder's permissions, and given its name by a link, which cannot be made there (the temporary folder is on another drive, or the link was refused). Made in the database's folder it would get the permissions that folder gives new files.`);
        } catch {
          // Saying it is not worth failing over.
        }
        return { refused: notLinked(databasePath), letGo: (): void => {} };
      }
    }
    let open: import('node:sqlite').DatabaseSync | undefined;
    let taken = false;
    if (holdOpen) {
      let DatabaseSync: typeof import('node:sqlite').DatabaseSync | undefined;
      try {
        ({ DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite'));
      } catch {
        // Not in this runtime: held as before.
      }
      try {
        if (!DatabaseSync) throw new Error('node:sqlite is not available');
        // Read-only: it takes no lock and runs no statement.
        open = new DatabaseSync(path.toNamespacedPath(name), { readOnly: true });
        // Once it is open the name cannot change: it must lead to the file made.
        const now = fs.lstatSync(name, { bigint: true });
        if (now.dev !== made.dev || now.ino !== made.ino) throw new Error('another file under the name');
      } catch {
        try {
          open?.close();
        } catch {
          // Let go either way.
        }
        open = undefined;
        taken = DatabaseSync !== undefined;
        if (!taken && !journalNotHeldOpenSaid) {
          journalNotHeldOpenSaid = true;
          try {
            runtimeWriteLock.log?.('The journal\'s name beside a database could not be held open for a copy made without the runtime; the copy went on with the name held as before.');
          } catch {
            // Saying it is not worth failing over.
          }
        }
      }
    }
    if (taken) {
      if (!journalTakenSaid) {
        journalTakenSaid = true;
        try {
          runtimeWriteLock.log?.('A save did not write into a database: another program opened the file it made for the journal beside it as soon as that file had the journal\'s name. The save was tried again, and fails while that goes on.');
        } catch {
          // Saying it is not worth failing over.
        }
      }
      if (keptAtName(fs, name, made!)) takenJournals.set(name, made!);
      return { taken: true, letGo: (): void => {} };
    }
    const release = (): void => {
      const held = open;
      open = undefined;
      try {
        held?.close();
      } catch {
        // Let go either way.
      }
    };
    return {
      ...(open ? { release } : {}),
      letGo: () => {
        release();
        try {
          const now = fs.lstatSync(name, { bigint: true });
          if (now.dev === made.dev && now.ino === made.ino && now.size === 0n) fs.unlinkSync(name);
        } catch {
          // Removed by SQLite at the end of the copy.
        }
      }
    };
  };

// Said once in a session: the journal's name could not be held open (`holdJournalForCopy`).
let journalNotHeldOpenSaid = false;
// Said once in a session: a file made for the journal's name was opened by another program (`holdJournalForCopy`).
let journalTakenSaid = false;

// The files made for a journal's name that another program opened, by that name (`holdJournalForCopy`).
const takenJournals = new Map<string, { dev: bigint; ino: bigint }>();

/** The refusal of a copy into `databasePath` whose journal's file cannot be linked from the temporary folder (`holdJournalForCopy`). */
const notLinked = (databasePath: string): string =>
  `Cannot write into '${databasePath}' where it is: it keeps permissions of its own, and SQLite Explorer can make the file SQLite writes beside it only on the drive of this account's temporary folder. `
  + 'Use Save As to save the database to another location. The file was not changed.';

/**
 * Windows: whether the regular file at `name`, as `stats` found it, holds
 * nothing SQLite would recover: it is empty, or its first byte is 0 (SQLite
 * reads no journal past that). Opened only where the open finds that file.
 */
function holdsNothingToRecover(fs: NodeFs, name: string, stats: import('fs').BigIntStats): boolean {
  if (stats.size === 0n) return true;
  let fd: number | undefined;
  try {
    fd = fs.openSync(name, fs.constants.O_RDONLY);
    const opened = fs.fstatSync(fd, { bigint: true });
    if (opened.dev !== stats.dev || opened.ino !== stats.ino) return false;
    const first = Buffer.alloc(1);
    return fs.readSync(fd, first, 0, 1, 0) === 1 && first[0] === 0;
  } catch {
    // Not read: taken to hold something, which the checks then judge.
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * Windows: the journal's name beside `databasePath` made free for a file this
 * save holds there, where a regular file at it holds nothing to recover
 * (`holdsNothingToRecover`), whoever's it is: it is removed. One that cannot
 * be removed (a program keeps it open without sharing its removal, or this
 * account may not remove it) is left where every account that may write it
 * may change the database (`windowsBesideFileWriters`); otherwise the save is
 * refused. `left` where something else is at the name, which the checks judge.
 */
function freeJournalName(fs: NodeFs, databasePath: string, name: string): 'free' | 'left' {
  let stats: import('fs').BigIntStats;
  try {
    stats = fs.lstatSync(name, { bigint: true });
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'free' : 'left';
  }
  if (!stats.isFile() || !holdsNothingToRecover(fs, name, stats)) return 'left';
  try {
    // By name: SQLite opens a journal without sharing its removal, so one a connection still has open is not removed.
    fs.unlinkSync(name);
    return 'free';
  } catch (error) {
    // Removed meanwhile (another save of the same file): free.
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return 'free';
    // Kept: judged by who may write it.
  }
  const writers = windowsBesideFileWriters(databasePath, name);
  if (writers === 'none') return 'left';
  throw Object.assign(new Error(
    `SQLite Explorer does not write into '${databasePath}' while '${name}' is beside it: that file holds nothing, another program keeps it open or it cannot be removed, and `
    + (writers === 'others'
      ? 'an account that may not change the database may write into it. '
      : 'who may write into it could not be read (PowerShell\'s Get-Acl gave no answer). ')
    + 'Close the program that has it open, or use Save As to save the database to another location. The file was not changed.'
  ), { besideRefused: true as const });
}

/** Whether `error` refuses the save over the file at the journal's name (`freeJournalName`, `holdBesideNames`). */
export const refusedBeside = (error: unknown): error is Error => (error as { besideRefused?: true } | null)?.besideRefused === true;

/**
 * Whether `name` still leads to `file`, made by this process, once it has
 * been removed where it is still empty and nothing keeps it from being
 * removed.
 */
function keptAtName(fs: typeof import('fs'), name: string, file: { dev: bigint; ino: bigint }): boolean {
  const there = (): boolean => {
    try {
      const now = fs.lstatSync(name, { bigint: true });
      return now.dev === file.dev && now.ino === file.ino;
    } catch {
      return false;
    }
  };
  try {
    const now = fs.lstatSync(name, { bigint: true });
    if (now.dev === file.dev && now.ino === file.ino && now.size === 0n) fs.unlinkSync(name);
  } catch {
    // Gone, or kept from being removed: looked at again.
  }
  return there();
}

/**
 * POSIX: the names beside `databasePath` held for a copy into the file made
 * in the extension host (`writeInto`), in which SQLite writes the file's old
 * pages into the journal it finds under that name, or the new ones into the
 * log. A file at either name that is another account's and that SQLite would
 * take for none (empty, or a journal whose header is cleared) is removed
 * under SQLite's lock taken here (`lockHere`), so that no other connection
 * is in a transaction, and the names are then held as for the lock
 * (`holdBesideNames`), until `letGo`. So is a journal SQLite plays back,
 * which that lock plays back (`recovered`: the file as the lock left it).
 * Where there is neither the names are held without that lock. Any other file at those names is left
 * to the checks. One that cannot be removed refuses the copy. A database in
 * WAL mode only has the names held: a connection in no transaction may still
 * have its log open, and holds the file against the lock taken here.
 */
export const holdForCopy = import.meta.env?.VSCODE_BROWSER_EXT ? async (_databasePath: string, _file?: { dev: bigint; ino: bigint }) => ({ letGo: (): void => {} }) : async (databasePath: string, file?: { dev: bigint; ino: bigint }): Promise<{ letGo(): void; recovered?: import('fs').BigIntStats }> => {
  const fs = require('fs') as typeof import('fs');
  if (inWalMode(fs, databasePath)) return { letGo: holdBesideNames(databasePath, file).letGo };
  // Another account's file at either name that SQLite would take for none.
  const takenForNone = (suffix: string): boolean => {
    const name = databasePath + suffix;
    let found: import('fs').BigIntStats;
    try {
      found = fs.lstatSync(name, { bigint: true });
    } catch {
      return false;
    }
    if (!found.isFile() || found.uid === BigInt(process.geteuid!())) return false;
    return found.size === 0n || (suffix === '-journal' && !startsWithHeader(name));
  };
  // A journal SQLite may play back, whoever's: the copy's own open would
  // then remove it and make one again by name, after the save's checks.
  const replayable = (): boolean => {
    const name = `${databasePath}-journal`;
    try {
      if (!fs.lstatSync(name).isFile()) return false;
    } catch {
      return false;
    }
    return startsWithHeader(name);
  };
  // Where there is neither once the names are held, nothing is removed and
  // no lock is taken here.
  const held = holdBesideNames(databasePath, file);
  const replay = replayable();
  if (!replay && !takenForNone('-journal') && !takenForNone('-wal')) return { letGo: held.letGo };
  held.letGo();
  const before = fs.statSync(databasePath, { bigint: true });
  let now: import('fs').BigIntStats;
  let played: boolean;
  // In a child of the save's own where one can be made (`lockInChild`).
  const lock = (await lockInChild(databasePath, () => undefined, undefined, false)) ?? lockHere(databasePath);
  try {
    now = fs.statSync(databasePath, { bigint: true });
    for (const suffix of ['-journal', '-wal']) {
      const name = databasePath + suffix;
      if (!takenForNone(suffix)) continue;
      try {
        fs.unlinkSync(name);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw new Error(
          `Cannot save '${databasePath}': SQLite would write into '${name}', another account's file, which cannot be removed here. `
          + 'The file was not changed.',
          { cause: error }
        );
      }
    }
    // The file as the lock left it, where the lock played that journal back:
    // what the copy's own open would have done to it.
    played = replay && !replayable() && now.dev === before.dev && now.ino === before.ino
      && (now.size !== before.size || now.mtimeNs !== before.mtimeNs || now.ctimeNs !== before.ctimeNs);
  } finally {
    await lock.release();
  }
  // Once the lock is let go: a connection that played a journal back removes
  // the journal's name when it closes, whatever file is there by then.
  return { letGo: holdBesideNames(databasePath, file).letGo, recovered: played ? now : undefined };
};

/**
 * The lock, taken where the bundled runtime does not take it: in a child of
 * the save's own (`lockInChild`), and in this process where none can be
 * made. As the runtime's, it is taken again where the child is found to have
 * ended (`takenAgainWhenLost`); in the step that renames, in this process.
 */
async function lockAwayOn(databasePath: string, file: LockedFile): Promise<PagedSaveWriteLock> {
  const check = (): void => {
    file.beforeEachAttempt?.();
    // Here as before the runtime's lock; the child holds the names and checks them again as it opens the file.
    assertJournalNameUsable(databasePath);
    let found: { dev: bigint; ino: bigint } | undefined;
    try {
      found = (require('fs') as typeof import('fs')).lstatSync(databasePath, { bigint: true });
    } catch {
      // Gone: another file.
    }
    if (found?.dev !== file.dev || found?.ino !== file.ino) throw new Error(file.changed);
  };
  const now = (): PagedSaveWriteLock => {
    check();
    return lockHere(databasePath);
  };
  const away = await lockInChild(databasePath, check, file);
  if (!away) return patiently(now, undefined, file.signal);
  return takenAgainWhenLost(
    away, () => lockAwayOn(databasePath, file), now, file.warn,
    'The process that held the save\'s lock ended; the save takes it again.'
  );
}

/**
 * SQLite's lock on `databasePath`, taken in a child of the save's own
 * (saveChildHost.ts) with the steps this process takes (`lockHere`), after
 * `check` here and, in the child, in one step with SQLite's open, that the
 * name still leads to `file` (to the file there now, where none is given).
 * A refusal for a moment is tried again as in `patiently` (`retry`). A
 * child that makes no progress within `quietMs` (an open that waits, on a
 * pipe beside the file) is ended and the lock refused. Undefined where no
 * child can be made.
 */
async function lockInChild(
  databasePath: string,
  check: () => void,
  file?: { dev: bigint; ino: bigint; changed?: string; folder?: { dev: bigint; ino: bigint } },
  retry = true
): Promise<RuntimeWriteLock | undefined> {
  const child = await startChild();
  if (!child) return undefined;
  const refusedHere = (error: unknown): Error => Object.assign(new Error(LOCK_REFUSED_MESSAGE, { cause: error }), { afterStart: true });
  const watched = [databasePath, `${databasePath}-journal`, `${databasePath}-wal`];
  // What the child last said lies beside the file in its folder; one that cannot be read does not replace it.
  let beside: Beside | null | undefined;
  try {
    const at = file ?? (require('fs') as typeof import('fs')).lstatSync(databasePath, { bigint: true });
    for (let attempt = 0; ; attempt++) {
      check();
      // The folder the save resolved, where the child looks at what lies beside the file (`besideHere` in saveChild.ts).
      const folder = file?.folder && { folder: `${file.folder.dev}:${file.folder.ino}` };
      child.send(attempt === 0
        ? JSON.stringify({ lock: databasePath, dev: String(at.dev), ino: String(at.ino), ...folder, settings: childSettings() }) + '\n'
        : 'lock\n');
      const answer = await child.next(watched);
      if (answer?.locked) {
        beside = besideFrom(answer);
        if (beside === undefined) noteBesideNotSaid();
        break;
      }
      if (answer === undefined || answer.unreadable) throw childLost('The save\'s process ended.');
      if (answer.changed) throw new Error(file?.changed ?? SAVE_TARGET_CHANGED);
      const error = childError(answer);
      if (!retry || !isMomentaryError(error) || attempt === MOMENTARY_WAITS_MS.length) throw error;
      await new Promise(resolve => setTimeout(resolve, MOMENTARY_WAITS_MS[attempt]));
    }
  } catch (error) {
    child.kill();
    throw (error as { afterStart?: unknown }).afterStart === true ? refusedHere(error) : error;
  }
  let releasing: Promise<void> | undefined;
  // "held" written by `stillHeld`, whose answers come before the next one asked for.
  let unanswered = 0;
  const reply = async (): Promise<ChildAnswer | undefined> => {
    let next = await child.next();
    for (; unanswered > 0 && next?.held === true; unanswered--) next = await child.next();
    return next;
  };
  return {
    releaseBeforeRename: false,
    confirm: async () => {
      child.send('held\n');
      const held = await reply().catch((error: unknown) => { throw refusedHere(error); });
      if (!held?.held) {
        child.kill();
        throw refusedHere(childLost('The save\'s process ended.'));
      }
      beside = besideFrom(held) ?? beside;
    },
    beside: () => beside,
    stillHeld: () => {
      const written = child.sendNow('held\n');
      if (written) unanswered++;
      return written;
    },
    release: () => releasing ??= (async () => {
      const ending = child.end('release\n');
      const released = await reply();
      await ending;
      if (!released?.released) throw new Error(`Releasing the SQLite lock failed: ${released?.error ?? 'the lock process ended'}`);
    })()
  };
}

/**
 * What a save's child is to go by (saveChildHost.ts): what this process or
 * thread knows of the bundled runtime, and the switches the checks read.
 */
export function childSettings(): unknown {
  const tools = accessEntryTools.use;
  return {
    knowledge: knowledgeHere() ?? null,
    tools: tools === null ? 'none' : tools === undefined ? 'own' : 'replaced',
    storedLists: accessEntryTools.storedLists,
    platform: thisProcessRules.platform
  };
}

/** In a save's child: the settings of the process that started it (`childSettings`). */
export function applyChildSettings(given: unknown): void {
  const settings = (given ?? {}) as { knowledge?: Parameters<typeof adoptRuntimeKnowledge>[0] | null; tools?: string; storedLists?: boolean; platform?: string };
  if (settings.knowledge) adoptRuntimeKnowledge(settings.knowledge);
  else runtimeWriteLock.binary = null;
  // Programs a test put in place of the system's are not there; the system's are used.
  accessEntryTools.use = settings.tools === 'none' ? null : undefined;
  accessEntryTools.storedLists = settings.storedLists;
  if (typeof settings.platform === 'string') thisProcessRules.platform = settings.platform;
}

const isMomentaryError = (error: unknown): boolean => (error as { momentary?: unknown } | undefined)?.momentary === true;

/** libuv's flag (`UV_FS_O_EXLOCK`, Windows only, not in `fs.constants`): open the file shared with no other handle. */
const SHARED_WITH_NO_ONE = 0x10000000;

/** Whether the database at `databasePath` says it is in WAL mode (its read version, byte 19, is 2); a header that cannot be read counts as WAL. */
function inWalMode(fs: NodeFs, databasePath: string): boolean {
  let fd: number | undefined;
  try {
    // Without waiting (POSIX): a pipe at the name holds no header.
    fd = fs.openSync(databasePath, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
    if (!fs.fstatSync(fd).isFile()) return true;
    const header = Buffer.alloc(20);
    return fs.readSync(fd, header, 0, 20, 0) !== 20 || header[19] === 2;
  } catch {
    return true;
  } finally {
    if (fd !== undefined) closeHere(fs, fd);
  }
}

/** The extension host's own lock, in one step with the checks of what is beside the file, whose names it holds meanwhile. */
export function lockHere(databasePath: string): PagedSaveWriteLock {
  const held = holdBesideNames(databasePath);
  try {
    assertRenamersMayWrite(databasePath, held.guarded.has(`${databasePath}-journal`) && held.guarded.has(`${databasePath}-wal`));
    // Neither a journal nor a log another account may write and not the database (personal/save-hardening.md),
    // judged before the last looks at the journal, which stay right before SQLite's open.
    assertBesideNoBroader(databasePath, held.guarded);
    assertJournalRecoverable(databasePath, true, held.journal);
    const lock = lockInThisProcess(databasePath);
    try {
      held.assertKept();
    } catch (error) {
      lock.release();
      throw error;
    }
    return lock;
  } finally {
    held.letGo();
  }
}

const lockThroughRuntimeOn = import.meta.env?.VSCODE_BROWSER_EXT ? undefined : (databasePath: string, file: LockedFile): Promise<PagedSaveWriteLock> => {
  // As before the runtime's lock, in one step with this process's own open,
  // each time it is tried: the name is still the file resolved, and the
  // journal beside it is looked at again.
  const now = (): PagedSaveWriteLock => {
    file.beforeEachAttempt?.();
    let found: { dev: bigint; ino: bigint } | undefined;
    try {
      found = (require('fs') as typeof import('fs')).lstatSync(databasePath, { bigint: true });
    } catch {
      // Gone: another file.
    }
    if (found?.dev !== file.dev || found?.ino !== file.ino) throw new Error(file.changed);
    return lockHere(databasePath);
  };
  const here = (): Promise<PagedSaveWriteLock> => lockAwayOn(databasePath, file);
  return lockThroughRuntime(
    pathForSqlite(databasePath), file, file.changed, file.warn,
    // With each attempt, right before the runtime's first read, which
    // compares what is judged here with the files in the folder it holds.
    () => {
      file.beforeEachAttempt?.();
      const seen: JournalSeen = {};
      assertJournalRecoverable(databasePath, true, false, seen, true);
      return seen;
    }
  ).then(lock => lock ? takenAgainWhenLost(lock, here, now, file.warn) : here());
};

/**
 * The runtime's lock, taken again in the extension host (`here`) where the
 * runtime is found not to hold it any more when the save asks (`confirm`):
 * it ended, or gave no answer or one that cannot be read. The save's checks
 * after `confirm` then run under that lock as under the first.
 *
 * POSIX, where the lock is held through the rename: right before it, in the
 * same step (`stillHeld`), the runtime is asked again through its input,
 * which has no reader once it has ended. Where it has ended, the lock is
 * taken in the extension host (`now`) and held here through the rename; a
 * refusal there is tried again with the whole step, as in `patiently`, and
 * then refuses the save.
 */
function takenAgainWhenLost(
  first: RuntimeWriteLock,
  here: () => PagedSaveWriteLock | Promise<PagedSaveWriteLock>,
  now: () => PagedSaveWriteLock,
  warn?: (message: string, error?: unknown) => void,
  lost = 'The bundled runtime no longer held the save\'s lock; the save takes it again outside it.'
): PagedSaveWriteLock {
  let lock: PagedSaveWriteLock = first;
  let released = false;
  // The runtime's lock, let go together with the one taken here after it.
  const after = (taken: PagedSaveWriteLock): PagedSaveWriteLock => ({
    release: async () => {
      try {
        await first.release();
      } catch {
        // A runtime that has ended holds nothing to let go.
      }
      await taken.release();
    }
  });
  return {
    releaseBeforeRename: first.releaseBeforeRename,
    confirm: async () => {
      try {
        await lock.confirm?.();
      } catch (error) {
        if (lock !== first || !runtimeLockLost(error)) throw error;
        warn?.(lost, error);
        lock = await here();
      }
    },
    // Not for a lock taken again in this process.
    beside: () => lock.beside?.(),
    stillHeld: () => {
      // Not once let go: a copy into the file then takes the lock for itself.
      if (released) return;
      // A lock taken again in another process is asked in its turn.
      if (lock !== first) {
        lock.stillHeld?.();
        return;
      }
      if (first.releaseBeforeRename || first.stillHeld?.() !== false) return;
      const taken = now();
      warn?.(lost);
      lock = after(taken);
    },
    release: () => {
      released = true;
      return lock.release();
    }
  };
}

function lockInThisProcess(databasePath: string): PagedSaveWriteLock {
  assertSecondNamesUsableInThisProcess(databasePath);
  // Right before this process's SQLite opens the file and what is beside it.
  assertSidecarsUsableHere(databasePath);
  let DatabaseSync: typeof import('node:sqlite').DatabaseSync;
  try {
    ({ DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite'));
  } catch (error) {
    throw new Error(
      'Cannot safely replace the page-on-demand database because this extension host '
      + 'does not provide SQLite write locking. Choose a new Save As target that does not '
      + 'already contain a SQLite database.',
      { cause: error }
    );
  }

  const fs = require('fs') as typeof import('fs');
  // Noted before it is taken, for as long as it is held: a descriptor of the
  // file this process closes elsewhere meanwhile, in any thread, would let go
  // of it (`heldLocks.ts`).
  const fileNow = (): { dev: bigint; ino: bigint } | undefined => {
    try {
      const found = fs.statSync(databasePath, { bigint: true });
      return { dev: found.dev, ino: found.ino };
    } catch {
      return undefined;
    }
  };
  const noted = noteLockHeld(fileNow());
  let database: import('node:sqlite').DatabaseSync | undefined;
  try {
    database = new DatabaseSync(pathForSqlite(databasePath));
    // Do not busy-wait on the extension-host thread. Any connection that keeps
    // SQLite's main-file lock makes this attempt fail immediately. The save
    // tries again after short waits that leave the thread free (`patiently`),
    // and then fails, leaving both that connection's transaction and our paged
    // overlay intact for an explicit retry.
    database.exec(
      'PRAGMA busy_timeout = 0; PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE'
    );
    noted.known(fileNow());
  } catch (error) {
    try {
      database?.close();
    } catch {
      // Preserve the lock-acquisition error; a failed constructor/BEGIN owns no
      // successful save that a secondary close error could usefully describe.
    } finally {
      noted.release();
    }
    // SQLITE_BUSY: another connection holds a lock, perhaps a reader that is
    // done in a moment.
    const momentary = (Number((error as { errcode?: unknown } | null)?.errcode) & 0xff) === 5;
    throw Object.assign(new Error(LOCK_REFUSED_MESSAGE, { cause: error }), { momentary });
  }

  let released = false;
  // A thread of this process that ended without being asked may have let it go (heldLocks.ts).
  const stillOurs = (): void => {
    if (noted.lost()) throw new Error(SAVE_TARGET_CHANGED);
  };
  return {
    // SQLite's Windows VFS does not share delete/rename access for the main
    // database handle. POSIX can retain the exclusive lock-through-rename window.
    releaseBeforeRename: process.platform === 'win32',
    confirm: async () => stillOurs(),
    stillHeld: () => stillOurs(),
    release(): void {
      if (released) return;
      released = true;
      let rollbackError: unknown;
      try {
        database!.exec('ROLLBACK');
      } catch (error) {
        rollbackError = error;
      }
      try {
        database!.close();
      } catch (error) {
        if (rollbackError === undefined) throw error;
      } finally {
        noted.release();
      }
      if (rollbackError !== undefined) throw rollbackError;
    }
  };
}

/**
 * Final replacement gates. The caller normally holds BEGIN IMMEDIATE for
 * in-place saves, excluding cross-process writers while these checks run.
 */
function assertReplacementReadySync(
  fs: NodeFs,
  activeBasePath: string,
  expectedBase: PagedFileIdentity,
  temporaryPath: string,
  expectedTemporary: HostFileFingerprint,
  target: ReplacementTarget,
  heldDestination?: string,
  locked?: { path: string; beside: Beside | null | undefined }
): void {
  assertTemporaryGenerationSync(fs, temporaryPath, expectedTemporary);
  assertTargetGenerationSync(fs, target, heldDestination);

  let activePath: PagedFileIdentity;
  try {
    activePath = identityFromStats(fs.statSync(activeBasePath, { bigint: true }));
  } catch (error) {
    throw new Error(PAGED_FILE_CHANGED_MESSAGE, { cause: error });
  }
  if (!sameBaseGeneration(expectedBase, activePath)) {
    throw new Error(PAGED_FILE_CHANGED_MESSAGE);
  }
  // What the lock's process found beside the file it holds, for that file.
  const besideOf = (lockedPath: string): Beside | null | undefined => locked?.path === lockedPath ? locked.beside : undefined;
  assertNoSiblingWalFramesSync(fs, activeBasePath, 'active', besideOf(activeBasePath));
  if (target.requiresTargetWriteLock) {
    // A hot WAL belongs to the target's old main file. Never rename a fresh main
    // beside those frames, and never delete WAL/SHM files that another SQLite
    // connection may still own.
    assertNoSiblingWalFramesSync(fs, target.replacementPath, 'saveAsTarget', besideOf(target.replacementPath));
  }
}

async function writeAll(
  handle: NodeFileHandle,
  data: Uint8Array,
  position: number,
  signal?: AbortSignal
): Promise<void> {
  let written = 0;
  while (written < data.byteLength) {
    signal?.throwIfAborted();
    const writeLength = Math.min(BASE_COPY_BUFFER_BYTES, data.byteLength - written);
    const result = await handle.write(
      data,
      written,
      writeLength,
      position + written
    );
    signal?.throwIfAborted();
    if (result.bytesWritten <= 0) {
      throw new Error('Temporary database write made no progress');
    }
    written += result.bytesWritten;
  }
}

async function copyBaseGap(
  source: NodeFileHandle,
  temporary: NodeFileHandle,
  buffer: Uint8Array,
  start: number,
  end: number,
  baseLimit: number,
  signal?: AbortSignal
): Promise<void> {
  const copyEnd = Math.min(end, baseLimit);
  let position = start;
  while (position < copyEnd) {
    signal?.throwIfAborted();
    const requested = Math.min(buffer.byteLength, copyEnd - position);
    let filled = 0;
    while (filled < requested) {
      signal?.throwIfAborted();
      const result = await source.read(
        buffer,
        filled,
        requested - filled,
        position + filled
      );
      signal?.throwIfAborted();
      if (result.bytesRead <= 0) {
        throw new Error(
          `Short read from frozen base below baseLimit at byte ${position + filled}`
        );
      }
      filled += result.bytesRead;
    }
    await writeAll(temporary, buffer.subarray(0, requested), position, signal);
    position += requested;
  }
  // [copyEnd, end) is outside baseLimit. Leaving it unwritten creates a
  // sparse zero-filled hole; the final truncate establishes trailing holes.
}

async function assembleSnapshot(
  source: NodeFileHandle,
  temporary: NodeFileHandle,
  snapshot: PagedWritableOverlaySnapshot,
  signal?: AbortSignal
): Promise<void> {
  const baseBuffer = new Uint8Array(BASE_COPY_BUFFER_BYTES);
  let outputPosition = 0;
  for (const run of snapshot.runs) {
    signal?.throwIfAborted();
    const runStart = run.startChunkIndex * snapshot.chunkSize;
    if (runStart >= snapshot.logicalSize) break;
    await copyBaseGap(
      source,
      temporary,
      baseBuffer,
      outputPosition,
      Math.min(runStart, snapshot.logicalSize),
      snapshot.baseLimit,
      signal
    );
    const runBytes = new Uint8Array(run.data);
    const writtenLength = Math.min(runBytes.byteLength, snapshot.logicalSize - runStart);
    await writeAll(temporary, runBytes.subarray(0, writtenLength), runStart, signal);
    outputPosition = runStart + writtenLength;
  }
  await copyBaseGap(
    source,
    temporary,
    baseBuffer,
    outputPosition,
    snapshot.logicalSize,
    snapshot.baseLimit,
    signal
  );
  signal?.throwIfAborted();
  await temporary.truncate(snapshot.logicalSize);
  signal?.throwIfAborted();
}

function warnAfterSuccessfulRename(
  logger: PagedSaveLogger | undefined,
  message: string,
  error: unknown
): void {
  try {
    if (logger) logger('warn', message, error);
    else console.warn(`[SQLite Explorer] ${message}`, error);
  } catch {
    // A logging sink must not turn an already-renamed save into a false failure.
  }
}

/**
 * Whether a file this process makes has its change time moved past its birth
 * time in the call that makes it, though nothing else touches it: macOS
 * gives an extended attribute in that call to every file a process of an app
 * it marks makes (`com.apple.provenance`), and the processes this one starts
 * are marked alike. Looked at once, on an empty file made in a fresh
 * directory of this account's own in the temporary folder, and not kept when
 * that cannot be done (then as unmarked). `marked` is what was found; tests
 * set it.
 */
export const newFileMarking: { marked?: boolean } = {};

const newFilesMarked = import.meta.env?.VSCODE_BROWSER_EXT ? (_fs: NodeFs): boolean => false : (fs: NodeFs): boolean => {
  if (newFileMarking.marked !== undefined) return newFileMarking.marked;
  let directory: string | undefined;
  try {
    directory = fs.mkdtempSync(path.join((require('os') as typeof import('os')).tmpdir(), 'sqlite-explorer-'));
    const fd = fs.openSync(path.join(directory, 'made'), fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
    try {
      const made = fs.fstatSync(fd, { bigint: true });
      return newFileMarking.marked = made.ctimeNs !== made.birthtimeNs;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  } finally {
    if (directory !== undefined) {
      try {
        fs.rmSync(directory, { recursive: true, force: true });
      } catch {
        // An empty file in this account's own temporary folder.
      }
    }
  }
};

/**
 * Stream a worker-transferred dirty overlay over its frozen local base.
 *
 * The function never allocates a merged database image: overlay buffers are
 * written directly and every base gap uses one 1 MiB reusable buffer.
 */
export async function writePagedWritableOverlayToFile(
  fs: NodeFs,
  basePath: string,
  targetPath: string,
  snapshot: PagedWritableOverlaySnapshot,
  logger?: PagedSaveLogger,
  acquireWriteLock: PagedSaveWriteLockAcquirer = acquireSqliteWriteLock,
  signal?: AbortSignal,
  accessListHost?: AccessListHost,
  expected?: SaveDestination
): Promise<DatabaseWriteResult> {
  signal?.throwIfAborted();
  validateSnapshot(snapshot);
  // As in the atomic save: its access lists go through the runtime once its first start has answered.
  if (!import.meta.env?.VSCODE_BROWSER_EXT) await firstStartSettled();
  // Windows: the destination's folder, and every folder above it, stay where
  // the path resolves them until the save is over (holdDestinationFolder);
  // on a network share through the runtime (remoteFolders).
  const remote = await remoteFolders.hold(fs, targetPath);
  try {
    const held = holdDestinationFolder(fs, targetPath, () => new Error(SAVE_TARGET_CHANGED));
    try {
      return await writeOverlayInHeldFolder(fs, basePath, targetPath, snapshot, logger, acquireWriteLock, signal, accessListHost, expected, held);
    } finally {
      held?.release();
    }
  } finally {
    remote?.release();
  }
}

async function writeOverlayInHeldFolder(
  fs: NodeFs,
  basePath: string,
  targetPath: string,
  snapshot: PagedWritableOverlaySnapshot,
  logger: PagedSaveLogger | undefined,
  acquireWriteLock: PagedSaveWriteLockAcquirer,
  signal: AbortSignal | undefined,
  accessListHost: AccessListHost | undefined,
  expected: SaveDestination | undefined,
  held: HeldDestination | undefined
): Promise<DatabaseWriteResult> {

  let source: NodeFileHandle | undefined;
  let temporary: NodeFileHandle | undefined;
  let replacementDirectory: NodeFileHandle | undefined;
  let replacementDirectoryOpenError: unknown;
  let temporaryPath: string | undefined;
  let completedTemporaryFingerprint: HostFileFingerprint | undefined;
  // The copy's number once the rename by name has put it in place (`renameHoldingCopy`).
  let arrived: { dev: bigint; ino: bigint } | undefined;
  let ownershipPreservationFailure: OwnershipPreservationFailure | undefined;
  let temporaryCreated = false;
  let renamed = false;
  // The directory of the save's own the copy is made in, where there is one (below).
  let ownDirectory: { path: string; made: { dev: bigint; ino: bigint; uid: bigint } } | undefined;
  const replacedDirectory = import.meta.env?.VSCODE_BROWSER_EXT ? undefined : (directoryPath: string, cause?: unknown): Error =>
    new Error(`The save's temporary directory was replaced while it was in use: ${directoryPath}`, { cause });
  // Before its removal: the directory under its name is that one, with the same owner.
  // Whether the file at `at`, not followed, is `made`.
  const isFileAt = (at: string, made: { dev: bigint; ino: bigint }): boolean => {
    try {
      const found = fs.lstatSync(at, { bigint: true });
      return found.isFile() && found.dev === made.dev && found.ino === made.ino;
    } catch {
      return false;
    }
  };
  // Where its name leads elsewhere (a folder on the way was renamed), it is reached by its number (`reachedWithoutNames`).
  const removeOwnDirectory = import.meta.env?.VSCODE_BROWSER_EXT ? undefined : (directory: { path: string; made: { dev: bigint; ino: bigint; uid: bigint } }): void => {
    fs.rmdirSync(ownDirectoryAt!(directory));
  };
  const ownDirectoryAt = import.meta.env?.VSCODE_BROWSER_EXT ? undefined : (directory: { path: string; made: { dev: bigint; ino: bigint; uid: bigint } }): string => {
    for (const at of [directory.path, reachedWithoutNames(fs, directory.made)]) {
      try {
        const now = at === undefined ? undefined : fs.lstatSync(at, { bigint: true });
        if (now?.isDirectory() && now.dev === directory.made.dev && now.ino === directory.made.ino && now.uid === directory.made.uid) return at!;
      } catch {
        // Looked for by its number next.
      }
    }
    throw replacedDirectory!(directory.path);
  };
  try {
    source = await openForReadingWithoutWaiting(fs, basePath, signal);
    signal?.throwIfAborted();
    const activeBasePath = await fs.promises.realpath(basePath);
    signal?.throwIfAborted();
    await assertBaseGeneration(fs, source, activeBasePath, snapshot.baseIdentity);
    signal?.throwIfAborted();

    const target = await resolveReplacementTarget(
      fs,
      activeBasePath,
      targetPath,
      snapshot.baseIdentity,
      logger,
      signal
    );
    held?.assertHeldIn(target.replacementPath);
    assertExpectedTarget(target, expected);
    if (expected && !expected.path) {
      const judged = assertFolderKept(fs, path.dirname(targetPath), expected.folder, path.basename(targetPath), line => logger?.('warn', line));
      // The folder judged is the one the save holds to.
      if (process.platform !== 'win32' && !holdsJudgedFolder(fs, targetPath, judged, target.folder)) throw new Error(SAVE_TARGET_CHANGED);
    }
    signal?.throwIfAborted();
    // Saved under the name it was opened by, or one that resolves to it: that
    // name leads to the file opened.
    if (path.resolve(targetPath) === path.resolve(basePath) || target.requiresReopen) {
      const found = target.generation.exists ? target.generation.fingerprint : undefined;
      if (
        !target.requiresReopen
        || !found
        || found.dev !== snapshot.baseIdentity.dev
        || found.ino !== snapshot.baseIdentity.ino
      ) {
        throw new Error(PAGED_FILE_CHANGED_MESSAGE);
      }
    }
    await assertAdjacentTemporarySpace(fs, target.replacementPath, snapshot);
    signal?.throwIfAborted();
    try {
      // Open before assembly so the post-rename durability step needs no path
      // lookup in the commit window. Some platforms cannot open directories;
      // that becomes a post-rename durability warning, not a false save failure.
      replacementDirectory = await fs.promises.open(
        path.dirname(target.replacementPath),
        fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0)
      );
    } catch (error) {
      replacementDirectoryOpenError = error;
    }
    signal?.throwIfAborted();
    temporaryPath = path.join(
      path.dirname(target.replacementPath),
      `.${path.basename(target.replacementPath)}.sqlite-explorer-${crypto.randomUUID()}.tmp`
    );
    // Windows gives the new file the access list of its directory, so this
    // save can only replace a target that has just that list. One with a list
    // of its own would lose it, and nothing here writes a list back.
    const accessList = ReplacedFileAccessList.read(
      target.generation.exists ? target.replacementPath : undefined,
      fs,
      `${temporaryPath.slice(0, -4)}.new`,
      () => assertTargetGenerationSync(fs, target),
      accessListHost
    );
    if (accessList.keepsOwnList) {
      const unknown = accessList.unknown;
      throw new Error(
        (unknown === undefined
          ? `'${target.replacementPath}' has permissions of its own`
          : `The permissions of '${target.replacementPath}' could not be compared with a new file's (${describeError(unknown)})`)
        + ', and a database opened page by page is saved by replacing its file, which '
        + `${unknown === undefined ? 'would' : 'could'} lose them. Use Save As to another file. The file was not changed.`,
        { cause: unknown }
      );
    }
    // Linux SMB: a database or an empty file there is never renamed onto,
    // as the copy below is the only way it is written: where it cannot be
    // taken with its check (this account may not write the file, or the
    // system shows no locks), the save is refused before anything is written.
    if (!import.meta.env?.VSCODE_BROWSER_EXT && process.platform === 'linux' && target.generation.exists
      && (target.requiresReopen || target.requiresTargetWriteLock || target.generation.fingerprint.size === 0n)
      && onLinuxSmb(fs, path.dirname(target.replacementPath))
      && !(writableHere(fs, target.replacementPath) && firstStepCheckable())) {
      throw new Error(
        `The database cannot be saved over the existing file '${target.replacementPath}' on this SMB share. `
        + 'Use Save As to a new file. The file was not changed.'
      );
    }
    // Linux: where nothing here reads the entries of the file this save
    // replaces (`entriesUnknown`), a database or an empty file this account
    // may write, the copy is made owner-only in a directory of the save's own
    // in the account's temporary folder, with nothing of the file's metadata,
    // and copied into the file (`writeInto`), which keeps its entries and its
    // number. Checked and locked as for a rename; the copy takes SQLite's lock
    // for itself. So on an SMB volume too (`onLinuxSmb`): there a rename onto
    // a file this client holds open can leave no file under the name once it
    // is closed, and a copy beside the file can be given new times after it
    // is written. So on an NFSv4 mount where the copy could not be given the
    // list the server keeps for the file, or its owner and group
    // (`nfs4Lists`). The same on macOS for
    // a file whose list refuses its removal to some account
    // (`refusesItsRemoval`), which a rename cannot replace, where no other
    // account can rename on the way to it.
    if (!import.meta.env?.VSCODE_BROWSER_EXT && target.generation.exists
      && (target.requiresReopen || target.requiresTargetWriteLock || target.generation.fingerprint.size === 0n)
      && (process.platform === 'linux'
        ? (onLinuxSmb(fs, path.dirname(target.replacementPath))
          || entriesUnknown(fs, { path: target.replacementPath, dev: target.generation.fingerprint.dev, ino: target.generation.fingerprint.ino })
          || nfs4Lists.writeInto(fs, { path: target.replacementPath, dev: target.generation.fingerprint.dev, ino: target.generation.fingerprint.ino }))
          && writableHere(fs, target.replacementPath) && firstStepCheckable()
        : process.platform === 'darwin'
          && refusesItsRemoval(fs, { path: target.replacementPath, dev: target.generation.fingerprint.dev, ino: target.generation.fingerprint.ino })
          && writableHere(fs, target.replacementPath) && closedToOthers(fs, path.dirname(target.replacementPath)))) {
      const resolved = target.generation.fingerprint;
      const own = fs.mkdtempSync(path.join(fs.realpathSync.native((require('os') as typeof import('os')).tmpdir()), `sqlite-explorer-save-${process.pid}-`));
      const made = fs.lstatSync(own, { bigint: true });
      if (!made.isDirectory() || made.uid !== BigInt(process.getuid!())) throw replacedDirectory!(own);
      let written = false;
      try {
        const copyPath = path.join(own, 'snapshot.db');
        await assertAdjacentTemporarySpace(fs, copyPath, snapshot);
        temporary = await fs.promises.open(copyPath, 'wx', 0o600);
        await assembleSnapshot(source, temporary, snapshot, signal);
        await temporary.sync();
        await assertBaseGeneration(fs, source, activeBasePath, snapshot.baseIdentity);
        await closeHandleHere(fs, source);
        source = undefined;
        await temporary.close();
        temporary = undefined;
        // Linux: so that the copy's first step can be looked at (`writeInto`).
        if (process.platform === 'linux') withSecondPage(copyPath);
        const copyFingerprint = fingerprintFromStats(fs.statSync(copyPath, { bigint: true }));
        signal?.throwIfAborted();
        // The lock while it is held, whose process looks beside the file too.
        let underLock: PagedSaveWriteLock | undefined;
        const ready = (): void => {
          signal?.throwIfAborted();
          assertReplacementReadySync(
            fs, activeBasePath, snapshot.baseIdentity, copyPath, copyFingerprint, target, undefined,
            underLock && lockedPath !== undefined ? { path: lockedPath, beside: underLock.beside?.() } : undefined
          );
        };
        const lockedPath = target.requiresReopen ? activeBasePath : target.requiresTargetWriteLock ? target.replacementPath : undefined;
        if (lockedPath !== undefined) {
          assertNoSiblingWalFramesSync(fs, lockedPath, target.requiresReopen ? undefined : 'saveAsTarget');
          const lock = await patiently(() => {
            ready();
            return acquireWriteLock(lockedPath, {
              dev: resolved.dev,
              ino: resolved.ino,
              folder: target.folder,
              changed: SAVE_TARGET_CHANGED,
              warn: (message, error) => logger?.('warn', message, error),
              signal,
              beforeEachAttempt: ready
            });
          }, undefined, signal);
          try {
            await lock.confirm?.();
            underLock = lock;
            ready();
          } finally {
            underLock = undefined;
            await lock.release();
          }
        }
        await writeInto(copyPath, target.replacementPath, resolved, () => () => undefined, ready, () => {
          const now = fs.statSync(target.replacementPath, { bigint: true });
          if (now.dev !== resolved.dev || now.ino !== resolved.ino) {
            throw new Error(`'${target.replacementPath}' was replaced while it was written into.`);
          }
        }, process.platform === 'linux', (left) => {
          if (target.generation.exists && left.dev === resolved.dev && left.ino === resolved.ino) {
            target.generation = { exists: true, fingerprint: fingerprintFromStats(left) };
          }
        }, signal);
        written = true;
      } finally {
        if (temporary) {
          await temporary.close().catch(() => undefined);
          temporary = undefined;
        }
        try {
          // The directory made above, with whatever SQLite put beside the copy while reading it.
          const now = fs.lstatSync(own, { bigint: true });
          if (!now.isDirectory() || now.dev !== made.dev || now.ino !== made.ino) throw replacedDirectory!(own);
          fs.rmSync(own, { recursive: true, force: true });
        } catch (error) {
          if (!written) throw error;
          warnAfterSuccessfulRename(logger, 'Paged save wrote into the database, but its temporary directory could not be removed:', error);
        }
      }
      renamed = true;
      // No name in the folder changed: its descriptor is only closed.
      if (replacementDirectory) {
        try {
          await replacementDirectory.close();
        } catch (closeError) {
          warnAfterSuccessfulRename(logger, 'Paged save wrote into the database, but the parent-directory descriptor could not be closed:', closeError);
        }
        replacementDirectory = undefined;
      }
      const installed = fingerprintFromStats(await settledTarget(fs, target.replacementPath, logger));
      sweepLeftoversLater(fs, target, logger);
      return { requiresReopen: target.requiresReopen, installed };
    }
    // Where `othersCanRenameIn` answers for the way to the destination, the
    // file is made, and renamed onto the destination, in the folder the path
    // resolved to: through the descriptor of the folder held open above where
    // the system has a path for one, and otherwise by helper processes from
    // inside it (`insideDirectory.ts`).
    const folderPath = path.dirname(target.replacementPath);
    let othersCanRename = false;
    // What the folder rule alone answers (macOS), for the entries step below.
    let othersByRule = false;
    // The destination's name in the folder held, as a path through its descriptor.
    let heldDestination: string | undefined;
    // The folder the helper process made the copy in, from inside which it renames it as well.
    let madeIn: { dev: bigint; ino: bigint; uid: bigint } | undefined;
    let madeAt: bigint | undefined;
    // A logging sink must not fail a save.
    const warn = (message: string, error: unknown): void => {
      try {
        logger?.('warn', message, error);
      } catch {
        // Nothing depends on it.
      }
    };
    if (process.platform !== 'win32') {
      try {
        // macOS: with its look at the folders' entries. Elsewhere by owners and modes, every group counted.
        othersCanRename = othersByRule = othersCanRenameIn(fs, folderPath, process.platform, process.platform === 'darwin' ? undefined : false) !== undefined;
      } catch {
        // Not known, so not trusted.
        othersCanRename = othersByRule = true;
      }
      // A volume that keeps rights the rule cannot read takes the same route.
      try {
        othersCanRename ||= rightsNotShownIn(fs, folderPath) !== undefined;
      } catch {
        othersCanRename = true;
      }
    }
    const changed = (cause?: unknown): Error => new Error(SAVE_TARGET_CHANGED, { cause });
    // macOS, a file that is replaced: whether the folder hands a new file an
    // entry that lets an account in and that the file does not have, read
    // through the descriptor held and the file's own before the copy is made.
    const handsDownMore = !import.meta.env?.VSCODE_BROWSER_EXT && process.platform === 'darwin' && target.generation.exists && replacementDirectory
      ? handsDownMoreThan(fs, { fd: replacementDirectory.fd, path: folderPath }, { path: target.replacementPath, dev: target.generation.fingerprint.dev, ino: target.generation.fingerprint.ino })
      : undefined;
    if (!othersCanRename) {
      temporary = await fs.promises.open(temporaryPath, 'wx', 0o600);
    } else {
      const name = path.basename(temporaryPath);
      // The folder held is the one the destination's path led to when it was resolved.
      const held = replacementDirectory ? await replacementDirectory.stat({ bigint: true }) : undefined;
      if (held && (held.dev !== target.folder.dev || held.ino !== target.folder.ino)) throw changed();
      if (replacementDirectory && descriptorsReach(fs)) {
        const through = `/proc/self/fd/${replacementDirectory.fd}`;
        heldDestination = path.join(through, path.basename(target.replacementPath));
        if (target.generation.exists) {
          // The folder held is the one the destination's file is in.
          let there: { dev: bigint; ino: bigint };
          try {
            there = fs.lstatSync(heldDestination, { bigint: true });
          } catch (error) {
            throw changed(error);
          }
          if (there.dev !== target.generation.fingerprint.dev || there.ino !== target.generation.fingerprint.ino) throw changed();
        }
        // From here on the copy and the destination are reached through the
        // descriptor: looked at, renamed, and the copy removed after a failure.
        temporaryPath = path.join(through, name);
        temporary = await fs.promises.open(temporaryPath, 'wx', 0o600);
      } else {
        // From inside the folder held, or, where it could not be opened, the
        // one resolved; the helper looks there too that the destination's
        // file is in it. Nothing is made by name instead, except where only
        // the volume's kind chose this route (below).
        const generation = target.generation;
        let inside: { dev: bigint; ino: bigint; ctimeNs?: bigint } | undefined | 'by name';
        try {
          inside = await makeFileInside(
            folderPath,
            held ?? target.folder,
            name,
            generation.exists
              ? { name: path.basename(target.replacementPath), dev: generation.fingerprint.dev, ino: generation.fingerprint.ino }
              : undefined
          );
        } catch (error) {
          // Where only the volume's kind chose this route, a helper process that
          // was never made, also when asked again, leaves the copy to be made
          // by name, as on any other volume.
          if (!othersByRule && helperNotStarted(error)) {
            warn('Paged save could not run its helper process to make its copy:', error);
            inside = 'by name';
          } else {
            // A file it could not make in a folder that cannot be opened is said
            // as one made by name is.
            const own = (error as { inside?: unknown }).inside;
            if (!held && own instanceof Error) {
              own.message = own.message.replace(`'${name}'`, () => `'${temporaryPath}'`);
              throw own;
            }
            throw error;
          }
        }
        if (inside === undefined) throw changed();
        if (inside === 'by name') {
          temporary = await fs.promises.open(temporaryPath, 'wx', 0o600);
        } else {
          temporaryCreated = true;
          try {
            temporary = await fs.promises.open(temporaryPath, fs.constants.O_RDWR | fs.constants.O_NOFOLLOW);
          } catch (error) {
            throw changed(error);
          }
          const opened = await temporary.stat({ bigint: true });
          // Only the very file the helper process made is this save's.
          if (opened.dev !== inside.dev || opened.ino !== inside.ino) {
            temporaryCreated = false;
            throw changed();
          }
          madeIn = held ?? target.folder;
          madeAt = inside.ctimeNs;
        }
      }
    }
    temporaryCreated = true;
    // The copy as the save first sees it, where it may stay in a folder whose
    // list another account may change (below); its change time as the helper
    // process saw it, right after it made it.
    const firstLook = handsDownMore === 'changeable' ? fs.fstatSync(temporary.fd, { bigint: true }) : undefined;
    const firstChange = madeAt ?? firstLook?.ctimeNs;
    signal?.throwIfAborted();
    // macOS, a file that is replaced: a copy that its folder hands an entry
    // the file does not have, as the folder's list read before the copy was
    // made shows it (then the copy's own is not read) or as the copy's does,
    // is put aside before anything is written to it, and made again in a
    // directory of the save's own whose entries are taken off first. The copy
    // made there must have no such entry either.
    if (!import.meta.env?.VSCODE_BROWSER_EXT && process.platform === 'darwin' && target.generation.exists) {
      const replaced = { path: target.replacementPath, dev: target.generation.fingerprint.dev, ino: target.generation.fingerprint.ino };
      const handed = (cause?: unknown): Error => new Error(HANDED_DOWN, { cause });
      // Also where another account may change the folder's own list: what it
      // hands down when the copy is made is then not known beforehand. Where
      // this account cannot make a directory there, the copy stays where it
      // is, as its own look decides.
      const more = handsDownMore === true || letsInMoreThan(fs, replaced, { fd: temporary.fd, path: temporaryPath });
      let made: string | undefined;
      // Held from right after it is made, as the atomic save's own directory
      // (`assertHeldEmpty`): entries another account adds to it once it is
      // open keep this account from neither the descriptor nor what is read
      // through it.
      let directory: number | undefined;
      // The directory made here still hands entries down (a network volume).
      let handsDownStill = false;
      // macOS: made through the folder held with nothing that folder hands
      // down (`madeBareDirectory`), so that no entry the folder hands down is
      // on it at any moment; where no
      // program answers, by mkdtemp as before. `bare`: read back with no entry.
      let bare = false;
      // This account may not make a directory there: the system's refusal.
      let noDirectory: unknown;
      if (more || handsDownMore === 'changeable') {
        const prefix = `.${path.basename(target.replacementPath)}.sqlite-explorer-`;
        const answer = replacementDirectory ? madeBareDirectory(replacementDirectory.fd, prefix) : undefined;
        // Made and looked at in one step, beside the destination.
        try {
          if (answer === 'refused') throw Object.assign(new Error(`A directory cannot be made in '${folderPath}'.`), { code: 'EACCES' });
          made = typeof answer === 'object' ? path.join(folderPath, answer.name) : fs.mkdtempSync(path.join(folderPath, prefix));
          directory = fs.openSync(made, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
          if (typeof answer === 'object') {
            const opened = fs.fstatSync(directory, { bigint: true });
            // Only the very directory made.
            if (BigInt.asUintN(64, opened.dev) !== answer.dev || opened.ino !== answer.ino || opened.uid !== answer.uid) {
              fs.closeSync(directory);
              directory = undefined;
              throw replacedDirectory!(made);
            }
            bare = answer.bare;
          }
        } catch (error) {
          if (made === undefined && ['EACCES', 'EPERM'].includes(errorCode(error) ?? '')) noDirectory = error;
          // Where this account may not make a directory there, the copy may
          // still be made with nothing the folder hands down (below).
          if (made !== undefined || (more && noDirectory === undefined)) {
            // Its entries first, as below, so that the copy can be removed.
            withoutEntries({ fd: temporary.fd, path: temporaryPath });
            if (made === undefined) throw handed(error);
            if (['ENOTDIR', 'ENOENT', 'ELOOP'].includes(errorCode(error) ?? '')) throw changed(error);
            throw error;
          }
        }
      }
      // macOS, on a local APFS or HFS+ volume, where this account may not
      // make a directory beside the destination: the copy is made again in
      // the folder held, with nothing that folder hands down (`madeBare`),
      // and used where it then reads back with no entry. It has had none from
      // its first moment, and no account but its owner can give it one, so
      // it needs no look at its change time, and a folder that hands down an
      // entry the file does not have gives it none. The first copy is put
      // aside unwritten, as for a directory of the save's own. Elsewhere, and
      // where no program answers, the first copy stays, as its own look
      // decides, and a folder that hands down such an entry refuses the save:
      // there a list read back empty need not be what the server keeps.
      let bareCopy = false;
      const kind = made === undefined && noDirectory !== undefined && replacementDirectory ? volumeKinds.of(replacementDirectory.fd) : undefined;
      if (kind?.local && (kind.kind === 'apfs' || kind.kind === 'hfs')) {
        const name = `.${path.basename(target.replacementPath)}.sqlite-explorer-${crypto.randomUUID()}.tmp`;
        const answer = madeBare(replacementDirectory!.fd, name, 'file');
        const at = path.join(path.dirname(temporaryPath), name);
        if (typeof answer === 'object' && !answer.bare) {
          // Given an entry all the same: not used, and removed where it is still the empty file made.
          try {
            const now = fs.lstatSync(at, { bigint: true });
            if (BigInt.asUintN(64, now.dev) === answer.dev && now.ino === answer.ino && now.size === 0n) fs.unlinkSync(at);
          } catch {
            // Gone already.
          }
        } else if (typeof answer === 'object') {
          withoutEntries({ fd: temporary.fd, path: temporaryPath });
          await temporary.close();
          temporary = undefined;
          await fs.promises.unlink(temporaryPath);
          temporaryCreated = false;
          temporaryPath = at;
          // Removed by the save only once it is known to be the file made,
          // never another file under its name in the folder.
          try {
            temporary = await fs.promises.open(temporaryPath, fs.constants.O_RDWR | fs.constants.O_NOFOLLOW);
          } catch (error) {
            throw changed(error);
          }
          // The very file made, with no other name: written only through this descriptor.
          const opened = await temporary.stat({ bigint: true });
          if (BigInt.asUintN(64, opened.dev) !== answer.dev || opened.ino !== answer.ino || opened.uid !== answer.uid || opened.nlink !== 1n) throw changed();
          temporaryCreated = true;
          bareCopy = true;
        }
      }
      if (made === undefined && noDirectory !== undefined && more && !bareCopy) {
        withoutEntries({ fd: temporary.fd, path: temporaryPath });
        throw handed(noDirectory);
      }
      if (made === undefined && firstLook && !bareCopy) {
        // The copy stays in the folder: not one whose list was changed after
        // it was made. On APFS, before its first byte, only its list moves its
        // change time, besides the mark a marked process's files get as they
        // are made: the entries the folder hands it as it is made, and any
        // change after. So it is the one the save first saw, and that is its
        // birth time unless the copy has the entries its folder hands down or
        // was marked.
        // On a local HFS+ volume that is not known (it keeps whole seconds),
        // and the copy is not written; nor where the kind of its volume, read
        // through the copy's own descriptor, is not known. On other kinds it
        // is written, as before, and that is said.
        const kind = volumeKinds.of(temporary.fd);
        const apfs = kind?.local === true && kind.kind === 'apfs';
        if (!kind || apfs || (kind.local && kind.kind === 'hfs')) {
          const now = fs.fstatSync(temporary.fd, { bigint: true });
          // Where the files this process makes are marked as they are made, the
          // copy's change time is not its birth time at the helper's look
          // whatever its list (`newFilesMarked`): there its list is compared
          // with what the folder hands down whether that has an entry or not.
          if (!apfs || now.ctimeNs !== firstChange || (firstChange !== firstLook.birthtimeNs
            && hasWhatItsFolderGives({ fd: replacementDirectory!.fd, path: folderPath }, { fd: temporary.fd, path: temporaryPath }, newFilesMarked(fs)) === false)) {
            withoutEntries({ fd: temporary.fd, path: temporaryPath });
            throw handed();
          }
        } else {
          warn(`Paged save cannot tell on this volume whether the access-control entries of its copy in '${folderPath}' were changed before it wrote it.`, undefined);
        }
      }
      if (made !== undefined) {
        const own = directory!;
        let found: import('fs').BigIntStats;
        try {
          // Its entries first: one that refuses its removal would keep it.
          withoutEntries({ fd: temporary.fd, path: temporaryPath });
          await temporary.close();
          temporary = undefined;
          await fs.promises.unlink(temporaryPath);
          temporaryCreated = false;
          found = fs.fstatSync(own, { bigint: true });
          // As for the atomic save's directory: what is found has nothing in
          // it, and its name still leads to it, before anything is changed on it.
          const directoryPath = made;
          assertHeldEmpty(fs, made, own, found, othersCanRename, cause => replacedDirectory!(directoryPath, cause));
          ownDirectory = { path: made, made: found };
          // Its entries are taken off through its descriptor before they are
          // read, and it is made owner-only again, whatever its mode was set to.
          const cleared = bare ? true : clearedThroughDescriptor({ fd: own, path: made });
          if (cleared === undefined && !withoutEntries({ fd: own, path: made })) throw handed();
          fs.fchmodSync(own, 0o700);
          if (cleared === false) {
            // Refused for on local APFS and HFS+ volumes, where the kind of
            // the volume is not known, and where an entry left lets an account
            // into the directory, read once it is owner-only. On a network
            // volume whose server keeps what the directory hands down whatever
            // is set, the copy made in it, which no other account can reach
            // there, is given the file's own list below instead.
            const kind = volumeKinds.of(own);
            if (!kind || (kind.local && (kind.kind === 'apfs' || kind.kind === 'hfs')) || !letsInOnlyWhatItHandsDown({ fd: own, path: made })) throw handed();
            handsDownStill = true;
          }
        } finally {
          fs.closeSync(own);
        }
        // A name of its own.
        const name = `.${path.basename(target.replacementPath)}.sqlite-explorer-${crypto.randomUUID()}.tmp`;
        temporaryPath = path.join(made, name);
        if (madeIn) {
          // As the first copy: by the helper process, from inside the directory, which is in the folder held.
          const inside = await makeFileInside(made, found, name, { name: path.join('..', path.basename(replaced.path)), dev: replaced.dev, ino: replaced.ino }, madeIn);
          if (inside === undefined) throw changed();
          temporaryCreated = true;
          try {
            temporary = await fs.promises.open(temporaryPath, fs.constants.O_RDWR | fs.constants.O_NOFOLLOW);
          } catch (error) {
            throw changed(error);
          }
          const opened = await temporary.stat({ bigint: true });
          if (opened.dev !== inside.dev || opened.ino !== inside.ino) {
            temporaryCreated = false;
            throw changed();
          }
          madeIn = found;
        } else {
          temporary = await fs.promises.open(temporaryPath, 'wx', 0o600);
          temporaryCreated = true;
        }
        if ((await temporary.stat({ bigint: true })).uid !== found.uid) throw changed();
        const copy = { fd: temporary.fd, path: temporaryPath };
        // Where the directory still hands entries down, the copy, which no other
        // account can reach in it, gets the file's own list in their place
        // before anything is written to it.
        if (letsInMoreThan(fs, replaced, copy) !== false
          && !(handsDownStill && givenListOf(fs, replaced, copy) && letsInMoreThan(fs, replaced, copy) === false)) throw handed();
      }
    }

    await assembleSnapshot(source, temporary, snapshot, signal);
    // What a mode does not carry (`posixAccessEntries.ts`), between the
    // copy's owner and its mode: after its owner and group, and before its
    // mode is made wider than owner-only. Answers the mask of the entries
    // left, which the mode's group bits then are.
    const copy = { fd: temporary.fd, path: temporaryPath };
    const generation = target.generation;
    const keepEntries = !generation.exists ? undefined : (): ReturnType<typeof keepAccessEntries> => {
      const replaced = generation.fingerprint;
      return keepAccessEntries(
        fs,
        { path: target.replacementPath, dev: replaced.dev, ino: replaced.ino },
        copy,
        () => {
          // Looked at above, where the folder could be opened. A volume whose rights a server keeps
          // counts as a folder others may change: its owners and modes do not say.
          if (replacementDirectory && process.platform === 'darwin') return othersCanRename;
          try {
            return othersCanRenameIn(fs, folderPath) !== undefined || rightsNotShownIn(fs, folderPath) !== undefined;
          } catch {
            // Not known, so not trusted.
            return true;
          }
        },
        (message, error) => logger?.('warn', message, error)
      );
    };
    const handed = handedDownMode(fs, target, replacementDirectory?.fd, snapshot.baseIdentity.mode);
    ownershipPreservationFailure = await restoreTemporaryMetadata(temporary, handed === undefined ? target : { ...target, mode: handed }, keepEntries, (message) => logger?.('warn', message));
    signal?.throwIfAborted();
    await temporary.sync();
    signal?.throwIfAborted();
    completedTemporaryFingerprint = fingerprintFromStats(
      fs.fstatSync(temporary.fd, { bigint: true })
    );
    // The copy descriptor also prevents Windows from replacing the base.
    // Verify its completed read before closing, then use the frozen identity
    // in the synchronous, writer-locked path gates immediately before rename.
    await assertBaseGeneration(fs, source, activeBasePath, snapshot.baseIdentity);
    await closeHandleHere(fs, source);
    source = undefined;
    await temporary.close();
    temporary = undefined;
    // A Linux SMB client gives the copy the time of its close a moment after
    // it (`settledStats`): the gates before the rename go by its times once
    // they have settled, and by the rest of its fingerprint as it was.
    if (onLinuxSmb(fs, path.dirname(temporaryPath))) {
      completedTemporaryFingerprint = await settledCopy(fs, temporaryPath, completedTemporaryFingerprint, signal);
    }
    // From here, a cancelled save stops only before each attempt at the
    // lock. Once rename commits, durability cleanup and any required
    // reconnect must run to completion.
    signal?.throwIfAborted();

    let writeLock: PagedSaveWriteLock | undefined;
    let replacementError: unknown;
    // Right before the lock is taken, the name of the file it locks, not
    // followed, must still be the file resolved. The rest is for the gates
    // under the lock.
    // What a lock is taken on: the file resolved, by device and number.
    const lockedFile = (file: { dev: bigint; ino: bigint }): LockedFile => ({
      dev: file.dev,
      ino: file.ino,
      folder: target.folder,
      changed: SAVE_TARGET_CHANGED,
      warn: (message, error) => warn(message, error),
      signal,
      beforeEachAttempt: () => {
        signal?.throwIfAborted();
        assertLockedFileResolved();
      }
    });
    const assertLockedFileResolved = import.meta.env?.VSCODE_BROWSER_EXT ? (): void => undefined : (): void => {
      let file: { dev: bigint; ino: bigint } | undefined;
      let cause: unknown;
      try {
        file = fs.lstatSync(target.replacementPath, { bigint: true });
      } catch (error) {
        cause = error;
      }
      if (!file || !target.generation.exists
        || file.dev !== target.generation.fingerprint.dev || file.ino !== target.generation.fingerprint.ino) {
        throw new Error(SAVE_TARGET_CHANGED, { cause });
      }
    };
    try {
      // Existing SQLite targets need the same writer exclusion as an in-place
      // replacement. A new Save As target remains on the lock-free fast path.
      if (target.requiresReopen) {
        // Keep the specific hot-WAL error while retaining the locked recheck in
        // assertReplacementReadySync as the authoritative commit gate.
        assertNoSiblingWalFramesSync(fs, activeBasePath);
        const resolved = target.generation.exists ? target.generation.fingerprint : undefined;
        writeLock = await patiently(() => {
          signal?.throwIfAborted();
          assertLockedFileResolved();
          return acquireWriteLock(activeBasePath, resolved && lockedFile(resolved));
        }, undefined, signal);
      } else if (target.requiresTargetWriteLock) {
        assertNoSiblingWalFramesSync(fs, target.replacementPath, 'saveAsTarget');
        const lockedPath = target.replacementPath;
        const resolved = target.generation.exists ? target.generation.fingerprint : undefined;
        writeLock = await patiently(() => {
          signal?.throwIfAborted();
          assertLockedFileResolved();
          return acquireWriteLock(lockedPath, resolved && lockedFile(resolved));
        }, undefined, signal);
      }
      const copyPath = temporaryPath;
      const copyFingerprint = completedTemporaryFingerprint;
      const replacementPath = target.replacementPath;
      // Both ends of the rename are in the folder held, where the copy is reached through its descriptor.
      const renamedOnto = heldDestination ?? replacementPath;
      const assertReady = (): void => {
        assertReplacementReadySync(
          fs,
          activeBasePath,
          snapshot.baseIdentity,
          copyPath,
          copyFingerprint,
          target,
          heldDestination,
          writeLock && { path: target.requiresReopen ? activeBasePath : target.replacementPath, beside: writeLock.beside?.() }
        );
        if (!target.requiresReopen && !target.requiresTargetWriteLock) assertNothingBesideNewName(fs, target.replacementPath);
      };

      if (writeLock?.releaseBeforeRename) {
        // Windows cannot rename over SQLite's open main-database handle. Close
        // it only after a locked gate, then repeat every identity/WAL gate
        // synchronously immediately before rename. A different process can
        // still commit in the residual post-check/pre-rename window; unlike
        // POSIX, Windows cannot retain BEGIN IMMEDIATE across the swap.
        await writeLock.confirm?.();
        assertReady();
        const lockToRelease = writeLock;
        writeLock = undefined;
        await lockToRelease.release();
      }

      // A refused rename names the copy by the path it was made at and the
      // destination by its path, as where the rename goes by name.
      const refused = (error: unknown, from: string, to: string): unknown => {
        if (error instanceof Error) {
          error.message = error.message.replace(`'${from}' -> '${to}'`, () => `'${copyPath}' -> '${replacementPath}'`);
          if ((error as { dest?: unknown }).dest === to) Object.assign(error, { dest: replacementPath });
        }
        return refusedReplacement(error, replacementPath);
      };
      const renameByName = (): void => {
        try {
          arrived = renameHoldingCopy(fs, copyPath, renamedOnto, copyFingerprint);
        } catch (error) {
          throw refused(error, copyPath, renamedOnto);
        }
      };

      // The lock is still held right before the gates and the rename.
      await writeLock?.confirm?.();
      // Every gate runs again with each attempt, right before its rename.
      // Only Windows refuses a rename for a moment, and there the lock is
      // gone by now; any program that could change the file between two
      // attempts has it open, which is what refuses the rename.
      const replaced = patientlyAwaiting(() => {
        assertReady();
        writeLock?.stillHeld?.();
        if (!madeIn) return renameByName();
        // From inside the folder, both names are looked up in it.
        const copyName = path.basename(copyPath);
        const destination = path.basename(replacementPath);
        const inFolder = madeIn;
        // The gates again before a start of the helper that follows one the
        // system refused for now; what they throw is passed on as it is.
        let gatesFailed: { error: unknown } | undefined;
        const gatesAgain = (): void => {
          try {
            assertReady();
            writeLock?.stillHeld?.();
          } catch (error) {
            gatesFailed = { error };
            throw error;
          }
        };
        // The helper is started right after the gates above, in this step,
        // and waited for without holding this thread.
        return (async () => {
          let outcome: Awaited<ReturnType<typeof renameFromInside>>;
          try {
            outcome = await renameFromInside(
              ownDirectory?.path ?? folderPath,
              inFolder,
              copyName,
              copyFingerprint,
              ownDirectory ? path.join('..', destination) : destination,
              ownDirectory ? target.folder : inFolder,
              target.generation.exists ? target.generation.fingerprint : undefined,
              gatesAgain
            );
          } catch (error) {
            if (gatesFailed !== undefined && error === gatesFailed.error) throw error;
            // The rename's own refusal carries its code. A helper that failed
            // refuses: nothing is renamed by name instead, except where only the
            // volume's kind chose this route and the helper was never made, also
            // when asked again: by name, once the gates find the copy where it was.
            if (errorCode(error) !== undefined) throw refused(error, copyName, destination);
            if (othersByRule || !helperNotStarted(error)) throw error;
            warn('Paged save could not run its helper process to put its copy in place:', error);
            // The gates again, the lock among them: the helper was waited for since they ran.
            gatesAgain();
            return renameByName();
          }
          if (outcome !== 'renamed') throw new Error(SAVE_TARGET_CHANGED);
        })();
      }, undefined, signal);
      if (replaced) await replaced;
      renamed = true;
    } catch (error) {
      replacementError = error;
      throw error;
    } finally {
      if (writeLock) {
        try {
          await writeLock.release();
        } catch (error) {
          if (renamed) {
            warnAfterSuccessfulRename(
              logger,
              'Paged save replaced the database, but releasing its SQLite write lock failed:',
              error
            );
          } else if (replacementError !== undefined) {
            try {
              logger?.(
                'warn',
                'Paged save failed and its SQLite write lock reported a release error:',
                error
              );
            } catch {
              // Never mask the replacement failure with a diagnostic sink.
            }
          } else {
            throw error;
          }
        }
      }
    }

    if (!import.meta.env?.VSCODE_BROWSER_EXT && ownDirectory) {
      try {
        removeOwnDirectory!(ownDirectory);
      } catch (error) {
        warnAfterSuccessfulRename(logger, 'Paged save replaced the database, but its temporary directory could not be removed:', error);
      }
    }

    if (ownershipPreservationFailure) {
      const { uid, gid, error } = ownershipPreservationFailure;
      warnAfterSuccessfulRename(
        logger,
        'Paged save replaced the database, but could not restore its previous '
        + `owner/group (uid ${uid}, gid ${gid}). The save remains valid because the user `
        + 'had write access and the replacement is still governed by the parent directory '
        + 'permissions and ACLs; access based only on the previous owner/group may change:',
        error
      );
    }

    if (replacementDirectory) {
      try {
        await replacementDirectory.sync();
      } catch (syncError) {
        if (!isUnsupportedFolderFlush(syncError)) {
          warnAfterSuccessfulRename(
            logger,
            'Paged save replaced the database, but parent-directory durability could not be confirmed:',
            syncError
          );
        }
      }
      try {
        await replacementDirectory.close();
      } catch (closeError) {
        warnAfterSuccessfulRename(
          logger,
          'Paged save replaced the database, but the parent-directory descriptor could not be closed:',
          closeError
        );
      }
      replacementDirectory = undefined;
    } else if (replacementDirectoryOpenError !== undefined) {
      warnAfterSuccessfulRename(
        logger,
        'Paged save replaced the database, but parent-directory durability is unsupported or unavailable:',
        replacementDirectoryOpenError
      );
    }

    sweepLeftoversLater(fs, target, logger);
    return { requiresReopen: target.requiresReopen, installed: arrived ?? completedTemporaryFingerprint };
  } catch (error) {
    const cleanupErrors: unknown[] = [];
    // The copy as made here, while it is still open or as it was completed.
    let copyMade: { dev: bigint; ino: bigint } | undefined = completedTemporaryFingerprint;
    if (temporary && !copyMade) {
      try {
        copyMade = fs.fstatSync(temporary.fd, { bigint: true });
      } catch {
        // Removed as before.
      }
    }
    if (temporary) {
      try {
        await temporary.close();
      } catch (closeError) {
        cleanupErrors.push(closeError);
      }
      temporary = undefined;
    }
    if (source) {
      try {
        await closeHandleHere(fs, source);
      } catch (closeError) {
        cleanupErrors.push(closeError);
      }
      source = undefined;
    }
    if (temporaryCreated && !renamed && temporaryPath) {
      // Where its name leads elsewhere (a folder on the way was
      // renamed), it is removed in the directory it was made in, reached
      // without that name: its own directory, or the folder held. Never what
      // another file is under its name.
      let at: string | undefined = temporaryPath;
      if (!import.meta.env?.VSCODE_BROWSER_EXT && copyMade && !isFileAt(temporaryPath, copyMade)) {
        let folder: string | undefined;
        try {
          folder = ownDirectory ? ownDirectoryAt!(ownDirectory)
            : replacementDirectory ? reachedWithoutNames(fs, fs.fstatSync(replacementDirectory.fd, { bigint: true }), replacementDirectory.fd) : undefined;
        } catch {
          // Not reached.
        }
        const there = folder === undefined ? undefined : path.join(folder, path.basename(temporaryPath));
        at = there !== undefined && isFileAt(there, copyMade) ? there : undefined;
        // Where the directory it was made in cannot be reached, it may still be there.
        if (folder === undefined) cleanupErrors.push(new Error(`The save's copy is no longer at '${temporaryPath}' and may remain where it was made.`));
      }
      if (at !== undefined) {
        // A copy given the entries of the file it was to replace can refuse
        // its own removal (macOS): they are taken off it first, through a
        // descriptor of it, where its name still leads to it.
        if (!import.meta.env?.VSCODE_BROWSER_EXT && copyMade) dropRefusalQuietly(fs, at, copyMade);
        try {
          await fs.promises.unlink(at);
        } catch (unlinkError) {
          if (errorCode(unlinkError) !== 'ENOENT') cleanupErrors.push(unlinkError);
        }
      }
    }
    if (!import.meta.env?.VSCODE_BROWSER_EXT && ownDirectory) {
      try {
        removeOwnDirectory!(ownDirectory);
      } catch (removeError) {
        if (errorCode(removeError) !== 'ENOENT') cleanupErrors.push(removeError);
      }
    }
    // After the copy is removed: its path can go through this descriptor.
    if (replacementDirectory) {
      try {
        await replacementDirectory.close();
      } catch (closeError) {
        cleanupErrors.push(closeError);
      }
      replacementDirectory = undefined;
    }
    if (cleanupErrors.length > 0) {
      throw new AggregateError(
        [error, ...cleanupErrors],
        `Failed to save paged database '${targetPath}', and cleanup also failed`
      );
    }
    if (signal?.aborted && error === signal.reason) throw error;
    throw new Error(
      `Failed to save paged database '${targetPath}': ${describeError(error)}`,
      { cause: error }
    );
  }
}

/**
 * macOS and Linux, where this process's own SQLite takes a save's lock or
 * makes its copy into the file (`lockHere`, `copyHere`): a journal, log or
 * log index beside the database, whoever's, that lets an account write it that the
 * database does not let write the database (`besideWriters`, judged by
 * `besideLets`), is not used, whether or not it holds anything: a
 * journal, a log and a log index alike, each judged before SQLite's first
 * read. SQLite recovers nothing from a log index, but such a file is
 * refused here all the same: whatever it holds,
 * it cannot be replaced here, under no lock of the runtime's. Where the runtime
 * takes the lock, its library replaces such a file that holds nothing
 * instead (personal/save-hardening.md). The output channel names whom it lets
 * write.
 */
export const assertBesideNoBroader = import.meta.env?.VSCODE_BROWSER_EXT ? (_databasePath: string, _held?: ReadonlySet<string>): void => {} : (databasePath: string, held?: ReadonlySet<string>): void => {
  if (process.platform === 'win32') return;
  const fs = require('fs') as typeof import('fs');
  let database: import('fs').Stats | undefined;
  try {
    database = fs.statSync(databasePath);
  } catch {
    // Judged below: a file beside a database that cannot be looked at is refused.
  }
  let lets: ((who: Principal, owner: number, group: number) => boolean) | undefined;
  // The log index too.
  for (const suffix of ['-journal', '-wal', '-shm']) {
    const name = databasePath + suffix;
    // A name this save holds with entries that let no other account remove it or change its list
    // (`refuseRemovalToOthers`, read back as set) is its own empty file: not read again.
    // The lock checks that the name still leads to it (`assertKept`).
    if (held?.has(name)) continue;
    let stats: import('fs').BigIntStats;
    try {
      stats = fs.lstatSync(name, { bigint: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      stats = undefined as never;
    }
    if (stats && !stats.isFile()) continue;
    if (!stats || !database) {
      throw Object.assign(new Error(
        `SQLite Explorer does not use '${name}', which SQLite would take as part of the database: the database or the file could not be looked at to make sure that no account that cannot change the database can change it. Try again.`
      ), { code: JOURNAL_RECOVERY_REFUSED });
    }
    const writers = besideWriters(name, stats, databasePath, database);
    if (!writers) continue;
    lets ??= besideLets(databasePath, database);
    const owner = Number(stats.uid);
    const wider = writers.filter(who => !('uid' in who && who.uid === owner) && !lets!(who, owner, Number(stats.gid)));
    if (wider.length === 0) continue;
    console.warn(`[SQLite Explorer] '${name}' was not used: it lets ${wider.map(principalName).join(', ')} write it, which the database's owner and permissions do not let write the database.`);
    throw Object.assign(new Error(
      `SQLite Explorer does not use '${name}', which SQLite would take as part of the database: ${WIDER_REASON}`
    ), { code: JOURNAL_RECOVERY_REFUSED });
  }
};

export const WIDER_REASON = 'it can be changed by accounts that cannot change the database. Give it the same permissions as the database and none inherited from its folder (or ask its owner to), or use Save As to a folder only you can change.';
