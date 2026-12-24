<!-- How the extension is put together. CLAUDE.md says when to read this file. -->

# SQLite Explorer - VS Code Extension

## Overview

SQLite Explorer is a VS Code extension that provides a powerful SQLite database viewer and editor. It uses WebAssembly-based SQLite (sql.js) to work across all platforms, including VS Code for Web.

## Architecture

### Three-Layer RPC Architecture

The extension uses a three-layer communication architecture:

```
┌─────────────────┐     ┌─────────────────┐     ┌─────────────────┐
│    Webview      │ ←→  │  Extension Host │ ←→  │     Worker      │
│  (viewer.html)  │     │  (extension.ts) │     │   (worker.ts)   │
└─────────────────┘     └─────────────────┘     └─────────────────┘
        ↑                       ↑                       ↑
    UI Layer              VS Code API             SQLite WASM
```

1. **Webview Layer** (`core/ui/viewer.html` + `core/ui/modules/*.js`)
   - Renders the UI (table grid, sidebar, modals)
   - Handles user interactions (cell editing, row selection, CRUD operations)
   - Communicates with Extension Host via custom RPC protocol
   - Modularized logic in `core/ui/modules/` (rpc, state, grid, sidebar, etc.)

2. **Extension Host Layer** (`src/main.ts`, `src/databaseModel.ts`, `src/editorController.ts`)
   - Manages VS Code custom editor lifecycle
   - Bridges Webview and Worker communication
   - Handles file I/O via VS Code workspace API
   - Exposes `HostBridge` to the Webview

3. **Worker Layer** (`src/databaseWorker.ts`, `src/nativeWorker.ts`)
   - Runs WebAssembly SQLite (sql.js) or Native SQLite (txiki-js)
   - Executes all SQL queries
   - Handles database operations via `DatabaseOperations`

### Key Files

| File | Purpose |
|------|---------|
| `src/main.ts` | Extension activation, command registration |
| `src/sqlWorkspace.ts` | SQL editor bindings, session history, bounded result documents and commands |
| `src/core/sql-workspace.ts` | Read-query boundary, positional parameters, containment and CSV formatting |
| `src/bulkImport.ts` | CSV/JSON import selection, preview, mapping and tracked document mutation |
| `src/core/bulk-import.ts` | Bounded import parsing and atomic guarded row insertion |
| `src/editorController.ts` | Custom editor provider (DatabaseViewerProvider, DatabaseEditorProvider) |
| `src/databaseModel.ts` | Document model (DatabaseDocument), undo/redo, save/revert |
| `src/workerFactory.ts` | Worker instantiation, connection setup, file reading |
| `src/besideWorkspaceFile.ts` | The files SQLite keeps beside a database on a workspace file system: their URIs, and whether that file system finds files by their path |
| `src/databaseWorker.ts` | Worker entry point, exposes database operations |
| `src/nativeWorker.ts` | Native SQLite worker (txiki-js), batched IPC via `queryBatch` |
| `src/config.ts` | Extension constants, URI scheme, storage keys, typed config accessors |
| `src/shims.ts` | Polyfills for Symbol.dispose, AbortSignal.throwIfAborted, Promise.withResolvers |
| `src/hostBridge.ts` | HostBridge - functions exposed to webview (exec, export, etc.) |
| `src/core/types.ts` | Core type definitions (CellValue, RecordId, QueryResultSet, etc.) |
| `src/core/rpc.ts` | RPC utilities (buildMethodProxy, processProtocolMessage) |
| `src/core/sqlite-db.ts` | Database engine wrapper |
| `src/core/query-builder.ts` | Safe SQL query construction |
| `src/core/sql-utils.ts` | SQL utilities and escaping |
| `src/core/json-utils.ts` | JSON Merge Patch (RFC 7396) generate and apply |
| `src/core/cancellation-utils.ts` | CancellationToken to AbortSignal bridge |
| `src/core/serialization.ts` | Serialization utilities |
| `src/core/undo-history.ts` | ModificationTracker for undo/redo |
| `src/documentRegistry.ts` | Global registry of open DatabaseDocument instances |
| `src/webviewMessageHandler.ts` | Webview → Extension Host message routing |
| `src/webview-collection.ts` | Tracks active webview panels per document |
| `src/virtualFileSystem.ts` | Virtual FS provider for editing cells in tabs |
| `src/connectionTypes.ts` | Database connection bundle interfaces |
| `src/helpers.ts` | Helper utilities |
| `src/html-utils.ts` | HTML utilities |
| `src/lifecycle.ts` | Resource lifecycle management (Disposable utilities) |
| `src/tableExporter.ts` | Table export to CSV/JSON/SQL |
| `src/freeSpace.ts` | What an export leaves free on a volume it fills |
| `src/posixAccessEntries.ts` | Access-control entries on macOS and Linux: read and set through descriptors before a save replaces a file |
| `src/folderAccess.ts` | What a save needs to know about the folders on the way to its file (owners, modes, groups, entries) |
| `src/insideDirectory.ts` | Making a save's file inside its own directory: descriptor path or helper process |
| `src/platform/cryptoShim.ts` | Platform crypto abstraction |
| `src/platform/threadPool.ts` | Cross-platform worker thread APIs (Browser + Node) |
| `src/loggingDatabaseOperations.ts` | Decorator for logging SQL queries |
| `core/ui/modules/settings.js` | UI logic for database settings/pragma editor |
| `core/ui/modules/web-api.js` | Web demo API module (parent window communication) |
| `core/ui/viewer.html` | Standalone webview UI |
| `core/ui/web-viewer.js` | Web demo entry point |
| `website/app/demo/page.tsx` | Web demo React page |
| `website/app/demo/messageGuard.ts` | Which messages of the viewer frame the demo page takes, and which requests it passes to the database worker; a new request of `web-api.js` to the worker needs its name there |
| `website/src/sqlite-viewer/worker.js` | Web demo SQLite worker (authored source; imports `src/core/view-utils.ts`) |
| `website/public/sqlite-viewer/worker.js` | Web demo SQLite worker (GENERATED by build.mjs from `website/src/`) |
| `website/public/sqlite-viewer/viewer.html` | Web demo bundled viewer |
| `assets/sqlite3.wasm` | SQLite WebAssembly binary |

