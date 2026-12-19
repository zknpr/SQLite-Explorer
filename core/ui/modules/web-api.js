/**
 * Web Demo API Client Module
 *
 * Replacement for the VS Code api.js module that communicates
 * with the parent window instead of VS Code API.
 * This allows the viewer to work standalone in a browser.
 */

import { RPC_TIMEOUT_MS, getRpcTimeoutMs } from './rpc-constants.js';
import {
    MAX_WEBVIEW_BINARY_VALUE_BYTES,
    WEBVIEW_TRANSPORT_SURFACES,
    assertWebviewTransportPayload,
    decodeJsonSafeNumberString,
    encodeJsonSafeNonFiniteNumber,
    errorFromRpcResponse,
    escapeJsonSafeNumberString,
    rpcErrorFields
} from './transport.js';
import { getErrorMessage } from './utils.js';
import { encodeBinaryBase64 } from './binary-encoding.js';
import {
    CellEditPolicyError,
    DEFAULT_MAX_CELL_EDIT_BYTES,
    formatOversizedCellReplacementWarning,
    isOversizedCellReplacementConflictError,
    MAX_OVERSIZED_CELL_REPLACEMENT_ATTEMPTS,
    OVERSIZED_CELL_REPLACEMENT_RETRY_EXHAUSTED_MESSAGE
} from '../../../src/core/cell-edit-policy.ts';
import {
    isViewDefinitionConflictError,
    MAX_VIEW_DEFINITION_CONFIRMATION_ATTEMPTS,
    VIEW_DEFINITION_RETRY_EXHAUSTED_MESSAGE
} from '../../../src/core/view-utils.ts';

export { RPC_TIMEOUT_MS, getRpcTimeoutMs };

// Use parent window for RPC instead of VS Code API
const parentWindow = window.parent;

const ancestorOrigin = window.location.ancestorOrigins?.[0];
let lockedParentOrigin = ancestorOrigin || null;
let resolveParentOrigin;
const parentOriginReady = lockedParentOrigin
    ? Promise.resolve(lockedParentOrigin)
    : new Promise(resolve => {
        resolveParentOrigin = resolve;
    });
const PARENT_ORIGIN_HANDSHAKE_TIMEOUT_MS = 10_000;

export async function waitForParentOrigin({
    originPromise = parentOriginReady,
    lockedOrigin = lockedParentOrigin,
    timeoutMs = PARENT_ORIGIN_HANDSHAKE_TIMEOUT_MS
} = {}) {
    if (lockedOrigin !== null) return lockedOrigin;
    let timeoutId;
    try {
        return await Promise.race([
            originPromise,
            new Promise((_, reject) => {
                timeoutId = setTimeout(() => {
                    reject(new Error(
                        `Parent origin handshake timed out after ` +
                        `${timeoutMs}ms`
                    ));
                }, timeoutMs);
            })
        ]);
    } finally {
        if (timeoutId !== undefined) clearTimeout(timeoutId);
    }
}

/**
 * Accept messages only from the embedding window and lock Firefox-style
 * cross-origin embeds to the browser-verified origin of their first handshake.
 */
export function isTrustedParentMessage(event) {
    if (event.source !== parentWindow) return false;
    if (lockedParentOrigin !== null) return event.origin === lockedParentOrigin;
    if (event.data?.kind !== 'sqlite-explorer-origin' || !event.origin || event.origin === 'null') {
        return false;
    }
    lockedParentOrigin = event.origin;
    resolveParentOrigin?.(lockedParentOrigin);
    resolveParentOrigin = undefined;
    return true;
}

window.addEventListener?.('message', event => {
    isTrustedParentMessage(event);
});

// ancestorOrigins is unavailable on Firefox. The initial ping carries no RPC
// data; it only asks the parent to reply so subsequent messages can be locked
// to event.origin. No payload-bearing message is ever sent to "*".
if (lockedParentOrigin === null) {
    parentWindow.postMessage({ kind: 'sqlite-explorer-ready' }, '*');
}

