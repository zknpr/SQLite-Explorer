/**
 * Native SQLite Worker for txiki-js
 *
 * This script runs in the txiki-js runtime and provides native SQLite
 * operations. It communicates with the VS Code extension via stdin/stdout
 * using V8 serialization format for compatibility with Node.js.
 *
 * Protocol:
 * - Messages are length-prefixed: 4 bytes (big-endian) + V8 serialized data
 * - Request: { id: number, method: string, args: any[] }
 * - Response: { id: number, result?: any, error?: string, cancelled?: boolean }
 */

import * as sqlite from "tjs:sqlite";
import * as v8 from "tjs:v8";

const { Database } = sqlite;
const AsyncDatabase = sqlite.AsyncDatabase;

// ============================================================================
// Constants
// ============================================================================

const HEADER_SIZE = 4;
const MAX_CELL_READ_CHUNK_BYTES = 1024 * 1024;
const MAX_CELL_READ_SESSIONS = 4;
const CELL_READ_SESSION_IDLE_TIMEOUT_MS = 30_000;
const CELL_READ_SESSION_ABSOLUTE_TIMEOUT_MS = 5 * 60_000;
const MAX_SCHEMA_DEPENDENCY_PROBES = 1024;
const MAX_QUERY_STATEMENTS = 1024;
const MAX_NATIVE_ERROR_MESSAGE_LENGTH = 8192;
/**
 * How long a statement waits for a lock another program holds on the file
 * before SQLite refuses it with "database is locked": an edit beside a
 * reader, a read beside a writer that is committing. SQLite's own value is
 * 0, which failed an edit whenever the database's application touched the
 * file at that instant. Its busy handler sleeps in steps of 1 to 100 ms and
 * the statement deadline cannot interrupt it, so this stays well under the
 * two seconds the host allows a bounded request beyond its deadline. A
 * request sent without that margin can answer this much late, after the host
 * has given up on it, when it meets a lock in its deadline's last moments.
 */
const LOCK_WAIT_MS = 600;

/** Bound untrusted SQLite/library failures before IPC and stderr forwarding. */
function describeNativeError(error, fallback) {
  const safeFallback = typeof fallback === 'string' && fallback
    ? fallback
    : 'Unknown error';
  let message;
  try {
    message = error && typeof error.message === 'string' && error.message
      ? error.message
      : String(error);
  } catch {
    message = safeFallback;
  }
  if (!message) message = safeFallback;
  if (message.length <= MAX_NATIVE_ERROR_MESSAGE_LENGTH) return message;
  return message.slice(0, MAX_NATIVE_ERROR_MESSAGE_LENGTH)
    + `... [truncated from ${message.length} characters]`;
}

// ============================================================================
// SQL Path Authority
// ============================================================================

/**
 * Stable identity of the ATTACH/DETACH refusal. Worker errors cross IPC as
 * plain strings, so the code is part of the message as well as `error.code`.
 */
const NATIVE_SQL_ATTACH_BLOCKED = 'ERR_NATIVE_SQL_ATTACH_BLOCKED';

/**
 * Whitespace for the leading-verb check: space and \t \n \v \f \r. SQLite's
 * tokenizer classes \v (0x0B) as illegal rather than space, so skipping it
 * only makes this check refuse statements SQLite would reject anyway.
 */
function isSqliteSpace(code) {
  return code === 0x20 || (code >= 0x09 && code <= 0x0d);
}

/** SQLite's IdChar: ASCII letters, digits, `_`, `$`, and every code unit >= 0x80. */
function isSqliteIdChar(code) {
  return (code >= 0x61 && code <= 0x7a) || (code >= 0x41 && code <= 0x5a)
    || (code >= 0x30 && code <= 0x39) || code === 0x5f || code === 0x24 || code >= 0x80;
}

/**
 * Skip the whitespace and comments SQLite skips before a token, mirroring
 * tokenize.c: `--` runs to `\n` only, `/*` to the first `*\/` (no nesting; an
 * unterminated comment runs to the end), and a U+FEFF byte-order mark at a
 * token start is whitespace (CC_BOM), so `\uFEFFATTACH ...` runs the ATTACH.
 * Between statements SQLite also skips the `;` of empty statements, so
 * `;; ATTACH ...` compiles the ATTACH.
 */
function skipSqlTrivia(sql, index, skipEmptyStatements) {
  for (;;) {
    const code = sql.charCodeAt(index);
    if (isSqliteSpace(code) || code === 0xfeff || (skipEmptyStatements && code === 0x3b)) {
      index++;
    } else if (code === 0x2d && sql.charCodeAt(index + 1) === 0x2d) {
      const end = sql.indexOf('\n', index + 2);
      index = end < 0 ? sql.length : end;
    } else if (code === 0x2f && sql.charCodeAt(index + 1) === 0x2a) {
      const end = sql.indexOf('*/', index + 2);
      index = end < 0 ? sql.length : end + 2;
    } else {
      return index;
    }
  }
}

/**
 * The keyword-shaped token at `index`, ASCII-lowercased, and where it ends.
 * SQLite folds keyword case in ASCII only, so a token containing anything but
 * ASCII letters is an identifier and never one of the keywords compared here.
 */
function readSqlWord(sql, index) {
  let end = index;
  while (end < sql.length && isSqliteIdChar(sql.charCodeAt(end))) end++;
  const word = sql.slice(index, end);
  return { word: /^[A-Za-z]+$/.test(word) ? word.toLowerCase() : word, end };
}

/**
 * The verb of the first statement SQLite would compile from `sql`, looking
 * through `EXPLAIN` and `EXPLAIN QUERY PLAN`.
 */
function leadingStatementVerb(sql) {
  let token = readSqlWord(sql, skipSqlTrivia(sql, 0, true));
  if (token.word !== 'explain') return token.word;
  token = readSqlWord(sql, skipSqlTrivia(sql, token.end, false));
  if (token.word !== 'query') return token.word;
  token = readSqlWord(sql, skipSqlTrivia(sql, token.end, false));
  if (token.word !== 'plan') return token.word;
  return readSqlWord(sql, skipSqlTrivia(sql, token.end, false)).word;
}

/**
 * Refuse SQL that would ATTACH or DETACH a database.
 *
 * The connections here are real-filesystem SQLite handles. ATTACH opens any
 * path the process can reach: it reads every existing database, writes into
 * it, and turns any existing empty file into one (even under a read-only
 * open, which blocks writes through the attached schema but not ATTACH or the
 * reads). It would make the bound path meaningless, so it is never allowed.
 *
 * Checking the first statement's leading verb is complete because ATTACH and
 * DETACH only exist as a whole statement: SQLite rejects them at compile time
 * inside WITH, a subquery, VALUES or a trigger body, and the `sqlite_attach`
 * function they compile to is not callable by name. Every caller passes a
 * string whose FIRST statement is the only one it compiles (prepare, allAsync,
 * AsyncDatabase.all/run); exec, which runs every statement, is rebuilt below
 * as a per-statement walk that checks each one before compiling it.
 *
 * EXPLAIN ATTACH is refused too, so this guard never depends on EXPLAIN
 * semantics. Non-string SQL is refused because the binding coerces it with
 * ToString: an array ['ATTACH ...'] would otherwise compile unchecked.
 *
 * The bundled runtime enforces the same rule in C: every connection installs
 * an authorizer at open that refuses ATTACH and DETACH (runVacuumInto uses
 * the runtime's one exception), so a future SQLite tokenizer change that this
 * mirror misses still cannot attach a file. This check stays in front for its
 * specific error code.
 */
function assertSqlPathAuthority(sql) {
  if (typeof sql !== 'string') {
    throw new TypeError('Native SQLite requires SQL text as a string');
  }
  const verb = leadingStatementVerb(sql);
  if (verb !== 'attach' && verb !== 'detach') return;
  const reason = verb === 'attach'
    ? 'it can open, read or write a database file outside the one this editor opened'
    : 'this editor keeps one database per connection, so there is nothing to detach';
  const error = new Error(
    `${verb.toUpperCase()} is not allowed on the native SQLite engine: ${reason}. ` +
    `(${NATIVE_SQL_ATTACH_BLOCKED})`
  );
  error.code = NATIVE_SQL_ATTACH_BLOCKED;
  throw error;
}

const SQLITE_AUTH = 23;

/**
 * Visit an error and everything it wraps: AggregateError members and `cause`
 * chains (deadline, cancellation and cleanup wrappers nest them). Bounded and
 * cycle-safe because the values come from the runtime.
 */
function forEachWrappedError(error, visit, depth = 0, seen = new Set()) {
  if (!error || typeof error !== 'object' || depth > 8 || seen.has(error)) return;
  seen.add(error);
  visit(error);
  if (Array.isArray(error.errors)) {
    for (const member of error.errors) forEachWrappedError(member, visit, depth + 1, seen);
  }
  forEachWrappedError(error.cause, visit, depth + 1, seen);
}

/**
 * The runtime's authorizer denies only ATTACH, DETACH, the ATTACH inside
 * VACUUM INTO and the PRAGMAs that set a file path, so SQLITE_AUTH on these
 * connections is exactly one of those refusals, wherever a wrapper put it.
 */
function isPathAuthorityRefusal(error) {
  let found = false;
  forEachWrappedError(error, candidate => { if (candidate.errno === SQLITE_AUTH) found = true; });
  return found;
}

/**
 * Error text for the IPC reply. The authorizer's refusal gets its code, and
 * every other failure it was wrapped with (a failed savepoint cleanup, a
 * failed deadline cleanup, a cancellation) is kept rather than replaced.
 */
function describeWorkerError(error) {
  if (!isPathAuthorityRefusal(error)) return describeNativeError(error, 'Unknown native worker error');
  const others = [];
  forEachWrappedError(error, candidate => {
    // An AggregateError's own message repeats its members; the refusal is
    // replaced by the coded text below.
    if (candidate.errno === SQLITE_AUTH || Array.isArray(candidate.errors)) return;
    const message = describeNativeError(candidate, 'Unknown error');
    if (!others.includes(message)) others.push(message);
  });
  const text = 'The native SQLite engine refused a statement that would ATTACH, DETACH or ' +
    'VACUUM INTO a database other than the one this editor opened, or set a file path ' +
    'through a PRAGMA. ' +
    `(${NATIVE_SQL_ATTACH_BLOCKED})` + others.map(message => `; ${message}`).join('');
  // The same IPC bound as every other worker error.
  return describeNativeError({ message: text }, 'Unknown native worker error');
}

/** A failed batch whose savepoint cleanup also failed, keeping both errors for describeWorkerError. */
function batchCleanupError(error, cleanupError) {
  return new AggregateError(
    [error, cleanupError],
    `Batch failed (${String(error)}); savepoint cleanup failed (${String(cleanupError)})`
  );
}

/**
 * Install the guard on the connection classes themselves, once, before any
 * connection exists. Every handle this worker opens (the primary, the
 * AsyncDatabase reader, dedicated cell-read snapshots) and every RPC that
 * reaches SQL then goes through it, including any added later.
 */
function installSqlPathAuthorityGuard() {
  const rawPrepare = Database.prototype.prepare;
  Database.prototype.prepare = function prepare(sql, ...rest) {
    assertSqlPathAuthority(sql);
    return rawPrepare.call(this, sql, ...rest);
  };

  // The native exec runs every statement in the string, so checking only the
  // first would miss `SELECT 1; ATTACH ...`. Executing one statement at a
  // time through the guarded prepare lets SQLite's own parser find each
  // boundary, and runs earlier DDL before a later statement that needs it is
  // compiled. It is not a drop-in sqlite3_exec: it materializes each
  // statement's rows, caps a script at MAX_QUERY_STATEMENTS, and refuses
  // parameter tokens (sqlite3_exec binds them as NULL). Every caller sends one
  // parameterless statement.
  Database.prototype.exec = function exec(sql) {
    executeQuery(this, sql, []);
  };

  const guardAsync = (prototype, name) => {
    const raw = prototype?.[name];
    if (typeof raw !== 'function') return;
    prototype[name] = function (sql, ...rest) {
      try {
        assertSqlPathAuthority(sql);
      } catch (error) {
        return Promise.reject(error);
      }
      return raw.call(this, sql, ...rest);
    };
  };
  guardAsync(Database.prototype, 'allAsync');
  guardAsync(AsyncDatabase?.prototype, 'all');
  guardAsync(AsyncDatabase?.prototype, 'run');
}

installSqlPathAuthorityGuard();

// Both stdio handles changed API in the same txiki generation. Detect once so
// the legacy path stays identical and the WHATWG handles remain locked to one
// reader/writer for the worker's lifetime.
const usesLegacyStdio = typeof tjs.stdout.write === 'function';
const stdoutWriter = usesLegacyStdio ? null : tjs.stdout.getWriter();
const stdinReader = usesLegacyStdio ? null : tjs.stdin.getReader();

// ============================================================================
// Database State
// ============================================================================

/** Currently open database instance */
let db = null;
let databasePath = null;
let databaseReadOnly = false;
/**
 * The file the main connection's handle is on, as the runtime recorded it at
 * the open ("device:inode", on Windows "serial:index"): undefined when the
 * runtime library could not be loaded, null when it recorded none.
 */
let databaseFile;

/** Optional second connection used only for bounded reads outside transactions. */
let asyncDb = null;
let asyncCapabilityProbed = false;
let asyncCapabilitySupported = false;

/** AbortControllers for async operations addressable by their request id. */
const activeOperations = new Map();
const queryPlanDatabases = new WeakSet();
// Connections whose runtime library failed to load; the error is reported once.
const runtimeLoadFailures = new WeakSet();
// Connections whose loaded runtime library serves packed grid pages.
const cellPackDatabases = new WeakSet();
// Connections whose runtime has sqlite_explorer_like_any (global filters).
const likeAnyDatabases = new WeakSet();
// Probe failures of a loaded runtime that prepareGridPage has not reported.
const unreportedRuntimeErrors = new WeakMap();

/**
 * Load the runtime library on a connection, then probe the functions the grid
 * may lack. Explain loads it too, so whichever runs first probes; the grid
 * reports the failures on its next page.
 */
function loadRuntimeLibrary(db, library) {
  db.loadExtension(library, 'sqlite3_sqliteexplorer_init');
  queryPlanDatabases.add(db);
  const errors = {};
  try {
    executeQuery(db, 'SELECT sqlite_explorer_cell_pack(1, 1, 2)', []);
    cellPackDatabases.add(db);
  } catch (error) {
    errors.cellPackError = error instanceof Error ? error.message : String(error);
  }
  try {
    executeQuery(db, "SELECT sqlite_explorer_like_any('a', 'A')", []);
    likeAnyDatabases.add(db);
  } catch (error) {
    errors.likeAnyError = error instanceof Error ? error.message : String(error);
  }
  if (errors.cellPackError || errors.likeAnyError) unreportedRuntimeErrors.set(db, errors);
}

/**
 * SQLite takes the files it keeps beside a database (its rollback journal,
 * write-ahead log and that log's index) as part of the database: it plays a
 * journal back into it, reads a log's pages as its pages and copies them in,
 * and writes the database's pages into whichever file is at those names. Such
 * a file is used only when its owner could write the database itself: this
 * account, the database's owner or root, or any account where the database's
 * mode lets its group or everyone write it. A journal that another connection
 * is still writing (SQLite does not find it needs recovering, and it has begun
 * with its header) is used too. A name that is also another file's is never
 * used. Not checked here on Windows, where this runtime reports no owner:
 * there the runtime library's VFS holds the rule on the file SQLite opens
 * (register_beside_vfs in src/runtime/query-plan.c), and the open meets it at
 * once (besideRefusalAtOpen). The host keeps the
 * same rule (assertSidecarsUsable in src/pagedWritableSave.ts), and so does
 * natives/write-lock.js. Checked before the open and before each request,
 * as SQLite looks those files up again at each transaction.
 * Resolves to the refusal's message, or null.
 */
const SIDECAR_SUFFIXES = ['-journal', '-wal', '-shm'];
const SIDECARS_UNCHECKED = /\.exe$/i.test(String(tjs.exePath));
let ownAccount;

/**
 * The database is opened by its bare name from inside its folder, held as
 * this process's working folder from the open on, and so is every further
 * connection to it (the second connection, cell read sessions). The runtime
 * library's VFS opens, looks up and removes a file named by that folder's
 * path by its bare name (register_folder_vfs in src/runtime/query-plan.c), so
 * SQLite finds the files it keeps beside the database in that folder at every
 * transaction, even after its path leads to another folder. The folder is entered by its path once, and its identity
 * is then read from the folder held, never from the path again; where the
 * host gives the folder it expects (the one its checks before the open
 * read), another one is refused. Not on Windows,
 * which keeps the path. Without the runtime library the bare name is made
 * whole from the path. One database at a time: an open moves to
 * the new database's folder, and a close leaves the folder.
 */
const STARTING_FOLDER = tjs.cwd;
let databaseName = null;

function enterDatabaseFolder(path, expectedFolder) {
  return (async () => {
    const slash = path.lastIndexOf('/');
    if (SIDECARS_UNCHECKED || slash < 0 || slash === path.length - 1) return { name: path };
    tjs.chdir(path.slice(0, slash) || '/');
    const held = await tjs.stat('.');
    const folder = `${held.dev}:${held.ino}`;
    if (typeof expectedFolder === 'string' && expectedFolder !== folder) {
      leaveDatabaseFolder();
      throw new Error(`The database file '${path}' is in a folder that changed while it was being opened; nothing was opened. Reload Database to open it again.`);
    }
    return { name: path.slice(slash + 1), folder };
  })();
}

/**
 * Whether `path` now leads to a file of another path (Windows): its final
 * path, as the system gives it for the file it opens, is not `path` itself,
 * compared without the extended-length prefix and the case of its letters.
 * False where it cannot be resolved.
 */
async function leadsElsewhere(path) {
  let found;
  try {
    found = await tjs.realPath(path);
  } catch {
    return false;
  }
  const plain = text => String(text).replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '').toLowerCase();
  return plain(found) !== plain(path);
}

function leaveDatabaseFolder() {
  if (SIDECARS_UNCHECKED) return;
  try { tjs.chdir(STARTING_FOLDER); } catch { try { tjs.chdir('/'); } catch { /* stays */ } }
}

/**
 * Whether the runtime library's VFS is the one judge of the file beside the
 * database with `suffix`: it judges that kind on each open SQLite makes and
 * replaces one it refuses that holds nothing SQLite would recover
 * (sqlite_explorer_beside_judges names it), so this script leaves it to the
 * VFS and checks by name only the kinds it does not name. Not on Windows,
 * where nothing is checked here.
 */
function besideJudgedByLibrary(suffix) {
  return !SIDECARS_UNCHECKED && Boolean(openedFileReader) && judgedBeside.includes(suffix);
}

