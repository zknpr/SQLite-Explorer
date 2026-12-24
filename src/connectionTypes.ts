/**
 * Database Connection Bundle Types
 *
 * Defines interfaces for database connection management.
 * Abstracts over worker creation and communication.
 */

import type { Event, Uri } from 'vscode';
import type { DatabaseConnectionInvalidatedError } from './core/database-connection-invalidated';
import type { DatabaseOperations, CellValue, QueryResultSet, DatabaseInitConfig, DatabaseInitResult } from './core/types';
import type { ModuleCheckResult } from './core/virtual-table-modules';

// ============================================================================
// Connection Bundle Interface
// ============================================================================

/**
 * Database connection bundle.
 *
 * Provides methods for:
 * - Accessing worker thread methods
 * - Establishing database connections
 */
export interface EstablishedDatabaseConnection {
  databaseOps: DatabaseOperations;
  isReadOnly?: boolean;
  storage?: DatabaseInitResult['storage'];
  /** The local file the engine read, as `device:file number` (DatabaseInitResult.file). */
  file?: string;
  /**
   * A read-only view of `file` taken from a copy (recoveredView.ts): the file's
   * journal holds a transaction this engine does not finish on it. Save As
   * writes the view to another file.
   */
  recoveredView?: boolean;
  /**
   * Read-only because a file beside `file` that SQLite would take as part of
   * the database is not used (`assertSidecarsUsable`, or the native engine's
   * check): a save would refuse it. Save As writes the database to another file.
   */
  besideRefused?: boolean;
  /**
   * Read-only because `file` is reached through a link that its workspace
   * file system does not resolve: the journal and log SQLite keeps beside the
   * file the link leads to cannot be looked at, and a save onto a link is
   * refused (atomicWorkspaceWrite.ts). Save As writes the database to another
   * file.
   */
  throughLink?: boolean;
  /**
   * Read-only because VS Code says that the file system of the database's URI
   * takes no writes (`isWritableFileSystem`), as Git's does. Save As writes the
   * database to another file.
   */
  fileSystemReadOnly?: boolean;
  /**
   * Read-only because the write-ahead log beside `file` holds changes this
   * engine did not read (WebAssembly). A table export, and Save As where it is
   * offered, ask before they write a copy, which leaves those changes out.
   */
  walFramesUnread?: boolean;
  /**
   * Native only: the folder the worker opened `file` in by its name there,
   * as `device:file number`, where the worker reported the file it opened.
   */
  folder?: string;
  /** Terminal loss of native connection state; recovery requires an explicit reload. */
  onDidInvalidate?: Event<DatabaseConnectionInvalidatedError>;
  /** Native only: hands `listener` each request refused for the folder of the file (`assertFolderKept`). */
  onFolderReplaced?(listener: (error: Error) => void): void;
  /**
   * Native only: calls `listener` at a request that found another folder at
   * the file's path while the folder it was opened in, held by the worker,
   * still has the file under its name. The request is made there.
   */
  onFolderMoved?(listener: () => void): void;
  /**
   * Native only: the main-schema virtual tables whose module, one of
   * `modules`, this engine lacks (core/virtual-table-modules.ts). The factory
   * calls it once, right after the open, to pick the engine.
   */
  findTablesWithMissingModules?(modules: readonly string[]): Promise<ModuleCheckResult>;
  /**
   * Native only: set when the open could not be checked by the file it
   * reached (no runtime library), to the folder on the way to the file that
   * other accounts may rename in. The factory then opens the file with the
   * WebAssembly engine where it can.
   */
  openedByName?: string;
  /**
   * Native only: release the database's file locks before the connection is
   * given up. The worker closes the database, which also removes the -wal
   * and -shm its open created; when closing would checkpoint a -wal that was
   * there before or holds changes, the worker is killed instead and this
   * resolves once its process is gone.
   */
  closeDatabase?(): Promise<void>;
}

export interface DatabaseConnectionBundle {
  /**
   * Proxy to worker thread methods.
   * Includes dispose symbol for cleanup.
   */
  workerMethods: {
    initializeDatabase: (filename: string, config: DatabaseInitConfig) => Promise<DatabaseInitResult>;
    runQuery: (
      sql: string,
      params?: CellValue[],
      cancellationFlag?: Int32Array
    ) => Promise<QueryResultSet[]>;
    exportDatabase: () => Promise<Uint8Array>;
    [Symbol.dispose]: () => void;
    /**
     * Native engine: as Symbol.dispose, with its process stopped by a signal
     * and the promise resolved once that process has ended or been given up on.
     */
    [Symbol.asyncDispose]?: () => Promise<void>;
  };

  /**
   * Establish a connection to a database file.
   *
   * @param fileUri - URI of the database file
   * @param displayName - Filename for display purposes
   * @param forceReadOnly - Whether to open in read-only mode
   * @param autoCommit - Whether to auto-commit changes
   * @param backupEngine - For a hot-exit restore, the engine its backup was
   *   written on. Native has already written the backup's unsaved edits to the
   *   file and WebAssembly replays them, so the restore reopens that engine.
   * @param folder - The folder (`dev:ino`) the file must be opened in, where
   *   a document follows its file to a folder that moved: native refuses
   *   another before its worker opens anything.
   * @param besideRefusal - WebAssembly only: the native engine's refusal of a
   *   file beside the database, where this open follows it. The notices of
   *   the open then say how to open the database for edits.
   * @returns Database operations handle and read-only flag
   */
  establishConnection(
    fileUri: Uri,
    displayName: string,
    forceReadOnly?: boolean,
    autoCommit?: boolean,
    backupEngine?: 'native' | 'wasm',
    folder?: string,
    besideRefusal?: string
  ): EstablishedDatabaseConnection | PromiseLike<EstablishedDatabaseConnection>;
}
