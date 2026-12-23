#!/usr/bin/env node
/**
 * Sanitizer and differential lane for src/runtime/query-plan.c.
 *
 * The grid helpers in that file read stored cell bytes inside the native
 * worker's process, where a bad read is memory corruption rather than a
 * WebAssembly trap. The engines' own differential tests run the shipped,
 * unsanitized builds. This lane compiles the helpers with AddressSanitizer
 * and UndefinedBehaviorSanitizer against the same SQLite amalgamation the
 * runtime builder pins, and drives them with tests/runtime/query-plan-fuzz.c.
 *
 *   node scripts/test-runtime-sanitizers.mjs              sanitized fuzz run
 *   node scripts/test-runtime-sanitizers.mjs --mutations  control arm: each
 *       injected defect below must make the same run fail, once each driver
 *       has passed with none injected; --jobs N builds and runs N at a time
 *       (the processors by default), --shard K/N takes every Nth defect from
 *       the Kth
 *   node scripts/test-runtime-sanitizers.mjs --windows-copy-driver DIR --zig PATH
 *       builds the copy driver for Windows, with and without each of its
 *       defects, to be run there (windowsCopyMutations)
 *
 * It also compiles the amalgamation as the WebAssembly build patches it
 * (scripts/lib/sqlite-math-patch.mjs) and runs tests/runtime/
 * math-schema-driver.c against it: that C code otherwise only ever runs as
 * WebAssembly, where a bad read is a trap or nothing at all. The mutation
 * arm breaks the patch in one place at a time.
 *
 * The part of query-plan.c that only the native library has (a save's copy
 * into an existing database, and on macOS its access lists) is compiled as
 * that library is, as a loadable extension, and driven by
 * tests/runtime/copy-driver.c; the mutation arm breaks it in one place at a
 * time too.
 *
 * The library's Windows code is compiled by neither of those runs. Where a
 * Zig is at hand (--zig PATH, $ZIG, or zig on the PATH) the sanitized run also
 * builds the library for x86_64-windows-gnu as the runtime builder does,
 * warnings as errors; it says so where there is none.
 *
 * Options: --cc PATH (default $CC or clang), --zig PATH, --seed N,
 * --databases N, --statements N. Needs a C compiler with both sanitizers and
 * `unzip`; the pinned toolchain of build-query-plan.mjs is not required.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { availableParallelism } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { patchSqliteMath } from './lib/sqlite-math-patch.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const helper = path.join(root, 'src', 'runtime', 'query-plan.c');
const driver = path.join(root, 'tests', 'runtime', 'query-plan-fuzz.c');
const mathDriver = path.join(root, 'tests', 'runtime', 'math-schema-driver.c');
const copyDriver = path.join(root, 'tests', 'runtime', 'copy-driver.c');
const work = path.join(root, '.tmp', 'runtime-sanitizers');

const sanitize = ['-g', '-O1', '-fsanitize=address,undefined', '-fno-sanitize-recover=undefined', '-fno-omit-frame-pointer'];
const sqliteFlags = ['-DSQLITE_CORE', '-DSQLITE_THREADSAFE=0', '-DSQLITE_OMIT_LOAD_EXTENSION', '-DSQLITE_ENABLE_FTS5'];
/**
 * `release` mirrors the shipped LIKE setting. `debug` adds SQLite's own
 * assertions, which catch API misuse such as reading a value's text after a
 * conversion freed it. `blobs` drops LIKE_DOESNT_MATCH_BLOBS, the helper's
 * other branch, which no shipped build takes.
 */
const variants = {
  release: { flags: ['-DSQLITE_LIKE_DOESNT_MATCH_BLOBS'], seeds: 3, databases: 60, statements: 2000 },
  debug: { flags: ['-DSQLITE_LIKE_DOESNT_MATCH_BLOBS', '-DSQLITE_DEBUG', '-DSQLITE_ENABLE_API_ARMOR'], seeds: 1, databases: 21, statements: 1500 },
  blobs: { flags: [], seeds: 1, databases: 30, statements: 2000 }
};

/**
 * Defects the lane must catch, as exact replacements in query-plan.c. A
 * mutation whose anchor is gone fails the run, so the control arm cannot
 * silently stop covering code that was rewritten.
 */
const mutations = [
  ['pack descriptor one byte short',
    'else if (cell->tag == 4) descriptors += 5 + (sqlite3_uint64) cell->length;',
    'else if (cell->tag == 4) descriptors += 4 + (sqlite3_uint64) cell->length;'],
  ['pack text area one byte long',
    'if (cell->tag == 3) { descriptors += 9; area += (sqlite3_uint64) cell->length; }',
    'if (cell->tag == 3) { descriptors += 9; area += (sqlite3_uint64) cell->length + 1; }'],
  ['BLOB preview copies one byte past its size',
    'cell->length = (int) limit;\n                descriptors += 9 + (sqlite3_uint64) limit;',
    'cell->length = (int) limit + 1;\n                descriptors += 9 + (sqlite3_uint64) limit;'],
  ['preview splits a character at its continuation bytes',
    'while (index < length && (text[index] & 0xc0) == 0x80) index++;',
    'while (0 && index < length && (text[index] & 0xc0) == 0x80) index++;'],
  ['filter compares the first byte without folding case',
    'if (fold_ascii(*at) != first) continue;',
    'if (*at != first) continue;'],
  ['filter treats a needle with a NUL as ASCII',
    'if (!c || c >= 0x80) ascii = 0;',
    'if (c >= 0x80) ascii = 0;'],
  ['pack formats a REAL-held integer past 2^53 itself',
    'if (real > -9007199254740992.0 && real < 9007199254740992.0) {',
    'if (real > -9223372036854775808.0 && real < 9223372036854775808.0) {'],
  ['pack formats a REAL with 15 digits',
    'cell->real, "%!.*g", 17, real);',
    'cell->real, "%!.*g", 15, real);'],
  ['pack formats a REAL into less room than its check assumes',
    'sqlite3_snprintf(PACK_REAL_TEXT_ROOM, cell->real,',
    'sqlite3_snprintf(12, cell->real,']
];

function parseArguments(argv) {
  const options = { cc: process.env.CC || 'clang', mutations: false };
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (argument === '--mutations') { options.mutations = true; continue; }
    if (argument === '--shard') {
      const shard = /^([1-9]\d*)\/([1-9]\d*)$/.exec(argv[++index] ?? '');
      if (!shard || Number(shard[1]) > Number(shard[2])) throw new Error('--shard needs K/N with 1 <= K <= N');
      options.shard = [Number(shard[1]), Number(shard[2])];
      continue;
    }
    const key = {
      '--cc': 'cc', '--zig': 'zig', '--seed': 'seed', '--databases': 'databases', '--statements': 'statements',
      '--jobs': 'jobs', '--windows-copy-driver': 'windowsCopyDriver'
    }[argument];
    if (!key || argv[index + 1] === undefined) {
      throw new Error('Usage: node scripts/test-runtime-sanitizers.mjs [--mutations [--jobs N] [--shard K/N]] [--cc PATH] [--zig PATH] [--seed N] [--databases N] [--statements N] [--windows-copy-driver DIR]');
    }
    const text = ['cc', 'zig', 'windowsCopyDriver'].includes(key);
    options[key] = text ? argv[++index] : Number(argv[++index]);
    if (!text && !(Number.isSafeInteger(options[key]) && options[key] > 0)) {
      throw new Error(`${argument} needs a positive integer`);
    }
  }
  return options;
}

function run(command, args) {
  const result = spawnSync(command, args, { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });
  if (result.error) throw new Error(`${command} could not start: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} failed with ${result.status ?? result.signal}:\n${result.stderr || result.stdout}`);
}

/** run, without holding the thread, so that builds can go side by side. */
async function runChecked(command, args) {
  let result;
  try {
    result = await runAsync(command, args);
  } catch (error) {
    throw new Error(`${command} could not start: ${error.message}`);
  }
  if (result.code !== 0) throw new Error(`${command} ${args.join(' ')} failed with ${result.code ?? result.signal}:\n${result.output}`);
}

const making = new Map();
/** Makes a file the builds share once, however many builds ask for it at the same time. */
function once(file, make) {
  if (!making.has(file)) making.set(file, fs.existsSync(file) ? Promise.resolve() : make());
  return making.get(file);
}

function runAsync(command, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    // A run that has not ended by then is ended, and fails: a lock that waits for itself never ends.
    const timer = timeoutMs ? setTimeout(() => {
      output += `\nended after ${timeoutMs / 1000} s\n`;
      child.kill('SIGKILL');
    }, timeoutMs) : undefined;
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', (code, signal) => { clearTimeout(timer); resolve({ code, signal, output }); });
  });
}

/** The amalgamation the runtime builder pins; this lane must test that SQLite. */
function pinnedAmalgamation() {
  const builder = fs.readFileSync(path.join(root, 'scripts', 'build-query-plan.mjs'), 'utf8');
  const pin = builder.match(/download\('(https:\/\/sqlite\.org\/\d+\/(sqlite-amalgamation-\d+)\.zip)', zip, 'sha3-256', '([0-9a-f]{64})'\)/);
  if (!pin) throw new Error('scripts/build-query-plan.mjs no longer names the SQLite amalgamation this lane reads from it');
  return { url: pin[1], name: pin[2], sha3: pin[3] };
}

/**
 * Defects in the math schema patch that math-schema-driver.c must catch, as
 * exact replacements in the patched amalgamation.
 */
const mathMutations = [
  ['an index that depends on a math function is opened',
    '  if( sqliteExplorerIndexUsesLibm(pParse, pIdx) ){\n    sqlite3ErrorMsg(pParse, "index %s depends on a math function',
    '  if( 0 && sqliteExplorerIndexUsesLibm(pParse, pIdx) ){\n    sqlite3ErrorMsg(pParse, "index %s depends on a math function'],
  ['the unique-lookup shortcut picks such an index',
    '       || sqliteExplorerIndexUsesLibm(pWInfo->pParse, pIdx)\n      ) continue;\n',
    '      ) continue;\n'],
  ['the planner picks such an index',
    '    if( pProbe->bNoQuery || sqliteExplorerIndexUsesLibm(pWInfo->pParse, pProbe) ) continue;\n',
    '    if( pProbe->bNoQuery ) continue;\n'],
  ['IN (SELECT ...) reads such an index',
    '          if( sqliteExplorerIndexUsesLibm(pParse, pIdx) ) continue;\n',
    ''],
  ['an index on a virtual column is not traced to the table\'s generated columns',
    '  if( (w.eCode & 2)==0 ) return 0;\n  return sqliteExplorerGeneratedUsesLibm(pParse, pTab);\n',
    '  return 0;\n'],
  ['a table that stores a math column is modified',
    '  if( !IsVirtual(pTab) && sqliteExplorerTableStoresLibm(pParse, pTab) ){\n',
    '  if( 0 && !IsVirtual(pTab) && sqliteExplorerTableStoresLibm(pParse, pTab) ){\n'],
  ['a count of a whole table never calls the progress handler',
    '    if( db->xProgress && db->nProgressOps>0 && ++nSinceProgress>=db->nProgressOps ){\n',
    '    if( 0 && db->xProgress && db->nProgressOps>0 && ++nSinceProgress>=db->nProgressOps ){\n'],
  ['a count goes on when the progress handler asks to stop',
    '      if( db->xProgress(db->pProgressArg) ) return SQLITE_INTERRUPT;\n',
    '      (void) db->xProgress(db->pProgressArg);\n']
];

// As the WebAssembly build compiles it (scripts/build-query-plan.mjs), foreign keys enforced from each open included.
const mathSqliteFlags = [...sqliteFlags, '-DSQLITE_ENABLE_MATH_FUNCTIONS', '-DSQLITE_DEFAULT_FOREIGN_KEYS=1'];

