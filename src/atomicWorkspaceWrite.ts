import * as vsc from 'vscode';

import { besideUri, foundUnderAnyName } from './besideWorkspaceFile';
import { ExtensionId } from './config';
import { WAL_HEADER_SIZE_BYTES } from './core/paged-open';
import { getNodeFs } from './core/platform/fs';
import { othersCanRenameIn, rightsNotShownIn } from './folderAccess';
import { windowsFileReaders } from './windowsFolderAccess';
import { plainNotificationText } from './notificationText';
import { besideNewName } from './pagedWritableSave';
import { crypto as webCrypto } from './platform/cryptoShim';
import { entriesOf, foldersOthersMayChange, readTwice, withoutEntries, type AccessEntryFile } from './posixAccessEntries';

interface WorkspaceFileFingerprint {
  type: number;
  ctime: number;
  mtime: number;
  size: number;
  permissions: number | undefined;
  /** Of its contents; none where it was compared by its stat alone. */
  digest: Uint8Array | undefined;
}

/**
 * `readLimit` is the size above which the destination is compared by its
 * stat alone, kept so that the check before the write uses the same one.
 * `database`: whether its contents, where they were read, start as an SQLite
 * database does.
 */
export type WorkspaceFileGeneration =
  | { exists: false; readLimit?: number }
  | { exists: true; fingerprint: WorkspaceFileFingerprint; readLimit?: number; database?: boolean };

/**
 * The size above which a destination is compared by its stat alone where the
 * document has no size limit of its own (maxFileSize 0).
 */
export const DESTINATION_READ_CAP_BYTES = 512 * 1024 * 1024;

/** Whether the output channel was told that a destination was compared by its stat. */
export const comparedByStat = { told: false };

function isMissingWorkspaceFile(error: unknown): boolean {
  const code = error && typeof error === 'object'
    ? (error as { code?: unknown }).code
    : undefined;
  return code === 'FileNotFound' || code === 'ENOENT';
}

function statFingerprint(stat: vsc.FileStat): Omit<WorkspaceFileFingerprint, 'digest'> {
  if ((stat.type & vsc.FileType.SymbolicLink) !== 0) {
    throw new Error('Cannot safely replace a symbolic-link database destination');
  }
  if ((stat.type & vsc.FileType.File) === 0) {
    throw new Error('The database destination is not a regular file');
  }
  if (!Number.isSafeInteger(stat.size) || stat.size < 0) {
    throw new Error('The database destination has an invalid file size');
  }
  return {
    type: stat.type,
    ctime: stat.ctime,
    mtime: stat.mtime,
    size: stat.size,
    permissions: stat.permissions
  };
}

function sameStatFingerprint(
  left: Omit<WorkspaceFileFingerprint, 'digest'>,
  right: Omit<WorkspaceFileFingerprint, 'digest'>
): boolean {
  return left.type === right.type
    && left.ctime === right.ctime
    && left.mtime === right.mtime
    && left.size === right.size
    && left.permissions === right.permissions;
}