/**
 * No-op in web demo: VS Code state persistence is not available.
 * @returns {undefined}
 */
export function getVsCodeState() {
    return undefined;
}

/**
 * No-op in web demo: VS Code state persistence is not available.
 * @param {Object} _stateObj - Ignored
 */
export function saveVsCodeState(_stateObj) {
    // No VS Code API available in web demo
}

// Message ID tracking
let rpcMessageId = 0;
const pendingRpcCalls = new Map();

function requireTargetOrigin() {
    if (lockedParentOrigin === null) {
        throw new Error('The parent origin is not locked yet');
    }
    return lockedParentOrigin;
}

/**
 * Decode Base64 string to Uint8Array.
 *
 * @param {string} base64 - Base64 encoded string
 * @returns {Uint8Array} Decoded binary data
 */
function base64ToUint8Array(base64) {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
}

// ============================================================================
// RPC Serialization
// ============================================================================

/**
 * Serialize a value for RPC transmission (async version).
 * Converts Uint8Array to Base64 format for efficient transfer.
 * Uses async encoding to prevent UI blocking for large binary data.
 *
 * Performance: Base64 encoding is ~33% larger than binary but significantly faster
 * and more compact than array-of-numbers JSON serialization (which was ~300% larger).
 *
 * @param {*} value - Value to serialize
 * @returns {Promise<*>} Serialized value
 */
async function serializeValueAsync(value, signal) {
    signal?.throwIfAborted();
    if (typeof value === 'number' && !Number.isFinite(value)) {
        return encodeJsonSafeNonFiniteNumber(value);
    }
    if (typeof value === 'string') return escapeJsonSafeNumberString(value);
    // Handle Uint8Array by converting to Base64 marker object
    if (value instanceof Uint8Array) {
        const base64 = await encodeBinaryBase64(value, signal);
        return { __type: 'Uint8Array', base64 };
    }
    // Handle other ArrayBuffer views (like DataView)
    if (ArrayBuffer.isView(value)) {
        const uint8 = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
        const base64 = await encodeBinaryBase64(uint8, signal);
        return { __type: 'Uint8Array', base64 };
    }
    // Recursively serialize arrays
    if (Array.isArray(value)) {
        return Promise.all(value.map(item => serializeValueAsync(item, signal)));
    }
    // Recursively serialize plain object properties only
    // Using Object.prototype.toString for robust object detection (handles null prototype)
    if (value && typeof value === 'object' && Object.prototype.toString.call(value) === '[object Object]') {
        const result = {};
        for (const key of Object.keys(value)) {
            Object.defineProperty(result, key, {
                value: await serializeValueAsync(value[key], signal),
                enumerable: true,
                configurable: true,
                writable: true
            });
        }
        return result;
    }
    return value;
}

/**
 * Serialize arguments array for RPC transmission (async version).
 * @param {Array} args - Arguments to serialize
 * @returns {Promise<Array>} Serialized arguments
 */
async function serializeArgsAsync(args, signal) {
    assertWebviewTransportPayload(args, {
        surface: WEBVIEW_TRANSPORT_SURFACES.demoIframeRequest
    });
    return Promise.all(args.map(value => serializeValueAsync(value, signal)));
}

/**
 * Deserialize a value from RPC response.
 * Converts serialized Uint8Array markers back to actual Uint8Array instances.
 * Supports both Base64 format (new) and array format (legacy) for backward compatibility.
 *
 * Security: Only deserializes objects that have exactly the expected marker keys
 * to prevent marker collision with user data.
 *
 * @param {*} value - Value to deserialize
 * @returns {*} Deserialized value
 */
