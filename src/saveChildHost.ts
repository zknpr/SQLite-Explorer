import path from 'path';
import { adoptLockTable, endsNow, partEnded, partForThread, untilItEnds } from './heldLocks';

/**
 * A process of this extension's own for the SQLite work a save does where the
 * bundled runtime does not (POSIX): the lock on the file, the copy into a file
 * that keeps its own permissions, and whether a journal needs recovering.
 * SQLite opens the files beside a database by their names, and an open of a
 * pipe there waits for a writer. A process can be ended out of such an open; a
 * thread cannot, and keeps its process from ending, and a copy on libuv's pool
 * holds one of the four threads every extension's file calls share.
 *
 * The child is the editor's own executable run as Node (ELECTRON_RUN_AS_NODE)
 * on save-child.cjs beside this bundle (src/saveChild.ts). One JSON object per
 * line each way. Each request carries `settings`: what the save's process knows
 * of the bundled runtime and the switches the save's checks go by.
 * - Answer 0, before the request is read: {"started": true}.
 * - {"lock": path, dev, ino}: {"locked": true}, {"changed": true} where the
 *   name leads to another file, or {"error", ...}, after each of which "lock"
 *   may be written again; then "held", any number of times: {"held": true};
 *   "release" or the end of input: {"released": true}, and the process ends.
 *   It lets the lock go and ends once it has held it for two minutes.
 * - {"copy": {snapshot, target, dev, ino, firstStepChecked}}: {"step": true}
 *   at most every 200 ms while SQLite's backup takes steps, then
 *   {"copied": {failure?, elsewhere?}}.
 * - {"recovery": path}: {"pending": true | false | null}.
 * - At any time: {"log": message}, for the output channel.
 * An error crosses as its message, the string, number and boolean fields of
 * its own, and the same of its cause.
 *
 * `answerWaitMs`: how long the child has to start and to answer `held` and
 * `release`. `quietMs`: how long a lock or a copy may go with no step and no
 * change in the size or times of the database, its journal and its log before
 * the child is ended. `probeWaitMs`: the bound on `recoveryPending`'s
 * question, which the thread that asks it waits for. `silentForMs`: how long
 * saves make their SQLite work in their own process after a child said nothing
 * in time.
 */
export const saveChild: {
  enabled: boolean;
  answerWaitMs: number;
  quietMs: number;
  probeWaitMs: number;
  silentForMs: number;
  /** Set in the child itself: its SQLite work is made in its own process. */
  inChild: boolean;
  /** The command, where a test stands in for it. */
  command?: () => { file: string; args: string[] };
  log?: (message: string) => void;
  /** Children that said they started, questions a child answered, and times no child could be made: for tests. */
  started: number;
  probed: number;
  notMade: number;
} = {
  enabled: !import.meta.env?.VSCODE_BROWSER_EXT && process.platform !== 'win32',
  answerWaitMs: 20_000, quietMs: 60_000, probeWaitMs: 3_000, silentForMs: 60_000,
  inChild: false, started: 0, probed: 0, notMade: 0
};

export type ChildAnswer = {
  started?: boolean; locked?: boolean; held?: boolean; released?: boolean; step?: boolean; pending?: boolean | null; changed?: boolean;
  copied?: { failure?: { errcode?: unknown; message?: unknown; unsure?: boolean }; elsewhere?: boolean };
  log?: string; error?: string; props?: Record<string, unknown>; cause?: { message?: string; props?: Record<string, unknown> };
  unreadable?: boolean;
  /** With "locked" and "held": what lies beside the file in its folder (`besideHere` in saveChild.ts). */
  beside?: unknown;
};

export const NOT_MADE_MESSAGE = 'A process for a save\'s SQLite work could not be started; saves make that work in the extension host for now.';

let notMadeSaid = false;
let silentUntil = 0;
const live = new Set<import('child_process').ChildProcess>();

const say = (message: string): void => {
  try {
    saveChild.log?.(message);
  } catch {
    // Saying it is not worth failing over.
  }
};

/**
 * Ends every child still running: at deactivation, and as this process
 * exits. A worker thread that is ended runs no exit handler; the thread that
 * made it ends its children (`childrenOfWorker`).
 */
export function stopSaveChildren(): void {
  for (const child of live) {
    try {
      child.kill('SIGKILL');
    } catch {
      // Ended already.
    }
  }
  live.clear();
}

if (!import.meta.env?.VSCODE_BROWSER_EXT && typeof process?.once === 'function') process.once('exit', stopSaveChildren);

/** In a worker thread: the ids of its children, in memory the thread that made it reads (`childrenOfWorker`). */
let noted: Int32Array | undefined;

/**
 * In a worker thread, from what it was given (`childrenOfWorker`): where it
 * notes its children, and the table of the locks saves hold in this process
 * (`heldLocks.ts`).
 */