function sidecarRefusal(sqliteName, shownPath = sqliteName) {
  return (async () => {
    if (SIDECARS_UNCHECKED) return null;
    const checked = SIDECAR_SUFFIXES.filter(suffix => !besideJudgedByLibrary(suffix));
    if (checked.length === 0) return null;
    // Asked all at once: each is a trip through the runtime's thread pool,
    // and this runs before every request. By the name SQLite opens.
    const [database, ...beside] = await Promise.all([
      tjs.stat(sqliteName),
      ...checked.map(suffix => tjs.lstat(sqliteName + suffix))
    ].map(asked => asked.catch(() => null)));
    if (!database) return null;
    if (ownAccount === undefined) {
      try {
        ownAccount = tjs.system.userInfo.userId;
      } catch {
        // No account entry for this id: the process's own folder in /proc has its id.
        ownAccount = await tjs.lstat('/proc/self').then(stats => stats.uid, () => null);
      }
    }
    let rules;
    // Asked only when a file there needs them.
    const besideRules = async () => (rules ??= await readBesideRules(sqliteName));
    for (const [index, suffix] of checked.entries()) {
      const stats = beside[index];
      if (!stats || (stats.mode & 0o170000) !== 0o100000) continue;
      // Where this account's id cannot be read its own files cannot be told
      // from others', so the owner is not compared.
      const answer = ownAccount === null || stats.uid === ownAccount || stats.uid === database.uid || stats.uid === 0
        ? true
        : await ownerMayChange(sqliteName, stats.uid);
      const ownerMay = answer === true
        || (suffix === '-journal' && await journalBeingWritten(sqliteName, sqliteName + suffix, stats));
      if (!ownerMay) return besideMessage(shownPath + suffix, answer === null ? UNCHECKED_REASON : OWNER_REASON);
      if (stats.nlink > 1 && ((await besideRules()) & 1)) return besideMessage(shownPath + suffix, SECOND_NAME_REASON);
    }
    return null;
  })();
}

/*
 * Why a file beside the database is not used, as the host words it
 * (assertSidecarsUsable in src/pagedWritableSave.ts) and natives/write-lock.js
 * too. None of them has the file removed: a journal or a log can hold the
 * only copy of what was last written. The copy of the database left out a
 * file of another account, and takes along one that is this account's.
 */
const OWNER_REASON = 'it belongs to another account, which the database\'s owner and permissions do not let change the database. Ask the person who uses that account about it, or copy the database file alone into a folder of your own and open the copy.';
const SECOND_NAME_REASON = 'it is also the name of another file, in a folder where other accounts can add files. Copy the database together with that file into a folder of your own and open the copy.';
const NOT_FILE_REASON = 'it is not a regular file. Copy the database file alone into a folder of your own and open the copy.';
const LINK_REASON = 'it is a link, which SQLite does not open. Copy the database file alone into a folder of your own and open the copy.';
const UNCHECKED_REASON = 'SQLite Explorer could not check it. Try again, or copy the database file alone into a folder of your own and open the copy.';
const HELD_FILE_REASON = 'it is a database, or the log index of one, that SQLite Explorer already has open. Copy the database file alone into a folder of your own and open the copy.';
const WRITERS_REASON = 'it can be changed by accounts that cannot change the database. Give it the same permissions as the database and none inherited from its folder (or ask its owner to), then open the database again.';
const ELSEWHERE_REASON = 'a rollback journal beside the database names it, and it is not a file of the database\'s folder. Open the database with the program that wrote the journal first.';
const besideMessage = (name, reason) => `SQLite Explorer does not use '${name}', which SQLite would take as part of the database: ${reason}`;

/**
 * What decides about the files beside the database at `sqliteName` (by its
 * bare name, in the folder held): 1 when other accounts can add names to its
 * folder. From the runtime library (sqlite_explorer_beside_rules, which also
 * reads access lists on macOS) or, without it, from owners and modes.
 */
async function readBesideRules(sqliteName) {
  if (openedFileReader) {
    try {
      return Number(executeQuery(openedFileReader, 'SELECT sqlite_explorer_beside_rules(?)', [sqliteName]).values[0]?.[0]) || 0;
    } catch {
      // Not answered: as without the library.
    }
  }
  const slash = sqliteName.lastIndexOf('/');
  const folder = await tjs.stat(slash < 0 ? '.' : sqliteName.slice(0, slash) || '/').catch(() => null);
  const othersAddNames = !folder || (folder.uid !== ownAccount && folder.uid !== 0) || (folder.mode & 0o022) !== 0;
  return othersAddNames ? 1 : 0;
}

/**
 * Whether the account `uid` may change the database at `sqliteName` (by its
 * bare name, in the folder held), as the runtime library judges the owner of
 * a file beside it (sqlite_explorer_owner_may: by the first class of the
 * database's rights that applies to that account, its access list first).
 * Null without the library, or where it gives no answer: nothing here reads
 * the database's access list, so no other account's file is used, and the
 * refusal says it could not be checked.
 */
async function ownerMayChange(sqliteName, uid) {
  if (openedFileReader) {
    try {
      const value = executeQuery(openedFileReader, 'SELECT sqlite_explorer_owner_may(?, CAST(? AS INTEGER))', [sqliteName, uid]).values[0]?.[0];
      const may = value === null || value === undefined ? NaN : Number(value);
      if (may === 0 || may === 1) return may === 1;
    } catch {
      // Not answered: as without the library.
    }
  }
  return null;
}

function forgetBesideRefusal() {
  if (!openedFileReader) return;
  try {
    executeQuery(openedFileReader, 'SELECT sqlite_explorer_refused_file()', []);
  } catch {
    // Nothing noted is the same.
  }
}

/**
 * Where the runtime library's VFS refuses a file beside the database
 * (folder_open in src/runtime/query-plan.c), the statement fails with
 * SQLITE_CANTOPEN; this words that refusal, or a
 * link at such a name, which SQLite does not open. On Windows a name SQLite
 * would look up outside the database's folder (9, beside_access there) fails
 * it with SQLITE_IOERR instead. Null when it recorded none.
 */
function refusedBesideMessage(error) {
  let code = 0;
  forEachWrappedError(error, candidate => { if ([10, 14].includes(Number(candidate?.errno) & 0xff)) code = candidate.errno & 0xff; });
  if (!code || !openedFileReader) return null;
  let refused;
  try {
    refused = executeQuery(openedFileReader, 'SELECT sqlite_explorer_refused_file()', []).values[0]?.[0];
  } catch {
    return null;
  }
  const match = typeof refused === 'string' ? /^([1-689]) (.*)$/s.exec(refused) : null;
  if (!match || (match[1] === '9') !== (code === 10)) return null;
  return besideMessage(match[2], [OWNER_REASON, SECOND_NAME_REASON, NOT_FILE_REASON, LINK_REASON, UNCHECKED_REASON, HELD_FILE_REASON, null, WRITERS_REASON, ELSEWHERE_REASON][Number(match[1]) - 1]);
}

/**
 * Windows, where this script reads no owner of a file (SIDECARS_UNCHECKED)
 * and the host cannot either: the runtime library's check of the files
 * beside the database (register_beside_vfs in src/runtime/query-plan.c) is
 * met at the open, by one read of the database that does not wait. Only its
 * refusal counts; any other failure is met again by the request that reads
 * next. The refusal's message, or null.
 */
function besideRefusalAtOpen(connection) {
  forgetBesideRefusal();
  try {
    executeQuery(connection, 'PRAGMA schema_version', []);
    return null;
  } catch (error) {
    return refusedBesideMessage(error);
  }
}

/**
 * Whether the journal at `name`, the regular file `seen` (its lstat), belongs
 * to a transaction another connection is writing: it starts with its header,
 * and SQLite does not refuse a read-only connection's read for a journal that
 * needs recovering. Its first byte is read through the runtime library
 * (sqlite_explorer_peek), which opens the name without following a link and
 * without waiting, and only where that open finds the file `seen`; without
 * the library, no.
 */
function journalBeingWritten(sqliteName, name, seen) {
  return (async () => {
    if (!openedFileReader) return false;
    let look;
    try {
      look = executeQuery(openedFileReader, 'SELECT sqlite_explorer_peek(?, 0, 1)', [name]).values[0]?.[0];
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
      // SQLITE_READONLY: the journal needs recovering, which no read-only connection does.
      return (error?.errno & 0xff) !== 8;
    } finally {
      try { probe?.close(); } catch { /* not opened */ }
    }
  })();
}

/**
 * Whether a look of one byte (sqlite_explorer_peek) found the regular file
 * `seen` (its lstat: device and number) and its first byte is not 0.
 */
function startsAsJournal(look, seen) {
  const found = typeof look === 'string' ? /^file ([0-9]+):([0-9]+) [0-9]+ ([0-9a-f]{2})$/.exec(look) : null;
  return found !== null && found[1] === String(seen?.dev) && found[2] === String(seen?.ino) && found[3] !== '00';
}

/**
 * A connection to no file on which the runtime library returns, once, what it
 * recorded about the file of the last connection opened since
 * (sqlite3_sqliteexplorerfile_init in src/runtime/query-plan.c). Loaded at
 * the first open; false when loading failed.
 */
let openedFileReader;
let openedFileReaderError;
/** Whether that library makes a save's copy through its directory's descriptor (makeOutput). */
let outputsReady = false;
/** Whether it also makes one in a folder other files are in (makeOutput's `shared`). */
let outputsShared = false;
/** Whether that library names a file it made beside the database without the database's list. */
let listMissedReadable = false;
/** Whether that library names a file it made beside the database without the database's group or with what its folder hands down. */
let rightsMissedReadable = false;
/** Whether that library names the files beside the database its VFS replaced. */
let replacedReadable = false;
/** The suffixes of the files beside a database that library's VFS judges (sqlite_explorer_beside_judges). */
let judgedBeside = [];

/**
 * The whole name of the last file SQLite made beside the database without
 * the database's access list, where the database has one past its mode and
 * a step of giving it failed (open_beside in src/runtime/query-plan.c); null
 * where none was made since the last call. The host says so once.
 */
function besideListMissed() {
  if (!openedFileReader || !listMissedReadable) return null;
  try {
    const name = executeQuery(openedFileReader, 'SELECT sqlite_explorer_beside_list_missed()', []).values[0]?.[0];
    return typeof name === 'string' ? name : null;
  } catch {
    return null;
  }
}

/**
 * The whole name of the last file SQLite made beside the database whose
 * rights could not be made the database's, a tab, and what it has instead
 * (open_beside in src/runtime/query-plan.c): its group gets nothing, or it
 * keeps what its folder hands down. Null where none was made since the last
 * call. The host says so once.
 */
function besideRightsMissed() {
  if (!openedFileReader || !rightsMissedReadable) return null;
  try {
    const text = executeQuery(openedFileReader, 'SELECT sqlite_explorer_beside_rights_missed()', []).values[0]?.[0];
    return typeof text === 'string' && text.includes('\t') ? text : null;
  } catch {
    return null;
  }
}

/**
 * The files beside the database the runtime library's VFS replaced instead of
 * refusing since the last call, one line each, the whole name and the owner
 * tab-separated (sqlite_explorer_beside_replaced in src/runtime/query-plan.c);
 * null where none was. The host says each one.
 */
function besideReplaced() {
  if (!openedFileReader || !replacedReadable) return null;
  try {
    const text = executeQuery(openedFileReader, 'SELECT sqlite_explorer_beside_replaced()', []).values[0]?.[0];
    return typeof text === 'string' ? text.split('\n') : null;
  } catch {
    return null;
  }
}

/**
 * The suffixes of the kinds sqlite_explorer_beside_judges names, as
 * `answer` gives it ("journal,wal" or "journal,wal,shm"); none where it
 * gives no answer, as from a library without it. Also in natives/write-lock.js.
 */
function judgedKinds(answer) {
  try {
    const kinds = answer();
    return typeof kinds === 'string'
      ? kinds.split(',').map(kind => `-${kind}`).filter(suffix => ['-journal', '-wal', '-shm'].includes(suffix))
      : [];
  } catch {
    return [];
  }
}

function prepareOpenedFileReader(library) {
  if (openedFileReader !== undefined || typeof library !== 'string') return;
  let reader;
  try {
    reader = new Database(':memory:');
    reader.loadExtension(library, 'sqlite3_sqliteexplorerfile_init');
    openedFileReader = reader;
    try {
      // 0 where it can, NULL where its VFS's calls are not in use.
      const ready = executeQuery(reader, "SELECT sqlite_explorer_output_done('')", []).values[0]?.[0];
      outputsReady = ready !== null && ready !== undefined && Number(ready) === 0;
      // A library with the seventh argument refuses this one by its own message.
      if (outputsReady) {
        try {
          executeQuery(reader, "SELECT sqlite_explorer_output_make('', '', '', '', '', 0, 2)", []);
        } catch (error) {
          outputsShared = /whether other files are in the folder/.test(String(error?.message ?? error));
        }
      }
    } catch {
      // A library without the folder VFS has no such function.
      outputsReady = false;
    }
    try {
      executeQuery(reader, 'SELECT sqlite_explorer_beside_list_missed()', []);
      listMissedReadable = true;
    } catch {
      // A library that gives the files beside a database no list.
      listMissedReadable = false;
    }
    try {
      executeQuery(reader, 'SELECT sqlite_explorer_beside_rights_missed()', []);
      rightsMissedReadable = true;
    } catch {
      // A library that gives the files beside a database only its list.
      rightsMissedReadable = false;
    }
    try {
      executeQuery(reader, 'SELECT sqlite_explorer_beside_replaced()', []);
      replacedReadable = true;
    } catch {
      // A library that replaces no file beside a database.
      replacedReadable = false;
    }
    judgedBeside = judgedKinds(() => executeQuery(reader, 'SELECT sqlite_explorer_beside_judges()', []).values[0]?.[0]);
  } catch (error) {
    try { reader?.close(); } catch { /* the reader is not used */ }
    openedFileReader = false;
    openedFileReaderError = describeNativeError(error, 'Unknown runtime library error');
  }
}

/** The record since the last call: "device:inode", or null. */
function takeOpenedFile() {
  const value = executeQuery(openedFileReader, 'SELECT sqlite_explorer_opened_file()', []).values[0]?.[0];
  return typeof value === 'string' ? value : null;
}

/**
 * The ids of private groups as the runtime library takes them: decimal ids
 * joined by commas, at most 4,096 whole numbers from 0 to 4294967295, from a
 * plain array. Anything else gives none.
 */
function privateGroupsText(ids) {
  return Array.isArray(ids) && ids.length <= 4096 && ids.every((each) => Number.isInteger(each) && each >= 0 && each <= 4294967295) ? ids.join(',') : '';
}

/**
 * Open a connection with `open` and return it with the file its handle is
 * on: undefined without the runtime library, null when none was recorded.
 */
function openRecordingFile(open) {
  if (!openedFileReader) return { connection: open(), file: undefined };
  takeOpenedFile();
  const connection = open();
  try {
    return { connection, file: takeOpenedFile() };
  } catch (error) {
    try { Promise.resolve(connection.close()).catch(() => {}); } catch { /* the error below is reported */ }
    throw error;
  }
}

/**
 * Whether a further connection opened by path is on the main connection's
 * file. Where the main connection's file has no record (Windows makes none on
 * some volumes, and the host then goes by the name), a further one with no
 * record is taken as well.
 */
function onDatabaseFile(file) {
  return databaseFile === undefined || file === databaseFile;
}

/** A read-only connection by path, refused unless it is on the main connection's file. */
function openReadOnlyOnDatabaseFile(path) {
  const { connection, file } = openRecordingFile(() => new Database(path, { readOnly: true }));
  if (onDatabaseFile(file)) return connection;
  connection.close();
  throw new Error('The database file changed while it was open');
}

/** TEMP export spools owned by the interruptible secondary connection. */
const exportSpools = new Set();

/** Map of prepared statements by ID */
const statements = new Map();
let stmtCounter = 0;
let savepointCounter = 0;

/** Dedicated, bracketed read connections keyed by opaque session id. */
const cellReadSessions = new Map();
const closedCellReadSessionIds = new Set();

/** The wait set on the main connection; SQLite gives a new connection 0. */
let mainLockWaitMs = 0;

/**
 * Give the main connection `LOCK_WAIT_MS`, except while a cell read session
 * holds a snapshot on a handle of its own: only this thread can end that
 * session, so a statement waiting for its lock would hold up the one thread
 * that could and then fail as it does at once.
 */
function syncMainLockWait(database) {
  let wanted = LOCK_WAIT_MS;
  for (const session of cellReadSessions.values()) {
    if (!session.usesMainConnection) { wanted = 0; break; }
  }
  if (wanted === mainLockWaitMs) return;
  database.exec(`PRAGMA busy_timeout = ${wanted}`);
  mainLockWaitMs = wanted;
}

// ============================================================================
// Message Protocol
// ============================================================================

/**
 * Write a length-prefixed V8-serialized message to stdout.
 *
 * @param {object} msg - Message to send
 */
async function writeMessage(msg) {
  const serialized = v8.serialize(msg);
  const header = new Uint8Array(HEADER_SIZE);
  const view = new DataView(header.buffer);
  view.setUint32(0, serialized.byteLength, false); // big-endian

  if (usesLegacyStdio) {
    await tjs.stdout.write(header);
    await tjs.stdout.write(serialized);
    return;
  }

  await stdoutWriter.write(header);
  await stdoutWriter.write(serialized);
}

/**
 * Adapt arbitrary stream chunks into exact-size reads while retaining bytes
 * that belong to later headers or messages.
 *
 * @param {() => Promise<{value?: Uint8Array, done: boolean}>} readChunk
 * @returns {(buffer: Uint8Array) => Promise<number>}
 */
function createExactReader(readChunk) {
  let pending = new Uint8Array(0);
  let pendingOffset = 0;
  let ended = false;

  return async function readExactFromChunks(buffer) {
    let totalRead = 0;

    while (totalRead < buffer.byteLength) {
      if (pendingOffset >= pending.byteLength) {
        if (ended) return totalRead;

        const { value, done } = await readChunk();
        if (done) {
          ended = true;
          return totalRead;
        }
        if (!value || value.byteLength === 0) continue;

        pending = value;
        pendingOffset = 0;
      }

      const copyLength = Math.min(
        buffer.byteLength - totalRead,
        pending.byteLength - pendingOffset
      );
      buffer.set(
        pending.subarray(pendingOffset, pendingOffset + copyLength),
        totalRead
      );
      pendingOffset += copyLength;
      totalRead += copyLength;
    }

    return totalRead;
  };
}

const readStreamExact = usesLegacyStdio
  ? null
  : createExactReader(() => stdinReader.read());

