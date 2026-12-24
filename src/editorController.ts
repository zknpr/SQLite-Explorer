/**
 * Database Editor Provider Module
 *
 * Implements VS Code's CustomEditorProvider for SQLite database files.
 * Manages webview creation, bidirectional communication, and document lifecycle.
 */

import type { TelemetryReporter } from '@vscode/extension-telemetry';

import * as vsc from 'vscode';

import { crypto } from './platform/cryptoShim';
import { ConfigurationSection, CopilotChatId, ExtensionId, FirstInstallMs, FullExtensionId, Ns, SidebarLeft, SidebarRight } from './config';
import { Disposable } from './lifecycle';
import { cspUtil, doTry, toDatasetAttrs, themeToCss, uiKindToString, BoolString, toBoolString, IsCursorIDE, lang, generateDatabaseDocumentKey } from './helpers';
import { WebviewCollection } from './webview-collection';
import { DocumentRegistry } from './documentRegistry';

import { SupportsWriteMode, IsRemoteWorkspaceMode, DatabaseDocument, isAutoCommitEnabled } from './databaseModel';

import {
  buildMethodProxy,
  rejectPendingInvocations,
  type ProxyWithPendingInvocations
} from './core/rpc';
import { WEBVIEW_TRANSPORT_SURFACES, assertWebviewTransportPayload } from './core/webview-transport';
import { WebviewMessageHandler } from './webviewMessageHandler';
import { HostBridge } from './hostBridge';
import type { CellMaterializationService } from './cellMaterialization';
import type { ModificationEntry, ModificationType, RecordId } from './core/types';
import { assertDatabaseFolderUnchanged, confirmFileReplacement, looksOf, lookUp, replacedFileElsewhere, takesItsPlace, type FolderLooks } from './fileReplacementConfirmation';
import { SAVE_AS_CHANGED } from './fileReplacementMetadata';
import type { SaveDestination } from './core/types';
import { withPlainErrors } from './notificationText';

/** Coalesce provider opens that race before their shared document is registered. */
const PendingDocumentOpens = new Map<string, { uri: vsc.Uri; document: Promise<DatabaseDocument> }>();

/**
 * A local Save As destination as resolved before the replacement prompt, the
 * identity of its folder as the folder rule found it, the identity of the
 * folder the resolved path is in, and the file the prompt names besides it.
 * A folder lookup that fails here is made once more; one that fails again
 * leaves its part out, and the destination then counts as changed after the
 * prompt (assertConfirmedDestination). A browser window whose extension host
 * runs on Node has the same local files, so it is held to the same.
 */
async function resolveBeforeConfirming(
  destination: vsc.Uri
): Promise<{ resolved?: string; folder?: string; resolvedFolder?: string; elsewhere?: string; looks?: FolderLooks } | undefined> {
  if (import.meta.env?.VSCODE_BROWSER_EXT || destination.scheme !== 'file') return undefined;
  const fs = (await import('fs')).promises;
  const path = require('node:path') as typeof import('node:path');
  const chosenFolder = path.dirname(destination.fsPath);
  const lookUpOnceMore = (folderPath: string) => lookUp(folderPath) ?? lookUp(folderPath);
  let resolved: string;
  try { resolved = await fs.realpath(destination.fsPath); }
  catch {
    return { folder: lookUpOnceMore(chosenFolder) && assertDatabaseFolderUnchanged(chosenFolder, chosenFolder), looks: looksOf(chosenFolder) };
  }
  const elsewhere = await replacedFileElsewhere(fs, destination.fsPath, resolved);
  const folder = elsewhere === undefined
    ? assertDatabaseFolderUnchanged(chosenFolder, path.dirname(resolved))
    : lookUpOnceMore(chosenFolder);
  return { resolved, folder, resolvedFolder: elsewhere === undefined ? folder : lookUpOnceMore(path.dirname(resolved)), elsewhere, looks: looksOf(path.dirname(resolved)) };
}

/**
 * The replacement was confirmed for what the name resolved to before the
 * prompt, or for the chosen name's own file in the folder it was in then
 * (by identity). A name that now leads anywhere else is refused, and so is
 * the same resolved path once its folder is another one (by identity), or
 * cannot be looked up. One that no longer resolves goes to the writer unless
 * its folder is now another, or is not found. Where something was at the
 * name, a folder that was not found before the prompt was not confirmed, so
 * the destination counts as changed.
 * Answers what the writer must find: the path as resolved now and the
 * identity of its folder.
 */