export function noteChildrenIn(given: unknown): void {
  const table = (given as { saveChildren?: unknown } | undefined)?.saveChildren;
  if (table instanceof SharedArrayBuffer) noted = new Int32Array(table);
  adoptLockTable((given as { heldLocks?: unknown } | undefined)?.heldLocks);
}

/**
 * For a worker thread that saves: what it is given (`workerData`), and what
 * ends the children it still has once it has ended (on its 'exit'). Its
 * children end at the end of their input, which its end closes, but not one
 * whose SQLite waits in an open: that one would hold what it holds until the
 * open returns.
 */
export function childrenOfWorker(): {
  workerData: { saveChildren: SharedArrayBuffer; heldLocks: ReturnType<typeof partForThread> };
  ended: () => void;
  endsNow: () => boolean;
  settled: () => Promise<void>;
} {
  const saveChildren = new SharedArrayBuffer(4 * 64);
  const table = new Int32Array(saveChildren);
  // Its part of the table of the locks saves hold in this process (heldLocks.ts).
  const heldLocks = partForThread();
  return {
    workerData: { saveChildren, heldLocks },
    ended: () => {
      for (let slot = 0; slot < table.length; slot++) {
        const pid = Atomics.exchange(table, slot, 0);
        if (pid <= 0) continue;
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // Ended already.
        }
      }
      partEnded(heldLocks);
    },
    // Whether it can be ended now: no other thread holds a lock.
    endsNow: () => endsNow(heldLocks),
    // Once it can be ended; no lock is taken from then until it has ended.
    settled: () => untilItEnds(heldLocks)
  };
}

/** The child's command: the bundle beside this one. */
function childCommand(): { file: string; args: string[] } {
  return saveChild.command?.() ?? { file: process.execPath, args: [path.join(__dirname, 'save-child.cjs')] };
}

