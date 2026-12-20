/**
 * SQLite's exclusive lock for a save, taken in a process of the bundled
 * runtime (`natives/write-lock.js`) instead of with the editor's own SQLite.
 * The runtime's SQLite is the one this extension is built and tested with,
 * whichever editor runs it, so what its first read does with a rollback
 * journal beside the file (it recovers a hot one) does not depend on the
 * editor's version. The runtime library also says which file the
 * connection's handle is on, and the lock is taken only on the file the save
 * resolved, before anything is read from it.
 */
import * as path from 'path';
import { buildSpawnEnv, nativeOpenedFileIs } from './nativeRuntime';
import { accountHasOwnGroup, privateGroupsForRuntime } from './folderAccess';

/**
 * The bundled runtime's binary, set at activation on desktop. Null: the lock
 * is taken with this process's own SQLite, as where no runtime is bundled.
 * `answerWaitMs`: how long the runtime has to give each answer, its start
 * included (a binary's first start can take a second).
 * `retryAfterMs`: how long after the system refused to make the runtime's
 * process (too many open files or processes, for one) it is tried again.
 * `startsInBackground`: whether this thread starts the runtime in the
 * background (`startInBackground`); a worker thread does not, the extension
 * host does it for it. `log`: where what a start in the background found
 * is said, once. `quietMs`: how long a copy may go without changing the
 * database, its journal or its log before the runtime is ended, as a copy in
 * a save's child is (`saveChild.quietMs`).
 */
export const runtimeWriteLock: {
  binary: string | null;
  answerWaitMs: number;
  retryAfterMs: number;
  startsInBackground: boolean;
  quietMs: number;
  log?: (message: string) => void;
} = { binary: null, answerWaitMs: 20_000, retryAfterMs: 60_000, startsInBackground: true, quietMs: 60_000 };

/**
 * What a save made in a worker thread needs to know of the runtime, as the
 * extension host knows it (`runtimeKnowledge`), and what such a save learned
 * (`learnRuntime`).
 */
export interface RuntimeKnowledge {
  binary: string;
  answerWaitMs: number;
  everStarted: boolean;
  cannotStart: boolean;
  /** With `cannotStart`: when it is tried again (`Date.now()` time); none, never. */
  retryAfter?: number;
  silent: boolean;
  /** The lock's script said it started and then did not see a lock through (`Known`). */
  lockFails?: boolean;
  /** The access lists' script said it started and then gave no answer in time. */
  listsFail?: boolean;
  /** The folders' hold script failed after it started, or its library has no hold (`remoteFolders`). */
  holdsFail?: boolean;
}

const CANNOT_START_MESSAGE = 'The bundled runtime could not be started; saves take SQLite\'s lock and make their copies outside it.';
const NOT_STARTED_FOR_NOW_MESSAGE = 'The bundled runtime could not be started for now; saves take SQLite\'s lock outside it until it can.';
const LATE_MESSAGE = 'The bundled runtime did not start in time; saves take SQLite\'s lock outside it until it does.';
const FAILS_MESSAGE = 'The bundled runtime started and then did not answer its save in time; saves take SQLite\'s lock outside it until it does.';

/**
 * Codes with which the system refuses to make a process for a while only:
 * too many processes or open files, no memory, a binary being written, or a
 * refusal that can be lifted. Any other refusal, and a process that ends
 * without a word, mean the runtime cannot start in this session.
 */
const REFUSED_FOR_NOW = new Set(['EAGAIN', 'EMFILE', 'ENFILE', 'ENOMEM', 'EPERM', 'EBUSY', 'ETXTBSY', 'EINTR']);
const refusedForNow = (error: unknown): boolean =>
  typeof (error as { code?: unknown } | undefined)?.code === 'string' && REFUSED_FOR_NOW.has((error as { code: string }).code);

export const LOCK_REFUSED_MESSAGE = 'Cannot acquire the exclusive SQLite lock required for an atomic database save; '
  + 'close other connections and retry.';

/** A lock as a save holds it, whose release ends once the runtime has let the file go. */
export interface RuntimeWriteLock {
  releaseBeforeRename: boolean;
  /** Resolves once the runtime has answered that it still holds the lock; refused otherwise. */
  confirm(): Promise<void>;
  /** POSIX, in one step: false once the runtime has ended; undefined where that cannot be told here. */
  stillHeld?(): boolean | undefined;
  /** What the process holding the lock last said lies beside the database in the folder it holds (`besideFrom`). */
  beside?(): Beside | null | undefined;
  release(): Promise<void>;
}

/**
 * What the process that holds a save's lock found beside the database in the
 * folder it holds, by bare name (natives/write-lock.js and src/saveChild.ts,
 * `besideHere`): the size of the log, and whether the journal is a regular
 * file whose first byte is 0 or that is empty ("clear"), one whose first
 * byte is not ("hot"), or not a regular file ("other").
 */
export interface Beside {
  wal: 'none' | 'unknown' | number;
  journal: 'none' | 'other' | 'unknown' | 'clear' | 'hot';
}

const JOURNAL_STATES = new Set(['none', 'other', 'unknown', 'clear', 'hot']);

/**
 * An answer's `beside`: null where the process holds no folder (Windows),
 * undefined where it is missing or not of that shape. Undefined is never
 * taken for nothing beside: the save then looks by name only.
 */
export function besideFrom(answer: { beside?: unknown } | undefined): Beside | null | undefined {
  const beside = answer?.beside;
  if (beside === null) return null;
  if (typeof beside !== 'object' || beside === undefined) return undefined;
  const { wal, journal } = beside as { wal?: unknown; journal?: unknown };
  const walRead = wal === 'none' || wal === 'unknown' || (typeof wal === 'number' && Number.isSafeInteger(wal) && wal >= 0);
  return walRead && typeof journal === 'string' && JOURNAL_STATES.has(journal) ? { wal, journal } as Beside : undefined;
}

/** Whether the output channel has said that a lock's process gave no `beside`, which it says once. */
export const besideNotSaid = { said: false };

export function noteBesideNotSaid(): void {
  if (besideNotSaid.said) return;
  besideNotSaid.said = true;
  runtimeWriteLock.log?.('The process that held a save\'s lock did not say what lies beside the database in its folder; the save looked there by name only.');
}

/** The files beside the database at its folder held are not the ones the save judged by their path (`besideChanged`). */
export const besideChanged = (databasePath: string): Error => Object.assign(
  new Error(`The folder of '${databasePath}' changed during the save; save again. The file was not changed.`),
  { momentary: true }
);

type Answer = {
  started?: boolean; opened?: string | null; recorded?: boolean; locked?: boolean; held?: boolean; released?: boolean;
  copied?: boolean; folderList?: boolean; error?: string; errno?: number | null; changed?: boolean; sidecar?: boolean;
  /** What a file SQLite made beside the database during a copy has instead of the database's group, or of nothing its folder hands down (macOS, Linux). */
  besideRights?: unknown;
  judges?: boolean; beside?: unknown; besideChanged?: boolean;
  /** Files beside the database the runtime replaced, one line each (`replacedBesideLine`). */
  replaced?: unknown;
  /** Set here: a line that is not JSON. */
  unreadable?: boolean;
};

