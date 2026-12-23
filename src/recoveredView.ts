/**
 * A read-only view of a database whose rollback journal holds a transaction
 * across several databases: the journal ends in a record that names that
 * transaction's super-journal. Such a file is not opened for writing
 * (`assertJournalRecoverable`): SQLite would finish the transaction on it,
 * with the file the record names. The WebAssembly engine, which reads the main
 * file alone, and a read-only connection, which cannot roll a journal back,
 * take the same view of a database whose journal holds any transaction.
 *
 * The view is taken from a copy, made in a folder of this account's own that
 * no other account can rename in: the database and its journal are copied
 * through descriptors, and the copy is checked against the file before and
 * after. Where the record names a file in the database's own folder that is
 * not there, the transaction was completed, and the main file alone is the
 * database. Otherwise the copy's record is cleared, also one this side does not
 * read a name from, so SQLite reads it as the journal of one database, and a
 * child process rolls the copy back: the database as it was before the
 * transaction. A name in another folder is not looked up, so that view may be
 * one transaction old. Nothing is written beside the database and nothing the
 * record names is opened.
 */
import path from 'path';
import { madeBefore, stagingFolders } from './atomicDatabaseWrite';
import { othersCanRenameIn } from './folderAccess';
import { openJournalName } from './core/journal-name';
import { closeHere } from './heldLocks';
import { DatabaseFileSizeLimitError } from './databaseFileSizeLimit';

type NodeFs = typeof import('node:fs');

export interface RecoveredView {
  /** The copy to open, read-only. */
  readonly path: string;
  /** The database's own file the copy was taken from, as `device:file number`. */
  readonly file: string;
  /** Rolled back to before the transaction, or the main file as it is (the transaction was completed). */
  readonly rolledBack: boolean;
  /** The journal ends in a record naming a transaction across several databases. */
  readonly record: boolean;
  /**
   * Why the journal is not used as the database's own: its owner could not be
   * confirmed (`besideUsable`), or it is too long (`longestJournal`). The view
   * is then the main file alone, which may be part way through a transaction,
   * unless that file alone is damaged (`mainFile`) and only the owner is in
   * question: then it is the copy rolled back with the journal (`rolledBack`).
   */
  readonly refused?: string;
  /** What SQLite's quick check found of the main file alone, where the journal is not used as the database's own. */
  readonly mainFile?: MainFileCheck;
  /** The journal was not used, damaged as the main file is, because together they pass the size limit. */
  readonly overLimit?: boolean;
  /** The name the record gives, where it is in another folder or could not be read: the view may be a transaction old. */
  readonly elsewhere?: string;
  /** Removes the copy. */
  remove(): void;
}

/**
 * `ok`: SQLite finds the file whole; `damaged`: a file with an SQLite header
 * in which SQLite finds damage; `notDatabase`: no SQLite database (no such
 * header, or one SQLite does not take); `unknown`: the check did not end.
 */
export type MainFileCheck = 'ok' | 'damaged' | 'notDatabase' | 'unknown';

/** The first 16 bytes of an SQLite database. */
const DATABASE_MAGIC = Buffer.from('SQLite format 3\0', 'latin1');

/** The first eight bytes of a journal header, and the last eight of a super-journal record. */
const JOURNAL_MAGIC = Buffer.from([0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7]);
/** The longest super-journal name SQLite reads: MAX_PATHNAME on its unix VFS, the longest path of its Windows ones. */
const SUPER_JOURNAL_NAME_MAX_BYTES = process.platform === 'win32' ? 65_534 : 512;
/** A journal up to this size is copied whatever the size of its database (`longestJournal`). */
const JOURNAL_ALWAYS_COPIED_BYTES = 256n << 20n;
const PREFIX = 'sqlite-explorer-view-';
/** How often the database may change while it is copied before the view is given up. */
const COPY_ATTEMPTS = 3;

/** The copies this process has open. */
const held = new Set<string>();

/**
 * The database whose open was refused for the super-journal record of its
 * journal (`assertJournalRecoverable`), from the error or one of its causes.
 */
export function superJournalRecordRefused(error: unknown): string | undefined {
  for (let at = error, depth = 0; at !== null && typeof at === 'object' && depth < 8; at = (at as { cause?: unknown }).cause, depth++) {
    const databasePath = (at as { superJournalRecord?: unknown }).superJournalRecord;
    if (typeof databasePath === 'string') return databasePath;
  }
  return undefined;
}

