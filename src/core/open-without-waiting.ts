import { DEFAULT_INVOCATION_TIMEOUT_MS } from './rpc';

type NodeFs = typeof import('fs');

/**
 * How long an open refused for waiting is tried again. Linux refuses the
 * no-wait open of a regular file with EAGAIN while another program holds a
 * lease on it, and breaks such a lease after 45 seconds unless configured
 * otherwise. The limit ends before the host stops waiting for the call that
 * opens, so the call still reports why it failed; a call that makes several
 * opens gives them one deadline (openRetryDeadline).
 */
const OPEN_RETRY_LIMIT_MS = DEFAULT_INVOCATION_TIMEOUT_MS - 10_000;
const OPEN_RETRY_INTERVAL_MS = 5;

/**
 * Read-only open flags that do not wait in open(2), and with `noFollow` do not
 * follow a link at the name (O_NONBLOCK and O_NOFOLLOW are POSIX only).
 */
function readWithoutWaiting(fs: Pick<NodeFs, 'constants'>, noFollow = false): number {
  return fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (noFollow ? fs.constants.O_NOFOLLOW ?? 0 : 0);
}

/** The moment, on performance.now()'s clock, after which the opens of one call are no longer tried again. */
export function openRetryDeadline(): number {
  return performance.now() + OPEN_RETRY_LIMIT_MS;
}

function refusedForWaiting(error: unknown): boolean {
  const code = (error as { code?: string } | undefined)?.code;
  return code === 'EAGAIN' || code === 'EWOULDBLOCK';
}

function heldByAnotherProgram(error: unknown): Error {
  return Object.assign(
    new Error(
      'another program holds the file and has not let it be opened in time; '
      + 'try again once that program has closed it',
      { cause: error }
    ),
    { code: (error as { code?: string }).code }
  );
}

/**
 * Open a file for reading with an open(2) that does not wait. While the open
 * of a regular file is refused for waiting, it is tried again every few
 * milliseconds, never with an open that waits.
 */
export async function openForReading(
  fs: Pick<NodeFs, 'constants' | 'promises'>,
  filePath: string,
  deadline = openRetryDeadline()
): Promise<import('fs/promises').FileHandle> {
  for (;;) {
    try {
      return await fs.promises.open(filePath, readWithoutWaiting(fs));
    } catch (error) {
      if (!refusedForWaiting(error) || !(await fs.promises.stat(filePath)).isFile()) throw error;
      if (performance.now() >= deadline) throw heldByAnotherProgram(error);
    }
    await new Promise((resolve) => setTimeout(resolve, OPEN_RETRY_INTERVAL_MS));
  }
}

/**
 * openForReading for synchronous callers; the pause between tries blocks the
 * calling thread. `noFollow`: a link at the name is not followed.
 */
export function openForReadingSync(
  fs: Pick<NodeFs, 'constants' | 'openSync' | 'statSync'>,
  filePath: string,
  deadline = openRetryDeadline(),
  noFollow = false
): number {
  for (;;) {
    try {
      return fs.openSync(filePath, readWithoutWaiting(fs, noFollow));
    } catch (error) {
      if (!refusedForWaiting(error) || !fs.statSync(filePath).isFile()) throw error;
      if (performance.now() >= deadline) throw heldByAnotherProgram(error);
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, OPEN_RETRY_INTERVAL_MS);
  }
}
