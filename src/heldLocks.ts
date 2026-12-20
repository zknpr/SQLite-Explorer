/**
 * POSIX: a lock SQLite takes with fcntl belongs to the process, and closing
 * any descriptor of the file lets go of every such lock the process holds on
 * it, whichever thread opened that descriptor. A lock a save takes in this
 * process (`lockInThisProcess` in pagedWritableSave.ts) is noted here, by
 * the file's device and number, from before it is taken until it is let go;
 * and descriptors this process opens of a database outside SQLite are closed
 * through `closeHere` or `closeHandleHere`. A descriptor of a file a lock
 * is noted on is not closed then: the thread that opened it keeps it, and
 * closes it once no lock is noted on that file. A lock is not taken while a
 * close is under way in this process (`momentary`): one that had looked
 * before the lock was noted could let go of it.
 *
 * Each thread writes only its own part of the table (`Part`), so a thread
 * that is ended at any moment leaves no other waiting. The extension host
 * makes the table and gives each worker thread it starts a part
 * (`childrenOfWorker` in saveChildHost.ts), which it clears once that thread
 * has ended (`partEnded`): a thread that ends closes every descriptor it
 * opened and lets go of its own locks. A worker thread is ended only once no
 * other thread has a lock noted (`endsNow`, `untilItEnds`), and no lock is
 * taken from then until it has ended: it can open any file up to its end. A thread given no part makes a table of
 * its own. SQLite's own connections in this process share their
 * descriptors among themselves and need none of this. On Linux closing a
 * descriptor opened with O_PATH lets go of no lock. Windows: closing a handle
 * takes no other handle's lock with it.
 */

type CloseFs = Pick<typeof import('fs'), 'fstatSync' | 'closeSync'>;
type Handle = { readonly fd: number; close(): Promise<void> };
type File = { dev: bigint; ino: bigint };

const PARTS = 128;
const ENTRIES = 8;
// A part's Int32 words: [0] in use; [1] closes under way; [2] descriptors and handles kept open; [3] locks on
// files not known by number or beyond the part's room; [4] set while the thread is being ended; [5] how many
// times a thread ended while the part's locks were held, which may have let them go; then how many locks each
// entry holds.
const USED = 0;
const CLOSING = 1;
const KEPT = 2;
const UNKNOWN = 3;
const ENDING = 4;
const LOST = 5;
const COUNTS = 6;
const INTS = COUNTS + ENTRIES;
// A part's BigInt64 words: each entry's device and number.
const BIGS = ENTRIES * 2;
const BIG_AT = Math.ceil((PARTS * INTS * 4) / 8) * 8;
const BYTES = BIG_AT + PARTS * BIGS * 8;

const applies = !import.meta.env?.VSCODE_BROWSER_EXT && process.platform !== 'win32';

let table: { buffer: SharedArrayBuffer; ints: Int32Array; bigs: BigInt64Array } | undefined;
/** This thread's part. */
let part = 0;

const at = (index: number, word: number): number => index * INTS + word;
/**
 * Waited on, never woken: a pause of this thread. Made where it is first
 * waited on: this module is in the browser bundle too, and a page that is not
 * cross-origin isolated (VS Code for the Web) has no SharedArrayBuffer.
 */
let pause: Int32Array | undefined;

/** In a worker thread: the table and part it was given (`childrenOfWorker`), where it was given one. */
export function adoptLockTable(given: unknown): void {
  const { buffer, part: index } = (given ?? {}) as { buffer?: unknown; part?: unknown };
  if (typeof SharedArrayBuffer !== 'function' || !(buffer instanceof SharedArrayBuffer) || buffer.byteLength !== BYTES || typeof index !== 'number') return;
  table = { buffer, ints: new Int32Array(buffer, 0, PARTS * INTS), bigs: new BigInt64Array(buffer, BIG_AT, PARTS * BIGS) };
  part = index;
}

function views(): NonNullable<typeof table> {
  if (!table) {
    const buffer = new SharedArrayBuffer(BYTES);
    table = { buffer, ints: new Int32Array(buffer, 0, PARTS * INTS), bigs: new BigInt64Array(buffer, BIG_AT, PARTS * BIGS) };
    part = 0;
    Atomics.store(table.ints, at(0, USED), 1);
  }
  return table;
}

