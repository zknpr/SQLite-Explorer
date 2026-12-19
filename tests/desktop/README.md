# Desktop extension-host integration lane

Run `node scripts/build.mjs` first. `npm run test:desktop` then compiles this
directory and runs the complete matrix in one Extension Development Host launch.
This lane tests the exact minimum version in the `engines.vscode` caret pin.
The runner downloads/caches that version, then checks the selected application's
actual `resources/app/package.json` version before launching. An app may update
inside a cache directory that still carries its old version name; that mismatch
now fails with the expected and actual versions, and names the downloaded folder
to remove where the app in it changed after the download. The runner does not
delete or reinstall an app itself. `npm run test:desktop:stable` checks the app it
downloads against the release its folder is named for. Before any test, the suite
logs the running editor's VS Code, Electron, Node, V8 and SQLite versions and stops
unless that VS Code version is the one the runner verified.

To use a fresh app already on disk, set `VSCODE_TEST_EXECUTABLE_PATH` to its desktop
executable when running `npm run test:desktop`. On macOS this is the file inside
`Visual Studio Code.app/Contents/MacOS/`, such as `Code` or `Electron`. The override
is checked against the same exact version and bypasses the download/cache lookup.
The launcher prints the verified version and executable path for the test record.

Fixtures are generated with sql.js under the temporary workspace created by the runner;
nothing depends on machine-local `test_db/` files.

The suite exercises real custom-editor providers, extension-host lifecycle, native
and worker-backed WASM engines, save/revert/backup, the registered virtual filesystem,
and the production table-export stream. A non-production-only object returned by
`activate()` supplies the narrow observation/control surface that cannot be shared by
importing source modules into the separately bundled test extension.

Grid rendering, modals, media panels, and other webview DOM behavior are outside
this extension-host lane. The separate [installed-VSIX suites](../gui/README.md)
exercise visible controls with mouse and keyboard actions in an isolated desktop
profile. Each result records the actual application version and tested VSIX;
neither lane establishes behavior in the user's existing profile. This host lane
does not substitute webview message injection for visible UI interaction.

The `sqliteExplorer.fileOperations` setting controls blob-inspector I/O (`native` or
`web`); it does not select a database backend. The desktop test API therefore forces
`native` or `wasm` without changing the shipped setting contract. The same test-only
bridge can lower the internal WASM paging threshold so compact fixtures exercise both
storage paths without repurposing the user-facing `maxFileSize` refusal cap.
Backend-specific rows are labeled directly in their test names rather than silently
skipped.
