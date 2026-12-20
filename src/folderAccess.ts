/**
 * Whether another account can rename what is in a folder: by the folder's
 * owner and mode, and by what the system's files and programs say about its
 * group and its access-control entries. A save chooses its route by the
 * answer (`atomicDatabaseWrite.ts`).
 */
import path from 'path';
import { crypto } from './platform/cryptoShim';

import { TARGET_CHANGED } from './fileReplacementMetadata';
import { folderHasOnlyItsMode, foldersOthersMayChange, othersMayWriteFile, volumeKinds } from './posixAccessEntries';
import { windowsCurrentFolderPath } from './windowsFolderAccess';

type NodeFs = typeof import('node:fs');

function errorCode(error: unknown): string | undefined {
  return (error as { code?: string } | undefined)?.code;
}

/**
 * Whether `/etc/nsswitch.conf` names only sources of accounts and groups
 * that the local files answer for: the files themselves (`files`, `compat`)
 * and systemd's own, which hand out ids of their own and none of an account
 * in the files. Any other source (`sss`, `ldap`, `nis`, `winbind`, a second
 * set of files) can put another account into a group these files show as
 * one account's alone. Where `/etc` has no such file, some systems read the
 * one their vendor puts in `/usr/etc`; with neither, the C library reads the
 * files only.
 */
function accountsComeFromFilesOnly(fs: Pick<NodeFs, 'readFileSync'>): boolean {
  let text: string | undefined;
  for (const file of ['/etc/nsswitch.conf', '/usr/etc/nsswitch.conf']) {
    try {
      text = fs.readFileSync(file, 'utf8');
      break;
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') return false;
    }
  }
  if (text === undefined) return true;
  for (const line of text.split('\n')) {
    // As the C library reads a line: the database's name runs to a blank or a
    // colon, and the blanks and colons after it are passed over.
    const [, database, sources] = /^\s*([^\s:]+)[\s:]+([\s\S]*)$/.exec(line.split('#')[0]) ?? [];
    // `initgroups` names where an account's further groups come from, when it is there.
    if (sources === undefined || !['passwd', 'group', 'initgroups'].includes(database)) continue;
    // What follows a source in brackets says what to do with its answer, and names no source.
    const named = sources.replace(/\[[^\]]*\]/g, ' ').split(/\s+/).filter(source => source !== '');
    if (named.some(source => !['files', 'compat', 'systemd', 'mymachines'].includes(source))) return false;
  }
  return true;
}

// systemd's user database puts an account in a group with a record named
// `<account>:<group>.membership` in one of these folders, which `/etc/group`
// does not list. Where any folder holds one, these files cannot tell who is
// in a group. A folder that is not there adds no one; one that cannot be
// read might.
const USER_DATABASE_FOLDERS = ['/etc/userdb', '/run/userdb', '/run/host/userdb', '/usr/local/lib/userdb', '/usr/lib/userdb'];
function userDatabaseAddsMembers(fs: Pick<NodeFs, 'readdirSync'>): boolean {
  return USER_DATABASE_FOLDERS.some(folder => {
    try {
      return fs.readdirSync(folder).some(name => name.endsWith('.membership'));
    } catch (error) {
      return !['ENOENT', 'ENOTDIR'].includes(errorCode(error) ?? '');
    }
  });
}

// A number as the C library reads one in these files: blanks may come
// before it, and nothing but the field's end after it.
const id = (text: string | undefined): bigint | undefined => (text !== undefined && /^\s*\+?\d+$/.test(text) ? BigInt(text.trim()) : undefined);

/**
 * The lines of `/etc/passwd` and of `/etc/group`, or undefined where those
 * files do not say everything about accounts and groups: a line that brings
 * in another source (NIS), a directory service the system asks as well, or a
 * record of systemd's user database that adds an account to a group.
 */
function accountFiles(fs: Pick<NodeFs, 'readFileSync' | 'readdirSync'>): [string[][], string[][]] | undefined {
  // Blanks before a line are passed over, and a line that then begins with
  // `#` is a comment.
  const entries = (file: string): string[][] => fs.readFileSync(file, 'utf8').split('\n')
    .map(line => line.trimStart()).filter(line => line !== '' && !line.startsWith('#')).map(line => line.split(':'));
  const accounts = entries('/etc/passwd');
  const groups = entries('/etc/group');
  if ([...accounts, ...groups].some(([name]) => name.startsWith('+') || name.startsWith('-')) || !accountsComeFromFilesOnly(fs) || userDatabaseAddsMembers(fs)) return undefined;
  // The C library passes over a line whose ids it cannot read.
  return [accounts.filter(([, , uid, gid]) => id(uid) !== undefined && id(gid) !== undefined), groups.filter(([, , gid]) => id(gid) !== undefined)];
}

/**
 * Whether the account with the id `uid` is in the group `gid` by the same
 * files (Linux): as its primary group, or listed as a member. Undefined
 * where they cannot tell: an account or a group they do not list, a source
 * of accounts they do not cover, or names of the id of which some are in the
 * group and some are not (a process has the groups of the name it started
 * under).
 */
export function inGroup(fs: Pick<NodeFs, 'readFileSync' | 'readdirSync'>, uid: string, gid: bigint | undefined): boolean | undefined {
  try {
    const [accounts, groups] = accountFiles(fs) ?? [];
    const account = accounts?.filter(([, , each]) => id(each) === id(uid));
    const group = groups?.filter(([, , each]) => id(each) === gid);
    if (!account?.length || !group?.length || id(uid) === undefined) return undefined;
    const each = account.map(([name, , , primary]) => id(primary) === gid || group.some(([, , , members]) => (members ?? '').split(',').some(member => member.trim() === name)));
    return each.every(Boolean) ? true : each.some(Boolean) ? undefined : false;
  } catch {
    return undefined;
  }
}

