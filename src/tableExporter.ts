/**
 * Export Table Command
 *
 * Exports table data to CSV, JSON, or SQL format.
 * Handles proper escaping and formatting for each output type.
 */

import * as vsc from 'vscode';
import type { TelemetryReporter } from '@vscode/extension-telemetry';
import type { CellValue, DbParams, ExportOptions } from './core/types';
import type { DatabaseDocument } from './databaseModel';
import { DocumentRegistry } from './documentRegistry';
import { escapeIdentifier, cellValueToSql } from './core/sql-utils';
import { encodeCsvExportText, encodeCsvFirstRecord, quotedCsvField } from './core/export-encoding';
import { getNodeFs } from './core/sqlite-db';
import { assertDatabaseFolderUnchanged, assertMadeInFolder, confirmFileReplacement, replacedFileElsewhere } from './fileReplacementConfirmation';
import { replaceWorkspaceFile } from './atomicWorkspaceWrite';
import {
  EXPORT_CELL_CHUNK_BYTES,
  bindCancellationSignal,
  streamTableExport,
  type AsyncExportSink,
  type ExportCancellation
} from './tableExportStreaming';
import { crypto as webCrypto } from './platform/cryptoShim';
import { openForReadingSync } from './core/open-without-waiting';
import { plainNotificationText } from './notificationText';
import { dropEntriesQuietly, entriesUnknown, keepAccessEntriesQuietly, letsInMoreThan, madeBare } from './posixAccessEntries';
import { ReplacedFileAccessList } from './windowsAccessList';
import { freeSpaceOf, freeSpaceReserve } from './freeSpace';
import {
  replacementFileMetadataFromStats,
  restoreTemporaryMetadata,
  type OwnershipPreservationFailure,
  type ReplacementFileMetadata
} from './fileReplacementMetadata';
export {
  EXPORT_CELL_CHUNK_BYTES,
  streamTableExport
} from './tableExportStreaming';

/**
 * `workspace.fs.writeFile` accepts one complete Uint8Array and exposes no
 * writable-stream API. Cap the UTF-8 output at 16 MiB so chunk collection plus
 * the final contiguous buffer stays bounded while remote/web workspaces lack a
 * real streaming destination. Local filesystem exports have no such cap.
 */
export const NON_LOCAL_EXPORT_MAX_BYTES = 16 * 1024 * 1024;

const NON_LOCAL_CAP_DESCRIPTION =
  '16 MiB (16,777,216 bytes)';
const NON_LOCAL_EXPORT_PAGE_BYTES = 64 * 1024;
const LOCAL_EXPORT_BUFFER_BYTES = 64 * 1024;

interface BinaryExportSink extends AsyncExportSink {
  writeBytes(bytes: Uint8Array): Promise<void>;
  /** How many bytes it has taken. */
  readonly byteCount: number;
}

/** How often an export's notification says how far it is. */
const PROGRESS_INTERVAL_MS = 500;

/** `sink`, with what it has taken told to `report` while the export runs. */
function reporting(sink: BinaryExportSink, report?: (message: string) => void): AsyncExportSink {
  if (!report) return sink;
  let rows = 0;
  let last = Date.now();
  return {
    rows(count) { rows = count; },
    async write(chunk) {
      await sink.write(chunk);
      const now = Date.now();
      if (now - last < PROGRESS_INTERVAL_MS) return;
      last = now;
      report(vsc.l10n.t(
        '{0} rows, {1} MiB written',
        rows.toLocaleString(),
        (sink.byteCount / (1024 * 1024)).toLocaleString(undefined, { maximumFractionDigits: 1 })
      ));
    }
  };
}

/** How much an export writes at most before it looks again at what its volume has free. */
const FREE_SPACE_LOOK_BYTES = 16 * 1024 * 1024;

/**
 * Asked before each write into `folder`: throws before the volume's reserve
 * is written to. A volume that does not say what it has free is not judged.
 */
function freeSpaceGuard(fs: NodeFs, folder: string): (bytes: number) => Promise<void> {
  let reserve: number | undefined;
  // What may be written before the volume is looked at again.
  let allowed = 0;
  return async bytes => {
    if (bytes > allowed) {
      const free = await freeSpaceOf(fs, folder);
      if (free === undefined || (reserve === undefined && free <= 0)) allowed = Infinity;
      else {
        reserve ??= freeSpaceReserve(free);
        allowed = Math.min(bytes + FREE_SPACE_LOOK_BYTES, free - reserve);
        if (allowed < bytes) {
          throw new Error(vsc.l10n.t(
            "The export was stopped before it filled the volume that holds '{0}'. The destination was not changed. Free some space or choose another destination.",
            folder
          ));
        }
      }
    }
    allowed -= bytes;
  };
}

/**
 * Minimal writable sink consumed by the streaming exporters. Satisfied by Node's
 * `fs.WriteStream` and by lightweight in-memory test doubles alike: the exporters
 * only ever call `write()` with a string chunk, so requiring the full
 * `NodeJS.WritableStream` surface would be unnecessary and would reject valid stubs.
 */
export interface ExportWritable {
  write(chunk: string): void;
}

export interface FormatHelper {
  extension: string;
  streamStart(stream: ExportWritable): void;
  streamWriteBatch(stream: ExportWritable, headers: string[], rows: CellValue[][], isFirstBatch: boolean): void;
  streamEnd(stream: ExportWritable): void;
  exportMemory(headers: string[], rows: CellValue[][]): string;
}

export type ExportTableCommandResult =
  | { success: true; rowCount: number; destination: string }
  | { success: false; cancelled: true }
  | { success: false; cancelled?: false; message: string };

function showExportNotification(notification: PromiseLike<unknown> | unknown): void {
  // VS Code notification promises resolve only after dismissal. The export RPC
  // must settle when the file operation does, or the webview remains stuck on
  // "Exporting..." while a completed notification is waiting for the user.
  void Promise.resolve(notification).catch(error => {
    console.error('Failed to show export notification:', error);
  });
}

