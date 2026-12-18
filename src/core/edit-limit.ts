/**
 * An edit run again without the limit each edit statement has
 * (max(30 s, queryTimeout)), when the user asks for that after the edit
 * stopped at the limit. The engines then give its statements this limit
 * instead, and stop them when the user cancels.
 */
import { isInvocationTimeoutError } from './rpc';

/** The limit of an edit statement run without one: a day, which a timer can still hold. */
export const NO_EDIT_LIMIT_MS = 86_400_000;

/** The WebAssembly endpoint's methods that change the database, which the host sends with its moment or without the limit. */
export const EDIT_METHODS_WITHOUT_LIMIT: ReadonlySet<string> = new Set([
  'undoModification', 'redoModification', 'applyModifications', 'discardModifications',
  'updateCell', 'replaceOversizedCell', 'updateCellBatch', 'insertRow', 'insertRowWithHistory',
  'insertRowsWithHistory', 'insertRowBatch', 'deleteRows', 'deleteColumns', 'addColumn',
  'createTable', 'createView', 'editView', 'dropView'
]);

/** What an edit run without the limit carries through the calls it makes. */
export interface LiftedEditLimit {
  readonly timeoutMs: number;
  /** Aborted when the user cancels the edit. */
  readonly signal: AbortSignal;
}

interface Scope {
  getStore(): LiftedEditLimit | undefined;
  run<T>(store: LiftedEditLimit, operation: () => T): T;
}

/**
 * The calls made for an edit run without the limit, in the extension host on
 * the desktop. VS Code for the Web runs the engine in its own thread, where a
 * statement cannot be cancelled while it runs, so the edit is not offered there.
 */
export const editLimitScope: Scope | undefined = import.meta.env?.VSCODE_BROWSER_EXT
  ? undefined
  : new (require('async_hooks') as typeof import('async_hooks')).AsyncLocalStorage<LiftedEditLimit>();

/** The lifted limit of the edit this call is made for, if it is one. */
export function liftedEditLimit(): LiftedEditLimit | undefined {
  return editLimitScope?.getStore();
}

/**
 * An edit's call in the WebAssembly engine's worker thread: either one the
 * user runs again without a time limit, which their Cancel stops, or one the
 * extension host waits for until a moment it gives.
 */
export interface EditCall {
  /** Set by the user's Cancel of an edit run without a time limit. */
  readonly cancellation?: Int32Array;
  /** When the host stops waiting for the call (Date.now()), and how long that was from when it sent it. */
  readonly until?: { readonly at: number; readonly afterMs: number };
}

/**
 * The calls of an edit in the WebAssembly engine's worker thread. Other calls
 * the thread takes while an edit waits are outside it, and keep their limits.
 */
export const editCallScope: {
  getStore(): EditCall | undefined;
  run<T>(store: EditCall, operation: () => T): T;
  exit<T>(operation: () => T): T;
} | undefined = import.meta.env?.VSCODE_BROWSER_EXT
  ? undefined
  : new (require('async_hooks') as typeof import('async_hooks')).AsyncLocalStorage<EditCall>();

/**
 * Runs `operation` outside the edit's call: the rollback that ends a stopped
 * edit is neither stopped by its Cancel nor held to the host's wait.
 */
export function outsideEditCall<T>(operation: () => T): T {
  return editCallScope ? editCallScope.exit(operation) : operation();
}

// The WebAssembly engine words a failed statement "Query failed: ...", and the
// native worker names the request a message came from, "[runSingle] ...",
// which the host may follow with a zero-width space.
const STOPPED_AT_LIMIT = /^(?:Query failed: )?(?:\[[A-Za-z]+\]\u200B? )?Query execution timed out after (\d+)ms$/;

/**
 * The limit, in milliseconds, at which an engine stopped an edit's statement
 * and rolled the edit back: the engines' own message, here or in a cause. Not
 * a host timer's (InvocationTimeoutError): the engine may still be running it.
 */
export function editLimitReached(error: unknown): number | undefined {
  for (let at = error, depth = 0; at !== null && typeof at === 'object' && depth < 8; at = (at as { cause?: unknown }).cause, depth++) {
    if (isInvocationTimeoutError(at)) return undefined;
    const found = STOPPED_AT_LIMIT.exec(String((at as { message?: unknown }).message));
    if (found) return Number(found[1]);
  }
  return undefined;
}
