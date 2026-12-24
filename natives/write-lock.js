/**
 * Holds SQLite's exclusive lock on one database for a save in the extension
 * host (`lockThroughRuntime` in src/runtimeWriteLock.ts), with this
 * runtime's SQLite rather than the editor's.
 *
 * One JSON object per line each way. The host writes the request first,
 * {"path", "library"}, and "folder" where it expects the identity
 * ("device:inode") of the database's folder, and "ownGroup": true where this
 * account's id is also that of a group no other account is in
 * (accountHasOwnGroup in src/folderAccess.ts); nothing about it is on the
 * command line. The database is opened by its bare name from inside its
 * folder (enterDatabaseFolder).
 * - Answer 0, before the request is read: {"started": true}.
 * - Answer 1, once the database is open and before anything is read from it:
 *   {"opened": "device:inode" | null}, the file the connection's handle is on
 *   as the runtime library records it (null: no regular file was recorded),
 *   with "folder", the identity of the folder it was opened in (not on
 *   Windows), or {"recorded": false} when the library could not be loaded.
 *   {"error", "errno", "changed": true}: the folder is not the one the
 *   request gives, and nothing was opened. {"error", "errno", "sidecar":
 *   true}, here or as answer 2: a file beside the database is not used
 *   (sidecarRefusal), the error being the refusal as the host words it.
 * - Answer 1 has "judges": true where the database was opened in its folder
 *   (not on Windows) and the runtime library can look at a file there
 *   (`sqlite_explorer_peek` in src/runtime/query-plan.c, which opens a name
 *   without waiting and without following a link). The host may then write
 *   one line before "lock",
 *   {"judged": ...}: what it found at the name of the journal, and at the
 *   name of the super-journal a record in it names, where it judged them by
 *   their path (JournalSeen in src/pagedWritableSave.ts). Right before
 *   SQLite's first read the files at those names in the folder held are
 *   compared with it (asJudged); where they differ, answer 2 is {"error",
 *   "errno": null, "besideChanged": true} and nothing is read. SQLite then
 *   recovers from the journal judged only (recoverOnlyJudged): where it opens
 *   another to recover from, answer 2 is the same. So it is on Windows where a
 *   journal beside the file names a super-journal outside the file's folder
 *   (beside_access in src/runtime/query-plan.c).
 * - The host then writes "lock" (or ends its input to stop here). Answer 2:
 *   {"locked": true, "beside"}, or {"error", "errno"}. SQLite recovers a hot
 *   rollback journal beside the file at this first read, as any connection
 *   does.
 * - The host may write "held", any number of times: {"held": true, "beside"}
 *   while the lock is held. "beside" is what lies beside the database in the
 *   folder held (besideHere), or null where no folder is held; it is left out
 *   where the library cannot look there.
 * - The host writes "release" or ends its input: the transaction is rolled
 *   back, the connection closed, {"released": true} written, and the process
 *   ends. It also ends, letting the lock go, once the lock has been held for
 *   HELD_AT_MOST_MS, counted from before the look that "locked" carries.
 * The database is never created: a missing file fails the open.
 *
 * With {"copy": source} in the request, the database at `source` is copied
 * into the one at `path` instead, with SQLite's backup in one transaction
 * (`sqlite_explorer_copy_from` in src/runtime/query-plan.c). Answer 1 is as
 * above, from the runtime library's own open of the file, or {"recorded":
 * false} and nothing more when the library could not be loaded. The host
 * then writes "copy", after a "judged" line where answer 1 has "judges",
 * compared as for the lock. Answer 2: {"copied": true}, or {"error",
 * "errno"}.
 * {"copied": true, "folderList": true} says that a file SQLite made beside
 * the database during the copy did not get the database's access list: it
 * has its folder's (Windows), or the database's mode without the list (macOS
 * and Linux). {"besideRights": what} says (macOS and Linux) that such a file
 * did not get the database's group or kept what its folder hands down, and
 * what it has instead.
 *
 * With {"where": {"at", "serial", "index"}} in the request instead of "path"
 * (Windows), nothing is opened: answer 1 is {"where": path | null}, the path
 * of the folder whose identity is serial:index on the volume `at` is on, or
 * null where no such folder is there (`sqlite_explorer_folder_where` in
 * src/runtime/query-plan.c), or {"recorded": false} when the library could
 * not be loaded, or {"error", "errno"}. Then the process ends.
 */