/**
 * The longest journal copied for a database of `size` bytes. A journal holds
 * each page the database had once, with eight bytes more, and a header at each
 * sync: at most three times the database, in SQLite's sectors of 512 bytes
 * with any page size, or in sectors as large as the page. A journal of another
 * shape (tiny pages in large sectors, or a file kept from when the database was
 * larger) is still copied while it is small.
 */
const longestJournal = (size: bigint): bigint => (4n * size > JOURNAL_ALWAYS_COPIED_BYTES ? 4n * size : JOURNAL_ALWAYS_COPIED_BYTES);

const megabytes = (size: bigint): string => `${(Number(size) / 2 ** 20).toFixed(2)} MB`;

/**
 * Clears the super-journal record at the end of the copied journal, so that
 * SQLite reads the journal as one database's: it rolls the copy back and looks
 * nothing up. The eight bytes a record ends in decide this alone, whatever the
 * rest of it says. Only the end of the journal is read.
 *
 * Returns the name the record gave, read as SQLite reads it
 * (`readSuperJournal`): undefined where SQLite reads no record, an empty
 * string where it reads one whose name is not text this side reads back.
 * SQLite adds the name's bytes up as C's `char`, which is signed on some
 * machines and not on others: either sum counts, whichever wrote the journal.
 */
function clearSuperJournalRecord(fs: NodeFs, copiedJournal: string): string | undefined {
  const fd = fs.openSync(copiedJournal, 'r+');
  try {
    const read = (bytes: number, at: number): Buffer => {
      const into = Buffer.alloc(bytes);
      if (fs.readSync(fd, into, 0, bytes, at) !== bytes) throw new Error('the end of its journal could not be read');
      return into;
    };
    // The name ends here; its length, its sum and the eight bytes follow.
    const end = fs.fstatSync(fd).size - 16;
    if (end < 0) return undefined;
    const tail = read(16, end);
    if (!tail.subarray(8).equals(JOURNAL_MAGIC)) return undefined;
    fs.writeSync(fd, Buffer.alloc(8), 0, 8, end + 8);
    const length = tail.readUInt32BE(0);
    if (length === 0 || length > SUPER_JOURNAL_NAME_MAX_BYTES || length > end) return undefined;
    const name = read(length, end - length);
    let unsigned = tail.readUInt32BE(4), signed = unsigned;
    for (const byte of name) {
      unsigned = (unsigned - byte) >>> 0;
      signed = (signed - (byte << 24 >> 24)) >>> 0;
    }
    if (unsigned !== 0 && signed !== 0) return undefined;
    const text = name.toString('utf8');
    return Buffer.from(text, 'utf8').equals(name) && !text.includes('\0') ? text : '';
  } finally {
    fs.closeSync(fd);
  }
}

