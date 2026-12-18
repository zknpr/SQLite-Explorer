/**
 * Extension Constants
 *
 * Centralized configuration for extension identity and settings.
 * Also provides typed accessors for user-facing VS Code configuration values.
 */

import * as vsc from 'vscode';
import { DEFAULT_MAX_INLINE_CELL_BYTES } from './core/cell-containment';

// Extension identity
export const Ns = 'zknpr';
export const ExtensionId = 'sqlite-explorer';
export const FullExtensionId = `${Ns}.${ExtensionId}`;

// URI scheme for virtual documents
export const UriScheme = 'sqlite-explorer';

// Configuration section in settings.json
export const ConfigurationSection = 'sqliteExplorer';

// File nesting patterns
export const NestingPattern = "${capture}.${extname}-*";
export const FileNestingPatternsAdded = 'fileNestingPatternsAdded';

// Storage keys
export const FirstInstallMs = 'firstInstallMs';
export const SidebarLeft = 'sidebarLeft';
export const SidebarRight = 'sidebarRight';

// Synced settings keys
export const SyncedKeys = [
  FullExtensionId,
  FileNestingPatternsAdded,
  FirstInstallMs,
];

// Display names
export const Title = 'SQLite Explorer';

// Copilot integration
export const CopilotChatId = 'github.copilot-chat';

/** Default query timeout in milliseconds (30 seconds). */
export const DEFAULT_QUERY_TIMEOUT_MS = 30000;
const DEFAULT_MAX_FILE_SIZE_MB = 200;
const MAX_FILE_SIZE_MB = 4000;
const MIN_QUERY_TIMEOUT_MS = 1000;
// The setting's schema maximum. A hand-edited value past 2^31 - 1 ms would make
// every timer built on it fire after 1 ms.
const MAX_QUERY_TIMEOUT_MS = 600000;
const MIN_INLINE_CELL_BYTES = 1024;
const MAX_INLINE_CELL_BYTES = 16 * 1024 * 1024;
export const DEFAULT_MAX_UNDO_MEMORY_BYTES = 50 * 1024 * 1024;
const MIN_UNDO_MEMORY_BYTES = 1024 * 1024;
const MAX_UNDO_MEMORY_BYTES = 512 * 1024 * 1024;

// ============================================================================
// Configuration Accessors
// ============================================================================

/**
 * Retrieve the size limit for WASM opens and buffered database copies.
 * Native file opens do not materialize the database and do not use this cap.
 *
 * @returns Maximum size in bytes (0 = unlimited)
 */
export function getMaximumFileSizeBytes(): number {
  const config = vsc.workspace.getConfiguration(ConfigurationSection);
  const configuredValue = config.get<unknown>('maxFileSize', DEFAULT_MAX_FILE_SIZE_MB);
  // Runtime configuration can bypass package.json validation. NaN and
  // Infinity disable every `size > limit` guard; a negative value is also not
  // the documented opt-in for unlimited reads (only literal zero is).
  if (typeof configuredValue !== 'number'
    || !Number.isFinite(configuredValue)
    || configuredValue < 0) {
    return DEFAULT_MAX_FILE_SIZE_MB * (2 ** 20);
  }
  return Math.min(configuredValue, MAX_FILE_SIZE_MB) * (2 ** 20);
}

/**
 * Retrieve query timeout from user configuration. It is also the deadline of
 * every edit and undo statement, so only the user's settings set it: the
 * setting is application-scoped, and only its user value is read.
 *
 * @returns Query timeout in milliseconds
 */
export function getQueryTimeout(): number {
  const config = vsc.workspace.getConfiguration(ConfigurationSection);
  const configuredValue = config.inspect<unknown>('queryTimeout')?.globalValue ?? DEFAULT_QUERY_TIMEOUT_MS;
  // Settings can be hand-edited or supplied by another configuration provider,
  // so do not let an invalid runtime value turn every query deadline into NaN.
  if (typeof configuredValue !== 'number' || !Number.isFinite(configuredValue)) {
    return DEFAULT_QUERY_TIMEOUT_MS;
  }
  return Math.min(MAX_QUERY_TIMEOUT_MS, Math.max(MIN_QUERY_TIMEOUT_MS, configuredValue));
}

/**
 * Retrieve the hard server-side ceiling for inline TEXT/BLOB grid values.
 * Only the user's settings set it: the setting is application-scoped, and only
 * its user value is read.
 */
export function getMaxInlineCellBytes(): number {
  const config = vsc.workspace.getConfiguration(ConfigurationSection);
  const configuredValue = config.inspect<unknown>('maxInlineCellBytes')?.globalValue
    ?? DEFAULT_MAX_INLINE_CELL_BYTES;
  if (typeof configuredValue !== 'number' || !Number.isFinite(configuredValue)) {
    return DEFAULT_MAX_INLINE_CELL_BYTES;
  }
  return Math.min(
    MAX_INLINE_CELL_BYTES,
    Math.max(MIN_INLINE_CELL_BYTES, Math.floor(configuredValue))
  );
}

/** Retrieve the configured undo-history memory ceiling in bytes. */
export function getMaxUndoMemoryBytes(): number {
  const config = vsc.workspace.getConfiguration(ConfigurationSection);
  const configuredValue = config.get<unknown>(
    'maxUndoMemory',
    DEFAULT_MAX_UNDO_MEMORY_BYTES
  );
  if (typeof configuredValue !== 'number' || !Number.isFinite(configuredValue)) {
    return DEFAULT_MAX_UNDO_MEMORY_BYTES;
  }
  return Math.min(
    MAX_UNDO_MEMORY_BYTES,
    Math.max(MIN_UNDO_MEMORY_BYTES, Math.floor(configuredValue))
  );
}