/** Defects in the copy functions that copy-driver.c must catch, as exact replacements in query-plan.c. */
const copyMutations = [
  ['copy keeps the handle it closed',
    '    (void) argc;\n    copy_target = 0;\n    if (!target || !path) {',
    '    (void) argc;\n    if (!target || !path) {'],
  ['copy makes a missing database',
    'rc = sqlite3_open_v2(path, &copy_target, SQLITE_OPEN_READWRITE, 0);',
    'rc = sqlite3_open_v2(path, &copy_target, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE, 0);'],
  ['copy open does not say which file it opened',
    '    if (read_opened_file(copy_target)) sqlite3_result_text(context, opened_file, -1, SQLITE_TRANSIENT);\n}',
    '}'],
  ['name in the working folder\'s path opened by that path',
    '        if (!name[at]) bare = name + length + 1;',
    '        if (!name[at]) bare = name;'],
  ['bare name that is a link kept bare',
    '    if (!link_stat || (link_stat(name, &stats) == 0 && (stats.st_mode & 0170000) == 0120000)) return rc;',
    '    if (!link_stat || (link_stat(name, &stats) == 0 && (stats.st_mode & 0170000) == 0010000)) return rc;'],
  ['bare name opened where its folder\'s path is not kept',
    '    /* Not opened where its files would be looked up by a path this VFS does not know. */\n    return SQLITE_CANTOPEN;',
    '    return rc;'],
  ['folder VFS not made the default',
    'sqlite3_vfs_register(&folder_vfs, 1)',
    'sqlite3_vfs_register(&folder_vfs, 0)'],
  ['folder VFS without the unix VFS\'s own data',
    '    folder_vfs.pAppData = base->pAppData;',
    '    folder_vfs.pAppData = 0;'],
  ['file beside a database used whoever owns it',
    '        && !owner_may((sqlite3_uint64) stats.st_uid, database, by_opened, 0, 0, 0)) return REFUSED_OWNER;',
    '        && !owner_may((sqlite3_uint64) stats.st_uid, database, by_opened, 0, 0, 0) && 0) return REFUSED_OWNER;'],
  ['file beside a database used under a second name',
    '    if (stats.st_nlink > 1 && (',
    '    if (stats.st_nlink > 1 && 0 && ('],
  ['second name refused whatever the folder',
    '|| others_add_names(folder))) {\n        return REFUSED_SECOND_NAME;',
    '|| 1)) {\n        return REFUSED_SECOND_NAME;'],
  ['refused file kept open',
    '        note_refusal(reason, name, 0);\n        if (file->pMethods) file->pMethods->xClose(file);\n        file->pMethods = 0;\n        return SQLITE_CANTOPEN;\n    }\n    return rc;\n}\n\n/*\n * The files SQLite makes',
    '        note_refusal(reason, name, 0);\n        return SQLITE_CANTOPEN;\n    }\n    return rc;\n}\n\n/*\n * The files SQLite makes'],
  ['log index not checked',
    '        base->xSetSystemCall(base, "open", (sqlite3_syscall_ptr) folder_open_call);',
    '        (void) folder_open_call;'],
  ['database whose mode lets others write it not counted',
    "    int group = (stats->st_mode & 0020) != 0, others = (stats->st_mode & 0002) != 0, member;",
    "    int group = (stats->st_mode & 0020) != 0, others = (stats->st_mode & 0) != 0, member;"],
  // The first class that applies to an account decides: its group's before everyone's.
  ["everyone's write counted for an account in a database's group that may not write it",
    "    return member < 0 ? 0 : member ? group : others;",
    "    return member < 0 ? 0 : others || (member && group);"],
  ['open databases not told from closed ones',
    '    return entry->name && fd_stat && fd_stat(entry->descriptor, stats) == 0',
    '    return 0 && entry->name && fd_stat && fd_stat(entry->descriptor, stats) == 0'],
  ['closed database told by its descriptor number alone',
    '\n        && (sqlite3_uint64) stats->st_dev == entry->device && (sqlite3_uint64) stats->st_ino == entry->inode;',
    ';'],
  ['table of databases not grown past its first room',
    '    if (slot < 0 && whole && bare) {\n        int room',
    '    if (slot < 0 && whole && bare && !folder_database_room) {\n        int room'],
  ['one open database of a name decides for all of that name',
    '    may = found && (database ? all : any);',
    '    may = found && (database ? any || all : any);'],
  ['entry of a database of another working folder taken for this one',
    '            && (entry->folder_device != folder_device || entry->folder_inode != folder_inode)) continue;',
    '            && 0) continue;'],
  // A save's copy made through its directory's descriptor (output_make and the VFS that maps it).
  ["a save's copy taken through a link on its path",
    "    if (output_named(name)) {\n        /* Taken as it is",
    "    if (0 && output_named(name)) {\n        /* Taken as it is"],
  ["a save's copy opened by its name",
    "else if (same_text(rest, output->name)) fd = duplicate(output->file, OUTPUT_DUPLICATE, 3);",
    "else if (same_text(rest, output->name)) fd = real_open(path, flags, 0600);"],
  ["the journal beside a save's copy made by its name",
    "fd = open_at(output->held, rest, flags | (flags & OUTPUT_CREATE ? OUTPUT_EXCLUSIVE : 0) | OUTPUT_NOFOLLOW | OUTPUT_CLOEXEC, 0600);",
    "fd = real_open(path, flags, 0600);"],
  ["a save's directory taken without comparing its number",
    "        || (sqlite3_uint64) stats.st_ino != inode || (sqlite3_uint64) stats.st_uid != owner) {",
    "        || (sqlite3_uint64) stats.st_uid != owner) {"],
  ["a save's copy made where a file was",
    "file = open_at(held, name, 2 /* O_RDWR */ | OUTPUT_CREATE | OUTPUT_EXCLUSIVE | OUTPUT_NOFOLLOW | OUTPUT_CLOEXEC, mode);",
    "file = open_at(held, name, 2 /* O_RDWR */ | OUTPUT_CREATE | OUTPUT_NOFOLLOW | OUTPUT_CLOEXEC, mode);"],
  ["another name in a save's directory opened",
    "            *errno_at() = 13 /* EACCES */;\n            fd = -1;",
    "            fd = real_open(path, flags, 0600);"],
  ["files beside a save's copy looked up by name",
    "    int answer = folder_output_count ? output_access(name, flags) : -1;",
    "    int answer = ((void) output_access, -1);"],
  ["the journal beside a save's copy removed by name",
    "    int rc = folder_output_count ? output_delete(name, sync) : -1;",
    "    int rc = ((void) output_delete, -1);"],
  ["a save's directory opened through a link",
    "held = real_open(directory, OUTPUT_DIRECTORY | OUTPUT_NOFOLLOW | OUTPUT_CLOEXEC, 0);",
    "held = real_open(directory, OUTPUT_DIRECTORY | OUTPUT_CLOEXEC, 0);"],
  ["a save's copy looked at by its name",
    "    if (folder_output_count && (rc = output_stat(path, stats)) != -2) return rc;",
    "    if (0 && folder_output_count && (rc = output_stat(path, stats)) != -2) return rc;"],
  // A save's copy made in a folder other files are in (output_make's seventh argument).
  ["every name in a save's shared folder taken for its copy's",
    "        if (output->shared && *after && !output_own_name(after, output->name)) continue;",
    "        if (0 && output->shared && *after && !output_own_name(after, output->name)) continue;"],
  ["the log beside a save's copy in a shared folder looked up by name",
    "    return !*name && (!*rest || *rest == '-');",
    "    return !*name && (!*rest || same_text(rest, \"-journal\"));"],
  ["a save's copy in the working folder opened by its bare name",
    "    if (!name || name[0] != '/' || output_named(name)) return name;",
    "    if (!name || name[0] != '/') return name;"],
  ["a save's shared folder taken for one of its own",
    "    int shared = argc > 6 ? (sqlite3_value_type(argv[6]) == SQLITE_INTEGER ? sqlite3_value_int(argv[6]) : -1) : 0;",
    "    int shared = ((void) argc, 0);"],
  // Write for the database's group lets only an account in that group own a file beside it.
  ["a file beside a database its group may write used for an account outside the group",
    "    return member < 0 ? 0 : member ? group : others;",
    "    return member < 0 ? 0 : group;"],
  ["a file beside a database its group may write refused for an account in the group",
    "    return member < 0 ? 0 : member ? group : others;",
    "    return member < 0 ? 0 : others;"],
  // The library's answer, for natives/native-worker.js and natives/write-lock.js, whether a file's owner may change the database.
  ["sqlite_explorer_owner_may callable from a view or trigger of a database's schema",
    "        SQLITE_UTF8 | SQLITE_DIRECTONLY, 0, owner_may_function, 0, 0, 0);",
    "        SQLITE_UTF8, 0, owner_may_function, 0, 0, 0);"],
  ["sqlite_explorer_owner_may answering by whether the database's mode lets its group or everyone write it",
    "            may = (sqlite3_int64) stats.st_uid == account || lets_change((sqlite3_uint64) account, fd, &stats);",
    "            may = (sqlite3_int64) stats.st_uid == account || ((void) lets_change, (stats.st_mode & 0022) != 0);"],
  ["sqlite_explorer_owner_may not counting the database's owner",
    "            may = (sqlite3_int64) stats.st_uid == account || lets_change((sqlite3_uint64) account, fd, &stats);",
    "            may = lets_change((sqlite3_uint64) account, fd, &stats);"],
  ["sqlite_explorer_owner_may answering for a name that is not a regular file",
    "        if (fd_stat(fd, &stats) == 0 && (stats.st_mode & 0170000) == 0100000\n            && !locked_here(",
    "        if (fd_stat(fd, &stats) == 0\n            && !locked_here("],
  ["sqlite_explorer_owner_may waiting on a FIFO",
    "        && (fd = real_open(name, 0 /* O_RDONLY */ | OUTPUT_NONBLOCK | OUTPUT_CLOEXEC, 0)) >= 0) {",
    "        && (fd = real_open(name, 0 /* O_RDONLY */ | OUTPUT_CLOEXEC, 0)) >= 0) {"],
  ["sqlite_explorer_owner_may opening a database this process has open",
    "        may = owner_may((sqlite3_uint64) account, name, 1, 0, 0, &found);\n        if (!found) may = owner_may((sqlite3_uint64) account, name, 0, 0, 0, &found);",
    "        found = 0;"],
  ["sqlite_explorer_beside_rules opening the database",
    "    sqlite3_result_int(context, others_add_names(folder) ? 1 : 0);",
    "    {\n        close_call close_fd = (close_call) base_call(\"close\");\n        int fd = real_open ? real_open(name, 0, 0) : -1;\n        if (fd >= 0 && close_fd) close_fd(fd);\n    }\n    sqlite3_result_int(context, others_add_names(folder) ? 1 : 0);"],
  ["a file beside a database that is not a regular file used",
    "    if ((stats.st_mode & 0170000) != 0100000) return REFUSED_NOT_FILE;",
    "    if (0) return REFUSED_NOT_FILE;"],
  ["a directory's '..' taken for an entry",
    "if (name[0] == '.' && (name[1] == 0 || (name[1] == '.' && name[2] == 0))) continue;",
    "if (name[0] == '.' && name[1] == 0) continue;"],
  ["a directory read from where a read before stopped",
    "    rewind_dir(directory);\n    for (;;) {",
    "    (void) rewind_dir;\n    for (;;) {"],
  ["a directory's entry not counted",
    "        found = 1;\n        break;\n    }\n    close_dir(directory);",
    "        continue;\n    }\n    close_dir(directory);"],
  // A look beside a database: without waiting, without following a link, only at a regular file, within its bound.
  ['a look beside a database waits on a pipe',
    '    fd = real_open(name, 0 /* O_RDONLY */ | OUTPUT_NOFOLLOW | OUTPUT_NONBLOCK | OUTPUT_CLOEXEC, 0);',
    '    fd = real_open(name, 0 /* O_RDONLY */ | OUTPUT_NOFOLLOW | OUTPUT_CLOEXEC, 0);'],
  ['a look beside a database follows a link',
    '    fd = real_open(name, 0 /* O_RDONLY */ | OUTPUT_NOFOLLOW | OUTPUT_NONBLOCK | OUTPUT_CLOEXEC, 0);',
    '    fd = real_open(name, 0 /* O_RDONLY */ | OUTPUT_NONBLOCK | OUTPUT_CLOEXEC, 0);'],
  ['a look beside a database reads what is not a regular file',
    '    else if ((stats.st_mode & 0170000) != 0100000) answer = "other";\n    else if (locked_here(',
    '    else if (locked_here('],
  ['a read-only open waits on a pipe',
    '    if ((flags & 3) == 0 /* O_RDONLY */) added = OUTPUT_NONBLOCK;\n',
    ''],
  ['a file opened without waiting is read and written so',
    '    if (fd >= 0 && added) waits_again(fd, added);\n',
    '    (void) waits_again;\n'],
  ['a look beside a database reads past its bound',
    '        || offset < 0 || wanted < 0 || wanted > PEEK_MOST) {',
    '        || offset < 0 || wanted < 0) {'],
  // The journal a save judged is the one SQLite recovers from (journal_judged, not_as_judged, judged_missing).
  ['a journal other than the one judged recovered from',
    '    return judged && other;',
    '    return judged && other && 0;'],
  ['another file recovered from as the journal judged',
    ' && (sqlite3_uint64) stats.st_ino == judged_journal.inode\n        && (sqlite3_uint64) OUTPUT_SIZE',
    '\n        && (sqlite3_uint64) OUTPUT_SIZE'],
  ['a journal recovered from whatever it ends in',
    'if (tail[at] != judged_journal.ending[at]) other = 1;',
    'if (0 && tail[at] != judged_journal.ending[at]) other = 1;'],
  ['a journal recovered from whose ending was not judged',
    '        && (length >= 16 || judged_journal.size <= 16) && (!length',
    '        && (!length'],
  ['a journal recovered from whose super-journal was not judged missing',
    '            if (same) other = 1;',
    '            if (0 && same) other = 1;'],
  ['a super-journal the record names since it was judged looked for',
    '        if (super_journal_not_judged(name, length)) {',
    '        if (0 && super_journal_not_judged(name, length)) {'],
  ['a super-journal judged missing found',
    '        if (judged_missing(name, length)) {',
    '        if (0 && judged_missing(name, length)) {'],
  ['a database opened later held to a journal judged before',
    '        entry->judged = 0;\n',
    ''],
  // The mode SQLite reads for a journal or log it makes (folder_stat_call, open_beside_file).
  ['a file beside a database given the mode of the file at the database\'s name',
    '&own)) *stats = own;',
    '&own)) (void) own;'],
  ['a log given the mode of the file at the database\'s name',
    '    if (!name || !(flags & (SQLITE_OPEN_MAIN_JOURNAL | SQLITE_OPEN_WAL))) return',
    '    if (!name || !(flags & SQLITE_OPEN_MAIN_JOURNAL)) return'],
  ['a journal given the mode of the file at the database\'s name',
    '    if (!name || !(flags & (SQLITE_OPEN_MAIN_JOURNAL | SQLITE_OPEN_WAL))) return',
    '    if (!name || !(flags & SQLITE_OPEN_WAL)) return'],
  // The database's list, group and mode on the files SQLite makes beside a database (open_beside).
  ['a file beside a database with a list not given that list',
    '    listed = has > 0 && give_database_list_to(fd, held);',
    '    listed = has > 0 || (0 && give_database_list_to(fd, held));'],
  ['a file beside a database given its mode before its list',
    '    listed = has > 0 && give_database_list_to(fd, held);',
    '    change_mode(fd, (file_mode) mode);\n    listed = has > 0 && give_database_list_to(fd, held);'],
  ['a list that could not be set goes unnamed',
    '    if (has != 0 && !listed) note_list_missed(whole, suffix);',
    '    if (has != 0 && !listed && 0) note_list_missed(whole, suffix);'],
  ['an empty file of this account\'s at the name left to SQLite',
    '        } else if (held_name(fd, mode, has, &about)) {',
    '        } else if (0 && held_name(fd, mode, has, &about)) {'],
  ['an empty file at the name with the database\'s mode left to SQLite where it has what its folder hands down',
    '    return (stats.st_mode & 0777) != (unsigned) mode || has != 0 || read_database_list(fd, 0) != 0',
    '    return (stats.st_mode & 0777) != (unsigned) mode || has != 0 || (0 && read_database_list(fd, 0) != 0)'],
  ['an empty file at the name given its list while others may open it',
    '    if (!made) change_mode(fd, 0600);',
    '    (void) made;'],
  ['what an empty file at the name was handed by its folder is kept',
    '    if (!listed && !bare && !take_list_off(fd)) {',
    '    if (!listed && !bare && (0 && !take_list_off(fd))) {'],
  ['a copy says nothing of a file beside its target made without its list',
    '        int copied = list_misses_now() == misses ? 1 : 2;',
    '        int copied = 1 + 0 * (int) misses;'],
  ['the files beside a database without a list made as SQLite makes them, with what their folder hands down',
    '    if (!about.open) return real_open(path, flags, mode);',
    '    if (!about.open || has == 0) return real_open(path, flags, mode);'],
  ['the log index made without the database list',
    'for (int kind = 0; path && kind < 3; kind++) {',
    'for (int kind = 0; path && kind < 2; kind++) {'],
  ['a file beside a database whose list is not known goes unnamed',
    '    if (has != 0 && !listed) note_list_missed(whole, suffix);',
    '    if (has > 0 && !listed) note_list_missed(whole, suffix);'],
  ['a file beside a database not given the database\'s group',
    '&& change_group(fd, (unsigned) -1, about->group) != 0)) {',
    '&& 0)) {'],
  ['a file beside a database that cannot be given its group gives that group what the mode gives it',
    '            given = (file_mode) (given & ~070);\n            if (!missed) missed = "gives its group nothing: it could not be given the database\'s group";',
    '            if (!missed) missed = "gives its group nothing: it could not be given the database\'s group";'],
  ['SQLite\'s own mode change gives a file whose group is to get nothing its group\'s bits',
    '                mode = (file_mode) (mode & groupless[at].keep);\n                groupless[at].device',
    '                groupless[at].device'],
  ['a file beside a database without the database\'s group goes unnamed',
    '    if (missed) note_rights_missed(whole, suffix, missed);',
    '    if (missed && 0) note_rights_missed(whole, suffix, missed);'],
  ['two files of one name without lists taken for files whose lists are not known',
    '    if (several) return has == 0 && !others ? 0 : -1;',
    '    if (several) return -1 + 0 * has * others;'],
  // Who may change a file beside a database, against who may change the database (writers_beyond).
  ['a file beside a database that lets more accounts change it is used',
    '    if (writers_beyond(fd, &stats, database, by_opened)) return REFUSED_WRITERS;',
    '    if (0 && writers_beyond(fd, &stats, database, by_opened)) return REFUSED_WRITERS;'],
  ['a journal that lets more accounts change it and holds nothing is refused, not replaced',
    '    if (replaced_where_empty(reason) && (flags & SQLITE_OPEN_MAIN_JOURNAL)) {',
    '    if ((reason == REFUSED_OWNER || reason == REFUSED_SECOND_NAME) && (flags & SQLITE_OPEN_MAIN_JOURNAL)) {'],
  ['a log that lets more accounts change it and holds nothing is refused, not replaced',
    '    log_foreign = rc == SQLITE_OK ? replaced_where_empty(reason)',
    '    log_foreign = rc == SQLITE_OK ? reason == REFUSED_OWNER || reason == REFUSED_SECOND_NAME'],
  ['a log index that lets more accounts change it is refused where the log is opened, not replaced',
    '    return replaced_where_empty(reason);\n}',
    '    return reason == REFUSED_OWNER || reason == REFUSED_SECOND_NAME;\n}'],
  ['a file beside a database that cannot be given its group gives everyone what the mode gives everyone',
    '            given = (file_mode) (given & (~07u | group_rights));',
    '            given = (file_mode) given;'],
  ['a file beside a database without the database\'s list gives its group and everyone what the mode gives them',
    '        given = (file_mode) (given & ~022);\n    }\n    if (mode & 070) {',
    '        given = (file_mode) given;\n    }\n    if (mode & 070) {'],
  ['an empty file at the name that lets more accounts change it is made narrower where it is',
    '            && writers_beyond(fd, &stats, database, 1)) {',
    '            && 0 && writers_beyond(fd, &stats, database, 1)) {'],
  ['SQLite\'s own mode change made on an empty file to be replaced',
    '    return as_it_is ? 0 : real_fchmod(fd, mode);',
    '    return (void) as_it_is, real_fchmod(fd, mode);'],
  ['a file beside a database judged by the first open database of its name alone',
    '        found = 1;\n#if defined(__APPLE__)\n        if (!admits_beside(',
    '        if (found) continue;\n        found = 1;\n#if defined(__APPLE__)\n        if (!admits_beside('],
  ['a file beside a database whose group is the database\'s given no more for everyone than the database\'s group',
    '                                             || (unsigned) stats.st_gid != about->group)) {',
    '                                             || 1)) {'],
  // The access-list and volume functions are built on macOS, the reader of what a directory hands down on Linux.
    ["a database's list read through a copy of its descriptor that is then closed",
    "    has = read_database_list(fd, several ? 0 : held);",
    "    { int copy = ((duplicate_call) base_call(\"fcntl\"))(fd, OUTPUT_DUPLICATE, 0); has = copy < 0 ? -1 : read_database_list(copy, several ? 0 : held); if (copy >= 0) ((close_call) base_call(\"close\"))(copy); }"],
  ["the list of another file under a database's name read through a copy of its descriptor that is then closed",
    "                if (!list_calls_found || read_database_list(entry->descriptor, 0) != 0 || !still_open(entry, &stats)) others = 1;",
    "                { int copy = ((duplicate_call) base_call(\"fcntl\"))(entry->descriptor, OUTPUT_DUPLICATE, 0); if (copy < 0 || read_database_list(copy, 0) != 0) others = 1; if (copy >= 0) ((close_call) base_call(\"close\"))(copy); }"],
    ["a look at a name opens a file this process holds locks on",
    "    if (link_stat(name, &stats) == 0 && locked_here((sqlite3_uint64) stats.st_dev, (sqlite3_uint64) stats.st_ino, -1)) {\n        sqlite3_result_text(context, \"other\", -1, SQLITE_STATIC);\n        return;\n    }\n    fd = real_open(",
    "    fd = real_open("],
  ["a look closes a descriptor of a file this process holds locks on",
    "    let_go(fd);\n    if (answer) {",
    "    ((close_call) base_call(\"close\"))(fd);\n    if (answer) {"],
  ["sqlite_explorer_owner_may closes a descriptor of a file this process holds locks on",
    "        let_go(fd);\n    }\n    if (may < 0)",
    "        ((close_call) base_call(\"close\"))(fd);\n    }\n    if (may < 0)"],
  ["sqlite_explorer_owner_may opens a file this process holds locks on",
    "        && !(link_stat(name, &stats) == 0 && locked_here((sqlite3_uint64) stats.st_dev, (sqlite3_uint64) stats.st_ino, -1))\n",
    ""],
  ["a log index SQLite opened left out of the files this process holds locks on",
    "    if (!reason) {\n        note_index_file(fd);\n        return fd;\n    }",
    "    if (!reason) return fd;"],
  ["a descriptor kept for a file this process held locks on never closed",
    "            close_fd(held->descriptor);\n            held->descriptor = -1;",
    "            (void) held;"],
  ["a descriptor on a file this process holds locks on closed all the same",
    "        kept = locked_here_held((sqlite3_uint64) stats.st_dev, (sqlite3_uint64) stats.st_ino, fd);",
    "        kept = 0;"],
  ["a descriptor kept for a file this process holds locks on taken for SQLite's own",
    "        if (entry->device != device || entry->inode != inode || entry->descriptor == except || kept_descriptor(entry->descriptor)) continue;",
    "        if (entry->device != device || entry->inode != inode || entry->descriptor == except) continue;"],
  ['a journal or log whose name leads to a file this process holds opened',
    '    if (name && (flags & BESIDE_KINDS) && held_at_name(opened)) {',
    '    if (name && (flags & BESIDE_KINDS) && held_at_name(opened) && 0) {'],
  ['a log index whose name leads to a file this process holds opened',
    '    if (whole[0] && held_at_name(path)) {',
    '    if (whole[0] && held_at_name(path) && 0) {'],
  // A descriptor SQLite closed holds nothing.
  ["a log index's entry kept after SQLite closed its descriptor",
    '            if (index_files[index].descriptor == fd) index_files[index].descriptor = -1;',
    '            (void) index;'],
  ["a database's entry kept after SQLite closed its descriptor",
    '            if (folder_databases[index].descriptor == fd) folder_databases[index].descriptor = -1;',
    '            (void) index;'],
  ['the lock of the files beside a database taken twice by one thread waits for itself',
    'sqlite3_mutex_alloc(SQLITE_MUTEX_RECURSIVE)',
    'sqlite3_mutex_alloc(SQLITE_MUTEX_FAST)'],
  // A file beside a database that the rule refuses is replaced only where it holds nothing SQLite would recover,
  // under the database's lock, only where its name still leads to it, and said; otherwise it stays as it was.
  ["a journal that holds what SQLite would recover is replaced",
    "    return !read_whole(fd, &first, 1, 0) || first != 0;\n}",
    "    (void) first;\n    return 0;\n}"],
  ["a log whose first frame passes its checks is replaced",
    "static int log_holds(int fd) {\n",
    "static int log_holds(int fd) {\n    if (fd >= 0) return 0;\n"],
  ["a file moved aside is removed whatever file the name led to",
    "    if (link_stat(aside, &stats) == 0 && (sqlite3_uint64) stats.st_dev == device && (sqlite3_uint64) stats.st_ino == inode) {",
    "    (void) device;\n    (void) inode;\n    if (link_stat(aside, &stats) == 0) {"],
  ["a file replaced is not said",
    "    sqlite3_snprintf((int) sizeof text, text, \"%llu\", owner);\n    note_replaced_line(name, suffix, text);",
    "    sqlite3_snprintf((int) sizeof text, text, \"%llu\", owner);\n    (void) name;\n    (void) suffix;"],
  ["a log is replaced without the database's EXCLUSIVE lock",
    "    if (file->pMethods->xLock(file, SQLITE_LOCK_EXCLUSIVE) == SQLITE_OK) return file;",
    "    if (file->pMethods->xLock(file, SQLITE_LOCK_EXCLUSIVE) == SQLITE_OK || file) return file;"],
  ["a log index is replaced where the EXCLUSIVE lock was not taken",
    "        if (index_foreign) {\n            replace_and_say(database, \"-shm\", index, (sqlite3_uint64) index_stats.st_dev, (sqlite3_uint64) index_stats.st_ino,\n                (sqlite3_uint64) index_stats.st_uid);\n        }\n        give_back(held, already);\n    }",
    "        give_back(held, already);\n    }\n    if (index_foreign) {\n        replace_and_say(database, \"-shm\", index, (sqlite3_uint64) index_stats.st_dev, (sqlite3_uint64) index_stats.st_ino,\n            (sqlite3_uint64) index_stats.st_uid);\n    }"],
  ["a journal another account's is refused where SQLite reads its first byte",
    "        if ((flags & SQLITE_OPEN_READONLY) && !(flags & SQLITE_OPEN_CREATE)) return rc;\n",
    ""],
  ["a link at a journal's name is taken for a journal",
    "            && link_stat(in_folder(name), &stats) == 0 && (stats.st_mode & 0170000) == 0120000) {\n            *out = 0;",
    "            && link_stat(in_folder(name), &stats) == 0 && (stats.st_mode & 0170000) == 0120000 && !stats.st_ino) {\n            *out = 0;"],
  ["a link a journal could not be opened through is not replaced",
    "    if (type != 0120000 && (type != 0100000 ||",
    "    if (type == 0120000 || (type != 0100000 ||"],
  ["a journal another account's is played back",
    "        if ((flags & SQLITE_OPEN_READONLY) && !(flags & SQLITE_OPEN_CREATE)) return rc;\n",
    "        if (!(flags & SQLITE_OPEN_CREATE)) return rc;\n"],
    ["the log index is said to be judged where its open does not go through the VFS",
      "base_call(\"open\") == (sqlite3_syscall_ptr) folder_open_call\n        ? \"journal,wal,shm\"",
      "1\n        ? \"journal,wal,shm\""],
    // The ids of private groups as the host gives them: only whole lists of decimal ids within range and number.
    ['more ids of private groups taken than there is room for',
      ' || count == PRIVATE_GROUPS_MOST || ',
      ' || '],
    ['an id of a private group past 4294967295 taken',
      '        if (!digits || value > 0xffffffffu || count',
      '        if (!digits || count'],
    ['ids of private groups that end in a comma taken',
      " || (at < length && (text[at] != ',' || at + 1 == length))) {",
      " || (at < length && text[at] != ',')) {"],
    ['ids of private groups separated by another character taken',
      " || (at < length && (text[at] != ',' || at + 1 == length))) {",
      " || (at < length && at + 1 == length)) {"],
  ...(process.platform === 'darwin' ? [
    // A directory or file made with nothing its folder hands down, said as it then is, the thread's folder given back.
    ["a bare object takes what its folder hands down",
      "    external[10] = BARE_NOTHING_HANDED;\n",
      ""],
    ["a bare object is given no list as it is made",
      " || security_set(security, BARE_SECURITY_LIST, &nothing) != 0",
      ""],
    ["a bare directory is made with mode 0755",
      "    mode = directory ? 0700 : 0600;",
      "    mode = directory ? 0755 : 0600;"],
    ["the thread's working folder is not given back",
      "        back = thread_folder(-1) == 0;",
      "        back = 1;"],
    ["a bare file is made over one at its name",
      "BARE_WRITE_ONLY | OUTPUT_CREATE | OUTPUT_EXCLUSIVE | OUTPUT_NOFOLLOW",
      "BARE_WRITE_ONLY | OUTPUT_CREATE | OUTPUT_NOFOLLOW"],
    ["the list a bare object has is not read",
      "    list = get_list(fd, BARE_LIST_KIND);\n    code = list ? 0 : *error();",
      "    list = 0;\n    code = 2;"],
    // What is said is what was made: a file through the descriptor that made it, a directory only as this account's of its mode.
    ["a bare file is looked at by its name again",
      "    fd = directory ? open_in(folder, name, OUTPUT_NOFOLLOW | OUTPUT_NONBLOCK | OUTPUT_CLOEXEC | OUTPUT_DIRECTORY) : made_fd;",
      "    fd = open_in(folder, name, OUTPUT_NOFOLLOW | OUTPUT_NONBLOCK | OUTPUT_CLOEXEC | (directory ? OUTPUT_DIRECTORY : 0));"],
    ["a bare file with another name is said as made",
      " || (!directory && stats.st_nlink != 1)) {",
      ") {"],
    ["a bare directory of another account's is said as made",
      "\n        || (unsigned) stats.st_uid != (unsigned) account() ||",
      "\n        || ((unsigned) stats.st_uid != (unsigned) account() && 0) ||"],
    ["a bare object of another mode is said as made",
      " || (stats.st_mode & 07777) != mode\n",
      "\n"],
    ["a working folder not given back is not said",
      "        back = thread_folder(-1) == 0;",
      "        thread_folder(-1);"],
    // A file put back under its name never replaces another file at that name.
    ["a file put back replaces what was made at its name meanwhile (macOS)",
      "#define BESIDE_KEEP_TAKEN 0x4u /* RENAME_EXCL */",
      "#define BESIDE_KEEP_TAKEN 0x0u"],
    // A list entry lets a file beside a database be another account's only where it names that account or its group.
    ["a list entry that names another account taken for a file's owner",
      "        if (!names_account(&calls, bytes + at, account)) continue;",
      "        if (0 && !names_account(&calls, bytes + at, account)) continue;"],
    ["an entry for everyone not taken for an account the directory does not place",
      "    return same || all || (calls->member(account, id, &is) == 0 && is == 1);",
      "    return same || ((void) all, 0) || (calls->member(account, id, &is) == 0 && is == 1);"],
    ["a list entry that names a file's owner or its group not taken",
      "        if (!names_account(&calls, bytes + at, account)) continue;",
      "        if (((void) names_account, 1)) continue;"],
    ["a list entry that refuses a file's owner not taken",
      "        else if ((flags & 0xf) == 2) *denied |= here;",
      "        else if ((flags & 0xf) == 2 && 0) *denied |= here;"],
    ['access list read as none when it is refused',
      '        if (*calls.error() == 2 /* ENOENT */) sqlite3_result_null(context);',
      '        if (calls.error()) sqlite3_result_null(context);'],
    ['access list taken with a count that is not its length',
      '\n            || entries_word(given) != ENTRIES_MAGIC || entries_word(given + 36) != (unsigned) ((length - ENTRIES_HEAD) / ENTRIES_ENTRY)) {',
      '\n            || entries_word(given) != ENTRIES_MAGIC) {'],
    ['access-list ids in the other order',
      'calls.group_id((unsigned) sqlite3_value_int64(argv[0]), ids) != 0\n        || calls.account_id((unsigned) sqlite3_value_int64(argv[1]), ids + 16) != 0',
      'calls.group_id((unsigned) sqlite3_value_int64(argv[0]), ids + 16) != 0\n        || calls.account_id((unsigned) sqlite3_value_int64(argv[1]), ids) != 0'],
    ['volume kind read at another place',
      '    unsigned subtype;\n    char kind[16];',
      '    char kind[16];\n    unsigned subtype;'],
    ['volume read as local from another word',
      '(facts.flags & VOLUME_LOCAL) != 0',
      '(facts.subtype & VOLUME_LOCAL) != 0'],
    ['volume kind given where the system refused to read it',
      '    if (read_volume(sqlite3_value_int(argv[0]), &facts) != 0) {\n        sqlite3_result_error(context, "The volume could not be read.", -1);',
      '    if (read_volume(sqlite3_value_int(argv[0]), &facts) != 0) {\n        sqlite3_result_text(context, "apfs 1", -1, SQLITE_STATIC);'],
    ['volume owner read at another place',
      'owner = facts.head[56] | (unsigned) facts.head[57] << 8',
      'owner = facts.head[52] | (unsigned) facts.head[53] << 8'],
    ['volume read as ignoring owners from another word',
      '(facts.flags & VOLUME_OWNERS_IGNORED) != 0',
      '(facts.subtype & VOLUME_OWNERS_IGNORED) != 0'],
    ['volume owner given where the system refused to read it',
      "    if (read_volume(sqlite3_value_int(argv[0]), &facts) != 0 || facts.mounted[0] != '/') {\n        sqlite3_result_error(context, \"The volume could not be read.\", -1);",
      "    if (read_volume(sqlite3_value_int(argv[0]), &facts) != 0 || facts.mounted[0] != '/') {\n        sqlite3_result_text(context, \"0 0\", -1, SQLITE_STATIC);"],
    ['stored list read by name through a link at the name',
      'name, &asked, buffer, ENTRIES_AT_ROOM, 0x1 | 0x8) != 0) {',
      'name, &asked, buffer, ENTRIES_AT_ROOM, 0x8) != 0) {'],
    ['stored list read by name for a file of another number',
      ' != device || read_inode != inode) {',
      ' != device) {'],
    ['stored list read by name for a file of another device',
      '(sqlite3_uint64) (sqlite3_int64) (int) entries_word(buffer + 24) != device || read_inode',
      'read_inode'],
    ['stored list read by name for what is not a regular file',
      'if (kind != 1 /* VREG */ || (sqlite3_uint64)',
      'if (kind == 0 /* VREG */ || (sqlite3_uint64)'],
    ["a directory's entry name read at another place",
      '#define DIRECTORY_ENTRY_NAME 21',
      '#define DIRECTORY_ENTRY_NAME 20'],
    ['a file beside the database made with the mode SQLite asks for',
      '    file_mode owner_only = 0600;',
      '    file_mode owner_only = 0644;'],
    ['a file beside the database takes what its folder hands down',
      '    external[10] = BESIDE_LIST_NOTHING_HANDED;',
      '    external[10] = 0;'],
    ['a file beside the database refused removal as the database is',
      '                entry[5] &= ~BESIDE_RIGHT_REMOVE;',
      '                entry[5] &= ~(BESIDE_RIGHT_REMOVE & 0);'],
    ['an entry of the database list that refuses only removal kept on a file beside it',
      '                if (!entry[5]) continue;',
      '                if (!entry[5] && 0) continue;'],
    ['a refusal of the generic write right kept whole on a file beside the database',
      '                if (entry[5] & BESIDE_GENERIC_WRITE) entry[5] = (entry[5] & ~BESIDE_GENERIC_WRITE) | BESIDE_WRITE_RIGHTS;',
      '                if (entry[5] & BESIDE_GENERIC_WRITE & 0) entry[5] = (entry[5] & ~BESIDE_GENERIC_WRITE) | BESIDE_WRITE_RIGHTS;'],
    ["a database's list that cannot be read leaving the mode to decide (macOS)",
      "    if (list_settles(fd, LIST_WRITES, owner, &allowed, &denied) < 0) return 0;",
      "    if (list_settles(fd, LIST_WRITES, owner, &allowed, &denied) < 0) return mode_lets(owner, stats);"],
    ['a refusal of the generic right to all kept whole on a file beside the database',
      '                if (entry[5] & BESIDE_GENERIC_ALL) entry[5] = (entry[5] & ~BESIDE_GENERIC_ALL) | BESIDE_READ_RIGHTS | BESIDE_WRITE_RIGHTS | BESIDE_EXECUTE_RIGHT;',
      '                if (entry[5] & BESIDE_GENERIC_ALL & 0) entry[5] = (entry[5] & ~BESIDE_GENERIC_ALL) | BESIDE_READ_RIGHTS | BESIDE_WRITE_RIGHTS | BESIDE_EXECUTE_RIGHT;'],
    // A list refused because the volume keeps none is told apart from any other refusal.
    ['a volume that keeps no lists is not told apart',
      '    if (rc != 0 && (code == 45 || code == 102)) sqlite3_result_error',
      '    if (rc != 0 && (code == 45 || code == 102) && 0) sqlite3_result_error'],
    ['EOPNOTSUPP is not taken for a volume that keeps no lists',
      '(code == 45 || code == 102)',
      '(code == 45)'],
    // What a folder hands down taken off an empty file at the name beside a database.
    ['an empty file at the name beside a database keeps what its folder handed down (macOS)',
      '    done = nothing && list_calls.set_fd(fd, nothing, BESIDE_LIST_KIND) == 0;',
      '    done = nothing && 1;'],
    // Who may change a file beside a database (macOS): its mode, then its list against the one the database gives it.
    ['a file that lets no account but its owner change it compared as one that does (macOS)',
      '    if (!(file->st_mode & 022) && !entries_allow_change(entries)) {',
      '    if ((void) entries_allow_change, 0) {'],
    ['a file its group may change taken as the database\'s group whatever its group (macOS)',
      '    if ((mode & 020) && !(same_group && (base_mode & 020))) return 0;',
      '    if ((mode & 020) && !(base_mode & 020)) return 0;'],
    ['a file everyone may change, of another group, taken as one the database\'s group may (macOS)',
      '    if ((mode & 002) && !((base_mode & 002) && (same_group || (base_mode & 020)))) return 0;',
      '    if ((mode & 002) && !(base_mode & 002)) return 0;'],
    ['a list other than the one the database gives a file beside it taken for it',
      '            admits = entries[BESIDE_LIST_HEAD / 4 + word] == wanted[BESIDE_LIST_HEAD / 4 + word];',
      '            admits = 1;'],
    ['a file whose list lets another change it beside a database without a list used',
      '    if (has == 0) return entries_admitted(file, entries, dfd, base);',
      '    if (has == 0) return (void) entries_admitted, 1;'],
    ['a file without a list beside a database with one taken for one with its list',
      '    if (has == 0) return entries_admitted(file, entries, dfd, base);',
      '    if (has == 0 || !entries) return entries_admitted(file, entries, dfd, base);'],
    ['an entry that refuses taken for one that lets change',
      '    return (entry[4] & BESIDE_ENTRY_KIND) == BESIDE_ENTRY_ALLOWS && (entry[5] & BESIDE_CHANGE_RIGHTS) != 0;',
      '    return (entry[5] & BESIDE_CHANGE_RIGHTS) != 0;'],
    // Beside a database without a list: whom each entry that lets change the file names, and what it lets change.
    ['an entry naming an account taken as one that may change the database whoever it is (macOS)',
      '        if (kind == 1 && account_may_change((sqlite3_uint64) id, dfd, base)) continue;',
      '        if (kind == 1 && ((void) account_may_change, (void) dfd, 1)) continue;'],
    ['an entry naming a group taken as the database\'s whatever its id (macOS)',
      '        if (kind == 2 && id == (unsigned) base->st_gid && (base->st_mode & 020)) continue;',
      '        if (kind == 2 && (base->st_mode & 020)) continue;'],
    ['an entry naming the file\'s own group taken as the database\'s (macOS)',
      '        if (kind == 2 && id == (unsigned) base->st_gid && (base->st_mode & 020)) continue;',
      '        if (kind == 2 && id == (unsigned) file->st_gid && (base->st_mode & 020)) continue;'],
    ['an entry naming the database\'s group taken as one that may write it whatever its mode (macOS)',
      '        if (kind == 2 && id == (unsigned) base->st_gid && (base->st_mode & 020)) continue;',
      '        if (kind == 2 && id == (unsigned) base->st_gid) continue;'],
    ['an entry that lets change a file\'s list, owner or generic rights taken as one that lets change its data (macOS)',
      '        if (entry[5] & BESIDE_CHANGE_RIGHTS & ~BESIDE_PLAIN_CHANGES) return 0;',
      '        if (0) return 0;'],
    ['removing a child counted as a change of a file (macOS)',
      '#define BESIDE_CHANGE_RIGHTS ((BESIDE_WRITE_RIGHTS & ~BESIDE_DELETE_CHILD) | (1u << 13) | BESIDE_GENERIC_WRITE | BESIDE_GENERIC_ALL)',
      '#define BESIDE_CHANGE_RIGHTS (BESIDE_WRITE_RIGHTS | (1u << 13) | BESIDE_GENERIC_WRITE | BESIDE_GENERIC_ALL)'],
    ['an entry naming root judged by what it lets change (macOS)',
      '        if (kind == 1 && (id == 0 || id == (unsigned) file->st_uid || (euid && id == euid()))) continue;',
      '        if (kind == 1 && (id == (unsigned) file->st_uid || (euid && id == euid()))) continue;'],
    ['an entry naming the database\'s owner taken for one naming the file\'s (macOS)',
      '        if (kind == 1 && (id == 0 || id == (unsigned) file->st_uid || (euid && id == euid()))) continue;',
      '        (void) file;\n        if (kind == 1 && (id == 0 || id == (unsigned) base->st_uid || (euid && id == euid()))) continue;'],
    ['an entry naming the file\'s owner judged by what it lets change (macOS)',
      '        if (kind == 1 && (id == 0 || id == (unsigned) file->st_uid || (euid && id == euid()))) continue;',
      '        (void) file;\n        if (kind == 1 && (id == 0 || (euid && id == euid()))) continue;'],
    ['an entry naming this account judged by what it lets change (macOS)',
      '        if (kind == 1 && (id == 0 || id == (unsigned) file->st_uid || (euid && id == euid()))) continue;',
      '        if (kind == 1 && (id == 0 || id == (unsigned) file->st_uid || ((void) euid, 0))) continue;'],
    ['an entry whose GUID the system does not place taken as admitted (macOS)',
      '        kind = named_by(entry, &id);',
      '        if (!(kind = named_by(entry, &id))) continue;'],
    ['a group an entry names taken for the account of its id (macOS)',
      '            kind = type == 0 ? 1 : 2;',
      '            kind = 1;'],
    ['a file whose list cannot be read taken for one with none (macOS)',
      '    if ((listed = own_entries(fd, &entries)) < 0) return 1;',
      '    if ((listed = own_entries(fd, &entries)) < 0) return 0;'],
    ['a file beside a database whose list cannot be read taken as one it admits (macOS)',
      '    if (has < 0) return 0;',
      '    if (has < 0) return 1;'],
    ['an entry that lets write data alone not counted as one that changes a file',
      '#define BESIDE_CHANGE_RIGHTS ((BESIDE_WRITE_RIGHTS & ~BESIDE_DELETE_CHILD) | (1u << 13) | BESIDE_GENERIC_WRITE | BESIDE_GENERIC_ALL)',
      '#define BESIDE_CHANGE_RIGHTS ((BESIDE_WRITE_RIGHTS & ~BESIDE_DELETE_CHILD & ~0x4u) | (1u << 13) | BESIDE_GENERIC_WRITE | BESIDE_GENERIC_ALL)'],
    ['an entry that lets delete alone not counted as one that changes a file',
      '#define BESIDE_CHANGE_RIGHTS ((BESIDE_WRITE_RIGHTS & ~BESIDE_DELETE_CHILD) | (1u << 13) | BESIDE_GENERIC_WRITE | BESIDE_GENERIC_ALL)',
      '#define BESIDE_CHANGE_RIGHTS ((BESIDE_WRITE_RIGHTS & ~BESIDE_DELETE_CHILD & ~0x10u) | (1u << 13) | BESIDE_GENERIC_WRITE | BESIDE_GENERIC_ALL)'],
    ['an entry that lets append alone not counted as one that changes a file',
      '#define BESIDE_CHANGE_RIGHTS ((BESIDE_WRITE_RIGHTS & ~BESIDE_DELETE_CHILD) | (1u << 13) | BESIDE_GENERIC_WRITE | BESIDE_GENERIC_ALL)',
      '#define BESIDE_CHANGE_RIGHTS ((BESIDE_WRITE_RIGHTS & ~BESIDE_DELETE_CHILD & ~0x20u) | (1u << 13) | BESIDE_GENERIC_WRITE | BESIDE_GENERIC_ALL)'],
    ['an entry that lets write attributes alone not counted as one that changes a file',
      '#define BESIDE_CHANGE_RIGHTS ((BESIDE_WRITE_RIGHTS & ~BESIDE_DELETE_CHILD) | (1u << 13) | BESIDE_GENERIC_WRITE | BESIDE_GENERIC_ALL)',
      '#define BESIDE_CHANGE_RIGHTS ((BESIDE_WRITE_RIGHTS & ~BESIDE_DELETE_CHILD & ~0x100u) | (1u << 13) | BESIDE_GENERIC_WRITE | BESIDE_GENERIC_ALL)'],
    ['an entry that lets write extended attributes alone not counted as one that changes a file',
      '#define BESIDE_CHANGE_RIGHTS ((BESIDE_WRITE_RIGHTS & ~BESIDE_DELETE_CHILD) | (1u << 13) | BESIDE_GENERIC_WRITE | BESIDE_GENERIC_ALL)',
      '#define BESIDE_CHANGE_RIGHTS ((BESIDE_WRITE_RIGHTS & ~BESIDE_DELETE_CHILD & ~0x400u) | (1u << 13) | BESIDE_GENERIC_WRITE | BESIDE_GENERIC_ALL)'],
    ['an entry that lets write security alone not counted as one that changes a file',
      '#define BESIDE_CHANGE_RIGHTS ((BESIDE_WRITE_RIGHTS & ~BESIDE_DELETE_CHILD) | (1u << 13) | BESIDE_GENERIC_WRITE | BESIDE_GENERIC_ALL)',
      '#define BESIDE_CHANGE_RIGHTS ((BESIDE_WRITE_RIGHTS & ~BESIDE_DELETE_CHILD & ~0x1000u) | (1u << 13) | BESIDE_GENERIC_WRITE | BESIDE_GENERIC_ALL)'],
    ['an entry that lets take ownership alone not counted as one that changes a file',
      '#define BESIDE_CHANGE_RIGHTS ((BESIDE_WRITE_RIGHTS & ~BESIDE_DELETE_CHILD) | (1u << 13) | BESIDE_GENERIC_WRITE | BESIDE_GENERIC_ALL)',
      '#define BESIDE_CHANGE_RIGHTS ((BESIDE_WRITE_RIGHTS & ~BESIDE_DELETE_CHILD) | BESIDE_GENERIC_WRITE | BESIDE_GENERIC_ALL)'],
    ['an entry that lets generic write alone not counted as one that changes a file',
      '#define BESIDE_CHANGE_RIGHTS ((BESIDE_WRITE_RIGHTS & ~BESIDE_DELETE_CHILD) | (1u << 13) | BESIDE_GENERIC_WRITE | BESIDE_GENERIC_ALL)',
      '#define BESIDE_CHANGE_RIGHTS ((BESIDE_WRITE_RIGHTS & ~BESIDE_DELETE_CHILD) | (1u << 13) | BESIDE_GENERIC_ALL)'],
    ['an entry that lets generic all alone not counted as one that changes a file',
      '#define BESIDE_CHANGE_RIGHTS ((BESIDE_WRITE_RIGHTS & ~BESIDE_DELETE_CHILD) | (1u << 13) | BESIDE_GENERIC_WRITE | BESIDE_GENERIC_ALL)',
      '#define BESIDE_CHANGE_RIGHTS ((BESIDE_WRITE_RIGHTS & ~BESIDE_DELETE_CHILD) | (1u << 13) | BESIDE_GENERIC_WRITE)'],
    ['a database every account may write not taken as one that admits every file (macOS)',
      '    if ((base_mode & 022) == 022 && read_database_list(dfd, 0) == 0) return 1;\n',
      ''],
    ['a database of mode 0666 with a list taken as one every account may write (macOS)',
      '    if ((base_mode & 022) == 022 && read_database_list(dfd, 0) == 0) return 1;',
      '    if ((base_mode & 022) == 022) return 1;']
  ] : []),
  ...(process.platform === 'linux' ? [
    // Who may change a file beside a database (Linux): entry by entry, within the masks; or the NFSv4 list.
    ['a file that lets no account but its owner change it compared as one that does (Linux)',
      '    if (!rights_let_others_write(&rights)) {',
      '    if (0 && !rights_let_others_write(&rights)) {'],
    ['an entry of an access ACL counted beyond its mask',
      '        for (long each = 4; each + 8 <= length; each += 8) if (access_half(bytes + each) == 0x10) mask = access_half(bytes + each + 2);',
      '        for (long each = 4; each + 8 <= length; each += 8) if (access_half(bytes + each) == 0x10) mask = 7;'],
    ['an entry for another account taken for the database\'s entry',
      '|| access_half(rights->bytes + at + 4) != access_half(held.bytes + base_at + 4)',
      '|| 0'],
    ['an entry that lets the file be written taken as one the database\'s lets too',
      '                int writes = (entry_rights(held.bytes, held.length, base_at) & 2) != 0;',
      '                int writes = 1;'],
    ['a file its group may change taken as the database\'s group whatever its group (Linux)',
      '                if (!same_group && tag == 0x04) {',
      '                if (0) {'],
    // A file of another group whose group has its owner's id, which the host says no other account is in.
    ['the file owner\'s own group not taken as one only it is in (Linux)',
      '                    writes = group_may_change((unsigned) file->st_gid, dfd, base) || owner_group_may_change(file, dfd, base);',
      '                    writes = group_may_change((unsigned) file->st_gid, dfd, base) || ((void) owner_group_may_change, 0);'],
    ['a group taken as its owner\'s own whatever its id (Linux)',
      '    return file->st_gid == file->st_uid && private_group((unsigned) file->st_uid)',
      '    return private_group((unsigned) file->st_uid)'],
    ['a group taken as its owner\'s own where the host does not name it (Linux)',
      '    return file->st_gid == file->st_uid && private_group((unsigned) file->st_uid)',
      '    return file->st_gid == file->st_uid && ((void) private_group, 1)'],
    ['the ids before a text the host gave that cannot be read kept (Linux)',
      '    private_group_count = bad ? 0 : count;',
      '    private_group_count = count;'],
    ['a file everyone may change, of another group, taken as one the database\'s group may (Linux)',
      '                } else if (!same_group && tag == 0x20 && !(group & 2)) writes = 0;',
      '                } else if (!same_group && tag == 0x20 && group > 7) writes = 0;'],
    ['an NFSv4 list not read where no access ACL is kept',
      '    for (int kind = 0; code == 95 && kind < 2; kind++) {',
      '    for (int kind = 0; code == 95 && kind < 0; kind++) {'],
    ['an NFSv4 list other than the database\'s taken for it',
      '        for (long at = 0; admits && at < held.length; at++) admits = held.bytes[at] == rights->bytes[at];',
      '        for (long at = 0; admits && at < held.length; at++) admits = 1;'],
    ['an NFSv4 entry that lets write data not counted',
      '#define NFS4_CHANGES_A_FILE (0x2u | 0x4u | 0x40000u | 0x80000u)',
      '#define NFS4_CHANGES_A_FILE (0x4u | 0x40000u | 0x80000u)'],
    ['a file whose access ACL cannot be read taken for one with none',
      '    if (rights_of(fd, file, &rights) != 0) {\n        sqlite3_free(rights.bytes);\n        return 1;',
      '    if (rights_of(fd, file, &rights) != 0) {\n        sqlite3_free(rights.bytes);\n        return 0;'],
    ['a file beside a database whose access ACL cannot be read taken as one it admits',
      '    if (rights_of(dfd, base, &held) != 0) {\n        sqlite3_free(held.bytes);\n        return 0;',
      '    if (rights_of(dfd, base, &held) != 0) {\n        sqlite3_free(held.bytes);\n        return 1;'],
    ['a file beside a database with a list given everyone\'s write past what its group entry gives',
      '        if (listed) group_rights &= list_group_rights(held->bytes, held->length);',
      '        if (listed) group_rights &= 7;'],
    ['an NFSv4 entry that lets append alone not counted',
      '#define NFS4_CHANGES_A_FILE (0x2u | 0x4u | 0x40000u | 0x80000u)',
      '#define NFS4_CHANGES_A_FILE (0x2u | 0x40000u | 0x80000u)'],
    ['an NFSv4 entry that lets write its list alone not counted',
      '#define NFS4_CHANGES_A_FILE (0x2u | 0x4u | 0x40000u | 0x80000u)',
      '#define NFS4_CHANGES_A_FILE (0x2u | 0x4u | 0x80000u)'],
    ['an NFSv4 entry that lets take ownership alone not counted',
      '#define NFS4_CHANGES_A_FILE (0x2u | 0x4u | 0x40000u | 0x80000u)',
      '#define NFS4_CHANGES_A_FILE (0x2u | 0x4u | 0x40000u)'],
    ['the database\'s NFSv4 list on a file of another group taken for it',
      '        admits = same_group && held.nfs4 == rights->nfs4 && held.length == rights->length;',
      '        admits = held.nfs4 == rights->nfs4 && held.length == rights->length;'],
    // The list on a file beside a database: first with nothing for its group class and others, then the mode.
    ['a file beside a database given the whole list, which some filesystems apply to its mode first (Linux)',
      '        if (tag == 0x20 /* ACL_OTHER */ || tag == 0x10 /* ACL_MASK */ || (tag == 0x04 /* ACL_GROUP_OBJ */ && !masked)) {',
      '        if (0 && (tag == 0x20 || tag == 0x10 || (tag == 0x04 && !masked))) {'],
    ['what a default ACL gave a file beside a database left on it (Linux)',
      '    if (list_calls.remove(fd, BESIDE_LIST_NAME) == 0) return 1;',
      '    if (1) return 1;'],
    ['a file beside a database that keeps what its folder hands down gives its group what the mode gives it (Linux)',
      '        given = (file_mode) (given & ~070);\n        missed = "gives its group nothing: what its folder hands down could not be taken off it";',
      '        missed = "gives its group nothing: what its folder hands down could not be taken off it";'],
    // A file put back under its name never replaces another file at that name.
    ["a file put back replaces what was made at its name meanwhile (Linux)",
      "#define BESIDE_KEEP_TAKEN 1u /* RENAME_NOREPLACE */",
      "#define BESIDE_KEEP_TAKEN 0u"],
    // An open beside a database that a lease refuses is tried again for a while.
    ['an open beside a database is not tried again while a lease refuses it',
      '         && waited < BESIDE_LEASE_WAIT_MS; waited += BESIDE_LEASE_STEP_MS) {',
      '         && waited < 0; waited += BESIDE_LEASE_STEP_MS) {'],
    // A read-write open beside a database does not wait on a lease either.
    ['a read-write open beside a database waits on a lease',
      '    if (suffix) added = OUTPUT_NONBLOCK;\n',
      '\n'],
    // A read-write open beside a database is tried again too.
    ['only a read-only open beside a database is tried again',
      '    for (int waited = 0; fd < 0 && (flags & OUTPUT_NONBLOCK) && errno_at',
      '    for (int waited = 0; fd < 0 && (flags & 3) == 0 && errno_at'],
    // A database's access ACL decides for a file beside it, in place of the mode's group bits.
    ['the mask of an access ACL read as its group\'s rights',
      '    int by_list = access_list_lets(owner, fd, stats);',
      '    int by_list = ((void) access_list_lets, (void) fd, -1);'],
    // An account whose groups cannot be read: everyone's write only where its group's class gives it too.
    ["an account whose groups cannot be read taken for one outside the database's group",
      "    return member < 0 ? 0 : member ? group : others;",
      "    return member > 0 ? group : others;"],
    ["an access ACL's group entries passed over where it cannot be read whether the account is in them",
      "                    unsure = 1;",
      "                    unsure = 0;"],
    ["an access ACL that cannot be read leaving others' write",
      "access_half(bytes + 2) != 0) {\n        decided = 0;",
      "access_half(bytes + 2) != 0) {\n        decided = (stats->st_mode & 0002) != 0;"],
    ["the entry that names a file's owner in an access ACL counted only where it lets write",
      "            if (access_half(bytes + at) == 0x02 && (sqlite3_uint64) id == owner) decided = (access_half(bytes + at + 2) & mask & 2) != 0;",
      "            if (access_half(bytes + at) == 0x02 && (sqlite3_uint64) id == owner && (access_half(bytes + at + 2) & mask & 2)) decided = 1;"],
    ["a directory's entry name read at another place",
      '#define DIRECTORY_ENTRY_NAME 19',
      '#define DIRECTORY_ENTRY_NAME 18'],
    ['handed-down entries read as none when they cannot be read',
      '        if (code == DEFAULTS_NO_DATA || code == DEFAULTS_NOT_KEPT) sqlite3_result_null(context);',
      '        if (code) sqlite3_result_null(context);'],
    ['the entries a directory has for itself read as handed down',
      'const char *name = "system.posix_acl_default";',
      'const char *name = "system.posix_acl_access";'],
    ['a list past 1,024 entries read as no answer',
      '#define DEFAULTS_BYTES 65536',
      '#define DEFAULTS_BYTES (4 + 8 * 1024)'],
    ['a descriptor that only names the directory read as no answer',
      'if (length < 0 && *error() == DEFAULTS_NAME_ONLY) {',
      'if (0) {'],
    ['the NFSv4 list read from the handed-down entries',
      'name = "system.nfs4_acl";',
      'name = "system.posix_acl_default";'],
    ['the entries a directory has for itself read from those it hands down',
      '            name = "system.posix_acl_access";',
      '            name = "system.posix_acl_default";'],
    // Root reads a folder it may not list, so only another account sees this one.
    ...(process.getuid?.() !== 0 ? [
      ['a folder this account may enter and not list counted as one others add names to',
        '    if ((fd = real_open(folder, 010000000 /* O_PATH */, 0)) < 0) return 1;',
        '    if ((fd = real_open(folder, 0 /* O_RDONLY */, 0)) < 0) return 1;']
    ] : []),
    // Only root has SQLite give a file beside a database the database's owner (robustFchown).
    ...(process.getuid?.() === 0 ? [
      ['an empty file at the name of another account\'s, as root, made narrower by SQLite where it is',
        '        if (fd_stat && fd_stat(fd, &stats) == 0 && (stats.st_mode & 0170000) == 0100000 && OUTPUT_SIZE(stats) == 0',
        '        if (fd_stat && fd_stat(fd, &stats) == 0 && (stats.st_mode & 0170000) == 0100000 && OUTPUT_SIZE(stats) == 0 && (unsigned) stats.st_uid == ((euid_call) base_call("geteuid"))()'],
      ["another account's file beside a database is given the database's owner before it is judged (root)",
        "    if (!fd_stat || !euid || fd_stat(fd, &stats) != 0 || (unsigned) stats.st_uid != euid()) return 0;\n",
        "    (void) fd_stat; (void) euid; (void) stats;\n"],
      ["root says it judges the files beside a database where SQLite's chown is not the VFS's",
        "        || ((!euid || euid() == 0) && base_call(\"fchown\") != (sqlite3_syscall_ptr) folder_fchown_call)) {",
        "        || ((!euid || euid() == 0) && 0)) {"]
    ] : []),
    ['a folder held by name only read as having entries past its mode',
      '    if (length < 0 && *errno_at() == 9) {',
      '    if (0) {'],
    ['an NFSv4 list not read for a folder whose mode lets no other account in',
      '            || nfs4_lets_others_change(fd, !own);',
      '            || (0 && nfs4_lets_others_change(fd, !own));'],
    ['an NFSv4 entry only passed down counted for the folder itself',
      'if (type != 0 || (flags & 0x8u) || !(rights & rights_asked) || owner) continue;',
      'if (type != 0 || (flags & 0u) || !(rights & rights_asked) || owner) continue;'],
    ['an NFSv4 entry that refuses counted as one that allows',
      'if (type != 0 || (flags & 0x8u)',
      'if (type > 1 || (flags & 0x8u)'],
    ["the group's NFSv4 entry counted where the group is this account's own",
      '(verdict == 1 && group_counts)',
      '(verdict == 1 && (group_counts || 1))'],
    ['an NFSv4 list not in its form read as one that lets no one in',
      'verdict = verdict < 0 || verdict == 2',
      'verdict = verdict == 2'],
    ['an NFSv4 list that cannot be read read as none',
      '        if (code != 61 && code != 95) {\n            verdict = 1;',
      '        if (code != 61 && code != 95) {\n            verdict = 0;'],
    ["an NFSv4 list by number read with the principal's number as its rights",
      'rights = nfs4_word(list + at + 12);',
      'rights = nfs4_word(list + at + 16);'],
    ["an NFSv4 principal's name read without its padding",
      '            at += ((unsigned long) who_length + 3) / 4 * 4;',
      '            at += who_length;'],
    ['the length of an NFSv4 list given for whom it lets in',
      '            adds = which[4] != 0;',
      '            adds = 0;'],
    ['a file beside the database made with the mode SQLite asks for',
      '    return real_open(path, flags | OUTPUT_CREATE | OUTPUT_EXCLUSIVE, 0600);',
      '    return real_open(path, flags | OUTPUT_CREATE | OUTPUT_EXCLUSIVE, 0644);'],
    // A file's own access-control entries, set through its descriptor.
    ["a file's own entries set as the ones it would hand down",
      '    const char *name = "system.posix_acl_access";',
      '    const char *name = "system.posix_acl_default";'],
    ["entries out of the kernel's order set",
      '        if (place == 6 || rights > 7 || place < previous) return 0;',
      '        if (place == 6 || rights > 7) return 0;'],
    ['named entries set without a mask',
      '    if (named && !(seen & 0x10)) return 0;',
      '    (void) named;'],
    ['entries taken off a file that has none answered as refused',
      '    if (rc != 0 && !given && code == DEFAULTS_NO_DATA) rc = 0;',
      '    if (0) rc = 0;'],
    ['a descriptor that only names the file refused for its entries',
      '    if (rc != 0 && *error() == DEFAULTS_NAME_ONLY) {\n        char named[40];',
      '    if (0) {\n        char named[40];'],
    ['an NFSv4 list read back with other bytes taken as kept',
      '    for (rc = again == length ? 0 : 1; rc == 0 && again-- > 0;) rc = back[again] != list[again];',
      '    rc = again != length;'],
    ['an NFSv4 list that cannot be read taken as none',
      '        if (length >= 0 || (*error() != DEFAULTS_NO_DATA && *error() != DEFAULTS_NOT_KEPT)) break;',
      '        if (length >= 0) break;'],
    ['an NFSv4 list set on the file it was read from',
      '    rc = set(to, kinds[kind], list, (unsigned long) length, 0);',
      '    rc = set(from, kinds[kind], list, (unsigned long) length, 0);'],
    ['a descriptor that only names the file refused for its NFSv4 list',
      '        sqlite3_snprintf(sizeof named, named, "/proc/self/fd/%d", to);\n        rc = set_named(named, kinds[kind], list, (unsigned long) length, 0);',
      '        rc = -1;'],
    // Who may change a file of another group whose group may write it; a database every account may write; the NFSv4 list a file beside a database gets.
    // Root has SQLite give a file beside a database the database's group before it is judged (robustFchown), so only another account sees these.
    ...(process.getuid?.() !== 0 ? [
      ['this account\'s own group not taken as one only it is in (Linux)',
        '    return own_group && euid && gid == euid() && account_may_change(euid(), dfd, base);',
        '    return 0 && own_group && euid && gid == euid() && account_may_change(euid(), dfd, base);'],
      ['a group taken as this account\'s own where the host does not say it is (Linux)',
        '    return own_group && euid && gid == euid() && account_may_change(euid(), dfd, base);',
        '    return euid && gid == euid() && account_may_change(euid(), dfd, base);'],
      ['a group that is its owner\'s own taken as one that may change the database whether its owner may or not (Linux)',
        '        && account_may_change((sqlite3_uint64) file->st_uid, dfd, base);',
        '        && ((void) dfd, (void) base, 1);']
    ] : []),
    ['a database every account may write not taken as one that admits every file (Linux)',
      '    if (every_account_writes(&held)) {',
      '    if ((void) every_account_writes, 0) {'],
    ['a named entry of a database that may not write it taken as one every account may (Linux)',
      '        if (tag != 0x01 && tag != 0x10 && !(entry_rights(rights->bytes, rights->length, at) & 2)) return 0;',
      '        if ((tag == 0x04 || tag == 0x20) && !(entry_rights(rights->bytes, rights->length, at) & 2)) return 0;'],
    ['a database\'s NFSv4 list not given to a file beside it (Linux)',
      '            && (unsigned) stats.st_gid == about->group && give_nfs4_list(fd, held)) {',
      '            && (unsigned) stats.st_gid == about->group && ((void) give_nfs4_list, 0)) {'],
    ['an NFSv4 list given to a file beside a database taken as kept without reading it back (Linux)',
      '    same = length == held->nfs4_length;\n    for (long at = 0; same && at < length; at++) same = back[at] == held->nfs4_bytes[at];',
      '    same = length >= 0;'],
    ['a database\'s NFSv4 list given to a file of another group (Linux)',
      '            && (unsigned) stats.st_gid == about->group && give_nfs4_list(fd, held)) {',
      '            && give_nfs4_list(fd, held)) {'],
    ['a file beside a database whose NFSv4 list it could not get left with what its mode gives others (Linux)',
      '            note_list_missed(whole, suffix);\n            given = (file_mode) (given & ~022);',
      '            note_list_missed(whole, suffix);\n            given = (file_mode) (given & ~0);'],
    ['a file beside a database whose NFSv4 list it could not get not named (Linux)',
      '        } else {\n            note_list_missed(whole, suffix);\n            given = (file_mode) (given & ~022);',
      '        } else {\n            given = (file_mode) (given & ~022);'],
    ['a file given a database\'s NFSv4 list given SQLite\'s mode after it (Linux)',
      '                note_groupless(fd, GROUPLESS_AS_IT_IS);\n            }\n        } else {',
      '                (void) 0;\n            }\n        } else {'],
    ['a database\'s NFSv4 list not read (Linux)',
      '        int nfs4 = nfs4_of_database(fd, several ? &probe : held);',
      '        int nfs4 = ((void) nfs4_of_database, (void) several, 0);']
  ] : [])
];

