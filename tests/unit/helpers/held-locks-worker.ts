import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { parentPort, workerData } from 'node:worker_threads';
import { createDatabaseEngine } from '../../../src/core/sqlite-db';
import { keptIfSecondName } from '../../../src/core/journal-name';
import { closeHandleHere, closeHere } from '../../../src/heldLocks';
import { lockHere } from '../../../src/pagedWritableSave';
import { accessEntryTools, letsInMoreThan } from '../../../src/posixAccessEntries';
import { noteChildrenIn } from '../../../src/saveChildHost';

// As the extension's worker thread starts: what the thread that made it hands it.
noteChildrenIn(workerData);

/** Programs that read every list as empty, by descriptor. */
accessEntryTools.use = { readsByDescriptor: true, read: (files) => files.map(() => []), write: () => true };

/** A save's lock this thread holds until it is told to let it go. */
let held: { release(): void } | undefined;
/** A document's engine this thread holds open until it is ended. */
let document: unknown;

parentPort!.on('message', async ({ route, database, snapshot, seconds }: { route: string; database: string; snapshot: string; seconds?: number }) => {
  try {
    if (route === 'lock') {
      // A save's lock in this thread, never let go: the thread is ended holding it.
      lockHere(database);
    } else if (route === 'hold') {
      // A save's lock, and a descriptor of its file that this thread then keeps.
      held = lockHere(database);
      closeHere(fs, fs.openSync(database, 'r'));
    } else if (route === 'open') {
      // A document opened page by page: its file is held open until the thread is ended.
      document = await createDatabaseEngine({ content: null, filePath: database, maxSize: 0, readOnlyMode: true, pagedOpenThresholdBytes: 1, allowPagedFallback: true } as Parameters<typeof createDatabaseEngine>[0]);
    } else if (route === 'second') {
      // A second name of the database at its journal's name, met by a look at that name.
      const name = `${database}-journal`;
      fs.linkSync(database, name);
      if (keptIfSecondName(fs, fs.openSync(name, 'r'), name) === undefined) throw new Error('not taken for a second name');
    } else if (route === 'let go') {
      held?.release();
      held = undefined;
    } else if (route === 'keep') {
      closeHere(fs, fs.openSync(database, 'r'));
    } else if (route === 'wait') {
      // A program this thread waits for: a call its end cannot cut short.
      parentPort!.postMessage({ done: true });
      spawnSync('/bin/sleep', [String(seconds)]);
    } else if (route === 'churn') {
      // Closes under way, through both kinds, until the thread is ended.
      parentPort!.postMessage({ done: true });
      for (;;) {
        closeHere(fs, fs.openSync(database, 'r'));
        void closeHandleHere(fs, await fs.promises.open(database, 'r'));
      }
    } else if (route === 'entries') {
      const found = fs.statSync(database, { bigint: true });
      const fd = fs.openSync(snapshot, 'r');
      try {
        letsInMoreThan(fs, { path: database, dev: found.dev, ino: found.ino }, { fd, path: snapshot });
      } finally {
        fs.closeSync(fd);
      }
    } else {
      const opened = await createDatabaseEngine({ content: null, filePath: database, maxSize: 0, readOnlyMode: true, pagedOpenThresholdBytes: route === 'paged' ? 1 : 2 ** 30, allowPagedFallback: route === 'paged' } as Parameters<typeof createDatabaseEngine>[0]);
      await (opened.operations as unknown as { shutdown(): unknown }).shutdown();
    }
    parentPort!.postMessage({ done: true });
  } catch (error) {
    parentPort!.postMessage({ error: String((error as Error)?.stack ?? error) });
  }
});
