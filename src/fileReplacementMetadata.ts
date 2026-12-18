import type { SaveDestination } from './core/types';
import { endingThread, untilNoneEnding } from './heldLocks';

export const SAVE_AS_CHANGED = 'The Save As destination changed after it was confirmed; retry.';

/**
 * Refuses `target`, as a save resolved it, when a Save As confirmed another
 * destination (`expected.path`, and its folder by identity).
 */
export function assertExpectedTarget(target: { replacementPath: string; folder: { dev: bigint; ino: bigint } }, expected?: SaveDestination): void {
  if (expected?.path && (`${target.folder.dev}:${target.folder.ino}` !== expected.folder || target.replacementPath !== expected.path)) {
    throw new Error(SAVE_AS_CHANGED);
  }
}

export interface ReplacementFileMetadata {
  mode: number;
  /** Where it is not `mode`: the mode a file whose chmod is refused must have to be kept. */
  modeIfRefused?: number;
  ownership?: {
    uid: number;
    gid: number;
  };
}

/** What a save says when the file it is to replace is no longer the one it resolved. */
export const TARGET_CHANGED = 'Database save target changed during the save; retry.';

export interface OwnershipPreservationFailure {
  uid: number;
  gid: number;
  error: unknown;
}

export interface TemporaryMetadataHandle {
  chown(uid: number, gid: number): Promise<void>;
  chmod(mode: number): Promise<void>;
  /** The file's mode, and its group, as the filesystem reports them now. */
  stat?(): Promise<{ mode: number | bigint; gid?: number | bigint }>;
  /** The file's group as the filesystem reports it now, for a handle without `stat`. */
  group?(): Promise<number | bigint>;
}

// Recreating setuid/setgid after writing user-controlled bytes could turn an
// executable-looking replacement into a privileged program. Sticky is a
// directory policy and has no useful regular-file replacement meaning.
const ORDINARY_PERMISSION_MASK = 0o777n;

function errorCode(error: unknown): string | undefined {
  return (error as { code?: string } | undefined)?.code;
}

/**
 * Whether a failed flush of the replaced file's folder is only Windows saying
 * that folders cannot be flushed. FlushFileBuffers needs write access, a
 * folder handle is opened for reading, and the answer is "access denied"
 * (EPERM) for every folder on every save. That says nothing about the save at
 * hand, so it is not reported, where any other error is. The rename itself is
 * then as durable as the file system's own journal makes it, which is all
 * Windows offers here; SQLite does not flush folders there either.
 */
export function isUnsupportedFolderFlush(error: unknown): boolean {
  return process.platform === 'win32' && errorCode(error) === 'EPERM';
}

/**
 * What a failed rename onto a save's target means on Windows. It will not
 * replace a file that any program holds open, whether that program uses the
 * database or only reads it, and Node reports "operation not permitted" with
 * the temporary path and the target. Nothing has been changed by then, so the
 * error says what to do. Other errors, and other platforms, pass through.
 * The program may have the file open for a moment only, which the reworded
 * error says (`isMomentary`).
 */
export function refusedReplacement(error: unknown, targetPath: string, platform: string = process.platform): unknown {
  const code = errorCode(error);
  if (platform !== 'win32' || (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY')) return error;
  return Object.assign(new Error(
    `Windows refused to replace '${targetPath}'. That usually means another program has the file open: `
    + 'close the database there and save again. The file was not changed.',
    { cause: error }
  ), { code, momentary: true });
}

/**
 * Whether a save step failed because of something another program may stop
 * doing in a moment: a connection that holds a SQLite lock, or, on Windows, a
 * handle that keeps the file from being replaced.
 */
export const isMomentary = (error: unknown): boolean =>
  (error as { momentary?: unknown } | null | undefined)?.momentary === true;

// Measured on Windows beside a second process that read the database every 5
// to 50 ms: up to 4% of saves met a busy lock or a refused rename, and each
// of those went through within 75 ms when tried again. These waits add up to
// 630 ms, after which the refusal is reported as it was before.
export const MOMENTARY_WAITS_MS = [10, 20, 40, 80, 160, 320];

/**
 * Runs `step`, and runs it again after each wait for as long as it fails for
 * a moment (`isMomentary`). `step` must make every check its action relies
 * on: what was checked before a wait is stale after it, so a later run can
 * fail for another reason, and that failure is passed on at once.
 *
 * Returns a promise only after it has had to wait. A step that succeeds, or
 * fails for another reason, has run without a pause when this returns.
 */
export function patiently<T>(
  step: () => T,
  wait: (milliseconds: number) => Promise<unknown> = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)),
  signal?: Pick<AbortSignal, 'throwIfAborted'>
): T | Promise<T> {
  let refused: unknown;
  try {
    return step();
  } catch (error) {
    if (!isMomentary(error)) throw error;
    refused = error;
  }
  return (async () => {
    for (let attempt = 0; ;) {
      // A thread of this process being ended is waited for, outside these
      // waits, for up to `endingWait.ms` (heldLocks.ts), and a cancelled save
      // stops at once; a thread that has not ended by then refuses the step.
      if (endingThread(refused)) {
        if (!await untilNoneEnding(signal)) throw refused;
      } else await wait(MOMENTARY_WAITS_MS[attempt++]);
      try {
        return step();
      } catch (error) {
        if (!isMomentary(error) || (!endingThread(error) && attempt === MOMENTARY_WAITS_MS.length)) throw error;
        refused = error;
      }
    }
  })();
}