export function getFormatHelper(format: string, tableName: string, includeHeader: boolean, includeTableName: boolean): FormatHelper {
  switch (format) {
    case 'csv':
      return {
        extension: 'csv',
        streamStart: () => {},
        streamWriteBatch: (stream, headers, rows, isFirstBatch) => {
          const chunk = exportToCsv(headers, rows, isFirstBatch && includeHeader);
          if (chunk) stream.write(isFirstBatch ? chunk : '\n' + chunk);
        },
        streamEnd: () => {},
        exportMemory: (headers, rows) => exportToCsv(headers, rows, includeHeader)
      };
    case 'excel':
      return {
        extension: 'csv',
        streamStart: (stream) => stream.write('\uFEFF'),
        streamWriteBatch: (stream, headers, rows, isFirstBatch) => {
          const chunk = exportToCsv(headers, rows, isFirstBatch && includeHeader, true);
          if (chunk) stream.write(isFirstBatch ? chunk : '\n' + chunk);
        },
        streamEnd: () => {},
        exportMemory: (headers, rows) => '\uFEFF' + exportToCsv(headers, rows, includeHeader, true)
      };
    case 'json':
      return {
        extension: 'json',
        streamStart: (stream) => stream.write('['),
        streamWriteBatch: (stream, headers, rows, isFirstBatch) => {
          if (!isFirstBatch && rows.length > 0) stream.write(',');
          const jsonStr = exportToJson(headers, rows);
          stream.write(jsonStr.slice(1, -1)); // Remove [ and ]
        },
        streamEnd: (stream) => stream.write(']'),
        exportMemory: (headers, rows) => exportToJson(headers, rows)
      };
    case 'sql':
      return {
        extension: 'sql',
        streamStart: () => {},
        streamWriteBatch: (stream, headers, rows, isFirstBatch) => {
          const chunk = exportToSql(tableName, headers, rows, includeTableName);
          if (chunk) stream.write(isFirstBatch ? chunk : '\n' + chunk);
        },
        streamEnd: () => {},
        exportMemory: (headers, rows) => exportToSql(tableName, headers, rows, includeTableName)
      };
    default:
      if (!format) throw new Error(`Unsupported export format: undefined`);
      throw new Error(`Unsupported export format: ${format}`);
  }
}

type NodeFs = typeof import('node:fs');
type NodeWriteStream = import('node:fs').WriteStream;

class AwaitedNodeStreamSink implements BinaryExportSink {
  byteCount = 0;
  /** The file, by device and number, once it has been given the replaced file's access-control entries. */
  entriesGiven: { dev: bigint; ino: bigint } | undefined;
  private ended = false;
  private fileDescriptor: number | undefined;
  private streamError: Error | undefined;
  private readonly writeBuffer = Buffer.allocUnsafe(LOCAL_EXPORT_BUFFER_BYTES);
  private bufferedBytes = 0;
  private readonly recordStreamError = (error: Error): void => {
    this.streamError ??= error;
  };

  /** `room` is asked before each write (`freeSpaceGuard`). */
  constructor(private readonly stream: NodeWriteStream, private readonly room: (bytes: number) => Promise<void>) {
    // Keep an error listener installed for the entire lifecycle. In particular,
    // createWriteStream can fail asynchronously while the first database row is
    // still being prepared, before the first write callback exists.
    this.stream.on('error', this.recordStreamError);
    this.stream.once('open', (fd) => {
      this.fileDescriptor = fd;
    });
  }

  get descriptor(): number {
    if (this.fileDescriptor === undefined) throw new Error('The export file is not open');
    return this.fileDescriptor;
  }

  async ready(): Promise<void> {
    if (this.streamError) throw this.streamError;
    if (!this.stream.pending) return;
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        this.stream.off('ready', onReady);
        this.stream.off('error', onError);
        if (error) reject(error);
        else resolve();
      };
      const onReady = () => finish();
      const onError = (error: Error) => finish(error);
      this.stream.once('ready', onReady);
      this.stream.once('error', onError);
      if (!this.stream.pending) finish();
    });
    if (this.streamError) throw this.streamError;
  }

  private async waitForDrain(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        this.stream.off('drain', onDrain);
        this.stream.off('error', onError);
        if (error) reject(error);
        else resolve();
      };
      const onError = (error: Error) => finish(error);
      const onDrain = () => finish();
      this.stream.once('drain', onDrain);
      this.stream.once('error', onError);
      if (this.streamError) finish(this.streamError);
    });
  }

  private async writeToStream(bytes: Buffer): Promise<void> {
    await this.room(bytes.byteLength);
    this.byteCount += bytes.byteLength;
    if (this.streamError) throw this.streamError;
    let accepted: boolean;
    try {
      accepted = this.stream.write(bytes);
    } catch (error) {
      throw error instanceof Error ? error : new Error(String(error));
    }
    // Immutable output buffers let formatter work continue while the stream is
    // below its high-water mark. Only backpressure requires an async boundary.
    if (!accepted) await this.waitForDrain();
    if (this.streamError) throw this.streamError;
  }

  private async flushBuffered(): Promise<void> {
    if (this.bufferedBytes === 0) return;
    // WriteStream retains Buffer references until I/O completes. Copy the used
    // slab before reusing the bounded scratch buffer; otherwise a fast producer
    // could mutate bytes still queued in libuv.
    const output = Buffer.allocUnsafe(this.bufferedBytes);
    this.writeBuffer.copy(output, 0, 0, this.bufferedBytes);
    this.bufferedBytes = 0;
    await this.writeToStream(output);
  }

  async write(chunk: string): Promise<void> {
    if (this.ended) throw new Error('Cannot write to a completed export stream');
    if (this.streamError) throw this.streamError;
    if (chunk.length === 0) return;

    // Encode every formatter emission independently. Besides avoiding millions
    // of WriteStream callbacks, this preserves the previous UTF-8 treatment of
    // an isolated surrogate at an emission boundary byte-for-byte.
    const chunkBytes = Buffer.byteLength(chunk, 'utf8');
    if (chunkBytes > this.writeBuffer.byteLength) {
      await this.flushBuffered();
      await this.writeToStream(Buffer.from(chunk, 'utf8'));
      return;
    }
    if (this.bufferedBytes + chunkBytes > this.writeBuffer.byteLength) {
      await this.flushBuffered();
    }
    const written = this.writeBuffer.write(
      chunk,
      this.bufferedBytes,
      chunkBytes,
      'utf8'
    );
    if (written !== chunkBytes) {
      throw new Error('Failed to encode a complete local export chunk');
    }
    this.bufferedBytes += written;
    if (this.bufferedBytes === this.writeBuffer.byteLength) {
      await this.flushBuffered();
    }
  }

  async writeBytes(bytes: Uint8Array): Promise<void> {
    if (this.ended) throw new Error('Cannot write to a completed export stream');
    await this.flushBuffered();
    // Own every queued buffer until the stream accepts it; callers may reuse
    // a read buffer as soon as this promise resolves.
    await this.writeToStream(Buffer.from(bytes));
  }

  async restoreMetadata(
    fs: NodeFs,
    metadata: ReplacementFileMetadata,
    replaced?: { path: string; dev: bigint; ino: bigint }
  ): Promise<OwnershipPreservationFailure | undefined> {
    if (this.ended) throw new Error('Cannot restore metadata on a completed export stream');
    if (this.streamError) throw this.streamError;
    await this.flushBuffered();
    const fd = this.fileDescriptor;
    if (fd === undefined) {
      throw new Error('Cannot restore export metadata before its file descriptor is ready');
    }
    return restoreTemporaryMetadata(
      {
        chown: (uid, gid) => new Promise<void>((resolve, reject) => {
          fs.fchown(fd, uid, gid, (error) => error ? reject(error) : resolve());
        }),
        chmod: (mode) => new Promise<void>((resolve, reject) => {
          fs.fchmod(fd, mode, (error) => error ? reject(error) : resolve());
        }),
        // Its mode and group: a refused mode is taken as for a save.
        stat: () => new Promise<import('node:fs').Stats>((resolve, reject) => {
          fs.fstat(fd, (error, stats) => error ? reject(error) : resolve(stats));
        })
      },
      metadata,
      // The replaced file's access-control entries, as a save keeps them,
      // between the owner and the mode.
      replaced ? () => keepAccessEntriesQuietly(fs, replaced, { fd, path: String(this.stream.path) }, () => {
        try {
          const made = fs.fstatSync(fd, { bigint: true });
          this.entriesGiven = { dev: made.dev, ino: made.ino };
        } catch {
          // Not known: a failed export removes its file as it did before.
        }
      }) : undefined,
      (message) => console.warn(`[SQLite Explorer] ${message}`)
    );
  }

  async close(): Promise<void> {
    if (this.ended) return;
    await this.flushBuffered();
    this.ended = true;
    if (this.streamError) throw this.streamError;
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        this.stream.off('close', onClose);
        this.stream.off('error', onError);
        if (error) reject(error);
        else resolve();
      };
      const onClose = () => finish();
      const onError = (error: Error) => finish(error);
      this.stream.once('close', onClose);
      this.stream.once('error', onError);
      try {
        // `end`'s callback observes `finish`, not descriptor closure. Rename
        // only after `close` so Windows and remote-mounted local files do not
        // race an open handle.
        this.stream.end();
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)));
      }
    });
    this.stream.off('error', this.recordStreamError);
    if (this.streamError) throw this.streamError;
  }

  async abort(): Promise<void> {
    this.ended = true;
    this.bufferedBytes = 0;
    if (!this.stream.closed) {
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const finish = (error?: Error) => {
          if (settled) return;
          settled = true;
          this.stream.off('close', onClose);
          if (error) reject(error);
          else resolve();
        };
        const onClose = () => finish();
        this.stream.once('close', onClose);
        try {
          this.stream.destroy();
          if (this.stream.closed) finish();
        } catch (error) {
          finish(error instanceof Error ? error : new Error(String(error)));
        }
      });
    }
    this.stream.off('error', this.recordStreamError);
  }
}

