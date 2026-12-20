// One deadline contract for both VS Code and standalone-web RPC transports.
export const RPC_TIMEOUT_MS = 60000;

const INTERACTIVE_RPC_METHODS = new Set([
    // Audited HostBridge waits: modal UI plus calls whose file/cell materialization
    // or database work has no safe client-side deadline.
    'deleteColumns',
    'editView',
    'dropView',
    'updateCell',
    'updateCellBatch',
    // An edit the engine stopped at its time limit asks whether to run it
    // again without one, and then runs as long as the user lets it.
    'insertRow',
    'deleteRows',
    'createTable',
    'createView',
    'addColumn',
    'confirmLargeChanges',
    'confirmLargeSelection',
    'openCellEditor',
    'prepareCellMediaPreview',
    'exportDb',
    'refreshFile',
    'saveFile',
    'selectFile',
    'exportTable',
    // Asked right before exportTable and queued behind the same worker work,
    // so it waits as long as the export it belongs to.
    'probeExportStop',
    'showInformationToast',
    'showWarningToast',
    'showErrorToast'
]);

/**
 * Interactive host calls are intentionally unbounded at the webview transport layer.
 * A fixed client deadline can expire while VS Code owns the confirmation UI;
 * executing after that rejection would make a reported failure mutate data.
 * Database/worker calls beneath the host retain their own operation deadlines.
 * @param {string} method
 * @returns {number|undefined}
 */
export function getRpcTimeoutMs(method) {
    return INTERACTIVE_RPC_METHODS.has(method) ? undefined : RPC_TIMEOUT_MS;
}
