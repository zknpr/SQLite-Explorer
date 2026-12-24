/**
 * Access-control entries on macOS and Linux, for a save that replaces a file.
 *
 * A save writes a new file and renames it over the old one. Before the
 * rename the new file is given the entries of the file it replaces.
 *
 * Node has no call that reads or sets these entries, so the system's own
 * programs are started, and handed descriptors wherever they take one:
 * - Linux: `getfacl` and `setfacl` read and set through `/proc/self/fd/3`,
 *   the descriptor passed to the program. Both the old file and the new one
 *   are reached that way. Where one is not there or gives no answer, the
 *   bundled runtime's library reads or sets the same entries through the
 *   descriptor.
 * - macOS: the stored list itself is read and set through descriptors, with
 *   the system's own calls (`macStoredListTools`): by the bundled runtime's
 *   library where there is a runtime, and otherwise by the system Ruby.
 *   Every stored entry is carried over as it is.
 * - macOS where neither gives an answer: `ls` and `chmod`, and the save's log
 *   says so. `chmod` sets through `/dev/fd/3`. `ls` shows no entries for
 *   such a path, so it reads the old file by its name, from inside its
 *   folder (`listedByLs`); `keepAccessEntries` says what is copied then.
 *
 * `ls` and `getfacl` are given no folder's path.
 *
 * Windows keeps a file's list another way (`windowsAccessList.ts`).
 */
import type { SpawnSyncReturns } from 'child_process';

import { TARGET_CHANGED } from './fileReplacementMetadata';
import { ANSWER_RETRY_MS, groupMembership, inGroup, isOwnGroup, keepsNoPermissions, privateGroupsForRuntime } from './folderAccess';
import { knowledgeHere, runtimeSaidNothing, runtimeScriptFailed, runtimeScriptPassedOver, runtimeWriteLock } from './runtimeWriteLock';
import { closeHere } from './heldLocks';

/** A file as the programs are given it: a descriptor of it, and its name. */
export interface AccessEntryFile {
  fd: number;
  path: string;
}

/** The programs that read and set entries on one platform. */
export interface AccessEntryTools {
  /** Whether `read` goes through the descriptors, and not through the names. */
  readsByDescriptor: boolean;
  /**
   * The entries of each file, in the order the system applies them, one list
   * per file. On Linux every line `getfacl` prints, the three a mode stands
   * for included; on macOS the entries a mode does not carry. Undefined when
   * there is no answer: no such program, an error, or text this cannot read.
   */
  read(files: readonly AccessEntryFile[]): string[][] | undefined;
  /** Replaces the entries of the file open at `fd` by these, and says whether the program accepted them. */
  write(fd: number, entries: readonly string[]): boolean;
  /**
   * Linux: what each directory open at these descriptors hands down to what
   * is made in it (the `default:` lines `getfacl` prints), one list per
   * directory. Undefined when there is no answer.
   */
  handedDown?(fds: readonly number[]): string[][] | undefined;
  /**
   * macOS, stored lists: takes every entry off the file open at `fd` and
   * reads its list back, in one start. False where a program ran and the
   * system refused it; null where it refused the removal and the file has no
   * list (a volume that keeps none); undefined when no program answers.
   */
  clear?(fd: number): string[] | false | null | undefined;
  /**
   * macOS, stored lists: makes `name` in the folder open at `folder` with
   * nothing that folder hands down, as a directory or an empty file, and
   * says what is then at the name (`madeBare`). Undefined when there is no
   * answer.
   */
  bare?(folder: number, name: string, kind: 'directory' | 'file'): MadeBare | 'exists' | 'refused' | undefined;
  /** macOS, stored lists: the ids entries name the group `gid` and the account `uid` by, each as 32 hex digits. Undefined when there is no answer. */
  ids?(gid: bigint, uid: bigint): { group: string; user: string } | undefined;
  /**
   * macOS, stored lists: the list of the file `name` in the folder open at
   * `folderFd`, for a file this account cannot open, with that file's owner,
   * group and mode from the same look: 'changed' where that is not a regular
   * file with device `dev` and number `ino`; undefined when no program
   * answers.
   */
  readAt?(folderFd: number, name: string, dev: bigint, ino: bigint): { uid: bigint; gid: bigint; mode: bigint; list: string[] } | 'changed' | undefined;
  /** The flags the old file is opened with to read its entries, where not `O_RDONLY`. */
  opens?: number;
  /**
   * Whether an account in several groups that entries name gets what any of
   * them allows (Linux). A new file that cannot have the old file's group is
   * then given a group only this account is in, where there is one.
   */
  anyGroupAllows?: boolean;
}

// The calls block their thread. The programs answer in milliseconds, so this
// only bounds one that hangs.
const TIMEOUT_MS = 5_000;

// The programs started here, and those the system could not start at all for
// this account: no such program, or not one it may run (`readTwice`).
const starts = { made: 0, notRun: 0 };

/** How often a program that reads entries answered in this session, and how often one gave no answer in time. */
export const entryPrograms = { answered: 0, silent: 0 };

function run(program: string, args: string[], descriptors: number[], input?: string, timeout = TIMEOUT_MS, cwd?: string): SpawnSyncReturns<string> {
  // Required here, not imported: this module is also bundled for VS Code Web,
  // where there is no such module and this is never reached.
  const { spawnSync } = require('child_process') as typeof import('child_process');
  const result = spawnSync(program, args, {
    cwd,
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'ignore', ...descriptors],
    input,
    encoding: 'utf8',
    timeout,
    // The programs' own words are not read, only their structure, but dates and names are kept plain.
    env: { LC_ALL: 'C', PATH: '/usr/bin:/bin' }
  });
  const code = (result.error as NodeJS.ErrnoException | undefined)?.code;
  starts.made++;
  if (!result.error && result.status === 0) entryPrograms.answered++;
  else if (code === 'ETIMEDOUT') entryPrograms.silent++;
  // A folder to start in that is gone, or that this account may not enter,
  // fails the same way. That is no answer, not a program it cannot run, so
  // the folder is looked at again.
  if ((code === 'ENOENT' || code === 'EACCES') && (cwd === undefined || canEnter(cwd))) starts.notRun++;
  return result;
}