import * as sqlite from "tjs:sqlite";

const { Database } = sqlite;
const HELD_AT_MOST_MS = 120_000;
const LONGEST_LINE = 65_536;

const input = tjs.stdin.getReader();
const output = tjs.stdout.getWriter();
const decoder = new TextDecoder();
const encoder = new TextEncoder();
let pending = '';

/** The next line of input without its end, or null at the end of input. */
async function readLine() {
  for (;;) {
    const end = pending.indexOf('\n');
    if (end !== -1) {
      const line = pending.slice(0, end);
      pending = pending.slice(end + 1);
      return line;
    }
    if (pending.length > LONGEST_LINE) return null;
    const { value, done } = await input.read();
    if (done) return null;
    pending += decoder.decode(value, { stream: true });
  }
}

/**
 * The connection that loaded the runtime library, once one has: each answer
 * carries the files beside the database its VFS replaced instead of refusing
 * since the last one ("replaced", lines of the whole name and the owner,
 * tab-separated; sqlite_explorer_beside_replaced), which the host says.
 */
let replacedFrom = null;
function replacedNow() {
  if (!replacedFrom) return null;
  try {
    const text = replacedFrom.prepare('SELECT sqlite_explorer_beside_replaced() AS replaced').all()[0]?.replaced;
    return typeof text === 'string' ? text.split('\n') : null;
  } catch {
    // A library that replaces no file beside a database.
    return null;
  }
}

const send = (answer) => {
  const replaced = replacedNow();
  return output.write(encoder.encode(JSON.stringify(replaced === null ? answer : { ...answer, replaced }) + '\n'));
};

function failure(error) {
  const message = error && typeof error.message === 'string' ? error.message : String(error);
  return {
    error: message.slice(0, 8192), errno: typeof error?.errno === 'number' ? error.errno : null,
    ...(error?.changed === true ? { changed: true } : {}),
    ...(error?.sidecar === true ? { sidecar: true } : {})
  };
}

let database;

const BESIDE_CHANGED = 'The files beside the database are not the ones the save looked at: its folder changed during the save.';

const absent = error => error?.code === 'ENOENT';
// The most bytes one look reads (PEEK_MOST in src/runtime/query-plan.c).
const LOOK_MOST = 4096;

/** Whether `looker`, a connection with the runtime library loaded, can look at a file in the folder held. */
function canLook(looker) {
  try {
    return typeof looker?.prepare('SELECT sqlite_explorer_peek(?, 0, 0) AS seen').all('')[0]?.seen === 'string';
  } catch {
    return false;
  }
}

/**
 * The file at the bare name `fileName` in the folder held, as the runtime
 * library sees it through a descriptor opened without waiting and without
 * following a link (sqlite_explorer_peek): {kind: "none" | "other" |
 * "unknown"}, or {kind: "file", id: "device:number", size, hex}, the bytes
 * from `offset`, `length` of them or fewer where the file ends first.
 */
function look(looker, fileName, offset = 0, length = 0) {
  let text;
  try {
    text = looker.prepare('SELECT sqlite_explorer_peek(?, ?, ?) AS seen').all(fileName, offset, length)[0]?.seen;
  } catch {
    return { kind: 'unknown' };
  }
  const [kind, id, size, hex = ''] = typeof text === 'string' ? text.split(' ') : [];
  if (kind === 'none' || kind === 'other') return { kind };
  if (kind !== 'file' || !/^[0-9]+:[0-9]+$/.test(id ?? '') || !/^[0-9]+$/.test(size ?? '')) return { kind: 'unknown' };
  return { kind, id, size: Number(size), hex };
}

/**
 * What lies beside the database in the folder held, by bare name, for the
 * host's checks under the lock (besideFrom in src/runtimeWriteLock.ts): the
 * size of the log, or "none" where there is none; and the journal, "none",
 * "other" (not a regular file), "clear" (empty, or its first byte 0) or
 * "hot". "unknown" where it could not be looked at. Null where no folder is
 * held; undefined where `looker` cannot look there.
 */