export class CappedWorkspaceSink implements BinaryExportSink {
  private readonly encoder = new TextEncoder();
  private readonly pages: Uint8Array[] = [];
  private tailBytes = 0;
  private totalBytes = 0;

  get byteCount(): number {
    return this.totalBytes;
  }

  async write(chunk: string): Promise<void> {
    await this.writeBytes(this.encoder.encode(chunk));
  }

  async writeBytes(bytes: Uint8Array): Promise<void> {
    const nextBytes = this.totalBytes + bytes.byteLength;
    if (!Number.isSafeInteger(nextBytes) || nextBytes > NON_LOCAL_EXPORT_MAX_BYTES) {
      throw new Error(
        `Non-local exports are limited to ${NON_LOCAL_CAP_DESCRIPTION} of UTF-8 output ` +
        'because vscode.workspace.fs has no streaming write API; choose a local ' +
        'filesystem destination for larger exports.'
      );
    }
    // Encode each formatter emission independently so lone-surrogate handling
    // remains byte-identical, then retain only a bounded number of byte pages.
    let sourceOffset = 0;
    while (sourceOffset < bytes.byteLength) {
      if (this.pages.length === 0 || this.tailBytes === NON_LOCAL_EXPORT_PAGE_BYTES) {
        this.pages.push(new Uint8Array(NON_LOCAL_EXPORT_PAGE_BYTES));
        this.tailBytes = 0;
      }
      const copyBytes = Math.min(
        bytes.byteLength - sourceOffset,
        NON_LOCAL_EXPORT_PAGE_BYTES - this.tailBytes
      );
      this.pages[this.pages.length - 1].set(
        bytes.subarray(sourceOffset, sourceOffset + copyBytes),
        this.tailBytes
      );
      sourceOffset += copyBytes;
      this.tailBytes += copyBytes;
    }
    this.totalBytes = nextBytes;
  }

  finish(): Uint8Array {
    const output = new Uint8Array(this.totalBytes);
    let offset = 0;
    for (const page of this.pages) {
      const copyBytes = Math.min(page.byteLength, this.totalBytes - offset);
      output.set(
        copyBytes === page.byteLength ? page : page.subarray(0, copyBytes),
        offset
      );
      offset += copyBytes;
    }
    return output;
  }
}

function assertExportNotCancelled(cancellation?: ExportCancellation): void {
  if (!cancellation?.isCancellationRequested) return;
  const error = new Error('Export cancelled');
  error.name = 'CancellationError';
  throw error;
}

function isCancellationError(error: unknown): boolean {
  return error instanceof Error && (
    error.name === 'CancellationError' ||
    error.name === 'Canceled' ||
    error.message === 'Export cancelled'
  );
}

function localSiblingTempPath(finalPath: string): string {
  const path = require('node:path') as typeof import('node:path');
  return path.join(
    path.dirname(finalPath),
    `.${path.basename(finalPath)}.${webCrypto.randomUUID()}.tmp`
  );
}

function nodeErrorCode(error: unknown): string | undefined {
  return error && typeof error === 'object'
    ? (error as { code?: string }).code
    : undefined;
}

interface ResolvedLocalExportDestination {
  replacementPath: string;
  metadata?: ReplacementFileMetadata;
  generation: LocalExportGeneration;
}

interface LocalExportFingerprint {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  mode: bigint;
  uid: bigint;
  gid: bigint;
}

type LocalExportGeneration =
  | { exists: true; fingerprint: LocalExportFingerprint }
  | { exists: false };

function localExportFingerprint(stats: {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  mode: bigint;
  uid: bigint;
  gid: bigint;
}): LocalExportFingerprint {
  return {
    dev: stats.dev,
    ino: stats.ino,
    size: stats.size,
    mtimeNs: stats.mtimeNs,
    ctimeNs: stats.ctimeNs,
    mode: stats.mode,
    uid: stats.uid,
    gid: stats.gid
  };
}

function sameLocalExportFingerprint(
  left: LocalExportFingerprint,
  right: LocalExportFingerprint
): boolean {
  return left.dev === right.dev
    && left.ino === right.ino
    && left.size === right.size
    && left.mtimeNs === right.mtimeNs
    && left.ctimeNs === right.ctimeNs
    && left.mode === right.mode
    && left.uid === right.uid
    && left.gid === right.gid;
}