/**
 * Whether the account `uid` is in the group `gid`, as the system answers:
 * on macOS `dsmemberutil`, which follows nested groups, as
 * mbr_check_membership does; on Linux the account files (`inGroup`) and,
 * where they cannot tell, `id -G`, the groups getgrouplist gives. An account
 * the system answers it does not know is in no group. Undefined where there
 * is no answer: a program that failed, was not started or did not end in
 * time (`systemAnswer`), or, on macOS, a group it could not find, which
 * the system named a moment before. Tests replace `has` and `hasNamed`.
 */
export const groupMembership = {
  has(uid: number, gid: number, platform: string = process.platform): boolean | undefined {
    const fs = require('fs') as typeof import('fs');
    if (platform === 'darwin') return memberOnMac(uid, ['-g', String(gid)]);
    if (platform !== 'linux') return false;
    const byFiles = inGroup(fs, String(uid), BigInt(gid));
    if (byFiles !== undefined) return byFiles;
    const program = ['/usr/bin/id', '/bin/id'].find(at => fs.existsSync(at));
    if (program === undefined) return undefined;
    // Exit 0 is an answer only where it printed group numbers.
    const said = systemAnswer(program, ['-G', '--', String(uid)], /no such user/, /^\s*\d+(\s+\d+)*\s*$/);
    return said === undefined ? undefined : said === null ? false : said.trim().split(/\s+/).includes(String(gid));
  },
  /** macOS: the same, for a group by its name, as an entry of a list names it. */
  hasNamed(uid: number, group: string): boolean | undefined {
    return memberOnMac(uid, ['-G', group]);
  },
  /** macOS: the id of the group an entry of a list names, as the membership API looks it up; undefined where nothing answers. */
  gidNamed(group: string): number | undefined {
    const said = systemAnswer('/usr/bin/dsmemberutil', ['getid', '-G', group], undefined, /^gid: \d+\n?$/);
    return typeof said === 'string' ? Number(/\d+/.exec(said)![0]) : undefined;
  }
};

function memberOnMac(uid: number, group: string[]): boolean | undefined {
  const said = systemAnswer('/usr/bin/dsmemberutil', ['checkmembership', '-u', String(uid), ...group], undefined, /^user is (not )?a member of the group\n?$/)?.trim();
  return said === 'user is a member of the group' ? true : said === 'user is not a member of the group' ? false : undefined;
}

/**
 * What a system program prints where it ends well, with words that `answers`
 * matches where it is given, or null where it fails saying what `unknown`
 * matches (an account the system does not know). A program that fails
 * otherwise, ends well with words that are no answer, or that the system did
 * not start, is asked again, three times in all, a moment apart: on a busy
 * system a start or a lookup fails now and then and succeeds when made
 * again. One that did not end in time is not. Undefined where none answered.
 */
function systemAnswer(program: string, args: string[], unknown?: RegExp, answers?: RegExp): string | null | undefined {
  // Required here, not imported: this module is also bundled for VS Code Web.
  const { spawnSync } = require('child_process') as typeof import('child_process');
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ANSWER_RETRY_MS[attempt - 1]);
    const result = spawnSync(program, args, {
      stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout: 5_000, env: { LC_ALL: 'C', PATH: '/usr/bin:/bin' }
    });
    if (!result.error && result.status === 0) {
      if (answers === undefined || answers.test(result.stdout)) return result.stdout;
      continue;
    }
    if (!result.error && unknown?.test(`${result.stdout}\n${result.stderr}`)) return null;
    if ((result.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT') return undefined;
  }
  return undefined;
}

/** The pauses before a system program is asked again (`systemAnswer`), in milliseconds. */
export const ANSWER_RETRY_MS = [25, 100];

/**
 * Whether the group `gid` is this account's alone, by the system's own files
 * (Linux): it has the account's id, as the group made for each account does,
 * `/etc/passwd` has no other account with it as primary group, and
 * `/etc/group` lists no other member. Where new folders are group-writable
 * by default (umask 002), that group is why. A group those files do not
 * show, such as one from a directory service, is not known to be anyone's
 * alone, and neither is the group of an account they do not list. A save
 * gives a new file that cannot have its old file's group such a group
 * (`posixAccessEntries.ts`).
 */
export function isOwnGroup(fs: Pick<NodeFs, 'readFileSync' | 'readdirSync'>, gid: bigint, me: bigint, platform: string): boolean {
  if (platform !== 'linux' || gid !== me) return false;
  try {
    const files = accountFiles(fs);
    if (!files) return false;
    const [accounts, groups] = files;
    const mine = new Set<string>();
    for (const [name, , uid, primary] of accounts) {
      if (id(uid) === me) mine.add(name);
      else if (id(primary) === gid) return false;
    }
    let listed = false;
    for (const [, , group, members] of groups) {
      if (id(group) !== gid) continue;
      listed = true;
      if ((members ?? '').split(',').some(member => member.trim() !== '' && !mine.has(member.trim()))) return false;
    }
    // An account these files do not list comes from somewhere they say nothing about.
    return listed && mine.size > 0;
  } catch {
    return false;
  }
}

/**
 * Linux statfs magic numbers (linux/magic.h) of the kernel's own local
 * filesystems, which give a new directory the mode it is made with, less the
 * umask or a default ACL's mask, and never more.
 */
const MODES_AS_MADE = new Set<bigint>([
  0xEF53n,     // ext2, ext3, ext4
  0x58465342n, // xfs
  0x9123683En, // btrfs
  0xF2F52010n, // f2fs
  0x01021994n, // tmpfs
  0x794C7630n, // overlayfs
]);