async function besideHere(name, folder, looker) {
  if (!folder) return null;
  if (!looker) return undefined;
  const wal = await tjs.stat(name + '-wal').then(stats => stats.size, error => absent(error) ? 'none' : 'unknown');
  const found = look(looker, name + '-journal', 0, 1);
  const journal = found.kind !== 'file' ? found.kind : found.size === 0 || found.hex === '00' ? 'clear' : found.hex.length === 2 ? 'hot' : 'unknown';
  return { wal, journal };
}

/**
 * Whether the file at `fileName` in the folder held is the one the host
 * found by its path (`seen`): "absent" where it found none, otherwise the
 * regular file of that "id" (device:number) and size whose bytes at each
 * offset it read are the ones it read. Not followed where it is a link.
 */
function sameAsSeen(looker, fileName, seen) {
  if (seen === 'absent') return look(looker, fileName).kind === 'none';
  if (!seen || typeof seen !== 'object' || typeof seen.id !== 'string' || !Number.isSafeInteger(seen.size)) return false;
  const ranges = Array.isArray(seen.bytes) ? seen.bytes : [];
  const pieces = ranges.length === 0 ? [[0, '']] : [];
  for (const range of ranges) {
    const [offset, hex] = Array.isArray(range) ? range : [];
    if (!Number.isSafeInteger(offset) || offset < 0 || typeof hex !== 'string' || !/^(?:[0-9a-f]{2})+$/.test(hex)) return false;
    for (let at = 0; at < hex.length; at += 2 * LOOK_MOST) pieces.push([offset + at / 2, hex.slice(at, at + 2 * LOOK_MOST)]);
  }
  return pieces.every(([offset, hex]) => {
    const found = look(looker, fileName, offset, hex.length / 2);
    return found.kind === 'file' && found.id === seen.id && found.size === seen.size && found.hex === hex;
  });
}

/**
 * Whether the journal beside the database in the folder held, and the
 * super-journal its record names there, are the files the host judged
 * (`judged`, see the protocol above).
 */
function asJudged(looker, name, judged) {
  if (!judged || typeof judged !== 'object' || !sameAsSeen(looker, name + '-journal', judged.journal)) return false;
  const named = judged.superJournal;
  if (named === undefined) return true;
  return typeof named?.name === 'string' && named.name !== '' && !named.name.includes('/') && sameAsSeen(looker, named.name, named.seen);
}

/**
 * Has the runtime library's VFS hold SQLite to `judged`, which asJudged has
 * just found so, in what it recovers the database from
 * (sqlite_explorer_journal_judged): the journal's identity and size, its last
 * bytes as the host read them (the end of a record that names a super-journal
 * and, read after it, the name before that end), and that super-journal's
 * name where it is missing.
 */
function recoverOnlyJudged(looker, { journal, superJournal }) {
  const [device, number] = journal === 'absent' ? [null, null] : journal.id.split(':');
  const ending = Array.isArray(journal.bytes) ? journal.bytes.slice(1).reverse().map(([, hex]) => hex).join('') : '';
  looker.prepare('SELECT sqlite_explorer_journal_judged(?, ?, ?, unhex(?), ?) AS held')
    .all(device, number, journal === 'absent' ? null : String(journal.size), ending, superJournal?.seen === 'absent' ? superJournal.name : null);
}

/** The next command, and the host's judgment written before it (undefined where none was; null where it cannot be read). */
async function commandAfterJudged() {
  let line = await readLine();
  let judged;
  if (line?.startsWith('{')) {
    try {
      judged = JSON.parse(line).judged ?? null;
    } catch {
      judged = null;
    }
    line = await readLine();
  }
  return { line, judged };
}

/**
 * The files beside the database that SQLite takes as part of it are used only
 * when their owner could write the database itself, and never when their name
 * is also another file's where other accounts can add names to the folder: the
 * rule of assertSidecarsUsable in src/pagedWritableSave.ts and of
 * natives/native-worker.js, checked here right before this SQLite opens the
 * file, by name, to word a refusal. The runtime library's VFS holds the same
 * rule on the file SQLite opens (folder_open in src/runtime/query-plan.c; on
 * Windows, where this runtime reports no owner and nothing is checked here,
 * register_beside_vfs). `rules` answers sqlite_explorer_beside_rules for the database. Resolves to
 * the refusal's message, or null.
 */
