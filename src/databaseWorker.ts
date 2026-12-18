/**
 * Database Worker Thread
 *
 * Runs SQLite operations in a separate thread using sql.js WebAssembly.
 * Communicates with the extension host via a message-based protocol.
 */

import { parentPort } from "./platform/threadPool";
import { processProtocolMessage } from "./core/rpc";
import { createWorkerEndpoint } from "./core/sqlite-db";
import type { DatabaseInitConfig } from "./core/types";
import { adoptRuntimeKnowledge, knowledgeHere, runtimeWriteLock, type RuntimeKnowledge } from "./runtimeWriteLock";
import { stagingFolders } from "./atomicDatabaseWrite";
import { noteChildrenIn, saveChild } from "./saveChildHost";

// ============================================================================
// Worker Logging
// ============================================================================

/**
 * Send a log message to the host via RPC.
 * Falls back to console if no parent port is available.
 */
function log(level: 'log' | 'warn' | 'error', ...args: unknown[]) {
  if (parentPort) {
    parentPort.postMessage({ kind: 'log', level, args: args.map(a => a instanceof Error ? a.message : a) }, []);
  } else {
    console[level](...args);
  }
}

// ============================================================================
// Worker Initialization
// ============================================================================

log('log', '[DatabaseWorker] Starting...');

// Create the endpoint that handles database operations
const databaseEndpoint = createWorkerEndpoint(log);

// A save made in this thread takes SQLite's lock through the bundled runtime.
// This thread has its own copy of what is known of it (runtimeWriteLock.ts):
// the extension host names the runtime with each open (`writeLockRuntime`)
// and gives what it knows with each save, and the save's result takes back
// what the save learned. The extension host, not this thread, starts the
// runtime in the background: this thread's timers end with it.
runtimeWriteLock.startsInBackground = false;
// What a save's child says goes to the output channel (saveChildHost.ts).
saveChild.log = message => log('warn', message);
// So does what the runtime says about a save made in this thread: a file
// beside the database it replaced, folders it did not hold (runtimeWriteLock.ts).
runtimeWriteLock.log = message => log('warn', message);
// The thread that made this one ends its children once it has ended (childrenOfWorker).
if (!import.meta.env?.VSCODE_BROWSER_EXT) noteChildrenIn((require('worker_threads') as typeof import('worker_threads')).workerData);

type Method = (...args: unknown[]) => unknown;
const endpointMethods = databaseEndpoint as unknown as Record<string, Method>;
// The methods the extension host calls: the endpoint's, looked up at each
// call (the endpoint wraps each on first use), with the open and the save
// carrying the runtime's state.
const methods: Record<string, Method> = {};
for (const name of Object.keys(databaseEndpoint)) {
  methods[name] = (...args) => endpointMethods[name](...args);
}
methods.initializeDatabase = (filename, config) => {
  const runtime = (config as DatabaseInitConfig | undefined)?.writeLockRuntime;
  runtimeWriteLock.binary = typeof runtime === 'string' ? runtime : null;
  // Where a save's snapshot may be staged, as the extension host has it.
  stagingFolders.storage = (config as DatabaseInitConfig | undefined)?.stagingFolder;
  return endpointMethods.initializeDatabase(filename, config);
};
// What the last save learned of the runtime, when that changed what it was
// given; nothing otherwise, so that what the extension host learned since is
// not overwritten with what it gave.
let learnedInLastSave: RuntimeKnowledge | undefined;
methods.writeToFile = async (path, cancellation, knowledge, expected) => {
  if (knowledge) adoptRuntimeKnowledge(knowledge as RuntimeKnowledge);
  const before = JSON.stringify(knowledgeHere());
  learnedInLastSave = undefined;
  let written: unknown;
  try {
    written = await endpointMethods.writeToFile(path, cancellation, knowledge, expected);
  } finally {
    const after = knowledgeHere();
    learnedInLastSave = JSON.stringify(after) === before ? undefined : after;
  }
  return learnedInLastSave ? { ...(written as object | undefined), runtime: learnedInLastSave } : written;
};
// After a save that failed: what it learned of the runtime.
methods.runtimeLearned = () => learnedInLastSave;

// ============================================================================
// Message Handler
// ============================================================================

/**
 * The worker exposes these methods to the extension host:
 *
 * - initializeDatabase: Load database from binary content
 * - runQuery: Execute SQL statements
 * - exportDatabase: Serialize database to binary
 */
if (parentPort) {
  /**
   * Handle incoming messages from the extension host.
   * Uses the IPC protocol for request/response communication.
   */
  parentPort.on('message', (envelope: unknown) => {
    // Process RPC messages and dispatch to endpoint methods
    const wasHandled = processProtocolMessage(
      envelope,
      methods,
      (response, transfer?: Transferable[]) => {
        if (transfer) {
          parentPort!.postMessage(response, transfer as any[]);
        } else {
          parentPort!.postMessage(response, []);
        }
      }
    );

    // Log unhandled messages for debugging
    if (!wasHandled) {
      const msg = envelope as { kind?: string };
      if (msg?.kind !== 'result') {
        log('warn', '[DatabaseWorker] Unrecognized message:', msg?.kind);
      }
    }
  });

  /**
   * Handle port errors.
   */
  parentPort.on('error', (err: Error) => {
    log('error', '[DatabaseWorker] Port error:', err.message);
  });

  log('log', '[DatabaseWorker] Ready for connections');
} else {
  console.error('[DatabaseWorker] No parent port - invalid execution context');
}