/**
 * The output channel's line for a file beside a database that the runtime
 * library's VFS replaced instead of refusing (`sqlite_explorer_beside_replaced`
 * in src/runtime/query-plan.c): its whole name and its owner, tab-separated.
 * Deleting another account's file is said each time.
 */
export function replacedBesideLine(line: string): string | undefined {
  const tab = line.indexOf('\t');
  if (tab <= 0) return undefined;
  const name = line.slice(0, tab), owner = line.slice(tab + 1);
  if (owner === '(not listed)') return `SQLite Explorer also replaced ${name} beside a database, which it could not list.`;
  // Moved aside, and left under that name: its own name was taken (POSIX).
  if (owner.startsWith('(moved to ') && owner.endsWith(')')) {
    return `SQLite Explorer moved '${name}', a file SQLite would have taken as part of the database beside it, aside to replace it; another file took its name before it could be put back, so it is now '${owner.slice(10, -1)}'.`;
  }
  // An account's id on macOS and Linux, a SID on Windows.
  const whose = /^[0-9]+$/.test(owner) ? `the account with id ${owner}` : owner;
  return `SQLite Explorer removed '${name}', a file of ${whose} that SQLite would have taken as part of the database beside it and that held nothing to recover, and made one of its own in its place.`;
}

/** Says each file a runtime answer names as replaced (`replaced`, lines of `replacedBesideLine`). */
export function sayReplaced(replaced: unknown, say: ((message: string) => void) | undefined): void {
  if (!Array.isArray(replaced) || !say) return;
  for (const line of replaced) {
    const said = typeof line === 'string' ? replacedBesideLine(line) : undefined;
    if (said === undefined) continue;
    try {
      say(said);
    } catch {
      // Saying it is not worth failing over.
    }
  }
}

/** Waits after a lock another connection holds, as for the lock taken in this process (`patiently`). */
const BUSY_WAITS_MS = [10, 20, 40, 80, 160, 320];

/**
 * What is known of the runtime at one path in this process (in this thread,
 * for a worker's saves): whether it has ever said it started, that it cannot
 * be started (it ended without a word and never started), or that it is
 * silent (no word in time, or an end without a word after it had started
 * before). The runtime says it started before it reads its request, so only
 * a runtime that has said nothing is passed over that way. One that said it
 * started and then failed the save's lock (`lockFails`: no answer in time,
 * or twice an end, an unreadable or an out-of-order answer) is passed over
 * too, by the lock only: this save and the next take the lock in the
 * extension host, with the names beside the file held while they do
 * (`holdBesideNames` in `pagedWritableSave.ts`), until a whole lock of the
 * runtime's on a database of the save's own, in the background, has been
 * seen through (`checkLockInBackground`). The same for the access lists'
 * script (`listsFail`), until such a script has answered in the background
 * (`checkListsInBackground`). An answer of the runtime's refusing the file
 * (another file, a file beside it, a lock another connection holds, an error
 * SQLite gives) refuses the save, as before. A copy the runtime did not make
 * (its library could not be loaded, or it ended) is made in the extension
 * host, with the save's checks made again (`writeInto`).
 *
 * The extension host starts the runtime once in the background when it
 * makes its first WebAssembly worker (`startRuntimeInBackground`). A save
 * made while that first start is pending waits for it instead of starting
 * its own, so a runtime that says nothing costs at most one wait in a
 * session. While it is silent,
 * each save takes the lock in the extension host at once and, unless one is
 * running, the extension host starts the runtime in the background again;
 * once a start has said it started, the next save takes the lock through the
 * runtime again. A save in a worker thread is made with what the extension
 * host knows, and what it learned goes back with its result.
 */
type Known = {
  binary: string; everStarted: boolean; cannotStart: boolean; retryAfter?: number; silent: boolean;
  lockFails: boolean; listsFail: boolean; holdsFail?: boolean;
  /** The start in the background, while it runs. */
  pending?: { done: Promise<void>; stop(): void };
  /** A whole lock, or a lists' script, seen through in the background, while it runs. */
  checking?: { stop(): void };
  listsChecking?: { stop(): void };
  /** What the output channel has been told. */
  said?: Set<string>;
};
let known: Known | undefined;
const knownOf = (binary: string): Known =>
  known?.binary === binary ? known : (known = { binary, everStarted: false, cannotStart: false, silent: false, lockFails: false, listsFail: false });
/** Whether nothing is known yet of the runtime at `binary`. */
const unknown = (state: Known): boolean => !state.everStarted && !state.silent && !state.cannotStart;
/** The system refused to make the process, for now: no save waits, and it is tried again later. */
function refusedForNowAt(state: Known): void {
  state.cannotStart = true;
  state.retryAfter = Date.now() + runtimeWriteLock.retryAfterMs;
}
/** It cannot start in this session. */
function cannotStartAt(state: Known): void {
  state.cannotStart = true;
  state.retryAfter = undefined;
}
let unrecordedReported = false;

/**
 * The runtime did not use a file beside the database (`sidecarRefusal` and
 * the runtime library's VFS): the save fails with those words, as with the
 * extension host's own check (`assertSidecarsUsable`), whose code it has.
 */
const besideRefused = (message: string): Error => Object.assign(new Error(message), { code: 'ERR_JOURNAL_RECOVERY_REFUSED' });

const refused = (cause: unknown, momentary = false): Error =>
  Object.assign(new Error(LOCK_REFUSED_MESSAGE, { cause }), { momentary });

/** Whether a lock is to be tried through the runtime. */
export const runtimeLockAvailable = (): boolean => {
  const binary = runtimeWriteLock.binary;
  if (binary === null) return false;
  const state = knownOf(binary);
  if (state.cannotStart) {
    // Refused for now: tried again in the background once the wait is over.
    if (state.retryAfter !== undefined && Date.now() >= state.retryAfter && runtimeWriteLock.startsInBackground) {
      startInBackground(binary, state);
    }
    return false;
  }
  if (state.silent && runtimeWriteLock.startsInBackground) startInBackground(binary, state);
  if (state.lockFails && runtimeWriteLock.startsInBackground) checkLockInBackground(binary, state);
  return !state.silent && !state.lockFails;
};

/**
 * Whether another script of the runtime, one its thread waits for (the
 * access lists', `natives/access-entries.js`), is passed over now, by what is
 * known of the runtime: while it cannot be started, for now or in this
 * session, while it is silent, while the session's first start is pending
 * (a lock waits for that start; such a script cannot), and while such a
 * script that said it started gave no answer in time (`listsFail`), when
 * the extension host has one seen through in the background meanwhile.
 */