function deserializeValue(value) {
    if (typeof value === 'string') return decodeJsonSafeNumberString(value);
    if (value instanceof Uint8Array) return value;
    if (ArrayBuffer.isView(value)) {
        return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    }
    // Check for Uint8Array serialization marker
    if (value && typeof value === 'object' && !Array.isArray(value)) {
        const keys = Object.keys(value);


        // Check for Base64 format (new, preferred): { __type: 'Uint8Array', base64: '...' }
        if (value.__type === 'Uint8Array' && typeof value.base64 === 'string') {
            if (keys.length === 2 && keys.includes('__type') && keys.includes('base64')) {
                return base64ToUint8Array(value.base64);
            }
        }

        // Check for array format (legacy): { __type: 'Uint8Array', data: [...] }
        if (value.__type === 'Uint8Array' && Array.isArray(value.data)) {
            if (keys.length === 2 && keys.includes('__type') && keys.includes('data')) {
                return new Uint8Array(value.data);
            }
        }

        // Recursively deserialize object properties
        const result = {};
        for (const key of Object.keys(value)) {
            Object.defineProperty(result, key, {
                value: deserializeValue(value[key]),
                enumerable: true,
                configurable: true,
                writable: true
            });
        }
        return result;
    }
    if (Array.isArray(value)) {
        return value.map(deserializeValue);
    }
    return value;
}

/**
 * Send an RPC request to the parent window.
 * Uses async serialization to prevent UI blocking during large blob encoding.
 * @param {string} method - Method name to call
 * @param {Array} args - Arguments for the method
 * @returns {Promise<*>} - Result from parent
 */
export async function sendRpcRequest(method, args, options = {}) {
    options.signal?.throwIfAborted();
    const messageId = `rpc_${++rpcMessageId}_${Date.now()}`;

    assertWebviewTransportPayload({
        channel: 'rpc',
        content: { kind: 'invoke', messageId, targetMethod: method, payload: args }
    }, {
        surface: WEBVIEW_TRANSPORT_SURFACES.demoIframeRequest
    });

    // Serialize args asynchronously to handle Uint8Array without blocking UI
    // Cancellation is safe until posting; afterwards await the actual result.
    const serializedArgs = await serializeArgsAsync(args, options.signal);
    const targetOrigin = await waitForParentOrigin();
    options.signal?.throwIfAborted();
    const outboundMessage = {
        channel: 'rpc',
        content: {
            kind: 'invoke',
            messageId,
            targetMethod: method,
            payload: serializedArgs
        }
    };
    assertWebviewTransportPayload(outboundMessage, {
        surface: WEBVIEW_TRANSPORT_SURFACES.demoIframeRequest
    });

    return new Promise((resolve, reject) => {
        const timeoutMs = getRpcTimeoutMs(method);
        const timeoutId = timeoutMs === undefined ? undefined : setTimeout(() => {
            if (pendingRpcCalls.has(messageId)) {
                pendingRpcCalls.delete(messageId);
                reject(new Error(`RPC timeout: ${method}`));
            }
        }, timeoutMs);

        pendingRpcCalls.set(messageId, { resolve, reject, timeoutId });

        // Post message to parent window instead of VS Code API
        try {
            parentWindow.postMessage(outboundMessage, targetOrigin);
            options.onDidPost?.();
        } catch (error) {
            if (pendingRpcCalls.delete(messageId)) {
                if (timeoutId !== undefined) clearTimeout(timeoutId);
                reject(error);
            }
        }
    });
}

/**
 * Handle an RPC response from the parent window.
 * @param {Object} message - Response message
 */
export function handleRpcResponse(message) {
    if (!message || message.kind !== 'response') return;

    const pending = pendingRpcCalls.get(message.messageId);
    if (pending) {
        if (pending.timeoutId !== undefined) clearTimeout(pending.timeoutId);
        pendingRpcCalls.delete(message.messageId);

        try {
            assertWebviewTransportPayload(message, {
                surface: WEBVIEW_TRANSPORT_SURFACES.demoIframeResponse
            });
            if (message.success) {
                const deserializedData = deserializeValue(message.data);
                pending.resolve(deserializedData);
            } else {
                pending.reject(errorFromRpcResponse(message));
            }
        } catch (error) {
            pending.reject(error);
        }
    }
}

