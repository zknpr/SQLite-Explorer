/**
 * Database Document Model
 *
 * Represents a SQLite database as a VS Code CustomDocument.
 * Handles document lifecycle, modification tracking, and persistence.
 */

import type { TelemetryReporter } from '@vscode/extension-telemetry';
import type { DatabaseViewerProvider } from './editorController';

import * as vsc from 'vscode';

import { ConfigurationSection, FullExtensionId, getMaxUndoMemoryBytes } from './config';
import { Disposable } from './lifecycle';
import { cancelTokenToAbortSignal, getUriParts, generateDatabaseDocumentKey, maskCredentials } from './helpers';
import { HostBridge } from './hostBridge';
import type {
  DatabaseConnectionBundle,
  EstablishedDatabaseConnection
} from './connectionTypes';
import { DocumentRegistry } from './documentRegistry';

import { createDatabaseConnection } from './workerFactory';
import { getMaximumFileSizeBytes } from './config';
import { DatabaseFileSizeLimitError } from './databaseFileSizeLimit';
import { GlobalOutputChannel } from './main';

import { ModificationTracker, type BackupLocation } from './core/undo-history';
import { readForeignKeysEnforced, reconcileRestoredDatabase, revertDatabaseToSaved } from './core/restore-reconciler';
import { isInvocationTimeoutError } from './core/rpc';
import { type DatabaseConnectionInvalidatedError, isDatabaseConnectionInvalidatedError } from './core/database-connection-invalidated';
import type { LabeledModification, DatabaseOperations, SaveDestination } from './core/types';
import { LoggingDatabaseOperations } from './loggingDatabaseOperations';
import { editLimitReached, editLimitScope, NO_EDIT_LIMIT_MS } from './core/edit-limit';
import { plainErrors, plainNotificationText } from './notificationText';
import { databaseReadLocation, folderBeforeRead, identityOf, looksOf, lookUp, type DatabaseReadLocation, type FolderLooks } from './fileReplacementConfirmation';
import { SAVE_AS_CHANGED, TARGET_CHANGED } from './fileReplacementMetadata';
import {
  assertNothingBesideNewDestination,
  captureWorkspaceFileGeneration,
  DESTINATION_READ_CAP_BYTES,
  replaceWorkspaceFile
} from './atomicWorkspaceWrite';
import { PAGED_FILE_CHANGED_MESSAGE } from './pagedWritableSave';
import { assertFolderKept, holdFolder, isFolderRefusal, othersMayChange, type HeldFolder } from './folderAccess';

// ============================================================================
// Types
// ============================================================================

/**
 * Modification entry with display label.
 */
export type DocumentModification = LabeledModification;

interface DocumentEdit {
  readonly label: string;
  undo(): void | Promise<void>;
  redo(): void | Promise<void>;
}

/** Database content change, optionally tied to the history entry just applied. */
export interface DocumentContentChange {
  readonly modification?: DocumentModification;
  /** Whether history applied the entry forward or restored its prior state. */
  readonly modificationDirection?: 'forward' | 'undo';
  /** The whole live database was replaced, so every open schema document is stale. */
  readonly invalidateAllViewDocuments?: boolean;
}

/**
 * Narrow state exposed only through the non-production desktop test API.
 * It observes lifecycle decisions without giving tests an alternate mutation path.
 */
export interface DesktopTestDocumentState {
  referenceCount: number;
  engineKind: 'native' | 'wasm';
  storage: 'native' | 'memory' | 'paged';
  readOnly: boolean;
  dirty: boolean;
  workerDisposeRequested: boolean;
  resolvedEditorCount: number;
}

// ============================================================================
// Environment Detection
// ============================================================================

/** Reference to the running extension */
const CurrentExtension = vsc.extensions.getExtension(FullExtensionId);

/** Running on local machine (not remote) */
const IsLocalMode = !vsc.env.remoteName;

/** Running inside the browser extension host used by VS Code for Web */
const IsBrowserExtensionHost = !!import.meta.env?.VSCODE_BROWSER_EXT;

/** Running on remote with workspace extension */
export const IsRemoteWorkspaceMode =
  !!vsc.env.remoteName &&
  CurrentExtension?.extensionKind === vsc.ExtensionKind.Workspace;

/** Editor supports read-write operations */
export const SupportsWriteMode = IsLocalMode || IsRemoteWorkspaceMode || IsBrowserExtensionHost;

// ============================================================================
// Configuration
// ============================================================================

/** Maximum modifications to track */
const MODIFICATION_LIMIT = 100;

/**
 * Get auto-commit setting from configuration.
 */
export function isAutoCommitEnabled(): boolean {
  const config = vsc.workspace.getConfiguration(ConfigurationSection);
  const setting = config.get<string>('instantCommit', 'never');
  // Deliberately configuration-only: the settings modal is a boolean toggle
  // for always/never and cannot represent the remote-only third state.
  return setting === 'always' || (setting === 'remote-only' && IsRemoteWorkspaceMode);
}

/**
 * Get maximum undo memory from configuration.
 */
/** A file's device and number. */
type Installed = { dev: bigint; ino: bigint };

const PAGED_REOPEN_FAILED = 'Database was saved, but its page-on-demand session could not be reopened. '
  + 'Reload the document before making more edits.';

/**
 * The error of a save that left its file at the path but could not reopen
 * the document on it: `otherwise`, unless the path leads to another file
 * than the one just saved (PAGED_FILE_CHANGED_MESSAGE, from the reopen).
 */
function reopenFailed(error: unknown, otherwise: string): Error {
  // A reopen refused for the folder at the path says so itself.
  if (isFolderRefusal(error)) return error;
  return new Error(error instanceof Error && error.message === PAGED_FILE_CHANGED_MESSAGE
    ? 'The database was saved, but its path now leads to another file than the one just saved. Reload opens the file there now.'
    : otherwise, { cause: error });
}

/** A reopen that followed its file's folder and found another folder there when it opened. */
const FOLDER_MOVED_AGAIN = "The database's folder moved again while it was being opened; try again.";

/**
 * The documents of each folder (by its URI) whose refusal by
 * `assertFolderKept` is being shown: one notification for a folder at a time.
 */
const folderNotices = new Map<string, Set<DatabaseDocument>>();

/**
 * When the notification for a folder was last shown or closed, for each state
 * it was shown in: by the folder's URI, whether Save As was offered and the
 * folder at the path.
 */
const folderNoticesShown = new Map<string, number>();

/** How long a save VS Code asks for says nothing more for the same folder in the same state, and the clock it reads. */
export const folderNoticeQuiet = { ms: 60_000, now: () => Date.now() };

/** How often VS Code has called the Undo and Redo of an edit of a document's current history, read by the desktop tests. */
export const historyCallbacksCalled = { undoCalls: 0, redoCalls: 0 };

/**
 * The desktop tests answer the question whether to run an edit again without
 * a time limit, and press the Cancel of the notification it then runs under,
 * through this. Unset, the question is VS Code's modal dialog.
 */
export const runAgainForTests: { answers?: Array<string | undefined>; asked: string[]; cancelAfterMs?: number } = { asked: [] };

/** Refuse materialization when a paged document cannot reach the local streaming writer. */
function pagedNonFilePersistenceError(): Error {
  return new Error(vsc.l10n.t(
    'Page-on-demand databases cannot be saved to non-file providers because they do not offer ' +
    'the required streaming path. Save locally, then copy the file.'
  ));
}

/**
 * Show a warning without waiting for it. A notification without actions
 * settles only when the user dismisses it, and callers hold a document barrier.
 */
