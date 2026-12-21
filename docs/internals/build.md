<!-- Building, the web demo and the bundled runtimes. CLAUDE.md says when to read this file. -->

## Build System

### Build Commands

```bash
# Install dependencies
npm install

# Full build (compiles extension + worker)
node scripts/build.mjs

# Package extension as .vsix
npm run package

# Development build with sourcemaps
DEV=1 node scripts/build.mjs

# Quick install (build + package + install)
./install.sh

# Run unit tests
npm test
```

### Build Outputs

- `out/extension.js` - Node.js extension (desktop VS Code)
- `out/extension-browser.js` - Browser extension (VS Code Web)
- `out/worker.cjs` - Node.js worker (VS Code Web runs sql.js in the extension host; there is no browser worker bundle)
- `core/ui/viewer.html` - Webview UI
- `website/public/sqlite-viewer/viewer.html` - Web demo viewer (bundled)
- `assets/sqlite3.wasm` - SQLite WASM binary

### Web Demo

The project includes a standalone web demo at `/demo` on the website. This allows users to try SQLite Explorer in their browser without installing the VS Code extension.

**Architecture:**
```
┌─────────────────┐     ┌─────────────────┐
│   React Page    │ ←→  │   Web Worker    │
│  (demo/page.tsx)│     │   (worker.js)   │
└─────────────────┘     └─────────────────┘
        ↓                       ↑
   ┌────────────┐         sql.js WASM
   │   iframe   │
   │(viewer.html)│
   └────────────┘
```

**Key differences from VS Code extension:**
- Uses `window.parent.postMessage` instead of VS Code API
- Loads sql.js directly from CDN
- No file system access (upload-only)
- No undo/redo integration

**Building the web demo:**
```bash
# Build extension (includes web demo viewer)
node scripts/build.mjs

# Generate sample databases
node scripts/generate-samples.mjs

# Build website
cd website && npm run build
```

### Build Configuration

The build uses esbuild with these targets:
- **Extension**: CJS format, ES2022, externals: `vscode`, `worker_threads`
- **Worker**: ESM format, ES2022, includes sql.js WASM

## Development Workflow

1. Make changes to source files
2. Run `node scripts/build.mjs` to compile
3. Press F5 in VS Code to launch Extension Development Host
4. Open a `.sqlite` or `.db` file to test

## Dependencies

- **sql.js**: WebAssembly SQLite implementation (MIT license)
- **@vscode/codicons**: VS Code icon font
- **esbuild**: Fast bundler for extension and worker
- **TypeScript**: 6.0.2 (requires `"types": ["node"]` in tsconfig.json)

### Platform Polyfills
- **`src/shims.ts` must be imported early**: Polyfills `Symbol.dispose`, `Symbol.asyncDispose`, `AbortSignal.throwIfAborted`, `Promise.withResolvers` for older VS Code runtimes that lack these APIs