function childEnv(): NodeJS.ProcessEnv {
  return { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
}

/** The error an answer carries, with its fields and its cause's. */
export function childError(answer: ChildAnswer): Error {
  const cause = answer.cause ? Object.assign(new Error(answer.cause.message ?? ''), answer.cause.props ?? {}) : undefined;
  return Object.assign(new Error(answer.error ?? 'The save\'s process ended.', cause ? { cause } : undefined), answer.props ?? {});
}

/** That the child ended, or gave no answer in time: the lock it held is gone. */
export const childLost = (message: string): Error => Object.assign(new Error(message), { afterStart: true });

function notMade(): undefined {
  saveChild.notMade++;
  if (!notMadeSaid) {
    notMadeSaid = true;
    say(NOT_MADE_MESSAGE);
  }
  return undefined;
}

export interface Child {
  /**
   * The next answer that is not a step or a line for the output channel;
   * undefined once the process has ended. Within `answerWaitMs`, or, given
   * `watched`, for as long as a step comes or a file there changes within
   * `quietMs`. Past that the child is ended and the promise refused.
   */
  next(watched?: string[]): Promise<ChildAnswer | undefined>;
  send(line: string): void;
  /** In one step: false once the process has ended; undefined where that cannot be told here. */
  sendNow(line: string): boolean | undefined;
  /** Ends its input and waits for it to end, for `answerWaitMs` at most. */
  end(line?: string): Promise<void>;
  kill(): void;
}

/** What changes as SQLite writes `files`; missing ones count as such. */
async function lookAt(files: string[]): Promise<string> {
  const fs = (require('fs') as typeof import('fs')).promises;
  const seen = await Promise.all(files.map(file => fs.lstat(file, { bigint: true }).then(
    stats => `${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`,
    () => '-'
  )));
  return seen.join('|');
}

/** Starts a child and waits for its first answer. Undefined where none could be made or it said nothing in time (said once). */
export async function startChild(): Promise<Child | undefined> {
  if (!saveChild.enabled) return undefined;
  if (Date.now() < silentUntil) return notMade();
  const { spawn } = require('child_process') as typeof import('child_process');
  let child: import('child_process').ChildProcess;
  try {
    const command = childCommand();
    child = spawn(command.file, command.args, { stdio: ['pipe', 'pipe', 'ignore'], env: childEnv(), shell: false, windowsHide: true });
  } catch {
    return notMade();
  }
  live.add(child);
  // Noted for the thread that made this worker thread, until it has ended.
  const pid = child.pid ?? 0;
  let slot = -1;
  for (let at = 0; noted && pid > 0 && slot < 0 && at < noted.length; at++) {
    if (Atomics.compareExchange(noted, at, 0, pid) === 0) slot = at;
  }
  const answers: ChildAnswer[] = [];
  let over = false;
  let woken: (() => void) | undefined;
  let text = '';
  let stepped = false;
  const wake = (): void => {
    const next = woken;
    woken = undefined;
    next?.();
  };
  const ended = new Promise<void>(resolve => {
    const end = (): void => {
      over = true;
      live.delete(child);
      if (slot >= 0) Atomics.compareExchange(noted!, slot, pid, 0);
      slot = -1;
      wake();
      resolve();
    };
    child.once('error', end);
    child.once('close', end);
  });
  child.stdin?.on('error', () => { /* an ended process; its answers say why */ });
  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => {
    text += chunk;
    for (let end; (end = text.indexOf('\n')) !== -1; text = text.slice(end + 1)) {
      let answer: ChildAnswer;
      try {
        answer = JSON.parse(text.slice(0, end)) as ChildAnswer;
      } catch {
        answer = { error: 'unreadable answer', unreadable: true };
      }
      if (typeof answer.log === 'string') say(answer.log);
      else if (answer.step) stepped = true;
      else answers.push(answer);
    }
    wake();
  });
  const kill = (): void => {
    try {
      child.kill('SIGKILL');
    } catch {
      // Ended already.
    }
  };
  const next = (watched?: string[]): Promise<ChildAnswer | undefined> => new Promise((resolve, reject) => {
    const quiet = watched ? saveChild.quietMs : saveChild.answerWaitMs;
    let last = Date.now();
    let seen: string | undefined;
    let looking = false;
    const timer = setInterval(() => {
      if (stepped) {
        stepped = false;
        last = Date.now();
      }
      if (Date.now() - last >= quiet) {
        clearInterval(timer);
        woken = undefined;
        kill();
        reject(childLost('The save\'s process made no progress in time and was ended.'));
        return;
      }
      if (!watched || looking) return;
      looking = true;
      void lookAt(watched).then(now => {
        looking = false;
        if (seen !== undefined && now !== seen) last = Date.now();
        seen = now;
      });
    }, Math.min(1000, quiet));
    const take = (): void => {
      if (answers.length === 0 && !over) {
        woken = take;
        return;
      }
      clearInterval(timer);
      resolve(answers.shift());
    };
    take();
  });
  let first: ChildAnswer | undefined;
  try {
    first = await next();
  } catch {
    silentUntil = Date.now() + saveChild.silentForMs;
    return notMade();
  }
  if (first?.started !== true) {
    kill();
    return notMade();
  }
  saveChild.started++;
  const sendNow = (line: string): boolean | undefined => {
    if (over) return false;
    const stdin = child.stdin as (import('stream').Writable & { _handle?: { fd?: unknown } | null }) | null;
    const fd = stdin?._handle?.fd;
    if (typeof fd !== 'number' || fd < 0 || stdin!.writableLength > 0) return undefined;
    try {
      return (require('fs') as typeof import('fs')).writeSync(fd, line) === Buffer.byteLength(line) ? true : undefined;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'EPIPE' ? false : undefined;
    }
  };
  const end = async (line?: string): Promise<void> => {
    child.stdin?.end(line);
    const timer = setTimeout(kill, saveChild.answerWaitMs);
    try {
      await ended;
    } finally {
      clearTimeout(timer);
    }
  };
  return { next, send: line => { child.stdin?.write(line); }, sendNow, end, kill };
}

/**
 * Whether SQLite finds a journal beside `databasePath` that needs recovering,
 * asked of a child within `probeWaitMs` (`recoveryPending` in
 * pagedWritableSave.ts), which this thread waits for. Null where the child
 * could not tell; undefined where no child could be made or it gave no answer
 * in time.
 */
export function recoveryPendingInChild(databasePath: string, settings: unknown): boolean | null | undefined {
  if (Date.now() < silentUntil) return notMade();
  const { spawnSync } = require('child_process') as typeof import('child_process');
  let run: ReturnType<typeof spawnSync>;
  try {
    const command = childCommand();
    run = spawnSync(command.file, command.args, {
      input: JSON.stringify({ recovery: databasePath, settings }) + '\n', encoding: 'utf8', env: childEnv(), shell: false,
      windowsHide: true, timeout: saveChild.probeWaitMs, killSignal: 'SIGKILL', stdio: ['pipe', 'pipe', 'ignore']
    });
  } catch {
    return notMade();
  }
  let pending: boolean | null | undefined;
  let started = false;
  for (const line of String(run.stdout ?? '').split('\n')) {
    let answer: ChildAnswer;
    try {
      answer = JSON.parse(line) as ChildAnswer;
    } catch {
      continue;
    }
    if (answer.started) started = true;
    if (typeof answer.log === 'string') say(answer.log);
    if (answer.pending !== undefined) pending = answer.pending;
  }
  if (pending !== undefined) {
    saveChild.probed++;
    return pending;
  }
  if (!started) return notMade();
  return undefined;
}