### RPC Protocol

The extension uses two distinct RPC protocols for cross-boundary communication.

**1. Core RPC (Worker Communication & Extension → Webview)**
Defined in `src/core/rpc.ts`, used for all Worker communication and when the Extension invokes Webview methods.

*Request:*
```javascript
{
  kind: 'invoke',
  correlationId: 'ipc_...',
  methodName: 'methodName',
  parameters: [arg1, arg2, ...]
}
```

*Response:*
```javascript
{
  kind: 'result',
  correlationId: 'ipc_...',
  payload: result, // or errorText: "error"
}
```

**2. Webview RPC (Webview → Extension)**
Used when the Webview invokes Extension Host methods.

*Request:*
```javascript
{
  channel: 'rpc',
  content: {
    kind: 'invoke',
    messageId: 'rpc_...',
    targetMethod: 'methodName',
    payload: [arg1, arg2, ...]
  }
}
```

*Response:*
```javascript
{
  channel: 'rpc',
  content: {
    kind: 'response',
    messageId: 'rpc_...',
    success: true,
    data: result // or errorMessage: "error"
  }
}
```

**Zero-Copy Transfer:**
To transfer large binary data (ArrayBuffers) without copying, use the `Transfer` wrapper in the RPC layer (supported in Core RPC).
```typescript
// workerFactory.ts
const data = new Uint8Array(...);
workerProxy.method(new Transfer(data, [data.buffer]));
```

**Uint8Array Serialization:**
`Uint8Array` cannot be directly serialized via `postMessage` (becomes `{}`). The RPC layer uses Base64 encoding:
```javascript
// Serialized format (preferred, compact)
{ __type: 'Uint8Array', base64: 'SGVsbG8=' }

// Legacy array format (supported for backward-compatible deserialization only)
{ __type: 'Uint8Array', data: [72, 101, 108, 108, 111] }

// Security: Marker must have exactly 2 keys to prevent collision with user data
```
- Webview serializes in requests, deserializes in responses (`core/ui/modules/api.js`)
- Extension host deserializes in requests, serializes in responses (`src/editorController.ts`)