async function assertConfirmedDestination(
  destination: vsc.Uri,
  confirmed: { resolved?: string; folder?: string; resolvedFolder?: string; looks?: FolderLooks } | undefined,
  resolved: string | undefined
): Promise<SaveDestination | undefined> {
  if (import.meta.env?.VSCODE_BROWSER_EXT || !confirmed) return;
  const fs = (await import('fs')).promises;
  const path = require('node:path') as typeof import('node:path');
  let at = resolved;
  try { at ??= path.join(await fs.realpath(path.dirname(destination.fsPath)), path.basename(destination.fsPath)); } catch { /* none found */ }
  const folder = at && lookUp(path.dirname(at));
  const expected = folder ? { path: at!, folder } : undefined;
  // Nothing was at the name before the prompt: no folder was confirmed.
  const nothingWasThere = confirmed.resolved === undefined;
  if (resolved && resolved === confirmed.resolved) {
    if (confirmed.resolvedFolder && folder === confirmed.resolvedFolder) return expected;
  } else if (!resolved) {
    if (confirmed.folder ? folder === confirmed.folder : nothingWasThere) return expected;
    // Nothing under the name now, in another folder at its path: nothing is
    // replaced, so no answer is missing, and a folder that may take the place
    // of the one confirmed (`takesItsPlace`) receives the file.
    const was = confirmed.looks?.id === (confirmed.resolvedFolder ?? confirmed.folder) ? confirmed.looks : undefined;
    const free = folder && await fs.lstat(at!).then(() => false, (error: NodeJS.ErrnoException) => error.code === 'ENOENT');
    if (free && takesItsPlace(path.dirname(at!), folder, was)
      && assertDatabaseFolderUnchanged(path.dirname(destination.fsPath), path.dirname(at!)) === folder) return expected;
  } else if (!(await fs.lstat(destination.fsPath)).isSymbolicLink()) {
    if (!confirmed.folder && nothingWasThere) {
      return { path: resolved, folder: assertDatabaseFolderUnchanged(path.dirname(destination.fsPath), path.dirname(resolved)) };
    }
    if (confirmed.folder && folder === confirmed.folder) return expected;
  }
  throw new Error(SAVE_AS_CHANGED);
}