/**
 * Read exactly N bytes from stdin into buffer.
 * txiki-js stdin.read() API: read(buffer: Uint8Array) => Promise<number>
 * It reads into the provided buffer and returns the number of bytes read.
 *
 * @param {Uint8Array} buffer - Buffer to read into
 * @returns {Promise<number>} Total bytes read, 0 on EOF
 */
async function readExact(buffer) {
  if (!usesLegacyStdio) {
    return readStreamExact(buffer);
  }

  let totalRead = 0;
  const length = buffer.byteLength;

  while (totalRead < length) {
    // Create a view into the remaining portion of the buffer
    const remaining = new Uint8Array(buffer.buffer, buffer.byteOffset + totalRead, length - totalRead);
    const n = await tjs.stdin.read(remaining);

    if (n === 0 || n === null || n === undefined) {
      // EOF reached before filling buffer
      return totalRead;
    }

    totalRead += n;
  }

  return totalRead;
}

/**
 * Read a length-prefixed V8-serialized message from stdin.
 *
 * @returns {Promise<object|null>} Parsed message or null on EOF
 */
async function readMessage() {
  // Read 4-byte length header
  const header = new Uint8Array(HEADER_SIZE);
  const headerRead = await readExact(header);

  if (headerRead === 0) {
    return null; // EOF
  }

  if (headerRead < HEADER_SIZE) {
    throw new Error(`Incomplete header: got ${headerRead} bytes, expected ${HEADER_SIZE}`);
  }

  const view = new DataView(header.buffer);
  const length = view.getUint32(0, false); // big-endian

  if (length === 0) {
    return {};
  }

  // Read message body
  const body = new Uint8Array(length);
  const bodyRead = await readExact(body);

  if (bodyRead < length) {
    throw new Error(`Incomplete body: got ${bodyRead} bytes, expected ${length}`);
  }

  return v8.deserialize(body);
}

/**
 * Probe the exact AsyncDatabase surface used by this worker. Aborting a finite
 * in-flight query must reject with the bundled binding's "Aborted" error, and
 * the same connection must remain usable afterwards. Escalating finite bounds
 * give a delayed timer a wider delivery window without making startup depend
 * on an unbounded query: at most 41 million recursive rows are requested. Once
 * an abort has been delivered, a normal reply is still inconclusive: SQLite
 * may have finished before the event loop delivered its queued success.
 * Retry with a fresh signal within the same finite three-query budget.
 */
function probeAsyncDatabase(candidate) {
  return (async () => {
    if (
      !candidate ||
      typeof candidate.close !== 'function' ||
      typeof candidate.run !== 'function' ||
      typeof candidate.all !== 'function'
    ) {
      return false;
    }

    let controller = new AbortController();
    let operationInFlight = false;
    let abortFired = false;
    let abortDeliveredInFlight = false;
    const deliverAbort = () => {
      // Retain this timer across inconclusive attempts. Once overdue, it can
      // land during the next larger query instead of being cleared and reset.
      abortFired = true;
      abortDeliveredInFlight = operationInFlight;
      controller.abort();
    };
    let abortTimer = setTimeout(deliverAbort, 10);
    let signalSupported = false;
    try {
      const rowBounds = [1000000, 8000000, 32000000];
      for (const rowBound of rowBounds) {
        if (abortFired) {
          controller = new AbortController();
          abortFired = false;
          abortDeliveredInFlight = false;
          abortTimer = setTimeout(deliverAbort, 10);
        }
        const probeSql =
          'WITH RECURSIVE sqlite_explorer_probe(value) AS (' +
          `SELECT 1 UNION ALL SELECT value + 1 FROM sqlite_explorer_probe WHERE value < ${rowBound}` +
          ') SELECT max(value) AS value FROM sqlite_explorer_probe';
        operationInFlight = true;
        try {
          await candidate.all(probeSql, [], { signal: controller.signal });
        } catch (err) {
          if (!abortDeliveredInFlight || (err && err.message) !== 'Aborted') {
            console.error('[native-worker] AsyncDatabase signal probe rejected without confirming cancellation:',
              describeNativeError(err, 'Unknown probe failure'),
              `abort delivered while awaiting query: ${abortDeliveredInFlight}`);
            return false;
          }
          signalSupported = true;
          break;
        } finally {
          operationInFlight = false;
        }

        // Awaiting the reply does not prove the native job is still running.
        // Only an actual abort rejection establishes cancellation support.
        // Keep an undelivered timer pending, or rearm a delivered one above.
      }
    } finally {
      operationInFlight = false;
      clearTimeout(abortTimer);
    }

    if (!signalSupported) {
      // No finite attempt confirmed cancellation. Do not use this connection
      // for operations that require host interruption.
      console.error('[native-worker] AsyncDatabase cancellation support was not confirmed within the bounded probe');
      return false;
    }

    try {
      const rows = await candidate.all('SELECT 1 AS value', []);
      const healthy = Array.isArray(rows) && rows[0]?.value === 1;
      if (!healthy) console.error('[native-worker] AsyncDatabase post-abort health check returned an unexpected value');
      return healthy;
    } catch (error) {
      console.error('[native-worker] AsyncDatabase post-abort health check failed:',
        describeNativeError(error, 'Unknown health-check failure'));
      return false;
    }
  })();
}

/** Fail closed to the sync connection unless transaction absence is explicit. */
function isExplicitlyOutsideTransaction(database) {
  if (!database) return false;
  try {
    const transactionState = typeof database.inTransaction === 'function'
      ? database.inTransaction()
      : database.inTransaction;
    return transactionState === false;
  } catch {
    return false;
  }
}

function shouldUseAsyncDatabase(database, asyncDatabase) {
  return Boolean(asyncDatabase) && isExplicitlyOutsideTransaction(database);
}

/**
 * When the request in progress must end. SQLite's progress handler checks the
 * deadline every 1000 steps of one statement; a batch of statements that each
 * take fewer checks this between them (checkRequestDeadline).
 */
let requestDeadlineAt;

/** Stop a batch between statements once its request deadline has passed. */
function checkRequestDeadline() {
  if (requestDeadlineAt !== undefined && Date.now() >= requestDeadlineAt) {
    const error = new Error('interrupted');
    error.errno = 9;
    throw error;
  }
}

/** Keep every synchronous SQLite step inside the host request deadline. */
function runWithQueryDeadline(database, timeoutMs, operation) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error('Query timeout must be a positive finite number');
  }
  if (
    !database ||
    typeof database.setQueryDeadline !== 'function' ||
    typeof database.clearQueryDeadline !== 'function'
  ) {
    throw new Error(
      'Native SQLite requires setQueryDeadline and clearQueryDeadline support'
    );
  }

  database.setQueryDeadline(timeoutMs);
  // A deadline set inside another request's keeps the earlier of the two and
  // gives the outer one back when it ends.
  const outerDeadlineAt = requestDeadlineAt;
  requestDeadlineAt = Math.min(outerDeadlineAt ?? Infinity, Date.now() + timeoutMs);
  let cleared = false;
  const finish = (operationError) => {
    let cleanupError;
    if (!cleared) {
      cleared = true;
      requestDeadlineAt = outerDeadlineAt;
      try {
        database.clearQueryDeadline();
      } catch (error) {
        cleanupError = error;
      }
    }
    const primaryError = operationError?.errno === 9
      ? new Error(`Query execution timed out after ${timeoutMs}ms`, { cause: operationError })
      : operationError;
    if (primaryError !== undefined && cleanupError !== undefined) {
      throw new AggregateError(
        [primaryError, cleanupError],
        `${describeNativeError(primaryError, 'Query execution failed')}; ` +
        `clearing the query deadline also failed: ` +
        `${describeNativeError(cleanupError, 'Unknown cleanup error')}`
      );
    }
    if (cleanupError !== undefined) throw cleanupError;
    if (primaryError !== undefined) throw primaryError;
  };

  try {
    const result = operation();
    if (result && typeof result.then === 'function') {
      return Promise.resolve(result).then(
        value => {
          finish();
          return value;
        },
        error => finish(error)
      );
    }
    finish();
    return result;
  } catch (error) {
    finish(error);
  }
}

/** Run one threaded SQLite operation with worker deadline and host cancellation. */
function executeInterruptibleAsyncOperation(requestId, timeoutMs, operation) {
  return (async () => {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new Error('Query timeout must be a positive finite number');
    }
    const active = {
      controller: new AbortController(),
      reason: undefined
    };
    activeOperations.set(requestId, active);
    const deadline = setTimeout(() => {
      if (active.reason === undefined) {
        active.reason = 'deadline';
        active.controller.abort();
      }
    }, timeoutMs);

    try {
      const result = await operation(active.controller.signal);
      if (active.reason === 'deadline') {
        throw new Error(`Query execution timed out after ${timeoutMs}ms`);
      }
      if (active.reason === 'host') {
        const cancellationError = new Error('Operation cancelled');
        cancellationError.name = 'AbortError';
        cancellationError.cancelled = true;
        throw cancellationError;
      }
      return result;
    } catch (error) {
      if (active.reason === 'deadline') {
        throw new Error(`Query execution timed out after ${timeoutMs}ms`, { cause: error });
      }
      if (active.reason === 'host') {
        const cancellationError = new Error('Operation cancelled', { cause: error });
        cancellationError.name = 'AbortError';
        cancellationError.cancelled = true;
        throw cancellationError;
      }
      throw error;
    } finally {
      clearTimeout(deadline);
      if (activeOperations.get(requestId) === active) {
        activeOperations.delete(requestId);
      }
    }
  })();
}

/**
 * VACUUM must run on the interruptible connection and outside transactions.
 *
 * VACUUM INTO attaches its destination, and the runtime's authorizer refuses
 * every ATTACH, so SQL-level VACUUM INTO (which would create an arbitrary file
 * holding a copy of the database) is refused. vacuumInto is the runtime's one
 * exception: it runs a fixed `VACUUM main INTO ?` and accepts this host-chosen
 * destination only for that statement, on the thread running it.
 */
function runVacuumInto(asyncDatabase, database, snapshotPath, signal) {
  if (!asyncDatabase || typeof asyncDatabase.vacuumInto !== 'function') {
    return Promise.reject(
      new Error('Interruptible native database snapshots are unavailable in this runtime')
    );
  }
  if (!isExplicitlyOutsideTransaction(database)) {
    return Promise.reject(
      new Error('Cannot create a native database snapshot during an active transaction')
    );
  }
  if (typeof snapshotPath !== 'string' || snapshotPath.length === 0) {
    return Promise.reject(new Error('A native export snapshot path is required'));
  }
  // Through a promise, so a synchronous throw is reported as a rejection.
  return new Promise(resolve => resolve(asyncDatabase.vacuumInto(snapshotPath, { signal })));
}

/**
 * VACUUM INTO from a read-only connection opened at `sourcePath`, another
 * name of the main connection's file (macOS: `/.vol/<device>/<folder>/<name>`),
 * which the host gives when the folder at the file's own name is not the one
 * it was opened from. Refused unless the connection is on the main
 * connection's file, and when that name cannot be opened: the copy is then
 * not made at all.
 */
async function vacuumFromPath(sourcePath, snapshotPath, signal) {
  if (typeof sourcePath !== 'string' || !sourcePath.startsWith('/.vol/')) {
    throw new Error('A native snapshot source must be a path by folder number');
  }
  if (typeof AsyncDatabase !== 'function') {
    throw new Error('Interruptible native database snapshots are unavailable in this runtime');
  }
  let opened;
  try {
    opened = openRecordingFile(() => new AsyncDatabase(sourcePath, { readOnly: true }));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.error(`[native-worker] ${sourcePath} could not be opened: ${reason}`);
    throw new Error(`The database could not be read from the folder it was opened from (${reason}), and it is not read from the folder now at its path.`);
  }
  const { connection, file } = opened;
  try {
    if (!onDatabaseFile(file)) throw new Error('The database file changed while it was open');
    await connection.all(`PRAGMA busy_timeout = ${LOCK_WAIT_MS}`, []);
    return await runVacuumInto(connection, db, snapshotPath, signal);
  } finally {
    await connection.close();
  }
}

/** Abort one active async operation without affecting queued or future work. */
function cancelOperation(correlationId) {
  const operation = activeOperations.get(correlationId);
  if (!operation) return false;
  if (operation.reason === undefined) {
    operation.reason = 'host';
    operation.controller.abort();
  }
  return true;
}

function closeAsyncDatabase() {
  return (async () => {
    const connection = asyncDb;
    asyncDb = null;
    exportSpools.clear();
    if (!connection || typeof connection.close !== 'function') return;
    await connection.close();
  })();
}

/**
 * Open and probe the optional second connection without breaking sync use.
 * It reads the file and writes only its own TEMP spool, so it is opened
 * read-only whatever the document is: a statement it steps cannot change the
 * file, which `PRAGMA query_only` could not guarantee here because that also
 * refuses the TEMP writes. VACUUM INTO writes its own output file and works
 * on a read-only handle.
 */
function openAsyncDatabase(path) {
  return (async () => {
    await closeAsyncDatabase();
    if (asyncCapabilityProbed && !asyncCapabilitySupported) return;
    if (typeof AsyncDatabase !== 'function') {
      asyncCapabilityProbed = true;
      asyncCapabilitySupported = false;
      return;
    }

    let candidate;
    try {
      let file;
      ({ connection: candidate, file } = openRecordingFile(() => new AsyncDatabase(path, { readOnly: true })));
      if (!onDatabaseFile(file)) {
        await candidate.close();
        console.error('[native-worker] The second connection is not on the database file; using sync fallback');
        return;
      }
      // Before the probe: its first statement reads the schema, and a
      // refusal there turns this connection off until the worker restarts.
      await candidate.all(`PRAGMA busy_timeout = ${LOCK_WAIT_MS}`, []);
      if (!asyncCapabilityProbed) {
        asyncCapabilitySupported = await probeAsyncDatabase(candidate);
        asyncCapabilityProbed = true;
      }
      if (!asyncCapabilitySupported) {
        await candidate.close();
        console.error('[native-worker] AsyncDatabase signal probe unavailable; using sync fallback');
        return;
      }
      asyncDb = candidate;
    } catch (err) {
      if (candidate && typeof candidate.close === 'function') {
        try { await candidate.close(); } catch { /* best-effort capability fallback */ }
      }
      console.error(
        '[native-worker] AsyncDatabase unavailable; using sync fallback:',
        describeNativeError(err, 'Unknown AsyncDatabase error')
      );
    }
  })();
}

// ============================================================================
// Database Operations
// ============================================================================

/**
 * V8 writes every number of a double-typed array as a double, integral or
 * not, so [28, 2.5] arrives here as two floats, and txiki binds a float as
 * REAL. `| 0` gives an int32 value txiki's integer tag, which binds INTEGER:
 * sql.js's rule (`num === (num | 0)`), so both engines store the same class.
 * Every bind of message parameters goes through here. That rule takes -0 too,
 * which sql.js binds as INTEGER 0: from SQLite 3.55 a REAL -0.0 keeps its
 * class in an INTEGER or NUMERIC column, and a STRICT INTEGER column refuses
 * it. Cell history writes a REAL -0.0 back as the literal -0.0, not a bound -0.
 *
 * txiki also refuses a BigInt in the int32 range, which QuickJS tags apart
 * from larger ones. WebAssembly history reads every INTEGER as a BigInt, and
 * a hot-exit backup carries that history to whichever engine opens the file.
 */
function bindableParams(params) {
  if (!Array.isArray(params)) return params;
  for (let index = 0; index < params.length; index++) {
    const value = params[index];
    if (typeof value === 'number') {
      const integer = value | 0;
      if (integer === value) params[index] = integer;
    } else if (typeof value === 'bigint' && value >= -2147483648n && value <= 2147483647n) {
      params[index] = Number(value) | 0;
    }
  }
  return params;
}

/**
 * Execute a statement with parameters.
 *
 * @param {object} db - Database instance
 * @param {string} sql - SQL statement
 * @param {any[]} params - Parameters
 * @returns {object} Result with changes and lastInsertRowId
 */
function executeStatement(db, sql, params) {
  if (typeof sql !== 'string') throw new Error('SQL statement must be a string');
  if (params !== undefined && params !== null && !Array.isArray(params)) {
    throw new Error('SQL statement parameters must be an array');
  }
  const stmt = db.prepare(sql);
  let result = { changes: 0, lastInsertRowId: 0 };
  let executionError;

  try {
    if (typeof stmt.run === 'function') {
      // txiki treats one object argument as a bindings container. Spreading
      // [null] or [Uint8Array] confuses a SQL value with that container.
      const runResult = stmt.run(bindableParams(params ?? []));
      if (runResult && typeof runResult === 'object') {
        result.changes = runResult.changes !== undefined ? runResult.changes : 0;
        result.lastInsertRowId = runResult.lastInsertRowId !== undefined ? runResult.lastInsertRowId : 0;
      }
    } else if (typeof stmt.step === 'function') {
      if (params && params.length > 0) {
        if (typeof stmt.bind !== 'function') {
          throw new Error('Native SQLite statement does not support parameter binding');
        }
        stmt.bind(...bindableParams(params));
      }
      stmt.step();
    } else if (typeof stmt.execute === 'function') {
      if (params && params.length > 0) {
        if (typeof stmt.bind !== 'function') {
          throw new Error('Native SQLite statement does not support parameter binding');
        }
        stmt.bind(...bindableParams(params));
      }
      stmt.execute();
    } else {
      if (params && params.length > 0) {
        if (typeof stmt.bind !== 'function') {
          throw new Error('Native SQLite statement does not support parameter binding');
        }
        stmt.bind(...bindableParams(params));
      }
      for (const _ of stmt) {}
    }
  } catch (error) {
    executionError = error;
    throw error;
  } finally {
    if (stmt && typeof stmt.finalize === 'function') {
      try {
        stmt.finalize();
      } catch (finalizeError) {
        if (executionError !== undefined) {
          // finalize reports a failed step's code again: that is one failure.
          if (finalizeError?.errno !== undefined && finalizeError.errno === executionError?.errno) {
            throw executionError;
          }
          throw new AggregateError(
            [executionError, finalizeError],
            `${describeNativeError(executionError, 'Statement execution failed')}; ` +
            `native SQLite statement finalization also failed: ` +
            `${describeNativeError(finalizeError, 'Unknown finalization error')}`
          );
        }
        throw finalizeError;
      }
    }
  }
  return result;
}