**Worker Log Forwarding:**
Workers route logs through RPC using `LogEnvelope` instead of `console.*`:
```javascript
{ kind: 'log', level: 'warn', args: ['message', 42] }
```
The host routes these to the VS Code "SQLite Explorer" output channel via `GlobalOutputChannel`.

## Security Standards

### Content Security Policy (CSP)
- **Scripts**: Strict nonce-based policy. No `'unsafe-inline'` allowed.
- **Styles**: Nonce-based policy for `<style>` tags. Dynamic inline styles are applied via CSSOM (`element.style.prop = ...`) which is permitted by CSP.
- **Frames and workers**: `frame-src` and `child-src` are `'none'`. The viewer creates neither: it offers a PDF as a download.
- **Isolation**: Webview communicates only via RPC. The viewer's page acts only on messages whose `event.origin` is its own origin (`initRpc` in `rpc.js`). The extension's messages have it in the desktop editor and in VS Code for the Web: VS Code writes the page into a frame of the same origin as the frame around it, and that frame hands them on with `postMessage(message, window.origin)`. It also replaces the page's `parent`, so `event.source` has nothing to be compared with there. The web demo's viewer has a parent of its own to check (`isTrustedParentMessage` in `web-api.js`). A test that dispatches a `MessageEvent` to the page sets its `origin`.

### Cross-Site Scripting (XSS) Prevention
- **Grid Rendering**: Always use `textContent` for cell values. Never use `innerHTML` with untrusted data.
- **Formatting**: Use `formatCellValueAsText()` for safe display strings.
- **Page head**: Settings and stored values reach the viewer's page only as attributes that `toDatasetAttrs()` writes, and `#generateWebviewHtml` fills the template's placeholders through functions, so each value stays the text of its attribute. `HostBridge` stores only a finite number as a sidebar width and only a declared value as `doubleClickBehavior`.

### SQL Injection Prevention
- **Query Parameters**: Use prepared statements (`?` placeholders) for all values.
- **Identifiers**: Always use `escapeIdentifier()` for table/column names.
- **Schema Validation**: Use `validateSqlType()` for all user-provided SQL types in DDL.
- **PRAGMA Values**: String values validated via `/^[a-zA-Z0-9_-]+$/` whitelist; numeric values checked with `Number.isFinite()`.

## Key Types and Naming

| Type | Description |
|------|-------------|
| `CellValue` | Any value in a SQLite cell (string, number, null, Uint8Array) |
| `RecordId` | Row identifier (string or number) |
| `QueryResultSet` | Query results with headers and rows |
| `ModificationEntry` | Record of a database modification |
| `DatabaseOperations` | Interface for database operations |
| `DatabaseDocument` | VS Code custom document for a database file |
| `HostBridge` | Methods exposed to webview |

## Key Patterns

### Custom Editor Provider

```typescript
// DatabaseEditorProvider implements vsc.CustomEditorProvider
// - openCustomDocument: Creates DatabaseDocument
// - resolveCustomEditor: Creates webview, sets up RPC
```