/**
 * `read`, an answer about the filesystem `folder`'s path leads to. Where a
 * device is given (`dev`: of the folder a save resolved and goes by), only
 * while that path leads to a folder on it, before and after; otherwise the
 * save's target changed.
 */
function ofFolderOn<T>(fs: NodeFs, folder: string, dev: bigint | undefined, read: () => T): T {
  if (dev === undefined) return read();
  const on = (): boolean => {
    try {
      return fs.statSync(folder, { bigint: true }).dev === dev;
    } catch {
      return false;
    }
  };
  if (!on()) throw new Error(TARGET_CHANGED);
  const answer = read();
  if (!on()) throw new Error(TARGET_CHANGED);
  return answer;
}

/**
 * Linux: whether `directory`, a path that can lead through a descriptor
 * (/proc/self/fd/N), is on one of those filesystems. False where that cannot
 * be read. With `dev`, as `ofFolderOn`.
 */
export function givesModesAsMade(fs: NodeFs, directory: string, dev?: bigint): boolean {
  return ofFolderOn(fs, directory, dev, () => {
    try {
      return MODES_AS_MADE.has(BigInt(fs.statfsSync(directory).type));
    } catch {
      return false;
    }
  });
}

/**
 * macOS: whether `folder` is on a volume of the system volume's own kind,
 * where a new directory takes from its folder what the system's rules give
 * it. False where that cannot be read. With `dev`, as `ofFolderOn`.
 */
export function onSystemKindOfVolume(fs: NodeFs, folder: string, dev?: bigint): boolean {
  return ofFolderOn(fs, folder, dev, () => {
    try {
      return fs.statfsSync(folder).type === fs.statfsSync('/').type;
    } catch {
      return false;
    }
  });
}

/**
 * Whether the filesystem that holds `folder` (device `dev`) gives a directory
 * made in it the folder's group, whoever makes it: the volumes of macOS's own
 * kind, and Linux mounts with `grpid` or `bsdgroups` (named in
 * /proc/self/mountinfo for that device). Elsewhere, and where that cannot be
 * read, false.
 */
export function givesFolderGroup(fs: NodeFs, folder: string, dev: bigint, platform: string = process.platform): boolean {
  if (platform === 'darwin') return onSystemKindOfVolume(fs, folder, dev);
  try {
    if (platform !== 'linux') return false;
    // As glibc's gnu_dev_major and gnu_dev_minor take a device number apart.
    const device = `${((dev >> 8n) & 0xfffn) | ((dev >> 32n) & ~0xfffn)}:${(dev & 0xffn) | ((dev >> 12n) & ~0xffn)}`;
    return fs.readFileSync('/proc/self/mountinfo', 'utf8').split('\n').some(line => {
      // The mount's own options, and after the separator its type, source and the filesystem's options.
      const fields = line.split(' ');
      const separator = fields.indexOf('-', 6);
      if (fields[2] !== device || separator < 0) return false;
      const options = [...fields[5].split(','), ...(fields[separator + 3] ?? '').split(',')];
      return options.includes('grpid') || options.includes('bsdgroups');
    });
  } catch {
    return false;
  }
}

/**
 * Linux statfs magic numbers (linux/magic.h) of network filesystems whose
 * servers can keep access rights of their own, which neither a folder's mode
 * nor the entries `getfacl` reads show: NFS, SMB, CIFS and SMB2, AFS (both
 * clients), Coda and 9P, GPFS, and every FUSE mount, whose program decides.
 */
const RIGHTS_KEPT_BY_A_SERVER = new Set<bigint>([
  0x6969n,     // NFS
  0x517Bn,     // SMB
  0xFF534D42n, // CIFS
  0xFE534D42n, // SMB2
  0x5346414Fn, // AFS
  0x6B414653n, // kAFS
  0x73757245n, // Coda
  0x01021997n, // 9P
  0x47504653n, // GPFS
  0x65735546n  // FUSE: the program behind it decides
]);

/**
 * The first folder, from `directory` up, on a volume whose access rights
 * `othersCanRenameIn` cannot read in full: on Linux one of those network
 * filesystems, by `statfs`; on macOS a volume not of the system volume's
 * kind that the system does not mark local, or whose kind cannot be read
 * (`volumeKinds`, asked once for each such volume on the way). Undefined
 * where there is none. A save chooses its route for such a folder as for one
 * another account can rename in.
 */