/** Whether `folder` is a folder this account may start a program in. */
function canEnter(folder: string): boolean {
  const fs = require('fs') as typeof import('fs');
  try {
    if (!fs.statSync(folder).isDirectory()) return false;
    fs.accessSync(folder, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * `read`, which starts programs of this module, run once more when it gave no
 * answer though a program it started could run: one the system refused a
 * process for the moment (EAGAIN), one stopped at its time limit, or one that
 * failed. 'not run' when none of the programs it started could be started at
 * all by this account (not there, or not one it may run); undefined when the
 * second time gave no answer either.
 */
export function readTwice<T>(read: () => T | undefined): T | 'not run' | undefined {
  for (let attempt = 0; attempt < 2; attempt++) {
    const { made, notRun } = starts;
    const value = read();
    if (value !== undefined) return value;
    if (starts.made > made && starts.made - made === starts.notRun - notRun) return 'not run';
  }
  return undefined;
}

/** Whether the program ran to its end and answered success. */
const answered = (result: SpawnSyncReturns<string>): boolean => !result.error && result.status === 0;

// The web build starts no programs: both sets are left out of its bundle.
export const linuxTools: AccessEntryTools | null = import.meta.env?.VSCODE_BROWSER_EXT ? null : {
  readsByDescriptor: true,
  // `O_PATH`: a descriptor that names a file without reading it. `getfacl`
  // reads a file's entries through it all the same, so they are read also
  // where this account may replace the file but not read it.
  opens: 0o10000000,
  anyGroupAllows: true,
  read(files) {
    for (const program of ['/usr/bin/getfacl', '/bin/getfacl']) {
      // -c: no header with the file's name; -p: no word about the leading
      // slash; -n: ids as numbers; -E: no note of what a mask leaves of an entry.
      const result = run(program, ['-c', '-p', '-n', '-E', '--', ...files.map((_, index) => `/proc/self/fd/${index + 3}`)], files.map(file => file.fd));
      // The next place is tried only when the program is not at this one: one that hangs is waited for once.
      if ((result.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') continue;
      if (!answered(result)) break;
      // One block of lines for each file, a blank line after each.
      const blocks = result.stdout.split('\n\n').map(block => block.split('\n').filter(line => line !== '')).filter(block => block.length > 0);
      const known = blocks.every(block => block.length >= 3 && block.every(line => /^(user|group|mask|other):[0-9]*:[r-][w-][x-]$/.test(line)));
      return known && blocks.length === files.length ? blocks : undefined;
    }
    // Without an answer from getfacl, the bundled runtime reads the same entries through the descriptors.
    return accessEntriesOnRuntime(files.map(file => file.fd));
  },
  write(fd, entries) {
    for (const program of ['/usr/bin/setfacl', '/bin/setfacl']) {
      const result = run(program, ['--set-file=-', '/proc/self/fd/3'], [fd], `${entries.join('\n')}\n`);
      if ((result.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') continue;
      if (answered(result)) return true;
      break;
    }
    // Without an answer from setfacl, the bundled runtime sets the same entries through the descriptor.
    return entriesSetOnRuntime(fd, entries);
  },
  handedDown(fds) {
    for (const program of ['/usr/bin/getfacl', '/bin/getfacl']) {
      // As `read`, with a directory's `default:` lines after its own.
      const result = run(program, ['-c', '-p', '-n', '-E', '--', ...fds.map((_, index) => `/proc/self/fd/${index + 3}`)], [...fds]);
      if ((result.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') continue;
      if (answered(result)) return handedDownEntries(result.stdout, fds.length);
      break;
    }
    // Without an answer from getfacl, the bundled runtime reads the same entries through the descriptors.
    return handedDownOnRuntime(fds);
  }
};

/**
 * Linux: the entries each file open at `fds` has (at most nine), as the
 * bundled runtime reads them through the descriptors and as `getfacl -c -p
 * -n -E` prints them: a file with none beyond its mode gets the three its
 * mode stands for. Undefined without an answer.
 */
function accessEntriesOnRuntime(fds: readonly number[]): string[][] | undefined {
  if (fds.length > 9) return undefined;
  const result = onRuntime(['entries', String(fds.length)], [...fds]);
  const lines = result?.status === 0 ? result.stdout.split('\n').filter(line => line !== '') : [];
  if (lines.length !== fds.length) return undefined;
  const rights = (bits: bigint): string => `${bits & 4n ? 'r' : '-'}${bits & 2n ? 'w' : '-'}${bits & 1n ? 'x' : '-'}`;
  const lists: string[][] = [];
  for (const [index, line] of lines.entries()) {
    // What a directory hands down is not the file's own.
    const own = line === '-' ? [] : line.split(' ').filter(entry => !entry.startsWith('default:'));
    if (!own.every(entry => /^(user|group|mask|other):[0-9]*:[r-][w-][x-]$/.test(entry))) return undefined;
    if (own.length > 0) {
      lists.push(own);
      continue;
    }
    const { mode } = (require('fs') as typeof import('fs')).fstatSync(fds[index], { bigint: true });
    lists.push([`user::${rights(mode >> 6n)}`, `group::${rights(mode >> 3n)}`, `other::${rights(mode)}`]);
  }
  return lists.every(list => list.length >= 3) ? lists : undefined;
}

/**
 * Linux: gives the file open at `fd` the entries `entries`, as `getfacl -c
 * -p -n -E` prints them, through the bundled runtime, as `setfacl
 * --set-file` does: in any order, with the mask `setfacl` makes where named
 * entries come without one. False without an answer, and for entries that
 * name accounts or groups by name rather than by number (`getfacl -n`
 * prints numbers), which are left unset as before.
 */
function entriesSetOnRuntime(fd: number, entries: readonly string[]): boolean {
  if (entries.length === 0 || !entries.every(entry => /^(user|group|mask|other):[0-9]*:[r-][w-][x-]$/.test(entry))) return false;
  return onRuntime(['write'], [fd], `${entries.join('\n')}\n`)?.status === 0;
}

/**
 * Linux: the `default:` entries each directory open at `fds` hands down, as
 * the bundled runtime reads them through the descriptors; undefined without
 * an answer.
 */
export function handedDownOnRuntime(fds: readonly number[]): string[][] | undefined {
  const result = onRuntime(['defaults', String(fds.length)], [...fds]);
  const lines = result?.status === 0 ? result.stdout.split('\n').filter(line => line !== '') : [];
  const lists = lines.map(line => (line === '-' ? [] : line.split(' ')));
  return lines.length === fds.length && lists.every(list => list.every(entry => /^default:(user|group|mask|other):[0-9]*:[r-][w-][x-]$/.test(entry)))
    ? lists : undefined;
}

const macTools: AccessEntryTools | null = import.meta.env?.VSCODE_BROWSER_EXT ? null : {
  readsByDescriptor: false,
  read(files) {
    return listedByLs(files.map(file => file.path));
  },
  write(fd, entries) {
    // -E takes the whole list from its input and does not take an empty one; -N removes every entry.
    const set = (): boolean => answered(entries.length === 0
      ? run('/bin/chmod', ['-N', '/dev/fd/3'], [fd])
      : run('/bin/chmod', ['-E', '/dev/fd/3'], [fd], `${entries.join('\n')}\n`));
    // Asked up to three times. While other processes make and remove files,
    // macOS now and then does not find `/dev/fd/3` for a program that was
    // handed that descriptor (measured on macOS 27.2 with three processes
    // saving at once: 16 of 36,000 `chmod` calls, none of 12,000 alone; the
    // descriptor is open, and the same call made again found it every
    // time). A list the program does not take is refused each time.
    return set() || set() || set();
  }
};

/**
 * macOS: gives the file open at `fd` two entries, in this order: one that
 * lets this account remove it, then one that refuses removing it to
 * everyone. No other account may then remove or rename the file, whatever
 * its folder lets it do, nor rename another file onto its name (measured
 * with an account a folder's entry let remove and add files, and in a
 * group-writable folder that is not sticky); this account still may, by
 * the first entry. Set through the descriptor (`chmod -E /dev/fd/3`, asked
 * up to three times, as every list here), and read back at `at`, a name in
 * a directory only this account can change, before they count. False where
 * they are not there as set: the programs turned off, this account's name not
 * one an entry can carry, `chmod` refusing three times, or a list read back
 * that is not those two entries.
 */
export function refuseRemovalToOthers(fd: number, at: string): boolean {
  const tools = accessEntryTools.use === undefined ? macTools : accessEntryTools.use;
  if (import.meta.env?.VSCODE_BROWSER_EXT || process.platform !== 'darwin' || !tools) return false;
  let me: string;
  try {
    me = (require('os') as typeof import('os')).userInfo().username;
  } catch {
    return false;
  }
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(me)) return false;
  const entries = [`user:${me} allow delete`, 'group:everyone deny delete'];
  return tools.write(fd, entries) && same(tools.read([{ fd, path: at }])?.[0], entries);
}

/**
 * macOS: what `ls -ldeqfi` prints of each of `paths`, a list of entries
 * for each, in their order; undefined where a start gives no answer or
 * prints what this does not read. No folder's path is among its arguments:
 * `ls` is started inside a folder. A folder, not a link, is read from inside
 * the first folder given when it is that one or one above it (`.`, `..`,
 * `../..`: the folders on the way to a file take one start), and otherwise
 * from inside itself. Anything else is read from inside the folder it is in,
 * by its own name, so a link is read as itself, as by its path.
 *
 * What `ls` read is what the path led to: each listing must carry the
 * number of the folder or file the path led to when this began, and every
 * path must lead to the same device and number once `ls` has ended, and
 * to the one `expected` gives for it where it gives one. Otherwise there
 * is no answer.
 */
function listedByLs(paths: readonly string[], expected?: ReadonlyArray<{ dev: number | bigint; ino: number | bigint } | undefined>): string[][] | undefined {
  // Required here, as in `run`: this module is also bundled for VS Code Web.
  const fs = require('fs') as typeof import('fs');
  const { basename, dirname, join } = require('path') as typeof import('path');
  const groups = new Map<string, Array<{ index: number; name: string }>>();
  // For each path: where it led, by a path without links, and that folder's or file's device and number.
  const led: Array<{ at: string; dev: bigint; ino: bigint }> = [];
  let first: string | undefined;
  try {
    // A path no realpath names (macOS `/.vol/<device>/<number>`, a folder reached by its identity) is started in as given.
    const real = (at: string): string | undefined => {
      try {
        return fs.realpathSync(at);
      } catch {
        return undefined;
      }
    };
    for (const [index, given] of paths.entries()) {
      let folder: string;
      let name: string;
      let at: string;
      if (fs.lstatSync(given).isDirectory()) {
        const resolved = real(given);
        at = resolved ?? given;
        first ??= resolved;
        const below = resolved === undefined || first === undefined ? undefined : at === '/' ? first.slice(1) : first.startsWith(`${at}/`) ? first.slice(at.length + 1) : undefined;
        if (at === first) [folder, name] = [first, '.'];
        else if (below) [folder, name] = [first!, below.split('/').map(() => '..').join('/')];
        else [folder, name] = [at, '.'];
      } else {
        folder = real(dirname(given)) ?? dirname(given);
        at = join(folder, basename(given));
        name = `./${basename(given)}`;
      }
      const now = fs.lstatSync(at, { bigint: true });
      const want = expected?.[index];
      // Stats read as numbers are compared as numbers.
      const differs = (wanted: number | bigint, got: bigint): boolean => (typeof wanted === 'bigint' ? wanted !== got : wanted !== Number(got));
      if (want && (differs(want.dev, now.dev) || differs(want.ino, now.ino))) return undefined;
      led[index] = { at, dev: now.dev, ino: now.ino };
      groups.set(folder, [...(groups.get(folder) ?? []), { index, name }]);
    }
  } catch {
    return undefined;
  }
  const blocks: string[][] = new Array(paths.length);
  for (const [folder, names] of groups) {
    // -d: the folder itself, not what is in it; -e: its entries; -q: a name
    // is printed on one line, so a name with a newline in it cannot pass for
    // an entry; -f: in the order given; -i: the number of each.
    const result = run('/bin/ls', ['-ldeqfi', '--', ...names.map(each => each.name)], [], undefined, TIMEOUT_MS, folder);
    if (!answered(result)) return undefined;
    const read: string[][] = [];
    const numbers: bigint[] = [];
    for (const line of result.stdout.split('\n')) {
      if (line === '') continue;
      const entry = /^ \d+: (.+)$/.exec(line);
      const listed = entry ? null : /^ *(\d+) [-dlbcps][-rwxsStT]{9}/.exec(line);
      if (entry) {
        if (read.length === 0) return undefined;
        // Whether an entry came from the folder or was put on the file does
        // not change whom it lets in, so that word is left out. It stays on
        // an entry whose rights are not printed (`rightsUnread`): two of
        // those are only taken for the same when both were handed down.
        read[read.length - 1].push(rightsUnread(entry[1]) ? entry[1].trimEnd() : entry[1].replace(/ inherited (allow|deny) /, ' $1 '));
      } else if (listed) {
        read.push([]);
        numbers.push(BigInt(listed[1]));
      } else {
        return undefined;
      }
    }
    if (read.length !== names.length) return undefined;
    for (const [at, each] of names.entries()) {
      if (numbers[at] !== led[each.index].ino) return undefined;
      blocks[each.index] = read[at];
    }
  }
  try {
    for (const each of led) {
      const now = fs.lstatSync(each.at, { bigint: true });
      if (now.dev !== each.dev || now.ino !== each.ino) return undefined;
    }
  } catch {
    return undefined;
  }
  return blocks;
}

// The words `ls` prints after "allow" or "deny" that are not rights: how an entry is handed down.
const HANDING_DOWN = new Set(['file_inherit', 'directory_inherit', 'limit_inherit', 'only_inherit']);

/**
 * macOS: an entry's kind and the words after it, read from the end, because
 * a name can hold either word, and spaces. No word after the kind is an
 * entry printed without one, not a right of that name.
 */
function kindAndWords(entry: string): { kind: string; words: string[] } | undefined {
  const bare = / (allow|deny) *$/.exec(entry);
  if (bare) return { kind: bare[1], words: [] };
  const full = / (allow|deny) ([^ ]+)$/.exec(entry);
  return full ? { kind: full[1], words: full[2].split(',') } : undefined;
}

/**
 * macOS: whether `ls` printed no right for this entry. `chmod` has no word
 * for such rights either, so it cannot write the entry back ("No
 * permissions specified").
 */
function rightsUnread(entry: string): boolean {
  const read = kindAndWords(entry);
  return !read || read.words.every(word => HANDING_DOWN.has(word));
}

// macOS: reads and sets a file's stored list itself, through descriptors,
// with the system's own calls (`acl_get_fd_np`, `acl_set_fd_np`). The system
// Ruby has a library that makes such calls (Fiddle). Each entry is read and
// written as its 24 stored bytes: the id it names, its kind and flags, its
// rights. A list's own flags go first when it has any.
const STORED_LIST = import.meta.env?.VSCODE_BROWSER_EXT ? '' : [
  "require 'fiddle'",
  'c = Fiddle.dlopen(nil)',
  'I, P, L = Fiddle::TYPE_INT, Fiddle::TYPE_VOIDP, Fiddle::TYPE_SSIZE_T',
  "get = Fiddle::Function.new(c['acl_get_fd_np'], [I, I], P)",
  "set = Fiddle::Function.new(c['acl_set_fd_np'], [I, P, I], I)",
  "size = Fiddle::Function.new(c['acl_size'], [P], L)",
  "ext = Fiddle::Function.new(c['acl_copy_ext_native'], [P, P, L], L)",
  "int = Fiddle::Function.new(c['acl_copy_int_native'], [P], P)",
  "init = Fiddle::Function.new(c['acl_init'], [I], P)",
  'MAGIC = 0x012cc16d',
  // clear: every entry off descriptor 3, then read back as read 1 does. A refusal of either step is status 3, and 4
  // where the removal was refused because the volume keeps no lists (ENOTSUP, EOPNOTSUPP) and there is no list.
  'r = 1',
  'k = nil',
  "if ARGV[0] == 'clear'",
  '  r = 3',
  '  k = [45, 102].include?(Fiddle.last_error) ? 4 : 3 unless set.call(3, init.call(0), 0x100).zero?',
  "  ARGV.replace(['read', '1'])",
  'end',
  // bare KIND NAME: NAME made in the folder at descriptor 3 with nothing that folder hands down, as a directory of mode
  // 0700 or an empty file of mode 0600 given, as it is made, a list of no entries that takes nothing from the folder
  // (mkdirx_np, openx_np), looked up through this thread's own working folder. Then what was made, a file through the
  // descriptor that made it, a directory opened by its name without following a link: its device, number and owner,
  // and its list as read 1 prints it; status 1 where that is not this account's, of the mode it was made with, or a
  // file with another name too. exists where the name is taken, status 3 where the system refuses this account the
  // name there.
  "if ARGV[0] == 'bare'",
  "  exit 1 unless ARGV.length == 3 && %w[directory file].include?(ARGV[1]) && ARGV[2] =~ /\\A[^\\/]{1,255}\\z/ && !%w[. ..].include?(ARGV[2])",
  "  d = ARGV[1] == 'directory'",
  `  nothing = int.call(Fiddle::Pointer[[MAGIC].pack('V') + "\\0" * 32 + [0, 1 << 17].pack('VV')])`,
  "  s = Fiddle::Function.new(c['filesec_init'], [], P).call",
  '  exit 1 if nothing.null? || s.null?',
  "  prop = Fiddle::Function.new(c['filesec_set_property'], [P, I, P], I)",
  "  exit 1 unless prop.call(s, 4, [d ? 0o700 : 0o600].pack('S')).zero? && prop.call(s, 5, [nothing.to_i].pack('J')).zero?",
  "  here = Fiddle::Function.new(c['pthread_fchdir_np'], [I], I)",
  '  exit 1 unless here.call(3).zero?',
  "  if d then m = Fiddle::Function.new(c['mkdirx_np'], [P, P], I).call(ARGV[2], s); e = Fiddle.last_error",
  // O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC
  "  else o = Fiddle::Function.new(c['openx_np'], [P, I, P], I).call(ARGV[2], 0x1000b01, s); e = Fiddle.last_error; m = o < 0 ? -1 : 0",
  '  end',
  // Where the thread's working folder cannot be given back, nothing more is done in it.
  '  exit 1 unless here.call(-1).zero?',
  '  if m != 0',
  "    if e == 17 then puts 'exists'; exit 0 end",
  '    exit([1, 13].include?(e) ? 3 : 1)',
  '  end',
  // O_DIRECTORY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC
  "  o = Fiddle::Function.new(c['openat'], [I, P, I], I).call(3, ARGV[2], 0x1100104) if d",
  '  exit 1 if o < 0',
  '  st = IO.for_fd(o, autoclose: false).stat',
  '  exit 1 unless st.uid == Process.euid && (st.mode & 0o7777) == (d ? 0o700 : 0o600) && (d || st.nlink == 1)',
  '  puts "#{st.dev & 0xffffffffffffffff} #{st.ino} #{st.uid}"',
  // Its list is then read as read 1 reads descriptor 3.
  "  exit 1 unless Fiddle::Function.new(c['dup2'], [I, I], I).call(o, 3) == 3",
  "  ARGV.replace(['read', '1'])",
  'end',
  "if ARGV[0] == 'read'",
  '  ARGV[1].to_i.times do |i|',
  '    acl = get.call(3 + i, 0x100)',
  '    if acl.null?',
  // No list is ENOENT, also on a volume that keeps none. Anything else is no answer.
  '      exit r unless Fiddle.last_error == 2',
  "      puts '-'",
  '      next',
  '    end',
  '    exit 3 if k',
  '    n = size.call(acl)',
  '    exit 1 if n < 44',
  '    b = Fiddle::Pointer.malloc(n)',
  '    w = ext.call(b, acl, n)',
  '    exit 1 if w < 44',
  '    raw = b[0, w]',
  "    count, flags = raw[36, 4].unpack1('V'), raw[40, 4].unpack1('V')",
  // The layout this reads: a tag, two unused ids, the count, the list's flags, the entries.
  "    exit 1 unless raw[0, 4].unpack1('V') == MAGIC && w == 44 + 24 * count && raw[4, 32] == \"\\0\" * 32",
  '    words = []',
  "    words << format('flags:%08x', flags) unless flags.zero?",
  "    count.times { |k| words << raw[44 + 24 * k, 24].unpack1('H*') }",
  "    puts(words.empty? ? '-' : words.join(' '))",
  '  end',
  '  exit k if k',
  "elsif ARGV[0] == 'ids'",
  // The ids the system names a group and an account by in an entry. Looked up only here: other starts do not need the calls.
  "  [['mbr_gid_to_uuid', ARGV[1]], ['mbr_uid_to_uuid', ARGV[2]]].each do |call, id|",
  '    u = Fiddle::Pointer.malloc(16)',
  '    exit 1 unless Fiddle::Function.new(c[call], [I, P], I).call(id.to_i, u).zero?',
  "    puts u[0, 16].unpack1('H*')",
  '  end',
  // The volume descriptor 3 is on, as fstatfs64 fills struct statfs64 on both architectures: its flags at 64
  // (0x1000: local), the name of its kind at 72, its mount point at 88. Another layout is no answer.
  "elsif ARGV[0] == 'kind'",
  '  s = Fiddle::Pointer.malloc(4096)',
  "  exit 1 unless Fiddle::Function.new(c['fstatfs64'], [I, P], I).call(3, s).zero?",
  '  n = s[72, 16].index("\\0")',
  "  exit 1 unless n && s[88, 1] == '/' && s[72, n] =~ /\\A[a-z0-9_]{1,15}\\z/",
  "  puts \"#{s[72, n]} #{(s[64, 4].unpack1('V') & 0x1000).zero? ? 0 : 1}\"",
  // The same volume: the account that mounted it at 56, and whether it ignores owners (0x00200000 in its flags).
  "elsif ARGV[0] == 'mounted'",
  '  s = Fiddle::Pointer.malloc(4096)',
  "  exit 1 unless Fiddle::Function.new(c['fstatfs64'], [I, P], I).call(3, s).zero? && s[88, 1] == '/'",
  "  puts \"#{s[56, 4].unpack1('V')} #{(s[64, 4].unpack1('V') & 0x00200000).zero? ? 0 : 1}\"",
  'else',
  // Only `write` comes here: any other word sets no list.
  "  exit 1 unless ARGV == ['write']",
  '  flags = 0',
  '  entries = []',
  '  STDIN.read.split("\\n").each do |line|',
  '    next if line.empty?',
  '    if line =~ /\\Aflags:([0-9a-f]{8})\\z/ then flags = $1.to_i(16)',
  "    elsif line =~ /\\A[0-9a-f]{48}\\z/ then entries << [line].pack('H*')",
  '    else exit 1',
  '    end',
  '  end',
  // A list with nothing in it reads back as no list (measured).
  '  acl = if entries.empty? && flags.zero?',
  '    init.call(0)',
  '  else',
  "    int.call(Fiddle::Pointer[[MAGIC].pack('V') + \"\\0\" * 32 + [entries.length, flags].pack('VV') + entries.join])",
  '  end',
  '  exit 1 if acl.null?',
  '  exit(set.call(3, acl, 0x100).zero? ? 0 : 1)',
  'end'
].join('\n');

/** What a save says where entries read by name that let accounts in were left out. */
const ALLOWS_NOT_KEPT = "Access-control entries that let accounts in were not kept on the database's new file.";

/** The first line of the runtime's script (`natives/access-entries.js`). */
const RUNTIME_STARTED = 'started\n';

/**
 * The bundled runtime's script (`natives/access-entries.js`, whose library
 * makes the system's calls) with these arguments and descriptors, without the
 * line it starts with; undefined where it is not started or does not say it
 * started.
 */
function onRuntime(args: string[], descriptors: number[], input?: string): SpawnSyncReturns<string> | undefined {
  const binary = runtimeWriteLock.binary;
  if (binary === null) return undefined;
  // The runtime is started for this as for a save's lock, and waited for no
  // longer than a lock waits for it (`runtimeWriteLock.ts`). Passed over, it
  // counts as a program that gave no answer (`readTwice`), never as more than
  // a start of it would.
  if (runtimeScriptPassedOver()) {
    starts.made++;
    return undefined;
  }
  // `natives/<platform>/tjs`: the script is in `natives/`, the library beside the binary.
  const library = binary.replace(/[^/]+$/, process.platform === 'darwin' ? 'query-plan.dylib' : 'query-plan.so');
  const result = run(binary, ['run', binary.replace(/[^/]+\/[^/]+$/, 'access-entries.js'), library, ...args], descriptors, input,
    Math.min(TIMEOUT_MS, runtimeWriteLock.answerWaitMs));
  // Its first line says that it started, before it uses a descriptor.
  const started = typeof result.stdout === 'string' && result.stdout.startsWith(RUNTIME_STARTED);
  // Not even that within the wait: silent, for a save's lock as well.
  if (!started && (result.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT') runtimeSaidNothing();
  // Started and then no answer within it: passed over for the lists, until one has answered in the background.
  if (started && (result.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT') runtimeScriptFailed();
  return started ? { ...result, stdout: result.stdout.slice(RUNTIME_STARTED.length) } : undefined;
}

/**
 * Starts the programs that read and set a stored list (macOS) with these
 * arguments and descriptors, and gives back the first answer: the bundled
 * runtime's script where there is a runtime, then the system Ruby. Both print
 * the same words.
 */
function storedList(args: string[], descriptors: number[], input?: string): SpawnSyncReturns<string> | undefined {
  // 3 and 4: the program ran and the system refused it (`clear` only); no other program is asked.
  const given = (result: SpawnSyncReturns<string> | undefined): boolean =>
    result !== undefined && (answered(result) || (!result.error && (result.status === 3 || result.status === 4)));
  const runtime = onRuntime(args, descriptors, input);
  if (given(runtime)) {
    entryPrograms.answered++;
    return runtime;
  }
  if ((runtime?.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT') entryPrograms.silent++;
  // No gems: the script needs none, and loading them takes most of the start.
  const ruby = run('/usr/bin/ruby', ['--disable=gems', '-e', STORED_LIST, ...args], descriptors, input);
  return given(ruby) ? ruby : undefined;
}

/** The lists a stored-list program printed, one line for each of `count` files; undefined when that is not what it printed. */
function listsOf(result: SpawnSyncReturns<string> | undefined, count: number): string[][] | undefined {
  const lines = result?.status === 0 ? result.stdout.split('\n').filter(line => line !== '') : [];
  if (lines.length !== count) return undefined;
  const lists = lines.map(line => (line === '-' ? [] : line.split(' ')));
  return lists.every(list => list.every(entry => /^(flags:[0-9a-f]{8}|[0-9a-f]{48})$/.test(entry))) ? lists : undefined;
}

export const macStoredListTools: AccessEntryTools | null = import.meta.env?.VSCODE_BROWSER_EXT ? null : {
  readsByDescriptor: true,
  read(files) {
    return listsOf(storedList(['read', String(files.length)], files.map(file => file.fd)), files.length)?.map((list, index) => beyondItsMode(list, files[index].fd));
  },
  clear(fd) {
    const result = storedList(['clear'], [fd]);
    const left = result?.status === 3 ? false : result?.status === 4 ? null : listsOf(result, 1)?.[0];
    return left ? beyondItsMode(left, fd) : left;
  },
  bare(folder, name, kind) {
    const result = storedList(['bare', kind, name], [folder]);
    if (result?.status === 3) return 'refused';
    const lines = result?.status === 0 ? result.stdout.split('\n') : [];
    if (lines.length === 2 && lines[0] === 'exists' && lines[1] === '') return 'exists';
    const head = lines.length === 3 && lines[2] === '' ? /^(\d{1,20}) (\d{1,20}) (\d{1,10})$/.exec(lines[0]) : null;
    const list = head ? listsOf({ ...result!, stdout: `${lines[1]}\n` }, 1)?.[0] : undefined;
    if (!head || !list) return undefined;
    // A list's own flags let no account in.
    return { dev: BigInt(head[1]), ino: BigInt(head[2]), uid: BigInt(head[3]), bare: list.every(word => word.startsWith('flags:')) };
  },
  write(fd, entries) {
    return storedList(['write'], [fd], `${entries.join('\n')}\n`) !== undefined;
  },
  ids(gid, uid) {
    const result = storedList(['ids', String(gid), String(uid)], []);
    const [group = '', user = '', ...more] = result ? result.stdout.split('\n').filter(line => line !== '') : [];
    return more.length === 0 && /^[0-9a-f]{32}$/.test(group) && /^[0-9a-f]{32}$/.test(user) ? { group, user } : undefined;
  },
  // The bundled runtime alone reads a list by name in one look with the file's device and number (`at`).
  readAt(folderFd, name, dev, ino) {
    const result = onRuntime(['at', name, String(BigInt.asUintN(64, dev)), String(BigInt.asUintN(64, ino))], [folderFd]);
    const lines = result?.status === 0 ? result.stdout.split('\n') : [];
    if (lines.length === 2 && lines[0] === 'changed' && lines[1] === '') return 'changed';
    const head = lines.length === 3 && lines[2] === '' ? /^(\d{1,10}) (\d{1,10}) (\d{1,10})$/.exec(lines[0]) : null;
    const list = head ? listsOf({ ...result!, stdout: `${lines[1]}\n` }, 1)?.[0] : undefined;
    const mode = head ? 0o100000n | (BigInt(head[3]) & 0o7777n) : 0n;
    return head && list ? { uid: BigInt(head[1]), gid: BigInt(head[2]), mode, list: onlyItsMode(list, mode, false) ? [] : list } : undefined;
  }
};

/** What `madeBare` made: its device (as an unsigned 64-bit number), number and owner, and whether its list, read through it, has no entry. */
export interface MadeBare { dev: bigint; ino: bigint; uid: bigint; bare: boolean }

/**
 * macOS: makes `name` in the folder open at `folder` with nothing that
 * folder hands down, as a directory of mode 0700 or an empty file of mode
 * 0600, given as it is made a list of no entries that takes nothing from the
 * folder (`bare` of the stored-list programs). An entry the folder hands
 * down is then never on it, at any moment,
 * and no other account can give it one. Answers what is then at the
 * name (never followed): its device (as an unsigned 64-bit number), number
 * and owner, and whether its list, read through a descriptor of it, has no
 * entry (a server that hands entries down whatever is asked can give it
 * some); 'exists' where the name is taken; 'refused' where the system
 * refuses this account the name there; undefined where no program answers or
 * the programs are turned off, and the caller makes it as before.
 */
export function madeBare(folder: number, name: string, kind: 'directory' | 'file'): MadeBare | 'exists' | 'refused' | undefined {
  if (import.meta.env?.VSCODE_BROWSER_EXT || process.platform !== 'darwin') return undefined;
  return storedTools()?.bare?.(folder, name, kind);
}

/**
 * `madeBare` for a directory named as mkdtemp names one: `prefix` and six
 * letters or digits, made under another such name where one is taken, eight
 * times at most. Its name in that folder with the answer, 'refused', or
 * undefined.
 */
export function madeBareDirectory(folder: number, prefix: string): (MadeBare & { name: string }) | 'refused' | undefined {
  if (import.meta.env?.VSCODE_BROWSER_EXT) return undefined;
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const { randomInt } = require('crypto') as typeof import('node:crypto');
  for (let attempt = 0; attempt < 8; attempt++) {
    const name = prefix + Array.from({ length: 6 }, () => letters[randomInt(letters.length)]).join('');
    const answer = madeBare(folder, name, 'directory');
    if (answer !== 'exists') return typeof answer === 'object' ? { name, ...answer } : answer;
  }
  return undefined;
}

/** How often `emptyThroughDescriptor` answered; read by tests. */
export const directoryReads = { answered: 0 };

/**
 * Whether the directory open at `fd` has nothing in it but `.` and `..`,
 * read through that descriptor, never by its name: on Linux through
 * `/proc/self/fd`, elsewhere by the bundled runtime (`empty`). Undefined
 * where neither answers.
 */
export function emptyThroughDescriptor(fs: Pick<typeof import('fs'), 'opendirSync'>, fd: number): boolean | undefined {
  let empty: boolean | undefined;
  if (process.platform === 'linux') {
    try {
      const listing = fs.opendirSync(`/proc/self/fd/${fd}`);
      try {
        empty = listing.readSync() === null;
      } finally {
        listing.closeSync();
      }
    } catch {
      // Left to the runtime.
    }
  }
  if (empty === undefined && !import.meta.env?.VSCODE_BROWSER_EXT) {
    const result = onRuntime(['empty'], [fd]);
    if (result?.status === 0 && /^[01]\n$/.test(result.stdout)) empty = result.stdout === '1\n';
  }
  if (empty !== undefined) directoryReads.answered++;
  return empty;
}

/** A volume's kind as the system names it ("apfs", "hfs", "msdos", "smbfs", "nfs", ...), and whether the system marks it local. */
export interface VolumeKind {
  kind: string;
  local: boolean;
}

/**
 * macOS: the kind of the volume the file or directory open at `fd` is on,
 * read through that descriptor by the programs that read stored lists.
 * Undefined where neither answers. Replaced by tests.
 */
export const volumeKinds: {
  of: (fd: number) => VolumeKind | undefined;
  mounted: (fd: number) => { by: number; ownersIgnored: boolean } | undefined;
  nfs4: (fds: number[]) => Array<boolean | undefined>;
  nfs4Changes: (fd: number) => 'others' | 'group' | 'none' | 'unreadable' | undefined;
} = {
  of(fd) {
    // The web build reads no volume.
    if (import.meta.env?.VSCODE_BROWSER_EXT) return undefined;
    const result = storedList(['kind'], [fd]);
    const read = result?.status === 0 ? /^([a-z0-9_]{1,15}) ([01])\n$/.exec(result.stdout) : null;
    return read ? { kind: read[1], local: read[2] === '1' } : undefined;
  },
  // macOS: the id of the account that mounted the volume the file or directory open at `fd` is on, and whether that volume
  // ignores owners (each account that reaches it is the owner of what is on it), read through that descriptor as `of` reads
  // its kind. Undefined where neither program answers.
  mounted(fd) {
    if (import.meta.env?.VSCODE_BROWSER_EXT) return undefined;
    const result = storedList(['mounted'], [fd]);
    const read = result?.status === 0 ? /^([0-9]{1,10}) ([01])\n$/.exec(result.stdout) : null;
    return read && Number(read[1]) <= 0xffffffff ? { by: Number(read[1]), ownersIgnored: read[2] === '1' } : undefined;
  },
  // Linux: whether each directory at `fds` (at most nine) has an NFSv4 access list, as the bundled runtime reads it; undefined without an answer.
  nfs4(fds) {
    const result = import.meta.env?.VSCODE_BROWSER_EXT ? undefined : onRuntime(['nfs4', String(fds.length)], fds);
    const lines = result?.status === 0 ? result.stdout.split('\n') : [];
    return fds.map((_fd, index) => (lines.length === fds.length + 1 && /^[+-]$/.test(lines[index]) ? lines[index] === '+' : undefined));
  },
  // Linux: whom the NFSv4 access list of the directory at `fd` lets change it besides its owner, as the bundled runtime reads it
  // (`changes` in natives/access-entries.js): another principal, only its group, or no one, also where it has no list; 'unreadable'
  // where the system did not give the list; undefined without an answer.
  nfs4Changes(fd) {
    if (import.meta.env?.VSCODE_BROWSER_EXT) return undefined;
    const result = onRuntime(['changes', '1'], [fd]);
    const read = result?.status === 0 ? /^([-g+?])\n$/.exec(result.stdout) : null;
    return read ? ({ '+': 'others', g: 'group', '-': 'none', '?': 'unreadable' } as const)[read[1] as '+' | 'g' | '-' | '?'] : undefined;
  }
};

/**
 * Switches for tests. `use`: the programs a save uses; `undefined` is this
 * platform's own, `null` none (nothing is read or set, as on Windows).
 * `storedLists`: `false` keeps macOS to `ls` and `chmod`, as where there is
 * no Ruby.
 */
export const accessEntryTools: { use: AccessEntryTools | null | undefined; storedLists?: boolean } = { use: undefined };

/** The programs that list a folder's entries by its name. */
function folderTools(): AccessEntryTools | null {
  if (accessEntryTools.use !== undefined) return accessEntryTools.use;
  return process.platform === 'linux' ? linuxTools : process.platform === 'darwin' ? macTools : null;
}

/**
 * The programs that carry a file's entries over, in the order they are
 * tried. On macOS the stored list is copied through descriptors first, and
 * `ls` and `chmod` only when that gives no answer.
 */
function fileTools(): Array<AccessEntryTools | null> {
  if (accessEntryTools.use !== undefined) return [accessEntryTools.use];
  if (process.platform === 'linux') return [linuxTools];
  if (process.platform !== 'darwin') return [];
  return accessEntryTools.storedLists === false ? [macTools] : [macStoredListTools, macTools];
}

/** The first of those programs that reads through descriptors. */
const storedTools = (): AccessEntryTools | null | undefined => fileTools().find(each => each?.readsByDescriptor);

const same = (left: readonly string[] | undefined, right: readonly string[]): boolean =>
  left !== undefined && left.length === right.length && left.every((entry, index) => entry === right[index]);

// What lets an account add, remove or rename what is in a folder, remove the
// folder, or give itself any of that.
const CHANGES_A_FOLDER = new Set(['add_file', 'add_subdirectory', 'delete_child', 'delete', 'write', 'append', 'writesecurity', 'chown']);

// The same as stored: those rights, and the generic ones for every right and
// for writing (LIST_CHANGES_A_FOLDER in src/runtime/query-plan.c).
const STORED_CHANGES_A_FOLDER = 0x4 | 0x10 | 0x20 | 0x40 | 0x1000 | 0x2000 | (1 << 21) | (1 << 23);

/** A folder, or a file that is not a link, and where given the device and number it must have. */
interface Listed { path: string; folder: boolean; dev?: bigint; ino?: bigint }

/**
 * macOS: the stored entries of each of `items` that was opened, is the one
 * its device and number give, and whose list a program here read.
 */
function storedEntriesOf(items: readonly Listed[]): Map<Listed, string[]> {
  const read = new Map<Listed, string[]>();
  const tools = items.length > 0 ? storedTools() : undefined;
  if (!tools) return read;
  const fs = require('fs') as typeof import('fs');
  const { O_RDONLY, O_DIRECTORY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  // The runtime's script takes nine descriptors at most.
  for (let at = 0; at < items.length; at += 9) {
    const opened: Array<AccessEntryFile & { item: Listed }> = [];
    try {
      for (const item of items.slice(at, at + 9)) {
        const { path } = item;
        try {
          opened.push({ fd: fs.openSync(path, O_RDONLY | O_NOFOLLOW | (item.folder ? O_DIRECTORY : O_NONBLOCK)), path, item });
        } catch {
          try {
            // O_SEARCH: also a folder this account may not read.
            if (item.folder) opened.push({ fd: fs.openSync(path, 0x40100000 | O_NOFOLLOW), path, item });
          } catch {
            // No answer about this one.
          }
        }
      }
      const lists = opened.length > 0 ? tools.read(opened) : undefined;
      lists?.forEach((list, index) => {
        const { fd, item } = opened[index];
        const { dev, ino } = fs.fstatSync(fd, { bigint: true });
        if ((item.dev ?? dev) === dev && (item.ino ?? ino) === ino) read.set(item, list.filter(entry => /^[0-9a-f]{48}$/.test(entry)));
      });
    } finally {
      for (const each of opened) closeHere(fs, each.fd);
    }
  }
  return read;
}

/**
 * macOS: those of `folders` whose stored list has an entry that allows a
 * right that changes a folder (`foldersOthersMayChange`).
 */
function storedAsChangeable(folders: readonly string[], appliesToItself: boolean): string[] {
  return [...storedEntriesOf(folders.map(path => ({ path, folder: true })))].filter(([, list]) => list.some(entry => (storedWord(entry, 32) & 0x0f) === 1
    && !(appliesToItself && (storedWord(entry, 32) & ONLY_INHERIT) !== 0)
    && (storedWord(entry, 40) & STORED_CHANGES_A_FOLDER) !== 0)).map(([{ path }]) => path);
}

// The stored generic rights, for every right and for writing, and what both
// stand for besides reading and running (KAUTH_VNODE_GENERIC_WRITE_BITS in
// sys/kauth.h), in the words `ls` has for a file's rights.
const GENERIC_CHANGES = (1 << 21) | (1 << 23);
const GENERIC_CHANGES_WORDS = 'write,append,delete,delete_child,writeattr,writeextattr,writesecurity';

/**
 * macOS: `lists`, what `ls` printed for each of `items`, with the generic
 * rights in it, which `ls` has no word for, given as the rights they stand
 * for. The stored list is read of an item with an entry `ls` printed rights
 * for (on a folder one that allows: one that refuses plays no part there); it
 * has the same entries in the same order. Where nothing reads it, what `ls`
 * printed stays, and so does an entry without a printed right
 * (`rightsUnread`). Undefined for an item whose two lists do not match: it
 * was changed in between, or what an entry names cannot be told.
 */
function withGenericRights(items: readonly Listed[], lists: ReadonlyArray<string[] | undefined>): Array<string[] | undefined> {
  const stored = storedEntriesOf(items.filter(({ folder }, index) => lists[index]?.some(entry => {
    const read = kindAndWords(entry);
    return read && !rightsUnread(entry) && !read.words.includes('only_inherit') && (!folder || read.kind === 'allow');
  })));
  return items.map((item, index) => {
    const list = lists[index];
    const own = stored.get(item);
    const changes = own?.map(entry => (storedWord(entry, 40) & GENERIC_CHANGES) !== 0);
    if (!list || !own || !changes!.includes(true)) return list;
    if (own.length !== list.length || own.some((entry, at) => kindAndWords(list[at])?.kind !== ({ 1: 'allow', 2: 'deny' } as Record<number, string>)[storedWord(entry, 32) & 0x0f])) return undefined;
    return list.map((entry, at) => (changes![at] && !rightsUnread(entry) ? `${entry},${GENERIC_CHANGES_WORDS}` : entry));
  });
}

/**
 * macOS: the folders among these that an entry lets an account change, or
 * `undefined` when that cannot be told. An entry leaves a folder's mode as
 * it is, so the mode does not show it. Which account an entry names is not
 * worked out: any entry that allows such a right counts. An entry that
 * refuses, or allows reading only, does not count: macOS itself puts
 * "everyone deny delete" on home folders. One that is only handed down
 * (`only_inherit`) counts too, since the folders and files a save makes in
 * the folder get it; with `appliesToItself` it does not, as the runtime
 * library reads a list for what the folder lets others do to it
 * (list_allows in src/runtime/query-plan.c). `ls` has no word for a generic
 * right, so a folder with an entry it prints as allowing only other rights
 * is judged by its stored list as well.
 */
export function foldersOthersMayChange(folders: readonly string[], appliesToItself = false): string[] | undefined {
  const tools = folderTools();
  if (!tools || folders.length === 0) return [];
  // One start of `ls` lists all of them, by their names.
  const read = tools.readsByDescriptor ? undefined : tools.read(folders.map(folder => ({ fd: -1, path: folder })));
  if (!read) return undefined;
  const allowsOther: string[] = [];
  const changeable = new Set(folders.filter((folder, index) => {
    const allowing = read[index].filter(entry => {
      const rights = kindAndWords(entry);
      return !rights || (rights.kind === 'allow' && !(appliesToItself && rights.words.includes('only_inherit')));
    });
    // An entry this does not read counts, and so does one that allows
    // rights `ls` does not print.
    if (allowing.some(entry => rightsUnread(entry) || kindAndWords(entry)!.words.some(right => CHANGES_A_FOLDER.has(right)))) return true;
    if (allowing.length > 0) allowsOther.push(folder);
    return false;
  }));
  for (const folder of storedAsChangeable(allowsOther, appliesToItself)) changeable.add(folder);
  return folders.filter(folder => changeable.has(folder));
}

// What lets an account change what a file holds, or give itself that.
const CHANGES_A_FILE = new Set(['write', 'append', 'writesecurity', 'chown']);

/**
 * macOS: whether an entry lets an account change `file`, as
 * foldersOthersMayChange reads a folder's (any account, an entry this does
 * not read counting, and a generic right as what it stands for); false where
 * that cannot be told. Elsewhere false: on Linux an entry that lets another
 * account write shows in the group bits.
 */
export function othersMayWriteFile(file: string): boolean {
  const tools = folderTools();
  if (!tools || tools.readsByDescriptor || process.platform !== 'darwin') return false;
  const lets = (entries: readonly string[] | undefined): boolean => entries?.some(entry => {
    const rights = kindAndWords(entry);
    if (!rights) return true;
    return rights.kind === 'allow' && (rightsUnread(entry) || rights.words.some(right => CHANGES_A_FILE.has(right)));
  }) ?? false;
  const printed = tools.read([{ fd: -1, path: file }])?.[0];
  return lets(printed) || lets(withGenericRights([{ path: file, folder: false }], [printed])[0]);
}

/** Said once: on Linux, no program here could read a database's access list. */
export const listNotRead = { said: false };

/**
 * Whether the account `owner` may change the database at `databasePath`,
 * whose stats are `database`, as the system decides it: by the first class
 * that applies to the account, which then decides alone. The classes are the
 * file's owner, then an account an entry names, then the groups (the file's
 * group, and on Linux the groups its list names) where the account is in one
 * of them, then everyone else. So write for everyone does not let in an
 * account whose group may not write. Membership is as the system answers it
 * (`groupMembership`).
 *
 * Linux: the file is opened and must be the one `database` describes;
 * otherwise nothing is allowed. Its list is read through that descriptor. Where the file has entries beyond its mode, every one for an
 * account other than its owner, or for a group, counts only within the
 * list's mask. Where nothing answers, the mode decides as for a file without
 * entries, and the log says so once.
 *
 * macOS: the list is read first, from inside the database's folder, and only
 * where the listing is of the file `database` describes; otherwise nothing
 * is allowed. For each right that changes a file, the first entry that names
 * the account or a group it is in, and that right, decides it. An entry
 * whose name this cannot place counts where it refuses and not where it
 * allows. A generic right, which `ls` does not print, counts as the rights it
 * stands for (`withGenericRights`). Where no entry allows a change, the mode
 * decides, unless an entry refused writing or appending. A list that gives no
 * answer, asked three times, allows nothing, and the mode does not decide
 * either: the list may refuse the account.
 *
 * Whether the account is in a group gets no answer where a program fails
 * three times (`groupMembership`); then the account may be in either class,
 * and write counts only where every class it may be in lets it write: its
 * group's and everyone's (a database of mode 0666 lets it, 0664 does not).
 */
/**
 * macOS: the group of every account, by the name an entry gives it and by the id `ls` prints where it cannot
 * look that name up. The kernel takes every account to be in it without asking (kauth_cred_ismember_guid,
 * KAUTH_WKG_EVERYBODY in xnu's bsd/kern/kern_credential.c), while dsmemberutil answers that an account the
 * directory does not place at that moment is in no group, this one included.
 */
const EVERYONE = new Set(['group:everyone', 'ABCDEFAB-CDEF-ABCD-EFAB-CDEF0000000C']);

export function mayChangeFile(databasePath: string, database: import('fs').Stats, owner: number, platform: string = process.platform, how?: { byModeAlone?: boolean }): boolean {
  const fs = require('fs') as typeof import('fs');
  const tools = folderTools();
  const member = (gid: number): boolean | undefined => groupMembership.has(owner, gid, platform);
  const byMode = (): boolean => {
    if (owner === database.uid) return (database.mode & 0o200) !== 0;
    const group = (database.mode & 0o020) !== 0;
    const others = (database.mode & 0o002) !== 0;
    // Whether the account is in the group matters only where the two differ,
    // and without an answer neither class can be taken for its own.
    if (group === others) return group;
    const inGroup = member(database.gid);
    return inGroup === undefined ? false : inGroup ? group : others;
  };
  if (platform === 'linux') {
    let entries: readonly string[] | undefined;
    // The file at the path must be the one `database` describes, also where
    // its mode alone decides. `O_PATH` (Linux): it is named, not read.
    let fd: number;
    try {
      fd = fs.openSync(databasePath, (tools?.opens ?? (process.platform === 'linux' ? 0o10000000 : fs.constants.O_RDONLY)) | fs.constants.O_NONBLOCK);
    } catch {
      return false;
    }
    try {
      const opened = fs.fstatSync(fd);
      if (opened.dev !== database.dev || opened.ino !== database.ino) return false;
      if (tools?.readsByDescriptor) {
        try {
          entries = tools.read([{ fd, path: databasePath }])?.[0];
        } catch {
          entries = undefined;
        }
      }
    } finally {
      closeHere(fs, fd);
    }
    if (!entries) {
      if (!listNotRead.said) {
        listNotRead.said = true;
        console.warn('[SQLite Explorer] Whether another account may change a database was read from its mode alone: no program here could read its access-control entries.');
      }
      // The mode's group bits are the list's mask where the file has a list,
      // and an entry may refuse an account the mode lets in: the caller is
      // told that the mode alone decided.
      if (how) how.byModeAlone = true;
      return byMode();
    }
    const writes = new Map<string, boolean>();
    for (const line of entries) {
      const entry = /^(user|group|mask|other):(\d*):[r-]([w-])[x-]$/.exec(line);
      if (entry) writes.set(`${entry[1]}:${entry[2]}`, entry[3] === 'w');
    }
    const mask = writes.get('mask:') ?? true;
    if (owner === database.uid) return writes.get('user:') ?? false;
    const own = writes.get(`user:${owner}`);
    if (own !== undefined) return own && mask;
    const groups: Array<[number, boolean]> = [[database.gid, writes.get('group:') ?? false]];
    for (const [key, write] of writes) {
      const named = /^group:(\d+)$/.exec(key);
      if (named) groups.push([Number(named[1]), write]);
    }
    // A group that may write, then one that may not: either decides for an
    // account in it. A group whose membership gets no answer may be the
    // account's: everyone's write then counts only where each such group's
    // entry lets it write too, within the mask.
    let unanswered = false;
    let unansweredWrite = true;
    for (const [gid, write] of [...groups.filter(each => each[1]), ...groups.filter(each => !each[1])]) {
      const inGroup = member(gid);
      if (inGroup === true) return write && mask;
      if (inGroup === undefined) {
        unanswered = true;
        unansweredWrite &&= write;
      }
    }
    return (writes.get('other:') ?? false) && (!unanswered || (unansweredWrite && mask));
  }
  if (platform === 'darwin' && tools && !tools.readsByDescriptor) {
    let at: string;
    try {
      at = fs.realpathSync(databasePath);
    } catch {
      return false;
    }
    const isDatabase = (): boolean => {
      try {
        const now = fs.lstatSync(at);
        return now.dev === database.dev && now.ino === database.ino;
      } catch {
        return false;
      }
    };
    if (!isDatabase()) return false;
    // A listing that gives no answer, or names an entry's account or group
    // only by its number or identifier (`ls` could not look its name up), is
    // made again, three times in all, a moment apart: on a busy system a
    // start or a lookup fails now and then and succeeds when made again.
    const unnamed = (entry: string): boolean => {
      const principal = / (allow|deny)( |$)/.exec(entry);
      const named = principal ? /^(user|group):(.+)$/.exec(entry.slice(0, principal.index)) : null;
      return !named || /^\d+$/.test(named[2]);
    };
    let entries: readonly string[] | undefined;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ANSWER_RETRY_MS[attempt - 1]);
      entries = (tools === macTools ? listedByLs([at], [database]) : tools.read([{ fd: -1, path: at }]))?.[0];
      if (!entries && !isDatabase()) return false;
      if (entries && !entries.some(unnamed)) break;
    }
    [entries] = withGenericRights([{ path: at, folder: false, dev: BigInt(database.dev), ino: BigInt(database.ino) }], [entries && [...entries]]);
    // A list that gave no answer may refuse the account: nothing is allowed.
    if (!entries) return false;
    const settled = new Map<string, 'allow' | 'deny'>();
    const names = new Map<string, boolean | undefined>();
    const appliesTo = (principal: string): boolean | undefined => {
      if (!names.has(principal)) {
        const named = /^(user|group):(.+)$/.exec(principal);
        let applies: boolean | undefined;
        // A name `ls` gave as a number is taken as that number where nothing has that name.
        const number = named && /^\d+$/.test(named[2]) ? Number(named[2]) : undefined;
        if (EVERYONE.has(principal)) applies = true;
        else if (named?.[1] === 'group') {
          applies = groupMembership.hasNamed(owner, named[2]);
          if (applies === undefined && number !== undefined) applies = groupMembership.has(owner, number, platform);
        } else if (named) {
          for (let attempt = 0; attempt < 3 && applies === undefined; attempt++) {
            if (attempt > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ANSWER_RETRY_MS[attempt - 1]);
            const said = run('/usr/bin/id', ['-u', '--', named[2]], []);
            if (answered(said) && /^\d+\n?$/.test(said.stdout)) applies = Number(said.stdout) === owner;
            else if ((said.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT') break;
          }
          if (applies === undefined && number !== undefined) applies = number === owner;
        }
        names.set(principal, applies);
      }
      return names.get(principal);
    };
    for (const entry of entries) {
      const read = / (allow|deny) ([^ ]+)$/.exec(entry);
      if (!read) continue;
      const rights = read[2].split(',').filter(right => CHANGES_A_FILE.has(right) && !settled.has(right));
      if (rights.length === 0) continue;
      const applies = appliesTo(entry.slice(0, read.index));
      // A name this cannot place may be the account's: it refuses, and does not allow.
      if (applies === true || (applies === undefined && read[1] === 'deny')) {
        for (const right of rights) settled.set(right, read[1] as 'allow' | 'deny');
      }
    }
    if ([...settled.values()].includes('allow')) return true;
    if (settled.get('write') === 'deny' || settled.get('append') === 'deny') return false;
  }
  return byMode();
}

/**
 * The `default:` lines of each of `count` directories in what
 * `getfacl -c -p -n -E` printed for them, one list per directory, or
 * undefined for text this does not read.
 */
export function handedDownEntries(printed: string, count: number): string[][] | undefined {
  // One block of lines for each directory, a blank line after each.
  const blocks = printed.split('\n\n').map(block => block.split('\n').filter(line => line !== '')).filter(block => block.length > 0);
  const known = blocks.length === count && blocks.every(block => block.filter(line => !line.startsWith('default:')).length >= 3
    && block.every(line => /^(default:)?(user|group|mask|other):[0-9]*:[r-][w-][x-]$/.test(line)));
  return known ? blocks.map(block => block.filter(line => line.startsWith('default:'))) : undefined;
}

/**
 * Linux: whether the directory open at `directory` hands down to what is
 * made in it what the folder open at `folder` does, read through both
 * descriptors in one start. Undefined when that gives no answer (no program,
 * an error, text this does not read, no folder); null where no programs are
 * used for this. On macOS a save takes the directory's entries off instead
 * (`clearedThroughDescriptor`).
 */
export function handsDownAsItsFolder(directory: number, folder: number | undefined): boolean | null | undefined {
  const tools = accessEntryTools.use !== undefined ? accessEntryTools.use : process.platform === 'linux' ? linuxTools : null;
  if (!tools?.handedDown) return null;
  if (folder === undefined) return undefined;
  const lists = tools.handedDown([directory, folder]);
  return lists?.length === 2 ? same(lists[0], lists[1]) : undefined;
}

/** Whether what `getfacl -c -p -n -E` printed for one folder is the three entries a mode stands for and nothing else. */
export function plainEntriesOnly(printed: string): boolean {
  const lines = printed.split('\n').filter(line => line !== '');
  return lines.length === 3 && lines.every(line => /^(user|group|other)::[r-][w-][x-]$/.test(line));
}

/**
 * Linux: whether the folder has no access-control entries beyond the three
 * its mode stands for. With more, the group bits of the mode are the
 * entries' mask, not what the owning group may do. `getfacl` is asked;
 * without an answer from it, the bundled runtime reads the same entries
 * through a descriptor that only names the folder, as the runtime library's
 * check of a folder does (only_its_mode in src/runtime/query-plan.c). Both
 * read through that descriptor, so the folder's path is not among a
 * program's arguments. No answer counts as more, and so does a folder that
 * cannot be opened.
 */
export function folderHasOnlyItsMode(folder: string): boolean {
  if (import.meta.env?.VSCODE_BROWSER_EXT || process.platform !== 'linux') return false;
  // Required here, as in `run`: this module is also bundled for VS Code Web.
  const fs = require('fs') as typeof import('fs');
  let held: number;
  try {
    // O_PATH: also a folder this account may enter and not list.
    held = fs.openSync(folder, 0o10000000);
  } catch {
    return false;
  }
  try {
    for (const program of ['/usr/bin/getfacl', '/bin/getfacl']) {
      const answer = run(program, ['-c', '-p', '-n', '-E', '--', '/proc/self/fd/3'], [held]);
      // The next place is tried only when the program is not at this one: one that hangs is waited for once.
      if ((answer.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') continue;
      if (answered(answer)) return plainEntriesOnly(answer.stdout);
      break;
    }
    return entriesOnRuntime(held) ?? false;
  } catch {
    return false;
  } finally {
    fs.closeSync(held);
  }
}

/**
 * Linux: whether the folder open at `held` has no entries past its mode, as
 * the bundled runtime reads them (`entries` in natives/access-entries.js);
 * undefined without an answer.
 */
function entriesOnRuntime(held: number): boolean | undefined {
  if (import.meta.env?.VSCODE_BROWSER_EXT || process.platform !== 'linux') return undefined;
  try {
    const result = onRuntime(['entries', '1'], [held]);
    const line = result?.status === 0 && /^[^\n]*\n$/.test(result.stdout) ? result.stdout.slice(0, -1) : undefined;
    if (line === undefined) return undefined;
    if (line === '-') return true;
    const words = line.split(' ');
    return words.every(word => /^(default:)?(user|group|mask|other):[0-9]*:[r-][w-][x-]$/.test(word)) ? plainEntriesOnly(words.join('\n')) : undefined;
  } catch {
    return undefined;
  }
}

type EntryFs = Pick<typeof import('fs'), 'openSync' | 'closeSync' | 'fstatSync' | 'lstatSync' | 'fchownSync' | 'readFileSync' | 'readdirSync' | 'constants'>;

const NOT_GIVEN = "The database's new file could not be given the access-control entries of the one it replaces. The file was not changed.";

const STORED_LIST_UNREAD = "The database's access-control entries could not be read as they are stored, so this save goes by what `ls` shows of them.";

/**
 * Gives the snapshot that is about to replace `target` the entries `target`
 * has, when the two differ. Call it before anything remembers the
 * snapshot's change time. For a snapshot in the destination's own folder
 * (the paged save's copy), call it once the snapshot has the old file's
 * owner and group and before its mode is made wider than owner-only. A
 * snapshot in a directory only this account can enter can have its mode
 * first.
 *
 * - No answer about the entries (Linux without the programs, a file that
 *   cannot be opened, text this does not read): the save goes on as it
 *   always did and `warn` says so. The new file then has what its folder
 *   hands down.
 * - macOS, no answer about the stored list: the save goes by `ls` and
 *   `chmod`, and `warn` says so, each time.
 * - The old file's entries were read by name (macOS with `ls`) and
 *   `readCanBeForged` answers true: they are not copied. The new file is left with the old
 *   file's entries that refuse, and none that allows; `warn` says so when
 *   that drops an entry the old file had. The same is done when the program
 *   does not take the old file's entries back.
 * - An entry `ls` and `chmod` cannot write back is left out, and `warn`
 *   says so: one for an id the system cannot name (printed bare, as for a
 *   deleted account), and one whose rights `ls` does not print
 *   (`rightsUnread`). Such an entry on the new file alone, handed down by
 *   its folder, is removed with the rest.
 * - The new file does not end up with what was asked: the save fails.
 * - Linux, a new file whose group is not the old file's: the owning group's
 *   own entry (`group::`) is given no more than `other::`, or than the
 *   entry for that group.
 * - A new file whose group is not the old file's (Linux, and macOS through
 *   the stored list): the old file's group, and its owner where the new
 *   file has another, get entries of their own with what the old file gave
 *   them (`withEntriesForOldOwnerAndGroup`). Where they are not taken, the
 *   new file gets what it would without them, and nothing is said. Where an
 *   account gets what any entry for its groups allows (`anyGroupAllows`,
 *   Linux) and such an entry refuses what the owning group would get: the
 *   new file is first given a group only this account is in, where the
 *   system's files show one (`isOwnGroup`), so that no other account is in
 *   the group that owns it.
 * - macOS, entries read by name: the old group and owner get such entries
 *   through the stored list where it can set them (`oldOwnerAndGroupByIds`).
 * - A new file of the old file's group and another owner, where an entry
 *   for a group gives less than others get: the old owner gets an entry of
 *   his own with what he had.
 *
 * Answers the group bits the new file's mode is to have where entries
 * decide them: the mask of the entries left on it (Linux), or, where the old
 * group and owner got stored entries on a new file of another group, what
 * the old mode gives others; null where no program could look at the
 * entries; undefined otherwise.
 */
export function keepAccessEntries(
  fs: EntryFs,
  target: { path: string; dev: bigint; ino: bigint },
  snapshot: AccessEntryFile,
  readCanBeForged: () => boolean,
  warn: (message: string, error?: unknown) => void
): number | Left | undefined | null {
  let unseen: { cause?: unknown } | undefined;
  const left: Left = {};
  // Linux NFSv4: the list the server keeps for the old file, first. Where it
  // was not given, the new file's mode gives no account but its owner access.
  const nfs4 = nfs4Lists.copied(fs, target, snapshot);
  if (nfs4 === 'refused') throw new Error(NOT_GIVEN);
  if (nfs4 === undefined) {
    warn("The database's NFSv4 access list could not be given to its new file, which gives no account but its owner access.");
    return { group: 0, other: 0 };
  }
  for (const tools of fileTools()) {
    if (!tools) return null;
    // The programs before these gave no answer. Said for every such save: what the next ones read is not the stored list.
    if (unseen) warn(STORED_LIST_UNREAD, unseen.cause);
    try {
      unseen = keepWith(tools, fs, target, snapshot, readCanBeForged, warn, left);
    } catch (error) {
      // Linux, entries read and not set: the mode the export takes (`keepAccessEntriesQuietly`),
      // which gives no account more than the old file's entries did. The caller says what it cuts.
      if (!tools.anyGroupAllows || !(error instanceof EntriesNotSet)) throw error;
      return left.other === undefined ? left.group : left;
    }
    if (!unseen) {
      if (!tools.readsByDescriptor) oldOwnerAndGroupByIds(fs, target, snapshot, left);
      return maskOf(left.entries) ?? left.group;
    }
  }
  if (unseen) {
    // Linux: where nothing read them, the mode's group bits can be the mask of entries that refuse more.
    if (fileTools()[0] === linuxTools && entriesShownByLs(fs, target)) {
      warn('The database has access-control entries that could not be read, so its new file gives no account but its owner more than they could have.', unseen.cause);
      return { group: 0, other: 0 };
    }
    warn('The access-control entries of the database could not be looked at, so its new file has what its folder gives.', unseen.cause);
  }
  return null;
}

/**
 * Linux: whether nothing here can tell the access-control entries of the
 * file `target` names (device and number) before a save replaces it:
 * neither `getfacl` nor the bundled runtime reads them, and no GNU `ls`
 * says whether it has any beyond its mode. Its mode's group bits can then be
 * the mask of entries that give accounts less, and a new file could give
 * them more: such a save writes into the file, which keeps them. False where
 * the programs are turned off (`accessEntryTools.use` null), off Linux, and
 * where the file cannot be opened or is not that file (the save's own checks
 * go by those). With `orShown`, for an export, also where `ls` says that it
 * has some that nothing here reads.
 */
export function entriesUnknown(fs: EntryFs, target: { path: string; dev: bigint; ino: bigint }, orShown = false): boolean {
  if (process.platform !== 'linux' || !linuxTools || fileTools()[0] !== linuxTools) return false;
  let fd = -1;
  try {
    fd = fs.openSync(target.path, 0o10000000 | fs.constants.O_NOFOLLOW);
    const opened = fs.fstatSync(fd, { bigint: true });
    if (opened.dev !== target.dev || opened.ino !== target.ino) return false;
    if (linuxTools.read([{ fd, path: target.path }]) !== undefined) return false;
  } catch {
    return false;
  } finally {
    if (fd !== -1) {
      try {
        closeHere(fs, fd);
      } catch {
        // Only looked at.
      }
    }
  }
  const shown = entriesShownByLs(fs, target);
  return shown === undefined || (orShown && shown);
}

/**
 * Linux: whether the file open at `fd` is on an NFSv4 mount, by the mount the
 * system gives for the descriptor (`mnt_id` in /proc/self/fdinfo) in
 * /proc/self/mountinfo.
 */
function onNfs4(fs: EntryFs, fd: number): boolean {
  try {
    const id = /^mnt_id:\s*(\d+)$/m.exec(String(fs.readFileSync(`/proc/self/fdinfo/${fd}`, 'utf8')))?.[1];
    return id !== undefined && String(fs.readFileSync('/proc/self/mountinfo', 'utf8')).split('\n')
      .some(line => line.startsWith(`${id} `) && line.includes(' - nfs4 '));
  } catch {
    return false;
  }
}

/**
 * The NFSv4 access list a server keeps for a file on a Linux NFSv4 mount,
 * which `getfacl` does not show and `setfacl` does not change there. Tests
 * replace these.
 */
export const nfs4Lists = {
  /**
   * Whether a save onto `target`, on an NFSv4 mount, writes into the file
   * (`writeInto`) where it can: the bundled runtime cannot give a new file
   * the list now (none is bundled, it has not started in this session, or it
   * is passed over), or a new file of this account's would not have the
   * file's owner and group. Root counts as owning no file there.
   */
  writeInto(fs: EntryFs, target: { path: string; dev: bigint; ino: bigint }): boolean {
    if (import.meta.env?.VSCODE_BROWSER_EXT || process.platform !== 'linux') return false;
    let fd = -1;
    try {
      fd = fs.openSync(target.path, 0o10000000 | fs.constants.O_NOFOLLOW);
      const opened = fs.fstatSync(fd, { bigint: true });
      if (opened.dev !== target.dev || opened.ino !== target.ino || !onNfs4(fs, fd)) return false;
      const uid = process.geteuid!();
      const owned = uid !== 0 && opened.uid === BigInt(uid)
        && (opened.gid === BigInt(process.getegid!()) || process.getgroups!().includes(Number(opened.gid)));
      return !owned || runtimeScriptPassedOver() || knowledgeHere()?.everStarted !== true;
    } catch {
      return false;
    } finally {
      if (fd !== -1) {
        try {
          fs.closeSync(fd);
        } catch {
          // Only looked at.
        }
      }
    }
  },
  /**
   * Gives `fresh`, on an NFSv4 mount, the list of the file at `target`
   * through their descriptors with the bundled runtime (`nfs4copy` in
   * natives/access-entries.js), which reads it back: 'copied'; 'none' where
   * that file has no such list or `fresh` is not on such a mount; 'refused'
   * where the system did not take the list or it reads back otherwise;
   * undefined where the runtime gave no answer.
   */
  copied(fs: EntryFs, target: { path: string; dev: bigint; ino: bigint }, fresh: AccessEntryFile): 'copied' | 'none' | 'refused' | undefined {
    if (import.meta.env?.VSCODE_BROWSER_EXT || process.platform !== 'linux' || !onNfs4(fs, fresh.fd)) return 'none';
    let fd = -1;
    try {
      fd = fs.openSync(target.path, 0o10000000 | fs.constants.O_NOFOLLOW);
    } catch {
      return undefined;
    }
    try {
      const opened = fs.fstatSync(fd, { bigint: true });
      if (opened.dev !== target.dev || opened.ino !== target.ino) throw new Error(TARGET_CHANGED);
      const result = onRuntime(['nfs4copy'], [fd, fresh.fd]);
      if (!result || result.error) return undefined;
      if (result.status === 3) return 'refused';
      const said = result.stdout.trim();
      return result.status === 0 && (said === 'copied' || said === 'none') ? said : undefined;
    } finally {
      fs.closeSync(fd);
    }
  }
};

// A stored entry's word at `at` (hex, little-endian).
const storedWord = (entry: string, at: number): number => parseInt(entry.slice(at, at + 8).match(/../g)!.reverse().join(''), 16);

/**
 * A stored entry that refuses (kind 2) one of `rights`, with the flags
 * `flag` set as in `wanted`.
 */
const refuses = (entry: string, rights: number, flag: number, wanted: number): boolean => /^[0-9a-f]{48}$/.test(entry)
  && (storedWord(entry, 32) & 0x0f) === 2 && (storedWord(entry, 32) & flag) === wanted && (storedWord(entry, 40) & rights) !== 0;

// `delete`; and with it the generic rights that hold it (every right, write).
const DELETE = 0x10;
const DELETE_OR_GENERIC = DELETE | (1 << 21) | (1 << 23);
// An entry only handed down (on a file, it applies to nothing); one handed to the files made in a folder.
const ONLY_INHERIT = 0x100;
const FILE_INHERIT = 0x20;

/**
 * macOS: whether the stored list of the file `target` names, opened without
 * following a link and compared by device and number, has an entry that
 * refuses its removal to some account (a refusal of `delete` that applies to
 * the file), while the folder it is in hands no such entry down to the files
 * made in it. Such a file is not replaced by a rename: the copy, which takes
 * its list, refuses the rename as the file itself does. False where the
 * stored list gives no answer, and elsewhere.
 */
export function refusesItsRemoval(fs: EntryFs, target: { path: string; dev: bigint; ino: bigint }): boolean {
  if (import.meta.env?.VSCODE_BROWSER_EXT || process.platform !== 'darwin') return false;
  const tools = storedTools();
  if (!tools) return false;
  const { dirname } = require('path') as typeof import('path');
  let fd = -1;
  let folderFd = -1;
  try {
    fd = fs.openSync(target.path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const opened = fs.fstatSync(fd, { bigint: true });
    if (opened.dev !== target.dev || opened.ino !== target.ino) return false;
    try {
      folderFd = fs.openSync(dirname(target.path), fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    } catch {
      // O_SEARCH: also a folder this account may not read.
      folderFd = fs.openSync(dirname(target.path), 0x40100000);
    }
    const read = tools.read([{ fd, path: target.path }, { fd: folderFd, path: dirname(target.path) }]);
    if (!read || !read.every(storedOnly)) return false;
    return read[0].some(entry => refuses(entry, DELETE, ONLY_INHERIT, 0)) && !read[1].some(entry => refuses(entry, DELETE, FILE_INHERIT, FILE_INHERIT));
  } catch {
    return false;
  } finally {
    for (const each of [fd, folderFd]) {
      if (each === -1) continue;
      try {
        closeHere(fs, each);
      } catch {
        // Only read.
      }
    }
  }
}

// The rights each generic right holds (kauth's GENERIC_*_BITS), `delete` among the write rights.
const GENERIC_ALL = 1 << 21;
const GENERIC_WRITE = 1 << 23;
const READ_RIGHTS = 0xa82;
const WRITE_RIGHTS = 0x1574;
const EXECUTE_RIGHT = 0x8;

/**
 * macOS: the stored list `list`, as the stored-list programs print it, as a
 * file SQLite makes beside the database whose list it is gets it (open_beside
 * in src/runtime/query-plan.c): an entry that refuses something does not
 * refuse removing the file, which SQLite does at the end of a transaction (a
 * generic right that holds removal is given as the other rights it holds),
 * and an entry that then refuses nothing is left out.
 */
export function listBesideDatabase(list: readonly string[]): string[] {
  return list.flatMap(entry => {
    if (!/^[0-9a-f]{48}$/.test(entry) || (storedWord(entry, 32) & 0x0f) !== 2) return [entry];
    let rights = storedWord(entry, 40);
    if (rights & GENERIC_ALL) rights = (rights & ~GENERIC_ALL) | READ_RIGHTS | WRITE_RIGHTS | EXECUTE_RIGHT;
    if (rights & GENERIC_WRITE) rights = (rights & ~GENERIC_WRITE) | WRITE_RIGHTS;
    rights = (rights & ~DELETE) >>> 0;
    return rights === 0 ? [] : [entry.slice(0, 40) + rights.toString(16).padStart(8, '0').match(/../g)!.reverse().join('')];
  });
}

/**
 * POSIX: the list a file SQLite makes beside the database `database` is to
 * get, as the runtime library gives one (open_beside in
 * src/runtime/query-plan.c), read through a descriptor of the database
 * opened without following a link and compared by device and number; on
 * macOS as `listBesideDatabase` gives it. Null where the database's list
 * goes no further than its mode; undefined where it could not be read, and
 * where the programs are turned off (`accessEntryTools.use` null).
 */
export const listForBeside: (fs: EntryFs, database: { path: string; dev: bigint; ino: bigint }) => string[] | null | undefined =
  import.meta.env?.VSCODE_BROWSER_EXT ? () => undefined : (fs, database) => {
    if (accessEntryTools.use === null || (process.platform !== 'darwin' && process.platform !== 'linux')) return undefined;
    const tools = process.platform === 'darwin' ? storedTools() : fileTools()[0];
    if (!tools) return undefined;
    let fd = -1;
    try {
      fd = fs.openSync(database.path, (tools.opens ?? fs.constants.O_RDONLY) | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      const opened = fs.fstatSync(fd, { bigint: true });
      if (opened.dev !== database.dev || opened.ino !== database.ino) return undefined;
      const read = tools.read([{ fd, path: database.path }])?.[0];
      if (!read) return undefined;
      if (process.platform === 'darwin') return read.some(entry => /^[0-9a-f]{48}$/.test(entry)) ? listBesideDatabase(read) : null;
      return read.some(entry => !/^(user|group|other)::/.test(entry)) ? read : null;
    } catch {
      return undefined;
    } finally {
      if (fd !== -1) {
        try {
          closeHere(fs, fd);
        } catch {
          // Only read.
        }
      }
    }
  };

/**
 * Puts `list`, from `listForBeside`, on the file open at `fd`; false where it
 * was not set. On Linux first with nothing for the group class (the mask, or
 * the file's group where there is none) and others, then the mode the list
 * stands for: some filesystems (tmpfs, btrfs) give a file the mode a list
 * implies before the list is in place, and that mode would let others in.
 */
export const giveListBeside: (fd: number, list: readonly string[]) => boolean =
  import.meta.env?.VSCODE_BROWSER_EXT ? () => false : (fd, list) => {
    const tools = process.platform === 'darwin' ? storedTools() : fileTools()[0];
    try {
      if (process.platform === 'darwin') return tools?.write(fd, list) === true;
      const masked = list.some(entry => entry.startsWith('mask::'));
      const groupClass = (entry: string): boolean => entry.startsWith('other::') || entry.startsWith(masked ? 'mask::' : 'group::');
      if (tools?.write(fd, list.map(entry => (groupClass(entry) ? entry.replace(/[r-][w-][x-]$/, '---') : entry))) !== true) return false;
      const bits = (prefix: string): number => {
        const rights = list.find(entry => entry.startsWith(prefix))?.slice(prefix.length) ?? '---';
        return (rights[0] === 'r' ? 4 : 0) | (rights[1] === 'w' ? 2 : 0) | (rights[2] === 'x' ? 1 : 0);
      };
      (require('fs') as typeof import('fs')).fchmodSync(fd, (bits('user::') << 6) | (bits(masked ? 'mask::' : 'group::') << 3) | bits('other::'));
      return true;
    } catch {
      return false;
    }
  };

/**
 * Linux: takes off each file open at `files` the entries past its mode that
 * a folder's default entries gave it, where it has any. False where one keeps
 * them, or where they could not be read.
 */
export const takeHandedDownOff: (files: ReadonlyArray<{ fd: number; path: string }>) => boolean =
  import.meta.env?.VSCODE_BROWSER_EXT ? () => false : (files) => {
    if (process.platform !== 'linux' || files.length === 0) return true;
    const tools = fileTools()[0];
    try {
      const read = tools?.read(files);
      if (!tools || !read) return false;
      // Entries that stand only for the file's mode 0600: the kernel then keeps no list.
      return files.every((file, index) => read[index].every(entry => /^(user|group|other)::/.test(entry))
        || tools.write(file.fd, ['user::rw-', 'group::---', 'other::---']));
    } catch {
      return false;
    }
  };

/**
 * macOS: takes every entry off the file at `path` through a descriptor of
 * it, where it is still the file `made` (device and number) and its stored
 * list refuses its removal to some account, so that a save's copy that took
 * such a list from the file it was to replace can be removed. Owner-only
 * first. Answers whether that was done.
 */
export const dropRefusalQuietly: (fs: EntryFs & Pick<typeof import('fs'), 'fchmodSync'>, path: string, made: { dev: bigint; ino: bigint }) => boolean =
  import.meta.env?.VSCODE_BROWSER_EXT ? () => false : (fs, path, made) => {
    if (process.platform !== 'darwin') return false;
    const tools = storedTools();
    if (!tools) return false;
    let fd = -1;
    try {
      fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      const opened = fs.fstatSync(fd, { bigint: true });
      if (opened.dev !== made.dev || opened.ino !== made.ino) return false;
      const read = tools.read([{ fd, path }]);
      if (!read?.[0].some(entry => refuses(entry, DELETE_OR_GENERIC, ONLY_INHERIT, 0))) return false;
      fs.fchmodSync(fd, 0o600);
      return tools.write(fd, []);
    } catch {
      return false;
    } finally {
      if (fd !== -1) {
        try {
          closeHere(fs, fd);
        } catch {
          // Its removal is tried all the same.
        }
      }
    }
  };

/**
 * Linux: whether GNU `ls` marks the file `target` names, through a
 * descriptor that only names it, as having access-control entries beyond its
 * mode (`+` after the mode). Only GNU `ls` prints that mark; any other, or
 * no answer, is undefined.
 */
function entriesShownByLs(fs: EntryFs, target: { path: string; dev: bigint; ino: bigint }): boolean | undefined {
  let fd = -1;
  try {
    fd = fs.openSync(target.path, 0o10000000 | fs.constants.O_NOFOLLOW);
    const opened = fs.fstatSync(fd, { bigint: true });
    if (opened.dev !== target.dev || opened.ino !== target.ino) return undefined;
    for (const program of ['/usr/bin/ls', '/bin/ls']) {
      const version = run(program, ['--version'], []);
      if ((version.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') continue;
      if (!answered(version) || !/^ls \(GNU coreutils\)/.test(version.stdout)) return undefined;
      const listed = run(program, ['-lLd', '--', '/proc/self/fd/3'], [fd]);
      const mark = answered(listed) ? /^-[-rwxsStT]{9}([+. ])/.exec(listed.stdout)?.[1] : undefined;
      return mark === undefined ? undefined : mark === '+';
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== -1) {
      try {
        closeHere(fs, fd);
      } catch {
        // Only looked at.
      }
    }
  }
}

/**
 * A `getfacl` listing's entry for the owner, the owning group or others, or
 * its mask (`tag`). Every line the programs printed has been checked to be
 * `<tag>:<id>:<rights>`.
 */
function entryFor(entries: readonly string[] | undefined, tag: string): string | undefined {
  return entries?.find(entry => entry.startsWith(`${tag}::`));
}

/**
 * What `keepWith` left on the new file, the group bits a stored list without
 * a mask decides, and, where entries that refused accounts were not set, the
 * most other accounts may get.
 */
type Left = { entries?: readonly string[]; group?: number; other?: number };

/** The rights of a listing's mask (Linux) as the group bits of a mode, or undefined where it has none. */
function maskOf(entries: readonly string[] | undefined): number | undefined {
  const mask = entryFor(entries, 'mask');
  return mask === undefined ? undefined : rightsOf(mask);
}

/** The rights a Linux entry gives, as the bits of a mode. */
const rightsOf = (entry: string): number => (entry.at(-3) === 'r' ? 4 : 0) | (entry.at(-2) === 'w' ? 2 : 0) | (entry.at(-1) === 'x' ? 1 : 0);

/**
 * macOS, entries read by name (a file this account cannot open): where the
 * new file's group or owner is not the old file's, the old group and owner
 * get entries of their own from the old file's mode, set through the stored
 * list as `keepWith` sets them, so that the mode is not cut for the other
 * accounts. Where they cannot be set, it is.
 */
function oldOwnerAndGroupByIds(fs: EntryFs, target: { path: string; dev: bigint; ino: bigint }, snapshot: AccessEntryFile, left: Left, written?: () => void): void {
  const stored = storedTools();
  if (!stored?.ids) return;
  try {
    // By name, and only where it is still the file the save resolved.
    const before = fs.lstatSync(target.path, { bigint: true });
    const made = fs.fstatSync(snapshot.fd, { bigint: true });
    const moved = made.gid !== before.gid;
    const ownerChanged = made.uid !== before.uid;
    if (before.dev !== target.dev || before.ino !== target.ino || !(moved || ownerChanged)) return;
    // Programs are started only where there are entries to set.
    const added = withEntriesForOldOwnerAndGroup(stored, [], [], before, ownerChanged, moved);
    const current = added?.length && stored.read([snapshot])?.[0];
    if (!added || !current) return;
    const entries = [...current, ...added.filter(entry => !current.includes(entry))];
    if (stored.write(snapshot.fd, entries)) {
      written?.();
      if (moved && same(stored.read([snapshot])?.[0], entries)) left.group = Number((before.mode >> 3n) & before.mode & 7n);
    }
  } catch {
    // Not set: the mode is cut.
  }
}

/**
 * `keepAccessEntries` for a new file that takes the place of `target`
 * without being a save (an export over it): nothing is said, and nothing
 * fails. Entries read by name (macOS `ls`, where the stored list gives no
 * answer) are taken as unconfirmed: only those that refuse
 * are kept. Where the entries cannot be read or set, the new file is left
 * as it would be without this; where no program could read them, the log
 * says so once. On an NFSv4 mount, where the list of the file it replaces
 * was not given, and on Linux, where `ls` says that the file has entries
 * that no program could read, its mode gives no account but its owner
 * access, and the log says so for each such export. Answers as
 * `keepAccessEntries`.
 */
export const keepAccessEntriesQuietly: (
  fs: EntryFs,
  target: { path: string; dev: bigint; ino: bigint },
  fresh: AccessEntryFile,
  written?: () => void
) => number | Left | undefined | null =
  import.meta.env?.VSCODE_BROWSER_EXT ? () => null : (fs, target, fresh, written) => {
    const left: Left = {};
    // Said once: entries read by name that let accounts in were left out.
    const notKept = (message: string): void => {
      if (message !== ALLOWS_NOT_KEPT || exportAllowsNotKept.said) return;
      exportAllowsNotKept.said = true;
      console.warn('[SQLite Explorer] An export kept only the access-control entries that refuse of the file it replaced: those that let accounts in could not be read as they are stored.');
    };
    let nfs4: ReturnType<typeof nfs4Lists.copied> = 'none';
    try {
      nfs4 = nfs4Lists.copied(fs, target, fresh);
    } catch {
      // The file is checked again before it is renamed.
    }
    if (nfs4 === 'refused' || nfs4 === undefined) {
      console.warn("[SQLite Explorer] An export's file could not be given the NFSv4 access list of the file it replaced, so it gives no account but its owner access.");
      return { group: 0, other: 0 };
    }
    const all = fileTools();
    for (const tools of all) {
      if (!tools) return null;
      const watched: AccessEntryTools = {
        ...tools,
        write: (fd, entries) => {
          const taken = tools.write(fd, entries);
          if (taken) written?.();
          return taken;
        }
      };
      try {
        if (!keepWith(watched, fs, target, fresh, () => true, notKept, left)) {
          if (!tools.readsByDescriptor) oldOwnerAndGroupByIds(fs, target, fresh, left, written);
          return maskOf(left.entries) ?? left.group;
        }
      } catch {
        // The file is checked again before it is renamed; a file the programs
        // did not take entries for goes on as it would without them, with the
        // group bits the old group's own entry gives where it has that group,
        // and no more for other accounts than entries that refused them gave.
        return left.other === undefined ? left.group : left;
      }
    }
    // Linux, as for a save (`keepAccessEntries`): the mode's group bits can be the mask of entries that refuse more.
    if (all[0] === linuxTools && entriesShownByLs(fs, target)) {
      console.warn("[SQLite Explorer] The file an export replaced has access-control entries that could not be read, so the export's file gives no account but its owner access.");
      return { group: 0, other: 0 };
    }
    if (all.length > 0 && !exportEntriesUnseen.said) {
      exportEntriesUnseen.said = true;
      console.warn('[SQLite Explorer] An export could not look at the access-control entries of the file it replaced; its new file has none of them.');
    }
    return null;
  };

/** Whether the log has said that an export could not look at the entries of the file it replaced. */
export const exportEntriesUnseen = { said: false };

/** Whether the log has said that an export left out entries of the file it replaced that let accounts in. */
export const exportAllowsNotKept = { said: false };

/**
 * Takes away the entries `keepAccessEntriesQuietly` gave the file at `path`,
 * when it is still the file `made` (device and number), so that an export
 * that failed can remove it: a copied entry can refuse this account the
 * removal (macOS). Owner-only first.
 * Answers whether that was done. Linux entries do not decide a removal.
 */
export const dropEntriesQuietly: (fs: EntryFs & Pick<typeof import('fs'), 'fchmodSync'>, path: string, made: { dev: bigint; ino: bigint }) => boolean =
  import.meta.env?.VSCODE_BROWSER_EXT ? () => false : (fs, path, made) => {
    const tools = fileTools().filter(each => each && each !== linuxTools);
    if (tools.length === 0) return false;
    let fd = -1;
    try {
      fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      const opened = fs.fstatSync(fd, { bigint: true });
      if (opened.dev !== made.dev || opened.ino !== made.ino) return false;
      fs.fchmodSync(fd, 0o600);
      return tools.some(each => each!.write(fd, []));
    } catch {
      return false;
    } finally {
      if (fd !== -1) {
        try {
          closeHere(fs, fd);
        } catch {
          // Its removal is tried all the same.
        }
      }
    }
  };

/**
 * A `getfacl` listing for a new file of the group `gid`: its `group::`
 * entry cut to what `other::` allows, and to what the listing's entry for
 * `gid` allows where it has one. Any other list is given back as it is.
 */
const owningGroupNoWiderThanOthers: (entries: readonly string[], gid: bigint) => readonly string[] =
  import.meta.env?.VSCODE_BROWSER_EXT ? entries => entries : (entries, gid) => {
    const others = entryFor(entries, 'other');
    if (others === undefined) return entries;
    const named = entries.find(entry => new RegExp(`^group:${gid}:[r-][w-][x-]$`).test(entry));
    const allows = (right: string, at: number): boolean => others.at(at - 3) === right && (named === undefined || named.at(at - 3) === right);
    return entries.map(entry => (/^group::[r-][w-][x-]$/.test(entry)
      ? `group::${[...entry.slice(7)].map((right, at) => (allows(right, at) ? right : '-')).join('')}`
      : entry));
  };

// A mode's execute, write and read, as the rights of a stored entry (macOS):
// execute; write, append, writeattr and writeextattr; read and readextattr.
const STORED_RIGHTS = [0x8, 0x524, 0x202];

/**
 * The entries for a new file whose group is not the old file's (`moved`),
 * with entries of the old file's group, and of its owner where
 * `ownerChanged`, that give them what the old file gave them; for a new file
 * of the old group, the owner's alone. `listed` is the old file's list as
 * read, `old` as it is to be set without these, `target` the old file's
 * owner, group and mode.
 * - A `getfacl` listing: each entry a mask limits is written with what the
 *   old mask left it, the owner's with the old `user::` rights and the
 *   group's with what its entries allowed, each where `getfacl` prints it
 *   and in place of one the listing had for that id, and the mask is all
 *   those entries allow. A mask that would allow nothing allows reading,
 *   which none of them then allows: an empty mask turns the entries off. An
 *   old listing whose mask was empty went by its mode, which gave the group
 *   nothing, and its entries for ids were not in force: they are left out.
 * - A stored list (macOS): after the old file's own entries, which decide
 *   first as they did, the owner's, which allow his bits and refuse what the
 *   group and other bits give that his do not, then the group's, which
 *   refuse what the other bits give that the group bits do not and allow
 *   the group bits. An entry the list holds already is not added again.
 * Undefined where nobody's access can differ without them, or there are no
 * ids for them. With the old group, the old owner is in a group the file
 * gives what it gave, and loses no more than other accounts get unless an
 * entry for a group gives less than they do: only then is his entry added.
 */
const withEntriesForOldOwnerAndGroup: (
  tools: AccessEntryTools,
  listed: readonly string[],
  old: readonly string[],
  target: { uid: bigint; gid: bigint; mode: bigint },
  ownerChanged: boolean,
  moved: boolean
) => string[] | undefined =
  import.meta.env?.VSCODE_BROWSER_EXT ? () => undefined : (tools, listed, old, target, ownerChanged, moved) => {
    const anyOf = (left: string, right: string): string => [...left].map((given, at) => (given === '-' ? right[at] : given)).join('');
    const others = entryFor(old, 'other');
    if (others !== undefined) {
      const own = entryFor(listed, 'group');
      const owner = entryFor(listed, 'user');
      if (own === undefined || owner === undefined) return undefined;
      const mask = entryFor(listed, 'mask')?.slice(-3);
      const limited = (rights: string): string => (mask === undefined ? rights : [...rights].map((right, at) => (mask[at] === right ? right : '-')).join(''));
      const forId = /^(user|group):[0-9]+:[r-][w-][x-]$/;
      // Entries for ids, where the mask let them decide.
      const inForce = mask === '---' ? [] : old.filter(entry => forId.test(entry));
      const groups = inForce.filter(entry => entry.startsWith('group:'));
      const before = groups.find(entry => entry.startsWith(`group:${target.gid}:`));
      const rights = limited(before === undefined ? own.slice(-3) : anyOf(own.slice(-3), before.slice(-3)));
      // Another group: none where no entry names a group and the old group had
      // what others have. The old group: none unless an entry for a group
      // (the file's own included) refuses a right others have.
      if (moved
        ? groups.length === 0 && rights === others.slice(-3)
        : ![own, ...groups].some(entry => {
          const given = limited(entry.slice(-3));
          return anyOf(given, others.slice(-3)) !== given;
        })) return undefined;
      const replaced = (entry: string): boolean => (moved && entry === before) || (ownerChanged && entry.startsWith(`user:${target.uid}:`));
      const entries = old
        .filter(entry => !entry.startsWith('mask::') && !replaced(entry) && (!forId.test(entry) || inForce.includes(entry)))
        .map(entry => (forId.test(entry) || entry.startsWith('group::') ? `${entry.slice(0, -3)}${limited(entry.slice(-3))}` : entry));
      const insert = (kind: 'user' | 'group', id: bigint, given: string): void => {
        const at = entries.findIndex(entry => {
          const [which, named] = entry.split(':');
          return which === 'mask' || which === 'other' || (kind === 'user' && which === 'group') || (which === kind && named !== '' && BigInt(named) > id);
        });
        entries.splice(at, 0, `${kind}:${id}:${given}`);
      };
      if (ownerChanged) insert('user', target.uid, owner.slice(-3));
      if (moved) insert('group', target.gid, rights);
      const all = entries.filter(entry => forId.test(entry) || entry.startsWith('group::')).map(entry => entry.slice(-3)).reduce(anyOf, '---');
      entries.splice(entries.findIndex(entry => entry.startsWith('other::')), 0, `mask::${all === '---' ? 'r--' : all}`);
      return entries;
    }
    const bits = (shift: bigint): number => Number((target.mode >> shift) & 7n);
    const [user, group, other] = [bits(6n), bits(3n), bits(0n)];
    if ((moved ? group === other : !(other & ~group)) || !tools.ids) return undefined;
    const ids = tools.ids(target.gid, target.uid);
    if (ids === undefined) return undefined;
    // The id, then the kind (2 refuses, 1 allows) and the rights, each four bytes, low byte first.
    const entry = (id: string, kind: number, mode: number): string[] => {
      const rights = STORED_RIGHTS.reduce((sum, value, bit) => ((mode >> bit) & 1 ? sum | value : sum), 0);
      const bytes = (value: number): string => [0, 8, 16, 24].map(shift => ((value >>> shift) & 0xff).toString(16).padStart(2, '0')).join('');
      return rights === 0 ? [] : [`${id}${bytes(kind)}${bytes(rights)}`];
    };
    const added = [
      ...(ownerChanged ? [...entry(ids.user, 2, (group | other) & ~user), ...entry(ids.user, 1, user)] : []),
      ...(moved ? [...entry(ids.group, 2, other & ~group), ...entry(ids.group, 1, group)] : [])
    ];
    return [...old, ...added.filter(given => !old.includes(given))];
  };

/**
 * Whether an entry, as the programs read it, can let an account in: a
 * stored one by its kind, a printed one by its word. One whose kind cannot
 * be read counts. A list's own flags are no entry.
 */
const letsIn = (entry: string): boolean => /^[0-9a-f]{48}$/.test(entry)
  ? (parseInt(entry.slice(32, 34), 16) & 0x0f) !== 2
  : !entry.startsWith('flags:') && kindAndWords(entry)?.kind !== 'deny';

/** The start of a stored entry's id for the well-known "file's owner" (then 0000000a) and "file's group" (00000010). */
const WELL_KNOWN = 'abcdefabcdefabcdefabcdef';

/**
 * macOS stored lists: whether `entries`, the list of a file or directory of
 * mode `mode`, is the one an NFSv4 volume shows for that mode through the
 * acl mount option of macOS's client (a Linux server, measured): three allow
 * entries, for the well-known file's owner, file's group and everyone (id
 * ending 0000000c) in that order, with no flag, each with what any mode
 * gives (reading the file's attributes and its list, and synchronize; the
 * owner also writes the first two) and no right past what the mode gives its
 * class and every class matched before it (an account of the file's group
 * that owns it is held to the owner's bits). The generic rights there follow
 * the others, generic write for the owner only. `chmod` has no word for
 * synchronize, so a list it made is never one of these.
 */
function onlyItsMode(entries: readonly string[], mode: bigint, directory: boolean): boolean {
  const owner = Number((mode >> 6n) & 7n);
  const group = Number((mode >> 3n) & 7n) & owner;
  const everyone = Number(mode & 7n) & group;
  // Its rights, as the stored list holds them: 0x80 readattr, 0x800 readsecurity, 0x100000 synchronize,
  // 0x100 writeattr, 0x1000 writesecurity; 0x2 read or list, 0x4 write or add_file, 0x20 append or
  // add_subdirectory, 0x40 delete_child, 0x8 execute or search; generic 0x1000000 read, 0x800000 write, 0x400000 execute.
  const always = (isOwner: boolean): number => 0x100880 | (isOwner ? 0x1100 : 0);
  const given = (bits: number, isOwner: boolean): number => always(isOwner)
    | (bits & 4 ? 0x1000002 : 0)
    | (bits & 2 ? 0x24 | (directory ? 0x40 : 0) | (isOwner ? 0x800000 : 0) : 0)
    | (bits & 1 ? 0x400008 : 0);
  const classes: Array<[string, number, number]> = [['0000000a', always(true), given(owner, true)], ['00000010', always(false), given(group, false)], ['0000000c', always(false), given(everyone, false)]];
  return entries.length === 3 && entries.every((entry, index) => {
    const [id, least, most] = classes[index];
    if (!/^[0-9a-f]{48}$/.test(entry) || entry.slice(0, 40) !== `${WELL_KNOWN}${id}01000000`) return false;
    const rights = parseInt(entry.slice(40, 48).match(/../g)!.reverse().join(''), 16);
    return (rights & least) === least && (rights & ~most) === 0;
  });
}

/**
 * The list a stored-list program read of the file open at `fd`, or none
 * where it holds only what the file's mode gives (`onlyItsMode`): such a
 * list compares as a volume that keeps no list would show the file. Any
 * other entry keeps the whole list as it was read.
 */
function beyondItsMode(entries: string[], fd: number): string[] {
  if (entries.length === 0) return entries;
  try {
    const stats = (require('fs') as typeof import('fs')).fstatSync(fd, { bigint: true });
    return onlyItsMode(entries, stats.mode, stats.isDirectory()) ? [] : entries;
  } catch {
    return entries;
  }
}

/** Whether these are entries as the stored list reads them. */
const storedOnly = (entries: readonly string[]): boolean => entries.every(entry => /^(flags:[0-9a-f]{8}|[0-9a-f]{48})$/.test(entry));

/**
 * macOS: the list a file made in a folder gets of the folder's stored list:
 * the entries handed to files, in their order, each with its id, kind and
 * rights, marked inherited and handed no further (measured on APFS).
 */
const fileGets = (folder: readonly string[]): string[] => folder
  .filter(entry => !entry.startsWith('flags:') && (parseInt(entry.slice(32, 34), 16) & 0x20) !== 0)
  .map(entry => `${entry.slice(0, 32)}${((parseInt(entry.slice(32, 34), 16) & 0x0f) | 0x10).toString(16).padStart(2, '0')}000000${entry.slice(40)}`);

/**
 * macOS: whether a file made in the folder open at `folder.fd` gets a list
 * that can let an account in and that is not `target`'s, compared in order
 * as `letsInMoreThan` compares a copy's (`fileGets`). The same list counts
 * as more where it has an entry that allows the well-known "file's owner" or
 * "file's group": a file made here has this account for its owner and the
 * folder's group, and those entries name whoever that is. Both stored lists
 * are read through descriptors, before the file is made. The target's list
 * counts only where it is the file the save resolved. `'changeable'` where
 * it does not get more but another account may change the folder's own list:
 * it owns the folder, or an entry that applies to the folder allows changing
 * its list or its owner, or every right. Undefined when the lists cannot be
 * read that way.
 */
export function handsDownMoreThan(
  fs: EntryFs,
  folder: AccessEntryFile,
  target: { path: string; dev: bigint; ino: bigint }
): boolean | 'changeable' | undefined {
  const tools = storedTools();
  if (!tools) return undefined;
  let targetFd = -1;
  try {
    try {
      targetFd = fs.openSync(target.path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    } catch {
      // Not opened: none of its entries counts.
    }
    const opened = targetFd === -1 ? undefined : fs.fstatSync(targetFd, { bigint: true });
    const known = opened !== undefined && opened.dev === target.dev && opened.ino === target.ino;
    const read = tools.read(known ? [folder, { fd: targetFd, path: target.path }] : [folder]);
    if (!read || !read.every(storedOnly)) return undefined;
    const handed = fileGets(read[0]);
    const held = fs.fstatSync(folder.fd, { bigint: true });
    const me = BigInt(process.geteuid!());
    const names = (entry: string, id: string, made: bigint, old: bigint): boolean => entry.startsWith(WELL_KNOWN + id) && made !== old;
    if (handed.some(letsIn) && !(known && same(read[1], handed)
      && !handed.some(entry => letsIn(entry) && (names(entry, '0000000a', me, opened!.uid) || names(entry, '00000010', held.gid, opened!.gid))))) return true;
    // An entry's flags low byte first (0x0f its kind, 1 allows; 0x100 only for what is made in it), then its rights:
    // 0x1000 writesecurity, 0x2000 chown, 0x200000 generic all, 0x800000 generic write.
    const changes = (entry: string): boolean => (parseInt(entry.slice(32, 34), 16) & 0x0f) === 1 && (parseInt(entry.slice(34, 36), 16) & 1) === 0
      && (parseInt(entry.slice(40, 48).match(/../g)!.reverse().join(''), 16) & 0xa03000) !== 0;
    return (held.uid !== me && held.uid !== 0n) || read[0].some(entry => !entry.startsWith('flags:') && changes(entry)) ? 'changeable' : false;
  } finally {
    if (targetFd !== -1) {
      try {
        closeHere(fs, targetFd);
      } catch {
        // Only read.
      }
    }
  }
}

/**
 * macOS: whether `snapshot`, a file this account has just made, has an
 * entry that can let an account in while its list is not the one `target`
 * has. Read with the programs `keepAccessEntries` uses, in the same order;
 * the target's list counts only where it is the file the save resolved.
 * Undefined when there is no answer.
 */
export function letsInMoreThan(
  fs: EntryFs,
  target: { path: string; dev: bigint; ino: bigint },
  snapshot: AccessEntryFile
): boolean | undefined {
  for (const tools of fileTools()) {
    if (!tools) return undefined;
    let targetFd = -1;
    try {
      if (tools.readsByDescriptor) {
        try {
          targetFd = fs.openSync(target.path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        } catch {
          // Not opened: the snapshot's own entries decide.
        }
      }
      const opened = targetFd === -1 ? undefined : fs.fstatSync(targetFd, { bigint: true });
      const known = !tools.readsByDescriptor || (opened !== undefined && opened.dev === target.dev && opened.ino === target.ino);
      const read = tools.read(known ? [{ fd: targetFd, path: target.path }, snapshot] : [snapshot]);
      if (!read) continue;
      const fresh = read[read.length - 1];
      return fresh.some(letsIn) && !(known && same(read[0], fresh));
    } finally {
      if (targetFd !== -1) {
        try {
          closeHere(fs, targetFd);
        } catch {
          // Only read.
        }
      }
    }
  }
  return undefined;
}

/**
 * macOS stored lists: whether the directory open at `file.fd`, made
 * owner-only, keeps, of the entries that let an account in, only ones it
 * hands down (only_inherit) and at least one of those: none that applies to
 * it lets one in, or those that apply to it are the ones an owner-only mode
 * shows as on an NFSv4 volume (`onlyItsMode`). A server can keep what a
 * directory hands down when its list is taken off. False without an answer,
 * and where its mode is not owner-only.
 */
export function letsInOnlyWhatItHandsDown(file: AccessEntryFile): boolean {
  const read = storedTools()?.read([file])?.[0];
  if (!read || !read.every(entry => /^[0-9a-f]{48}$/.test(entry))) return false;
  const onlyHanded = (entry: string): boolean => (parseInt(entry.slice(34, 36), 16) & 1) === 1;
  if (!read.some(entry => onlyHanded(entry) && letsIn(entry))) return false;
  const applying = read.filter(entry => !onlyHanded(entry));
  try {
    const stats = (require('fs') as typeof import('fs')).fstatSync(file.fd, { bigint: true });
    if (!stats.isDirectory() || (stats.mode & 0o777n) !== 0o700n) return false;
    return !applying.some(letsIn) || onlyItsMode(applying, stats.mode, true);
  } catch {
    return false;
  }
}

/**
 * macOS stored lists: gives `fresh`, a file this account has just made, the
 * list of `target` (the file the save resolved, read through a descriptor
 * of it), through its descriptor, in place of what its folder handed it,
 * and answers whether it then reads back as that list. False without an
 * answer, or where `target` cannot be opened as that file.
 */
export function givenListOf(fs: EntryFs, target: { path: string; dev: bigint; ino: bigint }, fresh: AccessEntryFile): boolean {
  const tools = storedTools();
  if (!tools) return false;
  let targetFd = -1;
  try {
    targetFd = fs.openSync(target.path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const opened = fs.fstatSync(targetFd, { bigint: true });
    if (opened.dev !== target.dev || opened.ino !== target.ino) return false;
    const wanted = tools.read([{ fd: targetFd, path: target.path }])?.[0];
    return wanted !== undefined && tools.write(fresh.fd, wanted) && same(tools.read([fresh])?.[0], wanted);
  } catch {
    return false;
  } finally {
    if (targetFd !== -1) {
      try {
        closeHere(fs, targetFd);
      } catch {
        // Only read.
      }
    }
  }
}

/**
 * macOS: takes every entry off the directory open at `file.fd` through that
 * descriptor, with the stored list, before reading it: one that refuses this
 * account the list is taken off with the rest. Answers whether no entry that
 * lets an account in is left on it: false also where a program ran and the
 * system refused it either step. Undefined where no program answers, and
 * where the volume keeps no lists (FAT, exFAT): it refuses the change and
 * reads as having none, and there is nothing to take off.
 */
export function clearedThroughDescriptor(file: AccessEntryFile): boolean | undefined {
  const tools = storedTools();
  const left = tools?.clear ? tools.clear(file.fd) : tools && (tools.write(file.fd, []), tools.read([file])?.[0]);
  return left === undefined || left === null ? undefined : left !== false && !left.some(letsIn);
}

/**
 * macOS: gives `fresh`, a new file that is to take its place in the folder
 * open at `folder.fd`, the list a file made in that folder gets
 * (`fileGets`), through descriptors. Answers true when it then has that
 * list, false when it lacks one of its entries that refuse, null when it
 * differs otherwise, and undefined where the stored list gives no answer.
 */
export function givenWhatItsFolderGives(folder: AccessEntryFile, fresh: AccessEntryFile, changeable: () => boolean = () => true): boolean | null | undefined {
  const tools = storedTools();
  const read = tools?.read([folder, fresh]);
  if (!read || !read.every(storedOnly)) return givenAsListed(folder, fresh, changeable);
  const handed = fileGets(read[0]);
  if (same(read[1], handed)) return true;
  const back = tools!.write(fresh.fd, handed) ? tools!.read([fresh])?.[0] : undefined;
  return same(back, handed) || (handed.some(entry => !letsIn(entry) && !back?.includes(entry)) ? false : null);
}

/**
 * macOS, where the stored list gives no answer: what `givenWhatItsFolderGives`
 * does, with `ls` and `chmod`. The folder is read from inside it
 * (`listedByLs`), where its path leads to the folder open at `folder.fd`
 * before and after; the entries it hands to files, as a file made in it
 * would have them, are set on `fresh` through its descriptor and read back.
 * Where another account may change the folder or a folder above it
 * (`changeable`), only the entries that refuse are set: what is read by
 * name is not copied whole there, and an entry
 * that refuses can only narrow. True when `fresh` then has them all, null
 * when it differs, lacks one that allows, or has an entry `chmod` cannot
 * write, undefined without an answer. Never false: the listing does not
 * show every bit of the folder's list.
 */
const FILE_WORDS: Record<string, string> = { list: 'read', add_file: 'write', search: 'execute', add_subdirectory: 'append' };

function givenAsListed(folder: AccessEntryFile, fresh: AccessEntryFile, changeable: () => boolean): true | null | undefined {
  if (import.meta.env?.VSCODE_BROWSER_EXT || process.platform !== 'darwin' || !macTools || folder.path === '') return undefined;
  const fs = require('fs') as typeof import('fs');
  const stillAt = (fd: number, at: string): boolean => {
    try {
      const held = fs.fstatSync(fd, { bigint: true });
      const named = fs.lstatSync(at, { bigint: true });
      return held.dev === named.dev && held.ino === named.ino;
    } catch {
      return false;
    }
  };
  if (!stillAt(folder.fd, folder.path) || !stillAt(fresh.fd, fresh.path)) return undefined;
  const listed = listedByLs([folder.path]);
  if (!listed || !stillAt(folder.fd, folder.path)) return undefined;
  const handed: string[] = [];
  for (const entry of listed[0]) {
    const rights = / (allow|deny) ([^ ]+)$/.exec(entry);
    if (!rights || rightsUnread(entry)) {
      // Handed to files or not, it cannot be written.
      if (/(^|[ ,])file_inherit(,|$)/.test(entry)) return null;
      continue;
    }
    const words = rights[2].split(',');
    if (!words.includes('file_inherit')) continue;
    // `ls` names some rights of a folder by what they let one do in it; a file's are the same bits under its own names.
    const onFile = words.filter(word => !HANDING_DOWN.has(word)).map(word => FILE_WORDS[word] ?? word);
    handed.push(`${entry.slice(0, rights.index)} ${rights[1]} ${onFile.join(',')}`);
  }
  const given = handed.some(entry => / allow [^ ]+$/.test(entry)) && changeable() ? handed.filter(entry => / deny [^ ]+$/.test(entry)) : handed;
  const has = (): string[] | undefined => (stillAt(fresh.fd, fresh.path) ? listedByLs([fresh.path])?.[0] : undefined);
  const before = has();
  if (before === undefined) return undefined;
  const set = same(before, given) || (macTools.write(fresh.fd, given) && same(has(), given));
  return set && given === handed ? true : null;
}

/**
 * macOS: whether `fresh` has the list a file made in the folder open at
 * `folder.fd` gets (`fileGets`), and that list has an entry, or with
 * `orNone` has no entry either where it has none. Undefined where the stored
 * list gives no answer.
 */
export function hasWhatItsFolderGives(folder: AccessEntryFile, fresh: AccessEntryFile, orNone = false): boolean | undefined {
  const read = storedTools()?.read([folder, fresh]);
  if (!read || !read.every(storedOnly)) return undefined;
  const handed = fileGets(read[0]);
  return (handed.length > 0 || orNone) && same(read[1], handed);
}

/** What a save says when a copy it makes cannot be kept from the entries its folder hands down. */
export const HANDED_DOWN = 'The save could not make its copy without the access-control entries its folder hands down. The file was not changed.';

/**
 * Takes every entry off the file or directory open at `file.fd`, through
 * that descriptor, and answers whether it then has none. False when no
 * program answers.
 */
export function withoutEntries(file: AccessEntryFile): boolean {
  for (const tools of fileTools()) {
    if (!tools) return false;
    const read = tools.read([file]);
    if (!read) continue;
    return read[0].length === 0 || (tools.write(file.fd, []) && tools.read([file])?.[0].length === 0);
  }
  return false;
}

/**
 * The entries of the file or directory open at `file.fd` (by its name where
 * the program reads by name), read with the programs `withoutEntries` uses,
 * in the same order, and once more when none answers (`readTwice`). Null
 * when there is no program to ask; 'not run' when none of them can be
 * started by this account; undefined when one could and none answered.
 */
export function entriesOf(file: AccessEntryFile): string[] | null | 'not run' | undefined {
  const tools = fileTools().filter((each): each is AccessEntryTools => each !== null);
  if (tools.length === 0) return null;
  return readTwice(() => {
    for (const each of tools) {
      const read = each.read([file]);
      if (read) return read[0];
    }
    return undefined;
  });
}

/**
 * macOS stored lists (each entry its 24 bytes as hex: the id, a word of kind
 * and flags, a word of rights, both little-endian): whether `back` lets no
 * account do on a file more than `asked` does. Entries only handed down
 * (only_inherit) are left out, and how an entry is handed down is not
 * compared. Every refusal of `asked` must be in `back` with at least its
 * rights, every allow of `back` in `asked` with at least its rights, and
 * `back` must refuse before it allows, so that its order cannot let in what
 * a refusal of `asked` kept out.
 */
export function storedNoWider(back: readonly string[], asked: readonly string[]): boolean {
  const parse = (word: string) => {
    if (!/^[0-9a-f]{48}$/.test(word)) return undefined;
    const le = (at: number) => parseInt(word.slice(at + 6, at + 8) + word.slice(at + 4, at + 6) + word.slice(at + 2, at + 4) + word.slice(at, at + 2), 16) >>> 0;
    const flags = le(32);
    return { id: word.slice(0, 32), kind: flags & 0xf, onlyInherit: (flags & 0x100) !== 0, rights: le(40) };
  };
  const applying = (words: readonly string[]) => {
    const entries = words.map(parse);
    return entries.every(entry => entry && (entry.kind === 1 || entry.kind === 2)) ? entries.filter(entry => !entry!.onlyInherit) as Array<NonNullable<ReturnType<typeof parse>>> : undefined;
  };
  const [given, wanted] = [applying(back), applying(asked)];
  if (!given || !wanted) return false;
  const covers = (wide: number, narrow: number) => (wide & narrow) >>> 0 === narrow;
  const firstAllow = given.findIndex(entry => entry.kind === 1);
  if (firstAllow >= 0 && given.slice(firstAllow).some(entry => entry.kind === 2)) return false;
  return given.every(entry => entry.kind !== 1 || wanted.some(other => other.kind === 1 && other.id === entry.id && covers(other.rights, entry.rights)))
    && wanted.every(entry => entry.kind !== 2 || given.some(other => other.kind === 2 && other.id === entry.id && covers(other.rights, entry.rights)));
}

/** Entries read and not set, where `keepWith` has worked out the mode that gives no account more (`Left`). */
class EntriesNotSet extends Error {}

/**
 * macOS: the stored list of `target`, a file this account cannot open, with
 * its owner, group and mode, read by its name in its folder in one look that
 * also gives its device and number (`readAt`): the file the save resolved,
 * or 'changed'. Undefined where the folder cannot be opened or no program
 * answers.
 */
function storedListByName(tools: AccessEntryTools, fs: EntryFs, target: { path: string; dev: bigint; ino: bigint }): ReturnType<NonNullable<AccessEntryTools['readAt']>> {
  if (!tools.readAt) return undefined;
  let folderFd = -1;
  try {
    // An absolute path on macOS: its folder and its name.
    const slash = target.path.lastIndexOf('/');
    if (slash < 0 || slash === target.path.length - 1) return undefined;
    folderFd = fs.openSync(slash === 0 ? '/' : target.path.slice(0, slash), fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    return tools.readAt(folderFd, target.path.slice(slash + 1), target.dev, target.ino);
  } catch {
    return undefined;
  } finally {
    if (folderFd !== -1) {
      try {
        fs.closeSync(folderFd);
      } catch {
        // Only read.
      }
    }
  }
}

/** One set of programs' turn. Answers nothing when the entries are settled, and why not when it could not look at them. */
function keepWith(
  tools: AccessEntryTools,
  fs: EntryFs,
  target: { path: string; dev: bigint; ino: bigint },
  snapshot: AccessEntryFile,
  readCanBeForged: () => boolean,
  warn: (message: string, error?: unknown) => void,
  left: Left
): { cause?: unknown } | undefined {
  let targetFd = -1;
  let targetGid: bigint | undefined;
  let targetUid = 0n;
  let targetMode = 0n;
  let moved = false;
  // macOS: the stored list of a file this account cannot open, read by name in one look with its device and number.
  let listedByName: string[] | undefined;
  try {
    if (tools.readsByDescriptor) {
      try {
        // Not followed, and not waited for: only a regular file is the target.
        targetFd = fs.openSync(target.path, (tools.opens ?? fs.constants.O_RDONLY) | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      } catch (cause) {
        const byName = (cause as NodeJS.ErrnoException)?.code === 'EACCES' ? storedListByName(tools, fs, target) : undefined;
        if (byName === 'changed') throw new Error(TARGET_CHANGED);
        if (!byName) return { cause };
        listedByName = byName.list;
        targetGid = byName.gid;
        targetUid = byName.uid;
        targetMode = byName.mode;
      }
      if (!listedByName) {
        const opened = fs.fstatSync(targetFd, { bigint: true });
        if (opened.dev !== target.dev || opened.ino !== target.ino) {
          throw new Error(TARGET_CHANGED);
        }
        targetGid = opened.gid;
        targetUid = opened.uid;
        targetMode = opened.mode;
      }
    }
    const read = listedByName ? ((fresh) => fresh && [listedByName!, fresh[0]])(tools.read([snapshot])) : tools.read([{ fd: targetFd, path: target.path }, snapshot]);
    if (!read) return {};
    const [listed, fresh] = read;
    const given = (entries: readonly string[]): boolean => {
      if (!tools.write(snapshot.fd, entries)) return false;
      const back = tools.read([snapshot])?.[0];
      if (same(back, entries)) return true;
      // A volume of a file server keeps a list in its own form: taken there where it lets no
      // account in more than the list asked for, and said.
      if (!back || tools.anyGroupAllows || !storedNoWider(back, entries) || volumeKinds.of(snapshot.fd)?.local !== false) return false;
      warn("The database's new file keeps its access-control entries as its file server stores them, which let no account do more than the old file's.");
      return true;
    };
    let old: readonly string[] = listed;
    if (targetGid !== undefined) {
      let made = fs.fstatSync(snapshot.fd, { bigint: true });
      const me = made.uid;
      // An account in a group that an entry of the old file names, and in the
      // group that owns the new file, is given what any of those entries
      // allows (Linux). Where such an entry allows less than the owning
      // group's entry will, a group only this account is in owns the new file
      // instead, where there is one: every other account then has the entries
      // it had, or what others get.
      const owning = tools.anyGroupAllows && made.gid !== targetGid ? entryFor(owningGroupNoWiderThanOthers(listed, made.gid), 'group') : undefined;
      if (owning && listed.some(entry => /^group:\d+:/.test(entry) && [...owning.slice(-3)].some((right, at) => right !== '-' && entry.at(at - 3) === '-'))
        && isOwnGroup(fs, me, me, 'linux')) {
        try {
          fs.fchownSync(snapshot.fd, -1, Number(me));
          made = fs.fstatSync(snapshot.fd, { bigint: true });
        } catch {
          // The group it has.
        }
      }
      moved = made.gid !== targetGid;
      if (moved || made.uid !== targetUid) {
        // On a new file of another group, `group::` allows no more than
        // `other::`, or than the entry for that group.
        if (moved) old = owningGroupNoWiderThanOthers(listed, made.gid);
        // A stored list's entries for the well-known "file's group" where the
        // new file has another group, and "file's owner" where it has another
        // owner, would name the new file's: they name the old ones by their
        // ids, and without ids the ones that allow are left out.
        const known = (entry: string): 'group' | 'user' | undefined => moved && entry.startsWith(`${WELL_KNOWN}00000010`) ? 'group'
          : made.uid !== targetUid && entry.startsWith(`${WELL_KNOWN}0000000a`) ? 'user' : undefined;
        if (old.some(known)) {
          const ids = tools.ids?.(targetGid, targetUid);
          old = old.flatMap(entry => {
            const kind = known(entry);
            return !kind ? [entry] : ids ? [ids[kind] + entry.slice(32)] : letsIn(entry) ? [] : [entry];
          });
        }
        // The old file's group no longer owns the file, nor, where the new
        // file has another owner, its owner: entries of their own keep what
        // the old file gave them. Where the program does not take them, the
        // file gets what it would without them.
        const withGroup = withEntriesForOldOwnerAndGroup(tools, listed, old, { uid: targetUid, gid: targetGid, mode: targetMode }, made.uid !== targetUid, moved);
        if (withGroup && (same(withGroup, fresh) || tools.write(snapshot.fd, withGroup))) {
          if (same(withGroup, fresh) || same(tools.read([snapshot])?.[0], withGroup)) {
            left.entries = withGroup;
            // A stored list has no mask: the new group gets what others get.
            if (moved) left.group = Number((targetMode >> 3n) & targetMode & 7n);
            return undefined;
          }
          // Taken, and then not there: what it would have been without them.
          if (given(old)) {
            left.entries = old;
            return undefined;
          }
          throw new Error(NOT_GIVEN);
        }
      }
    }
    if (same(old, fresh)) {
      left.entries = old;
      return undefined;
    }
    // Linux lists the three entries a mode stands for with the rest. Where
    // neither file has more than those, the mode says it all, and the mode
    // is the caller's to set: nothing is set here, also before it is.
    const beyondMode = (entries: readonly string[]): boolean => entries.some(entry => !/^(user|group|other)::/.test(entry));
    if (tools.readsByDescriptor && !beyondMode(old) && !beyondMode(fresh)) return undefined;
    if (!tools.readsByDescriptor) {
      // One whose kind cannot be read is taken for one that refuses.
      const refuses = (entry: string): boolean => kindAndWords(entry)?.kind !== 'allow';
      // What `chmod -E` can be given back: an entry for an id this Mac can
      // name, with rights `ls` printed. An id it cannot name is printed
      // bare, and rights it does not print cannot be written
      // (`rightsUnread`). Such an entry is left out, or every save of its
      // file would fail.
      const settable = old.filter(entry => /^(user|group):/.test(entry) && !rightsUnread(entry));
      // What is left when entries cannot be copied: the old file's entries
      // that refuse, and none that allows. An entry only the new file has
      // is its folder's, not the old file's: one that refuses this account
      // the file's removal would stop the save's own rename.
      const refusing = settable.filter(refuses);
      const kept = (entries: readonly string[]): boolean => {
        if (!given(entries)) return false;
        const dropped = old.filter(entry => !entries.includes(entry));
        if (dropped.some(entry => !refuses(entry))) {
          warn(ALLOWS_NOT_KEPT);
        }
        if (dropped.some(refuses)) {
          warn("An access-control entry that refuses was not kept on the database's new file: this Mac's programs cannot write its id or its rights back.");
        }
        return true;
      };
      // Copied, or narrowed where `readCanBeForged` says so or the program
      // did not take the entries that allow.
      if (readCanBeForged() ? kept(refusing) : kept(settable) || (refusing.length !== settable.length && kept(refusing))) return undefined;
    } else if (given(old)) {
      left.entries = old;
      return undefined;
    }
    // Not set. A mode alone gives the owning group what the mask allows, which
    // can be more than its own entry did, and gives other accounts what is
    // more than an entry for an id, or the old group's own entry where that
    // group no longer owns the file, gave them under the mask. (An empty mask
    // puts no entry for an id in force.) An entry for an account is looked at
    // before its groups: on a file that keeps the old group, an account the
    // system's files show in that group has the group bits, and one they show
    // outside it the other bits; one they cannot place could have either.
    const own = entryFor(listed, 'group');
    if (own) {
      const mask = maskOf(listed) ?? 7;
      let group = rightsOf(own) & mask;
      let most = 7;
      for (const entry of listed) {
        if (!((mask && /^(user|group):\d/.test(entry)) || (moved && entry === own))) continue;
        const bits = rightsOf(entry) & mask;
        const member = !moved && entry.startsWith('user:') ? (tools.anyGroupAllows ? inGroup(fs, entry.split(':')[1], targetGid) : undefined) : false;
        if (member !== false) group &= bits;
        if (member !== true) most &= bits;
      }
      // The new file's entries for ids (its folder's) are not taken off, and
      // the mask its group bits set is all that limits them. Which accounts
      // an entry for a group, or an entry for an account no longer
      // overridden, reaches cannot be told, so the mask is held to the least
      // the old file gave any account but its owner: everyone, its owning
      // group, and each id it has an entry for.
      let cap = 7;
      if (tools.readsByDescriptor && fresh.some(entry => /^(user|group):\d/.test(entry))) {
        cap = rightsOf(entryFor(listed, 'other') ?? '');
        for (const entry of listed) if (/^(user:\d|group:)/.test(entry)) cap &= rightsOf(entry) & mask;
      }
      group &= cap;
      if (!moved) left.group = group;
      // Of another group, the new file's group bits otherwise stay as the old mode has them, cut where the group did not move with it.
      else if (cap !== 7) left.group = rightsOf(entryFor(listed, 'other') ?? '') & most & cap;
      if (rightsOf(entryFor(listed, 'other') ?? '') & ~most) left.other = most;
    }
    throw new EntriesNotSet(NOT_GIVEN);
  } finally {
    if (targetFd !== -1) {
      try {
        closeHere(fs, targetFd);
      } catch {
        // A descriptor that does not close must not fail a save that is otherwise done.
      }
    }
  }
}


/**
 * Who a judgement of a save's own lock or copy is about (`renamersOnTheWay`,
 * `databaseLets`, `besideWriters`): an account, a group, every account, or
 * on macOS the accounts an entry names by a name this does not place (a
 * group's).
 */
export type Principal = { uid: number } | { gid: number } | { everyone: true } | { entry: string; beyond?: true };

/** How the output channel names a principal. */
export const principalName = (who: Principal): string =>
  'uid' in who ? `account ${who.uid}` : 'gid' in who ? `group ${who.gid}` : 'everyone' in who ? 'every account' : `the accounts named by the entry '${who.entry}'`;

const bitsOf = (bits: number): string => `${bits & 4 ? 'r' : '-'}${bits & 2 ? 'w' : '-'}${bits & 1 ? 'x' : '-'}`;

/** Linux: the entries a mode stands for, as `getfacl -c -p -n -E` prints them. */
const entriesOfMode = (mode: number): string[] => [`user::${bitsOf(mode >> 6)}`, `group::${bitsOf(mode >> 3)}`, `other::${bitsOf(mode)}`];

interface LinuxEntry {
  tag: string;
  id: string;
  write: boolean;
}

function linuxEntries(lines: readonly string[]): LinuxEntry[] | undefined {
  const entries: LinuxEntry[] = [];
  for (const line of lines) {
    const entry = /^(user|group|mask|other):(\d*):[r-]([w-])[x-]$/.exec(line);
    if (!entry) return undefined;
    entries.push({ tag: entry[1], id: entry[2], write: entry[3] === 'w' });
  }
  return entries;
}

/**
 * The list of each of `items` (folders, or files that are not links), read
 * through descriptors by programs that read that way, each checked to be
 * the one its device and number give; undefined for each where nothing read
 * it. On macOS `ls` reads by name (`listedByLs`), and the generic rights it
 * does not print come from the stored list (`withGenericRights`).
 */
function entryListsOf(items: ReadonlyArray<{ path: string; dev: bigint; ino: bigint; folder: boolean }>): Array<string[] | undefined> {
  const tools = folderTools();
  // macOS: `ls`, told what each path must lead to, whatever reads lists for a
  // save: it names the accounts, which a stored list does not.
  if (tools && process.platform === 'darwin') {
    if (items.length === 0) return [];
    // Asked up to three times, a moment apart, as `mayChangeFile` asks.
    let read: string[][] | undefined;
    for (let attempt = 0; attempt < 3 && read === undefined; attempt++) {
      if (attempt > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ANSWER_RETRY_MS[attempt - 1]);
      read = listedByLs(items.map(item => item.path), items);
    }
    return withGenericRights(items, items.map((_, index) => read?.[index]));
  }
  return linuxListsOf(items);
}

function linuxListsOf(items: ReadonlyArray<{ path: string; dev: bigint; ino: bigint; folder: boolean }>): Array<string[] | undefined> {
  const fs = require('fs') as typeof import('fs');
  const tools = folderTools();
  const none = items.map((): undefined => undefined);
  if (!tools?.readsByDescriptor || items.length === 0) return none;
  const fds: number[] = [];
  try {
    for (const item of items) {
      fds.push(fs.openSync(item.path, (tools.opens ?? fs.constants.O_RDONLY) | fs.constants.O_NONBLOCK | (item.folder ? fs.constants.O_DIRECTORY : fs.constants.O_NOFOLLOW)));
      const opened = fs.fstatSync(fds[fds.length - 1], { bigint: true });
      if (opened.dev !== item.dev || opened.ino !== item.ino) return none;
    }
    let read: string[][] | undefined;
    {
      // `getfacl`, then the runtime, whatever reads lists for a save: a folder's own entries only (-a),
      // where a save's `read` takes no `default:` line.
      for (const program of ['/usr/bin/getfacl', '/bin/getfacl']) {
        const result = run(program, ['-a', '-c', '-p', '-n', '-E', '--', ...fds.map((_, index) => `/proc/self/fd/${index + 3}`)], fds);
        if ((result.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') continue;
        if (!answered(result)) break;
        const blocks = result.stdout.split('\n\n').map(block => block.split('\n').filter(line => line !== '')).filter(block => block.length > 0);
        if (blocks.length === fds.length && blocks.every(block => block.length >= 3 && block.every(line => /^(user|group|mask|other):[0-9]*:[r-][w-][x-]$/.test(line)))) read = blocks;
        break;
      }
      read ??= accessEntriesOnRuntime(fds);
    }
    return items.map((_, index) => read?.[index]);
  } catch {
    return none;
  } finally {
    for (const fd of fds) closeHere(fs, fd);
  }
}

/**
 * Whether the programs that read access lists here answer at all, asked of
 * the root folder, which no account but root can rename: then a list they
 * gave no answer about is unknown, and counts against the save.
 * Where they do not answer
 * (none is there, or none reads lists, as BusyBox's `ls`), the mode decides.
 * Asked only after a read gave no answer.
 */
function listsAreRead(): boolean {
  const tools = folderTools();
  if (!tools) return false;
  const fs = require('fs') as typeof import('fs');
  try {
    const root = fs.statSync('/', { bigint: true });
    return entryListsOf([{ path: '/', dev: root.dev, ino: root.ino, folder: true }])[0] !== undefined;
  } catch {
    return false;
  }
}

/** Linux: whom a list lets write, besides the file's owner: each entry within the mask, everyone's as it is. */
function linuxGrants(entries: readonly LinuxEntry[], gid: number): Principal[] {
  const mask = entries.find(each => each.tag === 'mask')?.write ?? true;
  const granted: Principal[] = [];
  for (const each of entries) {
    if (!each.write) continue;
    if (each.tag === 'user' && each.id !== '' && mask) granted.push({ uid: Number(each.id) });
    else if (each.tag === 'group' && mask) granted.push({ gid: each.id === '' ? gid : Number(each.id) });
    else if (each.tag === 'other') granted.push({ everyone: true });
  }
  return granted;
}

/** macOS: the account an entry's name is, by `id -u`; undefined where nothing answers. */
function macAccountOf(name: string): number | undefined {
  if (/^\d+$/.test(name)) return Number(name);
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ANSWER_RETRY_MS[attempt - 1]);
    const said = run('/usr/bin/id', ['-u', '--', name], []);
    if (answered(said) && /^\d+\n?$/.test(said.stdout)) return Number(said.stdout);
    if ((said.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT') break;
  }
  return undefined;
}

/**
 * macOS: whom the allow entries of a list that give one of `rights` let
 * in (an entry only handed down lets no one in; one whose rights `ls` does
 * not print counts). An account's name is placed by `id -u`; a group's,
 * and an account's that nothing places, stays the entry.
 */
function macGrants(entries: readonly string[], rights: ReadonlySet<string>): Principal[] {
  const granted: Principal[] = [];
  for (const entry of entries) {
    const read = kindAndWords(entry);
    if (read && (read.kind !== 'allow' || read.words.includes('only_inherit') || !(rightsUnread(entry) || read.words.some(word => rights.has(word))))) continue;
    const named = read ? entry.slice(0, / (allow|deny)( [^ ]*)?$/.exec(entry)!.index) : entry;
    if (EVERYONE.has(named)) {
      granted.push({ everyone: true });
      continue;
    }
    const user = /^user:(.+)$/.exec(named);
    const uid = user ? macAccountOf(user[1]) : undefined;
    granted.push(uid === undefined ? { entry: named } : { uid });
  }
  return granted;
}

// macOS: what lets an account change what a file holds, or give itself that, or remove it.
const WRITES_A_FILE = new Set(['write', 'append', 'writesecurity', 'chown', 'delete', 'writeattr', 'writeextattr']);
// macOS: the rights `ls` prints for a file. Others print as nothing there: the generic rights, the
// right to remove a folder's names and synchronize.
const RIGHTS_OF_A_FILE = new Set(['read', 'write', 'execute', 'delete', 'append', 'readattr', 'writeattr', 'readextattr', 'writeextattr', 'readsecurity', 'writesecurity', 'chown']);
// macOS: what lets an account change a file's list or its owner.
const CHANGES_ITS_LIST = new Set(['writesecurity', 'chown']);

/**
 * macOS, beside a database without a list: whom the allow entries of the
 * list of a file beside it let change it (`besideWriters`). An entry whose
 * rights, past the words for handing it down, `ls` prints none of, that
 * holds a word `ls` does not print for a file, or that lets its list or
 * owner be changed, stays the entry (`beyond`): only a database every account
 * may write admits it. Not one naming the file's owner (`owner`), who can
 * change its list whatever it gives, this account or root, which are taken
 * as `macGrants` takes them. Otherwise as `macGrants`. The runtime library's
 * VFS holds the same rule (`admits_beside`).
 */
export function besideEntryGrants(entries: readonly string[], owner?: number): Principal[] {
  const granted: Principal[] = [];
  const trusted = new Set([owner, process.geteuid?.(), 0]);
  for (const entry of entries) {
    const read = kindAndWords(entry);
    if (read && (read.kind !== 'allow' || read.words.includes('only_inherit'))) continue;
    const named = read ? entry.slice(0, / (allow|deny)( [^ ]*)?$/.exec(entry)!.index) : entry;
    const user = /^user:(.+?)( inherited)?$/.exec(named);
    const uid = user ? macAccountOf(user[1]) : undefined;
    if (uid !== undefined && trusted.has(uid)) {
      if (rightsUnread(entry) || read!.words.some(word => WRITES_A_FILE.has(word))) granted.push({ uid });
      continue;
    }
    const rights = read ? read.words.filter(word => !HANDING_DOWN.has(word)) : [];
    if (rights.length === 0 || rights.some(word => !RIGHTS_OF_A_FILE.has(word) || CHANGES_ITS_LIST.has(word))) {
      granted.push({ entry: named, beyond: true });
      continue;
    }
    if (!rights.some(word => WRITES_A_FILE.has(word))) continue;
    if (EVERYONE.has(named)) {
      granted.push({ everyone: true });
      continue;
    }
    granted.push(uid === undefined ? { entry: named } : { uid });
  }
  return granted;
}

// macOS: what lets an account remove or rename a name in a folder, or give itself that.
const RENAMES_IN_A_FOLDER = new Set(['add_file', 'add_subdirectory', 'delete_child', 'write', 'append', 'writesecurity', 'chown']);
// macOS: what lets an account remove or rename a file or folder itself, or give itself that.
const REMOVES_IT = new Set(['delete', 'writesecurity', 'chown']);

/**
 * Whether every account `who` stands for may write the database at
 * `databasePath`, whose stats are `database`, by the rules and readers of
 * `mayChangeFile`: this account, root and the database's owner may; another
 * account as `mayChangeFile` answers. A group, or every account, only where
 * no member could be refused: on Linux by the database's list, or the
 * entries its mode stands for where nothing read it (its group bits are then
 * the list's mask where it has one: see personal/save-hardening.md); on
 * macOS by its mode, where its list was read and refuses no one writing or
 * appending, or by an allow entry of its list for the same name. A list
 * that gave no answer on macOS allows nothing.
 */
export function databaseLets(databasePath: string, database: import('fs').Stats, platform: string = process.platform): (who: Principal) => boolean {
  const me = process.geteuid!();
  let lines: string[] | undefined;
  let read = false;
  const list = (): string[] | undefined => {
    if (!read) {
      read = true;
      lines = entryListsOf([{ path: databasePath, dev: BigInt(database.dev), ino: BigInt(database.ino), folder: false }])[0];
    }
    return lines;
  };
  return (who) => {
    if ('uid' in who) return who.uid === me || who.uid === 0 || who.uid === database.uid || mayChangeFile(databasePath, database, who.uid, platform);
    if (platform === 'linux') {
      // A list a program here gave no answer about may refuse anyone: no group, and not everyone, may write.
      if (list() === undefined && listsAreRead()) return false;
      const entries = linuxEntries(list() ?? entriesOfMode(database.mode));
      if (!entries || 'entry' in who) return false;
      const mask = entries.find(each => each.tag === 'mask')?.write ?? true;
      // An account an entry names is judged by that entry first: each must let it write.
      if (!entries.every(each => each.tag !== 'user' || each.id === '' || (each.write && mask))) return false;
      const groupsWrite = entries.every(each => each.tag !== 'group' || (each.write && mask));
      const others = entries.find(each => each.tag === 'other')?.write ?? false;
      if ('everyone' in who) return groupsWrite && others;
      // A member of the group is judged by every group entry it matches; one that lets it write decides.
      const its = entries.filter(each => each.tag === 'group' && (each.id === '' ? who.gid === database.gid : Number(each.id) === who.gid));
      return its.length > 0 ? its.some(each => each.write) && mask : groupsWrite && others;
    }
    if (platform !== 'darwin') return false;
    const group = (database.mode & 0o020) !== 0;
    const others = (database.mode & 0o002) !== 0;
    const byMode = 'gid' in who && who.gid === database.gid ? group : group && others;
    const entries = list();
    // Nothing that reads lists: by the mode. A list that gave no answer allows nothing.
    if (!entries) return !folderTools() && !('entry' in who) && byMode;
    const writeWords = (entry: string): boolean => {
      const words = kindAndWords(entry)?.words ?? [];
      return words.includes('write') && words.includes('append');
    };
    if (entries.some(entry => kindAndWords(entry)?.kind !== 'allow' && (rightsUnread(entry) || (kindAndWords(entry)?.words ?? []).some(word => word === 'write' || word === 'append')))) return false;
    if ('entry' in who && entries.some(entry => kindAndWords(entry)?.kind === 'allow' && entry.startsWith(`${who.entry} allow `) && writeWords(entry))) return true;
    return byMode;
  };
}

/** One that may rename or remove a name on the way to a database: who, in which folder, and why. */
export interface Renamer {
  who: Principal;
  folder: string;
  why: string;
}

/**
 * Who may rename or remove a name on the way to `databasePath`, besides
 * this account and root: in each folder from the database's own up to /, as
 * its path is written and where a link on the way leads (the host's SQLite
 * finds the journal and the log by that path, through each of those
 * folders), the folder's owner; where the
 * folder is not sticky, its group where its mode or entries let the group
 * write (not a group that is this account's alone), every account where they
 * let everyone, and the accounts and groups its entries let change it; where
 * it is sticky, the owner of the name on the way. In the database's own
 * folder the names on the way are the journal's and the log's; they are
 * left out where `besideGuarded` (held with entries that let no other
 * account remove them, `refuseRemovalToOthers`). A folder that cannot be
 * looked at counts for every account. The caller leaves out a folder on a
 * volume that keeps no permissions (`keepsNoPermissions`), asked only for
 * one it would otherwise refuse: on macOS that question starts a program.
 */
export function renamersOnTheWay(databasePath: string, besideGuarded: boolean, platform: string = process.platform): Renamer[] {
  const fs = require('fs') as typeof import('fs');
  const path = require('path') as typeof import('path');
  const me = BigInt(process.geteuid!());
  const pairs = new Map<string, { folder: string; child: string }>();
  const add = (folder: string, child: string): void => {
    pairs.set(`${folder}\0${child}`, { folder, child });
  };
  const renamers: Renamer[] = [];
  // The names beside the database on the way: one that is not there yet is this account's to make.
  const besideNames = new Set<string>();
  const directory = path.dirname(databasePath);
  try {
    for (let at = directory; ; at = path.dirname(at)) {
      // Where it really is, and the folders above that.
      for (let real = fs.realpathSync(at); path.dirname(real) !== real; real = path.dirname(real)) add(path.dirname(real), real);
      if (path.dirname(at) === at) break;
      // The folder that holds it as its path is written, where it may be a link.
      const holder = fs.realpathSync(path.dirname(at));
      add(holder, path.join(holder, path.basename(at)));
    }
    if (!besideGuarded) {
      const folder = fs.realpathSync(directory);
      for (const suffix of ['-journal', '-wal']) {
        besideNames.add(path.join(folder, path.basename(databasePath) + suffix));
        add(folder, path.join(folder, path.basename(databasePath) + suffix));
      }
    }
  } catch {
    return [{ who: { everyone: true }, folder: directory, why: 'a folder on the way could not be looked at' }];
  }
  const folders = new Map<string, import('fs').BigIntStats>();
  const children = new Map<string, import('fs').BigIntStats | undefined>();
  for (const { folder, child } of pairs.values()) {
    try {
      if (!folders.has(folder)) folders.set(folder, fs.statSync(folder, { bigint: true }));
    } catch {
      renamers.push({ who: { everyone: true }, folder, why: 'it could not be looked at' });
      continue;
    }
    try {
      children.set(child, fs.lstatSync(child, { bigint: true }));
    } catch (error) {
      // A folder on the way that cannot be looked at counts for every account.
      if (besideNames.has(child) && (error as NodeJS.ErrnoException).code === 'ENOENT') {
        children.set(child, undefined);
      } else {
        renamers.push({ who: { everyone: true }, folder, why: `${child} could not be looked at` });
      }
    }
  }
  const kept = [...folders];
  const keptFolders = new Set(kept.map(([folder]) => folder));
  // The lists of the folders that are not sticky, and on macOS of the names on the way, in one read.
  const open = kept.filter(([, stats]) => (stats.mode & 0o1000n) === 0n);
  const lists = new Map<string, string[] | undefined>();
  if (platform === 'linux' || platform === 'darwin') {
    // The deepest folder first: on macOS `ls` reads the folders above it from inside it, in one start (`listedByLs`).
    const items = [...open.map(([folder, stats]) => ({ path: folder, dev: stats.dev, ino: stats.ino, folder: true })).sort((a, b) => b.path.length - a.path.length)];
    // On macOS also the names on the way, whose entries may let an account remove them.
    if (platform === 'darwin') {
      for (const { folder, child } of pairs.values()) {
        const stats = children.get(child);
        if (keptFolders.has(folder) && stats && !items.some(item => item.path === child)) items.push({ path: child, dev: stats.dev, ino: stats.ino, folder: stats.isDirectory() });
      }
    }
    const read = entryListsOf(items);
    items.forEach((item, index) => lists.set(item.path, read[index]));
  }
  const others = (who: Principal): boolean => !('uid' in who) || (BigInt(who.uid) !== me && who.uid !== 0);
  let readersAnswer: boolean | undefined;
  for (const { folder, child } of pairs.values()) {
    const stats = folders.get(folder);
    if (!stats || !keptFolders.has(folder)) continue;
    if (stats.uid !== me && stats.uid !== 0n) renamers.push({ who: { uid: Number(stats.uid) }, folder, why: 'it owns the folder' });
    const childStats = children.get(child);
    if ((stats.mode & 0o1000n) !== 0n) {
      if (childStats && childStats.uid !== me && childStats.uid !== 0n) renamers.push({ who: { uid: Number(childStats.uid) }, folder, why: `it owns ${child}, in a sticky folder` });
      continue;
    }
    const granted: Array<{ who: Principal; why: string }> = [];
    // A list a program here gave no answer about may let anyone in.
    if (lists.get(folder) === undefined && (platform === 'linux' || platform === 'darwin') && (readersAnswer ??= listsAreRead())) {
      renamers.push({ who: { everyone: true }, folder, why: 'the folder\'s access list could not be read' });
      continue;
    }
    if (platform === 'linux') {
      const entries = linuxEntries(lists.get(folder) ?? entriesOfMode(Number(stats.mode)));
      for (const who of entries ? linuxGrants(entries, Number(stats.gid)) : [{ everyone: true } as Principal]) granted.push({ who, why: lists.get(folder) ? 'the folder\'s access list lets it write there' : 'the folder\'s mode lets it write there' });
    } else {
      if ((stats.mode & 0o020n) !== 0n) granted.push({ who: { gid: Number(stats.gid) }, why: 'the folder\'s mode lets it write there' });
      if ((stats.mode & 0o002n) !== 0n) granted.push({ who: { everyone: true }, why: 'the folder\'s mode lets it write there' });
      if (platform === 'darwin') {
        const listed = lists.get(folder);
        for (const who of macGrants(listed ?? [], RENAMES_IN_A_FOLDER)) granted.push({ who, why: 'an entry of the folder\'s access list lets it change the folder' });
        if (childStats) for (const who of macGrants(lists.get(child) ?? [], REMOVES_IT)) granted.push({ who, why: `an entry of ${child}'s access list lets it remove it` });
      }
    }
    for (const { who, why } of granted) {
      if ('gid' in who && isOwnGroup(fs, BigInt(who.gid), me, platform)) continue;
      if (others(who)) renamers.push({ who, folder, why });
    }
  }
  return renamers.filter(each => others(each.who));
}


/**
 * Whom the file at `name` beside a database (`stats` its lstat) lets write
 * it besides its owner, as the readers of `databaseLets` read it: on Linux
 * by its list, or the entries its mode stands for where nothing read it; on
 * macOS by its mode and the allow entries of its list that give a right that
 * changes a file or removes it. Undefined where that list is the database's
 * (`database`, the same entries in the same order, the same group, and
 * write in each only where the database's gives it), which lets in no one
 * the database does not.
 */
export function besideWriters(name: string, stats: import('fs').BigIntStats, databasePath: string, database: import('fs').Stats, platform: string = process.platform): Principal[] | undefined {
  const [own, its] = entryListsOf([
    { path: name, dev: stats.dev, ino: stats.ino, folder: false },
    { path: databasePath, dev: BigInt(database.dev), ino: BigInt(database.ino), folder: false }
  ]);
  // A list a program here gave no answer about may let anyone in; one for the database lets nothing be compared.
  let answers: boolean | undefined;
  const unknown = (list: string[] | undefined): boolean => list === undefined && (answers ??= listsAreRead());
  if (unknown(own)) return [{ everyone: true }];
  if (platform === 'linux') {
    const entries = linuxEntries(own ?? entriesOfMode(Number(stats.mode)));
    if (!entries) return [{ everyone: true }];
    const theirs = unknown(its) ? undefined : linuxEntries(its ?? entriesOfMode(database.mode));
    if (theirs && stats.gid === BigInt(database.gid)) {
      const listed = entries.filter(each => each.tag !== 'mask');
      const databaseListed = theirs.filter(each => each.tag !== 'mask');
      const mask = theirs.find(each => each.tag === 'mask')?.write ?? true;
      if (listed.length === databaseListed.length && listed.every((each, index) => each.tag === databaseListed[index].tag && each.id === databaseListed[index].id
        && (!each.write || each.tag === 'user' && each.id === '' || (databaseListed[index].write && (each.tag === 'other' || mask))))) return undefined;
    }
    return linuxGrants(entries, Number(stats.gid));
  }
  const granted: Principal[] = [];
  if ((stats.mode & 0o020n) !== 0n) granted.push({ gid: Number(stats.gid) });
  if ((stats.mode & 0o002n) !== 0n) granted.push({ everyone: true });
  // Beside a database without a list, by the rights it can be judged by (`besideEntryGrants`).
  if (platform === 'darwin' && own) granted.push(...(its !== undefined && its.length === 0 ? besideEntryGrants(own, Number(stats.uid)) : macGrants(own, WRITES_A_FILE)));
  return granted;
}

/**
 * Whether the database at `databasePath` (`database` its stats) admits
 * `who`, whom a file beside it of the account `owner` lets write it
 * (`besideWriters`): where `databaseLets` does, and also
 * - macOS, beside a database without a list: an entry naming the database's
 *   own group (`groupMembership.gidNamed`), where the database's mode lets
 *   its group write: every member of it then writes the database itself;
 * - Linux: the file's own group (`group`), where it has its owner's id and is
 *   that owner's alone by the account files (`privateGroupsForRuntime`, the
 *   same ids the runtime library is given), and its owner may change the
 *   database.
 * The runtime library's VFS holds the same rule (`admits_beside`).
 */
export function besideLets(databasePath: string, database: import('fs').Stats, platform: string = process.platform): (who: Principal, owner: number, group: number) => boolean {
  const lets = databaseLets(databasePath, database, platform);
  let privateGroups: readonly number[] | undefined;
  let listless: boolean | undefined;
  return (who, owner, group) => {
    if (lets(who)) return true;
    if (platform === 'linux' && 'gid' in who && who.gid === owner && group === owner) {
      privateGroups ??= privateGroupsForRuntime(require('fs') as typeof import('fs'), platform);
      return privateGroups.includes(owner) && lets({ uid: owner });
    }
    if (platform === 'darwin' && 'entry' in who && !who.beyond && who.entry.startsWith('group:') && (database.mode & 0o020) !== 0) {
      listless ??= entryListsOf([{ path: databasePath, dev: BigInt(database.dev), ino: BigInt(database.ino), folder: false }])[0]?.length === 0;
      return listless && groupMembership.gidNamed(who.entry.slice('group:'.length)) === database.gid;
    }
    return false;
  };
}
