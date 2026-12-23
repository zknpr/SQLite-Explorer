import * as vsc from 'vscode';

import { crypto as webCrypto } from './platform/cryptoShim';

/**
 * The files SQLite keeps beside a database (its rollback journal and its
 * write-ahead log), looked at through the workspace's file system.
 */

/**
 * The URI of the file beside the database at `uri` whose name ends in
 * `suffix`. Git's file system (`git:`) reads the path in its URI's query,
 * which is JSON, and not the URI's own: that path gets the suffix too.
 */
export function besideUri(uri: vsc.Uri, suffix: string): vsc.Uri {
  const path = uri.path + suffix;
  try {
    const query = JSON.parse(uri.query);
    if (typeof query?.path === 'string') return uri.with({ path, query: JSON.stringify({ ...query, path: query.path + suffix }) });
  } catch {
    // Not JSON: the URI's own path names the file.
  }
  return uri.with({ path });
}

/**
 * Whether the file system of `uri`, which answered `found` for a name beside
 * it, answers the same for a name that no file has. It then finds a file by
 * something other than its path, as VS Code's Local History does by the URI's
 * query, and `found` is no file beside this one. The name is a random one, so
 * no file can be put there. Only what holds something is asked about, so that
 * an open with nothing beside the database pays for no look more.
 */
export async function foundUnderAnyName(uri: vsc.Uri, found: vsc.FileStat): Promise<boolean> {
  if (uri.scheme === 'file' || found.size === 0) return false;
  try {
    const other = await vsc.workspace.fs.stat(besideUri(uri, `-${webCrypto.randomUUID()}`));
    return other.type === found.type && other.size === found.size;
  } catch {
    // No answer for that name: the one for `found` is about its own.
    return false;
  }
}