`registerEditorProvider` registers the read-only viewer (`DatabaseViewerProvider`) where the editor cannot write, as in a remote window whose extension runs on the local side. Its documents are opened read-only (`forceReadOnly`), so everything that asks the document (a cell's own tab, a pragma, an undo) agrees with the viewer.

### Inline Cell Editing

The webview handles inline editing:
1. Double-click cell → Creates input overlay
2. Enter key → `saveCellEdit()` sends UPDATE via `backendApi.updateCell()`
3. Escape key → `cancelCellEdit()` discards changes

### Virtual File System

The extension registers a `FileSystemProvider` to allow editing cell contents in full VS Code editors:
1. `hostBridge.openCellEditor()` opens a custom URI.
2. `SQLiteFileSystemProvider.readFile()` queries the cell data.
3. `SQLiteFileSystemProvider.writeFile()` triggers `document.databaseOperations.updateCell()`.

### SQL Logging

Database operations are wrapped in `LoggingDatabaseOperations` which writes all executed SQL (both read and write) to the "SQLite Explorer" output channel for debugging.

### Settings & Pragmas

The webview provides a UI to configure SQLite PRAGMAs (e.g., WAL mode, Foreign Keys) directly via `hostBridge.setPragma()`.

### Webview State Persistence

`retainContextWhenHidden` is `false` — webviews are destroyed when hidden to save memory. State survives via `vscodeApi.setState()`/`getState()`:
- `persistState()` in `state.js` saves user-facing state (selected table, scroll position, filters, pins, settings) at once, without a timer: a hidden webview can be destroyed before one fires
- `viewer.js` restores state on re-initialization, including scroll position after grid render
- VS Code extension settings (e.g., `cellEditBehavior`) take precedence over restored state
- Web demo (`web-api.js`) provides no-op stubs since there is no VS Code API

### Platform Helpers

`getNodeFs()` in `sqlite-db.ts` safely requires the Node.js `fs` module, returning `undefined` in browser environments. Used by `sqlite-db.ts` (file reading, writing) and `tableExporter.ts` (streaming export).

### Blob Inspector

The Blob Inspector (`core/ui/modules/blob-inspector.js`) provides preview and editing for BLOB data:
- **Supported previews**: Images (PNG, JPEG, GIF, WebP), Audio (MP3, WAV, OGG, FLAC), Video (MP4, WebM, MOV), PDF, Text/JSON
- **Hex view**: Raw binary inspection
- **Download/Replace**: Save blobs to disk or upload new files. The desktop window saves through `HostBridge.saveFile`, which refuses an open database and its journals as a destination, whatever `fileOperations` says. With `web`, a browser window (VS Code for the Web, code-server, Codespaces) and the web demo download through the browser, to the user's own computer
- Uses `backendApi` (not `hostBridge` directly) to ensure proper Uint8Array serialization

## Configuration

Settings in `package.json` → `contributes.configuration`:

| Setting | Default | Description |
|---------|---------|-------------|
| `sqliteExplorer.maxFileSize` | 200 | Max file size in MB (0 = unlimited) |
| `sqliteExplorer.defaultPageSize` | 5000 | Default page size for pagination |
| `sqliteExplorer.instantCommit` | "never" | Auto-save strategy (always/never/remote-only) |
| `sqliteExplorer.doubleClickBehavior` | "inline" | Double-click action (inline/modal/vscode) |
| `sqliteExplorer.fileOperations` | "native" | How the Blob Inspector saves and uploads (native/web) |
| `sqliteExplorer.queryTimeout` | 30000 | Query execution timeout in ms (prevents runaway queries) |
| `sqliteExplorer.maxUndoMemory` | 52428800 | Max undo history memory in bytes (default 50MB) |

## Extension Identifiers

```typescript
// src/config.ts
Ns = 'zknpr'
ExtensionId = 'sqlite-explorer'
FullExtensionId = 'zknpr.sqlite-explorer'
ConfigurationSection = 'sqliteExplorer'
UriScheme = 'sqlite-explorer'        // Virtual file system URI scheme
CopilotChatId = 'github.copilot-chat'
// Storage keys: FirstInstallMs, SidebarLeft, SidebarRight, FileNestingPatternsAdded
// Config accessors: getMaximumFileSizeBytes(), getQueryTimeout()
```

## Debugging

### Common Issues

1. **RPC timeout**: Check that message format matches expected protocol
2. **CSP errors**: Verify Content-Security-Policy in `editorController.ts`
3. **Worker not loading**: Check worker path resolution in `workerFactory.ts`
4. **WASM not found**: Ensure `assets/sqlite3.wasm` exists after build

### Logging

- Extension Host: Use `GlobalOutputChannel?.appendLine()` (not `console.log`). Output appears in "SQLite Explorer" output channel.
- Worker: Logs route via RPC `LogEnvelope` to "SQLite Explorer" output channel (View → Output → SQLite Explorer)
- Webview: Use browser DevTools (Cmd+Shift+P → "Developer: Open Webview Developer Tools")