function showWarningWithoutWaiting(message: string, logPrefix: string): void {
  try {
    void Promise.resolve(vsc.window.showWarningMessage(plainNotificationText(message))).catch(error => {
      GlobalOutputChannel?.appendLine(`[${logPrefix}] ${error instanceof Error ? error.message : String(error)}`);
    });
  } catch (error) {
    GlobalOutputChannel?.appendLine(`[${logPrefix}] ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** A provider's address can carry credentials in its authority or query (maskCredentials). */
function tellWorkspaceSave(message: string): void {
  GlobalOutputChannel?.appendLine(`[Save] ${maskCredentials(message)}`);
}

function logWorkspaceSaveWarning(message: string, error: unknown): void {
  const reason = error === undefined ? '' : ` (${maskCredentials(error instanceof Error ? error.message : String(error))})`;
  GlobalOutputChannel?.appendLine(`[Save] ${message}${reason}`);
}

/**
 * Writes a failed workspace save's error and the errors it came from, which the
 * message shown leaves out. A provider's text goes to the channel without the
 * credentials it may carry (maskCredentials).
 */
function logWorkspaceSaveFailure(error: unknown): void {
  for (let depth = 0, at = error; at !== undefined && depth < 5; depth++, at = at instanceof Error ? at.cause : undefined) {
    GlobalOutputChannel?.appendLine(`[Save] ${depth ? 'Caused by' : 'Not saved'}: ${maskCredentials(at instanceof Error ? at.message : String(at))}`);
  }
}

function isSaveCancellation(error: unknown): boolean {
  // VS Code's RPC revives errors without their original class prototype.
  return error instanceof vsc.CancellationError
    || (error instanceof Error && error.name === 'Canceled' && error.message === 'Canceled');
}

/** Apply the document's SQL logging decorator consistently across reconnects. */
function withSqlLogging(
  databaseOps: DatabaseOperations,
  filename: string,
  outputChannel: vsc.OutputChannel | null | undefined
): DatabaseOperations {
  return outputChannel
    ? new LoggingDatabaseOperations(databaseOps, filename, outputChannel)
    : databaseOps;
}

type DatabaseConnectionFactory = () => Promise<DatabaseConnectionBundle>;

interface OpenedDocumentConnection {
  openedFrom: DatabaseReadLocation | undefined;
  /** The folder of `openedFrom`, held since before the read (`folderBeforeRead`). */
  heldFolder?: HeldFolder;
  /** The path the connection was opened at: the document's own, or where a backup found its file. */
  openedAt: string;
  connectionState: EstablishedDatabaseConnection;
  workerMethods: DatabaseConnectionBundle['workerMethods'];
  tracker: ModificationTracker<DocumentModification> | null;
  autoCommit: boolean;
  forceReadOnlyOnReconnect: boolean;
  engineKind: 'native' | 'wasm';
  /** PRAGMA foreign_keys of a WebAssembly connection once it is open (and restored). */
  foreignKeysOff: boolean;
}

type InitialConnectionFactory = (cancellation?: vsc.CancellationToken) => Promise<OpenedDocumentConnection>;
type DisconnectedDocumentConnection = {
  databaseOps?: undefined;
  isReadOnly: true;
  storage?: undefined;
  recoveredView?: undefined;
  besideRefused?: undefined;
  throughLink?: undefined;
  fileSystemReadOnly?: undefined;
  walFramesUnread?: undefined;
};

// ============================================================================
// Document Class
// ============================================================================

/**
 * Database document implementation.
 *
 * Implements VS Code's CustomDocument for SQLite databases.
 * Manages:
 * - Database connection lifecycle
 * - Modification tracking and undo/redo
 * - Save, save-as, and revert operations
 * - Hot exit backup/restore
 */
export class DatabaseDocument extends Disposable implements vsc.CustomDocument {
  /** Unique document key for registry lookup */
  readonly #documentKey: Promise<string>;

  /**
   * Factory method to create a DatabaseDocument.
   */
  static async create(
    viewerProvider: DatabaseViewerProvider,
    fileUri: vsc.Uri,
    openContext: vsc.CustomDocumentOpenContext,
    cancellation?: vsc.CancellationToken,
    knownDocumentKey?: string
  ): Promise<DatabaseDocument> {
    if (cancellation?.isCancellationRequested) throw new vsc.CancellationError();
    const { reporter, context: { extensionUri } } = viewerProvider;
    const documentKey = knownDocumentKey ?? await generateDatabaseDocumentKey(fileUri);
    const connectionFactory: DatabaseConnectionFactory = () => createDatabaseConnection(extensionUri, reporter);
    const initialConnectionFactory: InitialConnectionFactory = async cancellation => {
      if (cancellation?.isCancellationRequested) throw new vsc.CancellationError();
      const bundle = await connectionFactory();
      try {
        const opened = await DatabaseDocument.#initializeConnection(viewerProvider, fileUri, openContext, bundle, cancellation);
        if (cancellation?.isCancellationRequested) throw new vsc.CancellationError();
        return opened;
      } catch (error) {
        try { bundle.workerMethods[Symbol.dispose](); }
        catch (cleanupError) {
          throw new AggregateError([error, cleanupError], 'Opening the database failed and its worker could not be disposed');
        }
        throw error;
      }
    };
    let opened: OpenedDocumentConnection;
    try {
      opened = await initialConnectionFactory(cancellation);
    } catch (error) {
      if (!(error instanceof DatabaseFileSizeLimitError)) throw error;
      if (cancellation?.isCancellationRequested) throw new vsc.CancellationError();
      // VS Code retains a rejected custom-document creation promise, including
      // after close/reopen. Register a real disconnected document for a settings
      // refusal so Retry can open a fresh worker without changing resource identity.
      return new DatabaseDocument(
        viewerProvider, fileUri, null, isAutoCommitEnabled(), { isReadOnly: true },
        undefined, connectionFactory, reporter, viewerProvider.forceReadOnly ?? false,
        documentKey, { factory: initialConnectionFactory, error }
      );
    }
    const document = new DatabaseDocument(
      viewerProvider, fileUri, opened.tracker, opened.autoCommit,
      opened.connectionState, opened.workerMethods, connectionFactory, reporter,
      opened.forceReadOnlyOnReconnect, documentKey
    );
    document.#pinUnsavedHistoryFor(opened.engineKind);
    document.#foreignKeysOff = opened.foreignKeysOff;
    document.#openedFrom = opened.openedFrom;
    document.#fileNow = opened.openedFrom?.file;
    document.#openedFolder = opened.openedFrom?.folder;
    document.#openedAt = opened.openedAt;
    document.#holdOpenedFolder(opened.heldFolder);
    if (opened.openedAt !== fileUri.fsPath) document.#sayMoved(opened.openedAt);
    return document;
  }

  /**
   * Where a hot-exit restore opens its file: where its backup found it away
   * from the document's own path (`location`), while the folder there is the
   * one the backup recorded and the folder at the own path is another; the
   * own path otherwise, as any open. Nothing held the folder across the
   * restart, so it is found again by that path and its identity only: a
   * folder renumbered by a remount, or gone, opens the own path as before.
   */
  static #restoredAt(fileUri: vsc.Uri, location: BackupLocation | undefined): vsc.Uri {
    if (location === undefined || fileUri.scheme !== 'file' || import.meta.env?.VSCODE_BROWSER_EXT) return fileUri;
    const path = require('node:path') as typeof import('node:path');
    if (lookUp(path.dirname(fileUri.fsPath)) === location.folder || lookUp(path.dirname(location.path)) !== location.folder) return fileUri;
    return vsc.Uri.file(location.path);
  }

  static async #initializeConnection(
    viewerProvider: DatabaseViewerProvider,
    fileUri: vsc.Uri,
    openContext: vsc.CustomDocumentOpenContext,
    connectionBundle: DatabaseConnectionBundle,
    cancellation?: vsc.CancellationToken
  ): Promise<OpenedDocumentConnection> {
    const configuredForceReadOnly = viewerProvider.forceReadOnly ?? false;
    let forceReadOnlyOnReconnect = configuredForceReadOnly;
    const { filename } = getUriParts(fileUri);
    const autoCommit = isAutoCommitEnabled();
    let tracker: ModificationTracker<DocumentModification> | null = null;
    let backupEngine: 'native' | 'wasm' | undefined;
    let unreadBackupReason: string | undefined;
    // Instant commit does not make a backup redundant: the setting may have
    // been switched on since, or the commit failed, and on WebAssembly the
    // backup is the only copy of the edits.
    if (typeof openContext.backupId === 'string') {
      const backupUri = vsc.Uri.parse(openContext.backupId);
      const backupData = await vsc.workspace.fs.readFile(backupUri);
      try {
        tracker = ModificationTracker.deserialize<DocumentModification>(
          backupData,
          MODIFICATION_LIMIT,
          getMaxUndoMemoryBytes()
        );
        // The restore reopens the engine the backup was made on. A backup that
        // names none predates per-file engine choice, when every file this
        // could open natively did.
        backupEngine = tracker.backupEngineKind ?? 'native';
      } catch (error) {
        // The backup may be the only copy of the edits: it stays as it is, and
        // the saved database opens read-only beside it.
        tracker = ModificationTracker.holdingUnreadBackup<DocumentModification>(
          backupData,
          MODIFICATION_LIMIT,
          getMaxUndoMemoryBytes()
        );
        unreadBackupReason = error instanceof Error ? error.message : String(error);
        forceReadOnlyOnReconnect = true;
      }
    }
    const openUri = DatabaseDocument.#restoredAt(fileUri, tracker?.backupLocation);
    const followed = openUri === fileUri ? undefined : tracker?.backupLocation?.folder;
    let databaseOps: DatabaseOperations;
    // The folder is held before the engine reads the file, and recorded where
    // that folder has the file the engine read (databaseReadLocation).
    let held = folderBeforeRead(openUri);
    let result = await Promise.resolve(connectionBundle.establishConnection(
      openUri,
      filename,
      forceReadOnlyOnReconnect,
      autoCommit,
      backupEngine,
      followed
    )).catch((error: unknown) => { held?.close(); throw error; });
    let openedFrom = databaseReadLocation(openUri, result.file, held, result.folder);
    held = DatabaseDocument.#keptHold(held, openedFrom);
    databaseOps = result.databaseOps;
    let isReadOnly = unreadBackupReason !== undefined || (result.isReadOnly ?? configuredForceReadOnly);
    const engineKind = await Promise.resolve(databaseOps.engineKind).catch(error => { held?.close(); throw error; });

    if (engineKind === 'native' && !autoCommit) {
      viewerProvider.outputChannel?.appendLine(
        '[Persistence] Native backend active: edits are written to the database file ' +
        'immediately; sqliteExplorer.instantCommit only controls the in-memory WASM backend.'
      );
    }

    databaseOps = withSqlLogging(databaseOps, filename, viewerProvider.outputChannel);

    // Restore modification history from backup
    if (unreadBackupReason !== undefined) {
      await vsc.window.showErrorMessage(
        plainNotificationText(vsc.l10n.t(
          'The unsaved changes could not be read from their backup: {0}',
          unreadBackupReason
        )),
        {
          modal: true,
          detail: plainNotificationText(vsc.l10n.t(
            'The saved database was opened in read-only mode. '
            + 'The backup is kept until you close the database without saving.'
          ))
        }
      );
    } else if (tracker) {
      try {
        // Reconcile the opened database to the live timeline state. WASM opens
        // checkpoint bytes and may need forward replay or saved-edit reverts;
        // native opens the already-live on-disk database and returns unchanged.
        await reconcileRestoredDatabase(
          databaseOps,
          tracker,
          engineKind,
          cancelTokenToAbortSignal(cancellation)
        );
      } catch (err) {
        const errorMsg = err instanceof Error ? err.message : vsc.l10n.t('Unknown error');
        isReadOnly = true;
        // The failed replay may already have applied an earlier history run.
        // Reopen the checkpoint bytes before exposing any query surface so a
        // read-only document never displays a half-restored synthetic state.
        forceReadOnlyOnReconnect = true;
        let recoveryError: unknown;
        let recoveryFailed = false;
        try {
          held?.close();
          held = folderBeforeRead(openUri);
          result = await connectionBundle.establishConnection(
            openUri,
            filename,
            true,
            autoCommit,
            backupEngine,
            followed
          );
          openedFrom = databaseReadLocation(openUri, result.file, held, result.folder);
          held = DatabaseDocument.#keptHold(held, openedFrom);
          databaseOps = withSqlLogging(
            result.databaseOps,
            filename,
            viewerProvider.outputChannel
          );
        } catch (error) {
          held?.close();
          held = undefined;
          recoveryFailed = true;
          recoveryError = error;
        }
        await vsc.window.showErrorMessage(
          plainNotificationText(vsc.l10n.t('[{0}] occurred while applying unsaved changes', errorMsg)),
          {
            modal: true,
            detail: plainNotificationText(!recoveryFailed
              ? vsc.l10n.t(
                  'The document was restored from backup, but changes could not be applied. '
                  + 'The saved database was reopened in read-only mode.'
                )
              : vsc.l10n.t(
                  'The document was restored from backup, but changes could not be applied. '
                  + 'Reopening the saved database also failed: {0}',
                  recoveryError instanceof Error ? recoveryError.message : String(recoveryError)
                ))
          }
        );
        if (recoveryFailed) throw recoveryError;
      }
    }

    if (followed !== undefined && openedFrom?.folder !== followed) {
      held?.close();
      throw new Error(FOLDER_MOVED_AGAIN);
    }
    // WebAssembly edits are marked with the setting of the connection they run
    // on; a restore leaves the setting of the session it replayed.
    const foreignKeysOff = engineKind === 'wasm'
      && !await readForeignKeysEnforced(databaseOps).catch(error => { held?.close(); throw error; });
    return {
      openedFrom,
      heldFolder: held,
      openedAt: openUri.fsPath,
      tracker,
      autoCommit,
      connectionState: { databaseOps, isReadOnly, storage: result.storage, recoveredView: result.recoveredView, besideRefused: result.besideRefused, throughLink: result.throughLink, fileSystemReadOnly: result.fileSystemReadOnly, walFramesUnread: result.walFramesUnread, onDidInvalidate: result.onDidInvalidate, onFolderReplaced: result.onFolderReplaced, onFolderMoved: result.onFolderMoved },
      workerMethods: connectionBundle.workerMethods,
      forceReadOnlyOnReconnect,
      engineKind,
      foreignKeysOff
    };
  }

  /**
   * A hot-exit backup holds only the tracker. Restoring it on WebAssembly
   * replays the unsaved entries onto the saved file, so none of them may be
   * evicted by the entry or memory limits; the tracker asks for a save
   * instead once they fill its memory. The native engine has written every
   * edit to the file already, so its history keeps the plain limits.
   */
  #pinUnsavedHistoryFor(engineKind: 'native' | 'wasm'): void {
    this.#engineKind = engineKind;
    this.#modificationTracker.pinUncommittedEntries(engineKind === 'wasm');
  }

  /** The engine of the connection last opened. */
  #engineKind: 'native' | 'wasm' | undefined;

  /**
   * PRAGMA foreign_keys of the WebAssembly connection: each edit made with it
   * off is marked, and a hot-exit backup records it, so that a restore
   * replays every edit as it was made.
   */
  #foreignKeysOff = false;

  /** Called after Settings changes PRAGMA foreign_keys, with the value read back. */
  noteForeignKeys(enforced: boolean): void {
    this.#foreignKeysOff = !enforced;
  }

  /** Get configured max file size */
  getFileSizeLimit(): number {
    return getMaximumFileSizeBytes();
  }

  /** The size above which a workspace save compares its destination by its stat alone. */
  #destinationReadLimit(): number {
    return this.getFileSizeLimit() || DESTINATION_READ_CAP_BYTES;
  }

  // Private state
  #modificationTracker: ModificationTracker<DocumentModification>;
  #historyGeneration = 0;
  #hasPublishedHistory = false;
  #acknowledgingReloadedCheckpoint = false;
  readonly #hostBridge: HostBridge;
  #forceReadOnlyOnReconnect: boolean;
  #initialConnectionFactory: InitialConnectionFactory | undefined;
  #openedFrom: DatabaseReadLocation | undefined;
  /**
   * The folder the document was found in (`openedFrom.folder`), handed to
   * each save (`SaveDestination`). Kept when a save reopens the file, and
   * recorded again when the file is reloaded.
   */
  #openedFolder: string | undefined;
  /** Whether a refusal for the folder (`#refusedFolder`) was said since the folder was last recorded. */
  #folderNoticed = false;
  /** The folder `#openedFolder` names, held wherever its path leads (`holdFolder`). */
  #heldFolder: HeldFolder | undefined;
  #openedLooks: FolderLooks | undefined;
  /** The path the connection was opened at (`OpenedDocumentConnection.openedAt`). */
  #openedAt: string | undefined;
  /** `dev:ino` of this document's file: the one its connection read, or the one its last save left. */
  #fileNow: string | undefined;
  /** The path `#heldFolder` was held at. */
  #heldAt: string | undefined;
  /** Where this document's file was last said to be, away from its own path (`#sayMoved`). */
  #saidMovedTo: string | undefined;
  #initialOpenError: Error | undefined;
  #connectionGeneration = 0;
  #connectionInvalidatedError: DatabaseConnectionInvalidatedError | undefined;
  #connectionInvalidationListener: vsc.Disposable | undefined;
  #activeMutations = 0;
  #activePersistenceOperations = 0;
  /** Serializes history admission through post-backend recording. */
  #historyMutationTail: Promise<void> = Promise.resolve();
  #pagedSaveExclusive = false;
  #pagedSaveRecoveryRequired = false;
  #connectionExclusiveOperation: 'Reload' | 'File Revert' | 'Save As' | undefined;
  readonly #mutationDrainWaiters = new Set<() => void>();
  readonly #reloadDrainWaiters = new Set<() => void>();
  #referenceCount = 1;
  #workerDisposeRequested = false;
  readonly #restoredEditEvents = new WeakMap<DocumentModification, DocumentEdit>();

  private constructor(
    readonly viewerProvider: DatabaseViewerProvider,
    readonly uri: vsc.Uri,
    tracker: ModificationTracker<DocumentModification> | null,
    public autoCommitEnabled: boolean,
    private connectionState: EstablishedDatabaseConnection | DisconnectedDocumentConnection,
    private workerMethods: DatabaseConnectionBundle['workerMethods'] | undefined,
    private readonly connectionFactory: DatabaseConnectionFactory,
    private readonly reporter?: TelemetryReporter,
    forceReadOnlyOnReconnect: boolean = viewerProvider.forceReadOnly ?? false,
    documentKey: string = '',
    initialOpen?: { factory: InitialConnectionFactory; error: Error }
  ) {
    super();
    this.#forceReadOnlyOnReconnect = forceReadOnlyOnReconnect;
    this.#initialConnectionFactory = initialOpen?.factory;
    this.#initialOpenError = initialOpen?.error;
    this.#modificationTracker = tracker ?? new ModificationTracker<DocumentModification>(
      MODIFICATION_LIMIT,
      getMaxUndoMemoryBytes()
    );
    if (tracker && !connectionState.isReadOnly) {
      for (const entry of tracker.getUncommittedEntries()) {
        this.#restoredEditEvents.set(entry, this.#createEditEvent(entry));
      }
    }
    this.#hostBridge = new HostBridge(viewerProvider, this);
    this.#documentKey = Promise.resolve(documentKey);
    if (connectionState.databaseOps) this.#observeConnectionInvalidation(connectionState);
    DocumentRegistry.set(documentKey, this);
  }

  #observeConnectionInvalidation(connection: EstablishedDatabaseConnection): void {
    this.#connectionInvalidationListener?.dispose();
    this.#connectionInvalidatedError = undefined;
    this.#connectionInvalidationListener = connection.onDidInvalidate?.(error => {
      if (this.connectionState !== connection || this.#connectionInvalidatedError || this.#workerDisposeRequested) return;
      this.#connectionInvalidatedError = error;
      this.#connectionGeneration++;
      this.connectionState.isReadOnly = true;
      // The retired connection's history cannot safely be replayed or restored
      // through hot exit after its file identity or transaction state was lost.
      this.#resetHistoryToClean();
      this.#contentChangeEmitter.fire({ invalidateAllViewDocuments: true });
    });
    connection.onFolderReplaced?.(error => { if (this.connectionState === connection) this.#refusedFolder(error, 'request'); });
    connection.onFolderMoved?.(() => {
      if (this.connectionState !== connection) return;
      void this.#whereFileIs().then(where => { if (where !== undefined) this.#sayMoved(where); }, () => undefined);
    });
  }

  // Public accessors
  get fileParts() { return getUriParts(this.uri); }
  get hostBridge() { return this.#hostBridge; }
  get documentKey() { return this.#documentKey; }
  get undoMemoryLimitBytes() { return this.#modificationTracker.memoryLimitBytes; }
  /** Monotonic barrier for host operations that span a database reload. */
  get connectionGeneration() { return this.#connectionGeneration; }
  get isConnected() { return !!this.connectionState.databaseOps && !this.#workerDisposeRequested; }
  get reloadRequiredReason() { return this.#initialOpenError?.message ?? this.#connectionInvalidatedError?.message; }
  /** Where the database was last read from, when its engine read a local file. */
  get openedFrom() { return this.#openedFrom; }
  /** The folder this document was opened from as it was then (`takesItsPlace`). */
  get openedFolderLooks(): FolderLooks | undefined { return this.#openedLooks; }

  /** Bind provider-created listeners to this document's actual lifetime. */
  registerLifecycleDisposable<T extends vsc.Disposable>(disposable: T): T {
    return this._register(disposable);
  }

  /** Applied recovery edits whose callbacks can be installed in a new editor. */
  getRestoredEditEvents(): readonly DocumentEdit[] {
    if (this.isReadOnlyMode) return [];
    // VS Code exposes neither a restored save-point index nor a way to seed
    // its Redo stack. Publishing saved history would let Undo mark unsaved
    // reversions clean, so only restore the applied suffix after the checkpoint.
    return this.#modificationTracker.getUncommittedEntries().flatMap(entry => {
      const edit = this.#restoredEditEvents.get(entry);
      return edit ? [edit] : [];
    });
  }

  /**
   * Keep a complete host mutation, including its history/event update, visible
   * to connection operations that must replace or snapshot a stable database.
   */
  async runTrackedMutation<T>(
    operation: () => T | PromiseLike<T>,
    recordsHistory: boolean = false
  ): Promise<T> {
    if (this.#initialOpenError) throw this.#initialOpenError;
    if (this.#connectionInvalidatedError) throw this.#connectionInvalidatedError;
    if (this.#pagedSaveExclusive) {
      throw new Error(vsc.l10n.t(
        'The document is temporarily read-only while its page-on-demand save is in progress.'
      ));
    }
    if (this.#connectionExclusiveOperation) {
      throw new Error(vsc.l10n.t(
        this.#connectionExclusiveOperation === 'Reload'
          ? 'The document is temporarily read-only while Reload is in progress.'
          : this.#connectionExclusiveOperation === 'File Revert'
            ? 'The document is temporarily read-only while File Revert is in progress.'
            : 'The document is temporarily read-only while Save As is in progress.'
      ));
    }
    this.#activeMutations++;
    let waitForHistoryMutation: Promise<void> | undefined;
    let releaseHistoryMutation: (() => void) | undefined;
    if (recordsHistory) {
      // Keep admission, backend mutation, and history recording in one ordered
      // lifecycle. Otherwise two concurrent edits can both pass the last slot;
      // the loser would mutate SQLite before recordEntry observes saturation.
      waitForHistoryMutation = this.#historyMutationTail;
      this.#historyMutationTail = new Promise<void>(resolve => {
        releaseHistoryMutation = resolve;
      });
    }
    try {
      if (waitForHistoryMutation) {
        await waitForHistoryMutation;
        if (this.#connectionInvalidatedError) throw this.#connectionInvalidatedError;
        this.#modificationTracker.ensureCanRecord();
      }
      return await operation();
    } finally {
      releaseHistoryMutation?.();
      this.#activeMutations--;
      if (this.#activeMutations === 0) {
        for (const resolve of this.#mutationDrainWaiters) resolve();
        this.#mutationDrainWaiters.clear();
        this.#resolveReloadDrainIfIdle();
      }
    }
  }

  /** Keep Save/Save As from crossing a connection replacement in either direction. */
  #beginPersistenceOperation(): void {
    if (this.#initialOpenError) throw this.#initialOpenError;
    if (this.#connectionInvalidatedError) throw this.#connectionInvalidatedError;
    if (this.#connectionExclusiveOperation) {
      throw new Error(vsc.l10n.t(
        this.#connectionExclusiveOperation === 'Reload'
          ? 'The document is temporarily read-only while Reload is in progress.'
          : this.#connectionExclusiveOperation === 'File Revert'
            ? 'The document is temporarily read-only while File Revert is in progress.'
            : 'The document is temporarily read-only while Save As is in progress.'
      ));
    }
    this.#activePersistenceOperations++;
  }

  #endPersistenceOperation(): void {
    this.#activePersistenceOperations--;
    this.#resolveReloadDrainIfIdle();
  }

  #resolveReloadDrainIfIdle(): void {
    if (this.#activeMutations !== 0 || this.#activePersistenceOperations !== 0) return;
    for (const resolve of this.#reloadDrainWaiters) resolve();
    this.#reloadDrainWaiters.clear();
  }

  /** Reject new mutations, then wait until prior writes have updated history. */
  #beginPagedSaveExclusive(): Promise<void> {
    if (this.#pagedSaveExclusive) {
      throw new Error(vsc.l10n.t('A page-on-demand save is already in progress.'));
    }
    this.#pagedSaveExclusive = true;
    return (async () => {
      if (this.#activeMutations > 0) {
        await new Promise<void>(resolve => this.#mutationDrainWaiters.add(resolve));
      }
      // A tracked mutation releases only after its history/event work, but this
      // extra turn also drains promise continuations from backend calls that were
      // already resolving as the exclusive flag was raised.
      await Promise.resolve();
      // Only a connection replacement invalidates the post-RPC generation
      // checks captured by an earlier tracked mutation. Advancing this before
      // the drain makes a successful backend write look like a failed reload
      // and drops its history entry even though the save persists the edit.
      this.#connectionGeneration++;
      this.connectionState.isReadOnly = true;
      // The worker endpoint serializes writable-paged operations. Its ping is a
      // real worker-side drain even if an earlier host RPC timed out first.
      await this.databaseOperations.ping();
    })();
  }

  #endPagedSaveExclusive(): void {
    this.#pagedSaveExclusive = false;
    this.#pagedSaveRecoveryRequired = false;
  }

  /** Reject new work and drain admitted mutations/persistence before Reload. */
  #beginReloadExclusive(
    operation: 'Reload' | 'File Revert' | 'Save As' = 'Reload'
  ): Promise<void> | undefined {
    if (this.#pagedSaveExclusive) {
      throw new Error(vsc.l10n.t(
        'The document is temporarily read-only while its page-on-demand save is in progress.'
      ));
    }
    if (this.#connectionExclusiveOperation) {
      throw new Error(vsc.l10n.t(
        this.#connectionExclusiveOperation === 'Reload'
          ? 'A Reload operation is already in progress.'
          : this.#connectionExclusiveOperation === 'File Revert'
            ? 'A File Revert operation is already in progress.'
            : 'A Save As operation is already in progress.'
      ));
    }
    this.#connectionExclusiveOperation = operation;
    if (this.#activeMutations === 0 && this.#activePersistenceOperations === 0) {
      return undefined;
    }
    return new Promise<void>(resolve => this.#reloadDrainWaiters.add(resolve));
  }

  #endReloadExclusive(): void {
    this.#connectionExclusiveOperation = undefined;
  }

  // ============================================================================
  // Event Emitters
  // ============================================================================

  readonly #disposeEmitter = this._register(new vsc.EventEmitter<void>());
  readonly onDidDispose = this.#disposeEmitter.event;

  readonly #contentChangeEmitter = this._register(new vsc.EventEmitter<DocumentContentChange>());
  readonly onDidChangeContent = this.#contentChangeEmitter.event;

  readonly #modificationEmitter = this._register(
    new vsc.EventEmitter<{
      readonly label: string;
      undo(): void | Promise<void>;
      redo(): void | Promise<void>;
    }>()
  );
  readonly onDidChange = this.#modificationEmitter.event;

  // VS Code moves its undo cursor before it calls an edit's undo, so a refused
  // undo at the saved position reads as clean. The provider marks it dirty again.
  readonly #unsavedChangesKeptEmitter = this._register(new vsc.EventEmitter<void>());
  readonly onDidKeepUnsavedChanges = this.#unsavedChangesKeptEmitter.event;

  // ============================================================================
  // Lifecycle
  // ============================================================================

  /** Retain the shared document for another provider-level custom document. */
  retainReference(): void {
    if (this.#referenceCount === 0 || this.isDisposed) {
      throw new Error('Cannot retain a disposed database document');
    }
    this.#referenceCount++;
  }

  async dispose(): Promise<void> {
    if (this.#referenceCount === 0) return;
    this.#referenceCount--;
    if (this.#referenceCount > 0) return;

    const key = await this.#documentKey;
    if (DocumentRegistry.get(key) === this) {
      DocumentRegistry.delete(key);
    }
    this.#workerDisposeRequested = true;
    this.#connectionInvalidationListener?.dispose();
    this.#connectionInvalidationListener = undefined;
    this.workerMethods?.[Symbol.dispose]();
    this.#heldFolder?.close();
    this.#heldFolder = undefined;
    // Consumers must see disposal before the registered emitter itself is
    // disposed by the base class, otherwise their cleanup callbacks never run.
    this.#disposeEmitter.fire();
    super.dispose();
  }

  // ============================================================================
  // Modification Tracking
  // ============================================================================

  /**
   * Record a modification for undo/redo tracking.
   */
  recordModification(modification: DocumentModification): void {
    if (this.#initialOpenError) throw this.#initialOpenError;
    if (this.#connectionInvalidatedError) throw this.#connectionInvalidatedError;
    const tracker = this.#modificationTracker;
    const historyWasBlocked = tracker.isHistoryRecordingBlockedByBarrierLimit;
    const unsavedHistoryWasFull = tracker.isHistoryRecordingBlockedByUncommittedLimit;
    if (this.#engineKind === 'wasm' && this.#foreignKeysOff) modification.foreignKeysOff = true;
    if (modification.undoPolicy === 'barrier') {
      tracker.recordBarrier(modification);
    } else {
      tracker.record(modification);
    }

    this.#modificationEmitter.fire(this.#createEditEvent(modification));
    // VS Code keeps its saved state as a position in its list of edits, and a
    // new edit takes the place of those undone: after Save, Undo and a new
    // edit, it shows the tab clean although the saved state is gone. Kept
    // unsaved, the tab stays so until a save or revert, as the history does.
    if (tracker.savedStateBeyondHistory) this.#unsavedChangesKeptEmitter.fire();

    let message: string | undefined;
    if (
      !historyWasBlocked
      && tracker.isHistoryRecordingBlockedByBarrierLimit
    ) {
      message = vsc.l10n.t(
        'Undo history reached its configured limit after a forward-only edit. ' +
        'Current changes remain dirty and protected for recovery, but further edits are blocked. ' +
        'Save the database before making more changes.'
      );
    } else if (!unsavedHistoryWasFull && tracker.isHistoryRecordingBlockedByUncommittedLimit) {
      message = vsc.l10n.t(
        'Unsaved changes reached the undo history memory limit (sqliteExplorer.maxUndoMemory). ' +
        'They remain dirty and protected for recovery, but further edits are blocked. ' +
        'Save the database before making more changes.'
      );
    }
    if (message !== undefined) {
      try {
        void Promise.resolve(vsc.window.showWarningMessage(plainNotificationText(message))).catch(error => {
          GlobalOutputChannel?.appendLine(
            `[Undo history warning failed] ${error instanceof Error ? error.message : String(error)}`
          );
        });
      } catch (error) {
        GlobalOutputChannel?.appendLine(
          `[Undo history warning failed] ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }

    this.#autoSaveIfNeeded();
  }

  #createEditEvent(modification: DocumentModification): DocumentEdit {
    const tracker = this.#modificationTracker;
    const historyGeneration = this.#historyGeneration;
    this.#hasPublishedHistory = true;
    // VS Code keeps one custom-document model per viewType. When two viewTypes
    // share this DatabaseDocument, both models receive this event and retain
    // distinct host edit IDs whose callbacks point at this one logical edit.
    // Keep those callbacks synchronized so consuming the duplicate host entry
    // cannot advance the shared tracker to an unrelated modification.
    // 'retired': VS Code was given this edit again as a new one (#publishAgain).
    let editState: 'applied' | 'undoing' | 'undone' | 'redoing' | 'retired' = 'applied';

    return {
      // VS Code shows the label in its "Could not undo" warning, and a
      // rejected undo or redo in its own notification.
      label: plainNotificationText(modification.label),
      undo: plainErrors(() => this.#runHistoryCallback(historyGeneration, async () => {
        historyCallbacksCalled.undoCalls++;
        if (editState !== 'applied') return;
        editState = 'undoing';

        const undoneEntry = tracker.stepBack();
        if (!undoneEntry) {
          editState = 'applied';
          if (tracker.isUndoBlockedByBarrier) {
            if (tracker.hasUncommittedChanges()) this.#unsavedChangesKeptEmitter.fire();
            const blocked = tracker.undoBlockingEntry;
            await vsc.window.showWarningMessage(vsc.l10n.t(
              blocked?.undoBarrierKind === 'persistent_pragma'
                ? 'Persistent PRAGMA changes cannot be undone reliably. Use File Revert or Reload to restore the saved database.'
                : 'This oversized cell replacement cannot be undone. Undo cannot cross its history barrier.'
            ));
            return;
          }
          GlobalOutputChannel?.appendLine('[Undo] No entry found in tracker');
          // VS Code keeps every edit; the tracker evicts its oldest entries
          // past the history limits, and the native engine keeps them on disk.
          showWarningWithoutWaiting(
            vsc.l10n.t('{0} is no longer in the undo history and was not undone.', modification.label),
            'Undo warning failed'
          );
          return;
        }
        if (undoneEntry !== modification) {
          const restoredEntry = tracker.stepForward();
          editState = 'applied';
          if (restoredEntry !== undoneEntry) {
            GlobalOutputChannel?.appendLine(
              '[Undo] Failed to restore tracker after an out-of-order custom-editor callback'
            );
          }
          GlobalOutputChannel?.appendLine(
            `[Undo] Ignored out-of-order custom-editor callback for ${modification.label}`
          );
          return;
        }
        try {
            try {
              await this.databaseOperations.undoModification(undoneEntry);
            } catch (stopped) {
              // Stopped at the limit of an edit statement: the user may run it
              // again without the limit, inside this callback, so VS Code's
              // history follows what the database did.
              const again = await this.#runAgainWithoutEditLimit(
                vsc.l10n.t('Undo of {0}', modification.label),
                stopped,
                () => this.databaseOperations.undoModification(undoneEntry)
              );
              if (!again) throw stopped;
            }
            editState = 'undone';
            this.#contentChangeEmitter.fire({
              modification: undoneEntry,
              modificationDirection: 'undo'
            });
            this.#autoSaveIfNeeded();
        } catch (e) {
            const restoredEntry = tracker.stepForward();
            if (restoredEntry !== undoneEntry) {
                GlobalOutputChannel?.appendLine(
                  '[Undo] Failed to restore tracker position after database undo failed'
                );
            }
            editState = 'applied';
            const errorMessage = e instanceof Error ? e.message : String(e);
            GlobalOutputChannel?.appendLine(`[Undo] Failed: ${errorMessage}`);
            if (!(e instanceof vsc.CancellationError)) {
              vsc.window.showErrorMessage(plainNotificationText(vsc.l10n.t('Undo failed: {0}', errorMessage)));
            }
            if (restoredEntry !== undoneEntry) throw e;
            // A rejected callback makes VS Code drop the document's whole undo
            // history and show its tab clean, over unsaved edits too. A
            // fulfilled one makes it take the edit as undone, so it is given
            // the edit again as a new one: its next Undo is this edit, and
            // the Redo it kept for it is discarded.
            editState = 'retired';
            this.#publishAgain(historyGeneration, modification);
            return;
        }
      })),
      redo: plainErrors(() => this.#runHistoryCallback(historyGeneration, async () => {
        historyCallbacksCalled.redoCalls++;
        if (editState !== 'undone') return;
        editState = 'redoing';

        const redoneEntry = tracker.stepForward();
        if (!redoneEntry) {
            editState = 'undone';
            GlobalOutputChannel?.appendLine('[Redo] No entry found in tracker');
            return;
        }
        if (redoneEntry !== modification) {
            const restoredEntry = tracker.stepBack();
            editState = 'undone';
            if (restoredEntry !== redoneEntry) {
                GlobalOutputChannel?.appendLine(
                  '[Redo] Failed to restore tracker after an out-of-order custom-editor callback'
                );
            }
            GlobalOutputChannel?.appendLine(
              `[Redo] Ignored out-of-order custom-editor callback for ${modification.label}`
            );
            return;
        }
        try {
            try {
              await this.databaseOperations.redoModification(redoneEntry);
            } catch (stopped) {
              const again = await this.#runAgainWithoutEditLimit(
                vsc.l10n.t('Redo of {0}', modification.label),
                stopped,
                () => this.databaseOperations.redoModification(redoneEntry)
              );
              if (!again) throw stopped;
            }
            editState = 'applied';
            this.#contentChangeEmitter.fire({
              modification: redoneEntry,
              modificationDirection: 'forward'
            });
            this.#autoSaveIfNeeded();
        } catch (e) {
             const restoredEntry = tracker.stepBack();
             if (restoredEntry !== redoneEntry) {
                 GlobalOutputChannel?.appendLine(
                   '[Redo] Failed to restore tracker position after database redo failed'
                 );
             }
             editState = 'undone';
             const errorMessage = e instanceof Error ? e.message : String(e);
             GlobalOutputChannel?.appendLine(`[Redo] Failed: ${errorMessage}`);
             if (!(e instanceof vsc.CancellationError)) {
               vsc.window.showErrorMessage(plainNotificationText(vsc.l10n.t('Redo failed: {0}', errorMessage)));
             }
             if (restoredEntry !== redoneEntry) throw e;
             // A rejected callback makes VS Code drop the document's whole
             // undo history and show its tab clean. Fulfilled, VS Code takes
             // the edit as redone while it is not: its next Undo finds it
             // undone and does nothing, and a Redo after that runs it again.
             // VS Code cannot be given a Redo, so this is the closest route;
             // the tab is kept dirty while there are unsaved edits.
             if (tracker.hasUncommittedChanges()) this.#unsavedChangesKeptEmitter.fire();
             return;
        }
      }))
    };
  }

  /**
   * Offers to run again an edit an engine stopped at the limit of an edit
   * statement and rolled back (editLimitReached), without that limit: a modal
   * dialog asks, and the edit then runs under a notification whose Cancel
   * stops it. Resolves `{ value }` once it ran, and undefined when the user
   * declines or where it cannot be offered (VS Code for the Web); rejects with
   * the edit's error, or a cancellation, when the run again fails.
   *
   * The native engine cannot stop a statement it is stepping, so a Cancel
   * there ends its process, which leaves the transaction to SQLite's own
   * recovery, and opens the file again.
   */
  async runAgainWithoutEditLimit<T>(what: string, stopped: unknown, operation: () => Promise<T>): Promise<{ value: T } | undefined> {
    return this.#runAgainWithoutEditLimit(what, stopped, operation);
  }

  async #runAgainWithoutEditLimit<T>(what: string, stopped: unknown, operation: () => Promise<T>): Promise<{ value: T } | undefined> {
    const limitMs = editLimitReached(stopped);
    const scope = editLimitScope;
    if (limitMs === undefined || !scope || this.#workerDisposeRequested) return undefined;
    const runAgain = vsc.l10n.t('Run Without a Time Limit');
    const question = vsc.l10n.t('{0} stopped after {1} seconds, the time limit for an edit, and changed nothing.', what, Math.round(limitMs / 1000));
    const answers = runAgainForTests.answers;
    if (answers) runAgainForTests.asked.push(question);
    const answer = answers ? answers.shift() : await vsc.window.showWarningMessage(
      plainNotificationText(question),
      { modal: true, detail: vsc.l10n.t('Run it again without a time limit? It can be cancelled while it runs.') },
      runAgain
    );
    if (answer !== runAgain) return undefined;
    const native = (await this.databaseOperations.engineKind) === 'native';
    const stoppedWorker = native ? this.workerMethods : undefined;
    let ended = false;
    let gone: Promise<void> | undefined;
    const controller = new AbortController();
    const outcome = await vsc.window.withProgress(
      { location: vsc.ProgressLocation.Notification, title: plainNotificationText(vsc.l10n.t('{0}, without a time limit', what)), cancellable: true },
      async (_progress, token) => {
        const cancel = () => {
          controller.abort();
          if (stoppedWorker && !ended) {
            ended = true;
            GlobalOutputChannel?.appendLine(`[Edit] ${what} was cancelled; ending the native engine's process and opening the file again.`);
            // Ending it first disposes the connection's invalidation event, so
            // the transaction it loses does not retire the document's history.
            // Its process is stopped by a signal, and the file is opened again
            // once that process has ended (Symbol.asyncDispose).
            gone = stoppedWorker[Symbol.asyncDispose]?.();
            if (!gone) stoppedWorker[Symbol.dispose]();
          }
        };
        const listener = token.onCancellationRequested(cancel);
        const pressAfter = runAgainForTests.cancelAfterMs;
        runAgainForTests.cancelAfterMs = undefined;
        const pressed = pressAfter === undefined ? undefined : setTimeout(cancel, pressAfter);
        try {
          return { value: await scope.run({ timeoutMs: NO_EDIT_LIMIT_MS, signal: controller.signal }, operation) };
        } catch (error) {
          return { error };
        } finally {
          listener.dispose();
          clearTimeout(pressed);
        }
      }
    );
    if (ended) {
      // The process that held the transaction is gone: SQLite rolls it back
      // when the file is opened again, unless it had committed already.
      this.#connectionGeneration++;
      await gone?.catch(error => {
        GlobalOutputChannel?.appendLine(`[Edit] Ending the native engine's process failed: ${error instanceof Error ? error.message : String(error)}`);
      });
      await this.#reconnectFromDisk(false);
      this.#contentChangeEmitter.fire({ invalidateAllViewDocuments: true });
    }
    if ('value' in outcome) return { value: outcome.value as T };
    if (controller.signal.aborted) throw new vsc.CancellationError();
    throw outcome.error;
  }

  /**
   * Gives VS Code `modification` again as a new edit, once the callback that
   * failed to undo it has settled: VS Code then holds it as the next Undo.
   */
  #publishAgain(generation: number, modification: DocumentModification): void {
    setTimeout(() => {
      if (generation !== this.#historyGeneration || this.#workerDisposeRequested) return;
      this.#modificationEmitter.fire(this.#createEditEvent(modification));
    }, 0);
  }

  #runHistoryCallback(generation: number, operation: () => Promise<void>): Promise<void> {
    return generation === this.#historyGeneration
      ? this.runTrackedMutation(operation)
      : this.#acknowledgeObsoleteHostEdit();
  }

  #resetHistoryToClean(): void {
    this.#modificationTracker.resetToCleanState();
    this.#historyGeneration++;
  }

  async #acknowledgeObsoleteHostEdit(): Promise<void> {
    if (this.#initialOpenError) throw this.#initialOpenError;
    if (this.#connectionInvalidatedError) throw this.#connectionInvalidatedError;
    const drain = this.#beginReloadExclusive();
    try {
      if (drain) await drain;
      // VS Code moves its undo cursor before invoking our callback. Old host
      // entries survive a connection reload, but cannot describe or save any
      // new edits. Only acknowledge a still-clean replacement checkpoint.
      if (!this.#modificationTracker.hasUncommittedChanges()) {
        await this.#acknowledgeReloadedHostCheckpoint();
      }
    } finally {
      this.#endReloadExclusive();
    }
  }

  async #acknowledgeReloadedHostCheckpoint(): Promise<void> {
    if (!this.#hasPublishedHistory) return;
    // The custom-editor API has no mark-clean/reset-history event. A scoped
    // Save can acknowledge bytes already loaded from disk, without rewriting
    // them. Keep the connection barrier raised for the entire host round trip;
    // no new mutation may become part of this no-write acknowledgement.
    this.#acknowledgingReloadedCheckpoint = true;
    try {
      if (!await vsc.workspace.save(this.uri)) {
        throw new Error(vsc.l10n.t(
          'The database was reloaded, but VS Code could not acknowledge its saved checkpoint. Close and reopen this database editor.'
        ));
      }
      this.#saveRequestGeneration++;
      this.#savePending = false;
      this.#autoSaveFailureNotified = false;
    } finally {
      this.#acknowledgingReloadedCheckpoint = false;
    }
  }

  /**
   * Record a modification from external source.
   */
  recordExternalModification(modification: DocumentModification): void {
    this.recordModification(modification);
    this.#contentChangeEmitter.fire({
      modification,
      modificationDirection: 'forward'
    });
  }

  // ============================================================================
  // Persistence
  // ============================================================================

  /** Verify document is writable */
  ensureWritable = async (): Promise<void> => {
    if (this.#initialOpenError) throw this.#initialOpenError;
    if (this.#connectionInvalidatedError) throw this.#connectionInvalidatedError;
    if (this.isReadOnlyMode) {
      throw new Error(vsc.l10n.t('Document is read-only'));
    }
  };

  /**
   * Save document to disk.
   *
   * For native SQLite engine: changes are already persisted to disk via SQLite's
   * auto-commit, so we just need to create a checkpoint for undo/redo tracking.
   *
   * For WASM engine: memory-backed databases serialize to a full image, while
   * writable paged databases use the local streaming writer.
   */
  async save(cancellation?: vsc.CancellationToken): Promise<void> {
    if (this.#acknowledgingReloadedCheckpoint) {
      if (cancellation?.isCancellationRequested) throw new vsc.CancellationError();
      if (this.#connectionInvalidatedError) throw this.#connectionInvalidatedError;
      if (!this.#connectionExclusiveOperation || this.#activeMutations !== 0
        || this.#activePersistenceOperations !== 0 || this.#modificationTracker.hasUncommittedChanges()) {
        throw new Error('The reloaded checkpoint changed before VS Code could acknowledge it');
      }
      return;
    }
    this.#beginPersistenceOperation();
    const requestGeneration = this.#saveRequestGeneration;
    try {
      await this.#save(cancellation);
      // Manual Save bypasses triggerSave. A completed current checkpoint also
      // clears its cancelled auto-save retry, but cannot clear a newer request.
      if (requestGeneration === this.#saveRequestGeneration
        && !this.#modificationTracker.hasUncommittedChanges()) {
        this.#savePending = false;
        this.#autoSaveFailureNotified = false;
      }
    } finally {
      this.#endPersistenceOperation();
    }
  }

  async #save(cancellation?: vsc.CancellationToken): Promise<void> {
    if (cancellation?.isCancellationRequested) {
      throw new vsc.CancellationError();
    }
    const saveSignal = cancelTokenToAbortSignal(cancellation);
    await this.ensureWritable();

    // Check if using native engine - changes are already on disk
    const engineKind = await this.databaseOperations.engineKind;
    if (engineKind === 'native') {
      await this.#historyMutationTail;
      // Native SQLite writes directly to file - no export needed
      // Just ensure WAL is checkpointed for consistency
      try {
        await this.databaseOperations.executeQuery('PRAGMA wal_checkpoint(PASSIVE)');
      } catch (err) {
        if (isDatabaseConnectionInvalidatedError(err)) throw err;
        // Ignore checkpoint errors - database may not be using WAL mode
        // Log at debug level for troubleshooting if needed
        GlobalOutputChannel?.appendLine(`[WAL checkpoint skipped] ${err instanceof Error ? err.message : String(err)}`);
      }
      await this.#modificationTracker.createCheckpoint();
      return;
    }

    // The WASM serialize + filesystem write can be slow for large databases or
    // remote web filesystems; re-check cancellation before starting that work.
    if (cancellation?.isCancellationRequested) {
      throw new vsc.CancellationError();
    }

    const pagedSave = this.connectionState.storage === 'paged';
    if (pagedSave && this.uri.scheme !== 'file') {
      throw pagedNonFilePersistenceError();
    }

    // Export in-memory database to file (WASM engine only)
    // We always do this for WASM, regardless of auto-commit setting, because WASM is in-memory.
    if (this.uri.scheme === 'file') {
        const priorReadOnlyState = this.connectionState.isReadOnly;
        let baseReplaced = false;
        let pagedExclusiveOwned = false;
        try {
            if (pagedSave) {
              const drain = this.#beginPagedSaveExclusive();
              pagedExclusiveOwned = true;
              await drain;
              saveSignal?.throwIfAborted();
            }
            // Capture the tracker position that matches the database snapshot
            // exported by writeToFile(). If undo, rollback, or history eviction
            // changes the retained timeline while the async filesystem write is
            // pending, the saved bytes no longer match the live tracker state.
            // Paged saves take this position only after their mutation drain.
            // Memory saves also wait for admitted edits to record their history.
            // Keep checkpoint capture and backend snapshot admission contiguous.
            await this.#historyMutationTail;
            const fileCheckpoint = this.#modificationTracker.getCurrentPosition();
            const fileCheckpointInvalidationRevision =
              this.#modificationTracker.getCheckpointInvalidationRevision();
            const target = await this.#saveTarget();
            const written = await this.databaseOperations.writeToFile(target.path, saveSignal, target.expected).catch((error: unknown) => {
              // Held to the folder it found as a Save As is held to its destination; said as a save.
              throw target.moved && error instanceof Error && error.message.includes(SAVE_AS_CHANGED) ? new Error(TARGET_CHANGED, { cause: error }) : error;
            });
            baseReplaced = true;
            if (written?.installed) this.#fileNow = `${written.installed.dev}:${written.installed.ino}`;
            if (pagedSave) {
              // The old hostIo still owns a descriptor for the frozen pre-save
              // inode. Reopen before exposing writability so later overlay reads
              // are based on the atomically replaced merged image.
              await this.#reconnectFromDisk(true, written?.installed);
            } else if (written?.installed && this.#openedFrom && !this.#openedFrom.folder) {
              // Held to its file where no folder was recorded: the file this save left.
              this.#openedFrom = { file: `${written.installed.dev}:${written.installed.ino}` };
            }
            if (
              this.#modificationTracker.getCheckpointInvalidationRevision() ===
              fileCheckpointInvalidationRevision
            ) {
              this.#modificationTracker.createCheckpointAt(fileCheckpoint);
            }
            if (pagedExclusiveOwned) {
              this.#endPagedSaveExclusive();
              pagedExclusiveOwned = false;
            }
            return;
        } catch (e) {
            if (pagedSave) {
              if (!baseReplaced) {
                // Export/temporary-write failure leaves the original overlay and
                // base intact, so the user can finish the edit and retry.
                if (pagedExclusiveOwned) {
                  this.#endPagedSaveExclusive();
                  this.connectionState.isReadOnly = priorReadOnlyState;
                }
                if (saveSignal?.aborted && e === saveSignal.reason) {
                  throw new vsc.CancellationError();
                }
                throw this.#refusedSave(e) ?? e;
              }
              // Rename completed but the replacement connection failed. The
              // saved file is durable; fail closed because the old engine still
              // references the pre-rename inode (or was shut down while reopening).
              this.connectionState.isReadOnly = true;
              this.#pagedSaveRecoveryRequired = true;
              throw reopenFailed(e, PAGED_REOPEN_FAILED);
            }
            if (saveSignal?.aborted && e === saveSignal.reason) {
              throw new vsc.CancellationError();
            }
            throw this.#refusedSave(e) ?? new Error(
              `Failed to save database atomically: ${e instanceof Error ? e.message : String(e)}`,
              { cause: e }
            );
        }
    }

    // Local writers must complete through their sibling-temp atomic path; a
    // failed direct snapshot is never retried by truncating the destination.
    // Whole-image transfer remains only for non-file workspace providers.
    const destinationGeneration = await captureWorkspaceFileGeneration(this.uri, this.#destinationReadLimit(), tellWorkspaceSave);
    await assertNothingBesideNewDestination(this.uri, destinationGeneration, logWorkspaceSaveWarning);
    saveSignal?.throwIfAborted();
    // Pair history with snapshot admission; later edits must remain dirty.
    await this.#historyMutationTail;
    const serializedCheckpoint = this.#modificationTracker.getCurrentPosition();
    const serializedCheckpointInvalidationRevision =
      this.#modificationTracker.getCheckpointInvalidationRevision();
    const binaryContent = await this.databaseOperations.serializeDatabase(saveSignal);
    saveSignal?.throwIfAborted();
    try {
      await replaceWorkspaceFile(
        this.uri,
        binaryContent,
        destinationGeneration,
        saveSignal,
        logWorkspaceSaveWarning,
        this.viewerProvider.context.globalStorageUri
      );
    } catch (err) {
      if (saveSignal?.aborted && err === saveSignal.reason) {
        throw new vsc.CancellationError();
      }
      logWorkspaceSaveFailure(err);
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(`Failed to save database: ${message}`, { cause: err });
    }
    // Only mark the tracker clean after bytes are persisted. If a web filesystem
    // rejects writeFile, the edit history remains uncommitted for backup/retry.
    // The saved checkpoint is limited to the serialized snapshot so concurrent
    // edits are not acknowledged before their bytes reach storage.
    //
    // If undo/rollback/eviction changed the retained timeline while writeFile
    // was pending, the serialized bytes no longer match the live in-memory
    // state. In that case leave the document dirty so the next save serializes
    // the current state instead of clamping the checkpoint onto a shorter
    // timeline.
    if (
      this.#modificationTracker.getCheckpointInvalidationRevision() ===
      serializedCheckpointInvalidationRevision
    ) {
      this.#modificationTracker.createCheckpointAt(serializedCheckpoint);
    }
  }

  /**
   * Save document to new location.
   */
  /** Returns the file the Save As left at the destination, where a writer reports it. */
  async saveAs(targetUri: vsc.Uri, cancellation: vsc.CancellationToken, expected?: SaveDestination): Promise<Installed | undefined> {
    this.#beginPersistenceOperation();
    try {
      return await this.#saveAs(targetUri, cancellation, expected);
    } finally {
      this.#endPersistenceOperation();
    }
  }

  /** Keep an already-open destination authoritative across another document's Save As. */
  /**
   * A save, a reopen or a native request refused for the folder of its file
   * (`isFolderRefusal`). Said while no notification for the folder is open:
   * - a native request or an instant-commit save (`request`): once until the
   *   folder is recorded again;
   * - a save VS Code asks for (`save`), which may be its own automatic save:
   *   not again for the same folder in the same state within
   *   `folderNoticeQuiet`, when the status bar and the output channel say so;
   * - Reload and File Revert (`command`): each time.
   * It offers Save As where one can be made, and no Reload. Returns a
   * cancellation, so that the editor shows nothing more for a save.
   */
  #refusedFolder(error: unknown, kind: 'request' | 'save' | 'command'): vsc.CancellationError | undefined {
    if (!isFolderRefusal(error)) return undefined;
    const folder = this.uri.toString().replace(/\/[^/]*$/, '');
    const shown = folderNotices.get(folder);
    if (shown) {
      shown.add(this);
      return new vsc.CancellationError();
    }
    if (this.#folderNoticed && kind === 'request') return new vsc.CancellationError();
    const offered = this.#saveAsRuns();
    const state = `${folder}\n${offered} ${lookUp(this.uri.fsPath.replace(/[\\/][^\\/]*$/, ''))}`;
    const now = folderNoticeQuiet.now();
    for (const [key, at] of folderNoticesShown) if (now - at >= folderNoticeQuiet.ms) folderNoticesShown.delete(key);
    if (kind === 'save' && folderNoticesShown.has(state)) {
      GlobalOutputChannel?.appendLine(`[Save refused: folder] ${this.fileParts.filename}`);
      // Not silent: the status bar says it in place of the notification.
      vsc.window.setStatusBarMessage(vsc.l10n.t("Not saved: the database's folder was replaced. Use Save As."), 8000);
      return new vsc.CancellationError();
    }
    folderNoticesShown.set(state, now);
    const documents = new Set<DatabaseDocument>([this]);
    folderNotices.set(folder, documents);
    const saveAs = vsc.l10n.t('Save As...');
    const message = offered
      // Without what a writer put before it.
      ? error.message.slice(error.message.indexOf("The folder of '"))
      : vsc.l10n.t(
        "The folder of '{0}' was replaced since it was opened, by one other accounts can change, and the database's file is no longer in it. Nothing is opened from that folder again: open the file from where it is now.",
        this.fileParts.filename
      );
    const closed = () => {
      if (folderNotices.get(folder) === documents) folderNotices.delete(folder);
      // The quiet time runs from when it closes.
      folderNoticesShown.set(state, folderNoticeQuiet.now());
      for (const document of documents) document.#folderNoticed = true;
    };
    void Promise.resolve(offered
      ? vsc.window.showErrorMessage(plainNotificationText(message), vsc.l10n.t('Save As...'))
      : vsc.window.showErrorMessage(plainNotificationText(message))).then(async answer => {
      closed();
      if (answer !== saveAs) return;
      // A document still open, whose Save As can be made: not one opened again by its name.
      let target: DatabaseDocument | undefined;
      for (const document of documents) {
        if (!document.#workerDisposeRequested && DocumentRegistry.get(await document.documentKey) === document && document.#saveAsRuns()) {
          target = document;
          break;
        }
      }
      if (!target) {
        GlobalOutputChannel?.appendLine('[Folder] Save As was not started: no document of that folder is open.');
        return;
      }
      await vsc.commands.executeCommand('vscode.openWith', target.uri, target.viewerProvider.viewType);
      await vsc.commands.executeCommand('workbench.action.files.saveAs');
    }).catch(failure => {
      closed();
      GlobalOutputChannel?.appendLine(`[Folder] ${failure instanceof Error ? failure.message : String(failure)}`);
    });
    return new vsc.CancellationError();
  }

  /**
   * Whether a Save As of this document can be made as it is: from memory, or
   * from its file while its name still leads to the file it was read from.
   */
  #saveAsRuns(): boolean {
    if (!this.isConnected || this.#connectionInvalidatedError) return false;
    if (this.#engineKind === 'wasm' && this.connectionState.storage !== 'paged') return true;
    return this.#openedFrom !== undefined && lookUp(this.uri.fsPath) === this.#openedFrom.file;
  }

  /** `#refusedFolder` for a save: once for an automatic one, which then knows it was refused. */
  #refusedSave(error: unknown): vsc.CancellationError | undefined {
    const automatic = this.#automaticSave;
    const refused = this.#refusedFolder(error, automatic === undefined ? 'save' : 'request');
    if (refused && automatic) automatic.refused = true;
    return refused;
  }

  /**
   * Refuses a reopen while the folder at this document's path is not the one
   * it was opened from and other accounts can change it (`assertFolderKept`).
   * Nothing at the path is left to the open to report. `followed`: not where
   * the folder it was opened from still has the file's name, so that the
   * reopen finds the file there (`#whereFileIs`).
   */
  #assertFolderForReopen(followed = true): void {
    if (this.#openedFolder === undefined || this.uri.scheme !== 'file' || import.meta.env?.VSCODE_BROWSER_EXT) return;
    const path = require('node:path') as typeof import('node:path');
    if (followed && this.#heldFolder?.entry(path.basename(this.uri.fsPath))) return;
    try {
      assertFolderKept(require('node:fs'), path.dirname(this.uri.fsPath), this.#openedFolder, path.basename(this.uri.fsPath), line => GlobalOutputChannel?.appendLine(line));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  /** Whether the folder at this document's path is not the one it was opened from. */
  #folderAtPathIsAnother(): boolean {
    if (this.#openedFolder === undefined || this.uri.scheme !== 'file' || import.meta.env?.VSCODE_BROWSER_EXT) return false;
    const path = require('node:path') as typeof import('node:path');
    return lookUp(path.dirname(this.uri.fsPath)) !== this.#openedFolder;
  }

  /**
   * Holds the folder `#openedFolder` names: `given`, the hold the open took
   * before its read, where that is the folder; otherwise as found where the
   * connection was opened (`#openedAt`).
   */
  #holdOpenedFolder(given?: HeldFolder): void {
    if (this.#heldFolder?.identity === this.#openedFolder) {
      if (given !== this.#heldFolder) given?.close();
      return;
    }
    this.#heldFolder?.close();
    this.#heldFolder = undefined;
    this.#openedLooks = undefined;
    if (this.#openedFolder === undefined || this.#openedAt === undefined || this.uri.scheme !== 'file' || import.meta.env?.VSCODE_BROWSER_EXT) {
      given?.close();
      return;
    }
    const fs = require('node:fs') as typeof import('node:fs');
    const path = require('node:path') as typeof import('node:path');
    if (given?.identity === this.#openedFolder) this.#heldFolder = given;
    else given?.close();
    try {
      this.#heldAt = fs.realpathSync.native(path.dirname(this.#openedAt));
      this.#heldFolder ??= holdFolder(fs, this.#heldAt, this.#openedFolder);
    } catch {
      // Not held: its own path is judged as before (`assertFolderKept`).
    }
    try {
      const looks = looksOf(this.#heldFolder?.inside('.') ?? this.#heldAt ?? '');
      if (looks?.id === this.#openedFolder) this.#openedLooks = looks;
    } catch {
      // Not known: a folder in its place is judged as before (`takesItsPlace`).
    }
  }

  /** `held` where it is the folder `openedFrom` records; otherwise it is let go. */
  static #keptHold(held: HeldFolder | undefined, openedFrom: DatabaseReadLocation | undefined): HeldFolder | undefined {
    if (held !== undefined && held.identity === openedFrom?.folder) return held;
    held?.close();
    return undefined;
  }

  /**
   * Where this document's file is now: its own path while the folder there is
   * the one it was opened from; while another folder is there, the path of the
   * folder it was opened from (`#heldFolder`) where that still has this
   * document's own file under its name (`#ownFileAt`); otherwise undefined,
   * and its own path is judged as before (`assertFolderKept`).
   * `showPath`, for a Reload, which shows what the path shows now: where that
   * folder is still where it was held, a link on the document's path was
   * changed, so the path is reopened as before (undefined).
   */
  async #whereFileIs(showPath = false): Promise<string | undefined> {
    const own = this.uri.fsPath;
    const held = this.#heldFolder;
    if (this.#openedFolder === undefined || this.uri.scheme !== 'file' || import.meta.env?.VSCODE_BROWSER_EXT) return own;
    const path = require('node:path') as typeof import('node:path');
    if (lookUp(path.dirname(own)) === this.#openedFolder) return own;
    const now = held === undefined ? undefined : await held.whereNow();
    if (now === undefined || (showPath && now === this.#heldAt)) return undefined;
    const located = path.join(now, path.basename(own));
    return this.#ownFileAt(located) ? located : undefined;
  }

  /**
   * How `located`, in the folder this document was opened from, is this
   * document's file (`#fileNow`): 'file', a regular file that is it; 'link',
   * a link that leads to it, in a folder other accounts cannot change, as for
   * the name a document opened through a link has; otherwise undefined.
   */
  #ownFileAt(located: string): 'file' | 'link' | undefined {
    if (this.#fileNow === undefined) return undefined;
    const fs = require('node:fs') as typeof import('node:fs');
    const path = require('node:path') as typeof import('node:path');
    try {
      const entry = fs.lstatSync(located, { bigint: true });
      if (entry.isFile()) return `${entry.dev}:${entry.ino}` === this.#fileNow ? 'file' : undefined;
      if (!entry.isSymbolicLink() || lookUp(located) !== this.#fileNow) return undefined;
      return othersMayChange(fs, path.dirname(fs.realpathSync.native(located))) ? undefined : 'link';
    } catch {
      return undefined;
    }
  }

  /**
   * Where a save of this document writes and what it expects there: its own
   * path and the folder it was opened from (`assertFolderKept` judges another
   * folder there), or, while its file is in that folder elsewhere
   * (`#whereFileIs`), the path there, held to that folder as a Save As is held
   * to its destination: a save that finds another folder there fails as
   * changed. A name that is a link is held to the folder it leads to.
   */
  async #saveTarget(): Promise<{ path: string; expected?: SaveDestination; moved: boolean }> {
    const own = this.uri.fsPath;
    const plain = { path: own, expected: this.#openedFolder ? { folder: this.#openedFolder } : undefined, moved: false };
    const where = this.uri.scheme === 'file' ? await this.#whereFileIs() : own;
    if (where === undefined || where === own) return plain;
    const fs = require('node:fs') as typeof import('node:fs');
    const path = require('node:path') as typeof import('node:path');
    let expected: SaveDestination;
    try {
      // Again right before the writer: only this document's own file there.
      const kind = this.#ownFileAt(where);
      if (kind === undefined) throw new Error(TARGET_CHANGED);
      const real = fs.realpathSync.native(where);
      const folder = identityOf(path.dirname(real));
      // A file of its own in another folder: not the folder it was opened from.
      if (kind === 'file' && folder !== this.#openedFolder) throw new Error(TARGET_CHANGED);
      expected = { folder, path: real, source: where };
    } catch (error) {
      throw new Error(TARGET_CHANGED, { cause: error });
    }
    this.#sayMoved(where);
    return { path: where, expected, moved: true };
  }

  /**
   * Says, once for each place, where this document's file is now when that is
   * away from its own path, with an action that opens it there.
   */
  #sayMoved(located: string): void {
    if (located === this.uri.fsPath || located === this.#saidMovedTo) return;
    this.#saidMovedTo = located;
    const folder = located.replace(/[\\/][^\\/]*$/, '');
    GlobalOutputChannel?.appendLine(`[Folder moved] ${this.fileParts.filename}: ${folder}`);
    void Promise.resolve(vsc.window.showInformationMessage(plainNotificationText(vsc.l10n.t(
      "'{0}' is in {1}. The path this tab opened no longer leads there; edits and saves go to the file in {1}.",
      this.fileParts.filename,
      folder
    )), vsc.l10n.t('Open There'))).then(async answer => {
      if (answer === vsc.l10n.t('Open There')) await vsc.commands.executeCommand('vscode.openWith', vsc.Uri.file(located), this.viewerProvider.viewType);
    }).catch(error => {
      GlobalOutputChannel?.appendLine(`[Folder moved] ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  /** `write` returns the file it left at this document's path, where it knows it: the reopen is held to it. */
  async replaceFromSaveAs(write: () => Promise<Installed | undefined>, cancellation: vsc.CancellationToken): Promise<void> {
    if (cancellation?.isCancellationRequested) throw new vsc.CancellationError();
    this.retainReference();
    let exclusiveOwned = false;
    let workerRetired = false;
    let written = false;
    try {
      const drain = this.#beginReloadExclusive('Save As');
      exclusiveOwned = true;
      if (drain) await drain;
      await this.ensureWritable();
      if (cancellation?.isCancellationRequested) throw new vsc.CancellationError();
      if (await this.databaseOperations.engineKind === 'wasm'
        && this.#modificationTracker.hasUncommittedChanges()) {
        throw new Error(vsc.l10n.t(
          'Cannot replace {0}: it has unsaved changes. Save or revert that database before using Save As to replace it.',
          this.fileParts.filename
        ));
      }
      await this.databaseOperations.ping();
      if (cancellation?.isCancellationRequested) throw new vsc.CancellationError();
      this.#connectionGeneration++;
      this.connectionState.isReadOnly = true;
      this.#connectionInvalidationListener?.dispose();
      this.#connectionInvalidationListener = undefined;
      // Windows also requires the destination's existing SQLite handle to be
      // closed before replacement. The barrier keeps its clients from writing
      // while the source owns the snapshot/rename, and its URI stays unchanged.
      workerRetired = true;
      this.workerMethods?.[Symbol.dispose]();
      const installed = await write();
      written = true;
      this.#resetHistoryToClean();
      try {
        await this.#reconnectFromDisk(false, installed);
      } catch (error) {
        throw reopenFailed(error, vsc.l10n.t(
          'The database was saved, but the destination could not be reopened. Use Reload Database before editing it.'
        ));
      }
      workerRetired = false;
      await this.#acknowledgeReloadedHostCheckpoint();
      this.#contentChangeEmitter.fire({ invalidateAllViewDocuments: true });
    } catch (error) {
      if (workerRetired && !written) {
        try {
          await this.#reconnectFromDisk(false);
          this.#contentChangeEmitter.fire({ invalidateAllViewDocuments: true });
        } catch (recoveryError) {
          throw new AggregateError([error, recoveryError], isFolderRefusal(recoveryError)
            ? recoveryError.message
            : vsc.l10n.t('Save As failed and the destination could not be reopened. Use Reload Database before editing it.'));
        }
      }
      throw error;
    } finally {
      if (exclusiveOwned) this.#endReloadExclusive();
      await this.dispose();
    }
  }

  async #saveAs(targetUri: vsc.Uri, cancellation: vsc.CancellationToken, expected?: SaveDestination): Promise<Installed | undefined> {
    if (cancellation?.isCancellationRequested) {
      throw new vsc.CancellationError();
    }
    const saveSignal = cancelTokenToAbortSignal(cancellation);
    if (this.connectionState.recoveredView || this.connectionState.besideRefused || this.connectionState.throughLink || this.connectionState.fileSystemReadOnly) {
      // A read-only view taken from a copy (recoveredView.ts) is written to
      // another file: over its own, whose journal still holds the transaction,
      // the save would finish that transaction there first. So is a database
      // beside which a file is not used, which a save over it would meet, and
      // one reached through a link its file system does not resolve, which a
      // save does not write through, and one on a file system that takes no writes.
      if (this.#initialOpenError) throw this.#initialOpenError;
      if (this.#connectionInvalidatedError) throw this.#connectionInvalidatedError;
      if (targetUri.toString() === this.uri.toString()
        || (targetUri.scheme === 'file' && this.#openedFrom !== undefined && lookUp(targetUri.fsPath) === this.#openedFrom.file)) {
        throw new Error(this.connectionState.recoveredView
          ? vsc.l10n.t("'{0}' is shown read-only from a copy, because its rollback journal holds a transaction. Save it with Save As to another file.", this.fileParts.filename)
          : this.connectionState.throughLink
            ? vsc.l10n.t("'{0}' is shown read-only, because it is reached through a link whose target this file system does not show. Save it with Save As to another file.", this.fileParts.filename)
            : this.connectionState.fileSystemReadOnly
              ? vsc.l10n.t("'{0}' is shown read-only, because its file system takes no writes. Save it with Save As to another file.", this.fileParts.filename)
              : vsc.l10n.t("'{0}' is shown read-only, because SQLite Explorer does not use a file beside it that SQLite would take as part of the database. Save it with Save As to another file.", this.fileParts.filename));
      }
    } else {
      await this.ensureWritable();
    }

    const pagedSaveAs = this.connectionState.storage === 'paged';
    if (pagedSaveAs && targetUri.scheme !== 'file') {
      throw pagedNonFilePersistenceError();
    }
    // A view without the changes its write-ahead log holds: the copy leaves
    // them out, and is written only once the user agrees.
    if (!(await this.confirmCopyWithoutLog()) || cancellation?.isCancellationRequested) throw new vsc.CancellationError();

    if (targetUri.scheme === 'file') {
        const priorReadOnlyState = this.connectionState.isReadOnly;
        let baseReplaced = false;
        let pagedExclusiveOwned = false;
        try {
            if (pagedSaveAs) {
              // Freeze and drain for the whole export/write window. This is
              // also required when an alias makes Save As replace the base.
              const drain = this.#beginPagedSaveExclusive();
              pagedExclusiveOwned = true;
              await drain;
              saveSignal?.throwIfAborted();
            }
            // Where the file is now, when its folder moved: the engine reads it there.
            const where = expected ? await this.#whereFileIs() : undefined;
            const source = where !== undefined && where !== this.uri.fsPath ? where : undefined;
            if (source !== undefined) this.#sayMoved(source);
            // Use optimized write/vacuum if available
            const result = await this.databaseOperations.writeToFile(
              targetUri.fsPath,
              saveSignal,
              source === undefined ? expected : { ...expected!, source }
            );
            baseReplaced = result?.requiresReopen === true;
            if (baseReplaced) {
              await this.#reconnectFromDisk(true, result!.installed);
            } else if (pagedSaveAs) {
              this.connectionState.isReadOnly = priorReadOnlyState;
            }
            if (pagedExclusiveOwned) {
              this.#endPagedSaveExclusive();
              pagedExclusiveOwned = false;
            }
            return result?.installed;
        } catch (e) {
             if (pagedSaveAs) {
               if (!baseReplaced) {
                 // No rename of the active base occurred, so the original
                 // overlay remains valid and can be edited/retried.
                 if (pagedExclusiveOwned) {
                   this.#endPagedSaveExclusive();
                   this.connectionState.isReadOnly = priorReadOnlyState;
                 }
                 if (saveSignal?.aborted && e === saveSignal.reason) {
                   throw new vsc.CancellationError();
                 }
                 throw e;
               }
               this.connectionState.isReadOnly = true;
               this.#pagedSaveRecoveryRequired = true;
               throw reopenFailed(e, PAGED_REOPEN_FAILED);
             }
             if (saveSignal?.aborted && e === saveSignal.reason) {
               throw new vsc.CancellationError();
             }
             // The file was saved and only its reopen failed.
             if (baseReplaced) {
               throw reopenFailed(e, vsc.l10n.t(
                 'The database was saved, but the destination could not be reopened. Use Reload Database before editing it.'
               ));
             }
             throw new Error(
               `Failed to save database atomically: ${e instanceof Error ? e.message : String(e)}`,
               { cause: e }
             );
        }
    }

    // The paged and local-file cases cannot reach this whole-image path. It is
    // reserved for non-file workspace providers.
    const destinationGeneration = await captureWorkspaceFileGeneration(targetUri, this.#destinationReadLimit(), tellWorkspaceSave);
    await assertNothingBesideNewDestination(targetUri, destinationGeneration, logWorkspaceSaveWarning);
    saveSignal?.throwIfAborted();
    const binaryContent = await this.databaseOperations.serializeDatabase(saveSignal);
    saveSignal?.throwIfAborted();
    const fileSizeLimit = this.getFileSizeLimit();
    if (fileSizeLimit !== 0 && binaryContent.byteLength > fileSizeLimit) {
      throw new Error(vsc.l10n.t('Database too large for copy operation'));
    }

    try {
      await replaceWorkspaceFile(
        targetUri,
        binaryContent,
        destinationGeneration,
        saveSignal,
        logWorkspaceSaveWarning,
        this.viewerProvider.context.globalStorageUri
      );
    } catch (error) {
      if (saveSignal?.aborted && error === saveSignal.reason) {
        throw new vsc.CancellationError();
      }
      logWorkspaceSaveFailure(error);
      throw error;
    }
  }

  /**
   * Revert to last saved state.
   */
  async revert(cancellation: vsc.CancellationToken): Promise<void> {
    const mutationDrain = this.#beginReloadExclusive('File Revert');
    try {
      if (mutationDrain) await mutationDrain;
      await this.#revert(cancellation);
    } catch (error) {
      // VS Code shows nothing of a failed revert.
      throw this.#refusedFolder(error, 'command') ?? error;
    } finally {
      this.#endReloadExclusive();
    }
  }

  async #revert(cancellation: vsc.CancellationToken): Promise<void> {
    await this.ensureWritable();
    const historyBarriers = this.#modificationTracker.getUncommittedHistoryBarriers();
    if (historyBarriers.some(entry => entry.undoBarrierKind !== 'persistent_pragma')) {
      const message = vsc.l10n.t(
        'The prior value was not retained for an oversized-cell replacement. ' +
        'File Revert cannot cross that edit; save the database first to establish a new baseline.'
      );
      await vsc.window.showWarningMessage(plainNotificationText(message));
      throw new Error('File Revert cannot cross an unsaved oversized-cell history barrier');
    }
    if (this.#modificationTracker.hasEvictedUncommittedEntries) {
      // Reverting the retained entries would stop short of the saved state.
      // VS Code neither waits for Revert nor shows its error, so warn here.
      const message = vsc.l10n.t(
        'Undo history no longer holds every change made since the last save, so File Revert ' +
        'cannot restore the saved database. Nothing was reverted.'
      );
      showWarningWithoutWaiting(message, 'File Revert warning failed');
      throw new Error(message);
    }
    let invalidatedByRecoveryReload = false;
    try {
      if (historyBarriers.length > 0) {
        // Persistent PRAGMAs are deliberately forward-only: auto_vacuum in
        // particular cannot always be restored by assigning the prior value.
        // File Revert can safely discard the overlay by reopening saved bytes.
        await this.#reloadFromDisk();
        this.#modificationTracker.rollbackToCheckpoint();
        invalidatedByRecoveryReload = true;
      } else {
        // Revert mutates the live engine by replaying retained history; it never
        // serializes a whole database image, including for paged documents.
        await revertDatabaseToSaved(
          this.databaseOperations,
          this.#modificationTracker,
          cancelTokenToAbortSignal(cancellation)
        );
      }
    } catch (error) {
      // A WebAssembly revert the worker stopped when the host would have
      // stopped waiting for it (withinHostWait) rolled back its last step;
      // opening the saved file again is the revert it was making.
      const stoppedByWorker = editLimitReached(error) !== undefined
        && (await this.databaseOperations.engineKind) !== 'native';
      if (!isInvocationTimeoutError(error) && !stoppedByWorker) throw error;

      // The worker may still be mutating after a host-side timeout. Queue a
      // fresh connection behind it and only reconcile history after the active
      // database has been reopened, preventing the tracker from describing an
      // unknown intermediate database state.
      GlobalOutputChannel?.appendLine(
        `[Revert recovery] ${(error as Error).message}; the document state may be inconsistent. Reloading from disk.`
      );
      try {
        const engineKind = await this.databaseOperations.engineKind;
        if (engineKind === 'native') {
          // Native requests are processed serially by the txiki worker. Reopening
          // through the same bundle therefore waits behind the timed-out mutation
          // and gives this document a fresh handle to its post-mortem disk state.
          // Do not clean the tracker until that reconnect barrier has completed.
          this.#connectionGeneration++;
          // The file is opened again once the process the host stopped
          // waiting for has ended (Symbol.asyncDispose).
          await this.workerMethods?.[Symbol.asyncDispose]?.().catch(cleanupError => {
            GlobalOutputChannel?.appendLine(`[Revert recovery] Ending the native engine's process failed: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`);
          });
          await this.#reconnectFromDisk();
          this.#contentChangeEmitter.fire({ invalidateAllViewDocuments: true });
        } else {
          // This recovery already runs inside revert's tracked mutation. Calling
          // the public Reload entry point would wait for its own active mutation
          // forever; use the internal replacement operation and retain Revert's
          // existing checkpoint rollback below.
          await this.#reloadFromDisk();
        }
        this.#modificationTracker.rollbackToCheckpoint();
        invalidatedByRecoveryReload = true;
      } catch (reloadError) {
        const details = reloadError instanceof Error ? reloadError.message : String(reloadError);
        throw new Error(
          `File Revert timed out and the document state may be inconsistent. Automatic reload failed: ${details}`,
          { cause: error }
        );
      }
    }
    if (!invalidatedByRecoveryReload) {
      this.#contentChangeEmitter.fire({ invalidateAllViewDocuments: true });
    }
  }

  // ============================================================================
  // Auto-save
  // ============================================================================

  #autoSaveFailureNotified = false;

  async #autoSaveIfNeeded(): Promise<void> {
    const automatic = { refused: false };
    try {
      if (this.autoCommitEnabled) {
        this.#automaticSave = automatic;
        await this.triggerSave();
      }
    } catch (err) {
      if (automatic.refused) {
        // Said by #refusedFolder once; the save is held until the user acts.
        GlobalOutputChannel?.appendLine('[Auto-save refused: folder]');
        return;
      }
      if (isSaveCancellation(err)) {
        // Starting another custom-editor Save cancels the previous host request.
        // Keep unsaved edits retryable; cancellation is not a failed write.
        GlobalOutputChannel?.appendLine('[Auto-save cancelled]');
        return;
      }
      const errorMessage = err instanceof Error ? err.message : String(err);
      GlobalOutputChannel?.appendLine(`[Auto-save failed] ${errorMessage}`);
      if (!this.#autoSaveFailureNotified) {
        // One failed-save episode can contain many edits. Keep its retry state
        // and one visible warning until a current save request actually succeeds.
        this.#autoSaveFailureNotified = true;
        try {
          void Promise.resolve(vsc.window.showErrorMessage(plainNotificationText(vsc.l10n.t(
            'Auto-save failed for {0}: {1}. Changes remain unsaved. Keep the database editor open and retry Save.',
            this.fileParts.filename,
            errorMessage
          )))).catch(error => {
            GlobalOutputChannel?.appendLine(`[Auto-save notification failed] ${error instanceof Error ? error.message : String(error)}`);
          });
        } catch (error) {
          GlobalOutputChannel?.appendLine(`[Auto-save notification failed] ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    } finally {
      if (this.#automaticSave === automatic) this.#automaticSave = undefined;
    }
  }

  // A document can be shared by panels owned by different editor providers.
  // Track every panel here so an inactive sibling cannot hide an active view.
  readonly #activeViewers = new Set<vsc.WebviewPanel>();

  setViewerActive(viewer: vsc.WebviewPanel, active: boolean): void {
    if (active) {
      this.#activeViewers.add(viewer);
    } else {
      this.#activeViewers.delete(viewer);
    }
  }

  removeViewer(viewer: vsc.WebviewPanel): void {
    this.#activeViewers.delete(viewer);
  }

  #savePending = false;
  #saveRequestGeneration = 0;
  /** Set while an instant-commit save is under way, for the save VS Code makes of it. */
  #automaticSave: { refused: boolean } | undefined;
  get hasPendingSave(): boolean {
    return this.#savePending;
  }

  async triggerSave(): Promise<void> {
    const requestGeneration = ++this.#saveRequestGeneration;
    this.#savePending = true;
    try {
      // Imports and SQL workspaces can edit a database while a text preview is
      // active. Save its URI through VS Code so the custom-editor save point
      // advances with the database's checkpoint without changing editor focus.
      const saved = await vsc.workspace.save(this.uri);
      if (!saved) {
        throw new Error(vsc.l10n.t(
          'VS Code could not save {0}. Keep the database editor open and retry Save.',
          this.fileParts.filename
        ));
      }
      // A newer request owns the pending state. Its result, not this older
      // request, determines whether another activation must retry the save.
      if (requestGeneration === this.#saveRequestGeneration) {
        this.#savePending = false;
        this.#autoSaveFailureNotified = false;
      }
    } catch (error) {
      if (requestGeneration === this.#saveRequestGeneration) {
        this.#savePending = !isSaveCancellation(error)
          || this.#modificationTracker.hasUncommittedChanges();
      }
      throw error;
    }
  }

  // ============================================================================
  // Database Access
  // ============================================================================

  get databaseOperations(): DatabaseOperations {
    if (!this.connectionState.databaseOps) {
      throw this.#initialOpenError ?? new Error('The database is not connected');
    }
    return this.connectionState.databaseOps;
  }

  get isReadOnlyMode(): boolean {
    return this.connectionState.isReadOnly ?? false;
  }

  /** Read-only because its write-ahead log holds changes the engine did not read (`EstablishedDatabaseConnection.walFramesUnread`). */
  get walFramesUnread(): boolean {
    return this.connectionState.walFramesUnread === true;
  }

  /**
   * Before Save As or a table export writes a copy of a document whose
   * write-ahead log holds changes the engine did not read: asks, in one modal
   * dialog, whether to write a copy without them. True to go on, and always
   * for any other document.
   */
  async confirmCopyWithoutLog(): Promise<boolean> {
    if (!this.walFramesUnread) return true;
    const proceed = vsc.l10n.t('Continue');
    const answer = await vsc.window.showWarningMessage(
      plainNotificationText(vsc.l10n.t("The file written will leave out the changes still in the write-ahead log of '{0}', which this read-only view does not show.", this.fileParts.filename)),
      { modal: true },
      proceed
    );
    return answer === proceed;
  }

  /** True only while edits can persist through the page-on-demand overlay. */
  get isPagedWritableMode(): boolean {
    return this.connectionState.storage === 'paged' && !this.isReadOnlyMode;
  }

  /** Snapshot for the non-production desktop host-integration API. */
  async getDesktopTestState(): Promise<DesktopTestDocumentState> {
    const engineKind = await this.databaseOperations.engineKind;
    return {
      referenceCount: this.#referenceCount,
      engineKind,
      storage: engineKind === 'native'
        ? 'native'
        : this.connectionState.storage ?? 'memory',
      readOnly: this.isReadOnlyMode,
      dirty: this.#modificationTracker.hasUncommittedChanges(),
      workerDisposeRequested: this.#workerDisposeRequested,
      resolvedEditorCount: Array.from(this.viewerProvider.webviews.get(this.uri)).length
    };
  }

  get cellEditBehavior(): string {
    const config = vsc.workspace.getConfiguration(ConfigurationSection);
    return config.get<string>('doubleClickBehavior', 'inline');
  }

  /**
   * Reload database from disk.
   */
  async reloadFromDisk(): Promise<DatabaseOperations> {
    try {
      // Judged by its path only where its file is not in the folder it was opened from.
      if (this.#folderAtPathIsAnother() && (await this.#whereFileIs(true)) === undefined) this.#assertFolderForReopen(false);
    } catch (error) {
      throw this.#refusedFolder(error, 'command') ?? error;
    }
    if (this.#pagedSaveRecoveryRequired) {
      // The atomic rename already committed the saved image. The stale engine
      // cannot be mutated while #pagedSaveExclusive remains raised, so this one
      // disk reopen is safe by construction and is the recovery prescribed by
      // the post-save error. Claim the attempt before awaiting so concurrent
      // Reload requests still hit the ordinary exclusive barrier.
      this.#pagedSaveRecoveryRequired = false;
      try {
        const reloaded = await this.#reloadFromDisk();
        this.#endPagedSaveExclusive();
        return reloaded;
      } catch (error) {
        this.#pagedSaveRecoveryRequired = true;
        throw error;
      }
    }

    // Reload is a destructive connection operation, not an ordinary mutation.
    // Claim exclusivity synchronously, then wait for every already-admitted
    // backend write to finish its history/event bookkeeping before deciding
    // whether there is anything to discard.
    const mutationDrain = this.#beginReloadExclusive();
    try {
      if (mutationDrain) await mutationDrain;
      if (this.#initialConnectionFactory) return await this.#retryInitialConnection();
      if (this.#modificationTracker.hasUncommittedChanges()) {
        const answer = await vsc.window.showWarningMessage(
          vsc.l10n.t(
            'Reloading from disk clears the current undo/redo history. ' +
            'Changes not present in the database file will be discarded. Continue?'
          ),
          { modal: true },
          { title: vsc.l10n.t('Reload from Disk'), value: true },
          { title: vsc.l10n.t('Cancel'), value: false, isCloseAffordance: true }
        );
        if (!answer?.value) throw new vsc.CancellationError();
      }

      const reloaded = await this.#reloadFromDisk();
      this.#resetHistoryToClean();
      await this.#acknowledgeReloadedHostCheckpoint();
      return reloaded;
    } finally {
      this.#endReloadExclusive();
    }
  }

  async #reloadFromDisk(): Promise<DatabaseOperations> {
    this.#assertFolderForReopen();
    // Advance before the first await. Host mutations that already captured this
    // document must not finish a preliminary read and then dispatch their write
    // into the replacement worker endpoint.
    this.#connectionGeneration++;
    const currentOps = this.databaseOperations;
    await currentOps.engineKind;

    // Native SQLite retains an open descriptor. An external atomic rename leaves
    // that handle attached to the old inode just as surely as a WASM database
    // retains its old in-memory image, so both engines must reopen here.
    const reloadedOps = await this.#reconnectFromDisk(true, undefined, true);
    this.#openedFolder = this.#openedFrom?.folder;
    this.#holdOpenedFolder();
    this.#folderNoticed = false;

    // File Revert and sidebar Reload both replace the database's externally
    // observable contents. Invalidate every open virtual view definition so
    // VS Code re-reads its SQL and mtime from the active engine.
    this.#contentChangeEmitter.fire({ invalidateAllViewDocuments: true });
    return reloadedOps;
  }

  async #retryInitialConnection(): Promise<DatabaseOperations> {
    const factory = this.#initialConnectionFactory;
    if (!factory) throw new Error('The database has no pending initial connection');
    this.#connectionGeneration++;
    let opened: OpenedDocumentConnection;
    try {
      opened = await factory();
    } catch (error) {
      this.#initialOpenError = error instanceof Error ? error : new Error(String(error));
      throw error;
    }
    if (this.#workerDisposeRequested || this.#referenceCount === 0) {
      const error = new Error('Database document was disposed while opening its connection');
      try { opened.workerMethods[Symbol.dispose](); }
      catch (cleanupError) {
        throw new AggregateError([error, cleanupError], 'The document was disposed and its new worker could not be closed');
      }
      throw error;
    }

    this.connectionState = opened.connectionState;
    this.workerMethods = opened.workerMethods;
    this.autoCommitEnabled = opened.autoCommit;
    this.#forceReadOnlyOnReconnect = opened.forceReadOnlyOnReconnect;
    if (opened.tracker) {
      this.#modificationTracker = opened.tracker;
      if (!opened.connectionState.isReadOnly) {
        for (const entry of opened.tracker.getUncommittedEntries()) {
          this.#restoredEditEvents.set(entry, this.#createEditEvent(entry));
        }
      }
    }
    this.#pinUnsavedHistoryFor(opened.engineKind);
    this.#foreignKeysOff = opened.foreignKeysOff;
    this.#openedFrom = opened.openedFrom;
    this.#fileNow = opened.openedFrom?.file;
    this.#openedFolder ??= opened.openedFrom?.folder;
    this.#openedAt = opened.openedAt;
    this.#holdOpenedFolder();
    this.#initialConnectionFactory = undefined;
    this.#initialOpenError = undefined;
    this.#observeConnectionInvalidation(opened.connectionState);
    this.#contentChangeEmitter.fire({ invalidateAllViewDocuments: true });
    return opened.connectionState.databaseOps;
  }

  /**
   * Replace the active engine handle with a newly opened connection to this
   * file. `installed`: the file a save of this document left at its path,
   * which the new connection must have read. `showPath`: a Reload
   * (`#whereFileIs`).
   */
  async #reconnectFromDisk(disposePrevious: boolean = true, installed?: { dev: bigint; ino: bigint }, showPath = false): Promise<DatabaseOperations> {
    // Opened where the file is now: in the folder it was opened from, wherever
    // that is, and only in that folder; or by its own path, judged as before.
    const where = await this.#whereFileIs(showPath);
    if (where === undefined) this.#assertFolderForReopen(false);
    const openUri = where === undefined || where === this.uri.fsPath ? this.uri : vsc.Uri.file(where);
    const followed = openUri === this.uri ? undefined : this.#openedFolder;
    const filename = this.fileParts.filename;
    const replacementBundle = await this.connectionFactory();
    let result: EstablishedDatabaseConnection;
    let databaseOps: DatabaseOperations;
    let engineKind: 'native' | 'wasm';
    let foreignKeysOff: boolean;
    let openedFrom: DatabaseReadLocation | undefined;
    let held = folderBeforeRead(openUri);
    try {
      result = await replacementBundle.establishConnection(
        openUri,
        filename,
        this.#forceReadOnlyOnReconnect,
        this.autoCommitEnabled,
        undefined,
        followed
      );
      if (installed && result.file !== `${installed.dev}:${installed.ino}`) throw new Error(PAGED_FILE_CHANGED_MESSAGE);
      openedFrom = databaseReadLocation(openUri, result.file, held, result.folder);
      held = DatabaseDocument.#keptHold(held, openedFrom);
      if (followed !== undefined && openedFrom?.folder !== followed) throw new Error(FOLDER_MOVED_AGAIN);
      databaseOps = withSqlLogging(
        result.databaseOps,
        filename,
        this.viewerProvider.outputChannel
      );
      // A reconnect can land on the other engine, when native stops opening the file.
      engineKind = await databaseOps.engineKind;
      foreignKeysOff = engineKind === 'wasm' && !await readForeignKeysEnforced(databaseOps);
    } catch (error) {
      held?.close();
      try {
        replacementBundle.workerMethods[Symbol.dispose]();
      } catch (cleanupError) {
        throw new AggregateError(
          [error, cleanupError],
          'Opening the replacement database connection failed and its worker could not be disposed'
        );
      }
      throw error;
    }

    if (this.#workerDisposeRequested) {
      held?.close();
      const disposedError = new Error('Database document was disposed while reopening its connection');
      try {
        replacementBundle.workerMethods[Symbol.dispose]();
      } catch (cleanupError) {
        throw new AggregateError(
          [disposedError, cleanupError],
          'The document was disposed while reopening and the replacement worker could not be disposed'
        );
      }
      throw disposedError;
    }

    const nextConnectionState: EstablishedDatabaseConnection = {
      databaseOps,
      isReadOnly: this.#forceReadOnlyOnReconnect || !!result.isReadOnly,
      storage: result.storage,
      recoveredView: result.recoveredView,
      besideRefused: result.besideRefused,
      throughLink: result.throughLink,
      fileSystemReadOnly: result.fileSystemReadOnly,
      walFramesUnread: result.walFramesUnread,
      onDidInvalidate: result.onDidInvalidate,
      onFolderReplaced: result.onFolderReplaced,
      onFolderMoved: result.onFolderMoved
    };

    const previousWorkerMethods = this.workerMethods;
    this.workerMethods = replacementBundle.workerMethods;
    this.connectionState = nextConnectionState;
    this.#openedFrom = openedFrom;
    this.#fileNow = openedFrom?.file;
    this.#openedAt = openUri.fsPath;
    this.#openedFolder ??= this.#openedFrom?.folder;
    this.#holdOpenedFolder(held);
    if (followed !== undefined) this.#sayMoved(openUri.fsPath);
    this.#pinUnsavedHistoryFor(engineKind);
    this.#foreignKeysOff = foreignKeysOff;
    this.#observeConnectionInvalidation(nextConnectionState);
    try {
      if (disposePrevious) previousWorkerMethods?.[Symbol.dispose]();
    } catch (error) {
      // The new connection is already authoritative. Failing the Reload now
      // would leave callers believing the old database is still active, so
      // surface cleanup failure diagnostically without rolling back the swap.
      const message = error instanceof Error ? error.message : String(error);
      (this.viewerProvider.outputChannel ?? GlobalOutputChannel)?.appendLine(
        `[Connection cleanup failed] ${message}`
      );
      void vsc.window.showErrorMessage(plainNotificationText(vsc.l10n.t(
        'The database was reloaded, but its previous worker could not be closed: {0}',
        message
      )));
    }
    return databaseOps;
  }

  // ============================================================================
  // Backup (Hot Exit)
  // ============================================================================

  async backup(
    destination: vsc.Uri,
    cancellation: vsc.CancellationToken
  ): Promise<vsc.CustomDocumentBackup> {
    if (cancellation?.isCancellationRequested) {
      throw new vsc.CancellationError();
    }
    if (this.#initialOpenError) throw this.#initialOpenError;
    const engineKind = await this.databaseOperations.engineKind;
    if (!this.#connectionInvalidatedError && engineKind === 'native') {
      try {
        // Backup can be the first activity after an external replacement. Let
        // native identity admission retire that file's history before encoding
        // it, without materializing the database or replaying any edits.
        await this.databaseOperations.ping();
      } catch (error) {
        if (!isDatabaseConnectionInvalidatedError(error) || !this.#connectionInvalidatedError) throw error;
      }
    }
    // Hot-exit persists only ModificationTracker history. It never copies the
    // database image, so a multi-gigabyte paged base is not materialized here.
    // The engine goes with it: the restore must reopen the same one.
    // Where the file is, when its folder moved away from the document's path:
    // the restore opens it there while that folder is still there.
    const where = this.#openedFolder === undefined ? undefined : await this.#whereFileIs().catch(() => undefined);
    const serializedState = this.#modificationTracker.serialize(
      engineKind,
      where === undefined || where === this.uri.fsPath ? undefined : { path: where, folder: this.#openedFolder! },
      engineKind === 'wasm' ? (this.#foreignKeysOff ? 0 : 1) : undefined
    );
    if (cancellation?.isCancellationRequested) {
      throw new vsc.CancellationError();
    }
    await vsc.workspace.fs.writeFile(destination, serializedState);

    return {
      id: destination.toString(),
      delete: async () => {
        try {
          await vsc.workspace.fs.delete(destination);
        } catch (err) {
          // Ignore errors during backup deletion (e.g. file already deleted)
          GlobalOutputChannel?.appendLine(`[Backup deletion failed] ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    };
  }
}