function assertLocalExportDestinationUnchanged(
  fs: NodeFs,
  destination: ResolvedLocalExportDestination
): void {
  if (!destination.generation.exists) {
    try {
      fs.lstatSync(destination.replacementPath);
    } catch (error) {
      if (nodeErrorCode(error) === 'ENOENT') return;
      throw new Error('Cannot verify the export destination before replacement', {
        cause: error
      });
    }
    throw new Error('Export destination appeared during the export; retry');
  }

  let current: LocalExportFingerprint;
  try {
    current = localExportFingerprint(
      fs.statSync(destination.replacementPath, { bigint: true })
    );
  } catch (error) {
    throw new Error('Export destination changed during the export; retry', {
      cause: error
    });
  }
  if (!sameLocalExportFingerprint(destination.generation.fingerprint, current)) {
    throw new Error('Export destination changed during the export; retry');
  }
}

async function resolveLocalExportDestination(
  fs: NodeFs,
  finalPath: string
): Promise<ResolvedLocalExportDestination> {
  try {
    // Replacing the canonical target preserves an existing destination symlink
    // while retaining the sibling-temp atomic swap on the target filesystem.
    const replacementPath = await fs.promises.realpath(finalPath);
    const targetStats = await fs.promises.stat(replacementPath, { bigint: true });
    return {
      replacementPath,
      // Read metadata from the resolved target, not the symlink directory entry.
      metadata: replacementFileMetadataFromStats(targetStats),
      generation: { exists: true, fingerprint: localExportFingerprint(targetStats) }
    };
  } catch (error) {
    if (nodeErrorCode(error) !== 'ENOENT') throw error;
  }

  try {
    await fs.promises.lstat(finalPath);
  } catch (error) {
    if (nodeErrorCode(error) === 'ENOENT') {
      const path = require('node:path') as typeof import('node:path');
      const parent = await fs.promises.realpath(path.dirname(finalPath));
      // Pin an absent leaf to its resolved parent just as an existing target
      // is pinned above. Validation and rename must inspect the same path.
      return { replacementPath: path.join(parent, path.basename(finalPath)), generation: { exists: false } };
    }
    throw error;
  }

  // realpath can fail with ENOENT for a dangling symlink. Replacing that
  // directory entry would silently destroy the link instead of exporting to
  // its intended target, so fail explicitly.
  throw new Error(`Cannot resolve existing local export destination: ${finalPath}`);
}

function warnAfterSuccessfulLocalExportRename(
  failure: OwnershipPreservationFailure
): void {
  const { uid, gid, error } = failure;
  try {
    console.warn(
      '[SQLite Explorer] Export replaced the destination, but could not restore its previous '
      + `owner/group (uid ${uid}, gid ${gid}). Access based only on the previous owner/group may change:`,
      error
    );
  } catch {
    // A diagnostic sink must not turn an already-renamed export into a false failure.
  }
}

async function removeLocalTemp(
  fs: NodeFs,
  tempPath: string,
  primaryError: unknown,
  entriesGiven?: { dev: bigint; ino: bigint }
): Promise<never> {
  try {
    await fs.promises.rm(tempPath, { force: true });
  } catch (cleanupError) {
    // Entries the export gave its file can refuse this account its removal.
    const removed = entriesGiven !== undefined && dropEntriesQuietly(fs, tempPath, entriesGiven)
      && await fs.promises.rm(tempPath, { force: true }).then(() => true, () => false);
    if (removed) throw primaryError;
    throw new AggregateError(
      [primaryError, cleanupError],
      `Export failed and temporary file cleanup also failed: ${tempPath}`
    );
  }
  throw primaryError;
}

/** The file an export replaces: its resolved path, device and number. */
interface ReplacedExport {
  path: string;
  dev: bigint;
  ino: bigint;
}

/**
 * The file an export is written to first. It is renamed onto the destination,
 * or, where `into` is the replaced file, copied into it: that file then
 * stays the same file, with who may use it, as a database does
 * (`writeInto` in atomicDatabaseWrite.ts).
 */
interface ExportStage {
  path: string;
  /** A directory of its own in this account's temporary folder that holds it. */
  directory?: string;
  /** Made already, empty: its device and number. */
  made?: { dev: bigint; ino: bigint };
  into?: import('node:fs/promises').FileHandle;
}

/** The replaced file, open for the export to be copied into. */
async function openReplaced(fs: NodeFs, replaced: ReplacedExport): Promise<import('node:fs/promises').FileHandle> {
  const into = await fs.promises.open(replaced.path, 'r+');
  const opened = await into.stat({ bigint: true });
  if (opened.dev === replaced.dev && opened.ino === replaced.ino) return into;
  await into.close();
  throw new Error('Export destination changed during the export; retry');
}

/**
 * macOS: makes the empty file `beside` for an export over `replaced`, with
 * nothing its folder hands down (`madeBare`), or as any new file where no
 * program makes it so. Undefined, and no file, where it then has an entry
 * that lets an account in and that `replaced` does not have.
 */
