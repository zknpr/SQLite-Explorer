/**
 * What is under the name of a database's rollback journal, looked at with
 * lstat, so that nothing there is opened and no link is followed.
 *
 * SQLite opens a journal without following a symbolic link (O_NOFOLLOW), so a
 * link under the name is never read as a journal, and a pipe, a socket or a
 * device holds no journal it could recover a database from.
 * The null device is the
 * exception: SQLite reads it as an empty journal. So is a link whose text is
 * /dev/null, which this extension's opens take as an empty
 * journal; what it leads to is not looked at.
 */
export type JournalNameFs = Pick<typeof import('fs'), 'lstatSync' | 'statSync' | 'realpathSync' | 'readlinkSync'>;

/** The platform whose rules the looks follow. Tests replace it. */
export const journalNameRules: { platform: string } = { platform: globalThis.process?.platform ?? '' };

/**
 * What a regular file under the name of a database's rollback journal or log
 * (`<database>-journal`, `<database>-wal`) is where it is that database, or
 * the database's log index (`-shm`), under a second name; else undefined.
 * This process's SQLite may hold POSIX locks on those two files (a save's
 * lock taken in this process), and closing any descriptor of a file lets go
 * of every lock the process holds on it. So such a name is judged without an
 * open (`lookAtJournalName`), and a descriptor found to be one after an
 * open is never closed (`keptIfSecondName`). `found`: what lstat, or
 * fstat of a descriptor opened by the name, gave. Not on Windows, whose locks
 * belong to the handle that took them.
 */
export function secondNameAt(fs: JournalNameFs, name: string, found: { dev: number | bigint; ino: number | bigint }): string | undefined {
  if (journalNameRules.platform === 'win32') return undefined;
  const suffix = /-(journal|wal)$/.exec(name);
  if (!suffix) return undefined;
  const database = name.slice(0, suffix.index);
  const same = (other: { dev: number | bigint; ino: number | bigint }): boolean =>
    BigInt(other.dev) === BigInt(found.dev) && BigInt(other.ino) === BigInt(found.ino);
  try {
    // The file SQLite opens by that path, as a link there leads.
    if (same(fs.statSync(database, { bigint: true }))) return 'the database itself under another name';
  } catch {
    // No database there to be.
  }
  try {
    const index = fs.lstatSync(`${database}-shm`, { bigint: true });
    if (index.isFile() && same(index)) return "the database's log index under another name";
  } catch {
    // No log index.
  }
  return undefined;
}

/**
 * Descriptors that `keptIfSecondName` keeps open: closing one would let go
 * of the locks any thread of this process holds on the database or its log
 * index, and a thread cannot tell whether another thread holds one. Only a
 * name found at its open to be a second name of either gets here.
 */
const keptOpen: number[] = [];

/**
 * Where `fd`, opened by `name` beside a database, is that database or its
 * log index (`secondNameAt`), or cannot be looked at: keeps it open for as
 * long as this process runs, never closed, and says what it is. The caller
 * closes `fd` only where this returns undefined.
 */
export function keptIfSecondName(fs: JournalNameFs & Pick<typeof import('fs'), 'fstatSync'>, fd: number, name: string): string | undefined {
  let second: string | undefined;
  try {
    second = secondNameAt(fs, name, fs.fstatSync(fd, { bigint: true }));
  } catch {
    second = 'a file that could not be looked at';
  }
  if (second !== undefined) keptOpen.push(fd);
  return second;
}

/**
 * One look at the name of a rollback journal, with lstat. `kind`: what is
 * there when it is none of a file, a folder or the null device (a link other
 * than one whose text is /dev/null, a pipe, a socket, another device).
 * `opens`: whether the checks may open the name, which they do only where
 * lstat finds a regular file, a folder or nothing, never through a link
 * (O_NOFOLLOW) and without waiting (O_NONBLOCK), so that a journal
 * written since the look is read as well. The null device and a link whose
 * text is /dev/null are judged from the look and not opened. Where lstat
 * fails otherwise, the open fails alike and decides. A regular file that is
 * the database or its log index under a second name (`secondNameAt`) is
 * such a kind, and not opened.
 */