/**
 * The Windows part of the copy functions and of the VFS their registration
 * makes the default (register_beside_vfs, give_database_list, folder_where).
 * No sanitizer builds it: --windows-copy-driver DIR cross-builds the copy
 * driver for x86_64 Windows with the Zig the runtime builder pins (--zig PATH),
 * once as it is and once per defect below, and writes the programs and
 * mutations.txt into DIR. Each program is run on Windows as SYSTEM or from an
 * elevated administrator, with a scratch folder on NTFS and, for its checks
 * of a volume without lists, a folder on a FAT volume as a second argument
 * ("-" for none), for the seven about the folders on the way to a database
 * on a remote volume a folder of a share by its UNC name as a third ("-" for
 * none), and for those that judge accounts a database's list names through a
 * group, MEMBER,GROUP,OUTSIDER as a fourth: the SIDs of a local account, of a
 * local group it is in and of a local account that is not; the one as it is
 * must pass, each defect must fail. copy-driver-timeouts.exe and its defects
 * (windowsTimeoutMutations) are run the same way.
 */
const windowsCopyMutations = [
  ['a file beside a database whose list lets others change it is used',
    '            : writers_refused(&security, database) ? REFUSED_WRITERS : 0;',
    '            : 0; (void) writers_refused;'],
  ['a file refused for who may change it is not replaced',
    '    if (reason != REFUSED_OWNER && reason != REFUSED_SECOND_NAME && reason != REFUSED_LINK && reason != REFUSED_WRITERS\n',
    '    if (reason != REFUSED_OWNER && reason != REFUSED_SECOND_NAME && reason != REFUSED_LINK\n'],
  ['a log index refused for who may change it is not replaced',
    '                    || reason == REFUSED_WRITERS || (reason == REFUSED_NOT_FILE && on_a_link(handle)))',
    '                    || (reason == REFUSED_NOT_FILE && on_a_link(handle)))'],
  ['OWNER RIGHTS in the list of a file beside a database is not read as its owner',
    '            account = same_sid(sid, sid_owner_rights) ? owner : sid;',
    '            account = sid; (void) owner;'],
  ['beside a database open only to read, who may change a file beside it is judged',
    '        if (!database_still_open(entry) || !entry->writable || !same_text(entry->name, database)) continue;',
    '        if (!database_still_open(entry) || !same_text(entry->name, database)) continue;'],
  ['the database\'s list is not asked whether it lets an account change a file beside it',
    '            if (!account || !may_change(security, account, remote)) return 0;',
    '            if (!account || !trusted_account(account)) return 0;'],
  ['a file beside a database made without the database\'s list',
    '        handle = give_database_list(path, database, access, share, how, &outcome);\n',
    '        handle = INVALID_HANDLE_VALUE; outcome = -1; (void) give_database_list;\n'],
  ['a name taken when a file beside a database is made is opened as SQLite asked',
    '            disposition == CREATE_ALWAYS ? TRUNCATE_EXISTING : OPEN_EXISTING, how | FILE_FLAG_OPEN_REPARSE_POINT, template_file);',
    '            disposition, how | FILE_FLAG_OPEN_REPARSE_POINT, template_file);'],
  ['the file made for SQLite beside a database can be renamed while SQLite has it open',
    '        handed = ReOpenFile(keeping, access, share, (how & 0xfff00000) | FILE_FLAG_OPEN_REPARSE_POINT);',
    '        handed = ReOpenFile(keeping, access, share | FILE_SHARE_DELETE, (how & 0xfff00000) | FILE_FLAG_OPEN_REPARSE_POINT);'],
  ['the database\'s list is not tried before SQLite gets the file made with it',
    '        if (used == INVALID_HANDLE_VALUE) {',
    '        if (0) {'],
  ['a file beside a database takes what its folder hands down',
    '    descriptor[3] |= 0x10; /* SE_DACL_PROTECTED (0x1000): nothing from the folder is added. */\n',
    ''],
  ['no entry that lets this account remove a file it made',
    '    removable->lpSecurityDescriptor = removable_by_this_account(descriptor, needed);',
    '    (void) removable_by_this_account; removable->lpSecurityDescriptor = 0;'],
  ['a file made beside a database is not tried before SQLite uses it',
    '        if (tried != INVALID_HANDLE_VALUE) {',
    '        if (1) {'],
  ['an empty journal made for a copy is left',
    '            SetFileInformationByHandle(file, FileDispositionInfo, &gone, sizeof gone);',
    '            (void) gone;'],
  ['a link beside a database is not seen as one',
    '    return GetFileInformationByHandleEx(handle, FileAttributeTagInfo, &tag, sizeof tag)',
    '    return 0 && GetFileInformationByHandleEx(handle, FileAttributeTagInfo, &tag, sizeof tag)'],
  ['a file beside a database at a name that leads elsewhere is used',
    '    else refusal = index == its_index && serial == its_serial ? 0 : REFUSED_UNCHECKED;',
    '    else refusal = 0;'],
  ['every owner is trusted',
    '    return same_sid(sid, own_account) || same_sid(sid, own_default_owner) || same_sid(sid, sid_system)',
    '    return 1 || same_sid(sid, own_account) || same_sid(sid, own_default_owner) || same_sid(sid, sid_system)'],
  ['a database\'s list that refuses the file\'s owner still lets it',
    '            refused |= rights & ~granted;',
    '            ;'],
  ['a refusal of a SID the account may or may not be in is passed over',
    '            /* A refusal for a SID account may be in, one with a condition, or one of a kind not read here. */\n            return 0;',
    '            continue;'],
  ['an entry of the database\'s list counts for any account',
    'if (sid_length(sid, size - 8) && carried(sid, account, kind, remote) && !by_a_right(sid, kind)) granted |= rights & ~refused;',
    'if (sid_length(sid, size - 8)) granted |= rights & ~refused;'],
  ['a Guest account is taken as one in Authenticated Users',
    '        if (logon == 0) return kind != KIND_GUEST;',
    '        if (logon == 0) return 1;'],
  ['one account is not taken as in Everyone',
    '        if (same_sid(sid, sid_everyone)) return 1; /* one account\'s every session */',
    '        if (0) return 1;'],
  ['a user is not taken as one that may sign in each way',
    '        return kind != KIND_COMPUTER || logon == 1;',
    '        return logon == 1;'],
  ['Authenticated Users and the group of a way of signing in are not taken as in Everyone',
    '    case KIND_LOGON:\n        return same_sid(sid, sid_everyone);',
    '    case KIND_LOGON:\n        return 0;'],
  ['the group of a way of signing in is taken as in the others',
    '    case KIND_LOGON:\n        return same_sid(sid, sid_everyone);',
    '    case KIND_LOGON:\n        return same_sid(sid, sid_everyone) || logon >= 0;'],
  ['NETWORK is taken as in Everyone',
    '    if (same_sid(account, sid_network)) return KIND_NETWORK;',
    '    if (same_sid(account, sid_network)) return KIND_LOGON;'],
  ['ANONYMOUS LOGON is taken as in Everyone',
    '    if (same_sid(account, sid_anonymous) || same_sid(account, sid_null)) return KIND_ANONYMOUS;',
    '    if (same_sid(account, sid_null)) return KIND_ANONYMOUS;\n    if (same_sid(account, sid_anonymous)) return KIND_LOGON;'],
  ['the NULL SID is taken as in Everyone',
    '    if (same_sid(account, sid_anonymous) || same_sid(account, sid_null)) return KIND_ANONYMOUS;',
    '    if (same_sid(account, sid_anonymous)) return KIND_ANONYMOUS;\n    if (same_sid(account, sid_null)) return KIND_LOGON;'],
  ['Everyone is taken as one account',
    '    if (same_sid(account, sid_everyone)) return KIND_EVERYONE;',
    '    if (same_sid(account, sid_everyone)) return KIND_USER;'],
  ['a Guest account is taken as any other user',
    '        return little32(account + 24) == 501 ? KIND_GUEST : KIND_LOOK_UP;',
    '        return KIND_LOOK_UP;'],
  ['a group is taken as one account',
    '    return use == SidTypeUser ? KIND_USER : use == SidTypeComputer ? KIND_COMPUTER : KIND_OTHER;',
    '    return use == SidTypeUser || use == SidTypeGroup || use == SidTypeAlias ? KIND_USER : use == SidTypeComputer ? KIND_COMPUTER : KIND_OTHER;'],
  ['a SID Windows does not know is taken as a user',
    '    if (!*known) return KIND_OTHER;\n    return use == SidTypeUser',
    '    if (!*known) return KIND_USER;\n    return use == SidTypeUser'],
  ['a refusal of a SID an Authz context does not hold is left to Authz',
    '        || (context && !refusal_unmodelled(security, account, kind) && authz_lets(security, context));',
    '        || (context && authz_lets(security, context));\n    (void) refusal_unmodelled;'],
  ['a refusal of Local account is taken as one an Authz context applies',
    '    if (same_sid(sid, account) || same_sid(sid, sid_everyone)) return 1;\n    for (int kind = 0; kind < LOGON_KINDS; kind++) if (same_sid(sid, logon_kinds[kind])) return 1;',
    '    if (sid || account) return 1;\n    for (int kind = 0; kind < LOGON_KINDS; kind++) if (same_sid(sid, logon_kinds[kind])) return 1;'],
  ['a group is asked of Authz as one account',
    '    if ((job->kind == KIND_USER || job->kind == KIND_COMPUTER || job->kind == KIND_SERVICE)\n        && authz.from_sid(',
    '    if ((job->kind == KIND_USER || job->kind == KIND_COMPUTER || job->kind == KIND_SERVICE || 1)\n        && authz.from_sid('],
  ['an entry of the database\'s list for what is made inside counts',
    '        if ((flags & 0x08) || !rights) continue;',
    '        if (!rights) continue; (void) flags;'],
  ['the database\'s owner may not change it',
    '    if (trusted_account(account) || (owner && same_sid(account, owner))) return 1;',
    '    if (trusted_account(account)) return 1; (void) owner;'],
  ['Authz\'s answer is not read',
    '        return (granted & MAY_CHANGE) != 0;',
    '        return 1;'],
  ['an account Windows cannot build a context for may change the database',
    '        || (context && !refusal_unmodelled(security, account, kind) && authz_lets(security, context));',
    '        || !context || (!refusal_unmodelled(security, account, kind) && authz_lets(security, context));'],
  ['LOCAL SERVICE and NETWORK SERVICE are taken as any other SID',
    '    if (same_sid(account, sid_local_service) || same_sid(account, sid_network_service)) return KIND_SERVICE;',
    '    if (0) return KIND_SERVICE;\n    (void) sid_local_service; (void) sid_network_service;'],
  ['NETWORK SERVICE is taken as any other SID',
    '    if (same_sid(account, sid_local_service) || same_sid(account, sid_network_service)) return KIND_SERVICE;',
    '    if (same_sid(account, sid_local_service)) return KIND_SERVICE;\n    (void) sid_network_service;'],
  ['a service account is not taken as in LOCAL',
    '    sid_everyone, sid_authenticated, sid_service, sid_local, sid_console_logon, sid_this_organization\n};',
    '    sid_everyone, sid_authenticated, sid_service, sid_console_logon, sid_this_organization\n};'],
  ['a service account is taken as in a way of signing in its sessions do not carry',
    '        for (int at = 0; at < SERVICE_CARRIES; at++) if (same_sid(sid, service_carries[at])) return 1;\n        return 0;',
    '        for (int at = 0; at < SERVICE_CARRIES; at++) if (same_sid(sid, service_carries[at])) return 1;\n        return same_sid(sid, sid_interactive);'],
  ['a service account is taken as in Users',
    '        if (remote) return 0;\n        for (int at = 0; at < SERVICE_CARRIES;',
    '        if (remote) return 0;\n        { static const unsigned char users[] = { 1, 2, 0, 0, 0, 0, 0, 5, 32, 0, 0, 0, 33, 2, 0, 0 }; if (same_sid(sid, users)) return 1; }\n        for (int at = 0; at < SERVICE_CARRIES;'],
  ['a service account carries its groups on a remote volume',
    '        if (remote) return 0;\n        for (int at = 0; at < SERVICE_CARRIES;',
    '        if (remote && 0) return 0;\n        for (int at = 0; at < SERVICE_CARRIES;'],
  ['a service account is asked of Authz on a remote volume',
    '    if (kind != KIND_LOOK_UP && (kind != KIND_SERVICE || remote)) return carried_lets(security, account, kind, remote);',
    '    if (kind != KIND_LOOK_UP && kind != KIND_SERVICE) return carried_lets(security, account, kind, remote);'],
  ['a service account is not asked of Authz',
    '    if (kind != KIND_LOOK_UP && (kind != KIND_SERVICE || remote)) return carried_lets(security, account, kind, remote);',
    '    if (kind != KIND_LOOK_UP) return carried_lets(security, account, kind, remote);'],
  ['a refusal of a SID a service account does not carry is left to Authz',
    '    if (account_kind == KIND_SERVICE) return carried(sid, account, account_kind, 0);',
    '    if (account_kind == KIND_SERVICE && 0) return carried(sid, account, account_kind, 0);'],
  ['a service account is looked up as Windows names it',
    '    if (job->kind == KIND_SERVICE) job->known = 1;\n    else job->kind = looked_up_kind(job->sid, &job->known);',
    '    job->kind = looked_up_kind(job->sid, &job->known);'],
  ['a context is built without the groups of a logon',
    '    for (int kind = 0; kind < (job->remote ? REMOTE_LOGON_KINDS : LOGON_KINDS); kind++) {\n        if (!carried(logon_kinds[kind], job->sid, job->kind, job->remote)) continue;',
    '    for (int kind = LOGON_KINDS; kind < (job->remote ? REMOTE_LOGON_KINDS : LOGON_KINDS); kind++) {\n        if (!carried(logon_kinds[kind], job->sid, job->kind, job->remote)) continue;'],
  ['an entry for what is made inside counts',
    '        if (!(flags & 0x08) && (little32(bytes + at + 4) & rights) && sid_length(sid, size - 8)) {',
    '        if (!(flags & 0x00) && (little32(bytes + at + 4) & rights) && sid_length(sid, size - 8)) {'],
  ['owners are compared on no volume',
    '    if (!GetVolumeInformationByHandleW(handle, 0, 0, 0, 0, &volume, 0, 0) || (volume & FILE_PERSISTENT_ACLS)) {',
    '    if (0 && GetVolumeInformationByHandleW(handle, 0, 0, 0, 0, &volume, 0, 0)) {'],
  // Not a defect here: comparing owners on a volume without lists (FAT32, exFAT), where every file
  // and the root show the owner Everyone and no list, admits every file, so no volume without lists
  // gives a decision that differs (measured as SYSTEM and as a standard user).
  ['a second name is used where others can add files',
    '    if (standard.NumberOfLinks > 1 && others_add_files(name)) return REFUSED_SECOND_NAME;',
    '    if (standard.NumberOfLinks > 2 && others_add_files(name)) return REFUSED_SECOND_NAME;'],
  ['a folder\'s list does not count for who can add files',
    '        others = !owner || !trusted_account(owner) || list_has(&security, LIST_LETS, ADDS_A_FILE, owner);',
    '        others = !owner || !trusted_account(owner); (void) list_has;'],
  ['the log index is not checked',
    '    } else if (reason == 0 && known) {',
    '    } else if (0) {'],
  ['a database open through the VFS is not noted',
    '        if ((rc = note_database(name, file, holds, held, writable)) != SQLITE_OK) {',
    '        (void) note_database; (void) writable; rc = SQLITE_OK; if (0) {'],
  ['an open says another volume',
    '        serial = (unsigned) info.dwVolumeSerialNumber;',
    '        serial = 0;'],
  ['a folder on another volume is found',
    '    ok = GetFileInformationByHandle(folder, &about) && about.dwVolumeSerialNumber == serial',
    '    ok = GetFileInformationByHandle(folder, &about) && (about.dwVolumeSerialNumber == serial || 1)'],
  ['a file is found as a folder',
    '        && (about.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0;',
    '        ;'],
  ['a folder found keeps its prefix',
    '        shown = found + 4;\n',
    ''],
  ['a folder found is held',
    '    CloseHandle(folder);\n    if (!found || written == 0 || written >= length) {',
    '    if (!found || written == 0 || written >= length) {'],
  ['a database opened by a path that is not its own is used',
    '        if (path_refusal(handle_of(file), name)) {',
    '        if (0 && path_refusal(handle_of(file), name)) {'],
  ['a file made for SQLite beside a database follows a link at its name',
    '            with, CREATE_NEW, FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT, 0);',
    '            with, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, 0);'],
  ['a file made beside a database follows a link at its name',
    '            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, with, CREATE_NEW,\n            FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT, 0);',
    '            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, with, CREATE_NEW,\n            FILE_ATTRIBUTE_NORMAL, 0);'],
  ['the file under a name made beside a database is not compared with the one made',
    '        if (tried != INVALID_HANDLE_VALUE && !same_open_file(made, tried)) {',
    '        if (0 && tried != INVALID_HANDLE_VALUE && !same_open_file(made, tried)) {'],
  ['the VFS is not made the default',
    'if (sqlite3_vfs_register(&beside_vfs, 1) != SQLITE_OK) {',
    'if (sqlite3_vfs_register(&beside_vfs, 0) != SQLITE_OK) {'],
  ["a database's list that lets every signed-in account write it does not count",
    'if (sid_length(sid, size - 8) && carried(sid, account, kind, remote) && !by_a_right(sid, kind)) granted |= rights & ~refused;',
    'if (0) granted |= rights & ~refused;'],
  ['a second name is refused in every folder',
    'others = !owner || !trusted_account(owner) || list_has(&security, LIST_LETS, ADDS_A_FILE, owner);',
    'others = 1; (void) owner; (void) list_has;'],
  ['a link at the name of a file beside a database is not named',
    'if (on_a_link(at)) refusal = REFUSED_LINK;',
    'if (0) refusal = REFUSED_LINK;'],
  ["SQLite's CreateFileW is not replaced",
    'base->xSetSystemCall(base, "CreateFileW", (sqlite3_syscall_ptr) beside_create_file);',
    '(void) beside_create_file;'],
  ['a folder on the way to a database on a remote volume is not held',
    "            if (path[at] != L'\\\\') continue;\n            /* The root keeps its backslash",
    "            if (path[at] != L'\\\\' || at == last) continue;\n            /* The root keeps its backslash"],
  ['a folder held for a database on a remote volume shares its removal',
    'rights[at], FILE_SHARE_READ | FILE_SHARE_WRITE, 0, OPEN_EXISTING,',
    'rights[at], FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, 0, OPEN_EXISTING,'],
  ['the folders of a database on a remote volume are let go once it is open',
    '        if (missed) note_folders_unheld(name);\n',
    '        if (missed) note_folders_unheld(name);\n        let_holds_go(holds, held);\n        holds = 0;\n        held = 0;\n'],
  ['the folders of a database on a remote volume are kept once it is closed',
    '        let_holds_go(holds, held);\n        return rc;',
    '        (void) holds;\n        (void) held;\n        return rc;'],
  ['the folders of a database still open are let go when its entry is taken for another',
    '        if (!beside_databases[slot].held && !database_still_open(&beside_databases[slot])) entry = &beside_databases[slot];',
    '        if (!database_still_open(&beside_databases[slot])) { entry = &beside_databases[slot]; let_holds_go(entry->holds, entry->held); entry->holds = 0; entry->held = 0; }'],
  ['the folders held for a save are let go at once',
    '    save_holds = holds;\n    save_held = held;',
    '    let_holds_go(holds, held);\n    save_holds = 0;\n    save_held = 0;'],
  ['the folders held for a save are kept when asked to let go',
    '    let_holds_go(kept, count);',
    '    (void) kept;'],
  ['a journal holding what SQLite would recover is replaced',
    '        return !read_at(handle, 0, header, 1) || header[0] != 0;',
    '        return 0;'],
  ['a log with frames SQLite would replay is replaced',
    '        valid = sums[0] == big32(frame + 16) && sums[1] == big32(frame + 20);',
    '        valid = 0;'],
  ['a file at the name is replaced after the name changed to another file',
    '    if (at != INVALID_HANDLE_VALUE && read_file_index(at, &its_serial, &its_index) && its_serial == serial && its_index == index) {',
    '    if (at != INVALID_HANDLE_VALUE && read_file_index(at, &its_serial, &its_index) && (its_serial == serial || its_index == index || 1)) {'],
  ['a file replaced beside a database is not said',
    '                note_replaced(name, owner);\n                replaced = 1;',
    '                if (0) note_replaced(name, owner);\n                replaced = 1;'],
  ['a journal a copy recovers from is not read for a record',
    '    if (!reason && recovering && recovery_refused(handle_of(file), copy_database)) {',
    '    if (!reason && recovering && 0 && recovery_refused(handle_of(file), copy_database)) {'],
  ['a journal a copy recovers from is not judged where its first byte is 0',
    '    if (!GetFileSizeEx(handle, &size) || size.QuadPart <= 16) return 0;\n    if (!read_at(handle, (sqlite3_uint64) size.QuadPart - 16, tail, 16)) return 0;',
    '    if (!GetFileSizeEx(handle, &size) || size.QuadPart <= 16) return 0;\n    if (!read_at(handle, 0, tail, 1) || tail[0] == 0) return 0;\n    if (!read_at(handle, (sqlite3_uint64) size.QuadPart - 16, tail, 16)) return 0;'],
  ['a way of signing in that takes a right lets a user change a database',
    ' && !by_a_right(sid, kind)) granted |= rights & ~refused;',
    ') granted |= rights & ~refused;'],
  ['Authz is told a user signs in each way that takes a right',
    'by_a_right(logon_kinds[kind], job->kind) ? SE_GROUP_USE_FOR_DENY_ONLY : SE_GROUP_ENABLED',
    'SE_GROUP_ENABLED'],
  ['Authz is not told of the ways of signing in that take a right',
    'if (!carried(logon_kinds[kind], job->sid, job->kind, job->remote)) continue;',
    'if (!carried(logon_kinds[kind], job->sid, job->kind, job->remote) || by_a_right(logon_kinds[kind], job->kind)) continue;'],
  ['a name in another folder is looked up',
    '    if (known == 2 || (known == 1',
    '    if (known != 1 || (known == 1'],
  ['a name in a folder whose path is as long as the database\'s is looked up',
    ' && sqlite3_strnicmp(plain, its, folder - 1) == 0) known = 1;',
    ') known = 1;'],
  ['a name in the database\'s folder in another case is not looked up',
    'sqlite3_strnicmp(plain, its, folder - 1) == 0',
    'strncmp(plain, its, (size_t) folder - 1) == 0'],
  ['a link at a super-journal\'s name is looked up',
    '(known == 1 && !name_is_link(name))',
    'known == 1'],
  ['a super-journal made a link after it was looked up is followed',
    '    if (TlsGetValue(opened_as_itself)) how |= FILE_FLAG_OPEN_REPARSE_POINT;\n',
    ''],
  ['a journal a copy recovers from is shared with writers',
    '    if (recovering) share &= ~(DWORD) FILE_SHARE_WRITE;\n',
    ''],
  ['a journal another process has open to write is not said refused',
    '        else if (recovering && recovery_error == ERROR_SHARING_VIOLATION) note_refusal(REFUSED_NOT_RECOVERED, name, 0);',
    '        else if (recovering && 0) note_refusal(REFUSED_NOT_RECOVERED, name, 0);'],
  ['a super-journal missing from the database\'s folder is refused too',
    '            found = 1;\n            break;',
    '            found = 0;\n            break;'],
  ['the case of a super-journal\'s name decides',
    "    if (length < 12 || name[length - 12] != '-' || (name[length - 11] | 0x20) != 'm' || (name[length - 10] | 0x20) != 'j'",
    "    if (length < 12 || name[length - 12] != '-' || name[length - 11] != 'm' || name[length - 10] != 'j'"],
];

