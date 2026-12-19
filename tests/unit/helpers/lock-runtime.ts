import fs from 'node:fs';
import path from 'node:path';
import { runtimeWriteLock } from '../../../src/runtimeWriteLock';
import { nativeBinaryPathFor } from '../../../src/nativeRuntime';

// A save takes SQLite's lock through the bundled runtime where one is bundled
// for this platform, as in the editor (src/runtimeWriteLock.ts). This sets it
// for saves made in the test's own process; a WebAssembly save in a worker
// thread gets it from the open (`writeLockRuntime`), and what the test's
// process knows of it with each save, which save_lock_worker.test.ts covers
// through the built worker. Nothing here starts it in the background: a
// test's first save starts it, as a save made before any start would.
// SQLITE_EXPLORER_TEST_LOCK_RUNTIME=0 has it taken in the test's own process,
// as where none is; save_lock_runtime_fallback.test.ts covers that path in
// every run. Imported by vscode_mock_setup.ts and by the save tests that run
// without it.
if (process.env.SQLITE_EXPLORER_TEST_LOCK_RUNTIME !== '0') {
    const binary = nativeBinaryPathFor(path.resolve(__dirname, '..', '..', '..'), 'save');
    if (binary !== null && fs.existsSync(binary)) runtimeWriteLock.binary = binary;
}

/**
 * Has the bundled runtime read a directory through a descriptor (`empty`) for the rest of the test,
 * also where the run takes the lock in its own process (SQLITE_EXPLORER_TEST_LOCK_RUNTIME=0).
 */
export function withBundledRuntime(t: { after: (done: () => void) => void }): void {
    if (runtimeWriteLock.binary !== null) return;
    const binary = nativeBinaryPathFor(path.resolve(__dirname, '..', '..', '..'), 'save');
    if (binary === null || !fs.existsSync(binary)) throw new Error('No runtime is bundled for this platform.');
    runtimeWriteLock.binary = binary;
    t.after(() => { runtimeWriteLock.binary = null; });
}

// A save's SQLite work that the runtime does not do runs in a child, for every test file that loads this (helpers/save-child.ts).
require('./save-child');

// A save's helper process runs through a mock of `spawnSync` where a test has one in place (helpers/helper-process.ts).
require('./helper-process');