export function lookAtJournalName(fs: JournalNameFs, journalPath: string): { kind?: string; opens: boolean; found?: { dev: bigint; ino: bigint } } {
  let stats: import('fs').BigIntStats;
  try {
    stats = fs.lstatSync(journalPath, { bigint: true });
  } catch {
    // Nothing there, or nothing that can be looked at: the opens decide.
    return { opens: true };
  }
  if (stats.isSymbolicLink()) {
    try {
      if (fs.readlinkSync(journalPath) === '/dev/null') return { opens: false };
    } catch {
      // Gone since: a link all the same.
    }
  }
  const kind = notAFile(fs, stats) ?? (stats.isFile() ? secondNameAt(fs, journalPath, stats) : undefined);
  if (kind !== undefined) return { kind, opens: false };
  // The null device.
  if (stats.isCharacterDevice()) return { opens: false };
  return { opens: true, found: { dev: stats.dev, ino: stats.ino } };
}

/** The most looks `openJournalName` takes at a name before it takes what keeps changing there for a link. */
const JOURNAL_NAME_LOOKS = 3;

/**
 * Opens `name`, a journal's or a log's beside a database (or the database
 * itself), as the checks do: where `lookAtJournalName` lets it, with `open`,
 * which does not follow a link where the system can say so (O_NOFOLLOW) and
 * does not wait. Returns the descriptor; or `kind`, what is there instead; or
 * neither where nothing is opened (the null device), with the open's `error`
 * where it failed. A descriptor of the database or its log index under a
 * second name is kept open (`keptIfSecondName`) and returned as a kind.
 *
 * Windows follows a link at the name, so there the descriptor returned is
 * always of the file the look before it found: one of another file (a link,
 * or another regular file) is closed and the name looked at again, three
 * looks in all, after which what keeps changing there is taken for a link.
 * Elsewhere an open does not follow a link, and a regular file there
 * is read as it is.
 */
export function openJournalName(
  fs: JournalNameFs & Pick<typeof import('fs'), 'fstatSync' | 'closeSync'>,
  name: string,
  open: () => number
): { fd?: number; kind?: string; error?: unknown } {
  for (let looks = 1; ; looks++) {
    const look = lookAtJournalName(fs, name);
    if (!look.opens) return { kind: look.kind };
    let fd: number;
    try {
      fd = open();
    } catch (error) {
      return { error };
    }
    const second = keptIfSecondName(fs, fd, name);
    if (second !== undefined) return { kind: second };
    if (journalNameRules.platform !== 'win32') return { fd };
    let same = false;
    try {
      const opened = fs.fstatSync(fd, { bigint: true });
      same = look.found !== undefined && opened.dev === look.found.dev && opened.ino === look.found.ino;
    } catch {
      // Not looked at: not the file found.
    }
    if (same) return { fd };
    fs.closeSync(fd);
    if (looks === JOURNAL_NAME_LOOKS) return { kind: 'a symbolic link' };
  }
}

/** Whether the checks may open `name` (`lookAtJournalName`). */
export const openableAt = (fs: JournalNameFs, name: string): boolean => lookAtJournalName(fs, name).opens;

/** What is under journalPath when it is none of a file, a folder or the null device; else undefined. */
export function journalNameNotAFile(fs: JournalNameFs, journalPath: string): string | undefined {
  return lookAtJournalName(fs, journalPath).kind;
}

/** The same for what stats (from lstat, or from fstat of an open journal) describe. */
export function notAFile(fs: JournalNameFs, stats: import('fs').Stats | import('fs').BigIntStats): string | undefined {
  if (stats.isSymbolicLink()) return 'a symbolic link';
  if (stats.isFIFO()) return 'a pipe';
  if (stats.isSocket()) return 'a socket';
  if (stats.isCharacterDevice() || stats.isBlockDevice()) {
    try {
      if (stats.isCharacterDevice() && BigInt(stats.rdev) === BigInt(fs.statSync('/dev/null').rdev)) return undefined;
    } catch {
      // No null device to compare with.
    }
    return 'a device';
  }
  return undefined;
}

/**
 * The rollback journal beside databasePath, and beside the file it resolves
 * to when that differs, whose name holds something other than a file
 * (`journalNameNotAFile`), with what it holds.
 */
export function journalBesideNotAFile(fs: JournalNameFs, databasePath: string): { journal: string; kind: string } | undefined {
  let resolved = databasePath;
  try {
    resolved = fs.realpathSync(databasePath);
  } catch {
    // Looked at beside the path as given only.
  }
  for (const journal of new Set([`${databasePath}-journal`, `${resolved}-journal`])) {
    const kind = journalNameNotAFile(fs, journal);
    if (kind !== undefined) return { journal, kind };
  }
  return undefined;
}