async function sidecarRefusal(sqliteName, shownPath = sqliteName, rules) {
  if (/\.exe$/i.test(String(tjs.exePath))) return null;
  // The kinds the library's VFS judges on each open SQLite makes, replacing
  // one it refuses that holds nothing SQLite would recover, are left to it
  // (judgedByLibrary); the others are checked here by name.
  const judged = Array.isArray(rules?.vfsJudges) ? rules.vfsJudges : [];
  const checked = ['-journal', '-wal', '-shm'].filter(suffix => !judged.includes(suffix));
  if (checked.length === 0) return null;
  let database;
  let own;
  try {
    database = await tjs.stat(sqliteName);
  } catch {
    return null;
  }
  try {
    own = tjs.system.userInfo.userId;
  } catch {
    own = await tjs.lstat('/proc/self').then(stats => stats.uid, () => null);
  }
  let known;
  const besideRules = async () => (known ??= await readBesideRules(sqliteName, own, rules));
  for (const suffix of checked) {
    let stats;
    try {
      stats = await tjs.lstat(sqliteName + suffix);
    } catch {
      continue;
    }
    if ((stats.mode & 0o170000) !== 0o100000) continue;
    const answer = own === null || stats.uid === own || stats.uid === database.uid || stats.uid === 0
      ? true
      : await ownerMayChange(sqliteName, stats.uid, rules);
    const ownerMay = answer === true
      || (suffix === '-journal' && await journalBeingWritten(sqliteName, sqliteName + suffix, stats, rules));
    if (!ownerMay) return besideMessage(shownPath + suffix, answer === null ? UNCHECKED_REASON : OWNER_REASON);
    if (stats.nlink > 1 && ((await besideRules()) & 1)) return besideMessage(shownPath + suffix, SECOND_NAME_REASON);
  }
  return null;
}

/* As in natives/native-worker.js. */
const OWNER_REASON = 'it belongs to another account, which the database\'s owner and permissions do not let change the database. Ask the person who uses that account about it, or copy the database file alone into a folder of your own and open the copy.';
const SECOND_NAME_REASON = 'it is also the name of another file, in a folder where other accounts can add files. Copy the database together with that file into a folder of your own and open the copy.';
const NOT_FILE_REASON = 'it is not a regular file. Copy the database file alone into a folder of your own and open the copy.';
const LINK_REASON = 'it is a link, which SQLite does not open. Copy the database file alone into a folder of your own and open the copy.';
const UNCHECKED_REASON = 'SQLite Explorer could not check it. Try again, or copy the database file alone into a folder of your own and open the copy.';
const HELD_FILE_REASON = 'it is a database, or the log index of one, that SQLite Explorer already has open. Copy the database file alone into a folder of your own and open the copy.';
const WRITERS_REASON = 'it can be changed by accounts that cannot change the database. Give it the same permissions as the database and none inherited from its folder (or ask its owner to), then open the database again.';
const besideMessage = (name, reason) => `SQLite Explorer does not use '${name}', which SQLite would take as part of the database: ${reason}`;

/** As in natives/native-worker.js: from the runtime library where `rules` can ask it, else from owners and modes. */
async function readBesideRules(sqliteName, own, rules) {
  try {
    const answer = rules?.(sqliteName);
    if (typeof answer === 'number') return answer;
  } catch {
    // Not answered: as without the library.
  }
  const slash = sqliteName.lastIndexOf('/');
  const folder = await tjs.stat(slash < 0 ? '.' : sqliteName.slice(0, slash) || '/').catch(() => null);
  const othersAddNames = !folder || (folder.uid !== own && folder.uid !== 0) || (folder.mode & 0o022) !== 0;
  return othersAddNames ? 1 : 0;
}

/** As in natives/native-worker.js: from the runtime library where `rules` can ask it (besideAnswers), else null. */
async function ownerMayChange(sqliteName, uid, rules) {
  try {
    const value = rules?.(sqliteName, uid);
    const may = value === null || value === undefined ? NaN : Number(value);
    if (may === 0 || may === 1) return may === 1;
  } catch {
    // Not answered: as without the library.
  }
  return null;
}

/**
 * The runtime library's answers about the files beside a database, asked on
 * `connection`: for a name, what decides about them
 * (sqlite_explorer_beside_rules); for a name and an account, whether that
 * account may change the database (sqlite_explorer_owner_may); and `look`,
 * what is at a name and its first byte (sqlite_explorer_peek).
 */
