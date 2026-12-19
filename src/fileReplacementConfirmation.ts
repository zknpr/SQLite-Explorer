import * as vsc from 'vscode';
import { DocumentRegistry } from './documentRegistry';
import { givesModesAsMade, hasOnlyItsMode, holdFolder, isOwnGroup, onSystemKindOfVolume, othersMayChange, type HeldFolder } from './folderAccess';
import { plainNotificationText } from './notificationText';

/** What a path leads to, as `device:file number`. */
export function identityOf(fsPath: string): string {
  if (import.meta.env?.VSCODE_BROWSER_EXT) throw new Error('Local files require VS Code Desktop');
  const stats = (require('node:fs') as typeof import('node:fs')).statSync(fsPath, { bigint: true });
  return `${stats.dev}:${stats.ino}`;
}

/**
 * Where an open database was read from: file, the file its engine read
 * (DatabaseInitResult.file), and folder, the folder that held that file
 * under the document's name when the open was done.
 */
export interface DatabaseReadLocation {
  readonly file: string;
  readonly folder?: string;
}

/** Tests turn the hold off to reach the lookups by path, as where a folder cannot be held. */
export const readLocationHold = { enabled: true };

/**
 * The folder of `uri`, held by its identity (`holdFolder`) before an engine
 * reads the file, so that `databaseReadLocation` looks for the file in that
 * folder, wherever it is by then. Undefined where it cannot be held.
 */