/** Read authoritative mutation metadata when the statement API did not expose it. */
function readRunFallbackResult(db) {
  const directChanges = db.changes;
  let rawChanges;
  let lastInsertRowId;

  if (directChanges !== undefined) {
    rawChanges = directChanges;
    lastInsertRowId = db.lastInsertRowId ?? 0;
  } else {
    const statement = db.prepare('SELECT changes() AS c, last_insert_rowid() AS id');
    let rows;
    let readError;
    try {
      if (typeof statement.all === 'function') {
        rows = statement.all();
      } else {
        rows = [];
        for (const row of statement) {
          rows.push(row);
          break;
        }
      }
    } catch (error) {
      readError = error;
      throw error;
    } finally {
      if (typeof statement.finalize === 'function') {
        try {
          statement.finalize();
        } catch (finalizeError) {
          if (readError !== undefined) {
            throw new AggregateError(
              [readError, finalizeError],
              `${describeNativeError(readError, 'Mutation metadata read failed')}; ` +
              `native mutation-metadata statement finalization also failed: ` +
              `${describeNativeError(finalizeError, 'Unknown finalization error')}`
            );
          }
          throw finalizeError;
        }
      }
    }

    const row = rows?.[0];
    if (!row) {
      throw new Error('Native SQLite did not return mutation metadata');
    }
    rawChanges = row.c;
    lastInsertRowId = row.id ?? 0;
  }

  const changes = typeof rawChanges === 'bigint' ? Number(rawChanges) : rawChanges;
  if (!Number.isSafeInteger(changes) || changes < 0) {
    throw new Error('Native SQLite returned an invalid changes() count');
  }
  return { changes, lastInsertRowId };
}

/**
 * Execute a query (SELECT or otherwise) and return results.
 *
 * @param {object} db - Database instance
 * @param {string} sql - SQL statement
 * @param {any[]} params - Parameters
 * @returns {object} Result with columns, values, rowCount
 */
function executeQuery(db, sql, params) {
  if (typeof sql !== 'string') throw new Error('SQL query must be a string');
  if (params !== undefined && params !== null && !Array.isArray(params)) {
    throw new Error('SQL query parameters must be an array');
  }

  const rowsResult = rows => {
    const columns = rows && rows.length > 0 ? Object.keys(rows[0]) : [];
    return {
      columns,
      // Every row object has the same keys in the same order, so its values
      // line up with `columns`; one native call beats a lookup per cell.
      values: (rows || []).map(row => Object.values(row)),
      rowCount: rows?.length ?? 0
    };
  };

  const hasParameters = Array.isArray(params) && params.length > 0;
  if (hasParameters) {
    const boundary = '/*sqlite_explorer_parameterized_query_boundary*/';
    // The checked statement is the one that runs. Preparing the query again
    // without the boundary doubled the prepare cost of every bound query.
    const statement = db.prepare(`${sql}\n${boundary}`);
    try {
      const validatedSql = typeof statement.toString === 'function'
        ? statement.toString().trimEnd()
        : '';
      if (!validatedSql.endsWith(boundary)) {
        throw new Error('Bound parameters require exactly one SQL statement');
      }
      return rowsResult(statement.all(bindableParams(params)));
    } finally {
      if (typeof statement.finalize === 'function') statement.finalize();
    }
  }

  let remaining = sql;
  let statementCount = 0;
  let lastResult = { columns: [], values: [], rowCount: 0 };
  const resultSets = [];

  while (remaining.length > 0) {
    if (statementCount >= MAX_QUERY_STATEMENTS) {
      throw new Error(`SQL query exceeds ${MAX_QUERY_STATEMENTS} statements`);
    }
    const stmt = db.prepare(remaining);
    let preparedSql = '';
    try {
      preparedSql = typeof stmt.toString === 'function' ? stmt.toString() : '';
      if (preparedSql.length === 0) break;
      if (!remaining.startsWith(preparedSql)) {
        throw new Error(
          'Native SQLite did not preserve the prepared SQL prefix: ' +
          `input=${JSON.stringify(remaining.slice(0, 160))}, ` +
          `prepared=${JSON.stringify(preparedSql.slice(0, 160))}`
        );
      }

      lastResult = rowsResult(stmt.all());
      if (lastResult.columns.length > 0) resultSets.push(lastResult);
      statementCount++;
    } finally {
      if (typeof stmt.finalize === 'function') stmt.finalize();
    }
    remaining = remaining.slice(preparedSql.length);
  }

  return statementCount > 1
    ? { ...lastResult, resultSets }
    : lastResult;
}

/** Statements one queryHistoryBatch request keeps prepared (runCachedHistoryQuery). */
const MAX_HISTORY_STATEMENTS = 32;

/**
 * executeQuery for one generated row-history statement, reusing a statement
 * prepared earlier in the same request. A batch's rows repeat a few SQL texts,
 * and executeQuery prepares a parameterized one twice per call. Anything but
 * exactly one statement goes through executeQuery unchanged. A statement that
 * failed is never run again: the error ends the request, whose caller
 * finalizes every cached statement. `key` is the request's index of a shared
 * text, or the text itself, so a long text is not hashed once per row.
 */
function runCachedHistoryQuery(database, statements, key, sql, params) {
  let statement = statements.get(key);
  if (statement === undefined) {
    if (typeof sql !== 'string' || statements.size >= MAX_HISTORY_STATEMENTS) {
      return executeQuery(database, sql, params);
    }
    // executeQuery's single-statement check: toString() is the expanded SQL
    // of the first statement only, so it ends with the trailing comment
    // exactly when nothing follows. The comment does not change what runs.
    const boundary = '/*sqlite_explorer_parameterized_query_boundary*/';
    statement = database.prepare(`${sql}\n${boundary}`);
    const preparedSql = typeof statement.toString === 'function' ? statement.toString().trimEnd() : '';
    if (!preparedSql.endsWith(boundary)) {
      if (typeof statement.finalize === 'function') statement.finalize();
      return executeQuery(database, sql, params);
    }
    statements.set(key, statement);
  }
  const rows = Array.isArray(params) && params.length > 0 ? statement.all(bindableParams(params)) : statement.all();
  return {
    values: (rows || []).map(row => Object.values(row)),
    rowCount: rows?.length ?? 0
  };
}

/** Upper-bound estimate of the serialized size of result rows. */
function approximateValuesBytes(values) {
  let bytes = 0;
  for (const row of values) {
    for (const value of row) {
      if (typeof value === 'string') bytes += 2 + value.length * 2;
      else if (value instanceof Uint8Array) bytes += 8 + value.byteLength;
      else bytes += 10;
    }
  }
  return bytes;
}

function foreignKeyIntegerText(value) {
  if (value === null) return null;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  if (typeof value === 'string' && /^-?(?:0|[1-9]\d*)$/.test(value)) return value;
  return undefined;
}

function utf8StringBytes(value) {
  let bytes = 0;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xD800 && code <= 0xDBFF && index + 1 < value.length) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xDC00 && next <= 0xDFFF) {
        bytes += 4;
        index++;
      } else bytes += 3;
    } else bytes += 3;
  }
  return bytes;
}

function readAllRows(connection, sql) {
  const statement = connection.prepare(sql);
  try {
    return statement.all();
  } finally {
    if (typeof statement.finalize === 'function') statement.finalize();
  }
}

function readBoundedForeignKeyCheck(
  connection,
  table,
  rowLimit,
  byteLimit,
  fieldByteLimit
) {
  if (
    typeof table !== 'string'
    || !Number.isSafeInteger(rowLimit) || rowLimit < 1
    || !Number.isSafeInteger(byteLimit) || byteLimit < 1
    || !Number.isSafeInteger(fieldByteLimit) || fieldByteLimit < 1
  ) {
    throw new Error('Invalid bounded foreign-key check request');
  }
  const tempShadow = readAllRows(
    connection,
    "SELECT 1 AS collision FROM sqlite_temp_schema " +
      "WHERE type IN ('table', 'view') " +
      "AND name = 'pragma_foreign_key_check' COLLATE NOCASE LIMIT 1"
  );
  if (tempShadow.length > 0) {
    throw new Error(
      `Cannot undo column drop on ${table}: a TEMP schema object shadows the foreign-key safety check`
    );
  }

  // Qualifying the eponymous pragma through the unshadowed TEMP schema avoids
  // a persistent main-schema table named pragma_foreign_key_check. The txiki
  // binding has no stepping API, so scalar preflights must prove that all()
  // below is bounded before it materializes any attacker-controlled names.
  const pragmaTable = 'temp.pragma_foreign_key_check';
  const countRows = readAllRows(
    connection,
    `SELECT count(*) AS violation_count FROM (` +
      `SELECT 1 FROM ${pragmaTable} LIMIT ${rowLimit + 1})`
  );
  const violationCount = countRows[0]?.violation_count;
  if (!Number.isSafeInteger(violationCount) || violationCount < 0) {
    throw new Error(`Invalid foreign-key violation count while undoing column drop on ${table}`);
  }
  if (violationCount > rowLimit) {
    throw new Error(
      `Cannot undo column drop on ${table}: foreign-key violations exceed the safety bound`
    );
  }

  const oversizedField = readAllRows(
    connection,
    `SELECT 1 AS oversized FROM ${pragmaTable} ` +
      `WHERE length(CAST("table" AS BLOB)) > ${fieldByteLimit} ` +
      `OR length(CAST("parent" AS BLOB)) > ${fieldByteLimit} LIMIT 1`
  );
  if (oversizedField.length > 0) {
    throw new Error(
      `Cannot undo column drop on ${table}: a foreign-key violation field exceeds the safety bound`
    );
  }

  const byteRows = readAllRows(
    connection,
    `SELECT coalesce(sum(` +
      `length(CAST("table" AS BLOB)) + ` +
      `coalesce(length(CAST("rowid" AS BLOB)), 0) + ` +
      `length(CAST("parent" AS BLOB)) + ` +
      `length(CAST("fkid" AS BLOB)) + 32), 0) AS violation_bytes ` +
      `FROM ${pragmaTable}`
  );
  const estimatedBytes = byteRows[0]?.violation_bytes;
  const safeEstimatedBytes = typeof estimatedBytes === 'bigint'
    ? estimatedBytes <= BigInt(Number.MAX_SAFE_INTEGER)
      ? Number(estimatedBytes)
      : Number.MAX_SAFE_INTEGER + 1
    : estimatedBytes;
  if (!Number.isSafeInteger(safeEstimatedBytes) || safeEstimatedBytes < 0) {
    throw new Error(`Invalid foreign-key violation size while undoing column drop on ${table}`);
  }
  if (safeEstimatedBytes > byteLimit) {
    throw new Error(
      `Cannot undo column drop on ${table}: foreign-key violations exceed the byte safety bound`
    );
  }

  const rawRows = readAllRows(
    connection,
    `SELECT "table" AS child_table, CAST("rowid" AS TEXT) AS child_rowid, ` +
      `"parent" AS parent_table, CAST("fkid" AS TEXT) AS foreign_key_id ` +
      `FROM ${pragmaTable} LIMIT ${rowLimit + 1}`
  );
  const values = [];
  let aggregateBytes = 0;
  for (const raw of rawRows) {
    const rowid = foreignKeyIntegerText(raw.child_rowid);
    const fkid = foreignKeyIntegerText(raw.foreign_key_id);
    if (
      typeof raw.child_table !== 'string'
      || rowid === undefined
      || typeof raw.parent_table !== 'string'
      || fkid === undefined
      || fkid === null
    ) {
      throw new Error(`Invalid foreign-key check row while undoing column drop on ${table}`);
    }
    const row = [raw.child_table, rowid, raw.parent_table, fkid];
    const fieldBytes = row
      .filter(value => value !== null)
      .map(value => utf8StringBytes(value));
    if (fieldBytes.some(bytes => bytes > fieldByteLimit)) {
      throw new Error(
        `Cannot undo column drop on ${table}: a foreign-key violation field exceeds the safety bound`
      );
    }
    aggregateBytes += fieldBytes.reduce((total, bytes) => total + bytes, 0) + 32;
    if (aggregateBytes > byteLimit) {
      throw new Error(
        `Cannot undo column drop on ${table}: foreign-key violations exceed the byte safety bound`
      );
    }
    values.push(row);
  }
  return {
    columns: ['table', 'rowid', 'parent', 'fkid'],
    values,
    rowCount: values.length
  };
}

function escapeCellIdentifier(value, label) {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\0')) {
    throw new Error(`Cell read ${label} must be a non-empty SQLite identifier`);
  }
  return `"${value.replace(/"/g, '""')}"`;
}

function isCellBinding(value) {
  return value === null ||
    typeof value === 'string' ||
    (typeof value === 'number' && !Number.isNaN(value)) ||
    value instanceof Uint8Array;
}

function buildCellLocator(locator) {
  if (!locator || typeof locator !== 'object') {
    throw new Error('Cell read locator is required');
  }
  if (locator.kind === 'rowid') {
    const value = locator.value;
    const validNumber = typeof value === 'number' && Number.isSafeInteger(value);
    const validText = typeof value === 'string' && /^-?(?:0|[1-9][0-9]*)$/.test(value);
    if (!validNumber && !validText) {
      throw new Error('Cell read rowid must be an exact integer');
    }
    return { sql: 'rowid = ?', params: [value] };
  }
  if (locator.kind !== 'primaryKey') {
    throw new Error('Cell read locator kind is invalid');
  }
  if (
    !Array.isArray(locator.columns) ||
    locator.columns.length === 0 ||
    !Array.isArray(locator.values) ||
    locator.values.length !== locator.columns.length ||
    !Array.isArray(locator.integerCasts) ||
    locator.integerCasts.length !== locator.columns.length
  ) {
    throw new Error('Cell read primary-key locator is invalid');
  }
  const seen = new Set();
  const columns = locator.columns.map(column => {
    const escaped = escapeCellIdentifier(column, 'primary-key column');
    if (seen.has(column)) throw new Error(`Duplicate cell read primary-key column: ${column}`);
    seen.add(column);
    return escaped;
  });
  if (locator.values.some(value => !isCellBinding(value))) {
    throw new Error('Cell read primary-key locator contains an invalid value');
  }
  if (locator.integerCasts.some(value => typeof value !== 'boolean')) {
    throw new Error('Cell read primary-key locator contains an invalid INTEGER cast flag');
  }
  if (
    locator.collations !== undefined &&
    (
      !Array.isArray(locator.collations) ||
      locator.collations.length !== locator.columns.length ||
      locator.collations.some(value => value !== null && typeof value !== 'string')
    )
  ) {
    throw new Error('Cell read primary-key locator contains an invalid collation');
  }
  // As in primaryKeyColumnSql, each member compares under its key's collation.
  const operands = columns.map((column, index) => {
    const collation = locator.collations?.[index];
    return typeof collation === 'string'
      ? `${column} COLLATE ${escapeCellIdentifier(collation, 'primary-key collation')}`
      : column;
  });
  // The unary plus drops the CAST's INTEGER affinity, so a typeless key's
  // INTEGER never also matches its numeric-looking TEXT twin.
  return {
    sql: columns.map((column, index) => {
      // As in buildRecordIdentityPredicate, an INTEGER identity names INTEGER
      // storage only, a REAL one, which arrives as a number, numeric storage
      // only, and a TEXT one TEXT storage only, whatever affinity the column
      // declares.
      if (locator.integerCasts[index]) {
        return `${operands[index]} = +CAST(? AS INTEGER) AND typeof(${column}) = 'integer'`;
      }
      if (typeof locator.values[index] === 'number') {
        return `${operands[index]} = ? AND typeof(${column}) IN ('integer', 'real')`;
      }
      return typeof locator.values[index] === 'string'
        ? `${operands[index]} = ? AND typeof(${column}) = 'text'`
        : `${operands[index]} = ?`;
    }).join(' AND '),
    params: locator.values
  };
}

function validateCellReadWindow(byteOffset, maxBytes) {
  if (!Number.isSafeInteger(byteOffset) || byteOffset < 0) {
    throw new Error('Cell read byte offset must be a non-negative safe integer');
  }
  if (
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < 1 ||
    maxBytes > MAX_CELL_READ_CHUNK_BYTES
  ) {
    throw new Error(
      `Cell read chunk size must be an integer from 1 through ${MAX_CELL_READ_CHUNK_BYTES}`
    );
  }
}

function normalizeCellTextEncoding(value) {
  const normalized = String(value).toLowerCase().replace(/[_\s-]/g, '');
  if (normalized === 'utf8') return 'utf-8';
  if (normalized === 'utf16le') return 'utf-16le';
  if (normalized === 'utf16be') return 'utf-16be';
  throw new Error(`Unsupported SQLite text encoding: ${String(value)}`);
}

function readCellMetadata(connection, table, column, locator) {
  const escapedTable = `main.${escapeCellIdentifier(table, 'table')}`;
  const escapedColumn = escapeCellIdentifier(column, 'column');
  const predicate = buildCellLocator(locator);
  const metadataResult = executeQuery(
    connection,
    `SELECT typeof(${escapedColumn}), ` +
      `CASE WHEN ${escapedColumn} IS NULL THEN 0 ` +
      `ELSE length(CAST(${escapedColumn} AS BLOB)) END ` +
      `FROM ${escapedTable} WHERE ${predicate.sql} LIMIT 2`,
    predicate.params
  );
  if (metadataResult.values.length !== 1) {
    throw new Error(
      metadataResult.values.length === 0
        ? `Cell ${table}.${column} no longer exists`
        : `Cell ${table}.${column} matched more than one row`
    );
  }
  const [storageClass, rawByteLength] = metadataResult.values[0];
  if (!['null', 'integer', 'real', 'text', 'blob'].includes(storageClass)) {
    throw new Error(`SQLite returned an invalid storage class for ${table}.${column}`);
  }
  const byteLength = typeof rawByteLength === 'bigint'
    ? Number(rawByteLength)
    : rawByteLength;
  if (!Number.isSafeInteger(byteLength) || byteLength < 0) {
    throw new Error(`SQLite returned an unsafe byte length for ${table}.${column}`);
  }
  let textEncoding;
  if (storageClass === 'text') {
    const encodingResult = executeQuery(connection, 'PRAGMA encoding', []);
    textEncoding = normalizeCellTextEncoding(encodingResult.values[0]?.[0]);
  }
  return {
    target: { table, column, locator, predicate, escapedTable, escapedColumn },
    metadata: {
      storageClass,
      byteLength,
      ...(textEncoding ? { textEncoding } : {})
    }
  };
}

/** Match TextEncoder's replacement semantics without allocating a byte copy. */
function cellEditUtf8ByteLength(value) {
  let bytes = 0;
  for (let index = 0; index < value.length; index++) {
    const codeUnit = value.charCodeAt(index);
    if (codeUnit <= 0x7f) bytes++;
    else if (codeUnit <= 0x7ff) bytes += 2;
    else if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
      const low = value.charCodeAt(index + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        bytes += 4;
        index++;
      } else bytes += 3;
    } else bytes += 3;
  }
  return bytes;
}