export function runtimeScriptPassedOver(): boolean {
  const binary = runtimeWriteLock.binary;
  if (binary === null) return false;
  const state = knownOf(binary);
  if (state.listsFail && runtimeWriteLock.startsInBackground) checkListsInBackground(binary, state);
  return state.cannotStart || state.silent || state.listsFail || (unknown(state) && state.pending !== undefined);
}

/**
 * Such a script said it started and then gave no answer within its wait: it
 * is passed over from now on (`runtimeScriptPassedOver`), for the lists only.
 */
export function runtimeScriptFailed(): void {
  const binary = runtimeWriteLock.binary;
  if (binary !== null) knownOf(binary).listsFail = true;
}

/**
 * Such a script said nothing within its wait, not even that it started: the
 * runtime is silent, as after a lock's start that said nothing in time, and
 * no later start waits for it. The next save's lock starts it in the
 * background again (`runtimeLockAvailable`), which says what it finds. A
 * script that said it started and then gave no answer teaches nothing.
 */
export function runtimeSaidNothing(): void {
  const binary = runtimeWriteLock.binary;
  if (binary !== null) knownOf(binary).silent = true;
}

/**
 * Waits for the session's first start of the runtime while it is pending,
 * as a lock through the runtime does. A save's access lists are then read
 * through the runtime where it started, and passed over
 * (`runtimeScriptPassedOver`) only where it is down.
 */
export async function firstStartSettled(): Promise<void> {
  const binary = runtimeWriteLock.binary;
  if (binary === null) return;
  const state = knownOf(binary);
  if (unknown(state)) await state.pending?.done;
}

/** Waits for the session's first start of the runtime while it is pending; then, whether the runtime is to be tried. */
async function afterFirstStart(): Promise<boolean> {
  const binary = runtimeWriteLock.binary;
  if (binary === null) return false;
  const state = knownOf(binary);
  if (unknown(state)) await state.pending?.done;
  return runtimeLockAvailable();
}

/**
 * Starts the runtime once in the background, before any save needs it: when
 * the extension host makes its first WebAssembly worker. Nothing is started
 * once something is known of it.
 */
export function startRuntimeInBackground(): void {
  const binary = runtimeWriteLock.binary;
  if (binary === null) return;
  const state = knownOf(binary);
  if (unknown(state)) startInBackground(binary, state);
}

/** Ends a start in the background that is still running (at deactivation). */
export function stopRuntimeInBackground(): void {
  known?.pending?.stop();
  known?.checking?.stop();
  known?.listsChecking?.stop();
}

/**
 * What this extension host knows of the runtime, for a save made in a worker
 * thread. While the session's first start is pending, it waits for it; while
 * the runtime is silent, it starts it in the background.
 */
export async function runtimeKnowledge(): Promise<RuntimeKnowledge | undefined> {
  await afterFirstStart();
  return knowledgeHere();
}

/** What this thread knows of the runtime. */
export function knowledgeHere(): RuntimeKnowledge | undefined {
  const binary = runtimeWriteLock.binary;
  if (binary === null) return undefined;
  const { everStarted, cannotStart, retryAfter, silent, lockFails, listsFail, holdsFail } = knownOf(binary);
  return {
    binary, answerWaitMs: runtimeWriteLock.answerWaitMs, everStarted, cannotStart, ...(retryAfter === undefined ? {} : { retryAfter }), silent, lockFails, listsFail,
    ...(holdsFail ? { holdsFail } : {})
  };
}

/** In a worker thread: a save is made with what the extension host knows of the runtime. */
export function adoptRuntimeKnowledge(knowledge: RuntimeKnowledge): void {
  runtimeWriteLock.binary = knowledge.binary;
  runtimeWriteLock.answerWaitMs = knowledge.answerWaitMs;
  const { binary, everStarted, cannotStart, retryAfter, silent } = knowledge;
  known = {
    binary, everStarted, cannotStart, retryAfter, silent, lockFails: knowledge.lockFails === true, listsFail: knowledge.listsFail === true,
    holdsFail: knowledge.holdsFail === true
  };
}

/**
 * In the extension host: what a save in a worker thread learned of the
 * runtime. Only what is worse than what is known is taken: that it has
 * started before, is silent, failed a lock or its lists after it started,
 * or cannot start (for now, until the later of the two times, or in this
 * session, which stays).
 */
export function learnRuntime(learned: RuntimeKnowledge | undefined): void {
  if (!learned || learned.binary !== runtimeWriteLock.binary) return;
  const state = knownOf(learned.binary);
  if (learned.everStarted) state.everStarted = true;
  if (learned.silent) state.silent = true;
  if (learned.lockFails) state.lockFails = true;
  if (learned.listsFail) state.listsFail = true;
  if (learned.holdsFail) state.holdsFail = true;
  if (!learned.cannotStart) return;
  if (learned.retryAfter === undefined) {
    cannotStartAt(state);
  } else if (!state.cannotStart || state.retryAfter !== undefined) {
    state.cannotStart = true;
    state.retryAfter = Math.max(state.retryAfter ?? 0, learned.retryAfter);
  }
}

/** The runtime's process: its binary runs the script beside its directory. */
function spawnRuntime(binary: string): import('child_process').ChildProcess {
  const { spawn } = require('child_process') as typeof import('child_process');
  return spawn(binary, ['run', path.join(path.dirname(binary), '..', 'write-lock.js')], {
    stdio: ['pipe', 'pipe', 'ignore'], env: buildSpawnEnv(), shell: false, windowsHide: true
  });
}

/**
 * Starts the runtime with no request and waits for its first answer, for at
 * most `answerWaitMs`, while saves go on without it. Its answer that it
 * started makes it no longer silent and able to start; then its input is
 * ended, and it ends without opening anything. No answer in time makes it
 * silent, and it is ended. A process the system refused to make for now
 * (`REFUSED_FOR_NOW`) is tried again after `retryAfterMs`; any other
 * refusal, or an end without a word from a runtime that never started,
 * means it cannot start in this session. A start ended by
 * `stopRuntimeInBackground` teaches nothing. Each finding is said once.
 */