/** Match the path the atomic writer replaces without changing persisted document keys. */
async function findSaveAsDestinations(
  destination: vsc.Uri, confirmed?: { resolved?: string; folder?: string; resolvedFolder?: string; looks?: FolderLooks }
): Promise<{ targets: DatabaseDocument[]; writeUri: vsc.Uri }> {
  const key = await generateDatabaseDocumentKey(destination);
  const targets = new Set<DatabaseDocument>();
  const exact = DocumentRegistry.get(key) ?? await PendingDocumentOpens.get(key)?.document;
  if (exact) targets.add(exact);
  if (import.meta.env?.VSCODE_BROWSER_EXT || destination.scheme !== 'file') return { targets: [...targets], writeUri: destination };

  const { realpath } = (await import('fs')).promises;
  const canonicalPath = async (uri: vsc.Uri): Promise<string | undefined> => {
    if (uri.scheme !== 'file') return undefined;
    try { return await realpath(uri.fsPath); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  };
  const destinationPath = await canonicalPath(destination);
  await assertConfirmedDestination(destination, confirmed, destinationPath);
  if (destinationPath === undefined) return { targets: [...targets], writeUri: destination };
  const candidates = [
    ...[...DocumentRegistry.values()].map(document => ({ uri: document.uri, document: Promise.resolve(document) })),
    ...PendingDocumentOpens.values()
  ];
  await Promise.all(candidates.map(async candidate => {
    if (await canonicalPath(candidate.uri) === destinationPath) targets.add(await candidate.document);
  }));
  // Pin the writer to this resolution too: a retargeted symlink must not make
  // it overwrite a different open database whose handles were never retired.
  return { targets: [...targets], writeUri: vsc.Uri.file(destinationPath) };
}

/** Close all aliases before writing, then let each document recover independently. */
async function replaceSaveAsDestinations(
  targets: DatabaseDocument[], write: () => Promise<{ dev: bigint; ino: bigint } | undefined>, cancellation: vsc.CancellationToken
): Promise<void> {
  if (!targets.length) return void await write();
  let ready = 0;
  type Outcome = { error: unknown } | { saved: { dev: bigint; ino: bigint } | undefined };
  let finish!: (outcome: Outcome) => void;
  const outcome = new Promise<Outcome>(resolve => { finish = resolve; });
  const results = await Promise.allSettled(targets.map(async target => {
    try {
      await target.replaceFromSaveAs(async () => {
        if (++ready === targets.length) {
          try { finish({ saved: await write() }); }
          catch (error) { finish({ error }); }
        }
        const result = await outcome;
        if ('error' in result) throw result.error;
        return result.saved;
      }, cancellation);
    } catch (error) {
      // A refused/dirty alias releases peers that already closed their handles.
      // Post-write reopen failures must not make those peers retain old history.
      finish({ error });
      throw error;
    }
  }));
  const errors = [...new Set(results.flatMap(result => result.status === 'rejected' ? [result.reason] : []))];
  if (errors.length === 1) throw errors[0];
  if (errors.length) throw new AggregateError(errors, 'Save As failed for one or more open destination documents.');
}

async function acquireDatabaseDocument(
  provider: DatabaseViewerProvider,
  uri: vsc.Uri,
  openContext: vsc.CustomDocumentOpenContext,
  token?: vsc.CancellationToken
): Promise<DatabaseDocument> {
  if (token?.isCancellationRequested) throw new vsc.CancellationError();
  const documentKey = await generateDatabaseDocumentKey(uri);
  if (token?.isCancellationRequested) throw new vsc.CancellationError();
  const existing = DocumentRegistry.get(documentKey);
  if (existing) {
    existing.retainReference();
    return existing;
  }

  const pending = PendingDocumentOpens.get(documentKey);
  if (pending) {
    const document = await pending.document;
    document.retainReference();
    return document;
  }

  const creation = DatabaseDocument.create(
    provider,
    uri,
    openContext,
    // Cancellation belongs to each caller's retained reference. One cancelled
    // panel must not abort another provider's coalesced database connection.
    undefined,
    documentKey
  );
  PendingDocumentOpens.set(documentKey, { uri, document: creation });
  try {
    return await creation;
  } finally {
    if (PendingDocumentOpens.get(documentKey)?.document === creation) {
      PendingDocumentOpens.delete(documentKey);
    }
  }
}

// Webview functions interface - methods the webview exposes to extension
interface WebviewBridgeFunctions {
  updateColorScheme(scheme: 'light' | 'dark'): Promise<void>;
  updateCellEditBehavior(value: string): Promise<void>;
  refreshContent(
    filename: string,
    connection?: { connected: boolean; readOnly: boolean; connectionGeneration: number; reloadRequiredReason?: string },
    /** The history entry type this change applied or undid, when there is one. */
    change?: { modificationType: ModificationType; rowIdentity?: RowIdentityChange }
  ): Promise<void>;
}

/** The records of one table a history change removed, or moved to another identity. */
interface RowIdentityChange {
  table: string | undefined;
  removedRowIds: RecordId[];
  movedRowIds: [before: RecordId, after: RecordId][];
}

// A refresh carries at most this many characters of record ids. A larger
// change names none, and the webview then clears its pins as for any change
// it cannot account for; this keeps the echo far below the transport limit.
const MAX_ROW_IDENTITY_CHANGE_CHARS = 1024 * 1024;

/**
 * The records a history entry, applied forward or undone, removed from its
 * table or moved to another rowid or key, so the webview keeps its pinned rows
 * on their records. Only the entry's own rows are known: rows that triggers or
 * foreign-key actions change are not reported.
 */
function historyRowIdentityChange(
  modification: ModificationEntry,
  direction: 'forward' | 'undo'
): RowIdentityChange | undefined {
  const undo = direction === 'undo';
  const removedRowIds: RecordId[] = [];
  const movedRowIds: [RecordId, RecordId][] = [];
  if (modification.modificationType === 'cell_update') {
    const moves = (modification.affectedCells ?? []).map(cell => [cell.rowId, cell.newRowId] as const);
    if (modification.targetRowId !== undefined) {
      moves.unshift([modification.targetRowId, modification.newTargetRowId]);
    }
    for (const [before, after] of moves) {
      if (after === undefined || after === before) continue;
      movedRowIds.push(undo ? [after, before] : [before, after]);
    }
  } else if (modification.modificationType === 'row_delete' && !undo) {
    for (const id of modification.affectedRowIds ?? modification.deletedRows?.map(row => row.rowId) ?? []) {
      removedRowIds.push(id);
    }
  } else if (modification.modificationType === 'row_insert' && undo) {
    for (const row of [modification.insertedRow, ...(modification.insertedRows ?? [])]) {
      if (row) removedRowIds.push(row.rowId);
    }
  }
  let chars = 0;
  for (const id of [removedRowIds, movedRowIds].flat(2)) {
    chars += String(id).length + 1;
    if (chars > MAX_ROW_IDENTITY_CHANGE_CHARS) return undefined;
  }
  return { table: modification.targetTable, removedRowIds, movedRowIds };
}

// VS Code environment data passed to webview
type VSCODE_ENV = {
  webviewId: string,
  browserExt?: BoolString,
  appName: string,
  appHost: string,
  uriScheme: string,
  extensionUrl: string,
  uiKind?: 'desktop' | 'web',
  firstInstall?: string,
  sidebarLeft?: string
  sidebarRight?: string
  l10nBundle?: string,
  panelVisible?: BoolString,
  panelActive?: BoolString,
  copilotActive?: BoolString,
  autoCommit?: BoolString,
  remoteWorkspace?: BoolString,
  cellEditBehavior?: string,
  defaultPageSize?: string,
};

/**
 * Read-only database viewer provider.
 *
 * Provides a custom read-only editor for SQLite database files.
 * The webview displays database schema and table contents.
 */
export class DatabaseViewerProvider extends Disposable implements vsc.CustomReadonlyEditorProvider<DatabaseDocument> {
  readonly webviews = new WebviewCollection();
  readonly webviewBridges = new Map<vsc.WebviewPanel, WebviewBridgeFunctions>();
  readonly #configuredDocuments = new WeakSet<DatabaseDocument>();
  readonly #hostBridges = new WeakMap<DatabaseDocument, HostBridge>();

  constructor(
    readonly viewType: string,
    readonly context: vsc.ExtensionContext,
    readonly reporter: TelemetryReporter | undefined,
    readonly outputChannel: vsc.OutputChannel | null,
    readonly isVerified: boolean,
    readonly accessToken?: string,
    readonly forceReadOnly?: boolean,
    readonly cellMaterializer?: CellMaterializationService,
  ) {
    super();
  }

  /**
   * Check if the provider is read-only.
   */
  get isReadOnly(): boolean {
    return true;
  }

  /**
   * Open a SQLite database as a custom document.
   *
   * @param uri - Database file URI
   * @param openContext - Open context with backup info
   * @param token - Cancellation token
   * @returns DatabaseDocument instance
   */
  async openCustomDocument(
    uri: vsc.Uri,
    openContext: vsc.CustomDocumentOpenContext,
    token?: vsc.CancellationToken
  ): Promise<DatabaseDocument> {

    const document = await acquireDatabaseDocument(this, uri, openContext, token);
    if (token?.isCancellationRequested) {
      await document.dispose();
      throw new vsc.CancellationError();
    }

    // A provider needs exactly one listener set for the shared document. The
    // other view type installs its own set so refreshes reach both collections.
    if (!this.#configuredDocuments.has(document)) {
      this.#configuredDocuments.add(document);
      this.configureEventHandlers(document);
    }

    return document;
  }

  /**
   * Configure event listeners for the document.
   *
   * @param document - DatabaseDocument to listen to
   */
  protected configureEventHandlers(document: DatabaseDocument) {
    // Update webview color scheme when VS Code theme changes
    document.registerLifecycleDisposable(vsc.window.onDidChangeActiveColorTheme((theme) => {
      const value = themeToCss(theme);
      for (const bridge of this.#iterateWebviewBridges(document.uri)) {
        bridge.updateColorScheme(value).catch(console.warn);
      }
    }));

    // Update webview settings when configuration changes
    document.registerLifecycleDisposable(vsc.workspace.onDidChangeConfiguration(e => {
      if (e.affectsConfiguration(`${ConfigurationSection}.instantCommit`)) {
        document.autoCommitEnabled = isAutoCommitEnabled();
      }

      if (e.affectsConfiguration(`${ConfigurationSection}.doubleClickBehavior`)) {
        const value = document.cellEditBehavior;
        for (const bridge of this.#iterateWebviewBridges(document.uri)) {
          bridge.updateCellEditBehavior(value).catch(console.warn);
        }
      }
    }));

  }

  /**
   * Iterate all webview bridges for a document URI.
   */
  *#iterateWebviewBridges(uri: vsc.Uri): Generator<WebviewBridgeFunctions> {
    for (const panel of this.webviews.get(uri)) {
      const bridge = this.webviewBridges.get(panel);
      if (bridge) {
        yield bridge;
      }
    }
  }

  /**
   * Create handler for webview panel disposal.
   */
  #createPanelDisposeHandler(webviewPanel: vsc.WebviewPanel, document: DatabaseDocument) {
    return () => {
      const bridge = this.webviewBridges.get(webviewPanel);
      const pending = (bridge as Partial<ProxyWithPendingInvocations<WebviewBridgeFunctions>> | undefined)
        ?.__pendingInvocations;
      if (pending) {
        rejectPendingInvocations(
          pending,
          new Error('Webview closed before its RPC completed')
        );
      }
      this.webviewBridges.delete(webviewPanel);
      document.removeViewer(webviewPanel);
    };
  }

  /**
   * Create handler for webview panel view state changes.
   */
  #createViewStateChangeHandler(webviewPanel: vsc.WebviewPanel, document: DatabaseDocument) {
    return () => {
      // If the webview panel is active and there is a pending save, save the document
      document.setViewerActive(webviewPanel, webviewPanel.active);
      if (webviewPanel.active && document.hasPendingSave) {
        document.triggerSave().catch(error => {
          const message = error instanceof Error ? error.message : String(error);
          this.outputChannel?.appendLine(`[Pending auto-save failed] ${message}`);
        });
      }
    };
  }

  /**
   * Resolve a webview panel for the document.
   * Creates the webview HTML and sets up message handling.
   *
   * @param document - DatabaseDocument to display
   * @param webviewPanel - Panel to render in
   * @param _token - Cancellation token
   */
  async resolveCustomEditor(
    document: DatabaseDocument,
    webviewPanel: vsc.WebviewPanel,
    _token: vsc.CancellationToken
  ): Promise<void> {
    const webviewId = crypto.randomUUID();
    this.webviews.add(document.uri, webviewPanel, webviewId);

    // Create RPC proxy for webview communication
    const webviewBridge = buildMethodProxy<WebviewBridgeFunctions>(
      (msg) => {
        assertWebviewTransportPayload(msg, {
          surface: WEBVIEW_TRANSPORT_SURFACES.hostRequest
        });
        webviewPanel.webview.postMessage(msg);
      },
      ['updateColorScheme', 'updateCellEditBehavior', 'refreshContent']
    );
    this.webviewBridges.set(webviewPanel, webviewBridge);

    // Handle messages from webview.
    // Pass the per-proxy pending invocations map so RPC responses from the webview
    // are correctly routed to the bridge proxy for this specific panel.
    const pendingMap = webviewBridge.__pendingInvocations;
    let hostBridge = this.#hostBridges.get(document);
    if (!hostBridge) {
      // A shared document can be resolved by both registered view types. Keep
      // panel lookup and read-only gating bound to the provider that owns this
      // webview while the database engine/history remain document-scoped.
      hostBridge = new HostBridge(this, document);
      this.#hostBridges.set(document, hostBridge);
    }
    // A request can settle after its panel closed, when reading `webview`
    // throws. Drop that reply; the request's work stands and nothing is left to
    // tell. Registered before any await so a close during resolve counts.
    let panelDisposed = false;
    let droppedReplyLogged = false;
    webviewPanel.onDidDispose(() => { panelDisposed = true; });
    const messageHandler = new WebviewMessageHandler(
      (msg) => {
        if (!panelDisposed) return webviewPanel.webview.postMessage(msg);
        if (!droppedReplyLogged) {
          droppedReplyLogged = true;
          this.outputChannel?.appendLine('[Webview] A reply was dropped because its editor had closed.');
        }
        return Promise.resolve(false);
      },
      hostBridge,
      pendingMap
    );
    webviewPanel.webview.onDidReceiveMessage((message) => messageHandler.handleMessage(message));

    // Grant this panel's private media directory before HTML loads. Updating
    // localResourceRoots later reloads the webview and loses its pending RPC.
    const codiconsRoot = vsc.Uri.joinPath(
      this.context.extensionUri,
      'assets',
      'codicons'
    );
    const mediaRoot = this.cellMaterializer?.createMediaPreviewRoot(webviewPanel);
    webviewPanel.webview.options = {
      enableScripts: true,
      localResourceRoots: [codiconsRoot, ...(mediaRoot ? [mediaRoot] : [])]
    };
    webviewPanel.webview.html = await this.#generateWebviewHtml(webviewPanel, document, webviewId);

    document.setViewerActive(webviewPanel, webviewPanel.active);

    webviewPanel.onDidChangeViewState(this.#createViewStateChangeHandler(webviewPanel, document)),
      webviewPanel.onDidDispose(this.#createPanelDisposeHandler(webviewPanel, document));
  }

  /**
   * Generate HTML content for the webview.
   *
   * @param webviewPanel - Panel to render in
   * @param document - DatabaseDocument being displayed
   * @param webviewId - Unique ID for this webview
   * @returns HTML string
   */
  async #generateWebviewHtml(webviewPanel: vsc.WebviewPanel, document: DatabaseDocument, webviewId: string): Promise<string> {
    const { webview } = webviewPanel;
    const nonce = crypto.randomUUID();

    // Load viewer HTML from core/ui directory
    const htmlUri = vsc.Uri.joinPath(this.context.extensionUri, 'core', 'ui', 'viewer.html');
    const html = new TextDecoder().decode(await vsc.workspace.fs.readFile(htmlUri));

    // Load codicons CSS from assets/codicons (copied by build.mjs; the full
    // @vscode/codicons package is not shipped in the .vsix).
    const codiconsUri = vsc.Uri.joinPath(this.context.extensionUri, 'assets', 'codicons', 'codicon.css');

    // Build Content Security Policy
    const cspObj = {
      [cspUtil.defaultSrc]: [webview.cspSource],
      // SECURITY NOTE: 'unsafe-inline' removed for scripts.
      // Inline event handlers have been refactored to use addEventListener.
      // wasm-unsafe-eval is NOT required because sql.js runs in a worker thread, not the webview.
      //
      // NOTE: 'unsafe-inline' for styles has been removed.
      // The <style> tag in viewer.html uses a nonce for CSP compliance.
      // Dynamic inline styles for column widths and positioning are handled via
      // CSSOM (element.style.prop = ...) which is allowed by CSP.
      [cspUtil.scriptSrc]: [webview.cspSource, `'nonce-${nonce}'`],
      [cspUtil.styleSrc]: [webview.cspSource, `'nonce-${nonce}'`],
      [cspUtil.imgSrc]: [webview.cspSource, cspUtil.data, cspUtil.blob],
      [cspUtil.fontSrc]: [webview.cspSource],
      // The viewer creates no frame and no worker: a PDF is a download.
      [cspUtil.frameSrc]: [cspUtil.none],
      [cspUtil.childSrc]: [cspUtil.none],
      // Oversized media uses asWebviewUri for a 0600 Stage-B file.
      [cspUtil.mediaSrc]: [webview.cspSource, cspUtil.blob],
    };

    // Only set csp for hosts that actually populate `webview.cspSource`. The
    // former VS Code/VSCodium brand check approximated this capability but left
    // Open VSX hosts (Cursor, Windsurf, ...) that report neither brand yet set
    // cspSource correctly with no CSP at all. A host that leaves it empty still
    // falls back to no CSP rather than a policy whose blank source lists would
    // block the webview's own scripts and styles.
    const cspStr = webview.cspSource
      ? cspUtil.build(cspObj)
      : '';

    const { uriScheme, appHost, appName, uiKind } = vsc.env;
    const extensionUrl = uriScheme?.includes('vscode')
      ? `https://marketplace.visualstudio.com/items?itemName=${FullExtensionId}&ref=vscode`
      : `https://open-vsx.org/extension/${Ns}/${ExtensionId}&ref=vscode`;

    // Get configuration settings for the webview
    const config = vsc.workspace.getConfiguration(ConfigurationSection);
    // Fallback must match the declared package.json default (5000) so a host
    // that fails to register the configuration still reports the real default.
    const defaultPageSize = config.get<number>('defaultPageSize', 5000);

    // Only a number is a sidebar width, whatever was stored.
    const storedWidth = (key: string) => {
      const width = this.context.globalState.get(key);
      return typeof width === 'number' ? String(width) : undefined;
    };

    // Build environment data for webview
    const vscodeEnv = {
      webviewId,
      browserExt: toBoolString(!!import.meta.env?.VSCODE_BROWSER_EXT),
      uriScheme, appHost, appName, extensionUrl,
      uiKind: uiKindToString(uiKind),
      firstInstall: doTry(() => new Date(this.context.globalState.get<number>(FirstInstallMs) ?? Date.now()).toISOString(), 'Failed to parse first install date'),
      sidebarLeft: storedWidth(SidebarLeft),
      sidebarRight: storedWidth(SidebarRight),
      panelVisible: toBoolString(webviewPanel.visible),
      panelActive: toBoolString(webviewPanel.active),
      copilotActive: toBoolString(vsc.extensions.getExtension(CopilotChatId)?.isActive || IsCursorIDE),
      autoCommit: toBoolString(document.autoCommitEnabled),
      remoteWorkspace: toBoolString(IsRemoteWorkspaceMode),
      cellEditBehavior: document.cellEditBehavior,
      defaultPageSize: defaultPageSize.toString(),
    } satisfies VSCODE_ENV;

    // Replace placeholders in HTML template. The functions insert each value as it is.
    const preparedHtml = html
      .replace('<html lang="en"', () => `<html lang="${lang}"`)
      .replace(/<!--NONCE-->/g, () => nonce)
      .replace(/<!--HEAD-->/g, () => `
        <meta http-equiv="Content-Security-Policy" content="${cspStr}">
        <meta name="color-scheme" content="${themeToCss(vsc.window.activeColorTheme)}">
        <meta id="vscode-env" ${toDatasetAttrs(vscodeEnv)}>
        <link rel="stylesheet" href="${webview.asWebviewUri(codiconsUri)}" crossorigin />
      `)
      .replace(/<!--BODY-->/g, ``);

    return preparedHtml;
  }

}