/** Execute the exact-metadata compare-and-set without selecting the prior value. */
function replaceOversizedCellValue(
  connection,
  table,
  column,
  locator,
  value,
  expected,
  limitBytes
) {
  if (!Number.isSafeInteger(limitBytes) || limitBytes < 1) {
    throw new Error('Cell edit limit must be a positive safe integer');
  }
  const newStorageClass = typeof value === 'string'
    ? 'text'
    : value instanceof Uint8Array
      ? 'blob'
      : undefined;
  const newByteLength = newStorageClass === 'text'
    ? cellEditUtf8ByteLength(value)
    : newStorageClass === 'blob'
      ? value.byteLength
      : 0;
  if (newStorageClass && newByteLength > limitBytes) {
    throw new Error(
      `New ${newStorageClass.toUpperCase()} cell value is ${newByteLength} bytes and ` +
      `exceeds the ${limitBytes}-byte edit limit.`
    );
  }
  if (
    !expected ||
    !['text', 'blob'].includes(expected.storageClass) ||
    !Number.isSafeInteger(expected.byteLength) ||
    expected.byteLength <= limitBytes
  ) {
    throw new Error(
      'Guarded oversized-cell replacement requires exact TEXT/BLOB metadata above the edit limit'
    );
  }

  const escapedTable = `main.${escapeCellIdentifier(table, 'table')}`;
  const escapedColumn = escapeCellIdentifier(column, 'column');
  const predicate = buildCellLocator(locator);
  // OR ABORT overrides a schema ON CONFLICT clause, as every other write
  // history records does: REPLACE would delete a row history never saw.
  executeStatement(
    connection,
    `UPDATE OR ABORT ${escapedTable} SET ${escapedColumn} = ? ` +
      `WHERE ${predicate.sql} AND typeof(${escapedColumn}) = ? ` +
      `AND length(CAST(${escapedColumn} AS BLOB)) = ?`,
    [value, ...predicate.params, expected.storageClass, expected.byteLength]
  );
  const changesResult = executeQuery(connection, 'SELECT changes() AS changes', []);
  const rawChanges = changesResult.values[0]?.[0];
  const changes = typeof rawChanges === 'bigint' ? Number(rawChanges) : rawChanges;
  if (!Number.isSafeInteger(changes) || changes < 0) {
    throw new Error('SQLite returned an invalid changes() count');
  }
  return { changes };
}

function createCellReadSessionId() {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (globalThis.crypto && typeof globalThis.crypto.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let index = 0; index < bytes.length; index++) {
      bytes[index] = Math.floor(Math.random() * 256);
    }
  }
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

function rememberClosedCellReadSession(sessionId) {
  closedCellReadSessionIds.add(sessionId);
  while (closedCellReadSessionIds.size > 64) {
    closedCellReadSessionIds.delete(closedCellReadSessionIds.values().next().value);
  }
}

function scheduleCellReadSessionExpiry(session) {
  if (session.expiryTimer !== undefined) clearTimeout(session.expiryTimer);
  const expiresAt = Math.min(
    session.absoluteExpiresAt,
    session.lastAccessAt + CELL_READ_SESSION_IDLE_TIMEOUT_MS
  );
  session.expiresAt = expiresAt;
  session.expiryTimer = setTimeout(() => {
    try {
      closeCellReadSessionInternal(session.sessionId);
    } catch (err) {
      console.error(
        `[native-worker] Failed to expire cell read session ${session.sessionId}:`,
        describeNativeError(err, 'Unknown cell read cleanup error')
      );
    }
  }, Math.max(1, expiresAt - Date.now()));
}

function abandonMainConnectionAfterCellReadCleanupFailure(connection, errors) {
  // A main-connection savepoint exists only for :memory: databases. If its
  // bracket cannot be unwound, invalidate and close the entire connection so
  // an expired session cannot retain a hidden snapshot indefinitely.
  for (const [, statement] of statements) {
    try { statement.finalize(); } catch (finalizeError) { errors.push(finalizeError); }
  }
  statements.clear();
  try {
    connection.close();
  } catch (closeError) {
    errors.push(closeError);
  } finally {
    if (db === connection) {
      db = null;
      databasePath = null;
      databaseName = null;
    }
  }
}

function closeCellReadSessionInternal(sessionId, timeoutMs) {
  const session = cellReadSessions.get(sessionId);
  if (!session) return false;
  const operationTimeoutMs = timeoutMs === undefined
    ? CELL_READ_SESSION_IDLE_TIMEOUT_MS
    : timeoutMs;
  if (!Number.isFinite(operationTimeoutMs) || operationTimeoutMs <= 0) {
    throw new Error('Query timeout must be a positive finite number');
  }

  // Closing is terminal once the timeout itself is known to be valid. If the
  // native deadline API fails, retaining a session whose handle is about to be
  // closed would expose a stale connection on the next chunk request.
  cellReadSessions.delete(sessionId);
  rememberClosedCellReadSession(sessionId);
  if (session.expiryTimer !== undefined) clearTimeout(session.expiryTimer);

  const cleanupErrors = [];
  try {
    runWithQueryDeadline(session.connection, operationTimeoutMs, () => {
      try {
        session.connection.exec(`RELEASE SAVEPOINT "${session.savepointName}"`);
      } catch (releaseError) {
        try {
          session.connection.exec(`ROLLBACK TO SAVEPOINT "${session.savepointName}"`);
          session.connection.exec(`RELEASE SAVEPOINT "${session.savepointName}"`);
        } catch (rollbackError) {
          throw new AggregateError(
            [releaseError, rollbackError],
            'Cell read snapshot bracket could not be released'
          );
        }
      }
    });
  } catch (cleanupError) {
    cleanupErrors.push(cleanupError);
  } finally {
    // clearQueryDeadline must run on an open handle. Dedicated handles are
    // therefore closed only after runWithQueryDeadline has unwound.
    if (!session.usesMainConnection) {
      try {
        session.connection.close();
      } catch (closeError) {
        cleanupErrors.push(closeError);
      }
    } else if (cleanupErrors.length > 0) {
      abandonMainConnectionAfterCellReadCleanupFailure(
        session.connection,
        cleanupErrors
      );
    }
  }
  if (cleanupErrors.length > 0) {
    throw new AggregateError(
      cleanupErrors,
      'Cell read snapshot cleanup failed; the owning connection was closed'
    );
  }
  return true;
}

function readCellChunkFromSession(session, byteOffset, maxBytes, timeoutMs) {
  const { target, metadata } = session;
  const chunkResult = runWithQueryDeadline(session.connection, timeoutMs, () => (
    executeQuery(
      session.connection,
      `SELECT substr(CAST(${target.escapedColumn} AS BLOB), ? + 1, ?) ` +
        `FROM ${target.escapedTable} WHERE ${target.predicate.sql} LIMIT 2`,
      [byteOffset, maxBytes, ...target.predicate.params]
    )
  ));
  if (chunkResult.values.length !== 1) {
    throw new Error(
      chunkResult.values.length === 0
        ? `Cell ${target.table}.${target.column} no longer exists in its snapshot`
        : `Cell ${target.table}.${target.column} matched more than one row`
    );
  }
  const value = chunkResult.values[0][0];
  const bytes = value === null
    ? new Uint8Array(0)
    : value instanceof Uint8Array
      ? Uint8Array.from(value)
      : undefined;
  if (!bytes) {
    throw new Error(`SQLite returned a non-BLOB chunk for ${target.table}.${target.column}`);
  }
  session.lastAccessAt = Date.now();
  scheduleCellReadSessionExpiry(session);
  return {
    byteOffset,
    bytes,
    done: byteOffset + bytes.byteLength >= metadata.byteLength
  };
}

function closeAllCellReadSessions() {
  let firstError;
  for (const sessionId of [...cellReadSessions.keys()]) {
    try {
      closeCellReadSessionInternal(sessionId);
    } catch (err) {
      firstError ??= err;
    }
  }
  if (firstError) throw firstError;
}

function assertMainConnectionCellReadSessionAllows(method) {
  const hasMainConnectionSession = [...cellReadSessions.values()]
    .some(session => session.usesMainConnection);
  if (
    hasMainConnectionSession &&
    !['readCellChunk', 'closeCellReadSession', 'open', 'openMemory', 'close', 'cancel', 'ping']
      .includes(method)
  ) {
    throw new Error(
      'A cell read snapshot is active; close it before using the in-memory database connection'
    );
  }
}

/**
 * Read one row's sqlite_explorer_real_texts() columns ("index:text" joined by
 * '|') into column index -> SQLite text. Mirrors parsePackedRealTexts in
 * src/core/integer-utils.ts.
 */
function parsePackedRealTexts(packedColumns, valueColumnCount, rowIndex) {
  let texts;
  let previous = -1;
  for (const packed of packedColumns) {
    if (packed === null || packed === undefined) continue;
    if (typeof packed !== 'string' || packed === '') {
      throw new Error(`Packed REAL text at row ${rowIndex} is not text`);
    }
    for (const entry of packed.split('|')) {
      const separator = entry.indexOf(':');
      const indexText = entry.slice(0, separator);
      const columnIndex = Number(indexText);
      if (
        separator < 1 ||
        separator === entry.length - 1 ||
        !/^(?:0|[1-9][0-9]*)$/.test(indexText) ||
        columnIndex >= valueColumnCount ||
        columnIndex <= previous
      ) {
        throw new Error(`Packed REAL text at row ${rowIndex} has an invalid entry`);
      }
      previous = columnIndex;
      (texts ??= new Map()).set(columnIndex, entry.slice(separator + 1));
    }
  }
  return texts;
}

/** Compact generated numeric metadata before crossing the V8 RPC boundary. */
function compactExactNumericResult(result, transportColumns, valueColumnCount, realTextColumnCount = valueColumnCount, packedRealTextColumnCount) {
  if (!Array.isArray(transportColumns) || transportColumns.length < 1) {
    throw new Error('Invalid exact numeric transport column list');
  }
  const hasRealTextSidecar = valueColumnCount !== undefined;
  const logicalColumnCount = hasRealTextSidecar ? valueColumnCount : transportColumns.length;
  const packed = packedRealTextColumnCount !== undefined && packedRealTextColumnCount !== null;
  // A sidecar may cover only the leading columns, or be packed into a few
  // columns; either way it follows all of them.
  const sidecarColumnCount = !hasRealTextSidecar ? 0 : packed ? packedRealTextColumnCount : realTextColumnCount;
  if (
    !Number.isInteger(logicalColumnCount) ||
    logicalColumnCount < 1 ||
    !Number.isInteger(sidecarColumnCount) ||
    (packed && !hasRealTextSidecar) ||
    (hasRealTextSidecar && (sidecarColumnCount < 1 || (!packed && sidecarColumnCount > logicalColumnCount))) ||
    transportColumns.length !== logicalColumnCount + sidecarColumnCount
  ) {
    throw new Error('Invalid exact numeric transport column list');
  }
  const values = [];
  let exactIntegerTexts;

  if (result.values.length === 0) {
    return { columns: transportColumns.slice(0, logicalColumnCount), values, rowCount: 0 };
  }

  const mapping = transportColumns.map(column => result.columns.indexOf(column));
  if (mapping.some(index => index < 0)) {
    throw new Error('Native query result omitted exact numeric transport metadata');
  }
  // Generated transport aliases normally arrive in projection order. Rows are
  // then used as they are, cut to the logical columns after the sidecar check.
  const inOrder = result.columns.length === mapping.length
    && mapping.every((index, position) => index === position);

  for (let rowIndex = 0; rowIndex < result.values.length; rowIndex++) {
    const sourceRow = result.values[rowIndex];
    const orderedRow = inOrder ? sourceRow : mapping.map(index => sourceRow[index]);
    values.push(orderedRow.slice(0, logicalColumnCount));
    if (!hasRealTextSidecar) continue;
    if (packed) {
      const texts = parsePackedRealTexts(
        orderedRow.slice(logicalColumnCount, logicalColumnCount + sidecarColumnCount),
        logicalColumnCount,
        rowIndex
      );
      if (!texts) continue;
      for (const [columnIndex, exactText] of texts) {
        if (exactText === String(orderedRow[columnIndex])) continue;
        exactIntegerTexts ??= {};
        exactIntegerTexts[rowIndex] ??= {};
        exactIntegerTexts[rowIndex][columnIndex] = exactText;
      }
      continue;
    }
    for (let columnIndex = 0; columnIndex < sidecarColumnCount; columnIndex++) {
      const exactText = orderedRow[logicalColumnCount + columnIndex];
      if (exactText === null || exactText === undefined) continue;
      if (typeof exactText !== 'string') {
        throw new Error(`Exact numeric metadata at row ${rowIndex}, column ${columnIndex} is not text`);
      }
      if (exactText === String(orderedRow[columnIndex])) continue;
      exactIntegerTexts ??= {};
      exactIntegerTexts[rowIndex] ??= {};
      exactIntegerTexts[rowIndex][columnIndex] = exactText;
    }
  }

  const compacted = {
    columns: transportColumns.slice(0, logicalColumnCount),
    values,
    rowCount: values.length
  };
  if (exactIntegerTexts) compacted.exactIntegerTexts = exactIntegerTexts;
  return compacted;
}

/** Execute one prepared query only after SQLite proves it consumed the boundary. */
function executeSingleQuery(db, sql, params, requiredSuffix) {
  const stmt = db.prepare(sql);
  let rows = [];
  try {
    const preparedSql = typeof stmt.toString === 'function' ? stmt.toString().trimEnd() : '';
    if (!requiredSuffix || !preparedSql.endsWith(requiredSuffix)) {
      throw new Error('Exactly one SQL statement is required');
    }

    if (typeof stmt.all === 'function') {
      rows = stmt.all(bindableParams(params ?? []));
    } else {
      if (params && params.length > 0 && typeof stmt.bind === 'function') {
        stmt.bind(...bindableParams(params));
      }
      for (const row of stmt) rows.push(row);
    }
  } finally {
    if (typeof stmt.finalize === 'function') stmt.finalize();
  }

  const columns = rows.length > 0 ? Object.keys(rows[0]) : [];
  return {
    columns,
    values: rows.map(row => columns.map(column => row[column])),
    rowCount: rows.length
  };
}

/** Validate one marked payload and return the exact executable SQL it contains. */
function assertSingleStatementPayload(db, markedSql, sql, requiredSuffix) {
  const marker = requiredSuffix ? `\n${requiredSuffix}` : '';
  if (!marker || !markedSql.endsWith(marker)) {
    throw new Error('Exactly one SQL statement is required');
  }

  // Do not validate one RPC string and execute another. Besides weakening the
  // statement-boundary guarantee, any transport divergence would make SQLite
  // store SQL different from the definition the host compiled. Derive the
  // executable bytes from the boundary-checked payload and use the duplicate
  // argument only as an integrity assertion for protocol compatibility.
  const validatedSql = markedSql.slice(0, -marker.length);
  if (validatedSql !== sql) {
    throw new Error('Single-statement SQL payload mismatch');
  }

  const validationStmt = db.prepare(markedSql);
  try {
    if (
      typeof validationStmt.toString !== 'function' ||
      validationStmt.toString === Object.prototype.toString
    ) {
      throw new Error('Statement introspection unavailable');
    }
    const introspectedSql = validationStmt.toString();
    if (typeof introspectedSql !== 'string') {
      throw new Error('Statement introspection unavailable');
    }
    const preparedSql = introspectedSql.trimEnd();
    if (!requiredSuffix || !preparedSql.endsWith(requiredSuffix)) {
      throw new Error('Exactly one SQL statement is required');
    }
  } finally {
    if (typeof validationStmt.finalize === 'function') validationStmt.finalize();
  }
  return validatedSql;
}

/** Execute one mutation only after the marked SQL proves it has no tail. */
function executeSingleStatement(db, markedSql, sql, params, requiredSuffix) {
  const validatedSql = assertSingleStatementPayload(db, markedSql, sql, requiredSuffix);
  return executeStatement(db, validatedSql, params);
}

/**
 * Sync fallback for a generated SELECT. This remains necessary on older
 * binaries and whenever the main connection has transaction-local state that a
 * second connection cannot observe. Its elapsed checks retain the historical
 * timeout contract even though they can only run after stmt.all() returns.
 */
function executeBoundedQuery(db, markedSql, sql, requiredSuffix, columns, valueColumnCount, limit, timeoutMs) {
  const validatedSql = assertSingleStatementPayload(db, markedSql, sql, requiredSuffix);

  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new Error('Preview row limit must be an integer between 1 and 100');
  }

  const values = [];
  const startedAt = Date.now();
  const stmt = db.prepare(`${validatedSql}\nLIMIT ${limit}`);
  try {
    // Generated transport aliases keep row-object projection positional even
    // when the logical preview columns contain duplicates. txiki's statement
    // API exposes all() but no step/iterator API, so SQLite executes once and
    // the elapsed bound is checked while serializing each returned row.
    const rows = stmt.all();
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error(`Query execution timed out after ${timeoutMs}ms`);
    }
    for (const row of rows) {
      if (Date.now() - startedAt > timeoutMs) {
        throw new Error(`Query execution timed out after ${timeoutMs}ms`);
      }
      values.push(columns.map(column => row[column]));
      if (Date.now() - startedAt > timeoutMs) {
        throw new Error(`Query execution timed out after ${timeoutMs}ms`);
      }
    }
  } finally {
    if (typeof stmt.finalize === 'function') stmt.finalize();
  }

  return compactExactNumericResult(
    { columns, values, rowCount: values.length },
    columns,
    valueColumnCount
  );
}

/** Execute one bounded read on AsyncDatabase with deadline and host cancellation. */
function executeBoundedQueryAsync(asyncDatabase, validationDb, requestId, markedSql, sql, requiredSuffix, columns, valueColumnCount, limit, timeoutMs) {
  return (async () => {
    const validatedSql = assertSingleStatementPayload(
      validationDb,
      markedSql,
      sql,
      requiredSuffix
    );
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new Error('Preview row limit must be an integer between 1 and 100');
    }
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new Error('Query timeout must be a positive finite number');
    }

    const operation = {
      controller: new AbortController(),
      reason: undefined
    };
    activeOperations.set(requestId, operation);
    const deadline = setTimeout(() => {
      if (operation.reason === undefined) {
        operation.reason = 'deadline';
        operation.controller.abort();
      }
    }, timeoutMs);

    try {
      const rows = await asyncDatabase.all(
        `${validatedSql}\nLIMIT ${limit}`,
        [],
        { signal: operation.controller.signal }
      );
      const resultColumns = Array.isArray(rows) && rows.length > 0
        ? Object.keys(rows[0])
        : columns;
      return compactExactNumericResult({
        columns: resultColumns,
        values: (rows || []).map(row => resultColumns.map(column => row[column])),
        rowCount: rows?.length ?? 0
      }, columns, valueColumnCount);
    } catch (err) {
      if ((err && err.message) !== 'Aborted') throw err;
      if (operation.reason === 'deadline') {
        throw new Error(`Query execution timed out after ${timeoutMs}ms`);
      }
      if (operation.reason === 'host') {
        const cancellationError = new Error('Operation cancelled');
        cancellationError.name = 'AbortError';
        cancellationError.cancelled = true;
        throw cancellationError;
      }
      throw err;
    } finally {
      clearTimeout(deadline);
      if (activeOperations.get(requestId) === operation) {
        activeOperations.delete(requestId);
      }
    }
  })();
}