function startInBackground(binary: string, state: Known): void {
  if (state.pending) return;
  let outcome: 'answered' | 'late' | 'stopped' | 'refused for now' | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let ended = (): void => undefined;
  let over = false;
  const end = (): void => {
    if (over) return;
    over = true;
    clearTimeout(timer);
    state.pending = undefined;
    let said: string | undefined;
    if (known === state) {
      if (outcome === 'answered') {
        state.silent = false;
        state.everStarted = true;
        state.cannotStart = false;
        state.retryAfter = undefined;
      } else if (outcome === 'refused for now') {
        refusedForNowAt(state);
        said = NOT_STARTED_FOR_NOW_MESSAGE;
      } else if (outcome === 'late' || (outcome === undefined && state.everStarted)) {
        said = LATE_MESSAGE;
        state.silent = true;
        // Silent rather than refused for now: saves pass it over, and it is started again in the background.
        state.cannotStart = false;
        state.retryAfter = undefined;
      } else if (outcome === undefined) {
        cannotStartAt(state);
        said = CANNOT_START_MESSAGE;
      }
      if (said !== undefined) {
        state.said ??= new Set();
        if (state.said.has(said)) said = undefined;
        else state.said.add(said);
      }
    }
    ended();
    if (said !== undefined) {
      try {
        runtimeWriteLock.log?.(said);
      } catch {
        // Saying it is not worth failing over.
      }
    }
  };
  let started: import('child_process').ChildProcess;
  try {
    started = spawnRuntime(binary);
  } catch (error) {
    // Refused at once (Node throws some spawn errors instead of reporting
    // them on the process).
    if (refusedForNow(error)) outcome = 'refused for now';
    end();
    return;
  }
  // A process that could not be made reports it here, also when it has no pipes.
  started.once('error', (error) => {
    if ((error as { syscall?: unknown }).syscall?.toString().startsWith('spawn') && refusedForNow(error)) outcome ??= 'refused for now';
    end();
  });
  started.once('close', end);
  const done = new Promise<void>(resolve => { ended = resolve; });
  timer = setTimeout(() => {
    outcome ??= 'late';
    started.kill();
  }, runtimeWriteLock.answerWaitMs);
  state.pending = {
    done,
    stop: () => {
      outcome ??= 'stopped';
      started.kill();
    }
  };
  let text = '';
  started.stdin?.on('error', () => { /* an ended process */ });
  started.stdout?.setEncoding('utf8');
  started.stdout?.on('data', (chunk: string) => {
    if (text.includes('\n')) return;
    text += chunk;
    const end = text.indexOf('\n');
    if (end === -1) return;
    let answer: Answer | undefined;
    try {
      answer = JSON.parse(text.slice(0, end)) as Answer;
    } catch {
      // Not an answer.
    }
    if (answer?.started === true) outcome ??= 'answered';
    started.stdin?.end();
  });
}

/**
 * A server need not refuse to rename a folder while a file in it is open
 * (Samba does not, unless `strict rename` is set), so on a network share the
 * file `holdDestinationFolder` keeps open in a save's folder holds nothing.
 * A server does refuse to rename a folder another client has open without
 * sharing its removal. So a save on Windows whose file is on a share (its
 * final path a UNC one) also holds each folder from the share's root down to
 * the file's own that way, through the runtime (`natives/hold-folders.js`,
 * `sqlite_explorer_hold_folders` in its library), from before it resolves
 * its target's path until it is over (`release`). The extension host has no
 * call that opens a folder without sharing its removal.
 *
 * As a lock does, it waits for the session's first start of the runtime
 * while that start is pending, and does not wait for a runtime that cannot be
 * started or is silent, which a lock then starts again in the background
 * (`runtimeLockAvailable`). A hold script that says nothing within
 * `waitMs` makes the runtime silent (`runtimeSaidNothing`); one that said it
 * started and then did not answer in time, or whose library has no hold,
 * is not started again in this session (`holdsFail`). Nothing is refused: a
 * save whose folders are not held, or not all of them, goes on, and the
 * output channel says so once.
 */
export interface RemoteFoldersHeld {
  /** The folders held and the ones that could not be. */
  held: number;
  missed: number;
  release(): void;
}

const FOLDERS_NOT_HELD = (reason: string): string =>
  `The folders on the way to a database on a network share are not held during its saves (${reason}); saves go on without that hold.`;
const NOT_HELD_KEY = 'remote folders not held';
const SOME_FOLDERS_NOT_HELD = 'Some folders on the way to a database on a network share could not be held during a save; the save went on without them.';
const saidWithoutRuntime = new Set<string>();

/** Said once in a session for each `key`, with the words of the first time. */
function sayOnce(state: Known | undefined, message: string, key = message): void {
  const said = state ? (state.said ??= new Set()) : saidWithoutRuntime;
  if (said.has(key)) return;
  said.add(key);
  try {
    runtimeWriteLock.log?.(message);
  } catch {
    // Saying it is not worth failing over.
  }
}

/** A UNC path (`\\server\share\…`), not a device or long-form one. */
const isUncPath = (spelled: string): boolean => /^\\\\(?![?.]\\)[^\\]+\\[^\\]+/.test(spelled);

/** The final path of a save's file, or of its folder for a new one, as Windows spells it. */
function finalSpelling(fs: Pick<typeof import('fs'), 'realpathSync'>, targetPath: string): string {
  const realpath = fs.realpathSync.native ?? fs.realpathSync;
  const absolute = path.resolve(targetPath);
  try {
    return realpath(absolute);
  } catch {
    try {
      return path.join(realpath(path.dirname(absolute)), path.basename(absolute));
    } catch {
      return absolute;
    }
  }
}