/** A folder of this account's own to copy into: its temporary folder, its runtime folder, then the extension's storage. */
function privateFolder(fs: NodeFs): string {
  const os = require('os') as typeof import('os');
  const reasons: string[] = [];
  for (const given of [os.tmpdir(), process.env.XDG_RUNTIME_DIR, stagingFolders.storage]) {
    if (!given || !path.isAbsolute(given)) continue;
    try {
      if (given === stagingFolders.storage) fs.mkdirSync(given, { recursive: true, mode: 0o700 });
      const place = fs.realpathSync.native(given);
      const open = process.platform === 'win32' ? undefined : othersCanRenameIn(fs, place);
      if (open !== undefined) throw new Error(`other accounts may be able to rename what is in '${open}'`);
      removeOldViews(fs, place);
      const made = fs.mkdtempSync(path.join(place, PREFIX));
      const found = fs.lstatSync(made, { bigint: true });
      if (!found.isDirectory() || madeBefore(found) || fs.readdirSync(made).length > 0) {
        throw new Error(`'${made}' is not the folder just made`);
      }
      return made;
    } catch (error) {
      reasons.push(`${given}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  throw new Error(`no folder of this account's can take a copy of it (${reasons.join('; ')})`);
}

/** Removes the copies left in `place` by a session that ended without removing them, once a day old. */
function removeOldViews(fs: NodeFs, place: string): void {
  let names: string[];
  try {
    names = fs.readdirSync(place);
  } catch {
    return;
  }
  for (const name of names) {
    const at = path.join(place, name);
    if (!name.startsWith(PREFIX) || held.has(at)) continue;
    try {
      const found = fs.lstatSync(at);
      if (!found.isDirectory() || (process.getuid && found.uid !== process.getuid())) continue;
      if (Date.now() - found.mtimeMs > 86_400_000) fs.rmSync(at, { recursive: true, force: true });
    } catch {
      // Gone already, or not this account's to remove.
    }
  }
}

interface Fingerprint { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }

const fingerprintOf = (stats: import('fs').BigIntStats): Fingerprint =>
  ({ dev: stats.dev, ino: stats.ino, size: stats.size, mtimeNs: stats.mtimeNs, ctimeNs: stats.ctimeNs });

const sameFingerprint = (left: Fingerprint, right: Fingerprint): boolean =>
  left.dev === right.dev && left.ino === right.ino && left.size === right.size
  && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;

/**
 * Opens a regular file to read, looked at first: nothing else at its name (a
 * pipe, a device) is opened, a link there is not followed, and the open does
 * not wait.
 */
function openRegular(fs: NodeFs, at: string): [number, Fingerprint] {
  // Never the database or its log index under a journal's name, nor on
  // Windows a file other than the one looked at (`openJournalName`).
  const opened = openJournalName(fs, at, () => fs.openSync(at, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOFOLLOW ?? 0)));
  if (opened.error !== undefined) throw opened.error;
  if (opened.fd === undefined) throw new Error(`'${at}' is ${opened.kind?.endsWith('under another name') ? opened.kind : 'not a regular file'}`);
  const fd = opened.fd;
  try {
    const stats = fs.fstatSync(fd, { bigint: true });
    if (!stats.isFile()) throw new Error(`'${at}' is not a regular file`);
    return [fd, fingerprintOf(stats)];
  } catch (error) {
    closeHere(fs, fd);
    throw error;
  }
}

/**
 * Copies `size` bytes from `from` into a new file `to`, readable by this
 * account alone, without holding the extension host for a large file.
 */
async function copyInto(fs: NodeFs, from: number, size: bigint, to: string): Promise<void> {
  const out = await fs.promises.open(to, 'wx', 0o600);
  try {
    const chunk = Buffer.alloc(1 << 20);
    for (let at = 0; at < Number(size);) {
      const read = await new Promise<number>((resolve, reject) => fs.read(
        from, chunk, 0, Math.min(chunk.byteLength, Number(size) - at), at,
        (error, bytes) => (error ? reject(error) : resolve(bytes))
      ));
      if (read === 0) throw new Error('the file ended before its size');
      await out.write(chunk, 0, read, at);
      at += read;
    }
  } finally {
    await out.close();
  }
}

/**
 * Gives the copy the database's mode, kept readable and writable by this
 * account (its folder is this account's alone), so that Save As gives a new
 * file what it gives one written from the database itself.
 */
function keepMode(fs: NodeFs, copy: string, database: number): void {
  if (process.platform !== 'win32') fs.chmodSync(copy, (fs.fstatSync(database).mode & 0o777) | 0o600);
}

/**
 * Runs `script` in a child of this runtime, run as plain Node, with `input`
 * on its standard input; its output, where it ends well within two minutes.
 */
async function inChild(script: string, input: unknown, what: string): Promise<string> {
  const { spawn } = require('child_process') as typeof import('child_process');
  const env: NodeJS.ProcessEnv = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
  delete env.NODE_OPTIONS;
  return new Promise<string>((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', script], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '';
    const timer = setTimeout(() => child.kill(), 120_000);
    child.stdout.on('data', part => { out += String(part); });
    child.stderr.on('data', part => { err += String(part); });
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else reject(new Error(`${what}: ${err.trim().split('\n').filter(line => /Error/.test(line)).pop() ?? (signal ? `stopped by ${signal}` : `code ${code}`)}`));
    });
    child.stdin.end(JSON.stringify(input));
  });
}

/**
 * SQLite's quick check of the copy, with no journal beside it, in a child as
 * for `rollBack`. Only a file with an SQLite header whose page size SQLite
 * takes can be damaged; an empty file is an empty database.
 */