/**
 * Send an RPC result back to the parent.
 * Called when parent invokes a method on the webview.
 * @param {string} correlationId - Message ID
 * @param {*} result - Result to send
 */
export function sendRpcResult(correlationId, result) {
    const message = {
        kind: 'result',
        correlationId,
        payload: result
    };
    assertWebviewTransportPayload(message, {
        surface: WEBVIEW_TRANSPORT_SURFACES.demoIframeResult
    });
    parentWindow.postMessage(message, requireTargetOrigin());
}

/**
 * Send an RPC error back to the parent.
 * @param {string} correlationId - Message ID
 * @param {string} errorText - Error message
 */
export function sendRpcError(correlationId, error) {
    const message = {
        kind: 'result',
        correlationId,
        errorText: getErrorMessage(error),
        ...rpcErrorFields(error)
    };
    assertWebviewTransportPayload(message, {
        surface: WEBVIEW_TRANSPORT_SURFACES.demoIframeResult
    });
    parentWindow.postMessage(message, requireTargetOrigin());
}

/**
 * Whether the worker follows a stop URL (probeExportStop in the demo worker),
 * learned at the first export that offers Cancel.
 * @type {Promise<boolean> | undefined}
 */
let exportStopAvailable;

/**
 * An export that `extras.signal` can stop. The worker reads no message while
 * it steps SQLite, so it reads a blob: URL made here instead, which the signal
 * revokes. A second URL, revoked only once the export has ended, tells the
 * worker that a stop URL it cannot read was revoked before it began.
 * `extras.onStoppable` runs once the worker is known to follow that URL. A
 * stopped export resolves as `{ success: false, cancelled: true }`.
 */
async function exportTableStoppable(dbParams, columns, dbOptions, tableStore, exportOptions, extras) {
    const { signal, onStoppable } = extras;
    const cancelled = { success: false, cancelled: true };
    if (signal.aborted) return cancelled;
    const stopToken = URL.createObjectURL(new Blob([]));
    const revoke = () => URL.revokeObjectURL(stopToken);
    let liveToken;
    signal.addEventListener('abort', revoke, { once: true });
    try {
        exportStopAvailable ??= sendRpcRequest('probeExportStop', [stopToken]).then(
            available => available === true,
            () => {
                exportStopAvailable = undefined;
                return false;
            }
        );
        const stoppable = await exportStopAvailable;
        if (signal.aborted) return cancelled;
        if (stoppable) {
            liveToken = URL.createObjectURL(new Blob([]));
            onStoppable?.();
        }
        return await sendRpcRequest('exportTable', [
            dbParams, columns, dbOptions, tableStore, exportOptions,
            stoppable ? { stopToken, liveToken } : undefined
        ]);
    } catch (error) {
        if (signal.aborted) return cancelled;
        throw error;
    } finally {
        signal.removeEventListener('abort', revoke);
        revoke();
        if (liveToken !== undefined) URL.revokeObjectURL(liveToken);
    }
}