const besideAnswers = connection => Object.assign((name, uid) => uid === undefined
  ? connection.prepare('SELECT sqlite_explorer_beside_rules(?) AS rules').all(name)[0]?.rules
  : connection.prepare('SELECT sqlite_explorer_owner_may(?, CAST(? AS INTEGER)) AS may').all(name, uid)[0]?.may, {
  look: name => connection.prepare('SELECT sqlite_explorer_peek(?, 0, 1) AS look').all(name)[0]?.look,
  vfsJudges: judgedByLibrary(connection)
});

/**
 * The suffixes of the files beside a database that the VFS of the library
 * loaded on `connection` judges on each open SQLite makes, replacing one it
 * refuses that holds nothing SQLite would recover
 * (sqlite_explorer_beside_judges): "-journal" and "-wal", and "-shm" where
 * the log index's open goes through it too; none without that function. As
 * judgedKinds in natives/native-worker.js. Not on Windows, where nothing is
 * checked here.
 */
function judgedByLibrary(connection) {
  if (/\.exe$/i.test(String(tjs.exePath))) return [];
  try {
    const kinds = connection.prepare('SELECT sqlite_explorer_beside_judges() AS kinds').all()[0]?.kinds;
    return typeof kinds === 'string'
      ? kinds.split(',').map(kind => `-${kind}`).filter(suffix => ['-journal', '-wal', '-shm'].includes(suffix))
      : [];
  } catch {
    return [];
  }
}

/**
 * Tells the runtime library what the extension host read from the account
 * files (`ownGroup` in the request: this account's id is also that of a
 * group no other account is in), which its check of a folder needs, and the
 * accounts whose group is theirs alone (`privateGroups`: decimal ids, at most
 * 4,096), which its check of a file beside the database needs. A library
 * without the folder VFS has no such check.
 */
function declareOwnGroup(connection, ownGroup, privateGroups) {
  try {
    connection.prepare('SELECT sqlite_explorer_own_group(?) AS own').all(ownGroup === true ? 1 : 0);
  } catch {
    // As without it: the group's write counts.
  }
  const text = Array.isArray(privateGroups) && privateGroups.length <= 4096
    && privateGroups.every((each) => Number.isInteger(each) && each >= 0 && each <= 4294967295) ? privateGroups.join(',') : '';
  try {
    connection.prepare('SELECT sqlite_explorer_private_groups(?) AS kept').all(text);
  } catch {
    // A library without it (or Windows, where it is not registered): no file of such a group is used.
  }
}

/**
 * A statement SQLite failed with SQLITE_CANTOPEN because the runtime
 * library's VFS did not use a file beside the database, or met a link there:
 * the refusal as the host words it, marked "sidecar". `connection` has the
 * library loaded.
 */
function besideFailure(error, connection) {
  const code = Number(error?.errno) & 0xff;
  if ((code !== 14 && code !== 10) || !connection) return null;
  let refused;
  try {
    refused = connection.prepare('SELECT sqlite_explorer_refused_file() AS refused').all()[0]?.refused;
  } catch {
    return null;
  }
  const match = typeof refused === 'string' ? /^([1-9]) (.*)$/s.exec(refused) : null;
  // 9, on Windows: a name a journal gives outside the database's folder, which
  // fails the statement with SQLITE_IOERR. As 7.
  if (!match || (match[1] === '9') !== (code === 10)) return null;
  // 7: a journal the save's lock or copy would recover from that is not the one
  // the host judged (recoverOnlyJudged), that the host does not let SQLite
  // recover from, or that another process has open to write. The host tries
  // again, and its own look by path words a refusal (assertJournalRecoverable).
  if (match[1] === '7' || match[1] === '9') return { error: BESIDE_CHANGED, errno: null, besideChanged: true };
  const reason = [OWNER_REASON, SECOND_NAME_REASON, NOT_FILE_REASON, LINK_REASON, UNCHECKED_REASON, HELD_FILE_REASON, null, WRITERS_REASON][Number(match[1]) - 1];
  return { error: besideMessage(match[2], reason), errno: error.errno, sidecar: true };
}

