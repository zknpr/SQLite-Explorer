import { Worker } from 'node:worker_threads';

/**
 * Opens the write end of the pipe at `pipePath`, from another thread,
 * whenever a reader holds it open. `opened()` tells whether that ever
 * happened.
 */
export function startPipeWriter(pipePath: string): { opened(): boolean; stop(): Promise<number> } {
  const flags = new Int32Array(new SharedArrayBuffer(8));
  const worker = new Worker(`
    const { workerData } = require('node:worker_threads');
    const fs = require('node:fs');
    const flags = new Int32Array(workerData.flags);
    Atomics.wait(flags, 1, 0, 500);
    while (Atomics.load(flags, 1) === 0) {
      try {
        const fd = fs.openSync(workerData.pipePath, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK);
        Atomics.store(flags, 0, 1);
        Atomics.wait(flags, 1, 0, 200);
        fs.closeSync(fd);
      } catch {}
      Atomics.wait(flags, 1, 0, 20);
    }
  `, { eval: true, execArgv: [], workerData: { pipePath, flags: flags.buffer } });
  return {
    opened: () => Atomics.load(flags, 0) === 1,
    stop: () => { Atomics.store(flags, 1, 1); Atomics.notify(flags, 1); return worker.terminate(); }
  };
}
