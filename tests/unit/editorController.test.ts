import './vscode_mock_setup';

import { describe, it, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert';
import path from 'node:path';
import fs from 'node:fs';
import Module from 'node:module';
import esbuild from 'esbuild';
import { mockVscode } from './mocks/vscode';
import { HostBridge } from '../../src/hostBridge';
import { NO_FILE_SYMLINKS } from './helpers/symlinks';
import { DocumentRegistry } from '../../src/documentRegistry';

// SupportsWriteMode in databaseModel.ts is evaluated at module-load time from
// `vsc.env.remoteName` and `CurrentExtension?.extensionKind`. Set both so the
// read-write path resolves to true regardless of which test loads databaseModel first.
// Use Object.defineProperty (not direct assignment) to mirror VS Code's readonly
// API fields — direct writes can silently no-op or throw if a field is a getter.
Object.defineProperty(mockVscode, 'ExtensionKind', {
    value: { Workspace: 2, UI: 1 }, writable: true, configurable: true,
});
Object.defineProperty(mockVscode.env, 'remoteName', {
    value: 'remote', writable: true, configurable: true,
});
Object.defineProperty(mockVscode, 'extensions', {
    value: { getExtension: () => ({ extensionKind: 2 }) }, writable: true, configurable: true,
});

// workerFactory imports threadPool which crashes due to bare `import.meta.env` at
// module load. Mock it in require cache before editorController is required.
const moduleCache = require('module')._cache;
const workerFactoryPath = require.resolve('../../src/workerFactory');
moduleCache[workerFactoryPath] = {
    id: workerFactoryPath,
    filename: workerFactoryPath,
    loaded: true,
    exports: {
        createDatabaseConnection: () => {}
    }
};

const editorControllerModule = require('../../src/editorController');
const { registerEditorProvider, DatabaseViewerProvider, DatabaseEditorProvider } = editorControllerModule;

const editorControllerPath = path.resolve(__dirname, '../../src/editorController.ts');
const editorControllerSource = fs.readFileSync(editorControllerPath, 'utf8');

it('cancels Save As before touching an existing destination when replacement is declined', async () => {
    const provider = Object.create(DatabaseEditorProvider.prototype);
    const originalStat = mockVscode.workspace.fs.stat;
    const originalWarning = mockVscode.window.showWarningMessage;
    let writes = 0;
    mockVscode.workspace.fs.stat = async () => ({ type: 1, size: 1, ctime: 0, mtime: 0 });
    mockVscode.window.showWarningMessage = async () => undefined;
    try {
        await assert.rejects(() => provider.saveCustomDocumentAs({
            uri: mockVscode.Uri.file('/workspace/source.db'),
            saveAs: async () => { writes++; }
        }, mockVscode.Uri.file('/workspace/existing.db'), {}), /Canceled/);
        assert.strictEqual(writes, 0);
    } finally {
        mockVscode.workspace.fs.stat = originalStat;
        mockVscode.window.showWarningMessage = originalWarning;
    }
});

/**
 * Runs a Save As against files in a scratch folder. The document records the
 * path it is asked to write; nothing is written to disk.
 */
async function withSaveAsScratch(
    prefix: string,
    run: (scratch: {
        directory: string;
        prompts: unknown[][];
        written: string[];
        expected: unknown[];
        answer: (value: string | undefined) => void;
        whilePrompting: (action: () => void) => void;
        saveAs: (file: string) => Promise<void>;
    }) => Promise<void>
) {
    const provider = Object.create(DatabaseEditorProvider.prototype);
    fs.mkdirSync('.tmp', { recursive: true });
    const directory = fs.realpathSync.native(fs.mkdtempSync(path.resolve(`.tmp/${prefix}`)));
    const prompts: unknown[][] = [];
    const written: string[] = [];
    const expected: unknown[] = [];
    let answer: string | undefined = 'Replace';
    let whilePrompting = () => {};
    const stat = mock.method(mockVscode.workspace.fs, 'stat', async () => ({ type: 1, size: 1, ctime: 0, mtime: 0 }));
    const warning = mock.method(mockVscode.window, 'showWarningMessage', async (...args: unknown[]): Promise<string | undefined> => {
        prompts.push(args);
        whilePrompting();
        return answer;
    });
    const document = {
        uri: mockVscode.Uri.file(path.join(directory, 'source.db')),
        saveAs: async (uri: { fsPath: string }, _cancellation: unknown, destination: unknown) => {
            written.push(uri.fsPath);
            expected.push(destination);
        }
    };
    try {
        await run({
            directory, prompts, written, expected,
            answer: value => { answer = value; },
            whilePrompting: action => { whilePrompting = action; },
            saveAs: file => provider.saveCustomDocumentAs(document, mockVscode.Uri.file(file), {})
        });
    } finally {
        stat.mock.restore();
        warning.mock.restore();
        fs.rmSync(directory, { recursive: true, force: true });
    }
}

const replacePrompt = (detail: string) => ['Replace the existing file?', { modal: true, detail }, 'Replace'];
/** The prompt after the destination changed: Save where no file is there now. */
const changedPrompt = (detail: string, button = 'Replace') => ['The destination changed after it was confirmed.', { modal: true, detail }, button];
const leadsElsewhere = (file: string, chosen: string) =>
    `The chosen name leads to another file, which will be replaced:\n${file}\n\nChosen name: ${mockVscode.Uri.file(chosen).fsPath}`;
/** Runs one action at each prompt, in order; later prompts run none. */
const atPrompts = (whilePrompting: (action: () => void) => void, ...actions: (() => void)[]) => {
    whilePrompting(() => actions.shift()?.());
};
const folderOf = (file: string) => {
    const stats = fs.statSync(path.dirname(file), { bigint: true });
    return `${stats.dev}:${stats.ino}`;
};

it('names the file a linked Save As destination leads to and saves to that file', { skip: NO_FILE_SYMLINKS }, async () => {
    await withSaveAsScratch('save-as-linked-name-', async ({ directory, prompts, written, answer, saveAs }) => {
        const elsewhere = path.join(directory, 'elsewhere'), real = path.join(directory, 'real');
        fs.mkdirSync(elsewhere); fs.mkdirSync(real);
        const target = path.join(elsewhere, 'kept.db'), link = path.join(directory, 'offered.db');
        const plain = path.join(directory, 'plain.db'), alias = path.join(directory, 'alias');
        fs.writeFileSync(target, 'kept'); fs.writeFileSync(plain, 'plain'); fs.writeFileSync(path.join(real, 'inner.db'), 'inner');
        fs.symlinkSync(target, link); fs.symlinkSync(real, alias, 'junction');
        answer(undefined);
        await assert.rejects(() => saveAs(link), /Canceled/);
        assert.deepStrictEqual(prompts, [replacePrompt(
            `The chosen name leads to another file, which will be replaced:\n${target}\n\nChosen name: ${mockVscode.Uri.file(link).fsPath}`
        )]);
        assert.deepStrictEqual(written, []);
        answer('Replace');
        await saveAs(link);
        assert.deepStrictEqual(written, [target]);
        // Control: a file of its own, also one reached through a linked folder, gets the prompt with its own name.
        for (const [file, saved] of [[plain, plain], [path.join(alias, 'inner.db'), path.join(real, 'inner.db')]]) {
            prompts.length = 0; written.length = 0;
            await saveAs(file);
            assert.deepStrictEqual(prompts, [replacePrompt(mockVscode.Uri.file(file).fsPath)]);
            assert.deepStrictEqual(written, [saved]);
        }
    });
});

it('names and pins the file a linked Save As destination leads to where the window is a browser and the files are on the host', { skip: NO_FILE_SYMLINKS }, async () => {
    const uiKind = Object.getOwnPropertyDescriptor(mockVscode.env, 'uiKind')!;
    Object.defineProperty(mockVscode.env, 'uiKind', { value: mockVscode.UIKind.Web, writable: true, configurable: true });
    try {
        await withSaveAsScratch('save-as-browser-window-', async ({ directory, prompts, written, expected, whilePrompting, saveAs }) => {
            const elsewhere = path.join(directory, 'elsewhere');
            fs.mkdirSync(elsewhere);
            const target = path.join(elsewhere, 'kept.db'), other = path.join(elsewhere, 'other.db');
            const link = path.join(directory, 'offered.db'), plain = path.join(directory, 'plain.db');
            for (const file of [target, other, plain]) fs.writeFileSync(file, path.basename(file));
            fs.symlinkSync(target, link);
            let released = 0;
            DocumentRegistry.set('save-as-browser-window', {
                uri: mockVscode.Uri.file(target),
                replaceFromSaveAs: async (write: () => Promise<void>) => { released++; await write(); }
            } as any);
            try {
                // The prompt names the file, the document open there lets go of it, and the writer is held to it.
                await saveAs(link);
                assert.deepStrictEqual(prompts, [replacePrompt(leadsElsewhere(target, link))]);
                assert.deepStrictEqual(written, [target]);
                assert.deepStrictEqual(expected, [{ path: target, folder: folderOf(target) }]);
                assert.strictEqual(released, 1);
                // Leading to another file once it was confirmed: asked again, naming that one.
                prompts.length = 0; written.length = 0;
                atPrompts(whilePrompting, () => { fs.unlinkSync(link); fs.symlinkSync(other, link); });
                await saveAs(link);
                assert.deepStrictEqual(prompts[1], changedPrompt(leadsElsewhere(other, link)));
                assert.deepStrictEqual(written, [other]);
                // Control: a file of its own is asked about once, by its own name, and written there.
                prompts.length = 0; written.length = 0;
                await saveAs(plain);
                assert.deepStrictEqual(prompts, [replacePrompt(mockVscode.Uri.file(plain).fsPath)]);
                assert.deepStrictEqual(written, [plain]);
            } finally {
                DocumentRegistry.delete('save-as-browser-window');
            }
        });
    } finally {
        Object.defineProperty(mockVscode.env, 'uiKind', uiKind);
    }
});

it('holds a linked destination to the folder it leads to when that folder could not be looked up before the prompt', { skip: NO_FILE_SYMLINKS }, async () => {
    await withSaveAsScratch('save-as-resolved-folder-lookup-', async ({ directory, prompts, written, expected, answer, whilePrompting, saveAs }) => {
        const elsewhere = path.join(directory, 'elsewhere');
        fs.mkdirSync(elsewhere);
        const target = path.join(elsewhere, 'kept.db'), link = path.join(directory, 'offered.db');
        fs.writeFileSync(target, 'kept');
        fs.symlinkSync(target, link);
        const statSync = fs.statSync;
        let failing = 0;
        let failures = 0;
        const lookup = mock.method(fs, 'statSync', (...args: Parameters<typeof fs.statSync>) => {
            if (String(args[0]) === elsewhere && failing > 0) { failing--; failures++; throw Object.assign(new Error('busy'), { code: 'EIO' }); }
            return statSync(...args);
        });
        try {
            // Control: one failed lookup is made again before the prompt, and
            // the writer is held to the folder found then.
            failing = 1;
            await saveAs(link);
            assert.strictEqual(failures, 1);
            assert.strictEqual(prompts.length, 1);
            assert.deepStrictEqual(written, [target]);
            assert.deepStrictEqual(expected, [{ path: target, folder: folderOf(target) }]);
            // Not found at all before the prompt, and another folder at its
            // path while the prompt is open: asked again, and nothing is
            // written when that is declined.
            prompts.length = 0; written.length = 0; expected.length = 0; failures = 0;
            failing = Number.POSITIVE_INFINITY;
            atPrompts(whilePrompting, () => {
                failing = 0;
                fs.renameSync(elsewhere, `${elsewhere}-old`);
                fs.mkdirSync(elsewhere);
                fs.writeFileSync(target, 'theirs');
            }, () => answer(undefined));
            await assert.rejects(() => saveAs(link), /Canceled/);
            assert.strictEqual(failures > 1, true);
            assert.strictEqual(prompts.length, 2);
            assert.deepStrictEqual(prompts[1], changedPrompt(leadsElsewhere(target, link)));
            assert.deepStrictEqual(written, []);
        } finally { lookup.mock.restore(); }
    });
});

it('asks again, naming the file, when the destination leads to another file than the one whose replacement was confirmed', { skip: NO_FILE_SYMLINKS }, async () => {
    await withSaveAsScratch('save-as-changed-name-', async ({ directory, prompts, written, expected, answer, whilePrompting, saveAs }) => {
        const elsewhere = path.join(directory, 'elsewhere');
        fs.mkdirSync(elsewhere);
        const target = path.join(elsewhere, 'kept.db'), other = path.join(elsewhere, 'other.db');
        fs.writeFileSync(target, 'kept'); fs.writeFileSync(other, 'other');
        const later = path.join(elsewhere, 'later.db');
        const pending = path.join(directory, 'pending.db'), plain = path.join(directory, 'plain.db');
        const linked = path.join(directory, 'linked.db');
        const cases: [string, () => void, () => void, string][] = [
            [pending, () => fs.symlinkSync(later, pending), () => fs.writeFileSync(later, 'later'), later],
            [plain, () => fs.writeFileSync(plain, 'plain'), () => { fs.unlinkSync(plain); fs.symlinkSync(target, plain); }, target],
            [linked, () => fs.symlinkSync(target, linked), () => { fs.unlinkSync(linked); fs.symlinkSync(other, linked); }, other]
        ];
        // A document open at the file the name comes to lead to is asked to let go of it once that file is confirmed.
        let released = 0;
        DocumentRegistry.set('save-as-changed-name', {
            uri: mockVscode.Uri.file(target),
            replaceFromSaveAs: async (write: () => Promise<void>) => { released++; await write(); }
        } as any);
        const reset = (file: string) => {
            fs.rmSync(file, { force: true }); fs.rmSync(later, { force: true });
            prompts.length = 0; written.length = 0; expected.length = 0;
        };
        try {
            for (const [file, before, during, now] of cases) {
                // Declined when asked again: nothing is written.
                before();
                atPrompts(whilePrompting, during, () => answer(undefined));
                await assert.rejects(() => saveAs(file), /Canceled/);
                assert.deepStrictEqual(prompts[1], changedPrompt(leadsElsewhere(now, file)));
                assert.deepStrictEqual(written, []);
                answer('Replace');
                reset(file);
                // Confirmed when asked again: written to the file that prompt named, and only there.
                before();
                atPrompts(whilePrompting, during);
                await saveAs(file);
                assert.strictEqual(prompts.length, 2);
                assert.deepStrictEqual(prompts[1], changedPrompt(leadsElsewhere(now, file)));
                assert.deepStrictEqual(written, [now]);
                assert.deepStrictEqual(expected, [{ path: now, folder: folderOf(now) }]);
                reset(file);
            }
            assert.strictEqual(released, 1);
            // Changed again while asked again: asked once more, naming the file it leads to now, and
            // nothing is written when that is declined.
            fs.symlinkSync(target, linked);
            atPrompts(whilePrompting,
                () => { fs.unlinkSync(linked); fs.symlinkSync(other, linked); },
                () => { fs.unlinkSync(linked); fs.symlinkSync(target, linked); },
                () => answer(undefined));
            await assert.rejects(() => saveAs(linked), /Canceled/);
            assert.strictEqual(prompts.length, 3);
            assert.deepStrictEqual(prompts[2], changedPrompt(leadsElsewhere(target, linked)));
            assert.deepStrictEqual(written, []);
            answer('Replace');
            reset(linked);
            // Control: left unchanged, each is asked about once and handed to the writer.
            atPrompts(whilePrompting);
            fs.symlinkSync(later, pending);
            fs.writeFileSync(plain, 'plain');
            fs.symlinkSync(target, linked);
            for (const file of [pending, plain, linked]) await saveAs(file);
            assert.strictEqual(prompts.length, 3);
            assert.deepStrictEqual(written, [pending, plain, target].map(file => mockVscode.Uri.file(file).fsPath));
            assert.strictEqual(released, 2);
        } finally {
            DocumentRegistry.delete('save-as-changed-name');
        }
    });
});
it('asks again when the destination no longer leads to the file the documents open there had', { skip: NO_FILE_SYMLINKS }, async () => {
    await withSaveAsScratch('save-as-open-destination-', async ({ directory, prompts, written, answer, whilePrompting, saveAs }) => {
        const elsewhere = path.join(directory, 'elsewhere');
        fs.mkdirSync(elsewhere);
        const target = path.join(elsewhere, 'kept.db'), open = path.join(directory, 'open.db');
        fs.writeFileSync(target, 'kept'); fs.writeFileSync(open, 'open');
        let whileReleasing = () => {};
        DocumentRegistry.set('save-as-open-destination', {
            uri: mockVscode.Uri.file(open),
            replaceFromSaveAs: async (write: () => Promise<void>) => { whileReleasing(); await write(); }
        } as any);
        try {
            const retarget = () => { whileReleasing = () => {}; fs.unlinkSync(open); fs.symlinkSync(target, open); };
            // Declined when asked again: nothing is written.
            whileReleasing = retarget;
            atPrompts(whilePrompting, () => {}, () => answer(undefined));
            await assert.rejects(() => saveAs(open), /Canceled/);
            assert.deepStrictEqual(prompts.slice(1), [changedPrompt(leadsElsewhere(target, open))]);
            assert.deepStrictEqual(written, []);
            // Confirmed when asked again: written to the file that prompt named.
            fs.rmSync(open); fs.writeFileSync(open, 'open');
            prompts.length = 0; answer('Replace');
            whileReleasing = retarget;
            atPrompts(whilePrompting);
            await saveAs(open);
            assert.deepStrictEqual(prompts.slice(1), [changedPrompt(leadsElsewhere(target, open))]);
            assert.deepStrictEqual(written, [target]);
            // Control: left as it was, it is handed to the writer.
            fs.rmSync(open); fs.writeFileSync(open, 'open');
            prompts.length = 0; written.length = 0;
            await saveAs(open);
            assert.strictEqual(prompts.length, 1);
            assert.deepStrictEqual(written, [open]);
        } finally {
            DocumentRegistry.delete('save-as-open-destination');
        }
    });
});

it('refuses Save As into the folder of an open database once that folder leads to another one other accounts can change', { skip: NO_FILE_SYMLINKS }, async () => {
    await withSaveAsScratch('save-as-database-folder-', async ({ directory, prompts, written, saveAs }) => {
        const folder = path.join(directory, 'project'), elsewhere = path.join(directory, 'elsewhere');
        fs.mkdirSync(folder); fs.mkdirSync(elsewhere); fs.chmodSync(elsewhere, 0o777);
        fs.writeFileSync(path.join(folder, 'open.db'), 'open'); fs.writeFileSync(path.join(elsewhere, 'kept.db'), 'kept');
        const identity = (file: string) => {
            const stats = fs.statSync(file, { bigint: true });
            return `${stats.dev}:${stats.ino}`;
        };
        DocumentRegistry.set('save-as-database-folder', {
            uri: mockVscode.Uri.file(path.join(folder, 'open.db')),
            openedFrom: { file: identity(path.join(folder, 'open.db')), folder: identity(folder) }
        } as any);
        try {
            // Control: while the folder is the one the database was opened from, Save As beside it works as before.
            await saveAs(path.join(folder, 'copy.db'));
            assert.deepStrictEqual(written, [path.join(folder, 'copy.db')]);
            fs.renameSync(folder, path.join(directory, 'moved'));
            fs.symlinkSync(elsewhere, folder, 'junction');
            prompts.length = 0; written.length = 0;
            for (const name of ['kept.db', 'copy.db']) {
                await assert.rejects(() => saveAs(path.join(folder, name)), /than when the database was opened/);
            }
            assert.deepStrictEqual(prompts, []);
            assert.deepStrictEqual(written, []);
            // Control: that folder, once only this account can change it, is written to.
            if (process.platform !== 'win32') {
                fs.chmodSync(elsewhere, 0o755);
                await saveAs(path.join(folder, 'copy.db'));
                assert.strictEqual(written.length, 1);
            }
        } finally {
            DocumentRegistry.delete('save-as-database-folder');
        }
    });
});

it('asks again when the folder of the name no longer leads where the name was resolved', { skip: NO_FILE_SYMLINKS }, async () => {
    await withSaveAsScratch('save-as-folder-resolved-', async ({ directory, prompts, written, whilePrompting, saveAs }) => {
        const real = path.join(directory, 'real'), other = path.join(directory, 'other'), link = path.join(directory, 'db');
        fs.mkdirSync(real); fs.mkdirSync(other);
        fs.writeFileSync(path.join(real, 'x.db'), 'real'); fs.writeFileSync(path.join(other, 'x.db'), 'other');
        fs.symlinkSync(other, link, 'junction');
        const retarget = (target: string) => { fs.unlinkSync(link); fs.symlinkSync(target, link, 'junction'); };
        const chosen = path.join(link, 'x.db');
        // The name is resolved before the prompt with the folder leading to real/, then it leads to other/ again.
        const realpath = fs.promises.realpath;
        let armed = true;
        const lookup = mock.method(fs.promises, 'realpath', async (...args: Parameters<typeof fs.promises.realpath>) => {
            if (armed && String(args[0]) === chosen) { armed = false; retarget(real); }
            return realpath(...args);
        });
        try {
            atPrompts(whilePrompting, () => retarget(other));
            await saveAs(chosen);
            assert.strictEqual(prompts.length, 2);
            // The name is resolved through its folder, so the prompt names it as the first one does.
            assert.deepStrictEqual(prompts[1], changedPrompt(mockVscode.Uri.file(chosen).fsPath));
            assert.deepStrictEqual(written, [path.join(other, 'x.db')]);
            // Changed again while asked again: asked once more, and saved to the file that prompt was about.
            prompts.length = 0; written.length = 0; armed = true;
            atPrompts(whilePrompting, () => retarget(other), () => retarget(real));
            await saveAs(chosen);
            assert.strictEqual(prompts.length, 3);
            assert.deepStrictEqual(prompts[2], changedPrompt(mockVscode.Uri.file(chosen).fsPath));
            assert.deepStrictEqual(written, [path.join(real, 'x.db')]);
        } finally { lookup.mock.restore(); }
        // Control: without a change, it is saved to the file the prompt was about.
        retarget(other);
        prompts.length = 0; written.length = 0;
        atPrompts(whilePrompting);
        await saveAs(chosen);
        assert.strictEqual(prompts.length, 1);
        assert.deepStrictEqual(written, [path.join(other, 'x.db')]);
    });
});
it('asks again each time the destination\'s folder path leads to another folder with a file under the name', async () => {
    await withSaveAsScratch('save-as-folder-moved-', async ({ directory, prompts, written, expected, answer, whilePrompting, saveAs }) => {
        const folder = path.join(directory, 'folder'), file = path.join(folder, 'x.db');
        let moves = 0;
        const make = (at: string, content: string) => { fs.mkdirSync(at); fs.writeFileSync(path.join(at, 'x.db'), content); };
        const moveIn = () => {
            fs.renameSync(folder, path.join(directory, `moved-${++moves}`));
            make(path.join(directory, 'other'), 'other');
            fs.renameSync(path.join(directory, 'other'), folder);
        };
        make(folder, 'own');
        // At each prompt: declined at the fourth, nothing is written.
        atPrompts(whilePrompting, moveIn, moveIn, moveIn, () => answer(undefined));
        await assert.rejects(() => saveAs(file), /Canceled/);
        assert.deepStrictEqual(prompts.slice(1), [changedPrompt(file), changedPrompt(file), changedPrompt(file)]);
        assert.deepStrictEqual(written, []);
        answer('Replace');
        // Confirmed once it stays: written into the folder that prompt was about.
        prompts.length = 0;
        atPrompts(whilePrompting, moveIn, moveIn);
        await saveAs(file);
        assert.strictEqual(prompts.length, 3);
        assert.deepStrictEqual(written, [file]);
        assert.deepStrictEqual(expected, [{ path: file, folder: folderOf(file) }]);
        // The same, once the documents open at the destination have let go of it.
        prompts.length = 0; written.length = 0; expected.length = 0;
        atPrompts(whilePrompting);
        let release = moveIn;
        DocumentRegistry.set('save-as-folder-moved', {
            uri: mockVscode.Uri.file(file),
            replaceFromSaveAs: async (write: () => Promise<void>) => { release(); release = () => {}; await write(); }
        } as any);
        try {
            await saveAs(file);
        } finally {
            DocumentRegistry.delete('save-as-folder-moved');
        }
        assert.deepStrictEqual(prompts.slice(1), [changedPrompt(file)]);
        assert.deepStrictEqual(written, [file]);
        assert.deepStrictEqual(expected, [{ path: file, folder: folderOf(file) }]);
        written.length = 0; prompts.length = 0;
        // Control: the file itself replaced in its folder.
        whilePrompting(() => { fs.unlinkSync(file); fs.writeFileSync(file, 'replaced'); });
        await saveAs(file);
        // Control: no change.
        whilePrompting(() => {});
        await saveAs(file);
        assert.deepStrictEqual(written, [file, file]);
    });
});

it('asks again, saying so, when the destination\'s folder path leads to another folder once', async () => {
    await withSaveAsScratch('save-as-folder-once-', async ({ directory, prompts, written, expected, answer, whilePrompting, saveAs }) => {
        const folder = path.join(directory, 'folder'), file = path.join(folder, 'x.db');
        let moves = 0;
        const moveAway = () => fs.renameSync(folder, path.join(directory, `moved-${++moves}`));
        fs.mkdirSync(folder); fs.writeFileSync(file, 'own');
        // Another folder with a file of that name: Replace, naming the chosen name.
        atPrompts(whilePrompting, () => { moveAway(); fs.mkdirSync(folder); fs.writeFileSync(file, 'other'); }, () => answer(undefined));
        await assert.rejects(() => saveAs(file), /Canceled/);
        assert.deepStrictEqual(prompts[1], changedPrompt(file));
        assert.deepStrictEqual(written, []);
        answer('Replace');
        prompts.length = 0;
        atPrompts(whilePrompting, () => { moveAway(); fs.mkdirSync(folder); fs.writeFileSync(file, 'other'); });
        await saveAs(file);
        assert.deepStrictEqual(prompts.slice(1), [changedPrompt(file)]);
        assert.deepStrictEqual(written, [file]);
        assert.deepStrictEqual(expected, [{ path: file, folder: folderOf(file) }]);
        // An empty folder of this account's own made in its place, which lets
        // others see no more than the confirmed one: nothing is replaced, so it
        // is saved there without asking again.
        prompts.length = 0; written.length = 0; expected.length = 0;
        // On Windows, where a folder's rights are not judged here, the prompt offers Save.
        const windows = process.platform === 'win32';
        atPrompts(whilePrompting, () => { moveAway(); fs.mkdirSync(folder, { mode: 0o755 }); }, () => answer('Save'));
        await saveAs(file);
        assert.deepStrictEqual(prompts.slice(1), windows ? [changedPrompt(file, 'Save')] : []);
        assert.deepStrictEqual(written, [file]);
        assert.deepStrictEqual(expected, [{ path: file, folder: folderOf(file) }]);
        if (windows) return;
        // An empty folder others can add to made in its place: the prompt offers Save, as before.
        prompts.length = 0; written.length = 0; expected.length = 0; answer('Replace');
        atPrompts(whilePrompting, () => { moveAway(); fs.mkdirSync(folder); fs.chmodSync(folder, 0o777); }, () => answer('Save'));
        await saveAs(file);
        assert.deepStrictEqual(prompts.slice(1), [changedPrompt(file, 'Save')]);
        assert.deepStrictEqual(written, [file]);
        assert.deepStrictEqual(expected, [{ path: file, folder: folderOf(file) }]);
        // An empty folder of this account's own that lets everyone list it, in place of one that did not: asked again.
        fs.chmodSync(folder, 0o700);
        prompts.length = 0; written.length = 0; expected.length = 0; answer('Replace');
        atPrompts(whilePrompting, () => { moveAway(); fs.mkdirSync(folder); fs.chmodSync(folder, 0o755); }, () => answer('Save'));
        await saveAs(file);
        assert.deepStrictEqual(prompts.slice(1), [changedPrompt(file, 'Save')]);
        assert.deepStrictEqual(written, [file]);
    });
});

it('refuses Save As when the folder of a destination whose replacement was confirmed is gone', async () => {
    await withSaveAsScratch('save-as-folder-gone-', async ({ directory, prompts, written, whilePrompting, saveAs }) => {
        const folder = path.join(directory, 'folder'), file = path.join(folder, 'x.db');
        let moves = 0;
        const moveAway = () => fs.renameSync(folder, path.join(directory, `moved-${++moves}`));
        const make = () => { fs.mkdirSync(folder); fs.writeFileSync(file, 'own'); };
        make();
        // Gone while the replacement is confirmed.
        atPrompts(whilePrompting, moveAway);
        await assert.rejects(() => saveAs(file), /destination changed/);
        assert.strictEqual(prompts.length, 1);
        // Gone once the documents open at the destination have let go of it.
        make();
        atPrompts(whilePrompting);
        DocumentRegistry.set('save-as-folder-gone', {
            uri: mockVscode.Uri.file(file),
            replaceFromSaveAs: async (write: () => Promise<void>) => { moveAway(); await write(); }
        } as any);
        try {
            await assert.rejects(() => saveAs(file), /destination changed/);
        } finally {
            DocumentRegistry.delete('save-as-folder-gone');
        }
        assert.deepStrictEqual(written, []);
        // Control: left where it is, it is written.
        make();
        await saveAs(file);
        assert.deepStrictEqual(written, [file]);
    });
});

it('asks again when a linked destination\'s folder path leads to another folder', { skip: NO_FILE_SYMLINKS }, async () => {
    await withSaveAsScratch('save-as-linked-folder-moved-', async ({ directory, prompts, written, whilePrompting, saveAs }) => {
        const target = path.join(directory, 'target'), file = path.join(target, 'x.db'), link = path.join(directory, 'link.db');
        const other = path.join(directory, 'other'), moved = path.join(directory, 'moved');
        const make = (folder: string, content: string) => { fs.mkdirSync(folder); fs.writeFileSync(path.join(folder, 'x.db'), content); };
        make(target, 'own'); make(other, 'other');
        fs.symlinkSync(file, link);
        const swap = () => { fs.renameSync(target, moved); fs.renameSync(other, target); };
        const swapBack = () => { fs.renameSync(target, other); fs.renameSync(moved, target); };
        atPrompts(whilePrompting, swap);
        await saveAs(link);
        assert.strictEqual(prompts.length, 2);
        assert.deepStrictEqual(prompts[1], changedPrompt(leadsElsewhere(file, link)));
        assert.deepStrictEqual(written, [file]);
        // Changed again while asked again: asked once more, and saved where that prompt was about.
        prompts.length = 0; written.length = 0;
        atPrompts(whilePrompting, swapBack, swap);
        await saveAs(link);
        assert.strictEqual(prompts.length, 3);
        assert.deepStrictEqual(prompts[2], changedPrompt(leadsElsewhere(file, link)));
        assert.deepStrictEqual(written, [file]);
        swapBack();
        // The same change made with a link instead of a folder: asked again, naming the file it leads to.
        for (const chosen of [link, file]) {
            prompts.length = 0; written.length = 0;
            atPrompts(whilePrompting, () => { fs.renameSync(target, moved); fs.symlinkSync(other, target, 'junction'); });
            await saveAs(chosen);
            assert.strictEqual(prompts.length, 2, chosen);
            // A file reached through its folder by its own name is named as the first prompt names it.
            assert.deepStrictEqual(prompts[1], changedPrompt(chosen === file
                ? mockVscode.Uri.file(chosen).fsPath
                : leadsElsewhere(path.join(other, 'x.db'), chosen)));
            assert.deepStrictEqual(written, [path.join(other, 'x.db')]);
            fs.unlinkSync(target); fs.renameSync(moved, target);
        }
        // Control: no change.
        prompts.length = 0; written.length = 0;
        atPrompts(whilePrompting);
        await saveAs(link);
        assert.strictEqual(prompts.length, 1);
        assert.deepStrictEqual(written, [file]);
    });
});
it('saves when the chosen name comes to hold a file of its own', { skip: NO_FILE_SYMLINKS }, async () => {
    await withSaveAsScratch('save-as-own-file-', async ({ directory, prompts, written, answer, whilePrompting, saveAs }) => {
        const elsewhere = path.join(directory, 'elsewhere');
        fs.mkdirSync(elsewhere);
        const target = path.join(elsewhere, 'kept.db');
        fs.writeFileSync(target, 'kept');
        const created = path.join(directory, 'created.db'), linked = path.join(directory, 'linked.db');
        const flaky = path.join(directory, 'flaky.db');
        // A name with nothing at it gets a file of its own.
        whilePrompting(() => fs.writeFileSync(created, 'created'));
        await saveAs(created);
        // A link is replaced by a file of its own.
        fs.symlinkSync(target, linked);
        whilePrompting(() => { fs.unlinkSync(linked); fs.writeFileSync(linked, 'linked'); });
        await saveAs(linked);
        // The lookup before the prompt fails once.
        fs.writeFileSync(flaky, 'flaky');
        whilePrompting(() => {});
        const realpath = fs.promises.realpath;
        let failures = 0;
        const lookup = mock.method(fs.promises, 'realpath', async (...args: Parameters<typeof fs.promises.realpath>) => {
            if (String(args[0]) === flaky && failures++ === 0) throw Object.assign(new Error('busy'), { code: 'EIO' });
            return realpath(...args);
        });
        try { await saveAs(flaky); } finally { lookup.mock.restore(); }
        // Neither the name nor its folder can be looked up before the prompt.
        const made = path.join(directory, 'made', 'made.db');
        whilePrompting(() => { fs.mkdirSync(path.dirname(made)); fs.writeFileSync(made, 'made'); });
        await saveAs(made);
        assert.deepStrictEqual(written, [created, linked, flaky, made]);
        assert.strictEqual(fs.readFileSync(target, 'utf8'), 'kept');
        // Control: a name that comes to lead elsewhere is asked about again, naming the file a link
        // leads to (a name resolved through its folder is named as the first prompt names it), and
        // nothing is written when that is declined.
        const later = path.join(directory, 'later.db'), project = path.join(directory, 'project');
        const beside = path.join(directory, 'beside.db'), pointer = path.join(directory, 'pointer.db');
        const fresh = path.join(directory, 'fresh');
        fs.mkdirSync(project); fs.writeFileSync(path.join(project, 'kept.db'), 'project'); fs.writeFileSync(beside, 'beside');
        fs.mkdirSync(fresh);
        written.length = 0;
        const own = (file: string) => mockVscode.Uri.file(file).fsPath;
        for (const [file, during, prompt] of [
            [path.join(directory, 'made-link', 'made.db'), () => {
                fs.mkdirSync(path.join(directory, 'made-link'));
                fs.symlinkSync(target, path.join(directory, 'made-link', 'made.db'));
            }, changedPrompt(leadsElsewhere(target, path.join(directory, 'made-link', 'made.db')))],
            [later, () => fs.symlinkSync(target, later), changedPrompt(leadsElsewhere(target, later))],
            [pointer, () => fs.symlinkSync(beside, pointer), changedPrompt(leadsElsewhere(beside, pointer))],
            [path.join(project, 'kept.db'), () => {
                fs.renameSync(project, path.join(directory, 'moved'));
                fs.symlinkSync(elsewhere, project, 'junction');
            }, changedPrompt(own(path.join(project, 'kept.db')))]
        ] as [string, () => void, unknown[]][]) {
            answer('Replace');
            prompts.length = 0;
            atPrompts(whilePrompting, during, () => answer(undefined));
            await assert.rejects(() => saveAs(file), /Canceled/);
            assert.strictEqual(prompts.length, 2, file);
            assert.deepStrictEqual(prompts[1], prompt, file);
        }
        assert.deepStrictEqual(written, []);
        // Nothing is there to replace, and the folder the name leads to now is one of this account's own
        // that lets others no further in than the one confirmed: saved there without asking again. On
        // Windows, where a folder's rights are not judged here, asked again, offering Save.
        const windows = process.platform === 'win32';
        answer('Replace');
        prompts.length = 0;
        atPrompts(whilePrompting, () => {
            fs.renameSync(fresh, path.join(directory, 'fresh-moved'));
            fs.symlinkSync(elsewhere, fresh, 'junction');
        }, () => answer('Save'));
        await saveAs(path.join(fresh, 'new.db'));
        assert.deepStrictEqual(prompts.slice(1), windows ? [changedPrompt(own(path.join(fresh, 'new.db')), 'Save')] : []);
        assert.deepStrictEqual(written, [own(path.join(fresh, 'new.db'))]);
    });
});

function loadBrowserEditorController(supportsWriteMode = true) {
    const jsCode = esbuild.transformSync(editorControllerSource, {
        loader: 'ts',
        format: 'cjs',
        define: {
            'import.meta.env.VSCODE_BROWSER_EXT': 'true'
        }
    }).code;

    const scriptModule = new Module(editorControllerPath, module as unknown as Module);
    scriptModule.filename = editorControllerPath;
    scriptModule.paths = (Module as unknown as { _nodeModulePaths(dirname: string): string[] })
        ._nodeModulePaths(path.dirname(editorControllerPath));

    const originalRequire = Module.prototype.require;
    Module.prototype.require = function(request: string) {
        if (request === 'vscode') return mockVscode;
        if (request.endsWith('databaseModel')) {
            return {
                SupportsWriteMode: supportsWriteMode,
                IsRemoteWorkspaceMode: false,
                DatabaseDocument: class DatabaseDocument {},
                isAutoCommitEnabled: () => false
            };
        }
        return originalRequire.call(this, request);
    };

    try {
        (scriptModule as unknown as { _compile(code: string, filename: string): void })
            ._compile(jsCode, editorControllerPath);
    } finally {
        Module.prototype.require = originalRequire;
    }

    return scriptModule.exports as typeof import('../../src/editorController');
}

describe('the page of the viewer', () => {
    /** The page a panel gets where the settings and the stored values are these. */
    async function pageWith(settings: Record<string, unknown> = {}, stored: Record<string, unknown> = {}): Promise<string> {
        const nothing = { dispose() {} };
        const template = fs.readFileSync(path.resolve(__dirname, '../../core/ui/viewer.html'));
        const mocks = [
            mock.method(mockVscode.workspace.fs as any, 'readFile', async () => new Uint8Array(template)),
            mock.method(mockVscode.workspace as any, 'getConfiguration', () => ({
                get: (key: string, fallback: unknown) => settings[key] ?? fallback
            }))
        ];
        const theme = Object.getOwnPropertyDescriptor(mockVscode.window, 'activeColorTheme');
        Object.defineProperty(mockVscode.window, 'activeColorTheme', {
            value: { kind: mockVscode.ColorThemeKind.Dark }, writable: true, configurable: true
        });
        const provider = new DatabaseViewerProvider('sqlite-explorer.view', {
            extensionUri: mockVscode.Uri.file('/ext'), globalState: { get: (key: string) => stored[key] }
        } as any, undefined, null, true);
        const webview = {
            html: '', options: {}, cspSource: 'https://resources.example',
            onDidReceiveMessage: () => nothing, asWebviewUri: () => 'https://resources.example/codicon.css',
            postMessage: async () => true
        };
        try {
            await provider.resolveCustomEditor({
                uri: mockVscode.Uri.file('/workspace/a.db'), autoCommitEnabled: false,
                cellEditBehavior: settings.doubleClickBehavior ?? 'inline', setViewerActive() {}
            } as any, { webview, visible: true, active: true, onDidDispose: () => nothing, onDidChangeViewState: () => nothing } as any, {} as any);
        } finally {
            for (const mocked of mocks) mocked.mock.restore();
            if (theme) Object.defineProperty(mockVscode.window, 'activeColorTheme', theme);
            else delete (mockVscode.window as any).activeColorTheme;
        }
        return webview.html;
    }

    const environment = /<meta id="vscode-env" ((?:data-[a-z-]+="[^"<>]*" ?)+)>/;
    /** The page without its environment tag and what differs on every open. */
    const around = (html: string) => html.replace(environment, '')
        .replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, 'id');
    const attribute = (html: string, name: string) => environment.exec(html)?.[1]
        .match(new RegExp(`data-${name}="([^"]*)"`))?.[1]
        .replace(/&#(\d+);/g, (_entity, code) => String.fromCharCode(Number(code)));

    it('holds each setting as the text of its own attribute', async () => {
        const plain = await pageWith({ doubleClickBehavior: 'modal', defaultPageSize: 500 }, { sidebarLeft: 220 });
        // Control: ordinary values arrive as they are.
        assert.strictEqual(attribute(plain, 'cell-edit-behavior'), 'modal');
        assert.strictEqual(attribute(plain, 'default-page-size'), '500');
        assert.strictEqual(attribute(plain, 'sidebar-left'), '220');
        assert.ok(plain.includes('script-src https://resources.example'));
        for (const text of ['$`"><b id="statusText">', "$'<b>", '$&<b>', '$$', '"><b>', '&quot;><b>', '<!--BODY-->']) {
            for (const [setting, name] of [['doubleClickBehavior', 'cell-edit-behavior'], ['defaultPageSize', 'default-page-size']]) {
                const page = await pageWith({ [setting]: text });
                assert.strictEqual(attribute(page, name), text, `${setting} ${text}`);
                assert.strictEqual(around(page), around(plain), `${setting} ${text}`);
            }
        }
    });

    it('lets the page load no frame and no worker, and its images and media as before', async () => {
        const policy = /<meta http-equiv="Content-Security-Policy" content="([^"]*)">/.exec(await pageWith())![1];
        const directives = Object.fromEntries(policy.split(';').map(part => part.trim()).filter(Boolean)
            .map(part => [part.split(' ')[0], part.split(' ').slice(1)]));
        assert.deepStrictEqual(directives['frame-src'], ["'none'"]);
        assert.deepStrictEqual(directives['child-src'], ["'none'"]);
        assert.deepStrictEqual(directives['img-src'], ['https://resources.example', 'data:', 'blob:']);
        assert.deepStrictEqual(directives['media-src'], ['https://resources.example', 'blob:']);
    });

    it('takes only a number for a stored sidebar width', async () => {
        for (const width of ['$`"><b>', { toString: 1 }, [220]]) {
            const page = await pageWith({}, { sidebarLeft: width, sidebarRight: width });
            assert.strictEqual(attribute(page, 'sidebar-left'), undefined);
            assert.strictEqual(attribute(page, 'sidebar-right'), undefined);
        }
        assert.strictEqual(attribute(await pageWith({}, { sidebarLeft: 300.5 }), 'sidebar-left'), '300.5');
    });
});