/** Two digests, or two comparisons by stat alone. */
function sameDigest(left: Uint8Array | undefined, right: Uint8Array | undefined): boolean {
  return left === undefined || right === undefined ? left === right : sameBytes(left, right);
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  for (let index = 0; index < left.byteLength; index++) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

/**
 * What the destination holds before a save, to compare with right before the
 * write. workspace.fs reads a file only whole, so a destination larger than
 * `readLimit` (the document's own size limit) is compared by its type, times,
 * size and permissions alone; `tell` hears that once per session.
 */
export async function captureWorkspaceFileGeneration(
  target: vsc.Uri,
  readLimit: number = DESTINATION_READ_CAP_BYTES,
  tell?: (message: string) => void
): Promise<WorkspaceFileGeneration> {
  try {
    const initialStat = statFingerprint(await vsc.workspace.fs.stat(target));
    if (initialStat.size > readLimit) {
      if (tell && !comparedByStat.told) {
        comparedByStat.told = true;
        tell(`A destination larger than ${readLimit} bytes is compared with what it held by its size, times and permissions, not by its contents (said once per session): ${target.toString()}`);
      }
      return { exists: true, fingerprint: { ...initialStat, digest: undefined }, readLimit };
    }
    const bytes = await vsc.workspace.fs.readFile(target);
    // Copy provider-owned bytes before the asynchronous digest so a mutable
    // backing buffer cannot change the generation token after capture.
    const digestInput = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(digestInput).set(bytes);
    const digest = new Uint8Array(await webCrypto.subtle.digest('SHA-256', digestInput));
    // The last look comes after the digest, so that a write which follows
    // the capture follows this look.
    const verifiedStat = statFingerprint(await vsc.workspace.fs.stat(target));
    if (
      bytes.byteLength !== initialStat.size
      || !sameStatFingerprint(initialStat, verifiedStat)
    ) {
      throw new Error('The database destination changed while its state was being inspected; retry');
    }
    return {
      exists: true,
      fingerprint: { ...verifiedStat, digest },
      readLimit,
      database: String.fromCharCode(...new Uint8Array(digestInput).subarray(0, 16)) === 'SQLite format 3\0'
    };
  } catch (error) {
    if (isMissingWorkspaceFile(error)) return { exists: false, readLimit };
    throw new Error('Cannot inspect the database destination before saving', { cause: error });
  }
}

/**
 * Before anything of a database is written to a destination that has none
 * (`generation`: a new name, or a file that does not start as a database
 * does): the rule of the local saves (`assertNothingBesideNewName`), by which
 * a journal or a log beside that name that holds something refuses the save. A
 * journal larger than the size limit cannot be looked into and refuses. A file
 * system that does not say whether a name is there, which `warn` is told, or
 * that says the same of any name (`foundUnderAnyName`) does not stop the save.
 */
export async function assertNothingBesideNewDestination(
  target: vsc.Uri,
  generation: WorkspaceFileGeneration,
  warn?: (message: string, error: unknown) => void
): Promise<void> {
  if (generation.exists && generation.database !== false) return;
  for (const [suffix, nothing] of [['-journal', 0], ['-wal', WAL_HEADER_SIZE_BYTES]] as const) {
    const beside = besideUri(target, suffix);
    let found: vsc.FileStat;
    try {
      found = await vsc.workspace.fs.stat(beside);
    } catch (error) {
      if (!isMissingWorkspaceFile(error)) warn?.(`Not known whether ${beside.path} is there, which SQLite would take as part of the database saved`, error);
      continue;
    }
    // Some file systems answer for a name that is not there with an empty entry, of no type.
    if ((found.type | vsc.FileType.File) === vsc.FileType.File && found.size <= nothing) continue;
    if (await foundUnderAnyName(target, found)) continue;
    let cause: unknown;
    if (suffix === '-journal' && found.type === vsc.FileType.File && found.size <= (generation.readLimit ?? DESTINATION_READ_CAP_BYTES)) {
      try {
        if (!(await vsc.workspace.fs.readFile(beside))[0]) continue;
      } catch (error) {
        if (isMissingWorkspaceFile(error)) continue;
        cause = error;
      }
    }
    throw besideNewName(target.path, beside.path, cause);
  }
}

async function assertWorkspaceFileGenerationUnchanged(
  target: vsc.Uri,
  expected: WorkspaceFileGeneration
): Promise<void> {
  const current = await captureWorkspaceFileGeneration(target, expected.readLimit);
  if (!expected.exists) {
    if (!current.exists) return;
    throw new Error('The destination appeared while the database was being saved; retry');
  }
  if (
    !current.exists
    || !sameStatFingerprint(expected.fingerprint, current.fingerprint)
    || !sameDigest(expected.fingerprint.digest, current.fingerprint.digest)
  ) {
    throw new Error('The destination changed while the database was being saved; retry');
  }
}

/**
 * Right after the write in place: the destination's name must still lead to
 * a file, and not through a link. A look the provider does not answer is told
 * to `warn`: the write itself succeeded.
 */
async function assertDestinationStillFile(target: vsc.Uri, warn?: (message: string, error: unknown) => void): Promise<void> {
  let stat: vsc.FileStat;
  try {
    stat = await vsc.workspace.fs.stat(target);
  } catch (error) {
    if (isMissingWorkspaceFile(error)) throw error;
    warn?.(`Database saved, but its destination could not be looked at afterwards: ${target.toString()}`, error);
    return;
  }
  statFingerprint(stat);
}

function siblingTemporaryUri(target: vsc.Uri): vsc.Uri {
  const separator = target.path.lastIndexOf('/');
  const directory = separator < 0 ? '' : target.path.slice(0, separator + 1);
  const leaf = separator < 0 ? target.path : target.path.slice(separator + 1);
  if (leaf.length === 0) {
    throw new Error('Cannot save a database without a destination filename');
  }
  const temporary = target.with({
    path: `${directory}.${leaf}.${webCrypto.randomUUID()}.tmp`,
    fragment: ''
  });
  if (temporary.toString() === target.toString()) {
    throw new Error('The workspace provider did not produce a distinct temporary database URI');
  }
  return temporary;
}

/**
 * True when the destination still holds what it held before the save. A
 * destination that cannot be inspected counts as changed.
 */
async function workspaceFileGenerationUnchanged(
  target: vsc.Uri,
  expected: WorkspaceFileGeneration
): Promise<boolean> {
  try {
    await assertWorkspaceFileGenerationUnchanged(target, expected);
    return true;
  } catch {
    return false;
  }
}

/** The folder of the extension's storage that holds the copy of an existing destination. */
const STORAGE_COPY_FOLDER = 'workspace-save-copies';

/** The folder for the copy is not a directory. */
class StorageCopyFolderMismatch extends Error {}

interface StorageCopy {
  /**
   * Keep the copy under its destination's name, in place of an earlier one;
   * answers where it is. On this machine that happens in the same step.
   */
  keep(): string | Promise<string>;
  /** Remove the copy; a failure is told to warn and does not fail the save. */
  remove(): Promise<void>;
}

/** One name per destination, made from its URI alone: nothing of the remote name reaches a local path. */
async function copyName(target: vsc.Uri): Promise<string> {
  const digest = new Uint8Array(
    await webCrypto.subtle.digest('SHA-256', new TextEncoder().encode(target.toString()))
  );
  return Array.from(digest.subarray(0, 16), byte => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * macOS: whether the folder open at `at.fd` has no entries once they are
 * taken off through that descriptor, so that a file made in it gets none.
 * An entry a program read and could not take off refuses the folder,
 * whatever it says, and so does a read that a program which could be
 * started did not answer, twice. Where there is no program to read the
 * folder's entries, or none this account can start, the mode decides, as on
 * the other systems (on Linux the group bits of a mode are the entries'
 * mask); the second is told to `warn`.
 */
function entriesLetNobodyIn(at: AccessEntryFile, warn: ((message: string, error: unknown) => void) | undefined): boolean {
  if (process.platform !== 'darwin' || withoutEntries(at)) return true;
  const entries = entriesOf(at);
  if (entries === 'not run') {
    warn?.(`The access entries of ${at.path} could not be read: no program that reads them can be started; its mode decides`, undefined);
    return true;
  }
  return entries === null || entries?.length === 0;
}

/**
 * The first folder, from the temporary folder up, in which an account other
 * than this one and root can rename entries (`othersCanRenameIn`), or
 * undefined. On macOS, where the program that reads the folders' entries
 * cannot be started by this account, their owners and modes decide, as
 * where there is no program, and that is told to `warn`. A read that the
 * program did not answer, twice, counts as such a folder, as in the local
 * save.
 */
function temporaryFolderOpenToOthers(
  fs: typeof import('fs'),
  temporary: string,
  warn: ((message: string, error: unknown) => void) | undefined
): string | undefined {
  if (process.platform !== 'darwin') return othersCanRenameIn(fs, temporary);
  // Owners and modes; on macOS no group is this account's alone, so this is the first half of the full rule.
  const byModes = othersCanRenameIn(fs, temporary, process.platform, false);
  if (byModes !== undefined) return byModes;
  const { dirname } = require('path') as typeof import('path');
  const chain: string[] = [];
  for (let at = temporary; ; at = dirname(at)) {
    chain.push(at);
    if (dirname(at) === at) break;
  }
  const changeable = readTwice(() => foldersOthersMayChange(chain));
  if (changeable === 'not run') {
    warn?.(`The access entries of ${temporary} and the folders above it could not be read: no program that reads them can be started; their owners and modes decide`, undefined);
    return undefined;
  }
  return changeable === undefined ? temporary : changeable[0];
}

/**
 * Write the copy in `folder`, a folder only this account may use, under a
 * name of its own. The folder must be a directory (a link refuses the save
 * when `linkRefuses`), its entries are taken off through a descriptor
 * before the copy is made in it, so the copy is made with none (a file gets
 * entries only from the folder it is made in), and the copy must have the
 * folder's owner. Both end up owner-only, read back from the system before
 * any byte of the image is written: a filesystem that keeps no modes reports
 * the wider mode again, and the folder then cannot take the copy.
 */
async function writeCopyInto(
  fs: typeof import('fs'),
  folder: string,
  name: string,
  bytes: Uint8Array,
  warn: ((message: string, error: unknown) => void) | undefined,
  linkRefuses?: boolean
): Promise<StorageCopy> {
  const inside = (leaf: string) => vsc.Uri.joinPath(vsc.Uri.file(folder), leaf).fsPath;
  const path = inside(`${name}.${process.pid}-${webCrypto.randomUUID()}.tmp`);
  const keptPath = inside(`${name}.db`);
  const notPrivate = (refuses?: boolean) => new (refuses ? StorageCopyFolderMismatch : Error)(
    `The folder for the database's copy is not a private folder: ${folder}`
  );
  const folderStats = fs.lstatSync(folder);
  if (!folderStats.isDirectory()) throw notPrivate(linkRefuses);
  if (process.platform === 'darwin') {
    // Not followed: a link at the name cannot be opened this way.
    const directory = fs.openSync(folder, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    try {
      if (!entriesLetNobodyIn({ fd: directory, path: folder }, warn)) throw notPrivate();
    } finally {
      fs.closeSync(directory);
    }
  }
  removeOldCopies(fs, folder, warn);
  let created = false;
  try {
    const handle = await fs.promises.open(path, 'wx', 0o600);
    created = true;
    try {
      const fileStats = await handle.stat();
      // The two owners are compared with each other: a filesystem that makes
      // owners up reports both the same way.
      if (fileStats.uid !== folderStats.uid) throw notPrivate();
      if ((fileStats.mode & 0o077) !== 0) await handle.chmod(0o600);
      if ((folderStats.mode & 0o077) !== 0) fs.chmodSync(folder, 0o700);
      if (process.platform === 'win32') {
        // Windows keeps no modes: the list the copy got from its folder decides.
        const readers = windowsFileReaders(path);
        if (readers === 'others') throw notPrivate();
        if (readers !== 'none') {
          warn?.(readers === 'unlisted'
            ? `The copy of the database is made on a volume that keeps no permissions: ${folder}`
            : `Who may read the copy of the database could not be read: ${folder}`, undefined);
        }
      } else if ((((await handle.stat()).mode | fs.lstatSync(folder).mode) & 0o077) !== 0) {
        throw notPrivate();
      }
      await handle.writeFile(bytes);
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (created) {
      try {
        fs.unlinkSync(path);
      } catch (cleanupError) {
        if (!isMissingWorkspaceFile(cleanupError)) {
          warn?.(`A partial copy of the database remains: ${path}`, cleanupError);
        }
      }
    }
    throw error;
  }
  return {
    keep: () => {
      try {
        fs.renameSync(path, keptPath);
        return keptPath;
      } catch (error) {
        warn?.(`The copy of the database stays as ${path}`, error);
        return path;
      }
    },
    remove: async () => {
      try {
        await fs.promises.unlink(path);
      } catch (error) {
        if (!isMissingWorkspaceFile(error)) warn?.(`A copy of the database remains: ${path}`, error);
      }
    }
  };
}

/**
 * This machine: removes from `folder` the copies of saves that never ended
 * (one stopped half way), once a day old, and the directories made for one
 * save alone in the temporary folder once they have nothing else in them.
 * Only this account's; never one a process that still runs made, this one
 * included (its number is in the name; a name without one goes by its age);
 * never a kept copy (`.db`). Only files of a copy's name are removed, and a
 * directory only once it is empty.
 */
function removeOldCopies(fs: typeof import('fs'), folder: string, warn?: (message: string, error: unknown) => void, inMade = false): void {
  let names: string[] = [];
  try {
    names = fs.readdirSync(folder);
  } catch {
    // Nothing there yet.
  }
  for (const name of names) {
    const at = vsc.Uri.joinPath(vsc.Uri.file(folder), name).fsPath;
    try {
      const made = /^[0-9a-f]{32}\.(?:(\d+)-)?[0-9a-f-]{36}\.tmp$/.exec(name) ?? /^sqlite-explorer-copy-(?:(\d+)-)?[A-Za-z0-9]{6}$/.exec(name);
      if (!made || runs(made[1])) continue;
      const found = fs.lstatSync(at);
      if (found.uid !== (process.geteuid?.() ?? found.uid) || Date.now() - found.mtimeMs <= 86_400_000) continue;
      if (found.isFile() && name.endsWith('.tmp')) fs.unlinkSync(at);
      else if (found.isDirectory() && !name.endsWith('.tmp') && !inMade) {
        removeOldCopies(fs, at, warn, true);
        removeEmptyFolder(fs, at);
      }
    } catch (error) {
      if (!isMissingWorkspaceFile(error)) warn?.(`A copy of an unfinished save remains: ${at}`, error);
    }
  }
}

/** Whether the process `pid` runs, this one included. */
function runs(pid: string | undefined): boolean {
  if (pid === undefined) return false;
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** A directory a save made for its copy alone, once the copy is gone; one that is not empty stays. */
function removeEmptyFolder(fs: typeof import('fs'), folder: string): void {
  try {
    fs.rmdirSync(folder);
  } catch {
    // Left as it is.
  }
}

/**
 * Write the copy of an existing destination on this machine, where only
 * this account can read it: in a folder of the extension's storage, or,
 * when that cannot take it (full, read-only, another owner, no modes), in a
 * folder named for this account in its temporary folder, which must be one
 * no other account can rename in. That folder is looked at as the storage's
 * is, and keeps one copy per destination as it does. A folder of that name
 * that cannot take it (another owner, a link) is passed over for a directory
 * made for this save alone, whose name is picked as it is made. Windows has
 * no account ids to name that folder by, and keeps no modes: the folder has
 * one name there, and a copy whose list (read from the copy) lets another
 * account read it is not kept in it. When none can take the copy the save
 * fails before the destination is touched.
 * Without Node's fs the answer is undefined and the caller makes the copy
 * beside the destination.
 */
async function writeLocalCopy(
  storage: vsc.Uri,
  target: vsc.Uri,
  bytes: Uint8Array,
  warn?: (message: string, error: unknown) => void
): Promise<StorageCopy | undefined> {
  const fs = getNodeFs();
  if (!fs) return undefined;
  const name = await copyName(target);
  const folder = vsc.Uri.joinPath(storage, STORAGE_COPY_FOLDER).fsPath;
  let refused: unknown;
  try {
    // A folder there already is taken as it is, and looked at below.
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    return await writeCopyInto(fs, folder, name, bytes, warn, true);
  } catch (error) {
    if (error instanceof StorageCopyFolderMismatch) throw error;
    refused = error;
  }
  let made: string | undefined;
  try {
    // The temporary folder, then the session's runtime folder (Linux): the
    // first in which no other account can rename and whose volume shows its
    // rights in its owners, modes and entries. Where neither is on such a
    // volume, the first by the rest of that rule, as before.
    const places: string[] = [];
    for (const place of [(require('os') as typeof import('os')).tmpdir(), process.platform === 'linux' ? process.env.XDG_RUNTIME_DIR : undefined]) {
      if (!place || !(require('path') as typeof import('path')).isAbsolute(place)) continue;
      try {
        places.push(fs.realpathSync.native(place));
      } catch {
        // Not there.
      }
    }
    let temporary: string | undefined;
    let open: string | undefined;
    let shown: string | undefined;
    for (const place of places) {
      // Windows: the temporary folder is the account's own, by its permissions.
      const others = process.platform === 'win32' ? undefined : temporaryFolderOpenToOthers(fs, place, warn);
      open ??= others;
      if (others !== undefined) continue;
      shown ??= place;
      let unseen: string | undefined;
      try {
        unseen = rightsNotShownIn(fs, place);
      } catch {
        // Not known, so not counted as shown.
        unseen = place;
      }
      if (unseen === undefined) {
        temporary = place;
        break;
      }
    }
    temporary ??= shown;
    if (temporary === undefined) throw new Error(open ?? 'The temporary folder is not there.');
    const inTemporary = (leaf: string) => vsc.Uri.joinPath(vsc.Uri.file(temporary), leaf).fsPath;
    const account = process.geteuid?.();
    // Windows has no account ids; its temporary folder is the account's own unless set otherwise, which the copy's list shows.
    const own = account === undefined
      ? (process.platform === 'win32' ? inTemporary('sqlite-explorer-copies') : undefined)
      : inTemporary(`sqlite-explorer-copies-${account}`);
    let copy: StorageCopy | undefined;
    if (own) {
      try {
        fs.mkdirSync(own, { recursive: true, mode: 0o700 });
        copy = await writeCopyInto(fs, own, name, bytes, warn);
      } catch (ownRefused) {
        warn?.(`The copy of the database is not made in ${own}`, ownRefused);
      }
    }
    if (!copy) {
      removeOldCopies(fs, temporary, warn);
      made = fs.mkdtempSync(inTemporary(`sqlite-explorer-copy-${process.pid}-`));
      copy = await writeCopyInto(fs, made, name, bytes, warn);
    }
    const kept = copy;
    warn?.(`The copy of the database is made in ${made ?? own}`, refused);
    return {
      keep: () => `${kept.keep()} in the temporary folder, which the system may clear`,
      remove: async () => {
        await kept.remove();
        if (made) removeEmptyFolder(fs, made);
      }
    };
  } catch (error) {
    if (made) removeEmptyFolder(fs, made);
    throw new Error(
      `No private copy of the database could be made in ${folder} (${(refused as Error)?.message}) `
      + 'or in the temporary folder; the database was not changed.',
      { cause: error }
    );
  }
}

// VS Code for the Web: the copies this session's saves made and still have,
// from the moment each is made: in flight, or named by a failed save.
const heldCopies = new Set<string>();

// Beside a copy that a failed save named, so that no session removes it.
const NAMED = '.named';

/**
 * VS Code for the Web: removes the copies of saves that never ended (a tab
 * closed while it saved), which nothing else would remove and each of which
 * holds a whole image. A copy's name carries the time it was made, because
 * the browser's storage forgets its files' times once it is opened again.
 * Only a copy made more than a day ago is removed, longer than any save
 * takes. Never removed: a copy this session holds, a copy with a file
 * beside it that says a failed save named it (written before the save's
 * rename, in the same storage, so every tab and every reload sees it), and
 * kept copies (`.db`): one per destination, each the only complete image
 * after its save failed. A note whose copy is gone is removed.
 */
async function removeUnfinishedCopies(folder: vsc.Uri, warn?: (message: string, error: unknown) => void): Promise<void> {
  try {
    const leaves = new Set((await vsc.workspace.fs.readDirectory(folder)).map(([leaf]) => leaf));
    for (const leaf of leaves) {
      const made = /^[0-9a-f]{32}\.(\d+)\..+\.tmp$/.exec(leaf)?.[1];
      const file = vsc.Uri.joinPath(folder, leaf);
      if (made
        ? Date.now() - Number(made) > 86_400_000 && !leaves.has(leaf + NAMED) && !heldCopies.has(file.toString())
        : leaf.endsWith(`.tmp${NAMED}`) && !leaves.has(leaf.slice(0, -NAMED.length))) {
        await vsc.workspace.fs.delete(file, { recursive: false, useTrash: false });
      }
    }
  } catch (error) {
    if (!isMissingWorkspaceFile(error)) warn?.(`Copies of unfinished saves remain in ${folder.toString()}`, error);
  }
}

/**
 * VS Code for the Web: the browser's storage is in no folder a file dialog
 * shows, so a notification opens the kept copy, from which Save As takes it
 * elsewhere. It opens with `editor`, named because its own name need not say
 * what it is (a copy left under its `.tmp` name). Not waited for: a
 * notification with an action settles only when it is closed.
 */
function offerKeptCopy(copy: vsc.Uri, target: vsc.Uri, editor: string, warn?: (message: string, error: unknown) => void): void {
  void Promise.resolve()
    .then(() => vsc.window.showWarningMessage(
      plainNotificationText(vsc.l10n.t("A complete copy of {0} was kept in the browser's storage.", target.path.split('/').pop() ?? '')),
      vsc.l10n.t('Open Copy')
    ))
    .then(choice => choice === vsc.l10n.t('Open Copy') && vsc.commands.executeCommand('vscode.openWith', copy, editor))
    .then(undefined, error => warn?.(`The kept copy could not be opened: ${copy.toString()}`, error));
}

/**
 * VS Code for the Web: write the copy of an existing destination in the
 * extension's storage when that storage is the browser's own
 * (`vscode-userdata`), never on the remote. Storage that refuses the copy
 * (its quota) answers undefined and the caller makes the copy beside the
 * destination. Copies of saves that never ended are removed first.
 */
async function writeBrowserCopy(
  storage: vsc.Uri,
  target: vsc.Uri,
  bytes: Uint8Array,
  editor: string,
  warn?: (message: string, error: unknown) => void
): Promise<StorageCopy | undefined> {
  const name = await copyName(target);
  const folder = vsc.Uri.joinPath(storage, STORAGE_COPY_FOLDER);
  const at = (leaf: string) => vsc.Uri.joinPath(folder, leaf);
  await removeUnfinishedCopies(folder, warn);
  const leaf = `${name}.${Date.now()}.${webCrypto.randomUUID()}.tmp`;
  const copy = at(leaf);
  const named = at(leaf + NAMED);
  // Held before it exists: a sweep in this session passes it over, whatever the clock says.
  heldCopies.add(copy.toString());
  const remove = async () => {
    try {
      await vsc.workspace.fs.delete(copy, { recursive: false, useTrash: false });
      heldCopies.delete(copy.toString());
    } catch (error) {
      if (!isMissingWorkspaceFile(error)) warn?.(`A copy of the database remains: ${copy.toString()}`, error);
    }
  };
  try {
    await vsc.workspace.fs.writeFile(copy, bytes);
  } catch (error) {
    await remove();
    warn?.(`The copy of the database could not be made in ${storage.toString()}; it is made beside the destination`, error);
    return undefined;
  }
  return {
    keep: async () => {
      let kept = at(`${name}.db`);
      try {
        // Before the rename, which can fail once it has removed the kept copy
        // before this one and leave this one as the only complete image.
        await vsc.workspace.fs.writeFile(named, new Uint8Array(0));
      } catch (error) {
        warn?.(`The note that keeps this copy could not be written: ${named.toString()}`, error);
      }
      try {
        await vsc.workspace.fs.rename(copy, kept, { overwrite: true });
        heldCopies.delete(copy.toString());
        await vsc.workspace.fs.delete(named, { recursive: false, useTrash: false }).then(undefined, () => {
          // A note without its copy: the next sweep removes it.
        });
      } catch (error) {
        warn?.(`The copy of the database stays as ${copy.toString()}`, error);
        kept = copy;
      }
      offerKeptCopy(kept, target, editor, warn);
      return kept.toString();
    },
    remove
  };
}

/**
 * Replace a workspace-provider resource only after a complete sibling copy
 * exists. workspace.fs has no atomic replace: VS Code's file service runs
 * rename(..., { overwrite: true }) as "delete the destination, then rename".
 * That removes the open document's file for a moment, leaves no copy at all
 * when the rename then fails and the sibling is cleaned up, and leaves VS
 * Code showing the editor as unsaved after a save that succeeded. So an
 * existing destination is written in place, and the sibling copy is removed
 * only after that write succeeded: when the write fails, the sibling holds
 * the complete image and the error names it. A destination that does not
 * exist yet is created by a rename that cannot overwrite.
 *
 * workspace.fs has no conditional write either, so compare both provider
 * metadata and content immediately before the write to catch
 * coarse-timestamp races, and look at the destination again right after it
 * (assertDestinationStillFile): one that is a link by then, or is gone, fails
 * the save, which keeps the complete copy and names it.
 *
 * Given the extension's storage, the copy of an existing destination is
 * written where only this account can read it (writeLocalCopy, or
 * writeBrowserCopy in VS Code for the Web) and the sibling is written with
 * zeros of the image's length, in the same place in the steps. A destination
 * write that fails and leaves the destination as it was then removes the copy
 * and passes the provider's error on; otherwise a failed write keeps the copy,
 * one per destination, and the error names it.
 *
 * @param warn - Told when a copy remains after a save that succeeded, or is
 *   made or kept somewhere other than intended
 * @param storage - The extension's storage (globalStorageUri)
 * @param editor - The editor that opens a kept copy: an export is no database
 */
export async function replaceWorkspaceFile(
  target: vsc.Uri,
  bytes: Uint8Array,
  expectedGeneration: WorkspaceFileGeneration,
  signal?: AbortSignal,
  warn?: (message: string, error: unknown) => void,
  storage?: vsc.Uri,
  editor = `${ExtensionId}.option`
): Promise<void> {
  signal?.throwIfAborted();
  const temporary = siblingTemporaryUri(target);
  let copy: StorageCopy | undefined;
  let temporaryMayExist = false;
  let destinationMayBeIncomplete = false;
  let failure = 'The database could not be written to its destination, which may now be incomplete.';
  let written = false;
  try {
    // A provider may create or truncate the resource before rejecting writeFile.
    temporaryMayExist = true;
    // In the browser only storage that is the browser's own takes the copy.
    if (storage && expectedGeneration.exists && (!import.meta.env?.VSCODE_BROWSER_EXT || storage.scheme === 'vscode-userdata')) {
      // Zeros of the image's length: the destination's folder and provider
      // answer this write as they would the image's, room included.
      await vsc.workspace.fs.writeFile(temporary, new Uint8Array(bytes.byteLength));
      signal?.throwIfAborted();
      copy = await (import.meta.env?.VSCODE_BROWSER_EXT
        ? writeBrowserCopy(storage, target, bytes, editor, warn)
        : writeLocalCopy(storage, target, bytes, warn));
    }
    if (!copy) await vsc.workspace.fs.writeFile(temporary, bytes);
    signal?.throwIfAborted();
    await assertWorkspaceFileGenerationUnchanged(target, expectedGeneration);
    signal?.throwIfAborted();
    if (!expectedGeneration.exists) {
      await vsc.workspace.fs.rename(temporary, target, { overwrite: false });
      temporaryMayExist = false;
      return;
    }
    destinationMayBeIncomplete = true;
    await vsc.workspace.fs.writeFile(target, bytes);
    written = true;
    await assertDestinationStillFile(target, warn);
    destinationMayBeIncomplete = false;
  } catch (error) {
    if (written) failure = 'The destination changed while the database was written to it and may not hold it.';
    if (destinationMayBeIncomplete && !copy) {
      throw new Error(
        `${failure} A complete copy was kept as ${temporary.toString()}`,
        { cause: error }
      );
    }
    if (copy && destinationMayBeIncomplete && (written || !(await workspaceFileGenerationUnchanged(target, expectedGeneration)))) {
      try {
        await vsc.workspace.fs.delete(temporary, { recursive: false, useTrash: false });
      } catch (cleanupError) {
        if (!isMissingWorkspaceFile(cleanupError)) {
          warn?.(`The zero-filled temporary file remains: ${temporary.toString()}`, cleanupError);
        }
      }
      // On this machine kept in the same step as the error is made, so the
      // copy under that name holds the image of the last such error.
      const kept = copy.keep();
      throw new Error(
        `${failure} A complete copy was kept as ${import.meta.env?.VSCODE_BROWSER_EXT ? await kept : kept}`,
        { cause: error }
      );
    }
    // Before the sibling's cleanup, which can fail the save.
    if (copy) await copy.remove();
    if (temporaryMayExist) {
      try {
        await vsc.workspace.fs.delete(temporary, { recursive: false, useTrash: false });
      } catch (cleanupError) {
        if (!isMissingWorkspaceFile(cleanupError)) {
          throw new AggregateError(
            [error, cleanupError],
            `Database save failed and temporary cleanup also failed: ${temporary.toString()}`
          );
        }
      }
    }
    throw error;
  }
  if (copy) await copy.remove();
  try {
    await vsc.workspace.fs.delete(temporary, { recursive: false, useTrash: false });
  } catch (cleanupError) {
    if (!isMissingWorkspaceFile(cleanupError)) {
      warn?.(`Database saved, but its temporary copy remains: ${temporary.toString()}`, cleanupError);
    }
  }
}