export function folderBeforeRead(uri: vsc.Uri): HeldFolder | undefined {
  if (import.meta.env?.VSCODE_BROWSER_EXT || uri.scheme !== 'file' || !readLocationHold.enabled) return undefined;
  const fs = require('node:fs') as typeof import('node:fs');
  const path = require('node:path') as typeof import('node:path');
  try {
    const folderPath = fs.realpathSync.native(path.dirname(uri.fsPath));
    const folder = fs.lstatSync(folderPath, { bigint: true });
    return folder.isDirectory() ? holdFolder(fs, folderPath, `${folder.dev}:${folder.ino}`) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Where the engine opened the file by its name inside a folder it holds
 * (`within`, a native worker's), that folder is recorded. Otherwise, where
 * the folder was held before the read (`before`, from
 * `folderBeforeRead`) and has the document's name leading to the file the
 * engine read, that folder is recorded, wherever its path leads by then:
 * looked up through its identity, no other folder at its path is
 * taken for it. Otherwise the folder path is resolved once. The folder is
 * then looked up there before and after the document's name, without
 * following a link at the end of the path, and kept only when both lookups
 * found the same folder, neither found a link, and the name led to the file
 * the engine read. A name that is itself a link is followed, and must be the
 * same entry before and after. The lookups are synchronous, one right after
 * another. Otherwise the folder is left out and the check below holds the
 * document to its file instead.
 */
export function databaseReadLocation(uri: vsc.Uri, file: string | undefined, before?: HeldFolder, within?: string): DatabaseReadLocation | undefined {
  if (import.meta.env?.VSCODE_BROWSER_EXT || file === undefined || uri.scheme !== 'file') return undefined;
  if (within !== undefined) return { file, folder: within };
  const fs = require('node:fs') as typeof import('node:fs');
  const path = require('node:path') as typeof import('node:path');
  const entry = (at: string) => {
    const stats = fs.lstatSync(at, { bigint: true });
    return { link: stats.isSymbolicLink(), id: `${stats.dev}:${stats.ino}` };
  };
  const leadsToFile = (name: string) => {
    const held = entry(name);
    return held.link ? identityOf(name) === file && entry(name).id === held.id : held.id === file;
  };
  try {
    const inside = before?.inside(path.basename(uri.fsPath));
    if (inside !== undefined && leadsToFile(inside)) return { file, folder: before!.identity };
  } catch {
    // Not there: looked up by its path below.
  }
  try {
    const folderPath = fs.realpathSync.native(path.dirname(uri.fsPath));
    const name = path.join(folderPath, path.basename(uri.fsPath));
    const folder = entry(folderPath);
    if (folder.link) return { file };
    if (leadsToFile(name) && entry(folderPath).id === folder.id) return { file, folder: folder.id };
  } catch {
    // Not found where it was read: the stricter rule applies (see above).
  }
  return { file };
}

/**
 * Refuses a write into folderPath, the folder a name chosen in chosenFolder
 * was resolved to, when it is not the folder an open database was read from,
 * that database's folder path is spelled as chosenFolder or now leads to
 * chosenFolder or folderPath, and other accounts may change folderPath
 * (`othersMayChange`). Folders are compared by device and file
 * number. A database whose folder was not found holding its file is held to
 * the file instead: folderPath must hold the file its engine read under its
 * name. Returns folderPath's identity.
 */
export function assertDatabaseFolderUnchanged(chosenFolder: string, folderPath: string): string {
  if (import.meta.env?.VSCODE_BROWSER_EXT) throw new Error('Local files require VS Code Desktop');
  const path = require('node:path') as typeof import('node:path');
  const refused = () => new Error(vsc.l10n.t(
    'This folder leads to another folder than when the database was opened from it. Choose another destination.'
  ));
  const destination = identityOf(folderPath);
  const chosen = lookUp(chosenFolder);
  for (const document of DocumentRegistry.values()) {
    const opened = document.openedFrom;
    if (opened === undefined) continue;
    const own = path.dirname(document.uri.fsPath);
    const now = own === chosenFolder ? undefined : lookUp(own);
    if (own !== chosenFolder && (now === undefined || (now !== chosen && now !== destination))) continue;
    if (opened.folder !== undefined
      ? opened.folder === destination
      : lookUp(path.join(folderPath, path.basename(document.uri.fsPath))) === opened.file) continue;
    if (othersMayChange(require('node:fs'), folderPath, process.platform, undefined, opened.folder)
      && !takesItsPlace(folderPath, destination, document.openedFolderLooks)) throw refused();
  }
  return destination;
}

/** A folder's identity, mode and group, from one look. */
export interface FolderLooks {
  readonly id: string;
  readonly mode: bigint;
  readonly gid: bigint;
}

/** `FolderLooks` of what `fsPath` leads to, or undefined. */
export function looksOf(fsPath: string): FolderLooks | undefined {
  try {
    const { dev, ino, mode, gid } = (require('node:fs') as typeof import('node:fs')).statSync(fsPath, { bigint: true });
    return { id: `${dev}:${ino}`, mode, gid };
  } catch {
    return undefined;
  }
}

/**
 * Whether the folder `identity`, now at folderPath, may receive a file in
 * place of the folder that was at its path (`was`): it lets no account do
 * more in it than that one did. It is this account's own or root's, its mode
 * gives its group and everyone else no right that one's did not, a group its
 * mode lets in is that one's group or this account's own (`isOwnGroup`), and
 * it has no access entries its mode does not show that let others in: on
 * macOS none that lets an account change it, on Linux none where its group
 * bits let anyone in (`hasOnlyItsMode`). It must be on the volume of that
 * folder, and that volume must be one whose owners and modes the system
 * keeps itself (as `othersMayChange` reads them). It is looked at by its identity
 * (`/.vol` on macOS, a descriptor on Linux), so every answer is about that
 * folder. The folders above it are not judged: a file is made there only in
 * the folder of that identity (`assertMadeInFolder`, the writers' check of a
 * Save As destination's folder). Never on Windows, nor without `was`.
 */
export function takesItsPlace(folderPath: string, identity: string, was: FolderLooks | undefined): boolean {
  const platform = process.platform;
  if (was === undefined || (platform !== 'darwin' && platform !== 'linux')) return false;
  const fs = require('node:fs') as typeof import('node:fs');
  let descriptor: number | undefined;
  try {
    let reach: string;
    if (platform === 'darwin') {
      const [dev, ino] = identity.split(':');
      reach = `/.vol/${dev}/${ino}`;
    } else {
      // O_PATH: also a folder this account may enter and not list. Named
      // through this process, so that a program asked about its entries
      // reaches the same folder.
      descriptor = fs.openSync(folderPath, 0o10000000 | fs.constants.O_DIRECTORY);
      reach = `/proc/${process.pid}/fd/${descriptor}`;
    }
    const me = BigInt(process.geteuid!());
    const now = fs.statSync(reach, { bigint: true });
    if (`${now.dev}:${now.ino}` !== identity || (now.uid !== me && now.uid !== 0n)) return false;
    // On the volume of the folder it replaces.
    if (String(now.dev) !== was.id.split(':')[0]) return false;
    // Its owner and mode say who may change it only on a volume of the
    // system's own kind (macOS) or of the kernel's own local ones (Linux), as
    // othersMayChange reads them; elsewhere a server or a program keeps them.
    if (!(platform === 'darwin' ? onSystemKindOfVolume(fs, reach) : givesModesAsMade(fs, reach))) return false;
    if ((now.mode & 0o077n & ~was.mode) !== 0n) return false;
    const groupIn = (now.mode & 0o070n) !== 0n;
    if (groupIn && now.gid !== was.gid && !isOwnGroup(fs, now.gid, me, platform)) return false;
    return (platform === 'linux' && !groupIn) || hasOnlyItsMode(reach);
  } catch {
    return false;
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
  }
}

/** The identity of what a path leads to, or undefined when it cannot be looked up. */
export function lookUp(fsPath: string): string | undefined {
  try { return identityOf(fsPath); } catch { return undefined; }
}

/**
 * Refuses when the folder fsPath is in no longer is the folder whose
 * identity is folder, or, given the descriptor of the file just made at
 * fsPath, when that file is not found under its name there. The folder is
 * looked up before and after the name.
 */
export function assertMadeInFolder(fsPath: string, folder: string, descriptor?: number): void {
  if (import.meta.env?.VSCODE_BROWSER_EXT) throw new Error('Local files require VS Code Desktop');
  const fs = require('node:fs') as typeof import('node:fs');
  const folderPath = (require('node:path') as typeof import('node:path')).dirname(fsPath);
  const found = (): boolean => {
    if (descriptor === undefined) return true;
    const made = fs.fstatSync(descriptor, { bigint: true });
    const entry = fs.lstatSync(fsPath, { bigint: true, throwIfNoEntry: false });
    return entry !== undefined && entry.dev === made.dev && entry.ino === made.ino;
  };
  let kept: boolean;
  try {
    kept = identityOf(folderPath) === folder && found() && identityOf(folderPath) === folder;
  } catch (error) {
    throw new Error('Export destination changed during the export; retry', { cause: error });
  }
  if (!kept) throw new Error('Export destination changed during the export; retry');
}

/**
 * The file a write to chosenPath replaces, when that is not the chosen name's
 * own file. resolvedPath is chosenPath resolved, the path the write replaces;
 * it is returned when the chosen name is a symbolic link, resolves outside
 * its own folder, or resolved to another name than its own that it no longer
 * resolves to, so the replacement prompt can name it. Another spelling of the
 * same name (case, 8.3) resolves to that name again; another name for the
 * same file (a hard link) does not, and the write would replace that name.
 */
export async function replacedFileElsewhere(
  fs: typeof import('node:fs').promises,
  chosenPath: string,
  resolvedPath: string
): Promise<string | undefined> {
  if (import.meta.env?.VSCODE_BROWSER_EXT) throw new Error('Local files require VS Code Desktop');
  const path = require('node:path') as typeof import('node:path');
  const entry = await fs.lstat(chosenPath);
  const folder = await fs.realpath(path.dirname(chosenPath));
  if (entry.isSymbolicLink() || path.join(folder, path.basename(resolvedPath)) !== resolvedPath) return resolvedPath;
  if (path.basename(resolvedPath) === path.basename(chosenPath)) return undefined;
  const again = await fs.realpath(chosenPath).catch(() => undefined);
  return again === resolvedPath ? undefined : resolvedPath;
}

/**
 * Native save dialogs do not consistently confirm replacement on every host.
 * replacedPath is the file the write replaces when it is not the chosen one
 * (replacedFileElsewhere); the prompt names it as well. changed: the
 * destination changed after an earlier answer, which the prompt says; it is
 * asked about also where no file is there now, to be saved to.
 */
export async function confirmFileReplacement(uri: vsc.Uri, exists?: boolean, replacedPath?: string, changed?: boolean): Promise<boolean> {
  if (exists === undefined) {
    try {
      await vsc.workspace.fs.stat(uri);
      exists = true;
    } catch (error) {
      const code = (error as { code?: unknown } | undefined)?.code;
      if (code !== 'ENOENT' && code !== 'FileNotFound') throw error;
      exists = false;
    }
  }
  if (!exists && !changed) return true;
  const replace = exists ? vsc.l10n.t('Replace') : vsc.l10n.t('Save');
  const chosen = uri.fsPath || uri.toString();
  const selected = await vsc.window.showWarningMessage(
    changed ? vsc.l10n.t('The destination changed after it was confirmed.') : vsc.l10n.t('Replace the existing file?'),
    {
      modal: true,
      detail: plainNotificationText(replacedPath === undefined
        ? chosen
        : `${vsc.l10n.t('The chosen name leads to another file, which will be replaced:')}\n${replacedPath}\n\n`
          + `${vsc.l10n.t('Chosen name:')} ${chosen}`)
    },
    replace
  );
  return selected === replace;
}
