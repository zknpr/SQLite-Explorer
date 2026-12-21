# SQLite Explorer

VS Code extension that views and edits SQLite databases, in the desktop editor and in VS Code for the Web. Two engines: SQLite as WebAssembly (sql.js) everywhere, and a native SQLite runtime (txiki.js) on desktop.

This file holds what every change needs. The details are in `docs/internals/`. **Before you change a file named below, read the document named beside it**, or the section of it that names your file or function (`grep -n '^#' docs/internals/<name>.md` lists the sections; many paragraphs are very long, so read around a name with `grep -oE '.{0,600}<name>.{0,600}' docs/internals/<file>.md`). When a rule described there changes, change its text in the same commit.

## Which document to read first

| Before you touch | Read |
|---|---|
| `src/atomicDatabaseWrite.ts`, `src/pagedWritableSave.ts`, `src/fileReplacementMetadata.ts`, `src/insideDirectory.ts`, `src/folderAccess.ts`, `src/posixAccessEntries.ts`, `src/windowsAccessList.ts`, `src/windowsFolderAccess.ts`, `src/runtimeWriteLock.ts`, `src/saveChild*.ts`, `src/heldLocks.ts`, `src/atomicWorkspaceWrite.ts`, `natives/write-lock.js`, `natives/access-entries.js`, `natives/hold-folders.js` | `saves.md` |
| Journals, logs and log indexes beside a database, `src/core/journal-name.ts`, the VFS in `src/runtime/query-plan.c`, lock waits in `natives/native-worker.js` | `files-beside-the-database.md` |
| `src/core/sqlite-db.ts`, `src/nativeWorker.ts`, `src/nativeRequestFormat.ts`, `natives/native-worker.js`, `src/core/read-statement.ts`, `src/core/virtual-table-modules.ts`, `scripts/lib/sqlite-math-patch.mjs`, any new way to read or to bind a value | `engines.md` |
| `src/databaseModel.ts`, `src/core/undo-history.ts`, `src/core/row-identity.ts`, undo, redo, revert, hot exit, foreign keys | `history.md` |
| `core/ui/modules/grid-*.js`, `core/ui/modules/count-cache.js`, `src/core/keyset-pagination.ts`, `src/core/query-builder.ts`, `src/core/cell-pack.ts`, `src/tableExporter.ts`, `src/tableExportStreaming.ts` | `grid.md` |
| `scripts/`, `vendor/`, `assets/`, `natives/` binaries, `src/runtime/`, the web demo, a SQLite upgrade | `build.md` (and `engines.md`, Math Functions in a Schema, for an upgrade) |
| Test helpers, a new test lane, a test that fails on one platform only | `testing.md` |
| Anything else: file map, RPC messages, settings, identifiers, debugging | `architecture.md` |

## Layers

1. **Webview** (`core/ui/viewer.html`, `core/ui/modules/*.js`): the UI. Talks to the host by RPC only.
2. **Extension host** (`src/main.ts`, `src/editorController.ts`, `src/databaseModel.ts`, `src/hostBridge.ts`): documents, file access, the functions the webview may call.
3. **Worker** (`src/databaseWorker.ts` for WebAssembly, `src/nativeWorker.ts` with `natives/native-worker.js` for native): runs all SQL behind `DatabaseOperations`.

A change to one engine usually needs the same change in the other, and in the web demo's worker (`website/src/sqlite-viewer/worker.js`).

## Do not

- **Save mechanics:** do not change how a save makes, checks or renames its copy, which programs it starts, or the order of its steps, without `personal/save-hardening.md` from the maintainer's checkout. The reasons are not in the repository. If you do not have it, stop and say so.
- **Generated files:** do not edit `out/`, `core/ui/viewer.html`, `website/public/sqlite-viewer/viewer.html` or `website/public/sqlite-viewer/worker.js`. Change their sources and run `node scripts/build.mjs`.
- **Runtimes:** do not edit native libraries, the WASM, its glue or `vendor/query-plan-manifest.json` by hand. `node scripts/build-query-plan.mjs` makes them; `--check` verifies them.
- **Reads:** do not step a SELECT over a user's object outside the paths that hold `PRAGMA query_only` (`withWritesRefused`, `readRefusingWrites`, the native request dispatcher).
- **Transactions:** do not use `BEGIN` in an operation that another transaction may call; use `SAVEPOINT`.
- **Snapshots:** do not write to a row snapshot's `storageClasses`: the list is shared and frozen. Replace the array.
- **Memory maps:** do not add network, FUSE, 9p or removable volumes, macOS or Windows to the native memory-map allowlist.
- **SQLite patch:** do not loosen a match in `scripts/lib/sqlite-math-patch.mjs` to make it apply.
- **Bundle size:** `scripts/build.mjs` holds `out/extension.js` to 750,000 bytes and `out/extension-browser.js` to 800,000. Do not raise either without the maintainer's decision.
- **Public text:** no unfixed weakness, and no account of how a security bug worked, in code comments, test names, commits, pull requests or these documents.