/*
 * Defects of copy-driver-timeouts.exe, the copy driver built with the first
 * wait for an account's context at 0 and contexts kept for 0 ms, whose
 * timeout_checks they must fail.
 */
const windowsTimeoutMutations = [
  ['an account that got no answer in time is not asked about again',
    '            if ((authz_cache[slot].state == 1 || authz_cache[slot].state == 3)',
    '            if ((authz_cache[slot].state == 1)']
];

/**
 * Compile query-plan.c (or a mutated copy) as the native library is, without
 * SQLITE_CORE, with the copy driver, which holds the amalgamation itself.
 */
async function buildCopyDriver(options, amalgamation, helperSource, tag) {
  const driverObject = path.join(work, 'copy-driver.o');
  // With SQLite's mutexes, as the native runtime has them: the library takes its
  // own lock where SQLite holds one, and the same thread can come back to it.
  await once(driverObject, () => runChecked(options.cc, [...sanitize, '-DSQLITE_THREADSAFE=1', '-w', '-I', amalgamation, '-c', copyDriver, '-o', driverObject]));
  const helperObject = path.join(work, `query-plan-copy-${tag}.o`);
  await runChecked(options.cc, [...sanitize, '-Wall', '-Wextra', '-Werror', '-I', amalgamation, '-c', helperSource, '-o', helperObject]);
  const binary = path.join(work, `copy-driver-${tag}`);
  await runChecked(options.cc, [...sanitize, helperObject, driverObject, '-o', binary, '-lm', '-lpthread']);
  return binary;
}

