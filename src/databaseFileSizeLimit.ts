import * as vsc from 'vscode';

/** A configured refusal, distinct from corrupt files and failed database opens. */
export class DatabaseFileSizeLimitError extends Error {
  constructor(
    readonly byteLength: number,
    readonly maximumBytes: number,
    options?: ErrorOptions
  ) {
    super(
      `File size (${(byteLength / (1024 * 1024)).toFixed(2)} MB) exceeds the maximum allowed size (${(maximumBytes / (1024 * 1024)).toFixed(2)} MB). Configure 'sqliteExplorer.maxFileSize' to increase the limit.`,
      options
    );
    this.name = 'DatabaseFileSizeLimitError';
  }
}

/**
 * VS Code's own disk provider serves these schemes. It gives every file and
 * folder its type, so an entry typed as neither is something else (a pipe, a
 * socket, a device), and a link typed as neither leads to such an entry or to
 * nothing; a missing target fails the read anyway.
 */
function typedByDiskProvider(uri: vsc.Uri): boolean {
  return uri.scheme === 'file' || uri.scheme === 'vscode-remote';
}

/**
 * Refuse, before reading it, a resource whose stat says it is not a file and
 * whose provider is known to type its files: a link to something other than a
 * file or a folder, and on VS Code's own disk provider any entry it does not
 * type as a file or a folder. Other providers may give a size to a link whose
 * target is gone, so there only an empty one is refused.
 */
export function assertNotLinkToSpecialFile(uri: vsc.Uri, stat: vsc.FileStat): void {
  if (
    (stat.type & vsc.FileType.SymbolicLink) !== 0
    && (stat.type & (vsc.FileType.File | vsc.FileType.Directory)) === 0
    && (stat.size === 0 || typedByDiskProvider(uri))
  ) {
    throw new Error(`Cannot read ${uri.toString()}: it is a link that does not lead to a file`);
  }
  if (typedByDiskProvider(uri) && stat.type === vsc.FileType.Unknown) {
    throw new Error(`Cannot read ${uri.toString()}: it is not a file`);
  }
}

/**
 * Check a resource before workspace.fs reads it, which it does to the end.
 * Beyond assertNotLinkToSpecialFile: on other providers' schemes an entry
 * typed as neither a file nor a folder is not read, nor one whose stat gives
 * no type. A provider that follows links, as the API asks, types that way a
 * pipe, a device, a socket, a link to one of them and a link whose target is
 * gone (each reports size 0); a save to such an entry is refused as well
 * (atomicWorkspaceWrite.ts). `purpose` ends the message.
 */
export function checkBeforeReading(uri: vsc.Uri, stat: vsc.FileStat, purpose: string): void {
  assertNotLinkToSpecialFile(uri, stat);
  if (
    typedByDiskProvider(uri)
    || (typeof stat.type === 'number' && (stat.type & (vsc.FileType.File | vsc.FileType.Directory)) !== 0)
  ) {
    return;
  }
  throw new Error(`'${uri.path.slice(uri.path.lastIndexOf('/') + 1)}' is not a file, so it cannot be ${purpose}.`);
}