/**
 * A part of this thread's table for a worker thread it starts, to hand it as
 * `workerData.heldLocks`; undefined where every part is in use, and then
 * the worker thread makes a table of its own.
 */
export function partForThread(): { buffer: SharedArrayBuffer; part: number } | undefined {
  const { buffer, ints } = views();
  for (let index = 1; index < PARTS; index++) {
    if (Atomics.compareExchange(ints, at(index, USED), 0, 1) === 0) return { buffer, part: index };
  }
  return undefined;
}

/** Once the thread given `given` (from `partForThread`) has ended: its part is cleared for another. */
export function partEnded(given: { part: number; ended?: boolean } | undefined): void {
  if (!given || !table || given.ended) return;
  given.ended = true;
  const { ints } = table;
  // Ended without `endsNow`'s answer (it ended by itself, or failed): the
  // descriptors it closed may have let go of any lock another thread holds.
  if (Atomics.load(ints, at(given.part, ENDING)) === 0) {
    for (let index = 0; index < PARTS; index++) {
      if (index !== given.part && Atomics.load(ints, at(index, USED)) !== 0 && holdsLocks(index)) Atomics.add(ints, at(index, LOST), 1);
    }
  }
  for (let word = 1; word < INTS; word++) Atomics.store(ints, at(given.part, word), 0);
  Atomics.store(ints, at(given.part, USED), 0);
}

const sameFile = (bigs: BigInt64Array, index: number, entry: number, file: File): boolean =>
  Atomics.load(bigs, index * BIGS + entry * 2) === file.dev && Atomics.load(bigs, index * BIGS + entry * 2 + 1) === file.ino;

/** Whether a lock is noted on `file` by any thread. */
function lockedOn(file: File): boolean {
  const { ints, bigs } = views();
  for (let index = 0; index < PARTS; index++) {
    if (Atomics.load(ints, at(index, USED)) === 0) continue;
    if (Atomics.load(ints, at(index, UNKNOWN)) > 0) return true;
    for (let entry = 0; entry < ENTRIES; entry++) {
      if (Atomics.load(ints, at(index, COUNTS + entry)) > 0 && sameFile(bigs, index, entry, file)) return true;
    }
  }
  return false;
}

/** Whether a thread other than this one is being ended. */
function endingElsewhere(): boolean {
  const { ints } = views();
  for (let index = 0; index < PARTS; index++) {
    if (index !== part && Atomics.load(ints, at(index, USED)) !== 0 && Atomics.load(ints, at(index, ENDING)) > 0) return true;
  }
  return false;
}

/** Whether a lock was refused because another thread is being ended: one to wait for (`untilNoneEnding`) rather than try again. */
export const endingThread = (error: unknown): boolean => (error as { endingThread?: unknown } | null | undefined)?.endingThread === true;

/**
 * How long a lock waits for a thread being ended (`untilNoneEnding`): twice
 * the longest bounded call a thread makes that its end cannot cut short (a
 * program it runs, 5 s). A thread still running then is in a call that may
 * never return, a read on a volume that does not answer, and the lock is
 * refused as a moment's refusal is once its waits are over.
 */
export const endingWait = { ms: 10_000 };

/**
 * Resolves true once no other thread is being ended, false where one still
 * is after `endingWait.ms`. A cancelled save stops waiting at once: the
 * signal's own error, within the 5 ms between two looks.
 */