/**
 * Cross-build the copy driver for x86_64 Windows, as it is (copy-driver.exe)
 * and with each defect of windowsCopyMutations (copy-driver-mutation-N.exe),
 * into options.windowsCopyDriver, with mutations.txt naming each defect.
 */
function buildWindowsCopyDrivers(options, amalgamation) {
  const zig = options.zig ?? process.env.ZIG ?? 'zig';
  const out = path.resolve(options.windowsCopyDriver);
  fs.mkdirSync(out, { recursive: true });
  const target = ['cc', '-target', 'x86_64-windows-gnu', '-O1'];
  const driverObject = path.join(work, 'copy-driver-windows.o');
  run(zig, [...target, '-DSQLITE_THREADSAFE=0', '-w', '-I', amalgamation, '-c', copyDriver, '-o', driverObject]);
  const build = (helperSource, name) => {
    const helperObject = path.join(work, `query-plan-${name}-windows.o`);
    run(zig, [...target, '-Wall', '-Wextra', '-Werror', '-I', amalgamation, '-c', helperSource, '-o', helperObject]);
    run(zig, [...target, helperObject, driverObject, '-o', path.join(out, `${name}.exe`), '-ladvapi32']);
  };
  build(helper, 'copy-driver');
  const source = fs.readFileSync(helper, 'utf8');
  const lines = [];
  for (const [index, [label, from, to]] of windowsCopyMutations.entries()) {
    if (source.split(from).length !== 2) {
      throw new Error(`Mutation "${label}" no longer matches query-plan.c exactly once; update it with the code it guards`);
    }
    const mutated = path.join(work, `windows-copy-mutation-${index}.c`);
    fs.writeFileSync(mutated, source.replace(from, () => to));
    build(mutated, `copy-driver-mutation-${index}`);
    lines.push(`copy-driver-mutation-${index}.exe\t${label}`);
  }
  // With the first wait for an account's context at 0 and contexts kept 0 ms (timeout_checks).
  const timeoutsObject = path.join(work, 'copy-driver-timeouts-windows.o');
  run(zig, [...target, '-DSQLITE_THREADSAFE=0', '-DCOPY_DRIVER_TIMEOUTS', '-w', '-I', amalgamation, '-c', copyDriver, '-o', timeoutsObject]);
  const firstWait = path.join(work, 'authz-first-wait.h');
  fs.writeFileSync(firstWait, 'static unsigned authz_waits;\n');
  const buildTimeouts = (helperSource, name) => {
    const helperObject = path.join(work, `query-plan-${name}-windows.o`);
    run(zig, [...target, '-Wall', '-Wextra', '-Werror', '-include', firstWait, '-DAUTHZ_WAIT_MS=(authz_waits++ ? 1000u : 0u)',
      '-DAUTHZ_KEPT_MS=0ull', '-I', amalgamation, '-c', helperSource, '-o', helperObject]);
    run(zig, [...target, helperObject, timeoutsObject, '-o', path.join(out, `${name}.exe`), '-ladvapi32']);
  };
  buildTimeouts(helper, 'copy-driver-timeouts');
  for (const [index, [label, from, to]] of windowsTimeoutMutations.entries()) {
    if (source.split(from).length !== 2) {
      throw new Error(`Mutation "${label}" no longer matches query-plan.c exactly once; update it with the code it guards`);
    }
    const mutated = path.join(work, `windows-timeout-mutation-${index}.c`);
    fs.writeFileSync(mutated, source.replace(from, () => to));
    buildTimeouts(mutated, `copy-driver-timeouts-mutation-${index}`);
    lines.push(`copy-driver-timeouts-mutation-${index}.exe\t${label}`);
  }
  fs.writeFileSync(path.join(out, 'mutations.txt'), `${lines.join('\n')}\n`);
  for (const name of fs.readdirSync(out)) if (/\.(lib|pdb)$/.test(name)) fs.rmSync(path.join(out, name));
  console.log(`Built the Windows copy driver and ${windowsCopyMutations.length} defects, and its timeouts build and ${windowsTimeoutMutations.length} defect, into ${out}.`);
}