/**
 * A view preview's rows within the host's response limits, counted as the
 * WebAssembly engine counts them (PreviewResponseBudget in
 * WasmDatabaseEngine.ts): the column names, then each TEXT and BLOB in order,
 * up to the value that passes the limit on one BLOB or on the whole response.
 * The statements come from buildNativePreviewQuery in nativeWorker.ts. Its
 * values statement leaves out (as NULL) a value no response carries, lists the
 * stored size of each value of a row (TEXT positive, BLOB negative) where the
 * row has room for that list, and stops with "integer overflow" at a row
 * larger than twice the limit or once the rows up to one pass twice it; its
 * sizes statement lists the sizes alone and makes no value here.
 *
 * The values are read first, once, where the list has room. Where they stop,
 * or the list has no room, the sizes are read, and then only the rows those
 * sizes let WebAssembly read; where those rows stop too or show less than the
 * sizes did (a view that gives other rows each time it is read), the refusal
 * the sizes showed stands. Within the limits the rows are returned as before.
 * Past them the answer is `refused`, with the values WebAssembly reads up to
 * that value where each of them was read, and `rowCount`, the rows the
 * statement gave, so the host can tell whether those values alone pass its
 * limit. An answer larger than one response of this worker carries
 * (`budget.frame`) is never sent: it is refused with its own size.
 */
async function readPreviewWithinBudget(read, valuesQuery, limit, timeoutMs, budget) {
  validatePreviewBudget(budget);
  const startedAt = Date.now();
  const left = () => Math.max(1, timeoutMs - (Date.now() - startedAt));
  const width = budget.names.length;
  const readValues = async rowLimit => {
    const compacted = await read(...valuesQuery, rowLimit, left());
    const rows = {
      columns: compacted.columns.slice(0, width),
      values: compacted.values.map(row => row.slice(0, width)),
      rowCount: compacted.values.length
    };
    if (compacted.exactIntegerTexts) rows.exactIntegerTexts = compacted.exactIntegerTexts;
    return { rows, sizes: budget.withList ? compacted.values.map(row => row[width]) : undefined };
  };
  let stopped;
  if (budget.withList) {
    try {
      const { rows, sizes } = await readValues(limit);
      return previewAnswer(rows, sizes, rows.rowCount, budget, false);
    } catch (error) {
      if (!isPreviewStop(error)) throw error;
      stopped = error;
    }
  }
  const listed = await read(
    budget.sizes.markedSql,
    budget.sizes.sql,
    budget.sizes.requiredSuffix,
    [budget.sizes.column],
    undefined,
    limit,
    left()
  );
  const planned = listed.values.map(row => row[0]);
  const plan = walkPreview(null, planned, budget);
  if (!plan.refused) {
    // Where the values stopped and the sizes did not, the view gave other rows.
    if (stopped) throw stopped;
    if (planned.length === 0) return { columns: valuesQuery[3].slice(0, width), values: [], rowCount: 0 };
    let again;
    try {
      again = await readValues(planned.length);
    } catch (error) {
      if (isPreviewStop(error)) throw new Error(PREVIEW_ROWS_CHANGED);
      throw error;
    }
    if (again.rows.rowCount !== planned.length) throw new Error(PREVIEW_ROWS_CHANGED);
    return previewAnswer(again.rows, planned, planned.length, budget, true);
  }
  if (!plan.readThrough) return { refused: plan.refused };
  const rowLimit = plan.readThrough[0] + 1;
  let through;
  try {
    through = await readValues(rowLimit);
  } catch (error) {
    if (isPreviewStop(error)) return { refused: plan.refused };
    throw error;
  }
  const answer = previewAnswer(
    through.rows,
    through.sizes ?? planned.slice(0, rowLimit),
    planned.length,
    budget,
    !budget.withList
  );
  return 'refused' in answer ? answer : { refused: plan.refused };
}

const PREVIEW_ROWS_CHANGED = 'The view gave other rows when its preview read it again';

/** The error the preview's values statement stops with (and SQLite's own for an integer that overflows). */
function isPreviewStop(error) {
  return /integer overflow/.test(String(error?.message ?? error));
}

/**
 * The answer for `rows` counted with `sizes`: the rows, or the refusal with
 * the values WebAssembly reads up to it. `fromPlan`: the sizes came from the
 * sizes statement, not from the rows' own list.
 */
function previewAnswer(rows, sizes, rowCount, budget, fromPlan) {
  const walked = walkPreview(rows.values, sizes, budget);
  if (!walked.refused) {
    // The values statement leaves out only what passes a limit.
    if (walked.leftOut) {
      throw new Error(fromPlan ? PREVIEW_ROWS_CHANGED : 'The view preview left out a value within the response limits');
    }
    const frame = previewFrameBytes(rows, budget.frame);
    return frame > budget.frame
      ? { refused: { kind: 'aggregate-payload', actualBytes: frame, limitBytes: budget.aggregate } }
      : rows;
  }
  const { refused, readThrough, leftOut } = walked;
  if (!readThrough || leftOut) return { refused };
  const [row, count] = readThrough;
  const kept = rows.values.slice(0, row);
  kept.push(rows.values[row].slice(0, count));
  let exactIntegerTexts;
  for (const [rowKey, texts] of Object.entries(rows.exactIntegerTexts ?? {})) {
    const rowIndex = Number(rowKey);
    if (rowIndex > row) continue;
    for (const [columnKey, text] of Object.entries(texts)) {
      if (rowIndex === row && Number(columnKey) >= count) continue;
      exactIntegerTexts ??= {};
      exactIntegerTexts[rowIndex] ??= {};
      exactIntegerTexts[rowIndex][columnKey] = text;
    }
  }
  const answer = { refused, columns: rows.columns, values: kept, rowCount };
  if (exactIntegerTexts) answer.exactIntegerTexts = exactIntegerTexts;
  return previewFrameBytes(answer, budget.frame) > budget.frame ? { refused } : answer;
}

/**
 * Count a preview's names, then its values row by row, as
 * PreviewResponseBudget does: the refusal, and where it was met, the row and
 * how many of its values WebAssembly reads (all up to that one, and that one
 * too unless no response carries it alone). `values` is null for the sizes
 * alone, which in a UTF-16 database count TEXT at half its stored size, the
 * least its UTF-8 size can be, so that count never stops before WebAssembly
 * does. `leftOut`: a value left out (NULL) where WebAssembly reads it.
 */
function walkPreview(values, sizes, budget) {
  const { aggregate, binary } = budget;
  let total = 0;
  let refused;
  let readThrough;
  let leftOut = false;
  const refuse = (kind, actualBytes, limitBytes) => {
    refused ??= { kind, actualBytes, limitBytes };
  };
  for (const bytes of budget.names) {
    if (refused) break;
    total += bytes;
    if (total > aggregate) refuse('aggregate-payload', total, aggregate);
  }
  const rowCount = values ? Math.min(values.length, sizes.length) : sizes.length;
  for (let row = 0; row < rowCount && !refused; row++) {
    const listed = typeof sizes[row] === 'string' ? sizes[row].split(',') : [];
    if (listed.length !== budget.names.length) throw new Error('The view preview listed the sizes of another row');
    for (let column = 0; column < listed.length && !refused; column++) {
      const size = Number(listed[column]);
      if (!Number.isSafeInteger(size)) throw new Error('The view preview listed a size that is not a number');
      if (size === 0) continue;
      const text = size > 0;
      const value = values ? values[row][column] : undefined;
      let bytes = Math.abs(size);
      // TEXT as WebAssembly counts it, in UTF-8.
      if (text && budget.wide) bytes = typeof value === 'string' ? utf8StringBytes(value) : Math.floor(bytes / 2);
      if (text || bytes <= binary) {
        total += bytes;
        if (total > aggregate) refuse('aggregate-payload', total, aggregate);
      } else {
        refuse('binary-value', bytes, binary);
      }
      const withheld = refused !== undefined && bytes > (text ? aggregate : binary);
      if (value === null && !withheld) leftOut = true;
      if (refused) readThrough = [row, withheld ? column : column + 1];
    }
  }
  return { refused, readThrough, leftOut };
}

/**
 * The bytes `answer` takes in this worker's response: an estimate that
 * counts every character as two bytes while it stays within `limit`, and
 * otherwise the answer serialized.
 */
function previewFrameBytes(answer, limit) {
  let estimate = 4096 + approximateValuesBytes(answer.values) + 16 * answer.values.length;
  for (const texts of Object.values(answer.exactIntegerTexts ?? {})) {
    for (const text of Object.values(texts)) estimate += 32 + 2 * String(text).length;
  }
  return estimate <= limit ? estimate : v8.serialize(answer).byteLength + 4096;
}

/** The budget a preview's request carries, as queryNativePreviewRows in nativeWorker.ts makes it. */
function validatePreviewBudget(budget) {
  const positive = value => Number.isSafeInteger(value) && value > 0;
  const sizes = budget?.sizes;
  if (
    !budget || typeof budget !== 'object' ||
    !sizes || typeof sizes.markedSql !== 'string' || typeof sizes.sql !== 'string' ||
    typeof sizes.requiredSuffix !== 'string' || typeof sizes.column !== 'string' ||
    !Array.isArray(budget.names) || budget.names.length < 1 ||
    !budget.names.every(bytes => Number.isSafeInteger(bytes) && bytes >= 0) ||
    !positive(budget.aggregate) || !positive(budget.binary) || !positive(budget.frame) ||
    typeof budget.wide !== 'boolean' || typeof budget.withList !== 'boolean'
  ) {
    throw new Error('Invalid view preview budget');
  }
}

/** Recognize only the private TEMP-table statements minted by the exporter. */
function parseExportSpoolStatement(sql) {
  const namePattern = '(__sqlite_explorer_export_[0-9a-f]{32})';
  let match = sql.match(new RegExp(
    `^CREATE TEMP TABLE "${namePattern}" AS SELECT[\\s\\S]+$`,
    'i'
  ));
  if (match) return { kind: 'create', name: match[1] };

  match = sql.match(new RegExp(
    `^SELECT CAST\\(rowid AS TEXT\\), \\* FROM "${namePattern}" ` +
    'WHERE rowid > \\? ORDER BY rowid LIMIT 1$',
    'i'
  ));
  if (match) return { kind: 'read', name: match[1] };

  // A batch of rows: the next rows' sizes, then the rows up to a chosen rowid.
  match = sql.match(new RegExp(
    `^SELECT CAST\\(rowid AS TEXT\\), "__export_row_bytes" FROM "${namePattern}" ` +
    'WHERE rowid > \\? ORDER BY rowid LIMIT 128$',
    'i'
  ));
  if (match) return { kind: 'read', name: match[1] };

  match = sql.match(new RegExp(
    `^SELECT CAST\\(rowid AS TEXT\\), \\* FROM "${namePattern}" ` +
    'WHERE rowid > \\? AND rowid <= \\? ORDER BY rowid$',
    'i'
  ));
  if (match) return { kind: 'read', name: match[1] };

  match = sql.match(new RegExp(
    `^DROP TABLE IF EXISTS temp\\."${namePattern}"$`,
    'i'
  ));
  if (match) return { kind: 'drop', name: match[1] };
  throw new Error('Invalid export spool statement');
}

/** Validate the host marker when the main connection cannot prepare async TEMP SQL. */
function assertExportSpoolPayload(markedSql, sql, requiredSuffix) {
  const marker = requiredSuffix ? `\n${requiredSuffix}` : '';
  if (!marker || !markedSql.endsWith(marker)) {
    throw new Error('Exactly one SQL statement is required');
  }
  const validatedSql = markedSql.slice(0, -marker.length);
  if (validatedSql !== sql) {
    throw new Error('Single-statement SQL payload mismatch');
  }
  // read/drop are exact generated grammars with no free SQL tail. CREATE has
  // a free SELECT body and is therefore still prepared on the main connection.
  parseExportSpoolStatement(validatedSql);
  return validatedSql;
}

/**
 * Keep CREATE/read/DROP on one AsyncDatabase connection so TEMP ownership and
 * engine-side AbortSignal interruption are both real. The main connection may
 * hold the export's read SAVEPOINT; its transaction state is intentionally not
 * used to downgrade this private path to a non-interruptible sync call.
 */
function executeExportSpoolQuery(asyncDatabase, validationDb, requestId, markedSql, sql, requiredSuffix, params, timeoutMs) {
  return (async () => {
    if (!asyncDatabase) {
      throw new Error('Interruptible native view export is unavailable in this runtime');
    }
    const candidate = parseExportSpoolStatement(sql);
    const validatedSql = candidate.kind === 'create'
      ? assertSingleStatementPayload(validationDb, markedSql, sql, requiredSuffix)
      : assertExportSpoolPayload(markedSql, sql, requiredSuffix);
    const statement = parseExportSpoolStatement(validatedSql);
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new Error('Query timeout must be a positive finite number');
    }
    if (statement.kind === 'create' && exportSpools.has(statement.name)) {
      throw new Error(`Export spool already exists: ${statement.name}`);
    }
    if (statement.kind === 'read' && !exportSpools.has(statement.name)) {
      throw new Error(`Export spool is not active: ${statement.name}`);
    }

    const operation = {
      controller: new AbortController(),
      reason: undefined
    };
    activeOperations.set(requestId, operation);
    const deadline = setTimeout(() => {
      if (operation.reason === undefined) {
        operation.reason = 'deadline';
        operation.controller.abort();
      }
    }, timeoutMs);

    try {
      if (statement.kind === 'read') {
        const rows = await asyncDatabase.all(
          validatedSql,
          bindableParams(params || []),
          { signal: operation.controller.signal }
        );
        const columns = Array.isArray(rows) && rows.length > 0
          ? Object.keys(rows[0])
          : [];
        return {
          columns,
          values: (rows || []).map(row => columns.map(column => row[column])),
          rowCount: rows?.length ?? 0
        };
      }

      await asyncDatabase.run(
        validatedSql,
        bindableParams(params || []),
        { signal: operation.controller.signal }
      );
      if (statement.kind === 'create') exportSpools.add(statement.name);
      else exportSpools.delete(statement.name);
      return { columns: [], values: [], rowCount: 0 };
    } catch (err) {
      if ((err && err.message) !== 'Aborted') throw err;
      if (operation.reason === 'deadline') {
        throw new Error(`Query execution timed out after ${timeoutMs}ms`);
      }
      if (operation.reason === 'host') {
        const cancellationError = new Error('Operation cancelled');
        cancellationError.name = 'AbortError';
        cancellationError.cancelled = true;
        throw cancellationError;
      }
      throw err;
    } finally {
      clearTimeout(deadline);
      if (activeOperations.get(requestId) === operation) {
        activeOperations.delete(requestId);
      }
    }
  })();
}

/**
 * Whether a request only reads through the primary handle. Grid pages and
 * bounded reads always do; the host marks a generic or single checked
 * statement, or a batch made only of them, when it is one SELECT
 * (isReadStatement in src/core/read-statement.ts).
 */
function requestOnlyReads(method, args) {
  switch (method) {
    case 'queryNumeric':
    case 'queryPacked':
    case 'queryBounded':
      return true;
    case 'query':
      return args[2] === true;
    case 'querySingle':
      return args[3] === true;
    case 'queryBatch':
      return args[1] === true;
    default:
      return false;
  }
}

/** Whether SQLite already refuses every write on this handle. */
function isQueryOnly(connection) {
  const statement = connection.prepare('PRAGMA query_only');
  try {
    return Number(Object.values(statement.all()[0] ?? {})[0]) === 1;
  } finally {
    if (typeof statement.finalize === 'function') statement.finalize();
  }
}

/**
 * Handle incoming RPC request.
 *
 * @param {object} request - RPC request { id, method, args }
 * @returns {Promise<object>} Response { id, result } or { id, error }
 */
