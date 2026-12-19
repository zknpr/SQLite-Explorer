/**
 * The process a save starts for its SQLite work where the bundled runtime
 * does not do it (src/saveChildHost.ts, which gives its protocol). It runs the
 * steps the extension host ran: the lock, with the names beside the file held
 * and checked in the step that opens it (`lockHere`), the copy with its
 * checks (`copyHere`), and SQLite's read-only question (`recoveryPending`).
 * The checks go by what the save's process knows of the bundled runtime and by
 * its switches (`settings`, `applyChildSettings`).
 */
import fs from 'fs';
import path from 'path';
import { saveChild } from './saveChildHost';
import { applyChildSettings, lockHere, recoveryPending, type PagedSaveWriteLock } from './pagedWritableSave';
import { copyHere } from './atomicDatabaseWrite';
import { runtimeWriteLock } from './runtimeWriteLock';
import { closeHere } from './heldLocks';

saveChild.inChild = true;
saveChild.enabled = false;
// A start left running in the background would outlive this process's work.
runtimeWriteLock.startsInBackground = false;

const HELD_AT_MOST_MS = 120_000;
const STEP_EVERY_MS = 200;

const send = (answer: unknown, then?: () => void): void => {
  process.stdout.write(JSON.stringify(answer, (_key, value: unknown) => typeof value === 'bigint' ? String(value) : value) + '\n', then);
};
runtimeWriteLock.log = message => send({ log: message });
saveChild.log = message => send({ log: message });

/** The string, number and boolean fields of an error's own. */
const fields = (value: unknown): Record<string, unknown> => Object.fromEntries(
  Object.entries((value ?? {}) as Record<string, unknown>).filter(([, field]) => ['string', 'number', 'boolean'].includes(typeof field))
);

function failure(error: unknown): Record<string, unknown> {
  const cause = (error as { cause?: unknown } | undefined)?.cause;
  return {
    error: error instanceof Error ? error.message : String(error),
    props: fields(error),
    ...(cause !== undefined ? { cause: { message: cause instanceof Error ? cause.message : String(cause), props: fields(cause) } } : {})
  };
}

let lock: PagedSaveWriteLock | undefined;
let lockAt: { path: string; dev: bigint; ino: bigint } | undefined;
let over = false;
// The database's folder, entered as this process's working folder for its own look beside the file.
let folderEntered = false;

/**
 * Enters the folder of `databasePath`, which must be the folder the save
 * resolved (`folder`, "device:number"). False where it is another one.
 */
function enterFolder(databasePath: string, folder: string): boolean {
  process.chdir(path.dirname(databasePath));
  const here = fs.statSync('.', { bigint: true });
  return folderEntered = `${here.dev}:${here.ino}` === folder;
}

/**
 * What lies beside the database in the folder entered, by bare name, as
 * natives/write-lock.js says it (`besideFrom` in src/runtimeWriteLock.ts);
 * null where no folder was entered. SQLite in this process finds those files
 * by the path it was given.
 */
function besideHere(): unknown {
  if (!folderEntered || !lockAt) return null;
  const name = path.basename(lockAt.path);
  const absent = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'ENOENT';
  let wal: number | string;
  try {
    wal = Number(fs.statSync(`${name}-wal`, { bigint: true }).size);
  } catch (error) {
    wal = absent(error) ? 'none' : 'unknown';
  }
  let journal: string;
  let fd: number | undefined;
  try {
    // Opened without waiting and without following a link, then judged by what it is.
    fd = fs.openSync(`${name}-journal`, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stats = fs.fstatSync(fd);
    if (!stats.isFile()) journal = 'other';
    else if (stats.size === 0) journal = 'clear';
    else {
      const first = Buffer.alloc(1);
      journal = fs.readSync(fd, first, 0, 1, 0) === 1 && first[0] !== 0 ? 'hot' : 'clear';
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    journal = absent(error) ? 'none' : code === 'ELOOP' ? 'other' : 'unknown';
  } finally {
    // A second name of the database at the journal's name: its lock is this process's (heldLocks.ts).
    if (fd !== undefined) closeHere(fs, fd);
  }
  return { wal, journal };
}

/** Lets the lock go, says so, and ends once that has been written. */
async function finish(): Promise<void> {
  if (over) return;
  over = true;
  let answer: unknown = { released: true };
  try {
    await lock?.release();
  } catch (error) {
    answer = failure(error);
  }
  send(answer, () => process.exit(0));
}

function takeLock(): void {
  if (!lockAt || lock) {
    send({ error: 'Nothing to lock.' });
    return;
  }
  // In one step with SQLite's open of the name: still the file the save resolved.
  let found: fs.BigIntStats | undefined;
  try {
    found = fs.lstatSync(lockAt.path, { bigint: true });
  } catch {
    // Gone: another file.
  }
  if (found?.dev !== lockAt.dev || found?.ino !== lockAt.ino) {
    send({ changed: true });
    return;
  }
  try {
    lock = lockHere(lockAt.path);
    setTimeout(() => void finish(), HELD_AT_MOST_MS).unref();
    send({ locked: true, beside: besideHere() });
  } catch (error) {
    send(failure(error));
  }
}

type Request = {
  settings?: unknown;
  lock?: string; dev?: string; ino?: string; folder?: string;
  recovery?: string;
  copy?: { snapshot: string; target: string; dev: string; ino: string; firstStepChecked: boolean };
};

async function answer(line: string): Promise<void> {
  if (line === 'release') return finish();
  if (line === 'held') {
    send(lock ? { held: true, beside: besideHere() } : { error: 'No lock is held.' });
    return;
  }
  if (line === 'lock') return takeLock();
  let request: Request;
  try {
    request = JSON.parse(line) as Request;
  } catch {
    send({ error: 'unreadable request' });
    return;
  }
  applyChildSettings(request.settings);
  if (request.recovery !== undefined) {
    send({ pending: recoveryPending(request.recovery) ?? null });
    return;
  }
  if (request.lock !== undefined && request.dev !== undefined && request.ino !== undefined) {
    lockAt = { path: request.lock, dev: BigInt(request.dev), ino: BigInt(request.ino) };
    if (typeof request.folder === 'string') {
      try {
        if (!enterFolder(request.lock, request.folder)) {
          send({ changed: true });
          return;
        }
      } catch (error) {
        send(failure(error));
        return;
      }
    }
    return takeLock();
  }
  if (request.copy !== undefined) {
    const { snapshot, target, dev, ino, firstStepChecked } = request.copy;
    let said = 0;
    const step = (): void => {
      const now = Date.now();
      if (now - said < STEP_EVERY_MS) return;
      said = now;
      send({ step: true });
    };
    try {
      send({ copied: await copyHere(snapshot, target, { dev: BigInt(dev), ino: BigInt(ino) }, firstStepChecked, step) });
    } catch (error) {
      send(failure(error));
    }
    return;
  }
  send({ error: 'unknown request' });
}

send({ started: true });
let pending = '';
let queue = Promise.resolve();
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  pending += chunk;
  for (let end; (end = pending.indexOf('\n')) !== -1; pending = pending.slice(end + 1)) {
    const line = pending.slice(0, end);
    queue = queue.then(() => answer(line));
  }
});
process.stdin.on('end', () => {
  queue = queue.then(finish);
});