async function holdRemoteFolders(
  fs: Pick<typeof import('fs'), 'realpathSync'>,
  targetPath: string,
  platform: string = process.platform
): Promise<RemoteFoldersHeld | undefined> {
  if (platform !== 'win32') return undefined;
  const spelled = process.platform === 'win32' ? finalSpelling(fs, targetPath) : targetPath;
  if (!isUncPath(spelled)) return undefined;
  const binary = runtimeWriteLock.binary;
  if (binary === null) {
    sayOnce(undefined, FOLDERS_NOT_HELD('no runtime is bundled for this platform'), NOT_HELD_KEY);
    return undefined;
  }
  let state = knownOf(binary);
  if (unknown(state) && !state.pending && runtimeWriteLock.startsInBackground) startInBackground(binary, state);
  if (unknown(state)) await state.pending?.done;
  // Starts a silent runtime, or one refused for now, again in the background.
  runtimeLockAvailable();
  state = knownOf(binary);
  if (state.cannotStart || state.silent || state.holdsFail) {
    sayOnce(state, FOLDERS_NOT_HELD(state.holdsFail ? 'the runtime does not hold them' : 'the runtime is not started'), NOT_HELD_KEY);
    return undefined;
  }
  const { spawn } = require('child_process') as typeof import('child_process');
  let child: import('child_process').ChildProcess;
  try {
    child = spawn(binary, ['run', path.join(path.dirname(binary), '..', 'hold-folders.js')], {
      stdio: ['pipe', 'pipe', 'ignore'], env: buildSpawnEnv(), shell: false, windowsHide: true
    });
  } catch (error) {
    if (!refusedForNow(error)) state.holdsFail = true;
    sayOnce(state, FOLDERS_NOT_HELD('the runtime could not be started for it'), NOT_HELD_KEY);
    return undefined;
  }
  const extension = process.platform === 'darwin' ? 'dylib' : process.platform === 'win32' ? 'dll' : 'so';
  const library = path.join(path.dirname(binary), `query-plan.${extension}`);
  type HoldAnswer = { held?: unknown; missed?: unknown; local?: unknown; error?: unknown };
  const outcome = await new Promise<{ started: boolean; answer?: HoldAnswer; failure?: string; refusedForNow?: boolean }>((resolve) => {
    let started = false;
    let settled = false;
    let text = '';
    const finish = (found: { answer?: HoldAnswer; failure?: string; refusedForNow?: boolean }): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ started, ...found });
    };
    const timer = setTimeout(() => finish({}), remoteFolders.waitMs);
    child.once('error', (error) => finish({ failure: error.message, refusedForNow: refusedForNow(error) }));
    child.once('close', () => finish({ failure: 'it ended' }));
    child.stdin?.on('error', () => { /* an ended process */ });
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      text += chunk;
      for (let end = text.indexOf('\n'); end !== -1 && !settled; end = text.indexOf('\n')) {
        const line = text.slice(0, end);
        text = text.slice(end + 1);
        let parsed: (HoldAnswer & { started?: unknown }) | undefined;
        try {
          parsed = JSON.parse(line) as HoldAnswer & { started?: unknown };
        } catch {
          finish({ failure: 'an answer that cannot be read' });
          return;
        }
        if (started) {
          finish({ answer: parsed });
        } else if (parsed?.started === true) {
          started = true;
          child.stdin?.write(JSON.stringify({ path: spelled, library }) + '\n');
        } else {
          finish({ failure: 'an answer out of order' });
        }
      }
    });
  });
  const release = (): void => {
    child.stdin?.end();
    // Its input's end lets the folders go; one that does not end is ended.
    const timer = setTimeout(() => child.kill(), 5_000);
    timer.unref?.();
    child.once('close', () => clearTimeout(timer));
  };
  const { answer } = outcome;
  const held = answer?.held, missed = answer?.missed;
  if (typeof held === 'number' && typeof missed === 'number' && answer?.local !== true) {
    if (missed > 0) sayOnce(state, SOME_FOLDERS_NOT_HELD);
    return { held, missed, release };
  }
  child.kill();
  if (answer?.local === true) return undefined;
  if (!outcome.started && outcome.failure === undefined) {
    // Not a word in time: the runtime is silent for the lock as well.
    runtimeSaidNothing();
    sayOnce(state, LATE_MESSAGE);
  } else if (!outcome.refusedForNow) {
    state.holdsFail = true;
    const reason = typeof answer?.error === 'string' ? answer.error : outcome.failure ?? 'no answer in time';
    sayOnce(state, FOLDERS_NOT_HELD(`the runtime gave ${reason.slice(0, 120)}`), NOT_HELD_KEY);
  }
  return undefined;
}

/** How a save holds the folders on the way to its file on a network share; tests stand in for `hold`. */
export const remoteFolders: {
  hold: (fs: Pick<typeof import('fs'), 'realpathSync'>, targetPath: string, platform?: string) => Promise<RemoteFoldersHeld | undefined>;
  waitMs: number;
} = { hold: holdRemoteFolders, waitMs: 3_000 };

/**
 * Take the lock on `databasePath` in the runtime, on the file `file` names.
 * A handle on any other file is let go before anything is read, with
 * `changed` as the message; a lock another connection holds is tried again
 * after short waits. `check` runs right before the runtime's first read of
 * the file; what it throws ends the process and is passed on. Resolves
 * undefined when the runtime did not start (`known`): the caller takes the
 * lock itself.
 */
export async function lockThroughRuntime(
  databasePath: string,
  file: SavedFile,
  changed: string,
  warn?: (message: string, error?: unknown) => void,
  check?: () => unknown
): Promise<RuntimeWriteLock | undefined> {
  // A save made while the session's first start is pending waits for that start.
  if (!(await afterFirstStart())) return undefined;
  let endedOnce = false;
  for (let attempt = 0; ;) {
    let outcome: Awaited<ReturnType<typeof lockOnce>>;
    try {
      outcome = await lockOnce(runtimeWriteLock.binary!, databasePath, file, changed, warn, check);
    } catch (error) {
      if (!failedAfterStart(error)) throw error;
      // An end, or an answer that cannot be read, once: another process.
      if (!(error as { late?: boolean }).late && !endedOnce) {
        endedOnce = true;
        check?.();
        continue;
      }
      // The lock goes elsewhere, from this save on, until a whole lock of the runtime's is seen through.
      const state = knownOf(runtimeWriteLock.binary!);
      state.lockFails = true;
      say(state, FAILS_MESSAGE);
      warn?.('The bundled runtime started and then did not answer this save in time; the save takes SQLite\'s lock outside it.', error);
      return undefined;
    }
    if (outcome !== 'busy' && outcome !== 'changed') return outcome;
    // Another look by path for each attempt (`check`), compared again.
    if (attempt === BUSY_WAITS_MS.length) throw outcome === 'changed' ? besideChanged(databasePath) : refused(new Error('database is locked'), true);
    await new Promise(resolve => setTimeout(resolve, BUSY_WAITS_MS[attempt++]));
    // After a wait, the checks come before another runtime is started too.
    check?.();
  }
}

/**
 * The runtime, after it said it started, ended, answered what cannot be
 * read or out of order, or gave no answer in time (`late`): not an answer of
 * its own about the file.
 */
const failedAfterStart = (error: unknown): boolean => (error as { afterStart?: unknown } | undefined)?.afterStart === true;
/** Whether `error` says the runtime ended or gave no readable answer in time, not that it refused the file. */
export const runtimeLockLost = failedAfterStart;
const lost = (message: string, late = false): Error => Object.assign(refused(new Error(message)), { afterStart: true, late });

/** Says `message` on the output channel once in the session. */
function say(state: Known, message: string): void {
  state.said ??= new Set();
  if (state.said.has(message)) return;
  state.said.add(message);
  try {
    runtimeWriteLock.log?.(message);
  } catch {
    // Saying it is not worth failing over.
  }
}

/**
 * Sees a whole lock of the runtime's through, in the background: on an
 * empty database of its own, in a fresh directory of this account's own in
 * the temporary folder, its open, its lock, `held` and its release, each
 * within `answerWaitMs`. Only then is the save's lock taken through the
 * runtime again (`lockFails`). One at a time; one ended at deactivation
 * teaches nothing.
 */
const checkLockInBackground = import.meta.env?.VSCODE_BROWSER_EXT ? (_binary: string, _state: Known): void => {} : (binary: string, state: Known): void => {
  if (state.checking) return;
  const fs = require('fs') as typeof import('fs');
  let stopped = false;
  const children = new Set<import('child_process').ChildProcess>();
  state.checking = { stop: () => { stopped = true; for (const child of children) child.kill('SIGKILL'); } };
  void (async () => {
    let directory: string | undefined;
    let seen = false;
    try {
      directory = fs.mkdtempSync(path.join((require('os') as typeof import('os')).tmpdir(), 'sqlite-explorer-lock-'));
      const database = path.join(directory, 'check.db');
      fs.closeSync(fs.openSync(database, 'wx', 0o600));
      const made = fs.statSync(database, { bigint: true });
      const folder = fs.statSync(directory, { bigint: true });
      const lock = await lockOnce(binary, database, { dev: made.dev, ino: made.ino, folder: { dev: folder.dev, ino: folder.ino } }, 'changed', undefined, undefined, child => children.add(child));
      if (lock && lock !== 'busy' && lock !== 'changed') {
        await lock.confirm();
        await lock.release();
        seen = true;
      }
    } catch {
      // Not seen through: still passed over.
    } finally {
      state.checking = undefined;
      if (directory !== undefined) {
        try {
          fs.rmSync(directory, { recursive: true, force: true });
        } catch {
          // An empty database in this account's own temporary folder.
        }
      }
    }
    if (seen && !stopped) state.lockFails = false;
  })();
};