async function handleRequest(request) {
  const { id, method, args = [], timeoutMs = 30_000 } = request;

  try {
    assertMainConnectionCellReadSessionAllows(method);
    // A refusal the library noted during an earlier request, whose error went
    // unreported, must not word this request's.
    forgetBesideRefusal();
    if (databasePath !== null && !['open', 'openMemory', 'close', 'cancel', 'ping'].includes(method)) {
      const sidecarsRefused = await sidecarRefusal(databaseName, databasePath);
      if (sidecarsRefused) throw Object.assign(new Error(sidecarsRefused), { sidecar: true });
    }
    const deadlineDatabase = db;
    if (deadlineDatabase && databasePath !== null) syncMainLockWait(deadlineDatabase);
    const executeRequest = async () => {
    let result;

    switch (method) {
      // ========================================
      // Database lifecycle
      // ========================================

      case "open": {
        // Open a database file
        // args: [path: string, readOnly?: boolean, mmapBytes?: number, library?: string, folder?: string, ownGroup?: boolean, privateGroups?: number[]]
        // folder: the identity ("device:inode") the database's folder must have.
        // ownGroup: this account's id is also that of a group no other account
        // is in (the host's isOwnGroup), which the library's folder check needs.
        // privateGroups: the accounts whose group is theirs alone (the host's
        // privateGroupAccounts), which its check of a file beside the database needs.
        const [path, readOnly = false, mmapBytes = 0, library, expectedFolder, ownGroup = false, privateGroups] = args;
        if (!Number.isSafeInteger(mmapBytes) || mmapBytes < 0) throw new Error('Invalid memory map size');
        closeAllCellReadSessions();
        await closeAsyncDatabase();
        if (db) {
          try { db.close(); } catch (e) { /* ignore */ }
        }
        db = null;
        databasePath = null;
        databaseName = null;
        databaseFile = null;
        // Before any connection to the file: the library's VFS, then the folder.
        prepareOpenedFileReader(library);
        // On Windows this script judges no file beside the database, and the
        // host does not before an open: the library's VFS does, and records
        // the file SQLite opened. Without it nothing is opened here.
        if (SIDECARS_UNCHECKED && openedFileReader === false) {
          throw new Error(`The native engine opens no database on Windows without its runtime library, which could not be loaded (${openedFileReaderError ?? 'no reason given'}).`);
        }
        try {
          if (openedFileReader) executeQuery(openedFileReader, 'SELECT sqlite_explorer_own_group(?)', [ownGroup === true ? 1 : 0]);
        } catch {
          // A library without the folder VFS has no such check.
        }
        try {
          // At every open, so that a database opened again in this worker replaces the ids.
          if (openedFileReader) executeQuery(openedFileReader, 'SELECT sqlite_explorer_private_groups(?)', [privateGroupsText(privateGroups)]);
        } catch {
          // A library without it (or Windows, where it is not registered): no file of such a group is used.
        }
        const { name, folder } = await enterDatabaseFolder(path, expectedFolder);
        try {
          const sidecarsRefused = await sidecarRefusal(name, path);
          if (sidecarsRefused) throw Object.assign(new Error(sidecarsRefused), { sidecar: true });
          try {
            ({ connection: db, file: databaseFile } = openRecordingFile(() => new Database(name, { readOnly })));
          } catch (error) {
            // Windows: the library's VFS opens a database only by its own
            // path (path_refusal in src/runtime/query-plan.c). Where the path
            // now leads elsewhere, through a link at its name or on its
            // way, that refusal is said as the file having changed. Looked at
            // only once the open has failed.
            if (SIDECARS_UNCHECKED && openedFileReader && (Number(error?.errno) & 0xff) === 14 && await leadsElsewhere(path)) {
              throw new Error(`The database file '${path}' changed while it was being opened; nothing was opened. Reload Database to open it again.`);
            }
            throw error;
          }
          // Where the library's VFS judges the log, this connection reads
          // first, before the second one is opened: the VFS replaces a log
          // only while no other connection of the process has the database
          // open, under the EXCLUSIVE lock it takes from this connection's
          // SHARED one.
          const refusedAtOpen = SIDECARS_UNCHECKED || besideJudgedByLibrary('-wal') ? besideRefusalAtOpen(db) : null;
          if (refusedAtOpen) {
            try { db.close(); } catch { /* refused either way */ }
            db = null;
            databaseFile = null;
            throw Object.assign(new Error(refusedAtOpen), { sidecar: true });
          }
        } catch (error) {
          leaveDatabaseFolder();
          throw error;
        }
        mainLockWaitMs = 0;
        // The host maps only files on local disks (nativeMemoryMapBytes).
        if (mmapBytes > 0) db.exec(`PRAGMA main.mmap_size = ${mmapBytes}`);
        databasePath = path;
        databaseName = name;
        databaseReadOnly = readOnly;
        await openAsyncDatabase(name);
        // outputs: a save's copy can be made through its directory's descriptor (makeOutput).
        result = openedFileReader
          ? { success: true, file: databaseFile, ...(folder ? { folder } : {}), ...(outputsReady ? { outputs: true } : {}), ...(outputsShared ? { outputsShared: true } : {}) }
          : { success: true, ...(folder ? { folder } : {}), ...(openedFileReaderError ? { fileCheckError: openedFileReaderError } : {}) };
        break;
      }

      case "openMemory": {
        // Open an in-memory database with optional initial content
        // args: [content?: Uint8Array]
        closeAllCellReadSessions();
        await closeAsyncDatabase();
        if (db) {
          try { db.close(); } catch (e) { /* ignore */ }
        }
        db = new Database(":memory:");
        mainLockWaitMs = 0;
        databasePath = null;
        databaseName = null;
        databaseFile = null;
        leaveDatabaseFolder();
        databaseReadOnly = false;
        result = { success: true };
        break;
      }

      case "close": {
        // Close the database
        closeAllCellReadSessions();
        await closeAsyncDatabase();
        if (db) {
          // Finalize all statements first
          for (const [stmtId, stmt] of statements) {
            try { stmt.finalize(); } catch (e) { /* ignore */ }
          }
          statements.clear();

          db.close();
          db = null;
        }
        databasePath = null;
        databaseName = null;
        databaseFile = null;
        databaseReadOnly = false;
        leaveDatabaseFolder();
        result = { success: true };
        break;
      }

      // ========================================
      // Query execution
      // ========================================

      case "setJournalMode": {
        const [mode] = args;
        if (!db) throw new Error("Database not open");
        if (typeof mode !== 'string' || !['delete', 'truncate', 'persist', 'memory', 'wal', 'off'].includes(mode.toLowerCase())) {
          throw new Error('Invalid journal mode');
        }
        if (exportSpools.size > 0) {
          throw new Error('Cannot change journal mode while a native export is active');
        }
        // A completed read still leaves the private connection attached to WAL.
        // SQLite needs that handle closed to leave WAL; never close caller-owned
        // snapshots or external readers, whose real locks must remain visible.
        const reopenAsync = Boolean(asyncDb);
        if (reopenAsync) await closeAsyncDatabase();
        try {
          db.exec(`PRAGMA journal_mode = '${mode}'`);
          result = { success: true };
        } finally {
          if (reopenAsync) await openAsyncDatabase(databaseName);
        }
        break;
      }

      case "exec": {
        // Execute SQL without returning results
        // args: [sql: string]
        const [sql] = args;
        if (!db) throw new Error("Database not open");
        db.exec(sql);
        // Try to get changes if possible, though exec usually returns nothing
        let changes = 0;
        try { changes = db.totalChanges; } catch(e) {}
        result = { success: true, changes };
        break;
      }

      case "query": {
        // Execute SQL and return all results
        // args: [sql: string, params?: any[], onlyReads?: boolean]
        const [sql, params] = args;
        if (!db) throw new Error("Database not open");

        result = executeQuery(db, sql, params);
        break;
      }

      case "foreignKeyCheckBounded": {
        const [table, rowLimit, byteLimit, fieldByteLimit] = args;
        if (!db) throw new Error("Database not open");
        result = readBoundedForeignKeyCheck(
          db,
          table,
          rowLimit,
          byteLimit,
          fieldByteLimit
        );
        break;
      }

      case "getCellMetadata": {
        const [table, column, locator] = args;
        if (!db) throw new Error('Database not open');
        result = readCellMetadata(db, table, column, locator).metadata;
        break;
      }

      case "replaceOversizedCell": {
        const [table, column, locator, value, expected, limitBytes] = args;
        if (!db) throw new Error('Database not open');
        result = replaceOversizedCellValue(
          db,
          table,
          column,
          locator,
          value,
          expected,
          limitBytes
        );
        break;
      }

      case "openCellReadSession": {
        const [table, column, locator, operationTimeoutMs = timeoutMs] = args;
        if (!db) throw new Error('Database not open');
        if (cellReadSessions.size >= MAX_CELL_READ_SESSIONS) {
          throw new Error(`At most ${MAX_CELL_READ_SESSIONS} cell read sessions may be open`);
        }

        // A streaming export opens an outer read savepoint on the main
        // connection. Nest the cell bracket there so its bytes are from the
        // exact snapshot that produced the row projection. Outside a
        // transaction, file-backed cells retain their dedicated read handle.
        const usesMainConnection = databasePath === null || !isExplicitlyOutsideTransaction(db);
        if (usesMainConnection && cellReadSessions.size > 0) {
          throw new Error('Only one in-memory cell read session may be open');
        }
        const connection = usesMainConnection
          ? db
          : openReadOnlyOnDatabaseFile(databaseName);
        const savepointName = `sqlite_explorer_cell_read_${++savepointCounter}`;
        let bracketOpened = false;
        try {
          if (!usesMainConnection) connection.exec(`PRAGMA busy_timeout = ${LOCK_WAIT_MS}`);
          const snapshot = runWithQueryDeadline(connection, operationTimeoutMs, () => {
            connection.exec(`SAVEPOINT "${savepointName}"`);
            bracketOpened = true;
            // The first SELECT fixes the snapshot before the session is returned.
            return readCellMetadata(connection, table, column, locator);
          });
          const now = Date.now();
          const sessionId = createCellReadSessionId();
          const session = {
            sessionId,
            connection,
            usesMainConnection,
            savepointName,
            target: snapshot.target,
            metadata: snapshot.metadata,
            lastAccessAt: now,
            absoluteExpiresAt: now + CELL_READ_SESSION_ABSOLUTE_TIMEOUT_MS,
            expiresAt: now + CELL_READ_SESSION_IDLE_TIMEOUT_MS,
            expiryTimer: undefined
          };
          cellReadSessions.set(sessionId, session);
          scheduleCellReadSessionExpiry(session);
          result = {
            sessionId,
            metadata: snapshot.metadata,
            expiresAt: session.expiresAt
          };
        } catch (err) {
          const cleanupErrors = [];
          if (bracketOpened) {
            try {
              runWithQueryDeadline(connection, operationTimeoutMs, () => {
                connection.exec(`ROLLBACK TO SAVEPOINT "${savepointName}"`);
                connection.exec(`RELEASE SAVEPOINT "${savepointName}"`);
              });
            } catch (cleanupError) {
              cleanupErrors.push(cleanupError);
            }
          }
          if (!usesMainConnection) {
            try { connection.close(); } catch (closeError) { cleanupErrors.push(closeError); }
          } else if (cleanupErrors.length > 0) {
            abandonMainConnectionAfterCellReadCleanupFailure(
              connection,
              cleanupErrors
            );
          }
          if (cleanupErrors.length > 0) {
            throw new AggregateError(
              [err, ...cleanupErrors],
              'Cell read session open failed and its snapshot bracket could not be cleanly released'
            );
          }
          throw err;
        }
        break;
      }

      case "readCellChunk": {
        const [sessionId, byteOffset, maxBytes, operationTimeoutMs = timeoutMs] = args;
        validateCellReadWindow(byteOffset, maxBytes);
        const session = cellReadSessions.get(sessionId);
        if (!session) {
          throw new Error(
            closedCellReadSessionIds.has(sessionId)
              ? `Cell read session ${sessionId} is closed or expired`
              : `Unknown cell read session: ${String(sessionId)}`
          );
        }
        if (Date.now() >= session.expiresAt) {
          closeCellReadSessionInternal(sessionId, operationTimeoutMs);
          throw new Error(`Cell read session ${sessionId} is closed or expired`);
        }
        result = readCellChunkFromSession(
          session,
          byteOffset,
          maxBytes,
          operationTimeoutMs
        );
        break;
      }

      case "closeCellReadSession": {
        const [sessionId, operationTimeoutMs = timeoutMs] = args;
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          throw new Error('Cell read session id is required');
        }
        if (
          !closeCellReadSessionInternal(sessionId, operationTimeoutMs)
          && !closedCellReadSessionIds.has(sessionId)
        ) {
          throw new Error(`Unknown cell read session: ${sessionId}`);
        }
        result = { success: true };
        break;
      }

      case "prepareGridPage": {
        // One round trip before a grid page: the text encoding its decoder
        // needs, and the runtime's grid cell helpers on this connection.
        const [library] = args;
        if (!db) throw new Error("Database not open");
        if (typeof library !== 'string') throw new Error('Invalid runtime library path');
        // Read first: on a connection without its schema yet, the library's
        // probes below read the file too, and one refused by another
        // program's lock would leave its helper off for good.
        const encoding = executeQuery(db, 'PRAGMA encoding', []).values[0]?.[0];
        let cellHelperError;
        if (!queryPlanDatabases.has(db) && !runtimeLoadFailures.has(db)) {
          try {
            loadRuntimeLibrary(db, library);
          } catch (error) {
            runtimeLoadFailures.add(db);
            cellHelperError = error instanceof Error ? error.message : String(error);
          }
        }
        const { cellPackError, likeAnyError } = unreportedRuntimeErrors.get(db) ?? {};
        unreportedRuntimeErrors.delete(db);
        result = {
          encoding,
          cellHelpers: queryPlanDatabases.has(db),
          cellPack: cellPackDatabases.has(db),
          likeAny: likeAnyDatabases.has(db),
          ...(cellHelperError ? { cellHelperError } : {}),
          ...(cellPackError ? { cellPackError } : {}),
          ...(likeAnyError ? { likeAnyError } : {})
        };
        break;
      }

      case "queryNumeric": {
        const [sql, params, transportColumns, valueColumnCount, realTextColumnCount, packedRealTextColumnCount] = args;
        if (!db) throw new Error("Database not open");
        result = compactExactNumericResult(
          executeQuery(db, sql, params),
          transportColumns,
          valueColumnCount,
          realTextColumnCount ?? valueColumnCount,
          packedRealTextColumnCount ?? undefined
        );
        break;
      }

      // A packed grid page: one BLOB per 100-value chunk of each row. Every
      // packed cell carries a fixed-size descriptor, so a page of many short
      // values can be several times its queryNumeric size; past maxBytes the
      // host reads it through queryNumeric instead of receiving a frame near
      // the response cap.
      case "queryPacked": {
        const [sql, params, maxBytes] = args;
        if (!db) throw new Error("Database not open");
        if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new Error('Invalid packed page byte limit');
        const values = executeQuery(db, sql, params).values;
        let bytes = 0;
        for (const row of values) {
          for (const chunk of row) {
            // NULL: the host's statement left out a chunk longer than its
            // cell window allows, and reads that page through queryNumeric.
            if (chunk === null) continue;
            if (!(chunk instanceof Uint8Array)) throw new Error('Packed page chunk is not a BLOB');
            bytes += chunk.byteLength;
          }
        }
        result = bytes > maxBytes ? { tooLarge: true } : { values };
        break;
      }

      case "querySingle": {
        // The caller appends an unpredictable comment suffix. SQLite's own
        // parser must retain it in the prepared statement or a tail escaped
        // the wrapper and this request is rejected before anything is stepped.
        const [sql, params, requiredSuffix] = args;
        if (!db) throw new Error("Database not open");
        result = executeSingleQuery(db, sql, params, requiredSuffix);
        break;
      }

      case "describeReadQuery": {
        const [sql, metadataSql, boundary, maxColumns, timeoutMs] = args;
        if (!db) throw new Error("Database not open");
        result = runWithQueryDeadline(db, timeoutMs, () => {
          assertSingleStatementPayload(db, `${sql}\n${boundary}`, sql, boundary);
          const name = `__sql_workspace_${++savepointCounter}`;
          const create = `CREATE TEMP VIEW "${name}" AS ${metadataSql}`;
          assertSingleStatementPayload(db, `${create}\n${boundary}`, create, boundary);
          db.exec(create);
          try {
            const statement = db.prepare(`SELECT substr(name, 1, 4097) AS name FROM pragma.pragma_table_info(?, 'temp') ORDER BY cid LIMIT ?`);
            try {
              const rows = statement.all([name, maxColumns + 1]);
              if (!rows.length || rows.length > maxColumns) throw new Error('Queries support 1 to 128 result columns.');
              if (rows.some(row => row.name.length > 4096)) throw new Error('Result column labels must be at most 4096 characters.');
              return rows.map(row => row.name);
            } finally { statement.finalize(); }
          } finally { db.exec(`DROP VIEW temp."${name}"`); }
        });
        break;
      }

      case "workspaceQueryPlan": {
        const [sql, params, library, timeoutMs] = args;
        if (!db) throw new Error("Database not open");
        if (typeof db.allAsync !== 'function') {
          throw new Error('Native SQLite requires primary-connection allAsync support');
        }
        if (!queryPlanDatabases.has(db)) loadRuntimeLibrary(db, library);
        // Use the primary connection so TEMP objects and pending DDL are
        // included. Threaded execution keeps cancel RPCs deliverable while the
        // bundled C reader bounds compilation and extraction on that handle.
        result = await runWithQueryDeadline(db, timeoutMs, () => (
          executeInterruptibleAsyncOperation(id, timeoutMs, async signal => {
            const rows = await db.allAsync(sql, bindableParams(params ?? []), { signal });
            return rows[0].plan;
          })
        ));
        break;
      }

      case "workspaceQuery": {
        const [sql, boundary, params, columns, timeoutMs] = args;
        if (!db) throw new Error("Database not open");
        assertSingleStatementPayload(db, `${sql}\n${boundary}`, sql, boundary);
        if (typeof db.allAsync !== 'function') {
          throw new Error('Native SQLite requires primary-connection allAsync support');
        }
        // query_only makes SQLite refuse every write on this handle, nested
        // statements included. Requests run one at a time and allAsync
        // settles only after its job ends, so the flag covers exactly this
        // statement; the restore runs after the deadline is cleared.
        const queryOnly = Number(executeQuery(db, 'PRAGMA query_only', []).values[0]?.[0]) === 1;
        if (!queryOnly) db.exec('PRAGMA query_only = ON');
        let rows;
        try {
          // Keep TEMP objects, pending changes and the host's metadata snapshot
          // on this handle without blocking delivery of the cancellation RPC.
          rows = await runWithQueryDeadline(db, timeoutMs, () => (
            executeInterruptibleAsyncOperation(id, timeoutMs, signal => (
              db.allAsync(sql, bindableParams(params ?? []), { signal })
            ))
          ));
        } finally {
          if (!queryOnly) db.exec('PRAGMA query_only = OFF');
        }
        const names = columns;
        result = { columns: names, values: rows.map(row => names.map(name => row[name])) };
        break;
      }

      case "queryBounded": {
        const [markedSql, sql, requiredSuffix, columns, valueColumnCount, limit, timeoutMs, budget] = args;
        if (!db) throw new Error("Database not open");
        const read = (marked, plain, suffix, transportColumns, valueCount, rowLimit, readTimeoutMs) => (
          shouldUseAsyncDatabase(db, asyncDb)
            ? executeBoundedQueryAsync(
                asyncDb,
                db,
                id,
                marked,
                plain,
                suffix,
                transportColumns,
                valueCount,
                rowLimit,
                readTimeoutMs
              )
            : executeBoundedQuery(
                db,
                marked,
                plain,
                suffix,
                transportColumns,
                valueCount,
                rowLimit,
                readTimeoutMs
              )
        );
        result = budget === undefined
          ? await read(markedSql, sql, requiredSuffix, columns, valueColumnCount, limit, timeoutMs)
          : await readPreviewWithinBudget(
              read,
              [markedSql, sql, requiredSuffix, columns, valueColumnCount],
              limit,
              timeoutMs,
              budget
            );
        break;
      }

      case "queryExportSpool": {
        const [markedSql, sql, requiredSuffix, params, timeoutMs] = args;
        if (!db) throw new Error("Database not open");
        result = await executeExportSpoolQuery(
          asyncDb,
          db,
          id,
          markedSql,
          sql,
          requiredSuffix,
          params,
          timeoutMs
        );
        break;
      }

      case "cancel": {
        const [correlationId] = args;
        if (!Number.isInteger(correlationId)) {
          throw new Error('Cancellation correlation id must be an integer');
        }
        result = { cancelled: cancelOperation(correlationId) };
        break;
      }

      case "queryBatch": {
        // Execute a batch of queries and return results for each
        // args: [queries: { sql: string, params?: any[] }[], onlyReads?: boolean]
        const [queries] = args;
        if (!db) throw new Error("Database not open");

        const results = [];
        for (const query of queries) {
            results.push(executeQuery(db, query.sql, query.params));
        }
        result = { results };
        break;
      }

      case "queryHistoryBatch": {
        // Generated row-history statements in units of `stride` queries (a
        // write and the reads that check it). Each unit gets its own deadline,
        // as separate requests did. After the unit that crosses the time or
        // response budget the completed prefix is returned and the host sends
        // the rest again, so one request is bounded by a budget plus a unit.
        // Callers read values positionally; column names are not returned.
        // A query whose sql is a number names one of `texts`: rows repeat a
        // few long texts, which would otherwise cross the pipe once per row.
        const [queries, stride, unitTimeoutMs, budgetMs, budgetBytes, texts = []] = args;
        if (!db) throw new Error("Database not open");
        if (
          !Array.isArray(queries) || !Number.isSafeInteger(stride) || stride < 1 ||
          queries.length % stride !== 0 || !(budgetMs >= 0) || !(budgetBytes >= 0) ||
          !Array.isArray(texts) || !texts.every(text => typeof text === 'string')
        ) {
          throw new Error("Invalid row-history batch");
        }
        const startedAt = Date.now();
        const results = [];
        let responseBytes = 0;
        const statements = new Map();
        let completed = false;
        try {
          // One wrapper reports a timeout and clears the deadline; setting it
          // again at each unit replaces the previous one.
          runWithQueryDeadline(db, unitTimeoutMs, () => {
            for (let start = 0; start < queries.length; start += stride) {
              db.setQueryDeadline(unitTimeoutMs);
              for (let index = start; index < start + stride; index++) {
                const { sql, params } = queries[index];
                const text = typeof sql === 'number' ? texts[sql] : sql;
                if (typeof sql === 'number' && typeof text !== 'string') {
                  throw new Error("Invalid row-history batch");
                }
                const { values, rowCount } = runCachedHistoryQuery(db, statements, sql, text, params);
                responseBytes += approximateValuesBytes(values);
                results.push({ columns: [], values, rowCount });
              }
              if (Date.now() - startedAt >= budgetMs || responseBytes >= budgetBytes) break;
            }
          });
          completed = true;
        } finally {
          for (const statement of statements.values()) {
            try {
              statement.finalize();
            } catch (error) {
              // After a failed request finalize repeats the error the host
              // already gets; after a completed one nothing else reports it.
              if (completed) {
                console.error(
                  '[native-worker] Failed to finalize a row-history statement:',
                  describeNativeError(error, 'Unknown finalize error')
                );
              }
            }
          }
        }
        result = { results };
        break;
      }

      case "compileBatch": {
        // Compile generated EXPLAIN statements on the transaction-owning
        // connection and return one independent validity result per probe.
        const [queries] = args;
        if (!db) throw new Error("Database not open");
        if (!Array.isArray(queries) || queries.length > MAX_SCHEMA_DEPENDENCY_PROBES) {
          throw new Error(
            `Schema dependency probe batch exceeds ${MAX_SCHEMA_DEPENDENCY_PROBES} statements`
          );
        }
        const errors = [];
        let locked = false;
        for (const sql of queries) {
          if (typeof sql !== 'string' || !/^\s*EXPLAIN\s/i.test(sql)) {
            throw new Error('Schema dependency probes must be EXPLAIN statements');
          }
          let statement;
          try {
            statement = db.prepare(sql);
            errors.push(null);
          } catch (error) {
            // A file beside the database the runtime library's VFS did not
            // use fails the request with its words, as any request does.
            const besideRefused = refusedBesideMessage(error);
            if (besideRefused !== null) throw Object.assign(new Error(besideRefused), { sidecar: true });
            errors.push(describeNativeError(error, 'Unknown compile error'));
            // A locked file refuses every statement that reads the schema,
            // each after its own wait: the rest get this answer unasked.
            locked = (Number(error?.errno) & 0xff) === 5;
          } finally {
            if (statement && typeof statement.finalize === 'function') {
              try { statement.finalize(); } catch { /* preparation result is already known */ }
            }
          }
          if (locked) {
            while (errors.length < queries.length) errors.push(errors[errors.length - 1]);
            break;
          }
        }
        result = { errors };
        break;
      }

      case "run": {
        // Execute SQL for modifications (INSERT, UPDATE, DELETE)
        // args: [sql: string, params?: any[]]
        const [sql, params] = args;

        if (!db) throw new Error("Database not open");
        const transactionWasActive = typeof db.inTransaction === 'function'
          ? db.inTransaction()
          : db.inTransaction;
        if (typeof transactionWasActive !== 'boolean') {
          throw new Error('Native SQLite transaction state is unavailable');
        }

        try {
          const runResult = executeStatement(db, sql, params);

          if (runResult.changes > 0 || runResult.lastInsertRowId > 0) {
             result = runResult;
          } else {
              // tjs sqlite might not expose changes on the run result. This is
              // authoritative mutation state: failure must abort the caller,
              // never masquerade as a successful zero-row write.
              result = readRunFallbackResult(db);
          }
          // Savepoint ownership must come from the same handle, before this
          // statement, so cleanup never rolls back a caller-owned transaction.
          result = { ...result, transactionWasActive };
        } catch (e) {
            throw e;
        }
        break;
      }

      case "runSingle": {
        const [markedSql, sql, params, requiredSuffix] = args;
        if (!db) throw new Error("Database not open");
        result = executeSingleStatement(db, markedSql, sql, params, requiredSuffix);
        break;
      }

      case "execBatch": {
        // SAVEPOINT composes with host-side atomic read/write boundaries; a raw
        // BEGIN here would fail when updateCellBatch is intentionally nested.
        // A chunked history replay supplies its owning host savepoint. Adding
        // a nested savepoint per chunk forces redundant SQLite subjournal I/O.
        // args: [items: { sql: string, params?: any[], paramsList?: any[][], expectedChanges?: number }[], historySavepoint?: string]
        const [items, historySavepoint] = args;
        if (!db) throw new Error("Database not open");
        const ownsSavepoint = historySavepoint === undefined;
        if (!ownsSavepoint) {
          if (typeof historySavepoint !== 'string'
            || !/^"sp_replay_cell_history_[0-9a-f]{32}"$/.test(historySavepoint)) {
            throw new Error('Invalid enclosing cell history savepoint');
          }
          const active = typeof db.inTransaction === 'function' ? db.inTransaction() : db.inTransaction;
          if (active !== true) throw new Error('Cell history savepoint requires an active transaction');
        }
        const savepointName = ownsSavepoint
          ? `"sqlite_explorer_exec_batch_${++savepointCounter}"` : historySavepoint;
        // A guarded replay reads changes() after every row. One prepared
        // reader serves the batch; preparing one per row was most of its cost.
        let changesReader;
        const readBatchChanges = () => {
          if (db.changes !== undefined) return readRunFallbackResult(db).changes;
          changesReader ??= db.prepare('SELECT changes() AS c');
          const row = changesReader.all()[0];
          if (!row) throw new Error('Native SQLite did not return mutation metadata');
          const changes = typeof row.c === 'bigint' ? Number(row.c) : row.c;
          if (!Number.isSafeInteger(changes) || changes < 0) {
            throw new Error('Native SQLite returned an invalid changes() count');
          }
          return changes;
        };
        const finalizeChangesReader = () => {
          const reader = changesReader;
          changesReader = undefined;
          if (typeof reader?.finalize === 'function') reader.finalize();
        };
        if (ownsSavepoint) db.exec(`SAVEPOINT ${savepointName}`);
        try {
          for (const item of items) {
             checkRequestDeadline();
             if (item.expectedChanges !== undefined
               && (!Number.isSafeInteger(item.expectedChanges) || item.expectedChanges < 0)) {
                 throw new Error('Batch expected row count must be a non-negative safe integer');
             }
             const assertChanges = () => {
                 if (item.expectedChanges !== undefined
                   && readBatchChanges() !== item.expectedChanges) {
                     throw new Error(`Guarded batch expected ${item.expectedChanges} changed row(s); the batch was not applied`);
                 }
             };
             if (item.paramsList && item.paramsList.length > 0) {
                 const stmt = db.prepare(item.sql);
                 try {
                     for (const params of item.paramsList) {
                         stmt.run(bindableParams(params ?? []));
                         assertChanges();
                     }
                 } finally {
                     if (typeof stmt.free === 'function') stmt.free();
                     else if (typeof stmt.finalize === 'function') stmt.finalize();
                 }
             } else {
                 executeStatement(db, item.sql, item.params);
                 assertChanges();
             }
          }
          finalizeChangesReader();
          if (ownsSavepoint) db.exec(`RELEASE SAVEPOINT ${savepointName}`);
          result = { success: true };
        } catch (err) {
          try {
            finalizeChangesReader();
            db.exec(`ROLLBACK TO SAVEPOINT ${savepointName}`);
            if (ownsSavepoint) db.exec(`RELEASE SAVEPOINT ${savepointName}`);
          } catch (rollbackErr) {
            throw batchCleanupError(err, rollbackErr);
          }
          throw err;
        }
        break;
      }

      // ========================================
      // Prepared statements
      // ========================================

      case "prepare": {
        const [sql] = args;
        if (!db) throw new Error("Database not open");
        const stmt = db.prepare(sql);
        const stmtId = ++stmtCounter;
        statements.set(stmtId, stmt);
        result = { stmtId };
        break;
      }

      case "stmtRun": {
        const [stmtId, params] = args;
        const stmt = statements.get(stmtId);
        if (!stmt) throw new Error(`Statement ${stmtId} not found`);
        if (params !== undefined && params !== null && !Array.isArray(params)) {
          throw new Error('SQL statement parameters must be an array');
        }
        // The bundled Statement run/all methods reset and bind on each call;
        // there is no separate reset/bind API on this runtime.
        stmt.run(bindableParams(params ?? []));
        result = readRunFallbackResult(db);
        break;
      }

      case "stmtAll": {
        const [stmtId, params] = args;
        const stmt = statements.get(stmtId);
        if (!stmt) throw new Error(`Statement ${stmtId} not found`);
        if (params !== undefined && params !== null && !Array.isArray(params)) {
          throw new Error('SQL query parameters must be an array');
        }
        const rows = stmt.all(bindableParams(params ?? []));
        let columns = [];
        if (rows.length > 0) {
          columns = Object.keys(rows[0]);
        }
        result = {
          columns,
          values: rows.map(row => columns.map(col => row[col])),
          rowCount: rows.length
        };
        break;
      }

      case "stmtFinalize": {
        const [stmtId] = args;
        const stmt = statements.get(stmtId);
        if (stmt) {
          stmt.finalize();
          statements.delete(stmtId);
        }
        result = { success: true };
        break;
      }

      // ========================================
      // Database info
      // ========================================

      case "getSchema": {
        if (!db) throw new Error("Database not open");

        const tablesStmt = db.prepare(
          "SELECT name, sql FROM main.sqlite_schema " +
            "WHERE type='table' AND name NOT LIKE 'sqlite_%'"
        );
        const tables = tablesStmt.all();
        tablesStmt.finalize();

        const schema = [];
        for (const table of tables) {
          const columnsStmt = db.prepare(
            `PRAGMA main.table_info(${escapeCellIdentifier(table.name, 'table')})`
          );
          const columns = columnsStmt.all();
          columnsStmt.finalize();

          schema.push({
            name: table.name,
            sql: table.sql,
            columns: columns.map(c => ({
              name: c.name,
              type: c.type,
              notnull: c.notnull === 1,
              pk: c.pk === 1,
              dfltValue: c.dflt_value
            }))
          });
        }

        result = { schema };
        break;
      }

      case "makeOutput": {
        // args: [directory: string, made: { dev, ino, uid } as decimal text, name: string, mode: number, shared?: true]
        // Makes the file a snapshot is then written into (vacuumInto), in the
        // directory the host made, through a descriptor of that directory, and
        // keeps both until releaseOutput (sqlite_explorer_output_make in
        // src/runtime/query-plan.c). Answers { file: "device:inode" },
        // { changed: true } where the directory is not the one made or the
        // name is taken, or { unavailable } where the runtime library cannot.
        // With `shared` the directory is one other files are in, the
        // destination's own folder: only the copy's own names go through what
        // is kept there.
        const [directory, made, name, mode, shared] = args;
        if (typeof directory !== 'string' || typeof name !== 'string' || !made || typeof made !== 'object'
          || !Number.isInteger(mode) || mode < 0 || mode > 0o777 || (shared !== undefined && shared !== true)
          || ![made.dev, made.ino, made.uid].every(value => typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value))) {
          throw new Error('Invalid snapshot file request');
        }
        if (!openedFileReader) {
          result = { unavailable: openedFileReaderError ?? 'The runtime library is not loaded' };
          break;
        }
        if (shared && !outputsShared) {
          result = { unavailable: 'The runtime library cannot make the file in a folder of other files' };
          break;
        }
        let value;
        try {
          value = shared
            ? executeQuery(openedFileReader, 'SELECT sqlite_explorer_output_make(?, ?, ?, ?, ?, ?, 1)', [directory, made.dev, made.ino, made.uid, name, mode]).values[0]?.[0]
            : executeQuery(openedFileReader, 'SELECT sqlite_explorer_output_make(?, ?, ?, ?, ?, ?)', [directory, made.dev, made.ino, made.uid, name, mode]).values[0]?.[0];
        } catch (error) {
          // A library without the folder VFS has no such function.
          if (/no such function/.test(String(error?.message ?? error))) {
            result = { unavailable: 'The runtime library cannot make the file' };
            break;
          }
          throw error;
        }
        if (value === 'changed') result = { changed: true };
        else if (value === 'unavailable') result = { unavailable: 'The runtime library cannot make the file here' };
        else if (typeof value === 'string' && /^[0-9]+:[0-9]+$/.test(value)) result = { file: value };
        else throw new Error('The runtime library gave no answer about the snapshot file');
        break;
      }

      case "releaseOutput": {
        // args: [path: string]: flushes and closes what makeOutput keeps for it.
        const [outputPath] = args;
        if (typeof outputPath !== 'string') throw new Error('Invalid snapshot file request');
        const value = openedFileReader
          ? executeQuery(openedFileReader, 'SELECT sqlite_explorer_output_done(?)', [outputPath]).values[0]?.[0]
          : 0;
        result = { released: Number(value) === 1 };
        break;
      }

      case "vacuumInto": {
        if (!db) throw new Error("Database not open");
        const [snapshotPath, operationTimeoutMs = timeoutMs, sourcePath] = args;
        await executeInterruptibleAsyncOperation(
          id,
          operationTimeoutMs,
          signal => sourcePath === undefined
            ? runVacuumInto(asyncDb, db, snapshotPath, signal)
            : vacuumFromPath(sourcePath, snapshotPath, signal)
        );
        result = { success: true };
        break;
      }

      case "ping": {
        result = { pong: true, timestamp: Date.now() };
        break;
      }

      default:
        throw new Error(`Unknown method: ${method}`);
    }

    return result;
    };

    // A read runs with SQLite refusing every write on this handle. The flag
    // brackets the deadline: its restore never runs under an expired one.
    // Requests run one at a time and a cancel request runs no SQL, so no
    // other statement sees the flag.
    const refuseWrites = Boolean(deadlineDatabase) && requestOnlyReads(method, args)
      && !isQueryOnly(deadlineDatabase);
    if (refuseWrites) deadlineDatabase.exec('PRAGMA query_only = ON');
    let result;
    try {
      result = deadlineDatabase && ![
        'open',
        'openMemory',
        'close',
        'cancel',
        'ping',
        // Arms one deadline per unit of generated statements.
        'queryHistoryBatch',
        // These methods can execute on a dedicated snapshot connection. Each
        // case arms that actual handle rather than the unrelated main database.
        'openCellReadSession',
        'readCellChunk',
        'closeCellReadSession'
      ].includes(method)
        ? await runWithQueryDeadline(deadlineDatabase, timeoutMs, executeRequest)
        : await executeRequest();
    } finally {
      if (refuseWrites) deadlineDatabase.exec('PRAGMA query_only = OFF');
    }

    const listMissed = besideListMissed();
    const rightsMissed = besideRightsMissed();
    const replaced = besideReplaced();
    return {
      id,
      result,
      ...(listMissed === null ? {} : { listMissed }),
      ...(rightsMissed === null ? {} : { rightsMissed }),
      ...(replaced === null ? {} : { replaced })
    };

  } catch (err) {
    // A file beside the database the runtime library's VFS did not use: its words.
    const besideRefused = refusedBesideMessage(err);
    const errorMsg = besideRefused ?? describeWorkerError(err);
    console.error(`[native-worker] ERROR in ${method}:`, errorMsg);
    const listMissed = besideListMissed();
    const rightsMissed = besideRightsMissed();
    const replaced = besideReplaced();
    return {
      id,
      error: `[${method}] ${errorMsg}`,
      ...(listMissed === null ? {} : { listMissed }),
      ...(rightsMissed === null ? {} : { rightsMissed }),
      ...(replaced === null ? {} : { replaced }),
      // The host refuses such a file as its own check does (JOURNAL_RECOVERY_REFUSED).
      ...(besideRefused !== null || (err && err.sidecar === true) ? { sidecar: true } : {}),
      ...(err && err.cancelled === true ? { cancelled: true } : {})
    };
  }
}