export async function untilNoneEnding(signal?: Pick<AbortSignal, 'throwIfAborted'>): Promise<boolean> {
  if (!applies) return true;
  const until = performance.now() + endingWait.ms;
  for (;;) {
    signal?.throwIfAborted();
    if (!endingElsewhere()) return true;
    if (performance.now() >= until) return false;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

/** Whether any thread has a close under way, or is being ended (its descriptors are then closed). */
function closing(): boolean {
  const { ints } = views();
  for (let index = 0; index < PARTS; index++) {
    if (Atomics.load(ints, at(index, USED)) === 0) continue;
    if (Atomics.load(ints, at(index, CLOSING)) > 0 || Atomics.load(ints, at(index, ENDING)) > 0) return true;
  }
  return false;
}

const fileOf = (fs: Pick<CloseFs, 'fstatSync'>, fd: number): File | undefined => {
  try {
    const found = fs.fstatSync(fd, { bigint: true });
    return { dev: found.dev, ino: found.ino };
  } catch {
    return undefined;
  }
};

/** What this thread keeps open, to close once no lock is noted on its file. */
const keptHere: Array<{ fs: CloseFs; file: File; fd?: number; handle?: Handle }> = [];
let lookingAgain: ReturnType<typeof setTimeout> | undefined;

const add = (word: number, by: number): void => { Atomics.add(views().ints, at(part, word), by); };

/** Closes what this thread keeps whose file no lock is noted on now; looks again soon while it keeps any. */
function closeKeptHere(): void {
  for (let index = keptHere.length - 1; index >= 0; index--) {
    const kept = keptHere[index];
    add(CLOSING, 1);
    if (lockedOn(kept.file)) {
      add(CLOSING, -1);
      continue;
    }
    keptHere.splice(index, 1);
    if (kept.handle) {
      void kept.handle.close().catch(() => undefined).finally(() => { add(CLOSING, -1); add(KEPT, -1); });
      continue;
    }
    try {
      kept.fs.closeSync(kept.fd!);
    } catch {
      // It was this thread's to close, and nothing reads it.
    } finally {
      add(CLOSING, -1);
      add(KEPT, -1);
    }
  }
  if (keptHere.length > 0 && lookingAgain === undefined) {
    lookingAgain = setTimeout(() => { lookingAgain = undefined; closeKeptHere(); }, 20);
    (lookingAgain as { unref?(): void }).unref?.();
  }
}

/**
 * Notes a lock about to be taken in this thread on `file`, the file at the
 * database's path a moment before (undefined: not known), and answers what
 * notes it let go, once the lock is: `known` gives the file the lock is on
 * once it is held, where that can be told, and a lock on another file than
 * noted, or on one not known, counts for every file. Refused for now
 * (`momentary`) while a close is under way in this process.
 */
export function noteLockHeld(file: File | undefined): { known(found: File | undefined): void; release(): void; lost(): boolean } {
  if (!applies) return { known: () => {}, release: () => {}, lost: () => false };
  const { ints, bigs } = views();
  // Read before the lock is noted: a thread that ends after this may have let it go.
  const lostBefore = Atomics.load(ints, at(part, LOST));
  let entry = -1;
  for (let index = 0; file && index < ENTRIES; index++) {
    if (Atomics.load(ints, at(part, COUNTS + index)) > 0 && sameFile(bigs, part, index, file)) {
      entry = index;
      break;
    }
  }
  for (let index = 0; file && entry < 0 && index < ENTRIES; index++) {
    if (Atomics.load(ints, at(part, COUNTS + index)) !== 0) continue;
    Atomics.store(bigs, part * BIGS + index * 2, file.dev);
    Atomics.store(bigs, part * BIGS + index * 2 + 1, file.ino);
    entry = index;
  }
  const word = entry < 0 ? UNKNOWN : COUNTS + entry;
  // Noted first, then the closes looked at: a close that looked before this was noted is still under way.
  add(word, 1);
  // A close in another thread takes microseconds, so it is waited for, for up
  // to 50 ms; one of this thread's own is under way only across an await,
  // which a wait here would hold up, and is refused at once. A thread being
  // ended (`endsNow`) can take longer, its current call being one that
  // cannot be cut short: the caller waits for its end between its attempts
  // (`endingThread`, `untilNoneEnding`), for up to `endingWait.ms`, and makes
  // its checks again. Such a wait is never one the
  // ended thread waits for in turn: it is marked to be ended only once no
  // other thread has a lock noted, and a mark set while one has is taken off
  // at once.
  for (let tries = 0; closing(); tries++) {
    if (Atomics.load(ints, at(part, CLOSING)) > 0 || Atomics.load(ints, at(part, ENDING)) > 0) {
      add(word, -1);
      throw Object.assign(new Error('A descriptor of a database is being closed in this process.'), { momentary: true });
    }
    if (tries >= 50) {
      add(word, -1);
      throw endingElsewhere()
        ? Object.assign(new Error('A descriptor of a database is being closed in this process.'), { momentary: true, endingThread: true })
        : Object.assign(new Error('A descriptor of a database is being closed in this process.'), { momentary: true });
    }
    Atomics.wait(pause ??= new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
  }
  let unknown = false;
  let released = false;
  return {
    known(found) {
      if (released || unknown || (found && file && found.dev === file.dev && found.ino === file.ino)) return;
      unknown = true;
      add(UNKNOWN, 1);
    },
    release() {
      if (released) return;
      released = true;
      add(word, -1);
      if (unknown) add(UNKNOWN, -1);
      closeKeptHere();
    },
    // Whether a thread of this process ended without being asked while it was noted (`partEnded`).
    lost: () => Atomics.load(ints, at(part, LOST)) !== lostBefore
  };
}

/** Closes `fd`; where a lock is noted on its file, keeps it, to close once none is. */
export function closeHere(fs: CloseFs, fd: number): void {
  if (!applies) {
    fs.closeSync(fd);
    return;
  }
  // The close noted first, then the locks looked at (see noteLockHeld).
  add(CLOSING, 1);
  try {
    const file = fileOf(fs, fd);
    if (file && lockedOn(file)) {
      keptHere.push({ fs, file, fd });
      add(KEPT, 1);
    } else {
      fs.closeSync(fd);
    }
  } finally {
    add(CLOSING, -1);
  }
  if (keptHere.length > 0) closeKeptHere();
}

/** Closes `handle`; where a lock is noted on its file, keeps it, to close once none is. */
export async function closeHandleHere(fs: CloseFs, handle: Handle): Promise<void> {
  if (!applies) return handle.close();
  add(CLOSING, 1);
  const file = fileOf(fs, handle.fd);
  if (file && lockedOn(file)) {
    keptHere.push({ fs, file, handle });
    add(KEPT, 1);
    add(CLOSING, -1);
    closeKeptHere();
    return;
  }
  try {
    await handle.close();
  } finally {
    add(CLOSING, -1);
  }
}

/** How many descriptors and handles this thread keeps open for now; read by tests. */
export const keptOpen = (): number => (applies && table ? Atomics.load(table.ints, at(part, KEPT)) : 0);

/**
 * Whether a thread other than the one given `given` has a lock noted. A
 * thread that ends closes every descriptor it opened, whichever file it opened
 * since it was looked at, and with one of a locked file that lock; a lock of
 * its own ends with it.
 */
function lockedByOthers(given: { part: number }): boolean {
  const { ints } = views();
  for (let index = 0; index < PARTS; index++) {
    if (index !== given.part && Atomics.load(ints, at(index, USED)) !== 0 && holdsLocks(index)) return true;
  }
  return false;
}

/** Whether the part at `index` has a lock noted. */
function holdsLocks(index: number): boolean {
  const { ints } = views();
  if (Atomics.load(ints, at(index, UNKNOWN)) > 0) return true;
  for (let entry = 0; entry < ENTRIES; entry++) {
    if (Atomics.load(ints, at(index, COUNTS + entry)) > 0) return true;
  }
  return false;
}

/**
 * Whether the thread given `given` (`partForThread`) can be ended now. Where
 * it can, no lock is taken in this process from then until it has ended
 * (`partEnded`): one taken before the thread closes its descriptors could be
 * let go by them.
 */
export function endsNow(given: { part: number; ended?: boolean } | undefined): boolean {
  if (!given || !table || given.ended) return true;
  const { ints } = table;
  // Marked first, then the locks looked at (see noteLockHeld): a lock noted before the mark is seen here,
  // and one after it waits for the thread's end (`untilNoneEnding`).
  Atomics.store(ints, at(given.part, ENDING), 1);
  if (!lockedByOthers(given)) return true;
  Atomics.store(ints, at(given.part, ENDING), 0);
  return false;
}

/**
 * Resolves once the thread given `given` can be ended (`endsNow`); a lock
 * taken from then until it has ended waits for that end (`untilNoneEnding`). A lock another thread holds is a
 * save's, which its own limits end.
 */
export async function untilItEnds(given: { part: number } | undefined): Promise<void> {
  while (!endsNow(given)) await new Promise(resolve => setTimeout(resolve, 20));
}