/**
 * As in natives/native-worker.js: the database is opened by its bare name
 * from inside its folder, this process's working folder from then on, so the
 * runtime library's VFS (register_folder_vfs in src/runtime/query-plan.c)
 * has SQLite find the files beside it in that folder, wherever its path
 * leads later. The folder's identity is read from the folder held; where the
 * request gives the one it expects ("folder"), another is refused. Not on
 * Windows. Resolves to the name to open and the folder's identity.
 */
async function enterDatabaseFolder(path, expectedFolder) {
  const slash = path.lastIndexOf('/');
  if (/\.exe$/i.test(String(tjs.exePath)) || slash < 0 || slash === path.length - 1) return { name: path };
  tjs.chdir(path.slice(0, slash) || '/');
  const held = await tjs.stat('.');
  const folder = `${held.dev}:${held.ino}`;
  if (typeof expectedFolder === 'string' && expectedFolder !== folder) {
    throw Object.assign(new Error(`The folder of '${path}' is no longer the one the save expected.`), { changed: true });
  }
  return { name: path.slice(slash + 1), folder };
}

/**
 * As in natives/native-worker.js: a journal another connection is writing,
 * its first byte read through the runtime library where `rules` can ask it
 * (besideAnswers), only where that is the file `seen`; without it, no.
 */
async function journalBeingWritten(sqliteName, name, seen, rules) {
  let look;
  try {
    look = rules?.look?.(name);
  } catch {
    return false;
  }
  if (!startsAsJournal(look, seen)) return false;
  let probe;
  try {
    probe = new Database(sqliteName, { readOnly: true });
    probe.exec('PRAGMA schema_version');
    return true;
  } catch (error) {
    return (error?.errno & 0xff) !== 8;
  } finally {
    try { probe?.close(); } catch { /* not opened */ }
  }
}

/* As in natives/native-worker.js. */
function startsAsJournal(look, seen) {
  const found = typeof look === 'string' ? /^file ([0-9]+):([0-9]+) [0-9]+ ([0-9a-f]{2})$/.exec(look) : null;
  return found !== null && found[1] === String(seen?.dev) && found[2] === String(seen?.ino) && found[3] !== '00';
}

/**
 * What the last file SQLite made beside the database has instead of the
 * database's group or what its folder hands down (macOS and Linux:
 * sqlite_explorer_beside_rights_missed, whose answer is the file's whole name,
 * a tab and that), or null.
 */
function rightsMissedBeside(copier) {
  try {
    const text = copier.prepare('SELECT sqlite_explorer_beside_rights_missed() AS missed').all()[0]?.missed;
    return typeof text === 'string' && text.includes('\t') ? text.slice(text.indexOf('\t') + 1) : null;
  } catch {
    // Windows, and a library that gives the files beside a database only its list.
    return null;
  }
}

function close() {
  const open = database;
  database = undefined;
  if (!open) return;
  try { open.exec('ROLLBACK'); } catch { /* no transaction */ }
  open.close();
}

async function main() {
  await send({ started: true });
  let request;
  try {
    request = JSON.parse(await readLine() ?? 'null');
  } catch {
    return;
  }
  if (request?.where && typeof request.where === 'object') return where(request);
  if (typeof request?.path !== 'string') return;
  if (typeof request.copy === 'string') return copy(request);
  let reader;
  if (typeof request.library === 'string') {
    try {
      reader = new Database(':memory:');
      reader.loadExtension(request.library, 'sqlite3_sqliteexplorerfile_init');
      replacedFrom = reader;
    } catch {
      try { reader?.close(); } catch { /* not used */ }
      reader = undefined;
    }
  }
  const recorded = () => {
    const value = reader.prepare('SELECT sqlite_explorer_opened_file() AS file').all()[0]?.file;
    return typeof value === 'string' ? value : null;
  };
  const rules = reader && besideAnswers(reader);
  if (reader) declareOwnGroup(reader, request.ownGroup, request.privateGroups);
  let name;
  let folder;
  let looker;
  try {
    ({ name, folder } = await enterDatabaseFolder(request.path, request.folder));
    const looks = canLook(reader);
    const refused = await sidecarRefusal(name, request.path, rules);
    if (refused) throw Object.assign(new Error(refused), { sidecar: true });
    if (reader) recorded();
    database = new Database(name, { readOnly: false });
    looker = folder && looks ? reader : undefined;
    const judges = looker ? { judges: true } : {};
    await send(reader ? { opened: recorded(), ...(folder ? { folder } : {}), ...judges } : { recorded: false, ...judges });
  } catch (error) {
    await send(besideFailure(error, reader) ?? failure(error));
    return;
  }
  const { line: command, judged } = await commandAfterJudged();
  if (command !== 'lock') return;
  if (judged !== undefined && !(looker && asJudged(looker, name, judged))) {
    await send({ error: BESIDE_CHANGED, errno: null, besideChanged: true });
    return;
  }
  try {
    if (judged !== undefined) recoverOnlyJudged(looker, judged);
    database.exec('PRAGMA busy_timeout = 0; PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE');
  } catch (error) {
    await send(besideFailure(error, reader) ?? failure(error));
    return;
  }
  const limit = setTimeout(() => {
    try { close(); } finally { tjs.exit(2); }
  }, HELD_AT_MOST_MS);
  await send({ locked: true, beside: await besideHere(name, folder, looker) });
  let line;
  while ((line = await readLine()) === 'held') await send({ held: true, beside: await besideHere(name, folder, looker) });
  clearTimeout(limit);
  try {
    database.exec('ROLLBACK');
    close();
    await send({ released: true });
  } catch (error) {
    await send(failure(error));
  }
}