/**
 * Read-write database editor provider.
 *
 * Extends the read-only provider with edit, save, and revert capabilities.
 */
export class DatabaseEditorProvider extends DatabaseViewerProvider implements vsc.CustomEditorProvider<DatabaseDocument> {
  readonly #restoredDocuments = new WeakSet<DatabaseDocument>();
  readonly #resolvedDocuments = new WeakSet<DatabaseDocument>();

  /**
   * Check if the provider is read-only.
   */
  get isReadOnly(): boolean {
    return false;
  }

  async resolveCustomEditor(
    document: DatabaseDocument,
    webviewPanel: vsc.WebviewPanel,
    token: vsc.CancellationToken
  ): Promise<void> {
    await super.resolveCustomEditor(document, webviewPanel, token);
    this.#resolvedDocuments.add(document);
    this.#publishRestoredEdits(document);
  }

  #publishRestoredEdits(document: DatabaseDocument): void {
    if (!document.isConnected || !this.#resolvedDocuments.has(document)) return;
    if (this.#restoredDocuments.has(document)) return;
    this.#restoredDocuments.add(document);
    // openCustomDocument completes before VS Code registers its custom-document
    // entry. At resolve time that entry exists and can accept restored edits.
    // Publish only for this provider: another viewType has its own host stack.
    for (const edit of document.getRestoredEditEvents()) {
      this.#editEventEmitter.fire({ document, ...edit });
    }
  }

  /**
   * Configure event listeners including edit tracking.
   */
  protected configureEventHandlers(document: DatabaseDocument) {
    super.configureEventHandlers(document);

    // Do not deduplicate this listener across providers: VS Code owns one
    // custom-document model per viewType, so each model needs the edit stream.
    // DatabaseDocument keeps the copied callbacks synchronized against its one
    // shared history tracker.
    document.registerLifecycleDisposable(document.onDidChange(edit => {
      this.#editEventEmitter.fire({ document, ...edit });
    }));
    // An event without undo/redo keeps VS Code's model dirty until Save or Revert.
    document.registerLifecycleDisposable(document.onDidKeepUnsavedChanges(() => {
      this.#editEventEmitter.fire({ document });
    }));

    // Update webviews when document content changes
    document.registerLifecycleDisposable(document.onDidChangeContent(change => {
      this.#publishRestoredEdits(document);
      const { filename } = document.fileParts;
      const connection = change.invalidateAllViewDocuments
        ? {
            connected: document.isConnected,
            readOnly: this.isReadOnly || document.isReadOnlyMode,
            connectionGeneration: document.connectionGeneration,
            ...(document.reloadRequiredReason ? { reloadRequiredReason: document.reloadRequiredReason } : {})
          }
        : undefined;
      const modificationType = change.modification?.modificationType;
      const rowIdentity = change.modification
        ? historyRowIdentityChange(change.modification, change.modificationDirection ?? 'forward')
        : undefined;
      const contentChange = modificationType
        ? { modificationType, ...(rowIdentity ? { rowIdentity } : {}) }
        : undefined;
      for (const panel of this.webviews.get(document.uri)) {
        const bridge = this.webviewBridges.get(panel);
        // A suspended webview can hold an RPC open until its timeout. Dispatch
        // each panel independently so one hidden sibling cannot block the
        // visible editor from reflecting undo, redo, or an external change.
        void (async () => {
          try {
            await bridge?.refreshContent(filename, connection, contentChange);
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.outputChannel?.appendLine(`[Webview refresh] ${message}`);
            console.error('SQLite Explorer webview refresh failed:', error);
          }
        })();
      }
    }));
  }

  // Edit events for VS Code, plus a content change after a refused Undo. The
  // API asks a provider for one kind only; VS Code 1.145's extension host
  // routes each event by whether it carries undo and redo.
  readonly #editEventEmitter = new vsc.EventEmitter<
    vsc.CustomDocumentEditEvent<DatabaseDocument> | vsc.CustomDocumentContentChangeEvent<DatabaseDocument>
  >();
  readonly onDidChangeCustomDocument =
    this.#editEventEmitter.event as vsc.Event<vsc.CustomDocumentEditEvent<DatabaseDocument>>;

  /**
   * Save the document.
   */
  saveCustomDocument(document: DatabaseDocument, cancellation: vsc.CancellationToken): Thenable<void> {
    return document.save(cancellation);
  }

  /**
   * Save the document to a new location.
   */
  async saveCustomDocumentAs(document: DatabaseDocument, destination: vsc.Uri, cancellation: vsc.CancellationToken): Promise<void> {
    if (cancellation?.isCancellationRequested) throw new vsc.CancellationError();
    let confirmed = await resolveBeforeConfirming(destination);
    if (destination.toString() !== document.uri.toString()
      && !(await confirmFileReplacement(destination, undefined, confirmed?.elsewhere))) throw new vsc.CancellationError();
    // A change found after an answer is asked about once more, saying so and
    // naming what the name leads to now, as often as it changes. A destination
    // whose folder is not found then cannot be written, nor one found as it
    // was asked about last, which no answer would change.
    for (;;) {
      if (cancellation?.isCancellationRequested) throw new vsc.CancellationError();
      try {
        const found = await findSaveAsDestinations(destination, confirmed);
        if (cancellation?.isCancellationRequested) throw new vsc.CancellationError();
        return await replaceSaveAsDestinations(found.targets.filter(target => target !== document), async () => {
          let expected: SaveDestination | undefined;
          if (confirmed) {
            // Again once the documents open at the destination have let go of it,
            // and the writer must find what this finds.
            let resolved: string | undefined;
            try { resolved = await (await import('fs')).promises.realpath(destination.fsPath); }
            catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
            expected = await assertConfirmedDestination(destination, confirmed, resolved);
          }
          return document.saveAs(found.writeUri, cancellation, expected);
        }, cancellation);
      } catch (error) {
        if ((error as Error | undefined)?.message !== SAVE_AS_CHANGED) throw error;
        const asked = confirmed;
        confirmed = await resolveBeforeConfirming(destination);
        if (!confirmed?.folder || (asked && (['resolved', 'folder', 'resolvedFolder'] as const).every(key => asked[key] === confirmed![key]))) throw error;
        if (!(await confirmFileReplacement(destination, !!confirmed.resolved, confirmed.elsewhere, true))) {
          throw new vsc.CancellationError();
        }
      }
    }
  }

  /**
   * Revert the document to last saved state.
   */
  revertCustomDocument(document: DatabaseDocument, cancellation: vsc.CancellationToken): Thenable<void> {
    return document.revert(cancellation);
  }

  /**
   * Create a backup of the document for hot exit.
   */
  backupCustomDocument(document: DatabaseDocument, context: vsc.CustomDocumentBackupContext, cancellation: vsc.CancellationToken): Thenable<vsc.CustomDocumentBackup> {
    return document.backup(context.destination, cancellation);
  }
}

// VS Code shows the errors of these provider methods itself (see withPlainErrors).
const CUSTOM_EDITOR_METHODS = [
  'openCustomDocument',
  'resolveCustomEditor',
  'saveCustomDocument',
  'saveCustomDocumentAs',
  'revertCustomDocument',
  'backupCustomDocument'
] satisfies (keyof vsc.CustomEditorProvider)[];

/**
 * Register an editor provider for SQLite files.
 *
 * @param viewType - View type identifier
 * @param context - Extension context
 * @param reporter - Telemetry reporter
 * @param outputChannel - Output channel for logging
 * @param options - Provider options
 * @returns Disposable for the registered provider
 */
export function registerEditorProvider(
  viewType: string,
  context: vsc.ExtensionContext,
  reporter: TelemetryReporter | undefined,
  outputChannel: vsc.OutputChannel | null,
  { verified, accessToken, readOnly }: { verified: boolean, accessToken?: string, readOnly?: boolean },
  cellMaterializer?: CellMaterializationService
) {
  // Optional chaining is required: `import.meta.env` is undefined when this module is require()'d
  // under tsx (unit tests); esbuild's `define` substitutes the value in real builds. Do not make
  // this a bare access to match workerFactory.ts — that module is never required raw in tests.
  // SupportsWriteMode includes the browser extension host only after the
  // in-process WASM engine is available, so the provider gate can stay shared.
  const enableReadWrite = verified && !readOnly && SupportsWriteMode;
  const Provider = enableReadWrite ? DatabaseEditorProvider : DatabaseViewerProvider;
  return vsc.window.registerCustomEditorProvider(
    viewType,
    withPlainErrors(new Provider(
      viewType,
      context,
      reporter,
      outputChannel,
      verified,
      accessToken,
      // The viewer's documents are read-only too, also in a cell's own tab.
      !enableReadWrite,
      cellMaterializer
    ), CUSTOM_EDITOR_METHODS),
    {
      webviewOptions: {
        enableFindWidget: false,
        // Allow VS Code to destroy the webview when the tab is hidden.
        // The webview persists its state via vscodeApi.setState() / getState()
        // and restores it on re-initialization, saving memory for inactive tabs.
        retainContextWhenHidden: false,
      },
      supportsMultipleEditorsPerDocument: true,
    }
  );
}