/**
 * Sees the access lists' script through, in the background: started as a
 * save starts it, on a descriptor of the temporary folder, asked what kind
 * of volume it is on (macOS) or whether it has an NFSv4 list (Linux), it
 * must say it started and end with its answer within its wait. Only then is
 * it started for a save again (`listsFail`). One at a time.
 */
const checkListsInBackground = import.meta.env?.VSCODE_BROWSER_EXT ? (_binary: string, _state: Known): void => {} : (binary: string, state: Known): void => {
  if (state.listsChecking || process.platform === 'win32') return;
  const fs = require('fs') as typeof import('fs');
  let fd: number;
  try {
    fd = fs.openSync((require('os') as typeof import('os')).tmpdir(), fs.constants.O_RDONLY);
  } catch {
    return;
  }
  let child: import('child_process').ChildProcess;
  try {
    const { spawn } = require('child_process') as typeof import('child_process');
    child = spawn(binary, [
      'run', path.join(path.dirname(binary), '..', 'access-entries.js'),
      path.join(path.dirname(binary), process.platform === 'darwin' ? 'query-plan.dylib' : 'query-plan.so'),
      ...(process.platform === 'darwin' ? ['kind'] : ['nfs4', '1'])
    ], { stdio: ['ignore', 'pipe', 'ignore', fd], env: { LC_ALL: 'C', PATH: '/usr/bin:/bin' }, shell: false });
  } catch {
    return;
  } finally {
    fs.closeSync(fd);
  }
  let text = '';
  let stopped = false;
  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => { text += chunk; });
  const timer = setTimeout(() => child.kill('SIGKILL'), Math.min(5_000, runtimeWriteLock.answerWaitMs));
  state.listsChecking = { stop: () => { stopped = true; child.kill('SIGKILL'); } };
  child.once('error', () => { /* reported by its end */ });
  child.once('close', (code: number | null) => {
    clearTimeout(timer);
    state.listsChecking = undefined;
    if (code === 0 && text.startsWith('started\n') && !stopped) state.listsFail = false;
  });
};

/**
 * The file a save resolved, by device and number, and where given the folder
 * it resolved it in: the runtime refuses to open the database in another
 * folder (not on Windows).
 */
type SavedFile = { dev: bigint; ino: bigint; folder?: { dev: bigint; ino: bigint } };

/** A process of the runtime with the database open on the file a save resolved. */
interface Opened {
  /**
   * The next answer, waiting at most `waitMs` (0: as long as it takes);
   * undefined once the process has ended. Given `watched`, for as long as one
   * of those files changes within `waitMs`. Past the wait the process is
   * ended and this is refused.
   */
  next(waitMs?: number, watched?: string[]): Promise<Answer | undefined>;
  /** It compares what the save judged by path with the files in the folder it holds, given before "lock" or "copy". */
  judges: boolean;
  send(line: string): void;
  /**
   * POSIX: writes `line` to the process's input in this step. False where
   * the process has ended: its input then has no reader (EPIPE). Undefined
   * where that cannot be told here (Windows, or a write still pending).
   */
  sendNow(line: string): boolean | undefined;
  /**
   * Ends the process's input, with a last line, and waits for it to end:
   * for `answerWaitMs` at most, when it is ended, unless `asLongAsItTakes`.
   */
  end(line?: string, asLongAsItTakes?: boolean): Promise<void>;
}

/**
 * Start the runtime on `request` and wait for it to open the database.
 * Undefined: the runtime did not start (`known`). A handle on another file
 * than `file` is let go before anything is read, with `changed` as the
 * message, and so is an open in another folder than `file.folder`, which
 * the runtime refuses before it opens anything. A copy's open that failed
 * resolves to its answer.
 */