// ============================================================================
// Main Loop
// ============================================================================

async function main() {
  let writeTail = Promise.resolve();
  const enqueueMessage = (message) => {
    const write = writeTail.then(() => writeMessage(message));
    writeTail = write.catch(err => {
      console.error(
        '[native-worker] Message write failed:',
        describeNativeError(err, 'Unknown message write error')
      );
    });
    return write;
  };
  let requestTail = Promise.resolve();

  await enqueueMessage({ ready: true, version: "1.0.0" });
  while (true) {
    try {
      const request = await readMessage();

      if (request === null) {
        break;
      }

      if (request?.method === 'cancel') {
        // Cancel must bypass the normal FIFO tail so it can reach the
        // AbortController while AsyncDatabase is executing SQLite work.
        const response = await handleRequest(request);
        await enqueueMessage(response);
        continue;
      }

      const queuedRequest = requestTail.then(async () => {
        const response = await handleRequest(request);
        await enqueueMessage(response);
      });
      requestTail = queuedRequest.catch(err => {
        console.error(
          '[native-worker] Queued request failed:',
          describeNativeError(err, 'Unknown queued request error')
        );
      });

    } catch (err) {
      const errorMessage = describeNativeError(err, 'Unknown native worker loop error');
      console.error("[native-worker] Main loop error:", errorMessage);
      await enqueueMessage({ id: -1, error: errorMessage });
    }
  }

  await requestTail;
  await writeTail;

  closeAllCellReadSessions();
  await closeAsyncDatabase();
  if (db) {
    try { db.close(); } catch (e) { /* ignore */ }
  }
}

main().catch(err => {
  console.error("Native worker error:", describeNativeError(err, 'Unknown fatal worker error'));
  tjs.exit(1);
});