### Build
- **WASM not found**: Run `node scripts/build.mjs` if `assets/sqlite3.wasm` is missing
- **Browser vs Node**: Check `import.meta.env.VSCODE_BROWSER_EXT` for environment-specific code
- **Query-plan runtime**: `src/runtime/query-plan.c` bounds plan compilation and extraction on the primary connection. `node scripts/build-query-plan.mjs` builds the five native libraries and the WASM runtime from that file and pinned sql.js commit `d3a01b8c633ae98ab594c50c0f3a8840add18212` (the fork with upstream 1.17.0 merged; the Makefile makes `out/constants.js` from the amalgamation's `sqlite3.h`, so the builder passes it the amalgamation's name (`SQLITE_AMALGAMATION`) and marks that directory old for `make` as it does the objects it compiled) and SQLite amalgamation 3.55.0. SQLite's built-ins keep every function name and argument count they define. The builder patches the WASM amalgamation (`scripts/lib/sqlite-math-patch.mjs`, each replacement required to match exactly once) because the WASM libm differs from native libms in the last digit: see Math Functions in a Schema. It requires Emscripten 5.0.0 and the official Zig 0.16.0 release (`zig cc --version` must report `clang version 21.1.0`; distribution builds such as Homebrew's are refused); use `--emcc PATH` and optionally `--sqljs-source GIT_CHECKOUT`. The source checkout is read through `git archive` at the pin. `scripts/refresh-sqljs.mjs` delegates to this builder. Native Explain uses the primary connection's signalled `Database.allAsync` so cancel RPCs remain deliverable without losing TEMP or pending transaction state. `scripts/refresh-natives.mjs` pins the tested `master` commit, Actions run, and hashes for all five native targets.
- **Runtime sanitizer lane**: `npm run test:runtime-sanitizers` compiles `src/runtime/query-plan.c` with AddressSanitizer and UndefinedBehaviorSanitizer against the amalgamation the builder pins, drives it with `tests/runtime/query-plan-fuzz.c`, and then requires every injected defect in its mutation list (nine at present) to fail the same run. It also compiles the amalgamation as the WebAssembly build patches it (`scripts/lib/sqlite-math-patch.mjs`), with and without SQLite's own assertions, runs `tests/runtime/math-schema-driver.c` against it, and requires eight defects injected into that patch to fail the driver: this C code otherwise runs only as WebAssembly. The same patch makes a count of a whole table (`sqlite3BtreeCount`, which never reaches the VDBE's progress check) call the progress handler every `nProgressOps` pages, so a deadline or a stop ends a `COUNT(*)` on WebAssembly as it ends any other statement. The copy functions that only the native library has, and the VFS its registration makes the default, are compiled as that library is, as a loadable extension, and driven by `tests/runtime/copy-driver.c`, with a hundred and nine defects of their own (the ids of private groups among them), on macOS seventy-two more for its access-list, volume and directory functions, for the list a file beside a database gets, for who may change a file beside a database (its mode and group, its list, each right of an entry that changes a file, whom such an entry beside a database without a list names, a list that cannot be read, a database every account may write), for a file put back under its name and for a directory or file made with nothing its folder hands down (`sqlite_explorer_make_bare`), and on Linux seventy-two for who may change a file beside a database (its access ACL within its masks, its NFSv4 list and each right of it that changes a file, its group, this account's own group and its owner's, a database every account may write, a list that cannot be read), for a file put back under its name and for the function that reads the entries a directory hands down and has for itself, for the check of a folder's entries and of its NFSv4 access list, for a database's access ACL and an account whose groups cannot be read, for the read of a directory through its descriptor, for the mode a file beside a database is made with, the order in which it gets its list and its mode and what its folder's default ACL gave it, for an open beside a database while another process holds a lease on the file, for the setting of a file's own access entries through its descriptor, and for the copy of a file's NFSv4 access list onto another and of a database's onto a file beside it (seventy-one as root, not all the same: root reads a folder it may not list, is the only account SQLite gives a file beside a database the database's owner and group for, whose own mode change reaches any account's file, and which may change any database). The copy driver is built with SQLite's mutexes, as the native runtime is, and a run of it that has not ended in 120 s is ended and fails. No sanitizer builds their Windows part: `--windows-copy-driver DIR --zig PATH` cross-builds the driver for x86_64 Windows as it is and with each of eighty-six defects of its own (`windowsCopyMutations`), and once more with the first wait for an account's context at 0 and contexts kept 0 ms, as it is and with one defect (`copy-driver-timeouts.exe`, `windowsTimeoutMutations`), to be run on Windows as SYSTEM or from an elevated administrator, with a FAT folder as a second argument for its checks of a volume without lists (`-` for none), a folder of a share, by its UNC name, as a third for the seven that hold the folders on the way to a database on a remote volume and the rows of service accounts there (two of the defects need it; `-` for none), and `MEMBER,GROUP,OUTSIDER` as a fourth, the SIDs of a local account, of a local group it is in and of a local account that is not, for the checks of who may change a database whose list names a group and for the rows of its table of kinds of account that need accounts Windows knows (four of the defects need it). The driver reads whether Authenticated Users is in Users and says which way the Users column of the service accounts ran; the defect that counts Users for a service account fails only with it out, and the one that does not ask Authz about a service account only with it in, so run the defects once more with it taken out of Users, and put it back. It needs any clang or gcc and `unzip`, not the pinned toolchain. The mutation arm (`--mutations`) first runs each driver with no defect injected and stops where one fails, since a driver that fails on its own would count every defect as caught. It builds and runs `--jobs N` defects at a time (the processors by default), and `--shard K/N` takes every Nth defect from the Kth; CI runs it in three jobs beside the sanitized run. The sanitized run builds and runs the math schema and copy drivers beside its fuzz runs. Run it after any change to that file or to the patch, and keep the mutation lists in `scripts/test-runtime-sanitizers.mjs` matching the code they guard.
- **Runtime artifact gate**: `vendor/query-plan-manifest.json` records source and output hashes. Normal builds verify it before bundling. Regenerate runtime changes with the builder; do not edit native libraries, WASM/glue, or the manifest by hand. `node scripts/build-query-plan.mjs --check` verifies all copies.