async function openThroughRuntime(
  binary: string,
  request: { path: string; copy?: string },
  file: SavedFile,
  changed: string,
  warn?: (message: string, error?: unknown) => void,
  made?: (child: import('child_process').ChildProcess) => void
): Promise<Opened | Answer | undefined> {
  const state = knownOf(binary);
  const directory = path.dirname(binary);
  let child: import('child_process').ChildProcess;
  try {
    child = spawnRuntime(binary);
    made?.(child);
  } catch (error) {
    // Refused at once, as a process that reports it below is.
    if (!refusedForNow(error)) throw error;
    refusedForNowAt(state);
    warn?.(NOT_STARTED_FOR_NOW_MESSAGE);
    return undefined;
  }
  // Why the system did not make the process, when it says.
  let notMade: unknown;
  // One answer per line, in order; none after the process has ended.
  const answers: Answer[] = [];
  let over = false;
  let woken: (() => void) | undefined;
  let text = '';
  const wake = (): void => {
    const next = woken;
    woken = undefined;
    next?.();
  };
  const ended = new Promise<void>(resolve => {
    const end = (): void => {
      over = true;
      wake();
      resolve();
    };
    child.once('error', (error) => {
      if ((error as { syscall?: unknown }).syscall?.toString().startsWith('spawn')) notMade = error;
      end();
    });
    child.once('close', end);
  });
  // No pipes: the process was not made, which it reports above.
  child.stdin?.on('error', () => { /* an ended process; its answers say why */ });
  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => {
    text += chunk;
    for (let end; (end = text.indexOf('\n')) !== -1; text = text.slice(end + 1)) {
      try {
        const answer = JSON.parse(text.slice(0, end)) as Answer;
        sayReplaced(answer.replaced, runtimeWriteLock.log);
        answers.push(answer);
      } catch {
        answers.push({ error: 'unreadable answer', unreadable: true });
      }
    }
    wake();
  });
  const next = (waitMs = runtimeWriteLock.answerWaitMs, watched?: string[]): Promise<Answer | undefined> => new Promise((resolve, reject) => {
    const stop = (message: string): void => {
      woken = undefined;
      child.kill('SIGKILL');
      reject(lost(message, true));
    };
    const timer = waitMs && !watched ? setTimeout(() => stop('The SQLite lock process did not answer in time.'), waitMs) : undefined;
    let watch: ReturnType<typeof setInterval> | undefined;
    if (waitMs && watched) {
      // What changes as SQLite writes them, looked at once a second.
      let last = Date.now();
      let seen: string | undefined;
      let looking = false;
      const look = (): void => {
        if (looking) return;
        looking = true;
        void filesNow(watched).then(now => {
          looking = false;
          if (seen !== undefined && now !== seen) last = Date.now();
          seen = now;
        });
      };
      look();
      watch = setInterval(() => {
        if (Date.now() - last < waitMs) return look();
        clearInterval(watch);
        stop(`The SQLite process made no progress for ${Math.round(waitMs / 1000)} s and was ended.`);
      }, Math.min(1000, waitMs));
    }
    const take = (): void => {
      if (answers.length === 0 && !over) {
        woken = take;
        return;
      }
      clearTimeout(timer);
      clearInterval(watch);
      resolve(answers.shift());
    };
    take();
  });
  const end = async (line?: string, asLongAsItTakes = false): Promise<void> => {
    child.stdin?.end(line);
    const timer = asLongAsItTakes ? undefined : setTimeout(() => child.kill('SIGKILL'), runtimeWriteLock.answerWaitMs);
    try {
      await ended;
    } finally {
      clearTimeout(timer);
    }
  };

  const extension = process.platform === 'darwin' ? 'dylib' : process.platform === 'win32' ? 'dll' : 'so';
  // Device and number as the runtime reads them, as numbers (exact below 2^53).
  const folder = file.folder && process.platform !== 'win32' ? { folder: `${Number(file.folder.dev)}:${Number(file.folder.ino)}` } : {};
  const ownGroup = accountHasOwnGroup(require('fs') as typeof import('fs')) ? { ownGroup: true } : {};
  // Linux: the accounts whose group is theirs alone, which the library's check of a file beside the database needs.
  const privateGroups = process.platform === 'linux' ? { privateGroups: privateGroupsForRuntime(require('fs') as typeof import('fs')) } : {};
  child.stdin?.write(JSON.stringify({ ...request, ...folder, ...ownGroup, ...privateGroups, library: path.join(directory, 'query-plan.' + extension) }) + '\n');
  // The first answer comes before the runtime reads its request.
  let first: Answer | undefined;
  try {
    first = await next();
  } catch {
    // No save waits for it again until it has answered (`startInBackground`).
    state.silent = true;
    warn?.('The bundled runtime did not start in time; this save is made outside it.');
    return undefined;
  }
  if (first === undefined) {
    if (refusedForNow(notMade)) {
      // The system did not make the process, for now: tried again later, in the background.
      refusedForNowAt(state);
      warn?.(NOT_STARTED_FOR_NOW_MESSAGE);
      return undefined;
    }
    if (state.everStarted) {
      // It ran before: an end this early is passed over as no word in time is.
      state.silent = true;
      warn?.('The bundled runtime ended before it started; this save is made outside it.');
      return undefined;
    }
    // Ended without a word: the binary is missing, may not run here, or a
    // loader refused it.
    cannotStartAt(state);
    warn?.(CANNOT_START_MESSAGE);
    return undefined;
  }
  if (first.started !== true) {
    child.kill('SIGKILL');
    throw lost('The SQLite lock process answered out of order.');
  }
  state.everStarted = true;
  const opened = await next();
  if (opened === undefined) throw lost('The SQLite lock process ended without answering.');
  if (opened.unreadable) {
    child.kill('SIGKILL');
    throw lost('The SQLite lock process gave an answer that cannot be read.');
  }
  if (opened.changed) {
    await end();
    throw new Error(changed);
  }
  if (opened.sidecar && opened.error !== undefined) {
    await end();
    throw besideRefused(opened.error);
  }
  if (opened.error !== undefined) {
    await end();
    if (request.copy !== undefined) return opened;
    throw refused(new Error(opened.error));
  }
  if (opened.recorded === false && process.platform === 'win32') {
    // The script judges no file beside the database on Windows; the library
    // it could not load does. The extension host's SQLite judges them first.
    await end();
    if (!unrecordedReported) {
      unrecordedReported = true;
      warn?.('The runtime library could not be loaded; saves are made with the extension host\'s SQLite.');
    }
    return undefined;
  }
  if (opened.recorded === false) {
    if (!unrecordedReported && warn) {
      unrecordedReported = true;
      warn?.('The runtime library could not be loaded; a save\'s lock is taken on the file under its name.');
    }
  } else if (opened.opened === null ? process.platform !== 'win32' : !nativeOpenedFileIs(opened.opened, file)) {
    // Another file, or no record, which is made for every regular file.
    // Windows makes none on some volumes, where the name is all there is.
    await end();
    throw new Error(changed);
  }
  const sendNow = (line: string): boolean | undefined => {
    if (over) return false;
    const stdin = child.stdin as (import('stream').Writable & { _handle?: { fd?: unknown } | null }) | null;
    const fd = stdin?._handle?.fd;
    if (process.platform === 'win32' || typeof fd !== 'number' || fd < 0 || stdin!.writableLength > 0) return undefined;
    try {
      return (require('fs') as typeof import('fs')).writeSync(fd, line) === Buffer.byteLength(line) ? true : undefined;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'EPIPE' ? false : undefined;
    }
  };
  return { next, send: line => { child.stdin?.write(line); }, sendNow, end, judges: opened.judges === true };
}

/** What changes as SQLite writes `files`; missing ones count as such. */
async function filesNow(files: string[]): Promise<string> {
  const fs = (require('fs') as typeof import('fs')).promises;
  const seen = await Promise.all(files.map(file => fs.lstat(file, { bigint: true }).then(
    stats => `${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`,
    () => '-'
  )));
  return seen.join('|');
}

/**
 * Runs `check`; what it throws ends the process first. What it returns is
 * what it judged beside the file by path (`JournalSeen` in
 * pagedWritableSave.ts), written for the runtime to compare where it does.
 */
async function checkedBefore(opened: Opened, check: (() => unknown) | undefined): Promise<void> {
  let judged: unknown;
  try {
    judged = check?.();
  } catch (error) {
    await opened.end();
    throw error;
  }
  if (judged !== undefined && opened.judges) opened.send(JSON.stringify({ judged }) + '\n');
}