/**
 * As `patiently`, for a step whose last part may be awaited (a helper
 * process it starts): a step that returns a promise is run again, as one
 * that throws is, when that promise fails for a moment. A step that returns
 * no promise and succeeds, or fails for another reason, has run without a
 * pause when this returns.
 */
export function patientlyAwaiting<T>(
  step: () => T | Promise<T>,
  wait: (milliseconds: number) => Promise<unknown> = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)),
  signal?: Pick<AbortSignal, 'throwIfAborted'>
): T | Promise<T> {
  const again = async (refused: unknown): Promise<T> => {
    for (let attempt = 0; ;) {
      // A thread of this process being ended is waited for, outside these
      // waits, for up to `endingWait.ms` (heldLocks.ts), and a cancelled save
      // stops at once; a thread that has not ended by then refuses the step.
      if (endingThread(refused)) {
        if (!await untilNoneEnding(signal)) throw refused;
      } else await wait(MOMENTARY_WAITS_MS[attempt++]);
      try {
        return await step();
      } catch (error) {
        if (!isMomentary(error) || (!endingThread(error) && attempt === MOMENTARY_WAITS_MS.length)) throw error;
        refused = error;
      }
    }
  };
  let first: T | Promise<T>;
  try {
    first = step();
  } catch (error) {
    if (!isMomentary(error)) throw error;
    return again(error);
  }
  if (!(first instanceof Promise)) return first;
  return first.catch((error: unknown) => {
    if (!isMomentary(error)) throw error;
    return again(error);
  });
}

/**
 * Renames a save's copy, `from`, onto `to` with a descriptor of the copy
 * held across the rename, and returns the device and file number that
 * descriptor shows once the rename is done: the file the rename left at `to`.
 * Windows gives a file on a FAT or exFAT volume another number when a rename
 * moves its entry: into another folder, or to a name of another length in
 * its folder (measured; a short name renamed to a short name kept it, and
 * NTFS, and macOS on both volumes, keep it). The descriptor shows the new
 * number, which a lookup by name shows too.
 * Where the copy cannot be opened it is
 * renamed all the same and nothing is returned: the caller then goes by the
 * number the copy had, as before. Where the file under `from` is not `copy`
 * (a link among them), nothing is renamed.
 */
export function renameHoldingCopy(
  fs: Pick<typeof import('fs'), 'constants' | 'openSync' | 'fstatSync' | 'renameSync' | 'closeSync'>,
  from: string,
  to: string,
  copy: { dev: bigint; ino: bigint }
): { dev: bigint; ino: bigint } | undefined {
  const close = (descriptor: number): void => {
    try {
      fs.closeSync(descriptor);
    } catch {
      // A read-only descriptor: nothing was written through it.
    }
  };
  const replaced = (): Error => Object.assign(
    new Error(`The save's copy at '${from}' was replaced before it was put in place; save again.`),
    { code: 'ERR_SAVE_COPY_REPLACED' }
  );
  let held: number | undefined;
  try {
    // Opened without waiting and without following a link (POSIX), as the
    // other opens by name are: what is at the name is
    // looked at, never waited on or gone through.
    held = fs.openSync(from, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOFOLLOW ?? 0));
  } catch (error) {
    // A link at the copy's name is not the copy.
    if (errorCode(error) === 'ELOOP') throw replaced();
    held = undefined;
  }
  if (held !== undefined) {
    let opened: import('fs').BigIntStats | undefined;
    try {
      opened = fs.fstatSync(held, { bigint: true });
    } catch {
      opened = undefined;
    }
    if (opened === undefined) {
      close(held);
      held = undefined;
    } else if (opened.dev !== copy.dev || opened.ino !== copy.ino) {
      close(held);
      throw replaced();
    }
  }
  try {
    fs.renameSync(from, to);
  } catch (error) {
    if (held !== undefined) close(held);
    throw error;
  }
  if (held === undefined) return undefined;
  try {
    const arrived = fs.fstatSync(held, { bigint: true });
    return { dev: arrived.dev, ino: arrived.ino };
  } catch {
    // The rename is done; the copy's own number stands, as before.
    return undefined;
  } finally {
    close(held);
  }
}

/** The mode with its group bits cut to what its other bits allow. */
function groupNoWiderThanOthers(mode: number): number {
  return (mode & ~0o070) | (mode & 0o070 & ((mode & 0o007) << 3));
}

/**
 * After a refused `fchown`, which sets the owner and the group together or
 * not at all: whether the new file has the group `gid`, as its folder can
 * give it, or once it is asked for alone. An owner may give its file a group
 * it is in. No answer, and a refusal for any reason (a group over its quota
 * among them), is a group not kept: the save goes on with the mode cut.
 */