export const rightsNotShownIn = import.meta.env?.VSCODE_BROWSER_EXT ? (_fs: NodeFs, _directory: string, _platform?: string): string | undefined => undefined : (fs: NodeFs, directory: string, platform: string = process.platform): string | undefined => {
  if (platform !== 'linux' && platform !== 'darwin') return undefined;
  const system = platform === 'darwin' ? BigInt(fs.statfsSync('/').type) : undefined;
  const local = new Map<bigint, boolean>();
  // Linux: the folders on the way on a volume of no kind named here.
  const unnamed: string[] = [];
  for (let at = directory, up = path.dirname(at); ; at = up, up = path.dirname(at)) {
    const type = BigInt(fs.statfsSync(at).type);
    if (platform === 'linux' && RIGHTS_KEPT_BY_A_SERVER.has(type)) return at;
    if (platform === 'linux' && !MODES_AS_MADE.has(type)) unnamed.push(at);
    if (platform === 'darwin' && type !== system) {
      const { dev } = fs.statSync(at, { bigint: true });
      if (!local.has(dev)) {
        let answer = false;
        let held: number | undefined;
        try {
          held = fs.openSync(at, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
          answer = volumeKinds.of(held)?.local === true;
        } catch {
          // Not known, so not counted as local.
        } finally {
          if (held !== undefined) fs.closeSync(held);
        }
        local.set(dev, answer);
      }
      if (!local.get(dev)) return at;
    }
    if (up === at) {
      // Linux, a folder on a volume of no kind named here, from the folder up:
      // counted where it has an NFSv4 access list, through a descriptor that
      // only names it. Asked in one start for as many as the runtime takes.
      if (platform !== 'linux') return undefined;
      for (let first = 0; first < unnamed.length; first += 9) {
        const held: number[] = [];
        try {
          for (const folder of unnamed.slice(first, first + 9)) held.push(fs.openSync(folder, 0o10000000 | fs.constants.O_DIRECTORY));
          const found = volumeKinds.nfs4(held).indexOf(true);
          if (found >= 0) return unnamed[first + found];
        } catch {
          // Not known: not counted, as where the runtime gives no answer.
        } finally {
          for (const fd of held) fs.closeSync(fd);
        }
      }
      return undefined;
    }
  }
};

/**
 * Whether the folder has nothing but its mode: on Linux no access-control
 * entries beyond the three a mode stands for (`getfacl` is asked, since Node
 * cannot read them), on macOS no entry that lets an account change the
 * folder (`ls` is asked). No answer counts as more.
 */
export function hasOnlyItsMode(folder: string): boolean {
  return process.platform === 'darwin' ? foldersOthersMayChange([folder])?.length === 0 : folderHasOnlyItsMode(folder);
}

/**
 * Linux: whether the NFSv4 access list of `folder` lets a principal other
 * than its owner change it, as the runtime library's own check reads it
 * (nfs4_changes_folder in src/runtime/query-plan.c, through
 * `volumeKinds.nfs4Changes`): another principal's entry counts, its
 * group's only where that group is not this account's own (`groupIsOwn`).
 * Not asked on the kernel's own local filesystems, which keep no such
 * list. A folder that cannot be looked at or opened counts, and so does a
 * list the system did not give; no answer from the runtime counts only
 * where `unansweredCounts` says so.
 */
function nfs4ListLetsOthersChange(fs: NodeFs, folder: string, groupIsOwn: () => boolean, unansweredCounts: boolean): boolean {
  let held: number;
  try {
    if (MODES_AS_MADE.has(BigInt(fs.statfsSync(folder).type))) return false;
    held = fs.openSync(folder, 0o10000000 | fs.constants.O_DIRECTORY);
  } catch {
    return true;
  }
  try {
    const changes = volumeKinds.nfs4Changes(held);
    return changes === 'others' || changes === 'unreadable' || (changes === 'group' && !groupIsOwn())
      || (changes === undefined && unansweredCounts);
  } finally {
    fs.closeSync(held);
  }
}

/**
 * Whether an account other than this one and root can add names to
 * `folder`: its owner can, and so can everyone its mode lets write, sticky
 * or not; on macOS also everyone an entry lets change it. On Linux an entry
 * that lets another account write shows in the group bits, and an NFSv4
 * access list that lets another principal change the folder counts too
 * (`nfs4ListLetsOthersChange`). A folder that cannot be looked at counts as
 * one they can. The runtime library's VFS holds the same rule
 * (others_add_names in src/runtime/query-plan.c). With `unansweredCounts`
 * a folder whose NFSv4 list the runtime gave no answer about counts too, for
 * a file this process's own SQLite opens.
 */
export function othersCanAddNamesIn(
  fs: NodeFs,
  folder: string,
  platform: string = process.platform,
  onlyItsMode: (folder: string) => boolean = hasOnlyItsMode,
  unansweredCounts = false
): boolean {
  const me = BigInt(process.geteuid!());
  let stats: { uid: bigint; gid: bigint; mode: bigint };
  try {
    stats = fs.statSync(folder, { bigint: true });
  } catch {
    return true;
  }
  if ((stats.uid !== me && stats.uid !== 0n) || (stats.mode & 0o2n) !== 0n) return true;
  // As in othersCanRenameIn: a group that is this account's own, on a folder
  // with no entries past its mode, lets no other account in.
  if ((stats.mode & 0o20n) !== 0n) {
    if (!(isOwnGroup(fs, stats.gid, me, platform) && onlyItsMode(folder))) return true;
  } else if (platform === 'darwin') {
    // An entry that is only handed down lets no one add names to the folder itself.
    return foldersOthersMayChange([folder], true)?.length !== 0;
  }
  return platform === 'linux' && nfs4ListLetsOthersChange(fs, folder, () => isOwnGroup(fs, stats.gid, me, platform), unansweredCounts);
}

/**
 * Linux: whether this account's id is also that of a group no other account
 * is in (isOwnGroup). The runtime library's check of a folder cannot read the
 * account files, so the native worker and natives/write-lock.js are told.
 */
export function accountHasOwnGroup(fs: NodeFs, platform: string = process.platform): boolean {
  if (platform !== 'linux' || !process.geteuid) return false;
  const me = BigInt(process.geteuid());
  return isOwnGroup(fs, me, me, platform);
}

/**
 * Linux: the accounts whose id is also that of a group that is theirs alone,
 * by the account files (`accountFiles`): a group of that number exists,
 * every group of that number is named as an account of that id is, no
 * account of another id has it as its primary group, and none of those
 * groups lists a member but names of that id (`isOwnGroup`, and the name).
 * Sorted, each once. Empty off Linux and where those files do not say
 * everything. Read in one pass.
 */
export function privateGroupAccounts(fs: Pick<NodeFs, 'readFileSync' | 'readdirSync'>, platform: string = process.platform): number[] {
  if (platform !== 'linux') return [];
  let files: [string[][], string[][]] | undefined;
  try {
    files = accountFiles(fs);
  } catch {
    return [];
  }
  if (!files) return [];
  const [accounts, groups] = files;
  const names = new Map<bigint, Set<string>>();
  const primaryOf = new Map<bigint, Set<bigint>>();
  for (const [name, , uid, primary] of accounts) {
    const account = id(uid)!, group = id(primary)!;
    if (!names.has(account)) names.set(account, new Set());
    names.get(account)!.add(name);
    if (!primaryOf.has(group)) primaryOf.set(group, new Set());
    primaryOf.get(group)!.add(account);
  }
  const groupsOf = new Map<bigint, string[][]>();
  for (const line of groups) {
    const gid = id(line[2])!;
    if (!groupsOf.has(gid)) groupsOf.set(gid, []);
    groupsOf.get(gid)!.push(line);
  }
  const kept: number[] = [];
  for (const [account, itsNames] of names) {
    const lines = groupsOf.get(account);
    if (!lines || account > 0xFFFFFFFFn) continue;
    if (lines.some(([name]) => !itsNames.has(name))) continue;
    if ([...(primaryOf.get(account) ?? [])].some(other => other !== account)) continue;
    if (lines.some(([, , , members]) => (members ?? '').split(',').some(member => member.trim() !== '' && !itsNames.has(member.trim())))) continue;
    kept.push(Number(account));
  }
  return kept.sort((a, b) => a - b);
}

/** The most ids of private groups the runtime library takes (`sqlite_explorer_private_groups`). */
export const PRIVATE_GROUPS_MOST = 4096;
let privateGroupsPastMostSaid = false;

/**
 * `ids` as the runtime library takes them: a plain array, without gaps, of
 * whole numbers from 0 to 4294967295, at most `PRIVATE_GROUPS_MOST`. A Set
 * or a typed array becomes such an array; anything else, and more ids than
 * that, gives none, and the latter is said once. A request that carries
 * anything but a plain array would be written by `v8.serialize`
 * (nativeRequestFormat.ts).
 */
export function plainPrivateGroups(ids: unknown): number[] {
  const listed: unknown[] = Array.isArray(ids) || ids instanceof Set || (ArrayBuffer.isView(ids) && !(ids instanceof DataView))
    ? Array.from(ids as Iterable<unknown>)
    : [];
  if (listed.length > PRIVATE_GROUPS_MOST) {
    if (!privateGroupsPastMostSaid) {
      privateGroupsPastMostSaid = true;
      console.warn(`[SQLite Explorer] More than ${PRIVATE_GROUPS_MOST} accounts have a group of their own: none is passed on, and files beside a database that such a group may write are not used.`);
    }
    return [];
  }
  return listed.every(each => typeof each === 'number' && Number.isInteger(each) && each >= 0 && each <= 0xFFFFFFFF) ? listed as number[] : [];
}

/** The private groups (`privateGroupAccounts`) as the runtime library and the host's own check take them (`plainPrivateGroups`). */
export function privateGroupsForRuntime(fs: Pick<NodeFs, 'readFileSync' | 'readdirSync'>, platform: string = process.platform): number[] {
  return plainPrivateGroups(privateGroupAccounts(fs, platform));
}

/** Whether accounts other than its owner may write the file at `file`: by its mode, or on macOS by an entry. */
export function othersMayWrite(mode: number, file: string, platform: string = process.platform): boolean {
  return (mode & 0o022) !== 0 || (platform === 'darwin' && othersMayWriteFile(file));
}

/**
 * The first folder, from `directory` up, in which an account other than this
 * one and root can rename entries: a folder's owner can, and so can everyone
 * it lets write, unless it is sticky. Undefined when there is none.
 *
 * On Linux a group that is this account's alone (`isOwnGroup`) is not
 * someone else, provided the folder has nothing but its mode (`onlyItsMode`,
 * by default what `getfacl` answers). On macOS every folder on the way must
 * have nothing but its mode. Pass `false` to go by owners and modes alone,
 * every group counted, which costs no program start.
 */
export function othersCanRenameIn(
  fs: NodeFs,
  directory: string,
  platform: string = process.platform,
  onlyItsMode: false | ((folder: string) => boolean) = hasOnlyItsMode
): string | undefined {
  const me = BigInt(process.geteuid!());
  const own = new Map<bigint, boolean>();
  const groupIsOthers = (gid: bigint, folder: string): boolean => {
    if (onlyItsMode === false) return true;
    if (!own.has(gid)) own.set(gid, isOwnGroup(fs, gid, me, platform));
    // Asked last, and only for a folder the rest of the rule would let pass.
    return !own.get(gid) || !onlyItsMode(folder);
  };
  const chain: string[] = [];
  for (let at = directory, up = path.dirname(at); ; at = up, up = path.dirname(at)) {
    const { uid, gid, mode } = fs.statSync(at, { bigint: true });
    const othersWrite = (mode & 0o2n) !== 0n || ((mode & 0o20n) !== 0n && groupIsOthers(gid, at));
    if ((uid !== me && uid !== 0n) || (othersWrite && (mode & 0o1000n) === 0n)) return at;
    chain.push(at);
    if (up === at) break;
  }
  // macOS: an entry on a folder can let another account add and remove what
  // is in it, and the folder's mode says nothing of it.
  if (platform !== 'darwin' || onlyItsMode === false) return undefined;
  if (onlyItsMode !== hasOnlyItsMode) return chain.find(folder => !onlyItsMode(folder));
  // One program start for all of them.
  const changeable = foldersOthersMayChange(chain);
  return changeable === undefined ? chain[0] : changeable[0];
}

/** How a save or an edit refused by `assertFolderKept` ends what it says. */
export const FOLDER_REPLACED = ' was replaced since it was opened, by one other accounts can change. Nothing more is read from it or written to it: use Save As to keep the database elsewhere.';

/** What the editor's page shows for a request refused by `assertFolderKept`. */
export const FOLDER_REPLACED_SHORT = "The database's folder was replaced since it was opened. Use Save As to keep the database elsewhere.";

/** Whether `error` is a refusal by `assertFolderKept`. */
export function isFolderRefusal(error: unknown): error is Error {
  return error instanceof Error && error.message.includes(FOLDER_REPLACED);
}

/**
 * Whether the folder at `folder`, found by a stat to be `judged`, is on a
 * volume that keeps no permissions, so that every account that reaches it
 * may change what is in it already: on Linux FAT, exFAT, and a block
 * device's FUSE mount that the kernel does not check (NTFS and exFAT drivers
 * without permissions), on macOS FAT and exFAT. Read from the kernel: on
 * Linux the lines of /proc/self/mountinfo for the folder's device, on macOS
 * the volume that a descriptor of the folder is on (`volumeKinds`). False
 * where that cannot be read.
 */
export function keepsNoPermissions(fs: NodeFs, folder: string, judged: { dev: bigint; ino: bigint }, platform: string = process.platform): boolean {
  try {
    if (platform === 'linux') {
      // As in givesFolderGroup.
      const device = `${((judged.dev >> 8n) & 0xfffn) | ((judged.dev >> 32n) & ~0xfffn)}:${(judged.dev & 0xffn) | ((judged.dev >> 12n) & ~0xffn)}`;
      // The kernel writes a space, tab, newline or backslash in a name (a
      // mount point, a root, a source) as \040, \011, \012 or \134, so each
      // line is one mount and each name one field, and the fields read here
      // are the kernel's own. A line of another shape, or one for the device
      // that says otherwise, leaves the answer false.
      let found = false;
      for (const line of fs.readFileSync('/proc/self/mountinfo', 'utf8').split('\n')) {
        if (line === '') continue;
        const fields = line.split(' ');
        const separator = fields.indexOf('-', 6);
        if (separator < 0 || fields.length < separator + 4 || !/^\d+:\d+$/.test(fields[2])) return false;
        if (fields[2] !== device) continue;
        const type = fields[separator + 1];
        if (!['vfat', 'msdos', 'exfat'].includes(type)
          && !(type === 'fuseblk' && !fields[separator + 3].split(',').includes('default_permissions'))) return false;
        found = true;
      }
      return found;
    }
    if (platform !== 'darwin') return false;
    const fd = fs.openSync(folder, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    try {
      const opened = fs.fstatSync(fd, { bigint: true });
      if (!opened.isDirectory() || opened.dev !== judged.dev || opened.ino !== judged.ino) return false;
      const kind = volumeKinds.of(fd)?.kind;
      return kind === 'msdos' || kind === 'exfat';
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

/**
 * macOS: whether the folder at `folder`, found by a stat to be `judged`, is on
 * a volume that ignores owners and that an account other than this one and
 * root mounted (`volumeKinds.mounted`, read through a descriptor of the
 * folder). Every account that reaches such a volume is the owner of what is
 * on it, as the volume tells each one, so its owners and modes say nothing of
 * who may change it; the account that mounted it chose what is there. A
 * descriptor of another folder than the one judged: yes. False where the
 * folder cannot be opened or nothing answers.
 */
function mountedByAnother(fs: NodeFs, folder: string, judged: { dev: bigint; ino: bigint }): boolean {
  let fd: number;
  try {
    fd = fs.openSync(folder, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  } catch {
    return false;
  }
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!opened.isDirectory() || opened.dev !== judged.dev || opened.ino !== judged.ino) return true;
    const mounted = volumeKinds.mounted(fd);
    return mounted !== undefined && mounted.ownersIgnored && mounted.by !== 0 && BigInt(mounted.by) !== BigInt(process.geteuid!());
  } finally {
    fs.closeSync(fd);
  }
}

/** Folders whose owner and mode decided `othersMayChange`, each said once. */
const judgedByMode = new Set<string>();

/**
 * Whether an account other than this one and root may change what is in the
 * folder at `folderPath`: a link on the way to it is another account's,
 * anyone else may add to it, sticky or not, or `othersCanRenameIn` finds one
 * that may rename in it or in a folder above it, on its path as written and
 * on its real path. On a volume whose lists of
 * entries are not read here, owner and mode decide: the folder must be this
 * account's with no group or other write, and the folders above it must pass
 * `othersCanRenameIn` by owner and mode; `note` is told so once per folder.
 * Not where the folder is on the volume of `recorded` (a folder's
 * `dev:ino`) and that volume keeps no permissions (`keepsNoPermissions`).
 * On macOS yes, whatever else says no, where another account mounted the
 * folder's volume and it ignores owners (`mountedByAnother`).
 * On Windows, where none of this is read, yes.
 */
export function othersMayChange(fs: NodeFs, folderPath: string, platform: string = process.platform, note?: (line: string) => void, recorded?: string): boolean {
  if (platform === 'win32') return true;
  const me = BigInt(process.geteuid!());
  for (let at = folderPath; path.dirname(at) !== at; at = path.dirname(at)) {
    const entry = fs.lstatSync(at, { bigint: true });
    if (entry.isSymbolicLink() && entry.uid !== me && entry.uid !== 0n) return true;
  }
  const judged = fs.statSync(folderPath, { bigint: true });
  const { uid, mode } = judged;
  const byMode = !(platform === 'darwin' ? onSystemKindOfVolume(fs, folderPath, judged.dev) : givesModesAsMade(fs, folderPath, judged.dev));
  // The folders above it as its path is written, and, where a link on the way
  // leads elsewhere, the folders above where it really is.
  const real = fs.realpathSync(folderPath);
  const renamedAbove = (onlyItsMode?: false) => [folderPath, ...(real === folderPath ? [] : [real])]
    .some(at => othersCanRenameIn(fs, at, platform, onlyItsMode) !== undefined);
  const others = byMode
    ? uid !== me || (mode & 0o22n) !== 0n || renamedAbove(false)
    : ((mode & 0o1000n) !== 0n && (mode & 0o22n) !== 0n) || renamedAbove();
  // Nothing there to keep, on the volume the recorded folder was on: every
  // account that reaches it could change it already.
  const keepsNothing = others && recorded?.split(':')[0] === String(judged.dev) && keepsNoPermissions(fs, folderPath, judged, platform);
  // Asked only where the answer would otherwise
  // be no.
  if ((!others || keepsNothing) && platform === 'darwin' && process.platform === 'darwin' && mountedByAnother(fs, folderPath, judged)) return true;
  if (keepsNothing) return false;
  if (byMode && note && !judgedByMode.has(folderPath)) {
    judgedByMode.add(folderPath);
    note(`The access entries of ${folderPath} are not read on its volume; its owner and mode decide.`);
  }
  return others;
}

/**
 * Windows does not rename a folder while a file in it is open, whoever asks
 * and whichever way the file was opened, also through an SMB share of it
 * (measured on NTFS); a handle on the folder itself holds only the folders
 * above it. So a save on Windows holds the folder its destination is in, and
 * every folder above it, with an empty file of its own made there before the
 * destination's path is resolved, and keeps it open until the save is over
 * (`release`). A destination that is a link to a file is held in the folder
 * of that file, where the save replaces it. `assertHeldIn` then checks that the file held is in the
 * folder the path resolved to, and fails the save as a changed destination
 * where it is not.
 * Where no file can be made there nothing is held:
 * the save makes its own copy in that folder next, and an open destination
 * could not be replaced. Elsewhere nothing is held.
 */
export interface HeldDestination {
  /** The name of the file that holds the folder, in it, and that file's device and number. */
  name: string;
  identity: { dev: bigint; ino: bigint };
  assertHeldIn(replacementPath: string): void;
  release(): void;
}

export function holdDestinationFolder(
  fs: NodeFs,
  targetPath: string,
  changed: () => Error,
  platform: string = process.platform
): HeldDestination | undefined {
  if (platform !== 'win32') return undefined;
  let absolute = path.resolve(targetPath);
  try {
    absolute = (fs.realpathSync.native ?? fs.realpathSync)(absolute);
  } catch {
    // A new destination: the folder its path names.
  }
  // As long as the name of the save's own copy there, so that it fits wherever that one does.
  const madePath = path.join(path.dirname(absolute), `.${path.basename(absolute)}.sqlite-explorer-${crypto.randomUUID()}.hld`);
  let fd: number;
  try {
    fd = fs.openSync(madePath, 'wx', 0o600);
  } catch {
    return undefined;
  }
  let held: { dev: bigint; ino: bigint };
  try {
    held = fs.fstatSync(fd, { bigint: true });
  } catch (error) {
    fs.closeSync(fd);
    fs.rmSync(madePath, { force: true });
    throw error;
  }
  // Under its name in the folder the destination resolved to.
  const isAt = (at: string): boolean => {
    try {
      const found = fs.lstatSync(at, { bigint: true });
      return found.dev === held.dev && found.ino === held.ino;
    } catch {
      return false;
    }
  };
  return {
    name: path.basename(madePath),
    identity: { dev: held.dev, ino: held.ino },
    assertHeldIn(replacementPath: string): void {
      if (!isAt(path.join(path.dirname(replacementPath), path.basename(madePath)))) throw changed();
    },
    release(): void {
      try {
        // Removed by its name while it is still held there: the name then
        // leads to it. A file left behind is empty and must not fail a save.
        if (isAt(madePath)) fs.rmSync(madePath, { force: true });
      } catch {
        // Left as it is.
      } finally {
        try {
          fs.closeSync(fd);
        } catch {
          // Closed already.
        }
      }
    }
  };
}

/**
 * Whether a save that resolved its target to a file in the folder `held`
 * holds to the folder `assertFolderKept` judged for `targetPath` (`judged`,
 * a `dev:ino`): the same folder or, where the name is a link, the folder the
 * link leads to now.
 */
export function holdsJudgedFolder(fs: NodeFs, targetPath: string, judged: string, held: { dev: bigint; ino: bigint }): boolean {
  if (judged === `${held.dev}:${held.ino}`) return true;
  try {
    if (!fs.lstatSync(targetPath).isSymbolicLink()) return false;
    const now = fs.statSync(path.dirname(fs.realpathSync(targetPath)), { bigint: true });
    return now.dev === held.dev && now.ino === held.ino;
  } catch {
    return false;
  }
}

/**
 * The identity (`dev:ino`) of the folder at `folderPath`, where the file
 * `name` was opened from the folder `recorded`. Another folder is refused
 * when `othersMayChange` it (`note`: see there); on Windows it is not looked at.
 */
export function assertFolderKept(fs: NodeFs, folderPath: string, recorded: string, name: string, note?: (line: string) => void): string {
  const { dev, ino } = fs.statSync(folderPath, { bigint: true });
  const id = `${dev}:${ino}`;
  if (id !== recorded && process.platform !== 'win32' && othersMayChange(fs, folderPath, process.platform, note, recorded)) throw new Error(`The folder of '${name}'${FOLDER_REPLACED}`);
  return id;
}

/**
 * The folder a document was opened from, held by its identity (`dev:ino`,
 * as `databaseReadLocation` records it), so that it is found wherever its
 * path leads later.
 */
export interface HeldFolder {
  readonly identity: string;
  /**
   * A path to `name` inside the folder, reached through the folder itself
   * and not through the names above it: macOS `/.vol/<device>/<number>/<name>`,
   * Linux `/proc/self/fd/<descriptor>/<name>`. For this process's own lstat
   * and open only: no other program, and no realpath, can take it.
   * Undefined on Windows and once closed.
   */
  inside(name: string): string | undefined;
  /** What `inside(name)` is, without following a link at its end; undefined where nothing is. */
  entry(name: string): { dev: bigint; ino: bigint; isFile: boolean } | undefined;
  /**
   * Where the folder is now, as a path a stat finds to be this folder;
   * undefined where it has none or it cannot be found.
   */
  whereNow(): Promise<string | undefined>;
  close(): void;
}

/**
 * Where the folder recorded as `recorded` (`dev:ino`) is now on Windows,
 * which keeps no path to a folder by its identity that Node can use;
 * `wasAt` is its path when it was recorded. The bundled runtime opens it by
 * its identity (`windowsCurrentFolderPath`). Undefined where it cannot be
 * found or the runtime cannot be asked.
 */
export async function currentFolderPath(recorded: string, wasAt: string): Promise<string | undefined> {
  return process.platform === 'win32' ? windowsCurrentFolderPath(recorded, wasAt) : undefined;
}

/** `dev:ino` of what `at` is (`follow`: or leads to), or undefined. */
function identityAt(fs: NodeFs, at: string, follow = false): string | undefined {
  try {
    const stats = (follow ? fs.statSync : fs.lstatSync)(at, { bigint: true });
    return `${stats.dev}:${stats.ino}`;
  } catch {
    return undefined;
  }
}

/**
 * The path of the folder `/.vol/<dev>/<ino>` on macOS: its names found by
 * walking up through each folder's parent, then the volume's place among
 * the places a volume is mounted at, checked by a stat. Undefined where a
 * folder on the way cannot be listed.
 */
function pathOnMac(fs: NodeFs, dev: string, ino: string): string | undefined {
  const names: string[] = [];
  let at = ino;
  for (let depth = 0; depth < 1024; depth++) {
    const up = fs.lstatSync(`/.vol/${dev}/${at}/..`, { bigint: true });
    const parent = String(up.ino);
    // A volume's root is its own parent.
    if (parent === at || String(up.dev) !== dev) break;
    const name = fs.readdirSync(`/.vol/${dev}/${parent}`).find(entry => identityAt(fs, `/.vol/${dev}/${parent}/${entry}`) === `${dev}:${at}`);
    if (name === undefined) return undefined;
    names.unshift(name);
    at = parent;
  }
  const places = ['/', '/System/Volumes/Data'];
  try {
    for (const volume of fs.readdirSync('/Volumes')) places.push(path.join('/Volumes', volume));
  } catch {
    // No other volume.
  }
  return places.map(place => path.join(place, ...names)).find(candidate => identityAt(fs, candidate, true) === `${dev}:${ino}`);
}

/**
 * Holds the folder at `folderPath` when it is the folder `identity` now:
 * on macOS by its identity alone (`/.vol`, which the volume must support),
 * on Linux by a descriptor kept open until `close`, on Windows by its
 * identity (`currentFolderPath`). Undefined otherwise.
 */
export function holdFolder(fs: NodeFs, folderPath: string, identity: string): HeldFolder | undefined {
  const entryAt = (at: string | undefined) => {
    if (at === undefined) return undefined;
    try {
      const stats = fs.lstatSync(at, { bigint: true });
      return { dev: stats.dev, ino: stats.ino, isFile: stats.isFile() };
    } catch {
      return undefined;
    }
  };
  // Where it was last found: a stat there answers while it has not moved again.
  let last = folderPath;
  const foundAt = (found: string | undefined): string | undefined => {
    if (found !== undefined && identityAt(fs, found, true) === identity) return last = found;
    return undefined;
  };
  try {
    if (process.platform === 'darwin') {
      const [dev, ino] = identity.split(':');
      const reach = `/.vol/${dev}/${ino}`;
      if (identityAt(fs, reach) !== identity || identityAt(fs, folderPath, true) !== identity) return undefined;
      return {
        identity,
        inside: name => `${reach}/${name}`,
        entry: name => entryAt(`${reach}/${name}`),
        whereNow: async () => {
          if (identityAt(fs, last, true) === identity) return last;
          try {
            return foundAt(pathOnMac(fs, dev, ino));
          } catch {
            return undefined;
          }
        },
        close() {}
      };
    }
    if (process.platform === 'linux') {
      // O_PATH: also a folder this account may enter and not list.
      const descriptor = fs.openSync(folderPath, 0o10000000 | fs.constants.O_DIRECTORY);
      const held = fs.fstatSync(descriptor, { bigint: true });
      if (`${held.dev}:${held.ino}` !== identity) {
        fs.closeSync(descriptor);
        return undefined;
      }
      let open = true;
      const reach = `/proc/self/fd/${descriptor}`;
      return {
        identity,
        inside: name => open ? `${reach}/${name}` : undefined,
        entry: name => entryAt(open ? `${reach}/${name}` : undefined),
        whereNow: async () => {
          if (!open) return undefined;
          try {
            // A removed folder reads as its old path with " (deleted)" after it, which the stat refuses.
            return foundAt(fs.readlinkSync(reach));
          } catch {
            return undefined;
          }
        },
        close() {
          if (!open) return;
          open = false;
          fs.closeSync(descriptor);
        }
      };
    }
    if (process.platform !== 'win32' || identityAt(fs, folderPath, true) !== identity) return undefined;
    return {
      identity,
      inside: () => undefined,
      entry: () => undefined,
      whereNow: async () => identityAt(fs, last, true) === identity ? last : foundAt(await currentFolderPath(identity, folderPath)),
      close() {}
    };
  } catch {
    return undefined;
  }
}