// Backend API proxy
export const backendApi = {
    initialize: () => sendRpcRequest('initialize', []),
    refreshFile: () => sendRpcRequest('refreshFile', []),
    openQueryEditor: () => sendRpcRequest('openQueryEditor', []),
    // The standalone demo has no VS Code globalState; keep the shared resize
    // lifecycle callable without pretending the width persists outside it.
    saveSidebarState: async () => undefined,
    exportTable: (dbParams, columns, dbOptions, tableStore, exportOptions, extras) =>
        extras?.signal instanceof AbortSignal
            ? exportTableStoppable(dbParams, columns, dbOptions, tableStore, exportOptions, extras)
            : sendRpcRequest('exportTable', [dbParams, columns, dbOptions, tableStore, exportOptions, extras]),
    // The viewer offers Cancel on a running export (exportTableStoppable).
    exportCanStop: true,

    // Database operations
    updateCell: async (table, rowId, column, value, _originalValue, options = {}) => {
        for (let attempt = 1; attempt <= MAX_OVERSIZED_CELL_REPLACEMENT_ATTEMPTS; attempt++) {
            const metadata = await sendRpcRequest('getCellMetadata', [{
                table,
                rowId,
                column
            }], { signal: options.signal });
            options.signal?.throwIfAborted();
            if (
                (metadata.storageClass === 'text' || metadata.storageClass === 'blob')
                && metadata.byteLength > DEFAULT_MAX_CELL_EDIT_BYTES
            ) {
                if (!window.confirm(formatOversizedCellReplacementWarning(
                    table,
                    column,
                    metadata
                ))) {
                    throw new Error('Oversized cell replacement cancelled');
                }
                try {
                    return await sendRpcRequest('replaceOversizedCell', [
                        table,
                        rowId,
                        column,
                        value,
                        {
                            storageClass: metadata.storageClass,
                            byteLength: metadata.byteLength
                        },
                        DEFAULT_MAX_CELL_EDIT_BYTES
                    ], options);
                } catch (error) {
                    if (isOversizedCellReplacementConflictError(error)) {
                        if (attempt < MAX_OVERSIZED_CELL_REPLACEMENT_ATTEMPTS) continue;
                        throw new Error(OVERSIZED_CELL_REPLACEMENT_RETRY_EXHAUSTED_MESSAGE, {
                            cause: error
                        });
                    }
                    throw error;
                }
            }
            return sendRpcRequest('updateCell', [
                table,
                rowId,
                column,
                value,
                undefined,
                DEFAULT_MAX_CELL_EDIT_BYTES
            ], options);
        }
        throw new Error(OVERSIZED_CELL_REPLACEMENT_RETRY_EXHAUSTED_MESSAGE);
    },
    getCellMetadata: (target) => sendRpcRequest('getCellMetadata', [target]),
    openCellReadSession: (target) => sendRpcRequest('openCellReadSession', [target]),
    readCellChunk: (sessionId, byteOffset, maxBytes) =>
        sendRpcRequest('readCellChunk', [sessionId, byteOffset, maxBytes]),
    closeCellReadSession: (sessionId) =>
        sendRpcRequest('closeCellReadSession', [sessionId]),
    insertRow: (table, data) => sendRpcRequest(
        'insertRow',
        [table, data, DEFAULT_MAX_CELL_EDIT_BYTES]
    ),
    deleteRows: (table, rowIds) => sendRpcRequest('deleteRows', [table, rowIds]),
    deleteColumns: async (table, columns) => {
        const dependentIndexes = await sendRpcRequest(
            'findDependentIndexes',
            [table, columns]
        );
        if (!Array.isArray(dependentIndexes)) {
            throw new Error('Invalid dependent-index response from demo worker');
        }
        const indexNames = dependentIndexes.map(index => {
            if (
                !index
                || typeof index !== 'object'
                || typeof index.identifier !== 'string'
                || typeof index.sql !== 'string'
            ) {
                throw new Error('Invalid dependent-index definition from demo worker');
            }
            return index.identifier;
        });
        if (
            indexNames.length > 0
            && !window.confirm(
                `The following indexes depend on the selected column(s) and will be ` +
                `permanently dropped: ${indexNames.join(', ')}. Continue?`
            )
        ) {
            return { cancelled: true };
        }
        return sendRpcRequest('deleteColumns', [table, columns, dependentIndexes]);
    },
    createTable: (table, columns, options) => sendRpcRequest('createTable',
        options === undefined ? [table, columns] : [table, columns, options]),
    getViewDefinition: (view) => sendRpcRequest('getViewDefinition', [view]),
    validateViewDefinition: (view, selectSql, intent) =>
        sendRpcRequest('validateViewDefinition', [view, selectSql, intent]),
    previewViewDefinition: (view, selectSql, limit, intent) =>
        sendRpcRequest('previewViewDefinition', [view, selectSql, limit, intent]),
    createView: (view, selectSql) => sendRpcRequest('createView', [view, selectSql]),
    editView: async (view, selectSql, preserveTriggers, expectedSql, expectedTriggers) => {
        let triggerSnapshot = expectedTriggers;
        if (!preserveTriggers) {
            const current = await sendRpcRequest('getViewDefinition', [view]);
            // Bind the mutation to the exact trigger set shown in this dialog;
            // the worker rechecks it atomically inside the edit savepoint.
            triggerSnapshot = current.triggers ?? [];
            if (current.triggers?.length > 0) {
                const triggerNames = current.triggers.map(trigger => trigger.identifier).join(', ');
                if (!window.confirm(
                    `Editing view "${view}" without preserving triggers will permanently drop ` +
                    `these INSTEAD OF triggers: ${triggerNames}. Continue?`
                )) {
                    return { cancelled: true };
                }
            }
        }
        return sendRpcRequest('editView', [
            view,
            selectSql,
            preserveTriggers,
            expectedSql,
            triggerSnapshot
        ]);
    },
    dropView: async (view) => {
        for (let attempt = 1; attempt <= MAX_VIEW_DEFINITION_CONFIRMATION_ATTEMPTS; attempt++) {
            const current = await sendRpcRequest('getViewDefinition', [view]);
            const triggerSnapshot = current.triggers ?? [];
            const triggerNames = triggerSnapshot.map(trigger => trigger.identifier).join(', ');
            const message = triggerNames
                ? `Drop view "${view}"? This will permanently drop its INSTEAD OF triggers: ${triggerNames}.`
                : `Drop view "${view}"?`;
            if (!window.confirm(message)) {
                return { cancelled: true };
            }
            try {
                return await sendRpcRequest('dropView', [view, current.sql, triggerSnapshot]);
            } catch (error) {
                if (isViewDefinitionConflictError(error)) {
                    if (attempt < MAX_VIEW_DEFINITION_CONFIRMATION_ATTEMPTS) continue;
                    throw new Error(VIEW_DEFINITION_RETRY_EXHAUSTED_MESSAGE, { cause: error });
                }
                throw error;
            }
        }
        throw new Error(VIEW_DEFINITION_RETRY_EXHAUSTED_MESSAGE);
    },
    confirmLargeSelection: async (itemCount, unit) => window.confirm(
        `Selecting ${Number(itemCount).toLocaleString()} ${unit} may slow or freeze this page. ` +
        'Use Export for large data operations. Continue?'
    ),
    confirmLargeChanges: async (itemCount, unit) => window.confirm(
        `Large Change Warning: this changes ${Number(itemCount).toLocaleString()} ${unit}. Continue?`
    ),
    updateCellBatch: (table, updates, label) => sendRpcRequest(
        'updateCellBatch',
        [table, updates, label, DEFAULT_MAX_CELL_EDIT_BYTES]
    ),
    addColumn: (table, column, type, defaultValue) => sendRpcRequest('addColumn', [table, column, type, defaultValue]),
    fetchTableData: (table, options) => sendRpcRequest('fetchTableData', [table, options]),
    fetchTableCount: (table, options) => sendRpcRequest('fetchTableCount', [table, options]),
    fetchSchema: () => sendRpcRequest('fetchSchema', []),
    getTableInfo: (table) => sendRpcRequest('getTableInfo', [table]),
    getPragmas: () => sendRpcRequest('getPragmas', []),
    setPragma: (pragma, value) => sendRpcRequest('setPragma', [pragma, value]),
    getExtensionSettings: () => sendRpcRequest('getExtensionSettings', []),
    updateExtensionSetting: (key, value) => sendRpcRequest('updateExtensionSetting', [key, value]),
    ping: () => sendRpcRequest('ping', []),

    // VS Code specific - disabled in web mode
    prepareCellMediaPreview: (_params, _rowId, _colName, options = {}) => {
        const sourceBytes = Number.isSafeInteger(options.sourceByteLength)
            ? options.sourceByteLength
            : 'unknown';
        return Promise.resolve({
            success: false,
            message:
                `Oversized media preview refused in the web demo: ${sourceBytes} bytes ` +
                `exceeds the ${MAX_WEBVIEW_BINARY_VALUE_BYTES}-byte webview binary limit. ` +
                'Only the bounded Text/Hex preview is available; transferable streaming is not implemented.'
        });
    },
    cancelCellMediaPreview: () => Promise.resolve(),
    releaseCellMediaPreview: () => Promise.resolve(),
    openCellEditor: (_params, _rowId, _colName, _colTypes, options = {}) => Promise.resolve({
        success: false,
        message:
            `Full oversized content (${options.sourceByteLength ?? 'unknown'} bytes) is unavailable ` +
            'in the web demo; use the bounded Text/Hex preview.'
    }),
    openViewEditor: () => Promise.resolve({ success: false, message: 'Not available in web mode' }),
    readWorkspaceFileUri: () => Promise.resolve(null),

    // Web-compatible implementations for Blob Inspector
    saveFile: async (filename, data) => {
        const blob = new Blob([data]);
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        let appended = false;
        let clicked = false;
        try {
            document.body.appendChild(a);
            appended = true;
            a.click();
            clicked = true;
            return { success: true };
        } finally {
            try {
                if (appended) document.body.removeChild(a);
            } finally {
                if (clicked) {
                    setTimeout(() => URL.revokeObjectURL(url), 100);
                } else {
                    URL.revokeObjectURL(url);
                }
            }
        }
    },
    selectFile: () => {
        return new Promise((resolve, reject) => {
            const input = document.createElement('input');
            input.type = 'file';
            input.style.display = 'none';
            const parent = document.body;
            let removed = false;
            const cleanup = () => {
                if (removed) return;
                removed = true;
                parent.removeChild(input);
            };
            input.onchange = async (e) => {
                try {
                    if (e.target.files.length > 0) {
                        const file = e.target.files[0];
                        if (!Number.isSafeInteger(file.size) || file.size < 0) {
                            throw new Error('Unable to determine the selected file size safely.');
                        }
                        if (file.size > DEFAULT_MAX_CELL_EDIT_BYTES) {
                            throw new CellEditPolicyError(
                                'blob',
                                file.size,
                                DEFAULT_MAX_CELL_EDIT_BYTES
                            );
                        }
                        const buffer = await file.arrayBuffer();
                        const data = new Uint8Array(buffer);
                        if (data.byteLength > DEFAULT_MAX_CELL_EDIT_BYTES) {
                            throw new CellEditPolicyError(
                                'blob',
                                data.byteLength,
                                DEFAULT_MAX_CELL_EDIT_BYTES
                            );
                        }
                        resolve({ name: file.name, data });
                    } else {
                        resolve(undefined);
                    }
                } catch (error) {
                    reject(error);
                } finally {
                    cleanup();
                }
            };
            // Chromium fires `cancel` when the picker closes without a file.
            // Resolve explicitly so BlobInspector can release its replacement
            // operation instead of remaining permanently busy. Do not remove
            // the input on a timer: users may legitimately keep the native
            // picker open for longer than one second before choosing a file.
            input.oncancel = () => {
                resolve(undefined);
                cleanup();
            };
            parent.appendChild(input);
            try {
                input.click();
            } catch (error) {
                cleanup();
                reject(error);
            }
        });
    }
};