function emptyBeside(fs: NodeFs, replaced: ReplacedExport, beside: string): ExportStage['made'] {
  const { basename, dirname } = require('node:path') as typeof import('node:path');
  let made: ReturnType<typeof madeBare>;
  try {
    const folder = fs.openSync(dirname(beside), fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    try {
      made = madeBare(folder, basename(beside), 'file');
    } finally {
      fs.closeSync(folder);
    }
  } catch {
    // A folder this account may not read.
  }
  if (typeof made === 'object' && made.bare) return made;
  let file: { dev: bigint; ino: bigint };
  let closed: boolean;
  const fd = typeof made === 'object' ? openForReadingSync(fs, beside, undefined, true) : fs.openSync(beside, 'wx', 0o600);
  try {
    const { dev, ino } = fs.fstatSync(fd, { bigint: true });
    if (typeof made === 'object' && (BigInt.asUintN(64, dev) !== BigInt.asUintN(64, made.dev) || ino !== made.ino)) {
      throw new Error('Export destination changed during the export; retry');
    }
    file = { dev, ino };
    closed = letsInMoreThan(fs, replaced, { fd, path: beside }) !== true;
  } finally {
    fs.closeSync(fd);
  }
  if (closed) return file;
  dropEntriesQuietly(fs, beside, file);
  fs.rmSync(beside, { force: true });
  return undefined;
}

/**
 * Where an export over `replaced` is written first. `beside` is a name in
 * its folder, for a file that is renamed onto it.
 * - Windows: a file whose access list is not the one a new file beside it
 *   gets is written into (`ReplacedFileAccessList`). A file beside it would
 *   have the folder's list, so the export is made in this account's
 *   temporary folder.
 * - Linux: so is a file that has, or may have, access-control entries that
 *   nothing here reads (`entriesUnknown`), where this account may write it.
 *   The file beside it is its owner's alone until it is removed.
 * - macOS: so is a file in a folder that gives every new file an entry that
 *   lets in an account it does not let in (`emptyBeside`), from the
 *   temporary folder.
 */
async function stageOver(
  fs: NodeFs,
  destination: ResolvedLocalExportDestination,
  replaced: ReplacedExport,
  beside: string
): Promise<ExportStage> {
  const path = require('node:path') as typeof import('node:path');
  const list = ReplacedFileAccessList.read(
    replaced.path,
    fs,
    path.join(path.dirname(beside), `.${path.basename(replaced.path)}.sqlite-explorer-${webCrypto.randomUUID()}.new`),
    () => assertLocalExportDestinationUnchanged(fs, destination)
  );
  if (list.unknown !== undefined) {
    console.warn('[SQLite Explorer] Could not compare the permissions of the file an export replaces with a new file\'s, so it is written where it is:', list.unknown);
  }
  if (!list.keepsOwnList) {
    if (process.platform !== 'darwin') {
      if (!entriesUnknown(fs, replaced, true)) return { path: beside };
      // One this account may not write is replaced; where `ls` says that it has entries, by a file only its owner may use.
      return { path: beside, into: await openReplaced(fs, replaced).catch(() => undefined) };
    }
    const made = emptyBeside(fs, replaced, beside);
    if (made) return { path: beside, made };
  }
  const into = await openReplaced(fs, replaced);
  try {
    const temporary = fs.realpathSync.native((require('node:os') as typeof import('node:os')).tmpdir());
    const directory = fs.mkdtempSync(path.join(temporary, `sqlite-explorer-save-${process.pid}-`));
    return { path: path.join(directory, 'export'), directory, into };
  } catch (error) {
    await into.close();
    throw error;
  }
}

/**
 * Where a finished export stays. Its directory in the temporary folder gets
 * another name: a later save removes old ones under the one it was made with.
 */
function keptExport(fs: NodeFs, stage: ExportStage): string {
  if (stage.directory === undefined) return stage.path;
  const { basename, dirname, join } = require('node:path') as typeof import('node:path');
  const directory = join(dirname(stage.directory), basename(stage.directory).replace('sqlite-explorer-save-', 'sqlite-explorer-export-'));
  try {
    fs.renameSync(stage.directory, directory);
    return join(directory, basename(stage.path));
  } catch {
    return stage.path;
  }
}

/** Copies the finished export, the file `made`, into the file it replaces. */
async function copyIntoReplaced(
  fs: NodeFs,
  stage: ExportStage & Required<Pick<ExportStage, 'into'>>,
  made: { dev: bigint; ino: bigint },
  destinationPath: string
): Promise<void> {
  const { O_RDONLY, O_NONBLOCK, O_NOFOLLOW } = fs.constants;
  const from = await fs.promises.open(stage.path, O_RDONLY | (O_NONBLOCK ?? 0) | (O_NOFOLLOW ?? 0));
  let failed: { cause: unknown } | undefined;
  try {
    const found = await from.stat({ bigint: true });
    // The number alone does not tell: a file system may give a new file that of one just removed.
    if (!found.isFile() || found.dev !== made.dev || found.ino !== made.ino) {
      throw new Error('Export destination changed during the export; retry');
    }
    // Room for what it grows by, while it still has its old content.
    const grows = Number(found.size - (await stage.into.stat({ bigint: true })).size);
    if (grows > 0) {
      await freeSpaceGuard(fs, (require('node:path') as typeof import('node:path')).dirname(destinationPath))(grows);
    }
    // From here on the destination is written: a cancel no longer stops it.
    try {
      await stage.into.truncate(0);
      await stage.into.writeFile(from.createReadStream({ autoClose: false, highWaterMark: 1024 * 1024 }));
      await stage.into.close();
    } catch (cause) {
      failed = { cause };
    }
  } finally {
    await from.close();
  }
  // Closed first: Windows does not rename the directory of an open file.
  if (failed) {
    throw new ExportCopyKept(vsc.l10n.t(
      "The export could not be written to '{0}', which may now be incomplete. A complete copy was kept as '{1}'.",
      destinationPath, keptExport(fs, stage)
    ), failed);
  }
}

/** A destination written in part: the finished export stays where it was made. */
class ExportCopyKept extends Error {}

async function exportLocalAtomic(
  fs: NodeFs,
  uri: vsc.Uri,
  document: DatabaseDocument,
  tableName: string,
  columns: string[],
  options: ExportOptions,
  cancellation?: ExportCancellation,
  confirmReplacement = false,
  report?: (message: string) => void
): Promise<number> {
  return writeLocalAtomic(fs, uri, sink => streamTableExport(
    document.databaseOperations, tableName, columns, options, reporting(sink, report), cancellation
  ), cancellation, exportDestinationValidator(uri, fs), confirmReplacement);
}

async function writeLocalAtomic(
  fs: NodeFs,
  uri: vsc.Uri,
  write: (sink: BinaryExportSink) => Promise<number>,
  cancellation?: ExportCancellation,
  validateDestination?: (resolvedPath: string) => void,
  confirmReplacement = false
): Promise<number> {
  const destination = await resolveLocalExportDestination(fs, uri.fsPath);
  validateDestination?.(destination.replacementPath);
  // The rename below replaces replacementPath; the prompt names it when it is
  // not the chosen name's own file. Otherwise it is in the chosen folder as
  // resolved, which assertDatabaseFolderUnchanged checks, and in which the
  // file below must be made.
  const elsewhere = destination.generation.exists
    ? await replacedFileElsewhere(fs.promises, uri.fsPath, destination.replacementPath)
    : undefined;
  const { dirname } = require('node:path') as typeof import('node:path');
  const folder = elsewhere === undefined
    ? assertDatabaseFolderUnchanged(dirname(uri.fsPath), dirname(destination.replacementPath))
    : undefined;
  if (confirmReplacement && !(await confirmFileReplacement(uri, destination.generation.exists, elsewhere))) {
    throw new vsc.CancellationError();
  }
  const destinationPath = destination.replacementPath;
  const { generation } = destination;
  const replaced = generation.exists
    ? { path: destinationPath, dev: generation.fingerprint.dev, ino: generation.fingerprint.ino }
    : undefined;
  const beside = localSiblingTempPath(destinationPath);
  const stage: ExportStage = replaced ? await stageOver(fs, destination, replaced, beside) : { path: beside };
  const tempPath = stage.path;
  let sink: AwaitedNodeStreamSink | undefined;
  let ownershipPreservationFailure: OwnershipPreservationFailure | undefined;
  let kept = false;
  try {
    const madeIn = stage.directory === undefined ? folder : undefined;
    if (madeIn !== undefined) assertMadeInFolder(tempPath, madeIn);
    const stream = fs.createWriteStream(tempPath, {
      encoding: 'utf8',
      flags: stage.made ? 'r+' : 'wx',
      // Existing content stays private until its original ordinary mode is
      // restored. New files use Node's normal 0666-and-process-umask policy.
      mode: destination.metadata ? 0o600 : 0o666
    });
    sink = new AwaitedNodeStreamSink(stream, freeSpaceGuard(fs, dirname(tempPath)));
    await sink.ready();
    if (stage.made) {
      const { dev, ino } = fs.fstatSync(sink.descriptor, { bigint: true });
      if (BigInt.asUintN(64, dev) !== BigInt.asUintN(64, stage.made.dev) || ino !== stage.made.ino) {
        throw new Error('Export destination changed during the export; retry');
      }
    }
    // The open file must be the one found under its name in that folder.
    if (madeIn !== undefined) assertMadeInFolder(tempPath, madeIn, sink.descriptor);
    const rowCount = await write(sink);
    assertExportNotCancelled(cancellation);
    const { into } = stage;
    const made = into && fs.fstatSync(sink.descriptor, { bigint: true });
    if (destination.metadata && !into) {
      ownershipPreservationFailure = await sink.restoreMetadata(fs, destination.metadata, replaced);
    }
    await sink.close();
    assertExportNotCancelled(cancellation);
    assertLocalExportDestinationUnchanged(fs, destination);
    validateDestination?.(destinationPath);
    if (into) {
      await copyIntoReplaced(fs, { ...stage, into }, made!, destinationPath);
      await fs.promises.rm(tempPath, { force: true }).catch(error => {
        console.warn(`[SQLite Explorer] The file an export was made in remains: ${tempPath}`, error);
      });
      return rowCount;
    }
    await fs.promises.rename(tempPath, destinationPath);
    if (ownershipPreservationFailure) {
      warnAfterSuccessfulLocalExportRename(ownershipPreservationFailure);
    }
    return rowCount;
  } catch (error) {
    if (error instanceof ExportCopyKept) {
      kept = true;
      throw error;
    }
    let primaryError = error;
    try {
      await sink?.abort();
    } catch (cleanupError) {
      primaryError = new AggregateError(
        [error, cleanupError],
        `Export failed and the temporary stream could not be closed: ${tempPath}`
      );
    }
    return await removeLocalTemp(fs, tempPath, primaryError, sink?.entriesGiven);
  } finally {
    // Closed already, or not written to.
    await stage.into?.close().catch(() => undefined);
    // Left where the export made in it could not be removed.
    if (stage.directory !== undefined && !kept) await fs.promises.rmdir(stage.directory).catch(() => undefined);
  }
}

/** Invoke the production local atomic-export path from the non-production test API. */
export async function exportTableToLocalFileForTests(
  document: DatabaseDocument,
  destination: string,
  tableName: string,
  columns: string[],
  options: ExportOptions
): Promise<number> {
  const fs = getNodeFs();
  if (!fs) throw new Error('Local filesystem exports are unavailable in this extension host');
  return exportLocalAtomic(
    fs,
    vsc.Uri.file(destination),
    document,
    tableName,
    columns,
    options
  );
}

function isMissingWorkspaceFile(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = (error as { code?: unknown }).code;
  return code === 'FileNotFound' || code === 'ENOENT';
}

interface WorkspaceExportFingerprint {
  type: number;
  ctime: number;
  mtime: number;
  size: number;
  permissions: number | undefined;
  digest: Uint8Array;
}

type WorkspaceExportGeneration =
  | { exists: true; fingerprint: WorkspaceExportFingerprint }
  | { exists: false };

function sameWorkspaceStat(
  left: Omit<WorkspaceExportFingerprint, 'digest'>,
  right: Omit<WorkspaceExportFingerprint, 'digest'>
): boolean {
  return left.type === right.type
    && left.ctime === right.ctime
    && left.mtime === right.mtime
    && left.size === right.size
    && left.permissions === right.permissions;
}

async function captureWorkspaceExportGeneration(
  uri: vsc.Uri
): Promise<WorkspaceExportGeneration> {
  let stat: vsc.FileStat;
  try {
    stat = await vsc.workspace.fs.stat(uri);
  } catch (error) {
    if (isMissingWorkspaceFile(error)) return { exists: false };
    throw new Error('Cannot inspect the export destination before writing', { cause: error });
  }
  if ((stat.type & vsc.FileType.SymbolicLink) !== 0) {
    throw new Error('Cannot safely replace a symbolic-link destination through this workspace provider');
  }
  if ((stat.type & vsc.FileType.File) === 0
    || !Number.isSafeInteger(stat.size)
    || stat.size < 0
    || stat.size > NON_LOCAL_EXPORT_MAX_BYTES) {
    throw new Error(
      'Existing non-local export destination cannot be safely conflict-checked; '
      + `it must be a regular file no larger than ${NON_LOCAL_CAP_DESCRIPTION}`
    );
  }
  const bytes = await vsc.workspace.fs.readFile(uri);
  if (bytes.byteLength !== stat.size) {
    throw new Error('Export destination changed while its initial state was being inspected');
  }
  const verifiedStat = await vsc.workspace.fs.stat(uri);
  const statFingerprint = {
    type: verifiedStat.type,
    ctime: verifiedStat.ctime,
    mtime: verifiedStat.mtime,
    size: verifiedStat.size,
    permissions: verifiedStat.permissions
  };
  if (!sameWorkspaceStat(
    {
      type: stat.type,
      ctime: stat.ctime,
      mtime: stat.mtime,
      size: stat.size,
      permissions: stat.permissions
    },
    statFingerprint
  )) {
    throw new Error('Export destination changed while its initial state was being inspected');
  }
  const digestInput = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(digestInput).set(bytes);
  const digest = new Uint8Array(await webCrypto.subtle.digest('SHA-256', digestInput));
  return { exists: true, fingerprint: { ...statFingerprint, digest } };
}

/**
 * The extension's storage (globalStorageUri), set on activation: where
 * `replaceWorkspaceFile` keeps a whole export while it writes over a file.
 */
export const exportCopies: { storage?: vsc.Uri } = {};

/** What `replaceWorkspaceFile` says of a database, said of an export. */
const saidOfAnExport = (message: string): string => message
  .replace(/^The destination (appeared|changed) while the database was being saved/, 'Export destination $1 during the export')
  .replace(/^The database could/, 'The export could')
  .replace('while the database was written to it', 'while the export was written to it')
  .replace(/^Database save failed/, 'Export failed')
  .replace(/^Database saved/, 'Exported')
  .replace('copy of the database', 'copy of the export')
  .replace("the database's copy", "the export's copy")
  .replace('database destination', 'export destination')
  .replace(/; the database was not changed\.$/, '; the destination was not changed.');

async function exportWorkspaceAtomic(
  uri: vsc.Uri,
  document: DatabaseDocument,
  tableName: string,
  columns: string[],
  options: ExportOptions,
  cancellation?: ExportCancellation,
  confirmReplacement = false,
  report?: (message: string) => void
): Promise<number> {
  return writeWorkspaceAtomic(uri, sink => streamTableExport(
    document.databaseOperations, tableName, columns, options, reporting(sink, report), cancellation
  ), cancellation, exportDestinationValidator(uri, undefined), confirmReplacement);
}

async function writeWorkspaceAtomic(
  uri: vsc.Uri,
  write: (sink: BinaryExportSink) => Promise<number>,
  cancellation?: ExportCancellation,
  validateDestination?: () => void,
  confirmReplacement = false
): Promise<number> {
  validateDestination?.();
  const destinationGeneration = await captureWorkspaceExportGeneration(uri);
  if (confirmReplacement && !(await confirmFileReplacement(uri, destinationGeneration.exists))) {
    throw new vsc.CancellationError();
  }
  const sink = new CappedWorkspaceSink();
  const rowCount = await write(sink);
  assertExportNotCancelled(cancellation);
  validateDestination?.();
  // An existing file is written where it is and keeps its permissions.
  const { signal, dispose } = bindCancellationSignal(cancellation);
  try {
    await replaceWorkspaceFile(
      uri, sink.finish(), destinationGeneration, signal,
      (message, error) => console.warn(`[SQLite Explorer] ${saidOfAnExport(message)}`, error),
      exportCopies.storage,
      'default'
    );
  } catch (error) {
    if (error instanceof Error && !signal?.aborted) error.message = saidOfAnExport(error.message);
    throw error;
  } finally {
    dispose();
  }
  return rowCount;
}

function exportDestinationValidator(uri: vsc.Uri, fs: NodeFs | undefined): (resolvedPath?: string) => void {
  return (resolvedPath = uri.fsPath) => {
    const identity = fs ? statIfPresent(resolvedPath) : undefined;
    const canonicalDestination = fs ? canonicalPath(resolvedPath) : undefined;
    for (const document of DocumentRegistry.values()) {
      const canonicalDatabase = fs && document.uri.scheme === 'file'
        ? canonicalPath(document.uri.fsPath) : undefined;
      for (const suffix of ['', '-wal', '-shm', '-journal']) {
        if (uri.toString() === document.uri.with({ path: document.uri.path + suffix }).toString()) {
          throw new Error('Choose an export destination outside open database files and their journals.');
        }
        if (fs && canonicalDatabase !== undefined && canonicalDestination !== undefined) {
          // Missing SQLite sidecars have no inode. Compare their names under
          // the real database parent as well as any existing sidecar target.
          if (sameReservedPath(canonicalDestination, canonicalDatabase + suffix)
            || sameReservedPath(canonicalDestination, canonicalPath(document.uri.fsPath + suffix))) {
            throw new Error('The export destination aliases an open database file or journal.');
          }
          const databaseIdentity = statIfPresent(document.uri.fsPath + suffix);
          if (identity && databaseIdentity && identity.dev === databaseIdentity.dev && identity.ino === databaseIdentity.ino) {
            throw new Error('The export destination aliases an open database file or journal.');
          }
        }
      }
    }
  };
  function statIfPresent(file: string) {
    try { return fs!.statSync(file, { bigint: true }); }
    catch (error) { if (nodeErrorCode(error) === 'ENOENT') return undefined; throw error; }
  }
  function sameReservedPath(left: string, right: string): boolean {
    // Reserve case/normalization variants even on case-sensitive volumes.
    // Missing sidecars have no inode; this key only rejects destinations and
    // must never select or change the path that the atomic writer replaces.
    return left === right || left.normalize('NFC').toLowerCase() === right.normalize('NFC').toLowerCase();
  }
  function canonicalPath(file: string): string {
    try { return fs!.realpathSync(file); }
    catch (error) {
      if (nodeErrorCode(error) !== 'ENOENT') throw error;
      const path = require('node:path') as typeof import('node:path');
      return path.join(fs!.realpathSync(path.dirname(file)), path.basename(file));
    }
  }
}

/** Export a bounded query result through the same atomic writers as table exports. */
export async function writeQueryResultFile(uri: vsc.Uri, text: string): Promise<void> {
  if (text.length > NON_LOCAL_EXPORT_MAX_BYTES || new TextEncoder().encode(text).length > NON_LOCAL_EXPORT_MAX_BYTES) {
    throw new Error('Query CSV exceeds the 16 MiB export limit. Select fewer rows or columns.');
  }
  const fs = uri.scheme === 'file' ? getNodeFs() : undefined;
  const validate = exportDestinationValidator(uri, fs);
  const write = async (sink: AsyncExportSink) => { await sink.write(text); return 0; };
  if (fs) await writeLocalAtomic(fs, uri, write, undefined, validate, true);
  else await writeWorkspaceAtomic(uri, write, undefined, validate, true);
}

/** Save cell bytes or a host-owned snapshot with the same replacement fences. */
export async function writeCellFile(uri: vsc.Uri, source: Uint8Array | vsc.Uri): Promise<void> {
  const fs = uri.scheme === 'file' ? getNodeFs() : undefined;
  const validate = exportDestinationValidator(uri, fs);
  const write = async (sink: BinaryExportSink) => {
    if (source instanceof Uint8Array) await sink.writeBytes(source);
    else {
      const sourceFs = getNodeFs();
      if (!sourceFs || source.scheme !== 'file') throw new Error('Cell snapshots require a local desktop file');
      const stream = sourceFs.createReadStream(source.fsPath, { highWaterMark: 256 * 1024 });
      try {
        for await (const chunk of stream) await sink.writeBytes(chunk as Buffer);
      } finally { stream.destroy(); }
    }
    return 0;
  };
  if (fs) await writeLocalAtomic(fs, uri, write, undefined, validate, true);
  else await writeWorkspaceAtomic(uri, write, undefined, validate, true);
}


/**
 * The table name as one file-name component: separators and control
 * characters become `_`.
 */
function exportDefaultFileStem(tableName: string): string {
  return tableName.replace(/[\\/\u0000-\u001f\u007f]/g, '_');
}

/**
 * Export table data to CSV or JSON file.
 *
 * This command fetches all data from the specified table and saves it
 * to a file chosen by the user via a save dialog.
 *
 * @param context - VS Code extension context
 * @param reporter - Telemetry reporter (unused in this version)
 * @param dbParams - Database parameters containing table name
 * @param columns - Array of column names to export
 */
export async function exportTableCommand(
  _context: vsc.ExtensionContext,
  _reporter: TelemetryReporter | undefined,
  dbParams: DbParams,
  columns: string[],
  _dbOptions?: unknown,
  _tableStore?: unknown,
  _exportOptions?: ExportOptions,
  _extras?: unknown
): Promise<ExportTableCommandResult> {
  try {
    const tableName = dbParams.table;
    if (!tableName) {
      const message = 'No table specified for export';
      showExportNotification(vsc.window.showErrorMessage(plainNotificationText(message)));
      return { success: false, message };
    }

    let formatValue: string | undefined = _exportOptions?.format;
    if (!formatValue) {
      const formatPick = await vsc.window.showQuickPick(
        [
          { label: 'CSV', description: 'Comma-separated values', value: 'csv' },
          { label: 'JSON', description: 'JavaScript Object Notation', value: 'json' },
          { label: 'SQL', description: 'SQL INSERT statements', value: 'sql' },
          { label: 'Excel', description: 'CSV with encoding for Excel', value: 'excel' }
        ],
        {
          placeHolder: 'Select export format',
          title: `Export "${tableName}"`
        }
      );
      if (!formatPick) return { success: false, cancelled: true };
      formatValue = formatPick.value;
    }

    let document: DatabaseDocument | undefined;
    if (dbParams.uri) {
      for (const [, doc] of DocumentRegistry) {
        if (doc.uri.toString() === dbParams.uri) {
          document = doc;
          break;
        }
      }
      if (!document) {
        const message = 'The requested database is no longer open';
        showExportNotification(vsc.window.showErrorMessage(plainNotificationText(message)));
        return { success: false, message };
      }
    } else {
      for (const [, doc] of DocumentRegistry) {
        document = doc;
        break;
      }
    }

    if (!document || !document.databaseOperations) {
      const message = 'No active database connection';
      showExportNotification(vsc.window.showErrorMessage(plainNotificationText(message)));
      return { success: false, message };
    }

    const includeHeader = _exportOptions?.header ?? true;
    const includeTableName = _exportOptions?.includeTableName ?? true;
    let formatHelper: FormatHelper;
    try {
      formatHelper = getFormatHelper(
        formatValue,
        tableName,
        includeHeader,
        includeTableName
      );
    } catch (e) {
      const message = (e as Error).message;
      showExportNotification(vsc.window.showErrorMessage(plainNotificationText(message)));
      return { success: false, message };
    }

    // A document read-only without the changes its write-ahead log holds: the
    // export leaves them out, and is written only once the user agrees.
    if ((await document.confirmCopyWithoutLog?.()) === false) return { success: false, cancelled: true };

    const uri = await vsc.window.showSaveDialog({
      // Keep the dialog beside the database instead of defaulting to `/`.
      defaultUri: vsc.Uri.joinPath(
        document.uri,
        '..',
        `${exportDefaultFileStem(tableName)}.${formatHelper.extension}`
      ),
      filters: {
        [formatValue.toUpperCase()]: [formatHelper.extension],
        'All Files': ['*']
      },
      title: `Export "${tableName}" as ${formatValue.toUpperCase()}`
    });
    if (!uri) return { success: false, cancelled: true };

    const options: ExportOptions = {
      ..._exportOptions,
      format: formatValue,
      header: includeHeader,
      includeTableName
    };
    const fs = uri.scheme === 'file' ? getNodeFs() : undefined;
    const rowCount = await vsc.window.withProgress(
      {
        location: vsc.ProgressLocation.Notification,
        title: plainNotificationText(`Exporting "${tableName}"`),
        cancellable: true
      },
      async (progress, cancellation) => {
        const report = (message: string): void => progress.report({ message: plainNotificationText(message) });
        if (fs) {
          return exportLocalAtomic(
            fs,
            uri,
            document,
            tableName,
            columns,
            options,
            cancellation,
            true,
            report
          );
        }
        return exportWorkspaceAtomic(
          uri,
          document,
          tableName,
          columns,
          options,
          cancellation,
          true,
          report
        );
      }
    );
    showExportNotification(vsc.window.showInformationMessage(plainNotificationText(
      `Exported ${rowCount} row${rowCount === 1 ? '' : 's'} to `
      + `${uri.fsPath || uri.toString()}`
    )));
    return {
      success: true,
      rowCount,
      destination: uri.fsPath || uri.toString()
    };

  } catch (err) {
    if (isCancellationError(err)) {
      showExportNotification(vsc.window.showInformationMessage('Export cancelled'));
      return { success: false, cancelled: true };
    }
    const message = err instanceof Error ? err.message : String(err);
    showExportNotification(vsc.window.showErrorMessage(plainNotificationText(`Export failed: ${message}`)));
    console.error('Export error:', err);
    return { success: false, message };
  }
}

/**
 * Convert data to CSV format.
 * Handles proper escaping of values containing commas, quotes, or newlines.
 * `excel` for the Excel format (see guardExcelFieldText).
 */
export function exportToCsv(
  columns: string[],
  rows: CellValue[][],
  includeHeader: boolean = true,
  excel: boolean = false
): string {
  const escapeCsvValue = (value: CellValue): string => {
    if (value === null || value === undefined) return '';
    if (value instanceof Uint8Array) return '[BLOB]';
    return typeof value === 'string' ? encodeCsvExportText(value, excel) : String(value);
  };

  // A record of one empty field is written as "", as streamed exports write
  // it; a blank line would be read as no record at all.
  const lines: string[] = [];
  const pushLine = (fields: string[]) => {
    lines.push((lines.length ? fields.join(',') : encodeCsvFirstRecord(fields)) || '""');
  };
  if (includeHeader) {
    pushLine(columns.map(column => encodeCsvExportText(column, excel)));
  }

  rows.forEach(row => {
    const fields = row.map(escapeCsvValue);
    // See quotesExcelTextField.
    if (excel && (typeof row[0] === 'number' || typeof row[0] === 'bigint') && String(row[0]).startsWith('-')) {
      for (let index = 1; index < row.length; index++) {
        if (typeof row[index] === 'string') fields[index] = quotedCsvField(fields[index]);
      }
    }
    pushLine(fields);
  });

  return lines.join('\n');
}

/**
 * Convert data to JSON format.
 * Each row becomes an object with column names as keys.
 */
export function exportToJson(columns: string[], rows: CellValue[][]): string {
  const objects = rows.map(row => {
    const obj = Object.create(null) as Record<string, CellValue>;
    columns.forEach((col, idx) => {
      const value = row[idx];
      // Convert Uint8Array to base64 for JSON
      if (value instanceof Uint8Array) {
        obj[col] = Buffer.from(value).toString('base64');
      } else {
        obj[col] = value;
      }
    });
    return obj;
  });

  return JSON.stringify(objects, null, 2);
}

/**
 * Convert data to SQL INSERT statements.
 * Generates INSERT statements that can be used to recreate the data.
 */
export function exportToSql(tableName: string, columns: string[], rows: CellValue[][], includeTableName: boolean = true): string {
  // Use escapeIdentifier to prevent SQL injection via malicious column names
  const columnList = columns.map(c => escapeIdentifier(c)).join(', ');
  const targetTable = includeTableName ? escapeIdentifier(tableName) : 'table_name';

  const statements = rows.map(row => {
    const values = row.map(cellValueToSql).join(', ');
    // Use escapeIdentifier for table name as well
    return `INSERT INTO ${targetTable} (${columnList}) VALUES (${values});`;
  });

  return statements.join('\n');
}