function runCopyDriver(binary, tag) {
  const directory = path.join(work, `copy-${tag}`);
  fs.mkdirSync(directory, { recursive: true });
  return runAsync(binary, [directory], 120_000);
}

/**
 * Builds query-plan.c for Windows with the runtime builder's own command, so
 * the code under _WIN32 is compiled with warnings as errors. Returns false
 * where no Zig can be started; a Zig named by --zig must start.
 */
function compileForWindows(options, amalgamation) {
  const zig = options.zig ?? process.env.ZIG ?? 'zig';
  const probe = spawnSync(zig, ['version'], { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });
  if (probe.error || probe.status !== 0) {
    if (options.zig) throw new Error(`${zig} could not start: ${probe.error?.message ?? probe.stderr}`);
    return false;
  }
  const directory = path.join(work, 'windows');
  fs.mkdirSync(directory, { recursive: true });
  run(zig, ['cc', '-target', 'x86_64-windows-gnu', '-shared', '-fPIC', '-Oz', '-Wall', '-Wextra', '-Werror',
    '-I', amalgamation, helper, '-o', path.join(directory, 'query-plan.dll')]);
  return true;
}

/** Compile `source` (a patched amalgamation) with the driver and return the binary. */
async function buildMathDriver(options, amalgamation, source, tag, extraFlags = []) {
  const directory = path.join(work, `math-${tag}`);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'sqlite3.c'), source);
  const sqliteObject = path.join(directory, 'sqlite3.o');
  await runChecked(options.cc, [...sanitize, ...mathSqliteFlags, ...extraFlags, '-w', '-I', amalgamation, '-c', path.join(directory, 'sqlite3.c'), '-o', sqliteObject]);
  const driverObject = path.join(work, 'math-driver.o');
  await once(driverObject, () => runChecked(options.cc, [...sanitize, '-Wall', '-Wextra', '-Werror', '-I', amalgamation, '-c', mathDriver, '-o', driverObject]));
  const binary = path.join(directory, 'math-driver');
  await runChecked(options.cc, [...sanitize, sqliteObject, driverObject, '-o', binary, '-lm']);
  return binary;
}