async function checkCopy(fs: NodeFs, copy: string): Promise<MainFileCheck> {
  const head = Buffer.alloc(100);
  const fd = fs.openSync(copy, 'r');
  let read: number;
  try {
    read = fs.readSync(fd, head, 0, head.byteLength, 0);
  } finally {
    fs.closeSync(fd);
  }
  if (read > 0) {
    const pageSize = head.readUInt16BE(16);
    const taken = pageSize === 1 || (pageSize >= 512 && pageSize <= 32768 && (pageSize & (pageSize - 1)) === 0);
    if (read < head.byteLength || !head.subarray(0, 16).equals(DATABASE_MAGIC) || !taken) return 'notDatabase';
  }
  const script = [
    "let input = ''; process.stdin.setEncoding('utf8');",
    "process.stdin.on('data', part => { input += part; });",
    "process.stdin.on('end', () => {",
    "  const [copy] = JSON.parse(input);",
    "  const { DatabaseSync } = require('node:sqlite');",
    "  let found;",
    "  try {",
    "    const database = new DatabaseSync(copy);",
    "    try {",
    "      database.exec('PRAGMA query_only = 1');",
    "      const rows = database.prepare('PRAGMA quick_check(1)').all();",
    "      found = rows.length === 1 && Object.values(rows[0])[0] === 'ok' ? 'ok' : 'damaged';",
    "    } finally { database.close(); }",
    "  } catch (error) {",
    "    const code = typeof error.errcode === 'number' ? error.errcode & 0xff : undefined;",
    "    if (code === 11 || /malformed/.test(String(error.message))) found = 'damaged';",
    "    else if (code === 26 || /not a database/.test(String(error.message))) found = 'notDatabase';",
    "    else throw error;",
    "  }",
    "  process.stdout.write(found);",
    "});"
  ].join('\n');
  try {
    const found = await inChild(script, [copy], 'the copy could not be checked');
    return found === 'ok' || found === 'damaged' || found === 'notDatabase' ? found : 'unknown';
  } catch {
    return 'unknown';
  }
}

/** Has a child of this runtime, run as plain Node, open the copy with node:sqlite, which rolls its journal back. */
async function rollBack(copy: string): Promise<void> {
  const script = [
    "const fs = require('fs');",
    "let input = ''; process.stdin.setEncoding('utf8');",
    "process.stdin.on('data', part => { input += part; });",
    "process.stdin.on('end', () => {",
    "  const [copy] = JSON.parse(input);",
    "  const { DatabaseSync } = require('node:sqlite');",
    "  const database = new DatabaseSync(copy);",
    "  try { database.prepare('PRAGMA schema_version').get(); } finally { database.close(); }",
    "  let left = 0; try { left = fs.statSync(copy + '-journal').size; } catch {}",
    "  if (left > 0) { const first = Buffer.alloc(1); const fd = fs.openSync(copy + '-journal', 'r'); fs.readSync(fd, first, 0, 1, 0); fs.closeSync(fd); if (first[0] !== 0) throw new Error('its journal is still there after the rollback'); }",
    "  process.stdout.write('rolled back');",
    "});"
  ].join('\n');
  const out = await inChild(script, [copy], 'the copy could not be rolled back');
  if (out !== 'rolled back') throw new Error(`the copy could not be rolled back: it said '${out.slice(0, 200)}'`);
}

/**
 * Whether the journal beside `databasePath` is a regular file that holds a
 * transaction as SQLite reads one: longer than 512 bytes, and starting with
 * the journal header's first eight bytes.
 */
export function journalHoldsTransaction(fs: NodeFs, databasePath: string): boolean {
  let fd: number;
  try {
    [fd] = openRegular(fs, `${databasePath}-journal`);
  } catch {
    return false;
  }
  try {
    const head = Buffer.alloc(JOURNAL_MAGIC.byteLength);
    return fs.fstatSync(fd).size > 512 && fs.readSync(fd, head, 0, head.byteLength, 0) === head.byteLength && head.equals(JOURNAL_MAGIC);
  } finally {
    closeHere(fs, fd);
  }
}

/**
 * The view of the database at `databasePath`, whose journal beside it
 * (`<databasePath>-journal`) holds a transaction: one that ends in a
 * super-journal record, or, on the WebAssembly engine, which reads the main
 * file alone, any. Nothing is copied of a database past `limit` bytes (0: no
 * limit). `besideUsable` holds the rule for the files beside a database
 * (`assertSidecarsUsable`), which every view asks: once the main file is
 * copied, before the copy is checked against the files. Where it refuses, the
 * journal's owner is not confirmed, and the view is the main file alone where
 * SQLite's quick check finds that file whole: an account that cannot write the
 * database cannot damage it, and its journal then decides nothing. Where the
 * main file alone is damaged, as a crash part way through a transaction leaves
 * it, the view is the copy rolled back with that journal, unless the two
 * together pass `limit`. A journal longer than one of the database's size has
 * (`longestJournal`) is not copied: the view is then the main file alone. A
 * main file that is no SQLite database is refused, and nothing is applied to
 * it.
 */