## Always

- **Databases are untrusted.** Names, values, declared types and schema text may all be hostile.
- **SQL:** bind values with `?`; names through `escapeIdentifier()`; declared types through `validateSqlType()`; LIKE input through `escapeLikePattern()` with `ESCAPE '\\'`; PRAGMA text values against `/^[a-zA-Z0-9_-]+$/`, numbers with `Number.isFinite()`.
- **Webview:** cell values through `textContent` and `formatCellValueAsText()`, never `innerHTML`. Scripts and styles need the nonce; inline styles only through `element.style`.
- **RPC:** a raw `Uint8Array` arrives as `{}`. Use the marker `{ __type: 'Uint8Array', base64 }` (exactly two keys) from the webview, and `Transfer` between host and worker.
- **Native parameters:** pass every array the native worker binds through `bindableParams()`. A new kind of value in a request needs a case in `src/nativeRequestFormat.ts` and in its test.
- **Grid code:** rows and columns are windowed, so a cell may have no element: call `ensureGridCellMaterialized()` first. Build rows and cells only through `buildDataRow` and `buildDataCell`. The size of the displayed page is `getPageSize()`, not `state.rowsPerPage`.
- **Logs:** `GlobalOutputChannel?.appendLine()` in the host, `LogEnvelope` in workers, not `console.log`.
- **Older editors:** `src/shims.ts` is imported first. Code for the browser build checks `import.meta.env.VSCODE_BROWSER_EXT`; Node's `fs` comes from `getNodeFs()`.

## Commands

Node 24 (`.nvmrc`), VS Code 1.110.0 or newer.

```bash
npm ci                                # dependencies
node scripts/build.mjs                # everything (DEV=1 for source maps)
npx tsc --noEmit -p tsconfig.json     # types
npx tsx --tsconfig tsconfig.test.json --test tests/unit/<name>.test.ts   # one test file
npm test                              # whole unit suite
npm run package                       # .vsix
```

## Tests: run what the change can break

| Change | Run |
|---|---|
| While you work | The test files of the code you change, and the type check |
| Before a commit to `src/`, `natives/*.js` or `core/ui/` | `npm test`, once |
| Tests, comments or documents only | The test files changed |
| `src/runtime/query-plan.c` or the math patch | `npm run test:runtime-sanitizers` |
| The native guard against ATTACH and VACUUM INTO | `npm run test:native-fuzz` |
| Undo history | `npm run test:history-fuzz` |
| Activation, the custom editor, child processes | `npm run test:desktop`; `npm run test:desktop:stable` for the current editor |
| Saves in VS Code for the Web | `npm run test:gui:web` |

- CI runs the rest: the suite on Linux x64 for each pull request; on macOS, Windows and Linux arm64 for pull requests to `main` and each night on `dev`; the fuzzes and the sanitizer on pushes to `dev` that touch what they cover. Do not run the same thing by hand on another machine unless CI cannot run it.
- A new test file imports `./vscode_mock_setup` first. Test what a user or caller sees, not the SQL text.
- A bug fix has a test that fails without it.
- Tests of one setup that take long together go in several test files that share a `<name>.body.ts` (`tests/unit/helpers/tests-of.ts`).
- A call that no one answers keeps its 60 s timer, and with it the test's process: give it a short limit.

## Keeping this file short

It is loaded into every session and every agent. Add a line here only when every change needs it. Everything else goes into `docs/internals/`, with a row in the table above.