async function fetchAmalgamation() {
  const pin = pinnedAmalgamation();
  const zip = path.join(work, `${pin.name}.zip`);
  const matches = () => fs.existsSync(zip)
    && createHash('sha3-256').update(fs.readFileSync(zip)).digest('hex') === pin.sha3;
  if (!matches()) {
    const response = await fetch(pin.url);
    if (!response.ok) throw new Error(`Download of ${pin.url} failed: ${response.status}`);
    fs.writeFileSync(zip, Buffer.from(await response.arrayBuffer()));
    if (!matches()) {
      fs.rmSync(zip, { force: true });
      throw new Error(`${pin.url} does not have the pinned sha3-256 ${pin.sha3}`);
    }
  }
  const extracted = path.join(work, 'amalgamation');
  fs.rmSync(extracted, { recursive: true, force: true });
  fs.mkdirSync(extracted, { recursive: true });
  run('unzip', ['-q', zip, '-d', extracted]);
  return path.join(extracted, pin.name);
}

async function buildVariant(options, amalgamation, name, helperSource, tag = name) {
  const { flags } = variants[name];
  const sqliteObject = path.join(work, `sqlite3-${name}.o`);
  await once(sqliteObject, () => runChecked(options.cc, [...sanitize, ...sqliteFlags, ...flags, '-w', '-I', amalgamation, '-c', path.join(amalgamation, 'sqlite3.c'), '-o', sqliteObject]));
  const driverObject = path.join(work, `driver-${name}.o`);
  await once(driverObject, () => runChecked(options.cc, [...sanitize, '-Wall', '-Wextra', '-Werror', '-I', amalgamation, '-c', driver, '-o', driverObject]));
  const helperObject = path.join(work, `query-plan-${tag}.o`);
  await runChecked(options.cc, [...sanitize, '-DSQLITE_CORE', '-Wall', '-Wextra', '-Werror', '-I', amalgamation, '-c', helperSource, '-o', helperObject]);
  const binary = path.join(work, `fuzz-${tag}`);
  await runChecked(options.cc, [...sanitize, sqliteObject, helperObject, driverObject, '-o', binary, '-lm']);
  return binary;
}