describe('registerEditorProvider', () => {
    type RegisterCall = { viewType: string; provider: unknown; options: unknown };
    let calls: RegisterCall[];
    let originalRegister: any;

    beforeEach(() => {
        calls = [];
        originalRegister = (mockVscode.window as any).registerCustomEditorProvider;
        (mockVscode.window as any).registerCustomEditorProvider = (
            viewType: string,
            provider: unknown,
            options: unknown
        ) => {
            calls.push({ viewType, provider, options });
            return { dispose: () => {} };
        };
    });

    afterEach(() => {
        (mockVscode.window as any).registerCustomEditorProvider = originalRegister;
    });

    const ctx = { extensionUri: mockVscode.Uri.file('/ext'), globalState: { get: () => undefined } } as any;

    it('registers DatabaseViewerProvider when readOnly=true regardless of verified', () => {
        registerEditorProvider('sqlite-explorer.view', ctx, undefined, null, { verified: true, readOnly: true });

        assert.strictEqual(calls.length, 1);
        assert.strictEqual(calls[0].viewType, 'sqlite-explorer.view');
        assert.ok(calls[0].provider instanceof DatabaseViewerProvider);
        assert.ok(!(calls[0].provider instanceof DatabaseEditorProvider));
    });

    it('registers DatabaseViewerProvider when verified=false', () => {
        registerEditorProvider('sqlite-explorer.view', ctx, undefined, null, { verified: false, readOnly: false });

        assert.strictEqual(calls.length, 1);
        assert.ok(calls[0].provider instanceof DatabaseViewerProvider);
        assert.ok(!(calls[0].provider instanceof DatabaseEditorProvider));
        assert.strictEqual((calls[0].provider as { forceReadOnly?: boolean }).forceReadOnly, true);
    });

    it('registers DatabaseEditorProvider when verified=true and readOnly=false (write mode enabled)', () => {
        registerEditorProvider('sqlite-explorer.edit', ctx, undefined, null, { verified: true, readOnly: false });

        assert.strictEqual(calls.length, 1);
        assert.strictEqual(calls[0].viewType, 'sqlite-explorer.edit');
        // DatabaseEditorProvider extends DatabaseViewerProvider, so check the more specific type.
        assert.ok(calls[0].provider instanceof DatabaseEditorProvider);
    });

    it('registers the read-write provider in browser mode when write mode is supported', () => {
        const {
            registerEditorProvider: registerBrowserEditorProvider,
            DatabaseEditorProvider: BrowserDatabaseEditorProvider
        } = loadBrowserEditorController(true);

        registerBrowserEditorProvider('sqlite-explorer.edit', ctx, undefined, null, {
            verified: true,
            readOnly: false
        });

        assert.strictEqual(calls.length, 1);
        assert.ok(calls[0].provider instanceof BrowserDatabaseEditorProvider);

        // HostBridge.isReadOnly now also reflects the document's connection-level
        // read-only state, so the mock document must expose isReadOnlyMode.
        const bridge = new HostBridge(calls[0].provider as any, { isReadOnlyMode: false } as any);
        assert.strictEqual(bridge.isReadOnly, false);
    });

    it('passes retainContextWhenHidden=false in webview options', () => {
        registerEditorProvider('sqlite-explorer.view', ctx, undefined, null, { verified: true, readOnly: true });

        const options = calls[0].options as { webviewOptions: { retainContextWhenHidden: boolean } };
        assert.strictEqual(options.webviewOptions.retainContextWhenHidden, false);
    });

    it('narrows webview resources and permits CSP-compatible temp media URIs', () => {
        assert.match(editorControllerSource, /localResourceRoots:\s*\[codiconsRoot, \.\.\.\(mediaRoot \? \[mediaRoot\] : \[\]\)\]/);
        assert.match(
            editorControllerSource,
            /\[cspUtil\.frameSrc\]:\s*\[cspUtil\.none\]/
        );
        assert.match(
            editorControllerSource,
            /\[cspUtil\.mediaSrc\]:\s*\[webview\.cspSource, cspUtil\.blob\]/
        );
        assert.doesNotMatch(
            editorControllerSource,
            /localResourceRoots:\s*\[this\.context\.extensionUri\]/
        );
    });

    it('gates CSP emission on the cspSource capability, not the editor brand', () => {
        // Open VSX hosts (Cursor, Windsurf, ...) report neither the vscode nor
        // vscodium uriScheme but do populate webview.cspSource; a brand check
        // would serve their webviews with no CSP at all.
        assert.match(
            editorControllerSource,
            /const cspStr = webview\.cspSource\s*\?\s*cspUtil\.build\(cspObj\)\s*:\s*''/
        );
        assert.doesNotMatch(editorControllerSource, /IsVSCode \|\| IsVSCodium/);
    });

    it('returns a disposable from registerCustomEditorProvider', () => {
        const result = registerEditorProvider('sqlite-explorer.view', ctx, undefined, null, { verified: true, readOnly: true });

        assert.ok(result && typeof result.dispose === 'function');
    });
});