async function where(request) {
  const { at, serial, index } = request.where;
  // Decimal text, cast by SQLite: the runtime binds no BigInt in the int32 range.
  if (typeof at !== 'string' || !/^[0-9]{1,10}$/.test(String(serial)) || !/^-?[0-9]{1,19}$/.test(String(index))) return;
  const finder = new Database(':memory:');
  try {
    finder.loadExtension(String(request.library), 'sqlite3_sqliteexplorerfile_init');
  } catch {
    await send({ recorded: false });
    return;
  }
  try {
    const found = finder.prepare('SELECT sqlite_explorer_folder_where(?, CAST(? AS INTEGER), CAST(? AS INTEGER)) AS at')
      .all(at, String(serial), String(index))[0]?.at;
    await send({ where: typeof found === 'string' ? found : null });
  } catch (error) {
    await send(failure(error));
  } finally {
    try { finder.close(); } catch { /* not used again */ }
  }
}

async function copy(request) {
  const copier = new Database(':memory:');
  try {
    copier.loadExtension(String(request.library), 'sqlite3_sqliteexplorercopy_init');
    replacedFrom = copier;
  } catch {
    await send({ recorded: false });
    return;
  }
  const rules = besideAnswers(copier);
  declareOwnGroup(copier, request.ownGroup, request.privateGroups);
  let name;
  let looks = false;
  try {
    let folder;
    ({ name, folder } = await enterDatabaseFolder(request.path, request.folder));
    const canPeek = canLook(copier);
    const refused = await sidecarRefusal(name, request.path, rules);
    if (refused) throw Object.assign(new Error(refused), { sidecar: true });
    const opened = copier.prepare('SELECT sqlite_explorer_copy_open(?) AS file').all(name)[0]?.file;
    looks = Boolean(folder) && canPeek;
    await send({ opened: typeof opened === 'string' ? opened : null, ...(folder ? { folder } : {}), ...(looks ? { judges: true } : {}) });
  } catch (error) {
    await send(besideFailure(error, copier) ?? failure(error));
    return;
  }
  const { line: command, judged } = await commandAfterJudged();
  if (command !== 'copy') return;
  if (judged !== undefined && !(looks && asJudged(copier, name, judged))) {
    await send({ error: BESIDE_CHANGED, errno: null, besideChanged: true });
    return;
  }
  try {
    if (judged !== undefined) recoverOnlyJudged(copier, judged);
    const copied = copier.prepare('SELECT sqlite_explorer_copy_from(?) AS copied').all(request.copy)[0]?.copied;
    const rights = rightsMissedBeside(copier);
    // 2: a file SQLite made beside the database during the copy did not get the database's list.
    await send({ copied: true, ...(copied === 2 ? { folderList: true } : {}), ...(rights === null ? {} : { besideRights: rights }) });
  } catch (error) {
    await send(besideFailure(error, copier) ?? failure(error));
  }
}

main().catch(() => { /* the host reads no answer as a failure */ }).finally(() => {
  try { close(); } finally { tjs.exit(0); }
});
