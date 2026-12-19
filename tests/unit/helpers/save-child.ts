import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { saveChild } from '../../../src/saveChildHost';

// A save's SQLite work that the bundled runtime does not do runs in a child
// process (src/saveChildHost.ts), as in the editor: the child is
// src/saveChild.ts, bundled here once per test process the first time a save
// needs one, as scripts/build.mjs bundles it. save_child.test.ts covers the
// bundle the build makes. SQLITE_EXPLORER_TEST_SAVE_CHILD=0 has that work made
// in the test's own process, as where no child can be made. Imported by
// vscode_mock_setup.ts.
const root = path.resolve(__dirname, '..', '..', '..');

/** The child bundled with `hook` (TypeScript, run in the child before its first request) ahead of it. */
export function bundled(hook = ''): string {
    return bundle(`${hook}\nimport ${JSON.stringify(path.join(root, 'src', 'saveChild'))};\n`, 'save-child.cjs');
}

/** `source` (TypeScript) bundled as the build bundles a Node entry, to `name` in a folder of its own. */
export function bundle(source: string, name: string): string {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'save-child-'));
    const entry = path.join(folder, 'entry.ts');
    fs.writeFileSync(entry, source);
    const outfile = path.join(folder, name);
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    (require('esbuild') as typeof import('esbuild')).buildSync({
        entryPoints: [entry], outfile, bundle: true, platform: 'node', format: 'cjs', target: 'es2022', logLevel: 'silent',
        define: { 'import.meta.env.DEV': 'false', 'import.meta.env.VITE_VSCODE': 'true', 'import.meta.env.VSCODE_BROWSER_EXT': 'false' }
    });
    process.once('exit', () => fs.rmSync(folder, { recursive: true, force: true }));
    return outfile;
}

if (process.env.SQLITE_EXPLORER_TEST_SAVE_CHILD === '0') {
    saveChild.enabled = false;
} else {
    let built: string | undefined;
    saveChild.command = () => ({ file: process.execPath, args: [built ??= bundled()] });
    // A save that meant to make its work in a child and could not made it here
    // instead, and its test then said nothing about the child: that fails the
    // test file, unless the test expected it (`expectNotMade`).
    process.once('exit', () => {
        if (saveChild.notMade <= notMadeExpected) return;
        process.stderr.write(`a save's child could not be made ${saveChild.notMade - notMadeExpected} time(s) (tests/unit/helpers/save-child.ts)\n`);
        process.exitCode = 1;
    });
}

let notMadeExpected = 0;

/** Runs `run`, in which a save may find that no child can be made. */
export async function expectNotMade<T>(run: () => T | Promise<T>): Promise<T> {
    const before = saveChild.notMade;
    try {
        return await run();
    } finally {
        notMadeExpected += saveChild.notMade - before;
    }
}

/**
 * Runs `run` with the save's children made from a bundle with `hook` ahead
 * of the child's own code: a test's way into the child's process.
 */
export async function withChildHook<T>(hook: string, run: () => T | Promise<T>): Promise<T> {
    const before = { command: saveChild.command, enabled: saveChild.enabled };
    const file = bundled(hook);
    saveChild.command = () => ({ file: process.execPath, args: [file] });
    saveChild.enabled = true;
    try {
        return await run();
    } finally {
        Object.assign(saveChild, before);
    }
}

/**
 * Runs `run` with a save's SQLite work made in the test's own process, as
 * where no child can be made: for tests that watch that work through this
 * process's own modules (a mock of `fs` or `node:sqlite`, a replaced
 * `volumeKinds` or owner), which a child does not see. The child runs the
 * same steps (src/saveChild.ts); save_child.test.ts covers the child.
 */
export async function withoutChild<T>(run: () => T | Promise<T>): Promise<T> {
    const before = saveChild.enabled;
    saveChild.enabled = false;
    try {
        return await run();
    } finally {
        saveChild.enabled = before;
    }
}