async function lockOnce(
  binary: string,
  databasePath: string,
  file: SavedFile,
  changed: string,
  warn?: (message: string, error?: unknown) => void,
  check?: () => unknown,
  made?: (child: import('child_process').ChildProcess) => void
): Promise<RuntimeWriteLock | undefined | 'busy' | 'changed'> {
  const opened = await openThroughRuntime(binary, { path: databasePath }, file, changed, warn, made) as Opened | undefined;
  if (!opened) return undefined;
  await checkedBefore(opened, check);
  opened.send('lock\n');
  const locked = await opened.next();
  if (!locked?.locked) {
    await opened.end();
    if (locked === undefined || locked.unreadable) throw lost('The SQLite lock process ended.');
    if (locked.sidecar && locked.error !== undefined) throw besideRefused(locked.error);
    if (locked.besideChanged) return 'changed';
    if ((Number(locked.errno) & 0xff) === 5) return 'busy';
    throw refused(new Error(locked.error ?? 'The SQLite lock process ended.'));
  }
  // What lies beside the file in the folder held, as last said; one that cannot be read does not replace it.
  let beside = besideFrom(locked);
  if (beside === undefined) noteBesideNotSaid();

  let releasing: Promise<void> | undefined;
  // "held" written by `stillHeld`, whose answers come before the next one asked for.
  let unanswered = 0;
  const reply = async (): Promise<Answer | undefined> => {
    let answer = await opened.next();
    for (; unanswered > 0 && answer?.held === true; unanswered--) answer = await opened.next();
    return answer;
  };
  return {
    // Windows does not rename over a file a process has open.
    releaseBeforeRename: process.platform === 'win32',
    // Only a process that still runs holds its lock.
    confirm: async () => {
      opened.send('held\n');
      let answer: Answer | undefined;
      try {
        answer = await reply();
      } catch (error) {
        // No answer in time: passed over from now on, as for the lock.
        const state = knownOf(binary);
        state.lockFails = true;
        say(state, FAILS_MESSAGE);
        throw error;
      }
      if (!answer?.held) {
        await opened.end();
        if (answer?.error !== undefined && !answer.unreadable) throw refused(new Error(answer.error));
        throw lost('The SQLite lock process ended.');
      }
      beside = besideFrom(answer) ?? beside;
    },
    beside: () => beside,
    // The same, in the step that renames: the process still runs. Its lock is
    // gone once it has ended, and its input then has no reader.
    stillHeld: () => {
      const written = opened.sendNow('held\n');
      if (written) unanswered++;
      return written;
    },
    release: () => releasing ??= (async () => {
      const ending = opened.end('release\n');
      const answer = await reply();
      await ending;
      if (!answer?.released) throw new Error(`Releasing the SQLite lock failed: ${answer?.error ?? 'the lock process ended'}`);
    })()
  };
}

/**
 * Copy the database at `snapshotPath` into the existing file at
 * `targetPath` with SQLite's backup, in the runtime and in one transaction
 * on that file, once the runtime has checked that its handle is on the file
 * `file` names, as for the lock. `check` runs right before the copy, as
 * for the lock. Resolves null once copied, SQLite's failure as {errcode,
 * message}, or undefined where the runtime did not copy: the caller copies
 * with this process's SQLite then.
 */
export async function copyThroughRuntime(
  targetPath: string,
  snapshotPath: string,
  file: SavedFile,
  changed: string,
  check?: () => unknown
): Promise<{ errcode?: unknown; message?: unknown; besideChanged?: true } | null | undefined> {
  if (!(await afterFirstStart())) return undefined;
  const opened = await openThroughRuntime(runtimeWriteLock.binary!, { path: targetPath, copy: snapshotPath }, file, changed);
  if (!opened || !('next' in opened)) return opened && { errcode: opened.errno, message: opened.error };
  await checkedBefore(opened, check);
  const ending = opened.end('copy\n', true);
  // As long as the copy changes the file, its journal or its log within
  // `quietMs` (POSIX, as a copy in a save's child; on Windows as long as it
  // takes). No answer: the runtime library could not be loaded, or the
  // process ended; the caller copies.
  let copied: Answer | undefined;
  try {
    copied = process.platform === 'win32'
      ? await opened.next(0)
      : await opened.next(runtimeWriteLock.quietMs, [targetPath, `${targetPath}-journal`, `${targetPath}-wal`]);
  } catch (error) {
    await ending;
    // A copy that stopped part way has left the pages it replaced in the
    // journal beside the file, which SQLite plays back before the file is read.
    throw new Error(
      `Cannot write into '${targetPath}': the copy into it made no progress for ${Math.round(runtimeWriteLock.quietMs / 1000)} s and was ended. `
      + 'Where it had written into the file, the journal beside it holds what it replaced, which SQLite puts back before the file is next read.',
      { cause: error }
    );
  }
  await ending;
  if (copied?.sidecar && copied.error !== undefined) throw besideRefused(copied.error);
  // Tried again as a copy another program refused, with another look by path.
  if (copied?.besideChanged) return { errcode: 5, message: besideChanged(targetPath).message, besideChanged: true };
  if (copied?.folderList) {
    runtimeWriteLock.log?.(process.platform === 'win32'
      ? `A file SQLite kept beside '${targetPath}' while the save wrote into it had its folder's permissions, not the database's.`
      : `A file SQLite kept beside '${targetPath}' while the save wrote into it had the database's mode but not its access list.`);
  }
  if (typeof copied?.besideRights === 'string') {
    runtimeWriteLock.log?.(`A file SQLite kept beside '${targetPath}' while the save wrote into it ${copied.besideRights}.`);
  }
  return copied && (copied.copied ? null : { errcode: copied.errno, message: copied.error });
}

/**
 * Where the folder whose identity Node's stat gave as `serial`:`index` is
 * now, on the volume `at` is on (Windows): asked of the runtime, which opens
 * nothing else (`where` in natives/write-lock.js, sqlite_explorer_folder_where
 * in src/runtime/query-plan.c). The identity and the path go in on its input,
 * not on its command line. Resolves the path, null where no such folder is
 * there, or undefined where the runtime is not started (as for a lock), its
 * library could not be loaded, or it gave no answer within `answerWaitMs`.
 * The caller checks the path with a stat of its own.
 */
export async function folderWhereThroughRuntime(at: string, serial: string, index: string): Promise<string | null | undefined> {
  if (!(await afterFirstStart())) return undefined;
  const binary = runtimeWriteLock.binary!;
  let child: import('child_process').ChildProcess;
  try {
    child = spawnRuntime(binary);
  } catch (error) {
    if (refusedForNow(error)) refusedForNowAt(knownOf(binary));
    return undefined;
  }
  return new Promise(resolve => {
    let text = '';
    let started = false;
    let over = false;
    const finish = (found: string | null | undefined): void => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      child.kill();
      resolve(found);
    };
    const timer = setTimeout(() => {
      // Not even a word that it started: silent, as after a lock's start.
      if (!started) runtimeSaidNothing();
      finish(undefined);
    }, runtimeWriteLock.answerWaitMs);
    child.once('error', () => finish(undefined));
    child.once('close', () => finish(undefined));
    child.stdin?.on('error', () => { /* an ended process; it gave no answer */ });
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      text += chunk;
      for (let end; !over && (end = text.indexOf('\n')) !== -1; text = text.slice(end + 1)) {
        let answer: { started?: unknown; where?: unknown } | undefined;
        try {
          answer = JSON.parse(text.slice(0, end)) as typeof answer;
        } catch {
          finish(undefined);
          return;
        }
        if (!started) {
          started = answer?.started === true;
          if (!started) finish(undefined);
          continue;
        }
        finish(typeof answer?.where === 'string' ? answer.where : answer?.where === null ? null : undefined);
      }
    });
    const library = path.join(path.dirname(binary), process.platform === 'win32' ? 'query-plan.dll' : 'query-plan.so');
    child.stdin?.end(JSON.stringify({ where: { at, serial, index }, library }) + '\n');
  });
}