async function groupKept(temporary: TemporaryMetadataHandle, gid: number): Promise<boolean> {
  const now = await (temporary.group ? temporary.group() : temporary.stat?.().then(stats => stats.gid))?.catch(() => undefined);
  if (now !== undefined && Number(now) === gid) return true;
  try {
    // -1 leaves the owner as it is.
    await temporary.chown(-1, gid);
    return true;
  } catch {
    return false;
  }
}

export function ordinaryPermissionMode(mode: bigint): number {
  return Number(mode & ORDINARY_PERMISSION_MASK);
}

export function replacementFileMetadataFromStats(stats: {
  mode: bigint;
  uid: bigint;
  gid: bigint;
}): ReplacementFileMetadata {
  return {
    mode: ordinaryPermissionMode(stats.mode),
    ownership: {
      uid: Number(stats.uid),
      gid: Number(stats.gid)
    }
  };
}

/**
 * Restore the inode metadata Node can reach without a path race.
 *
 * Owner and mode only. Node core has no API for a file's access-control
 * entries or extended attributes. The entries are given to the new file by
 * the system's own programs (`posixAccessEntries.ts`): after this, or in
 * `ownerRestored`, which runs between the owner and the mode, for a file
 * other accounts can reach. `ownerRestored` answers the group
 * bits the entries it left on the file decide (a mask), where they decide
 * them: the mode's group bits are then those.
 * A new file that cannot be given the old file's group gets the old mode
 * with no more for its group than for other accounts, unless entries decide
 * the group bits. Where they do not although the old file's entries were
 * read (`ownerRestored` answers undefined; null where no program could read
 * them), the old group has no entry of its own and its members are among the
 * other accounts: those get no more than the old group had. Where entries
 * that refused accounts were not set, `ownerRestored` answers the group bits
 * with `other`, the most other accounts may get (and the group, where it is
 * not the old one). `warn` says when other accounts, or the old group where
 * the file keeps it, get less than the old mode gave them.
 * Quarantine and provenance attributes and other extended attributes of the
 * replaced file are not carried over. On Windows, where the access list is
 * the only permission a file has, a file whose list a rename would lose is
 * not replaced at all (`windowsAccessList.ts`).
 */
export async function restoreTemporaryMetadata(
  temporary: TemporaryMetadataHandle,
  target: ReplacementFileMetadata,
  ownerRestored?: () => number | { group?: number; other?: number } | undefined | null,
  warn?: (message: string) => void
): Promise<OwnershipPreservationFailure | undefined> {
  let ownershipFailure: OwnershipPreservationFailure | undefined;
  let mode = target.mode;
  let kept = true;
  if (target.ownership && process.platform !== 'win32') {
    try {
      // fchown before chmod: ownership changes can clear mode bits on POSIX.
      await temporary.chown(target.ownership.uid, target.ownership.gid);
    } catch (error) {
      if (errorCode(error) !== 'EPERM') throw error;
      // A non-root writer cannot give its temp inode back to a different owner.
      // The rename can still be valid; report the access consequence only once
      // the replacement has actually succeeded.
      ownershipFailure = { ...target.ownership, error };
      kept = await groupKept(temporary, target.ownership.gid);
      if (!kept) mode = groupNoWiderThanOthers(mode);
    }
  }
  // A mask limits the entries it was set with, and the owning group's own
  // entry was cut where those were set; group bits that allow nothing would
  // turn the entries for the old owner and group off. Where the entries are
  // the old file's, so is their mask, which its mode's group bits are.
  const decided = ownerRestored?.();
  const { group, other = 7 } = typeof decided === 'number' ? { group: decided } : decided ?? {};
  if (group !== undefined) mode = (target.mode & ~0o070) | (group << 3);
  else if (!kept && decided !== null && ownerRestored) mode &= ~(target.mode & ~(target.mode >> 3) & 7);
  mode &= ~((~other & 7) * (kept ? 1 : 0o11));
  try {
    await temporary.chmod(mode);
    if (target.mode & ~mode & (kept ? 0o77 : 7)) {
      warn?.(`Other accounts get less on the new file than on the one it replaces (mode ${target.mode.toString(8)} -> ${mode.toString(8)}): what the old file kept from some of them could not be kept otherwise.`);
    }
  } catch (error) {
    // A filesystem that keeps no modes (FAT) reports the owner and mode its
    // mount was given for every file, and refuses a change by anyone that
    // owner is not. The new file then has the mode the replaced one has:
    // there is nothing to restore. Any other refusal fails the save. A file
    // of another group that keeps the old mode goes on as well: its owner
    // and group are reported as not kept.
    if (errorCode(error) !== 'EPERM' || !temporary.stat) throw error;
    const now = Number(BigInt((await temporary.stat()).mode) & ORDINARY_PERMISSION_MASK);
    if (now !== (target.modeIfRefused ?? mode) && (kept || now !== target.mode)) throw error;
  }
  return ownershipFailure;
}