/** Removes a folder; on macOS a list a copy-driver case left on a file in it is taken off first. */
function removeTree(directory) {
  if (process.platform === 'darwin' && fs.existsSync(directory)) spawnSync('/bin/chmod', ['-R', '-N', directory], { stdio: 'ignore' });
  fs.rmSync(directory, { recursive: true, force: true });
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  removeTree(work);
  fs.mkdirSync(work, { recursive: true });
  const amalgamation = await fetchAmalgamation();

  if (options.windowsCopyDriver) {
    buildWindowsCopyDrivers(options, amalgamation);
    return;
  }

  if (options.mutations) {
    const source = fs.readFileSync(helper, 'utf8');
    const patched = patchSqliteMath(fs.readFileSync(path.join(amalgamation, 'sqlite3.c'), 'utf8'));
    const fuzzArguments = [String(options.seed ?? 1), String(options.databases ?? 12), String(options.statements ?? 600)];
    const runGrid = async (file, tag) => runAsync(await buildVariant(options, amalgamation, 'release', file, tag), fuzzArguments);
    const runMath = async (text, tag) => runAsync(await buildMathDriver(options, amalgamation, text, tag), []);
    const runCopy = async (file, tag) => runCopyDriver(await buildCopyDriver(options, amalgamation, file, tag), tag);
    // What each defect made is removed once it has run, so a run of them all needs no more room than a few.
    const discard = (...names) => { for (const name of names) removeTree(path.join(work, name)); };
    const defects = [
      ...mutations.map(([label, from, to], index) => ({
        label, kind: 'grid', matches: source.split(from).length === 2,
        run: async () => {
          const mutated = path.join(work, `mutation-${index}.c`);
          fs.writeFileSync(mutated, source.replace(from, () => to));
          try { return await runGrid(mutated, `mutation-${index}`); }
          finally { discard(`mutation-${index}.c`, `query-plan-mutation-${index}.o`, `fuzz-mutation-${index}`); }
        }
      })),
      ...mathMutations.map(([label, from, to], index) => ({
        label, kind: 'math', matches: patched.split(from).length === 2,
        run: async () => {
          try { return await runMath(patched.replace(from, () => to), `mutation-${index}`); }
          finally { discard(`math-mutation-${index}`); }
        }
      })),
      ...copyMutations.map(([label, from, to], index) => ({
        label, kind: 'copy', matches: source.split(from).length === 2,
        run: async () => {
          const mutated = path.join(work, `copy-mutation-${index}.c`);
          fs.writeFileSync(mutated, source.replace(from, () => to));
          try { return await runCopy(mutated, `mutation-${index}`); }
          finally { discard(`copy-mutation-${index}.c`, `query-plan-copy-mutation-${index}.o`, `copy-driver-mutation-${index}`, `copy-mutation-${index}`); }
        }
      })),
    ];
    for (const defect of defects) {
      if (!defect.matches) {
        throw new Error(defect.kind === 'math'
          ? `Mutation "${defect.label}" no longer matches the patched amalgamation exactly once; update it with the patch it guards`
          : `Mutation "${defect.label}" no longer matches query-plan.c exactly once; update it with the code it guards`);
      }
    }
    // --shard K/N takes every Nth defect from the Kth, so CI can spread them over jobs.
    const [shard, shards] = options.shard ?? [1, 1];
    const mine = defects.filter((_, position) => position % shards === shard - 1);
    // A defect counts as caught when its run fails, so each driver must first pass here with
    // none injected: one that already fails on this machine would count every defect as caught.
    // These runs go first and beside the defects, under the same load.
    const controls = { grid: () => runGrid(helper, 'control'), math: () => runMath(patched, 'control'), copy: () => runCopy(helper, 'control') };
    const tasks = [
      ...[...new Set(mine.map(defect => defect.kind))].map(kind => ({ control: kind, run: controls[kind] })),
      // Each math defect builds all of SQLite: they start first, so that none is left running alone at the end.
      ...mine.filter(defect => defect.kind === 'math'),
      ...mine.filter(defect => defect.kind !== 'math'),
    ];
    let failedControl;
    let failure;
    let missed = 0;
    let next = 0;
    const worker = async () => {
      while (next < tasks.length && !failedControl && !failure) {
        const task = tasks[next++];
        try {
          const result = await task.run();
          const failed = result.code !== 0 || result.signal !== null;
          if (task.control) {
            if (failed) failedControl ??= { kind: task.control, output: result.output };
            else console.log(`The ${task.control} driver passes with no defect injected.`);
            continue;
          }
          if (!failed) missed++;
          // A run the time limit ended (runAsync) is caught by that alone: said, so that it can be read.
          const unended = failed && /\nended after \d+ s\n/.test(result.output ?? '');
          console.log(`${failed ? (unended ? 'caught (it did not end in time)' : 'caught') : 'MISSED'}: ${task.label}`);
        } catch (error) {
          failure ??= error;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(options.jobs ?? availableParallelism(), tasks.length) }, worker));
    if (failedControl) {
      throw new Error(`The ${failedControl.kind} driver fails here with no defect injected, so no defect can count as caught:\n${failedControl.output.slice(-4000)}`);
    }
    if (failure) throw failure;
    if (missed > 0) throw new Error(`${missed} injected defect(s) passed the sanitizer lane`);
    console.log(`All ${mine.length} injected defects${shards > 1 ? ` of shard ${shard}/${shards}` : ''} were caught.`);
    return;
  }

  // The math schema and copy drivers build and run beside the fuzz runs.
  const patched = patchSqliteMath(fs.readFileSync(path.join(amalgamation, 'sqlite3.c'), 'utf8'));
  const mathRuns = [['release', []], ['debug', ['-DSQLITE_DEBUG', '-DSQLITE_ENABLE_API_ARMOR']]].map(([tag, extraFlags]) =>
    buildMathDriver(options, amalgamation, patched, tag, extraFlags).then(binary => runAsync(binary, []))
      .then(result => ({ tag, result }), error => ({ tag, error })));
  const copyRun = buildCopyDriver(options, amalgamation, helper, 'release').then(binary => runCopyDriver(binary, 'release'))
    .then(result => ({ result }), error => ({ error }));
  const runs = [];
  for (const [name, variant] of Object.entries(variants)) {
    const binary = await buildVariant(options, amalgamation, name, helper);
    for (let index = 0; index < variant.seeds; index++) {
      const seed = (options.seed ?? 1) + index * 1000 + name.length;
      runs.push(runAsync(binary, [String(seed), String(options.databases ?? variant.databases), String(options.statements ?? variant.statements)])
        .then(result => ({ name, seed, ...result })));
    }
  }
  let failed = 0;
  for (const result of await Promise.all(runs)) {
    const summary = result.output.trim().split('\n').pop() ?? '';
    // The driver exits non-zero on any failed check; this also requires that it
    // reached its summary and that at least half its statements were distinct,
    // so a generator that starts repeating itself cannot pass as coverage.
    const counts = /(\d+) statements \((\d+) distinct inputs\)/.exec(summary);
    const ok = result.code === 0 && result.signal === null && counts !== null
      && Number(counts[2]) * 2 >= Number(counts[1]);
    if (!ok) {
      failed++;
      console.error(`--- ${result.name} seed ${result.seed}: exit ${result.code ?? result.signal}\n${result.output.slice(-6000)}`);
    } else {
      console.log(`${result.name}: ${summary}`);
    }
  }
  // The amalgamation as the WebAssembly build patches it, without and with
  // SQLite's own assertions.
  for (const { tag, result, error } of await Promise.all(mathRuns)) {
    if (error) {
      failed++;
      console.error(`--- math schema ${tag}: ${error instanceof Error ? error.message : error}`);
    } else if (result.code !== 0 || result.signal !== null || !/math schema checks passed/.test(result.output)) {
      failed++;
      console.error(`--- math schema ${tag}: exit ${result.code ?? result.signal}\n${result.output.slice(-6000)}`);
    } else {
      console.log(`math schema ${tag}: ${result.output.trim().split('\n').pop()}`);
    }
  }
  const { result: copied, error: copyError } = await copyRun;
  if (copyError) {
    failed++;
    console.error(`--- copy: ${copyError instanceof Error ? copyError.message : copyError}`);
  } else if (copied.code !== 0 || copied.signal !== null || !/copy checks passed/.test(copied.output)) {
    failed++;
    console.error(`--- copy: exit ${copied.code ?? copied.signal}\n${copied.output.slice(-6000)}`);
  } else {
    console.log(`copy: ${copied.output.trim().split('\n').pop()}`);
  }
  try {
    console.log(compileForWindows(options, amalgamation)
      ? 'windows: the library builds for x86_64-windows-gnu with warnings as errors'
      : 'windows: not built, no Zig (pass --zig PATH or set ZIG)');
  } catch (error) {
    failed++;
    console.error(`--- windows: ${error instanceof Error ? error.message : error}`);
  }
  if (failed > 0) throw new Error(`${failed} sanitizer run(s) failed`);
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