export async function takeRecoveredView(fs: NodeFs, databasePath: string, besideUsable: (databasePath: string) => void, limit: number): Promise<RecoveredView> {
  const journalPath = `${databasePath}-journal`;
  for (let attempt = 1; ; attempt++) {
    const [database, databaseBefore] = openRegular(fs, databasePath);
    let journal: number | undefined;
    let folder: string | undefined;
    try {
      let journalBefore: Fingerprint;
      [journal, journalBefore] = openRegular(fs, journalPath);
      // The copy is opened under the size limit: a file past it is not copied.
      if (limit > 0 && databaseBefore.size > BigInt(limit)) throw new DatabaseFileSizeLimitError(Number(databaseBefore.size), limit);
      const tooLong = journalBefore.size > longestJournal(databaseBefore.size);
      folder = privateFolder(fs);
      held.add(folder);
      const copy = path.join(folder, 'database.db');
      await copyInto(fs, database, databaseBefore.size, copy);
      let refused = tooLong
        ? `it is ${megabytes(journalBefore.size)} long, more than SQLite writes for a database of ${megabytes(databaseBefore.size)}`
        : undefined;
      try {
        besideUsable(databasePath);
      } catch (error) {
        refused ??= error instanceof Error ? error.message : String(error);
      }
      const mainFile = refused === undefined ? undefined : await checkCopy(fs, copy);
      // A journal that is not used as the database's own makes no database of a file that is none.
      if (mainFile === 'notDatabase') throw new Error('its main file is not an SQLite database, so the journal beside it is not applied to it');
      const overLimit = !tooLong && mainFile === 'damaged' && limit > 0 && databaseBefore.size + journalBefore.size > BigInt(limit);
      const useJournal = refused === undefined || (mainFile === 'damaged' && !overLimit && !tooLong);
      if (useJournal) await copyInto(fs, journal, journalBefore.size, `${copy}-journal`);
      // The copy is of the files at those names, as they were before and after it was made.
      const unchanged = sameFingerprint(databaseBefore, fingerprintOf(fs.fstatSync(database, { bigint: true })))
        && sameFingerprint(journalBefore, fingerprintOf(fs.fstatSync(journal, { bigint: true })))
        && sameFingerprint(databaseBefore, fingerprintOf(fs.lstatSync(databasePath, { bigint: true })))
        && sameFingerprint(journalBefore, fingerprintOf(fs.lstatSync(journalPath, { bigint: true })));
      if (!unchanged) {
        if (attempt < COPY_ATTEMPTS) continue;
        throw new Error('it changed each time it was copied: another program is writing it');
      }
      if (!useJournal) {
        keepMode(fs, copy, database);
        const made = folder;
        folder = undefined;
        return {
          path: copy,
          file: `${databaseBefore.dev}:${databaseBefore.ino}`,
          rolledBack: false,
          record: false,
          refused,
          mainFile,
          ...(overLimit ? { overLimit } : {}),
          remove() {
            held.delete(made);
            fs.rmSync(made, { recursive: true, force: true });
          }
        };
      }
      const name = clearSuperJournalRecord(fs, `${copy}-journal`);
      const own = name !== undefined && name !== '' && path.dirname(name) === path.dirname(databasePath);
      let completed = false;
      if (own) {
        try {
          fs.lstatSync(name);
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          completed = code === 'ENOENT' || code === 'ENOTDIR';
        }
      }
      if (completed) {
        fs.rmSync(`${copy}-journal`);
      } else {
        await rollBack(copy);
      }
      keepMode(fs, copy, database);
      const made = folder;
      folder = undefined;
      return {
        path: copy,
        file: `${databaseBefore.dev}:${databaseBefore.ino}`,
        rolledBack: !completed,
        record: name !== undefined,
        ...(name !== undefined && !own ? { elsewhere: name } : {}),
        ...(refused === undefined ? {} : { refused, mainFile }),
        remove() {
          held.delete(made);
          fs.rmSync(made, { recursive: true, force: true });
        }
      };
    } finally {
      closeHere(fs, database);
      if (journal !== undefined) closeHere(fs, journal);
      if (folder !== undefined) {
        held.delete(folder);
        fs.rmSync(folder, { recursive: true, force: true });
      }
    }
  }
}
